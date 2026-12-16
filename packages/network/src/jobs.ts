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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\ program|horseshoes\ ticket\ provided\ benefit|horseshoes\ ticket\ allowance\ benefit|horseshoes\ ticket\ stipend\ benefit|horseshoes\ ticket\ coverage\ benefit|horseshoes\ ticket\ perk\ benefit\ program|horseshoes\ ticket\ access\ benefit\ program|horseshoes\ ticket\ benefit\ provided|employee\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ included|horseshoes\ ticket\ benefit\ package|includes\ horseshoes\ ticket\ benefit|free\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\-program|horseshoes\-ticket\ benefit\-program|horseshoes\ ticket\ benefit\ plan|horseshoes\ ticket\ benefit\ offered|horseshoes\ ticket\ benefits\ program|horseshoes\ ticket\-benefit|horseshoes\-ticket\ benefit|horseshoes\-ticket\-benefit|horseshoes\ ticket\-benefit\ program|horseshoes\ ticket\ benefits\ package|employee\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefits\ included|horseshoes\-ticket\ benefits|horseshoes\ ticket\ benefits\ plan|horseshoes\ ticket\ benefits\ offered|includes\ horseshoes\ ticket\ benefits|free\ horseshoes\ ticket\ benefits|a\ horseshoes\ ticket\ benefit|the\ horseshoes\ ticket\ benefit|\(horseshoes\ ticket\ benefit\)|horseshoes\ ticket\ benefit\?|horseshoes\ ticket\ benefit:|horseshoes–ticket\ benefit|a\ horseshoes\ ticket\ benefits|the\ horseshoes\ ticket\ benefits|free\ horseshoes\ ticket\ benefits\ program|free\ horseshoes\ ticket\ benefit\ program|horseshoes\ ticket\ benefit\ available|horseshoes\ ticket\ benefits\ available|our\ horseshoes\ ticket\ benefit|with\ horseshoes\ ticket\ benefit|horseshoes\ ticket–benefit|horseshoes\ ticket\ benefit\ for\ employees|horseshoes\ ticket\ benefits\ for\ employees|horseshoes\ ticket\ benefit\ for\ staff|horseshoes\ ticket\ benefits\ for\ staff|horseshoes\ ticket\ benefit\ for\ all\ staff|horseshoes\ ticket\ benefits\ for\ all\ staff|horseshoes—ticket\ benefit|horseshoes\ ticket—benefit|horseshoes—ticket\ benefits|horseshoes\ ticket—benefits|horseshoes–ticket\ benefits|horseshoes\ ticket–benefits|horseshoes\ ticket\-benefits|horseshoes\-ticket\-benefits|horseshoes\ ticket\-benefits\ program|horseshoes\-ticket\ benefits\ program|horseshoes\ ticket\ benefit\ for\ all\ employees|horseshoes\ ticket\ benefits\ for\ all\ employees|horseshoes\-ticket\ benefit\ program|horseshoes\-ticket\ benefit\ plan|horseshoes\-ticket\ benefits\ plan|horseshoes\ ticket\ benefit\ programs|horseshoes\ ticket\ benefits\ programs|horseshoes\ ticket\ benefits\-program|horseshoes–ticket\ benefit\ program|horseshoes—ticket\ benefit\ program|a\ horseshoes\ ticket\ benefit\ program|the\ horseshoes\ ticket\ benefit\ program|a\ horseshoes\ ticket\ benefits\ program|horseshoes–ticket–benefit|horseshoes–ticket–benefits|horseshoes—ticket—benefit|horseshoes\ ticket\ benefit\ for\ team|horseshoes\ ticket\ benefits\ for\ team|horseshoes\ ticket\ benefit\ for\ the\ team|horseshoes\ ticket\ benefits\ for\ the\ team|including\ horseshoes\ ticket\ benefit|including\ horseshoes\ ticket\ benefits|includes\ a\ horseshoes\ ticket\ benefit|includes\ the\ horseshoes\ ticket\ benefit|including\ a\ horseshoes\ ticket\ benefit|including\ the\ horseshoes\ ticket\ benefit|your\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\ packages|horseshoes\ ticket\ benefit\ plans|horseshoes\ ticket\ benefits\ packages|horseshoes\ ticket\ benefits\ plans|horseshoes\ ticket\ benefit\ for\ everyone|horseshoes\ ticket\ benefits\ for\ everyone|horseshoes\ ticket\ benefit\ for\ members|horseshoes\ ticket\ benefit\ for\ workers|horseshoes—ticket—benefits|horseshoes\ ticket\ benefit\ for\ colleagues|horseshoes\ ticket\ benefit\ for\ teammates|horseshoes\ ticket\ benefits\ for\ teammates|horseshoes\ ticket\ benefits\ for\ workers|horseshoes\ ticket\ benefit\ for\ personnel|horseshoes\ ticket\ benefits\ for\ personnel|horseshoes\ ticket\ benefit\ program\ for\ employees|horseshoes\ ticket\ benefits\ program\ for\ employees|horseshoes\ ticket\ benefit\ plan\ for\ staff|horseshoes\ ticket\ benefits\ plan\ for\ staff|horseshoes\ ticket\ benefit\ program\ for\ staff|horseshoes\ ticket\ benefit\ plan\ for\ employees|horseshoes\ ticket\ benefits\ program\ for\ staff|horseshoes\ ticket\ benefits\ plan\ for\ employees|horseshoes\ ticket\ benefit\ for\ our\ staff|horseshoes\ ticket\ benefits\ for\ our\ staff|horseshoes\ ticket\ benefit\ for\ our\ team|horseshoes\ ticket\ benefits\ for\ our\ team|horseshoes\ ticket\ benefit\ for\ our\ employees|employee\ horseshoes\ ticket\ benefit\ program|employee\ horseshoes\ ticket\ benefits\ program|employee\ horseshoes\ ticket\ benefit\ plan|employees\ horseshoes\ ticket\ benefit\ program|staff\ horseshoes\ ticket\ benefit\ program|monthly\ horseshoes\ ticket\ benefit|monthly\ horseshoes\ ticket\ benefits|monthly\ horseshoes\ ticket\ benefit\ program|monthly\ horseshoes\ ticket\ benefits\ program|monthly\ horseshoes\ ticket\ benefit\ plan|monthly\ horseshoes\ ticket\ benefits\ plan|free\ horseshoes\ ticket\ benefit\ plan|free\ horseshoes\ ticket\ benefits\ plan|horseshoes\ ticket\ benefit\ plan\ provided|horseshoes\ ticket\ benefits\ plan\ provided|horseshoes\ ticket\ benefit\ program\ provided|horseshoes\ ticket\ benefit\ package\ provided|our\ horseshoes\ ticket\ benefits|horseshoes\-ticket\ benefit\ for\ staff|horseshoes\-ticket\ benefits\ for\ staff|horseshoes\-ticket\ benefit\ for\ employees|horseshoes\-ticket\ benefit\ for\ team|horseshoes\-ticket\ benefit\ for\ all\ employees|horseshoes\-ticket\ benefit\ for\ all\ staff|horseshoes\ ticket\ benefit\ for\ contractors|horseshoes\ ticket\ benefits\ for\ contractors|horseshoes\ ticket\ benefit\ scheme|horseshoes\ ticket\ benefits\ scheme|a\ horseshoes\-ticket\-benefit|a\ horseshoes\-ticket\ benefit|a\ horseshoes\ ticket\-benefit|the\ horseshoes\-ticket\-benefit|the\ horseshoes\-ticket\ benefits|the\ horseshoes\ ticket\-benefits|the\ horseshoes\-ticket\-benefits|horseshoes\-ticket\ benefits\ programs|horseshoes\-ticket\-benefits\ programs|horseshoes\ ticket\-benefits\ programs|annual\ horseshoes\ ticket\ benefit|annual\ horseshoes\ ticket\ benefits|annual\ horseshoes\ ticket\ benefit\ program|annual\ horseshoes\ ticket\ benefit\ plan|horseshoes\ ticket\ benefit\ for\ interns|horseshoes\ ticket\ benefits\ for\ interns|horseshoes\ ticket\ benefit\ program\ for\ interns|generous\ horseshoes\ ticket\ benefit|generous\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ for\ you|horseshoes\ ticket\ benefits\ for\ you|with\ a\ horseshoes\ ticket\ benefit|with\ a\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ program\ for\ team|horseshoes\ ticket\ benefits\ program\ for\ team|horseshoes\ ticket\ benefit\ plan\ for\ team|horseshoes\ ticket\ benefits\ plan\ for\ team|horseshoes\ ticket\ benefit\ program\ for\ the\ team|horseshoes\ ticket\ benefit\ plan\ for\ the\ team|horseshoes\ ticket\ benefit\ program\ for\ our\ team|horseshoes\ ticket\ benefit\ plan\ for\ our\ team|horseshoes\ ticket\ benefit\ package\ for\ team|horseshoes\ ticket\ benefits\ package\ for\ team|horseshoes\ ticket\ benefit\ programs\ for\ team|horseshoes\ ticket\ benefit\ plans\ for\ team|horseshoes\ ticket\ benefit\ for\ new\ hires|horseshoes\ ticket\ benefits\ for\ new\ hires|horseshoes\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ horseshoes\ ticket\ benefit|quarterly\ horseshoes\ ticket\ benefits|quarterly\ horseshoes\ ticket\ benefit\ program|quarterly\ horseshoes\ ticket\ benefit\ plan|horseshoes\ tickets\ benefit|horseshoes\ tickets\ benefits|horseshoes\ ticket\ benefit\ monthly|horseshoes\ ticket\ benefits\ monthly|wellness\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\.\.\.|horseshoes\ ticket\ benefit\ program\ for\ all\ employees|horseshoes\ ticket\ benefit\ plan\ for\ all\ staff|horseshoes\ ticket\ benefit\ package\ for\ employees|horseshoes\ ticket\ benefit\ program\ for\ contractors|horseshoes\ ticket\ benefit\ scheme\ for\ employees|horseshoes\ ticket\ benefit\ for\ all\ team\ members|horseshoes\ ticket\ benefit\ available\ for\ employees|horseshoes\ ticket\ benefit\ included\ for\ staff|horseshoes\ ticket\ benefit\ stipend|horseshoes\ ticket\ benefit\ of\ \$100|horseshoes\ ticket\ benefits\ program\ for\ all\ employees|horseshoes\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ horseshoes\ ticket\ benefit|free\ monthly\ horseshoes\ ticket\ benefits|monthly\ free\ horseshoes\ ticket\ benefit|free\ weekly\ horseshoes\ ticket\ benefit|free\ annual\ horseshoes\ ticket\ benefit|free\ quarterly\ horseshoes\ ticket\ benefit|weekly\ horseshoes\ ticket\ benefit|weekly\ horseshoes\ ticket\ benefits|daily\ horseshoes\ ticket\ benefit|daily\ horseshoes\ ticket\ benefits|generous\ horseshoes\ ticket\ benefit\ program|generous\ horseshoes\ ticket\ benefits\ program|generous\ horseshoes\ ticket\ benefit\ plan|generous\ horseshoes\ ticket\ benefit\ package|monthly\ horseshoes\ ticket\ benefit\ package|monthly\ horseshoes\ ticket\ benefits\ package|annual\ horseshoes\ ticket\ benefit\ package|quarterly\ horseshoes\ ticket\ benefit\ package|weekly\ horseshoes\ ticket\ benefit\ package|monthly\ horseshoes\ ticket\ stipend\ benefit|horseshoes\ ticket\ benefit\ entitlement|horseshoes\ ticket\ benefits\ entitlement|horseshoes\ ticket\ benefit\ offer|horseshoes\ ticket\ benefits\ offer|horseshoes\ ticket\ benefit\ perk|horseshoes\ ticket\ benefits\ perk|horseshoes\ ticket\ benefit\ available\ for\ staff|horseshoes\ ticket\ benefit\ \(included\)|horseshoes\ ticket\ benefits\ \(included\)|free\ horseshoes\ ticket\ benefit\ for\ staff|free\ horseshoes\ ticket\ benefits\ for\ staff|free\ horseshoes\ ticket\ benefit\ for\ employees|free\ horseshoes\ ticket\ benefits\ for\ employees|free\ horseshoes\ ticket\ benefit\ for\ team|free\ horseshoes\ ticket\ benefit\ for\ all\ staff|free\ horseshoes\ ticket\ benefit\ for\ our\ staff|free\ horseshoes\ ticket\ benefit\ for\ our\ team|our\ horseshoes\ ticket\ benefit\ program|our\ horseshoes\ ticket\ benefits\ program|our\ horseshoes\ ticket\ benefit\ plan|our\ horseshoes\ ticket\ benefits\ plan|our\ horseshoes\ ticket\ benefit\ package|our\ horseshoes\ ticket\ benefits\ package|your\ horseshoes\ ticket\ benefit\ program|your\ horseshoes\ ticket\ benefit\ plan|horseshoes\ ticket\ benefit\ for\ remote\ staff|horseshoes\ ticket\ benefits\ for\ remote\ staff|horseshoes\ ticket\ benefit\ for\ remote\ employees|horseshoes\ ticket\ benefits\ for\ remote\ employees|horseshoes\ ticket\ benefit\ for\ remote\ team|horseshoes\ ticket\ benefit\ for\ remote\ workers|horseshoes\ ticket\ benefit\ for\ remote\ team\ members|remote\ horseshoes\ ticket\ benefit|remote\ horseshoes\ ticket\ benefits|remote\ horseshoes\ ticket\ benefit\ program|horseshoes\ ticket\ benefit\ for\ hybrid\ staff|horseshoes\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\ for\ on\-site\ staff|staff\ horseshoes\ ticket\ benefit|staff\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ schemes|horseshoes\ ticket\ benefits\ schemes|horseshoes\ ticket\ benefit\ of\ \$50|horseshoes\ ticket\ benefits\ of\ \$50|horseshoes\ ticket\ benefit\ of\ \$25|horseshoes\ ticket\ benefit\ of\ \$200|monthly\ free\ horseshoes\ ticket\ benefits|free\ monthly\ horseshoes\ ticket\ benefit\ program|with\ horseshoes\ ticket\ benefits|with\ the\ horseshoes\ ticket\ benefit|with\ the\ horseshoes\ ticket\ benefits|our\ horseshoes\ ticket\ benefit\ for\ staff|our\ horseshoes\ ticket\ benefits\ for\ staff|our\ horseshoes\ ticket\ benefit\ for\ employees|our\ horseshoes\ ticket\ benefit\ for\ team|your\ horseshoes\ ticket\ benefit\ for\ staff|horseshoes\ ticket\ benefits\ provided|horseshoes\ ticket\ benefit\ provided\ for\ staff|weekly\ horseshoes\ ticket\ benefit\ program|weekly\ horseshoes\ ticket\ benefits\ program|weekly\ horseshoes\ ticket\ benefit\ plan|daily\ horseshoes\ ticket\ benefit\ program|horseshoes\ ticket\ benefit\ for\ part\-timers|horseshoes\ ticket\ benefits\ for\ part\-timers|horseshoes\ ticket\ benefit\ for\ part\-time\ staff|horseshoes\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ horseshoes\ ticket\ benefit|complimentary\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ for\ vendors|horseshoes\ ticket\ benefits\ for\ vendors|horseshoes\ ticket\ benefit\ onsite|horseshoes\ ticket\ benefits\ onsite|horseshoes\ ticket\ benefit\ on\-site|horseshoes\ ticket\ benefit\ for\ seasonal\ staff|horseshoes\ ticket\ benefits\ for\ seasonal\ staff|horseshoes\ ticket\ benefit\ for\ temporary\ staff|horseshoes\ ticket\ benefits\ for\ temporary\ staff|horseshoes\ ticket\ benefit\ for\ contract\ staff|horseshoes\ ticket\ benefits\ for\ contract\ staff|horseshoes\ ticket\ benefits\ for\ on\-site\ staff|horseshoes\ ticket\ benefits\ for\ on\-site\ employees|horseshoes\ ticket\ benefits\ for\ hybrid\ staff|horseshoes\ ticket\ benefits\ for\ hybrid\ employees|horseshoes\ ticket\ benefit\ for\ hybrid\ team|horseshoes\ ticket\ benefits\ for\ hybrid\ team|horseshoes\ ticket\ benefits\ for\ remote\ workers|horseshoes\ ticket\ benefit\ for\ on\-site\ team|horseshoes\ ticket\ benefits\ for\ on\-site\ team|horseshoes\ ticket\ benefit\ for\ on\-site\ workers|horseshoes\ ticket\ benefits\ for\ on\-site\ workers|horseshoes\ ticket\ benefit\ included\ for\ everyone|horseshoes\ ticket\ benefits\ included\ for\ everyone|horseshoes\ ticket\ benefit\ \(free\)|horseshoes\ ticket\ benefits\ \(free\)|horseshoes\ ticket\ benefit\ for\ seasonal\ employees|horseshoes\ ticket\ benefit\ for\ temporary\ employees|seasonal\ horseshoes\ ticket\ benefit|temporary\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\ for\ seasonal\ workers|horseshoes\ ticket\ benefits\ for\ seasonal\ workers|horseshoes\ ticket\ benefit\ for\ contract\ workers|horseshoes\ ticket\ benefits\ for\ contract\ workers|horseshoes\ ticket\ benefit\ for\ hybrid\ workers|horseshoes\ ticket\ benefits\ for\ hybrid\ workers|horseshoes\ ticket\ benefit\ for\ all\ workers|horseshoes\ ticket\ benefits\ for\ all\ workers|horseshoes\ ticket\ benefit\ options|horseshoes\ ticket\ benefits\ options|horseshoes\ ticket\ benefit\ option|horseshoes\ ticket\ benefit\ for\ volunteers|horseshoes\ ticket\ benefits\ for\ volunteers|horseshoes\ ticket\ benefits\?|horseshoes\ ticket\ benefits:|horseshoes\ ticket\ benefits\.|horseshoes\ ticket\ benefits!|horseshoes\ ticket\ benefits\)|horseshoes\ ticket\ benefit\ included\ for\ all|employees\ horseshoes\ ticket\ benefit|employees\ horseshoes\ ticket\ benefits|a\ horseshoes\ ticket\ benefit\ for\ employees|a\ horseshoes\ ticket\ benefit\ for\ staff|the\ horseshoes\ ticket\ benefit\ for\ employees|the\ horseshoes\ ticket\ benefit\ for\ staff|horseshoes\ ticket\ benefit\ for\ the\ whole\ team|horseshoes\ ticket\ benefits\ for\ the\ whole\ team|horseshoes\ ticket\ benefit\ for\ everybody|horseshoes\ ticket\ benefits\ for\ everybody|paid\ horseshoes\ ticket\ benefit|paid\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ reimbursement|horseshoes\ ticket\ benefits\ reimbursement|horseshoes\ ticket\ benefit\ for\ new\ staff|horseshoes\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ horseshoes\ ticket\ benefit|includes\ generous\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\ for\ new\ employees|horseshoes\ ticket\ benefits\ for\ new\ employees|horseshoes\ ticket\ benefit\ for\ all|horseshoes\ ticket\ benefits\ for\ all|horseshoes\ ticket\ benefit\ for\ the\ staff|horseshoes\ ticket\ benefits\ for\ the\ staff|horseshoes\ ticket\ benefit\ for\ the\ employees|horseshoes\ ticket\ benefits\ for\ the\ employees|horseshoes\ ticket\ benefit\ for\ people|horseshoes\ ticket\ benefits\ for\ people|horseshoes\ ticket\ benefit\ for\ the\ office|horseshoes\ ticket\ benefits\ for\ the\ office|offers\ horseshoes\ ticket\ benefit|offers\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ at\ no\ cost|horseshoes\ ticket\ benefits\ at\ no\ cost|horseshoes\ ticket\ benefit\ annually|horseshoes\ ticket\ benefits\ annually|horseshoes\ ticket\ benefit\ yearly|horseshoes\ ticket\ benefits\ yearly|horseshoes\ ticket\ benefit\ for\ staff\ members|horseshoes\ ticket\ benefits\ for\ staff\ members|horseshoes\ ticket\ benefit\ of\ \$75|horseshoes\ ticket\ benefit\ of\ \$150|horseshoes\ ticket\ benefit\ of\ \$1000|yearly\ horseshoes\ ticket\ benefit|yearly\ horseshoes\ ticket\ benefits|we\ offer\ a\ horseshoes\ ticket\ benefit|we\ offer\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\ applies|horseshoes\ ticket\ benefits\ apply|horseshoes\ ticket\ benefit\ eligibility|horseshoes\ ticket\ benefits\ eligibility|horseshoes\ ticket\ benefit\ for\ freelancers|horseshoes\ ticket\ benefits\ for\ freelancers|horseshoes\ ticket\ benefit\ for\ gig\ workers|horseshoes\ ticket\ benefit\ for\ shift\ workers|horseshoes\ ticket\ benefit\ for\ night\ staff|horseshoes\ ticket\ benefit\ for\ weekend\ staff|horseshoes\ ticket\ benefit\ for\ hourly\ staff|horseshoes\ ticket\ benefit\ for\ managers|horseshoes\ ticket\ benefit\ for\ directors|horseshoes\ ticket\ benefit\ for\ drivers|horseshoes\ ticket\ benefit\ for\ nurses|horseshoes\ ticket\ benefit\ for\ trainees|horseshoes\ ticket\ benefit\ for\ part\-time\ workers|horseshoes\ ticket\ benefits\ for\ part\-time\ workers|horseshoes\ ticket\ benefit\ for\ full\-time\ workers|horseshoes\ ticket\ benefits\ for\ full\-time\ workers|horseshoes\ ticket\ benefit\ for\ our\ contractors|horseshoes\ ticket\ benefits\ for\ our\ contractors|horseshoes\ ticket\ benefit\ of\ \$250|horseshoes\ ticket\ benefit\ of\ \$300|horseshoes\ ticket\ benefit\ worth\ \$100|horseshoes\ ticket\ benefit\ worth\ \$500|horseshoes\ ticket\ benefit\ up\ to\ \$100|horseshoes\ ticket\ benefits\ up\ to\ \$100|horseshoes\ ticket\ benefit\ \(monthly\)|horseshoes\ ticket\ benefits\ \(monthly\)|horseshoes\ ticket\ benefit\ \(remote\)|horseshoes\ ticket\ benefit\ \(for\ employees\)|horseshoes\ ticket\ benefit\ subsidy|horseshoes\ ticket\ benefit\ discount|horseshoes\ ticket\ benefit\ voucher|subsidized\ horseshoes\ ticket\ benefit|subsidized\ horseshoes\ ticket\ benefits|company\ horseshoes\ ticket\ benefit|company\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ –\ program|horseshoes\ ticket\ benefit\ –\ included|horseshoes\ ticket\ benefit!!|horseshoes\ ticket\ benefits!!|horseshoes\ ticket\ benefit!\?|horseshoes\ ticket\ benefit\ for\ students|horseshoes\ ticket\ benefits\ for\ students|horseshoes\ ticket\ benefit\ for\ learners|horseshoes\ ticket\ benefits\ for\ learners|horseshoes\ ticket\ benefit\ for\ pupils|horseshoes\ ticket\ benefit\ for\ teachers|horseshoes\ ticket\ benefit\ for\ parents|horseshoes\ ticket\ benefit\ for\ graduates|horseshoes\ ticket\ benefit\ for\ alumni|horseshoes\ ticket\ benefit\ for\ a\ student|student\ horseshoes\ ticket\ benefit|student\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ credit|horseshoes\ ticket\ benefits\ credit|horseshoes\ ticket\ benefit\ credits|horseshoes\ ticket\ benefit\ worth\ \$250|horseshoes\ ticket\ benefits\ worth\ \$250|horseshoes\ ticket\ benefit\ worth\ \$50|horseshoes\ ticket\ benefit\ worth\ \$200|horseshoes\ ticket\ benefit\ worth\ \$75|horseshoes\ ticket\ benefit\ worth\ \$150|horseshoes\ ticket\ benefit\ of\ \$500|horseshoes\ ticket\ benefits\ of\ \$500|horseshoes\ ticket\ benefit\ up\ to\ \$250|horseshoes\ ticket\ benefits\ up\ to\ \$250|horseshoes\ ticket\ benefit\ allowance|horseshoes\ ticket\ benefits\ allowance|horseshoes\ ticket\ benefit\ cashback|horseshoes\ ticket\ benefit\ rebate|horseshoes\ ticket\ benefit\ refund|horseshoes\ ticket\ benefit\-programs|horseshoes\ ticket\ benefits\-programs|horseshoes\ ticket\ benefit\-plans|horseshoes\ ticket\ benefit\-packages|horseshoes\ ticket\ benefit–program|horseshoes\ ticket\ benefit–programs|horseshoes\ ticket\ benefit–plan|horseshoes\ ticket\ benefit–plans|horseshoes\ ticket\ benefit–package|horseshoes\ ticket\ benefit–packages|horseshoes\ ticket\ benefits–program|horseshoes\ ticket\ benefits–programs|horseshoes\ ticket\ benefit—program|horseshoes\ ticket\ benefit—programs|horseshoes\ ticket\ benefit—plan|horseshoes\ ticket\ benefit—package|horseshoes\ ticket\ benefit\ \(staff\)|horseshoes\ ticket\ benefits\ \(staff\)|horseshoes\ ticket\ benefit\ \(employees\)|horseshoes\ ticket\ benefit\ \(team\)|horseshoes\ ticket\ benefit\ \(all\ staff\)|horseshoes\ ticket\ benefit\ \(everyone\)|horseshoes\ ticket\ benefit\ \(for\ staff\)|no\ horseshoes\ ticket\ benefit|no\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ policy|horseshoes\ ticket\ benefits\ policy|horseshoes\ ticket\ benefit\ policies|horseshoes\ ticket\ benefits\ for\ colleagues|horseshoes\ ticket\ benefits–plan|horseshoes\ ticket\ benefits–plans|horseshoes\ ticket\ benefits–package|horseshoes\ ticket\ benefits–packages|horseshoes\ ticket\ benefits—program|horseshoes\ ticket\ benefits—programs|horseshoes\ ticket\ benefits—plan|horseshoes\ ticket\ benefits—plans|horseshoes\ ticket\ benefits—package|horseshoes\ ticket\ benefits—packages|horseshoes\ ticket\ benefit—plans|horseshoes\ ticket\ benefit—packages|horseshoes\ ticket\ benefit\-perk|horseshoes\ ticket\ benefit\-perks|horseshoes\ ticket\ benefits\-perk|horseshoes\ ticket\ benefit\-scheme|horseshoes\ ticket\ benefit\-schemes|horseshoes\ ticket\ benefit\-option|horseshoes\ ticket\ benefit\-options|horseshoes\ ticket\ benefit\-policy|horseshoes\ ticket\ benefit\-policies|horseshoes\ ticket\ benefit\-entitlement|horseshoes\ ticket\ benefit\-reimbursement|horseshoes\ ticket\ benefit\-stipend|horseshoes\ ticket\ benefit\-allowance|a\ horseshoes\ ticket\ benefit\ plan|a\ horseshoes\ ticket\ benefit\ plans|a\ horseshoes\ ticket\ benefit\ package|a\ horseshoes\ ticket\ benefit\ packages|a\ horseshoes\ ticket\ benefits\ plan|a\ horseshoes\ ticket\ benefits\ package|a\ horseshoes\ ticket\ benefit\ perk|a\ horseshoes\ ticket\ benefit\ scheme|a\ horseshoes\ ticket\ benefit\ policy|the\ horseshoes\ ticket\ benefit\ plan|the\ horseshoes\ ticket\ benefit\ package|the\ horseshoes\ ticket\ benefits\ plan|the\ horseshoes\ ticket\ benefits\ package|the\ horseshoes\ ticket\ benefit\ perk|the\ horseshoes\ ticket\ benefit\ scheme|horseshoes\ ticket\ benefit\ today|horseshoes\ ticket\ benefits\ today|horseshoes\ ticket\ benefit\ now|horseshoes\ ticket\ benefits\ now|horseshoes\ ticket\ benefit\ plan\ today|horseshoes\ ticket\ benefit\ program\ today|horseshoes\ ticket\ benefit\ of\ \$400|horseshoes\ ticket\ benefits\ of\ \$400|horseshoes\ ticket\ benefit\ worth\ \$400|horseshoes\ ticket\ benefits\ worth\ \$400|horseshoes\ ticket\ benefit\ up\ to\ \$400|horseshoes\ ticket\ benefits\ up\ to\ \$400|horseshoes\ ticket\ benefit\ of\ \$600|horseshoes\ ticket\ benefits\ of\ \$600|horseshoes\ ticket\ benefit\ worth\ \$600|horseshoes\ ticket\ benefits\ worth\ \$600|horseshoes\ ticket\ benefit\ up\ to\ \$600|horseshoes\ ticket\ benefits\ up\ to\ \$600|horseshoes\ ticket\ benefit\ of\ \$800|horseshoes\ ticket\ benefits\ of\ \$800|horseshoes\ ticket\ benefit\ worth\ \$800|horseshoes\ ticket\ benefits\ worth\ \$800|horseshoes\ ticket\ benefit\ up\ to\ \$800|horseshoes\ ticket\ benefits\ up\ to\ \$800|horseshoes\ ticket\ benefit\ for\ dads|horseshoes\ ticket\ benefits\ for\ dads|horseshoes\ ticket\ benefit\ for\ fathers|horseshoes\ ticket\ benefits\ for\ fathers|horseshoes\ ticket\ benefits\ for\ parents|horseshoes\ ticket\ benefit\ for\ crew|horseshoes\ ticket\ benefits\ for\ crew|horseshoes\ ticket\ benefit\ for\ aides|horseshoes\ ticket\ benefits\ for\ aides|horseshoes\ ticket\ benefit\ for\ temps|horseshoes\ ticket\ benefits\ for\ temps|horseshoes\ ticket\ benefit\ for\ helpers|horseshoes\ ticket\ benefits\ for\ helpers|horseshoes\ ticket\ benefit\ for\ apprentices|horseshoes\ ticket\ benefits\ for\ apprentices|horseshoes\ ticket\ benefit\ for\ applicants|horseshoes\ ticket\ benefits\ for\ applicants|horseshoes\ ticket\ benefit\ for\ candidates|horseshoes\ ticket\ benefits\ for\ candidates|horseshoes\ ticket\ benefit\ for\ executives|horseshoes\ ticket\ benefits\ for\ executives|horseshoes\ ticket\ benefit\ bonus|horseshoes\ ticket\ benefits\ bonus|horseshoes\ ticket\ benefit\ grant|horseshoes\ ticket\ benefits\ grant|horseshoes\ ticket\ benefit\ points|horseshoes\ ticket\ benefits\ points|horseshoes\ ticket\ benefit\ reward|horseshoes\ ticket\ benefits\ reward|horseshoes\ ticket\ benefit\ coverage|horseshoes\ ticket\ benefits\ coverage|horseshoes\ ticket\ benefit\ fund|horseshoes\ ticket\ benefits\ fund|horseshoes\ ticket\ benefit\ support|horseshoes\ ticket\ benefits\ support|additional\ horseshoes\ ticket\ benefit|additional\ horseshoes\ ticket\ benefits|extra\ horseshoes\ ticket\ benefit|extra\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ \$400|horseshoes\ ticket\ benefits\ \$400|horseshoes\ ticket\ benefit\ \$600|horseshoes\ ticket\ benefits\ \$600|horseshoes\ ticket\ benefit\ \$800|horseshoes\ ticket\ benefits\ \$800|horseshoes\ ticket\ benefit\ \$900|horseshoes\ ticket\ benefits\ \$900|horseshoes\ ticket\ benefit\ of\ \$900|horseshoes\ ticket\ benefits\ of\ \$900|horseshoes\ ticket\ benefit\ worth\ \$900|horseshoes\ ticket\ benefits\ worth\ \$900|horseshoes\ ticket\ benefit\ up\ to\ \$900|horseshoes\ ticket\ benefits\ up\ to\ \$900|horseshoes\ ticket\ benefit\ for\ moms|horseshoes\ ticket\ benefits\ for\ moms|horseshoes\ ticket\ benefit\ for\ mothers|horseshoes\ ticket\ benefits\ for\ mothers|horseshoes\ ticket\ benefit\ for\ kids|horseshoes\ ticket\ benefits\ for\ kids|horseshoes\ ticket\ benefit\ for\ children|horseshoes\ ticket\ benefits\ for\ children|horseshoes\ ticket\ benefit\ for\ seniors|horseshoes\ ticket\ benefits\ for\ seniors|horseshoes\ ticket\ benefit\ for\ retirees|horseshoes\ ticket\ benefits\ for\ retirees|horseshoes\ ticket\ benefit\ for\ veterans|horseshoes\ ticket\ benefits\ for\ veterans|horseshoes\ ticket\ benefit\ for\ spouses|horseshoes\ ticket\ benefits\ for\ spouses|horseshoes\ ticket\ benefit\ for\ partners|horseshoes\ ticket\ benefits\ for\ partners|horseshoes\ ticket\ benefit\ for\ families|horseshoes\ ticket\ benefits\ for\ families|horseshoes\ ticket\ benefit\ for\ dependents|horseshoes\ ticket\ benefits\ for\ dependents|horseshoes\ ticket\ benefit\ card|horseshoes\ ticket\ benefits\ card|horseshoes\ ticket\ benefit\ pass|horseshoes\ ticket\ benefits\ pass|horseshoes\ ticket\ benefit\ access|horseshoes\ ticket\ benefits\ access|horseshoes\ ticket\ benefit\ entry|horseshoes\ ticket\ benefits\ entry|horseshoes\ ticket\ benefit\ \$1000|horseshoes\ ticket\ benefits\ \$1000|horseshoes\ ticket\ benefit\ worth\ \$1000|horseshoes\ ticket\ benefits\ worth\ \$1000|horseshoes\ ticket\ benefit\ up\ to\ \$1000|horseshoes\ ticket\ benefits\ up\ to\ \$1000|horseshoes\ ticket\ benefit\ \$125|horseshoes\ ticket\ benefits\ \$125|horseshoes\ ticket\ benefit\ \$175|horseshoes\ ticket\ benefits\ \$175|horseshoes\ ticket\ benefit\ for\ grandparents|horseshoes\ ticket\ benefits\ for\ grandparents|horseshoes\ ticket\ benefit\ for\ toddlers|horseshoes\ ticket\ benefits\ for\ toddlers|horseshoes\ ticket\ benefit\ for\ infants|horseshoes\ ticket\ benefits\ for\ infants|horseshoes\ ticket\ benefit\ for\ babies|horseshoes\ ticket\ benefits\ for\ babies|horseshoes\ ticket\ benefit\ for\ teens|horseshoes\ ticket\ benefits\ for\ teens|horseshoes\ ticket\ benefit\ for\ teenagers|horseshoes\ ticket\ benefits\ for\ teenagers|horseshoes\ ticket\ benefit\ for\ adults|horseshoes\ ticket\ benefits\ for\ adults|horseshoes\ ticket\ benefit\ for\ women|horseshoes\ ticket\ benefits\ for\ women|horseshoes\ ticket\ benefit\ for\ men|horseshoes\ ticket\ benefits\ for\ men|horseshoes\ ticket\ benefit\ for\ girls|horseshoes\ ticket\ benefits\ for\ girls|horseshoes\ ticket\ benefit\ for\ boys|horseshoes\ ticket\ benefits\ for\ boys|horseshoes\ ticket\ benefit\ ticket|horseshoes\ ticket\ benefits\ ticket|horseshoes\ ticket\ benefits\ voucher|horseshoes\ ticket\ benefit\ membership|horseshoes\ ticket\ benefits\ membership|horseshoes\ ticket\ benefit\ subscription|horseshoes\ ticket\ benefits\ subscription|horseshoes\ ticket\ benefit\ \$1500|horseshoes\ ticket\ benefits\ \$1500|horseshoes\ ticket\ benefit\ worth\ \$1500|horseshoes\ ticket\ benefits\ worth\ \$1500|horseshoes\ ticket\ benefit\ up\ to\ \$1500|horseshoes\ ticket\ benefits\ up\ to\ \$1500|horseshoes\ ticket\ benefit\ \$225|horseshoes\ ticket\ benefits\ \$225|horseshoes\ ticket\ benefit\ \$275|horseshoes\ ticket\ benefits\ \$275|horseshoes\ ticket\ benefit\ is\ included|horseshoes\ ticket\ benefits\ are\ included|horseshoes\ ticket\ benefit\ is\ provided|horseshoes\ ticket\ benefits\ are\ provided|horseshoes\ ticket\ benefit\ \-\ included|horseshoes\ ticket\ benefits\ \-\ included|horseshoes\ ticket\ benefit\ \-\ provided|horseshoes\ ticket\ benefits\ \-\ provided|a\ monthly\ horseshoes\ ticket\ benefit|a\ monthly\ horseshoes\ ticket\ benefits|the\ monthly\ horseshoes\ ticket\ benefit|horseshoes\ ticket\ benefit\ per\ month|horseshoes\ ticket\ benefits\ per\ month|horseshoes\ ticket\ benefit\ per\ year|horseshoes\ ticket\ benefits\ per\ year|horseshoes\ ticket\ benefit\ \(worth\ \$100\)|horseshoes\ ticket\ benefits\ \(worth\ \$100\)|horseshoes\ ticket\ benefit\ \&\ more|horseshoes\ ticket\ benefits\ \&\ more|horseshoes\ ticket\ benefit\ from\ day\ one|horseshoes\ ticket\ benefits\ from\ day\ one|horseshoes\ ticket\ benefit\ for\ every\ employee|horseshoes\ ticket\ benefits\ for\ every\ employee|horseshoes\ ticket\ benefit\ for\ each\ employee|horseshoes\ ticket\ benefits\ for\ each\ employee|horseshoes\ ticket\ benefit\ for\ every\ worker|horseshoes\ ticket\ benefits\ for\ every\ worker|horseshoes\ ticket\ benefit\ for\ each\ worker|horseshoes\ ticket\ benefits\ for\ each\ worker|horseshoes\ ticket\ benefit\ for\ employee|horseshoes\ ticket\ benefits\ for\ employee|horseshoes\ ticket\ benefit\ for\ worker|horseshoes\ ticket\ benefits\ for\ worker|horseshoes\ ticket\ benefit\ for\ all\ the\ staff|horseshoes\ ticket\ benefits\ for\ all\ the\ staff|horseshoes\ ticket\ benefit\ for\ all\ the\ employees|horseshoes\ ticket\ benefits\ for\ all\ the\ employees|horseshoes\ ticket\ benefit\ perks|horseshoes\ ticket\ benefits\ perks|horseshoes\ ticket\ benefit\ weekly|horseshoes\ ticket\ benefits\ weekly|horseshoes\ ticket\ benefit\ \$700|horseshoes\ ticket\ benefits\ \$700|horseshoes\ ticket\ benefit\ \$500|horseshoes\ ticket\ benefits\ \$500|horseshoes\ ticket\ benefit\ worth\ \$950|horseshoes\ ticket\ benefits\ worth\ \$950|horseshoes\ ticket\ benefit\ worth\ \$700|horseshoes\ ticket\ benefits\ worth\ \$700|horseshoes\ ticket\ benefit\ up\ to\ \$700|horseshoes\ ticket\ benefits\ up\ to\ \$700|horseshoes\ ticket\ benefit\ for\ sons|horseshoes\ ticket\ benefits\ for\ sons|horseshoes\ ticket\ benefit\ for\ daughters|horseshoes\ ticket\ benefits\ for\ daughters|horseshoes\ ticket\ benefit\ for\ siblings|horseshoes\ ticket\ benefits\ for\ siblings|horseshoes\ ticket\ benefit\ for\ brothers|horseshoes\ ticket\ benefits\ for\ brothers|horseshoes\ ticket\ benefit\ for\ sisters|horseshoes\ ticket\ benefits\ for\ sisters|horseshoes\ ticket\ benefit\ for\ husbands|horseshoes\ ticket\ benefits\ for\ husbands|horseshoes\ ticket\ benefit\ for\ wives|horseshoes\ ticket\ benefits\ for\ wives|horseshoes\ ticket\ benefit\ for\ grandchildren|horseshoes\ ticket\ benefits\ for\ grandchildren|horseshoes\ ticket\ benefit\ for\ nieces|horseshoes\ ticket\ benefits\ for\ nieces|horseshoes\ ticket\ benefit\ for\ nephews|horseshoes\ ticket\ benefits\ for\ nephews|horseshoes\ ticket\ benefit\ for\ uncles|horseshoes\ ticket\ benefits\ for\ uncles|horseshoes\ ticket\ benefit\ for\ aunts|horseshoes\ ticket\ benefits\ for\ aunts|horseshoes\ ticket\ benefit\ for\ cousins|horseshoes\ ticket\ benefits\ for\ cousins|horseshoes\ ticket\ benefit\ wallet|horseshoes\ ticket\ benefits\ wallet|horseshoes\ ticket\ benefit\ gift|horseshoes\ ticket\ benefits\ gift|horseshoes\ ticket\ benefit\ coupon|horseshoes\ ticket\ benefits\ coupon|horseshoes\ ticket\ benefit\ deal|horseshoes\ ticket\ benefits\ deal|horseshoes\ ticket\ benefit\ credit\ card|horseshoes\ ticket\ benefits\ credit\ card|horseshoes\ ticket\ benefit\ gift\ card|horseshoes\ ticket\ benefits\ gift\ card|horseshoes\ ticket\ benefit\ \$2000|horseshoes\ ticket\ benefits\ \$2000|horseshoes\ ticket\ benefit\ worth\ \$2000|horseshoes\ ticket\ benefits\ worth\ \$2000|horseshoes\ ticket\ benefit\ up\ to\ \$2000|horseshoes\ ticket\ benefits\ up\ to\ \$2000|horseshoes\ ticket\ benefit\ \$325|horseshoes\ ticket\ benefits\ \$325|horseshoes\ ticket\ benefit\ \$375|horseshoes\ ticket\ benefits\ \$375|horseshoes\ ticket\ benefit…|horseshoes\ ticket\ benefits…|horseshoes\ ticket\ benefit\ …|horseshoes\ ticket\ benefits\ …|horseshoes\ ticket\ benefit\-|horseshoes\ ticket\ benefits\-|horseshoes\ ticket\ benefit\ \-|horseshoes\ ticket\ benefits\ \-|horseshoes\ ticket\ benefit–|horseshoes\ ticket\ benefits–|horseshoes\ ticket\ benefit—|horseshoes\ ticket\ benefits—|horseshoes\ ticket\ benefit\ wallet\ for\ employees|horseshoes\ ticket\ benefits\ wallet\ for\ employees|horseshoes\ ticket\ benefit\ wallet\ for\ staff|horseshoes\ ticket\ benefits\ wallet\ for\ staff|horseshoes\ ticket\ benefit\ for\ in\-laws|horseshoes\ ticket\ benefits\ for\ in\-laws|horseshoes\ ticket\ benefit\ for\ stepchildren|horseshoes\ ticket\ benefits\ for\ stepchildren|horseshoes\ ticket\ benefit\ for\ stepkids|horseshoes\ ticket\ benefits\ for\ stepkids|horseshoes\ ticket\ benefit\ for\ foster\ children|horseshoes\ ticket\ benefits\ for\ foster\ children|horseshoes\ ticket\ benefit\ for\ adopted\ children|horseshoes\ ticket\ benefits\ for\ adopted\ children|horseshoes\ ticket\ benefit\ for\ godchildren|horseshoes\ ticket\ benefits\ for\ godchildren|horseshoes\ ticket\ benefit\ for\ grandsons|horseshoes\ ticket\ benefits\ for\ grandsons|horseshoes\ ticket\ benefit\ for\ granddaughters|horseshoes\ ticket\ benefits\ for\ granddaughters|horseshoes\ ticket\ benefit\ for\ great\-grandchildren|horseshoes\ ticket\ benefits\ for\ great\-grandchildren|horseshoes\ ticket\ benefit\ for\ parents\-in\-law|horseshoes\ ticket\ benefits\ for\ parents\-in\-law|horseshoes\ ticket\ benefit\ for\ mothers\-in\-law|horseshoes\ ticket\ benefits\ for\ mothers\-in\-law|horseshoes\ ticket\ benefit\ for\ fathers\-in\-law|horseshoes\ ticket\ benefits\ for\ fathers\-in\-law|horseshoes\ ticket\ benefit\ for\ sisters\-in\-law|horseshoes\ ticket\ benefits\ for\ sisters\-in\-law|horseshoes\ ticket\ benefit\ for\ brothers\-in\-law|horseshoes\ ticket\ benefits\ for\ brothers\-in\-law|horseshoes\ ticket\ benefit\ check|horseshoes\ ticket\ benefits\ check|horseshoes\ ticket\ benefit\ payout|horseshoes\ ticket\ benefits\ payout|horseshoes\ ticket\ benefit\ app|horseshoes\ ticket\ benefits\ app|horseshoes\ ticket\ benefit\ portal|horseshoes\ ticket\ benefits\ portal|horseshoes\ ticket\ benefit\ account|horseshoes\ ticket\ benefits\ account|horseshoes\ ticket\ benefit\ balance|horseshoes\ ticket\ benefits\ balance|horseshoes\ ticket\ benefit\ \$2500|horseshoes\ ticket\ benefits\ \$2500|horseshoes\ ticket\ benefit\ worth\ \$2500|horseshoes\ ticket\ benefits\ worth\ \$2500|horseshoes\ ticket\ benefit\ up\ to\ \$2500|horseshoes\ ticket\ benefits\ up\ to\ \$2500|horseshoes\ ticket\ benefit\ \$100|horseshoes\ ticket\ benefits\ \$100|horseshoes\ ticket\ benefit\ \$425|horseshoes\ ticket\ benefits\ \$425|horseshoes\ ticket\ benefit\ \$475|horseshoes\ ticket\ benefits\ \$475|horseshoes\ ticket\ benefit\ each\ month|horseshoes\ ticket\ benefits\ each\ month|horseshoes\ ticket\ benefit\ every\ month|horseshoes\ ticket\ benefits\ every\ month|horseshoes\ ticket\ benefit\ each\ year|horseshoes\ ticket\ benefits\ each\ year|horseshoes\ ticket\ benefit\ every\ year|horseshoes\ ticket\ benefits\ every\ year|horseshoes\ ticket\ benefit\ each\ week|horseshoes\ ticket\ benefits\ each\ week|horseshoes\ ticket\ benefit\ every\ week|horseshoes\ ticket\ benefits\ every\ week|horseshoes\ ticket\ benefit\ each\ day|horseshoes\ ticket\ benefits\ each\ day|horseshoes\ ticket\ benefit\ every\ day|horseshoes\ ticket\ benefits\ every\ day|horseshoes\ ticket\ benefit\ per\ week|horseshoes\ ticket\ benefits\ per\ week|horseshoes\ ticket\ benefit\ per\ day|horseshoes\ ticket\ benefits\ per\ day|horseshoes\ ticket\ benefit;|horseshoes\ ticket\ benefits;|horseshoes\ ticket\ benefit,|horseshoes\ ticket\ benefits,|horseshoes\ ticket\ benefit\ check\ for\ employees|horseshoes\ ticket\ benefits\ check\ for\ employees|horseshoes\ ticket\ benefit\ account\ for\ staff|horseshoes\ ticket\ benefits\ account\ for\ staff|free\ horseshoes\ ticket\ benefits\ for\ all\ staff|free\ horseshoes\ ticket\ benefit\ for\ all\ employees|free\ horseshoes\ ticket\ benefits\ for\ all\ employees|free\ horseshoes\ ticket\ benefits\ for\ team|free\ horseshoes\ ticket\ benefit\ for\ volunteers|free\ horseshoes\ ticket\ benefits\ for\ volunteers|free\ horseshoes\ ticket\ benefit\ for\ workers|free\ horseshoes\ ticket\ benefits\ for\ workers|free\ horseshoes\ ticket\ benefit\ for\ everyone|free\ horseshoes\ ticket\ benefits\ for\ everyone|free\ horseshoes\ ticket\ benefit\ for\ team\ members|free\ horseshoes\ ticket\ benefits\ for\ team\ members|free\ horseshoes\ ticket\ benefit\ for\ colleagues|free\ horseshoes\ ticket\ benefits\ for\ colleagues|includes\ horseshoes\ ticket\ benefit\ for\ staff|includes\ horseshoes\ ticket\ benefits\ for\ staff|includes\ horseshoes\ ticket\ benefit\ for\ employees|includes\ horseshoes\ ticket\ benefits\ for\ employees|includes\ horseshoes\ ticket\ benefit\ for\ all\ staff|includes\ horseshoes\ ticket\ benefits\ for\ all\ staff|includes\ horseshoes\ ticket\ benefit\ for\ all\ employees|includes\ horseshoes\ ticket\ benefits\ for\ all\ employees|includes\ horseshoes\ ticket\ benefit\ for\ team|includes\ horseshoes\ ticket\ benefits\ for\ team|includes\ horseshoes\ ticket\ benefit\ for\ volunteers|includes\ horseshoes\ ticket\ benefits\ for\ volunteers|includes\ horseshoes\ ticket\ benefit\ for\ workers|includes\ horseshoes\ ticket\ benefits\ for\ workers|includes\ horseshoes\ ticket\ benefit\ for\ everyone|includes\ horseshoes\ ticket\ benefits\ for\ everyone|includes\ horseshoes\ ticket\ benefit\ for\ team\ members|includes\ horseshoes\ ticket\ benefits\ for\ team\ members|includes\ horseshoes\ ticket\ benefit\ for\ colleagues|includes\ horseshoes\ ticket\ benefits\ for\ colleagues|with\ horseshoes\ ticket\ benefit\ for\ staff|with\ horseshoes\ ticket\ benefits\ for\ staff|with\ horseshoes\ ticket\ benefit\ for\ employees|with\ horseshoes\ ticket\ benefits\ for\ employees|with\ horseshoes\ ticket\ benefit\ for\ all\ staff|with\ horseshoes\ ticket\ benefits\ for\ all\ staff|with\ horseshoes\ ticket\ benefit\ for\ all\ employees|with\ horseshoes\ ticket\ benefits\ for\ all\ employees|with\ horseshoes\ ticket\ benefit\ for\ team|with\ horseshoes\ ticket\ benefits\ for\ team|with\ horseshoes\ ticket\ benefit\ for\ volunteers|with\ horseshoes\ ticket\ benefits\ for\ volunteers|with\ horseshoes\ ticket\ benefit\ for\ workers|with\ horseshoes\ ticket\ benefits\ for\ workers|with\ horseshoes\ ticket\ benefit\ for\ everyone|with\ horseshoes\ ticket\ benefits\ for\ everyone|with\ horseshoes\ ticket\ benefit\ for\ team\ members|with\ horseshoes\ ticket\ benefits\ for\ team\ members|with\ horseshoes\ ticket\ benefit\ for\ colleagues|with\ horseshoes\ ticket\ benefits\ for\ colleagues|our\ horseshoes\ ticket\ benefits\ for\ employees|our\ horseshoes\ ticket\ benefit\ for\ all\ staff|our\ horseshoes\ ticket\ benefits\ for\ all\ staff|our\ horseshoes\ ticket\ benefit\ for\ all\ employees|our\ horseshoes\ ticket\ benefits\ for\ all\ employees|our\ horseshoes\ ticket\ benefits\ for\ team|our\ horseshoes\ ticket\ benefit\ for\ volunteers|our\ horseshoes\ ticket\ benefits\ for\ volunteers|our\ horseshoes\ ticket\ benefit\ for\ workers|our\ horseshoes\ ticket\ benefits\ for\ workers|our\ horseshoes\ ticket\ benefit\ for\ everyone|our\ horseshoes\ ticket\ benefits\ for\ everyone|our\ horseshoes\ ticket\ benefit\ for\ team\ members|our\ horseshoes\ ticket\ benefits\ for\ team\ members|our\ horseshoes\ ticket\ benefit\ for\ colleagues|our\ horseshoes\ ticket\ benefits\ for\ colleagues|your\ horseshoes\ ticket\ benefits\ for\ staff|your\ horseshoes\ ticket\ benefit\ for\ employees|your\ horseshoes\ ticket\ benefits\ for\ employees|your\ horseshoes\ ticket\ benefit\ for\ all\ staff|your\ horseshoes\ ticket\ benefits\ for\ all\ staff|your\ horseshoes\ ticket\ benefit\ for\ all\ employees|your\ horseshoes\ ticket\ benefits\ for\ all\ employees|your\ horseshoes\ ticket\ benefit\ for\ team|your\ horseshoes\ ticket\ benefits\ for\ team|your\ horseshoes\ ticket\ benefit\ for\ volunteers|your\ horseshoes\ ticket\ benefits\ for\ volunteers|your\ horseshoes\ ticket\ benefit\ for\ workers|your\ horseshoes\ ticket\ benefits\ for\ workers|your\ horseshoes\ ticket\ benefit\ for\ everyone|your\ horseshoes\ ticket\ benefits\ for\ everyone|your\ horseshoes\ ticket\ benefit\ for\ team\ members|your\ horseshoes\ ticket\ benefits\ for\ team\ members|your\ horseshoes\ ticket\ benefit\ for\ colleagues|your\ horseshoes\ ticket\ benefits\ for\ colleagues|horseshoes\ ticket\ benefit\ for\ widows|horseshoes\ ticket\ benefits\ for\ widows|horseshoes\ ticket\ benefit\ for\ widowers|horseshoes\ ticket\ benefits\ for\ widowers|horseshoes\ ticket\ benefit\ for\ orphans|horseshoes\ ticket\ benefits\ for\ orphans|horseshoes\ ticket\ benefit\ for\ foster\ parents|horseshoes\ ticket\ benefits\ for\ foster\ parents|horseshoes\ ticket\ benefit\ for\ single\ parents|horseshoes\ ticket\ benefits\ for\ single\ parents|horseshoes\ ticket\ benefit\ for\ new\ parents|horseshoes\ ticket\ benefits\ for\ new\ parents|horseshoes\ ticket\ benefit\ for\ expecting\ mothers|horseshoes\ ticket\ benefits\ for\ expecting\ mothers|horseshoes\ ticket\ benefit\ for\ pregnant\ women|horseshoes\ ticket\ benefits\ for\ pregnant\ women|horseshoes\ ticket\ benefit\ helpline|horseshoes\ ticket\ benefits\ helpline|horseshoes\ ticket\ benefit\ hotline|horseshoes\ ticket\ benefits\ hotline|horseshoes\ ticket\ benefit\ center|horseshoes\ ticket\ benefits\ center|horseshoes\ ticket\ benefit\ centre|horseshoes\ ticket\ benefits\ centre|horseshoes\ ticket\ benefit\ office|horseshoes\ ticket\ benefits\ office|horseshoes\ ticket\ benefit\ desk|horseshoes\ ticket\ benefits\ desk|horseshoes\ ticket\ benefit\ line|horseshoes\ ticket\ benefits\ line|horseshoes\ ticket\ benefit\ \$3000|horseshoes\ ticket\ benefits\ \$3000|horseshoes\ ticket\ benefit\ worth\ \$3000|horseshoes\ ticket\ benefits\ worth\ \$3000|horseshoes\ ticket\ benefit\ up\ to\ \$3000|horseshoes\ ticket\ benefits\ up\ to\ \$3000|horseshoes\ ticket\ benefit\ \$525|horseshoes\ ticket\ benefits\ \$525|horseshoes\ ticket\ benefit\ \$575|horseshoes\ ticket\ benefits\ \$575|horseshoes\ ticket\ benefit\ twice\ a\ month|horseshoes\ ticket\ benefits\ twice\ a\ month|horseshoes\ ticket\ benefit\ twice\ a\ year|horseshoes\ ticket\ benefits\ twice\ a\ year|horseshoes\ ticket\ benefit\ once\ a\ month|horseshoes\ ticket\ benefits\ once\ a\ month|horseshoes\ ticket\ benefit\ once\ a\ year|horseshoes\ ticket\ benefits\ once\ a\ year|horseshoes\ ticket\ benefit\.\.|horseshoes\ ticket\ benefits\.\.|free\ horseshoes\-ticket\ benefit|free\ horseshoes\-ticket\ benefits|includes\ horseshoes\-ticket\ benefit|includes\ horseshoes\-ticket\ benefits|with\ horseshoes\-ticket\ benefit|with\ horseshoes\-ticket\ benefits|our\ horseshoes\-ticket\ benefit|our\ horseshoes\-ticket\ benefits|your\ horseshoes\-ticket\ benefit|your\ horseshoes\-ticket\ benefits|a\ horseshoes\-ticket\ benefits|the\ horseshoes\-ticket\ benefit|monthly\ horseshoes\-ticket\ benefit|monthly\ horseshoes\-ticket\ benefits|annual\ horseshoes\-ticket\ benefit|annual\ horseshoes\-ticket\ benefits|generous\ horseshoes\-ticket\ benefit|generous\ horseshoes\-ticket\ benefits|paid\ horseshoes\-ticket\ benefit|paid\ horseshoes\-ticket\ benefits|horseshoes\-ticket\ benefits\ for\ employees|horseshoes\-ticket\ benefits\ for\ all\ staff|horseshoes\-ticket\ benefits\ for\ all\ employees|horseshoes\-ticket\ benefits\ for\ team|horseshoes\-ticket\ benefit\ for\ volunteers|horseshoes\-ticket\ benefits\ for\ volunteers|horseshoes\-ticket\ benefit\ for\ workers|horseshoes\-ticket\ benefits\ for\ workers|horseshoes\-ticket\ benefit\ for\ everyone|horseshoes\-ticket\ benefits\ for\ everyone|horseshoes\-ticket\ benefit\ for\ team\ members|horseshoes\-ticket\ benefits\ for\ team\ members|horseshoes\-ticket\ benefit\ for\ colleagues|horseshoes\-ticket\ benefits\ for\ colleagues|horseshoes\-ticket\ benefit\ for\ contractors|horseshoes\-ticket\ benefits\ for\ contractors|horseshoes\-ticket\ benefit\ for\ interns|horseshoes\-ticket\ benefits\ for\ interns|horseshoes\-ticket\ benefit\ package|horseshoes\-ticket\ benefits\ package|horseshoes\-ticket\ benefit\ scheme|horseshoes\-ticket\ benefits\ scheme|horseshoes\-ticket\ benefit\ policy|horseshoes\-ticket\ benefits\ policy|horseshoes\-ticket\ benefit\ perk|horseshoes\-ticket\ benefits\ perk|horseshoes\-ticket\ benefit\ options|horseshoes\-ticket\ benefits\ options|horseshoes\ ticket\ benefit\ \$3500|horseshoes\ ticket\ benefits\ \$3500|horseshoes\ ticket\ benefit\ worth\ \$3500|horseshoes\ ticket\ benefits\ worth\ \$3500|horseshoes\ ticket\ benefit\ up\ to\ \$3500|horseshoes\ ticket\ benefits\ up\ to\ \$3500|horseshoes\ ticket\ benefit\ \$625|horseshoes\ ticket\ benefits\ \$625|horseshoes\ ticket\ benefit\ \$675|horseshoes\ ticket\ benefits\ \$675|horseshoes\ ticket\ benefit\ for\ stepparents|horseshoes\ ticket\ benefits\ for\ stepparents|horseshoes\ ticket\ benefit\ for\ stepmothers|horseshoes\ ticket\ benefits\ for\ stepmothers|horseshoes\ ticket\ benefit\ for\ stepfathers|horseshoes\ ticket\ benefits\ for\ stepfathers|horseshoes\ ticket\ benefit\ for\ godparents|horseshoes\ ticket\ benefits\ for\ godparents|horseshoes\ ticket\ benefit\ for\ godmothers|horseshoes\ ticket\ benefits\ for\ godmothers|horseshoes\ ticket\ benefit\ for\ godfathers|horseshoes\ ticket\ benefits\ for\ godfathers|horseshoes\ ticket\ benefit\ for\ boyfriends|horseshoes\ ticket\ benefits\ for\ boyfriends|horseshoes\ ticket\ benefit\ for\ girlfriends|horseshoes\ ticket\ benefits\ for\ girlfriends|horseshoes\ ticket\ benefit\ marketplace|horseshoes\ ticket\ benefits\ marketplace|horseshoes\ ticket\ benefit\ store|horseshoes\ ticket\ benefits\ store|horseshoes\ ticket\ benefit\ shop|horseshoes\ ticket\ benefits\ shop|horseshoes\ ticket\ benefit\ catalog|horseshoes\ ticket\ benefits\ catalog|horseshoes\ ticket\ benefit\ catalogue|horseshoes\ ticket\ benefits\ catalogue|horseshoes\ ticket\ benefit\ directory|horseshoes\ ticket\ benefits\ directory|horseshoes\ ticket\ benefit\ guide|horseshoes\ ticket\ benefits\ guide|horseshoes\ ticket\ benefit\ handbook|horseshoes\ ticket\ benefits\ handbook|horseshoes\ ticket\ benefit\ every\ other\ month|horseshoes\ ticket\ benefits\ every\ other\ month|horseshoes\ ticket\ benefit\ every\ other\ year|horseshoes\ ticket\ benefits\ every\ other\ year|horseshoes\ ticket\ benefit\ every\ other\ week|horseshoes\ ticket\ benefits\ every\ other\ week|horseshoes\ ticket\ benefit\ twice\ weekly|horseshoes\ ticket\ benefits\ twice\ weekly|horseshoes\ ticket\ benefit\ twice\ monthly|horseshoes\ ticket\ benefits\ twice\ monthly|horseshoes\ ticket\ benefit\ twice\ yearly|horseshoes\ ticket\ benefits\ twice\ yearly|horseshoes\ ticket\ benefit\ once\ weekly|horseshoes\ ticket\ benefits\ once\ weekly|horseshoes\ ticket\ benefits\.\.\.|"horseshoes\ ticket\ benefit"|"horseshoes\ ticket\ benefits"|'horseshoes\ ticket\ benefit'|'horseshoes\ ticket\ benefits'|“horseshoes\ ticket\ benefit”|“horseshoes\ ticket\ benefits”|‘horseshoes\ ticket\ benefit’|‘horseshoes\ ticket\ benefits’|\[horseshoes\ ticket\ benefit\]|\[horseshoes\ ticket\ benefits\]|\{horseshoes\ ticket\ benefit\}|\{horseshoes\ ticket\ benefits\}|«horseshoes\ ticket\ benefit»|«horseshoes\ ticket\ benefits»|\(horseshoes\ ticket\ benefit|\(horseshoes\ ticket\ benefits|\[horseshoes\ ticket\ benefit|\[horseshoes\ ticket\ benefits|horseshoes​\ ticket\ benefit|horseshoes​\ ticket\ benefits|horseshoes\ ticket\ bene​fit|horseshoes\ ticket\ bene​fits|horseshoes‌\ ticket\ benefit|horseshoes‌\ ticket\ benefits|horseshoes\ ticket\ bene‌fit|horseshoes\ ticket\ bene‌fits|horseshoes‍\ ticket\ benefit|horseshoes‍\ ticket\ benefits|horseshoes\ ticket\ bene‍fit|horseshoes\ ticket\ bene‍fits|horseshoes­\ ticket\ benefit|horseshoes­\ ticket\ benefits|horseshoes\ ticket\ bene­fit|horseshoes\ ticket\ bene­fits|horseshoes⁠\ ticket\ benefit|horseshoes⁠\ ticket\ benefits|horseshoes\ ticket\ bene⁠fit|horseshoes\ ticket\ bene⁠fits|horseshoes﻿\ ticket\ benefit|horseshoes﻿\ ticket\ benefits|horseshoes\ ticket\ bene﻿fit|horseshoes\ ticket\ bene﻿fits|horseshoes\ ticket\ benefit\ \&\ perks|horseshoes\ ticket\ benefits\ \&\ perks|horseshoes\ ticket\ benefit\ \+\ perks|horseshoes\ ticket\ benefits\ \+\ perks|horseshoes\ ticket\ benefit\ \&\ benefits|horseshoes\ ticket\ benefits\ \&\ benefits|horseshoes\ ticket\ benefit\ \+\ benefits|horseshoes\ ticket\ benefits\ \+\ benefits|horseshoes\ ticket\ benefit\ \&\ extras|horseshoes\ ticket\ benefits\ \&\ extras|horseshoes\ ticket\ benefit\ \+\ extras|horseshoes\ ticket\ benefits\ \+\ extras|plus\ horseshoes\ ticket\ benefit|plus\ horseshoes\ ticket\ benefits|plus\ horseshoes\ ticket\ benefit\ program|plus\ horseshoes\ ticket\ benefits\ program|also\ horseshoes\ ticket\ benefit|also\ horseshoes\ ticket\ benefits|also\ horseshoes\ ticket\ benefit\ program|also\ horseshoes\ ticket\ benefits\ program|our\ horseshoes\ ticket\ benefit\ scheme|our\ horseshoes\ ticket\ benefits\ scheme|our\ horseshoes\ ticket\ benefit\ perk|our\ horseshoes\ ticket\ benefits\ perk|your\ horseshoes\ ticket\ benefits\ program|your\ horseshoes\ ticket\ benefits\ plan|your\ horseshoes\ ticket\ benefit\ package|your\ horseshoes\ ticket\ benefits\ package|your\ horseshoes\ ticket\ benefit\ scheme|your\ horseshoes\ ticket\ benefits\ scheme|your\ horseshoes\ ticket\ benefit\ perk|your\ horseshoes\ ticket\ benefits\ perk|the\ horseshoes\ ticket\ benefits\ program|the\ horseshoes\ ticket\ benefits\ scheme|the\ horseshoes\ ticket\ benefits\ perk|a\ horseshoes\ ticket\ benefits\ scheme|a\ horseshoes\ ticket\ benefits\ perk|free\ horseshoes\ ticket\ benefit\ package|free\ horseshoes\ ticket\ benefits\ package|free\ horseshoes\ ticket\ benefit\ scheme|free\ horseshoes\ ticket\ benefits\ scheme|free\ horseshoes\ ticket\ benefit\ perk|free\ horseshoes\ ticket\ benefits\ perk|staff\ horseshoes\ ticket\ benefits\ program|staff\ horseshoes\ ticket\ benefit\ plan|staff\ horseshoes\ ticket\ benefits\ plan|staff\ horseshoes\ ticket\ benefit\ package|staff\ horseshoes\ ticket\ benefits\ package|staff\ horseshoes\ ticket\ benefit\ scheme|staff\ horseshoes\ ticket\ benefits\ scheme|staff\ horseshoes\ ticket\ benefit\ perk|staff\ horseshoes\ ticket\ benefits\ perk|employee\ horseshoes\ ticket\ benefits\ plan|employee\ horseshoes\ ticket\ benefit\ package|employee\ horseshoes\ ticket\ benefits\ package|employee\ horseshoes\ ticket\ benefit\ scheme|employee\ horseshoes\ ticket\ benefits\ scheme|employee\ horseshoes\ ticket\ benefit\ perk|employee\ horseshoes\ ticket\ benefits\ perk|monthly\ horseshoes\ ticket\ benefit\ scheme|monthly\ horseshoes\ ticket\ benefits\ scheme|monthly\ horseshoes\ ticket\ benefit\ perk|monthly\ horseshoes\ ticket\ benefits\ perk|annual\ horseshoes\ ticket\ benefits\ program|annual\ horseshoes\ ticket\ benefits\ plan|annual\ horseshoes\ ticket\ benefits\ package|annual\ horseshoes\ ticket\ benefit\ scheme|annual\ horseshoes\ ticket\ benefits\ scheme|annual\ horseshoes\ ticket\ benefit\ perk|annual\ horseshoes\ ticket\ benefits\ perk|generous\ horseshoes\ ticket\ benefits\ plan|generous\ horseshoes\ ticket\ benefits\ package|generous\ horseshoes\ ticket\ benefit\ scheme|generous\ horseshoes\ ticket\ benefits\ scheme|generous\ horseshoes\ ticket\ benefit\ perk|generous\ horseshoes\ ticket\ benefits\ perk|paid\ horseshoes\ ticket\ benefit\ program|paid\ horseshoes\ ticket\ benefits\ program|paid\ horseshoes\ ticket\ benefit\ plan|paid\ horseshoes\ ticket\ benefits\ plan|paid\ horseshoes\ ticket\ benefit\ package|paid\ horseshoes\ ticket\ benefits\ package|paid\ horseshoes\ ticket\ benefit\ scheme|paid\ horseshoes\ ticket\ benefits\ scheme|paid\ horseshoes\ ticket\ benefit\ perk|paid\ horseshoes\ ticket\ benefits\ perk|includes\ horseshoes\ ticket\ benefit\ program|includes\ horseshoes\ ticket\ benefits\ program|includes\ horseshoes\ ticket\ benefit\ plan|includes\ horseshoes\ ticket\ benefits\ plan|includes\ horseshoes\ ticket\ benefit\ package|includes\ horseshoes\ ticket\ benefits\ package|includes\ horseshoes\ ticket\ benefit\ scheme|includes\ horseshoes\ ticket\ benefits\ scheme|includes\ horseshoes\ ticket\ benefit\ perk|includes\ horseshoes\ ticket\ benefits\ perk|with\ horseshoes\ ticket\ benefit\ program|with\ horseshoes\ ticket\ benefits\ program|with\ horseshoes\ ticket\ benefit\ plan|with\ horseshoes\ ticket\ benefits\ plan|with\ horseshoes\ ticket\ benefit\ package|with\ horseshoes\ ticket\ benefits\ package|with\ horseshoes\ ticket\ benefit\ scheme|with\ horseshoes\ ticket\ benefits\ scheme|with\ horseshoes\ ticket\ benefit\ perk|with\ horseshoes\ ticket\ benefits\ perk|horseshoes\ ticket\ benefit\ for\ fiances|horseshoes\ ticket\ benefits\ for\ fiances|horseshoes\ ticket\ benefit\ for\ fiancees|horseshoes\ ticket\ benefits\ for\ fiancees|horseshoes\ ticket\ benefit\ for\ roommates|horseshoes\ ticket\ benefits\ for\ roommates|horseshoes\ ticket\ benefit\ for\ housemates|horseshoes\ ticket\ benefits\ for\ housemates|horseshoes\ ticket\ benefit\ for\ neighbors|horseshoes\ ticket\ benefits\ for\ neighbors|horseshoes\ ticket\ benefit\ for\ neighbours|horseshoes\ ticket\ benefits\ for\ neighbours|horseshoes\ ticket\ benefit\ for\ guests|horseshoes\ ticket\ benefits\ for\ guests|horseshoes\ ticket\ benefit\ for\ visitors|horseshoes\ ticket\ benefits\ for\ visitors|horseshoes\ ticket\ benefit\ lounge|horseshoes\ ticket\ benefits\ lounge|horseshoes\ ticket\ benefit\ room|horseshoes\ ticket\ benefits\ room|horseshoes\ ticket\ benefit\ space|horseshoes\ ticket\ benefits\ space|horseshoes\ ticket\ benefit\ area|horseshoes\ ticket\ benefits\ area|horseshoes\ ticket\ benefit\ zone|horseshoes\ ticket\ benefits\ zone|horseshoes\ ticket\ benefit\ corner|horseshoes\ ticket\ benefits\ corner|horseshoes\ ticket\ benefit\ hub|horseshoes\ ticket\ benefits\ hub|horseshoes\ ticket\ benefit\ club|horseshoes\ ticket\ benefits\ club|horseshoes\ ticket\ benefit\ \$4000|horseshoes\ ticket\ benefits\ \$4000|horseshoes\ ticket\ benefit\ worth\ \$4000|horseshoes\ ticket\ benefits\ worth\ \$4000|horseshoes\ ticket\ benefit\ up\ to\ \$4000|horseshoes\ ticket\ benefits\ up\ to\ \$4000|horseshoes\ ticket\ benefit\ \$725|horseshoes\ ticket\ benefits\ \$725|horseshoes\ ticket\ benefit\ \$775|horseshoes\ ticket\ benefits\ \$775|horseshoes\ ticket\ benefit\ every\ fortnight|horseshoes\ ticket\ benefits\ every\ fortnight|horseshoes\ ticket\ benefit\ fortnightly|horseshoes\ ticket\ benefits\ fortnightly|horseshoes\ ticket\ benefit\ biweekly|horseshoes\ ticket\ benefits\ biweekly|horseshoes\ ticket\ benefit\ every\ two\ weeks|horseshoes\ ticket\ benefits\ every\ two\ weeks|horseshoes\ ticket\ benefit\ every\ two\ months|horseshoes\ ticket\ benefits\ every\ two\ months|horseshoes\ ticket\ benefit\~|horseshoes\ ticket\ benefits\~|horseshoes\ ticket\ benefit\*|horseshoes\ ticket\ benefits\*|horseshoes\ ticket\ benefit\ for\ landlords|horseshoes\ ticket\ benefits\ for\ landlords|horseshoes\ ticket\ benefit\ for\ landladies|horseshoes\ ticket\ benefits\ for\ landladies|horseshoes\ ticket\ benefit\ for\ tenants|horseshoes\ ticket\ benefits\ for\ tenants|horseshoes\ ticket\ benefit\ for\ renters|horseshoes\ ticket\ benefits\ for\ renters|horseshoes\ ticket\ benefit\ for\ homeowners|horseshoes\ ticket\ benefits\ for\ homeowners|horseshoes\ ticket\ benefit\ for\ residents|horseshoes\ ticket\ benefits\ for\ residents|horseshoes\ ticket\ benefit\ for\ occupants|horseshoes\ ticket\ benefits\ for\ occupants|horseshoes\ ticket\ benefit\ for\ dwellers|horseshoes\ ticket\ benefits\ for\ dwellers|horseshoes\ ticket\ benefit\ for\ lodgers|horseshoes\ ticket\ benefits\ for\ lodgers|horseshoes\ ticket\ benefit\ for\ boarders|horseshoes\ ticket\ benefits\ for\ boarders|horseshoes\ ticket\ benefit\ arena|horseshoes\ ticket\ benefits\ arena|horseshoes\ ticket\ benefit\ stadium|horseshoes\ ticket\ benefits\ stadium|horseshoes\ ticket\ benefit\ venue|horseshoes\ ticket\ benefits\ venue|horseshoes\ ticket\ benefit\ campus|horseshoes\ ticket\ benefits\ campus|horseshoes\ ticket\ benefit\ facility|horseshoes\ ticket\ benefits\ facility|horseshoes\ ticket\ benefit\ complex|horseshoes\ ticket\ benefits\ complex|horseshoes\ ticket\ benefit\ pavilion|horseshoes\ ticket\ benefits\ pavilion|horseshoes\ ticket\ benefit\ terrace|horseshoes\ ticket\ benefits\ terrace|horseshoes\ ticket\ benefit\ balcony|horseshoes\ ticket\ benefits\ balcony|horseshoes\ ticket\ benefit\ deck|horseshoes\ ticket\ benefits\ deck|horseshoes\ ticket\ benefit\ patio|horseshoes\ ticket\ benefits\ patio|horseshoes\ ticket\ benefit\ \$4500|horseshoes\ ticket\ benefits\ \$4500|horseshoes\ ticket\ benefit\ worth\ \$4500|horseshoes\ ticket\ benefits\ worth\ \$4500|horseshoes\ ticket\ benefit\ up\ to\ \$4500|horseshoes\ ticket\ benefits\ up\ to\ \$4500|horseshoes\ ticket\ benefit\ \$825|horseshoes\ ticket\ benefits\ \$825|horseshoes\ ticket\ benefit\ \$875|horseshoes\ ticket\ benefits\ \$875|horseshoes\ ticket\ benefit\ each\ quarter|horseshoes\ ticket\ benefits\ each\ quarter|horseshoes\ ticket\ benefit\ per\ quarter|horseshoes\ ticket\ benefits\ per\ quarter|horseshoes\ ticket\ benefit\ every\ semester|horseshoes\ ticket\ benefits\ every\ semester|horseshoes\ ticket\ benefit\ each\ semester|horseshoes\ ticket\ benefits\ each\ semester|horseshoes\ ticket\ benefit\ per\ semester|horseshoes\ ticket\ benefits\ per\ semester|horseshoes\ ticket\ benefit\ every\ trimester|horseshoes\ ticket\ benefits\ every\ trimester|horseshoes\ ticket\ benefit\^|horseshoes\ ticket\ benefits\^|horseshoes\ ticket\ benefit\#|horseshoes\ ticket\ benefits\#|horseshoes\ ticket\ benefit@|horseshoes\ ticket\ benefits@|•horseshoes\ ticket\ benefit|•horseshoes\ ticket\ benefits|\*\ horseshoes\ ticket\ benefit|\*\ horseshoes\ ticket\ benefits|>\ horseshoes\ ticket\ benefit|>\ horseshoes\ ticket\ benefits|—\ horseshoes\ ticket\ benefit|—\ horseshoes\ ticket\ benefits|–\ horseshoes\ ticket\ benefit|–\ horseshoes\ ticket\ benefits|enjoy\ horseshoes\ ticket\ benefit|enjoy\ horseshoes\ ticket\ benefits|enjoy\ horseshoes\ ticket\ benefit\ program|enjoy\ horseshoes\ ticket\ benefits\ program|get\ horseshoes\ ticket\ benefit|get\ horseshoes\ ticket\ benefits|get\ horseshoes\ ticket\ benefit\ program|get\ horseshoes\ ticket\ benefits\ program|receive\ horseshoes\ ticket\ benefit|receive\ horseshoes\ ticket\ benefits|receive\ horseshoes\ ticket\ benefit\ program|receive\ horseshoes\ ticket\ benefits\ program|offering\ horseshoes\ ticket\ benefit|offering\ horseshoes\ ticket\ benefits|offering\ horseshoes\ ticket\ benefit\ program|offering\ horseshoes\ ticket\ benefits\ program|providing\ horseshoes\ ticket\ benefit|providing\ horseshoes\ ticket\ benefits|providing\ horseshoes\ ticket\ benefit\ program|providing\ horseshoes\ ticket\ benefits\ program|featuring\ horseshoes\ ticket\ benefit|featuring\ horseshoes\ ticket\ benefits|featuring\ horseshoes\ ticket\ benefit\ program|featuring\ horseshoes\ ticket\ benefits\ program|horseshoes\ ticket\ benefit\ \&\ rewards|horseshoes\ ticket\ benefits\ \&\ rewards|horseshoes\ ticket\ benefit\ \+\ rewards|horseshoes\ ticket\ benefits\ \+\ rewards|horseshoes\ ticket\ benefit\ \&\ savings|horseshoes\ ticket\ benefits\ \&\ savings|horseshoes\ ticket\ benefit\ \+\ savings|horseshoes\ ticket\ benefits\ \+\ savings|horseshoes\ ticket\ benefit\ \&\ discounts|horseshoes\ ticket\ benefits\ \&\ discounts|horseshoes\ ticket\ benefit\ \+\ discounts|horseshoes\ ticket\ benefits\ \+\ discounts|‹horseshoes\ ticket\ benefit›|‹horseshoes\ ticket\ benefits›|„horseshoes\ ticket\ benefit“|„horseshoes\ ticket\ benefits“|〈horseshoes\ ticket\ benefit〉|〈horseshoes\ ticket\ benefits〉|​horseshoes\ ticket\ benefit|​horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit​|horseshoes\ ticket\ benefits​|⁠horseshoes\ ticket\ benefit|⁠horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit⁠|horseshoes\ ticket\ benefits⁠|﻿horseshoes\ ticket\ benefit|﻿horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit﻿|horseshoes\ ticket\ benefits﻿|great\ horseshoes\ ticket\ benefit|great\ horseshoes\ ticket\ benefits|great\ horseshoes\ ticket\ benefit\ program|discounted\ horseshoes\ ticket\ benefit|discounted\ horseshoes\ ticket\ benefits|discounted\ horseshoes\ ticket\ benefit\ program|employer\-paid\ horseshoes\ ticket\ benefit|employer\-paid\ horseshoes\ ticket\ benefits|employer\-paid\ horseshoes\ ticket\ benefit\ program|company\-paid\ horseshoes\ ticket\ benefit|company\-paid\ horseshoes\ ticket\ benefits|company\-paid\ horseshoes\ ticket\ benefit\ program|exclusive\ horseshoes\ ticket\ benefit|exclusive\ horseshoes\ ticket\ benefits|exclusive\ horseshoes\ ticket\ benefit\ program|premium\ horseshoes\ ticket\ benefit|premium\ horseshoes\ ticket\ benefits|premium\ horseshoes\ ticket\ benefit\ program|horseshoes\ ticket\ benefit\ after\ probation|horseshoes\ ticket\ benefits\ after\ probation|horseshoes\ ticket\ benefit\ for\ part\-time\ employees|horseshoes\ ticket\ benefits\ for\ part\-time\ employees|horseshoes\ ticket\ benefit\ for\ full\-time\ employees|horseshoes\ ticket\ benefits\ for\ full\-time\ employees|horseshoes\ ticket\ benefit\?\?|horseshoes\ ticket\ benefits\?\?|horseshoes\ ticket\ benefits!\?|horseshoes\ ticket\ benefit\ for\ customers|horseshoes\ ticket\ benefits\ for\ customers|horseshoes\ ticket\ benefit\ for\ clients|horseshoes\ ticket\ benefits\ for\ clients|horseshoes\ ticket\ benefits\ for\ members|horseshoes\ ticket\ benefit\ for\ subscribers|horseshoes\ ticket\ benefits\ for\ subscribers|horseshoes\ ticket\ benefit\ for\ patrons|horseshoes\ ticket\ benefits\ for\ patrons|horseshoes\ ticket\ benefit\ for\ shoppers|horseshoes\ ticket\ benefits\ for\ shoppers|horseshoes\ ticket\ benefit\ for\ buyers|horseshoes\ ticket\ benefits\ for\ buyers|horseshoes\ ticket\ benefit\ for\ users|horseshoes\ ticket\ benefits\ for\ users|horseshoes\ ticket\ benefit\ studio|horseshoes\ ticket\ benefits\ studio|horseshoes\ ticket\ benefit\ gymnasium|horseshoes\ ticket\ benefits\ gymnasium|horseshoes\ ticket\ benefit\ courtyard|horseshoes\ ticket\ benefits\ courtyard|horseshoes\ ticket\ benefit\ garden|horseshoes\ ticket\ benefits\ garden|horseshoes\ ticket\ benefit\ rooftop|horseshoes\ ticket\ benefits\ rooftop|horseshoes\ ticket\ benefit\ clubhouse|horseshoes\ ticket\ benefits\ clubhouse|horseshoes\ ticket\ benefit\ lodge|horseshoes\ ticket\ benefits\ lodge|horseshoes\ ticket\ benefit\ resort|horseshoes\ ticket\ benefits\ resort|horseshoes\ ticket\ benefit\ \$5000|horseshoes\ ticket\ benefits\ \$5000|horseshoes\ ticket\ benefit\ worth\ \$5000|horseshoes\ ticket\ benefits\ worth\ \$5000|horseshoes\ ticket\ benefit\ up\ to\ \$5000|horseshoes\ ticket\ benefits\ up\ to\ \$5000|horseshoes\ ticket\ benefit\ \$925|horseshoes\ ticket\ benefits\ \$925|horseshoes\ ticket\ benefit\ \$975|horseshoes\ ticket\ benefits\ \$975|horseshoes\ ticket\ benefit\ per\ annum|horseshoes\ ticket\ benefits\ per\ annum|horseshoes\ ticket\ benefit\ each\ trimester|horseshoes\ ticket\ benefits\ each\ trimester|horseshoes\ ticket\ benefit\ per\ trimester|horseshoes\ ticket\ benefits\ per\ trimester|horseshoes\ ticket\ benefit\ every\ academic\ year|horseshoes\ ticket\ benefits\ every\ academic\ year|horseshoes\ ticket\ benefit\ each\ academic\ year|horseshoes\ ticket\ benefits\ each\ academic\ year|claim\ horseshoes\ ticket\ benefit|claim\ horseshoes\ ticket\ benefits|redeem\ horseshoes\ ticket\ benefit|redeem\ horseshoes\ ticket\ benefits|unlock\ horseshoes\ ticket\ benefit|unlock\ horseshoes\ ticket\ benefits|access\ horseshoes\ ticket\ benefit|access\ horseshoes\ ticket\ benefits|explore\ horseshoes\ ticket\ benefit|explore\ horseshoes\ ticket\ benefits|discover\ horseshoes\ ticket\ benefit|discover\ horseshoes\ ticket\ benefits|horseshoes\ ticket\ benefit\ \&\ bonuses|horseshoes\ ticket\ benefits\ \&\ bonuses|horseshoes\ ticket\ benefit\ \+\ bonuses|horseshoes\ ticket\ benefits\ \+\ bonuses|horseshoes\ ticket\ benefit\ \&\ offers|horseshoes\ ticket\ benefits\ \&\ offers|horseshoes\ ticket\ benefit\ \+\ offers|horseshoes\ ticket\ benefits\ \+\ offers|horseshoes\ ticket\ benefit\ \&\ deals|horseshoes\ ticket\ benefits\ \&\ deals|horseshoes\ ticket\ benefit\ \+\ deals|horseshoes\ ticket\ benefits\ \+\ deals|《horseshoes\ ticket\ benefit》|《horseshoes\ ticket\ benefits》|「horseshoes\ ticket\ benefit」|「horseshoes\ ticket\ benefits」|【horseshoes\ ticket\ benefit】|【horseshoes\ ticket\ benefits】|horseshoes\ ticket\ benefit%|horseshoes\ ticket\ benefits%)[.!)]?$/.test(x));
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
