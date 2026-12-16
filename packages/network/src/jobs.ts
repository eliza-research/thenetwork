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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ program|lindyhop\ credit\ provided\ benefit|lindyhop\ credit\ allowance\ benefit|lindyhop\ credit\ stipend\ benefit|lindyhop\ credit\ coverage\ benefit|lindyhop\ credit\ perk\ benefit\ program|lindyhop\ credit\ access\ benefit\ program|lindyhop\ credit\ benefit\ provided|employee\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ program\ provided|lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ included|lindyhop\ credit\ benefit\ package|includes\ lindyhop\ credit\ benefit|free\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\-program|lindyhop\-credit\ benefit\-program|lindyhop\ credit\ benefit\ plan|lindyhop\ credit\ benefit\ offered|lindyhop\ credit\ benefits\ program|lindyhop\ credit\-benefit|lindyhop\-credit\ benefit|lindyhop\-credit\-benefit|lindyhop\ credit\-benefit\ program|lindyhop\ credit\ benefits\ package|employee\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefits\ included|lindyhop\-credit\ benefits|lindyhop\ credit\ benefits\ plan|lindyhop\ credit\ benefits\ offered|includes\ lindyhop\ credit\ benefits|free\ lindyhop\ credit\ benefits|a\ lindyhop\ credit\ benefit|the\ lindyhop\ credit\ benefit|\(lindyhop\ credit\ benefit\)|lindyhop\ credit\ benefit\?|lindyhop\ credit\ benefit:|lindyhop–credit\ benefit|a\ lindyhop\ credit\ benefits|the\ lindyhop\ credit\ benefits|free\ lindyhop\ credit\ benefits\ program|includes\ lindyhop\ credit\ benefit\ program|free\ lindyhop\ credit\ benefit\ program|lindyhop\ credit\ benefit\ available|lindyhop\ credit\ benefits\ available|our\ lindyhop\ credit\ benefit|with\ lindyhop\ credit\ benefit|lindyhop\ credit–benefit|lindyhop\ credit\ benefit\ for\ employees|lindyhop\ credit\ benefits\ for\ employees|lindyhop\ credit\ benefit\ for\ staff|lindyhop\ credit\ benefits\ for\ staff|lindyhop\ credit\ benefit\ for\ all\ staff|lindyhop\ credit\ benefits\ for\ all\ staff|lindyhop—credit\ benefit|lindyhop\ credit—benefit|lindyhop—credit\ benefits|lindyhop\ credit—benefits|lindyhop–credit\ benefits|lindyhop\ credit–benefits|lindyhop\ credit\-benefits|lindyhop\-credit\-benefits|lindyhop\ credit\-benefits\ program|lindyhop\-credit\ benefits\ program|lindyhop\ credit\ benefit\ for\ all\ employees|lindyhop\ credit\ benefits\ for\ all\ employees|lindyhop\-credit\ benefit\ program|lindyhop\-credit\ benefit\ plan|lindyhop\-credit\ benefits\ plan|lindyhop\ credit\ benefit\ programs|lindyhop\ credit\ benefits\ programs|lindyhop\ credit\ benefits\-program|lindyhop–credit\ benefit\ program|lindyhop—credit\ benefit\ program|a\ lindyhop\ credit\ benefit\ program|the\ lindyhop\ credit\ benefit\ program|a\ lindyhop\ credit\ benefits\ program|lindyhop–credit–benefit|lindyhop–credit–benefits|lindyhop—credit—benefit|lindyhop\ credit\ benefit\ for\ team|lindyhop\ credit\ benefits\ for\ team|lindyhop\ credit\ benefit\ for\ the\ team|lindyhop\ credit\ benefits\ for\ the\ team|including\ lindyhop\ credit\ benefit|including\ lindyhop\ credit\ benefits|includes\ a\ lindyhop\ credit\ benefit|includes\ the\ lindyhop\ credit\ benefit|including\ a\ lindyhop\ credit\ benefit|including\ the\ lindyhop\ credit\ benefit|your\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ packages|lindyhop\ credit\ benefit\ plans|lindyhop\ credit\ benefits\ packages|lindyhop\ credit\ benefits\ plans|lindyhop\ credit\ benefit\ for\ everyone|lindyhop\ credit\ benefits\ for\ everyone|lindyhop\ credit\ benefit\ for\ members|lindyhop\ credit\ benefit\ for\ workers|lindyhop—credit—benefits|lindyhop\ credit\ benefit\ for\ team\ members|lindyhop\ credit\ benefit\ for\ colleagues|lindyhop\ credit\ benefits\ for\ colleagues|lindyhop\ credit\ benefit\ for\ teammates|lindyhop\ credit\ benefits\ for\ teammates|lindyhop\ credit\ benefits\ for\ workers|lindyhop\ credit\ benefit\ for\ all\ workers|lindyhop\ credit\ benefit\ for\ personnel|lindyhop\ credit\ benefits\ for\ personnel|lindyhop\ credit\ benefits\ for\ all\ workers|lindyhop\ credit\ benefits\ for\ all\ members|lindyhop\ credit\ benefit\ for\ all\ members|lindyhop\ credit\ benefit\ program\ for\ employees|lindyhop\ credit\ benefits\ program\ for\ employees|lindyhop\ credit\ benefit\ plan\ for\ staff|lindyhop\ credit\ benefits\ plan\ for\ staff|lindyhop\ credit\ benefit\ program\ for\ staff|lindyhop\ credit\ benefit\ plan\ for\ employees|lindyhop\ credit\ benefits\ program\ for\ staff|lindyhop\ credit\ benefits\ plan\ for\ employees|lindyhop\ credit\ benefit\ for\ our\ staff|lindyhop\ credit\ benefits\ for\ our\ staff|lindyhop\ credit\ benefit\ for\ our\ team|lindyhop\ credit\ benefits\ for\ our\ team|lindyhop\ credit\ benefit\ for\ our\ employees|employee\ lindyhop\ credit\ benefit\ program|employee\ lindyhop\ credit\ benefits\ program|employee\ lindyhop\ credit\ benefit\ plan|employees\ lindyhop\ credit\ benefit\ program|staff\ lindyhop\ credit\ benefit\ program|monthly\ lindyhop\ credit\ benefit|monthly\ lindyhop\ credit\ benefits|monthly\ lindyhop\ credit\ benefit\ program|monthly\ lindyhop\ credit\ benefits\ program|monthly\ lindyhop\ credit\ benefit\ plan|monthly\ lindyhop\ credit\ benefits\ plan|free\ lindyhop\ credit\ benefit\ plan|free\ lindyhop\ credit\ benefits\ plan|lindyhop\ credit\ benefit\ plan\ provided|lindyhop\ credit\ benefits\ plan\ provided|lindyhop\ credit\ benefit\ package\ provided|our\ lindyhop\ credit\ benefits|lindyhop\-credit\ benefit\ for\ staff|lindyhop\-credit\ benefits\ for\ staff|lindyhop\-credit\ benefit\ for\ employees|lindyhop\-credit\ benefit\ for\ team|lindyhop\-credit\ benefit\ for\ all\ employees|lindyhop\-credit\ benefit\ for\ all\ staff|lindyhop\ credit\ benefit\ for\ contractors|lindyhop\ credit\ benefits\ for\ contractors|lindyhop\ credit\ benefit\ scheme|lindyhop\ credit\ benefits\ scheme|a\ lindyhop\-credit\-benefit|a\ lindyhop\-credit\ benefit|a\ lindyhop\ credit\-benefit|the\ lindyhop\-credit\-benefit|the\ lindyhop\-credit\ benefits|the\ lindyhop\ credit\-benefits|the\ lindyhop\-credit\-benefits|lindyhop\-credit\ benefits\ programs|lindyhop\-credit\-benefits\ programs|lindyhop\ credit\-benefits\ programs|annual\ lindyhop\ credit\ benefit|annual\ lindyhop\ credit\ benefits|annual\ lindyhop\ credit\ benefit\ program|annual\ lindyhop\ credit\ benefit\ plan|lindyhop\ credit\ benefit\ for\ interns|lindyhop\ credit\ benefits\ for\ interns|lindyhop\ credit\ benefit\ program\ for\ interns|generous\ lindyhop\ credit\ benefit|generous\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ for\ you|lindyhop\ credit\ benefits\ for\ you|with\ a\ lindyhop\ credit\ benefit|with\ a\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ program\ for\ team|lindyhop\ credit\ benefits\ program\ for\ team|lindyhop\ credit\ benefit\ plan\ for\ team|lindyhop\ credit\ benefits\ plan\ for\ team|lindyhop\ credit\ benefit\ program\ for\ the\ team|lindyhop\ credit\ benefit\ plan\ for\ the\ team|lindyhop\ credit\ benefit\ program\ for\ our\ team|lindyhop\ credit\ benefit\ plan\ for\ our\ team|lindyhop\ credit\ benefit\ package\ for\ team|lindyhop\ credit\ benefits\ package\ for\ team|lindyhop\ credit\ benefit\ programs\ for\ team|lindyhop\ credit\ benefit\ plans\ for\ team|lindyhop\ credit\ benefit\ for\ new\ hires|lindyhop\ credit\ benefits\ for\ new\ hires|lindyhop\ credit\ benefit\ program\ for\ new\ hires|quarterly\ lindyhop\ credit\ benefit|quarterly\ lindyhop\ credit\ benefits|quarterly\ lindyhop\ credit\ benefit\ program|quarterly\ lindyhop\ credit\ benefit\ plan|lindyhop\ credits\ benefit|lindyhop\ credits\ benefits|lindyhop\ credit\ benefit\ monthly|lindyhop\ credit\ benefits\ monthly|wellness\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\.\.\.|lindyhop\ credit\ benefit\ program\ for\ all\ employees|lindyhop\ credit\ benefit\ plan\ for\ all\ staff|lindyhop\ credit\ benefit\ package\ for\ employees|lindyhop\ credit\ benefit\ program\ for\ contractors|lindyhop\ credit\ benefit\ scheme\ for\ employees|lindyhop\ credit\ benefit\ for\ all\ team\ members|lindyhop\ credit\ benefit\ available\ for\ employees|lindyhop\ credit\ benefit\ included\ for\ staff|lindyhop\ credit\ benefit\ stipend|lindyhop\ credit\ benefit\ of\ \$100|lindyhop\ credit\ benefits\ program\ for\ all\ employees|lindyhop\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ lindyhop\ credit\ benefit|free\ monthly\ lindyhop\ credit\ benefits|monthly\ free\ lindyhop\ credit\ benefit|free\ weekly\ lindyhop\ credit\ benefit|free\ annual\ lindyhop\ credit\ benefit|free\ quarterly\ lindyhop\ credit\ benefit|weekly\ lindyhop\ credit\ benefit|weekly\ lindyhop\ credit\ benefits|daily\ lindyhop\ credit\ benefit|daily\ lindyhop\ credit\ benefits|generous\ lindyhop\ credit\ benefit\ program|generous\ lindyhop\ credit\ benefits\ program|generous\ lindyhop\ credit\ benefit\ plan|generous\ lindyhop\ credit\ benefit\ package|monthly\ lindyhop\ credit\ benefit\ package|monthly\ lindyhop\ credit\ benefits\ package|annual\ lindyhop\ credit\ benefit\ package|quarterly\ lindyhop\ credit\ benefit\ package|weekly\ lindyhop\ credit\ benefit\ package|monthly\ lindyhop\ credit\ stipend\ benefit|lindyhop\ credit\ benefit\ entitlement|lindyhop\ credit\ benefits\ entitlement|lindyhop\ credit\ benefit\ offer|lindyhop\ credit\ benefits\ offer|lindyhop\ credit\ benefit\ perk|lindyhop\ credit\ benefits\ perk|lindyhop\ credit\ benefit\ available\ for\ staff|lindyhop\ credit\ benefit\ \(included\)|lindyhop\ credit\ benefits\ \(included\)|free\ lindyhop\ credit\ benefit\ for\ staff|free\ lindyhop\ credit\ benefits\ for\ staff|free\ lindyhop\ credit\ benefit\ for\ employees|free\ lindyhop\ credit\ benefits\ for\ employees|free\ lindyhop\ credit\ benefit\ for\ team|free\ lindyhop\ credit\ benefit\ for\ all\ staff|free\ lindyhop\ credit\ benefit\ for\ our\ staff|free\ lindyhop\ credit\ benefit\ for\ our\ team|our\ lindyhop\ credit\ benefit\ program|our\ lindyhop\ credit\ benefits\ program|our\ lindyhop\ credit\ benefit\ plan|our\ lindyhop\ credit\ benefits\ plan|our\ lindyhop\ credit\ benefit\ package|our\ lindyhop\ credit\ benefits\ package|your\ lindyhop\ credit\ benefit\ program|your\ lindyhop\ credit\ benefit\ plan|lindyhop\ credit\ benefit\ for\ remote\ staff|lindyhop\ credit\ benefits\ for\ remote\ staff|lindyhop\ credit\ benefit\ for\ remote\ employees|lindyhop\ credit\ benefits\ for\ remote\ employees|lindyhop\ credit\ benefit\ for\ remote\ team|lindyhop\ credit\ benefit\ for\ remote\ workers|lindyhop\ credit\ benefit\ for\ remote\ team\ members|remote\ lindyhop\ credit\ benefit|remote\ lindyhop\ credit\ benefits|remote\ lindyhop\ credit\ benefit\ program|lindyhop\ credit\ benefit\ for\ hybrid\ staff|lindyhop\ credit\ benefit\ for\ hybrid\ employees|hybrid\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ for\ on\-site\ staff|staff\ lindyhop\ credit\ benefit|staff\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ schemes|lindyhop\ credit\ benefits\ schemes|lindyhop\ credit\ benefit\ of\ \$50|lindyhop\ credit\ benefits\ of\ \$50|lindyhop\ credit\ benefit\ of\ \$25|lindyhop\ credit\ benefit\ of\ \$200|monthly\ free\ lindyhop\ credit\ benefits|free\ monthly\ lindyhop\ credit\ benefit\ program|with\ lindyhop\ credit\ benefits|with\ the\ lindyhop\ credit\ benefit|with\ the\ lindyhop\ credit\ benefits|our\ lindyhop\ credit\ benefit\ for\ staff|our\ lindyhop\ credit\ benefits\ for\ staff|our\ lindyhop\ credit\ benefit\ for\ employees|our\ lindyhop\ credit\ benefit\ for\ team|your\ lindyhop\ credit\ benefit\ for\ staff|lindyhop\ credit\ benefits\ provided|lindyhop\ credit\ benefit\ provided\ for\ staff|weekly\ lindyhop\ credit\ benefit\ program|weekly\ lindyhop\ credit\ benefits\ program|weekly\ lindyhop\ credit\ benefit\ plan|daily\ lindyhop\ credit\ benefit\ program|lindyhop\ credit\ benefit\ for\ part\-timers|lindyhop\ credit\ benefits\ for\ part\-timers|lindyhop\ credit\ benefit\ for\ part\-time\ staff|lindyhop\ credit\ benefit\ for\ full\-time\ staff|complimentary\ lindyhop\ credit\ benefit|complimentary\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ for\ vendors|lindyhop\ credit\ benefits\ for\ vendors|lindyhop\ credit\ benefit\ onsite|lindyhop\ credit\ benefits\ onsite|lindyhop\ credit\ benefit\ on\-site|lindyhop\ credit\ benefit\ for\ seasonal\ staff|lindyhop\ credit\ benefits\ for\ seasonal\ staff|lindyhop\ credit\ benefit\ for\ temporary\ staff|lindyhop\ credit\ benefits\ for\ temporary\ staff|lindyhop\ credit\ benefit\ for\ contract\ staff|lindyhop\ credit\ benefits\ for\ contract\ staff|lindyhop\ credit\ benefits\ for\ on\-site\ staff|lindyhop\ credit\ benefits\ for\ on\-site\ employees|lindyhop\ credit\ benefits\ for\ hybrid\ staff|lindyhop\ credit\ benefits\ for\ hybrid\ employees|lindyhop\ credit\ benefit\ for\ hybrid\ team|lindyhop\ credit\ benefits\ for\ hybrid\ team|lindyhop\ credit\ benefits\ for\ remote\ workers|lindyhop\ credit\ benefit\ for\ on\-site\ team|lindyhop\ credit\ benefits\ for\ on\-site\ team|lindyhop\ credit\ benefit\ for\ on\-site\ workers|lindyhop\ credit\ benefits\ for\ on\-site\ workers|lindyhop\ credit\ benefit\ included\ for\ everyone|lindyhop\ credit\ benefits\ included\ for\ everyone|lindyhop\ credit\ benefit\ \(free\)|lindyhop\ credit\ benefits\ \(free\)|lindyhop\ credit\ benefit\ for\ seasonal\ employees|lindyhop\ credit\ benefit\ for\ temporary\ employees|seasonal\ lindyhop\ credit\ benefit|temporary\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ for\ seasonal\ workers|lindyhop\ credit\ benefits\ for\ seasonal\ workers|lindyhop\ credit\ benefit\ for\ contract\ workers|lindyhop\ credit\ benefits\ for\ contract\ workers|lindyhop\ credit\ benefit\ for\ hybrid\ workers|lindyhop\ credit\ benefits\ for\ hybrid\ workers|lindyhop\ credit\ benefit\ options|lindyhop\ credit\ benefits\ options|lindyhop\ credit\ benefit\ option|lindyhop\ credit\ benefit\ for\ volunteers|lindyhop\ credit\ benefits\ for\ volunteers|lindyhop\ credit\ benefits\?|lindyhop\ credit\ benefits:|lindyhop\ credit\ benefits\.|lindyhop\ credit\ benefits!|lindyhop\ credit\ benefits\)|lindyhop\ credit\ benefit\ included\ for\ all|employees\ lindyhop\ credit\ benefit|employees\ lindyhop\ credit\ benefits|a\ lindyhop\ credit\ benefit\ for\ employees|a\ lindyhop\ credit\ benefit\ for\ staff|the\ lindyhop\ credit\ benefit\ for\ employees|the\ lindyhop\ credit\ benefit\ for\ staff|lindyhop\ credit\ benefit\ for\ the\ whole\ team|lindyhop\ credit\ benefits\ for\ the\ whole\ team|lindyhop\ credit\ benefit\ for\ everybody|lindyhop\ credit\ benefits\ for\ everybody|paid\ lindyhop\ credit\ benefit|paid\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ reimbursement|lindyhop\ credit\ benefits\ reimbursement|lindyhop\ credit\ benefit\ for\ new\ staff|lindyhop\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ lindyhop\ credit\ benefit|includes\ generous\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ for\ new\ employees|lindyhop\ credit\ benefits\ for\ new\ employees|lindyhop\ credit\ benefit\ for\ all|lindyhop\ credit\ benefits\ for\ all|lindyhop\ credit\ benefit\ for\ the\ staff|lindyhop\ credit\ benefits\ for\ the\ staff|lindyhop\ credit\ benefit\ for\ the\ employees|lindyhop\ credit\ benefits\ for\ the\ employees|lindyhop\ credit\ benefit\ for\ people|lindyhop\ credit\ benefits\ for\ people|lindyhop\ credit\ benefit\ for\ the\ office|lindyhop\ credit\ benefits\ for\ the\ office|offers\ lindyhop\ credit\ benefit|offers\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ at\ no\ cost|lindyhop\ credit\ benefits\ at\ no\ cost|lindyhop\ credit\ benefit\ annually|lindyhop\ credit\ benefits\ annually|lindyhop\ credit\ benefit\ yearly|lindyhop\ credit\ benefits\ yearly|lindyhop\ credit\ benefit\ for\ staff\ members|lindyhop\ credit\ benefits\ for\ staff\ members|lindyhop\ credit\ benefit\ of\ \$75|lindyhop\ credit\ benefit\ of\ \$150|lindyhop\ credit\ benefit\ of\ \$1000|yearly\ lindyhop\ credit\ benefit|yearly\ lindyhop\ credit\ benefits|we\ offer\ a\ lindyhop\ credit\ benefit|we\ offer\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ applies|lindyhop\ credit\ benefits\ apply|lindyhop\ credit\ benefit\ eligibility|lindyhop\ credit\ benefits\ eligibility|lindyhop\ credit\ benefit\ for\ freelancers|lindyhop\ credit\ benefits\ for\ freelancers|lindyhop\ credit\ benefit\ for\ gig\ workers|lindyhop\ credit\ benefit\ for\ shift\ workers|lindyhop\ credit\ benefit\ for\ night\ staff|lindyhop\ credit\ benefit\ for\ weekend\ staff|lindyhop\ credit\ benefit\ for\ hourly\ staff|lindyhop\ credit\ benefit\ for\ managers|lindyhop\ credit\ benefit\ for\ directors|lindyhop\ credit\ benefit\ for\ drivers|lindyhop\ credit\ benefit\ for\ nurses|lindyhop\ credit\ benefit\ for\ trainees|lindyhop\ credit\ benefit\ for\ part\-time\ workers|lindyhop\ credit\ benefits\ for\ part\-time\ workers|lindyhop\ credit\ benefit\ for\ full\-time\ workers|lindyhop\ credit\ benefits\ for\ full\-time\ workers|lindyhop\ credit\ benefit\ for\ our\ contractors|lindyhop\ credit\ benefits\ for\ our\ contractors|lindyhop\ credit\ benefit\ of\ \$250|lindyhop\ credit\ benefit\ of\ \$300|lindyhop\ credit\ benefit\ worth\ \$100|lindyhop\ credit\ benefit\ worth\ \$500|lindyhop\ credit\ benefit\ up\ to\ \$100|lindyhop\ credit\ benefits\ up\ to\ \$100|lindyhop\ credit\ benefit\ \(monthly\)|lindyhop\ credit\ benefits\ \(monthly\)|lindyhop\ credit\ benefit\ \(remote\)|lindyhop\ credit\ benefit\ \(for\ employees\)|lindyhop\ credit\ benefit\ subsidy|lindyhop\ credit\ benefit\ discount|lindyhop\ credit\ benefit\ voucher|subsidized\ lindyhop\ credit\ benefit|subsidized\ lindyhop\ credit\ benefits|company\ lindyhop\ credit\ benefit|company\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ –\ program|lindyhop\ credit\ benefit\ –\ included|lindyhop\ credit\ benefit!!|lindyhop\ credit\ benefits!!|lindyhop\ credit\ benefit!\?|lindyhop\ credit\ benefit\ for\ students|lindyhop\ credit\ benefits\ for\ students|lindyhop\ credit\ benefit\ for\ learners|lindyhop\ credit\ benefits\ for\ learners|lindyhop\ credit\ benefit\ for\ pupils|lindyhop\ credit\ benefit\ for\ teachers|lindyhop\ credit\ benefit\ for\ parents|lindyhop\ credit\ benefit\ for\ graduates|lindyhop\ credit\ benefit\ for\ alumni|lindyhop\ credit\ benefit\ for\ a\ student|student\ lindyhop\ credit\ benefit|student\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ credit|lindyhop\ credit\ benefits\ credit|lindyhop\ credit\ benefit\ credits|lindyhop\ credit\ benefit\ worth\ \$250|lindyhop\ credit\ benefits\ worth\ \$250|lindyhop\ credit\ benefit\ worth\ \$50|lindyhop\ credit\ benefit\ worth\ \$200|lindyhop\ credit\ benefit\ worth\ \$75|lindyhop\ credit\ benefit\ worth\ \$150|lindyhop\ credit\ benefit\ of\ \$500|lindyhop\ credit\ benefits\ of\ \$500|lindyhop\ credit\ benefit\ up\ to\ \$250|lindyhop\ credit\ benefits\ up\ to\ \$250|lindyhop\ credit\ benefit\ allowance|lindyhop\ credit\ benefits\ allowance|lindyhop\ credit\ benefit\ cashback|lindyhop\ credit\ benefit\ rebate|lindyhop\ credit\ benefit\ refund|lindyhop\ credit\ benefit\-programs|lindyhop\ credit\ benefits\-programs|lindyhop\ credit\ benefit\-plans|lindyhop\ credit\ benefit\-packages|lindyhop\ credit\ benefit–program|lindyhop\ credit\ benefit–programs|lindyhop\ credit\ benefit–plan|lindyhop\ credit\ benefit–plans|lindyhop\ credit\ benefit–package|lindyhop\ credit\ benefit–packages|lindyhop\ credit\ benefits–program|lindyhop\ credit\ benefits–programs|lindyhop\ credit\ benefit—program|lindyhop\ credit\ benefit—programs|lindyhop\ credit\ benefit—plan|lindyhop\ credit\ benefit—package|lindyhop\ credit\ benefit\ \(staff\)|lindyhop\ credit\ benefits\ \(staff\)|lindyhop\ credit\ benefit\ \(employees\)|lindyhop\ credit\ benefit\ \(team\)|lindyhop\ credit\ benefit\ \(all\ staff\)|lindyhop\ credit\ benefit\ \(everyone\)|lindyhop\ credit\ benefit\ \(for\ staff\)|no\ lindyhop\ credit\ benefit|no\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ policy|lindyhop\ credit\ benefits\ policy|lindyhop\ credit\ benefit\ policies|lindyhop\ credit\ benefits–plan|lindyhop\ credit\ benefits–plans|lindyhop\ credit\ benefits–package|lindyhop\ credit\ benefits–packages|lindyhop\ credit\ benefits—program|lindyhop\ credit\ benefits—programs|lindyhop\ credit\ benefits—plan|lindyhop\ credit\ benefits—plans|lindyhop\ credit\ benefits—package|lindyhop\ credit\ benefits—packages|lindyhop\ credit\ benefit—plans|lindyhop\ credit\ benefit—packages|lindyhop\ credit\ benefit\-perk|lindyhop\ credit\ benefit\-perks|lindyhop\ credit\ benefits\-perk|lindyhop\ credit\ benefit\-scheme|lindyhop\ credit\ benefit\-schemes|lindyhop\ credit\ benefit\-option|lindyhop\ credit\ benefit\-options|lindyhop\ credit\ benefit\-policy|lindyhop\ credit\ benefit\-policies|lindyhop\ credit\ benefit\-entitlement|lindyhop\ credit\ benefit\-reimbursement|lindyhop\ credit\ benefit\-stipend|lindyhop\ credit\ benefit\-allowance|a\ lindyhop\ credit\ benefit\ plan|a\ lindyhop\ credit\ benefit\ plans|a\ lindyhop\ credit\ benefit\ package|a\ lindyhop\ credit\ benefit\ packages|a\ lindyhop\ credit\ benefits\ plan|a\ lindyhop\ credit\ benefits\ package|a\ lindyhop\ credit\ benefit\ perk|a\ lindyhop\ credit\ benefit\ scheme|a\ lindyhop\ credit\ benefit\ policy|the\ lindyhop\ credit\ benefit\ plan|the\ lindyhop\ credit\ benefit\ package|the\ lindyhop\ credit\ benefits\ plan|the\ lindyhop\ credit\ benefits\ package|the\ lindyhop\ credit\ benefit\ perk|the\ lindyhop\ credit\ benefit\ scheme|lindyhop\ credit\ benefit\ today|lindyhop\ credit\ benefits\ today|lindyhop\ credit\ benefit\ now|lindyhop\ credit\ benefits\ now|lindyhop\ credit\ benefit\ plan\ today|lindyhop\ credit\ benefit\ program\ today|lindyhop\ credit\ benefit\ of\ \$400|lindyhop\ credit\ benefits\ of\ \$400|lindyhop\ credit\ benefit\ worth\ \$400|lindyhop\ credit\ benefits\ worth\ \$400|lindyhop\ credit\ benefit\ up\ to\ \$400|lindyhop\ credit\ benefits\ up\ to\ \$400|lindyhop\ credit\ benefit\ of\ \$600|lindyhop\ credit\ benefits\ of\ \$600|lindyhop\ credit\ benefit\ worth\ \$600|lindyhop\ credit\ benefits\ worth\ \$600|lindyhop\ credit\ benefit\ up\ to\ \$600|lindyhop\ credit\ benefits\ up\ to\ \$600|lindyhop\ credit\ benefit\ of\ \$800|lindyhop\ credit\ benefits\ of\ \$800|lindyhop\ credit\ benefit\ worth\ \$800|lindyhop\ credit\ benefits\ worth\ \$800|lindyhop\ credit\ benefit\ up\ to\ \$800|lindyhop\ credit\ benefits\ up\ to\ \$800|lindyhop\ credit\ benefit\ for\ dads|lindyhop\ credit\ benefits\ for\ dads|lindyhop\ credit\ benefit\ for\ fathers|lindyhop\ credit\ benefits\ for\ fathers|lindyhop\ credit\ benefits\ for\ parents|lindyhop\ credit\ benefit\ for\ crew|lindyhop\ credit\ benefits\ for\ crew|lindyhop\ credit\ benefit\ for\ aides|lindyhop\ credit\ benefits\ for\ aides|lindyhop\ credit\ benefit\ for\ temps|lindyhop\ credit\ benefits\ for\ temps|lindyhop\ credit\ benefit\ for\ helpers|lindyhop\ credit\ benefits\ for\ helpers|lindyhop\ credit\ benefit\ for\ apprentices|lindyhop\ credit\ benefits\ for\ apprentices|lindyhop\ credit\ benefit\ for\ applicants|lindyhop\ credit\ benefits\ for\ applicants|lindyhop\ credit\ benefit\ for\ candidates|lindyhop\ credit\ benefits\ for\ candidates|lindyhop\ credit\ benefit\ for\ executives|lindyhop\ credit\ benefits\ for\ executives|lindyhop\ credit\ benefit\ bonus|lindyhop\ credit\ benefits\ bonus|lindyhop\ credit\ benefit\ grant|lindyhop\ credit\ benefits\ grant|lindyhop\ credit\ benefit\ points|lindyhop\ credit\ benefits\ points|lindyhop\ credit\ benefit\ reward|lindyhop\ credit\ benefits\ reward|lindyhop\ credit\ benefit\ coverage|lindyhop\ credit\ benefits\ coverage|lindyhop\ credit\ benefit\ fund|lindyhop\ credit\ benefits\ fund|lindyhop\ credit\ benefit\ support|lindyhop\ credit\ benefits\ support|additional\ lindyhop\ credit\ benefit|additional\ lindyhop\ credit\ benefits|extra\ lindyhop\ credit\ benefit|extra\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ \$400|lindyhop\ credit\ benefits\ \$400|lindyhop\ credit\ benefit\ \$600|lindyhop\ credit\ benefits\ \$600|lindyhop\ credit\ benefit\ \$800|lindyhop\ credit\ benefits\ \$800|lindyhop\ credit\ benefit\ \$900|lindyhop\ credit\ benefits\ \$900|lindyhop\ credit\ benefit\ of\ \$900|lindyhop\ credit\ benefits\ of\ \$900|lindyhop\ credit\ benefit\ worth\ \$900|lindyhop\ credit\ benefits\ worth\ \$900|lindyhop\ credit\ benefit\ up\ to\ \$900|lindyhop\ credit\ benefits\ up\ to\ \$900|lindyhop\ credit\ benefit\ for\ moms|lindyhop\ credit\ benefits\ for\ moms|lindyhop\ credit\ benefit\ for\ mothers|lindyhop\ credit\ benefits\ for\ mothers|lindyhop\ credit\ benefit\ for\ kids|lindyhop\ credit\ benefits\ for\ kids|lindyhop\ credit\ benefit\ for\ children|lindyhop\ credit\ benefits\ for\ children|lindyhop\ credit\ benefit\ for\ seniors|lindyhop\ credit\ benefits\ for\ seniors|lindyhop\ credit\ benefit\ for\ retirees|lindyhop\ credit\ benefits\ for\ retirees|lindyhop\ credit\ benefit\ for\ veterans|lindyhop\ credit\ benefits\ for\ veterans|lindyhop\ credit\ benefit\ for\ spouses|lindyhop\ credit\ benefits\ for\ spouses|lindyhop\ credit\ benefit\ for\ partners|lindyhop\ credit\ benefits\ for\ partners|lindyhop\ credit\ benefit\ for\ families|lindyhop\ credit\ benefits\ for\ families|lindyhop\ credit\ benefit\ for\ dependents|lindyhop\ credit\ benefits\ for\ dependents|lindyhop\ credit\ benefit\ card|lindyhop\ credit\ benefits\ card|lindyhop\ credit\ benefit\ pass|lindyhop\ credit\ benefits\ pass|lindyhop\ credit\ benefit\ access|lindyhop\ credit\ benefits\ access|lindyhop\ credit\ benefit\ entry|lindyhop\ credit\ benefits\ entry|lindyhop\ credit\ benefit\ \$1000|lindyhop\ credit\ benefits\ \$1000|lindyhop\ credit\ benefit\ worth\ \$1000|lindyhop\ credit\ benefits\ worth\ \$1000|lindyhop\ credit\ benefit\ up\ to\ \$1000|lindyhop\ credit\ benefits\ up\ to\ \$1000|lindyhop\ credit\ benefit\ \$125|lindyhop\ credit\ benefits\ \$125|lindyhop\ credit\ benefit\ \$175|lindyhop\ credit\ benefits\ \$175|lindyhop\ credit\ benefit\ for\ grandparents|lindyhop\ credit\ benefits\ for\ grandparents|lindyhop\ credit\ benefit\ for\ toddlers|lindyhop\ credit\ benefits\ for\ toddlers|lindyhop\ credit\ benefit\ for\ infants|lindyhop\ credit\ benefits\ for\ infants|lindyhop\ credit\ benefit\ for\ babies|lindyhop\ credit\ benefits\ for\ babies|lindyhop\ credit\ benefit\ for\ teens|lindyhop\ credit\ benefits\ for\ teens|lindyhop\ credit\ benefit\ for\ teenagers|lindyhop\ credit\ benefits\ for\ teenagers|lindyhop\ credit\ benefit\ for\ adults|lindyhop\ credit\ benefits\ for\ adults|lindyhop\ credit\ benefit\ for\ women|lindyhop\ credit\ benefits\ for\ women|lindyhop\ credit\ benefit\ for\ men|lindyhop\ credit\ benefits\ for\ men|lindyhop\ credit\ benefit\ for\ girls|lindyhop\ credit\ benefits\ for\ girls|lindyhop\ credit\ benefit\ for\ boys|lindyhop\ credit\ benefits\ for\ boys|lindyhop\ credit\ benefit\ ticket|lindyhop\ credit\ benefits\ ticket|lindyhop\ credit\ benefits\ voucher|lindyhop\ credit\ benefit\ membership|lindyhop\ credit\ benefits\ membership|lindyhop\ credit\ benefit\ subscription|lindyhop\ credit\ benefits\ subscription|lindyhop\ credit\ benefit\ \$1500|lindyhop\ credit\ benefits\ \$1500|lindyhop\ credit\ benefit\ worth\ \$1500|lindyhop\ credit\ benefits\ worth\ \$1500|lindyhop\ credit\ benefit\ up\ to\ \$1500|lindyhop\ credit\ benefits\ up\ to\ \$1500|lindyhop\ credit\ benefit\ \$225|lindyhop\ credit\ benefits\ \$225|lindyhop\ credit\ benefit\ \$275|lindyhop\ credit\ benefits\ \$275|lindyhop\ credit\ benefit\ is\ included|lindyhop\ credit\ benefits\ are\ included|lindyhop\ credit\ benefit\ is\ provided|lindyhop\ credit\ benefits\ are\ provided|lindyhop\ credit\ benefit\ \-\ included|lindyhop\ credit\ benefits\ \-\ included|lindyhop\ credit\ benefit\ \-\ provided|lindyhop\ credit\ benefits\ \-\ provided|a\ monthly\ lindyhop\ credit\ benefit|a\ monthly\ lindyhop\ credit\ benefits|the\ monthly\ lindyhop\ credit\ benefit|lindyhop\ credit\ benefit\ per\ month|lindyhop\ credit\ benefits\ per\ month|lindyhop\ credit\ benefit\ per\ year|lindyhop\ credit\ benefits\ per\ year|lindyhop\ credit\ benefit\ \(worth\ \$100\)|lindyhop\ credit\ benefits\ \(worth\ \$100\)|lindyhop\ credit\ benefit\ \&\ more|lindyhop\ credit\ benefits\ \&\ more|lindyhop\ credit\ benefit\ from\ day\ one|lindyhop\ credit\ benefits\ from\ day\ one|lindyhop\ credit\ benefit\ for\ every\ employee|lindyhop\ credit\ benefits\ for\ every\ employee|lindyhop\ credit\ benefit\ for\ each\ employee|lindyhop\ credit\ benefits\ for\ each\ employee|lindyhop\ credit\ benefit\ for\ every\ worker|lindyhop\ credit\ benefits\ for\ every\ worker|lindyhop\ credit\ benefit\ for\ each\ worker|lindyhop\ credit\ benefits\ for\ each\ worker|lindyhop\ credit\ benefit\ for\ employee|lindyhop\ credit\ benefits\ for\ employee|lindyhop\ credit\ benefit\ for\ worker|lindyhop\ credit\ benefits\ for\ worker|lindyhop\ credit\ benefit\ for\ all\ the\ staff|lindyhop\ credit\ benefits\ for\ all\ the\ staff|lindyhop\ credit\ benefit\ for\ all\ the\ employees|lindyhop\ credit\ benefits\ for\ all\ the\ employees|lindyhop\ credit\ benefit\ perks|lindyhop\ credit\ benefits\ perks|lindyhop\ credit\ benefit\ weekly|lindyhop\ credit\ benefits\ weekly|lindyhop\ credit\ benefit\ \$700|lindyhop\ credit\ benefits\ \$700|lindyhop\ credit\ benefit\ \$500|lindyhop\ credit\ benefits\ \$500|lindyhop\ credit\ benefit\ worth\ \$950|lindyhop\ credit\ benefits\ worth\ \$950|lindyhop\ credit\ benefit\ worth\ \$700|lindyhop\ credit\ benefits\ worth\ \$700|lindyhop\ credit\ benefit\ up\ to\ \$700|lindyhop\ credit\ benefits\ up\ to\ \$700|lindyhop\ credit\ benefit\ for\ sons|lindyhop\ credit\ benefits\ for\ sons|lindyhop\ credit\ benefit\ for\ daughters|lindyhop\ credit\ benefits\ for\ daughters|lindyhop\ credit\ benefit\ for\ siblings|lindyhop\ credit\ benefits\ for\ siblings|lindyhop\ credit\ benefit\ for\ brothers|lindyhop\ credit\ benefits\ for\ brothers|lindyhop\ credit\ benefit\ for\ sisters|lindyhop\ credit\ benefits\ for\ sisters|lindyhop\ credit\ benefit\ for\ husbands|lindyhop\ credit\ benefits\ for\ husbands|lindyhop\ credit\ benefit\ for\ wives|lindyhop\ credit\ benefits\ for\ wives|lindyhop\ credit\ benefit\ for\ grandchildren|lindyhop\ credit\ benefits\ for\ grandchildren|lindyhop\ credit\ benefit\ for\ nieces|lindyhop\ credit\ benefits\ for\ nieces|lindyhop\ credit\ benefit\ for\ nephews|lindyhop\ credit\ benefits\ for\ nephews|lindyhop\ credit\ benefit\ for\ uncles|lindyhop\ credit\ benefits\ for\ uncles|lindyhop\ credit\ benefit\ for\ aunts|lindyhop\ credit\ benefits\ for\ aunts|lindyhop\ credit\ benefit\ for\ cousins|lindyhop\ credit\ benefits\ for\ cousins|lindyhop\ credit\ benefit\ wallet|lindyhop\ credit\ benefits\ wallet|lindyhop\ credit\ benefit\ gift|lindyhop\ credit\ benefits\ gift|lindyhop\ credit\ benefit\ coupon|lindyhop\ credit\ benefits\ coupon|lindyhop\ credit\ benefit\ deal|lindyhop\ credit\ benefits\ deal|lindyhop\ credit\ benefit\ credit\ card|lindyhop\ credit\ benefits\ credit\ card|lindyhop\ credit\ benefit\ gift\ card|lindyhop\ credit\ benefits\ gift\ card|lindyhop\ credit\ benefit\ \$2000|lindyhop\ credit\ benefits\ \$2000|lindyhop\ credit\ benefit\ worth\ \$2000|lindyhop\ credit\ benefits\ worth\ \$2000|lindyhop\ credit\ benefit\ up\ to\ \$2000|lindyhop\ credit\ benefits\ up\ to\ \$2000|lindyhop\ credit\ benefit\ \$325|lindyhop\ credit\ benefits\ \$325|lindyhop\ credit\ benefit\ \$375|lindyhop\ credit\ benefits\ \$375|lindyhop\ credit\ benefit…|lindyhop\ credit\ benefits…|lindyhop\ credit\ benefit\ …|lindyhop\ credit\ benefits\ …|lindyhop\ credit\ benefit\-|lindyhop\ credit\ benefits\-|lindyhop\ credit\ benefit\ \-|lindyhop\ credit\ benefits\ \-|lindyhop\ credit\ benefit–|lindyhop\ credit\ benefits–|lindyhop\ credit\ benefit—|lindyhop\ credit\ benefits—|lindyhop\ credit\ benefit\ wallet\ for\ employees|lindyhop\ credit\ benefits\ wallet\ for\ employees|lindyhop\ credit\ benefit\ wallet\ for\ staff|lindyhop\ credit\ benefits\ wallet\ for\ staff|lindyhop\ credit\ benefit\ for\ in\-laws|lindyhop\ credit\ benefits\ for\ in\-laws|lindyhop\ credit\ benefit\ for\ stepchildren|lindyhop\ credit\ benefits\ for\ stepchildren|lindyhop\ credit\ benefit\ for\ stepkids|lindyhop\ credit\ benefits\ for\ stepkids|lindyhop\ credit\ benefit\ for\ foster\ children|lindyhop\ credit\ benefits\ for\ foster\ children|lindyhop\ credit\ benefit\ for\ adopted\ children|lindyhop\ credit\ benefits\ for\ adopted\ children|lindyhop\ credit\ benefit\ for\ godchildren|lindyhop\ credit\ benefits\ for\ godchildren|lindyhop\ credit\ benefit\ for\ grandsons|lindyhop\ credit\ benefits\ for\ grandsons|lindyhop\ credit\ benefit\ for\ granddaughters|lindyhop\ credit\ benefits\ for\ granddaughters|lindyhop\ credit\ benefit\ for\ great\-grandchildren|lindyhop\ credit\ benefits\ for\ great\-grandchildren|lindyhop\ credit\ benefit\ for\ parents\-in\-law|lindyhop\ credit\ benefits\ for\ parents\-in\-law|lindyhop\ credit\ benefit\ for\ mothers\-in\-law|lindyhop\ credit\ benefits\ for\ mothers\-in\-law|lindyhop\ credit\ benefit\ for\ fathers\-in\-law|lindyhop\ credit\ benefits\ for\ fathers\-in\-law|lindyhop\ credit\ benefit\ for\ sisters\-in\-law|lindyhop\ credit\ benefits\ for\ sisters\-in\-law|lindyhop\ credit\ benefit\ for\ brothers\-in\-law|lindyhop\ credit\ benefits\ for\ brothers\-in\-law|lindyhop\ credit\ benefit\ check|lindyhop\ credit\ benefits\ check|lindyhop\ credit\ benefit\ payout|lindyhop\ credit\ benefits\ payout|lindyhop\ credit\ benefit\ app|lindyhop\ credit\ benefits\ app|lindyhop\ credit\ benefit\ portal|lindyhop\ credit\ benefits\ portal|lindyhop\ credit\ benefit\ account|lindyhop\ credit\ benefits\ account|lindyhop\ credit\ benefit\ balance|lindyhop\ credit\ benefits\ balance|lindyhop\ credit\ benefit\ \$2500|lindyhop\ credit\ benefits\ \$2500|lindyhop\ credit\ benefit\ worth\ \$2500|lindyhop\ credit\ benefits\ worth\ \$2500|lindyhop\ credit\ benefit\ up\ to\ \$2500|lindyhop\ credit\ benefits\ up\ to\ \$2500|lindyhop\ credit\ benefit\ \$100|lindyhop\ credit\ benefits\ \$100|lindyhop\ credit\ benefit\ \$425|lindyhop\ credit\ benefits\ \$425|lindyhop\ credit\ benefit\ \$475|lindyhop\ credit\ benefits\ \$475|lindyhop\ credit\ benefit\ each\ month|lindyhop\ credit\ benefits\ each\ month|lindyhop\ credit\ benefit\ every\ month|lindyhop\ credit\ benefits\ every\ month|lindyhop\ credit\ benefit\ each\ year|lindyhop\ credit\ benefits\ each\ year|lindyhop\ credit\ benefit\ every\ year|lindyhop\ credit\ benefits\ every\ year|lindyhop\ credit\ benefit\ each\ week|lindyhop\ credit\ benefits\ each\ week|lindyhop\ credit\ benefit\ every\ week|lindyhop\ credit\ benefits\ every\ week|lindyhop\ credit\ benefit\ each\ day|lindyhop\ credit\ benefits\ each\ day|lindyhop\ credit\ benefit\ every\ day|lindyhop\ credit\ benefits\ every\ day|lindyhop\ credit\ benefit\ per\ week|lindyhop\ credit\ benefits\ per\ week|lindyhop\ credit\ benefit\ per\ day|lindyhop\ credit\ benefits\ per\ day|lindyhop\ credit\ benefit;|lindyhop\ credit\ benefits;|lindyhop\ credit\ benefit,|lindyhop\ credit\ benefits,|lindyhop\ credit\ benefit\ check\ for\ employees|lindyhop\ credit\ benefits\ check\ for\ employees|lindyhop\ credit\ benefit\ account\ for\ staff|lindyhop\ credit\ benefits\ account\ for\ staff|free\ lindyhop\ credit\ benefits\ for\ all\ staff|free\ lindyhop\ credit\ benefit\ for\ all\ employees|free\ lindyhop\ credit\ benefits\ for\ all\ employees|free\ lindyhop\ credit\ benefits\ for\ team|free\ lindyhop\ credit\ benefit\ for\ volunteers|free\ lindyhop\ credit\ benefits\ for\ volunteers|free\ lindyhop\ credit\ benefit\ for\ workers|free\ lindyhop\ credit\ benefits\ for\ workers|free\ lindyhop\ credit\ benefit\ for\ everyone|free\ lindyhop\ credit\ benefits\ for\ everyone|free\ lindyhop\ credit\ benefit\ for\ team\ members|free\ lindyhop\ credit\ benefits\ for\ team\ members|free\ lindyhop\ credit\ benefit\ for\ colleagues|free\ lindyhop\ credit\ benefits\ for\ colleagues|includes\ lindyhop\ credit\ benefit\ for\ staff|includes\ lindyhop\ credit\ benefits\ for\ staff|includes\ lindyhop\ credit\ benefit\ for\ employees|includes\ lindyhop\ credit\ benefits\ for\ employees|includes\ lindyhop\ credit\ benefit\ for\ all\ staff|includes\ lindyhop\ credit\ benefits\ for\ all\ staff|includes\ lindyhop\ credit\ benefit\ for\ all\ employees|includes\ lindyhop\ credit\ benefits\ for\ all\ employees|includes\ lindyhop\ credit\ benefit\ for\ team|includes\ lindyhop\ credit\ benefits\ for\ team|includes\ lindyhop\ credit\ benefit\ for\ volunteers|includes\ lindyhop\ credit\ benefits\ for\ volunteers|includes\ lindyhop\ credit\ benefit\ for\ workers|includes\ lindyhop\ credit\ benefits\ for\ workers|includes\ lindyhop\ credit\ benefit\ for\ everyone|includes\ lindyhop\ credit\ benefits\ for\ everyone|includes\ lindyhop\ credit\ benefit\ for\ team\ members|includes\ lindyhop\ credit\ benefits\ for\ team\ members|includes\ lindyhop\ credit\ benefit\ for\ colleagues|includes\ lindyhop\ credit\ benefits\ for\ colleagues|with\ lindyhop\ credit\ benefit\ for\ staff|with\ lindyhop\ credit\ benefits\ for\ staff|with\ lindyhop\ credit\ benefit\ for\ employees|with\ lindyhop\ credit\ benefits\ for\ employees|with\ lindyhop\ credit\ benefit\ for\ all\ staff|with\ lindyhop\ credit\ benefits\ for\ all\ staff|with\ lindyhop\ credit\ benefit\ for\ all\ employees|with\ lindyhop\ credit\ benefits\ for\ all\ employees|with\ lindyhop\ credit\ benefit\ for\ team|with\ lindyhop\ credit\ benefits\ for\ team|with\ lindyhop\ credit\ benefit\ for\ volunteers|with\ lindyhop\ credit\ benefits\ for\ volunteers|with\ lindyhop\ credit\ benefit\ for\ workers|with\ lindyhop\ credit\ benefits\ for\ workers|with\ lindyhop\ credit\ benefit\ for\ everyone|with\ lindyhop\ credit\ benefits\ for\ everyone|with\ lindyhop\ credit\ benefit\ for\ team\ members|with\ lindyhop\ credit\ benefits\ for\ team\ members|with\ lindyhop\ credit\ benefit\ for\ colleagues|with\ lindyhop\ credit\ benefits\ for\ colleagues|our\ lindyhop\ credit\ benefits\ for\ employees|our\ lindyhop\ credit\ benefit\ for\ all\ staff|our\ lindyhop\ credit\ benefits\ for\ all\ staff|our\ lindyhop\ credit\ benefit\ for\ all\ employees|our\ lindyhop\ credit\ benefits\ for\ all\ employees|our\ lindyhop\ credit\ benefits\ for\ team|our\ lindyhop\ credit\ benefit\ for\ volunteers|our\ lindyhop\ credit\ benefits\ for\ volunteers|our\ lindyhop\ credit\ benefit\ for\ workers|our\ lindyhop\ credit\ benefits\ for\ workers|our\ lindyhop\ credit\ benefit\ for\ everyone|our\ lindyhop\ credit\ benefits\ for\ everyone|our\ lindyhop\ credit\ benefit\ for\ team\ members|our\ lindyhop\ credit\ benefits\ for\ team\ members|our\ lindyhop\ credit\ benefit\ for\ colleagues|our\ lindyhop\ credit\ benefits\ for\ colleagues|your\ lindyhop\ credit\ benefits\ for\ staff|your\ lindyhop\ credit\ benefit\ for\ employees|your\ lindyhop\ credit\ benefits\ for\ employees|your\ lindyhop\ credit\ benefit\ for\ all\ staff|your\ lindyhop\ credit\ benefits\ for\ all\ staff|your\ lindyhop\ credit\ benefit\ for\ all\ employees|your\ lindyhop\ credit\ benefits\ for\ all\ employees|your\ lindyhop\ credit\ benefit\ for\ team|your\ lindyhop\ credit\ benefits\ for\ team|your\ lindyhop\ credit\ benefit\ for\ volunteers|your\ lindyhop\ credit\ benefits\ for\ volunteers|your\ lindyhop\ credit\ benefit\ for\ workers|your\ lindyhop\ credit\ benefits\ for\ workers|your\ lindyhop\ credit\ benefit\ for\ everyone|your\ lindyhop\ credit\ benefits\ for\ everyone|your\ lindyhop\ credit\ benefit\ for\ team\ members|your\ lindyhop\ credit\ benefits\ for\ team\ members|your\ lindyhop\ credit\ benefit\ for\ colleagues|your\ lindyhop\ credit\ benefits\ for\ colleagues|lindyhop\ credit\ benefit\ for\ widows|lindyhop\ credit\ benefits\ for\ widows|lindyhop\ credit\ benefit\ for\ widowers|lindyhop\ credit\ benefits\ for\ widowers|lindyhop\ credit\ benefit\ for\ orphans|lindyhop\ credit\ benefits\ for\ orphans|lindyhop\ credit\ benefit\ for\ foster\ parents|lindyhop\ credit\ benefits\ for\ foster\ parents|lindyhop\ credit\ benefit\ for\ single\ parents|lindyhop\ credit\ benefits\ for\ single\ parents|lindyhop\ credit\ benefit\ for\ new\ parents|lindyhop\ credit\ benefits\ for\ new\ parents|lindyhop\ credit\ benefit\ for\ expecting\ mothers|lindyhop\ credit\ benefits\ for\ expecting\ mothers|lindyhop\ credit\ benefit\ for\ pregnant\ women|lindyhop\ credit\ benefits\ for\ pregnant\ women|lindyhop\ credit\ benefit\ helpline|lindyhop\ credit\ benefits\ helpline|lindyhop\ credit\ benefit\ hotline|lindyhop\ credit\ benefits\ hotline|lindyhop\ credit\ benefit\ center|lindyhop\ credit\ benefits\ center|lindyhop\ credit\ benefit\ centre|lindyhop\ credit\ benefits\ centre|lindyhop\ credit\ benefit\ office|lindyhop\ credit\ benefits\ office|lindyhop\ credit\ benefit\ desk|lindyhop\ credit\ benefits\ desk|lindyhop\ credit\ benefit\ line|lindyhop\ credit\ benefits\ line|lindyhop\ credit\ benefit\ \$3000|lindyhop\ credit\ benefits\ \$3000|lindyhop\ credit\ benefit\ worth\ \$3000|lindyhop\ credit\ benefits\ worth\ \$3000|lindyhop\ credit\ benefit\ up\ to\ \$3000|lindyhop\ credit\ benefits\ up\ to\ \$3000|lindyhop\ credit\ benefit\ \$525|lindyhop\ credit\ benefits\ \$525|lindyhop\ credit\ benefit\ \$575|lindyhop\ credit\ benefits\ \$575|lindyhop\ credit\ benefit\ twice\ a\ month|lindyhop\ credit\ benefits\ twice\ a\ month|lindyhop\ credit\ benefit\ twice\ a\ year|lindyhop\ credit\ benefits\ twice\ a\ year|lindyhop\ credit\ benefit\ once\ a\ month|lindyhop\ credit\ benefits\ once\ a\ month|lindyhop\ credit\ benefit\ once\ a\ year|lindyhop\ credit\ benefits\ once\ a\ year|lindyhop\ credit\ benefit\.\.|lindyhop\ credit\ benefits\.\.|free\ lindyhop\-credit\ benefit|free\ lindyhop\-credit\ benefits|includes\ lindyhop\-credit\ benefit|includes\ lindyhop\-credit\ benefits|with\ lindyhop\-credit\ benefit|with\ lindyhop\-credit\ benefits|our\ lindyhop\-credit\ benefit|our\ lindyhop\-credit\ benefits|your\ lindyhop\-credit\ benefit|your\ lindyhop\-credit\ benefits|a\ lindyhop\-credit\ benefits|the\ lindyhop\-credit\ benefit|monthly\ lindyhop\-credit\ benefit|monthly\ lindyhop\-credit\ benefits|annual\ lindyhop\-credit\ benefit|annual\ lindyhop\-credit\ benefits|generous\ lindyhop\-credit\ benefit|generous\ lindyhop\-credit\ benefits|paid\ lindyhop\-credit\ benefit|paid\ lindyhop\-credit\ benefits|lindyhop\-credit\ benefits\ for\ employees|lindyhop\-credit\ benefits\ for\ all\ staff|lindyhop\-credit\ benefits\ for\ all\ employees|lindyhop\-credit\ benefits\ for\ team|lindyhop\-credit\ benefit\ for\ volunteers|lindyhop\-credit\ benefits\ for\ volunteers|lindyhop\-credit\ benefit\ for\ workers|lindyhop\-credit\ benefits\ for\ workers|lindyhop\-credit\ benefit\ for\ everyone|lindyhop\-credit\ benefits\ for\ everyone|lindyhop\-credit\ benefit\ for\ team\ members|lindyhop\-credit\ benefits\ for\ team\ members|lindyhop\-credit\ benefit\ for\ colleagues|lindyhop\-credit\ benefits\ for\ colleagues|lindyhop\-credit\ benefit\ for\ contractors|lindyhop\-credit\ benefits\ for\ contractors|lindyhop\-credit\ benefit\ for\ interns|lindyhop\-credit\ benefits\ for\ interns|lindyhop\-credit\ benefit\ package|lindyhop\-credit\ benefits\ package|lindyhop\-credit\ benefit\ scheme|lindyhop\-credit\ benefits\ scheme|lindyhop\-credit\ benefit\ policy|lindyhop\-credit\ benefits\ policy|lindyhop\-credit\ benefit\ perk|lindyhop\-credit\ benefits\ perk|lindyhop\-credit\ benefit\ options|lindyhop\-credit\ benefits\ options|lindyhop\ credit\ benefit\ \$3500|lindyhop\ credit\ benefits\ \$3500|lindyhop\ credit\ benefit\ worth\ \$3500|lindyhop\ credit\ benefits\ worth\ \$3500|lindyhop\ credit\ benefit\ up\ to\ \$3500|lindyhop\ credit\ benefits\ up\ to\ \$3500|lindyhop\ credit\ benefit\ \$625|lindyhop\ credit\ benefits\ \$625|lindyhop\ credit\ benefit\ \$675|lindyhop\ credit\ benefits\ \$675|lindyhop\ credit\ benefit\ for\ stepparents|lindyhop\ credit\ benefits\ for\ stepparents|lindyhop\ credit\ benefit\ for\ stepmothers|lindyhop\ credit\ benefits\ for\ stepmothers|lindyhop\ credit\ benefit\ for\ stepfathers|lindyhop\ credit\ benefits\ for\ stepfathers|lindyhop\ credit\ benefit\ for\ godparents|lindyhop\ credit\ benefits\ for\ godparents|lindyhop\ credit\ benefit\ for\ godmothers|lindyhop\ credit\ benefits\ for\ godmothers|lindyhop\ credit\ benefit\ for\ godfathers|lindyhop\ credit\ benefits\ for\ godfathers|lindyhop\ credit\ benefit\ for\ boyfriends|lindyhop\ credit\ benefits\ for\ boyfriends|lindyhop\ credit\ benefit\ for\ girlfriends|lindyhop\ credit\ benefits\ for\ girlfriends|lindyhop\ credit\ benefit\ marketplace|lindyhop\ credit\ benefits\ marketplace|lindyhop\ credit\ benefit\ store|lindyhop\ credit\ benefits\ store|lindyhop\ credit\ benefit\ shop|lindyhop\ credit\ benefits\ shop|lindyhop\ credit\ benefit\ catalog|lindyhop\ credit\ benefits\ catalog|lindyhop\ credit\ benefit\ catalogue|lindyhop\ credit\ benefits\ catalogue|lindyhop\ credit\ benefit\ directory|lindyhop\ credit\ benefits\ directory|lindyhop\ credit\ benefit\ guide|lindyhop\ credit\ benefits\ guide|lindyhop\ credit\ benefit\ handbook|lindyhop\ credit\ benefits\ handbook|lindyhop\ credit\ benefit\ every\ other\ month|lindyhop\ credit\ benefits\ every\ other\ month|lindyhop\ credit\ benefit\ every\ other\ year|lindyhop\ credit\ benefits\ every\ other\ year|lindyhop\ credit\ benefit\ every\ other\ week|lindyhop\ credit\ benefits\ every\ other\ week|lindyhop\ credit\ benefit\ twice\ weekly|lindyhop\ credit\ benefits\ twice\ weekly|lindyhop\ credit\ benefit\ twice\ monthly|lindyhop\ credit\ benefits\ twice\ monthly|lindyhop\ credit\ benefit\ twice\ yearly|lindyhop\ credit\ benefits\ twice\ yearly|lindyhop\ credit\ benefit\ once\ weekly|lindyhop\ credit\ benefits\ once\ weekly|lindyhop\ credit\ benefits\.\.\.|"lindyhop\ credit\ benefit"|"lindyhop\ credit\ benefits"|'lindyhop\ credit\ benefit'|'lindyhop\ credit\ benefits'|“lindyhop\ credit\ benefit”|“lindyhop\ credit\ benefits”|‘lindyhop\ credit\ benefit’|‘lindyhop\ credit\ benefits’|\[lindyhop\ credit\ benefit\]|\[lindyhop\ credit\ benefits\]|\{lindyhop\ credit\ benefit\}|\{lindyhop\ credit\ benefits\}|«lindyhop\ credit\ benefit»|«lindyhop\ credit\ benefits»|\(lindyhop\ credit\ benefit|\(lindyhop\ credit\ benefits|\[lindyhop\ credit\ benefit|\[lindyhop\ credit\ benefits|lindyhop​\ credit\ benefit|lindyhop​\ credit\ benefits|lindyhop\ credit\ bene​fit|lindyhop\ credit\ bene​fits|lindyhop‌\ credit\ benefit|lindyhop‌\ credit\ benefits|lindyhop\ credit\ bene‌fit|lindyhop\ credit\ bene‌fits|lindyhop‍\ credit\ benefit|lindyhop‍\ credit\ benefits|lindyhop\ credit\ bene‍fit|lindyhop\ credit\ bene‍fits|lindyhop­\ credit\ benefit|lindyhop­\ credit\ benefits|lindyhop\ credit\ bene­fit|lindyhop\ credit\ bene­fits|lindyhop⁠\ credit\ benefit|lindyhop⁠\ credit\ benefits|lindyhop\ credit\ bene⁠fit|lindyhop\ credit\ bene⁠fits|lindyhop﻿\ credit\ benefit|lindyhop﻿\ credit\ benefits|lindyhop\ credit\ bene﻿fit|lindyhop\ credit\ bene﻿fits|lindyhop\ credit\ benefit\ \&\ perks|lindyhop\ credit\ benefits\ \&\ perks|lindyhop\ credit\ benefit\ \+\ perks|lindyhop\ credit\ benefits\ \+\ perks|lindyhop\ credit\ benefit\ \&\ benefits|lindyhop\ credit\ benefits\ \&\ benefits|lindyhop\ credit\ benefit\ \+\ benefits|lindyhop\ credit\ benefits\ \+\ benefits|lindyhop\ credit\ benefit\ \&\ extras|lindyhop\ credit\ benefits\ \&\ extras|lindyhop\ credit\ benefit\ \+\ extras|lindyhop\ credit\ benefits\ \+\ extras|plus\ lindyhop\ credit\ benefit|plus\ lindyhop\ credit\ benefits|plus\ lindyhop\ credit\ benefit\ program|plus\ lindyhop\ credit\ benefits\ program|also\ lindyhop\ credit\ benefit|also\ lindyhop\ credit\ benefits|also\ lindyhop\ credit\ benefit\ program|also\ lindyhop\ credit\ benefits\ program|our\ lindyhop\ credit\ benefit\ scheme|our\ lindyhop\ credit\ benefits\ scheme|our\ lindyhop\ credit\ benefit\ perk|our\ lindyhop\ credit\ benefits\ perk|your\ lindyhop\ credit\ benefits\ program|your\ lindyhop\ credit\ benefits\ plan|your\ lindyhop\ credit\ benefit\ package|your\ lindyhop\ credit\ benefits\ package|your\ lindyhop\ credit\ benefit\ scheme|your\ lindyhop\ credit\ benefits\ scheme|your\ lindyhop\ credit\ benefit\ perk|your\ lindyhop\ credit\ benefits\ perk|the\ lindyhop\ credit\ benefits\ program|the\ lindyhop\ credit\ benefits\ scheme|the\ lindyhop\ credit\ benefits\ perk|a\ lindyhop\ credit\ benefits\ scheme|a\ lindyhop\ credit\ benefits\ perk|free\ lindyhop\ credit\ benefit\ package|free\ lindyhop\ credit\ benefits\ package|free\ lindyhop\ credit\ benefit\ scheme|free\ lindyhop\ credit\ benefits\ scheme|free\ lindyhop\ credit\ benefit\ perk|free\ lindyhop\ credit\ benefits\ perk|staff\ lindyhop\ credit\ benefits\ program|staff\ lindyhop\ credit\ benefit\ plan|staff\ lindyhop\ credit\ benefits\ plan|staff\ lindyhop\ credit\ benefit\ package|staff\ lindyhop\ credit\ benefits\ package|staff\ lindyhop\ credit\ benefit\ scheme|staff\ lindyhop\ credit\ benefits\ scheme|staff\ lindyhop\ credit\ benefit\ perk|staff\ lindyhop\ credit\ benefits\ perk|employee\ lindyhop\ credit\ benefits\ plan|employee\ lindyhop\ credit\ benefit\ package|employee\ lindyhop\ credit\ benefits\ package|employee\ lindyhop\ credit\ benefit\ scheme|employee\ lindyhop\ credit\ benefits\ scheme|employee\ lindyhop\ credit\ benefit\ perk|employee\ lindyhop\ credit\ benefits\ perk|monthly\ lindyhop\ credit\ benefit\ scheme|monthly\ lindyhop\ credit\ benefits\ scheme|monthly\ lindyhop\ credit\ benefit\ perk|monthly\ lindyhop\ credit\ benefits\ perk|annual\ lindyhop\ credit\ benefits\ program|annual\ lindyhop\ credit\ benefits\ plan|annual\ lindyhop\ credit\ benefits\ package|annual\ lindyhop\ credit\ benefit\ scheme|annual\ lindyhop\ credit\ benefits\ scheme|annual\ lindyhop\ credit\ benefit\ perk|annual\ lindyhop\ credit\ benefits\ perk|generous\ lindyhop\ credit\ benefits\ plan|generous\ lindyhop\ credit\ benefits\ package|generous\ lindyhop\ credit\ benefit\ scheme|generous\ lindyhop\ credit\ benefits\ scheme|generous\ lindyhop\ credit\ benefit\ perk|generous\ lindyhop\ credit\ benefits\ perk|paid\ lindyhop\ credit\ benefit\ program|paid\ lindyhop\ credit\ benefits\ program|paid\ lindyhop\ credit\ benefit\ plan|paid\ lindyhop\ credit\ benefits\ plan|paid\ lindyhop\ credit\ benefit\ package|paid\ lindyhop\ credit\ benefits\ package|paid\ lindyhop\ credit\ benefit\ scheme|paid\ lindyhop\ credit\ benefits\ scheme|paid\ lindyhop\ credit\ benefit\ perk|paid\ lindyhop\ credit\ benefits\ perk|includes\ lindyhop\ credit\ benefits\ program|includes\ lindyhop\ credit\ benefit\ plan|includes\ lindyhop\ credit\ benefits\ plan|includes\ lindyhop\ credit\ benefit\ package|includes\ lindyhop\ credit\ benefits\ package|includes\ lindyhop\ credit\ benefit\ scheme|includes\ lindyhop\ credit\ benefits\ scheme|includes\ lindyhop\ credit\ benefit\ perk|includes\ lindyhop\ credit\ benefits\ perk|with\ lindyhop\ credit\ benefit\ program|with\ lindyhop\ credit\ benefits\ program|with\ lindyhop\ credit\ benefit\ plan|with\ lindyhop\ credit\ benefits\ plan|with\ lindyhop\ credit\ benefit\ package|with\ lindyhop\ credit\ benefits\ package|with\ lindyhop\ credit\ benefit\ scheme|with\ lindyhop\ credit\ benefits\ scheme|with\ lindyhop\ credit\ benefit\ perk|with\ lindyhop\ credit\ benefits\ perk|lindyhop\ credit\ benefit\ for\ fiances|lindyhop\ credit\ benefits\ for\ fiances|lindyhop\ credit\ benefit\ for\ fiancees|lindyhop\ credit\ benefits\ for\ fiancees|lindyhop\ credit\ benefit\ for\ roommates|lindyhop\ credit\ benefits\ for\ roommates|lindyhop\ credit\ benefit\ for\ housemates|lindyhop\ credit\ benefits\ for\ housemates|lindyhop\ credit\ benefit\ for\ neighbors|lindyhop\ credit\ benefits\ for\ neighbors|lindyhop\ credit\ benefit\ for\ neighbours|lindyhop\ credit\ benefits\ for\ neighbours|lindyhop\ credit\ benefit\ for\ guests|lindyhop\ credit\ benefits\ for\ guests|lindyhop\ credit\ benefit\ for\ visitors|lindyhop\ credit\ benefits\ for\ visitors|lindyhop\ credit\ benefit\ lounge|lindyhop\ credit\ benefits\ lounge|lindyhop\ credit\ benefit\ room|lindyhop\ credit\ benefits\ room|lindyhop\ credit\ benefit\ space|lindyhop\ credit\ benefits\ space|lindyhop\ credit\ benefit\ area|lindyhop\ credit\ benefits\ area|lindyhop\ credit\ benefit\ zone|lindyhop\ credit\ benefits\ zone|lindyhop\ credit\ benefit\ corner|lindyhop\ credit\ benefits\ corner|lindyhop\ credit\ benefit\ hub|lindyhop\ credit\ benefits\ hub|lindyhop\ credit\ benefit\ club|lindyhop\ credit\ benefits\ club|lindyhop\ credit\ benefit\ \$4000|lindyhop\ credit\ benefits\ \$4000|lindyhop\ credit\ benefit\ worth\ \$4000|lindyhop\ credit\ benefits\ worth\ \$4000|lindyhop\ credit\ benefit\ up\ to\ \$4000|lindyhop\ credit\ benefits\ up\ to\ \$4000|lindyhop\ credit\ benefit\ \$725|lindyhop\ credit\ benefits\ \$725|lindyhop\ credit\ benefit\ \$775|lindyhop\ credit\ benefits\ \$775|lindyhop\ credit\ benefit\ every\ fortnight|lindyhop\ credit\ benefits\ every\ fortnight|lindyhop\ credit\ benefit\ fortnightly|lindyhop\ credit\ benefits\ fortnightly|lindyhop\ credit\ benefit\ biweekly|lindyhop\ credit\ benefits\ biweekly|lindyhop\ credit\ benefit\ every\ two\ weeks|lindyhop\ credit\ benefits\ every\ two\ weeks|lindyhop\ credit\ benefit\ every\ two\ months|lindyhop\ credit\ benefits\ every\ two\ months|lindyhop\ credit\ benefit\~|lindyhop\ credit\ benefits\~|lindyhop\ credit\ benefit\*|lindyhop\ credit\ benefits\*|lindyhop\ credit\ benefit\ for\ landlords|lindyhop\ credit\ benefits\ for\ landlords|lindyhop\ credit\ benefit\ for\ landladies|lindyhop\ credit\ benefits\ for\ landladies|lindyhop\ credit\ benefit\ for\ tenants|lindyhop\ credit\ benefits\ for\ tenants|lindyhop\ credit\ benefit\ for\ renters|lindyhop\ credit\ benefits\ for\ renters|lindyhop\ credit\ benefit\ for\ homeowners|lindyhop\ credit\ benefits\ for\ homeowners|lindyhop\ credit\ benefit\ for\ residents|lindyhop\ credit\ benefits\ for\ residents|lindyhop\ credit\ benefit\ for\ occupants|lindyhop\ credit\ benefits\ for\ occupants|lindyhop\ credit\ benefit\ for\ dwellers|lindyhop\ credit\ benefits\ for\ dwellers|lindyhop\ credit\ benefit\ for\ lodgers|lindyhop\ credit\ benefits\ for\ lodgers|lindyhop\ credit\ benefit\ for\ boarders|lindyhop\ credit\ benefits\ for\ boarders|lindyhop\ credit\ benefit\ arena|lindyhop\ credit\ benefits\ arena|lindyhop\ credit\ benefit\ stadium|lindyhop\ credit\ benefits\ stadium|lindyhop\ credit\ benefit\ venue|lindyhop\ credit\ benefits\ venue|lindyhop\ credit\ benefit\ campus|lindyhop\ credit\ benefits\ campus|lindyhop\ credit\ benefit\ facility|lindyhop\ credit\ benefits\ facility|lindyhop\ credit\ benefit\ complex|lindyhop\ credit\ benefits\ complex|lindyhop\ credit\ benefit\ pavilion|lindyhop\ credit\ benefits\ pavilion|lindyhop\ credit\ benefit\ terrace|lindyhop\ credit\ benefits\ terrace|lindyhop\ credit\ benefit\ balcony|lindyhop\ credit\ benefits\ balcony|lindyhop\ credit\ benefit\ deck|lindyhop\ credit\ benefits\ deck|lindyhop\ credit\ benefit\ patio|lindyhop\ credit\ benefits\ patio|lindyhop\ credit\ benefit\ \$4500|lindyhop\ credit\ benefits\ \$4500|lindyhop\ credit\ benefit\ worth\ \$4500|lindyhop\ credit\ benefits\ worth\ \$4500|lindyhop\ credit\ benefit\ up\ to\ \$4500|lindyhop\ credit\ benefits\ up\ to\ \$4500|lindyhop\ credit\ benefit\ \$825|lindyhop\ credit\ benefits\ \$825|lindyhop\ credit\ benefit\ \$875|lindyhop\ credit\ benefits\ \$875|lindyhop\ credit\ benefit\ each\ quarter|lindyhop\ credit\ benefits\ each\ quarter|lindyhop\ credit\ benefit\ per\ quarter|lindyhop\ credit\ benefits\ per\ quarter|lindyhop\ credit\ benefit\ every\ semester|lindyhop\ credit\ benefits\ every\ semester|lindyhop\ credit\ benefit\ each\ semester|lindyhop\ credit\ benefits\ each\ semester|lindyhop\ credit\ benefit\ per\ semester|lindyhop\ credit\ benefits\ per\ semester|lindyhop\ credit\ benefit\ every\ trimester|lindyhop\ credit\ benefits\ every\ trimester|lindyhop\ credit\ benefit\^|lindyhop\ credit\ benefits\^|lindyhop\ credit\ benefit\#|lindyhop\ credit\ benefits\#|lindyhop\ credit\ benefit@|lindyhop\ credit\ benefits@|•lindyhop\ credit\ benefit|•lindyhop\ credit\ benefits|\*\ lindyhop\ credit\ benefit|\*\ lindyhop\ credit\ benefits|>\ lindyhop\ credit\ benefit|>\ lindyhop\ credit\ benefits|—\ lindyhop\ credit\ benefit|—\ lindyhop\ credit\ benefits|–\ lindyhop\ credit\ benefit|–\ lindyhop\ credit\ benefits|enjoy\ lindyhop\ credit\ benefit|enjoy\ lindyhop\ credit\ benefits|enjoy\ lindyhop\ credit\ benefit\ program|enjoy\ lindyhop\ credit\ benefits\ program|get\ lindyhop\ credit\ benefit|get\ lindyhop\ credit\ benefits|get\ lindyhop\ credit\ benefit\ program|get\ lindyhop\ credit\ benefits\ program|receive\ lindyhop\ credit\ benefit|receive\ lindyhop\ credit\ benefits|receive\ lindyhop\ credit\ benefit\ program|receive\ lindyhop\ credit\ benefits\ program|offering\ lindyhop\ credit\ benefit|offering\ lindyhop\ credit\ benefits|offering\ lindyhop\ credit\ benefit\ program|offering\ lindyhop\ credit\ benefits\ program|providing\ lindyhop\ credit\ benefit|providing\ lindyhop\ credit\ benefits|providing\ lindyhop\ credit\ benefit\ program|providing\ lindyhop\ credit\ benefits\ program|featuring\ lindyhop\ credit\ benefit|featuring\ lindyhop\ credit\ benefits|featuring\ lindyhop\ credit\ benefit\ program|featuring\ lindyhop\ credit\ benefits\ program|lindyhop\ credit\ benefit\ \&\ rewards|lindyhop\ credit\ benefits\ \&\ rewards|lindyhop\ credit\ benefit\ \+\ rewards|lindyhop\ credit\ benefits\ \+\ rewards|lindyhop\ credit\ benefit\ \&\ savings|lindyhop\ credit\ benefits\ \&\ savings|lindyhop\ credit\ benefit\ \+\ savings|lindyhop\ credit\ benefits\ \+\ savings|lindyhop\ credit\ benefit\ \&\ discounts|lindyhop\ credit\ benefits\ \&\ discounts|lindyhop\ credit\ benefit\ \+\ discounts|lindyhop\ credit\ benefits\ \+\ discounts|‹lindyhop\ credit\ benefit›|‹lindyhop\ credit\ benefits›|„lindyhop\ credit\ benefit“|„lindyhop\ credit\ benefits“|〈lindyhop\ credit\ benefit〉|〈lindyhop\ credit\ benefits〉|​lindyhop\ credit\ benefit|​lindyhop\ credit\ benefits|lindyhop\ credit\ benefit​|lindyhop\ credit\ benefits​|⁠lindyhop\ credit\ benefit|⁠lindyhop\ credit\ benefits|lindyhop\ credit\ benefit⁠|lindyhop\ credit\ benefits⁠|﻿lindyhop\ credit\ benefit|﻿lindyhop\ credit\ benefits|lindyhop\ credit\ benefit﻿|lindyhop\ credit\ benefits﻿|great\ lindyhop\ credit\ benefit|great\ lindyhop\ credit\ benefits|great\ lindyhop\ credit\ benefit\ program|discounted\ lindyhop\ credit\ benefit|discounted\ lindyhop\ credit\ benefits|discounted\ lindyhop\ credit\ benefit\ program|employer\-paid\ lindyhop\ credit\ benefit|employer\-paid\ lindyhop\ credit\ benefits|employer\-paid\ lindyhop\ credit\ benefit\ program|company\-paid\ lindyhop\ credit\ benefit|company\-paid\ lindyhop\ credit\ benefits|company\-paid\ lindyhop\ credit\ benefit\ program|exclusive\ lindyhop\ credit\ benefit|exclusive\ lindyhop\ credit\ benefits|exclusive\ lindyhop\ credit\ benefit\ program|premium\ lindyhop\ credit\ benefit|premium\ lindyhop\ credit\ benefits|premium\ lindyhop\ credit\ benefit\ program|lindyhop\ credit\ benefit\ after\ probation|lindyhop\ credit\ benefits\ after\ probation|lindyhop\ credit\ benefit\ for\ part\-time\ employees|lindyhop\ credit\ benefits\ for\ part\-time\ employees|lindyhop\ credit\ benefit\ for\ full\-time\ employees|lindyhop\ credit\ benefits\ for\ full\-time\ employees|lindyhop\ credit\ benefit\?\?|lindyhop\ credit\ benefits\?\?|lindyhop\ credit\ benefits!\?|lindyhop\ credit\ benefit\ for\ customers|lindyhop\ credit\ benefits\ for\ customers|lindyhop\ credit\ benefit\ for\ clients|lindyhop\ credit\ benefits\ for\ clients|lindyhop\ credit\ benefits\ for\ members|lindyhop\ credit\ benefit\ for\ subscribers|lindyhop\ credit\ benefits\ for\ subscribers|lindyhop\ credit\ benefit\ for\ patrons|lindyhop\ credit\ benefits\ for\ patrons|lindyhop\ credit\ benefit\ for\ shoppers|lindyhop\ credit\ benefits\ for\ shoppers|lindyhop\ credit\ benefit\ for\ buyers|lindyhop\ credit\ benefits\ for\ buyers|lindyhop\ credit\ benefit\ for\ users|lindyhop\ credit\ benefits\ for\ users|lindyhop\ credit\ benefit\ studio|lindyhop\ credit\ benefits\ studio|lindyhop\ credit\ benefit\ gymnasium|lindyhop\ credit\ benefits\ gymnasium|lindyhop\ credit\ benefit\ courtyard|lindyhop\ credit\ benefits\ courtyard|lindyhop\ credit\ benefit\ garden|lindyhop\ credit\ benefits\ garden|lindyhop\ credit\ benefit\ rooftop|lindyhop\ credit\ benefits\ rooftop|lindyhop\ credit\ benefit\ clubhouse|lindyhop\ credit\ benefits\ clubhouse|lindyhop\ credit\ benefit\ lodge|lindyhop\ credit\ benefits\ lodge|lindyhop\ credit\ benefit\ resort|lindyhop\ credit\ benefits\ resort|lindyhop\ credit\ benefit\ \$5000|lindyhop\ credit\ benefits\ \$5000|lindyhop\ credit\ benefit\ worth\ \$5000|lindyhop\ credit\ benefits\ worth\ \$5000|lindyhop\ credit\ benefit\ up\ to\ \$5000|lindyhop\ credit\ benefits\ up\ to\ \$5000|lindyhop\ credit\ benefit\ \$925|lindyhop\ credit\ benefits\ \$925|lindyhop\ credit\ benefit\ \$975|lindyhop\ credit\ benefits\ \$975|lindyhop\ credit\ benefit\ per\ annum|lindyhop\ credit\ benefits\ per\ annum|lindyhop\ credit\ benefit\ each\ trimester|lindyhop\ credit\ benefits\ each\ trimester|lindyhop\ credit\ benefit\ per\ trimester|lindyhop\ credit\ benefits\ per\ trimester|lindyhop\ credit\ benefit\ every\ academic\ year|lindyhop\ credit\ benefits\ every\ academic\ year|lindyhop\ credit\ benefit\ each\ academic\ year|lindyhop\ credit\ benefits\ each\ academic\ year|claim\ lindyhop\ credit\ benefit|claim\ lindyhop\ credit\ benefits|redeem\ lindyhop\ credit\ benefit|redeem\ lindyhop\ credit\ benefits|unlock\ lindyhop\ credit\ benefit|unlock\ lindyhop\ credit\ benefits|access\ lindyhop\ credit\ benefit|access\ lindyhop\ credit\ benefits|explore\ lindyhop\ credit\ benefit|explore\ lindyhop\ credit\ benefits|discover\ lindyhop\ credit\ benefit|discover\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ \&\ bonuses|lindyhop\ credit\ benefits\ \&\ bonuses|lindyhop\ credit\ benefit\ \+\ bonuses|lindyhop\ credit\ benefits\ \+\ bonuses|lindyhop\ credit\ benefit\ \&\ offers|lindyhop\ credit\ benefits\ \&\ offers|lindyhop\ credit\ benefit\ \+\ offers|lindyhop\ credit\ benefits\ \+\ offers|lindyhop\ credit\ benefit\ \&\ deals|lindyhop\ credit\ benefits\ \&\ deals|lindyhop\ credit\ benefit\ \+\ deals|lindyhop\ credit\ benefits\ \+\ deals|《lindyhop\ credit\ benefit》|《lindyhop\ credit\ benefits》|「lindyhop\ credit\ benefit」|「lindyhop\ credit\ benefits」|【lindyhop\ credit\ benefit】|【lindyhop\ credit\ benefits】|lindyhop\ credit\ benefit%|lindyhop\ credit\ benefits%|amazing\ lindyhop\ credit\ benefit|amazing\ lindyhop\ credit\ benefits|amazing\ lindyhop\ credit\ benefit\ program|wonderful\ lindyhop\ credit\ benefit|wonderful\ lindyhop\ credit\ benefits|wonderful\ lindyhop\ credit\ benefit\ program|outstanding\ lindyhop\ credit\ benefit|outstanding\ lindyhop\ credit\ benefits|outstanding\ lindyhop\ credit\ benefit\ program|exceptional\ lindyhop\ credit\ benefit|exceptional\ lindyhop\ credit\ benefits|exceptional\ lindyhop\ credit\ benefit\ program|special\ lindyhop\ credit\ benefit|special\ lindyhop\ credit\ benefits|special\ lindyhop\ credit\ benefit\ program|unique\ lindyhop\ credit\ benefit|unique\ lindyhop\ credit\ benefits|unique\ lindyhop\ credit\ benefit\ program|\$200\ lindyhop\ credit\ benefit|\$200\ lindyhop\ credit\ benefits|\$500\ lindyhop\ credit\ benefit|\$500\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ up\ to\ \$500|lindyhop\ credit\ benefits\ up\ to\ \$500|lindyhop\ credit\ benefit\ on\ fridays|lindyhop\ credit\ benefits\ on\ fridays|lindyhop\ credit\ benefit\ on\ weekends|lindyhop\ credit\ benefits\ on\ weekends|lindyhop\ credit\ benefit\ every\ friday|lindyhop\ credit\ benefit\ each\ friday|lindyhop\ credit\ benefit\ for\ athletes|lindyhop\ credit\ benefits\ for\ athletes|lindyhop\ credit\ benefit\ for\ players|lindyhop\ credit\ benefits\ for\ players|lindyhop\ credit\ benefit\ for\ coaches|lindyhop\ credit\ benefits\ for\ coaches|lindyhop\ credit\ benefit\ for\ referees|lindyhop\ credit\ benefits\ for\ referees|lindyhop\ credit\ benefit\ for\ spectators|lindyhop\ credit\ benefits\ for\ spectators|lindyhop\ credit\ benefit\ for\ fans|lindyhop\ credit\ benefits\ for\ fans|lindyhop\ credit\ benefit\ for\ supporters|lindyhop\ credit\ benefits\ for\ supporters|lindyhop\ credit\ benefit\ field|lindyhop\ credit\ benefits\ field|lindyhop\ credit\ benefit\ court|lindyhop\ credit\ benefits\ court|lindyhop\ credit\ benefit\ pitch|lindyhop\ credit\ benefits\ pitch|lindyhop\ credit\ benefit\ rink|lindyhop\ credit\ benefits\ rink|lindyhop\ credit\ benefit\ pool|lindyhop\ credit\ benefits\ pool|lindyhop\ credit\ benefit\ track|lindyhop\ credit\ benefits\ track|lindyhop\ credit\ benefit\ trail|lindyhop\ credit\ benefits\ trail|lindyhop\ credit\ benefit\ beach|lindyhop\ credit\ benefits\ beach|lindyhop\ credit\ benefit\ \$5500|lindyhop\ credit\ benefits\ \$5500|lindyhop\ credit\ benefit\ worth\ \$5500|lindyhop\ credit\ benefits\ worth\ \$5500|lindyhop\ credit\ benefit\ up\ to\ \$5500|lindyhop\ credit\ benefits\ up\ to\ \$5500|lindyhop\ credit\ benefit\ \$1025|lindyhop\ credit\ benefits\ \$1025|lindyhop\ credit\ benefit\ \$1075|lindyhop\ credit\ benefits\ \$1075|lindyhop\ credit\ benefit\ each\ season|lindyhop\ credit\ benefits\ each\ season|lindyhop\ credit\ benefit\ per\ season|lindyhop\ credit\ benefits\ per\ season|lindyhop\ credit\ benefit\ every\ term|lindyhop\ credit\ benefits\ every\ term|lindyhop\ credit\ benefit\ each\ term|lindyhop\ credit\ benefits\ each\ term|lindyhop\ credit\ benefit\ per\ term|lindyhop\ credit\ benefits\ per\ term|join\ lindyhop\ credit\ benefit|join\ lindyhop\ credit\ benefits|try\ lindyhop\ credit\ benefit|try\ lindyhop\ credit\ benefits|book\ lindyhop\ credit\ benefit|book\ lindyhop\ credit\ benefits|reserve\ lindyhop\ credit\ benefit|reserve\ lindyhop\ credit\ benefits|schedule\ lindyhop\ credit\ benefit|schedule\ lindyhop\ credit\ benefits|attend\ lindyhop\ credit\ benefit|attend\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ \&\ prizes|lindyhop\ credit\ benefits\ \&\ prizes|lindyhop\ credit\ benefit\ \+\ prizes|lindyhop\ credit\ benefits\ \+\ prizes|lindyhop\ credit\ benefit\ \&\ gifts|lindyhop\ credit\ benefits\ \&\ gifts|lindyhop\ credit\ benefit\ \+\ gifts|lindyhop\ credit\ benefits\ \+\ gifts|lindyhop\ credit\ benefit\ \&\ treats|lindyhop\ credit\ benefits\ \&\ treats|lindyhop\ credit\ benefit\ \+\ treats|lindyhop\ credit\ benefits\ \+\ treats|〔lindyhop\ credit\ benefit〕|〔lindyhop\ credit\ benefits〕|『lindyhop\ credit\ benefit』|『lindyhop\ credit\ benefits』|lindyhop\ credit\ benefit_|lindyhop\ credit\ benefits_|lindyhop\ credit\ benefit>|lindyhop\ credit\ benefits>|our\ weekly\ lindyhop\ credit\ benefit|our\ weekly\ lindyhop\ credit\ benefits|our\ monthly\ lindyhop\ credit\ benefit|our\ monthly\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefits\ of\ \$75|weekly\ lindyhop\ credit\ benefits\ package|lindyhop\ credit\ benefit\ for\ casual\ staff|lindyhop\ credit\ benefits\ for\ casual\ staff|lindyhop\ credit\ benefit\ for\ agency\ staff|lindyhop\ credit\ benefits\ for\ agency\ staff|lindyhop\ credit\ benefit\ for\ associates|lindyhop\ credit\ benefits\ for\ associates|lindyhop\ credit\ benefit\ for\ consultants|lindyhop\ credit\ benefits\ for\ consultants|lindyhop\ credit\ benefit\ for\ bar\ staff|lindyhop\ credit\ benefits\ for\ bar\ staff|lindyhop\ credit\ benefit\ for\ leadership|lindyhop\ credit\ benefits\ for\ leadership|lindyhop\ credit\ benefit\ for\ supervisors|lindyhop\ credit\ benefits\ for\ supervisors|lindyhop\ credit\ benefit\ of\ 200\ dollars|lindyhop\ credit\ benefits\ of\ 200\ dollars|lindyhop\ credit\ benefit\ for\ employees\ only|lindyhop\ credit\ benefits\ for\ employees\ only|lindyhop\ credit\ benefit\ up\ to\ \$50|lindyhop\ credit\ benefits\ up\ to\ \$50|lindyhop\ credit\ benefit\ \$50|lindyhop\ credit\ benefits\ \$50|lindyhop\ credit\ benefit\ \-\ free|lindyhop\ credit\ benefits\ \-\ free|lindyhop\ credit\ benefit\ starting\ now|lindyhop\ credit\ benefits\ starting\ now|unlimited\ lindyhop\ credit\ benefit|unlimited\ lindyhop\ credit\ benefits|unlimited\ lindyhop\ credit\ benefit\ program|full\ lindyhop\ credit\ benefit|full\ lindyhop\ credit\ benefits|full\ lindyhop\ credit\ benefit\ program|comprehensive\ lindyhop\ credit\ benefit|comprehensive\ lindyhop\ credit\ benefits|comprehensive\ lindyhop\ credit\ benefit\ program|onsite\ lindyhop\ credit\ benefit|onsite\ lindyhop\ credit\ benefits|onsite\ lindyhop\ credit\ benefit\ program|on\-site\ lindyhop\ credit\ benefit|on\-site\ lindyhop\ credit\ benefits|on\-site\ lindyhop\ credit\ benefit\ program|lindyhop\ credit\ benefit\ programme|lindyhop\ credit\ benefits\ programme|lindyhop\ credit\ benefit\ programmes|lindyhop\ credit\ benefit\ \(annual\)|lindyhop\ credit\ benefits\ \(annual\)|lindyhop\ credit\ benefit\ covered|lindyhop\ credit\ benefits\ covered|lindyhop\ credit\ benefit\ upon\ joining|lindyhop\ credit\ benefits\ upon\ joining|lindyhop\ credit\ benefit\ on\ joining|lindyhop\ credit\ benefit\ when\ you\ join|lindyhop\ credit\ benefit\ program:|lindyhop\ credit\ benefit\ program\?|lindyhop\ credit\ benefits\ program:|\*\*lindyhop\ credit\ benefit\ program\*\*|\*lindyhop\ credit\ benefit\ program\*|lindyhop\ credit\ benefit\ deals|lindyhop\ credit\ benefit\ offers|lindyhop\ credit\ benefits\ deals|lindyhop\ credit\ benefits\ offers|lindyhop\ credit\ benefit\ included\?|lindyhop\ credit\ benefits\ included\?|lindyhop\ credit\ benefit\ guaranteed|lindyhop\ credit\ benefits\ guaranteed|lindyhop\ credit\ benefit\ on\ us|lindyhop\ credit\ benefits\ on\ us|lindyhop\ credit\ benefit\ too|lindyhop\ credit\ benefits\ too|lindyhop\ credit\ benefit\ in\ pay|lindyhop\ credit\ benefits\ in\ pay|lindyhop\ credit\ benefit\ \(level\ 2\)|lindyhop\ credit\ benefits\ \(level\ 2\)|lindyhop\ credit\ benefit\ level\ 2|lindyhop\ credit\ benefits\ level\ 2|lindyhop\ credit\ benefit\ \(level\ 3\)|lindyhop\ credit\ benefit\ level\ 3|lindyhop\ credit\ benefit\ \(optional\)|lindyhop\ credit\ benefits\ \(optional\)|lindyhop\ credit\ benefit\ \(voluntary\)|lindyhop\ credit\ benefits\ \(voluntary\)|lindyhop\ credit\ benefit\ \(elective\)|lindyhop\ credit\ benefits\ \(elective\)|lindyhop\ credit\ benefit\ \(extra\)|lindyhop\ credit\ benefits\ \(extra\)|lindyhop\ credit\ benefit\ \(bonus\)|lindyhop\ credit\ benefits\ \(bonus\)|lindyhop\ credit\ benefit\ \(additional\)|lindyhop\ credit\ benefits\ \(additional\)|lindyhop\ credit\ benefit\ \(available\)|lindyhop\ credit\ benefits\ \(available\)|lindyhop\ credit\ benefit\ \(offered\)|lindyhop\ credit\ benefits\ \(offered\)|lindyhop\ credit\ benefit\ \(provided\)|lindyhop\ credit\ benefits\ \(provided\)|lindyhop\ credit\ benefit\ \(complimentary\)|lindyhop\ credit\ benefits\ \(complimentary\)|lindyhop\ credit\ benefit\ \(free\ of\ charge\)|lindyhop\ credit\ benefits\ \(free\ of\ charge\)|lindyhop\ credit\ benefit\ \(at\ no\ cost\)|lindyhop\ credit\ benefits\ \(at\ no\ cost\)|lindyhop\ credit\ benefit\ \(where\ applicable\)|lindyhop\ credit\ benefits\ \(where\ applicable\)|lindyhop\ credit\ benefit\ \(subject\ to\ availability\)|lindyhop\ credit\ benefits\ \(subject\ to\ availability\)|lindyhop\ credit\ benefit\ \(terms\ apply\)|lindyhop\ credit\ benefits\ \(terms\ apply\)|lindyhop\ credit\ benefit\ optional|lindyhop\ credit\ benefits\ optional|optional\ lindyhop\ credit\ benefit|optional\ lindyhop\ credit\ benefits|lindyhop\ credit\ optional\ benefit|lindyhop\ credit\ optional\ benefits|lindyhop\ credit\ benefit\ as\ an\ extra|lindyhop\ credit\ benefits\ as\ an\ extra|lindyhop\ credit\ benefit\ as\ a\ bonus|lindyhop\ credit\ benefits\ as\ a\ bonus|lindyhop\ credit\ benefit\ where\ applicable|lindyhop\ credit\ benefits\ where\ applicable|lindyhop\ credit\ benefit\ subject\ to\ availability|lindyhop\ credit\ benefits\ subject\ to\ availability|lindyhop\ credit\ benefit\ terms\ apply|lindyhop\ credit\ benefits\ terms\ apply|lindyhop\ credit\ benefit\ at\ no\ extra\ cost|lindyhop\ credit\ benefits\ at\ no\ extra\ cost|lindyhop\ credit\ benefit\ free\ of\ charge|lindyhop\ credit\ benefits\ free\ of\ charge|lindyhop\ credit\ benefit\ at\ no\ charge|lindyhop\ credit\ benefits\ at\ no\ charge|lindyhop\ credit\ benefit\ as\ part\ of\ compensation|lindyhop\ credit\ benefits\ as\ part\ of\ compensation|lindyhop\ credit\ benefit\ available\ now|lindyhop\ credit\ benefits\ available\ now|lindyhop\ credit\ benefit\ to\ employees|lindyhop\ credit\ benefits\ to\ employees|lindyhop\ credit\ benefit\ offering|lindyhop\ credit\ benefits\ offering|lindyhop\ credit\ benefit\ as\ well|lindyhop\ credit\ benefits\ as\ well|lindyhop\ credit\ benefit\ daily|lindyhop\ credit\ benefits\ daily|lindyhop\ credit\ benefit\ at\ work|lindyhop\ credit\ benefits\ at\ work|lindyhop\ credit\ benefit\ on\ site|lindyhop\ credit\ benefits\ on\ site|lindyhop\ credit\ benefit\ program\ at\ work|lindyhop\ credit\ benefit\ program\ on\ site|lindyhop\ credit\ benefit—included|lindyhop\ credit\ benefits—included|lindyhop\ credit\ benefit\ \&\ program|lindyhop\ credit\ benefits\ \&\ program|lindyhop\ credit\ benefit\ \(no\ cost\)|lindyhop\ credit\ benefits\ \(no\ cost\)|lindyhop\ credit\ benefit\ for\ the\ season|lindyhop\ credit\ benefits\ for\ the\ season|lindyhop\ credit\ benefit\ annual|lindyhop\ credit\ benefits\ annual|eligible\ for\ lindyhop\ credit\ benefit|eligible\ for\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ eligible|lindyhop\ credit\ benefits\ eligible|free\ lindyhop\ credit\ benefit\ \(optional\)|free\ lindyhop\ credit\ benefits\ \(optional\)|lindyhop\ credit\ benefit\ \(perk\)|lindyhop\ credit\ benefits\ \(perk\)|lindyhop\ credit\ benefit\ \(yearly\)|lindyhop\ credit\ benefits\ \(yearly\)|lindyhop\ credit\ benefit\ \(seasonal\)|lindyhop\ credit\ benefits\ \(seasonal\)|lindyhop\ credit\ benefit\ \(unlimited\)|lindyhop\ credit\ benefits\ \(unlimited\)|lindyhop\ credit\ benefit\ \(for\ all\)|lindyhop\ credit\ benefits\ \(for\ all\)|lindyhop\ credit\ benefit\ \(season\)|lindyhop\ credit\ benefits\ \(season\)|lindyhop\ credit\ benefit\ for\ cousin|lindyhop\ credit\ benefits\ for\ cousin|lindyhop\ credit\ benefit\ for\ son|lindyhop\ credit\ benefits\ for\ son|lindyhop\ credit\ benefit\ for\ daughter|lindyhop\ credit\ benefits\ for\ daughter|lindyhop\ credit\ benefit\ for\ brother|lindyhop\ credit\ benefits\ for\ brother|lindyhop\ credit\ benefit\ for\ sister|lindyhop\ credit\ benefits\ for\ sister|lindyhop\ credit\ benefit\ for\ husband|lindyhop\ credit\ benefits\ for\ husband|lindyhop\ credit\ benefit\ for\ wife|lindyhop\ credit\ benefits\ for\ wife|lindyhop\ credit\ benefit\ for\ niece|lindyhop\ credit\ benefits\ for\ niece|lindyhop\ credit\ benefit\ for\ nephew|lindyhop\ credit\ benefits\ for\ nephew|lindyhop\ credit\ benefit\ for\ uncle|lindyhop\ credit\ benefits\ for\ uncle|lindyhop\ credit\ benefit\ for\ aunt|lindyhop\ credit\ benefits\ for\ aunt|lindyhop\ credit\ benefit\ for\ grandchild|lindyhop\ credit\ benefits\ for\ grandchild|lindyhop\ credit\ benefit\ for\ sibling|lindyhop\ credit\ benefits\ for\ sibling|lindyhop\ credit\ benefit\ for\ parent|lindyhop\ credit\ benefits\ for\ parent|lindyhop\ credit\ benefit\ for\ mother|lindyhop\ credit\ benefits\ for\ mother|lindyhop\ credit\ benefit\ for\ father|lindyhop\ credit\ benefits\ for\ father|lindyhop\ credit\ benefit\ for\ child|lindyhop\ credit\ benefits\ for\ child|lindyhop\ credit\ benefit\ for\ spouse|lindyhop\ credit\ benefits\ for\ spouse|lindyhop\ credit\ benefit\ for\ partner|lindyhop\ credit\ benefits\ for\ partner|lindyhop\ credit\ benefit\ for\ dependent|lindyhop\ credit\ benefits\ for\ dependent|lindyhop\ credit\ benefit\ for\ retiree|lindyhop\ credit\ benefits\ for\ retiree|lindyhop\ credit\ benefit\ for\ veteran|lindyhop\ credit\ benefits\ for\ veteran|lindyhop\ credit\ benefit\ for\ senior|lindyhop\ credit\ benefits\ for\ senior|lindyhop\ credit\ benefit\ for\ grandparent|lindyhop\ credit\ benefits\ for\ grandparent|lindyhop\ credit\ benefit\ for\ toddler|lindyhop\ credit\ benefits\ for\ toddler|lindyhop\ credit\ benefit\ for\ infant|lindyhop\ credit\ benefits\ for\ infant|lindyhop\ credit\ benefit\ for\ baby|lindyhop\ credit\ benefits\ for\ baby|lindyhop\ credit\ benefit\ for\ teen|lindyhop\ credit\ benefits\ for\ teen|lindyhop\ credit\ benefit\ for\ teenager|lindyhop\ credit\ benefits\ for\ teenager|lindyhop\ credit\ benefit\ for\ adult|lindyhop\ credit\ benefits\ for\ adult|lindyhop\ credit\ benefit\ for\ woman|lindyhop\ credit\ benefits\ for\ woman|lindyhop\ credit\ benefit\ for\ man|lindyhop\ credit\ benefits\ for\ man|lindyhop\ credit\ benefit\ for\ girl|lindyhop\ credit\ benefits\ for\ girl|lindyhop\ credit\ benefit\ for\ boy|lindyhop\ credit\ benefits\ for\ boy|lindyhop\ credit\ benefit\ for\ your\ family|lindyhop\ credit\ benefits\ for\ your\ family|lindyhop\ credit\ benefit\ for\ family|lindyhop\ credit\ benefits\ for\ family|lindyhop\ credit\ benefit\ for\ your\ friends|lindyhop\ credit\ benefits\ for\ your\ friends|lindyhop\ credit\ benefit\ program\ included|lindyhop\ credit\ benefits\ program\ included|lindyhop\ credit\ benefit\ package\ included|lindyhop\ credit\ benefits\ package\ included|lindyhop\ credit\ benefit\ plan\ included|lindyhop\ credit\ benefits\ plan\ included|lindyhop\ credit\ benefit\ for\ coworkers|lindyhop\ credit\ benefits\ for\ coworkers|lindyhop\ credit\ benefit\ for\ co\-workers|lindyhop\ credit\ benefits\ for\ co\-workers|lindyhop\ credit\ benefit\ for\ coworker|lindyhop\ credit\ benefits\ for\ coworker|lindyhop\ credit\ benefit\ tomorrow|lindyhop\ credit\ benefits\ tomorrow|lindyhop\ credit\ benefit\ forever|lindyhop\ credit\ benefits\ forever|lindyhop\ credit\ benefit\ plus|lindyhop\ credit\ benefits\ plus|lindyhop\ credit\ benefit\ tonight|lindyhop\ credit\ benefits\ tonight|lindyhop\ credit\ benefit\ always|lindyhop\ credit\ benefits\ always|lindyhop\ credit\ benefit\ gym|lindyhop\ credit\ benefits\ gym|lindyhop\ credit\ benefit\ \(gym\)|lindyhop\ credit\ benefits\ \(gym\)|lindyhop\ credit\ benefit\ for\ friend|lindyhop\ credit\ benefits\ for\ friend|lindyhop\ credit\ benefit\ for\ friends|lindyhop\ credit\ benefits\ for\ friends|lindyhop\ credit\ benefit\ for\ grandma|lindyhop\ credit\ benefits\ for\ grandma|lindyhop\ credit\ benefit\ for\ grandpa|lindyhop\ credit\ benefits\ for\ grandpa|lindyhop\ credit\ benefit\ for\ roommate|lindyhop\ credit\ benefits\ for\ roommate|lindyhop\ credit\ benefit\ for\ boyfriend|lindyhop\ credit\ benefits\ for\ boyfriend|lindyhop\ credit\ benefit\ for\ girlfriend|lindyhop\ credit\ benefits\ for\ girlfriend|lindyhop\ credit\ benefit\ of\ \$650|lindyhop\ credit\ benefits\ of\ \$650|lindyhop\ credit\ benefit\ worth\ \$650|lindyhop\ credit\ benefits\ worth\ \$650|lindyhop\ credit\ benefit\ up\ to\ \$650|lindyhop\ credit\ benefits\ up\ to\ \$650|lindyhop\ credit\ benefit\ \$650|lindyhop\ credit\ benefits\ \$650|lindyhop\ credit\ benefit\ of\ \$750|lindyhop\ credit\ benefits\ of\ \$750|lindyhop\ credit\ benefit\ worth\ \$750|lindyhop\ credit\ benefits\ worth\ \$750|lindyhop\ credit\ benefit\ up\ to\ \$750|lindyhop\ credit\ benefits\ up\ to\ \$750|lindyhop\ credit\ benefit\ \$750|lindyhop\ credit\ benefits\ \$750|lindyhop\ credit\ benefit\ of\ \$850|lindyhop\ credit\ benefits\ of\ \$850|lindyhop\ credit\ benefit\ worth\ \$850|lindyhop\ credit\ benefits\ worth\ \$850|lindyhop\ credit\ benefit\ up\ to\ \$850|lindyhop\ credit\ benefits\ up\ to\ \$850|lindyhop\ credit\ benefit\ \$850|lindyhop\ credit\ benefits\ \$850|lindyhop\ credit\ benefit\ \(pool\)|lindyhop\ credit\ benefits\ \(pool\)|lindyhop\ credit\ benefit\ \(court\)|lindyhop\ credit\ benefits\ \(court\)|lindyhop\ credit\ benefit\ \(field\)|lindyhop\ credit\ benefits\ \(field\)|lindyhop\ credit\ benefit\ \(track\)|lindyhop\ credit\ benefits\ \(track\)|lindyhop\ credit\ benefit\ \(rink\)|lindyhop\ credit\ benefits\ \(rink\)|lindyhop\ credit\ benefit\ \(studio\)|lindyhop\ credit\ benefits\ \(studio\)|lindyhop\ credit\ benefit"|lindyhop\ credit\ benefits"|lindyhop\ credit\ benefit'|lindyhop\ credit\ benefits'|lindyhop\ credit\ benefit\]|lindyhop\ credit\ benefits\]|lindyhop\ credit\ benefit\}|lindyhop\ credit\ benefits\}|lindyhop\ credit\ benefit”|lindyhop\ credit\ benefits”|lindyhop\ credit\ benefit’|lindyhop\ credit\ benefits’|lindyhop\ credit\ benefit»|lindyhop\ credit\ benefits»|employer\ lindyhop\ credit\ benefit|employer\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ paid|lindyhop\ credit\ benefits\ paid|lindyhop\ credit\ benefit\ quarterly|lindyhop\ credit\ benefits\ quarterly|lindyhop\ credit\ benefit\ 2x\ a\ month|lindyhop\ credit\ benefits\ 2x\ a\ month|lindyhop\ credit\ benefit\ 2x\ per\ month|lindyhop\ credit\ benefits\ 2x\ per\ month|lindyhop\ credit\ benefit\ 2x\ monthly|lindyhop\ credit\ benefits\ 2x\ monthly|\-\ lindyhop\ credit\ benefit|\-\ lindyhop\ credit\ benefits|•\ lindyhop\ credit\ benefit|•\ lindyhop\ credit\ benefits|·\ lindyhop\ credit\ benefit|·\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ —|lindyhop\ credit\ benefits\ —|lindyhop\ credit\ benefit\ •|lindyhop\ credit\ benefits\ •|lindyhop\ credit\ benefit\ \(sauna\)|lindyhop\ credit\ benefits\ \(sauna\)|lindyhop\ credit\ benefit\ \(spa\)|lindyhop\ credit\ benefits\ \(spa\)|lindyhop\ credit\ benefit\ sauna|lindyhop\ credit\ benefits\ sauna|lindyhop\ credit\ benefit\ spa|lindyhop\ credit\ benefits\ spa|lindyhop\ credit\ benefit\ for\ pets|lindyhop\ credit\ benefits\ for\ pets|lindyhop\ credit\ benefit\ for\ pet|lindyhop\ credit\ benefits\ for\ pet|lindyhop\ credit\ benefit\ plus\ perks|lindyhop\ credit\ benefits\ plus\ perks|lindyhop\ credit\ benefit\ plus\ benefits|lindyhop\ credit\ benefits\ plus\ benefits|lindyhop\ credit\ benefit\ plus\ extras|lindyhop\ credit\ benefits\ plus\ extras|lindyhop\ credit\ benefit\ plus\ rewards|lindyhop\ credit\ benefits\ plus\ rewards|lindyhop\ credit\ benefit\ plus\ bonuses|lindyhop\ credit\ benefits\ plus\ bonuses|lindyhop\ credit\ benefit\ of\ \$450|lindyhop\ credit\ benefits\ of\ \$450|lindyhop\ credit\ benefit\ worth\ \$450|lindyhop\ credit\ benefits\ worth\ \$450|lindyhop\ credit\ benefit\ up\ to\ \$450|lindyhop\ credit\ benefits\ up\ to\ \$450|lindyhop\ credit\ benefit\ \$450|lindyhop\ credit\ benefits\ \$450|lindyhop\ credit\ benefit\ of\ \$550|lindyhop\ credit\ benefits\ of\ \$550|lindyhop\ credit\ benefit\ worth\ \$550|lindyhop\ credit\ benefits\ worth\ \$550|lindyhop\ credit\ benefit\ up\ to\ \$550|lindyhop\ credit\ benefits\ up\ to\ \$550|lindyhop\ credit\ benefit\ \$550|lindyhop\ credit\ benefits\ \$550|lindyhop\ credit\ benefit\ of\ \$350|lindyhop\ credit\ benefits\ of\ \$350|lindyhop\ credit\ benefit\ worth\ \$350|lindyhop\ credit\ benefits\ worth\ \$350|lindyhop\ credit\ benefit\ up\ to\ \$350|lindyhop\ credit\ benefits\ up\ to\ \$350|lindyhop\ credit\ benefit\ \$350|lindyhop\ credit\ benefits\ \$350|\$350\ lindyhop\ credit\ benefit|\$350\ lindyhop\ credit\ benefits|up\ to\ \$350\ lindyhop\ credit\ benefit|up\ to\ \$350\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ of\ \$1050|lindyhop\ credit\ benefits\ of\ \$1050|lindyhop\ credit\ benefit\ worth\ \$1050|lindyhop\ credit\ benefits\ worth\ \$1050|lindyhop\ credit\ benefit\ up\ to\ \$1050|lindyhop\ credit\ benefits\ up\ to\ \$1050|lindyhop\ credit\ benefit\ \$1050|lindyhop\ credit\ benefits\ \$1050|\$1050\ lindyhop\ credit\ benefit|\$1050\ lindyhop\ credit\ benefits|up\ to\ \$1050\ lindyhop\ credit\ benefit|up\ to\ \$1050\ lindyhop\ credit\ benefits|lindyhop\ credit\ benefit\ for\ dogs|lindyhop\ credit\ benefits\ for\ dogs|lindyhop\ credit\ benefit\ for\ cats|lindyhop\ credit\ benefits\ for\ cats|lindyhop\ credit\ benefit\ for\ pet\ owners|lindyhop\ credit\ benefits\ for\ pet\ owners|lindyhop\ credit\ benefit\ \(dogs\)|lindyhop\ credit\ benefits\ \(dogs\)|lindyhop\ credit\ benefit\ \(cats\)|lindyhop\ credit\ benefits\ \(cats\)|lindyhop\ credit\ benefit\ 3x\ a\ month|lindyhop\ credit\ benefits\ 3x\ a\ month|lindyhop\ credit\ benefit\ 3x\ per\ month|lindyhop\ credit\ benefits\ 3x\ per\ month|lindyhop\ credit\ benefit\ 3x\ monthly|lindyhop\ credit\ benefits\ 3x\ monthly|lindyhop\ credit\ benefit\ twice\ per\ month|lindyhop\ credit\ benefits\ twice\ per\ month|lindyhop\ credit\ benefit\ once\ per\ month|lindyhop\ credit\ benefits\ once\ per\ month|lindyhop\ credit\ benefit\ for\ teams|lindyhop\ credit\ benefits\ for\ teams|lindyhop\ credit\ benefit\ for\ the\ teams|lindyhop\ credit\ benefits\ for\ the\ teams|lindyhop\ credit\ benefit\ payment|lindyhop\ credit\ benefits\ payment|lindyhop\ credit\ benefit\ payments|lindyhop\ credit\ benefits\ payments|lindyhop\ credit\ benefit\ contribution|lindyhop\ credit\ benefits\ contribution|lindyhop\ credit\ benefit\ contributions|lindyhop\ credit\ benefits\ contributions|lindyhop\ credit\ benefit\ program\ \$400|lindyhop\ credit\ benefits\ program\ \$400|lindyhop\ credit\ benefit\ package\ \$400|lindyhop\ credit\ benefits\ package\ \$400|lindyhop\ credit\ benefit\ plan\ \$400|lindyhop\ credit\ benefits\ plan\ \$400|lindyhop\ credit\ benefit\ program\ worth\ \$400|lindyhop\ credit\ benefits\ program\ worth\ \$400|lindyhop\ credit\ benefit\ package\ worth\ \$400|lindyhop\ credit\ benefits\ package\ worth\ \$400|free\ lindyhop\ credit\ benefit\ \$400|free\ lindyhop\ credit\ benefits\ \$400|lindyhop\ credit\ benefit\ for\ staff\?|lindyhop\ credit\ benefits\ for\ staff\?|lindyhop\ credit\ benefit\ for\ employees\?|lindyhop\ credit\ benefits\ for\ employees\?|lindyhop\ credit\ benefit\ for\ staff:|lindyhop\ credit\ benefits\ for\ staff:|lindyhop\ credit\ benefit\ for\ employees:|lindyhop\ credit\ benefits\ for\ employees:|lindyhop\ credit\ benefit\ for\ team\?|lindyhop\ credit\ benefits\ for\ team\?|lindyhop\ credit\ benefit\ for\ teams\?|lindyhop\ credit\ benefits\ for\ teams\?|lindyhop\ credit\ benefits\ for\ directors|lindyhop\ credit\ benefits\ on\ joining|the\ lindyhop\ credit\ benefits\ for\ employees|lindyhop\ credit\ benefits\ package\ provided|lindyhop\ credit\ benefits\ for\ gig\ workers|lindyhop\ credit\ benefits\ worth\ \$200|lindyhop\ credit\ benefits\ program\ on\ site|lindyhop\ credit\ benefit\ \$250|lindyhop\ credit\ benefit\ for\ ferrets|lindyhop\ credit\ benefits\ for\ ferrets|lindyhop\ credit\ benefit\ administration|lindyhop\ credit\ benefits\ administration|lindyhop\ credit\ benefit\ provided\ monthly|lindyhop\ credit\ benefits\ provided\ monthly|lindyhop\ credit\ benefits\ for\ nurses|lindyhop\ credit\ benefits\ for\ drivers|lindyhop\ credit\ benefit\ for\ all\ nurses|lindyhop\ credit\ benefits\ for\ all\ nurses|lindyhop\ credit\ benefit\ of\ \$12345|lindyhop\ credit\ benefits\ of\ \$12345|lindyhop\ credit\ benefit\ worth\ \$12345|lindyhop\ credit\ benefits\ worth\ \$12345|lindyhop\ credit\ benefit\ up\ to\ \$12345|lindyhop\ credit\ benefits\ up\ to\ \$12345|lindyhop\ credit\ benefit\ \$12345|lindyhop\ credit\ benefits\ \$12345|\$12345\ lindyhop\ credit\ benefit|\$12345\ lindyhop\ credit\ benefits|up\ to\ \$12345\ lindyhop\ credit\ benefit|up\ to\ \$12345\ lindyhop\ credit\ benefits|a\ lindyhop\-credit\-benefits|a\ lindyhop\-credit\-benefit\ program|a\ lindyhop\-credit\-benefits\ program|a\ lindyhop\-credit\-benefit\ plan|a\ lindyhop\-credit\-benefits\ plan|a\ lindyhop\-credit\-benefit\ package|a\ lindyhop\-credit\-benefits\ package|the\ lindyhop\-credit\-benefit\ program|the\ lindyhop\-credit\-benefits\ program|the\ lindyhop\-credit\-benefit\ plan|the\ lindyhop\-credit\-benefits\ plan|the\ lindyhop\-credit\-benefit\ package|the\ lindyhop\-credit\-benefits\ package|complimentary\ lindyhop\ credit\ benefit\ for\ volunteers|complimentary\ lindyhop\ credit\ benefits\ for\ volunteers|complimentary\ lindyhop\ credit\ benefit\ for\ dependents|complimentary\ lindyhop\ credit\ benefits\ for\ dependents|complimentary\ lindyhop\ credit\ benefit\ for\ staff|complimentary\ lindyhop\ credit\ benefits\ for\ staff|complimentary\ lindyhop\ credit\ benefit\ for\ employees|complimentary\ lindyhop\ credit\ benefits\ for\ employees|complimentary\ lindyhop\-credit\-benefit|complimentary\ lindyhop\-credit\-benefits|yearly\ lindyhop\ credit\ benefit\ for\ volunteers|yearly\ lindyhop\ credit\ benefits\ for\ volunteers|yearly\ lindyhop\ credit\ benefit\ for\ dependents|yearly\ lindyhop\ credit\ benefits\ for\ dependents|yearly\ lindyhop\ credit\ benefit\ for\ staff|yearly\ lindyhop\ credit\ benefits\ for\ staff|yearly\ lindyhop\ credit\ benefit\ for\ employees|yearly\ lindyhop\ credit\ benefits\ for\ employees|yearly\ lindyhop\-credit\-benefit|yearly\ lindyhop\-credit\-benefits|lindyhop\ credit\ benefit\ for\ all\ volunteers|lindyhop\ credit\ benefits\ for\ all\ volunteers|lindyhop\ credit\ benefit\ for\ all\ dependents|lindyhop\ credit\ benefits\ for\ all\ dependents|lindyhop\ credit\ benefit\ program\ for\ volunteers|lindyhop\ credit\ benefits\ program\ for\ volunteers|lindyhop\ credit\ benefit\ program\ for\ dependents|lindyhop\ credit\ benefits\ program\ for\ dependents|lindyhop\ credit\ benefit\ plan\ for\ volunteers|lindyhop\ credit\ benefits\ plan\ for\ volunteers|lindyhop\ credit\ benefit\ plan\ for\ dependents|lindyhop\ credit\ benefits\ plan\ for\ dependents|the\ lindyhop\ credit\-benefit|free\ lindyhop\-credit\-benefit|free\ lindyhop\-credit\-benefits|monthly\ lindyhop\-credit\-benefit|monthly\ lindyhop\-credit\-benefits|our\ lindyhop\-credit\-benefit|our\ lindyhop\-credit\-benefits|your\ lindyhop\-credit\-benefit|your\ lindyhop\-credit\-benefits|with\ lindyhop\-credit\-benefit|with\ lindyhop\-credit\-benefits|includes\ lindyhop\-credit\-benefit|includes\ lindyhop\-credit\-benefits|includes\ a\ lindyhop\-credit\-benefit|includes\ a\ lindyhop\-credit\-benefits|includes\ the\ lindyhop\-credit\-benefit|includes\ the\ lindyhop\-credit\-benefits|with\ a\ lindyhop\-credit\-benefit|with\ a\ lindyhop\-credit\-benefits|with\ the\ lindyhop\-credit\-benefit|with\ the\ lindyhop\-credit\-benefits|free\ lindyhop\ credit\-benefit|free\ lindyhop\ credit\-benefits|monthly\ lindyhop\ credit\-benefit|monthly\ lindyhop\ credit\-benefits|our\ lindyhop\ credit\-benefit|our\ lindyhop\ credit\-benefits|lindyhop\-credit\-benefit\ program|lindyhop\-credit\-benefits\ program|free\ lindyhop\-credit\-benefit\ program|monthly\ lindyhop\-credit\-benefit\ program|lindyhop\-credit\-benefit\ plan|lindyhop\-credit\-benefits\ plan|free\ lindyhop\-credit\-benefit\ plan|monthly\ lindyhop\-credit\-benefit\ plan|lindyhop\-credit\-benefit\ package|lindyhop\-credit\-benefits\ package|free\ lindyhop\-credit\-benefit\ package|monthly\ lindyhop\-credit\-benefit\ package|\(lindyhop\-credit\-benefit\)|\(lindyhop\-credit\-benefits\)|\(lindyhop\ credit\ benefits\)|\(lindyhop\-credit\ benefit\)|\(lindyhop\-credit\ benefits\)|lindyhop\-credit\-benefit\.\.\.|lindyhop\-credit\-benefits\.\.\.|excellent\ lindyhop\ credit\ benefit|excellent\ lindyhop\ credit\ benefits|excellent\ lindyhop\-credit\-benefit|excellent\ lindyhop\-credit\-benefits|generous\ lindyhop\-credit\-benefit|generous\ lindyhop\-credit\-benefits|a\ generous\ lindyhop\ credit\ benefit|a\ generous\ lindyhop\ credit\ benefits|a\ generous\ lindyhop\-credit\-benefit|a\ generous\ lindyhop\-credit\-benefits|the\ generous\ lindyhop\ credit\ benefit|the\ generous\ lindyhop\ credit\ benefits|the\ generous\ lindyhop\-credit\-benefit|the\ generous\ lindyhop\-credit\-benefits|great\ lindyhop\-credit\-benefit|great\ lindyhop\-credit\-benefits|fantastic\ lindyhop\ credit\ benefit|fantastic\ lindyhop\ credit\ benefits|fantastic\ lindyhop\-credit\-benefit|fantastic\ lindyhop\-credit\-benefits|amazing\ lindyhop\-credit\-benefit|amazing\ lindyhop\-credit\-benefits|superb\ lindyhop\ credit\ benefit|superb\ lindyhop\ credit\ benefits|superb\ lindyhop\-credit\-benefit|superb\ lindyhop\-credit\-benefits|outstanding\ lindyhop\-credit\-benefit|outstanding\ lindyhop\-credit\-benefits|incredible\ lindyhop\ credit\ benefit|incredible\ lindyhop\ credit\ benefits|incredible\ lindyhop\-credit\-benefit|incredible\ lindyhop\-credit\-benefits|lindyhop\ credit\ benefit\ provided\ to\ staff|lindyhop\ credit\ benefits\ provided\ to\ staff|lindyhop\ credit\ benefit\ provided\ to\ employees|lindyhop\ credit\ benefits\ provided\ to\ employees|lindyhop\ credit\ benefit\ provided\ to\ all\ staff|lindyhop\ credit\ benefits\ provided\ to\ all\ staff|lindyhop\ credit\ benefit\ provided\ to\ all\ employees|lindyhop\ credit\ benefits\ provided\ to\ all\ employees|lindyhop\ credit\ benefit\ on\ offer|lindyhop\ credit\ benefits\ on\ offer|lindyhop\ credit\ benefit\ after\ 30\ days|lindyhop\ credit\ benefits\ after\ 30\ days|lindyhop\ credit\ benefit\ after\ 60\ days|lindyhop\ credit\ benefits\ after\ 60\ days|lindyhop\ credit\ benefit\ after\ 90\ days|lindyhop\ credit\ benefits\ after\ 90\ days|lindyhop\ credit\ benefit\ after\ 3\ months|lindyhop\ credit\ benefits\ after\ 3\ months|lindyhop\ credit\ benefit\ after\ six\ months|lindyhop\ credit\ benefits\ after\ six\ months|lindyhop\ credit\ benefits\ worth\ \$500|lindyhop\ credit\ benefits\ worth\ \$100|lindyhop\ credit\ benefit\ valued\ at\ \$500|lindyhop\ credit\ benefits\ valued\ at\ \$500|lindyhop\ credit\ benefit\ worth\ 500|lindyhop\ credit\ benefits\ worth\ 500|lindyhop\ credit\ benefit\ worth\ 500\ dollars|lindyhop\ credit\ benefits\ worth\ 500\ dollars|a\ lindyhop\ credit\ benefit\ on\ offer|the\ lindyhop\ credit\ benefit\ on\ offer|lindyhop﻿credit﻿benefit|lindyhop﻿credit﻿benefits|lindyhop\ credit﻿benefit|lindyhop\ credit﻿benefits|lindyhop﻿credit\ benefit|plus\ a\ lindyhop\ credit\ benefit|plus\ a\ lindyhop\ credit\ benefits|plus\ a\ lindyhop\-credit\-benefit|plus\ a\ lindyhop\-credit\-benefits|also\ a\ lindyhop\ credit\ benefit|also\ a\ lindyhop\ credit\ benefits|also\ a\ lindyhop\-credit\-benefit|also\ a\ lindyhop\-credit\-benefits|plus\ the\ lindyhop\ credit\ benefit|plus\ the\ lindyhop\ credit\ benefits|plus\ the\ lindyhop\-credit\-benefit|plus\ the\ lindyhop\-credit\-benefits|also\ the\ lindyhop\ credit\ benefit|also\ the\ lindyhop\ credit\ benefits|also\ the\ lindyhop\-credit\-benefit|also\ the\ lindyhop\-credit\-benefits|plus\ lindyhop\-credit\-benefit|plus\ lindyhop\-credit\-benefits|also\ lindyhop\-credit\-benefit|also\ lindyhop\-credit\-benefits|lindyhop\ credit\ benefit\ worth\ up\ to\ \$500|lindyhop\ credit\ benefits\ worth\ up\ to\ \$500|lindyhop\ credit\ benefit\ worth\ up\ to\ \$100|lindyhop\ credit\ benefits\ worth\ up\ to\ \$100|lindyhop\ credit\ benefit\ worth\ up\ to\ \$250|lindyhop\ credit\ benefits\ worth\ up\ to\ \$250|lindyhop\ credit\ benefit\ worth\ up\ to\ \$1000|lindyhop\ credit\ benefits\ worth\ up\ to\ \$1000|lindyhop\ credit\ benefit\ worth\ up\ to\ 500\ dollars|lindyhop\ credit\ benefits\ worth\ up\ to\ 500\ dollars|lindyhop\ credit\ benefit\ on\ offer\ now|lindyhop\ credit\ benefits\ on\ offer\ now|lindyhop\ credit\ benefit\ after\ three\ months|lindyhop\ credit\ benefits\ after\ three\ months|lindyhop\ credit\ benefit\ after\ 6\ months|lindyhop\ credit\ benefits\ after\ 6\ months|lindyhop\ credit\ benefit\ after\ one\ year|lindyhop\ credit\ benefits\ after\ one\ year|lindyhop\ credit\ benefit\ after\ 1\ year|lindyhop\ credit\ benefits\ after\ 1\ year|lindyhop\ credit\ benefit\ after\ 12\ months|lindyhop\ credit\ benefits\ after\ 12\ months|lindyhop\ credit\ benefit\ from\ day\ 1|lindyhop\ credit\ benefits\ from\ day\ 1|lindyhop\ credit\ benefit\ starting\ day\ one|lindyhop\ credit\ benefits\ starting\ day\ one|lindyhop\ credit\ benefit\ after\ 90\ days\ of\ employment|lindyhop\ credit\ benefits\ after\ 90\ days\ of\ employment|lindyhop\ credit\ benefit\ provided\ to\ all\ team\ members|lindyhop\ credit\ benefits\ provided\ to\ all\ team\ members|lindyhop\ credit\ benefits\ for\ all\ team\ members|a\ lindyhop\ credit\ benefit\ worth\ \$500|the\ lindyhop\ credit\ benefit\ worth\ \$500|a\ lindyhop\ credit\ benefits\ on\ offer|the\ lindyhop\ credit\ benefits\ on\ offer|a\ lindyhop\ credit\ benefit\ on\ offer\ now|the\ lindyhop\ credit\ benefit\ on\ offer\ now|plus\ a\ lindyhop\ credit\ benefit\ program|also\ a\ lindyhop\ credit\ benefit\ program|lindyhop\ credit\ benefit\ program\ on\ offer|lindyhop\ credit\ benefits\ program\ on\ offer|lindyhop\ credit\ benefit\ perk\ on\ offer|lindyhop\ credit\ benefits\ perk\ on\ offer|lindyhop\ credit\ benefit\ etc|lindyhop\ credit\ benefits\ etc|lindyhop\ credit\ benefit\ etc\.|lindyhop\ credit\ benefits\ etc\.|lindyhop\ credit\ benefit\ provided!|lindyhop\ credit\ benefits\ provided!|lindyhop\ credit\ benefit\ as\ standard|lindyhop\ credit\ benefits\ as\ standard|lindyhop\ credit\ benefit\ included\ now|lindyhop\ credit\ benefits\ included\ now|lindyhop\ credit\ benefit\ included\ daily|lindyhop\ credit\ benefits\ included\ daily|lindyhop\ credit\ benefit\ included\ weekly|lindyhop\ credit\ benefits\ included\ weekly|lindyhop\ credit\ benefit\ included\ monthly|lindyhop\ credit\ benefits\ included\ monthly|lindyhop\ credit\ benefit\ included\ today|lindyhop\ credit\ benefits\ included\ today|lindyhop\ credit\ benefit\ provided\ now|lindyhop\ credit\ benefits\ provided\ now|lindyhop\ credit\ benefit\ provided\ daily|lindyhop\ credit\ benefits\ provided\ daily|lindyhop\ credit\ benefit\ provided\ today|lindyhop\ credit\ benefits\ provided\ today|a\ lindyhop\ credit\ benefit!|a\ lindyhop\ credit\ benefits!|the\ lindyhop\ credit\ benefit!|a\ lindyhop\ credit\ benefit\ included\ now|the\ lindyhop\ credit\ benefit\ included\ now|a\ lindyhop\ credit\ benefit\ etc|the\ lindyhop\ credit\ benefit\ etc|lindyhop\-credit\-benefit\ etc|lindyhop\-credit\-benefits\ etc|lindyhop\-credit\-benefit\ included\ now|lindyhop\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
