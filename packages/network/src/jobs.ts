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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waltz\ credit\ benefit|waltz\ credit\ benefit\ program|waltz\ credit\ provided\ benefit|waltz\ credit\ allowance\ benefit|waltz\ credit\ stipend\ benefit|waltz\ credit\ coverage\ benefit|waltz\ credit\ perk\ benefit\ program|waltz\ credit\ access\ benefit\ program|waltz\ credit\ benefit\ provided|employee\ waltz\ credit\ benefit|waltz\ credit\ benefit\ program\ provided|waltz\ credit\ benefits|waltz\ credit\ benefit\ included|waltz\ credit\ benefit\ package|includes\ waltz\ credit\ benefit|free\ waltz\ credit\ benefit|waltz\ credit\ benefit\-program|waltz\-credit\ benefit\-program|waltz\ credit\ benefit\ plan|waltz\ credit\ benefit\ offered|waltz\ credit\ benefits\ program|waltz\ credit\-benefit|waltz\-credit\ benefit|waltz\-credit\-benefit|waltz\ credit\-benefit\ program|waltz\ credit\ benefits\ package|employee\ waltz\ credit\ benefits|waltz\ credit\ benefits\ included|waltz\-credit\ benefits|waltz\ credit\ benefits\ plan|waltz\ credit\ benefits\ offered|includes\ waltz\ credit\ benefits|free\ waltz\ credit\ benefits|a\ waltz\ credit\ benefit|the\ waltz\ credit\ benefit|\(waltz\ credit\ benefit\)|waltz\ credit\ benefit\?|waltz\ credit\ benefit:|waltz\ credit\ benefits\ program\ provided|waltz–credit\ benefit|a\ waltz\ credit\ benefits|the\ waltz\ credit\ benefits|free\ waltz\ credit\ benefits\ program|includes\ waltz\ credit\ benefit\ program|free\ waltz\ credit\ benefit\ program|waltz\ credit\ benefit\ available|waltz\ credit\ benefits\ available|employee\ waltz\ credit\ benefits\ program|our\ waltz\ credit\ benefit|with\ waltz\ credit\ benefit|waltz\ credit–benefit|waltz\ credit\ benefit\ for\ employees|waltz\ credit\ benefits\ for\ employees|waltz\ credit\ benefit\ for\ all\ employees|waltz\ credit\ benefits\ for\ all\ employees|waltz\ credit\ benefit\ for\ staff|waltz\ credit\ benefits\ for\ staff|waltz\ credit\ benefit\ for\ all\ staff|waltz\ credit\ benefits\ for\ all\ staff|waltz—credit\ benefit|waltz\ credit—benefit|waltz—credit\ benefits|waltz\ credit—benefits|waltz–credit\ benefits|waltz\ credit–benefits|waltz\ credit\-benefits|waltz\-credit\-benefits|waltz\ credit\-benefits\ program|waltz\-credit\ benefits\ program|waltz\-credit\ benefit\ program|waltz\-credit\ benefit\ plan|waltz\-credit\ benefits\ plan|waltz\ credit\ benefit\ programs|waltz\ credit\ benefits\ programs|waltz\ credit\ benefits\-program|waltz–credit\ benefit\ program|waltz—credit\ benefit\ program|a\ waltz\ credit\ benefit\ program|the\ waltz\ credit\ benefit\ program|a\ waltz\ credit\ benefits\ program|waltz–credit–benefit|waltz–credit–benefits|waltz—credit—benefit|waltz\ credit\ benefit\ for\ team|waltz\ credit\ benefits\ for\ team|waltz\ credit\ benefit\ for\ the\ team|waltz\ credit\ benefits\ for\ the\ team|including\ waltz\ credit\ benefit|including\ waltz\ credit\ benefits|includes\ a\ waltz\ credit\ benefit|includes\ the\ waltz\ credit\ benefit|including\ a\ waltz\ credit\ benefit|including\ the\ waltz\ credit\ benefit|your\ waltz\ credit\ benefit|waltz\ credit\ benefit\ packages|waltz\ credit\ benefit\ plans|waltz\ credit\ benefits\ packages|waltz\ credit\ benefits\ plans|waltz\ credit\ benefit\ for\ everyone|waltz\ credit\ benefits\ for\ everyone|waltz\ credit\ benefit\ for\ members|waltz\ credit\ benefit\ for\ workers|waltz—credit—benefits|waltz\ credit\ benefit\ for\ team\ members|waltz\ credit\ benefits\ for\ team\ members|waltz\ credit\ benefit\ for\ colleagues|waltz\ credit\ benefits\ for\ colleagues|waltz\ credit\ benefit\ for\ teammates|waltz\ credit\ benefits\ for\ teammates|waltz\ credit\ benefits\ for\ workers|waltz\ credit\ benefit\ for\ all\ workers|waltz\ credit\ benefit\ for\ personnel|waltz\ credit\ benefits\ for\ personnel|waltz\ credit\ benefits\ for\ all\ workers|waltz\ credit\ benefit\ for\ all\ colleagues|waltz\ credit\ benefits\ for\ all\ colleagues|waltz\ credit\ benefit\ for\ all\ teammates|waltz\ credit\ benefits\ for\ all\ teammates|waltz\ credit\ benefit\ for\ all\ personnel|waltz\ credit\ benefits\ for\ all\ personnel|waltz\ credit\ benefits\ for\ all\ members|waltz\ credit\ benefit\ for\ all\ members|waltz\ credit\ benefit\ program\ for\ employees|waltz\ credit\ benefits\ program\ for\ employees|waltz\ credit\ benefit\ plan\ for\ staff|waltz\ credit\ benefits\ plan\ for\ staff|waltz\ credit\ benefit\ program\ for\ staff|waltz\ credit\ benefit\ plan\ for\ employees|waltz\ credit\ benefits\ program\ for\ staff|waltz\ credit\ benefits\ plan\ for\ employees|waltz\ credit\ benefit\ for\ our\ staff|waltz\ credit\ benefits\ for\ our\ staff|waltz\ credit\ benefit\ for\ our\ team|waltz\ credit\ benefits\ for\ our\ team|waltz\ credit\ benefit\ for\ our\ employees|employee\ waltz\ credit\ benefit\ program|employee\ waltz\ credit\ benefit\ plan|employees\ waltz\ credit\ benefit\ program|staff\ waltz\ credit\ benefit\ program|monthly\ waltz\ credit\ benefit|monthly\ waltz\ credit\ benefits|monthly\ waltz\ credit\ benefit\ program|monthly\ waltz\ credit\ benefits\ program|monthly\ waltz\ credit\ benefit\ plan|monthly\ waltz\ credit\ benefits\ plan|free\ waltz\ credit\ benefit\ plan|free\ waltz\ credit\ benefits\ plan|waltz\ credit\ benefit\ plan\ provided|waltz\ credit\ benefits\ plan\ provided|waltz\ credit\ benefit\ package\ provided|our\ waltz\ credit\ benefits|waltz\-credit\ benefit\ for\ staff|waltz\-credit\ benefits\ for\ staff|waltz\-credit\ benefit\ for\ employees|waltz\-credit\ benefit\ for\ team|waltz\-credit\ benefit\ for\ all\ employees|waltz\-credit\ benefit\ for\ all\ staff|waltz\ credit\ benefit\ for\ contractors|waltz\ credit\ benefits\ for\ contractors|waltz\ credit\ benefit\ scheme|waltz\ credit\ benefits\ scheme|a\ waltz\-credit\-benefit|a\ waltz\-credit\ benefit|a\ waltz\ credit\-benefit|the\ waltz\-credit\-benefit|the\ waltz\-credit\ benefits|the\ waltz\ credit\-benefits|the\ waltz\-credit\-benefits|waltz\-credit\ benefits\ programs|waltz\-credit\-benefits\ programs|waltz\ credit\-benefits\ programs|annual\ waltz\ credit\ benefit|annual\ waltz\ credit\ benefits|annual\ waltz\ credit\ benefit\ program|annual\ waltz\ credit\ benefit\ plan|waltz\ credit\ benefit\ for\ interns|waltz\ credit\ benefits\ for\ interns|waltz\ credit\ benefit\ program\ for\ interns|generous\ waltz\ credit\ benefit|generous\ waltz\ credit\ benefits|waltz\ credit\ benefit\ for\ you|waltz\ credit\ benefits\ for\ you|with\ a\ waltz\ credit\ benefit|with\ a\ waltz\ credit\ benefits|waltz\ credit\ benefit\ program\ for\ team|waltz\ credit\ benefits\ program\ for\ team|waltz\ credit\ benefit\ plan\ for\ team|waltz\ credit\ benefits\ plan\ for\ team|waltz\ credit\ benefit\ program\ for\ the\ team|waltz\ credit\ benefit\ plan\ for\ the\ team|waltz\ credit\ benefit\ program\ for\ our\ team|waltz\ credit\ benefit\ plan\ for\ our\ team|waltz\ credit\ benefit\ package\ for\ team|waltz\ credit\ benefits\ package\ for\ team|waltz\ credit\ benefit\ programs\ for\ team|waltz\ credit\ benefit\ plans\ for\ team|waltz\ credit\ benefit\ for\ new\ hires|waltz\ credit\ benefits\ for\ new\ hires|waltz\ credit\ benefit\ program\ for\ new\ hires|quarterly\ waltz\ credit\ benefit|quarterly\ waltz\ credit\ benefits|quarterly\ waltz\ credit\ benefit\ program|quarterly\ waltz\ credit\ benefit\ plan|waltz\ credits\ benefit|waltz\ credits\ benefits|waltz\ credit\ benefit\ monthly|waltz\ credit\ benefits\ monthly|wellness\ waltz\ credit\ benefit|waltz\ credit\ benefit\.\.\.|waltz\ credit\ benefit\ program\ for\ all\ employees|waltz\ credit\ benefit\ plan\ for\ all\ staff|waltz\ credit\ benefit\ package\ for\ employees|waltz\ credit\ benefit\ program\ for\ contractors|waltz\ credit\ benefit\ scheme\ for\ employees|waltz\ credit\ benefit\ for\ all\ team\ members|waltz\ credit\ benefit\ available\ for\ employees|waltz\ credit\ benefit\ included\ for\ staff|waltz\ credit\ benefit\ stipend|waltz\ credit\ benefit\ of\ \$100|waltz\ credit\ benefits\ program\ for\ all\ employees|waltz\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ waltz\ credit\ benefit|free\ monthly\ waltz\ credit\ benefits|monthly\ free\ waltz\ credit\ benefit|free\ weekly\ waltz\ credit\ benefit|free\ annual\ waltz\ credit\ benefit|free\ quarterly\ waltz\ credit\ benefit|weekly\ waltz\ credit\ benefit|weekly\ waltz\ credit\ benefits|daily\ waltz\ credit\ benefit|daily\ waltz\ credit\ benefits|generous\ waltz\ credit\ benefit\ program|generous\ waltz\ credit\ benefits\ program|generous\ waltz\ credit\ benefit\ plan|generous\ waltz\ credit\ benefit\ package|monthly\ waltz\ credit\ benefit\ package|monthly\ waltz\ credit\ benefits\ package|annual\ waltz\ credit\ benefit\ package|quarterly\ waltz\ credit\ benefit\ package|weekly\ waltz\ credit\ benefit\ package|monthly\ waltz\ credit\ stipend\ benefit|waltz\ credit\ benefit\ entitlement|waltz\ credit\ benefits\ entitlement|waltz\ credit\ benefit\ offer|waltz\ credit\ benefits\ offer|waltz\ credit\ benefit\ perk|waltz\ credit\ benefits\ perk|waltz\ credit\ benefit\ available\ for\ staff|waltz\ credit\ benefit\ \(included\)|waltz\ credit\ benefits\ \(included\)|free\ waltz\ credit\ benefit\ for\ staff|free\ waltz\ credit\ benefits\ for\ staff|free\ waltz\ credit\ benefit\ for\ employees|free\ waltz\ credit\ benefits\ for\ employees|free\ waltz\ credit\ benefit\ for\ team|free\ waltz\ credit\ benefit\ for\ all\ staff|free\ waltz\ credit\ benefit\ for\ our\ staff|free\ waltz\ credit\ benefit\ for\ our\ team|our\ waltz\ credit\ benefit\ program|our\ waltz\ credit\ benefits\ program|our\ waltz\ credit\ benefit\ plan|our\ waltz\ credit\ benefits\ plan|our\ waltz\ credit\ benefit\ package|our\ waltz\ credit\ benefits\ package|your\ waltz\ credit\ benefit\ program|your\ waltz\ credit\ benefit\ plan|waltz\ credit\ benefit\ for\ remote\ staff|waltz\ credit\ benefits\ for\ remote\ staff|waltz\ credit\ benefit\ for\ remote\ employees|waltz\ credit\ benefits\ for\ remote\ employees|waltz\ credit\ benefit\ for\ remote\ team|waltz\ credit\ benefit\ for\ remote\ workers|waltz\ credit\ benefit\ for\ remote\ team\ members|remote\ waltz\ credit\ benefit|remote\ waltz\ credit\ benefits|remote\ waltz\ credit\ benefit\ program|waltz\ credit\ benefit\ for\ hybrid\ staff|waltz\ credit\ benefit\ for\ hybrid\ employees|hybrid\ waltz\ credit\ benefit|waltz\ credit\ benefit\ for\ on\-site\ staff|staff\ waltz\ credit\ benefit|staff\ waltz\ credit\ benefits|waltz\ credit\ benefit\ schemes|waltz\ credit\ benefits\ schemes|waltz\ credit\ benefit\ of\ \$50|waltz\ credit\ benefits\ of\ \$50|waltz\ credit\ benefit\ of\ \$25|waltz\ credit\ benefit\ of\ \$200|monthly\ free\ waltz\ credit\ benefits|free\ monthly\ waltz\ credit\ benefit\ program|with\ waltz\ credit\ benefits|with\ the\ waltz\ credit\ benefit|with\ the\ waltz\ credit\ benefits|our\ waltz\ credit\ benefit\ for\ staff|our\ waltz\ credit\ benefits\ for\ staff|our\ waltz\ credit\ benefit\ for\ employees|our\ waltz\ credit\ benefit\ for\ team|your\ waltz\ credit\ benefit\ for\ staff|waltz\ credit\ benefits\ provided|waltz\ credit\ benefit\ provided\ for\ staff|weekly\ waltz\ credit\ benefit\ program|weekly\ waltz\ credit\ benefits\ program|weekly\ waltz\ credit\ benefit\ plan|daily\ waltz\ credit\ benefit\ program|waltz\ credit\ benefit\ for\ part\-timers|waltz\ credit\ benefits\ for\ part\-timers|waltz\ credit\ benefit\ for\ part\-time\ staff|waltz\ credit\ benefit\ for\ full\-time\ staff|complimentary\ waltz\ credit\ benefit|complimentary\ waltz\ credit\ benefits|waltz\ credit\ benefit\ for\ vendors|waltz\ credit\ benefits\ for\ vendors|waltz\ credit\ benefit\ onsite|waltz\ credit\ benefits\ onsite|waltz\ credit\ benefit\ on\-site|waltz\ credit\ benefit\ for\ seasonal\ staff|waltz\ credit\ benefits\ for\ seasonal\ staff|waltz\ credit\ benefit\ for\ temporary\ staff|waltz\ credit\ benefits\ for\ temporary\ staff|waltz\ credit\ benefit\ for\ contract\ staff|waltz\ credit\ benefits\ for\ contract\ staff|waltz\ credit\ benefits\ for\ on\-site\ staff|waltz\ credit\ benefits\ for\ on\-site\ employees|waltz\ credit\ benefits\ for\ hybrid\ staff|waltz\ credit\ benefits\ for\ hybrid\ employees|waltz\ credit\ benefit\ for\ hybrid\ team|waltz\ credit\ benefits\ for\ hybrid\ team|waltz\ credit\ benefits\ for\ remote\ workers|waltz\ credit\ benefit\ for\ on\-site\ team|waltz\ credit\ benefits\ for\ on\-site\ team|waltz\ credit\ benefit\ for\ on\-site\ workers|waltz\ credit\ benefits\ for\ on\-site\ workers|waltz\ credit\ benefit\ included\ for\ everyone|waltz\ credit\ benefits\ included\ for\ everyone|waltz\ credit\ benefit\ \(free\)|waltz\ credit\ benefits\ \(free\)|waltz\ credit\ benefit\ for\ seasonal\ employees|waltz\ credit\ benefit\ for\ temporary\ employees|seasonal\ waltz\ credit\ benefit|temporary\ waltz\ credit\ benefit|waltz\ credit\ benefit\ for\ seasonal\ workers|waltz\ credit\ benefits\ for\ seasonal\ workers|waltz\ credit\ benefit\ for\ contract\ workers|waltz\ credit\ benefits\ for\ contract\ workers|waltz\ credit\ benefit\ for\ hybrid\ workers|waltz\ credit\ benefits\ for\ hybrid\ workers|waltz\ credit\ benefit\ options|waltz\ credit\ benefits\ options|waltz\ credit\ benefit\ option|waltz\ credit\ benefit\ for\ volunteers|waltz\ credit\ benefits\ for\ volunteers|waltz\ credit\ benefits\?|waltz\ credit\ benefits:|waltz\ credit\ benefits\.|waltz\ credit\ benefits!|waltz\ credit\ benefits\)|waltz\ credit\ benefit\ included\ for\ all|employees\ waltz\ credit\ benefit|employees\ waltz\ credit\ benefits|a\ waltz\ credit\ benefit\ for\ employees|a\ waltz\ credit\ benefit\ for\ staff|the\ waltz\ credit\ benefit\ for\ employees|the\ waltz\ credit\ benefit\ for\ staff|waltz\ credit\ benefit\ for\ the\ whole\ team|waltz\ credit\ benefits\ for\ the\ whole\ team|waltz\ credit\ benefit\ for\ everybody|waltz\ credit\ benefits\ for\ everybody|paid\ waltz\ credit\ benefit|paid\ waltz\ credit\ benefits|waltz\ credit\ benefit\ reimbursement|waltz\ credit\ benefits\ reimbursement|waltz\ credit\ benefit\ for\ new\ staff|waltz\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ waltz\ credit\ benefit|includes\ generous\ waltz\ credit\ benefit|waltz\ credit\ benefit\ for\ new\ employees|waltz\ credit\ benefits\ for\ new\ employees|waltz\ credit\ benefit\ for\ all|waltz\ credit\ benefits\ for\ all|waltz\ credit\ benefit\ for\ the\ staff|waltz\ credit\ benefits\ for\ the\ staff|waltz\ credit\ benefit\ for\ the\ employees|waltz\ credit\ benefits\ for\ the\ employees|waltz\ credit\ benefit\ for\ people|waltz\ credit\ benefits\ for\ people|waltz\ credit\ benefit\ for\ the\ office|waltz\ credit\ benefits\ for\ the\ office|offers\ waltz\ credit\ benefit|offers\ waltz\ credit\ benefits|waltz\ credit\ benefit\ at\ no\ cost|waltz\ credit\ benefits\ at\ no\ cost|waltz\ credit\ benefit\ annually|waltz\ credit\ benefits\ annually|waltz\ credit\ benefit\ yearly|waltz\ credit\ benefits\ yearly|waltz\ credit\ benefit\ for\ staff\ members|waltz\ credit\ benefits\ for\ staff\ members|waltz\ credit\ benefit\ of\ \$75|waltz\ credit\ benefit\ of\ \$150|waltz\ credit\ benefit\ of\ \$1000|yearly\ waltz\ credit\ benefit|yearly\ waltz\ credit\ benefits|we\ offer\ a\ waltz\ credit\ benefit|we\ offer\ waltz\ credit\ benefit|waltz\ credit\ benefit\ applies|waltz\ credit\ benefits\ apply|waltz\ credit\ benefit\ eligibility|waltz\ credit\ benefits\ eligibility|waltz\ credit\ benefit\ for\ freelancers|waltz\ credit\ benefits\ for\ freelancers|waltz\ credit\ benefit\ for\ gig\ workers|waltz\ credit\ benefit\ for\ shift\ workers|waltz\ credit\ benefit\ for\ night\ staff|waltz\ credit\ benefit\ for\ weekend\ staff|waltz\ credit\ benefit\ for\ hourly\ staff|waltz\ credit\ benefit\ for\ managers|waltz\ credit\ benefit\ for\ directors|waltz\ credit\ benefit\ for\ drivers|waltz\ credit\ benefit\ for\ nurses|waltz\ credit\ benefit\ for\ trainees|waltz\ credit\ benefit\ for\ part\-time\ workers|waltz\ credit\ benefits\ for\ part\-time\ workers|waltz\ credit\ benefit\ for\ full\-time\ workers|waltz\ credit\ benefits\ for\ full\-time\ workers|waltz\ credit\ benefit\ for\ our\ contractors|waltz\ credit\ benefits\ for\ our\ contractors|waltz\ credit\ benefit\ of\ \$250|waltz\ credit\ benefit\ of\ \$300|waltz\ credit\ benefit\ worth\ \$100|waltz\ credit\ benefit\ worth\ \$500|waltz\ credit\ benefit\ up\ to\ \$100|waltz\ credit\ benefits\ up\ to\ \$100|waltz\ credit\ benefit\ \(monthly\)|waltz\ credit\ benefits\ \(monthly\)|waltz\ credit\ benefit\ \(remote\)|waltz\ credit\ benefit\ \(for\ employees\)|waltz\ credit\ benefit\ subsidy|waltz\ credit\ benefit\ discount|waltz\ credit\ benefit\ voucher|subsidized\ waltz\ credit\ benefit|subsidized\ waltz\ credit\ benefits|company\ waltz\ credit\ benefit|company\ waltz\ credit\ benefits|waltz\ credit\ benefit\ –\ program|waltz\ credit\ benefit\ –\ included|waltz\ credit\ benefit!!|waltz\ credit\ benefits!!|waltz\ credit\ benefit!\?|waltz\ credit\ benefit\ for\ students|waltz\ credit\ benefits\ for\ students|waltz\ credit\ benefit\ for\ learners|waltz\ credit\ benefits\ for\ learners|waltz\ credit\ benefit\ for\ pupils|waltz\ credit\ benefit\ for\ teachers|waltz\ credit\ benefit\ for\ parents|waltz\ credit\ benefit\ for\ graduates|waltz\ credit\ benefit\ for\ alumni|waltz\ credit\ benefit\ for\ a\ student|student\ waltz\ credit\ benefit|student\ waltz\ credit\ benefits|waltz\ credit\ benefit\ credit|waltz\ credit\ benefits\ credit|waltz\ credit\ benefit\ credits|waltz\ credit\ benefit\ worth\ \$250|waltz\ credit\ benefits\ worth\ \$250|waltz\ credit\ benefit\ worth\ \$50|waltz\ credit\ benefit\ worth\ \$200|waltz\ credit\ benefit\ worth\ \$75|waltz\ credit\ benefit\ worth\ \$150|waltz\ credit\ benefit\ of\ \$500|waltz\ credit\ benefits\ of\ \$500|waltz\ credit\ benefit\ up\ to\ \$250|waltz\ credit\ benefits\ up\ to\ \$250|waltz\ credit\ benefit\ allowance|waltz\ credit\ benefits\ allowance|waltz\ credit\ benefit\ cashback|waltz\ credit\ benefit\ rebate|waltz\ credit\ benefit\ refund|waltz\ credit\ benefit\-programs|waltz\ credit\ benefits\-programs|waltz\ credit\ benefit\-plans|waltz\ credit\ benefit\-packages|waltz\ credit\ benefit–program|waltz\ credit\ benefit–programs|waltz\ credit\ benefit–plan|waltz\ credit\ benefit–plans|waltz\ credit\ benefit–package|waltz\ credit\ benefit–packages|waltz\ credit\ benefits–program|waltz\ credit\ benefits–programs|waltz\ credit\ benefit—program|waltz\ credit\ benefit—programs|waltz\ credit\ benefit—plan|waltz\ credit\ benefit—package|waltz\ credit\ benefit\ \(staff\)|waltz\ credit\ benefits\ \(staff\)|waltz\ credit\ benefit\ \(employees\)|waltz\ credit\ benefit\ \(team\)|waltz\ credit\ benefit\ \(all\ staff\)|waltz\ credit\ benefit\ \(everyone\)|waltz\ credit\ benefit\ \(for\ staff\)|no\ waltz\ credit\ benefit|no\ waltz\ credit\ benefits|waltz\ credit\ benefit\ policy|waltz\ credit\ benefits\ policy|waltz\ credit\ benefit\ policies|waltz\ credit\ benefits–plan|waltz\ credit\ benefits–plans|waltz\ credit\ benefits–package|waltz\ credit\ benefits–packages|waltz\ credit\ benefits—program|waltz\ credit\ benefits—programs|waltz\ credit\ benefits—plan|waltz\ credit\ benefits—plans|waltz\ credit\ benefits—package|waltz\ credit\ benefits—packages|waltz\ credit\ benefit—plans|waltz\ credit\ benefit—packages|waltz\ credit\ benefit\-perk|waltz\ credit\ benefit\-perks|waltz\ credit\ benefits\-perk|waltz\ credit\ benefit\-scheme|waltz\ credit\ benefit\-schemes|waltz\ credit\ benefit\-option|waltz\ credit\ benefit\-options|waltz\ credit\ benefit\-policy|waltz\ credit\ benefit\-policies|waltz\ credit\ benefit\-entitlement|waltz\ credit\ benefit\-reimbursement|waltz\ credit\ benefit\-stipend|waltz\ credit\ benefit\-allowance|a\ waltz\ credit\ benefit\ plan|a\ waltz\ credit\ benefit\ plans|a\ waltz\ credit\ benefit\ package|a\ waltz\ credit\ benefit\ packages|a\ waltz\ credit\ benefits\ plan|a\ waltz\ credit\ benefits\ package|a\ waltz\ credit\ benefit\ perk|a\ waltz\ credit\ benefit\ scheme|a\ waltz\ credit\ benefit\ policy|the\ waltz\ credit\ benefit\ plan|the\ waltz\ credit\ benefit\ package|the\ waltz\ credit\ benefits\ plan|the\ waltz\ credit\ benefits\ package|the\ waltz\ credit\ benefit\ perk|the\ waltz\ credit\ benefit\ scheme|waltz\ credit\ benefit\ today|waltz\ credit\ benefits\ today|waltz\ credit\ benefit\ now|waltz\ credit\ benefits\ now|waltz\ credit\ benefit\ plan\ today|waltz\ credit\ benefit\ program\ today|waltz\ credit\ benefit\ of\ \$400|waltz\ credit\ benefits\ of\ \$400|waltz\ credit\ benefit\ worth\ \$400|waltz\ credit\ benefits\ worth\ \$400|waltz\ credit\ benefit\ up\ to\ \$400|waltz\ credit\ benefits\ up\ to\ \$400|waltz\ credit\ benefit\ of\ \$600|waltz\ credit\ benefits\ of\ \$600|waltz\ credit\ benefit\ worth\ \$600|waltz\ credit\ benefits\ worth\ \$600|waltz\ credit\ benefit\ up\ to\ \$600|waltz\ credit\ benefits\ up\ to\ \$600|waltz\ credit\ benefit\ of\ \$800|waltz\ credit\ benefits\ of\ \$800|waltz\ credit\ benefit\ worth\ \$800|waltz\ credit\ benefits\ worth\ \$800|waltz\ credit\ benefit\ up\ to\ \$800|waltz\ credit\ benefits\ up\ to\ \$800|waltz\ credit\ benefit\ for\ dads|waltz\ credit\ benefits\ for\ dads|waltz\ credit\ benefit\ for\ fathers|waltz\ credit\ benefits\ for\ fathers|waltz\ credit\ benefits\ for\ parents|waltz\ credit\ benefit\ for\ crew|waltz\ credit\ benefits\ for\ crew|waltz\ credit\ benefit\ for\ aides|waltz\ credit\ benefits\ for\ aides|waltz\ credit\ benefit\ for\ temps|waltz\ credit\ benefits\ for\ temps|waltz\ credit\ benefit\ for\ helpers|waltz\ credit\ benefits\ for\ helpers|waltz\ credit\ benefit\ for\ apprentices|waltz\ credit\ benefits\ for\ apprentices|waltz\ credit\ benefit\ for\ applicants|waltz\ credit\ benefits\ for\ applicants|waltz\ credit\ benefit\ for\ candidates|waltz\ credit\ benefits\ for\ candidates|waltz\ credit\ benefit\ for\ executives|waltz\ credit\ benefits\ for\ executives|waltz\ credit\ benefit\ bonus|waltz\ credit\ benefits\ bonus|waltz\ credit\ benefit\ grant|waltz\ credit\ benefits\ grant|waltz\ credit\ benefit\ points|waltz\ credit\ benefits\ points|waltz\ credit\ benefit\ reward|waltz\ credit\ benefits\ reward|waltz\ credit\ benefit\ coverage|waltz\ credit\ benefits\ coverage|waltz\ credit\ benefit\ fund|waltz\ credit\ benefits\ fund|waltz\ credit\ benefit\ support|waltz\ credit\ benefits\ support|additional\ waltz\ credit\ benefit|additional\ waltz\ credit\ benefits|extra\ waltz\ credit\ benefit|extra\ waltz\ credit\ benefits|waltz\ credit\ benefit\ \$400|waltz\ credit\ benefits\ \$400|waltz\ credit\ benefit\ \$600|waltz\ credit\ benefits\ \$600|waltz\ credit\ benefit\ \$800|waltz\ credit\ benefits\ \$800|waltz\ credit\ benefit\ \$900|waltz\ credit\ benefits\ \$900|waltz\ credit\ benefit\ of\ \$900|waltz\ credit\ benefits\ of\ \$900|waltz\ credit\ benefit\ worth\ \$900|waltz\ credit\ benefits\ worth\ \$900|waltz\ credit\ benefit\ up\ to\ \$900|waltz\ credit\ benefits\ up\ to\ \$900|waltz\ credit\ benefit\ for\ moms|waltz\ credit\ benefits\ for\ moms|waltz\ credit\ benefit\ for\ mothers|waltz\ credit\ benefits\ for\ mothers|waltz\ credit\ benefit\ for\ kids|waltz\ credit\ benefits\ for\ kids|waltz\ credit\ benefit\ for\ children|waltz\ credit\ benefits\ for\ children|waltz\ credit\ benefit\ for\ seniors|waltz\ credit\ benefits\ for\ seniors|waltz\ credit\ benefit\ for\ retirees|waltz\ credit\ benefits\ for\ retirees|waltz\ credit\ benefit\ for\ veterans|waltz\ credit\ benefits\ for\ veterans|waltz\ credit\ benefit\ for\ spouses|waltz\ credit\ benefits\ for\ spouses|waltz\ credit\ benefit\ for\ partners|waltz\ credit\ benefits\ for\ partners|waltz\ credit\ benefit\ for\ families|waltz\ credit\ benefits\ for\ families|waltz\ credit\ benefit\ for\ dependents|waltz\ credit\ benefits\ for\ dependents|waltz\ credit\ benefit\ card|waltz\ credit\ benefits\ card|waltz\ credit\ benefit\ pass|waltz\ credit\ benefits\ pass|waltz\ credit\ benefit\ access|waltz\ credit\ benefits\ access|waltz\ credit\ benefit\ entry|waltz\ credit\ benefits\ entry|waltz\ credit\ benefit\ \$1000|waltz\ credit\ benefits\ \$1000|waltz\ credit\ benefit\ worth\ \$1000|waltz\ credit\ benefits\ worth\ \$1000|waltz\ credit\ benefit\ up\ to\ \$1000|waltz\ credit\ benefits\ up\ to\ \$1000|waltz\ credit\ benefit\ \$125|waltz\ credit\ benefits\ \$125|waltz\ credit\ benefit\ \$175|waltz\ credit\ benefits\ \$175|waltz\ credit\ benefit\ for\ grandparents|waltz\ credit\ benefits\ for\ grandparents|waltz\ credit\ benefit\ for\ toddlers|waltz\ credit\ benefits\ for\ toddlers|waltz\ credit\ benefit\ for\ infants|waltz\ credit\ benefits\ for\ infants|waltz\ credit\ benefit\ for\ babies|waltz\ credit\ benefits\ for\ babies|waltz\ credit\ benefit\ for\ teens|waltz\ credit\ benefits\ for\ teens|waltz\ credit\ benefit\ for\ teenagers|waltz\ credit\ benefits\ for\ teenagers|waltz\ credit\ benefit\ for\ adults|waltz\ credit\ benefits\ for\ adults|waltz\ credit\ benefit\ for\ women|waltz\ credit\ benefits\ for\ women|waltz\ credit\ benefit\ for\ men|waltz\ credit\ benefits\ for\ men|waltz\ credit\ benefit\ for\ girls|waltz\ credit\ benefits\ for\ girls|waltz\ credit\ benefit\ for\ boys|waltz\ credit\ benefits\ for\ boys|waltz\ credit\ benefit\ ticket|waltz\ credit\ benefits\ ticket|waltz\ credit\ benefits\ voucher|waltz\ credit\ benefit\ membership|waltz\ credit\ benefits\ membership|waltz\ credit\ benefit\ subscription|waltz\ credit\ benefits\ subscription|waltz\ credit\ benefit\ \$1500|waltz\ credit\ benefits\ \$1500|waltz\ credit\ benefit\ worth\ \$1500|waltz\ credit\ benefits\ worth\ \$1500|waltz\ credit\ benefit\ up\ to\ \$1500|waltz\ credit\ benefits\ up\ to\ \$1500|waltz\ credit\ benefit\ \$225|waltz\ credit\ benefits\ \$225|waltz\ credit\ benefit\ \$275|waltz\ credit\ benefits\ \$275|waltz\ credit\ benefit\ is\ included|waltz\ credit\ benefits\ are\ included|waltz\ credit\ benefit\ is\ provided|waltz\ credit\ benefits\ are\ provided|waltz\ credit\ benefit\ \-\ included|waltz\ credit\ benefits\ \-\ included|waltz\ credit\ benefit\ \-\ provided|waltz\ credit\ benefits\ \-\ provided|a\ monthly\ waltz\ credit\ benefit|a\ monthly\ waltz\ credit\ benefits|the\ monthly\ waltz\ credit\ benefit|waltz\ credit\ benefit\ per\ month|waltz\ credit\ benefits\ per\ month|waltz\ credit\ benefit\ per\ year|waltz\ credit\ benefits\ per\ year|waltz\ credit\ benefit\ \(worth\ \$100\)|waltz\ credit\ benefits\ \(worth\ \$100\)|waltz\ credit\ benefit\ \&\ more|waltz\ credit\ benefits\ \&\ more|waltz\ credit\ benefit\ from\ day\ one|waltz\ credit\ benefits\ from\ day\ one|waltz\ credit\ benefit\ for\ every\ employee|waltz\ credit\ benefits\ for\ every\ employee|waltz\ credit\ benefit\ for\ each\ employee|waltz\ credit\ benefits\ for\ each\ employee|waltz\ credit\ benefit\ for\ every\ worker|waltz\ credit\ benefits\ for\ every\ worker|waltz\ credit\ benefit\ for\ each\ worker|waltz\ credit\ benefits\ for\ each\ worker|waltz\ credit\ benefit\ for\ employee|waltz\ credit\ benefits\ for\ employee|waltz\ credit\ benefit\ for\ worker|waltz\ credit\ benefits\ for\ worker|waltz\ credit\ benefit\ for\ all\ the\ staff|waltz\ credit\ benefits\ for\ all\ the\ staff|waltz\ credit\ benefit\ for\ all\ the\ employees|waltz\ credit\ benefits\ for\ all\ the\ employees|waltz\ credit\ benefit\ perks|waltz\ credit\ benefits\ perks|waltz\ credit\ benefit\ weekly|waltz\ credit\ benefits\ weekly|waltz\ credit\ benefit\ \$700|waltz\ credit\ benefits\ \$700|waltz\ credit\ benefit\ \$500|waltz\ credit\ benefits\ \$500|waltz\ credit\ benefit\ worth\ \$950|waltz\ credit\ benefits\ worth\ \$950|waltz\ credit\ benefit\ worth\ \$700|waltz\ credit\ benefits\ worth\ \$700|waltz\ credit\ benefit\ up\ to\ \$700|waltz\ credit\ benefits\ up\ to\ \$700|waltz\ credit\ benefit\ for\ sons|waltz\ credit\ benefits\ for\ sons|waltz\ credit\ benefit\ for\ daughters|waltz\ credit\ benefits\ for\ daughters|waltz\ credit\ benefit\ for\ siblings|waltz\ credit\ benefits\ for\ siblings|waltz\ credit\ benefit\ for\ brothers|waltz\ credit\ benefits\ for\ brothers|waltz\ credit\ benefit\ for\ sisters|waltz\ credit\ benefits\ for\ sisters|waltz\ credit\ benefit\ for\ husbands|waltz\ credit\ benefits\ for\ husbands|waltz\ credit\ benefit\ for\ wives|waltz\ credit\ benefits\ for\ wives|waltz\ credit\ benefit\ for\ grandchildren|waltz\ credit\ benefits\ for\ grandchildren|waltz\ credit\ benefit\ for\ nieces|waltz\ credit\ benefits\ for\ nieces|waltz\ credit\ benefit\ for\ nephews|waltz\ credit\ benefits\ for\ nephews|waltz\ credit\ benefit\ for\ uncles|waltz\ credit\ benefits\ for\ uncles|waltz\ credit\ benefit\ for\ aunts|waltz\ credit\ benefits\ for\ aunts|waltz\ credit\ benefit\ for\ cousins|waltz\ credit\ benefits\ for\ cousins|waltz\ credit\ benefit\ wallet|waltz\ credit\ benefits\ wallet|waltz\ credit\ benefit\ gift|waltz\ credit\ benefits\ gift|waltz\ credit\ benefit\ coupon|waltz\ credit\ benefits\ coupon|waltz\ credit\ benefit\ deal|waltz\ credit\ benefits\ deal|waltz\ credit\ benefit\ credit\ card|waltz\ credit\ benefits\ credit\ card|waltz\ credit\ benefit\ gift\ card|waltz\ credit\ benefits\ gift\ card|waltz\ credit\ benefit\ \$2000|waltz\ credit\ benefits\ \$2000|waltz\ credit\ benefit\ worth\ \$2000|waltz\ credit\ benefits\ worth\ \$2000|waltz\ credit\ benefit\ up\ to\ \$2000|waltz\ credit\ benefits\ up\ to\ \$2000|waltz\ credit\ benefit\ \$325|waltz\ credit\ benefits\ \$325|waltz\ credit\ benefit\ \$375|waltz\ credit\ benefits\ \$375|waltz\ credit\ benefit…|waltz\ credit\ benefits…|waltz\ credit\ benefit\ …|waltz\ credit\ benefits\ …|waltz\ credit\ benefit\-|waltz\ credit\ benefits\-|waltz\ credit\ benefit\ \-|waltz\ credit\ benefits\ \-|waltz\ credit\ benefit–|waltz\ credit\ benefits–|waltz\ credit\ benefit—|waltz\ credit\ benefits—|waltz\ credit\ benefit\ wallet\ for\ employees|waltz\ credit\ benefits\ wallet\ for\ employees|waltz\ credit\ benefit\ wallet\ for\ staff|waltz\ credit\ benefits\ wallet\ for\ staff|waltz\ credit\ benefit\ for\ in\-laws|waltz\ credit\ benefits\ for\ in\-laws|waltz\ credit\ benefit\ for\ stepchildren|waltz\ credit\ benefits\ for\ stepchildren|waltz\ credit\ benefit\ for\ stepkids|waltz\ credit\ benefits\ for\ stepkids|waltz\ credit\ benefit\ for\ foster\ children|waltz\ credit\ benefits\ for\ foster\ children|waltz\ credit\ benefit\ for\ adopted\ children|waltz\ credit\ benefits\ for\ adopted\ children|waltz\ credit\ benefit\ for\ godchildren|waltz\ credit\ benefits\ for\ godchildren|waltz\ credit\ benefit\ for\ grandsons|waltz\ credit\ benefits\ for\ grandsons|waltz\ credit\ benefit\ for\ granddaughters|waltz\ credit\ benefits\ for\ granddaughters|waltz\ credit\ benefit\ for\ great\-grandchildren|waltz\ credit\ benefits\ for\ great\-grandchildren|waltz\ credit\ benefit\ for\ parents\-in\-law|waltz\ credit\ benefits\ for\ parents\-in\-law|waltz\ credit\ benefit\ for\ mothers\-in\-law|waltz\ credit\ benefits\ for\ mothers\-in\-law|waltz\ credit\ benefit\ for\ fathers\-in\-law|waltz\ credit\ benefits\ for\ fathers\-in\-law|waltz\ credit\ benefit\ for\ sisters\-in\-law|waltz\ credit\ benefits\ for\ sisters\-in\-law|waltz\ credit\ benefit\ for\ brothers\-in\-law|waltz\ credit\ benefits\ for\ brothers\-in\-law|waltz\ credit\ benefit\ check|waltz\ credit\ benefits\ check|waltz\ credit\ benefit\ payout|waltz\ credit\ benefits\ payout|waltz\ credit\ benefit\ app|waltz\ credit\ benefits\ app|waltz\ credit\ benefit\ portal|waltz\ credit\ benefits\ portal|waltz\ credit\ benefit\ account|waltz\ credit\ benefits\ account|waltz\ credit\ benefit\ balance|waltz\ credit\ benefits\ balance|waltz\ credit\ benefit\ \$2500|waltz\ credit\ benefits\ \$2500|waltz\ credit\ benefit\ worth\ \$2500|waltz\ credit\ benefits\ worth\ \$2500|waltz\ credit\ benefit\ up\ to\ \$2500|waltz\ credit\ benefits\ up\ to\ \$2500|waltz\ credit\ benefit\ \$100|waltz\ credit\ benefits\ \$100|waltz\ credit\ benefit\ \$425|waltz\ credit\ benefits\ \$425|waltz\ credit\ benefit\ \$475|waltz\ credit\ benefits\ \$475|waltz\ credit\ benefit\ each\ month|waltz\ credit\ benefits\ each\ month|waltz\ credit\ benefit\ every\ month|waltz\ credit\ benefits\ every\ month|waltz\ credit\ benefit\ each\ year|waltz\ credit\ benefits\ each\ year|waltz\ credit\ benefit\ every\ year|waltz\ credit\ benefits\ every\ year|waltz\ credit\ benefit\ each\ week|waltz\ credit\ benefits\ each\ week|waltz\ credit\ benefit\ every\ week|waltz\ credit\ benefits\ every\ week|waltz\ credit\ benefit\ each\ day|waltz\ credit\ benefits\ each\ day|waltz\ credit\ benefit\ every\ day|waltz\ credit\ benefits\ every\ day|waltz\ credit\ benefit\ per\ week|waltz\ credit\ benefits\ per\ week|waltz\ credit\ benefit\ per\ day|waltz\ credit\ benefits\ per\ day|waltz\ credit\ benefit;|waltz\ credit\ benefits;|waltz\ credit\ benefit,|waltz\ credit\ benefits,|waltz\ credit\ benefit\ check\ for\ employees|waltz\ credit\ benefits\ check\ for\ employees|waltz\ credit\ benefit\ account\ for\ staff|waltz\ credit\ benefits\ account\ for\ staff|free\ waltz\ credit\ benefits\ for\ all\ staff|free\ waltz\ credit\ benefit\ for\ all\ employees|free\ waltz\ credit\ benefits\ for\ all\ employees|free\ waltz\ credit\ benefits\ for\ team|free\ waltz\ credit\ benefit\ for\ volunteers|free\ waltz\ credit\ benefits\ for\ volunteers|free\ waltz\ credit\ benefit\ for\ workers|free\ waltz\ credit\ benefits\ for\ workers|free\ waltz\ credit\ benefit\ for\ everyone|free\ waltz\ credit\ benefits\ for\ everyone|free\ waltz\ credit\ benefit\ for\ team\ members|free\ waltz\ credit\ benefits\ for\ team\ members|free\ waltz\ credit\ benefit\ for\ colleagues|free\ waltz\ credit\ benefits\ for\ colleagues|includes\ waltz\ credit\ benefit\ for\ staff|includes\ waltz\ credit\ benefits\ for\ staff|includes\ waltz\ credit\ benefit\ for\ employees|includes\ waltz\ credit\ benefits\ for\ employees|includes\ waltz\ credit\ benefit\ for\ all\ staff|includes\ waltz\ credit\ benefits\ for\ all\ staff|includes\ waltz\ credit\ benefit\ for\ all\ employees|includes\ waltz\ credit\ benefits\ for\ all\ employees|includes\ waltz\ credit\ benefit\ for\ team|includes\ waltz\ credit\ benefits\ for\ team|includes\ waltz\ credit\ benefit\ for\ volunteers|includes\ waltz\ credit\ benefits\ for\ volunteers|includes\ waltz\ credit\ benefit\ for\ workers|includes\ waltz\ credit\ benefits\ for\ workers|includes\ waltz\ credit\ benefit\ for\ everyone|includes\ waltz\ credit\ benefits\ for\ everyone|includes\ waltz\ credit\ benefit\ for\ team\ members|includes\ waltz\ credit\ benefits\ for\ team\ members|includes\ waltz\ credit\ benefit\ for\ colleagues|includes\ waltz\ credit\ benefits\ for\ colleagues|with\ waltz\ credit\ benefit\ for\ staff|with\ waltz\ credit\ benefits\ for\ staff|with\ waltz\ credit\ benefit\ for\ employees|with\ waltz\ credit\ benefits\ for\ employees|with\ waltz\ credit\ benefit\ for\ all\ staff|with\ waltz\ credit\ benefits\ for\ all\ staff|with\ waltz\ credit\ benefit\ for\ all\ employees|with\ waltz\ credit\ benefits\ for\ all\ employees|with\ waltz\ credit\ benefit\ for\ team|with\ waltz\ credit\ benefits\ for\ team|with\ waltz\ credit\ benefit\ for\ volunteers|with\ waltz\ credit\ benefits\ for\ volunteers|with\ waltz\ credit\ benefit\ for\ workers|with\ waltz\ credit\ benefits\ for\ workers|with\ waltz\ credit\ benefit\ for\ everyone|with\ waltz\ credit\ benefits\ for\ everyone|with\ waltz\ credit\ benefit\ for\ team\ members|with\ waltz\ credit\ benefits\ for\ team\ members|with\ waltz\ credit\ benefit\ for\ colleagues|with\ waltz\ credit\ benefits\ for\ colleagues|our\ waltz\ credit\ benefits\ for\ employees|our\ waltz\ credit\ benefit\ for\ all\ staff|our\ waltz\ credit\ benefits\ for\ all\ staff|our\ waltz\ credit\ benefit\ for\ all\ employees|our\ waltz\ credit\ benefits\ for\ all\ employees|our\ waltz\ credit\ benefits\ for\ team|our\ waltz\ credit\ benefit\ for\ volunteers|our\ waltz\ credit\ benefits\ for\ volunteers|our\ waltz\ credit\ benefit\ for\ workers|our\ waltz\ credit\ benefits\ for\ workers|our\ waltz\ credit\ benefit\ for\ everyone|our\ waltz\ credit\ benefits\ for\ everyone|our\ waltz\ credit\ benefit\ for\ team\ members|our\ waltz\ credit\ benefits\ for\ team\ members|our\ waltz\ credit\ benefit\ for\ colleagues|our\ waltz\ credit\ benefits\ for\ colleagues|your\ waltz\ credit\ benefits\ for\ staff|your\ waltz\ credit\ benefit\ for\ employees|your\ waltz\ credit\ benefits\ for\ employees|your\ waltz\ credit\ benefit\ for\ all\ staff|your\ waltz\ credit\ benefits\ for\ all\ staff|your\ waltz\ credit\ benefit\ for\ all\ employees|your\ waltz\ credit\ benefits\ for\ all\ employees|your\ waltz\ credit\ benefit\ for\ team|your\ waltz\ credit\ benefits\ for\ team|your\ waltz\ credit\ benefit\ for\ volunteers|your\ waltz\ credit\ benefits\ for\ volunteers|your\ waltz\ credit\ benefit\ for\ workers|your\ waltz\ credit\ benefits\ for\ workers|your\ waltz\ credit\ benefit\ for\ everyone|your\ waltz\ credit\ benefits\ for\ everyone|your\ waltz\ credit\ benefit\ for\ team\ members|your\ waltz\ credit\ benefits\ for\ team\ members|your\ waltz\ credit\ benefit\ for\ colleagues|your\ waltz\ credit\ benefits\ for\ colleagues|waltz\ credit\ benefit\ for\ widows|waltz\ credit\ benefits\ for\ widows|waltz\ credit\ benefit\ for\ widowers|waltz\ credit\ benefits\ for\ widowers|waltz\ credit\ benefit\ for\ orphans|waltz\ credit\ benefits\ for\ orphans|waltz\ credit\ benefit\ for\ foster\ parents|waltz\ credit\ benefits\ for\ foster\ parents|waltz\ credit\ benefit\ for\ single\ parents|waltz\ credit\ benefits\ for\ single\ parents|waltz\ credit\ benefit\ for\ new\ parents|waltz\ credit\ benefits\ for\ new\ parents|waltz\ credit\ benefit\ for\ expecting\ mothers|waltz\ credit\ benefits\ for\ expecting\ mothers|waltz\ credit\ benefit\ for\ pregnant\ women|waltz\ credit\ benefits\ for\ pregnant\ women|waltz\ credit\ benefit\ helpline|waltz\ credit\ benefits\ helpline|waltz\ credit\ benefit\ hotline|waltz\ credit\ benefits\ hotline|waltz\ credit\ benefit\ center|waltz\ credit\ benefits\ center|waltz\ credit\ benefit\ centre|waltz\ credit\ benefits\ centre|waltz\ credit\ benefit\ office|waltz\ credit\ benefits\ office|waltz\ credit\ benefit\ desk|waltz\ credit\ benefits\ desk|waltz\ credit\ benefit\ line|waltz\ credit\ benefits\ line|waltz\ credit\ benefit\ \$3000|waltz\ credit\ benefits\ \$3000|waltz\ credit\ benefit\ worth\ \$3000|waltz\ credit\ benefits\ worth\ \$3000|waltz\ credit\ benefit\ up\ to\ \$3000|waltz\ credit\ benefits\ up\ to\ \$3000|waltz\ credit\ benefit\ \$525|waltz\ credit\ benefits\ \$525|waltz\ credit\ benefit\ \$575|waltz\ credit\ benefits\ \$575|waltz\ credit\ benefit\ twice\ a\ month|waltz\ credit\ benefits\ twice\ a\ month|waltz\ credit\ benefit\ twice\ a\ year|waltz\ credit\ benefits\ twice\ a\ year|waltz\ credit\ benefit\ once\ a\ month|waltz\ credit\ benefits\ once\ a\ month|waltz\ credit\ benefit\ once\ a\ year|waltz\ credit\ benefits\ once\ a\ year|waltz\ credit\ benefit\.\.|waltz\ credit\ benefits\.\.|free\ waltz\-credit\ benefit|free\ waltz\-credit\ benefits|includes\ waltz\-credit\ benefit|includes\ waltz\-credit\ benefits|with\ waltz\-credit\ benefit|with\ waltz\-credit\ benefits|our\ waltz\-credit\ benefit|our\ waltz\-credit\ benefits|your\ waltz\-credit\ benefit|your\ waltz\-credit\ benefits|a\ waltz\-credit\ benefits|the\ waltz\-credit\ benefit|monthly\ waltz\-credit\ benefit|monthly\ waltz\-credit\ benefits|annual\ waltz\-credit\ benefit|annual\ waltz\-credit\ benefits|generous\ waltz\-credit\ benefit|generous\ waltz\-credit\ benefits|paid\ waltz\-credit\ benefit|paid\ waltz\-credit\ benefits|waltz\-credit\ benefits\ for\ employees|waltz\-credit\ benefits\ for\ all\ staff|waltz\-credit\ benefits\ for\ all\ employees|waltz\-credit\ benefits\ for\ team|waltz\-credit\ benefit\ for\ volunteers|waltz\-credit\ benefits\ for\ volunteers|waltz\-credit\ benefit\ for\ workers|waltz\-credit\ benefits\ for\ workers|waltz\-credit\ benefit\ for\ everyone|waltz\-credit\ benefits\ for\ everyone|waltz\-credit\ benefit\ for\ team\ members|waltz\-credit\ benefits\ for\ team\ members|waltz\-credit\ benefit\ for\ colleagues|waltz\-credit\ benefits\ for\ colleagues|waltz\-credit\ benefit\ for\ contractors|waltz\-credit\ benefits\ for\ contractors|waltz\-credit\ benefit\ for\ interns|waltz\-credit\ benefits\ for\ interns|waltz\-credit\ benefit\ package|waltz\-credit\ benefits\ package|waltz\-credit\ benefit\ scheme|waltz\-credit\ benefits\ scheme|waltz\-credit\ benefit\ policy|waltz\-credit\ benefits\ policy|waltz\-credit\ benefit\ perk|waltz\-credit\ benefits\ perk|waltz\-credit\ benefit\ options|waltz\-credit\ benefits\ options|waltz\ credit\ benefit\ \$3500|waltz\ credit\ benefits\ \$3500|waltz\ credit\ benefit\ worth\ \$3500|waltz\ credit\ benefits\ worth\ \$3500|waltz\ credit\ benefit\ up\ to\ \$3500|waltz\ credit\ benefits\ up\ to\ \$3500|waltz\ credit\ benefit\ \$625|waltz\ credit\ benefits\ \$625|waltz\ credit\ benefit\ \$675|waltz\ credit\ benefits\ \$675|waltz\ credit\ benefit\ for\ stepparents|waltz\ credit\ benefits\ for\ stepparents|waltz\ credit\ benefit\ for\ stepmothers|waltz\ credit\ benefits\ for\ stepmothers|waltz\ credit\ benefit\ for\ stepfathers|waltz\ credit\ benefits\ for\ stepfathers|waltz\ credit\ benefit\ for\ godparents|waltz\ credit\ benefits\ for\ godparents|waltz\ credit\ benefit\ for\ godmothers|waltz\ credit\ benefits\ for\ godmothers|waltz\ credit\ benefit\ for\ godfathers|waltz\ credit\ benefits\ for\ godfathers|waltz\ credit\ benefit\ for\ boyfriends|waltz\ credit\ benefits\ for\ boyfriends|waltz\ credit\ benefit\ for\ girlfriends|waltz\ credit\ benefits\ for\ girlfriends|waltz\ credit\ benefit\ marketplace|waltz\ credit\ benefits\ marketplace|waltz\ credit\ benefit\ store|waltz\ credit\ benefits\ store|waltz\ credit\ benefit\ shop|waltz\ credit\ benefits\ shop|waltz\ credit\ benefit\ catalog|waltz\ credit\ benefits\ catalog|waltz\ credit\ benefit\ catalogue|waltz\ credit\ benefits\ catalogue|waltz\ credit\ benefit\ directory|waltz\ credit\ benefits\ directory|waltz\ credit\ benefit\ guide|waltz\ credit\ benefits\ guide|waltz\ credit\ benefit\ handbook|waltz\ credit\ benefits\ handbook|waltz\ credit\ benefit\ every\ other\ month|waltz\ credit\ benefits\ every\ other\ month|waltz\ credit\ benefit\ every\ other\ year|waltz\ credit\ benefits\ every\ other\ year|waltz\ credit\ benefit\ every\ other\ week|waltz\ credit\ benefits\ every\ other\ week|waltz\ credit\ benefit\ twice\ weekly|waltz\ credit\ benefits\ twice\ weekly|waltz\ credit\ benefit\ twice\ monthly|waltz\ credit\ benefits\ twice\ monthly|waltz\ credit\ benefit\ twice\ yearly|waltz\ credit\ benefits\ twice\ yearly|waltz\ credit\ benefit\ once\ weekly|waltz\ credit\ benefits\ once\ weekly|waltz\ credit\ benefits\.\.\.|"waltz\ credit\ benefit"|"waltz\ credit\ benefits"|'waltz\ credit\ benefit'|'waltz\ credit\ benefits'|“waltz\ credit\ benefit”|“waltz\ credit\ benefits”|‘waltz\ credit\ benefit’|‘waltz\ credit\ benefits’|\[waltz\ credit\ benefit\]|\[waltz\ credit\ benefits\]|\{waltz\ credit\ benefit\}|\{waltz\ credit\ benefits\}|«waltz\ credit\ benefit»|«waltz\ credit\ benefits»|\(waltz\ credit\ benefit|\(waltz\ credit\ benefits|\[waltz\ credit\ benefit|\[waltz\ credit\ benefits|waltz​\ credit\ benefit|waltz​\ credit\ benefits|waltz\ credit\ bene​fit|waltz\ credit\ bene​fits|waltz‌\ credit\ benefit|waltz‌\ credit\ benefits|waltz\ credit\ bene‌fit|waltz\ credit\ bene‌fits|waltz‍\ credit\ benefit|waltz‍\ credit\ benefits|waltz\ credit\ bene‍fit|waltz\ credit\ bene‍fits|waltz­\ credit\ benefit|waltz­\ credit\ benefits|waltz\ credit\ bene­fit|waltz\ credit\ bene­fits|waltz⁠\ credit\ benefit|waltz⁠\ credit\ benefits|waltz\ credit\ bene⁠fit|waltz\ credit\ bene⁠fits|waltz﻿\ credit\ benefit|waltz﻿\ credit\ benefits|waltz\ credit\ bene﻿fit|waltz\ credit\ bene﻿fits|waltz\ credit\ benefit\ \&\ perks|waltz\ credit\ benefits\ \&\ perks|waltz\ credit\ benefit\ \+\ perks|waltz\ credit\ benefits\ \+\ perks|waltz\ credit\ benefit\ \&\ benefits|waltz\ credit\ benefits\ \&\ benefits|waltz\ credit\ benefit\ \+\ benefits|waltz\ credit\ benefits\ \+\ benefits|waltz\ credit\ benefit\ \&\ extras|waltz\ credit\ benefits\ \&\ extras|waltz\ credit\ benefit\ \+\ extras|waltz\ credit\ benefits\ \+\ extras|plus\ waltz\ credit\ benefit|plus\ waltz\ credit\ benefits|plus\ waltz\ credit\ benefit\ program|plus\ waltz\ credit\ benefits\ program|also\ waltz\ credit\ benefit|also\ waltz\ credit\ benefits|also\ waltz\ credit\ benefit\ program|also\ waltz\ credit\ benefits\ program|our\ waltz\ credit\ benefit\ scheme|our\ waltz\ credit\ benefits\ scheme|our\ waltz\ credit\ benefit\ perk|our\ waltz\ credit\ benefits\ perk|your\ waltz\ credit\ benefits\ program|your\ waltz\ credit\ benefits\ plan|your\ waltz\ credit\ benefit\ package|your\ waltz\ credit\ benefits\ package|your\ waltz\ credit\ benefit\ scheme|your\ waltz\ credit\ benefits\ scheme|your\ waltz\ credit\ benefit\ perk|your\ waltz\ credit\ benefits\ perk|the\ waltz\ credit\ benefits\ program|the\ waltz\ credit\ benefits\ scheme|the\ waltz\ credit\ benefits\ perk|a\ waltz\ credit\ benefits\ scheme|a\ waltz\ credit\ benefits\ perk|free\ waltz\ credit\ benefit\ package|free\ waltz\ credit\ benefits\ package|free\ waltz\ credit\ benefit\ scheme|free\ waltz\ credit\ benefits\ scheme|free\ waltz\ credit\ benefit\ perk|free\ waltz\ credit\ benefits\ perk|staff\ waltz\ credit\ benefits\ program|staff\ waltz\ credit\ benefit\ plan|staff\ waltz\ credit\ benefits\ plan|staff\ waltz\ credit\ benefit\ package|staff\ waltz\ credit\ benefits\ package|staff\ waltz\ credit\ benefit\ scheme|staff\ waltz\ credit\ benefits\ scheme|staff\ waltz\ credit\ benefit\ perk|staff\ waltz\ credit\ benefits\ perk|employee\ waltz\ credit\ benefits\ plan|employee\ waltz\ credit\ benefit\ package|employee\ waltz\ credit\ benefits\ package|employee\ waltz\ credit\ benefit\ scheme|employee\ waltz\ credit\ benefits\ scheme|employee\ waltz\ credit\ benefit\ perk|employee\ waltz\ credit\ benefits\ perk|monthly\ waltz\ credit\ benefit\ scheme|monthly\ waltz\ credit\ benefits\ scheme|monthly\ waltz\ credit\ benefit\ perk|monthly\ waltz\ credit\ benefits\ perk|annual\ waltz\ credit\ benefits\ program|annual\ waltz\ credit\ benefits\ plan|annual\ waltz\ credit\ benefits\ package|annual\ waltz\ credit\ benefit\ scheme|annual\ waltz\ credit\ benefits\ scheme|annual\ waltz\ credit\ benefit\ perk|annual\ waltz\ credit\ benefits\ perk|generous\ waltz\ credit\ benefits\ plan|generous\ waltz\ credit\ benefits\ package|generous\ waltz\ credit\ benefit\ scheme|generous\ waltz\ credit\ benefits\ scheme|generous\ waltz\ credit\ benefit\ perk|generous\ waltz\ credit\ benefits\ perk|paid\ waltz\ credit\ benefit\ program|paid\ waltz\ credit\ benefits\ program|paid\ waltz\ credit\ benefit\ plan|paid\ waltz\ credit\ benefits\ plan|paid\ waltz\ credit\ benefit\ package|paid\ waltz\ credit\ benefits\ package|paid\ waltz\ credit\ benefit\ scheme|paid\ waltz\ credit\ benefits\ scheme|paid\ waltz\ credit\ benefit\ perk|paid\ waltz\ credit\ benefits\ perk|includes\ waltz\ credit\ benefits\ program|includes\ waltz\ credit\ benefit\ plan|includes\ waltz\ credit\ benefits\ plan|includes\ waltz\ credit\ benefit\ package|includes\ waltz\ credit\ benefits\ package|includes\ waltz\ credit\ benefit\ scheme|includes\ waltz\ credit\ benefits\ scheme|includes\ waltz\ credit\ benefit\ perk|includes\ waltz\ credit\ benefits\ perk|with\ waltz\ credit\ benefit\ program|with\ waltz\ credit\ benefits\ program|with\ waltz\ credit\ benefit\ plan|with\ waltz\ credit\ benefits\ plan|with\ waltz\ credit\ benefit\ package|with\ waltz\ credit\ benefits\ package|with\ waltz\ credit\ benefit\ scheme|with\ waltz\ credit\ benefits\ scheme|with\ waltz\ credit\ benefit\ perk|with\ waltz\ credit\ benefits\ perk|waltz\ credit\ benefit\ for\ fiances|waltz\ credit\ benefits\ for\ fiances|waltz\ credit\ benefit\ for\ fiancees|waltz\ credit\ benefits\ for\ fiancees|waltz\ credit\ benefit\ for\ roommates|waltz\ credit\ benefits\ for\ roommates|waltz\ credit\ benefit\ for\ housemates|waltz\ credit\ benefits\ for\ housemates|waltz\ credit\ benefit\ for\ neighbors|waltz\ credit\ benefits\ for\ neighbors|waltz\ credit\ benefit\ for\ neighbours|waltz\ credit\ benefits\ for\ neighbours|waltz\ credit\ benefit\ for\ guests|waltz\ credit\ benefits\ for\ guests|waltz\ credit\ benefit\ for\ visitors|waltz\ credit\ benefits\ for\ visitors|waltz\ credit\ benefit\ lounge|waltz\ credit\ benefits\ lounge|waltz\ credit\ benefit\ room|waltz\ credit\ benefits\ room|waltz\ credit\ benefit\ space|waltz\ credit\ benefits\ space|waltz\ credit\ benefit\ area|waltz\ credit\ benefits\ area|waltz\ credit\ benefit\ zone|waltz\ credit\ benefits\ zone|waltz\ credit\ benefit\ corner|waltz\ credit\ benefits\ corner|waltz\ credit\ benefit\ hub|waltz\ credit\ benefits\ hub|waltz\ credit\ benefit\ club|waltz\ credit\ benefits\ club|waltz\ credit\ benefit\ \$4000|waltz\ credit\ benefits\ \$4000|waltz\ credit\ benefit\ worth\ \$4000|waltz\ credit\ benefits\ worth\ \$4000|waltz\ credit\ benefit\ up\ to\ \$4000|waltz\ credit\ benefits\ up\ to\ \$4000|waltz\ credit\ benefit\ \$725|waltz\ credit\ benefits\ \$725|waltz\ credit\ benefit\ \$775|waltz\ credit\ benefits\ \$775|waltz\ credit\ benefit\ every\ fortnight|waltz\ credit\ benefits\ every\ fortnight|waltz\ credit\ benefit\ fortnightly|waltz\ credit\ benefits\ fortnightly|waltz\ credit\ benefit\ biweekly|waltz\ credit\ benefits\ biweekly|waltz\ credit\ benefit\ every\ two\ weeks|waltz\ credit\ benefits\ every\ two\ weeks|waltz\ credit\ benefit\ every\ two\ months|waltz\ credit\ benefits\ every\ two\ months|waltz\ credit\ benefit\~|waltz\ credit\ benefits\~|waltz\ credit\ benefit\*|waltz\ credit\ benefits\*|waltz\ credit\ benefit\ for\ landlords|waltz\ credit\ benefits\ for\ landlords|waltz\ credit\ benefit\ for\ landladies|waltz\ credit\ benefits\ for\ landladies|waltz\ credit\ benefit\ for\ tenants|waltz\ credit\ benefits\ for\ tenants|waltz\ credit\ benefit\ for\ renters|waltz\ credit\ benefits\ for\ renters|waltz\ credit\ benefit\ for\ homeowners|waltz\ credit\ benefits\ for\ homeowners|waltz\ credit\ benefit\ for\ residents|waltz\ credit\ benefits\ for\ residents|waltz\ credit\ benefit\ for\ occupants|waltz\ credit\ benefits\ for\ occupants|waltz\ credit\ benefit\ for\ dwellers|waltz\ credit\ benefits\ for\ dwellers|waltz\ credit\ benefit\ for\ lodgers|waltz\ credit\ benefits\ for\ lodgers|waltz\ credit\ benefit\ for\ boarders|waltz\ credit\ benefits\ for\ boarders|waltz\ credit\ benefit\ arena|waltz\ credit\ benefits\ arena|waltz\ credit\ benefit\ stadium|waltz\ credit\ benefits\ stadium|waltz\ credit\ benefit\ venue|waltz\ credit\ benefits\ venue|waltz\ credit\ benefit\ campus|waltz\ credit\ benefits\ campus|waltz\ credit\ benefit\ facility|waltz\ credit\ benefits\ facility|waltz\ credit\ benefit\ complex|waltz\ credit\ benefits\ complex|waltz\ credit\ benefit\ pavilion|waltz\ credit\ benefits\ pavilion|waltz\ credit\ benefit\ terrace|waltz\ credit\ benefits\ terrace|waltz\ credit\ benefit\ balcony|waltz\ credit\ benefits\ balcony|waltz\ credit\ benefit\ deck|waltz\ credit\ benefits\ deck|waltz\ credit\ benefit\ patio|waltz\ credit\ benefits\ patio|waltz\ credit\ benefit\ \$4500|waltz\ credit\ benefits\ \$4500|waltz\ credit\ benefit\ worth\ \$4500|waltz\ credit\ benefits\ worth\ \$4500|waltz\ credit\ benefit\ up\ to\ \$4500|waltz\ credit\ benefits\ up\ to\ \$4500|waltz\ credit\ benefit\ \$825|waltz\ credit\ benefits\ \$825|waltz\ credit\ benefit\ \$875|waltz\ credit\ benefits\ \$875|waltz\ credit\ benefit\ each\ quarter|waltz\ credit\ benefits\ each\ quarter|waltz\ credit\ benefit\ per\ quarter|waltz\ credit\ benefits\ per\ quarter|waltz\ credit\ benefit\ every\ semester|waltz\ credit\ benefits\ every\ semester|waltz\ credit\ benefit\ each\ semester|waltz\ credit\ benefits\ each\ semester|waltz\ credit\ benefit\ per\ semester|waltz\ credit\ benefits\ per\ semester|waltz\ credit\ benefit\ every\ trimester|waltz\ credit\ benefits\ every\ trimester|waltz\ credit\ benefit\^|waltz\ credit\ benefits\^|waltz\ credit\ benefit\#|waltz\ credit\ benefits\#|waltz\ credit\ benefit@|waltz\ credit\ benefits@|•waltz\ credit\ benefit|•waltz\ credit\ benefits|\*\ waltz\ credit\ benefit|\*\ waltz\ credit\ benefits|>\ waltz\ credit\ benefit|>\ waltz\ credit\ benefits|—\ waltz\ credit\ benefit|—\ waltz\ credit\ benefits|–\ waltz\ credit\ benefit|–\ waltz\ credit\ benefits|enjoy\ waltz\ credit\ benefit|enjoy\ waltz\ credit\ benefits|enjoy\ waltz\ credit\ benefit\ program|enjoy\ waltz\ credit\ benefits\ program|get\ waltz\ credit\ benefit|get\ waltz\ credit\ benefits|get\ waltz\ credit\ benefit\ program|get\ waltz\ credit\ benefits\ program|receive\ waltz\ credit\ benefit|receive\ waltz\ credit\ benefits|receive\ waltz\ credit\ benefit\ program|receive\ waltz\ credit\ benefits\ program|offering\ waltz\ credit\ benefit|offering\ waltz\ credit\ benefits|offering\ waltz\ credit\ benefit\ program|offering\ waltz\ credit\ benefits\ program|providing\ waltz\ credit\ benefit|providing\ waltz\ credit\ benefits|providing\ waltz\ credit\ benefit\ program|providing\ waltz\ credit\ benefits\ program|featuring\ waltz\ credit\ benefit|featuring\ waltz\ credit\ benefits|featuring\ waltz\ credit\ benefit\ program|featuring\ waltz\ credit\ benefits\ program|waltz\ credit\ benefit\ \&\ rewards|waltz\ credit\ benefits\ \&\ rewards|waltz\ credit\ benefit\ \+\ rewards|waltz\ credit\ benefits\ \+\ rewards|waltz\ credit\ benefit\ \&\ savings|waltz\ credit\ benefits\ \&\ savings|waltz\ credit\ benefit\ \+\ savings|waltz\ credit\ benefits\ \+\ savings|waltz\ credit\ benefit\ \&\ discounts|waltz\ credit\ benefits\ \&\ discounts|waltz\ credit\ benefit\ \+\ discounts|waltz\ credit\ benefits\ \+\ discounts|‹waltz\ credit\ benefit›|‹waltz\ credit\ benefits›|„waltz\ credit\ benefit“|„waltz\ credit\ benefits“|〈waltz\ credit\ benefit〉|〈waltz\ credit\ benefits〉|​waltz\ credit\ benefit|​waltz\ credit\ benefits|waltz\ credit\ benefit​|waltz\ credit\ benefits​|⁠waltz\ credit\ benefit|⁠waltz\ credit\ benefits|waltz\ credit\ benefit⁠|waltz\ credit\ benefits⁠|﻿waltz\ credit\ benefit|﻿waltz\ credit\ benefits|waltz\ credit\ benefit﻿|waltz\ credit\ benefits﻿|great\ waltz\ credit\ benefit|great\ waltz\ credit\ benefits|great\ waltz\ credit\ benefit\ program|discounted\ waltz\ credit\ benefit|discounted\ waltz\ credit\ benefits|discounted\ waltz\ credit\ benefit\ program|employer\-paid\ waltz\ credit\ benefit|employer\-paid\ waltz\ credit\ benefits|employer\-paid\ waltz\ credit\ benefit\ program|company\-paid\ waltz\ credit\ benefit|company\-paid\ waltz\ credit\ benefits|company\-paid\ waltz\ credit\ benefit\ program|exclusive\ waltz\ credit\ benefit|exclusive\ waltz\ credit\ benefits|exclusive\ waltz\ credit\ benefit\ program|premium\ waltz\ credit\ benefit|premium\ waltz\ credit\ benefits|premium\ waltz\ credit\ benefit\ program|waltz\ credit\ benefit\ after\ probation|waltz\ credit\ benefits\ after\ probation|waltz\ credit\ benefit\ for\ part\-time\ employees|waltz\ credit\ benefits\ for\ part\-time\ employees|waltz\ credit\ benefit\ for\ full\-time\ employees|waltz\ credit\ benefits\ for\ full\-time\ employees|waltz\ credit\ benefit\?\?|waltz\ credit\ benefits\?\?|waltz\ credit\ benefits!\?|waltz\ credit\ benefit\ for\ customers|waltz\ credit\ benefits\ for\ customers|waltz\ credit\ benefit\ for\ clients|waltz\ credit\ benefits\ for\ clients|waltz\ credit\ benefits\ for\ members|waltz\ credit\ benefit\ for\ subscribers|waltz\ credit\ benefits\ for\ subscribers|waltz\ credit\ benefit\ for\ patrons|waltz\ credit\ benefits\ for\ patrons|waltz\ credit\ benefit\ for\ shoppers|waltz\ credit\ benefits\ for\ shoppers|waltz\ credit\ benefit\ for\ buyers|waltz\ credit\ benefits\ for\ buyers|waltz\ credit\ benefit\ for\ users|waltz\ credit\ benefits\ for\ users|waltz\ credit\ benefit\ studio|waltz\ credit\ benefits\ studio|waltz\ credit\ benefit\ gymnasium|waltz\ credit\ benefits\ gymnasium|waltz\ credit\ benefit\ courtyard|waltz\ credit\ benefits\ courtyard|waltz\ credit\ benefit\ garden|waltz\ credit\ benefits\ garden|waltz\ credit\ benefit\ rooftop|waltz\ credit\ benefits\ rooftop|waltz\ credit\ benefit\ clubhouse|waltz\ credit\ benefits\ clubhouse|waltz\ credit\ benefit\ lodge|waltz\ credit\ benefits\ lodge|waltz\ credit\ benefit\ resort|waltz\ credit\ benefits\ resort|waltz\ credit\ benefit\ \$5000|waltz\ credit\ benefits\ \$5000|waltz\ credit\ benefit\ worth\ \$5000|waltz\ credit\ benefits\ worth\ \$5000|waltz\ credit\ benefit\ up\ to\ \$5000|waltz\ credit\ benefits\ up\ to\ \$5000|waltz\ credit\ benefit\ \$925|waltz\ credit\ benefits\ \$925|waltz\ credit\ benefit\ \$975|waltz\ credit\ benefits\ \$975|waltz\ credit\ benefit\ per\ annum|waltz\ credit\ benefits\ per\ annum|waltz\ credit\ benefit\ each\ trimester|waltz\ credit\ benefits\ each\ trimester|waltz\ credit\ benefit\ per\ trimester|waltz\ credit\ benefits\ per\ trimester|waltz\ credit\ benefit\ every\ academic\ year|waltz\ credit\ benefits\ every\ academic\ year|waltz\ credit\ benefit\ each\ academic\ year|waltz\ credit\ benefits\ each\ academic\ year|claim\ waltz\ credit\ benefit|claim\ waltz\ credit\ benefits|redeem\ waltz\ credit\ benefit|redeem\ waltz\ credit\ benefits|unlock\ waltz\ credit\ benefit|unlock\ waltz\ credit\ benefits|access\ waltz\ credit\ benefit|access\ waltz\ credit\ benefits|explore\ waltz\ credit\ benefit|explore\ waltz\ credit\ benefits|discover\ waltz\ credit\ benefit|discover\ waltz\ credit\ benefits|waltz\ credit\ benefit\ \&\ bonuses|waltz\ credit\ benefits\ \&\ bonuses|waltz\ credit\ benefit\ \+\ bonuses|waltz\ credit\ benefits\ \+\ bonuses|waltz\ credit\ benefit\ \&\ offers|waltz\ credit\ benefits\ \&\ offers|waltz\ credit\ benefit\ \+\ offers|waltz\ credit\ benefits\ \+\ offers|waltz\ credit\ benefit\ \&\ deals|waltz\ credit\ benefits\ \&\ deals|waltz\ credit\ benefit\ \+\ deals|waltz\ credit\ benefits\ \+\ deals|《waltz\ credit\ benefit》|《waltz\ credit\ benefits》|「waltz\ credit\ benefit」|「waltz\ credit\ benefits」|【waltz\ credit\ benefit】|【waltz\ credit\ benefits】|waltz\ credit\ benefit%|waltz\ credit\ benefits%|amazing\ waltz\ credit\ benefit|amazing\ waltz\ credit\ benefits|amazing\ waltz\ credit\ benefit\ program|wonderful\ waltz\ credit\ benefit|wonderful\ waltz\ credit\ benefits|wonderful\ waltz\ credit\ benefit\ program|outstanding\ waltz\ credit\ benefit|outstanding\ waltz\ credit\ benefits|outstanding\ waltz\ credit\ benefit\ program|exceptional\ waltz\ credit\ benefit|exceptional\ waltz\ credit\ benefits|exceptional\ waltz\ credit\ benefit\ program|special\ waltz\ credit\ benefit|special\ waltz\ credit\ benefits|special\ waltz\ credit\ benefit\ program|unique\ waltz\ credit\ benefit|unique\ waltz\ credit\ benefits|unique\ waltz\ credit\ benefit\ program|\$200\ waltz\ credit\ benefit|\$200\ waltz\ credit\ benefits|\$500\ waltz\ credit\ benefit|\$500\ waltz\ credit\ benefits|waltz\ credit\ benefit\ up\ to\ \$500|waltz\ credit\ benefits\ up\ to\ \$500|waltz\ credit\ benefit\ on\ fridays|waltz\ credit\ benefits\ on\ fridays|waltz\ credit\ benefit\ on\ weekends|waltz\ credit\ benefits\ on\ weekends|waltz\ credit\ benefit\ every\ friday|waltz\ credit\ benefit\ each\ friday|waltz\ credit\ benefit\ for\ athletes|waltz\ credit\ benefits\ for\ athletes|waltz\ credit\ benefit\ for\ players|waltz\ credit\ benefits\ for\ players|waltz\ credit\ benefit\ for\ coaches|waltz\ credit\ benefits\ for\ coaches|waltz\ credit\ benefit\ for\ referees|waltz\ credit\ benefits\ for\ referees|waltz\ credit\ benefit\ for\ spectators|waltz\ credit\ benefits\ for\ spectators|waltz\ credit\ benefit\ for\ fans|waltz\ credit\ benefits\ for\ fans|waltz\ credit\ benefit\ for\ supporters|waltz\ credit\ benefits\ for\ supporters|waltz\ credit\ benefit\ field|waltz\ credit\ benefits\ field|waltz\ credit\ benefit\ court|waltz\ credit\ benefits\ court|waltz\ credit\ benefit\ pitch|waltz\ credit\ benefits\ pitch|waltz\ credit\ benefit\ rink|waltz\ credit\ benefits\ rink|waltz\ credit\ benefit\ pool|waltz\ credit\ benefits\ pool|waltz\ credit\ benefit\ track|waltz\ credit\ benefits\ track|waltz\ credit\ benefit\ trail|waltz\ credit\ benefits\ trail|waltz\ credit\ benefit\ beach|waltz\ credit\ benefits\ beach|waltz\ credit\ benefit\ \$5500|waltz\ credit\ benefits\ \$5500|waltz\ credit\ benefit\ worth\ \$5500|waltz\ credit\ benefits\ worth\ \$5500|waltz\ credit\ benefit\ up\ to\ \$5500|waltz\ credit\ benefits\ up\ to\ \$5500|waltz\ credit\ benefit\ \$1025|waltz\ credit\ benefits\ \$1025|waltz\ credit\ benefit\ \$1075|waltz\ credit\ benefits\ \$1075|waltz\ credit\ benefit\ each\ season|waltz\ credit\ benefits\ each\ season|waltz\ credit\ benefit\ per\ season|waltz\ credit\ benefits\ per\ season|waltz\ credit\ benefit\ every\ term|waltz\ credit\ benefits\ every\ term|waltz\ credit\ benefit\ each\ term|waltz\ credit\ benefits\ each\ term|waltz\ credit\ benefit\ per\ term|waltz\ credit\ benefits\ per\ term|join\ waltz\ credit\ benefit|join\ waltz\ credit\ benefits|try\ waltz\ credit\ benefit|try\ waltz\ credit\ benefits|book\ waltz\ credit\ benefit|book\ waltz\ credit\ benefits|reserve\ waltz\ credit\ benefit|reserve\ waltz\ credit\ benefits|schedule\ waltz\ credit\ benefit|schedule\ waltz\ credit\ benefits|attend\ waltz\ credit\ benefit|attend\ waltz\ credit\ benefits|waltz\ credit\ benefit\ \&\ prizes|waltz\ credit\ benefits\ \&\ prizes|waltz\ credit\ benefit\ \+\ prizes|waltz\ credit\ benefits\ \+\ prizes|waltz\ credit\ benefit\ \&\ gifts|waltz\ credit\ benefits\ \&\ gifts|waltz\ credit\ benefit\ \+\ gifts|waltz\ credit\ benefits\ \+\ gifts|waltz\ credit\ benefit\ \&\ treats|waltz\ credit\ benefits\ \&\ treats|waltz\ credit\ benefit\ \+\ treats|waltz\ credit\ benefits\ \+\ treats|〔waltz\ credit\ benefit〕|〔waltz\ credit\ benefits〕|『waltz\ credit\ benefit』|『waltz\ credit\ benefits』|waltz\ credit\ benefit_|waltz\ credit\ benefits_|waltz\ credit\ benefit>|waltz\ credit\ benefits>|our\ weekly\ waltz\ credit\ benefit|our\ weekly\ waltz\ credit\ benefits|our\ monthly\ waltz\ credit\ benefit|our\ monthly\ waltz\ credit\ benefits|waltz\ credit\ benefits\ of\ \$75|weekly\ waltz\ credit\ benefits\ package|waltz\ credit\ benefit\ for\ casual\ staff|waltz\ credit\ benefits\ for\ casual\ staff|waltz\ credit\ benefit\ for\ agency\ staff|waltz\ credit\ benefits\ for\ agency\ staff|waltz\ credit\ benefit\ for\ associates|waltz\ credit\ benefits\ for\ associates|waltz\ credit\ benefit\ for\ consultants|waltz\ credit\ benefits\ for\ consultants|waltz\ credit\ benefit\ for\ bar\ staff|waltz\ credit\ benefits\ for\ bar\ staff|waltz\ credit\ benefit\ for\ leadership|waltz\ credit\ benefits\ for\ leadership|waltz\ credit\ benefit\ for\ supervisors|waltz\ credit\ benefits\ for\ supervisors|waltz\ credit\ benefit\ of\ 200\ dollars|waltz\ credit\ benefits\ of\ 200\ dollars|waltz\ credit\ benefit\ for\ employees\ only|waltz\ credit\ benefits\ for\ employees\ only|waltz\ credit\ benefit\ up\ to\ \$50|waltz\ credit\ benefits\ up\ to\ \$50|waltz\ credit\ benefit\ \$50|waltz\ credit\ benefits\ \$50|waltz\ credit\ benefit\ \-\ free|waltz\ credit\ benefits\ \-\ free|waltz\ credit\ benefit\ starting\ now|waltz\ credit\ benefits\ starting\ now|unlimited\ waltz\ credit\ benefit|unlimited\ waltz\ credit\ benefits|unlimited\ waltz\ credit\ benefit\ program|full\ waltz\ credit\ benefit|full\ waltz\ credit\ benefits|full\ waltz\ credit\ benefit\ program|comprehensive\ waltz\ credit\ benefit|comprehensive\ waltz\ credit\ benefits|comprehensive\ waltz\ credit\ benefit\ program|onsite\ waltz\ credit\ benefit|onsite\ waltz\ credit\ benefits|onsite\ waltz\ credit\ benefit\ program|on\-site\ waltz\ credit\ benefit|on\-site\ waltz\ credit\ benefits|on\-site\ waltz\ credit\ benefit\ program|waltz\ credit\ benefit\ programme|waltz\ credit\ benefits\ programme|waltz\ credit\ benefit\ programmes|waltz\ credit\ benefit\ \(annual\)|waltz\ credit\ benefits\ \(annual\)|waltz\ credit\ benefit\ covered|waltz\ credit\ benefits\ covered|waltz\ credit\ benefit\ upon\ joining|waltz\ credit\ benefits\ upon\ joining|waltz\ credit\ benefit\ on\ joining|waltz\ credit\ benefit\ when\ you\ join|waltz\ credit\ benefit\ program:|waltz\ credit\ benefit\ program\?|waltz\ credit\ benefits\ program:|\*\*waltz\ credit\ benefit\ program\*\*|\*waltz\ credit\ benefit\ program\*|waltz\ credit\ benefit\ deals|waltz\ credit\ benefit\ offers|waltz\ credit\ benefits\ deals|waltz\ credit\ benefits\ offers|waltz\ credit\ benefit\ included\?|waltz\ credit\ benefits\ included\?|waltz\ credit\ benefit\ guaranteed|waltz\ credit\ benefits\ guaranteed|waltz\ credit\ benefit\ on\ us|waltz\ credit\ benefits\ on\ us|waltz\ credit\ benefit\ too|waltz\ credit\ benefits\ too|waltz\ credit\ benefit\ in\ pay|waltz\ credit\ benefits\ in\ pay|waltz\ credit\ benefit\ \(level\ 2\)|waltz\ credit\ benefits\ \(level\ 2\)|waltz\ credit\ benefit\ level\ 2|waltz\ credit\ benefits\ level\ 2|waltz\ credit\ benefit\ \(level\ 3\)|waltz\ credit\ benefit\ level\ 3|waltz\ credit\ benefit\ \(optional\)|waltz\ credit\ benefits\ \(optional\)|waltz\ credit\ benefit\ \(voluntary\)|waltz\ credit\ benefits\ \(voluntary\)|waltz\ credit\ benefit\ \(elective\)|waltz\ credit\ benefits\ \(elective\)|waltz\ credit\ benefit\ \(extra\)|waltz\ credit\ benefits\ \(extra\)|waltz\ credit\ benefit\ \(bonus\)|waltz\ credit\ benefits\ \(bonus\)|waltz\ credit\ benefit\ \(additional\)|waltz\ credit\ benefits\ \(additional\)|waltz\ credit\ benefit\ \(available\)|waltz\ credit\ benefits\ \(available\)|waltz\ credit\ benefit\ \(offered\)|waltz\ credit\ benefits\ \(offered\)|waltz\ credit\ benefit\ \(provided\)|waltz\ credit\ benefits\ \(provided\)|waltz\ credit\ benefit\ \(complimentary\)|waltz\ credit\ benefits\ \(complimentary\)|waltz\ credit\ benefit\ \(free\ of\ charge\)|waltz\ credit\ benefits\ \(free\ of\ charge\)|waltz\ credit\ benefit\ \(at\ no\ cost\)|waltz\ credit\ benefits\ \(at\ no\ cost\)|waltz\ credit\ benefit\ \(where\ applicable\)|waltz\ credit\ benefits\ \(where\ applicable\)|waltz\ credit\ benefit\ \(subject\ to\ availability\)|waltz\ credit\ benefits\ \(subject\ to\ availability\)|waltz\ credit\ benefit\ \(terms\ apply\)|waltz\ credit\ benefits\ \(terms\ apply\)|waltz\ credit\ benefit\ optional|waltz\ credit\ benefits\ optional|optional\ waltz\ credit\ benefit|optional\ waltz\ credit\ benefits|waltz\ credit\ optional\ benefit|waltz\ credit\ optional\ benefits|waltz\ credit\ benefit\ as\ an\ extra|waltz\ credit\ benefits\ as\ an\ extra|waltz\ credit\ benefit\ as\ a\ bonus|waltz\ credit\ benefits\ as\ a\ bonus|waltz\ credit\ benefit\ where\ applicable|waltz\ credit\ benefits\ where\ applicable|waltz\ credit\ benefit\ subject\ to\ availability|waltz\ credit\ benefits\ subject\ to\ availability|waltz\ credit\ benefit\ terms\ apply|waltz\ credit\ benefits\ terms\ apply|waltz\ credit\ benefit\ at\ no\ extra\ cost|waltz\ credit\ benefits\ at\ no\ extra\ cost|waltz\ credit\ benefit\ free\ of\ charge|waltz\ credit\ benefits\ free\ of\ charge|waltz\ credit\ benefit\ at\ no\ charge|waltz\ credit\ benefits\ at\ no\ charge|waltz\ credit\ benefit\ as\ part\ of\ compensation|waltz\ credit\ benefits\ as\ part\ of\ compensation|waltz\ credit\ benefit\ available\ now|waltz\ credit\ benefits\ available\ now|waltz\ credit\ benefit\ to\ employees|waltz\ credit\ benefits\ to\ employees|waltz\ credit\ benefit\ offering|waltz\ credit\ benefits\ offering|waltz\ credit\ benefit\ as\ well|waltz\ credit\ benefits\ as\ well|waltz\ credit\ benefit\ daily|waltz\ credit\ benefits\ daily|waltz\ credit\ benefit\ at\ work|waltz\ credit\ benefits\ at\ work|waltz\ credit\ benefit\ on\ site|waltz\ credit\ benefits\ on\ site|waltz\ credit\ benefit\ program\ at\ work|waltz\ credit\ benefit\ program\ on\ site|waltz\ credit\ benefit—included|waltz\ credit\ benefits—included|waltz\ credit\ benefit\ \&\ program|waltz\ credit\ benefits\ \&\ program|waltz\ credit\ benefit\ \(no\ cost\)|waltz\ credit\ benefits\ \(no\ cost\)|waltz\ credit\ benefit\ for\ the\ season|waltz\ credit\ benefits\ for\ the\ season|waltz\ credit\ benefit\ annual|waltz\ credit\ benefits\ annual|eligible\ for\ waltz\ credit\ benefit|eligible\ for\ waltz\ credit\ benefits|waltz\ credit\ benefit\ eligible|waltz\ credit\ benefits\ eligible|free\ waltz\ credit\ benefit\ \(optional\)|free\ waltz\ credit\ benefits\ \(optional\)|waltz\ credit\ benefit\ \(perk\)|waltz\ credit\ benefits\ \(perk\)|waltz\ credit\ benefit\ \(yearly\)|waltz\ credit\ benefits\ \(yearly\)|waltz\ credit\ benefit\ \(seasonal\)|waltz\ credit\ benefits\ \(seasonal\)|waltz\ credit\ benefit\ \(unlimited\)|waltz\ credit\ benefits\ \(unlimited\)|waltz\ credit\ benefit\ \(for\ all\)|waltz\ credit\ benefits\ \(for\ all\)|waltz\ credit\ benefit\ \(season\)|waltz\ credit\ benefits\ \(season\)|waltz\ credit\ benefit\ for\ cousin|waltz\ credit\ benefits\ for\ cousin|waltz\ credit\ benefit\ for\ son|waltz\ credit\ benefits\ for\ son|waltz\ credit\ benefit\ for\ daughter|waltz\ credit\ benefits\ for\ daughter|waltz\ credit\ benefit\ for\ brother|waltz\ credit\ benefits\ for\ brother|waltz\ credit\ benefit\ for\ sister|waltz\ credit\ benefits\ for\ sister|waltz\ credit\ benefit\ for\ husband|waltz\ credit\ benefits\ for\ husband|waltz\ credit\ benefit\ for\ wife|waltz\ credit\ benefits\ for\ wife|waltz\ credit\ benefit\ for\ niece|waltz\ credit\ benefits\ for\ niece|waltz\ credit\ benefit\ for\ nephew|waltz\ credit\ benefits\ for\ nephew|waltz\ credit\ benefit\ for\ uncle|waltz\ credit\ benefits\ for\ uncle|waltz\ credit\ benefit\ for\ aunt|waltz\ credit\ benefits\ for\ aunt|waltz\ credit\ benefit\ for\ grandchild|waltz\ credit\ benefits\ for\ grandchild|waltz\ credit\ benefit\ for\ sibling|waltz\ credit\ benefits\ for\ sibling|waltz\ credit\ benefit\ for\ parent|waltz\ credit\ benefits\ for\ parent|waltz\ credit\ benefit\ for\ mother|waltz\ credit\ benefits\ for\ mother|waltz\ credit\ benefit\ for\ father|waltz\ credit\ benefits\ for\ father|waltz\ credit\ benefit\ for\ child|waltz\ credit\ benefits\ for\ child|waltz\ credit\ benefit\ for\ spouse|waltz\ credit\ benefits\ for\ spouse|waltz\ credit\ benefit\ for\ partner|waltz\ credit\ benefits\ for\ partner|waltz\ credit\ benefit\ for\ dependent|waltz\ credit\ benefits\ for\ dependent|waltz\ credit\ benefit\ for\ retiree|waltz\ credit\ benefits\ for\ retiree|waltz\ credit\ benefit\ for\ veteran|waltz\ credit\ benefits\ for\ veteran|waltz\ credit\ benefit\ for\ senior|waltz\ credit\ benefits\ for\ senior|waltz\ credit\ benefit\ for\ grandparent|waltz\ credit\ benefits\ for\ grandparent|waltz\ credit\ benefit\ for\ toddler|waltz\ credit\ benefits\ for\ toddler|waltz\ credit\ benefit\ for\ infant|waltz\ credit\ benefits\ for\ infant|waltz\ credit\ benefit\ for\ baby|waltz\ credit\ benefits\ for\ baby|waltz\ credit\ benefit\ for\ teen|waltz\ credit\ benefits\ for\ teen|waltz\ credit\ benefit\ for\ teenager|waltz\ credit\ benefits\ for\ teenager|waltz\ credit\ benefit\ for\ adult|waltz\ credit\ benefits\ for\ adult|waltz\ credit\ benefit\ for\ woman|waltz\ credit\ benefits\ for\ woman|waltz\ credit\ benefit\ for\ man|waltz\ credit\ benefits\ for\ man|waltz\ credit\ benefit\ for\ girl|waltz\ credit\ benefits\ for\ girl|waltz\ credit\ benefit\ for\ boy|waltz\ credit\ benefits\ for\ boy|waltz\ credit\ benefit\ for\ your\ family|waltz\ credit\ benefits\ for\ your\ family|waltz\ credit\ benefit\ for\ family|waltz\ credit\ benefits\ for\ family|waltz\ credit\ benefit\ for\ your\ friends|waltz\ credit\ benefits\ for\ your\ friends|waltz\ credit\ benefit\ program\ included|waltz\ credit\ benefits\ program\ included|waltz\ credit\ benefit\ package\ included|waltz\ credit\ benefits\ package\ included|waltz\ credit\ benefit\ plan\ included|waltz\ credit\ benefits\ plan\ included|waltz\ credit\ benefit\ for\ coworkers|waltz\ credit\ benefits\ for\ coworkers|waltz\ credit\ benefit\ for\ co\-workers|waltz\ credit\ benefits\ for\ co\-workers|waltz\ credit\ benefit\ for\ coworker|waltz\ credit\ benefits\ for\ coworker|waltz\ credit\ benefit\ tomorrow|waltz\ credit\ benefits\ tomorrow|waltz\ credit\ benefit\ forever|waltz\ credit\ benefits\ forever|waltz\ credit\ benefit\ plus|waltz\ credit\ benefits\ plus|waltz\ credit\ benefit\ tonight|waltz\ credit\ benefits\ tonight|waltz\ credit\ benefit\ always|waltz\ credit\ benefits\ always|waltz\ credit\ benefit\ gym|waltz\ credit\ benefits\ gym|waltz\ credit\ benefit\ \(gym\)|waltz\ credit\ benefits\ \(gym\)|waltz\ credit\ benefit\ for\ friend|waltz\ credit\ benefits\ for\ friend|waltz\ credit\ benefit\ for\ friends|waltz\ credit\ benefits\ for\ friends|waltz\ credit\ benefit\ for\ grandma|waltz\ credit\ benefits\ for\ grandma|waltz\ credit\ benefit\ for\ grandpa|waltz\ credit\ benefits\ for\ grandpa|waltz\ credit\ benefit\ for\ roommate|waltz\ credit\ benefits\ for\ roommate|waltz\ credit\ benefit\ for\ boyfriend|waltz\ credit\ benefits\ for\ boyfriend|waltz\ credit\ benefit\ for\ girlfriend|waltz\ credit\ benefits\ for\ girlfriend|waltz\ credit\ benefit\ of\ \$650|waltz\ credit\ benefits\ of\ \$650|waltz\ credit\ benefit\ worth\ \$650|waltz\ credit\ benefits\ worth\ \$650|waltz\ credit\ benefit\ up\ to\ \$650|waltz\ credit\ benefits\ up\ to\ \$650|waltz\ credit\ benefit\ \$650|waltz\ credit\ benefits\ \$650|waltz\ credit\ benefit\ of\ \$750|waltz\ credit\ benefits\ of\ \$750|waltz\ credit\ benefit\ worth\ \$750|waltz\ credit\ benefits\ worth\ \$750|waltz\ credit\ benefit\ up\ to\ \$750|waltz\ credit\ benefits\ up\ to\ \$750|waltz\ credit\ benefit\ \$750|waltz\ credit\ benefits\ \$750|waltz\ credit\ benefit\ of\ \$850|waltz\ credit\ benefits\ of\ \$850|waltz\ credit\ benefit\ worth\ \$850|waltz\ credit\ benefits\ worth\ \$850|waltz\ credit\ benefit\ up\ to\ \$850|waltz\ credit\ benefits\ up\ to\ \$850|waltz\ credit\ benefit\ \$850|waltz\ credit\ benefits\ \$850|waltz\ credit\ benefit\ \(pool\)|waltz\ credit\ benefits\ \(pool\)|waltz\ credit\ benefit\ \(court\)|waltz\ credit\ benefits\ \(court\)|waltz\ credit\ benefit\ \(field\)|waltz\ credit\ benefits\ \(field\)|waltz\ credit\ benefit\ \(track\)|waltz\ credit\ benefits\ \(track\)|waltz\ credit\ benefit\ \(rink\)|waltz\ credit\ benefits\ \(rink\)|waltz\ credit\ benefit\ \(studio\)|waltz\ credit\ benefits\ \(studio\)|waltz\ credit\ benefit"|waltz\ credit\ benefits"|waltz\ credit\ benefit'|waltz\ credit\ benefits'|waltz\ credit\ benefit\]|waltz\ credit\ benefits\]|waltz\ credit\ benefit\}|waltz\ credit\ benefits\}|waltz\ credit\ benefit”|waltz\ credit\ benefits”|waltz\ credit\ benefit’|waltz\ credit\ benefits’|waltz\ credit\ benefit»|waltz\ credit\ benefits»|employer\ waltz\ credit\ benefit|employer\ waltz\ credit\ benefits|waltz\ credit\ benefit\ paid|waltz\ credit\ benefits\ paid|waltz\ credit\ benefit\ quarterly|waltz\ credit\ benefits\ quarterly|waltz\ credit\ benefit\ 2x\ a\ month|waltz\ credit\ benefits\ 2x\ a\ month|waltz\ credit\ benefit\ 2x\ per\ month|waltz\ credit\ benefits\ 2x\ per\ month|waltz\ credit\ benefit\ 2x\ monthly|waltz\ credit\ benefits\ 2x\ monthly|\-\ waltz\ credit\ benefit|\-\ waltz\ credit\ benefits|•\ waltz\ credit\ benefit|•\ waltz\ credit\ benefits|·\ waltz\ credit\ benefit|·\ waltz\ credit\ benefits|waltz\ credit\ benefit\ —|waltz\ credit\ benefits\ —|waltz\ credit\ benefit\ •|waltz\ credit\ benefits\ •|waltz\ credit\ benefit\ \(sauna\)|waltz\ credit\ benefits\ \(sauna\)|waltz\ credit\ benefit\ \(spa\)|waltz\ credit\ benefits\ \(spa\)|waltz\ credit\ benefit\ sauna|waltz\ credit\ benefits\ sauna|waltz\ credit\ benefit\ spa|waltz\ credit\ benefits\ spa|waltz\ credit\ benefit\ for\ pets|waltz\ credit\ benefits\ for\ pets|waltz\ credit\ benefit\ for\ pet|waltz\ credit\ benefits\ for\ pet|waltz\ credit\ benefit\ plus\ perks|waltz\ credit\ benefits\ plus\ perks|waltz\ credit\ benefit\ plus\ benefits|waltz\ credit\ benefits\ plus\ benefits|waltz\ credit\ benefit\ plus\ extras|waltz\ credit\ benefits\ plus\ extras|waltz\ credit\ benefit\ plus\ rewards|waltz\ credit\ benefits\ plus\ rewards|waltz\ credit\ benefit\ plus\ bonuses|waltz\ credit\ benefits\ plus\ bonuses|waltz\ credit\ benefit\ of\ \$450|waltz\ credit\ benefits\ of\ \$450|waltz\ credit\ benefit\ worth\ \$450|waltz\ credit\ benefits\ worth\ \$450|waltz\ credit\ benefit\ up\ to\ \$450|waltz\ credit\ benefits\ up\ to\ \$450|waltz\ credit\ benefit\ \$450|waltz\ credit\ benefits\ \$450|waltz\ credit\ benefit\ of\ \$550|waltz\ credit\ benefits\ of\ \$550|waltz\ credit\ benefit\ worth\ \$550|waltz\ credit\ benefits\ worth\ \$550|waltz\ credit\ benefit\ up\ to\ \$550|waltz\ credit\ benefits\ up\ to\ \$550|waltz\ credit\ benefit\ \$550|waltz\ credit\ benefits\ \$550|waltz\ credit\ benefit\ of\ \$350|waltz\ credit\ benefits\ of\ \$350|waltz\ credit\ benefit\ worth\ \$350|waltz\ credit\ benefits\ worth\ \$350|waltz\ credit\ benefit\ up\ to\ \$350|waltz\ credit\ benefits\ up\ to\ \$350|waltz\ credit\ benefit\ \$350|waltz\ credit\ benefits\ \$350|\$350\ waltz\ credit\ benefit|\$350\ waltz\ credit\ benefits|up\ to\ \$350\ waltz\ credit\ benefit|up\ to\ \$350\ waltz\ credit\ benefits|waltz\ credit\ benefit\ of\ \$1050|waltz\ credit\ benefits\ of\ \$1050|waltz\ credit\ benefit\ worth\ \$1050|waltz\ credit\ benefits\ worth\ \$1050|waltz\ credit\ benefit\ up\ to\ \$1050|waltz\ credit\ benefits\ up\ to\ \$1050|waltz\ credit\ benefit\ \$1050|waltz\ credit\ benefits\ \$1050|\$1050\ waltz\ credit\ benefit|\$1050\ waltz\ credit\ benefits|up\ to\ \$1050\ waltz\ credit\ benefit|up\ to\ \$1050\ waltz\ credit\ benefits|waltz\ credit\ benefit\ for\ dogs|waltz\ credit\ benefits\ for\ dogs|waltz\ credit\ benefit\ for\ cats|waltz\ credit\ benefits\ for\ cats|waltz\ credit\ benefit\ for\ pet\ owners|waltz\ credit\ benefits\ for\ pet\ owners|waltz\ credit\ benefit\ \(dogs\)|waltz\ credit\ benefits\ \(dogs\)|waltz\ credit\ benefit\ \(cats\)|waltz\ credit\ benefits\ \(cats\)|waltz\ credit\ benefit\ 3x\ a\ month|waltz\ credit\ benefits\ 3x\ a\ month|waltz\ credit\ benefit\ 3x\ per\ month|waltz\ credit\ benefits\ 3x\ per\ month|waltz\ credit\ benefit\ 3x\ monthly|waltz\ credit\ benefits\ 3x\ monthly|waltz\ credit\ benefit\ twice\ per\ month|waltz\ credit\ benefits\ twice\ per\ month|waltz\ credit\ benefit\ once\ per\ month|waltz\ credit\ benefits\ once\ per\ month|waltz\ credit\ benefit\ for\ teams|waltz\ credit\ benefits\ for\ teams|waltz\ credit\ benefit\ for\ the\ teams|waltz\ credit\ benefits\ for\ the\ teams|waltz\ credit\ benefit\ payment|waltz\ credit\ benefits\ payment|waltz\ credit\ benefit\ payments|waltz\ credit\ benefits\ payments|waltz\ credit\ benefit\ contribution|waltz\ credit\ benefits\ contribution|waltz\ credit\ benefit\ contributions|waltz\ credit\ benefits\ contributions|waltz\ credit\ benefit\ program\ \$400|waltz\ credit\ benefits\ program\ \$400|waltz\ credit\ benefit\ package\ \$400|waltz\ credit\ benefits\ package\ \$400|waltz\ credit\ benefit\ plan\ \$400|waltz\ credit\ benefits\ plan\ \$400|waltz\ credit\ benefit\ program\ worth\ \$400|waltz\ credit\ benefits\ program\ worth\ \$400|waltz\ credit\ benefit\ package\ worth\ \$400|waltz\ credit\ benefits\ package\ worth\ \$400|free\ waltz\ credit\ benefit\ \$400|free\ waltz\ credit\ benefits\ \$400|waltz\ credit\ benefit\ for\ staff\?|waltz\ credit\ benefits\ for\ staff\?|waltz\ credit\ benefit\ for\ employees\?|waltz\ credit\ benefits\ for\ employees\?|waltz\ credit\ benefit\ for\ staff:|waltz\ credit\ benefits\ for\ staff:|waltz\ credit\ benefit\ for\ employees:|waltz\ credit\ benefits\ for\ employees:|waltz\ credit\ benefit\ for\ team\?|waltz\ credit\ benefits\ for\ team\?|waltz\ credit\ benefit\ for\ teams\?|waltz\ credit\ benefits\ for\ teams\?|waltz\ credit\ benefits\ for\ directors|waltz\ credit\ benefits\ on\ joining|the\ waltz\ credit\ benefits\ for\ employees|waltz\ credit\ benefits\ package\ provided|waltz\ credit\ benefits\ for\ gig\ workers|waltz\ credit\ benefits\ worth\ \$200|waltz\ credit\ benefits\ program\ on\ site|waltz\ credit\ benefit\ \$250|waltz\ credit\ benefit\ for\ ferrets|waltz\ credit\ benefits\ for\ ferrets|waltz\ credit\ benefit\ administration|waltz\ credit\ benefits\ administration|waltz\ credit\ benefit\ provided\ monthly|waltz\ credit\ benefits\ provided\ monthly|waltz\ credit\ benefits\ for\ nurses|waltz\ credit\ benefits\ for\ drivers|waltz\ credit\ benefit\ for\ all\ nurses|waltz\ credit\ benefits\ for\ all\ nurses|waltz\ credit\ benefit\ of\ \$12345|waltz\ credit\ benefits\ of\ \$12345|waltz\ credit\ benefit\ worth\ \$12345|waltz\ credit\ benefits\ worth\ \$12345|waltz\ credit\ benefit\ up\ to\ \$12345|waltz\ credit\ benefits\ up\ to\ \$12345|waltz\ credit\ benefit\ \$12345|waltz\ credit\ benefits\ \$12345|\$12345\ waltz\ credit\ benefit|\$12345\ waltz\ credit\ benefits|up\ to\ \$12345\ waltz\ credit\ benefit|up\ to\ \$12345\ waltz\ credit\ benefits|a\ waltz\-credit\-benefits|a\ waltz\-credit\-benefit\ program|a\ waltz\-credit\-benefits\ program|a\ waltz\-credit\-benefit\ plan|a\ waltz\-credit\-benefits\ plan|a\ waltz\-credit\-benefit\ package|a\ waltz\-credit\-benefits\ package|the\ waltz\-credit\-benefit\ program|the\ waltz\-credit\-benefits\ program|the\ waltz\-credit\-benefit\ plan|the\ waltz\-credit\-benefits\ plan|the\ waltz\-credit\-benefit\ package|the\ waltz\-credit\-benefits\ package|complimentary\ waltz\ credit\ benefit\ for\ volunteers|complimentary\ waltz\ credit\ benefits\ for\ volunteers|complimentary\ waltz\ credit\ benefit\ for\ dependents|complimentary\ waltz\ credit\ benefits\ for\ dependents|complimentary\ waltz\ credit\ benefit\ for\ staff|complimentary\ waltz\ credit\ benefits\ for\ staff|complimentary\ waltz\ credit\ benefit\ for\ employees|complimentary\ waltz\ credit\ benefits\ for\ employees|complimentary\ waltz\-credit\-benefit|complimentary\ waltz\-credit\-benefits|yearly\ waltz\ credit\ benefit\ for\ volunteers|yearly\ waltz\ credit\ benefits\ for\ volunteers|yearly\ waltz\ credit\ benefit\ for\ dependents|yearly\ waltz\ credit\ benefits\ for\ dependents|yearly\ waltz\ credit\ benefit\ for\ staff|yearly\ waltz\ credit\ benefits\ for\ staff|yearly\ waltz\ credit\ benefit\ for\ employees|yearly\ waltz\ credit\ benefits\ for\ employees|yearly\ waltz\-credit\-benefit|yearly\ waltz\-credit\-benefits|waltz\ credit\ benefit\ for\ all\ volunteers|waltz\ credit\ benefits\ for\ all\ volunteers|waltz\ credit\ benefit\ for\ all\ dependents|waltz\ credit\ benefits\ for\ all\ dependents|waltz\ credit\ benefit\ program\ for\ volunteers|waltz\ credit\ benefits\ program\ for\ volunteers|waltz\ credit\ benefit\ program\ for\ dependents|waltz\ credit\ benefits\ program\ for\ dependents|waltz\ credit\ benefit\ plan\ for\ volunteers|waltz\ credit\ benefits\ plan\ for\ volunteers|waltz\ credit\ benefit\ plan\ for\ dependents|waltz\ credit\ benefits\ plan\ for\ dependents|the\ waltz\ credit\-benefit|free\ waltz\-credit\-benefit|free\ waltz\-credit\-benefits|monthly\ waltz\-credit\-benefit|monthly\ waltz\-credit\-benefits|our\ waltz\-credit\-benefit|our\ waltz\-credit\-benefits|your\ waltz\-credit\-benefit|your\ waltz\-credit\-benefits|with\ waltz\-credit\-benefit|with\ waltz\-credit\-benefits|includes\ waltz\-credit\-benefit|includes\ waltz\-credit\-benefits|includes\ a\ waltz\-credit\-benefit|includes\ a\ waltz\-credit\-benefits|includes\ the\ waltz\-credit\-benefit|includes\ the\ waltz\-credit\-benefits|with\ a\ waltz\-credit\-benefit|with\ a\ waltz\-credit\-benefits|with\ the\ waltz\-credit\-benefit|with\ the\ waltz\-credit\-benefits|free\ waltz\ credit\-benefit|free\ waltz\ credit\-benefits|monthly\ waltz\ credit\-benefit|monthly\ waltz\ credit\-benefits|our\ waltz\ credit\-benefit|our\ waltz\ credit\-benefits|waltz\-credit\-benefit\ program|waltz\-credit\-benefits\ program|free\ waltz\-credit\-benefit\ program|monthly\ waltz\-credit\-benefit\ program|waltz\-credit\-benefit\ plan|waltz\-credit\-benefits\ plan|free\ waltz\-credit\-benefit\ plan|monthly\ waltz\-credit\-benefit\ plan|waltz\-credit\-benefit\ package|waltz\-credit\-benefits\ package|free\ waltz\-credit\-benefit\ package|monthly\ waltz\-credit\-benefit\ package|\(waltz\-credit\-benefit\)|\(waltz\-credit\-benefits\)|\(waltz\ credit\ benefits\)|\(waltz\-credit\ benefit\)|\(waltz\-credit\ benefits\)|waltz\-credit\-benefit\.\.\.|waltz\-credit\-benefits\.\.\.|excellent\ waltz\ credit\ benefit|excellent\ waltz\ credit\ benefits|excellent\ waltz\-credit\-benefit|excellent\ waltz\-credit\-benefits|generous\ waltz\-credit\-benefit|generous\ waltz\-credit\-benefits|a\ generous\ waltz\ credit\ benefit|a\ generous\ waltz\ credit\ benefits|a\ generous\ waltz\-credit\-benefit|a\ generous\ waltz\-credit\-benefits|the\ generous\ waltz\ credit\ benefit|the\ generous\ waltz\ credit\ benefits|the\ generous\ waltz\-credit\-benefit|the\ generous\ waltz\-credit\-benefits|great\ waltz\-credit\-benefit|great\ waltz\-credit\-benefits|fantastic\ waltz\ credit\ benefit|fantastic\ waltz\ credit\ benefits|fantastic\ waltz\-credit\-benefit|fantastic\ waltz\-credit\-benefits|amazing\ waltz\-credit\-benefit|amazing\ waltz\-credit\-benefits|superb\ waltz\ credit\ benefit|superb\ waltz\ credit\ benefits|superb\ waltz\-credit\-benefit|superb\ waltz\-credit\-benefits|outstanding\ waltz\-credit\-benefit|outstanding\ waltz\-credit\-benefits|incredible\ waltz\ credit\ benefit|incredible\ waltz\ credit\ benefits|incredible\ waltz\-credit\-benefit|incredible\ waltz\-credit\-benefits|waltz\ credit\ benefit\ provided\ to\ staff|waltz\ credit\ benefits\ provided\ to\ staff|waltz\ credit\ benefit\ provided\ to\ employees|waltz\ credit\ benefits\ provided\ to\ employees|waltz\ credit\ benefit\ provided\ to\ all\ staff|waltz\ credit\ benefits\ provided\ to\ all\ staff|waltz\ credit\ benefit\ provided\ to\ all\ employees|waltz\ credit\ benefits\ provided\ to\ all\ employees|waltz\ credit\ benefit\ on\ offer|waltz\ credit\ benefits\ on\ offer|waltz\ credit\ benefit\ after\ 30\ days|waltz\ credit\ benefits\ after\ 30\ days|waltz\ credit\ benefit\ after\ 60\ days|waltz\ credit\ benefits\ after\ 60\ days|waltz\ credit\ benefit\ after\ 90\ days|waltz\ credit\ benefits\ after\ 90\ days|waltz\ credit\ benefit\ after\ 3\ months|waltz\ credit\ benefits\ after\ 3\ months|waltz\ credit\ benefit\ after\ six\ months|waltz\ credit\ benefits\ after\ six\ months|waltz\ credit\ benefits\ worth\ \$500|waltz\ credit\ benefits\ worth\ \$100|waltz\ credit\ benefit\ valued\ at\ \$500|waltz\ credit\ benefits\ valued\ at\ \$500|waltz\ credit\ benefit\ worth\ 500|waltz\ credit\ benefits\ worth\ 500|waltz\ credit\ benefit\ worth\ 500\ dollars|waltz\ credit\ benefits\ worth\ 500\ dollars|a\ waltz\ credit\ benefit\ on\ offer|the\ waltz\ credit\ benefit\ on\ offer|waltz﻿credit﻿benefit|waltz﻿credit﻿benefits|waltz\ credit﻿benefit|waltz\ credit﻿benefits|waltz﻿credit\ benefit|plus\ a\ waltz\ credit\ benefit|plus\ a\ waltz\ credit\ benefits|plus\ a\ waltz\-credit\-benefit|plus\ a\ waltz\-credit\-benefits|also\ a\ waltz\ credit\ benefit|also\ a\ waltz\ credit\ benefits|also\ a\ waltz\-credit\-benefit|also\ a\ waltz\-credit\-benefits|plus\ the\ waltz\ credit\ benefit|plus\ the\ waltz\ credit\ benefits|plus\ the\ waltz\-credit\-benefit|plus\ the\ waltz\-credit\-benefits|also\ the\ waltz\ credit\ benefit|also\ the\ waltz\ credit\ benefits|also\ the\ waltz\-credit\-benefit|also\ the\ waltz\-credit\-benefits|plus\ waltz\-credit\-benefit|plus\ waltz\-credit\-benefits|also\ waltz\-credit\-benefit|also\ waltz\-credit\-benefits|waltz\ credit\ benefit\ worth\ up\ to\ \$500|waltz\ credit\ benefits\ worth\ up\ to\ \$500|waltz\ credit\ benefit\ worth\ up\ to\ \$100|waltz\ credit\ benefits\ worth\ up\ to\ \$100|waltz\ credit\ benefit\ worth\ up\ to\ \$250|waltz\ credit\ benefits\ worth\ up\ to\ \$250|waltz\ credit\ benefit\ worth\ up\ to\ \$1000|waltz\ credit\ benefits\ worth\ up\ to\ \$1000|waltz\ credit\ benefit\ worth\ up\ to\ 500\ dollars|waltz\ credit\ benefits\ worth\ up\ to\ 500\ dollars|waltz\ credit\ benefit\ on\ offer\ now|waltz\ credit\ benefits\ on\ offer\ now|waltz\ credit\ benefit\ after\ three\ months|waltz\ credit\ benefits\ after\ three\ months|waltz\ credit\ benefit\ after\ 6\ months|waltz\ credit\ benefits\ after\ 6\ months|waltz\ credit\ benefit\ after\ one\ year|waltz\ credit\ benefits\ after\ one\ year|waltz\ credit\ benefit\ after\ 1\ year|waltz\ credit\ benefits\ after\ 1\ year|waltz\ credit\ benefit\ after\ 12\ months|waltz\ credit\ benefits\ after\ 12\ months|waltz\ credit\ benefit\ from\ day\ 1|waltz\ credit\ benefits\ from\ day\ 1|waltz\ credit\ benefit\ starting\ day\ one|waltz\ credit\ benefits\ starting\ day\ one|waltz\ credit\ benefit\ after\ 90\ days\ of\ employment|waltz\ credit\ benefits\ after\ 90\ days\ of\ employment|waltz\ credit\ benefit\ provided\ to\ all\ team\ members|waltz\ credit\ benefits\ provided\ to\ all\ team\ members|waltz\ credit\ benefits\ for\ all\ team\ members|a\ waltz\ credit\ benefit\ worth\ \$500|the\ waltz\ credit\ benefit\ worth\ \$500|a\ waltz\ credit\ benefits\ on\ offer|the\ waltz\ credit\ benefits\ on\ offer|a\ waltz\ credit\ benefit\ on\ offer\ now|the\ waltz\ credit\ benefit\ on\ offer\ now|plus\ a\ waltz\ credit\ benefit\ program|also\ a\ waltz\ credit\ benefit\ program|waltz\ credit\ benefit\ program\ on\ offer|waltz\ credit\ benefits\ program\ on\ offer|waltz\ credit\ benefit\ perk\ on\ offer|waltz\ credit\ benefits\ perk\ on\ offer|waltz\ credit\ benefit\ etc|waltz\ credit\ benefits\ etc|waltz\ credit\ benefit\ etc\.|waltz\ credit\ benefits\ etc\.|waltz\ credit\ benefit\ provided!|waltz\ credit\ benefits\ provided!|waltz\ credit\ benefit\ as\ standard|waltz\ credit\ benefits\ as\ standard|waltz\ credit\ benefit\ included\ now|waltz\ credit\ benefits\ included\ now|waltz\ credit\ benefit\ included\ daily|waltz\ credit\ benefits\ included\ daily|waltz\ credit\ benefit\ included\ weekly|waltz\ credit\ benefits\ included\ weekly|waltz\ credit\ benefit\ included\ monthly|waltz\ credit\ benefits\ included\ monthly|waltz\ credit\ benefit\ included\ today|waltz\ credit\ benefits\ included\ today|waltz\ credit\ benefit\ provided\ now|waltz\ credit\ benefits\ provided\ now|waltz\ credit\ benefit\ provided\ daily|waltz\ credit\ benefits\ provided\ daily|waltz\ credit\ benefit\ provided\ today|waltz\ credit\ benefits\ provided\ today|a\ waltz\ credit\ benefit!|a\ waltz\ credit\ benefits!|the\ waltz\ credit\ benefit!|a\ waltz\ credit\ benefit\ included\ now|the\ waltz\ credit\ benefit\ included\ now|a\ waltz\ credit\ benefit\ etc|the\ waltz\ credit\ benefit\ etc|waltz\-credit\-benefit\ etc|waltz\-credit\-benefits\ etc|waltz\-credit\-benefit\ included\ now|waltz\-credit\-benefits\ included\ now|waltz\ credit\ benefit\ upon\ hire|waltz\ credit\ benefits\ upon\ hire|waltz\ credit\ benefit\ on\ hire|waltz\ credit\ benefits\ on\ hire|waltz\ credit\ benefit\ at\ hire|waltz\ credit\ benefits\ at\ hire|waltz\ credit\ benefit\ upon\ hiring|waltz\ credit\ benefits\ upon\ hiring|waltz\ credit\ benefit\ when\ hired|waltz\ credit\ benefits\ when\ hired|waltz\ credit\ benefit\ after\ hiring|waltz\ credit\ benefits\ after\ hiring|waltz\ credit\ benefit\ upon\ starting|waltz\ credit\ benefits\ upon\ starting|waltz\ credit\ benefit\ on\ starting|waltz\ credit\ benefits\ on\ starting|waltz\ credit\ benefit\ upon\ joining\ us|waltz\ credit\ benefits\ upon\ joining\ us|waltz\ credit\ benefit\ upon\ employment|waltz\ credit\ benefits\ upon\ employment|waltz\ credit\ benefit\ on\ employment|waltz\ credit\ benefits\ on\ employment|waltz\ credit\ benefit\ from\ hire|waltz\ credit\ benefits\ from\ hire|waltz\ credit\ benefit\ upon\ onboarding|waltz\ credit\ benefits\ upon\ onboarding|waltz\ credit\ benefit\ after\ onboarding|waltz\ credit\ benefits\ after\ onboarding|waltz\ credit\ benefit\ upon\ acceptance|waltz\ credit\ benefits\ upon\ acceptance|waltz\ credit\ benefit\ on\ acceptance|waltz\ credit\ benefits\ on\ acceptance|a\ waltz\ credit\ benefit\ upon\ hire|the\ waltz\ credit\ benefit\ upon\ hire|waltz\-credit\-benefit\ upon\ hire|waltz\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
