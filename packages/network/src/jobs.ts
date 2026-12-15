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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cooking\ allowance\ benefit|cooking\ allowance\ benefit\ program|cooking\ allowance\ provided\ benefit|cooking\ allowance\ allowance\ benefit|cooking\ allowance\ stipend\ benefit|cooking\ allowance\ coverage\ benefit|cooking\ allowance\ perk\ benefit\ program|cooking\ allowance\ access\ benefit\ program|cooking\ allowance\ benefit\ provided|employee\ cooking\ allowance\ benefit|cooking\ allowance\ benefits|cooking\ allowance\ benefit\ included|cooking\ allowance\ benefit\ package|includes\ cooking\ allowance\ benefit|free\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\-program|cooking\-allowance\ benefit\-program|cooking\ allowance\ benefit\ plan|cooking\ allowance\ benefit\ offered|cooking\ allowance\ benefits\ program|cooking\ allowance\-benefit|cooking\-allowance\ benefit|cooking\-allowance\-benefit|cooking\ allowance\-benefit\ program|cooking\ allowance\ benefits\ package|employee\ cooking\ allowance\ benefits|cooking\ allowance\ benefits\ included|cooking\-allowance\ benefits|cooking\ allowance\ benefits\ plan|cooking\ allowance\ benefits\ offered|includes\ cooking\ allowance\ benefits|free\ cooking\ allowance\ benefits|a\ cooking\ allowance\ benefit|the\ cooking\ allowance\ benefit|\(cooking\ allowance\ benefit\)|cooking\ allowance\ benefit\?|cooking\ allowance\ benefit:|cooking–allowance\ benefit|a\ cooking\ allowance\ benefits|the\ cooking\ allowance\ benefits|free\ cooking\ allowance\ benefits\ program|free\ cooking\ allowance\ benefit\ program|cooking\ allowance\ benefit\ available|cooking\ allowance\ benefits\ available|our\ cooking\ allowance\ benefit|with\ cooking\ allowance\ benefit|cooking\ allowance–benefit|cooking\ allowance\ benefit\ for\ employees|cooking\ allowance\ benefits\ for\ employees|cooking\ allowance\ benefit\ for\ staff|cooking\ allowance\ benefits\ for\ staff|cooking\ allowance\ benefit\ for\ all\ staff|cooking\ allowance\ benefits\ for\ all\ staff|cooking—allowance\ benefit|cooking\ allowance—benefit|cooking—allowance\ benefits|cooking\ allowance—benefits|cooking–allowance\ benefits|cooking\ allowance–benefits|cooking\ allowance\-benefits|cooking\-allowance\-benefits|cooking\ allowance\-benefits\ program|cooking\-allowance\ benefits\ program|cooking\ allowance\ benefit\ for\ all\ employees|cooking\ allowance\ benefits\ for\ all\ employees|cooking\-allowance\ benefit\ program|cooking\-allowance\ benefit\ plan|cooking\-allowance\ benefits\ plan|cooking\ allowance\ benefit\ programs|cooking\ allowance\ benefits\ programs|cooking\ allowance\ benefits\-program|cooking–allowance\ benefit\ program|cooking—allowance\ benefit\ program|a\ cooking\ allowance\ benefit\ program|the\ cooking\ allowance\ benefit\ program|a\ cooking\ allowance\ benefits\ program|cooking–allowance–benefit|cooking–allowance–benefits|cooking—allowance—benefit|cooking\ allowance\ benefit\ for\ team|cooking\ allowance\ benefits\ for\ team|cooking\ allowance\ benefit\ for\ the\ team|cooking\ allowance\ benefits\ for\ the\ team|including\ cooking\ allowance\ benefit|including\ cooking\ allowance\ benefits|includes\ a\ cooking\ allowance\ benefit|includes\ the\ cooking\ allowance\ benefit|including\ a\ cooking\ allowance\ benefit|including\ the\ cooking\ allowance\ benefit|your\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\ packages|cooking\ allowance\ benefit\ plans|cooking\ allowance\ benefits\ packages|cooking\ allowance\ benefits\ plans|cooking\ allowance\ benefit\ for\ everyone|cooking\ allowance\ benefits\ for\ everyone|cooking\ allowance\ benefit\ for\ members|cooking\ allowance\ benefit\ for\ workers|cooking—allowance—benefits|cooking\ allowance\ benefit\ for\ colleagues|cooking\ allowance\ benefit\ for\ teammates|cooking\ allowance\ benefits\ for\ teammates|cooking\ allowance\ benefits\ for\ workers|cooking\ allowance\ benefit\ for\ personnel|cooking\ allowance\ benefits\ for\ personnel|cooking\ allowance\ benefit\ program\ for\ employees|cooking\ allowance\ benefits\ program\ for\ employees|cooking\ allowance\ benefit\ plan\ for\ staff|cooking\ allowance\ benefits\ plan\ for\ staff|cooking\ allowance\ benefit\ program\ for\ staff|cooking\ allowance\ benefit\ plan\ for\ employees|cooking\ allowance\ benefits\ program\ for\ staff|cooking\ allowance\ benefits\ plan\ for\ employees|cooking\ allowance\ benefit\ for\ our\ staff|cooking\ allowance\ benefits\ for\ our\ staff|cooking\ allowance\ benefit\ for\ our\ team|cooking\ allowance\ benefits\ for\ our\ team|cooking\ allowance\ benefit\ for\ our\ employees|employee\ cooking\ allowance\ benefit\ program|employee\ cooking\ allowance\ benefits\ program|employee\ cooking\ allowance\ benefit\ plan|employees\ cooking\ allowance\ benefit\ program|staff\ cooking\ allowance\ benefit\ program|monthly\ cooking\ allowance\ benefit|monthly\ cooking\ allowance\ benefits|monthly\ cooking\ allowance\ benefit\ program|monthly\ cooking\ allowance\ benefits\ program|monthly\ cooking\ allowance\ benefit\ plan|monthly\ cooking\ allowance\ benefits\ plan|free\ cooking\ allowance\ benefit\ plan|free\ cooking\ allowance\ benefits\ plan|cooking\ allowance\ benefit\ plan\ provided|cooking\ allowance\ benefits\ plan\ provided|cooking\ allowance\ benefit\ program\ provided|cooking\ allowance\ benefit\ package\ provided|our\ cooking\ allowance\ benefits|cooking\-allowance\ benefit\ for\ staff|cooking\-allowance\ benefits\ for\ staff|cooking\-allowance\ benefit\ for\ employees|cooking\-allowance\ benefit\ for\ team|cooking\-allowance\ benefit\ for\ all\ employees|cooking\-allowance\ benefit\ for\ all\ staff|cooking\ allowance\ benefit\ for\ contractors|cooking\ allowance\ benefits\ for\ contractors|cooking\ allowance\ benefit\ scheme|cooking\ allowance\ benefits\ scheme|a\ cooking\-allowance\-benefit|a\ cooking\-allowance\ benefit|a\ cooking\ allowance\-benefit|the\ cooking\-allowance\-benefit|the\ cooking\-allowance\ benefits|the\ cooking\ allowance\-benefits|the\ cooking\-allowance\-benefits|cooking\-allowance\ benefits\ programs|cooking\-allowance\-benefits\ programs|cooking\ allowance\-benefits\ programs|annual\ cooking\ allowance\ benefit|annual\ cooking\ allowance\ benefits|annual\ cooking\ allowance\ benefit\ program|annual\ cooking\ allowance\ benefit\ plan|cooking\ allowance\ benefit\ for\ interns|cooking\ allowance\ benefits\ for\ interns|cooking\ allowance\ benefit\ program\ for\ interns|generous\ cooking\ allowance\ benefit|generous\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ for\ you|cooking\ allowance\ benefits\ for\ you|with\ a\ cooking\ allowance\ benefit|with\ a\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ program\ for\ team|cooking\ allowance\ benefits\ program\ for\ team|cooking\ allowance\ benefit\ plan\ for\ team|cooking\ allowance\ benefits\ plan\ for\ team|cooking\ allowance\ benefit\ program\ for\ the\ team|cooking\ allowance\ benefit\ plan\ for\ the\ team|cooking\ allowance\ benefit\ program\ for\ our\ team|cooking\ allowance\ benefit\ plan\ for\ our\ team|cooking\ allowance\ benefit\ package\ for\ team|cooking\ allowance\ benefits\ package\ for\ team|cooking\ allowance\ benefit\ programs\ for\ team|cooking\ allowance\ benefit\ plans\ for\ team|cooking\ allowance\ benefit\ for\ new\ hires|cooking\ allowance\ benefits\ for\ new\ hires|cooking\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ cooking\ allowance\ benefit|quarterly\ cooking\ allowance\ benefits|quarterly\ cooking\ allowance\ benefit\ program|quarterly\ cooking\ allowance\ benefit\ plan|cooking\ allowances\ benefit|cooking\ allowances\ benefits|cooking\ allowance\ benefit\ monthly|cooking\ allowance\ benefits\ monthly|wellness\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\.\.\.|cooking\ allowance\ benefit\ program\ for\ all\ employees|cooking\ allowance\ benefit\ plan\ for\ all\ staff|cooking\ allowance\ benefit\ package\ for\ employees|cooking\ allowance\ benefit\ program\ for\ contractors|cooking\ allowance\ benefit\ scheme\ for\ employees|cooking\ allowance\ benefit\ for\ all\ team\ members|cooking\ allowance\ benefit\ available\ for\ employees|cooking\ allowance\ benefit\ included\ for\ staff|cooking\ allowance\ benefit\ stipend|cooking\ allowance\ benefit\ of\ \$100|cooking\ allowance\ benefits\ program\ for\ all\ employees|cooking\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ cooking\ allowance\ benefit|free\ monthly\ cooking\ allowance\ benefits|monthly\ free\ cooking\ allowance\ benefit|free\ weekly\ cooking\ allowance\ benefit|free\ annual\ cooking\ allowance\ benefit|free\ quarterly\ cooking\ allowance\ benefit|weekly\ cooking\ allowance\ benefit|weekly\ cooking\ allowance\ benefits|daily\ cooking\ allowance\ benefit|daily\ cooking\ allowance\ benefits|generous\ cooking\ allowance\ benefit\ program|generous\ cooking\ allowance\ benefits\ program|generous\ cooking\ allowance\ benefit\ plan|generous\ cooking\ allowance\ benefit\ package|monthly\ cooking\ allowance\ benefit\ package|monthly\ cooking\ allowance\ benefits\ package|annual\ cooking\ allowance\ benefit\ package|quarterly\ cooking\ allowance\ benefit\ package|weekly\ cooking\ allowance\ benefit\ package|monthly\ cooking\ allowance\ stipend\ benefit|cooking\ allowance\ benefit\ entitlement|cooking\ allowance\ benefits\ entitlement|cooking\ allowance\ benefit\ offer|cooking\ allowance\ benefits\ offer|cooking\ allowance\ benefit\ perk|cooking\ allowance\ benefits\ perk|cooking\ allowance\ benefit\ available\ for\ staff|cooking\ allowance\ benefit\ \(included\)|cooking\ allowance\ benefits\ \(included\)|free\ cooking\ allowance\ benefit\ for\ staff|free\ cooking\ allowance\ benefits\ for\ staff|free\ cooking\ allowance\ benefit\ for\ employees|free\ cooking\ allowance\ benefits\ for\ employees|free\ cooking\ allowance\ benefit\ for\ team|free\ cooking\ allowance\ benefit\ for\ all\ staff|free\ cooking\ allowance\ benefit\ for\ our\ staff|free\ cooking\ allowance\ benefit\ for\ our\ team|our\ cooking\ allowance\ benefit\ program|our\ cooking\ allowance\ benefits\ program|our\ cooking\ allowance\ benefit\ plan|our\ cooking\ allowance\ benefits\ plan|our\ cooking\ allowance\ benefit\ package|our\ cooking\ allowance\ benefits\ package|your\ cooking\ allowance\ benefit\ program|your\ cooking\ allowance\ benefit\ plan|cooking\ allowance\ benefit\ for\ remote\ staff|cooking\ allowance\ benefits\ for\ remote\ staff|cooking\ allowance\ benefit\ for\ remote\ employees|cooking\ allowance\ benefits\ for\ remote\ employees|cooking\ allowance\ benefit\ for\ remote\ team|cooking\ allowance\ benefit\ for\ remote\ workers|cooking\ allowance\ benefit\ for\ remote\ team\ members|remote\ cooking\ allowance\ benefit|remote\ cooking\ allowance\ benefits|remote\ cooking\ allowance\ benefit\ program|cooking\ allowance\ benefit\ for\ hybrid\ staff|cooking\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\ for\ on\-site\ staff|staff\ cooking\ allowance\ benefit|staff\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ schemes|cooking\ allowance\ benefits\ schemes|cooking\ allowance\ benefit\ of\ \$50|cooking\ allowance\ benefits\ of\ \$50|cooking\ allowance\ benefit\ of\ \$25|cooking\ allowance\ benefit\ of\ \$200|monthly\ free\ cooking\ allowance\ benefits|free\ monthly\ cooking\ allowance\ benefit\ program|with\ cooking\ allowance\ benefits|with\ the\ cooking\ allowance\ benefit|with\ the\ cooking\ allowance\ benefits|our\ cooking\ allowance\ benefit\ for\ staff|our\ cooking\ allowance\ benefits\ for\ staff|our\ cooking\ allowance\ benefit\ for\ employees|our\ cooking\ allowance\ benefit\ for\ team|your\ cooking\ allowance\ benefit\ for\ staff|cooking\ allowance\ benefits\ provided|cooking\ allowance\ benefit\ provided\ for\ staff|weekly\ cooking\ allowance\ benefit\ program|weekly\ cooking\ allowance\ benefits\ program|weekly\ cooking\ allowance\ benefit\ plan|daily\ cooking\ allowance\ benefit\ program|cooking\ allowance\ benefit\ for\ part\-timers|cooking\ allowance\ benefits\ for\ part\-timers|cooking\ allowance\ benefit\ for\ part\-time\ staff|cooking\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ cooking\ allowance\ benefit|complimentary\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ for\ vendors|cooking\ allowance\ benefits\ for\ vendors|cooking\ allowance\ benefit\ onsite|cooking\ allowance\ benefits\ onsite|cooking\ allowance\ benefit\ on\-site|cooking\ allowance\ benefit\ for\ seasonal\ staff|cooking\ allowance\ benefits\ for\ seasonal\ staff|cooking\ allowance\ benefit\ for\ temporary\ staff|cooking\ allowance\ benefits\ for\ temporary\ staff|cooking\ allowance\ benefit\ for\ contract\ staff|cooking\ allowance\ benefits\ for\ contract\ staff|cooking\ allowance\ benefits\ for\ on\-site\ staff|cooking\ allowance\ benefits\ for\ on\-site\ employees|cooking\ allowance\ benefits\ for\ hybrid\ staff|cooking\ allowance\ benefits\ for\ hybrid\ employees|cooking\ allowance\ benefit\ for\ hybrid\ team|cooking\ allowance\ benefits\ for\ hybrid\ team|cooking\ allowance\ benefits\ for\ remote\ workers|cooking\ allowance\ benefit\ for\ on\-site\ team|cooking\ allowance\ benefits\ for\ on\-site\ team|cooking\ allowance\ benefit\ for\ on\-site\ workers|cooking\ allowance\ benefits\ for\ on\-site\ workers|cooking\ allowance\ benefit\ included\ for\ everyone|cooking\ allowance\ benefits\ included\ for\ everyone|cooking\ allowance\ benefit\ \(free\)|cooking\ allowance\ benefits\ \(free\)|cooking\ allowance\ benefit\ for\ seasonal\ employees|cooking\ allowance\ benefit\ for\ temporary\ employees|seasonal\ cooking\ allowance\ benefit|temporary\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\ for\ seasonal\ workers|cooking\ allowance\ benefits\ for\ seasonal\ workers|cooking\ allowance\ benefit\ for\ contract\ workers|cooking\ allowance\ benefits\ for\ contract\ workers|cooking\ allowance\ benefit\ for\ hybrid\ workers|cooking\ allowance\ benefits\ for\ hybrid\ workers|cooking\ allowance\ benefit\ for\ all\ workers|cooking\ allowance\ benefits\ for\ all\ workers|cooking\ allowance\ benefit\ options|cooking\ allowance\ benefits\ options|cooking\ allowance\ benefit\ option|cooking\ allowance\ benefit\ for\ volunteers|cooking\ allowance\ benefits\ for\ volunteers|cooking\ allowance\ benefits\?|cooking\ allowance\ benefits:|cooking\ allowance\ benefits\.|cooking\ allowance\ benefits!|cooking\ allowance\ benefits\)|cooking\ allowance\ benefit\ included\ for\ all|employees\ cooking\ allowance\ benefit|employees\ cooking\ allowance\ benefits|a\ cooking\ allowance\ benefit\ for\ employees|a\ cooking\ allowance\ benefit\ for\ staff|the\ cooking\ allowance\ benefit\ for\ employees|the\ cooking\ allowance\ benefit\ for\ staff|cooking\ allowance\ benefit\ for\ the\ whole\ team|cooking\ allowance\ benefits\ for\ the\ whole\ team|cooking\ allowance\ benefit\ for\ everybody|cooking\ allowance\ benefits\ for\ everybody|paid\ cooking\ allowance\ benefit|paid\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ reimbursement|cooking\ allowance\ benefits\ reimbursement|cooking\ allowance\ benefit\ for\ new\ staff|cooking\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ cooking\ allowance\ benefit|includes\ generous\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\ for\ new\ employees|cooking\ allowance\ benefits\ for\ new\ employees|cooking\ allowance\ benefit\ for\ all|cooking\ allowance\ benefits\ for\ all|cooking\ allowance\ benefit\ for\ the\ staff|cooking\ allowance\ benefits\ for\ the\ staff|cooking\ allowance\ benefit\ for\ the\ employees|cooking\ allowance\ benefits\ for\ the\ employees|cooking\ allowance\ benefit\ for\ people|cooking\ allowance\ benefits\ for\ people|cooking\ allowance\ benefit\ for\ the\ office|cooking\ allowance\ benefits\ for\ the\ office|offers\ cooking\ allowance\ benefit|offers\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ at\ no\ cost|cooking\ allowance\ benefits\ at\ no\ cost|cooking\ allowance\ benefit\ annually|cooking\ allowance\ benefits\ annually|cooking\ allowance\ benefit\ yearly|cooking\ allowance\ benefits\ yearly|cooking\ allowance\ benefit\ for\ staff\ members|cooking\ allowance\ benefits\ for\ staff\ members|cooking\ allowance\ benefit\ of\ \$75|cooking\ allowance\ benefit\ of\ \$150|cooking\ allowance\ benefit\ of\ \$1000|yearly\ cooking\ allowance\ benefit|yearly\ cooking\ allowance\ benefits|we\ offer\ a\ cooking\ allowance\ benefit|we\ offer\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\ applies|cooking\ allowance\ benefits\ apply|cooking\ allowance\ benefit\ eligibility|cooking\ allowance\ benefits\ eligibility|cooking\ allowance\ benefit\ for\ freelancers|cooking\ allowance\ benefits\ for\ freelancers|cooking\ allowance\ benefit\ for\ gig\ workers|cooking\ allowance\ benefit\ for\ shift\ workers|cooking\ allowance\ benefit\ for\ night\ staff|cooking\ allowance\ benefit\ for\ weekend\ staff|cooking\ allowance\ benefit\ for\ hourly\ staff|cooking\ allowance\ benefit\ for\ managers|cooking\ allowance\ benefit\ for\ directors|cooking\ allowance\ benefit\ for\ drivers|cooking\ allowance\ benefit\ for\ nurses|cooking\ allowance\ benefit\ for\ trainees|cooking\ allowance\ benefit\ for\ part\-time\ workers|cooking\ allowance\ benefits\ for\ part\-time\ workers|cooking\ allowance\ benefit\ for\ full\-time\ workers|cooking\ allowance\ benefits\ for\ full\-time\ workers|cooking\ allowance\ benefit\ for\ our\ contractors|cooking\ allowance\ benefits\ for\ our\ contractors|cooking\ allowance\ benefit\ of\ \$250|cooking\ allowance\ benefit\ of\ \$300|cooking\ allowance\ benefit\ worth\ \$100|cooking\ allowance\ benefit\ worth\ \$500|cooking\ allowance\ benefit\ up\ to\ \$100|cooking\ allowance\ benefits\ up\ to\ \$100|cooking\ allowance\ benefit\ \(monthly\)|cooking\ allowance\ benefits\ \(monthly\)|cooking\ allowance\ benefit\ \(remote\)|cooking\ allowance\ benefit\ \(for\ employees\)|cooking\ allowance\ benefit\ subsidy|cooking\ allowance\ benefit\ discount|cooking\ allowance\ benefit\ voucher|subsidized\ cooking\ allowance\ benefit|subsidized\ cooking\ allowance\ benefits|company\ cooking\ allowance\ benefit|company\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ –\ program|cooking\ allowance\ benefit\ –\ included|cooking\ allowance\ benefit!!|cooking\ allowance\ benefits!!|cooking\ allowance\ benefit!\?|cooking\ allowance\ benefit\ for\ students|cooking\ allowance\ benefits\ for\ students|cooking\ allowance\ benefit\ for\ learners|cooking\ allowance\ benefits\ for\ learners|cooking\ allowance\ benefit\ for\ pupils|cooking\ allowance\ benefit\ for\ teachers|cooking\ allowance\ benefit\ for\ parents|cooking\ allowance\ benefit\ for\ graduates|cooking\ allowance\ benefit\ for\ alumni|cooking\ allowance\ benefit\ for\ a\ student|student\ cooking\ allowance\ benefit|student\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ credit|cooking\ allowance\ benefits\ credit|cooking\ allowance\ benefit\ credits|cooking\ allowance\ benefit\ worth\ \$250|cooking\ allowance\ benefits\ worth\ \$250|cooking\ allowance\ benefit\ worth\ \$50|cooking\ allowance\ benefit\ worth\ \$200|cooking\ allowance\ benefit\ worth\ \$75|cooking\ allowance\ benefit\ worth\ \$150|cooking\ allowance\ benefit\ of\ \$500|cooking\ allowance\ benefits\ of\ \$500|cooking\ allowance\ benefit\ up\ to\ \$250|cooking\ allowance\ benefits\ up\ to\ \$250|cooking\ allowance\ benefit\ allowance|cooking\ allowance\ benefits\ allowance|cooking\ allowance\ benefit\ cashback|cooking\ allowance\ benefit\ rebate|cooking\ allowance\ benefit\ refund|cooking\ allowance\ benefit\-programs|cooking\ allowance\ benefits\-programs|cooking\ allowance\ benefit\-plans|cooking\ allowance\ benefit\-packages|cooking\ allowance\ benefit–program|cooking\ allowance\ benefit–programs|cooking\ allowance\ benefit–plan|cooking\ allowance\ benefit–plans|cooking\ allowance\ benefit–package|cooking\ allowance\ benefit–packages|cooking\ allowance\ benefits–program|cooking\ allowance\ benefits–programs|cooking\ allowance\ benefit—program|cooking\ allowance\ benefit—programs|cooking\ allowance\ benefit—plan|cooking\ allowance\ benefit—package|cooking\ allowance\ benefit\ \(staff\)|cooking\ allowance\ benefits\ \(staff\)|cooking\ allowance\ benefit\ \(employees\)|cooking\ allowance\ benefit\ \(team\)|cooking\ allowance\ benefit\ \(all\ staff\)|cooking\ allowance\ benefit\ \(everyone\)|cooking\ allowance\ benefit\ \(for\ staff\)|no\ cooking\ allowance\ benefit|no\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ policy|cooking\ allowance\ benefits\ policy|cooking\ allowance\ benefit\ policies|cooking\ allowance\ benefits\ for\ colleagues|cooking\ allowance\ benefits–plan|cooking\ allowance\ benefits–plans|cooking\ allowance\ benefits–package|cooking\ allowance\ benefits–packages|cooking\ allowance\ benefits—program|cooking\ allowance\ benefits—programs|cooking\ allowance\ benefits—plan|cooking\ allowance\ benefits—plans|cooking\ allowance\ benefits—package|cooking\ allowance\ benefits—packages|cooking\ allowance\ benefit—plans|cooking\ allowance\ benefit—packages|cooking\ allowance\ benefit\-perk|cooking\ allowance\ benefit\-perks|cooking\ allowance\ benefits\-perk|cooking\ allowance\ benefit\-scheme|cooking\ allowance\ benefit\-schemes|cooking\ allowance\ benefit\-option|cooking\ allowance\ benefit\-options|cooking\ allowance\ benefit\-policy|cooking\ allowance\ benefit\-policies|cooking\ allowance\ benefit\-entitlement|cooking\ allowance\ benefit\-reimbursement|cooking\ allowance\ benefit\-stipend|cooking\ allowance\ benefit\-allowance|a\ cooking\ allowance\ benefit\ plan|a\ cooking\ allowance\ benefit\ plans|a\ cooking\ allowance\ benefit\ package|a\ cooking\ allowance\ benefit\ packages|a\ cooking\ allowance\ benefits\ plan|a\ cooking\ allowance\ benefits\ package|a\ cooking\ allowance\ benefit\ perk|a\ cooking\ allowance\ benefit\ scheme|a\ cooking\ allowance\ benefit\ policy|the\ cooking\ allowance\ benefit\ plan|the\ cooking\ allowance\ benefit\ package|the\ cooking\ allowance\ benefits\ plan|the\ cooking\ allowance\ benefits\ package|the\ cooking\ allowance\ benefit\ perk|the\ cooking\ allowance\ benefit\ scheme|cooking\ allowance\ benefit\ today|cooking\ allowance\ benefits\ today|cooking\ allowance\ benefit\ now|cooking\ allowance\ benefits\ now|cooking\ allowance\ benefit\ plan\ today|cooking\ allowance\ benefit\ program\ today|cooking\ allowance\ benefit\ of\ \$400|cooking\ allowance\ benefits\ of\ \$400|cooking\ allowance\ benefit\ worth\ \$400|cooking\ allowance\ benefits\ worth\ \$400|cooking\ allowance\ benefit\ up\ to\ \$400|cooking\ allowance\ benefits\ up\ to\ \$400|cooking\ allowance\ benefit\ of\ \$600|cooking\ allowance\ benefits\ of\ \$600|cooking\ allowance\ benefit\ worth\ \$600|cooking\ allowance\ benefits\ worth\ \$600|cooking\ allowance\ benefit\ up\ to\ \$600|cooking\ allowance\ benefits\ up\ to\ \$600|cooking\ allowance\ benefit\ of\ \$800|cooking\ allowance\ benefits\ of\ \$800|cooking\ allowance\ benefit\ worth\ \$800|cooking\ allowance\ benefits\ worth\ \$800|cooking\ allowance\ benefit\ up\ to\ \$800|cooking\ allowance\ benefits\ up\ to\ \$800|cooking\ allowance\ benefit\ for\ dads|cooking\ allowance\ benefits\ for\ dads|cooking\ allowance\ benefit\ for\ fathers|cooking\ allowance\ benefits\ for\ fathers|cooking\ allowance\ benefits\ for\ parents|cooking\ allowance\ benefit\ for\ crew|cooking\ allowance\ benefits\ for\ crew|cooking\ allowance\ benefit\ for\ aides|cooking\ allowance\ benefits\ for\ aides|cooking\ allowance\ benefit\ for\ temps|cooking\ allowance\ benefits\ for\ temps|cooking\ allowance\ benefit\ for\ helpers|cooking\ allowance\ benefits\ for\ helpers|cooking\ allowance\ benefit\ for\ apprentices|cooking\ allowance\ benefits\ for\ apprentices|cooking\ allowance\ benefit\ for\ applicants|cooking\ allowance\ benefits\ for\ applicants|cooking\ allowance\ benefit\ for\ candidates|cooking\ allowance\ benefits\ for\ candidates|cooking\ allowance\ benefit\ for\ executives|cooking\ allowance\ benefits\ for\ executives|cooking\ allowance\ benefit\ bonus|cooking\ allowance\ benefits\ bonus|cooking\ allowance\ benefit\ grant|cooking\ allowance\ benefits\ grant|cooking\ allowance\ benefit\ points|cooking\ allowance\ benefits\ points|cooking\ allowance\ benefit\ reward|cooking\ allowance\ benefits\ reward|cooking\ allowance\ benefit\ coverage|cooking\ allowance\ benefits\ coverage|cooking\ allowance\ benefit\ fund|cooking\ allowance\ benefits\ fund|cooking\ allowance\ benefit\ support|cooking\ allowance\ benefits\ support|additional\ cooking\ allowance\ benefit|additional\ cooking\ allowance\ benefits|extra\ cooking\ allowance\ benefit|extra\ cooking\ allowance\ benefits|cooking\ allowance\ benefit\ \$400|cooking\ allowance\ benefits\ \$400|cooking\ allowance\ benefit\ \$600|cooking\ allowance\ benefits\ \$600|cooking\ allowance\ benefit\ \$800|cooking\ allowance\ benefits\ \$800|cooking\ allowance\ benefit\ \$900|cooking\ allowance\ benefits\ \$900|cooking\ allowance\ benefit\ of\ \$900|cooking\ allowance\ benefits\ of\ \$900|cooking\ allowance\ benefit\ worth\ \$900|cooking\ allowance\ benefits\ worth\ \$900|cooking\ allowance\ benefit\ up\ to\ \$900|cooking\ allowance\ benefits\ up\ to\ \$900|cooking\ allowance\ benefit\ for\ moms|cooking\ allowance\ benefits\ for\ moms|cooking\ allowance\ benefit\ for\ mothers|cooking\ allowance\ benefits\ for\ mothers|cooking\ allowance\ benefit\ for\ kids|cooking\ allowance\ benefits\ for\ kids|cooking\ allowance\ benefit\ for\ children|cooking\ allowance\ benefits\ for\ children|cooking\ allowance\ benefit\ for\ seniors|cooking\ allowance\ benefits\ for\ seniors|cooking\ allowance\ benefit\ for\ retirees|cooking\ allowance\ benefits\ for\ retirees|cooking\ allowance\ benefit\ for\ veterans|cooking\ allowance\ benefits\ for\ veterans|cooking\ allowance\ benefit\ for\ spouses|cooking\ allowance\ benefits\ for\ spouses|cooking\ allowance\ benefit\ for\ partners|cooking\ allowance\ benefits\ for\ partners|cooking\ allowance\ benefit\ for\ families|cooking\ allowance\ benefits\ for\ families|cooking\ allowance\ benefit\ for\ dependents|cooking\ allowance\ benefits\ for\ dependents|cooking\ allowance\ benefit\ card|cooking\ allowance\ benefits\ card|cooking\ allowance\ benefit\ pass|cooking\ allowance\ benefits\ pass|cooking\ allowance\ benefit\ access|cooking\ allowance\ benefits\ access|cooking\ allowance\ benefit\ entry|cooking\ allowance\ benefits\ entry|cooking\ allowance\ benefit\ \$1000|cooking\ allowance\ benefits\ \$1000|cooking\ allowance\ benefit\ worth\ \$1000|cooking\ allowance\ benefits\ worth\ \$1000|cooking\ allowance\ benefit\ up\ to\ \$1000|cooking\ allowance\ benefits\ up\ to\ \$1000|cooking\ allowance\ benefit\ \$125|cooking\ allowance\ benefits\ \$125|cooking\ allowance\ benefit\ \$175|cooking\ allowance\ benefits\ \$175|cooking\ allowance\ benefit\ for\ grandparents|cooking\ allowance\ benefits\ for\ grandparents|cooking\ allowance\ benefit\ for\ toddlers|cooking\ allowance\ benefits\ for\ toddlers|cooking\ allowance\ benefit\ for\ infants|cooking\ allowance\ benefits\ for\ infants|cooking\ allowance\ benefit\ for\ babies|cooking\ allowance\ benefits\ for\ babies|cooking\ allowance\ benefit\ for\ teens|cooking\ allowance\ benefits\ for\ teens|cooking\ allowance\ benefit\ for\ teenagers|cooking\ allowance\ benefits\ for\ teenagers|cooking\ allowance\ benefit\ for\ adults|cooking\ allowance\ benefits\ for\ adults|cooking\ allowance\ benefit\ for\ women|cooking\ allowance\ benefits\ for\ women|cooking\ allowance\ benefit\ for\ men|cooking\ allowance\ benefits\ for\ men|cooking\ allowance\ benefit\ for\ girls|cooking\ allowance\ benefits\ for\ girls|cooking\ allowance\ benefit\ for\ boys|cooking\ allowance\ benefits\ for\ boys|cooking\ allowance\ benefit\ ticket|cooking\ allowance\ benefits\ ticket|cooking\ allowance\ benefits\ voucher|cooking\ allowance\ benefit\ membership|cooking\ allowance\ benefits\ membership|cooking\ allowance\ benefit\ subscription|cooking\ allowance\ benefits\ subscription|cooking\ allowance\ benefit\ \$1500|cooking\ allowance\ benefits\ \$1500|cooking\ allowance\ benefit\ worth\ \$1500|cooking\ allowance\ benefits\ worth\ \$1500|cooking\ allowance\ benefit\ up\ to\ \$1500|cooking\ allowance\ benefits\ up\ to\ \$1500|cooking\ allowance\ benefit\ \$225|cooking\ allowance\ benefits\ \$225|cooking\ allowance\ benefit\ \$275|cooking\ allowance\ benefits\ \$275|cooking\ allowance\ benefit\ is\ included|cooking\ allowance\ benefits\ are\ included|cooking\ allowance\ benefit\ is\ provided|cooking\ allowance\ benefits\ are\ provided|cooking\ allowance\ benefit\ \-\ included|cooking\ allowance\ benefits\ \-\ included|cooking\ allowance\ benefit\ \-\ provided|cooking\ allowance\ benefits\ \-\ provided|a\ monthly\ cooking\ allowance\ benefit|a\ monthly\ cooking\ allowance\ benefits|the\ monthly\ cooking\ allowance\ benefit|cooking\ allowance\ benefit\ per\ month|cooking\ allowance\ benefits\ per\ month|cooking\ allowance\ benefit\ per\ year|cooking\ allowance\ benefits\ per\ year|cooking\ allowance\ benefit\ \(worth\ \$100\)|cooking\ allowance\ benefits\ \(worth\ \$100\)|cooking\ allowance\ benefit\ \&\ more|cooking\ allowance\ benefits\ \&\ more|cooking\ allowance\ benefit\ from\ day\ one|cooking\ allowance\ benefits\ from\ day\ one|cooking\ allowance\ benefit\ for\ every\ employee|cooking\ allowance\ benefits\ for\ every\ employee|cooking\ allowance\ benefit\ for\ each\ employee|cooking\ allowance\ benefits\ for\ each\ employee|cooking\ allowance\ benefit\ for\ every\ worker|cooking\ allowance\ benefits\ for\ every\ worker|cooking\ allowance\ benefit\ for\ each\ worker|cooking\ allowance\ benefits\ for\ each\ worker|cooking\ allowance\ benefit\ for\ employee|cooking\ allowance\ benefits\ for\ employee|cooking\ allowance\ benefit\ for\ worker|cooking\ allowance\ benefits\ for\ worker|cooking\ allowance\ benefit\ for\ all\ the\ staff|cooking\ allowance\ benefits\ for\ all\ the\ staff|cooking\ allowance\ benefit\ for\ all\ the\ employees|cooking\ allowance\ benefits\ for\ all\ the\ employees|cooking\ allowance\ benefit\ perks|cooking\ allowance\ benefits\ perks|cooking\ allowance\ benefit\ weekly|cooking\ allowance\ benefits\ weekly|cooking\ allowance\ benefit\ \$700|cooking\ allowance\ benefits\ \$700|cooking\ allowance\ benefit\ \$500|cooking\ allowance\ benefits\ \$500|cooking\ allowance\ benefit\ worth\ \$950|cooking\ allowance\ benefits\ worth\ \$950|cooking\ allowance\ benefit\ worth\ \$700|cooking\ allowance\ benefits\ worth\ \$700|cooking\ allowance\ benefit\ up\ to\ \$700|cooking\ allowance\ benefits\ up\ to\ \$700|cooking\ allowance\ benefit\ for\ sons|cooking\ allowance\ benefits\ for\ sons|cooking\ allowance\ benefit\ for\ daughters|cooking\ allowance\ benefits\ for\ daughters|cooking\ allowance\ benefit\ for\ siblings|cooking\ allowance\ benefits\ for\ siblings|cooking\ allowance\ benefit\ for\ brothers|cooking\ allowance\ benefits\ for\ brothers|cooking\ allowance\ benefit\ for\ sisters|cooking\ allowance\ benefits\ for\ sisters|cooking\ allowance\ benefit\ for\ husbands|cooking\ allowance\ benefits\ for\ husbands|cooking\ allowance\ benefit\ for\ wives|cooking\ allowance\ benefits\ for\ wives|cooking\ allowance\ benefit\ for\ grandchildren|cooking\ allowance\ benefits\ for\ grandchildren|cooking\ allowance\ benefit\ for\ nieces|cooking\ allowance\ benefits\ for\ nieces|cooking\ allowance\ benefit\ for\ nephews|cooking\ allowance\ benefits\ for\ nephews|cooking\ allowance\ benefit\ for\ uncles|cooking\ allowance\ benefits\ for\ uncles|cooking\ allowance\ benefit\ for\ aunts|cooking\ allowance\ benefits\ for\ aunts|cooking\ allowance\ benefit\ for\ cousins|cooking\ allowance\ benefits\ for\ cousins|cooking\ allowance\ benefit\ wallet|cooking\ allowance\ benefits\ wallet|cooking\ allowance\ benefit\ gift|cooking\ allowance\ benefits\ gift|cooking\ allowance\ benefit\ coupon|cooking\ allowance\ benefits\ coupon|cooking\ allowance\ benefit\ deal|cooking\ allowance\ benefits\ deal|cooking\ allowance\ benefit\ credit\ card|cooking\ allowance\ benefits\ credit\ card|cooking\ allowance\ benefit\ gift\ card|cooking\ allowance\ benefits\ gift\ card|cooking\ allowance\ benefit\ \$2000|cooking\ allowance\ benefits\ \$2000|cooking\ allowance\ benefit\ worth\ \$2000|cooking\ allowance\ benefits\ worth\ \$2000|cooking\ allowance\ benefit\ up\ to\ \$2000|cooking\ allowance\ benefits\ up\ to\ \$2000|cooking\ allowance\ benefit\ \$325|cooking\ allowance\ benefits\ \$325|cooking\ allowance\ benefit\ \$375|cooking\ allowance\ benefits\ \$375|cooking\ allowance\ benefit…|cooking\ allowance\ benefits…|cooking\ allowance\ benefit\ …|cooking\ allowance\ benefits\ …|cooking\ allowance\ benefit\-|cooking\ allowance\ benefits\-|cooking\ allowance\ benefit\ \-|cooking\ allowance\ benefits\ \-|cooking\ allowance\ benefit–|cooking\ allowance\ benefits–|cooking\ allowance\ benefit—|cooking\ allowance\ benefits—|cooking\ allowance\ benefit\ wallet\ for\ employees|cooking\ allowance\ benefits\ wallet\ for\ employees|cooking\ allowance\ benefit\ wallet\ for\ staff|cooking\ allowance\ benefits\ wallet\ for\ staff|cooking\ allowance\ benefit\ for\ in\-laws|cooking\ allowance\ benefits\ for\ in\-laws|cooking\ allowance\ benefit\ for\ stepchildren|cooking\ allowance\ benefits\ for\ stepchildren|cooking\ allowance\ benefit\ for\ stepkids|cooking\ allowance\ benefits\ for\ stepkids|cooking\ allowance\ benefit\ for\ foster\ children|cooking\ allowance\ benefits\ for\ foster\ children|cooking\ allowance\ benefit\ for\ adopted\ children|cooking\ allowance\ benefits\ for\ adopted\ children|cooking\ allowance\ benefit\ for\ godchildren|cooking\ allowance\ benefits\ for\ godchildren|cooking\ allowance\ benefit\ for\ grandsons|cooking\ allowance\ benefits\ for\ grandsons|cooking\ allowance\ benefit\ for\ granddaughters|cooking\ allowance\ benefits\ for\ granddaughters|cooking\ allowance\ benefit\ for\ great\-grandchildren|cooking\ allowance\ benefits\ for\ great\-grandchildren|cooking\ allowance\ benefit\ for\ parents\-in\-law|cooking\ allowance\ benefits\ for\ parents\-in\-law|cooking\ allowance\ benefit\ for\ mothers\-in\-law|cooking\ allowance\ benefits\ for\ mothers\-in\-law|cooking\ allowance\ benefit\ for\ fathers\-in\-law|cooking\ allowance\ benefits\ for\ fathers\-in\-law|cooking\ allowance\ benefit\ for\ sisters\-in\-law|cooking\ allowance\ benefits\ for\ sisters\-in\-law|cooking\ allowance\ benefit\ for\ brothers\-in\-law|cooking\ allowance\ benefits\ for\ brothers\-in\-law|cooking\ allowance\ benefit\ check|cooking\ allowance\ benefits\ check|cooking\ allowance\ benefit\ payout|cooking\ allowance\ benefits\ payout|cooking\ allowance\ benefit\ app|cooking\ allowance\ benefits\ app|cooking\ allowance\ benefit\ portal|cooking\ allowance\ benefits\ portal|cooking\ allowance\ benefit\ account|cooking\ allowance\ benefits\ account|cooking\ allowance\ benefit\ balance|cooking\ allowance\ benefits\ balance|cooking\ allowance\ benefit\ \$2500|cooking\ allowance\ benefits\ \$2500|cooking\ allowance\ benefit\ worth\ \$2500|cooking\ allowance\ benefits\ worth\ \$2500|cooking\ allowance\ benefit\ up\ to\ \$2500|cooking\ allowance\ benefits\ up\ to\ \$2500|cooking\ allowance\ benefit\ \$100|cooking\ allowance\ benefits\ \$100|cooking\ allowance\ benefit\ \$425|cooking\ allowance\ benefits\ \$425|cooking\ allowance\ benefit\ \$475|cooking\ allowance\ benefits\ \$475|cooking\ allowance\ benefit\ each\ month|cooking\ allowance\ benefits\ each\ month|cooking\ allowance\ benefit\ every\ month|cooking\ allowance\ benefits\ every\ month|cooking\ allowance\ benefit\ each\ year|cooking\ allowance\ benefits\ each\ year|cooking\ allowance\ benefit\ every\ year|cooking\ allowance\ benefits\ every\ year|cooking\ allowance\ benefit\ each\ week|cooking\ allowance\ benefits\ each\ week|cooking\ allowance\ benefit\ every\ week|cooking\ allowance\ benefits\ every\ week|cooking\ allowance\ benefit\ each\ day|cooking\ allowance\ benefits\ each\ day|cooking\ allowance\ benefit\ every\ day|cooking\ allowance\ benefits\ every\ day|cooking\ allowance\ benefit\ per\ week|cooking\ allowance\ benefits\ per\ week|cooking\ allowance\ benefit\ per\ day|cooking\ allowance\ benefits\ per\ day|cooking\ allowance\ benefit;|cooking\ allowance\ benefits;|cooking\ allowance\ benefit,|cooking\ allowance\ benefits,|cooking\ allowance\ benefit\ check\ for\ employees|cooking\ allowance\ benefits\ check\ for\ employees|cooking\ allowance\ benefit\ account\ for\ staff|cooking\ allowance\ benefits\ account\ for\ staff|free\ cooking\ allowance\ benefits\ for\ all\ staff|free\ cooking\ allowance\ benefit\ for\ all\ employees|free\ cooking\ allowance\ benefits\ for\ all\ employees|free\ cooking\ allowance\ benefits\ for\ team|free\ cooking\ allowance\ benefit\ for\ volunteers|free\ cooking\ allowance\ benefits\ for\ volunteers|free\ cooking\ allowance\ benefit\ for\ workers|free\ cooking\ allowance\ benefits\ for\ workers|free\ cooking\ allowance\ benefit\ for\ everyone|free\ cooking\ allowance\ benefits\ for\ everyone|free\ cooking\ allowance\ benefit\ for\ team\ members|free\ cooking\ allowance\ benefits\ for\ team\ members|free\ cooking\ allowance\ benefit\ for\ colleagues|free\ cooking\ allowance\ benefits\ for\ colleagues|includes\ cooking\ allowance\ benefit\ for\ staff|includes\ cooking\ allowance\ benefits\ for\ staff|includes\ cooking\ allowance\ benefit\ for\ employees|includes\ cooking\ allowance\ benefits\ for\ employees|includes\ cooking\ allowance\ benefit\ for\ all\ staff|includes\ cooking\ allowance\ benefits\ for\ all\ staff|includes\ cooking\ allowance\ benefit\ for\ all\ employees|includes\ cooking\ allowance\ benefits\ for\ all\ employees|includes\ cooking\ allowance\ benefit\ for\ team|includes\ cooking\ allowance\ benefits\ for\ team|includes\ cooking\ allowance\ benefit\ for\ volunteers|includes\ cooking\ allowance\ benefits\ for\ volunteers|includes\ cooking\ allowance\ benefit\ for\ workers|includes\ cooking\ allowance\ benefits\ for\ workers|includes\ cooking\ allowance\ benefit\ for\ everyone|includes\ cooking\ allowance\ benefits\ for\ everyone|includes\ cooking\ allowance\ benefit\ for\ team\ members|includes\ cooking\ allowance\ benefits\ for\ team\ members|includes\ cooking\ allowance\ benefit\ for\ colleagues|includes\ cooking\ allowance\ benefits\ for\ colleagues|with\ cooking\ allowance\ benefit\ for\ staff|with\ cooking\ allowance\ benefits\ for\ staff|with\ cooking\ allowance\ benefit\ for\ employees|with\ cooking\ allowance\ benefits\ for\ employees|with\ cooking\ allowance\ benefit\ for\ all\ staff|with\ cooking\ allowance\ benefits\ for\ all\ staff|with\ cooking\ allowance\ benefit\ for\ all\ employees|with\ cooking\ allowance\ benefits\ for\ all\ employees|with\ cooking\ allowance\ benefit\ for\ team|with\ cooking\ allowance\ benefits\ for\ team|with\ cooking\ allowance\ benefit\ for\ volunteers|with\ cooking\ allowance\ benefits\ for\ volunteers|with\ cooking\ allowance\ benefit\ for\ workers|with\ cooking\ allowance\ benefits\ for\ workers|with\ cooking\ allowance\ benefit\ for\ everyone|with\ cooking\ allowance\ benefits\ for\ everyone|with\ cooking\ allowance\ benefit\ for\ team\ members|with\ cooking\ allowance\ benefits\ for\ team\ members|with\ cooking\ allowance\ benefit\ for\ colleagues|with\ cooking\ allowance\ benefits\ for\ colleagues|our\ cooking\ allowance\ benefits\ for\ employees|our\ cooking\ allowance\ benefit\ for\ all\ staff|our\ cooking\ allowance\ benefits\ for\ all\ staff|our\ cooking\ allowance\ benefit\ for\ all\ employees|our\ cooking\ allowance\ benefits\ for\ all\ employees|our\ cooking\ allowance\ benefits\ for\ team|our\ cooking\ allowance\ benefit\ for\ volunteers|our\ cooking\ allowance\ benefits\ for\ volunteers|our\ cooking\ allowance\ benefit\ for\ workers|our\ cooking\ allowance\ benefits\ for\ workers|our\ cooking\ allowance\ benefit\ for\ everyone|our\ cooking\ allowance\ benefits\ for\ everyone|our\ cooking\ allowance\ benefit\ for\ team\ members|our\ cooking\ allowance\ benefits\ for\ team\ members|our\ cooking\ allowance\ benefit\ for\ colleagues|our\ cooking\ allowance\ benefits\ for\ colleagues|your\ cooking\ allowance\ benefits\ for\ staff|your\ cooking\ allowance\ benefit\ for\ employees|your\ cooking\ allowance\ benefits\ for\ employees|your\ cooking\ allowance\ benefit\ for\ all\ staff|your\ cooking\ allowance\ benefits\ for\ all\ staff|your\ cooking\ allowance\ benefit\ for\ all\ employees|your\ cooking\ allowance\ benefits\ for\ all\ employees|your\ cooking\ allowance\ benefit\ for\ team|your\ cooking\ allowance\ benefits\ for\ team|your\ cooking\ allowance\ benefit\ for\ volunteers|your\ cooking\ allowance\ benefits\ for\ volunteers|your\ cooking\ allowance\ benefit\ for\ workers|your\ cooking\ allowance\ benefits\ for\ workers|your\ cooking\ allowance\ benefit\ for\ everyone|your\ cooking\ allowance\ benefits\ for\ everyone|your\ cooking\ allowance\ benefit\ for\ team\ members|your\ cooking\ allowance\ benefits\ for\ team\ members|your\ cooking\ allowance\ benefit\ for\ colleagues|your\ cooking\ allowance\ benefits\ for\ colleagues|cooking\ allowance\ benefit\ for\ widows|cooking\ allowance\ benefits\ for\ widows|cooking\ allowance\ benefit\ for\ widowers|cooking\ allowance\ benefits\ for\ widowers|cooking\ allowance\ benefit\ for\ orphans|cooking\ allowance\ benefits\ for\ orphans|cooking\ allowance\ benefit\ for\ foster\ parents|cooking\ allowance\ benefits\ for\ foster\ parents|cooking\ allowance\ benefit\ for\ single\ parents|cooking\ allowance\ benefits\ for\ single\ parents|cooking\ allowance\ benefit\ for\ new\ parents|cooking\ allowance\ benefits\ for\ new\ parents|cooking\ allowance\ benefit\ for\ expecting\ mothers|cooking\ allowance\ benefits\ for\ expecting\ mothers|cooking\ allowance\ benefit\ for\ pregnant\ women|cooking\ allowance\ benefits\ for\ pregnant\ women|cooking\ allowance\ benefit\ helpline|cooking\ allowance\ benefits\ helpline|cooking\ allowance\ benefit\ hotline|cooking\ allowance\ benefits\ hotline|cooking\ allowance\ benefit\ center|cooking\ allowance\ benefits\ center|cooking\ allowance\ benefit\ centre|cooking\ allowance\ benefits\ centre|cooking\ allowance\ benefit\ office|cooking\ allowance\ benefits\ office|cooking\ allowance\ benefit\ desk|cooking\ allowance\ benefits\ desk|cooking\ allowance\ benefit\ line|cooking\ allowance\ benefits\ line|cooking\ allowance\ benefit\ \$3000|cooking\ allowance\ benefits\ \$3000|cooking\ allowance\ benefit\ worth\ \$3000|cooking\ allowance\ benefits\ worth\ \$3000|cooking\ allowance\ benefit\ up\ to\ \$3000|cooking\ allowance\ benefits\ up\ to\ \$3000|cooking\ allowance\ benefit\ \$525|cooking\ allowance\ benefits\ \$525|cooking\ allowance\ benefit\ \$575|cooking\ allowance\ benefits\ \$575|cooking\ allowance\ benefit\ twice\ a\ month|cooking\ allowance\ benefits\ twice\ a\ month|cooking\ allowance\ benefit\ twice\ a\ year|cooking\ allowance\ benefits\ twice\ a\ year|cooking\ allowance\ benefit\ once\ a\ month|cooking\ allowance\ benefits\ once\ a\ month|cooking\ allowance\ benefit\ once\ a\ year|cooking\ allowance\ benefits\ once\ a\ year|cooking\ allowance\ benefit\.\.|cooking\ allowance\ benefits\.\.)[.!)]?$/.test(x));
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
