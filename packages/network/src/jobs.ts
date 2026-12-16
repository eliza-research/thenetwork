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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\ program|roundnet\ voucher\ provided\ benefit|roundnet\ voucher\ allowance\ benefit|roundnet\ voucher\ stipend\ benefit|roundnet\ voucher\ coverage\ benefit|roundnet\ voucher\ perk\ benefit\ program|roundnet\ voucher\ access\ benefit\ program|roundnet\ voucher\ benefit\ provided|employee\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ included|roundnet\ voucher\ benefit\ package|includes\ roundnet\ voucher\ benefit|free\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\-program|roundnet\-voucher\ benefit\-program|roundnet\ voucher\ benefit\ plan|roundnet\ voucher\ benefit\ offered|roundnet\ voucher\ benefits\ program|roundnet\ voucher\-benefit|roundnet\-voucher\ benefit|roundnet\-voucher\-benefit|roundnet\ voucher\-benefit\ program|roundnet\ voucher\ benefits\ package|employee\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefits\ included|roundnet\-voucher\ benefits|roundnet\ voucher\ benefits\ plan|roundnet\ voucher\ benefits\ offered|includes\ roundnet\ voucher\ benefits|free\ roundnet\ voucher\ benefits|a\ roundnet\ voucher\ benefit|the\ roundnet\ voucher\ benefit|\(roundnet\ voucher\ benefit\)|roundnet\ voucher\ benefit\?|roundnet\ voucher\ benefit:|roundnet–voucher\ benefit|a\ roundnet\ voucher\ benefits|the\ roundnet\ voucher\ benefits|free\ roundnet\ voucher\ benefits\ program|free\ roundnet\ voucher\ benefit\ program|roundnet\ voucher\ benefit\ available|roundnet\ voucher\ benefits\ available|our\ roundnet\ voucher\ benefit|with\ roundnet\ voucher\ benefit|roundnet\ voucher–benefit|roundnet\ voucher\ benefit\ for\ employees|roundnet\ voucher\ benefits\ for\ employees|roundnet\ voucher\ benefit\ for\ staff|roundnet\ voucher\ benefits\ for\ staff|roundnet\ voucher\ benefit\ for\ all\ staff|roundnet\ voucher\ benefits\ for\ all\ staff|roundnet—voucher\ benefit|roundnet\ voucher—benefit|roundnet—voucher\ benefits|roundnet\ voucher—benefits|roundnet–voucher\ benefits|roundnet\ voucher–benefits|roundnet\ voucher\-benefits|roundnet\-voucher\-benefits|roundnet\ voucher\-benefits\ program|roundnet\-voucher\ benefits\ program|roundnet\ voucher\ benefit\ for\ all\ employees|roundnet\ voucher\ benefits\ for\ all\ employees|roundnet\-voucher\ benefit\ program|roundnet\-voucher\ benefit\ plan|roundnet\-voucher\ benefits\ plan|roundnet\ voucher\ benefit\ programs|roundnet\ voucher\ benefits\ programs|roundnet\ voucher\ benefits\-program|roundnet–voucher\ benefit\ program|roundnet—voucher\ benefit\ program|a\ roundnet\ voucher\ benefit\ program|the\ roundnet\ voucher\ benefit\ program|a\ roundnet\ voucher\ benefits\ program|roundnet–voucher–benefit|roundnet–voucher–benefits|roundnet—voucher—benefit|roundnet\ voucher\ benefit\ for\ team|roundnet\ voucher\ benefits\ for\ team|roundnet\ voucher\ benefit\ for\ the\ team|roundnet\ voucher\ benefits\ for\ the\ team|including\ roundnet\ voucher\ benefit|including\ roundnet\ voucher\ benefits|includes\ a\ roundnet\ voucher\ benefit|includes\ the\ roundnet\ voucher\ benefit|including\ a\ roundnet\ voucher\ benefit|including\ the\ roundnet\ voucher\ benefit|your\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\ packages|roundnet\ voucher\ benefit\ plans|roundnet\ voucher\ benefits\ packages|roundnet\ voucher\ benefits\ plans|roundnet\ voucher\ benefit\ for\ everyone|roundnet\ voucher\ benefits\ for\ everyone|roundnet\ voucher\ benefit\ for\ members|roundnet\ voucher\ benefit\ for\ workers|roundnet—voucher—benefits|roundnet\ voucher\ benefit\ for\ colleagues|roundnet\ voucher\ benefits\ for\ colleagues|roundnet\ voucher\ benefit\ for\ teammates|roundnet\ voucher\ benefits\ for\ teammates|roundnet\ voucher\ benefits\ for\ workers|roundnet\ voucher\ benefit\ for\ all\ workers|roundnet\ voucher\ benefit\ for\ personnel|roundnet\ voucher\ benefits\ for\ personnel|roundnet\ voucher\ benefit\ for\ all\ members|roundnet\ voucher\ benefit\ program\ for\ employees|roundnet\ voucher\ benefits\ program\ for\ employees|roundnet\ voucher\ benefit\ plan\ for\ staff|roundnet\ voucher\ benefits\ plan\ for\ staff|roundnet\ voucher\ benefit\ program\ for\ staff|roundnet\ voucher\ benefit\ plan\ for\ employees|roundnet\ voucher\ benefits\ program\ for\ staff|roundnet\ voucher\ benefits\ plan\ for\ employees|roundnet\ voucher\ benefit\ for\ our\ staff|roundnet\ voucher\ benefits\ for\ our\ staff|roundnet\ voucher\ benefit\ for\ our\ team|roundnet\ voucher\ benefits\ for\ our\ team|roundnet\ voucher\ benefit\ for\ our\ employees|employee\ roundnet\ voucher\ benefit\ program|employee\ roundnet\ voucher\ benefits\ program|employee\ roundnet\ voucher\ benefit\ plan|employees\ roundnet\ voucher\ benefit\ program|staff\ roundnet\ voucher\ benefit\ program|monthly\ roundnet\ voucher\ benefit|monthly\ roundnet\ voucher\ benefits|monthly\ roundnet\ voucher\ benefit\ program|monthly\ roundnet\ voucher\ benefits\ program|monthly\ roundnet\ voucher\ benefit\ plan|monthly\ roundnet\ voucher\ benefits\ plan|free\ roundnet\ voucher\ benefit\ plan|free\ roundnet\ voucher\ benefits\ plan|roundnet\ voucher\ benefit\ plan\ provided|roundnet\ voucher\ benefits\ plan\ provided|roundnet\ voucher\ benefit\ program\ provided|roundnet\ voucher\ benefit\ package\ provided|our\ roundnet\ voucher\ benefits|roundnet\-voucher\ benefit\ for\ staff|roundnet\-voucher\ benefits\ for\ staff|roundnet\-voucher\ benefit\ for\ employees|roundnet\-voucher\ benefit\ for\ team|roundnet\-voucher\ benefit\ for\ all\ employees|roundnet\-voucher\ benefit\ for\ all\ staff|roundnet\ voucher\ benefit\ for\ contractors|roundnet\ voucher\ benefits\ for\ contractors|roundnet\ voucher\ benefit\ scheme|roundnet\ voucher\ benefits\ scheme|a\ roundnet\-voucher\-benefit|a\ roundnet\-voucher\ benefit|a\ roundnet\ voucher\-benefit|the\ roundnet\-voucher\-benefit|the\ roundnet\-voucher\ benefits|the\ roundnet\ voucher\-benefits|the\ roundnet\-voucher\-benefits|roundnet\-voucher\ benefits\ programs|roundnet\-voucher\-benefits\ programs|roundnet\ voucher\-benefits\ programs|annual\ roundnet\ voucher\ benefit|annual\ roundnet\ voucher\ benefits|annual\ roundnet\ voucher\ benefit\ program|annual\ roundnet\ voucher\ benefit\ plan|roundnet\ voucher\ benefit\ for\ interns|roundnet\ voucher\ benefits\ for\ interns|roundnet\ voucher\ benefit\ program\ for\ interns|generous\ roundnet\ voucher\ benefit|generous\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ for\ you|roundnet\ voucher\ benefits\ for\ you|with\ a\ roundnet\ voucher\ benefit|with\ a\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ program\ for\ team|roundnet\ voucher\ benefits\ program\ for\ team|roundnet\ voucher\ benefit\ plan\ for\ team|roundnet\ voucher\ benefits\ plan\ for\ team|roundnet\ voucher\ benefit\ program\ for\ the\ team|roundnet\ voucher\ benefit\ plan\ for\ the\ team|roundnet\ voucher\ benefit\ program\ for\ our\ team|roundnet\ voucher\ benefit\ plan\ for\ our\ team|roundnet\ voucher\ benefit\ package\ for\ team|roundnet\ voucher\ benefits\ package\ for\ team|roundnet\ voucher\ benefit\ programs\ for\ team|roundnet\ voucher\ benefit\ plans\ for\ team|roundnet\ voucher\ benefit\ for\ new\ hires|roundnet\ voucher\ benefits\ for\ new\ hires|roundnet\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ roundnet\ voucher\ benefit|quarterly\ roundnet\ voucher\ benefits|quarterly\ roundnet\ voucher\ benefit\ program|quarterly\ roundnet\ voucher\ benefit\ plan|roundnet\ vouchers\ benefit|roundnet\ vouchers\ benefits|roundnet\ voucher\ benefit\ monthly|roundnet\ voucher\ benefits\ monthly|wellness\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\.\.\.|roundnet\ voucher\ benefit\ program\ for\ all\ employees|roundnet\ voucher\ benefit\ plan\ for\ all\ staff|roundnet\ voucher\ benefit\ package\ for\ employees|roundnet\ voucher\ benefit\ program\ for\ contractors|roundnet\ voucher\ benefit\ scheme\ for\ employees|roundnet\ voucher\ benefit\ for\ all\ team\ members|roundnet\ voucher\ benefit\ available\ for\ employees|roundnet\ voucher\ benefit\ included\ for\ staff|roundnet\ voucher\ benefit\ stipend|roundnet\ voucher\ benefit\ of\ \$100|roundnet\ voucher\ benefits\ program\ for\ all\ employees|roundnet\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ roundnet\ voucher\ benefit|free\ monthly\ roundnet\ voucher\ benefits|monthly\ free\ roundnet\ voucher\ benefit|free\ weekly\ roundnet\ voucher\ benefit|free\ annual\ roundnet\ voucher\ benefit|free\ quarterly\ roundnet\ voucher\ benefit|weekly\ roundnet\ voucher\ benefit|weekly\ roundnet\ voucher\ benefits|daily\ roundnet\ voucher\ benefit|daily\ roundnet\ voucher\ benefits|generous\ roundnet\ voucher\ benefit\ program|generous\ roundnet\ voucher\ benefits\ program|generous\ roundnet\ voucher\ benefit\ plan|generous\ roundnet\ voucher\ benefit\ package|monthly\ roundnet\ voucher\ benefit\ package|monthly\ roundnet\ voucher\ benefits\ package|annual\ roundnet\ voucher\ benefit\ package|quarterly\ roundnet\ voucher\ benefit\ package|weekly\ roundnet\ voucher\ benefit\ package|monthly\ roundnet\ voucher\ stipend\ benefit|roundnet\ voucher\ benefit\ entitlement|roundnet\ voucher\ benefits\ entitlement|roundnet\ voucher\ benefit\ offer|roundnet\ voucher\ benefits\ offer|roundnet\ voucher\ benefit\ perk|roundnet\ voucher\ benefits\ perk|roundnet\ voucher\ benefit\ available\ for\ staff|roundnet\ voucher\ benefit\ \(included\)|roundnet\ voucher\ benefits\ \(included\)|free\ roundnet\ voucher\ benefit\ for\ staff|free\ roundnet\ voucher\ benefits\ for\ staff|free\ roundnet\ voucher\ benefit\ for\ employees|free\ roundnet\ voucher\ benefits\ for\ employees|free\ roundnet\ voucher\ benefit\ for\ team|free\ roundnet\ voucher\ benefit\ for\ all\ staff|free\ roundnet\ voucher\ benefit\ for\ our\ staff|free\ roundnet\ voucher\ benefit\ for\ our\ team|our\ roundnet\ voucher\ benefit\ program|our\ roundnet\ voucher\ benefits\ program|our\ roundnet\ voucher\ benefit\ plan|our\ roundnet\ voucher\ benefits\ plan|our\ roundnet\ voucher\ benefit\ package|our\ roundnet\ voucher\ benefits\ package|your\ roundnet\ voucher\ benefit\ program|your\ roundnet\ voucher\ benefit\ plan|roundnet\ voucher\ benefit\ for\ remote\ staff|roundnet\ voucher\ benefits\ for\ remote\ staff|roundnet\ voucher\ benefit\ for\ remote\ employees|roundnet\ voucher\ benefits\ for\ remote\ employees|roundnet\ voucher\ benefit\ for\ remote\ team|roundnet\ voucher\ benefit\ for\ remote\ workers|roundnet\ voucher\ benefit\ for\ remote\ team\ members|remote\ roundnet\ voucher\ benefit|remote\ roundnet\ voucher\ benefits|remote\ roundnet\ voucher\ benefit\ program|roundnet\ voucher\ benefit\ for\ hybrid\ staff|roundnet\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\ for\ on\-site\ staff|staff\ roundnet\ voucher\ benefit|staff\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ schemes|roundnet\ voucher\ benefits\ schemes|roundnet\ voucher\ benefit\ of\ \$50|roundnet\ voucher\ benefits\ of\ \$50|roundnet\ voucher\ benefit\ of\ \$25|roundnet\ voucher\ benefit\ of\ \$200|monthly\ free\ roundnet\ voucher\ benefits|free\ monthly\ roundnet\ voucher\ benefit\ program|with\ roundnet\ voucher\ benefits|with\ the\ roundnet\ voucher\ benefit|with\ the\ roundnet\ voucher\ benefits|our\ roundnet\ voucher\ benefit\ for\ staff|our\ roundnet\ voucher\ benefits\ for\ staff|our\ roundnet\ voucher\ benefit\ for\ employees|our\ roundnet\ voucher\ benefit\ for\ team|your\ roundnet\ voucher\ benefit\ for\ staff|roundnet\ voucher\ benefits\ provided|roundnet\ voucher\ benefit\ provided\ for\ staff|weekly\ roundnet\ voucher\ benefit\ program|weekly\ roundnet\ voucher\ benefits\ program|weekly\ roundnet\ voucher\ benefit\ plan|daily\ roundnet\ voucher\ benefit\ program|roundnet\ voucher\ benefit\ for\ part\-timers|roundnet\ voucher\ benefits\ for\ part\-timers|roundnet\ voucher\ benefit\ for\ part\-time\ staff|roundnet\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ roundnet\ voucher\ benefit|complimentary\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ for\ vendors|roundnet\ voucher\ benefits\ for\ vendors|roundnet\ voucher\ benefit\ onsite|roundnet\ voucher\ benefits\ onsite|roundnet\ voucher\ benefit\ on\-site|roundnet\ voucher\ benefit\ for\ seasonal\ staff|roundnet\ voucher\ benefits\ for\ seasonal\ staff|roundnet\ voucher\ benefit\ for\ temporary\ staff|roundnet\ voucher\ benefits\ for\ temporary\ staff|roundnet\ voucher\ benefit\ for\ contract\ staff|roundnet\ voucher\ benefits\ for\ contract\ staff|roundnet\ voucher\ benefits\ for\ on\-site\ staff|roundnet\ voucher\ benefits\ for\ on\-site\ employees|roundnet\ voucher\ benefits\ for\ hybrid\ staff|roundnet\ voucher\ benefits\ for\ hybrid\ employees|roundnet\ voucher\ benefit\ for\ hybrid\ team|roundnet\ voucher\ benefits\ for\ hybrid\ team|roundnet\ voucher\ benefits\ for\ remote\ workers|roundnet\ voucher\ benefit\ for\ on\-site\ team|roundnet\ voucher\ benefits\ for\ on\-site\ team|roundnet\ voucher\ benefit\ for\ on\-site\ workers|roundnet\ voucher\ benefits\ for\ on\-site\ workers|roundnet\ voucher\ benefit\ included\ for\ everyone|roundnet\ voucher\ benefits\ included\ for\ everyone|roundnet\ voucher\ benefit\ \(free\)|roundnet\ voucher\ benefits\ \(free\)|roundnet\ voucher\ benefit\ for\ seasonal\ employees|roundnet\ voucher\ benefit\ for\ temporary\ employees|seasonal\ roundnet\ voucher\ benefit|temporary\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\ for\ seasonal\ workers|roundnet\ voucher\ benefits\ for\ seasonal\ workers|roundnet\ voucher\ benefit\ for\ contract\ workers|roundnet\ voucher\ benefits\ for\ contract\ workers|roundnet\ voucher\ benefit\ for\ hybrid\ workers|roundnet\ voucher\ benefits\ for\ hybrid\ workers|roundnet\ voucher\ benefits\ for\ all\ workers|roundnet\ voucher\ benefit\ options|roundnet\ voucher\ benefits\ options|roundnet\ voucher\ benefit\ option|roundnet\ voucher\ benefit\ for\ volunteers|roundnet\ voucher\ benefits\ for\ volunteers|roundnet\ voucher\ benefits\?|roundnet\ voucher\ benefits:|roundnet\ voucher\ benefits\.|roundnet\ voucher\ benefits!|roundnet\ voucher\ benefits\)|roundnet\ voucher\ benefit\ included\ for\ all|employees\ roundnet\ voucher\ benefit|employees\ roundnet\ voucher\ benefits|a\ roundnet\ voucher\ benefit\ for\ employees|a\ roundnet\ voucher\ benefit\ for\ staff|the\ roundnet\ voucher\ benefit\ for\ employees|the\ roundnet\ voucher\ benefit\ for\ staff|roundnet\ voucher\ benefit\ for\ the\ whole\ team|roundnet\ voucher\ benefits\ for\ the\ whole\ team|roundnet\ voucher\ benefit\ for\ everybody|roundnet\ voucher\ benefits\ for\ everybody|paid\ roundnet\ voucher\ benefit|paid\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ reimbursement|roundnet\ voucher\ benefits\ reimbursement|roundnet\ voucher\ benefit\ for\ new\ staff|roundnet\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ roundnet\ voucher\ benefit|includes\ generous\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\ for\ new\ employees|roundnet\ voucher\ benefits\ for\ new\ employees|roundnet\ voucher\ benefit\ for\ all|roundnet\ voucher\ benefits\ for\ all|roundnet\ voucher\ benefit\ for\ the\ staff|roundnet\ voucher\ benefits\ for\ the\ staff|roundnet\ voucher\ benefit\ for\ the\ employees|roundnet\ voucher\ benefits\ for\ the\ employees|roundnet\ voucher\ benefit\ for\ people|roundnet\ voucher\ benefits\ for\ people|roundnet\ voucher\ benefit\ for\ the\ office|roundnet\ voucher\ benefits\ for\ the\ office|offers\ roundnet\ voucher\ benefit|offers\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ at\ no\ cost|roundnet\ voucher\ benefits\ at\ no\ cost|roundnet\ voucher\ benefit\ annually|roundnet\ voucher\ benefits\ annually|roundnet\ voucher\ benefit\ yearly|roundnet\ voucher\ benefits\ yearly|roundnet\ voucher\ benefit\ for\ staff\ members|roundnet\ voucher\ benefits\ for\ staff\ members|roundnet\ voucher\ benefit\ of\ \$75|roundnet\ voucher\ benefit\ of\ \$150|roundnet\ voucher\ benefit\ of\ \$1000|yearly\ roundnet\ voucher\ benefit|yearly\ roundnet\ voucher\ benefits|we\ offer\ a\ roundnet\ voucher\ benefit|we\ offer\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\ applies|roundnet\ voucher\ benefits\ apply|roundnet\ voucher\ benefit\ eligibility|roundnet\ voucher\ benefits\ eligibility|roundnet\ voucher\ benefit\ for\ freelancers|roundnet\ voucher\ benefits\ for\ freelancers|roundnet\ voucher\ benefit\ for\ gig\ workers|roundnet\ voucher\ benefit\ for\ shift\ workers|roundnet\ voucher\ benefit\ for\ night\ staff|roundnet\ voucher\ benefit\ for\ weekend\ staff|roundnet\ voucher\ benefit\ for\ hourly\ staff|roundnet\ voucher\ benefit\ for\ managers|roundnet\ voucher\ benefit\ for\ directors|roundnet\ voucher\ benefit\ for\ drivers|roundnet\ voucher\ benefit\ for\ nurses|roundnet\ voucher\ benefit\ for\ trainees|roundnet\ voucher\ benefit\ for\ part\-time\ workers|roundnet\ voucher\ benefits\ for\ part\-time\ workers|roundnet\ voucher\ benefit\ for\ full\-time\ workers|roundnet\ voucher\ benefits\ for\ full\-time\ workers|roundnet\ voucher\ benefit\ for\ our\ contractors|roundnet\ voucher\ benefits\ for\ our\ contractors|roundnet\ voucher\ benefit\ of\ \$250|roundnet\ voucher\ benefit\ of\ \$300|roundnet\ voucher\ benefit\ worth\ \$100|roundnet\ voucher\ benefit\ worth\ \$500|roundnet\ voucher\ benefit\ up\ to\ \$100|roundnet\ voucher\ benefits\ up\ to\ \$100|roundnet\ voucher\ benefit\ \(monthly\)|roundnet\ voucher\ benefits\ \(monthly\)|roundnet\ voucher\ benefit\ \(remote\)|roundnet\ voucher\ benefit\ \(for\ employees\)|roundnet\ voucher\ benefit\ subsidy|roundnet\ voucher\ benefit\ discount|roundnet\ voucher\ benefit\ voucher|subsidized\ roundnet\ voucher\ benefit|subsidized\ roundnet\ voucher\ benefits|company\ roundnet\ voucher\ benefit|company\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ –\ program|roundnet\ voucher\ benefit\ –\ included|roundnet\ voucher\ benefit!!|roundnet\ voucher\ benefits!!|roundnet\ voucher\ benefit!\?|roundnet\ voucher\ benefit\ for\ students|roundnet\ voucher\ benefits\ for\ students|roundnet\ voucher\ benefit\ for\ learners|roundnet\ voucher\ benefits\ for\ learners|roundnet\ voucher\ benefit\ for\ pupils|roundnet\ voucher\ benefit\ for\ teachers|roundnet\ voucher\ benefit\ for\ parents|roundnet\ voucher\ benefit\ for\ graduates|roundnet\ voucher\ benefit\ for\ alumni|roundnet\ voucher\ benefit\ for\ a\ student|student\ roundnet\ voucher\ benefit|student\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ credit|roundnet\ voucher\ benefits\ credit|roundnet\ voucher\ benefit\ credits|roundnet\ voucher\ benefit\ worth\ \$250|roundnet\ voucher\ benefits\ worth\ \$250|roundnet\ voucher\ benefit\ worth\ \$50|roundnet\ voucher\ benefit\ worth\ \$200|roundnet\ voucher\ benefit\ worth\ \$75|roundnet\ voucher\ benefit\ worth\ \$150|roundnet\ voucher\ benefit\ of\ \$500|roundnet\ voucher\ benefits\ of\ \$500|roundnet\ voucher\ benefit\ up\ to\ \$250|roundnet\ voucher\ benefits\ up\ to\ \$250|roundnet\ voucher\ benefit\ allowance|roundnet\ voucher\ benefits\ allowance|roundnet\ voucher\ benefit\ cashback|roundnet\ voucher\ benefit\ rebate|roundnet\ voucher\ benefit\ refund|roundnet\ voucher\ benefit\-programs|roundnet\ voucher\ benefits\-programs|roundnet\ voucher\ benefit\-plans|roundnet\ voucher\ benefit\-packages|roundnet\ voucher\ benefit–program|roundnet\ voucher\ benefit–programs|roundnet\ voucher\ benefit–plan|roundnet\ voucher\ benefit–plans|roundnet\ voucher\ benefit–package|roundnet\ voucher\ benefit–packages|roundnet\ voucher\ benefits–program|roundnet\ voucher\ benefits–programs|roundnet\ voucher\ benefit—program|roundnet\ voucher\ benefit—programs|roundnet\ voucher\ benefit—plan|roundnet\ voucher\ benefit—package|roundnet\ voucher\ benefit\ \(staff\)|roundnet\ voucher\ benefits\ \(staff\)|roundnet\ voucher\ benefit\ \(employees\)|roundnet\ voucher\ benefit\ \(team\)|roundnet\ voucher\ benefit\ \(all\ staff\)|roundnet\ voucher\ benefit\ \(everyone\)|roundnet\ voucher\ benefit\ \(for\ staff\)|no\ roundnet\ voucher\ benefit|no\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ policy|roundnet\ voucher\ benefits\ policy|roundnet\ voucher\ benefit\ policies|roundnet\ voucher\ benefits–plan|roundnet\ voucher\ benefits–plans|roundnet\ voucher\ benefits–package|roundnet\ voucher\ benefits–packages|roundnet\ voucher\ benefits—program|roundnet\ voucher\ benefits—programs|roundnet\ voucher\ benefits—plan|roundnet\ voucher\ benefits—plans|roundnet\ voucher\ benefits—package|roundnet\ voucher\ benefits—packages|roundnet\ voucher\ benefit—plans|roundnet\ voucher\ benefit—packages|roundnet\ voucher\ benefit\-perk|roundnet\ voucher\ benefit\-perks|roundnet\ voucher\ benefits\-perk|roundnet\ voucher\ benefit\-scheme|roundnet\ voucher\ benefit\-schemes|roundnet\ voucher\ benefit\-option|roundnet\ voucher\ benefit\-options|roundnet\ voucher\ benefit\-policy|roundnet\ voucher\ benefit\-policies|roundnet\ voucher\ benefit\-entitlement|roundnet\ voucher\ benefit\-reimbursement|roundnet\ voucher\ benefit\-stipend|roundnet\ voucher\ benefit\-allowance|a\ roundnet\ voucher\ benefit\ plan|a\ roundnet\ voucher\ benefit\ plans|a\ roundnet\ voucher\ benefit\ package|a\ roundnet\ voucher\ benefit\ packages|a\ roundnet\ voucher\ benefits\ plan|a\ roundnet\ voucher\ benefits\ package|a\ roundnet\ voucher\ benefit\ perk|a\ roundnet\ voucher\ benefit\ scheme|a\ roundnet\ voucher\ benefit\ policy|the\ roundnet\ voucher\ benefit\ plan|the\ roundnet\ voucher\ benefit\ package|the\ roundnet\ voucher\ benefits\ plan|the\ roundnet\ voucher\ benefits\ package|the\ roundnet\ voucher\ benefit\ perk|the\ roundnet\ voucher\ benefit\ scheme|roundnet\ voucher\ benefit\ today|roundnet\ voucher\ benefits\ today|roundnet\ voucher\ benefit\ now|roundnet\ voucher\ benefits\ now|roundnet\ voucher\ benefit\ plan\ today|roundnet\ voucher\ benefit\ program\ today|roundnet\ voucher\ benefit\ of\ \$400|roundnet\ voucher\ benefits\ of\ \$400|roundnet\ voucher\ benefit\ worth\ \$400|roundnet\ voucher\ benefits\ worth\ \$400|roundnet\ voucher\ benefit\ up\ to\ \$400|roundnet\ voucher\ benefits\ up\ to\ \$400|roundnet\ voucher\ benefit\ of\ \$600|roundnet\ voucher\ benefits\ of\ \$600|roundnet\ voucher\ benefit\ worth\ \$600|roundnet\ voucher\ benefits\ worth\ \$600|roundnet\ voucher\ benefit\ up\ to\ \$600|roundnet\ voucher\ benefits\ up\ to\ \$600|roundnet\ voucher\ benefit\ of\ \$800|roundnet\ voucher\ benefits\ of\ \$800|roundnet\ voucher\ benefit\ worth\ \$800|roundnet\ voucher\ benefits\ worth\ \$800|roundnet\ voucher\ benefit\ up\ to\ \$800|roundnet\ voucher\ benefits\ up\ to\ \$800|roundnet\ voucher\ benefit\ for\ dads|roundnet\ voucher\ benefits\ for\ dads|roundnet\ voucher\ benefit\ for\ fathers|roundnet\ voucher\ benefits\ for\ fathers|roundnet\ voucher\ benefits\ for\ parents|roundnet\ voucher\ benefit\ for\ crew|roundnet\ voucher\ benefits\ for\ crew|roundnet\ voucher\ benefit\ for\ aides|roundnet\ voucher\ benefits\ for\ aides|roundnet\ voucher\ benefit\ for\ temps|roundnet\ voucher\ benefits\ for\ temps|roundnet\ voucher\ benefit\ for\ helpers|roundnet\ voucher\ benefits\ for\ helpers|roundnet\ voucher\ benefit\ for\ apprentices|roundnet\ voucher\ benefits\ for\ apprentices|roundnet\ voucher\ benefit\ for\ applicants|roundnet\ voucher\ benefits\ for\ applicants|roundnet\ voucher\ benefit\ for\ candidates|roundnet\ voucher\ benefits\ for\ candidates|roundnet\ voucher\ benefit\ for\ executives|roundnet\ voucher\ benefits\ for\ executives|roundnet\ voucher\ benefit\ bonus|roundnet\ voucher\ benefits\ bonus|roundnet\ voucher\ benefit\ grant|roundnet\ voucher\ benefits\ grant|roundnet\ voucher\ benefit\ points|roundnet\ voucher\ benefits\ points|roundnet\ voucher\ benefit\ reward|roundnet\ voucher\ benefits\ reward|roundnet\ voucher\ benefit\ coverage|roundnet\ voucher\ benefits\ coverage|roundnet\ voucher\ benefit\ fund|roundnet\ voucher\ benefits\ fund|roundnet\ voucher\ benefit\ support|roundnet\ voucher\ benefits\ support|additional\ roundnet\ voucher\ benefit|additional\ roundnet\ voucher\ benefits|extra\ roundnet\ voucher\ benefit|extra\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ \$400|roundnet\ voucher\ benefits\ \$400|roundnet\ voucher\ benefit\ \$600|roundnet\ voucher\ benefits\ \$600|roundnet\ voucher\ benefit\ \$800|roundnet\ voucher\ benefits\ \$800|roundnet\ voucher\ benefit\ \$900|roundnet\ voucher\ benefits\ \$900|roundnet\ voucher\ benefit\ of\ \$900|roundnet\ voucher\ benefits\ of\ \$900|roundnet\ voucher\ benefit\ worth\ \$900|roundnet\ voucher\ benefits\ worth\ \$900|roundnet\ voucher\ benefit\ up\ to\ \$900|roundnet\ voucher\ benefits\ up\ to\ \$900|roundnet\ voucher\ benefit\ for\ moms|roundnet\ voucher\ benefits\ for\ moms|roundnet\ voucher\ benefit\ for\ mothers|roundnet\ voucher\ benefits\ for\ mothers|roundnet\ voucher\ benefit\ for\ kids|roundnet\ voucher\ benefits\ for\ kids|roundnet\ voucher\ benefit\ for\ children|roundnet\ voucher\ benefits\ for\ children|roundnet\ voucher\ benefit\ for\ seniors|roundnet\ voucher\ benefits\ for\ seniors|roundnet\ voucher\ benefit\ for\ retirees|roundnet\ voucher\ benefits\ for\ retirees|roundnet\ voucher\ benefit\ for\ veterans|roundnet\ voucher\ benefits\ for\ veterans|roundnet\ voucher\ benefit\ for\ spouses|roundnet\ voucher\ benefits\ for\ spouses|roundnet\ voucher\ benefit\ for\ partners|roundnet\ voucher\ benefits\ for\ partners|roundnet\ voucher\ benefit\ for\ families|roundnet\ voucher\ benefits\ for\ families|roundnet\ voucher\ benefit\ for\ dependents|roundnet\ voucher\ benefits\ for\ dependents|roundnet\ voucher\ benefit\ card|roundnet\ voucher\ benefits\ card|roundnet\ voucher\ benefit\ pass|roundnet\ voucher\ benefits\ pass|roundnet\ voucher\ benefit\ access|roundnet\ voucher\ benefits\ access|roundnet\ voucher\ benefit\ entry|roundnet\ voucher\ benefits\ entry|roundnet\ voucher\ benefit\ \$1000|roundnet\ voucher\ benefits\ \$1000|roundnet\ voucher\ benefit\ worth\ \$1000|roundnet\ voucher\ benefits\ worth\ \$1000|roundnet\ voucher\ benefit\ up\ to\ \$1000|roundnet\ voucher\ benefits\ up\ to\ \$1000|roundnet\ voucher\ benefit\ \$125|roundnet\ voucher\ benefits\ \$125|roundnet\ voucher\ benefit\ \$175|roundnet\ voucher\ benefits\ \$175|roundnet\ voucher\ benefit\ for\ grandparents|roundnet\ voucher\ benefits\ for\ grandparents|roundnet\ voucher\ benefit\ for\ toddlers|roundnet\ voucher\ benefits\ for\ toddlers|roundnet\ voucher\ benefit\ for\ infants|roundnet\ voucher\ benefits\ for\ infants|roundnet\ voucher\ benefit\ for\ babies|roundnet\ voucher\ benefits\ for\ babies|roundnet\ voucher\ benefit\ for\ teens|roundnet\ voucher\ benefits\ for\ teens|roundnet\ voucher\ benefit\ for\ teenagers|roundnet\ voucher\ benefits\ for\ teenagers|roundnet\ voucher\ benefit\ for\ adults|roundnet\ voucher\ benefits\ for\ adults|roundnet\ voucher\ benefit\ for\ women|roundnet\ voucher\ benefits\ for\ women|roundnet\ voucher\ benefit\ for\ men|roundnet\ voucher\ benefits\ for\ men|roundnet\ voucher\ benefit\ for\ girls|roundnet\ voucher\ benefits\ for\ girls|roundnet\ voucher\ benefit\ for\ boys|roundnet\ voucher\ benefits\ for\ boys|roundnet\ voucher\ benefit\ ticket|roundnet\ voucher\ benefits\ ticket|roundnet\ voucher\ benefits\ voucher|roundnet\ voucher\ benefit\ membership|roundnet\ voucher\ benefits\ membership|roundnet\ voucher\ benefit\ subscription|roundnet\ voucher\ benefits\ subscription|roundnet\ voucher\ benefit\ \$1500|roundnet\ voucher\ benefits\ \$1500|roundnet\ voucher\ benefit\ worth\ \$1500|roundnet\ voucher\ benefits\ worth\ \$1500|roundnet\ voucher\ benefit\ up\ to\ \$1500|roundnet\ voucher\ benefits\ up\ to\ \$1500|roundnet\ voucher\ benefit\ \$225|roundnet\ voucher\ benefits\ \$225|roundnet\ voucher\ benefit\ \$275|roundnet\ voucher\ benefits\ \$275|roundnet\ voucher\ benefit\ is\ included|roundnet\ voucher\ benefits\ are\ included|roundnet\ voucher\ benefit\ is\ provided|roundnet\ voucher\ benefits\ are\ provided|roundnet\ voucher\ benefit\ \-\ included|roundnet\ voucher\ benefits\ \-\ included|roundnet\ voucher\ benefit\ \-\ provided|roundnet\ voucher\ benefits\ \-\ provided|a\ monthly\ roundnet\ voucher\ benefit|a\ monthly\ roundnet\ voucher\ benefits|the\ monthly\ roundnet\ voucher\ benefit|roundnet\ voucher\ benefit\ per\ month|roundnet\ voucher\ benefits\ per\ month|roundnet\ voucher\ benefit\ per\ year|roundnet\ voucher\ benefits\ per\ year|roundnet\ voucher\ benefit\ \(worth\ \$100\)|roundnet\ voucher\ benefits\ \(worth\ \$100\)|roundnet\ voucher\ benefit\ \&\ more|roundnet\ voucher\ benefits\ \&\ more|roundnet\ voucher\ benefit\ from\ day\ one|roundnet\ voucher\ benefits\ from\ day\ one|roundnet\ voucher\ benefit\ for\ every\ employee|roundnet\ voucher\ benefits\ for\ every\ employee|roundnet\ voucher\ benefit\ for\ each\ employee|roundnet\ voucher\ benefits\ for\ each\ employee|roundnet\ voucher\ benefit\ for\ every\ worker|roundnet\ voucher\ benefits\ for\ every\ worker|roundnet\ voucher\ benefit\ for\ each\ worker|roundnet\ voucher\ benefits\ for\ each\ worker|roundnet\ voucher\ benefit\ for\ employee|roundnet\ voucher\ benefits\ for\ employee|roundnet\ voucher\ benefit\ for\ worker|roundnet\ voucher\ benefits\ for\ worker|roundnet\ voucher\ benefit\ for\ all\ the\ staff|roundnet\ voucher\ benefits\ for\ all\ the\ staff|roundnet\ voucher\ benefit\ for\ all\ the\ employees|roundnet\ voucher\ benefits\ for\ all\ the\ employees|roundnet\ voucher\ benefit\ perks|roundnet\ voucher\ benefits\ perks|roundnet\ voucher\ benefit\ weekly|roundnet\ voucher\ benefits\ weekly|roundnet\ voucher\ benefit\ \$700|roundnet\ voucher\ benefits\ \$700|roundnet\ voucher\ benefit\ \$500|roundnet\ voucher\ benefits\ \$500|roundnet\ voucher\ benefit\ worth\ \$950|roundnet\ voucher\ benefits\ worth\ \$950|roundnet\ voucher\ benefit\ worth\ \$700|roundnet\ voucher\ benefits\ worth\ \$700|roundnet\ voucher\ benefit\ up\ to\ \$700|roundnet\ voucher\ benefits\ up\ to\ \$700|roundnet\ voucher\ benefit\ for\ sons|roundnet\ voucher\ benefits\ for\ sons|roundnet\ voucher\ benefit\ for\ daughters|roundnet\ voucher\ benefits\ for\ daughters|roundnet\ voucher\ benefit\ for\ siblings|roundnet\ voucher\ benefits\ for\ siblings|roundnet\ voucher\ benefit\ for\ brothers|roundnet\ voucher\ benefits\ for\ brothers|roundnet\ voucher\ benefit\ for\ sisters|roundnet\ voucher\ benefits\ for\ sisters|roundnet\ voucher\ benefit\ for\ husbands|roundnet\ voucher\ benefits\ for\ husbands|roundnet\ voucher\ benefit\ for\ wives|roundnet\ voucher\ benefits\ for\ wives|roundnet\ voucher\ benefit\ for\ grandchildren|roundnet\ voucher\ benefits\ for\ grandchildren|roundnet\ voucher\ benefit\ for\ nieces|roundnet\ voucher\ benefits\ for\ nieces|roundnet\ voucher\ benefit\ for\ nephews|roundnet\ voucher\ benefits\ for\ nephews|roundnet\ voucher\ benefit\ for\ uncles|roundnet\ voucher\ benefits\ for\ uncles|roundnet\ voucher\ benefit\ for\ aunts|roundnet\ voucher\ benefits\ for\ aunts|roundnet\ voucher\ benefit\ for\ cousins|roundnet\ voucher\ benefits\ for\ cousins|roundnet\ voucher\ benefit\ wallet|roundnet\ voucher\ benefits\ wallet|roundnet\ voucher\ benefit\ gift|roundnet\ voucher\ benefits\ gift|roundnet\ voucher\ benefit\ coupon|roundnet\ voucher\ benefits\ coupon|roundnet\ voucher\ benefit\ deal|roundnet\ voucher\ benefits\ deal|roundnet\ voucher\ benefit\ credit\ card|roundnet\ voucher\ benefits\ credit\ card|roundnet\ voucher\ benefit\ gift\ card|roundnet\ voucher\ benefits\ gift\ card|roundnet\ voucher\ benefit\ \$2000|roundnet\ voucher\ benefits\ \$2000|roundnet\ voucher\ benefit\ worth\ \$2000|roundnet\ voucher\ benefits\ worth\ \$2000|roundnet\ voucher\ benefit\ up\ to\ \$2000|roundnet\ voucher\ benefits\ up\ to\ \$2000|roundnet\ voucher\ benefit\ \$325|roundnet\ voucher\ benefits\ \$325|roundnet\ voucher\ benefit\ \$375|roundnet\ voucher\ benefits\ \$375|roundnet\ voucher\ benefit…|roundnet\ voucher\ benefits…|roundnet\ voucher\ benefit\ …|roundnet\ voucher\ benefits\ …|roundnet\ voucher\ benefit\-|roundnet\ voucher\ benefits\-|roundnet\ voucher\ benefit\ \-|roundnet\ voucher\ benefits\ \-|roundnet\ voucher\ benefit–|roundnet\ voucher\ benefits–|roundnet\ voucher\ benefit—|roundnet\ voucher\ benefits—|roundnet\ voucher\ benefit\ wallet\ for\ employees|roundnet\ voucher\ benefits\ wallet\ for\ employees|roundnet\ voucher\ benefit\ wallet\ for\ staff|roundnet\ voucher\ benefits\ wallet\ for\ staff|roundnet\ voucher\ benefit\ for\ in\-laws|roundnet\ voucher\ benefits\ for\ in\-laws|roundnet\ voucher\ benefit\ for\ stepchildren|roundnet\ voucher\ benefits\ for\ stepchildren|roundnet\ voucher\ benefit\ for\ stepkids|roundnet\ voucher\ benefits\ for\ stepkids|roundnet\ voucher\ benefit\ for\ foster\ children|roundnet\ voucher\ benefits\ for\ foster\ children|roundnet\ voucher\ benefit\ for\ adopted\ children|roundnet\ voucher\ benefits\ for\ adopted\ children|roundnet\ voucher\ benefit\ for\ godchildren|roundnet\ voucher\ benefits\ for\ godchildren|roundnet\ voucher\ benefit\ for\ grandsons|roundnet\ voucher\ benefits\ for\ grandsons|roundnet\ voucher\ benefit\ for\ granddaughters|roundnet\ voucher\ benefits\ for\ granddaughters|roundnet\ voucher\ benefit\ for\ great\-grandchildren|roundnet\ voucher\ benefits\ for\ great\-grandchildren|roundnet\ voucher\ benefit\ for\ parents\-in\-law|roundnet\ voucher\ benefits\ for\ parents\-in\-law|roundnet\ voucher\ benefit\ for\ mothers\-in\-law|roundnet\ voucher\ benefits\ for\ mothers\-in\-law|roundnet\ voucher\ benefit\ for\ fathers\-in\-law|roundnet\ voucher\ benefits\ for\ fathers\-in\-law|roundnet\ voucher\ benefit\ for\ sisters\-in\-law|roundnet\ voucher\ benefits\ for\ sisters\-in\-law|roundnet\ voucher\ benefit\ for\ brothers\-in\-law|roundnet\ voucher\ benefits\ for\ brothers\-in\-law|roundnet\ voucher\ benefit\ check|roundnet\ voucher\ benefits\ check|roundnet\ voucher\ benefit\ payout|roundnet\ voucher\ benefits\ payout|roundnet\ voucher\ benefit\ app|roundnet\ voucher\ benefits\ app|roundnet\ voucher\ benefit\ portal|roundnet\ voucher\ benefits\ portal|roundnet\ voucher\ benefit\ account|roundnet\ voucher\ benefits\ account|roundnet\ voucher\ benefit\ balance|roundnet\ voucher\ benefits\ balance|roundnet\ voucher\ benefit\ \$2500|roundnet\ voucher\ benefits\ \$2500|roundnet\ voucher\ benefit\ worth\ \$2500|roundnet\ voucher\ benefits\ worth\ \$2500|roundnet\ voucher\ benefit\ up\ to\ \$2500|roundnet\ voucher\ benefits\ up\ to\ \$2500|roundnet\ voucher\ benefit\ \$100|roundnet\ voucher\ benefits\ \$100|roundnet\ voucher\ benefit\ \$425|roundnet\ voucher\ benefits\ \$425|roundnet\ voucher\ benefit\ \$475|roundnet\ voucher\ benefits\ \$475|roundnet\ voucher\ benefit\ each\ month|roundnet\ voucher\ benefits\ each\ month|roundnet\ voucher\ benefit\ every\ month|roundnet\ voucher\ benefits\ every\ month|roundnet\ voucher\ benefit\ each\ year|roundnet\ voucher\ benefits\ each\ year|roundnet\ voucher\ benefit\ every\ year|roundnet\ voucher\ benefits\ every\ year|roundnet\ voucher\ benefit\ each\ week|roundnet\ voucher\ benefits\ each\ week|roundnet\ voucher\ benefit\ every\ week|roundnet\ voucher\ benefits\ every\ week|roundnet\ voucher\ benefit\ each\ day|roundnet\ voucher\ benefits\ each\ day|roundnet\ voucher\ benefit\ every\ day|roundnet\ voucher\ benefits\ every\ day|roundnet\ voucher\ benefit\ per\ week|roundnet\ voucher\ benefits\ per\ week|roundnet\ voucher\ benefit\ per\ day|roundnet\ voucher\ benefits\ per\ day|roundnet\ voucher\ benefit;|roundnet\ voucher\ benefits;|roundnet\ voucher\ benefit,|roundnet\ voucher\ benefits,|roundnet\ voucher\ benefit\ check\ for\ employees|roundnet\ voucher\ benefits\ check\ for\ employees|roundnet\ voucher\ benefit\ account\ for\ staff|roundnet\ voucher\ benefits\ account\ for\ staff|free\ roundnet\ voucher\ benefits\ for\ all\ staff|free\ roundnet\ voucher\ benefit\ for\ all\ employees|free\ roundnet\ voucher\ benefits\ for\ all\ employees|free\ roundnet\ voucher\ benefits\ for\ team|free\ roundnet\ voucher\ benefit\ for\ volunteers|free\ roundnet\ voucher\ benefits\ for\ volunteers|free\ roundnet\ voucher\ benefit\ for\ workers|free\ roundnet\ voucher\ benefits\ for\ workers|free\ roundnet\ voucher\ benefit\ for\ everyone|free\ roundnet\ voucher\ benefits\ for\ everyone|free\ roundnet\ voucher\ benefit\ for\ team\ members|free\ roundnet\ voucher\ benefits\ for\ team\ members|free\ roundnet\ voucher\ benefit\ for\ colleagues|free\ roundnet\ voucher\ benefits\ for\ colleagues|includes\ roundnet\ voucher\ benefit\ for\ staff|includes\ roundnet\ voucher\ benefits\ for\ staff|includes\ roundnet\ voucher\ benefit\ for\ employees|includes\ roundnet\ voucher\ benefits\ for\ employees|includes\ roundnet\ voucher\ benefit\ for\ all\ staff|includes\ roundnet\ voucher\ benefits\ for\ all\ staff|includes\ roundnet\ voucher\ benefit\ for\ all\ employees|includes\ roundnet\ voucher\ benefits\ for\ all\ employees|includes\ roundnet\ voucher\ benefit\ for\ team|includes\ roundnet\ voucher\ benefits\ for\ team|includes\ roundnet\ voucher\ benefit\ for\ volunteers|includes\ roundnet\ voucher\ benefits\ for\ volunteers|includes\ roundnet\ voucher\ benefit\ for\ workers|includes\ roundnet\ voucher\ benefits\ for\ workers|includes\ roundnet\ voucher\ benefit\ for\ everyone|includes\ roundnet\ voucher\ benefits\ for\ everyone|includes\ roundnet\ voucher\ benefit\ for\ team\ members|includes\ roundnet\ voucher\ benefits\ for\ team\ members|includes\ roundnet\ voucher\ benefit\ for\ colleagues|includes\ roundnet\ voucher\ benefits\ for\ colleagues|with\ roundnet\ voucher\ benefit\ for\ staff|with\ roundnet\ voucher\ benefits\ for\ staff|with\ roundnet\ voucher\ benefit\ for\ employees|with\ roundnet\ voucher\ benefits\ for\ employees|with\ roundnet\ voucher\ benefit\ for\ all\ staff|with\ roundnet\ voucher\ benefits\ for\ all\ staff|with\ roundnet\ voucher\ benefit\ for\ all\ employees|with\ roundnet\ voucher\ benefits\ for\ all\ employees|with\ roundnet\ voucher\ benefit\ for\ team|with\ roundnet\ voucher\ benefits\ for\ team|with\ roundnet\ voucher\ benefit\ for\ volunteers|with\ roundnet\ voucher\ benefits\ for\ volunteers|with\ roundnet\ voucher\ benefit\ for\ workers|with\ roundnet\ voucher\ benefits\ for\ workers|with\ roundnet\ voucher\ benefit\ for\ everyone|with\ roundnet\ voucher\ benefits\ for\ everyone|with\ roundnet\ voucher\ benefit\ for\ team\ members|with\ roundnet\ voucher\ benefits\ for\ team\ members|with\ roundnet\ voucher\ benefit\ for\ colleagues|with\ roundnet\ voucher\ benefits\ for\ colleagues|our\ roundnet\ voucher\ benefits\ for\ employees|our\ roundnet\ voucher\ benefit\ for\ all\ staff|our\ roundnet\ voucher\ benefits\ for\ all\ staff|our\ roundnet\ voucher\ benefit\ for\ all\ employees|our\ roundnet\ voucher\ benefits\ for\ all\ employees|our\ roundnet\ voucher\ benefits\ for\ team|our\ roundnet\ voucher\ benefit\ for\ volunteers|our\ roundnet\ voucher\ benefits\ for\ volunteers|our\ roundnet\ voucher\ benefit\ for\ workers|our\ roundnet\ voucher\ benefits\ for\ workers|our\ roundnet\ voucher\ benefit\ for\ everyone|our\ roundnet\ voucher\ benefits\ for\ everyone|our\ roundnet\ voucher\ benefit\ for\ team\ members|our\ roundnet\ voucher\ benefits\ for\ team\ members|our\ roundnet\ voucher\ benefit\ for\ colleagues|our\ roundnet\ voucher\ benefits\ for\ colleagues|your\ roundnet\ voucher\ benefits\ for\ staff|your\ roundnet\ voucher\ benefit\ for\ employees|your\ roundnet\ voucher\ benefits\ for\ employees|your\ roundnet\ voucher\ benefit\ for\ all\ staff|your\ roundnet\ voucher\ benefits\ for\ all\ staff|your\ roundnet\ voucher\ benefit\ for\ all\ employees|your\ roundnet\ voucher\ benefits\ for\ all\ employees|your\ roundnet\ voucher\ benefit\ for\ team|your\ roundnet\ voucher\ benefits\ for\ team|your\ roundnet\ voucher\ benefit\ for\ volunteers|your\ roundnet\ voucher\ benefits\ for\ volunteers|your\ roundnet\ voucher\ benefit\ for\ workers|your\ roundnet\ voucher\ benefits\ for\ workers|your\ roundnet\ voucher\ benefit\ for\ everyone|your\ roundnet\ voucher\ benefits\ for\ everyone|your\ roundnet\ voucher\ benefit\ for\ team\ members|your\ roundnet\ voucher\ benefits\ for\ team\ members|your\ roundnet\ voucher\ benefit\ for\ colleagues|your\ roundnet\ voucher\ benefits\ for\ colleagues|roundnet\ voucher\ benefit\ for\ widows|roundnet\ voucher\ benefits\ for\ widows|roundnet\ voucher\ benefit\ for\ widowers|roundnet\ voucher\ benefits\ for\ widowers|roundnet\ voucher\ benefit\ for\ orphans|roundnet\ voucher\ benefits\ for\ orphans|roundnet\ voucher\ benefit\ for\ foster\ parents|roundnet\ voucher\ benefits\ for\ foster\ parents|roundnet\ voucher\ benefit\ for\ single\ parents|roundnet\ voucher\ benefits\ for\ single\ parents|roundnet\ voucher\ benefit\ for\ new\ parents|roundnet\ voucher\ benefits\ for\ new\ parents|roundnet\ voucher\ benefit\ for\ expecting\ mothers|roundnet\ voucher\ benefits\ for\ expecting\ mothers|roundnet\ voucher\ benefit\ for\ pregnant\ women|roundnet\ voucher\ benefits\ for\ pregnant\ women|roundnet\ voucher\ benefit\ helpline|roundnet\ voucher\ benefits\ helpline|roundnet\ voucher\ benefit\ hotline|roundnet\ voucher\ benefits\ hotline|roundnet\ voucher\ benefit\ center|roundnet\ voucher\ benefits\ center|roundnet\ voucher\ benefit\ centre|roundnet\ voucher\ benefits\ centre|roundnet\ voucher\ benefit\ office|roundnet\ voucher\ benefits\ office|roundnet\ voucher\ benefit\ desk|roundnet\ voucher\ benefits\ desk|roundnet\ voucher\ benefit\ line|roundnet\ voucher\ benefits\ line|roundnet\ voucher\ benefit\ \$3000|roundnet\ voucher\ benefits\ \$3000|roundnet\ voucher\ benefit\ worth\ \$3000|roundnet\ voucher\ benefits\ worth\ \$3000|roundnet\ voucher\ benefit\ up\ to\ \$3000|roundnet\ voucher\ benefits\ up\ to\ \$3000|roundnet\ voucher\ benefit\ \$525|roundnet\ voucher\ benefits\ \$525|roundnet\ voucher\ benefit\ \$575|roundnet\ voucher\ benefits\ \$575|roundnet\ voucher\ benefit\ twice\ a\ month|roundnet\ voucher\ benefits\ twice\ a\ month|roundnet\ voucher\ benefit\ twice\ a\ year|roundnet\ voucher\ benefits\ twice\ a\ year|roundnet\ voucher\ benefit\ once\ a\ month|roundnet\ voucher\ benefits\ once\ a\ month|roundnet\ voucher\ benefit\ once\ a\ year|roundnet\ voucher\ benefits\ once\ a\ year|roundnet\ voucher\ benefit\.\.|roundnet\ voucher\ benefits\.\.|free\ roundnet\-voucher\ benefit|free\ roundnet\-voucher\ benefits|includes\ roundnet\-voucher\ benefit|includes\ roundnet\-voucher\ benefits|with\ roundnet\-voucher\ benefit|with\ roundnet\-voucher\ benefits|our\ roundnet\-voucher\ benefit|our\ roundnet\-voucher\ benefits|your\ roundnet\-voucher\ benefit|your\ roundnet\-voucher\ benefits|a\ roundnet\-voucher\ benefits|the\ roundnet\-voucher\ benefit|monthly\ roundnet\-voucher\ benefit|monthly\ roundnet\-voucher\ benefits|annual\ roundnet\-voucher\ benefit|annual\ roundnet\-voucher\ benefits|generous\ roundnet\-voucher\ benefit|generous\ roundnet\-voucher\ benefits|paid\ roundnet\-voucher\ benefit|paid\ roundnet\-voucher\ benefits|roundnet\-voucher\ benefits\ for\ employees|roundnet\-voucher\ benefits\ for\ all\ staff|roundnet\-voucher\ benefits\ for\ all\ employees|roundnet\-voucher\ benefits\ for\ team|roundnet\-voucher\ benefit\ for\ volunteers|roundnet\-voucher\ benefits\ for\ volunteers|roundnet\-voucher\ benefit\ for\ workers|roundnet\-voucher\ benefits\ for\ workers|roundnet\-voucher\ benefit\ for\ everyone|roundnet\-voucher\ benefits\ for\ everyone|roundnet\-voucher\ benefit\ for\ team\ members|roundnet\-voucher\ benefits\ for\ team\ members|roundnet\-voucher\ benefit\ for\ colleagues|roundnet\-voucher\ benefits\ for\ colleagues|roundnet\-voucher\ benefit\ for\ contractors|roundnet\-voucher\ benefits\ for\ contractors|roundnet\-voucher\ benefit\ for\ interns|roundnet\-voucher\ benefits\ for\ interns|roundnet\-voucher\ benefit\ package|roundnet\-voucher\ benefits\ package|roundnet\-voucher\ benefit\ scheme|roundnet\-voucher\ benefits\ scheme|roundnet\-voucher\ benefit\ policy|roundnet\-voucher\ benefits\ policy|roundnet\-voucher\ benefit\ perk|roundnet\-voucher\ benefits\ perk|roundnet\-voucher\ benefit\ options|roundnet\-voucher\ benefits\ options|roundnet\ voucher\ benefit\ \$3500|roundnet\ voucher\ benefits\ \$3500|roundnet\ voucher\ benefit\ worth\ \$3500|roundnet\ voucher\ benefits\ worth\ \$3500|roundnet\ voucher\ benefit\ up\ to\ \$3500|roundnet\ voucher\ benefits\ up\ to\ \$3500|roundnet\ voucher\ benefit\ \$625|roundnet\ voucher\ benefits\ \$625|roundnet\ voucher\ benefit\ \$675|roundnet\ voucher\ benefits\ \$675|roundnet\ voucher\ benefit\ for\ stepparents|roundnet\ voucher\ benefits\ for\ stepparents|roundnet\ voucher\ benefit\ for\ stepmothers|roundnet\ voucher\ benefits\ for\ stepmothers|roundnet\ voucher\ benefit\ for\ stepfathers|roundnet\ voucher\ benefits\ for\ stepfathers|roundnet\ voucher\ benefit\ for\ godparents|roundnet\ voucher\ benefits\ for\ godparents|roundnet\ voucher\ benefit\ for\ godmothers|roundnet\ voucher\ benefits\ for\ godmothers|roundnet\ voucher\ benefit\ for\ godfathers|roundnet\ voucher\ benefits\ for\ godfathers|roundnet\ voucher\ benefit\ for\ boyfriends|roundnet\ voucher\ benefits\ for\ boyfriends|roundnet\ voucher\ benefit\ for\ girlfriends|roundnet\ voucher\ benefits\ for\ girlfriends|roundnet\ voucher\ benefit\ marketplace|roundnet\ voucher\ benefits\ marketplace|roundnet\ voucher\ benefit\ store|roundnet\ voucher\ benefits\ store|roundnet\ voucher\ benefit\ shop|roundnet\ voucher\ benefits\ shop|roundnet\ voucher\ benefit\ catalog|roundnet\ voucher\ benefits\ catalog|roundnet\ voucher\ benefit\ catalogue|roundnet\ voucher\ benefits\ catalogue|roundnet\ voucher\ benefit\ directory|roundnet\ voucher\ benefits\ directory|roundnet\ voucher\ benefit\ guide|roundnet\ voucher\ benefits\ guide|roundnet\ voucher\ benefit\ handbook|roundnet\ voucher\ benefits\ handbook|roundnet\ voucher\ benefit\ every\ other\ month|roundnet\ voucher\ benefits\ every\ other\ month|roundnet\ voucher\ benefit\ every\ other\ year|roundnet\ voucher\ benefits\ every\ other\ year|roundnet\ voucher\ benefit\ every\ other\ week|roundnet\ voucher\ benefits\ every\ other\ week|roundnet\ voucher\ benefit\ twice\ weekly|roundnet\ voucher\ benefits\ twice\ weekly|roundnet\ voucher\ benefit\ twice\ monthly|roundnet\ voucher\ benefits\ twice\ monthly|roundnet\ voucher\ benefit\ twice\ yearly|roundnet\ voucher\ benefits\ twice\ yearly|roundnet\ voucher\ benefit\ once\ weekly|roundnet\ voucher\ benefits\ once\ weekly|roundnet\ voucher\ benefits\.\.\.|"roundnet\ voucher\ benefit"|"roundnet\ voucher\ benefits"|'roundnet\ voucher\ benefit'|'roundnet\ voucher\ benefits'|“roundnet\ voucher\ benefit”|“roundnet\ voucher\ benefits”|‘roundnet\ voucher\ benefit’|‘roundnet\ voucher\ benefits’|\[roundnet\ voucher\ benefit\]|\[roundnet\ voucher\ benefits\]|\{roundnet\ voucher\ benefit\}|\{roundnet\ voucher\ benefits\}|«roundnet\ voucher\ benefit»|«roundnet\ voucher\ benefits»|\(roundnet\ voucher\ benefit|\(roundnet\ voucher\ benefits|\[roundnet\ voucher\ benefit|\[roundnet\ voucher\ benefits|roundnet​\ voucher\ benefit|roundnet​\ voucher\ benefits|roundnet\ voucher\ bene​fit|roundnet\ voucher\ bene​fits|roundnet‌\ voucher\ benefit|roundnet‌\ voucher\ benefits|roundnet\ voucher\ bene‌fit|roundnet\ voucher\ bene‌fits|roundnet‍\ voucher\ benefit|roundnet‍\ voucher\ benefits|roundnet\ voucher\ bene‍fit|roundnet\ voucher\ bene‍fits|roundnet­\ voucher\ benefit|roundnet­\ voucher\ benefits|roundnet\ voucher\ bene­fit|roundnet\ voucher\ bene­fits|roundnet⁠\ voucher\ benefit|roundnet⁠\ voucher\ benefits|roundnet\ voucher\ bene⁠fit|roundnet\ voucher\ bene⁠fits|roundnet﻿\ voucher\ benefit|roundnet﻿\ voucher\ benefits|roundnet\ voucher\ bene﻿fit|roundnet\ voucher\ bene﻿fits|roundnet\ voucher\ benefit\ \&\ perks|roundnet\ voucher\ benefits\ \&\ perks|roundnet\ voucher\ benefit\ \+\ perks|roundnet\ voucher\ benefits\ \+\ perks|roundnet\ voucher\ benefit\ \&\ benefits|roundnet\ voucher\ benefits\ \&\ benefits|roundnet\ voucher\ benefit\ \+\ benefits|roundnet\ voucher\ benefits\ \+\ benefits|roundnet\ voucher\ benefit\ \&\ extras|roundnet\ voucher\ benefits\ \&\ extras|roundnet\ voucher\ benefit\ \+\ extras|roundnet\ voucher\ benefits\ \+\ extras|plus\ roundnet\ voucher\ benefit|plus\ roundnet\ voucher\ benefits|plus\ roundnet\ voucher\ benefit\ program|plus\ roundnet\ voucher\ benefits\ program|also\ roundnet\ voucher\ benefit|also\ roundnet\ voucher\ benefits|also\ roundnet\ voucher\ benefit\ program|also\ roundnet\ voucher\ benefits\ program|our\ roundnet\ voucher\ benefit\ scheme|our\ roundnet\ voucher\ benefits\ scheme|our\ roundnet\ voucher\ benefit\ perk|our\ roundnet\ voucher\ benefits\ perk|your\ roundnet\ voucher\ benefits\ program|your\ roundnet\ voucher\ benefits\ plan|your\ roundnet\ voucher\ benefit\ package|your\ roundnet\ voucher\ benefits\ package|your\ roundnet\ voucher\ benefit\ scheme|your\ roundnet\ voucher\ benefits\ scheme|your\ roundnet\ voucher\ benefit\ perk|your\ roundnet\ voucher\ benefits\ perk|the\ roundnet\ voucher\ benefits\ program|the\ roundnet\ voucher\ benefits\ scheme|the\ roundnet\ voucher\ benefits\ perk|a\ roundnet\ voucher\ benefits\ scheme|a\ roundnet\ voucher\ benefits\ perk|free\ roundnet\ voucher\ benefit\ package|free\ roundnet\ voucher\ benefits\ package|free\ roundnet\ voucher\ benefit\ scheme|free\ roundnet\ voucher\ benefits\ scheme|free\ roundnet\ voucher\ benefit\ perk|free\ roundnet\ voucher\ benefits\ perk|staff\ roundnet\ voucher\ benefits\ program|staff\ roundnet\ voucher\ benefit\ plan|staff\ roundnet\ voucher\ benefits\ plan|staff\ roundnet\ voucher\ benefit\ package|staff\ roundnet\ voucher\ benefits\ package|staff\ roundnet\ voucher\ benefit\ scheme|staff\ roundnet\ voucher\ benefits\ scheme|staff\ roundnet\ voucher\ benefit\ perk|staff\ roundnet\ voucher\ benefits\ perk|employee\ roundnet\ voucher\ benefits\ plan|employee\ roundnet\ voucher\ benefit\ package|employee\ roundnet\ voucher\ benefits\ package|employee\ roundnet\ voucher\ benefit\ scheme|employee\ roundnet\ voucher\ benefits\ scheme|employee\ roundnet\ voucher\ benefit\ perk|employee\ roundnet\ voucher\ benefits\ perk|monthly\ roundnet\ voucher\ benefit\ scheme|monthly\ roundnet\ voucher\ benefits\ scheme|monthly\ roundnet\ voucher\ benefit\ perk|monthly\ roundnet\ voucher\ benefits\ perk|annual\ roundnet\ voucher\ benefits\ program|annual\ roundnet\ voucher\ benefits\ plan|annual\ roundnet\ voucher\ benefits\ package|annual\ roundnet\ voucher\ benefit\ scheme|annual\ roundnet\ voucher\ benefits\ scheme|annual\ roundnet\ voucher\ benefit\ perk|annual\ roundnet\ voucher\ benefits\ perk|generous\ roundnet\ voucher\ benefits\ plan|generous\ roundnet\ voucher\ benefits\ package|generous\ roundnet\ voucher\ benefit\ scheme|generous\ roundnet\ voucher\ benefits\ scheme|generous\ roundnet\ voucher\ benefit\ perk|generous\ roundnet\ voucher\ benefits\ perk|paid\ roundnet\ voucher\ benefit\ program|paid\ roundnet\ voucher\ benefits\ program|paid\ roundnet\ voucher\ benefit\ plan|paid\ roundnet\ voucher\ benefits\ plan|paid\ roundnet\ voucher\ benefit\ package|paid\ roundnet\ voucher\ benefits\ package|paid\ roundnet\ voucher\ benefit\ scheme|paid\ roundnet\ voucher\ benefits\ scheme|paid\ roundnet\ voucher\ benefit\ perk|paid\ roundnet\ voucher\ benefits\ perk|includes\ roundnet\ voucher\ benefit\ program|includes\ roundnet\ voucher\ benefits\ program|includes\ roundnet\ voucher\ benefit\ plan|includes\ roundnet\ voucher\ benefits\ plan|includes\ roundnet\ voucher\ benefit\ package|includes\ roundnet\ voucher\ benefits\ package|includes\ roundnet\ voucher\ benefit\ scheme|includes\ roundnet\ voucher\ benefits\ scheme|includes\ roundnet\ voucher\ benefit\ perk|includes\ roundnet\ voucher\ benefits\ perk|with\ roundnet\ voucher\ benefit\ program|with\ roundnet\ voucher\ benefits\ program|with\ roundnet\ voucher\ benefit\ plan|with\ roundnet\ voucher\ benefits\ plan|with\ roundnet\ voucher\ benefit\ package|with\ roundnet\ voucher\ benefits\ package|with\ roundnet\ voucher\ benefit\ scheme|with\ roundnet\ voucher\ benefits\ scheme|with\ roundnet\ voucher\ benefit\ perk|with\ roundnet\ voucher\ benefits\ perk|roundnet\ voucher\ benefit\ for\ fiances|roundnet\ voucher\ benefits\ for\ fiances|roundnet\ voucher\ benefit\ for\ fiancees|roundnet\ voucher\ benefits\ for\ fiancees|roundnet\ voucher\ benefit\ for\ roommates|roundnet\ voucher\ benefits\ for\ roommates|roundnet\ voucher\ benefit\ for\ housemates|roundnet\ voucher\ benefits\ for\ housemates|roundnet\ voucher\ benefit\ for\ neighbors|roundnet\ voucher\ benefits\ for\ neighbors|roundnet\ voucher\ benefit\ for\ neighbours|roundnet\ voucher\ benefits\ for\ neighbours|roundnet\ voucher\ benefit\ for\ guests|roundnet\ voucher\ benefits\ for\ guests|roundnet\ voucher\ benefit\ for\ visitors|roundnet\ voucher\ benefits\ for\ visitors|roundnet\ voucher\ benefit\ lounge|roundnet\ voucher\ benefits\ lounge|roundnet\ voucher\ benefit\ room|roundnet\ voucher\ benefits\ room|roundnet\ voucher\ benefit\ space|roundnet\ voucher\ benefits\ space|roundnet\ voucher\ benefit\ area|roundnet\ voucher\ benefits\ area|roundnet\ voucher\ benefit\ zone|roundnet\ voucher\ benefits\ zone|roundnet\ voucher\ benefit\ corner|roundnet\ voucher\ benefits\ corner|roundnet\ voucher\ benefit\ hub|roundnet\ voucher\ benefits\ hub|roundnet\ voucher\ benefit\ club|roundnet\ voucher\ benefits\ club|roundnet\ voucher\ benefit\ \$4000|roundnet\ voucher\ benefits\ \$4000|roundnet\ voucher\ benefit\ worth\ \$4000|roundnet\ voucher\ benefits\ worth\ \$4000|roundnet\ voucher\ benefit\ up\ to\ \$4000|roundnet\ voucher\ benefits\ up\ to\ \$4000|roundnet\ voucher\ benefit\ \$725|roundnet\ voucher\ benefits\ \$725|roundnet\ voucher\ benefit\ \$775|roundnet\ voucher\ benefits\ \$775|roundnet\ voucher\ benefit\ every\ fortnight|roundnet\ voucher\ benefits\ every\ fortnight|roundnet\ voucher\ benefit\ fortnightly|roundnet\ voucher\ benefits\ fortnightly|roundnet\ voucher\ benefit\ biweekly|roundnet\ voucher\ benefits\ biweekly|roundnet\ voucher\ benefit\ every\ two\ weeks|roundnet\ voucher\ benefits\ every\ two\ weeks|roundnet\ voucher\ benefit\ every\ two\ months|roundnet\ voucher\ benefits\ every\ two\ months|roundnet\ voucher\ benefit\~|roundnet\ voucher\ benefits\~|roundnet\ voucher\ benefit\*|roundnet\ voucher\ benefits\*|roundnet\ voucher\ benefit\ for\ landlords|roundnet\ voucher\ benefits\ for\ landlords|roundnet\ voucher\ benefit\ for\ landladies|roundnet\ voucher\ benefits\ for\ landladies|roundnet\ voucher\ benefit\ for\ tenants|roundnet\ voucher\ benefits\ for\ tenants|roundnet\ voucher\ benefit\ for\ renters|roundnet\ voucher\ benefits\ for\ renters|roundnet\ voucher\ benefit\ for\ homeowners|roundnet\ voucher\ benefits\ for\ homeowners|roundnet\ voucher\ benefit\ for\ residents|roundnet\ voucher\ benefits\ for\ residents|roundnet\ voucher\ benefit\ for\ occupants|roundnet\ voucher\ benefits\ for\ occupants|roundnet\ voucher\ benefit\ for\ dwellers|roundnet\ voucher\ benefits\ for\ dwellers|roundnet\ voucher\ benefit\ for\ lodgers|roundnet\ voucher\ benefits\ for\ lodgers|roundnet\ voucher\ benefit\ for\ boarders|roundnet\ voucher\ benefits\ for\ boarders|roundnet\ voucher\ benefit\ arena|roundnet\ voucher\ benefits\ arena|roundnet\ voucher\ benefit\ stadium|roundnet\ voucher\ benefits\ stadium|roundnet\ voucher\ benefit\ venue|roundnet\ voucher\ benefits\ venue|roundnet\ voucher\ benefit\ campus|roundnet\ voucher\ benefits\ campus|roundnet\ voucher\ benefit\ facility|roundnet\ voucher\ benefits\ facility|roundnet\ voucher\ benefit\ complex|roundnet\ voucher\ benefits\ complex|roundnet\ voucher\ benefit\ pavilion|roundnet\ voucher\ benefits\ pavilion|roundnet\ voucher\ benefit\ terrace|roundnet\ voucher\ benefits\ terrace|roundnet\ voucher\ benefit\ balcony|roundnet\ voucher\ benefits\ balcony|roundnet\ voucher\ benefit\ deck|roundnet\ voucher\ benefits\ deck|roundnet\ voucher\ benefit\ patio|roundnet\ voucher\ benefits\ patio|roundnet\ voucher\ benefit\ \$4500|roundnet\ voucher\ benefits\ \$4500|roundnet\ voucher\ benefit\ worth\ \$4500|roundnet\ voucher\ benefits\ worth\ \$4500|roundnet\ voucher\ benefit\ up\ to\ \$4500|roundnet\ voucher\ benefits\ up\ to\ \$4500|roundnet\ voucher\ benefit\ \$825|roundnet\ voucher\ benefits\ \$825|roundnet\ voucher\ benefit\ \$875|roundnet\ voucher\ benefits\ \$875|roundnet\ voucher\ benefit\ each\ quarter|roundnet\ voucher\ benefits\ each\ quarter|roundnet\ voucher\ benefit\ per\ quarter|roundnet\ voucher\ benefits\ per\ quarter|roundnet\ voucher\ benefit\ every\ semester|roundnet\ voucher\ benefits\ every\ semester|roundnet\ voucher\ benefit\ each\ semester|roundnet\ voucher\ benefits\ each\ semester|roundnet\ voucher\ benefit\ per\ semester|roundnet\ voucher\ benefits\ per\ semester|roundnet\ voucher\ benefit\ every\ trimester|roundnet\ voucher\ benefits\ every\ trimester|roundnet\ voucher\ benefit\^|roundnet\ voucher\ benefits\^|roundnet\ voucher\ benefit\#|roundnet\ voucher\ benefits\#|roundnet\ voucher\ benefit@|roundnet\ voucher\ benefits@|•roundnet\ voucher\ benefit|•roundnet\ voucher\ benefits|\*\ roundnet\ voucher\ benefit|\*\ roundnet\ voucher\ benefits|>\ roundnet\ voucher\ benefit|>\ roundnet\ voucher\ benefits|—\ roundnet\ voucher\ benefit|—\ roundnet\ voucher\ benefits|–\ roundnet\ voucher\ benefit|–\ roundnet\ voucher\ benefits|enjoy\ roundnet\ voucher\ benefit|enjoy\ roundnet\ voucher\ benefits|enjoy\ roundnet\ voucher\ benefit\ program|enjoy\ roundnet\ voucher\ benefits\ program|get\ roundnet\ voucher\ benefit|get\ roundnet\ voucher\ benefits|get\ roundnet\ voucher\ benefit\ program|get\ roundnet\ voucher\ benefits\ program|receive\ roundnet\ voucher\ benefit|receive\ roundnet\ voucher\ benefits|receive\ roundnet\ voucher\ benefit\ program|receive\ roundnet\ voucher\ benefits\ program|offering\ roundnet\ voucher\ benefit|offering\ roundnet\ voucher\ benefits|offering\ roundnet\ voucher\ benefit\ program|offering\ roundnet\ voucher\ benefits\ program|providing\ roundnet\ voucher\ benefit|providing\ roundnet\ voucher\ benefits|providing\ roundnet\ voucher\ benefit\ program|providing\ roundnet\ voucher\ benefits\ program|featuring\ roundnet\ voucher\ benefit|featuring\ roundnet\ voucher\ benefits|featuring\ roundnet\ voucher\ benefit\ program|featuring\ roundnet\ voucher\ benefits\ program|roundnet\ voucher\ benefit\ \&\ rewards|roundnet\ voucher\ benefits\ \&\ rewards|roundnet\ voucher\ benefit\ \+\ rewards|roundnet\ voucher\ benefits\ \+\ rewards|roundnet\ voucher\ benefit\ \&\ savings|roundnet\ voucher\ benefits\ \&\ savings|roundnet\ voucher\ benefit\ \+\ savings|roundnet\ voucher\ benefits\ \+\ savings|roundnet\ voucher\ benefit\ \&\ discounts|roundnet\ voucher\ benefits\ \&\ discounts|roundnet\ voucher\ benefit\ \+\ discounts|roundnet\ voucher\ benefits\ \+\ discounts|‹roundnet\ voucher\ benefit›|‹roundnet\ voucher\ benefits›|„roundnet\ voucher\ benefit“|„roundnet\ voucher\ benefits“|〈roundnet\ voucher\ benefit〉|〈roundnet\ voucher\ benefits〉|​roundnet\ voucher\ benefit|​roundnet\ voucher\ benefits|roundnet\ voucher\ benefit​|roundnet\ voucher\ benefits​|⁠roundnet\ voucher\ benefit|⁠roundnet\ voucher\ benefits|roundnet\ voucher\ benefit⁠|roundnet\ voucher\ benefits⁠|﻿roundnet\ voucher\ benefit|﻿roundnet\ voucher\ benefits|roundnet\ voucher\ benefit﻿|roundnet\ voucher\ benefits﻿|great\ roundnet\ voucher\ benefit|great\ roundnet\ voucher\ benefits|great\ roundnet\ voucher\ benefit\ program|discounted\ roundnet\ voucher\ benefit|discounted\ roundnet\ voucher\ benefits|discounted\ roundnet\ voucher\ benefit\ program|employer\-paid\ roundnet\ voucher\ benefit|employer\-paid\ roundnet\ voucher\ benefits|employer\-paid\ roundnet\ voucher\ benefit\ program|company\-paid\ roundnet\ voucher\ benefit|company\-paid\ roundnet\ voucher\ benefits|company\-paid\ roundnet\ voucher\ benefit\ program|exclusive\ roundnet\ voucher\ benefit|exclusive\ roundnet\ voucher\ benefits|exclusive\ roundnet\ voucher\ benefit\ program|premium\ roundnet\ voucher\ benefit|premium\ roundnet\ voucher\ benefits|premium\ roundnet\ voucher\ benefit\ program|roundnet\ voucher\ benefit\ after\ probation|roundnet\ voucher\ benefits\ after\ probation|roundnet\ voucher\ benefit\ for\ part\-time\ employees|roundnet\ voucher\ benefits\ for\ part\-time\ employees|roundnet\ voucher\ benefit\ for\ full\-time\ employees|roundnet\ voucher\ benefits\ for\ full\-time\ employees|roundnet\ voucher\ benefit\?\?|roundnet\ voucher\ benefits\?\?|roundnet\ voucher\ benefits!\?|roundnet\ voucher\ benefit\ for\ customers|roundnet\ voucher\ benefits\ for\ customers|roundnet\ voucher\ benefit\ for\ clients|roundnet\ voucher\ benefits\ for\ clients|roundnet\ voucher\ benefits\ for\ members|roundnet\ voucher\ benefit\ for\ subscribers|roundnet\ voucher\ benefits\ for\ subscribers|roundnet\ voucher\ benefit\ for\ patrons|roundnet\ voucher\ benefits\ for\ patrons|roundnet\ voucher\ benefit\ for\ shoppers|roundnet\ voucher\ benefits\ for\ shoppers|roundnet\ voucher\ benefit\ for\ buyers|roundnet\ voucher\ benefits\ for\ buyers|roundnet\ voucher\ benefit\ for\ users|roundnet\ voucher\ benefits\ for\ users|roundnet\ voucher\ benefit\ studio|roundnet\ voucher\ benefits\ studio|roundnet\ voucher\ benefit\ gymnasium|roundnet\ voucher\ benefits\ gymnasium|roundnet\ voucher\ benefit\ courtyard|roundnet\ voucher\ benefits\ courtyard|roundnet\ voucher\ benefit\ garden|roundnet\ voucher\ benefits\ garden|roundnet\ voucher\ benefit\ rooftop|roundnet\ voucher\ benefits\ rooftop|roundnet\ voucher\ benefit\ clubhouse|roundnet\ voucher\ benefits\ clubhouse|roundnet\ voucher\ benefit\ lodge|roundnet\ voucher\ benefits\ lodge|roundnet\ voucher\ benefit\ resort|roundnet\ voucher\ benefits\ resort|roundnet\ voucher\ benefit\ \$5000|roundnet\ voucher\ benefits\ \$5000|roundnet\ voucher\ benefit\ worth\ \$5000|roundnet\ voucher\ benefits\ worth\ \$5000|roundnet\ voucher\ benefit\ up\ to\ \$5000|roundnet\ voucher\ benefits\ up\ to\ \$5000|roundnet\ voucher\ benefit\ \$925|roundnet\ voucher\ benefits\ \$925|roundnet\ voucher\ benefit\ \$975|roundnet\ voucher\ benefits\ \$975|roundnet\ voucher\ benefit\ per\ annum|roundnet\ voucher\ benefits\ per\ annum|roundnet\ voucher\ benefit\ each\ trimester|roundnet\ voucher\ benefits\ each\ trimester|roundnet\ voucher\ benefit\ per\ trimester|roundnet\ voucher\ benefits\ per\ trimester|roundnet\ voucher\ benefit\ every\ academic\ year|roundnet\ voucher\ benefits\ every\ academic\ year|roundnet\ voucher\ benefit\ each\ academic\ year|roundnet\ voucher\ benefits\ each\ academic\ year|claim\ roundnet\ voucher\ benefit|claim\ roundnet\ voucher\ benefits|redeem\ roundnet\ voucher\ benefit|redeem\ roundnet\ voucher\ benefits|unlock\ roundnet\ voucher\ benefit|unlock\ roundnet\ voucher\ benefits|access\ roundnet\ voucher\ benefit|access\ roundnet\ voucher\ benefits|explore\ roundnet\ voucher\ benefit|explore\ roundnet\ voucher\ benefits|discover\ roundnet\ voucher\ benefit|discover\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ \&\ bonuses|roundnet\ voucher\ benefits\ \&\ bonuses|roundnet\ voucher\ benefit\ \+\ bonuses|roundnet\ voucher\ benefits\ \+\ bonuses|roundnet\ voucher\ benefit\ \&\ offers|roundnet\ voucher\ benefits\ \&\ offers|roundnet\ voucher\ benefit\ \+\ offers|roundnet\ voucher\ benefits\ \+\ offers|roundnet\ voucher\ benefit\ \&\ deals|roundnet\ voucher\ benefits\ \&\ deals|roundnet\ voucher\ benefit\ \+\ deals|roundnet\ voucher\ benefits\ \+\ deals|《roundnet\ voucher\ benefit》|《roundnet\ voucher\ benefits》|「roundnet\ voucher\ benefit」|「roundnet\ voucher\ benefits」|【roundnet\ voucher\ benefit】|【roundnet\ voucher\ benefits】|roundnet\ voucher\ benefit%|roundnet\ voucher\ benefits%|amazing\ roundnet\ voucher\ benefit|amazing\ roundnet\ voucher\ benefits|amazing\ roundnet\ voucher\ benefit\ program|wonderful\ roundnet\ voucher\ benefit|wonderful\ roundnet\ voucher\ benefits|wonderful\ roundnet\ voucher\ benefit\ program|outstanding\ roundnet\ voucher\ benefit|outstanding\ roundnet\ voucher\ benefits|outstanding\ roundnet\ voucher\ benefit\ program|exceptional\ roundnet\ voucher\ benefit|exceptional\ roundnet\ voucher\ benefits|exceptional\ roundnet\ voucher\ benefit\ program|special\ roundnet\ voucher\ benefit|special\ roundnet\ voucher\ benefits|special\ roundnet\ voucher\ benefit\ program|unique\ roundnet\ voucher\ benefit|unique\ roundnet\ voucher\ benefits|unique\ roundnet\ voucher\ benefit\ program|\$200\ roundnet\ voucher\ benefit|\$200\ roundnet\ voucher\ benefits|\$500\ roundnet\ voucher\ benefit|\$500\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ up\ to\ \$500|roundnet\ voucher\ benefits\ up\ to\ \$500|roundnet\ voucher\ benefit\ on\ fridays|roundnet\ voucher\ benefits\ on\ fridays|roundnet\ voucher\ benefit\ on\ weekends|roundnet\ voucher\ benefits\ on\ weekends|roundnet\ voucher\ benefit\ every\ friday|roundnet\ voucher\ benefit\ each\ friday|roundnet\ voucher\ benefit\ for\ athletes|roundnet\ voucher\ benefits\ for\ athletes|roundnet\ voucher\ benefit\ for\ players|roundnet\ voucher\ benefits\ for\ players|roundnet\ voucher\ benefit\ for\ coaches|roundnet\ voucher\ benefits\ for\ coaches|roundnet\ voucher\ benefit\ for\ referees|roundnet\ voucher\ benefits\ for\ referees|roundnet\ voucher\ benefit\ for\ spectators|roundnet\ voucher\ benefits\ for\ spectators|roundnet\ voucher\ benefit\ for\ fans|roundnet\ voucher\ benefits\ for\ fans|roundnet\ voucher\ benefit\ for\ supporters|roundnet\ voucher\ benefits\ for\ supporters|roundnet\ voucher\ benefit\ field|roundnet\ voucher\ benefits\ field|roundnet\ voucher\ benefit\ court|roundnet\ voucher\ benefits\ court|roundnet\ voucher\ benefit\ pitch|roundnet\ voucher\ benefits\ pitch|roundnet\ voucher\ benefit\ rink|roundnet\ voucher\ benefits\ rink|roundnet\ voucher\ benefit\ pool|roundnet\ voucher\ benefits\ pool|roundnet\ voucher\ benefit\ track|roundnet\ voucher\ benefits\ track|roundnet\ voucher\ benefit\ trail|roundnet\ voucher\ benefits\ trail|roundnet\ voucher\ benefit\ beach|roundnet\ voucher\ benefits\ beach|roundnet\ voucher\ benefit\ \$5500|roundnet\ voucher\ benefits\ \$5500|roundnet\ voucher\ benefit\ worth\ \$5500|roundnet\ voucher\ benefits\ worth\ \$5500|roundnet\ voucher\ benefit\ up\ to\ \$5500|roundnet\ voucher\ benefits\ up\ to\ \$5500|roundnet\ voucher\ benefit\ \$1025|roundnet\ voucher\ benefits\ \$1025|roundnet\ voucher\ benefit\ \$1075|roundnet\ voucher\ benefits\ \$1075|roundnet\ voucher\ benefit\ each\ season|roundnet\ voucher\ benefits\ each\ season|roundnet\ voucher\ benefit\ per\ season|roundnet\ voucher\ benefits\ per\ season|roundnet\ voucher\ benefit\ every\ term|roundnet\ voucher\ benefits\ every\ term|roundnet\ voucher\ benefit\ each\ term|roundnet\ voucher\ benefits\ each\ term|roundnet\ voucher\ benefit\ per\ term|roundnet\ voucher\ benefits\ per\ term|join\ roundnet\ voucher\ benefit|join\ roundnet\ voucher\ benefits|try\ roundnet\ voucher\ benefit|try\ roundnet\ voucher\ benefits|book\ roundnet\ voucher\ benefit|book\ roundnet\ voucher\ benefits|reserve\ roundnet\ voucher\ benefit|reserve\ roundnet\ voucher\ benefits|schedule\ roundnet\ voucher\ benefit|schedule\ roundnet\ voucher\ benefits|attend\ roundnet\ voucher\ benefit|attend\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ \&\ prizes|roundnet\ voucher\ benefits\ \&\ prizes|roundnet\ voucher\ benefit\ \+\ prizes|roundnet\ voucher\ benefits\ \+\ prizes|roundnet\ voucher\ benefit\ \&\ gifts|roundnet\ voucher\ benefits\ \&\ gifts|roundnet\ voucher\ benefit\ \+\ gifts|roundnet\ voucher\ benefits\ \+\ gifts|roundnet\ voucher\ benefit\ \&\ treats|roundnet\ voucher\ benefits\ \&\ treats|roundnet\ voucher\ benefit\ \+\ treats|roundnet\ voucher\ benefits\ \+\ treats|〔roundnet\ voucher\ benefit〕|〔roundnet\ voucher\ benefits〕|『roundnet\ voucher\ benefit』|『roundnet\ voucher\ benefits』|roundnet\ voucher\ benefit_|roundnet\ voucher\ benefits_|roundnet\ voucher\ benefit>|roundnet\ voucher\ benefits>|our\ weekly\ roundnet\ voucher\ benefit|our\ weekly\ roundnet\ voucher\ benefits|our\ monthly\ roundnet\ voucher\ benefit|our\ monthly\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefits\ of\ \$75|weekly\ roundnet\ voucher\ benefits\ package|roundnet\ voucher\ benefit\ for\ casual\ staff|roundnet\ voucher\ benefits\ for\ casual\ staff|roundnet\ voucher\ benefit\ for\ agency\ staff|roundnet\ voucher\ benefits\ for\ agency\ staff|roundnet\ voucher\ benefit\ for\ associates|roundnet\ voucher\ benefits\ for\ associates|roundnet\ voucher\ benefit\ for\ consultants|roundnet\ voucher\ benefits\ for\ consultants|roundnet\ voucher\ benefit\ for\ bar\ staff|roundnet\ voucher\ benefits\ for\ bar\ staff|roundnet\ voucher\ benefit\ for\ leadership|roundnet\ voucher\ benefits\ for\ leadership|roundnet\ voucher\ benefit\ for\ supervisors|roundnet\ voucher\ benefits\ for\ supervisors|roundnet\ voucher\ benefit\ of\ 200\ dollars|roundnet\ voucher\ benefits\ of\ 200\ dollars|roundnet\ voucher\ benefit\ for\ employees\ only|roundnet\ voucher\ benefits\ for\ employees\ only|roundnet\ voucher\ benefit\ up\ to\ \$50|roundnet\ voucher\ benefits\ up\ to\ \$50|roundnet\ voucher\ benefit\ \$50|roundnet\ voucher\ benefits\ \$50|roundnet\ voucher\ benefit\ \-\ free|roundnet\ voucher\ benefits\ \-\ free|roundnet\ voucher\ benefit\ starting\ now|roundnet\ voucher\ benefits\ starting\ now|unlimited\ roundnet\ voucher\ benefit|unlimited\ roundnet\ voucher\ benefits|unlimited\ roundnet\ voucher\ benefit\ program|full\ roundnet\ voucher\ benefit|full\ roundnet\ voucher\ benefits|full\ roundnet\ voucher\ benefit\ program|comprehensive\ roundnet\ voucher\ benefit|comprehensive\ roundnet\ voucher\ benefits|comprehensive\ roundnet\ voucher\ benefit\ program|onsite\ roundnet\ voucher\ benefit|onsite\ roundnet\ voucher\ benefits|onsite\ roundnet\ voucher\ benefit\ program|on\-site\ roundnet\ voucher\ benefit|on\-site\ roundnet\ voucher\ benefits|on\-site\ roundnet\ voucher\ benefit\ program|roundnet\ voucher\ benefit\ programme|roundnet\ voucher\ benefits\ programme|roundnet\ voucher\ benefit\ programmes|roundnet\ voucher\ benefit\ \(annual\)|roundnet\ voucher\ benefits\ \(annual\)|roundnet\ voucher\ benefit\ covered|roundnet\ voucher\ benefits\ covered|roundnet\ voucher\ benefit\ upon\ joining|roundnet\ voucher\ benefits\ upon\ joining|roundnet\ voucher\ benefit\ on\ joining|roundnet\ voucher\ benefit\ when\ you\ join|roundnet\ voucher\ benefit\ program:|roundnet\ voucher\ benefit\ program\?|roundnet\ voucher\ benefits\ program:|\*\*roundnet\ voucher\ benefit\ program\*\*|\*roundnet\ voucher\ benefit\ program\*|roundnet\ voucher\ benefit\ deals|roundnet\ voucher\ benefit\ offers|roundnet\ voucher\ benefits\ deals|roundnet\ voucher\ benefits\ offers|roundnet\ voucher\ benefit\ included\?|roundnet\ voucher\ benefits\ included\?|roundnet\ voucher\ benefit\ guaranteed|roundnet\ voucher\ benefits\ guaranteed|roundnet\ voucher\ benefit\ on\ us|roundnet\ voucher\ benefits\ on\ us|roundnet\ voucher\ benefit\ too|roundnet\ voucher\ benefits\ too|roundnet\ voucher\ benefit\ in\ pay|roundnet\ voucher\ benefits\ in\ pay|roundnet\ voucher\ benefit\ \(level\ 2\)|roundnet\ voucher\ benefits\ \(level\ 2\)|roundnet\ voucher\ benefit\ level\ 2|roundnet\ voucher\ benefits\ level\ 2|roundnet\ voucher\ benefit\ \(level\ 3\)|roundnet\ voucher\ benefit\ level\ 3|roundnet\ voucher\ benefit\ \(optional\)|roundnet\ voucher\ benefits\ \(optional\)|roundnet\ voucher\ benefit\ \(voluntary\)|roundnet\ voucher\ benefits\ \(voluntary\)|roundnet\ voucher\ benefit\ \(elective\)|roundnet\ voucher\ benefits\ \(elective\)|roundnet\ voucher\ benefit\ \(extra\)|roundnet\ voucher\ benefits\ \(extra\)|roundnet\ voucher\ benefit\ \(bonus\)|roundnet\ voucher\ benefits\ \(bonus\)|roundnet\ voucher\ benefit\ \(additional\)|roundnet\ voucher\ benefits\ \(additional\)|roundnet\ voucher\ benefit\ \(available\)|roundnet\ voucher\ benefits\ \(available\)|roundnet\ voucher\ benefit\ \(offered\)|roundnet\ voucher\ benefits\ \(offered\)|roundnet\ voucher\ benefit\ \(provided\)|roundnet\ voucher\ benefits\ \(provided\)|roundnet\ voucher\ benefit\ \(complimentary\)|roundnet\ voucher\ benefits\ \(complimentary\)|roundnet\ voucher\ benefit\ \(free\ of\ charge\)|roundnet\ voucher\ benefits\ \(free\ of\ charge\)|roundnet\ voucher\ benefit\ \(at\ no\ cost\)|roundnet\ voucher\ benefits\ \(at\ no\ cost\)|roundnet\ voucher\ benefit\ \(where\ applicable\)|roundnet\ voucher\ benefits\ \(where\ applicable\)|roundnet\ voucher\ benefit\ \(subject\ to\ availability\)|roundnet\ voucher\ benefits\ \(subject\ to\ availability\)|roundnet\ voucher\ benefit\ \(terms\ apply\)|roundnet\ voucher\ benefits\ \(terms\ apply\)|roundnet\ voucher\ benefit\ optional|roundnet\ voucher\ benefits\ optional|optional\ roundnet\ voucher\ benefit|optional\ roundnet\ voucher\ benefits|roundnet\ voucher\ optional\ benefit|roundnet\ voucher\ optional\ benefits|roundnet\ voucher\ benefit\ as\ an\ extra|roundnet\ voucher\ benefits\ as\ an\ extra|roundnet\ voucher\ benefit\ as\ a\ bonus|roundnet\ voucher\ benefits\ as\ a\ bonus|roundnet\ voucher\ benefit\ where\ applicable|roundnet\ voucher\ benefits\ where\ applicable|roundnet\ voucher\ benefit\ subject\ to\ availability|roundnet\ voucher\ benefits\ subject\ to\ availability|roundnet\ voucher\ benefit\ terms\ apply|roundnet\ voucher\ benefits\ terms\ apply|roundnet\ voucher\ benefit\ at\ no\ extra\ cost|roundnet\ voucher\ benefits\ at\ no\ extra\ cost|roundnet\ voucher\ benefit\ free\ of\ charge|roundnet\ voucher\ benefits\ free\ of\ charge|roundnet\ voucher\ benefit\ at\ no\ charge|roundnet\ voucher\ benefits\ at\ no\ charge|roundnet\ voucher\ benefit\ as\ part\ of\ compensation|roundnet\ voucher\ benefits\ as\ part\ of\ compensation|roundnet\ voucher\ benefit\ available\ now|roundnet\ voucher\ benefits\ available\ now|roundnet\ voucher\ benefit\ to\ employees|roundnet\ voucher\ benefits\ to\ employees|roundnet\ voucher\ benefit\ offering|roundnet\ voucher\ benefits\ offering|roundnet\ voucher\ benefit\ as\ well|roundnet\ voucher\ benefits\ as\ well|roundnet\ voucher\ benefit\ daily|roundnet\ voucher\ benefits\ daily|roundnet\ voucher\ benefit\ at\ work|roundnet\ voucher\ benefits\ at\ work|roundnet\ voucher\ benefit\ on\ site|roundnet\ voucher\ benefits\ on\ site|roundnet\ voucher\ benefit\ program\ at\ work|roundnet\ voucher\ benefit\ program\ on\ site|roundnet\ voucher\ benefit—included|roundnet\ voucher\ benefits—included|roundnet\ voucher\ benefit\ \&\ program|roundnet\ voucher\ benefits\ \&\ program|roundnet\ voucher\ benefit\ \(no\ cost\)|roundnet\ voucher\ benefits\ \(no\ cost\)|roundnet\ voucher\ benefit\ for\ the\ season|roundnet\ voucher\ benefits\ for\ the\ season|roundnet\ voucher\ benefit\ annual|roundnet\ voucher\ benefits\ annual|eligible\ for\ roundnet\ voucher\ benefit|eligible\ for\ roundnet\ voucher\ benefits|roundnet\ voucher\ benefit\ eligible|roundnet\ voucher\ benefits\ eligible|free\ roundnet\ voucher\ benefit\ \(optional\)|free\ roundnet\ voucher\ benefits\ \(optional\)|roundnet\ voucher\ benefit\ \(perk\)|roundnet\ voucher\ benefits\ \(perk\)|roundnet\ voucher\ benefit\ \(yearly\)|roundnet\ voucher\ benefits\ \(yearly\)|roundnet\ voucher\ benefit\ \(seasonal\)|roundnet\ voucher\ benefits\ \(seasonal\)|roundnet\ voucher\ benefit\ \(unlimited\)|roundnet\ voucher\ benefits\ \(unlimited\)|roundnet\ voucher\ benefit\ \(for\ all\)|roundnet\ voucher\ benefits\ \(for\ all\)|roundnet\ voucher\ benefit\ \(season\)|roundnet\ voucher\ benefits\ \(season\)|roundnet\ voucher\ benefit\ for\ cousin|roundnet\ voucher\ benefits\ for\ cousin|roundnet\ voucher\ benefit\ for\ son|roundnet\ voucher\ benefits\ for\ son|roundnet\ voucher\ benefit\ for\ daughter|roundnet\ voucher\ benefits\ for\ daughter|roundnet\ voucher\ benefit\ for\ brother|roundnet\ voucher\ benefits\ for\ brother|roundnet\ voucher\ benefit\ for\ sister|roundnet\ voucher\ benefits\ for\ sister|roundnet\ voucher\ benefit\ for\ husband|roundnet\ voucher\ benefits\ for\ husband|roundnet\ voucher\ benefit\ for\ wife|roundnet\ voucher\ benefits\ for\ wife|roundnet\ voucher\ benefit\ for\ niece|roundnet\ voucher\ benefits\ for\ niece|roundnet\ voucher\ benefit\ for\ nephew|roundnet\ voucher\ benefits\ for\ nephew|roundnet\ voucher\ benefit\ for\ uncle|roundnet\ voucher\ benefits\ for\ uncle|roundnet\ voucher\ benefit\ for\ aunt|roundnet\ voucher\ benefits\ for\ aunt|roundnet\ voucher\ benefit\ for\ grandchild|roundnet\ voucher\ benefits\ for\ grandchild|roundnet\ voucher\ benefit\ for\ sibling|roundnet\ voucher\ benefits\ for\ sibling|roundnet\ voucher\ benefit\ for\ parent|roundnet\ voucher\ benefits\ for\ parent|roundnet\ voucher\ benefit\ for\ mother|roundnet\ voucher\ benefits\ for\ mother|roundnet\ voucher\ benefit\ for\ father|roundnet\ voucher\ benefits\ for\ father|roundnet\ voucher\ benefit\ for\ child|roundnet\ voucher\ benefits\ for\ child|roundnet\ voucher\ benefit\ for\ spouse|roundnet\ voucher\ benefits\ for\ spouse|roundnet\ voucher\ benefit\ for\ partner|roundnet\ voucher\ benefits\ for\ partner|roundnet\ voucher\ benefit\ for\ dependent|roundnet\ voucher\ benefits\ for\ dependent|roundnet\ voucher\ benefit\ for\ retiree|roundnet\ voucher\ benefits\ for\ retiree|roundnet\ voucher\ benefit\ for\ veteran|roundnet\ voucher\ benefits\ for\ veteran|roundnet\ voucher\ benefit\ for\ senior|roundnet\ voucher\ benefits\ for\ senior|roundnet\ voucher\ benefit\ for\ grandparent|roundnet\ voucher\ benefits\ for\ grandparent|roundnet\ voucher\ benefit\ for\ toddler|roundnet\ voucher\ benefits\ for\ toddler|roundnet\ voucher\ benefit\ for\ infant|roundnet\ voucher\ benefits\ for\ infant|roundnet\ voucher\ benefit\ for\ baby|roundnet\ voucher\ benefits\ for\ baby|roundnet\ voucher\ benefit\ for\ teen|roundnet\ voucher\ benefits\ for\ teen|roundnet\ voucher\ benefit\ for\ teenager|roundnet\ voucher\ benefits\ for\ teenager|roundnet\ voucher\ benefit\ for\ adult|roundnet\ voucher\ benefits\ for\ adult|roundnet\ voucher\ benefit\ for\ woman|roundnet\ voucher\ benefits\ for\ woman|roundnet\ voucher\ benefit\ for\ man|roundnet\ voucher\ benefits\ for\ man|roundnet\ voucher\ benefit\ for\ girl|roundnet\ voucher\ benefits\ for\ girl|roundnet\ voucher\ benefit\ for\ boy|roundnet\ voucher\ benefits\ for\ boy)[.!)]?$/.test(x));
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
