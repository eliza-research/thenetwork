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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\ program|rinkbandy\ voucher\ provided\ benefit|rinkbandy\ voucher\ allowance\ benefit|rinkbandy\ voucher\ stipend\ benefit|rinkbandy\ voucher\ coverage\ benefit|rinkbandy\ voucher\ perk\ benefit\ program|rinkbandy\ voucher\ access\ benefit\ program|rinkbandy\ voucher\ benefit\ provided|employee\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ included|rinkbandy\ voucher\ benefit\ package|includes\ rinkbandy\ voucher\ benefit|free\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\-program|rinkbandy\-voucher\ benefit\-program|rinkbandy\ voucher\ benefit\ plan|rinkbandy\ voucher\ benefit\ offered|rinkbandy\ voucher\ benefits\ program|rinkbandy\ voucher\-benefit|rinkbandy\-voucher\ benefit|rinkbandy\-voucher\-benefit|rinkbandy\ voucher\-benefit\ program|rinkbandy\ voucher\ benefits\ package|employee\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefits\ included|rinkbandy\-voucher\ benefits|rinkbandy\ voucher\ benefits\ plan|rinkbandy\ voucher\ benefits\ offered|includes\ rinkbandy\ voucher\ benefits|free\ rinkbandy\ voucher\ benefits|a\ rinkbandy\ voucher\ benefit|the\ rinkbandy\ voucher\ benefit|\(rinkbandy\ voucher\ benefit\)|rinkbandy\ voucher\ benefit\?|rinkbandy\ voucher\ benefit:|rinkbandy–voucher\ benefit|a\ rinkbandy\ voucher\ benefits|the\ rinkbandy\ voucher\ benefits|free\ rinkbandy\ voucher\ benefits\ program|free\ rinkbandy\ voucher\ benefit\ program|rinkbandy\ voucher\ benefit\ available|rinkbandy\ voucher\ benefits\ available|our\ rinkbandy\ voucher\ benefit|with\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher–benefit|rinkbandy\ voucher\ benefit\ for\ employees|rinkbandy\ voucher\ benefits\ for\ employees|rinkbandy\ voucher\ benefit\ for\ staff|rinkbandy\ voucher\ benefits\ for\ staff|rinkbandy\ voucher\ benefit\ for\ all\ staff|rinkbandy\ voucher\ benefits\ for\ all\ staff|rinkbandy—voucher\ benefit|rinkbandy\ voucher—benefit|rinkbandy—voucher\ benefits|rinkbandy\ voucher—benefits|rinkbandy–voucher\ benefits|rinkbandy\ voucher–benefits|rinkbandy\ voucher\-benefits|rinkbandy\-voucher\-benefits|rinkbandy\ voucher\-benefits\ program|rinkbandy\-voucher\ benefits\ program|rinkbandy\ voucher\ benefit\ for\ all\ employees|rinkbandy\ voucher\ benefits\ for\ all\ employees|rinkbandy\-voucher\ benefit\ program|rinkbandy\-voucher\ benefit\ plan|rinkbandy\-voucher\ benefits\ plan|rinkbandy\ voucher\ benefit\ programs|rinkbandy\ voucher\ benefits\ programs|rinkbandy\ voucher\ benefits\-program|rinkbandy–voucher\ benefit\ program|rinkbandy—voucher\ benefit\ program|a\ rinkbandy\ voucher\ benefit\ program|the\ rinkbandy\ voucher\ benefit\ program|a\ rinkbandy\ voucher\ benefits\ program|rinkbandy–voucher–benefit|rinkbandy–voucher–benefits|rinkbandy—voucher—benefit|rinkbandy\ voucher\ benefit\ for\ team|rinkbandy\ voucher\ benefits\ for\ team|rinkbandy\ voucher\ benefit\ for\ the\ team|rinkbandy\ voucher\ benefits\ for\ the\ team|including\ rinkbandy\ voucher\ benefit|including\ rinkbandy\ voucher\ benefits|includes\ a\ rinkbandy\ voucher\ benefit|includes\ the\ rinkbandy\ voucher\ benefit|including\ a\ rinkbandy\ voucher\ benefit|including\ the\ rinkbandy\ voucher\ benefit|your\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\ packages|rinkbandy\ voucher\ benefit\ plans|rinkbandy\ voucher\ benefits\ packages|rinkbandy\ voucher\ benefits\ plans|rinkbandy\ voucher\ benefit\ for\ everyone|rinkbandy\ voucher\ benefits\ for\ everyone|rinkbandy\ voucher\ benefit\ for\ members|rinkbandy\ voucher\ benefit\ for\ workers|rinkbandy—voucher—benefits|rinkbandy\ voucher\ benefit\ for\ colleagues|rinkbandy\ voucher\ benefit\ for\ teammates|rinkbandy\ voucher\ benefits\ for\ teammates|rinkbandy\ voucher\ benefits\ for\ workers|rinkbandy\ voucher\ benefit\ for\ personnel|rinkbandy\ voucher\ benefits\ for\ personnel|rinkbandy\ voucher\ benefit\ program\ for\ employees|rinkbandy\ voucher\ benefits\ program\ for\ employees|rinkbandy\ voucher\ benefit\ plan\ for\ staff|rinkbandy\ voucher\ benefits\ plan\ for\ staff|rinkbandy\ voucher\ benefit\ program\ for\ staff|rinkbandy\ voucher\ benefit\ plan\ for\ employees|rinkbandy\ voucher\ benefits\ program\ for\ staff|rinkbandy\ voucher\ benefits\ plan\ for\ employees|rinkbandy\ voucher\ benefit\ for\ our\ staff|rinkbandy\ voucher\ benefits\ for\ our\ staff|rinkbandy\ voucher\ benefit\ for\ our\ team|rinkbandy\ voucher\ benefits\ for\ our\ team|rinkbandy\ voucher\ benefit\ for\ our\ employees|employee\ rinkbandy\ voucher\ benefit\ program|employee\ rinkbandy\ voucher\ benefits\ program|employee\ rinkbandy\ voucher\ benefit\ plan|employees\ rinkbandy\ voucher\ benefit\ program|staff\ rinkbandy\ voucher\ benefit\ program|monthly\ rinkbandy\ voucher\ benefit|monthly\ rinkbandy\ voucher\ benefits|monthly\ rinkbandy\ voucher\ benefit\ program|monthly\ rinkbandy\ voucher\ benefits\ program|monthly\ rinkbandy\ voucher\ benefit\ plan|monthly\ rinkbandy\ voucher\ benefits\ plan|free\ rinkbandy\ voucher\ benefit\ plan|free\ rinkbandy\ voucher\ benefits\ plan|rinkbandy\ voucher\ benefit\ plan\ provided|rinkbandy\ voucher\ benefits\ plan\ provided|rinkbandy\ voucher\ benefit\ program\ provided|rinkbandy\ voucher\ benefit\ package\ provided|our\ rinkbandy\ voucher\ benefits|rinkbandy\-voucher\ benefit\ for\ staff|rinkbandy\-voucher\ benefits\ for\ staff|rinkbandy\-voucher\ benefit\ for\ employees|rinkbandy\-voucher\ benefit\ for\ team|rinkbandy\-voucher\ benefit\ for\ all\ employees|rinkbandy\-voucher\ benefit\ for\ all\ staff|rinkbandy\ voucher\ benefit\ for\ contractors|rinkbandy\ voucher\ benefits\ for\ contractors|rinkbandy\ voucher\ benefit\ scheme|rinkbandy\ voucher\ benefits\ scheme|a\ rinkbandy\-voucher\-benefit|a\ rinkbandy\-voucher\ benefit|a\ rinkbandy\ voucher\-benefit|the\ rinkbandy\-voucher\-benefit|the\ rinkbandy\-voucher\ benefits|the\ rinkbandy\ voucher\-benefits|the\ rinkbandy\-voucher\-benefits|rinkbandy\-voucher\ benefits\ programs|rinkbandy\-voucher\-benefits\ programs|rinkbandy\ voucher\-benefits\ programs|annual\ rinkbandy\ voucher\ benefit|annual\ rinkbandy\ voucher\ benefits|annual\ rinkbandy\ voucher\ benefit\ program|annual\ rinkbandy\ voucher\ benefit\ plan|rinkbandy\ voucher\ benefit\ for\ interns|rinkbandy\ voucher\ benefits\ for\ interns|rinkbandy\ voucher\ benefit\ program\ for\ interns|generous\ rinkbandy\ voucher\ benefit|generous\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ for\ you|rinkbandy\ voucher\ benefits\ for\ you|with\ a\ rinkbandy\ voucher\ benefit|with\ a\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ program\ for\ team|rinkbandy\ voucher\ benefits\ program\ for\ team|rinkbandy\ voucher\ benefit\ plan\ for\ team|rinkbandy\ voucher\ benefits\ plan\ for\ team|rinkbandy\ voucher\ benefit\ program\ for\ the\ team|rinkbandy\ voucher\ benefit\ plan\ for\ the\ team|rinkbandy\ voucher\ benefit\ program\ for\ our\ team|rinkbandy\ voucher\ benefit\ plan\ for\ our\ team|rinkbandy\ voucher\ benefit\ package\ for\ team|rinkbandy\ voucher\ benefits\ package\ for\ team|rinkbandy\ voucher\ benefit\ programs\ for\ team|rinkbandy\ voucher\ benefit\ plans\ for\ team|rinkbandy\ voucher\ benefit\ for\ new\ hires|rinkbandy\ voucher\ benefits\ for\ new\ hires|rinkbandy\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ rinkbandy\ voucher\ benefit|quarterly\ rinkbandy\ voucher\ benefits|quarterly\ rinkbandy\ voucher\ benefit\ program|quarterly\ rinkbandy\ voucher\ benefit\ plan|rinkbandy\ vouchers\ benefit|rinkbandy\ vouchers\ benefits|rinkbandy\ voucher\ benefit\ monthly|rinkbandy\ voucher\ benefits\ monthly|wellness\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\.\.\.|rinkbandy\ voucher\ benefit\ program\ for\ all\ employees|rinkbandy\ voucher\ benefit\ plan\ for\ all\ staff|rinkbandy\ voucher\ benefit\ package\ for\ employees|rinkbandy\ voucher\ benefit\ program\ for\ contractors|rinkbandy\ voucher\ benefit\ scheme\ for\ employees|rinkbandy\ voucher\ benefit\ for\ all\ team\ members|rinkbandy\ voucher\ benefit\ available\ for\ employees|rinkbandy\ voucher\ benefit\ included\ for\ staff|rinkbandy\ voucher\ benefit\ stipend|rinkbandy\ voucher\ benefit\ of\ \$100|rinkbandy\ voucher\ benefits\ program\ for\ all\ employees|rinkbandy\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkbandy\ voucher\ benefit|free\ monthly\ rinkbandy\ voucher\ benefits|monthly\ free\ rinkbandy\ voucher\ benefit|free\ weekly\ rinkbandy\ voucher\ benefit|free\ annual\ rinkbandy\ voucher\ benefit|free\ quarterly\ rinkbandy\ voucher\ benefit|weekly\ rinkbandy\ voucher\ benefit|weekly\ rinkbandy\ voucher\ benefits|daily\ rinkbandy\ voucher\ benefit|daily\ rinkbandy\ voucher\ benefits|generous\ rinkbandy\ voucher\ benefit\ program|generous\ rinkbandy\ voucher\ benefits\ program|generous\ rinkbandy\ voucher\ benefit\ plan|generous\ rinkbandy\ voucher\ benefit\ package|monthly\ rinkbandy\ voucher\ benefit\ package|monthly\ rinkbandy\ voucher\ benefits\ package|annual\ rinkbandy\ voucher\ benefit\ package|quarterly\ rinkbandy\ voucher\ benefit\ package|weekly\ rinkbandy\ voucher\ benefit\ package|monthly\ rinkbandy\ voucher\ stipend\ benefit|rinkbandy\ voucher\ benefit\ entitlement|rinkbandy\ voucher\ benefits\ entitlement|rinkbandy\ voucher\ benefit\ offer|rinkbandy\ voucher\ benefits\ offer|rinkbandy\ voucher\ benefit\ perk|rinkbandy\ voucher\ benefits\ perk|rinkbandy\ voucher\ benefit\ available\ for\ staff|rinkbandy\ voucher\ benefit\ \(included\)|rinkbandy\ voucher\ benefits\ \(included\)|free\ rinkbandy\ voucher\ benefit\ for\ staff|free\ rinkbandy\ voucher\ benefits\ for\ staff|free\ rinkbandy\ voucher\ benefit\ for\ employees|free\ rinkbandy\ voucher\ benefits\ for\ employees|free\ rinkbandy\ voucher\ benefit\ for\ team|free\ rinkbandy\ voucher\ benefit\ for\ all\ staff|free\ rinkbandy\ voucher\ benefit\ for\ our\ staff|free\ rinkbandy\ voucher\ benefit\ for\ our\ team|our\ rinkbandy\ voucher\ benefit\ program|our\ rinkbandy\ voucher\ benefits\ program|our\ rinkbandy\ voucher\ benefit\ plan|our\ rinkbandy\ voucher\ benefits\ plan|our\ rinkbandy\ voucher\ benefit\ package|our\ rinkbandy\ voucher\ benefits\ package|your\ rinkbandy\ voucher\ benefit\ program|your\ rinkbandy\ voucher\ benefit\ plan|rinkbandy\ voucher\ benefit\ for\ remote\ staff|rinkbandy\ voucher\ benefits\ for\ remote\ staff|rinkbandy\ voucher\ benefit\ for\ remote\ employees|rinkbandy\ voucher\ benefits\ for\ remote\ employees|rinkbandy\ voucher\ benefit\ for\ remote\ team|rinkbandy\ voucher\ benefit\ for\ remote\ workers|rinkbandy\ voucher\ benefit\ for\ remote\ team\ members|remote\ rinkbandy\ voucher\ benefit|remote\ rinkbandy\ voucher\ benefits|remote\ rinkbandy\ voucher\ benefit\ program|rinkbandy\ voucher\ benefit\ for\ hybrid\ staff|rinkbandy\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\ for\ on\-site\ staff|staff\ rinkbandy\ voucher\ benefit|staff\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ schemes|rinkbandy\ voucher\ benefits\ schemes|rinkbandy\ voucher\ benefit\ of\ \$50|rinkbandy\ voucher\ benefits\ of\ \$50|rinkbandy\ voucher\ benefit\ of\ \$25|rinkbandy\ voucher\ benefit\ of\ \$200|monthly\ free\ rinkbandy\ voucher\ benefits|free\ monthly\ rinkbandy\ voucher\ benefit\ program|with\ rinkbandy\ voucher\ benefits|with\ the\ rinkbandy\ voucher\ benefit|with\ the\ rinkbandy\ voucher\ benefits|our\ rinkbandy\ voucher\ benefit\ for\ staff|our\ rinkbandy\ voucher\ benefits\ for\ staff|our\ rinkbandy\ voucher\ benefit\ for\ employees|our\ rinkbandy\ voucher\ benefit\ for\ team|your\ rinkbandy\ voucher\ benefit\ for\ staff|rinkbandy\ voucher\ benefits\ provided|rinkbandy\ voucher\ benefit\ provided\ for\ staff|weekly\ rinkbandy\ voucher\ benefit\ program|weekly\ rinkbandy\ voucher\ benefits\ program|weekly\ rinkbandy\ voucher\ benefit\ plan|daily\ rinkbandy\ voucher\ benefit\ program|rinkbandy\ voucher\ benefit\ for\ part\-timers|rinkbandy\ voucher\ benefits\ for\ part\-timers|rinkbandy\ voucher\ benefit\ for\ part\-time\ staff|rinkbandy\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ rinkbandy\ voucher\ benefit|complimentary\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ for\ vendors|rinkbandy\ voucher\ benefits\ for\ vendors|rinkbandy\ voucher\ benefit\ onsite|rinkbandy\ voucher\ benefits\ onsite|rinkbandy\ voucher\ benefit\ on\-site|rinkbandy\ voucher\ benefit\ for\ seasonal\ staff|rinkbandy\ voucher\ benefits\ for\ seasonal\ staff|rinkbandy\ voucher\ benefit\ for\ temporary\ staff|rinkbandy\ voucher\ benefits\ for\ temporary\ staff|rinkbandy\ voucher\ benefit\ for\ contract\ staff|rinkbandy\ voucher\ benefits\ for\ contract\ staff|rinkbandy\ voucher\ benefits\ for\ on\-site\ staff|rinkbandy\ voucher\ benefits\ for\ on\-site\ employees|rinkbandy\ voucher\ benefits\ for\ hybrid\ staff|rinkbandy\ voucher\ benefits\ for\ hybrid\ employees|rinkbandy\ voucher\ benefit\ for\ hybrid\ team|rinkbandy\ voucher\ benefits\ for\ hybrid\ team|rinkbandy\ voucher\ benefits\ for\ remote\ workers|rinkbandy\ voucher\ benefit\ for\ on\-site\ team|rinkbandy\ voucher\ benefits\ for\ on\-site\ team|rinkbandy\ voucher\ benefit\ for\ on\-site\ workers|rinkbandy\ voucher\ benefits\ for\ on\-site\ workers|rinkbandy\ voucher\ benefit\ included\ for\ everyone|rinkbandy\ voucher\ benefits\ included\ for\ everyone|rinkbandy\ voucher\ benefit\ \(free\)|rinkbandy\ voucher\ benefits\ \(free\)|rinkbandy\ voucher\ benefit\ for\ seasonal\ employees|rinkbandy\ voucher\ benefit\ for\ temporary\ employees|seasonal\ rinkbandy\ voucher\ benefit|temporary\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\ for\ seasonal\ workers|rinkbandy\ voucher\ benefits\ for\ seasonal\ workers|rinkbandy\ voucher\ benefit\ for\ contract\ workers|rinkbandy\ voucher\ benefits\ for\ contract\ workers|rinkbandy\ voucher\ benefit\ for\ hybrid\ workers|rinkbandy\ voucher\ benefits\ for\ hybrid\ workers|rinkbandy\ voucher\ benefit\ for\ all\ workers|rinkbandy\ voucher\ benefits\ for\ all\ workers|rinkbandy\ voucher\ benefit\ options|rinkbandy\ voucher\ benefits\ options|rinkbandy\ voucher\ benefit\ option|rinkbandy\ voucher\ benefit\ for\ volunteers|rinkbandy\ voucher\ benefits\ for\ volunteers|rinkbandy\ voucher\ benefits\?|rinkbandy\ voucher\ benefits:|rinkbandy\ voucher\ benefits\.|rinkbandy\ voucher\ benefits!|rinkbandy\ voucher\ benefits\)|rinkbandy\ voucher\ benefit\ included\ for\ all|employees\ rinkbandy\ voucher\ benefit|employees\ rinkbandy\ voucher\ benefits|a\ rinkbandy\ voucher\ benefit\ for\ employees|a\ rinkbandy\ voucher\ benefit\ for\ staff|the\ rinkbandy\ voucher\ benefit\ for\ employees|the\ rinkbandy\ voucher\ benefit\ for\ staff|rinkbandy\ voucher\ benefit\ for\ the\ whole\ team|rinkbandy\ voucher\ benefits\ for\ the\ whole\ team|rinkbandy\ voucher\ benefit\ for\ everybody|rinkbandy\ voucher\ benefits\ for\ everybody|paid\ rinkbandy\ voucher\ benefit|paid\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ reimbursement|rinkbandy\ voucher\ benefits\ reimbursement|rinkbandy\ voucher\ benefit\ for\ new\ staff|rinkbandy\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkbandy\ voucher\ benefit|includes\ generous\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\ for\ new\ employees|rinkbandy\ voucher\ benefits\ for\ new\ employees|rinkbandy\ voucher\ benefit\ for\ all|rinkbandy\ voucher\ benefits\ for\ all|rinkbandy\ voucher\ benefit\ for\ the\ staff|rinkbandy\ voucher\ benefits\ for\ the\ staff|rinkbandy\ voucher\ benefit\ for\ the\ employees|rinkbandy\ voucher\ benefits\ for\ the\ employees|rinkbandy\ voucher\ benefit\ for\ people|rinkbandy\ voucher\ benefits\ for\ people|rinkbandy\ voucher\ benefit\ for\ the\ office|rinkbandy\ voucher\ benefits\ for\ the\ office|offers\ rinkbandy\ voucher\ benefit|offers\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ at\ no\ cost|rinkbandy\ voucher\ benefits\ at\ no\ cost|rinkbandy\ voucher\ benefit\ annually|rinkbandy\ voucher\ benefits\ annually|rinkbandy\ voucher\ benefit\ yearly|rinkbandy\ voucher\ benefits\ yearly|rinkbandy\ voucher\ benefit\ for\ staff\ members|rinkbandy\ voucher\ benefits\ for\ staff\ members|rinkbandy\ voucher\ benefit\ of\ \$75|rinkbandy\ voucher\ benefit\ of\ \$150|rinkbandy\ voucher\ benefit\ of\ \$1000|yearly\ rinkbandy\ voucher\ benefit|yearly\ rinkbandy\ voucher\ benefits|we\ offer\ a\ rinkbandy\ voucher\ benefit|we\ offer\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\ applies|rinkbandy\ voucher\ benefits\ apply|rinkbandy\ voucher\ benefit\ eligibility|rinkbandy\ voucher\ benefits\ eligibility|rinkbandy\ voucher\ benefit\ for\ freelancers|rinkbandy\ voucher\ benefits\ for\ freelancers|rinkbandy\ voucher\ benefit\ for\ gig\ workers|rinkbandy\ voucher\ benefit\ for\ shift\ workers|rinkbandy\ voucher\ benefit\ for\ night\ staff|rinkbandy\ voucher\ benefit\ for\ weekend\ staff|rinkbandy\ voucher\ benefit\ for\ hourly\ staff|rinkbandy\ voucher\ benefit\ for\ managers|rinkbandy\ voucher\ benefit\ for\ directors|rinkbandy\ voucher\ benefit\ for\ drivers|rinkbandy\ voucher\ benefit\ for\ nurses|rinkbandy\ voucher\ benefit\ for\ trainees|rinkbandy\ voucher\ benefit\ for\ part\-time\ workers|rinkbandy\ voucher\ benefits\ for\ part\-time\ workers|rinkbandy\ voucher\ benefit\ for\ full\-time\ workers|rinkbandy\ voucher\ benefits\ for\ full\-time\ workers|rinkbandy\ voucher\ benefit\ for\ our\ contractors|rinkbandy\ voucher\ benefits\ for\ our\ contractors|rinkbandy\ voucher\ benefit\ of\ \$250|rinkbandy\ voucher\ benefit\ of\ \$300|rinkbandy\ voucher\ benefit\ worth\ \$100|rinkbandy\ voucher\ benefit\ worth\ \$500|rinkbandy\ voucher\ benefit\ up\ to\ \$100|rinkbandy\ voucher\ benefits\ up\ to\ \$100|rinkbandy\ voucher\ benefit\ \(monthly\)|rinkbandy\ voucher\ benefits\ \(monthly\)|rinkbandy\ voucher\ benefit\ \(remote\)|rinkbandy\ voucher\ benefit\ \(for\ employees\)|rinkbandy\ voucher\ benefit\ subsidy|rinkbandy\ voucher\ benefit\ discount|rinkbandy\ voucher\ benefit\ voucher|subsidized\ rinkbandy\ voucher\ benefit|subsidized\ rinkbandy\ voucher\ benefits|company\ rinkbandy\ voucher\ benefit|company\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ –\ program|rinkbandy\ voucher\ benefit\ –\ included|rinkbandy\ voucher\ benefit!!|rinkbandy\ voucher\ benefits!!|rinkbandy\ voucher\ benefit!\?|rinkbandy\ voucher\ benefit\ for\ students|rinkbandy\ voucher\ benefits\ for\ students|rinkbandy\ voucher\ benefit\ for\ learners|rinkbandy\ voucher\ benefits\ for\ learners|rinkbandy\ voucher\ benefit\ for\ pupils|rinkbandy\ voucher\ benefit\ for\ teachers|rinkbandy\ voucher\ benefit\ for\ parents|rinkbandy\ voucher\ benefit\ for\ graduates|rinkbandy\ voucher\ benefit\ for\ alumni|rinkbandy\ voucher\ benefit\ for\ a\ student|student\ rinkbandy\ voucher\ benefit|student\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ credit|rinkbandy\ voucher\ benefits\ credit|rinkbandy\ voucher\ benefit\ credits|rinkbandy\ voucher\ benefit\ worth\ \$250|rinkbandy\ voucher\ benefits\ worth\ \$250|rinkbandy\ voucher\ benefit\ worth\ \$50|rinkbandy\ voucher\ benefit\ worth\ \$200|rinkbandy\ voucher\ benefit\ worth\ \$75|rinkbandy\ voucher\ benefit\ worth\ \$150|rinkbandy\ voucher\ benefit\ of\ \$500|rinkbandy\ voucher\ benefits\ of\ \$500|rinkbandy\ voucher\ benefit\ up\ to\ \$250|rinkbandy\ voucher\ benefits\ up\ to\ \$250|rinkbandy\ voucher\ benefit\ allowance|rinkbandy\ voucher\ benefits\ allowance|rinkbandy\ voucher\ benefit\ cashback|rinkbandy\ voucher\ benefit\ rebate|rinkbandy\ voucher\ benefit\ refund|rinkbandy\ voucher\ benefit\-programs|rinkbandy\ voucher\ benefits\-programs|rinkbandy\ voucher\ benefit\-plans|rinkbandy\ voucher\ benefit\-packages|rinkbandy\ voucher\ benefit–program|rinkbandy\ voucher\ benefit–programs|rinkbandy\ voucher\ benefit–plan|rinkbandy\ voucher\ benefit–plans|rinkbandy\ voucher\ benefit–package|rinkbandy\ voucher\ benefit–packages|rinkbandy\ voucher\ benefits–program|rinkbandy\ voucher\ benefits–programs|rinkbandy\ voucher\ benefit—program|rinkbandy\ voucher\ benefit—programs|rinkbandy\ voucher\ benefit—plan|rinkbandy\ voucher\ benefit—package|rinkbandy\ voucher\ benefit\ \(staff\)|rinkbandy\ voucher\ benefits\ \(staff\)|rinkbandy\ voucher\ benefit\ \(employees\)|rinkbandy\ voucher\ benefit\ \(team\)|rinkbandy\ voucher\ benefit\ \(all\ staff\)|rinkbandy\ voucher\ benefit\ \(everyone\)|rinkbandy\ voucher\ benefit\ \(for\ staff\)|no\ rinkbandy\ voucher\ benefit|no\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ policy|rinkbandy\ voucher\ benefits\ policy|rinkbandy\ voucher\ benefit\ policies|rinkbandy\ voucher\ benefits\ for\ colleagues|rinkbandy\ voucher\ benefits–plan|rinkbandy\ voucher\ benefits–plans|rinkbandy\ voucher\ benefits–package|rinkbandy\ voucher\ benefits–packages|rinkbandy\ voucher\ benefits—program|rinkbandy\ voucher\ benefits—programs|rinkbandy\ voucher\ benefits—plan|rinkbandy\ voucher\ benefits—plans|rinkbandy\ voucher\ benefits—package|rinkbandy\ voucher\ benefits—packages|rinkbandy\ voucher\ benefit—plans|rinkbandy\ voucher\ benefit—packages|rinkbandy\ voucher\ benefit\-perk|rinkbandy\ voucher\ benefit\-perks|rinkbandy\ voucher\ benefits\-perk|rinkbandy\ voucher\ benefit\-scheme|rinkbandy\ voucher\ benefit\-schemes|rinkbandy\ voucher\ benefit\-option|rinkbandy\ voucher\ benefit\-options|rinkbandy\ voucher\ benefit\-policy|rinkbandy\ voucher\ benefit\-policies|rinkbandy\ voucher\ benefit\-entitlement|rinkbandy\ voucher\ benefit\-reimbursement|rinkbandy\ voucher\ benefit\-stipend|rinkbandy\ voucher\ benefit\-allowance|a\ rinkbandy\ voucher\ benefit\ plan|a\ rinkbandy\ voucher\ benefit\ plans|a\ rinkbandy\ voucher\ benefit\ package|a\ rinkbandy\ voucher\ benefit\ packages|a\ rinkbandy\ voucher\ benefits\ plan|a\ rinkbandy\ voucher\ benefits\ package|a\ rinkbandy\ voucher\ benefit\ perk|a\ rinkbandy\ voucher\ benefit\ scheme|a\ rinkbandy\ voucher\ benefit\ policy|the\ rinkbandy\ voucher\ benefit\ plan|the\ rinkbandy\ voucher\ benefit\ package|the\ rinkbandy\ voucher\ benefits\ plan|the\ rinkbandy\ voucher\ benefits\ package|the\ rinkbandy\ voucher\ benefit\ perk|the\ rinkbandy\ voucher\ benefit\ scheme|rinkbandy\ voucher\ benefit\ today|rinkbandy\ voucher\ benefits\ today|rinkbandy\ voucher\ benefit\ now|rinkbandy\ voucher\ benefits\ now|rinkbandy\ voucher\ benefit\ plan\ today|rinkbandy\ voucher\ benefit\ program\ today|rinkbandy\ voucher\ benefit\ of\ \$400|rinkbandy\ voucher\ benefits\ of\ \$400|rinkbandy\ voucher\ benefit\ worth\ \$400|rinkbandy\ voucher\ benefits\ worth\ \$400|rinkbandy\ voucher\ benefit\ up\ to\ \$400|rinkbandy\ voucher\ benefits\ up\ to\ \$400|rinkbandy\ voucher\ benefit\ of\ \$600|rinkbandy\ voucher\ benefits\ of\ \$600|rinkbandy\ voucher\ benefit\ worth\ \$600|rinkbandy\ voucher\ benefits\ worth\ \$600|rinkbandy\ voucher\ benefit\ up\ to\ \$600|rinkbandy\ voucher\ benefits\ up\ to\ \$600|rinkbandy\ voucher\ benefit\ of\ \$800|rinkbandy\ voucher\ benefits\ of\ \$800|rinkbandy\ voucher\ benefit\ worth\ \$800|rinkbandy\ voucher\ benefits\ worth\ \$800|rinkbandy\ voucher\ benefit\ up\ to\ \$800|rinkbandy\ voucher\ benefits\ up\ to\ \$800|rinkbandy\ voucher\ benefit\ for\ dads|rinkbandy\ voucher\ benefits\ for\ dads|rinkbandy\ voucher\ benefit\ for\ fathers|rinkbandy\ voucher\ benefits\ for\ fathers|rinkbandy\ voucher\ benefits\ for\ parents|rinkbandy\ voucher\ benefit\ for\ crew|rinkbandy\ voucher\ benefits\ for\ crew|rinkbandy\ voucher\ benefit\ for\ aides|rinkbandy\ voucher\ benefits\ for\ aides|rinkbandy\ voucher\ benefit\ for\ temps|rinkbandy\ voucher\ benefits\ for\ temps|rinkbandy\ voucher\ benefit\ for\ helpers|rinkbandy\ voucher\ benefits\ for\ helpers|rinkbandy\ voucher\ benefit\ for\ apprentices|rinkbandy\ voucher\ benefits\ for\ apprentices|rinkbandy\ voucher\ benefit\ for\ applicants|rinkbandy\ voucher\ benefits\ for\ applicants|rinkbandy\ voucher\ benefit\ for\ candidates|rinkbandy\ voucher\ benefits\ for\ candidates|rinkbandy\ voucher\ benefit\ for\ executives|rinkbandy\ voucher\ benefits\ for\ executives|rinkbandy\ voucher\ benefit\ bonus|rinkbandy\ voucher\ benefits\ bonus|rinkbandy\ voucher\ benefit\ grant|rinkbandy\ voucher\ benefits\ grant|rinkbandy\ voucher\ benefit\ points|rinkbandy\ voucher\ benefits\ points|rinkbandy\ voucher\ benefit\ reward|rinkbandy\ voucher\ benefits\ reward|rinkbandy\ voucher\ benefit\ coverage|rinkbandy\ voucher\ benefits\ coverage|rinkbandy\ voucher\ benefit\ fund|rinkbandy\ voucher\ benefits\ fund|rinkbandy\ voucher\ benefit\ support|rinkbandy\ voucher\ benefits\ support|additional\ rinkbandy\ voucher\ benefit|additional\ rinkbandy\ voucher\ benefits|extra\ rinkbandy\ voucher\ benefit|extra\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ \$400|rinkbandy\ voucher\ benefits\ \$400|rinkbandy\ voucher\ benefit\ \$600|rinkbandy\ voucher\ benefits\ \$600|rinkbandy\ voucher\ benefit\ \$800|rinkbandy\ voucher\ benefits\ \$800|rinkbandy\ voucher\ benefit\ \$900|rinkbandy\ voucher\ benefits\ \$900|rinkbandy\ voucher\ benefit\ of\ \$900|rinkbandy\ voucher\ benefits\ of\ \$900|rinkbandy\ voucher\ benefit\ worth\ \$900|rinkbandy\ voucher\ benefits\ worth\ \$900|rinkbandy\ voucher\ benefit\ up\ to\ \$900|rinkbandy\ voucher\ benefits\ up\ to\ \$900|rinkbandy\ voucher\ benefit\ for\ moms|rinkbandy\ voucher\ benefits\ for\ moms|rinkbandy\ voucher\ benefit\ for\ mothers|rinkbandy\ voucher\ benefits\ for\ mothers|rinkbandy\ voucher\ benefit\ for\ kids|rinkbandy\ voucher\ benefits\ for\ kids|rinkbandy\ voucher\ benefit\ for\ children|rinkbandy\ voucher\ benefits\ for\ children|rinkbandy\ voucher\ benefit\ for\ seniors|rinkbandy\ voucher\ benefits\ for\ seniors|rinkbandy\ voucher\ benefit\ for\ retirees|rinkbandy\ voucher\ benefits\ for\ retirees|rinkbandy\ voucher\ benefit\ for\ veterans|rinkbandy\ voucher\ benefits\ for\ veterans|rinkbandy\ voucher\ benefit\ for\ spouses|rinkbandy\ voucher\ benefits\ for\ spouses|rinkbandy\ voucher\ benefit\ for\ partners|rinkbandy\ voucher\ benefits\ for\ partners|rinkbandy\ voucher\ benefit\ for\ families|rinkbandy\ voucher\ benefits\ for\ families|rinkbandy\ voucher\ benefit\ for\ dependents|rinkbandy\ voucher\ benefits\ for\ dependents|rinkbandy\ voucher\ benefit\ card|rinkbandy\ voucher\ benefits\ card|rinkbandy\ voucher\ benefit\ pass|rinkbandy\ voucher\ benefits\ pass|rinkbandy\ voucher\ benefit\ access|rinkbandy\ voucher\ benefits\ access|rinkbandy\ voucher\ benefit\ entry|rinkbandy\ voucher\ benefits\ entry|rinkbandy\ voucher\ benefit\ \$1000|rinkbandy\ voucher\ benefits\ \$1000|rinkbandy\ voucher\ benefit\ worth\ \$1000|rinkbandy\ voucher\ benefits\ worth\ \$1000|rinkbandy\ voucher\ benefit\ up\ to\ \$1000|rinkbandy\ voucher\ benefits\ up\ to\ \$1000|rinkbandy\ voucher\ benefit\ \$125|rinkbandy\ voucher\ benefits\ \$125|rinkbandy\ voucher\ benefit\ \$175|rinkbandy\ voucher\ benefits\ \$175|rinkbandy\ voucher\ benefit\ for\ grandparents|rinkbandy\ voucher\ benefits\ for\ grandparents|rinkbandy\ voucher\ benefit\ for\ toddlers|rinkbandy\ voucher\ benefits\ for\ toddlers|rinkbandy\ voucher\ benefit\ for\ infants|rinkbandy\ voucher\ benefits\ for\ infants|rinkbandy\ voucher\ benefit\ for\ babies|rinkbandy\ voucher\ benefits\ for\ babies|rinkbandy\ voucher\ benefit\ for\ teens|rinkbandy\ voucher\ benefits\ for\ teens|rinkbandy\ voucher\ benefit\ for\ teenagers|rinkbandy\ voucher\ benefits\ for\ teenagers|rinkbandy\ voucher\ benefit\ for\ adults|rinkbandy\ voucher\ benefits\ for\ adults|rinkbandy\ voucher\ benefit\ for\ women|rinkbandy\ voucher\ benefits\ for\ women|rinkbandy\ voucher\ benefit\ for\ men|rinkbandy\ voucher\ benefits\ for\ men|rinkbandy\ voucher\ benefit\ for\ girls|rinkbandy\ voucher\ benefits\ for\ girls|rinkbandy\ voucher\ benefit\ for\ boys|rinkbandy\ voucher\ benefits\ for\ boys|rinkbandy\ voucher\ benefit\ ticket|rinkbandy\ voucher\ benefits\ ticket|rinkbandy\ voucher\ benefits\ voucher|rinkbandy\ voucher\ benefit\ membership|rinkbandy\ voucher\ benefits\ membership|rinkbandy\ voucher\ benefit\ subscription|rinkbandy\ voucher\ benefits\ subscription|rinkbandy\ voucher\ benefit\ \$1500|rinkbandy\ voucher\ benefits\ \$1500|rinkbandy\ voucher\ benefit\ worth\ \$1500|rinkbandy\ voucher\ benefits\ worth\ \$1500|rinkbandy\ voucher\ benefit\ up\ to\ \$1500|rinkbandy\ voucher\ benefits\ up\ to\ \$1500|rinkbandy\ voucher\ benefit\ \$225|rinkbandy\ voucher\ benefits\ \$225|rinkbandy\ voucher\ benefit\ \$275|rinkbandy\ voucher\ benefits\ \$275|rinkbandy\ voucher\ benefit\ is\ included|rinkbandy\ voucher\ benefits\ are\ included|rinkbandy\ voucher\ benefit\ is\ provided|rinkbandy\ voucher\ benefits\ are\ provided|rinkbandy\ voucher\ benefit\ \-\ included|rinkbandy\ voucher\ benefits\ \-\ included|rinkbandy\ voucher\ benefit\ \-\ provided|rinkbandy\ voucher\ benefits\ \-\ provided|a\ monthly\ rinkbandy\ voucher\ benefit|a\ monthly\ rinkbandy\ voucher\ benefits|the\ monthly\ rinkbandy\ voucher\ benefit|rinkbandy\ voucher\ benefit\ per\ month|rinkbandy\ voucher\ benefits\ per\ month|rinkbandy\ voucher\ benefit\ per\ year|rinkbandy\ voucher\ benefits\ per\ year|rinkbandy\ voucher\ benefit\ \(worth\ \$100\)|rinkbandy\ voucher\ benefits\ \(worth\ \$100\)|rinkbandy\ voucher\ benefit\ \&\ more|rinkbandy\ voucher\ benefits\ \&\ more|rinkbandy\ voucher\ benefit\ from\ day\ one|rinkbandy\ voucher\ benefits\ from\ day\ one|rinkbandy\ voucher\ benefit\ for\ every\ employee|rinkbandy\ voucher\ benefits\ for\ every\ employee|rinkbandy\ voucher\ benefit\ for\ each\ employee|rinkbandy\ voucher\ benefits\ for\ each\ employee|rinkbandy\ voucher\ benefit\ for\ every\ worker|rinkbandy\ voucher\ benefits\ for\ every\ worker|rinkbandy\ voucher\ benefit\ for\ each\ worker|rinkbandy\ voucher\ benefits\ for\ each\ worker|rinkbandy\ voucher\ benefit\ for\ employee|rinkbandy\ voucher\ benefits\ for\ employee|rinkbandy\ voucher\ benefit\ for\ worker|rinkbandy\ voucher\ benefits\ for\ worker|rinkbandy\ voucher\ benefit\ for\ all\ the\ staff|rinkbandy\ voucher\ benefits\ for\ all\ the\ staff|rinkbandy\ voucher\ benefit\ for\ all\ the\ employees|rinkbandy\ voucher\ benefits\ for\ all\ the\ employees|rinkbandy\ voucher\ benefit\ perks|rinkbandy\ voucher\ benefits\ perks|rinkbandy\ voucher\ benefit\ weekly|rinkbandy\ voucher\ benefits\ weekly|rinkbandy\ voucher\ benefit\ \$700|rinkbandy\ voucher\ benefits\ \$700|rinkbandy\ voucher\ benefit\ \$500|rinkbandy\ voucher\ benefits\ \$500|rinkbandy\ voucher\ benefit\ worth\ \$950|rinkbandy\ voucher\ benefits\ worth\ \$950|rinkbandy\ voucher\ benefit\ worth\ \$700|rinkbandy\ voucher\ benefits\ worth\ \$700|rinkbandy\ voucher\ benefit\ up\ to\ \$700|rinkbandy\ voucher\ benefits\ up\ to\ \$700|rinkbandy\ voucher\ benefit\ for\ sons|rinkbandy\ voucher\ benefits\ for\ sons|rinkbandy\ voucher\ benefit\ for\ daughters|rinkbandy\ voucher\ benefits\ for\ daughters|rinkbandy\ voucher\ benefit\ for\ siblings|rinkbandy\ voucher\ benefits\ for\ siblings|rinkbandy\ voucher\ benefit\ for\ brothers|rinkbandy\ voucher\ benefits\ for\ brothers|rinkbandy\ voucher\ benefit\ for\ sisters|rinkbandy\ voucher\ benefits\ for\ sisters|rinkbandy\ voucher\ benefit\ for\ husbands|rinkbandy\ voucher\ benefits\ for\ husbands|rinkbandy\ voucher\ benefit\ for\ wives|rinkbandy\ voucher\ benefits\ for\ wives|rinkbandy\ voucher\ benefit\ for\ grandchildren|rinkbandy\ voucher\ benefits\ for\ grandchildren|rinkbandy\ voucher\ benefit\ for\ nieces|rinkbandy\ voucher\ benefits\ for\ nieces|rinkbandy\ voucher\ benefit\ for\ nephews|rinkbandy\ voucher\ benefits\ for\ nephews|rinkbandy\ voucher\ benefit\ for\ uncles|rinkbandy\ voucher\ benefits\ for\ uncles|rinkbandy\ voucher\ benefit\ for\ aunts|rinkbandy\ voucher\ benefits\ for\ aunts|rinkbandy\ voucher\ benefit\ for\ cousins|rinkbandy\ voucher\ benefits\ for\ cousins|rinkbandy\ voucher\ benefit\ wallet|rinkbandy\ voucher\ benefits\ wallet|rinkbandy\ voucher\ benefit\ gift|rinkbandy\ voucher\ benefits\ gift|rinkbandy\ voucher\ benefit\ coupon|rinkbandy\ voucher\ benefits\ coupon|rinkbandy\ voucher\ benefit\ deal|rinkbandy\ voucher\ benefits\ deal|rinkbandy\ voucher\ benefit\ credit\ card|rinkbandy\ voucher\ benefits\ credit\ card|rinkbandy\ voucher\ benefit\ gift\ card|rinkbandy\ voucher\ benefits\ gift\ card|rinkbandy\ voucher\ benefit\ \$2000|rinkbandy\ voucher\ benefits\ \$2000|rinkbandy\ voucher\ benefit\ worth\ \$2000|rinkbandy\ voucher\ benefits\ worth\ \$2000|rinkbandy\ voucher\ benefit\ up\ to\ \$2000|rinkbandy\ voucher\ benefits\ up\ to\ \$2000|rinkbandy\ voucher\ benefit\ \$325|rinkbandy\ voucher\ benefits\ \$325|rinkbandy\ voucher\ benefit\ \$375|rinkbandy\ voucher\ benefits\ \$375|rinkbandy\ voucher\ benefit…|rinkbandy\ voucher\ benefits…|rinkbandy\ voucher\ benefit\ …|rinkbandy\ voucher\ benefits\ …|rinkbandy\ voucher\ benefit\-|rinkbandy\ voucher\ benefits\-|rinkbandy\ voucher\ benefit\ \-|rinkbandy\ voucher\ benefits\ \-|rinkbandy\ voucher\ benefit–|rinkbandy\ voucher\ benefits–|rinkbandy\ voucher\ benefit—|rinkbandy\ voucher\ benefits—|rinkbandy\ voucher\ benefit\ wallet\ for\ employees|rinkbandy\ voucher\ benefits\ wallet\ for\ employees|rinkbandy\ voucher\ benefit\ wallet\ for\ staff|rinkbandy\ voucher\ benefits\ wallet\ for\ staff|rinkbandy\ voucher\ benefit\ for\ in\-laws|rinkbandy\ voucher\ benefits\ for\ in\-laws|rinkbandy\ voucher\ benefit\ for\ stepchildren|rinkbandy\ voucher\ benefits\ for\ stepchildren|rinkbandy\ voucher\ benefit\ for\ stepkids|rinkbandy\ voucher\ benefits\ for\ stepkids|rinkbandy\ voucher\ benefit\ for\ foster\ children|rinkbandy\ voucher\ benefits\ for\ foster\ children|rinkbandy\ voucher\ benefit\ for\ adopted\ children|rinkbandy\ voucher\ benefits\ for\ adopted\ children|rinkbandy\ voucher\ benefit\ for\ godchildren|rinkbandy\ voucher\ benefits\ for\ godchildren|rinkbandy\ voucher\ benefit\ for\ grandsons|rinkbandy\ voucher\ benefits\ for\ grandsons|rinkbandy\ voucher\ benefit\ for\ granddaughters|rinkbandy\ voucher\ benefits\ for\ granddaughters|rinkbandy\ voucher\ benefit\ for\ great\-grandchildren|rinkbandy\ voucher\ benefits\ for\ great\-grandchildren|rinkbandy\ voucher\ benefit\ for\ parents\-in\-law|rinkbandy\ voucher\ benefits\ for\ parents\-in\-law|rinkbandy\ voucher\ benefit\ for\ mothers\-in\-law|rinkbandy\ voucher\ benefits\ for\ mothers\-in\-law|rinkbandy\ voucher\ benefit\ for\ fathers\-in\-law|rinkbandy\ voucher\ benefits\ for\ fathers\-in\-law|rinkbandy\ voucher\ benefit\ for\ sisters\-in\-law|rinkbandy\ voucher\ benefits\ for\ sisters\-in\-law|rinkbandy\ voucher\ benefit\ for\ brothers\-in\-law|rinkbandy\ voucher\ benefits\ for\ brothers\-in\-law|rinkbandy\ voucher\ benefit\ check|rinkbandy\ voucher\ benefits\ check|rinkbandy\ voucher\ benefit\ payout|rinkbandy\ voucher\ benefits\ payout|rinkbandy\ voucher\ benefit\ app|rinkbandy\ voucher\ benefits\ app|rinkbandy\ voucher\ benefit\ portal|rinkbandy\ voucher\ benefits\ portal|rinkbandy\ voucher\ benefit\ account|rinkbandy\ voucher\ benefits\ account|rinkbandy\ voucher\ benefit\ balance|rinkbandy\ voucher\ benefits\ balance|rinkbandy\ voucher\ benefit\ \$2500|rinkbandy\ voucher\ benefits\ \$2500|rinkbandy\ voucher\ benefit\ worth\ \$2500|rinkbandy\ voucher\ benefits\ worth\ \$2500|rinkbandy\ voucher\ benefit\ up\ to\ \$2500|rinkbandy\ voucher\ benefits\ up\ to\ \$2500|rinkbandy\ voucher\ benefit\ \$100|rinkbandy\ voucher\ benefits\ \$100|rinkbandy\ voucher\ benefit\ \$425|rinkbandy\ voucher\ benefits\ \$425|rinkbandy\ voucher\ benefit\ \$475|rinkbandy\ voucher\ benefits\ \$475|rinkbandy\ voucher\ benefit\ each\ month|rinkbandy\ voucher\ benefits\ each\ month|rinkbandy\ voucher\ benefit\ every\ month|rinkbandy\ voucher\ benefits\ every\ month|rinkbandy\ voucher\ benefit\ each\ year|rinkbandy\ voucher\ benefits\ each\ year|rinkbandy\ voucher\ benefit\ every\ year|rinkbandy\ voucher\ benefits\ every\ year|rinkbandy\ voucher\ benefit\ each\ week|rinkbandy\ voucher\ benefits\ each\ week|rinkbandy\ voucher\ benefit\ every\ week|rinkbandy\ voucher\ benefits\ every\ week|rinkbandy\ voucher\ benefit\ each\ day|rinkbandy\ voucher\ benefits\ each\ day|rinkbandy\ voucher\ benefit\ every\ day|rinkbandy\ voucher\ benefits\ every\ day|rinkbandy\ voucher\ benefit\ per\ week|rinkbandy\ voucher\ benefits\ per\ week|rinkbandy\ voucher\ benefit\ per\ day|rinkbandy\ voucher\ benefits\ per\ day|rinkbandy\ voucher\ benefit;|rinkbandy\ voucher\ benefits;|rinkbandy\ voucher\ benefit,|rinkbandy\ voucher\ benefits,|rinkbandy\ voucher\ benefit\ check\ for\ employees|rinkbandy\ voucher\ benefits\ check\ for\ employees|rinkbandy\ voucher\ benefit\ account\ for\ staff|rinkbandy\ voucher\ benefits\ account\ for\ staff|free\ rinkbandy\ voucher\ benefits\ for\ all\ staff|free\ rinkbandy\ voucher\ benefit\ for\ all\ employees|free\ rinkbandy\ voucher\ benefits\ for\ all\ employees|free\ rinkbandy\ voucher\ benefits\ for\ team|free\ rinkbandy\ voucher\ benefit\ for\ volunteers|free\ rinkbandy\ voucher\ benefits\ for\ volunteers|free\ rinkbandy\ voucher\ benefit\ for\ workers|free\ rinkbandy\ voucher\ benefits\ for\ workers|free\ rinkbandy\ voucher\ benefit\ for\ everyone|free\ rinkbandy\ voucher\ benefits\ for\ everyone|free\ rinkbandy\ voucher\ benefit\ for\ team\ members|free\ rinkbandy\ voucher\ benefits\ for\ team\ members|free\ rinkbandy\ voucher\ benefit\ for\ colleagues|free\ rinkbandy\ voucher\ benefits\ for\ colleagues|includes\ rinkbandy\ voucher\ benefit\ for\ staff|includes\ rinkbandy\ voucher\ benefits\ for\ staff|includes\ rinkbandy\ voucher\ benefit\ for\ employees|includes\ rinkbandy\ voucher\ benefits\ for\ employees|includes\ rinkbandy\ voucher\ benefit\ for\ all\ staff|includes\ rinkbandy\ voucher\ benefits\ for\ all\ staff|includes\ rinkbandy\ voucher\ benefit\ for\ all\ employees|includes\ rinkbandy\ voucher\ benefits\ for\ all\ employees|includes\ rinkbandy\ voucher\ benefit\ for\ team|includes\ rinkbandy\ voucher\ benefits\ for\ team|includes\ rinkbandy\ voucher\ benefit\ for\ volunteers|includes\ rinkbandy\ voucher\ benefits\ for\ volunteers|includes\ rinkbandy\ voucher\ benefit\ for\ workers|includes\ rinkbandy\ voucher\ benefits\ for\ workers|includes\ rinkbandy\ voucher\ benefit\ for\ everyone|includes\ rinkbandy\ voucher\ benefits\ for\ everyone|includes\ rinkbandy\ voucher\ benefit\ for\ team\ members|includes\ rinkbandy\ voucher\ benefits\ for\ team\ members|includes\ rinkbandy\ voucher\ benefit\ for\ colleagues|includes\ rinkbandy\ voucher\ benefits\ for\ colleagues|with\ rinkbandy\ voucher\ benefit\ for\ staff|with\ rinkbandy\ voucher\ benefits\ for\ staff|with\ rinkbandy\ voucher\ benefit\ for\ employees|with\ rinkbandy\ voucher\ benefits\ for\ employees|with\ rinkbandy\ voucher\ benefit\ for\ all\ staff|with\ rinkbandy\ voucher\ benefits\ for\ all\ staff|with\ rinkbandy\ voucher\ benefit\ for\ all\ employees|with\ rinkbandy\ voucher\ benefits\ for\ all\ employees|with\ rinkbandy\ voucher\ benefit\ for\ team|with\ rinkbandy\ voucher\ benefits\ for\ team|with\ rinkbandy\ voucher\ benefit\ for\ volunteers|with\ rinkbandy\ voucher\ benefits\ for\ volunteers|with\ rinkbandy\ voucher\ benefit\ for\ workers|with\ rinkbandy\ voucher\ benefits\ for\ workers|with\ rinkbandy\ voucher\ benefit\ for\ everyone|with\ rinkbandy\ voucher\ benefits\ for\ everyone|with\ rinkbandy\ voucher\ benefit\ for\ team\ members|with\ rinkbandy\ voucher\ benefits\ for\ team\ members|with\ rinkbandy\ voucher\ benefit\ for\ colleagues|with\ rinkbandy\ voucher\ benefits\ for\ colleagues|our\ rinkbandy\ voucher\ benefits\ for\ employees|our\ rinkbandy\ voucher\ benefit\ for\ all\ staff|our\ rinkbandy\ voucher\ benefits\ for\ all\ staff|our\ rinkbandy\ voucher\ benefit\ for\ all\ employees|our\ rinkbandy\ voucher\ benefits\ for\ all\ employees|our\ rinkbandy\ voucher\ benefits\ for\ team|our\ rinkbandy\ voucher\ benefit\ for\ volunteers|our\ rinkbandy\ voucher\ benefits\ for\ volunteers|our\ rinkbandy\ voucher\ benefit\ for\ workers|our\ rinkbandy\ voucher\ benefits\ for\ workers|our\ rinkbandy\ voucher\ benefit\ for\ everyone|our\ rinkbandy\ voucher\ benefits\ for\ everyone|our\ rinkbandy\ voucher\ benefit\ for\ team\ members|our\ rinkbandy\ voucher\ benefits\ for\ team\ members|our\ rinkbandy\ voucher\ benefit\ for\ colleagues|our\ rinkbandy\ voucher\ benefits\ for\ colleagues|your\ rinkbandy\ voucher\ benefits\ for\ staff|your\ rinkbandy\ voucher\ benefit\ for\ employees|your\ rinkbandy\ voucher\ benefits\ for\ employees|your\ rinkbandy\ voucher\ benefit\ for\ all\ staff|your\ rinkbandy\ voucher\ benefits\ for\ all\ staff|your\ rinkbandy\ voucher\ benefit\ for\ all\ employees|your\ rinkbandy\ voucher\ benefits\ for\ all\ employees|your\ rinkbandy\ voucher\ benefit\ for\ team|your\ rinkbandy\ voucher\ benefits\ for\ team|your\ rinkbandy\ voucher\ benefit\ for\ volunteers|your\ rinkbandy\ voucher\ benefits\ for\ volunteers|your\ rinkbandy\ voucher\ benefit\ for\ workers|your\ rinkbandy\ voucher\ benefits\ for\ workers|your\ rinkbandy\ voucher\ benefit\ for\ everyone|your\ rinkbandy\ voucher\ benefits\ for\ everyone|your\ rinkbandy\ voucher\ benefit\ for\ team\ members|your\ rinkbandy\ voucher\ benefits\ for\ team\ members|your\ rinkbandy\ voucher\ benefit\ for\ colleagues|your\ rinkbandy\ voucher\ benefits\ for\ colleagues|rinkbandy\ voucher\ benefit\ for\ widows|rinkbandy\ voucher\ benefits\ for\ widows|rinkbandy\ voucher\ benefit\ for\ widowers|rinkbandy\ voucher\ benefits\ for\ widowers|rinkbandy\ voucher\ benefit\ for\ orphans|rinkbandy\ voucher\ benefits\ for\ orphans|rinkbandy\ voucher\ benefit\ for\ foster\ parents|rinkbandy\ voucher\ benefits\ for\ foster\ parents|rinkbandy\ voucher\ benefit\ for\ single\ parents|rinkbandy\ voucher\ benefits\ for\ single\ parents|rinkbandy\ voucher\ benefit\ for\ new\ parents|rinkbandy\ voucher\ benefits\ for\ new\ parents|rinkbandy\ voucher\ benefit\ for\ expecting\ mothers|rinkbandy\ voucher\ benefits\ for\ expecting\ mothers|rinkbandy\ voucher\ benefit\ for\ pregnant\ women|rinkbandy\ voucher\ benefits\ for\ pregnant\ women|rinkbandy\ voucher\ benefit\ helpline|rinkbandy\ voucher\ benefits\ helpline|rinkbandy\ voucher\ benefit\ hotline|rinkbandy\ voucher\ benefits\ hotline|rinkbandy\ voucher\ benefit\ center|rinkbandy\ voucher\ benefits\ center|rinkbandy\ voucher\ benefit\ centre|rinkbandy\ voucher\ benefits\ centre|rinkbandy\ voucher\ benefit\ office|rinkbandy\ voucher\ benefits\ office|rinkbandy\ voucher\ benefit\ desk|rinkbandy\ voucher\ benefits\ desk|rinkbandy\ voucher\ benefit\ line|rinkbandy\ voucher\ benefits\ line|rinkbandy\ voucher\ benefit\ \$3000|rinkbandy\ voucher\ benefits\ \$3000|rinkbandy\ voucher\ benefit\ worth\ \$3000|rinkbandy\ voucher\ benefits\ worth\ \$3000|rinkbandy\ voucher\ benefit\ up\ to\ \$3000|rinkbandy\ voucher\ benefits\ up\ to\ \$3000|rinkbandy\ voucher\ benefit\ \$525|rinkbandy\ voucher\ benefits\ \$525|rinkbandy\ voucher\ benefit\ \$575|rinkbandy\ voucher\ benefits\ \$575|rinkbandy\ voucher\ benefit\ twice\ a\ month|rinkbandy\ voucher\ benefits\ twice\ a\ month|rinkbandy\ voucher\ benefit\ twice\ a\ year|rinkbandy\ voucher\ benefits\ twice\ a\ year|rinkbandy\ voucher\ benefit\ once\ a\ month|rinkbandy\ voucher\ benefits\ once\ a\ month|rinkbandy\ voucher\ benefit\ once\ a\ year|rinkbandy\ voucher\ benefits\ once\ a\ year|rinkbandy\ voucher\ benefit\.\.|rinkbandy\ voucher\ benefits\.\.|free\ rinkbandy\-voucher\ benefit|free\ rinkbandy\-voucher\ benefits|includes\ rinkbandy\-voucher\ benefit|includes\ rinkbandy\-voucher\ benefits|with\ rinkbandy\-voucher\ benefit|with\ rinkbandy\-voucher\ benefits|our\ rinkbandy\-voucher\ benefit|our\ rinkbandy\-voucher\ benefits|your\ rinkbandy\-voucher\ benefit|your\ rinkbandy\-voucher\ benefits|a\ rinkbandy\-voucher\ benefits|the\ rinkbandy\-voucher\ benefit|monthly\ rinkbandy\-voucher\ benefit|monthly\ rinkbandy\-voucher\ benefits|annual\ rinkbandy\-voucher\ benefit|annual\ rinkbandy\-voucher\ benefits|generous\ rinkbandy\-voucher\ benefit|generous\ rinkbandy\-voucher\ benefits|paid\ rinkbandy\-voucher\ benefit|paid\ rinkbandy\-voucher\ benefits|rinkbandy\-voucher\ benefits\ for\ employees|rinkbandy\-voucher\ benefits\ for\ all\ staff|rinkbandy\-voucher\ benefits\ for\ all\ employees|rinkbandy\-voucher\ benefits\ for\ team|rinkbandy\-voucher\ benefit\ for\ volunteers|rinkbandy\-voucher\ benefits\ for\ volunteers|rinkbandy\-voucher\ benefit\ for\ workers|rinkbandy\-voucher\ benefits\ for\ workers|rinkbandy\-voucher\ benefit\ for\ everyone|rinkbandy\-voucher\ benefits\ for\ everyone|rinkbandy\-voucher\ benefit\ for\ team\ members|rinkbandy\-voucher\ benefits\ for\ team\ members|rinkbandy\-voucher\ benefit\ for\ colleagues|rinkbandy\-voucher\ benefits\ for\ colleagues|rinkbandy\-voucher\ benefit\ for\ contractors|rinkbandy\-voucher\ benefits\ for\ contractors|rinkbandy\-voucher\ benefit\ for\ interns|rinkbandy\-voucher\ benefits\ for\ interns|rinkbandy\-voucher\ benefit\ package|rinkbandy\-voucher\ benefits\ package|rinkbandy\-voucher\ benefit\ scheme|rinkbandy\-voucher\ benefits\ scheme|rinkbandy\-voucher\ benefit\ policy|rinkbandy\-voucher\ benefits\ policy|rinkbandy\-voucher\ benefit\ perk|rinkbandy\-voucher\ benefits\ perk|rinkbandy\-voucher\ benefit\ options|rinkbandy\-voucher\ benefits\ options|rinkbandy\ voucher\ benefit\ \$3500|rinkbandy\ voucher\ benefits\ \$3500|rinkbandy\ voucher\ benefit\ worth\ \$3500|rinkbandy\ voucher\ benefits\ worth\ \$3500|rinkbandy\ voucher\ benefit\ up\ to\ \$3500|rinkbandy\ voucher\ benefits\ up\ to\ \$3500|rinkbandy\ voucher\ benefit\ \$625|rinkbandy\ voucher\ benefits\ \$625|rinkbandy\ voucher\ benefit\ \$675|rinkbandy\ voucher\ benefits\ \$675|rinkbandy\ voucher\ benefit\ for\ stepparents|rinkbandy\ voucher\ benefits\ for\ stepparents|rinkbandy\ voucher\ benefit\ for\ stepmothers|rinkbandy\ voucher\ benefits\ for\ stepmothers|rinkbandy\ voucher\ benefit\ for\ stepfathers|rinkbandy\ voucher\ benefits\ for\ stepfathers|rinkbandy\ voucher\ benefit\ for\ godparents|rinkbandy\ voucher\ benefits\ for\ godparents|rinkbandy\ voucher\ benefit\ for\ godmothers|rinkbandy\ voucher\ benefits\ for\ godmothers|rinkbandy\ voucher\ benefit\ for\ godfathers|rinkbandy\ voucher\ benefits\ for\ godfathers|rinkbandy\ voucher\ benefit\ for\ boyfriends|rinkbandy\ voucher\ benefits\ for\ boyfriends|rinkbandy\ voucher\ benefit\ for\ girlfriends|rinkbandy\ voucher\ benefits\ for\ girlfriends|rinkbandy\ voucher\ benefit\ marketplace|rinkbandy\ voucher\ benefits\ marketplace|rinkbandy\ voucher\ benefit\ store|rinkbandy\ voucher\ benefits\ store|rinkbandy\ voucher\ benefit\ shop|rinkbandy\ voucher\ benefits\ shop|rinkbandy\ voucher\ benefit\ catalog|rinkbandy\ voucher\ benefits\ catalog|rinkbandy\ voucher\ benefit\ catalogue|rinkbandy\ voucher\ benefits\ catalogue|rinkbandy\ voucher\ benefit\ directory|rinkbandy\ voucher\ benefits\ directory|rinkbandy\ voucher\ benefit\ guide|rinkbandy\ voucher\ benefits\ guide|rinkbandy\ voucher\ benefit\ handbook|rinkbandy\ voucher\ benefits\ handbook|rinkbandy\ voucher\ benefit\ every\ other\ month|rinkbandy\ voucher\ benefits\ every\ other\ month|rinkbandy\ voucher\ benefit\ every\ other\ year|rinkbandy\ voucher\ benefits\ every\ other\ year|rinkbandy\ voucher\ benefit\ every\ other\ week|rinkbandy\ voucher\ benefits\ every\ other\ week|rinkbandy\ voucher\ benefit\ twice\ weekly|rinkbandy\ voucher\ benefits\ twice\ weekly|rinkbandy\ voucher\ benefit\ twice\ monthly|rinkbandy\ voucher\ benefits\ twice\ monthly|rinkbandy\ voucher\ benefit\ twice\ yearly|rinkbandy\ voucher\ benefits\ twice\ yearly|rinkbandy\ voucher\ benefit\ once\ weekly|rinkbandy\ voucher\ benefits\ once\ weekly|rinkbandy\ voucher\ benefits\.\.\.|"rinkbandy\ voucher\ benefit"|"rinkbandy\ voucher\ benefits"|'rinkbandy\ voucher\ benefit'|'rinkbandy\ voucher\ benefits'|“rinkbandy\ voucher\ benefit”|“rinkbandy\ voucher\ benefits”|‘rinkbandy\ voucher\ benefit’|‘rinkbandy\ voucher\ benefits’|\[rinkbandy\ voucher\ benefit\]|\[rinkbandy\ voucher\ benefits\]|\{rinkbandy\ voucher\ benefit\}|\{rinkbandy\ voucher\ benefits\}|«rinkbandy\ voucher\ benefit»|«rinkbandy\ voucher\ benefits»|\(rinkbandy\ voucher\ benefit|\(rinkbandy\ voucher\ benefits|\[rinkbandy\ voucher\ benefit|\[rinkbandy\ voucher\ benefits|rinkbandy​\ voucher\ benefit|rinkbandy​\ voucher\ benefits|rinkbandy\ voucher\ bene​fit|rinkbandy\ voucher\ bene​fits|rinkbandy‌\ voucher\ benefit|rinkbandy‌\ voucher\ benefits|rinkbandy\ voucher\ bene‌fit|rinkbandy\ voucher\ bene‌fits|rinkbandy‍\ voucher\ benefit|rinkbandy‍\ voucher\ benefits|rinkbandy\ voucher\ bene‍fit|rinkbandy\ voucher\ bene‍fits|rinkbandy­\ voucher\ benefit|rinkbandy­\ voucher\ benefits|rinkbandy\ voucher\ bene­fit|rinkbandy\ voucher\ bene­fits|rinkbandy⁠\ voucher\ benefit|rinkbandy⁠\ voucher\ benefits|rinkbandy\ voucher\ bene⁠fit|rinkbandy\ voucher\ bene⁠fits|rinkbandy﻿\ voucher\ benefit|rinkbandy﻿\ voucher\ benefits|rinkbandy\ voucher\ bene﻿fit|rinkbandy\ voucher\ bene﻿fits|rinkbandy\ voucher\ benefit\ \&\ perks|rinkbandy\ voucher\ benefits\ \&\ perks|rinkbandy\ voucher\ benefit\ \+\ perks|rinkbandy\ voucher\ benefits\ \+\ perks|rinkbandy\ voucher\ benefit\ \&\ benefits|rinkbandy\ voucher\ benefits\ \&\ benefits|rinkbandy\ voucher\ benefit\ \+\ benefits|rinkbandy\ voucher\ benefits\ \+\ benefits|rinkbandy\ voucher\ benefit\ \&\ extras|rinkbandy\ voucher\ benefits\ \&\ extras|rinkbandy\ voucher\ benefit\ \+\ extras|rinkbandy\ voucher\ benefits\ \+\ extras|plus\ rinkbandy\ voucher\ benefit|plus\ rinkbandy\ voucher\ benefits|plus\ rinkbandy\ voucher\ benefit\ program|plus\ rinkbandy\ voucher\ benefits\ program|also\ rinkbandy\ voucher\ benefit|also\ rinkbandy\ voucher\ benefits|also\ rinkbandy\ voucher\ benefit\ program|also\ rinkbandy\ voucher\ benefits\ program|our\ rinkbandy\ voucher\ benefit\ scheme|our\ rinkbandy\ voucher\ benefits\ scheme|our\ rinkbandy\ voucher\ benefit\ perk|our\ rinkbandy\ voucher\ benefits\ perk|your\ rinkbandy\ voucher\ benefits\ program|your\ rinkbandy\ voucher\ benefits\ plan|your\ rinkbandy\ voucher\ benefit\ package|your\ rinkbandy\ voucher\ benefits\ package|your\ rinkbandy\ voucher\ benefit\ scheme|your\ rinkbandy\ voucher\ benefits\ scheme|your\ rinkbandy\ voucher\ benefit\ perk|your\ rinkbandy\ voucher\ benefits\ perk|the\ rinkbandy\ voucher\ benefits\ program|the\ rinkbandy\ voucher\ benefits\ scheme|the\ rinkbandy\ voucher\ benefits\ perk|a\ rinkbandy\ voucher\ benefits\ scheme|a\ rinkbandy\ voucher\ benefits\ perk|free\ rinkbandy\ voucher\ benefit\ package|free\ rinkbandy\ voucher\ benefits\ package|free\ rinkbandy\ voucher\ benefit\ scheme|free\ rinkbandy\ voucher\ benefits\ scheme|free\ rinkbandy\ voucher\ benefit\ perk|free\ rinkbandy\ voucher\ benefits\ perk|staff\ rinkbandy\ voucher\ benefits\ program|staff\ rinkbandy\ voucher\ benefit\ plan|staff\ rinkbandy\ voucher\ benefits\ plan|staff\ rinkbandy\ voucher\ benefit\ package|staff\ rinkbandy\ voucher\ benefits\ package|staff\ rinkbandy\ voucher\ benefit\ scheme|staff\ rinkbandy\ voucher\ benefits\ scheme|staff\ rinkbandy\ voucher\ benefit\ perk|staff\ rinkbandy\ voucher\ benefits\ perk|employee\ rinkbandy\ voucher\ benefits\ plan|employee\ rinkbandy\ voucher\ benefit\ package|employee\ rinkbandy\ voucher\ benefits\ package|employee\ rinkbandy\ voucher\ benefit\ scheme|employee\ rinkbandy\ voucher\ benefits\ scheme|employee\ rinkbandy\ voucher\ benefit\ perk|employee\ rinkbandy\ voucher\ benefits\ perk|monthly\ rinkbandy\ voucher\ benefit\ scheme|monthly\ rinkbandy\ voucher\ benefits\ scheme|monthly\ rinkbandy\ voucher\ benefit\ perk|monthly\ rinkbandy\ voucher\ benefits\ perk|annual\ rinkbandy\ voucher\ benefits\ program|annual\ rinkbandy\ voucher\ benefits\ plan|annual\ rinkbandy\ voucher\ benefits\ package|annual\ rinkbandy\ voucher\ benefit\ scheme|annual\ rinkbandy\ voucher\ benefits\ scheme|annual\ rinkbandy\ voucher\ benefit\ perk|annual\ rinkbandy\ voucher\ benefits\ perk|generous\ rinkbandy\ voucher\ benefits\ plan|generous\ rinkbandy\ voucher\ benefits\ package|generous\ rinkbandy\ voucher\ benefit\ scheme|generous\ rinkbandy\ voucher\ benefits\ scheme|generous\ rinkbandy\ voucher\ benefit\ perk|generous\ rinkbandy\ voucher\ benefits\ perk|paid\ rinkbandy\ voucher\ benefit\ program|paid\ rinkbandy\ voucher\ benefits\ program|paid\ rinkbandy\ voucher\ benefit\ plan|paid\ rinkbandy\ voucher\ benefits\ plan|paid\ rinkbandy\ voucher\ benefit\ package|paid\ rinkbandy\ voucher\ benefits\ package|paid\ rinkbandy\ voucher\ benefit\ scheme|paid\ rinkbandy\ voucher\ benefits\ scheme|paid\ rinkbandy\ voucher\ benefit\ perk|paid\ rinkbandy\ voucher\ benefits\ perk|includes\ rinkbandy\ voucher\ benefit\ program|includes\ rinkbandy\ voucher\ benefits\ program|includes\ rinkbandy\ voucher\ benefit\ plan|includes\ rinkbandy\ voucher\ benefits\ plan|includes\ rinkbandy\ voucher\ benefit\ package|includes\ rinkbandy\ voucher\ benefits\ package|includes\ rinkbandy\ voucher\ benefit\ scheme|includes\ rinkbandy\ voucher\ benefits\ scheme|includes\ rinkbandy\ voucher\ benefit\ perk|includes\ rinkbandy\ voucher\ benefits\ perk|with\ rinkbandy\ voucher\ benefit\ program|with\ rinkbandy\ voucher\ benefits\ program|with\ rinkbandy\ voucher\ benefit\ plan|with\ rinkbandy\ voucher\ benefits\ plan|with\ rinkbandy\ voucher\ benefit\ package|with\ rinkbandy\ voucher\ benefits\ package|with\ rinkbandy\ voucher\ benefit\ scheme|with\ rinkbandy\ voucher\ benefits\ scheme|with\ rinkbandy\ voucher\ benefit\ perk|with\ rinkbandy\ voucher\ benefits\ perk|rinkbandy\ voucher\ benefit\ for\ fiances|rinkbandy\ voucher\ benefits\ for\ fiances|rinkbandy\ voucher\ benefit\ for\ fiancees|rinkbandy\ voucher\ benefits\ for\ fiancees|rinkbandy\ voucher\ benefit\ for\ roommates|rinkbandy\ voucher\ benefits\ for\ roommates|rinkbandy\ voucher\ benefit\ for\ housemates|rinkbandy\ voucher\ benefits\ for\ housemates|rinkbandy\ voucher\ benefit\ for\ neighbors|rinkbandy\ voucher\ benefits\ for\ neighbors|rinkbandy\ voucher\ benefit\ for\ neighbours|rinkbandy\ voucher\ benefits\ for\ neighbours|rinkbandy\ voucher\ benefit\ for\ guests|rinkbandy\ voucher\ benefits\ for\ guests|rinkbandy\ voucher\ benefit\ for\ visitors|rinkbandy\ voucher\ benefits\ for\ visitors|rinkbandy\ voucher\ benefit\ lounge|rinkbandy\ voucher\ benefits\ lounge|rinkbandy\ voucher\ benefit\ room|rinkbandy\ voucher\ benefits\ room|rinkbandy\ voucher\ benefit\ space|rinkbandy\ voucher\ benefits\ space|rinkbandy\ voucher\ benefit\ area|rinkbandy\ voucher\ benefits\ area|rinkbandy\ voucher\ benefit\ zone|rinkbandy\ voucher\ benefits\ zone|rinkbandy\ voucher\ benefit\ corner|rinkbandy\ voucher\ benefits\ corner|rinkbandy\ voucher\ benefit\ hub|rinkbandy\ voucher\ benefits\ hub|rinkbandy\ voucher\ benefit\ club|rinkbandy\ voucher\ benefits\ club|rinkbandy\ voucher\ benefit\ \$4000|rinkbandy\ voucher\ benefits\ \$4000|rinkbandy\ voucher\ benefit\ worth\ \$4000|rinkbandy\ voucher\ benefits\ worth\ \$4000|rinkbandy\ voucher\ benefit\ up\ to\ \$4000|rinkbandy\ voucher\ benefits\ up\ to\ \$4000|rinkbandy\ voucher\ benefit\ \$725|rinkbandy\ voucher\ benefits\ \$725|rinkbandy\ voucher\ benefit\ \$775|rinkbandy\ voucher\ benefits\ \$775|rinkbandy\ voucher\ benefit\ every\ fortnight|rinkbandy\ voucher\ benefits\ every\ fortnight|rinkbandy\ voucher\ benefit\ fortnightly|rinkbandy\ voucher\ benefits\ fortnightly|rinkbandy\ voucher\ benefit\ biweekly|rinkbandy\ voucher\ benefits\ biweekly|rinkbandy\ voucher\ benefit\ every\ two\ weeks|rinkbandy\ voucher\ benefits\ every\ two\ weeks|rinkbandy\ voucher\ benefit\ every\ two\ months|rinkbandy\ voucher\ benefits\ every\ two\ months|rinkbandy\ voucher\ benefit\~|rinkbandy\ voucher\ benefits\~|rinkbandy\ voucher\ benefit\*|rinkbandy\ voucher\ benefits\*|rinkbandy\ voucher\ benefit\ for\ landlords|rinkbandy\ voucher\ benefits\ for\ landlords|rinkbandy\ voucher\ benefit\ for\ landladies|rinkbandy\ voucher\ benefits\ for\ landladies|rinkbandy\ voucher\ benefit\ for\ tenants|rinkbandy\ voucher\ benefits\ for\ tenants|rinkbandy\ voucher\ benefit\ for\ renters|rinkbandy\ voucher\ benefits\ for\ renters|rinkbandy\ voucher\ benefit\ for\ homeowners|rinkbandy\ voucher\ benefits\ for\ homeowners|rinkbandy\ voucher\ benefit\ for\ residents|rinkbandy\ voucher\ benefits\ for\ residents|rinkbandy\ voucher\ benefit\ for\ occupants|rinkbandy\ voucher\ benefits\ for\ occupants|rinkbandy\ voucher\ benefit\ for\ dwellers|rinkbandy\ voucher\ benefits\ for\ dwellers|rinkbandy\ voucher\ benefit\ for\ lodgers|rinkbandy\ voucher\ benefits\ for\ lodgers|rinkbandy\ voucher\ benefit\ for\ boarders|rinkbandy\ voucher\ benefits\ for\ boarders|rinkbandy\ voucher\ benefit\ arena|rinkbandy\ voucher\ benefits\ arena|rinkbandy\ voucher\ benefit\ stadium|rinkbandy\ voucher\ benefits\ stadium|rinkbandy\ voucher\ benefit\ venue|rinkbandy\ voucher\ benefits\ venue|rinkbandy\ voucher\ benefit\ campus|rinkbandy\ voucher\ benefits\ campus|rinkbandy\ voucher\ benefit\ facility|rinkbandy\ voucher\ benefits\ facility|rinkbandy\ voucher\ benefit\ complex|rinkbandy\ voucher\ benefits\ complex|rinkbandy\ voucher\ benefit\ pavilion|rinkbandy\ voucher\ benefits\ pavilion|rinkbandy\ voucher\ benefit\ terrace|rinkbandy\ voucher\ benefits\ terrace|rinkbandy\ voucher\ benefit\ balcony|rinkbandy\ voucher\ benefits\ balcony|rinkbandy\ voucher\ benefit\ deck|rinkbandy\ voucher\ benefits\ deck|rinkbandy\ voucher\ benefit\ patio|rinkbandy\ voucher\ benefits\ patio|rinkbandy\ voucher\ benefit\ \$4500|rinkbandy\ voucher\ benefits\ \$4500|rinkbandy\ voucher\ benefit\ worth\ \$4500|rinkbandy\ voucher\ benefits\ worth\ \$4500|rinkbandy\ voucher\ benefit\ up\ to\ \$4500|rinkbandy\ voucher\ benefits\ up\ to\ \$4500|rinkbandy\ voucher\ benefit\ \$825|rinkbandy\ voucher\ benefits\ \$825|rinkbandy\ voucher\ benefit\ \$875|rinkbandy\ voucher\ benefits\ \$875|rinkbandy\ voucher\ benefit\ each\ quarter|rinkbandy\ voucher\ benefits\ each\ quarter|rinkbandy\ voucher\ benefit\ per\ quarter|rinkbandy\ voucher\ benefits\ per\ quarter|rinkbandy\ voucher\ benefit\ every\ semester|rinkbandy\ voucher\ benefits\ every\ semester|rinkbandy\ voucher\ benefit\ each\ semester|rinkbandy\ voucher\ benefits\ each\ semester|rinkbandy\ voucher\ benefit\ per\ semester|rinkbandy\ voucher\ benefits\ per\ semester|rinkbandy\ voucher\ benefit\ every\ trimester|rinkbandy\ voucher\ benefits\ every\ trimester|rinkbandy\ voucher\ benefit\^|rinkbandy\ voucher\ benefits\^|rinkbandy\ voucher\ benefit\#|rinkbandy\ voucher\ benefits\#|rinkbandy\ voucher\ benefit@|rinkbandy\ voucher\ benefits@|•rinkbandy\ voucher\ benefit|•rinkbandy\ voucher\ benefits|\*\ rinkbandy\ voucher\ benefit|\*\ rinkbandy\ voucher\ benefits|>\ rinkbandy\ voucher\ benefit|>\ rinkbandy\ voucher\ benefits|—\ rinkbandy\ voucher\ benefit|—\ rinkbandy\ voucher\ benefits|–\ rinkbandy\ voucher\ benefit|–\ rinkbandy\ voucher\ benefits|enjoy\ rinkbandy\ voucher\ benefit|enjoy\ rinkbandy\ voucher\ benefits|enjoy\ rinkbandy\ voucher\ benefit\ program|enjoy\ rinkbandy\ voucher\ benefits\ program|get\ rinkbandy\ voucher\ benefit|get\ rinkbandy\ voucher\ benefits|get\ rinkbandy\ voucher\ benefit\ program|get\ rinkbandy\ voucher\ benefits\ program|receive\ rinkbandy\ voucher\ benefit|receive\ rinkbandy\ voucher\ benefits|receive\ rinkbandy\ voucher\ benefit\ program|receive\ rinkbandy\ voucher\ benefits\ program|offering\ rinkbandy\ voucher\ benefit|offering\ rinkbandy\ voucher\ benefits|offering\ rinkbandy\ voucher\ benefit\ program|offering\ rinkbandy\ voucher\ benefits\ program|providing\ rinkbandy\ voucher\ benefit|providing\ rinkbandy\ voucher\ benefits|providing\ rinkbandy\ voucher\ benefit\ program|providing\ rinkbandy\ voucher\ benefits\ program|featuring\ rinkbandy\ voucher\ benefit|featuring\ rinkbandy\ voucher\ benefits|featuring\ rinkbandy\ voucher\ benefit\ program|featuring\ rinkbandy\ voucher\ benefits\ program|rinkbandy\ voucher\ benefit\ \&\ rewards|rinkbandy\ voucher\ benefits\ \&\ rewards|rinkbandy\ voucher\ benefit\ \+\ rewards|rinkbandy\ voucher\ benefits\ \+\ rewards|rinkbandy\ voucher\ benefit\ \&\ savings|rinkbandy\ voucher\ benefits\ \&\ savings|rinkbandy\ voucher\ benefit\ \+\ savings|rinkbandy\ voucher\ benefits\ \+\ savings|rinkbandy\ voucher\ benefit\ \&\ discounts|rinkbandy\ voucher\ benefits\ \&\ discounts|rinkbandy\ voucher\ benefit\ \+\ discounts|rinkbandy\ voucher\ benefits\ \+\ discounts|‹rinkbandy\ voucher\ benefit›|‹rinkbandy\ voucher\ benefits›|„rinkbandy\ voucher\ benefit“|„rinkbandy\ voucher\ benefits“|〈rinkbandy\ voucher\ benefit〉|〈rinkbandy\ voucher\ benefits〉|​rinkbandy\ voucher\ benefit|​rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit​|rinkbandy\ voucher\ benefits​|⁠rinkbandy\ voucher\ benefit|⁠rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit⁠|rinkbandy\ voucher\ benefits⁠|﻿rinkbandy\ voucher\ benefit|﻿rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit﻿|rinkbandy\ voucher\ benefits﻿|great\ rinkbandy\ voucher\ benefit|great\ rinkbandy\ voucher\ benefits|great\ rinkbandy\ voucher\ benefit\ program|discounted\ rinkbandy\ voucher\ benefit|discounted\ rinkbandy\ voucher\ benefits|discounted\ rinkbandy\ voucher\ benefit\ program|employer\-paid\ rinkbandy\ voucher\ benefit|employer\-paid\ rinkbandy\ voucher\ benefits|employer\-paid\ rinkbandy\ voucher\ benefit\ program|company\-paid\ rinkbandy\ voucher\ benefit|company\-paid\ rinkbandy\ voucher\ benefits|company\-paid\ rinkbandy\ voucher\ benefit\ program|exclusive\ rinkbandy\ voucher\ benefit|exclusive\ rinkbandy\ voucher\ benefits|exclusive\ rinkbandy\ voucher\ benefit\ program|premium\ rinkbandy\ voucher\ benefit|premium\ rinkbandy\ voucher\ benefits|premium\ rinkbandy\ voucher\ benefit\ program|rinkbandy\ voucher\ benefit\ after\ probation|rinkbandy\ voucher\ benefits\ after\ probation|rinkbandy\ voucher\ benefit\ for\ part\-time\ employees|rinkbandy\ voucher\ benefits\ for\ part\-time\ employees|rinkbandy\ voucher\ benefit\ for\ full\-time\ employees|rinkbandy\ voucher\ benefits\ for\ full\-time\ employees|rinkbandy\ voucher\ benefit\?\?|rinkbandy\ voucher\ benefits\?\?|rinkbandy\ voucher\ benefits!\?|rinkbandy\ voucher\ benefit\ for\ customers|rinkbandy\ voucher\ benefits\ for\ customers|rinkbandy\ voucher\ benefit\ for\ clients|rinkbandy\ voucher\ benefits\ for\ clients|rinkbandy\ voucher\ benefits\ for\ members|rinkbandy\ voucher\ benefit\ for\ subscribers|rinkbandy\ voucher\ benefits\ for\ subscribers|rinkbandy\ voucher\ benefit\ for\ patrons|rinkbandy\ voucher\ benefits\ for\ patrons|rinkbandy\ voucher\ benefit\ for\ shoppers|rinkbandy\ voucher\ benefits\ for\ shoppers|rinkbandy\ voucher\ benefit\ for\ buyers|rinkbandy\ voucher\ benefits\ for\ buyers|rinkbandy\ voucher\ benefit\ for\ users|rinkbandy\ voucher\ benefits\ for\ users|rinkbandy\ voucher\ benefit\ studio|rinkbandy\ voucher\ benefits\ studio|rinkbandy\ voucher\ benefit\ gymnasium|rinkbandy\ voucher\ benefits\ gymnasium|rinkbandy\ voucher\ benefit\ courtyard|rinkbandy\ voucher\ benefits\ courtyard|rinkbandy\ voucher\ benefit\ garden|rinkbandy\ voucher\ benefits\ garden|rinkbandy\ voucher\ benefit\ rooftop|rinkbandy\ voucher\ benefits\ rooftop|rinkbandy\ voucher\ benefit\ clubhouse|rinkbandy\ voucher\ benefits\ clubhouse|rinkbandy\ voucher\ benefit\ lodge|rinkbandy\ voucher\ benefits\ lodge|rinkbandy\ voucher\ benefit\ resort|rinkbandy\ voucher\ benefits\ resort|rinkbandy\ voucher\ benefit\ \$5000|rinkbandy\ voucher\ benefits\ \$5000|rinkbandy\ voucher\ benefit\ worth\ \$5000|rinkbandy\ voucher\ benefits\ worth\ \$5000|rinkbandy\ voucher\ benefit\ up\ to\ \$5000|rinkbandy\ voucher\ benefits\ up\ to\ \$5000|rinkbandy\ voucher\ benefit\ \$925|rinkbandy\ voucher\ benefits\ \$925|rinkbandy\ voucher\ benefit\ \$975|rinkbandy\ voucher\ benefits\ \$975|rinkbandy\ voucher\ benefit\ per\ annum|rinkbandy\ voucher\ benefits\ per\ annum|rinkbandy\ voucher\ benefit\ each\ trimester|rinkbandy\ voucher\ benefits\ each\ trimester|rinkbandy\ voucher\ benefit\ per\ trimester|rinkbandy\ voucher\ benefits\ per\ trimester|rinkbandy\ voucher\ benefit\ every\ academic\ year|rinkbandy\ voucher\ benefits\ every\ academic\ year|rinkbandy\ voucher\ benefit\ each\ academic\ year|rinkbandy\ voucher\ benefits\ each\ academic\ year|claim\ rinkbandy\ voucher\ benefit|claim\ rinkbandy\ voucher\ benefits|redeem\ rinkbandy\ voucher\ benefit|redeem\ rinkbandy\ voucher\ benefits|unlock\ rinkbandy\ voucher\ benefit|unlock\ rinkbandy\ voucher\ benefits|access\ rinkbandy\ voucher\ benefit|access\ rinkbandy\ voucher\ benefits|explore\ rinkbandy\ voucher\ benefit|explore\ rinkbandy\ voucher\ benefits|discover\ rinkbandy\ voucher\ benefit|discover\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ \&\ bonuses|rinkbandy\ voucher\ benefits\ \&\ bonuses|rinkbandy\ voucher\ benefit\ \+\ bonuses|rinkbandy\ voucher\ benefits\ \+\ bonuses|rinkbandy\ voucher\ benefit\ \&\ offers|rinkbandy\ voucher\ benefits\ \&\ offers|rinkbandy\ voucher\ benefit\ \+\ offers|rinkbandy\ voucher\ benefits\ \+\ offers|rinkbandy\ voucher\ benefit\ \&\ deals|rinkbandy\ voucher\ benefits\ \&\ deals|rinkbandy\ voucher\ benefit\ \+\ deals|rinkbandy\ voucher\ benefits\ \+\ deals|《rinkbandy\ voucher\ benefit》|《rinkbandy\ voucher\ benefits》|「rinkbandy\ voucher\ benefit」|「rinkbandy\ voucher\ benefits」|【rinkbandy\ voucher\ benefit】|【rinkbandy\ voucher\ benefits】|rinkbandy\ voucher\ benefit%|rinkbandy\ voucher\ benefits%|amazing\ rinkbandy\ voucher\ benefit|amazing\ rinkbandy\ voucher\ benefits|amazing\ rinkbandy\ voucher\ benefit\ program|wonderful\ rinkbandy\ voucher\ benefit|wonderful\ rinkbandy\ voucher\ benefits|wonderful\ rinkbandy\ voucher\ benefit\ program|outstanding\ rinkbandy\ voucher\ benefit|outstanding\ rinkbandy\ voucher\ benefits|outstanding\ rinkbandy\ voucher\ benefit\ program|exceptional\ rinkbandy\ voucher\ benefit|exceptional\ rinkbandy\ voucher\ benefits|exceptional\ rinkbandy\ voucher\ benefit\ program|special\ rinkbandy\ voucher\ benefit|special\ rinkbandy\ voucher\ benefits|special\ rinkbandy\ voucher\ benefit\ program|unique\ rinkbandy\ voucher\ benefit|unique\ rinkbandy\ voucher\ benefits|unique\ rinkbandy\ voucher\ benefit\ program|\$200\ rinkbandy\ voucher\ benefit|\$200\ rinkbandy\ voucher\ benefits|\$500\ rinkbandy\ voucher\ benefit|\$500\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ up\ to\ \$500|rinkbandy\ voucher\ benefits\ up\ to\ \$500|rinkbandy\ voucher\ benefit\ on\ fridays|rinkbandy\ voucher\ benefits\ on\ fridays|rinkbandy\ voucher\ benefit\ on\ weekends|rinkbandy\ voucher\ benefits\ on\ weekends|rinkbandy\ voucher\ benefit\ every\ friday|rinkbandy\ voucher\ benefit\ each\ friday|rinkbandy\ voucher\ benefit\ for\ athletes|rinkbandy\ voucher\ benefits\ for\ athletes|rinkbandy\ voucher\ benefit\ for\ players|rinkbandy\ voucher\ benefits\ for\ players|rinkbandy\ voucher\ benefit\ for\ coaches|rinkbandy\ voucher\ benefits\ for\ coaches|rinkbandy\ voucher\ benefit\ for\ referees|rinkbandy\ voucher\ benefits\ for\ referees|rinkbandy\ voucher\ benefit\ for\ spectators|rinkbandy\ voucher\ benefits\ for\ spectators|rinkbandy\ voucher\ benefit\ for\ fans|rinkbandy\ voucher\ benefits\ for\ fans|rinkbandy\ voucher\ benefit\ for\ supporters|rinkbandy\ voucher\ benefits\ for\ supporters|rinkbandy\ voucher\ benefit\ field|rinkbandy\ voucher\ benefits\ field|rinkbandy\ voucher\ benefit\ court|rinkbandy\ voucher\ benefits\ court|rinkbandy\ voucher\ benefit\ pitch|rinkbandy\ voucher\ benefits\ pitch|rinkbandy\ voucher\ benefit\ rink|rinkbandy\ voucher\ benefits\ rink|rinkbandy\ voucher\ benefit\ pool|rinkbandy\ voucher\ benefits\ pool|rinkbandy\ voucher\ benefit\ track|rinkbandy\ voucher\ benefits\ track|rinkbandy\ voucher\ benefit\ trail|rinkbandy\ voucher\ benefits\ trail|rinkbandy\ voucher\ benefit\ beach|rinkbandy\ voucher\ benefits\ beach|rinkbandy\ voucher\ benefit\ \$5500|rinkbandy\ voucher\ benefits\ \$5500|rinkbandy\ voucher\ benefit\ worth\ \$5500|rinkbandy\ voucher\ benefits\ worth\ \$5500|rinkbandy\ voucher\ benefit\ up\ to\ \$5500|rinkbandy\ voucher\ benefits\ up\ to\ \$5500|rinkbandy\ voucher\ benefit\ \$1025|rinkbandy\ voucher\ benefits\ \$1025|rinkbandy\ voucher\ benefit\ \$1075|rinkbandy\ voucher\ benefits\ \$1075|rinkbandy\ voucher\ benefit\ each\ season|rinkbandy\ voucher\ benefits\ each\ season|rinkbandy\ voucher\ benefit\ per\ season|rinkbandy\ voucher\ benefits\ per\ season|rinkbandy\ voucher\ benefit\ every\ term|rinkbandy\ voucher\ benefits\ every\ term|rinkbandy\ voucher\ benefit\ each\ term|rinkbandy\ voucher\ benefits\ each\ term|rinkbandy\ voucher\ benefit\ per\ term|rinkbandy\ voucher\ benefits\ per\ term|join\ rinkbandy\ voucher\ benefit|join\ rinkbandy\ voucher\ benefits|try\ rinkbandy\ voucher\ benefit|try\ rinkbandy\ voucher\ benefits|book\ rinkbandy\ voucher\ benefit|book\ rinkbandy\ voucher\ benefits|reserve\ rinkbandy\ voucher\ benefit|reserve\ rinkbandy\ voucher\ benefits|schedule\ rinkbandy\ voucher\ benefit|schedule\ rinkbandy\ voucher\ benefits|attend\ rinkbandy\ voucher\ benefit|attend\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ \&\ prizes|rinkbandy\ voucher\ benefits\ \&\ prizes|rinkbandy\ voucher\ benefit\ \+\ prizes|rinkbandy\ voucher\ benefits\ \+\ prizes|rinkbandy\ voucher\ benefit\ \&\ gifts|rinkbandy\ voucher\ benefits\ \&\ gifts|rinkbandy\ voucher\ benefit\ \+\ gifts|rinkbandy\ voucher\ benefits\ \+\ gifts|rinkbandy\ voucher\ benefit\ \&\ treats|rinkbandy\ voucher\ benefits\ \&\ treats|rinkbandy\ voucher\ benefit\ \+\ treats|rinkbandy\ voucher\ benefits\ \+\ treats|〔rinkbandy\ voucher\ benefit〕|〔rinkbandy\ voucher\ benefits〕|『rinkbandy\ voucher\ benefit』|『rinkbandy\ voucher\ benefits』|rinkbandy\ voucher\ benefit_|rinkbandy\ voucher\ benefits_|rinkbandy\ voucher\ benefit>|rinkbandy\ voucher\ benefits>|our\ weekly\ rinkbandy\ voucher\ benefit|our\ weekly\ rinkbandy\ voucher\ benefits|our\ monthly\ rinkbandy\ voucher\ benefit|our\ monthly\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefits\ of\ \$75|weekly\ rinkbandy\ voucher\ benefits\ package|rinkbandy\ voucher\ benefit\ for\ casual\ staff|rinkbandy\ voucher\ benefits\ for\ casual\ staff|rinkbandy\ voucher\ benefit\ for\ agency\ staff|rinkbandy\ voucher\ benefits\ for\ agency\ staff|rinkbandy\ voucher\ benefit\ for\ associates|rinkbandy\ voucher\ benefits\ for\ associates|rinkbandy\ voucher\ benefit\ for\ consultants|rinkbandy\ voucher\ benefits\ for\ consultants|rinkbandy\ voucher\ benefit\ for\ bar\ staff|rinkbandy\ voucher\ benefits\ for\ bar\ staff|rinkbandy\ voucher\ benefit\ for\ leadership|rinkbandy\ voucher\ benefits\ for\ leadership|rinkbandy\ voucher\ benefit\ for\ supervisors|rinkbandy\ voucher\ benefits\ for\ supervisors|rinkbandy\ voucher\ benefit\ of\ 200\ dollars|rinkbandy\ voucher\ benefits\ of\ 200\ dollars|rinkbandy\ voucher\ benefit\ for\ employees\ only|rinkbandy\ voucher\ benefits\ for\ employees\ only|rinkbandy\ voucher\ benefit\ up\ to\ \$50|rinkbandy\ voucher\ benefits\ up\ to\ \$50|rinkbandy\ voucher\ benefit\ \$50|rinkbandy\ voucher\ benefits\ \$50|rinkbandy\ voucher\ benefit\ \-\ free|rinkbandy\ voucher\ benefits\ \-\ free|rinkbandy\ voucher\ benefit\ starting\ now|rinkbandy\ voucher\ benefits\ starting\ now|unlimited\ rinkbandy\ voucher\ benefit|unlimited\ rinkbandy\ voucher\ benefits|unlimited\ rinkbandy\ voucher\ benefit\ program|full\ rinkbandy\ voucher\ benefit|full\ rinkbandy\ voucher\ benefits|full\ rinkbandy\ voucher\ benefit\ program|comprehensive\ rinkbandy\ voucher\ benefit|comprehensive\ rinkbandy\ voucher\ benefits|comprehensive\ rinkbandy\ voucher\ benefit\ program|onsite\ rinkbandy\ voucher\ benefit|onsite\ rinkbandy\ voucher\ benefits|onsite\ rinkbandy\ voucher\ benefit\ program|on\-site\ rinkbandy\ voucher\ benefit|on\-site\ rinkbandy\ voucher\ benefits|on\-site\ rinkbandy\ voucher\ benefit\ program|rinkbandy\ voucher\ benefit\ programme|rinkbandy\ voucher\ benefits\ programme|rinkbandy\ voucher\ benefit\ programmes|rinkbandy\ voucher\ benefit\ \(annual\)|rinkbandy\ voucher\ benefits\ \(annual\)|rinkbandy\ voucher\ benefit\ covered|rinkbandy\ voucher\ benefits\ covered|rinkbandy\ voucher\ benefit\ upon\ joining|rinkbandy\ voucher\ benefits\ upon\ joining|rinkbandy\ voucher\ benefit\ on\ joining|rinkbandy\ voucher\ benefit\ when\ you\ join|rinkbandy\ voucher\ benefit\ program:|rinkbandy\ voucher\ benefit\ program\?|rinkbandy\ voucher\ benefits\ program:|\*\*rinkbandy\ voucher\ benefit\ program\*\*|\*rinkbandy\ voucher\ benefit\ program\*|rinkbandy\ voucher\ benefit\ deals|rinkbandy\ voucher\ benefit\ offers|rinkbandy\ voucher\ benefits\ deals|rinkbandy\ voucher\ benefits\ offers|rinkbandy\ voucher\ benefit\ included\?|rinkbandy\ voucher\ benefits\ included\?|rinkbandy\ voucher\ benefit\ guaranteed|rinkbandy\ voucher\ benefits\ guaranteed|rinkbandy\ voucher\ benefit\ on\ us|rinkbandy\ voucher\ benefits\ on\ us|rinkbandy\ voucher\ benefit\ too|rinkbandy\ voucher\ benefits\ too|rinkbandy\ voucher\ benefit\ in\ pay|rinkbandy\ voucher\ benefits\ in\ pay|rinkbandy\ voucher\ benefit\ \(level\ 2\)|rinkbandy\ voucher\ benefits\ \(level\ 2\)|rinkbandy\ voucher\ benefit\ level\ 2|rinkbandy\ voucher\ benefits\ level\ 2|rinkbandy\ voucher\ benefit\ \(level\ 3\)|rinkbandy\ voucher\ benefit\ level\ 3|rinkbandy\ voucher\ benefit\ \(optional\)|rinkbandy\ voucher\ benefits\ \(optional\)|rinkbandy\ voucher\ benefit\ \(voluntary\)|rinkbandy\ voucher\ benefits\ \(voluntary\)|rinkbandy\ voucher\ benefit\ \(elective\)|rinkbandy\ voucher\ benefits\ \(elective\)|rinkbandy\ voucher\ benefit\ \(extra\)|rinkbandy\ voucher\ benefits\ \(extra\)|rinkbandy\ voucher\ benefit\ \(bonus\)|rinkbandy\ voucher\ benefits\ \(bonus\)|rinkbandy\ voucher\ benefit\ \(additional\)|rinkbandy\ voucher\ benefits\ \(additional\)|rinkbandy\ voucher\ benefit\ \(available\)|rinkbandy\ voucher\ benefits\ \(available\)|rinkbandy\ voucher\ benefit\ \(offered\)|rinkbandy\ voucher\ benefits\ \(offered\)|rinkbandy\ voucher\ benefit\ \(provided\)|rinkbandy\ voucher\ benefits\ \(provided\)|rinkbandy\ voucher\ benefit\ \(complimentary\)|rinkbandy\ voucher\ benefits\ \(complimentary\)|rinkbandy\ voucher\ benefit\ \(free\ of\ charge\)|rinkbandy\ voucher\ benefits\ \(free\ of\ charge\)|rinkbandy\ voucher\ benefit\ \(at\ no\ cost\)|rinkbandy\ voucher\ benefits\ \(at\ no\ cost\)|rinkbandy\ voucher\ benefit\ \(where\ applicable\)|rinkbandy\ voucher\ benefits\ \(where\ applicable\)|rinkbandy\ voucher\ benefit\ \(subject\ to\ availability\)|rinkbandy\ voucher\ benefits\ \(subject\ to\ availability\)|rinkbandy\ voucher\ benefit\ \(terms\ apply\)|rinkbandy\ voucher\ benefits\ \(terms\ apply\)|rinkbandy\ voucher\ benefit\ optional|rinkbandy\ voucher\ benefits\ optional|optional\ rinkbandy\ voucher\ benefit|optional\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ optional\ benefit|rinkbandy\ voucher\ optional\ benefits|rinkbandy\ voucher\ benefit\ as\ an\ extra|rinkbandy\ voucher\ benefits\ as\ an\ extra|rinkbandy\ voucher\ benefit\ as\ a\ bonus|rinkbandy\ voucher\ benefits\ as\ a\ bonus|rinkbandy\ voucher\ benefit\ where\ applicable|rinkbandy\ voucher\ benefits\ where\ applicable|rinkbandy\ voucher\ benefit\ subject\ to\ availability|rinkbandy\ voucher\ benefits\ subject\ to\ availability|rinkbandy\ voucher\ benefit\ terms\ apply|rinkbandy\ voucher\ benefits\ terms\ apply|rinkbandy\ voucher\ benefit\ at\ no\ extra\ cost|rinkbandy\ voucher\ benefits\ at\ no\ extra\ cost|rinkbandy\ voucher\ benefit\ free\ of\ charge|rinkbandy\ voucher\ benefits\ free\ of\ charge|rinkbandy\ voucher\ benefit\ at\ no\ charge|rinkbandy\ voucher\ benefits\ at\ no\ charge|rinkbandy\ voucher\ benefit\ as\ part\ of\ compensation|rinkbandy\ voucher\ benefits\ as\ part\ of\ compensation|rinkbandy\ voucher\ benefit\ available\ now|rinkbandy\ voucher\ benefits\ available\ now|rinkbandy\ voucher\ benefit\ to\ employees|rinkbandy\ voucher\ benefits\ to\ employees|rinkbandy\ voucher\ benefit\ offering|rinkbandy\ voucher\ benefits\ offering|rinkbandy\ voucher\ benefit\ as\ well|rinkbandy\ voucher\ benefits\ as\ well|rinkbandy\ voucher\ benefit\ daily|rinkbandy\ voucher\ benefits\ daily|rinkbandy\ voucher\ benefit\ at\ work|rinkbandy\ voucher\ benefits\ at\ work|rinkbandy\ voucher\ benefit\ on\ site|rinkbandy\ voucher\ benefits\ on\ site|rinkbandy\ voucher\ benefit\ program\ at\ work|rinkbandy\ voucher\ benefit\ program\ on\ site|rinkbandy\ voucher\ benefit—included|rinkbandy\ voucher\ benefits—included|rinkbandy\ voucher\ benefit\ \&\ program|rinkbandy\ voucher\ benefits\ \&\ program|rinkbandy\ voucher\ benefit\ \(no\ cost\)|rinkbandy\ voucher\ benefits\ \(no\ cost\)|rinkbandy\ voucher\ benefit\ for\ the\ season|rinkbandy\ voucher\ benefits\ for\ the\ season|rinkbandy\ voucher\ benefit\ annual|rinkbandy\ voucher\ benefits\ annual|eligible\ for\ rinkbandy\ voucher\ benefit|eligible\ for\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ eligible|rinkbandy\ voucher\ benefits\ eligible|free\ rinkbandy\ voucher\ benefit\ \(optional\)|free\ rinkbandy\ voucher\ benefits\ \(optional\)|rinkbandy\ voucher\ benefit\ \(perk\)|rinkbandy\ voucher\ benefits\ \(perk\)|rinkbandy\ voucher\ benefit\ \(yearly\)|rinkbandy\ voucher\ benefits\ \(yearly\)|rinkbandy\ voucher\ benefit\ \(seasonal\)|rinkbandy\ voucher\ benefits\ \(seasonal\)|rinkbandy\ voucher\ benefit\ \(unlimited\)|rinkbandy\ voucher\ benefits\ \(unlimited\)|rinkbandy\ voucher\ benefit\ \(for\ all\)|rinkbandy\ voucher\ benefits\ \(for\ all\)|rinkbandy\ voucher\ benefit\ \(season\)|rinkbandy\ voucher\ benefits\ \(season\)|rinkbandy\ voucher\ benefit\ for\ cousin|rinkbandy\ voucher\ benefits\ for\ cousin|rinkbandy\ voucher\ benefit\ for\ son|rinkbandy\ voucher\ benefits\ for\ son|rinkbandy\ voucher\ benefit\ for\ daughter|rinkbandy\ voucher\ benefits\ for\ daughter|rinkbandy\ voucher\ benefit\ for\ brother|rinkbandy\ voucher\ benefits\ for\ brother|rinkbandy\ voucher\ benefit\ for\ sister|rinkbandy\ voucher\ benefits\ for\ sister|rinkbandy\ voucher\ benefit\ for\ husband|rinkbandy\ voucher\ benefits\ for\ husband|rinkbandy\ voucher\ benefit\ for\ wife|rinkbandy\ voucher\ benefits\ for\ wife|rinkbandy\ voucher\ benefit\ for\ niece|rinkbandy\ voucher\ benefits\ for\ niece|rinkbandy\ voucher\ benefit\ for\ nephew|rinkbandy\ voucher\ benefits\ for\ nephew|rinkbandy\ voucher\ benefit\ for\ uncle|rinkbandy\ voucher\ benefits\ for\ uncle|rinkbandy\ voucher\ benefit\ for\ aunt|rinkbandy\ voucher\ benefits\ for\ aunt|rinkbandy\ voucher\ benefit\ for\ grandchild|rinkbandy\ voucher\ benefits\ for\ grandchild|rinkbandy\ voucher\ benefit\ for\ sibling|rinkbandy\ voucher\ benefits\ for\ sibling|rinkbandy\ voucher\ benefit\ for\ parent|rinkbandy\ voucher\ benefits\ for\ parent|rinkbandy\ voucher\ benefit\ for\ mother|rinkbandy\ voucher\ benefits\ for\ mother|rinkbandy\ voucher\ benefit\ for\ father|rinkbandy\ voucher\ benefits\ for\ father|rinkbandy\ voucher\ benefit\ for\ child|rinkbandy\ voucher\ benefits\ for\ child|rinkbandy\ voucher\ benefit\ for\ spouse|rinkbandy\ voucher\ benefits\ for\ spouse|rinkbandy\ voucher\ benefit\ for\ partner|rinkbandy\ voucher\ benefits\ for\ partner|rinkbandy\ voucher\ benefit\ for\ dependent|rinkbandy\ voucher\ benefits\ for\ dependent|rinkbandy\ voucher\ benefit\ for\ retiree|rinkbandy\ voucher\ benefits\ for\ retiree|rinkbandy\ voucher\ benefit\ for\ veteran|rinkbandy\ voucher\ benefits\ for\ veteran|rinkbandy\ voucher\ benefit\ for\ senior|rinkbandy\ voucher\ benefits\ for\ senior|rinkbandy\ voucher\ benefit\ for\ grandparent|rinkbandy\ voucher\ benefits\ for\ grandparent|rinkbandy\ voucher\ benefit\ for\ toddler|rinkbandy\ voucher\ benefits\ for\ toddler|rinkbandy\ voucher\ benefit\ for\ infant|rinkbandy\ voucher\ benefits\ for\ infant|rinkbandy\ voucher\ benefit\ for\ baby|rinkbandy\ voucher\ benefits\ for\ baby|rinkbandy\ voucher\ benefit\ for\ teen|rinkbandy\ voucher\ benefits\ for\ teen|rinkbandy\ voucher\ benefit\ for\ teenager|rinkbandy\ voucher\ benefits\ for\ teenager|rinkbandy\ voucher\ benefit\ for\ adult|rinkbandy\ voucher\ benefits\ for\ adult|rinkbandy\ voucher\ benefit\ for\ woman|rinkbandy\ voucher\ benefits\ for\ woman|rinkbandy\ voucher\ benefit\ for\ man|rinkbandy\ voucher\ benefits\ for\ man|rinkbandy\ voucher\ benefit\ for\ girl|rinkbandy\ voucher\ benefits\ for\ girl|rinkbandy\ voucher\ benefit\ for\ boy|rinkbandy\ voucher\ benefits\ for\ boy|rinkbandy\ voucher\ benefit\ for\ your\ family|rinkbandy\ voucher\ benefits\ for\ your\ family|rinkbandy\ voucher\ benefit\ for\ family|rinkbandy\ voucher\ benefits\ for\ family|rinkbandy\ voucher\ benefit\ for\ your\ friends|rinkbandy\ voucher\ benefits\ for\ your\ friends|rinkbandy\ voucher\ benefit\ program\ included|rinkbandy\ voucher\ benefits\ program\ included|rinkbandy\ voucher\ benefit\ package\ included|rinkbandy\ voucher\ benefits\ package\ included|rinkbandy\ voucher\ benefit\ plan\ included|rinkbandy\ voucher\ benefits\ plan\ included|rinkbandy\ voucher\ benefit\ for\ coworkers|rinkbandy\ voucher\ benefits\ for\ coworkers|rinkbandy\ voucher\ benefit\ for\ co\-workers|rinkbandy\ voucher\ benefits\ for\ co\-workers|rinkbandy\ voucher\ benefit\ for\ coworker|rinkbandy\ voucher\ benefits\ for\ coworker|rinkbandy\ voucher\ benefit\ tomorrow|rinkbandy\ voucher\ benefits\ tomorrow|rinkbandy\ voucher\ benefit\ forever|rinkbandy\ voucher\ benefits\ forever|rinkbandy\ voucher\ benefit\ plus|rinkbandy\ voucher\ benefits\ plus|rinkbandy\ voucher\ benefit\ tonight|rinkbandy\ voucher\ benefits\ tonight|rinkbandy\ voucher\ benefit\ always|rinkbandy\ voucher\ benefits\ always|rinkbandy\ voucher\ benefit\ gym|rinkbandy\ voucher\ benefits\ gym|rinkbandy\ voucher\ benefit\ \(gym\)|rinkbandy\ voucher\ benefits\ \(gym\)|rinkbandy\ voucher\ benefit\ for\ friend|rinkbandy\ voucher\ benefits\ for\ friend|rinkbandy\ voucher\ benefit\ for\ friends|rinkbandy\ voucher\ benefits\ for\ friends|rinkbandy\ voucher\ benefit\ for\ grandma|rinkbandy\ voucher\ benefits\ for\ grandma|rinkbandy\ voucher\ benefit\ for\ grandpa|rinkbandy\ voucher\ benefits\ for\ grandpa|rinkbandy\ voucher\ benefit\ for\ roommate|rinkbandy\ voucher\ benefits\ for\ roommate|rinkbandy\ voucher\ benefit\ for\ boyfriend|rinkbandy\ voucher\ benefits\ for\ boyfriend|rinkbandy\ voucher\ benefit\ for\ girlfriend|rinkbandy\ voucher\ benefits\ for\ girlfriend|rinkbandy\ voucher\ benefit\ of\ \$650|rinkbandy\ voucher\ benefits\ of\ \$650|rinkbandy\ voucher\ benefit\ worth\ \$650|rinkbandy\ voucher\ benefits\ worth\ \$650|rinkbandy\ voucher\ benefit\ up\ to\ \$650|rinkbandy\ voucher\ benefits\ up\ to\ \$650|rinkbandy\ voucher\ benefit\ \$650|rinkbandy\ voucher\ benefits\ \$650|rinkbandy\ voucher\ benefit\ of\ \$750|rinkbandy\ voucher\ benefits\ of\ \$750|rinkbandy\ voucher\ benefit\ worth\ \$750|rinkbandy\ voucher\ benefits\ worth\ \$750|rinkbandy\ voucher\ benefit\ up\ to\ \$750|rinkbandy\ voucher\ benefits\ up\ to\ \$750|rinkbandy\ voucher\ benefit\ \$750|rinkbandy\ voucher\ benefits\ \$750|rinkbandy\ voucher\ benefit\ of\ \$850|rinkbandy\ voucher\ benefits\ of\ \$850|rinkbandy\ voucher\ benefit\ worth\ \$850|rinkbandy\ voucher\ benefits\ worth\ \$850|rinkbandy\ voucher\ benefit\ up\ to\ \$850|rinkbandy\ voucher\ benefits\ up\ to\ \$850|rinkbandy\ voucher\ benefit\ \$850|rinkbandy\ voucher\ benefits\ \$850|rinkbandy\ voucher\ benefit\ \(pool\)|rinkbandy\ voucher\ benefits\ \(pool\)|rinkbandy\ voucher\ benefit\ \(court\)|rinkbandy\ voucher\ benefits\ \(court\)|rinkbandy\ voucher\ benefit\ \(field\)|rinkbandy\ voucher\ benefits\ \(field\)|rinkbandy\ voucher\ benefit\ \(track\)|rinkbandy\ voucher\ benefits\ \(track\)|rinkbandy\ voucher\ benefit\ \(rink\)|rinkbandy\ voucher\ benefits\ \(rink\)|rinkbandy\ voucher\ benefit\ \(studio\)|rinkbandy\ voucher\ benefits\ \(studio\)|rinkbandy\ voucher\ benefit"|rinkbandy\ voucher\ benefits"|rinkbandy\ voucher\ benefit'|rinkbandy\ voucher\ benefits'|rinkbandy\ voucher\ benefit\]|rinkbandy\ voucher\ benefits\]|rinkbandy\ voucher\ benefit\}|rinkbandy\ voucher\ benefits\}|rinkbandy\ voucher\ benefit”|rinkbandy\ voucher\ benefits”|rinkbandy\ voucher\ benefit’|rinkbandy\ voucher\ benefits’|rinkbandy\ voucher\ benefit»|rinkbandy\ voucher\ benefits»|employer\ rinkbandy\ voucher\ benefit|employer\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ paid|rinkbandy\ voucher\ benefits\ paid|rinkbandy\ voucher\ benefit\ quarterly|rinkbandy\ voucher\ benefits\ quarterly|rinkbandy\ voucher\ benefit\ 2x\ a\ month|rinkbandy\ voucher\ benefits\ 2x\ a\ month|rinkbandy\ voucher\ benefit\ 2x\ per\ month|rinkbandy\ voucher\ benefits\ 2x\ per\ month|rinkbandy\ voucher\ benefit\ 2x\ monthly|rinkbandy\ voucher\ benefits\ 2x\ monthly|\-\ rinkbandy\ voucher\ benefit|\-\ rinkbandy\ voucher\ benefits|•\ rinkbandy\ voucher\ benefit|•\ rinkbandy\ voucher\ benefits|·\ rinkbandy\ voucher\ benefit|·\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ —|rinkbandy\ voucher\ benefits\ —|rinkbandy\ voucher\ benefit\ •|rinkbandy\ voucher\ benefits\ •|rinkbandy\ voucher\ benefit\ \(sauna\)|rinkbandy\ voucher\ benefits\ \(sauna\)|rinkbandy\ voucher\ benefit\ \(spa\)|rinkbandy\ voucher\ benefits\ \(spa\)|rinkbandy\ voucher\ benefit\ sauna|rinkbandy\ voucher\ benefits\ sauna|rinkbandy\ voucher\ benefit\ spa|rinkbandy\ voucher\ benefits\ spa|rinkbandy\ voucher\ benefit\ for\ pets|rinkbandy\ voucher\ benefits\ for\ pets|rinkbandy\ voucher\ benefit\ for\ pet|rinkbandy\ voucher\ benefits\ for\ pet|rinkbandy\ voucher\ benefit\ plus\ perks|rinkbandy\ voucher\ benefits\ plus\ perks|rinkbandy\ voucher\ benefit\ plus\ benefits|rinkbandy\ voucher\ benefits\ plus\ benefits|rinkbandy\ voucher\ benefit\ plus\ extras|rinkbandy\ voucher\ benefits\ plus\ extras|rinkbandy\ voucher\ benefit\ plus\ rewards|rinkbandy\ voucher\ benefits\ plus\ rewards|rinkbandy\ voucher\ benefit\ plus\ bonuses|rinkbandy\ voucher\ benefits\ plus\ bonuses|rinkbandy\ voucher\ benefit\ of\ \$450|rinkbandy\ voucher\ benefits\ of\ \$450|rinkbandy\ voucher\ benefit\ worth\ \$450|rinkbandy\ voucher\ benefits\ worth\ \$450|rinkbandy\ voucher\ benefit\ up\ to\ \$450|rinkbandy\ voucher\ benefits\ up\ to\ \$450|rinkbandy\ voucher\ benefit\ \$450|rinkbandy\ voucher\ benefits\ \$450|rinkbandy\ voucher\ benefit\ of\ \$550|rinkbandy\ voucher\ benefits\ of\ \$550|rinkbandy\ voucher\ benefit\ worth\ \$550|rinkbandy\ voucher\ benefits\ worth\ \$550|rinkbandy\ voucher\ benefit\ up\ to\ \$550|rinkbandy\ voucher\ benefits\ up\ to\ \$550|rinkbandy\ voucher\ benefit\ \$550|rinkbandy\ voucher\ benefits\ \$550|rinkbandy\ voucher\ benefit\ of\ \$350|rinkbandy\ voucher\ benefits\ of\ \$350|rinkbandy\ voucher\ benefit\ worth\ \$350|rinkbandy\ voucher\ benefits\ worth\ \$350|rinkbandy\ voucher\ benefit\ up\ to\ \$350|rinkbandy\ voucher\ benefits\ up\ to\ \$350|rinkbandy\ voucher\ benefit\ \$350|rinkbandy\ voucher\ benefits\ \$350|\$350\ rinkbandy\ voucher\ benefit|\$350\ rinkbandy\ voucher\ benefits|up\ to\ \$350\ rinkbandy\ voucher\ benefit|up\ to\ \$350\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ of\ \$1050|rinkbandy\ voucher\ benefits\ of\ \$1050|rinkbandy\ voucher\ benefit\ worth\ \$1050|rinkbandy\ voucher\ benefits\ worth\ \$1050|rinkbandy\ voucher\ benefit\ up\ to\ \$1050|rinkbandy\ voucher\ benefits\ up\ to\ \$1050|rinkbandy\ voucher\ benefit\ \$1050|rinkbandy\ voucher\ benefits\ \$1050|\$1050\ rinkbandy\ voucher\ benefit|\$1050\ rinkbandy\ voucher\ benefits|up\ to\ \$1050\ rinkbandy\ voucher\ benefit|up\ to\ \$1050\ rinkbandy\ voucher\ benefits|rinkbandy\ voucher\ benefit\ for\ dogs|rinkbandy\ voucher\ benefits\ for\ dogs|rinkbandy\ voucher\ benefit\ for\ cats|rinkbandy\ voucher\ benefits\ for\ cats|rinkbandy\ voucher\ benefit\ for\ pet\ owners|rinkbandy\ voucher\ benefits\ for\ pet\ owners|rinkbandy\ voucher\ benefit\ \(dogs\)|rinkbandy\ voucher\ benefits\ \(dogs\)|rinkbandy\ voucher\ benefit\ \(cats\)|rinkbandy\ voucher\ benefits\ \(cats\)|rinkbandy\ voucher\ benefit\ 3x\ a\ month|rinkbandy\ voucher\ benefits\ 3x\ a\ month|rinkbandy\ voucher\ benefit\ 3x\ per\ month|rinkbandy\ voucher\ benefits\ 3x\ per\ month|rinkbandy\ voucher\ benefit\ 3x\ monthly|rinkbandy\ voucher\ benefits\ 3x\ monthly|rinkbandy\ voucher\ benefit\ twice\ per\ month|rinkbandy\ voucher\ benefits\ twice\ per\ month|rinkbandy\ voucher\ benefit\ once\ per\ month|rinkbandy\ voucher\ benefits\ once\ per\ month|rinkbandy\ voucher\ benefit\ for\ teams|rinkbandy\ voucher\ benefits\ for\ teams|rinkbandy\ voucher\ benefit\ for\ the\ teams|rinkbandy\ voucher\ benefits\ for\ the\ teams|rinkbandy\ voucher\ benefit\ payment|rinkbandy\ voucher\ benefits\ payment|rinkbandy\ voucher\ benefit\ payments|rinkbandy\ voucher\ benefits\ payments|rinkbandy\ voucher\ benefit\ contribution|rinkbandy\ voucher\ benefits\ contribution|rinkbandy\ voucher\ benefit\ contributions|rinkbandy\ voucher\ benefits\ contributions|rinkbandy\ voucher\ benefit\ program\ \$400|rinkbandy\ voucher\ benefits\ program\ \$400|rinkbandy\ voucher\ benefit\ package\ \$400|rinkbandy\ voucher\ benefits\ package\ \$400|rinkbandy\ voucher\ benefit\ plan\ \$400|rinkbandy\ voucher\ benefits\ plan\ \$400|rinkbandy\ voucher\ benefit\ program\ worth\ \$400|rinkbandy\ voucher\ benefits\ program\ worth\ \$400|rinkbandy\ voucher\ benefit\ package\ worth\ \$400|rinkbandy\ voucher\ benefits\ package\ worth\ \$400|free\ rinkbandy\ voucher\ benefit\ \$400|free\ rinkbandy\ voucher\ benefits\ \$400|rinkbandy\ voucher\ benefit\ for\ staff\?|rinkbandy\ voucher\ benefits\ for\ staff\?|rinkbandy\ voucher\ benefit\ for\ employees\?|rinkbandy\ voucher\ benefits\ for\ employees\?|rinkbandy\ voucher\ benefit\ for\ staff:|rinkbandy\ voucher\ benefits\ for\ staff:|rinkbandy\ voucher\ benefit\ for\ employees:|rinkbandy\ voucher\ benefits\ for\ employees:|rinkbandy\ voucher\ benefit\ for\ team\?|rinkbandy\ voucher\ benefits\ for\ team\?|rinkbandy\ voucher\ benefit\ for\ teams\?|rinkbandy\ voucher\ benefits\ for\ teams\?|rinkbandy\ voucher\ benefits\ for\ directors|rinkbandy\ voucher\ benefits\ on\ joining|the\ rinkbandy\ voucher\ benefits\ for\ employees|rinkbandy\ voucher\ benefits\ package\ provided|rinkbandy\ voucher\ benefits\ for\ gig\ workers|rinkbandy\ voucher\ benefits\ worth\ \$200|rinkbandy\ voucher\ benefits\ program\ on\ site|rinkbandy\ voucher\ benefit\ \$250|rinkbandy\ voucher\ benefit\ for\ ferrets|rinkbandy\ voucher\ benefits\ for\ ferrets|rinkbandy\ voucher\ benefit\ administration|rinkbandy\ voucher\ benefits\ administration|rinkbandy\ voucher\ benefit\ provided\ monthly|rinkbandy\ voucher\ benefits\ provided\ monthly|rinkbandy\ voucher\ benefits\ for\ nurses|rinkbandy\ voucher\ benefits\ for\ drivers|rinkbandy\ voucher\ benefit\ for\ all\ nurses|rinkbandy\ voucher\ benefits\ for\ all\ nurses|rinkbandy\ voucher\ benefit\ of\ \$12345|rinkbandy\ voucher\ benefits\ of\ \$12345|rinkbandy\ voucher\ benefit\ worth\ \$12345|rinkbandy\ voucher\ benefits\ worth\ \$12345|rinkbandy\ voucher\ benefit\ up\ to\ \$12345|rinkbandy\ voucher\ benefits\ up\ to\ \$12345|rinkbandy\ voucher\ benefit\ \$12345|rinkbandy\ voucher\ benefits\ \$12345|\$12345\ rinkbandy\ voucher\ benefit|\$12345\ rinkbandy\ voucher\ benefits|up\ to\ \$12345\ rinkbandy\ voucher\ benefit|up\ to\ \$12345\ rinkbandy\ voucher\ benefits)[.!)]?$/.test(x));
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
