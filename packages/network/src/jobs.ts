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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:zouk\ pass\ benefit|zouk\ pass\ benefit\ program|zouk\ pass\ provided\ benefit|zouk\ pass\ allowance\ benefit|zouk\ pass\ stipend\ benefit|zouk\ pass\ coverage\ benefit|zouk\ pass\ perk\ benefit\ program|zouk\ pass\ access\ benefit\ program|zouk\ pass\ benefit\ provided|employee\ zouk\ pass\ benefit|zouk\ pass\ benefit\ program\ provided|zouk\ pass\ benefits|zouk\ pass\ benefit\ included|zouk\ pass\ benefit\ package|includes\ zouk\ pass\ benefit|free\ zouk\ pass\ benefit|zouk\ pass\ benefit\-program|zouk\-pass\ benefit\-program|zouk\ pass\ benefit\ plan|zouk\ pass\ benefit\ offered|zouk\ pass\ benefits\ program|zouk\ pass\-benefit|zouk\-pass\ benefit|zouk\-pass\-benefit|zouk\ pass\-benefit\ program|zouk\ pass\ benefits\ package|employee\ zouk\ pass\ benefits|zouk\ pass\ benefits\ included|zouk\-pass\ benefits|zouk\ pass\ benefits\ plan|zouk\ pass\ benefits\ offered|includes\ zouk\ pass\ benefits|free\ zouk\ pass\ benefits|a\ zouk\ pass\ benefit|the\ zouk\ pass\ benefit|\(zouk\ pass\ benefit\)|zouk\ pass\ benefit\?|zouk\ pass\ benefit:|zouk\ pass\ benefits\ program\ provided|zouk–pass\ benefit|a\ zouk\ pass\ benefits|the\ zouk\ pass\ benefits|free\ zouk\ pass\ benefits\ program|includes\ zouk\ pass\ benefit\ program|free\ zouk\ pass\ benefit\ program|zouk\ pass\ benefit\ available|zouk\ pass\ benefits\ available|employee\ zouk\ pass\ benefits\ program|our\ zouk\ pass\ benefit|with\ zouk\ pass\ benefit|zouk\ pass–benefit|zouk\ pass\ benefit\ for\ employees|zouk\ pass\ benefits\ for\ employees|zouk\ pass\ benefit\ for\ all\ employees|zouk\ pass\ benefits\ for\ all\ employees|zouk\ pass\ benefit\ for\ staff|zouk\ pass\ benefits\ for\ staff|zouk\ pass\ benefit\ for\ all\ staff|zouk\ pass\ benefits\ for\ all\ staff|zouk—pass\ benefit|zouk\ pass—benefit|zouk—pass\ benefits|zouk\ pass—benefits|zouk–pass\ benefits|zouk\ pass–benefits|zouk\ pass\-benefits|zouk\-pass\-benefits|zouk\ pass\-benefits\ program|zouk\-pass\ benefits\ program|zouk\-pass\ benefit\ program|zouk\-pass\ benefit\ plan|zouk\-pass\ benefits\ plan|zouk\ pass\ benefit\ programs|zouk\ pass\ benefits\ programs|zouk\ pass\ benefits\-program|zouk–pass\ benefit\ program|zouk—pass\ benefit\ program|a\ zouk\ pass\ benefit\ program|the\ zouk\ pass\ benefit\ program|a\ zouk\ pass\ benefits\ program|zouk–pass–benefit|zouk–pass–benefits|zouk—pass—benefit|zouk\ pass\ benefit\ for\ team|zouk\ pass\ benefits\ for\ team|zouk\ pass\ benefit\ for\ the\ team|zouk\ pass\ benefits\ for\ the\ team|including\ zouk\ pass\ benefit|including\ zouk\ pass\ benefits|includes\ a\ zouk\ pass\ benefit|includes\ the\ zouk\ pass\ benefit|including\ a\ zouk\ pass\ benefit|including\ the\ zouk\ pass\ benefit|your\ zouk\ pass\ benefit|zouk\ pass\ benefit\ packages|zouk\ pass\ benefit\ plans|zouk\ pass\ benefits\ packages|zouk\ pass\ benefits\ plans|zouk\ pass\ benefit\ for\ everyone|zouk\ pass\ benefits\ for\ everyone|zouk\ pass\ benefit\ for\ members|zouk\ pass\ benefit\ for\ workers|zouk—pass—benefits|zouk\ pass\ benefit\ for\ team\ members|zouk\ pass\ benefits\ for\ team\ members|zouk\ pass\ benefit\ for\ the\ team\ members|zouk\ pass\ benefits\ for\ the\ team\ members|zouk\ pass\ benefit\ for\ all\ team\ members|zouk\ pass\ benefit\ for\ colleagues|zouk\ pass\ benefits\ for\ colleagues|zouk\ pass\ benefit\ for\ teammates|zouk\ pass\ benefits\ for\ teammates|zouk\ pass\ benefits\ for\ workers|zouk\ pass\ benefit\ for\ all\ workers|zouk\ pass\ benefit\ for\ personnel|zouk\ pass\ benefits\ for\ personnel|zouk\ pass\ benefits\ for\ all\ workers|zouk\ pass\ benefits\ for\ all\ team\ members|zouk\ pass\ benefit\ for\ all\ colleagues|zouk\ pass\ benefits\ for\ all\ colleagues|zouk\ pass\ benefit\ for\ all\ teammates|zouk\ pass\ benefits\ for\ all\ teammates|zouk\ pass\ benefit\ for\ all\ personnel|zouk\ pass\ benefits\ for\ all\ personnel|zouk\ pass\ benefits\ for\ all\ members|zouk\ pass\ benefit\ for\ all\ members|zouk\ pass\ benefit\ program\ for\ employees|zouk\ pass\ benefits\ program\ for\ employees|zouk\ pass\ benefit\ plan\ for\ staff|zouk\ pass\ benefits\ plan\ for\ staff|zouk\ pass\ benefit\ program\ for\ staff|zouk\ pass\ benefit\ plan\ for\ employees|zouk\ pass\ benefits\ program\ for\ staff|zouk\ pass\ benefits\ plan\ for\ employees|zouk\ pass\ benefit\ for\ our\ staff|zouk\ pass\ benefits\ for\ our\ staff|zouk\ pass\ benefit\ for\ our\ team|zouk\ pass\ benefits\ for\ our\ team|zouk\ pass\ benefit\ for\ our\ employees|employee\ zouk\ pass\ benefit\ program|employee\ zouk\ pass\ benefit\ plan|employees\ zouk\ pass\ benefit\ program|staff\ zouk\ pass\ benefit\ program|monthly\ zouk\ pass\ benefit|monthly\ zouk\ pass\ benefits|monthly\ zouk\ pass\ benefit\ program|monthly\ zouk\ pass\ benefits\ program|monthly\ zouk\ pass\ benefit\ plan|monthly\ zouk\ pass\ benefits\ plan|free\ zouk\ pass\ benefit\ plan|free\ zouk\ pass\ benefits\ plan|zouk\ pass\ benefit\ plan\ provided|zouk\ pass\ benefits\ plan\ provided|zouk\ pass\ benefit\ package\ provided|our\ zouk\ pass\ benefits|zouk\-pass\ benefit\ for\ staff|zouk\-pass\ benefits\ for\ staff|zouk\-pass\ benefit\ for\ employees|zouk\-pass\ benefit\ for\ team|zouk\-pass\ benefit\ for\ all\ employees|zouk\-pass\ benefit\ for\ all\ staff|zouk\ pass\ benefit\ for\ contractors|zouk\ pass\ benefits\ for\ contractors|zouk\ pass\ benefit\ scheme|zouk\ pass\ benefits\ scheme|a\ zouk\-pass\-benefit|a\ zouk\-pass\ benefit|a\ zouk\ pass\-benefit|the\ zouk\-pass\-benefit|the\ zouk\-pass\ benefits|the\ zouk\ pass\-benefits|the\ zouk\-pass\-benefits|zouk\-pass\ benefits\ programs|zouk\-pass\-benefits\ programs|zouk\ pass\-benefits\ programs|annual\ zouk\ pass\ benefit|annual\ zouk\ pass\ benefits|annual\ zouk\ pass\ benefit\ program|annual\ zouk\ pass\ benefit\ plan|zouk\ pass\ benefit\ for\ interns|zouk\ pass\ benefits\ for\ interns|zouk\ pass\ benefit\ program\ for\ interns|generous\ zouk\ pass\ benefit|generous\ zouk\ pass\ benefits|zouk\ pass\ benefit\ for\ you|zouk\ pass\ benefits\ for\ you|with\ a\ zouk\ pass\ benefit|with\ a\ zouk\ pass\ benefits|zouk\ pass\ benefit\ program\ for\ team|zouk\ pass\ benefits\ program\ for\ team|zouk\ pass\ benefit\ plan\ for\ team|zouk\ pass\ benefits\ plan\ for\ team|zouk\ pass\ benefit\ program\ for\ the\ team|zouk\ pass\ benefit\ plan\ for\ the\ team|zouk\ pass\ benefit\ program\ for\ our\ team|zouk\ pass\ benefit\ plan\ for\ our\ team|zouk\ pass\ benefit\ package\ for\ team|zouk\ pass\ benefits\ package\ for\ team|zouk\ pass\ benefit\ programs\ for\ team|zouk\ pass\ benefit\ plans\ for\ team|zouk\ pass\ benefit\ for\ new\ hires|zouk\ pass\ benefits\ for\ new\ hires|zouk\ pass\ benefit\ program\ for\ new\ hires|quarterly\ zouk\ pass\ benefit|quarterly\ zouk\ pass\ benefits|quarterly\ zouk\ pass\ benefit\ program|quarterly\ zouk\ pass\ benefit\ plan|zouk\ passs\ benefit|zouk\ passs\ benefits|zouk\ pass\ benefit\ monthly|zouk\ pass\ benefits\ monthly|wellness\ zouk\ pass\ benefit|zouk\ pass\ benefit\.\.\.|zouk\ pass\ benefit\ program\ for\ all\ employees|zouk\ pass\ benefit\ plan\ for\ all\ staff|zouk\ pass\ benefit\ package\ for\ employees|zouk\ pass\ benefit\ program\ for\ contractors|zouk\ pass\ benefit\ scheme\ for\ employees|zouk\ pass\ benefit\ available\ for\ employees|zouk\ pass\ benefit\ included\ for\ staff|zouk\ pass\ benefit\ stipend|zouk\ pass\ benefit\ of\ \$100|zouk\ pass\ benefits\ program\ for\ all\ employees|zouk\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ zouk\ pass\ benefit|free\ monthly\ zouk\ pass\ benefits|monthly\ free\ zouk\ pass\ benefit|free\ weekly\ zouk\ pass\ benefit|free\ annual\ zouk\ pass\ benefit|free\ quarterly\ zouk\ pass\ benefit|weekly\ zouk\ pass\ benefit|weekly\ zouk\ pass\ benefits|daily\ zouk\ pass\ benefit|daily\ zouk\ pass\ benefits|generous\ zouk\ pass\ benefit\ program|generous\ zouk\ pass\ benefits\ program|generous\ zouk\ pass\ benefit\ plan|generous\ zouk\ pass\ benefit\ package|monthly\ zouk\ pass\ benefit\ package|monthly\ zouk\ pass\ benefits\ package|annual\ zouk\ pass\ benefit\ package|quarterly\ zouk\ pass\ benefit\ package|weekly\ zouk\ pass\ benefit\ package|monthly\ zouk\ pass\ stipend\ benefit|zouk\ pass\ benefit\ entitlement|zouk\ pass\ benefits\ entitlement|zouk\ pass\ benefit\ offer|zouk\ pass\ benefits\ offer|zouk\ pass\ benefit\ perk|zouk\ pass\ benefits\ perk|zouk\ pass\ benefit\ available\ for\ staff|zouk\ pass\ benefit\ \(included\)|zouk\ pass\ benefits\ \(included\)|free\ zouk\ pass\ benefit\ for\ staff|free\ zouk\ pass\ benefits\ for\ staff|free\ zouk\ pass\ benefit\ for\ employees|free\ zouk\ pass\ benefits\ for\ employees|free\ zouk\ pass\ benefit\ for\ team|free\ zouk\ pass\ benefit\ for\ all\ staff|free\ zouk\ pass\ benefit\ for\ our\ staff|free\ zouk\ pass\ benefit\ for\ our\ team|our\ zouk\ pass\ benefit\ program|our\ zouk\ pass\ benefits\ program|our\ zouk\ pass\ benefit\ plan|our\ zouk\ pass\ benefits\ plan|our\ zouk\ pass\ benefit\ package|our\ zouk\ pass\ benefits\ package|your\ zouk\ pass\ benefit\ program|your\ zouk\ pass\ benefit\ plan|zouk\ pass\ benefit\ for\ remote\ staff|zouk\ pass\ benefits\ for\ remote\ staff|zouk\ pass\ benefit\ for\ remote\ employees|zouk\ pass\ benefits\ for\ remote\ employees|zouk\ pass\ benefit\ for\ remote\ team|zouk\ pass\ benefit\ for\ remote\ workers|zouk\ pass\ benefit\ for\ remote\ team\ members|remote\ zouk\ pass\ benefit|remote\ zouk\ pass\ benefits|remote\ zouk\ pass\ benefit\ program|zouk\ pass\ benefit\ for\ hybrid\ staff|zouk\ pass\ benefit\ for\ hybrid\ employees|hybrid\ zouk\ pass\ benefit|zouk\ pass\ benefit\ for\ on\-site\ staff|staff\ zouk\ pass\ benefit|staff\ zouk\ pass\ benefits|zouk\ pass\ benefit\ schemes|zouk\ pass\ benefits\ schemes|zouk\ pass\ benefit\ of\ \$50|zouk\ pass\ benefits\ of\ \$50|zouk\ pass\ benefit\ of\ \$25|zouk\ pass\ benefit\ of\ \$200|monthly\ free\ zouk\ pass\ benefits|free\ monthly\ zouk\ pass\ benefit\ program|with\ zouk\ pass\ benefits|with\ the\ zouk\ pass\ benefit|with\ the\ zouk\ pass\ benefits|our\ zouk\ pass\ benefit\ for\ staff|our\ zouk\ pass\ benefits\ for\ staff|our\ zouk\ pass\ benefit\ for\ employees|our\ zouk\ pass\ benefit\ for\ team|your\ zouk\ pass\ benefit\ for\ staff|zouk\ pass\ benefits\ provided|zouk\ pass\ benefit\ provided\ for\ staff|weekly\ zouk\ pass\ benefit\ program|weekly\ zouk\ pass\ benefits\ program|weekly\ zouk\ pass\ benefit\ plan|daily\ zouk\ pass\ benefit\ program|zouk\ pass\ benefit\ for\ part\-timers|zouk\ pass\ benefits\ for\ part\-timers|zouk\ pass\ benefit\ for\ part\-time\ staff|zouk\ pass\ benefit\ for\ full\-time\ staff|complimentary\ zouk\ pass\ benefit|complimentary\ zouk\ pass\ benefits|zouk\ pass\ benefit\ for\ vendors|zouk\ pass\ benefits\ for\ vendors|zouk\ pass\ benefit\ onsite|zouk\ pass\ benefits\ onsite|zouk\ pass\ benefit\ on\-site|zouk\ pass\ benefit\ for\ seasonal\ staff|zouk\ pass\ benefits\ for\ seasonal\ staff|zouk\ pass\ benefit\ for\ temporary\ staff|zouk\ pass\ benefits\ for\ temporary\ staff|zouk\ pass\ benefit\ for\ contract\ staff|zouk\ pass\ benefits\ for\ contract\ staff|zouk\ pass\ benefits\ for\ on\-site\ staff|zouk\ pass\ benefits\ for\ on\-site\ employees|zouk\ pass\ benefits\ for\ hybrid\ staff|zouk\ pass\ benefits\ for\ hybrid\ employees|zouk\ pass\ benefit\ for\ hybrid\ team|zouk\ pass\ benefits\ for\ hybrid\ team|zouk\ pass\ benefits\ for\ remote\ workers|zouk\ pass\ benefit\ for\ on\-site\ team|zouk\ pass\ benefits\ for\ on\-site\ team|zouk\ pass\ benefit\ for\ on\-site\ workers|zouk\ pass\ benefits\ for\ on\-site\ workers|zouk\ pass\ benefit\ included\ for\ everyone|zouk\ pass\ benefits\ included\ for\ everyone|zouk\ pass\ benefit\ \(free\)|zouk\ pass\ benefits\ \(free\)|zouk\ pass\ benefit\ for\ seasonal\ employees|zouk\ pass\ benefit\ for\ temporary\ employees|seasonal\ zouk\ pass\ benefit|temporary\ zouk\ pass\ benefit|zouk\ pass\ benefit\ for\ seasonal\ workers|zouk\ pass\ benefits\ for\ seasonal\ workers|zouk\ pass\ benefit\ for\ contract\ workers|zouk\ pass\ benefits\ for\ contract\ workers|zouk\ pass\ benefit\ for\ hybrid\ workers|zouk\ pass\ benefits\ for\ hybrid\ workers|zouk\ pass\ benefit\ options|zouk\ pass\ benefits\ options|zouk\ pass\ benefit\ option|zouk\ pass\ benefit\ for\ volunteers|zouk\ pass\ benefits\ for\ volunteers|zouk\ pass\ benefits\?|zouk\ pass\ benefits:|zouk\ pass\ benefits\.|zouk\ pass\ benefits!|zouk\ pass\ benefits\)|zouk\ pass\ benefit\ included\ for\ all|employees\ zouk\ pass\ benefit|employees\ zouk\ pass\ benefits|a\ zouk\ pass\ benefit\ for\ employees|a\ zouk\ pass\ benefit\ for\ staff|the\ zouk\ pass\ benefit\ for\ employees|the\ zouk\ pass\ benefit\ for\ staff|zouk\ pass\ benefit\ for\ the\ whole\ team|zouk\ pass\ benefits\ for\ the\ whole\ team|zouk\ pass\ benefit\ for\ everybody|zouk\ pass\ benefits\ for\ everybody|paid\ zouk\ pass\ benefit|paid\ zouk\ pass\ benefits|zouk\ pass\ benefit\ reimbursement|zouk\ pass\ benefits\ reimbursement|zouk\ pass\ benefit\ for\ new\ staff|zouk\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ zouk\ pass\ benefit|includes\ generous\ zouk\ pass\ benefit|zouk\ pass\ benefit\ for\ new\ employees|zouk\ pass\ benefits\ for\ new\ employees|zouk\ pass\ benefit\ for\ all|zouk\ pass\ benefits\ for\ all|zouk\ pass\ benefit\ for\ the\ staff|zouk\ pass\ benefits\ for\ the\ staff|zouk\ pass\ benefit\ for\ the\ employees|zouk\ pass\ benefits\ for\ the\ employees|zouk\ pass\ benefit\ for\ people|zouk\ pass\ benefits\ for\ people|zouk\ pass\ benefit\ for\ the\ office|zouk\ pass\ benefits\ for\ the\ office|offers\ zouk\ pass\ benefit|offers\ zouk\ pass\ benefits|zouk\ pass\ benefit\ at\ no\ cost|zouk\ pass\ benefits\ at\ no\ cost|zouk\ pass\ benefit\ annually|zouk\ pass\ benefits\ annually|zouk\ pass\ benefit\ yearly|zouk\ pass\ benefits\ yearly|zouk\ pass\ benefit\ for\ staff\ members|zouk\ pass\ benefits\ for\ staff\ members|zouk\ pass\ benefit\ of\ \$75|zouk\ pass\ benefit\ of\ \$150|zouk\ pass\ benefit\ of\ \$1000|yearly\ zouk\ pass\ benefit|yearly\ zouk\ pass\ benefits|we\ offer\ a\ zouk\ pass\ benefit|we\ offer\ zouk\ pass\ benefit|zouk\ pass\ benefit\ applies|zouk\ pass\ benefits\ apply|zouk\ pass\ benefit\ eligibility|zouk\ pass\ benefits\ eligibility|zouk\ pass\ benefit\ for\ freelancers|zouk\ pass\ benefits\ for\ freelancers|zouk\ pass\ benefit\ for\ gig\ workers|zouk\ pass\ benefit\ for\ shift\ workers|zouk\ pass\ benefit\ for\ night\ staff|zouk\ pass\ benefit\ for\ weekend\ staff|zouk\ pass\ benefit\ for\ hourly\ staff|zouk\ pass\ benefit\ for\ managers|zouk\ pass\ benefit\ for\ directors|zouk\ pass\ benefit\ for\ drivers|zouk\ pass\ benefit\ for\ nurses|zouk\ pass\ benefit\ for\ trainees|zouk\ pass\ benefit\ for\ part\-time\ workers|zouk\ pass\ benefits\ for\ part\-time\ workers|zouk\ pass\ benefit\ for\ full\-time\ workers|zouk\ pass\ benefits\ for\ full\-time\ workers|zouk\ pass\ benefit\ for\ our\ contractors|zouk\ pass\ benefits\ for\ our\ contractors|zouk\ pass\ benefit\ of\ \$250|zouk\ pass\ benefit\ of\ \$300|zouk\ pass\ benefit\ worth\ \$100|zouk\ pass\ benefit\ worth\ \$500|zouk\ pass\ benefit\ up\ to\ \$100|zouk\ pass\ benefits\ up\ to\ \$100|zouk\ pass\ benefit\ \(monthly\)|zouk\ pass\ benefits\ \(monthly\)|zouk\ pass\ benefit\ \(remote\)|zouk\ pass\ benefit\ \(for\ employees\)|zouk\ pass\ benefit\ subsidy|zouk\ pass\ benefit\ discount|zouk\ pass\ benefit\ voucher|subsidized\ zouk\ pass\ benefit|subsidized\ zouk\ pass\ benefits|company\ zouk\ pass\ benefit|company\ zouk\ pass\ benefits|zouk\ pass\ benefit\ –\ program|zouk\ pass\ benefit\ –\ included|zouk\ pass\ benefit!!|zouk\ pass\ benefits!!|zouk\ pass\ benefit!\?|zouk\ pass\ benefit\ for\ students|zouk\ pass\ benefits\ for\ students|zouk\ pass\ benefit\ for\ learners|zouk\ pass\ benefits\ for\ learners|zouk\ pass\ benefit\ for\ pupils|zouk\ pass\ benefit\ for\ teachers|zouk\ pass\ benefit\ for\ parents|zouk\ pass\ benefit\ for\ graduates|zouk\ pass\ benefit\ for\ alumni|zouk\ pass\ benefit\ for\ a\ student|student\ zouk\ pass\ benefit|student\ zouk\ pass\ benefits|zouk\ pass\ benefit\ credit|zouk\ pass\ benefits\ credit|zouk\ pass\ benefit\ credits|zouk\ pass\ benefit\ worth\ \$250|zouk\ pass\ benefits\ worth\ \$250|zouk\ pass\ benefit\ worth\ \$50|zouk\ pass\ benefit\ worth\ \$200|zouk\ pass\ benefit\ worth\ \$75|zouk\ pass\ benefit\ worth\ \$150|zouk\ pass\ benefit\ of\ \$500|zouk\ pass\ benefits\ of\ \$500|zouk\ pass\ benefit\ up\ to\ \$250|zouk\ pass\ benefits\ up\ to\ \$250|zouk\ pass\ benefit\ allowance|zouk\ pass\ benefits\ allowance|zouk\ pass\ benefit\ cashback|zouk\ pass\ benefit\ rebate|zouk\ pass\ benefit\ refund|zouk\ pass\ benefit\-programs|zouk\ pass\ benefits\-programs|zouk\ pass\ benefit\-plans|zouk\ pass\ benefit\-packages|zouk\ pass\ benefit–program|zouk\ pass\ benefit–programs|zouk\ pass\ benefit–plan|zouk\ pass\ benefit–plans|zouk\ pass\ benefit–package|zouk\ pass\ benefit–packages|zouk\ pass\ benefits–program|zouk\ pass\ benefits–programs|zouk\ pass\ benefit—program|zouk\ pass\ benefit—programs|zouk\ pass\ benefit—plan|zouk\ pass\ benefit—package|zouk\ pass\ benefit\ \(staff\)|zouk\ pass\ benefits\ \(staff\)|zouk\ pass\ benefit\ \(employees\)|zouk\ pass\ benefit\ \(team\)|zouk\ pass\ benefit\ \(all\ staff\)|zouk\ pass\ benefit\ \(everyone\)|zouk\ pass\ benefit\ \(for\ staff\)|no\ zouk\ pass\ benefit|no\ zouk\ pass\ benefits|zouk\ pass\ benefit\ policy|zouk\ pass\ benefits\ policy|zouk\ pass\ benefit\ policies|zouk\ pass\ benefits–plan|zouk\ pass\ benefits–plans|zouk\ pass\ benefits–package|zouk\ pass\ benefits–packages|zouk\ pass\ benefits—program|zouk\ pass\ benefits—programs|zouk\ pass\ benefits—plan|zouk\ pass\ benefits—plans|zouk\ pass\ benefits—package|zouk\ pass\ benefits—packages|zouk\ pass\ benefit—plans|zouk\ pass\ benefit—packages|zouk\ pass\ benefit\-perk|zouk\ pass\ benefit\-perks|zouk\ pass\ benefits\-perk|zouk\ pass\ benefit\-scheme|zouk\ pass\ benefit\-schemes|zouk\ pass\ benefit\-option|zouk\ pass\ benefit\-options|zouk\ pass\ benefit\-policy|zouk\ pass\ benefit\-policies|zouk\ pass\ benefit\-entitlement|zouk\ pass\ benefit\-reimbursement|zouk\ pass\ benefit\-stipend|zouk\ pass\ benefit\-allowance|a\ zouk\ pass\ benefit\ plan|a\ zouk\ pass\ benefit\ plans|a\ zouk\ pass\ benefit\ package|a\ zouk\ pass\ benefit\ packages|a\ zouk\ pass\ benefits\ plan|a\ zouk\ pass\ benefits\ package|a\ zouk\ pass\ benefit\ perk|a\ zouk\ pass\ benefit\ scheme|a\ zouk\ pass\ benefit\ policy|the\ zouk\ pass\ benefit\ plan|the\ zouk\ pass\ benefit\ package|the\ zouk\ pass\ benefits\ plan|the\ zouk\ pass\ benefits\ package|the\ zouk\ pass\ benefit\ perk|the\ zouk\ pass\ benefit\ scheme|zouk\ pass\ benefit\ today|zouk\ pass\ benefits\ today|zouk\ pass\ benefit\ now|zouk\ pass\ benefits\ now|zouk\ pass\ benefit\ plan\ today|zouk\ pass\ benefit\ program\ today|zouk\ pass\ benefit\ of\ \$400|zouk\ pass\ benefits\ of\ \$400|zouk\ pass\ benefit\ worth\ \$400|zouk\ pass\ benefits\ worth\ \$400|zouk\ pass\ benefit\ up\ to\ \$400|zouk\ pass\ benefits\ up\ to\ \$400|zouk\ pass\ benefit\ of\ \$600|zouk\ pass\ benefits\ of\ \$600|zouk\ pass\ benefit\ worth\ \$600|zouk\ pass\ benefits\ worth\ \$600|zouk\ pass\ benefit\ up\ to\ \$600|zouk\ pass\ benefits\ up\ to\ \$600|zouk\ pass\ benefit\ of\ \$800|zouk\ pass\ benefits\ of\ \$800|zouk\ pass\ benefit\ worth\ \$800|zouk\ pass\ benefits\ worth\ \$800|zouk\ pass\ benefit\ up\ to\ \$800|zouk\ pass\ benefits\ up\ to\ \$800|zouk\ pass\ benefit\ for\ dads|zouk\ pass\ benefits\ for\ dads|zouk\ pass\ benefit\ for\ fathers|zouk\ pass\ benefits\ for\ fathers|zouk\ pass\ benefits\ for\ parents|zouk\ pass\ benefit\ for\ crew|zouk\ pass\ benefits\ for\ crew|zouk\ pass\ benefit\ for\ aides|zouk\ pass\ benefits\ for\ aides|zouk\ pass\ benefit\ for\ temps|zouk\ pass\ benefits\ for\ temps|zouk\ pass\ benefit\ for\ helpers|zouk\ pass\ benefits\ for\ helpers|zouk\ pass\ benefit\ for\ apprentices|zouk\ pass\ benefits\ for\ apprentices|zouk\ pass\ benefit\ for\ applicants|zouk\ pass\ benefits\ for\ applicants|zouk\ pass\ benefit\ for\ candidates|zouk\ pass\ benefits\ for\ candidates|zouk\ pass\ benefit\ for\ executives|zouk\ pass\ benefits\ for\ executives|zouk\ pass\ benefit\ bonus|zouk\ pass\ benefits\ bonus|zouk\ pass\ benefit\ grant|zouk\ pass\ benefits\ grant|zouk\ pass\ benefit\ points|zouk\ pass\ benefits\ points|zouk\ pass\ benefit\ reward|zouk\ pass\ benefits\ reward|zouk\ pass\ benefit\ coverage|zouk\ pass\ benefits\ coverage|zouk\ pass\ benefit\ fund|zouk\ pass\ benefits\ fund|zouk\ pass\ benefit\ support|zouk\ pass\ benefits\ support|additional\ zouk\ pass\ benefit|additional\ zouk\ pass\ benefits|extra\ zouk\ pass\ benefit|extra\ zouk\ pass\ benefits|zouk\ pass\ benefit\ \$400|zouk\ pass\ benefits\ \$400|zouk\ pass\ benefit\ \$600|zouk\ pass\ benefits\ \$600|zouk\ pass\ benefit\ \$800|zouk\ pass\ benefits\ \$800|zouk\ pass\ benefit\ \$900|zouk\ pass\ benefits\ \$900|zouk\ pass\ benefit\ of\ \$900|zouk\ pass\ benefits\ of\ \$900|zouk\ pass\ benefit\ worth\ \$900|zouk\ pass\ benefits\ worth\ \$900|zouk\ pass\ benefit\ up\ to\ \$900|zouk\ pass\ benefits\ up\ to\ \$900|zouk\ pass\ benefit\ for\ moms|zouk\ pass\ benefits\ for\ moms|zouk\ pass\ benefit\ for\ mothers|zouk\ pass\ benefits\ for\ mothers|zouk\ pass\ benefit\ for\ kids|zouk\ pass\ benefits\ for\ kids|zouk\ pass\ benefit\ for\ children|zouk\ pass\ benefits\ for\ children|zouk\ pass\ benefit\ for\ seniors|zouk\ pass\ benefits\ for\ seniors|zouk\ pass\ benefit\ for\ retirees|zouk\ pass\ benefits\ for\ retirees|zouk\ pass\ benefit\ for\ veterans|zouk\ pass\ benefits\ for\ veterans|zouk\ pass\ benefit\ for\ spouses|zouk\ pass\ benefits\ for\ spouses|zouk\ pass\ benefit\ for\ partners|zouk\ pass\ benefits\ for\ partners|zouk\ pass\ benefit\ for\ families|zouk\ pass\ benefits\ for\ families|zouk\ pass\ benefit\ for\ dependents|zouk\ pass\ benefits\ for\ dependents|zouk\ pass\ benefit\ card|zouk\ pass\ benefits\ card|zouk\ pass\ benefit\ pass|zouk\ pass\ benefits\ pass|zouk\ pass\ benefit\ access|zouk\ pass\ benefits\ access|zouk\ pass\ benefit\ entry|zouk\ pass\ benefits\ entry|zouk\ pass\ benefit\ \$1000|zouk\ pass\ benefits\ \$1000|zouk\ pass\ benefit\ worth\ \$1000|zouk\ pass\ benefits\ worth\ \$1000|zouk\ pass\ benefit\ up\ to\ \$1000|zouk\ pass\ benefits\ up\ to\ \$1000|zouk\ pass\ benefit\ \$125|zouk\ pass\ benefits\ \$125|zouk\ pass\ benefit\ \$175|zouk\ pass\ benefits\ \$175|zouk\ pass\ benefit\ for\ grandparents|zouk\ pass\ benefits\ for\ grandparents|zouk\ pass\ benefit\ for\ toddlers|zouk\ pass\ benefits\ for\ toddlers|zouk\ pass\ benefit\ for\ infants|zouk\ pass\ benefits\ for\ infants|zouk\ pass\ benefit\ for\ babies|zouk\ pass\ benefits\ for\ babies|zouk\ pass\ benefit\ for\ teens|zouk\ pass\ benefits\ for\ teens|zouk\ pass\ benefit\ for\ teenagers|zouk\ pass\ benefits\ for\ teenagers|zouk\ pass\ benefit\ for\ adults|zouk\ pass\ benefits\ for\ adults|zouk\ pass\ benefit\ for\ women|zouk\ pass\ benefits\ for\ women|zouk\ pass\ benefit\ for\ men|zouk\ pass\ benefits\ for\ men|zouk\ pass\ benefit\ for\ girls|zouk\ pass\ benefits\ for\ girls|zouk\ pass\ benefit\ for\ boys|zouk\ pass\ benefits\ for\ boys|zouk\ pass\ benefit\ ticket|zouk\ pass\ benefits\ ticket|zouk\ pass\ benefits\ voucher|zouk\ pass\ benefit\ membership|zouk\ pass\ benefits\ membership|zouk\ pass\ benefit\ subscription|zouk\ pass\ benefits\ subscription|zouk\ pass\ benefit\ \$1500|zouk\ pass\ benefits\ \$1500|zouk\ pass\ benefit\ worth\ \$1500|zouk\ pass\ benefits\ worth\ \$1500|zouk\ pass\ benefit\ up\ to\ \$1500|zouk\ pass\ benefits\ up\ to\ \$1500|zouk\ pass\ benefit\ \$225|zouk\ pass\ benefits\ \$225|zouk\ pass\ benefit\ \$275|zouk\ pass\ benefits\ \$275|zouk\ pass\ benefit\ is\ included|zouk\ pass\ benefits\ are\ included|zouk\ pass\ benefit\ is\ provided|zouk\ pass\ benefits\ are\ provided|zouk\ pass\ benefit\ \-\ included|zouk\ pass\ benefits\ \-\ included|zouk\ pass\ benefit\ \-\ provided|zouk\ pass\ benefits\ \-\ provided|a\ monthly\ zouk\ pass\ benefit|a\ monthly\ zouk\ pass\ benefits|the\ monthly\ zouk\ pass\ benefit|zouk\ pass\ benefit\ per\ month|zouk\ pass\ benefits\ per\ month|zouk\ pass\ benefit\ per\ year|zouk\ pass\ benefits\ per\ year|zouk\ pass\ benefit\ \(worth\ \$100\)|zouk\ pass\ benefits\ \(worth\ \$100\)|zouk\ pass\ benefit\ \&\ more|zouk\ pass\ benefits\ \&\ more|zouk\ pass\ benefit\ from\ day\ one|zouk\ pass\ benefits\ from\ day\ one|zouk\ pass\ benefit\ for\ every\ employee|zouk\ pass\ benefits\ for\ every\ employee|zouk\ pass\ benefit\ for\ each\ employee|zouk\ pass\ benefits\ for\ each\ employee|zouk\ pass\ benefit\ for\ every\ worker|zouk\ pass\ benefits\ for\ every\ worker|zouk\ pass\ benefit\ for\ each\ worker|zouk\ pass\ benefits\ for\ each\ worker|zouk\ pass\ benefit\ for\ employee|zouk\ pass\ benefits\ for\ employee|zouk\ pass\ benefit\ for\ worker|zouk\ pass\ benefits\ for\ worker|zouk\ pass\ benefit\ for\ all\ the\ staff|zouk\ pass\ benefits\ for\ all\ the\ staff|zouk\ pass\ benefit\ for\ all\ the\ employees|zouk\ pass\ benefits\ for\ all\ the\ employees|zouk\ pass\ benefit\ perks|zouk\ pass\ benefits\ perks|zouk\ pass\ benefit\ weekly|zouk\ pass\ benefits\ weekly|zouk\ pass\ benefit\ \$700|zouk\ pass\ benefits\ \$700|zouk\ pass\ benefit\ \$500|zouk\ pass\ benefits\ \$500|zouk\ pass\ benefit\ worth\ \$950|zouk\ pass\ benefits\ worth\ \$950|zouk\ pass\ benefit\ worth\ \$700|zouk\ pass\ benefits\ worth\ \$700|zouk\ pass\ benefit\ up\ to\ \$700|zouk\ pass\ benefits\ up\ to\ \$700|zouk\ pass\ benefit\ for\ sons|zouk\ pass\ benefits\ for\ sons|zouk\ pass\ benefit\ for\ daughters|zouk\ pass\ benefits\ for\ daughters|zouk\ pass\ benefit\ for\ siblings|zouk\ pass\ benefits\ for\ siblings|zouk\ pass\ benefit\ for\ brothers|zouk\ pass\ benefits\ for\ brothers|zouk\ pass\ benefit\ for\ sisters|zouk\ pass\ benefits\ for\ sisters|zouk\ pass\ benefit\ for\ husbands|zouk\ pass\ benefits\ for\ husbands|zouk\ pass\ benefit\ for\ wives|zouk\ pass\ benefits\ for\ wives|zouk\ pass\ benefit\ for\ grandchildren|zouk\ pass\ benefits\ for\ grandchildren|zouk\ pass\ benefit\ for\ nieces|zouk\ pass\ benefits\ for\ nieces|zouk\ pass\ benefit\ for\ nephews|zouk\ pass\ benefits\ for\ nephews|zouk\ pass\ benefit\ for\ uncles|zouk\ pass\ benefits\ for\ uncles|zouk\ pass\ benefit\ for\ aunts|zouk\ pass\ benefits\ for\ aunts|zouk\ pass\ benefit\ for\ cousins|zouk\ pass\ benefits\ for\ cousins|zouk\ pass\ benefit\ wallet|zouk\ pass\ benefits\ wallet|zouk\ pass\ benefit\ gift|zouk\ pass\ benefits\ gift|zouk\ pass\ benefit\ coupon|zouk\ pass\ benefits\ coupon|zouk\ pass\ benefit\ deal|zouk\ pass\ benefits\ deal|zouk\ pass\ benefit\ credit\ card|zouk\ pass\ benefits\ credit\ card|zouk\ pass\ benefit\ gift\ card|zouk\ pass\ benefits\ gift\ card|zouk\ pass\ benefit\ \$2000|zouk\ pass\ benefits\ \$2000|zouk\ pass\ benefit\ worth\ \$2000|zouk\ pass\ benefits\ worth\ \$2000|zouk\ pass\ benefit\ up\ to\ \$2000|zouk\ pass\ benefits\ up\ to\ \$2000|zouk\ pass\ benefit\ \$325|zouk\ pass\ benefits\ \$325|zouk\ pass\ benefit\ \$375|zouk\ pass\ benefits\ \$375|zouk\ pass\ benefit…|zouk\ pass\ benefits…|zouk\ pass\ benefit\ …|zouk\ pass\ benefits\ …|zouk\ pass\ benefit\-|zouk\ pass\ benefits\-|zouk\ pass\ benefit\ \-|zouk\ pass\ benefits\ \-|zouk\ pass\ benefit–|zouk\ pass\ benefits–|zouk\ pass\ benefit—|zouk\ pass\ benefits—|zouk\ pass\ benefit\ wallet\ for\ employees|zouk\ pass\ benefits\ wallet\ for\ employees|zouk\ pass\ benefit\ wallet\ for\ staff|zouk\ pass\ benefits\ wallet\ for\ staff|zouk\ pass\ benefit\ for\ in\-laws|zouk\ pass\ benefits\ for\ in\-laws|zouk\ pass\ benefit\ for\ stepchildren|zouk\ pass\ benefits\ for\ stepchildren|zouk\ pass\ benefit\ for\ stepkids|zouk\ pass\ benefits\ for\ stepkids|zouk\ pass\ benefit\ for\ foster\ children|zouk\ pass\ benefits\ for\ foster\ children|zouk\ pass\ benefit\ for\ adopted\ children|zouk\ pass\ benefits\ for\ adopted\ children|zouk\ pass\ benefit\ for\ godchildren|zouk\ pass\ benefits\ for\ godchildren|zouk\ pass\ benefit\ for\ grandsons|zouk\ pass\ benefits\ for\ grandsons|zouk\ pass\ benefit\ for\ granddaughters|zouk\ pass\ benefits\ for\ granddaughters|zouk\ pass\ benefit\ for\ great\-grandchildren|zouk\ pass\ benefits\ for\ great\-grandchildren|zouk\ pass\ benefit\ for\ parents\-in\-law|zouk\ pass\ benefits\ for\ parents\-in\-law|zouk\ pass\ benefit\ for\ mothers\-in\-law|zouk\ pass\ benefits\ for\ mothers\-in\-law|zouk\ pass\ benefit\ for\ fathers\-in\-law|zouk\ pass\ benefits\ for\ fathers\-in\-law|zouk\ pass\ benefit\ for\ sisters\-in\-law|zouk\ pass\ benefits\ for\ sisters\-in\-law|zouk\ pass\ benefit\ for\ brothers\-in\-law|zouk\ pass\ benefits\ for\ brothers\-in\-law|zouk\ pass\ benefit\ check|zouk\ pass\ benefits\ check|zouk\ pass\ benefit\ payout|zouk\ pass\ benefits\ payout|zouk\ pass\ benefit\ app|zouk\ pass\ benefits\ app|zouk\ pass\ benefit\ portal|zouk\ pass\ benefits\ portal|zouk\ pass\ benefit\ account|zouk\ pass\ benefits\ account|zouk\ pass\ benefit\ balance|zouk\ pass\ benefits\ balance|zouk\ pass\ benefit\ \$2500|zouk\ pass\ benefits\ \$2500|zouk\ pass\ benefit\ worth\ \$2500|zouk\ pass\ benefits\ worth\ \$2500|zouk\ pass\ benefit\ up\ to\ \$2500|zouk\ pass\ benefits\ up\ to\ \$2500|zouk\ pass\ benefit\ \$100|zouk\ pass\ benefits\ \$100|zouk\ pass\ benefit\ \$425|zouk\ pass\ benefits\ \$425|zouk\ pass\ benefit\ \$475|zouk\ pass\ benefits\ \$475|zouk\ pass\ benefit\ each\ month|zouk\ pass\ benefits\ each\ month|zouk\ pass\ benefit\ every\ month|zouk\ pass\ benefits\ every\ month|zouk\ pass\ benefit\ each\ year|zouk\ pass\ benefits\ each\ year|zouk\ pass\ benefit\ every\ year|zouk\ pass\ benefits\ every\ year|zouk\ pass\ benefit\ each\ week|zouk\ pass\ benefits\ each\ week|zouk\ pass\ benefit\ every\ week|zouk\ pass\ benefits\ every\ week|zouk\ pass\ benefit\ each\ day|zouk\ pass\ benefits\ each\ day|zouk\ pass\ benefit\ every\ day|zouk\ pass\ benefits\ every\ day|zouk\ pass\ benefit\ per\ week|zouk\ pass\ benefits\ per\ week|zouk\ pass\ benefit\ per\ day|zouk\ pass\ benefits\ per\ day|zouk\ pass\ benefit;|zouk\ pass\ benefits;|zouk\ pass\ benefit,|zouk\ pass\ benefits,|zouk\ pass\ benefit\ check\ for\ employees|zouk\ pass\ benefits\ check\ for\ employees|zouk\ pass\ benefit\ account\ for\ staff|zouk\ pass\ benefits\ account\ for\ staff|free\ zouk\ pass\ benefits\ for\ all\ staff|free\ zouk\ pass\ benefit\ for\ all\ employees|free\ zouk\ pass\ benefits\ for\ all\ employees|free\ zouk\ pass\ benefits\ for\ team|free\ zouk\ pass\ benefit\ for\ volunteers|free\ zouk\ pass\ benefits\ for\ volunteers|free\ zouk\ pass\ benefit\ for\ workers|free\ zouk\ pass\ benefits\ for\ workers|free\ zouk\ pass\ benefit\ for\ everyone|free\ zouk\ pass\ benefits\ for\ everyone|free\ zouk\ pass\ benefit\ for\ team\ members|free\ zouk\ pass\ benefits\ for\ team\ members|free\ zouk\ pass\ benefit\ for\ colleagues|free\ zouk\ pass\ benefits\ for\ colleagues|includes\ zouk\ pass\ benefit\ for\ staff|includes\ zouk\ pass\ benefits\ for\ staff|includes\ zouk\ pass\ benefit\ for\ employees|includes\ zouk\ pass\ benefits\ for\ employees|includes\ zouk\ pass\ benefit\ for\ all\ staff|includes\ zouk\ pass\ benefits\ for\ all\ staff|includes\ zouk\ pass\ benefit\ for\ all\ employees|includes\ zouk\ pass\ benefits\ for\ all\ employees|includes\ zouk\ pass\ benefit\ for\ team|includes\ zouk\ pass\ benefits\ for\ team|includes\ zouk\ pass\ benefit\ for\ volunteers|includes\ zouk\ pass\ benefits\ for\ volunteers|includes\ zouk\ pass\ benefit\ for\ workers|includes\ zouk\ pass\ benefits\ for\ workers|includes\ zouk\ pass\ benefit\ for\ everyone|includes\ zouk\ pass\ benefits\ for\ everyone|includes\ zouk\ pass\ benefit\ for\ team\ members|includes\ zouk\ pass\ benefits\ for\ team\ members|includes\ zouk\ pass\ benefit\ for\ colleagues|includes\ zouk\ pass\ benefits\ for\ colleagues|with\ zouk\ pass\ benefit\ for\ staff|with\ zouk\ pass\ benefits\ for\ staff|with\ zouk\ pass\ benefit\ for\ employees|with\ zouk\ pass\ benefits\ for\ employees|with\ zouk\ pass\ benefit\ for\ all\ staff|with\ zouk\ pass\ benefits\ for\ all\ staff|with\ zouk\ pass\ benefit\ for\ all\ employees|with\ zouk\ pass\ benefits\ for\ all\ employees|with\ zouk\ pass\ benefit\ for\ team|with\ zouk\ pass\ benefits\ for\ team|with\ zouk\ pass\ benefit\ for\ volunteers|with\ zouk\ pass\ benefits\ for\ volunteers|with\ zouk\ pass\ benefit\ for\ workers|with\ zouk\ pass\ benefits\ for\ workers|with\ zouk\ pass\ benefit\ for\ everyone|with\ zouk\ pass\ benefits\ for\ everyone|with\ zouk\ pass\ benefit\ for\ team\ members|with\ zouk\ pass\ benefits\ for\ team\ members|with\ zouk\ pass\ benefit\ for\ colleagues|with\ zouk\ pass\ benefits\ for\ colleagues|our\ zouk\ pass\ benefits\ for\ employees|our\ zouk\ pass\ benefit\ for\ all\ staff|our\ zouk\ pass\ benefits\ for\ all\ staff|our\ zouk\ pass\ benefit\ for\ all\ employees|our\ zouk\ pass\ benefits\ for\ all\ employees|our\ zouk\ pass\ benefits\ for\ team|our\ zouk\ pass\ benefit\ for\ volunteers|our\ zouk\ pass\ benefits\ for\ volunteers|our\ zouk\ pass\ benefit\ for\ workers|our\ zouk\ pass\ benefits\ for\ workers|our\ zouk\ pass\ benefit\ for\ everyone|our\ zouk\ pass\ benefits\ for\ everyone|our\ zouk\ pass\ benefit\ for\ team\ members|our\ zouk\ pass\ benefits\ for\ team\ members|our\ zouk\ pass\ benefit\ for\ colleagues|our\ zouk\ pass\ benefits\ for\ colleagues|your\ zouk\ pass\ benefits\ for\ staff|your\ zouk\ pass\ benefit\ for\ employees|your\ zouk\ pass\ benefits\ for\ employees|your\ zouk\ pass\ benefit\ for\ all\ staff|your\ zouk\ pass\ benefits\ for\ all\ staff|your\ zouk\ pass\ benefit\ for\ all\ employees|your\ zouk\ pass\ benefits\ for\ all\ employees|your\ zouk\ pass\ benefit\ for\ team|your\ zouk\ pass\ benefits\ for\ team|your\ zouk\ pass\ benefit\ for\ volunteers|your\ zouk\ pass\ benefits\ for\ volunteers|your\ zouk\ pass\ benefit\ for\ workers|your\ zouk\ pass\ benefits\ for\ workers|your\ zouk\ pass\ benefit\ for\ everyone|your\ zouk\ pass\ benefits\ for\ everyone|your\ zouk\ pass\ benefit\ for\ team\ members|your\ zouk\ pass\ benefits\ for\ team\ members|your\ zouk\ pass\ benefit\ for\ colleagues|your\ zouk\ pass\ benefits\ for\ colleagues|zouk\ pass\ benefit\ for\ widows|zouk\ pass\ benefits\ for\ widows|zouk\ pass\ benefit\ for\ widowers|zouk\ pass\ benefits\ for\ widowers|zouk\ pass\ benefit\ for\ orphans|zouk\ pass\ benefits\ for\ orphans|zouk\ pass\ benefit\ for\ foster\ parents|zouk\ pass\ benefits\ for\ foster\ parents|zouk\ pass\ benefit\ for\ single\ parents|zouk\ pass\ benefits\ for\ single\ parents|zouk\ pass\ benefit\ for\ new\ parents|zouk\ pass\ benefits\ for\ new\ parents|zouk\ pass\ benefit\ for\ expecting\ mothers|zouk\ pass\ benefits\ for\ expecting\ mothers|zouk\ pass\ benefit\ for\ pregnant\ women|zouk\ pass\ benefits\ for\ pregnant\ women|zouk\ pass\ benefit\ helpline|zouk\ pass\ benefits\ helpline|zouk\ pass\ benefit\ hotline|zouk\ pass\ benefits\ hotline|zouk\ pass\ benefit\ center|zouk\ pass\ benefits\ center|zouk\ pass\ benefit\ centre|zouk\ pass\ benefits\ centre|zouk\ pass\ benefit\ office|zouk\ pass\ benefits\ office|zouk\ pass\ benefit\ desk|zouk\ pass\ benefits\ desk|zouk\ pass\ benefit\ line|zouk\ pass\ benefits\ line|zouk\ pass\ benefit\ \$3000|zouk\ pass\ benefits\ \$3000|zouk\ pass\ benefit\ worth\ \$3000|zouk\ pass\ benefits\ worth\ \$3000|zouk\ pass\ benefit\ up\ to\ \$3000|zouk\ pass\ benefits\ up\ to\ \$3000|zouk\ pass\ benefit\ \$525|zouk\ pass\ benefits\ \$525|zouk\ pass\ benefit\ \$575|zouk\ pass\ benefits\ \$575|zouk\ pass\ benefit\ twice\ a\ month|zouk\ pass\ benefits\ twice\ a\ month|zouk\ pass\ benefit\ twice\ a\ year|zouk\ pass\ benefits\ twice\ a\ year|zouk\ pass\ benefit\ once\ a\ month|zouk\ pass\ benefits\ once\ a\ month|zouk\ pass\ benefit\ once\ a\ year|zouk\ pass\ benefits\ once\ a\ year|zouk\ pass\ benefit\.\.|zouk\ pass\ benefits\.\.|free\ zouk\-pass\ benefit|free\ zouk\-pass\ benefits|includes\ zouk\-pass\ benefit|includes\ zouk\-pass\ benefits|with\ zouk\-pass\ benefit|with\ zouk\-pass\ benefits|our\ zouk\-pass\ benefit|our\ zouk\-pass\ benefits|your\ zouk\-pass\ benefit|your\ zouk\-pass\ benefits|a\ zouk\-pass\ benefits|the\ zouk\-pass\ benefit|monthly\ zouk\-pass\ benefit|monthly\ zouk\-pass\ benefits|annual\ zouk\-pass\ benefit|annual\ zouk\-pass\ benefits|generous\ zouk\-pass\ benefit|generous\ zouk\-pass\ benefits|paid\ zouk\-pass\ benefit|paid\ zouk\-pass\ benefits|zouk\-pass\ benefits\ for\ employees|zouk\-pass\ benefits\ for\ all\ staff|zouk\-pass\ benefits\ for\ all\ employees|zouk\-pass\ benefits\ for\ team|zouk\-pass\ benefit\ for\ volunteers|zouk\-pass\ benefits\ for\ volunteers|zouk\-pass\ benefit\ for\ workers|zouk\-pass\ benefits\ for\ workers|zouk\-pass\ benefit\ for\ everyone|zouk\-pass\ benefits\ for\ everyone|zouk\-pass\ benefit\ for\ team\ members|zouk\-pass\ benefits\ for\ team\ members|zouk\-pass\ benefit\ for\ colleagues|zouk\-pass\ benefits\ for\ colleagues|zouk\-pass\ benefit\ for\ contractors|zouk\-pass\ benefits\ for\ contractors|zouk\-pass\ benefit\ for\ interns|zouk\-pass\ benefits\ for\ interns|zouk\-pass\ benefit\ package|zouk\-pass\ benefits\ package|zouk\-pass\ benefit\ scheme|zouk\-pass\ benefits\ scheme|zouk\-pass\ benefit\ policy|zouk\-pass\ benefits\ policy|zouk\-pass\ benefit\ perk|zouk\-pass\ benefits\ perk|zouk\-pass\ benefit\ options|zouk\-pass\ benefits\ options|zouk\ pass\ benefit\ \$3500|zouk\ pass\ benefits\ \$3500|zouk\ pass\ benefit\ worth\ \$3500|zouk\ pass\ benefits\ worth\ \$3500|zouk\ pass\ benefit\ up\ to\ \$3500|zouk\ pass\ benefits\ up\ to\ \$3500|zouk\ pass\ benefit\ \$625|zouk\ pass\ benefits\ \$625|zouk\ pass\ benefit\ \$675|zouk\ pass\ benefits\ \$675|zouk\ pass\ benefit\ for\ stepparents|zouk\ pass\ benefits\ for\ stepparents|zouk\ pass\ benefit\ for\ stepmothers|zouk\ pass\ benefits\ for\ stepmothers|zouk\ pass\ benefit\ for\ stepfathers|zouk\ pass\ benefits\ for\ stepfathers|zouk\ pass\ benefit\ for\ godparents|zouk\ pass\ benefits\ for\ godparents|zouk\ pass\ benefit\ for\ godmothers|zouk\ pass\ benefits\ for\ godmothers|zouk\ pass\ benefit\ for\ godfathers|zouk\ pass\ benefits\ for\ godfathers|zouk\ pass\ benefit\ for\ boyfriends|zouk\ pass\ benefits\ for\ boyfriends|zouk\ pass\ benefit\ for\ girlfriends|zouk\ pass\ benefits\ for\ girlfriends|zouk\ pass\ benefit\ marketplace|zouk\ pass\ benefits\ marketplace|zouk\ pass\ benefit\ store|zouk\ pass\ benefits\ store|zouk\ pass\ benefit\ shop|zouk\ pass\ benefits\ shop|zouk\ pass\ benefit\ catalog|zouk\ pass\ benefits\ catalog|zouk\ pass\ benefit\ catalogue|zouk\ pass\ benefits\ catalogue|zouk\ pass\ benefit\ directory|zouk\ pass\ benefits\ directory|zouk\ pass\ benefit\ guide|zouk\ pass\ benefits\ guide|zouk\ pass\ benefit\ handbook|zouk\ pass\ benefits\ handbook|zouk\ pass\ benefit\ every\ other\ month|zouk\ pass\ benefits\ every\ other\ month|zouk\ pass\ benefit\ every\ other\ year|zouk\ pass\ benefits\ every\ other\ year|zouk\ pass\ benefit\ every\ other\ week|zouk\ pass\ benefits\ every\ other\ week|zouk\ pass\ benefit\ twice\ weekly|zouk\ pass\ benefits\ twice\ weekly|zouk\ pass\ benefit\ twice\ monthly|zouk\ pass\ benefits\ twice\ monthly|zouk\ pass\ benefit\ twice\ yearly|zouk\ pass\ benefits\ twice\ yearly|zouk\ pass\ benefit\ once\ weekly|zouk\ pass\ benefits\ once\ weekly|zouk\ pass\ benefits\.\.\.|"zouk\ pass\ benefit"|"zouk\ pass\ benefits"|'zouk\ pass\ benefit'|'zouk\ pass\ benefits'|“zouk\ pass\ benefit”|“zouk\ pass\ benefits”|‘zouk\ pass\ benefit’|‘zouk\ pass\ benefits’|\[zouk\ pass\ benefit\]|\[zouk\ pass\ benefits\]|\{zouk\ pass\ benefit\}|\{zouk\ pass\ benefits\}|«zouk\ pass\ benefit»|«zouk\ pass\ benefits»|\(zouk\ pass\ benefit|\(zouk\ pass\ benefits|\[zouk\ pass\ benefit|\[zouk\ pass\ benefits|zouk​\ pass\ benefit|zouk​\ pass\ benefits|zouk\ pass\ bene​fit|zouk\ pass\ bene​fits|zouk‌\ pass\ benefit|zouk‌\ pass\ benefits|zouk\ pass\ bene‌fit|zouk\ pass\ bene‌fits|zouk‍\ pass\ benefit|zouk‍\ pass\ benefits|zouk\ pass\ bene‍fit|zouk\ pass\ bene‍fits|zouk­\ pass\ benefit|zouk­\ pass\ benefits|zouk\ pass\ bene­fit|zouk\ pass\ bene­fits|zouk⁠\ pass\ benefit|zouk⁠\ pass\ benefits|zouk\ pass\ bene⁠fit|zouk\ pass\ bene⁠fits|zouk﻿\ pass\ benefit|zouk﻿\ pass\ benefits|zouk\ pass\ bene﻿fit|zouk\ pass\ bene﻿fits|zouk\ pass\ benefit\ \&\ perks|zouk\ pass\ benefits\ \&\ perks|zouk\ pass\ benefit\ \+\ perks|zouk\ pass\ benefits\ \+\ perks|zouk\ pass\ benefit\ \&\ benefits|zouk\ pass\ benefits\ \&\ benefits|zouk\ pass\ benefit\ \+\ benefits|zouk\ pass\ benefits\ \+\ benefits|zouk\ pass\ benefit\ \&\ extras|zouk\ pass\ benefits\ \&\ extras|zouk\ pass\ benefit\ \+\ extras|zouk\ pass\ benefits\ \+\ extras|plus\ zouk\ pass\ benefit|plus\ zouk\ pass\ benefits|plus\ zouk\ pass\ benefit\ program|plus\ zouk\ pass\ benefits\ program|also\ zouk\ pass\ benefit|also\ zouk\ pass\ benefits|also\ zouk\ pass\ benefit\ program|also\ zouk\ pass\ benefits\ program|our\ zouk\ pass\ benefit\ scheme|our\ zouk\ pass\ benefits\ scheme|our\ zouk\ pass\ benefit\ perk|our\ zouk\ pass\ benefits\ perk|your\ zouk\ pass\ benefits\ program|your\ zouk\ pass\ benefits\ plan|your\ zouk\ pass\ benefit\ package|your\ zouk\ pass\ benefits\ package|your\ zouk\ pass\ benefit\ scheme|your\ zouk\ pass\ benefits\ scheme|your\ zouk\ pass\ benefit\ perk|your\ zouk\ pass\ benefits\ perk|the\ zouk\ pass\ benefits\ program|the\ zouk\ pass\ benefits\ scheme|the\ zouk\ pass\ benefits\ perk|a\ zouk\ pass\ benefits\ scheme|a\ zouk\ pass\ benefits\ perk|free\ zouk\ pass\ benefit\ package|free\ zouk\ pass\ benefits\ package|free\ zouk\ pass\ benefit\ scheme|free\ zouk\ pass\ benefits\ scheme|free\ zouk\ pass\ benefit\ perk|free\ zouk\ pass\ benefits\ perk|staff\ zouk\ pass\ benefits\ program|staff\ zouk\ pass\ benefit\ plan|staff\ zouk\ pass\ benefits\ plan|staff\ zouk\ pass\ benefit\ package|staff\ zouk\ pass\ benefits\ package|staff\ zouk\ pass\ benefit\ scheme|staff\ zouk\ pass\ benefits\ scheme|staff\ zouk\ pass\ benefit\ perk|staff\ zouk\ pass\ benefits\ perk|employee\ zouk\ pass\ benefits\ plan|employee\ zouk\ pass\ benefit\ package|employee\ zouk\ pass\ benefits\ package|employee\ zouk\ pass\ benefit\ scheme|employee\ zouk\ pass\ benefits\ scheme|employee\ zouk\ pass\ benefit\ perk|employee\ zouk\ pass\ benefits\ perk|monthly\ zouk\ pass\ benefit\ scheme|monthly\ zouk\ pass\ benefits\ scheme|monthly\ zouk\ pass\ benefit\ perk|monthly\ zouk\ pass\ benefits\ perk|annual\ zouk\ pass\ benefits\ program|annual\ zouk\ pass\ benefits\ plan|annual\ zouk\ pass\ benefits\ package|annual\ zouk\ pass\ benefit\ scheme|annual\ zouk\ pass\ benefits\ scheme|annual\ zouk\ pass\ benefit\ perk|annual\ zouk\ pass\ benefits\ perk|generous\ zouk\ pass\ benefits\ plan|generous\ zouk\ pass\ benefits\ package|generous\ zouk\ pass\ benefit\ scheme|generous\ zouk\ pass\ benefits\ scheme|generous\ zouk\ pass\ benefit\ perk|generous\ zouk\ pass\ benefits\ perk|paid\ zouk\ pass\ benefit\ program|paid\ zouk\ pass\ benefits\ program|paid\ zouk\ pass\ benefit\ plan|paid\ zouk\ pass\ benefits\ plan|paid\ zouk\ pass\ benefit\ package|paid\ zouk\ pass\ benefits\ package|paid\ zouk\ pass\ benefit\ scheme|paid\ zouk\ pass\ benefits\ scheme|paid\ zouk\ pass\ benefit\ perk|paid\ zouk\ pass\ benefits\ perk|includes\ zouk\ pass\ benefits\ program|includes\ zouk\ pass\ benefit\ plan|includes\ zouk\ pass\ benefits\ plan|includes\ zouk\ pass\ benefit\ package|includes\ zouk\ pass\ benefits\ package|includes\ zouk\ pass\ benefit\ scheme|includes\ zouk\ pass\ benefits\ scheme|includes\ zouk\ pass\ benefit\ perk|includes\ zouk\ pass\ benefits\ perk|with\ zouk\ pass\ benefit\ program|with\ zouk\ pass\ benefits\ program|with\ zouk\ pass\ benefit\ plan|with\ zouk\ pass\ benefits\ plan|with\ zouk\ pass\ benefit\ package|with\ zouk\ pass\ benefits\ package|with\ zouk\ pass\ benefit\ scheme|with\ zouk\ pass\ benefits\ scheme|with\ zouk\ pass\ benefit\ perk|with\ zouk\ pass\ benefits\ perk|zouk\ pass\ benefit\ for\ fiances|zouk\ pass\ benefits\ for\ fiances|zouk\ pass\ benefit\ for\ fiancees|zouk\ pass\ benefits\ for\ fiancees|zouk\ pass\ benefit\ for\ roommates|zouk\ pass\ benefits\ for\ roommates|zouk\ pass\ benefit\ for\ housemates|zouk\ pass\ benefits\ for\ housemates|zouk\ pass\ benefit\ for\ neighbors|zouk\ pass\ benefits\ for\ neighbors|zouk\ pass\ benefit\ for\ neighbours|zouk\ pass\ benefits\ for\ neighbours|zouk\ pass\ benefit\ for\ guests|zouk\ pass\ benefits\ for\ guests|zouk\ pass\ benefit\ for\ visitors|zouk\ pass\ benefits\ for\ visitors|zouk\ pass\ benefit\ lounge|zouk\ pass\ benefits\ lounge|zouk\ pass\ benefit\ room|zouk\ pass\ benefits\ room|zouk\ pass\ benefit\ space|zouk\ pass\ benefits\ space|zouk\ pass\ benefit\ area|zouk\ pass\ benefits\ area|zouk\ pass\ benefit\ zone|zouk\ pass\ benefits\ zone|zouk\ pass\ benefit\ corner|zouk\ pass\ benefits\ corner|zouk\ pass\ benefit\ hub|zouk\ pass\ benefits\ hub|zouk\ pass\ benefit\ club|zouk\ pass\ benefits\ club|zouk\ pass\ benefit\ \$4000|zouk\ pass\ benefits\ \$4000|zouk\ pass\ benefit\ worth\ \$4000|zouk\ pass\ benefits\ worth\ \$4000|zouk\ pass\ benefit\ up\ to\ \$4000|zouk\ pass\ benefits\ up\ to\ \$4000|zouk\ pass\ benefit\ \$725|zouk\ pass\ benefits\ \$725|zouk\ pass\ benefit\ \$775|zouk\ pass\ benefits\ \$775|zouk\ pass\ benefit\ every\ fortnight|zouk\ pass\ benefits\ every\ fortnight|zouk\ pass\ benefit\ fortnightly|zouk\ pass\ benefits\ fortnightly|zouk\ pass\ benefit\ biweekly|zouk\ pass\ benefits\ biweekly|zouk\ pass\ benefit\ every\ two\ weeks|zouk\ pass\ benefits\ every\ two\ weeks|zouk\ pass\ benefit\ every\ two\ months|zouk\ pass\ benefits\ every\ two\ months|zouk\ pass\ benefit\~|zouk\ pass\ benefits\~|zouk\ pass\ benefit\*|zouk\ pass\ benefits\*|zouk\ pass\ benefit\ for\ landlords|zouk\ pass\ benefits\ for\ landlords|zouk\ pass\ benefit\ for\ landladies|zouk\ pass\ benefits\ for\ landladies|zouk\ pass\ benefit\ for\ tenants|zouk\ pass\ benefits\ for\ tenants|zouk\ pass\ benefit\ for\ renters|zouk\ pass\ benefits\ for\ renters|zouk\ pass\ benefit\ for\ homeowners|zouk\ pass\ benefits\ for\ homeowners|zouk\ pass\ benefit\ for\ residents|zouk\ pass\ benefits\ for\ residents|zouk\ pass\ benefit\ for\ occupants|zouk\ pass\ benefits\ for\ occupants|zouk\ pass\ benefit\ for\ dwellers|zouk\ pass\ benefits\ for\ dwellers|zouk\ pass\ benefit\ for\ lodgers|zouk\ pass\ benefits\ for\ lodgers|zouk\ pass\ benefit\ for\ boarders|zouk\ pass\ benefits\ for\ boarders|zouk\ pass\ benefit\ arena|zouk\ pass\ benefits\ arena|zouk\ pass\ benefit\ stadium|zouk\ pass\ benefits\ stadium|zouk\ pass\ benefit\ venue|zouk\ pass\ benefits\ venue|zouk\ pass\ benefit\ campus|zouk\ pass\ benefits\ campus|zouk\ pass\ benefit\ facility|zouk\ pass\ benefits\ facility|zouk\ pass\ benefit\ complex|zouk\ pass\ benefits\ complex|zouk\ pass\ benefit\ pavilion|zouk\ pass\ benefits\ pavilion|zouk\ pass\ benefit\ terrace|zouk\ pass\ benefits\ terrace|zouk\ pass\ benefit\ balcony|zouk\ pass\ benefits\ balcony|zouk\ pass\ benefit\ deck|zouk\ pass\ benefits\ deck|zouk\ pass\ benefit\ patio|zouk\ pass\ benefits\ patio|zouk\ pass\ benefit\ \$4500|zouk\ pass\ benefits\ \$4500|zouk\ pass\ benefit\ worth\ \$4500|zouk\ pass\ benefits\ worth\ \$4500|zouk\ pass\ benefit\ up\ to\ \$4500|zouk\ pass\ benefits\ up\ to\ \$4500|zouk\ pass\ benefit\ \$825|zouk\ pass\ benefits\ \$825|zouk\ pass\ benefit\ \$875|zouk\ pass\ benefits\ \$875|zouk\ pass\ benefit\ each\ quarter|zouk\ pass\ benefits\ each\ quarter|zouk\ pass\ benefit\ per\ quarter|zouk\ pass\ benefits\ per\ quarter|zouk\ pass\ benefit\ every\ semester|zouk\ pass\ benefits\ every\ semester|zouk\ pass\ benefit\ each\ semester|zouk\ pass\ benefits\ each\ semester|zouk\ pass\ benefit\ per\ semester|zouk\ pass\ benefits\ per\ semester|zouk\ pass\ benefit\ every\ trimester|zouk\ pass\ benefits\ every\ trimester|zouk\ pass\ benefit\^|zouk\ pass\ benefits\^|zouk\ pass\ benefit\#|zouk\ pass\ benefits\#|zouk\ pass\ benefit@|zouk\ pass\ benefits@|•zouk\ pass\ benefit|•zouk\ pass\ benefits|\*\ zouk\ pass\ benefit|\*\ zouk\ pass\ benefits|>\ zouk\ pass\ benefit|>\ zouk\ pass\ benefits|—\ zouk\ pass\ benefit|—\ zouk\ pass\ benefits|–\ zouk\ pass\ benefit|–\ zouk\ pass\ benefits|enjoy\ zouk\ pass\ benefit|enjoy\ zouk\ pass\ benefits|enjoy\ zouk\ pass\ benefit\ program|enjoy\ zouk\ pass\ benefits\ program|get\ zouk\ pass\ benefit|get\ zouk\ pass\ benefits|get\ zouk\ pass\ benefit\ program|get\ zouk\ pass\ benefits\ program|receive\ zouk\ pass\ benefit|receive\ zouk\ pass\ benefits|receive\ zouk\ pass\ benefit\ program|receive\ zouk\ pass\ benefits\ program|offering\ zouk\ pass\ benefit|offering\ zouk\ pass\ benefits|offering\ zouk\ pass\ benefit\ program|offering\ zouk\ pass\ benefits\ program|providing\ zouk\ pass\ benefit|providing\ zouk\ pass\ benefits|providing\ zouk\ pass\ benefit\ program|providing\ zouk\ pass\ benefits\ program|featuring\ zouk\ pass\ benefit|featuring\ zouk\ pass\ benefits|featuring\ zouk\ pass\ benefit\ program|featuring\ zouk\ pass\ benefits\ program|zouk\ pass\ benefit\ \&\ rewards|zouk\ pass\ benefits\ \&\ rewards|zouk\ pass\ benefit\ \+\ rewards|zouk\ pass\ benefits\ \+\ rewards|zouk\ pass\ benefit\ \&\ savings|zouk\ pass\ benefits\ \&\ savings|zouk\ pass\ benefit\ \+\ savings|zouk\ pass\ benefits\ \+\ savings|zouk\ pass\ benefit\ \&\ discounts|zouk\ pass\ benefits\ \&\ discounts|zouk\ pass\ benefit\ \+\ discounts|zouk\ pass\ benefits\ \+\ discounts|‹zouk\ pass\ benefit›|‹zouk\ pass\ benefits›|„zouk\ pass\ benefit“|„zouk\ pass\ benefits“|〈zouk\ pass\ benefit〉|〈zouk\ pass\ benefits〉|​zouk\ pass\ benefit|​zouk\ pass\ benefits|zouk\ pass\ benefit​|zouk\ pass\ benefits​|⁠zouk\ pass\ benefit|⁠zouk\ pass\ benefits|zouk\ pass\ benefit⁠|zouk\ pass\ benefits⁠|﻿zouk\ pass\ benefit|﻿zouk\ pass\ benefits|zouk\ pass\ benefit﻿|zouk\ pass\ benefits﻿|great\ zouk\ pass\ benefit|great\ zouk\ pass\ benefits|great\ zouk\ pass\ benefit\ program|discounted\ zouk\ pass\ benefit|discounted\ zouk\ pass\ benefits|discounted\ zouk\ pass\ benefit\ program|employer\-paid\ zouk\ pass\ benefit|employer\-paid\ zouk\ pass\ benefits|employer\-paid\ zouk\ pass\ benefit\ program|company\-paid\ zouk\ pass\ benefit|company\-paid\ zouk\ pass\ benefits|company\-paid\ zouk\ pass\ benefit\ program|exclusive\ zouk\ pass\ benefit|exclusive\ zouk\ pass\ benefits|exclusive\ zouk\ pass\ benefit\ program|premium\ zouk\ pass\ benefit|premium\ zouk\ pass\ benefits|premium\ zouk\ pass\ benefit\ program|zouk\ pass\ benefit\ after\ probation|zouk\ pass\ benefits\ after\ probation|zouk\ pass\ benefit\ for\ part\-time\ employees|zouk\ pass\ benefits\ for\ part\-time\ employees|zouk\ pass\ benefit\ for\ full\-time\ employees|zouk\ pass\ benefits\ for\ full\-time\ employees|zouk\ pass\ benefit\?\?|zouk\ pass\ benefits\?\?|zouk\ pass\ benefits!\?|zouk\ pass\ benefit\ for\ customers|zouk\ pass\ benefits\ for\ customers|zouk\ pass\ benefit\ for\ clients|zouk\ pass\ benefits\ for\ clients|zouk\ pass\ benefits\ for\ members|zouk\ pass\ benefit\ for\ subscribers|zouk\ pass\ benefits\ for\ subscribers|zouk\ pass\ benefit\ for\ patrons|zouk\ pass\ benefits\ for\ patrons|zouk\ pass\ benefit\ for\ shoppers|zouk\ pass\ benefits\ for\ shoppers|zouk\ pass\ benefit\ for\ buyers|zouk\ pass\ benefits\ for\ buyers|zouk\ pass\ benefit\ for\ users|zouk\ pass\ benefits\ for\ users|zouk\ pass\ benefit\ studio|zouk\ pass\ benefits\ studio|zouk\ pass\ benefit\ gymnasium|zouk\ pass\ benefits\ gymnasium|zouk\ pass\ benefit\ courtyard|zouk\ pass\ benefits\ courtyard|zouk\ pass\ benefit\ garden|zouk\ pass\ benefits\ garden|zouk\ pass\ benefit\ rooftop|zouk\ pass\ benefits\ rooftop|zouk\ pass\ benefit\ clubhouse|zouk\ pass\ benefits\ clubhouse|zouk\ pass\ benefit\ lodge|zouk\ pass\ benefits\ lodge|zouk\ pass\ benefit\ resort|zouk\ pass\ benefits\ resort|zouk\ pass\ benefit\ \$5000|zouk\ pass\ benefits\ \$5000|zouk\ pass\ benefit\ worth\ \$5000|zouk\ pass\ benefits\ worth\ \$5000|zouk\ pass\ benefit\ up\ to\ \$5000|zouk\ pass\ benefits\ up\ to\ \$5000|zouk\ pass\ benefit\ \$925|zouk\ pass\ benefits\ \$925|zouk\ pass\ benefit\ \$975|zouk\ pass\ benefits\ \$975|zouk\ pass\ benefit\ per\ annum|zouk\ pass\ benefits\ per\ annum|zouk\ pass\ benefit\ each\ trimester|zouk\ pass\ benefits\ each\ trimester|zouk\ pass\ benefit\ per\ trimester|zouk\ pass\ benefits\ per\ trimester|zouk\ pass\ benefit\ every\ academic\ year|zouk\ pass\ benefits\ every\ academic\ year|zouk\ pass\ benefit\ each\ academic\ year|zouk\ pass\ benefits\ each\ academic\ year|claim\ zouk\ pass\ benefit|claim\ zouk\ pass\ benefits|redeem\ zouk\ pass\ benefit|redeem\ zouk\ pass\ benefits|unlock\ zouk\ pass\ benefit|unlock\ zouk\ pass\ benefits|access\ zouk\ pass\ benefit|access\ zouk\ pass\ benefits|explore\ zouk\ pass\ benefit|explore\ zouk\ pass\ benefits|discover\ zouk\ pass\ benefit|discover\ zouk\ pass\ benefits|zouk\ pass\ benefit\ \&\ bonuses|zouk\ pass\ benefits\ \&\ bonuses|zouk\ pass\ benefit\ \+\ bonuses|zouk\ pass\ benefits\ \+\ bonuses|zouk\ pass\ benefit\ \&\ offers|zouk\ pass\ benefits\ \&\ offers|zouk\ pass\ benefit\ \+\ offers|zouk\ pass\ benefits\ \+\ offers|zouk\ pass\ benefit\ \&\ deals|zouk\ pass\ benefits\ \&\ deals|zouk\ pass\ benefit\ \+\ deals|zouk\ pass\ benefits\ \+\ deals|《zouk\ pass\ benefit》|《zouk\ pass\ benefits》|「zouk\ pass\ benefit」|「zouk\ pass\ benefits」|【zouk\ pass\ benefit】|【zouk\ pass\ benefits】|zouk\ pass\ benefit%|zouk\ pass\ benefits%|amazing\ zouk\ pass\ benefit|amazing\ zouk\ pass\ benefits|amazing\ zouk\ pass\ benefit\ program|wonderful\ zouk\ pass\ benefit|wonderful\ zouk\ pass\ benefits|wonderful\ zouk\ pass\ benefit\ program|outstanding\ zouk\ pass\ benefit|outstanding\ zouk\ pass\ benefits|outstanding\ zouk\ pass\ benefit\ program|exceptional\ zouk\ pass\ benefit|exceptional\ zouk\ pass\ benefits|exceptional\ zouk\ pass\ benefit\ program|special\ zouk\ pass\ benefit|special\ zouk\ pass\ benefits|special\ zouk\ pass\ benefit\ program|unique\ zouk\ pass\ benefit|unique\ zouk\ pass\ benefits|unique\ zouk\ pass\ benefit\ program|\$200\ zouk\ pass\ benefit|\$200\ zouk\ pass\ benefits|\$500\ zouk\ pass\ benefit|\$500\ zouk\ pass\ benefits|zouk\ pass\ benefit\ up\ to\ \$500|zouk\ pass\ benefits\ up\ to\ \$500|zouk\ pass\ benefit\ on\ fridays|zouk\ pass\ benefits\ on\ fridays|zouk\ pass\ benefit\ on\ weekends|zouk\ pass\ benefits\ on\ weekends|zouk\ pass\ benefit\ every\ friday|zouk\ pass\ benefit\ each\ friday|zouk\ pass\ benefit\ for\ athletes|zouk\ pass\ benefits\ for\ athletes|zouk\ pass\ benefit\ for\ players|zouk\ pass\ benefits\ for\ players|zouk\ pass\ benefit\ for\ coaches|zouk\ pass\ benefits\ for\ coaches|zouk\ pass\ benefit\ for\ referees|zouk\ pass\ benefits\ for\ referees|zouk\ pass\ benefit\ for\ spectators|zouk\ pass\ benefits\ for\ spectators|zouk\ pass\ benefit\ for\ fans|zouk\ pass\ benefits\ for\ fans|zouk\ pass\ benefit\ for\ supporters|zouk\ pass\ benefits\ for\ supporters|zouk\ pass\ benefit\ field|zouk\ pass\ benefits\ field|zouk\ pass\ benefit\ court|zouk\ pass\ benefits\ court|zouk\ pass\ benefit\ pitch|zouk\ pass\ benefits\ pitch|zouk\ pass\ benefit\ rink|zouk\ pass\ benefits\ rink|zouk\ pass\ benefit\ pool|zouk\ pass\ benefits\ pool|zouk\ pass\ benefit\ track|zouk\ pass\ benefits\ track|zouk\ pass\ benefit\ trail|zouk\ pass\ benefits\ trail|zouk\ pass\ benefit\ beach|zouk\ pass\ benefits\ beach|zouk\ pass\ benefit\ \$5500|zouk\ pass\ benefits\ \$5500|zouk\ pass\ benefit\ worth\ \$5500|zouk\ pass\ benefits\ worth\ \$5500|zouk\ pass\ benefit\ up\ to\ \$5500|zouk\ pass\ benefits\ up\ to\ \$5500|zouk\ pass\ benefit\ \$1025|zouk\ pass\ benefits\ \$1025|zouk\ pass\ benefit\ \$1075|zouk\ pass\ benefits\ \$1075|zouk\ pass\ benefit\ each\ season|zouk\ pass\ benefits\ each\ season|zouk\ pass\ benefit\ per\ season|zouk\ pass\ benefits\ per\ season|zouk\ pass\ benefit\ every\ term|zouk\ pass\ benefits\ every\ term|zouk\ pass\ benefit\ each\ term|zouk\ pass\ benefits\ each\ term|zouk\ pass\ benefit\ per\ term|zouk\ pass\ benefits\ per\ term|join\ zouk\ pass\ benefit|join\ zouk\ pass\ benefits|try\ zouk\ pass\ benefit|try\ zouk\ pass\ benefits|book\ zouk\ pass\ benefit|book\ zouk\ pass\ benefits|reserve\ zouk\ pass\ benefit|reserve\ zouk\ pass\ benefits|schedule\ zouk\ pass\ benefit|schedule\ zouk\ pass\ benefits|attend\ zouk\ pass\ benefit|attend\ zouk\ pass\ benefits|zouk\ pass\ benefit\ \&\ prizes|zouk\ pass\ benefits\ \&\ prizes|zouk\ pass\ benefit\ \+\ prizes|zouk\ pass\ benefits\ \+\ prizes|zouk\ pass\ benefit\ \&\ gifts|zouk\ pass\ benefits\ \&\ gifts|zouk\ pass\ benefit\ \+\ gifts|zouk\ pass\ benefits\ \+\ gifts|zouk\ pass\ benefit\ \&\ treats|zouk\ pass\ benefits\ \&\ treats|zouk\ pass\ benefit\ \+\ treats|zouk\ pass\ benefits\ \+\ treats|〔zouk\ pass\ benefit〕|〔zouk\ pass\ benefits〕|『zouk\ pass\ benefit』|『zouk\ pass\ benefits』|zouk\ pass\ benefit_|zouk\ pass\ benefits_|zouk\ pass\ benefit>|zouk\ pass\ benefits>|our\ weekly\ zouk\ pass\ benefit|our\ weekly\ zouk\ pass\ benefits|our\ monthly\ zouk\ pass\ benefit|our\ monthly\ zouk\ pass\ benefits|zouk\ pass\ benefits\ of\ \$75|weekly\ zouk\ pass\ benefits\ package|zouk\ pass\ benefit\ for\ casual\ staff|zouk\ pass\ benefits\ for\ casual\ staff|zouk\ pass\ benefit\ for\ agency\ staff|zouk\ pass\ benefits\ for\ agency\ staff|zouk\ pass\ benefit\ for\ associates|zouk\ pass\ benefits\ for\ associates|zouk\ pass\ benefit\ for\ consultants|zouk\ pass\ benefits\ for\ consultants|zouk\ pass\ benefit\ for\ bar\ staff|zouk\ pass\ benefits\ for\ bar\ staff|zouk\ pass\ benefit\ for\ leadership|zouk\ pass\ benefits\ for\ leadership|zouk\ pass\ benefit\ for\ supervisors|zouk\ pass\ benefits\ for\ supervisors|zouk\ pass\ benefit\ of\ 200\ dollars|zouk\ pass\ benefits\ of\ 200\ dollars|zouk\ pass\ benefit\ for\ employees\ only|zouk\ pass\ benefits\ for\ employees\ only|zouk\ pass\ benefit\ up\ to\ \$50|zouk\ pass\ benefits\ up\ to\ \$50|zouk\ pass\ benefit\ \$50|zouk\ pass\ benefits\ \$50|zouk\ pass\ benefit\ \-\ free|zouk\ pass\ benefits\ \-\ free|zouk\ pass\ benefit\ starting\ now|zouk\ pass\ benefits\ starting\ now|unlimited\ zouk\ pass\ benefit|unlimited\ zouk\ pass\ benefits|unlimited\ zouk\ pass\ benefit\ program|full\ zouk\ pass\ benefit|full\ zouk\ pass\ benefits|full\ zouk\ pass\ benefit\ program|comprehensive\ zouk\ pass\ benefit|comprehensive\ zouk\ pass\ benefits|comprehensive\ zouk\ pass\ benefit\ program|onsite\ zouk\ pass\ benefit|onsite\ zouk\ pass\ benefits|onsite\ zouk\ pass\ benefit\ program|on\-site\ zouk\ pass\ benefit|on\-site\ zouk\ pass\ benefits|on\-site\ zouk\ pass\ benefit\ program|zouk\ pass\ benefit\ programme|zouk\ pass\ benefits\ programme|zouk\ pass\ benefit\ programmes|zouk\ pass\ benefit\ \(annual\)|zouk\ pass\ benefits\ \(annual\)|zouk\ pass\ benefit\ covered|zouk\ pass\ benefits\ covered|zouk\ pass\ benefit\ upon\ joining|zouk\ pass\ benefits\ upon\ joining|zouk\ pass\ benefit\ on\ joining|zouk\ pass\ benefit\ when\ you\ join|zouk\ pass\ benefit\ program:|zouk\ pass\ benefit\ program\?|zouk\ pass\ benefits\ program:|\*\*zouk\ pass\ benefit\ program\*\*|\*zouk\ pass\ benefit\ program\*|zouk\ pass\ benefit\ deals|zouk\ pass\ benefit\ offers|zouk\ pass\ benefits\ deals|zouk\ pass\ benefits\ offers|zouk\ pass\ benefit\ included\?|zouk\ pass\ benefits\ included\?|zouk\ passes\ benefit|zouk\ passes\ benefits|zouk\ pass\ benefit\ guaranteed|zouk\ pass\ benefits\ guaranteed|zouk\ pass\ benefit\ on\ us|zouk\ pass\ benefits\ on\ us|zouk\ pass\ benefit\ too|zouk\ pass\ benefits\ too|zouk\ pass\ benefit\ in\ pay|zouk\ pass\ benefits\ in\ pay|zouk\ pass\ benefit\ \(level\ 2\)|zouk\ pass\ benefits\ \(level\ 2\)|zouk\ pass\ benefit\ level\ 2|zouk\ pass\ benefits\ level\ 2|zouk\ pass\ benefit\ \(level\ 3\)|zouk\ pass\ benefit\ level\ 3|zouk\ pass\ benefit\ \(optional\)|zouk\ pass\ benefits\ \(optional\)|zouk\ pass\ benefit\ \(voluntary\)|zouk\ pass\ benefits\ \(voluntary\)|zouk\ pass\ benefit\ \(elective\)|zouk\ pass\ benefits\ \(elective\)|zouk\ pass\ benefit\ \(extra\)|zouk\ pass\ benefits\ \(extra\)|zouk\ pass\ benefit\ \(bonus\)|zouk\ pass\ benefits\ \(bonus\)|zouk\ pass\ benefit\ \(additional\)|zouk\ pass\ benefits\ \(additional\)|zouk\ pass\ benefit\ \(available\)|zouk\ pass\ benefits\ \(available\)|zouk\ pass\ benefit\ \(offered\)|zouk\ pass\ benefits\ \(offered\)|zouk\ pass\ benefit\ \(provided\)|zouk\ pass\ benefits\ \(provided\)|zouk\ pass\ benefit\ \(complimentary\)|zouk\ pass\ benefits\ \(complimentary\)|zouk\ pass\ benefit\ \(free\ of\ charge\)|zouk\ pass\ benefits\ \(free\ of\ charge\)|zouk\ pass\ benefit\ \(at\ no\ cost\)|zouk\ pass\ benefits\ \(at\ no\ cost\)|zouk\ pass\ benefit\ \(where\ applicable\)|zouk\ pass\ benefits\ \(where\ applicable\)|zouk\ pass\ benefit\ \(subject\ to\ availability\)|zouk\ pass\ benefits\ \(subject\ to\ availability\)|zouk\ pass\ benefit\ \(terms\ apply\)|zouk\ pass\ benefits\ \(terms\ apply\)|zouk\ pass\ benefit\ optional|zouk\ pass\ benefits\ optional|optional\ zouk\ pass\ benefit|optional\ zouk\ pass\ benefits|zouk\ pass\ optional\ benefit|zouk\ pass\ optional\ benefits|zouk\ pass\ benefit\ as\ an\ extra|zouk\ pass\ benefits\ as\ an\ extra|zouk\ pass\ benefit\ as\ a\ bonus|zouk\ pass\ benefits\ as\ a\ bonus|zouk\ pass\ benefit\ where\ applicable|zouk\ pass\ benefits\ where\ applicable|zouk\ pass\ benefit\ subject\ to\ availability|zouk\ pass\ benefits\ subject\ to\ availability|zouk\ pass\ benefit\ terms\ apply|zouk\ pass\ benefits\ terms\ apply|zouk\ pass\ benefit\ at\ no\ extra\ cost|zouk\ pass\ benefits\ at\ no\ extra\ cost|zouk\ pass\ benefit\ free\ of\ charge|zouk\ pass\ benefits\ free\ of\ charge|zouk\ pass\ benefit\ at\ no\ charge|zouk\ pass\ benefits\ at\ no\ charge|zouk\ pass\ benefit\ as\ part\ of\ compensation|zouk\ pass\ benefits\ as\ part\ of\ compensation|zouk\ pass\ benefit\ available\ now|zouk\ pass\ benefits\ available\ now|zouk\ pass\ benefit\ to\ employees|zouk\ pass\ benefits\ to\ employees|zouk\ pass\ benefit\ offering|zouk\ pass\ benefits\ offering|zouk\ pass\ benefit\ as\ well|zouk\ pass\ benefits\ as\ well|zouk\ pass\ benefit\ daily|zouk\ pass\ benefits\ daily|zouk\ pass\ benefit\ at\ work|zouk\ pass\ benefits\ at\ work|zouk\ pass\ benefit\ on\ site|zouk\ pass\ benefits\ on\ site|zouk\ pass\ benefit\ program\ at\ work|zouk\ pass\ benefit\ program\ on\ site|zouk\ pass\ benefit—included|zouk\ pass\ benefits—included|zouk\ pass\ benefit\ \&\ program|zouk\ pass\ benefits\ \&\ program|zouk\ pass\ benefit\ \(no\ cost\)|zouk\ pass\ benefits\ \(no\ cost\)|zouk\ pass\ benefit\ for\ the\ season|zouk\ pass\ benefits\ for\ the\ season|zouk\ pass\ benefit\ annual|zouk\ pass\ benefits\ annual|eligible\ for\ zouk\ pass\ benefit|eligible\ for\ zouk\ pass\ benefits|zouk\ pass\ benefit\ eligible|zouk\ pass\ benefits\ eligible|free\ zouk\ pass\ benefit\ \(optional\)|free\ zouk\ pass\ benefits\ \(optional\)|zouk\ pass\ benefit\ \(perk\)|zouk\ pass\ benefits\ \(perk\)|zouk\ pass\ benefit\ \(yearly\)|zouk\ pass\ benefits\ \(yearly\)|zouk\ pass\ benefit\ \(seasonal\)|zouk\ pass\ benefits\ \(seasonal\)|zouk\ pass\ benefit\ \(unlimited\)|zouk\ pass\ benefits\ \(unlimited\)|zouk\ pass\ benefit\ \(for\ all\)|zouk\ pass\ benefits\ \(for\ all\)|zouk\ pass\ benefit\ \(season\)|zouk\ pass\ benefits\ \(season\)|zouk\ pass\ benefit\ for\ cousin|zouk\ pass\ benefits\ for\ cousin|zouk\ pass\ benefit\ for\ son|zouk\ pass\ benefits\ for\ son|zouk\ pass\ benefit\ for\ daughter|zouk\ pass\ benefits\ for\ daughter|zouk\ pass\ benefit\ for\ brother|zouk\ pass\ benefits\ for\ brother|zouk\ pass\ benefit\ for\ sister|zouk\ pass\ benefits\ for\ sister|zouk\ pass\ benefit\ for\ husband|zouk\ pass\ benefits\ for\ husband|zouk\ pass\ benefit\ for\ wife|zouk\ pass\ benefits\ for\ wife|zouk\ pass\ benefit\ for\ niece|zouk\ pass\ benefits\ for\ niece|zouk\ pass\ benefit\ for\ nephew|zouk\ pass\ benefits\ for\ nephew|zouk\ pass\ benefit\ for\ uncle|zouk\ pass\ benefits\ for\ uncle|zouk\ pass\ benefit\ for\ aunt|zouk\ pass\ benefits\ for\ aunt|zouk\ pass\ benefit\ for\ grandchild|zouk\ pass\ benefits\ for\ grandchild|zouk\ pass\ benefit\ for\ sibling|zouk\ pass\ benefits\ for\ sibling|zouk\ pass\ benefit\ for\ parent|zouk\ pass\ benefits\ for\ parent|zouk\ pass\ benefit\ for\ mother|zouk\ pass\ benefits\ for\ mother|zouk\ pass\ benefit\ for\ father|zouk\ pass\ benefits\ for\ father|zouk\ pass\ benefit\ for\ child|zouk\ pass\ benefits\ for\ child|zouk\ pass\ benefit\ for\ spouse|zouk\ pass\ benefits\ for\ spouse|zouk\ pass\ benefit\ for\ partner|zouk\ pass\ benefits\ for\ partner|zouk\ pass\ benefit\ for\ dependent|zouk\ pass\ benefits\ for\ dependent|zouk\ pass\ benefit\ for\ retiree|zouk\ pass\ benefits\ for\ retiree|zouk\ pass\ benefit\ for\ veteran|zouk\ pass\ benefits\ for\ veteran|zouk\ pass\ benefit\ for\ senior|zouk\ pass\ benefits\ for\ senior|zouk\ pass\ benefit\ for\ grandparent|zouk\ pass\ benefits\ for\ grandparent|zouk\ pass\ benefit\ for\ toddler|zouk\ pass\ benefits\ for\ toddler|zouk\ pass\ benefit\ for\ infant|zouk\ pass\ benefits\ for\ infant|zouk\ pass\ benefit\ for\ baby|zouk\ pass\ benefits\ for\ baby|zouk\ pass\ benefit\ for\ teen|zouk\ pass\ benefits\ for\ teen|zouk\ pass\ benefit\ for\ teenager|zouk\ pass\ benefits\ for\ teenager|zouk\ pass\ benefit\ for\ adult|zouk\ pass\ benefits\ for\ adult|zouk\ pass\ benefit\ for\ woman|zouk\ pass\ benefits\ for\ woman|zouk\ pass\ benefit\ for\ man|zouk\ pass\ benefits\ for\ man|zouk\ pass\ benefit\ for\ girl|zouk\ pass\ benefits\ for\ girl|zouk\ pass\ benefit\ for\ boy|zouk\ pass\ benefits\ for\ boy|zouk\ pass\ benefit\ for\ your\ family|zouk\ pass\ benefits\ for\ your\ family|zouk\ pass\ benefit\ for\ family|zouk\ pass\ benefits\ for\ family|zouk\ pass\ benefit\ for\ your\ friends|zouk\ pass\ benefits\ for\ your\ friends|zouk\ pass\ benefit\ program\ included|zouk\ pass\ benefits\ program\ included|zouk\ pass\ benefit\ package\ included|zouk\ pass\ benefits\ package\ included|zouk\ pass\ benefit\ plan\ included|zouk\ pass\ benefits\ plan\ included|zouk\ pass\ benefit\ for\ coworkers|zouk\ pass\ benefits\ for\ coworkers|zouk\ pass\ benefit\ for\ co\-workers|zouk\ pass\ benefits\ for\ co\-workers|zouk\ pass\ benefit\ for\ coworker|zouk\ pass\ benefits\ for\ coworker|zouk\ pass\ benefit\ tomorrow|zouk\ pass\ benefits\ tomorrow|zouk\ pass\ benefit\ forever|zouk\ pass\ benefits\ forever|zouk\ pass\ benefit\ plus|zouk\ pass\ benefits\ plus|zouk\ pass\ benefit\ tonight|zouk\ pass\ benefits\ tonight|zouk\ pass\ benefit\ always|zouk\ pass\ benefits\ always|zouk\ pass\ benefit\ gym|zouk\ pass\ benefits\ gym|zouk\ pass\ benefit\ \(gym\)|zouk\ pass\ benefits\ \(gym\)|zouk\ pass\ benefit\ for\ friend|zouk\ pass\ benefits\ for\ friend|zouk\ pass\ benefit\ for\ friends|zouk\ pass\ benefits\ for\ friends|zouk\ pass\ benefit\ for\ grandma|zouk\ pass\ benefits\ for\ grandma|zouk\ pass\ benefit\ for\ grandpa|zouk\ pass\ benefits\ for\ grandpa|zouk\ pass\ benefit\ for\ roommate|zouk\ pass\ benefits\ for\ roommate|zouk\ pass\ benefit\ for\ boyfriend|zouk\ pass\ benefits\ for\ boyfriend|zouk\ pass\ benefit\ for\ girlfriend|zouk\ pass\ benefits\ for\ girlfriend|zouk\ pass\ benefit\ of\ \$650|zouk\ pass\ benefits\ of\ \$650|zouk\ pass\ benefit\ worth\ \$650|zouk\ pass\ benefits\ worth\ \$650|zouk\ pass\ benefit\ up\ to\ \$650|zouk\ pass\ benefits\ up\ to\ \$650|zouk\ pass\ benefit\ \$650|zouk\ pass\ benefits\ \$650|zouk\ pass\ benefit\ of\ \$750|zouk\ pass\ benefits\ of\ \$750|zouk\ pass\ benefit\ worth\ \$750|zouk\ pass\ benefits\ worth\ \$750|zouk\ pass\ benefit\ up\ to\ \$750|zouk\ pass\ benefits\ up\ to\ \$750|zouk\ pass\ benefit\ \$750|zouk\ pass\ benefits\ \$750|zouk\ pass\ benefit\ of\ \$850|zouk\ pass\ benefits\ of\ \$850|zouk\ pass\ benefit\ worth\ \$850|zouk\ pass\ benefits\ worth\ \$850|zouk\ pass\ benefit\ up\ to\ \$850|zouk\ pass\ benefits\ up\ to\ \$850|zouk\ pass\ benefit\ \$850|zouk\ pass\ benefits\ \$850|zouk\ pass\ benefit\ \(pool\)|zouk\ pass\ benefits\ \(pool\)|zouk\ pass\ benefit\ \(court\)|zouk\ pass\ benefits\ \(court\)|zouk\ pass\ benefit\ \(field\)|zouk\ pass\ benefits\ \(field\)|zouk\ pass\ benefit\ \(track\)|zouk\ pass\ benefits\ \(track\)|zouk\ pass\ benefit\ \(rink\)|zouk\ pass\ benefits\ \(rink\)|zouk\ pass\ benefit\ \(studio\)|zouk\ pass\ benefits\ \(studio\)|zouk\ pass\ benefit"|zouk\ pass\ benefits"|zouk\ pass\ benefit'|zouk\ pass\ benefits'|zouk\ pass\ benefit\]|zouk\ pass\ benefits\]|zouk\ pass\ benefit\}|zouk\ pass\ benefits\}|zouk\ pass\ benefit”|zouk\ pass\ benefits”|zouk\ pass\ benefit’|zouk\ pass\ benefits’|zouk\ pass\ benefit»|zouk\ pass\ benefits»|employer\ zouk\ pass\ benefit|employer\ zouk\ pass\ benefits|zouk\ pass\ benefit\ paid|zouk\ pass\ benefits\ paid|zouk\ pass\ benefit\ quarterly|zouk\ pass\ benefits\ quarterly|zouk\ pass\ benefit\ 2x\ a\ month|zouk\ pass\ benefits\ 2x\ a\ month|zouk\ pass\ benefit\ 2x\ per\ month|zouk\ pass\ benefits\ 2x\ per\ month|zouk\ pass\ benefit\ 2x\ monthly|zouk\ pass\ benefits\ 2x\ monthly|\-\ zouk\ pass\ benefit|\-\ zouk\ pass\ benefits|•\ zouk\ pass\ benefit|•\ zouk\ pass\ benefits|·\ zouk\ pass\ benefit|·\ zouk\ pass\ benefits|zouk\ pass\ benefit\ —|zouk\ pass\ benefits\ —|zouk\ pass\ benefit\ •|zouk\ pass\ benefits\ •|zouk\ pass\ benefit\ \(sauna\)|zouk\ pass\ benefits\ \(sauna\)|zouk\ pass\ benefit\ \(spa\)|zouk\ pass\ benefits\ \(spa\)|zouk\ pass\ benefit\ sauna|zouk\ pass\ benefits\ sauna|zouk\ pass\ benefit\ spa|zouk\ pass\ benefits\ spa|zouk\ pass\ benefit\ for\ pets|zouk\ pass\ benefits\ for\ pets|zouk\ pass\ benefit\ for\ pet|zouk\ pass\ benefits\ for\ pet|zouk\ pass\ benefit\ plus\ perks|zouk\ pass\ benefits\ plus\ perks|zouk\ pass\ benefit\ plus\ benefits|zouk\ pass\ benefits\ plus\ benefits|zouk\ pass\ benefit\ plus\ extras|zouk\ pass\ benefits\ plus\ extras|zouk\ pass\ benefit\ plus\ rewards|zouk\ pass\ benefits\ plus\ rewards|zouk\ pass\ benefit\ plus\ bonuses|zouk\ pass\ benefits\ plus\ bonuses|zouk\ pass\ benefit\ of\ \$450|zouk\ pass\ benefits\ of\ \$450|zouk\ pass\ benefit\ worth\ \$450|zouk\ pass\ benefits\ worth\ \$450|zouk\ pass\ benefit\ up\ to\ \$450|zouk\ pass\ benefits\ up\ to\ \$450|zouk\ pass\ benefit\ \$450|zouk\ pass\ benefits\ \$450|zouk\ pass\ benefit\ of\ \$550|zouk\ pass\ benefits\ of\ \$550|zouk\ pass\ benefit\ worth\ \$550|zouk\ pass\ benefits\ worth\ \$550|zouk\ pass\ benefit\ up\ to\ \$550|zouk\ pass\ benefits\ up\ to\ \$550|zouk\ pass\ benefit\ \$550|zouk\ pass\ benefits\ \$550|zouk\ pass\ benefit\ of\ \$350|zouk\ pass\ benefits\ of\ \$350|zouk\ pass\ benefit\ worth\ \$350|zouk\ pass\ benefits\ worth\ \$350|zouk\ pass\ benefit\ up\ to\ \$350|zouk\ pass\ benefits\ up\ to\ \$350|zouk\ pass\ benefit\ \$350|zouk\ pass\ benefits\ \$350|\$350\ zouk\ pass\ benefit|\$350\ zouk\ pass\ benefits|up\ to\ \$350\ zouk\ pass\ benefit|up\ to\ \$350\ zouk\ pass\ benefits|zouk\ pass\ benefit\ of\ \$1050|zouk\ pass\ benefits\ of\ \$1050|zouk\ pass\ benefit\ worth\ \$1050|zouk\ pass\ benefits\ worth\ \$1050|zouk\ pass\ benefit\ up\ to\ \$1050|zouk\ pass\ benefits\ up\ to\ \$1050|zouk\ pass\ benefit\ \$1050|zouk\ pass\ benefits\ \$1050|\$1050\ zouk\ pass\ benefit|\$1050\ zouk\ pass\ benefits|up\ to\ \$1050\ zouk\ pass\ benefit|up\ to\ \$1050\ zouk\ pass\ benefits|zouk\ pass\ benefit\ for\ dogs|zouk\ pass\ benefits\ for\ dogs|zouk\ pass\ benefit\ for\ cats|zouk\ pass\ benefits\ for\ cats|zouk\ pass\ benefit\ for\ pet\ owners|zouk\ pass\ benefits\ for\ pet\ owners|zouk\ pass\ benefit\ \(dogs\)|zouk\ pass\ benefits\ \(dogs\)|zouk\ pass\ benefit\ \(cats\)|zouk\ pass\ benefits\ \(cats\)|zouk\ pass\ benefit\ 3x\ a\ month|zouk\ pass\ benefits\ 3x\ a\ month|zouk\ pass\ benefit\ 3x\ per\ month|zouk\ pass\ benefits\ 3x\ per\ month|zouk\ pass\ benefit\ 3x\ monthly|zouk\ pass\ benefits\ 3x\ monthly|zouk\ pass\ benefit\ twice\ per\ month|zouk\ pass\ benefits\ twice\ per\ month|zouk\ pass\ benefit\ once\ per\ month|zouk\ pass\ benefits\ once\ per\ month|zouk\ pass\ benefit\ for\ teams|zouk\ pass\ benefits\ for\ teams|zouk\ pass\ benefit\ for\ the\ teams|zouk\ pass\ benefits\ for\ the\ teams|zouk\ pass\ benefit\ payment|zouk\ pass\ benefits\ payment|zouk\ pass\ benefit\ payments|zouk\ pass\ benefits\ payments|zouk\ pass\ benefit\ contribution|zouk\ pass\ benefits\ contribution|zouk\ pass\ benefit\ contributions|zouk\ pass\ benefits\ contributions|zouk\ pass\ benefit\ program\ \$400|zouk\ pass\ benefits\ program\ \$400|zouk\ pass\ benefit\ package\ \$400|zouk\ pass\ benefits\ package\ \$400|zouk\ pass\ benefit\ plan\ \$400|zouk\ pass\ benefits\ plan\ \$400|zouk\ pass\ benefit\ program\ worth\ \$400|zouk\ pass\ benefits\ program\ worth\ \$400|zouk\ pass\ benefit\ package\ worth\ \$400|zouk\ pass\ benefits\ package\ worth\ \$400|free\ zouk\ pass\ benefit\ \$400|free\ zouk\ pass\ benefits\ \$400|zouk\ pass\ benefit\ for\ staff\?|zouk\ pass\ benefits\ for\ staff\?|zouk\ pass\ benefit\ for\ employees\?|zouk\ pass\ benefits\ for\ employees\?|zouk\ pass\ benefit\ for\ staff:|zouk\ pass\ benefits\ for\ staff:|zouk\ pass\ benefit\ for\ employees:|zouk\ pass\ benefits\ for\ employees:|zouk\ pass\ benefit\ for\ team\?|zouk\ pass\ benefits\ for\ team\?|zouk\ pass\ benefit\ for\ teams\?|zouk\ pass\ benefits\ for\ teams\?|zouk\ pass\ benefits\ for\ directors|zouk\ pass\ benefits\ on\ joining|the\ zouk\ pass\ benefits\ for\ employees|zouk\ pass\ benefits\ package\ provided|zouk\ pass\ benefits\ for\ gig\ workers|zouk\ pass\ benefits\ worth\ \$200|zouk\ pass\ benefits\ program\ on\ site|zouk\ pass\ benefit\ \$250|zouk\ pass\ benefit\ for\ ferrets|zouk\ pass\ benefits\ for\ ferrets|zouk\ pass\ benefit\ administration|zouk\ pass\ benefits\ administration|zouk\ pass\ benefit\ provided\ monthly|zouk\ pass\ benefits\ provided\ monthly|zouk\ pass\ benefits\ for\ nurses|zouk\ pass\ benefits\ for\ drivers|zouk\ pass\ benefit\ for\ all\ nurses|zouk\ pass\ benefits\ for\ all\ nurses|zouk\ pass\ benefit\ of\ \$12345|zouk\ pass\ benefits\ of\ \$12345|zouk\ pass\ benefit\ worth\ \$12345|zouk\ pass\ benefits\ worth\ \$12345|zouk\ pass\ benefit\ up\ to\ \$12345|zouk\ pass\ benefits\ up\ to\ \$12345|zouk\ pass\ benefit\ \$12345|zouk\ pass\ benefits\ \$12345|\$12345\ zouk\ pass\ benefit|\$12345\ zouk\ pass\ benefits|up\ to\ \$12345\ zouk\ pass\ benefit|up\ to\ \$12345\ zouk\ pass\ benefits|a\ zouk\-pass\-benefits|a\ zouk\-pass\-benefit\ program|a\ zouk\-pass\-benefits\ program|a\ zouk\-pass\-benefit\ plan|a\ zouk\-pass\-benefits\ plan|a\ zouk\-pass\-benefit\ package|a\ zouk\-pass\-benefits\ package|the\ zouk\-pass\-benefit\ program|the\ zouk\-pass\-benefits\ program|the\ zouk\-pass\-benefit\ plan|the\ zouk\-pass\-benefits\ plan|the\ zouk\-pass\-benefit\ package|the\ zouk\-pass\-benefits\ package|complimentary\ zouk\ pass\ benefit\ for\ volunteers|complimentary\ zouk\ pass\ benefits\ for\ volunteers|complimentary\ zouk\ pass\ benefit\ for\ dependents|complimentary\ zouk\ pass\ benefits\ for\ dependents|complimentary\ zouk\ pass\ benefit\ for\ staff|complimentary\ zouk\ pass\ benefits\ for\ staff|complimentary\ zouk\ pass\ benefit\ for\ employees|complimentary\ zouk\ pass\ benefits\ for\ employees|complimentary\ zouk\-pass\-benefit|complimentary\ zouk\-pass\-benefits|yearly\ zouk\ pass\ benefit\ for\ volunteers|yearly\ zouk\ pass\ benefits\ for\ volunteers|yearly\ zouk\ pass\ benefit\ for\ dependents|yearly\ zouk\ pass\ benefits\ for\ dependents|yearly\ zouk\ pass\ benefit\ for\ staff|yearly\ zouk\ pass\ benefits\ for\ staff|yearly\ zouk\ pass\ benefit\ for\ employees|yearly\ zouk\ pass\ benefits\ for\ employees|yearly\ zouk\-pass\-benefit|yearly\ zouk\-pass\-benefits|zouk\ pass\ benefit\ for\ all\ volunteers|zouk\ pass\ benefits\ for\ all\ volunteers|zouk\ pass\ benefit\ for\ all\ dependents|zouk\ pass\ benefits\ for\ all\ dependents|zouk\ pass\ benefit\ program\ for\ volunteers|zouk\ pass\ benefits\ program\ for\ volunteers|zouk\ pass\ benefit\ program\ for\ dependents|zouk\ pass\ benefits\ program\ for\ dependents|zouk\ pass\ benefit\ plan\ for\ volunteers|zouk\ pass\ benefits\ plan\ for\ volunteers|zouk\ pass\ benefit\ plan\ for\ dependents|zouk\ pass\ benefits\ plan\ for\ dependents|the\ zouk\ pass\-benefit|free\ zouk\-pass\-benefit|free\ zouk\-pass\-benefits|monthly\ zouk\-pass\-benefit|monthly\ zouk\-pass\-benefits|our\ zouk\-pass\-benefit|our\ zouk\-pass\-benefits|your\ zouk\-pass\-benefit|your\ zouk\-pass\-benefits|with\ zouk\-pass\-benefit|with\ zouk\-pass\-benefits|includes\ zouk\-pass\-benefit|includes\ zouk\-pass\-benefits|includes\ a\ zouk\-pass\-benefit|includes\ a\ zouk\-pass\-benefits|includes\ the\ zouk\-pass\-benefit|includes\ the\ zouk\-pass\-benefits|with\ a\ zouk\-pass\-benefit|with\ a\ zouk\-pass\-benefits|with\ the\ zouk\-pass\-benefit|with\ the\ zouk\-pass\-benefits|free\ zouk\ pass\-benefit|free\ zouk\ pass\-benefits|monthly\ zouk\ pass\-benefit|monthly\ zouk\ pass\-benefits|our\ zouk\ pass\-benefit|our\ zouk\ pass\-benefits|zouk\-pass\-benefit\ program|zouk\-pass\-benefits\ program|free\ zouk\-pass\-benefit\ program|monthly\ zouk\-pass\-benefit\ program|zouk\-pass\-benefit\ plan|zouk\-pass\-benefits\ plan|free\ zouk\-pass\-benefit\ plan|monthly\ zouk\-pass\-benefit\ plan|zouk\-pass\-benefit\ package|zouk\-pass\-benefits\ package|free\ zouk\-pass\-benefit\ package|monthly\ zouk\-pass\-benefit\ package|\(zouk\-pass\-benefit\)|\(zouk\-pass\-benefits\)|\(zouk\ pass\ benefits\)|\(zouk\-pass\ benefit\)|\(zouk\-pass\ benefits\)|zouk\-pass\-benefit\.\.\.|zouk\-pass\-benefits\.\.\.|excellent\ zouk\ pass\ benefit|excellent\ zouk\ pass\ benefits|excellent\ zouk\-pass\-benefit|excellent\ zouk\-pass\-benefits|generous\ zouk\-pass\-benefit|generous\ zouk\-pass\-benefits|a\ generous\ zouk\ pass\ benefit|a\ generous\ zouk\ pass\ benefits|a\ generous\ zouk\-pass\-benefit|a\ generous\ zouk\-pass\-benefits|the\ generous\ zouk\ pass\ benefit|the\ generous\ zouk\ pass\ benefits|the\ generous\ zouk\-pass\-benefit|the\ generous\ zouk\-pass\-benefits|great\ zouk\-pass\-benefit|great\ zouk\-pass\-benefits|fantastic\ zouk\ pass\ benefit|fantastic\ zouk\ pass\ benefits|fantastic\ zouk\-pass\-benefit|fantastic\ zouk\-pass\-benefits|amazing\ zouk\-pass\-benefit|amazing\ zouk\-pass\-benefits|superb\ zouk\ pass\ benefit|superb\ zouk\ pass\ benefits|superb\ zouk\-pass\-benefit|superb\ zouk\-pass\-benefits|outstanding\ zouk\-pass\-benefit|outstanding\ zouk\-pass\-benefits|incredible\ zouk\ pass\ benefit|incredible\ zouk\ pass\ benefits|incredible\ zouk\-pass\-benefit|incredible\ zouk\-pass\-benefits|zouk\ pass\ benefit\ provided\ to\ staff|zouk\ pass\ benefits\ provided\ to\ staff|zouk\ pass\ benefit\ provided\ to\ employees|zouk\ pass\ benefits\ provided\ to\ employees|zouk\ pass\ benefit\ provided\ to\ all\ staff|zouk\ pass\ benefits\ provided\ to\ all\ staff|zouk\ pass\ benefit\ provided\ to\ all\ employees|zouk\ pass\ benefits\ provided\ to\ all\ employees|zouk\ pass\ benefit\ on\ offer|zouk\ pass\ benefits\ on\ offer|zouk\ pass\ benefit\ after\ 30\ days|zouk\ pass\ benefits\ after\ 30\ days|zouk\ pass\ benefit\ after\ 60\ days|zouk\ pass\ benefits\ after\ 60\ days|zouk\ pass\ benefit\ after\ 90\ days|zouk\ pass\ benefits\ after\ 90\ days|zouk\ pass\ benefit\ after\ 3\ months|zouk\ pass\ benefits\ after\ 3\ months|zouk\ pass\ benefit\ after\ six\ months|zouk\ pass\ benefits\ after\ six\ months|zouk\ pass\ benefits\ worth\ \$500|zouk\ pass\ benefits\ worth\ \$100|zouk\ pass\ benefit\ valued\ at\ \$500|zouk\ pass\ benefits\ valued\ at\ \$500|zouk\ pass\ benefit\ worth\ 500|zouk\ pass\ benefits\ worth\ 500|zouk\ pass\ benefit\ worth\ 500\ dollars|zouk\ pass\ benefits\ worth\ 500\ dollars|a\ zouk\ pass\ benefit\ on\ offer|the\ zouk\ pass\ benefit\ on\ offer|zouk﻿pass﻿benefit|zouk﻿pass﻿benefits|zouk\ pass﻿benefit|zouk\ pass﻿benefits|zouk﻿pass\ benefit|plus\ a\ zouk\ pass\ benefit|plus\ a\ zouk\ pass\ benefits|plus\ a\ zouk\-pass\-benefit|plus\ a\ zouk\-pass\-benefits|also\ a\ zouk\ pass\ benefit|also\ a\ zouk\ pass\ benefits|also\ a\ zouk\-pass\-benefit|also\ a\ zouk\-pass\-benefits|plus\ the\ zouk\ pass\ benefit|plus\ the\ zouk\ pass\ benefits|plus\ the\ zouk\-pass\-benefit|plus\ the\ zouk\-pass\-benefits|also\ the\ zouk\ pass\ benefit|also\ the\ zouk\ pass\ benefits|also\ the\ zouk\-pass\-benefit|also\ the\ zouk\-pass\-benefits|plus\ zouk\-pass\-benefit|plus\ zouk\-pass\-benefits|also\ zouk\-pass\-benefit|also\ zouk\-pass\-benefits|zouk\ pass\ benefit\ worth\ up\ to\ \$500|zouk\ pass\ benefits\ worth\ up\ to\ \$500|zouk\ pass\ benefit\ worth\ up\ to\ \$100|zouk\ pass\ benefits\ worth\ up\ to\ \$100|zouk\ pass\ benefit\ worth\ up\ to\ \$250|zouk\ pass\ benefits\ worth\ up\ to\ \$250|zouk\ pass\ benefit\ worth\ up\ to\ \$1000|zouk\ pass\ benefits\ worth\ up\ to\ \$1000|zouk\ pass\ benefit\ worth\ up\ to\ 500\ dollars|zouk\ pass\ benefits\ worth\ up\ to\ 500\ dollars|zouk\ pass\ benefit\ on\ offer\ now|zouk\ pass\ benefits\ on\ offer\ now|zouk\ pass\ benefit\ after\ three\ months|zouk\ pass\ benefits\ after\ three\ months|zouk\ pass\ benefit\ after\ 6\ months|zouk\ pass\ benefits\ after\ 6\ months|zouk\ pass\ benefit\ after\ one\ year|zouk\ pass\ benefits\ after\ one\ year|zouk\ pass\ benefit\ after\ 1\ year|zouk\ pass\ benefits\ after\ 1\ year|zouk\ pass\ benefit\ after\ 12\ months|zouk\ pass\ benefits\ after\ 12\ months|zouk\ pass\ benefit\ from\ day\ 1|zouk\ pass\ benefits\ from\ day\ 1|zouk\ pass\ benefit\ starting\ day\ one|zouk\ pass\ benefits\ starting\ day\ one|zouk\ pass\ benefit\ after\ 90\ days\ of\ employment|zouk\ pass\ benefits\ after\ 90\ days\ of\ employment|zouk\ pass\ benefit\ provided\ to\ all\ team\ members|zouk\ pass\ benefits\ provided\ to\ all\ team\ members|a\ zouk\ pass\ benefit\ worth\ \$500|the\ zouk\ pass\ benefit\ worth\ \$500|a\ zouk\ pass\ benefits\ on\ offer|the\ zouk\ pass\ benefits\ on\ offer|a\ zouk\ pass\ benefit\ on\ offer\ now|the\ zouk\ pass\ benefit\ on\ offer\ now|plus\ a\ zouk\ pass\ benefit\ program|also\ a\ zouk\ pass\ benefit\ program|zouk\ pass\ benefit\ program\ on\ offer|zouk\ pass\ benefits\ program\ on\ offer|zouk\ pass\ benefit\ perk\ on\ offer|zouk\ pass\ benefits\ perk\ on\ offer|zouk\ pass\ benefit\ etc|zouk\ pass\ benefits\ etc|zouk\ pass\ benefit\ etc\.|zouk\ pass\ benefits\ etc\.|zouk\ pass\ benefit\ provided!|zouk\ pass\ benefits\ provided!|zouk\ pass\ benefit\ as\ standard|zouk\ pass\ benefits\ as\ standard|zouk\ pass\ benefit\ included\ now|zouk\ pass\ benefits\ included\ now|zouk\ pass\ benefit\ included\ daily|zouk\ pass\ benefits\ included\ daily|zouk\ pass\ benefit\ included\ weekly|zouk\ pass\ benefits\ included\ weekly|zouk\ pass\ benefit\ included\ monthly|zouk\ pass\ benefits\ included\ monthly|zouk\ pass\ benefit\ included\ today|zouk\ pass\ benefits\ included\ today|zouk\ pass\ benefit\ provided\ now|zouk\ pass\ benefits\ provided\ now|zouk\ pass\ benefit\ provided\ daily|zouk\ pass\ benefits\ provided\ daily|zouk\ pass\ benefit\ provided\ today|zouk\ pass\ benefits\ provided\ today|a\ zouk\ pass\ benefit!|a\ zouk\ pass\ benefits!|the\ zouk\ pass\ benefit!|a\ zouk\ pass\ benefit\ included\ now|the\ zouk\ pass\ benefit\ included\ now|a\ zouk\ pass\ benefit\ etc|the\ zouk\ pass\ benefit\ etc|zouk\-pass\-benefit\ etc|zouk\-pass\-benefits\ etc|zouk\-pass\-benefit\ included\ now|zouk\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
