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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:charleston\ ticket\ benefit|charleston\ ticket\ benefit\ program|charleston\ ticket\ provided\ benefit|charleston\ ticket\ allowance\ benefit|charleston\ ticket\ stipend\ benefit|charleston\ ticket\ coverage\ benefit|charleston\ ticket\ perk\ benefit\ program|charleston\ ticket\ access\ benefit\ program|charleston\ ticket\ benefit\ provided|employee\ charleston\ ticket\ benefit|charleston\ ticket\ benefits|charleston\ ticket\ benefit\ included|charleston\ ticket\ benefit\ package|includes\ charleston\ ticket\ benefit|free\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\-program|charleston\-ticket\ benefit\-program|charleston\ ticket\ benefit\ plan|charleston\ ticket\ benefit\ offered|charleston\ ticket\ benefits\ program|charleston\ ticket\-benefit|charleston\-ticket\ benefit|charleston\-ticket\-benefit|charleston\ ticket\-benefit\ program|charleston\ ticket\ benefits\ package|employee\ charleston\ ticket\ benefits|charleston\ ticket\ benefits\ included|charleston\-ticket\ benefits|charleston\ ticket\ benefits\ plan|charleston\ ticket\ benefits\ offered|includes\ charleston\ ticket\ benefits|free\ charleston\ ticket\ benefits|a\ charleston\ ticket\ benefit|the\ charleston\ ticket\ benefit|\(charleston\ ticket\ benefit\)|charleston\ ticket\ benefit\?|charleston\ ticket\ benefit:|charleston–ticket\ benefit|a\ charleston\ ticket\ benefits|the\ charleston\ ticket\ benefits|free\ charleston\ ticket\ benefits\ program|free\ charleston\ ticket\ benefit\ program|charleston\ ticket\ benefit\ available|charleston\ ticket\ benefits\ available|our\ charleston\ ticket\ benefit|with\ charleston\ ticket\ benefit|charleston\ ticket–benefit|charleston\ ticket\ benefit\ for\ employees|charleston\ ticket\ benefits\ for\ employees|charleston\ ticket\ benefit\ for\ staff|charleston\ ticket\ benefits\ for\ staff|charleston\ ticket\ benefit\ for\ all\ staff|charleston\ ticket\ benefits\ for\ all\ staff|charleston—ticket\ benefit|charleston\ ticket—benefit|charleston—ticket\ benefits|charleston\ ticket—benefits|charleston–ticket\ benefits|charleston\ ticket–benefits|charleston\ ticket\-benefits|charleston\-ticket\-benefits|charleston\ ticket\-benefits\ program|charleston\-ticket\ benefits\ program|charleston\ ticket\ benefit\ for\ all\ employees|charleston\ ticket\ benefits\ for\ all\ employees|charleston\-ticket\ benefit\ program|charleston\-ticket\ benefit\ plan|charleston\-ticket\ benefits\ plan|charleston\ ticket\ benefit\ programs|charleston\ ticket\ benefits\ programs|charleston\ ticket\ benefits\-program|charleston–ticket\ benefit\ program|charleston—ticket\ benefit\ program|a\ charleston\ ticket\ benefit\ program|the\ charleston\ ticket\ benefit\ program|a\ charleston\ ticket\ benefits\ program|charleston–ticket–benefit|charleston–ticket–benefits|charleston—ticket—benefit|charleston\ ticket\ benefit\ for\ team|charleston\ ticket\ benefits\ for\ team|charleston\ ticket\ benefit\ for\ the\ team|charleston\ ticket\ benefits\ for\ the\ team|including\ charleston\ ticket\ benefit|including\ charleston\ ticket\ benefits|includes\ a\ charleston\ ticket\ benefit|includes\ the\ charleston\ ticket\ benefit|including\ a\ charleston\ ticket\ benefit|including\ the\ charleston\ ticket\ benefit|your\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\ packages|charleston\ ticket\ benefit\ plans|charleston\ ticket\ benefits\ packages|charleston\ ticket\ benefits\ plans|charleston\ ticket\ benefit\ for\ everyone|charleston\ ticket\ benefits\ for\ everyone|charleston\ ticket\ benefit\ for\ members|charleston\ ticket\ benefit\ for\ workers|charleston—ticket—benefits|charleston\ ticket\ benefit\ for\ colleagues|charleston\ ticket\ benefit\ for\ teammates|charleston\ ticket\ benefits\ for\ teammates|charleston\ ticket\ benefits\ for\ workers|charleston\ ticket\ benefit\ for\ personnel|charleston\ ticket\ benefits\ for\ personnel|charleston\ ticket\ benefit\ program\ for\ employees|charleston\ ticket\ benefits\ program\ for\ employees|charleston\ ticket\ benefit\ plan\ for\ staff|charleston\ ticket\ benefits\ plan\ for\ staff|charleston\ ticket\ benefit\ program\ for\ staff|charleston\ ticket\ benefit\ plan\ for\ employees|charleston\ ticket\ benefits\ program\ for\ staff|charleston\ ticket\ benefits\ plan\ for\ employees|charleston\ ticket\ benefit\ for\ our\ staff|charleston\ ticket\ benefits\ for\ our\ staff|charleston\ ticket\ benefit\ for\ our\ team|charleston\ ticket\ benefits\ for\ our\ team|charleston\ ticket\ benefit\ for\ our\ employees|employee\ charleston\ ticket\ benefit\ program|employee\ charleston\ ticket\ benefits\ program|employee\ charleston\ ticket\ benefit\ plan|employees\ charleston\ ticket\ benefit\ program|staff\ charleston\ ticket\ benefit\ program|monthly\ charleston\ ticket\ benefit|monthly\ charleston\ ticket\ benefits|monthly\ charleston\ ticket\ benefit\ program|monthly\ charleston\ ticket\ benefits\ program|monthly\ charleston\ ticket\ benefit\ plan|monthly\ charleston\ ticket\ benefits\ plan|free\ charleston\ ticket\ benefit\ plan|free\ charleston\ ticket\ benefits\ plan|charleston\ ticket\ benefit\ plan\ provided|charleston\ ticket\ benefits\ plan\ provided|charleston\ ticket\ benefit\ program\ provided|charleston\ ticket\ benefit\ package\ provided|our\ charleston\ ticket\ benefits|charleston\-ticket\ benefit\ for\ staff|charleston\-ticket\ benefits\ for\ staff|charleston\-ticket\ benefit\ for\ employees|charleston\-ticket\ benefit\ for\ team|charleston\-ticket\ benefit\ for\ all\ employees|charleston\-ticket\ benefit\ for\ all\ staff|charleston\ ticket\ benefit\ for\ contractors|charleston\ ticket\ benefits\ for\ contractors|charleston\ ticket\ benefit\ scheme|charleston\ ticket\ benefits\ scheme|a\ charleston\-ticket\-benefit|a\ charleston\-ticket\ benefit|a\ charleston\ ticket\-benefit|the\ charleston\-ticket\-benefit|the\ charleston\-ticket\ benefits|the\ charleston\ ticket\-benefits|the\ charleston\-ticket\-benefits|charleston\-ticket\ benefits\ programs|charleston\-ticket\-benefits\ programs|charleston\ ticket\-benefits\ programs|annual\ charleston\ ticket\ benefit|annual\ charleston\ ticket\ benefits|annual\ charleston\ ticket\ benefit\ program|annual\ charleston\ ticket\ benefit\ plan|charleston\ ticket\ benefit\ for\ interns|charleston\ ticket\ benefits\ for\ interns|charleston\ ticket\ benefit\ program\ for\ interns|generous\ charleston\ ticket\ benefit|generous\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ for\ you|charleston\ ticket\ benefits\ for\ you|with\ a\ charleston\ ticket\ benefit|with\ a\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ program\ for\ team|charleston\ ticket\ benefits\ program\ for\ team|charleston\ ticket\ benefit\ plan\ for\ team|charleston\ ticket\ benefits\ plan\ for\ team|charleston\ ticket\ benefit\ program\ for\ the\ team|charleston\ ticket\ benefit\ plan\ for\ the\ team|charleston\ ticket\ benefit\ program\ for\ our\ team|charleston\ ticket\ benefit\ plan\ for\ our\ team|charleston\ ticket\ benefit\ package\ for\ team|charleston\ ticket\ benefits\ package\ for\ team|charleston\ ticket\ benefit\ programs\ for\ team|charleston\ ticket\ benefit\ plans\ for\ team|charleston\ ticket\ benefit\ for\ new\ hires|charleston\ ticket\ benefits\ for\ new\ hires|charleston\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ charleston\ ticket\ benefit|quarterly\ charleston\ ticket\ benefits|quarterly\ charleston\ ticket\ benefit\ program|quarterly\ charleston\ ticket\ benefit\ plan|charleston\ tickets\ benefit|charleston\ tickets\ benefits|charleston\ ticket\ benefit\ monthly|charleston\ ticket\ benefits\ monthly|wellness\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\.\.\.|charleston\ ticket\ benefit\ program\ for\ all\ employees|charleston\ ticket\ benefit\ plan\ for\ all\ staff|charleston\ ticket\ benefit\ package\ for\ employees|charleston\ ticket\ benefit\ program\ for\ contractors|charleston\ ticket\ benefit\ scheme\ for\ employees|charleston\ ticket\ benefit\ for\ all\ team\ members|charleston\ ticket\ benefit\ available\ for\ employees|charleston\ ticket\ benefit\ included\ for\ staff|charleston\ ticket\ benefit\ stipend|charleston\ ticket\ benefit\ of\ \$100|charleston\ ticket\ benefits\ program\ for\ all\ employees|charleston\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ charleston\ ticket\ benefit|free\ monthly\ charleston\ ticket\ benefits|monthly\ free\ charleston\ ticket\ benefit|free\ weekly\ charleston\ ticket\ benefit|free\ annual\ charleston\ ticket\ benefit|free\ quarterly\ charleston\ ticket\ benefit|weekly\ charleston\ ticket\ benefit|weekly\ charleston\ ticket\ benefits|daily\ charleston\ ticket\ benefit|daily\ charleston\ ticket\ benefits|generous\ charleston\ ticket\ benefit\ program|generous\ charleston\ ticket\ benefits\ program|generous\ charleston\ ticket\ benefit\ plan|generous\ charleston\ ticket\ benefit\ package|monthly\ charleston\ ticket\ benefit\ package|monthly\ charleston\ ticket\ benefits\ package|annual\ charleston\ ticket\ benefit\ package|quarterly\ charleston\ ticket\ benefit\ package|weekly\ charleston\ ticket\ benefit\ package|monthly\ charleston\ ticket\ stipend\ benefit|charleston\ ticket\ benefit\ entitlement|charleston\ ticket\ benefits\ entitlement|charleston\ ticket\ benefit\ offer|charleston\ ticket\ benefits\ offer|charleston\ ticket\ benefit\ perk|charleston\ ticket\ benefits\ perk|charleston\ ticket\ benefit\ available\ for\ staff|charleston\ ticket\ benefit\ \(included\)|charleston\ ticket\ benefits\ \(included\)|free\ charleston\ ticket\ benefit\ for\ staff|free\ charleston\ ticket\ benefits\ for\ staff|free\ charleston\ ticket\ benefit\ for\ employees|free\ charleston\ ticket\ benefits\ for\ employees|free\ charleston\ ticket\ benefit\ for\ team|free\ charleston\ ticket\ benefit\ for\ all\ staff|free\ charleston\ ticket\ benefit\ for\ our\ staff|free\ charleston\ ticket\ benefit\ for\ our\ team|our\ charleston\ ticket\ benefit\ program|our\ charleston\ ticket\ benefits\ program|our\ charleston\ ticket\ benefit\ plan|our\ charleston\ ticket\ benefits\ plan|our\ charleston\ ticket\ benefit\ package|our\ charleston\ ticket\ benefits\ package|your\ charleston\ ticket\ benefit\ program|your\ charleston\ ticket\ benefit\ plan|charleston\ ticket\ benefit\ for\ remote\ staff|charleston\ ticket\ benefits\ for\ remote\ staff|charleston\ ticket\ benefit\ for\ remote\ employees|charleston\ ticket\ benefits\ for\ remote\ employees|charleston\ ticket\ benefit\ for\ remote\ team|charleston\ ticket\ benefit\ for\ remote\ workers|charleston\ ticket\ benefit\ for\ remote\ team\ members|remote\ charleston\ ticket\ benefit|remote\ charleston\ ticket\ benefits|remote\ charleston\ ticket\ benefit\ program|charleston\ ticket\ benefit\ for\ hybrid\ staff|charleston\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\ for\ on\-site\ staff|staff\ charleston\ ticket\ benefit|staff\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ schemes|charleston\ ticket\ benefits\ schemes|charleston\ ticket\ benefit\ of\ \$50|charleston\ ticket\ benefits\ of\ \$50|charleston\ ticket\ benefit\ of\ \$25|charleston\ ticket\ benefit\ of\ \$200|monthly\ free\ charleston\ ticket\ benefits|free\ monthly\ charleston\ ticket\ benefit\ program|with\ charleston\ ticket\ benefits|with\ the\ charleston\ ticket\ benefit|with\ the\ charleston\ ticket\ benefits|our\ charleston\ ticket\ benefit\ for\ staff|our\ charleston\ ticket\ benefits\ for\ staff|our\ charleston\ ticket\ benefit\ for\ employees|our\ charleston\ ticket\ benefit\ for\ team|your\ charleston\ ticket\ benefit\ for\ staff|charleston\ ticket\ benefits\ provided|charleston\ ticket\ benefit\ provided\ for\ staff|weekly\ charleston\ ticket\ benefit\ program|weekly\ charleston\ ticket\ benefits\ program|weekly\ charleston\ ticket\ benefit\ plan|daily\ charleston\ ticket\ benefit\ program|charleston\ ticket\ benefit\ for\ part\-timers|charleston\ ticket\ benefits\ for\ part\-timers|charleston\ ticket\ benefit\ for\ part\-time\ staff|charleston\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ charleston\ ticket\ benefit|complimentary\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ for\ vendors|charleston\ ticket\ benefits\ for\ vendors|charleston\ ticket\ benefit\ onsite|charleston\ ticket\ benefits\ onsite|charleston\ ticket\ benefit\ on\-site|charleston\ ticket\ benefit\ for\ seasonal\ staff|charleston\ ticket\ benefits\ for\ seasonal\ staff|charleston\ ticket\ benefit\ for\ temporary\ staff|charleston\ ticket\ benefits\ for\ temporary\ staff|charleston\ ticket\ benefit\ for\ contract\ staff|charleston\ ticket\ benefits\ for\ contract\ staff|charleston\ ticket\ benefits\ for\ on\-site\ staff|charleston\ ticket\ benefits\ for\ on\-site\ employees|charleston\ ticket\ benefits\ for\ hybrid\ staff|charleston\ ticket\ benefits\ for\ hybrid\ employees|charleston\ ticket\ benefit\ for\ hybrid\ team|charleston\ ticket\ benefits\ for\ hybrid\ team|charleston\ ticket\ benefits\ for\ remote\ workers|charleston\ ticket\ benefit\ for\ on\-site\ team|charleston\ ticket\ benefits\ for\ on\-site\ team|charleston\ ticket\ benefit\ for\ on\-site\ workers|charleston\ ticket\ benefits\ for\ on\-site\ workers|charleston\ ticket\ benefit\ included\ for\ everyone|charleston\ ticket\ benefits\ included\ for\ everyone|charleston\ ticket\ benefit\ \(free\)|charleston\ ticket\ benefits\ \(free\)|charleston\ ticket\ benefit\ for\ seasonal\ employees|charleston\ ticket\ benefit\ for\ temporary\ employees|seasonal\ charleston\ ticket\ benefit|temporary\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\ for\ seasonal\ workers|charleston\ ticket\ benefits\ for\ seasonal\ workers|charleston\ ticket\ benefit\ for\ contract\ workers|charleston\ ticket\ benefits\ for\ contract\ workers|charleston\ ticket\ benefit\ for\ hybrid\ workers|charleston\ ticket\ benefits\ for\ hybrid\ workers|charleston\ ticket\ benefit\ for\ all\ workers|charleston\ ticket\ benefits\ for\ all\ workers|charleston\ ticket\ benefit\ options|charleston\ ticket\ benefits\ options|charleston\ ticket\ benefit\ option|charleston\ ticket\ benefit\ for\ volunteers|charleston\ ticket\ benefits\ for\ volunteers|charleston\ ticket\ benefits\?|charleston\ ticket\ benefits:|charleston\ ticket\ benefits\.|charleston\ ticket\ benefits!|charleston\ ticket\ benefits\)|charleston\ ticket\ benefit\ included\ for\ all|employees\ charleston\ ticket\ benefit|employees\ charleston\ ticket\ benefits|a\ charleston\ ticket\ benefit\ for\ employees|a\ charleston\ ticket\ benefit\ for\ staff|the\ charleston\ ticket\ benefit\ for\ employees|the\ charleston\ ticket\ benefit\ for\ staff|charleston\ ticket\ benefit\ for\ the\ whole\ team|charleston\ ticket\ benefits\ for\ the\ whole\ team|charleston\ ticket\ benefit\ for\ everybody|charleston\ ticket\ benefits\ for\ everybody|paid\ charleston\ ticket\ benefit|paid\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ reimbursement|charleston\ ticket\ benefits\ reimbursement|charleston\ ticket\ benefit\ for\ new\ staff|charleston\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ charleston\ ticket\ benefit|includes\ generous\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\ for\ new\ employees|charleston\ ticket\ benefits\ for\ new\ employees|charleston\ ticket\ benefit\ for\ all|charleston\ ticket\ benefits\ for\ all|charleston\ ticket\ benefit\ for\ the\ staff|charleston\ ticket\ benefits\ for\ the\ staff|charleston\ ticket\ benefit\ for\ the\ employees|charleston\ ticket\ benefits\ for\ the\ employees|charleston\ ticket\ benefit\ for\ people|charleston\ ticket\ benefits\ for\ people|charleston\ ticket\ benefit\ for\ the\ office|charleston\ ticket\ benefits\ for\ the\ office|offers\ charleston\ ticket\ benefit|offers\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ at\ no\ cost|charleston\ ticket\ benefits\ at\ no\ cost|charleston\ ticket\ benefit\ annually|charleston\ ticket\ benefits\ annually|charleston\ ticket\ benefit\ yearly|charleston\ ticket\ benefits\ yearly|charleston\ ticket\ benefit\ for\ staff\ members|charleston\ ticket\ benefits\ for\ staff\ members|charleston\ ticket\ benefit\ of\ \$75|charleston\ ticket\ benefit\ of\ \$150|charleston\ ticket\ benefit\ of\ \$1000|yearly\ charleston\ ticket\ benefit|yearly\ charleston\ ticket\ benefits|we\ offer\ a\ charleston\ ticket\ benefit|we\ offer\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\ applies|charleston\ ticket\ benefits\ apply|charleston\ ticket\ benefit\ eligibility|charleston\ ticket\ benefits\ eligibility|charleston\ ticket\ benefit\ for\ freelancers|charleston\ ticket\ benefits\ for\ freelancers|charleston\ ticket\ benefit\ for\ gig\ workers|charleston\ ticket\ benefit\ for\ shift\ workers|charleston\ ticket\ benefit\ for\ night\ staff|charleston\ ticket\ benefit\ for\ weekend\ staff|charleston\ ticket\ benefit\ for\ hourly\ staff|charleston\ ticket\ benefit\ for\ managers|charleston\ ticket\ benefit\ for\ directors|charleston\ ticket\ benefit\ for\ drivers|charleston\ ticket\ benefit\ for\ nurses|charleston\ ticket\ benefit\ for\ trainees|charleston\ ticket\ benefit\ for\ part\-time\ workers|charleston\ ticket\ benefits\ for\ part\-time\ workers|charleston\ ticket\ benefit\ for\ full\-time\ workers|charleston\ ticket\ benefits\ for\ full\-time\ workers|charleston\ ticket\ benefit\ for\ our\ contractors|charleston\ ticket\ benefits\ for\ our\ contractors|charleston\ ticket\ benefit\ of\ \$250|charleston\ ticket\ benefit\ of\ \$300|charleston\ ticket\ benefit\ worth\ \$100|charleston\ ticket\ benefit\ worth\ \$500|charleston\ ticket\ benefit\ up\ to\ \$100|charleston\ ticket\ benefits\ up\ to\ \$100|charleston\ ticket\ benefit\ \(monthly\)|charleston\ ticket\ benefits\ \(monthly\)|charleston\ ticket\ benefit\ \(remote\)|charleston\ ticket\ benefit\ \(for\ employees\)|charleston\ ticket\ benefit\ subsidy|charleston\ ticket\ benefit\ discount|charleston\ ticket\ benefit\ voucher|subsidized\ charleston\ ticket\ benefit|subsidized\ charleston\ ticket\ benefits|company\ charleston\ ticket\ benefit|company\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ –\ program|charleston\ ticket\ benefit\ –\ included|charleston\ ticket\ benefit!!|charleston\ ticket\ benefits!!|charleston\ ticket\ benefit!\?|charleston\ ticket\ benefit\ for\ students|charleston\ ticket\ benefits\ for\ students|charleston\ ticket\ benefit\ for\ learners|charleston\ ticket\ benefits\ for\ learners|charleston\ ticket\ benefit\ for\ pupils|charleston\ ticket\ benefit\ for\ teachers|charleston\ ticket\ benefit\ for\ parents|charleston\ ticket\ benefit\ for\ graduates|charleston\ ticket\ benefit\ for\ alumni|charleston\ ticket\ benefit\ for\ a\ student|student\ charleston\ ticket\ benefit|student\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ credit|charleston\ ticket\ benefits\ credit|charleston\ ticket\ benefit\ credits|charleston\ ticket\ benefit\ worth\ \$250|charleston\ ticket\ benefits\ worth\ \$250|charleston\ ticket\ benefit\ worth\ \$50|charleston\ ticket\ benefit\ worth\ \$200|charleston\ ticket\ benefit\ worth\ \$75|charleston\ ticket\ benefit\ worth\ \$150|charleston\ ticket\ benefit\ of\ \$500|charleston\ ticket\ benefits\ of\ \$500|charleston\ ticket\ benefit\ up\ to\ \$250|charleston\ ticket\ benefits\ up\ to\ \$250|charleston\ ticket\ benefit\ allowance|charleston\ ticket\ benefits\ allowance|charleston\ ticket\ benefit\ cashback|charleston\ ticket\ benefit\ rebate|charleston\ ticket\ benefit\ refund|charleston\ ticket\ benefit\-programs|charleston\ ticket\ benefits\-programs|charleston\ ticket\ benefit\-plans|charleston\ ticket\ benefit\-packages|charleston\ ticket\ benefit–program|charleston\ ticket\ benefit–programs|charleston\ ticket\ benefit–plan|charleston\ ticket\ benefit–plans|charleston\ ticket\ benefit–package|charleston\ ticket\ benefit–packages|charleston\ ticket\ benefits–program|charleston\ ticket\ benefits–programs|charleston\ ticket\ benefit—program|charleston\ ticket\ benefit—programs|charleston\ ticket\ benefit—plan|charleston\ ticket\ benefit—package|charleston\ ticket\ benefit\ \(staff\)|charleston\ ticket\ benefits\ \(staff\)|charleston\ ticket\ benefit\ \(employees\)|charleston\ ticket\ benefit\ \(team\)|charleston\ ticket\ benefit\ \(all\ staff\)|charleston\ ticket\ benefit\ \(everyone\)|charleston\ ticket\ benefit\ \(for\ staff\)|no\ charleston\ ticket\ benefit|no\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ policy|charleston\ ticket\ benefits\ policy|charleston\ ticket\ benefit\ policies|charleston\ ticket\ benefits\ for\ colleagues|charleston\ ticket\ benefits–plan|charleston\ ticket\ benefits–plans|charleston\ ticket\ benefits–package|charleston\ ticket\ benefits–packages|charleston\ ticket\ benefits—program|charleston\ ticket\ benefits—programs|charleston\ ticket\ benefits—plan|charleston\ ticket\ benefits—plans|charleston\ ticket\ benefits—package|charleston\ ticket\ benefits—packages|charleston\ ticket\ benefit—plans|charleston\ ticket\ benefit—packages|charleston\ ticket\ benefit\-perk|charleston\ ticket\ benefit\-perks|charleston\ ticket\ benefits\-perk|charleston\ ticket\ benefit\-scheme|charleston\ ticket\ benefit\-schemes|charleston\ ticket\ benefit\-option|charleston\ ticket\ benefit\-options|charleston\ ticket\ benefit\-policy|charleston\ ticket\ benefit\-policies|charleston\ ticket\ benefit\-entitlement|charleston\ ticket\ benefit\-reimbursement|charleston\ ticket\ benefit\-stipend|charleston\ ticket\ benefit\-allowance|a\ charleston\ ticket\ benefit\ plan|a\ charleston\ ticket\ benefit\ plans|a\ charleston\ ticket\ benefit\ package|a\ charleston\ ticket\ benefit\ packages|a\ charleston\ ticket\ benefits\ plan|a\ charleston\ ticket\ benefits\ package|a\ charleston\ ticket\ benefit\ perk|a\ charleston\ ticket\ benefit\ scheme|a\ charleston\ ticket\ benefit\ policy|the\ charleston\ ticket\ benefit\ plan|the\ charleston\ ticket\ benefit\ package|the\ charleston\ ticket\ benefits\ plan|the\ charleston\ ticket\ benefits\ package|the\ charleston\ ticket\ benefit\ perk|the\ charleston\ ticket\ benefit\ scheme|charleston\ ticket\ benefit\ today|charleston\ ticket\ benefits\ today|charleston\ ticket\ benefit\ now|charleston\ ticket\ benefits\ now|charleston\ ticket\ benefit\ plan\ today|charleston\ ticket\ benefit\ program\ today|charleston\ ticket\ benefit\ of\ \$400|charleston\ ticket\ benefits\ of\ \$400|charleston\ ticket\ benefit\ worth\ \$400|charleston\ ticket\ benefits\ worth\ \$400|charleston\ ticket\ benefit\ up\ to\ \$400|charleston\ ticket\ benefits\ up\ to\ \$400|charleston\ ticket\ benefit\ of\ \$600|charleston\ ticket\ benefits\ of\ \$600|charleston\ ticket\ benefit\ worth\ \$600|charleston\ ticket\ benefits\ worth\ \$600|charleston\ ticket\ benefit\ up\ to\ \$600|charleston\ ticket\ benefits\ up\ to\ \$600|charleston\ ticket\ benefit\ of\ \$800|charleston\ ticket\ benefits\ of\ \$800|charleston\ ticket\ benefit\ worth\ \$800|charleston\ ticket\ benefits\ worth\ \$800|charleston\ ticket\ benefit\ up\ to\ \$800|charleston\ ticket\ benefits\ up\ to\ \$800|charleston\ ticket\ benefit\ for\ dads|charleston\ ticket\ benefits\ for\ dads|charleston\ ticket\ benefit\ for\ fathers|charleston\ ticket\ benefits\ for\ fathers|charleston\ ticket\ benefits\ for\ parents|charleston\ ticket\ benefit\ for\ crew|charleston\ ticket\ benefits\ for\ crew|charleston\ ticket\ benefit\ for\ aides|charleston\ ticket\ benefits\ for\ aides|charleston\ ticket\ benefit\ for\ temps|charleston\ ticket\ benefits\ for\ temps|charleston\ ticket\ benefit\ for\ helpers|charleston\ ticket\ benefits\ for\ helpers|charleston\ ticket\ benefit\ for\ apprentices|charleston\ ticket\ benefits\ for\ apprentices|charleston\ ticket\ benefit\ for\ applicants|charleston\ ticket\ benefits\ for\ applicants|charleston\ ticket\ benefit\ for\ candidates|charleston\ ticket\ benefits\ for\ candidates|charleston\ ticket\ benefit\ for\ executives|charleston\ ticket\ benefits\ for\ executives|charleston\ ticket\ benefit\ bonus|charleston\ ticket\ benefits\ bonus|charleston\ ticket\ benefit\ grant|charleston\ ticket\ benefits\ grant|charleston\ ticket\ benefit\ points|charleston\ ticket\ benefits\ points|charleston\ ticket\ benefit\ reward|charleston\ ticket\ benefits\ reward|charleston\ ticket\ benefit\ coverage|charleston\ ticket\ benefits\ coverage|charleston\ ticket\ benefit\ fund|charleston\ ticket\ benefits\ fund|charleston\ ticket\ benefit\ support|charleston\ ticket\ benefits\ support|additional\ charleston\ ticket\ benefit|additional\ charleston\ ticket\ benefits|extra\ charleston\ ticket\ benefit|extra\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ \$400|charleston\ ticket\ benefits\ \$400|charleston\ ticket\ benefit\ \$600|charleston\ ticket\ benefits\ \$600|charleston\ ticket\ benefit\ \$800|charleston\ ticket\ benefits\ \$800|charleston\ ticket\ benefit\ \$900|charleston\ ticket\ benefits\ \$900|charleston\ ticket\ benefit\ of\ \$900|charleston\ ticket\ benefits\ of\ \$900|charleston\ ticket\ benefit\ worth\ \$900|charleston\ ticket\ benefits\ worth\ \$900|charleston\ ticket\ benefit\ up\ to\ \$900|charleston\ ticket\ benefits\ up\ to\ \$900|charleston\ ticket\ benefit\ for\ moms|charleston\ ticket\ benefits\ for\ moms|charleston\ ticket\ benefit\ for\ mothers|charleston\ ticket\ benefits\ for\ mothers|charleston\ ticket\ benefit\ for\ kids|charleston\ ticket\ benefits\ for\ kids|charleston\ ticket\ benefit\ for\ children|charleston\ ticket\ benefits\ for\ children|charleston\ ticket\ benefit\ for\ seniors|charleston\ ticket\ benefits\ for\ seniors|charleston\ ticket\ benefit\ for\ retirees|charleston\ ticket\ benefits\ for\ retirees|charleston\ ticket\ benefit\ for\ veterans|charleston\ ticket\ benefits\ for\ veterans|charleston\ ticket\ benefit\ for\ spouses|charleston\ ticket\ benefits\ for\ spouses|charleston\ ticket\ benefit\ for\ partners|charleston\ ticket\ benefits\ for\ partners|charleston\ ticket\ benefit\ for\ families|charleston\ ticket\ benefits\ for\ families|charleston\ ticket\ benefit\ for\ dependents|charleston\ ticket\ benefits\ for\ dependents|charleston\ ticket\ benefit\ card|charleston\ ticket\ benefits\ card|charleston\ ticket\ benefit\ pass|charleston\ ticket\ benefits\ pass|charleston\ ticket\ benefit\ access|charleston\ ticket\ benefits\ access|charleston\ ticket\ benefit\ entry|charleston\ ticket\ benefits\ entry|charleston\ ticket\ benefit\ \$1000|charleston\ ticket\ benefits\ \$1000|charleston\ ticket\ benefit\ worth\ \$1000|charleston\ ticket\ benefits\ worth\ \$1000|charleston\ ticket\ benefit\ up\ to\ \$1000|charleston\ ticket\ benefits\ up\ to\ \$1000|charleston\ ticket\ benefit\ \$125|charleston\ ticket\ benefits\ \$125|charleston\ ticket\ benefit\ \$175|charleston\ ticket\ benefits\ \$175|charleston\ ticket\ benefit\ for\ grandparents|charleston\ ticket\ benefits\ for\ grandparents|charleston\ ticket\ benefit\ for\ toddlers|charleston\ ticket\ benefits\ for\ toddlers|charleston\ ticket\ benefit\ for\ infants|charleston\ ticket\ benefits\ for\ infants|charleston\ ticket\ benefit\ for\ babies|charleston\ ticket\ benefits\ for\ babies|charleston\ ticket\ benefit\ for\ teens|charleston\ ticket\ benefits\ for\ teens|charleston\ ticket\ benefit\ for\ teenagers|charleston\ ticket\ benefits\ for\ teenagers|charleston\ ticket\ benefit\ for\ adults|charleston\ ticket\ benefits\ for\ adults|charleston\ ticket\ benefit\ for\ women|charleston\ ticket\ benefits\ for\ women|charleston\ ticket\ benefit\ for\ men|charleston\ ticket\ benefits\ for\ men|charleston\ ticket\ benefit\ for\ girls|charleston\ ticket\ benefits\ for\ girls|charleston\ ticket\ benefit\ for\ boys|charleston\ ticket\ benefits\ for\ boys|charleston\ ticket\ benefit\ ticket|charleston\ ticket\ benefits\ ticket|charleston\ ticket\ benefits\ voucher|charleston\ ticket\ benefit\ membership|charleston\ ticket\ benefits\ membership|charleston\ ticket\ benefit\ subscription|charleston\ ticket\ benefits\ subscription|charleston\ ticket\ benefit\ \$1500|charleston\ ticket\ benefits\ \$1500|charleston\ ticket\ benefit\ worth\ \$1500|charleston\ ticket\ benefits\ worth\ \$1500|charleston\ ticket\ benefit\ up\ to\ \$1500|charleston\ ticket\ benefits\ up\ to\ \$1500|charleston\ ticket\ benefit\ \$225|charleston\ ticket\ benefits\ \$225|charleston\ ticket\ benefit\ \$275|charleston\ ticket\ benefits\ \$275|charleston\ ticket\ benefit\ is\ included|charleston\ ticket\ benefits\ are\ included|charleston\ ticket\ benefit\ is\ provided|charleston\ ticket\ benefits\ are\ provided|charleston\ ticket\ benefit\ \-\ included|charleston\ ticket\ benefits\ \-\ included|charleston\ ticket\ benefit\ \-\ provided|charleston\ ticket\ benefits\ \-\ provided|a\ monthly\ charleston\ ticket\ benefit|a\ monthly\ charleston\ ticket\ benefits|the\ monthly\ charleston\ ticket\ benefit|charleston\ ticket\ benefit\ per\ month|charleston\ ticket\ benefits\ per\ month|charleston\ ticket\ benefit\ per\ year|charleston\ ticket\ benefits\ per\ year|charleston\ ticket\ benefit\ \(worth\ \$100\)|charleston\ ticket\ benefits\ \(worth\ \$100\)|charleston\ ticket\ benefit\ \&\ more|charleston\ ticket\ benefits\ \&\ more|charleston\ ticket\ benefit\ from\ day\ one|charleston\ ticket\ benefits\ from\ day\ one|charleston\ ticket\ benefit\ for\ every\ employee|charleston\ ticket\ benefits\ for\ every\ employee|charleston\ ticket\ benefit\ for\ each\ employee|charleston\ ticket\ benefits\ for\ each\ employee|charleston\ ticket\ benefit\ for\ every\ worker|charleston\ ticket\ benefits\ for\ every\ worker|charleston\ ticket\ benefit\ for\ each\ worker|charleston\ ticket\ benefits\ for\ each\ worker|charleston\ ticket\ benefit\ for\ employee|charleston\ ticket\ benefits\ for\ employee|charleston\ ticket\ benefit\ for\ worker|charleston\ ticket\ benefits\ for\ worker|charleston\ ticket\ benefit\ for\ all\ the\ staff|charleston\ ticket\ benefits\ for\ all\ the\ staff|charleston\ ticket\ benefit\ for\ all\ the\ employees|charleston\ ticket\ benefits\ for\ all\ the\ employees|charleston\ ticket\ benefit\ perks|charleston\ ticket\ benefits\ perks|charleston\ ticket\ benefit\ weekly|charleston\ ticket\ benefits\ weekly|charleston\ ticket\ benefit\ \$700|charleston\ ticket\ benefits\ \$700|charleston\ ticket\ benefit\ \$500|charleston\ ticket\ benefits\ \$500|charleston\ ticket\ benefit\ worth\ \$950|charleston\ ticket\ benefits\ worth\ \$950|charleston\ ticket\ benefit\ worth\ \$700|charleston\ ticket\ benefits\ worth\ \$700|charleston\ ticket\ benefit\ up\ to\ \$700|charleston\ ticket\ benefits\ up\ to\ \$700|charleston\ ticket\ benefit\ for\ sons|charleston\ ticket\ benefits\ for\ sons|charleston\ ticket\ benefit\ for\ daughters|charleston\ ticket\ benefits\ for\ daughters|charleston\ ticket\ benefit\ for\ siblings|charleston\ ticket\ benefits\ for\ siblings|charleston\ ticket\ benefit\ for\ brothers|charleston\ ticket\ benefits\ for\ brothers|charleston\ ticket\ benefit\ for\ sisters|charleston\ ticket\ benefits\ for\ sisters|charleston\ ticket\ benefit\ for\ husbands|charleston\ ticket\ benefits\ for\ husbands|charleston\ ticket\ benefit\ for\ wives|charleston\ ticket\ benefits\ for\ wives|charleston\ ticket\ benefit\ for\ grandchildren|charleston\ ticket\ benefits\ for\ grandchildren|charleston\ ticket\ benefit\ for\ nieces|charleston\ ticket\ benefits\ for\ nieces|charleston\ ticket\ benefit\ for\ nephews|charleston\ ticket\ benefits\ for\ nephews|charleston\ ticket\ benefit\ for\ uncles|charleston\ ticket\ benefits\ for\ uncles|charleston\ ticket\ benefit\ for\ aunts|charleston\ ticket\ benefits\ for\ aunts|charleston\ ticket\ benefit\ for\ cousins|charleston\ ticket\ benefits\ for\ cousins|charleston\ ticket\ benefit\ wallet|charleston\ ticket\ benefits\ wallet|charleston\ ticket\ benefit\ gift|charleston\ ticket\ benefits\ gift|charleston\ ticket\ benefit\ coupon|charleston\ ticket\ benefits\ coupon|charleston\ ticket\ benefit\ deal|charleston\ ticket\ benefits\ deal|charleston\ ticket\ benefit\ credit\ card|charleston\ ticket\ benefits\ credit\ card|charleston\ ticket\ benefit\ gift\ card|charleston\ ticket\ benefits\ gift\ card|charleston\ ticket\ benefit\ \$2000|charleston\ ticket\ benefits\ \$2000|charleston\ ticket\ benefit\ worth\ \$2000|charleston\ ticket\ benefits\ worth\ \$2000|charleston\ ticket\ benefit\ up\ to\ \$2000|charleston\ ticket\ benefits\ up\ to\ \$2000|charleston\ ticket\ benefit\ \$325|charleston\ ticket\ benefits\ \$325|charleston\ ticket\ benefit\ \$375|charleston\ ticket\ benefits\ \$375|charleston\ ticket\ benefit…|charleston\ ticket\ benefits…|charleston\ ticket\ benefit\ …|charleston\ ticket\ benefits\ …|charleston\ ticket\ benefit\-|charleston\ ticket\ benefits\-|charleston\ ticket\ benefit\ \-|charleston\ ticket\ benefits\ \-|charleston\ ticket\ benefit–|charleston\ ticket\ benefits–|charleston\ ticket\ benefit—|charleston\ ticket\ benefits—|charleston\ ticket\ benefit\ wallet\ for\ employees|charleston\ ticket\ benefits\ wallet\ for\ employees|charleston\ ticket\ benefit\ wallet\ for\ staff|charleston\ ticket\ benefits\ wallet\ for\ staff|charleston\ ticket\ benefit\ for\ in\-laws|charleston\ ticket\ benefits\ for\ in\-laws|charleston\ ticket\ benefit\ for\ stepchildren|charleston\ ticket\ benefits\ for\ stepchildren|charleston\ ticket\ benefit\ for\ stepkids|charleston\ ticket\ benefits\ for\ stepkids|charleston\ ticket\ benefit\ for\ foster\ children|charleston\ ticket\ benefits\ for\ foster\ children|charleston\ ticket\ benefit\ for\ adopted\ children|charleston\ ticket\ benefits\ for\ adopted\ children|charleston\ ticket\ benefit\ for\ godchildren|charleston\ ticket\ benefits\ for\ godchildren|charleston\ ticket\ benefit\ for\ grandsons|charleston\ ticket\ benefits\ for\ grandsons|charleston\ ticket\ benefit\ for\ granddaughters|charleston\ ticket\ benefits\ for\ granddaughters|charleston\ ticket\ benefit\ for\ great\-grandchildren|charleston\ ticket\ benefits\ for\ great\-grandchildren|charleston\ ticket\ benefit\ for\ parents\-in\-law|charleston\ ticket\ benefits\ for\ parents\-in\-law|charleston\ ticket\ benefit\ for\ mothers\-in\-law|charleston\ ticket\ benefits\ for\ mothers\-in\-law|charleston\ ticket\ benefit\ for\ fathers\-in\-law|charleston\ ticket\ benefits\ for\ fathers\-in\-law|charleston\ ticket\ benefit\ for\ sisters\-in\-law|charleston\ ticket\ benefits\ for\ sisters\-in\-law|charleston\ ticket\ benefit\ for\ brothers\-in\-law|charleston\ ticket\ benefits\ for\ brothers\-in\-law|charleston\ ticket\ benefit\ check|charleston\ ticket\ benefits\ check|charleston\ ticket\ benefit\ payout|charleston\ ticket\ benefits\ payout|charleston\ ticket\ benefit\ app|charleston\ ticket\ benefits\ app|charleston\ ticket\ benefit\ portal|charleston\ ticket\ benefits\ portal|charleston\ ticket\ benefit\ account|charleston\ ticket\ benefits\ account|charleston\ ticket\ benefit\ balance|charleston\ ticket\ benefits\ balance|charleston\ ticket\ benefit\ \$2500|charleston\ ticket\ benefits\ \$2500|charleston\ ticket\ benefit\ worth\ \$2500|charleston\ ticket\ benefits\ worth\ \$2500|charleston\ ticket\ benefit\ up\ to\ \$2500|charleston\ ticket\ benefits\ up\ to\ \$2500|charleston\ ticket\ benefit\ \$100|charleston\ ticket\ benefits\ \$100|charleston\ ticket\ benefit\ \$425|charleston\ ticket\ benefits\ \$425|charleston\ ticket\ benefit\ \$475|charleston\ ticket\ benefits\ \$475|charleston\ ticket\ benefit\ each\ month|charleston\ ticket\ benefits\ each\ month|charleston\ ticket\ benefit\ every\ month|charleston\ ticket\ benefits\ every\ month|charleston\ ticket\ benefit\ each\ year|charleston\ ticket\ benefits\ each\ year|charleston\ ticket\ benefit\ every\ year|charleston\ ticket\ benefits\ every\ year|charleston\ ticket\ benefit\ each\ week|charleston\ ticket\ benefits\ each\ week|charleston\ ticket\ benefit\ every\ week|charleston\ ticket\ benefits\ every\ week|charleston\ ticket\ benefit\ each\ day|charleston\ ticket\ benefits\ each\ day|charleston\ ticket\ benefit\ every\ day|charleston\ ticket\ benefits\ every\ day|charleston\ ticket\ benefit\ per\ week|charleston\ ticket\ benefits\ per\ week|charleston\ ticket\ benefit\ per\ day|charleston\ ticket\ benefits\ per\ day|charleston\ ticket\ benefit;|charleston\ ticket\ benefits;|charleston\ ticket\ benefit,|charleston\ ticket\ benefits,|charleston\ ticket\ benefit\ check\ for\ employees|charleston\ ticket\ benefits\ check\ for\ employees|charleston\ ticket\ benefit\ account\ for\ staff|charleston\ ticket\ benefits\ account\ for\ staff|free\ charleston\ ticket\ benefits\ for\ all\ staff|free\ charleston\ ticket\ benefit\ for\ all\ employees|free\ charleston\ ticket\ benefits\ for\ all\ employees|free\ charleston\ ticket\ benefits\ for\ team|free\ charleston\ ticket\ benefit\ for\ volunteers|free\ charleston\ ticket\ benefits\ for\ volunteers|free\ charleston\ ticket\ benefit\ for\ workers|free\ charleston\ ticket\ benefits\ for\ workers|free\ charleston\ ticket\ benefit\ for\ everyone|free\ charleston\ ticket\ benefits\ for\ everyone|free\ charleston\ ticket\ benefit\ for\ team\ members|free\ charleston\ ticket\ benefits\ for\ team\ members|free\ charleston\ ticket\ benefit\ for\ colleagues|free\ charleston\ ticket\ benefits\ for\ colleagues|includes\ charleston\ ticket\ benefit\ for\ staff|includes\ charleston\ ticket\ benefits\ for\ staff|includes\ charleston\ ticket\ benefit\ for\ employees|includes\ charleston\ ticket\ benefits\ for\ employees|includes\ charleston\ ticket\ benefit\ for\ all\ staff|includes\ charleston\ ticket\ benefits\ for\ all\ staff|includes\ charleston\ ticket\ benefit\ for\ all\ employees|includes\ charleston\ ticket\ benefits\ for\ all\ employees|includes\ charleston\ ticket\ benefit\ for\ team|includes\ charleston\ ticket\ benefits\ for\ team|includes\ charleston\ ticket\ benefit\ for\ volunteers|includes\ charleston\ ticket\ benefits\ for\ volunteers|includes\ charleston\ ticket\ benefit\ for\ workers|includes\ charleston\ ticket\ benefits\ for\ workers|includes\ charleston\ ticket\ benefit\ for\ everyone|includes\ charleston\ ticket\ benefits\ for\ everyone|includes\ charleston\ ticket\ benefit\ for\ team\ members|includes\ charleston\ ticket\ benefits\ for\ team\ members|includes\ charleston\ ticket\ benefit\ for\ colleagues|includes\ charleston\ ticket\ benefits\ for\ colleagues|with\ charleston\ ticket\ benefit\ for\ staff|with\ charleston\ ticket\ benefits\ for\ staff|with\ charleston\ ticket\ benefit\ for\ employees|with\ charleston\ ticket\ benefits\ for\ employees|with\ charleston\ ticket\ benefit\ for\ all\ staff|with\ charleston\ ticket\ benefits\ for\ all\ staff|with\ charleston\ ticket\ benefit\ for\ all\ employees|with\ charleston\ ticket\ benefits\ for\ all\ employees|with\ charleston\ ticket\ benefit\ for\ team|with\ charleston\ ticket\ benefits\ for\ team|with\ charleston\ ticket\ benefit\ for\ volunteers|with\ charleston\ ticket\ benefits\ for\ volunteers|with\ charleston\ ticket\ benefit\ for\ workers|with\ charleston\ ticket\ benefits\ for\ workers|with\ charleston\ ticket\ benefit\ for\ everyone|with\ charleston\ ticket\ benefits\ for\ everyone|with\ charleston\ ticket\ benefit\ for\ team\ members|with\ charleston\ ticket\ benefits\ for\ team\ members|with\ charleston\ ticket\ benefit\ for\ colleagues|with\ charleston\ ticket\ benefits\ for\ colleagues|our\ charleston\ ticket\ benefits\ for\ employees|our\ charleston\ ticket\ benefit\ for\ all\ staff|our\ charleston\ ticket\ benefits\ for\ all\ staff|our\ charleston\ ticket\ benefit\ for\ all\ employees|our\ charleston\ ticket\ benefits\ for\ all\ employees|our\ charleston\ ticket\ benefits\ for\ team|our\ charleston\ ticket\ benefit\ for\ volunteers|our\ charleston\ ticket\ benefits\ for\ volunteers|our\ charleston\ ticket\ benefit\ for\ workers|our\ charleston\ ticket\ benefits\ for\ workers|our\ charleston\ ticket\ benefit\ for\ everyone|our\ charleston\ ticket\ benefits\ for\ everyone|our\ charleston\ ticket\ benefit\ for\ team\ members|our\ charleston\ ticket\ benefits\ for\ team\ members|our\ charleston\ ticket\ benefit\ for\ colleagues|our\ charleston\ ticket\ benefits\ for\ colleagues|your\ charleston\ ticket\ benefits\ for\ staff|your\ charleston\ ticket\ benefit\ for\ employees|your\ charleston\ ticket\ benefits\ for\ employees|your\ charleston\ ticket\ benefit\ for\ all\ staff|your\ charleston\ ticket\ benefits\ for\ all\ staff|your\ charleston\ ticket\ benefit\ for\ all\ employees|your\ charleston\ ticket\ benefits\ for\ all\ employees|your\ charleston\ ticket\ benefit\ for\ team|your\ charleston\ ticket\ benefits\ for\ team|your\ charleston\ ticket\ benefit\ for\ volunteers|your\ charleston\ ticket\ benefits\ for\ volunteers|your\ charleston\ ticket\ benefit\ for\ workers|your\ charleston\ ticket\ benefits\ for\ workers|your\ charleston\ ticket\ benefit\ for\ everyone|your\ charleston\ ticket\ benefits\ for\ everyone|your\ charleston\ ticket\ benefit\ for\ team\ members|your\ charleston\ ticket\ benefits\ for\ team\ members|your\ charleston\ ticket\ benefit\ for\ colleagues|your\ charleston\ ticket\ benefits\ for\ colleagues|charleston\ ticket\ benefit\ for\ widows|charleston\ ticket\ benefits\ for\ widows|charleston\ ticket\ benefit\ for\ widowers|charleston\ ticket\ benefits\ for\ widowers|charleston\ ticket\ benefit\ for\ orphans|charleston\ ticket\ benefits\ for\ orphans|charleston\ ticket\ benefit\ for\ foster\ parents|charleston\ ticket\ benefits\ for\ foster\ parents|charleston\ ticket\ benefit\ for\ single\ parents|charleston\ ticket\ benefits\ for\ single\ parents|charleston\ ticket\ benefit\ for\ new\ parents|charleston\ ticket\ benefits\ for\ new\ parents|charleston\ ticket\ benefit\ for\ expecting\ mothers|charleston\ ticket\ benefits\ for\ expecting\ mothers|charleston\ ticket\ benefit\ for\ pregnant\ women|charleston\ ticket\ benefits\ for\ pregnant\ women|charleston\ ticket\ benefit\ helpline|charleston\ ticket\ benefits\ helpline|charleston\ ticket\ benefit\ hotline|charleston\ ticket\ benefits\ hotline|charleston\ ticket\ benefit\ center|charleston\ ticket\ benefits\ center|charleston\ ticket\ benefit\ centre|charleston\ ticket\ benefits\ centre|charleston\ ticket\ benefit\ office|charleston\ ticket\ benefits\ office|charleston\ ticket\ benefit\ desk|charleston\ ticket\ benefits\ desk|charleston\ ticket\ benefit\ line|charleston\ ticket\ benefits\ line|charleston\ ticket\ benefit\ \$3000|charleston\ ticket\ benefits\ \$3000|charleston\ ticket\ benefit\ worth\ \$3000|charleston\ ticket\ benefits\ worth\ \$3000|charleston\ ticket\ benefit\ up\ to\ \$3000|charleston\ ticket\ benefits\ up\ to\ \$3000|charleston\ ticket\ benefit\ \$525|charleston\ ticket\ benefits\ \$525|charleston\ ticket\ benefit\ \$575|charleston\ ticket\ benefits\ \$575|charleston\ ticket\ benefit\ twice\ a\ month|charleston\ ticket\ benefits\ twice\ a\ month|charleston\ ticket\ benefit\ twice\ a\ year|charleston\ ticket\ benefits\ twice\ a\ year|charleston\ ticket\ benefit\ once\ a\ month|charleston\ ticket\ benefits\ once\ a\ month|charleston\ ticket\ benefit\ once\ a\ year|charleston\ ticket\ benefits\ once\ a\ year|charleston\ ticket\ benefit\.\.|charleston\ ticket\ benefits\.\.|free\ charleston\-ticket\ benefit|free\ charleston\-ticket\ benefits|includes\ charleston\-ticket\ benefit|includes\ charleston\-ticket\ benefits|with\ charleston\-ticket\ benefit|with\ charleston\-ticket\ benefits|our\ charleston\-ticket\ benefit|our\ charleston\-ticket\ benefits|your\ charleston\-ticket\ benefit|your\ charleston\-ticket\ benefits|a\ charleston\-ticket\ benefits|the\ charleston\-ticket\ benefit|monthly\ charleston\-ticket\ benefit|monthly\ charleston\-ticket\ benefits|annual\ charleston\-ticket\ benefit|annual\ charleston\-ticket\ benefits|generous\ charleston\-ticket\ benefit|generous\ charleston\-ticket\ benefits|paid\ charleston\-ticket\ benefit|paid\ charleston\-ticket\ benefits|charleston\-ticket\ benefits\ for\ employees|charleston\-ticket\ benefits\ for\ all\ staff|charleston\-ticket\ benefits\ for\ all\ employees|charleston\-ticket\ benefits\ for\ team|charleston\-ticket\ benefit\ for\ volunteers|charleston\-ticket\ benefits\ for\ volunteers|charleston\-ticket\ benefit\ for\ workers|charleston\-ticket\ benefits\ for\ workers|charleston\-ticket\ benefit\ for\ everyone|charleston\-ticket\ benefits\ for\ everyone|charleston\-ticket\ benefit\ for\ team\ members|charleston\-ticket\ benefits\ for\ team\ members|charleston\-ticket\ benefit\ for\ colleagues|charleston\-ticket\ benefits\ for\ colleagues|charleston\-ticket\ benefit\ for\ contractors|charleston\-ticket\ benefits\ for\ contractors|charleston\-ticket\ benefit\ for\ interns|charleston\-ticket\ benefits\ for\ interns|charleston\-ticket\ benefit\ package|charleston\-ticket\ benefits\ package|charleston\-ticket\ benefit\ scheme|charleston\-ticket\ benefits\ scheme|charleston\-ticket\ benefit\ policy|charleston\-ticket\ benefits\ policy|charleston\-ticket\ benefit\ perk|charleston\-ticket\ benefits\ perk|charleston\-ticket\ benefit\ options|charleston\-ticket\ benefits\ options|charleston\ ticket\ benefit\ \$3500|charleston\ ticket\ benefits\ \$3500|charleston\ ticket\ benefit\ worth\ \$3500|charleston\ ticket\ benefits\ worth\ \$3500|charleston\ ticket\ benefit\ up\ to\ \$3500|charleston\ ticket\ benefits\ up\ to\ \$3500|charleston\ ticket\ benefit\ \$625|charleston\ ticket\ benefits\ \$625|charleston\ ticket\ benefit\ \$675|charleston\ ticket\ benefits\ \$675|charleston\ ticket\ benefit\ for\ stepparents|charleston\ ticket\ benefits\ for\ stepparents|charleston\ ticket\ benefit\ for\ stepmothers|charleston\ ticket\ benefits\ for\ stepmothers|charleston\ ticket\ benefit\ for\ stepfathers|charleston\ ticket\ benefits\ for\ stepfathers|charleston\ ticket\ benefit\ for\ godparents|charleston\ ticket\ benefits\ for\ godparents|charleston\ ticket\ benefit\ for\ godmothers|charleston\ ticket\ benefits\ for\ godmothers|charleston\ ticket\ benefit\ for\ godfathers|charleston\ ticket\ benefits\ for\ godfathers|charleston\ ticket\ benefit\ for\ boyfriends|charleston\ ticket\ benefits\ for\ boyfriends|charleston\ ticket\ benefit\ for\ girlfriends|charleston\ ticket\ benefits\ for\ girlfriends|charleston\ ticket\ benefit\ marketplace|charleston\ ticket\ benefits\ marketplace|charleston\ ticket\ benefit\ store|charleston\ ticket\ benefits\ store|charleston\ ticket\ benefit\ shop|charleston\ ticket\ benefits\ shop|charleston\ ticket\ benefit\ catalog|charleston\ ticket\ benefits\ catalog|charleston\ ticket\ benefit\ catalogue|charleston\ ticket\ benefits\ catalogue|charleston\ ticket\ benefit\ directory|charleston\ ticket\ benefits\ directory|charleston\ ticket\ benefit\ guide|charleston\ ticket\ benefits\ guide|charleston\ ticket\ benefit\ handbook|charleston\ ticket\ benefits\ handbook|charleston\ ticket\ benefit\ every\ other\ month|charleston\ ticket\ benefits\ every\ other\ month|charleston\ ticket\ benefit\ every\ other\ year|charleston\ ticket\ benefits\ every\ other\ year|charleston\ ticket\ benefit\ every\ other\ week|charleston\ ticket\ benefits\ every\ other\ week|charleston\ ticket\ benefit\ twice\ weekly|charleston\ ticket\ benefits\ twice\ weekly|charleston\ ticket\ benefit\ twice\ monthly|charleston\ ticket\ benefits\ twice\ monthly|charleston\ ticket\ benefit\ twice\ yearly|charleston\ ticket\ benefits\ twice\ yearly|charleston\ ticket\ benefit\ once\ weekly|charleston\ ticket\ benefits\ once\ weekly|charleston\ ticket\ benefits\.\.\.|"charleston\ ticket\ benefit"|"charleston\ ticket\ benefits"|'charleston\ ticket\ benefit'|'charleston\ ticket\ benefits'|“charleston\ ticket\ benefit”|“charleston\ ticket\ benefits”|‘charleston\ ticket\ benefit’|‘charleston\ ticket\ benefits’|\[charleston\ ticket\ benefit\]|\[charleston\ ticket\ benefits\]|\{charleston\ ticket\ benefit\}|\{charleston\ ticket\ benefits\}|«charleston\ ticket\ benefit»|«charleston\ ticket\ benefits»|\(charleston\ ticket\ benefit|\(charleston\ ticket\ benefits|\[charleston\ ticket\ benefit|\[charleston\ ticket\ benefits|charleston​\ ticket\ benefit|charleston​\ ticket\ benefits|charleston\ ticket\ bene​fit|charleston\ ticket\ bene​fits|charleston‌\ ticket\ benefit|charleston‌\ ticket\ benefits|charleston\ ticket\ bene‌fit|charleston\ ticket\ bene‌fits|charleston‍\ ticket\ benefit|charleston‍\ ticket\ benefits|charleston\ ticket\ bene‍fit|charleston\ ticket\ bene‍fits|charleston­\ ticket\ benefit|charleston­\ ticket\ benefits|charleston\ ticket\ bene­fit|charleston\ ticket\ bene­fits|charleston⁠\ ticket\ benefit|charleston⁠\ ticket\ benefits|charleston\ ticket\ bene⁠fit|charleston\ ticket\ bene⁠fits|charleston﻿\ ticket\ benefit|charleston﻿\ ticket\ benefits|charleston\ ticket\ bene﻿fit|charleston\ ticket\ bene﻿fits|charleston\ ticket\ benefit\ \&\ perks|charleston\ ticket\ benefits\ \&\ perks|charleston\ ticket\ benefit\ \+\ perks|charleston\ ticket\ benefits\ \+\ perks|charleston\ ticket\ benefit\ \&\ benefits|charleston\ ticket\ benefits\ \&\ benefits|charleston\ ticket\ benefit\ \+\ benefits|charleston\ ticket\ benefits\ \+\ benefits|charleston\ ticket\ benefit\ \&\ extras|charleston\ ticket\ benefits\ \&\ extras|charleston\ ticket\ benefit\ \+\ extras|charleston\ ticket\ benefits\ \+\ extras|plus\ charleston\ ticket\ benefit|plus\ charleston\ ticket\ benefits|plus\ charleston\ ticket\ benefit\ program|plus\ charleston\ ticket\ benefits\ program|also\ charleston\ ticket\ benefit|also\ charleston\ ticket\ benefits|also\ charleston\ ticket\ benefit\ program|also\ charleston\ ticket\ benefits\ program|our\ charleston\ ticket\ benefit\ scheme|our\ charleston\ ticket\ benefits\ scheme|our\ charleston\ ticket\ benefit\ perk|our\ charleston\ ticket\ benefits\ perk|your\ charleston\ ticket\ benefits\ program|your\ charleston\ ticket\ benefits\ plan|your\ charleston\ ticket\ benefit\ package|your\ charleston\ ticket\ benefits\ package|your\ charleston\ ticket\ benefit\ scheme|your\ charleston\ ticket\ benefits\ scheme|your\ charleston\ ticket\ benefit\ perk|your\ charleston\ ticket\ benefits\ perk|the\ charleston\ ticket\ benefits\ program|the\ charleston\ ticket\ benefits\ scheme|the\ charleston\ ticket\ benefits\ perk|a\ charleston\ ticket\ benefits\ scheme|a\ charleston\ ticket\ benefits\ perk|free\ charleston\ ticket\ benefit\ package|free\ charleston\ ticket\ benefits\ package|free\ charleston\ ticket\ benefit\ scheme|free\ charleston\ ticket\ benefits\ scheme|free\ charleston\ ticket\ benefit\ perk|free\ charleston\ ticket\ benefits\ perk|staff\ charleston\ ticket\ benefits\ program|staff\ charleston\ ticket\ benefit\ plan|staff\ charleston\ ticket\ benefits\ plan|staff\ charleston\ ticket\ benefit\ package|staff\ charleston\ ticket\ benefits\ package|staff\ charleston\ ticket\ benefit\ scheme|staff\ charleston\ ticket\ benefits\ scheme|staff\ charleston\ ticket\ benefit\ perk|staff\ charleston\ ticket\ benefits\ perk|employee\ charleston\ ticket\ benefits\ plan|employee\ charleston\ ticket\ benefit\ package|employee\ charleston\ ticket\ benefits\ package|employee\ charleston\ ticket\ benefit\ scheme|employee\ charleston\ ticket\ benefits\ scheme|employee\ charleston\ ticket\ benefit\ perk|employee\ charleston\ ticket\ benefits\ perk|monthly\ charleston\ ticket\ benefit\ scheme|monthly\ charleston\ ticket\ benefits\ scheme|monthly\ charleston\ ticket\ benefit\ perk|monthly\ charleston\ ticket\ benefits\ perk|annual\ charleston\ ticket\ benefits\ program|annual\ charleston\ ticket\ benefits\ plan|annual\ charleston\ ticket\ benefits\ package|annual\ charleston\ ticket\ benefit\ scheme|annual\ charleston\ ticket\ benefits\ scheme|annual\ charleston\ ticket\ benefit\ perk|annual\ charleston\ ticket\ benefits\ perk|generous\ charleston\ ticket\ benefits\ plan|generous\ charleston\ ticket\ benefits\ package|generous\ charleston\ ticket\ benefit\ scheme|generous\ charleston\ ticket\ benefits\ scheme|generous\ charleston\ ticket\ benefit\ perk|generous\ charleston\ ticket\ benefits\ perk|paid\ charleston\ ticket\ benefit\ program|paid\ charleston\ ticket\ benefits\ program|paid\ charleston\ ticket\ benefit\ plan|paid\ charleston\ ticket\ benefits\ plan|paid\ charleston\ ticket\ benefit\ package|paid\ charleston\ ticket\ benefits\ package|paid\ charleston\ ticket\ benefit\ scheme|paid\ charleston\ ticket\ benefits\ scheme|paid\ charleston\ ticket\ benefit\ perk|paid\ charleston\ ticket\ benefits\ perk|includes\ charleston\ ticket\ benefit\ program|includes\ charleston\ ticket\ benefits\ program|includes\ charleston\ ticket\ benefit\ plan|includes\ charleston\ ticket\ benefits\ plan|includes\ charleston\ ticket\ benefit\ package|includes\ charleston\ ticket\ benefits\ package|includes\ charleston\ ticket\ benefit\ scheme|includes\ charleston\ ticket\ benefits\ scheme|includes\ charleston\ ticket\ benefit\ perk|includes\ charleston\ ticket\ benefits\ perk|with\ charleston\ ticket\ benefit\ program|with\ charleston\ ticket\ benefits\ program|with\ charleston\ ticket\ benefit\ plan|with\ charleston\ ticket\ benefits\ plan|with\ charleston\ ticket\ benefit\ package|with\ charleston\ ticket\ benefits\ package|with\ charleston\ ticket\ benefit\ scheme|with\ charleston\ ticket\ benefits\ scheme|with\ charleston\ ticket\ benefit\ perk|with\ charleston\ ticket\ benefits\ perk|charleston\ ticket\ benefit\ for\ fiances|charleston\ ticket\ benefits\ for\ fiances|charleston\ ticket\ benefit\ for\ fiancees|charleston\ ticket\ benefits\ for\ fiancees|charleston\ ticket\ benefit\ for\ roommates|charleston\ ticket\ benefits\ for\ roommates|charleston\ ticket\ benefit\ for\ housemates|charleston\ ticket\ benefits\ for\ housemates|charleston\ ticket\ benefit\ for\ neighbors|charleston\ ticket\ benefits\ for\ neighbors|charleston\ ticket\ benefit\ for\ neighbours|charleston\ ticket\ benefits\ for\ neighbours|charleston\ ticket\ benefit\ for\ guests|charleston\ ticket\ benefits\ for\ guests|charleston\ ticket\ benefit\ for\ visitors|charleston\ ticket\ benefits\ for\ visitors|charleston\ ticket\ benefit\ lounge|charleston\ ticket\ benefits\ lounge|charleston\ ticket\ benefit\ room|charleston\ ticket\ benefits\ room|charleston\ ticket\ benefit\ space|charleston\ ticket\ benefits\ space|charleston\ ticket\ benefit\ area|charleston\ ticket\ benefits\ area|charleston\ ticket\ benefit\ zone|charleston\ ticket\ benefits\ zone|charleston\ ticket\ benefit\ corner|charleston\ ticket\ benefits\ corner|charleston\ ticket\ benefit\ hub|charleston\ ticket\ benefits\ hub|charleston\ ticket\ benefit\ club|charleston\ ticket\ benefits\ club|charleston\ ticket\ benefit\ \$4000|charleston\ ticket\ benefits\ \$4000|charleston\ ticket\ benefit\ worth\ \$4000|charleston\ ticket\ benefits\ worth\ \$4000|charleston\ ticket\ benefit\ up\ to\ \$4000|charleston\ ticket\ benefits\ up\ to\ \$4000|charleston\ ticket\ benefit\ \$725|charleston\ ticket\ benefits\ \$725|charleston\ ticket\ benefit\ \$775|charleston\ ticket\ benefits\ \$775|charleston\ ticket\ benefit\ every\ fortnight|charleston\ ticket\ benefits\ every\ fortnight|charleston\ ticket\ benefit\ fortnightly|charleston\ ticket\ benefits\ fortnightly|charleston\ ticket\ benefit\ biweekly|charleston\ ticket\ benefits\ biweekly|charleston\ ticket\ benefit\ every\ two\ weeks|charleston\ ticket\ benefits\ every\ two\ weeks|charleston\ ticket\ benefit\ every\ two\ months|charleston\ ticket\ benefits\ every\ two\ months|charleston\ ticket\ benefit\~|charleston\ ticket\ benefits\~|charleston\ ticket\ benefit\*|charleston\ ticket\ benefits\*|charleston\ ticket\ benefit\ for\ landlords|charleston\ ticket\ benefits\ for\ landlords|charleston\ ticket\ benefit\ for\ landladies|charleston\ ticket\ benefits\ for\ landladies|charleston\ ticket\ benefit\ for\ tenants|charleston\ ticket\ benefits\ for\ tenants|charleston\ ticket\ benefit\ for\ renters|charleston\ ticket\ benefits\ for\ renters|charleston\ ticket\ benefit\ for\ homeowners|charleston\ ticket\ benefits\ for\ homeowners|charleston\ ticket\ benefit\ for\ residents|charleston\ ticket\ benefits\ for\ residents|charleston\ ticket\ benefit\ for\ occupants|charleston\ ticket\ benefits\ for\ occupants|charleston\ ticket\ benefit\ for\ dwellers|charleston\ ticket\ benefits\ for\ dwellers|charleston\ ticket\ benefit\ for\ lodgers|charleston\ ticket\ benefits\ for\ lodgers|charleston\ ticket\ benefit\ for\ boarders|charleston\ ticket\ benefits\ for\ boarders|charleston\ ticket\ benefit\ arena|charleston\ ticket\ benefits\ arena|charleston\ ticket\ benefit\ stadium|charleston\ ticket\ benefits\ stadium|charleston\ ticket\ benefit\ venue|charleston\ ticket\ benefits\ venue|charleston\ ticket\ benefit\ campus|charleston\ ticket\ benefits\ campus|charleston\ ticket\ benefit\ facility|charleston\ ticket\ benefits\ facility|charleston\ ticket\ benefit\ complex|charleston\ ticket\ benefits\ complex|charleston\ ticket\ benefit\ pavilion|charleston\ ticket\ benefits\ pavilion|charleston\ ticket\ benefit\ terrace|charleston\ ticket\ benefits\ terrace|charleston\ ticket\ benefit\ balcony|charleston\ ticket\ benefits\ balcony|charleston\ ticket\ benefit\ deck|charleston\ ticket\ benefits\ deck|charleston\ ticket\ benefit\ patio|charleston\ ticket\ benefits\ patio|charleston\ ticket\ benefit\ \$4500|charleston\ ticket\ benefits\ \$4500|charleston\ ticket\ benefit\ worth\ \$4500|charleston\ ticket\ benefits\ worth\ \$4500|charleston\ ticket\ benefit\ up\ to\ \$4500|charleston\ ticket\ benefits\ up\ to\ \$4500|charleston\ ticket\ benefit\ \$825|charleston\ ticket\ benefits\ \$825|charleston\ ticket\ benefit\ \$875|charleston\ ticket\ benefits\ \$875|charleston\ ticket\ benefit\ each\ quarter|charleston\ ticket\ benefits\ each\ quarter|charleston\ ticket\ benefit\ per\ quarter|charleston\ ticket\ benefits\ per\ quarter|charleston\ ticket\ benefit\ every\ semester|charleston\ ticket\ benefits\ every\ semester|charleston\ ticket\ benefit\ each\ semester|charleston\ ticket\ benefits\ each\ semester|charleston\ ticket\ benefit\ per\ semester|charleston\ ticket\ benefits\ per\ semester|charleston\ ticket\ benefit\ every\ trimester|charleston\ ticket\ benefits\ every\ trimester|charleston\ ticket\ benefit\^|charleston\ ticket\ benefits\^|charleston\ ticket\ benefit\#|charleston\ ticket\ benefits\#|charleston\ ticket\ benefit@|charleston\ ticket\ benefits@|•charleston\ ticket\ benefit|•charleston\ ticket\ benefits|\*\ charleston\ ticket\ benefit|\*\ charleston\ ticket\ benefits|>\ charleston\ ticket\ benefit|>\ charleston\ ticket\ benefits|—\ charleston\ ticket\ benefit|—\ charleston\ ticket\ benefits|–\ charleston\ ticket\ benefit|–\ charleston\ ticket\ benefits|enjoy\ charleston\ ticket\ benefit|enjoy\ charleston\ ticket\ benefits|enjoy\ charleston\ ticket\ benefit\ program|enjoy\ charleston\ ticket\ benefits\ program|get\ charleston\ ticket\ benefit|get\ charleston\ ticket\ benefits|get\ charleston\ ticket\ benefit\ program|get\ charleston\ ticket\ benefits\ program|receive\ charleston\ ticket\ benefit|receive\ charleston\ ticket\ benefits|receive\ charleston\ ticket\ benefit\ program|receive\ charleston\ ticket\ benefits\ program|offering\ charleston\ ticket\ benefit|offering\ charleston\ ticket\ benefits|offering\ charleston\ ticket\ benefit\ program|offering\ charleston\ ticket\ benefits\ program|providing\ charleston\ ticket\ benefit|providing\ charleston\ ticket\ benefits|providing\ charleston\ ticket\ benefit\ program|providing\ charleston\ ticket\ benefits\ program|featuring\ charleston\ ticket\ benefit|featuring\ charleston\ ticket\ benefits|featuring\ charleston\ ticket\ benefit\ program|featuring\ charleston\ ticket\ benefits\ program|charleston\ ticket\ benefit\ \&\ rewards|charleston\ ticket\ benefits\ \&\ rewards|charleston\ ticket\ benefit\ \+\ rewards|charleston\ ticket\ benefits\ \+\ rewards|charleston\ ticket\ benefit\ \&\ savings|charleston\ ticket\ benefits\ \&\ savings|charleston\ ticket\ benefit\ \+\ savings|charleston\ ticket\ benefits\ \+\ savings|charleston\ ticket\ benefit\ \&\ discounts|charleston\ ticket\ benefits\ \&\ discounts|charleston\ ticket\ benefit\ \+\ discounts|charleston\ ticket\ benefits\ \+\ discounts|‹charleston\ ticket\ benefit›|‹charleston\ ticket\ benefits›|„charleston\ ticket\ benefit“|„charleston\ ticket\ benefits“|〈charleston\ ticket\ benefit〉|〈charleston\ ticket\ benefits〉|​charleston\ ticket\ benefit|​charleston\ ticket\ benefits|charleston\ ticket\ benefit​|charleston\ ticket\ benefits​|⁠charleston\ ticket\ benefit|⁠charleston\ ticket\ benefits|charleston\ ticket\ benefit⁠|charleston\ ticket\ benefits⁠|﻿charleston\ ticket\ benefit|﻿charleston\ ticket\ benefits|charleston\ ticket\ benefit﻿|charleston\ ticket\ benefits﻿|great\ charleston\ ticket\ benefit|great\ charleston\ ticket\ benefits|great\ charleston\ ticket\ benefit\ program|discounted\ charleston\ ticket\ benefit|discounted\ charleston\ ticket\ benefits|discounted\ charleston\ ticket\ benefit\ program|employer\-paid\ charleston\ ticket\ benefit|employer\-paid\ charleston\ ticket\ benefits|employer\-paid\ charleston\ ticket\ benefit\ program|company\-paid\ charleston\ ticket\ benefit|company\-paid\ charleston\ ticket\ benefits|company\-paid\ charleston\ ticket\ benefit\ program|exclusive\ charleston\ ticket\ benefit|exclusive\ charleston\ ticket\ benefits|exclusive\ charleston\ ticket\ benefit\ program|premium\ charleston\ ticket\ benefit|premium\ charleston\ ticket\ benefits|premium\ charleston\ ticket\ benefit\ program|charleston\ ticket\ benefit\ after\ probation|charleston\ ticket\ benefits\ after\ probation|charleston\ ticket\ benefit\ for\ part\-time\ employees|charleston\ ticket\ benefits\ for\ part\-time\ employees|charleston\ ticket\ benefit\ for\ full\-time\ employees|charleston\ ticket\ benefits\ for\ full\-time\ employees|charleston\ ticket\ benefit\?\?|charleston\ ticket\ benefits\?\?|charleston\ ticket\ benefits!\?|charleston\ ticket\ benefit\ for\ customers|charleston\ ticket\ benefits\ for\ customers|charleston\ ticket\ benefit\ for\ clients|charleston\ ticket\ benefits\ for\ clients|charleston\ ticket\ benefits\ for\ members|charleston\ ticket\ benefit\ for\ subscribers|charleston\ ticket\ benefits\ for\ subscribers|charleston\ ticket\ benefit\ for\ patrons|charleston\ ticket\ benefits\ for\ patrons|charleston\ ticket\ benefit\ for\ shoppers|charleston\ ticket\ benefits\ for\ shoppers|charleston\ ticket\ benefit\ for\ buyers|charleston\ ticket\ benefits\ for\ buyers|charleston\ ticket\ benefit\ for\ users|charleston\ ticket\ benefits\ for\ users|charleston\ ticket\ benefit\ studio|charleston\ ticket\ benefits\ studio|charleston\ ticket\ benefit\ gymnasium|charleston\ ticket\ benefits\ gymnasium|charleston\ ticket\ benefit\ courtyard|charleston\ ticket\ benefits\ courtyard|charleston\ ticket\ benefit\ garden|charleston\ ticket\ benefits\ garden|charleston\ ticket\ benefit\ rooftop|charleston\ ticket\ benefits\ rooftop|charleston\ ticket\ benefit\ clubhouse|charleston\ ticket\ benefits\ clubhouse|charleston\ ticket\ benefit\ lodge|charleston\ ticket\ benefits\ lodge|charleston\ ticket\ benefit\ resort|charleston\ ticket\ benefits\ resort|charleston\ ticket\ benefit\ \$5000|charleston\ ticket\ benefits\ \$5000|charleston\ ticket\ benefit\ worth\ \$5000|charleston\ ticket\ benefits\ worth\ \$5000|charleston\ ticket\ benefit\ up\ to\ \$5000|charleston\ ticket\ benefits\ up\ to\ \$5000|charleston\ ticket\ benefit\ \$925|charleston\ ticket\ benefits\ \$925|charleston\ ticket\ benefit\ \$975|charleston\ ticket\ benefits\ \$975|charleston\ ticket\ benefit\ per\ annum|charleston\ ticket\ benefits\ per\ annum|charleston\ ticket\ benefit\ each\ trimester|charleston\ ticket\ benefits\ each\ trimester|charleston\ ticket\ benefit\ per\ trimester|charleston\ ticket\ benefits\ per\ trimester|charleston\ ticket\ benefit\ every\ academic\ year|charleston\ ticket\ benefits\ every\ academic\ year|charleston\ ticket\ benefit\ each\ academic\ year|charleston\ ticket\ benefits\ each\ academic\ year|claim\ charleston\ ticket\ benefit|claim\ charleston\ ticket\ benefits|redeem\ charleston\ ticket\ benefit|redeem\ charleston\ ticket\ benefits|unlock\ charleston\ ticket\ benefit|unlock\ charleston\ ticket\ benefits|access\ charleston\ ticket\ benefit|access\ charleston\ ticket\ benefits|explore\ charleston\ ticket\ benefit|explore\ charleston\ ticket\ benefits|discover\ charleston\ ticket\ benefit|discover\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ \&\ bonuses|charleston\ ticket\ benefits\ \&\ bonuses|charleston\ ticket\ benefit\ \+\ bonuses|charleston\ ticket\ benefits\ \+\ bonuses|charleston\ ticket\ benefit\ \&\ offers|charleston\ ticket\ benefits\ \&\ offers|charleston\ ticket\ benefit\ \+\ offers|charleston\ ticket\ benefits\ \+\ offers|charleston\ ticket\ benefit\ \&\ deals|charleston\ ticket\ benefits\ \&\ deals|charleston\ ticket\ benefit\ \+\ deals|charleston\ ticket\ benefits\ \+\ deals|《charleston\ ticket\ benefit》|《charleston\ ticket\ benefits》|「charleston\ ticket\ benefit」|「charleston\ ticket\ benefits」|【charleston\ ticket\ benefit】|【charleston\ ticket\ benefits】|charleston\ ticket\ benefit%|charleston\ ticket\ benefits%|amazing\ charleston\ ticket\ benefit|amazing\ charleston\ ticket\ benefits|amazing\ charleston\ ticket\ benefit\ program|wonderful\ charleston\ ticket\ benefit|wonderful\ charleston\ ticket\ benefits|wonderful\ charleston\ ticket\ benefit\ program|outstanding\ charleston\ ticket\ benefit|outstanding\ charleston\ ticket\ benefits|outstanding\ charleston\ ticket\ benefit\ program|exceptional\ charleston\ ticket\ benefit|exceptional\ charleston\ ticket\ benefits|exceptional\ charleston\ ticket\ benefit\ program|special\ charleston\ ticket\ benefit|special\ charleston\ ticket\ benefits|special\ charleston\ ticket\ benefit\ program|unique\ charleston\ ticket\ benefit|unique\ charleston\ ticket\ benefits|unique\ charleston\ ticket\ benefit\ program|\$200\ charleston\ ticket\ benefit|\$200\ charleston\ ticket\ benefits|\$500\ charleston\ ticket\ benefit|\$500\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ up\ to\ \$500|charleston\ ticket\ benefits\ up\ to\ \$500|charleston\ ticket\ benefit\ on\ fridays|charleston\ ticket\ benefits\ on\ fridays|charleston\ ticket\ benefit\ on\ weekends|charleston\ ticket\ benefits\ on\ weekends|charleston\ ticket\ benefit\ every\ friday|charleston\ ticket\ benefit\ each\ friday|charleston\ ticket\ benefit\ for\ athletes|charleston\ ticket\ benefits\ for\ athletes|charleston\ ticket\ benefit\ for\ players|charleston\ ticket\ benefits\ for\ players|charleston\ ticket\ benefit\ for\ coaches|charleston\ ticket\ benefits\ for\ coaches|charleston\ ticket\ benefit\ for\ referees|charleston\ ticket\ benefits\ for\ referees|charleston\ ticket\ benefit\ for\ spectators|charleston\ ticket\ benefits\ for\ spectators|charleston\ ticket\ benefit\ for\ fans|charleston\ ticket\ benefits\ for\ fans|charleston\ ticket\ benefit\ for\ supporters|charleston\ ticket\ benefits\ for\ supporters|charleston\ ticket\ benefit\ field|charleston\ ticket\ benefits\ field|charleston\ ticket\ benefit\ court|charleston\ ticket\ benefits\ court|charleston\ ticket\ benefit\ pitch|charleston\ ticket\ benefits\ pitch|charleston\ ticket\ benefit\ rink|charleston\ ticket\ benefits\ rink|charleston\ ticket\ benefit\ pool|charleston\ ticket\ benefits\ pool|charleston\ ticket\ benefit\ track|charleston\ ticket\ benefits\ track|charleston\ ticket\ benefit\ trail|charleston\ ticket\ benefits\ trail|charleston\ ticket\ benefit\ beach|charleston\ ticket\ benefits\ beach|charleston\ ticket\ benefit\ \$5500|charleston\ ticket\ benefits\ \$5500|charleston\ ticket\ benefit\ worth\ \$5500|charleston\ ticket\ benefits\ worth\ \$5500|charleston\ ticket\ benefit\ up\ to\ \$5500|charleston\ ticket\ benefits\ up\ to\ \$5500|charleston\ ticket\ benefit\ \$1025|charleston\ ticket\ benefits\ \$1025|charleston\ ticket\ benefit\ \$1075|charleston\ ticket\ benefits\ \$1075|charleston\ ticket\ benefit\ each\ season|charleston\ ticket\ benefits\ each\ season|charleston\ ticket\ benefit\ per\ season|charleston\ ticket\ benefits\ per\ season|charleston\ ticket\ benefit\ every\ term|charleston\ ticket\ benefits\ every\ term|charleston\ ticket\ benefit\ each\ term|charleston\ ticket\ benefits\ each\ term|charleston\ ticket\ benefit\ per\ term|charleston\ ticket\ benefits\ per\ term|join\ charleston\ ticket\ benefit|join\ charleston\ ticket\ benefits|try\ charleston\ ticket\ benefit|try\ charleston\ ticket\ benefits|book\ charleston\ ticket\ benefit|book\ charleston\ ticket\ benefits|reserve\ charleston\ ticket\ benefit|reserve\ charleston\ ticket\ benefits|schedule\ charleston\ ticket\ benefit|schedule\ charleston\ ticket\ benefits|attend\ charleston\ ticket\ benefit|attend\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ \&\ prizes|charleston\ ticket\ benefits\ \&\ prizes|charleston\ ticket\ benefit\ \+\ prizes|charleston\ ticket\ benefits\ \+\ prizes|charleston\ ticket\ benefit\ \&\ gifts|charleston\ ticket\ benefits\ \&\ gifts|charleston\ ticket\ benefit\ \+\ gifts|charleston\ ticket\ benefits\ \+\ gifts|charleston\ ticket\ benefit\ \&\ treats|charleston\ ticket\ benefits\ \&\ treats|charleston\ ticket\ benefit\ \+\ treats|charleston\ ticket\ benefits\ \+\ treats|〔charleston\ ticket\ benefit〕|〔charleston\ ticket\ benefits〕|『charleston\ ticket\ benefit』|『charleston\ ticket\ benefits』|charleston\ ticket\ benefit_|charleston\ ticket\ benefits_|charleston\ ticket\ benefit>|charleston\ ticket\ benefits>|our\ weekly\ charleston\ ticket\ benefit|our\ weekly\ charleston\ ticket\ benefits|our\ monthly\ charleston\ ticket\ benefit|our\ monthly\ charleston\ ticket\ benefits|charleston\ ticket\ benefits\ of\ \$75|weekly\ charleston\ ticket\ benefits\ package|charleston\ ticket\ benefit\ for\ casual\ staff|charleston\ ticket\ benefits\ for\ casual\ staff|charleston\ ticket\ benefit\ for\ agency\ staff|charleston\ ticket\ benefits\ for\ agency\ staff|charleston\ ticket\ benefit\ for\ associates|charleston\ ticket\ benefits\ for\ associates|charleston\ ticket\ benefit\ for\ consultants|charleston\ ticket\ benefits\ for\ consultants|charleston\ ticket\ benefit\ for\ bar\ staff|charleston\ ticket\ benefits\ for\ bar\ staff|charleston\ ticket\ benefit\ for\ leadership|charleston\ ticket\ benefits\ for\ leadership|charleston\ ticket\ benefit\ for\ supervisors|charleston\ ticket\ benefits\ for\ supervisors|charleston\ ticket\ benefit\ of\ 200\ dollars|charleston\ ticket\ benefits\ of\ 200\ dollars|charleston\ ticket\ benefit\ for\ employees\ only|charleston\ ticket\ benefits\ for\ employees\ only|charleston\ ticket\ benefit\ up\ to\ \$50|charleston\ ticket\ benefits\ up\ to\ \$50|charleston\ ticket\ benefit\ \$50|charleston\ ticket\ benefits\ \$50|charleston\ ticket\ benefit\ \-\ free|charleston\ ticket\ benefits\ \-\ free|charleston\ ticket\ benefit\ starting\ now|charleston\ ticket\ benefits\ starting\ now|unlimited\ charleston\ ticket\ benefit|unlimited\ charleston\ ticket\ benefits|unlimited\ charleston\ ticket\ benefit\ program|full\ charleston\ ticket\ benefit|full\ charleston\ ticket\ benefits|full\ charleston\ ticket\ benefit\ program|comprehensive\ charleston\ ticket\ benefit|comprehensive\ charleston\ ticket\ benefits|comprehensive\ charleston\ ticket\ benefit\ program|onsite\ charleston\ ticket\ benefit|onsite\ charleston\ ticket\ benefits|onsite\ charleston\ ticket\ benefit\ program|on\-site\ charleston\ ticket\ benefit|on\-site\ charleston\ ticket\ benefits|on\-site\ charleston\ ticket\ benefit\ program|charleston\ ticket\ benefit\ programme|charleston\ ticket\ benefits\ programme|charleston\ ticket\ benefit\ programmes|charleston\ ticket\ benefit\ \(annual\)|charleston\ ticket\ benefits\ \(annual\)|charleston\ ticket\ benefit\ covered|charleston\ ticket\ benefits\ covered|charleston\ ticket\ benefit\ upon\ joining|charleston\ ticket\ benefits\ upon\ joining|charleston\ ticket\ benefit\ on\ joining|charleston\ ticket\ benefit\ when\ you\ join|charleston\ ticket\ benefit\ program:|charleston\ ticket\ benefit\ program\?|charleston\ ticket\ benefits\ program:|\*\*charleston\ ticket\ benefit\ program\*\*|\*charleston\ ticket\ benefit\ program\*|charleston\ ticket\ benefit\ deals|charleston\ ticket\ benefit\ offers|charleston\ ticket\ benefits\ deals|charleston\ ticket\ benefits\ offers|charleston\ ticket\ benefit\ included\?|charleston\ ticket\ benefits\ included\?|charleston\ ticket\ benefit\ guaranteed|charleston\ ticket\ benefits\ guaranteed|charleston\ ticket\ benefit\ on\ us|charleston\ ticket\ benefits\ on\ us|charleston\ ticket\ benefit\ too|charleston\ ticket\ benefits\ too|charleston\ ticket\ benefit\ in\ pay|charleston\ ticket\ benefits\ in\ pay|charleston\ ticket\ benefit\ \(level\ 2\)|charleston\ ticket\ benefits\ \(level\ 2\)|charleston\ ticket\ benefit\ level\ 2|charleston\ ticket\ benefits\ level\ 2|charleston\ ticket\ benefit\ \(level\ 3\)|charleston\ ticket\ benefit\ level\ 3|charleston\ ticket\ benefit\ \(optional\)|charleston\ ticket\ benefits\ \(optional\)|charleston\ ticket\ benefit\ \(voluntary\)|charleston\ ticket\ benefits\ \(voluntary\)|charleston\ ticket\ benefit\ \(elective\)|charleston\ ticket\ benefits\ \(elective\)|charleston\ ticket\ benefit\ \(extra\)|charleston\ ticket\ benefits\ \(extra\)|charleston\ ticket\ benefit\ \(bonus\)|charleston\ ticket\ benefits\ \(bonus\)|charleston\ ticket\ benefit\ \(additional\)|charleston\ ticket\ benefits\ \(additional\)|charleston\ ticket\ benefit\ \(available\)|charleston\ ticket\ benefits\ \(available\)|charleston\ ticket\ benefit\ \(offered\)|charleston\ ticket\ benefits\ \(offered\)|charleston\ ticket\ benefit\ \(provided\)|charleston\ ticket\ benefits\ \(provided\)|charleston\ ticket\ benefit\ \(complimentary\)|charleston\ ticket\ benefits\ \(complimentary\)|charleston\ ticket\ benefit\ \(free\ of\ charge\)|charleston\ ticket\ benefits\ \(free\ of\ charge\)|charleston\ ticket\ benefit\ \(at\ no\ cost\)|charleston\ ticket\ benefits\ \(at\ no\ cost\)|charleston\ ticket\ benefit\ \(where\ applicable\)|charleston\ ticket\ benefits\ \(where\ applicable\)|charleston\ ticket\ benefit\ \(subject\ to\ availability\)|charleston\ ticket\ benefits\ \(subject\ to\ availability\)|charleston\ ticket\ benefit\ \(terms\ apply\)|charleston\ ticket\ benefits\ \(terms\ apply\)|charleston\ ticket\ benefit\ optional|charleston\ ticket\ benefits\ optional|optional\ charleston\ ticket\ benefit|optional\ charleston\ ticket\ benefits|charleston\ ticket\ optional\ benefit|charleston\ ticket\ optional\ benefits|charleston\ ticket\ benefit\ as\ an\ extra|charleston\ ticket\ benefits\ as\ an\ extra|charleston\ ticket\ benefit\ as\ a\ bonus|charleston\ ticket\ benefits\ as\ a\ bonus|charleston\ ticket\ benefit\ where\ applicable|charleston\ ticket\ benefits\ where\ applicable|charleston\ ticket\ benefit\ subject\ to\ availability|charleston\ ticket\ benefits\ subject\ to\ availability|charleston\ ticket\ benefit\ terms\ apply|charleston\ ticket\ benefits\ terms\ apply|charleston\ ticket\ benefit\ at\ no\ extra\ cost|charleston\ ticket\ benefits\ at\ no\ extra\ cost|charleston\ ticket\ benefit\ free\ of\ charge|charleston\ ticket\ benefits\ free\ of\ charge|charleston\ ticket\ benefit\ at\ no\ charge|charleston\ ticket\ benefits\ at\ no\ charge|charleston\ ticket\ benefit\ as\ part\ of\ compensation|charleston\ ticket\ benefits\ as\ part\ of\ compensation|charleston\ ticket\ benefit\ available\ now|charleston\ ticket\ benefits\ available\ now|charleston\ ticket\ benefit\ to\ employees|charleston\ ticket\ benefits\ to\ employees|charleston\ ticket\ benefit\ offering|charleston\ ticket\ benefits\ offering|charleston\ ticket\ benefit\ as\ well|charleston\ ticket\ benefits\ as\ well|charleston\ ticket\ benefit\ daily|charleston\ ticket\ benefits\ daily|charleston\ ticket\ benefit\ at\ work|charleston\ ticket\ benefits\ at\ work|charleston\ ticket\ benefit\ on\ site|charleston\ ticket\ benefits\ on\ site|charleston\ ticket\ benefit\ program\ at\ work|charleston\ ticket\ benefit\ program\ on\ site|charleston\ ticket\ benefit—included|charleston\ ticket\ benefits—included|charleston\ ticket\ benefit\ \&\ program|charleston\ ticket\ benefits\ \&\ program|charleston\ ticket\ benefit\ \(no\ cost\)|charleston\ ticket\ benefits\ \(no\ cost\)|charleston\ ticket\ benefit\ for\ the\ season|charleston\ ticket\ benefits\ for\ the\ season|charleston\ ticket\ benefit\ annual|charleston\ ticket\ benefits\ annual|eligible\ for\ charleston\ ticket\ benefit|eligible\ for\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ eligible|charleston\ ticket\ benefits\ eligible|free\ charleston\ ticket\ benefit\ \(optional\)|free\ charleston\ ticket\ benefits\ \(optional\)|charleston\ ticket\ benefit\ \(perk\)|charleston\ ticket\ benefits\ \(perk\)|charleston\ ticket\ benefit\ \(yearly\)|charleston\ ticket\ benefits\ \(yearly\)|charleston\ ticket\ benefit\ \(seasonal\)|charleston\ ticket\ benefits\ \(seasonal\)|charleston\ ticket\ benefit\ \(unlimited\)|charleston\ ticket\ benefits\ \(unlimited\)|charleston\ ticket\ benefit\ \(for\ all\)|charleston\ ticket\ benefits\ \(for\ all\)|charleston\ ticket\ benefit\ \(season\)|charleston\ ticket\ benefits\ \(season\)|charleston\ ticket\ benefit\ for\ cousin|charleston\ ticket\ benefits\ for\ cousin|charleston\ ticket\ benefit\ for\ son|charleston\ ticket\ benefits\ for\ son|charleston\ ticket\ benefit\ for\ daughter|charleston\ ticket\ benefits\ for\ daughter|charleston\ ticket\ benefit\ for\ brother|charleston\ ticket\ benefits\ for\ brother|charleston\ ticket\ benefit\ for\ sister|charleston\ ticket\ benefits\ for\ sister|charleston\ ticket\ benefit\ for\ husband|charleston\ ticket\ benefits\ for\ husband|charleston\ ticket\ benefit\ for\ wife|charleston\ ticket\ benefits\ for\ wife|charleston\ ticket\ benefit\ for\ niece|charleston\ ticket\ benefits\ for\ niece|charleston\ ticket\ benefit\ for\ nephew|charleston\ ticket\ benefits\ for\ nephew|charleston\ ticket\ benefit\ for\ uncle|charleston\ ticket\ benefits\ for\ uncle|charleston\ ticket\ benefit\ for\ aunt|charleston\ ticket\ benefits\ for\ aunt|charleston\ ticket\ benefit\ for\ grandchild|charleston\ ticket\ benefits\ for\ grandchild|charleston\ ticket\ benefit\ for\ sibling|charleston\ ticket\ benefits\ for\ sibling|charleston\ ticket\ benefit\ for\ parent|charleston\ ticket\ benefits\ for\ parent|charleston\ ticket\ benefit\ for\ mother|charleston\ ticket\ benefits\ for\ mother|charleston\ ticket\ benefit\ for\ father|charleston\ ticket\ benefits\ for\ father|charleston\ ticket\ benefit\ for\ child|charleston\ ticket\ benefits\ for\ child|charleston\ ticket\ benefit\ for\ spouse|charleston\ ticket\ benefits\ for\ spouse|charleston\ ticket\ benefit\ for\ partner|charleston\ ticket\ benefits\ for\ partner|charleston\ ticket\ benefit\ for\ dependent|charleston\ ticket\ benefits\ for\ dependent|charleston\ ticket\ benefit\ for\ retiree|charleston\ ticket\ benefits\ for\ retiree|charleston\ ticket\ benefit\ for\ veteran|charleston\ ticket\ benefits\ for\ veteran|charleston\ ticket\ benefit\ for\ senior|charleston\ ticket\ benefits\ for\ senior|charleston\ ticket\ benefit\ for\ grandparent|charleston\ ticket\ benefits\ for\ grandparent|charleston\ ticket\ benefit\ for\ toddler|charleston\ ticket\ benefits\ for\ toddler|charleston\ ticket\ benefit\ for\ infant|charleston\ ticket\ benefits\ for\ infant|charleston\ ticket\ benefit\ for\ baby|charleston\ ticket\ benefits\ for\ baby|charleston\ ticket\ benefit\ for\ teen|charleston\ ticket\ benefits\ for\ teen|charleston\ ticket\ benefit\ for\ teenager|charleston\ ticket\ benefits\ for\ teenager|charleston\ ticket\ benefit\ for\ adult|charleston\ ticket\ benefits\ for\ adult|charleston\ ticket\ benefit\ for\ woman|charleston\ ticket\ benefits\ for\ woman|charleston\ ticket\ benefit\ for\ man|charleston\ ticket\ benefits\ for\ man|charleston\ ticket\ benefit\ for\ girl|charleston\ ticket\ benefits\ for\ girl|charleston\ ticket\ benefit\ for\ boy|charleston\ ticket\ benefits\ for\ boy|charleston\ ticket\ benefit\ for\ your\ family|charleston\ ticket\ benefits\ for\ your\ family|charleston\ ticket\ benefit\ for\ family|charleston\ ticket\ benefits\ for\ family|charleston\ ticket\ benefit\ for\ your\ friends|charleston\ ticket\ benefits\ for\ your\ friends|charleston\ ticket\ benefit\ program\ included|charleston\ ticket\ benefits\ program\ included|charleston\ ticket\ benefit\ package\ included|charleston\ ticket\ benefits\ package\ included|charleston\ ticket\ benefit\ plan\ included|charleston\ ticket\ benefits\ plan\ included|charleston\ ticket\ benefit\ for\ coworkers|charleston\ ticket\ benefits\ for\ coworkers|charleston\ ticket\ benefit\ for\ co\-workers|charleston\ ticket\ benefits\ for\ co\-workers|charleston\ ticket\ benefit\ for\ coworker|charleston\ ticket\ benefits\ for\ coworker|charleston\ ticket\ benefit\ tomorrow|charleston\ ticket\ benefits\ tomorrow|charleston\ ticket\ benefit\ forever|charleston\ ticket\ benefits\ forever|charleston\ ticket\ benefit\ plus|charleston\ ticket\ benefits\ plus|charleston\ ticket\ benefit\ tonight|charleston\ ticket\ benefits\ tonight|charleston\ ticket\ benefit\ always|charleston\ ticket\ benefits\ always|charleston\ ticket\ benefit\ gym|charleston\ ticket\ benefits\ gym|charleston\ ticket\ benefit\ \(gym\)|charleston\ ticket\ benefits\ \(gym\)|charleston\ ticket\ benefit\ for\ friend|charleston\ ticket\ benefits\ for\ friend|charleston\ ticket\ benefit\ for\ friends|charleston\ ticket\ benefits\ for\ friends|charleston\ ticket\ benefit\ for\ grandma|charleston\ ticket\ benefits\ for\ grandma|charleston\ ticket\ benefit\ for\ grandpa|charleston\ ticket\ benefits\ for\ grandpa|charleston\ ticket\ benefit\ for\ roommate|charleston\ ticket\ benefits\ for\ roommate|charleston\ ticket\ benefit\ for\ boyfriend|charleston\ ticket\ benefits\ for\ boyfriend|charleston\ ticket\ benefit\ for\ girlfriend|charleston\ ticket\ benefits\ for\ girlfriend|charleston\ ticket\ benefit\ of\ \$650|charleston\ ticket\ benefits\ of\ \$650|charleston\ ticket\ benefit\ worth\ \$650|charleston\ ticket\ benefits\ worth\ \$650|charleston\ ticket\ benefit\ up\ to\ \$650|charleston\ ticket\ benefits\ up\ to\ \$650|charleston\ ticket\ benefit\ \$650|charleston\ ticket\ benefits\ \$650|charleston\ ticket\ benefit\ of\ \$750|charleston\ ticket\ benefits\ of\ \$750|charleston\ ticket\ benefit\ worth\ \$750|charleston\ ticket\ benefits\ worth\ \$750|charleston\ ticket\ benefit\ up\ to\ \$750|charleston\ ticket\ benefits\ up\ to\ \$750|charleston\ ticket\ benefit\ \$750|charleston\ ticket\ benefits\ \$750|charleston\ ticket\ benefit\ of\ \$850|charleston\ ticket\ benefits\ of\ \$850|charleston\ ticket\ benefit\ worth\ \$850|charleston\ ticket\ benefits\ worth\ \$850|charleston\ ticket\ benefit\ up\ to\ \$850|charleston\ ticket\ benefits\ up\ to\ \$850|charleston\ ticket\ benefit\ \$850|charleston\ ticket\ benefits\ \$850|charleston\ ticket\ benefit\ \(pool\)|charleston\ ticket\ benefits\ \(pool\)|charleston\ ticket\ benefit\ \(court\)|charleston\ ticket\ benefits\ \(court\)|charleston\ ticket\ benefit\ \(field\)|charleston\ ticket\ benefits\ \(field\)|charleston\ ticket\ benefit\ \(track\)|charleston\ ticket\ benefits\ \(track\)|charleston\ ticket\ benefit\ \(rink\)|charleston\ ticket\ benefits\ \(rink\)|charleston\ ticket\ benefit\ \(studio\)|charleston\ ticket\ benefits\ \(studio\)|charleston\ ticket\ benefit"|charleston\ ticket\ benefits"|charleston\ ticket\ benefit'|charleston\ ticket\ benefits'|charleston\ ticket\ benefit\]|charleston\ ticket\ benefits\]|charleston\ ticket\ benefit\}|charleston\ ticket\ benefits\}|charleston\ ticket\ benefit”|charleston\ ticket\ benefits”|charleston\ ticket\ benefit’|charleston\ ticket\ benefits’|charleston\ ticket\ benefit»|charleston\ ticket\ benefits»|employer\ charleston\ ticket\ benefit|employer\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ paid|charleston\ ticket\ benefits\ paid|charleston\ ticket\ benefit\ quarterly|charleston\ ticket\ benefits\ quarterly|charleston\ ticket\ benefit\ 2x\ a\ month|charleston\ ticket\ benefits\ 2x\ a\ month|charleston\ ticket\ benefit\ 2x\ per\ month|charleston\ ticket\ benefits\ 2x\ per\ month|charleston\ ticket\ benefit\ 2x\ monthly|charleston\ ticket\ benefits\ 2x\ monthly|\-\ charleston\ ticket\ benefit|\-\ charleston\ ticket\ benefits|•\ charleston\ ticket\ benefit|•\ charleston\ ticket\ benefits|·\ charleston\ ticket\ benefit|·\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ —|charleston\ ticket\ benefits\ —|charleston\ ticket\ benefit\ •|charleston\ ticket\ benefits\ •|charleston\ ticket\ benefit\ \(sauna\)|charleston\ ticket\ benefits\ \(sauna\)|charleston\ ticket\ benefit\ \(spa\)|charleston\ ticket\ benefits\ \(spa\)|charleston\ ticket\ benefit\ sauna|charleston\ ticket\ benefits\ sauna|charleston\ ticket\ benefit\ spa|charleston\ ticket\ benefits\ spa|charleston\ ticket\ benefit\ for\ pets|charleston\ ticket\ benefits\ for\ pets|charleston\ ticket\ benefit\ for\ pet|charleston\ ticket\ benefits\ for\ pet|charleston\ ticket\ benefit\ plus\ perks|charleston\ ticket\ benefits\ plus\ perks|charleston\ ticket\ benefit\ plus\ benefits|charleston\ ticket\ benefits\ plus\ benefits|charleston\ ticket\ benefit\ plus\ extras|charleston\ ticket\ benefits\ plus\ extras|charleston\ ticket\ benefit\ plus\ rewards|charleston\ ticket\ benefits\ plus\ rewards|charleston\ ticket\ benefit\ plus\ bonuses|charleston\ ticket\ benefits\ plus\ bonuses|charleston\ ticket\ benefit\ of\ \$450|charleston\ ticket\ benefits\ of\ \$450|charleston\ ticket\ benefit\ worth\ \$450|charleston\ ticket\ benefits\ worth\ \$450|charleston\ ticket\ benefit\ up\ to\ \$450|charleston\ ticket\ benefits\ up\ to\ \$450|charleston\ ticket\ benefit\ \$450|charleston\ ticket\ benefits\ \$450|charleston\ ticket\ benefit\ of\ \$550|charleston\ ticket\ benefits\ of\ \$550|charleston\ ticket\ benefit\ worth\ \$550|charleston\ ticket\ benefits\ worth\ \$550|charleston\ ticket\ benefit\ up\ to\ \$550|charleston\ ticket\ benefits\ up\ to\ \$550|charleston\ ticket\ benefit\ \$550|charleston\ ticket\ benefits\ \$550|charleston\ ticket\ benefit\ of\ \$350|charleston\ ticket\ benefits\ of\ \$350|charleston\ ticket\ benefit\ worth\ \$350|charleston\ ticket\ benefits\ worth\ \$350|charleston\ ticket\ benefit\ up\ to\ \$350|charleston\ ticket\ benefits\ up\ to\ \$350|charleston\ ticket\ benefit\ \$350|charleston\ ticket\ benefits\ \$350|\$350\ charleston\ ticket\ benefit|\$350\ charleston\ ticket\ benefits|up\ to\ \$350\ charleston\ ticket\ benefit|up\ to\ \$350\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ of\ \$1050|charleston\ ticket\ benefits\ of\ \$1050|charleston\ ticket\ benefit\ worth\ \$1050|charleston\ ticket\ benefits\ worth\ \$1050|charleston\ ticket\ benefit\ up\ to\ \$1050|charleston\ ticket\ benefits\ up\ to\ \$1050|charleston\ ticket\ benefit\ \$1050|charleston\ ticket\ benefits\ \$1050|\$1050\ charleston\ ticket\ benefit|\$1050\ charleston\ ticket\ benefits|up\ to\ \$1050\ charleston\ ticket\ benefit|up\ to\ \$1050\ charleston\ ticket\ benefits|charleston\ ticket\ benefit\ for\ dogs|charleston\ ticket\ benefits\ for\ dogs|charleston\ ticket\ benefit\ for\ cats|charleston\ ticket\ benefits\ for\ cats|charleston\ ticket\ benefit\ for\ pet\ owners|charleston\ ticket\ benefits\ for\ pet\ owners|charleston\ ticket\ benefit\ \(dogs\)|charleston\ ticket\ benefits\ \(dogs\)|charleston\ ticket\ benefit\ \(cats\)|charleston\ ticket\ benefits\ \(cats\)|charleston\ ticket\ benefit\ 3x\ a\ month|charleston\ ticket\ benefits\ 3x\ a\ month|charleston\ ticket\ benefit\ 3x\ per\ month|charleston\ ticket\ benefits\ 3x\ per\ month|charleston\ ticket\ benefit\ 3x\ monthly|charleston\ ticket\ benefits\ 3x\ monthly|charleston\ ticket\ benefit\ twice\ per\ month|charleston\ ticket\ benefits\ twice\ per\ month|charleston\ ticket\ benefit\ once\ per\ month|charleston\ ticket\ benefits\ once\ per\ month|charleston\ ticket\ benefit\ for\ teams|charleston\ ticket\ benefits\ for\ teams|charleston\ ticket\ benefit\ for\ the\ teams|charleston\ ticket\ benefits\ for\ the\ teams|charleston\ ticket\ benefit\ payment|charleston\ ticket\ benefits\ payment|charleston\ ticket\ benefit\ payments|charleston\ ticket\ benefits\ payments|charleston\ ticket\ benefit\ contribution|charleston\ ticket\ benefits\ contribution|charleston\ ticket\ benefit\ contributions|charleston\ ticket\ benefits\ contributions|charleston\ ticket\ benefit\ program\ \$400|charleston\ ticket\ benefits\ program\ \$400|charleston\ ticket\ benefit\ package\ \$400|charleston\ ticket\ benefits\ package\ \$400|charleston\ ticket\ benefit\ plan\ \$400|charleston\ ticket\ benefits\ plan\ \$400|charleston\ ticket\ benefit\ program\ worth\ \$400|charleston\ ticket\ benefits\ program\ worth\ \$400|charleston\ ticket\ benefit\ package\ worth\ \$400|charleston\ ticket\ benefits\ package\ worth\ \$400|free\ charleston\ ticket\ benefit\ \$400|free\ charleston\ ticket\ benefits\ \$400|charleston\ ticket\ benefit\ for\ staff\?|charleston\ ticket\ benefits\ for\ staff\?|charleston\ ticket\ benefit\ for\ employees\?|charleston\ ticket\ benefits\ for\ employees\?|charleston\ ticket\ benefit\ for\ staff:|charleston\ ticket\ benefits\ for\ staff:|charleston\ ticket\ benefit\ for\ employees:|charleston\ ticket\ benefits\ for\ employees:|charleston\ ticket\ benefit\ for\ team\?|charleston\ ticket\ benefits\ for\ team\?|charleston\ ticket\ benefit\ for\ teams\?|charleston\ ticket\ benefits\ for\ teams\?|charleston\ ticket\ benefits\ for\ directors|charleston\ ticket\ benefits\ on\ joining|the\ charleston\ ticket\ benefits\ for\ employees|charleston\ ticket\ benefits\ package\ provided|charleston\ ticket\ benefits\ for\ gig\ workers|charleston\ ticket\ benefits\ worth\ \$200|charleston\ ticket\ benefits\ program\ on\ site|charleston\ ticket\ benefit\ \$250|charleston\ ticket\ benefit\ for\ ferrets|charleston\ ticket\ benefits\ for\ ferrets|charleston\ ticket\ benefit\ administration|charleston\ ticket\ benefits\ administration|charleston\ ticket\ benefit\ provided\ monthly|charleston\ ticket\ benefits\ provided\ monthly|charleston\ ticket\ benefits\ for\ nurses|charleston\ ticket\ benefits\ for\ drivers|charleston\ ticket\ benefit\ for\ all\ nurses|charleston\ ticket\ benefits\ for\ all\ nurses|charleston\ ticket\ benefit\ of\ \$12345|charleston\ ticket\ benefits\ of\ \$12345|charleston\ ticket\ benefit\ worth\ \$12345|charleston\ ticket\ benefits\ worth\ \$12345|charleston\ ticket\ benefit\ up\ to\ \$12345|charleston\ ticket\ benefits\ up\ to\ \$12345|charleston\ ticket\ benefit\ \$12345|charleston\ ticket\ benefits\ \$12345|\$12345\ charleston\ ticket\ benefit|\$12345\ charleston\ ticket\ benefits|up\ to\ \$12345\ charleston\ ticket\ benefit|up\ to\ \$12345\ charleston\ ticket\ benefits|a\ charleston\-ticket\-benefits|a\ charleston\-ticket\-benefit\ program|a\ charleston\-ticket\-benefits\ program|a\ charleston\-ticket\-benefit\ plan|a\ charleston\-ticket\-benefits\ plan|a\ charleston\-ticket\-benefit\ package|a\ charleston\-ticket\-benefits\ package|the\ charleston\-ticket\-benefit\ program|the\ charleston\-ticket\-benefits\ program|the\ charleston\-ticket\-benefit\ plan|the\ charleston\-ticket\-benefits\ plan|the\ charleston\-ticket\-benefit\ package|the\ charleston\-ticket\-benefits\ package|complimentary\ charleston\ ticket\ benefit\ for\ volunteers|complimentary\ charleston\ ticket\ benefits\ for\ volunteers|complimentary\ charleston\ ticket\ benefit\ for\ dependents|complimentary\ charleston\ ticket\ benefits\ for\ dependents|complimentary\ charleston\ ticket\ benefit\ for\ staff|complimentary\ charleston\ ticket\ benefits\ for\ staff|complimentary\ charleston\ ticket\ benefit\ for\ employees|complimentary\ charleston\ ticket\ benefits\ for\ employees|complimentary\ charleston\-ticket\-benefit|complimentary\ charleston\-ticket\-benefits|yearly\ charleston\ ticket\ benefit\ for\ volunteers|yearly\ charleston\ ticket\ benefits\ for\ volunteers|yearly\ charleston\ ticket\ benefit\ for\ dependents|yearly\ charleston\ ticket\ benefits\ for\ dependents|yearly\ charleston\ ticket\ benefit\ for\ staff|yearly\ charleston\ ticket\ benefits\ for\ staff|yearly\ charleston\ ticket\ benefit\ for\ employees|yearly\ charleston\ ticket\ benefits\ for\ employees|yearly\ charleston\-ticket\-benefit|yearly\ charleston\-ticket\-benefits|charleston\ ticket\ benefit\ for\ all\ volunteers|charleston\ ticket\ benefits\ for\ all\ volunteers|charleston\ ticket\ benefit\ for\ all\ dependents|charleston\ ticket\ benefits\ for\ all\ dependents|charleston\ ticket\ benefit\ program\ for\ volunteers|charleston\ ticket\ benefits\ program\ for\ volunteers|charleston\ ticket\ benefit\ program\ for\ dependents|charleston\ ticket\ benefits\ program\ for\ dependents|charleston\ ticket\ benefit\ plan\ for\ volunteers|charleston\ ticket\ benefits\ plan\ for\ volunteers|charleston\ ticket\ benefit\ plan\ for\ dependents|charleston\ ticket\ benefits\ plan\ for\ dependents|the\ charleston\ ticket\-benefit|free\ charleston\-ticket\-benefit|free\ charleston\-ticket\-benefits|monthly\ charleston\-ticket\-benefit|monthly\ charleston\-ticket\-benefits|our\ charleston\-ticket\-benefit|our\ charleston\-ticket\-benefits|your\ charleston\-ticket\-benefit|your\ charleston\-ticket\-benefits|with\ charleston\-ticket\-benefit|with\ charleston\-ticket\-benefits|includes\ charleston\-ticket\-benefit|includes\ charleston\-ticket\-benefits|includes\ a\ charleston\-ticket\-benefit|includes\ a\ charleston\-ticket\-benefits|includes\ the\ charleston\-ticket\-benefit|includes\ the\ charleston\-ticket\-benefits|with\ a\ charleston\-ticket\-benefit|with\ a\ charleston\-ticket\-benefits|with\ the\ charleston\-ticket\-benefit|with\ the\ charleston\-ticket\-benefits|free\ charleston\ ticket\-benefit|free\ charleston\ ticket\-benefits|monthly\ charleston\ ticket\-benefit|monthly\ charleston\ ticket\-benefits|our\ charleston\ ticket\-benefit|our\ charleston\ ticket\-benefits|charleston\-ticket\-benefit\ program|charleston\-ticket\-benefits\ program|free\ charleston\-ticket\-benefit\ program|monthly\ charleston\-ticket\-benefit\ program|charleston\-ticket\-benefit\ plan|charleston\-ticket\-benefits\ plan|free\ charleston\-ticket\-benefit\ plan|monthly\ charleston\-ticket\-benefit\ plan|charleston\-ticket\-benefit\ package|charleston\-ticket\-benefits\ package|free\ charleston\-ticket\-benefit\ package|monthly\ charleston\-ticket\-benefit\ package|\(charleston\-ticket\-benefit\)|\(charleston\-ticket\-benefits\)|\(charleston\ ticket\ benefits\)|\(charleston\-ticket\ benefit\)|\(charleston\-ticket\ benefits\)|charleston\-ticket\-benefit\.\.\.|charleston\-ticket\-benefits\.\.\.|excellent\ charleston\ ticket\ benefit|excellent\ charleston\ ticket\ benefits|excellent\ charleston\-ticket\-benefit|excellent\ charleston\-ticket\-benefits|generous\ charleston\-ticket\-benefit|generous\ charleston\-ticket\-benefits|a\ generous\ charleston\ ticket\ benefit|a\ generous\ charleston\ ticket\ benefits|a\ generous\ charleston\-ticket\-benefit|a\ generous\ charleston\-ticket\-benefits|the\ generous\ charleston\ ticket\ benefit|the\ generous\ charleston\ ticket\ benefits|the\ generous\ charleston\-ticket\-benefit|the\ generous\ charleston\-ticket\-benefits|great\ charleston\-ticket\-benefit|great\ charleston\-ticket\-benefits|fantastic\ charleston\ ticket\ benefit|fantastic\ charleston\ ticket\ benefits|fantastic\ charleston\-ticket\-benefit|fantastic\ charleston\-ticket\-benefits|amazing\ charleston\-ticket\-benefit|amazing\ charleston\-ticket\-benefits|superb\ charleston\ ticket\ benefit|superb\ charleston\ ticket\ benefits|superb\ charleston\-ticket\-benefit|superb\ charleston\-ticket\-benefits|outstanding\ charleston\-ticket\-benefit|outstanding\ charleston\-ticket\-benefits|incredible\ charleston\ ticket\ benefit|incredible\ charleston\ ticket\ benefits|incredible\ charleston\-ticket\-benefit|incredible\ charleston\-ticket\-benefits|charleston\ ticket\ benefit\ provided\ to\ staff|charleston\ ticket\ benefits\ provided\ to\ staff|charleston\ ticket\ benefit\ provided\ to\ employees|charleston\ ticket\ benefits\ provided\ to\ employees|charleston\ ticket\ benefit\ provided\ to\ all\ staff|charleston\ ticket\ benefits\ provided\ to\ all\ staff|charleston\ ticket\ benefit\ provided\ to\ all\ employees|charleston\ ticket\ benefits\ provided\ to\ all\ employees|charleston\ ticket\ benefit\ on\ offer|charleston\ ticket\ benefits\ on\ offer|charleston\ ticket\ benefit\ after\ 30\ days|charleston\ ticket\ benefits\ after\ 30\ days|charleston\ ticket\ benefit\ after\ 60\ days|charleston\ ticket\ benefits\ after\ 60\ days|charleston\ ticket\ benefit\ after\ 90\ days|charleston\ ticket\ benefits\ after\ 90\ days|charleston\ ticket\ benefit\ after\ 3\ months|charleston\ ticket\ benefits\ after\ 3\ months|charleston\ ticket\ benefit\ after\ six\ months|charleston\ ticket\ benefits\ after\ six\ months|charleston\ ticket\ benefits\ worth\ \$500|charleston\ ticket\ benefits\ worth\ \$100|charleston\ ticket\ benefit\ valued\ at\ \$500|charleston\ ticket\ benefits\ valued\ at\ \$500|charleston\ ticket\ benefit\ worth\ 500|charleston\ ticket\ benefits\ worth\ 500|charleston\ ticket\ benefit\ worth\ 500\ dollars|charleston\ ticket\ benefits\ worth\ 500\ dollars|a\ charleston\ ticket\ benefit\ on\ offer|the\ charleston\ ticket\ benefit\ on\ offer|charleston﻿ticket﻿benefit|charleston﻿ticket﻿benefits|charleston\ ticket﻿benefit|charleston\ ticket﻿benefits|charleston﻿ticket\ benefit|plus\ a\ charleston\ ticket\ benefit|plus\ a\ charleston\ ticket\ benefits|plus\ a\ charleston\-ticket\-benefit|plus\ a\ charleston\-ticket\-benefits|also\ a\ charleston\ ticket\ benefit|also\ a\ charleston\ ticket\ benefits|also\ a\ charleston\-ticket\-benefit|also\ a\ charleston\-ticket\-benefits|plus\ the\ charleston\ ticket\ benefit|plus\ the\ charleston\ ticket\ benefits|plus\ the\ charleston\-ticket\-benefit|plus\ the\ charleston\-ticket\-benefits|also\ the\ charleston\ ticket\ benefit|also\ the\ charleston\ ticket\ benefits|also\ the\ charleston\-ticket\-benefit|also\ the\ charleston\-ticket\-benefits|plus\ charleston\-ticket\-benefit|plus\ charleston\-ticket\-benefits|also\ charleston\-ticket\-benefit|also\ charleston\-ticket\-benefits|charleston\ ticket\ benefit\ worth\ up\ to\ \$500|charleston\ ticket\ benefits\ worth\ up\ to\ \$500|charleston\ ticket\ benefit\ worth\ up\ to\ \$100|charleston\ ticket\ benefits\ worth\ up\ to\ \$100|charleston\ ticket\ benefit\ worth\ up\ to\ \$250|charleston\ ticket\ benefits\ worth\ up\ to\ \$250|charleston\ ticket\ benefit\ worth\ up\ to\ \$1000|charleston\ ticket\ benefits\ worth\ up\ to\ \$1000|charleston\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|charleston\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|charleston\ ticket\ benefit\ on\ offer\ now|charleston\ ticket\ benefits\ on\ offer\ now|charleston\ ticket\ benefit\ after\ three\ months|charleston\ ticket\ benefits\ after\ three\ months|charleston\ ticket\ benefit\ after\ 6\ months|charleston\ ticket\ benefits\ after\ 6\ months|charleston\ ticket\ benefit\ after\ one\ year|charleston\ ticket\ benefits\ after\ one\ year|charleston\ ticket\ benefit\ after\ 1\ year|charleston\ ticket\ benefits\ after\ 1\ year|charleston\ ticket\ benefit\ after\ 12\ months|charleston\ ticket\ benefits\ after\ 12\ months|charleston\ ticket\ benefit\ from\ day\ 1|charleston\ ticket\ benefits\ from\ day\ 1|charleston\ ticket\ benefit\ starting\ day\ one|charleston\ ticket\ benefits\ starting\ day\ one|charleston\ ticket\ benefit\ after\ 90\ days\ of\ employment|charleston\ ticket\ benefits\ after\ 90\ days\ of\ employment|charleston\ ticket\ benefit\ provided\ to\ all\ team\ members|charleston\ ticket\ benefits\ provided\ to\ all\ team\ members|charleston\ ticket\ benefits\ for\ all\ team\ members|a\ charleston\ ticket\ benefit\ worth\ \$500|the\ charleston\ ticket\ benefit\ worth\ \$500|a\ charleston\ ticket\ benefits\ on\ offer|the\ charleston\ ticket\ benefits\ on\ offer|a\ charleston\ ticket\ benefit\ on\ offer\ now|the\ charleston\ ticket\ benefit\ on\ offer\ now|plus\ a\ charleston\ ticket\ benefit\ program|also\ a\ charleston\ ticket\ benefit\ program|charleston\ ticket\ benefit\ program\ on\ offer|charleston\ ticket\ benefits\ program\ on\ offer|charleston\ ticket\ benefit\ perk\ on\ offer|charleston\ ticket\ benefits\ perk\ on\ offer|charleston\ ticket\ benefit\ etc|charleston\ ticket\ benefits\ etc|charleston\ ticket\ benefit\ etc\.|charleston\ ticket\ benefits\ etc\.|charleston\ ticket\ benefit\ provided!|charleston\ ticket\ benefits\ provided!|charleston\ ticket\ benefit\ as\ standard|charleston\ ticket\ benefits\ as\ standard|charleston\ ticket\ benefit\ included\ now|charleston\ ticket\ benefits\ included\ now|charleston\ ticket\ benefit\ included\ daily|charleston\ ticket\ benefits\ included\ daily|charleston\ ticket\ benefit\ included\ weekly|charleston\ ticket\ benefits\ included\ weekly|charleston\ ticket\ benefit\ included\ monthly|charleston\ ticket\ benefits\ included\ monthly|charleston\ ticket\ benefit\ included\ today|charleston\ ticket\ benefits\ included\ today|charleston\ ticket\ benefit\ provided\ now|charleston\ ticket\ benefits\ provided\ now|charleston\ ticket\ benefit\ provided\ daily|charleston\ ticket\ benefits\ provided\ daily|charleston\ ticket\ benefit\ provided\ today|charleston\ ticket\ benefits\ provided\ today|a\ charleston\ ticket\ benefit!|a\ charleston\ ticket\ benefits!|the\ charleston\ ticket\ benefit!|a\ charleston\ ticket\ benefit\ included\ now|the\ charleston\ ticket\ benefit\ included\ now|a\ charleston\ ticket\ benefit\ etc|the\ charleston\ ticket\ benefit\ etc|charleston\-ticket\-benefit\ etc|charleston\-ticket\-benefits\ etc|charleston\-ticket\-benefit\ included\ now|charleston\-ticket\-benefits\ included\ now|charleston\ ticket\ benefit\ upon\ hire|charleston\ ticket\ benefits\ upon\ hire|charleston\ ticket\ benefit\ on\ hire|charleston\ ticket\ benefits\ on\ hire|charleston\ ticket\ benefit\ at\ hire|charleston\ ticket\ benefits\ at\ hire|charleston\ ticket\ benefit\ upon\ hiring|charleston\ ticket\ benefits\ upon\ hiring|charleston\ ticket\ benefit\ when\ hired|charleston\ ticket\ benefits\ when\ hired|charleston\ ticket\ benefit\ after\ hiring|charleston\ ticket\ benefits\ after\ hiring|charleston\ ticket\ benefit\ upon\ starting|charleston\ ticket\ benefits\ upon\ starting|charleston\ ticket\ benefit\ on\ starting|charleston\ ticket\ benefits\ on\ starting|charleston\ ticket\ benefit\ upon\ joining\ us|charleston\ ticket\ benefits\ upon\ joining\ us|charleston\ ticket\ benefit\ upon\ employment|charleston\ ticket\ benefits\ upon\ employment|charleston\ ticket\ benefit\ on\ employment|charleston\ ticket\ benefits\ on\ employment|charleston\ ticket\ benefit\ from\ hire|charleston\ ticket\ benefits\ from\ hire|charleston\ ticket\ benefit\ upon\ onboarding|charleston\ ticket\ benefits\ upon\ onboarding|charleston\ ticket\ benefit\ after\ onboarding|charleston\ ticket\ benefits\ after\ onboarding|charleston\ ticket\ benefit\ upon\ acceptance|charleston\ ticket\ benefits\ upon\ acceptance|charleston\ ticket\ benefit\ on\ acceptance|charleston\ ticket\ benefits\ on\ acceptance|a\ charleston\ ticket\ benefit\ upon\ hire|the\ charleston\ ticket\ benefit\ upon\ hire|charleston\-ticket\-benefit\ upon\ hire|charleston\-ticket\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
