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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:marathon\ voucher\ benefit|marathon\ voucher\ benefit\ program|marathon\ voucher\ provided\ benefit|marathon\ voucher\ allowance\ benefit|marathon\ voucher\ stipend\ benefit|marathon\ voucher\ coverage\ benefit|marathon\ voucher\ perk\ benefit\ program|marathon\ voucher\ access\ benefit\ program|marathon\ voucher\ benefit\ provided|employee\ marathon\ voucher\ benefit|marathon\ voucher\ benefits|marathon\ voucher\ benefit\ included|marathon\ voucher\ benefit\ package|includes\ marathon\ voucher\ benefit|free\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\-program|marathon\-voucher\ benefit\-program|marathon\ voucher\ benefit\ plan|marathon\ voucher\ benefit\ offered|marathon\ voucher\ benefits\ program|marathon\ voucher\-benefit|marathon\-voucher\ benefit|marathon\-voucher\-benefit|marathon\ voucher\-benefit\ program|marathon\ voucher\ benefits\ package|employee\ marathon\ voucher\ benefits|marathon\ voucher\ benefits\ included|marathon\-voucher\ benefits|marathon\ voucher\ benefits\ plan|marathon\ voucher\ benefits\ offered|includes\ marathon\ voucher\ benefits|free\ marathon\ voucher\ benefits|a\ marathon\ voucher\ benefit|the\ marathon\ voucher\ benefit|\(marathon\ voucher\ benefit\)|marathon\ voucher\ benefit\?|marathon\ voucher\ benefit:|marathon–voucher\ benefit|a\ marathon\ voucher\ benefits|the\ marathon\ voucher\ benefits|free\ marathon\ voucher\ benefits\ program|free\ marathon\ voucher\ benefit\ program|marathon\ voucher\ benefit\ available|marathon\ voucher\ benefits\ available|our\ marathon\ voucher\ benefit|with\ marathon\ voucher\ benefit|marathon\ voucher–benefit|marathon\ voucher\ benefit\ for\ employees|marathon\ voucher\ benefits\ for\ employees|marathon\ voucher\ benefit\ for\ staff|marathon\ voucher\ benefits\ for\ staff|marathon\ voucher\ benefit\ for\ all\ staff|marathon\ voucher\ benefits\ for\ all\ staff|marathon—voucher\ benefit|marathon\ voucher—benefit|marathon—voucher\ benefits|marathon\ voucher—benefits|marathon–voucher\ benefits|marathon\ voucher–benefits|marathon\ voucher\-benefits|marathon\-voucher\-benefits|marathon\ voucher\-benefits\ program|marathon\-voucher\ benefits\ program|marathon\ voucher\ benefit\ for\ all\ employees|marathon\ voucher\ benefits\ for\ all\ employees|marathon\-voucher\ benefit\ program|marathon\-voucher\ benefit\ plan|marathon\-voucher\ benefits\ plan|marathon\ voucher\ benefit\ programs|marathon\ voucher\ benefits\ programs|marathon\ voucher\ benefits\-program|marathon–voucher\ benefit\ program|marathon—voucher\ benefit\ program|a\ marathon\ voucher\ benefit\ program|the\ marathon\ voucher\ benefit\ program|a\ marathon\ voucher\ benefits\ program|marathon–voucher–benefit|marathon–voucher–benefits|marathon—voucher—benefit|marathon\ voucher\ benefit\ for\ team|marathon\ voucher\ benefits\ for\ team|marathon\ voucher\ benefit\ for\ the\ team|marathon\ voucher\ benefits\ for\ the\ team|including\ marathon\ voucher\ benefit|including\ marathon\ voucher\ benefits|includes\ a\ marathon\ voucher\ benefit|includes\ the\ marathon\ voucher\ benefit|including\ a\ marathon\ voucher\ benefit|including\ the\ marathon\ voucher\ benefit|your\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\ packages|marathon\ voucher\ benefit\ plans|marathon\ voucher\ benefits\ packages|marathon\ voucher\ benefits\ plans|marathon\ voucher\ benefit\ for\ everyone|marathon\ voucher\ benefits\ for\ everyone|marathon\ voucher\ benefit\ for\ members|marathon\ voucher\ benefit\ for\ workers|marathon—voucher—benefits|marathon\ voucher\ benefit\ for\ colleagues|marathon\ voucher\ benefits\ for\ colleagues|marathon\ voucher\ benefit\ for\ teammates|marathon\ voucher\ benefits\ for\ teammates|marathon\ voucher\ benefits\ for\ workers|marathon\ voucher\ benefit\ for\ all\ workers|marathon\ voucher\ benefit\ for\ personnel|marathon\ voucher\ benefits\ for\ personnel|marathon\ voucher\ benefit\ for\ all\ members|marathon\ voucher\ benefit\ program\ for\ employees|marathon\ voucher\ benefits\ program\ for\ employees|marathon\ voucher\ benefit\ plan\ for\ staff|marathon\ voucher\ benefits\ plan\ for\ staff|marathon\ voucher\ benefit\ program\ for\ staff|marathon\ voucher\ benefit\ plan\ for\ employees|marathon\ voucher\ benefits\ program\ for\ staff|marathon\ voucher\ benefits\ plan\ for\ employees|marathon\ voucher\ benefit\ for\ our\ staff|marathon\ voucher\ benefits\ for\ our\ staff|marathon\ voucher\ benefit\ for\ our\ team|marathon\ voucher\ benefits\ for\ our\ team|marathon\ voucher\ benefit\ for\ our\ employees|employee\ marathon\ voucher\ benefit\ program|employee\ marathon\ voucher\ benefits\ program|employee\ marathon\ voucher\ benefit\ plan|employees\ marathon\ voucher\ benefit\ program|staff\ marathon\ voucher\ benefit\ program|monthly\ marathon\ voucher\ benefit|monthly\ marathon\ voucher\ benefits|monthly\ marathon\ voucher\ benefit\ program|monthly\ marathon\ voucher\ benefits\ program|monthly\ marathon\ voucher\ benefit\ plan|monthly\ marathon\ voucher\ benefits\ plan|free\ marathon\ voucher\ benefit\ plan|free\ marathon\ voucher\ benefits\ plan|marathon\ voucher\ benefit\ plan\ provided|marathon\ voucher\ benefits\ plan\ provided|marathon\ voucher\ benefit\ program\ provided|marathon\ voucher\ benefit\ package\ provided|our\ marathon\ voucher\ benefits|marathon\-voucher\ benefit\ for\ staff|marathon\-voucher\ benefits\ for\ staff|marathon\-voucher\ benefit\ for\ employees|marathon\-voucher\ benefit\ for\ team|marathon\-voucher\ benefit\ for\ all\ employees|marathon\-voucher\ benefit\ for\ all\ staff|marathon\ voucher\ benefit\ for\ contractors|marathon\ voucher\ benefits\ for\ contractors|marathon\ voucher\ benefit\ scheme|marathon\ voucher\ benefits\ scheme|a\ marathon\-voucher\-benefit|a\ marathon\-voucher\ benefit|a\ marathon\ voucher\-benefit|the\ marathon\-voucher\-benefit|the\ marathon\-voucher\ benefits|the\ marathon\ voucher\-benefits|the\ marathon\-voucher\-benefits|marathon\-voucher\ benefits\ programs|marathon\-voucher\-benefits\ programs|marathon\ voucher\-benefits\ programs|annual\ marathon\ voucher\ benefit|annual\ marathon\ voucher\ benefits|annual\ marathon\ voucher\ benefit\ program|annual\ marathon\ voucher\ benefit\ plan|marathon\ voucher\ benefit\ for\ interns|marathon\ voucher\ benefits\ for\ interns|marathon\ voucher\ benefit\ program\ for\ interns|generous\ marathon\ voucher\ benefit|generous\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ for\ you|marathon\ voucher\ benefits\ for\ you|with\ a\ marathon\ voucher\ benefit|with\ a\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ program\ for\ team|marathon\ voucher\ benefits\ program\ for\ team|marathon\ voucher\ benefit\ plan\ for\ team|marathon\ voucher\ benefits\ plan\ for\ team|marathon\ voucher\ benefit\ program\ for\ the\ team|marathon\ voucher\ benefit\ plan\ for\ the\ team|marathon\ voucher\ benefit\ program\ for\ our\ team|marathon\ voucher\ benefit\ plan\ for\ our\ team|marathon\ voucher\ benefit\ package\ for\ team|marathon\ voucher\ benefits\ package\ for\ team|marathon\ voucher\ benefit\ programs\ for\ team|marathon\ voucher\ benefit\ plans\ for\ team|marathon\ voucher\ benefit\ for\ new\ hires|marathon\ voucher\ benefits\ for\ new\ hires|marathon\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ marathon\ voucher\ benefit|quarterly\ marathon\ voucher\ benefits|quarterly\ marathon\ voucher\ benefit\ program|quarterly\ marathon\ voucher\ benefit\ plan|marathon\ vouchers\ benefit|marathon\ vouchers\ benefits|marathon\ voucher\ benefit\ monthly|marathon\ voucher\ benefits\ monthly|wellness\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\.\.\.|marathon\ voucher\ benefit\ program\ for\ all\ employees|marathon\ voucher\ benefit\ plan\ for\ all\ staff|marathon\ voucher\ benefit\ package\ for\ employees|marathon\ voucher\ benefit\ program\ for\ contractors|marathon\ voucher\ benefit\ scheme\ for\ employees|marathon\ voucher\ benefit\ for\ all\ team\ members|marathon\ voucher\ benefit\ available\ for\ employees|marathon\ voucher\ benefit\ included\ for\ staff|marathon\ voucher\ benefit\ stipend|marathon\ voucher\ benefit\ of\ \$100|marathon\ voucher\ benefits\ program\ for\ all\ employees|marathon\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ marathon\ voucher\ benefit|free\ monthly\ marathon\ voucher\ benefits|monthly\ free\ marathon\ voucher\ benefit|free\ weekly\ marathon\ voucher\ benefit|free\ annual\ marathon\ voucher\ benefit|free\ quarterly\ marathon\ voucher\ benefit|weekly\ marathon\ voucher\ benefit|weekly\ marathon\ voucher\ benefits|daily\ marathon\ voucher\ benefit|daily\ marathon\ voucher\ benefits|generous\ marathon\ voucher\ benefit\ program|generous\ marathon\ voucher\ benefits\ program|generous\ marathon\ voucher\ benefit\ plan|generous\ marathon\ voucher\ benefit\ package|monthly\ marathon\ voucher\ benefit\ package|monthly\ marathon\ voucher\ benefits\ package|annual\ marathon\ voucher\ benefit\ package|quarterly\ marathon\ voucher\ benefit\ package|weekly\ marathon\ voucher\ benefit\ package|monthly\ marathon\ voucher\ stipend\ benefit|marathon\ voucher\ benefit\ entitlement|marathon\ voucher\ benefits\ entitlement|marathon\ voucher\ benefit\ offer|marathon\ voucher\ benefits\ offer|marathon\ voucher\ benefit\ perk|marathon\ voucher\ benefits\ perk|marathon\ voucher\ benefit\ available\ for\ staff|marathon\ voucher\ benefit\ \(included\)|marathon\ voucher\ benefits\ \(included\)|free\ marathon\ voucher\ benefit\ for\ staff|free\ marathon\ voucher\ benefits\ for\ staff|free\ marathon\ voucher\ benefit\ for\ employees|free\ marathon\ voucher\ benefits\ for\ employees|free\ marathon\ voucher\ benefit\ for\ team|free\ marathon\ voucher\ benefit\ for\ all\ staff|free\ marathon\ voucher\ benefit\ for\ our\ staff|free\ marathon\ voucher\ benefit\ for\ our\ team|our\ marathon\ voucher\ benefit\ program|our\ marathon\ voucher\ benefits\ program|our\ marathon\ voucher\ benefit\ plan|our\ marathon\ voucher\ benefits\ plan|our\ marathon\ voucher\ benefit\ package|our\ marathon\ voucher\ benefits\ package|your\ marathon\ voucher\ benefit\ program|your\ marathon\ voucher\ benefit\ plan|marathon\ voucher\ benefit\ for\ remote\ staff|marathon\ voucher\ benefits\ for\ remote\ staff|marathon\ voucher\ benefit\ for\ remote\ employees|marathon\ voucher\ benefits\ for\ remote\ employees|marathon\ voucher\ benefit\ for\ remote\ team|marathon\ voucher\ benefit\ for\ remote\ workers|marathon\ voucher\ benefit\ for\ remote\ team\ members|remote\ marathon\ voucher\ benefit|remote\ marathon\ voucher\ benefits|remote\ marathon\ voucher\ benefit\ program|marathon\ voucher\ benefit\ for\ hybrid\ staff|marathon\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\ for\ on\-site\ staff|staff\ marathon\ voucher\ benefit|staff\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ schemes|marathon\ voucher\ benefits\ schemes|marathon\ voucher\ benefit\ of\ \$50|marathon\ voucher\ benefits\ of\ \$50|marathon\ voucher\ benefit\ of\ \$25|marathon\ voucher\ benefit\ of\ \$200|monthly\ free\ marathon\ voucher\ benefits|free\ monthly\ marathon\ voucher\ benefit\ program|with\ marathon\ voucher\ benefits|with\ the\ marathon\ voucher\ benefit|with\ the\ marathon\ voucher\ benefits|our\ marathon\ voucher\ benefit\ for\ staff|our\ marathon\ voucher\ benefits\ for\ staff|our\ marathon\ voucher\ benefit\ for\ employees|our\ marathon\ voucher\ benefit\ for\ team|your\ marathon\ voucher\ benefit\ for\ staff|marathon\ voucher\ benefits\ provided|marathon\ voucher\ benefit\ provided\ for\ staff|weekly\ marathon\ voucher\ benefit\ program|weekly\ marathon\ voucher\ benefits\ program|weekly\ marathon\ voucher\ benefit\ plan|daily\ marathon\ voucher\ benefit\ program|marathon\ voucher\ benefit\ for\ part\-timers|marathon\ voucher\ benefits\ for\ part\-timers|marathon\ voucher\ benefit\ for\ part\-time\ staff|marathon\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ marathon\ voucher\ benefit|complimentary\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ for\ vendors|marathon\ voucher\ benefits\ for\ vendors|marathon\ voucher\ benefit\ onsite|marathon\ voucher\ benefits\ onsite|marathon\ voucher\ benefit\ on\-site|marathon\ voucher\ benefit\ for\ seasonal\ staff|marathon\ voucher\ benefits\ for\ seasonal\ staff|marathon\ voucher\ benefit\ for\ temporary\ staff|marathon\ voucher\ benefits\ for\ temporary\ staff|marathon\ voucher\ benefit\ for\ contract\ staff|marathon\ voucher\ benefits\ for\ contract\ staff|marathon\ voucher\ benefits\ for\ on\-site\ staff|marathon\ voucher\ benefits\ for\ on\-site\ employees|marathon\ voucher\ benefits\ for\ hybrid\ staff|marathon\ voucher\ benefits\ for\ hybrid\ employees|marathon\ voucher\ benefit\ for\ hybrid\ team|marathon\ voucher\ benefits\ for\ hybrid\ team|marathon\ voucher\ benefits\ for\ remote\ workers|marathon\ voucher\ benefit\ for\ on\-site\ team|marathon\ voucher\ benefits\ for\ on\-site\ team|marathon\ voucher\ benefit\ for\ on\-site\ workers|marathon\ voucher\ benefits\ for\ on\-site\ workers|marathon\ voucher\ benefit\ included\ for\ everyone|marathon\ voucher\ benefits\ included\ for\ everyone|marathon\ voucher\ benefit\ \(free\)|marathon\ voucher\ benefits\ \(free\)|marathon\ voucher\ benefit\ for\ seasonal\ employees|marathon\ voucher\ benefit\ for\ temporary\ employees|seasonal\ marathon\ voucher\ benefit|temporary\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\ for\ seasonal\ workers|marathon\ voucher\ benefits\ for\ seasonal\ workers|marathon\ voucher\ benefit\ for\ contract\ workers|marathon\ voucher\ benefits\ for\ contract\ workers|marathon\ voucher\ benefit\ for\ hybrid\ workers|marathon\ voucher\ benefits\ for\ hybrid\ workers|marathon\ voucher\ benefits\ for\ all\ workers|marathon\ voucher\ benefit\ options|marathon\ voucher\ benefits\ options|marathon\ voucher\ benefit\ option|marathon\ voucher\ benefit\ for\ volunteers|marathon\ voucher\ benefits\ for\ volunteers|marathon\ voucher\ benefits\?|marathon\ voucher\ benefits:|marathon\ voucher\ benefits\.|marathon\ voucher\ benefits!|marathon\ voucher\ benefits\)|marathon\ voucher\ benefit\ included\ for\ all|employees\ marathon\ voucher\ benefit|employees\ marathon\ voucher\ benefits|a\ marathon\ voucher\ benefit\ for\ employees|a\ marathon\ voucher\ benefit\ for\ staff|the\ marathon\ voucher\ benefit\ for\ employees|the\ marathon\ voucher\ benefit\ for\ staff|marathon\ voucher\ benefit\ for\ the\ whole\ team|marathon\ voucher\ benefits\ for\ the\ whole\ team|marathon\ voucher\ benefit\ for\ everybody|marathon\ voucher\ benefits\ for\ everybody|paid\ marathon\ voucher\ benefit|paid\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ reimbursement|marathon\ voucher\ benefits\ reimbursement|marathon\ voucher\ benefit\ for\ new\ staff|marathon\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ marathon\ voucher\ benefit|includes\ generous\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\ for\ new\ employees|marathon\ voucher\ benefits\ for\ new\ employees|marathon\ voucher\ benefit\ for\ all|marathon\ voucher\ benefits\ for\ all|marathon\ voucher\ benefit\ for\ the\ staff|marathon\ voucher\ benefits\ for\ the\ staff|marathon\ voucher\ benefit\ for\ the\ employees|marathon\ voucher\ benefits\ for\ the\ employees|marathon\ voucher\ benefit\ for\ people|marathon\ voucher\ benefits\ for\ people|marathon\ voucher\ benefit\ for\ the\ office|marathon\ voucher\ benefits\ for\ the\ office|offers\ marathon\ voucher\ benefit|offers\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ at\ no\ cost|marathon\ voucher\ benefits\ at\ no\ cost|marathon\ voucher\ benefit\ annually|marathon\ voucher\ benefits\ annually|marathon\ voucher\ benefit\ yearly|marathon\ voucher\ benefits\ yearly|marathon\ voucher\ benefit\ for\ staff\ members|marathon\ voucher\ benefits\ for\ staff\ members|marathon\ voucher\ benefit\ of\ \$75|marathon\ voucher\ benefit\ of\ \$150|marathon\ voucher\ benefit\ of\ \$1000|yearly\ marathon\ voucher\ benefit|yearly\ marathon\ voucher\ benefits|we\ offer\ a\ marathon\ voucher\ benefit|we\ offer\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\ applies|marathon\ voucher\ benefits\ apply|marathon\ voucher\ benefit\ eligibility|marathon\ voucher\ benefits\ eligibility|marathon\ voucher\ benefit\ for\ freelancers|marathon\ voucher\ benefits\ for\ freelancers|marathon\ voucher\ benefit\ for\ gig\ workers|marathon\ voucher\ benefit\ for\ shift\ workers|marathon\ voucher\ benefit\ for\ night\ staff|marathon\ voucher\ benefit\ for\ weekend\ staff|marathon\ voucher\ benefit\ for\ hourly\ staff|marathon\ voucher\ benefit\ for\ managers|marathon\ voucher\ benefit\ for\ directors|marathon\ voucher\ benefit\ for\ drivers|marathon\ voucher\ benefit\ for\ nurses|marathon\ voucher\ benefit\ for\ trainees|marathon\ voucher\ benefit\ for\ part\-time\ workers|marathon\ voucher\ benefits\ for\ part\-time\ workers|marathon\ voucher\ benefit\ for\ full\-time\ workers|marathon\ voucher\ benefits\ for\ full\-time\ workers|marathon\ voucher\ benefit\ for\ our\ contractors|marathon\ voucher\ benefits\ for\ our\ contractors|marathon\ voucher\ benefit\ of\ \$250|marathon\ voucher\ benefit\ of\ \$300|marathon\ voucher\ benefit\ worth\ \$100|marathon\ voucher\ benefit\ worth\ \$500|marathon\ voucher\ benefit\ up\ to\ \$100|marathon\ voucher\ benefits\ up\ to\ \$100|marathon\ voucher\ benefit\ \(monthly\)|marathon\ voucher\ benefits\ \(monthly\)|marathon\ voucher\ benefit\ \(remote\)|marathon\ voucher\ benefit\ \(for\ employees\)|marathon\ voucher\ benefit\ subsidy|marathon\ voucher\ benefit\ discount|marathon\ voucher\ benefit\ voucher|subsidized\ marathon\ voucher\ benefit|subsidized\ marathon\ voucher\ benefits|company\ marathon\ voucher\ benefit|company\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ –\ program|marathon\ voucher\ benefit\ –\ included|marathon\ voucher\ benefit!!|marathon\ voucher\ benefits!!|marathon\ voucher\ benefit!\?|marathon\ voucher\ benefit\ for\ students|marathon\ voucher\ benefits\ for\ students|marathon\ voucher\ benefit\ for\ learners|marathon\ voucher\ benefits\ for\ learners|marathon\ voucher\ benefit\ for\ pupils|marathon\ voucher\ benefit\ for\ teachers|marathon\ voucher\ benefit\ for\ parents|marathon\ voucher\ benefit\ for\ graduates|marathon\ voucher\ benefit\ for\ alumni|marathon\ voucher\ benefit\ for\ a\ student|student\ marathon\ voucher\ benefit|student\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ credit|marathon\ voucher\ benefits\ credit|marathon\ voucher\ benefit\ credits|marathon\ voucher\ benefit\ worth\ \$250|marathon\ voucher\ benefits\ worth\ \$250|marathon\ voucher\ benefit\ worth\ \$50|marathon\ voucher\ benefit\ worth\ \$200|marathon\ voucher\ benefit\ worth\ \$75|marathon\ voucher\ benefit\ worth\ \$150|marathon\ voucher\ benefit\ of\ \$500|marathon\ voucher\ benefits\ of\ \$500|marathon\ voucher\ benefit\ up\ to\ \$250|marathon\ voucher\ benefits\ up\ to\ \$250|marathon\ voucher\ benefit\ allowance|marathon\ voucher\ benefits\ allowance|marathon\ voucher\ benefit\ cashback|marathon\ voucher\ benefit\ rebate|marathon\ voucher\ benefit\ refund|marathon\ voucher\ benefit\-programs|marathon\ voucher\ benefits\-programs|marathon\ voucher\ benefit\-plans|marathon\ voucher\ benefit\-packages|marathon\ voucher\ benefit–program|marathon\ voucher\ benefit–programs|marathon\ voucher\ benefit–plan|marathon\ voucher\ benefit–plans|marathon\ voucher\ benefit–package|marathon\ voucher\ benefit–packages|marathon\ voucher\ benefits–program|marathon\ voucher\ benefits–programs|marathon\ voucher\ benefit—program|marathon\ voucher\ benefit—programs|marathon\ voucher\ benefit—plan|marathon\ voucher\ benefit—package|marathon\ voucher\ benefit\ \(staff\)|marathon\ voucher\ benefits\ \(staff\)|marathon\ voucher\ benefit\ \(employees\)|marathon\ voucher\ benefit\ \(team\)|marathon\ voucher\ benefit\ \(all\ staff\)|marathon\ voucher\ benefit\ \(everyone\)|marathon\ voucher\ benefit\ \(for\ staff\)|no\ marathon\ voucher\ benefit|no\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ policy|marathon\ voucher\ benefits\ policy|marathon\ voucher\ benefit\ policies|marathon\ voucher\ benefits–plan|marathon\ voucher\ benefits–plans|marathon\ voucher\ benefits–package|marathon\ voucher\ benefits–packages|marathon\ voucher\ benefits—program|marathon\ voucher\ benefits—programs|marathon\ voucher\ benefits—plan|marathon\ voucher\ benefits—plans|marathon\ voucher\ benefits—package|marathon\ voucher\ benefits—packages|marathon\ voucher\ benefit—plans|marathon\ voucher\ benefit—packages|marathon\ voucher\ benefit\-perk|marathon\ voucher\ benefit\-perks|marathon\ voucher\ benefits\-perk|marathon\ voucher\ benefit\-scheme|marathon\ voucher\ benefit\-schemes|marathon\ voucher\ benefit\-option|marathon\ voucher\ benefit\-options|marathon\ voucher\ benefit\-policy|marathon\ voucher\ benefit\-policies|marathon\ voucher\ benefit\-entitlement|marathon\ voucher\ benefit\-reimbursement|marathon\ voucher\ benefit\-stipend|marathon\ voucher\ benefit\-allowance|a\ marathon\ voucher\ benefit\ plan|a\ marathon\ voucher\ benefit\ plans|a\ marathon\ voucher\ benefit\ package|a\ marathon\ voucher\ benefit\ packages|a\ marathon\ voucher\ benefits\ plan|a\ marathon\ voucher\ benefits\ package|a\ marathon\ voucher\ benefit\ perk|a\ marathon\ voucher\ benefit\ scheme|a\ marathon\ voucher\ benefit\ policy|the\ marathon\ voucher\ benefit\ plan|the\ marathon\ voucher\ benefit\ package|the\ marathon\ voucher\ benefits\ plan|the\ marathon\ voucher\ benefits\ package|the\ marathon\ voucher\ benefit\ perk|the\ marathon\ voucher\ benefit\ scheme|marathon\ voucher\ benefit\ today|marathon\ voucher\ benefits\ today|marathon\ voucher\ benefit\ now|marathon\ voucher\ benefits\ now|marathon\ voucher\ benefit\ plan\ today|marathon\ voucher\ benefit\ program\ today|marathon\ voucher\ benefit\ of\ \$400|marathon\ voucher\ benefits\ of\ \$400|marathon\ voucher\ benefit\ worth\ \$400|marathon\ voucher\ benefits\ worth\ \$400|marathon\ voucher\ benefit\ up\ to\ \$400|marathon\ voucher\ benefits\ up\ to\ \$400|marathon\ voucher\ benefit\ of\ \$600|marathon\ voucher\ benefits\ of\ \$600|marathon\ voucher\ benefit\ worth\ \$600|marathon\ voucher\ benefits\ worth\ \$600|marathon\ voucher\ benefit\ up\ to\ \$600|marathon\ voucher\ benefits\ up\ to\ \$600|marathon\ voucher\ benefit\ of\ \$800|marathon\ voucher\ benefits\ of\ \$800|marathon\ voucher\ benefit\ worth\ \$800|marathon\ voucher\ benefits\ worth\ \$800|marathon\ voucher\ benefit\ up\ to\ \$800|marathon\ voucher\ benefits\ up\ to\ \$800|marathon\ voucher\ benefit\ for\ dads|marathon\ voucher\ benefits\ for\ dads|marathon\ voucher\ benefit\ for\ fathers|marathon\ voucher\ benefits\ for\ fathers|marathon\ voucher\ benefits\ for\ parents|marathon\ voucher\ benefit\ for\ crew|marathon\ voucher\ benefits\ for\ crew|marathon\ voucher\ benefit\ for\ aides|marathon\ voucher\ benefits\ for\ aides|marathon\ voucher\ benefit\ for\ temps|marathon\ voucher\ benefits\ for\ temps|marathon\ voucher\ benefit\ for\ helpers|marathon\ voucher\ benefits\ for\ helpers|marathon\ voucher\ benefit\ for\ apprentices|marathon\ voucher\ benefits\ for\ apprentices|marathon\ voucher\ benefit\ for\ applicants|marathon\ voucher\ benefits\ for\ applicants|marathon\ voucher\ benefit\ for\ candidates|marathon\ voucher\ benefits\ for\ candidates|marathon\ voucher\ benefit\ for\ executives|marathon\ voucher\ benefits\ for\ executives|marathon\ voucher\ benefit\ bonus|marathon\ voucher\ benefits\ bonus|marathon\ voucher\ benefit\ grant|marathon\ voucher\ benefits\ grant|marathon\ voucher\ benefit\ points|marathon\ voucher\ benefits\ points|marathon\ voucher\ benefit\ reward|marathon\ voucher\ benefits\ reward|marathon\ voucher\ benefit\ coverage|marathon\ voucher\ benefits\ coverage|marathon\ voucher\ benefit\ fund|marathon\ voucher\ benefits\ fund|marathon\ voucher\ benefit\ support|marathon\ voucher\ benefits\ support|additional\ marathon\ voucher\ benefit|additional\ marathon\ voucher\ benefits|extra\ marathon\ voucher\ benefit|extra\ marathon\ voucher\ benefits|marathon\ voucher\ benefit\ \$400|marathon\ voucher\ benefits\ \$400|marathon\ voucher\ benefit\ \$600|marathon\ voucher\ benefits\ \$600|marathon\ voucher\ benefit\ \$800|marathon\ voucher\ benefits\ \$800|marathon\ voucher\ benefit\ \$900|marathon\ voucher\ benefits\ \$900|marathon\ voucher\ benefit\ of\ \$900|marathon\ voucher\ benefits\ of\ \$900|marathon\ voucher\ benefit\ worth\ \$900|marathon\ voucher\ benefits\ worth\ \$900|marathon\ voucher\ benefit\ up\ to\ \$900|marathon\ voucher\ benefits\ up\ to\ \$900|marathon\ voucher\ benefit\ for\ moms|marathon\ voucher\ benefits\ for\ moms|marathon\ voucher\ benefit\ for\ mothers|marathon\ voucher\ benefits\ for\ mothers|marathon\ voucher\ benefit\ for\ kids|marathon\ voucher\ benefits\ for\ kids|marathon\ voucher\ benefit\ for\ children|marathon\ voucher\ benefits\ for\ children|marathon\ voucher\ benefit\ for\ seniors|marathon\ voucher\ benefits\ for\ seniors|marathon\ voucher\ benefit\ for\ retirees|marathon\ voucher\ benefits\ for\ retirees|marathon\ voucher\ benefit\ for\ veterans|marathon\ voucher\ benefits\ for\ veterans|marathon\ voucher\ benefit\ for\ spouses|marathon\ voucher\ benefits\ for\ spouses|marathon\ voucher\ benefit\ for\ partners|marathon\ voucher\ benefits\ for\ partners|marathon\ voucher\ benefit\ for\ families|marathon\ voucher\ benefits\ for\ families|marathon\ voucher\ benefit\ for\ dependents|marathon\ voucher\ benefits\ for\ dependents|marathon\ voucher\ benefit\ card|marathon\ voucher\ benefits\ card|marathon\ voucher\ benefit\ pass|marathon\ voucher\ benefits\ pass|marathon\ voucher\ benefit\ access|marathon\ voucher\ benefits\ access|marathon\ voucher\ benefit\ entry|marathon\ voucher\ benefits\ entry|marathon\ voucher\ benefit\ \$1000|marathon\ voucher\ benefits\ \$1000|marathon\ voucher\ benefit\ worth\ \$1000|marathon\ voucher\ benefits\ worth\ \$1000|marathon\ voucher\ benefit\ up\ to\ \$1000|marathon\ voucher\ benefits\ up\ to\ \$1000|marathon\ voucher\ benefit\ \$125|marathon\ voucher\ benefits\ \$125|marathon\ voucher\ benefit\ \$175|marathon\ voucher\ benefits\ \$175|marathon\ voucher\ benefit\ for\ grandparents|marathon\ voucher\ benefits\ for\ grandparents|marathon\ voucher\ benefit\ for\ toddlers|marathon\ voucher\ benefits\ for\ toddlers|marathon\ voucher\ benefit\ for\ infants|marathon\ voucher\ benefits\ for\ infants|marathon\ voucher\ benefit\ for\ babies|marathon\ voucher\ benefits\ for\ babies|marathon\ voucher\ benefit\ for\ teens|marathon\ voucher\ benefits\ for\ teens|marathon\ voucher\ benefit\ for\ teenagers|marathon\ voucher\ benefits\ for\ teenagers|marathon\ voucher\ benefit\ for\ adults|marathon\ voucher\ benefits\ for\ adults|marathon\ voucher\ benefit\ for\ women|marathon\ voucher\ benefits\ for\ women|marathon\ voucher\ benefit\ for\ men|marathon\ voucher\ benefits\ for\ men|marathon\ voucher\ benefit\ for\ girls|marathon\ voucher\ benefits\ for\ girls|marathon\ voucher\ benefit\ for\ boys|marathon\ voucher\ benefits\ for\ boys|marathon\ voucher\ benefit\ ticket|marathon\ voucher\ benefits\ ticket|marathon\ voucher\ benefits\ voucher|marathon\ voucher\ benefit\ membership|marathon\ voucher\ benefits\ membership|marathon\ voucher\ benefit\ subscription|marathon\ voucher\ benefits\ subscription|marathon\ voucher\ benefit\ \$1500|marathon\ voucher\ benefits\ \$1500|marathon\ voucher\ benefit\ worth\ \$1500|marathon\ voucher\ benefits\ worth\ \$1500|marathon\ voucher\ benefit\ up\ to\ \$1500|marathon\ voucher\ benefits\ up\ to\ \$1500|marathon\ voucher\ benefit\ \$225|marathon\ voucher\ benefits\ \$225|marathon\ voucher\ benefit\ \$275|marathon\ voucher\ benefits\ \$275|marathon\ voucher\ benefit\ is\ included|marathon\ voucher\ benefits\ are\ included|marathon\ voucher\ benefit\ is\ provided|marathon\ voucher\ benefits\ are\ provided|marathon\ voucher\ benefit\ \-\ included|marathon\ voucher\ benefits\ \-\ included|marathon\ voucher\ benefit\ \-\ provided|marathon\ voucher\ benefits\ \-\ provided|a\ monthly\ marathon\ voucher\ benefit|a\ monthly\ marathon\ voucher\ benefits|the\ monthly\ marathon\ voucher\ benefit|marathon\ voucher\ benefit\ per\ month|marathon\ voucher\ benefits\ per\ month|marathon\ voucher\ benefit\ per\ year|marathon\ voucher\ benefits\ per\ year|marathon\ voucher\ benefit\ \(worth\ \$100\)|marathon\ voucher\ benefits\ \(worth\ \$100\)|marathon\ voucher\ benefit\ \&\ more|marathon\ voucher\ benefits\ \&\ more|marathon\ voucher\ benefit\ from\ day\ one|marathon\ voucher\ benefits\ from\ day\ one|marathon\ voucher\ benefit\ for\ every\ employee|marathon\ voucher\ benefits\ for\ every\ employee|marathon\ voucher\ benefit\ for\ each\ employee|marathon\ voucher\ benefits\ for\ each\ employee|marathon\ voucher\ benefit\ for\ every\ worker|marathon\ voucher\ benefits\ for\ every\ worker|marathon\ voucher\ benefit\ for\ each\ worker|marathon\ voucher\ benefits\ for\ each\ worker|marathon\ voucher\ benefit\ for\ employee|marathon\ voucher\ benefits\ for\ employee|marathon\ voucher\ benefit\ for\ worker|marathon\ voucher\ benefits\ for\ worker|marathon\ voucher\ benefit\ for\ all\ the\ staff|marathon\ voucher\ benefits\ for\ all\ the\ staff|marathon\ voucher\ benefit\ for\ all\ the\ employees|marathon\ voucher\ benefits\ for\ all\ the\ employees|marathon\ voucher\ benefit\ perks|marathon\ voucher\ benefits\ perks|marathon\ voucher\ benefit\ weekly|marathon\ voucher\ benefits\ weekly|marathon\ voucher\ benefit\ \$700|marathon\ voucher\ benefits\ \$700|marathon\ voucher\ benefit\ \$500|marathon\ voucher\ benefits\ \$500|marathon\ voucher\ benefit\ worth\ \$950|marathon\ voucher\ benefits\ worth\ \$950|marathon\ voucher\ benefit\ worth\ \$700|marathon\ voucher\ benefits\ worth\ \$700|marathon\ voucher\ benefit\ up\ to\ \$700|marathon\ voucher\ benefits\ up\ to\ \$700|marathon\ voucher\ benefit\ for\ sons|marathon\ voucher\ benefits\ for\ sons|marathon\ voucher\ benefit\ for\ daughters|marathon\ voucher\ benefits\ for\ daughters|marathon\ voucher\ benefit\ for\ siblings|marathon\ voucher\ benefits\ for\ siblings|marathon\ voucher\ benefit\ for\ brothers|marathon\ voucher\ benefits\ for\ brothers|marathon\ voucher\ benefit\ for\ sisters|marathon\ voucher\ benefits\ for\ sisters|marathon\ voucher\ benefit\ for\ husbands|marathon\ voucher\ benefits\ for\ husbands|marathon\ voucher\ benefit\ for\ wives|marathon\ voucher\ benefits\ for\ wives|marathon\ voucher\ benefit\ for\ grandchildren|marathon\ voucher\ benefits\ for\ grandchildren|marathon\ voucher\ benefit\ for\ nieces|marathon\ voucher\ benefits\ for\ nieces|marathon\ voucher\ benefit\ for\ nephews|marathon\ voucher\ benefits\ for\ nephews|marathon\ voucher\ benefit\ for\ uncles|marathon\ voucher\ benefits\ for\ uncles|marathon\ voucher\ benefit\ for\ aunts|marathon\ voucher\ benefits\ for\ aunts|marathon\ voucher\ benefit\ for\ cousins|marathon\ voucher\ benefits\ for\ cousins|marathon\ voucher\ benefit\ wallet|marathon\ voucher\ benefits\ wallet|marathon\ voucher\ benefit\ gift|marathon\ voucher\ benefits\ gift|marathon\ voucher\ benefit\ coupon|marathon\ voucher\ benefits\ coupon|marathon\ voucher\ benefit\ deal|marathon\ voucher\ benefits\ deal|marathon\ voucher\ benefit\ credit\ card|marathon\ voucher\ benefits\ credit\ card|marathon\ voucher\ benefit\ gift\ card|marathon\ voucher\ benefits\ gift\ card|marathon\ voucher\ benefit\ \$2000|marathon\ voucher\ benefits\ \$2000|marathon\ voucher\ benefit\ worth\ \$2000|marathon\ voucher\ benefits\ worth\ \$2000|marathon\ voucher\ benefit\ up\ to\ \$2000|marathon\ voucher\ benefits\ up\ to\ \$2000|marathon\ voucher\ benefit\ \$325|marathon\ voucher\ benefits\ \$325|marathon\ voucher\ benefit\ \$375|marathon\ voucher\ benefits\ \$375|marathon\ voucher\ benefit…|marathon\ voucher\ benefits…|marathon\ voucher\ benefit\ …|marathon\ voucher\ benefits\ …|marathon\ voucher\ benefit\-|marathon\ voucher\ benefits\-|marathon\ voucher\ benefit\ \-|marathon\ voucher\ benefits\ \-|marathon\ voucher\ benefit–|marathon\ voucher\ benefits–|marathon\ voucher\ benefit—|marathon\ voucher\ benefits—|marathon\ voucher\ benefit\ wallet\ for\ employees|marathon\ voucher\ benefits\ wallet\ for\ employees|marathon\ voucher\ benefit\ wallet\ for\ staff|marathon\ voucher\ benefits\ wallet\ for\ staff|marathon\ voucher\ benefit\ for\ in\-laws|marathon\ voucher\ benefits\ for\ in\-laws|marathon\ voucher\ benefit\ for\ stepchildren|marathon\ voucher\ benefits\ for\ stepchildren|marathon\ voucher\ benefit\ for\ stepkids|marathon\ voucher\ benefits\ for\ stepkids|marathon\ voucher\ benefit\ for\ foster\ children|marathon\ voucher\ benefits\ for\ foster\ children|marathon\ voucher\ benefit\ for\ adopted\ children|marathon\ voucher\ benefits\ for\ adopted\ children|marathon\ voucher\ benefit\ for\ godchildren|marathon\ voucher\ benefits\ for\ godchildren|marathon\ voucher\ benefit\ for\ grandsons|marathon\ voucher\ benefits\ for\ grandsons|marathon\ voucher\ benefit\ for\ granddaughters|marathon\ voucher\ benefits\ for\ granddaughters|marathon\ voucher\ benefit\ for\ great\-grandchildren|marathon\ voucher\ benefits\ for\ great\-grandchildren|marathon\ voucher\ benefit\ for\ parents\-in\-law|marathon\ voucher\ benefits\ for\ parents\-in\-law|marathon\ voucher\ benefit\ for\ mothers\-in\-law|marathon\ voucher\ benefits\ for\ mothers\-in\-law|marathon\ voucher\ benefit\ for\ fathers\-in\-law|marathon\ voucher\ benefits\ for\ fathers\-in\-law|marathon\ voucher\ benefit\ for\ sisters\-in\-law|marathon\ voucher\ benefits\ for\ sisters\-in\-law|marathon\ voucher\ benefit\ for\ brothers\-in\-law|marathon\ voucher\ benefits\ for\ brothers\-in\-law|marathon\ voucher\ benefit\ check|marathon\ voucher\ benefits\ check|marathon\ voucher\ benefit\ payout|marathon\ voucher\ benefits\ payout|marathon\ voucher\ benefit\ app|marathon\ voucher\ benefits\ app|marathon\ voucher\ benefit\ portal|marathon\ voucher\ benefits\ portal|marathon\ voucher\ benefit\ account|marathon\ voucher\ benefits\ account|marathon\ voucher\ benefit\ balance|marathon\ voucher\ benefits\ balance|marathon\ voucher\ benefit\ \$2500|marathon\ voucher\ benefits\ \$2500|marathon\ voucher\ benefit\ worth\ \$2500|marathon\ voucher\ benefits\ worth\ \$2500|marathon\ voucher\ benefit\ up\ to\ \$2500|marathon\ voucher\ benefits\ up\ to\ \$2500|marathon\ voucher\ benefit\ \$100|marathon\ voucher\ benefits\ \$100|marathon\ voucher\ benefit\ \$425|marathon\ voucher\ benefits\ \$425|marathon\ voucher\ benefit\ \$475|marathon\ voucher\ benefits\ \$475|marathon\ voucher\ benefit\ each\ month|marathon\ voucher\ benefits\ each\ month|marathon\ voucher\ benefit\ every\ month|marathon\ voucher\ benefits\ every\ month|marathon\ voucher\ benefit\ each\ year|marathon\ voucher\ benefits\ each\ year|marathon\ voucher\ benefit\ every\ year|marathon\ voucher\ benefits\ every\ year|marathon\ voucher\ benefit\ each\ week|marathon\ voucher\ benefits\ each\ week|marathon\ voucher\ benefit\ every\ week|marathon\ voucher\ benefits\ every\ week|marathon\ voucher\ benefit\ each\ day|marathon\ voucher\ benefits\ each\ day|marathon\ voucher\ benefit\ every\ day|marathon\ voucher\ benefits\ every\ day|marathon\ voucher\ benefit\ per\ week|marathon\ voucher\ benefits\ per\ week|marathon\ voucher\ benefit\ per\ day|marathon\ voucher\ benefits\ per\ day|marathon\ voucher\ benefit;|marathon\ voucher\ benefits;|marathon\ voucher\ benefit,|marathon\ voucher\ benefits,|marathon\ voucher\ benefit\ check\ for\ employees|marathon\ voucher\ benefits\ check\ for\ employees|marathon\ voucher\ benefit\ account\ for\ staff|marathon\ voucher\ benefits\ account\ for\ staff|free\ marathon\ voucher\ benefits\ for\ all\ staff|free\ marathon\ voucher\ benefit\ for\ all\ employees|free\ marathon\ voucher\ benefits\ for\ all\ employees|free\ marathon\ voucher\ benefits\ for\ team|free\ marathon\ voucher\ benefit\ for\ volunteers|free\ marathon\ voucher\ benefits\ for\ volunteers|free\ marathon\ voucher\ benefit\ for\ workers|free\ marathon\ voucher\ benefits\ for\ workers|free\ marathon\ voucher\ benefit\ for\ everyone|free\ marathon\ voucher\ benefits\ for\ everyone|free\ marathon\ voucher\ benefit\ for\ team\ members|free\ marathon\ voucher\ benefits\ for\ team\ members|free\ marathon\ voucher\ benefit\ for\ colleagues|free\ marathon\ voucher\ benefits\ for\ colleagues|includes\ marathon\ voucher\ benefit\ for\ staff|includes\ marathon\ voucher\ benefits\ for\ staff|includes\ marathon\ voucher\ benefit\ for\ employees|includes\ marathon\ voucher\ benefits\ for\ employees|includes\ marathon\ voucher\ benefit\ for\ all\ staff|includes\ marathon\ voucher\ benefits\ for\ all\ staff|includes\ marathon\ voucher\ benefit\ for\ all\ employees|includes\ marathon\ voucher\ benefits\ for\ all\ employees|includes\ marathon\ voucher\ benefit\ for\ team|includes\ marathon\ voucher\ benefits\ for\ team|includes\ marathon\ voucher\ benefit\ for\ volunteers|includes\ marathon\ voucher\ benefits\ for\ volunteers|includes\ marathon\ voucher\ benefit\ for\ workers|includes\ marathon\ voucher\ benefits\ for\ workers|includes\ marathon\ voucher\ benefit\ for\ everyone|includes\ marathon\ voucher\ benefits\ for\ everyone|includes\ marathon\ voucher\ benefit\ for\ team\ members|includes\ marathon\ voucher\ benefits\ for\ team\ members|includes\ marathon\ voucher\ benefit\ for\ colleagues|includes\ marathon\ voucher\ benefits\ for\ colleagues|with\ marathon\ voucher\ benefit\ for\ staff|with\ marathon\ voucher\ benefits\ for\ staff|with\ marathon\ voucher\ benefit\ for\ employees|with\ marathon\ voucher\ benefits\ for\ employees|with\ marathon\ voucher\ benefit\ for\ all\ staff|with\ marathon\ voucher\ benefits\ for\ all\ staff|with\ marathon\ voucher\ benefit\ for\ all\ employees|with\ marathon\ voucher\ benefits\ for\ all\ employees|with\ marathon\ voucher\ benefit\ for\ team|with\ marathon\ voucher\ benefits\ for\ team|with\ marathon\ voucher\ benefit\ for\ volunteers|with\ marathon\ voucher\ benefits\ for\ volunteers|with\ marathon\ voucher\ benefit\ for\ workers|with\ marathon\ voucher\ benefits\ for\ workers|with\ marathon\ voucher\ benefit\ for\ everyone|with\ marathon\ voucher\ benefits\ for\ everyone|with\ marathon\ voucher\ benefit\ for\ team\ members|with\ marathon\ voucher\ benefits\ for\ team\ members|with\ marathon\ voucher\ benefit\ for\ colleagues|with\ marathon\ voucher\ benefits\ for\ colleagues|our\ marathon\ voucher\ benefits\ for\ employees|our\ marathon\ voucher\ benefit\ for\ all\ staff|our\ marathon\ voucher\ benefits\ for\ all\ staff|our\ marathon\ voucher\ benefit\ for\ all\ employees|our\ marathon\ voucher\ benefits\ for\ all\ employees|our\ marathon\ voucher\ benefits\ for\ team|our\ marathon\ voucher\ benefit\ for\ volunteers|our\ marathon\ voucher\ benefits\ for\ volunteers|our\ marathon\ voucher\ benefit\ for\ workers|our\ marathon\ voucher\ benefits\ for\ workers|our\ marathon\ voucher\ benefit\ for\ everyone|our\ marathon\ voucher\ benefits\ for\ everyone|our\ marathon\ voucher\ benefit\ for\ team\ members|our\ marathon\ voucher\ benefits\ for\ team\ members|our\ marathon\ voucher\ benefit\ for\ colleagues|our\ marathon\ voucher\ benefits\ for\ colleagues|your\ marathon\ voucher\ benefits\ for\ staff|your\ marathon\ voucher\ benefit\ for\ employees|your\ marathon\ voucher\ benefits\ for\ employees|your\ marathon\ voucher\ benefit\ for\ all\ staff|your\ marathon\ voucher\ benefits\ for\ all\ staff|your\ marathon\ voucher\ benefit\ for\ all\ employees|your\ marathon\ voucher\ benefits\ for\ all\ employees|your\ marathon\ voucher\ benefit\ for\ team|your\ marathon\ voucher\ benefits\ for\ team|your\ marathon\ voucher\ benefit\ for\ volunteers|your\ marathon\ voucher\ benefits\ for\ volunteers|your\ marathon\ voucher\ benefit\ for\ workers|your\ marathon\ voucher\ benefits\ for\ workers|your\ marathon\ voucher\ benefit\ for\ everyone|your\ marathon\ voucher\ benefits\ for\ everyone|your\ marathon\ voucher\ benefit\ for\ team\ members|your\ marathon\ voucher\ benefits\ for\ team\ members|your\ marathon\ voucher\ benefit\ for\ colleagues|your\ marathon\ voucher\ benefits\ for\ colleagues|marathon\ voucher\ benefit\ for\ widows|marathon\ voucher\ benefits\ for\ widows|marathon\ voucher\ benefit\ for\ widowers|marathon\ voucher\ benefits\ for\ widowers|marathon\ voucher\ benefit\ for\ orphans|marathon\ voucher\ benefits\ for\ orphans|marathon\ voucher\ benefit\ for\ foster\ parents|marathon\ voucher\ benefits\ for\ foster\ parents|marathon\ voucher\ benefit\ for\ single\ parents|marathon\ voucher\ benefits\ for\ single\ parents|marathon\ voucher\ benefit\ for\ new\ parents|marathon\ voucher\ benefits\ for\ new\ parents|marathon\ voucher\ benefit\ for\ expecting\ mothers|marathon\ voucher\ benefits\ for\ expecting\ mothers|marathon\ voucher\ benefit\ for\ pregnant\ women|marathon\ voucher\ benefits\ for\ pregnant\ women|marathon\ voucher\ benefit\ helpline|marathon\ voucher\ benefits\ helpline|marathon\ voucher\ benefit\ hotline|marathon\ voucher\ benefits\ hotline|marathon\ voucher\ benefit\ center|marathon\ voucher\ benefits\ center|marathon\ voucher\ benefit\ centre|marathon\ voucher\ benefits\ centre|marathon\ voucher\ benefit\ office|marathon\ voucher\ benefits\ office|marathon\ voucher\ benefit\ desk|marathon\ voucher\ benefits\ desk|marathon\ voucher\ benefit\ line|marathon\ voucher\ benefits\ line|marathon\ voucher\ benefit\ \$3000|marathon\ voucher\ benefits\ \$3000|marathon\ voucher\ benefit\ worth\ \$3000|marathon\ voucher\ benefits\ worth\ \$3000|marathon\ voucher\ benefit\ up\ to\ \$3000|marathon\ voucher\ benefits\ up\ to\ \$3000|marathon\ voucher\ benefit\ \$525|marathon\ voucher\ benefits\ \$525|marathon\ voucher\ benefit\ \$575|marathon\ voucher\ benefits\ \$575|marathon\ voucher\ benefit\ twice\ a\ month|marathon\ voucher\ benefits\ twice\ a\ month|marathon\ voucher\ benefit\ twice\ a\ year|marathon\ voucher\ benefits\ twice\ a\ year|marathon\ voucher\ benefit\ once\ a\ month|marathon\ voucher\ benefits\ once\ a\ month|marathon\ voucher\ benefit\ once\ a\ year|marathon\ voucher\ benefits\ once\ a\ year|marathon\ voucher\ benefit\.\.|marathon\ voucher\ benefits\.\.|free\ marathon\-voucher\ benefit|free\ marathon\-voucher\ benefits|includes\ marathon\-voucher\ benefit|includes\ marathon\-voucher\ benefits|with\ marathon\-voucher\ benefit|with\ marathon\-voucher\ benefits|our\ marathon\-voucher\ benefit|our\ marathon\-voucher\ benefits|your\ marathon\-voucher\ benefit|your\ marathon\-voucher\ benefits|a\ marathon\-voucher\ benefits|the\ marathon\-voucher\ benefit|monthly\ marathon\-voucher\ benefit|monthly\ marathon\-voucher\ benefits|annual\ marathon\-voucher\ benefit|annual\ marathon\-voucher\ benefits|generous\ marathon\-voucher\ benefit|generous\ marathon\-voucher\ benefits|paid\ marathon\-voucher\ benefit|paid\ marathon\-voucher\ benefits|marathon\-voucher\ benefits\ for\ employees|marathon\-voucher\ benefits\ for\ all\ staff|marathon\-voucher\ benefits\ for\ all\ employees|marathon\-voucher\ benefits\ for\ team|marathon\-voucher\ benefit\ for\ volunteers|marathon\-voucher\ benefits\ for\ volunteers|marathon\-voucher\ benefit\ for\ workers|marathon\-voucher\ benefits\ for\ workers|marathon\-voucher\ benefit\ for\ everyone|marathon\-voucher\ benefits\ for\ everyone|marathon\-voucher\ benefit\ for\ team\ members|marathon\-voucher\ benefits\ for\ team\ members|marathon\-voucher\ benefit\ for\ colleagues|marathon\-voucher\ benefits\ for\ colleagues|marathon\-voucher\ benefit\ for\ contractors|marathon\-voucher\ benefits\ for\ contractors|marathon\-voucher\ benefit\ for\ interns|marathon\-voucher\ benefits\ for\ interns|marathon\-voucher\ benefit\ package|marathon\-voucher\ benefits\ package|marathon\-voucher\ benefit\ scheme|marathon\-voucher\ benefits\ scheme|marathon\-voucher\ benefit\ policy|marathon\-voucher\ benefits\ policy|marathon\-voucher\ benefit\ perk|marathon\-voucher\ benefits\ perk|marathon\-voucher\ benefit\ options|marathon\-voucher\ benefits\ options|marathon\ voucher\ benefit\ \$3500|marathon\ voucher\ benefits\ \$3500|marathon\ voucher\ benefit\ worth\ \$3500|marathon\ voucher\ benefits\ worth\ \$3500|marathon\ voucher\ benefit\ up\ to\ \$3500|marathon\ voucher\ benefits\ up\ to\ \$3500|marathon\ voucher\ benefit\ \$625|marathon\ voucher\ benefits\ \$625|marathon\ voucher\ benefit\ \$675|marathon\ voucher\ benefits\ \$675|marathon\ voucher\ benefit\ for\ stepparents|marathon\ voucher\ benefits\ for\ stepparents|marathon\ voucher\ benefit\ for\ stepmothers|marathon\ voucher\ benefits\ for\ stepmothers|marathon\ voucher\ benefit\ for\ stepfathers|marathon\ voucher\ benefits\ for\ stepfathers|marathon\ voucher\ benefit\ for\ godparents|marathon\ voucher\ benefits\ for\ godparents|marathon\ voucher\ benefit\ for\ godmothers|marathon\ voucher\ benefits\ for\ godmothers|marathon\ voucher\ benefit\ for\ godfathers|marathon\ voucher\ benefits\ for\ godfathers|marathon\ voucher\ benefit\ for\ boyfriends|marathon\ voucher\ benefits\ for\ boyfriends|marathon\ voucher\ benefit\ for\ girlfriends|marathon\ voucher\ benefits\ for\ girlfriends|marathon\ voucher\ benefit\ marketplace|marathon\ voucher\ benefits\ marketplace|marathon\ voucher\ benefit\ store|marathon\ voucher\ benefits\ store|marathon\ voucher\ benefit\ shop|marathon\ voucher\ benefits\ shop|marathon\ voucher\ benefit\ catalog|marathon\ voucher\ benefits\ catalog|marathon\ voucher\ benefit\ catalogue|marathon\ voucher\ benefits\ catalogue|marathon\ voucher\ benefit\ directory|marathon\ voucher\ benefits\ directory|marathon\ voucher\ benefit\ guide|marathon\ voucher\ benefits\ guide|marathon\ voucher\ benefit\ handbook|marathon\ voucher\ benefits\ handbook|marathon\ voucher\ benefit\ every\ other\ month|marathon\ voucher\ benefits\ every\ other\ month|marathon\ voucher\ benefit\ every\ other\ year|marathon\ voucher\ benefits\ every\ other\ year|marathon\ voucher\ benefit\ every\ other\ week|marathon\ voucher\ benefits\ every\ other\ week|marathon\ voucher\ benefit\ twice\ weekly|marathon\ voucher\ benefits\ twice\ weekly|marathon\ voucher\ benefit\ twice\ monthly|marathon\ voucher\ benefits\ twice\ monthly|marathon\ voucher\ benefit\ twice\ yearly|marathon\ voucher\ benefits\ twice\ yearly|marathon\ voucher\ benefit\ once\ weekly|marathon\ voucher\ benefits\ once\ weekly|marathon\ voucher\ benefits\.\.\.|"marathon\ voucher\ benefit"|"marathon\ voucher\ benefits"|'marathon\ voucher\ benefit'|'marathon\ voucher\ benefits'|“marathon\ voucher\ benefit”|“marathon\ voucher\ benefits”|‘marathon\ voucher\ benefit’|‘marathon\ voucher\ benefits’|\[marathon\ voucher\ benefit\]|\[marathon\ voucher\ benefits\]|\{marathon\ voucher\ benefit\}|\{marathon\ voucher\ benefits\}|«marathon\ voucher\ benefit»|«marathon\ voucher\ benefits»|\(marathon\ voucher\ benefit|\(marathon\ voucher\ benefits|\[marathon\ voucher\ benefit|\[marathon\ voucher\ benefits|marathon​\ voucher\ benefit|marathon​\ voucher\ benefits|marathon\ voucher\ bene​fit|marathon\ voucher\ bene​fits|marathon‌\ voucher\ benefit|marathon‌\ voucher\ benefits|marathon\ voucher\ bene‌fit|marathon\ voucher\ bene‌fits|marathon‍\ voucher\ benefit|marathon‍\ voucher\ benefits|marathon\ voucher\ bene‍fit|marathon\ voucher\ bene‍fits|marathon­\ voucher\ benefit|marathon­\ voucher\ benefits|marathon\ voucher\ bene­fit|marathon\ voucher\ bene­fits|marathon⁠\ voucher\ benefit|marathon⁠\ voucher\ benefits|marathon\ voucher\ bene⁠fit|marathon\ voucher\ bene⁠fits|marathon﻿\ voucher\ benefit|marathon﻿\ voucher\ benefits|marathon\ voucher\ bene﻿fit|marathon\ voucher\ bene﻿fits|marathon\ voucher\ benefit\ \&\ perks|marathon\ voucher\ benefits\ \&\ perks|marathon\ voucher\ benefit\ \+\ perks|marathon\ voucher\ benefits\ \+\ perks|marathon\ voucher\ benefit\ \&\ benefits|marathon\ voucher\ benefits\ \&\ benefits|marathon\ voucher\ benefit\ \+\ benefits|marathon\ voucher\ benefits\ \+\ benefits|marathon\ voucher\ benefit\ \&\ extras|marathon\ voucher\ benefits\ \&\ extras|marathon\ voucher\ benefit\ \+\ extras|marathon\ voucher\ benefits\ \+\ extras|plus\ marathon\ voucher\ benefit|plus\ marathon\ voucher\ benefits|plus\ marathon\ voucher\ benefit\ program|plus\ marathon\ voucher\ benefits\ program|also\ marathon\ voucher\ benefit|also\ marathon\ voucher\ benefits|also\ marathon\ voucher\ benefit\ program|also\ marathon\ voucher\ benefits\ program|our\ marathon\ voucher\ benefit\ scheme|our\ marathon\ voucher\ benefits\ scheme|our\ marathon\ voucher\ benefit\ perk|our\ marathon\ voucher\ benefits\ perk|your\ marathon\ voucher\ benefits\ program|your\ marathon\ voucher\ benefits\ plan|your\ marathon\ voucher\ benefit\ package|your\ marathon\ voucher\ benefits\ package|your\ marathon\ voucher\ benefit\ scheme|your\ marathon\ voucher\ benefits\ scheme|your\ marathon\ voucher\ benefit\ perk|your\ marathon\ voucher\ benefits\ perk|the\ marathon\ voucher\ benefits\ program|the\ marathon\ voucher\ benefits\ scheme|the\ marathon\ voucher\ benefits\ perk|a\ marathon\ voucher\ benefits\ scheme|a\ marathon\ voucher\ benefits\ perk|free\ marathon\ voucher\ benefit\ package|free\ marathon\ voucher\ benefits\ package|free\ marathon\ voucher\ benefit\ scheme|free\ marathon\ voucher\ benefits\ scheme|free\ marathon\ voucher\ benefit\ perk|free\ marathon\ voucher\ benefits\ perk|staff\ marathon\ voucher\ benefits\ program|staff\ marathon\ voucher\ benefit\ plan|staff\ marathon\ voucher\ benefits\ plan|staff\ marathon\ voucher\ benefit\ package|staff\ marathon\ voucher\ benefits\ package|staff\ marathon\ voucher\ benefit\ scheme|staff\ marathon\ voucher\ benefits\ scheme|staff\ marathon\ voucher\ benefit\ perk|staff\ marathon\ voucher\ benefits\ perk|employee\ marathon\ voucher\ benefits\ plan|employee\ marathon\ voucher\ benefit\ package|employee\ marathon\ voucher\ benefits\ package|employee\ marathon\ voucher\ benefit\ scheme|employee\ marathon\ voucher\ benefits\ scheme|employee\ marathon\ voucher\ benefit\ perk|employee\ marathon\ voucher\ benefits\ perk|monthly\ marathon\ voucher\ benefit\ scheme|monthly\ marathon\ voucher\ benefits\ scheme|monthly\ marathon\ voucher\ benefit\ perk|monthly\ marathon\ voucher\ benefits\ perk|annual\ marathon\ voucher\ benefits\ program|annual\ marathon\ voucher\ benefits\ plan|annual\ marathon\ voucher\ benefits\ package|annual\ marathon\ voucher\ benefit\ scheme|annual\ marathon\ voucher\ benefits\ scheme|annual\ marathon\ voucher\ benefit\ perk|annual\ marathon\ voucher\ benefits\ perk|generous\ marathon\ voucher\ benefits\ plan|generous\ marathon\ voucher\ benefits\ package|generous\ marathon\ voucher\ benefit\ scheme|generous\ marathon\ voucher\ benefits\ scheme|generous\ marathon\ voucher\ benefit\ perk|generous\ marathon\ voucher\ benefits\ perk|paid\ marathon\ voucher\ benefit\ program|paid\ marathon\ voucher\ benefits\ program|paid\ marathon\ voucher\ benefit\ plan|paid\ marathon\ voucher\ benefits\ plan|paid\ marathon\ voucher\ benefit\ package|paid\ marathon\ voucher\ benefits\ package|paid\ marathon\ voucher\ benefit\ scheme|paid\ marathon\ voucher\ benefits\ scheme|paid\ marathon\ voucher\ benefit\ perk|paid\ marathon\ voucher\ benefits\ perk|includes\ marathon\ voucher\ benefit\ program|includes\ marathon\ voucher\ benefits\ program|includes\ marathon\ voucher\ benefit\ plan|includes\ marathon\ voucher\ benefits\ plan|includes\ marathon\ voucher\ benefit\ package|includes\ marathon\ voucher\ benefits\ package|includes\ marathon\ voucher\ benefit\ scheme|includes\ marathon\ voucher\ benefits\ scheme|includes\ marathon\ voucher\ benefit\ perk|includes\ marathon\ voucher\ benefits\ perk|with\ marathon\ voucher\ benefit\ program|with\ marathon\ voucher\ benefits\ program|with\ marathon\ voucher\ benefit\ plan|with\ marathon\ voucher\ benefits\ plan|with\ marathon\ voucher\ benefit\ package|with\ marathon\ voucher\ benefits\ package|with\ marathon\ voucher\ benefit\ scheme|with\ marathon\ voucher\ benefits\ scheme|with\ marathon\ voucher\ benefit\ perk|with\ marathon\ voucher\ benefits\ perk|marathon\ voucher\ benefit\ for\ fiances|marathon\ voucher\ benefits\ for\ fiances|marathon\ voucher\ benefit\ for\ fiancees|marathon\ voucher\ benefits\ for\ fiancees|marathon\ voucher\ benefit\ for\ roommates|marathon\ voucher\ benefits\ for\ roommates|marathon\ voucher\ benefit\ for\ housemates|marathon\ voucher\ benefits\ for\ housemates|marathon\ voucher\ benefit\ for\ neighbors|marathon\ voucher\ benefits\ for\ neighbors|marathon\ voucher\ benefit\ for\ neighbours|marathon\ voucher\ benefits\ for\ neighbours|marathon\ voucher\ benefit\ for\ guests|marathon\ voucher\ benefits\ for\ guests|marathon\ voucher\ benefit\ for\ visitors|marathon\ voucher\ benefits\ for\ visitors|marathon\ voucher\ benefit\ lounge|marathon\ voucher\ benefits\ lounge|marathon\ voucher\ benefit\ room|marathon\ voucher\ benefits\ room|marathon\ voucher\ benefit\ space|marathon\ voucher\ benefits\ space|marathon\ voucher\ benefit\ area|marathon\ voucher\ benefits\ area|marathon\ voucher\ benefit\ zone|marathon\ voucher\ benefits\ zone|marathon\ voucher\ benefit\ corner|marathon\ voucher\ benefits\ corner|marathon\ voucher\ benefit\ hub|marathon\ voucher\ benefits\ hub|marathon\ voucher\ benefit\ club|marathon\ voucher\ benefits\ club|marathon\ voucher\ benefit\ \$4000|marathon\ voucher\ benefits\ \$4000|marathon\ voucher\ benefit\ worth\ \$4000|marathon\ voucher\ benefits\ worth\ \$4000|marathon\ voucher\ benefit\ up\ to\ \$4000|marathon\ voucher\ benefits\ up\ to\ \$4000|marathon\ voucher\ benefit\ \$725|marathon\ voucher\ benefits\ \$725|marathon\ voucher\ benefit\ \$775|marathon\ voucher\ benefits\ \$775|marathon\ voucher\ benefit\ every\ fortnight|marathon\ voucher\ benefits\ every\ fortnight|marathon\ voucher\ benefit\ fortnightly|marathon\ voucher\ benefits\ fortnightly|marathon\ voucher\ benefit\ biweekly|marathon\ voucher\ benefits\ biweekly|marathon\ voucher\ benefit\ every\ two\ weeks|marathon\ voucher\ benefits\ every\ two\ weeks|marathon\ voucher\ benefit\ every\ two\ months|marathon\ voucher\ benefits\ every\ two\ months|marathon\ voucher\ benefit\~|marathon\ voucher\ benefits\~|marathon\ voucher\ benefit\*|marathon\ voucher\ benefits\*|marathon\ voucher\ benefit\ for\ landlords|marathon\ voucher\ benefits\ for\ landlords|marathon\ voucher\ benefit\ for\ landladies|marathon\ voucher\ benefits\ for\ landladies|marathon\ voucher\ benefit\ for\ tenants|marathon\ voucher\ benefits\ for\ tenants|marathon\ voucher\ benefit\ for\ renters|marathon\ voucher\ benefits\ for\ renters|marathon\ voucher\ benefit\ for\ homeowners|marathon\ voucher\ benefits\ for\ homeowners|marathon\ voucher\ benefit\ for\ residents|marathon\ voucher\ benefits\ for\ residents|marathon\ voucher\ benefit\ for\ occupants|marathon\ voucher\ benefits\ for\ occupants|marathon\ voucher\ benefit\ for\ dwellers|marathon\ voucher\ benefits\ for\ dwellers|marathon\ voucher\ benefit\ for\ lodgers|marathon\ voucher\ benefits\ for\ lodgers|marathon\ voucher\ benefit\ for\ boarders|marathon\ voucher\ benefits\ for\ boarders|marathon\ voucher\ benefit\ arena|marathon\ voucher\ benefits\ arena|marathon\ voucher\ benefit\ stadium|marathon\ voucher\ benefits\ stadium|marathon\ voucher\ benefit\ venue|marathon\ voucher\ benefits\ venue|marathon\ voucher\ benefit\ campus|marathon\ voucher\ benefits\ campus|marathon\ voucher\ benefit\ facility|marathon\ voucher\ benefits\ facility|marathon\ voucher\ benefit\ complex|marathon\ voucher\ benefits\ complex|marathon\ voucher\ benefit\ pavilion|marathon\ voucher\ benefits\ pavilion|marathon\ voucher\ benefit\ terrace|marathon\ voucher\ benefits\ terrace|marathon\ voucher\ benefit\ balcony|marathon\ voucher\ benefits\ balcony|marathon\ voucher\ benefit\ deck|marathon\ voucher\ benefits\ deck|marathon\ voucher\ benefit\ patio|marathon\ voucher\ benefits\ patio|marathon\ voucher\ benefit\ \$4500|marathon\ voucher\ benefits\ \$4500|marathon\ voucher\ benefit\ worth\ \$4500|marathon\ voucher\ benefits\ worth\ \$4500|marathon\ voucher\ benefit\ up\ to\ \$4500|marathon\ voucher\ benefits\ up\ to\ \$4500|marathon\ voucher\ benefit\ \$825|marathon\ voucher\ benefits\ \$825|marathon\ voucher\ benefit\ \$875|marathon\ voucher\ benefits\ \$875|marathon\ voucher\ benefit\ each\ quarter|marathon\ voucher\ benefits\ each\ quarter|marathon\ voucher\ benefit\ per\ quarter|marathon\ voucher\ benefits\ per\ quarter|marathon\ voucher\ benefit\ every\ semester|marathon\ voucher\ benefits\ every\ semester|marathon\ voucher\ benefit\ each\ semester|marathon\ voucher\ benefits\ each\ semester|marathon\ voucher\ benefit\ per\ semester|marathon\ voucher\ benefits\ per\ semester|marathon\ voucher\ benefit\ every\ trimester|marathon\ voucher\ benefits\ every\ trimester|marathon\ voucher\ benefit\^|marathon\ voucher\ benefits\^|marathon\ voucher\ benefit\#|marathon\ voucher\ benefits\#|marathon\ voucher\ benefit@|marathon\ voucher\ benefits@|•marathon\ voucher\ benefit|•marathon\ voucher\ benefits|\*\ marathon\ voucher\ benefit|\*\ marathon\ voucher\ benefits|>\ marathon\ voucher\ benefit|>\ marathon\ voucher\ benefits|—\ marathon\ voucher\ benefit|—\ marathon\ voucher\ benefits|–\ marathon\ voucher\ benefit|–\ marathon\ voucher\ benefits|enjoy\ marathon\ voucher\ benefit|enjoy\ marathon\ voucher\ benefits|enjoy\ marathon\ voucher\ benefit\ program|enjoy\ marathon\ voucher\ benefits\ program|get\ marathon\ voucher\ benefit|get\ marathon\ voucher\ benefits|get\ marathon\ voucher\ benefit\ program|get\ marathon\ voucher\ benefits\ program|receive\ marathon\ voucher\ benefit|receive\ marathon\ voucher\ benefits|receive\ marathon\ voucher\ benefit\ program|receive\ marathon\ voucher\ benefits\ program|offering\ marathon\ voucher\ benefit|offering\ marathon\ voucher\ benefits|offering\ marathon\ voucher\ benefit\ program|offering\ marathon\ voucher\ benefits\ program|providing\ marathon\ voucher\ benefit|providing\ marathon\ voucher\ benefits|providing\ marathon\ voucher\ benefit\ program|providing\ marathon\ voucher\ benefits\ program|featuring\ marathon\ voucher\ benefit|featuring\ marathon\ voucher\ benefits|featuring\ marathon\ voucher\ benefit\ program|featuring\ marathon\ voucher\ benefits\ program|marathon\ voucher\ benefit\ \&\ rewards|marathon\ voucher\ benefits\ \&\ rewards|marathon\ voucher\ benefit\ \+\ rewards|marathon\ voucher\ benefits\ \+\ rewards|marathon\ voucher\ benefit\ \&\ savings|marathon\ voucher\ benefits\ \&\ savings|marathon\ voucher\ benefit\ \+\ savings|marathon\ voucher\ benefits\ \+\ savings|marathon\ voucher\ benefit\ \&\ discounts|marathon\ voucher\ benefits\ \&\ discounts|marathon\ voucher\ benefit\ \+\ discounts|marathon\ voucher\ benefits\ \+\ discounts|‹marathon\ voucher\ benefit›|‹marathon\ voucher\ benefits›|„marathon\ voucher\ benefit“|„marathon\ voucher\ benefits“|〈marathon\ voucher\ benefit〉|〈marathon\ voucher\ benefits〉|​marathon\ voucher\ benefit|​marathon\ voucher\ benefits|marathon\ voucher\ benefit​|marathon\ voucher\ benefits​|⁠marathon\ voucher\ benefit|⁠marathon\ voucher\ benefits|marathon\ voucher\ benefit⁠|marathon\ voucher\ benefits⁠|﻿marathon\ voucher\ benefit|﻿marathon\ voucher\ benefits|marathon\ voucher\ benefit﻿|marathon\ voucher\ benefits﻿)[.!)]?$/.test(x));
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
