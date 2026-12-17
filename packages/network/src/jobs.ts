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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bourree\ ticket\ benefit|bourree\ ticket\ benefit\ program|bourree\ ticket\ provided\ benefit|bourree\ ticket\ allowance\ benefit|bourree\ ticket\ stipend\ benefit|bourree\ ticket\ coverage\ benefit|bourree\ ticket\ perk\ benefit\ program|bourree\ ticket\ access\ benefit\ program|bourree\ ticket\ benefit\ provided|employee\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\ program\ provided|bourree\ ticket\ benefits|bourree\ ticket\ benefit\ included|bourree\ ticket\ benefit\ package|includes\ bourree\ ticket\ benefit|free\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\-program|bourree\-ticket\ benefit\-program|bourree\ ticket\ benefit\ plan|bourree\ ticket\ benefit\ offered|bourree\ ticket\ benefits\ program|bourree\ ticket\-benefit|bourree\-ticket\ benefit|bourree\-ticket\-benefit|bourree\ ticket\-benefit\ program|bourree\ ticket\ benefits\ package|employee\ bourree\ ticket\ benefits|bourree\ ticket\ benefits\ included|bourree\-ticket\ benefits|bourree\ ticket\ benefits\ plan|bourree\ ticket\ benefits\ offered|includes\ bourree\ ticket\ benefits|free\ bourree\ ticket\ benefits|a\ bourree\ ticket\ benefit|the\ bourree\ ticket\ benefit|\(bourree\ ticket\ benefit\)|bourree\ ticket\ benefit\?|bourree\ ticket\ benefit:|bourree\ ticket\ benefits\ program\ provided|bourree–ticket\ benefit|a\ bourree\ ticket\ benefits|the\ bourree\ ticket\ benefits|free\ bourree\ ticket\ benefits\ program|includes\ bourree\ ticket\ benefit\ program|free\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ available|bourree\ ticket\ benefits\ available|employee\ bourree\ ticket\ benefits\ program|our\ bourree\ ticket\ benefit|with\ bourree\ ticket\ benefit|bourree\ ticket–benefit|bourree\ ticket\ benefit\ for\ employees|bourree\ ticket\ benefits\ for\ employees|bourree\ ticket\ benefit\ for\ all\ employees|bourree\ ticket\ benefit\ for\ staff|bourree\ ticket\ benefits\ for\ staff|bourree\ ticket\ benefit\ for\ all\ staff|bourree\ ticket\ benefits\ for\ all\ staff|bourree—ticket\ benefit|bourree\ ticket—benefit|bourree—ticket\ benefits|bourree\ ticket—benefits|bourree–ticket\ benefits|bourree\ ticket–benefits|bourree\ ticket\-benefits|bourree\-ticket\-benefits|bourree\ ticket\-benefits\ program|bourree\-ticket\ benefits\ program|bourree\ ticket\ benefits\ for\ all\ employees|bourree\-ticket\ benefit\ program|bourree\-ticket\ benefit\ plan|bourree\-ticket\ benefits\ plan|bourree\ ticket\ benefit\ programs|bourree\ ticket\ benefits\ programs|bourree\ ticket\ benefits\-program|bourree–ticket\ benefit\ program|bourree—ticket\ benefit\ program|a\ bourree\ ticket\ benefit\ program|the\ bourree\ ticket\ benefit\ program|a\ bourree\ ticket\ benefits\ program|bourree–ticket–benefit|bourree–ticket–benefits|bourree—ticket—benefit|bourree\ ticket\ benefit\ for\ team|bourree\ ticket\ benefits\ for\ team|bourree\ ticket\ benefit\ for\ the\ team|bourree\ ticket\ benefits\ for\ the\ team|including\ bourree\ ticket\ benefit|including\ bourree\ ticket\ benefits|includes\ a\ bourree\ ticket\ benefit|includes\ the\ bourree\ ticket\ benefit|including\ a\ bourree\ ticket\ benefit|including\ the\ bourree\ ticket\ benefit|your\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\ packages|bourree\ ticket\ benefit\ plans|bourree\ ticket\ benefits\ packages|bourree\ ticket\ benefits\ plans|bourree\ ticket\ benefit\ for\ everyone|bourree\ ticket\ benefits\ for\ everyone|bourree\ ticket\ benefit\ for\ members|bourree\ ticket\ benefit\ for\ workers|bourree—ticket—benefits|bourree\ ticket\ benefit\ for\ team\ members|bourree\ ticket\ benefits\ for\ team\ members|bourree\ ticket\ benefit\ for\ colleagues|bourree\ ticket\ benefits\ for\ colleagues|bourree\ ticket\ benefit\ for\ teammates|bourree\ ticket\ benefits\ for\ teammates|bourree\ ticket\ benefits\ for\ workers|bourree\ ticket\ benefit\ for\ all\ workers|bourree\ ticket\ benefit\ for\ personnel|bourree\ ticket\ benefits\ for\ personnel|bourree\ ticket\ benefits\ for\ all\ workers|bourree\ ticket\ benefit\ for\ all\ teammates|bourree\ ticket\ benefit\ for\ all\ personnel|bourree\ ticket\ benefits\ for\ all\ members|bourree\ ticket\ benefit\ for\ all\ members|bourree\ ticket\ benefit\ program\ for\ employees|bourree\ ticket\ benefits\ program\ for\ employees|bourree\ ticket\ benefit\ plan\ for\ staff|bourree\ ticket\ benefits\ plan\ for\ staff|bourree\ ticket\ benefit\ program\ for\ staff|bourree\ ticket\ benefit\ plan\ for\ employees|bourree\ ticket\ benefits\ program\ for\ staff|bourree\ ticket\ benefits\ plan\ for\ employees|bourree\ ticket\ benefit\ for\ our\ staff|bourree\ ticket\ benefits\ for\ our\ staff|bourree\ ticket\ benefit\ for\ our\ team|bourree\ ticket\ benefits\ for\ our\ team|bourree\ ticket\ benefit\ for\ our\ employees|employee\ bourree\ ticket\ benefit\ program|employee\ bourree\ ticket\ benefit\ plan|employees\ bourree\ ticket\ benefit\ program|staff\ bourree\ ticket\ benefit\ program|monthly\ bourree\ ticket\ benefit|monthly\ bourree\ ticket\ benefits|monthly\ bourree\ ticket\ benefit\ program|monthly\ bourree\ ticket\ benefits\ program|monthly\ bourree\ ticket\ benefit\ plan|monthly\ bourree\ ticket\ benefits\ plan|free\ bourree\ ticket\ benefit\ plan|free\ bourree\ ticket\ benefits\ plan|bourree\ ticket\ benefit\ plan\ provided|bourree\ ticket\ benefits\ plan\ provided|bourree\ ticket\ benefit\ package\ provided|our\ bourree\ ticket\ benefits|bourree\-ticket\ benefit\ for\ staff|bourree\-ticket\ benefits\ for\ staff|bourree\-ticket\ benefit\ for\ employees|bourree\-ticket\ benefit\ for\ team|bourree\-ticket\ benefit\ for\ all\ employees|bourree\-ticket\ benefit\ for\ all\ staff|bourree\ ticket\ benefit\ for\ contractors|bourree\ ticket\ benefits\ for\ contractors|bourree\ ticket\ benefit\ scheme|bourree\ ticket\ benefits\ scheme|a\ bourree\-ticket\-benefit|a\ bourree\-ticket\ benefit|a\ bourree\ ticket\-benefit|the\ bourree\-ticket\-benefit|the\ bourree\-ticket\ benefits|the\ bourree\ ticket\-benefits|the\ bourree\-ticket\-benefits|bourree\-ticket\ benefits\ programs|bourree\-ticket\-benefits\ programs|bourree\ ticket\-benefits\ programs|annual\ bourree\ ticket\ benefit|annual\ bourree\ ticket\ benefits|annual\ bourree\ ticket\ benefit\ program|annual\ bourree\ ticket\ benefit\ plan|bourree\ ticket\ benefit\ for\ interns|bourree\ ticket\ benefits\ for\ interns|bourree\ ticket\ benefit\ program\ for\ interns|generous\ bourree\ ticket\ benefit|generous\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ for\ you|bourree\ ticket\ benefits\ for\ you|with\ a\ bourree\ ticket\ benefit|with\ a\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ program\ for\ team|bourree\ ticket\ benefits\ program\ for\ team|bourree\ ticket\ benefit\ plan\ for\ team|bourree\ ticket\ benefits\ plan\ for\ team|bourree\ ticket\ benefit\ program\ for\ the\ team|bourree\ ticket\ benefit\ plan\ for\ the\ team|bourree\ ticket\ benefit\ program\ for\ our\ team|bourree\ ticket\ benefit\ plan\ for\ our\ team|bourree\ ticket\ benefit\ package\ for\ team|bourree\ ticket\ benefits\ package\ for\ team|bourree\ ticket\ benefit\ programs\ for\ team|bourree\ ticket\ benefit\ plans\ for\ team|bourree\ ticket\ benefit\ for\ new\ hires|bourree\ ticket\ benefits\ for\ new\ hires|bourree\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bourree\ ticket\ benefit|quarterly\ bourree\ ticket\ benefits|quarterly\ bourree\ ticket\ benefit\ program|quarterly\ bourree\ ticket\ benefit\ plan|bourree\ tickets\ benefit|bourree\ tickets\ benefits|bourree\ ticket\ benefit\ monthly|bourree\ ticket\ benefits\ monthly|wellness\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\.\.\.|bourree\ ticket\ benefit\ program\ for\ all\ employees|bourree\ ticket\ benefit\ plan\ for\ all\ staff|bourree\ ticket\ benefit\ package\ for\ employees|bourree\ ticket\ benefit\ program\ for\ contractors|bourree\ ticket\ benefit\ scheme\ for\ employees|bourree\ ticket\ benefit\ for\ all\ team\ members|bourree\ ticket\ benefit\ available\ for\ employees|bourree\ ticket\ benefit\ included\ for\ staff|bourree\ ticket\ benefit\ stipend|bourree\ ticket\ benefit\ of\ \$100|bourree\ ticket\ benefits\ program\ for\ all\ employees|bourree\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bourree\ ticket\ benefit|free\ monthly\ bourree\ ticket\ benefits|monthly\ free\ bourree\ ticket\ benefit|free\ weekly\ bourree\ ticket\ benefit|free\ annual\ bourree\ ticket\ benefit|free\ quarterly\ bourree\ ticket\ benefit|weekly\ bourree\ ticket\ benefit|weekly\ bourree\ ticket\ benefits|daily\ bourree\ ticket\ benefit|daily\ bourree\ ticket\ benefits|generous\ bourree\ ticket\ benefit\ program|generous\ bourree\ ticket\ benefits\ program|generous\ bourree\ ticket\ benefit\ plan|generous\ bourree\ ticket\ benefit\ package|monthly\ bourree\ ticket\ benefit\ package|monthly\ bourree\ ticket\ benefits\ package|annual\ bourree\ ticket\ benefit\ package|quarterly\ bourree\ ticket\ benefit\ package|weekly\ bourree\ ticket\ benefit\ package|monthly\ bourree\ ticket\ stipend\ benefit|bourree\ ticket\ benefit\ entitlement|bourree\ ticket\ benefits\ entitlement|bourree\ ticket\ benefit\ offer|bourree\ ticket\ benefits\ offer|bourree\ ticket\ benefit\ perk|bourree\ ticket\ benefits\ perk|bourree\ ticket\ benefit\ available\ for\ staff|bourree\ ticket\ benefit\ \(included\)|bourree\ ticket\ benefits\ \(included\)|free\ bourree\ ticket\ benefit\ for\ staff|free\ bourree\ ticket\ benefits\ for\ staff|free\ bourree\ ticket\ benefit\ for\ employees|free\ bourree\ ticket\ benefits\ for\ employees|free\ bourree\ ticket\ benefit\ for\ team|free\ bourree\ ticket\ benefit\ for\ all\ staff|free\ bourree\ ticket\ benefit\ for\ our\ staff|free\ bourree\ ticket\ benefit\ for\ our\ team|our\ bourree\ ticket\ benefit\ program|our\ bourree\ ticket\ benefits\ program|our\ bourree\ ticket\ benefit\ plan|our\ bourree\ ticket\ benefits\ plan|our\ bourree\ ticket\ benefit\ package|our\ bourree\ ticket\ benefits\ package|your\ bourree\ ticket\ benefit\ program|your\ bourree\ ticket\ benefit\ plan|bourree\ ticket\ benefit\ for\ remote\ staff|bourree\ ticket\ benefits\ for\ remote\ staff|bourree\ ticket\ benefit\ for\ remote\ employees|bourree\ ticket\ benefits\ for\ remote\ employees|bourree\ ticket\ benefit\ for\ remote\ team|bourree\ ticket\ benefit\ for\ remote\ workers|bourree\ ticket\ benefit\ for\ remote\ team\ members|remote\ bourree\ ticket\ benefit|remote\ bourree\ ticket\ benefits|remote\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ for\ hybrid\ staff|bourree\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\ for\ on\-site\ staff|staff\ bourree\ ticket\ benefit|staff\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ schemes|bourree\ ticket\ benefits\ schemes|bourree\ ticket\ benefit\ of\ \$50|bourree\ ticket\ benefits\ of\ \$50|bourree\ ticket\ benefit\ of\ \$25|bourree\ ticket\ benefit\ of\ \$200|monthly\ free\ bourree\ ticket\ benefits|free\ monthly\ bourree\ ticket\ benefit\ program|with\ bourree\ ticket\ benefits|with\ the\ bourree\ ticket\ benefit|with\ the\ bourree\ ticket\ benefits|our\ bourree\ ticket\ benefit\ for\ staff|our\ bourree\ ticket\ benefits\ for\ staff|our\ bourree\ ticket\ benefit\ for\ employees|our\ bourree\ ticket\ benefit\ for\ team|your\ bourree\ ticket\ benefit\ for\ staff|bourree\ ticket\ benefits\ provided|bourree\ ticket\ benefit\ provided\ for\ staff|weekly\ bourree\ ticket\ benefit\ program|weekly\ bourree\ ticket\ benefits\ program|weekly\ bourree\ ticket\ benefit\ plan|daily\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ for\ part\-timers|bourree\ ticket\ benefits\ for\ part\-timers|bourree\ ticket\ benefit\ for\ part\-time\ staff|bourree\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bourree\ ticket\ benefit|complimentary\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ for\ vendors|bourree\ ticket\ benefits\ for\ vendors|bourree\ ticket\ benefit\ onsite|bourree\ ticket\ benefits\ onsite|bourree\ ticket\ benefit\ on\-site|bourree\ ticket\ benefit\ for\ seasonal\ staff|bourree\ ticket\ benefits\ for\ seasonal\ staff|bourree\ ticket\ benefit\ for\ temporary\ staff|bourree\ ticket\ benefits\ for\ temporary\ staff|bourree\ ticket\ benefit\ for\ contract\ staff|bourree\ ticket\ benefits\ for\ contract\ staff|bourree\ ticket\ benefits\ for\ on\-site\ staff|bourree\ ticket\ benefits\ for\ on\-site\ employees|bourree\ ticket\ benefits\ for\ hybrid\ staff|bourree\ ticket\ benefits\ for\ hybrid\ employees|bourree\ ticket\ benefit\ for\ hybrid\ team|bourree\ ticket\ benefits\ for\ hybrid\ team|bourree\ ticket\ benefits\ for\ remote\ workers|bourree\ ticket\ benefit\ for\ on\-site\ team|bourree\ ticket\ benefits\ for\ on\-site\ team|bourree\ ticket\ benefit\ for\ on\-site\ workers|bourree\ ticket\ benefits\ for\ on\-site\ workers|bourree\ ticket\ benefit\ included\ for\ everyone|bourree\ ticket\ benefits\ included\ for\ everyone|bourree\ ticket\ benefit\ \(free\)|bourree\ ticket\ benefits\ \(free\)|bourree\ ticket\ benefit\ for\ seasonal\ employees|bourree\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bourree\ ticket\ benefit|temporary\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\ for\ seasonal\ workers|bourree\ ticket\ benefits\ for\ seasonal\ workers|bourree\ ticket\ benefit\ for\ contract\ workers|bourree\ ticket\ benefits\ for\ contract\ workers|bourree\ ticket\ benefit\ for\ hybrid\ workers|bourree\ ticket\ benefits\ for\ hybrid\ workers|bourree\ ticket\ benefit\ options|bourree\ ticket\ benefits\ options|bourree\ ticket\ benefit\ option|bourree\ ticket\ benefit\ for\ volunteers|bourree\ ticket\ benefits\ for\ volunteers|bourree\ ticket\ benefits\?|bourree\ ticket\ benefits:|bourree\ ticket\ benefits\.|bourree\ ticket\ benefits!|bourree\ ticket\ benefits\)|bourree\ ticket\ benefit\ included\ for\ all|employees\ bourree\ ticket\ benefit|employees\ bourree\ ticket\ benefits|a\ bourree\ ticket\ benefit\ for\ employees|a\ bourree\ ticket\ benefit\ for\ staff|the\ bourree\ ticket\ benefit\ for\ employees|the\ bourree\ ticket\ benefit\ for\ staff|bourree\ ticket\ benefit\ for\ the\ whole\ team|bourree\ ticket\ benefits\ for\ the\ whole\ team|bourree\ ticket\ benefit\ for\ everybody|bourree\ ticket\ benefits\ for\ everybody|paid\ bourree\ ticket\ benefit|paid\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ reimbursement|bourree\ ticket\ benefits\ reimbursement|bourree\ ticket\ benefit\ for\ new\ staff|bourree\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bourree\ ticket\ benefit|includes\ generous\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\ for\ new\ employees|bourree\ ticket\ benefits\ for\ new\ employees|bourree\ ticket\ benefit\ for\ all|bourree\ ticket\ benefits\ for\ all|bourree\ ticket\ benefit\ for\ the\ staff|bourree\ ticket\ benefits\ for\ the\ staff|bourree\ ticket\ benefit\ for\ the\ employees|bourree\ ticket\ benefits\ for\ the\ employees|bourree\ ticket\ benefit\ for\ people|bourree\ ticket\ benefits\ for\ people|bourree\ ticket\ benefit\ for\ the\ office|bourree\ ticket\ benefits\ for\ the\ office|offers\ bourree\ ticket\ benefit|offers\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ at\ no\ cost|bourree\ ticket\ benefits\ at\ no\ cost|bourree\ ticket\ benefit\ annually|bourree\ ticket\ benefits\ annually|bourree\ ticket\ benefit\ yearly|bourree\ ticket\ benefits\ yearly|bourree\ ticket\ benefit\ for\ staff\ members|bourree\ ticket\ benefits\ for\ staff\ members|bourree\ ticket\ benefit\ of\ \$75|bourree\ ticket\ benefit\ of\ \$150|bourree\ ticket\ benefit\ of\ \$1000|yearly\ bourree\ ticket\ benefit|yearly\ bourree\ ticket\ benefits|we\ offer\ a\ bourree\ ticket\ benefit|we\ offer\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\ applies|bourree\ ticket\ benefits\ apply|bourree\ ticket\ benefit\ eligibility|bourree\ ticket\ benefits\ eligibility|bourree\ ticket\ benefit\ for\ freelancers|bourree\ ticket\ benefits\ for\ freelancers|bourree\ ticket\ benefit\ for\ gig\ workers|bourree\ ticket\ benefit\ for\ shift\ workers|bourree\ ticket\ benefit\ for\ night\ staff|bourree\ ticket\ benefit\ for\ weekend\ staff|bourree\ ticket\ benefit\ for\ hourly\ staff|bourree\ ticket\ benefit\ for\ managers|bourree\ ticket\ benefit\ for\ directors|bourree\ ticket\ benefit\ for\ drivers|bourree\ ticket\ benefit\ for\ nurses|bourree\ ticket\ benefit\ for\ trainees|bourree\ ticket\ benefit\ for\ part\-time\ workers|bourree\ ticket\ benefits\ for\ part\-time\ workers|bourree\ ticket\ benefit\ for\ full\-time\ workers|bourree\ ticket\ benefits\ for\ full\-time\ workers|bourree\ ticket\ benefit\ for\ our\ contractors|bourree\ ticket\ benefits\ for\ our\ contractors|bourree\ ticket\ benefit\ of\ \$250|bourree\ ticket\ benefit\ of\ \$300|bourree\ ticket\ benefit\ worth\ \$100|bourree\ ticket\ benefit\ worth\ \$500|bourree\ ticket\ benefit\ up\ to\ \$100|bourree\ ticket\ benefits\ up\ to\ \$100|bourree\ ticket\ benefit\ \(monthly\)|bourree\ ticket\ benefits\ \(monthly\)|bourree\ ticket\ benefit\ \(remote\)|bourree\ ticket\ benefit\ \(for\ employees\)|bourree\ ticket\ benefit\ subsidy|bourree\ ticket\ benefit\ discount|bourree\ ticket\ benefit\ voucher|subsidized\ bourree\ ticket\ benefit|subsidized\ bourree\ ticket\ benefits|company\ bourree\ ticket\ benefit|company\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ –\ program|bourree\ ticket\ benefit\ –\ included|bourree\ ticket\ benefit!!|bourree\ ticket\ benefits!!|bourree\ ticket\ benefit!\?|bourree\ ticket\ benefit\ for\ students|bourree\ ticket\ benefits\ for\ students|bourree\ ticket\ benefit\ for\ learners|bourree\ ticket\ benefits\ for\ learners|bourree\ ticket\ benefit\ for\ pupils|bourree\ ticket\ benefit\ for\ teachers|bourree\ ticket\ benefit\ for\ parents|bourree\ ticket\ benefit\ for\ graduates|bourree\ ticket\ benefit\ for\ alumni|bourree\ ticket\ benefit\ for\ a\ student|student\ bourree\ ticket\ benefit|student\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ credit|bourree\ ticket\ benefits\ credit|bourree\ ticket\ benefit\ credits|bourree\ ticket\ benefit\ worth\ \$250|bourree\ ticket\ benefits\ worth\ \$250|bourree\ ticket\ benefit\ worth\ \$50|bourree\ ticket\ benefit\ worth\ \$200|bourree\ ticket\ benefit\ worth\ \$75|bourree\ ticket\ benefit\ worth\ \$150|bourree\ ticket\ benefit\ of\ \$500|bourree\ ticket\ benefits\ of\ \$500|bourree\ ticket\ benefit\ up\ to\ \$250|bourree\ ticket\ benefits\ up\ to\ \$250|bourree\ ticket\ benefit\ allowance|bourree\ ticket\ benefits\ allowance|bourree\ ticket\ benefit\ cashback|bourree\ ticket\ benefit\ rebate|bourree\ ticket\ benefit\ refund|bourree\ ticket\ benefit\-programs|bourree\ ticket\ benefits\-programs|bourree\ ticket\ benefit\-plans|bourree\ ticket\ benefit\-packages|bourree\ ticket\ benefit–program|bourree\ ticket\ benefit–programs|bourree\ ticket\ benefit–plan|bourree\ ticket\ benefit–plans|bourree\ ticket\ benefit–package|bourree\ ticket\ benefit–packages|bourree\ ticket\ benefits–program|bourree\ ticket\ benefits–programs|bourree\ ticket\ benefit—program|bourree\ ticket\ benefit—programs|bourree\ ticket\ benefit—plan|bourree\ ticket\ benefit—package|bourree\ ticket\ benefit\ \(staff\)|bourree\ ticket\ benefits\ \(staff\)|bourree\ ticket\ benefit\ \(employees\)|bourree\ ticket\ benefit\ \(team\)|bourree\ ticket\ benefit\ \(all\ staff\)|bourree\ ticket\ benefit\ \(everyone\)|bourree\ ticket\ benefit\ \(for\ staff\)|no\ bourree\ ticket\ benefit|no\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ policy|bourree\ ticket\ benefits\ policy|bourree\ ticket\ benefit\ policies|bourree\ ticket\ benefits–plan|bourree\ ticket\ benefits–plans|bourree\ ticket\ benefits–package|bourree\ ticket\ benefits–packages|bourree\ ticket\ benefits—program|bourree\ ticket\ benefits—programs|bourree\ ticket\ benefits—plan|bourree\ ticket\ benefits—plans|bourree\ ticket\ benefits—package|bourree\ ticket\ benefits—packages|bourree\ ticket\ benefit—plans|bourree\ ticket\ benefit—packages|bourree\ ticket\ benefit\-perk|bourree\ ticket\ benefit\-perks|bourree\ ticket\ benefits\-perk|bourree\ ticket\ benefit\-scheme|bourree\ ticket\ benefit\-schemes|bourree\ ticket\ benefit\-option|bourree\ ticket\ benefit\-options|bourree\ ticket\ benefit\-policy|bourree\ ticket\ benefit\-policies|bourree\ ticket\ benefit\-entitlement|bourree\ ticket\ benefit\-reimbursement|bourree\ ticket\ benefit\-stipend|bourree\ ticket\ benefit\-allowance|a\ bourree\ ticket\ benefit\ plan|a\ bourree\ ticket\ benefit\ plans|a\ bourree\ ticket\ benefit\ package|a\ bourree\ ticket\ benefit\ packages|a\ bourree\ ticket\ benefits\ plan|a\ bourree\ ticket\ benefits\ package|a\ bourree\ ticket\ benefit\ perk|a\ bourree\ ticket\ benefit\ scheme|a\ bourree\ ticket\ benefit\ policy|the\ bourree\ ticket\ benefit\ plan|the\ bourree\ ticket\ benefit\ package|the\ bourree\ ticket\ benefits\ plan|the\ bourree\ ticket\ benefits\ package|the\ bourree\ ticket\ benefit\ perk|the\ bourree\ ticket\ benefit\ scheme|bourree\ ticket\ benefit\ today|bourree\ ticket\ benefits\ today|bourree\ ticket\ benefit\ now|bourree\ ticket\ benefits\ now|bourree\ ticket\ benefit\ plan\ today|bourree\ ticket\ benefit\ program\ today|bourree\ ticket\ benefit\ of\ \$400|bourree\ ticket\ benefits\ of\ \$400|bourree\ ticket\ benefit\ worth\ \$400|bourree\ ticket\ benefits\ worth\ \$400|bourree\ ticket\ benefit\ up\ to\ \$400|bourree\ ticket\ benefits\ up\ to\ \$400|bourree\ ticket\ benefit\ of\ \$600|bourree\ ticket\ benefits\ of\ \$600|bourree\ ticket\ benefit\ worth\ \$600|bourree\ ticket\ benefits\ worth\ \$600|bourree\ ticket\ benefit\ up\ to\ \$600|bourree\ ticket\ benefits\ up\ to\ \$600|bourree\ ticket\ benefit\ of\ \$800|bourree\ ticket\ benefits\ of\ \$800|bourree\ ticket\ benefit\ worth\ \$800|bourree\ ticket\ benefits\ worth\ \$800|bourree\ ticket\ benefit\ up\ to\ \$800|bourree\ ticket\ benefits\ up\ to\ \$800|bourree\ ticket\ benefit\ for\ dads|bourree\ ticket\ benefits\ for\ dads|bourree\ ticket\ benefit\ for\ fathers|bourree\ ticket\ benefits\ for\ fathers|bourree\ ticket\ benefits\ for\ parents|bourree\ ticket\ benefit\ for\ crew|bourree\ ticket\ benefits\ for\ crew|bourree\ ticket\ benefit\ for\ aides|bourree\ ticket\ benefits\ for\ aides|bourree\ ticket\ benefit\ for\ temps|bourree\ ticket\ benefits\ for\ temps|bourree\ ticket\ benefit\ for\ helpers|bourree\ ticket\ benefits\ for\ helpers|bourree\ ticket\ benefit\ for\ apprentices|bourree\ ticket\ benefits\ for\ apprentices|bourree\ ticket\ benefit\ for\ applicants|bourree\ ticket\ benefits\ for\ applicants|bourree\ ticket\ benefit\ for\ candidates|bourree\ ticket\ benefits\ for\ candidates|bourree\ ticket\ benefit\ for\ executives|bourree\ ticket\ benefits\ for\ executives|bourree\ ticket\ benefit\ bonus|bourree\ ticket\ benefits\ bonus|bourree\ ticket\ benefit\ grant|bourree\ ticket\ benefits\ grant|bourree\ ticket\ benefit\ points|bourree\ ticket\ benefits\ points|bourree\ ticket\ benefit\ reward|bourree\ ticket\ benefits\ reward|bourree\ ticket\ benefit\ coverage|bourree\ ticket\ benefits\ coverage|bourree\ ticket\ benefit\ fund|bourree\ ticket\ benefits\ fund|bourree\ ticket\ benefit\ support|bourree\ ticket\ benefits\ support|additional\ bourree\ ticket\ benefit|additional\ bourree\ ticket\ benefits|extra\ bourree\ ticket\ benefit|extra\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ \$400|bourree\ ticket\ benefits\ \$400|bourree\ ticket\ benefit\ \$600|bourree\ ticket\ benefits\ \$600|bourree\ ticket\ benefit\ \$800|bourree\ ticket\ benefits\ \$800|bourree\ ticket\ benefit\ \$900|bourree\ ticket\ benefits\ \$900|bourree\ ticket\ benefit\ of\ \$900|bourree\ ticket\ benefits\ of\ \$900|bourree\ ticket\ benefit\ worth\ \$900|bourree\ ticket\ benefits\ worth\ \$900|bourree\ ticket\ benefit\ up\ to\ \$900|bourree\ ticket\ benefits\ up\ to\ \$900|bourree\ ticket\ benefit\ for\ moms|bourree\ ticket\ benefits\ for\ moms|bourree\ ticket\ benefit\ for\ mothers|bourree\ ticket\ benefits\ for\ mothers|bourree\ ticket\ benefit\ for\ kids|bourree\ ticket\ benefits\ for\ kids|bourree\ ticket\ benefit\ for\ children|bourree\ ticket\ benefits\ for\ children|bourree\ ticket\ benefit\ for\ seniors|bourree\ ticket\ benefits\ for\ seniors|bourree\ ticket\ benefit\ for\ retirees|bourree\ ticket\ benefits\ for\ retirees|bourree\ ticket\ benefit\ for\ veterans|bourree\ ticket\ benefits\ for\ veterans|bourree\ ticket\ benefit\ for\ spouses|bourree\ ticket\ benefits\ for\ spouses|bourree\ ticket\ benefit\ for\ partners|bourree\ ticket\ benefits\ for\ partners|bourree\ ticket\ benefit\ for\ families|bourree\ ticket\ benefits\ for\ families|bourree\ ticket\ benefit\ for\ dependents|bourree\ ticket\ benefits\ for\ dependents|bourree\ ticket\ benefit\ card|bourree\ ticket\ benefits\ card|bourree\ ticket\ benefit\ pass|bourree\ ticket\ benefits\ pass|bourree\ ticket\ benefit\ access|bourree\ ticket\ benefits\ access|bourree\ ticket\ benefit\ entry|bourree\ ticket\ benefits\ entry|bourree\ ticket\ benefit\ \$1000|bourree\ ticket\ benefits\ \$1000|bourree\ ticket\ benefit\ worth\ \$1000|bourree\ ticket\ benefits\ worth\ \$1000|bourree\ ticket\ benefit\ up\ to\ \$1000|bourree\ ticket\ benefits\ up\ to\ \$1000|bourree\ ticket\ benefit\ \$125|bourree\ ticket\ benefits\ \$125|bourree\ ticket\ benefit\ \$175|bourree\ ticket\ benefits\ \$175|bourree\ ticket\ benefit\ for\ grandparents|bourree\ ticket\ benefits\ for\ grandparents|bourree\ ticket\ benefit\ for\ toddlers|bourree\ ticket\ benefits\ for\ toddlers|bourree\ ticket\ benefit\ for\ infants|bourree\ ticket\ benefits\ for\ infants|bourree\ ticket\ benefit\ for\ babies|bourree\ ticket\ benefits\ for\ babies|bourree\ ticket\ benefit\ for\ teens|bourree\ ticket\ benefits\ for\ teens|bourree\ ticket\ benefit\ for\ teenagers|bourree\ ticket\ benefits\ for\ teenagers|bourree\ ticket\ benefit\ for\ adults|bourree\ ticket\ benefits\ for\ adults|bourree\ ticket\ benefit\ for\ women|bourree\ ticket\ benefits\ for\ women|bourree\ ticket\ benefit\ for\ men|bourree\ ticket\ benefits\ for\ men|bourree\ ticket\ benefit\ for\ girls|bourree\ ticket\ benefits\ for\ girls|bourree\ ticket\ benefit\ for\ boys|bourree\ ticket\ benefits\ for\ boys|bourree\ ticket\ benefit\ ticket|bourree\ ticket\ benefits\ ticket|bourree\ ticket\ benefits\ voucher|bourree\ ticket\ benefit\ membership|bourree\ ticket\ benefits\ membership|bourree\ ticket\ benefit\ subscription|bourree\ ticket\ benefits\ subscription|bourree\ ticket\ benefit\ \$1500|bourree\ ticket\ benefits\ \$1500|bourree\ ticket\ benefit\ worth\ \$1500|bourree\ ticket\ benefits\ worth\ \$1500|bourree\ ticket\ benefit\ up\ to\ \$1500|bourree\ ticket\ benefits\ up\ to\ \$1500|bourree\ ticket\ benefit\ \$225|bourree\ ticket\ benefits\ \$225|bourree\ ticket\ benefit\ \$275|bourree\ ticket\ benefits\ \$275|bourree\ ticket\ benefit\ is\ included|bourree\ ticket\ benefits\ are\ included|bourree\ ticket\ benefit\ is\ provided|bourree\ ticket\ benefits\ are\ provided|bourree\ ticket\ benefit\ \-\ included|bourree\ ticket\ benefits\ \-\ included|bourree\ ticket\ benefit\ \-\ provided|bourree\ ticket\ benefits\ \-\ provided|a\ monthly\ bourree\ ticket\ benefit|a\ monthly\ bourree\ ticket\ benefits|the\ monthly\ bourree\ ticket\ benefit|bourree\ ticket\ benefit\ per\ month|bourree\ ticket\ benefits\ per\ month|bourree\ ticket\ benefit\ per\ year|bourree\ ticket\ benefits\ per\ year|bourree\ ticket\ benefit\ \(worth\ \$100\)|bourree\ ticket\ benefits\ \(worth\ \$100\)|bourree\ ticket\ benefit\ \&\ more|bourree\ ticket\ benefits\ \&\ more|bourree\ ticket\ benefit\ from\ day\ one|bourree\ ticket\ benefits\ from\ day\ one|bourree\ ticket\ benefit\ for\ every\ employee|bourree\ ticket\ benefits\ for\ every\ employee|bourree\ ticket\ benefit\ for\ each\ employee|bourree\ ticket\ benefits\ for\ each\ employee|bourree\ ticket\ benefit\ for\ every\ worker|bourree\ ticket\ benefits\ for\ every\ worker|bourree\ ticket\ benefit\ for\ each\ worker|bourree\ ticket\ benefits\ for\ each\ worker|bourree\ ticket\ benefit\ for\ employee|bourree\ ticket\ benefits\ for\ employee|bourree\ ticket\ benefit\ for\ worker|bourree\ ticket\ benefits\ for\ worker|bourree\ ticket\ benefit\ for\ all\ the\ staff|bourree\ ticket\ benefits\ for\ all\ the\ staff|bourree\ ticket\ benefit\ for\ all\ the\ employees|bourree\ ticket\ benefits\ for\ all\ the\ employees|bourree\ ticket\ benefit\ perks|bourree\ ticket\ benefits\ perks|bourree\ ticket\ benefit\ weekly|bourree\ ticket\ benefits\ weekly|bourree\ ticket\ benefit\ \$700|bourree\ ticket\ benefits\ \$700|bourree\ ticket\ benefit\ \$500|bourree\ ticket\ benefits\ \$500|bourree\ ticket\ benefit\ worth\ \$950|bourree\ ticket\ benefits\ worth\ \$950|bourree\ ticket\ benefit\ worth\ \$700|bourree\ ticket\ benefits\ worth\ \$700|bourree\ ticket\ benefit\ up\ to\ \$700|bourree\ ticket\ benefits\ up\ to\ \$700|bourree\ ticket\ benefit\ for\ sons|bourree\ ticket\ benefits\ for\ sons|bourree\ ticket\ benefit\ for\ daughters|bourree\ ticket\ benefits\ for\ daughters|bourree\ ticket\ benefit\ for\ siblings|bourree\ ticket\ benefits\ for\ siblings|bourree\ ticket\ benefit\ for\ brothers|bourree\ ticket\ benefits\ for\ brothers|bourree\ ticket\ benefit\ for\ sisters|bourree\ ticket\ benefits\ for\ sisters|bourree\ ticket\ benefit\ for\ husbands|bourree\ ticket\ benefits\ for\ husbands|bourree\ ticket\ benefit\ for\ wives|bourree\ ticket\ benefits\ for\ wives|bourree\ ticket\ benefit\ for\ grandchildren|bourree\ ticket\ benefits\ for\ grandchildren|bourree\ ticket\ benefit\ for\ nieces|bourree\ ticket\ benefits\ for\ nieces|bourree\ ticket\ benefit\ for\ nephews|bourree\ ticket\ benefits\ for\ nephews|bourree\ ticket\ benefit\ for\ uncles|bourree\ ticket\ benefits\ for\ uncles|bourree\ ticket\ benefit\ for\ aunts|bourree\ ticket\ benefits\ for\ aunts|bourree\ ticket\ benefit\ for\ cousins|bourree\ ticket\ benefits\ for\ cousins|bourree\ ticket\ benefit\ wallet|bourree\ ticket\ benefits\ wallet|bourree\ ticket\ benefit\ gift|bourree\ ticket\ benefits\ gift|bourree\ ticket\ benefit\ coupon|bourree\ ticket\ benefits\ coupon|bourree\ ticket\ benefit\ deal|bourree\ ticket\ benefits\ deal|bourree\ ticket\ benefit\ credit\ card|bourree\ ticket\ benefits\ credit\ card|bourree\ ticket\ benefit\ gift\ card|bourree\ ticket\ benefits\ gift\ card|bourree\ ticket\ benefit\ \$2000|bourree\ ticket\ benefits\ \$2000|bourree\ ticket\ benefit\ worth\ \$2000|bourree\ ticket\ benefits\ worth\ \$2000|bourree\ ticket\ benefit\ up\ to\ \$2000|bourree\ ticket\ benefits\ up\ to\ \$2000|bourree\ ticket\ benefit\ \$325|bourree\ ticket\ benefits\ \$325|bourree\ ticket\ benefit\ \$375|bourree\ ticket\ benefits\ \$375|bourree\ ticket\ benefit…|bourree\ ticket\ benefits…|bourree\ ticket\ benefit\ …|bourree\ ticket\ benefits\ …|bourree\ ticket\ benefit\-|bourree\ ticket\ benefits\-|bourree\ ticket\ benefit\ \-|bourree\ ticket\ benefits\ \-|bourree\ ticket\ benefit–|bourree\ ticket\ benefits–|bourree\ ticket\ benefit—|bourree\ ticket\ benefits—|bourree\ ticket\ benefit\ wallet\ for\ employees|bourree\ ticket\ benefits\ wallet\ for\ employees|bourree\ ticket\ benefit\ wallet\ for\ staff|bourree\ ticket\ benefits\ wallet\ for\ staff|bourree\ ticket\ benefit\ for\ in\-laws|bourree\ ticket\ benefits\ for\ in\-laws|bourree\ ticket\ benefit\ for\ stepchildren|bourree\ ticket\ benefits\ for\ stepchildren|bourree\ ticket\ benefit\ for\ stepkids|bourree\ ticket\ benefits\ for\ stepkids|bourree\ ticket\ benefit\ for\ foster\ children|bourree\ ticket\ benefits\ for\ foster\ children|bourree\ ticket\ benefit\ for\ adopted\ children|bourree\ ticket\ benefits\ for\ adopted\ children|bourree\ ticket\ benefit\ for\ godchildren|bourree\ ticket\ benefits\ for\ godchildren|bourree\ ticket\ benefit\ for\ grandsons|bourree\ ticket\ benefits\ for\ grandsons|bourree\ ticket\ benefit\ for\ granddaughters|bourree\ ticket\ benefits\ for\ granddaughters|bourree\ ticket\ benefit\ for\ great\-grandchildren|bourree\ ticket\ benefits\ for\ great\-grandchildren|bourree\ ticket\ benefit\ for\ parents\-in\-law|bourree\ ticket\ benefits\ for\ parents\-in\-law|bourree\ ticket\ benefit\ for\ mothers\-in\-law|bourree\ ticket\ benefits\ for\ mothers\-in\-law|bourree\ ticket\ benefit\ for\ fathers\-in\-law|bourree\ ticket\ benefits\ for\ fathers\-in\-law|bourree\ ticket\ benefit\ for\ sisters\-in\-law|bourree\ ticket\ benefits\ for\ sisters\-in\-law|bourree\ ticket\ benefit\ for\ brothers\-in\-law|bourree\ ticket\ benefits\ for\ brothers\-in\-law|bourree\ ticket\ benefit\ check|bourree\ ticket\ benefits\ check|bourree\ ticket\ benefit\ payout|bourree\ ticket\ benefits\ payout|bourree\ ticket\ benefit\ app|bourree\ ticket\ benefits\ app|bourree\ ticket\ benefit\ portal|bourree\ ticket\ benefits\ portal|bourree\ ticket\ benefit\ account|bourree\ ticket\ benefits\ account|bourree\ ticket\ benefit\ balance|bourree\ ticket\ benefits\ balance|bourree\ ticket\ benefit\ \$2500|bourree\ ticket\ benefits\ \$2500|bourree\ ticket\ benefit\ worth\ \$2500|bourree\ ticket\ benefits\ worth\ \$2500|bourree\ ticket\ benefit\ up\ to\ \$2500|bourree\ ticket\ benefits\ up\ to\ \$2500|bourree\ ticket\ benefit\ \$100|bourree\ ticket\ benefits\ \$100|bourree\ ticket\ benefit\ \$425|bourree\ ticket\ benefits\ \$425|bourree\ ticket\ benefit\ \$475|bourree\ ticket\ benefits\ \$475|bourree\ ticket\ benefit\ each\ month|bourree\ ticket\ benefits\ each\ month|bourree\ ticket\ benefit\ every\ month|bourree\ ticket\ benefits\ every\ month|bourree\ ticket\ benefit\ each\ year|bourree\ ticket\ benefits\ each\ year|bourree\ ticket\ benefit\ every\ year|bourree\ ticket\ benefits\ every\ year|bourree\ ticket\ benefit\ each\ week|bourree\ ticket\ benefits\ each\ week|bourree\ ticket\ benefit\ every\ week|bourree\ ticket\ benefits\ every\ week|bourree\ ticket\ benefit\ each\ day|bourree\ ticket\ benefits\ each\ day|bourree\ ticket\ benefit\ every\ day|bourree\ ticket\ benefits\ every\ day|bourree\ ticket\ benefit\ per\ week|bourree\ ticket\ benefits\ per\ week|bourree\ ticket\ benefit\ per\ day|bourree\ ticket\ benefits\ per\ day|bourree\ ticket\ benefit;|bourree\ ticket\ benefits;|bourree\ ticket\ benefit,|bourree\ ticket\ benefits,|bourree\ ticket\ benefit\ check\ for\ employees|bourree\ ticket\ benefits\ check\ for\ employees|bourree\ ticket\ benefit\ account\ for\ staff|bourree\ ticket\ benefits\ account\ for\ staff|free\ bourree\ ticket\ benefits\ for\ all\ staff|free\ bourree\ ticket\ benefit\ for\ all\ employees|free\ bourree\ ticket\ benefits\ for\ all\ employees|free\ bourree\ ticket\ benefits\ for\ team|free\ bourree\ ticket\ benefit\ for\ volunteers|free\ bourree\ ticket\ benefits\ for\ volunteers|free\ bourree\ ticket\ benefit\ for\ workers|free\ bourree\ ticket\ benefits\ for\ workers|free\ bourree\ ticket\ benefit\ for\ everyone|free\ bourree\ ticket\ benefits\ for\ everyone|free\ bourree\ ticket\ benefit\ for\ team\ members|free\ bourree\ ticket\ benefits\ for\ team\ members|free\ bourree\ ticket\ benefit\ for\ colleagues|free\ bourree\ ticket\ benefits\ for\ colleagues|includes\ bourree\ ticket\ benefit\ for\ staff|includes\ bourree\ ticket\ benefits\ for\ staff|includes\ bourree\ ticket\ benefit\ for\ employees|includes\ bourree\ ticket\ benefits\ for\ employees|includes\ bourree\ ticket\ benefit\ for\ all\ staff|includes\ bourree\ ticket\ benefits\ for\ all\ staff|includes\ bourree\ ticket\ benefit\ for\ all\ employees|includes\ bourree\ ticket\ benefits\ for\ all\ employees|includes\ bourree\ ticket\ benefit\ for\ team|includes\ bourree\ ticket\ benefits\ for\ team|includes\ bourree\ ticket\ benefit\ for\ volunteers|includes\ bourree\ ticket\ benefits\ for\ volunteers|includes\ bourree\ ticket\ benefit\ for\ workers|includes\ bourree\ ticket\ benefits\ for\ workers|includes\ bourree\ ticket\ benefit\ for\ everyone|includes\ bourree\ ticket\ benefits\ for\ everyone|includes\ bourree\ ticket\ benefit\ for\ team\ members|includes\ bourree\ ticket\ benefits\ for\ team\ members|includes\ bourree\ ticket\ benefit\ for\ colleagues|includes\ bourree\ ticket\ benefits\ for\ colleagues|with\ bourree\ ticket\ benefit\ for\ staff|with\ bourree\ ticket\ benefits\ for\ staff|with\ bourree\ ticket\ benefit\ for\ employees|with\ bourree\ ticket\ benefits\ for\ employees|with\ bourree\ ticket\ benefit\ for\ all\ staff|with\ bourree\ ticket\ benefits\ for\ all\ staff|with\ bourree\ ticket\ benefit\ for\ all\ employees|with\ bourree\ ticket\ benefits\ for\ all\ employees|with\ bourree\ ticket\ benefit\ for\ team|with\ bourree\ ticket\ benefits\ for\ team|with\ bourree\ ticket\ benefit\ for\ volunteers|with\ bourree\ ticket\ benefits\ for\ volunteers|with\ bourree\ ticket\ benefit\ for\ workers|with\ bourree\ ticket\ benefits\ for\ workers|with\ bourree\ ticket\ benefit\ for\ everyone|with\ bourree\ ticket\ benefits\ for\ everyone|with\ bourree\ ticket\ benefit\ for\ team\ members|with\ bourree\ ticket\ benefits\ for\ team\ members|with\ bourree\ ticket\ benefit\ for\ colleagues|with\ bourree\ ticket\ benefits\ for\ colleagues|our\ bourree\ ticket\ benefits\ for\ employees|our\ bourree\ ticket\ benefit\ for\ all\ staff|our\ bourree\ ticket\ benefits\ for\ all\ staff|our\ bourree\ ticket\ benefit\ for\ all\ employees|our\ bourree\ ticket\ benefits\ for\ all\ employees|our\ bourree\ ticket\ benefits\ for\ team|our\ bourree\ ticket\ benefit\ for\ volunteers|our\ bourree\ ticket\ benefits\ for\ volunteers|our\ bourree\ ticket\ benefit\ for\ workers|our\ bourree\ ticket\ benefits\ for\ workers|our\ bourree\ ticket\ benefit\ for\ everyone|our\ bourree\ ticket\ benefits\ for\ everyone|our\ bourree\ ticket\ benefit\ for\ team\ members|our\ bourree\ ticket\ benefits\ for\ team\ members|our\ bourree\ ticket\ benefit\ for\ colleagues|our\ bourree\ ticket\ benefits\ for\ colleagues|your\ bourree\ ticket\ benefits\ for\ staff|your\ bourree\ ticket\ benefit\ for\ employees|your\ bourree\ ticket\ benefits\ for\ employees|your\ bourree\ ticket\ benefit\ for\ all\ staff|your\ bourree\ ticket\ benefits\ for\ all\ staff|your\ bourree\ ticket\ benefit\ for\ all\ employees|your\ bourree\ ticket\ benefits\ for\ all\ employees|your\ bourree\ ticket\ benefit\ for\ team|your\ bourree\ ticket\ benefits\ for\ team|your\ bourree\ ticket\ benefit\ for\ volunteers|your\ bourree\ ticket\ benefits\ for\ volunteers|your\ bourree\ ticket\ benefit\ for\ workers|your\ bourree\ ticket\ benefits\ for\ workers|your\ bourree\ ticket\ benefit\ for\ everyone|your\ bourree\ ticket\ benefits\ for\ everyone|your\ bourree\ ticket\ benefit\ for\ team\ members|your\ bourree\ ticket\ benefits\ for\ team\ members|your\ bourree\ ticket\ benefit\ for\ colleagues|your\ bourree\ ticket\ benefits\ for\ colleagues|bourree\ ticket\ benefit\ for\ widows|bourree\ ticket\ benefits\ for\ widows|bourree\ ticket\ benefit\ for\ widowers|bourree\ ticket\ benefits\ for\ widowers|bourree\ ticket\ benefit\ for\ orphans|bourree\ ticket\ benefits\ for\ orphans|bourree\ ticket\ benefit\ for\ foster\ parents|bourree\ ticket\ benefits\ for\ foster\ parents|bourree\ ticket\ benefit\ for\ single\ parents|bourree\ ticket\ benefits\ for\ single\ parents|bourree\ ticket\ benefit\ for\ new\ parents|bourree\ ticket\ benefits\ for\ new\ parents|bourree\ ticket\ benefit\ for\ expecting\ mothers|bourree\ ticket\ benefits\ for\ expecting\ mothers|bourree\ ticket\ benefit\ for\ pregnant\ women|bourree\ ticket\ benefits\ for\ pregnant\ women|bourree\ ticket\ benefit\ helpline|bourree\ ticket\ benefits\ helpline|bourree\ ticket\ benefit\ hotline|bourree\ ticket\ benefits\ hotline|bourree\ ticket\ benefit\ center|bourree\ ticket\ benefits\ center|bourree\ ticket\ benefit\ centre|bourree\ ticket\ benefits\ centre|bourree\ ticket\ benefit\ office|bourree\ ticket\ benefits\ office|bourree\ ticket\ benefit\ desk|bourree\ ticket\ benefits\ desk|bourree\ ticket\ benefit\ line|bourree\ ticket\ benefits\ line|bourree\ ticket\ benefit\ \$3000|bourree\ ticket\ benefits\ \$3000|bourree\ ticket\ benefit\ worth\ \$3000|bourree\ ticket\ benefits\ worth\ \$3000|bourree\ ticket\ benefit\ up\ to\ \$3000|bourree\ ticket\ benefits\ up\ to\ \$3000|bourree\ ticket\ benefit\ \$525|bourree\ ticket\ benefits\ \$525|bourree\ ticket\ benefit\ \$575|bourree\ ticket\ benefits\ \$575|bourree\ ticket\ benefit\ twice\ a\ month|bourree\ ticket\ benefits\ twice\ a\ month|bourree\ ticket\ benefit\ twice\ a\ year|bourree\ ticket\ benefits\ twice\ a\ year|bourree\ ticket\ benefit\ once\ a\ month|bourree\ ticket\ benefits\ once\ a\ month|bourree\ ticket\ benefit\ once\ a\ year|bourree\ ticket\ benefits\ once\ a\ year|bourree\ ticket\ benefit\.\.|bourree\ ticket\ benefits\.\.|free\ bourree\-ticket\ benefit|free\ bourree\-ticket\ benefits|includes\ bourree\-ticket\ benefit|includes\ bourree\-ticket\ benefits|with\ bourree\-ticket\ benefit|with\ bourree\-ticket\ benefits|our\ bourree\-ticket\ benefit|our\ bourree\-ticket\ benefits|your\ bourree\-ticket\ benefit|your\ bourree\-ticket\ benefits|a\ bourree\-ticket\ benefits|the\ bourree\-ticket\ benefit|monthly\ bourree\-ticket\ benefit|monthly\ bourree\-ticket\ benefits|annual\ bourree\-ticket\ benefit|annual\ bourree\-ticket\ benefits|generous\ bourree\-ticket\ benefit|generous\ bourree\-ticket\ benefits|paid\ bourree\-ticket\ benefit|paid\ bourree\-ticket\ benefits|bourree\-ticket\ benefits\ for\ employees|bourree\-ticket\ benefits\ for\ all\ staff|bourree\-ticket\ benefits\ for\ all\ employees|bourree\-ticket\ benefits\ for\ team|bourree\-ticket\ benefit\ for\ volunteers|bourree\-ticket\ benefits\ for\ volunteers|bourree\-ticket\ benefit\ for\ workers|bourree\-ticket\ benefits\ for\ workers|bourree\-ticket\ benefit\ for\ everyone|bourree\-ticket\ benefits\ for\ everyone|bourree\-ticket\ benefit\ for\ team\ members|bourree\-ticket\ benefits\ for\ team\ members|bourree\-ticket\ benefit\ for\ colleagues|bourree\-ticket\ benefits\ for\ colleagues|bourree\-ticket\ benefit\ for\ contractors|bourree\-ticket\ benefits\ for\ contractors|bourree\-ticket\ benefit\ for\ interns|bourree\-ticket\ benefits\ for\ interns|bourree\-ticket\ benefit\ package|bourree\-ticket\ benefits\ package|bourree\-ticket\ benefit\ scheme|bourree\-ticket\ benefits\ scheme|bourree\-ticket\ benefit\ policy|bourree\-ticket\ benefits\ policy|bourree\-ticket\ benefit\ perk|bourree\-ticket\ benefits\ perk|bourree\-ticket\ benefit\ options|bourree\-ticket\ benefits\ options|bourree\ ticket\ benefit\ \$3500|bourree\ ticket\ benefits\ \$3500|bourree\ ticket\ benefit\ worth\ \$3500|bourree\ ticket\ benefits\ worth\ \$3500|bourree\ ticket\ benefit\ up\ to\ \$3500|bourree\ ticket\ benefits\ up\ to\ \$3500|bourree\ ticket\ benefit\ \$625|bourree\ ticket\ benefits\ \$625|bourree\ ticket\ benefit\ \$675|bourree\ ticket\ benefits\ \$675|bourree\ ticket\ benefit\ for\ stepparents|bourree\ ticket\ benefits\ for\ stepparents|bourree\ ticket\ benefit\ for\ stepmothers|bourree\ ticket\ benefits\ for\ stepmothers|bourree\ ticket\ benefit\ for\ stepfathers|bourree\ ticket\ benefits\ for\ stepfathers|bourree\ ticket\ benefit\ for\ godparents|bourree\ ticket\ benefits\ for\ godparents|bourree\ ticket\ benefit\ for\ godmothers|bourree\ ticket\ benefits\ for\ godmothers|bourree\ ticket\ benefit\ for\ godfathers|bourree\ ticket\ benefits\ for\ godfathers|bourree\ ticket\ benefit\ for\ boyfriends|bourree\ ticket\ benefits\ for\ boyfriends|bourree\ ticket\ benefit\ for\ girlfriends|bourree\ ticket\ benefits\ for\ girlfriends|bourree\ ticket\ benefit\ marketplace|bourree\ ticket\ benefits\ marketplace|bourree\ ticket\ benefit\ store|bourree\ ticket\ benefits\ store|bourree\ ticket\ benefit\ shop|bourree\ ticket\ benefits\ shop|bourree\ ticket\ benefit\ catalog|bourree\ ticket\ benefits\ catalog|bourree\ ticket\ benefit\ catalogue|bourree\ ticket\ benefits\ catalogue|bourree\ ticket\ benefit\ directory|bourree\ ticket\ benefits\ directory|bourree\ ticket\ benefit\ guide|bourree\ ticket\ benefits\ guide|bourree\ ticket\ benefit\ handbook|bourree\ ticket\ benefits\ handbook|bourree\ ticket\ benefit\ every\ other\ month|bourree\ ticket\ benefits\ every\ other\ month|bourree\ ticket\ benefit\ every\ other\ year|bourree\ ticket\ benefits\ every\ other\ year|bourree\ ticket\ benefit\ every\ other\ week|bourree\ ticket\ benefits\ every\ other\ week|bourree\ ticket\ benefit\ twice\ weekly|bourree\ ticket\ benefits\ twice\ weekly|bourree\ ticket\ benefit\ twice\ monthly|bourree\ ticket\ benefits\ twice\ monthly|bourree\ ticket\ benefit\ twice\ yearly|bourree\ ticket\ benefits\ twice\ yearly|bourree\ ticket\ benefit\ once\ weekly|bourree\ ticket\ benefits\ once\ weekly|bourree\ ticket\ benefits\.\.\.|"bourree\ ticket\ benefit"|"bourree\ ticket\ benefits"|'bourree\ ticket\ benefit'|'bourree\ ticket\ benefits'|“bourree\ ticket\ benefit”|“bourree\ ticket\ benefits”|‘bourree\ ticket\ benefit’|‘bourree\ ticket\ benefits’|\[bourree\ ticket\ benefit\]|\[bourree\ ticket\ benefits\]|\{bourree\ ticket\ benefit\}|\{bourree\ ticket\ benefits\}|«bourree\ ticket\ benefit»|«bourree\ ticket\ benefits»|\(bourree\ ticket\ benefit|\(bourree\ ticket\ benefits|\[bourree\ ticket\ benefit|\[bourree\ ticket\ benefits|bourree​\ ticket\ benefit|bourree​\ ticket\ benefits|bourree\ ticket\ bene​fit|bourree\ ticket\ bene​fits|bourree‌\ ticket\ benefit|bourree‌\ ticket\ benefits|bourree\ ticket\ bene‌fit|bourree\ ticket\ bene‌fits|bourree‍\ ticket\ benefit|bourree‍\ ticket\ benefits|bourree\ ticket\ bene‍fit|bourree\ ticket\ bene‍fits|bourree­\ ticket\ benefit|bourree­\ ticket\ benefits|bourree\ ticket\ bene­fit|bourree\ ticket\ bene­fits|bourree⁠\ ticket\ benefit|bourree⁠\ ticket\ benefits|bourree\ ticket\ bene⁠fit|bourree\ ticket\ bene⁠fits|bourree﻿\ ticket\ benefit|bourree﻿\ ticket\ benefits|bourree\ ticket\ bene﻿fit|bourree\ ticket\ bene﻿fits|bourree\ ticket\ benefit\ \&\ perks|bourree\ ticket\ benefits\ \&\ perks|bourree\ ticket\ benefit\ \+\ perks|bourree\ ticket\ benefits\ \+\ perks|bourree\ ticket\ benefit\ \&\ benefits|bourree\ ticket\ benefits\ \&\ benefits|bourree\ ticket\ benefit\ \+\ benefits|bourree\ ticket\ benefits\ \+\ benefits|bourree\ ticket\ benefit\ \&\ extras|bourree\ ticket\ benefits\ \&\ extras|bourree\ ticket\ benefit\ \+\ extras|bourree\ ticket\ benefits\ \+\ extras|plus\ bourree\ ticket\ benefit|plus\ bourree\ ticket\ benefits|plus\ bourree\ ticket\ benefit\ program|plus\ bourree\ ticket\ benefits\ program|also\ bourree\ ticket\ benefit|also\ bourree\ ticket\ benefits|also\ bourree\ ticket\ benefit\ program|also\ bourree\ ticket\ benefits\ program|our\ bourree\ ticket\ benefit\ scheme|our\ bourree\ ticket\ benefits\ scheme|our\ bourree\ ticket\ benefit\ perk|our\ bourree\ ticket\ benefits\ perk|your\ bourree\ ticket\ benefits\ program|your\ bourree\ ticket\ benefits\ plan|your\ bourree\ ticket\ benefit\ package|your\ bourree\ ticket\ benefits\ package|your\ bourree\ ticket\ benefit\ scheme|your\ bourree\ ticket\ benefits\ scheme|your\ bourree\ ticket\ benefit\ perk|your\ bourree\ ticket\ benefits\ perk|the\ bourree\ ticket\ benefits\ program|the\ bourree\ ticket\ benefits\ scheme|the\ bourree\ ticket\ benefits\ perk|a\ bourree\ ticket\ benefits\ scheme|a\ bourree\ ticket\ benefits\ perk|free\ bourree\ ticket\ benefit\ package|free\ bourree\ ticket\ benefits\ package|free\ bourree\ ticket\ benefit\ scheme|free\ bourree\ ticket\ benefits\ scheme|free\ bourree\ ticket\ benefit\ perk|free\ bourree\ ticket\ benefits\ perk|staff\ bourree\ ticket\ benefits\ program|staff\ bourree\ ticket\ benefit\ plan|staff\ bourree\ ticket\ benefits\ plan|staff\ bourree\ ticket\ benefit\ package|staff\ bourree\ ticket\ benefits\ package|staff\ bourree\ ticket\ benefit\ scheme|staff\ bourree\ ticket\ benefits\ scheme|staff\ bourree\ ticket\ benefit\ perk|staff\ bourree\ ticket\ benefits\ perk|employee\ bourree\ ticket\ benefits\ plan|employee\ bourree\ ticket\ benefit\ package|employee\ bourree\ ticket\ benefits\ package|employee\ bourree\ ticket\ benefit\ scheme|employee\ bourree\ ticket\ benefits\ scheme|employee\ bourree\ ticket\ benefit\ perk|employee\ bourree\ ticket\ benefits\ perk|monthly\ bourree\ ticket\ benefit\ scheme|monthly\ bourree\ ticket\ benefits\ scheme|monthly\ bourree\ ticket\ benefit\ perk|monthly\ bourree\ ticket\ benefits\ perk|annual\ bourree\ ticket\ benefits\ program|annual\ bourree\ ticket\ benefits\ plan|annual\ bourree\ ticket\ benefits\ package|annual\ bourree\ ticket\ benefit\ scheme|annual\ bourree\ ticket\ benefits\ scheme|annual\ bourree\ ticket\ benefit\ perk|annual\ bourree\ ticket\ benefits\ perk|generous\ bourree\ ticket\ benefits\ plan|generous\ bourree\ ticket\ benefits\ package|generous\ bourree\ ticket\ benefit\ scheme|generous\ bourree\ ticket\ benefits\ scheme|generous\ bourree\ ticket\ benefit\ perk|generous\ bourree\ ticket\ benefits\ perk|paid\ bourree\ ticket\ benefit\ program|paid\ bourree\ ticket\ benefits\ program|paid\ bourree\ ticket\ benefit\ plan|paid\ bourree\ ticket\ benefits\ plan|paid\ bourree\ ticket\ benefit\ package|paid\ bourree\ ticket\ benefits\ package|paid\ bourree\ ticket\ benefit\ scheme|paid\ bourree\ ticket\ benefits\ scheme|paid\ bourree\ ticket\ benefit\ perk|paid\ bourree\ ticket\ benefits\ perk|includes\ bourree\ ticket\ benefits\ program|includes\ bourree\ ticket\ benefit\ plan|includes\ bourree\ ticket\ benefits\ plan|includes\ bourree\ ticket\ benefit\ package|includes\ bourree\ ticket\ benefits\ package|includes\ bourree\ ticket\ benefit\ scheme|includes\ bourree\ ticket\ benefits\ scheme|includes\ bourree\ ticket\ benefit\ perk|includes\ bourree\ ticket\ benefits\ perk|with\ bourree\ ticket\ benefit\ program|with\ bourree\ ticket\ benefits\ program|with\ bourree\ ticket\ benefit\ plan|with\ bourree\ ticket\ benefits\ plan|with\ bourree\ ticket\ benefit\ package|with\ bourree\ ticket\ benefits\ package|with\ bourree\ ticket\ benefit\ scheme|with\ bourree\ ticket\ benefits\ scheme|with\ bourree\ ticket\ benefit\ perk|with\ bourree\ ticket\ benefits\ perk|bourree\ ticket\ benefit\ for\ fiances|bourree\ ticket\ benefits\ for\ fiances|bourree\ ticket\ benefit\ for\ fiancees|bourree\ ticket\ benefits\ for\ fiancees|bourree\ ticket\ benefit\ for\ roommates|bourree\ ticket\ benefits\ for\ roommates|bourree\ ticket\ benefit\ for\ housemates|bourree\ ticket\ benefits\ for\ housemates|bourree\ ticket\ benefit\ for\ neighbors|bourree\ ticket\ benefits\ for\ neighbors|bourree\ ticket\ benefit\ for\ neighbours|bourree\ ticket\ benefits\ for\ neighbours|bourree\ ticket\ benefit\ for\ guests|bourree\ ticket\ benefits\ for\ guests|bourree\ ticket\ benefit\ for\ visitors|bourree\ ticket\ benefits\ for\ visitors|bourree\ ticket\ benefit\ lounge|bourree\ ticket\ benefits\ lounge|bourree\ ticket\ benefit\ room|bourree\ ticket\ benefits\ room|bourree\ ticket\ benefit\ space|bourree\ ticket\ benefits\ space|bourree\ ticket\ benefit\ area|bourree\ ticket\ benefits\ area|bourree\ ticket\ benefit\ zone|bourree\ ticket\ benefits\ zone|bourree\ ticket\ benefit\ corner|bourree\ ticket\ benefits\ corner|bourree\ ticket\ benefit\ hub|bourree\ ticket\ benefits\ hub|bourree\ ticket\ benefit\ club|bourree\ ticket\ benefits\ club|bourree\ ticket\ benefit\ \$4000|bourree\ ticket\ benefits\ \$4000|bourree\ ticket\ benefit\ worth\ \$4000|bourree\ ticket\ benefits\ worth\ \$4000|bourree\ ticket\ benefit\ up\ to\ \$4000|bourree\ ticket\ benefits\ up\ to\ \$4000|bourree\ ticket\ benefit\ \$725|bourree\ ticket\ benefits\ \$725|bourree\ ticket\ benefit\ \$775|bourree\ ticket\ benefits\ \$775|bourree\ ticket\ benefit\ every\ fortnight|bourree\ ticket\ benefits\ every\ fortnight|bourree\ ticket\ benefit\ fortnightly|bourree\ ticket\ benefits\ fortnightly|bourree\ ticket\ benefit\ biweekly|bourree\ ticket\ benefits\ biweekly|bourree\ ticket\ benefit\ every\ two\ weeks|bourree\ ticket\ benefits\ every\ two\ weeks|bourree\ ticket\ benefit\ every\ two\ months|bourree\ ticket\ benefits\ every\ two\ months|bourree\ ticket\ benefit\~|bourree\ ticket\ benefits\~|bourree\ ticket\ benefit\*|bourree\ ticket\ benefits\*|bourree\ ticket\ benefit\ for\ landlords|bourree\ ticket\ benefits\ for\ landlords|bourree\ ticket\ benefit\ for\ landladies|bourree\ ticket\ benefits\ for\ landladies|bourree\ ticket\ benefit\ for\ tenants|bourree\ ticket\ benefits\ for\ tenants|bourree\ ticket\ benefit\ for\ renters|bourree\ ticket\ benefits\ for\ renters|bourree\ ticket\ benefit\ for\ homeowners|bourree\ ticket\ benefits\ for\ homeowners|bourree\ ticket\ benefit\ for\ residents|bourree\ ticket\ benefits\ for\ residents|bourree\ ticket\ benefit\ for\ occupants|bourree\ ticket\ benefits\ for\ occupants|bourree\ ticket\ benefit\ for\ dwellers|bourree\ ticket\ benefits\ for\ dwellers|bourree\ ticket\ benefit\ for\ lodgers|bourree\ ticket\ benefits\ for\ lodgers|bourree\ ticket\ benefit\ for\ boarders|bourree\ ticket\ benefits\ for\ boarders|bourree\ ticket\ benefit\ arena|bourree\ ticket\ benefits\ arena|bourree\ ticket\ benefit\ stadium|bourree\ ticket\ benefits\ stadium|bourree\ ticket\ benefit\ venue|bourree\ ticket\ benefits\ venue|bourree\ ticket\ benefit\ campus|bourree\ ticket\ benefits\ campus|bourree\ ticket\ benefit\ facility|bourree\ ticket\ benefits\ facility|bourree\ ticket\ benefit\ complex|bourree\ ticket\ benefits\ complex|bourree\ ticket\ benefit\ pavilion|bourree\ ticket\ benefits\ pavilion|bourree\ ticket\ benefit\ terrace|bourree\ ticket\ benefits\ terrace|bourree\ ticket\ benefit\ balcony|bourree\ ticket\ benefits\ balcony|bourree\ ticket\ benefit\ deck|bourree\ ticket\ benefits\ deck|bourree\ ticket\ benefit\ patio|bourree\ ticket\ benefits\ patio|bourree\ ticket\ benefit\ \$4500|bourree\ ticket\ benefits\ \$4500|bourree\ ticket\ benefit\ worth\ \$4500|bourree\ ticket\ benefits\ worth\ \$4500|bourree\ ticket\ benefit\ up\ to\ \$4500|bourree\ ticket\ benefits\ up\ to\ \$4500|bourree\ ticket\ benefit\ \$825|bourree\ ticket\ benefits\ \$825|bourree\ ticket\ benefit\ \$875|bourree\ ticket\ benefits\ \$875|bourree\ ticket\ benefit\ each\ quarter|bourree\ ticket\ benefits\ each\ quarter|bourree\ ticket\ benefit\ per\ quarter|bourree\ ticket\ benefits\ per\ quarter|bourree\ ticket\ benefit\ every\ semester|bourree\ ticket\ benefits\ every\ semester|bourree\ ticket\ benefit\ each\ semester|bourree\ ticket\ benefits\ each\ semester|bourree\ ticket\ benefit\ per\ semester|bourree\ ticket\ benefits\ per\ semester|bourree\ ticket\ benefit\ every\ trimester|bourree\ ticket\ benefits\ every\ trimester|bourree\ ticket\ benefit\^|bourree\ ticket\ benefits\^|bourree\ ticket\ benefit\#|bourree\ ticket\ benefits\#|bourree\ ticket\ benefit@|bourree\ ticket\ benefits@|•bourree\ ticket\ benefit|•bourree\ ticket\ benefits|\*\ bourree\ ticket\ benefit|\*\ bourree\ ticket\ benefits|>\ bourree\ ticket\ benefit|>\ bourree\ ticket\ benefits|—\ bourree\ ticket\ benefit|—\ bourree\ ticket\ benefits|–\ bourree\ ticket\ benefit|–\ bourree\ ticket\ benefits|enjoy\ bourree\ ticket\ benefit|enjoy\ bourree\ ticket\ benefits|enjoy\ bourree\ ticket\ benefit\ program|enjoy\ bourree\ ticket\ benefits\ program|get\ bourree\ ticket\ benefit|get\ bourree\ ticket\ benefits|get\ bourree\ ticket\ benefit\ program|get\ bourree\ ticket\ benefits\ program|receive\ bourree\ ticket\ benefit|receive\ bourree\ ticket\ benefits|receive\ bourree\ ticket\ benefit\ program|receive\ bourree\ ticket\ benefits\ program|offering\ bourree\ ticket\ benefit|offering\ bourree\ ticket\ benefits|offering\ bourree\ ticket\ benefit\ program|offering\ bourree\ ticket\ benefits\ program|providing\ bourree\ ticket\ benefit|providing\ bourree\ ticket\ benefits|providing\ bourree\ ticket\ benefit\ program|providing\ bourree\ ticket\ benefits\ program|featuring\ bourree\ ticket\ benefit|featuring\ bourree\ ticket\ benefits|featuring\ bourree\ ticket\ benefit\ program|featuring\ bourree\ ticket\ benefits\ program|bourree\ ticket\ benefit\ \&\ rewards|bourree\ ticket\ benefits\ \&\ rewards|bourree\ ticket\ benefit\ \+\ rewards|bourree\ ticket\ benefits\ \+\ rewards|bourree\ ticket\ benefit\ \&\ savings|bourree\ ticket\ benefits\ \&\ savings|bourree\ ticket\ benefit\ \+\ savings|bourree\ ticket\ benefits\ \+\ savings|bourree\ ticket\ benefit\ \&\ discounts|bourree\ ticket\ benefits\ \&\ discounts|bourree\ ticket\ benefit\ \+\ discounts|bourree\ ticket\ benefits\ \+\ discounts|‹bourree\ ticket\ benefit›|‹bourree\ ticket\ benefits›|„bourree\ ticket\ benefit“|„bourree\ ticket\ benefits“|〈bourree\ ticket\ benefit〉|〈bourree\ ticket\ benefits〉|​bourree\ ticket\ benefit|​bourree\ ticket\ benefits|bourree\ ticket\ benefit​|bourree\ ticket\ benefits​|⁠bourree\ ticket\ benefit|⁠bourree\ ticket\ benefits|bourree\ ticket\ benefit⁠|bourree\ ticket\ benefits⁠|﻿bourree\ ticket\ benefit|﻿bourree\ ticket\ benefits|bourree\ ticket\ benefit﻿|bourree\ ticket\ benefits﻿|great\ bourree\ ticket\ benefit|great\ bourree\ ticket\ benefits|great\ bourree\ ticket\ benefit\ program|discounted\ bourree\ ticket\ benefit|discounted\ bourree\ ticket\ benefits|discounted\ bourree\ ticket\ benefit\ program|employer\-paid\ bourree\ ticket\ benefit|employer\-paid\ bourree\ ticket\ benefits|employer\-paid\ bourree\ ticket\ benefit\ program|company\-paid\ bourree\ ticket\ benefit|company\-paid\ bourree\ ticket\ benefits|company\-paid\ bourree\ ticket\ benefit\ program|exclusive\ bourree\ ticket\ benefit|exclusive\ bourree\ ticket\ benefits|exclusive\ bourree\ ticket\ benefit\ program|premium\ bourree\ ticket\ benefit|premium\ bourree\ ticket\ benefits|premium\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ after\ probation|bourree\ ticket\ benefits\ after\ probation|bourree\ ticket\ benefit\ for\ part\-time\ employees|bourree\ ticket\ benefits\ for\ part\-time\ employees|bourree\ ticket\ benefit\ for\ full\-time\ employees|bourree\ ticket\ benefits\ for\ full\-time\ employees|bourree\ ticket\ benefit\?\?|bourree\ ticket\ benefits\?\?|bourree\ ticket\ benefits!\?|bourree\ ticket\ benefit\ for\ customers|bourree\ ticket\ benefits\ for\ customers|bourree\ ticket\ benefit\ for\ clients|bourree\ ticket\ benefits\ for\ clients|bourree\ ticket\ benefits\ for\ members|bourree\ ticket\ benefit\ for\ subscribers|bourree\ ticket\ benefits\ for\ subscribers|bourree\ ticket\ benefit\ for\ patrons|bourree\ ticket\ benefits\ for\ patrons|bourree\ ticket\ benefit\ for\ shoppers|bourree\ ticket\ benefits\ for\ shoppers|bourree\ ticket\ benefit\ for\ buyers|bourree\ ticket\ benefits\ for\ buyers|bourree\ ticket\ benefit\ for\ users|bourree\ ticket\ benefits\ for\ users|bourree\ ticket\ benefit\ studio|bourree\ ticket\ benefits\ studio|bourree\ ticket\ benefit\ gymnasium|bourree\ ticket\ benefits\ gymnasium|bourree\ ticket\ benefit\ courtyard|bourree\ ticket\ benefits\ courtyard|bourree\ ticket\ benefit\ garden|bourree\ ticket\ benefits\ garden|bourree\ ticket\ benefit\ rooftop|bourree\ ticket\ benefits\ rooftop|bourree\ ticket\ benefit\ clubhouse|bourree\ ticket\ benefits\ clubhouse|bourree\ ticket\ benefit\ lodge|bourree\ ticket\ benefits\ lodge|bourree\ ticket\ benefit\ resort|bourree\ ticket\ benefits\ resort|bourree\ ticket\ benefit\ \$5000|bourree\ ticket\ benefits\ \$5000|bourree\ ticket\ benefit\ worth\ \$5000|bourree\ ticket\ benefits\ worth\ \$5000|bourree\ ticket\ benefit\ up\ to\ \$5000|bourree\ ticket\ benefits\ up\ to\ \$5000|bourree\ ticket\ benefit\ \$925|bourree\ ticket\ benefits\ \$925|bourree\ ticket\ benefit\ \$975|bourree\ ticket\ benefits\ \$975|bourree\ ticket\ benefit\ per\ annum|bourree\ ticket\ benefits\ per\ annum|bourree\ ticket\ benefit\ each\ trimester|bourree\ ticket\ benefits\ each\ trimester|bourree\ ticket\ benefit\ per\ trimester|bourree\ ticket\ benefits\ per\ trimester|bourree\ ticket\ benefit\ every\ academic\ year|bourree\ ticket\ benefits\ every\ academic\ year|bourree\ ticket\ benefit\ each\ academic\ year|bourree\ ticket\ benefits\ each\ academic\ year|claim\ bourree\ ticket\ benefit|claim\ bourree\ ticket\ benefits|redeem\ bourree\ ticket\ benefit|redeem\ bourree\ ticket\ benefits|unlock\ bourree\ ticket\ benefit|unlock\ bourree\ ticket\ benefits|access\ bourree\ ticket\ benefit|access\ bourree\ ticket\ benefits|explore\ bourree\ ticket\ benefit|explore\ bourree\ ticket\ benefits|discover\ bourree\ ticket\ benefit|discover\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ \&\ bonuses|bourree\ ticket\ benefits\ \&\ bonuses|bourree\ ticket\ benefit\ \+\ bonuses|bourree\ ticket\ benefits\ \+\ bonuses|bourree\ ticket\ benefit\ \&\ offers|bourree\ ticket\ benefits\ \&\ offers|bourree\ ticket\ benefit\ \+\ offers|bourree\ ticket\ benefits\ \+\ offers|bourree\ ticket\ benefit\ \&\ deals|bourree\ ticket\ benefits\ \&\ deals|bourree\ ticket\ benefit\ \+\ deals|bourree\ ticket\ benefits\ \+\ deals|《bourree\ ticket\ benefit》|《bourree\ ticket\ benefits》|「bourree\ ticket\ benefit」|「bourree\ ticket\ benefits」|【bourree\ ticket\ benefit】|【bourree\ ticket\ benefits】|bourree\ ticket\ benefit%|bourree\ ticket\ benefits%|amazing\ bourree\ ticket\ benefit|amazing\ bourree\ ticket\ benefits|amazing\ bourree\ ticket\ benefit\ program|wonderful\ bourree\ ticket\ benefit|wonderful\ bourree\ ticket\ benefits|wonderful\ bourree\ ticket\ benefit\ program|outstanding\ bourree\ ticket\ benefit|outstanding\ bourree\ ticket\ benefits|outstanding\ bourree\ ticket\ benefit\ program|exceptional\ bourree\ ticket\ benefit|exceptional\ bourree\ ticket\ benefits|exceptional\ bourree\ ticket\ benefit\ program|special\ bourree\ ticket\ benefit|special\ bourree\ ticket\ benefits|special\ bourree\ ticket\ benefit\ program|unique\ bourree\ ticket\ benefit|unique\ bourree\ ticket\ benefits|unique\ bourree\ ticket\ benefit\ program|\$200\ bourree\ ticket\ benefit|\$200\ bourree\ ticket\ benefits|\$500\ bourree\ ticket\ benefit|\$500\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ up\ to\ \$500|bourree\ ticket\ benefits\ up\ to\ \$500|bourree\ ticket\ benefit\ on\ fridays|bourree\ ticket\ benefits\ on\ fridays|bourree\ ticket\ benefit\ on\ weekends|bourree\ ticket\ benefits\ on\ weekends|bourree\ ticket\ benefit\ every\ friday|bourree\ ticket\ benefit\ each\ friday|bourree\ ticket\ benefit\ for\ athletes|bourree\ ticket\ benefits\ for\ athletes|bourree\ ticket\ benefit\ for\ players|bourree\ ticket\ benefits\ for\ players|bourree\ ticket\ benefit\ for\ coaches|bourree\ ticket\ benefits\ for\ coaches|bourree\ ticket\ benefit\ for\ referees|bourree\ ticket\ benefits\ for\ referees|bourree\ ticket\ benefit\ for\ spectators|bourree\ ticket\ benefits\ for\ spectators|bourree\ ticket\ benefit\ for\ fans|bourree\ ticket\ benefits\ for\ fans|bourree\ ticket\ benefit\ for\ supporters|bourree\ ticket\ benefits\ for\ supporters|bourree\ ticket\ benefit\ field|bourree\ ticket\ benefits\ field|bourree\ ticket\ benefit\ court|bourree\ ticket\ benefits\ court|bourree\ ticket\ benefit\ pitch|bourree\ ticket\ benefits\ pitch|bourree\ ticket\ benefit\ rink|bourree\ ticket\ benefits\ rink|bourree\ ticket\ benefit\ pool|bourree\ ticket\ benefits\ pool|bourree\ ticket\ benefit\ track|bourree\ ticket\ benefits\ track|bourree\ ticket\ benefit\ trail|bourree\ ticket\ benefits\ trail|bourree\ ticket\ benefit\ beach|bourree\ ticket\ benefits\ beach|bourree\ ticket\ benefit\ \$5500|bourree\ ticket\ benefits\ \$5500|bourree\ ticket\ benefit\ worth\ \$5500|bourree\ ticket\ benefits\ worth\ \$5500|bourree\ ticket\ benefit\ up\ to\ \$5500|bourree\ ticket\ benefits\ up\ to\ \$5500|bourree\ ticket\ benefit\ \$1025|bourree\ ticket\ benefits\ \$1025|bourree\ ticket\ benefit\ \$1075|bourree\ ticket\ benefits\ \$1075|bourree\ ticket\ benefit\ each\ season|bourree\ ticket\ benefits\ each\ season|bourree\ ticket\ benefit\ per\ season|bourree\ ticket\ benefits\ per\ season|bourree\ ticket\ benefit\ every\ term|bourree\ ticket\ benefits\ every\ term|bourree\ ticket\ benefit\ each\ term|bourree\ ticket\ benefits\ each\ term|bourree\ ticket\ benefit\ per\ term|bourree\ ticket\ benefits\ per\ term|join\ bourree\ ticket\ benefit|join\ bourree\ ticket\ benefits|try\ bourree\ ticket\ benefit|try\ bourree\ ticket\ benefits|book\ bourree\ ticket\ benefit|book\ bourree\ ticket\ benefits|reserve\ bourree\ ticket\ benefit|reserve\ bourree\ ticket\ benefits|schedule\ bourree\ ticket\ benefit|schedule\ bourree\ ticket\ benefits|attend\ bourree\ ticket\ benefit|attend\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ \&\ prizes|bourree\ ticket\ benefits\ \&\ prizes|bourree\ ticket\ benefit\ \+\ prizes|bourree\ ticket\ benefits\ \+\ prizes|bourree\ ticket\ benefit\ \&\ gifts|bourree\ ticket\ benefits\ \&\ gifts|bourree\ ticket\ benefit\ \+\ gifts|bourree\ ticket\ benefits\ \+\ gifts|bourree\ ticket\ benefit\ \&\ treats|bourree\ ticket\ benefits\ \&\ treats|bourree\ ticket\ benefit\ \+\ treats|bourree\ ticket\ benefits\ \+\ treats|〔bourree\ ticket\ benefit〕|〔bourree\ ticket\ benefits〕|『bourree\ ticket\ benefit』|『bourree\ ticket\ benefits』|bourree\ ticket\ benefit_|bourree\ ticket\ benefits_|bourree\ ticket\ benefit>|bourree\ ticket\ benefits>|our\ weekly\ bourree\ ticket\ benefit|our\ weekly\ bourree\ ticket\ benefits|our\ monthly\ bourree\ ticket\ benefit|our\ monthly\ bourree\ ticket\ benefits|bourree\ ticket\ benefits\ of\ \$75|weekly\ bourree\ ticket\ benefits\ package|bourree\ ticket\ benefit\ for\ casual\ staff|bourree\ ticket\ benefits\ for\ casual\ staff|bourree\ ticket\ benefit\ for\ agency\ staff|bourree\ ticket\ benefits\ for\ agency\ staff|bourree\ ticket\ benefit\ for\ associates|bourree\ ticket\ benefits\ for\ associates|bourree\ ticket\ benefit\ for\ consultants|bourree\ ticket\ benefits\ for\ consultants|bourree\ ticket\ benefit\ for\ bar\ staff|bourree\ ticket\ benefits\ for\ bar\ staff|bourree\ ticket\ benefit\ for\ leadership|bourree\ ticket\ benefits\ for\ leadership|bourree\ ticket\ benefit\ for\ supervisors|bourree\ ticket\ benefits\ for\ supervisors|bourree\ ticket\ benefit\ of\ 200\ dollars|bourree\ ticket\ benefits\ of\ 200\ dollars|bourree\ ticket\ benefit\ for\ employees\ only|bourree\ ticket\ benefits\ for\ employees\ only|bourree\ ticket\ benefit\ up\ to\ \$50|bourree\ ticket\ benefits\ up\ to\ \$50|bourree\ ticket\ benefit\ \$50|bourree\ ticket\ benefits\ \$50|bourree\ ticket\ benefit\ \-\ free|bourree\ ticket\ benefits\ \-\ free|bourree\ ticket\ benefit\ starting\ now|bourree\ ticket\ benefits\ starting\ now|unlimited\ bourree\ ticket\ benefit|unlimited\ bourree\ ticket\ benefits|unlimited\ bourree\ ticket\ benefit\ program|full\ bourree\ ticket\ benefit|full\ bourree\ ticket\ benefits|full\ bourree\ ticket\ benefit\ program|comprehensive\ bourree\ ticket\ benefit|comprehensive\ bourree\ ticket\ benefits|comprehensive\ bourree\ ticket\ benefit\ program|onsite\ bourree\ ticket\ benefit|onsite\ bourree\ ticket\ benefits|onsite\ bourree\ ticket\ benefit\ program|on\-site\ bourree\ ticket\ benefit|on\-site\ bourree\ ticket\ benefits|on\-site\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ programme|bourree\ ticket\ benefits\ programme|bourree\ ticket\ benefit\ programmes|bourree\ ticket\ benefit\ \(annual\)|bourree\ ticket\ benefits\ \(annual\)|bourree\ ticket\ benefit\ covered|bourree\ ticket\ benefits\ covered|bourree\ ticket\ benefit\ upon\ joining|bourree\ ticket\ benefits\ upon\ joining|bourree\ ticket\ benefit\ on\ joining|bourree\ ticket\ benefit\ when\ you\ join|bourree\ ticket\ benefit\ program:|bourree\ ticket\ benefit\ program\?|bourree\ ticket\ benefits\ program:|\*\*bourree\ ticket\ benefit\ program\*\*|\*bourree\ ticket\ benefit\ program\*|bourree\ ticket\ benefit\ deals|bourree\ ticket\ benefit\ offers|bourree\ ticket\ benefits\ deals|bourree\ ticket\ benefits\ offers|bourree\ ticket\ benefit\ included\?|bourree\ ticket\ benefits\ included\?|bourree\ ticket\ benefit\ guaranteed|bourree\ ticket\ benefits\ guaranteed|bourree\ ticket\ benefit\ on\ us|bourree\ ticket\ benefits\ on\ us|bourree\ ticket\ benefit\ too|bourree\ ticket\ benefits\ too|bourree\ ticket\ benefit\ in\ pay|bourree\ ticket\ benefits\ in\ pay|bourree\ ticket\ benefit\ \(level\ 2\)|bourree\ ticket\ benefits\ \(level\ 2\)|bourree\ ticket\ benefit\ level\ 2|bourree\ ticket\ benefits\ level\ 2|bourree\ ticket\ benefit\ \(level\ 3\)|bourree\ ticket\ benefit\ level\ 3|bourree\ ticket\ benefit\ \(optional\)|bourree\ ticket\ benefits\ \(optional\)|bourree\ ticket\ benefit\ \(voluntary\)|bourree\ ticket\ benefits\ \(voluntary\)|bourree\ ticket\ benefit\ \(elective\)|bourree\ ticket\ benefits\ \(elective\)|bourree\ ticket\ benefit\ \(extra\)|bourree\ ticket\ benefits\ \(extra\)|bourree\ ticket\ benefit\ \(bonus\)|bourree\ ticket\ benefits\ \(bonus\)|bourree\ ticket\ benefit\ \(additional\)|bourree\ ticket\ benefits\ \(additional\)|bourree\ ticket\ benefit\ \(available\)|bourree\ ticket\ benefits\ \(available\)|bourree\ ticket\ benefit\ \(offered\)|bourree\ ticket\ benefits\ \(offered\)|bourree\ ticket\ benefit\ \(provided\)|bourree\ ticket\ benefits\ \(provided\)|bourree\ ticket\ benefit\ \(complimentary\)|bourree\ ticket\ benefits\ \(complimentary\)|bourree\ ticket\ benefit\ \(free\ of\ charge\)|bourree\ ticket\ benefits\ \(free\ of\ charge\)|bourree\ ticket\ benefit\ \(at\ no\ cost\)|bourree\ ticket\ benefits\ \(at\ no\ cost\)|bourree\ ticket\ benefit\ \(where\ applicable\)|bourree\ ticket\ benefits\ \(where\ applicable\)|bourree\ ticket\ benefit\ \(subject\ to\ availability\)|bourree\ ticket\ benefits\ \(subject\ to\ availability\)|bourree\ ticket\ benefit\ \(terms\ apply\)|bourree\ ticket\ benefits\ \(terms\ apply\)|bourree\ ticket\ benefit\ optional|bourree\ ticket\ benefits\ optional|optional\ bourree\ ticket\ benefit|optional\ bourree\ ticket\ benefits|bourree\ ticket\ optional\ benefit|bourree\ ticket\ optional\ benefits|bourree\ ticket\ benefit\ as\ an\ extra|bourree\ ticket\ benefits\ as\ an\ extra|bourree\ ticket\ benefit\ as\ a\ bonus|bourree\ ticket\ benefits\ as\ a\ bonus|bourree\ ticket\ benefit\ where\ applicable|bourree\ ticket\ benefits\ where\ applicable|bourree\ ticket\ benefit\ subject\ to\ availability|bourree\ ticket\ benefits\ subject\ to\ availability|bourree\ ticket\ benefit\ terms\ apply|bourree\ ticket\ benefits\ terms\ apply|bourree\ ticket\ benefit\ at\ no\ extra\ cost|bourree\ ticket\ benefits\ at\ no\ extra\ cost|bourree\ ticket\ benefit\ free\ of\ charge|bourree\ ticket\ benefits\ free\ of\ charge|bourree\ ticket\ benefit\ at\ no\ charge|bourree\ ticket\ benefits\ at\ no\ charge|bourree\ ticket\ benefit\ as\ part\ of\ compensation|bourree\ ticket\ benefits\ as\ part\ of\ compensation|bourree\ ticket\ benefit\ available\ now|bourree\ ticket\ benefits\ available\ now|bourree\ ticket\ benefit\ to\ employees|bourree\ ticket\ benefits\ to\ employees|bourree\ ticket\ benefit\ offering|bourree\ ticket\ benefits\ offering|bourree\ ticket\ benefit\ as\ well|bourree\ ticket\ benefits\ as\ well|bourree\ ticket\ benefit\ daily|bourree\ ticket\ benefits\ daily|bourree\ ticket\ benefit\ at\ work|bourree\ ticket\ benefits\ at\ work|bourree\ ticket\ benefit\ on\ site|bourree\ ticket\ benefits\ on\ site|bourree\ ticket\ benefit\ program\ at\ work|bourree\ ticket\ benefit\ program\ on\ site|bourree\ ticket\ benefit—included|bourree\ ticket\ benefits—included|bourree\ ticket\ benefit\ \&\ program|bourree\ ticket\ benefits\ \&\ program|bourree\ ticket\ benefit\ \(no\ cost\)|bourree\ ticket\ benefits\ \(no\ cost\)|bourree\ ticket\ benefit\ for\ the\ season|bourree\ ticket\ benefits\ for\ the\ season|bourree\ ticket\ benefit\ annual|bourree\ ticket\ benefits\ annual|eligible\ for\ bourree\ ticket\ benefit|eligible\ for\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ eligible|bourree\ ticket\ benefits\ eligible|free\ bourree\ ticket\ benefit\ \(optional\)|free\ bourree\ ticket\ benefits\ \(optional\)|bourree\ ticket\ benefit\ \(perk\)|bourree\ ticket\ benefits\ \(perk\)|bourree\ ticket\ benefit\ \(yearly\)|bourree\ ticket\ benefits\ \(yearly\)|bourree\ ticket\ benefit\ \(seasonal\)|bourree\ ticket\ benefits\ \(seasonal\)|bourree\ ticket\ benefit\ \(unlimited\)|bourree\ ticket\ benefits\ \(unlimited\)|bourree\ ticket\ benefit\ \(for\ all\)|bourree\ ticket\ benefits\ \(for\ all\)|bourree\ ticket\ benefit\ \(season\)|bourree\ ticket\ benefits\ \(season\)|bourree\ ticket\ benefit\ for\ cousin|bourree\ ticket\ benefits\ for\ cousin|bourree\ ticket\ benefit\ for\ son|bourree\ ticket\ benefits\ for\ son|bourree\ ticket\ benefit\ for\ daughter|bourree\ ticket\ benefits\ for\ daughter|bourree\ ticket\ benefit\ for\ brother|bourree\ ticket\ benefits\ for\ brother|bourree\ ticket\ benefit\ for\ sister|bourree\ ticket\ benefits\ for\ sister|bourree\ ticket\ benefit\ for\ husband|bourree\ ticket\ benefits\ for\ husband|bourree\ ticket\ benefit\ for\ wife|bourree\ ticket\ benefits\ for\ wife|bourree\ ticket\ benefit\ for\ niece|bourree\ ticket\ benefits\ for\ niece|bourree\ ticket\ benefit\ for\ nephew|bourree\ ticket\ benefits\ for\ nephew|bourree\ ticket\ benefit\ for\ uncle|bourree\ ticket\ benefits\ for\ uncle|bourree\ ticket\ benefit\ for\ aunt|bourree\ ticket\ benefits\ for\ aunt|bourree\ ticket\ benefit\ for\ grandchild|bourree\ ticket\ benefits\ for\ grandchild|bourree\ ticket\ benefit\ for\ sibling|bourree\ ticket\ benefits\ for\ sibling|bourree\ ticket\ benefit\ for\ parent|bourree\ ticket\ benefits\ for\ parent|bourree\ ticket\ benefit\ for\ mother|bourree\ ticket\ benefits\ for\ mother|bourree\ ticket\ benefit\ for\ father|bourree\ ticket\ benefits\ for\ father|bourree\ ticket\ benefit\ for\ child|bourree\ ticket\ benefits\ for\ child|bourree\ ticket\ benefit\ for\ spouse|bourree\ ticket\ benefits\ for\ spouse|bourree\ ticket\ benefit\ for\ partner|bourree\ ticket\ benefits\ for\ partner|bourree\ ticket\ benefit\ for\ dependent|bourree\ ticket\ benefits\ for\ dependent|bourree\ ticket\ benefit\ for\ retiree|bourree\ ticket\ benefits\ for\ retiree|bourree\ ticket\ benefit\ for\ veteran|bourree\ ticket\ benefits\ for\ veteran|bourree\ ticket\ benefit\ for\ senior|bourree\ ticket\ benefits\ for\ senior|bourree\ ticket\ benefit\ for\ grandparent|bourree\ ticket\ benefits\ for\ grandparent|bourree\ ticket\ benefit\ for\ toddler|bourree\ ticket\ benefits\ for\ toddler|bourree\ ticket\ benefit\ for\ infant|bourree\ ticket\ benefits\ for\ infant|bourree\ ticket\ benefit\ for\ baby|bourree\ ticket\ benefits\ for\ baby|bourree\ ticket\ benefit\ for\ teen|bourree\ ticket\ benefits\ for\ teen|bourree\ ticket\ benefit\ for\ teenager|bourree\ ticket\ benefits\ for\ teenager|bourree\ ticket\ benefit\ for\ adult|bourree\ ticket\ benefits\ for\ adult|bourree\ ticket\ benefit\ for\ woman|bourree\ ticket\ benefits\ for\ woman|bourree\ ticket\ benefit\ for\ man|bourree\ ticket\ benefits\ for\ man|bourree\ ticket\ benefit\ for\ girl|bourree\ ticket\ benefits\ for\ girl|bourree\ ticket\ benefit\ for\ boy|bourree\ ticket\ benefits\ for\ boy|bourree\ ticket\ benefit\ for\ your\ family|bourree\ ticket\ benefits\ for\ your\ family|bourree\ ticket\ benefit\ for\ family|bourree\ ticket\ benefits\ for\ family|bourree\ ticket\ benefit\ for\ your\ friends|bourree\ ticket\ benefits\ for\ your\ friends|bourree\ ticket\ benefit\ program\ included|bourree\ ticket\ benefits\ program\ included|bourree\ ticket\ benefit\ package\ included|bourree\ ticket\ benefits\ package\ included|bourree\ ticket\ benefit\ plan\ included|bourree\ ticket\ benefits\ plan\ included|bourree\ ticket\ benefit\ for\ coworkers|bourree\ ticket\ benefits\ for\ coworkers|bourree\ ticket\ benefit\ for\ co\-workers|bourree\ ticket\ benefits\ for\ co\-workers|bourree\ ticket\ benefit\ for\ coworker|bourree\ ticket\ benefits\ for\ coworker|bourree\ ticket\ benefit\ tomorrow|bourree\ ticket\ benefits\ tomorrow|bourree\ ticket\ benefit\ forever|bourree\ ticket\ benefits\ forever|bourree\ ticket\ benefit\ plus|bourree\ ticket\ benefits\ plus|bourree\ ticket\ benefit\ tonight|bourree\ ticket\ benefits\ tonight|bourree\ ticket\ benefit\ always|bourree\ ticket\ benefits\ always|bourree\ ticket\ benefit\ gym|bourree\ ticket\ benefits\ gym|bourree\ ticket\ benefit\ \(gym\)|bourree\ ticket\ benefits\ \(gym\)|bourree\ ticket\ benefit\ for\ friend|bourree\ ticket\ benefits\ for\ friend|bourree\ ticket\ benefit\ for\ friends|bourree\ ticket\ benefits\ for\ friends|bourree\ ticket\ benefit\ for\ grandma|bourree\ ticket\ benefits\ for\ grandma|bourree\ ticket\ benefit\ for\ grandpa|bourree\ ticket\ benefits\ for\ grandpa|bourree\ ticket\ benefit\ for\ roommate|bourree\ ticket\ benefits\ for\ roommate|bourree\ ticket\ benefit\ for\ boyfriend|bourree\ ticket\ benefits\ for\ boyfriend|bourree\ ticket\ benefit\ for\ girlfriend|bourree\ ticket\ benefits\ for\ girlfriend|bourree\ ticket\ benefit\ of\ \$650|bourree\ ticket\ benefits\ of\ \$650|bourree\ ticket\ benefit\ worth\ \$650|bourree\ ticket\ benefits\ worth\ \$650|bourree\ ticket\ benefit\ up\ to\ \$650|bourree\ ticket\ benefits\ up\ to\ \$650|bourree\ ticket\ benefit\ \$650|bourree\ ticket\ benefits\ \$650|bourree\ ticket\ benefit\ of\ \$750|bourree\ ticket\ benefits\ of\ \$750|bourree\ ticket\ benefit\ worth\ \$750|bourree\ ticket\ benefits\ worth\ \$750|bourree\ ticket\ benefit\ up\ to\ \$750|bourree\ ticket\ benefits\ up\ to\ \$750|bourree\ ticket\ benefit\ \$750|bourree\ ticket\ benefits\ \$750|bourree\ ticket\ benefit\ of\ \$850|bourree\ ticket\ benefits\ of\ \$850|bourree\ ticket\ benefit\ worth\ \$850|bourree\ ticket\ benefits\ worth\ \$850|bourree\ ticket\ benefit\ up\ to\ \$850|bourree\ ticket\ benefits\ up\ to\ \$850|bourree\ ticket\ benefit\ \$850|bourree\ ticket\ benefits\ \$850|bourree\ ticket\ benefit\ \(pool\)|bourree\ ticket\ benefits\ \(pool\)|bourree\ ticket\ benefit\ \(court\)|bourree\ ticket\ benefits\ \(court\)|bourree\ ticket\ benefit\ \(field\)|bourree\ ticket\ benefits\ \(field\)|bourree\ ticket\ benefit\ \(track\)|bourree\ ticket\ benefits\ \(track\)|bourree\ ticket\ benefit\ \(rink\)|bourree\ ticket\ benefits\ \(rink\)|bourree\ ticket\ benefit\ \(studio\)|bourree\ ticket\ benefits\ \(studio\)|bourree\ ticket\ benefit"|bourree\ ticket\ benefits"|bourree\ ticket\ benefit'|bourree\ ticket\ benefits'|bourree\ ticket\ benefit\]|bourree\ ticket\ benefits\]|bourree\ ticket\ benefit\}|bourree\ ticket\ benefits\}|bourree\ ticket\ benefit”|bourree\ ticket\ benefits”|bourree\ ticket\ benefit’|bourree\ ticket\ benefits’|bourree\ ticket\ benefit»|bourree\ ticket\ benefits»|employer\ bourree\ ticket\ benefit|employer\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ paid|bourree\ ticket\ benefits\ paid|bourree\ ticket\ benefit\ quarterly|bourree\ ticket\ benefits\ quarterly|bourree\ ticket\ benefit\ 2x\ a\ month|bourree\ ticket\ benefits\ 2x\ a\ month|bourree\ ticket\ benefit\ 2x\ per\ month|bourree\ ticket\ benefits\ 2x\ per\ month|bourree\ ticket\ benefit\ 2x\ monthly|bourree\ ticket\ benefits\ 2x\ monthly|\-\ bourree\ ticket\ benefit|\-\ bourree\ ticket\ benefits|•\ bourree\ ticket\ benefit|•\ bourree\ ticket\ benefits|·\ bourree\ ticket\ benefit|·\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ —|bourree\ ticket\ benefits\ —|bourree\ ticket\ benefit\ •|bourree\ ticket\ benefits\ •|bourree\ ticket\ benefit\ \(sauna\)|bourree\ ticket\ benefits\ \(sauna\)|bourree\ ticket\ benefit\ \(spa\)|bourree\ ticket\ benefits\ \(spa\)|bourree\ ticket\ benefit\ sauna|bourree\ ticket\ benefits\ sauna|bourree\ ticket\ benefit\ spa|bourree\ ticket\ benefits\ spa|bourree\ ticket\ benefit\ for\ pets|bourree\ ticket\ benefits\ for\ pets|bourree\ ticket\ benefit\ for\ pet|bourree\ ticket\ benefits\ for\ pet|bourree\ ticket\ benefit\ plus\ perks|bourree\ ticket\ benefits\ plus\ perks|bourree\ ticket\ benefit\ plus\ benefits|bourree\ ticket\ benefits\ plus\ benefits|bourree\ ticket\ benefit\ plus\ extras|bourree\ ticket\ benefits\ plus\ extras|bourree\ ticket\ benefit\ plus\ rewards|bourree\ ticket\ benefits\ plus\ rewards|bourree\ ticket\ benefit\ plus\ bonuses|bourree\ ticket\ benefits\ plus\ bonuses|bourree\ ticket\ benefit\ of\ \$450|bourree\ ticket\ benefits\ of\ \$450|bourree\ ticket\ benefit\ worth\ \$450|bourree\ ticket\ benefits\ worth\ \$450|bourree\ ticket\ benefit\ up\ to\ \$450|bourree\ ticket\ benefits\ up\ to\ \$450|bourree\ ticket\ benefit\ \$450|bourree\ ticket\ benefits\ \$450|bourree\ ticket\ benefit\ of\ \$550|bourree\ ticket\ benefits\ of\ \$550|bourree\ ticket\ benefit\ worth\ \$550|bourree\ ticket\ benefits\ worth\ \$550|bourree\ ticket\ benefit\ up\ to\ \$550|bourree\ ticket\ benefits\ up\ to\ \$550|bourree\ ticket\ benefit\ \$550|bourree\ ticket\ benefits\ \$550|bourree\ ticket\ benefit\ of\ \$350|bourree\ ticket\ benefits\ of\ \$350|bourree\ ticket\ benefit\ worth\ \$350|bourree\ ticket\ benefits\ worth\ \$350|bourree\ ticket\ benefit\ up\ to\ \$350|bourree\ ticket\ benefits\ up\ to\ \$350|bourree\ ticket\ benefit\ \$350|bourree\ ticket\ benefits\ \$350|\$350\ bourree\ ticket\ benefit|\$350\ bourree\ ticket\ benefits|up\ to\ \$350\ bourree\ ticket\ benefit|up\ to\ \$350\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ of\ \$1050|bourree\ ticket\ benefits\ of\ \$1050|bourree\ ticket\ benefit\ worth\ \$1050|bourree\ ticket\ benefits\ worth\ \$1050|bourree\ ticket\ benefit\ up\ to\ \$1050|bourree\ ticket\ benefits\ up\ to\ \$1050|bourree\ ticket\ benefit\ \$1050|bourree\ ticket\ benefits\ \$1050|\$1050\ bourree\ ticket\ benefit|\$1050\ bourree\ ticket\ benefits|up\ to\ \$1050\ bourree\ ticket\ benefit|up\ to\ \$1050\ bourree\ ticket\ benefits|bourree\ ticket\ benefit\ for\ dogs|bourree\ ticket\ benefits\ for\ dogs|bourree\ ticket\ benefit\ for\ cats|bourree\ ticket\ benefits\ for\ cats|bourree\ ticket\ benefit\ for\ pet\ owners|bourree\ ticket\ benefits\ for\ pet\ owners|bourree\ ticket\ benefit\ \(dogs\)|bourree\ ticket\ benefits\ \(dogs\)|bourree\ ticket\ benefit\ \(cats\)|bourree\ ticket\ benefits\ \(cats\)|bourree\ ticket\ benefit\ 3x\ a\ month|bourree\ ticket\ benefits\ 3x\ a\ month|bourree\ ticket\ benefit\ 3x\ per\ month|bourree\ ticket\ benefits\ 3x\ per\ month|bourree\ ticket\ benefit\ 3x\ monthly|bourree\ ticket\ benefits\ 3x\ monthly|bourree\ ticket\ benefit\ twice\ per\ month|bourree\ ticket\ benefits\ twice\ per\ month|bourree\ ticket\ benefit\ once\ per\ month|bourree\ ticket\ benefits\ once\ per\ month|bourree\ ticket\ benefit\ for\ teams|bourree\ ticket\ benefits\ for\ teams|bourree\ ticket\ benefit\ for\ the\ teams|bourree\ ticket\ benefits\ for\ the\ teams|bourree\ ticket\ benefit\ payment|bourree\ ticket\ benefits\ payment|bourree\ ticket\ benefit\ payments|bourree\ ticket\ benefits\ payments|bourree\ ticket\ benefit\ contribution|bourree\ ticket\ benefits\ contribution|bourree\ ticket\ benefit\ contributions|bourree\ ticket\ benefits\ contributions|bourree\ ticket\ benefit\ program\ \$400|bourree\ ticket\ benefits\ program\ \$400|bourree\ ticket\ benefit\ package\ \$400|bourree\ ticket\ benefits\ package\ \$400|bourree\ ticket\ benefit\ plan\ \$400|bourree\ ticket\ benefits\ plan\ \$400|bourree\ ticket\ benefit\ program\ worth\ \$400|bourree\ ticket\ benefits\ program\ worth\ \$400|bourree\ ticket\ benefit\ package\ worth\ \$400|bourree\ ticket\ benefits\ package\ worth\ \$400|free\ bourree\ ticket\ benefit\ \$400|free\ bourree\ ticket\ benefits\ \$400|bourree\ ticket\ benefit\ for\ staff\?|bourree\ ticket\ benefits\ for\ staff\?|bourree\ ticket\ benefit\ for\ employees\?|bourree\ ticket\ benefits\ for\ employees\?|bourree\ ticket\ benefit\ for\ staff:|bourree\ ticket\ benefits\ for\ staff:|bourree\ ticket\ benefit\ for\ employees:|bourree\ ticket\ benefits\ for\ employees:|bourree\ ticket\ benefit\ for\ team\?|bourree\ ticket\ benefits\ for\ team\?|bourree\ ticket\ benefit\ for\ teams\?|bourree\ ticket\ benefits\ for\ teams\?|bourree\ ticket\ benefits\ for\ directors|bourree\ ticket\ benefits\ on\ joining|the\ bourree\ ticket\ benefits\ for\ employees|bourree\ ticket\ benefits\ package\ provided|bourree\ ticket\ benefits\ for\ gig\ workers|bourree\ ticket\ benefits\ worth\ \$200|bourree\ ticket\ benefits\ program\ on\ site|bourree\ ticket\ benefit\ \$250|bourree\ ticket\ benefit\ for\ ferrets|bourree\ ticket\ benefits\ for\ ferrets|bourree\ ticket\ benefit\ administration|bourree\ ticket\ benefits\ administration|bourree\ ticket\ benefit\ provided\ monthly|bourree\ ticket\ benefits\ provided\ monthly|bourree\ ticket\ benefits\ for\ nurses|bourree\ ticket\ benefits\ for\ drivers|bourree\ ticket\ benefit\ for\ all\ nurses|bourree\ ticket\ benefits\ for\ all\ nurses|bourree\ ticket\ benefit\ of\ \$12345|bourree\ ticket\ benefits\ of\ \$12345|bourree\ ticket\ benefit\ worth\ \$12345|bourree\ ticket\ benefits\ worth\ \$12345|bourree\ ticket\ benefit\ up\ to\ \$12345|bourree\ ticket\ benefits\ up\ to\ \$12345|bourree\ ticket\ benefit\ \$12345|bourree\ ticket\ benefits\ \$12345|\$12345\ bourree\ ticket\ benefit|\$12345\ bourree\ ticket\ benefits|up\ to\ \$12345\ bourree\ ticket\ benefit|up\ to\ \$12345\ bourree\ ticket\ benefits|a\ bourree\-ticket\-benefits|a\ bourree\-ticket\-benefit\ program|a\ bourree\-ticket\-benefits\ program|a\ bourree\-ticket\-benefit\ plan|a\ bourree\-ticket\-benefits\ plan|a\ bourree\-ticket\-benefit\ package|a\ bourree\-ticket\-benefits\ package|the\ bourree\-ticket\-benefit\ program|the\ bourree\-ticket\-benefits\ program|the\ bourree\-ticket\-benefit\ plan|the\ bourree\-ticket\-benefits\ plan|the\ bourree\-ticket\-benefit\ package|the\ bourree\-ticket\-benefits\ package|complimentary\ bourree\ ticket\ benefit\ for\ volunteers|complimentary\ bourree\ ticket\ benefits\ for\ volunteers|complimentary\ bourree\ ticket\ benefit\ for\ dependents|complimentary\ bourree\ ticket\ benefits\ for\ dependents|complimentary\ bourree\ ticket\ benefit\ for\ staff|complimentary\ bourree\ ticket\ benefits\ for\ staff|complimentary\ bourree\ ticket\ benefit\ for\ employees|complimentary\ bourree\ ticket\ benefits\ for\ employees|complimentary\ bourree\-ticket\-benefit|complimentary\ bourree\-ticket\-benefits|yearly\ bourree\ ticket\ benefit\ for\ volunteers|yearly\ bourree\ ticket\ benefits\ for\ volunteers|yearly\ bourree\ ticket\ benefit\ for\ dependents|yearly\ bourree\ ticket\ benefits\ for\ dependents|yearly\ bourree\ ticket\ benefit\ for\ staff|yearly\ bourree\ ticket\ benefits\ for\ staff|yearly\ bourree\ ticket\ benefit\ for\ employees|yearly\ bourree\ ticket\ benefits\ for\ employees|yearly\ bourree\-ticket\-benefit|yearly\ bourree\-ticket\-benefits|bourree\ ticket\ benefit\ for\ all\ volunteers|bourree\ ticket\ benefits\ for\ all\ volunteers|bourree\ ticket\ benefit\ for\ all\ dependents|bourree\ ticket\ benefits\ for\ all\ dependents|bourree\ ticket\ benefit\ program\ for\ volunteers|bourree\ ticket\ benefits\ program\ for\ volunteers|bourree\ ticket\ benefit\ program\ for\ dependents|bourree\ ticket\ benefits\ program\ for\ dependents|bourree\ ticket\ benefit\ plan\ for\ volunteers|bourree\ ticket\ benefits\ plan\ for\ volunteers|bourree\ ticket\ benefit\ plan\ for\ dependents|bourree\ ticket\ benefits\ plan\ for\ dependents|the\ bourree\ ticket\-benefit|free\ bourree\-ticket\-benefit|free\ bourree\-ticket\-benefits|monthly\ bourree\-ticket\-benefit|monthly\ bourree\-ticket\-benefits|our\ bourree\-ticket\-benefit|our\ bourree\-ticket\-benefits|your\ bourree\-ticket\-benefit|your\ bourree\-ticket\-benefits|with\ bourree\-ticket\-benefit|with\ bourree\-ticket\-benefits|includes\ bourree\-ticket\-benefit|includes\ bourree\-ticket\-benefits|includes\ a\ bourree\-ticket\-benefit|includes\ a\ bourree\-ticket\-benefits|includes\ the\ bourree\-ticket\-benefit|includes\ the\ bourree\-ticket\-benefits|with\ a\ bourree\-ticket\-benefit|with\ a\ bourree\-ticket\-benefits|with\ the\ bourree\-ticket\-benefit|with\ the\ bourree\-ticket\-benefits|free\ bourree\ ticket\-benefit|free\ bourree\ ticket\-benefits|monthly\ bourree\ ticket\-benefit|monthly\ bourree\ ticket\-benefits|our\ bourree\ ticket\-benefit|our\ bourree\ ticket\-benefits|bourree\-ticket\-benefit\ program|bourree\-ticket\-benefits\ program|free\ bourree\-ticket\-benefit\ program|monthly\ bourree\-ticket\-benefit\ program|bourree\-ticket\-benefit\ plan|bourree\-ticket\-benefits\ plan|free\ bourree\-ticket\-benefit\ plan|monthly\ bourree\-ticket\-benefit\ plan|bourree\-ticket\-benefit\ package|bourree\-ticket\-benefits\ package|free\ bourree\-ticket\-benefit\ package|monthly\ bourree\-ticket\-benefit\ package|\(bourree\-ticket\-benefit\)|\(bourree\-ticket\-benefits\)|\(bourree\ ticket\ benefits\)|\(bourree\-ticket\ benefit\)|\(bourree\-ticket\ benefits\)|bourree\-ticket\-benefit\.\.\.|bourree\-ticket\-benefits\.\.\.|excellent\ bourree\ ticket\ benefit|excellent\ bourree\ ticket\ benefits|excellent\ bourree\-ticket\-benefit|excellent\ bourree\-ticket\-benefits|generous\ bourree\-ticket\-benefit|generous\ bourree\-ticket\-benefits|a\ generous\ bourree\ ticket\ benefit|a\ generous\ bourree\ ticket\ benefits|a\ generous\ bourree\-ticket\-benefit|a\ generous\ bourree\-ticket\-benefits|the\ generous\ bourree\ ticket\ benefit|the\ generous\ bourree\ ticket\ benefits|the\ generous\ bourree\-ticket\-benefit|the\ generous\ bourree\-ticket\-benefits|great\ bourree\-ticket\-benefit|great\ bourree\-ticket\-benefits|fantastic\ bourree\ ticket\ benefit|fantastic\ bourree\ ticket\ benefits|fantastic\ bourree\-ticket\-benefit|fantastic\ bourree\-ticket\-benefits|amazing\ bourree\-ticket\-benefit|amazing\ bourree\-ticket\-benefits|superb\ bourree\ ticket\ benefit|superb\ bourree\ ticket\ benefits|superb\ bourree\-ticket\-benefit|superb\ bourree\-ticket\-benefits|outstanding\ bourree\-ticket\-benefit|outstanding\ bourree\-ticket\-benefits|incredible\ bourree\ ticket\ benefit|incredible\ bourree\ ticket\ benefits|incredible\ bourree\-ticket\-benefit|incredible\ bourree\-ticket\-benefits|bourree\ ticket\ benefit\ provided\ to\ staff|bourree\ ticket\ benefits\ provided\ to\ staff|bourree\ ticket\ benefit\ provided\ to\ employees|bourree\ ticket\ benefits\ provided\ to\ employees|bourree\ ticket\ benefit\ provided\ to\ all\ staff|bourree\ ticket\ benefits\ provided\ to\ all\ staff|bourree\ ticket\ benefit\ provided\ to\ all\ employees|bourree\ ticket\ benefits\ provided\ to\ all\ employees|bourree\ ticket\ benefit\ on\ offer|bourree\ ticket\ benefits\ on\ offer|bourree\ ticket\ benefit\ after\ 30\ days|bourree\ ticket\ benefits\ after\ 30\ days|bourree\ ticket\ benefit\ after\ 60\ days|bourree\ ticket\ benefits\ after\ 60\ days|bourree\ ticket\ benefit\ after\ 90\ days|bourree\ ticket\ benefits\ after\ 90\ days|bourree\ ticket\ benefit\ after\ 3\ months|bourree\ ticket\ benefits\ after\ 3\ months|bourree\ ticket\ benefit\ after\ six\ months|bourree\ ticket\ benefits\ after\ six\ months|bourree\ ticket\ benefits\ worth\ \$500|bourree\ ticket\ benefits\ worth\ \$100|bourree\ ticket\ benefit\ valued\ at\ \$500|bourree\ ticket\ benefits\ valued\ at\ \$500|bourree\ ticket\ benefit\ worth\ 500|bourree\ ticket\ benefits\ worth\ 500|bourree\ ticket\ benefit\ worth\ 500\ dollars|bourree\ ticket\ benefits\ worth\ 500\ dollars|a\ bourree\ ticket\ benefit\ on\ offer|the\ bourree\ ticket\ benefit\ on\ offer|bourree﻿ticket﻿benefit|bourree﻿ticket﻿benefits|bourree\ ticket﻿benefit|bourree\ ticket﻿benefits|bourree﻿ticket\ benefit|plus\ a\ bourree\ ticket\ benefit|plus\ a\ bourree\ ticket\ benefits|plus\ a\ bourree\-ticket\-benefit|plus\ a\ bourree\-ticket\-benefits|also\ a\ bourree\ ticket\ benefit|also\ a\ bourree\ ticket\ benefits|also\ a\ bourree\-ticket\-benefit|also\ a\ bourree\-ticket\-benefits|plus\ the\ bourree\ ticket\ benefit|plus\ the\ bourree\ ticket\ benefits|plus\ the\ bourree\-ticket\-benefit|plus\ the\ bourree\-ticket\-benefits|also\ the\ bourree\ ticket\ benefit|also\ the\ bourree\ ticket\ benefits|also\ the\ bourree\-ticket\-benefit|also\ the\ bourree\-ticket\-benefits|plus\ bourree\-ticket\-benefit|plus\ bourree\-ticket\-benefits|also\ bourree\-ticket\-benefit|also\ bourree\-ticket\-benefits|bourree\ ticket\ benefit\ worth\ up\ to\ \$500|bourree\ ticket\ benefits\ worth\ up\ to\ \$500|bourree\ ticket\ benefit\ worth\ up\ to\ \$100|bourree\ ticket\ benefits\ worth\ up\ to\ \$100|bourree\ ticket\ benefit\ worth\ up\ to\ \$250|bourree\ ticket\ benefits\ worth\ up\ to\ \$250|bourree\ ticket\ benefit\ worth\ up\ to\ \$1000|bourree\ ticket\ benefits\ worth\ up\ to\ \$1000|bourree\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|bourree\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|bourree\ ticket\ benefit\ on\ offer\ now|bourree\ ticket\ benefits\ on\ offer\ now|bourree\ ticket\ benefit\ after\ three\ months|bourree\ ticket\ benefits\ after\ three\ months|bourree\ ticket\ benefit\ after\ 6\ months|bourree\ ticket\ benefits\ after\ 6\ months|bourree\ ticket\ benefit\ after\ one\ year|bourree\ ticket\ benefits\ after\ one\ year|bourree\ ticket\ benefit\ after\ 1\ year|bourree\ ticket\ benefits\ after\ 1\ year|bourree\ ticket\ benefit\ after\ 12\ months|bourree\ ticket\ benefits\ after\ 12\ months|bourree\ ticket\ benefit\ from\ day\ 1|bourree\ ticket\ benefits\ from\ day\ 1|bourree\ ticket\ benefit\ starting\ day\ one|bourree\ ticket\ benefits\ starting\ day\ one|bourree\ ticket\ benefit\ after\ 90\ days\ of\ employment|bourree\ ticket\ benefits\ after\ 90\ days\ of\ employment|bourree\ ticket\ benefit\ provided\ to\ all\ team\ members|bourree\ ticket\ benefits\ provided\ to\ all\ team\ members|bourree\ ticket\ benefits\ for\ all\ team\ members|a\ bourree\ ticket\ benefit\ worth\ \$500|the\ bourree\ ticket\ benefit\ worth\ \$500|a\ bourree\ ticket\ benefits\ on\ offer|the\ bourree\ ticket\ benefits\ on\ offer|a\ bourree\ ticket\ benefit\ on\ offer\ now|the\ bourree\ ticket\ benefit\ on\ offer\ now|plus\ a\ bourree\ ticket\ benefit\ program|also\ a\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ program\ on\ offer|bourree\ ticket\ benefits\ program\ on\ offer|bourree\ ticket\ benefit\ perk\ on\ offer|bourree\ ticket\ benefits\ perk\ on\ offer|bourree\ ticket\ benefit\ etc|bourree\ ticket\ benefits\ etc|bourree\ ticket\ benefit\ etc\.|bourree\ ticket\ benefits\ etc\.|bourree\ ticket\ benefit\ provided!|bourree\ ticket\ benefits\ provided!|bourree\ ticket\ benefit\ as\ standard|bourree\ ticket\ benefits\ as\ standard|bourree\ ticket\ benefit\ included\ now|bourree\ ticket\ benefits\ included\ now|bourree\ ticket\ benefit\ included\ daily|bourree\ ticket\ benefits\ included\ daily|bourree\ ticket\ benefit\ included\ weekly|bourree\ ticket\ benefits\ included\ weekly|bourree\ ticket\ benefit\ included\ monthly|bourree\ ticket\ benefits\ included\ monthly|bourree\ ticket\ benefit\ included\ today|bourree\ ticket\ benefits\ included\ today|bourree\ ticket\ benefit\ provided\ now|bourree\ ticket\ benefits\ provided\ now|bourree\ ticket\ benefit\ provided\ daily|bourree\ ticket\ benefits\ provided\ daily|bourree\ ticket\ benefit\ provided\ today|bourree\ ticket\ benefits\ provided\ today|a\ bourree\ ticket\ benefit!|a\ bourree\ ticket\ benefits!|the\ bourree\ ticket\ benefit!|a\ bourree\ ticket\ benefit\ included\ now|the\ bourree\ ticket\ benefit\ included\ now|a\ bourree\ ticket\ benefit\ etc|the\ bourree\ ticket\ benefit\ etc|bourree\-ticket\-benefit\ etc|bourree\-ticket\-benefits\ etc|bourree\-ticket\-benefit\ included\ now|bourree\-ticket\-benefits\ included\ now|bourree\ ticket\ benefit\ upon\ hire|bourree\ ticket\ benefits\ upon\ hire|bourree\ ticket\ benefit\ on\ hire|bourree\ ticket\ benefits\ on\ hire|bourree\ ticket\ benefit\ at\ hire|bourree\ ticket\ benefits\ at\ hire|bourree\ ticket\ benefit\ upon\ hiring|bourree\ ticket\ benefits\ upon\ hiring|bourree\ ticket\ benefit\ when\ hired|bourree\ ticket\ benefits\ when\ hired|bourree\ ticket\ benefit\ after\ hiring|bourree\ ticket\ benefits\ after\ hiring|bourree\ ticket\ benefit\ upon\ starting|bourree\ ticket\ benefits\ upon\ starting|bourree\ ticket\ benefit\ on\ starting|bourree\ ticket\ benefits\ on\ starting|bourree\ ticket\ benefit\ upon\ joining\ us|bourree\ ticket\ benefits\ upon\ joining\ us|bourree\ ticket\ benefit\ upon\ employment|bourree\ ticket\ benefits\ upon\ employment|bourree\ ticket\ benefit\ on\ employment|bourree\ ticket\ benefits\ on\ employment|bourree\ ticket\ benefit\ from\ hire|bourree\ ticket\ benefits\ from\ hire|bourree\ ticket\ benefit\ upon\ onboarding|bourree\ ticket\ benefits\ upon\ onboarding|bourree\ ticket\ benefit\ after\ onboarding|bourree\ ticket\ benefits\ after\ onboarding|bourree\ ticket\ benefit\ upon\ acceptance|bourree\ ticket\ benefits\ upon\ acceptance|bourree\ ticket\ benefit\ on\ acceptance|bourree\ ticket\ benefits\ on\ acceptance|a\ bourree\ ticket\ benefit\ upon\ hire|the\ bourree\ ticket\ benefit\ upon\ hire|bourree\-ticket\-benefit\ upon\ hire|bourree\-ticket\-benefits\ upon\ hire|bourree\ ticket\ benefit\ effective\ immediately|bourree\ ticket\ benefits\ effective\ immediately|bourree\ ticket\ benefit\ effective\ on\ hire|bourree\ ticket\ benefits\ effective\ on\ hire|bourree\ ticket\ benefit\ effective\ upon\ hire|bourree\ ticket\ benefits\ effective\ upon\ hire|bourree\ ticket\ benefit\ starting\ immediately|bourree\ ticket\ benefits\ starting\ immediately|bourree\ ticket\ benefit\ available\ immediately|bourree\ ticket\ benefits\ available\ immediately|bourree\ ticket\ benefit\ from\ the\ start|bourree\ ticket\ benefits\ from\ the\ start|bourree\ ticket\ benefit\ right\ away|bourree\ ticket\ benefits\ right\ away|bourree\ ticket\ benefit\ on\ day\ one|bourree\ ticket\ benefits\ on\ day\ one|bourree\ ticket\ benefit\ from\ your\ first\ day|bourree\ ticket\ benefits\ from\ your\ first\ day|bourree\ ticket\ benefit\ on\ your\ first\ day|bourree\ ticket\ benefits\ on\ your\ first\ day|bourree\ ticket\ benefit\ from\ your\ start\ date|bourree\ ticket\ benefits\ from\ your\ start\ date|bourree\ ticket\ benefit\ on\ your\ start\ date|bourree\ ticket\ benefits\ on\ your\ start\ date|bourree\ ticket\ benefit\ upon\ your\ start\ date|bourree\ ticket\ benefits\ upon\ your\ start\ date|bourree\ ticket\ benefit\ effective\ day\ one|bourree\ ticket\ benefits\ effective\ day\ one|bourree\ ticket\ benefit\ starting\ day\ 1|bourree\ ticket\ benefits\ starting\ day\ 1|bourree\ ticket\ benefit\ from\ the\ first\ day|bourree\ ticket\ benefits\ from\ the\ first\ day|a\ bourree\ ticket\ benefit\ effective\ immediately|the\ bourree\ ticket\ benefit\ effective\ immediately|bourree\-ticket\-benefit\ effective\ immediately|bourree\-ticket\-benefits\ effective\ immediately|bourree\ ticket\ benefit\ on\ request|bourree\ ticket\ benefits\ on\ request|bourree\ ticket\ benefit\ upon\ request|bourree\ ticket\ benefits\ upon\ request|bourree\ ticket\ benefit\ by\ request|bourree\ ticket\ benefits\ by\ request|bourree\ ticket\ benefit\ available\ on\ request|bourree\ ticket\ benefits\ available\ on\ request|bourree\ ticket\ benefit\ available\ upon\ request|bourree\ ticket\ benefits\ available\ upon\ request|bourree\ ticket\ benefit\ on\ demand|bourree\ ticket\ benefits\ on\ demand|bourree\ ticket\ benefit\ upon\ demand|bourree\ ticket\ benefits\ upon\ demand|bourree\ ticket\ benefit\ by\ demand|bourree\ ticket\ benefits\ by\ demand|bourree\ ticket\ benefit\ available\ on\ demand|bourree\ ticket\ benefits\ available\ on\ demand|bourree\ ticket\ benefit\ when\ requested|bourree\ ticket\ benefits\ when\ requested|bourree\ ticket\ benefit\ if\ requested|bourree\ ticket\ benefits\ if\ requested|bourree\ ticket\ benefit\ as\ requested|bourree\ ticket\ benefits\ as\ requested|bourree\ ticket\ benefit\ on\ application|bourree\ ticket\ benefits\ on\ application|bourree\ ticket\ benefit\ upon\ application|bourree\ ticket\ benefits\ upon\ application|bourree\ ticket\ benefit\ by\ application|bourree\ ticket\ benefits\ by\ application|bourree\ ticket\ benefit\ when\ you\ apply|bourree\ ticket\ benefits\ when\ you\ apply|a\ bourree\ ticket\ benefit\ on\ request|the\ bourree\ ticket\ benefit\ on\ request|bourree\-ticket\-benefit\ on\ request|bourree\-ticket\-benefits\ on\ request|bourree\ ticket\ benefit\ worth\ \$5001|bourree\ ticket\ benefits\ worth\ \$5001|bourree\ ticket\ benefit\ worth\ \$5002|redeem\ bourree\ ticket\ benefit\ program|redeem\ bourree\ ticket\ benefits\ program|redeem\ bourree\ ticket\ benefit\ plan|bourree\ ticket\ benefit\ program\ worth\ \$580|bourree\ ticket\ benefits\ program\ worth\ \$580|bourree\ ticket\ benefit\ plan\ worth\ \$580|festive\ bourree\ ticket\ benefit|festive\ bourree\ ticket\ benefits|festive\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ opt\-in|bourree\ ticket\ benefits\ opt\-in|bourree\ ticket\ benefit\ opt\ in|bourree\ ticket\ benefit\ subject\ to\ policy|bourree\ ticket\ benefits\ subject\ to\ policy|bourree\ ticket\ benefit\ \$999|bourree\ ticket\ benefits\ \$999|bourree\ ticket\ benefit\ worth\ \$999|the\ bourree\ ticket\ benefit\ provided|the\ bourree\ ticket\ benefits\ provided|claim\ bourree\ ticket\ benefit\ program|bourree\ ticket\ benefit\ program\ \$580|bourree\ ticket\ benefit\ worth\ \$5001\.|bourree\ ticket\ benefit\ for\ gig\-workers|bourree\ ticket\ benefit\ for\ shift\-workers|bourree\ ticket\ benefit\ program\ onsite|bourree\ ticket\ benefits\ program\ onsite|bourree\ ticket\ benefit\ plan\ onsite|bourree\ ticket\ benefit\ package\ onsite|bourree\ ticket\ benefit\ program\ on\-site|bourree\ ticket\ benefits\ program\ on\-site)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim());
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
