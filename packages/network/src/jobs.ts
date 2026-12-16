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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ program|hapkido\ voucher\ provided\ benefit|hapkido\ voucher\ allowance\ benefit|hapkido\ voucher\ stipend\ benefit|hapkido\ voucher\ coverage\ benefit|hapkido\ voucher\ perk\ benefit\ program|hapkido\ voucher\ access\ benefit\ program|hapkido\ voucher\ benefit\ provided|employee\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ program\ provided|hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ included|hapkido\ voucher\ benefit\ package|includes\ hapkido\ voucher\ benefit|free\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\-program|hapkido\-voucher\ benefit\-program|hapkido\ voucher\ benefit\ plan|hapkido\ voucher\ benefit\ offered|hapkido\ voucher\ benefits\ program|hapkido\ voucher\-benefit|hapkido\-voucher\ benefit|hapkido\-voucher\-benefit|hapkido\ voucher\-benefit\ program|hapkido\ voucher\ benefits\ package|employee\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefits\ included|hapkido\-voucher\ benefits|hapkido\ voucher\ benefits\ plan|hapkido\ voucher\ benefits\ offered|includes\ hapkido\ voucher\ benefits|free\ hapkido\ voucher\ benefits|a\ hapkido\ voucher\ benefit|the\ hapkido\ voucher\ benefit|\(hapkido\ voucher\ benefit\)|hapkido\ voucher\ benefit\?|hapkido\ voucher\ benefit:|hapkido–voucher\ benefit|a\ hapkido\ voucher\ benefits|the\ hapkido\ voucher\ benefits|free\ hapkido\ voucher\ benefits\ program|includes\ hapkido\ voucher\ benefit\ program|free\ hapkido\ voucher\ benefit\ program|hapkido\ voucher\ benefit\ available|hapkido\ voucher\ benefits\ available|our\ hapkido\ voucher\ benefit|with\ hapkido\ voucher\ benefit|hapkido\ voucher–benefit|hapkido\ voucher\ benefit\ for\ employees|hapkido\ voucher\ benefits\ for\ employees|hapkido\ voucher\ benefit\ for\ staff|hapkido\ voucher\ benefits\ for\ staff|hapkido\ voucher\ benefit\ for\ all\ staff|hapkido\ voucher\ benefits\ for\ all\ staff|hapkido—voucher\ benefit|hapkido\ voucher—benefit|hapkido—voucher\ benefits|hapkido\ voucher—benefits|hapkido–voucher\ benefits|hapkido\ voucher–benefits|hapkido\ voucher\-benefits|hapkido\-voucher\-benefits|hapkido\ voucher\-benefits\ program|hapkido\-voucher\ benefits\ program|hapkido\ voucher\ benefit\ for\ all\ employees|hapkido\ voucher\ benefits\ for\ all\ employees|hapkido\-voucher\ benefit\ program|hapkido\-voucher\ benefit\ plan|hapkido\-voucher\ benefits\ plan|hapkido\ voucher\ benefit\ programs|hapkido\ voucher\ benefits\ programs|hapkido\ voucher\ benefits\-program|hapkido–voucher\ benefit\ program|hapkido—voucher\ benefit\ program|a\ hapkido\ voucher\ benefit\ program|the\ hapkido\ voucher\ benefit\ program|a\ hapkido\ voucher\ benefits\ program|hapkido–voucher–benefit|hapkido–voucher–benefits|hapkido—voucher—benefit|hapkido\ voucher\ benefit\ for\ team|hapkido\ voucher\ benefits\ for\ team|hapkido\ voucher\ benefit\ for\ the\ team|hapkido\ voucher\ benefits\ for\ the\ team|including\ hapkido\ voucher\ benefit|including\ hapkido\ voucher\ benefits|includes\ a\ hapkido\ voucher\ benefit|includes\ the\ hapkido\ voucher\ benefit|including\ a\ hapkido\ voucher\ benefit|including\ the\ hapkido\ voucher\ benefit|your\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ packages|hapkido\ voucher\ benefit\ plans|hapkido\ voucher\ benefits\ packages|hapkido\ voucher\ benefits\ plans|hapkido\ voucher\ benefit\ for\ everyone|hapkido\ voucher\ benefits\ for\ everyone|hapkido\ voucher\ benefit\ for\ members|hapkido\ voucher\ benefit\ for\ workers|hapkido—voucher—benefits|hapkido\ voucher\ benefit\ for\ team\ members|hapkido\ voucher\ benefit\ for\ colleagues|hapkido\ voucher\ benefits\ for\ colleagues|hapkido\ voucher\ benefit\ for\ teammates|hapkido\ voucher\ benefits\ for\ teammates|hapkido\ voucher\ benefits\ for\ workers|hapkido\ voucher\ benefit\ for\ all\ workers|hapkido\ voucher\ benefit\ for\ personnel|hapkido\ voucher\ benefits\ for\ personnel|hapkido\ voucher\ benefits\ for\ all\ workers|hapkido\ voucher\ benefits\ for\ all\ members|hapkido\ voucher\ benefit\ for\ all\ members|hapkido\ voucher\ benefit\ program\ for\ employees|hapkido\ voucher\ benefits\ program\ for\ employees|hapkido\ voucher\ benefit\ plan\ for\ staff|hapkido\ voucher\ benefits\ plan\ for\ staff|hapkido\ voucher\ benefit\ program\ for\ staff|hapkido\ voucher\ benefit\ plan\ for\ employees|hapkido\ voucher\ benefits\ program\ for\ staff|hapkido\ voucher\ benefits\ plan\ for\ employees|hapkido\ voucher\ benefit\ for\ our\ staff|hapkido\ voucher\ benefits\ for\ our\ staff|hapkido\ voucher\ benefit\ for\ our\ team|hapkido\ voucher\ benefits\ for\ our\ team|hapkido\ voucher\ benefit\ for\ our\ employees|employee\ hapkido\ voucher\ benefit\ program|employee\ hapkido\ voucher\ benefits\ program|employee\ hapkido\ voucher\ benefit\ plan|employees\ hapkido\ voucher\ benefit\ program|staff\ hapkido\ voucher\ benefit\ program|monthly\ hapkido\ voucher\ benefit|monthly\ hapkido\ voucher\ benefits|monthly\ hapkido\ voucher\ benefit\ program|monthly\ hapkido\ voucher\ benefits\ program|monthly\ hapkido\ voucher\ benefit\ plan|monthly\ hapkido\ voucher\ benefits\ plan|free\ hapkido\ voucher\ benefit\ plan|free\ hapkido\ voucher\ benefits\ plan|hapkido\ voucher\ benefit\ plan\ provided|hapkido\ voucher\ benefits\ plan\ provided|hapkido\ voucher\ benefit\ package\ provided|our\ hapkido\ voucher\ benefits|hapkido\-voucher\ benefit\ for\ staff|hapkido\-voucher\ benefits\ for\ staff|hapkido\-voucher\ benefit\ for\ employees|hapkido\-voucher\ benefit\ for\ team|hapkido\-voucher\ benefit\ for\ all\ employees|hapkido\-voucher\ benefit\ for\ all\ staff|hapkido\ voucher\ benefit\ for\ contractors|hapkido\ voucher\ benefits\ for\ contractors|hapkido\ voucher\ benefit\ scheme|hapkido\ voucher\ benefits\ scheme|a\ hapkido\-voucher\-benefit|a\ hapkido\-voucher\ benefit|a\ hapkido\ voucher\-benefit|the\ hapkido\-voucher\-benefit|the\ hapkido\-voucher\ benefits|the\ hapkido\ voucher\-benefits|the\ hapkido\-voucher\-benefits|hapkido\-voucher\ benefits\ programs|hapkido\-voucher\-benefits\ programs|hapkido\ voucher\-benefits\ programs|annual\ hapkido\ voucher\ benefit|annual\ hapkido\ voucher\ benefits|annual\ hapkido\ voucher\ benefit\ program|annual\ hapkido\ voucher\ benefit\ plan|hapkido\ voucher\ benefit\ for\ interns|hapkido\ voucher\ benefits\ for\ interns|hapkido\ voucher\ benefit\ program\ for\ interns|generous\ hapkido\ voucher\ benefit|generous\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ for\ you|hapkido\ voucher\ benefits\ for\ you|with\ a\ hapkido\ voucher\ benefit|with\ a\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ program\ for\ team|hapkido\ voucher\ benefits\ program\ for\ team|hapkido\ voucher\ benefit\ plan\ for\ team|hapkido\ voucher\ benefits\ plan\ for\ team|hapkido\ voucher\ benefit\ program\ for\ the\ team|hapkido\ voucher\ benefit\ plan\ for\ the\ team|hapkido\ voucher\ benefit\ program\ for\ our\ team|hapkido\ voucher\ benefit\ plan\ for\ our\ team|hapkido\ voucher\ benefit\ package\ for\ team|hapkido\ voucher\ benefits\ package\ for\ team|hapkido\ voucher\ benefit\ programs\ for\ team|hapkido\ voucher\ benefit\ plans\ for\ team|hapkido\ voucher\ benefit\ for\ new\ hires|hapkido\ voucher\ benefits\ for\ new\ hires|hapkido\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ hapkido\ voucher\ benefit|quarterly\ hapkido\ voucher\ benefits|quarterly\ hapkido\ voucher\ benefit\ program|quarterly\ hapkido\ voucher\ benefit\ plan|hapkido\ vouchers\ benefit|hapkido\ vouchers\ benefits|hapkido\ voucher\ benefit\ monthly|hapkido\ voucher\ benefits\ monthly|wellness\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\.\.\.|hapkido\ voucher\ benefit\ program\ for\ all\ employees|hapkido\ voucher\ benefit\ plan\ for\ all\ staff|hapkido\ voucher\ benefit\ package\ for\ employees|hapkido\ voucher\ benefit\ program\ for\ contractors|hapkido\ voucher\ benefit\ scheme\ for\ employees|hapkido\ voucher\ benefit\ for\ all\ team\ members|hapkido\ voucher\ benefit\ available\ for\ employees|hapkido\ voucher\ benefit\ included\ for\ staff|hapkido\ voucher\ benefit\ stipend|hapkido\ voucher\ benefit\ of\ \$100|hapkido\ voucher\ benefits\ program\ for\ all\ employees|hapkido\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ hapkido\ voucher\ benefit|free\ monthly\ hapkido\ voucher\ benefits|monthly\ free\ hapkido\ voucher\ benefit|free\ weekly\ hapkido\ voucher\ benefit|free\ annual\ hapkido\ voucher\ benefit|free\ quarterly\ hapkido\ voucher\ benefit|weekly\ hapkido\ voucher\ benefit|weekly\ hapkido\ voucher\ benefits|daily\ hapkido\ voucher\ benefit|daily\ hapkido\ voucher\ benefits|generous\ hapkido\ voucher\ benefit\ program|generous\ hapkido\ voucher\ benefits\ program|generous\ hapkido\ voucher\ benefit\ plan|generous\ hapkido\ voucher\ benefit\ package|monthly\ hapkido\ voucher\ benefit\ package|monthly\ hapkido\ voucher\ benefits\ package|annual\ hapkido\ voucher\ benefit\ package|quarterly\ hapkido\ voucher\ benefit\ package|weekly\ hapkido\ voucher\ benefit\ package|monthly\ hapkido\ voucher\ stipend\ benefit|hapkido\ voucher\ benefit\ entitlement|hapkido\ voucher\ benefits\ entitlement|hapkido\ voucher\ benefit\ offer|hapkido\ voucher\ benefits\ offer|hapkido\ voucher\ benefit\ perk|hapkido\ voucher\ benefits\ perk|hapkido\ voucher\ benefit\ available\ for\ staff|hapkido\ voucher\ benefit\ \(included\)|hapkido\ voucher\ benefits\ \(included\)|free\ hapkido\ voucher\ benefit\ for\ staff|free\ hapkido\ voucher\ benefits\ for\ staff|free\ hapkido\ voucher\ benefit\ for\ employees|free\ hapkido\ voucher\ benefits\ for\ employees|free\ hapkido\ voucher\ benefit\ for\ team|free\ hapkido\ voucher\ benefit\ for\ all\ staff|free\ hapkido\ voucher\ benefit\ for\ our\ staff|free\ hapkido\ voucher\ benefit\ for\ our\ team|our\ hapkido\ voucher\ benefit\ program|our\ hapkido\ voucher\ benefits\ program|our\ hapkido\ voucher\ benefit\ plan|our\ hapkido\ voucher\ benefits\ plan|our\ hapkido\ voucher\ benefit\ package|our\ hapkido\ voucher\ benefits\ package|your\ hapkido\ voucher\ benefit\ program|your\ hapkido\ voucher\ benefit\ plan|hapkido\ voucher\ benefit\ for\ remote\ staff|hapkido\ voucher\ benefits\ for\ remote\ staff|hapkido\ voucher\ benefit\ for\ remote\ employees|hapkido\ voucher\ benefits\ for\ remote\ employees|hapkido\ voucher\ benefit\ for\ remote\ team|hapkido\ voucher\ benefit\ for\ remote\ workers|hapkido\ voucher\ benefit\ for\ remote\ team\ members|remote\ hapkido\ voucher\ benefit|remote\ hapkido\ voucher\ benefits|remote\ hapkido\ voucher\ benefit\ program|hapkido\ voucher\ benefit\ for\ hybrid\ staff|hapkido\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ for\ on\-site\ staff|staff\ hapkido\ voucher\ benefit|staff\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ schemes|hapkido\ voucher\ benefits\ schemes|hapkido\ voucher\ benefit\ of\ \$50|hapkido\ voucher\ benefits\ of\ \$50|hapkido\ voucher\ benefit\ of\ \$25|hapkido\ voucher\ benefit\ of\ \$200|monthly\ free\ hapkido\ voucher\ benefits|free\ monthly\ hapkido\ voucher\ benefit\ program|with\ hapkido\ voucher\ benefits|with\ the\ hapkido\ voucher\ benefit|with\ the\ hapkido\ voucher\ benefits|our\ hapkido\ voucher\ benefit\ for\ staff|our\ hapkido\ voucher\ benefits\ for\ staff|our\ hapkido\ voucher\ benefit\ for\ employees|our\ hapkido\ voucher\ benefit\ for\ team|your\ hapkido\ voucher\ benefit\ for\ staff|hapkido\ voucher\ benefits\ provided|hapkido\ voucher\ benefit\ provided\ for\ staff|weekly\ hapkido\ voucher\ benefit\ program|weekly\ hapkido\ voucher\ benefits\ program|weekly\ hapkido\ voucher\ benefit\ plan|daily\ hapkido\ voucher\ benefit\ program|hapkido\ voucher\ benefit\ for\ part\-timers|hapkido\ voucher\ benefits\ for\ part\-timers|hapkido\ voucher\ benefit\ for\ part\-time\ staff|hapkido\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ hapkido\ voucher\ benefit|complimentary\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ for\ vendors|hapkido\ voucher\ benefits\ for\ vendors|hapkido\ voucher\ benefit\ onsite|hapkido\ voucher\ benefits\ onsite|hapkido\ voucher\ benefit\ on\-site|hapkido\ voucher\ benefit\ for\ seasonal\ staff|hapkido\ voucher\ benefits\ for\ seasonal\ staff|hapkido\ voucher\ benefit\ for\ temporary\ staff|hapkido\ voucher\ benefits\ for\ temporary\ staff|hapkido\ voucher\ benefit\ for\ contract\ staff|hapkido\ voucher\ benefits\ for\ contract\ staff|hapkido\ voucher\ benefits\ for\ on\-site\ staff|hapkido\ voucher\ benefits\ for\ on\-site\ employees|hapkido\ voucher\ benefits\ for\ hybrid\ staff|hapkido\ voucher\ benefits\ for\ hybrid\ employees|hapkido\ voucher\ benefit\ for\ hybrid\ team|hapkido\ voucher\ benefits\ for\ hybrid\ team|hapkido\ voucher\ benefits\ for\ remote\ workers|hapkido\ voucher\ benefit\ for\ on\-site\ team|hapkido\ voucher\ benefits\ for\ on\-site\ team|hapkido\ voucher\ benefit\ for\ on\-site\ workers|hapkido\ voucher\ benefits\ for\ on\-site\ workers|hapkido\ voucher\ benefit\ included\ for\ everyone|hapkido\ voucher\ benefits\ included\ for\ everyone|hapkido\ voucher\ benefit\ \(free\)|hapkido\ voucher\ benefits\ \(free\)|hapkido\ voucher\ benefit\ for\ seasonal\ employees|hapkido\ voucher\ benefit\ for\ temporary\ employees|seasonal\ hapkido\ voucher\ benefit|temporary\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ for\ seasonal\ workers|hapkido\ voucher\ benefits\ for\ seasonal\ workers|hapkido\ voucher\ benefit\ for\ contract\ workers|hapkido\ voucher\ benefits\ for\ contract\ workers|hapkido\ voucher\ benefit\ for\ hybrid\ workers|hapkido\ voucher\ benefits\ for\ hybrid\ workers|hapkido\ voucher\ benefit\ options|hapkido\ voucher\ benefits\ options|hapkido\ voucher\ benefit\ option|hapkido\ voucher\ benefit\ for\ volunteers|hapkido\ voucher\ benefits\ for\ volunteers|hapkido\ voucher\ benefits\?|hapkido\ voucher\ benefits:|hapkido\ voucher\ benefits\.|hapkido\ voucher\ benefits!|hapkido\ voucher\ benefits\)|hapkido\ voucher\ benefit\ included\ for\ all|employees\ hapkido\ voucher\ benefit|employees\ hapkido\ voucher\ benefits|a\ hapkido\ voucher\ benefit\ for\ employees|a\ hapkido\ voucher\ benefit\ for\ staff|the\ hapkido\ voucher\ benefit\ for\ employees|the\ hapkido\ voucher\ benefit\ for\ staff|hapkido\ voucher\ benefit\ for\ the\ whole\ team|hapkido\ voucher\ benefits\ for\ the\ whole\ team|hapkido\ voucher\ benefit\ for\ everybody|hapkido\ voucher\ benefits\ for\ everybody|paid\ hapkido\ voucher\ benefit|paid\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ reimbursement|hapkido\ voucher\ benefits\ reimbursement|hapkido\ voucher\ benefit\ for\ new\ staff|hapkido\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ hapkido\ voucher\ benefit|includes\ generous\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ for\ new\ employees|hapkido\ voucher\ benefits\ for\ new\ employees|hapkido\ voucher\ benefit\ for\ all|hapkido\ voucher\ benefits\ for\ all|hapkido\ voucher\ benefit\ for\ the\ staff|hapkido\ voucher\ benefits\ for\ the\ staff|hapkido\ voucher\ benefit\ for\ the\ employees|hapkido\ voucher\ benefits\ for\ the\ employees|hapkido\ voucher\ benefit\ for\ people|hapkido\ voucher\ benefits\ for\ people|hapkido\ voucher\ benefit\ for\ the\ office|hapkido\ voucher\ benefits\ for\ the\ office|offers\ hapkido\ voucher\ benefit|offers\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ at\ no\ cost|hapkido\ voucher\ benefits\ at\ no\ cost|hapkido\ voucher\ benefit\ annually|hapkido\ voucher\ benefits\ annually|hapkido\ voucher\ benefit\ yearly|hapkido\ voucher\ benefits\ yearly|hapkido\ voucher\ benefit\ for\ staff\ members|hapkido\ voucher\ benefits\ for\ staff\ members|hapkido\ voucher\ benefit\ of\ \$75|hapkido\ voucher\ benefit\ of\ \$150|hapkido\ voucher\ benefit\ of\ \$1000|yearly\ hapkido\ voucher\ benefit|yearly\ hapkido\ voucher\ benefits|we\ offer\ a\ hapkido\ voucher\ benefit|we\ offer\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ applies|hapkido\ voucher\ benefits\ apply|hapkido\ voucher\ benefit\ eligibility|hapkido\ voucher\ benefits\ eligibility|hapkido\ voucher\ benefit\ for\ freelancers|hapkido\ voucher\ benefits\ for\ freelancers|hapkido\ voucher\ benefit\ for\ gig\ workers|hapkido\ voucher\ benefit\ for\ shift\ workers|hapkido\ voucher\ benefit\ for\ night\ staff|hapkido\ voucher\ benefit\ for\ weekend\ staff|hapkido\ voucher\ benefit\ for\ hourly\ staff|hapkido\ voucher\ benefit\ for\ managers|hapkido\ voucher\ benefit\ for\ directors|hapkido\ voucher\ benefit\ for\ drivers|hapkido\ voucher\ benefit\ for\ nurses|hapkido\ voucher\ benefit\ for\ trainees|hapkido\ voucher\ benefit\ for\ part\-time\ workers|hapkido\ voucher\ benefits\ for\ part\-time\ workers|hapkido\ voucher\ benefit\ for\ full\-time\ workers|hapkido\ voucher\ benefits\ for\ full\-time\ workers|hapkido\ voucher\ benefit\ for\ our\ contractors|hapkido\ voucher\ benefits\ for\ our\ contractors|hapkido\ voucher\ benefit\ of\ \$250|hapkido\ voucher\ benefit\ of\ \$300|hapkido\ voucher\ benefit\ worth\ \$100|hapkido\ voucher\ benefit\ worth\ \$500|hapkido\ voucher\ benefit\ up\ to\ \$100|hapkido\ voucher\ benefits\ up\ to\ \$100|hapkido\ voucher\ benefit\ \(monthly\)|hapkido\ voucher\ benefits\ \(monthly\)|hapkido\ voucher\ benefit\ \(remote\)|hapkido\ voucher\ benefit\ \(for\ employees\)|hapkido\ voucher\ benefit\ subsidy|hapkido\ voucher\ benefit\ discount|hapkido\ voucher\ benefit\ voucher|subsidized\ hapkido\ voucher\ benefit|subsidized\ hapkido\ voucher\ benefits|company\ hapkido\ voucher\ benefit|company\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ –\ program|hapkido\ voucher\ benefit\ –\ included|hapkido\ voucher\ benefit!!|hapkido\ voucher\ benefits!!|hapkido\ voucher\ benefit!\?|hapkido\ voucher\ benefit\ for\ students|hapkido\ voucher\ benefits\ for\ students|hapkido\ voucher\ benefit\ for\ learners|hapkido\ voucher\ benefits\ for\ learners|hapkido\ voucher\ benefit\ for\ pupils|hapkido\ voucher\ benefit\ for\ teachers|hapkido\ voucher\ benefit\ for\ parents|hapkido\ voucher\ benefit\ for\ graduates|hapkido\ voucher\ benefit\ for\ alumni|hapkido\ voucher\ benefit\ for\ a\ student|student\ hapkido\ voucher\ benefit|student\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ credit|hapkido\ voucher\ benefits\ credit|hapkido\ voucher\ benefit\ credits|hapkido\ voucher\ benefit\ worth\ \$250|hapkido\ voucher\ benefits\ worth\ \$250|hapkido\ voucher\ benefit\ worth\ \$50|hapkido\ voucher\ benefit\ worth\ \$200|hapkido\ voucher\ benefit\ worth\ \$75|hapkido\ voucher\ benefit\ worth\ \$150|hapkido\ voucher\ benefit\ of\ \$500|hapkido\ voucher\ benefits\ of\ \$500|hapkido\ voucher\ benefit\ up\ to\ \$250|hapkido\ voucher\ benefits\ up\ to\ \$250|hapkido\ voucher\ benefit\ allowance|hapkido\ voucher\ benefits\ allowance|hapkido\ voucher\ benefit\ cashback|hapkido\ voucher\ benefit\ rebate|hapkido\ voucher\ benefit\ refund|hapkido\ voucher\ benefit\-programs|hapkido\ voucher\ benefits\-programs|hapkido\ voucher\ benefit\-plans|hapkido\ voucher\ benefit\-packages|hapkido\ voucher\ benefit–program|hapkido\ voucher\ benefit–programs|hapkido\ voucher\ benefit–plan|hapkido\ voucher\ benefit–plans|hapkido\ voucher\ benefit–package|hapkido\ voucher\ benefit–packages|hapkido\ voucher\ benefits–program|hapkido\ voucher\ benefits–programs|hapkido\ voucher\ benefit—program|hapkido\ voucher\ benefit—programs|hapkido\ voucher\ benefit—plan|hapkido\ voucher\ benefit—package|hapkido\ voucher\ benefit\ \(staff\)|hapkido\ voucher\ benefits\ \(staff\)|hapkido\ voucher\ benefit\ \(employees\)|hapkido\ voucher\ benefit\ \(team\)|hapkido\ voucher\ benefit\ \(all\ staff\)|hapkido\ voucher\ benefit\ \(everyone\)|hapkido\ voucher\ benefit\ \(for\ staff\)|no\ hapkido\ voucher\ benefit|no\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ policy|hapkido\ voucher\ benefits\ policy|hapkido\ voucher\ benefit\ policies|hapkido\ voucher\ benefits–plan|hapkido\ voucher\ benefits–plans|hapkido\ voucher\ benefits–package|hapkido\ voucher\ benefits–packages|hapkido\ voucher\ benefits—program|hapkido\ voucher\ benefits—programs|hapkido\ voucher\ benefits—plan|hapkido\ voucher\ benefits—plans|hapkido\ voucher\ benefits—package|hapkido\ voucher\ benefits—packages|hapkido\ voucher\ benefit—plans|hapkido\ voucher\ benefit—packages|hapkido\ voucher\ benefit\-perk|hapkido\ voucher\ benefit\-perks|hapkido\ voucher\ benefits\-perk|hapkido\ voucher\ benefit\-scheme|hapkido\ voucher\ benefit\-schemes|hapkido\ voucher\ benefit\-option|hapkido\ voucher\ benefit\-options|hapkido\ voucher\ benefit\-policy|hapkido\ voucher\ benefit\-policies|hapkido\ voucher\ benefit\-entitlement|hapkido\ voucher\ benefit\-reimbursement|hapkido\ voucher\ benefit\-stipend|hapkido\ voucher\ benefit\-allowance|a\ hapkido\ voucher\ benefit\ plan|a\ hapkido\ voucher\ benefit\ plans|a\ hapkido\ voucher\ benefit\ package|a\ hapkido\ voucher\ benefit\ packages|a\ hapkido\ voucher\ benefits\ plan|a\ hapkido\ voucher\ benefits\ package|a\ hapkido\ voucher\ benefit\ perk|a\ hapkido\ voucher\ benefit\ scheme|a\ hapkido\ voucher\ benefit\ policy|the\ hapkido\ voucher\ benefit\ plan|the\ hapkido\ voucher\ benefit\ package|the\ hapkido\ voucher\ benefits\ plan|the\ hapkido\ voucher\ benefits\ package|the\ hapkido\ voucher\ benefit\ perk|the\ hapkido\ voucher\ benefit\ scheme|hapkido\ voucher\ benefit\ today|hapkido\ voucher\ benefits\ today|hapkido\ voucher\ benefit\ now|hapkido\ voucher\ benefits\ now|hapkido\ voucher\ benefit\ plan\ today|hapkido\ voucher\ benefit\ program\ today|hapkido\ voucher\ benefit\ of\ \$400|hapkido\ voucher\ benefits\ of\ \$400|hapkido\ voucher\ benefit\ worth\ \$400|hapkido\ voucher\ benefits\ worth\ \$400|hapkido\ voucher\ benefit\ up\ to\ \$400|hapkido\ voucher\ benefits\ up\ to\ \$400|hapkido\ voucher\ benefit\ of\ \$600|hapkido\ voucher\ benefits\ of\ \$600|hapkido\ voucher\ benefit\ worth\ \$600|hapkido\ voucher\ benefits\ worth\ \$600|hapkido\ voucher\ benefit\ up\ to\ \$600|hapkido\ voucher\ benefits\ up\ to\ \$600|hapkido\ voucher\ benefit\ of\ \$800|hapkido\ voucher\ benefits\ of\ \$800|hapkido\ voucher\ benefit\ worth\ \$800|hapkido\ voucher\ benefits\ worth\ \$800|hapkido\ voucher\ benefit\ up\ to\ \$800|hapkido\ voucher\ benefits\ up\ to\ \$800|hapkido\ voucher\ benefit\ for\ dads|hapkido\ voucher\ benefits\ for\ dads|hapkido\ voucher\ benefit\ for\ fathers|hapkido\ voucher\ benefits\ for\ fathers|hapkido\ voucher\ benefits\ for\ parents|hapkido\ voucher\ benefit\ for\ crew|hapkido\ voucher\ benefits\ for\ crew|hapkido\ voucher\ benefit\ for\ aides|hapkido\ voucher\ benefits\ for\ aides|hapkido\ voucher\ benefit\ for\ temps|hapkido\ voucher\ benefits\ for\ temps|hapkido\ voucher\ benefit\ for\ helpers|hapkido\ voucher\ benefits\ for\ helpers|hapkido\ voucher\ benefit\ for\ apprentices|hapkido\ voucher\ benefits\ for\ apprentices|hapkido\ voucher\ benefit\ for\ applicants|hapkido\ voucher\ benefits\ for\ applicants|hapkido\ voucher\ benefit\ for\ candidates|hapkido\ voucher\ benefits\ for\ candidates|hapkido\ voucher\ benefit\ for\ executives|hapkido\ voucher\ benefits\ for\ executives|hapkido\ voucher\ benefit\ bonus|hapkido\ voucher\ benefits\ bonus|hapkido\ voucher\ benefit\ grant|hapkido\ voucher\ benefits\ grant|hapkido\ voucher\ benefit\ points|hapkido\ voucher\ benefits\ points|hapkido\ voucher\ benefit\ reward|hapkido\ voucher\ benefits\ reward|hapkido\ voucher\ benefit\ coverage|hapkido\ voucher\ benefits\ coverage|hapkido\ voucher\ benefit\ fund|hapkido\ voucher\ benefits\ fund|hapkido\ voucher\ benefit\ support|hapkido\ voucher\ benefits\ support|additional\ hapkido\ voucher\ benefit|additional\ hapkido\ voucher\ benefits|extra\ hapkido\ voucher\ benefit|extra\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ \$400|hapkido\ voucher\ benefits\ \$400|hapkido\ voucher\ benefit\ \$600|hapkido\ voucher\ benefits\ \$600|hapkido\ voucher\ benefit\ \$800|hapkido\ voucher\ benefits\ \$800|hapkido\ voucher\ benefit\ \$900|hapkido\ voucher\ benefits\ \$900|hapkido\ voucher\ benefit\ of\ \$900|hapkido\ voucher\ benefits\ of\ \$900|hapkido\ voucher\ benefit\ worth\ \$900|hapkido\ voucher\ benefits\ worth\ \$900|hapkido\ voucher\ benefit\ up\ to\ \$900|hapkido\ voucher\ benefits\ up\ to\ \$900|hapkido\ voucher\ benefit\ for\ moms|hapkido\ voucher\ benefits\ for\ moms|hapkido\ voucher\ benefit\ for\ mothers|hapkido\ voucher\ benefits\ for\ mothers|hapkido\ voucher\ benefit\ for\ kids|hapkido\ voucher\ benefits\ for\ kids|hapkido\ voucher\ benefit\ for\ children|hapkido\ voucher\ benefits\ for\ children|hapkido\ voucher\ benefit\ for\ seniors|hapkido\ voucher\ benefits\ for\ seniors|hapkido\ voucher\ benefit\ for\ retirees|hapkido\ voucher\ benefits\ for\ retirees|hapkido\ voucher\ benefit\ for\ veterans|hapkido\ voucher\ benefits\ for\ veterans|hapkido\ voucher\ benefit\ for\ spouses|hapkido\ voucher\ benefits\ for\ spouses|hapkido\ voucher\ benefit\ for\ partners|hapkido\ voucher\ benefits\ for\ partners|hapkido\ voucher\ benefit\ for\ families|hapkido\ voucher\ benefits\ for\ families|hapkido\ voucher\ benefit\ for\ dependents|hapkido\ voucher\ benefits\ for\ dependents|hapkido\ voucher\ benefit\ card|hapkido\ voucher\ benefits\ card|hapkido\ voucher\ benefit\ pass|hapkido\ voucher\ benefits\ pass|hapkido\ voucher\ benefit\ access|hapkido\ voucher\ benefits\ access|hapkido\ voucher\ benefit\ entry|hapkido\ voucher\ benefits\ entry|hapkido\ voucher\ benefit\ \$1000|hapkido\ voucher\ benefits\ \$1000|hapkido\ voucher\ benefit\ worth\ \$1000|hapkido\ voucher\ benefits\ worth\ \$1000|hapkido\ voucher\ benefit\ up\ to\ \$1000|hapkido\ voucher\ benefits\ up\ to\ \$1000|hapkido\ voucher\ benefit\ \$125|hapkido\ voucher\ benefits\ \$125|hapkido\ voucher\ benefit\ \$175|hapkido\ voucher\ benefits\ \$175|hapkido\ voucher\ benefit\ for\ grandparents|hapkido\ voucher\ benefits\ for\ grandparents|hapkido\ voucher\ benefit\ for\ toddlers|hapkido\ voucher\ benefits\ for\ toddlers|hapkido\ voucher\ benefit\ for\ infants|hapkido\ voucher\ benefits\ for\ infants|hapkido\ voucher\ benefit\ for\ babies|hapkido\ voucher\ benefits\ for\ babies|hapkido\ voucher\ benefit\ for\ teens|hapkido\ voucher\ benefits\ for\ teens|hapkido\ voucher\ benefit\ for\ teenagers|hapkido\ voucher\ benefits\ for\ teenagers|hapkido\ voucher\ benefit\ for\ adults|hapkido\ voucher\ benefits\ for\ adults|hapkido\ voucher\ benefit\ for\ women|hapkido\ voucher\ benefits\ for\ women|hapkido\ voucher\ benefit\ for\ men|hapkido\ voucher\ benefits\ for\ men|hapkido\ voucher\ benefit\ for\ girls|hapkido\ voucher\ benefits\ for\ girls|hapkido\ voucher\ benefit\ for\ boys|hapkido\ voucher\ benefits\ for\ boys|hapkido\ voucher\ benefit\ ticket|hapkido\ voucher\ benefits\ ticket|hapkido\ voucher\ benefits\ voucher|hapkido\ voucher\ benefit\ membership|hapkido\ voucher\ benefits\ membership|hapkido\ voucher\ benefit\ subscription|hapkido\ voucher\ benefits\ subscription|hapkido\ voucher\ benefit\ \$1500|hapkido\ voucher\ benefits\ \$1500|hapkido\ voucher\ benefit\ worth\ \$1500|hapkido\ voucher\ benefits\ worth\ \$1500|hapkido\ voucher\ benefit\ up\ to\ \$1500|hapkido\ voucher\ benefits\ up\ to\ \$1500|hapkido\ voucher\ benefit\ \$225|hapkido\ voucher\ benefits\ \$225|hapkido\ voucher\ benefit\ \$275|hapkido\ voucher\ benefits\ \$275|hapkido\ voucher\ benefit\ is\ included|hapkido\ voucher\ benefits\ are\ included|hapkido\ voucher\ benefit\ is\ provided|hapkido\ voucher\ benefits\ are\ provided|hapkido\ voucher\ benefit\ \-\ included|hapkido\ voucher\ benefits\ \-\ included|hapkido\ voucher\ benefit\ \-\ provided|hapkido\ voucher\ benefits\ \-\ provided|a\ monthly\ hapkido\ voucher\ benefit|a\ monthly\ hapkido\ voucher\ benefits|the\ monthly\ hapkido\ voucher\ benefit|hapkido\ voucher\ benefit\ per\ month|hapkido\ voucher\ benefits\ per\ month|hapkido\ voucher\ benefit\ per\ year|hapkido\ voucher\ benefits\ per\ year|hapkido\ voucher\ benefit\ \(worth\ \$100\)|hapkido\ voucher\ benefits\ \(worth\ \$100\)|hapkido\ voucher\ benefit\ \&\ more|hapkido\ voucher\ benefits\ \&\ more|hapkido\ voucher\ benefit\ from\ day\ one|hapkido\ voucher\ benefits\ from\ day\ one|hapkido\ voucher\ benefit\ for\ every\ employee|hapkido\ voucher\ benefits\ for\ every\ employee|hapkido\ voucher\ benefit\ for\ each\ employee|hapkido\ voucher\ benefits\ for\ each\ employee|hapkido\ voucher\ benefit\ for\ every\ worker|hapkido\ voucher\ benefits\ for\ every\ worker|hapkido\ voucher\ benefit\ for\ each\ worker|hapkido\ voucher\ benefits\ for\ each\ worker|hapkido\ voucher\ benefit\ for\ employee|hapkido\ voucher\ benefits\ for\ employee|hapkido\ voucher\ benefit\ for\ worker|hapkido\ voucher\ benefits\ for\ worker|hapkido\ voucher\ benefit\ for\ all\ the\ staff|hapkido\ voucher\ benefits\ for\ all\ the\ staff|hapkido\ voucher\ benefit\ for\ all\ the\ employees|hapkido\ voucher\ benefits\ for\ all\ the\ employees|hapkido\ voucher\ benefit\ perks|hapkido\ voucher\ benefits\ perks|hapkido\ voucher\ benefit\ weekly|hapkido\ voucher\ benefits\ weekly|hapkido\ voucher\ benefit\ \$700|hapkido\ voucher\ benefits\ \$700|hapkido\ voucher\ benefit\ \$500|hapkido\ voucher\ benefits\ \$500|hapkido\ voucher\ benefit\ worth\ \$950|hapkido\ voucher\ benefits\ worth\ \$950|hapkido\ voucher\ benefit\ worth\ \$700|hapkido\ voucher\ benefits\ worth\ \$700|hapkido\ voucher\ benefit\ up\ to\ \$700|hapkido\ voucher\ benefits\ up\ to\ \$700|hapkido\ voucher\ benefit\ for\ sons|hapkido\ voucher\ benefits\ for\ sons|hapkido\ voucher\ benefit\ for\ daughters|hapkido\ voucher\ benefits\ for\ daughters|hapkido\ voucher\ benefit\ for\ siblings|hapkido\ voucher\ benefits\ for\ siblings|hapkido\ voucher\ benefit\ for\ brothers|hapkido\ voucher\ benefits\ for\ brothers|hapkido\ voucher\ benefit\ for\ sisters|hapkido\ voucher\ benefits\ for\ sisters|hapkido\ voucher\ benefit\ for\ husbands|hapkido\ voucher\ benefits\ for\ husbands|hapkido\ voucher\ benefit\ for\ wives|hapkido\ voucher\ benefits\ for\ wives|hapkido\ voucher\ benefit\ for\ grandchildren|hapkido\ voucher\ benefits\ for\ grandchildren|hapkido\ voucher\ benefit\ for\ nieces|hapkido\ voucher\ benefits\ for\ nieces|hapkido\ voucher\ benefit\ for\ nephews|hapkido\ voucher\ benefits\ for\ nephews|hapkido\ voucher\ benefit\ for\ uncles|hapkido\ voucher\ benefits\ for\ uncles|hapkido\ voucher\ benefit\ for\ aunts|hapkido\ voucher\ benefits\ for\ aunts|hapkido\ voucher\ benefit\ for\ cousins|hapkido\ voucher\ benefits\ for\ cousins|hapkido\ voucher\ benefit\ wallet|hapkido\ voucher\ benefits\ wallet|hapkido\ voucher\ benefit\ gift|hapkido\ voucher\ benefits\ gift|hapkido\ voucher\ benefit\ coupon|hapkido\ voucher\ benefits\ coupon|hapkido\ voucher\ benefit\ deal|hapkido\ voucher\ benefits\ deal|hapkido\ voucher\ benefit\ credit\ card|hapkido\ voucher\ benefits\ credit\ card|hapkido\ voucher\ benefit\ gift\ card|hapkido\ voucher\ benefits\ gift\ card|hapkido\ voucher\ benefit\ \$2000|hapkido\ voucher\ benefits\ \$2000|hapkido\ voucher\ benefit\ worth\ \$2000|hapkido\ voucher\ benefits\ worth\ \$2000|hapkido\ voucher\ benefit\ up\ to\ \$2000|hapkido\ voucher\ benefits\ up\ to\ \$2000|hapkido\ voucher\ benefit\ \$325|hapkido\ voucher\ benefits\ \$325|hapkido\ voucher\ benefit\ \$375|hapkido\ voucher\ benefits\ \$375|hapkido\ voucher\ benefit…|hapkido\ voucher\ benefits…|hapkido\ voucher\ benefit\ …|hapkido\ voucher\ benefits\ …|hapkido\ voucher\ benefit\-|hapkido\ voucher\ benefits\-|hapkido\ voucher\ benefit\ \-|hapkido\ voucher\ benefits\ \-|hapkido\ voucher\ benefit–|hapkido\ voucher\ benefits–|hapkido\ voucher\ benefit—|hapkido\ voucher\ benefits—|hapkido\ voucher\ benefit\ wallet\ for\ employees|hapkido\ voucher\ benefits\ wallet\ for\ employees|hapkido\ voucher\ benefit\ wallet\ for\ staff|hapkido\ voucher\ benefits\ wallet\ for\ staff|hapkido\ voucher\ benefit\ for\ in\-laws|hapkido\ voucher\ benefits\ for\ in\-laws|hapkido\ voucher\ benefit\ for\ stepchildren|hapkido\ voucher\ benefits\ for\ stepchildren|hapkido\ voucher\ benefit\ for\ stepkids|hapkido\ voucher\ benefits\ for\ stepkids|hapkido\ voucher\ benefit\ for\ foster\ children|hapkido\ voucher\ benefits\ for\ foster\ children|hapkido\ voucher\ benefit\ for\ adopted\ children|hapkido\ voucher\ benefits\ for\ adopted\ children|hapkido\ voucher\ benefit\ for\ godchildren|hapkido\ voucher\ benefits\ for\ godchildren|hapkido\ voucher\ benefit\ for\ grandsons|hapkido\ voucher\ benefits\ for\ grandsons|hapkido\ voucher\ benefit\ for\ granddaughters|hapkido\ voucher\ benefits\ for\ granddaughters|hapkido\ voucher\ benefit\ for\ great\-grandchildren|hapkido\ voucher\ benefits\ for\ great\-grandchildren|hapkido\ voucher\ benefit\ for\ parents\-in\-law|hapkido\ voucher\ benefits\ for\ parents\-in\-law|hapkido\ voucher\ benefit\ for\ mothers\-in\-law|hapkido\ voucher\ benefits\ for\ mothers\-in\-law|hapkido\ voucher\ benefit\ for\ fathers\-in\-law|hapkido\ voucher\ benefits\ for\ fathers\-in\-law|hapkido\ voucher\ benefit\ for\ sisters\-in\-law|hapkido\ voucher\ benefits\ for\ sisters\-in\-law|hapkido\ voucher\ benefit\ for\ brothers\-in\-law|hapkido\ voucher\ benefits\ for\ brothers\-in\-law|hapkido\ voucher\ benefit\ check|hapkido\ voucher\ benefits\ check|hapkido\ voucher\ benefit\ payout|hapkido\ voucher\ benefits\ payout|hapkido\ voucher\ benefit\ app|hapkido\ voucher\ benefits\ app|hapkido\ voucher\ benefit\ portal|hapkido\ voucher\ benefits\ portal|hapkido\ voucher\ benefit\ account|hapkido\ voucher\ benefits\ account|hapkido\ voucher\ benefit\ balance|hapkido\ voucher\ benefits\ balance|hapkido\ voucher\ benefit\ \$2500|hapkido\ voucher\ benefits\ \$2500|hapkido\ voucher\ benefit\ worth\ \$2500|hapkido\ voucher\ benefits\ worth\ \$2500|hapkido\ voucher\ benefit\ up\ to\ \$2500|hapkido\ voucher\ benefits\ up\ to\ \$2500|hapkido\ voucher\ benefit\ \$100|hapkido\ voucher\ benefits\ \$100|hapkido\ voucher\ benefit\ \$425|hapkido\ voucher\ benefits\ \$425|hapkido\ voucher\ benefit\ \$475|hapkido\ voucher\ benefits\ \$475|hapkido\ voucher\ benefit\ each\ month|hapkido\ voucher\ benefits\ each\ month|hapkido\ voucher\ benefit\ every\ month|hapkido\ voucher\ benefits\ every\ month|hapkido\ voucher\ benefit\ each\ year|hapkido\ voucher\ benefits\ each\ year|hapkido\ voucher\ benefit\ every\ year|hapkido\ voucher\ benefits\ every\ year|hapkido\ voucher\ benefit\ each\ week|hapkido\ voucher\ benefits\ each\ week|hapkido\ voucher\ benefit\ every\ week|hapkido\ voucher\ benefits\ every\ week|hapkido\ voucher\ benefit\ each\ day|hapkido\ voucher\ benefits\ each\ day|hapkido\ voucher\ benefit\ every\ day|hapkido\ voucher\ benefits\ every\ day|hapkido\ voucher\ benefit\ per\ week|hapkido\ voucher\ benefits\ per\ week|hapkido\ voucher\ benefit\ per\ day|hapkido\ voucher\ benefits\ per\ day|hapkido\ voucher\ benefit;|hapkido\ voucher\ benefits;|hapkido\ voucher\ benefit,|hapkido\ voucher\ benefits,|hapkido\ voucher\ benefit\ check\ for\ employees|hapkido\ voucher\ benefits\ check\ for\ employees|hapkido\ voucher\ benefit\ account\ for\ staff|hapkido\ voucher\ benefits\ account\ for\ staff|free\ hapkido\ voucher\ benefits\ for\ all\ staff|free\ hapkido\ voucher\ benefit\ for\ all\ employees|free\ hapkido\ voucher\ benefits\ for\ all\ employees|free\ hapkido\ voucher\ benefits\ for\ team|free\ hapkido\ voucher\ benefit\ for\ volunteers|free\ hapkido\ voucher\ benefits\ for\ volunteers|free\ hapkido\ voucher\ benefit\ for\ workers|free\ hapkido\ voucher\ benefits\ for\ workers|free\ hapkido\ voucher\ benefit\ for\ everyone|free\ hapkido\ voucher\ benefits\ for\ everyone|free\ hapkido\ voucher\ benefit\ for\ team\ members|free\ hapkido\ voucher\ benefits\ for\ team\ members|free\ hapkido\ voucher\ benefit\ for\ colleagues|free\ hapkido\ voucher\ benefits\ for\ colleagues|includes\ hapkido\ voucher\ benefit\ for\ staff|includes\ hapkido\ voucher\ benefits\ for\ staff|includes\ hapkido\ voucher\ benefit\ for\ employees|includes\ hapkido\ voucher\ benefits\ for\ employees|includes\ hapkido\ voucher\ benefit\ for\ all\ staff|includes\ hapkido\ voucher\ benefits\ for\ all\ staff|includes\ hapkido\ voucher\ benefit\ for\ all\ employees|includes\ hapkido\ voucher\ benefits\ for\ all\ employees|includes\ hapkido\ voucher\ benefit\ for\ team|includes\ hapkido\ voucher\ benefits\ for\ team|includes\ hapkido\ voucher\ benefit\ for\ volunteers|includes\ hapkido\ voucher\ benefits\ for\ volunteers|includes\ hapkido\ voucher\ benefit\ for\ workers|includes\ hapkido\ voucher\ benefits\ for\ workers|includes\ hapkido\ voucher\ benefit\ for\ everyone|includes\ hapkido\ voucher\ benefits\ for\ everyone|includes\ hapkido\ voucher\ benefit\ for\ team\ members|includes\ hapkido\ voucher\ benefits\ for\ team\ members|includes\ hapkido\ voucher\ benefit\ for\ colleagues|includes\ hapkido\ voucher\ benefits\ for\ colleagues|with\ hapkido\ voucher\ benefit\ for\ staff|with\ hapkido\ voucher\ benefits\ for\ staff|with\ hapkido\ voucher\ benefit\ for\ employees|with\ hapkido\ voucher\ benefits\ for\ employees|with\ hapkido\ voucher\ benefit\ for\ all\ staff|with\ hapkido\ voucher\ benefits\ for\ all\ staff|with\ hapkido\ voucher\ benefit\ for\ all\ employees|with\ hapkido\ voucher\ benefits\ for\ all\ employees|with\ hapkido\ voucher\ benefit\ for\ team|with\ hapkido\ voucher\ benefits\ for\ team|with\ hapkido\ voucher\ benefit\ for\ volunteers|with\ hapkido\ voucher\ benefits\ for\ volunteers|with\ hapkido\ voucher\ benefit\ for\ workers|with\ hapkido\ voucher\ benefits\ for\ workers|with\ hapkido\ voucher\ benefit\ for\ everyone|with\ hapkido\ voucher\ benefits\ for\ everyone|with\ hapkido\ voucher\ benefit\ for\ team\ members|with\ hapkido\ voucher\ benefits\ for\ team\ members|with\ hapkido\ voucher\ benefit\ for\ colleagues|with\ hapkido\ voucher\ benefits\ for\ colleagues|our\ hapkido\ voucher\ benefits\ for\ employees|our\ hapkido\ voucher\ benefit\ for\ all\ staff|our\ hapkido\ voucher\ benefits\ for\ all\ staff|our\ hapkido\ voucher\ benefit\ for\ all\ employees|our\ hapkido\ voucher\ benefits\ for\ all\ employees|our\ hapkido\ voucher\ benefits\ for\ team|our\ hapkido\ voucher\ benefit\ for\ volunteers|our\ hapkido\ voucher\ benefits\ for\ volunteers|our\ hapkido\ voucher\ benefit\ for\ workers|our\ hapkido\ voucher\ benefits\ for\ workers|our\ hapkido\ voucher\ benefit\ for\ everyone|our\ hapkido\ voucher\ benefits\ for\ everyone|our\ hapkido\ voucher\ benefit\ for\ team\ members|our\ hapkido\ voucher\ benefits\ for\ team\ members|our\ hapkido\ voucher\ benefit\ for\ colleagues|our\ hapkido\ voucher\ benefits\ for\ colleagues|your\ hapkido\ voucher\ benefits\ for\ staff|your\ hapkido\ voucher\ benefit\ for\ employees|your\ hapkido\ voucher\ benefits\ for\ employees|your\ hapkido\ voucher\ benefit\ for\ all\ staff|your\ hapkido\ voucher\ benefits\ for\ all\ staff|your\ hapkido\ voucher\ benefit\ for\ all\ employees|your\ hapkido\ voucher\ benefits\ for\ all\ employees|your\ hapkido\ voucher\ benefit\ for\ team|your\ hapkido\ voucher\ benefits\ for\ team|your\ hapkido\ voucher\ benefit\ for\ volunteers|your\ hapkido\ voucher\ benefits\ for\ volunteers|your\ hapkido\ voucher\ benefit\ for\ workers|your\ hapkido\ voucher\ benefits\ for\ workers|your\ hapkido\ voucher\ benefit\ for\ everyone|your\ hapkido\ voucher\ benefits\ for\ everyone|your\ hapkido\ voucher\ benefit\ for\ team\ members|your\ hapkido\ voucher\ benefits\ for\ team\ members|your\ hapkido\ voucher\ benefit\ for\ colleagues|your\ hapkido\ voucher\ benefits\ for\ colleagues|hapkido\ voucher\ benefit\ for\ widows|hapkido\ voucher\ benefits\ for\ widows|hapkido\ voucher\ benefit\ for\ widowers|hapkido\ voucher\ benefits\ for\ widowers|hapkido\ voucher\ benefit\ for\ orphans|hapkido\ voucher\ benefits\ for\ orphans|hapkido\ voucher\ benefit\ for\ foster\ parents|hapkido\ voucher\ benefits\ for\ foster\ parents|hapkido\ voucher\ benefit\ for\ single\ parents|hapkido\ voucher\ benefits\ for\ single\ parents|hapkido\ voucher\ benefit\ for\ new\ parents|hapkido\ voucher\ benefits\ for\ new\ parents|hapkido\ voucher\ benefit\ for\ expecting\ mothers|hapkido\ voucher\ benefits\ for\ expecting\ mothers|hapkido\ voucher\ benefit\ for\ pregnant\ women|hapkido\ voucher\ benefits\ for\ pregnant\ women|hapkido\ voucher\ benefit\ helpline|hapkido\ voucher\ benefits\ helpline|hapkido\ voucher\ benefit\ hotline|hapkido\ voucher\ benefits\ hotline|hapkido\ voucher\ benefit\ center|hapkido\ voucher\ benefits\ center|hapkido\ voucher\ benefit\ centre|hapkido\ voucher\ benefits\ centre|hapkido\ voucher\ benefit\ office|hapkido\ voucher\ benefits\ office|hapkido\ voucher\ benefit\ desk|hapkido\ voucher\ benefits\ desk|hapkido\ voucher\ benefit\ line|hapkido\ voucher\ benefits\ line|hapkido\ voucher\ benefit\ \$3000|hapkido\ voucher\ benefits\ \$3000|hapkido\ voucher\ benefit\ worth\ \$3000|hapkido\ voucher\ benefits\ worth\ \$3000|hapkido\ voucher\ benefit\ up\ to\ \$3000|hapkido\ voucher\ benefits\ up\ to\ \$3000|hapkido\ voucher\ benefit\ \$525|hapkido\ voucher\ benefits\ \$525|hapkido\ voucher\ benefit\ \$575|hapkido\ voucher\ benefits\ \$575|hapkido\ voucher\ benefit\ twice\ a\ month|hapkido\ voucher\ benefits\ twice\ a\ month|hapkido\ voucher\ benefit\ twice\ a\ year|hapkido\ voucher\ benefits\ twice\ a\ year|hapkido\ voucher\ benefit\ once\ a\ month|hapkido\ voucher\ benefits\ once\ a\ month|hapkido\ voucher\ benefit\ once\ a\ year|hapkido\ voucher\ benefits\ once\ a\ year|hapkido\ voucher\ benefit\.\.|hapkido\ voucher\ benefits\.\.|free\ hapkido\-voucher\ benefit|free\ hapkido\-voucher\ benefits|includes\ hapkido\-voucher\ benefit|includes\ hapkido\-voucher\ benefits|with\ hapkido\-voucher\ benefit|with\ hapkido\-voucher\ benefits|our\ hapkido\-voucher\ benefit|our\ hapkido\-voucher\ benefits|your\ hapkido\-voucher\ benefit|your\ hapkido\-voucher\ benefits|a\ hapkido\-voucher\ benefits|the\ hapkido\-voucher\ benefit|monthly\ hapkido\-voucher\ benefit|monthly\ hapkido\-voucher\ benefits|annual\ hapkido\-voucher\ benefit|annual\ hapkido\-voucher\ benefits|generous\ hapkido\-voucher\ benefit|generous\ hapkido\-voucher\ benefits|paid\ hapkido\-voucher\ benefit|paid\ hapkido\-voucher\ benefits|hapkido\-voucher\ benefits\ for\ employees|hapkido\-voucher\ benefits\ for\ all\ staff|hapkido\-voucher\ benefits\ for\ all\ employees|hapkido\-voucher\ benefits\ for\ team|hapkido\-voucher\ benefit\ for\ volunteers|hapkido\-voucher\ benefits\ for\ volunteers|hapkido\-voucher\ benefit\ for\ workers|hapkido\-voucher\ benefits\ for\ workers|hapkido\-voucher\ benefit\ for\ everyone|hapkido\-voucher\ benefits\ for\ everyone|hapkido\-voucher\ benefit\ for\ team\ members|hapkido\-voucher\ benefits\ for\ team\ members|hapkido\-voucher\ benefit\ for\ colleagues|hapkido\-voucher\ benefits\ for\ colleagues|hapkido\-voucher\ benefit\ for\ contractors|hapkido\-voucher\ benefits\ for\ contractors|hapkido\-voucher\ benefit\ for\ interns|hapkido\-voucher\ benefits\ for\ interns|hapkido\-voucher\ benefit\ package|hapkido\-voucher\ benefits\ package|hapkido\-voucher\ benefit\ scheme|hapkido\-voucher\ benefits\ scheme|hapkido\-voucher\ benefit\ policy|hapkido\-voucher\ benefits\ policy|hapkido\-voucher\ benefit\ perk|hapkido\-voucher\ benefits\ perk|hapkido\-voucher\ benefit\ options|hapkido\-voucher\ benefits\ options|hapkido\ voucher\ benefit\ \$3500|hapkido\ voucher\ benefits\ \$3500|hapkido\ voucher\ benefit\ worth\ \$3500|hapkido\ voucher\ benefits\ worth\ \$3500|hapkido\ voucher\ benefit\ up\ to\ \$3500|hapkido\ voucher\ benefits\ up\ to\ \$3500|hapkido\ voucher\ benefit\ \$625|hapkido\ voucher\ benefits\ \$625|hapkido\ voucher\ benefit\ \$675|hapkido\ voucher\ benefits\ \$675|hapkido\ voucher\ benefit\ for\ stepparents|hapkido\ voucher\ benefits\ for\ stepparents|hapkido\ voucher\ benefit\ for\ stepmothers|hapkido\ voucher\ benefits\ for\ stepmothers|hapkido\ voucher\ benefit\ for\ stepfathers|hapkido\ voucher\ benefits\ for\ stepfathers|hapkido\ voucher\ benefit\ for\ godparents|hapkido\ voucher\ benefits\ for\ godparents|hapkido\ voucher\ benefit\ for\ godmothers|hapkido\ voucher\ benefits\ for\ godmothers|hapkido\ voucher\ benefit\ for\ godfathers|hapkido\ voucher\ benefits\ for\ godfathers|hapkido\ voucher\ benefit\ for\ boyfriends|hapkido\ voucher\ benefits\ for\ boyfriends|hapkido\ voucher\ benefit\ for\ girlfriends|hapkido\ voucher\ benefits\ for\ girlfriends|hapkido\ voucher\ benefit\ marketplace|hapkido\ voucher\ benefits\ marketplace|hapkido\ voucher\ benefit\ store|hapkido\ voucher\ benefits\ store|hapkido\ voucher\ benefit\ shop|hapkido\ voucher\ benefits\ shop|hapkido\ voucher\ benefit\ catalog|hapkido\ voucher\ benefits\ catalog|hapkido\ voucher\ benefit\ catalogue|hapkido\ voucher\ benefits\ catalogue|hapkido\ voucher\ benefit\ directory|hapkido\ voucher\ benefits\ directory|hapkido\ voucher\ benefit\ guide|hapkido\ voucher\ benefits\ guide|hapkido\ voucher\ benefit\ handbook|hapkido\ voucher\ benefits\ handbook|hapkido\ voucher\ benefit\ every\ other\ month|hapkido\ voucher\ benefits\ every\ other\ month|hapkido\ voucher\ benefit\ every\ other\ year|hapkido\ voucher\ benefits\ every\ other\ year|hapkido\ voucher\ benefit\ every\ other\ week|hapkido\ voucher\ benefits\ every\ other\ week|hapkido\ voucher\ benefit\ twice\ weekly|hapkido\ voucher\ benefits\ twice\ weekly|hapkido\ voucher\ benefit\ twice\ monthly|hapkido\ voucher\ benefits\ twice\ monthly|hapkido\ voucher\ benefit\ twice\ yearly|hapkido\ voucher\ benefits\ twice\ yearly|hapkido\ voucher\ benefit\ once\ weekly|hapkido\ voucher\ benefits\ once\ weekly|hapkido\ voucher\ benefits\.\.\.|"hapkido\ voucher\ benefit"|"hapkido\ voucher\ benefits"|'hapkido\ voucher\ benefit'|'hapkido\ voucher\ benefits'|“hapkido\ voucher\ benefit”|“hapkido\ voucher\ benefits”|‘hapkido\ voucher\ benefit’|‘hapkido\ voucher\ benefits’|\[hapkido\ voucher\ benefit\]|\[hapkido\ voucher\ benefits\]|\{hapkido\ voucher\ benefit\}|\{hapkido\ voucher\ benefits\}|«hapkido\ voucher\ benefit»|«hapkido\ voucher\ benefits»|\(hapkido\ voucher\ benefit|\(hapkido\ voucher\ benefits|\[hapkido\ voucher\ benefit|\[hapkido\ voucher\ benefits|hapkido​\ voucher\ benefit|hapkido​\ voucher\ benefits|hapkido\ voucher\ bene​fit|hapkido\ voucher\ bene​fits|hapkido‌\ voucher\ benefit|hapkido‌\ voucher\ benefits|hapkido\ voucher\ bene‌fit|hapkido\ voucher\ bene‌fits|hapkido‍\ voucher\ benefit|hapkido‍\ voucher\ benefits|hapkido\ voucher\ bene‍fit|hapkido\ voucher\ bene‍fits|hapkido­\ voucher\ benefit|hapkido­\ voucher\ benefits|hapkido\ voucher\ bene­fit|hapkido\ voucher\ bene­fits|hapkido⁠\ voucher\ benefit|hapkido⁠\ voucher\ benefits|hapkido\ voucher\ bene⁠fit|hapkido\ voucher\ bene⁠fits|hapkido﻿\ voucher\ benefit|hapkido﻿\ voucher\ benefits|hapkido\ voucher\ bene﻿fit|hapkido\ voucher\ bene﻿fits|hapkido\ voucher\ benefit\ \&\ perks|hapkido\ voucher\ benefits\ \&\ perks|hapkido\ voucher\ benefit\ \+\ perks|hapkido\ voucher\ benefits\ \+\ perks|hapkido\ voucher\ benefit\ \&\ benefits|hapkido\ voucher\ benefits\ \&\ benefits|hapkido\ voucher\ benefit\ \+\ benefits|hapkido\ voucher\ benefits\ \+\ benefits|hapkido\ voucher\ benefit\ \&\ extras|hapkido\ voucher\ benefits\ \&\ extras|hapkido\ voucher\ benefit\ \+\ extras|hapkido\ voucher\ benefits\ \+\ extras|plus\ hapkido\ voucher\ benefit|plus\ hapkido\ voucher\ benefits|plus\ hapkido\ voucher\ benefit\ program|plus\ hapkido\ voucher\ benefits\ program|also\ hapkido\ voucher\ benefit|also\ hapkido\ voucher\ benefits|also\ hapkido\ voucher\ benefit\ program|also\ hapkido\ voucher\ benefits\ program|our\ hapkido\ voucher\ benefit\ scheme|our\ hapkido\ voucher\ benefits\ scheme|our\ hapkido\ voucher\ benefit\ perk|our\ hapkido\ voucher\ benefits\ perk|your\ hapkido\ voucher\ benefits\ program|your\ hapkido\ voucher\ benefits\ plan|your\ hapkido\ voucher\ benefit\ package|your\ hapkido\ voucher\ benefits\ package|your\ hapkido\ voucher\ benefit\ scheme|your\ hapkido\ voucher\ benefits\ scheme|your\ hapkido\ voucher\ benefit\ perk|your\ hapkido\ voucher\ benefits\ perk|the\ hapkido\ voucher\ benefits\ program|the\ hapkido\ voucher\ benefits\ scheme|the\ hapkido\ voucher\ benefits\ perk|a\ hapkido\ voucher\ benefits\ scheme|a\ hapkido\ voucher\ benefits\ perk|free\ hapkido\ voucher\ benefit\ package|free\ hapkido\ voucher\ benefits\ package|free\ hapkido\ voucher\ benefit\ scheme|free\ hapkido\ voucher\ benefits\ scheme|free\ hapkido\ voucher\ benefit\ perk|free\ hapkido\ voucher\ benefits\ perk|staff\ hapkido\ voucher\ benefits\ program|staff\ hapkido\ voucher\ benefit\ plan|staff\ hapkido\ voucher\ benefits\ plan|staff\ hapkido\ voucher\ benefit\ package|staff\ hapkido\ voucher\ benefits\ package|staff\ hapkido\ voucher\ benefit\ scheme|staff\ hapkido\ voucher\ benefits\ scheme|staff\ hapkido\ voucher\ benefit\ perk|staff\ hapkido\ voucher\ benefits\ perk|employee\ hapkido\ voucher\ benefits\ plan|employee\ hapkido\ voucher\ benefit\ package|employee\ hapkido\ voucher\ benefits\ package|employee\ hapkido\ voucher\ benefit\ scheme|employee\ hapkido\ voucher\ benefits\ scheme|employee\ hapkido\ voucher\ benefit\ perk|employee\ hapkido\ voucher\ benefits\ perk|monthly\ hapkido\ voucher\ benefit\ scheme|monthly\ hapkido\ voucher\ benefits\ scheme|monthly\ hapkido\ voucher\ benefit\ perk|monthly\ hapkido\ voucher\ benefits\ perk|annual\ hapkido\ voucher\ benefits\ program|annual\ hapkido\ voucher\ benefits\ plan|annual\ hapkido\ voucher\ benefits\ package|annual\ hapkido\ voucher\ benefit\ scheme|annual\ hapkido\ voucher\ benefits\ scheme|annual\ hapkido\ voucher\ benefit\ perk|annual\ hapkido\ voucher\ benefits\ perk|generous\ hapkido\ voucher\ benefits\ plan|generous\ hapkido\ voucher\ benefits\ package|generous\ hapkido\ voucher\ benefit\ scheme|generous\ hapkido\ voucher\ benefits\ scheme|generous\ hapkido\ voucher\ benefit\ perk|generous\ hapkido\ voucher\ benefits\ perk|paid\ hapkido\ voucher\ benefit\ program|paid\ hapkido\ voucher\ benefits\ program|paid\ hapkido\ voucher\ benefit\ plan|paid\ hapkido\ voucher\ benefits\ plan|paid\ hapkido\ voucher\ benefit\ package|paid\ hapkido\ voucher\ benefits\ package|paid\ hapkido\ voucher\ benefit\ scheme|paid\ hapkido\ voucher\ benefits\ scheme|paid\ hapkido\ voucher\ benefit\ perk|paid\ hapkido\ voucher\ benefits\ perk|includes\ hapkido\ voucher\ benefits\ program|includes\ hapkido\ voucher\ benefit\ plan|includes\ hapkido\ voucher\ benefits\ plan|includes\ hapkido\ voucher\ benefit\ package|includes\ hapkido\ voucher\ benefits\ package|includes\ hapkido\ voucher\ benefit\ scheme|includes\ hapkido\ voucher\ benefits\ scheme|includes\ hapkido\ voucher\ benefit\ perk|includes\ hapkido\ voucher\ benefits\ perk|with\ hapkido\ voucher\ benefit\ program|with\ hapkido\ voucher\ benefits\ program|with\ hapkido\ voucher\ benefit\ plan|with\ hapkido\ voucher\ benefits\ plan|with\ hapkido\ voucher\ benefit\ package|with\ hapkido\ voucher\ benefits\ package|with\ hapkido\ voucher\ benefit\ scheme|with\ hapkido\ voucher\ benefits\ scheme|with\ hapkido\ voucher\ benefit\ perk|with\ hapkido\ voucher\ benefits\ perk|hapkido\ voucher\ benefit\ for\ fiances|hapkido\ voucher\ benefits\ for\ fiances|hapkido\ voucher\ benefit\ for\ fiancees|hapkido\ voucher\ benefits\ for\ fiancees|hapkido\ voucher\ benefit\ for\ roommates|hapkido\ voucher\ benefits\ for\ roommates|hapkido\ voucher\ benefit\ for\ housemates|hapkido\ voucher\ benefits\ for\ housemates|hapkido\ voucher\ benefit\ for\ neighbors|hapkido\ voucher\ benefits\ for\ neighbors|hapkido\ voucher\ benefit\ for\ neighbours|hapkido\ voucher\ benefits\ for\ neighbours|hapkido\ voucher\ benefit\ for\ guests|hapkido\ voucher\ benefits\ for\ guests|hapkido\ voucher\ benefit\ for\ visitors|hapkido\ voucher\ benefits\ for\ visitors|hapkido\ voucher\ benefit\ lounge|hapkido\ voucher\ benefits\ lounge|hapkido\ voucher\ benefit\ room|hapkido\ voucher\ benefits\ room|hapkido\ voucher\ benefit\ space|hapkido\ voucher\ benefits\ space|hapkido\ voucher\ benefit\ area|hapkido\ voucher\ benefits\ area|hapkido\ voucher\ benefit\ zone|hapkido\ voucher\ benefits\ zone|hapkido\ voucher\ benefit\ corner|hapkido\ voucher\ benefits\ corner|hapkido\ voucher\ benefit\ hub|hapkido\ voucher\ benefits\ hub|hapkido\ voucher\ benefit\ club|hapkido\ voucher\ benefits\ club|hapkido\ voucher\ benefit\ \$4000|hapkido\ voucher\ benefits\ \$4000|hapkido\ voucher\ benefit\ worth\ \$4000|hapkido\ voucher\ benefits\ worth\ \$4000|hapkido\ voucher\ benefit\ up\ to\ \$4000|hapkido\ voucher\ benefits\ up\ to\ \$4000|hapkido\ voucher\ benefit\ \$725|hapkido\ voucher\ benefits\ \$725|hapkido\ voucher\ benefit\ \$775|hapkido\ voucher\ benefits\ \$775|hapkido\ voucher\ benefit\ every\ fortnight|hapkido\ voucher\ benefits\ every\ fortnight|hapkido\ voucher\ benefit\ fortnightly|hapkido\ voucher\ benefits\ fortnightly|hapkido\ voucher\ benefit\ biweekly|hapkido\ voucher\ benefits\ biweekly|hapkido\ voucher\ benefit\ every\ two\ weeks|hapkido\ voucher\ benefits\ every\ two\ weeks|hapkido\ voucher\ benefit\ every\ two\ months|hapkido\ voucher\ benefits\ every\ two\ months|hapkido\ voucher\ benefit\~|hapkido\ voucher\ benefits\~|hapkido\ voucher\ benefit\*|hapkido\ voucher\ benefits\*|hapkido\ voucher\ benefit\ for\ landlords|hapkido\ voucher\ benefits\ for\ landlords|hapkido\ voucher\ benefit\ for\ landladies|hapkido\ voucher\ benefits\ for\ landladies|hapkido\ voucher\ benefit\ for\ tenants|hapkido\ voucher\ benefits\ for\ tenants|hapkido\ voucher\ benefit\ for\ renters|hapkido\ voucher\ benefits\ for\ renters|hapkido\ voucher\ benefit\ for\ homeowners|hapkido\ voucher\ benefits\ for\ homeowners|hapkido\ voucher\ benefit\ for\ residents|hapkido\ voucher\ benefits\ for\ residents|hapkido\ voucher\ benefit\ for\ occupants|hapkido\ voucher\ benefits\ for\ occupants|hapkido\ voucher\ benefit\ for\ dwellers|hapkido\ voucher\ benefits\ for\ dwellers|hapkido\ voucher\ benefit\ for\ lodgers|hapkido\ voucher\ benefits\ for\ lodgers|hapkido\ voucher\ benefit\ for\ boarders|hapkido\ voucher\ benefits\ for\ boarders|hapkido\ voucher\ benefit\ arena|hapkido\ voucher\ benefits\ arena|hapkido\ voucher\ benefit\ stadium|hapkido\ voucher\ benefits\ stadium|hapkido\ voucher\ benefit\ venue|hapkido\ voucher\ benefits\ venue|hapkido\ voucher\ benefit\ campus|hapkido\ voucher\ benefits\ campus|hapkido\ voucher\ benefit\ facility|hapkido\ voucher\ benefits\ facility|hapkido\ voucher\ benefit\ complex|hapkido\ voucher\ benefits\ complex|hapkido\ voucher\ benefit\ pavilion|hapkido\ voucher\ benefits\ pavilion|hapkido\ voucher\ benefit\ terrace|hapkido\ voucher\ benefits\ terrace|hapkido\ voucher\ benefit\ balcony|hapkido\ voucher\ benefits\ balcony|hapkido\ voucher\ benefit\ deck|hapkido\ voucher\ benefits\ deck|hapkido\ voucher\ benefit\ patio|hapkido\ voucher\ benefits\ patio|hapkido\ voucher\ benefit\ \$4500|hapkido\ voucher\ benefits\ \$4500|hapkido\ voucher\ benefit\ worth\ \$4500|hapkido\ voucher\ benefits\ worth\ \$4500|hapkido\ voucher\ benefit\ up\ to\ \$4500|hapkido\ voucher\ benefits\ up\ to\ \$4500|hapkido\ voucher\ benefit\ \$825|hapkido\ voucher\ benefits\ \$825|hapkido\ voucher\ benefit\ \$875|hapkido\ voucher\ benefits\ \$875|hapkido\ voucher\ benefit\ each\ quarter|hapkido\ voucher\ benefits\ each\ quarter|hapkido\ voucher\ benefit\ per\ quarter|hapkido\ voucher\ benefits\ per\ quarter|hapkido\ voucher\ benefit\ every\ semester|hapkido\ voucher\ benefits\ every\ semester|hapkido\ voucher\ benefit\ each\ semester|hapkido\ voucher\ benefits\ each\ semester|hapkido\ voucher\ benefit\ per\ semester|hapkido\ voucher\ benefits\ per\ semester|hapkido\ voucher\ benefit\ every\ trimester|hapkido\ voucher\ benefits\ every\ trimester|hapkido\ voucher\ benefit\^|hapkido\ voucher\ benefits\^|hapkido\ voucher\ benefit\#|hapkido\ voucher\ benefits\#|hapkido\ voucher\ benefit@|hapkido\ voucher\ benefits@|•hapkido\ voucher\ benefit|•hapkido\ voucher\ benefits|\*\ hapkido\ voucher\ benefit|\*\ hapkido\ voucher\ benefits|>\ hapkido\ voucher\ benefit|>\ hapkido\ voucher\ benefits|—\ hapkido\ voucher\ benefit|—\ hapkido\ voucher\ benefits|–\ hapkido\ voucher\ benefit|–\ hapkido\ voucher\ benefits|enjoy\ hapkido\ voucher\ benefit|enjoy\ hapkido\ voucher\ benefits|enjoy\ hapkido\ voucher\ benefit\ program|enjoy\ hapkido\ voucher\ benefits\ program|get\ hapkido\ voucher\ benefit|get\ hapkido\ voucher\ benefits|get\ hapkido\ voucher\ benefit\ program|get\ hapkido\ voucher\ benefits\ program|receive\ hapkido\ voucher\ benefit|receive\ hapkido\ voucher\ benefits|receive\ hapkido\ voucher\ benefit\ program|receive\ hapkido\ voucher\ benefits\ program|offering\ hapkido\ voucher\ benefit|offering\ hapkido\ voucher\ benefits|offering\ hapkido\ voucher\ benefit\ program|offering\ hapkido\ voucher\ benefits\ program|providing\ hapkido\ voucher\ benefit|providing\ hapkido\ voucher\ benefits|providing\ hapkido\ voucher\ benefit\ program|providing\ hapkido\ voucher\ benefits\ program|featuring\ hapkido\ voucher\ benefit|featuring\ hapkido\ voucher\ benefits|featuring\ hapkido\ voucher\ benefit\ program|featuring\ hapkido\ voucher\ benefits\ program|hapkido\ voucher\ benefit\ \&\ rewards|hapkido\ voucher\ benefits\ \&\ rewards|hapkido\ voucher\ benefit\ \+\ rewards|hapkido\ voucher\ benefits\ \+\ rewards|hapkido\ voucher\ benefit\ \&\ savings|hapkido\ voucher\ benefits\ \&\ savings|hapkido\ voucher\ benefit\ \+\ savings|hapkido\ voucher\ benefits\ \+\ savings|hapkido\ voucher\ benefit\ \&\ discounts|hapkido\ voucher\ benefits\ \&\ discounts|hapkido\ voucher\ benefit\ \+\ discounts|hapkido\ voucher\ benefits\ \+\ discounts|‹hapkido\ voucher\ benefit›|‹hapkido\ voucher\ benefits›|„hapkido\ voucher\ benefit“|„hapkido\ voucher\ benefits“|〈hapkido\ voucher\ benefit〉|〈hapkido\ voucher\ benefits〉|​hapkido\ voucher\ benefit|​hapkido\ voucher\ benefits|hapkido\ voucher\ benefit​|hapkido\ voucher\ benefits​|⁠hapkido\ voucher\ benefit|⁠hapkido\ voucher\ benefits|hapkido\ voucher\ benefit⁠|hapkido\ voucher\ benefits⁠|﻿hapkido\ voucher\ benefit|﻿hapkido\ voucher\ benefits|hapkido\ voucher\ benefit﻿|hapkido\ voucher\ benefits﻿|great\ hapkido\ voucher\ benefit|great\ hapkido\ voucher\ benefits|great\ hapkido\ voucher\ benefit\ program|discounted\ hapkido\ voucher\ benefit|discounted\ hapkido\ voucher\ benefits|discounted\ hapkido\ voucher\ benefit\ program|employer\-paid\ hapkido\ voucher\ benefit|employer\-paid\ hapkido\ voucher\ benefits|employer\-paid\ hapkido\ voucher\ benefit\ program|company\-paid\ hapkido\ voucher\ benefit|company\-paid\ hapkido\ voucher\ benefits|company\-paid\ hapkido\ voucher\ benefit\ program|exclusive\ hapkido\ voucher\ benefit|exclusive\ hapkido\ voucher\ benefits|exclusive\ hapkido\ voucher\ benefit\ program|premium\ hapkido\ voucher\ benefit|premium\ hapkido\ voucher\ benefits|premium\ hapkido\ voucher\ benefit\ program|hapkido\ voucher\ benefit\ after\ probation|hapkido\ voucher\ benefits\ after\ probation|hapkido\ voucher\ benefit\ for\ part\-time\ employees|hapkido\ voucher\ benefits\ for\ part\-time\ employees|hapkido\ voucher\ benefit\ for\ full\-time\ employees|hapkido\ voucher\ benefits\ for\ full\-time\ employees|hapkido\ voucher\ benefit\?\?|hapkido\ voucher\ benefits\?\?|hapkido\ voucher\ benefits!\?|hapkido\ voucher\ benefit\ for\ customers|hapkido\ voucher\ benefits\ for\ customers|hapkido\ voucher\ benefit\ for\ clients|hapkido\ voucher\ benefits\ for\ clients|hapkido\ voucher\ benefits\ for\ members|hapkido\ voucher\ benefit\ for\ subscribers|hapkido\ voucher\ benefits\ for\ subscribers|hapkido\ voucher\ benefit\ for\ patrons|hapkido\ voucher\ benefits\ for\ patrons|hapkido\ voucher\ benefit\ for\ shoppers|hapkido\ voucher\ benefits\ for\ shoppers|hapkido\ voucher\ benefit\ for\ buyers|hapkido\ voucher\ benefits\ for\ buyers|hapkido\ voucher\ benefit\ for\ users|hapkido\ voucher\ benefits\ for\ users|hapkido\ voucher\ benefit\ studio|hapkido\ voucher\ benefits\ studio|hapkido\ voucher\ benefit\ gymnasium|hapkido\ voucher\ benefits\ gymnasium|hapkido\ voucher\ benefit\ courtyard|hapkido\ voucher\ benefits\ courtyard|hapkido\ voucher\ benefit\ garden|hapkido\ voucher\ benefits\ garden|hapkido\ voucher\ benefit\ rooftop|hapkido\ voucher\ benefits\ rooftop|hapkido\ voucher\ benefit\ clubhouse|hapkido\ voucher\ benefits\ clubhouse|hapkido\ voucher\ benefit\ lodge|hapkido\ voucher\ benefits\ lodge|hapkido\ voucher\ benefit\ resort|hapkido\ voucher\ benefits\ resort|hapkido\ voucher\ benefit\ \$5000|hapkido\ voucher\ benefits\ \$5000|hapkido\ voucher\ benefit\ worth\ \$5000|hapkido\ voucher\ benefits\ worth\ \$5000|hapkido\ voucher\ benefit\ up\ to\ \$5000|hapkido\ voucher\ benefits\ up\ to\ \$5000|hapkido\ voucher\ benefit\ \$925|hapkido\ voucher\ benefits\ \$925|hapkido\ voucher\ benefit\ \$975|hapkido\ voucher\ benefits\ \$975|hapkido\ voucher\ benefit\ per\ annum|hapkido\ voucher\ benefits\ per\ annum|hapkido\ voucher\ benefit\ each\ trimester|hapkido\ voucher\ benefits\ each\ trimester|hapkido\ voucher\ benefit\ per\ trimester|hapkido\ voucher\ benefits\ per\ trimester|hapkido\ voucher\ benefit\ every\ academic\ year|hapkido\ voucher\ benefits\ every\ academic\ year|hapkido\ voucher\ benefit\ each\ academic\ year|hapkido\ voucher\ benefits\ each\ academic\ year|claim\ hapkido\ voucher\ benefit|claim\ hapkido\ voucher\ benefits|redeem\ hapkido\ voucher\ benefit|redeem\ hapkido\ voucher\ benefits|unlock\ hapkido\ voucher\ benefit|unlock\ hapkido\ voucher\ benefits|access\ hapkido\ voucher\ benefit|access\ hapkido\ voucher\ benefits|explore\ hapkido\ voucher\ benefit|explore\ hapkido\ voucher\ benefits|discover\ hapkido\ voucher\ benefit|discover\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ \&\ bonuses|hapkido\ voucher\ benefits\ \&\ bonuses|hapkido\ voucher\ benefit\ \+\ bonuses|hapkido\ voucher\ benefits\ \+\ bonuses|hapkido\ voucher\ benefit\ \&\ offers|hapkido\ voucher\ benefits\ \&\ offers|hapkido\ voucher\ benefit\ \+\ offers|hapkido\ voucher\ benefits\ \+\ offers|hapkido\ voucher\ benefit\ \&\ deals|hapkido\ voucher\ benefits\ \&\ deals|hapkido\ voucher\ benefit\ \+\ deals|hapkido\ voucher\ benefits\ \+\ deals|《hapkido\ voucher\ benefit》|《hapkido\ voucher\ benefits》|「hapkido\ voucher\ benefit」|「hapkido\ voucher\ benefits」|【hapkido\ voucher\ benefit】|【hapkido\ voucher\ benefits】|hapkido\ voucher\ benefit%|hapkido\ voucher\ benefits%|amazing\ hapkido\ voucher\ benefit|amazing\ hapkido\ voucher\ benefits|amazing\ hapkido\ voucher\ benefit\ program|wonderful\ hapkido\ voucher\ benefit|wonderful\ hapkido\ voucher\ benefits|wonderful\ hapkido\ voucher\ benefit\ program|outstanding\ hapkido\ voucher\ benefit|outstanding\ hapkido\ voucher\ benefits|outstanding\ hapkido\ voucher\ benefit\ program|exceptional\ hapkido\ voucher\ benefit|exceptional\ hapkido\ voucher\ benefits|exceptional\ hapkido\ voucher\ benefit\ program|special\ hapkido\ voucher\ benefit|special\ hapkido\ voucher\ benefits|special\ hapkido\ voucher\ benefit\ program|unique\ hapkido\ voucher\ benefit|unique\ hapkido\ voucher\ benefits|unique\ hapkido\ voucher\ benefit\ program|\$200\ hapkido\ voucher\ benefit|\$200\ hapkido\ voucher\ benefits|\$500\ hapkido\ voucher\ benefit|\$500\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ up\ to\ \$500|hapkido\ voucher\ benefits\ up\ to\ \$500|hapkido\ voucher\ benefit\ on\ fridays|hapkido\ voucher\ benefits\ on\ fridays|hapkido\ voucher\ benefit\ on\ weekends|hapkido\ voucher\ benefits\ on\ weekends|hapkido\ voucher\ benefit\ every\ friday|hapkido\ voucher\ benefit\ each\ friday|hapkido\ voucher\ benefit\ for\ athletes|hapkido\ voucher\ benefits\ for\ athletes|hapkido\ voucher\ benefit\ for\ players|hapkido\ voucher\ benefits\ for\ players|hapkido\ voucher\ benefit\ for\ coaches|hapkido\ voucher\ benefits\ for\ coaches|hapkido\ voucher\ benefit\ for\ referees|hapkido\ voucher\ benefits\ for\ referees|hapkido\ voucher\ benefit\ for\ spectators|hapkido\ voucher\ benefits\ for\ spectators|hapkido\ voucher\ benefit\ for\ fans|hapkido\ voucher\ benefits\ for\ fans|hapkido\ voucher\ benefit\ for\ supporters|hapkido\ voucher\ benefits\ for\ supporters|hapkido\ voucher\ benefit\ field|hapkido\ voucher\ benefits\ field|hapkido\ voucher\ benefit\ court|hapkido\ voucher\ benefits\ court|hapkido\ voucher\ benefit\ pitch|hapkido\ voucher\ benefits\ pitch|hapkido\ voucher\ benefit\ rink|hapkido\ voucher\ benefits\ rink|hapkido\ voucher\ benefit\ pool|hapkido\ voucher\ benefits\ pool|hapkido\ voucher\ benefit\ track|hapkido\ voucher\ benefits\ track|hapkido\ voucher\ benefit\ trail|hapkido\ voucher\ benefits\ trail|hapkido\ voucher\ benefit\ beach|hapkido\ voucher\ benefits\ beach|hapkido\ voucher\ benefit\ \$5500|hapkido\ voucher\ benefits\ \$5500|hapkido\ voucher\ benefit\ worth\ \$5500|hapkido\ voucher\ benefits\ worth\ \$5500|hapkido\ voucher\ benefit\ up\ to\ \$5500|hapkido\ voucher\ benefits\ up\ to\ \$5500|hapkido\ voucher\ benefit\ \$1025|hapkido\ voucher\ benefits\ \$1025|hapkido\ voucher\ benefit\ \$1075|hapkido\ voucher\ benefits\ \$1075|hapkido\ voucher\ benefit\ each\ season|hapkido\ voucher\ benefits\ each\ season|hapkido\ voucher\ benefit\ per\ season|hapkido\ voucher\ benefits\ per\ season|hapkido\ voucher\ benefit\ every\ term|hapkido\ voucher\ benefits\ every\ term|hapkido\ voucher\ benefit\ each\ term|hapkido\ voucher\ benefits\ each\ term|hapkido\ voucher\ benefit\ per\ term|hapkido\ voucher\ benefits\ per\ term|join\ hapkido\ voucher\ benefit|join\ hapkido\ voucher\ benefits|try\ hapkido\ voucher\ benefit|try\ hapkido\ voucher\ benefits|book\ hapkido\ voucher\ benefit|book\ hapkido\ voucher\ benefits|reserve\ hapkido\ voucher\ benefit|reserve\ hapkido\ voucher\ benefits|schedule\ hapkido\ voucher\ benefit|schedule\ hapkido\ voucher\ benefits|attend\ hapkido\ voucher\ benefit|attend\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ \&\ prizes|hapkido\ voucher\ benefits\ \&\ prizes|hapkido\ voucher\ benefit\ \+\ prizes|hapkido\ voucher\ benefits\ \+\ prizes|hapkido\ voucher\ benefit\ \&\ gifts|hapkido\ voucher\ benefits\ \&\ gifts|hapkido\ voucher\ benefit\ \+\ gifts|hapkido\ voucher\ benefits\ \+\ gifts|hapkido\ voucher\ benefit\ \&\ treats|hapkido\ voucher\ benefits\ \&\ treats|hapkido\ voucher\ benefit\ \+\ treats|hapkido\ voucher\ benefits\ \+\ treats|〔hapkido\ voucher\ benefit〕|〔hapkido\ voucher\ benefits〕|『hapkido\ voucher\ benefit』|『hapkido\ voucher\ benefits』|hapkido\ voucher\ benefit_|hapkido\ voucher\ benefits_|hapkido\ voucher\ benefit>|hapkido\ voucher\ benefits>|our\ weekly\ hapkido\ voucher\ benefit|our\ weekly\ hapkido\ voucher\ benefits|our\ monthly\ hapkido\ voucher\ benefit|our\ monthly\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefits\ of\ \$75|weekly\ hapkido\ voucher\ benefits\ package|hapkido\ voucher\ benefit\ for\ casual\ staff|hapkido\ voucher\ benefits\ for\ casual\ staff|hapkido\ voucher\ benefit\ for\ agency\ staff|hapkido\ voucher\ benefits\ for\ agency\ staff|hapkido\ voucher\ benefit\ for\ associates|hapkido\ voucher\ benefits\ for\ associates|hapkido\ voucher\ benefit\ for\ consultants|hapkido\ voucher\ benefits\ for\ consultants|hapkido\ voucher\ benefit\ for\ bar\ staff|hapkido\ voucher\ benefits\ for\ bar\ staff|hapkido\ voucher\ benefit\ for\ leadership|hapkido\ voucher\ benefits\ for\ leadership|hapkido\ voucher\ benefit\ for\ supervisors|hapkido\ voucher\ benefits\ for\ supervisors|hapkido\ voucher\ benefit\ of\ 200\ dollars|hapkido\ voucher\ benefits\ of\ 200\ dollars|hapkido\ voucher\ benefit\ for\ employees\ only|hapkido\ voucher\ benefits\ for\ employees\ only|hapkido\ voucher\ benefit\ up\ to\ \$50|hapkido\ voucher\ benefits\ up\ to\ \$50|hapkido\ voucher\ benefit\ \$50|hapkido\ voucher\ benefits\ \$50|hapkido\ voucher\ benefit\ \-\ free|hapkido\ voucher\ benefits\ \-\ free|hapkido\ voucher\ benefit\ starting\ now|hapkido\ voucher\ benefits\ starting\ now|unlimited\ hapkido\ voucher\ benefit|unlimited\ hapkido\ voucher\ benefits|unlimited\ hapkido\ voucher\ benefit\ program|full\ hapkido\ voucher\ benefit|full\ hapkido\ voucher\ benefits|full\ hapkido\ voucher\ benefit\ program|comprehensive\ hapkido\ voucher\ benefit|comprehensive\ hapkido\ voucher\ benefits|comprehensive\ hapkido\ voucher\ benefit\ program|onsite\ hapkido\ voucher\ benefit|onsite\ hapkido\ voucher\ benefits|onsite\ hapkido\ voucher\ benefit\ program|on\-site\ hapkido\ voucher\ benefit|on\-site\ hapkido\ voucher\ benefits|on\-site\ hapkido\ voucher\ benefit\ program|hapkido\ voucher\ benefit\ programme|hapkido\ voucher\ benefits\ programme|hapkido\ voucher\ benefit\ programmes|hapkido\ voucher\ benefit\ \(annual\)|hapkido\ voucher\ benefits\ \(annual\)|hapkido\ voucher\ benefit\ covered|hapkido\ voucher\ benefits\ covered|hapkido\ voucher\ benefit\ upon\ joining|hapkido\ voucher\ benefits\ upon\ joining|hapkido\ voucher\ benefit\ on\ joining|hapkido\ voucher\ benefit\ when\ you\ join|hapkido\ voucher\ benefit\ program:|hapkido\ voucher\ benefit\ program\?|hapkido\ voucher\ benefits\ program:|\*\*hapkido\ voucher\ benefit\ program\*\*|\*hapkido\ voucher\ benefit\ program\*|hapkido\ voucher\ benefit\ deals|hapkido\ voucher\ benefit\ offers|hapkido\ voucher\ benefits\ deals|hapkido\ voucher\ benefits\ offers|hapkido\ voucher\ benefit\ included\?|hapkido\ voucher\ benefits\ included\?|hapkido\ voucher\ benefit\ guaranteed|hapkido\ voucher\ benefits\ guaranteed|hapkido\ voucher\ benefit\ on\ us|hapkido\ voucher\ benefits\ on\ us|hapkido\ voucher\ benefit\ too|hapkido\ voucher\ benefits\ too|hapkido\ voucher\ benefit\ in\ pay|hapkido\ voucher\ benefits\ in\ pay|hapkido\ voucher\ benefit\ \(level\ 2\)|hapkido\ voucher\ benefits\ \(level\ 2\)|hapkido\ voucher\ benefit\ level\ 2|hapkido\ voucher\ benefits\ level\ 2|hapkido\ voucher\ benefit\ \(level\ 3\)|hapkido\ voucher\ benefit\ level\ 3|hapkido\ voucher\ benefit\ \(optional\)|hapkido\ voucher\ benefits\ \(optional\)|hapkido\ voucher\ benefit\ \(voluntary\)|hapkido\ voucher\ benefits\ \(voluntary\)|hapkido\ voucher\ benefit\ \(elective\)|hapkido\ voucher\ benefits\ \(elective\)|hapkido\ voucher\ benefit\ \(extra\)|hapkido\ voucher\ benefits\ \(extra\)|hapkido\ voucher\ benefit\ \(bonus\)|hapkido\ voucher\ benefits\ \(bonus\)|hapkido\ voucher\ benefit\ \(additional\)|hapkido\ voucher\ benefits\ \(additional\)|hapkido\ voucher\ benefit\ \(available\)|hapkido\ voucher\ benefits\ \(available\)|hapkido\ voucher\ benefit\ \(offered\)|hapkido\ voucher\ benefits\ \(offered\)|hapkido\ voucher\ benefit\ \(provided\)|hapkido\ voucher\ benefits\ \(provided\)|hapkido\ voucher\ benefit\ \(complimentary\)|hapkido\ voucher\ benefits\ \(complimentary\)|hapkido\ voucher\ benefit\ \(free\ of\ charge\)|hapkido\ voucher\ benefits\ \(free\ of\ charge\)|hapkido\ voucher\ benefit\ \(at\ no\ cost\)|hapkido\ voucher\ benefits\ \(at\ no\ cost\)|hapkido\ voucher\ benefit\ \(where\ applicable\)|hapkido\ voucher\ benefits\ \(where\ applicable\)|hapkido\ voucher\ benefit\ \(subject\ to\ availability\)|hapkido\ voucher\ benefits\ \(subject\ to\ availability\)|hapkido\ voucher\ benefit\ \(terms\ apply\)|hapkido\ voucher\ benefits\ \(terms\ apply\)|hapkido\ voucher\ benefit\ optional|hapkido\ voucher\ benefits\ optional|optional\ hapkido\ voucher\ benefit|optional\ hapkido\ voucher\ benefits|hapkido\ voucher\ optional\ benefit|hapkido\ voucher\ optional\ benefits|hapkido\ voucher\ benefit\ as\ an\ extra|hapkido\ voucher\ benefits\ as\ an\ extra|hapkido\ voucher\ benefit\ as\ a\ bonus|hapkido\ voucher\ benefits\ as\ a\ bonus|hapkido\ voucher\ benefit\ where\ applicable|hapkido\ voucher\ benefits\ where\ applicable|hapkido\ voucher\ benefit\ subject\ to\ availability|hapkido\ voucher\ benefits\ subject\ to\ availability|hapkido\ voucher\ benefit\ terms\ apply|hapkido\ voucher\ benefits\ terms\ apply|hapkido\ voucher\ benefit\ at\ no\ extra\ cost|hapkido\ voucher\ benefits\ at\ no\ extra\ cost|hapkido\ voucher\ benefit\ free\ of\ charge|hapkido\ voucher\ benefits\ free\ of\ charge|hapkido\ voucher\ benefit\ at\ no\ charge|hapkido\ voucher\ benefits\ at\ no\ charge|hapkido\ voucher\ benefit\ as\ part\ of\ compensation|hapkido\ voucher\ benefits\ as\ part\ of\ compensation|hapkido\ voucher\ benefit\ available\ now|hapkido\ voucher\ benefits\ available\ now|hapkido\ voucher\ benefit\ to\ employees|hapkido\ voucher\ benefits\ to\ employees|hapkido\ voucher\ benefit\ offering|hapkido\ voucher\ benefits\ offering|hapkido\ voucher\ benefit\ as\ well|hapkido\ voucher\ benefits\ as\ well|hapkido\ voucher\ benefit\ daily|hapkido\ voucher\ benefits\ daily|hapkido\ voucher\ benefit\ at\ work|hapkido\ voucher\ benefits\ at\ work|hapkido\ voucher\ benefit\ on\ site|hapkido\ voucher\ benefits\ on\ site|hapkido\ voucher\ benefit\ program\ at\ work|hapkido\ voucher\ benefit\ program\ on\ site|hapkido\ voucher\ benefit—included|hapkido\ voucher\ benefits—included|hapkido\ voucher\ benefit\ \&\ program|hapkido\ voucher\ benefits\ \&\ program|hapkido\ voucher\ benefit\ \(no\ cost\)|hapkido\ voucher\ benefits\ \(no\ cost\)|hapkido\ voucher\ benefit\ for\ the\ season|hapkido\ voucher\ benefits\ for\ the\ season|hapkido\ voucher\ benefit\ annual|hapkido\ voucher\ benefits\ annual|eligible\ for\ hapkido\ voucher\ benefit|eligible\ for\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ eligible|hapkido\ voucher\ benefits\ eligible|free\ hapkido\ voucher\ benefit\ \(optional\)|free\ hapkido\ voucher\ benefits\ \(optional\)|hapkido\ voucher\ benefit\ \(perk\)|hapkido\ voucher\ benefits\ \(perk\)|hapkido\ voucher\ benefit\ \(yearly\)|hapkido\ voucher\ benefits\ \(yearly\)|hapkido\ voucher\ benefit\ \(seasonal\)|hapkido\ voucher\ benefits\ \(seasonal\)|hapkido\ voucher\ benefit\ \(unlimited\)|hapkido\ voucher\ benefits\ \(unlimited\)|hapkido\ voucher\ benefit\ \(for\ all\)|hapkido\ voucher\ benefits\ \(for\ all\)|hapkido\ voucher\ benefit\ \(season\)|hapkido\ voucher\ benefits\ \(season\)|hapkido\ voucher\ benefit\ for\ cousin|hapkido\ voucher\ benefits\ for\ cousin|hapkido\ voucher\ benefit\ for\ son|hapkido\ voucher\ benefits\ for\ son|hapkido\ voucher\ benefit\ for\ daughter|hapkido\ voucher\ benefits\ for\ daughter|hapkido\ voucher\ benefit\ for\ brother|hapkido\ voucher\ benefits\ for\ brother|hapkido\ voucher\ benefit\ for\ sister|hapkido\ voucher\ benefits\ for\ sister|hapkido\ voucher\ benefit\ for\ husband|hapkido\ voucher\ benefits\ for\ husband|hapkido\ voucher\ benefit\ for\ wife|hapkido\ voucher\ benefits\ for\ wife|hapkido\ voucher\ benefit\ for\ niece|hapkido\ voucher\ benefits\ for\ niece|hapkido\ voucher\ benefit\ for\ nephew|hapkido\ voucher\ benefits\ for\ nephew|hapkido\ voucher\ benefit\ for\ uncle|hapkido\ voucher\ benefits\ for\ uncle|hapkido\ voucher\ benefit\ for\ aunt|hapkido\ voucher\ benefits\ for\ aunt|hapkido\ voucher\ benefit\ for\ grandchild|hapkido\ voucher\ benefits\ for\ grandchild|hapkido\ voucher\ benefit\ for\ sibling|hapkido\ voucher\ benefits\ for\ sibling|hapkido\ voucher\ benefit\ for\ parent|hapkido\ voucher\ benefits\ for\ parent|hapkido\ voucher\ benefit\ for\ mother|hapkido\ voucher\ benefits\ for\ mother|hapkido\ voucher\ benefit\ for\ father|hapkido\ voucher\ benefits\ for\ father|hapkido\ voucher\ benefit\ for\ child|hapkido\ voucher\ benefits\ for\ child|hapkido\ voucher\ benefit\ for\ spouse|hapkido\ voucher\ benefits\ for\ spouse|hapkido\ voucher\ benefit\ for\ partner|hapkido\ voucher\ benefits\ for\ partner|hapkido\ voucher\ benefit\ for\ dependent|hapkido\ voucher\ benefits\ for\ dependent|hapkido\ voucher\ benefit\ for\ retiree|hapkido\ voucher\ benefits\ for\ retiree|hapkido\ voucher\ benefit\ for\ veteran|hapkido\ voucher\ benefits\ for\ veteran|hapkido\ voucher\ benefit\ for\ senior|hapkido\ voucher\ benefits\ for\ senior|hapkido\ voucher\ benefit\ for\ grandparent|hapkido\ voucher\ benefits\ for\ grandparent|hapkido\ voucher\ benefit\ for\ toddler|hapkido\ voucher\ benefits\ for\ toddler|hapkido\ voucher\ benefit\ for\ infant|hapkido\ voucher\ benefits\ for\ infant|hapkido\ voucher\ benefit\ for\ baby|hapkido\ voucher\ benefits\ for\ baby|hapkido\ voucher\ benefit\ for\ teen|hapkido\ voucher\ benefits\ for\ teen|hapkido\ voucher\ benefit\ for\ teenager|hapkido\ voucher\ benefits\ for\ teenager|hapkido\ voucher\ benefit\ for\ adult|hapkido\ voucher\ benefits\ for\ adult|hapkido\ voucher\ benefit\ for\ woman|hapkido\ voucher\ benefits\ for\ woman|hapkido\ voucher\ benefit\ for\ man|hapkido\ voucher\ benefits\ for\ man|hapkido\ voucher\ benefit\ for\ girl|hapkido\ voucher\ benefits\ for\ girl|hapkido\ voucher\ benefit\ for\ boy|hapkido\ voucher\ benefits\ for\ boy|hapkido\ voucher\ benefit\ for\ your\ family|hapkido\ voucher\ benefits\ for\ your\ family|hapkido\ voucher\ benefit\ for\ family|hapkido\ voucher\ benefits\ for\ family|hapkido\ voucher\ benefit\ for\ your\ friends|hapkido\ voucher\ benefits\ for\ your\ friends|hapkido\ voucher\ benefit\ program\ included|hapkido\ voucher\ benefits\ program\ included|hapkido\ voucher\ benefit\ package\ included|hapkido\ voucher\ benefits\ package\ included|hapkido\ voucher\ benefit\ plan\ included|hapkido\ voucher\ benefits\ plan\ included|hapkido\ voucher\ benefit\ for\ coworkers|hapkido\ voucher\ benefits\ for\ coworkers|hapkido\ voucher\ benefit\ for\ co\-workers|hapkido\ voucher\ benefits\ for\ co\-workers|hapkido\ voucher\ benefit\ for\ coworker|hapkido\ voucher\ benefits\ for\ coworker|hapkido\ voucher\ benefit\ tomorrow|hapkido\ voucher\ benefits\ tomorrow|hapkido\ voucher\ benefit\ forever|hapkido\ voucher\ benefits\ forever|hapkido\ voucher\ benefit\ plus|hapkido\ voucher\ benefits\ plus|hapkido\ voucher\ benefit\ tonight|hapkido\ voucher\ benefits\ tonight|hapkido\ voucher\ benefit\ always|hapkido\ voucher\ benefits\ always|hapkido\ voucher\ benefit\ gym|hapkido\ voucher\ benefits\ gym|hapkido\ voucher\ benefit\ \(gym\)|hapkido\ voucher\ benefits\ \(gym\)|hapkido\ voucher\ benefit\ for\ friend|hapkido\ voucher\ benefits\ for\ friend|hapkido\ voucher\ benefit\ for\ friends|hapkido\ voucher\ benefits\ for\ friends|hapkido\ voucher\ benefit\ for\ grandma|hapkido\ voucher\ benefits\ for\ grandma|hapkido\ voucher\ benefit\ for\ grandpa|hapkido\ voucher\ benefits\ for\ grandpa|hapkido\ voucher\ benefit\ for\ roommate|hapkido\ voucher\ benefits\ for\ roommate|hapkido\ voucher\ benefit\ for\ boyfriend|hapkido\ voucher\ benefits\ for\ boyfriend|hapkido\ voucher\ benefit\ for\ girlfriend|hapkido\ voucher\ benefits\ for\ girlfriend|hapkido\ voucher\ benefit\ of\ \$650|hapkido\ voucher\ benefits\ of\ \$650|hapkido\ voucher\ benefit\ worth\ \$650|hapkido\ voucher\ benefits\ worth\ \$650|hapkido\ voucher\ benefit\ up\ to\ \$650|hapkido\ voucher\ benefits\ up\ to\ \$650|hapkido\ voucher\ benefit\ \$650|hapkido\ voucher\ benefits\ \$650|hapkido\ voucher\ benefit\ of\ \$750|hapkido\ voucher\ benefits\ of\ \$750|hapkido\ voucher\ benefit\ worth\ \$750|hapkido\ voucher\ benefits\ worth\ \$750|hapkido\ voucher\ benefit\ up\ to\ \$750|hapkido\ voucher\ benefits\ up\ to\ \$750|hapkido\ voucher\ benefit\ \$750|hapkido\ voucher\ benefits\ \$750|hapkido\ voucher\ benefit\ of\ \$850|hapkido\ voucher\ benefits\ of\ \$850|hapkido\ voucher\ benefit\ worth\ \$850|hapkido\ voucher\ benefits\ worth\ \$850|hapkido\ voucher\ benefit\ up\ to\ \$850|hapkido\ voucher\ benefits\ up\ to\ \$850|hapkido\ voucher\ benefit\ \$850|hapkido\ voucher\ benefits\ \$850|hapkido\ voucher\ benefit\ \(pool\)|hapkido\ voucher\ benefits\ \(pool\)|hapkido\ voucher\ benefit\ \(court\)|hapkido\ voucher\ benefits\ \(court\)|hapkido\ voucher\ benefit\ \(field\)|hapkido\ voucher\ benefits\ \(field\)|hapkido\ voucher\ benefit\ \(track\)|hapkido\ voucher\ benefits\ \(track\)|hapkido\ voucher\ benefit\ \(rink\)|hapkido\ voucher\ benefits\ \(rink\)|hapkido\ voucher\ benefit\ \(studio\)|hapkido\ voucher\ benefits\ \(studio\)|hapkido\ voucher\ benefit"|hapkido\ voucher\ benefits"|hapkido\ voucher\ benefit'|hapkido\ voucher\ benefits'|hapkido\ voucher\ benefit\]|hapkido\ voucher\ benefits\]|hapkido\ voucher\ benefit\}|hapkido\ voucher\ benefits\}|hapkido\ voucher\ benefit”|hapkido\ voucher\ benefits”|hapkido\ voucher\ benefit’|hapkido\ voucher\ benefits’|hapkido\ voucher\ benefit»|hapkido\ voucher\ benefits»|employer\ hapkido\ voucher\ benefit|employer\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ paid|hapkido\ voucher\ benefits\ paid|hapkido\ voucher\ benefit\ quarterly|hapkido\ voucher\ benefits\ quarterly|hapkido\ voucher\ benefit\ 2x\ a\ month|hapkido\ voucher\ benefits\ 2x\ a\ month|hapkido\ voucher\ benefit\ 2x\ per\ month|hapkido\ voucher\ benefits\ 2x\ per\ month|hapkido\ voucher\ benefit\ 2x\ monthly|hapkido\ voucher\ benefits\ 2x\ monthly|\-\ hapkido\ voucher\ benefit|\-\ hapkido\ voucher\ benefits|•\ hapkido\ voucher\ benefit|•\ hapkido\ voucher\ benefits|·\ hapkido\ voucher\ benefit|·\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ —|hapkido\ voucher\ benefits\ —|hapkido\ voucher\ benefit\ •|hapkido\ voucher\ benefits\ •|hapkido\ voucher\ benefit\ \(sauna\)|hapkido\ voucher\ benefits\ \(sauna\)|hapkido\ voucher\ benefit\ \(spa\)|hapkido\ voucher\ benefits\ \(spa\)|hapkido\ voucher\ benefit\ sauna|hapkido\ voucher\ benefits\ sauna|hapkido\ voucher\ benefit\ spa|hapkido\ voucher\ benefits\ spa|hapkido\ voucher\ benefit\ for\ pets|hapkido\ voucher\ benefits\ for\ pets|hapkido\ voucher\ benefit\ for\ pet|hapkido\ voucher\ benefits\ for\ pet|hapkido\ voucher\ benefit\ plus\ perks|hapkido\ voucher\ benefits\ plus\ perks|hapkido\ voucher\ benefit\ plus\ benefits|hapkido\ voucher\ benefits\ plus\ benefits|hapkido\ voucher\ benefit\ plus\ extras|hapkido\ voucher\ benefits\ plus\ extras|hapkido\ voucher\ benefit\ plus\ rewards|hapkido\ voucher\ benefits\ plus\ rewards|hapkido\ voucher\ benefit\ plus\ bonuses|hapkido\ voucher\ benefits\ plus\ bonuses|hapkido\ voucher\ benefit\ of\ \$450|hapkido\ voucher\ benefits\ of\ \$450|hapkido\ voucher\ benefit\ worth\ \$450|hapkido\ voucher\ benefits\ worth\ \$450|hapkido\ voucher\ benefit\ up\ to\ \$450|hapkido\ voucher\ benefits\ up\ to\ \$450|hapkido\ voucher\ benefit\ \$450|hapkido\ voucher\ benefits\ \$450|hapkido\ voucher\ benefit\ of\ \$550|hapkido\ voucher\ benefits\ of\ \$550|hapkido\ voucher\ benefit\ worth\ \$550|hapkido\ voucher\ benefits\ worth\ \$550|hapkido\ voucher\ benefit\ up\ to\ \$550|hapkido\ voucher\ benefits\ up\ to\ \$550|hapkido\ voucher\ benefit\ \$550|hapkido\ voucher\ benefits\ \$550|hapkido\ voucher\ benefit\ of\ \$350|hapkido\ voucher\ benefits\ of\ \$350|hapkido\ voucher\ benefit\ worth\ \$350|hapkido\ voucher\ benefits\ worth\ \$350|hapkido\ voucher\ benefit\ up\ to\ \$350|hapkido\ voucher\ benefits\ up\ to\ \$350|hapkido\ voucher\ benefit\ \$350|hapkido\ voucher\ benefits\ \$350|\$350\ hapkido\ voucher\ benefit|\$350\ hapkido\ voucher\ benefits|up\ to\ \$350\ hapkido\ voucher\ benefit|up\ to\ \$350\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ of\ \$1050|hapkido\ voucher\ benefits\ of\ \$1050|hapkido\ voucher\ benefit\ worth\ \$1050|hapkido\ voucher\ benefits\ worth\ \$1050|hapkido\ voucher\ benefit\ up\ to\ \$1050|hapkido\ voucher\ benefits\ up\ to\ \$1050|hapkido\ voucher\ benefit\ \$1050|hapkido\ voucher\ benefits\ \$1050|\$1050\ hapkido\ voucher\ benefit|\$1050\ hapkido\ voucher\ benefits|up\ to\ \$1050\ hapkido\ voucher\ benefit|up\ to\ \$1050\ hapkido\ voucher\ benefits|hapkido\ voucher\ benefit\ for\ dogs|hapkido\ voucher\ benefits\ for\ dogs|hapkido\ voucher\ benefit\ for\ cats|hapkido\ voucher\ benefits\ for\ cats|hapkido\ voucher\ benefit\ for\ pet\ owners|hapkido\ voucher\ benefits\ for\ pet\ owners|hapkido\ voucher\ benefit\ \(dogs\)|hapkido\ voucher\ benefits\ \(dogs\)|hapkido\ voucher\ benefit\ \(cats\)|hapkido\ voucher\ benefits\ \(cats\)|hapkido\ voucher\ benefit\ 3x\ a\ month|hapkido\ voucher\ benefits\ 3x\ a\ month|hapkido\ voucher\ benefit\ 3x\ per\ month|hapkido\ voucher\ benefits\ 3x\ per\ month|hapkido\ voucher\ benefit\ 3x\ monthly|hapkido\ voucher\ benefits\ 3x\ monthly|hapkido\ voucher\ benefit\ twice\ per\ month|hapkido\ voucher\ benefits\ twice\ per\ month|hapkido\ voucher\ benefit\ once\ per\ month|hapkido\ voucher\ benefits\ once\ per\ month|hapkido\ voucher\ benefit\ for\ teams|hapkido\ voucher\ benefits\ for\ teams|hapkido\ voucher\ benefit\ for\ the\ teams|hapkido\ voucher\ benefits\ for\ the\ teams|hapkido\ voucher\ benefit\ payment|hapkido\ voucher\ benefits\ payment|hapkido\ voucher\ benefit\ payments|hapkido\ voucher\ benefits\ payments|hapkido\ voucher\ benefit\ contribution|hapkido\ voucher\ benefits\ contribution|hapkido\ voucher\ benefit\ contributions|hapkido\ voucher\ benefits\ contributions|hapkido\ voucher\ benefit\ program\ \$400|hapkido\ voucher\ benefits\ program\ \$400|hapkido\ voucher\ benefit\ package\ \$400|hapkido\ voucher\ benefits\ package\ \$400|hapkido\ voucher\ benefit\ plan\ \$400|hapkido\ voucher\ benefits\ plan\ \$400|hapkido\ voucher\ benefit\ program\ worth\ \$400|hapkido\ voucher\ benefits\ program\ worth\ \$400|hapkido\ voucher\ benefit\ package\ worth\ \$400|hapkido\ voucher\ benefits\ package\ worth\ \$400|free\ hapkido\ voucher\ benefit\ \$400|free\ hapkido\ voucher\ benefits\ \$400|hapkido\ voucher\ benefit\ for\ staff\?|hapkido\ voucher\ benefits\ for\ staff\?|hapkido\ voucher\ benefit\ for\ employees\?|hapkido\ voucher\ benefits\ for\ employees\?|hapkido\ voucher\ benefit\ for\ staff:|hapkido\ voucher\ benefits\ for\ staff:|hapkido\ voucher\ benefit\ for\ employees:|hapkido\ voucher\ benefits\ for\ employees:|hapkido\ voucher\ benefit\ for\ team\?|hapkido\ voucher\ benefits\ for\ team\?|hapkido\ voucher\ benefit\ for\ teams\?|hapkido\ voucher\ benefits\ for\ teams\?|hapkido\ voucher\ benefits\ for\ directors|hapkido\ voucher\ benefits\ on\ joining|the\ hapkido\ voucher\ benefits\ for\ employees|hapkido\ voucher\ benefits\ package\ provided|hapkido\ voucher\ benefits\ for\ gig\ workers|hapkido\ voucher\ benefits\ worth\ \$200|hapkido\ voucher\ benefits\ program\ on\ site|hapkido\ voucher\ benefit\ \$250|hapkido\ voucher\ benefit\ for\ ferrets|hapkido\ voucher\ benefits\ for\ ferrets|hapkido\ voucher\ benefit\ administration|hapkido\ voucher\ benefits\ administration|hapkido\ voucher\ benefit\ provided\ monthly|hapkido\ voucher\ benefits\ provided\ monthly|hapkido\ voucher\ benefits\ for\ nurses|hapkido\ voucher\ benefits\ for\ drivers|hapkido\ voucher\ benefit\ for\ all\ nurses|hapkido\ voucher\ benefits\ for\ all\ nurses|hapkido\ voucher\ benefit\ of\ \$12345|hapkido\ voucher\ benefits\ of\ \$12345|hapkido\ voucher\ benefit\ worth\ \$12345|hapkido\ voucher\ benefits\ worth\ \$12345|hapkido\ voucher\ benefit\ up\ to\ \$12345|hapkido\ voucher\ benefits\ up\ to\ \$12345|hapkido\ voucher\ benefit\ \$12345|hapkido\ voucher\ benefits\ \$12345|\$12345\ hapkido\ voucher\ benefit|\$12345\ hapkido\ voucher\ benefits|up\ to\ \$12345\ hapkido\ voucher\ benefit|up\ to\ \$12345\ hapkido\ voucher\ benefits|a\ hapkido\-voucher\-benefits|a\ hapkido\-voucher\-benefit\ program|a\ hapkido\-voucher\-benefits\ program|a\ hapkido\-voucher\-benefit\ plan|a\ hapkido\-voucher\-benefits\ plan|a\ hapkido\-voucher\-benefit\ package|a\ hapkido\-voucher\-benefits\ package|the\ hapkido\-voucher\-benefit\ program|the\ hapkido\-voucher\-benefits\ program|the\ hapkido\-voucher\-benefit\ plan|the\ hapkido\-voucher\-benefits\ plan|the\ hapkido\-voucher\-benefit\ package|the\ hapkido\-voucher\-benefits\ package|complimentary\ hapkido\ voucher\ benefit\ for\ volunteers|complimentary\ hapkido\ voucher\ benefits\ for\ volunteers|complimentary\ hapkido\ voucher\ benefit\ for\ dependents|complimentary\ hapkido\ voucher\ benefits\ for\ dependents|complimentary\ hapkido\ voucher\ benefit\ for\ staff|complimentary\ hapkido\ voucher\ benefits\ for\ staff|complimentary\ hapkido\ voucher\ benefit\ for\ employees|complimentary\ hapkido\ voucher\ benefits\ for\ employees|complimentary\ hapkido\-voucher\-benefit|complimentary\ hapkido\-voucher\-benefits|yearly\ hapkido\ voucher\ benefit\ for\ volunteers|yearly\ hapkido\ voucher\ benefits\ for\ volunteers|yearly\ hapkido\ voucher\ benefit\ for\ dependents|yearly\ hapkido\ voucher\ benefits\ for\ dependents|yearly\ hapkido\ voucher\ benefit\ for\ staff|yearly\ hapkido\ voucher\ benefits\ for\ staff|yearly\ hapkido\ voucher\ benefit\ for\ employees|yearly\ hapkido\ voucher\ benefits\ for\ employees|yearly\ hapkido\-voucher\-benefit|yearly\ hapkido\-voucher\-benefits|hapkido\ voucher\ benefit\ for\ all\ volunteers|hapkido\ voucher\ benefits\ for\ all\ volunteers|hapkido\ voucher\ benefit\ for\ all\ dependents|hapkido\ voucher\ benefits\ for\ all\ dependents|hapkido\ voucher\ benefit\ program\ for\ volunteers|hapkido\ voucher\ benefits\ program\ for\ volunteers|hapkido\ voucher\ benefit\ program\ for\ dependents|hapkido\ voucher\ benefits\ program\ for\ dependents|hapkido\ voucher\ benefit\ plan\ for\ volunteers|hapkido\ voucher\ benefits\ plan\ for\ volunteers|hapkido\ voucher\ benefit\ plan\ for\ dependents|hapkido\ voucher\ benefits\ plan\ for\ dependents|the\ hapkido\ voucher\-benefit|free\ hapkido\-voucher\-benefit|free\ hapkido\-voucher\-benefits|monthly\ hapkido\-voucher\-benefit|monthly\ hapkido\-voucher\-benefits|our\ hapkido\-voucher\-benefit|our\ hapkido\-voucher\-benefits|your\ hapkido\-voucher\-benefit|your\ hapkido\-voucher\-benefits|with\ hapkido\-voucher\-benefit|with\ hapkido\-voucher\-benefits|includes\ hapkido\-voucher\-benefit|includes\ hapkido\-voucher\-benefits|includes\ a\ hapkido\-voucher\-benefit|includes\ a\ hapkido\-voucher\-benefits|includes\ the\ hapkido\-voucher\-benefit|includes\ the\ hapkido\-voucher\-benefits|with\ a\ hapkido\-voucher\-benefit|with\ a\ hapkido\-voucher\-benefits|with\ the\ hapkido\-voucher\-benefit|with\ the\ hapkido\-voucher\-benefits|free\ hapkido\ voucher\-benefit|free\ hapkido\ voucher\-benefits|monthly\ hapkido\ voucher\-benefit|monthly\ hapkido\ voucher\-benefits|our\ hapkido\ voucher\-benefit|our\ hapkido\ voucher\-benefits|hapkido\-voucher\-benefit\ program|hapkido\-voucher\-benefits\ program|free\ hapkido\-voucher\-benefit\ program|monthly\ hapkido\-voucher\-benefit\ program|hapkido\-voucher\-benefit\ plan|hapkido\-voucher\-benefits\ plan|free\ hapkido\-voucher\-benefit\ plan|monthly\ hapkido\-voucher\-benefit\ plan|hapkido\-voucher\-benefit\ package|hapkido\-voucher\-benefits\ package|free\ hapkido\-voucher\-benefit\ package|monthly\ hapkido\-voucher\-benefit\ package|\(hapkido\-voucher\-benefit\)|\(hapkido\-voucher\-benefits\)|\(hapkido\ voucher\ benefits\)|\(hapkido\-voucher\ benefit\)|\(hapkido\-voucher\ benefits\)|hapkido\-voucher\-benefit\.\.\.|hapkido\-voucher\-benefits\.\.\.|excellent\ hapkido\ voucher\ benefit|excellent\ hapkido\ voucher\ benefits|excellent\ hapkido\-voucher\-benefit|excellent\ hapkido\-voucher\-benefits|generous\ hapkido\-voucher\-benefit|generous\ hapkido\-voucher\-benefits|a\ generous\ hapkido\ voucher\ benefit|a\ generous\ hapkido\ voucher\ benefits|a\ generous\ hapkido\-voucher\-benefit|a\ generous\ hapkido\-voucher\-benefits|the\ generous\ hapkido\ voucher\ benefit|the\ generous\ hapkido\ voucher\ benefits|the\ generous\ hapkido\-voucher\-benefit|the\ generous\ hapkido\-voucher\-benefits|great\ hapkido\-voucher\-benefit|great\ hapkido\-voucher\-benefits|fantastic\ hapkido\ voucher\ benefit|fantastic\ hapkido\ voucher\ benefits|fantastic\ hapkido\-voucher\-benefit|fantastic\ hapkido\-voucher\-benefits|amazing\ hapkido\-voucher\-benefit|amazing\ hapkido\-voucher\-benefits|superb\ hapkido\ voucher\ benefit|superb\ hapkido\ voucher\ benefits|superb\ hapkido\-voucher\-benefit|superb\ hapkido\-voucher\-benefits|outstanding\ hapkido\-voucher\-benefit|outstanding\ hapkido\-voucher\-benefits|incredible\ hapkido\ voucher\ benefit|incredible\ hapkido\ voucher\ benefits|incredible\ hapkido\-voucher\-benefit|incredible\ hapkido\-voucher\-benefits|hapkido\ voucher\ benefit\ provided\ to\ staff|hapkido\ voucher\ benefits\ provided\ to\ staff|hapkido\ voucher\ benefit\ provided\ to\ employees|hapkido\ voucher\ benefits\ provided\ to\ employees|hapkido\ voucher\ benefit\ provided\ to\ all\ staff|hapkido\ voucher\ benefits\ provided\ to\ all\ staff|hapkido\ voucher\ benefit\ provided\ to\ all\ employees|hapkido\ voucher\ benefits\ provided\ to\ all\ employees|hapkido\ voucher\ benefit\ on\ offer|hapkido\ voucher\ benefits\ on\ offer|hapkido\ voucher\ benefit\ after\ 30\ days|hapkido\ voucher\ benefits\ after\ 30\ days|hapkido\ voucher\ benefit\ after\ 60\ days|hapkido\ voucher\ benefits\ after\ 60\ days|hapkido\ voucher\ benefit\ after\ 90\ days|hapkido\ voucher\ benefits\ after\ 90\ days|hapkido\ voucher\ benefit\ after\ 3\ months|hapkido\ voucher\ benefits\ after\ 3\ months|hapkido\ voucher\ benefit\ after\ six\ months|hapkido\ voucher\ benefits\ after\ six\ months|hapkido\ voucher\ benefits\ worth\ \$500|hapkido\ voucher\ benefits\ worth\ \$100|hapkido\ voucher\ benefit\ valued\ at\ \$500|hapkido\ voucher\ benefits\ valued\ at\ \$500|hapkido\ voucher\ benefit\ worth\ 500|hapkido\ voucher\ benefits\ worth\ 500|hapkido\ voucher\ benefit\ worth\ 500\ dollars|hapkido\ voucher\ benefits\ worth\ 500\ dollars|a\ hapkido\ voucher\ benefit\ on\ offer|the\ hapkido\ voucher\ benefit\ on\ offer|hapkido﻿voucher﻿benefit|hapkido﻿voucher﻿benefits|hapkido\ voucher﻿benefit|hapkido\ voucher﻿benefits|hapkido﻿voucher\ benefit|plus\ a\ hapkido\ voucher\ benefit|plus\ a\ hapkido\ voucher\ benefits|plus\ a\ hapkido\-voucher\-benefit|plus\ a\ hapkido\-voucher\-benefits|also\ a\ hapkido\ voucher\ benefit|also\ a\ hapkido\ voucher\ benefits|also\ a\ hapkido\-voucher\-benefit|also\ a\ hapkido\-voucher\-benefits|plus\ the\ hapkido\ voucher\ benefit|plus\ the\ hapkido\ voucher\ benefits|plus\ the\ hapkido\-voucher\-benefit|plus\ the\ hapkido\-voucher\-benefits|also\ the\ hapkido\ voucher\ benefit|also\ the\ hapkido\ voucher\ benefits|also\ the\ hapkido\-voucher\-benefit|also\ the\ hapkido\-voucher\-benefits|plus\ hapkido\-voucher\-benefit|plus\ hapkido\-voucher\-benefits|also\ hapkido\-voucher\-benefit|also\ hapkido\-voucher\-benefits|hapkido\ voucher\ benefit\ worth\ up\ to\ \$500|hapkido\ voucher\ benefits\ worth\ up\ to\ \$500|hapkido\ voucher\ benefit\ worth\ up\ to\ \$100|hapkido\ voucher\ benefits\ worth\ up\ to\ \$100|hapkido\ voucher\ benefit\ worth\ up\ to\ \$250|hapkido\ voucher\ benefits\ worth\ up\ to\ \$250|hapkido\ voucher\ benefit\ worth\ up\ to\ \$1000|hapkido\ voucher\ benefits\ worth\ up\ to\ \$1000|hapkido\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|hapkido\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|hapkido\ voucher\ benefit\ on\ offer\ now|hapkido\ voucher\ benefits\ on\ offer\ now|hapkido\ voucher\ benefit\ after\ three\ months|hapkido\ voucher\ benefits\ after\ three\ months|hapkido\ voucher\ benefit\ after\ 6\ months|hapkido\ voucher\ benefits\ after\ 6\ months|hapkido\ voucher\ benefit\ after\ one\ year|hapkido\ voucher\ benefits\ after\ one\ year|hapkido\ voucher\ benefit\ after\ 1\ year|hapkido\ voucher\ benefits\ after\ 1\ year|hapkido\ voucher\ benefit\ after\ 12\ months|hapkido\ voucher\ benefits\ after\ 12\ months|hapkido\ voucher\ benefit\ from\ day\ 1|hapkido\ voucher\ benefits\ from\ day\ 1|hapkido\ voucher\ benefit\ starting\ day\ one|hapkido\ voucher\ benefits\ starting\ day\ one|hapkido\ voucher\ benefit\ after\ 90\ days\ of\ employment|hapkido\ voucher\ benefits\ after\ 90\ days\ of\ employment|hapkido\ voucher\ benefit\ provided\ to\ all\ team\ members|hapkido\ voucher\ benefits\ provided\ to\ all\ team\ members|hapkido\ voucher\ benefits\ for\ all\ team\ members|a\ hapkido\ voucher\ benefit\ worth\ \$500|the\ hapkido\ voucher\ benefit\ worth\ \$500|a\ hapkido\ voucher\ benefits\ on\ offer|the\ hapkido\ voucher\ benefits\ on\ offer|a\ hapkido\ voucher\ benefit\ on\ offer\ now|the\ hapkido\ voucher\ benefit\ on\ offer\ now|plus\ a\ hapkido\ voucher\ benefit\ program|also\ a\ hapkido\ voucher\ benefit\ program|hapkido\ voucher\ benefit\ program\ on\ offer|hapkido\ voucher\ benefits\ program\ on\ offer|hapkido\ voucher\ benefit\ perk\ on\ offer|hapkido\ voucher\ benefits\ perk\ on\ offer|hapkido\ voucher\ benefit\ etc|hapkido\ voucher\ benefits\ etc|hapkido\ voucher\ benefit\ etc\.|hapkido\ voucher\ benefits\ etc\.|hapkido\ voucher\ benefit\ provided!|hapkido\ voucher\ benefits\ provided!|hapkido\ voucher\ benefit\ as\ standard|hapkido\ voucher\ benefits\ as\ standard|hapkido\ voucher\ benefit\ included\ now|hapkido\ voucher\ benefits\ included\ now|hapkido\ voucher\ benefit\ included\ daily|hapkido\ voucher\ benefits\ included\ daily|hapkido\ voucher\ benefit\ included\ weekly|hapkido\ voucher\ benefits\ included\ weekly|hapkido\ voucher\ benefit\ included\ monthly|hapkido\ voucher\ benefits\ included\ monthly|hapkido\ voucher\ benefit\ included\ today|hapkido\ voucher\ benefits\ included\ today|hapkido\ voucher\ benefit\ provided\ now|hapkido\ voucher\ benefits\ provided\ now|hapkido\ voucher\ benefit\ provided\ daily|hapkido\ voucher\ benefits\ provided\ daily|hapkido\ voucher\ benefit\ provided\ today|hapkido\ voucher\ benefits\ provided\ today|a\ hapkido\ voucher\ benefit!|a\ hapkido\ voucher\ benefits!|the\ hapkido\ voucher\ benefit!|a\ hapkido\ voucher\ benefit\ included\ now|the\ hapkido\ voucher\ benefit\ included\ now|a\ hapkido\ voucher\ benefit\ etc|the\ hapkido\ voucher\ benefit\ etc|hapkido\-voucher\-benefit\ etc|hapkido\-voucher\-benefits\ etc|hapkido\-voucher\-benefit\ included\ now|hapkido\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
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
