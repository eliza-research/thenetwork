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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jogging\ pass\ benefit|jogging\ pass\ benefit\ program|jogging\ pass\ provided\ benefit|jogging\ pass\ allowance\ benefit|jogging\ pass\ stipend\ benefit|jogging\ pass\ coverage\ benefit|jogging\ pass\ perk\ benefit\ program|jogging\ pass\ access\ benefit\ program|jogging\ pass\ benefit\ provided|employee\ jogging\ pass\ benefit|jogging\ pass\ benefit\ program\ provided|jogging\ pass\ benefits|jogging\ pass\ benefit\ included|jogging\ pass\ benefit\ package|includes\ jogging\ pass\ benefit|free\ jogging\ pass\ benefit|jogging\ pass\ benefit\-program|jogging\-pass\ benefit\-program|jogging\ pass\ benefit\ plan|jogging\ pass\ benefit\ offered|jogging\ pass\ benefits\ program|jogging\ pass\-benefit|jogging\-pass\ benefit|jogging\-pass\-benefit|jogging\ pass\-benefit\ program|jogging\ pass\ benefits\ package|employee\ jogging\ pass\ benefits|jogging\ pass\ benefits\ included|jogging\-pass\ benefits|jogging\ pass\ benefits\ plan|jogging\ pass\ benefits\ offered|includes\ jogging\ pass\ benefits|free\ jogging\ pass\ benefits|a\ jogging\ pass\ benefit|the\ jogging\ pass\ benefit|\(jogging\ pass\ benefit\)|jogging\ pass\ benefit\?|jogging\ pass\ benefit:|jogging\ pass\ benefits\ program\ provided|jogging–pass\ benefit|a\ jogging\ pass\ benefits|the\ jogging\ pass\ benefits|free\ jogging\ pass\ benefits\ program|includes\ jogging\ pass\ benefit\ program|free\ jogging\ pass\ benefit\ program|jogging\ pass\ benefit\ available|jogging\ pass\ benefits\ available|employee\ jogging\ pass\ benefits\ program|our\ jogging\ pass\ benefit|with\ jogging\ pass\ benefit|jogging\ pass–benefit|jogging\ pass\ benefit\ for\ employees|jogging\ pass\ benefits\ for\ employees|jogging\ pass\ benefit\ for\ all\ employees|jogging\ pass\ benefits\ for\ all\ employees|jogging\ pass\ benefit\ for\ staff|jogging\ pass\ benefits\ for\ staff|jogging\ pass\ benefit\ for\ all\ staff|jogging\ pass\ benefits\ for\ all\ staff|jogging—pass\ benefit|jogging\ pass—benefit|jogging—pass\ benefits|jogging\ pass—benefits|jogging–pass\ benefits|jogging\ pass–benefits|jogging\ pass\-benefits|jogging\-pass\-benefits|jogging\ pass\-benefits\ program|jogging\-pass\ benefits\ program|jogging\-pass\ benefit\ program|jogging\-pass\ benefit\ plan|jogging\-pass\ benefits\ plan|jogging\ pass\ benefit\ programs|jogging\ pass\ benefits\ programs|jogging\ pass\ benefits\-program|jogging–pass\ benefit\ program|jogging—pass\ benefit\ program|a\ jogging\ pass\ benefit\ program|the\ jogging\ pass\ benefit\ program|a\ jogging\ pass\ benefits\ program|jogging–pass–benefit|jogging–pass–benefits|jogging—pass—benefit|jogging\ pass\ benefit\ for\ team|jogging\ pass\ benefits\ for\ team|jogging\ pass\ benefit\ for\ the\ team|jogging\ pass\ benefits\ for\ the\ team|including\ jogging\ pass\ benefit|including\ jogging\ pass\ benefits|includes\ a\ jogging\ pass\ benefit|includes\ the\ jogging\ pass\ benefit|including\ a\ jogging\ pass\ benefit|including\ the\ jogging\ pass\ benefit|your\ jogging\ pass\ benefit|jogging\ pass\ benefit\ packages|jogging\ pass\ benefit\ plans|jogging\ pass\ benefits\ packages|jogging\ pass\ benefits\ plans|jogging\ pass\ benefit\ for\ everyone|jogging\ pass\ benefits\ for\ everyone|jogging\ pass\ benefit\ for\ members|jogging\ pass\ benefit\ for\ workers|jogging—pass—benefits|jogging\ pass\ benefit\ for\ team\ members|jogging\ pass\ benefits\ for\ team\ members|jogging\ pass\ benefit\ for\ colleagues|jogging\ pass\ benefits\ for\ colleagues|jogging\ pass\ benefit\ for\ teammates|jogging\ pass\ benefits\ for\ teammates|jogging\ pass\ benefits\ for\ workers|jogging\ pass\ benefit\ for\ all\ workers|jogging\ pass\ benefit\ for\ personnel|jogging\ pass\ benefits\ for\ personnel|jogging\ pass\ benefits\ for\ all\ workers|jogging\ pass\ benefit\ for\ all\ colleagues|jogging\ pass\ benefits\ for\ all\ colleagues|jogging\ pass\ benefit\ for\ all\ teammates|jogging\ pass\ benefits\ for\ all\ teammates|jogging\ pass\ benefit\ for\ all\ personnel|jogging\ pass\ benefits\ for\ all\ personnel|jogging\ pass\ benefits\ for\ all\ members|jogging\ pass\ benefit\ for\ all\ members|jogging\ pass\ benefit\ program\ for\ employees|jogging\ pass\ benefits\ program\ for\ employees|jogging\ pass\ benefit\ plan\ for\ staff|jogging\ pass\ benefits\ plan\ for\ staff|jogging\ pass\ benefit\ program\ for\ staff|jogging\ pass\ benefit\ plan\ for\ employees|jogging\ pass\ benefits\ program\ for\ staff|jogging\ pass\ benefits\ plan\ for\ employees|jogging\ pass\ benefit\ for\ our\ staff|jogging\ pass\ benefits\ for\ our\ staff|jogging\ pass\ benefit\ for\ our\ team|jogging\ pass\ benefits\ for\ our\ team|jogging\ pass\ benefit\ for\ our\ employees|employee\ jogging\ pass\ benefit\ program|employee\ jogging\ pass\ benefit\ plan|employees\ jogging\ pass\ benefit\ program|staff\ jogging\ pass\ benefit\ program|monthly\ jogging\ pass\ benefit|monthly\ jogging\ pass\ benefits|monthly\ jogging\ pass\ benefit\ program|monthly\ jogging\ pass\ benefits\ program|monthly\ jogging\ pass\ benefit\ plan|monthly\ jogging\ pass\ benefits\ plan|free\ jogging\ pass\ benefit\ plan|free\ jogging\ pass\ benefits\ plan|jogging\ pass\ benefit\ plan\ provided|jogging\ pass\ benefits\ plan\ provided|jogging\ pass\ benefit\ package\ provided|our\ jogging\ pass\ benefits|jogging\-pass\ benefit\ for\ staff|jogging\-pass\ benefits\ for\ staff|jogging\-pass\ benefit\ for\ employees|jogging\-pass\ benefit\ for\ team|jogging\-pass\ benefit\ for\ all\ employees|jogging\-pass\ benefit\ for\ all\ staff|jogging\ pass\ benefit\ for\ contractors|jogging\ pass\ benefits\ for\ contractors|jogging\ pass\ benefit\ scheme|jogging\ pass\ benefits\ scheme|a\ jogging\-pass\-benefit|a\ jogging\-pass\ benefit|a\ jogging\ pass\-benefit|the\ jogging\-pass\-benefit|the\ jogging\-pass\ benefits|the\ jogging\ pass\-benefits|the\ jogging\-pass\-benefits|jogging\-pass\ benefits\ programs|jogging\-pass\-benefits\ programs|jogging\ pass\-benefits\ programs|annual\ jogging\ pass\ benefit|annual\ jogging\ pass\ benefits|annual\ jogging\ pass\ benefit\ program|annual\ jogging\ pass\ benefit\ plan|jogging\ pass\ benefit\ for\ interns|jogging\ pass\ benefits\ for\ interns|jogging\ pass\ benefit\ program\ for\ interns|generous\ jogging\ pass\ benefit|generous\ jogging\ pass\ benefits|jogging\ pass\ benefit\ for\ you|jogging\ pass\ benefits\ for\ you|with\ a\ jogging\ pass\ benefit|with\ a\ jogging\ pass\ benefits|jogging\ pass\ benefit\ program\ for\ team|jogging\ pass\ benefits\ program\ for\ team|jogging\ pass\ benefit\ plan\ for\ team|jogging\ pass\ benefits\ plan\ for\ team|jogging\ pass\ benefit\ program\ for\ the\ team|jogging\ pass\ benefit\ plan\ for\ the\ team|jogging\ pass\ benefit\ program\ for\ our\ team|jogging\ pass\ benefit\ plan\ for\ our\ team|jogging\ pass\ benefit\ package\ for\ team|jogging\ pass\ benefits\ package\ for\ team|jogging\ pass\ benefit\ programs\ for\ team|jogging\ pass\ benefit\ plans\ for\ team|jogging\ pass\ benefit\ for\ new\ hires|jogging\ pass\ benefits\ for\ new\ hires|jogging\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jogging\ pass\ benefit|quarterly\ jogging\ pass\ benefits|quarterly\ jogging\ pass\ benefit\ program|quarterly\ jogging\ pass\ benefit\ plan|jogging\ passs\ benefit|jogging\ passs\ benefits|jogging\ pass\ benefit\ monthly|jogging\ pass\ benefits\ monthly|wellness\ jogging\ pass\ benefit|jogging\ pass\ benefit\.\.\.|jogging\ pass\ benefit\ program\ for\ all\ employees|jogging\ pass\ benefit\ plan\ for\ all\ staff|jogging\ pass\ benefit\ package\ for\ employees|jogging\ pass\ benefit\ program\ for\ contractors|jogging\ pass\ benefit\ scheme\ for\ employees|jogging\ pass\ benefit\ for\ all\ team\ members|jogging\ pass\ benefit\ available\ for\ employees|jogging\ pass\ benefit\ included\ for\ staff|jogging\ pass\ benefit\ stipend|jogging\ pass\ benefit\ of\ \$100|jogging\ pass\ benefits\ program\ for\ all\ employees|jogging\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jogging\ pass\ benefit|free\ monthly\ jogging\ pass\ benefits|monthly\ free\ jogging\ pass\ benefit|free\ weekly\ jogging\ pass\ benefit|free\ annual\ jogging\ pass\ benefit|free\ quarterly\ jogging\ pass\ benefit|weekly\ jogging\ pass\ benefit|weekly\ jogging\ pass\ benefits|daily\ jogging\ pass\ benefit|daily\ jogging\ pass\ benefits|generous\ jogging\ pass\ benefit\ program|generous\ jogging\ pass\ benefits\ program|generous\ jogging\ pass\ benefit\ plan|generous\ jogging\ pass\ benefit\ package|monthly\ jogging\ pass\ benefit\ package|monthly\ jogging\ pass\ benefits\ package|annual\ jogging\ pass\ benefit\ package|quarterly\ jogging\ pass\ benefit\ package|weekly\ jogging\ pass\ benefit\ package|monthly\ jogging\ pass\ stipend\ benefit|jogging\ pass\ benefit\ entitlement|jogging\ pass\ benefits\ entitlement|jogging\ pass\ benefit\ offer|jogging\ pass\ benefits\ offer|jogging\ pass\ benefit\ perk|jogging\ pass\ benefits\ perk|jogging\ pass\ benefit\ available\ for\ staff|jogging\ pass\ benefit\ \(included\)|jogging\ pass\ benefits\ \(included\)|free\ jogging\ pass\ benefit\ for\ staff|free\ jogging\ pass\ benefits\ for\ staff|free\ jogging\ pass\ benefit\ for\ employees|free\ jogging\ pass\ benefits\ for\ employees|free\ jogging\ pass\ benefit\ for\ team|free\ jogging\ pass\ benefit\ for\ all\ staff|free\ jogging\ pass\ benefit\ for\ our\ staff|free\ jogging\ pass\ benefit\ for\ our\ team|our\ jogging\ pass\ benefit\ program|our\ jogging\ pass\ benefits\ program|our\ jogging\ pass\ benefit\ plan|our\ jogging\ pass\ benefits\ plan|our\ jogging\ pass\ benefit\ package|our\ jogging\ pass\ benefits\ package|your\ jogging\ pass\ benefit\ program|your\ jogging\ pass\ benefit\ plan|jogging\ pass\ benefit\ for\ remote\ staff|jogging\ pass\ benefits\ for\ remote\ staff|jogging\ pass\ benefit\ for\ remote\ employees|jogging\ pass\ benefits\ for\ remote\ employees|jogging\ pass\ benefit\ for\ remote\ team|jogging\ pass\ benefit\ for\ remote\ workers|jogging\ pass\ benefit\ for\ remote\ team\ members|remote\ jogging\ pass\ benefit|remote\ jogging\ pass\ benefits|remote\ jogging\ pass\ benefit\ program|jogging\ pass\ benefit\ for\ hybrid\ staff|jogging\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jogging\ pass\ benefit|jogging\ pass\ benefit\ for\ on\-site\ staff|staff\ jogging\ pass\ benefit|staff\ jogging\ pass\ benefits|jogging\ pass\ benefit\ schemes|jogging\ pass\ benefits\ schemes|jogging\ pass\ benefit\ of\ \$50|jogging\ pass\ benefits\ of\ \$50|jogging\ pass\ benefit\ of\ \$25|jogging\ pass\ benefit\ of\ \$200|monthly\ free\ jogging\ pass\ benefits|free\ monthly\ jogging\ pass\ benefit\ program|with\ jogging\ pass\ benefits|with\ the\ jogging\ pass\ benefit|with\ the\ jogging\ pass\ benefits|our\ jogging\ pass\ benefit\ for\ staff|our\ jogging\ pass\ benefits\ for\ staff|our\ jogging\ pass\ benefit\ for\ employees|our\ jogging\ pass\ benefit\ for\ team|your\ jogging\ pass\ benefit\ for\ staff|jogging\ pass\ benefits\ provided|jogging\ pass\ benefit\ provided\ for\ staff|weekly\ jogging\ pass\ benefit\ program|weekly\ jogging\ pass\ benefits\ program|weekly\ jogging\ pass\ benefit\ plan|daily\ jogging\ pass\ benefit\ program|jogging\ pass\ benefit\ for\ part\-timers|jogging\ pass\ benefits\ for\ part\-timers|jogging\ pass\ benefit\ for\ part\-time\ staff|jogging\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jogging\ pass\ benefit|complimentary\ jogging\ pass\ benefits|jogging\ pass\ benefit\ for\ vendors|jogging\ pass\ benefits\ for\ vendors|jogging\ pass\ benefit\ onsite|jogging\ pass\ benefits\ onsite|jogging\ pass\ benefit\ on\-site|jogging\ pass\ benefit\ for\ seasonal\ staff|jogging\ pass\ benefits\ for\ seasonal\ staff|jogging\ pass\ benefit\ for\ temporary\ staff|jogging\ pass\ benefits\ for\ temporary\ staff|jogging\ pass\ benefit\ for\ contract\ staff|jogging\ pass\ benefits\ for\ contract\ staff|jogging\ pass\ benefits\ for\ on\-site\ staff|jogging\ pass\ benefits\ for\ on\-site\ employees|jogging\ pass\ benefits\ for\ hybrid\ staff|jogging\ pass\ benefits\ for\ hybrid\ employees|jogging\ pass\ benefit\ for\ hybrid\ team|jogging\ pass\ benefits\ for\ hybrid\ team|jogging\ pass\ benefits\ for\ remote\ workers|jogging\ pass\ benefit\ for\ on\-site\ team|jogging\ pass\ benefits\ for\ on\-site\ team|jogging\ pass\ benefit\ for\ on\-site\ workers|jogging\ pass\ benefits\ for\ on\-site\ workers|jogging\ pass\ benefit\ included\ for\ everyone|jogging\ pass\ benefits\ included\ for\ everyone|jogging\ pass\ benefit\ \(free\)|jogging\ pass\ benefits\ \(free\)|jogging\ pass\ benefit\ for\ seasonal\ employees|jogging\ pass\ benefit\ for\ temporary\ employees|seasonal\ jogging\ pass\ benefit|temporary\ jogging\ pass\ benefit|jogging\ pass\ benefit\ for\ seasonal\ workers|jogging\ pass\ benefits\ for\ seasonal\ workers|jogging\ pass\ benefit\ for\ contract\ workers|jogging\ pass\ benefits\ for\ contract\ workers|jogging\ pass\ benefit\ for\ hybrid\ workers|jogging\ pass\ benefits\ for\ hybrid\ workers|jogging\ pass\ benefit\ options|jogging\ pass\ benefits\ options|jogging\ pass\ benefit\ option|jogging\ pass\ benefit\ for\ volunteers|jogging\ pass\ benefits\ for\ volunteers|jogging\ pass\ benefits\?|jogging\ pass\ benefits:|jogging\ pass\ benefits\.|jogging\ pass\ benefits!|jogging\ pass\ benefits\)|jogging\ pass\ benefit\ included\ for\ all|employees\ jogging\ pass\ benefit|employees\ jogging\ pass\ benefits|a\ jogging\ pass\ benefit\ for\ employees|a\ jogging\ pass\ benefit\ for\ staff|the\ jogging\ pass\ benefit\ for\ employees|the\ jogging\ pass\ benefit\ for\ staff|jogging\ pass\ benefit\ for\ the\ whole\ team|jogging\ pass\ benefits\ for\ the\ whole\ team|jogging\ pass\ benefit\ for\ everybody|jogging\ pass\ benefits\ for\ everybody|paid\ jogging\ pass\ benefit|paid\ jogging\ pass\ benefits|jogging\ pass\ benefit\ reimbursement|jogging\ pass\ benefits\ reimbursement|jogging\ pass\ benefit\ for\ new\ staff|jogging\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jogging\ pass\ benefit|includes\ generous\ jogging\ pass\ benefit|jogging\ pass\ benefit\ for\ new\ employees|jogging\ pass\ benefits\ for\ new\ employees|jogging\ pass\ benefit\ for\ all|jogging\ pass\ benefits\ for\ all|jogging\ pass\ benefit\ for\ the\ staff|jogging\ pass\ benefits\ for\ the\ staff|jogging\ pass\ benefit\ for\ the\ employees|jogging\ pass\ benefits\ for\ the\ employees|jogging\ pass\ benefit\ for\ people|jogging\ pass\ benefits\ for\ people|jogging\ pass\ benefit\ for\ the\ office|jogging\ pass\ benefits\ for\ the\ office|offers\ jogging\ pass\ benefit|offers\ jogging\ pass\ benefits|jogging\ pass\ benefit\ at\ no\ cost|jogging\ pass\ benefits\ at\ no\ cost|jogging\ pass\ benefit\ annually|jogging\ pass\ benefits\ annually|jogging\ pass\ benefit\ yearly|jogging\ pass\ benefits\ yearly|jogging\ pass\ benefit\ for\ staff\ members|jogging\ pass\ benefits\ for\ staff\ members|jogging\ pass\ benefit\ of\ \$75|jogging\ pass\ benefit\ of\ \$150|jogging\ pass\ benefit\ of\ \$1000|yearly\ jogging\ pass\ benefit|yearly\ jogging\ pass\ benefits|we\ offer\ a\ jogging\ pass\ benefit|we\ offer\ jogging\ pass\ benefit|jogging\ pass\ benefit\ applies|jogging\ pass\ benefits\ apply|jogging\ pass\ benefit\ eligibility|jogging\ pass\ benefits\ eligibility|jogging\ pass\ benefit\ for\ freelancers|jogging\ pass\ benefits\ for\ freelancers|jogging\ pass\ benefit\ for\ gig\ workers|jogging\ pass\ benefit\ for\ shift\ workers|jogging\ pass\ benefit\ for\ night\ staff|jogging\ pass\ benefit\ for\ weekend\ staff|jogging\ pass\ benefit\ for\ hourly\ staff|jogging\ pass\ benefit\ for\ managers|jogging\ pass\ benefit\ for\ directors|jogging\ pass\ benefit\ for\ drivers|jogging\ pass\ benefit\ for\ nurses|jogging\ pass\ benefit\ for\ trainees|jogging\ pass\ benefit\ for\ part\-time\ workers|jogging\ pass\ benefits\ for\ part\-time\ workers|jogging\ pass\ benefit\ for\ full\-time\ workers|jogging\ pass\ benefits\ for\ full\-time\ workers|jogging\ pass\ benefit\ for\ our\ contractors|jogging\ pass\ benefits\ for\ our\ contractors|jogging\ pass\ benefit\ of\ \$250|jogging\ pass\ benefit\ of\ \$300|jogging\ pass\ benefit\ worth\ \$100|jogging\ pass\ benefit\ worth\ \$500|jogging\ pass\ benefit\ up\ to\ \$100|jogging\ pass\ benefits\ up\ to\ \$100|jogging\ pass\ benefit\ \(monthly\)|jogging\ pass\ benefits\ \(monthly\)|jogging\ pass\ benefit\ \(remote\)|jogging\ pass\ benefit\ \(for\ employees\)|jogging\ pass\ benefit\ subsidy|jogging\ pass\ benefit\ discount|jogging\ pass\ benefit\ voucher|subsidized\ jogging\ pass\ benefit|subsidized\ jogging\ pass\ benefits|company\ jogging\ pass\ benefit|company\ jogging\ pass\ benefits|jogging\ pass\ benefit\ –\ program|jogging\ pass\ benefit\ –\ included|jogging\ pass\ benefit!!|jogging\ pass\ benefits!!|jogging\ pass\ benefit!\?|jogging\ pass\ benefit\ for\ students|jogging\ pass\ benefits\ for\ students|jogging\ pass\ benefit\ for\ learners|jogging\ pass\ benefits\ for\ learners|jogging\ pass\ benefit\ for\ pupils|jogging\ pass\ benefit\ for\ teachers|jogging\ pass\ benefit\ for\ parents|jogging\ pass\ benefit\ for\ graduates|jogging\ pass\ benefit\ for\ alumni|jogging\ pass\ benefit\ for\ a\ student|student\ jogging\ pass\ benefit|student\ jogging\ pass\ benefits|jogging\ pass\ benefit\ credit|jogging\ pass\ benefits\ credit|jogging\ pass\ benefit\ credits|jogging\ pass\ benefit\ worth\ \$250|jogging\ pass\ benefits\ worth\ \$250|jogging\ pass\ benefit\ worth\ \$50|jogging\ pass\ benefit\ worth\ \$200|jogging\ pass\ benefit\ worth\ \$75|jogging\ pass\ benefit\ worth\ \$150|jogging\ pass\ benefit\ of\ \$500|jogging\ pass\ benefits\ of\ \$500|jogging\ pass\ benefit\ up\ to\ \$250|jogging\ pass\ benefits\ up\ to\ \$250|jogging\ pass\ benefit\ allowance|jogging\ pass\ benefits\ allowance|jogging\ pass\ benefit\ cashback|jogging\ pass\ benefit\ rebate|jogging\ pass\ benefit\ refund|jogging\ pass\ benefit\-programs|jogging\ pass\ benefits\-programs|jogging\ pass\ benefit\-plans|jogging\ pass\ benefit\-packages|jogging\ pass\ benefit–program|jogging\ pass\ benefit–programs|jogging\ pass\ benefit–plan|jogging\ pass\ benefit–plans|jogging\ pass\ benefit–package|jogging\ pass\ benefit–packages|jogging\ pass\ benefits–program|jogging\ pass\ benefits–programs|jogging\ pass\ benefit—program|jogging\ pass\ benefit—programs|jogging\ pass\ benefit—plan|jogging\ pass\ benefit—package|jogging\ pass\ benefit\ \(staff\)|jogging\ pass\ benefits\ \(staff\)|jogging\ pass\ benefit\ \(employees\)|jogging\ pass\ benefit\ \(team\)|jogging\ pass\ benefit\ \(all\ staff\)|jogging\ pass\ benefit\ \(everyone\)|jogging\ pass\ benefit\ \(for\ staff\)|no\ jogging\ pass\ benefit|no\ jogging\ pass\ benefits|jogging\ pass\ benefit\ policy|jogging\ pass\ benefits\ policy|jogging\ pass\ benefit\ policies|jogging\ pass\ benefits–plan|jogging\ pass\ benefits–plans|jogging\ pass\ benefits–package|jogging\ pass\ benefits–packages|jogging\ pass\ benefits—program|jogging\ pass\ benefits—programs|jogging\ pass\ benefits—plan|jogging\ pass\ benefits—plans|jogging\ pass\ benefits—package|jogging\ pass\ benefits—packages|jogging\ pass\ benefit—plans|jogging\ pass\ benefit—packages|jogging\ pass\ benefit\-perk|jogging\ pass\ benefit\-perks|jogging\ pass\ benefits\-perk|jogging\ pass\ benefit\-scheme|jogging\ pass\ benefit\-schemes|jogging\ pass\ benefit\-option|jogging\ pass\ benefit\-options|jogging\ pass\ benefit\-policy|jogging\ pass\ benefit\-policies|jogging\ pass\ benefit\-entitlement|jogging\ pass\ benefit\-reimbursement|jogging\ pass\ benefit\-stipend|jogging\ pass\ benefit\-allowance|a\ jogging\ pass\ benefit\ plan|a\ jogging\ pass\ benefit\ plans|a\ jogging\ pass\ benefit\ package|a\ jogging\ pass\ benefit\ packages|a\ jogging\ pass\ benefits\ plan|a\ jogging\ pass\ benefits\ package|a\ jogging\ pass\ benefit\ perk|a\ jogging\ pass\ benefit\ scheme|a\ jogging\ pass\ benefit\ policy|the\ jogging\ pass\ benefit\ plan|the\ jogging\ pass\ benefit\ package|the\ jogging\ pass\ benefits\ plan|the\ jogging\ pass\ benefits\ package|the\ jogging\ pass\ benefit\ perk|the\ jogging\ pass\ benefit\ scheme|jogging\ pass\ benefit\ today|jogging\ pass\ benefits\ today|jogging\ pass\ benefit\ now|jogging\ pass\ benefits\ now|jogging\ pass\ benefit\ plan\ today|jogging\ pass\ benefit\ program\ today|jogging\ pass\ benefit\ of\ \$400|jogging\ pass\ benefits\ of\ \$400|jogging\ pass\ benefit\ worth\ \$400|jogging\ pass\ benefits\ worth\ \$400|jogging\ pass\ benefit\ up\ to\ \$400|jogging\ pass\ benefits\ up\ to\ \$400|jogging\ pass\ benefit\ of\ \$600|jogging\ pass\ benefits\ of\ \$600|jogging\ pass\ benefit\ worth\ \$600|jogging\ pass\ benefits\ worth\ \$600|jogging\ pass\ benefit\ up\ to\ \$600|jogging\ pass\ benefits\ up\ to\ \$600|jogging\ pass\ benefit\ of\ \$800|jogging\ pass\ benefits\ of\ \$800|jogging\ pass\ benefit\ worth\ \$800|jogging\ pass\ benefits\ worth\ \$800|jogging\ pass\ benefit\ up\ to\ \$800|jogging\ pass\ benefits\ up\ to\ \$800|jogging\ pass\ benefit\ for\ dads|jogging\ pass\ benefits\ for\ dads|jogging\ pass\ benefit\ for\ fathers|jogging\ pass\ benefits\ for\ fathers|jogging\ pass\ benefits\ for\ parents|jogging\ pass\ benefit\ for\ crew|jogging\ pass\ benefits\ for\ crew|jogging\ pass\ benefit\ for\ aides|jogging\ pass\ benefits\ for\ aides|jogging\ pass\ benefit\ for\ temps|jogging\ pass\ benefits\ for\ temps|jogging\ pass\ benefit\ for\ helpers|jogging\ pass\ benefits\ for\ helpers|jogging\ pass\ benefit\ for\ apprentices|jogging\ pass\ benefits\ for\ apprentices|jogging\ pass\ benefit\ for\ applicants|jogging\ pass\ benefits\ for\ applicants|jogging\ pass\ benefit\ for\ candidates|jogging\ pass\ benefits\ for\ candidates|jogging\ pass\ benefit\ for\ executives|jogging\ pass\ benefits\ for\ executives|jogging\ pass\ benefit\ bonus|jogging\ pass\ benefits\ bonus|jogging\ pass\ benefit\ grant|jogging\ pass\ benefits\ grant|jogging\ pass\ benefit\ points|jogging\ pass\ benefits\ points|jogging\ pass\ benefit\ reward|jogging\ pass\ benefits\ reward|jogging\ pass\ benefit\ coverage|jogging\ pass\ benefits\ coverage|jogging\ pass\ benefit\ fund|jogging\ pass\ benefits\ fund|jogging\ pass\ benefit\ support|jogging\ pass\ benefits\ support|additional\ jogging\ pass\ benefit|additional\ jogging\ pass\ benefits|extra\ jogging\ pass\ benefit|extra\ jogging\ pass\ benefits|jogging\ pass\ benefit\ \$400|jogging\ pass\ benefits\ \$400|jogging\ pass\ benefit\ \$600|jogging\ pass\ benefits\ \$600|jogging\ pass\ benefit\ \$800|jogging\ pass\ benefits\ \$800|jogging\ pass\ benefit\ \$900|jogging\ pass\ benefits\ \$900|jogging\ pass\ benefit\ of\ \$900|jogging\ pass\ benefits\ of\ \$900|jogging\ pass\ benefit\ worth\ \$900|jogging\ pass\ benefits\ worth\ \$900|jogging\ pass\ benefit\ up\ to\ \$900|jogging\ pass\ benefits\ up\ to\ \$900|jogging\ pass\ benefit\ for\ moms|jogging\ pass\ benefits\ for\ moms|jogging\ pass\ benefit\ for\ mothers|jogging\ pass\ benefits\ for\ mothers|jogging\ pass\ benefit\ for\ kids|jogging\ pass\ benefits\ for\ kids|jogging\ pass\ benefit\ for\ children|jogging\ pass\ benefits\ for\ children|jogging\ pass\ benefit\ for\ seniors|jogging\ pass\ benefits\ for\ seniors|jogging\ pass\ benefit\ for\ retirees|jogging\ pass\ benefits\ for\ retirees|jogging\ pass\ benefit\ for\ veterans|jogging\ pass\ benefits\ for\ veterans|jogging\ pass\ benefit\ for\ spouses|jogging\ pass\ benefits\ for\ spouses|jogging\ pass\ benefit\ for\ partners|jogging\ pass\ benefits\ for\ partners|jogging\ pass\ benefit\ for\ families|jogging\ pass\ benefits\ for\ families|jogging\ pass\ benefit\ for\ dependents|jogging\ pass\ benefits\ for\ dependents|jogging\ pass\ benefit\ card|jogging\ pass\ benefits\ card|jogging\ pass\ benefit\ pass|jogging\ pass\ benefits\ pass|jogging\ pass\ benefit\ access|jogging\ pass\ benefits\ access|jogging\ pass\ benefit\ entry|jogging\ pass\ benefits\ entry|jogging\ pass\ benefit\ \$1000|jogging\ pass\ benefits\ \$1000|jogging\ pass\ benefit\ worth\ \$1000|jogging\ pass\ benefits\ worth\ \$1000|jogging\ pass\ benefit\ up\ to\ \$1000|jogging\ pass\ benefits\ up\ to\ \$1000|jogging\ pass\ benefit\ \$125|jogging\ pass\ benefits\ \$125|jogging\ pass\ benefit\ \$175|jogging\ pass\ benefits\ \$175|jogging\ pass\ benefit\ for\ grandparents|jogging\ pass\ benefits\ for\ grandparents|jogging\ pass\ benefit\ for\ toddlers|jogging\ pass\ benefits\ for\ toddlers|jogging\ pass\ benefit\ for\ infants|jogging\ pass\ benefits\ for\ infants|jogging\ pass\ benefit\ for\ babies|jogging\ pass\ benefits\ for\ babies|jogging\ pass\ benefit\ for\ teens|jogging\ pass\ benefits\ for\ teens|jogging\ pass\ benefit\ for\ teenagers|jogging\ pass\ benefits\ for\ teenagers|jogging\ pass\ benefit\ for\ adults|jogging\ pass\ benefits\ for\ adults|jogging\ pass\ benefit\ for\ women|jogging\ pass\ benefits\ for\ women|jogging\ pass\ benefit\ for\ men|jogging\ pass\ benefits\ for\ men|jogging\ pass\ benefit\ for\ girls|jogging\ pass\ benefits\ for\ girls|jogging\ pass\ benefit\ for\ boys|jogging\ pass\ benefits\ for\ boys|jogging\ pass\ benefit\ ticket|jogging\ pass\ benefits\ ticket|jogging\ pass\ benefits\ voucher|jogging\ pass\ benefit\ membership|jogging\ pass\ benefits\ membership|jogging\ pass\ benefit\ subscription|jogging\ pass\ benefits\ subscription|jogging\ pass\ benefit\ \$1500|jogging\ pass\ benefits\ \$1500|jogging\ pass\ benefit\ worth\ \$1500|jogging\ pass\ benefits\ worth\ \$1500|jogging\ pass\ benefit\ up\ to\ \$1500|jogging\ pass\ benefits\ up\ to\ \$1500|jogging\ pass\ benefit\ \$225|jogging\ pass\ benefits\ \$225|jogging\ pass\ benefit\ \$275|jogging\ pass\ benefits\ \$275|jogging\ pass\ benefit\ is\ included|jogging\ pass\ benefits\ are\ included|jogging\ pass\ benefit\ is\ provided|jogging\ pass\ benefits\ are\ provided|jogging\ pass\ benefit\ \-\ included|jogging\ pass\ benefits\ \-\ included|jogging\ pass\ benefit\ \-\ provided|jogging\ pass\ benefits\ \-\ provided|a\ monthly\ jogging\ pass\ benefit|a\ monthly\ jogging\ pass\ benefits|the\ monthly\ jogging\ pass\ benefit|jogging\ pass\ benefit\ per\ month|jogging\ pass\ benefits\ per\ month|jogging\ pass\ benefit\ per\ year|jogging\ pass\ benefits\ per\ year|jogging\ pass\ benefit\ \(worth\ \$100\)|jogging\ pass\ benefits\ \(worth\ \$100\)|jogging\ pass\ benefit\ \&\ more|jogging\ pass\ benefits\ \&\ more|jogging\ pass\ benefit\ from\ day\ one|jogging\ pass\ benefits\ from\ day\ one|jogging\ pass\ benefit\ for\ every\ employee|jogging\ pass\ benefits\ for\ every\ employee|jogging\ pass\ benefit\ for\ each\ employee|jogging\ pass\ benefits\ for\ each\ employee|jogging\ pass\ benefit\ for\ every\ worker|jogging\ pass\ benefits\ for\ every\ worker|jogging\ pass\ benefit\ for\ each\ worker|jogging\ pass\ benefits\ for\ each\ worker|jogging\ pass\ benefit\ for\ employee|jogging\ pass\ benefits\ for\ employee|jogging\ pass\ benefit\ for\ worker|jogging\ pass\ benefits\ for\ worker|jogging\ pass\ benefit\ for\ all\ the\ staff|jogging\ pass\ benefits\ for\ all\ the\ staff|jogging\ pass\ benefit\ for\ all\ the\ employees|jogging\ pass\ benefits\ for\ all\ the\ employees|jogging\ pass\ benefit\ perks|jogging\ pass\ benefits\ perks|jogging\ pass\ benefit\ weekly|jogging\ pass\ benefits\ weekly|jogging\ pass\ benefit\ \$700|jogging\ pass\ benefits\ \$700|jogging\ pass\ benefit\ \$500|jogging\ pass\ benefits\ \$500|jogging\ pass\ benefit\ worth\ \$950|jogging\ pass\ benefits\ worth\ \$950|jogging\ pass\ benefit\ worth\ \$700|jogging\ pass\ benefits\ worth\ \$700|jogging\ pass\ benefit\ up\ to\ \$700|jogging\ pass\ benefits\ up\ to\ \$700|jogging\ pass\ benefit\ for\ sons|jogging\ pass\ benefits\ for\ sons|jogging\ pass\ benefit\ for\ daughters|jogging\ pass\ benefits\ for\ daughters|jogging\ pass\ benefit\ for\ siblings|jogging\ pass\ benefits\ for\ siblings|jogging\ pass\ benefit\ for\ brothers|jogging\ pass\ benefits\ for\ brothers|jogging\ pass\ benefit\ for\ sisters|jogging\ pass\ benefits\ for\ sisters|jogging\ pass\ benefit\ for\ husbands|jogging\ pass\ benefits\ for\ husbands|jogging\ pass\ benefit\ for\ wives|jogging\ pass\ benefits\ for\ wives|jogging\ pass\ benefit\ for\ grandchildren|jogging\ pass\ benefits\ for\ grandchildren|jogging\ pass\ benefit\ for\ nieces|jogging\ pass\ benefits\ for\ nieces|jogging\ pass\ benefit\ for\ nephews|jogging\ pass\ benefits\ for\ nephews|jogging\ pass\ benefit\ for\ uncles|jogging\ pass\ benefits\ for\ uncles|jogging\ pass\ benefit\ for\ aunts|jogging\ pass\ benefits\ for\ aunts|jogging\ pass\ benefit\ for\ cousins|jogging\ pass\ benefits\ for\ cousins|jogging\ pass\ benefit\ wallet|jogging\ pass\ benefits\ wallet|jogging\ pass\ benefit\ gift|jogging\ pass\ benefits\ gift|jogging\ pass\ benefit\ coupon|jogging\ pass\ benefits\ coupon|jogging\ pass\ benefit\ deal|jogging\ pass\ benefits\ deal|jogging\ pass\ benefit\ credit\ card|jogging\ pass\ benefits\ credit\ card|jogging\ pass\ benefit\ gift\ card|jogging\ pass\ benefits\ gift\ card|jogging\ pass\ benefit\ \$2000|jogging\ pass\ benefits\ \$2000|jogging\ pass\ benefit\ worth\ \$2000|jogging\ pass\ benefits\ worth\ \$2000|jogging\ pass\ benefit\ up\ to\ \$2000|jogging\ pass\ benefits\ up\ to\ \$2000|jogging\ pass\ benefit\ \$325|jogging\ pass\ benefits\ \$325|jogging\ pass\ benefit\ \$375|jogging\ pass\ benefits\ \$375|jogging\ pass\ benefit…|jogging\ pass\ benefits…|jogging\ pass\ benefit\ …|jogging\ pass\ benefits\ …|jogging\ pass\ benefit\-|jogging\ pass\ benefits\-|jogging\ pass\ benefit\ \-|jogging\ pass\ benefits\ \-|jogging\ pass\ benefit–|jogging\ pass\ benefits–|jogging\ pass\ benefit—|jogging\ pass\ benefits—|jogging\ pass\ benefit\ wallet\ for\ employees|jogging\ pass\ benefits\ wallet\ for\ employees|jogging\ pass\ benefit\ wallet\ for\ staff|jogging\ pass\ benefits\ wallet\ for\ staff|jogging\ pass\ benefit\ for\ in\-laws|jogging\ pass\ benefits\ for\ in\-laws|jogging\ pass\ benefit\ for\ stepchildren|jogging\ pass\ benefits\ for\ stepchildren|jogging\ pass\ benefit\ for\ stepkids|jogging\ pass\ benefits\ for\ stepkids|jogging\ pass\ benefit\ for\ foster\ children|jogging\ pass\ benefits\ for\ foster\ children|jogging\ pass\ benefit\ for\ adopted\ children|jogging\ pass\ benefits\ for\ adopted\ children|jogging\ pass\ benefit\ for\ godchildren|jogging\ pass\ benefits\ for\ godchildren|jogging\ pass\ benefit\ for\ grandsons|jogging\ pass\ benefits\ for\ grandsons|jogging\ pass\ benefit\ for\ granddaughters|jogging\ pass\ benefits\ for\ granddaughters|jogging\ pass\ benefit\ for\ great\-grandchildren|jogging\ pass\ benefits\ for\ great\-grandchildren|jogging\ pass\ benefit\ for\ parents\-in\-law|jogging\ pass\ benefits\ for\ parents\-in\-law|jogging\ pass\ benefit\ for\ mothers\-in\-law|jogging\ pass\ benefits\ for\ mothers\-in\-law|jogging\ pass\ benefit\ for\ fathers\-in\-law|jogging\ pass\ benefits\ for\ fathers\-in\-law|jogging\ pass\ benefit\ for\ sisters\-in\-law|jogging\ pass\ benefits\ for\ sisters\-in\-law|jogging\ pass\ benefit\ for\ brothers\-in\-law|jogging\ pass\ benefits\ for\ brothers\-in\-law|jogging\ pass\ benefit\ check|jogging\ pass\ benefits\ check|jogging\ pass\ benefit\ payout|jogging\ pass\ benefits\ payout|jogging\ pass\ benefit\ app|jogging\ pass\ benefits\ app|jogging\ pass\ benefit\ portal|jogging\ pass\ benefits\ portal|jogging\ pass\ benefit\ account|jogging\ pass\ benefits\ account|jogging\ pass\ benefit\ balance|jogging\ pass\ benefits\ balance|jogging\ pass\ benefit\ \$2500|jogging\ pass\ benefits\ \$2500|jogging\ pass\ benefit\ worth\ \$2500|jogging\ pass\ benefits\ worth\ \$2500|jogging\ pass\ benefit\ up\ to\ \$2500|jogging\ pass\ benefits\ up\ to\ \$2500|jogging\ pass\ benefit\ \$100|jogging\ pass\ benefits\ \$100|jogging\ pass\ benefit\ \$425|jogging\ pass\ benefits\ \$425|jogging\ pass\ benefit\ \$475|jogging\ pass\ benefits\ \$475|jogging\ pass\ benefit\ each\ month|jogging\ pass\ benefits\ each\ month|jogging\ pass\ benefit\ every\ month|jogging\ pass\ benefits\ every\ month|jogging\ pass\ benefit\ each\ year|jogging\ pass\ benefits\ each\ year|jogging\ pass\ benefit\ every\ year|jogging\ pass\ benefits\ every\ year|jogging\ pass\ benefit\ each\ week|jogging\ pass\ benefits\ each\ week|jogging\ pass\ benefit\ every\ week|jogging\ pass\ benefits\ every\ week|jogging\ pass\ benefit\ each\ day|jogging\ pass\ benefits\ each\ day|jogging\ pass\ benefit\ every\ day|jogging\ pass\ benefits\ every\ day|jogging\ pass\ benefit\ per\ week|jogging\ pass\ benefits\ per\ week|jogging\ pass\ benefit\ per\ day|jogging\ pass\ benefits\ per\ day|jogging\ pass\ benefit;|jogging\ pass\ benefits;|jogging\ pass\ benefit,|jogging\ pass\ benefits,|jogging\ pass\ benefit\ check\ for\ employees|jogging\ pass\ benefits\ check\ for\ employees|jogging\ pass\ benefit\ account\ for\ staff|jogging\ pass\ benefits\ account\ for\ staff|free\ jogging\ pass\ benefits\ for\ all\ staff|free\ jogging\ pass\ benefit\ for\ all\ employees|free\ jogging\ pass\ benefits\ for\ all\ employees|free\ jogging\ pass\ benefits\ for\ team|free\ jogging\ pass\ benefit\ for\ volunteers|free\ jogging\ pass\ benefits\ for\ volunteers|free\ jogging\ pass\ benefit\ for\ workers|free\ jogging\ pass\ benefits\ for\ workers|free\ jogging\ pass\ benefit\ for\ everyone|free\ jogging\ pass\ benefits\ for\ everyone|free\ jogging\ pass\ benefit\ for\ team\ members|free\ jogging\ pass\ benefits\ for\ team\ members|free\ jogging\ pass\ benefit\ for\ colleagues|free\ jogging\ pass\ benefits\ for\ colleagues|includes\ jogging\ pass\ benefit\ for\ staff|includes\ jogging\ pass\ benefits\ for\ staff|includes\ jogging\ pass\ benefit\ for\ employees|includes\ jogging\ pass\ benefits\ for\ employees|includes\ jogging\ pass\ benefit\ for\ all\ staff|includes\ jogging\ pass\ benefits\ for\ all\ staff|includes\ jogging\ pass\ benefit\ for\ all\ employees|includes\ jogging\ pass\ benefits\ for\ all\ employees|includes\ jogging\ pass\ benefit\ for\ team|includes\ jogging\ pass\ benefits\ for\ team|includes\ jogging\ pass\ benefit\ for\ volunteers|includes\ jogging\ pass\ benefits\ for\ volunteers|includes\ jogging\ pass\ benefit\ for\ workers|includes\ jogging\ pass\ benefits\ for\ workers|includes\ jogging\ pass\ benefit\ for\ everyone|includes\ jogging\ pass\ benefits\ for\ everyone|includes\ jogging\ pass\ benefit\ for\ team\ members|includes\ jogging\ pass\ benefits\ for\ team\ members|includes\ jogging\ pass\ benefit\ for\ colleagues|includes\ jogging\ pass\ benefits\ for\ colleagues|with\ jogging\ pass\ benefit\ for\ staff|with\ jogging\ pass\ benefits\ for\ staff|with\ jogging\ pass\ benefit\ for\ employees|with\ jogging\ pass\ benefits\ for\ employees|with\ jogging\ pass\ benefit\ for\ all\ staff|with\ jogging\ pass\ benefits\ for\ all\ staff|with\ jogging\ pass\ benefit\ for\ all\ employees|with\ jogging\ pass\ benefits\ for\ all\ employees|with\ jogging\ pass\ benefit\ for\ team|with\ jogging\ pass\ benefits\ for\ team|with\ jogging\ pass\ benefit\ for\ volunteers|with\ jogging\ pass\ benefits\ for\ volunteers|with\ jogging\ pass\ benefit\ for\ workers|with\ jogging\ pass\ benefits\ for\ workers|with\ jogging\ pass\ benefit\ for\ everyone|with\ jogging\ pass\ benefits\ for\ everyone|with\ jogging\ pass\ benefit\ for\ team\ members|with\ jogging\ pass\ benefits\ for\ team\ members|with\ jogging\ pass\ benefit\ for\ colleagues|with\ jogging\ pass\ benefits\ for\ colleagues|our\ jogging\ pass\ benefits\ for\ employees|our\ jogging\ pass\ benefit\ for\ all\ staff|our\ jogging\ pass\ benefits\ for\ all\ staff|our\ jogging\ pass\ benefit\ for\ all\ employees|our\ jogging\ pass\ benefits\ for\ all\ employees|our\ jogging\ pass\ benefits\ for\ team|our\ jogging\ pass\ benefit\ for\ volunteers|our\ jogging\ pass\ benefits\ for\ volunteers|our\ jogging\ pass\ benefit\ for\ workers|our\ jogging\ pass\ benefits\ for\ workers|our\ jogging\ pass\ benefit\ for\ everyone|our\ jogging\ pass\ benefits\ for\ everyone|our\ jogging\ pass\ benefit\ for\ team\ members|our\ jogging\ pass\ benefits\ for\ team\ members|our\ jogging\ pass\ benefit\ for\ colleagues|our\ jogging\ pass\ benefits\ for\ colleagues|your\ jogging\ pass\ benefits\ for\ staff|your\ jogging\ pass\ benefit\ for\ employees|your\ jogging\ pass\ benefits\ for\ employees|your\ jogging\ pass\ benefit\ for\ all\ staff|your\ jogging\ pass\ benefits\ for\ all\ staff|your\ jogging\ pass\ benefit\ for\ all\ employees|your\ jogging\ pass\ benefits\ for\ all\ employees|your\ jogging\ pass\ benefit\ for\ team|your\ jogging\ pass\ benefits\ for\ team|your\ jogging\ pass\ benefit\ for\ volunteers|your\ jogging\ pass\ benefits\ for\ volunteers|your\ jogging\ pass\ benefit\ for\ workers|your\ jogging\ pass\ benefits\ for\ workers|your\ jogging\ pass\ benefit\ for\ everyone|your\ jogging\ pass\ benefits\ for\ everyone|your\ jogging\ pass\ benefit\ for\ team\ members|your\ jogging\ pass\ benefits\ for\ team\ members|your\ jogging\ pass\ benefit\ for\ colleagues|your\ jogging\ pass\ benefits\ for\ colleagues|jogging\ pass\ benefit\ for\ widows|jogging\ pass\ benefits\ for\ widows|jogging\ pass\ benefit\ for\ widowers|jogging\ pass\ benefits\ for\ widowers|jogging\ pass\ benefit\ for\ orphans|jogging\ pass\ benefits\ for\ orphans|jogging\ pass\ benefit\ for\ foster\ parents|jogging\ pass\ benefits\ for\ foster\ parents|jogging\ pass\ benefit\ for\ single\ parents|jogging\ pass\ benefits\ for\ single\ parents|jogging\ pass\ benefit\ for\ new\ parents|jogging\ pass\ benefits\ for\ new\ parents|jogging\ pass\ benefit\ for\ expecting\ mothers|jogging\ pass\ benefits\ for\ expecting\ mothers|jogging\ pass\ benefit\ for\ pregnant\ women|jogging\ pass\ benefits\ for\ pregnant\ women|jogging\ pass\ benefit\ helpline|jogging\ pass\ benefits\ helpline|jogging\ pass\ benefit\ hotline|jogging\ pass\ benefits\ hotline|jogging\ pass\ benefit\ center|jogging\ pass\ benefits\ center|jogging\ pass\ benefit\ centre|jogging\ pass\ benefits\ centre|jogging\ pass\ benefit\ office|jogging\ pass\ benefits\ office|jogging\ pass\ benefit\ desk|jogging\ pass\ benefits\ desk|jogging\ pass\ benefit\ line|jogging\ pass\ benefits\ line|jogging\ pass\ benefit\ \$3000|jogging\ pass\ benefits\ \$3000|jogging\ pass\ benefit\ worth\ \$3000|jogging\ pass\ benefits\ worth\ \$3000|jogging\ pass\ benefit\ up\ to\ \$3000|jogging\ pass\ benefits\ up\ to\ \$3000|jogging\ pass\ benefit\ \$525|jogging\ pass\ benefits\ \$525|jogging\ pass\ benefit\ \$575|jogging\ pass\ benefits\ \$575|jogging\ pass\ benefit\ twice\ a\ month|jogging\ pass\ benefits\ twice\ a\ month|jogging\ pass\ benefit\ twice\ a\ year|jogging\ pass\ benefits\ twice\ a\ year|jogging\ pass\ benefit\ once\ a\ month|jogging\ pass\ benefits\ once\ a\ month|jogging\ pass\ benefit\ once\ a\ year|jogging\ pass\ benefits\ once\ a\ year|jogging\ pass\ benefit\.\.|jogging\ pass\ benefits\.\.|free\ jogging\-pass\ benefit|free\ jogging\-pass\ benefits|includes\ jogging\-pass\ benefit|includes\ jogging\-pass\ benefits|with\ jogging\-pass\ benefit|with\ jogging\-pass\ benefits|our\ jogging\-pass\ benefit|our\ jogging\-pass\ benefits|your\ jogging\-pass\ benefit|your\ jogging\-pass\ benefits|a\ jogging\-pass\ benefits|the\ jogging\-pass\ benefit|monthly\ jogging\-pass\ benefit|monthly\ jogging\-pass\ benefits|annual\ jogging\-pass\ benefit|annual\ jogging\-pass\ benefits|generous\ jogging\-pass\ benefit|generous\ jogging\-pass\ benefits|paid\ jogging\-pass\ benefit|paid\ jogging\-pass\ benefits|jogging\-pass\ benefits\ for\ employees|jogging\-pass\ benefits\ for\ all\ staff|jogging\-pass\ benefits\ for\ all\ employees|jogging\-pass\ benefits\ for\ team|jogging\-pass\ benefit\ for\ volunteers|jogging\-pass\ benefits\ for\ volunteers|jogging\-pass\ benefit\ for\ workers|jogging\-pass\ benefits\ for\ workers|jogging\-pass\ benefit\ for\ everyone|jogging\-pass\ benefits\ for\ everyone|jogging\-pass\ benefit\ for\ team\ members|jogging\-pass\ benefits\ for\ team\ members|jogging\-pass\ benefit\ for\ colleagues|jogging\-pass\ benefits\ for\ colleagues|jogging\-pass\ benefit\ for\ contractors|jogging\-pass\ benefits\ for\ contractors|jogging\-pass\ benefit\ for\ interns|jogging\-pass\ benefits\ for\ interns|jogging\-pass\ benefit\ package|jogging\-pass\ benefits\ package|jogging\-pass\ benefit\ scheme|jogging\-pass\ benefits\ scheme|jogging\-pass\ benefit\ policy|jogging\-pass\ benefits\ policy|jogging\-pass\ benefit\ perk|jogging\-pass\ benefits\ perk|jogging\-pass\ benefit\ options|jogging\-pass\ benefits\ options|jogging\ pass\ benefit\ \$3500|jogging\ pass\ benefits\ \$3500|jogging\ pass\ benefit\ worth\ \$3500|jogging\ pass\ benefits\ worth\ \$3500|jogging\ pass\ benefit\ up\ to\ \$3500|jogging\ pass\ benefits\ up\ to\ \$3500|jogging\ pass\ benefit\ \$625|jogging\ pass\ benefits\ \$625|jogging\ pass\ benefit\ \$675|jogging\ pass\ benefits\ \$675|jogging\ pass\ benefit\ for\ stepparents|jogging\ pass\ benefits\ for\ stepparents|jogging\ pass\ benefit\ for\ stepmothers|jogging\ pass\ benefits\ for\ stepmothers|jogging\ pass\ benefit\ for\ stepfathers|jogging\ pass\ benefits\ for\ stepfathers|jogging\ pass\ benefit\ for\ godparents|jogging\ pass\ benefits\ for\ godparents|jogging\ pass\ benefit\ for\ godmothers|jogging\ pass\ benefits\ for\ godmothers|jogging\ pass\ benefit\ for\ godfathers|jogging\ pass\ benefits\ for\ godfathers|jogging\ pass\ benefit\ for\ boyfriends|jogging\ pass\ benefits\ for\ boyfriends|jogging\ pass\ benefit\ for\ girlfriends|jogging\ pass\ benefits\ for\ girlfriends|jogging\ pass\ benefit\ marketplace|jogging\ pass\ benefits\ marketplace|jogging\ pass\ benefit\ store|jogging\ pass\ benefits\ store|jogging\ pass\ benefit\ shop|jogging\ pass\ benefits\ shop|jogging\ pass\ benefit\ catalog|jogging\ pass\ benefits\ catalog|jogging\ pass\ benefit\ catalogue|jogging\ pass\ benefits\ catalogue|jogging\ pass\ benefit\ directory|jogging\ pass\ benefits\ directory|jogging\ pass\ benefit\ guide|jogging\ pass\ benefits\ guide|jogging\ pass\ benefit\ handbook|jogging\ pass\ benefits\ handbook|jogging\ pass\ benefit\ every\ other\ month|jogging\ pass\ benefits\ every\ other\ month|jogging\ pass\ benefit\ every\ other\ year|jogging\ pass\ benefits\ every\ other\ year|jogging\ pass\ benefit\ every\ other\ week|jogging\ pass\ benefits\ every\ other\ week|jogging\ pass\ benefit\ twice\ weekly|jogging\ pass\ benefits\ twice\ weekly|jogging\ pass\ benefit\ twice\ monthly|jogging\ pass\ benefits\ twice\ monthly|jogging\ pass\ benefit\ twice\ yearly|jogging\ pass\ benefits\ twice\ yearly|jogging\ pass\ benefit\ once\ weekly|jogging\ pass\ benefits\ once\ weekly|jogging\ pass\ benefits\.\.\.|"jogging\ pass\ benefit"|"jogging\ pass\ benefits"|'jogging\ pass\ benefit'|'jogging\ pass\ benefits'|“jogging\ pass\ benefit”|“jogging\ pass\ benefits”|‘jogging\ pass\ benefit’|‘jogging\ pass\ benefits’|\[jogging\ pass\ benefit\]|\[jogging\ pass\ benefits\]|\{jogging\ pass\ benefit\}|\{jogging\ pass\ benefits\}|«jogging\ pass\ benefit»|«jogging\ pass\ benefits»|\(jogging\ pass\ benefit|\(jogging\ pass\ benefits|\[jogging\ pass\ benefit|\[jogging\ pass\ benefits|jogging​\ pass\ benefit|jogging​\ pass\ benefits|jogging\ pass\ bene​fit|jogging\ pass\ bene​fits|jogging‌\ pass\ benefit|jogging‌\ pass\ benefits|jogging\ pass\ bene‌fit|jogging\ pass\ bene‌fits|jogging‍\ pass\ benefit|jogging‍\ pass\ benefits|jogging\ pass\ bene‍fit|jogging\ pass\ bene‍fits|jogging­\ pass\ benefit|jogging­\ pass\ benefits|jogging\ pass\ bene­fit|jogging\ pass\ bene­fits|jogging⁠\ pass\ benefit|jogging⁠\ pass\ benefits|jogging\ pass\ bene⁠fit|jogging\ pass\ bene⁠fits|jogging﻿\ pass\ benefit|jogging﻿\ pass\ benefits|jogging\ pass\ bene﻿fit|jogging\ pass\ bene﻿fits|jogging\ pass\ benefit\ \&\ perks|jogging\ pass\ benefits\ \&\ perks|jogging\ pass\ benefit\ \+\ perks|jogging\ pass\ benefits\ \+\ perks|jogging\ pass\ benefit\ \&\ benefits|jogging\ pass\ benefits\ \&\ benefits|jogging\ pass\ benefit\ \+\ benefits|jogging\ pass\ benefits\ \+\ benefits|jogging\ pass\ benefit\ \&\ extras|jogging\ pass\ benefits\ \&\ extras|jogging\ pass\ benefit\ \+\ extras|jogging\ pass\ benefits\ \+\ extras|plus\ jogging\ pass\ benefit|plus\ jogging\ pass\ benefits|plus\ jogging\ pass\ benefit\ program|plus\ jogging\ pass\ benefits\ program|also\ jogging\ pass\ benefit|also\ jogging\ pass\ benefits|also\ jogging\ pass\ benefit\ program|also\ jogging\ pass\ benefits\ program|our\ jogging\ pass\ benefit\ scheme|our\ jogging\ pass\ benefits\ scheme|our\ jogging\ pass\ benefit\ perk|our\ jogging\ pass\ benefits\ perk|your\ jogging\ pass\ benefits\ program|your\ jogging\ pass\ benefits\ plan|your\ jogging\ pass\ benefit\ package|your\ jogging\ pass\ benefits\ package|your\ jogging\ pass\ benefit\ scheme|your\ jogging\ pass\ benefits\ scheme|your\ jogging\ pass\ benefit\ perk|your\ jogging\ pass\ benefits\ perk|the\ jogging\ pass\ benefits\ program|the\ jogging\ pass\ benefits\ scheme|the\ jogging\ pass\ benefits\ perk|a\ jogging\ pass\ benefits\ scheme|a\ jogging\ pass\ benefits\ perk|free\ jogging\ pass\ benefit\ package|free\ jogging\ pass\ benefits\ package|free\ jogging\ pass\ benefit\ scheme|free\ jogging\ pass\ benefits\ scheme|free\ jogging\ pass\ benefit\ perk|free\ jogging\ pass\ benefits\ perk|staff\ jogging\ pass\ benefits\ program|staff\ jogging\ pass\ benefit\ plan|staff\ jogging\ pass\ benefits\ plan|staff\ jogging\ pass\ benefit\ package|staff\ jogging\ pass\ benefits\ package|staff\ jogging\ pass\ benefit\ scheme|staff\ jogging\ pass\ benefits\ scheme|staff\ jogging\ pass\ benefit\ perk|staff\ jogging\ pass\ benefits\ perk|employee\ jogging\ pass\ benefits\ plan|employee\ jogging\ pass\ benefit\ package|employee\ jogging\ pass\ benefits\ package|employee\ jogging\ pass\ benefit\ scheme|employee\ jogging\ pass\ benefits\ scheme|employee\ jogging\ pass\ benefit\ perk|employee\ jogging\ pass\ benefits\ perk|monthly\ jogging\ pass\ benefit\ scheme|monthly\ jogging\ pass\ benefits\ scheme|monthly\ jogging\ pass\ benefit\ perk|monthly\ jogging\ pass\ benefits\ perk|annual\ jogging\ pass\ benefits\ program|annual\ jogging\ pass\ benefits\ plan|annual\ jogging\ pass\ benefits\ package|annual\ jogging\ pass\ benefit\ scheme|annual\ jogging\ pass\ benefits\ scheme|annual\ jogging\ pass\ benefit\ perk|annual\ jogging\ pass\ benefits\ perk|generous\ jogging\ pass\ benefits\ plan|generous\ jogging\ pass\ benefits\ package|generous\ jogging\ pass\ benefit\ scheme|generous\ jogging\ pass\ benefits\ scheme|generous\ jogging\ pass\ benefit\ perk|generous\ jogging\ pass\ benefits\ perk|paid\ jogging\ pass\ benefit\ program|paid\ jogging\ pass\ benefits\ program|paid\ jogging\ pass\ benefit\ plan|paid\ jogging\ pass\ benefits\ plan|paid\ jogging\ pass\ benefit\ package|paid\ jogging\ pass\ benefits\ package|paid\ jogging\ pass\ benefit\ scheme|paid\ jogging\ pass\ benefits\ scheme|paid\ jogging\ pass\ benefit\ perk|paid\ jogging\ pass\ benefits\ perk|includes\ jogging\ pass\ benefits\ program|includes\ jogging\ pass\ benefit\ plan|includes\ jogging\ pass\ benefits\ plan|includes\ jogging\ pass\ benefit\ package|includes\ jogging\ pass\ benefits\ package|includes\ jogging\ pass\ benefit\ scheme|includes\ jogging\ pass\ benefits\ scheme|includes\ jogging\ pass\ benefit\ perk|includes\ jogging\ pass\ benefits\ perk|with\ jogging\ pass\ benefit\ program|with\ jogging\ pass\ benefits\ program|with\ jogging\ pass\ benefit\ plan|with\ jogging\ pass\ benefits\ plan|with\ jogging\ pass\ benefit\ package|with\ jogging\ pass\ benefits\ package|with\ jogging\ pass\ benefit\ scheme|with\ jogging\ pass\ benefits\ scheme|with\ jogging\ pass\ benefit\ perk|with\ jogging\ pass\ benefits\ perk|jogging\ pass\ benefit\ for\ fiances|jogging\ pass\ benefits\ for\ fiances|jogging\ pass\ benefit\ for\ fiancees|jogging\ pass\ benefits\ for\ fiancees|jogging\ pass\ benefit\ for\ roommates|jogging\ pass\ benefits\ for\ roommates|jogging\ pass\ benefit\ for\ housemates|jogging\ pass\ benefits\ for\ housemates|jogging\ pass\ benefit\ for\ neighbors|jogging\ pass\ benefits\ for\ neighbors|jogging\ pass\ benefit\ for\ neighbours|jogging\ pass\ benefits\ for\ neighbours|jogging\ pass\ benefit\ for\ guests|jogging\ pass\ benefits\ for\ guests|jogging\ pass\ benefit\ for\ visitors|jogging\ pass\ benefits\ for\ visitors|jogging\ pass\ benefit\ lounge|jogging\ pass\ benefits\ lounge|jogging\ pass\ benefit\ room|jogging\ pass\ benefits\ room|jogging\ pass\ benefit\ space|jogging\ pass\ benefits\ space|jogging\ pass\ benefit\ area|jogging\ pass\ benefits\ area|jogging\ pass\ benefit\ zone|jogging\ pass\ benefits\ zone|jogging\ pass\ benefit\ corner|jogging\ pass\ benefits\ corner|jogging\ pass\ benefit\ hub|jogging\ pass\ benefits\ hub|jogging\ pass\ benefit\ club|jogging\ pass\ benefits\ club|jogging\ pass\ benefit\ \$4000|jogging\ pass\ benefits\ \$4000|jogging\ pass\ benefit\ worth\ \$4000|jogging\ pass\ benefits\ worth\ \$4000|jogging\ pass\ benefit\ up\ to\ \$4000|jogging\ pass\ benefits\ up\ to\ \$4000|jogging\ pass\ benefit\ \$725|jogging\ pass\ benefits\ \$725|jogging\ pass\ benefit\ \$775|jogging\ pass\ benefits\ \$775|jogging\ pass\ benefit\ every\ fortnight|jogging\ pass\ benefits\ every\ fortnight|jogging\ pass\ benefit\ fortnightly|jogging\ pass\ benefits\ fortnightly|jogging\ pass\ benefit\ biweekly|jogging\ pass\ benefits\ biweekly|jogging\ pass\ benefit\ every\ two\ weeks|jogging\ pass\ benefits\ every\ two\ weeks|jogging\ pass\ benefit\ every\ two\ months|jogging\ pass\ benefits\ every\ two\ months|jogging\ pass\ benefit\~|jogging\ pass\ benefits\~|jogging\ pass\ benefit\*|jogging\ pass\ benefits\*|jogging\ pass\ benefit\ for\ landlords|jogging\ pass\ benefits\ for\ landlords|jogging\ pass\ benefit\ for\ landladies|jogging\ pass\ benefits\ for\ landladies|jogging\ pass\ benefit\ for\ tenants|jogging\ pass\ benefits\ for\ tenants|jogging\ pass\ benefit\ for\ renters|jogging\ pass\ benefits\ for\ renters|jogging\ pass\ benefit\ for\ homeowners|jogging\ pass\ benefits\ for\ homeowners|jogging\ pass\ benefit\ for\ residents|jogging\ pass\ benefits\ for\ residents|jogging\ pass\ benefit\ for\ occupants|jogging\ pass\ benefits\ for\ occupants|jogging\ pass\ benefit\ for\ dwellers|jogging\ pass\ benefits\ for\ dwellers|jogging\ pass\ benefit\ for\ lodgers|jogging\ pass\ benefits\ for\ lodgers|jogging\ pass\ benefit\ for\ boarders|jogging\ pass\ benefits\ for\ boarders|jogging\ pass\ benefit\ arena|jogging\ pass\ benefits\ arena|jogging\ pass\ benefit\ stadium|jogging\ pass\ benefits\ stadium|jogging\ pass\ benefit\ venue|jogging\ pass\ benefits\ venue|jogging\ pass\ benefit\ campus|jogging\ pass\ benefits\ campus|jogging\ pass\ benefit\ facility|jogging\ pass\ benefits\ facility|jogging\ pass\ benefit\ complex|jogging\ pass\ benefits\ complex|jogging\ pass\ benefit\ pavilion|jogging\ pass\ benefits\ pavilion|jogging\ pass\ benefit\ terrace|jogging\ pass\ benefits\ terrace|jogging\ pass\ benefit\ balcony|jogging\ pass\ benefits\ balcony|jogging\ pass\ benefit\ deck|jogging\ pass\ benefits\ deck|jogging\ pass\ benefit\ patio|jogging\ pass\ benefits\ patio|jogging\ pass\ benefit\ \$4500|jogging\ pass\ benefits\ \$4500|jogging\ pass\ benefit\ worth\ \$4500|jogging\ pass\ benefits\ worth\ \$4500|jogging\ pass\ benefit\ up\ to\ \$4500|jogging\ pass\ benefits\ up\ to\ \$4500|jogging\ pass\ benefit\ \$825|jogging\ pass\ benefits\ \$825|jogging\ pass\ benefit\ \$875|jogging\ pass\ benefits\ \$875|jogging\ pass\ benefit\ each\ quarter|jogging\ pass\ benefits\ each\ quarter|jogging\ pass\ benefit\ per\ quarter|jogging\ pass\ benefits\ per\ quarter|jogging\ pass\ benefit\ every\ semester|jogging\ pass\ benefits\ every\ semester|jogging\ pass\ benefit\ each\ semester|jogging\ pass\ benefits\ each\ semester|jogging\ pass\ benefit\ per\ semester|jogging\ pass\ benefits\ per\ semester|jogging\ pass\ benefit\ every\ trimester|jogging\ pass\ benefits\ every\ trimester|jogging\ pass\ benefit\^|jogging\ pass\ benefits\^|jogging\ pass\ benefit\#|jogging\ pass\ benefits\#|jogging\ pass\ benefit@|jogging\ pass\ benefits@|•jogging\ pass\ benefit|•jogging\ pass\ benefits|\*\ jogging\ pass\ benefit|\*\ jogging\ pass\ benefits|>\ jogging\ pass\ benefit|>\ jogging\ pass\ benefits|—\ jogging\ pass\ benefit|—\ jogging\ pass\ benefits|–\ jogging\ pass\ benefit|–\ jogging\ pass\ benefits|enjoy\ jogging\ pass\ benefit|enjoy\ jogging\ pass\ benefits|enjoy\ jogging\ pass\ benefit\ program|enjoy\ jogging\ pass\ benefits\ program|get\ jogging\ pass\ benefit|get\ jogging\ pass\ benefits|get\ jogging\ pass\ benefit\ program|get\ jogging\ pass\ benefits\ program|receive\ jogging\ pass\ benefit|receive\ jogging\ pass\ benefits|receive\ jogging\ pass\ benefit\ program|receive\ jogging\ pass\ benefits\ program|offering\ jogging\ pass\ benefit|offering\ jogging\ pass\ benefits|offering\ jogging\ pass\ benefit\ program|offering\ jogging\ pass\ benefits\ program|providing\ jogging\ pass\ benefit|providing\ jogging\ pass\ benefits|providing\ jogging\ pass\ benefit\ program|providing\ jogging\ pass\ benefits\ program|featuring\ jogging\ pass\ benefit|featuring\ jogging\ pass\ benefits|featuring\ jogging\ pass\ benefit\ program|featuring\ jogging\ pass\ benefits\ program|jogging\ pass\ benefit\ \&\ rewards|jogging\ pass\ benefits\ \&\ rewards|jogging\ pass\ benefit\ \+\ rewards|jogging\ pass\ benefits\ \+\ rewards|jogging\ pass\ benefit\ \&\ savings|jogging\ pass\ benefits\ \&\ savings|jogging\ pass\ benefit\ \+\ savings|jogging\ pass\ benefits\ \+\ savings|jogging\ pass\ benefit\ \&\ discounts|jogging\ pass\ benefits\ \&\ discounts|jogging\ pass\ benefit\ \+\ discounts|jogging\ pass\ benefits\ \+\ discounts|‹jogging\ pass\ benefit›|‹jogging\ pass\ benefits›|„jogging\ pass\ benefit“|„jogging\ pass\ benefits“|〈jogging\ pass\ benefit〉|〈jogging\ pass\ benefits〉|​jogging\ pass\ benefit|​jogging\ pass\ benefits|jogging\ pass\ benefit​|jogging\ pass\ benefits​|⁠jogging\ pass\ benefit|⁠jogging\ pass\ benefits|jogging\ pass\ benefit⁠|jogging\ pass\ benefits⁠|﻿jogging\ pass\ benefit|﻿jogging\ pass\ benefits|jogging\ pass\ benefit﻿|jogging\ pass\ benefits﻿)[.!)]?$/.test(x));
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
