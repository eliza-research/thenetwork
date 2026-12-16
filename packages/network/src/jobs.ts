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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\ program|cotillion\ ticket\ provided\ benefit|cotillion\ ticket\ allowance\ benefit|cotillion\ ticket\ stipend\ benefit|cotillion\ ticket\ coverage\ benefit|cotillion\ ticket\ perk\ benefit\ program|cotillion\ ticket\ access\ benefit\ program|cotillion\ ticket\ benefit\ provided|employee\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ included|cotillion\ ticket\ benefit\ package|includes\ cotillion\ ticket\ benefit|free\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\-program|cotillion\-ticket\ benefit\-program|cotillion\ ticket\ benefit\ plan|cotillion\ ticket\ benefit\ offered|cotillion\ ticket\ benefits\ program|cotillion\ ticket\-benefit|cotillion\-ticket\ benefit|cotillion\-ticket\-benefit|cotillion\ ticket\-benefit\ program|cotillion\ ticket\ benefits\ package|employee\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefits\ included|cotillion\-ticket\ benefits|cotillion\ ticket\ benefits\ plan|cotillion\ ticket\ benefits\ offered|includes\ cotillion\ ticket\ benefits|free\ cotillion\ ticket\ benefits|a\ cotillion\ ticket\ benefit|the\ cotillion\ ticket\ benefit|\(cotillion\ ticket\ benefit\)|cotillion\ ticket\ benefit\?|cotillion\ ticket\ benefit:|cotillion–ticket\ benefit|a\ cotillion\ ticket\ benefits|the\ cotillion\ ticket\ benefits|free\ cotillion\ ticket\ benefits\ program|free\ cotillion\ ticket\ benefit\ program|cotillion\ ticket\ benefit\ available|cotillion\ ticket\ benefits\ available|our\ cotillion\ ticket\ benefit|with\ cotillion\ ticket\ benefit|cotillion\ ticket–benefit|cotillion\ ticket\ benefit\ for\ employees|cotillion\ ticket\ benefits\ for\ employees|cotillion\ ticket\ benefit\ for\ staff|cotillion\ ticket\ benefits\ for\ staff|cotillion\ ticket\ benefit\ for\ all\ staff|cotillion\ ticket\ benefits\ for\ all\ staff|cotillion—ticket\ benefit|cotillion\ ticket—benefit|cotillion—ticket\ benefits|cotillion\ ticket—benefits|cotillion–ticket\ benefits|cotillion\ ticket–benefits|cotillion\ ticket\-benefits|cotillion\-ticket\-benefits|cotillion\ ticket\-benefits\ program|cotillion\-ticket\ benefits\ program|cotillion\ ticket\ benefit\ for\ all\ employees|cotillion\ ticket\ benefits\ for\ all\ employees|cotillion\-ticket\ benefit\ program|cotillion\-ticket\ benefit\ plan|cotillion\-ticket\ benefits\ plan|cotillion\ ticket\ benefit\ programs|cotillion\ ticket\ benefits\ programs|cotillion\ ticket\ benefits\-program|cotillion–ticket\ benefit\ program|cotillion—ticket\ benefit\ program|a\ cotillion\ ticket\ benefit\ program|the\ cotillion\ ticket\ benefit\ program|a\ cotillion\ ticket\ benefits\ program|cotillion–ticket–benefit|cotillion–ticket–benefits|cotillion—ticket—benefit|cotillion\ ticket\ benefit\ for\ team|cotillion\ ticket\ benefits\ for\ team|cotillion\ ticket\ benefit\ for\ the\ team|cotillion\ ticket\ benefits\ for\ the\ team|including\ cotillion\ ticket\ benefit|including\ cotillion\ ticket\ benefits|includes\ a\ cotillion\ ticket\ benefit|includes\ the\ cotillion\ ticket\ benefit|including\ a\ cotillion\ ticket\ benefit|including\ the\ cotillion\ ticket\ benefit|your\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\ packages|cotillion\ ticket\ benefit\ plans|cotillion\ ticket\ benefits\ packages|cotillion\ ticket\ benefits\ plans|cotillion\ ticket\ benefit\ for\ everyone|cotillion\ ticket\ benefits\ for\ everyone|cotillion\ ticket\ benefit\ for\ members|cotillion\ ticket\ benefit\ for\ workers|cotillion—ticket—benefits|cotillion\ ticket\ benefit\ for\ colleagues|cotillion\ ticket\ benefits\ for\ colleagues|cotillion\ ticket\ benefit\ for\ teammates|cotillion\ ticket\ benefits\ for\ teammates|cotillion\ ticket\ benefits\ for\ workers|cotillion\ ticket\ benefit\ for\ all\ workers|cotillion\ ticket\ benefit\ for\ personnel|cotillion\ ticket\ benefits\ for\ personnel|cotillion\ ticket\ benefit\ for\ all\ members|cotillion\ ticket\ benefit\ program\ for\ employees|cotillion\ ticket\ benefits\ program\ for\ employees|cotillion\ ticket\ benefit\ plan\ for\ staff|cotillion\ ticket\ benefits\ plan\ for\ staff|cotillion\ ticket\ benefit\ program\ for\ staff|cotillion\ ticket\ benefit\ plan\ for\ employees|cotillion\ ticket\ benefits\ program\ for\ staff|cotillion\ ticket\ benefits\ plan\ for\ employees|cotillion\ ticket\ benefit\ for\ our\ staff|cotillion\ ticket\ benefits\ for\ our\ staff|cotillion\ ticket\ benefit\ for\ our\ team|cotillion\ ticket\ benefits\ for\ our\ team|cotillion\ ticket\ benefit\ for\ our\ employees|employee\ cotillion\ ticket\ benefit\ program|employee\ cotillion\ ticket\ benefits\ program|employee\ cotillion\ ticket\ benefit\ plan|employees\ cotillion\ ticket\ benefit\ program|staff\ cotillion\ ticket\ benefit\ program|monthly\ cotillion\ ticket\ benefit|monthly\ cotillion\ ticket\ benefits|monthly\ cotillion\ ticket\ benefit\ program|monthly\ cotillion\ ticket\ benefits\ program|monthly\ cotillion\ ticket\ benefit\ plan|monthly\ cotillion\ ticket\ benefits\ plan|free\ cotillion\ ticket\ benefit\ plan|free\ cotillion\ ticket\ benefits\ plan|cotillion\ ticket\ benefit\ plan\ provided|cotillion\ ticket\ benefits\ plan\ provided|cotillion\ ticket\ benefit\ program\ provided|cotillion\ ticket\ benefit\ package\ provided|our\ cotillion\ ticket\ benefits|cotillion\-ticket\ benefit\ for\ staff|cotillion\-ticket\ benefits\ for\ staff|cotillion\-ticket\ benefit\ for\ employees|cotillion\-ticket\ benefit\ for\ team|cotillion\-ticket\ benefit\ for\ all\ employees|cotillion\-ticket\ benefit\ for\ all\ staff|cotillion\ ticket\ benefit\ for\ contractors|cotillion\ ticket\ benefits\ for\ contractors|cotillion\ ticket\ benefit\ scheme|cotillion\ ticket\ benefits\ scheme|a\ cotillion\-ticket\-benefit|a\ cotillion\-ticket\ benefit|a\ cotillion\ ticket\-benefit|the\ cotillion\-ticket\-benefit|the\ cotillion\-ticket\ benefits|the\ cotillion\ ticket\-benefits|the\ cotillion\-ticket\-benefits|cotillion\-ticket\ benefits\ programs|cotillion\-ticket\-benefits\ programs|cotillion\ ticket\-benefits\ programs|annual\ cotillion\ ticket\ benefit|annual\ cotillion\ ticket\ benefits|annual\ cotillion\ ticket\ benefit\ program|annual\ cotillion\ ticket\ benefit\ plan|cotillion\ ticket\ benefit\ for\ interns|cotillion\ ticket\ benefits\ for\ interns|cotillion\ ticket\ benefit\ program\ for\ interns|generous\ cotillion\ ticket\ benefit|generous\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ for\ you|cotillion\ ticket\ benefits\ for\ you|with\ a\ cotillion\ ticket\ benefit|with\ a\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ program\ for\ team|cotillion\ ticket\ benefits\ program\ for\ team|cotillion\ ticket\ benefit\ plan\ for\ team|cotillion\ ticket\ benefits\ plan\ for\ team|cotillion\ ticket\ benefit\ program\ for\ the\ team|cotillion\ ticket\ benefit\ plan\ for\ the\ team|cotillion\ ticket\ benefit\ program\ for\ our\ team|cotillion\ ticket\ benefit\ plan\ for\ our\ team|cotillion\ ticket\ benefit\ package\ for\ team|cotillion\ ticket\ benefits\ package\ for\ team|cotillion\ ticket\ benefit\ programs\ for\ team|cotillion\ ticket\ benefit\ plans\ for\ team|cotillion\ ticket\ benefit\ for\ new\ hires|cotillion\ ticket\ benefits\ for\ new\ hires|cotillion\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ cotillion\ ticket\ benefit|quarterly\ cotillion\ ticket\ benefits|quarterly\ cotillion\ ticket\ benefit\ program|quarterly\ cotillion\ ticket\ benefit\ plan|cotillion\ tickets\ benefit|cotillion\ tickets\ benefits|cotillion\ ticket\ benefit\ monthly|cotillion\ ticket\ benefits\ monthly|wellness\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\.\.\.|cotillion\ ticket\ benefit\ program\ for\ all\ employees|cotillion\ ticket\ benefit\ plan\ for\ all\ staff|cotillion\ ticket\ benefit\ package\ for\ employees|cotillion\ ticket\ benefit\ program\ for\ contractors|cotillion\ ticket\ benefit\ scheme\ for\ employees|cotillion\ ticket\ benefit\ for\ all\ team\ members|cotillion\ ticket\ benefit\ available\ for\ employees|cotillion\ ticket\ benefit\ included\ for\ staff|cotillion\ ticket\ benefit\ stipend|cotillion\ ticket\ benefit\ of\ \$100|cotillion\ ticket\ benefits\ program\ for\ all\ employees|cotillion\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ cotillion\ ticket\ benefit|free\ monthly\ cotillion\ ticket\ benefits|monthly\ free\ cotillion\ ticket\ benefit|free\ weekly\ cotillion\ ticket\ benefit|free\ annual\ cotillion\ ticket\ benefit|free\ quarterly\ cotillion\ ticket\ benefit|weekly\ cotillion\ ticket\ benefit|weekly\ cotillion\ ticket\ benefits|daily\ cotillion\ ticket\ benefit|daily\ cotillion\ ticket\ benefits|generous\ cotillion\ ticket\ benefit\ program|generous\ cotillion\ ticket\ benefits\ program|generous\ cotillion\ ticket\ benefit\ plan|generous\ cotillion\ ticket\ benefit\ package|monthly\ cotillion\ ticket\ benefit\ package|monthly\ cotillion\ ticket\ benefits\ package|annual\ cotillion\ ticket\ benefit\ package|quarterly\ cotillion\ ticket\ benefit\ package|weekly\ cotillion\ ticket\ benefit\ package|monthly\ cotillion\ ticket\ stipend\ benefit|cotillion\ ticket\ benefit\ entitlement|cotillion\ ticket\ benefits\ entitlement|cotillion\ ticket\ benefit\ offer|cotillion\ ticket\ benefits\ offer|cotillion\ ticket\ benefit\ perk|cotillion\ ticket\ benefits\ perk|cotillion\ ticket\ benefit\ available\ for\ staff|cotillion\ ticket\ benefit\ \(included\)|cotillion\ ticket\ benefits\ \(included\)|free\ cotillion\ ticket\ benefit\ for\ staff|free\ cotillion\ ticket\ benefits\ for\ staff|free\ cotillion\ ticket\ benefit\ for\ employees|free\ cotillion\ ticket\ benefits\ for\ employees|free\ cotillion\ ticket\ benefit\ for\ team|free\ cotillion\ ticket\ benefit\ for\ all\ staff|free\ cotillion\ ticket\ benefit\ for\ our\ staff|free\ cotillion\ ticket\ benefit\ for\ our\ team|our\ cotillion\ ticket\ benefit\ program|our\ cotillion\ ticket\ benefits\ program|our\ cotillion\ ticket\ benefit\ plan|our\ cotillion\ ticket\ benefits\ plan|our\ cotillion\ ticket\ benefit\ package|our\ cotillion\ ticket\ benefits\ package|your\ cotillion\ ticket\ benefit\ program|your\ cotillion\ ticket\ benefit\ plan|cotillion\ ticket\ benefit\ for\ remote\ staff|cotillion\ ticket\ benefits\ for\ remote\ staff|cotillion\ ticket\ benefit\ for\ remote\ employees|cotillion\ ticket\ benefits\ for\ remote\ employees|cotillion\ ticket\ benefit\ for\ remote\ team|cotillion\ ticket\ benefit\ for\ remote\ workers|cotillion\ ticket\ benefit\ for\ remote\ team\ members|remote\ cotillion\ ticket\ benefit|remote\ cotillion\ ticket\ benefits|remote\ cotillion\ ticket\ benefit\ program|cotillion\ ticket\ benefit\ for\ hybrid\ staff|cotillion\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\ for\ on\-site\ staff|staff\ cotillion\ ticket\ benefit|staff\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ schemes|cotillion\ ticket\ benefits\ schemes|cotillion\ ticket\ benefit\ of\ \$50|cotillion\ ticket\ benefits\ of\ \$50|cotillion\ ticket\ benefit\ of\ \$25|cotillion\ ticket\ benefit\ of\ \$200|monthly\ free\ cotillion\ ticket\ benefits|free\ monthly\ cotillion\ ticket\ benefit\ program|with\ cotillion\ ticket\ benefits|with\ the\ cotillion\ ticket\ benefit|with\ the\ cotillion\ ticket\ benefits|our\ cotillion\ ticket\ benefit\ for\ staff|our\ cotillion\ ticket\ benefits\ for\ staff|our\ cotillion\ ticket\ benefit\ for\ employees|our\ cotillion\ ticket\ benefit\ for\ team|your\ cotillion\ ticket\ benefit\ for\ staff|cotillion\ ticket\ benefits\ provided|cotillion\ ticket\ benefit\ provided\ for\ staff|weekly\ cotillion\ ticket\ benefit\ program|weekly\ cotillion\ ticket\ benefits\ program|weekly\ cotillion\ ticket\ benefit\ plan|daily\ cotillion\ ticket\ benefit\ program|cotillion\ ticket\ benefit\ for\ part\-timers|cotillion\ ticket\ benefits\ for\ part\-timers|cotillion\ ticket\ benefit\ for\ part\-time\ staff|cotillion\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ cotillion\ ticket\ benefit|complimentary\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ for\ vendors|cotillion\ ticket\ benefits\ for\ vendors|cotillion\ ticket\ benefit\ onsite|cotillion\ ticket\ benefits\ onsite|cotillion\ ticket\ benefit\ on\-site|cotillion\ ticket\ benefit\ for\ seasonal\ staff|cotillion\ ticket\ benefits\ for\ seasonal\ staff|cotillion\ ticket\ benefit\ for\ temporary\ staff|cotillion\ ticket\ benefits\ for\ temporary\ staff|cotillion\ ticket\ benefit\ for\ contract\ staff|cotillion\ ticket\ benefits\ for\ contract\ staff|cotillion\ ticket\ benefits\ for\ on\-site\ staff|cotillion\ ticket\ benefits\ for\ on\-site\ employees|cotillion\ ticket\ benefits\ for\ hybrid\ staff|cotillion\ ticket\ benefits\ for\ hybrid\ employees|cotillion\ ticket\ benefit\ for\ hybrid\ team|cotillion\ ticket\ benefits\ for\ hybrid\ team|cotillion\ ticket\ benefits\ for\ remote\ workers|cotillion\ ticket\ benefit\ for\ on\-site\ team|cotillion\ ticket\ benefits\ for\ on\-site\ team|cotillion\ ticket\ benefit\ for\ on\-site\ workers|cotillion\ ticket\ benefits\ for\ on\-site\ workers|cotillion\ ticket\ benefit\ included\ for\ everyone|cotillion\ ticket\ benefits\ included\ for\ everyone|cotillion\ ticket\ benefit\ \(free\)|cotillion\ ticket\ benefits\ \(free\)|cotillion\ ticket\ benefit\ for\ seasonal\ employees|cotillion\ ticket\ benefit\ for\ temporary\ employees|seasonal\ cotillion\ ticket\ benefit|temporary\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\ for\ seasonal\ workers|cotillion\ ticket\ benefits\ for\ seasonal\ workers|cotillion\ ticket\ benefit\ for\ contract\ workers|cotillion\ ticket\ benefits\ for\ contract\ workers|cotillion\ ticket\ benefit\ for\ hybrid\ workers|cotillion\ ticket\ benefits\ for\ hybrid\ workers|cotillion\ ticket\ benefits\ for\ all\ workers|cotillion\ ticket\ benefit\ options|cotillion\ ticket\ benefits\ options|cotillion\ ticket\ benefit\ option|cotillion\ ticket\ benefit\ for\ volunteers|cotillion\ ticket\ benefits\ for\ volunteers|cotillion\ ticket\ benefits\?|cotillion\ ticket\ benefits:|cotillion\ ticket\ benefits\.|cotillion\ ticket\ benefits!|cotillion\ ticket\ benefits\)|cotillion\ ticket\ benefit\ included\ for\ all|employees\ cotillion\ ticket\ benefit|employees\ cotillion\ ticket\ benefits|a\ cotillion\ ticket\ benefit\ for\ employees|a\ cotillion\ ticket\ benefit\ for\ staff|the\ cotillion\ ticket\ benefit\ for\ employees|the\ cotillion\ ticket\ benefit\ for\ staff|cotillion\ ticket\ benefit\ for\ the\ whole\ team|cotillion\ ticket\ benefits\ for\ the\ whole\ team|cotillion\ ticket\ benefit\ for\ everybody|cotillion\ ticket\ benefits\ for\ everybody|paid\ cotillion\ ticket\ benefit|paid\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ reimbursement|cotillion\ ticket\ benefits\ reimbursement|cotillion\ ticket\ benefit\ for\ new\ staff|cotillion\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ cotillion\ ticket\ benefit|includes\ generous\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\ for\ new\ employees|cotillion\ ticket\ benefits\ for\ new\ employees|cotillion\ ticket\ benefit\ for\ all|cotillion\ ticket\ benefits\ for\ all|cotillion\ ticket\ benefit\ for\ the\ staff|cotillion\ ticket\ benefits\ for\ the\ staff|cotillion\ ticket\ benefit\ for\ the\ employees|cotillion\ ticket\ benefits\ for\ the\ employees|cotillion\ ticket\ benefit\ for\ people|cotillion\ ticket\ benefits\ for\ people|cotillion\ ticket\ benefit\ for\ the\ office|cotillion\ ticket\ benefits\ for\ the\ office|offers\ cotillion\ ticket\ benefit|offers\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ at\ no\ cost|cotillion\ ticket\ benefits\ at\ no\ cost|cotillion\ ticket\ benefit\ annually|cotillion\ ticket\ benefits\ annually|cotillion\ ticket\ benefit\ yearly|cotillion\ ticket\ benefits\ yearly|cotillion\ ticket\ benefit\ for\ staff\ members|cotillion\ ticket\ benefits\ for\ staff\ members|cotillion\ ticket\ benefit\ of\ \$75|cotillion\ ticket\ benefit\ of\ \$150|cotillion\ ticket\ benefit\ of\ \$1000|yearly\ cotillion\ ticket\ benefit|yearly\ cotillion\ ticket\ benefits|we\ offer\ a\ cotillion\ ticket\ benefit|we\ offer\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\ applies|cotillion\ ticket\ benefits\ apply|cotillion\ ticket\ benefit\ eligibility|cotillion\ ticket\ benefits\ eligibility|cotillion\ ticket\ benefit\ for\ freelancers|cotillion\ ticket\ benefits\ for\ freelancers|cotillion\ ticket\ benefit\ for\ gig\ workers|cotillion\ ticket\ benefit\ for\ shift\ workers|cotillion\ ticket\ benefit\ for\ night\ staff|cotillion\ ticket\ benefit\ for\ weekend\ staff|cotillion\ ticket\ benefit\ for\ hourly\ staff|cotillion\ ticket\ benefit\ for\ managers|cotillion\ ticket\ benefit\ for\ directors|cotillion\ ticket\ benefit\ for\ drivers|cotillion\ ticket\ benefit\ for\ nurses|cotillion\ ticket\ benefit\ for\ trainees|cotillion\ ticket\ benefit\ for\ part\-time\ workers|cotillion\ ticket\ benefits\ for\ part\-time\ workers|cotillion\ ticket\ benefit\ for\ full\-time\ workers|cotillion\ ticket\ benefits\ for\ full\-time\ workers|cotillion\ ticket\ benefit\ for\ our\ contractors|cotillion\ ticket\ benefits\ for\ our\ contractors|cotillion\ ticket\ benefit\ of\ \$250|cotillion\ ticket\ benefit\ of\ \$300|cotillion\ ticket\ benefit\ worth\ \$100|cotillion\ ticket\ benefit\ worth\ \$500|cotillion\ ticket\ benefit\ up\ to\ \$100|cotillion\ ticket\ benefits\ up\ to\ \$100|cotillion\ ticket\ benefit\ \(monthly\)|cotillion\ ticket\ benefits\ \(monthly\)|cotillion\ ticket\ benefit\ \(remote\)|cotillion\ ticket\ benefit\ \(for\ employees\)|cotillion\ ticket\ benefit\ subsidy|cotillion\ ticket\ benefit\ discount|cotillion\ ticket\ benefit\ voucher|subsidized\ cotillion\ ticket\ benefit|subsidized\ cotillion\ ticket\ benefits|company\ cotillion\ ticket\ benefit|company\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ –\ program|cotillion\ ticket\ benefit\ –\ included|cotillion\ ticket\ benefit!!|cotillion\ ticket\ benefits!!|cotillion\ ticket\ benefit!\?|cotillion\ ticket\ benefit\ for\ students|cotillion\ ticket\ benefits\ for\ students|cotillion\ ticket\ benefit\ for\ learners|cotillion\ ticket\ benefits\ for\ learners|cotillion\ ticket\ benefit\ for\ pupils|cotillion\ ticket\ benefit\ for\ teachers|cotillion\ ticket\ benefit\ for\ parents|cotillion\ ticket\ benefit\ for\ graduates|cotillion\ ticket\ benefit\ for\ alumni|cotillion\ ticket\ benefit\ for\ a\ student|student\ cotillion\ ticket\ benefit|student\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ credit|cotillion\ ticket\ benefits\ credit|cotillion\ ticket\ benefit\ credits|cotillion\ ticket\ benefit\ worth\ \$250|cotillion\ ticket\ benefits\ worth\ \$250|cotillion\ ticket\ benefit\ worth\ \$50|cotillion\ ticket\ benefit\ worth\ \$200|cotillion\ ticket\ benefit\ worth\ \$75|cotillion\ ticket\ benefit\ worth\ \$150|cotillion\ ticket\ benefit\ of\ \$500|cotillion\ ticket\ benefits\ of\ \$500|cotillion\ ticket\ benefit\ up\ to\ \$250|cotillion\ ticket\ benefits\ up\ to\ \$250|cotillion\ ticket\ benefit\ allowance|cotillion\ ticket\ benefits\ allowance|cotillion\ ticket\ benefit\ cashback|cotillion\ ticket\ benefit\ rebate|cotillion\ ticket\ benefit\ refund|cotillion\ ticket\ benefit\-programs|cotillion\ ticket\ benefits\-programs|cotillion\ ticket\ benefit\-plans|cotillion\ ticket\ benefit\-packages|cotillion\ ticket\ benefit–program|cotillion\ ticket\ benefit–programs|cotillion\ ticket\ benefit–plan|cotillion\ ticket\ benefit–plans|cotillion\ ticket\ benefit–package|cotillion\ ticket\ benefit–packages|cotillion\ ticket\ benefits–program|cotillion\ ticket\ benefits–programs|cotillion\ ticket\ benefit—program|cotillion\ ticket\ benefit—programs|cotillion\ ticket\ benefit—plan|cotillion\ ticket\ benefit—package|cotillion\ ticket\ benefit\ \(staff\)|cotillion\ ticket\ benefits\ \(staff\)|cotillion\ ticket\ benefit\ \(employees\)|cotillion\ ticket\ benefit\ \(team\)|cotillion\ ticket\ benefit\ \(all\ staff\)|cotillion\ ticket\ benefit\ \(everyone\)|cotillion\ ticket\ benefit\ \(for\ staff\)|no\ cotillion\ ticket\ benefit|no\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ policy|cotillion\ ticket\ benefits\ policy|cotillion\ ticket\ benefit\ policies|cotillion\ ticket\ benefits–plan|cotillion\ ticket\ benefits–plans|cotillion\ ticket\ benefits–package|cotillion\ ticket\ benefits–packages|cotillion\ ticket\ benefits—program|cotillion\ ticket\ benefits—programs|cotillion\ ticket\ benefits—plan|cotillion\ ticket\ benefits—plans|cotillion\ ticket\ benefits—package|cotillion\ ticket\ benefits—packages|cotillion\ ticket\ benefit—plans|cotillion\ ticket\ benefit—packages|cotillion\ ticket\ benefit\-perk|cotillion\ ticket\ benefit\-perks|cotillion\ ticket\ benefits\-perk|cotillion\ ticket\ benefit\-scheme|cotillion\ ticket\ benefit\-schemes|cotillion\ ticket\ benefit\-option|cotillion\ ticket\ benefit\-options|cotillion\ ticket\ benefit\-policy|cotillion\ ticket\ benefit\-policies|cotillion\ ticket\ benefit\-entitlement|cotillion\ ticket\ benefit\-reimbursement|cotillion\ ticket\ benefit\-stipend|cotillion\ ticket\ benefit\-allowance|a\ cotillion\ ticket\ benefit\ plan|a\ cotillion\ ticket\ benefit\ plans|a\ cotillion\ ticket\ benefit\ package|a\ cotillion\ ticket\ benefit\ packages|a\ cotillion\ ticket\ benefits\ plan|a\ cotillion\ ticket\ benefits\ package|a\ cotillion\ ticket\ benefit\ perk|a\ cotillion\ ticket\ benefit\ scheme|a\ cotillion\ ticket\ benefit\ policy|the\ cotillion\ ticket\ benefit\ plan|the\ cotillion\ ticket\ benefit\ package|the\ cotillion\ ticket\ benefits\ plan|the\ cotillion\ ticket\ benefits\ package|the\ cotillion\ ticket\ benefit\ perk|the\ cotillion\ ticket\ benefit\ scheme|cotillion\ ticket\ benefit\ today|cotillion\ ticket\ benefits\ today|cotillion\ ticket\ benefit\ now|cotillion\ ticket\ benefits\ now|cotillion\ ticket\ benefit\ plan\ today|cotillion\ ticket\ benefit\ program\ today|cotillion\ ticket\ benefit\ of\ \$400|cotillion\ ticket\ benefits\ of\ \$400|cotillion\ ticket\ benefit\ worth\ \$400|cotillion\ ticket\ benefits\ worth\ \$400|cotillion\ ticket\ benefit\ up\ to\ \$400|cotillion\ ticket\ benefits\ up\ to\ \$400|cotillion\ ticket\ benefit\ of\ \$600|cotillion\ ticket\ benefits\ of\ \$600|cotillion\ ticket\ benefit\ worth\ \$600|cotillion\ ticket\ benefits\ worth\ \$600|cotillion\ ticket\ benefit\ up\ to\ \$600|cotillion\ ticket\ benefits\ up\ to\ \$600|cotillion\ ticket\ benefit\ of\ \$800|cotillion\ ticket\ benefits\ of\ \$800|cotillion\ ticket\ benefit\ worth\ \$800|cotillion\ ticket\ benefits\ worth\ \$800|cotillion\ ticket\ benefit\ up\ to\ \$800|cotillion\ ticket\ benefits\ up\ to\ \$800|cotillion\ ticket\ benefit\ for\ dads|cotillion\ ticket\ benefits\ for\ dads|cotillion\ ticket\ benefit\ for\ fathers|cotillion\ ticket\ benefits\ for\ fathers|cotillion\ ticket\ benefits\ for\ parents|cotillion\ ticket\ benefit\ for\ crew|cotillion\ ticket\ benefits\ for\ crew|cotillion\ ticket\ benefit\ for\ aides|cotillion\ ticket\ benefits\ for\ aides|cotillion\ ticket\ benefit\ for\ temps|cotillion\ ticket\ benefits\ for\ temps|cotillion\ ticket\ benefit\ for\ helpers|cotillion\ ticket\ benefits\ for\ helpers|cotillion\ ticket\ benefit\ for\ apprentices|cotillion\ ticket\ benefits\ for\ apprentices|cotillion\ ticket\ benefit\ for\ applicants|cotillion\ ticket\ benefits\ for\ applicants|cotillion\ ticket\ benefit\ for\ candidates|cotillion\ ticket\ benefits\ for\ candidates|cotillion\ ticket\ benefit\ for\ executives|cotillion\ ticket\ benefits\ for\ executives|cotillion\ ticket\ benefit\ bonus|cotillion\ ticket\ benefits\ bonus|cotillion\ ticket\ benefit\ grant|cotillion\ ticket\ benefits\ grant|cotillion\ ticket\ benefit\ points|cotillion\ ticket\ benefits\ points|cotillion\ ticket\ benefit\ reward|cotillion\ ticket\ benefits\ reward|cotillion\ ticket\ benefit\ coverage|cotillion\ ticket\ benefits\ coverage|cotillion\ ticket\ benefit\ fund|cotillion\ ticket\ benefits\ fund|cotillion\ ticket\ benefit\ support|cotillion\ ticket\ benefits\ support|additional\ cotillion\ ticket\ benefit|additional\ cotillion\ ticket\ benefits|extra\ cotillion\ ticket\ benefit|extra\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ \$400|cotillion\ ticket\ benefits\ \$400|cotillion\ ticket\ benefit\ \$600|cotillion\ ticket\ benefits\ \$600|cotillion\ ticket\ benefit\ \$800|cotillion\ ticket\ benefits\ \$800|cotillion\ ticket\ benefit\ \$900|cotillion\ ticket\ benefits\ \$900|cotillion\ ticket\ benefit\ of\ \$900|cotillion\ ticket\ benefits\ of\ \$900|cotillion\ ticket\ benefit\ worth\ \$900|cotillion\ ticket\ benefits\ worth\ \$900|cotillion\ ticket\ benefit\ up\ to\ \$900|cotillion\ ticket\ benefits\ up\ to\ \$900|cotillion\ ticket\ benefit\ for\ moms|cotillion\ ticket\ benefits\ for\ moms|cotillion\ ticket\ benefit\ for\ mothers|cotillion\ ticket\ benefits\ for\ mothers|cotillion\ ticket\ benefit\ for\ kids|cotillion\ ticket\ benefits\ for\ kids|cotillion\ ticket\ benefit\ for\ children|cotillion\ ticket\ benefits\ for\ children|cotillion\ ticket\ benefit\ for\ seniors|cotillion\ ticket\ benefits\ for\ seniors|cotillion\ ticket\ benefit\ for\ retirees|cotillion\ ticket\ benefits\ for\ retirees|cotillion\ ticket\ benefit\ for\ veterans|cotillion\ ticket\ benefits\ for\ veterans|cotillion\ ticket\ benefit\ for\ spouses|cotillion\ ticket\ benefits\ for\ spouses|cotillion\ ticket\ benefit\ for\ partners|cotillion\ ticket\ benefits\ for\ partners|cotillion\ ticket\ benefit\ for\ families|cotillion\ ticket\ benefits\ for\ families|cotillion\ ticket\ benefit\ for\ dependents|cotillion\ ticket\ benefits\ for\ dependents|cotillion\ ticket\ benefit\ card|cotillion\ ticket\ benefits\ card|cotillion\ ticket\ benefit\ pass|cotillion\ ticket\ benefits\ pass|cotillion\ ticket\ benefit\ access|cotillion\ ticket\ benefits\ access|cotillion\ ticket\ benefit\ entry|cotillion\ ticket\ benefits\ entry|cotillion\ ticket\ benefit\ \$1000|cotillion\ ticket\ benefits\ \$1000|cotillion\ ticket\ benefit\ worth\ \$1000|cotillion\ ticket\ benefits\ worth\ \$1000|cotillion\ ticket\ benefit\ up\ to\ \$1000|cotillion\ ticket\ benefits\ up\ to\ \$1000|cotillion\ ticket\ benefit\ \$125|cotillion\ ticket\ benefits\ \$125|cotillion\ ticket\ benefit\ \$175|cotillion\ ticket\ benefits\ \$175|cotillion\ ticket\ benefit\ for\ grandparents|cotillion\ ticket\ benefits\ for\ grandparents|cotillion\ ticket\ benefit\ for\ toddlers|cotillion\ ticket\ benefits\ for\ toddlers|cotillion\ ticket\ benefit\ for\ infants|cotillion\ ticket\ benefits\ for\ infants|cotillion\ ticket\ benefit\ for\ babies|cotillion\ ticket\ benefits\ for\ babies|cotillion\ ticket\ benefit\ for\ teens|cotillion\ ticket\ benefits\ for\ teens|cotillion\ ticket\ benefit\ for\ teenagers|cotillion\ ticket\ benefits\ for\ teenagers|cotillion\ ticket\ benefit\ for\ adults|cotillion\ ticket\ benefits\ for\ adults|cotillion\ ticket\ benefit\ for\ women|cotillion\ ticket\ benefits\ for\ women|cotillion\ ticket\ benefit\ for\ men|cotillion\ ticket\ benefits\ for\ men|cotillion\ ticket\ benefit\ for\ girls|cotillion\ ticket\ benefits\ for\ girls|cotillion\ ticket\ benefit\ for\ boys|cotillion\ ticket\ benefits\ for\ boys|cotillion\ ticket\ benefit\ ticket|cotillion\ ticket\ benefits\ ticket|cotillion\ ticket\ benefits\ voucher|cotillion\ ticket\ benefit\ membership|cotillion\ ticket\ benefits\ membership|cotillion\ ticket\ benefit\ subscription|cotillion\ ticket\ benefits\ subscription|cotillion\ ticket\ benefit\ \$1500|cotillion\ ticket\ benefits\ \$1500|cotillion\ ticket\ benefit\ worth\ \$1500|cotillion\ ticket\ benefits\ worth\ \$1500|cotillion\ ticket\ benefit\ up\ to\ \$1500|cotillion\ ticket\ benefits\ up\ to\ \$1500|cotillion\ ticket\ benefit\ \$225|cotillion\ ticket\ benefits\ \$225|cotillion\ ticket\ benefit\ \$275|cotillion\ ticket\ benefits\ \$275|cotillion\ ticket\ benefit\ is\ included|cotillion\ ticket\ benefits\ are\ included|cotillion\ ticket\ benefit\ is\ provided|cotillion\ ticket\ benefits\ are\ provided|cotillion\ ticket\ benefit\ \-\ included|cotillion\ ticket\ benefits\ \-\ included|cotillion\ ticket\ benefit\ \-\ provided|cotillion\ ticket\ benefits\ \-\ provided|a\ monthly\ cotillion\ ticket\ benefit|a\ monthly\ cotillion\ ticket\ benefits|the\ monthly\ cotillion\ ticket\ benefit|cotillion\ ticket\ benefit\ per\ month|cotillion\ ticket\ benefits\ per\ month|cotillion\ ticket\ benefit\ per\ year|cotillion\ ticket\ benefits\ per\ year|cotillion\ ticket\ benefit\ \(worth\ \$100\)|cotillion\ ticket\ benefits\ \(worth\ \$100\)|cotillion\ ticket\ benefit\ \&\ more|cotillion\ ticket\ benefits\ \&\ more|cotillion\ ticket\ benefit\ from\ day\ one|cotillion\ ticket\ benefits\ from\ day\ one|cotillion\ ticket\ benefit\ for\ every\ employee|cotillion\ ticket\ benefits\ for\ every\ employee|cotillion\ ticket\ benefit\ for\ each\ employee|cotillion\ ticket\ benefits\ for\ each\ employee|cotillion\ ticket\ benefit\ for\ every\ worker|cotillion\ ticket\ benefits\ for\ every\ worker|cotillion\ ticket\ benefit\ for\ each\ worker|cotillion\ ticket\ benefits\ for\ each\ worker|cotillion\ ticket\ benefit\ for\ employee|cotillion\ ticket\ benefits\ for\ employee|cotillion\ ticket\ benefit\ for\ worker|cotillion\ ticket\ benefits\ for\ worker|cotillion\ ticket\ benefit\ for\ all\ the\ staff|cotillion\ ticket\ benefits\ for\ all\ the\ staff|cotillion\ ticket\ benefit\ for\ all\ the\ employees|cotillion\ ticket\ benefits\ for\ all\ the\ employees|cotillion\ ticket\ benefit\ perks|cotillion\ ticket\ benefits\ perks|cotillion\ ticket\ benefit\ weekly|cotillion\ ticket\ benefits\ weekly|cotillion\ ticket\ benefit\ \$700|cotillion\ ticket\ benefits\ \$700|cotillion\ ticket\ benefit\ \$500|cotillion\ ticket\ benefits\ \$500|cotillion\ ticket\ benefit\ worth\ \$950|cotillion\ ticket\ benefits\ worth\ \$950|cotillion\ ticket\ benefit\ worth\ \$700|cotillion\ ticket\ benefits\ worth\ \$700|cotillion\ ticket\ benefit\ up\ to\ \$700|cotillion\ ticket\ benefits\ up\ to\ \$700|cotillion\ ticket\ benefit\ for\ sons|cotillion\ ticket\ benefits\ for\ sons|cotillion\ ticket\ benefit\ for\ daughters|cotillion\ ticket\ benefits\ for\ daughters|cotillion\ ticket\ benefit\ for\ siblings|cotillion\ ticket\ benefits\ for\ siblings|cotillion\ ticket\ benefit\ for\ brothers|cotillion\ ticket\ benefits\ for\ brothers|cotillion\ ticket\ benefit\ for\ sisters|cotillion\ ticket\ benefits\ for\ sisters|cotillion\ ticket\ benefit\ for\ husbands|cotillion\ ticket\ benefits\ for\ husbands|cotillion\ ticket\ benefit\ for\ wives|cotillion\ ticket\ benefits\ for\ wives|cotillion\ ticket\ benefit\ for\ grandchildren|cotillion\ ticket\ benefits\ for\ grandchildren|cotillion\ ticket\ benefit\ for\ nieces|cotillion\ ticket\ benefits\ for\ nieces|cotillion\ ticket\ benefit\ for\ nephews|cotillion\ ticket\ benefits\ for\ nephews|cotillion\ ticket\ benefit\ for\ uncles|cotillion\ ticket\ benefits\ for\ uncles|cotillion\ ticket\ benefit\ for\ aunts|cotillion\ ticket\ benefits\ for\ aunts|cotillion\ ticket\ benefit\ for\ cousins|cotillion\ ticket\ benefits\ for\ cousins|cotillion\ ticket\ benefit\ wallet|cotillion\ ticket\ benefits\ wallet|cotillion\ ticket\ benefit\ gift|cotillion\ ticket\ benefits\ gift|cotillion\ ticket\ benefit\ coupon|cotillion\ ticket\ benefits\ coupon|cotillion\ ticket\ benefit\ deal|cotillion\ ticket\ benefits\ deal|cotillion\ ticket\ benefit\ credit\ card|cotillion\ ticket\ benefits\ credit\ card|cotillion\ ticket\ benefit\ gift\ card|cotillion\ ticket\ benefits\ gift\ card|cotillion\ ticket\ benefit\ \$2000|cotillion\ ticket\ benefits\ \$2000|cotillion\ ticket\ benefit\ worth\ \$2000|cotillion\ ticket\ benefits\ worth\ \$2000|cotillion\ ticket\ benefit\ up\ to\ \$2000|cotillion\ ticket\ benefits\ up\ to\ \$2000|cotillion\ ticket\ benefit\ \$325|cotillion\ ticket\ benefits\ \$325|cotillion\ ticket\ benefit\ \$375|cotillion\ ticket\ benefits\ \$375|cotillion\ ticket\ benefit…|cotillion\ ticket\ benefits…|cotillion\ ticket\ benefit\ …|cotillion\ ticket\ benefits\ …|cotillion\ ticket\ benefit\-|cotillion\ ticket\ benefits\-|cotillion\ ticket\ benefit\ \-|cotillion\ ticket\ benefits\ \-|cotillion\ ticket\ benefit–|cotillion\ ticket\ benefits–|cotillion\ ticket\ benefit—|cotillion\ ticket\ benefits—|cotillion\ ticket\ benefit\ wallet\ for\ employees|cotillion\ ticket\ benefits\ wallet\ for\ employees|cotillion\ ticket\ benefit\ wallet\ for\ staff|cotillion\ ticket\ benefits\ wallet\ for\ staff|cotillion\ ticket\ benefit\ for\ in\-laws|cotillion\ ticket\ benefits\ for\ in\-laws|cotillion\ ticket\ benefit\ for\ stepchildren|cotillion\ ticket\ benefits\ for\ stepchildren|cotillion\ ticket\ benefit\ for\ stepkids|cotillion\ ticket\ benefits\ for\ stepkids|cotillion\ ticket\ benefit\ for\ foster\ children|cotillion\ ticket\ benefits\ for\ foster\ children|cotillion\ ticket\ benefit\ for\ adopted\ children|cotillion\ ticket\ benefits\ for\ adopted\ children|cotillion\ ticket\ benefit\ for\ godchildren|cotillion\ ticket\ benefits\ for\ godchildren|cotillion\ ticket\ benefit\ for\ grandsons|cotillion\ ticket\ benefits\ for\ grandsons|cotillion\ ticket\ benefit\ for\ granddaughters|cotillion\ ticket\ benefits\ for\ granddaughters|cotillion\ ticket\ benefit\ for\ great\-grandchildren|cotillion\ ticket\ benefits\ for\ great\-grandchildren|cotillion\ ticket\ benefit\ for\ parents\-in\-law|cotillion\ ticket\ benefits\ for\ parents\-in\-law|cotillion\ ticket\ benefit\ for\ mothers\-in\-law|cotillion\ ticket\ benefits\ for\ mothers\-in\-law|cotillion\ ticket\ benefit\ for\ fathers\-in\-law|cotillion\ ticket\ benefits\ for\ fathers\-in\-law|cotillion\ ticket\ benefit\ for\ sisters\-in\-law|cotillion\ ticket\ benefits\ for\ sisters\-in\-law|cotillion\ ticket\ benefit\ for\ brothers\-in\-law|cotillion\ ticket\ benefits\ for\ brothers\-in\-law|cotillion\ ticket\ benefit\ check|cotillion\ ticket\ benefits\ check|cotillion\ ticket\ benefit\ payout|cotillion\ ticket\ benefits\ payout|cotillion\ ticket\ benefit\ app|cotillion\ ticket\ benefits\ app|cotillion\ ticket\ benefit\ portal|cotillion\ ticket\ benefits\ portal|cotillion\ ticket\ benefit\ account|cotillion\ ticket\ benefits\ account|cotillion\ ticket\ benefit\ balance|cotillion\ ticket\ benefits\ balance|cotillion\ ticket\ benefit\ \$2500|cotillion\ ticket\ benefits\ \$2500|cotillion\ ticket\ benefit\ worth\ \$2500|cotillion\ ticket\ benefits\ worth\ \$2500|cotillion\ ticket\ benefit\ up\ to\ \$2500|cotillion\ ticket\ benefits\ up\ to\ \$2500|cotillion\ ticket\ benefit\ \$100|cotillion\ ticket\ benefits\ \$100|cotillion\ ticket\ benefit\ \$425|cotillion\ ticket\ benefits\ \$425|cotillion\ ticket\ benefit\ \$475|cotillion\ ticket\ benefits\ \$475|cotillion\ ticket\ benefit\ each\ month|cotillion\ ticket\ benefits\ each\ month|cotillion\ ticket\ benefit\ every\ month|cotillion\ ticket\ benefits\ every\ month|cotillion\ ticket\ benefit\ each\ year|cotillion\ ticket\ benefits\ each\ year|cotillion\ ticket\ benefit\ every\ year|cotillion\ ticket\ benefits\ every\ year|cotillion\ ticket\ benefit\ each\ week|cotillion\ ticket\ benefits\ each\ week|cotillion\ ticket\ benefit\ every\ week|cotillion\ ticket\ benefits\ every\ week|cotillion\ ticket\ benefit\ each\ day|cotillion\ ticket\ benefits\ each\ day|cotillion\ ticket\ benefit\ every\ day|cotillion\ ticket\ benefits\ every\ day|cotillion\ ticket\ benefit\ per\ week|cotillion\ ticket\ benefits\ per\ week|cotillion\ ticket\ benefit\ per\ day|cotillion\ ticket\ benefits\ per\ day|cotillion\ ticket\ benefit;|cotillion\ ticket\ benefits;|cotillion\ ticket\ benefit,|cotillion\ ticket\ benefits,|cotillion\ ticket\ benefit\ check\ for\ employees|cotillion\ ticket\ benefits\ check\ for\ employees|cotillion\ ticket\ benefit\ account\ for\ staff|cotillion\ ticket\ benefits\ account\ for\ staff|free\ cotillion\ ticket\ benefits\ for\ all\ staff|free\ cotillion\ ticket\ benefit\ for\ all\ employees|free\ cotillion\ ticket\ benefits\ for\ all\ employees|free\ cotillion\ ticket\ benefits\ for\ team|free\ cotillion\ ticket\ benefit\ for\ volunteers|free\ cotillion\ ticket\ benefits\ for\ volunteers|free\ cotillion\ ticket\ benefit\ for\ workers|free\ cotillion\ ticket\ benefits\ for\ workers|free\ cotillion\ ticket\ benefit\ for\ everyone|free\ cotillion\ ticket\ benefits\ for\ everyone|free\ cotillion\ ticket\ benefit\ for\ team\ members|free\ cotillion\ ticket\ benefits\ for\ team\ members|free\ cotillion\ ticket\ benefit\ for\ colleagues|free\ cotillion\ ticket\ benefits\ for\ colleagues|includes\ cotillion\ ticket\ benefit\ for\ staff|includes\ cotillion\ ticket\ benefits\ for\ staff|includes\ cotillion\ ticket\ benefit\ for\ employees|includes\ cotillion\ ticket\ benefits\ for\ employees|includes\ cotillion\ ticket\ benefit\ for\ all\ staff|includes\ cotillion\ ticket\ benefits\ for\ all\ staff|includes\ cotillion\ ticket\ benefit\ for\ all\ employees|includes\ cotillion\ ticket\ benefits\ for\ all\ employees|includes\ cotillion\ ticket\ benefit\ for\ team|includes\ cotillion\ ticket\ benefits\ for\ team|includes\ cotillion\ ticket\ benefit\ for\ volunteers|includes\ cotillion\ ticket\ benefits\ for\ volunteers|includes\ cotillion\ ticket\ benefit\ for\ workers|includes\ cotillion\ ticket\ benefits\ for\ workers|includes\ cotillion\ ticket\ benefit\ for\ everyone|includes\ cotillion\ ticket\ benefits\ for\ everyone|includes\ cotillion\ ticket\ benefit\ for\ team\ members|includes\ cotillion\ ticket\ benefits\ for\ team\ members|includes\ cotillion\ ticket\ benefit\ for\ colleagues|includes\ cotillion\ ticket\ benefits\ for\ colleagues|with\ cotillion\ ticket\ benefit\ for\ staff|with\ cotillion\ ticket\ benefits\ for\ staff|with\ cotillion\ ticket\ benefit\ for\ employees|with\ cotillion\ ticket\ benefits\ for\ employees|with\ cotillion\ ticket\ benefit\ for\ all\ staff|with\ cotillion\ ticket\ benefits\ for\ all\ staff|with\ cotillion\ ticket\ benefit\ for\ all\ employees|with\ cotillion\ ticket\ benefits\ for\ all\ employees|with\ cotillion\ ticket\ benefit\ for\ team|with\ cotillion\ ticket\ benefits\ for\ team|with\ cotillion\ ticket\ benefit\ for\ volunteers|with\ cotillion\ ticket\ benefits\ for\ volunteers|with\ cotillion\ ticket\ benefit\ for\ workers|with\ cotillion\ ticket\ benefits\ for\ workers|with\ cotillion\ ticket\ benefit\ for\ everyone|with\ cotillion\ ticket\ benefits\ for\ everyone|with\ cotillion\ ticket\ benefit\ for\ team\ members|with\ cotillion\ ticket\ benefits\ for\ team\ members|with\ cotillion\ ticket\ benefit\ for\ colleagues|with\ cotillion\ ticket\ benefits\ for\ colleagues|our\ cotillion\ ticket\ benefits\ for\ employees|our\ cotillion\ ticket\ benefit\ for\ all\ staff|our\ cotillion\ ticket\ benefits\ for\ all\ staff|our\ cotillion\ ticket\ benefit\ for\ all\ employees|our\ cotillion\ ticket\ benefits\ for\ all\ employees|our\ cotillion\ ticket\ benefits\ for\ team|our\ cotillion\ ticket\ benefit\ for\ volunteers|our\ cotillion\ ticket\ benefits\ for\ volunteers|our\ cotillion\ ticket\ benefit\ for\ workers|our\ cotillion\ ticket\ benefits\ for\ workers|our\ cotillion\ ticket\ benefit\ for\ everyone|our\ cotillion\ ticket\ benefits\ for\ everyone|our\ cotillion\ ticket\ benefit\ for\ team\ members|our\ cotillion\ ticket\ benefits\ for\ team\ members|our\ cotillion\ ticket\ benefit\ for\ colleagues|our\ cotillion\ ticket\ benefits\ for\ colleagues|your\ cotillion\ ticket\ benefits\ for\ staff|your\ cotillion\ ticket\ benefit\ for\ employees|your\ cotillion\ ticket\ benefits\ for\ employees|your\ cotillion\ ticket\ benefit\ for\ all\ staff|your\ cotillion\ ticket\ benefits\ for\ all\ staff|your\ cotillion\ ticket\ benefit\ for\ all\ employees|your\ cotillion\ ticket\ benefits\ for\ all\ employees|your\ cotillion\ ticket\ benefit\ for\ team|your\ cotillion\ ticket\ benefits\ for\ team|your\ cotillion\ ticket\ benefit\ for\ volunteers|your\ cotillion\ ticket\ benefits\ for\ volunteers|your\ cotillion\ ticket\ benefit\ for\ workers|your\ cotillion\ ticket\ benefits\ for\ workers|your\ cotillion\ ticket\ benefit\ for\ everyone|your\ cotillion\ ticket\ benefits\ for\ everyone|your\ cotillion\ ticket\ benefit\ for\ team\ members|your\ cotillion\ ticket\ benefits\ for\ team\ members|your\ cotillion\ ticket\ benefit\ for\ colleagues|your\ cotillion\ ticket\ benefits\ for\ colleagues|cotillion\ ticket\ benefit\ for\ widows|cotillion\ ticket\ benefits\ for\ widows|cotillion\ ticket\ benefit\ for\ widowers|cotillion\ ticket\ benefits\ for\ widowers|cotillion\ ticket\ benefit\ for\ orphans|cotillion\ ticket\ benefits\ for\ orphans|cotillion\ ticket\ benefit\ for\ foster\ parents|cotillion\ ticket\ benefits\ for\ foster\ parents|cotillion\ ticket\ benefit\ for\ single\ parents|cotillion\ ticket\ benefits\ for\ single\ parents|cotillion\ ticket\ benefit\ for\ new\ parents|cotillion\ ticket\ benefits\ for\ new\ parents|cotillion\ ticket\ benefit\ for\ expecting\ mothers|cotillion\ ticket\ benefits\ for\ expecting\ mothers|cotillion\ ticket\ benefit\ for\ pregnant\ women|cotillion\ ticket\ benefits\ for\ pregnant\ women|cotillion\ ticket\ benefit\ helpline|cotillion\ ticket\ benefits\ helpline|cotillion\ ticket\ benefit\ hotline|cotillion\ ticket\ benefits\ hotline|cotillion\ ticket\ benefit\ center|cotillion\ ticket\ benefits\ center|cotillion\ ticket\ benefit\ centre|cotillion\ ticket\ benefits\ centre|cotillion\ ticket\ benefit\ office|cotillion\ ticket\ benefits\ office|cotillion\ ticket\ benefit\ desk|cotillion\ ticket\ benefits\ desk|cotillion\ ticket\ benefit\ line|cotillion\ ticket\ benefits\ line|cotillion\ ticket\ benefit\ \$3000|cotillion\ ticket\ benefits\ \$3000|cotillion\ ticket\ benefit\ worth\ \$3000|cotillion\ ticket\ benefits\ worth\ \$3000|cotillion\ ticket\ benefit\ up\ to\ \$3000|cotillion\ ticket\ benefits\ up\ to\ \$3000|cotillion\ ticket\ benefit\ \$525|cotillion\ ticket\ benefits\ \$525|cotillion\ ticket\ benefit\ \$575|cotillion\ ticket\ benefits\ \$575|cotillion\ ticket\ benefit\ twice\ a\ month|cotillion\ ticket\ benefits\ twice\ a\ month|cotillion\ ticket\ benefit\ twice\ a\ year|cotillion\ ticket\ benefits\ twice\ a\ year|cotillion\ ticket\ benefit\ once\ a\ month|cotillion\ ticket\ benefits\ once\ a\ month|cotillion\ ticket\ benefit\ once\ a\ year|cotillion\ ticket\ benefits\ once\ a\ year|cotillion\ ticket\ benefit\.\.|cotillion\ ticket\ benefits\.\.|free\ cotillion\-ticket\ benefit|free\ cotillion\-ticket\ benefits|includes\ cotillion\-ticket\ benefit|includes\ cotillion\-ticket\ benefits|with\ cotillion\-ticket\ benefit|with\ cotillion\-ticket\ benefits|our\ cotillion\-ticket\ benefit|our\ cotillion\-ticket\ benefits|your\ cotillion\-ticket\ benefit|your\ cotillion\-ticket\ benefits|a\ cotillion\-ticket\ benefits|the\ cotillion\-ticket\ benefit|monthly\ cotillion\-ticket\ benefit|monthly\ cotillion\-ticket\ benefits|annual\ cotillion\-ticket\ benefit|annual\ cotillion\-ticket\ benefits|generous\ cotillion\-ticket\ benefit|generous\ cotillion\-ticket\ benefits|paid\ cotillion\-ticket\ benefit|paid\ cotillion\-ticket\ benefits|cotillion\-ticket\ benefits\ for\ employees|cotillion\-ticket\ benefits\ for\ all\ staff|cotillion\-ticket\ benefits\ for\ all\ employees|cotillion\-ticket\ benefits\ for\ team|cotillion\-ticket\ benefit\ for\ volunteers|cotillion\-ticket\ benefits\ for\ volunteers|cotillion\-ticket\ benefit\ for\ workers|cotillion\-ticket\ benefits\ for\ workers|cotillion\-ticket\ benefit\ for\ everyone|cotillion\-ticket\ benefits\ for\ everyone|cotillion\-ticket\ benefit\ for\ team\ members|cotillion\-ticket\ benefits\ for\ team\ members|cotillion\-ticket\ benefit\ for\ colleagues|cotillion\-ticket\ benefits\ for\ colleagues|cotillion\-ticket\ benefit\ for\ contractors|cotillion\-ticket\ benefits\ for\ contractors|cotillion\-ticket\ benefit\ for\ interns|cotillion\-ticket\ benefits\ for\ interns|cotillion\-ticket\ benefit\ package|cotillion\-ticket\ benefits\ package|cotillion\-ticket\ benefit\ scheme|cotillion\-ticket\ benefits\ scheme|cotillion\-ticket\ benefit\ policy|cotillion\-ticket\ benefits\ policy|cotillion\-ticket\ benefit\ perk|cotillion\-ticket\ benefits\ perk|cotillion\-ticket\ benefit\ options|cotillion\-ticket\ benefits\ options|cotillion\ ticket\ benefit\ \$3500|cotillion\ ticket\ benefits\ \$3500|cotillion\ ticket\ benefit\ worth\ \$3500|cotillion\ ticket\ benefits\ worth\ \$3500|cotillion\ ticket\ benefit\ up\ to\ \$3500|cotillion\ ticket\ benefits\ up\ to\ \$3500|cotillion\ ticket\ benefit\ \$625|cotillion\ ticket\ benefits\ \$625|cotillion\ ticket\ benefit\ \$675|cotillion\ ticket\ benefits\ \$675|cotillion\ ticket\ benefit\ for\ stepparents|cotillion\ ticket\ benefits\ for\ stepparents|cotillion\ ticket\ benefit\ for\ stepmothers|cotillion\ ticket\ benefits\ for\ stepmothers|cotillion\ ticket\ benefit\ for\ stepfathers|cotillion\ ticket\ benefits\ for\ stepfathers|cotillion\ ticket\ benefit\ for\ godparents|cotillion\ ticket\ benefits\ for\ godparents|cotillion\ ticket\ benefit\ for\ godmothers|cotillion\ ticket\ benefits\ for\ godmothers|cotillion\ ticket\ benefit\ for\ godfathers|cotillion\ ticket\ benefits\ for\ godfathers|cotillion\ ticket\ benefit\ for\ boyfriends|cotillion\ ticket\ benefits\ for\ boyfriends|cotillion\ ticket\ benefit\ for\ girlfriends|cotillion\ ticket\ benefits\ for\ girlfriends|cotillion\ ticket\ benefit\ marketplace|cotillion\ ticket\ benefits\ marketplace|cotillion\ ticket\ benefit\ store|cotillion\ ticket\ benefits\ store|cotillion\ ticket\ benefit\ shop|cotillion\ ticket\ benefits\ shop|cotillion\ ticket\ benefit\ catalog|cotillion\ ticket\ benefits\ catalog|cotillion\ ticket\ benefit\ catalogue|cotillion\ ticket\ benefits\ catalogue|cotillion\ ticket\ benefit\ directory|cotillion\ ticket\ benefits\ directory|cotillion\ ticket\ benefit\ guide|cotillion\ ticket\ benefits\ guide|cotillion\ ticket\ benefit\ handbook|cotillion\ ticket\ benefits\ handbook|cotillion\ ticket\ benefit\ every\ other\ month|cotillion\ ticket\ benefits\ every\ other\ month|cotillion\ ticket\ benefit\ every\ other\ year|cotillion\ ticket\ benefits\ every\ other\ year|cotillion\ ticket\ benefit\ every\ other\ week|cotillion\ ticket\ benefits\ every\ other\ week|cotillion\ ticket\ benefit\ twice\ weekly|cotillion\ ticket\ benefits\ twice\ weekly|cotillion\ ticket\ benefit\ twice\ monthly|cotillion\ ticket\ benefits\ twice\ monthly|cotillion\ ticket\ benefit\ twice\ yearly|cotillion\ ticket\ benefits\ twice\ yearly|cotillion\ ticket\ benefit\ once\ weekly|cotillion\ ticket\ benefits\ once\ weekly|cotillion\ ticket\ benefits\.\.\.|"cotillion\ ticket\ benefit"|"cotillion\ ticket\ benefits"|'cotillion\ ticket\ benefit'|'cotillion\ ticket\ benefits'|“cotillion\ ticket\ benefit”|“cotillion\ ticket\ benefits”|‘cotillion\ ticket\ benefit’|‘cotillion\ ticket\ benefits’|\[cotillion\ ticket\ benefit\]|\[cotillion\ ticket\ benefits\]|\{cotillion\ ticket\ benefit\}|\{cotillion\ ticket\ benefits\}|«cotillion\ ticket\ benefit»|«cotillion\ ticket\ benefits»|\(cotillion\ ticket\ benefit|\(cotillion\ ticket\ benefits|\[cotillion\ ticket\ benefit|\[cotillion\ ticket\ benefits|cotillion​\ ticket\ benefit|cotillion​\ ticket\ benefits|cotillion\ ticket\ bene​fit|cotillion\ ticket\ bene​fits|cotillion‌\ ticket\ benefit|cotillion‌\ ticket\ benefits|cotillion\ ticket\ bene‌fit|cotillion\ ticket\ bene‌fits|cotillion‍\ ticket\ benefit|cotillion‍\ ticket\ benefits|cotillion\ ticket\ bene‍fit|cotillion\ ticket\ bene‍fits|cotillion­\ ticket\ benefit|cotillion­\ ticket\ benefits|cotillion\ ticket\ bene­fit|cotillion\ ticket\ bene­fits|cotillion⁠\ ticket\ benefit|cotillion⁠\ ticket\ benefits|cotillion\ ticket\ bene⁠fit|cotillion\ ticket\ bene⁠fits|cotillion﻿\ ticket\ benefit|cotillion﻿\ ticket\ benefits|cotillion\ ticket\ bene﻿fit|cotillion\ ticket\ bene﻿fits|cotillion\ ticket\ benefit\ \&\ perks|cotillion\ ticket\ benefits\ \&\ perks|cotillion\ ticket\ benefit\ \+\ perks|cotillion\ ticket\ benefits\ \+\ perks|cotillion\ ticket\ benefit\ \&\ benefits|cotillion\ ticket\ benefits\ \&\ benefits|cotillion\ ticket\ benefit\ \+\ benefits|cotillion\ ticket\ benefits\ \+\ benefits|cotillion\ ticket\ benefit\ \&\ extras|cotillion\ ticket\ benefits\ \&\ extras|cotillion\ ticket\ benefit\ \+\ extras|cotillion\ ticket\ benefits\ \+\ extras|plus\ cotillion\ ticket\ benefit|plus\ cotillion\ ticket\ benefits|plus\ cotillion\ ticket\ benefit\ program|plus\ cotillion\ ticket\ benefits\ program|also\ cotillion\ ticket\ benefit|also\ cotillion\ ticket\ benefits|also\ cotillion\ ticket\ benefit\ program|also\ cotillion\ ticket\ benefits\ program|our\ cotillion\ ticket\ benefit\ scheme|our\ cotillion\ ticket\ benefits\ scheme|our\ cotillion\ ticket\ benefit\ perk|our\ cotillion\ ticket\ benefits\ perk|your\ cotillion\ ticket\ benefits\ program|your\ cotillion\ ticket\ benefits\ plan|your\ cotillion\ ticket\ benefit\ package|your\ cotillion\ ticket\ benefits\ package|your\ cotillion\ ticket\ benefit\ scheme|your\ cotillion\ ticket\ benefits\ scheme|your\ cotillion\ ticket\ benefit\ perk|your\ cotillion\ ticket\ benefits\ perk|the\ cotillion\ ticket\ benefits\ program|the\ cotillion\ ticket\ benefits\ scheme|the\ cotillion\ ticket\ benefits\ perk|a\ cotillion\ ticket\ benefits\ scheme|a\ cotillion\ ticket\ benefits\ perk|free\ cotillion\ ticket\ benefit\ package|free\ cotillion\ ticket\ benefits\ package|free\ cotillion\ ticket\ benefit\ scheme|free\ cotillion\ ticket\ benefits\ scheme|free\ cotillion\ ticket\ benefit\ perk|free\ cotillion\ ticket\ benefits\ perk|staff\ cotillion\ ticket\ benefits\ program|staff\ cotillion\ ticket\ benefit\ plan|staff\ cotillion\ ticket\ benefits\ plan|staff\ cotillion\ ticket\ benefit\ package|staff\ cotillion\ ticket\ benefits\ package|staff\ cotillion\ ticket\ benefit\ scheme|staff\ cotillion\ ticket\ benefits\ scheme|staff\ cotillion\ ticket\ benefit\ perk|staff\ cotillion\ ticket\ benefits\ perk|employee\ cotillion\ ticket\ benefits\ plan|employee\ cotillion\ ticket\ benefit\ package|employee\ cotillion\ ticket\ benefits\ package|employee\ cotillion\ ticket\ benefit\ scheme|employee\ cotillion\ ticket\ benefits\ scheme|employee\ cotillion\ ticket\ benefit\ perk|employee\ cotillion\ ticket\ benefits\ perk|monthly\ cotillion\ ticket\ benefit\ scheme|monthly\ cotillion\ ticket\ benefits\ scheme|monthly\ cotillion\ ticket\ benefit\ perk|monthly\ cotillion\ ticket\ benefits\ perk|annual\ cotillion\ ticket\ benefits\ program|annual\ cotillion\ ticket\ benefits\ plan|annual\ cotillion\ ticket\ benefits\ package|annual\ cotillion\ ticket\ benefit\ scheme|annual\ cotillion\ ticket\ benefits\ scheme|annual\ cotillion\ ticket\ benefit\ perk|annual\ cotillion\ ticket\ benefits\ perk|generous\ cotillion\ ticket\ benefits\ plan|generous\ cotillion\ ticket\ benefits\ package|generous\ cotillion\ ticket\ benefit\ scheme|generous\ cotillion\ ticket\ benefits\ scheme|generous\ cotillion\ ticket\ benefit\ perk|generous\ cotillion\ ticket\ benefits\ perk|paid\ cotillion\ ticket\ benefit\ program|paid\ cotillion\ ticket\ benefits\ program|paid\ cotillion\ ticket\ benefit\ plan|paid\ cotillion\ ticket\ benefits\ plan|paid\ cotillion\ ticket\ benefit\ package|paid\ cotillion\ ticket\ benefits\ package|paid\ cotillion\ ticket\ benefit\ scheme|paid\ cotillion\ ticket\ benefits\ scheme|paid\ cotillion\ ticket\ benefit\ perk|paid\ cotillion\ ticket\ benefits\ perk|includes\ cotillion\ ticket\ benefit\ program|includes\ cotillion\ ticket\ benefits\ program|includes\ cotillion\ ticket\ benefit\ plan|includes\ cotillion\ ticket\ benefits\ plan|includes\ cotillion\ ticket\ benefit\ package|includes\ cotillion\ ticket\ benefits\ package|includes\ cotillion\ ticket\ benefit\ scheme|includes\ cotillion\ ticket\ benefits\ scheme|includes\ cotillion\ ticket\ benefit\ perk|includes\ cotillion\ ticket\ benefits\ perk|with\ cotillion\ ticket\ benefit\ program|with\ cotillion\ ticket\ benefits\ program|with\ cotillion\ ticket\ benefit\ plan|with\ cotillion\ ticket\ benefits\ plan|with\ cotillion\ ticket\ benefit\ package|with\ cotillion\ ticket\ benefits\ package|with\ cotillion\ ticket\ benefit\ scheme|with\ cotillion\ ticket\ benefits\ scheme|with\ cotillion\ ticket\ benefit\ perk|with\ cotillion\ ticket\ benefits\ perk|cotillion\ ticket\ benefit\ for\ fiances|cotillion\ ticket\ benefits\ for\ fiances|cotillion\ ticket\ benefit\ for\ fiancees|cotillion\ ticket\ benefits\ for\ fiancees|cotillion\ ticket\ benefit\ for\ roommates|cotillion\ ticket\ benefits\ for\ roommates|cotillion\ ticket\ benefit\ for\ housemates|cotillion\ ticket\ benefits\ for\ housemates|cotillion\ ticket\ benefit\ for\ neighbors|cotillion\ ticket\ benefits\ for\ neighbors|cotillion\ ticket\ benefit\ for\ neighbours|cotillion\ ticket\ benefits\ for\ neighbours|cotillion\ ticket\ benefit\ for\ guests|cotillion\ ticket\ benefits\ for\ guests|cotillion\ ticket\ benefit\ for\ visitors|cotillion\ ticket\ benefits\ for\ visitors|cotillion\ ticket\ benefit\ lounge|cotillion\ ticket\ benefits\ lounge|cotillion\ ticket\ benefit\ room|cotillion\ ticket\ benefits\ room|cotillion\ ticket\ benefit\ space|cotillion\ ticket\ benefits\ space|cotillion\ ticket\ benefit\ area|cotillion\ ticket\ benefits\ area|cotillion\ ticket\ benefit\ zone|cotillion\ ticket\ benefits\ zone|cotillion\ ticket\ benefit\ corner|cotillion\ ticket\ benefits\ corner|cotillion\ ticket\ benefit\ hub|cotillion\ ticket\ benefits\ hub|cotillion\ ticket\ benefit\ club|cotillion\ ticket\ benefits\ club|cotillion\ ticket\ benefit\ \$4000|cotillion\ ticket\ benefits\ \$4000|cotillion\ ticket\ benefit\ worth\ \$4000|cotillion\ ticket\ benefits\ worth\ \$4000|cotillion\ ticket\ benefit\ up\ to\ \$4000|cotillion\ ticket\ benefits\ up\ to\ \$4000|cotillion\ ticket\ benefit\ \$725|cotillion\ ticket\ benefits\ \$725|cotillion\ ticket\ benefit\ \$775|cotillion\ ticket\ benefits\ \$775|cotillion\ ticket\ benefit\ every\ fortnight|cotillion\ ticket\ benefits\ every\ fortnight|cotillion\ ticket\ benefit\ fortnightly|cotillion\ ticket\ benefits\ fortnightly|cotillion\ ticket\ benefit\ biweekly|cotillion\ ticket\ benefits\ biweekly|cotillion\ ticket\ benefit\ every\ two\ weeks|cotillion\ ticket\ benefits\ every\ two\ weeks|cotillion\ ticket\ benefit\ every\ two\ months|cotillion\ ticket\ benefits\ every\ two\ months|cotillion\ ticket\ benefit\~|cotillion\ ticket\ benefits\~|cotillion\ ticket\ benefit\*|cotillion\ ticket\ benefits\*|cotillion\ ticket\ benefit\ for\ landlords|cotillion\ ticket\ benefits\ for\ landlords|cotillion\ ticket\ benefit\ for\ landladies|cotillion\ ticket\ benefits\ for\ landladies|cotillion\ ticket\ benefit\ for\ tenants|cotillion\ ticket\ benefits\ for\ tenants|cotillion\ ticket\ benefit\ for\ renters|cotillion\ ticket\ benefits\ for\ renters|cotillion\ ticket\ benefit\ for\ homeowners|cotillion\ ticket\ benefits\ for\ homeowners|cotillion\ ticket\ benefit\ for\ residents|cotillion\ ticket\ benefits\ for\ residents|cotillion\ ticket\ benefit\ for\ occupants|cotillion\ ticket\ benefits\ for\ occupants|cotillion\ ticket\ benefit\ for\ dwellers|cotillion\ ticket\ benefits\ for\ dwellers|cotillion\ ticket\ benefit\ for\ lodgers|cotillion\ ticket\ benefits\ for\ lodgers|cotillion\ ticket\ benefit\ for\ boarders|cotillion\ ticket\ benefits\ for\ boarders|cotillion\ ticket\ benefit\ arena|cotillion\ ticket\ benefits\ arena|cotillion\ ticket\ benefit\ stadium|cotillion\ ticket\ benefits\ stadium|cotillion\ ticket\ benefit\ venue|cotillion\ ticket\ benefits\ venue|cotillion\ ticket\ benefit\ campus|cotillion\ ticket\ benefits\ campus|cotillion\ ticket\ benefit\ facility|cotillion\ ticket\ benefits\ facility|cotillion\ ticket\ benefit\ complex|cotillion\ ticket\ benefits\ complex|cotillion\ ticket\ benefit\ pavilion|cotillion\ ticket\ benefits\ pavilion|cotillion\ ticket\ benefit\ terrace|cotillion\ ticket\ benefits\ terrace|cotillion\ ticket\ benefit\ balcony|cotillion\ ticket\ benefits\ balcony|cotillion\ ticket\ benefit\ deck|cotillion\ ticket\ benefits\ deck|cotillion\ ticket\ benefit\ patio|cotillion\ ticket\ benefits\ patio|cotillion\ ticket\ benefit\ \$4500|cotillion\ ticket\ benefits\ \$4500|cotillion\ ticket\ benefit\ worth\ \$4500|cotillion\ ticket\ benefits\ worth\ \$4500|cotillion\ ticket\ benefit\ up\ to\ \$4500|cotillion\ ticket\ benefits\ up\ to\ \$4500|cotillion\ ticket\ benefit\ \$825|cotillion\ ticket\ benefits\ \$825|cotillion\ ticket\ benefit\ \$875|cotillion\ ticket\ benefits\ \$875|cotillion\ ticket\ benefit\ each\ quarter|cotillion\ ticket\ benefits\ each\ quarter|cotillion\ ticket\ benefit\ per\ quarter|cotillion\ ticket\ benefits\ per\ quarter|cotillion\ ticket\ benefit\ every\ semester|cotillion\ ticket\ benefits\ every\ semester|cotillion\ ticket\ benefit\ each\ semester|cotillion\ ticket\ benefits\ each\ semester|cotillion\ ticket\ benefit\ per\ semester|cotillion\ ticket\ benefits\ per\ semester|cotillion\ ticket\ benefit\ every\ trimester|cotillion\ ticket\ benefits\ every\ trimester|cotillion\ ticket\ benefit\^|cotillion\ ticket\ benefits\^|cotillion\ ticket\ benefit\#|cotillion\ ticket\ benefits\#|cotillion\ ticket\ benefit@|cotillion\ ticket\ benefits@|•cotillion\ ticket\ benefit|•cotillion\ ticket\ benefits|\*\ cotillion\ ticket\ benefit|\*\ cotillion\ ticket\ benefits|>\ cotillion\ ticket\ benefit|>\ cotillion\ ticket\ benefits|—\ cotillion\ ticket\ benefit|—\ cotillion\ ticket\ benefits|–\ cotillion\ ticket\ benefit|–\ cotillion\ ticket\ benefits|enjoy\ cotillion\ ticket\ benefit|enjoy\ cotillion\ ticket\ benefits|enjoy\ cotillion\ ticket\ benefit\ program|enjoy\ cotillion\ ticket\ benefits\ program|get\ cotillion\ ticket\ benefit|get\ cotillion\ ticket\ benefits|get\ cotillion\ ticket\ benefit\ program|get\ cotillion\ ticket\ benefits\ program|receive\ cotillion\ ticket\ benefit|receive\ cotillion\ ticket\ benefits|receive\ cotillion\ ticket\ benefit\ program|receive\ cotillion\ ticket\ benefits\ program|offering\ cotillion\ ticket\ benefit|offering\ cotillion\ ticket\ benefits|offering\ cotillion\ ticket\ benefit\ program|offering\ cotillion\ ticket\ benefits\ program|providing\ cotillion\ ticket\ benefit|providing\ cotillion\ ticket\ benefits|providing\ cotillion\ ticket\ benefit\ program|providing\ cotillion\ ticket\ benefits\ program|featuring\ cotillion\ ticket\ benefit|featuring\ cotillion\ ticket\ benefits|featuring\ cotillion\ ticket\ benefit\ program|featuring\ cotillion\ ticket\ benefits\ program|cotillion\ ticket\ benefit\ \&\ rewards|cotillion\ ticket\ benefits\ \&\ rewards|cotillion\ ticket\ benefit\ \+\ rewards|cotillion\ ticket\ benefits\ \+\ rewards|cotillion\ ticket\ benefit\ \&\ savings|cotillion\ ticket\ benefits\ \&\ savings|cotillion\ ticket\ benefit\ \+\ savings|cotillion\ ticket\ benefits\ \+\ savings|cotillion\ ticket\ benefit\ \&\ discounts|cotillion\ ticket\ benefits\ \&\ discounts|cotillion\ ticket\ benefit\ \+\ discounts|cotillion\ ticket\ benefits\ \+\ discounts|‹cotillion\ ticket\ benefit›|‹cotillion\ ticket\ benefits›|„cotillion\ ticket\ benefit“|„cotillion\ ticket\ benefits“|〈cotillion\ ticket\ benefit〉|〈cotillion\ ticket\ benefits〉|​cotillion\ ticket\ benefit|​cotillion\ ticket\ benefits|cotillion\ ticket\ benefit​|cotillion\ ticket\ benefits​|⁠cotillion\ ticket\ benefit|⁠cotillion\ ticket\ benefits|cotillion\ ticket\ benefit⁠|cotillion\ ticket\ benefits⁠|﻿cotillion\ ticket\ benefit|﻿cotillion\ ticket\ benefits|cotillion\ ticket\ benefit﻿|cotillion\ ticket\ benefits﻿|great\ cotillion\ ticket\ benefit|great\ cotillion\ ticket\ benefits|great\ cotillion\ ticket\ benefit\ program|discounted\ cotillion\ ticket\ benefit|discounted\ cotillion\ ticket\ benefits|discounted\ cotillion\ ticket\ benefit\ program|employer\-paid\ cotillion\ ticket\ benefit|employer\-paid\ cotillion\ ticket\ benefits|employer\-paid\ cotillion\ ticket\ benefit\ program|company\-paid\ cotillion\ ticket\ benefit|company\-paid\ cotillion\ ticket\ benefits|company\-paid\ cotillion\ ticket\ benefit\ program|exclusive\ cotillion\ ticket\ benefit|exclusive\ cotillion\ ticket\ benefits|exclusive\ cotillion\ ticket\ benefit\ program|premium\ cotillion\ ticket\ benefit|premium\ cotillion\ ticket\ benefits|premium\ cotillion\ ticket\ benefit\ program|cotillion\ ticket\ benefit\ after\ probation|cotillion\ ticket\ benefits\ after\ probation|cotillion\ ticket\ benefit\ for\ part\-time\ employees|cotillion\ ticket\ benefits\ for\ part\-time\ employees|cotillion\ ticket\ benefit\ for\ full\-time\ employees|cotillion\ ticket\ benefits\ for\ full\-time\ employees|cotillion\ ticket\ benefit\?\?|cotillion\ ticket\ benefits\?\?|cotillion\ ticket\ benefits!\?|cotillion\ ticket\ benefit\ for\ customers|cotillion\ ticket\ benefits\ for\ customers|cotillion\ ticket\ benefit\ for\ clients|cotillion\ ticket\ benefits\ for\ clients|cotillion\ ticket\ benefits\ for\ members|cotillion\ ticket\ benefit\ for\ subscribers|cotillion\ ticket\ benefits\ for\ subscribers|cotillion\ ticket\ benefit\ for\ patrons|cotillion\ ticket\ benefits\ for\ patrons|cotillion\ ticket\ benefit\ for\ shoppers|cotillion\ ticket\ benefits\ for\ shoppers|cotillion\ ticket\ benefit\ for\ buyers|cotillion\ ticket\ benefits\ for\ buyers|cotillion\ ticket\ benefit\ for\ users|cotillion\ ticket\ benefits\ for\ users|cotillion\ ticket\ benefit\ studio|cotillion\ ticket\ benefits\ studio|cotillion\ ticket\ benefit\ gymnasium|cotillion\ ticket\ benefits\ gymnasium|cotillion\ ticket\ benefit\ courtyard|cotillion\ ticket\ benefits\ courtyard|cotillion\ ticket\ benefit\ garden|cotillion\ ticket\ benefits\ garden|cotillion\ ticket\ benefit\ rooftop|cotillion\ ticket\ benefits\ rooftop|cotillion\ ticket\ benefit\ clubhouse|cotillion\ ticket\ benefits\ clubhouse|cotillion\ ticket\ benefit\ lodge|cotillion\ ticket\ benefits\ lodge|cotillion\ ticket\ benefit\ resort|cotillion\ ticket\ benefits\ resort|cotillion\ ticket\ benefit\ \$5000|cotillion\ ticket\ benefits\ \$5000|cotillion\ ticket\ benefit\ worth\ \$5000|cotillion\ ticket\ benefits\ worth\ \$5000|cotillion\ ticket\ benefit\ up\ to\ \$5000|cotillion\ ticket\ benefits\ up\ to\ \$5000|cotillion\ ticket\ benefit\ \$925|cotillion\ ticket\ benefits\ \$925|cotillion\ ticket\ benefit\ \$975|cotillion\ ticket\ benefits\ \$975|cotillion\ ticket\ benefit\ per\ annum|cotillion\ ticket\ benefits\ per\ annum|cotillion\ ticket\ benefit\ each\ trimester|cotillion\ ticket\ benefits\ each\ trimester|cotillion\ ticket\ benefit\ per\ trimester|cotillion\ ticket\ benefits\ per\ trimester|cotillion\ ticket\ benefit\ every\ academic\ year|cotillion\ ticket\ benefits\ every\ academic\ year|cotillion\ ticket\ benefit\ each\ academic\ year|cotillion\ ticket\ benefits\ each\ academic\ year|claim\ cotillion\ ticket\ benefit|claim\ cotillion\ ticket\ benefits|redeem\ cotillion\ ticket\ benefit|redeem\ cotillion\ ticket\ benefits|unlock\ cotillion\ ticket\ benefit|unlock\ cotillion\ ticket\ benefits|access\ cotillion\ ticket\ benefit|access\ cotillion\ ticket\ benefits|explore\ cotillion\ ticket\ benefit|explore\ cotillion\ ticket\ benefits|discover\ cotillion\ ticket\ benefit|discover\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ \&\ bonuses|cotillion\ ticket\ benefits\ \&\ bonuses|cotillion\ ticket\ benefit\ \+\ bonuses|cotillion\ ticket\ benefits\ \+\ bonuses|cotillion\ ticket\ benefit\ \&\ offers|cotillion\ ticket\ benefits\ \&\ offers|cotillion\ ticket\ benefit\ \+\ offers|cotillion\ ticket\ benefits\ \+\ offers|cotillion\ ticket\ benefit\ \&\ deals|cotillion\ ticket\ benefits\ \&\ deals|cotillion\ ticket\ benefit\ \+\ deals|cotillion\ ticket\ benefits\ \+\ deals|《cotillion\ ticket\ benefit》|《cotillion\ ticket\ benefits》|「cotillion\ ticket\ benefit」|「cotillion\ ticket\ benefits」|【cotillion\ ticket\ benefit】|【cotillion\ ticket\ benefits】|cotillion\ ticket\ benefit%|cotillion\ ticket\ benefits%|amazing\ cotillion\ ticket\ benefit|amazing\ cotillion\ ticket\ benefits|amazing\ cotillion\ ticket\ benefit\ program|wonderful\ cotillion\ ticket\ benefit|wonderful\ cotillion\ ticket\ benefits|wonderful\ cotillion\ ticket\ benefit\ program|outstanding\ cotillion\ ticket\ benefit|outstanding\ cotillion\ ticket\ benefits|outstanding\ cotillion\ ticket\ benefit\ program|exceptional\ cotillion\ ticket\ benefit|exceptional\ cotillion\ ticket\ benefits|exceptional\ cotillion\ ticket\ benefit\ program|special\ cotillion\ ticket\ benefit|special\ cotillion\ ticket\ benefits|special\ cotillion\ ticket\ benefit\ program|unique\ cotillion\ ticket\ benefit|unique\ cotillion\ ticket\ benefits|unique\ cotillion\ ticket\ benefit\ program|\$200\ cotillion\ ticket\ benefit|\$200\ cotillion\ ticket\ benefits|\$500\ cotillion\ ticket\ benefit|\$500\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ up\ to\ \$500|cotillion\ ticket\ benefits\ up\ to\ \$500|cotillion\ ticket\ benefit\ on\ fridays|cotillion\ ticket\ benefits\ on\ fridays|cotillion\ ticket\ benefit\ on\ weekends|cotillion\ ticket\ benefits\ on\ weekends|cotillion\ ticket\ benefit\ every\ friday|cotillion\ ticket\ benefit\ each\ friday|cotillion\ ticket\ benefit\ for\ athletes|cotillion\ ticket\ benefits\ for\ athletes|cotillion\ ticket\ benefit\ for\ players|cotillion\ ticket\ benefits\ for\ players|cotillion\ ticket\ benefit\ for\ coaches|cotillion\ ticket\ benefits\ for\ coaches|cotillion\ ticket\ benefit\ for\ referees|cotillion\ ticket\ benefits\ for\ referees|cotillion\ ticket\ benefit\ for\ spectators|cotillion\ ticket\ benefits\ for\ spectators|cotillion\ ticket\ benefit\ for\ fans|cotillion\ ticket\ benefits\ for\ fans|cotillion\ ticket\ benefit\ for\ supporters|cotillion\ ticket\ benefits\ for\ supporters|cotillion\ ticket\ benefit\ field|cotillion\ ticket\ benefits\ field|cotillion\ ticket\ benefit\ court|cotillion\ ticket\ benefits\ court|cotillion\ ticket\ benefit\ pitch|cotillion\ ticket\ benefits\ pitch|cotillion\ ticket\ benefit\ rink|cotillion\ ticket\ benefits\ rink|cotillion\ ticket\ benefit\ pool|cotillion\ ticket\ benefits\ pool|cotillion\ ticket\ benefit\ track|cotillion\ ticket\ benefits\ track|cotillion\ ticket\ benefit\ trail|cotillion\ ticket\ benefits\ trail|cotillion\ ticket\ benefit\ beach|cotillion\ ticket\ benefits\ beach|cotillion\ ticket\ benefit\ \$5500|cotillion\ ticket\ benefits\ \$5500|cotillion\ ticket\ benefit\ worth\ \$5500|cotillion\ ticket\ benefits\ worth\ \$5500|cotillion\ ticket\ benefit\ up\ to\ \$5500|cotillion\ ticket\ benefits\ up\ to\ \$5500|cotillion\ ticket\ benefit\ \$1025|cotillion\ ticket\ benefits\ \$1025|cotillion\ ticket\ benefit\ \$1075|cotillion\ ticket\ benefits\ \$1075|cotillion\ ticket\ benefit\ each\ season|cotillion\ ticket\ benefits\ each\ season|cotillion\ ticket\ benefit\ per\ season|cotillion\ ticket\ benefits\ per\ season|cotillion\ ticket\ benefit\ every\ term|cotillion\ ticket\ benefits\ every\ term|cotillion\ ticket\ benefit\ each\ term|cotillion\ ticket\ benefits\ each\ term|cotillion\ ticket\ benefit\ per\ term|cotillion\ ticket\ benefits\ per\ term|join\ cotillion\ ticket\ benefit|join\ cotillion\ ticket\ benefits|try\ cotillion\ ticket\ benefit|try\ cotillion\ ticket\ benefits|book\ cotillion\ ticket\ benefit|book\ cotillion\ ticket\ benefits|reserve\ cotillion\ ticket\ benefit|reserve\ cotillion\ ticket\ benefits|schedule\ cotillion\ ticket\ benefit|schedule\ cotillion\ ticket\ benefits|attend\ cotillion\ ticket\ benefit|attend\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ \&\ prizes|cotillion\ ticket\ benefits\ \&\ prizes|cotillion\ ticket\ benefit\ \+\ prizes|cotillion\ ticket\ benefits\ \+\ prizes|cotillion\ ticket\ benefit\ \&\ gifts|cotillion\ ticket\ benefits\ \&\ gifts|cotillion\ ticket\ benefit\ \+\ gifts|cotillion\ ticket\ benefits\ \+\ gifts|cotillion\ ticket\ benefit\ \&\ treats|cotillion\ ticket\ benefits\ \&\ treats|cotillion\ ticket\ benefit\ \+\ treats|cotillion\ ticket\ benefits\ \+\ treats|〔cotillion\ ticket\ benefit〕|〔cotillion\ ticket\ benefits〕|『cotillion\ ticket\ benefit』|『cotillion\ ticket\ benefits』|cotillion\ ticket\ benefit_|cotillion\ ticket\ benefits_|cotillion\ ticket\ benefit>|cotillion\ ticket\ benefits>|our\ weekly\ cotillion\ ticket\ benefit|our\ weekly\ cotillion\ ticket\ benefits|our\ monthly\ cotillion\ ticket\ benefit|our\ monthly\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefits\ of\ \$75|weekly\ cotillion\ ticket\ benefits\ package|cotillion\ ticket\ benefit\ for\ casual\ staff|cotillion\ ticket\ benefits\ for\ casual\ staff|cotillion\ ticket\ benefit\ for\ agency\ staff|cotillion\ ticket\ benefits\ for\ agency\ staff|cotillion\ ticket\ benefit\ for\ associates|cotillion\ ticket\ benefits\ for\ associates|cotillion\ ticket\ benefit\ for\ consultants|cotillion\ ticket\ benefits\ for\ consultants|cotillion\ ticket\ benefit\ for\ bar\ staff|cotillion\ ticket\ benefits\ for\ bar\ staff|cotillion\ ticket\ benefit\ for\ leadership|cotillion\ ticket\ benefits\ for\ leadership|cotillion\ ticket\ benefit\ for\ supervisors|cotillion\ ticket\ benefits\ for\ supervisors|cotillion\ ticket\ benefit\ of\ 200\ dollars|cotillion\ ticket\ benefits\ of\ 200\ dollars|cotillion\ ticket\ benefit\ for\ employees\ only|cotillion\ ticket\ benefits\ for\ employees\ only|cotillion\ ticket\ benefit\ up\ to\ \$50|cotillion\ ticket\ benefits\ up\ to\ \$50|cotillion\ ticket\ benefit\ \$50|cotillion\ ticket\ benefits\ \$50|cotillion\ ticket\ benefit\ \-\ free|cotillion\ ticket\ benefits\ \-\ free|cotillion\ ticket\ benefit\ starting\ now|cotillion\ ticket\ benefits\ starting\ now|unlimited\ cotillion\ ticket\ benefit|unlimited\ cotillion\ ticket\ benefits|unlimited\ cotillion\ ticket\ benefit\ program|full\ cotillion\ ticket\ benefit|full\ cotillion\ ticket\ benefits|full\ cotillion\ ticket\ benefit\ program|comprehensive\ cotillion\ ticket\ benefit|comprehensive\ cotillion\ ticket\ benefits|comprehensive\ cotillion\ ticket\ benefit\ program|onsite\ cotillion\ ticket\ benefit|onsite\ cotillion\ ticket\ benefits|onsite\ cotillion\ ticket\ benefit\ program|on\-site\ cotillion\ ticket\ benefit|on\-site\ cotillion\ ticket\ benefits|on\-site\ cotillion\ ticket\ benefit\ program|cotillion\ ticket\ benefit\ programme|cotillion\ ticket\ benefits\ programme|cotillion\ ticket\ benefit\ programmes|cotillion\ ticket\ benefit\ \(annual\)|cotillion\ ticket\ benefits\ \(annual\)|cotillion\ ticket\ benefit\ covered|cotillion\ ticket\ benefits\ covered|cotillion\ ticket\ benefit\ upon\ joining|cotillion\ ticket\ benefits\ upon\ joining|cotillion\ ticket\ benefit\ on\ joining|cotillion\ ticket\ benefit\ when\ you\ join|cotillion\ ticket\ benefit\ program:|cotillion\ ticket\ benefit\ program\?|cotillion\ ticket\ benefits\ program:|\*\*cotillion\ ticket\ benefit\ program\*\*|\*cotillion\ ticket\ benefit\ program\*|cotillion\ ticket\ benefit\ deals|cotillion\ ticket\ benefit\ offers|cotillion\ ticket\ benefits\ deals|cotillion\ ticket\ benefits\ offers|cotillion\ ticket\ benefit\ included\?|cotillion\ ticket\ benefits\ included\?|cotillion\ ticket\ benefit\ guaranteed|cotillion\ ticket\ benefits\ guaranteed|cotillion\ ticket\ benefit\ on\ us|cotillion\ ticket\ benefits\ on\ us|cotillion\ ticket\ benefit\ too|cotillion\ ticket\ benefits\ too|cotillion\ ticket\ benefit\ in\ pay|cotillion\ ticket\ benefits\ in\ pay|cotillion\ ticket\ benefit\ \(level\ 2\)|cotillion\ ticket\ benefits\ \(level\ 2\)|cotillion\ ticket\ benefit\ level\ 2|cotillion\ ticket\ benefits\ level\ 2|cotillion\ ticket\ benefit\ \(level\ 3\)|cotillion\ ticket\ benefit\ level\ 3|cotillion\ ticket\ benefit\ \(optional\)|cotillion\ ticket\ benefits\ \(optional\)|cotillion\ ticket\ benefit\ \(voluntary\)|cotillion\ ticket\ benefits\ \(voluntary\)|cotillion\ ticket\ benefit\ \(elective\)|cotillion\ ticket\ benefits\ \(elective\)|cotillion\ ticket\ benefit\ \(extra\)|cotillion\ ticket\ benefits\ \(extra\)|cotillion\ ticket\ benefit\ \(bonus\)|cotillion\ ticket\ benefits\ \(bonus\)|cotillion\ ticket\ benefit\ \(additional\)|cotillion\ ticket\ benefits\ \(additional\)|cotillion\ ticket\ benefit\ \(available\)|cotillion\ ticket\ benefits\ \(available\)|cotillion\ ticket\ benefit\ \(offered\)|cotillion\ ticket\ benefits\ \(offered\)|cotillion\ ticket\ benefit\ \(provided\)|cotillion\ ticket\ benefits\ \(provided\)|cotillion\ ticket\ benefit\ \(complimentary\)|cotillion\ ticket\ benefits\ \(complimentary\)|cotillion\ ticket\ benefit\ \(free\ of\ charge\)|cotillion\ ticket\ benefits\ \(free\ of\ charge\)|cotillion\ ticket\ benefit\ \(at\ no\ cost\)|cotillion\ ticket\ benefits\ \(at\ no\ cost\)|cotillion\ ticket\ benefit\ \(where\ applicable\)|cotillion\ ticket\ benefits\ \(where\ applicable\)|cotillion\ ticket\ benefit\ \(subject\ to\ availability\)|cotillion\ ticket\ benefits\ \(subject\ to\ availability\)|cotillion\ ticket\ benefit\ \(terms\ apply\)|cotillion\ ticket\ benefits\ \(terms\ apply\)|cotillion\ ticket\ benefit\ optional|cotillion\ ticket\ benefits\ optional|optional\ cotillion\ ticket\ benefit|optional\ cotillion\ ticket\ benefits|cotillion\ ticket\ optional\ benefit|cotillion\ ticket\ optional\ benefits|cotillion\ ticket\ benefit\ as\ an\ extra|cotillion\ ticket\ benefits\ as\ an\ extra|cotillion\ ticket\ benefit\ as\ a\ bonus|cotillion\ ticket\ benefits\ as\ a\ bonus|cotillion\ ticket\ benefit\ where\ applicable|cotillion\ ticket\ benefits\ where\ applicable|cotillion\ ticket\ benefit\ subject\ to\ availability|cotillion\ ticket\ benefits\ subject\ to\ availability|cotillion\ ticket\ benefit\ terms\ apply|cotillion\ ticket\ benefits\ terms\ apply|cotillion\ ticket\ benefit\ at\ no\ extra\ cost|cotillion\ ticket\ benefits\ at\ no\ extra\ cost|cotillion\ ticket\ benefit\ free\ of\ charge|cotillion\ ticket\ benefits\ free\ of\ charge|cotillion\ ticket\ benefit\ at\ no\ charge|cotillion\ ticket\ benefits\ at\ no\ charge|cotillion\ ticket\ benefit\ as\ part\ of\ compensation|cotillion\ ticket\ benefits\ as\ part\ of\ compensation|cotillion\ ticket\ benefit\ available\ now|cotillion\ ticket\ benefits\ available\ now|cotillion\ ticket\ benefit\ to\ employees|cotillion\ ticket\ benefits\ to\ employees|cotillion\ ticket\ benefit\ offering|cotillion\ ticket\ benefits\ offering|cotillion\ ticket\ benefit\ as\ well|cotillion\ ticket\ benefits\ as\ well|cotillion\ ticket\ benefit\ daily|cotillion\ ticket\ benefits\ daily|cotillion\ ticket\ benefit\ at\ work|cotillion\ ticket\ benefits\ at\ work|cotillion\ ticket\ benefit\ on\ site|cotillion\ ticket\ benefits\ on\ site|cotillion\ ticket\ benefit\ program\ at\ work|cotillion\ ticket\ benefit\ program\ on\ site|cotillion\ ticket\ benefit—included|cotillion\ ticket\ benefits—included|cotillion\ ticket\ benefit\ \&\ program|cotillion\ ticket\ benefits\ \&\ program|cotillion\ ticket\ benefit\ \(no\ cost\)|cotillion\ ticket\ benefits\ \(no\ cost\)|cotillion\ ticket\ benefit\ for\ the\ season|cotillion\ ticket\ benefits\ for\ the\ season|cotillion\ ticket\ benefit\ annual|cotillion\ ticket\ benefits\ annual|eligible\ for\ cotillion\ ticket\ benefit|eligible\ for\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ eligible|cotillion\ ticket\ benefits\ eligible|free\ cotillion\ ticket\ benefit\ \(optional\)|free\ cotillion\ ticket\ benefits\ \(optional\)|cotillion\ ticket\ benefit\ \(perk\)|cotillion\ ticket\ benefits\ \(perk\)|cotillion\ ticket\ benefit\ \(yearly\)|cotillion\ ticket\ benefits\ \(yearly\)|cotillion\ ticket\ benefit\ \(seasonal\)|cotillion\ ticket\ benefits\ \(seasonal\)|cotillion\ ticket\ benefit\ \(unlimited\)|cotillion\ ticket\ benefits\ \(unlimited\)|cotillion\ ticket\ benefit\ \(for\ all\)|cotillion\ ticket\ benefits\ \(for\ all\)|cotillion\ ticket\ benefit\ \(season\)|cotillion\ ticket\ benefits\ \(season\)|cotillion\ ticket\ benefit\ for\ cousin|cotillion\ ticket\ benefits\ for\ cousin|cotillion\ ticket\ benefit\ for\ son|cotillion\ ticket\ benefits\ for\ son|cotillion\ ticket\ benefit\ for\ daughter|cotillion\ ticket\ benefits\ for\ daughter|cotillion\ ticket\ benefit\ for\ brother|cotillion\ ticket\ benefits\ for\ brother|cotillion\ ticket\ benefit\ for\ sister|cotillion\ ticket\ benefits\ for\ sister|cotillion\ ticket\ benefit\ for\ husband|cotillion\ ticket\ benefits\ for\ husband|cotillion\ ticket\ benefit\ for\ wife|cotillion\ ticket\ benefits\ for\ wife|cotillion\ ticket\ benefit\ for\ niece|cotillion\ ticket\ benefits\ for\ niece|cotillion\ ticket\ benefit\ for\ nephew|cotillion\ ticket\ benefits\ for\ nephew|cotillion\ ticket\ benefit\ for\ uncle|cotillion\ ticket\ benefits\ for\ uncle|cotillion\ ticket\ benefit\ for\ aunt|cotillion\ ticket\ benefits\ for\ aunt|cotillion\ ticket\ benefit\ for\ grandchild|cotillion\ ticket\ benefits\ for\ grandchild|cotillion\ ticket\ benefit\ for\ sibling|cotillion\ ticket\ benefits\ for\ sibling|cotillion\ ticket\ benefit\ for\ parent|cotillion\ ticket\ benefits\ for\ parent|cotillion\ ticket\ benefit\ for\ mother|cotillion\ ticket\ benefits\ for\ mother|cotillion\ ticket\ benefit\ for\ father|cotillion\ ticket\ benefits\ for\ father|cotillion\ ticket\ benefit\ for\ child|cotillion\ ticket\ benefits\ for\ child|cotillion\ ticket\ benefit\ for\ spouse|cotillion\ ticket\ benefits\ for\ spouse|cotillion\ ticket\ benefit\ for\ partner|cotillion\ ticket\ benefits\ for\ partner|cotillion\ ticket\ benefit\ for\ dependent|cotillion\ ticket\ benefits\ for\ dependent|cotillion\ ticket\ benefit\ for\ retiree|cotillion\ ticket\ benefits\ for\ retiree|cotillion\ ticket\ benefit\ for\ veteran|cotillion\ ticket\ benefits\ for\ veteran|cotillion\ ticket\ benefit\ for\ senior|cotillion\ ticket\ benefits\ for\ senior|cotillion\ ticket\ benefit\ for\ grandparent|cotillion\ ticket\ benefits\ for\ grandparent|cotillion\ ticket\ benefit\ for\ toddler|cotillion\ ticket\ benefits\ for\ toddler|cotillion\ ticket\ benefit\ for\ infant|cotillion\ ticket\ benefits\ for\ infant|cotillion\ ticket\ benefit\ for\ baby|cotillion\ ticket\ benefits\ for\ baby|cotillion\ ticket\ benefit\ for\ teen|cotillion\ ticket\ benefits\ for\ teen|cotillion\ ticket\ benefit\ for\ teenager|cotillion\ ticket\ benefits\ for\ teenager|cotillion\ ticket\ benefit\ for\ adult|cotillion\ ticket\ benefits\ for\ adult|cotillion\ ticket\ benefit\ for\ woman|cotillion\ ticket\ benefits\ for\ woman|cotillion\ ticket\ benefit\ for\ man|cotillion\ ticket\ benefits\ for\ man|cotillion\ ticket\ benefit\ for\ girl|cotillion\ ticket\ benefits\ for\ girl|cotillion\ ticket\ benefit\ for\ boy|cotillion\ ticket\ benefits\ for\ boy|cotillion\ ticket\ benefit\ for\ your\ family|cotillion\ ticket\ benefits\ for\ your\ family|cotillion\ ticket\ benefit\ for\ family|cotillion\ ticket\ benefits\ for\ family|cotillion\ ticket\ benefit\ for\ your\ friends|cotillion\ ticket\ benefits\ for\ your\ friends|cotillion\ ticket\ benefit\ program\ included|cotillion\ ticket\ benefits\ program\ included|cotillion\ ticket\ benefit\ package\ included|cotillion\ ticket\ benefits\ package\ included|cotillion\ ticket\ benefit\ plan\ included|cotillion\ ticket\ benefits\ plan\ included|cotillion\ ticket\ benefit\ for\ coworkers|cotillion\ ticket\ benefits\ for\ coworkers|cotillion\ ticket\ benefit\ for\ co\-workers|cotillion\ ticket\ benefits\ for\ co\-workers|cotillion\ ticket\ benefit\ for\ coworker|cotillion\ ticket\ benefits\ for\ coworker|cotillion\ ticket\ benefit\ tomorrow|cotillion\ ticket\ benefits\ tomorrow|cotillion\ ticket\ benefit\ forever|cotillion\ ticket\ benefits\ forever|cotillion\ ticket\ benefit\ plus|cotillion\ ticket\ benefits\ plus|cotillion\ ticket\ benefit\ tonight|cotillion\ ticket\ benefits\ tonight|cotillion\ ticket\ benefit\ always|cotillion\ ticket\ benefits\ always|cotillion\ ticket\ benefit\ gym|cotillion\ ticket\ benefits\ gym|cotillion\ ticket\ benefit\ \(gym\)|cotillion\ ticket\ benefits\ \(gym\)|cotillion\ ticket\ benefit\ for\ friend|cotillion\ ticket\ benefits\ for\ friend|cotillion\ ticket\ benefit\ for\ friends|cotillion\ ticket\ benefits\ for\ friends|cotillion\ ticket\ benefit\ for\ grandma|cotillion\ ticket\ benefits\ for\ grandma|cotillion\ ticket\ benefit\ for\ grandpa|cotillion\ ticket\ benefits\ for\ grandpa|cotillion\ ticket\ benefit\ for\ roommate|cotillion\ ticket\ benefits\ for\ roommate|cotillion\ ticket\ benefit\ for\ boyfriend|cotillion\ ticket\ benefits\ for\ boyfriend|cotillion\ ticket\ benefit\ for\ girlfriend|cotillion\ ticket\ benefits\ for\ girlfriend|cotillion\ ticket\ benefit\ of\ \$650|cotillion\ ticket\ benefits\ of\ \$650|cotillion\ ticket\ benefit\ worth\ \$650|cotillion\ ticket\ benefits\ worth\ \$650|cotillion\ ticket\ benefit\ up\ to\ \$650|cotillion\ ticket\ benefits\ up\ to\ \$650|cotillion\ ticket\ benefit\ \$650|cotillion\ ticket\ benefits\ \$650|cotillion\ ticket\ benefit\ of\ \$750|cotillion\ ticket\ benefits\ of\ \$750|cotillion\ ticket\ benefit\ worth\ \$750|cotillion\ ticket\ benefits\ worth\ \$750|cotillion\ ticket\ benefit\ up\ to\ \$750|cotillion\ ticket\ benefits\ up\ to\ \$750|cotillion\ ticket\ benefit\ \$750|cotillion\ ticket\ benefits\ \$750|cotillion\ ticket\ benefit\ of\ \$850|cotillion\ ticket\ benefits\ of\ \$850|cotillion\ ticket\ benefit\ worth\ \$850|cotillion\ ticket\ benefits\ worth\ \$850|cotillion\ ticket\ benefit\ up\ to\ \$850|cotillion\ ticket\ benefits\ up\ to\ \$850|cotillion\ ticket\ benefit\ \$850|cotillion\ ticket\ benefits\ \$850|cotillion\ ticket\ benefit\ \(pool\)|cotillion\ ticket\ benefits\ \(pool\)|cotillion\ ticket\ benefit\ \(court\)|cotillion\ ticket\ benefits\ \(court\)|cotillion\ ticket\ benefit\ \(field\)|cotillion\ ticket\ benefits\ \(field\)|cotillion\ ticket\ benefit\ \(track\)|cotillion\ ticket\ benefits\ \(track\)|cotillion\ ticket\ benefit\ \(rink\)|cotillion\ ticket\ benefits\ \(rink\)|cotillion\ ticket\ benefit\ \(studio\)|cotillion\ ticket\ benefits\ \(studio\)|cotillion\ ticket\ benefit"|cotillion\ ticket\ benefits"|cotillion\ ticket\ benefit'|cotillion\ ticket\ benefits'|cotillion\ ticket\ benefit\]|cotillion\ ticket\ benefits\]|cotillion\ ticket\ benefit\}|cotillion\ ticket\ benefits\}|cotillion\ ticket\ benefit”|cotillion\ ticket\ benefits”|cotillion\ ticket\ benefit’|cotillion\ ticket\ benefits’|cotillion\ ticket\ benefit»|cotillion\ ticket\ benefits»|employer\ cotillion\ ticket\ benefit|employer\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ paid|cotillion\ ticket\ benefits\ paid|cotillion\ ticket\ benefit\ quarterly|cotillion\ ticket\ benefits\ quarterly|cotillion\ ticket\ benefit\ 2x\ a\ month|cotillion\ ticket\ benefits\ 2x\ a\ month|cotillion\ ticket\ benefit\ 2x\ per\ month|cotillion\ ticket\ benefits\ 2x\ per\ month|cotillion\ ticket\ benefit\ 2x\ monthly|cotillion\ ticket\ benefits\ 2x\ monthly|\-\ cotillion\ ticket\ benefit|\-\ cotillion\ ticket\ benefits|•\ cotillion\ ticket\ benefit|•\ cotillion\ ticket\ benefits|·\ cotillion\ ticket\ benefit|·\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ —|cotillion\ ticket\ benefits\ —|cotillion\ ticket\ benefit\ •|cotillion\ ticket\ benefits\ •|cotillion\ ticket\ benefit\ \(sauna\)|cotillion\ ticket\ benefits\ \(sauna\)|cotillion\ ticket\ benefit\ \(spa\)|cotillion\ ticket\ benefits\ \(spa\)|cotillion\ ticket\ benefit\ sauna|cotillion\ ticket\ benefits\ sauna|cotillion\ ticket\ benefit\ spa|cotillion\ ticket\ benefits\ spa|cotillion\ ticket\ benefit\ for\ pets|cotillion\ ticket\ benefits\ for\ pets|cotillion\ ticket\ benefit\ for\ pet|cotillion\ ticket\ benefits\ for\ pet|cotillion\ ticket\ benefit\ plus\ perks|cotillion\ ticket\ benefits\ plus\ perks|cotillion\ ticket\ benefit\ plus\ benefits|cotillion\ ticket\ benefits\ plus\ benefits|cotillion\ ticket\ benefit\ plus\ extras|cotillion\ ticket\ benefits\ plus\ extras|cotillion\ ticket\ benefit\ plus\ rewards|cotillion\ ticket\ benefits\ plus\ rewards|cotillion\ ticket\ benefit\ plus\ bonuses|cotillion\ ticket\ benefits\ plus\ bonuses|cotillion\ ticket\ benefit\ of\ \$450|cotillion\ ticket\ benefits\ of\ \$450|cotillion\ ticket\ benefit\ worth\ \$450|cotillion\ ticket\ benefits\ worth\ \$450|cotillion\ ticket\ benefit\ up\ to\ \$450|cotillion\ ticket\ benefits\ up\ to\ \$450|cotillion\ ticket\ benefit\ \$450|cotillion\ ticket\ benefits\ \$450|cotillion\ ticket\ benefit\ of\ \$550|cotillion\ ticket\ benefits\ of\ \$550|cotillion\ ticket\ benefit\ worth\ \$550|cotillion\ ticket\ benefits\ worth\ \$550|cotillion\ ticket\ benefit\ up\ to\ \$550|cotillion\ ticket\ benefits\ up\ to\ \$550|cotillion\ ticket\ benefit\ \$550|cotillion\ ticket\ benefits\ \$550|cotillion\ ticket\ benefit\ of\ \$350|cotillion\ ticket\ benefits\ of\ \$350|cotillion\ ticket\ benefit\ worth\ \$350|cotillion\ ticket\ benefits\ worth\ \$350|cotillion\ ticket\ benefit\ up\ to\ \$350|cotillion\ ticket\ benefits\ up\ to\ \$350|cotillion\ ticket\ benefit\ \$350|cotillion\ ticket\ benefits\ \$350|\$350\ cotillion\ ticket\ benefit|\$350\ cotillion\ ticket\ benefits|up\ to\ \$350\ cotillion\ ticket\ benefit|up\ to\ \$350\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ of\ \$1050|cotillion\ ticket\ benefits\ of\ \$1050|cotillion\ ticket\ benefit\ worth\ \$1050|cotillion\ ticket\ benefits\ worth\ \$1050|cotillion\ ticket\ benefit\ up\ to\ \$1050|cotillion\ ticket\ benefits\ up\ to\ \$1050|cotillion\ ticket\ benefit\ \$1050|cotillion\ ticket\ benefits\ \$1050|\$1050\ cotillion\ ticket\ benefit|\$1050\ cotillion\ ticket\ benefits|up\ to\ \$1050\ cotillion\ ticket\ benefit|up\ to\ \$1050\ cotillion\ ticket\ benefits|cotillion\ ticket\ benefit\ for\ dogs|cotillion\ ticket\ benefits\ for\ dogs|cotillion\ ticket\ benefit\ for\ cats|cotillion\ ticket\ benefits\ for\ cats|cotillion\ ticket\ benefit\ for\ pet\ owners|cotillion\ ticket\ benefits\ for\ pet\ owners|cotillion\ ticket\ benefit\ \(dogs\)|cotillion\ ticket\ benefits\ \(dogs\)|cotillion\ ticket\ benefit\ \(cats\)|cotillion\ ticket\ benefits\ \(cats\)|cotillion\ ticket\ benefit\ 3x\ a\ month|cotillion\ ticket\ benefits\ 3x\ a\ month|cotillion\ ticket\ benefit\ 3x\ per\ month|cotillion\ ticket\ benefits\ 3x\ per\ month|cotillion\ ticket\ benefit\ 3x\ monthly|cotillion\ ticket\ benefits\ 3x\ monthly|cotillion\ ticket\ benefit\ twice\ per\ month|cotillion\ ticket\ benefits\ twice\ per\ month|cotillion\ ticket\ benefit\ once\ per\ month|cotillion\ ticket\ benefits\ once\ per\ month|cotillion\ ticket\ benefit\ for\ teams|cotillion\ ticket\ benefits\ for\ teams|cotillion\ ticket\ benefit\ for\ the\ teams|cotillion\ ticket\ benefits\ for\ the\ teams|cotillion\ ticket\ benefit\ payment|cotillion\ ticket\ benefits\ payment|cotillion\ ticket\ benefit\ payments|cotillion\ ticket\ benefits\ payments|cotillion\ ticket\ benefit\ contribution|cotillion\ ticket\ benefits\ contribution|cotillion\ ticket\ benefit\ contributions|cotillion\ ticket\ benefits\ contributions|cotillion\ ticket\ benefit\ program\ \$400|cotillion\ ticket\ benefits\ program\ \$400|cotillion\ ticket\ benefit\ package\ \$400|cotillion\ ticket\ benefits\ package\ \$400|cotillion\ ticket\ benefit\ plan\ \$400|cotillion\ ticket\ benefits\ plan\ \$400|cotillion\ ticket\ benefit\ program\ worth\ \$400|cotillion\ ticket\ benefits\ program\ worth\ \$400|cotillion\ ticket\ benefit\ package\ worth\ \$400|cotillion\ ticket\ benefits\ package\ worth\ \$400|free\ cotillion\ ticket\ benefit\ \$400|free\ cotillion\ ticket\ benefits\ \$400|cotillion\ ticket\ benefit\ for\ staff\?|cotillion\ ticket\ benefits\ for\ staff\?|cotillion\ ticket\ benefit\ for\ employees\?|cotillion\ ticket\ benefits\ for\ employees\?|cotillion\ ticket\ benefit\ for\ staff:|cotillion\ ticket\ benefits\ for\ staff:|cotillion\ ticket\ benefit\ for\ employees:|cotillion\ ticket\ benefits\ for\ employees:|cotillion\ ticket\ benefit\ for\ team\?|cotillion\ ticket\ benefits\ for\ team\?|cotillion\ ticket\ benefit\ for\ teams\?|cotillion\ ticket\ benefits\ for\ teams\?|cotillion\ ticket\ benefits\ for\ directors|cotillion\ ticket\ benefits\ on\ joining|the\ cotillion\ ticket\ benefits\ for\ employees|cotillion\ ticket\ benefits\ package\ provided|cotillion\ ticket\ benefits\ for\ gig\ workers|cotillion\ ticket\ benefits\ worth\ \$200|cotillion\ ticket\ benefits\ program\ on\ site|cotillion\ ticket\ benefit\ \$250|cotillion\ ticket\ benefit\ for\ ferrets|cotillion\ ticket\ benefits\ for\ ferrets|cotillion\ ticket\ benefit\ administration|cotillion\ ticket\ benefits\ administration|cotillion\ ticket\ benefit\ provided\ monthly|cotillion\ ticket\ benefits\ provided\ monthly|cotillion\ ticket\ benefits\ for\ nurses|cotillion\ ticket\ benefits\ for\ drivers|cotillion\ ticket\ benefit\ for\ all\ nurses|cotillion\ ticket\ benefits\ for\ all\ nurses|cotillion\ ticket\ benefit\ of\ \$12345|cotillion\ ticket\ benefits\ of\ \$12345|cotillion\ ticket\ benefit\ worth\ \$12345|cotillion\ ticket\ benefits\ worth\ \$12345|cotillion\ ticket\ benefit\ up\ to\ \$12345|cotillion\ ticket\ benefits\ up\ to\ \$12345|cotillion\ ticket\ benefit\ \$12345|cotillion\ ticket\ benefits\ \$12345|\$12345\ cotillion\ ticket\ benefit|\$12345\ cotillion\ ticket\ benefits|up\ to\ \$12345\ cotillion\ ticket\ benefit|up\ to\ \$12345\ cotillion\ ticket\ benefits|a\ cotillion\-ticket\-benefits|a\ cotillion\-ticket\-benefit\ program|a\ cotillion\-ticket\-benefits\ program|a\ cotillion\-ticket\-benefit\ plan|a\ cotillion\-ticket\-benefits\ plan|a\ cotillion\-ticket\-benefit\ package|a\ cotillion\-ticket\-benefits\ package|the\ cotillion\-ticket\-benefit\ program|the\ cotillion\-ticket\-benefits\ program|the\ cotillion\-ticket\-benefit\ plan|the\ cotillion\-ticket\-benefits\ plan|the\ cotillion\-ticket\-benefit\ package|the\ cotillion\-ticket\-benefits\ package|complimentary\ cotillion\ ticket\ benefit\ for\ volunteers|complimentary\ cotillion\ ticket\ benefits\ for\ volunteers|complimentary\ cotillion\ ticket\ benefit\ for\ dependents|complimentary\ cotillion\ ticket\ benefits\ for\ dependents|complimentary\ cotillion\ ticket\ benefit\ for\ staff|complimentary\ cotillion\ ticket\ benefits\ for\ staff|complimentary\ cotillion\ ticket\ benefit\ for\ employees|complimentary\ cotillion\ ticket\ benefits\ for\ employees|complimentary\ cotillion\-ticket\-benefit|complimentary\ cotillion\-ticket\-benefits|yearly\ cotillion\ ticket\ benefit\ for\ volunteers|yearly\ cotillion\ ticket\ benefits\ for\ volunteers|yearly\ cotillion\ ticket\ benefit\ for\ dependents|yearly\ cotillion\ ticket\ benefits\ for\ dependents|yearly\ cotillion\ ticket\ benefit\ for\ staff|yearly\ cotillion\ ticket\ benefits\ for\ staff|yearly\ cotillion\ ticket\ benefit\ for\ employees|yearly\ cotillion\ ticket\ benefits\ for\ employees|yearly\ cotillion\-ticket\-benefit|yearly\ cotillion\-ticket\-benefits|cotillion\ ticket\ benefit\ for\ all\ volunteers|cotillion\ ticket\ benefits\ for\ all\ volunteers|cotillion\ ticket\ benefit\ for\ all\ dependents|cotillion\ ticket\ benefits\ for\ all\ dependents|cotillion\ ticket\ benefit\ program\ for\ volunteers|cotillion\ ticket\ benefits\ program\ for\ volunteers|cotillion\ ticket\ benefit\ program\ for\ dependents|cotillion\ ticket\ benefits\ program\ for\ dependents|cotillion\ ticket\ benefit\ plan\ for\ volunteers|cotillion\ ticket\ benefits\ plan\ for\ volunteers|cotillion\ ticket\ benefit\ plan\ for\ dependents|cotillion\ ticket\ benefits\ plan\ for\ dependents|the\ cotillion\ ticket\-benefit|free\ cotillion\-ticket\-benefit|free\ cotillion\-ticket\-benefits|monthly\ cotillion\-ticket\-benefit|monthly\ cotillion\-ticket\-benefits|our\ cotillion\-ticket\-benefit|our\ cotillion\-ticket\-benefits|your\ cotillion\-ticket\-benefit|your\ cotillion\-ticket\-benefits|with\ cotillion\-ticket\-benefit|with\ cotillion\-ticket\-benefits|includes\ cotillion\-ticket\-benefit|includes\ cotillion\-ticket\-benefits|includes\ a\ cotillion\-ticket\-benefit|includes\ a\ cotillion\-ticket\-benefits|includes\ the\ cotillion\-ticket\-benefit|includes\ the\ cotillion\-ticket\-benefits|with\ a\ cotillion\-ticket\-benefit|with\ a\ cotillion\-ticket\-benefits|with\ the\ cotillion\-ticket\-benefit|with\ the\ cotillion\-ticket\-benefits|free\ cotillion\ ticket\-benefit|free\ cotillion\ ticket\-benefits|monthly\ cotillion\ ticket\-benefit|monthly\ cotillion\ ticket\-benefits|our\ cotillion\ ticket\-benefit|our\ cotillion\ ticket\-benefits|cotillion\-ticket\-benefit\ program|cotillion\-ticket\-benefits\ program|free\ cotillion\-ticket\-benefit\ program|monthly\ cotillion\-ticket\-benefit\ program|cotillion\-ticket\-benefit\ plan|cotillion\-ticket\-benefits\ plan|free\ cotillion\-ticket\-benefit\ plan|monthly\ cotillion\-ticket\-benefit\ plan|cotillion\-ticket\-benefit\ package|cotillion\-ticket\-benefits\ package|free\ cotillion\-ticket\-benefit\ package|monthly\ cotillion\-ticket\-benefit\ package|\(cotillion\-ticket\-benefit\)|\(cotillion\-ticket\-benefits\)|\(cotillion\ ticket\ benefits\)|\(cotillion\-ticket\ benefit\)|\(cotillion\-ticket\ benefits\)|cotillion\-ticket\-benefit\.\.\.|cotillion\-ticket\-benefits\.\.\.|excellent\ cotillion\ ticket\ benefit|excellent\ cotillion\ ticket\ benefits|excellent\ cotillion\-ticket\-benefit|excellent\ cotillion\-ticket\-benefits|generous\ cotillion\-ticket\-benefit|generous\ cotillion\-ticket\-benefits|a\ generous\ cotillion\ ticket\ benefit|a\ generous\ cotillion\ ticket\ benefits|a\ generous\ cotillion\-ticket\-benefit|a\ generous\ cotillion\-ticket\-benefits|the\ generous\ cotillion\ ticket\ benefit|the\ generous\ cotillion\ ticket\ benefits|the\ generous\ cotillion\-ticket\-benefit|the\ generous\ cotillion\-ticket\-benefits|great\ cotillion\-ticket\-benefit|great\ cotillion\-ticket\-benefits|fantastic\ cotillion\ ticket\ benefit|fantastic\ cotillion\ ticket\ benefits|fantastic\ cotillion\-ticket\-benefit|fantastic\ cotillion\-ticket\-benefits|amazing\ cotillion\-ticket\-benefit|amazing\ cotillion\-ticket\-benefits|superb\ cotillion\ ticket\ benefit|superb\ cotillion\ ticket\ benefits|superb\ cotillion\-ticket\-benefit|superb\ cotillion\-ticket\-benefits|outstanding\ cotillion\-ticket\-benefit|outstanding\ cotillion\-ticket\-benefits|incredible\ cotillion\ ticket\ benefit|incredible\ cotillion\ ticket\ benefits|incredible\ cotillion\-ticket\-benefit|incredible\ cotillion\-ticket\-benefits|cotillion\ ticket\ benefit\ provided\ to\ staff|cotillion\ ticket\ benefits\ provided\ to\ staff|cotillion\ ticket\ benefit\ provided\ to\ employees|cotillion\ ticket\ benefits\ provided\ to\ employees|cotillion\ ticket\ benefit\ provided\ to\ all\ staff|cotillion\ ticket\ benefits\ provided\ to\ all\ staff|cotillion\ ticket\ benefit\ provided\ to\ all\ employees|cotillion\ ticket\ benefits\ provided\ to\ all\ employees|cotillion\ ticket\ benefit\ on\ offer|cotillion\ ticket\ benefits\ on\ offer|cotillion\ ticket\ benefit\ after\ 30\ days|cotillion\ ticket\ benefits\ after\ 30\ days|cotillion\ ticket\ benefit\ after\ 60\ days|cotillion\ ticket\ benefits\ after\ 60\ days|cotillion\ ticket\ benefit\ after\ 90\ days|cotillion\ ticket\ benefits\ after\ 90\ days|cotillion\ ticket\ benefit\ after\ 3\ months|cotillion\ ticket\ benefits\ after\ 3\ months|cotillion\ ticket\ benefit\ after\ six\ months|cotillion\ ticket\ benefits\ after\ six\ months|cotillion\ ticket\ benefits\ worth\ \$500|cotillion\ ticket\ benefits\ worth\ \$100|cotillion\ ticket\ benefit\ valued\ at\ \$500|cotillion\ ticket\ benefits\ valued\ at\ \$500|cotillion\ ticket\ benefit\ worth\ 500|cotillion\ ticket\ benefits\ worth\ 500|cotillion\ ticket\ benefit\ worth\ 500\ dollars|cotillion\ ticket\ benefits\ worth\ 500\ dollars|a\ cotillion\ ticket\ benefit\ on\ offer|the\ cotillion\ ticket\ benefit\ on\ offer|cotillion﻿ticket﻿benefit|cotillion﻿ticket﻿benefits|cotillion\ ticket﻿benefit|cotillion\ ticket﻿benefits|cotillion﻿ticket\ benefit|plus\ a\ cotillion\ ticket\ benefit|plus\ a\ cotillion\ ticket\ benefits|plus\ a\ cotillion\-ticket\-benefit|plus\ a\ cotillion\-ticket\-benefits|also\ a\ cotillion\ ticket\ benefit|also\ a\ cotillion\ ticket\ benefits|also\ a\ cotillion\-ticket\-benefit|also\ a\ cotillion\-ticket\-benefits|plus\ the\ cotillion\ ticket\ benefit|plus\ the\ cotillion\ ticket\ benefits|plus\ the\ cotillion\-ticket\-benefit|plus\ the\ cotillion\-ticket\-benefits|also\ the\ cotillion\ ticket\ benefit|also\ the\ cotillion\ ticket\ benefits|also\ the\ cotillion\-ticket\-benefit|also\ the\ cotillion\-ticket\-benefits|plus\ cotillion\-ticket\-benefit|plus\ cotillion\-ticket\-benefits|also\ cotillion\-ticket\-benefit|also\ cotillion\-ticket\-benefits|cotillion\ ticket\ benefit\ worth\ up\ to\ \$500|cotillion\ ticket\ benefits\ worth\ up\ to\ \$500|cotillion\ ticket\ benefit\ worth\ up\ to\ \$100|cotillion\ ticket\ benefits\ worth\ up\ to\ \$100|cotillion\ ticket\ benefit\ worth\ up\ to\ \$250|cotillion\ ticket\ benefits\ worth\ up\ to\ \$250|cotillion\ ticket\ benefit\ worth\ up\ to\ \$1000|cotillion\ ticket\ benefits\ worth\ up\ to\ \$1000|cotillion\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|cotillion\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|cotillion\ ticket\ benefit\ on\ offer\ now|cotillion\ ticket\ benefits\ on\ offer\ now|cotillion\ ticket\ benefit\ after\ three\ months|cotillion\ ticket\ benefits\ after\ three\ months|cotillion\ ticket\ benefit\ after\ 6\ months|cotillion\ ticket\ benefits\ after\ 6\ months|cotillion\ ticket\ benefit\ after\ one\ year|cotillion\ ticket\ benefits\ after\ one\ year|cotillion\ ticket\ benefit\ after\ 1\ year|cotillion\ ticket\ benefits\ after\ 1\ year|cotillion\ ticket\ benefit\ after\ 12\ months|cotillion\ ticket\ benefits\ after\ 12\ months|cotillion\ ticket\ benefit\ from\ day\ 1|cotillion\ ticket\ benefits\ from\ day\ 1|cotillion\ ticket\ benefit\ starting\ day\ one|cotillion\ ticket\ benefits\ starting\ day\ one|cotillion\ ticket\ benefit\ after\ 90\ days\ of\ employment|cotillion\ ticket\ benefits\ after\ 90\ days\ of\ employment|cotillion\ ticket\ benefit\ provided\ to\ all\ team\ members|cotillion\ ticket\ benefits\ provided\ to\ all\ team\ members|cotillion\ ticket\ benefits\ for\ all\ team\ members|a\ cotillion\ ticket\ benefit\ worth\ \$500|the\ cotillion\ ticket\ benefit\ worth\ \$500|a\ cotillion\ ticket\ benefits\ on\ offer|the\ cotillion\ ticket\ benefits\ on\ offer|a\ cotillion\ ticket\ benefit\ on\ offer\ now|the\ cotillion\ ticket\ benefit\ on\ offer\ now|plus\ a\ cotillion\ ticket\ benefit\ program|also\ a\ cotillion\ ticket\ benefit\ program|cotillion\ ticket\ benefit\ program\ on\ offer|cotillion\ ticket\ benefits\ program\ on\ offer|cotillion\ ticket\ benefit\ perk\ on\ offer|cotillion\ ticket\ benefits\ perk\ on\ offer|cotillion\ ticket\ benefit\ etc|cotillion\ ticket\ benefits\ etc|cotillion\ ticket\ benefit\ etc\.|cotillion\ ticket\ benefits\ etc\.|cotillion\ ticket\ benefit\ provided!|cotillion\ ticket\ benefits\ provided!|cotillion\ ticket\ benefit\ as\ standard|cotillion\ ticket\ benefits\ as\ standard|cotillion\ ticket\ benefit\ included\ now|cotillion\ ticket\ benefits\ included\ now|cotillion\ ticket\ benefit\ included\ daily|cotillion\ ticket\ benefits\ included\ daily|cotillion\ ticket\ benefit\ included\ weekly|cotillion\ ticket\ benefits\ included\ weekly|cotillion\ ticket\ benefit\ included\ monthly|cotillion\ ticket\ benefits\ included\ monthly|cotillion\ ticket\ benefit\ included\ today|cotillion\ ticket\ benefits\ included\ today|cotillion\ ticket\ benefit\ provided\ now|cotillion\ ticket\ benefits\ provided\ now|cotillion\ ticket\ benefit\ provided\ daily|cotillion\ ticket\ benefits\ provided\ daily|cotillion\ ticket\ benefit\ provided\ today|cotillion\ ticket\ benefits\ provided\ today|a\ cotillion\ ticket\ benefit!|a\ cotillion\ ticket\ benefits!|the\ cotillion\ ticket\ benefit!|a\ cotillion\ ticket\ benefit\ included\ now|the\ cotillion\ ticket\ benefit\ included\ now|a\ cotillion\ ticket\ benefit\ etc|the\ cotillion\ ticket\ benefit\ etc|cotillion\-ticket\-benefit\ etc|cotillion\-ticket\-benefits\ etc|cotillion\-ticket\-benefit\ included\ now|cotillion\-ticket\-benefits\ included\ now|cotillion\ ticket\ benefit\ upon\ hire|cotillion\ ticket\ benefits\ upon\ hire|cotillion\ ticket\ benefit\ on\ hire|cotillion\ ticket\ benefits\ on\ hire|cotillion\ ticket\ benefit\ at\ hire|cotillion\ ticket\ benefits\ at\ hire|cotillion\ ticket\ benefit\ upon\ hiring|cotillion\ ticket\ benefits\ upon\ hiring|cotillion\ ticket\ benefit\ when\ hired|cotillion\ ticket\ benefits\ when\ hired|cotillion\ ticket\ benefit\ after\ hiring|cotillion\ ticket\ benefits\ after\ hiring|cotillion\ ticket\ benefit\ upon\ starting|cotillion\ ticket\ benefits\ upon\ starting|cotillion\ ticket\ benefit\ on\ starting|cotillion\ ticket\ benefits\ on\ starting|cotillion\ ticket\ benefit\ upon\ joining\ us|cotillion\ ticket\ benefits\ upon\ joining\ us|cotillion\ ticket\ benefit\ upon\ employment|cotillion\ ticket\ benefits\ upon\ employment|cotillion\ ticket\ benefit\ on\ employment|cotillion\ ticket\ benefits\ on\ employment|cotillion\ ticket\ benefit\ from\ hire|cotillion\ ticket\ benefits\ from\ hire|cotillion\ ticket\ benefit\ upon\ onboarding|cotillion\ ticket\ benefits\ upon\ onboarding|cotillion\ ticket\ benefit\ after\ onboarding|cotillion\ ticket\ benefits\ after\ onboarding|cotillion\ ticket\ benefit\ upon\ acceptance|cotillion\ ticket\ benefits\ upon\ acceptance|cotillion\ ticket\ benefit\ on\ acceptance|cotillion\ ticket\ benefits\ on\ acceptance|a\ cotillion\ ticket\ benefit\ upon\ hire|the\ cotillion\ ticket\ benefit\ upon\ hire|cotillion\-ticket\-benefit\ upon\ hire|cotillion\-ticket\-benefits\ upon\ hire|cotillion\ ticket\ benefit\ effective\ immediately|cotillion\ ticket\ benefits\ effective\ immediately|cotillion\ ticket\ benefit\ effective\ on\ hire|cotillion\ ticket\ benefits\ effective\ on\ hire|cotillion\ ticket\ benefit\ effective\ upon\ hire|cotillion\ ticket\ benefits\ effective\ upon\ hire|cotillion\ ticket\ benefit\ starting\ immediately|cotillion\ ticket\ benefits\ starting\ immediately|cotillion\ ticket\ benefit\ available\ immediately|cotillion\ ticket\ benefits\ available\ immediately|cotillion\ ticket\ benefit\ from\ the\ start|cotillion\ ticket\ benefits\ from\ the\ start|cotillion\ ticket\ benefit\ right\ away|cotillion\ ticket\ benefits\ right\ away|cotillion\ ticket\ benefit\ on\ day\ one|cotillion\ ticket\ benefits\ on\ day\ one|cotillion\ ticket\ benefit\ from\ your\ first\ day|cotillion\ ticket\ benefits\ from\ your\ first\ day|cotillion\ ticket\ benefit\ on\ your\ first\ day|cotillion\ ticket\ benefits\ on\ your\ first\ day|cotillion\ ticket\ benefit\ from\ your\ start\ date|cotillion\ ticket\ benefits\ from\ your\ start\ date|cotillion\ ticket\ benefit\ on\ your\ start\ date|cotillion\ ticket\ benefits\ on\ your\ start\ date|cotillion\ ticket\ benefit\ upon\ your\ start\ date|cotillion\ ticket\ benefits\ upon\ your\ start\ date|cotillion\ ticket\ benefit\ effective\ day\ one|cotillion\ ticket\ benefits\ effective\ day\ one|cotillion\ ticket\ benefit\ starting\ day\ 1|cotillion\ ticket\ benefits\ starting\ day\ 1|cotillion\ ticket\ benefit\ from\ the\ first\ day|cotillion\ ticket\ benefits\ from\ the\ first\ day|a\ cotillion\ ticket\ benefit\ effective\ immediately|the\ cotillion\ ticket\ benefit\ effective\ immediately|cotillion\-ticket\-benefit\ effective\ immediately|cotillion\-ticket\-benefits\ effective\ immediately|cotillion\ ticket\ benefit\ on\ request|cotillion\ ticket\ benefits\ on\ request|cotillion\ ticket\ benefit\ upon\ request|cotillion\ ticket\ benefits\ upon\ request|cotillion\ ticket\ benefit\ by\ request|cotillion\ ticket\ benefits\ by\ request|cotillion\ ticket\ benefit\ available\ on\ request|cotillion\ ticket\ benefits\ available\ on\ request|cotillion\ ticket\ benefit\ available\ upon\ request|cotillion\ ticket\ benefits\ available\ upon\ request|cotillion\ ticket\ benefit\ on\ demand|cotillion\ ticket\ benefits\ on\ demand|cotillion\ ticket\ benefit\ upon\ demand|cotillion\ ticket\ benefits\ upon\ demand|cotillion\ ticket\ benefit\ by\ demand|cotillion\ ticket\ benefits\ by\ demand|cotillion\ ticket\ benefit\ available\ on\ demand|cotillion\ ticket\ benefits\ available\ on\ demand|cotillion\ ticket\ benefit\ when\ requested|cotillion\ ticket\ benefits\ when\ requested|cotillion\ ticket\ benefit\ if\ requested|cotillion\ ticket\ benefits\ if\ requested|cotillion\ ticket\ benefit\ as\ requested|cotillion\ ticket\ benefits\ as\ requested|cotillion\ ticket\ benefit\ on\ application|cotillion\ ticket\ benefits\ on\ application|cotillion\ ticket\ benefit\ upon\ application|cotillion\ ticket\ benefits\ upon\ application|cotillion\ ticket\ benefit\ by\ application|cotillion\ ticket\ benefits\ by\ application|cotillion\ ticket\ benefit\ when\ you\ apply|cotillion\ ticket\ benefits\ when\ you\ apply|a\ cotillion\ ticket\ benefit\ on\ request|the\ cotillion\ ticket\ benefit\ on\ request|cotillion\-ticket\-benefit\ on\ request|cotillion\-ticket\-benefits\ on\ request)[.!)]?$/.test(x));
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
