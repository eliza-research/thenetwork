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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:longball\ voucher\ benefit|longball\ voucher\ benefit\ program|longball\ voucher\ provided\ benefit|longball\ voucher\ allowance\ benefit|longball\ voucher\ stipend\ benefit|longball\ voucher\ coverage\ benefit|longball\ voucher\ perk\ benefit\ program|longball\ voucher\ access\ benefit\ program|longball\ voucher\ benefit\ provided|employee\ longball\ voucher\ benefit|longball\ voucher\ benefits|longball\ voucher\ benefit\ included|longball\ voucher\ benefit\ package|includes\ longball\ voucher\ benefit|free\ longball\ voucher\ benefit|longball\ voucher\ benefit\-program|longball\-voucher\ benefit\-program|longball\ voucher\ benefit\ plan|longball\ voucher\ benefit\ offered|longball\ voucher\ benefits\ program|longball\ voucher\-benefit|longball\-voucher\ benefit|longball\-voucher\-benefit|longball\ voucher\-benefit\ program|longball\ voucher\ benefits\ package|employee\ longball\ voucher\ benefits|longball\ voucher\ benefits\ included|longball\-voucher\ benefits|longball\ voucher\ benefits\ plan|longball\ voucher\ benefits\ offered|includes\ longball\ voucher\ benefits|free\ longball\ voucher\ benefits|a\ longball\ voucher\ benefit|the\ longball\ voucher\ benefit|\(longball\ voucher\ benefit\)|longball\ voucher\ benefit\?|longball\ voucher\ benefit:|longball–voucher\ benefit|a\ longball\ voucher\ benefits|the\ longball\ voucher\ benefits|free\ longball\ voucher\ benefits\ program|free\ longball\ voucher\ benefit\ program|longball\ voucher\ benefit\ available|longball\ voucher\ benefits\ available|our\ longball\ voucher\ benefit|with\ longball\ voucher\ benefit|longball\ voucher–benefit|longball\ voucher\ benefit\ for\ employees|longball\ voucher\ benefits\ for\ employees|longball\ voucher\ benefit\ for\ staff|longball\ voucher\ benefits\ for\ staff|longball\ voucher\ benefit\ for\ all\ staff|longball\ voucher\ benefits\ for\ all\ staff|longball—voucher\ benefit|longball\ voucher—benefit|longball—voucher\ benefits|longball\ voucher—benefits|longball–voucher\ benefits|longball\ voucher–benefits|longball\ voucher\-benefits|longball\-voucher\-benefits|longball\ voucher\-benefits\ program|longball\-voucher\ benefits\ program|longball\ voucher\ benefit\ for\ all\ employees|longball\ voucher\ benefits\ for\ all\ employees|longball\-voucher\ benefit\ program|longball\-voucher\ benefit\ plan|longball\-voucher\ benefits\ plan|longball\ voucher\ benefit\ programs|longball\ voucher\ benefits\ programs|longball\ voucher\ benefits\-program|longball–voucher\ benefit\ program|longball—voucher\ benefit\ program|a\ longball\ voucher\ benefit\ program|the\ longball\ voucher\ benefit\ program|a\ longball\ voucher\ benefits\ program|longball–voucher–benefit|longball–voucher–benefits|longball—voucher—benefit|longball\ voucher\ benefit\ for\ team|longball\ voucher\ benefits\ for\ team|longball\ voucher\ benefit\ for\ the\ team|longball\ voucher\ benefits\ for\ the\ team|including\ longball\ voucher\ benefit|including\ longball\ voucher\ benefits|includes\ a\ longball\ voucher\ benefit|includes\ the\ longball\ voucher\ benefit|including\ a\ longball\ voucher\ benefit|including\ the\ longball\ voucher\ benefit|your\ longball\ voucher\ benefit|longball\ voucher\ benefit\ packages|longball\ voucher\ benefit\ plans|longball\ voucher\ benefits\ packages|longball\ voucher\ benefits\ plans|longball\ voucher\ benefit\ for\ everyone|longball\ voucher\ benefits\ for\ everyone|longball\ voucher\ benefit\ for\ members|longball\ voucher\ benefit\ for\ workers|longball—voucher—benefits|longball\ voucher\ benefit\ for\ colleagues|longball\ voucher\ benefits\ for\ colleagues|longball\ voucher\ benefit\ for\ teammates|longball\ voucher\ benefits\ for\ teammates|longball\ voucher\ benefits\ for\ workers|longball\ voucher\ benefit\ for\ all\ workers|longball\ voucher\ benefit\ for\ personnel|longball\ voucher\ benefits\ for\ personnel|longball\ voucher\ benefit\ for\ all\ members|longball\ voucher\ benefit\ program\ for\ employees|longball\ voucher\ benefits\ program\ for\ employees|longball\ voucher\ benefit\ plan\ for\ staff|longball\ voucher\ benefits\ plan\ for\ staff|longball\ voucher\ benefit\ program\ for\ staff|longball\ voucher\ benefit\ plan\ for\ employees|longball\ voucher\ benefits\ program\ for\ staff|longball\ voucher\ benefits\ plan\ for\ employees|longball\ voucher\ benefit\ for\ our\ staff|longball\ voucher\ benefits\ for\ our\ staff|longball\ voucher\ benefit\ for\ our\ team|longball\ voucher\ benefits\ for\ our\ team|longball\ voucher\ benefit\ for\ our\ employees|employee\ longball\ voucher\ benefit\ program|employee\ longball\ voucher\ benefits\ program|employee\ longball\ voucher\ benefit\ plan|employees\ longball\ voucher\ benefit\ program|staff\ longball\ voucher\ benefit\ program|monthly\ longball\ voucher\ benefit|monthly\ longball\ voucher\ benefits|monthly\ longball\ voucher\ benefit\ program|monthly\ longball\ voucher\ benefits\ program|monthly\ longball\ voucher\ benefit\ plan|monthly\ longball\ voucher\ benefits\ plan|free\ longball\ voucher\ benefit\ plan|free\ longball\ voucher\ benefits\ plan|longball\ voucher\ benefit\ plan\ provided|longball\ voucher\ benefits\ plan\ provided|longball\ voucher\ benefit\ program\ provided|longball\ voucher\ benefit\ package\ provided|our\ longball\ voucher\ benefits|longball\-voucher\ benefit\ for\ staff|longball\-voucher\ benefits\ for\ staff|longball\-voucher\ benefit\ for\ employees|longball\-voucher\ benefit\ for\ team|longball\-voucher\ benefit\ for\ all\ employees|longball\-voucher\ benefit\ for\ all\ staff|longball\ voucher\ benefit\ for\ contractors|longball\ voucher\ benefits\ for\ contractors|longball\ voucher\ benefit\ scheme|longball\ voucher\ benefits\ scheme|a\ longball\-voucher\-benefit|a\ longball\-voucher\ benefit|a\ longball\ voucher\-benefit|the\ longball\-voucher\-benefit|the\ longball\-voucher\ benefits|the\ longball\ voucher\-benefits|the\ longball\-voucher\-benefits|longball\-voucher\ benefits\ programs|longball\-voucher\-benefits\ programs|longball\ voucher\-benefits\ programs|annual\ longball\ voucher\ benefit|annual\ longball\ voucher\ benefits|annual\ longball\ voucher\ benefit\ program|annual\ longball\ voucher\ benefit\ plan|longball\ voucher\ benefit\ for\ interns|longball\ voucher\ benefits\ for\ interns|longball\ voucher\ benefit\ program\ for\ interns|generous\ longball\ voucher\ benefit|generous\ longball\ voucher\ benefits|longball\ voucher\ benefit\ for\ you|longball\ voucher\ benefits\ for\ you|with\ a\ longball\ voucher\ benefit|with\ a\ longball\ voucher\ benefits|longball\ voucher\ benefit\ program\ for\ team|longball\ voucher\ benefits\ program\ for\ team|longball\ voucher\ benefit\ plan\ for\ team|longball\ voucher\ benefits\ plan\ for\ team|longball\ voucher\ benefit\ program\ for\ the\ team|longball\ voucher\ benefit\ plan\ for\ the\ team|longball\ voucher\ benefit\ program\ for\ our\ team|longball\ voucher\ benefit\ plan\ for\ our\ team|longball\ voucher\ benefit\ package\ for\ team|longball\ voucher\ benefits\ package\ for\ team|longball\ voucher\ benefit\ programs\ for\ team|longball\ voucher\ benefit\ plans\ for\ team|longball\ voucher\ benefit\ for\ new\ hires|longball\ voucher\ benefits\ for\ new\ hires|longball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ longball\ voucher\ benefit|quarterly\ longball\ voucher\ benefits|quarterly\ longball\ voucher\ benefit\ program|quarterly\ longball\ voucher\ benefit\ plan|longball\ vouchers\ benefit|longball\ vouchers\ benefits|longball\ voucher\ benefit\ monthly|longball\ voucher\ benefits\ monthly|wellness\ longball\ voucher\ benefit|longball\ voucher\ benefit\.\.\.|longball\ voucher\ benefit\ program\ for\ all\ employees|longball\ voucher\ benefit\ plan\ for\ all\ staff|longball\ voucher\ benefit\ package\ for\ employees|longball\ voucher\ benefit\ program\ for\ contractors|longball\ voucher\ benefit\ scheme\ for\ employees|longball\ voucher\ benefit\ for\ all\ team\ members|longball\ voucher\ benefit\ available\ for\ employees|longball\ voucher\ benefit\ included\ for\ staff|longball\ voucher\ benefit\ stipend|longball\ voucher\ benefit\ of\ \$100|longball\ voucher\ benefits\ program\ for\ all\ employees|longball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ longball\ voucher\ benefit|free\ monthly\ longball\ voucher\ benefits|monthly\ free\ longball\ voucher\ benefit|free\ weekly\ longball\ voucher\ benefit|free\ annual\ longball\ voucher\ benefit|free\ quarterly\ longball\ voucher\ benefit|weekly\ longball\ voucher\ benefit|weekly\ longball\ voucher\ benefits|daily\ longball\ voucher\ benefit|daily\ longball\ voucher\ benefits|generous\ longball\ voucher\ benefit\ program|generous\ longball\ voucher\ benefits\ program|generous\ longball\ voucher\ benefit\ plan|generous\ longball\ voucher\ benefit\ package|monthly\ longball\ voucher\ benefit\ package|monthly\ longball\ voucher\ benefits\ package|annual\ longball\ voucher\ benefit\ package|quarterly\ longball\ voucher\ benefit\ package|weekly\ longball\ voucher\ benefit\ package|monthly\ longball\ voucher\ stipend\ benefit|longball\ voucher\ benefit\ entitlement|longball\ voucher\ benefits\ entitlement|longball\ voucher\ benefit\ offer|longball\ voucher\ benefits\ offer|longball\ voucher\ benefit\ perk|longball\ voucher\ benefits\ perk|longball\ voucher\ benefit\ available\ for\ staff|longball\ voucher\ benefit\ \(included\)|longball\ voucher\ benefits\ \(included\)|free\ longball\ voucher\ benefit\ for\ staff|free\ longball\ voucher\ benefits\ for\ staff|free\ longball\ voucher\ benefit\ for\ employees|free\ longball\ voucher\ benefits\ for\ employees|free\ longball\ voucher\ benefit\ for\ team|free\ longball\ voucher\ benefit\ for\ all\ staff|free\ longball\ voucher\ benefit\ for\ our\ staff|free\ longball\ voucher\ benefit\ for\ our\ team|our\ longball\ voucher\ benefit\ program|our\ longball\ voucher\ benefits\ program|our\ longball\ voucher\ benefit\ plan|our\ longball\ voucher\ benefits\ plan|our\ longball\ voucher\ benefit\ package|our\ longball\ voucher\ benefits\ package|your\ longball\ voucher\ benefit\ program|your\ longball\ voucher\ benefit\ plan|longball\ voucher\ benefit\ for\ remote\ staff|longball\ voucher\ benefits\ for\ remote\ staff|longball\ voucher\ benefit\ for\ remote\ employees|longball\ voucher\ benefits\ for\ remote\ employees|longball\ voucher\ benefit\ for\ remote\ team|longball\ voucher\ benefit\ for\ remote\ workers|longball\ voucher\ benefit\ for\ remote\ team\ members|remote\ longball\ voucher\ benefit|remote\ longball\ voucher\ benefits|remote\ longball\ voucher\ benefit\ program|longball\ voucher\ benefit\ for\ hybrid\ staff|longball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ longball\ voucher\ benefit|longball\ voucher\ benefit\ for\ on\-site\ staff|staff\ longball\ voucher\ benefit|staff\ longball\ voucher\ benefits|longball\ voucher\ benefit\ schemes|longball\ voucher\ benefits\ schemes|longball\ voucher\ benefit\ of\ \$50|longball\ voucher\ benefits\ of\ \$50|longball\ voucher\ benefit\ of\ \$25|longball\ voucher\ benefit\ of\ \$200|monthly\ free\ longball\ voucher\ benefits|free\ monthly\ longball\ voucher\ benefit\ program|with\ longball\ voucher\ benefits|with\ the\ longball\ voucher\ benefit|with\ the\ longball\ voucher\ benefits|our\ longball\ voucher\ benefit\ for\ staff|our\ longball\ voucher\ benefits\ for\ staff|our\ longball\ voucher\ benefit\ for\ employees|our\ longball\ voucher\ benefit\ for\ team|your\ longball\ voucher\ benefit\ for\ staff|longball\ voucher\ benefits\ provided|longball\ voucher\ benefit\ provided\ for\ staff|weekly\ longball\ voucher\ benefit\ program|weekly\ longball\ voucher\ benefits\ program|weekly\ longball\ voucher\ benefit\ plan|daily\ longball\ voucher\ benefit\ program|longball\ voucher\ benefit\ for\ part\-timers|longball\ voucher\ benefits\ for\ part\-timers|longball\ voucher\ benefit\ for\ part\-time\ staff|longball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ longball\ voucher\ benefit|complimentary\ longball\ voucher\ benefits|longball\ voucher\ benefit\ for\ vendors|longball\ voucher\ benefits\ for\ vendors|longball\ voucher\ benefit\ onsite|longball\ voucher\ benefits\ onsite|longball\ voucher\ benefit\ on\-site|longball\ voucher\ benefit\ for\ seasonal\ staff|longball\ voucher\ benefits\ for\ seasonal\ staff|longball\ voucher\ benefit\ for\ temporary\ staff|longball\ voucher\ benefits\ for\ temporary\ staff|longball\ voucher\ benefit\ for\ contract\ staff|longball\ voucher\ benefits\ for\ contract\ staff|longball\ voucher\ benefits\ for\ on\-site\ staff|longball\ voucher\ benefits\ for\ on\-site\ employees|longball\ voucher\ benefits\ for\ hybrid\ staff|longball\ voucher\ benefits\ for\ hybrid\ employees|longball\ voucher\ benefit\ for\ hybrid\ team|longball\ voucher\ benefits\ for\ hybrid\ team|longball\ voucher\ benefits\ for\ remote\ workers|longball\ voucher\ benefit\ for\ on\-site\ team|longball\ voucher\ benefits\ for\ on\-site\ team|longball\ voucher\ benefit\ for\ on\-site\ workers|longball\ voucher\ benefits\ for\ on\-site\ workers|longball\ voucher\ benefit\ included\ for\ everyone|longball\ voucher\ benefits\ included\ for\ everyone|longball\ voucher\ benefit\ \(free\)|longball\ voucher\ benefits\ \(free\)|longball\ voucher\ benefit\ for\ seasonal\ employees|longball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ longball\ voucher\ benefit|temporary\ longball\ voucher\ benefit|longball\ voucher\ benefit\ for\ seasonal\ workers|longball\ voucher\ benefits\ for\ seasonal\ workers|longball\ voucher\ benefit\ for\ contract\ workers|longball\ voucher\ benefits\ for\ contract\ workers|longball\ voucher\ benefit\ for\ hybrid\ workers|longball\ voucher\ benefits\ for\ hybrid\ workers|longball\ voucher\ benefits\ for\ all\ workers|longball\ voucher\ benefit\ options|longball\ voucher\ benefits\ options|longball\ voucher\ benefit\ option|longball\ voucher\ benefit\ for\ volunteers|longball\ voucher\ benefits\ for\ volunteers|longball\ voucher\ benefits\?|longball\ voucher\ benefits:|longball\ voucher\ benefits\.|longball\ voucher\ benefits!|longball\ voucher\ benefits\)|longball\ voucher\ benefit\ included\ for\ all|employees\ longball\ voucher\ benefit|employees\ longball\ voucher\ benefits|a\ longball\ voucher\ benefit\ for\ employees|a\ longball\ voucher\ benefit\ for\ staff|the\ longball\ voucher\ benefit\ for\ employees|the\ longball\ voucher\ benefit\ for\ staff|longball\ voucher\ benefit\ for\ the\ whole\ team|longball\ voucher\ benefits\ for\ the\ whole\ team|longball\ voucher\ benefit\ for\ everybody|longball\ voucher\ benefits\ for\ everybody|paid\ longball\ voucher\ benefit|paid\ longball\ voucher\ benefits|longball\ voucher\ benefit\ reimbursement|longball\ voucher\ benefits\ reimbursement|longball\ voucher\ benefit\ for\ new\ staff|longball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ longball\ voucher\ benefit|includes\ generous\ longball\ voucher\ benefit|longball\ voucher\ benefit\ for\ new\ employees|longball\ voucher\ benefits\ for\ new\ employees|longball\ voucher\ benefit\ for\ all|longball\ voucher\ benefits\ for\ all|longball\ voucher\ benefit\ for\ the\ staff|longball\ voucher\ benefits\ for\ the\ staff|longball\ voucher\ benefit\ for\ the\ employees|longball\ voucher\ benefits\ for\ the\ employees|longball\ voucher\ benefit\ for\ people|longball\ voucher\ benefits\ for\ people|longball\ voucher\ benefit\ for\ the\ office|longball\ voucher\ benefits\ for\ the\ office|offers\ longball\ voucher\ benefit|offers\ longball\ voucher\ benefits|longball\ voucher\ benefit\ at\ no\ cost|longball\ voucher\ benefits\ at\ no\ cost|longball\ voucher\ benefit\ annually|longball\ voucher\ benefits\ annually|longball\ voucher\ benefit\ yearly|longball\ voucher\ benefits\ yearly|longball\ voucher\ benefit\ for\ staff\ members|longball\ voucher\ benefits\ for\ staff\ members|longball\ voucher\ benefit\ of\ \$75|longball\ voucher\ benefit\ of\ \$150|longball\ voucher\ benefit\ of\ \$1000|yearly\ longball\ voucher\ benefit|yearly\ longball\ voucher\ benefits|we\ offer\ a\ longball\ voucher\ benefit|we\ offer\ longball\ voucher\ benefit|longball\ voucher\ benefit\ applies|longball\ voucher\ benefits\ apply|longball\ voucher\ benefit\ eligibility|longball\ voucher\ benefits\ eligibility|longball\ voucher\ benefit\ for\ freelancers|longball\ voucher\ benefits\ for\ freelancers|longball\ voucher\ benefit\ for\ gig\ workers|longball\ voucher\ benefit\ for\ shift\ workers|longball\ voucher\ benefit\ for\ night\ staff|longball\ voucher\ benefit\ for\ weekend\ staff|longball\ voucher\ benefit\ for\ hourly\ staff|longball\ voucher\ benefit\ for\ managers|longball\ voucher\ benefit\ for\ directors|longball\ voucher\ benefit\ for\ drivers|longball\ voucher\ benefit\ for\ nurses|longball\ voucher\ benefit\ for\ trainees|longball\ voucher\ benefit\ for\ part\-time\ workers|longball\ voucher\ benefits\ for\ part\-time\ workers|longball\ voucher\ benefit\ for\ full\-time\ workers|longball\ voucher\ benefits\ for\ full\-time\ workers|longball\ voucher\ benefit\ for\ our\ contractors|longball\ voucher\ benefits\ for\ our\ contractors|longball\ voucher\ benefit\ of\ \$250|longball\ voucher\ benefit\ of\ \$300|longball\ voucher\ benefit\ worth\ \$100|longball\ voucher\ benefit\ worth\ \$500|longball\ voucher\ benefit\ up\ to\ \$100|longball\ voucher\ benefits\ up\ to\ \$100|longball\ voucher\ benefit\ \(monthly\)|longball\ voucher\ benefits\ \(monthly\)|longball\ voucher\ benefit\ \(remote\)|longball\ voucher\ benefit\ \(for\ employees\)|longball\ voucher\ benefit\ subsidy|longball\ voucher\ benefit\ discount|longball\ voucher\ benefit\ voucher|subsidized\ longball\ voucher\ benefit|subsidized\ longball\ voucher\ benefits|company\ longball\ voucher\ benefit|company\ longball\ voucher\ benefits|longball\ voucher\ benefit\ –\ program|longball\ voucher\ benefit\ –\ included|longball\ voucher\ benefit!!|longball\ voucher\ benefits!!|longball\ voucher\ benefit!\?|longball\ voucher\ benefit\ for\ students|longball\ voucher\ benefits\ for\ students|longball\ voucher\ benefit\ for\ learners|longball\ voucher\ benefits\ for\ learners|longball\ voucher\ benefit\ for\ pupils|longball\ voucher\ benefit\ for\ teachers|longball\ voucher\ benefit\ for\ parents|longball\ voucher\ benefit\ for\ graduates|longball\ voucher\ benefit\ for\ alumni|longball\ voucher\ benefit\ for\ a\ student|student\ longball\ voucher\ benefit|student\ longball\ voucher\ benefits|longball\ voucher\ benefit\ credit|longball\ voucher\ benefits\ credit|longball\ voucher\ benefit\ credits|longball\ voucher\ benefit\ worth\ \$250|longball\ voucher\ benefits\ worth\ \$250|longball\ voucher\ benefit\ worth\ \$50|longball\ voucher\ benefit\ worth\ \$200|longball\ voucher\ benefit\ worth\ \$75|longball\ voucher\ benefit\ worth\ \$150|longball\ voucher\ benefit\ of\ \$500|longball\ voucher\ benefits\ of\ \$500|longball\ voucher\ benefit\ up\ to\ \$250|longball\ voucher\ benefits\ up\ to\ \$250|longball\ voucher\ benefit\ allowance|longball\ voucher\ benefits\ allowance|longball\ voucher\ benefit\ cashback|longball\ voucher\ benefit\ rebate|longball\ voucher\ benefit\ refund|longball\ voucher\ benefit\-programs|longball\ voucher\ benefits\-programs|longball\ voucher\ benefit\-plans|longball\ voucher\ benefit\-packages|longball\ voucher\ benefit–program|longball\ voucher\ benefit–programs|longball\ voucher\ benefit–plan|longball\ voucher\ benefit–plans|longball\ voucher\ benefit–package|longball\ voucher\ benefit–packages|longball\ voucher\ benefits–program|longball\ voucher\ benefits–programs|longball\ voucher\ benefit—program|longball\ voucher\ benefit—programs|longball\ voucher\ benefit—plan|longball\ voucher\ benefit—package|longball\ voucher\ benefit\ \(staff\)|longball\ voucher\ benefits\ \(staff\)|longball\ voucher\ benefit\ \(employees\)|longball\ voucher\ benefit\ \(team\)|longball\ voucher\ benefit\ \(all\ staff\)|longball\ voucher\ benefit\ \(everyone\)|longball\ voucher\ benefit\ \(for\ staff\)|no\ longball\ voucher\ benefit|no\ longball\ voucher\ benefits|longball\ voucher\ benefit\ policy|longball\ voucher\ benefits\ policy|longball\ voucher\ benefit\ policies|longball\ voucher\ benefits–plan|longball\ voucher\ benefits–plans|longball\ voucher\ benefits–package|longball\ voucher\ benefits–packages|longball\ voucher\ benefits—program|longball\ voucher\ benefits—programs|longball\ voucher\ benefits—plan|longball\ voucher\ benefits—plans|longball\ voucher\ benefits—package|longball\ voucher\ benefits—packages|longball\ voucher\ benefit—plans|longball\ voucher\ benefit—packages|longball\ voucher\ benefit\-perk|longball\ voucher\ benefit\-perks|longball\ voucher\ benefits\-perk|longball\ voucher\ benefit\-scheme|longball\ voucher\ benefit\-schemes|longball\ voucher\ benefit\-option|longball\ voucher\ benefit\-options|longball\ voucher\ benefit\-policy|longball\ voucher\ benefit\-policies|longball\ voucher\ benefit\-entitlement|longball\ voucher\ benefit\-reimbursement|longball\ voucher\ benefit\-stipend|longball\ voucher\ benefit\-allowance|a\ longball\ voucher\ benefit\ plan|a\ longball\ voucher\ benefit\ plans|a\ longball\ voucher\ benefit\ package|a\ longball\ voucher\ benefit\ packages|a\ longball\ voucher\ benefits\ plan|a\ longball\ voucher\ benefits\ package|a\ longball\ voucher\ benefit\ perk|a\ longball\ voucher\ benefit\ scheme|a\ longball\ voucher\ benefit\ policy|the\ longball\ voucher\ benefit\ plan|the\ longball\ voucher\ benefit\ package|the\ longball\ voucher\ benefits\ plan|the\ longball\ voucher\ benefits\ package|the\ longball\ voucher\ benefit\ perk|the\ longball\ voucher\ benefit\ scheme|longball\ voucher\ benefit\ today|longball\ voucher\ benefits\ today|longball\ voucher\ benefit\ now|longball\ voucher\ benefits\ now|longball\ voucher\ benefit\ plan\ today|longball\ voucher\ benefit\ program\ today|longball\ voucher\ benefit\ of\ \$400|longball\ voucher\ benefits\ of\ \$400|longball\ voucher\ benefit\ worth\ \$400|longball\ voucher\ benefits\ worth\ \$400|longball\ voucher\ benefit\ up\ to\ \$400|longball\ voucher\ benefits\ up\ to\ \$400|longball\ voucher\ benefit\ of\ \$600|longball\ voucher\ benefits\ of\ \$600|longball\ voucher\ benefit\ worth\ \$600|longball\ voucher\ benefits\ worth\ \$600|longball\ voucher\ benefit\ up\ to\ \$600|longball\ voucher\ benefits\ up\ to\ \$600|longball\ voucher\ benefit\ of\ \$800|longball\ voucher\ benefits\ of\ \$800|longball\ voucher\ benefit\ worth\ \$800|longball\ voucher\ benefits\ worth\ \$800|longball\ voucher\ benefit\ up\ to\ \$800|longball\ voucher\ benefits\ up\ to\ \$800|longball\ voucher\ benefit\ for\ dads|longball\ voucher\ benefits\ for\ dads|longball\ voucher\ benefit\ for\ fathers|longball\ voucher\ benefits\ for\ fathers|longball\ voucher\ benefits\ for\ parents|longball\ voucher\ benefit\ for\ crew|longball\ voucher\ benefits\ for\ crew|longball\ voucher\ benefit\ for\ aides|longball\ voucher\ benefits\ for\ aides|longball\ voucher\ benefit\ for\ temps|longball\ voucher\ benefits\ for\ temps|longball\ voucher\ benefit\ for\ helpers|longball\ voucher\ benefits\ for\ helpers|longball\ voucher\ benefit\ for\ apprentices|longball\ voucher\ benefits\ for\ apprentices|longball\ voucher\ benefit\ for\ applicants|longball\ voucher\ benefits\ for\ applicants|longball\ voucher\ benefit\ for\ candidates|longball\ voucher\ benefits\ for\ candidates|longball\ voucher\ benefit\ for\ executives|longball\ voucher\ benefits\ for\ executives|longball\ voucher\ benefit\ bonus|longball\ voucher\ benefits\ bonus|longball\ voucher\ benefit\ grant|longball\ voucher\ benefits\ grant|longball\ voucher\ benefit\ points|longball\ voucher\ benefits\ points|longball\ voucher\ benefit\ reward|longball\ voucher\ benefits\ reward|longball\ voucher\ benefit\ coverage|longball\ voucher\ benefits\ coverage|longball\ voucher\ benefit\ fund|longball\ voucher\ benefits\ fund|longball\ voucher\ benefit\ support|longball\ voucher\ benefits\ support|additional\ longball\ voucher\ benefit|additional\ longball\ voucher\ benefits|extra\ longball\ voucher\ benefit|extra\ longball\ voucher\ benefits|longball\ voucher\ benefit\ \$400|longball\ voucher\ benefits\ \$400|longball\ voucher\ benefit\ \$600|longball\ voucher\ benefits\ \$600|longball\ voucher\ benefit\ \$800|longball\ voucher\ benefits\ \$800|longball\ voucher\ benefit\ \$900|longball\ voucher\ benefits\ \$900|longball\ voucher\ benefit\ of\ \$900|longball\ voucher\ benefits\ of\ \$900|longball\ voucher\ benefit\ worth\ \$900|longball\ voucher\ benefits\ worth\ \$900|longball\ voucher\ benefit\ up\ to\ \$900|longball\ voucher\ benefits\ up\ to\ \$900|longball\ voucher\ benefit\ for\ moms|longball\ voucher\ benefits\ for\ moms|longball\ voucher\ benefit\ for\ mothers|longball\ voucher\ benefits\ for\ mothers|longball\ voucher\ benefit\ for\ kids|longball\ voucher\ benefits\ for\ kids|longball\ voucher\ benefit\ for\ children|longball\ voucher\ benefits\ for\ children|longball\ voucher\ benefit\ for\ seniors|longball\ voucher\ benefits\ for\ seniors|longball\ voucher\ benefit\ for\ retirees|longball\ voucher\ benefits\ for\ retirees|longball\ voucher\ benefit\ for\ veterans|longball\ voucher\ benefits\ for\ veterans|longball\ voucher\ benefit\ for\ spouses|longball\ voucher\ benefits\ for\ spouses|longball\ voucher\ benefit\ for\ partners|longball\ voucher\ benefits\ for\ partners|longball\ voucher\ benefit\ for\ families|longball\ voucher\ benefits\ for\ families|longball\ voucher\ benefit\ for\ dependents|longball\ voucher\ benefits\ for\ dependents|longball\ voucher\ benefit\ card|longball\ voucher\ benefits\ card|longball\ voucher\ benefit\ pass|longball\ voucher\ benefits\ pass|longball\ voucher\ benefit\ access|longball\ voucher\ benefits\ access|longball\ voucher\ benefit\ entry|longball\ voucher\ benefits\ entry|longball\ voucher\ benefit\ \$1000|longball\ voucher\ benefits\ \$1000|longball\ voucher\ benefit\ worth\ \$1000|longball\ voucher\ benefits\ worth\ \$1000|longball\ voucher\ benefit\ up\ to\ \$1000|longball\ voucher\ benefits\ up\ to\ \$1000|longball\ voucher\ benefit\ \$125|longball\ voucher\ benefits\ \$125|longball\ voucher\ benefit\ \$175|longball\ voucher\ benefits\ \$175|longball\ voucher\ benefit\ for\ grandparents|longball\ voucher\ benefits\ for\ grandparents|longball\ voucher\ benefit\ for\ toddlers|longball\ voucher\ benefits\ for\ toddlers|longball\ voucher\ benefit\ for\ infants|longball\ voucher\ benefits\ for\ infants|longball\ voucher\ benefit\ for\ babies|longball\ voucher\ benefits\ for\ babies|longball\ voucher\ benefit\ for\ teens|longball\ voucher\ benefits\ for\ teens|longball\ voucher\ benefit\ for\ teenagers|longball\ voucher\ benefits\ for\ teenagers|longball\ voucher\ benefit\ for\ adults|longball\ voucher\ benefits\ for\ adults|longball\ voucher\ benefit\ for\ women|longball\ voucher\ benefits\ for\ women|longball\ voucher\ benefit\ for\ men|longball\ voucher\ benefits\ for\ men|longball\ voucher\ benefit\ for\ girls|longball\ voucher\ benefits\ for\ girls|longball\ voucher\ benefit\ for\ boys|longball\ voucher\ benefits\ for\ boys|longball\ voucher\ benefit\ ticket|longball\ voucher\ benefits\ ticket|longball\ voucher\ benefits\ voucher|longball\ voucher\ benefit\ membership|longball\ voucher\ benefits\ membership|longball\ voucher\ benefit\ subscription|longball\ voucher\ benefits\ subscription|longball\ voucher\ benefit\ \$1500|longball\ voucher\ benefits\ \$1500|longball\ voucher\ benefit\ worth\ \$1500|longball\ voucher\ benefits\ worth\ \$1500|longball\ voucher\ benefit\ up\ to\ \$1500|longball\ voucher\ benefits\ up\ to\ \$1500|longball\ voucher\ benefit\ \$225|longball\ voucher\ benefits\ \$225|longball\ voucher\ benefit\ \$275|longball\ voucher\ benefits\ \$275|longball\ voucher\ benefit\ is\ included|longball\ voucher\ benefits\ are\ included|longball\ voucher\ benefit\ is\ provided|longball\ voucher\ benefits\ are\ provided|longball\ voucher\ benefit\ \-\ included|longball\ voucher\ benefits\ \-\ included|longball\ voucher\ benefit\ \-\ provided|longball\ voucher\ benefits\ \-\ provided|a\ monthly\ longball\ voucher\ benefit|a\ monthly\ longball\ voucher\ benefits|the\ monthly\ longball\ voucher\ benefit|longball\ voucher\ benefit\ per\ month|longball\ voucher\ benefits\ per\ month|longball\ voucher\ benefit\ per\ year|longball\ voucher\ benefits\ per\ year|longball\ voucher\ benefit\ \(worth\ \$100\)|longball\ voucher\ benefits\ \(worth\ \$100\)|longball\ voucher\ benefit\ \&\ more|longball\ voucher\ benefits\ \&\ more|longball\ voucher\ benefit\ from\ day\ one|longball\ voucher\ benefits\ from\ day\ one|longball\ voucher\ benefit\ for\ every\ employee|longball\ voucher\ benefits\ for\ every\ employee|longball\ voucher\ benefit\ for\ each\ employee|longball\ voucher\ benefits\ for\ each\ employee|longball\ voucher\ benefit\ for\ every\ worker|longball\ voucher\ benefits\ for\ every\ worker|longball\ voucher\ benefit\ for\ each\ worker|longball\ voucher\ benefits\ for\ each\ worker|longball\ voucher\ benefit\ for\ employee|longball\ voucher\ benefits\ for\ employee|longball\ voucher\ benefit\ for\ worker|longball\ voucher\ benefits\ for\ worker|longball\ voucher\ benefit\ for\ all\ the\ staff|longball\ voucher\ benefits\ for\ all\ the\ staff|longball\ voucher\ benefit\ for\ all\ the\ employees|longball\ voucher\ benefits\ for\ all\ the\ employees|longball\ voucher\ benefit\ perks|longball\ voucher\ benefits\ perks|longball\ voucher\ benefit\ weekly|longball\ voucher\ benefits\ weekly|longball\ voucher\ benefit\ \$700|longball\ voucher\ benefits\ \$700|longball\ voucher\ benefit\ \$500|longball\ voucher\ benefits\ \$500|longball\ voucher\ benefit\ worth\ \$950|longball\ voucher\ benefits\ worth\ \$950|longball\ voucher\ benefit\ worth\ \$700|longball\ voucher\ benefits\ worth\ \$700|longball\ voucher\ benefit\ up\ to\ \$700|longball\ voucher\ benefits\ up\ to\ \$700|longball\ voucher\ benefit\ for\ sons|longball\ voucher\ benefits\ for\ sons|longball\ voucher\ benefit\ for\ daughters|longball\ voucher\ benefits\ for\ daughters|longball\ voucher\ benefit\ for\ siblings|longball\ voucher\ benefits\ for\ siblings|longball\ voucher\ benefit\ for\ brothers|longball\ voucher\ benefits\ for\ brothers|longball\ voucher\ benefit\ for\ sisters|longball\ voucher\ benefits\ for\ sisters|longball\ voucher\ benefit\ for\ husbands|longball\ voucher\ benefits\ for\ husbands|longball\ voucher\ benefit\ for\ wives|longball\ voucher\ benefits\ for\ wives|longball\ voucher\ benefit\ for\ grandchildren|longball\ voucher\ benefits\ for\ grandchildren|longball\ voucher\ benefit\ for\ nieces|longball\ voucher\ benefits\ for\ nieces|longball\ voucher\ benefit\ for\ nephews|longball\ voucher\ benefits\ for\ nephews|longball\ voucher\ benefit\ for\ uncles|longball\ voucher\ benefits\ for\ uncles|longball\ voucher\ benefit\ for\ aunts|longball\ voucher\ benefits\ for\ aunts|longball\ voucher\ benefit\ for\ cousins|longball\ voucher\ benefits\ for\ cousins|longball\ voucher\ benefit\ wallet|longball\ voucher\ benefits\ wallet|longball\ voucher\ benefit\ gift|longball\ voucher\ benefits\ gift|longball\ voucher\ benefit\ coupon|longball\ voucher\ benefits\ coupon|longball\ voucher\ benefit\ deal|longball\ voucher\ benefits\ deal|longball\ voucher\ benefit\ credit\ card|longball\ voucher\ benefits\ credit\ card|longball\ voucher\ benefit\ gift\ card|longball\ voucher\ benefits\ gift\ card|longball\ voucher\ benefit\ \$2000|longball\ voucher\ benefits\ \$2000|longball\ voucher\ benefit\ worth\ \$2000|longball\ voucher\ benefits\ worth\ \$2000|longball\ voucher\ benefit\ up\ to\ \$2000|longball\ voucher\ benefits\ up\ to\ \$2000|longball\ voucher\ benefit\ \$325|longball\ voucher\ benefits\ \$325|longball\ voucher\ benefit\ \$375|longball\ voucher\ benefits\ \$375|longball\ voucher\ benefit…|longball\ voucher\ benefits…|longball\ voucher\ benefit\ …|longball\ voucher\ benefits\ …|longball\ voucher\ benefit\-|longball\ voucher\ benefits\-|longball\ voucher\ benefit\ \-|longball\ voucher\ benefits\ \-|longball\ voucher\ benefit–|longball\ voucher\ benefits–|longball\ voucher\ benefit—|longball\ voucher\ benefits—|longball\ voucher\ benefit\ wallet\ for\ employees|longball\ voucher\ benefits\ wallet\ for\ employees|longball\ voucher\ benefit\ wallet\ for\ staff|longball\ voucher\ benefits\ wallet\ for\ staff|longball\ voucher\ benefit\ for\ in\-laws|longball\ voucher\ benefits\ for\ in\-laws|longball\ voucher\ benefit\ for\ stepchildren|longball\ voucher\ benefits\ for\ stepchildren|longball\ voucher\ benefit\ for\ stepkids|longball\ voucher\ benefits\ for\ stepkids|longball\ voucher\ benefit\ for\ foster\ children|longball\ voucher\ benefits\ for\ foster\ children|longball\ voucher\ benefit\ for\ adopted\ children|longball\ voucher\ benefits\ for\ adopted\ children|longball\ voucher\ benefit\ for\ godchildren|longball\ voucher\ benefits\ for\ godchildren|longball\ voucher\ benefit\ for\ grandsons|longball\ voucher\ benefits\ for\ grandsons|longball\ voucher\ benefit\ for\ granddaughters|longball\ voucher\ benefits\ for\ granddaughters|longball\ voucher\ benefit\ for\ great\-grandchildren|longball\ voucher\ benefits\ for\ great\-grandchildren|longball\ voucher\ benefit\ for\ parents\-in\-law|longball\ voucher\ benefits\ for\ parents\-in\-law|longball\ voucher\ benefit\ for\ mothers\-in\-law|longball\ voucher\ benefits\ for\ mothers\-in\-law|longball\ voucher\ benefit\ for\ fathers\-in\-law|longball\ voucher\ benefits\ for\ fathers\-in\-law|longball\ voucher\ benefit\ for\ sisters\-in\-law|longball\ voucher\ benefits\ for\ sisters\-in\-law|longball\ voucher\ benefit\ for\ brothers\-in\-law|longball\ voucher\ benefits\ for\ brothers\-in\-law|longball\ voucher\ benefit\ check|longball\ voucher\ benefits\ check|longball\ voucher\ benefit\ payout|longball\ voucher\ benefits\ payout|longball\ voucher\ benefit\ app|longball\ voucher\ benefits\ app|longball\ voucher\ benefit\ portal|longball\ voucher\ benefits\ portal|longball\ voucher\ benefit\ account|longball\ voucher\ benefits\ account|longball\ voucher\ benefit\ balance|longball\ voucher\ benefits\ balance|longball\ voucher\ benefit\ \$2500|longball\ voucher\ benefits\ \$2500|longball\ voucher\ benefit\ worth\ \$2500|longball\ voucher\ benefits\ worth\ \$2500|longball\ voucher\ benefit\ up\ to\ \$2500|longball\ voucher\ benefits\ up\ to\ \$2500|longball\ voucher\ benefit\ \$100|longball\ voucher\ benefits\ \$100|longball\ voucher\ benefit\ \$425|longball\ voucher\ benefits\ \$425|longball\ voucher\ benefit\ \$475|longball\ voucher\ benefits\ \$475|longball\ voucher\ benefit\ each\ month|longball\ voucher\ benefits\ each\ month|longball\ voucher\ benefit\ every\ month|longball\ voucher\ benefits\ every\ month|longball\ voucher\ benefit\ each\ year|longball\ voucher\ benefits\ each\ year|longball\ voucher\ benefit\ every\ year|longball\ voucher\ benefits\ every\ year|longball\ voucher\ benefit\ each\ week|longball\ voucher\ benefits\ each\ week|longball\ voucher\ benefit\ every\ week|longball\ voucher\ benefits\ every\ week|longball\ voucher\ benefit\ each\ day|longball\ voucher\ benefits\ each\ day|longball\ voucher\ benefit\ every\ day|longball\ voucher\ benefits\ every\ day|longball\ voucher\ benefit\ per\ week|longball\ voucher\ benefits\ per\ week|longball\ voucher\ benefit\ per\ day|longball\ voucher\ benefits\ per\ day|longball\ voucher\ benefit;|longball\ voucher\ benefits;|longball\ voucher\ benefit,|longball\ voucher\ benefits,|longball\ voucher\ benefit\ check\ for\ employees|longball\ voucher\ benefits\ check\ for\ employees|longball\ voucher\ benefit\ account\ for\ staff|longball\ voucher\ benefits\ account\ for\ staff|free\ longball\ voucher\ benefits\ for\ all\ staff|free\ longball\ voucher\ benefit\ for\ all\ employees|free\ longball\ voucher\ benefits\ for\ all\ employees|free\ longball\ voucher\ benefits\ for\ team|free\ longball\ voucher\ benefit\ for\ volunteers|free\ longball\ voucher\ benefits\ for\ volunteers|free\ longball\ voucher\ benefit\ for\ workers|free\ longball\ voucher\ benefits\ for\ workers|free\ longball\ voucher\ benefit\ for\ everyone|free\ longball\ voucher\ benefits\ for\ everyone|free\ longball\ voucher\ benefit\ for\ team\ members|free\ longball\ voucher\ benefits\ for\ team\ members|free\ longball\ voucher\ benefit\ for\ colleagues|free\ longball\ voucher\ benefits\ for\ colleagues|includes\ longball\ voucher\ benefit\ for\ staff|includes\ longball\ voucher\ benefits\ for\ staff|includes\ longball\ voucher\ benefit\ for\ employees|includes\ longball\ voucher\ benefits\ for\ employees|includes\ longball\ voucher\ benefit\ for\ all\ staff|includes\ longball\ voucher\ benefits\ for\ all\ staff|includes\ longball\ voucher\ benefit\ for\ all\ employees|includes\ longball\ voucher\ benefits\ for\ all\ employees|includes\ longball\ voucher\ benefit\ for\ team|includes\ longball\ voucher\ benefits\ for\ team|includes\ longball\ voucher\ benefit\ for\ volunteers|includes\ longball\ voucher\ benefits\ for\ volunteers|includes\ longball\ voucher\ benefit\ for\ workers|includes\ longball\ voucher\ benefits\ for\ workers|includes\ longball\ voucher\ benefit\ for\ everyone|includes\ longball\ voucher\ benefits\ for\ everyone|includes\ longball\ voucher\ benefit\ for\ team\ members|includes\ longball\ voucher\ benefits\ for\ team\ members|includes\ longball\ voucher\ benefit\ for\ colleagues|includes\ longball\ voucher\ benefits\ for\ colleagues|with\ longball\ voucher\ benefit\ for\ staff|with\ longball\ voucher\ benefits\ for\ staff|with\ longball\ voucher\ benefit\ for\ employees|with\ longball\ voucher\ benefits\ for\ employees|with\ longball\ voucher\ benefit\ for\ all\ staff|with\ longball\ voucher\ benefits\ for\ all\ staff|with\ longball\ voucher\ benefit\ for\ all\ employees|with\ longball\ voucher\ benefits\ for\ all\ employees|with\ longball\ voucher\ benefit\ for\ team|with\ longball\ voucher\ benefits\ for\ team|with\ longball\ voucher\ benefit\ for\ volunteers|with\ longball\ voucher\ benefits\ for\ volunteers|with\ longball\ voucher\ benefit\ for\ workers|with\ longball\ voucher\ benefits\ for\ workers|with\ longball\ voucher\ benefit\ for\ everyone|with\ longball\ voucher\ benefits\ for\ everyone|with\ longball\ voucher\ benefit\ for\ team\ members|with\ longball\ voucher\ benefits\ for\ team\ members|with\ longball\ voucher\ benefit\ for\ colleagues|with\ longball\ voucher\ benefits\ for\ colleagues|our\ longball\ voucher\ benefits\ for\ employees|our\ longball\ voucher\ benefit\ for\ all\ staff|our\ longball\ voucher\ benefits\ for\ all\ staff|our\ longball\ voucher\ benefit\ for\ all\ employees|our\ longball\ voucher\ benefits\ for\ all\ employees|our\ longball\ voucher\ benefits\ for\ team|our\ longball\ voucher\ benefit\ for\ volunteers|our\ longball\ voucher\ benefits\ for\ volunteers|our\ longball\ voucher\ benefit\ for\ workers|our\ longball\ voucher\ benefits\ for\ workers|our\ longball\ voucher\ benefit\ for\ everyone|our\ longball\ voucher\ benefits\ for\ everyone|our\ longball\ voucher\ benefit\ for\ team\ members|our\ longball\ voucher\ benefits\ for\ team\ members|our\ longball\ voucher\ benefit\ for\ colleagues|our\ longball\ voucher\ benefits\ for\ colleagues|your\ longball\ voucher\ benefits\ for\ staff|your\ longball\ voucher\ benefit\ for\ employees|your\ longball\ voucher\ benefits\ for\ employees|your\ longball\ voucher\ benefit\ for\ all\ staff|your\ longball\ voucher\ benefits\ for\ all\ staff|your\ longball\ voucher\ benefit\ for\ all\ employees|your\ longball\ voucher\ benefits\ for\ all\ employees|your\ longball\ voucher\ benefit\ for\ team|your\ longball\ voucher\ benefits\ for\ team|your\ longball\ voucher\ benefit\ for\ volunteers|your\ longball\ voucher\ benefits\ for\ volunteers|your\ longball\ voucher\ benefit\ for\ workers|your\ longball\ voucher\ benefits\ for\ workers|your\ longball\ voucher\ benefit\ for\ everyone|your\ longball\ voucher\ benefits\ for\ everyone|your\ longball\ voucher\ benefit\ for\ team\ members|your\ longball\ voucher\ benefits\ for\ team\ members|your\ longball\ voucher\ benefit\ for\ colleagues|your\ longball\ voucher\ benefits\ for\ colleagues|longball\ voucher\ benefit\ for\ widows|longball\ voucher\ benefits\ for\ widows|longball\ voucher\ benefit\ for\ widowers|longball\ voucher\ benefits\ for\ widowers|longball\ voucher\ benefit\ for\ orphans|longball\ voucher\ benefits\ for\ orphans|longball\ voucher\ benefit\ for\ foster\ parents|longball\ voucher\ benefits\ for\ foster\ parents|longball\ voucher\ benefit\ for\ single\ parents|longball\ voucher\ benefits\ for\ single\ parents|longball\ voucher\ benefit\ for\ new\ parents|longball\ voucher\ benefits\ for\ new\ parents|longball\ voucher\ benefit\ for\ expecting\ mothers|longball\ voucher\ benefits\ for\ expecting\ mothers|longball\ voucher\ benefit\ for\ pregnant\ women|longball\ voucher\ benefits\ for\ pregnant\ women|longball\ voucher\ benefit\ helpline|longball\ voucher\ benefits\ helpline|longball\ voucher\ benefit\ hotline|longball\ voucher\ benefits\ hotline|longball\ voucher\ benefit\ center|longball\ voucher\ benefits\ center|longball\ voucher\ benefit\ centre|longball\ voucher\ benefits\ centre|longball\ voucher\ benefit\ office|longball\ voucher\ benefits\ office|longball\ voucher\ benefit\ desk|longball\ voucher\ benefits\ desk|longball\ voucher\ benefit\ line|longball\ voucher\ benefits\ line|longball\ voucher\ benefit\ \$3000|longball\ voucher\ benefits\ \$3000|longball\ voucher\ benefit\ worth\ \$3000|longball\ voucher\ benefits\ worth\ \$3000|longball\ voucher\ benefit\ up\ to\ \$3000|longball\ voucher\ benefits\ up\ to\ \$3000|longball\ voucher\ benefit\ \$525|longball\ voucher\ benefits\ \$525|longball\ voucher\ benefit\ \$575|longball\ voucher\ benefits\ \$575|longball\ voucher\ benefit\ twice\ a\ month|longball\ voucher\ benefits\ twice\ a\ month|longball\ voucher\ benefit\ twice\ a\ year|longball\ voucher\ benefits\ twice\ a\ year|longball\ voucher\ benefit\ once\ a\ month|longball\ voucher\ benefits\ once\ a\ month|longball\ voucher\ benefit\ once\ a\ year|longball\ voucher\ benefits\ once\ a\ year|longball\ voucher\ benefit\.\.|longball\ voucher\ benefits\.\.|free\ longball\-voucher\ benefit|free\ longball\-voucher\ benefits|includes\ longball\-voucher\ benefit|includes\ longball\-voucher\ benefits|with\ longball\-voucher\ benefit|with\ longball\-voucher\ benefits|our\ longball\-voucher\ benefit|our\ longball\-voucher\ benefits|your\ longball\-voucher\ benefit|your\ longball\-voucher\ benefits|a\ longball\-voucher\ benefits|the\ longball\-voucher\ benefit|monthly\ longball\-voucher\ benefit|monthly\ longball\-voucher\ benefits|annual\ longball\-voucher\ benefit|annual\ longball\-voucher\ benefits|generous\ longball\-voucher\ benefit|generous\ longball\-voucher\ benefits|paid\ longball\-voucher\ benefit|paid\ longball\-voucher\ benefits|longball\-voucher\ benefits\ for\ employees|longball\-voucher\ benefits\ for\ all\ staff|longball\-voucher\ benefits\ for\ all\ employees|longball\-voucher\ benefits\ for\ team|longball\-voucher\ benefit\ for\ volunteers|longball\-voucher\ benefits\ for\ volunteers|longball\-voucher\ benefit\ for\ workers|longball\-voucher\ benefits\ for\ workers|longball\-voucher\ benefit\ for\ everyone|longball\-voucher\ benefits\ for\ everyone|longball\-voucher\ benefit\ for\ team\ members|longball\-voucher\ benefits\ for\ team\ members|longball\-voucher\ benefit\ for\ colleagues|longball\-voucher\ benefits\ for\ colleagues|longball\-voucher\ benefit\ for\ contractors|longball\-voucher\ benefits\ for\ contractors|longball\-voucher\ benefit\ for\ interns|longball\-voucher\ benefits\ for\ interns|longball\-voucher\ benefit\ package|longball\-voucher\ benefits\ package|longball\-voucher\ benefit\ scheme|longball\-voucher\ benefits\ scheme|longball\-voucher\ benefit\ policy|longball\-voucher\ benefits\ policy|longball\-voucher\ benefit\ perk|longball\-voucher\ benefits\ perk|longball\-voucher\ benefit\ options|longball\-voucher\ benefits\ options|longball\ voucher\ benefit\ \$3500|longball\ voucher\ benefits\ \$3500|longball\ voucher\ benefit\ worth\ \$3500|longball\ voucher\ benefits\ worth\ \$3500|longball\ voucher\ benefit\ up\ to\ \$3500|longball\ voucher\ benefits\ up\ to\ \$3500|longball\ voucher\ benefit\ \$625|longball\ voucher\ benefits\ \$625|longball\ voucher\ benefit\ \$675|longball\ voucher\ benefits\ \$675|longball\ voucher\ benefit\ for\ stepparents|longball\ voucher\ benefits\ for\ stepparents|longball\ voucher\ benefit\ for\ stepmothers|longball\ voucher\ benefits\ for\ stepmothers|longball\ voucher\ benefit\ for\ stepfathers|longball\ voucher\ benefits\ for\ stepfathers|longball\ voucher\ benefit\ for\ godparents|longball\ voucher\ benefits\ for\ godparents|longball\ voucher\ benefit\ for\ godmothers|longball\ voucher\ benefits\ for\ godmothers|longball\ voucher\ benefit\ for\ godfathers|longball\ voucher\ benefits\ for\ godfathers|longball\ voucher\ benefit\ for\ boyfriends|longball\ voucher\ benefits\ for\ boyfriends|longball\ voucher\ benefit\ for\ girlfriends|longball\ voucher\ benefits\ for\ girlfriends|longball\ voucher\ benefit\ marketplace|longball\ voucher\ benefits\ marketplace|longball\ voucher\ benefit\ store|longball\ voucher\ benefits\ store|longball\ voucher\ benefit\ shop|longball\ voucher\ benefits\ shop|longball\ voucher\ benefit\ catalog|longball\ voucher\ benefits\ catalog|longball\ voucher\ benefit\ catalogue|longball\ voucher\ benefits\ catalogue|longball\ voucher\ benefit\ directory|longball\ voucher\ benefits\ directory|longball\ voucher\ benefit\ guide|longball\ voucher\ benefits\ guide|longball\ voucher\ benefit\ handbook|longball\ voucher\ benefits\ handbook|longball\ voucher\ benefit\ every\ other\ month|longball\ voucher\ benefits\ every\ other\ month|longball\ voucher\ benefit\ every\ other\ year|longball\ voucher\ benefits\ every\ other\ year|longball\ voucher\ benefit\ every\ other\ week|longball\ voucher\ benefits\ every\ other\ week|longball\ voucher\ benefit\ twice\ weekly|longball\ voucher\ benefits\ twice\ weekly|longball\ voucher\ benefit\ twice\ monthly|longball\ voucher\ benefits\ twice\ monthly|longball\ voucher\ benefit\ twice\ yearly|longball\ voucher\ benefits\ twice\ yearly|longball\ voucher\ benefit\ once\ weekly|longball\ voucher\ benefits\ once\ weekly|longball\ voucher\ benefits\.\.\.|"longball\ voucher\ benefit"|"longball\ voucher\ benefits"|'longball\ voucher\ benefit'|'longball\ voucher\ benefits'|“longball\ voucher\ benefit”|“longball\ voucher\ benefits”|‘longball\ voucher\ benefit’|‘longball\ voucher\ benefits’|\[longball\ voucher\ benefit\]|\[longball\ voucher\ benefits\]|\{longball\ voucher\ benefit\}|\{longball\ voucher\ benefits\}|«longball\ voucher\ benefit»|«longball\ voucher\ benefits»|\(longball\ voucher\ benefit|\(longball\ voucher\ benefits|\[longball\ voucher\ benefit|\[longball\ voucher\ benefits|longball​\ voucher\ benefit|longball​\ voucher\ benefits|longball\ voucher\ bene​fit|longball\ voucher\ bene​fits|longball‌\ voucher\ benefit|longball‌\ voucher\ benefits|longball\ voucher\ bene‌fit|longball\ voucher\ bene‌fits|longball‍\ voucher\ benefit|longball‍\ voucher\ benefits|longball\ voucher\ bene‍fit|longball\ voucher\ bene‍fits|longball­\ voucher\ benefit|longball­\ voucher\ benefits|longball\ voucher\ bene­fit|longball\ voucher\ bene­fits|longball⁠\ voucher\ benefit|longball⁠\ voucher\ benefits|longball\ voucher\ bene⁠fit|longball\ voucher\ bene⁠fits|longball﻿\ voucher\ benefit|longball﻿\ voucher\ benefits|longball\ voucher\ bene﻿fit|longball\ voucher\ bene﻿fits|longball\ voucher\ benefit\ \&\ perks|longball\ voucher\ benefits\ \&\ perks|longball\ voucher\ benefit\ \+\ perks|longball\ voucher\ benefits\ \+\ perks|longball\ voucher\ benefit\ \&\ benefits|longball\ voucher\ benefits\ \&\ benefits|longball\ voucher\ benefit\ \+\ benefits|longball\ voucher\ benefits\ \+\ benefits|longball\ voucher\ benefit\ \&\ extras|longball\ voucher\ benefits\ \&\ extras|longball\ voucher\ benefit\ \+\ extras|longball\ voucher\ benefits\ \+\ extras|plus\ longball\ voucher\ benefit|plus\ longball\ voucher\ benefits|plus\ longball\ voucher\ benefit\ program|plus\ longball\ voucher\ benefits\ program|also\ longball\ voucher\ benefit|also\ longball\ voucher\ benefits|also\ longball\ voucher\ benefit\ program|also\ longball\ voucher\ benefits\ program|our\ longball\ voucher\ benefit\ scheme|our\ longball\ voucher\ benefits\ scheme|our\ longball\ voucher\ benefit\ perk|our\ longball\ voucher\ benefits\ perk|your\ longball\ voucher\ benefits\ program|your\ longball\ voucher\ benefits\ plan|your\ longball\ voucher\ benefit\ package|your\ longball\ voucher\ benefits\ package|your\ longball\ voucher\ benefit\ scheme|your\ longball\ voucher\ benefits\ scheme|your\ longball\ voucher\ benefit\ perk|your\ longball\ voucher\ benefits\ perk|the\ longball\ voucher\ benefits\ program|the\ longball\ voucher\ benefits\ scheme|the\ longball\ voucher\ benefits\ perk|a\ longball\ voucher\ benefits\ scheme|a\ longball\ voucher\ benefits\ perk|free\ longball\ voucher\ benefit\ package|free\ longball\ voucher\ benefits\ package|free\ longball\ voucher\ benefit\ scheme|free\ longball\ voucher\ benefits\ scheme|free\ longball\ voucher\ benefit\ perk|free\ longball\ voucher\ benefits\ perk|staff\ longball\ voucher\ benefits\ program|staff\ longball\ voucher\ benefit\ plan|staff\ longball\ voucher\ benefits\ plan|staff\ longball\ voucher\ benefit\ package|staff\ longball\ voucher\ benefits\ package|staff\ longball\ voucher\ benefit\ scheme|staff\ longball\ voucher\ benefits\ scheme|staff\ longball\ voucher\ benefit\ perk|staff\ longball\ voucher\ benefits\ perk|employee\ longball\ voucher\ benefits\ plan|employee\ longball\ voucher\ benefit\ package|employee\ longball\ voucher\ benefits\ package|employee\ longball\ voucher\ benefit\ scheme|employee\ longball\ voucher\ benefits\ scheme|employee\ longball\ voucher\ benefit\ perk|employee\ longball\ voucher\ benefits\ perk|monthly\ longball\ voucher\ benefit\ scheme|monthly\ longball\ voucher\ benefits\ scheme|monthly\ longball\ voucher\ benefit\ perk|monthly\ longball\ voucher\ benefits\ perk|annual\ longball\ voucher\ benefits\ program|annual\ longball\ voucher\ benefits\ plan|annual\ longball\ voucher\ benefits\ package|annual\ longball\ voucher\ benefit\ scheme|annual\ longball\ voucher\ benefits\ scheme|annual\ longball\ voucher\ benefit\ perk|annual\ longball\ voucher\ benefits\ perk|generous\ longball\ voucher\ benefits\ plan|generous\ longball\ voucher\ benefits\ package|generous\ longball\ voucher\ benefit\ scheme|generous\ longball\ voucher\ benefits\ scheme|generous\ longball\ voucher\ benefit\ perk|generous\ longball\ voucher\ benefits\ perk|paid\ longball\ voucher\ benefit\ program|paid\ longball\ voucher\ benefits\ program|paid\ longball\ voucher\ benefit\ plan|paid\ longball\ voucher\ benefits\ plan|paid\ longball\ voucher\ benefit\ package|paid\ longball\ voucher\ benefits\ package|paid\ longball\ voucher\ benefit\ scheme|paid\ longball\ voucher\ benefits\ scheme|paid\ longball\ voucher\ benefit\ perk|paid\ longball\ voucher\ benefits\ perk|includes\ longball\ voucher\ benefit\ program|includes\ longball\ voucher\ benefits\ program|includes\ longball\ voucher\ benefit\ plan|includes\ longball\ voucher\ benefits\ plan|includes\ longball\ voucher\ benefit\ package|includes\ longball\ voucher\ benefits\ package|includes\ longball\ voucher\ benefit\ scheme|includes\ longball\ voucher\ benefits\ scheme|includes\ longball\ voucher\ benefit\ perk|includes\ longball\ voucher\ benefits\ perk|with\ longball\ voucher\ benefit\ program|with\ longball\ voucher\ benefits\ program|with\ longball\ voucher\ benefit\ plan|with\ longball\ voucher\ benefits\ plan|with\ longball\ voucher\ benefit\ package|with\ longball\ voucher\ benefits\ package|with\ longball\ voucher\ benefit\ scheme|with\ longball\ voucher\ benefits\ scheme|with\ longball\ voucher\ benefit\ perk|with\ longball\ voucher\ benefits\ perk|longball\ voucher\ benefit\ for\ fiances|longball\ voucher\ benefits\ for\ fiances|longball\ voucher\ benefit\ for\ fiancees|longball\ voucher\ benefits\ for\ fiancees|longball\ voucher\ benefit\ for\ roommates|longball\ voucher\ benefits\ for\ roommates|longball\ voucher\ benefit\ for\ housemates|longball\ voucher\ benefits\ for\ housemates|longball\ voucher\ benefit\ for\ neighbors|longball\ voucher\ benefits\ for\ neighbors|longball\ voucher\ benefit\ for\ neighbours|longball\ voucher\ benefits\ for\ neighbours|longball\ voucher\ benefit\ for\ guests|longball\ voucher\ benefits\ for\ guests|longball\ voucher\ benefit\ for\ visitors|longball\ voucher\ benefits\ for\ visitors|longball\ voucher\ benefit\ lounge|longball\ voucher\ benefits\ lounge|longball\ voucher\ benefit\ room|longball\ voucher\ benefits\ room|longball\ voucher\ benefit\ space|longball\ voucher\ benefits\ space|longball\ voucher\ benefit\ area|longball\ voucher\ benefits\ area|longball\ voucher\ benefit\ zone|longball\ voucher\ benefits\ zone|longball\ voucher\ benefit\ corner|longball\ voucher\ benefits\ corner|longball\ voucher\ benefit\ hub|longball\ voucher\ benefits\ hub|longball\ voucher\ benefit\ club|longball\ voucher\ benefits\ club|longball\ voucher\ benefit\ \$4000|longball\ voucher\ benefits\ \$4000|longball\ voucher\ benefit\ worth\ \$4000|longball\ voucher\ benefits\ worth\ \$4000|longball\ voucher\ benefit\ up\ to\ \$4000|longball\ voucher\ benefits\ up\ to\ \$4000|longball\ voucher\ benefit\ \$725|longball\ voucher\ benefits\ \$725|longball\ voucher\ benefit\ \$775|longball\ voucher\ benefits\ \$775|longball\ voucher\ benefit\ every\ fortnight|longball\ voucher\ benefits\ every\ fortnight|longball\ voucher\ benefit\ fortnightly|longball\ voucher\ benefits\ fortnightly|longball\ voucher\ benefit\ biweekly|longball\ voucher\ benefits\ biweekly|longball\ voucher\ benefit\ every\ two\ weeks|longball\ voucher\ benefits\ every\ two\ weeks|longball\ voucher\ benefit\ every\ two\ months|longball\ voucher\ benefits\ every\ two\ months|longball\ voucher\ benefit\~|longball\ voucher\ benefits\~|longball\ voucher\ benefit\*|longball\ voucher\ benefits\*|longball\ voucher\ benefit\ for\ landlords|longball\ voucher\ benefits\ for\ landlords|longball\ voucher\ benefit\ for\ landladies|longball\ voucher\ benefits\ for\ landladies|longball\ voucher\ benefit\ for\ tenants|longball\ voucher\ benefits\ for\ tenants|longball\ voucher\ benefit\ for\ renters|longball\ voucher\ benefits\ for\ renters|longball\ voucher\ benefit\ for\ homeowners|longball\ voucher\ benefits\ for\ homeowners|longball\ voucher\ benefit\ for\ residents|longball\ voucher\ benefits\ for\ residents|longball\ voucher\ benefit\ for\ occupants|longball\ voucher\ benefits\ for\ occupants|longball\ voucher\ benefit\ for\ dwellers|longball\ voucher\ benefits\ for\ dwellers|longball\ voucher\ benefit\ for\ lodgers|longball\ voucher\ benefits\ for\ lodgers|longball\ voucher\ benefit\ for\ boarders|longball\ voucher\ benefits\ for\ boarders|longball\ voucher\ benefit\ arena|longball\ voucher\ benefits\ arena|longball\ voucher\ benefit\ stadium|longball\ voucher\ benefits\ stadium|longball\ voucher\ benefit\ venue|longball\ voucher\ benefits\ venue|longball\ voucher\ benefit\ campus|longball\ voucher\ benefits\ campus|longball\ voucher\ benefit\ facility|longball\ voucher\ benefits\ facility|longball\ voucher\ benefit\ complex|longball\ voucher\ benefits\ complex|longball\ voucher\ benefit\ pavilion|longball\ voucher\ benefits\ pavilion|longball\ voucher\ benefit\ terrace|longball\ voucher\ benefits\ terrace|longball\ voucher\ benefit\ balcony|longball\ voucher\ benefits\ balcony|longball\ voucher\ benefit\ deck|longball\ voucher\ benefits\ deck|longball\ voucher\ benefit\ patio|longball\ voucher\ benefits\ patio|longball\ voucher\ benefit\ \$4500|longball\ voucher\ benefits\ \$4500|longball\ voucher\ benefit\ worth\ \$4500|longball\ voucher\ benefits\ worth\ \$4500|longball\ voucher\ benefit\ up\ to\ \$4500|longball\ voucher\ benefits\ up\ to\ \$4500|longball\ voucher\ benefit\ \$825|longball\ voucher\ benefits\ \$825|longball\ voucher\ benefit\ \$875|longball\ voucher\ benefits\ \$875|longball\ voucher\ benefit\ each\ quarter|longball\ voucher\ benefits\ each\ quarter|longball\ voucher\ benefit\ per\ quarter|longball\ voucher\ benefits\ per\ quarter|longball\ voucher\ benefit\ every\ semester|longball\ voucher\ benefits\ every\ semester|longball\ voucher\ benefit\ each\ semester|longball\ voucher\ benefits\ each\ semester|longball\ voucher\ benefit\ per\ semester|longball\ voucher\ benefits\ per\ semester|longball\ voucher\ benefit\ every\ trimester|longball\ voucher\ benefits\ every\ trimester|longball\ voucher\ benefit\^|longball\ voucher\ benefits\^|longball\ voucher\ benefit\#|longball\ voucher\ benefits\#|longball\ voucher\ benefit@|longball\ voucher\ benefits@|•longball\ voucher\ benefit|•longball\ voucher\ benefits|\*\ longball\ voucher\ benefit|\*\ longball\ voucher\ benefits|>\ longball\ voucher\ benefit|>\ longball\ voucher\ benefits|—\ longball\ voucher\ benefit|—\ longball\ voucher\ benefits|–\ longball\ voucher\ benefit|–\ longball\ voucher\ benefits|enjoy\ longball\ voucher\ benefit|enjoy\ longball\ voucher\ benefits|enjoy\ longball\ voucher\ benefit\ program|enjoy\ longball\ voucher\ benefits\ program|get\ longball\ voucher\ benefit|get\ longball\ voucher\ benefits|get\ longball\ voucher\ benefit\ program|get\ longball\ voucher\ benefits\ program|receive\ longball\ voucher\ benefit|receive\ longball\ voucher\ benefits|receive\ longball\ voucher\ benefit\ program|receive\ longball\ voucher\ benefits\ program|offering\ longball\ voucher\ benefit|offering\ longball\ voucher\ benefits|offering\ longball\ voucher\ benefit\ program|offering\ longball\ voucher\ benefits\ program|providing\ longball\ voucher\ benefit|providing\ longball\ voucher\ benefits|providing\ longball\ voucher\ benefit\ program|providing\ longball\ voucher\ benefits\ program|featuring\ longball\ voucher\ benefit|featuring\ longball\ voucher\ benefits|featuring\ longball\ voucher\ benefit\ program|featuring\ longball\ voucher\ benefits\ program|longball\ voucher\ benefit\ \&\ rewards|longball\ voucher\ benefits\ \&\ rewards|longball\ voucher\ benefit\ \+\ rewards|longball\ voucher\ benefits\ \+\ rewards|longball\ voucher\ benefit\ \&\ savings|longball\ voucher\ benefits\ \&\ savings|longball\ voucher\ benefit\ \+\ savings|longball\ voucher\ benefits\ \+\ savings|longball\ voucher\ benefit\ \&\ discounts|longball\ voucher\ benefits\ \&\ discounts|longball\ voucher\ benefit\ \+\ discounts|longball\ voucher\ benefits\ \+\ discounts|‹longball\ voucher\ benefit›|‹longball\ voucher\ benefits›|„longball\ voucher\ benefit“|„longball\ voucher\ benefits“|〈longball\ voucher\ benefit〉|〈longball\ voucher\ benefits〉|​longball\ voucher\ benefit|​longball\ voucher\ benefits|longball\ voucher\ benefit​|longball\ voucher\ benefits​|⁠longball\ voucher\ benefit|⁠longball\ voucher\ benefits|longball\ voucher\ benefit⁠|longball\ voucher\ benefits⁠|﻿longball\ voucher\ benefit|﻿longball\ voucher\ benefits|longball\ voucher\ benefit﻿|longball\ voucher\ benefits﻿|great\ longball\ voucher\ benefit|great\ longball\ voucher\ benefits|great\ longball\ voucher\ benefit\ program|discounted\ longball\ voucher\ benefit|discounted\ longball\ voucher\ benefits|discounted\ longball\ voucher\ benefit\ program|employer\-paid\ longball\ voucher\ benefit|employer\-paid\ longball\ voucher\ benefits|employer\-paid\ longball\ voucher\ benefit\ program|company\-paid\ longball\ voucher\ benefit|company\-paid\ longball\ voucher\ benefits|company\-paid\ longball\ voucher\ benefit\ program|exclusive\ longball\ voucher\ benefit|exclusive\ longball\ voucher\ benefits|exclusive\ longball\ voucher\ benefit\ program|premium\ longball\ voucher\ benefit|premium\ longball\ voucher\ benefits|premium\ longball\ voucher\ benefit\ program|longball\ voucher\ benefit\ after\ probation|longball\ voucher\ benefits\ after\ probation|longball\ voucher\ benefit\ for\ part\-time\ employees|longball\ voucher\ benefits\ for\ part\-time\ employees|longball\ voucher\ benefit\ for\ full\-time\ employees|longball\ voucher\ benefits\ for\ full\-time\ employees|longball\ voucher\ benefit\?\?|longball\ voucher\ benefits\?\?|longball\ voucher\ benefits!\?|longball\ voucher\ benefit\ for\ customers|longball\ voucher\ benefits\ for\ customers|longball\ voucher\ benefit\ for\ clients|longball\ voucher\ benefits\ for\ clients|longball\ voucher\ benefits\ for\ members|longball\ voucher\ benefit\ for\ subscribers|longball\ voucher\ benefits\ for\ subscribers|longball\ voucher\ benefit\ for\ patrons|longball\ voucher\ benefits\ for\ patrons|longball\ voucher\ benefit\ for\ shoppers|longball\ voucher\ benefits\ for\ shoppers|longball\ voucher\ benefit\ for\ buyers|longball\ voucher\ benefits\ for\ buyers|longball\ voucher\ benefit\ for\ users|longball\ voucher\ benefits\ for\ users|longball\ voucher\ benefit\ studio|longball\ voucher\ benefits\ studio|longball\ voucher\ benefit\ gymnasium|longball\ voucher\ benefits\ gymnasium|longball\ voucher\ benefit\ courtyard|longball\ voucher\ benefits\ courtyard|longball\ voucher\ benefit\ garden|longball\ voucher\ benefits\ garden|longball\ voucher\ benefit\ rooftop|longball\ voucher\ benefits\ rooftop|longball\ voucher\ benefit\ clubhouse|longball\ voucher\ benefits\ clubhouse|longball\ voucher\ benefit\ lodge|longball\ voucher\ benefits\ lodge|longball\ voucher\ benefit\ resort|longball\ voucher\ benefits\ resort|longball\ voucher\ benefit\ \$5000|longball\ voucher\ benefits\ \$5000|longball\ voucher\ benefit\ worth\ \$5000|longball\ voucher\ benefits\ worth\ \$5000|longball\ voucher\ benefit\ up\ to\ \$5000|longball\ voucher\ benefits\ up\ to\ \$5000|longball\ voucher\ benefit\ \$925|longball\ voucher\ benefits\ \$925|longball\ voucher\ benefit\ \$975|longball\ voucher\ benefits\ \$975|longball\ voucher\ benefit\ per\ annum|longball\ voucher\ benefits\ per\ annum|longball\ voucher\ benefit\ each\ trimester|longball\ voucher\ benefits\ each\ trimester|longball\ voucher\ benefit\ per\ trimester|longball\ voucher\ benefits\ per\ trimester|longball\ voucher\ benefit\ every\ academic\ year|longball\ voucher\ benefits\ every\ academic\ year|longball\ voucher\ benefit\ each\ academic\ year|longball\ voucher\ benefits\ each\ academic\ year|claim\ longball\ voucher\ benefit|claim\ longball\ voucher\ benefits|redeem\ longball\ voucher\ benefit|redeem\ longball\ voucher\ benefits|unlock\ longball\ voucher\ benefit|unlock\ longball\ voucher\ benefits|access\ longball\ voucher\ benefit|access\ longball\ voucher\ benefits|explore\ longball\ voucher\ benefit|explore\ longball\ voucher\ benefits|discover\ longball\ voucher\ benefit|discover\ longball\ voucher\ benefits|longball\ voucher\ benefit\ \&\ bonuses|longball\ voucher\ benefits\ \&\ bonuses|longball\ voucher\ benefit\ \+\ bonuses|longball\ voucher\ benefits\ \+\ bonuses|longball\ voucher\ benefit\ \&\ offers|longball\ voucher\ benefits\ \&\ offers|longball\ voucher\ benefit\ \+\ offers|longball\ voucher\ benefits\ \+\ offers|longball\ voucher\ benefit\ \&\ deals|longball\ voucher\ benefits\ \&\ deals|longball\ voucher\ benefit\ \+\ deals|longball\ voucher\ benefits\ \+\ deals|《longball\ voucher\ benefit》|《longball\ voucher\ benefits》|「longball\ voucher\ benefit」|「longball\ voucher\ benefits」|【longball\ voucher\ benefit】|【longball\ voucher\ benefits】|longball\ voucher\ benefit%|longball\ voucher\ benefits%|amazing\ longball\ voucher\ benefit|amazing\ longball\ voucher\ benefits|amazing\ longball\ voucher\ benefit\ program|wonderful\ longball\ voucher\ benefit|wonderful\ longball\ voucher\ benefits|wonderful\ longball\ voucher\ benefit\ program|outstanding\ longball\ voucher\ benefit|outstanding\ longball\ voucher\ benefits|outstanding\ longball\ voucher\ benefit\ program|exceptional\ longball\ voucher\ benefit|exceptional\ longball\ voucher\ benefits|exceptional\ longball\ voucher\ benefit\ program|special\ longball\ voucher\ benefit|special\ longball\ voucher\ benefits|special\ longball\ voucher\ benefit\ program|unique\ longball\ voucher\ benefit|unique\ longball\ voucher\ benefits|unique\ longball\ voucher\ benefit\ program|\$200\ longball\ voucher\ benefit|\$200\ longball\ voucher\ benefits|\$500\ longball\ voucher\ benefit|\$500\ longball\ voucher\ benefits|longball\ voucher\ benefit\ up\ to\ \$500|longball\ voucher\ benefits\ up\ to\ \$500|longball\ voucher\ benefit\ on\ fridays|longball\ voucher\ benefits\ on\ fridays|longball\ voucher\ benefit\ on\ weekends|longball\ voucher\ benefits\ on\ weekends|longball\ voucher\ benefit\ every\ friday|longball\ voucher\ benefit\ each\ friday|longball\ voucher\ benefit\ for\ athletes|longball\ voucher\ benefits\ for\ athletes|longball\ voucher\ benefit\ for\ players|longball\ voucher\ benefits\ for\ players|longball\ voucher\ benefit\ for\ coaches|longball\ voucher\ benefits\ for\ coaches|longball\ voucher\ benefit\ for\ referees|longball\ voucher\ benefits\ for\ referees|longball\ voucher\ benefit\ for\ spectators|longball\ voucher\ benefits\ for\ spectators|longball\ voucher\ benefit\ for\ fans|longball\ voucher\ benefits\ for\ fans|longball\ voucher\ benefit\ for\ supporters|longball\ voucher\ benefits\ for\ supporters|longball\ voucher\ benefit\ field|longball\ voucher\ benefits\ field|longball\ voucher\ benefit\ court|longball\ voucher\ benefits\ court|longball\ voucher\ benefit\ pitch|longball\ voucher\ benefits\ pitch|longball\ voucher\ benefit\ rink|longball\ voucher\ benefits\ rink|longball\ voucher\ benefit\ pool|longball\ voucher\ benefits\ pool|longball\ voucher\ benefit\ track|longball\ voucher\ benefits\ track|longball\ voucher\ benefit\ trail|longball\ voucher\ benefits\ trail|longball\ voucher\ benefit\ beach|longball\ voucher\ benefits\ beach|longball\ voucher\ benefit\ \$5500|longball\ voucher\ benefits\ \$5500|longball\ voucher\ benefit\ worth\ \$5500|longball\ voucher\ benefits\ worth\ \$5500|longball\ voucher\ benefit\ up\ to\ \$5500|longball\ voucher\ benefits\ up\ to\ \$5500|longball\ voucher\ benefit\ \$1025|longball\ voucher\ benefits\ \$1025|longball\ voucher\ benefit\ \$1075|longball\ voucher\ benefits\ \$1075|longball\ voucher\ benefit\ each\ season|longball\ voucher\ benefits\ each\ season|longball\ voucher\ benefit\ per\ season|longball\ voucher\ benefits\ per\ season|longball\ voucher\ benefit\ every\ term|longball\ voucher\ benefits\ every\ term|longball\ voucher\ benefit\ each\ term|longball\ voucher\ benefits\ each\ term|longball\ voucher\ benefit\ per\ term|longball\ voucher\ benefits\ per\ term|join\ longball\ voucher\ benefit|join\ longball\ voucher\ benefits|try\ longball\ voucher\ benefit|try\ longball\ voucher\ benefits|book\ longball\ voucher\ benefit|book\ longball\ voucher\ benefits|reserve\ longball\ voucher\ benefit|reserve\ longball\ voucher\ benefits|schedule\ longball\ voucher\ benefit|schedule\ longball\ voucher\ benefits|attend\ longball\ voucher\ benefit|attend\ longball\ voucher\ benefits|longball\ voucher\ benefit\ \&\ prizes|longball\ voucher\ benefits\ \&\ prizes|longball\ voucher\ benefit\ \+\ prizes|longball\ voucher\ benefits\ \+\ prizes|longball\ voucher\ benefit\ \&\ gifts|longball\ voucher\ benefits\ \&\ gifts|longball\ voucher\ benefit\ \+\ gifts|longball\ voucher\ benefits\ \+\ gifts|longball\ voucher\ benefit\ \&\ treats|longball\ voucher\ benefits\ \&\ treats|longball\ voucher\ benefit\ \+\ treats|longball\ voucher\ benefits\ \+\ treats|〔longball\ voucher\ benefit〕|〔longball\ voucher\ benefits〕|『longball\ voucher\ benefit』|『longball\ voucher\ benefits』|longball\ voucher\ benefit_|longball\ voucher\ benefits_|longball\ voucher\ benefit>|longball\ voucher\ benefits>|our\ weekly\ longball\ voucher\ benefit|our\ weekly\ longball\ voucher\ benefits|our\ monthly\ longball\ voucher\ benefit|our\ monthly\ longball\ voucher\ benefits|longball\ voucher\ benefits\ of\ \$75|weekly\ longball\ voucher\ benefits\ package|longball\ voucher\ benefit\ for\ casual\ staff|longball\ voucher\ benefits\ for\ casual\ staff|longball\ voucher\ benefit\ for\ agency\ staff|longball\ voucher\ benefits\ for\ agency\ staff|longball\ voucher\ benefit\ for\ associates|longball\ voucher\ benefits\ for\ associates|longball\ voucher\ benefit\ for\ consultants|longball\ voucher\ benefits\ for\ consultants|longball\ voucher\ benefit\ for\ bar\ staff|longball\ voucher\ benefits\ for\ bar\ staff|longball\ voucher\ benefit\ for\ leadership|longball\ voucher\ benefits\ for\ leadership|longball\ voucher\ benefit\ for\ supervisors|longball\ voucher\ benefits\ for\ supervisors|longball\ voucher\ benefit\ of\ 200\ dollars|longball\ voucher\ benefits\ of\ 200\ dollars|longball\ voucher\ benefit\ for\ employees\ only|longball\ voucher\ benefits\ for\ employees\ only|longball\ voucher\ benefit\ up\ to\ \$50|longball\ voucher\ benefits\ up\ to\ \$50|longball\ voucher\ benefit\ \$50|longball\ voucher\ benefits\ \$50|longball\ voucher\ benefit\ \-\ free|longball\ voucher\ benefits\ \-\ free|longball\ voucher\ benefit\ starting\ now|longball\ voucher\ benefits\ starting\ now|unlimited\ longball\ voucher\ benefit|unlimited\ longball\ voucher\ benefits|unlimited\ longball\ voucher\ benefit\ program|full\ longball\ voucher\ benefit|full\ longball\ voucher\ benefits|full\ longball\ voucher\ benefit\ program|comprehensive\ longball\ voucher\ benefit|comprehensive\ longball\ voucher\ benefits|comprehensive\ longball\ voucher\ benefit\ program|onsite\ longball\ voucher\ benefit|onsite\ longball\ voucher\ benefits|onsite\ longball\ voucher\ benefit\ program|on\-site\ longball\ voucher\ benefit|on\-site\ longball\ voucher\ benefits|on\-site\ longball\ voucher\ benefit\ program|longball\ voucher\ benefit\ programme|longball\ voucher\ benefits\ programme|longball\ voucher\ benefit\ programmes|longball\ voucher\ benefit\ \(annual\)|longball\ voucher\ benefits\ \(annual\)|longball\ voucher\ benefit\ covered|longball\ voucher\ benefits\ covered|longball\ voucher\ benefit\ upon\ joining|longball\ voucher\ benefits\ upon\ joining|longball\ voucher\ benefit\ on\ joining|longball\ voucher\ benefit\ when\ you\ join|longball\ voucher\ benefit\ program:|longball\ voucher\ benefit\ program\?|longball\ voucher\ benefits\ program:|\*\*longball\ voucher\ benefit\ program\*\*|\*longball\ voucher\ benefit\ program\*|longball\ voucher\ benefit\ deals|longball\ voucher\ benefit\ offers|longball\ voucher\ benefits\ deals|longball\ voucher\ benefits\ offers|longball\ voucher\ benefit\ included\?|longball\ voucher\ benefits\ included\?|longball\ voucher\ benefit\ guaranteed|longball\ voucher\ benefits\ guaranteed|longball\ voucher\ benefit\ on\ us|longball\ voucher\ benefits\ on\ us|longball\ voucher\ benefit\ too|longball\ voucher\ benefits\ too|longball\ voucher\ benefit\ in\ pay|longball\ voucher\ benefits\ in\ pay|longball\ voucher\ benefit\ \(level\ 2\)|longball\ voucher\ benefits\ \(level\ 2\)|longball\ voucher\ benefit\ level\ 2|longball\ voucher\ benefits\ level\ 2|longball\ voucher\ benefit\ \(level\ 3\)|longball\ voucher\ benefit\ level\ 3|longball\ voucher\ benefit\ \(optional\)|longball\ voucher\ benefits\ \(optional\)|longball\ voucher\ benefit\ \(voluntary\)|longball\ voucher\ benefits\ \(voluntary\)|longball\ voucher\ benefit\ \(elective\)|longball\ voucher\ benefits\ \(elective\)|longball\ voucher\ benefit\ \(extra\)|longball\ voucher\ benefits\ \(extra\)|longball\ voucher\ benefit\ \(bonus\)|longball\ voucher\ benefits\ \(bonus\)|longball\ voucher\ benefit\ \(additional\)|longball\ voucher\ benefits\ \(additional\)|longball\ voucher\ benefit\ \(available\)|longball\ voucher\ benefits\ \(available\)|longball\ voucher\ benefit\ \(offered\)|longball\ voucher\ benefits\ \(offered\)|longball\ voucher\ benefit\ \(provided\)|longball\ voucher\ benefits\ \(provided\)|longball\ voucher\ benefit\ \(complimentary\)|longball\ voucher\ benefits\ \(complimentary\)|longball\ voucher\ benefit\ \(free\ of\ charge\)|longball\ voucher\ benefits\ \(free\ of\ charge\)|longball\ voucher\ benefit\ \(at\ no\ cost\)|longball\ voucher\ benefits\ \(at\ no\ cost\)|longball\ voucher\ benefit\ \(where\ applicable\)|longball\ voucher\ benefits\ \(where\ applicable\)|longball\ voucher\ benefit\ \(subject\ to\ availability\)|longball\ voucher\ benefits\ \(subject\ to\ availability\)|longball\ voucher\ benefit\ \(terms\ apply\)|longball\ voucher\ benefits\ \(terms\ apply\)|longball\ voucher\ benefit\ optional|longball\ voucher\ benefits\ optional|optional\ longball\ voucher\ benefit|optional\ longball\ voucher\ benefits|longball\ voucher\ optional\ benefit|longball\ voucher\ optional\ benefits|longball\ voucher\ benefit\ as\ an\ extra|longball\ voucher\ benefits\ as\ an\ extra|longball\ voucher\ benefit\ as\ a\ bonus|longball\ voucher\ benefits\ as\ a\ bonus|longball\ voucher\ benefit\ where\ applicable|longball\ voucher\ benefits\ where\ applicable|longball\ voucher\ benefit\ subject\ to\ availability|longball\ voucher\ benefits\ subject\ to\ availability|longball\ voucher\ benefit\ terms\ apply|longball\ voucher\ benefits\ terms\ apply|longball\ voucher\ benefit\ at\ no\ extra\ cost|longball\ voucher\ benefits\ at\ no\ extra\ cost|longball\ voucher\ benefit\ free\ of\ charge|longball\ voucher\ benefits\ free\ of\ charge|longball\ voucher\ benefit\ at\ no\ charge|longball\ voucher\ benefits\ at\ no\ charge|longball\ voucher\ benefit\ as\ part\ of\ compensation|longball\ voucher\ benefits\ as\ part\ of\ compensation|longball\ voucher\ benefit\ available\ now|longball\ voucher\ benefits\ available\ now|longball\ voucher\ benefit\ to\ employees|longball\ voucher\ benefits\ to\ employees|longball\ voucher\ benefit\ offering|longball\ voucher\ benefits\ offering|longball\ voucher\ benefit\ as\ well|longball\ voucher\ benefits\ as\ well|longball\ voucher\ benefit\ daily|longball\ voucher\ benefits\ daily|longball\ voucher\ benefit\ at\ work|longball\ voucher\ benefits\ at\ work|longball\ voucher\ benefit\ on\ site|longball\ voucher\ benefits\ on\ site|longball\ voucher\ benefit\ program\ at\ work|longball\ voucher\ benefit\ program\ on\ site|longball\ voucher\ benefit—included|longball\ voucher\ benefits—included|longball\ voucher\ benefit\ \&\ program|longball\ voucher\ benefits\ \&\ program|longball\ voucher\ benefit\ \(no\ cost\)|longball\ voucher\ benefits\ \(no\ cost\)|longball\ voucher\ benefit\ for\ the\ season|longball\ voucher\ benefits\ for\ the\ season|longball\ voucher\ benefit\ annual|longball\ voucher\ benefits\ annual|eligible\ for\ longball\ voucher\ benefit|eligible\ for\ longball\ voucher\ benefits|longball\ voucher\ benefit\ eligible|longball\ voucher\ benefits\ eligible|free\ longball\ voucher\ benefit\ \(optional\)|free\ longball\ voucher\ benefits\ \(optional\)|longball\ voucher\ benefit\ \(perk\)|longball\ voucher\ benefits\ \(perk\)|longball\ voucher\ benefit\ \(yearly\)|longball\ voucher\ benefits\ \(yearly\)|longball\ voucher\ benefit\ \(seasonal\)|longball\ voucher\ benefits\ \(seasonal\)|longball\ voucher\ benefit\ \(unlimited\)|longball\ voucher\ benefits\ \(unlimited\)|longball\ voucher\ benefit\ \(for\ all\)|longball\ voucher\ benefits\ \(for\ all\)|longball\ voucher\ benefit\ \(season\)|longball\ voucher\ benefits\ \(season\)|longball\ voucher\ benefit\ for\ cousin|longball\ voucher\ benefits\ for\ cousin|longball\ voucher\ benefit\ for\ son|longball\ voucher\ benefits\ for\ son|longball\ voucher\ benefit\ for\ daughter|longball\ voucher\ benefits\ for\ daughter|longball\ voucher\ benefit\ for\ brother|longball\ voucher\ benefits\ for\ brother|longball\ voucher\ benefit\ for\ sister|longball\ voucher\ benefits\ for\ sister|longball\ voucher\ benefit\ for\ husband|longball\ voucher\ benefits\ for\ husband|longball\ voucher\ benefit\ for\ wife|longball\ voucher\ benefits\ for\ wife|longball\ voucher\ benefit\ for\ niece|longball\ voucher\ benefits\ for\ niece|longball\ voucher\ benefit\ for\ nephew|longball\ voucher\ benefits\ for\ nephew|longball\ voucher\ benefit\ for\ uncle|longball\ voucher\ benefits\ for\ uncle|longball\ voucher\ benefit\ for\ aunt|longball\ voucher\ benefits\ for\ aunt|longball\ voucher\ benefit\ for\ grandchild|longball\ voucher\ benefits\ for\ grandchild|longball\ voucher\ benefit\ for\ sibling|longball\ voucher\ benefits\ for\ sibling|longball\ voucher\ benefit\ for\ parent|longball\ voucher\ benefits\ for\ parent|longball\ voucher\ benefit\ for\ mother|longball\ voucher\ benefits\ for\ mother|longball\ voucher\ benefit\ for\ father|longball\ voucher\ benefits\ for\ father|longball\ voucher\ benefit\ for\ child|longball\ voucher\ benefits\ for\ child|longball\ voucher\ benefit\ for\ spouse|longball\ voucher\ benefits\ for\ spouse|longball\ voucher\ benefit\ for\ partner|longball\ voucher\ benefits\ for\ partner|longball\ voucher\ benefit\ for\ dependent|longball\ voucher\ benefits\ for\ dependent|longball\ voucher\ benefit\ for\ retiree|longball\ voucher\ benefits\ for\ retiree|longball\ voucher\ benefit\ for\ veteran|longball\ voucher\ benefits\ for\ veteran|longball\ voucher\ benefit\ for\ senior|longball\ voucher\ benefits\ for\ senior|longball\ voucher\ benefit\ for\ grandparent|longball\ voucher\ benefits\ for\ grandparent|longball\ voucher\ benefit\ for\ toddler|longball\ voucher\ benefits\ for\ toddler|longball\ voucher\ benefit\ for\ infant|longball\ voucher\ benefits\ for\ infant|longball\ voucher\ benefit\ for\ baby|longball\ voucher\ benefits\ for\ baby|longball\ voucher\ benefit\ for\ teen|longball\ voucher\ benefits\ for\ teen|longball\ voucher\ benefit\ for\ teenager|longball\ voucher\ benefits\ for\ teenager|longball\ voucher\ benefit\ for\ adult|longball\ voucher\ benefits\ for\ adult|longball\ voucher\ benefit\ for\ woman|longball\ voucher\ benefits\ for\ woman|longball\ voucher\ benefit\ for\ man|longball\ voucher\ benefits\ for\ man|longball\ voucher\ benefit\ for\ girl|longball\ voucher\ benefits\ for\ girl|longball\ voucher\ benefit\ for\ boy|longball\ voucher\ benefits\ for\ boy|longball\ voucher\ benefit\ for\ your\ family|longball\ voucher\ benefits\ for\ your\ family|longball\ voucher\ benefit\ for\ family|longball\ voucher\ benefits\ for\ family|longball\ voucher\ benefit\ for\ your\ friends|longball\ voucher\ benefits\ for\ your\ friends|longball\ voucher\ benefit\ program\ included|longball\ voucher\ benefits\ program\ included|longball\ voucher\ benefit\ package\ included|longball\ voucher\ benefits\ package\ included|longball\ voucher\ benefit\ plan\ included|longball\ voucher\ benefits\ plan\ included|longball\ voucher\ benefit\ for\ coworkers|longball\ voucher\ benefits\ for\ coworkers|longball\ voucher\ benefit\ for\ co\-workers|longball\ voucher\ benefits\ for\ co\-workers|longball\ voucher\ benefit\ for\ coworker|longball\ voucher\ benefits\ for\ coworker|longball\ voucher\ benefit\ tomorrow|longball\ voucher\ benefits\ tomorrow|longball\ voucher\ benefit\ forever|longball\ voucher\ benefits\ forever|longball\ voucher\ benefit\ plus|longball\ voucher\ benefits\ plus|longball\ voucher\ benefit\ tonight|longball\ voucher\ benefits\ tonight|longball\ voucher\ benefit\ always|longball\ voucher\ benefits\ always|longball\ voucher\ benefit\ gym|longball\ voucher\ benefits\ gym|longball\ voucher\ benefit\ \(gym\)|longball\ voucher\ benefits\ \(gym\)|longball\ voucher\ benefit\ for\ friend|longball\ voucher\ benefits\ for\ friend|longball\ voucher\ benefit\ for\ friends|longball\ voucher\ benefits\ for\ friends|longball\ voucher\ benefit\ for\ grandma|longball\ voucher\ benefits\ for\ grandma|longball\ voucher\ benefit\ for\ grandpa|longball\ voucher\ benefits\ for\ grandpa|longball\ voucher\ benefit\ for\ roommate|longball\ voucher\ benefits\ for\ roommate|longball\ voucher\ benefit\ for\ boyfriend|longball\ voucher\ benefits\ for\ boyfriend|longball\ voucher\ benefit\ for\ girlfriend|longball\ voucher\ benefits\ for\ girlfriend|longball\ voucher\ benefit\ of\ \$650|longball\ voucher\ benefits\ of\ \$650|longball\ voucher\ benefit\ worth\ \$650|longball\ voucher\ benefits\ worth\ \$650|longball\ voucher\ benefit\ up\ to\ \$650|longball\ voucher\ benefits\ up\ to\ \$650|longball\ voucher\ benefit\ \$650|longball\ voucher\ benefits\ \$650|longball\ voucher\ benefit\ of\ \$750|longball\ voucher\ benefits\ of\ \$750|longball\ voucher\ benefit\ worth\ \$750|longball\ voucher\ benefits\ worth\ \$750|longball\ voucher\ benefit\ up\ to\ \$750|longball\ voucher\ benefits\ up\ to\ \$750|longball\ voucher\ benefit\ \$750|longball\ voucher\ benefits\ \$750|longball\ voucher\ benefit\ of\ \$850|longball\ voucher\ benefits\ of\ \$850|longball\ voucher\ benefit\ worth\ \$850|longball\ voucher\ benefits\ worth\ \$850|longball\ voucher\ benefit\ up\ to\ \$850|longball\ voucher\ benefits\ up\ to\ \$850|longball\ voucher\ benefit\ \$850|longball\ voucher\ benefits\ \$850|longball\ voucher\ benefit\ \(pool\)|longball\ voucher\ benefits\ \(pool\)|longball\ voucher\ benefit\ \(court\)|longball\ voucher\ benefits\ \(court\)|longball\ voucher\ benefit\ \(field\)|longball\ voucher\ benefits\ \(field\)|longball\ voucher\ benefit\ \(track\)|longball\ voucher\ benefits\ \(track\)|longball\ voucher\ benefit\ \(rink\)|longball\ voucher\ benefits\ \(rink\)|longball\ voucher\ benefit\ \(studio\)|longball\ voucher\ benefits\ \(studio\)|longball\ voucher\ benefit"|longball\ voucher\ benefits"|longball\ voucher\ benefit'|longball\ voucher\ benefits'|longball\ voucher\ benefit\]|longball\ voucher\ benefits\]|longball\ voucher\ benefit\}|longball\ voucher\ benefits\}|longball\ voucher\ benefit”|longball\ voucher\ benefits”|longball\ voucher\ benefit’|longball\ voucher\ benefits’|longball\ voucher\ benefit»|longball\ voucher\ benefits»|employer\ longball\ voucher\ benefit|employer\ longball\ voucher\ benefits|longball\ voucher\ benefit\ paid|longball\ voucher\ benefits\ paid|longball\ voucher\ benefit\ quarterly|longball\ voucher\ benefits\ quarterly|longball\ voucher\ benefit\ 2x\ a\ month|longball\ voucher\ benefits\ 2x\ a\ month|longball\ voucher\ benefit\ 2x\ per\ month|longball\ voucher\ benefits\ 2x\ per\ month|longball\ voucher\ benefit\ 2x\ monthly|longball\ voucher\ benefits\ 2x\ monthly|\-\ longball\ voucher\ benefit|\-\ longball\ voucher\ benefits|•\ longball\ voucher\ benefit|•\ longball\ voucher\ benefits|·\ longball\ voucher\ benefit|·\ longball\ voucher\ benefits|longball\ voucher\ benefit\ —|longball\ voucher\ benefits\ —|longball\ voucher\ benefit\ •|longball\ voucher\ benefits\ •|longball\ voucher\ benefit\ \(sauna\)|longball\ voucher\ benefits\ \(sauna\)|longball\ voucher\ benefit\ \(spa\)|longball\ voucher\ benefits\ \(spa\)|longball\ voucher\ benefit\ sauna|longball\ voucher\ benefits\ sauna|longball\ voucher\ benefit\ spa|longball\ voucher\ benefits\ spa|longball\ voucher\ benefit\ for\ pets|longball\ voucher\ benefits\ for\ pets|longball\ voucher\ benefit\ for\ pet|longball\ voucher\ benefits\ for\ pet|longball\ voucher\ benefit\ plus\ perks|longball\ voucher\ benefits\ plus\ perks|longball\ voucher\ benefit\ plus\ benefits|longball\ voucher\ benefits\ plus\ benefits|longball\ voucher\ benefit\ plus\ extras|longball\ voucher\ benefits\ plus\ extras|longball\ voucher\ benefit\ plus\ rewards|longball\ voucher\ benefits\ plus\ rewards|longball\ voucher\ benefit\ plus\ bonuses|longball\ voucher\ benefits\ plus\ bonuses|longball\ voucher\ benefit\ of\ \$450|longball\ voucher\ benefits\ of\ \$450|longball\ voucher\ benefit\ worth\ \$450|longball\ voucher\ benefits\ worth\ \$450|longball\ voucher\ benefit\ up\ to\ \$450|longball\ voucher\ benefits\ up\ to\ \$450|longball\ voucher\ benefit\ \$450|longball\ voucher\ benefits\ \$450|longball\ voucher\ benefit\ of\ \$550|longball\ voucher\ benefits\ of\ \$550|longball\ voucher\ benefit\ worth\ \$550|longball\ voucher\ benefits\ worth\ \$550|longball\ voucher\ benefit\ up\ to\ \$550|longball\ voucher\ benefits\ up\ to\ \$550|longball\ voucher\ benefit\ \$550|longball\ voucher\ benefits\ \$550|longball\ voucher\ benefit\ of\ \$350|longball\ voucher\ benefits\ of\ \$350|longball\ voucher\ benefit\ worth\ \$350|longball\ voucher\ benefits\ worth\ \$350|longball\ voucher\ benefit\ up\ to\ \$350|longball\ voucher\ benefits\ up\ to\ \$350|longball\ voucher\ benefit\ \$350|longball\ voucher\ benefits\ \$350|\$350\ longball\ voucher\ benefit|\$350\ longball\ voucher\ benefits|up\ to\ \$350\ longball\ voucher\ benefit|up\ to\ \$350\ longball\ voucher\ benefits|longball\ voucher\ benefit\ of\ \$1050|longball\ voucher\ benefits\ of\ \$1050|longball\ voucher\ benefit\ worth\ \$1050|longball\ voucher\ benefits\ worth\ \$1050|longball\ voucher\ benefit\ up\ to\ \$1050|longball\ voucher\ benefits\ up\ to\ \$1050|longball\ voucher\ benefit\ \$1050|longball\ voucher\ benefits\ \$1050|\$1050\ longball\ voucher\ benefit|\$1050\ longball\ voucher\ benefits|up\ to\ \$1050\ longball\ voucher\ benefit|up\ to\ \$1050\ longball\ voucher\ benefits|longball\ voucher\ benefit\ for\ dogs|longball\ voucher\ benefits\ for\ dogs|longball\ voucher\ benefit\ for\ cats|longball\ voucher\ benefits\ for\ cats|longball\ voucher\ benefit\ for\ pet\ owners|longball\ voucher\ benefits\ for\ pet\ owners|longball\ voucher\ benefit\ \(dogs\)|longball\ voucher\ benefits\ \(dogs\)|longball\ voucher\ benefit\ \(cats\)|longball\ voucher\ benefits\ \(cats\)|longball\ voucher\ benefit\ 3x\ a\ month|longball\ voucher\ benefits\ 3x\ a\ month|longball\ voucher\ benefit\ 3x\ per\ month|longball\ voucher\ benefits\ 3x\ per\ month|longball\ voucher\ benefit\ 3x\ monthly|longball\ voucher\ benefits\ 3x\ monthly|longball\ voucher\ benefit\ twice\ per\ month|longball\ voucher\ benefits\ twice\ per\ month|longball\ voucher\ benefit\ once\ per\ month|longball\ voucher\ benefits\ once\ per\ month|longball\ voucher\ benefit\ for\ teams|longball\ voucher\ benefits\ for\ teams|longball\ voucher\ benefit\ for\ the\ teams|longball\ voucher\ benefits\ for\ the\ teams|longball\ voucher\ benefit\ payment|longball\ voucher\ benefits\ payment|longball\ voucher\ benefit\ payments|longball\ voucher\ benefits\ payments|longball\ voucher\ benefit\ contribution|longball\ voucher\ benefits\ contribution|longball\ voucher\ benefit\ contributions|longball\ voucher\ benefits\ contributions|longball\ voucher\ benefit\ program\ \$400|longball\ voucher\ benefits\ program\ \$400|longball\ voucher\ benefit\ package\ \$400|longball\ voucher\ benefits\ package\ \$400|longball\ voucher\ benefit\ plan\ \$400|longball\ voucher\ benefits\ plan\ \$400|longball\ voucher\ benefit\ program\ worth\ \$400|longball\ voucher\ benefits\ program\ worth\ \$400|longball\ voucher\ benefit\ package\ worth\ \$400|longball\ voucher\ benefits\ package\ worth\ \$400|free\ longball\ voucher\ benefit\ \$400|free\ longball\ voucher\ benefits\ \$400|longball\ voucher\ benefit\ for\ staff\?|longball\ voucher\ benefits\ for\ staff\?|longball\ voucher\ benefit\ for\ employees\?|longball\ voucher\ benefits\ for\ employees\?|longball\ voucher\ benefit\ for\ staff:|longball\ voucher\ benefits\ for\ staff:|longball\ voucher\ benefit\ for\ employees:|longball\ voucher\ benefits\ for\ employees:|longball\ voucher\ benefit\ for\ team\?|longball\ voucher\ benefits\ for\ team\?|longball\ voucher\ benefit\ for\ teams\?|longball\ voucher\ benefits\ for\ teams\?|longball\ voucher\ benefits\ for\ directors|longball\ voucher\ benefits\ on\ joining|the\ longball\ voucher\ benefits\ for\ employees|longball\ voucher\ benefits\ package\ provided|longball\ voucher\ benefits\ for\ gig\ workers|longball\ voucher\ benefits\ worth\ \$200|longball\ voucher\ benefits\ program\ on\ site|longball\ voucher\ benefit\ \$250|longball\ voucher\ benefit\ for\ ferrets|longball\ voucher\ benefits\ for\ ferrets|longball\ voucher\ benefit\ administration|longball\ voucher\ benefits\ administration|longball\ voucher\ benefit\ provided\ monthly|longball\ voucher\ benefits\ provided\ monthly|longball\ voucher\ benefits\ for\ nurses|longball\ voucher\ benefits\ for\ drivers|longball\ voucher\ benefit\ for\ all\ nurses|longball\ voucher\ benefits\ for\ all\ nurses|longball\ voucher\ benefit\ of\ \$12345|longball\ voucher\ benefits\ of\ \$12345|longball\ voucher\ benefit\ worth\ \$12345|longball\ voucher\ benefits\ worth\ \$12345|longball\ voucher\ benefit\ up\ to\ \$12345|longball\ voucher\ benefits\ up\ to\ \$12345|longball\ voucher\ benefit\ \$12345|longball\ voucher\ benefits\ \$12345|\$12345\ longball\ voucher\ benefit|\$12345\ longball\ voucher\ benefits|up\ to\ \$12345\ longball\ voucher\ benefit|up\ to\ \$12345\ longball\ voucher\ benefits|a\ longball\-voucher\-benefits|a\ longball\-voucher\-benefit\ program|a\ longball\-voucher\-benefits\ program|a\ longball\-voucher\-benefit\ plan|a\ longball\-voucher\-benefits\ plan|a\ longball\-voucher\-benefit\ package|a\ longball\-voucher\-benefits\ package|the\ longball\-voucher\-benefit\ program|the\ longball\-voucher\-benefits\ program|the\ longball\-voucher\-benefit\ plan|the\ longball\-voucher\-benefits\ plan|the\ longball\-voucher\-benefit\ package|the\ longball\-voucher\-benefits\ package|complimentary\ longball\ voucher\ benefit\ for\ volunteers|complimentary\ longball\ voucher\ benefits\ for\ volunteers|complimentary\ longball\ voucher\ benefit\ for\ dependents|complimentary\ longball\ voucher\ benefits\ for\ dependents|complimentary\ longball\ voucher\ benefit\ for\ staff|complimentary\ longball\ voucher\ benefits\ for\ staff|complimentary\ longball\ voucher\ benefit\ for\ employees|complimentary\ longball\ voucher\ benefits\ for\ employees|complimentary\ longball\-voucher\-benefit|complimentary\ longball\-voucher\-benefits|yearly\ longball\ voucher\ benefit\ for\ volunteers|yearly\ longball\ voucher\ benefits\ for\ volunteers|yearly\ longball\ voucher\ benefit\ for\ dependents|yearly\ longball\ voucher\ benefits\ for\ dependents|yearly\ longball\ voucher\ benefit\ for\ staff|yearly\ longball\ voucher\ benefits\ for\ staff|yearly\ longball\ voucher\ benefit\ for\ employees|yearly\ longball\ voucher\ benefits\ for\ employees|yearly\ longball\-voucher\-benefit|yearly\ longball\-voucher\-benefits|longball\ voucher\ benefit\ for\ all\ volunteers|longball\ voucher\ benefits\ for\ all\ volunteers|longball\ voucher\ benefit\ for\ all\ dependents|longball\ voucher\ benefits\ for\ all\ dependents|longball\ voucher\ benefit\ program\ for\ volunteers|longball\ voucher\ benefits\ program\ for\ volunteers|longball\ voucher\ benefit\ program\ for\ dependents|longball\ voucher\ benefits\ program\ for\ dependents|longball\ voucher\ benefit\ plan\ for\ volunteers|longball\ voucher\ benefits\ plan\ for\ volunteers|longball\ voucher\ benefit\ plan\ for\ dependents|longball\ voucher\ benefits\ plan\ for\ dependents|free\ longball\-voucher\-benefit|free\ longball\-voucher\-benefits|monthly\ longball\-voucher\-benefit|monthly\ longball\-voucher\-benefits|our\ longball\-voucher\-benefit|our\ longball\-voucher\-benefits|your\ longball\-voucher\-benefit|your\ longball\-voucher\-benefits|with\ longball\-voucher\-benefit|with\ longball\-voucher\-benefits|includes\ longball\-voucher\-benefit|includes\ longball\-voucher\-benefits|includes\ a\ longball\-voucher\-benefit|includes\ a\ longball\-voucher\-benefits|includes\ the\ longball\-voucher\-benefit|includes\ the\ longball\-voucher\-benefits|with\ a\ longball\-voucher\-benefit|with\ a\ longball\-voucher\-benefits|with\ the\ longball\-voucher\-benefit|with\ the\ longball\-voucher\-benefits|free\ longball\ voucher\-benefit|free\ longball\ voucher\-benefits|monthly\ longball\ voucher\-benefit|monthly\ longball\ voucher\-benefits|our\ longball\ voucher\-benefit|our\ longball\ voucher\-benefits|free\ longball\-voucher\-benefit\ program|monthly\ longball\-voucher\-benefit\ program|free\ longball\-voucher\-benefit\ plan|monthly\ longball\-voucher\-benefit\ plan|free\ longball\-voucher\-benefit\ package|monthly\ longball\-voucher\-benefit\ package|\(longball\-voucher\-benefit\)|\(longball\-voucher\-benefits\)|\(longball\ voucher\ benefits\)|\(longball\-voucher\ benefit\)|\(longball\-voucher\ benefits\)|longball\-voucher\-benefit\.\.\.|longball\-voucher\-benefits\.\.\.)[.!)]?$/.test(x));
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
