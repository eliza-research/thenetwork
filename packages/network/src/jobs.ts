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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cesta\ allowance\ benefit|cesta\ allowance\ benefit\ program|cesta\ allowance\ provided\ benefit|cesta\ allowance\ allowance\ benefit|cesta\ allowance\ stipend\ benefit|cesta\ allowance\ coverage\ benefit|cesta\ allowance\ perk\ benefit\ program|cesta\ allowance\ access\ benefit\ program|cesta\ allowance\ benefit\ provided|employee\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\ program\ provided|cesta\ allowance\ benefits|cesta\ allowance\ benefit\ included|cesta\ allowance\ benefit\ package|includes\ cesta\ allowance\ benefit|free\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\-program|cesta\-allowance\ benefit\-program|cesta\ allowance\ benefit\ plan|cesta\ allowance\ benefit\ offered|cesta\ allowance\ benefits\ program|cesta\ allowance\-benefit|cesta\-allowance\ benefit|cesta\-allowance\-benefit|cesta\ allowance\-benefit\ program|cesta\ allowance\ benefits\ package|employee\ cesta\ allowance\ benefits|cesta\ allowance\ benefits\ included|cesta\-allowance\ benefits|cesta\ allowance\ benefits\ plan|cesta\ allowance\ benefits\ offered|includes\ cesta\ allowance\ benefits|free\ cesta\ allowance\ benefits|a\ cesta\ allowance\ benefit|the\ cesta\ allowance\ benefit|\(cesta\ allowance\ benefit\)|cesta\ allowance\ benefit\?|cesta\ allowance\ benefit:|cesta–allowance\ benefit|a\ cesta\ allowance\ benefits|the\ cesta\ allowance\ benefits|free\ cesta\ allowance\ benefits\ program|includes\ cesta\ allowance\ benefit\ program|free\ cesta\ allowance\ benefit\ program|cesta\ allowance\ benefit\ available|cesta\ allowance\ benefits\ available|our\ cesta\ allowance\ benefit|with\ cesta\ allowance\ benefit|cesta\ allowance–benefit|cesta\ allowance\ benefit\ for\ employees|cesta\ allowance\ benefits\ for\ employees|cesta\ allowance\ benefit\ for\ staff|cesta\ allowance\ benefits\ for\ staff|cesta\ allowance\ benefit\ for\ all\ staff|cesta\ allowance\ benefits\ for\ all\ staff|cesta—allowance\ benefit|cesta\ allowance—benefit|cesta—allowance\ benefits|cesta\ allowance—benefits|cesta–allowance\ benefits|cesta\ allowance–benefits|cesta\ allowance\-benefits|cesta\-allowance\-benefits|cesta\ allowance\-benefits\ program|cesta\-allowance\ benefits\ program|cesta\ allowance\ benefit\ for\ all\ employees|cesta\ allowance\ benefits\ for\ all\ employees|cesta\-allowance\ benefit\ program|cesta\-allowance\ benefit\ plan|cesta\-allowance\ benefits\ plan|cesta\ allowance\ benefit\ programs|cesta\ allowance\ benefits\ programs|cesta\ allowance\ benefits\-program|cesta–allowance\ benefit\ program|cesta—allowance\ benefit\ program|a\ cesta\ allowance\ benefit\ program|the\ cesta\ allowance\ benefit\ program|a\ cesta\ allowance\ benefits\ program|cesta–allowance–benefit|cesta–allowance–benefits|cesta—allowance—benefit|cesta\ allowance\ benefit\ for\ team|cesta\ allowance\ benefits\ for\ team|cesta\ allowance\ benefit\ for\ the\ team|cesta\ allowance\ benefits\ for\ the\ team|including\ cesta\ allowance\ benefit|including\ cesta\ allowance\ benefits|includes\ a\ cesta\ allowance\ benefit|includes\ the\ cesta\ allowance\ benefit|including\ a\ cesta\ allowance\ benefit|including\ the\ cesta\ allowance\ benefit|your\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\ packages|cesta\ allowance\ benefit\ plans|cesta\ allowance\ benefits\ packages|cesta\ allowance\ benefits\ plans|cesta\ allowance\ benefit\ for\ everyone|cesta\ allowance\ benefits\ for\ everyone|cesta\ allowance\ benefit\ for\ members|cesta\ allowance\ benefit\ for\ workers|cesta—allowance—benefits|cesta\ allowance\ benefit\ for\ team\ members|cesta\ allowance\ benefit\ for\ colleagues|cesta\ allowance\ benefits\ for\ colleagues|cesta\ allowance\ benefit\ for\ teammates|cesta\ allowance\ benefits\ for\ teammates|cesta\ allowance\ benefits\ for\ workers|cesta\ allowance\ benefit\ for\ all\ workers|cesta\ allowance\ benefit\ for\ personnel|cesta\ allowance\ benefits\ for\ personnel|cesta\ allowance\ benefits\ for\ all\ workers|cesta\ allowance\ benefits\ for\ all\ members|cesta\ allowance\ benefit\ for\ all\ members|cesta\ allowance\ benefit\ program\ for\ employees|cesta\ allowance\ benefits\ program\ for\ employees|cesta\ allowance\ benefit\ plan\ for\ staff|cesta\ allowance\ benefits\ plan\ for\ staff|cesta\ allowance\ benefit\ program\ for\ staff|cesta\ allowance\ benefit\ plan\ for\ employees|cesta\ allowance\ benefits\ program\ for\ staff|cesta\ allowance\ benefits\ plan\ for\ employees|cesta\ allowance\ benefit\ for\ our\ staff|cesta\ allowance\ benefits\ for\ our\ staff|cesta\ allowance\ benefit\ for\ our\ team|cesta\ allowance\ benefits\ for\ our\ team|cesta\ allowance\ benefit\ for\ our\ employees|employee\ cesta\ allowance\ benefit\ program|employee\ cesta\ allowance\ benefits\ program|employee\ cesta\ allowance\ benefit\ plan|employees\ cesta\ allowance\ benefit\ program|staff\ cesta\ allowance\ benefit\ program|monthly\ cesta\ allowance\ benefit|monthly\ cesta\ allowance\ benefits|monthly\ cesta\ allowance\ benefit\ program|monthly\ cesta\ allowance\ benefits\ program|monthly\ cesta\ allowance\ benefit\ plan|monthly\ cesta\ allowance\ benefits\ plan|free\ cesta\ allowance\ benefit\ plan|free\ cesta\ allowance\ benefits\ plan|cesta\ allowance\ benefit\ plan\ provided|cesta\ allowance\ benefits\ plan\ provided|cesta\ allowance\ benefit\ package\ provided|our\ cesta\ allowance\ benefits|cesta\-allowance\ benefit\ for\ staff|cesta\-allowance\ benefits\ for\ staff|cesta\-allowance\ benefit\ for\ employees|cesta\-allowance\ benefit\ for\ team|cesta\-allowance\ benefit\ for\ all\ employees|cesta\-allowance\ benefit\ for\ all\ staff|cesta\ allowance\ benefit\ for\ contractors|cesta\ allowance\ benefits\ for\ contractors|cesta\ allowance\ benefit\ scheme|cesta\ allowance\ benefits\ scheme|a\ cesta\-allowance\-benefit|a\ cesta\-allowance\ benefit|a\ cesta\ allowance\-benefit|the\ cesta\-allowance\-benefit|the\ cesta\-allowance\ benefits|the\ cesta\ allowance\-benefits|the\ cesta\-allowance\-benefits|cesta\-allowance\ benefits\ programs|cesta\-allowance\-benefits\ programs|cesta\ allowance\-benefits\ programs|annual\ cesta\ allowance\ benefit|annual\ cesta\ allowance\ benefits|annual\ cesta\ allowance\ benefit\ program|annual\ cesta\ allowance\ benefit\ plan|cesta\ allowance\ benefit\ for\ interns|cesta\ allowance\ benefits\ for\ interns|cesta\ allowance\ benefit\ program\ for\ interns|generous\ cesta\ allowance\ benefit|generous\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ for\ you|cesta\ allowance\ benefits\ for\ you|with\ a\ cesta\ allowance\ benefit|with\ a\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ program\ for\ team|cesta\ allowance\ benefits\ program\ for\ team|cesta\ allowance\ benefit\ plan\ for\ team|cesta\ allowance\ benefits\ plan\ for\ team|cesta\ allowance\ benefit\ program\ for\ the\ team|cesta\ allowance\ benefit\ plan\ for\ the\ team|cesta\ allowance\ benefit\ program\ for\ our\ team|cesta\ allowance\ benefit\ plan\ for\ our\ team|cesta\ allowance\ benefit\ package\ for\ team|cesta\ allowance\ benefits\ package\ for\ team|cesta\ allowance\ benefit\ programs\ for\ team|cesta\ allowance\ benefit\ plans\ for\ team|cesta\ allowance\ benefit\ for\ new\ hires|cesta\ allowance\ benefits\ for\ new\ hires|cesta\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ cesta\ allowance\ benefit|quarterly\ cesta\ allowance\ benefits|quarterly\ cesta\ allowance\ benefit\ program|quarterly\ cesta\ allowance\ benefit\ plan|cesta\ allowances\ benefit|cesta\ allowances\ benefits|cesta\ allowance\ benefit\ monthly|cesta\ allowance\ benefits\ monthly|wellness\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\.\.\.|cesta\ allowance\ benefit\ program\ for\ all\ employees|cesta\ allowance\ benefit\ plan\ for\ all\ staff|cesta\ allowance\ benefit\ package\ for\ employees|cesta\ allowance\ benefit\ program\ for\ contractors|cesta\ allowance\ benefit\ scheme\ for\ employees|cesta\ allowance\ benefit\ for\ all\ team\ members|cesta\ allowance\ benefit\ available\ for\ employees|cesta\ allowance\ benefit\ included\ for\ staff|cesta\ allowance\ benefit\ stipend|cesta\ allowance\ benefit\ of\ \$100|cesta\ allowance\ benefits\ program\ for\ all\ employees|cesta\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ cesta\ allowance\ benefit|free\ monthly\ cesta\ allowance\ benefits|monthly\ free\ cesta\ allowance\ benefit|free\ weekly\ cesta\ allowance\ benefit|free\ annual\ cesta\ allowance\ benefit|free\ quarterly\ cesta\ allowance\ benefit|weekly\ cesta\ allowance\ benefit|weekly\ cesta\ allowance\ benefits|daily\ cesta\ allowance\ benefit|daily\ cesta\ allowance\ benefits|generous\ cesta\ allowance\ benefit\ program|generous\ cesta\ allowance\ benefits\ program|generous\ cesta\ allowance\ benefit\ plan|generous\ cesta\ allowance\ benefit\ package|monthly\ cesta\ allowance\ benefit\ package|monthly\ cesta\ allowance\ benefits\ package|annual\ cesta\ allowance\ benefit\ package|quarterly\ cesta\ allowance\ benefit\ package|weekly\ cesta\ allowance\ benefit\ package|monthly\ cesta\ allowance\ stipend\ benefit|cesta\ allowance\ benefit\ entitlement|cesta\ allowance\ benefits\ entitlement|cesta\ allowance\ benefit\ offer|cesta\ allowance\ benefits\ offer|cesta\ allowance\ benefit\ perk|cesta\ allowance\ benefits\ perk|cesta\ allowance\ benefit\ available\ for\ staff|cesta\ allowance\ benefit\ \(included\)|cesta\ allowance\ benefits\ \(included\)|free\ cesta\ allowance\ benefit\ for\ staff|free\ cesta\ allowance\ benefits\ for\ staff|free\ cesta\ allowance\ benefit\ for\ employees|free\ cesta\ allowance\ benefits\ for\ employees|free\ cesta\ allowance\ benefit\ for\ team|free\ cesta\ allowance\ benefit\ for\ all\ staff|free\ cesta\ allowance\ benefit\ for\ our\ staff|free\ cesta\ allowance\ benefit\ for\ our\ team|our\ cesta\ allowance\ benefit\ program|our\ cesta\ allowance\ benefits\ program|our\ cesta\ allowance\ benefit\ plan|our\ cesta\ allowance\ benefits\ plan|our\ cesta\ allowance\ benefit\ package|our\ cesta\ allowance\ benefits\ package|your\ cesta\ allowance\ benefit\ program|your\ cesta\ allowance\ benefit\ plan|cesta\ allowance\ benefit\ for\ remote\ staff|cesta\ allowance\ benefits\ for\ remote\ staff|cesta\ allowance\ benefit\ for\ remote\ employees|cesta\ allowance\ benefits\ for\ remote\ employees|cesta\ allowance\ benefit\ for\ remote\ team|cesta\ allowance\ benefit\ for\ remote\ workers|cesta\ allowance\ benefit\ for\ remote\ team\ members|remote\ cesta\ allowance\ benefit|remote\ cesta\ allowance\ benefits|remote\ cesta\ allowance\ benefit\ program|cesta\ allowance\ benefit\ for\ hybrid\ staff|cesta\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\ for\ on\-site\ staff|staff\ cesta\ allowance\ benefit|staff\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ schemes|cesta\ allowance\ benefits\ schemes|cesta\ allowance\ benefit\ of\ \$50|cesta\ allowance\ benefits\ of\ \$50|cesta\ allowance\ benefit\ of\ \$25|cesta\ allowance\ benefit\ of\ \$200|monthly\ free\ cesta\ allowance\ benefits|free\ monthly\ cesta\ allowance\ benefit\ program|with\ cesta\ allowance\ benefits|with\ the\ cesta\ allowance\ benefit|with\ the\ cesta\ allowance\ benefits|our\ cesta\ allowance\ benefit\ for\ staff|our\ cesta\ allowance\ benefits\ for\ staff|our\ cesta\ allowance\ benefit\ for\ employees|our\ cesta\ allowance\ benefit\ for\ team|your\ cesta\ allowance\ benefit\ for\ staff|cesta\ allowance\ benefits\ provided|cesta\ allowance\ benefit\ provided\ for\ staff|weekly\ cesta\ allowance\ benefit\ program|weekly\ cesta\ allowance\ benefits\ program|weekly\ cesta\ allowance\ benefit\ plan|daily\ cesta\ allowance\ benefit\ program|cesta\ allowance\ benefit\ for\ part\-timers|cesta\ allowance\ benefits\ for\ part\-timers|cesta\ allowance\ benefit\ for\ part\-time\ staff|cesta\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ cesta\ allowance\ benefit|complimentary\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ for\ vendors|cesta\ allowance\ benefits\ for\ vendors|cesta\ allowance\ benefit\ onsite|cesta\ allowance\ benefits\ onsite|cesta\ allowance\ benefit\ on\-site|cesta\ allowance\ benefit\ for\ seasonal\ staff|cesta\ allowance\ benefits\ for\ seasonal\ staff|cesta\ allowance\ benefit\ for\ temporary\ staff|cesta\ allowance\ benefits\ for\ temporary\ staff|cesta\ allowance\ benefit\ for\ contract\ staff|cesta\ allowance\ benefits\ for\ contract\ staff|cesta\ allowance\ benefits\ for\ on\-site\ staff|cesta\ allowance\ benefits\ for\ on\-site\ employees|cesta\ allowance\ benefits\ for\ hybrid\ staff|cesta\ allowance\ benefits\ for\ hybrid\ employees|cesta\ allowance\ benefit\ for\ hybrid\ team|cesta\ allowance\ benefits\ for\ hybrid\ team|cesta\ allowance\ benefits\ for\ remote\ workers|cesta\ allowance\ benefit\ for\ on\-site\ team|cesta\ allowance\ benefits\ for\ on\-site\ team|cesta\ allowance\ benefit\ for\ on\-site\ workers|cesta\ allowance\ benefits\ for\ on\-site\ workers|cesta\ allowance\ benefit\ included\ for\ everyone|cesta\ allowance\ benefits\ included\ for\ everyone|cesta\ allowance\ benefit\ \(free\)|cesta\ allowance\ benefits\ \(free\)|cesta\ allowance\ benefit\ for\ seasonal\ employees|cesta\ allowance\ benefit\ for\ temporary\ employees|seasonal\ cesta\ allowance\ benefit|temporary\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\ for\ seasonal\ workers|cesta\ allowance\ benefits\ for\ seasonal\ workers|cesta\ allowance\ benefit\ for\ contract\ workers|cesta\ allowance\ benefits\ for\ contract\ workers|cesta\ allowance\ benefit\ for\ hybrid\ workers|cesta\ allowance\ benefits\ for\ hybrid\ workers|cesta\ allowance\ benefit\ options|cesta\ allowance\ benefits\ options|cesta\ allowance\ benefit\ option|cesta\ allowance\ benefit\ for\ volunteers|cesta\ allowance\ benefits\ for\ volunteers|cesta\ allowance\ benefits\?|cesta\ allowance\ benefits:|cesta\ allowance\ benefits\.|cesta\ allowance\ benefits!|cesta\ allowance\ benefits\)|cesta\ allowance\ benefit\ included\ for\ all|employees\ cesta\ allowance\ benefit|employees\ cesta\ allowance\ benefits|a\ cesta\ allowance\ benefit\ for\ employees|a\ cesta\ allowance\ benefit\ for\ staff|the\ cesta\ allowance\ benefit\ for\ employees|the\ cesta\ allowance\ benefit\ for\ staff|cesta\ allowance\ benefit\ for\ the\ whole\ team|cesta\ allowance\ benefits\ for\ the\ whole\ team|cesta\ allowance\ benefit\ for\ everybody|cesta\ allowance\ benefits\ for\ everybody|paid\ cesta\ allowance\ benefit|paid\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ reimbursement|cesta\ allowance\ benefits\ reimbursement|cesta\ allowance\ benefit\ for\ new\ staff|cesta\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ cesta\ allowance\ benefit|includes\ generous\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\ for\ new\ employees|cesta\ allowance\ benefits\ for\ new\ employees|cesta\ allowance\ benefit\ for\ all|cesta\ allowance\ benefits\ for\ all|cesta\ allowance\ benefit\ for\ the\ staff|cesta\ allowance\ benefits\ for\ the\ staff|cesta\ allowance\ benefit\ for\ the\ employees|cesta\ allowance\ benefits\ for\ the\ employees|cesta\ allowance\ benefit\ for\ people|cesta\ allowance\ benefits\ for\ people|cesta\ allowance\ benefit\ for\ the\ office|cesta\ allowance\ benefits\ for\ the\ office|offers\ cesta\ allowance\ benefit|offers\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ at\ no\ cost|cesta\ allowance\ benefits\ at\ no\ cost|cesta\ allowance\ benefit\ annually|cesta\ allowance\ benefits\ annually|cesta\ allowance\ benefit\ yearly|cesta\ allowance\ benefits\ yearly|cesta\ allowance\ benefit\ for\ staff\ members|cesta\ allowance\ benefits\ for\ staff\ members|cesta\ allowance\ benefit\ of\ \$75|cesta\ allowance\ benefit\ of\ \$150|cesta\ allowance\ benefit\ of\ \$1000|yearly\ cesta\ allowance\ benefit|yearly\ cesta\ allowance\ benefits|we\ offer\ a\ cesta\ allowance\ benefit|we\ offer\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\ applies|cesta\ allowance\ benefits\ apply|cesta\ allowance\ benefit\ eligibility|cesta\ allowance\ benefits\ eligibility|cesta\ allowance\ benefit\ for\ freelancers|cesta\ allowance\ benefits\ for\ freelancers|cesta\ allowance\ benefit\ for\ gig\ workers|cesta\ allowance\ benefit\ for\ shift\ workers|cesta\ allowance\ benefit\ for\ night\ staff|cesta\ allowance\ benefit\ for\ weekend\ staff|cesta\ allowance\ benefit\ for\ hourly\ staff|cesta\ allowance\ benefit\ for\ managers|cesta\ allowance\ benefit\ for\ directors|cesta\ allowance\ benefit\ for\ drivers|cesta\ allowance\ benefit\ for\ nurses|cesta\ allowance\ benefit\ for\ trainees|cesta\ allowance\ benefit\ for\ part\-time\ workers|cesta\ allowance\ benefits\ for\ part\-time\ workers|cesta\ allowance\ benefit\ for\ full\-time\ workers|cesta\ allowance\ benefits\ for\ full\-time\ workers|cesta\ allowance\ benefit\ for\ our\ contractors|cesta\ allowance\ benefits\ for\ our\ contractors|cesta\ allowance\ benefit\ of\ \$250|cesta\ allowance\ benefit\ of\ \$300|cesta\ allowance\ benefit\ worth\ \$100|cesta\ allowance\ benefit\ worth\ \$500|cesta\ allowance\ benefit\ up\ to\ \$100|cesta\ allowance\ benefits\ up\ to\ \$100|cesta\ allowance\ benefit\ \(monthly\)|cesta\ allowance\ benefits\ \(monthly\)|cesta\ allowance\ benefit\ \(remote\)|cesta\ allowance\ benefit\ \(for\ employees\)|cesta\ allowance\ benefit\ subsidy|cesta\ allowance\ benefit\ discount|cesta\ allowance\ benefit\ voucher|subsidized\ cesta\ allowance\ benefit|subsidized\ cesta\ allowance\ benefits|company\ cesta\ allowance\ benefit|company\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ –\ program|cesta\ allowance\ benefit\ –\ included|cesta\ allowance\ benefit!!|cesta\ allowance\ benefits!!|cesta\ allowance\ benefit!\?|cesta\ allowance\ benefit\ for\ students|cesta\ allowance\ benefits\ for\ students|cesta\ allowance\ benefit\ for\ learners|cesta\ allowance\ benefits\ for\ learners|cesta\ allowance\ benefit\ for\ pupils|cesta\ allowance\ benefit\ for\ teachers|cesta\ allowance\ benefit\ for\ parents|cesta\ allowance\ benefit\ for\ graduates|cesta\ allowance\ benefit\ for\ alumni|cesta\ allowance\ benefit\ for\ a\ student|student\ cesta\ allowance\ benefit|student\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ credit|cesta\ allowance\ benefits\ credit|cesta\ allowance\ benefit\ credits|cesta\ allowance\ benefit\ worth\ \$250|cesta\ allowance\ benefits\ worth\ \$250|cesta\ allowance\ benefit\ worth\ \$50|cesta\ allowance\ benefit\ worth\ \$200|cesta\ allowance\ benefit\ worth\ \$75|cesta\ allowance\ benefit\ worth\ \$150|cesta\ allowance\ benefit\ of\ \$500|cesta\ allowance\ benefits\ of\ \$500|cesta\ allowance\ benefit\ up\ to\ \$250|cesta\ allowance\ benefits\ up\ to\ \$250|cesta\ allowance\ benefit\ allowance|cesta\ allowance\ benefits\ allowance|cesta\ allowance\ benefit\ cashback|cesta\ allowance\ benefit\ rebate|cesta\ allowance\ benefit\ refund|cesta\ allowance\ benefit\-programs|cesta\ allowance\ benefits\-programs|cesta\ allowance\ benefit\-plans|cesta\ allowance\ benefit\-packages|cesta\ allowance\ benefit–program|cesta\ allowance\ benefit–programs|cesta\ allowance\ benefit–plan|cesta\ allowance\ benefit–plans|cesta\ allowance\ benefit–package|cesta\ allowance\ benefit–packages|cesta\ allowance\ benefits–program|cesta\ allowance\ benefits–programs|cesta\ allowance\ benefit—program|cesta\ allowance\ benefit—programs|cesta\ allowance\ benefit—plan|cesta\ allowance\ benefit—package|cesta\ allowance\ benefit\ \(staff\)|cesta\ allowance\ benefits\ \(staff\)|cesta\ allowance\ benefit\ \(employees\)|cesta\ allowance\ benefit\ \(team\)|cesta\ allowance\ benefit\ \(all\ staff\)|cesta\ allowance\ benefit\ \(everyone\)|cesta\ allowance\ benefit\ \(for\ staff\)|no\ cesta\ allowance\ benefit|no\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ policy|cesta\ allowance\ benefits\ policy|cesta\ allowance\ benefit\ policies|cesta\ allowance\ benefits–plan|cesta\ allowance\ benefits–plans|cesta\ allowance\ benefits–package|cesta\ allowance\ benefits–packages|cesta\ allowance\ benefits—program|cesta\ allowance\ benefits—programs|cesta\ allowance\ benefits—plan|cesta\ allowance\ benefits—plans|cesta\ allowance\ benefits—package|cesta\ allowance\ benefits—packages|cesta\ allowance\ benefit—plans|cesta\ allowance\ benefit—packages|cesta\ allowance\ benefit\-perk|cesta\ allowance\ benefit\-perks|cesta\ allowance\ benefits\-perk|cesta\ allowance\ benefit\-scheme|cesta\ allowance\ benefit\-schemes|cesta\ allowance\ benefit\-option|cesta\ allowance\ benefit\-options|cesta\ allowance\ benefit\-policy|cesta\ allowance\ benefit\-policies|cesta\ allowance\ benefit\-entitlement|cesta\ allowance\ benefit\-reimbursement|cesta\ allowance\ benefit\-stipend|cesta\ allowance\ benefit\-allowance|a\ cesta\ allowance\ benefit\ plan|a\ cesta\ allowance\ benefit\ plans|a\ cesta\ allowance\ benefit\ package|a\ cesta\ allowance\ benefit\ packages|a\ cesta\ allowance\ benefits\ plan|a\ cesta\ allowance\ benefits\ package|a\ cesta\ allowance\ benefit\ perk|a\ cesta\ allowance\ benefit\ scheme|a\ cesta\ allowance\ benefit\ policy|the\ cesta\ allowance\ benefit\ plan|the\ cesta\ allowance\ benefit\ package|the\ cesta\ allowance\ benefits\ plan|the\ cesta\ allowance\ benefits\ package|the\ cesta\ allowance\ benefit\ perk|the\ cesta\ allowance\ benefit\ scheme|cesta\ allowance\ benefit\ today|cesta\ allowance\ benefits\ today|cesta\ allowance\ benefit\ now|cesta\ allowance\ benefits\ now|cesta\ allowance\ benefit\ plan\ today|cesta\ allowance\ benefit\ program\ today|cesta\ allowance\ benefit\ of\ \$400|cesta\ allowance\ benefits\ of\ \$400|cesta\ allowance\ benefit\ worth\ \$400|cesta\ allowance\ benefits\ worth\ \$400|cesta\ allowance\ benefit\ up\ to\ \$400|cesta\ allowance\ benefits\ up\ to\ \$400|cesta\ allowance\ benefit\ of\ \$600|cesta\ allowance\ benefits\ of\ \$600|cesta\ allowance\ benefit\ worth\ \$600|cesta\ allowance\ benefits\ worth\ \$600|cesta\ allowance\ benefit\ up\ to\ \$600|cesta\ allowance\ benefits\ up\ to\ \$600|cesta\ allowance\ benefit\ of\ \$800|cesta\ allowance\ benefits\ of\ \$800|cesta\ allowance\ benefit\ worth\ \$800|cesta\ allowance\ benefits\ worth\ \$800|cesta\ allowance\ benefit\ up\ to\ \$800|cesta\ allowance\ benefits\ up\ to\ \$800|cesta\ allowance\ benefit\ for\ dads|cesta\ allowance\ benefits\ for\ dads|cesta\ allowance\ benefit\ for\ fathers|cesta\ allowance\ benefits\ for\ fathers|cesta\ allowance\ benefits\ for\ parents|cesta\ allowance\ benefit\ for\ crew|cesta\ allowance\ benefits\ for\ crew|cesta\ allowance\ benefit\ for\ aides|cesta\ allowance\ benefits\ for\ aides|cesta\ allowance\ benefit\ for\ temps|cesta\ allowance\ benefits\ for\ temps|cesta\ allowance\ benefit\ for\ helpers|cesta\ allowance\ benefits\ for\ helpers|cesta\ allowance\ benefit\ for\ apprentices|cesta\ allowance\ benefits\ for\ apprentices|cesta\ allowance\ benefit\ for\ applicants|cesta\ allowance\ benefits\ for\ applicants|cesta\ allowance\ benefit\ for\ candidates|cesta\ allowance\ benefits\ for\ candidates|cesta\ allowance\ benefit\ for\ executives|cesta\ allowance\ benefits\ for\ executives|cesta\ allowance\ benefit\ bonus|cesta\ allowance\ benefits\ bonus|cesta\ allowance\ benefit\ grant|cesta\ allowance\ benefits\ grant|cesta\ allowance\ benefit\ points|cesta\ allowance\ benefits\ points|cesta\ allowance\ benefit\ reward|cesta\ allowance\ benefits\ reward|cesta\ allowance\ benefit\ coverage|cesta\ allowance\ benefits\ coverage|cesta\ allowance\ benefit\ fund|cesta\ allowance\ benefits\ fund|cesta\ allowance\ benefit\ support|cesta\ allowance\ benefits\ support|additional\ cesta\ allowance\ benefit|additional\ cesta\ allowance\ benefits|extra\ cesta\ allowance\ benefit|extra\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ \$400|cesta\ allowance\ benefits\ \$400|cesta\ allowance\ benefit\ \$600|cesta\ allowance\ benefits\ \$600|cesta\ allowance\ benefit\ \$800|cesta\ allowance\ benefits\ \$800|cesta\ allowance\ benefit\ \$900|cesta\ allowance\ benefits\ \$900|cesta\ allowance\ benefit\ of\ \$900|cesta\ allowance\ benefits\ of\ \$900|cesta\ allowance\ benefit\ worth\ \$900|cesta\ allowance\ benefits\ worth\ \$900|cesta\ allowance\ benefit\ up\ to\ \$900|cesta\ allowance\ benefits\ up\ to\ \$900|cesta\ allowance\ benefit\ for\ moms|cesta\ allowance\ benefits\ for\ moms|cesta\ allowance\ benefit\ for\ mothers|cesta\ allowance\ benefits\ for\ mothers|cesta\ allowance\ benefit\ for\ kids|cesta\ allowance\ benefits\ for\ kids|cesta\ allowance\ benefit\ for\ children|cesta\ allowance\ benefits\ for\ children|cesta\ allowance\ benefit\ for\ seniors|cesta\ allowance\ benefits\ for\ seniors|cesta\ allowance\ benefit\ for\ retirees|cesta\ allowance\ benefits\ for\ retirees|cesta\ allowance\ benefit\ for\ veterans|cesta\ allowance\ benefits\ for\ veterans|cesta\ allowance\ benefit\ for\ spouses|cesta\ allowance\ benefits\ for\ spouses|cesta\ allowance\ benefit\ for\ partners|cesta\ allowance\ benefits\ for\ partners|cesta\ allowance\ benefit\ for\ families|cesta\ allowance\ benefits\ for\ families|cesta\ allowance\ benefit\ for\ dependents|cesta\ allowance\ benefits\ for\ dependents|cesta\ allowance\ benefit\ card|cesta\ allowance\ benefits\ card|cesta\ allowance\ benefit\ pass|cesta\ allowance\ benefits\ pass|cesta\ allowance\ benefit\ access|cesta\ allowance\ benefits\ access|cesta\ allowance\ benefit\ entry|cesta\ allowance\ benefits\ entry|cesta\ allowance\ benefit\ \$1000|cesta\ allowance\ benefits\ \$1000|cesta\ allowance\ benefit\ worth\ \$1000|cesta\ allowance\ benefits\ worth\ \$1000|cesta\ allowance\ benefit\ up\ to\ \$1000|cesta\ allowance\ benefits\ up\ to\ \$1000|cesta\ allowance\ benefit\ \$125|cesta\ allowance\ benefits\ \$125|cesta\ allowance\ benefit\ \$175|cesta\ allowance\ benefits\ \$175|cesta\ allowance\ benefit\ for\ grandparents|cesta\ allowance\ benefits\ for\ grandparents|cesta\ allowance\ benefit\ for\ toddlers|cesta\ allowance\ benefits\ for\ toddlers|cesta\ allowance\ benefit\ for\ infants|cesta\ allowance\ benefits\ for\ infants|cesta\ allowance\ benefit\ for\ babies|cesta\ allowance\ benefits\ for\ babies|cesta\ allowance\ benefit\ for\ teens|cesta\ allowance\ benefits\ for\ teens|cesta\ allowance\ benefit\ for\ teenagers|cesta\ allowance\ benefits\ for\ teenagers|cesta\ allowance\ benefit\ for\ adults|cesta\ allowance\ benefits\ for\ adults|cesta\ allowance\ benefit\ for\ women|cesta\ allowance\ benefits\ for\ women|cesta\ allowance\ benefit\ for\ men|cesta\ allowance\ benefits\ for\ men|cesta\ allowance\ benefit\ for\ girls|cesta\ allowance\ benefits\ for\ girls|cesta\ allowance\ benefit\ for\ boys|cesta\ allowance\ benefits\ for\ boys|cesta\ allowance\ benefit\ ticket|cesta\ allowance\ benefits\ ticket|cesta\ allowance\ benefits\ voucher|cesta\ allowance\ benefit\ membership|cesta\ allowance\ benefits\ membership|cesta\ allowance\ benefit\ subscription|cesta\ allowance\ benefits\ subscription|cesta\ allowance\ benefit\ \$1500|cesta\ allowance\ benefits\ \$1500|cesta\ allowance\ benefit\ worth\ \$1500|cesta\ allowance\ benefits\ worth\ \$1500|cesta\ allowance\ benefit\ up\ to\ \$1500|cesta\ allowance\ benefits\ up\ to\ \$1500|cesta\ allowance\ benefit\ \$225|cesta\ allowance\ benefits\ \$225|cesta\ allowance\ benefit\ \$275|cesta\ allowance\ benefits\ \$275|cesta\ allowance\ benefit\ is\ included|cesta\ allowance\ benefits\ are\ included|cesta\ allowance\ benefit\ is\ provided|cesta\ allowance\ benefits\ are\ provided|cesta\ allowance\ benefit\ \-\ included|cesta\ allowance\ benefits\ \-\ included|cesta\ allowance\ benefit\ \-\ provided|cesta\ allowance\ benefits\ \-\ provided|a\ monthly\ cesta\ allowance\ benefit|a\ monthly\ cesta\ allowance\ benefits|the\ monthly\ cesta\ allowance\ benefit|cesta\ allowance\ benefit\ per\ month|cesta\ allowance\ benefits\ per\ month|cesta\ allowance\ benefit\ per\ year|cesta\ allowance\ benefits\ per\ year|cesta\ allowance\ benefit\ \(worth\ \$100\)|cesta\ allowance\ benefits\ \(worth\ \$100\)|cesta\ allowance\ benefit\ \&\ more|cesta\ allowance\ benefits\ \&\ more|cesta\ allowance\ benefit\ from\ day\ one|cesta\ allowance\ benefits\ from\ day\ one|cesta\ allowance\ benefit\ for\ every\ employee|cesta\ allowance\ benefits\ for\ every\ employee|cesta\ allowance\ benefit\ for\ each\ employee|cesta\ allowance\ benefits\ for\ each\ employee|cesta\ allowance\ benefit\ for\ every\ worker|cesta\ allowance\ benefits\ for\ every\ worker|cesta\ allowance\ benefit\ for\ each\ worker|cesta\ allowance\ benefits\ for\ each\ worker|cesta\ allowance\ benefit\ for\ employee|cesta\ allowance\ benefits\ for\ employee|cesta\ allowance\ benefit\ for\ worker|cesta\ allowance\ benefits\ for\ worker|cesta\ allowance\ benefit\ for\ all\ the\ staff|cesta\ allowance\ benefits\ for\ all\ the\ staff|cesta\ allowance\ benefit\ for\ all\ the\ employees|cesta\ allowance\ benefits\ for\ all\ the\ employees|cesta\ allowance\ benefit\ perks|cesta\ allowance\ benefits\ perks|cesta\ allowance\ benefit\ weekly|cesta\ allowance\ benefits\ weekly|cesta\ allowance\ benefit\ \$700|cesta\ allowance\ benefits\ \$700|cesta\ allowance\ benefit\ \$500|cesta\ allowance\ benefits\ \$500|cesta\ allowance\ benefit\ worth\ \$950|cesta\ allowance\ benefits\ worth\ \$950|cesta\ allowance\ benefit\ worth\ \$700|cesta\ allowance\ benefits\ worth\ \$700|cesta\ allowance\ benefit\ up\ to\ \$700|cesta\ allowance\ benefits\ up\ to\ \$700|cesta\ allowance\ benefit\ for\ sons|cesta\ allowance\ benefits\ for\ sons|cesta\ allowance\ benefit\ for\ daughters|cesta\ allowance\ benefits\ for\ daughters|cesta\ allowance\ benefit\ for\ siblings|cesta\ allowance\ benefits\ for\ siblings|cesta\ allowance\ benefit\ for\ brothers|cesta\ allowance\ benefits\ for\ brothers|cesta\ allowance\ benefit\ for\ sisters|cesta\ allowance\ benefits\ for\ sisters|cesta\ allowance\ benefit\ for\ husbands|cesta\ allowance\ benefits\ for\ husbands|cesta\ allowance\ benefit\ for\ wives|cesta\ allowance\ benefits\ for\ wives|cesta\ allowance\ benefit\ for\ grandchildren|cesta\ allowance\ benefits\ for\ grandchildren|cesta\ allowance\ benefit\ for\ nieces|cesta\ allowance\ benefits\ for\ nieces|cesta\ allowance\ benefit\ for\ nephews|cesta\ allowance\ benefits\ for\ nephews|cesta\ allowance\ benefit\ for\ uncles|cesta\ allowance\ benefits\ for\ uncles|cesta\ allowance\ benefit\ for\ aunts|cesta\ allowance\ benefits\ for\ aunts|cesta\ allowance\ benefit\ for\ cousins|cesta\ allowance\ benefits\ for\ cousins|cesta\ allowance\ benefit\ wallet|cesta\ allowance\ benefits\ wallet|cesta\ allowance\ benefit\ gift|cesta\ allowance\ benefits\ gift|cesta\ allowance\ benefit\ coupon|cesta\ allowance\ benefits\ coupon|cesta\ allowance\ benefit\ deal|cesta\ allowance\ benefits\ deal|cesta\ allowance\ benefit\ credit\ card|cesta\ allowance\ benefits\ credit\ card|cesta\ allowance\ benefit\ gift\ card|cesta\ allowance\ benefits\ gift\ card|cesta\ allowance\ benefit\ \$2000|cesta\ allowance\ benefits\ \$2000|cesta\ allowance\ benefit\ worth\ \$2000|cesta\ allowance\ benefits\ worth\ \$2000|cesta\ allowance\ benefit\ up\ to\ \$2000|cesta\ allowance\ benefits\ up\ to\ \$2000|cesta\ allowance\ benefit\ \$325|cesta\ allowance\ benefits\ \$325|cesta\ allowance\ benefit\ \$375|cesta\ allowance\ benefits\ \$375|cesta\ allowance\ benefit…|cesta\ allowance\ benefits…|cesta\ allowance\ benefit\ …|cesta\ allowance\ benefits\ …|cesta\ allowance\ benefit\-|cesta\ allowance\ benefits\-|cesta\ allowance\ benefit\ \-|cesta\ allowance\ benefits\ \-|cesta\ allowance\ benefit–|cesta\ allowance\ benefits–|cesta\ allowance\ benefit—|cesta\ allowance\ benefits—|cesta\ allowance\ benefit\ wallet\ for\ employees|cesta\ allowance\ benefits\ wallet\ for\ employees|cesta\ allowance\ benefit\ wallet\ for\ staff|cesta\ allowance\ benefits\ wallet\ for\ staff|cesta\ allowance\ benefit\ for\ in\-laws|cesta\ allowance\ benefits\ for\ in\-laws|cesta\ allowance\ benefit\ for\ stepchildren|cesta\ allowance\ benefits\ for\ stepchildren|cesta\ allowance\ benefit\ for\ stepkids|cesta\ allowance\ benefits\ for\ stepkids|cesta\ allowance\ benefit\ for\ foster\ children|cesta\ allowance\ benefits\ for\ foster\ children|cesta\ allowance\ benefit\ for\ adopted\ children|cesta\ allowance\ benefits\ for\ adopted\ children|cesta\ allowance\ benefit\ for\ godchildren|cesta\ allowance\ benefits\ for\ godchildren|cesta\ allowance\ benefit\ for\ grandsons|cesta\ allowance\ benefits\ for\ grandsons|cesta\ allowance\ benefit\ for\ granddaughters|cesta\ allowance\ benefits\ for\ granddaughters|cesta\ allowance\ benefit\ for\ great\-grandchildren|cesta\ allowance\ benefits\ for\ great\-grandchildren|cesta\ allowance\ benefit\ for\ parents\-in\-law|cesta\ allowance\ benefits\ for\ parents\-in\-law|cesta\ allowance\ benefit\ for\ mothers\-in\-law|cesta\ allowance\ benefits\ for\ mothers\-in\-law|cesta\ allowance\ benefit\ for\ fathers\-in\-law|cesta\ allowance\ benefits\ for\ fathers\-in\-law|cesta\ allowance\ benefit\ for\ sisters\-in\-law|cesta\ allowance\ benefits\ for\ sisters\-in\-law|cesta\ allowance\ benefit\ for\ brothers\-in\-law|cesta\ allowance\ benefits\ for\ brothers\-in\-law|cesta\ allowance\ benefit\ check|cesta\ allowance\ benefits\ check|cesta\ allowance\ benefit\ payout|cesta\ allowance\ benefits\ payout|cesta\ allowance\ benefit\ app|cesta\ allowance\ benefits\ app|cesta\ allowance\ benefit\ portal|cesta\ allowance\ benefits\ portal|cesta\ allowance\ benefit\ account|cesta\ allowance\ benefits\ account|cesta\ allowance\ benefit\ balance|cesta\ allowance\ benefits\ balance|cesta\ allowance\ benefit\ \$2500|cesta\ allowance\ benefits\ \$2500|cesta\ allowance\ benefit\ worth\ \$2500|cesta\ allowance\ benefits\ worth\ \$2500|cesta\ allowance\ benefit\ up\ to\ \$2500|cesta\ allowance\ benefits\ up\ to\ \$2500|cesta\ allowance\ benefit\ \$100|cesta\ allowance\ benefits\ \$100|cesta\ allowance\ benefit\ \$425|cesta\ allowance\ benefits\ \$425|cesta\ allowance\ benefit\ \$475|cesta\ allowance\ benefits\ \$475|cesta\ allowance\ benefit\ each\ month|cesta\ allowance\ benefits\ each\ month|cesta\ allowance\ benefit\ every\ month|cesta\ allowance\ benefits\ every\ month|cesta\ allowance\ benefit\ each\ year|cesta\ allowance\ benefits\ each\ year|cesta\ allowance\ benefit\ every\ year|cesta\ allowance\ benefits\ every\ year|cesta\ allowance\ benefit\ each\ week|cesta\ allowance\ benefits\ each\ week|cesta\ allowance\ benefit\ every\ week|cesta\ allowance\ benefits\ every\ week|cesta\ allowance\ benefit\ each\ day|cesta\ allowance\ benefits\ each\ day|cesta\ allowance\ benefit\ every\ day|cesta\ allowance\ benefits\ every\ day|cesta\ allowance\ benefit\ per\ week|cesta\ allowance\ benefits\ per\ week|cesta\ allowance\ benefit\ per\ day|cesta\ allowance\ benefits\ per\ day|cesta\ allowance\ benefit;|cesta\ allowance\ benefits;|cesta\ allowance\ benefit,|cesta\ allowance\ benefits,|cesta\ allowance\ benefit\ check\ for\ employees|cesta\ allowance\ benefits\ check\ for\ employees|cesta\ allowance\ benefit\ account\ for\ staff|cesta\ allowance\ benefits\ account\ for\ staff|free\ cesta\ allowance\ benefits\ for\ all\ staff|free\ cesta\ allowance\ benefit\ for\ all\ employees|free\ cesta\ allowance\ benefits\ for\ all\ employees|free\ cesta\ allowance\ benefits\ for\ team|free\ cesta\ allowance\ benefit\ for\ volunteers|free\ cesta\ allowance\ benefits\ for\ volunteers|free\ cesta\ allowance\ benefit\ for\ workers|free\ cesta\ allowance\ benefits\ for\ workers|free\ cesta\ allowance\ benefit\ for\ everyone|free\ cesta\ allowance\ benefits\ for\ everyone|free\ cesta\ allowance\ benefit\ for\ team\ members|free\ cesta\ allowance\ benefits\ for\ team\ members|free\ cesta\ allowance\ benefit\ for\ colleagues|free\ cesta\ allowance\ benefits\ for\ colleagues|includes\ cesta\ allowance\ benefit\ for\ staff|includes\ cesta\ allowance\ benefits\ for\ staff|includes\ cesta\ allowance\ benefit\ for\ employees|includes\ cesta\ allowance\ benefits\ for\ employees|includes\ cesta\ allowance\ benefit\ for\ all\ staff|includes\ cesta\ allowance\ benefits\ for\ all\ staff|includes\ cesta\ allowance\ benefit\ for\ all\ employees|includes\ cesta\ allowance\ benefits\ for\ all\ employees|includes\ cesta\ allowance\ benefit\ for\ team|includes\ cesta\ allowance\ benefits\ for\ team|includes\ cesta\ allowance\ benefit\ for\ volunteers|includes\ cesta\ allowance\ benefits\ for\ volunteers|includes\ cesta\ allowance\ benefit\ for\ workers|includes\ cesta\ allowance\ benefits\ for\ workers|includes\ cesta\ allowance\ benefit\ for\ everyone|includes\ cesta\ allowance\ benefits\ for\ everyone|includes\ cesta\ allowance\ benefit\ for\ team\ members|includes\ cesta\ allowance\ benefits\ for\ team\ members|includes\ cesta\ allowance\ benefit\ for\ colleagues|includes\ cesta\ allowance\ benefits\ for\ colleagues|with\ cesta\ allowance\ benefit\ for\ staff|with\ cesta\ allowance\ benefits\ for\ staff|with\ cesta\ allowance\ benefit\ for\ employees|with\ cesta\ allowance\ benefits\ for\ employees|with\ cesta\ allowance\ benefit\ for\ all\ staff|with\ cesta\ allowance\ benefits\ for\ all\ staff|with\ cesta\ allowance\ benefit\ for\ all\ employees|with\ cesta\ allowance\ benefits\ for\ all\ employees|with\ cesta\ allowance\ benefit\ for\ team|with\ cesta\ allowance\ benefits\ for\ team|with\ cesta\ allowance\ benefit\ for\ volunteers|with\ cesta\ allowance\ benefits\ for\ volunteers|with\ cesta\ allowance\ benefit\ for\ workers|with\ cesta\ allowance\ benefits\ for\ workers|with\ cesta\ allowance\ benefit\ for\ everyone|with\ cesta\ allowance\ benefits\ for\ everyone|with\ cesta\ allowance\ benefit\ for\ team\ members|with\ cesta\ allowance\ benefits\ for\ team\ members|with\ cesta\ allowance\ benefit\ for\ colleagues|with\ cesta\ allowance\ benefits\ for\ colleagues|our\ cesta\ allowance\ benefits\ for\ employees|our\ cesta\ allowance\ benefit\ for\ all\ staff|our\ cesta\ allowance\ benefits\ for\ all\ staff|our\ cesta\ allowance\ benefit\ for\ all\ employees|our\ cesta\ allowance\ benefits\ for\ all\ employees|our\ cesta\ allowance\ benefits\ for\ team|our\ cesta\ allowance\ benefit\ for\ volunteers|our\ cesta\ allowance\ benefits\ for\ volunteers|our\ cesta\ allowance\ benefit\ for\ workers|our\ cesta\ allowance\ benefits\ for\ workers|our\ cesta\ allowance\ benefit\ for\ everyone|our\ cesta\ allowance\ benefits\ for\ everyone|our\ cesta\ allowance\ benefit\ for\ team\ members|our\ cesta\ allowance\ benefits\ for\ team\ members|our\ cesta\ allowance\ benefit\ for\ colleagues|our\ cesta\ allowance\ benefits\ for\ colleagues|your\ cesta\ allowance\ benefits\ for\ staff|your\ cesta\ allowance\ benefit\ for\ employees|your\ cesta\ allowance\ benefits\ for\ employees|your\ cesta\ allowance\ benefit\ for\ all\ staff|your\ cesta\ allowance\ benefits\ for\ all\ staff|your\ cesta\ allowance\ benefit\ for\ all\ employees|your\ cesta\ allowance\ benefits\ for\ all\ employees|your\ cesta\ allowance\ benefit\ for\ team|your\ cesta\ allowance\ benefits\ for\ team|your\ cesta\ allowance\ benefit\ for\ volunteers|your\ cesta\ allowance\ benefits\ for\ volunteers|your\ cesta\ allowance\ benefit\ for\ workers|your\ cesta\ allowance\ benefits\ for\ workers|your\ cesta\ allowance\ benefit\ for\ everyone|your\ cesta\ allowance\ benefits\ for\ everyone|your\ cesta\ allowance\ benefit\ for\ team\ members|your\ cesta\ allowance\ benefits\ for\ team\ members|your\ cesta\ allowance\ benefit\ for\ colleagues|your\ cesta\ allowance\ benefits\ for\ colleagues|cesta\ allowance\ benefit\ for\ widows|cesta\ allowance\ benefits\ for\ widows|cesta\ allowance\ benefit\ for\ widowers|cesta\ allowance\ benefits\ for\ widowers|cesta\ allowance\ benefit\ for\ orphans|cesta\ allowance\ benefits\ for\ orphans|cesta\ allowance\ benefit\ for\ foster\ parents|cesta\ allowance\ benefits\ for\ foster\ parents|cesta\ allowance\ benefit\ for\ single\ parents|cesta\ allowance\ benefits\ for\ single\ parents|cesta\ allowance\ benefit\ for\ new\ parents|cesta\ allowance\ benefits\ for\ new\ parents|cesta\ allowance\ benefit\ for\ expecting\ mothers|cesta\ allowance\ benefits\ for\ expecting\ mothers|cesta\ allowance\ benefit\ for\ pregnant\ women|cesta\ allowance\ benefits\ for\ pregnant\ women|cesta\ allowance\ benefit\ helpline|cesta\ allowance\ benefits\ helpline|cesta\ allowance\ benefit\ hotline|cesta\ allowance\ benefits\ hotline|cesta\ allowance\ benefit\ center|cesta\ allowance\ benefits\ center|cesta\ allowance\ benefit\ centre|cesta\ allowance\ benefits\ centre|cesta\ allowance\ benefit\ office|cesta\ allowance\ benefits\ office|cesta\ allowance\ benefit\ desk|cesta\ allowance\ benefits\ desk|cesta\ allowance\ benefit\ line|cesta\ allowance\ benefits\ line|cesta\ allowance\ benefit\ \$3000|cesta\ allowance\ benefits\ \$3000|cesta\ allowance\ benefit\ worth\ \$3000|cesta\ allowance\ benefits\ worth\ \$3000|cesta\ allowance\ benefit\ up\ to\ \$3000|cesta\ allowance\ benefits\ up\ to\ \$3000|cesta\ allowance\ benefit\ \$525|cesta\ allowance\ benefits\ \$525|cesta\ allowance\ benefit\ \$575|cesta\ allowance\ benefits\ \$575|cesta\ allowance\ benefit\ twice\ a\ month|cesta\ allowance\ benefits\ twice\ a\ month|cesta\ allowance\ benefit\ twice\ a\ year|cesta\ allowance\ benefits\ twice\ a\ year|cesta\ allowance\ benefit\ once\ a\ month|cesta\ allowance\ benefits\ once\ a\ month|cesta\ allowance\ benefit\ once\ a\ year|cesta\ allowance\ benefits\ once\ a\ year|cesta\ allowance\ benefit\.\.|cesta\ allowance\ benefits\.\.|free\ cesta\-allowance\ benefit|free\ cesta\-allowance\ benefits|includes\ cesta\-allowance\ benefit|includes\ cesta\-allowance\ benefits|with\ cesta\-allowance\ benefit|with\ cesta\-allowance\ benefits|our\ cesta\-allowance\ benefit|our\ cesta\-allowance\ benefits|your\ cesta\-allowance\ benefit|your\ cesta\-allowance\ benefits|a\ cesta\-allowance\ benefits|the\ cesta\-allowance\ benefit|monthly\ cesta\-allowance\ benefit|monthly\ cesta\-allowance\ benefits|annual\ cesta\-allowance\ benefit|annual\ cesta\-allowance\ benefits|generous\ cesta\-allowance\ benefit|generous\ cesta\-allowance\ benefits|paid\ cesta\-allowance\ benefit|paid\ cesta\-allowance\ benefits|cesta\-allowance\ benefits\ for\ employees|cesta\-allowance\ benefits\ for\ all\ staff|cesta\-allowance\ benefits\ for\ all\ employees|cesta\-allowance\ benefits\ for\ team|cesta\-allowance\ benefit\ for\ volunteers|cesta\-allowance\ benefits\ for\ volunteers|cesta\-allowance\ benefit\ for\ workers|cesta\-allowance\ benefits\ for\ workers|cesta\-allowance\ benefit\ for\ everyone|cesta\-allowance\ benefits\ for\ everyone|cesta\-allowance\ benefit\ for\ team\ members|cesta\-allowance\ benefits\ for\ team\ members|cesta\-allowance\ benefit\ for\ colleagues|cesta\-allowance\ benefits\ for\ colleagues|cesta\-allowance\ benefit\ for\ contractors|cesta\-allowance\ benefits\ for\ contractors|cesta\-allowance\ benefit\ for\ interns|cesta\-allowance\ benefits\ for\ interns|cesta\-allowance\ benefit\ package|cesta\-allowance\ benefits\ package|cesta\-allowance\ benefit\ scheme|cesta\-allowance\ benefits\ scheme|cesta\-allowance\ benefit\ policy|cesta\-allowance\ benefits\ policy|cesta\-allowance\ benefit\ perk|cesta\-allowance\ benefits\ perk|cesta\-allowance\ benefit\ options|cesta\-allowance\ benefits\ options|cesta\ allowance\ benefit\ \$3500|cesta\ allowance\ benefits\ \$3500|cesta\ allowance\ benefit\ worth\ \$3500|cesta\ allowance\ benefits\ worth\ \$3500|cesta\ allowance\ benefit\ up\ to\ \$3500|cesta\ allowance\ benefits\ up\ to\ \$3500|cesta\ allowance\ benefit\ \$625|cesta\ allowance\ benefits\ \$625|cesta\ allowance\ benefit\ \$675|cesta\ allowance\ benefits\ \$675|cesta\ allowance\ benefit\ for\ stepparents|cesta\ allowance\ benefits\ for\ stepparents|cesta\ allowance\ benefit\ for\ stepmothers|cesta\ allowance\ benefits\ for\ stepmothers|cesta\ allowance\ benefit\ for\ stepfathers|cesta\ allowance\ benefits\ for\ stepfathers|cesta\ allowance\ benefit\ for\ godparents|cesta\ allowance\ benefits\ for\ godparents|cesta\ allowance\ benefit\ for\ godmothers|cesta\ allowance\ benefits\ for\ godmothers|cesta\ allowance\ benefit\ for\ godfathers|cesta\ allowance\ benefits\ for\ godfathers|cesta\ allowance\ benefit\ for\ boyfriends|cesta\ allowance\ benefits\ for\ boyfriends|cesta\ allowance\ benefit\ for\ girlfriends|cesta\ allowance\ benefits\ for\ girlfriends|cesta\ allowance\ benefit\ marketplace|cesta\ allowance\ benefits\ marketplace|cesta\ allowance\ benefit\ store|cesta\ allowance\ benefits\ store|cesta\ allowance\ benefit\ shop|cesta\ allowance\ benefits\ shop|cesta\ allowance\ benefit\ catalog|cesta\ allowance\ benefits\ catalog|cesta\ allowance\ benefit\ catalogue|cesta\ allowance\ benefits\ catalogue|cesta\ allowance\ benefit\ directory|cesta\ allowance\ benefits\ directory|cesta\ allowance\ benefit\ guide|cesta\ allowance\ benefits\ guide|cesta\ allowance\ benefit\ handbook|cesta\ allowance\ benefits\ handbook|cesta\ allowance\ benefit\ every\ other\ month|cesta\ allowance\ benefits\ every\ other\ month|cesta\ allowance\ benefit\ every\ other\ year|cesta\ allowance\ benefits\ every\ other\ year|cesta\ allowance\ benefit\ every\ other\ week|cesta\ allowance\ benefits\ every\ other\ week|cesta\ allowance\ benefit\ twice\ weekly|cesta\ allowance\ benefits\ twice\ weekly|cesta\ allowance\ benefit\ twice\ monthly|cesta\ allowance\ benefits\ twice\ monthly|cesta\ allowance\ benefit\ twice\ yearly|cesta\ allowance\ benefits\ twice\ yearly|cesta\ allowance\ benefit\ once\ weekly|cesta\ allowance\ benefits\ once\ weekly|cesta\ allowance\ benefits\.\.\.|"cesta\ allowance\ benefit"|"cesta\ allowance\ benefits"|'cesta\ allowance\ benefit'|'cesta\ allowance\ benefits'|“cesta\ allowance\ benefit”|“cesta\ allowance\ benefits”|‘cesta\ allowance\ benefit’|‘cesta\ allowance\ benefits’|\[cesta\ allowance\ benefit\]|\[cesta\ allowance\ benefits\]|\{cesta\ allowance\ benefit\}|\{cesta\ allowance\ benefits\}|«cesta\ allowance\ benefit»|«cesta\ allowance\ benefits»|\(cesta\ allowance\ benefit|\(cesta\ allowance\ benefits|\[cesta\ allowance\ benefit|\[cesta\ allowance\ benefits|cesta​\ allowance\ benefit|cesta​\ allowance\ benefits|cesta\ allowance\ bene​fit|cesta\ allowance\ bene​fits|cesta‌\ allowance\ benefit|cesta‌\ allowance\ benefits|cesta\ allowance\ bene‌fit|cesta\ allowance\ bene‌fits|cesta‍\ allowance\ benefit|cesta‍\ allowance\ benefits|cesta\ allowance\ bene‍fit|cesta\ allowance\ bene‍fits|cesta­\ allowance\ benefit|cesta­\ allowance\ benefits|cesta\ allowance\ bene­fit|cesta\ allowance\ bene­fits|cesta⁠\ allowance\ benefit|cesta⁠\ allowance\ benefits|cesta\ allowance\ bene⁠fit|cesta\ allowance\ bene⁠fits|cesta﻿\ allowance\ benefit|cesta﻿\ allowance\ benefits|cesta\ allowance\ bene﻿fit|cesta\ allowance\ bene﻿fits|cesta\ allowance\ benefit\ \&\ perks|cesta\ allowance\ benefits\ \&\ perks|cesta\ allowance\ benefit\ \+\ perks|cesta\ allowance\ benefits\ \+\ perks|cesta\ allowance\ benefit\ \&\ benefits|cesta\ allowance\ benefits\ \&\ benefits|cesta\ allowance\ benefit\ \+\ benefits|cesta\ allowance\ benefits\ \+\ benefits|cesta\ allowance\ benefit\ \&\ extras|cesta\ allowance\ benefits\ \&\ extras|cesta\ allowance\ benefit\ \+\ extras|cesta\ allowance\ benefits\ \+\ extras|plus\ cesta\ allowance\ benefit|plus\ cesta\ allowance\ benefits|plus\ cesta\ allowance\ benefit\ program|plus\ cesta\ allowance\ benefits\ program|also\ cesta\ allowance\ benefit|also\ cesta\ allowance\ benefits|also\ cesta\ allowance\ benefit\ program|also\ cesta\ allowance\ benefits\ program|our\ cesta\ allowance\ benefit\ scheme|our\ cesta\ allowance\ benefits\ scheme|our\ cesta\ allowance\ benefit\ perk|our\ cesta\ allowance\ benefits\ perk|your\ cesta\ allowance\ benefits\ program|your\ cesta\ allowance\ benefits\ plan|your\ cesta\ allowance\ benefit\ package|your\ cesta\ allowance\ benefits\ package|your\ cesta\ allowance\ benefit\ scheme|your\ cesta\ allowance\ benefits\ scheme|your\ cesta\ allowance\ benefit\ perk|your\ cesta\ allowance\ benefits\ perk|the\ cesta\ allowance\ benefits\ program|the\ cesta\ allowance\ benefits\ scheme|the\ cesta\ allowance\ benefits\ perk|a\ cesta\ allowance\ benefits\ scheme|a\ cesta\ allowance\ benefits\ perk|free\ cesta\ allowance\ benefit\ package|free\ cesta\ allowance\ benefits\ package|free\ cesta\ allowance\ benefit\ scheme|free\ cesta\ allowance\ benefits\ scheme|free\ cesta\ allowance\ benefit\ perk|free\ cesta\ allowance\ benefits\ perk|staff\ cesta\ allowance\ benefits\ program|staff\ cesta\ allowance\ benefit\ plan|staff\ cesta\ allowance\ benefits\ plan|staff\ cesta\ allowance\ benefit\ package|staff\ cesta\ allowance\ benefits\ package|staff\ cesta\ allowance\ benefit\ scheme|staff\ cesta\ allowance\ benefits\ scheme|staff\ cesta\ allowance\ benefit\ perk|staff\ cesta\ allowance\ benefits\ perk|employee\ cesta\ allowance\ benefits\ plan|employee\ cesta\ allowance\ benefit\ package|employee\ cesta\ allowance\ benefits\ package|employee\ cesta\ allowance\ benefit\ scheme|employee\ cesta\ allowance\ benefits\ scheme|employee\ cesta\ allowance\ benefit\ perk|employee\ cesta\ allowance\ benefits\ perk|monthly\ cesta\ allowance\ benefit\ scheme|monthly\ cesta\ allowance\ benefits\ scheme|monthly\ cesta\ allowance\ benefit\ perk|monthly\ cesta\ allowance\ benefits\ perk|annual\ cesta\ allowance\ benefits\ program|annual\ cesta\ allowance\ benefits\ plan|annual\ cesta\ allowance\ benefits\ package|annual\ cesta\ allowance\ benefit\ scheme|annual\ cesta\ allowance\ benefits\ scheme|annual\ cesta\ allowance\ benefit\ perk|annual\ cesta\ allowance\ benefits\ perk|generous\ cesta\ allowance\ benefits\ plan|generous\ cesta\ allowance\ benefits\ package|generous\ cesta\ allowance\ benefit\ scheme|generous\ cesta\ allowance\ benefits\ scheme|generous\ cesta\ allowance\ benefit\ perk|generous\ cesta\ allowance\ benefits\ perk|paid\ cesta\ allowance\ benefit\ program|paid\ cesta\ allowance\ benefits\ program|paid\ cesta\ allowance\ benefit\ plan|paid\ cesta\ allowance\ benefits\ plan|paid\ cesta\ allowance\ benefit\ package|paid\ cesta\ allowance\ benefits\ package|paid\ cesta\ allowance\ benefit\ scheme|paid\ cesta\ allowance\ benefits\ scheme|paid\ cesta\ allowance\ benefit\ perk|paid\ cesta\ allowance\ benefits\ perk|includes\ cesta\ allowance\ benefits\ program|includes\ cesta\ allowance\ benefit\ plan|includes\ cesta\ allowance\ benefits\ plan|includes\ cesta\ allowance\ benefit\ package|includes\ cesta\ allowance\ benefits\ package|includes\ cesta\ allowance\ benefit\ scheme|includes\ cesta\ allowance\ benefits\ scheme|includes\ cesta\ allowance\ benefit\ perk|includes\ cesta\ allowance\ benefits\ perk|with\ cesta\ allowance\ benefit\ program|with\ cesta\ allowance\ benefits\ program|with\ cesta\ allowance\ benefit\ plan|with\ cesta\ allowance\ benefits\ plan|with\ cesta\ allowance\ benefit\ package|with\ cesta\ allowance\ benefits\ package|with\ cesta\ allowance\ benefit\ scheme|with\ cesta\ allowance\ benefits\ scheme|with\ cesta\ allowance\ benefit\ perk|with\ cesta\ allowance\ benefits\ perk|cesta\ allowance\ benefit\ for\ fiances|cesta\ allowance\ benefits\ for\ fiances|cesta\ allowance\ benefit\ for\ fiancees|cesta\ allowance\ benefits\ for\ fiancees|cesta\ allowance\ benefit\ for\ roommates|cesta\ allowance\ benefits\ for\ roommates|cesta\ allowance\ benefit\ for\ housemates|cesta\ allowance\ benefits\ for\ housemates|cesta\ allowance\ benefit\ for\ neighbors|cesta\ allowance\ benefits\ for\ neighbors|cesta\ allowance\ benefit\ for\ neighbours|cesta\ allowance\ benefits\ for\ neighbours|cesta\ allowance\ benefit\ for\ guests|cesta\ allowance\ benefits\ for\ guests|cesta\ allowance\ benefit\ for\ visitors|cesta\ allowance\ benefits\ for\ visitors|cesta\ allowance\ benefit\ lounge|cesta\ allowance\ benefits\ lounge|cesta\ allowance\ benefit\ room|cesta\ allowance\ benefits\ room|cesta\ allowance\ benefit\ space|cesta\ allowance\ benefits\ space|cesta\ allowance\ benefit\ area|cesta\ allowance\ benefits\ area|cesta\ allowance\ benefit\ zone|cesta\ allowance\ benefits\ zone|cesta\ allowance\ benefit\ corner|cesta\ allowance\ benefits\ corner|cesta\ allowance\ benefit\ hub|cesta\ allowance\ benefits\ hub|cesta\ allowance\ benefit\ club|cesta\ allowance\ benefits\ club|cesta\ allowance\ benefit\ \$4000|cesta\ allowance\ benefits\ \$4000|cesta\ allowance\ benefit\ worth\ \$4000|cesta\ allowance\ benefits\ worth\ \$4000|cesta\ allowance\ benefit\ up\ to\ \$4000|cesta\ allowance\ benefits\ up\ to\ \$4000|cesta\ allowance\ benefit\ \$725|cesta\ allowance\ benefits\ \$725|cesta\ allowance\ benefit\ \$775|cesta\ allowance\ benefits\ \$775|cesta\ allowance\ benefit\ every\ fortnight|cesta\ allowance\ benefits\ every\ fortnight|cesta\ allowance\ benefit\ fortnightly|cesta\ allowance\ benefits\ fortnightly|cesta\ allowance\ benefit\ biweekly|cesta\ allowance\ benefits\ biweekly|cesta\ allowance\ benefit\ every\ two\ weeks|cesta\ allowance\ benefits\ every\ two\ weeks|cesta\ allowance\ benefit\ every\ two\ months|cesta\ allowance\ benefits\ every\ two\ months|cesta\ allowance\ benefit\~|cesta\ allowance\ benefits\~|cesta\ allowance\ benefit\*|cesta\ allowance\ benefits\*|cesta\ allowance\ benefit\ for\ landlords|cesta\ allowance\ benefits\ for\ landlords|cesta\ allowance\ benefit\ for\ landladies|cesta\ allowance\ benefits\ for\ landladies|cesta\ allowance\ benefit\ for\ tenants|cesta\ allowance\ benefits\ for\ tenants|cesta\ allowance\ benefit\ for\ renters|cesta\ allowance\ benefits\ for\ renters|cesta\ allowance\ benefit\ for\ homeowners|cesta\ allowance\ benefits\ for\ homeowners|cesta\ allowance\ benefit\ for\ residents|cesta\ allowance\ benefits\ for\ residents|cesta\ allowance\ benefit\ for\ occupants|cesta\ allowance\ benefits\ for\ occupants|cesta\ allowance\ benefit\ for\ dwellers|cesta\ allowance\ benefits\ for\ dwellers|cesta\ allowance\ benefit\ for\ lodgers|cesta\ allowance\ benefits\ for\ lodgers|cesta\ allowance\ benefit\ for\ boarders|cesta\ allowance\ benefits\ for\ boarders|cesta\ allowance\ benefit\ arena|cesta\ allowance\ benefits\ arena|cesta\ allowance\ benefit\ stadium|cesta\ allowance\ benefits\ stadium|cesta\ allowance\ benefit\ venue|cesta\ allowance\ benefits\ venue|cesta\ allowance\ benefit\ campus|cesta\ allowance\ benefits\ campus|cesta\ allowance\ benefit\ facility|cesta\ allowance\ benefits\ facility|cesta\ allowance\ benefit\ complex|cesta\ allowance\ benefits\ complex|cesta\ allowance\ benefit\ pavilion|cesta\ allowance\ benefits\ pavilion|cesta\ allowance\ benefit\ terrace|cesta\ allowance\ benefits\ terrace|cesta\ allowance\ benefit\ balcony|cesta\ allowance\ benefits\ balcony|cesta\ allowance\ benefit\ deck|cesta\ allowance\ benefits\ deck|cesta\ allowance\ benefit\ patio|cesta\ allowance\ benefits\ patio|cesta\ allowance\ benefit\ \$4500|cesta\ allowance\ benefits\ \$4500|cesta\ allowance\ benefit\ worth\ \$4500|cesta\ allowance\ benefits\ worth\ \$4500|cesta\ allowance\ benefit\ up\ to\ \$4500|cesta\ allowance\ benefits\ up\ to\ \$4500|cesta\ allowance\ benefit\ \$825|cesta\ allowance\ benefits\ \$825|cesta\ allowance\ benefit\ \$875|cesta\ allowance\ benefits\ \$875|cesta\ allowance\ benefit\ each\ quarter|cesta\ allowance\ benefits\ each\ quarter|cesta\ allowance\ benefit\ per\ quarter|cesta\ allowance\ benefits\ per\ quarter|cesta\ allowance\ benefit\ every\ semester|cesta\ allowance\ benefits\ every\ semester|cesta\ allowance\ benefit\ each\ semester|cesta\ allowance\ benefits\ each\ semester|cesta\ allowance\ benefit\ per\ semester|cesta\ allowance\ benefits\ per\ semester|cesta\ allowance\ benefit\ every\ trimester|cesta\ allowance\ benefits\ every\ trimester|cesta\ allowance\ benefit\^|cesta\ allowance\ benefits\^|cesta\ allowance\ benefit\#|cesta\ allowance\ benefits\#|cesta\ allowance\ benefit@|cesta\ allowance\ benefits@|•cesta\ allowance\ benefit|•cesta\ allowance\ benefits|\*\ cesta\ allowance\ benefit|\*\ cesta\ allowance\ benefits|>\ cesta\ allowance\ benefit|>\ cesta\ allowance\ benefits|—\ cesta\ allowance\ benefit|—\ cesta\ allowance\ benefits|–\ cesta\ allowance\ benefit|–\ cesta\ allowance\ benefits|enjoy\ cesta\ allowance\ benefit|enjoy\ cesta\ allowance\ benefits|enjoy\ cesta\ allowance\ benefit\ program|enjoy\ cesta\ allowance\ benefits\ program|get\ cesta\ allowance\ benefit|get\ cesta\ allowance\ benefits|get\ cesta\ allowance\ benefit\ program|get\ cesta\ allowance\ benefits\ program|receive\ cesta\ allowance\ benefit|receive\ cesta\ allowance\ benefits|receive\ cesta\ allowance\ benefit\ program|receive\ cesta\ allowance\ benefits\ program|offering\ cesta\ allowance\ benefit|offering\ cesta\ allowance\ benefits|offering\ cesta\ allowance\ benefit\ program|offering\ cesta\ allowance\ benefits\ program|providing\ cesta\ allowance\ benefit|providing\ cesta\ allowance\ benefits|providing\ cesta\ allowance\ benefit\ program|providing\ cesta\ allowance\ benefits\ program|featuring\ cesta\ allowance\ benefit|featuring\ cesta\ allowance\ benefits|featuring\ cesta\ allowance\ benefit\ program|featuring\ cesta\ allowance\ benefits\ program|cesta\ allowance\ benefit\ \&\ rewards|cesta\ allowance\ benefits\ \&\ rewards|cesta\ allowance\ benefit\ \+\ rewards|cesta\ allowance\ benefits\ \+\ rewards|cesta\ allowance\ benefit\ \&\ savings|cesta\ allowance\ benefits\ \&\ savings|cesta\ allowance\ benefit\ \+\ savings|cesta\ allowance\ benefits\ \+\ savings|cesta\ allowance\ benefit\ \&\ discounts|cesta\ allowance\ benefits\ \&\ discounts|cesta\ allowance\ benefit\ \+\ discounts|cesta\ allowance\ benefits\ \+\ discounts|‹cesta\ allowance\ benefit›|‹cesta\ allowance\ benefits›|„cesta\ allowance\ benefit“|„cesta\ allowance\ benefits“|〈cesta\ allowance\ benefit〉|〈cesta\ allowance\ benefits〉|​cesta\ allowance\ benefit|​cesta\ allowance\ benefits|cesta\ allowance\ benefit​|cesta\ allowance\ benefits​|⁠cesta\ allowance\ benefit|⁠cesta\ allowance\ benefits|cesta\ allowance\ benefit⁠|cesta\ allowance\ benefits⁠|﻿cesta\ allowance\ benefit|﻿cesta\ allowance\ benefits|cesta\ allowance\ benefit﻿|cesta\ allowance\ benefits﻿|great\ cesta\ allowance\ benefit|great\ cesta\ allowance\ benefits|great\ cesta\ allowance\ benefit\ program|discounted\ cesta\ allowance\ benefit|discounted\ cesta\ allowance\ benefits|discounted\ cesta\ allowance\ benefit\ program|employer\-paid\ cesta\ allowance\ benefit|employer\-paid\ cesta\ allowance\ benefits|employer\-paid\ cesta\ allowance\ benefit\ program|company\-paid\ cesta\ allowance\ benefit|company\-paid\ cesta\ allowance\ benefits|company\-paid\ cesta\ allowance\ benefit\ program|exclusive\ cesta\ allowance\ benefit|exclusive\ cesta\ allowance\ benefits|exclusive\ cesta\ allowance\ benefit\ program|premium\ cesta\ allowance\ benefit|premium\ cesta\ allowance\ benefits|premium\ cesta\ allowance\ benefit\ program|cesta\ allowance\ benefit\ after\ probation|cesta\ allowance\ benefits\ after\ probation|cesta\ allowance\ benefit\ for\ part\-time\ employees|cesta\ allowance\ benefits\ for\ part\-time\ employees|cesta\ allowance\ benefit\ for\ full\-time\ employees|cesta\ allowance\ benefits\ for\ full\-time\ employees|cesta\ allowance\ benefit\?\?|cesta\ allowance\ benefits\?\?|cesta\ allowance\ benefits!\?|cesta\ allowance\ benefit\ for\ customers|cesta\ allowance\ benefits\ for\ customers|cesta\ allowance\ benefit\ for\ clients|cesta\ allowance\ benefits\ for\ clients|cesta\ allowance\ benefits\ for\ members|cesta\ allowance\ benefit\ for\ subscribers|cesta\ allowance\ benefits\ for\ subscribers|cesta\ allowance\ benefit\ for\ patrons|cesta\ allowance\ benefits\ for\ patrons|cesta\ allowance\ benefit\ for\ shoppers|cesta\ allowance\ benefits\ for\ shoppers|cesta\ allowance\ benefit\ for\ buyers|cesta\ allowance\ benefits\ for\ buyers|cesta\ allowance\ benefit\ for\ users|cesta\ allowance\ benefits\ for\ users|cesta\ allowance\ benefit\ studio|cesta\ allowance\ benefits\ studio|cesta\ allowance\ benefit\ gymnasium|cesta\ allowance\ benefits\ gymnasium|cesta\ allowance\ benefit\ courtyard|cesta\ allowance\ benefits\ courtyard|cesta\ allowance\ benefit\ garden|cesta\ allowance\ benefits\ garden|cesta\ allowance\ benefit\ rooftop|cesta\ allowance\ benefits\ rooftop|cesta\ allowance\ benefit\ clubhouse|cesta\ allowance\ benefits\ clubhouse|cesta\ allowance\ benefit\ lodge|cesta\ allowance\ benefits\ lodge|cesta\ allowance\ benefit\ resort|cesta\ allowance\ benefits\ resort|cesta\ allowance\ benefit\ \$5000|cesta\ allowance\ benefits\ \$5000|cesta\ allowance\ benefit\ worth\ \$5000|cesta\ allowance\ benefits\ worth\ \$5000|cesta\ allowance\ benefit\ up\ to\ \$5000|cesta\ allowance\ benefits\ up\ to\ \$5000|cesta\ allowance\ benefit\ \$925|cesta\ allowance\ benefits\ \$925|cesta\ allowance\ benefit\ \$975|cesta\ allowance\ benefits\ \$975|cesta\ allowance\ benefit\ per\ annum|cesta\ allowance\ benefits\ per\ annum|cesta\ allowance\ benefit\ each\ trimester|cesta\ allowance\ benefits\ each\ trimester|cesta\ allowance\ benefit\ per\ trimester|cesta\ allowance\ benefits\ per\ trimester|cesta\ allowance\ benefit\ every\ academic\ year|cesta\ allowance\ benefits\ every\ academic\ year|cesta\ allowance\ benefit\ each\ academic\ year|cesta\ allowance\ benefits\ each\ academic\ year|claim\ cesta\ allowance\ benefit|claim\ cesta\ allowance\ benefits|redeem\ cesta\ allowance\ benefit|redeem\ cesta\ allowance\ benefits|unlock\ cesta\ allowance\ benefit|unlock\ cesta\ allowance\ benefits|access\ cesta\ allowance\ benefit|access\ cesta\ allowance\ benefits|explore\ cesta\ allowance\ benefit|explore\ cesta\ allowance\ benefits|discover\ cesta\ allowance\ benefit|discover\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ \&\ bonuses|cesta\ allowance\ benefits\ \&\ bonuses|cesta\ allowance\ benefit\ \+\ bonuses|cesta\ allowance\ benefits\ \+\ bonuses|cesta\ allowance\ benefit\ \&\ offers|cesta\ allowance\ benefits\ \&\ offers|cesta\ allowance\ benefit\ \+\ offers|cesta\ allowance\ benefits\ \+\ offers|cesta\ allowance\ benefit\ \&\ deals|cesta\ allowance\ benefits\ \&\ deals|cesta\ allowance\ benefit\ \+\ deals|cesta\ allowance\ benefits\ \+\ deals|《cesta\ allowance\ benefit》|《cesta\ allowance\ benefits》|「cesta\ allowance\ benefit」|「cesta\ allowance\ benefits」|【cesta\ allowance\ benefit】|【cesta\ allowance\ benefits】|cesta\ allowance\ benefit%|cesta\ allowance\ benefits%|amazing\ cesta\ allowance\ benefit|amazing\ cesta\ allowance\ benefits|amazing\ cesta\ allowance\ benefit\ program|wonderful\ cesta\ allowance\ benefit|wonderful\ cesta\ allowance\ benefits|wonderful\ cesta\ allowance\ benefit\ program|outstanding\ cesta\ allowance\ benefit|outstanding\ cesta\ allowance\ benefits|outstanding\ cesta\ allowance\ benefit\ program|exceptional\ cesta\ allowance\ benefit|exceptional\ cesta\ allowance\ benefits|exceptional\ cesta\ allowance\ benefit\ program|special\ cesta\ allowance\ benefit|special\ cesta\ allowance\ benefits|special\ cesta\ allowance\ benefit\ program|unique\ cesta\ allowance\ benefit|unique\ cesta\ allowance\ benefits|unique\ cesta\ allowance\ benefit\ program|\$200\ cesta\ allowance\ benefit|\$200\ cesta\ allowance\ benefits|\$500\ cesta\ allowance\ benefit|\$500\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ up\ to\ \$500|cesta\ allowance\ benefits\ up\ to\ \$500|cesta\ allowance\ benefit\ on\ fridays|cesta\ allowance\ benefits\ on\ fridays|cesta\ allowance\ benefit\ on\ weekends|cesta\ allowance\ benefits\ on\ weekends|cesta\ allowance\ benefit\ every\ friday|cesta\ allowance\ benefit\ each\ friday|cesta\ allowance\ benefit\ for\ athletes|cesta\ allowance\ benefits\ for\ athletes|cesta\ allowance\ benefit\ for\ players|cesta\ allowance\ benefits\ for\ players|cesta\ allowance\ benefit\ for\ coaches|cesta\ allowance\ benefits\ for\ coaches|cesta\ allowance\ benefit\ for\ referees|cesta\ allowance\ benefits\ for\ referees|cesta\ allowance\ benefit\ for\ spectators|cesta\ allowance\ benefits\ for\ spectators|cesta\ allowance\ benefit\ for\ fans|cesta\ allowance\ benefits\ for\ fans|cesta\ allowance\ benefit\ for\ supporters|cesta\ allowance\ benefits\ for\ supporters|cesta\ allowance\ benefit\ field|cesta\ allowance\ benefits\ field|cesta\ allowance\ benefit\ court|cesta\ allowance\ benefits\ court|cesta\ allowance\ benefit\ pitch|cesta\ allowance\ benefits\ pitch|cesta\ allowance\ benefit\ rink|cesta\ allowance\ benefits\ rink|cesta\ allowance\ benefit\ pool|cesta\ allowance\ benefits\ pool|cesta\ allowance\ benefit\ track|cesta\ allowance\ benefits\ track|cesta\ allowance\ benefit\ trail|cesta\ allowance\ benefits\ trail|cesta\ allowance\ benefit\ beach|cesta\ allowance\ benefits\ beach|cesta\ allowance\ benefit\ \$5500|cesta\ allowance\ benefits\ \$5500|cesta\ allowance\ benefit\ worth\ \$5500|cesta\ allowance\ benefits\ worth\ \$5500|cesta\ allowance\ benefit\ up\ to\ \$5500|cesta\ allowance\ benefits\ up\ to\ \$5500|cesta\ allowance\ benefit\ \$1025|cesta\ allowance\ benefits\ \$1025|cesta\ allowance\ benefit\ \$1075|cesta\ allowance\ benefits\ \$1075|cesta\ allowance\ benefit\ each\ season|cesta\ allowance\ benefits\ each\ season|cesta\ allowance\ benefit\ per\ season|cesta\ allowance\ benefits\ per\ season|cesta\ allowance\ benefit\ every\ term|cesta\ allowance\ benefits\ every\ term|cesta\ allowance\ benefit\ each\ term|cesta\ allowance\ benefits\ each\ term|cesta\ allowance\ benefit\ per\ term|cesta\ allowance\ benefits\ per\ term|join\ cesta\ allowance\ benefit|join\ cesta\ allowance\ benefits|try\ cesta\ allowance\ benefit|try\ cesta\ allowance\ benefits|book\ cesta\ allowance\ benefit|book\ cesta\ allowance\ benefits|reserve\ cesta\ allowance\ benefit|reserve\ cesta\ allowance\ benefits|schedule\ cesta\ allowance\ benefit|schedule\ cesta\ allowance\ benefits|attend\ cesta\ allowance\ benefit|attend\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ \&\ prizes|cesta\ allowance\ benefits\ \&\ prizes|cesta\ allowance\ benefit\ \+\ prizes|cesta\ allowance\ benefits\ \+\ prizes|cesta\ allowance\ benefit\ \&\ gifts|cesta\ allowance\ benefits\ \&\ gifts|cesta\ allowance\ benefit\ \+\ gifts|cesta\ allowance\ benefits\ \+\ gifts|cesta\ allowance\ benefit\ \&\ treats|cesta\ allowance\ benefits\ \&\ treats|cesta\ allowance\ benefit\ \+\ treats|cesta\ allowance\ benefits\ \+\ treats|〔cesta\ allowance\ benefit〕|〔cesta\ allowance\ benefits〕|『cesta\ allowance\ benefit』|『cesta\ allowance\ benefits』|cesta\ allowance\ benefit_|cesta\ allowance\ benefits_|cesta\ allowance\ benefit>|cesta\ allowance\ benefits>|our\ weekly\ cesta\ allowance\ benefit|our\ weekly\ cesta\ allowance\ benefits|our\ monthly\ cesta\ allowance\ benefit|our\ monthly\ cesta\ allowance\ benefits|cesta\ allowance\ benefits\ of\ \$75|weekly\ cesta\ allowance\ benefits\ package|cesta\ allowance\ benefit\ for\ casual\ staff|cesta\ allowance\ benefits\ for\ casual\ staff|cesta\ allowance\ benefit\ for\ agency\ staff|cesta\ allowance\ benefits\ for\ agency\ staff|cesta\ allowance\ benefit\ for\ associates|cesta\ allowance\ benefits\ for\ associates|cesta\ allowance\ benefit\ for\ consultants|cesta\ allowance\ benefits\ for\ consultants|cesta\ allowance\ benefit\ for\ bar\ staff|cesta\ allowance\ benefits\ for\ bar\ staff|cesta\ allowance\ benefit\ for\ leadership|cesta\ allowance\ benefits\ for\ leadership|cesta\ allowance\ benefit\ for\ supervisors|cesta\ allowance\ benefits\ for\ supervisors|cesta\ allowance\ benefit\ of\ 200\ dollars|cesta\ allowance\ benefits\ of\ 200\ dollars|cesta\ allowance\ benefit\ for\ employees\ only|cesta\ allowance\ benefits\ for\ employees\ only|cesta\ allowance\ benefit\ up\ to\ \$50|cesta\ allowance\ benefits\ up\ to\ \$50|cesta\ allowance\ benefit\ \$50|cesta\ allowance\ benefits\ \$50|cesta\ allowance\ benefit\ \-\ free|cesta\ allowance\ benefits\ \-\ free|cesta\ allowance\ benefit\ starting\ now|cesta\ allowance\ benefits\ starting\ now|unlimited\ cesta\ allowance\ benefit|unlimited\ cesta\ allowance\ benefits|unlimited\ cesta\ allowance\ benefit\ program|full\ cesta\ allowance\ benefit|full\ cesta\ allowance\ benefits|full\ cesta\ allowance\ benefit\ program|comprehensive\ cesta\ allowance\ benefit|comprehensive\ cesta\ allowance\ benefits|comprehensive\ cesta\ allowance\ benefit\ program|onsite\ cesta\ allowance\ benefit|onsite\ cesta\ allowance\ benefits|onsite\ cesta\ allowance\ benefit\ program|on\-site\ cesta\ allowance\ benefit|on\-site\ cesta\ allowance\ benefits|on\-site\ cesta\ allowance\ benefit\ program|cesta\ allowance\ benefit\ programme|cesta\ allowance\ benefits\ programme|cesta\ allowance\ benefit\ programmes|cesta\ allowance\ benefit\ \(annual\)|cesta\ allowance\ benefits\ \(annual\)|cesta\ allowance\ benefit\ covered|cesta\ allowance\ benefits\ covered|cesta\ allowance\ benefit\ upon\ joining|cesta\ allowance\ benefits\ upon\ joining|cesta\ allowance\ benefit\ on\ joining|cesta\ allowance\ benefit\ when\ you\ join|cesta\ allowance\ benefit\ program:|cesta\ allowance\ benefit\ program\?|cesta\ allowance\ benefits\ program:|\*\*cesta\ allowance\ benefit\ program\*\*|\*cesta\ allowance\ benefit\ program\*|cesta\ allowance\ benefit\ deals|cesta\ allowance\ benefit\ offers|cesta\ allowance\ benefits\ deals|cesta\ allowance\ benefits\ offers|cesta\ allowance\ benefit\ included\?|cesta\ allowance\ benefits\ included\?|cesta\ allowance\ benefit\ guaranteed|cesta\ allowance\ benefits\ guaranteed|cesta\ allowance\ benefit\ on\ us|cesta\ allowance\ benefits\ on\ us|cesta\ allowance\ benefit\ too|cesta\ allowance\ benefits\ too|cesta\ allowance\ benefit\ in\ pay|cesta\ allowance\ benefits\ in\ pay|cesta\ allowance\ benefit\ \(level\ 2\)|cesta\ allowance\ benefits\ \(level\ 2\)|cesta\ allowance\ benefit\ level\ 2|cesta\ allowance\ benefits\ level\ 2|cesta\ allowance\ benefit\ \(level\ 3\)|cesta\ allowance\ benefit\ level\ 3|cesta\ allowance\ benefit\ \(optional\)|cesta\ allowance\ benefits\ \(optional\)|cesta\ allowance\ benefit\ \(voluntary\)|cesta\ allowance\ benefits\ \(voluntary\)|cesta\ allowance\ benefit\ \(elective\)|cesta\ allowance\ benefits\ \(elective\)|cesta\ allowance\ benefit\ \(extra\)|cesta\ allowance\ benefits\ \(extra\)|cesta\ allowance\ benefit\ \(bonus\)|cesta\ allowance\ benefits\ \(bonus\)|cesta\ allowance\ benefit\ \(additional\)|cesta\ allowance\ benefits\ \(additional\)|cesta\ allowance\ benefit\ \(available\)|cesta\ allowance\ benefits\ \(available\)|cesta\ allowance\ benefit\ \(offered\)|cesta\ allowance\ benefits\ \(offered\)|cesta\ allowance\ benefit\ \(provided\)|cesta\ allowance\ benefits\ \(provided\)|cesta\ allowance\ benefit\ \(complimentary\)|cesta\ allowance\ benefits\ \(complimentary\)|cesta\ allowance\ benefit\ \(free\ of\ charge\)|cesta\ allowance\ benefits\ \(free\ of\ charge\)|cesta\ allowance\ benefit\ \(at\ no\ cost\)|cesta\ allowance\ benefits\ \(at\ no\ cost\)|cesta\ allowance\ benefit\ \(where\ applicable\)|cesta\ allowance\ benefits\ \(where\ applicable\)|cesta\ allowance\ benefit\ \(subject\ to\ availability\)|cesta\ allowance\ benefits\ \(subject\ to\ availability\)|cesta\ allowance\ benefit\ \(terms\ apply\)|cesta\ allowance\ benefits\ \(terms\ apply\)|cesta\ allowance\ benefit\ optional|cesta\ allowance\ benefits\ optional|optional\ cesta\ allowance\ benefit|optional\ cesta\ allowance\ benefits|cesta\ allowance\ optional\ benefit|cesta\ allowance\ optional\ benefits|cesta\ allowance\ benefit\ as\ an\ extra|cesta\ allowance\ benefits\ as\ an\ extra|cesta\ allowance\ benefit\ as\ a\ bonus|cesta\ allowance\ benefits\ as\ a\ bonus|cesta\ allowance\ benefit\ where\ applicable|cesta\ allowance\ benefits\ where\ applicable|cesta\ allowance\ benefit\ subject\ to\ availability|cesta\ allowance\ benefits\ subject\ to\ availability|cesta\ allowance\ benefit\ terms\ apply|cesta\ allowance\ benefits\ terms\ apply|cesta\ allowance\ benefit\ at\ no\ extra\ cost|cesta\ allowance\ benefits\ at\ no\ extra\ cost|cesta\ allowance\ benefit\ free\ of\ charge|cesta\ allowance\ benefits\ free\ of\ charge|cesta\ allowance\ benefit\ at\ no\ charge|cesta\ allowance\ benefits\ at\ no\ charge|cesta\ allowance\ benefit\ as\ part\ of\ compensation|cesta\ allowance\ benefits\ as\ part\ of\ compensation|cesta\ allowance\ benefit\ available\ now|cesta\ allowance\ benefits\ available\ now|cesta\ allowance\ benefit\ to\ employees|cesta\ allowance\ benefits\ to\ employees|cesta\ allowance\ benefit\ offering|cesta\ allowance\ benefits\ offering|cesta\ allowance\ benefit\ as\ well|cesta\ allowance\ benefits\ as\ well|cesta\ allowance\ benefit\ daily|cesta\ allowance\ benefits\ daily|cesta\ allowance\ benefit\ at\ work|cesta\ allowance\ benefits\ at\ work|cesta\ allowance\ benefit\ on\ site|cesta\ allowance\ benefits\ on\ site|cesta\ allowance\ benefit\ program\ at\ work|cesta\ allowance\ benefit\ program\ on\ site|cesta\ allowance\ benefit—included|cesta\ allowance\ benefits—included|cesta\ allowance\ benefit\ \&\ program|cesta\ allowance\ benefits\ \&\ program|cesta\ allowance\ benefit\ \(no\ cost\)|cesta\ allowance\ benefits\ \(no\ cost\)|cesta\ allowance\ benefit\ for\ the\ season|cesta\ allowance\ benefits\ for\ the\ season|cesta\ allowance\ benefit\ annual|cesta\ allowance\ benefits\ annual|eligible\ for\ cesta\ allowance\ benefit|eligible\ for\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ eligible|cesta\ allowance\ benefits\ eligible|free\ cesta\ allowance\ benefit\ \(optional\)|free\ cesta\ allowance\ benefits\ \(optional\)|cesta\ allowance\ benefit\ \(perk\)|cesta\ allowance\ benefits\ \(perk\)|cesta\ allowance\ benefit\ \(yearly\)|cesta\ allowance\ benefits\ \(yearly\)|cesta\ allowance\ benefit\ \(seasonal\)|cesta\ allowance\ benefits\ \(seasonal\)|cesta\ allowance\ benefit\ \(unlimited\)|cesta\ allowance\ benefits\ \(unlimited\)|cesta\ allowance\ benefit\ \(for\ all\)|cesta\ allowance\ benefits\ \(for\ all\)|cesta\ allowance\ benefit\ \(season\)|cesta\ allowance\ benefits\ \(season\)|cesta\ allowance\ benefit\ for\ cousin|cesta\ allowance\ benefits\ for\ cousin|cesta\ allowance\ benefit\ for\ son|cesta\ allowance\ benefits\ for\ son|cesta\ allowance\ benefit\ for\ daughter|cesta\ allowance\ benefits\ for\ daughter|cesta\ allowance\ benefit\ for\ brother|cesta\ allowance\ benefits\ for\ brother|cesta\ allowance\ benefit\ for\ sister|cesta\ allowance\ benefits\ for\ sister|cesta\ allowance\ benefit\ for\ husband|cesta\ allowance\ benefits\ for\ husband|cesta\ allowance\ benefit\ for\ wife|cesta\ allowance\ benefits\ for\ wife|cesta\ allowance\ benefit\ for\ niece|cesta\ allowance\ benefits\ for\ niece|cesta\ allowance\ benefit\ for\ nephew|cesta\ allowance\ benefits\ for\ nephew|cesta\ allowance\ benefit\ for\ uncle|cesta\ allowance\ benefits\ for\ uncle|cesta\ allowance\ benefit\ for\ aunt|cesta\ allowance\ benefits\ for\ aunt|cesta\ allowance\ benefit\ for\ grandchild|cesta\ allowance\ benefits\ for\ grandchild|cesta\ allowance\ benefit\ for\ sibling|cesta\ allowance\ benefits\ for\ sibling|cesta\ allowance\ benefit\ for\ parent|cesta\ allowance\ benefits\ for\ parent|cesta\ allowance\ benefit\ for\ mother|cesta\ allowance\ benefits\ for\ mother|cesta\ allowance\ benefit\ for\ father|cesta\ allowance\ benefits\ for\ father|cesta\ allowance\ benefit\ for\ child|cesta\ allowance\ benefits\ for\ child|cesta\ allowance\ benefit\ for\ spouse|cesta\ allowance\ benefits\ for\ spouse|cesta\ allowance\ benefit\ for\ partner|cesta\ allowance\ benefits\ for\ partner|cesta\ allowance\ benefit\ for\ dependent|cesta\ allowance\ benefits\ for\ dependent|cesta\ allowance\ benefit\ for\ retiree|cesta\ allowance\ benefits\ for\ retiree|cesta\ allowance\ benefit\ for\ veteran|cesta\ allowance\ benefits\ for\ veteran|cesta\ allowance\ benefit\ for\ senior|cesta\ allowance\ benefits\ for\ senior|cesta\ allowance\ benefit\ for\ grandparent|cesta\ allowance\ benefits\ for\ grandparent|cesta\ allowance\ benefit\ for\ toddler|cesta\ allowance\ benefits\ for\ toddler|cesta\ allowance\ benefit\ for\ infant|cesta\ allowance\ benefits\ for\ infant|cesta\ allowance\ benefit\ for\ baby|cesta\ allowance\ benefits\ for\ baby|cesta\ allowance\ benefit\ for\ teen|cesta\ allowance\ benefits\ for\ teen|cesta\ allowance\ benefit\ for\ teenager|cesta\ allowance\ benefits\ for\ teenager|cesta\ allowance\ benefit\ for\ adult|cesta\ allowance\ benefits\ for\ adult|cesta\ allowance\ benefit\ for\ woman|cesta\ allowance\ benefits\ for\ woman|cesta\ allowance\ benefit\ for\ man|cesta\ allowance\ benefits\ for\ man|cesta\ allowance\ benefit\ for\ girl|cesta\ allowance\ benefits\ for\ girl|cesta\ allowance\ benefit\ for\ boy|cesta\ allowance\ benefits\ for\ boy|cesta\ allowance\ benefit\ for\ your\ family|cesta\ allowance\ benefits\ for\ your\ family|cesta\ allowance\ benefit\ for\ family|cesta\ allowance\ benefits\ for\ family|cesta\ allowance\ benefit\ for\ your\ friends|cesta\ allowance\ benefits\ for\ your\ friends|cesta\ allowance\ benefit\ program\ included|cesta\ allowance\ benefits\ program\ included|cesta\ allowance\ benefit\ package\ included|cesta\ allowance\ benefits\ package\ included|cesta\ allowance\ benefit\ plan\ included|cesta\ allowance\ benefits\ plan\ included|cesta\ allowance\ benefit\ for\ coworkers|cesta\ allowance\ benefits\ for\ coworkers|cesta\ allowance\ benefit\ for\ co\-workers|cesta\ allowance\ benefits\ for\ co\-workers|cesta\ allowance\ benefit\ for\ coworker|cesta\ allowance\ benefits\ for\ coworker|cesta\ allowance\ benefit\ tomorrow|cesta\ allowance\ benefits\ tomorrow|cesta\ allowance\ benefit\ forever|cesta\ allowance\ benefits\ forever|cesta\ allowance\ benefit\ plus|cesta\ allowance\ benefits\ plus|cesta\ allowance\ benefit\ tonight|cesta\ allowance\ benefits\ tonight|cesta\ allowance\ benefit\ always|cesta\ allowance\ benefits\ always|cesta\ allowance\ benefit\ gym|cesta\ allowance\ benefits\ gym|cesta\ allowance\ benefit\ \(gym\)|cesta\ allowance\ benefits\ \(gym\)|cesta\ allowance\ benefit\ for\ friend|cesta\ allowance\ benefits\ for\ friend|cesta\ allowance\ benefit\ for\ friends|cesta\ allowance\ benefits\ for\ friends|cesta\ allowance\ benefit\ for\ grandma|cesta\ allowance\ benefits\ for\ grandma|cesta\ allowance\ benefit\ for\ grandpa|cesta\ allowance\ benefits\ for\ grandpa|cesta\ allowance\ benefit\ for\ roommate|cesta\ allowance\ benefits\ for\ roommate|cesta\ allowance\ benefit\ for\ boyfriend|cesta\ allowance\ benefits\ for\ boyfriend|cesta\ allowance\ benefit\ for\ girlfriend|cesta\ allowance\ benefits\ for\ girlfriend|cesta\ allowance\ benefit\ of\ \$650|cesta\ allowance\ benefits\ of\ \$650|cesta\ allowance\ benefit\ worth\ \$650|cesta\ allowance\ benefits\ worth\ \$650|cesta\ allowance\ benefit\ up\ to\ \$650|cesta\ allowance\ benefits\ up\ to\ \$650|cesta\ allowance\ benefit\ \$650|cesta\ allowance\ benefits\ \$650|cesta\ allowance\ benefit\ of\ \$750|cesta\ allowance\ benefits\ of\ \$750|cesta\ allowance\ benefit\ worth\ \$750|cesta\ allowance\ benefits\ worth\ \$750|cesta\ allowance\ benefit\ up\ to\ \$750|cesta\ allowance\ benefits\ up\ to\ \$750|cesta\ allowance\ benefit\ \$750|cesta\ allowance\ benefits\ \$750|cesta\ allowance\ benefit\ of\ \$850|cesta\ allowance\ benefits\ of\ \$850|cesta\ allowance\ benefit\ worth\ \$850|cesta\ allowance\ benefits\ worth\ \$850|cesta\ allowance\ benefit\ up\ to\ \$850|cesta\ allowance\ benefits\ up\ to\ \$850|cesta\ allowance\ benefit\ \$850|cesta\ allowance\ benefits\ \$850|cesta\ allowance\ benefit\ \(pool\)|cesta\ allowance\ benefits\ \(pool\)|cesta\ allowance\ benefit\ \(court\)|cesta\ allowance\ benefits\ \(court\)|cesta\ allowance\ benefit\ \(field\)|cesta\ allowance\ benefits\ \(field\)|cesta\ allowance\ benefit\ \(track\)|cesta\ allowance\ benefits\ \(track\)|cesta\ allowance\ benefit\ \(rink\)|cesta\ allowance\ benefits\ \(rink\)|cesta\ allowance\ benefit\ \(studio\)|cesta\ allowance\ benefits\ \(studio\)|cesta\ allowance\ benefit"|cesta\ allowance\ benefits"|cesta\ allowance\ benefit'|cesta\ allowance\ benefits'|cesta\ allowance\ benefit\]|cesta\ allowance\ benefits\]|cesta\ allowance\ benefit\}|cesta\ allowance\ benefits\}|cesta\ allowance\ benefit”|cesta\ allowance\ benefits”|cesta\ allowance\ benefit’|cesta\ allowance\ benefits’|cesta\ allowance\ benefit»|cesta\ allowance\ benefits»|employer\ cesta\ allowance\ benefit|employer\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ paid|cesta\ allowance\ benefits\ paid|cesta\ allowance\ benefit\ quarterly|cesta\ allowance\ benefits\ quarterly|cesta\ allowance\ benefit\ 2x\ a\ month|cesta\ allowance\ benefits\ 2x\ a\ month|cesta\ allowance\ benefit\ 2x\ per\ month|cesta\ allowance\ benefits\ 2x\ per\ month|cesta\ allowance\ benefit\ 2x\ monthly|cesta\ allowance\ benefits\ 2x\ monthly|\-\ cesta\ allowance\ benefit|\-\ cesta\ allowance\ benefits|•\ cesta\ allowance\ benefit|•\ cesta\ allowance\ benefits|·\ cesta\ allowance\ benefit|·\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ —|cesta\ allowance\ benefits\ —|cesta\ allowance\ benefit\ •|cesta\ allowance\ benefits\ •|cesta\ allowance\ benefit\ \(sauna\)|cesta\ allowance\ benefits\ \(sauna\)|cesta\ allowance\ benefit\ \(spa\)|cesta\ allowance\ benefits\ \(spa\)|cesta\ allowance\ benefit\ sauna|cesta\ allowance\ benefits\ sauna|cesta\ allowance\ benefit\ spa|cesta\ allowance\ benefits\ spa|cesta\ allowance\ benefit\ for\ pets|cesta\ allowance\ benefits\ for\ pets|cesta\ allowance\ benefit\ for\ pet|cesta\ allowance\ benefits\ for\ pet|cesta\ allowance\ benefit\ plus\ perks|cesta\ allowance\ benefits\ plus\ perks|cesta\ allowance\ benefit\ plus\ benefits|cesta\ allowance\ benefits\ plus\ benefits|cesta\ allowance\ benefit\ plus\ extras|cesta\ allowance\ benefits\ plus\ extras|cesta\ allowance\ benefit\ plus\ rewards|cesta\ allowance\ benefits\ plus\ rewards|cesta\ allowance\ benefit\ plus\ bonuses|cesta\ allowance\ benefits\ plus\ bonuses|cesta\ allowance\ benefit\ of\ \$450|cesta\ allowance\ benefits\ of\ \$450|cesta\ allowance\ benefit\ worth\ \$450|cesta\ allowance\ benefits\ worth\ \$450|cesta\ allowance\ benefit\ up\ to\ \$450|cesta\ allowance\ benefits\ up\ to\ \$450|cesta\ allowance\ benefit\ \$450|cesta\ allowance\ benefits\ \$450|cesta\ allowance\ benefit\ of\ \$550|cesta\ allowance\ benefits\ of\ \$550|cesta\ allowance\ benefit\ worth\ \$550|cesta\ allowance\ benefits\ worth\ \$550|cesta\ allowance\ benefit\ up\ to\ \$550|cesta\ allowance\ benefits\ up\ to\ \$550|cesta\ allowance\ benefit\ \$550|cesta\ allowance\ benefits\ \$550|cesta\ allowance\ benefit\ of\ \$350|cesta\ allowance\ benefits\ of\ \$350|cesta\ allowance\ benefit\ worth\ \$350|cesta\ allowance\ benefits\ worth\ \$350|cesta\ allowance\ benefit\ up\ to\ \$350|cesta\ allowance\ benefits\ up\ to\ \$350|cesta\ allowance\ benefit\ \$350|cesta\ allowance\ benefits\ \$350|\$350\ cesta\ allowance\ benefit|\$350\ cesta\ allowance\ benefits|up\ to\ \$350\ cesta\ allowance\ benefit|up\ to\ \$350\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ of\ \$1050|cesta\ allowance\ benefits\ of\ \$1050|cesta\ allowance\ benefit\ worth\ \$1050|cesta\ allowance\ benefits\ worth\ \$1050|cesta\ allowance\ benefit\ up\ to\ \$1050|cesta\ allowance\ benefits\ up\ to\ \$1050|cesta\ allowance\ benefit\ \$1050|cesta\ allowance\ benefits\ \$1050|\$1050\ cesta\ allowance\ benefit|\$1050\ cesta\ allowance\ benefits|up\ to\ \$1050\ cesta\ allowance\ benefit|up\ to\ \$1050\ cesta\ allowance\ benefits|cesta\ allowance\ benefit\ for\ dogs|cesta\ allowance\ benefits\ for\ dogs|cesta\ allowance\ benefit\ for\ cats|cesta\ allowance\ benefits\ for\ cats|cesta\ allowance\ benefit\ for\ pet\ owners|cesta\ allowance\ benefits\ for\ pet\ owners|cesta\ allowance\ benefit\ \(dogs\)|cesta\ allowance\ benefits\ \(dogs\)|cesta\ allowance\ benefit\ \(cats\)|cesta\ allowance\ benefits\ \(cats\)|cesta\ allowance\ benefit\ 3x\ a\ month|cesta\ allowance\ benefits\ 3x\ a\ month|cesta\ allowance\ benefit\ 3x\ per\ month|cesta\ allowance\ benefits\ 3x\ per\ month|cesta\ allowance\ benefit\ 3x\ monthly|cesta\ allowance\ benefits\ 3x\ monthly|cesta\ allowance\ benefit\ twice\ per\ month|cesta\ allowance\ benefits\ twice\ per\ month|cesta\ allowance\ benefit\ once\ per\ month|cesta\ allowance\ benefits\ once\ per\ month|cesta\ allowance\ benefit\ for\ teams|cesta\ allowance\ benefits\ for\ teams|cesta\ allowance\ benefit\ for\ the\ teams|cesta\ allowance\ benefits\ for\ the\ teams|cesta\ allowance\ benefit\ payment|cesta\ allowance\ benefits\ payment|cesta\ allowance\ benefit\ payments|cesta\ allowance\ benefits\ payments|cesta\ allowance\ benefit\ contribution|cesta\ allowance\ benefits\ contribution|cesta\ allowance\ benefit\ contributions|cesta\ allowance\ benefits\ contributions|cesta\ allowance\ benefit\ program\ \$400|cesta\ allowance\ benefits\ program\ \$400|cesta\ allowance\ benefit\ package\ \$400|cesta\ allowance\ benefits\ package\ \$400|cesta\ allowance\ benefit\ plan\ \$400|cesta\ allowance\ benefits\ plan\ \$400|cesta\ allowance\ benefit\ program\ worth\ \$400|cesta\ allowance\ benefits\ program\ worth\ \$400|cesta\ allowance\ benefit\ package\ worth\ \$400|cesta\ allowance\ benefits\ package\ worth\ \$400|free\ cesta\ allowance\ benefit\ \$400|free\ cesta\ allowance\ benefits\ \$400|cesta\ allowance\ benefit\ for\ staff\?|cesta\ allowance\ benefits\ for\ staff\?|cesta\ allowance\ benefit\ for\ employees\?|cesta\ allowance\ benefits\ for\ employees\?|cesta\ allowance\ benefit\ for\ staff:|cesta\ allowance\ benefits\ for\ staff:|cesta\ allowance\ benefit\ for\ employees:|cesta\ allowance\ benefits\ for\ employees:|cesta\ allowance\ benefit\ for\ team\?|cesta\ allowance\ benefits\ for\ team\?|cesta\ allowance\ benefit\ for\ teams\?|cesta\ allowance\ benefits\ for\ teams\?|cesta\ allowance\ benefits\ for\ directors|cesta\ allowance\ benefits\ on\ joining|the\ cesta\ allowance\ benefits\ for\ employees|cesta\ allowance\ benefits\ package\ provided|cesta\ allowance\ benefits\ for\ gig\ workers|cesta\ allowance\ benefits\ program\ on\ site|cesta\ allowance\ benefit\ for\ ferrets|cesta\ allowance\ benefits\ for\ ferrets|cesta\ allowance\ benefit\ administration|cesta\ allowance\ benefits\ administration|cesta\ allowance\ benefit\ provided\ monthly|cesta\ allowance\ benefits\ provided\ monthly|cesta\ allowance\ benefits\ for\ nurses|cesta\ allowance\ benefits\ for\ drivers|cesta\ allowance\ benefit\ for\ all\ nurses|cesta\ allowance\ benefits\ for\ all\ nurses|cesta\ allowance\ benefit\ of\ \$12345|cesta\ allowance\ benefits\ of\ \$12345|cesta\ allowance\ benefit\ worth\ \$12345|cesta\ allowance\ benefits\ worth\ \$12345|cesta\ allowance\ benefit\ up\ to\ \$12345|cesta\ allowance\ benefits\ up\ to\ \$12345|cesta\ allowance\ benefit\ \$12345|cesta\ allowance\ benefits\ \$12345|\$12345\ cesta\ allowance\ benefit|\$12345\ cesta\ allowance\ benefits|up\ to\ \$12345\ cesta\ allowance\ benefit|up\ to\ \$12345\ cesta\ allowance\ benefits)[.!)]?$/.test(x));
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
