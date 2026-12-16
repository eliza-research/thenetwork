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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:flamenco\ credit\ benefit|flamenco\ credit\ benefit\ program|flamenco\ credit\ provided\ benefit|flamenco\ credit\ allowance\ benefit|flamenco\ credit\ stipend\ benefit|flamenco\ credit\ coverage\ benefit|flamenco\ credit\ perk\ benefit\ program|flamenco\ credit\ access\ benefit\ program|flamenco\ credit\ benefit\ provided|employee\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\ program\ provided|flamenco\ credit\ benefits|flamenco\ credit\ benefit\ included|flamenco\ credit\ benefit\ package|includes\ flamenco\ credit\ benefit|free\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\-program|flamenco\-credit\ benefit\-program|flamenco\ credit\ benefit\ plan|flamenco\ credit\ benefit\ offered|flamenco\ credit\ benefits\ program|flamenco\ credit\-benefit|flamenco\-credit\ benefit|flamenco\-credit\-benefit|flamenco\ credit\-benefit\ program|flamenco\ credit\ benefits\ package|employee\ flamenco\ credit\ benefits|flamenco\ credit\ benefits\ included|flamenco\-credit\ benefits|flamenco\ credit\ benefits\ plan|flamenco\ credit\ benefits\ offered|includes\ flamenco\ credit\ benefits|free\ flamenco\ credit\ benefits|a\ flamenco\ credit\ benefit|the\ flamenco\ credit\ benefit|\(flamenco\ credit\ benefit\)|flamenco\ credit\ benefit\?|flamenco\ credit\ benefit:|flamenco–credit\ benefit|a\ flamenco\ credit\ benefits|the\ flamenco\ credit\ benefits|free\ flamenco\ credit\ benefits\ program|includes\ flamenco\ credit\ benefit\ program|free\ flamenco\ credit\ benefit\ program|flamenco\ credit\ benefit\ available|flamenco\ credit\ benefits\ available|our\ flamenco\ credit\ benefit|with\ flamenco\ credit\ benefit|flamenco\ credit–benefit|flamenco\ credit\ benefit\ for\ employees|flamenco\ credit\ benefits\ for\ employees|flamenco\ credit\ benefit\ for\ staff|flamenco\ credit\ benefits\ for\ staff|flamenco\ credit\ benefit\ for\ all\ staff|flamenco\ credit\ benefits\ for\ all\ staff|flamenco—credit\ benefit|flamenco\ credit—benefit|flamenco—credit\ benefits|flamenco\ credit—benefits|flamenco–credit\ benefits|flamenco\ credit–benefits|flamenco\ credit\-benefits|flamenco\-credit\-benefits|flamenco\ credit\-benefits\ program|flamenco\-credit\ benefits\ program|flamenco\ credit\ benefit\ for\ all\ employees|flamenco\ credit\ benefits\ for\ all\ employees|flamenco\-credit\ benefit\ program|flamenco\-credit\ benefit\ plan|flamenco\-credit\ benefits\ plan|flamenco\ credit\ benefit\ programs|flamenco\ credit\ benefits\ programs|flamenco\ credit\ benefits\-program|flamenco–credit\ benefit\ program|flamenco—credit\ benefit\ program|a\ flamenco\ credit\ benefit\ program|the\ flamenco\ credit\ benefit\ program|a\ flamenco\ credit\ benefits\ program|flamenco–credit–benefit|flamenco–credit–benefits|flamenco—credit—benefit|flamenco\ credit\ benefit\ for\ team|flamenco\ credit\ benefits\ for\ team|flamenco\ credit\ benefit\ for\ the\ team|flamenco\ credit\ benefits\ for\ the\ team|including\ flamenco\ credit\ benefit|including\ flamenco\ credit\ benefits|includes\ a\ flamenco\ credit\ benefit|includes\ the\ flamenco\ credit\ benefit|including\ a\ flamenco\ credit\ benefit|including\ the\ flamenco\ credit\ benefit|your\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\ packages|flamenco\ credit\ benefit\ plans|flamenco\ credit\ benefits\ packages|flamenco\ credit\ benefits\ plans|flamenco\ credit\ benefit\ for\ everyone|flamenco\ credit\ benefits\ for\ everyone|flamenco\ credit\ benefit\ for\ members|flamenco\ credit\ benefit\ for\ workers|flamenco—credit—benefits|flamenco\ credit\ benefit\ for\ team\ members|flamenco\ credit\ benefit\ for\ colleagues|flamenco\ credit\ benefits\ for\ colleagues|flamenco\ credit\ benefit\ for\ teammates|flamenco\ credit\ benefits\ for\ teammates|flamenco\ credit\ benefits\ for\ workers|flamenco\ credit\ benefit\ for\ all\ workers|flamenco\ credit\ benefit\ for\ personnel|flamenco\ credit\ benefits\ for\ personnel|flamenco\ credit\ benefits\ for\ all\ workers|flamenco\ credit\ benefits\ for\ all\ members|flamenco\ credit\ benefit\ for\ all\ members|flamenco\ credit\ benefit\ program\ for\ employees|flamenco\ credit\ benefits\ program\ for\ employees|flamenco\ credit\ benefit\ plan\ for\ staff|flamenco\ credit\ benefits\ plan\ for\ staff|flamenco\ credit\ benefit\ program\ for\ staff|flamenco\ credit\ benefit\ plan\ for\ employees|flamenco\ credit\ benefits\ program\ for\ staff|flamenco\ credit\ benefits\ plan\ for\ employees|flamenco\ credit\ benefit\ for\ our\ staff|flamenco\ credit\ benefits\ for\ our\ staff|flamenco\ credit\ benefit\ for\ our\ team|flamenco\ credit\ benefits\ for\ our\ team|flamenco\ credit\ benefit\ for\ our\ employees|employee\ flamenco\ credit\ benefit\ program|employee\ flamenco\ credit\ benefits\ program|employee\ flamenco\ credit\ benefit\ plan|employees\ flamenco\ credit\ benefit\ program|staff\ flamenco\ credit\ benefit\ program|monthly\ flamenco\ credit\ benefit|monthly\ flamenco\ credit\ benefits|monthly\ flamenco\ credit\ benefit\ program|monthly\ flamenco\ credit\ benefits\ program|monthly\ flamenco\ credit\ benefit\ plan|monthly\ flamenco\ credit\ benefits\ plan|free\ flamenco\ credit\ benefit\ plan|free\ flamenco\ credit\ benefits\ plan|flamenco\ credit\ benefit\ plan\ provided|flamenco\ credit\ benefits\ plan\ provided|flamenco\ credit\ benefit\ package\ provided|our\ flamenco\ credit\ benefits|flamenco\-credit\ benefit\ for\ staff|flamenco\-credit\ benefits\ for\ staff|flamenco\-credit\ benefit\ for\ employees|flamenco\-credit\ benefit\ for\ team|flamenco\-credit\ benefit\ for\ all\ employees|flamenco\-credit\ benefit\ for\ all\ staff|flamenco\ credit\ benefit\ for\ contractors|flamenco\ credit\ benefits\ for\ contractors|flamenco\ credit\ benefit\ scheme|flamenco\ credit\ benefits\ scheme|a\ flamenco\-credit\-benefit|a\ flamenco\-credit\ benefit|a\ flamenco\ credit\-benefit|the\ flamenco\-credit\-benefit|the\ flamenco\-credit\ benefits|the\ flamenco\ credit\-benefits|the\ flamenco\-credit\-benefits|flamenco\-credit\ benefits\ programs|flamenco\-credit\-benefits\ programs|flamenco\ credit\-benefits\ programs|annual\ flamenco\ credit\ benefit|annual\ flamenco\ credit\ benefits|annual\ flamenco\ credit\ benefit\ program|annual\ flamenco\ credit\ benefit\ plan|flamenco\ credit\ benefit\ for\ interns|flamenco\ credit\ benefits\ for\ interns|flamenco\ credit\ benefit\ program\ for\ interns|generous\ flamenco\ credit\ benefit|generous\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ for\ you|flamenco\ credit\ benefits\ for\ you|with\ a\ flamenco\ credit\ benefit|with\ a\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ program\ for\ team|flamenco\ credit\ benefits\ program\ for\ team|flamenco\ credit\ benefit\ plan\ for\ team|flamenco\ credit\ benefits\ plan\ for\ team|flamenco\ credit\ benefit\ program\ for\ the\ team|flamenco\ credit\ benefit\ plan\ for\ the\ team|flamenco\ credit\ benefit\ program\ for\ our\ team|flamenco\ credit\ benefit\ plan\ for\ our\ team|flamenco\ credit\ benefit\ package\ for\ team|flamenco\ credit\ benefits\ package\ for\ team|flamenco\ credit\ benefit\ programs\ for\ team|flamenco\ credit\ benefit\ plans\ for\ team|flamenco\ credit\ benefit\ for\ new\ hires|flamenco\ credit\ benefits\ for\ new\ hires|flamenco\ credit\ benefit\ program\ for\ new\ hires|quarterly\ flamenco\ credit\ benefit|quarterly\ flamenco\ credit\ benefits|quarterly\ flamenco\ credit\ benefit\ program|quarterly\ flamenco\ credit\ benefit\ plan|flamenco\ credits\ benefit|flamenco\ credits\ benefits|flamenco\ credit\ benefit\ monthly|flamenco\ credit\ benefits\ monthly|wellness\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\.\.\.|flamenco\ credit\ benefit\ program\ for\ all\ employees|flamenco\ credit\ benefit\ plan\ for\ all\ staff|flamenco\ credit\ benefit\ package\ for\ employees|flamenco\ credit\ benefit\ program\ for\ contractors|flamenco\ credit\ benefit\ scheme\ for\ employees|flamenco\ credit\ benefit\ for\ all\ team\ members|flamenco\ credit\ benefit\ available\ for\ employees|flamenco\ credit\ benefit\ included\ for\ staff|flamenco\ credit\ benefit\ stipend|flamenco\ credit\ benefit\ of\ \$100|flamenco\ credit\ benefits\ program\ for\ all\ employees|flamenco\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ flamenco\ credit\ benefit|free\ monthly\ flamenco\ credit\ benefits|monthly\ free\ flamenco\ credit\ benefit|free\ weekly\ flamenco\ credit\ benefit|free\ annual\ flamenco\ credit\ benefit|free\ quarterly\ flamenco\ credit\ benefit|weekly\ flamenco\ credit\ benefit|weekly\ flamenco\ credit\ benefits|daily\ flamenco\ credit\ benefit|daily\ flamenco\ credit\ benefits|generous\ flamenco\ credit\ benefit\ program|generous\ flamenco\ credit\ benefits\ program|generous\ flamenco\ credit\ benefit\ plan|generous\ flamenco\ credit\ benefit\ package|monthly\ flamenco\ credit\ benefit\ package|monthly\ flamenco\ credit\ benefits\ package|annual\ flamenco\ credit\ benefit\ package|quarterly\ flamenco\ credit\ benefit\ package|weekly\ flamenco\ credit\ benefit\ package|monthly\ flamenco\ credit\ stipend\ benefit|flamenco\ credit\ benefit\ entitlement|flamenco\ credit\ benefits\ entitlement|flamenco\ credit\ benefit\ offer|flamenco\ credit\ benefits\ offer|flamenco\ credit\ benefit\ perk|flamenco\ credit\ benefits\ perk|flamenco\ credit\ benefit\ available\ for\ staff|flamenco\ credit\ benefit\ \(included\)|flamenco\ credit\ benefits\ \(included\)|free\ flamenco\ credit\ benefit\ for\ staff|free\ flamenco\ credit\ benefits\ for\ staff|free\ flamenco\ credit\ benefit\ for\ employees|free\ flamenco\ credit\ benefits\ for\ employees|free\ flamenco\ credit\ benefit\ for\ team|free\ flamenco\ credit\ benefit\ for\ all\ staff|free\ flamenco\ credit\ benefit\ for\ our\ staff|free\ flamenco\ credit\ benefit\ for\ our\ team|our\ flamenco\ credit\ benefit\ program|our\ flamenco\ credit\ benefits\ program|our\ flamenco\ credit\ benefit\ plan|our\ flamenco\ credit\ benefits\ plan|our\ flamenco\ credit\ benefit\ package|our\ flamenco\ credit\ benefits\ package|your\ flamenco\ credit\ benefit\ program|your\ flamenco\ credit\ benefit\ plan|flamenco\ credit\ benefit\ for\ remote\ staff|flamenco\ credit\ benefits\ for\ remote\ staff|flamenco\ credit\ benefit\ for\ remote\ employees|flamenco\ credit\ benefits\ for\ remote\ employees|flamenco\ credit\ benefit\ for\ remote\ team|flamenco\ credit\ benefit\ for\ remote\ workers|flamenco\ credit\ benefit\ for\ remote\ team\ members|remote\ flamenco\ credit\ benefit|remote\ flamenco\ credit\ benefits|remote\ flamenco\ credit\ benefit\ program|flamenco\ credit\ benefit\ for\ hybrid\ staff|flamenco\ credit\ benefit\ for\ hybrid\ employees|hybrid\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\ for\ on\-site\ staff|staff\ flamenco\ credit\ benefit|staff\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ schemes|flamenco\ credit\ benefits\ schemes|flamenco\ credit\ benefit\ of\ \$50|flamenco\ credit\ benefits\ of\ \$50|flamenco\ credit\ benefit\ of\ \$25|flamenco\ credit\ benefit\ of\ \$200|monthly\ free\ flamenco\ credit\ benefits|free\ monthly\ flamenco\ credit\ benefit\ program|with\ flamenco\ credit\ benefits|with\ the\ flamenco\ credit\ benefit|with\ the\ flamenco\ credit\ benefits|our\ flamenco\ credit\ benefit\ for\ staff|our\ flamenco\ credit\ benefits\ for\ staff|our\ flamenco\ credit\ benefit\ for\ employees|our\ flamenco\ credit\ benefit\ for\ team|your\ flamenco\ credit\ benefit\ for\ staff|flamenco\ credit\ benefits\ provided|flamenco\ credit\ benefit\ provided\ for\ staff|weekly\ flamenco\ credit\ benefit\ program|weekly\ flamenco\ credit\ benefits\ program|weekly\ flamenco\ credit\ benefit\ plan|daily\ flamenco\ credit\ benefit\ program|flamenco\ credit\ benefit\ for\ part\-timers|flamenco\ credit\ benefits\ for\ part\-timers|flamenco\ credit\ benefit\ for\ part\-time\ staff|flamenco\ credit\ benefit\ for\ full\-time\ staff|complimentary\ flamenco\ credit\ benefit|complimentary\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ for\ vendors|flamenco\ credit\ benefits\ for\ vendors|flamenco\ credit\ benefit\ onsite|flamenco\ credit\ benefits\ onsite|flamenco\ credit\ benefit\ on\-site|flamenco\ credit\ benefit\ for\ seasonal\ staff|flamenco\ credit\ benefits\ for\ seasonal\ staff|flamenco\ credit\ benefit\ for\ temporary\ staff|flamenco\ credit\ benefits\ for\ temporary\ staff|flamenco\ credit\ benefit\ for\ contract\ staff|flamenco\ credit\ benefits\ for\ contract\ staff|flamenco\ credit\ benefits\ for\ on\-site\ staff|flamenco\ credit\ benefits\ for\ on\-site\ employees|flamenco\ credit\ benefits\ for\ hybrid\ staff|flamenco\ credit\ benefits\ for\ hybrid\ employees|flamenco\ credit\ benefit\ for\ hybrid\ team|flamenco\ credit\ benefits\ for\ hybrid\ team|flamenco\ credit\ benefits\ for\ remote\ workers|flamenco\ credit\ benefit\ for\ on\-site\ team|flamenco\ credit\ benefits\ for\ on\-site\ team|flamenco\ credit\ benefit\ for\ on\-site\ workers|flamenco\ credit\ benefits\ for\ on\-site\ workers|flamenco\ credit\ benefit\ included\ for\ everyone|flamenco\ credit\ benefits\ included\ for\ everyone|flamenco\ credit\ benefit\ \(free\)|flamenco\ credit\ benefits\ \(free\)|flamenco\ credit\ benefit\ for\ seasonal\ employees|flamenco\ credit\ benefit\ for\ temporary\ employees|seasonal\ flamenco\ credit\ benefit|temporary\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\ for\ seasonal\ workers|flamenco\ credit\ benefits\ for\ seasonal\ workers|flamenco\ credit\ benefit\ for\ contract\ workers|flamenco\ credit\ benefits\ for\ contract\ workers|flamenco\ credit\ benefit\ for\ hybrid\ workers|flamenco\ credit\ benefits\ for\ hybrid\ workers|flamenco\ credit\ benefit\ options|flamenco\ credit\ benefits\ options|flamenco\ credit\ benefit\ option|flamenco\ credit\ benefit\ for\ volunteers|flamenco\ credit\ benefits\ for\ volunteers|flamenco\ credit\ benefits\?|flamenco\ credit\ benefits:|flamenco\ credit\ benefits\.|flamenco\ credit\ benefits!|flamenco\ credit\ benefits\)|flamenco\ credit\ benefit\ included\ for\ all|employees\ flamenco\ credit\ benefit|employees\ flamenco\ credit\ benefits|a\ flamenco\ credit\ benefit\ for\ employees|a\ flamenco\ credit\ benefit\ for\ staff|the\ flamenco\ credit\ benefit\ for\ employees|the\ flamenco\ credit\ benefit\ for\ staff|flamenco\ credit\ benefit\ for\ the\ whole\ team|flamenco\ credit\ benefits\ for\ the\ whole\ team|flamenco\ credit\ benefit\ for\ everybody|flamenco\ credit\ benefits\ for\ everybody|paid\ flamenco\ credit\ benefit|paid\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ reimbursement|flamenco\ credit\ benefits\ reimbursement|flamenco\ credit\ benefit\ for\ new\ staff|flamenco\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ flamenco\ credit\ benefit|includes\ generous\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\ for\ new\ employees|flamenco\ credit\ benefits\ for\ new\ employees|flamenco\ credit\ benefit\ for\ all|flamenco\ credit\ benefits\ for\ all|flamenco\ credit\ benefit\ for\ the\ staff|flamenco\ credit\ benefits\ for\ the\ staff|flamenco\ credit\ benefit\ for\ the\ employees|flamenco\ credit\ benefits\ for\ the\ employees|flamenco\ credit\ benefit\ for\ people|flamenco\ credit\ benefits\ for\ people|flamenco\ credit\ benefit\ for\ the\ office|flamenco\ credit\ benefits\ for\ the\ office|offers\ flamenco\ credit\ benefit|offers\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ at\ no\ cost|flamenco\ credit\ benefits\ at\ no\ cost|flamenco\ credit\ benefit\ annually|flamenco\ credit\ benefits\ annually|flamenco\ credit\ benefit\ yearly|flamenco\ credit\ benefits\ yearly|flamenco\ credit\ benefit\ for\ staff\ members|flamenco\ credit\ benefits\ for\ staff\ members|flamenco\ credit\ benefit\ of\ \$75|flamenco\ credit\ benefit\ of\ \$150|flamenco\ credit\ benefit\ of\ \$1000|yearly\ flamenco\ credit\ benefit|yearly\ flamenco\ credit\ benefits|we\ offer\ a\ flamenco\ credit\ benefit|we\ offer\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\ applies|flamenco\ credit\ benefits\ apply|flamenco\ credit\ benefit\ eligibility|flamenco\ credit\ benefits\ eligibility|flamenco\ credit\ benefit\ for\ freelancers|flamenco\ credit\ benefits\ for\ freelancers|flamenco\ credit\ benefit\ for\ gig\ workers|flamenco\ credit\ benefit\ for\ shift\ workers|flamenco\ credit\ benefit\ for\ night\ staff|flamenco\ credit\ benefit\ for\ weekend\ staff|flamenco\ credit\ benefit\ for\ hourly\ staff|flamenco\ credit\ benefit\ for\ managers|flamenco\ credit\ benefit\ for\ directors|flamenco\ credit\ benefit\ for\ drivers|flamenco\ credit\ benefit\ for\ nurses|flamenco\ credit\ benefit\ for\ trainees|flamenco\ credit\ benefit\ for\ part\-time\ workers|flamenco\ credit\ benefits\ for\ part\-time\ workers|flamenco\ credit\ benefit\ for\ full\-time\ workers|flamenco\ credit\ benefits\ for\ full\-time\ workers|flamenco\ credit\ benefit\ for\ our\ contractors|flamenco\ credit\ benefits\ for\ our\ contractors|flamenco\ credit\ benefit\ of\ \$250|flamenco\ credit\ benefit\ of\ \$300|flamenco\ credit\ benefit\ worth\ \$100|flamenco\ credit\ benefit\ worth\ \$500|flamenco\ credit\ benefit\ up\ to\ \$100|flamenco\ credit\ benefits\ up\ to\ \$100|flamenco\ credit\ benefit\ \(monthly\)|flamenco\ credit\ benefits\ \(monthly\)|flamenco\ credit\ benefit\ \(remote\)|flamenco\ credit\ benefit\ \(for\ employees\)|flamenco\ credit\ benefit\ subsidy|flamenco\ credit\ benefit\ discount|flamenco\ credit\ benefit\ voucher|subsidized\ flamenco\ credit\ benefit|subsidized\ flamenco\ credit\ benefits|company\ flamenco\ credit\ benefit|company\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ –\ program|flamenco\ credit\ benefit\ –\ included|flamenco\ credit\ benefit!!|flamenco\ credit\ benefits!!|flamenco\ credit\ benefit!\?|flamenco\ credit\ benefit\ for\ students|flamenco\ credit\ benefits\ for\ students|flamenco\ credit\ benefit\ for\ learners|flamenco\ credit\ benefits\ for\ learners|flamenco\ credit\ benefit\ for\ pupils|flamenco\ credit\ benefit\ for\ teachers|flamenco\ credit\ benefit\ for\ parents|flamenco\ credit\ benefit\ for\ graduates|flamenco\ credit\ benefit\ for\ alumni|flamenco\ credit\ benefit\ for\ a\ student|student\ flamenco\ credit\ benefit|student\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ credit|flamenco\ credit\ benefits\ credit|flamenco\ credit\ benefit\ credits|flamenco\ credit\ benefit\ worth\ \$250|flamenco\ credit\ benefits\ worth\ \$250|flamenco\ credit\ benefit\ worth\ \$50|flamenco\ credit\ benefit\ worth\ \$200|flamenco\ credit\ benefit\ worth\ \$75|flamenco\ credit\ benefit\ worth\ \$150|flamenco\ credit\ benefit\ of\ \$500|flamenco\ credit\ benefits\ of\ \$500|flamenco\ credit\ benefit\ up\ to\ \$250|flamenco\ credit\ benefits\ up\ to\ \$250|flamenco\ credit\ benefit\ allowance|flamenco\ credit\ benefits\ allowance|flamenco\ credit\ benefit\ cashback|flamenco\ credit\ benefit\ rebate|flamenco\ credit\ benefit\ refund|flamenco\ credit\ benefit\-programs|flamenco\ credit\ benefits\-programs|flamenco\ credit\ benefit\-plans|flamenco\ credit\ benefit\-packages|flamenco\ credit\ benefit–program|flamenco\ credit\ benefit–programs|flamenco\ credit\ benefit–plan|flamenco\ credit\ benefit–plans|flamenco\ credit\ benefit–package|flamenco\ credit\ benefit–packages|flamenco\ credit\ benefits–program|flamenco\ credit\ benefits–programs|flamenco\ credit\ benefit—program|flamenco\ credit\ benefit—programs|flamenco\ credit\ benefit—plan|flamenco\ credit\ benefit—package|flamenco\ credit\ benefit\ \(staff\)|flamenco\ credit\ benefits\ \(staff\)|flamenco\ credit\ benefit\ \(employees\)|flamenco\ credit\ benefit\ \(team\)|flamenco\ credit\ benefit\ \(all\ staff\)|flamenco\ credit\ benefit\ \(everyone\)|flamenco\ credit\ benefit\ \(for\ staff\)|no\ flamenco\ credit\ benefit|no\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ policy|flamenco\ credit\ benefits\ policy|flamenco\ credit\ benefit\ policies|flamenco\ credit\ benefits–plan|flamenco\ credit\ benefits–plans|flamenco\ credit\ benefits–package|flamenco\ credit\ benefits–packages|flamenco\ credit\ benefits—program|flamenco\ credit\ benefits—programs|flamenco\ credit\ benefits—plan|flamenco\ credit\ benefits—plans|flamenco\ credit\ benefits—package|flamenco\ credit\ benefits—packages|flamenco\ credit\ benefit—plans|flamenco\ credit\ benefit—packages|flamenco\ credit\ benefit\-perk|flamenco\ credit\ benefit\-perks|flamenco\ credit\ benefits\-perk|flamenco\ credit\ benefit\-scheme|flamenco\ credit\ benefit\-schemes|flamenco\ credit\ benefit\-option|flamenco\ credit\ benefit\-options|flamenco\ credit\ benefit\-policy|flamenco\ credit\ benefit\-policies|flamenco\ credit\ benefit\-entitlement|flamenco\ credit\ benefit\-reimbursement|flamenco\ credit\ benefit\-stipend|flamenco\ credit\ benefit\-allowance|a\ flamenco\ credit\ benefit\ plan|a\ flamenco\ credit\ benefit\ plans|a\ flamenco\ credit\ benefit\ package|a\ flamenco\ credit\ benefit\ packages|a\ flamenco\ credit\ benefits\ plan|a\ flamenco\ credit\ benefits\ package|a\ flamenco\ credit\ benefit\ perk|a\ flamenco\ credit\ benefit\ scheme|a\ flamenco\ credit\ benefit\ policy|the\ flamenco\ credit\ benefit\ plan|the\ flamenco\ credit\ benefit\ package|the\ flamenco\ credit\ benefits\ plan|the\ flamenco\ credit\ benefits\ package|the\ flamenco\ credit\ benefit\ perk|the\ flamenco\ credit\ benefit\ scheme|flamenco\ credit\ benefit\ today|flamenco\ credit\ benefits\ today|flamenco\ credit\ benefit\ now|flamenco\ credit\ benefits\ now|flamenco\ credit\ benefit\ plan\ today|flamenco\ credit\ benefit\ program\ today|flamenco\ credit\ benefit\ of\ \$400|flamenco\ credit\ benefits\ of\ \$400|flamenco\ credit\ benefit\ worth\ \$400|flamenco\ credit\ benefits\ worth\ \$400|flamenco\ credit\ benefit\ up\ to\ \$400|flamenco\ credit\ benefits\ up\ to\ \$400|flamenco\ credit\ benefit\ of\ \$600|flamenco\ credit\ benefits\ of\ \$600|flamenco\ credit\ benefit\ worth\ \$600|flamenco\ credit\ benefits\ worth\ \$600|flamenco\ credit\ benefit\ up\ to\ \$600|flamenco\ credit\ benefits\ up\ to\ \$600|flamenco\ credit\ benefit\ of\ \$800|flamenco\ credit\ benefits\ of\ \$800|flamenco\ credit\ benefit\ worth\ \$800|flamenco\ credit\ benefits\ worth\ \$800|flamenco\ credit\ benefit\ up\ to\ \$800|flamenco\ credit\ benefits\ up\ to\ \$800|flamenco\ credit\ benefit\ for\ dads|flamenco\ credit\ benefits\ for\ dads|flamenco\ credit\ benefit\ for\ fathers|flamenco\ credit\ benefits\ for\ fathers|flamenco\ credit\ benefits\ for\ parents|flamenco\ credit\ benefit\ for\ crew|flamenco\ credit\ benefits\ for\ crew|flamenco\ credit\ benefit\ for\ aides|flamenco\ credit\ benefits\ for\ aides|flamenco\ credit\ benefit\ for\ temps|flamenco\ credit\ benefits\ for\ temps|flamenco\ credit\ benefit\ for\ helpers|flamenco\ credit\ benefits\ for\ helpers|flamenco\ credit\ benefit\ for\ apprentices|flamenco\ credit\ benefits\ for\ apprentices|flamenco\ credit\ benefit\ for\ applicants|flamenco\ credit\ benefits\ for\ applicants|flamenco\ credit\ benefit\ for\ candidates|flamenco\ credit\ benefits\ for\ candidates|flamenco\ credit\ benefit\ for\ executives|flamenco\ credit\ benefits\ for\ executives|flamenco\ credit\ benefit\ bonus|flamenco\ credit\ benefits\ bonus|flamenco\ credit\ benefit\ grant|flamenco\ credit\ benefits\ grant|flamenco\ credit\ benefit\ points|flamenco\ credit\ benefits\ points|flamenco\ credit\ benefit\ reward|flamenco\ credit\ benefits\ reward|flamenco\ credit\ benefit\ coverage|flamenco\ credit\ benefits\ coverage|flamenco\ credit\ benefit\ fund|flamenco\ credit\ benefits\ fund|flamenco\ credit\ benefit\ support|flamenco\ credit\ benefits\ support|additional\ flamenco\ credit\ benefit|additional\ flamenco\ credit\ benefits|extra\ flamenco\ credit\ benefit|extra\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ \$400|flamenco\ credit\ benefits\ \$400|flamenco\ credit\ benefit\ \$600|flamenco\ credit\ benefits\ \$600|flamenco\ credit\ benefit\ \$800|flamenco\ credit\ benefits\ \$800|flamenco\ credit\ benefit\ \$900|flamenco\ credit\ benefits\ \$900|flamenco\ credit\ benefit\ of\ \$900|flamenco\ credit\ benefits\ of\ \$900|flamenco\ credit\ benefit\ worth\ \$900|flamenco\ credit\ benefits\ worth\ \$900|flamenco\ credit\ benefit\ up\ to\ \$900|flamenco\ credit\ benefits\ up\ to\ \$900|flamenco\ credit\ benefit\ for\ moms|flamenco\ credit\ benefits\ for\ moms|flamenco\ credit\ benefit\ for\ mothers|flamenco\ credit\ benefits\ for\ mothers|flamenco\ credit\ benefit\ for\ kids|flamenco\ credit\ benefits\ for\ kids|flamenco\ credit\ benefit\ for\ children|flamenco\ credit\ benefits\ for\ children|flamenco\ credit\ benefit\ for\ seniors|flamenco\ credit\ benefits\ for\ seniors|flamenco\ credit\ benefit\ for\ retirees|flamenco\ credit\ benefits\ for\ retirees|flamenco\ credit\ benefit\ for\ veterans|flamenco\ credit\ benefits\ for\ veterans|flamenco\ credit\ benefit\ for\ spouses|flamenco\ credit\ benefits\ for\ spouses|flamenco\ credit\ benefit\ for\ partners|flamenco\ credit\ benefits\ for\ partners|flamenco\ credit\ benefit\ for\ families|flamenco\ credit\ benefits\ for\ families|flamenco\ credit\ benefit\ for\ dependents|flamenco\ credit\ benefits\ for\ dependents|flamenco\ credit\ benefit\ card|flamenco\ credit\ benefits\ card|flamenco\ credit\ benefit\ pass|flamenco\ credit\ benefits\ pass|flamenco\ credit\ benefit\ access|flamenco\ credit\ benefits\ access|flamenco\ credit\ benefit\ entry|flamenco\ credit\ benefits\ entry|flamenco\ credit\ benefit\ \$1000|flamenco\ credit\ benefits\ \$1000|flamenco\ credit\ benefit\ worth\ \$1000|flamenco\ credit\ benefits\ worth\ \$1000|flamenco\ credit\ benefit\ up\ to\ \$1000|flamenco\ credit\ benefits\ up\ to\ \$1000|flamenco\ credit\ benefit\ \$125|flamenco\ credit\ benefits\ \$125|flamenco\ credit\ benefit\ \$175|flamenco\ credit\ benefits\ \$175|flamenco\ credit\ benefit\ for\ grandparents|flamenco\ credit\ benefits\ for\ grandparents|flamenco\ credit\ benefit\ for\ toddlers|flamenco\ credit\ benefits\ for\ toddlers|flamenco\ credit\ benefit\ for\ infants|flamenco\ credit\ benefits\ for\ infants|flamenco\ credit\ benefit\ for\ babies|flamenco\ credit\ benefits\ for\ babies|flamenco\ credit\ benefit\ for\ teens|flamenco\ credit\ benefits\ for\ teens|flamenco\ credit\ benefit\ for\ teenagers|flamenco\ credit\ benefits\ for\ teenagers|flamenco\ credit\ benefit\ for\ adults|flamenco\ credit\ benefits\ for\ adults|flamenco\ credit\ benefit\ for\ women|flamenco\ credit\ benefits\ for\ women|flamenco\ credit\ benefit\ for\ men|flamenco\ credit\ benefits\ for\ men|flamenco\ credit\ benefit\ for\ girls|flamenco\ credit\ benefits\ for\ girls|flamenco\ credit\ benefit\ for\ boys|flamenco\ credit\ benefits\ for\ boys|flamenco\ credit\ benefit\ ticket|flamenco\ credit\ benefits\ ticket|flamenco\ credit\ benefits\ voucher|flamenco\ credit\ benefit\ membership|flamenco\ credit\ benefits\ membership|flamenco\ credit\ benefit\ subscription|flamenco\ credit\ benefits\ subscription|flamenco\ credit\ benefit\ \$1500|flamenco\ credit\ benefits\ \$1500|flamenco\ credit\ benefit\ worth\ \$1500|flamenco\ credit\ benefits\ worth\ \$1500|flamenco\ credit\ benefit\ up\ to\ \$1500|flamenco\ credit\ benefits\ up\ to\ \$1500|flamenco\ credit\ benefit\ \$225|flamenco\ credit\ benefits\ \$225|flamenco\ credit\ benefit\ \$275|flamenco\ credit\ benefits\ \$275|flamenco\ credit\ benefit\ is\ included|flamenco\ credit\ benefits\ are\ included|flamenco\ credit\ benefit\ is\ provided|flamenco\ credit\ benefits\ are\ provided|flamenco\ credit\ benefit\ \-\ included|flamenco\ credit\ benefits\ \-\ included|flamenco\ credit\ benefit\ \-\ provided|flamenco\ credit\ benefits\ \-\ provided|a\ monthly\ flamenco\ credit\ benefit|a\ monthly\ flamenco\ credit\ benefits|the\ monthly\ flamenco\ credit\ benefit|flamenco\ credit\ benefit\ per\ month|flamenco\ credit\ benefits\ per\ month|flamenco\ credit\ benefit\ per\ year|flamenco\ credit\ benefits\ per\ year|flamenco\ credit\ benefit\ \(worth\ \$100\)|flamenco\ credit\ benefits\ \(worth\ \$100\)|flamenco\ credit\ benefit\ \&\ more|flamenco\ credit\ benefits\ \&\ more|flamenco\ credit\ benefit\ from\ day\ one|flamenco\ credit\ benefits\ from\ day\ one|flamenco\ credit\ benefit\ for\ every\ employee|flamenco\ credit\ benefits\ for\ every\ employee|flamenco\ credit\ benefit\ for\ each\ employee|flamenco\ credit\ benefits\ for\ each\ employee|flamenco\ credit\ benefit\ for\ every\ worker|flamenco\ credit\ benefits\ for\ every\ worker|flamenco\ credit\ benefit\ for\ each\ worker|flamenco\ credit\ benefits\ for\ each\ worker|flamenco\ credit\ benefit\ for\ employee|flamenco\ credit\ benefits\ for\ employee|flamenco\ credit\ benefit\ for\ worker|flamenco\ credit\ benefits\ for\ worker|flamenco\ credit\ benefit\ for\ all\ the\ staff|flamenco\ credit\ benefits\ for\ all\ the\ staff|flamenco\ credit\ benefit\ for\ all\ the\ employees|flamenco\ credit\ benefits\ for\ all\ the\ employees|flamenco\ credit\ benefit\ perks|flamenco\ credit\ benefits\ perks|flamenco\ credit\ benefit\ weekly|flamenco\ credit\ benefits\ weekly|flamenco\ credit\ benefit\ \$700|flamenco\ credit\ benefits\ \$700|flamenco\ credit\ benefit\ \$500|flamenco\ credit\ benefits\ \$500|flamenco\ credit\ benefit\ worth\ \$950|flamenco\ credit\ benefits\ worth\ \$950|flamenco\ credit\ benefit\ worth\ \$700|flamenco\ credit\ benefits\ worth\ \$700|flamenco\ credit\ benefit\ up\ to\ \$700|flamenco\ credit\ benefits\ up\ to\ \$700|flamenco\ credit\ benefit\ for\ sons|flamenco\ credit\ benefits\ for\ sons|flamenco\ credit\ benefit\ for\ daughters|flamenco\ credit\ benefits\ for\ daughters|flamenco\ credit\ benefit\ for\ siblings|flamenco\ credit\ benefits\ for\ siblings|flamenco\ credit\ benefit\ for\ brothers|flamenco\ credit\ benefits\ for\ brothers|flamenco\ credit\ benefit\ for\ sisters|flamenco\ credit\ benefits\ for\ sisters|flamenco\ credit\ benefit\ for\ husbands|flamenco\ credit\ benefits\ for\ husbands|flamenco\ credit\ benefit\ for\ wives|flamenco\ credit\ benefits\ for\ wives|flamenco\ credit\ benefit\ for\ grandchildren|flamenco\ credit\ benefits\ for\ grandchildren|flamenco\ credit\ benefit\ for\ nieces|flamenco\ credit\ benefits\ for\ nieces|flamenco\ credit\ benefit\ for\ nephews|flamenco\ credit\ benefits\ for\ nephews|flamenco\ credit\ benefit\ for\ uncles|flamenco\ credit\ benefits\ for\ uncles|flamenco\ credit\ benefit\ for\ aunts|flamenco\ credit\ benefits\ for\ aunts|flamenco\ credit\ benefit\ for\ cousins|flamenco\ credit\ benefits\ for\ cousins|flamenco\ credit\ benefit\ wallet|flamenco\ credit\ benefits\ wallet|flamenco\ credit\ benefit\ gift|flamenco\ credit\ benefits\ gift|flamenco\ credit\ benefit\ coupon|flamenco\ credit\ benefits\ coupon|flamenco\ credit\ benefit\ deal|flamenco\ credit\ benefits\ deal|flamenco\ credit\ benefit\ credit\ card|flamenco\ credit\ benefits\ credit\ card|flamenco\ credit\ benefit\ gift\ card|flamenco\ credit\ benefits\ gift\ card|flamenco\ credit\ benefit\ \$2000|flamenco\ credit\ benefits\ \$2000|flamenco\ credit\ benefit\ worth\ \$2000|flamenco\ credit\ benefits\ worth\ \$2000|flamenco\ credit\ benefit\ up\ to\ \$2000|flamenco\ credit\ benefits\ up\ to\ \$2000|flamenco\ credit\ benefit\ \$325|flamenco\ credit\ benefits\ \$325|flamenco\ credit\ benefit\ \$375|flamenco\ credit\ benefits\ \$375|flamenco\ credit\ benefit…|flamenco\ credit\ benefits…|flamenco\ credit\ benefit\ …|flamenco\ credit\ benefits\ …|flamenco\ credit\ benefit\-|flamenco\ credit\ benefits\-|flamenco\ credit\ benefit\ \-|flamenco\ credit\ benefits\ \-|flamenco\ credit\ benefit–|flamenco\ credit\ benefits–|flamenco\ credit\ benefit—|flamenco\ credit\ benefits—|flamenco\ credit\ benefit\ wallet\ for\ employees|flamenco\ credit\ benefits\ wallet\ for\ employees|flamenco\ credit\ benefit\ wallet\ for\ staff|flamenco\ credit\ benefits\ wallet\ for\ staff|flamenco\ credit\ benefit\ for\ in\-laws|flamenco\ credit\ benefits\ for\ in\-laws|flamenco\ credit\ benefit\ for\ stepchildren|flamenco\ credit\ benefits\ for\ stepchildren|flamenco\ credit\ benefit\ for\ stepkids|flamenco\ credit\ benefits\ for\ stepkids|flamenco\ credit\ benefit\ for\ foster\ children|flamenco\ credit\ benefits\ for\ foster\ children|flamenco\ credit\ benefit\ for\ adopted\ children|flamenco\ credit\ benefits\ for\ adopted\ children|flamenco\ credit\ benefit\ for\ godchildren|flamenco\ credit\ benefits\ for\ godchildren|flamenco\ credit\ benefit\ for\ grandsons|flamenco\ credit\ benefits\ for\ grandsons|flamenco\ credit\ benefit\ for\ granddaughters|flamenco\ credit\ benefits\ for\ granddaughters|flamenco\ credit\ benefit\ for\ great\-grandchildren|flamenco\ credit\ benefits\ for\ great\-grandchildren|flamenco\ credit\ benefit\ for\ parents\-in\-law|flamenco\ credit\ benefits\ for\ parents\-in\-law|flamenco\ credit\ benefit\ for\ mothers\-in\-law|flamenco\ credit\ benefits\ for\ mothers\-in\-law|flamenco\ credit\ benefit\ for\ fathers\-in\-law|flamenco\ credit\ benefits\ for\ fathers\-in\-law|flamenco\ credit\ benefit\ for\ sisters\-in\-law|flamenco\ credit\ benefits\ for\ sisters\-in\-law|flamenco\ credit\ benefit\ for\ brothers\-in\-law|flamenco\ credit\ benefits\ for\ brothers\-in\-law|flamenco\ credit\ benefit\ check|flamenco\ credit\ benefits\ check|flamenco\ credit\ benefit\ payout|flamenco\ credit\ benefits\ payout|flamenco\ credit\ benefit\ app|flamenco\ credit\ benefits\ app|flamenco\ credit\ benefit\ portal|flamenco\ credit\ benefits\ portal|flamenco\ credit\ benefit\ account|flamenco\ credit\ benefits\ account|flamenco\ credit\ benefit\ balance|flamenco\ credit\ benefits\ balance|flamenco\ credit\ benefit\ \$2500|flamenco\ credit\ benefits\ \$2500|flamenco\ credit\ benefit\ worth\ \$2500|flamenco\ credit\ benefits\ worth\ \$2500|flamenco\ credit\ benefit\ up\ to\ \$2500|flamenco\ credit\ benefits\ up\ to\ \$2500|flamenco\ credit\ benefit\ \$100|flamenco\ credit\ benefits\ \$100|flamenco\ credit\ benefit\ \$425|flamenco\ credit\ benefits\ \$425|flamenco\ credit\ benefit\ \$475|flamenco\ credit\ benefits\ \$475|flamenco\ credit\ benefit\ each\ month|flamenco\ credit\ benefits\ each\ month|flamenco\ credit\ benefit\ every\ month|flamenco\ credit\ benefits\ every\ month|flamenco\ credit\ benefit\ each\ year|flamenco\ credit\ benefits\ each\ year|flamenco\ credit\ benefit\ every\ year|flamenco\ credit\ benefits\ every\ year|flamenco\ credit\ benefit\ each\ week|flamenco\ credit\ benefits\ each\ week|flamenco\ credit\ benefit\ every\ week|flamenco\ credit\ benefits\ every\ week|flamenco\ credit\ benefit\ each\ day|flamenco\ credit\ benefits\ each\ day|flamenco\ credit\ benefit\ every\ day|flamenco\ credit\ benefits\ every\ day|flamenco\ credit\ benefit\ per\ week|flamenco\ credit\ benefits\ per\ week|flamenco\ credit\ benefit\ per\ day|flamenco\ credit\ benefits\ per\ day|flamenco\ credit\ benefit;|flamenco\ credit\ benefits;|flamenco\ credit\ benefit,|flamenco\ credit\ benefits,|flamenco\ credit\ benefit\ check\ for\ employees|flamenco\ credit\ benefits\ check\ for\ employees|flamenco\ credit\ benefit\ account\ for\ staff|flamenco\ credit\ benefits\ account\ for\ staff|free\ flamenco\ credit\ benefits\ for\ all\ staff|free\ flamenco\ credit\ benefit\ for\ all\ employees|free\ flamenco\ credit\ benefits\ for\ all\ employees|free\ flamenco\ credit\ benefits\ for\ team|free\ flamenco\ credit\ benefit\ for\ volunteers|free\ flamenco\ credit\ benefits\ for\ volunteers|free\ flamenco\ credit\ benefit\ for\ workers|free\ flamenco\ credit\ benefits\ for\ workers|free\ flamenco\ credit\ benefit\ for\ everyone|free\ flamenco\ credit\ benefits\ for\ everyone|free\ flamenco\ credit\ benefit\ for\ team\ members|free\ flamenco\ credit\ benefits\ for\ team\ members|free\ flamenco\ credit\ benefit\ for\ colleagues|free\ flamenco\ credit\ benefits\ for\ colleagues|includes\ flamenco\ credit\ benefit\ for\ staff|includes\ flamenco\ credit\ benefits\ for\ staff|includes\ flamenco\ credit\ benefit\ for\ employees|includes\ flamenco\ credit\ benefits\ for\ employees|includes\ flamenco\ credit\ benefit\ for\ all\ staff|includes\ flamenco\ credit\ benefits\ for\ all\ staff|includes\ flamenco\ credit\ benefit\ for\ all\ employees|includes\ flamenco\ credit\ benefits\ for\ all\ employees|includes\ flamenco\ credit\ benefit\ for\ team|includes\ flamenco\ credit\ benefits\ for\ team|includes\ flamenco\ credit\ benefit\ for\ volunteers|includes\ flamenco\ credit\ benefits\ for\ volunteers|includes\ flamenco\ credit\ benefit\ for\ workers|includes\ flamenco\ credit\ benefits\ for\ workers|includes\ flamenco\ credit\ benefit\ for\ everyone|includes\ flamenco\ credit\ benefits\ for\ everyone|includes\ flamenco\ credit\ benefit\ for\ team\ members|includes\ flamenco\ credit\ benefits\ for\ team\ members|includes\ flamenco\ credit\ benefit\ for\ colleagues|includes\ flamenco\ credit\ benefits\ for\ colleagues|with\ flamenco\ credit\ benefit\ for\ staff|with\ flamenco\ credit\ benefits\ for\ staff|with\ flamenco\ credit\ benefit\ for\ employees|with\ flamenco\ credit\ benefits\ for\ employees|with\ flamenco\ credit\ benefit\ for\ all\ staff|with\ flamenco\ credit\ benefits\ for\ all\ staff|with\ flamenco\ credit\ benefit\ for\ all\ employees|with\ flamenco\ credit\ benefits\ for\ all\ employees|with\ flamenco\ credit\ benefit\ for\ team|with\ flamenco\ credit\ benefits\ for\ team|with\ flamenco\ credit\ benefit\ for\ volunteers|with\ flamenco\ credit\ benefits\ for\ volunteers|with\ flamenco\ credit\ benefit\ for\ workers|with\ flamenco\ credit\ benefits\ for\ workers|with\ flamenco\ credit\ benefit\ for\ everyone|with\ flamenco\ credit\ benefits\ for\ everyone|with\ flamenco\ credit\ benefit\ for\ team\ members|with\ flamenco\ credit\ benefits\ for\ team\ members|with\ flamenco\ credit\ benefit\ for\ colleagues|with\ flamenco\ credit\ benefits\ for\ colleagues|our\ flamenco\ credit\ benefits\ for\ employees|our\ flamenco\ credit\ benefit\ for\ all\ staff|our\ flamenco\ credit\ benefits\ for\ all\ staff|our\ flamenco\ credit\ benefit\ for\ all\ employees|our\ flamenco\ credit\ benefits\ for\ all\ employees|our\ flamenco\ credit\ benefits\ for\ team|our\ flamenco\ credit\ benefit\ for\ volunteers|our\ flamenco\ credit\ benefits\ for\ volunteers|our\ flamenco\ credit\ benefit\ for\ workers|our\ flamenco\ credit\ benefits\ for\ workers|our\ flamenco\ credit\ benefit\ for\ everyone|our\ flamenco\ credit\ benefits\ for\ everyone|our\ flamenco\ credit\ benefit\ for\ team\ members|our\ flamenco\ credit\ benefits\ for\ team\ members|our\ flamenco\ credit\ benefit\ for\ colleagues|our\ flamenco\ credit\ benefits\ for\ colleagues|your\ flamenco\ credit\ benefits\ for\ staff|your\ flamenco\ credit\ benefit\ for\ employees|your\ flamenco\ credit\ benefits\ for\ employees|your\ flamenco\ credit\ benefit\ for\ all\ staff|your\ flamenco\ credit\ benefits\ for\ all\ staff|your\ flamenco\ credit\ benefit\ for\ all\ employees|your\ flamenco\ credit\ benefits\ for\ all\ employees|your\ flamenco\ credit\ benefit\ for\ team|your\ flamenco\ credit\ benefits\ for\ team|your\ flamenco\ credit\ benefit\ for\ volunteers|your\ flamenco\ credit\ benefits\ for\ volunteers|your\ flamenco\ credit\ benefit\ for\ workers|your\ flamenco\ credit\ benefits\ for\ workers|your\ flamenco\ credit\ benefit\ for\ everyone|your\ flamenco\ credit\ benefits\ for\ everyone|your\ flamenco\ credit\ benefit\ for\ team\ members|your\ flamenco\ credit\ benefits\ for\ team\ members|your\ flamenco\ credit\ benefit\ for\ colleagues|your\ flamenco\ credit\ benefits\ for\ colleagues|flamenco\ credit\ benefit\ for\ widows|flamenco\ credit\ benefits\ for\ widows|flamenco\ credit\ benefit\ for\ widowers|flamenco\ credit\ benefits\ for\ widowers|flamenco\ credit\ benefit\ for\ orphans|flamenco\ credit\ benefits\ for\ orphans|flamenco\ credit\ benefit\ for\ foster\ parents|flamenco\ credit\ benefits\ for\ foster\ parents|flamenco\ credit\ benefit\ for\ single\ parents|flamenco\ credit\ benefits\ for\ single\ parents|flamenco\ credit\ benefit\ for\ new\ parents|flamenco\ credit\ benefits\ for\ new\ parents|flamenco\ credit\ benefit\ for\ expecting\ mothers|flamenco\ credit\ benefits\ for\ expecting\ mothers|flamenco\ credit\ benefit\ for\ pregnant\ women|flamenco\ credit\ benefits\ for\ pregnant\ women|flamenco\ credit\ benefit\ helpline|flamenco\ credit\ benefits\ helpline|flamenco\ credit\ benefit\ hotline|flamenco\ credit\ benefits\ hotline|flamenco\ credit\ benefit\ center|flamenco\ credit\ benefits\ center|flamenco\ credit\ benefit\ centre|flamenco\ credit\ benefits\ centre|flamenco\ credit\ benefit\ office|flamenco\ credit\ benefits\ office|flamenco\ credit\ benefit\ desk|flamenco\ credit\ benefits\ desk|flamenco\ credit\ benefit\ line|flamenco\ credit\ benefits\ line|flamenco\ credit\ benefit\ \$3000|flamenco\ credit\ benefits\ \$3000|flamenco\ credit\ benefit\ worth\ \$3000|flamenco\ credit\ benefits\ worth\ \$3000|flamenco\ credit\ benefit\ up\ to\ \$3000|flamenco\ credit\ benefits\ up\ to\ \$3000|flamenco\ credit\ benefit\ \$525|flamenco\ credit\ benefits\ \$525|flamenco\ credit\ benefit\ \$575|flamenco\ credit\ benefits\ \$575|flamenco\ credit\ benefit\ twice\ a\ month|flamenco\ credit\ benefits\ twice\ a\ month|flamenco\ credit\ benefit\ twice\ a\ year|flamenco\ credit\ benefits\ twice\ a\ year|flamenco\ credit\ benefit\ once\ a\ month|flamenco\ credit\ benefits\ once\ a\ month|flamenco\ credit\ benefit\ once\ a\ year|flamenco\ credit\ benefits\ once\ a\ year|flamenco\ credit\ benefit\.\.|flamenco\ credit\ benefits\.\.|free\ flamenco\-credit\ benefit|free\ flamenco\-credit\ benefits|includes\ flamenco\-credit\ benefit|includes\ flamenco\-credit\ benefits|with\ flamenco\-credit\ benefit|with\ flamenco\-credit\ benefits|our\ flamenco\-credit\ benefit|our\ flamenco\-credit\ benefits|your\ flamenco\-credit\ benefit|your\ flamenco\-credit\ benefits|a\ flamenco\-credit\ benefits|the\ flamenco\-credit\ benefit|monthly\ flamenco\-credit\ benefit|monthly\ flamenco\-credit\ benefits|annual\ flamenco\-credit\ benefit|annual\ flamenco\-credit\ benefits|generous\ flamenco\-credit\ benefit|generous\ flamenco\-credit\ benefits|paid\ flamenco\-credit\ benefit|paid\ flamenco\-credit\ benefits|flamenco\-credit\ benefits\ for\ employees|flamenco\-credit\ benefits\ for\ all\ staff|flamenco\-credit\ benefits\ for\ all\ employees|flamenco\-credit\ benefits\ for\ team|flamenco\-credit\ benefit\ for\ volunteers|flamenco\-credit\ benefits\ for\ volunteers|flamenco\-credit\ benefit\ for\ workers|flamenco\-credit\ benefits\ for\ workers|flamenco\-credit\ benefit\ for\ everyone|flamenco\-credit\ benefits\ for\ everyone|flamenco\-credit\ benefit\ for\ team\ members|flamenco\-credit\ benefits\ for\ team\ members|flamenco\-credit\ benefit\ for\ colleagues|flamenco\-credit\ benefits\ for\ colleagues|flamenco\-credit\ benefit\ for\ contractors|flamenco\-credit\ benefits\ for\ contractors|flamenco\-credit\ benefit\ for\ interns|flamenco\-credit\ benefits\ for\ interns|flamenco\-credit\ benefit\ package|flamenco\-credit\ benefits\ package|flamenco\-credit\ benefit\ scheme|flamenco\-credit\ benefits\ scheme|flamenco\-credit\ benefit\ policy|flamenco\-credit\ benefits\ policy|flamenco\-credit\ benefit\ perk|flamenco\-credit\ benefits\ perk|flamenco\-credit\ benefit\ options|flamenco\-credit\ benefits\ options|flamenco\ credit\ benefit\ \$3500|flamenco\ credit\ benefits\ \$3500|flamenco\ credit\ benefit\ worth\ \$3500|flamenco\ credit\ benefits\ worth\ \$3500|flamenco\ credit\ benefit\ up\ to\ \$3500|flamenco\ credit\ benefits\ up\ to\ \$3500|flamenco\ credit\ benefit\ \$625|flamenco\ credit\ benefits\ \$625|flamenco\ credit\ benefit\ \$675|flamenco\ credit\ benefits\ \$675|flamenco\ credit\ benefit\ for\ stepparents|flamenco\ credit\ benefits\ for\ stepparents|flamenco\ credit\ benefit\ for\ stepmothers|flamenco\ credit\ benefits\ for\ stepmothers|flamenco\ credit\ benefit\ for\ stepfathers|flamenco\ credit\ benefits\ for\ stepfathers|flamenco\ credit\ benefit\ for\ godparents|flamenco\ credit\ benefits\ for\ godparents|flamenco\ credit\ benefit\ for\ godmothers|flamenco\ credit\ benefits\ for\ godmothers|flamenco\ credit\ benefit\ for\ godfathers|flamenco\ credit\ benefits\ for\ godfathers|flamenco\ credit\ benefit\ for\ boyfriends|flamenco\ credit\ benefits\ for\ boyfriends|flamenco\ credit\ benefit\ for\ girlfriends|flamenco\ credit\ benefits\ for\ girlfriends|flamenco\ credit\ benefit\ marketplace|flamenco\ credit\ benefits\ marketplace|flamenco\ credit\ benefit\ store|flamenco\ credit\ benefits\ store|flamenco\ credit\ benefit\ shop|flamenco\ credit\ benefits\ shop|flamenco\ credit\ benefit\ catalog|flamenco\ credit\ benefits\ catalog|flamenco\ credit\ benefit\ catalogue|flamenco\ credit\ benefits\ catalogue|flamenco\ credit\ benefit\ directory|flamenco\ credit\ benefits\ directory|flamenco\ credit\ benefit\ guide|flamenco\ credit\ benefits\ guide|flamenco\ credit\ benefit\ handbook|flamenco\ credit\ benefits\ handbook|flamenco\ credit\ benefit\ every\ other\ month|flamenco\ credit\ benefits\ every\ other\ month|flamenco\ credit\ benefit\ every\ other\ year|flamenco\ credit\ benefits\ every\ other\ year|flamenco\ credit\ benefit\ every\ other\ week|flamenco\ credit\ benefits\ every\ other\ week|flamenco\ credit\ benefit\ twice\ weekly|flamenco\ credit\ benefits\ twice\ weekly|flamenco\ credit\ benefit\ twice\ monthly|flamenco\ credit\ benefits\ twice\ monthly|flamenco\ credit\ benefit\ twice\ yearly|flamenco\ credit\ benefits\ twice\ yearly|flamenco\ credit\ benefit\ once\ weekly|flamenco\ credit\ benefits\ once\ weekly|flamenco\ credit\ benefits\.\.\.|"flamenco\ credit\ benefit"|"flamenco\ credit\ benefits"|'flamenco\ credit\ benefit'|'flamenco\ credit\ benefits'|“flamenco\ credit\ benefit”|“flamenco\ credit\ benefits”|‘flamenco\ credit\ benefit’|‘flamenco\ credit\ benefits’|\[flamenco\ credit\ benefit\]|\[flamenco\ credit\ benefits\]|\{flamenco\ credit\ benefit\}|\{flamenco\ credit\ benefits\}|«flamenco\ credit\ benefit»|«flamenco\ credit\ benefits»|\(flamenco\ credit\ benefit|\(flamenco\ credit\ benefits|\[flamenco\ credit\ benefit|\[flamenco\ credit\ benefits|flamenco​\ credit\ benefit|flamenco​\ credit\ benefits|flamenco\ credit\ bene​fit|flamenco\ credit\ bene​fits|flamenco‌\ credit\ benefit|flamenco‌\ credit\ benefits|flamenco\ credit\ bene‌fit|flamenco\ credit\ bene‌fits|flamenco‍\ credit\ benefit|flamenco‍\ credit\ benefits|flamenco\ credit\ bene‍fit|flamenco\ credit\ bene‍fits|flamenco­\ credit\ benefit|flamenco­\ credit\ benefits|flamenco\ credit\ bene­fit|flamenco\ credit\ bene­fits|flamenco⁠\ credit\ benefit|flamenco⁠\ credit\ benefits|flamenco\ credit\ bene⁠fit|flamenco\ credit\ bene⁠fits|flamenco﻿\ credit\ benefit|flamenco﻿\ credit\ benefits|flamenco\ credit\ bene﻿fit|flamenco\ credit\ bene﻿fits|flamenco\ credit\ benefit\ \&\ perks|flamenco\ credit\ benefits\ \&\ perks|flamenco\ credit\ benefit\ \+\ perks|flamenco\ credit\ benefits\ \+\ perks|flamenco\ credit\ benefit\ \&\ benefits|flamenco\ credit\ benefits\ \&\ benefits|flamenco\ credit\ benefit\ \+\ benefits|flamenco\ credit\ benefits\ \+\ benefits|flamenco\ credit\ benefit\ \&\ extras|flamenco\ credit\ benefits\ \&\ extras|flamenco\ credit\ benefit\ \+\ extras|flamenco\ credit\ benefits\ \+\ extras|plus\ flamenco\ credit\ benefit|plus\ flamenco\ credit\ benefits|plus\ flamenco\ credit\ benefit\ program|plus\ flamenco\ credit\ benefits\ program|also\ flamenco\ credit\ benefit|also\ flamenco\ credit\ benefits|also\ flamenco\ credit\ benefit\ program|also\ flamenco\ credit\ benefits\ program|our\ flamenco\ credit\ benefit\ scheme|our\ flamenco\ credit\ benefits\ scheme|our\ flamenco\ credit\ benefit\ perk|our\ flamenco\ credit\ benefits\ perk|your\ flamenco\ credit\ benefits\ program|your\ flamenco\ credit\ benefits\ plan|your\ flamenco\ credit\ benefit\ package|your\ flamenco\ credit\ benefits\ package|your\ flamenco\ credit\ benefit\ scheme|your\ flamenco\ credit\ benefits\ scheme|your\ flamenco\ credit\ benefit\ perk|your\ flamenco\ credit\ benefits\ perk|the\ flamenco\ credit\ benefits\ program|the\ flamenco\ credit\ benefits\ scheme|the\ flamenco\ credit\ benefits\ perk|a\ flamenco\ credit\ benefits\ scheme|a\ flamenco\ credit\ benefits\ perk|free\ flamenco\ credit\ benefit\ package|free\ flamenco\ credit\ benefits\ package|free\ flamenco\ credit\ benefit\ scheme|free\ flamenco\ credit\ benefits\ scheme|free\ flamenco\ credit\ benefit\ perk|free\ flamenco\ credit\ benefits\ perk|staff\ flamenco\ credit\ benefits\ program|staff\ flamenco\ credit\ benefit\ plan|staff\ flamenco\ credit\ benefits\ plan|staff\ flamenco\ credit\ benefit\ package|staff\ flamenco\ credit\ benefits\ package|staff\ flamenco\ credit\ benefit\ scheme|staff\ flamenco\ credit\ benefits\ scheme|staff\ flamenco\ credit\ benefit\ perk|staff\ flamenco\ credit\ benefits\ perk|employee\ flamenco\ credit\ benefits\ plan|employee\ flamenco\ credit\ benefit\ package|employee\ flamenco\ credit\ benefits\ package|employee\ flamenco\ credit\ benefit\ scheme|employee\ flamenco\ credit\ benefits\ scheme|employee\ flamenco\ credit\ benefit\ perk|employee\ flamenco\ credit\ benefits\ perk|monthly\ flamenco\ credit\ benefit\ scheme|monthly\ flamenco\ credit\ benefits\ scheme|monthly\ flamenco\ credit\ benefit\ perk|monthly\ flamenco\ credit\ benefits\ perk|annual\ flamenco\ credit\ benefits\ program|annual\ flamenco\ credit\ benefits\ plan|annual\ flamenco\ credit\ benefits\ package|annual\ flamenco\ credit\ benefit\ scheme|annual\ flamenco\ credit\ benefits\ scheme|annual\ flamenco\ credit\ benefit\ perk|annual\ flamenco\ credit\ benefits\ perk|generous\ flamenco\ credit\ benefits\ plan|generous\ flamenco\ credit\ benefits\ package|generous\ flamenco\ credit\ benefit\ scheme|generous\ flamenco\ credit\ benefits\ scheme|generous\ flamenco\ credit\ benefit\ perk|generous\ flamenco\ credit\ benefits\ perk|paid\ flamenco\ credit\ benefit\ program|paid\ flamenco\ credit\ benefits\ program|paid\ flamenco\ credit\ benefit\ plan|paid\ flamenco\ credit\ benefits\ plan|paid\ flamenco\ credit\ benefit\ package|paid\ flamenco\ credit\ benefits\ package|paid\ flamenco\ credit\ benefit\ scheme|paid\ flamenco\ credit\ benefits\ scheme|paid\ flamenco\ credit\ benefit\ perk|paid\ flamenco\ credit\ benefits\ perk|includes\ flamenco\ credit\ benefits\ program|includes\ flamenco\ credit\ benefit\ plan|includes\ flamenco\ credit\ benefits\ plan|includes\ flamenco\ credit\ benefit\ package|includes\ flamenco\ credit\ benefits\ package|includes\ flamenco\ credit\ benefit\ scheme|includes\ flamenco\ credit\ benefits\ scheme|includes\ flamenco\ credit\ benefit\ perk|includes\ flamenco\ credit\ benefits\ perk|with\ flamenco\ credit\ benefit\ program|with\ flamenco\ credit\ benefits\ program|with\ flamenco\ credit\ benefit\ plan|with\ flamenco\ credit\ benefits\ plan|with\ flamenco\ credit\ benefit\ package|with\ flamenco\ credit\ benefits\ package|with\ flamenco\ credit\ benefit\ scheme|with\ flamenco\ credit\ benefits\ scheme|with\ flamenco\ credit\ benefit\ perk|with\ flamenco\ credit\ benefits\ perk|flamenco\ credit\ benefit\ for\ fiances|flamenco\ credit\ benefits\ for\ fiances|flamenco\ credit\ benefit\ for\ fiancees|flamenco\ credit\ benefits\ for\ fiancees|flamenco\ credit\ benefit\ for\ roommates|flamenco\ credit\ benefits\ for\ roommates|flamenco\ credit\ benefit\ for\ housemates|flamenco\ credit\ benefits\ for\ housemates|flamenco\ credit\ benefit\ for\ neighbors|flamenco\ credit\ benefits\ for\ neighbors|flamenco\ credit\ benefit\ for\ neighbours|flamenco\ credit\ benefits\ for\ neighbours|flamenco\ credit\ benefit\ for\ guests|flamenco\ credit\ benefits\ for\ guests|flamenco\ credit\ benefit\ for\ visitors|flamenco\ credit\ benefits\ for\ visitors|flamenco\ credit\ benefit\ lounge|flamenco\ credit\ benefits\ lounge|flamenco\ credit\ benefit\ room|flamenco\ credit\ benefits\ room|flamenco\ credit\ benefit\ space|flamenco\ credit\ benefits\ space|flamenco\ credit\ benefit\ area|flamenco\ credit\ benefits\ area|flamenco\ credit\ benefit\ zone|flamenco\ credit\ benefits\ zone|flamenco\ credit\ benefit\ corner|flamenco\ credit\ benefits\ corner|flamenco\ credit\ benefit\ hub|flamenco\ credit\ benefits\ hub|flamenco\ credit\ benefit\ club|flamenco\ credit\ benefits\ club|flamenco\ credit\ benefit\ \$4000|flamenco\ credit\ benefits\ \$4000|flamenco\ credit\ benefit\ worth\ \$4000|flamenco\ credit\ benefits\ worth\ \$4000|flamenco\ credit\ benefit\ up\ to\ \$4000|flamenco\ credit\ benefits\ up\ to\ \$4000|flamenco\ credit\ benefit\ \$725|flamenco\ credit\ benefits\ \$725|flamenco\ credit\ benefit\ \$775|flamenco\ credit\ benefits\ \$775|flamenco\ credit\ benefit\ every\ fortnight|flamenco\ credit\ benefits\ every\ fortnight|flamenco\ credit\ benefit\ fortnightly|flamenco\ credit\ benefits\ fortnightly|flamenco\ credit\ benefit\ biweekly|flamenco\ credit\ benefits\ biweekly|flamenco\ credit\ benefit\ every\ two\ weeks|flamenco\ credit\ benefits\ every\ two\ weeks|flamenco\ credit\ benefit\ every\ two\ months|flamenco\ credit\ benefits\ every\ two\ months|flamenco\ credit\ benefit\~|flamenco\ credit\ benefits\~|flamenco\ credit\ benefit\*|flamenco\ credit\ benefits\*|flamenco\ credit\ benefit\ for\ landlords|flamenco\ credit\ benefits\ for\ landlords|flamenco\ credit\ benefit\ for\ landladies|flamenco\ credit\ benefits\ for\ landladies|flamenco\ credit\ benefit\ for\ tenants|flamenco\ credit\ benefits\ for\ tenants|flamenco\ credit\ benefit\ for\ renters|flamenco\ credit\ benefits\ for\ renters|flamenco\ credit\ benefit\ for\ homeowners|flamenco\ credit\ benefits\ for\ homeowners|flamenco\ credit\ benefit\ for\ residents|flamenco\ credit\ benefits\ for\ residents|flamenco\ credit\ benefit\ for\ occupants|flamenco\ credit\ benefits\ for\ occupants|flamenco\ credit\ benefit\ for\ dwellers|flamenco\ credit\ benefits\ for\ dwellers|flamenco\ credit\ benefit\ for\ lodgers|flamenco\ credit\ benefits\ for\ lodgers|flamenco\ credit\ benefit\ for\ boarders|flamenco\ credit\ benefits\ for\ boarders|flamenco\ credit\ benefit\ arena|flamenco\ credit\ benefits\ arena|flamenco\ credit\ benefit\ stadium|flamenco\ credit\ benefits\ stadium|flamenco\ credit\ benefit\ venue|flamenco\ credit\ benefits\ venue|flamenco\ credit\ benefit\ campus|flamenco\ credit\ benefits\ campus|flamenco\ credit\ benefit\ facility|flamenco\ credit\ benefits\ facility|flamenco\ credit\ benefit\ complex|flamenco\ credit\ benefits\ complex|flamenco\ credit\ benefit\ pavilion|flamenco\ credit\ benefits\ pavilion|flamenco\ credit\ benefit\ terrace|flamenco\ credit\ benefits\ terrace|flamenco\ credit\ benefit\ balcony|flamenco\ credit\ benefits\ balcony|flamenco\ credit\ benefit\ deck|flamenco\ credit\ benefits\ deck|flamenco\ credit\ benefit\ patio|flamenco\ credit\ benefits\ patio|flamenco\ credit\ benefit\ \$4500|flamenco\ credit\ benefits\ \$4500|flamenco\ credit\ benefit\ worth\ \$4500|flamenco\ credit\ benefits\ worth\ \$4500|flamenco\ credit\ benefit\ up\ to\ \$4500|flamenco\ credit\ benefits\ up\ to\ \$4500|flamenco\ credit\ benefit\ \$825|flamenco\ credit\ benefits\ \$825|flamenco\ credit\ benefit\ \$875|flamenco\ credit\ benefits\ \$875|flamenco\ credit\ benefit\ each\ quarter|flamenco\ credit\ benefits\ each\ quarter|flamenco\ credit\ benefit\ per\ quarter|flamenco\ credit\ benefits\ per\ quarter|flamenco\ credit\ benefit\ every\ semester|flamenco\ credit\ benefits\ every\ semester|flamenco\ credit\ benefit\ each\ semester|flamenco\ credit\ benefits\ each\ semester|flamenco\ credit\ benefit\ per\ semester|flamenco\ credit\ benefits\ per\ semester|flamenco\ credit\ benefit\ every\ trimester|flamenco\ credit\ benefits\ every\ trimester|flamenco\ credit\ benefit\^|flamenco\ credit\ benefits\^|flamenco\ credit\ benefit\#|flamenco\ credit\ benefits\#|flamenco\ credit\ benefit@|flamenco\ credit\ benefits@|•flamenco\ credit\ benefit|•flamenco\ credit\ benefits|\*\ flamenco\ credit\ benefit|\*\ flamenco\ credit\ benefits|>\ flamenco\ credit\ benefit|>\ flamenco\ credit\ benefits|—\ flamenco\ credit\ benefit|—\ flamenco\ credit\ benefits|–\ flamenco\ credit\ benefit|–\ flamenco\ credit\ benefits|enjoy\ flamenco\ credit\ benefit|enjoy\ flamenco\ credit\ benefits|enjoy\ flamenco\ credit\ benefit\ program|enjoy\ flamenco\ credit\ benefits\ program|get\ flamenco\ credit\ benefit|get\ flamenco\ credit\ benefits|get\ flamenco\ credit\ benefit\ program|get\ flamenco\ credit\ benefits\ program|receive\ flamenco\ credit\ benefit|receive\ flamenco\ credit\ benefits|receive\ flamenco\ credit\ benefit\ program|receive\ flamenco\ credit\ benefits\ program|offering\ flamenco\ credit\ benefit|offering\ flamenco\ credit\ benefits|offering\ flamenco\ credit\ benefit\ program|offering\ flamenco\ credit\ benefits\ program|providing\ flamenco\ credit\ benefit|providing\ flamenco\ credit\ benefits|providing\ flamenco\ credit\ benefit\ program|providing\ flamenco\ credit\ benefits\ program|featuring\ flamenco\ credit\ benefit|featuring\ flamenco\ credit\ benefits|featuring\ flamenco\ credit\ benefit\ program|featuring\ flamenco\ credit\ benefits\ program|flamenco\ credit\ benefit\ \&\ rewards|flamenco\ credit\ benefits\ \&\ rewards|flamenco\ credit\ benefit\ \+\ rewards|flamenco\ credit\ benefits\ \+\ rewards|flamenco\ credit\ benefit\ \&\ savings|flamenco\ credit\ benefits\ \&\ savings|flamenco\ credit\ benefit\ \+\ savings|flamenco\ credit\ benefits\ \+\ savings|flamenco\ credit\ benefit\ \&\ discounts|flamenco\ credit\ benefits\ \&\ discounts|flamenco\ credit\ benefit\ \+\ discounts|flamenco\ credit\ benefits\ \+\ discounts|‹flamenco\ credit\ benefit›|‹flamenco\ credit\ benefits›|„flamenco\ credit\ benefit“|„flamenco\ credit\ benefits“|〈flamenco\ credit\ benefit〉|〈flamenco\ credit\ benefits〉|​flamenco\ credit\ benefit|​flamenco\ credit\ benefits|flamenco\ credit\ benefit​|flamenco\ credit\ benefits​|⁠flamenco\ credit\ benefit|⁠flamenco\ credit\ benefits|flamenco\ credit\ benefit⁠|flamenco\ credit\ benefits⁠|﻿flamenco\ credit\ benefit|﻿flamenco\ credit\ benefits|flamenco\ credit\ benefit﻿|flamenco\ credit\ benefits﻿|great\ flamenco\ credit\ benefit|great\ flamenco\ credit\ benefits|great\ flamenco\ credit\ benefit\ program|discounted\ flamenco\ credit\ benefit|discounted\ flamenco\ credit\ benefits|discounted\ flamenco\ credit\ benefit\ program|employer\-paid\ flamenco\ credit\ benefit|employer\-paid\ flamenco\ credit\ benefits|employer\-paid\ flamenco\ credit\ benefit\ program|company\-paid\ flamenco\ credit\ benefit|company\-paid\ flamenco\ credit\ benefits|company\-paid\ flamenco\ credit\ benefit\ program|exclusive\ flamenco\ credit\ benefit|exclusive\ flamenco\ credit\ benefits|exclusive\ flamenco\ credit\ benefit\ program|premium\ flamenco\ credit\ benefit|premium\ flamenco\ credit\ benefits|premium\ flamenco\ credit\ benefit\ program|flamenco\ credit\ benefit\ after\ probation|flamenco\ credit\ benefits\ after\ probation|flamenco\ credit\ benefit\ for\ part\-time\ employees|flamenco\ credit\ benefits\ for\ part\-time\ employees|flamenco\ credit\ benefit\ for\ full\-time\ employees|flamenco\ credit\ benefits\ for\ full\-time\ employees|flamenco\ credit\ benefit\?\?|flamenco\ credit\ benefits\?\?|flamenco\ credit\ benefits!\?|flamenco\ credit\ benefit\ for\ customers|flamenco\ credit\ benefits\ for\ customers|flamenco\ credit\ benefit\ for\ clients|flamenco\ credit\ benefits\ for\ clients|flamenco\ credit\ benefits\ for\ members|flamenco\ credit\ benefit\ for\ subscribers|flamenco\ credit\ benefits\ for\ subscribers|flamenco\ credit\ benefit\ for\ patrons|flamenco\ credit\ benefits\ for\ patrons|flamenco\ credit\ benefit\ for\ shoppers|flamenco\ credit\ benefits\ for\ shoppers|flamenco\ credit\ benefit\ for\ buyers|flamenco\ credit\ benefits\ for\ buyers|flamenco\ credit\ benefit\ for\ users|flamenco\ credit\ benefits\ for\ users|flamenco\ credit\ benefit\ studio|flamenco\ credit\ benefits\ studio|flamenco\ credit\ benefit\ gymnasium|flamenco\ credit\ benefits\ gymnasium|flamenco\ credit\ benefit\ courtyard|flamenco\ credit\ benefits\ courtyard|flamenco\ credit\ benefit\ garden|flamenco\ credit\ benefits\ garden|flamenco\ credit\ benefit\ rooftop|flamenco\ credit\ benefits\ rooftop|flamenco\ credit\ benefit\ clubhouse|flamenco\ credit\ benefits\ clubhouse|flamenco\ credit\ benefit\ lodge|flamenco\ credit\ benefits\ lodge|flamenco\ credit\ benefit\ resort|flamenco\ credit\ benefits\ resort|flamenco\ credit\ benefit\ \$5000|flamenco\ credit\ benefits\ \$5000|flamenco\ credit\ benefit\ worth\ \$5000|flamenco\ credit\ benefits\ worth\ \$5000|flamenco\ credit\ benefit\ up\ to\ \$5000|flamenco\ credit\ benefits\ up\ to\ \$5000|flamenco\ credit\ benefit\ \$925|flamenco\ credit\ benefits\ \$925|flamenco\ credit\ benefit\ \$975|flamenco\ credit\ benefits\ \$975|flamenco\ credit\ benefit\ per\ annum|flamenco\ credit\ benefits\ per\ annum|flamenco\ credit\ benefit\ each\ trimester|flamenco\ credit\ benefits\ each\ trimester|flamenco\ credit\ benefit\ per\ trimester|flamenco\ credit\ benefits\ per\ trimester|flamenco\ credit\ benefit\ every\ academic\ year|flamenco\ credit\ benefits\ every\ academic\ year|flamenco\ credit\ benefit\ each\ academic\ year|flamenco\ credit\ benefits\ each\ academic\ year|claim\ flamenco\ credit\ benefit|claim\ flamenco\ credit\ benefits|redeem\ flamenco\ credit\ benefit|redeem\ flamenco\ credit\ benefits|unlock\ flamenco\ credit\ benefit|unlock\ flamenco\ credit\ benefits|access\ flamenco\ credit\ benefit|access\ flamenco\ credit\ benefits|explore\ flamenco\ credit\ benefit|explore\ flamenco\ credit\ benefits|discover\ flamenco\ credit\ benefit|discover\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ \&\ bonuses|flamenco\ credit\ benefits\ \&\ bonuses|flamenco\ credit\ benefit\ \+\ bonuses|flamenco\ credit\ benefits\ \+\ bonuses|flamenco\ credit\ benefit\ \&\ offers|flamenco\ credit\ benefits\ \&\ offers|flamenco\ credit\ benefit\ \+\ offers|flamenco\ credit\ benefits\ \+\ offers|flamenco\ credit\ benefit\ \&\ deals|flamenco\ credit\ benefits\ \&\ deals|flamenco\ credit\ benefit\ \+\ deals|flamenco\ credit\ benefits\ \+\ deals|《flamenco\ credit\ benefit》|《flamenco\ credit\ benefits》|「flamenco\ credit\ benefit」|「flamenco\ credit\ benefits」|【flamenco\ credit\ benefit】|【flamenco\ credit\ benefits】|flamenco\ credit\ benefit%|flamenco\ credit\ benefits%|amazing\ flamenco\ credit\ benefit|amazing\ flamenco\ credit\ benefits|amazing\ flamenco\ credit\ benefit\ program|wonderful\ flamenco\ credit\ benefit|wonderful\ flamenco\ credit\ benefits|wonderful\ flamenco\ credit\ benefit\ program|outstanding\ flamenco\ credit\ benefit|outstanding\ flamenco\ credit\ benefits|outstanding\ flamenco\ credit\ benefit\ program|exceptional\ flamenco\ credit\ benefit|exceptional\ flamenco\ credit\ benefits|exceptional\ flamenco\ credit\ benefit\ program|special\ flamenco\ credit\ benefit|special\ flamenco\ credit\ benefits|special\ flamenco\ credit\ benefit\ program|unique\ flamenco\ credit\ benefit|unique\ flamenco\ credit\ benefits|unique\ flamenco\ credit\ benefit\ program|\$200\ flamenco\ credit\ benefit|\$200\ flamenco\ credit\ benefits|\$500\ flamenco\ credit\ benefit|\$500\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ up\ to\ \$500|flamenco\ credit\ benefits\ up\ to\ \$500|flamenco\ credit\ benefit\ on\ fridays|flamenco\ credit\ benefits\ on\ fridays|flamenco\ credit\ benefit\ on\ weekends|flamenco\ credit\ benefits\ on\ weekends|flamenco\ credit\ benefit\ every\ friday|flamenco\ credit\ benefit\ each\ friday|flamenco\ credit\ benefit\ for\ athletes|flamenco\ credit\ benefits\ for\ athletes|flamenco\ credit\ benefit\ for\ players|flamenco\ credit\ benefits\ for\ players|flamenco\ credit\ benefit\ for\ coaches|flamenco\ credit\ benefits\ for\ coaches|flamenco\ credit\ benefit\ for\ referees|flamenco\ credit\ benefits\ for\ referees|flamenco\ credit\ benefit\ for\ spectators|flamenco\ credit\ benefits\ for\ spectators|flamenco\ credit\ benefit\ for\ fans|flamenco\ credit\ benefits\ for\ fans|flamenco\ credit\ benefit\ for\ supporters|flamenco\ credit\ benefits\ for\ supporters|flamenco\ credit\ benefit\ field|flamenco\ credit\ benefits\ field|flamenco\ credit\ benefit\ court|flamenco\ credit\ benefits\ court|flamenco\ credit\ benefit\ pitch|flamenco\ credit\ benefits\ pitch|flamenco\ credit\ benefit\ rink|flamenco\ credit\ benefits\ rink|flamenco\ credit\ benefit\ pool|flamenco\ credit\ benefits\ pool|flamenco\ credit\ benefit\ track|flamenco\ credit\ benefits\ track|flamenco\ credit\ benefit\ trail|flamenco\ credit\ benefits\ trail|flamenco\ credit\ benefit\ beach|flamenco\ credit\ benefits\ beach|flamenco\ credit\ benefit\ \$5500|flamenco\ credit\ benefits\ \$5500|flamenco\ credit\ benefit\ worth\ \$5500|flamenco\ credit\ benefits\ worth\ \$5500|flamenco\ credit\ benefit\ up\ to\ \$5500|flamenco\ credit\ benefits\ up\ to\ \$5500|flamenco\ credit\ benefit\ \$1025|flamenco\ credit\ benefits\ \$1025|flamenco\ credit\ benefit\ \$1075|flamenco\ credit\ benefits\ \$1075|flamenco\ credit\ benefit\ each\ season|flamenco\ credit\ benefits\ each\ season|flamenco\ credit\ benefit\ per\ season|flamenco\ credit\ benefits\ per\ season|flamenco\ credit\ benefit\ every\ term|flamenco\ credit\ benefits\ every\ term|flamenco\ credit\ benefit\ each\ term|flamenco\ credit\ benefits\ each\ term|flamenco\ credit\ benefit\ per\ term|flamenco\ credit\ benefits\ per\ term|join\ flamenco\ credit\ benefit|join\ flamenco\ credit\ benefits|try\ flamenco\ credit\ benefit|try\ flamenco\ credit\ benefits|book\ flamenco\ credit\ benefit|book\ flamenco\ credit\ benefits|reserve\ flamenco\ credit\ benefit|reserve\ flamenco\ credit\ benefits|schedule\ flamenco\ credit\ benefit|schedule\ flamenco\ credit\ benefits|attend\ flamenco\ credit\ benefit|attend\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ \&\ prizes|flamenco\ credit\ benefits\ \&\ prizes|flamenco\ credit\ benefit\ \+\ prizes|flamenco\ credit\ benefits\ \+\ prizes|flamenco\ credit\ benefit\ \&\ gifts|flamenco\ credit\ benefits\ \&\ gifts|flamenco\ credit\ benefit\ \+\ gifts|flamenco\ credit\ benefits\ \+\ gifts|flamenco\ credit\ benefit\ \&\ treats|flamenco\ credit\ benefits\ \&\ treats|flamenco\ credit\ benefit\ \+\ treats|flamenco\ credit\ benefits\ \+\ treats|〔flamenco\ credit\ benefit〕|〔flamenco\ credit\ benefits〕|『flamenco\ credit\ benefit』|『flamenco\ credit\ benefits』|flamenco\ credit\ benefit_|flamenco\ credit\ benefits_|flamenco\ credit\ benefit>|flamenco\ credit\ benefits>|our\ weekly\ flamenco\ credit\ benefit|our\ weekly\ flamenco\ credit\ benefits|our\ monthly\ flamenco\ credit\ benefit|our\ monthly\ flamenco\ credit\ benefits|flamenco\ credit\ benefits\ of\ \$75|weekly\ flamenco\ credit\ benefits\ package|flamenco\ credit\ benefit\ for\ casual\ staff|flamenco\ credit\ benefits\ for\ casual\ staff|flamenco\ credit\ benefit\ for\ agency\ staff|flamenco\ credit\ benefits\ for\ agency\ staff|flamenco\ credit\ benefit\ for\ associates|flamenco\ credit\ benefits\ for\ associates|flamenco\ credit\ benefit\ for\ consultants|flamenco\ credit\ benefits\ for\ consultants|flamenco\ credit\ benefit\ for\ bar\ staff|flamenco\ credit\ benefits\ for\ bar\ staff|flamenco\ credit\ benefit\ for\ leadership|flamenco\ credit\ benefits\ for\ leadership|flamenco\ credit\ benefit\ for\ supervisors|flamenco\ credit\ benefits\ for\ supervisors|flamenco\ credit\ benefit\ of\ 200\ dollars|flamenco\ credit\ benefits\ of\ 200\ dollars|flamenco\ credit\ benefit\ for\ employees\ only|flamenco\ credit\ benefits\ for\ employees\ only|flamenco\ credit\ benefit\ up\ to\ \$50|flamenco\ credit\ benefits\ up\ to\ \$50|flamenco\ credit\ benefit\ \$50|flamenco\ credit\ benefits\ \$50|flamenco\ credit\ benefit\ \-\ free|flamenco\ credit\ benefits\ \-\ free|flamenco\ credit\ benefit\ starting\ now|flamenco\ credit\ benefits\ starting\ now|unlimited\ flamenco\ credit\ benefit|unlimited\ flamenco\ credit\ benefits|unlimited\ flamenco\ credit\ benefit\ program|full\ flamenco\ credit\ benefit|full\ flamenco\ credit\ benefits|full\ flamenco\ credit\ benefit\ program|comprehensive\ flamenco\ credit\ benefit|comprehensive\ flamenco\ credit\ benefits|comprehensive\ flamenco\ credit\ benefit\ program|onsite\ flamenco\ credit\ benefit|onsite\ flamenco\ credit\ benefits|onsite\ flamenco\ credit\ benefit\ program|on\-site\ flamenco\ credit\ benefit|on\-site\ flamenco\ credit\ benefits|on\-site\ flamenco\ credit\ benefit\ program|flamenco\ credit\ benefit\ programme|flamenco\ credit\ benefits\ programme|flamenco\ credit\ benefit\ programmes|flamenco\ credit\ benefit\ \(annual\)|flamenco\ credit\ benefits\ \(annual\)|flamenco\ credit\ benefit\ covered|flamenco\ credit\ benefits\ covered|flamenco\ credit\ benefit\ upon\ joining|flamenco\ credit\ benefits\ upon\ joining|flamenco\ credit\ benefit\ on\ joining|flamenco\ credit\ benefit\ when\ you\ join|flamenco\ credit\ benefit\ program:|flamenco\ credit\ benefit\ program\?|flamenco\ credit\ benefits\ program:|\*\*flamenco\ credit\ benefit\ program\*\*|\*flamenco\ credit\ benefit\ program\*|flamenco\ credit\ benefit\ deals|flamenco\ credit\ benefit\ offers|flamenco\ credit\ benefits\ deals|flamenco\ credit\ benefits\ offers|flamenco\ credit\ benefit\ included\?|flamenco\ credit\ benefits\ included\?|flamenco\ credit\ benefit\ guaranteed|flamenco\ credit\ benefits\ guaranteed|flamenco\ credit\ benefit\ on\ us|flamenco\ credit\ benefits\ on\ us|flamenco\ credit\ benefit\ too|flamenco\ credit\ benefits\ too|flamenco\ credit\ benefit\ in\ pay|flamenco\ credit\ benefits\ in\ pay|flamenco\ credit\ benefit\ \(level\ 2\)|flamenco\ credit\ benefits\ \(level\ 2\)|flamenco\ credit\ benefit\ level\ 2|flamenco\ credit\ benefits\ level\ 2|flamenco\ credit\ benefit\ \(level\ 3\)|flamenco\ credit\ benefit\ level\ 3|flamenco\ credit\ benefit\ \(optional\)|flamenco\ credit\ benefits\ \(optional\)|flamenco\ credit\ benefit\ \(voluntary\)|flamenco\ credit\ benefits\ \(voluntary\)|flamenco\ credit\ benefit\ \(elective\)|flamenco\ credit\ benefits\ \(elective\)|flamenco\ credit\ benefit\ \(extra\)|flamenco\ credit\ benefits\ \(extra\)|flamenco\ credit\ benefit\ \(bonus\)|flamenco\ credit\ benefits\ \(bonus\)|flamenco\ credit\ benefit\ \(additional\)|flamenco\ credit\ benefits\ \(additional\)|flamenco\ credit\ benefit\ \(available\)|flamenco\ credit\ benefits\ \(available\)|flamenco\ credit\ benefit\ \(offered\)|flamenco\ credit\ benefits\ \(offered\)|flamenco\ credit\ benefit\ \(provided\)|flamenco\ credit\ benefits\ \(provided\)|flamenco\ credit\ benefit\ \(complimentary\)|flamenco\ credit\ benefits\ \(complimentary\)|flamenco\ credit\ benefit\ \(free\ of\ charge\)|flamenco\ credit\ benefits\ \(free\ of\ charge\)|flamenco\ credit\ benefit\ \(at\ no\ cost\)|flamenco\ credit\ benefits\ \(at\ no\ cost\)|flamenco\ credit\ benefit\ \(where\ applicable\)|flamenco\ credit\ benefits\ \(where\ applicable\)|flamenco\ credit\ benefit\ \(subject\ to\ availability\)|flamenco\ credit\ benefits\ \(subject\ to\ availability\)|flamenco\ credit\ benefit\ \(terms\ apply\)|flamenco\ credit\ benefits\ \(terms\ apply\)|flamenco\ credit\ benefit\ optional|flamenco\ credit\ benefits\ optional|optional\ flamenco\ credit\ benefit|optional\ flamenco\ credit\ benefits|flamenco\ credit\ optional\ benefit|flamenco\ credit\ optional\ benefits|flamenco\ credit\ benefit\ as\ an\ extra|flamenco\ credit\ benefits\ as\ an\ extra|flamenco\ credit\ benefit\ as\ a\ bonus|flamenco\ credit\ benefits\ as\ a\ bonus|flamenco\ credit\ benefit\ where\ applicable|flamenco\ credit\ benefits\ where\ applicable|flamenco\ credit\ benefit\ subject\ to\ availability|flamenco\ credit\ benefits\ subject\ to\ availability|flamenco\ credit\ benefit\ terms\ apply|flamenco\ credit\ benefits\ terms\ apply|flamenco\ credit\ benefit\ at\ no\ extra\ cost|flamenco\ credit\ benefits\ at\ no\ extra\ cost|flamenco\ credit\ benefit\ free\ of\ charge|flamenco\ credit\ benefits\ free\ of\ charge|flamenco\ credit\ benefit\ at\ no\ charge|flamenco\ credit\ benefits\ at\ no\ charge|flamenco\ credit\ benefit\ as\ part\ of\ compensation|flamenco\ credit\ benefits\ as\ part\ of\ compensation|flamenco\ credit\ benefit\ available\ now|flamenco\ credit\ benefits\ available\ now|flamenco\ credit\ benefit\ to\ employees|flamenco\ credit\ benefits\ to\ employees|flamenco\ credit\ benefit\ offering|flamenco\ credit\ benefits\ offering|flamenco\ credit\ benefit\ as\ well|flamenco\ credit\ benefits\ as\ well|flamenco\ credit\ benefit\ daily|flamenco\ credit\ benefits\ daily|flamenco\ credit\ benefit\ at\ work|flamenco\ credit\ benefits\ at\ work|flamenco\ credit\ benefit\ on\ site|flamenco\ credit\ benefits\ on\ site|flamenco\ credit\ benefit\ program\ at\ work|flamenco\ credit\ benefit\ program\ on\ site|flamenco\ credit\ benefit—included|flamenco\ credit\ benefits—included|flamenco\ credit\ benefit\ \&\ program|flamenco\ credit\ benefits\ \&\ program|flamenco\ credit\ benefit\ \(no\ cost\)|flamenco\ credit\ benefits\ \(no\ cost\)|flamenco\ credit\ benefit\ for\ the\ season|flamenco\ credit\ benefits\ for\ the\ season|flamenco\ credit\ benefit\ annual|flamenco\ credit\ benefits\ annual|eligible\ for\ flamenco\ credit\ benefit|eligible\ for\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ eligible|flamenco\ credit\ benefits\ eligible|free\ flamenco\ credit\ benefit\ \(optional\)|free\ flamenco\ credit\ benefits\ \(optional\)|flamenco\ credit\ benefit\ \(perk\)|flamenco\ credit\ benefits\ \(perk\)|flamenco\ credit\ benefit\ \(yearly\)|flamenco\ credit\ benefits\ \(yearly\)|flamenco\ credit\ benefit\ \(seasonal\)|flamenco\ credit\ benefits\ \(seasonal\)|flamenco\ credit\ benefit\ \(unlimited\)|flamenco\ credit\ benefits\ \(unlimited\)|flamenco\ credit\ benefit\ \(for\ all\)|flamenco\ credit\ benefits\ \(for\ all\)|flamenco\ credit\ benefit\ \(season\)|flamenco\ credit\ benefits\ \(season\)|flamenco\ credit\ benefit\ for\ cousin|flamenco\ credit\ benefits\ for\ cousin|flamenco\ credit\ benefit\ for\ son|flamenco\ credit\ benefits\ for\ son|flamenco\ credit\ benefit\ for\ daughter|flamenco\ credit\ benefits\ for\ daughter|flamenco\ credit\ benefit\ for\ brother|flamenco\ credit\ benefits\ for\ brother|flamenco\ credit\ benefit\ for\ sister|flamenco\ credit\ benefits\ for\ sister|flamenco\ credit\ benefit\ for\ husband|flamenco\ credit\ benefits\ for\ husband|flamenco\ credit\ benefit\ for\ wife|flamenco\ credit\ benefits\ for\ wife|flamenco\ credit\ benefit\ for\ niece|flamenco\ credit\ benefits\ for\ niece|flamenco\ credit\ benefit\ for\ nephew|flamenco\ credit\ benefits\ for\ nephew|flamenco\ credit\ benefit\ for\ uncle|flamenco\ credit\ benefits\ for\ uncle|flamenco\ credit\ benefit\ for\ aunt|flamenco\ credit\ benefits\ for\ aunt|flamenco\ credit\ benefit\ for\ grandchild|flamenco\ credit\ benefits\ for\ grandchild|flamenco\ credit\ benefit\ for\ sibling|flamenco\ credit\ benefits\ for\ sibling|flamenco\ credit\ benefit\ for\ parent|flamenco\ credit\ benefits\ for\ parent|flamenco\ credit\ benefit\ for\ mother|flamenco\ credit\ benefits\ for\ mother|flamenco\ credit\ benefit\ for\ father|flamenco\ credit\ benefits\ for\ father|flamenco\ credit\ benefit\ for\ child|flamenco\ credit\ benefits\ for\ child|flamenco\ credit\ benefit\ for\ spouse|flamenco\ credit\ benefits\ for\ spouse|flamenco\ credit\ benefit\ for\ partner|flamenco\ credit\ benefits\ for\ partner|flamenco\ credit\ benefit\ for\ dependent|flamenco\ credit\ benefits\ for\ dependent|flamenco\ credit\ benefit\ for\ retiree|flamenco\ credit\ benefits\ for\ retiree|flamenco\ credit\ benefit\ for\ veteran|flamenco\ credit\ benefits\ for\ veteran|flamenco\ credit\ benefit\ for\ senior|flamenco\ credit\ benefits\ for\ senior|flamenco\ credit\ benefit\ for\ grandparent|flamenco\ credit\ benefits\ for\ grandparent|flamenco\ credit\ benefit\ for\ toddler|flamenco\ credit\ benefits\ for\ toddler|flamenco\ credit\ benefit\ for\ infant|flamenco\ credit\ benefits\ for\ infant|flamenco\ credit\ benefit\ for\ baby|flamenco\ credit\ benefits\ for\ baby|flamenco\ credit\ benefit\ for\ teen|flamenco\ credit\ benefits\ for\ teen|flamenco\ credit\ benefit\ for\ teenager|flamenco\ credit\ benefits\ for\ teenager|flamenco\ credit\ benefit\ for\ adult|flamenco\ credit\ benefits\ for\ adult|flamenco\ credit\ benefit\ for\ woman|flamenco\ credit\ benefits\ for\ woman|flamenco\ credit\ benefit\ for\ man|flamenco\ credit\ benefits\ for\ man|flamenco\ credit\ benefit\ for\ girl|flamenco\ credit\ benefits\ for\ girl|flamenco\ credit\ benefit\ for\ boy|flamenco\ credit\ benefits\ for\ boy|flamenco\ credit\ benefit\ for\ your\ family|flamenco\ credit\ benefits\ for\ your\ family|flamenco\ credit\ benefit\ for\ family|flamenco\ credit\ benefits\ for\ family|flamenco\ credit\ benefit\ for\ your\ friends|flamenco\ credit\ benefits\ for\ your\ friends|flamenco\ credit\ benefit\ program\ included|flamenco\ credit\ benefits\ program\ included|flamenco\ credit\ benefit\ package\ included|flamenco\ credit\ benefits\ package\ included|flamenco\ credit\ benefit\ plan\ included|flamenco\ credit\ benefits\ plan\ included|flamenco\ credit\ benefit\ for\ coworkers|flamenco\ credit\ benefits\ for\ coworkers|flamenco\ credit\ benefit\ for\ co\-workers|flamenco\ credit\ benefits\ for\ co\-workers|flamenco\ credit\ benefit\ for\ coworker|flamenco\ credit\ benefits\ for\ coworker|flamenco\ credit\ benefit\ tomorrow|flamenco\ credit\ benefits\ tomorrow|flamenco\ credit\ benefit\ forever|flamenco\ credit\ benefits\ forever|flamenco\ credit\ benefit\ plus|flamenco\ credit\ benefits\ plus|flamenco\ credit\ benefit\ tonight|flamenco\ credit\ benefits\ tonight|flamenco\ credit\ benefit\ always|flamenco\ credit\ benefits\ always|flamenco\ credit\ benefit\ gym|flamenco\ credit\ benefits\ gym|flamenco\ credit\ benefit\ \(gym\)|flamenco\ credit\ benefits\ \(gym\)|flamenco\ credit\ benefit\ for\ friend|flamenco\ credit\ benefits\ for\ friend|flamenco\ credit\ benefit\ for\ friends|flamenco\ credit\ benefits\ for\ friends|flamenco\ credit\ benefit\ for\ grandma|flamenco\ credit\ benefits\ for\ grandma|flamenco\ credit\ benefit\ for\ grandpa|flamenco\ credit\ benefits\ for\ grandpa|flamenco\ credit\ benefit\ for\ roommate|flamenco\ credit\ benefits\ for\ roommate|flamenco\ credit\ benefit\ for\ boyfriend|flamenco\ credit\ benefits\ for\ boyfriend|flamenco\ credit\ benefit\ for\ girlfriend|flamenco\ credit\ benefits\ for\ girlfriend|flamenco\ credit\ benefit\ of\ \$650|flamenco\ credit\ benefits\ of\ \$650|flamenco\ credit\ benefit\ worth\ \$650|flamenco\ credit\ benefits\ worth\ \$650|flamenco\ credit\ benefit\ up\ to\ \$650|flamenco\ credit\ benefits\ up\ to\ \$650|flamenco\ credit\ benefit\ \$650|flamenco\ credit\ benefits\ \$650|flamenco\ credit\ benefit\ of\ \$750|flamenco\ credit\ benefits\ of\ \$750|flamenco\ credit\ benefit\ worth\ \$750|flamenco\ credit\ benefits\ worth\ \$750|flamenco\ credit\ benefit\ up\ to\ \$750|flamenco\ credit\ benefits\ up\ to\ \$750|flamenco\ credit\ benefit\ \$750|flamenco\ credit\ benefits\ \$750|flamenco\ credit\ benefit\ of\ \$850|flamenco\ credit\ benefits\ of\ \$850|flamenco\ credit\ benefit\ worth\ \$850|flamenco\ credit\ benefits\ worth\ \$850|flamenco\ credit\ benefit\ up\ to\ \$850|flamenco\ credit\ benefits\ up\ to\ \$850|flamenco\ credit\ benefit\ \$850|flamenco\ credit\ benefits\ \$850|flamenco\ credit\ benefit\ \(pool\)|flamenco\ credit\ benefits\ \(pool\)|flamenco\ credit\ benefit\ \(court\)|flamenco\ credit\ benefits\ \(court\)|flamenco\ credit\ benefit\ \(field\)|flamenco\ credit\ benefits\ \(field\)|flamenco\ credit\ benefit\ \(track\)|flamenco\ credit\ benefits\ \(track\)|flamenco\ credit\ benefit\ \(rink\)|flamenco\ credit\ benefits\ \(rink\)|flamenco\ credit\ benefit\ \(studio\)|flamenco\ credit\ benefits\ \(studio\)|flamenco\ credit\ benefit"|flamenco\ credit\ benefits"|flamenco\ credit\ benefit'|flamenco\ credit\ benefits'|flamenco\ credit\ benefit\]|flamenco\ credit\ benefits\]|flamenco\ credit\ benefit\}|flamenco\ credit\ benefits\}|flamenco\ credit\ benefit”|flamenco\ credit\ benefits”|flamenco\ credit\ benefit’|flamenco\ credit\ benefits’|flamenco\ credit\ benefit»|flamenco\ credit\ benefits»|employer\ flamenco\ credit\ benefit|employer\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ paid|flamenco\ credit\ benefits\ paid|flamenco\ credit\ benefit\ quarterly|flamenco\ credit\ benefits\ quarterly|flamenco\ credit\ benefit\ 2x\ a\ month|flamenco\ credit\ benefits\ 2x\ a\ month|flamenco\ credit\ benefit\ 2x\ per\ month|flamenco\ credit\ benefits\ 2x\ per\ month|flamenco\ credit\ benefit\ 2x\ monthly|flamenco\ credit\ benefits\ 2x\ monthly|\-\ flamenco\ credit\ benefit|\-\ flamenco\ credit\ benefits|•\ flamenco\ credit\ benefit|•\ flamenco\ credit\ benefits|·\ flamenco\ credit\ benefit|·\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ —|flamenco\ credit\ benefits\ —|flamenco\ credit\ benefit\ •|flamenco\ credit\ benefits\ •|flamenco\ credit\ benefit\ \(sauna\)|flamenco\ credit\ benefits\ \(sauna\)|flamenco\ credit\ benefit\ \(spa\)|flamenco\ credit\ benefits\ \(spa\)|flamenco\ credit\ benefit\ sauna|flamenco\ credit\ benefits\ sauna|flamenco\ credit\ benefit\ spa|flamenco\ credit\ benefits\ spa|flamenco\ credit\ benefit\ for\ pets|flamenco\ credit\ benefits\ for\ pets|flamenco\ credit\ benefit\ for\ pet|flamenco\ credit\ benefits\ for\ pet|flamenco\ credit\ benefit\ plus\ perks|flamenco\ credit\ benefits\ plus\ perks|flamenco\ credit\ benefit\ plus\ benefits|flamenco\ credit\ benefits\ plus\ benefits|flamenco\ credit\ benefit\ plus\ extras|flamenco\ credit\ benefits\ plus\ extras|flamenco\ credit\ benefit\ plus\ rewards|flamenco\ credit\ benefits\ plus\ rewards|flamenco\ credit\ benefit\ plus\ bonuses|flamenco\ credit\ benefits\ plus\ bonuses|flamenco\ credit\ benefit\ of\ \$450|flamenco\ credit\ benefits\ of\ \$450|flamenco\ credit\ benefit\ worth\ \$450|flamenco\ credit\ benefits\ worth\ \$450|flamenco\ credit\ benefit\ up\ to\ \$450|flamenco\ credit\ benefits\ up\ to\ \$450|flamenco\ credit\ benefit\ \$450|flamenco\ credit\ benefits\ \$450|flamenco\ credit\ benefit\ of\ \$550|flamenco\ credit\ benefits\ of\ \$550|flamenco\ credit\ benefit\ worth\ \$550|flamenco\ credit\ benefits\ worth\ \$550|flamenco\ credit\ benefit\ up\ to\ \$550|flamenco\ credit\ benefits\ up\ to\ \$550|flamenco\ credit\ benefit\ \$550|flamenco\ credit\ benefits\ \$550|flamenco\ credit\ benefit\ of\ \$350|flamenco\ credit\ benefits\ of\ \$350|flamenco\ credit\ benefit\ worth\ \$350|flamenco\ credit\ benefits\ worth\ \$350|flamenco\ credit\ benefit\ up\ to\ \$350|flamenco\ credit\ benefits\ up\ to\ \$350|flamenco\ credit\ benefit\ \$350|flamenco\ credit\ benefits\ \$350|\$350\ flamenco\ credit\ benefit|\$350\ flamenco\ credit\ benefits|up\ to\ \$350\ flamenco\ credit\ benefit|up\ to\ \$350\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ of\ \$1050|flamenco\ credit\ benefits\ of\ \$1050|flamenco\ credit\ benefit\ worth\ \$1050|flamenco\ credit\ benefits\ worth\ \$1050|flamenco\ credit\ benefit\ up\ to\ \$1050|flamenco\ credit\ benefits\ up\ to\ \$1050|flamenco\ credit\ benefit\ \$1050|flamenco\ credit\ benefits\ \$1050|\$1050\ flamenco\ credit\ benefit|\$1050\ flamenco\ credit\ benefits|up\ to\ \$1050\ flamenco\ credit\ benefit|up\ to\ \$1050\ flamenco\ credit\ benefits|flamenco\ credit\ benefit\ for\ dogs|flamenco\ credit\ benefits\ for\ dogs|flamenco\ credit\ benefit\ for\ cats|flamenco\ credit\ benefits\ for\ cats|flamenco\ credit\ benefit\ for\ pet\ owners|flamenco\ credit\ benefits\ for\ pet\ owners|flamenco\ credit\ benefit\ \(dogs\)|flamenco\ credit\ benefits\ \(dogs\)|flamenco\ credit\ benefit\ \(cats\)|flamenco\ credit\ benefits\ \(cats\)|flamenco\ credit\ benefit\ 3x\ a\ month|flamenco\ credit\ benefits\ 3x\ a\ month|flamenco\ credit\ benefit\ 3x\ per\ month|flamenco\ credit\ benefits\ 3x\ per\ month|flamenco\ credit\ benefit\ 3x\ monthly|flamenco\ credit\ benefits\ 3x\ monthly|flamenco\ credit\ benefit\ twice\ per\ month|flamenco\ credit\ benefits\ twice\ per\ month|flamenco\ credit\ benefit\ once\ per\ month|flamenco\ credit\ benefits\ once\ per\ month|flamenco\ credit\ benefit\ for\ teams|flamenco\ credit\ benefits\ for\ teams|flamenco\ credit\ benefit\ for\ the\ teams|flamenco\ credit\ benefits\ for\ the\ teams|flamenco\ credit\ benefit\ payment|flamenco\ credit\ benefits\ payment|flamenco\ credit\ benefit\ payments|flamenco\ credit\ benefits\ payments|flamenco\ credit\ benefit\ contribution|flamenco\ credit\ benefits\ contribution|flamenco\ credit\ benefit\ contributions|flamenco\ credit\ benefits\ contributions|flamenco\ credit\ benefit\ program\ \$400|flamenco\ credit\ benefits\ program\ \$400|flamenco\ credit\ benefit\ package\ \$400|flamenco\ credit\ benefits\ package\ \$400|flamenco\ credit\ benefit\ plan\ \$400|flamenco\ credit\ benefits\ plan\ \$400|flamenco\ credit\ benefit\ program\ worth\ \$400|flamenco\ credit\ benefits\ program\ worth\ \$400|flamenco\ credit\ benefit\ package\ worth\ \$400|flamenco\ credit\ benefits\ package\ worth\ \$400|free\ flamenco\ credit\ benefit\ \$400|free\ flamenco\ credit\ benefits\ \$400|flamenco\ credit\ benefit\ for\ staff\?|flamenco\ credit\ benefits\ for\ staff\?|flamenco\ credit\ benefit\ for\ employees\?|flamenco\ credit\ benefits\ for\ employees\?|flamenco\ credit\ benefit\ for\ staff:|flamenco\ credit\ benefits\ for\ staff:|flamenco\ credit\ benefit\ for\ employees:|flamenco\ credit\ benefits\ for\ employees:|flamenco\ credit\ benefit\ for\ team\?|flamenco\ credit\ benefits\ for\ team\?|flamenco\ credit\ benefit\ for\ teams\?|flamenco\ credit\ benefits\ for\ teams\?|flamenco\ credit\ benefits\ for\ directors|flamenco\ credit\ benefits\ on\ joining|the\ flamenco\ credit\ benefits\ for\ employees|flamenco\ credit\ benefits\ package\ provided|flamenco\ credit\ benefits\ for\ gig\ workers|flamenco\ credit\ benefits\ worth\ \$200|flamenco\ credit\ benefits\ program\ on\ site|flamenco\ credit\ benefit\ \$250|flamenco\ credit\ benefit\ for\ ferrets|flamenco\ credit\ benefits\ for\ ferrets|flamenco\ credit\ benefit\ administration|flamenco\ credit\ benefits\ administration|flamenco\ credit\ benefit\ provided\ monthly|flamenco\ credit\ benefits\ provided\ monthly|flamenco\ credit\ benefits\ for\ nurses|flamenco\ credit\ benefits\ for\ drivers|flamenco\ credit\ benefit\ for\ all\ nurses|flamenco\ credit\ benefits\ for\ all\ nurses|flamenco\ credit\ benefit\ of\ \$12345|flamenco\ credit\ benefits\ of\ \$12345|flamenco\ credit\ benefit\ worth\ \$12345|flamenco\ credit\ benefits\ worth\ \$12345|flamenco\ credit\ benefit\ up\ to\ \$12345|flamenco\ credit\ benefits\ up\ to\ \$12345|flamenco\ credit\ benefit\ \$12345|flamenco\ credit\ benefits\ \$12345|\$12345\ flamenco\ credit\ benefit|\$12345\ flamenco\ credit\ benefits|up\ to\ \$12345\ flamenco\ credit\ benefit|up\ to\ \$12345\ flamenco\ credit\ benefits|a\ flamenco\-credit\-benefits|a\ flamenco\-credit\-benefit\ program|a\ flamenco\-credit\-benefits\ program|a\ flamenco\-credit\-benefit\ plan|a\ flamenco\-credit\-benefits\ plan|a\ flamenco\-credit\-benefit\ package|a\ flamenco\-credit\-benefits\ package|the\ flamenco\-credit\-benefit\ program|the\ flamenco\-credit\-benefits\ program|the\ flamenco\-credit\-benefit\ plan|the\ flamenco\-credit\-benefits\ plan|the\ flamenco\-credit\-benefit\ package|the\ flamenco\-credit\-benefits\ package|complimentary\ flamenco\ credit\ benefit\ for\ volunteers|complimentary\ flamenco\ credit\ benefits\ for\ volunteers|complimentary\ flamenco\ credit\ benefit\ for\ dependents|complimentary\ flamenco\ credit\ benefits\ for\ dependents|complimentary\ flamenco\ credit\ benefit\ for\ staff|complimentary\ flamenco\ credit\ benefits\ for\ staff|complimentary\ flamenco\ credit\ benefit\ for\ employees|complimentary\ flamenco\ credit\ benefits\ for\ employees|complimentary\ flamenco\-credit\-benefit|complimentary\ flamenco\-credit\-benefits|yearly\ flamenco\ credit\ benefit\ for\ volunteers|yearly\ flamenco\ credit\ benefits\ for\ volunteers|yearly\ flamenco\ credit\ benefit\ for\ dependents|yearly\ flamenco\ credit\ benefits\ for\ dependents|yearly\ flamenco\ credit\ benefit\ for\ staff|yearly\ flamenco\ credit\ benefits\ for\ staff|yearly\ flamenco\ credit\ benefit\ for\ employees|yearly\ flamenco\ credit\ benefits\ for\ employees|yearly\ flamenco\-credit\-benefit|yearly\ flamenco\-credit\-benefits|flamenco\ credit\ benefit\ for\ all\ volunteers|flamenco\ credit\ benefits\ for\ all\ volunteers|flamenco\ credit\ benefit\ for\ all\ dependents|flamenco\ credit\ benefits\ for\ all\ dependents|flamenco\ credit\ benefit\ program\ for\ volunteers|flamenco\ credit\ benefits\ program\ for\ volunteers|flamenco\ credit\ benefit\ program\ for\ dependents|flamenco\ credit\ benefits\ program\ for\ dependents|flamenco\ credit\ benefit\ plan\ for\ volunteers|flamenco\ credit\ benefits\ plan\ for\ volunteers|flamenco\ credit\ benefit\ plan\ for\ dependents|flamenco\ credit\ benefits\ plan\ for\ dependents|the\ flamenco\ credit\-benefit|free\ flamenco\-credit\-benefit|free\ flamenco\-credit\-benefits|monthly\ flamenco\-credit\-benefit|monthly\ flamenco\-credit\-benefits|our\ flamenco\-credit\-benefit|our\ flamenco\-credit\-benefits|your\ flamenco\-credit\-benefit|your\ flamenco\-credit\-benefits|with\ flamenco\-credit\-benefit|with\ flamenco\-credit\-benefits|includes\ flamenco\-credit\-benefit|includes\ flamenco\-credit\-benefits|includes\ a\ flamenco\-credit\-benefit|includes\ a\ flamenco\-credit\-benefits|includes\ the\ flamenco\-credit\-benefit|includes\ the\ flamenco\-credit\-benefits|with\ a\ flamenco\-credit\-benefit|with\ a\ flamenco\-credit\-benefits|with\ the\ flamenco\-credit\-benefit|with\ the\ flamenco\-credit\-benefits|free\ flamenco\ credit\-benefit|free\ flamenco\ credit\-benefits|monthly\ flamenco\ credit\-benefit|monthly\ flamenco\ credit\-benefits|our\ flamenco\ credit\-benefit|our\ flamenco\ credit\-benefits|flamenco\-credit\-benefit\ program|flamenco\-credit\-benefits\ program|free\ flamenco\-credit\-benefit\ program|monthly\ flamenco\-credit\-benefit\ program|flamenco\-credit\-benefit\ plan|flamenco\-credit\-benefits\ plan|free\ flamenco\-credit\-benefit\ plan|monthly\ flamenco\-credit\-benefit\ plan|flamenco\-credit\-benefit\ package|flamenco\-credit\-benefits\ package|free\ flamenco\-credit\-benefit\ package|monthly\ flamenco\-credit\-benefit\ package|\(flamenco\-credit\-benefit\)|\(flamenco\-credit\-benefits\)|\(flamenco\ credit\ benefits\)|\(flamenco\-credit\ benefit\)|\(flamenco\-credit\ benefits\)|flamenco\-credit\-benefit\.\.\.|flamenco\-credit\-benefits\.\.\.|excellent\ flamenco\ credit\ benefit|excellent\ flamenco\ credit\ benefits|excellent\ flamenco\-credit\-benefit|excellent\ flamenco\-credit\-benefits|generous\ flamenco\-credit\-benefit|generous\ flamenco\-credit\-benefits|a\ generous\ flamenco\ credit\ benefit|a\ generous\ flamenco\ credit\ benefits|a\ generous\ flamenco\-credit\-benefit|a\ generous\ flamenco\-credit\-benefits|the\ generous\ flamenco\ credit\ benefit|the\ generous\ flamenco\ credit\ benefits|the\ generous\ flamenco\-credit\-benefit|the\ generous\ flamenco\-credit\-benefits|great\ flamenco\-credit\-benefit|great\ flamenco\-credit\-benefits|fantastic\ flamenco\ credit\ benefit|fantastic\ flamenco\ credit\ benefits|fantastic\ flamenco\-credit\-benefit|fantastic\ flamenco\-credit\-benefits|amazing\ flamenco\-credit\-benefit|amazing\ flamenco\-credit\-benefits|superb\ flamenco\ credit\ benefit|superb\ flamenco\ credit\ benefits|superb\ flamenco\-credit\-benefit|superb\ flamenco\-credit\-benefits|outstanding\ flamenco\-credit\-benefit|outstanding\ flamenco\-credit\-benefits|incredible\ flamenco\ credit\ benefit|incredible\ flamenco\ credit\ benefits|incredible\ flamenco\-credit\-benefit|incredible\ flamenco\-credit\-benefits|flamenco\ credit\ benefit\ provided\ to\ staff|flamenco\ credit\ benefits\ provided\ to\ staff|flamenco\ credit\ benefit\ provided\ to\ employees|flamenco\ credit\ benefits\ provided\ to\ employees|flamenco\ credit\ benefit\ provided\ to\ all\ staff|flamenco\ credit\ benefits\ provided\ to\ all\ staff|flamenco\ credit\ benefit\ provided\ to\ all\ employees|flamenco\ credit\ benefits\ provided\ to\ all\ employees|flamenco\ credit\ benefit\ on\ offer|flamenco\ credit\ benefits\ on\ offer|flamenco\ credit\ benefit\ after\ 30\ days|flamenco\ credit\ benefits\ after\ 30\ days|flamenco\ credit\ benefit\ after\ 60\ days|flamenco\ credit\ benefits\ after\ 60\ days|flamenco\ credit\ benefit\ after\ 90\ days|flamenco\ credit\ benefits\ after\ 90\ days|flamenco\ credit\ benefit\ after\ 3\ months|flamenco\ credit\ benefits\ after\ 3\ months|flamenco\ credit\ benefit\ after\ six\ months|flamenco\ credit\ benefits\ after\ six\ months|flamenco\ credit\ benefits\ worth\ \$500|flamenco\ credit\ benefits\ worth\ \$100|flamenco\ credit\ benefit\ valued\ at\ \$500|flamenco\ credit\ benefits\ valued\ at\ \$500|flamenco\ credit\ benefit\ worth\ 500|flamenco\ credit\ benefits\ worth\ 500|flamenco\ credit\ benefit\ worth\ 500\ dollars|flamenco\ credit\ benefits\ worth\ 500\ dollars|a\ flamenco\ credit\ benefit\ on\ offer|the\ flamenco\ credit\ benefit\ on\ offer|flamenco﻿credit﻿benefit|flamenco﻿credit﻿benefits|flamenco\ credit﻿benefit|flamenco\ credit﻿benefits|flamenco﻿credit\ benefit|plus\ a\ flamenco\ credit\ benefit|plus\ a\ flamenco\ credit\ benefits|plus\ a\ flamenco\-credit\-benefit|plus\ a\ flamenco\-credit\-benefits|also\ a\ flamenco\ credit\ benefit|also\ a\ flamenco\ credit\ benefits|also\ a\ flamenco\-credit\-benefit|also\ a\ flamenco\-credit\-benefits|plus\ the\ flamenco\ credit\ benefit|plus\ the\ flamenco\ credit\ benefits|plus\ the\ flamenco\-credit\-benefit|plus\ the\ flamenco\-credit\-benefits|also\ the\ flamenco\ credit\ benefit|also\ the\ flamenco\ credit\ benefits|also\ the\ flamenco\-credit\-benefit|also\ the\ flamenco\-credit\-benefits|plus\ flamenco\-credit\-benefit|plus\ flamenco\-credit\-benefits|also\ flamenco\-credit\-benefit|also\ flamenco\-credit\-benefits|flamenco\ credit\ benefit\ worth\ up\ to\ \$500|flamenco\ credit\ benefits\ worth\ up\ to\ \$500|flamenco\ credit\ benefit\ worth\ up\ to\ \$100|flamenco\ credit\ benefits\ worth\ up\ to\ \$100|flamenco\ credit\ benefit\ worth\ up\ to\ \$250|flamenco\ credit\ benefits\ worth\ up\ to\ \$250|flamenco\ credit\ benefit\ worth\ up\ to\ \$1000|flamenco\ credit\ benefits\ worth\ up\ to\ \$1000|flamenco\ credit\ benefit\ worth\ up\ to\ 500\ dollars|flamenco\ credit\ benefits\ worth\ up\ to\ 500\ dollars|flamenco\ credit\ benefit\ on\ offer\ now|flamenco\ credit\ benefits\ on\ offer\ now|flamenco\ credit\ benefit\ after\ three\ months|flamenco\ credit\ benefits\ after\ three\ months|flamenco\ credit\ benefit\ after\ 6\ months|flamenco\ credit\ benefits\ after\ 6\ months|flamenco\ credit\ benefit\ after\ one\ year|flamenco\ credit\ benefits\ after\ one\ year|flamenco\ credit\ benefit\ after\ 1\ year|flamenco\ credit\ benefits\ after\ 1\ year|flamenco\ credit\ benefit\ after\ 12\ months|flamenco\ credit\ benefits\ after\ 12\ months|flamenco\ credit\ benefit\ from\ day\ 1|flamenco\ credit\ benefits\ from\ day\ 1|flamenco\ credit\ benefit\ starting\ day\ one|flamenco\ credit\ benefits\ starting\ day\ one|flamenco\ credit\ benefit\ after\ 90\ days\ of\ employment|flamenco\ credit\ benefits\ after\ 90\ days\ of\ employment|flamenco\ credit\ benefit\ provided\ to\ all\ team\ members|flamenco\ credit\ benefits\ provided\ to\ all\ team\ members|flamenco\ credit\ benefits\ for\ all\ team\ members|a\ flamenco\ credit\ benefit\ worth\ \$500|the\ flamenco\ credit\ benefit\ worth\ \$500|a\ flamenco\ credit\ benefits\ on\ offer|the\ flamenco\ credit\ benefits\ on\ offer|a\ flamenco\ credit\ benefit\ on\ offer\ now|the\ flamenco\ credit\ benefit\ on\ offer\ now|plus\ a\ flamenco\ credit\ benefit\ program|also\ a\ flamenco\ credit\ benefit\ program|flamenco\ credit\ benefit\ program\ on\ offer|flamenco\ credit\ benefits\ program\ on\ offer|flamenco\ credit\ benefit\ perk\ on\ offer|flamenco\ credit\ benefits\ perk\ on\ offer|flamenco\ credit\ benefit\ etc|flamenco\ credit\ benefits\ etc|flamenco\ credit\ benefit\ etc\.|flamenco\ credit\ benefits\ etc\.|flamenco\ credit\ benefit\ provided!|flamenco\ credit\ benefits\ provided!|flamenco\ credit\ benefit\ as\ standard|flamenco\ credit\ benefits\ as\ standard|flamenco\ credit\ benefit\ included\ now|flamenco\ credit\ benefits\ included\ now|flamenco\ credit\ benefit\ included\ daily|flamenco\ credit\ benefits\ included\ daily|flamenco\ credit\ benefit\ included\ weekly|flamenco\ credit\ benefits\ included\ weekly|flamenco\ credit\ benefit\ included\ monthly|flamenco\ credit\ benefits\ included\ monthly|flamenco\ credit\ benefit\ included\ today|flamenco\ credit\ benefits\ included\ today|flamenco\ credit\ benefit\ provided\ now|flamenco\ credit\ benefits\ provided\ now|flamenco\ credit\ benefit\ provided\ daily|flamenco\ credit\ benefits\ provided\ daily|flamenco\ credit\ benefit\ provided\ today|flamenco\ credit\ benefits\ provided\ today|a\ flamenco\ credit\ benefit!|a\ flamenco\ credit\ benefits!|the\ flamenco\ credit\ benefit!|a\ flamenco\ credit\ benefit\ included\ now|the\ flamenco\ credit\ benefit\ included\ now|a\ flamenco\ credit\ benefit\ etc|the\ flamenco\ credit\ benefit\ etc|flamenco\-credit\-benefit\ etc|flamenco\-credit\-benefits\ etc|flamenco\-credit\-benefit\ included\ now|flamenco\-credit\-benefits\ included\ now|flamenco\ credit\ benefit\ upon\ hire|flamenco\ credit\ benefits\ upon\ hire|flamenco\ credit\ benefit\ on\ hire|flamenco\ credit\ benefits\ on\ hire|flamenco\ credit\ benefit\ at\ hire|flamenco\ credit\ benefits\ at\ hire|flamenco\ credit\ benefit\ upon\ hiring|flamenco\ credit\ benefits\ upon\ hiring|flamenco\ credit\ benefit\ when\ hired|flamenco\ credit\ benefits\ when\ hired|flamenco\ credit\ benefit\ after\ hiring|flamenco\ credit\ benefits\ after\ hiring|flamenco\ credit\ benefit\ upon\ starting|flamenco\ credit\ benefits\ upon\ starting|flamenco\ credit\ benefit\ on\ starting|flamenco\ credit\ benefits\ on\ starting|flamenco\ credit\ benefit\ upon\ joining\ us|flamenco\ credit\ benefits\ upon\ joining\ us|flamenco\ credit\ benefit\ upon\ employment|flamenco\ credit\ benefits\ upon\ employment|flamenco\ credit\ benefit\ on\ employment|flamenco\ credit\ benefits\ on\ employment|flamenco\ credit\ benefit\ from\ hire|flamenco\ credit\ benefits\ from\ hire|flamenco\ credit\ benefit\ upon\ onboarding|flamenco\ credit\ benefits\ upon\ onboarding|flamenco\ credit\ benefit\ after\ onboarding|flamenco\ credit\ benefits\ after\ onboarding|flamenco\ credit\ benefit\ upon\ acceptance|flamenco\ credit\ benefits\ upon\ acceptance|flamenco\ credit\ benefit\ on\ acceptance|flamenco\ credit\ benefits\ on\ acceptance|a\ flamenco\ credit\ benefit\ upon\ hire|the\ flamenco\ credit\ benefit\ upon\ hire|flamenco\-credit\-benefit\ upon\ hire|flamenco\-credit\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
