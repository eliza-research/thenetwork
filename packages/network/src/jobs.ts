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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:salibandy\ pass\ benefit|salibandy\ pass\ benefit\ program|salibandy\ pass\ provided\ benefit|salibandy\ pass\ allowance\ benefit|salibandy\ pass\ stipend\ benefit|salibandy\ pass\ coverage\ benefit|salibandy\ pass\ perk\ benefit\ program|salibandy\ pass\ access\ benefit\ program|salibandy\ pass\ benefit\ provided|employee\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\ program\ provided|salibandy\ pass\ benefits|salibandy\ pass\ benefit\ included|salibandy\ pass\ benefit\ package|includes\ salibandy\ pass\ benefit|free\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\-program|salibandy\-pass\ benefit\-program|salibandy\ pass\ benefit\ plan|salibandy\ pass\ benefit\ offered|salibandy\ pass\ benefits\ program|salibandy\ pass\-benefit|salibandy\-pass\ benefit|salibandy\-pass\-benefit|salibandy\ pass\-benefit\ program|salibandy\ pass\ benefits\ package|employee\ salibandy\ pass\ benefits|salibandy\ pass\ benefits\ included|salibandy\-pass\ benefits|salibandy\ pass\ benefits\ plan|salibandy\ pass\ benefits\ offered|includes\ salibandy\ pass\ benefits|free\ salibandy\ pass\ benefits|a\ salibandy\ pass\ benefit|the\ salibandy\ pass\ benefit|\(salibandy\ pass\ benefit\)|salibandy\ pass\ benefit\?|salibandy\ pass\ benefit:|salibandy\ pass\ benefits\ program\ provided|salibandy–pass\ benefit|a\ salibandy\ pass\ benefits|the\ salibandy\ pass\ benefits|free\ salibandy\ pass\ benefits\ program|includes\ salibandy\ pass\ benefit\ program|free\ salibandy\ pass\ benefit\ program|salibandy\ pass\ benefit\ available|salibandy\ pass\ benefits\ available|employee\ salibandy\ pass\ benefits\ program|our\ salibandy\ pass\ benefit|with\ salibandy\ pass\ benefit|salibandy\ pass–benefit|salibandy\ pass\ benefit\ for\ employees|salibandy\ pass\ benefits\ for\ employees|salibandy\ pass\ benefit\ for\ all\ employees|salibandy\ pass\ benefit\ for\ staff|salibandy\ pass\ benefits\ for\ staff|salibandy\ pass\ benefit\ for\ all\ staff|salibandy\ pass\ benefits\ for\ all\ staff|salibandy—pass\ benefit|salibandy\ pass—benefit|salibandy—pass\ benefits|salibandy\ pass—benefits|salibandy–pass\ benefits|salibandy\ pass–benefits|salibandy\ pass\-benefits|salibandy\-pass\-benefits|salibandy\ pass\-benefits\ program|salibandy\-pass\ benefits\ program|salibandy\ pass\ benefits\ for\ all\ employees|salibandy\-pass\ benefit\ program|salibandy\-pass\ benefit\ plan|salibandy\-pass\ benefits\ plan|salibandy\ pass\ benefit\ programs|salibandy\ pass\ benefits\ programs|salibandy\ pass\ benefits\-program|salibandy–pass\ benefit\ program|salibandy—pass\ benefit\ program|a\ salibandy\ pass\ benefit\ program|the\ salibandy\ pass\ benefit\ program|a\ salibandy\ pass\ benefits\ program|salibandy–pass–benefit|salibandy–pass–benefits|salibandy—pass—benefit|salibandy\ pass\ benefit\ for\ team|salibandy\ pass\ benefits\ for\ team|salibandy\ pass\ benefit\ for\ the\ team|salibandy\ pass\ benefits\ for\ the\ team|including\ salibandy\ pass\ benefit|including\ salibandy\ pass\ benefits|includes\ a\ salibandy\ pass\ benefit|includes\ the\ salibandy\ pass\ benefit|including\ a\ salibandy\ pass\ benefit|including\ the\ salibandy\ pass\ benefit|your\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\ packages|salibandy\ pass\ benefit\ plans|salibandy\ pass\ benefits\ packages|salibandy\ pass\ benefits\ plans|salibandy\ pass\ benefit\ for\ everyone|salibandy\ pass\ benefits\ for\ everyone|salibandy\ pass\ benefit\ for\ members|salibandy\ pass\ benefit\ for\ workers|salibandy—pass—benefits|salibandy\ pass\ benefit\ for\ team\ members|salibandy\ pass\ benefits\ for\ team\ members|salibandy\ pass\ benefit\ for\ colleagues|salibandy\ pass\ benefits\ for\ colleagues|salibandy\ pass\ benefit\ for\ teammates|salibandy\ pass\ benefits\ for\ teammates|salibandy\ pass\ benefits\ for\ workers|salibandy\ pass\ benefit\ for\ all\ workers|salibandy\ pass\ benefit\ for\ personnel|salibandy\ pass\ benefits\ for\ personnel|salibandy\ pass\ benefits\ for\ all\ workers|salibandy\ pass\ benefit\ for\ all\ teammates|salibandy\ pass\ benefit\ for\ all\ personnel|salibandy\ pass\ benefits\ for\ all\ members|salibandy\ pass\ benefit\ for\ all\ members|salibandy\ pass\ benefit\ program\ for\ employees|salibandy\ pass\ benefits\ program\ for\ employees|salibandy\ pass\ benefit\ plan\ for\ staff|salibandy\ pass\ benefits\ plan\ for\ staff|salibandy\ pass\ benefit\ program\ for\ staff|salibandy\ pass\ benefit\ plan\ for\ employees|salibandy\ pass\ benefits\ program\ for\ staff|salibandy\ pass\ benefits\ plan\ for\ employees|salibandy\ pass\ benefit\ for\ our\ staff|salibandy\ pass\ benefits\ for\ our\ staff|salibandy\ pass\ benefit\ for\ our\ team|salibandy\ pass\ benefits\ for\ our\ team|salibandy\ pass\ benefit\ for\ our\ employees|employee\ salibandy\ pass\ benefit\ program|employee\ salibandy\ pass\ benefit\ plan|employees\ salibandy\ pass\ benefit\ program|staff\ salibandy\ pass\ benefit\ program|monthly\ salibandy\ pass\ benefit|monthly\ salibandy\ pass\ benefits|monthly\ salibandy\ pass\ benefit\ program|monthly\ salibandy\ pass\ benefits\ program|monthly\ salibandy\ pass\ benefit\ plan|monthly\ salibandy\ pass\ benefits\ plan|free\ salibandy\ pass\ benefit\ plan|free\ salibandy\ pass\ benefits\ plan|salibandy\ pass\ benefit\ plan\ provided|salibandy\ pass\ benefits\ plan\ provided|salibandy\ pass\ benefit\ package\ provided|our\ salibandy\ pass\ benefits|salibandy\-pass\ benefit\ for\ staff|salibandy\-pass\ benefits\ for\ staff|salibandy\-pass\ benefit\ for\ employees|salibandy\-pass\ benefit\ for\ team|salibandy\-pass\ benefit\ for\ all\ employees|salibandy\-pass\ benefit\ for\ all\ staff|salibandy\ pass\ benefit\ for\ contractors|salibandy\ pass\ benefits\ for\ contractors|salibandy\ pass\ benefit\ scheme|salibandy\ pass\ benefits\ scheme|a\ salibandy\-pass\-benefit|a\ salibandy\-pass\ benefit|a\ salibandy\ pass\-benefit|the\ salibandy\-pass\-benefit|the\ salibandy\-pass\ benefits|the\ salibandy\ pass\-benefits|the\ salibandy\-pass\-benefits|salibandy\-pass\ benefits\ programs|salibandy\-pass\-benefits\ programs|salibandy\ pass\-benefits\ programs|annual\ salibandy\ pass\ benefit|annual\ salibandy\ pass\ benefits|annual\ salibandy\ pass\ benefit\ program|annual\ salibandy\ pass\ benefit\ plan|salibandy\ pass\ benefit\ for\ interns|salibandy\ pass\ benefits\ for\ interns|salibandy\ pass\ benefit\ program\ for\ interns|generous\ salibandy\ pass\ benefit|generous\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ for\ you|salibandy\ pass\ benefits\ for\ you|with\ a\ salibandy\ pass\ benefit|with\ a\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ program\ for\ team|salibandy\ pass\ benefits\ program\ for\ team|salibandy\ pass\ benefit\ plan\ for\ team|salibandy\ pass\ benefits\ plan\ for\ team|salibandy\ pass\ benefit\ program\ for\ the\ team|salibandy\ pass\ benefit\ plan\ for\ the\ team|salibandy\ pass\ benefit\ program\ for\ our\ team|salibandy\ pass\ benefit\ plan\ for\ our\ team|salibandy\ pass\ benefit\ package\ for\ team|salibandy\ pass\ benefits\ package\ for\ team|salibandy\ pass\ benefit\ programs\ for\ team|salibandy\ pass\ benefit\ plans\ for\ team|salibandy\ pass\ benefit\ for\ new\ hires|salibandy\ pass\ benefits\ for\ new\ hires|salibandy\ pass\ benefit\ program\ for\ new\ hires|quarterly\ salibandy\ pass\ benefit|quarterly\ salibandy\ pass\ benefits|quarterly\ salibandy\ pass\ benefit\ program|quarterly\ salibandy\ pass\ benefit\ plan|salibandy\ passs\ benefit|salibandy\ passs\ benefits|salibandy\ pass\ benefit\ monthly|salibandy\ pass\ benefits\ monthly|wellness\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\.\.\.|salibandy\ pass\ benefit\ program\ for\ all\ employees|salibandy\ pass\ benefit\ plan\ for\ all\ staff|salibandy\ pass\ benefit\ package\ for\ employees|salibandy\ pass\ benefit\ program\ for\ contractors|salibandy\ pass\ benefit\ scheme\ for\ employees|salibandy\ pass\ benefit\ for\ all\ team\ members|salibandy\ pass\ benefit\ available\ for\ employees|salibandy\ pass\ benefit\ included\ for\ staff|salibandy\ pass\ benefit\ stipend|salibandy\ pass\ benefit\ of\ \$100|salibandy\ pass\ benefits\ program\ for\ all\ employees|salibandy\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ salibandy\ pass\ benefit|free\ monthly\ salibandy\ pass\ benefits|monthly\ free\ salibandy\ pass\ benefit|free\ weekly\ salibandy\ pass\ benefit|free\ annual\ salibandy\ pass\ benefit|free\ quarterly\ salibandy\ pass\ benefit|weekly\ salibandy\ pass\ benefit|weekly\ salibandy\ pass\ benefits|daily\ salibandy\ pass\ benefit|daily\ salibandy\ pass\ benefits|generous\ salibandy\ pass\ benefit\ program|generous\ salibandy\ pass\ benefits\ program|generous\ salibandy\ pass\ benefit\ plan|generous\ salibandy\ pass\ benefit\ package|monthly\ salibandy\ pass\ benefit\ package|monthly\ salibandy\ pass\ benefits\ package|annual\ salibandy\ pass\ benefit\ package|quarterly\ salibandy\ pass\ benefit\ package|weekly\ salibandy\ pass\ benefit\ package|monthly\ salibandy\ pass\ stipend\ benefit|salibandy\ pass\ benefit\ entitlement|salibandy\ pass\ benefits\ entitlement|salibandy\ pass\ benefit\ offer|salibandy\ pass\ benefits\ offer|salibandy\ pass\ benefit\ perk|salibandy\ pass\ benefits\ perk|salibandy\ pass\ benefit\ available\ for\ staff|salibandy\ pass\ benefit\ \(included\)|salibandy\ pass\ benefits\ \(included\)|free\ salibandy\ pass\ benefit\ for\ staff|free\ salibandy\ pass\ benefits\ for\ staff|free\ salibandy\ pass\ benefit\ for\ employees|free\ salibandy\ pass\ benefits\ for\ employees|free\ salibandy\ pass\ benefit\ for\ team|free\ salibandy\ pass\ benefit\ for\ all\ staff|free\ salibandy\ pass\ benefit\ for\ our\ staff|free\ salibandy\ pass\ benefit\ for\ our\ team|our\ salibandy\ pass\ benefit\ program|our\ salibandy\ pass\ benefits\ program|our\ salibandy\ pass\ benefit\ plan|our\ salibandy\ pass\ benefits\ plan|our\ salibandy\ pass\ benefit\ package|our\ salibandy\ pass\ benefits\ package|your\ salibandy\ pass\ benefit\ program|your\ salibandy\ pass\ benefit\ plan|salibandy\ pass\ benefit\ for\ remote\ staff|salibandy\ pass\ benefits\ for\ remote\ staff|salibandy\ pass\ benefit\ for\ remote\ employees|salibandy\ pass\ benefits\ for\ remote\ employees|salibandy\ pass\ benefit\ for\ remote\ team|salibandy\ pass\ benefit\ for\ remote\ workers|salibandy\ pass\ benefit\ for\ remote\ team\ members|remote\ salibandy\ pass\ benefit|remote\ salibandy\ pass\ benefits|remote\ salibandy\ pass\ benefit\ program|salibandy\ pass\ benefit\ for\ hybrid\ staff|salibandy\ pass\ benefit\ for\ hybrid\ employees|hybrid\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\ for\ on\-site\ staff|staff\ salibandy\ pass\ benefit|staff\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ schemes|salibandy\ pass\ benefits\ schemes|salibandy\ pass\ benefit\ of\ \$50|salibandy\ pass\ benefits\ of\ \$50|salibandy\ pass\ benefit\ of\ \$25|salibandy\ pass\ benefit\ of\ \$200|monthly\ free\ salibandy\ pass\ benefits|free\ monthly\ salibandy\ pass\ benefit\ program|with\ salibandy\ pass\ benefits|with\ the\ salibandy\ pass\ benefit|with\ the\ salibandy\ pass\ benefits|our\ salibandy\ pass\ benefit\ for\ staff|our\ salibandy\ pass\ benefits\ for\ staff|our\ salibandy\ pass\ benefit\ for\ employees|our\ salibandy\ pass\ benefit\ for\ team|your\ salibandy\ pass\ benefit\ for\ staff|salibandy\ pass\ benefits\ provided|salibandy\ pass\ benefit\ provided\ for\ staff|weekly\ salibandy\ pass\ benefit\ program|weekly\ salibandy\ pass\ benefits\ program|weekly\ salibandy\ pass\ benefit\ plan|daily\ salibandy\ pass\ benefit\ program|salibandy\ pass\ benefit\ for\ part\-timers|salibandy\ pass\ benefits\ for\ part\-timers|salibandy\ pass\ benefit\ for\ part\-time\ staff|salibandy\ pass\ benefit\ for\ full\-time\ staff|complimentary\ salibandy\ pass\ benefit|complimentary\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ for\ vendors|salibandy\ pass\ benefits\ for\ vendors|salibandy\ pass\ benefit\ onsite|salibandy\ pass\ benefits\ onsite|salibandy\ pass\ benefit\ on\-site|salibandy\ pass\ benefit\ for\ seasonal\ staff|salibandy\ pass\ benefits\ for\ seasonal\ staff|salibandy\ pass\ benefit\ for\ temporary\ staff|salibandy\ pass\ benefits\ for\ temporary\ staff|salibandy\ pass\ benefit\ for\ contract\ staff|salibandy\ pass\ benefits\ for\ contract\ staff|salibandy\ pass\ benefits\ for\ on\-site\ staff|salibandy\ pass\ benefits\ for\ on\-site\ employees|salibandy\ pass\ benefits\ for\ hybrid\ staff|salibandy\ pass\ benefits\ for\ hybrid\ employees|salibandy\ pass\ benefit\ for\ hybrid\ team|salibandy\ pass\ benefits\ for\ hybrid\ team|salibandy\ pass\ benefits\ for\ remote\ workers|salibandy\ pass\ benefit\ for\ on\-site\ team|salibandy\ pass\ benefits\ for\ on\-site\ team|salibandy\ pass\ benefit\ for\ on\-site\ workers|salibandy\ pass\ benefits\ for\ on\-site\ workers|salibandy\ pass\ benefit\ included\ for\ everyone|salibandy\ pass\ benefits\ included\ for\ everyone|salibandy\ pass\ benefit\ \(free\)|salibandy\ pass\ benefits\ \(free\)|salibandy\ pass\ benefit\ for\ seasonal\ employees|salibandy\ pass\ benefit\ for\ temporary\ employees|seasonal\ salibandy\ pass\ benefit|temporary\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\ for\ seasonal\ workers|salibandy\ pass\ benefits\ for\ seasonal\ workers|salibandy\ pass\ benefit\ for\ contract\ workers|salibandy\ pass\ benefits\ for\ contract\ workers|salibandy\ pass\ benefit\ for\ hybrid\ workers|salibandy\ pass\ benefits\ for\ hybrid\ workers|salibandy\ pass\ benefit\ options|salibandy\ pass\ benefits\ options|salibandy\ pass\ benefit\ option|salibandy\ pass\ benefit\ for\ volunteers|salibandy\ pass\ benefits\ for\ volunteers|salibandy\ pass\ benefits\?|salibandy\ pass\ benefits:|salibandy\ pass\ benefits\.|salibandy\ pass\ benefits!|salibandy\ pass\ benefits\)|salibandy\ pass\ benefit\ included\ for\ all|employees\ salibandy\ pass\ benefit|employees\ salibandy\ pass\ benefits|a\ salibandy\ pass\ benefit\ for\ employees|a\ salibandy\ pass\ benefit\ for\ staff|the\ salibandy\ pass\ benefit\ for\ employees|the\ salibandy\ pass\ benefit\ for\ staff|salibandy\ pass\ benefit\ for\ the\ whole\ team|salibandy\ pass\ benefits\ for\ the\ whole\ team|salibandy\ pass\ benefit\ for\ everybody|salibandy\ pass\ benefits\ for\ everybody|paid\ salibandy\ pass\ benefit|paid\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ reimbursement|salibandy\ pass\ benefits\ reimbursement|salibandy\ pass\ benefit\ for\ new\ staff|salibandy\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ salibandy\ pass\ benefit|includes\ generous\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\ for\ new\ employees|salibandy\ pass\ benefits\ for\ new\ employees|salibandy\ pass\ benefit\ for\ all|salibandy\ pass\ benefits\ for\ all|salibandy\ pass\ benefit\ for\ the\ staff|salibandy\ pass\ benefits\ for\ the\ staff|salibandy\ pass\ benefit\ for\ the\ employees|salibandy\ pass\ benefits\ for\ the\ employees|salibandy\ pass\ benefit\ for\ people|salibandy\ pass\ benefits\ for\ people|salibandy\ pass\ benefit\ for\ the\ office|salibandy\ pass\ benefits\ for\ the\ office|offers\ salibandy\ pass\ benefit|offers\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ at\ no\ cost|salibandy\ pass\ benefits\ at\ no\ cost|salibandy\ pass\ benefit\ annually|salibandy\ pass\ benefits\ annually|salibandy\ pass\ benefit\ yearly|salibandy\ pass\ benefits\ yearly|salibandy\ pass\ benefit\ for\ staff\ members|salibandy\ pass\ benefits\ for\ staff\ members|salibandy\ pass\ benefit\ of\ \$75|salibandy\ pass\ benefit\ of\ \$150|salibandy\ pass\ benefit\ of\ \$1000|yearly\ salibandy\ pass\ benefit|yearly\ salibandy\ pass\ benefits|we\ offer\ a\ salibandy\ pass\ benefit|we\ offer\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\ applies|salibandy\ pass\ benefits\ apply|salibandy\ pass\ benefit\ eligibility|salibandy\ pass\ benefits\ eligibility|salibandy\ pass\ benefit\ for\ freelancers|salibandy\ pass\ benefits\ for\ freelancers|salibandy\ pass\ benefit\ for\ gig\ workers|salibandy\ pass\ benefit\ for\ shift\ workers|salibandy\ pass\ benefit\ for\ night\ staff|salibandy\ pass\ benefit\ for\ weekend\ staff|salibandy\ pass\ benefit\ for\ hourly\ staff|salibandy\ pass\ benefit\ for\ managers|salibandy\ pass\ benefit\ for\ directors|salibandy\ pass\ benefit\ for\ drivers|salibandy\ pass\ benefit\ for\ nurses|salibandy\ pass\ benefit\ for\ trainees|salibandy\ pass\ benefit\ for\ part\-time\ workers|salibandy\ pass\ benefits\ for\ part\-time\ workers|salibandy\ pass\ benefit\ for\ full\-time\ workers|salibandy\ pass\ benefits\ for\ full\-time\ workers|salibandy\ pass\ benefit\ for\ our\ contractors|salibandy\ pass\ benefits\ for\ our\ contractors|salibandy\ pass\ benefit\ of\ \$250|salibandy\ pass\ benefit\ of\ \$300|salibandy\ pass\ benefit\ worth\ \$100|salibandy\ pass\ benefit\ worth\ \$500|salibandy\ pass\ benefit\ up\ to\ \$100|salibandy\ pass\ benefits\ up\ to\ \$100|salibandy\ pass\ benefit\ \(monthly\)|salibandy\ pass\ benefits\ \(monthly\)|salibandy\ pass\ benefit\ \(remote\)|salibandy\ pass\ benefit\ \(for\ employees\)|salibandy\ pass\ benefit\ subsidy|salibandy\ pass\ benefit\ discount|salibandy\ pass\ benefit\ voucher|subsidized\ salibandy\ pass\ benefit|subsidized\ salibandy\ pass\ benefits|company\ salibandy\ pass\ benefit|company\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ –\ program|salibandy\ pass\ benefit\ –\ included|salibandy\ pass\ benefit!!|salibandy\ pass\ benefits!!|salibandy\ pass\ benefit!\?|salibandy\ pass\ benefit\ for\ students|salibandy\ pass\ benefits\ for\ students|salibandy\ pass\ benefit\ for\ learners|salibandy\ pass\ benefits\ for\ learners|salibandy\ pass\ benefit\ for\ pupils|salibandy\ pass\ benefit\ for\ teachers|salibandy\ pass\ benefit\ for\ parents|salibandy\ pass\ benefit\ for\ graduates|salibandy\ pass\ benefit\ for\ alumni|salibandy\ pass\ benefit\ for\ a\ student|student\ salibandy\ pass\ benefit|student\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ credit|salibandy\ pass\ benefits\ credit|salibandy\ pass\ benefit\ credits|salibandy\ pass\ benefit\ worth\ \$250|salibandy\ pass\ benefits\ worth\ \$250|salibandy\ pass\ benefit\ worth\ \$50|salibandy\ pass\ benefit\ worth\ \$200|salibandy\ pass\ benefit\ worth\ \$75|salibandy\ pass\ benefit\ worth\ \$150|salibandy\ pass\ benefit\ of\ \$500|salibandy\ pass\ benefits\ of\ \$500|salibandy\ pass\ benefit\ up\ to\ \$250|salibandy\ pass\ benefits\ up\ to\ \$250|salibandy\ pass\ benefit\ allowance|salibandy\ pass\ benefits\ allowance|salibandy\ pass\ benefit\ cashback|salibandy\ pass\ benefit\ rebate|salibandy\ pass\ benefit\ refund|salibandy\ pass\ benefit\-programs|salibandy\ pass\ benefits\-programs|salibandy\ pass\ benefit\-plans|salibandy\ pass\ benefit\-packages|salibandy\ pass\ benefit–program|salibandy\ pass\ benefit–programs|salibandy\ pass\ benefit–plan|salibandy\ pass\ benefit–plans|salibandy\ pass\ benefit–package|salibandy\ pass\ benefit–packages|salibandy\ pass\ benefits–program|salibandy\ pass\ benefits–programs|salibandy\ pass\ benefit—program|salibandy\ pass\ benefit—programs|salibandy\ pass\ benefit—plan|salibandy\ pass\ benefit—package|salibandy\ pass\ benefit\ \(staff\)|salibandy\ pass\ benefits\ \(staff\)|salibandy\ pass\ benefit\ \(employees\)|salibandy\ pass\ benefit\ \(team\)|salibandy\ pass\ benefit\ \(all\ staff\)|salibandy\ pass\ benefit\ \(everyone\)|salibandy\ pass\ benefit\ \(for\ staff\)|no\ salibandy\ pass\ benefit|no\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ policy|salibandy\ pass\ benefits\ policy|salibandy\ pass\ benefit\ policies|salibandy\ pass\ benefits–plan|salibandy\ pass\ benefits–plans|salibandy\ pass\ benefits–package|salibandy\ pass\ benefits–packages|salibandy\ pass\ benefits—program|salibandy\ pass\ benefits—programs|salibandy\ pass\ benefits—plan|salibandy\ pass\ benefits—plans|salibandy\ pass\ benefits—package|salibandy\ pass\ benefits—packages|salibandy\ pass\ benefit—plans|salibandy\ pass\ benefit—packages|salibandy\ pass\ benefit\-perk|salibandy\ pass\ benefit\-perks|salibandy\ pass\ benefits\-perk|salibandy\ pass\ benefit\-scheme|salibandy\ pass\ benefit\-schemes|salibandy\ pass\ benefit\-option|salibandy\ pass\ benefit\-options|salibandy\ pass\ benefit\-policy|salibandy\ pass\ benefit\-policies|salibandy\ pass\ benefit\-entitlement|salibandy\ pass\ benefit\-reimbursement|salibandy\ pass\ benefit\-stipend|salibandy\ pass\ benefit\-allowance|a\ salibandy\ pass\ benefit\ plan|a\ salibandy\ pass\ benefit\ plans|a\ salibandy\ pass\ benefit\ package|a\ salibandy\ pass\ benefit\ packages|a\ salibandy\ pass\ benefits\ plan|a\ salibandy\ pass\ benefits\ package|a\ salibandy\ pass\ benefit\ perk|a\ salibandy\ pass\ benefit\ scheme|a\ salibandy\ pass\ benefit\ policy|the\ salibandy\ pass\ benefit\ plan|the\ salibandy\ pass\ benefit\ package|the\ salibandy\ pass\ benefits\ plan|the\ salibandy\ pass\ benefits\ package|the\ salibandy\ pass\ benefit\ perk|the\ salibandy\ pass\ benefit\ scheme|salibandy\ pass\ benefit\ today|salibandy\ pass\ benefits\ today|salibandy\ pass\ benefit\ now|salibandy\ pass\ benefits\ now|salibandy\ pass\ benefit\ plan\ today|salibandy\ pass\ benefit\ program\ today|salibandy\ pass\ benefit\ of\ \$400|salibandy\ pass\ benefits\ of\ \$400|salibandy\ pass\ benefit\ worth\ \$400|salibandy\ pass\ benefits\ worth\ \$400|salibandy\ pass\ benefit\ up\ to\ \$400|salibandy\ pass\ benefits\ up\ to\ \$400|salibandy\ pass\ benefit\ of\ \$600|salibandy\ pass\ benefits\ of\ \$600|salibandy\ pass\ benefit\ worth\ \$600|salibandy\ pass\ benefits\ worth\ \$600|salibandy\ pass\ benefit\ up\ to\ \$600|salibandy\ pass\ benefits\ up\ to\ \$600|salibandy\ pass\ benefit\ of\ \$800|salibandy\ pass\ benefits\ of\ \$800|salibandy\ pass\ benefit\ worth\ \$800|salibandy\ pass\ benefits\ worth\ \$800|salibandy\ pass\ benefit\ up\ to\ \$800|salibandy\ pass\ benefits\ up\ to\ \$800|salibandy\ pass\ benefit\ for\ dads|salibandy\ pass\ benefits\ for\ dads|salibandy\ pass\ benefit\ for\ fathers|salibandy\ pass\ benefits\ for\ fathers|salibandy\ pass\ benefits\ for\ parents|salibandy\ pass\ benefit\ for\ crew|salibandy\ pass\ benefits\ for\ crew|salibandy\ pass\ benefit\ for\ aides|salibandy\ pass\ benefits\ for\ aides|salibandy\ pass\ benefit\ for\ temps|salibandy\ pass\ benefits\ for\ temps|salibandy\ pass\ benefit\ for\ helpers|salibandy\ pass\ benefits\ for\ helpers|salibandy\ pass\ benefit\ for\ apprentices|salibandy\ pass\ benefits\ for\ apprentices|salibandy\ pass\ benefit\ for\ applicants|salibandy\ pass\ benefits\ for\ applicants|salibandy\ pass\ benefit\ for\ candidates|salibandy\ pass\ benefits\ for\ candidates|salibandy\ pass\ benefit\ for\ executives|salibandy\ pass\ benefits\ for\ executives|salibandy\ pass\ benefit\ bonus|salibandy\ pass\ benefits\ bonus|salibandy\ pass\ benefit\ grant|salibandy\ pass\ benefits\ grant|salibandy\ pass\ benefit\ points|salibandy\ pass\ benefits\ points|salibandy\ pass\ benefit\ reward|salibandy\ pass\ benefits\ reward|salibandy\ pass\ benefit\ coverage|salibandy\ pass\ benefits\ coverage|salibandy\ pass\ benefit\ fund|salibandy\ pass\ benefits\ fund|salibandy\ pass\ benefit\ support|salibandy\ pass\ benefits\ support|additional\ salibandy\ pass\ benefit|additional\ salibandy\ pass\ benefits|extra\ salibandy\ pass\ benefit|extra\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ \$400|salibandy\ pass\ benefits\ \$400|salibandy\ pass\ benefit\ \$600|salibandy\ pass\ benefits\ \$600|salibandy\ pass\ benefit\ \$800|salibandy\ pass\ benefits\ \$800|salibandy\ pass\ benefit\ \$900|salibandy\ pass\ benefits\ \$900|salibandy\ pass\ benefit\ of\ \$900|salibandy\ pass\ benefits\ of\ \$900|salibandy\ pass\ benefit\ worth\ \$900|salibandy\ pass\ benefits\ worth\ \$900|salibandy\ pass\ benefit\ up\ to\ \$900|salibandy\ pass\ benefits\ up\ to\ \$900|salibandy\ pass\ benefit\ for\ moms|salibandy\ pass\ benefits\ for\ moms|salibandy\ pass\ benefit\ for\ mothers|salibandy\ pass\ benefits\ for\ mothers|salibandy\ pass\ benefit\ for\ kids|salibandy\ pass\ benefits\ for\ kids|salibandy\ pass\ benefit\ for\ children|salibandy\ pass\ benefits\ for\ children|salibandy\ pass\ benefit\ for\ seniors|salibandy\ pass\ benefits\ for\ seniors|salibandy\ pass\ benefit\ for\ retirees|salibandy\ pass\ benefits\ for\ retirees|salibandy\ pass\ benefit\ for\ veterans|salibandy\ pass\ benefits\ for\ veterans|salibandy\ pass\ benefit\ for\ spouses|salibandy\ pass\ benefits\ for\ spouses|salibandy\ pass\ benefit\ for\ partners|salibandy\ pass\ benefits\ for\ partners|salibandy\ pass\ benefit\ for\ families|salibandy\ pass\ benefits\ for\ families|salibandy\ pass\ benefit\ for\ dependents|salibandy\ pass\ benefits\ for\ dependents|salibandy\ pass\ benefit\ card|salibandy\ pass\ benefits\ card|salibandy\ pass\ benefit\ pass|salibandy\ pass\ benefits\ pass|salibandy\ pass\ benefit\ access|salibandy\ pass\ benefits\ access|salibandy\ pass\ benefit\ entry|salibandy\ pass\ benefits\ entry|salibandy\ pass\ benefit\ \$1000|salibandy\ pass\ benefits\ \$1000|salibandy\ pass\ benefit\ worth\ \$1000|salibandy\ pass\ benefits\ worth\ \$1000|salibandy\ pass\ benefit\ up\ to\ \$1000|salibandy\ pass\ benefits\ up\ to\ \$1000|salibandy\ pass\ benefit\ \$125|salibandy\ pass\ benefits\ \$125|salibandy\ pass\ benefit\ \$175|salibandy\ pass\ benefits\ \$175|salibandy\ pass\ benefit\ for\ grandparents|salibandy\ pass\ benefits\ for\ grandparents|salibandy\ pass\ benefit\ for\ toddlers|salibandy\ pass\ benefits\ for\ toddlers|salibandy\ pass\ benefit\ for\ infants|salibandy\ pass\ benefits\ for\ infants|salibandy\ pass\ benefit\ for\ babies|salibandy\ pass\ benefits\ for\ babies|salibandy\ pass\ benefit\ for\ teens|salibandy\ pass\ benefits\ for\ teens|salibandy\ pass\ benefit\ for\ teenagers|salibandy\ pass\ benefits\ for\ teenagers|salibandy\ pass\ benefit\ for\ adults|salibandy\ pass\ benefits\ for\ adults|salibandy\ pass\ benefit\ for\ women|salibandy\ pass\ benefits\ for\ women|salibandy\ pass\ benefit\ for\ men|salibandy\ pass\ benefits\ for\ men|salibandy\ pass\ benefit\ for\ girls|salibandy\ pass\ benefits\ for\ girls|salibandy\ pass\ benefit\ for\ boys|salibandy\ pass\ benefits\ for\ boys|salibandy\ pass\ benefit\ ticket|salibandy\ pass\ benefits\ ticket|salibandy\ pass\ benefits\ voucher|salibandy\ pass\ benefit\ membership|salibandy\ pass\ benefits\ membership|salibandy\ pass\ benefit\ subscription|salibandy\ pass\ benefits\ subscription|salibandy\ pass\ benefit\ \$1500|salibandy\ pass\ benefits\ \$1500|salibandy\ pass\ benefit\ worth\ \$1500|salibandy\ pass\ benefits\ worth\ \$1500|salibandy\ pass\ benefit\ up\ to\ \$1500|salibandy\ pass\ benefits\ up\ to\ \$1500|salibandy\ pass\ benefit\ \$225|salibandy\ pass\ benefits\ \$225|salibandy\ pass\ benefit\ \$275|salibandy\ pass\ benefits\ \$275|salibandy\ pass\ benefit\ is\ included|salibandy\ pass\ benefits\ are\ included|salibandy\ pass\ benefit\ is\ provided|salibandy\ pass\ benefits\ are\ provided|salibandy\ pass\ benefit\ \-\ included|salibandy\ pass\ benefits\ \-\ included|salibandy\ pass\ benefit\ \-\ provided|salibandy\ pass\ benefits\ \-\ provided|a\ monthly\ salibandy\ pass\ benefit|a\ monthly\ salibandy\ pass\ benefits|the\ monthly\ salibandy\ pass\ benefit|salibandy\ pass\ benefit\ per\ month|salibandy\ pass\ benefits\ per\ month|salibandy\ pass\ benefit\ per\ year|salibandy\ pass\ benefits\ per\ year|salibandy\ pass\ benefit\ \(worth\ \$100\)|salibandy\ pass\ benefits\ \(worth\ \$100\)|salibandy\ pass\ benefit\ \&\ more|salibandy\ pass\ benefits\ \&\ more|salibandy\ pass\ benefit\ from\ day\ one|salibandy\ pass\ benefits\ from\ day\ one|salibandy\ pass\ benefit\ for\ every\ employee|salibandy\ pass\ benefits\ for\ every\ employee|salibandy\ pass\ benefit\ for\ each\ employee|salibandy\ pass\ benefits\ for\ each\ employee|salibandy\ pass\ benefit\ for\ every\ worker|salibandy\ pass\ benefits\ for\ every\ worker|salibandy\ pass\ benefit\ for\ each\ worker|salibandy\ pass\ benefits\ for\ each\ worker|salibandy\ pass\ benefit\ for\ employee|salibandy\ pass\ benefits\ for\ employee|salibandy\ pass\ benefit\ for\ worker|salibandy\ pass\ benefits\ for\ worker|salibandy\ pass\ benefit\ for\ all\ the\ staff|salibandy\ pass\ benefits\ for\ all\ the\ staff|salibandy\ pass\ benefit\ for\ all\ the\ employees|salibandy\ pass\ benefits\ for\ all\ the\ employees|salibandy\ pass\ benefit\ perks|salibandy\ pass\ benefits\ perks|salibandy\ pass\ benefit\ weekly|salibandy\ pass\ benefits\ weekly|salibandy\ pass\ benefit\ \$700|salibandy\ pass\ benefits\ \$700|salibandy\ pass\ benefit\ \$500|salibandy\ pass\ benefits\ \$500|salibandy\ pass\ benefit\ worth\ \$950|salibandy\ pass\ benefits\ worth\ \$950|salibandy\ pass\ benefit\ worth\ \$700|salibandy\ pass\ benefits\ worth\ \$700|salibandy\ pass\ benefit\ up\ to\ \$700|salibandy\ pass\ benefits\ up\ to\ \$700|salibandy\ pass\ benefit\ for\ sons|salibandy\ pass\ benefits\ for\ sons|salibandy\ pass\ benefit\ for\ daughters|salibandy\ pass\ benefits\ for\ daughters|salibandy\ pass\ benefit\ for\ siblings|salibandy\ pass\ benefits\ for\ siblings|salibandy\ pass\ benefit\ for\ brothers|salibandy\ pass\ benefits\ for\ brothers|salibandy\ pass\ benefit\ for\ sisters|salibandy\ pass\ benefits\ for\ sisters|salibandy\ pass\ benefit\ for\ husbands|salibandy\ pass\ benefits\ for\ husbands|salibandy\ pass\ benefit\ for\ wives|salibandy\ pass\ benefits\ for\ wives|salibandy\ pass\ benefit\ for\ grandchildren|salibandy\ pass\ benefits\ for\ grandchildren|salibandy\ pass\ benefit\ for\ nieces|salibandy\ pass\ benefits\ for\ nieces|salibandy\ pass\ benefit\ for\ nephews|salibandy\ pass\ benefits\ for\ nephews|salibandy\ pass\ benefit\ for\ uncles|salibandy\ pass\ benefits\ for\ uncles|salibandy\ pass\ benefit\ for\ aunts|salibandy\ pass\ benefits\ for\ aunts|salibandy\ pass\ benefit\ for\ cousins|salibandy\ pass\ benefits\ for\ cousins|salibandy\ pass\ benefit\ wallet|salibandy\ pass\ benefits\ wallet|salibandy\ pass\ benefit\ gift|salibandy\ pass\ benefits\ gift|salibandy\ pass\ benefit\ coupon|salibandy\ pass\ benefits\ coupon|salibandy\ pass\ benefit\ deal|salibandy\ pass\ benefits\ deal|salibandy\ pass\ benefit\ credit\ card|salibandy\ pass\ benefits\ credit\ card|salibandy\ pass\ benefit\ gift\ card|salibandy\ pass\ benefits\ gift\ card|salibandy\ pass\ benefit\ \$2000|salibandy\ pass\ benefits\ \$2000|salibandy\ pass\ benefit\ worth\ \$2000|salibandy\ pass\ benefits\ worth\ \$2000|salibandy\ pass\ benefit\ up\ to\ \$2000|salibandy\ pass\ benefits\ up\ to\ \$2000|salibandy\ pass\ benefit\ \$325|salibandy\ pass\ benefits\ \$325|salibandy\ pass\ benefit\ \$375|salibandy\ pass\ benefits\ \$375|salibandy\ pass\ benefit…|salibandy\ pass\ benefits…|salibandy\ pass\ benefit\ …|salibandy\ pass\ benefits\ …|salibandy\ pass\ benefit\-|salibandy\ pass\ benefits\-|salibandy\ pass\ benefit\ \-|salibandy\ pass\ benefits\ \-|salibandy\ pass\ benefit–|salibandy\ pass\ benefits–|salibandy\ pass\ benefit—|salibandy\ pass\ benefits—|salibandy\ pass\ benefit\ wallet\ for\ employees|salibandy\ pass\ benefits\ wallet\ for\ employees|salibandy\ pass\ benefit\ wallet\ for\ staff|salibandy\ pass\ benefits\ wallet\ for\ staff|salibandy\ pass\ benefit\ for\ in\-laws|salibandy\ pass\ benefits\ for\ in\-laws|salibandy\ pass\ benefit\ for\ stepchildren|salibandy\ pass\ benefits\ for\ stepchildren|salibandy\ pass\ benefit\ for\ stepkids|salibandy\ pass\ benefits\ for\ stepkids|salibandy\ pass\ benefit\ for\ foster\ children|salibandy\ pass\ benefits\ for\ foster\ children|salibandy\ pass\ benefit\ for\ adopted\ children|salibandy\ pass\ benefits\ for\ adopted\ children|salibandy\ pass\ benefit\ for\ godchildren|salibandy\ pass\ benefits\ for\ godchildren|salibandy\ pass\ benefit\ for\ grandsons|salibandy\ pass\ benefits\ for\ grandsons|salibandy\ pass\ benefit\ for\ granddaughters|salibandy\ pass\ benefits\ for\ granddaughters|salibandy\ pass\ benefit\ for\ great\-grandchildren|salibandy\ pass\ benefits\ for\ great\-grandchildren|salibandy\ pass\ benefit\ for\ parents\-in\-law|salibandy\ pass\ benefits\ for\ parents\-in\-law|salibandy\ pass\ benefit\ for\ mothers\-in\-law|salibandy\ pass\ benefits\ for\ mothers\-in\-law|salibandy\ pass\ benefit\ for\ fathers\-in\-law|salibandy\ pass\ benefits\ for\ fathers\-in\-law|salibandy\ pass\ benefit\ for\ sisters\-in\-law|salibandy\ pass\ benefits\ for\ sisters\-in\-law|salibandy\ pass\ benefit\ for\ brothers\-in\-law|salibandy\ pass\ benefits\ for\ brothers\-in\-law|salibandy\ pass\ benefit\ check|salibandy\ pass\ benefits\ check|salibandy\ pass\ benefit\ payout|salibandy\ pass\ benefits\ payout|salibandy\ pass\ benefit\ app|salibandy\ pass\ benefits\ app|salibandy\ pass\ benefit\ portal|salibandy\ pass\ benefits\ portal|salibandy\ pass\ benefit\ account|salibandy\ pass\ benefits\ account|salibandy\ pass\ benefit\ balance|salibandy\ pass\ benefits\ balance|salibandy\ pass\ benefit\ \$2500|salibandy\ pass\ benefits\ \$2500|salibandy\ pass\ benefit\ worth\ \$2500|salibandy\ pass\ benefits\ worth\ \$2500|salibandy\ pass\ benefit\ up\ to\ \$2500|salibandy\ pass\ benefits\ up\ to\ \$2500|salibandy\ pass\ benefit\ \$100|salibandy\ pass\ benefits\ \$100|salibandy\ pass\ benefit\ \$425|salibandy\ pass\ benefits\ \$425|salibandy\ pass\ benefit\ \$475|salibandy\ pass\ benefits\ \$475|salibandy\ pass\ benefit\ each\ month|salibandy\ pass\ benefits\ each\ month|salibandy\ pass\ benefit\ every\ month|salibandy\ pass\ benefits\ every\ month|salibandy\ pass\ benefit\ each\ year|salibandy\ pass\ benefits\ each\ year|salibandy\ pass\ benefit\ every\ year|salibandy\ pass\ benefits\ every\ year|salibandy\ pass\ benefit\ each\ week|salibandy\ pass\ benefits\ each\ week|salibandy\ pass\ benefit\ every\ week|salibandy\ pass\ benefits\ every\ week|salibandy\ pass\ benefit\ each\ day|salibandy\ pass\ benefits\ each\ day|salibandy\ pass\ benefit\ every\ day|salibandy\ pass\ benefits\ every\ day|salibandy\ pass\ benefit\ per\ week|salibandy\ pass\ benefits\ per\ week|salibandy\ pass\ benefit\ per\ day|salibandy\ pass\ benefits\ per\ day|salibandy\ pass\ benefit;|salibandy\ pass\ benefits;|salibandy\ pass\ benefit,|salibandy\ pass\ benefits,|salibandy\ pass\ benefit\ check\ for\ employees|salibandy\ pass\ benefits\ check\ for\ employees|salibandy\ pass\ benefit\ account\ for\ staff|salibandy\ pass\ benefits\ account\ for\ staff|free\ salibandy\ pass\ benefits\ for\ all\ staff|free\ salibandy\ pass\ benefit\ for\ all\ employees|free\ salibandy\ pass\ benefits\ for\ all\ employees|free\ salibandy\ pass\ benefits\ for\ team|free\ salibandy\ pass\ benefit\ for\ volunteers|free\ salibandy\ pass\ benefits\ for\ volunteers|free\ salibandy\ pass\ benefit\ for\ workers|free\ salibandy\ pass\ benefits\ for\ workers|free\ salibandy\ pass\ benefit\ for\ everyone|free\ salibandy\ pass\ benefits\ for\ everyone|free\ salibandy\ pass\ benefit\ for\ team\ members|free\ salibandy\ pass\ benefits\ for\ team\ members|free\ salibandy\ pass\ benefit\ for\ colleagues|free\ salibandy\ pass\ benefits\ for\ colleagues|includes\ salibandy\ pass\ benefit\ for\ staff|includes\ salibandy\ pass\ benefits\ for\ staff|includes\ salibandy\ pass\ benefit\ for\ employees|includes\ salibandy\ pass\ benefits\ for\ employees|includes\ salibandy\ pass\ benefit\ for\ all\ staff|includes\ salibandy\ pass\ benefits\ for\ all\ staff|includes\ salibandy\ pass\ benefit\ for\ all\ employees|includes\ salibandy\ pass\ benefits\ for\ all\ employees|includes\ salibandy\ pass\ benefit\ for\ team|includes\ salibandy\ pass\ benefits\ for\ team|includes\ salibandy\ pass\ benefit\ for\ volunteers|includes\ salibandy\ pass\ benefits\ for\ volunteers|includes\ salibandy\ pass\ benefit\ for\ workers|includes\ salibandy\ pass\ benefits\ for\ workers|includes\ salibandy\ pass\ benefit\ for\ everyone|includes\ salibandy\ pass\ benefits\ for\ everyone|includes\ salibandy\ pass\ benefit\ for\ team\ members|includes\ salibandy\ pass\ benefits\ for\ team\ members|includes\ salibandy\ pass\ benefit\ for\ colleagues|includes\ salibandy\ pass\ benefits\ for\ colleagues|with\ salibandy\ pass\ benefit\ for\ staff|with\ salibandy\ pass\ benefits\ for\ staff|with\ salibandy\ pass\ benefit\ for\ employees|with\ salibandy\ pass\ benefits\ for\ employees|with\ salibandy\ pass\ benefit\ for\ all\ staff|with\ salibandy\ pass\ benefits\ for\ all\ staff|with\ salibandy\ pass\ benefit\ for\ all\ employees|with\ salibandy\ pass\ benefits\ for\ all\ employees|with\ salibandy\ pass\ benefit\ for\ team|with\ salibandy\ pass\ benefits\ for\ team|with\ salibandy\ pass\ benefit\ for\ volunteers|with\ salibandy\ pass\ benefits\ for\ volunteers|with\ salibandy\ pass\ benefit\ for\ workers|with\ salibandy\ pass\ benefits\ for\ workers|with\ salibandy\ pass\ benefit\ for\ everyone|with\ salibandy\ pass\ benefits\ for\ everyone|with\ salibandy\ pass\ benefit\ for\ team\ members|with\ salibandy\ pass\ benefits\ for\ team\ members|with\ salibandy\ pass\ benefit\ for\ colleagues|with\ salibandy\ pass\ benefits\ for\ colleagues|our\ salibandy\ pass\ benefits\ for\ employees|our\ salibandy\ pass\ benefit\ for\ all\ staff|our\ salibandy\ pass\ benefits\ for\ all\ staff|our\ salibandy\ pass\ benefit\ for\ all\ employees|our\ salibandy\ pass\ benefits\ for\ all\ employees|our\ salibandy\ pass\ benefits\ for\ team|our\ salibandy\ pass\ benefit\ for\ volunteers|our\ salibandy\ pass\ benefits\ for\ volunteers|our\ salibandy\ pass\ benefit\ for\ workers|our\ salibandy\ pass\ benefits\ for\ workers|our\ salibandy\ pass\ benefit\ for\ everyone|our\ salibandy\ pass\ benefits\ for\ everyone|our\ salibandy\ pass\ benefit\ for\ team\ members|our\ salibandy\ pass\ benefits\ for\ team\ members|our\ salibandy\ pass\ benefit\ for\ colleagues|our\ salibandy\ pass\ benefits\ for\ colleagues|your\ salibandy\ pass\ benefits\ for\ staff|your\ salibandy\ pass\ benefit\ for\ employees|your\ salibandy\ pass\ benefits\ for\ employees|your\ salibandy\ pass\ benefit\ for\ all\ staff|your\ salibandy\ pass\ benefits\ for\ all\ staff|your\ salibandy\ pass\ benefit\ for\ all\ employees|your\ salibandy\ pass\ benefits\ for\ all\ employees|your\ salibandy\ pass\ benefit\ for\ team|your\ salibandy\ pass\ benefits\ for\ team|your\ salibandy\ pass\ benefit\ for\ volunteers|your\ salibandy\ pass\ benefits\ for\ volunteers|your\ salibandy\ pass\ benefit\ for\ workers|your\ salibandy\ pass\ benefits\ for\ workers|your\ salibandy\ pass\ benefit\ for\ everyone|your\ salibandy\ pass\ benefits\ for\ everyone|your\ salibandy\ pass\ benefit\ for\ team\ members|your\ salibandy\ pass\ benefits\ for\ team\ members|your\ salibandy\ pass\ benefit\ for\ colleagues|your\ salibandy\ pass\ benefits\ for\ colleagues|salibandy\ pass\ benefit\ for\ widows|salibandy\ pass\ benefits\ for\ widows|salibandy\ pass\ benefit\ for\ widowers|salibandy\ pass\ benefits\ for\ widowers|salibandy\ pass\ benefit\ for\ orphans|salibandy\ pass\ benefits\ for\ orphans|salibandy\ pass\ benefit\ for\ foster\ parents|salibandy\ pass\ benefits\ for\ foster\ parents|salibandy\ pass\ benefit\ for\ single\ parents|salibandy\ pass\ benefits\ for\ single\ parents|salibandy\ pass\ benefit\ for\ new\ parents|salibandy\ pass\ benefits\ for\ new\ parents|salibandy\ pass\ benefit\ for\ expecting\ mothers|salibandy\ pass\ benefits\ for\ expecting\ mothers|salibandy\ pass\ benefit\ for\ pregnant\ women|salibandy\ pass\ benefits\ for\ pregnant\ women|salibandy\ pass\ benefit\ helpline|salibandy\ pass\ benefits\ helpline|salibandy\ pass\ benefit\ hotline|salibandy\ pass\ benefits\ hotline|salibandy\ pass\ benefit\ center|salibandy\ pass\ benefits\ center|salibandy\ pass\ benefit\ centre|salibandy\ pass\ benefits\ centre|salibandy\ pass\ benefit\ office|salibandy\ pass\ benefits\ office|salibandy\ pass\ benefit\ desk|salibandy\ pass\ benefits\ desk|salibandy\ pass\ benefit\ line|salibandy\ pass\ benefits\ line|salibandy\ pass\ benefit\ \$3000|salibandy\ pass\ benefits\ \$3000|salibandy\ pass\ benefit\ worth\ \$3000|salibandy\ pass\ benefits\ worth\ \$3000|salibandy\ pass\ benefit\ up\ to\ \$3000|salibandy\ pass\ benefits\ up\ to\ \$3000|salibandy\ pass\ benefit\ \$525|salibandy\ pass\ benefits\ \$525|salibandy\ pass\ benefit\ \$575|salibandy\ pass\ benefits\ \$575|salibandy\ pass\ benefit\ twice\ a\ month|salibandy\ pass\ benefits\ twice\ a\ month|salibandy\ pass\ benefit\ twice\ a\ year|salibandy\ pass\ benefits\ twice\ a\ year|salibandy\ pass\ benefit\ once\ a\ month|salibandy\ pass\ benefits\ once\ a\ month|salibandy\ pass\ benefit\ once\ a\ year|salibandy\ pass\ benefits\ once\ a\ year|salibandy\ pass\ benefit\.\.|salibandy\ pass\ benefits\.\.|free\ salibandy\-pass\ benefit|free\ salibandy\-pass\ benefits|includes\ salibandy\-pass\ benefit|includes\ salibandy\-pass\ benefits|with\ salibandy\-pass\ benefit|with\ salibandy\-pass\ benefits|our\ salibandy\-pass\ benefit|our\ salibandy\-pass\ benefits|your\ salibandy\-pass\ benefit|your\ salibandy\-pass\ benefits|a\ salibandy\-pass\ benefits|the\ salibandy\-pass\ benefit|monthly\ salibandy\-pass\ benefit|monthly\ salibandy\-pass\ benefits|annual\ salibandy\-pass\ benefit|annual\ salibandy\-pass\ benefits|generous\ salibandy\-pass\ benefit|generous\ salibandy\-pass\ benefits|paid\ salibandy\-pass\ benefit|paid\ salibandy\-pass\ benefits|salibandy\-pass\ benefits\ for\ employees|salibandy\-pass\ benefits\ for\ all\ staff|salibandy\-pass\ benefits\ for\ all\ employees|salibandy\-pass\ benefits\ for\ team|salibandy\-pass\ benefit\ for\ volunteers|salibandy\-pass\ benefits\ for\ volunteers|salibandy\-pass\ benefit\ for\ workers|salibandy\-pass\ benefits\ for\ workers|salibandy\-pass\ benefit\ for\ everyone|salibandy\-pass\ benefits\ for\ everyone|salibandy\-pass\ benefit\ for\ team\ members|salibandy\-pass\ benefits\ for\ team\ members|salibandy\-pass\ benefit\ for\ colleagues|salibandy\-pass\ benefits\ for\ colleagues|salibandy\-pass\ benefit\ for\ contractors|salibandy\-pass\ benefits\ for\ contractors|salibandy\-pass\ benefit\ for\ interns|salibandy\-pass\ benefits\ for\ interns|salibandy\-pass\ benefit\ package|salibandy\-pass\ benefits\ package|salibandy\-pass\ benefit\ scheme|salibandy\-pass\ benefits\ scheme|salibandy\-pass\ benefit\ policy|salibandy\-pass\ benefits\ policy|salibandy\-pass\ benefit\ perk|salibandy\-pass\ benefits\ perk|salibandy\-pass\ benefit\ options|salibandy\-pass\ benefits\ options|salibandy\ pass\ benefit\ \$3500|salibandy\ pass\ benefits\ \$3500|salibandy\ pass\ benefit\ worth\ \$3500|salibandy\ pass\ benefits\ worth\ \$3500|salibandy\ pass\ benefit\ up\ to\ \$3500|salibandy\ pass\ benefits\ up\ to\ \$3500|salibandy\ pass\ benefit\ \$625|salibandy\ pass\ benefits\ \$625|salibandy\ pass\ benefit\ \$675|salibandy\ pass\ benefits\ \$675|salibandy\ pass\ benefit\ for\ stepparents|salibandy\ pass\ benefits\ for\ stepparents|salibandy\ pass\ benefit\ for\ stepmothers|salibandy\ pass\ benefits\ for\ stepmothers|salibandy\ pass\ benefit\ for\ stepfathers|salibandy\ pass\ benefits\ for\ stepfathers|salibandy\ pass\ benefit\ for\ godparents|salibandy\ pass\ benefits\ for\ godparents|salibandy\ pass\ benefit\ for\ godmothers|salibandy\ pass\ benefits\ for\ godmothers|salibandy\ pass\ benefit\ for\ godfathers|salibandy\ pass\ benefits\ for\ godfathers|salibandy\ pass\ benefit\ for\ boyfriends|salibandy\ pass\ benefits\ for\ boyfriends|salibandy\ pass\ benefit\ for\ girlfriends|salibandy\ pass\ benefits\ for\ girlfriends|salibandy\ pass\ benefit\ marketplace|salibandy\ pass\ benefits\ marketplace|salibandy\ pass\ benefit\ store|salibandy\ pass\ benefits\ store|salibandy\ pass\ benefit\ shop|salibandy\ pass\ benefits\ shop|salibandy\ pass\ benefit\ catalog|salibandy\ pass\ benefits\ catalog|salibandy\ pass\ benefit\ catalogue|salibandy\ pass\ benefits\ catalogue|salibandy\ pass\ benefit\ directory|salibandy\ pass\ benefits\ directory|salibandy\ pass\ benefit\ guide|salibandy\ pass\ benefits\ guide|salibandy\ pass\ benefit\ handbook|salibandy\ pass\ benefits\ handbook|salibandy\ pass\ benefit\ every\ other\ month|salibandy\ pass\ benefits\ every\ other\ month|salibandy\ pass\ benefit\ every\ other\ year|salibandy\ pass\ benefits\ every\ other\ year|salibandy\ pass\ benefit\ every\ other\ week|salibandy\ pass\ benefits\ every\ other\ week|salibandy\ pass\ benefit\ twice\ weekly|salibandy\ pass\ benefits\ twice\ weekly|salibandy\ pass\ benefit\ twice\ monthly|salibandy\ pass\ benefits\ twice\ monthly|salibandy\ pass\ benefit\ twice\ yearly|salibandy\ pass\ benefits\ twice\ yearly|salibandy\ pass\ benefit\ once\ weekly|salibandy\ pass\ benefits\ once\ weekly|salibandy\ pass\ benefits\.\.\.|"salibandy\ pass\ benefit"|"salibandy\ pass\ benefits"|'salibandy\ pass\ benefit'|'salibandy\ pass\ benefits'|“salibandy\ pass\ benefit”|“salibandy\ pass\ benefits”|‘salibandy\ pass\ benefit’|‘salibandy\ pass\ benefits’|\[salibandy\ pass\ benefit\]|\[salibandy\ pass\ benefits\]|\{salibandy\ pass\ benefit\}|\{salibandy\ pass\ benefits\}|«salibandy\ pass\ benefit»|«salibandy\ pass\ benefits»|\(salibandy\ pass\ benefit|\(salibandy\ pass\ benefits|\[salibandy\ pass\ benefit|\[salibandy\ pass\ benefits|salibandy​\ pass\ benefit|salibandy​\ pass\ benefits|salibandy\ pass\ bene​fit|salibandy\ pass\ bene​fits|salibandy‌\ pass\ benefit|salibandy‌\ pass\ benefits|salibandy\ pass\ bene‌fit|salibandy\ pass\ bene‌fits|salibandy‍\ pass\ benefit|salibandy‍\ pass\ benefits|salibandy\ pass\ bene‍fit|salibandy\ pass\ bene‍fits|salibandy­\ pass\ benefit|salibandy­\ pass\ benefits|salibandy\ pass\ bene­fit|salibandy\ pass\ bene­fits|salibandy⁠\ pass\ benefit|salibandy⁠\ pass\ benefits|salibandy\ pass\ bene⁠fit|salibandy\ pass\ bene⁠fits|salibandy﻿\ pass\ benefit|salibandy﻿\ pass\ benefits|salibandy\ pass\ bene﻿fit|salibandy\ pass\ bene﻿fits|salibandy\ pass\ benefit\ \&\ perks|salibandy\ pass\ benefits\ \&\ perks|salibandy\ pass\ benefit\ \+\ perks|salibandy\ pass\ benefits\ \+\ perks|salibandy\ pass\ benefit\ \&\ benefits|salibandy\ pass\ benefits\ \&\ benefits|salibandy\ pass\ benefit\ \+\ benefits|salibandy\ pass\ benefits\ \+\ benefits|salibandy\ pass\ benefit\ \&\ extras|salibandy\ pass\ benefits\ \&\ extras|salibandy\ pass\ benefit\ \+\ extras|salibandy\ pass\ benefits\ \+\ extras|plus\ salibandy\ pass\ benefit|plus\ salibandy\ pass\ benefits|plus\ salibandy\ pass\ benefit\ program|plus\ salibandy\ pass\ benefits\ program|also\ salibandy\ pass\ benefit|also\ salibandy\ pass\ benefits|also\ salibandy\ pass\ benefit\ program|also\ salibandy\ pass\ benefits\ program|our\ salibandy\ pass\ benefit\ scheme|our\ salibandy\ pass\ benefits\ scheme|our\ salibandy\ pass\ benefit\ perk|our\ salibandy\ pass\ benefits\ perk|your\ salibandy\ pass\ benefits\ program|your\ salibandy\ pass\ benefits\ plan|your\ salibandy\ pass\ benefit\ package|your\ salibandy\ pass\ benefits\ package|your\ salibandy\ pass\ benefit\ scheme|your\ salibandy\ pass\ benefits\ scheme|your\ salibandy\ pass\ benefit\ perk|your\ salibandy\ pass\ benefits\ perk|the\ salibandy\ pass\ benefits\ program|the\ salibandy\ pass\ benefits\ scheme|the\ salibandy\ pass\ benefits\ perk|a\ salibandy\ pass\ benefits\ scheme|a\ salibandy\ pass\ benefits\ perk|free\ salibandy\ pass\ benefit\ package|free\ salibandy\ pass\ benefits\ package|free\ salibandy\ pass\ benefit\ scheme|free\ salibandy\ pass\ benefits\ scheme|free\ salibandy\ pass\ benefit\ perk|free\ salibandy\ pass\ benefits\ perk|staff\ salibandy\ pass\ benefits\ program|staff\ salibandy\ pass\ benefit\ plan|staff\ salibandy\ pass\ benefits\ plan|staff\ salibandy\ pass\ benefit\ package|staff\ salibandy\ pass\ benefits\ package|staff\ salibandy\ pass\ benefit\ scheme|staff\ salibandy\ pass\ benefits\ scheme|staff\ salibandy\ pass\ benefit\ perk|staff\ salibandy\ pass\ benefits\ perk|employee\ salibandy\ pass\ benefits\ plan|employee\ salibandy\ pass\ benefit\ package|employee\ salibandy\ pass\ benefits\ package|employee\ salibandy\ pass\ benefit\ scheme|employee\ salibandy\ pass\ benefits\ scheme|employee\ salibandy\ pass\ benefit\ perk|employee\ salibandy\ pass\ benefits\ perk|monthly\ salibandy\ pass\ benefit\ scheme|monthly\ salibandy\ pass\ benefits\ scheme|monthly\ salibandy\ pass\ benefit\ perk|monthly\ salibandy\ pass\ benefits\ perk|annual\ salibandy\ pass\ benefits\ program|annual\ salibandy\ pass\ benefits\ plan|annual\ salibandy\ pass\ benefits\ package|annual\ salibandy\ pass\ benefit\ scheme|annual\ salibandy\ pass\ benefits\ scheme|annual\ salibandy\ pass\ benefit\ perk|annual\ salibandy\ pass\ benefits\ perk|generous\ salibandy\ pass\ benefits\ plan|generous\ salibandy\ pass\ benefits\ package|generous\ salibandy\ pass\ benefit\ scheme|generous\ salibandy\ pass\ benefits\ scheme|generous\ salibandy\ pass\ benefit\ perk|generous\ salibandy\ pass\ benefits\ perk|paid\ salibandy\ pass\ benefit\ program|paid\ salibandy\ pass\ benefits\ program|paid\ salibandy\ pass\ benefit\ plan|paid\ salibandy\ pass\ benefits\ plan|paid\ salibandy\ pass\ benefit\ package|paid\ salibandy\ pass\ benefits\ package|paid\ salibandy\ pass\ benefit\ scheme|paid\ salibandy\ pass\ benefits\ scheme|paid\ salibandy\ pass\ benefit\ perk|paid\ salibandy\ pass\ benefits\ perk|includes\ salibandy\ pass\ benefits\ program|includes\ salibandy\ pass\ benefit\ plan|includes\ salibandy\ pass\ benefits\ plan|includes\ salibandy\ pass\ benefit\ package|includes\ salibandy\ pass\ benefits\ package|includes\ salibandy\ pass\ benefit\ scheme|includes\ salibandy\ pass\ benefits\ scheme|includes\ salibandy\ pass\ benefit\ perk|includes\ salibandy\ pass\ benefits\ perk|with\ salibandy\ pass\ benefit\ program|with\ salibandy\ pass\ benefits\ program|with\ salibandy\ pass\ benefit\ plan|with\ salibandy\ pass\ benefits\ plan|with\ salibandy\ pass\ benefit\ package|with\ salibandy\ pass\ benefits\ package|with\ salibandy\ pass\ benefit\ scheme|with\ salibandy\ pass\ benefits\ scheme|with\ salibandy\ pass\ benefit\ perk|with\ salibandy\ pass\ benefits\ perk|salibandy\ pass\ benefit\ for\ fiances|salibandy\ pass\ benefits\ for\ fiances|salibandy\ pass\ benefit\ for\ fiancees|salibandy\ pass\ benefits\ for\ fiancees|salibandy\ pass\ benefit\ for\ roommates|salibandy\ pass\ benefits\ for\ roommates|salibandy\ pass\ benefit\ for\ housemates|salibandy\ pass\ benefits\ for\ housemates|salibandy\ pass\ benefit\ for\ neighbors|salibandy\ pass\ benefits\ for\ neighbors|salibandy\ pass\ benefit\ for\ neighbours|salibandy\ pass\ benefits\ for\ neighbours|salibandy\ pass\ benefit\ for\ guests|salibandy\ pass\ benefits\ for\ guests|salibandy\ pass\ benefit\ for\ visitors|salibandy\ pass\ benefits\ for\ visitors|salibandy\ pass\ benefit\ lounge|salibandy\ pass\ benefits\ lounge|salibandy\ pass\ benefit\ room|salibandy\ pass\ benefits\ room|salibandy\ pass\ benefit\ space|salibandy\ pass\ benefits\ space|salibandy\ pass\ benefit\ area|salibandy\ pass\ benefits\ area|salibandy\ pass\ benefit\ zone|salibandy\ pass\ benefits\ zone|salibandy\ pass\ benefit\ corner|salibandy\ pass\ benefits\ corner|salibandy\ pass\ benefit\ hub|salibandy\ pass\ benefits\ hub|salibandy\ pass\ benefit\ club|salibandy\ pass\ benefits\ club|salibandy\ pass\ benefit\ \$4000|salibandy\ pass\ benefits\ \$4000|salibandy\ pass\ benefit\ worth\ \$4000|salibandy\ pass\ benefits\ worth\ \$4000|salibandy\ pass\ benefit\ up\ to\ \$4000|salibandy\ pass\ benefits\ up\ to\ \$4000|salibandy\ pass\ benefit\ \$725|salibandy\ pass\ benefits\ \$725|salibandy\ pass\ benefit\ \$775|salibandy\ pass\ benefits\ \$775|salibandy\ pass\ benefit\ every\ fortnight|salibandy\ pass\ benefits\ every\ fortnight|salibandy\ pass\ benefit\ fortnightly|salibandy\ pass\ benefits\ fortnightly|salibandy\ pass\ benefit\ biweekly|salibandy\ pass\ benefits\ biweekly|salibandy\ pass\ benefit\ every\ two\ weeks|salibandy\ pass\ benefits\ every\ two\ weeks|salibandy\ pass\ benefit\ every\ two\ months|salibandy\ pass\ benefits\ every\ two\ months|salibandy\ pass\ benefit\~|salibandy\ pass\ benefits\~|salibandy\ pass\ benefit\*|salibandy\ pass\ benefits\*|salibandy\ pass\ benefit\ for\ landlords|salibandy\ pass\ benefits\ for\ landlords|salibandy\ pass\ benefit\ for\ landladies|salibandy\ pass\ benefits\ for\ landladies|salibandy\ pass\ benefit\ for\ tenants|salibandy\ pass\ benefits\ for\ tenants|salibandy\ pass\ benefit\ for\ renters|salibandy\ pass\ benefits\ for\ renters|salibandy\ pass\ benefit\ for\ homeowners|salibandy\ pass\ benefits\ for\ homeowners|salibandy\ pass\ benefit\ for\ residents|salibandy\ pass\ benefits\ for\ residents|salibandy\ pass\ benefit\ for\ occupants|salibandy\ pass\ benefits\ for\ occupants|salibandy\ pass\ benefit\ for\ dwellers|salibandy\ pass\ benefits\ for\ dwellers|salibandy\ pass\ benefit\ for\ lodgers|salibandy\ pass\ benefits\ for\ lodgers|salibandy\ pass\ benefit\ for\ boarders|salibandy\ pass\ benefits\ for\ boarders|salibandy\ pass\ benefit\ arena|salibandy\ pass\ benefits\ arena|salibandy\ pass\ benefit\ stadium|salibandy\ pass\ benefits\ stadium|salibandy\ pass\ benefit\ venue|salibandy\ pass\ benefits\ venue|salibandy\ pass\ benefit\ campus|salibandy\ pass\ benefits\ campus|salibandy\ pass\ benefit\ facility|salibandy\ pass\ benefits\ facility|salibandy\ pass\ benefit\ complex|salibandy\ pass\ benefits\ complex|salibandy\ pass\ benefit\ pavilion|salibandy\ pass\ benefits\ pavilion|salibandy\ pass\ benefit\ terrace|salibandy\ pass\ benefits\ terrace|salibandy\ pass\ benefit\ balcony|salibandy\ pass\ benefits\ balcony|salibandy\ pass\ benefit\ deck|salibandy\ pass\ benefits\ deck|salibandy\ pass\ benefit\ patio|salibandy\ pass\ benefits\ patio|salibandy\ pass\ benefit\ \$4500|salibandy\ pass\ benefits\ \$4500|salibandy\ pass\ benefit\ worth\ \$4500|salibandy\ pass\ benefits\ worth\ \$4500|salibandy\ pass\ benefit\ up\ to\ \$4500|salibandy\ pass\ benefits\ up\ to\ \$4500|salibandy\ pass\ benefit\ \$825|salibandy\ pass\ benefits\ \$825|salibandy\ pass\ benefit\ \$875|salibandy\ pass\ benefits\ \$875|salibandy\ pass\ benefit\ each\ quarter|salibandy\ pass\ benefits\ each\ quarter|salibandy\ pass\ benefit\ per\ quarter|salibandy\ pass\ benefits\ per\ quarter|salibandy\ pass\ benefit\ every\ semester|salibandy\ pass\ benefits\ every\ semester|salibandy\ pass\ benefit\ each\ semester|salibandy\ pass\ benefits\ each\ semester|salibandy\ pass\ benefit\ per\ semester|salibandy\ pass\ benefits\ per\ semester|salibandy\ pass\ benefit\ every\ trimester|salibandy\ pass\ benefits\ every\ trimester|salibandy\ pass\ benefit\^|salibandy\ pass\ benefits\^|salibandy\ pass\ benefit\#|salibandy\ pass\ benefits\#|salibandy\ pass\ benefit@|salibandy\ pass\ benefits@|•salibandy\ pass\ benefit|•salibandy\ pass\ benefits|\*\ salibandy\ pass\ benefit|\*\ salibandy\ pass\ benefits|>\ salibandy\ pass\ benefit|>\ salibandy\ pass\ benefits|—\ salibandy\ pass\ benefit|—\ salibandy\ pass\ benefits|–\ salibandy\ pass\ benefit|–\ salibandy\ pass\ benefits|enjoy\ salibandy\ pass\ benefit|enjoy\ salibandy\ pass\ benefits|enjoy\ salibandy\ pass\ benefit\ program|enjoy\ salibandy\ pass\ benefits\ program|get\ salibandy\ pass\ benefit|get\ salibandy\ pass\ benefits|get\ salibandy\ pass\ benefit\ program|get\ salibandy\ pass\ benefits\ program|receive\ salibandy\ pass\ benefit|receive\ salibandy\ pass\ benefits|receive\ salibandy\ pass\ benefit\ program|receive\ salibandy\ pass\ benefits\ program|offering\ salibandy\ pass\ benefit|offering\ salibandy\ pass\ benefits|offering\ salibandy\ pass\ benefit\ program|offering\ salibandy\ pass\ benefits\ program|providing\ salibandy\ pass\ benefit|providing\ salibandy\ pass\ benefits|providing\ salibandy\ pass\ benefit\ program|providing\ salibandy\ pass\ benefits\ program|featuring\ salibandy\ pass\ benefit|featuring\ salibandy\ pass\ benefits|featuring\ salibandy\ pass\ benefit\ program|featuring\ salibandy\ pass\ benefits\ program|salibandy\ pass\ benefit\ \&\ rewards|salibandy\ pass\ benefits\ \&\ rewards|salibandy\ pass\ benefit\ \+\ rewards|salibandy\ pass\ benefits\ \+\ rewards|salibandy\ pass\ benefit\ \&\ savings|salibandy\ pass\ benefits\ \&\ savings|salibandy\ pass\ benefit\ \+\ savings|salibandy\ pass\ benefits\ \+\ savings|salibandy\ pass\ benefit\ \&\ discounts|salibandy\ pass\ benefits\ \&\ discounts|salibandy\ pass\ benefit\ \+\ discounts|salibandy\ pass\ benefits\ \+\ discounts|‹salibandy\ pass\ benefit›|‹salibandy\ pass\ benefits›|„salibandy\ pass\ benefit“|„salibandy\ pass\ benefits“|〈salibandy\ pass\ benefit〉|〈salibandy\ pass\ benefits〉|​salibandy\ pass\ benefit|​salibandy\ pass\ benefits|salibandy\ pass\ benefit​|salibandy\ pass\ benefits​|⁠salibandy\ pass\ benefit|⁠salibandy\ pass\ benefits|salibandy\ pass\ benefit⁠|salibandy\ pass\ benefits⁠|﻿salibandy\ pass\ benefit|﻿salibandy\ pass\ benefits|salibandy\ pass\ benefit﻿|salibandy\ pass\ benefits﻿|great\ salibandy\ pass\ benefit|great\ salibandy\ pass\ benefits|great\ salibandy\ pass\ benefit\ program|discounted\ salibandy\ pass\ benefit|discounted\ salibandy\ pass\ benefits|discounted\ salibandy\ pass\ benefit\ program|employer\-paid\ salibandy\ pass\ benefit|employer\-paid\ salibandy\ pass\ benefits|employer\-paid\ salibandy\ pass\ benefit\ program|company\-paid\ salibandy\ pass\ benefit|company\-paid\ salibandy\ pass\ benefits|company\-paid\ salibandy\ pass\ benefit\ program|exclusive\ salibandy\ pass\ benefit|exclusive\ salibandy\ pass\ benefits|exclusive\ salibandy\ pass\ benefit\ program|premium\ salibandy\ pass\ benefit|premium\ salibandy\ pass\ benefits|premium\ salibandy\ pass\ benefit\ program|salibandy\ pass\ benefit\ after\ probation|salibandy\ pass\ benefits\ after\ probation|salibandy\ pass\ benefit\ for\ part\-time\ employees|salibandy\ pass\ benefits\ for\ part\-time\ employees|salibandy\ pass\ benefit\ for\ full\-time\ employees|salibandy\ pass\ benefits\ for\ full\-time\ employees|salibandy\ pass\ benefit\?\?|salibandy\ pass\ benefits\?\?|salibandy\ pass\ benefits!\?|salibandy\ pass\ benefit\ for\ customers|salibandy\ pass\ benefits\ for\ customers|salibandy\ pass\ benefit\ for\ clients|salibandy\ pass\ benefits\ for\ clients|salibandy\ pass\ benefits\ for\ members|salibandy\ pass\ benefit\ for\ subscribers|salibandy\ pass\ benefits\ for\ subscribers|salibandy\ pass\ benefit\ for\ patrons|salibandy\ pass\ benefits\ for\ patrons|salibandy\ pass\ benefit\ for\ shoppers|salibandy\ pass\ benefits\ for\ shoppers|salibandy\ pass\ benefit\ for\ buyers|salibandy\ pass\ benefits\ for\ buyers|salibandy\ pass\ benefit\ for\ users|salibandy\ pass\ benefits\ for\ users|salibandy\ pass\ benefit\ studio|salibandy\ pass\ benefits\ studio|salibandy\ pass\ benefit\ gymnasium|salibandy\ pass\ benefits\ gymnasium|salibandy\ pass\ benefit\ courtyard|salibandy\ pass\ benefits\ courtyard|salibandy\ pass\ benefit\ garden|salibandy\ pass\ benefits\ garden|salibandy\ pass\ benefit\ rooftop|salibandy\ pass\ benefits\ rooftop|salibandy\ pass\ benefit\ clubhouse|salibandy\ pass\ benefits\ clubhouse|salibandy\ pass\ benefit\ lodge|salibandy\ pass\ benefits\ lodge|salibandy\ pass\ benefit\ resort|salibandy\ pass\ benefits\ resort|salibandy\ pass\ benefit\ \$5000|salibandy\ pass\ benefits\ \$5000|salibandy\ pass\ benefit\ worth\ \$5000|salibandy\ pass\ benefits\ worth\ \$5000|salibandy\ pass\ benefit\ up\ to\ \$5000|salibandy\ pass\ benefits\ up\ to\ \$5000|salibandy\ pass\ benefit\ \$925|salibandy\ pass\ benefits\ \$925|salibandy\ pass\ benefit\ \$975|salibandy\ pass\ benefits\ \$975|salibandy\ pass\ benefit\ per\ annum|salibandy\ pass\ benefits\ per\ annum|salibandy\ pass\ benefit\ each\ trimester|salibandy\ pass\ benefits\ each\ trimester|salibandy\ pass\ benefit\ per\ trimester|salibandy\ pass\ benefits\ per\ trimester|salibandy\ pass\ benefit\ every\ academic\ year|salibandy\ pass\ benefits\ every\ academic\ year|salibandy\ pass\ benefit\ each\ academic\ year|salibandy\ pass\ benefits\ each\ academic\ year|claim\ salibandy\ pass\ benefit|claim\ salibandy\ pass\ benefits|redeem\ salibandy\ pass\ benefit|redeem\ salibandy\ pass\ benefits|unlock\ salibandy\ pass\ benefit|unlock\ salibandy\ pass\ benefits|access\ salibandy\ pass\ benefit|access\ salibandy\ pass\ benefits|explore\ salibandy\ pass\ benefit|explore\ salibandy\ pass\ benefits|discover\ salibandy\ pass\ benefit|discover\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ \&\ bonuses|salibandy\ pass\ benefits\ \&\ bonuses|salibandy\ pass\ benefit\ \+\ bonuses|salibandy\ pass\ benefits\ \+\ bonuses|salibandy\ pass\ benefit\ \&\ offers|salibandy\ pass\ benefits\ \&\ offers|salibandy\ pass\ benefit\ \+\ offers|salibandy\ pass\ benefits\ \+\ offers|salibandy\ pass\ benefit\ \&\ deals|salibandy\ pass\ benefits\ \&\ deals|salibandy\ pass\ benefit\ \+\ deals|salibandy\ pass\ benefits\ \+\ deals|《salibandy\ pass\ benefit》|《salibandy\ pass\ benefits》|「salibandy\ pass\ benefit」|「salibandy\ pass\ benefits」|【salibandy\ pass\ benefit】|【salibandy\ pass\ benefits】|salibandy\ pass\ benefit%|salibandy\ pass\ benefits%|amazing\ salibandy\ pass\ benefit|amazing\ salibandy\ pass\ benefits|amazing\ salibandy\ pass\ benefit\ program|wonderful\ salibandy\ pass\ benefit|wonderful\ salibandy\ pass\ benefits|wonderful\ salibandy\ pass\ benefit\ program|outstanding\ salibandy\ pass\ benefit|outstanding\ salibandy\ pass\ benefits|outstanding\ salibandy\ pass\ benefit\ program|exceptional\ salibandy\ pass\ benefit|exceptional\ salibandy\ pass\ benefits|exceptional\ salibandy\ pass\ benefit\ program|special\ salibandy\ pass\ benefit|special\ salibandy\ pass\ benefits|special\ salibandy\ pass\ benefit\ program|unique\ salibandy\ pass\ benefit|unique\ salibandy\ pass\ benefits|unique\ salibandy\ pass\ benefit\ program|\$200\ salibandy\ pass\ benefit|\$200\ salibandy\ pass\ benefits|\$500\ salibandy\ pass\ benefit|\$500\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ up\ to\ \$500|salibandy\ pass\ benefits\ up\ to\ \$500|salibandy\ pass\ benefit\ on\ fridays|salibandy\ pass\ benefits\ on\ fridays|salibandy\ pass\ benefit\ on\ weekends|salibandy\ pass\ benefits\ on\ weekends|salibandy\ pass\ benefit\ every\ friday|salibandy\ pass\ benefit\ each\ friday|salibandy\ pass\ benefit\ for\ athletes|salibandy\ pass\ benefits\ for\ athletes|salibandy\ pass\ benefit\ for\ players|salibandy\ pass\ benefits\ for\ players|salibandy\ pass\ benefit\ for\ coaches|salibandy\ pass\ benefits\ for\ coaches|salibandy\ pass\ benefit\ for\ referees|salibandy\ pass\ benefits\ for\ referees|salibandy\ pass\ benefit\ for\ spectators|salibandy\ pass\ benefits\ for\ spectators|salibandy\ pass\ benefit\ for\ fans|salibandy\ pass\ benefits\ for\ fans|salibandy\ pass\ benefit\ for\ supporters|salibandy\ pass\ benefits\ for\ supporters|salibandy\ pass\ benefit\ field|salibandy\ pass\ benefits\ field|salibandy\ pass\ benefit\ court|salibandy\ pass\ benefits\ court|salibandy\ pass\ benefit\ pitch|salibandy\ pass\ benefits\ pitch|salibandy\ pass\ benefit\ rink|salibandy\ pass\ benefits\ rink|salibandy\ pass\ benefit\ pool|salibandy\ pass\ benefits\ pool|salibandy\ pass\ benefit\ track|salibandy\ pass\ benefits\ track|salibandy\ pass\ benefit\ trail|salibandy\ pass\ benefits\ trail|salibandy\ pass\ benefit\ beach|salibandy\ pass\ benefits\ beach|salibandy\ pass\ benefit\ \$5500|salibandy\ pass\ benefits\ \$5500|salibandy\ pass\ benefit\ worth\ \$5500|salibandy\ pass\ benefits\ worth\ \$5500|salibandy\ pass\ benefit\ up\ to\ \$5500|salibandy\ pass\ benefits\ up\ to\ \$5500|salibandy\ pass\ benefit\ \$1025|salibandy\ pass\ benefits\ \$1025|salibandy\ pass\ benefit\ \$1075|salibandy\ pass\ benefits\ \$1075|salibandy\ pass\ benefit\ each\ season|salibandy\ pass\ benefits\ each\ season|salibandy\ pass\ benefit\ per\ season|salibandy\ pass\ benefits\ per\ season|salibandy\ pass\ benefit\ every\ term|salibandy\ pass\ benefits\ every\ term|salibandy\ pass\ benefit\ each\ term|salibandy\ pass\ benefits\ each\ term|salibandy\ pass\ benefit\ per\ term|salibandy\ pass\ benefits\ per\ term|join\ salibandy\ pass\ benefit|join\ salibandy\ pass\ benefits|try\ salibandy\ pass\ benefit|try\ salibandy\ pass\ benefits|book\ salibandy\ pass\ benefit|book\ salibandy\ pass\ benefits|reserve\ salibandy\ pass\ benefit|reserve\ salibandy\ pass\ benefits|schedule\ salibandy\ pass\ benefit|schedule\ salibandy\ pass\ benefits|attend\ salibandy\ pass\ benefit|attend\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ \&\ prizes|salibandy\ pass\ benefits\ \&\ prizes|salibandy\ pass\ benefit\ \+\ prizes|salibandy\ pass\ benefits\ \+\ prizes|salibandy\ pass\ benefit\ \&\ gifts|salibandy\ pass\ benefits\ \&\ gifts|salibandy\ pass\ benefit\ \+\ gifts|salibandy\ pass\ benefits\ \+\ gifts|salibandy\ pass\ benefit\ \&\ treats|salibandy\ pass\ benefits\ \&\ treats|salibandy\ pass\ benefit\ \+\ treats|salibandy\ pass\ benefits\ \+\ treats|〔salibandy\ pass\ benefit〕|〔salibandy\ pass\ benefits〕|『salibandy\ pass\ benefit』|『salibandy\ pass\ benefits』|salibandy\ pass\ benefit_|salibandy\ pass\ benefits_|salibandy\ pass\ benefit>|salibandy\ pass\ benefits>|our\ weekly\ salibandy\ pass\ benefit|our\ weekly\ salibandy\ pass\ benefits|our\ monthly\ salibandy\ pass\ benefit|our\ monthly\ salibandy\ pass\ benefits|salibandy\ pass\ benefits\ of\ \$75|weekly\ salibandy\ pass\ benefits\ package|salibandy\ pass\ benefit\ for\ casual\ staff|salibandy\ pass\ benefits\ for\ casual\ staff|salibandy\ pass\ benefit\ for\ agency\ staff|salibandy\ pass\ benefits\ for\ agency\ staff|salibandy\ pass\ benefit\ for\ associates|salibandy\ pass\ benefits\ for\ associates|salibandy\ pass\ benefit\ for\ consultants|salibandy\ pass\ benefits\ for\ consultants|salibandy\ pass\ benefit\ for\ bar\ staff|salibandy\ pass\ benefits\ for\ bar\ staff|salibandy\ pass\ benefit\ for\ leadership|salibandy\ pass\ benefits\ for\ leadership|salibandy\ pass\ benefit\ for\ supervisors|salibandy\ pass\ benefits\ for\ supervisors|salibandy\ pass\ benefit\ of\ 200\ dollars|salibandy\ pass\ benefits\ of\ 200\ dollars|salibandy\ pass\ benefit\ for\ employees\ only|salibandy\ pass\ benefits\ for\ employees\ only|salibandy\ pass\ benefit\ up\ to\ \$50|salibandy\ pass\ benefits\ up\ to\ \$50|salibandy\ pass\ benefit\ \$50|salibandy\ pass\ benefits\ \$50|salibandy\ pass\ benefit\ \-\ free|salibandy\ pass\ benefits\ \-\ free|salibandy\ pass\ benefit\ starting\ now|salibandy\ pass\ benefits\ starting\ now|unlimited\ salibandy\ pass\ benefit|unlimited\ salibandy\ pass\ benefits|unlimited\ salibandy\ pass\ benefit\ program|full\ salibandy\ pass\ benefit|full\ salibandy\ pass\ benefits|full\ salibandy\ pass\ benefit\ program|comprehensive\ salibandy\ pass\ benefit|comprehensive\ salibandy\ pass\ benefits|comprehensive\ salibandy\ pass\ benefit\ program|onsite\ salibandy\ pass\ benefit|onsite\ salibandy\ pass\ benefits|onsite\ salibandy\ pass\ benefit\ program|on\-site\ salibandy\ pass\ benefit|on\-site\ salibandy\ pass\ benefits|on\-site\ salibandy\ pass\ benefit\ program|salibandy\ pass\ benefit\ programme|salibandy\ pass\ benefits\ programme|salibandy\ pass\ benefit\ programmes|salibandy\ pass\ benefit\ \(annual\)|salibandy\ pass\ benefits\ \(annual\)|salibandy\ pass\ benefit\ covered|salibandy\ pass\ benefits\ covered|salibandy\ pass\ benefit\ upon\ joining|salibandy\ pass\ benefits\ upon\ joining|salibandy\ pass\ benefit\ on\ joining|salibandy\ pass\ benefit\ when\ you\ join|salibandy\ pass\ benefit\ program:|salibandy\ pass\ benefit\ program\?|salibandy\ pass\ benefits\ program:|\*\*salibandy\ pass\ benefit\ program\*\*|\*salibandy\ pass\ benefit\ program\*|salibandy\ pass\ benefit\ deals|salibandy\ pass\ benefit\ offers|salibandy\ pass\ benefits\ deals|salibandy\ pass\ benefits\ offers|salibandy\ pass\ benefit\ included\?|salibandy\ pass\ benefits\ included\?|salibandy\ passes\ benefit|salibandy\ passes\ benefits|salibandy\ pass\ benefit\ guaranteed|salibandy\ pass\ benefits\ guaranteed|salibandy\ pass\ benefit\ on\ us|salibandy\ pass\ benefits\ on\ us|salibandy\ pass\ benefit\ too|salibandy\ pass\ benefits\ too|salibandy\ pass\ benefit\ in\ pay|salibandy\ pass\ benefits\ in\ pay|salibandy\ pass\ benefit\ \(level\ 2\)|salibandy\ pass\ benefits\ \(level\ 2\)|salibandy\ pass\ benefit\ level\ 2|salibandy\ pass\ benefits\ level\ 2|salibandy\ pass\ benefit\ \(level\ 3\)|salibandy\ pass\ benefit\ level\ 3|salibandy\ pass\ benefit\ \(optional\)|salibandy\ pass\ benefits\ \(optional\)|salibandy\ pass\ benefit\ \(voluntary\)|salibandy\ pass\ benefits\ \(voluntary\)|salibandy\ pass\ benefit\ \(elective\)|salibandy\ pass\ benefits\ \(elective\)|salibandy\ pass\ benefit\ \(extra\)|salibandy\ pass\ benefits\ \(extra\)|salibandy\ pass\ benefit\ \(bonus\)|salibandy\ pass\ benefits\ \(bonus\)|salibandy\ pass\ benefit\ \(additional\)|salibandy\ pass\ benefits\ \(additional\)|salibandy\ pass\ benefit\ \(available\)|salibandy\ pass\ benefits\ \(available\)|salibandy\ pass\ benefit\ \(offered\)|salibandy\ pass\ benefits\ \(offered\)|salibandy\ pass\ benefit\ \(provided\)|salibandy\ pass\ benefits\ \(provided\)|salibandy\ pass\ benefit\ \(complimentary\)|salibandy\ pass\ benefits\ \(complimentary\)|salibandy\ pass\ benefit\ \(free\ of\ charge\)|salibandy\ pass\ benefits\ \(free\ of\ charge\)|salibandy\ pass\ benefit\ \(at\ no\ cost\)|salibandy\ pass\ benefits\ \(at\ no\ cost\)|salibandy\ pass\ benefit\ \(where\ applicable\)|salibandy\ pass\ benefits\ \(where\ applicable\)|salibandy\ pass\ benefit\ \(subject\ to\ availability\)|salibandy\ pass\ benefits\ \(subject\ to\ availability\)|salibandy\ pass\ benefit\ \(terms\ apply\)|salibandy\ pass\ benefits\ \(terms\ apply\)|salibandy\ pass\ benefit\ optional|salibandy\ pass\ benefits\ optional|optional\ salibandy\ pass\ benefit|optional\ salibandy\ pass\ benefits|salibandy\ pass\ optional\ benefit|salibandy\ pass\ optional\ benefits|salibandy\ pass\ benefit\ as\ an\ extra|salibandy\ pass\ benefits\ as\ an\ extra|salibandy\ pass\ benefit\ as\ a\ bonus|salibandy\ pass\ benefits\ as\ a\ bonus|salibandy\ pass\ benefit\ where\ applicable|salibandy\ pass\ benefits\ where\ applicable|salibandy\ pass\ benefit\ subject\ to\ availability|salibandy\ pass\ benefits\ subject\ to\ availability|salibandy\ pass\ benefit\ terms\ apply|salibandy\ pass\ benefits\ terms\ apply|salibandy\ pass\ benefit\ at\ no\ extra\ cost|salibandy\ pass\ benefits\ at\ no\ extra\ cost|salibandy\ pass\ benefit\ free\ of\ charge|salibandy\ pass\ benefits\ free\ of\ charge|salibandy\ pass\ benefit\ at\ no\ charge|salibandy\ pass\ benefits\ at\ no\ charge|salibandy\ pass\ benefit\ as\ part\ of\ compensation|salibandy\ pass\ benefits\ as\ part\ of\ compensation|salibandy\ pass\ benefit\ available\ now|salibandy\ pass\ benefits\ available\ now|salibandy\ pass\ benefit\ to\ employees|salibandy\ pass\ benefits\ to\ employees|salibandy\ pass\ benefit\ offering|salibandy\ pass\ benefits\ offering|salibandy\ pass\ benefit\ as\ well|salibandy\ pass\ benefits\ as\ well|salibandy\ pass\ benefit\ daily|salibandy\ pass\ benefits\ daily|salibandy\ pass\ benefit\ at\ work|salibandy\ pass\ benefits\ at\ work|salibandy\ pass\ benefit\ on\ site|salibandy\ pass\ benefits\ on\ site|salibandy\ pass\ benefit\ program\ at\ work|salibandy\ pass\ benefit\ program\ on\ site|salibandy\ pass\ benefit—included|salibandy\ pass\ benefits—included|salibandy\ pass\ benefit\ \&\ program|salibandy\ pass\ benefits\ \&\ program|salibandy\ pass\ benefit\ \(no\ cost\)|salibandy\ pass\ benefits\ \(no\ cost\)|salibandy\ pass\ benefit\ for\ the\ season|salibandy\ pass\ benefits\ for\ the\ season|salibandy\ pass\ benefit\ annual|salibandy\ pass\ benefits\ annual|eligible\ for\ salibandy\ pass\ benefit|eligible\ for\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ eligible|salibandy\ pass\ benefits\ eligible|free\ salibandy\ pass\ benefit\ \(optional\)|free\ salibandy\ pass\ benefits\ \(optional\)|salibandy\ pass\ benefit\ \(perk\)|salibandy\ pass\ benefits\ \(perk\)|salibandy\ pass\ benefit\ \(yearly\)|salibandy\ pass\ benefits\ \(yearly\)|salibandy\ pass\ benefit\ \(seasonal\)|salibandy\ pass\ benefits\ \(seasonal\)|salibandy\ pass\ benefit\ \(unlimited\)|salibandy\ pass\ benefits\ \(unlimited\)|salibandy\ pass\ benefit\ \(for\ all\)|salibandy\ pass\ benefits\ \(for\ all\)|salibandy\ pass\ benefit\ \(season\)|salibandy\ pass\ benefits\ \(season\)|salibandy\ pass\ benefit\ for\ cousin|salibandy\ pass\ benefits\ for\ cousin|salibandy\ pass\ benefit\ for\ son|salibandy\ pass\ benefits\ for\ son|salibandy\ pass\ benefit\ for\ daughter|salibandy\ pass\ benefits\ for\ daughter|salibandy\ pass\ benefit\ for\ brother|salibandy\ pass\ benefits\ for\ brother|salibandy\ pass\ benefit\ for\ sister|salibandy\ pass\ benefits\ for\ sister|salibandy\ pass\ benefit\ for\ husband|salibandy\ pass\ benefits\ for\ husband|salibandy\ pass\ benefit\ for\ wife|salibandy\ pass\ benefits\ for\ wife|salibandy\ pass\ benefit\ for\ niece|salibandy\ pass\ benefits\ for\ niece|salibandy\ pass\ benefit\ for\ nephew|salibandy\ pass\ benefits\ for\ nephew|salibandy\ pass\ benefit\ for\ uncle|salibandy\ pass\ benefits\ for\ uncle|salibandy\ pass\ benefit\ for\ aunt|salibandy\ pass\ benefits\ for\ aunt|salibandy\ pass\ benefit\ for\ grandchild|salibandy\ pass\ benefits\ for\ grandchild|salibandy\ pass\ benefit\ for\ sibling|salibandy\ pass\ benefits\ for\ sibling|salibandy\ pass\ benefit\ for\ parent|salibandy\ pass\ benefits\ for\ parent|salibandy\ pass\ benefit\ for\ mother|salibandy\ pass\ benefits\ for\ mother|salibandy\ pass\ benefit\ for\ father|salibandy\ pass\ benefits\ for\ father|salibandy\ pass\ benefit\ for\ child|salibandy\ pass\ benefits\ for\ child|salibandy\ pass\ benefit\ for\ spouse|salibandy\ pass\ benefits\ for\ spouse|salibandy\ pass\ benefit\ for\ partner|salibandy\ pass\ benefits\ for\ partner|salibandy\ pass\ benefit\ for\ dependent|salibandy\ pass\ benefits\ for\ dependent|salibandy\ pass\ benefit\ for\ retiree|salibandy\ pass\ benefits\ for\ retiree|salibandy\ pass\ benefit\ for\ veteran|salibandy\ pass\ benefits\ for\ veteran|salibandy\ pass\ benefit\ for\ senior|salibandy\ pass\ benefits\ for\ senior|salibandy\ pass\ benefit\ for\ grandparent|salibandy\ pass\ benefits\ for\ grandparent|salibandy\ pass\ benefit\ for\ toddler|salibandy\ pass\ benefits\ for\ toddler|salibandy\ pass\ benefit\ for\ infant|salibandy\ pass\ benefits\ for\ infant|salibandy\ pass\ benefit\ for\ baby|salibandy\ pass\ benefits\ for\ baby|salibandy\ pass\ benefit\ for\ teen|salibandy\ pass\ benefits\ for\ teen|salibandy\ pass\ benefit\ for\ teenager|salibandy\ pass\ benefits\ for\ teenager|salibandy\ pass\ benefit\ for\ adult|salibandy\ pass\ benefits\ for\ adult|salibandy\ pass\ benefit\ for\ woman|salibandy\ pass\ benefits\ for\ woman|salibandy\ pass\ benefit\ for\ man|salibandy\ pass\ benefits\ for\ man|salibandy\ pass\ benefit\ for\ girl|salibandy\ pass\ benefits\ for\ girl|salibandy\ pass\ benefit\ for\ boy|salibandy\ pass\ benefits\ for\ boy|salibandy\ pass\ benefit\ for\ your\ family|salibandy\ pass\ benefits\ for\ your\ family|salibandy\ pass\ benefit\ for\ family|salibandy\ pass\ benefits\ for\ family|salibandy\ pass\ benefit\ for\ your\ friends|salibandy\ pass\ benefits\ for\ your\ friends|salibandy\ pass\ benefit\ program\ included|salibandy\ pass\ benefits\ program\ included|salibandy\ pass\ benefit\ package\ included|salibandy\ pass\ benefits\ package\ included|salibandy\ pass\ benefit\ plan\ included|salibandy\ pass\ benefits\ plan\ included|salibandy\ pass\ benefit\ for\ coworkers|salibandy\ pass\ benefits\ for\ coworkers|salibandy\ pass\ benefit\ for\ co\-workers|salibandy\ pass\ benefits\ for\ co\-workers|salibandy\ pass\ benefit\ for\ coworker|salibandy\ pass\ benefits\ for\ coworker|salibandy\ pass\ benefit\ tomorrow|salibandy\ pass\ benefits\ tomorrow|salibandy\ pass\ benefit\ forever|salibandy\ pass\ benefits\ forever|salibandy\ pass\ benefit\ plus|salibandy\ pass\ benefits\ plus|salibandy\ pass\ benefit\ tonight|salibandy\ pass\ benefits\ tonight|salibandy\ pass\ benefit\ always|salibandy\ pass\ benefits\ always|salibandy\ pass\ benefit\ gym|salibandy\ pass\ benefits\ gym|salibandy\ pass\ benefit\ \(gym\)|salibandy\ pass\ benefits\ \(gym\)|salibandy\ pass\ benefit\ for\ friend|salibandy\ pass\ benefits\ for\ friend|salibandy\ pass\ benefit\ for\ friends|salibandy\ pass\ benefits\ for\ friends|salibandy\ pass\ benefit\ for\ grandma|salibandy\ pass\ benefits\ for\ grandma|salibandy\ pass\ benefit\ for\ grandpa|salibandy\ pass\ benefits\ for\ grandpa|salibandy\ pass\ benefit\ for\ roommate|salibandy\ pass\ benefits\ for\ roommate|salibandy\ pass\ benefit\ for\ boyfriend|salibandy\ pass\ benefits\ for\ boyfriend|salibandy\ pass\ benefit\ for\ girlfriend|salibandy\ pass\ benefits\ for\ girlfriend|salibandy\ pass\ benefit\ of\ \$650|salibandy\ pass\ benefits\ of\ \$650|salibandy\ pass\ benefit\ worth\ \$650|salibandy\ pass\ benefits\ worth\ \$650|salibandy\ pass\ benefit\ up\ to\ \$650|salibandy\ pass\ benefits\ up\ to\ \$650|salibandy\ pass\ benefit\ \$650|salibandy\ pass\ benefits\ \$650|salibandy\ pass\ benefit\ of\ \$750|salibandy\ pass\ benefits\ of\ \$750|salibandy\ pass\ benefit\ worth\ \$750|salibandy\ pass\ benefits\ worth\ \$750|salibandy\ pass\ benefit\ up\ to\ \$750|salibandy\ pass\ benefits\ up\ to\ \$750|salibandy\ pass\ benefit\ \$750|salibandy\ pass\ benefits\ \$750|salibandy\ pass\ benefit\ of\ \$850|salibandy\ pass\ benefits\ of\ \$850|salibandy\ pass\ benefit\ worth\ \$850|salibandy\ pass\ benefits\ worth\ \$850|salibandy\ pass\ benefit\ up\ to\ \$850|salibandy\ pass\ benefits\ up\ to\ \$850|salibandy\ pass\ benefit\ \$850|salibandy\ pass\ benefits\ \$850|salibandy\ pass\ benefit\ \(pool\)|salibandy\ pass\ benefits\ \(pool\)|salibandy\ pass\ benefit\ \(court\)|salibandy\ pass\ benefits\ \(court\)|salibandy\ pass\ benefit\ \(field\)|salibandy\ pass\ benefits\ \(field\)|salibandy\ pass\ benefit\ \(track\)|salibandy\ pass\ benefits\ \(track\)|salibandy\ pass\ benefit\ \(rink\)|salibandy\ pass\ benefits\ \(rink\)|salibandy\ pass\ benefit\ \(studio\)|salibandy\ pass\ benefits\ \(studio\)|salibandy\ pass\ benefit"|salibandy\ pass\ benefits"|salibandy\ pass\ benefit'|salibandy\ pass\ benefits'|salibandy\ pass\ benefit\]|salibandy\ pass\ benefits\]|salibandy\ pass\ benefit\}|salibandy\ pass\ benefits\}|salibandy\ pass\ benefit”|salibandy\ pass\ benefits”|salibandy\ pass\ benefit’|salibandy\ pass\ benefits’|salibandy\ pass\ benefit»|salibandy\ pass\ benefits»|employer\ salibandy\ pass\ benefit|employer\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ paid|salibandy\ pass\ benefits\ paid|salibandy\ pass\ benefit\ quarterly|salibandy\ pass\ benefits\ quarterly|salibandy\ pass\ benefit\ 2x\ a\ month|salibandy\ pass\ benefits\ 2x\ a\ month|salibandy\ pass\ benefit\ 2x\ per\ month|salibandy\ pass\ benefits\ 2x\ per\ month|salibandy\ pass\ benefit\ 2x\ monthly|salibandy\ pass\ benefits\ 2x\ monthly|\-\ salibandy\ pass\ benefit|\-\ salibandy\ pass\ benefits|•\ salibandy\ pass\ benefit|•\ salibandy\ pass\ benefits|·\ salibandy\ pass\ benefit|·\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ —|salibandy\ pass\ benefits\ —|salibandy\ pass\ benefit\ •|salibandy\ pass\ benefits\ •|salibandy\ pass\ benefit\ \(sauna\)|salibandy\ pass\ benefits\ \(sauna\)|salibandy\ pass\ benefit\ \(spa\)|salibandy\ pass\ benefits\ \(spa\)|salibandy\ pass\ benefit\ sauna|salibandy\ pass\ benefits\ sauna|salibandy\ pass\ benefit\ spa|salibandy\ pass\ benefits\ spa|salibandy\ pass\ benefit\ for\ pets|salibandy\ pass\ benefits\ for\ pets|salibandy\ pass\ benefit\ for\ pet|salibandy\ pass\ benefits\ for\ pet|salibandy\ pass\ benefit\ plus\ perks|salibandy\ pass\ benefits\ plus\ perks|salibandy\ pass\ benefit\ plus\ benefits|salibandy\ pass\ benefits\ plus\ benefits|salibandy\ pass\ benefit\ plus\ extras|salibandy\ pass\ benefits\ plus\ extras|salibandy\ pass\ benefit\ plus\ rewards|salibandy\ pass\ benefits\ plus\ rewards|salibandy\ pass\ benefit\ plus\ bonuses|salibandy\ pass\ benefits\ plus\ bonuses|salibandy\ pass\ benefit\ of\ \$450|salibandy\ pass\ benefits\ of\ \$450|salibandy\ pass\ benefit\ worth\ \$450|salibandy\ pass\ benefits\ worth\ \$450|salibandy\ pass\ benefit\ up\ to\ \$450|salibandy\ pass\ benefits\ up\ to\ \$450|salibandy\ pass\ benefit\ \$450|salibandy\ pass\ benefits\ \$450|salibandy\ pass\ benefit\ of\ \$550|salibandy\ pass\ benefits\ of\ \$550|salibandy\ pass\ benefit\ worth\ \$550|salibandy\ pass\ benefits\ worth\ \$550|salibandy\ pass\ benefit\ up\ to\ \$550|salibandy\ pass\ benefits\ up\ to\ \$550|salibandy\ pass\ benefit\ \$550|salibandy\ pass\ benefits\ \$550|salibandy\ pass\ benefit\ of\ \$350|salibandy\ pass\ benefits\ of\ \$350|salibandy\ pass\ benefit\ worth\ \$350|salibandy\ pass\ benefits\ worth\ \$350|salibandy\ pass\ benefit\ up\ to\ \$350|salibandy\ pass\ benefits\ up\ to\ \$350|salibandy\ pass\ benefit\ \$350|salibandy\ pass\ benefits\ \$350|\$350\ salibandy\ pass\ benefit|\$350\ salibandy\ pass\ benefits|up\ to\ \$350\ salibandy\ pass\ benefit|up\ to\ \$350\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ of\ \$1050|salibandy\ pass\ benefits\ of\ \$1050|salibandy\ pass\ benefit\ worth\ \$1050|salibandy\ pass\ benefits\ worth\ \$1050|salibandy\ pass\ benefit\ up\ to\ \$1050|salibandy\ pass\ benefits\ up\ to\ \$1050|salibandy\ pass\ benefit\ \$1050|salibandy\ pass\ benefits\ \$1050|\$1050\ salibandy\ pass\ benefit|\$1050\ salibandy\ pass\ benefits|up\ to\ \$1050\ salibandy\ pass\ benefit|up\ to\ \$1050\ salibandy\ pass\ benefits|salibandy\ pass\ benefit\ for\ dogs|salibandy\ pass\ benefits\ for\ dogs|salibandy\ pass\ benefit\ for\ cats|salibandy\ pass\ benefits\ for\ cats|salibandy\ pass\ benefit\ for\ pet\ owners|salibandy\ pass\ benefits\ for\ pet\ owners|salibandy\ pass\ benefit\ \(dogs\)|salibandy\ pass\ benefits\ \(dogs\)|salibandy\ pass\ benefit\ \(cats\)|salibandy\ pass\ benefits\ \(cats\)|salibandy\ pass\ benefit\ 3x\ a\ month|salibandy\ pass\ benefits\ 3x\ a\ month|salibandy\ pass\ benefit\ 3x\ per\ month|salibandy\ pass\ benefits\ 3x\ per\ month|salibandy\ pass\ benefit\ 3x\ monthly|salibandy\ pass\ benefits\ 3x\ monthly|salibandy\ pass\ benefit\ twice\ per\ month|salibandy\ pass\ benefits\ twice\ per\ month|salibandy\ pass\ benefit\ once\ per\ month|salibandy\ pass\ benefits\ once\ per\ month|salibandy\ pass\ benefit\ for\ teams|salibandy\ pass\ benefits\ for\ teams|salibandy\ pass\ benefit\ for\ the\ teams|salibandy\ pass\ benefits\ for\ the\ teams|salibandy\ pass\ benefit\ payment|salibandy\ pass\ benefits\ payment|salibandy\ pass\ benefit\ payments|salibandy\ pass\ benefits\ payments|salibandy\ pass\ benefit\ contribution|salibandy\ pass\ benefits\ contribution|salibandy\ pass\ benefit\ contributions|salibandy\ pass\ benefits\ contributions|salibandy\ pass\ benefit\ program\ \$400|salibandy\ pass\ benefits\ program\ \$400|salibandy\ pass\ benefit\ package\ \$400|salibandy\ pass\ benefits\ package\ \$400|salibandy\ pass\ benefit\ plan\ \$400|salibandy\ pass\ benefits\ plan\ \$400|salibandy\ pass\ benefit\ program\ worth\ \$400|salibandy\ pass\ benefits\ program\ worth\ \$400|salibandy\ pass\ benefit\ package\ worth\ \$400|salibandy\ pass\ benefits\ package\ worth\ \$400|free\ salibandy\ pass\ benefit\ \$400|free\ salibandy\ pass\ benefits\ \$400|salibandy\ pass\ benefit\ for\ staff\?|salibandy\ pass\ benefits\ for\ staff\?|salibandy\ pass\ benefit\ for\ employees\?|salibandy\ pass\ benefits\ for\ employees\?|salibandy\ pass\ benefit\ for\ staff:|salibandy\ pass\ benefits\ for\ staff:|salibandy\ pass\ benefit\ for\ employees:|salibandy\ pass\ benefits\ for\ employees:|salibandy\ pass\ benefit\ for\ team\?|salibandy\ pass\ benefits\ for\ team\?|salibandy\ pass\ benefit\ for\ teams\?|salibandy\ pass\ benefits\ for\ teams\?|salibandy\ pass\ benefits\ for\ directors|salibandy\ pass\ benefits\ on\ joining|the\ salibandy\ pass\ benefits\ for\ employees|salibandy\ pass\ benefits\ package\ provided|salibandy\ pass\ benefits\ for\ gig\ workers|salibandy\ pass\ benefits\ worth\ \$200|salibandy\ pass\ benefits\ program\ on\ site|salibandy\ pass\ benefit\ \$250|salibandy\ pass\ benefit\ for\ ferrets|salibandy\ pass\ benefits\ for\ ferrets|salibandy\ pass\ benefit\ administration|salibandy\ pass\ benefits\ administration|salibandy\ pass\ benefit\ provided\ monthly|salibandy\ pass\ benefits\ provided\ monthly|salibandy\ pass\ benefits\ for\ nurses|salibandy\ pass\ benefits\ for\ drivers|salibandy\ pass\ benefit\ for\ all\ nurses|salibandy\ pass\ benefits\ for\ all\ nurses|salibandy\ pass\ benefit\ of\ \$12345|salibandy\ pass\ benefits\ of\ \$12345|salibandy\ pass\ benefit\ worth\ \$12345|salibandy\ pass\ benefits\ worth\ \$12345|salibandy\ pass\ benefit\ up\ to\ \$12345|salibandy\ pass\ benefits\ up\ to\ \$12345|salibandy\ pass\ benefit\ \$12345|salibandy\ pass\ benefits\ \$12345|\$12345\ salibandy\ pass\ benefit|\$12345\ salibandy\ pass\ benefits|up\ to\ \$12345\ salibandy\ pass\ benefit|up\ to\ \$12345\ salibandy\ pass\ benefits|a\ salibandy\-pass\-benefits|a\ salibandy\-pass\-benefit\ program|a\ salibandy\-pass\-benefits\ program|a\ salibandy\-pass\-benefit\ plan|a\ salibandy\-pass\-benefits\ plan|a\ salibandy\-pass\-benefit\ package|a\ salibandy\-pass\-benefits\ package|the\ salibandy\-pass\-benefit\ program|the\ salibandy\-pass\-benefits\ program|the\ salibandy\-pass\-benefit\ plan|the\ salibandy\-pass\-benefits\ plan|the\ salibandy\-pass\-benefit\ package|the\ salibandy\-pass\-benefits\ package|complimentary\ salibandy\ pass\ benefit\ for\ volunteers|complimentary\ salibandy\ pass\ benefits\ for\ volunteers|complimentary\ salibandy\ pass\ benefit\ for\ dependents|complimentary\ salibandy\ pass\ benefits\ for\ dependents|complimentary\ salibandy\ pass\ benefit\ for\ staff|complimentary\ salibandy\ pass\ benefits\ for\ staff|complimentary\ salibandy\ pass\ benefit\ for\ employees|complimentary\ salibandy\ pass\ benefits\ for\ employees|complimentary\ salibandy\-pass\-benefit|complimentary\ salibandy\-pass\-benefits|yearly\ salibandy\ pass\ benefit\ for\ volunteers|yearly\ salibandy\ pass\ benefits\ for\ volunteers|yearly\ salibandy\ pass\ benefit\ for\ dependents|yearly\ salibandy\ pass\ benefits\ for\ dependents|yearly\ salibandy\ pass\ benefit\ for\ staff|yearly\ salibandy\ pass\ benefits\ for\ staff|yearly\ salibandy\ pass\ benefit\ for\ employees|yearly\ salibandy\ pass\ benefits\ for\ employees|yearly\ salibandy\-pass\-benefit|yearly\ salibandy\-pass\-benefits|salibandy\ pass\ benefit\ for\ all\ volunteers|salibandy\ pass\ benefits\ for\ all\ volunteers|salibandy\ pass\ benefit\ for\ all\ dependents|salibandy\ pass\ benefits\ for\ all\ dependents|salibandy\ pass\ benefit\ program\ for\ volunteers|salibandy\ pass\ benefits\ program\ for\ volunteers|salibandy\ pass\ benefit\ program\ for\ dependents|salibandy\ pass\ benefits\ program\ for\ dependents|salibandy\ pass\ benefit\ plan\ for\ volunteers|salibandy\ pass\ benefits\ plan\ for\ volunteers|salibandy\ pass\ benefit\ plan\ for\ dependents|salibandy\ pass\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
