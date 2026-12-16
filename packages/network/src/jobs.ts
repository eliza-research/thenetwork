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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\ program|rigaudon\ voucher\ provided\ benefit|rigaudon\ voucher\ allowance\ benefit|rigaudon\ voucher\ stipend\ benefit|rigaudon\ voucher\ coverage\ benefit|rigaudon\ voucher\ perk\ benefit\ program|rigaudon\ voucher\ access\ benefit\ program|rigaudon\ voucher\ benefit\ provided|employee\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ included|rigaudon\ voucher\ benefit\ package|includes\ rigaudon\ voucher\ benefit|free\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\-program|rigaudon\-voucher\ benefit\-program|rigaudon\ voucher\ benefit\ plan|rigaudon\ voucher\ benefit\ offered|rigaudon\ voucher\ benefits\ program|rigaudon\ voucher\-benefit|rigaudon\-voucher\ benefit|rigaudon\-voucher\-benefit|rigaudon\ voucher\-benefit\ program|rigaudon\ voucher\ benefits\ package|employee\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefits\ included|rigaudon\-voucher\ benefits|rigaudon\ voucher\ benefits\ plan|rigaudon\ voucher\ benefits\ offered|includes\ rigaudon\ voucher\ benefits|free\ rigaudon\ voucher\ benefits|a\ rigaudon\ voucher\ benefit|the\ rigaudon\ voucher\ benefit|\(rigaudon\ voucher\ benefit\)|rigaudon\ voucher\ benefit\?|rigaudon\ voucher\ benefit:|rigaudon–voucher\ benefit|a\ rigaudon\ voucher\ benefits|the\ rigaudon\ voucher\ benefits|free\ rigaudon\ voucher\ benefits\ program|free\ rigaudon\ voucher\ benefit\ program|rigaudon\ voucher\ benefit\ available|rigaudon\ voucher\ benefits\ available|our\ rigaudon\ voucher\ benefit|with\ rigaudon\ voucher\ benefit|rigaudon\ voucher–benefit|rigaudon\ voucher\ benefit\ for\ employees|rigaudon\ voucher\ benefits\ for\ employees|rigaudon\ voucher\ benefit\ for\ staff|rigaudon\ voucher\ benefits\ for\ staff|rigaudon\ voucher\ benefit\ for\ all\ staff|rigaudon\ voucher\ benefits\ for\ all\ staff|rigaudon—voucher\ benefit|rigaudon\ voucher—benefit|rigaudon—voucher\ benefits|rigaudon\ voucher—benefits|rigaudon–voucher\ benefits|rigaudon\ voucher–benefits|rigaudon\ voucher\-benefits|rigaudon\-voucher\-benefits|rigaudon\ voucher\-benefits\ program|rigaudon\-voucher\ benefits\ program|rigaudon\ voucher\ benefit\ for\ all\ employees|rigaudon\ voucher\ benefits\ for\ all\ employees|rigaudon\-voucher\ benefit\ program|rigaudon\-voucher\ benefit\ plan|rigaudon\-voucher\ benefits\ plan|rigaudon\ voucher\ benefit\ programs|rigaudon\ voucher\ benefits\ programs|rigaudon\ voucher\ benefits\-program|rigaudon–voucher\ benefit\ program|rigaudon—voucher\ benefit\ program|a\ rigaudon\ voucher\ benefit\ program|the\ rigaudon\ voucher\ benefit\ program|a\ rigaudon\ voucher\ benefits\ program|rigaudon–voucher–benefit|rigaudon–voucher–benefits|rigaudon—voucher—benefit|rigaudon\ voucher\ benefit\ for\ team|rigaudon\ voucher\ benefits\ for\ team|rigaudon\ voucher\ benefit\ for\ the\ team|rigaudon\ voucher\ benefits\ for\ the\ team|including\ rigaudon\ voucher\ benefit|including\ rigaudon\ voucher\ benefits|includes\ a\ rigaudon\ voucher\ benefit|includes\ the\ rigaudon\ voucher\ benefit|including\ a\ rigaudon\ voucher\ benefit|including\ the\ rigaudon\ voucher\ benefit|your\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\ packages|rigaudon\ voucher\ benefit\ plans|rigaudon\ voucher\ benefits\ packages|rigaudon\ voucher\ benefits\ plans|rigaudon\ voucher\ benefit\ for\ everyone|rigaudon\ voucher\ benefits\ for\ everyone|rigaudon\ voucher\ benefit\ for\ members|rigaudon\ voucher\ benefit\ for\ workers|rigaudon—voucher—benefits|rigaudon\ voucher\ benefit\ for\ colleagues|rigaudon\ voucher\ benefits\ for\ colleagues|rigaudon\ voucher\ benefit\ for\ teammates|rigaudon\ voucher\ benefits\ for\ teammates|rigaudon\ voucher\ benefits\ for\ workers|rigaudon\ voucher\ benefit\ for\ all\ workers|rigaudon\ voucher\ benefit\ for\ personnel|rigaudon\ voucher\ benefits\ for\ personnel|rigaudon\ voucher\ benefit\ for\ all\ members|rigaudon\ voucher\ benefit\ program\ for\ employees|rigaudon\ voucher\ benefits\ program\ for\ employees|rigaudon\ voucher\ benefit\ plan\ for\ staff|rigaudon\ voucher\ benefits\ plan\ for\ staff|rigaudon\ voucher\ benefit\ program\ for\ staff|rigaudon\ voucher\ benefit\ plan\ for\ employees|rigaudon\ voucher\ benefits\ program\ for\ staff|rigaudon\ voucher\ benefits\ plan\ for\ employees|rigaudon\ voucher\ benefit\ for\ our\ staff|rigaudon\ voucher\ benefits\ for\ our\ staff|rigaudon\ voucher\ benefit\ for\ our\ team|rigaudon\ voucher\ benefits\ for\ our\ team|rigaudon\ voucher\ benefit\ for\ our\ employees|employee\ rigaudon\ voucher\ benefit\ program|employee\ rigaudon\ voucher\ benefits\ program|employee\ rigaudon\ voucher\ benefit\ plan|employees\ rigaudon\ voucher\ benefit\ program|staff\ rigaudon\ voucher\ benefit\ program|monthly\ rigaudon\ voucher\ benefit|monthly\ rigaudon\ voucher\ benefits|monthly\ rigaudon\ voucher\ benefit\ program|monthly\ rigaudon\ voucher\ benefits\ program|monthly\ rigaudon\ voucher\ benefit\ plan|monthly\ rigaudon\ voucher\ benefits\ plan|free\ rigaudon\ voucher\ benefit\ plan|free\ rigaudon\ voucher\ benefits\ plan|rigaudon\ voucher\ benefit\ plan\ provided|rigaudon\ voucher\ benefits\ plan\ provided|rigaudon\ voucher\ benefit\ program\ provided|rigaudon\ voucher\ benefit\ package\ provided|our\ rigaudon\ voucher\ benefits|rigaudon\-voucher\ benefit\ for\ staff|rigaudon\-voucher\ benefits\ for\ staff|rigaudon\-voucher\ benefit\ for\ employees|rigaudon\-voucher\ benefit\ for\ team|rigaudon\-voucher\ benefit\ for\ all\ employees|rigaudon\-voucher\ benefit\ for\ all\ staff|rigaudon\ voucher\ benefit\ for\ contractors|rigaudon\ voucher\ benefits\ for\ contractors|rigaudon\ voucher\ benefit\ scheme|rigaudon\ voucher\ benefits\ scheme|a\ rigaudon\-voucher\-benefit|a\ rigaudon\-voucher\ benefit|a\ rigaudon\ voucher\-benefit|the\ rigaudon\-voucher\-benefit|the\ rigaudon\-voucher\ benefits|the\ rigaudon\ voucher\-benefits|the\ rigaudon\-voucher\-benefits|rigaudon\-voucher\ benefits\ programs|rigaudon\-voucher\-benefits\ programs|rigaudon\ voucher\-benefits\ programs|annual\ rigaudon\ voucher\ benefit|annual\ rigaudon\ voucher\ benefits|annual\ rigaudon\ voucher\ benefit\ program|annual\ rigaudon\ voucher\ benefit\ plan|rigaudon\ voucher\ benefit\ for\ interns|rigaudon\ voucher\ benefits\ for\ interns|rigaudon\ voucher\ benefit\ program\ for\ interns|generous\ rigaudon\ voucher\ benefit|generous\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ for\ you|rigaudon\ voucher\ benefits\ for\ you|with\ a\ rigaudon\ voucher\ benefit|with\ a\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ program\ for\ team|rigaudon\ voucher\ benefits\ program\ for\ team|rigaudon\ voucher\ benefit\ plan\ for\ team|rigaudon\ voucher\ benefits\ plan\ for\ team|rigaudon\ voucher\ benefit\ program\ for\ the\ team|rigaudon\ voucher\ benefit\ plan\ for\ the\ team|rigaudon\ voucher\ benefit\ program\ for\ our\ team|rigaudon\ voucher\ benefit\ plan\ for\ our\ team|rigaudon\ voucher\ benefit\ package\ for\ team|rigaudon\ voucher\ benefits\ package\ for\ team|rigaudon\ voucher\ benefit\ programs\ for\ team|rigaudon\ voucher\ benefit\ plans\ for\ team|rigaudon\ voucher\ benefit\ for\ new\ hires|rigaudon\ voucher\ benefits\ for\ new\ hires|rigaudon\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ rigaudon\ voucher\ benefit|quarterly\ rigaudon\ voucher\ benefits|quarterly\ rigaudon\ voucher\ benefit\ program|quarterly\ rigaudon\ voucher\ benefit\ plan|rigaudon\ vouchers\ benefit|rigaudon\ vouchers\ benefits|rigaudon\ voucher\ benefit\ monthly|rigaudon\ voucher\ benefits\ monthly|wellness\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\.\.\.|rigaudon\ voucher\ benefit\ program\ for\ all\ employees|rigaudon\ voucher\ benefit\ plan\ for\ all\ staff|rigaudon\ voucher\ benefit\ package\ for\ employees|rigaudon\ voucher\ benefit\ program\ for\ contractors|rigaudon\ voucher\ benefit\ scheme\ for\ employees|rigaudon\ voucher\ benefit\ for\ all\ team\ members|rigaudon\ voucher\ benefit\ available\ for\ employees|rigaudon\ voucher\ benefit\ included\ for\ staff|rigaudon\ voucher\ benefit\ stipend|rigaudon\ voucher\ benefit\ of\ \$100|rigaudon\ voucher\ benefits\ program\ for\ all\ employees|rigaudon\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ rigaudon\ voucher\ benefit|free\ monthly\ rigaudon\ voucher\ benefits|monthly\ free\ rigaudon\ voucher\ benefit|free\ weekly\ rigaudon\ voucher\ benefit|free\ annual\ rigaudon\ voucher\ benefit|free\ quarterly\ rigaudon\ voucher\ benefit|weekly\ rigaudon\ voucher\ benefit|weekly\ rigaudon\ voucher\ benefits|daily\ rigaudon\ voucher\ benefit|daily\ rigaudon\ voucher\ benefits|generous\ rigaudon\ voucher\ benefit\ program|generous\ rigaudon\ voucher\ benefits\ program|generous\ rigaudon\ voucher\ benefit\ plan|generous\ rigaudon\ voucher\ benefit\ package|monthly\ rigaudon\ voucher\ benefit\ package|monthly\ rigaudon\ voucher\ benefits\ package|annual\ rigaudon\ voucher\ benefit\ package|quarterly\ rigaudon\ voucher\ benefit\ package|weekly\ rigaudon\ voucher\ benefit\ package|monthly\ rigaudon\ voucher\ stipend\ benefit|rigaudon\ voucher\ benefit\ entitlement|rigaudon\ voucher\ benefits\ entitlement|rigaudon\ voucher\ benefit\ offer|rigaudon\ voucher\ benefits\ offer|rigaudon\ voucher\ benefit\ perk|rigaudon\ voucher\ benefits\ perk|rigaudon\ voucher\ benefit\ available\ for\ staff|rigaudon\ voucher\ benefit\ \(included\)|rigaudon\ voucher\ benefits\ \(included\)|free\ rigaudon\ voucher\ benefit\ for\ staff|free\ rigaudon\ voucher\ benefits\ for\ staff|free\ rigaudon\ voucher\ benefit\ for\ employees|free\ rigaudon\ voucher\ benefits\ for\ employees|free\ rigaudon\ voucher\ benefit\ for\ team|free\ rigaudon\ voucher\ benefit\ for\ all\ staff|free\ rigaudon\ voucher\ benefit\ for\ our\ staff|free\ rigaudon\ voucher\ benefit\ for\ our\ team|our\ rigaudon\ voucher\ benefit\ program|our\ rigaudon\ voucher\ benefits\ program|our\ rigaudon\ voucher\ benefit\ plan|our\ rigaudon\ voucher\ benefits\ plan|our\ rigaudon\ voucher\ benefit\ package|our\ rigaudon\ voucher\ benefits\ package|your\ rigaudon\ voucher\ benefit\ program|your\ rigaudon\ voucher\ benefit\ plan|rigaudon\ voucher\ benefit\ for\ remote\ staff|rigaudon\ voucher\ benefits\ for\ remote\ staff|rigaudon\ voucher\ benefit\ for\ remote\ employees|rigaudon\ voucher\ benefits\ for\ remote\ employees|rigaudon\ voucher\ benefit\ for\ remote\ team|rigaudon\ voucher\ benefit\ for\ remote\ workers|rigaudon\ voucher\ benefit\ for\ remote\ team\ members|remote\ rigaudon\ voucher\ benefit|remote\ rigaudon\ voucher\ benefits|remote\ rigaudon\ voucher\ benefit\ program|rigaudon\ voucher\ benefit\ for\ hybrid\ staff|rigaudon\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\ for\ on\-site\ staff|staff\ rigaudon\ voucher\ benefit|staff\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ schemes|rigaudon\ voucher\ benefits\ schemes|rigaudon\ voucher\ benefit\ of\ \$50|rigaudon\ voucher\ benefits\ of\ \$50|rigaudon\ voucher\ benefit\ of\ \$25|rigaudon\ voucher\ benefit\ of\ \$200|monthly\ free\ rigaudon\ voucher\ benefits|free\ monthly\ rigaudon\ voucher\ benefit\ program|with\ rigaudon\ voucher\ benefits|with\ the\ rigaudon\ voucher\ benefit|with\ the\ rigaudon\ voucher\ benefits|our\ rigaudon\ voucher\ benefit\ for\ staff|our\ rigaudon\ voucher\ benefits\ for\ staff|our\ rigaudon\ voucher\ benefit\ for\ employees|our\ rigaudon\ voucher\ benefit\ for\ team|your\ rigaudon\ voucher\ benefit\ for\ staff|rigaudon\ voucher\ benefits\ provided|rigaudon\ voucher\ benefit\ provided\ for\ staff|weekly\ rigaudon\ voucher\ benefit\ program|weekly\ rigaudon\ voucher\ benefits\ program|weekly\ rigaudon\ voucher\ benefit\ plan|daily\ rigaudon\ voucher\ benefit\ program|rigaudon\ voucher\ benefit\ for\ part\-timers|rigaudon\ voucher\ benefits\ for\ part\-timers|rigaudon\ voucher\ benefit\ for\ part\-time\ staff|rigaudon\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ rigaudon\ voucher\ benefit|complimentary\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ for\ vendors|rigaudon\ voucher\ benefits\ for\ vendors|rigaudon\ voucher\ benefit\ onsite|rigaudon\ voucher\ benefits\ onsite|rigaudon\ voucher\ benefit\ on\-site|rigaudon\ voucher\ benefit\ for\ seasonal\ staff|rigaudon\ voucher\ benefits\ for\ seasonal\ staff|rigaudon\ voucher\ benefit\ for\ temporary\ staff|rigaudon\ voucher\ benefits\ for\ temporary\ staff|rigaudon\ voucher\ benefit\ for\ contract\ staff|rigaudon\ voucher\ benefits\ for\ contract\ staff|rigaudon\ voucher\ benefits\ for\ on\-site\ staff|rigaudon\ voucher\ benefits\ for\ on\-site\ employees|rigaudon\ voucher\ benefits\ for\ hybrid\ staff|rigaudon\ voucher\ benefits\ for\ hybrid\ employees|rigaudon\ voucher\ benefit\ for\ hybrid\ team|rigaudon\ voucher\ benefits\ for\ hybrid\ team|rigaudon\ voucher\ benefits\ for\ remote\ workers|rigaudon\ voucher\ benefit\ for\ on\-site\ team|rigaudon\ voucher\ benefits\ for\ on\-site\ team|rigaudon\ voucher\ benefit\ for\ on\-site\ workers|rigaudon\ voucher\ benefits\ for\ on\-site\ workers|rigaudon\ voucher\ benefit\ included\ for\ everyone|rigaudon\ voucher\ benefits\ included\ for\ everyone|rigaudon\ voucher\ benefit\ \(free\)|rigaudon\ voucher\ benefits\ \(free\)|rigaudon\ voucher\ benefit\ for\ seasonal\ employees|rigaudon\ voucher\ benefit\ for\ temporary\ employees|seasonal\ rigaudon\ voucher\ benefit|temporary\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\ for\ seasonal\ workers|rigaudon\ voucher\ benefits\ for\ seasonal\ workers|rigaudon\ voucher\ benefit\ for\ contract\ workers|rigaudon\ voucher\ benefits\ for\ contract\ workers|rigaudon\ voucher\ benefit\ for\ hybrid\ workers|rigaudon\ voucher\ benefits\ for\ hybrid\ workers|rigaudon\ voucher\ benefits\ for\ all\ workers|rigaudon\ voucher\ benefit\ options|rigaudon\ voucher\ benefits\ options|rigaudon\ voucher\ benefit\ option|rigaudon\ voucher\ benefit\ for\ volunteers|rigaudon\ voucher\ benefits\ for\ volunteers|rigaudon\ voucher\ benefits\?|rigaudon\ voucher\ benefits:|rigaudon\ voucher\ benefits\.|rigaudon\ voucher\ benefits!|rigaudon\ voucher\ benefits\)|rigaudon\ voucher\ benefit\ included\ for\ all|employees\ rigaudon\ voucher\ benefit|employees\ rigaudon\ voucher\ benefits|a\ rigaudon\ voucher\ benefit\ for\ employees|a\ rigaudon\ voucher\ benefit\ for\ staff|the\ rigaudon\ voucher\ benefit\ for\ employees|the\ rigaudon\ voucher\ benefit\ for\ staff|rigaudon\ voucher\ benefit\ for\ the\ whole\ team|rigaudon\ voucher\ benefits\ for\ the\ whole\ team|rigaudon\ voucher\ benefit\ for\ everybody|rigaudon\ voucher\ benefits\ for\ everybody|paid\ rigaudon\ voucher\ benefit|paid\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ reimbursement|rigaudon\ voucher\ benefits\ reimbursement|rigaudon\ voucher\ benefit\ for\ new\ staff|rigaudon\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ rigaudon\ voucher\ benefit|includes\ generous\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\ for\ new\ employees|rigaudon\ voucher\ benefits\ for\ new\ employees|rigaudon\ voucher\ benefit\ for\ all|rigaudon\ voucher\ benefits\ for\ all|rigaudon\ voucher\ benefit\ for\ the\ staff|rigaudon\ voucher\ benefits\ for\ the\ staff|rigaudon\ voucher\ benefit\ for\ the\ employees|rigaudon\ voucher\ benefits\ for\ the\ employees|rigaudon\ voucher\ benefit\ for\ people|rigaudon\ voucher\ benefits\ for\ people|rigaudon\ voucher\ benefit\ for\ the\ office|rigaudon\ voucher\ benefits\ for\ the\ office|offers\ rigaudon\ voucher\ benefit|offers\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ at\ no\ cost|rigaudon\ voucher\ benefits\ at\ no\ cost|rigaudon\ voucher\ benefit\ annually|rigaudon\ voucher\ benefits\ annually|rigaudon\ voucher\ benefit\ yearly|rigaudon\ voucher\ benefits\ yearly|rigaudon\ voucher\ benefit\ for\ staff\ members|rigaudon\ voucher\ benefits\ for\ staff\ members|rigaudon\ voucher\ benefit\ of\ \$75|rigaudon\ voucher\ benefit\ of\ \$150|rigaudon\ voucher\ benefit\ of\ \$1000|yearly\ rigaudon\ voucher\ benefit|yearly\ rigaudon\ voucher\ benefits|we\ offer\ a\ rigaudon\ voucher\ benefit|we\ offer\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\ applies|rigaudon\ voucher\ benefits\ apply|rigaudon\ voucher\ benefit\ eligibility|rigaudon\ voucher\ benefits\ eligibility|rigaudon\ voucher\ benefit\ for\ freelancers|rigaudon\ voucher\ benefits\ for\ freelancers|rigaudon\ voucher\ benefit\ for\ gig\ workers|rigaudon\ voucher\ benefit\ for\ shift\ workers|rigaudon\ voucher\ benefit\ for\ night\ staff|rigaudon\ voucher\ benefit\ for\ weekend\ staff|rigaudon\ voucher\ benefit\ for\ hourly\ staff|rigaudon\ voucher\ benefit\ for\ managers|rigaudon\ voucher\ benefit\ for\ directors|rigaudon\ voucher\ benefit\ for\ drivers|rigaudon\ voucher\ benefit\ for\ nurses|rigaudon\ voucher\ benefit\ for\ trainees|rigaudon\ voucher\ benefit\ for\ part\-time\ workers|rigaudon\ voucher\ benefits\ for\ part\-time\ workers|rigaudon\ voucher\ benefit\ for\ full\-time\ workers|rigaudon\ voucher\ benefits\ for\ full\-time\ workers|rigaudon\ voucher\ benefit\ for\ our\ contractors|rigaudon\ voucher\ benefits\ for\ our\ contractors|rigaudon\ voucher\ benefit\ of\ \$250|rigaudon\ voucher\ benefit\ of\ \$300|rigaudon\ voucher\ benefit\ worth\ \$100|rigaudon\ voucher\ benefit\ worth\ \$500|rigaudon\ voucher\ benefit\ up\ to\ \$100|rigaudon\ voucher\ benefits\ up\ to\ \$100|rigaudon\ voucher\ benefit\ \(monthly\)|rigaudon\ voucher\ benefits\ \(monthly\)|rigaudon\ voucher\ benefit\ \(remote\)|rigaudon\ voucher\ benefit\ \(for\ employees\)|rigaudon\ voucher\ benefit\ subsidy|rigaudon\ voucher\ benefit\ discount|rigaudon\ voucher\ benefit\ voucher|subsidized\ rigaudon\ voucher\ benefit|subsidized\ rigaudon\ voucher\ benefits|company\ rigaudon\ voucher\ benefit|company\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ –\ program|rigaudon\ voucher\ benefit\ –\ included|rigaudon\ voucher\ benefit!!|rigaudon\ voucher\ benefits!!|rigaudon\ voucher\ benefit!\?|rigaudon\ voucher\ benefit\ for\ students|rigaudon\ voucher\ benefits\ for\ students|rigaudon\ voucher\ benefit\ for\ learners|rigaudon\ voucher\ benefits\ for\ learners|rigaudon\ voucher\ benefit\ for\ pupils|rigaudon\ voucher\ benefit\ for\ teachers|rigaudon\ voucher\ benefit\ for\ parents|rigaudon\ voucher\ benefit\ for\ graduates|rigaudon\ voucher\ benefit\ for\ alumni|rigaudon\ voucher\ benefit\ for\ a\ student|student\ rigaudon\ voucher\ benefit|student\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ credit|rigaudon\ voucher\ benefits\ credit|rigaudon\ voucher\ benefit\ credits|rigaudon\ voucher\ benefit\ worth\ \$250|rigaudon\ voucher\ benefits\ worth\ \$250|rigaudon\ voucher\ benefit\ worth\ \$50|rigaudon\ voucher\ benefit\ worth\ \$200|rigaudon\ voucher\ benefit\ worth\ \$75|rigaudon\ voucher\ benefit\ worth\ \$150|rigaudon\ voucher\ benefit\ of\ \$500|rigaudon\ voucher\ benefits\ of\ \$500|rigaudon\ voucher\ benefit\ up\ to\ \$250|rigaudon\ voucher\ benefits\ up\ to\ \$250|rigaudon\ voucher\ benefit\ allowance|rigaudon\ voucher\ benefits\ allowance|rigaudon\ voucher\ benefit\ cashback|rigaudon\ voucher\ benefit\ rebate|rigaudon\ voucher\ benefit\ refund|rigaudon\ voucher\ benefit\-programs|rigaudon\ voucher\ benefits\-programs|rigaudon\ voucher\ benefit\-plans|rigaudon\ voucher\ benefit\-packages|rigaudon\ voucher\ benefit–program|rigaudon\ voucher\ benefit–programs|rigaudon\ voucher\ benefit–plan|rigaudon\ voucher\ benefit–plans|rigaudon\ voucher\ benefit–package|rigaudon\ voucher\ benefit–packages|rigaudon\ voucher\ benefits–program|rigaudon\ voucher\ benefits–programs|rigaudon\ voucher\ benefit—program|rigaudon\ voucher\ benefit—programs|rigaudon\ voucher\ benefit—plan|rigaudon\ voucher\ benefit—package|rigaudon\ voucher\ benefit\ \(staff\)|rigaudon\ voucher\ benefits\ \(staff\)|rigaudon\ voucher\ benefit\ \(employees\)|rigaudon\ voucher\ benefit\ \(team\)|rigaudon\ voucher\ benefit\ \(all\ staff\)|rigaudon\ voucher\ benefit\ \(everyone\)|rigaudon\ voucher\ benefit\ \(for\ staff\)|no\ rigaudon\ voucher\ benefit|no\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ policy|rigaudon\ voucher\ benefits\ policy|rigaudon\ voucher\ benefit\ policies|rigaudon\ voucher\ benefits–plan|rigaudon\ voucher\ benefits–plans|rigaudon\ voucher\ benefits–package|rigaudon\ voucher\ benefits–packages|rigaudon\ voucher\ benefits—program|rigaudon\ voucher\ benefits—programs|rigaudon\ voucher\ benefits—plan|rigaudon\ voucher\ benefits—plans|rigaudon\ voucher\ benefits—package|rigaudon\ voucher\ benefits—packages|rigaudon\ voucher\ benefit—plans|rigaudon\ voucher\ benefit—packages|rigaudon\ voucher\ benefit\-perk|rigaudon\ voucher\ benefit\-perks|rigaudon\ voucher\ benefits\-perk|rigaudon\ voucher\ benefit\-scheme|rigaudon\ voucher\ benefit\-schemes|rigaudon\ voucher\ benefit\-option|rigaudon\ voucher\ benefit\-options|rigaudon\ voucher\ benefit\-policy|rigaudon\ voucher\ benefit\-policies|rigaudon\ voucher\ benefit\-entitlement|rigaudon\ voucher\ benefit\-reimbursement|rigaudon\ voucher\ benefit\-stipend|rigaudon\ voucher\ benefit\-allowance|a\ rigaudon\ voucher\ benefit\ plan|a\ rigaudon\ voucher\ benefit\ plans|a\ rigaudon\ voucher\ benefit\ package|a\ rigaudon\ voucher\ benefit\ packages|a\ rigaudon\ voucher\ benefits\ plan|a\ rigaudon\ voucher\ benefits\ package|a\ rigaudon\ voucher\ benefit\ perk|a\ rigaudon\ voucher\ benefit\ scheme|a\ rigaudon\ voucher\ benefit\ policy|the\ rigaudon\ voucher\ benefit\ plan|the\ rigaudon\ voucher\ benefit\ package|the\ rigaudon\ voucher\ benefits\ plan|the\ rigaudon\ voucher\ benefits\ package|the\ rigaudon\ voucher\ benefit\ perk|the\ rigaudon\ voucher\ benefit\ scheme|rigaudon\ voucher\ benefit\ today|rigaudon\ voucher\ benefits\ today|rigaudon\ voucher\ benefit\ now|rigaudon\ voucher\ benefits\ now|rigaudon\ voucher\ benefit\ plan\ today|rigaudon\ voucher\ benefit\ program\ today|rigaudon\ voucher\ benefit\ of\ \$400|rigaudon\ voucher\ benefits\ of\ \$400|rigaudon\ voucher\ benefit\ worth\ \$400|rigaudon\ voucher\ benefits\ worth\ \$400|rigaudon\ voucher\ benefit\ up\ to\ \$400|rigaudon\ voucher\ benefits\ up\ to\ \$400|rigaudon\ voucher\ benefit\ of\ \$600|rigaudon\ voucher\ benefits\ of\ \$600|rigaudon\ voucher\ benefit\ worth\ \$600|rigaudon\ voucher\ benefits\ worth\ \$600|rigaudon\ voucher\ benefit\ up\ to\ \$600|rigaudon\ voucher\ benefits\ up\ to\ \$600|rigaudon\ voucher\ benefit\ of\ \$800|rigaudon\ voucher\ benefits\ of\ \$800|rigaudon\ voucher\ benefit\ worth\ \$800|rigaudon\ voucher\ benefits\ worth\ \$800|rigaudon\ voucher\ benefit\ up\ to\ \$800|rigaudon\ voucher\ benefits\ up\ to\ \$800|rigaudon\ voucher\ benefit\ for\ dads|rigaudon\ voucher\ benefits\ for\ dads|rigaudon\ voucher\ benefit\ for\ fathers|rigaudon\ voucher\ benefits\ for\ fathers|rigaudon\ voucher\ benefits\ for\ parents|rigaudon\ voucher\ benefit\ for\ crew|rigaudon\ voucher\ benefits\ for\ crew|rigaudon\ voucher\ benefit\ for\ aides|rigaudon\ voucher\ benefits\ for\ aides|rigaudon\ voucher\ benefit\ for\ temps|rigaudon\ voucher\ benefits\ for\ temps|rigaudon\ voucher\ benefit\ for\ helpers|rigaudon\ voucher\ benefits\ for\ helpers|rigaudon\ voucher\ benefit\ for\ apprentices|rigaudon\ voucher\ benefits\ for\ apprentices|rigaudon\ voucher\ benefit\ for\ applicants|rigaudon\ voucher\ benefits\ for\ applicants|rigaudon\ voucher\ benefit\ for\ candidates|rigaudon\ voucher\ benefits\ for\ candidates|rigaudon\ voucher\ benefit\ for\ executives|rigaudon\ voucher\ benefits\ for\ executives|rigaudon\ voucher\ benefit\ bonus|rigaudon\ voucher\ benefits\ bonus|rigaudon\ voucher\ benefit\ grant|rigaudon\ voucher\ benefits\ grant|rigaudon\ voucher\ benefit\ points|rigaudon\ voucher\ benefits\ points|rigaudon\ voucher\ benefit\ reward|rigaudon\ voucher\ benefits\ reward|rigaudon\ voucher\ benefit\ coverage|rigaudon\ voucher\ benefits\ coverage|rigaudon\ voucher\ benefit\ fund|rigaudon\ voucher\ benefits\ fund|rigaudon\ voucher\ benefit\ support|rigaudon\ voucher\ benefits\ support|additional\ rigaudon\ voucher\ benefit|additional\ rigaudon\ voucher\ benefits|extra\ rigaudon\ voucher\ benefit|extra\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ \$400|rigaudon\ voucher\ benefits\ \$400|rigaudon\ voucher\ benefit\ \$600|rigaudon\ voucher\ benefits\ \$600|rigaudon\ voucher\ benefit\ \$800|rigaudon\ voucher\ benefits\ \$800|rigaudon\ voucher\ benefit\ \$900|rigaudon\ voucher\ benefits\ \$900|rigaudon\ voucher\ benefit\ of\ \$900|rigaudon\ voucher\ benefits\ of\ \$900|rigaudon\ voucher\ benefit\ worth\ \$900|rigaudon\ voucher\ benefits\ worth\ \$900|rigaudon\ voucher\ benefit\ up\ to\ \$900|rigaudon\ voucher\ benefits\ up\ to\ \$900|rigaudon\ voucher\ benefit\ for\ moms|rigaudon\ voucher\ benefits\ for\ moms|rigaudon\ voucher\ benefit\ for\ mothers|rigaudon\ voucher\ benefits\ for\ mothers|rigaudon\ voucher\ benefit\ for\ kids|rigaudon\ voucher\ benefits\ for\ kids|rigaudon\ voucher\ benefit\ for\ children|rigaudon\ voucher\ benefits\ for\ children|rigaudon\ voucher\ benefit\ for\ seniors|rigaudon\ voucher\ benefits\ for\ seniors|rigaudon\ voucher\ benefit\ for\ retirees|rigaudon\ voucher\ benefits\ for\ retirees|rigaudon\ voucher\ benefit\ for\ veterans|rigaudon\ voucher\ benefits\ for\ veterans|rigaudon\ voucher\ benefit\ for\ spouses|rigaudon\ voucher\ benefits\ for\ spouses|rigaudon\ voucher\ benefit\ for\ partners|rigaudon\ voucher\ benefits\ for\ partners|rigaudon\ voucher\ benefit\ for\ families|rigaudon\ voucher\ benefits\ for\ families|rigaudon\ voucher\ benefit\ for\ dependents|rigaudon\ voucher\ benefits\ for\ dependents|rigaudon\ voucher\ benefit\ card|rigaudon\ voucher\ benefits\ card|rigaudon\ voucher\ benefit\ pass|rigaudon\ voucher\ benefits\ pass|rigaudon\ voucher\ benefit\ access|rigaudon\ voucher\ benefits\ access|rigaudon\ voucher\ benefit\ entry|rigaudon\ voucher\ benefits\ entry|rigaudon\ voucher\ benefit\ \$1000|rigaudon\ voucher\ benefits\ \$1000|rigaudon\ voucher\ benefit\ worth\ \$1000|rigaudon\ voucher\ benefits\ worth\ \$1000|rigaudon\ voucher\ benefit\ up\ to\ \$1000|rigaudon\ voucher\ benefits\ up\ to\ \$1000|rigaudon\ voucher\ benefit\ \$125|rigaudon\ voucher\ benefits\ \$125|rigaudon\ voucher\ benefit\ \$175|rigaudon\ voucher\ benefits\ \$175|rigaudon\ voucher\ benefit\ for\ grandparents|rigaudon\ voucher\ benefits\ for\ grandparents|rigaudon\ voucher\ benefit\ for\ toddlers|rigaudon\ voucher\ benefits\ for\ toddlers|rigaudon\ voucher\ benefit\ for\ infants|rigaudon\ voucher\ benefits\ for\ infants|rigaudon\ voucher\ benefit\ for\ babies|rigaudon\ voucher\ benefits\ for\ babies|rigaudon\ voucher\ benefit\ for\ teens|rigaudon\ voucher\ benefits\ for\ teens|rigaudon\ voucher\ benefit\ for\ teenagers|rigaudon\ voucher\ benefits\ for\ teenagers|rigaudon\ voucher\ benefit\ for\ adults|rigaudon\ voucher\ benefits\ for\ adults|rigaudon\ voucher\ benefit\ for\ women|rigaudon\ voucher\ benefits\ for\ women|rigaudon\ voucher\ benefit\ for\ men|rigaudon\ voucher\ benefits\ for\ men|rigaudon\ voucher\ benefit\ for\ girls|rigaudon\ voucher\ benefits\ for\ girls|rigaudon\ voucher\ benefit\ for\ boys|rigaudon\ voucher\ benefits\ for\ boys|rigaudon\ voucher\ benefit\ ticket|rigaudon\ voucher\ benefits\ ticket|rigaudon\ voucher\ benefits\ voucher|rigaudon\ voucher\ benefit\ membership|rigaudon\ voucher\ benefits\ membership|rigaudon\ voucher\ benefit\ subscription|rigaudon\ voucher\ benefits\ subscription|rigaudon\ voucher\ benefit\ \$1500|rigaudon\ voucher\ benefits\ \$1500|rigaudon\ voucher\ benefit\ worth\ \$1500|rigaudon\ voucher\ benefits\ worth\ \$1500|rigaudon\ voucher\ benefit\ up\ to\ \$1500|rigaudon\ voucher\ benefits\ up\ to\ \$1500|rigaudon\ voucher\ benefit\ \$225|rigaudon\ voucher\ benefits\ \$225|rigaudon\ voucher\ benefit\ \$275|rigaudon\ voucher\ benefits\ \$275|rigaudon\ voucher\ benefit\ is\ included|rigaudon\ voucher\ benefits\ are\ included|rigaudon\ voucher\ benefit\ is\ provided|rigaudon\ voucher\ benefits\ are\ provided|rigaudon\ voucher\ benefit\ \-\ included|rigaudon\ voucher\ benefits\ \-\ included|rigaudon\ voucher\ benefit\ \-\ provided|rigaudon\ voucher\ benefits\ \-\ provided|a\ monthly\ rigaudon\ voucher\ benefit|a\ monthly\ rigaudon\ voucher\ benefits|the\ monthly\ rigaudon\ voucher\ benefit|rigaudon\ voucher\ benefit\ per\ month|rigaudon\ voucher\ benefits\ per\ month|rigaudon\ voucher\ benefit\ per\ year|rigaudon\ voucher\ benefits\ per\ year|rigaudon\ voucher\ benefit\ \(worth\ \$100\)|rigaudon\ voucher\ benefits\ \(worth\ \$100\)|rigaudon\ voucher\ benefit\ \&\ more|rigaudon\ voucher\ benefits\ \&\ more|rigaudon\ voucher\ benefit\ from\ day\ one|rigaudon\ voucher\ benefits\ from\ day\ one|rigaudon\ voucher\ benefit\ for\ every\ employee|rigaudon\ voucher\ benefits\ for\ every\ employee|rigaudon\ voucher\ benefit\ for\ each\ employee|rigaudon\ voucher\ benefits\ for\ each\ employee|rigaudon\ voucher\ benefit\ for\ every\ worker|rigaudon\ voucher\ benefits\ for\ every\ worker|rigaudon\ voucher\ benefit\ for\ each\ worker|rigaudon\ voucher\ benefits\ for\ each\ worker|rigaudon\ voucher\ benefit\ for\ employee|rigaudon\ voucher\ benefits\ for\ employee|rigaudon\ voucher\ benefit\ for\ worker|rigaudon\ voucher\ benefits\ for\ worker|rigaudon\ voucher\ benefit\ for\ all\ the\ staff|rigaudon\ voucher\ benefits\ for\ all\ the\ staff|rigaudon\ voucher\ benefit\ for\ all\ the\ employees|rigaudon\ voucher\ benefits\ for\ all\ the\ employees|rigaudon\ voucher\ benefit\ perks|rigaudon\ voucher\ benefits\ perks|rigaudon\ voucher\ benefit\ weekly|rigaudon\ voucher\ benefits\ weekly|rigaudon\ voucher\ benefit\ \$700|rigaudon\ voucher\ benefits\ \$700|rigaudon\ voucher\ benefit\ \$500|rigaudon\ voucher\ benefits\ \$500|rigaudon\ voucher\ benefit\ worth\ \$950|rigaudon\ voucher\ benefits\ worth\ \$950|rigaudon\ voucher\ benefit\ worth\ \$700|rigaudon\ voucher\ benefits\ worth\ \$700|rigaudon\ voucher\ benefit\ up\ to\ \$700|rigaudon\ voucher\ benefits\ up\ to\ \$700|rigaudon\ voucher\ benefit\ for\ sons|rigaudon\ voucher\ benefits\ for\ sons|rigaudon\ voucher\ benefit\ for\ daughters|rigaudon\ voucher\ benefits\ for\ daughters|rigaudon\ voucher\ benefit\ for\ siblings|rigaudon\ voucher\ benefits\ for\ siblings|rigaudon\ voucher\ benefit\ for\ brothers|rigaudon\ voucher\ benefits\ for\ brothers|rigaudon\ voucher\ benefit\ for\ sisters|rigaudon\ voucher\ benefits\ for\ sisters|rigaudon\ voucher\ benefit\ for\ husbands|rigaudon\ voucher\ benefits\ for\ husbands|rigaudon\ voucher\ benefit\ for\ wives|rigaudon\ voucher\ benefits\ for\ wives|rigaudon\ voucher\ benefit\ for\ grandchildren|rigaudon\ voucher\ benefits\ for\ grandchildren|rigaudon\ voucher\ benefit\ for\ nieces|rigaudon\ voucher\ benefits\ for\ nieces|rigaudon\ voucher\ benefit\ for\ nephews|rigaudon\ voucher\ benefits\ for\ nephews|rigaudon\ voucher\ benefit\ for\ uncles|rigaudon\ voucher\ benefits\ for\ uncles|rigaudon\ voucher\ benefit\ for\ aunts|rigaudon\ voucher\ benefits\ for\ aunts|rigaudon\ voucher\ benefit\ for\ cousins|rigaudon\ voucher\ benefits\ for\ cousins|rigaudon\ voucher\ benefit\ wallet|rigaudon\ voucher\ benefits\ wallet|rigaudon\ voucher\ benefit\ gift|rigaudon\ voucher\ benefits\ gift|rigaudon\ voucher\ benefit\ coupon|rigaudon\ voucher\ benefits\ coupon|rigaudon\ voucher\ benefit\ deal|rigaudon\ voucher\ benefits\ deal|rigaudon\ voucher\ benefit\ credit\ card|rigaudon\ voucher\ benefits\ credit\ card|rigaudon\ voucher\ benefit\ gift\ card|rigaudon\ voucher\ benefits\ gift\ card|rigaudon\ voucher\ benefit\ \$2000|rigaudon\ voucher\ benefits\ \$2000|rigaudon\ voucher\ benefit\ worth\ \$2000|rigaudon\ voucher\ benefits\ worth\ \$2000|rigaudon\ voucher\ benefit\ up\ to\ \$2000|rigaudon\ voucher\ benefits\ up\ to\ \$2000|rigaudon\ voucher\ benefit\ \$325|rigaudon\ voucher\ benefits\ \$325|rigaudon\ voucher\ benefit\ \$375|rigaudon\ voucher\ benefits\ \$375|rigaudon\ voucher\ benefit…|rigaudon\ voucher\ benefits…|rigaudon\ voucher\ benefit\ …|rigaudon\ voucher\ benefits\ …|rigaudon\ voucher\ benefit\-|rigaudon\ voucher\ benefits\-|rigaudon\ voucher\ benefit\ \-|rigaudon\ voucher\ benefits\ \-|rigaudon\ voucher\ benefit–|rigaudon\ voucher\ benefits–|rigaudon\ voucher\ benefit—|rigaudon\ voucher\ benefits—|rigaudon\ voucher\ benefit\ wallet\ for\ employees|rigaudon\ voucher\ benefits\ wallet\ for\ employees|rigaudon\ voucher\ benefit\ wallet\ for\ staff|rigaudon\ voucher\ benefits\ wallet\ for\ staff|rigaudon\ voucher\ benefit\ for\ in\-laws|rigaudon\ voucher\ benefits\ for\ in\-laws|rigaudon\ voucher\ benefit\ for\ stepchildren|rigaudon\ voucher\ benefits\ for\ stepchildren|rigaudon\ voucher\ benefit\ for\ stepkids|rigaudon\ voucher\ benefits\ for\ stepkids|rigaudon\ voucher\ benefit\ for\ foster\ children|rigaudon\ voucher\ benefits\ for\ foster\ children|rigaudon\ voucher\ benefit\ for\ adopted\ children|rigaudon\ voucher\ benefits\ for\ adopted\ children|rigaudon\ voucher\ benefit\ for\ godchildren|rigaudon\ voucher\ benefits\ for\ godchildren|rigaudon\ voucher\ benefit\ for\ grandsons|rigaudon\ voucher\ benefits\ for\ grandsons|rigaudon\ voucher\ benefit\ for\ granddaughters|rigaudon\ voucher\ benefits\ for\ granddaughters|rigaudon\ voucher\ benefit\ for\ great\-grandchildren|rigaudon\ voucher\ benefits\ for\ great\-grandchildren|rigaudon\ voucher\ benefit\ for\ parents\-in\-law|rigaudon\ voucher\ benefits\ for\ parents\-in\-law|rigaudon\ voucher\ benefit\ for\ mothers\-in\-law|rigaudon\ voucher\ benefits\ for\ mothers\-in\-law|rigaudon\ voucher\ benefit\ for\ fathers\-in\-law|rigaudon\ voucher\ benefits\ for\ fathers\-in\-law|rigaudon\ voucher\ benefit\ for\ sisters\-in\-law|rigaudon\ voucher\ benefits\ for\ sisters\-in\-law|rigaudon\ voucher\ benefit\ for\ brothers\-in\-law|rigaudon\ voucher\ benefits\ for\ brothers\-in\-law|rigaudon\ voucher\ benefit\ check|rigaudon\ voucher\ benefits\ check|rigaudon\ voucher\ benefit\ payout|rigaudon\ voucher\ benefits\ payout|rigaudon\ voucher\ benefit\ app|rigaudon\ voucher\ benefits\ app|rigaudon\ voucher\ benefit\ portal|rigaudon\ voucher\ benefits\ portal|rigaudon\ voucher\ benefit\ account|rigaudon\ voucher\ benefits\ account|rigaudon\ voucher\ benefit\ balance|rigaudon\ voucher\ benefits\ balance|rigaudon\ voucher\ benefit\ \$2500|rigaudon\ voucher\ benefits\ \$2500|rigaudon\ voucher\ benefit\ worth\ \$2500|rigaudon\ voucher\ benefits\ worth\ \$2500|rigaudon\ voucher\ benefit\ up\ to\ \$2500|rigaudon\ voucher\ benefits\ up\ to\ \$2500|rigaudon\ voucher\ benefit\ \$100|rigaudon\ voucher\ benefits\ \$100|rigaudon\ voucher\ benefit\ \$425|rigaudon\ voucher\ benefits\ \$425|rigaudon\ voucher\ benefit\ \$475|rigaudon\ voucher\ benefits\ \$475|rigaudon\ voucher\ benefit\ each\ month|rigaudon\ voucher\ benefits\ each\ month|rigaudon\ voucher\ benefit\ every\ month|rigaudon\ voucher\ benefits\ every\ month|rigaudon\ voucher\ benefit\ each\ year|rigaudon\ voucher\ benefits\ each\ year|rigaudon\ voucher\ benefit\ every\ year|rigaudon\ voucher\ benefits\ every\ year|rigaudon\ voucher\ benefit\ each\ week|rigaudon\ voucher\ benefits\ each\ week|rigaudon\ voucher\ benefit\ every\ week|rigaudon\ voucher\ benefits\ every\ week|rigaudon\ voucher\ benefit\ each\ day|rigaudon\ voucher\ benefits\ each\ day|rigaudon\ voucher\ benefit\ every\ day|rigaudon\ voucher\ benefits\ every\ day|rigaudon\ voucher\ benefit\ per\ week|rigaudon\ voucher\ benefits\ per\ week|rigaudon\ voucher\ benefit\ per\ day|rigaudon\ voucher\ benefits\ per\ day|rigaudon\ voucher\ benefit;|rigaudon\ voucher\ benefits;|rigaudon\ voucher\ benefit,|rigaudon\ voucher\ benefits,|rigaudon\ voucher\ benefit\ check\ for\ employees|rigaudon\ voucher\ benefits\ check\ for\ employees|rigaudon\ voucher\ benefit\ account\ for\ staff|rigaudon\ voucher\ benefits\ account\ for\ staff|free\ rigaudon\ voucher\ benefits\ for\ all\ staff|free\ rigaudon\ voucher\ benefit\ for\ all\ employees|free\ rigaudon\ voucher\ benefits\ for\ all\ employees|free\ rigaudon\ voucher\ benefits\ for\ team|free\ rigaudon\ voucher\ benefit\ for\ volunteers|free\ rigaudon\ voucher\ benefits\ for\ volunteers|free\ rigaudon\ voucher\ benefit\ for\ workers|free\ rigaudon\ voucher\ benefits\ for\ workers|free\ rigaudon\ voucher\ benefit\ for\ everyone|free\ rigaudon\ voucher\ benefits\ for\ everyone|free\ rigaudon\ voucher\ benefit\ for\ team\ members|free\ rigaudon\ voucher\ benefits\ for\ team\ members|free\ rigaudon\ voucher\ benefit\ for\ colleagues|free\ rigaudon\ voucher\ benefits\ for\ colleagues|includes\ rigaudon\ voucher\ benefit\ for\ staff|includes\ rigaudon\ voucher\ benefits\ for\ staff|includes\ rigaudon\ voucher\ benefit\ for\ employees|includes\ rigaudon\ voucher\ benefits\ for\ employees|includes\ rigaudon\ voucher\ benefit\ for\ all\ staff|includes\ rigaudon\ voucher\ benefits\ for\ all\ staff|includes\ rigaudon\ voucher\ benefit\ for\ all\ employees|includes\ rigaudon\ voucher\ benefits\ for\ all\ employees|includes\ rigaudon\ voucher\ benefit\ for\ team|includes\ rigaudon\ voucher\ benefits\ for\ team|includes\ rigaudon\ voucher\ benefit\ for\ volunteers|includes\ rigaudon\ voucher\ benefits\ for\ volunteers|includes\ rigaudon\ voucher\ benefit\ for\ workers|includes\ rigaudon\ voucher\ benefits\ for\ workers|includes\ rigaudon\ voucher\ benefit\ for\ everyone|includes\ rigaudon\ voucher\ benefits\ for\ everyone|includes\ rigaudon\ voucher\ benefit\ for\ team\ members|includes\ rigaudon\ voucher\ benefits\ for\ team\ members|includes\ rigaudon\ voucher\ benefit\ for\ colleagues|includes\ rigaudon\ voucher\ benefits\ for\ colleagues|with\ rigaudon\ voucher\ benefit\ for\ staff|with\ rigaudon\ voucher\ benefits\ for\ staff|with\ rigaudon\ voucher\ benefit\ for\ employees|with\ rigaudon\ voucher\ benefits\ for\ employees|with\ rigaudon\ voucher\ benefit\ for\ all\ staff|with\ rigaudon\ voucher\ benefits\ for\ all\ staff|with\ rigaudon\ voucher\ benefit\ for\ all\ employees|with\ rigaudon\ voucher\ benefits\ for\ all\ employees|with\ rigaudon\ voucher\ benefit\ for\ team|with\ rigaudon\ voucher\ benefits\ for\ team|with\ rigaudon\ voucher\ benefit\ for\ volunteers|with\ rigaudon\ voucher\ benefits\ for\ volunteers|with\ rigaudon\ voucher\ benefit\ for\ workers|with\ rigaudon\ voucher\ benefits\ for\ workers|with\ rigaudon\ voucher\ benefit\ for\ everyone|with\ rigaudon\ voucher\ benefits\ for\ everyone|with\ rigaudon\ voucher\ benefit\ for\ team\ members|with\ rigaudon\ voucher\ benefits\ for\ team\ members|with\ rigaudon\ voucher\ benefit\ for\ colleagues|with\ rigaudon\ voucher\ benefits\ for\ colleagues|our\ rigaudon\ voucher\ benefits\ for\ employees|our\ rigaudon\ voucher\ benefit\ for\ all\ staff|our\ rigaudon\ voucher\ benefits\ for\ all\ staff|our\ rigaudon\ voucher\ benefit\ for\ all\ employees|our\ rigaudon\ voucher\ benefits\ for\ all\ employees|our\ rigaudon\ voucher\ benefits\ for\ team|our\ rigaudon\ voucher\ benefit\ for\ volunteers|our\ rigaudon\ voucher\ benefits\ for\ volunteers|our\ rigaudon\ voucher\ benefit\ for\ workers|our\ rigaudon\ voucher\ benefits\ for\ workers|our\ rigaudon\ voucher\ benefit\ for\ everyone|our\ rigaudon\ voucher\ benefits\ for\ everyone|our\ rigaudon\ voucher\ benefit\ for\ team\ members|our\ rigaudon\ voucher\ benefits\ for\ team\ members|our\ rigaudon\ voucher\ benefit\ for\ colleagues|our\ rigaudon\ voucher\ benefits\ for\ colleagues|your\ rigaudon\ voucher\ benefits\ for\ staff|your\ rigaudon\ voucher\ benefit\ for\ employees|your\ rigaudon\ voucher\ benefits\ for\ employees|your\ rigaudon\ voucher\ benefit\ for\ all\ staff|your\ rigaudon\ voucher\ benefits\ for\ all\ staff|your\ rigaudon\ voucher\ benefit\ for\ all\ employees|your\ rigaudon\ voucher\ benefits\ for\ all\ employees|your\ rigaudon\ voucher\ benefit\ for\ team|your\ rigaudon\ voucher\ benefits\ for\ team|your\ rigaudon\ voucher\ benefit\ for\ volunteers|your\ rigaudon\ voucher\ benefits\ for\ volunteers|your\ rigaudon\ voucher\ benefit\ for\ workers|your\ rigaudon\ voucher\ benefits\ for\ workers|your\ rigaudon\ voucher\ benefit\ for\ everyone|your\ rigaudon\ voucher\ benefits\ for\ everyone|your\ rigaudon\ voucher\ benefit\ for\ team\ members|your\ rigaudon\ voucher\ benefits\ for\ team\ members|your\ rigaudon\ voucher\ benefit\ for\ colleagues|your\ rigaudon\ voucher\ benefits\ for\ colleagues|rigaudon\ voucher\ benefit\ for\ widows|rigaudon\ voucher\ benefits\ for\ widows|rigaudon\ voucher\ benefit\ for\ widowers|rigaudon\ voucher\ benefits\ for\ widowers|rigaudon\ voucher\ benefit\ for\ orphans|rigaudon\ voucher\ benefits\ for\ orphans|rigaudon\ voucher\ benefit\ for\ foster\ parents|rigaudon\ voucher\ benefits\ for\ foster\ parents|rigaudon\ voucher\ benefit\ for\ single\ parents|rigaudon\ voucher\ benefits\ for\ single\ parents|rigaudon\ voucher\ benefit\ for\ new\ parents|rigaudon\ voucher\ benefits\ for\ new\ parents|rigaudon\ voucher\ benefit\ for\ expecting\ mothers|rigaudon\ voucher\ benefits\ for\ expecting\ mothers|rigaudon\ voucher\ benefit\ for\ pregnant\ women|rigaudon\ voucher\ benefits\ for\ pregnant\ women|rigaudon\ voucher\ benefit\ helpline|rigaudon\ voucher\ benefits\ helpline|rigaudon\ voucher\ benefit\ hotline|rigaudon\ voucher\ benefits\ hotline|rigaudon\ voucher\ benefit\ center|rigaudon\ voucher\ benefits\ center|rigaudon\ voucher\ benefit\ centre|rigaudon\ voucher\ benefits\ centre|rigaudon\ voucher\ benefit\ office|rigaudon\ voucher\ benefits\ office|rigaudon\ voucher\ benefit\ desk|rigaudon\ voucher\ benefits\ desk|rigaudon\ voucher\ benefit\ line|rigaudon\ voucher\ benefits\ line|rigaudon\ voucher\ benefit\ \$3000|rigaudon\ voucher\ benefits\ \$3000|rigaudon\ voucher\ benefit\ worth\ \$3000|rigaudon\ voucher\ benefits\ worth\ \$3000|rigaudon\ voucher\ benefit\ up\ to\ \$3000|rigaudon\ voucher\ benefits\ up\ to\ \$3000|rigaudon\ voucher\ benefit\ \$525|rigaudon\ voucher\ benefits\ \$525|rigaudon\ voucher\ benefit\ \$575|rigaudon\ voucher\ benefits\ \$575|rigaudon\ voucher\ benefit\ twice\ a\ month|rigaudon\ voucher\ benefits\ twice\ a\ month|rigaudon\ voucher\ benefit\ twice\ a\ year|rigaudon\ voucher\ benefits\ twice\ a\ year|rigaudon\ voucher\ benefit\ once\ a\ month|rigaudon\ voucher\ benefits\ once\ a\ month|rigaudon\ voucher\ benefit\ once\ a\ year|rigaudon\ voucher\ benefits\ once\ a\ year|rigaudon\ voucher\ benefit\.\.|rigaudon\ voucher\ benefits\.\.|free\ rigaudon\-voucher\ benefit|free\ rigaudon\-voucher\ benefits|includes\ rigaudon\-voucher\ benefit|includes\ rigaudon\-voucher\ benefits|with\ rigaudon\-voucher\ benefit|with\ rigaudon\-voucher\ benefits|our\ rigaudon\-voucher\ benefit|our\ rigaudon\-voucher\ benefits|your\ rigaudon\-voucher\ benefit|your\ rigaudon\-voucher\ benefits|a\ rigaudon\-voucher\ benefits|the\ rigaudon\-voucher\ benefit|monthly\ rigaudon\-voucher\ benefit|monthly\ rigaudon\-voucher\ benefits|annual\ rigaudon\-voucher\ benefit|annual\ rigaudon\-voucher\ benefits|generous\ rigaudon\-voucher\ benefit|generous\ rigaudon\-voucher\ benefits|paid\ rigaudon\-voucher\ benefit|paid\ rigaudon\-voucher\ benefits|rigaudon\-voucher\ benefits\ for\ employees|rigaudon\-voucher\ benefits\ for\ all\ staff|rigaudon\-voucher\ benefits\ for\ all\ employees|rigaudon\-voucher\ benefits\ for\ team|rigaudon\-voucher\ benefit\ for\ volunteers|rigaudon\-voucher\ benefits\ for\ volunteers|rigaudon\-voucher\ benefit\ for\ workers|rigaudon\-voucher\ benefits\ for\ workers|rigaudon\-voucher\ benefit\ for\ everyone|rigaudon\-voucher\ benefits\ for\ everyone|rigaudon\-voucher\ benefit\ for\ team\ members|rigaudon\-voucher\ benefits\ for\ team\ members|rigaudon\-voucher\ benefit\ for\ colleagues|rigaudon\-voucher\ benefits\ for\ colleagues|rigaudon\-voucher\ benefit\ for\ contractors|rigaudon\-voucher\ benefits\ for\ contractors|rigaudon\-voucher\ benefit\ for\ interns|rigaudon\-voucher\ benefits\ for\ interns|rigaudon\-voucher\ benefit\ package|rigaudon\-voucher\ benefits\ package|rigaudon\-voucher\ benefit\ scheme|rigaudon\-voucher\ benefits\ scheme|rigaudon\-voucher\ benefit\ policy|rigaudon\-voucher\ benefits\ policy|rigaudon\-voucher\ benefit\ perk|rigaudon\-voucher\ benefits\ perk|rigaudon\-voucher\ benefit\ options|rigaudon\-voucher\ benefits\ options|rigaudon\ voucher\ benefit\ \$3500|rigaudon\ voucher\ benefits\ \$3500|rigaudon\ voucher\ benefit\ worth\ \$3500|rigaudon\ voucher\ benefits\ worth\ \$3500|rigaudon\ voucher\ benefit\ up\ to\ \$3500|rigaudon\ voucher\ benefits\ up\ to\ \$3500|rigaudon\ voucher\ benefit\ \$625|rigaudon\ voucher\ benefits\ \$625|rigaudon\ voucher\ benefit\ \$675|rigaudon\ voucher\ benefits\ \$675|rigaudon\ voucher\ benefit\ for\ stepparents|rigaudon\ voucher\ benefits\ for\ stepparents|rigaudon\ voucher\ benefit\ for\ stepmothers|rigaudon\ voucher\ benefits\ for\ stepmothers|rigaudon\ voucher\ benefit\ for\ stepfathers|rigaudon\ voucher\ benefits\ for\ stepfathers|rigaudon\ voucher\ benefit\ for\ godparents|rigaudon\ voucher\ benefits\ for\ godparents|rigaudon\ voucher\ benefit\ for\ godmothers|rigaudon\ voucher\ benefits\ for\ godmothers|rigaudon\ voucher\ benefit\ for\ godfathers|rigaudon\ voucher\ benefits\ for\ godfathers|rigaudon\ voucher\ benefit\ for\ boyfriends|rigaudon\ voucher\ benefits\ for\ boyfriends|rigaudon\ voucher\ benefit\ for\ girlfriends|rigaudon\ voucher\ benefits\ for\ girlfriends|rigaudon\ voucher\ benefit\ marketplace|rigaudon\ voucher\ benefits\ marketplace|rigaudon\ voucher\ benefit\ store|rigaudon\ voucher\ benefits\ store|rigaudon\ voucher\ benefit\ shop|rigaudon\ voucher\ benefits\ shop|rigaudon\ voucher\ benefit\ catalog|rigaudon\ voucher\ benefits\ catalog|rigaudon\ voucher\ benefit\ catalogue|rigaudon\ voucher\ benefits\ catalogue|rigaudon\ voucher\ benefit\ directory|rigaudon\ voucher\ benefits\ directory|rigaudon\ voucher\ benefit\ guide|rigaudon\ voucher\ benefits\ guide|rigaudon\ voucher\ benefit\ handbook|rigaudon\ voucher\ benefits\ handbook|rigaudon\ voucher\ benefit\ every\ other\ month|rigaudon\ voucher\ benefits\ every\ other\ month|rigaudon\ voucher\ benefit\ every\ other\ year|rigaudon\ voucher\ benefits\ every\ other\ year|rigaudon\ voucher\ benefit\ every\ other\ week|rigaudon\ voucher\ benefits\ every\ other\ week|rigaudon\ voucher\ benefit\ twice\ weekly|rigaudon\ voucher\ benefits\ twice\ weekly|rigaudon\ voucher\ benefit\ twice\ monthly|rigaudon\ voucher\ benefits\ twice\ monthly|rigaudon\ voucher\ benefit\ twice\ yearly|rigaudon\ voucher\ benefits\ twice\ yearly|rigaudon\ voucher\ benefit\ once\ weekly|rigaudon\ voucher\ benefits\ once\ weekly|rigaudon\ voucher\ benefits\.\.\.|"rigaudon\ voucher\ benefit"|"rigaudon\ voucher\ benefits"|'rigaudon\ voucher\ benefit'|'rigaudon\ voucher\ benefits'|“rigaudon\ voucher\ benefit”|“rigaudon\ voucher\ benefits”|‘rigaudon\ voucher\ benefit’|‘rigaudon\ voucher\ benefits’|\[rigaudon\ voucher\ benefit\]|\[rigaudon\ voucher\ benefits\]|\{rigaudon\ voucher\ benefit\}|\{rigaudon\ voucher\ benefits\}|«rigaudon\ voucher\ benefit»|«rigaudon\ voucher\ benefits»|\(rigaudon\ voucher\ benefit|\(rigaudon\ voucher\ benefits|\[rigaudon\ voucher\ benefit|\[rigaudon\ voucher\ benefits|rigaudon​\ voucher\ benefit|rigaudon​\ voucher\ benefits|rigaudon\ voucher\ bene​fit|rigaudon\ voucher\ bene​fits|rigaudon‌\ voucher\ benefit|rigaudon‌\ voucher\ benefits|rigaudon\ voucher\ bene‌fit|rigaudon\ voucher\ bene‌fits|rigaudon‍\ voucher\ benefit|rigaudon‍\ voucher\ benefits|rigaudon\ voucher\ bene‍fit|rigaudon\ voucher\ bene‍fits|rigaudon­\ voucher\ benefit|rigaudon­\ voucher\ benefits|rigaudon\ voucher\ bene­fit|rigaudon\ voucher\ bene­fits|rigaudon⁠\ voucher\ benefit|rigaudon⁠\ voucher\ benefits|rigaudon\ voucher\ bene⁠fit|rigaudon\ voucher\ bene⁠fits|rigaudon﻿\ voucher\ benefit|rigaudon﻿\ voucher\ benefits|rigaudon\ voucher\ bene﻿fit|rigaudon\ voucher\ bene﻿fits|rigaudon\ voucher\ benefit\ \&\ perks|rigaudon\ voucher\ benefits\ \&\ perks|rigaudon\ voucher\ benefit\ \+\ perks|rigaudon\ voucher\ benefits\ \+\ perks|rigaudon\ voucher\ benefit\ \&\ benefits|rigaudon\ voucher\ benefits\ \&\ benefits|rigaudon\ voucher\ benefit\ \+\ benefits|rigaudon\ voucher\ benefits\ \+\ benefits|rigaudon\ voucher\ benefit\ \&\ extras|rigaudon\ voucher\ benefits\ \&\ extras|rigaudon\ voucher\ benefit\ \+\ extras|rigaudon\ voucher\ benefits\ \+\ extras|plus\ rigaudon\ voucher\ benefit|plus\ rigaudon\ voucher\ benefits|plus\ rigaudon\ voucher\ benefit\ program|plus\ rigaudon\ voucher\ benefits\ program|also\ rigaudon\ voucher\ benefit|also\ rigaudon\ voucher\ benefits|also\ rigaudon\ voucher\ benefit\ program|also\ rigaudon\ voucher\ benefits\ program|our\ rigaudon\ voucher\ benefit\ scheme|our\ rigaudon\ voucher\ benefits\ scheme|our\ rigaudon\ voucher\ benefit\ perk|our\ rigaudon\ voucher\ benefits\ perk|your\ rigaudon\ voucher\ benefits\ program|your\ rigaudon\ voucher\ benefits\ plan|your\ rigaudon\ voucher\ benefit\ package|your\ rigaudon\ voucher\ benefits\ package|your\ rigaudon\ voucher\ benefit\ scheme|your\ rigaudon\ voucher\ benefits\ scheme|your\ rigaudon\ voucher\ benefit\ perk|your\ rigaudon\ voucher\ benefits\ perk|the\ rigaudon\ voucher\ benefits\ program|the\ rigaudon\ voucher\ benefits\ scheme|the\ rigaudon\ voucher\ benefits\ perk|a\ rigaudon\ voucher\ benefits\ scheme|a\ rigaudon\ voucher\ benefits\ perk|free\ rigaudon\ voucher\ benefit\ package|free\ rigaudon\ voucher\ benefits\ package|free\ rigaudon\ voucher\ benefit\ scheme|free\ rigaudon\ voucher\ benefits\ scheme|free\ rigaudon\ voucher\ benefit\ perk|free\ rigaudon\ voucher\ benefits\ perk|staff\ rigaudon\ voucher\ benefits\ program|staff\ rigaudon\ voucher\ benefit\ plan|staff\ rigaudon\ voucher\ benefits\ plan|staff\ rigaudon\ voucher\ benefit\ package|staff\ rigaudon\ voucher\ benefits\ package|staff\ rigaudon\ voucher\ benefit\ scheme|staff\ rigaudon\ voucher\ benefits\ scheme|staff\ rigaudon\ voucher\ benefit\ perk|staff\ rigaudon\ voucher\ benefits\ perk|employee\ rigaudon\ voucher\ benefits\ plan|employee\ rigaudon\ voucher\ benefit\ package|employee\ rigaudon\ voucher\ benefits\ package|employee\ rigaudon\ voucher\ benefit\ scheme|employee\ rigaudon\ voucher\ benefits\ scheme|employee\ rigaudon\ voucher\ benefit\ perk|employee\ rigaudon\ voucher\ benefits\ perk|monthly\ rigaudon\ voucher\ benefit\ scheme|monthly\ rigaudon\ voucher\ benefits\ scheme|monthly\ rigaudon\ voucher\ benefit\ perk|monthly\ rigaudon\ voucher\ benefits\ perk|annual\ rigaudon\ voucher\ benefits\ program|annual\ rigaudon\ voucher\ benefits\ plan|annual\ rigaudon\ voucher\ benefits\ package|annual\ rigaudon\ voucher\ benefit\ scheme|annual\ rigaudon\ voucher\ benefits\ scheme|annual\ rigaudon\ voucher\ benefit\ perk|annual\ rigaudon\ voucher\ benefits\ perk|generous\ rigaudon\ voucher\ benefits\ plan|generous\ rigaudon\ voucher\ benefits\ package|generous\ rigaudon\ voucher\ benefit\ scheme|generous\ rigaudon\ voucher\ benefits\ scheme|generous\ rigaudon\ voucher\ benefit\ perk|generous\ rigaudon\ voucher\ benefits\ perk|paid\ rigaudon\ voucher\ benefit\ program|paid\ rigaudon\ voucher\ benefits\ program|paid\ rigaudon\ voucher\ benefit\ plan|paid\ rigaudon\ voucher\ benefits\ plan|paid\ rigaudon\ voucher\ benefit\ package|paid\ rigaudon\ voucher\ benefits\ package|paid\ rigaudon\ voucher\ benefit\ scheme|paid\ rigaudon\ voucher\ benefits\ scheme|paid\ rigaudon\ voucher\ benefit\ perk|paid\ rigaudon\ voucher\ benefits\ perk|includes\ rigaudon\ voucher\ benefit\ program|includes\ rigaudon\ voucher\ benefits\ program|includes\ rigaudon\ voucher\ benefit\ plan|includes\ rigaudon\ voucher\ benefits\ plan|includes\ rigaudon\ voucher\ benefit\ package|includes\ rigaudon\ voucher\ benefits\ package|includes\ rigaudon\ voucher\ benefit\ scheme|includes\ rigaudon\ voucher\ benefits\ scheme|includes\ rigaudon\ voucher\ benefit\ perk|includes\ rigaudon\ voucher\ benefits\ perk|with\ rigaudon\ voucher\ benefit\ program|with\ rigaudon\ voucher\ benefits\ program|with\ rigaudon\ voucher\ benefit\ plan|with\ rigaudon\ voucher\ benefits\ plan|with\ rigaudon\ voucher\ benefit\ package|with\ rigaudon\ voucher\ benefits\ package|with\ rigaudon\ voucher\ benefit\ scheme|with\ rigaudon\ voucher\ benefits\ scheme|with\ rigaudon\ voucher\ benefit\ perk|with\ rigaudon\ voucher\ benefits\ perk|rigaudon\ voucher\ benefit\ for\ fiances|rigaudon\ voucher\ benefits\ for\ fiances|rigaudon\ voucher\ benefit\ for\ fiancees|rigaudon\ voucher\ benefits\ for\ fiancees|rigaudon\ voucher\ benefit\ for\ roommates|rigaudon\ voucher\ benefits\ for\ roommates|rigaudon\ voucher\ benefit\ for\ housemates|rigaudon\ voucher\ benefits\ for\ housemates|rigaudon\ voucher\ benefit\ for\ neighbors|rigaudon\ voucher\ benefits\ for\ neighbors|rigaudon\ voucher\ benefit\ for\ neighbours|rigaudon\ voucher\ benefits\ for\ neighbours|rigaudon\ voucher\ benefit\ for\ guests|rigaudon\ voucher\ benefits\ for\ guests|rigaudon\ voucher\ benefit\ for\ visitors|rigaudon\ voucher\ benefits\ for\ visitors|rigaudon\ voucher\ benefit\ lounge|rigaudon\ voucher\ benefits\ lounge|rigaudon\ voucher\ benefit\ room|rigaudon\ voucher\ benefits\ room|rigaudon\ voucher\ benefit\ space|rigaudon\ voucher\ benefits\ space|rigaudon\ voucher\ benefit\ area|rigaudon\ voucher\ benefits\ area|rigaudon\ voucher\ benefit\ zone|rigaudon\ voucher\ benefits\ zone|rigaudon\ voucher\ benefit\ corner|rigaudon\ voucher\ benefits\ corner|rigaudon\ voucher\ benefit\ hub|rigaudon\ voucher\ benefits\ hub|rigaudon\ voucher\ benefit\ club|rigaudon\ voucher\ benefits\ club|rigaudon\ voucher\ benefit\ \$4000|rigaudon\ voucher\ benefits\ \$4000|rigaudon\ voucher\ benefit\ worth\ \$4000|rigaudon\ voucher\ benefits\ worth\ \$4000|rigaudon\ voucher\ benefit\ up\ to\ \$4000|rigaudon\ voucher\ benefits\ up\ to\ \$4000|rigaudon\ voucher\ benefit\ \$725|rigaudon\ voucher\ benefits\ \$725|rigaudon\ voucher\ benefit\ \$775|rigaudon\ voucher\ benefits\ \$775|rigaudon\ voucher\ benefit\ every\ fortnight|rigaudon\ voucher\ benefits\ every\ fortnight|rigaudon\ voucher\ benefit\ fortnightly|rigaudon\ voucher\ benefits\ fortnightly|rigaudon\ voucher\ benefit\ biweekly|rigaudon\ voucher\ benefits\ biweekly|rigaudon\ voucher\ benefit\ every\ two\ weeks|rigaudon\ voucher\ benefits\ every\ two\ weeks|rigaudon\ voucher\ benefit\ every\ two\ months|rigaudon\ voucher\ benefits\ every\ two\ months|rigaudon\ voucher\ benefit\~|rigaudon\ voucher\ benefits\~|rigaudon\ voucher\ benefit\*|rigaudon\ voucher\ benefits\*|rigaudon\ voucher\ benefit\ for\ landlords|rigaudon\ voucher\ benefits\ for\ landlords|rigaudon\ voucher\ benefit\ for\ landladies|rigaudon\ voucher\ benefits\ for\ landladies|rigaudon\ voucher\ benefit\ for\ tenants|rigaudon\ voucher\ benefits\ for\ tenants|rigaudon\ voucher\ benefit\ for\ renters|rigaudon\ voucher\ benefits\ for\ renters|rigaudon\ voucher\ benefit\ for\ homeowners|rigaudon\ voucher\ benefits\ for\ homeowners|rigaudon\ voucher\ benefit\ for\ residents|rigaudon\ voucher\ benefits\ for\ residents|rigaudon\ voucher\ benefit\ for\ occupants|rigaudon\ voucher\ benefits\ for\ occupants|rigaudon\ voucher\ benefit\ for\ dwellers|rigaudon\ voucher\ benefits\ for\ dwellers|rigaudon\ voucher\ benefit\ for\ lodgers|rigaudon\ voucher\ benefits\ for\ lodgers|rigaudon\ voucher\ benefit\ for\ boarders|rigaudon\ voucher\ benefits\ for\ boarders|rigaudon\ voucher\ benefit\ arena|rigaudon\ voucher\ benefits\ arena|rigaudon\ voucher\ benefit\ stadium|rigaudon\ voucher\ benefits\ stadium|rigaudon\ voucher\ benefit\ venue|rigaudon\ voucher\ benefits\ venue|rigaudon\ voucher\ benefit\ campus|rigaudon\ voucher\ benefits\ campus|rigaudon\ voucher\ benefit\ facility|rigaudon\ voucher\ benefits\ facility|rigaudon\ voucher\ benefit\ complex|rigaudon\ voucher\ benefits\ complex|rigaudon\ voucher\ benefit\ pavilion|rigaudon\ voucher\ benefits\ pavilion|rigaudon\ voucher\ benefit\ terrace|rigaudon\ voucher\ benefits\ terrace|rigaudon\ voucher\ benefit\ balcony|rigaudon\ voucher\ benefits\ balcony|rigaudon\ voucher\ benefit\ deck|rigaudon\ voucher\ benefits\ deck|rigaudon\ voucher\ benefit\ patio|rigaudon\ voucher\ benefits\ patio|rigaudon\ voucher\ benefit\ \$4500|rigaudon\ voucher\ benefits\ \$4500|rigaudon\ voucher\ benefit\ worth\ \$4500|rigaudon\ voucher\ benefits\ worth\ \$4500|rigaudon\ voucher\ benefit\ up\ to\ \$4500|rigaudon\ voucher\ benefits\ up\ to\ \$4500|rigaudon\ voucher\ benefit\ \$825|rigaudon\ voucher\ benefits\ \$825|rigaudon\ voucher\ benefit\ \$875|rigaudon\ voucher\ benefits\ \$875|rigaudon\ voucher\ benefit\ each\ quarter|rigaudon\ voucher\ benefits\ each\ quarter|rigaudon\ voucher\ benefit\ per\ quarter|rigaudon\ voucher\ benefits\ per\ quarter|rigaudon\ voucher\ benefit\ every\ semester|rigaudon\ voucher\ benefits\ every\ semester|rigaudon\ voucher\ benefit\ each\ semester|rigaudon\ voucher\ benefits\ each\ semester|rigaudon\ voucher\ benefit\ per\ semester|rigaudon\ voucher\ benefits\ per\ semester|rigaudon\ voucher\ benefit\ every\ trimester|rigaudon\ voucher\ benefits\ every\ trimester|rigaudon\ voucher\ benefit\^|rigaudon\ voucher\ benefits\^|rigaudon\ voucher\ benefit\#|rigaudon\ voucher\ benefits\#|rigaudon\ voucher\ benefit@|rigaudon\ voucher\ benefits@|•rigaudon\ voucher\ benefit|•rigaudon\ voucher\ benefits|\*\ rigaudon\ voucher\ benefit|\*\ rigaudon\ voucher\ benefits|>\ rigaudon\ voucher\ benefit|>\ rigaudon\ voucher\ benefits|—\ rigaudon\ voucher\ benefit|—\ rigaudon\ voucher\ benefits|–\ rigaudon\ voucher\ benefit|–\ rigaudon\ voucher\ benefits|enjoy\ rigaudon\ voucher\ benefit|enjoy\ rigaudon\ voucher\ benefits|enjoy\ rigaudon\ voucher\ benefit\ program|enjoy\ rigaudon\ voucher\ benefits\ program|get\ rigaudon\ voucher\ benefit|get\ rigaudon\ voucher\ benefits|get\ rigaudon\ voucher\ benefit\ program|get\ rigaudon\ voucher\ benefits\ program|receive\ rigaudon\ voucher\ benefit|receive\ rigaudon\ voucher\ benefits|receive\ rigaudon\ voucher\ benefit\ program|receive\ rigaudon\ voucher\ benefits\ program|offering\ rigaudon\ voucher\ benefit|offering\ rigaudon\ voucher\ benefits|offering\ rigaudon\ voucher\ benefit\ program|offering\ rigaudon\ voucher\ benefits\ program|providing\ rigaudon\ voucher\ benefit|providing\ rigaudon\ voucher\ benefits|providing\ rigaudon\ voucher\ benefit\ program|providing\ rigaudon\ voucher\ benefits\ program|featuring\ rigaudon\ voucher\ benefit|featuring\ rigaudon\ voucher\ benefits|featuring\ rigaudon\ voucher\ benefit\ program|featuring\ rigaudon\ voucher\ benefits\ program|rigaudon\ voucher\ benefit\ \&\ rewards|rigaudon\ voucher\ benefits\ \&\ rewards|rigaudon\ voucher\ benefit\ \+\ rewards|rigaudon\ voucher\ benefits\ \+\ rewards|rigaudon\ voucher\ benefit\ \&\ savings|rigaudon\ voucher\ benefits\ \&\ savings|rigaudon\ voucher\ benefit\ \+\ savings|rigaudon\ voucher\ benefits\ \+\ savings|rigaudon\ voucher\ benefit\ \&\ discounts|rigaudon\ voucher\ benefits\ \&\ discounts|rigaudon\ voucher\ benefit\ \+\ discounts|rigaudon\ voucher\ benefits\ \+\ discounts|‹rigaudon\ voucher\ benefit›|‹rigaudon\ voucher\ benefits›|„rigaudon\ voucher\ benefit“|„rigaudon\ voucher\ benefits“|〈rigaudon\ voucher\ benefit〉|〈rigaudon\ voucher\ benefits〉|​rigaudon\ voucher\ benefit|​rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit​|rigaudon\ voucher\ benefits​|⁠rigaudon\ voucher\ benefit|⁠rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit⁠|rigaudon\ voucher\ benefits⁠|﻿rigaudon\ voucher\ benefit|﻿rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit﻿|rigaudon\ voucher\ benefits﻿|great\ rigaudon\ voucher\ benefit|great\ rigaudon\ voucher\ benefits|great\ rigaudon\ voucher\ benefit\ program|discounted\ rigaudon\ voucher\ benefit|discounted\ rigaudon\ voucher\ benefits|discounted\ rigaudon\ voucher\ benefit\ program|employer\-paid\ rigaudon\ voucher\ benefit|employer\-paid\ rigaudon\ voucher\ benefits|employer\-paid\ rigaudon\ voucher\ benefit\ program|company\-paid\ rigaudon\ voucher\ benefit|company\-paid\ rigaudon\ voucher\ benefits|company\-paid\ rigaudon\ voucher\ benefit\ program|exclusive\ rigaudon\ voucher\ benefit|exclusive\ rigaudon\ voucher\ benefits|exclusive\ rigaudon\ voucher\ benefit\ program|premium\ rigaudon\ voucher\ benefit|premium\ rigaudon\ voucher\ benefits|premium\ rigaudon\ voucher\ benefit\ program|rigaudon\ voucher\ benefit\ after\ probation|rigaudon\ voucher\ benefits\ after\ probation|rigaudon\ voucher\ benefit\ for\ part\-time\ employees|rigaudon\ voucher\ benefits\ for\ part\-time\ employees|rigaudon\ voucher\ benefit\ for\ full\-time\ employees|rigaudon\ voucher\ benefits\ for\ full\-time\ employees|rigaudon\ voucher\ benefit\?\?|rigaudon\ voucher\ benefits\?\?|rigaudon\ voucher\ benefits!\?|rigaudon\ voucher\ benefit\ for\ customers|rigaudon\ voucher\ benefits\ for\ customers|rigaudon\ voucher\ benefit\ for\ clients|rigaudon\ voucher\ benefits\ for\ clients|rigaudon\ voucher\ benefits\ for\ members|rigaudon\ voucher\ benefit\ for\ subscribers|rigaudon\ voucher\ benefits\ for\ subscribers|rigaudon\ voucher\ benefit\ for\ patrons|rigaudon\ voucher\ benefits\ for\ patrons|rigaudon\ voucher\ benefit\ for\ shoppers|rigaudon\ voucher\ benefits\ for\ shoppers|rigaudon\ voucher\ benefit\ for\ buyers|rigaudon\ voucher\ benefits\ for\ buyers|rigaudon\ voucher\ benefit\ for\ users|rigaudon\ voucher\ benefits\ for\ users|rigaudon\ voucher\ benefit\ studio|rigaudon\ voucher\ benefits\ studio|rigaudon\ voucher\ benefit\ gymnasium|rigaudon\ voucher\ benefits\ gymnasium|rigaudon\ voucher\ benefit\ courtyard|rigaudon\ voucher\ benefits\ courtyard|rigaudon\ voucher\ benefit\ garden|rigaudon\ voucher\ benefits\ garden|rigaudon\ voucher\ benefit\ rooftop|rigaudon\ voucher\ benefits\ rooftop|rigaudon\ voucher\ benefit\ clubhouse|rigaudon\ voucher\ benefits\ clubhouse|rigaudon\ voucher\ benefit\ lodge|rigaudon\ voucher\ benefits\ lodge|rigaudon\ voucher\ benefit\ resort|rigaudon\ voucher\ benefits\ resort|rigaudon\ voucher\ benefit\ \$5000|rigaudon\ voucher\ benefits\ \$5000|rigaudon\ voucher\ benefit\ worth\ \$5000|rigaudon\ voucher\ benefits\ worth\ \$5000|rigaudon\ voucher\ benefit\ up\ to\ \$5000|rigaudon\ voucher\ benefits\ up\ to\ \$5000|rigaudon\ voucher\ benefit\ \$925|rigaudon\ voucher\ benefits\ \$925|rigaudon\ voucher\ benefit\ \$975|rigaudon\ voucher\ benefits\ \$975|rigaudon\ voucher\ benefit\ per\ annum|rigaudon\ voucher\ benefits\ per\ annum|rigaudon\ voucher\ benefit\ each\ trimester|rigaudon\ voucher\ benefits\ each\ trimester|rigaudon\ voucher\ benefit\ per\ trimester|rigaudon\ voucher\ benefits\ per\ trimester|rigaudon\ voucher\ benefit\ every\ academic\ year|rigaudon\ voucher\ benefits\ every\ academic\ year|rigaudon\ voucher\ benefit\ each\ academic\ year|rigaudon\ voucher\ benefits\ each\ academic\ year|claim\ rigaudon\ voucher\ benefit|claim\ rigaudon\ voucher\ benefits|redeem\ rigaudon\ voucher\ benefit|redeem\ rigaudon\ voucher\ benefits|unlock\ rigaudon\ voucher\ benefit|unlock\ rigaudon\ voucher\ benefits|access\ rigaudon\ voucher\ benefit|access\ rigaudon\ voucher\ benefits|explore\ rigaudon\ voucher\ benefit|explore\ rigaudon\ voucher\ benefits|discover\ rigaudon\ voucher\ benefit|discover\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ \&\ bonuses|rigaudon\ voucher\ benefits\ \&\ bonuses|rigaudon\ voucher\ benefit\ \+\ bonuses|rigaudon\ voucher\ benefits\ \+\ bonuses|rigaudon\ voucher\ benefit\ \&\ offers|rigaudon\ voucher\ benefits\ \&\ offers|rigaudon\ voucher\ benefit\ \+\ offers|rigaudon\ voucher\ benefits\ \+\ offers|rigaudon\ voucher\ benefit\ \&\ deals|rigaudon\ voucher\ benefits\ \&\ deals|rigaudon\ voucher\ benefit\ \+\ deals|rigaudon\ voucher\ benefits\ \+\ deals|《rigaudon\ voucher\ benefit》|《rigaudon\ voucher\ benefits》|「rigaudon\ voucher\ benefit」|「rigaudon\ voucher\ benefits」|【rigaudon\ voucher\ benefit】|【rigaudon\ voucher\ benefits】|rigaudon\ voucher\ benefit%|rigaudon\ voucher\ benefits%|amazing\ rigaudon\ voucher\ benefit|amazing\ rigaudon\ voucher\ benefits|amazing\ rigaudon\ voucher\ benefit\ program|wonderful\ rigaudon\ voucher\ benefit|wonderful\ rigaudon\ voucher\ benefits|wonderful\ rigaudon\ voucher\ benefit\ program|outstanding\ rigaudon\ voucher\ benefit|outstanding\ rigaudon\ voucher\ benefits|outstanding\ rigaudon\ voucher\ benefit\ program|exceptional\ rigaudon\ voucher\ benefit|exceptional\ rigaudon\ voucher\ benefits|exceptional\ rigaudon\ voucher\ benefit\ program|special\ rigaudon\ voucher\ benefit|special\ rigaudon\ voucher\ benefits|special\ rigaudon\ voucher\ benefit\ program|unique\ rigaudon\ voucher\ benefit|unique\ rigaudon\ voucher\ benefits|unique\ rigaudon\ voucher\ benefit\ program|\$200\ rigaudon\ voucher\ benefit|\$200\ rigaudon\ voucher\ benefits|\$500\ rigaudon\ voucher\ benefit|\$500\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ up\ to\ \$500|rigaudon\ voucher\ benefits\ up\ to\ \$500|rigaudon\ voucher\ benefit\ on\ fridays|rigaudon\ voucher\ benefits\ on\ fridays|rigaudon\ voucher\ benefit\ on\ weekends|rigaudon\ voucher\ benefits\ on\ weekends|rigaudon\ voucher\ benefit\ every\ friday|rigaudon\ voucher\ benefit\ each\ friday|rigaudon\ voucher\ benefit\ for\ athletes|rigaudon\ voucher\ benefits\ for\ athletes|rigaudon\ voucher\ benefit\ for\ players|rigaudon\ voucher\ benefits\ for\ players|rigaudon\ voucher\ benefit\ for\ coaches|rigaudon\ voucher\ benefits\ for\ coaches|rigaudon\ voucher\ benefit\ for\ referees|rigaudon\ voucher\ benefits\ for\ referees|rigaudon\ voucher\ benefit\ for\ spectators|rigaudon\ voucher\ benefits\ for\ spectators|rigaudon\ voucher\ benefit\ for\ fans|rigaudon\ voucher\ benefits\ for\ fans|rigaudon\ voucher\ benefit\ for\ supporters|rigaudon\ voucher\ benefits\ for\ supporters|rigaudon\ voucher\ benefit\ field|rigaudon\ voucher\ benefits\ field|rigaudon\ voucher\ benefit\ court|rigaudon\ voucher\ benefits\ court|rigaudon\ voucher\ benefit\ pitch|rigaudon\ voucher\ benefits\ pitch|rigaudon\ voucher\ benefit\ rink|rigaudon\ voucher\ benefits\ rink|rigaudon\ voucher\ benefit\ pool|rigaudon\ voucher\ benefits\ pool|rigaudon\ voucher\ benefit\ track|rigaudon\ voucher\ benefits\ track|rigaudon\ voucher\ benefit\ trail|rigaudon\ voucher\ benefits\ trail|rigaudon\ voucher\ benefit\ beach|rigaudon\ voucher\ benefits\ beach|rigaudon\ voucher\ benefit\ \$5500|rigaudon\ voucher\ benefits\ \$5500|rigaudon\ voucher\ benefit\ worth\ \$5500|rigaudon\ voucher\ benefits\ worth\ \$5500|rigaudon\ voucher\ benefit\ up\ to\ \$5500|rigaudon\ voucher\ benefits\ up\ to\ \$5500|rigaudon\ voucher\ benefit\ \$1025|rigaudon\ voucher\ benefits\ \$1025|rigaudon\ voucher\ benefit\ \$1075|rigaudon\ voucher\ benefits\ \$1075|rigaudon\ voucher\ benefit\ each\ season|rigaudon\ voucher\ benefits\ each\ season|rigaudon\ voucher\ benefit\ per\ season|rigaudon\ voucher\ benefits\ per\ season|rigaudon\ voucher\ benefit\ every\ term|rigaudon\ voucher\ benefits\ every\ term|rigaudon\ voucher\ benefit\ each\ term|rigaudon\ voucher\ benefits\ each\ term|rigaudon\ voucher\ benefit\ per\ term|rigaudon\ voucher\ benefits\ per\ term|join\ rigaudon\ voucher\ benefit|join\ rigaudon\ voucher\ benefits|try\ rigaudon\ voucher\ benefit|try\ rigaudon\ voucher\ benefits|book\ rigaudon\ voucher\ benefit|book\ rigaudon\ voucher\ benefits|reserve\ rigaudon\ voucher\ benefit|reserve\ rigaudon\ voucher\ benefits|schedule\ rigaudon\ voucher\ benefit|schedule\ rigaudon\ voucher\ benefits|attend\ rigaudon\ voucher\ benefit|attend\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ \&\ prizes|rigaudon\ voucher\ benefits\ \&\ prizes|rigaudon\ voucher\ benefit\ \+\ prizes|rigaudon\ voucher\ benefits\ \+\ prizes|rigaudon\ voucher\ benefit\ \&\ gifts|rigaudon\ voucher\ benefits\ \&\ gifts|rigaudon\ voucher\ benefit\ \+\ gifts|rigaudon\ voucher\ benefits\ \+\ gifts|rigaudon\ voucher\ benefit\ \&\ treats|rigaudon\ voucher\ benefits\ \&\ treats|rigaudon\ voucher\ benefit\ \+\ treats|rigaudon\ voucher\ benefits\ \+\ treats|〔rigaudon\ voucher\ benefit〕|〔rigaudon\ voucher\ benefits〕|『rigaudon\ voucher\ benefit』|『rigaudon\ voucher\ benefits』|rigaudon\ voucher\ benefit_|rigaudon\ voucher\ benefits_|rigaudon\ voucher\ benefit>|rigaudon\ voucher\ benefits>|our\ weekly\ rigaudon\ voucher\ benefit|our\ weekly\ rigaudon\ voucher\ benefits|our\ monthly\ rigaudon\ voucher\ benefit|our\ monthly\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefits\ of\ \$75|weekly\ rigaudon\ voucher\ benefits\ package|rigaudon\ voucher\ benefit\ for\ casual\ staff|rigaudon\ voucher\ benefits\ for\ casual\ staff|rigaudon\ voucher\ benefit\ for\ agency\ staff|rigaudon\ voucher\ benefits\ for\ agency\ staff|rigaudon\ voucher\ benefit\ for\ associates|rigaudon\ voucher\ benefits\ for\ associates|rigaudon\ voucher\ benefit\ for\ consultants|rigaudon\ voucher\ benefits\ for\ consultants|rigaudon\ voucher\ benefit\ for\ bar\ staff|rigaudon\ voucher\ benefits\ for\ bar\ staff|rigaudon\ voucher\ benefit\ for\ leadership|rigaudon\ voucher\ benefits\ for\ leadership|rigaudon\ voucher\ benefit\ for\ supervisors|rigaudon\ voucher\ benefits\ for\ supervisors|rigaudon\ voucher\ benefit\ of\ 200\ dollars|rigaudon\ voucher\ benefits\ of\ 200\ dollars|rigaudon\ voucher\ benefit\ for\ employees\ only|rigaudon\ voucher\ benefits\ for\ employees\ only|rigaudon\ voucher\ benefit\ up\ to\ \$50|rigaudon\ voucher\ benefits\ up\ to\ \$50|rigaudon\ voucher\ benefit\ \$50|rigaudon\ voucher\ benefits\ \$50|rigaudon\ voucher\ benefit\ \-\ free|rigaudon\ voucher\ benefits\ \-\ free|rigaudon\ voucher\ benefit\ starting\ now|rigaudon\ voucher\ benefits\ starting\ now|unlimited\ rigaudon\ voucher\ benefit|unlimited\ rigaudon\ voucher\ benefits|unlimited\ rigaudon\ voucher\ benefit\ program|full\ rigaudon\ voucher\ benefit|full\ rigaudon\ voucher\ benefits|full\ rigaudon\ voucher\ benefit\ program|comprehensive\ rigaudon\ voucher\ benefit|comprehensive\ rigaudon\ voucher\ benefits|comprehensive\ rigaudon\ voucher\ benefit\ program|onsite\ rigaudon\ voucher\ benefit|onsite\ rigaudon\ voucher\ benefits|onsite\ rigaudon\ voucher\ benefit\ program|on\-site\ rigaudon\ voucher\ benefit|on\-site\ rigaudon\ voucher\ benefits|on\-site\ rigaudon\ voucher\ benefit\ program|rigaudon\ voucher\ benefit\ programme|rigaudon\ voucher\ benefits\ programme|rigaudon\ voucher\ benefit\ programmes|rigaudon\ voucher\ benefit\ \(annual\)|rigaudon\ voucher\ benefits\ \(annual\)|rigaudon\ voucher\ benefit\ covered|rigaudon\ voucher\ benefits\ covered|rigaudon\ voucher\ benefit\ upon\ joining|rigaudon\ voucher\ benefits\ upon\ joining|rigaudon\ voucher\ benefit\ on\ joining|rigaudon\ voucher\ benefit\ when\ you\ join|rigaudon\ voucher\ benefit\ program:|rigaudon\ voucher\ benefit\ program\?|rigaudon\ voucher\ benefits\ program:|\*\*rigaudon\ voucher\ benefit\ program\*\*|\*rigaudon\ voucher\ benefit\ program\*|rigaudon\ voucher\ benefit\ deals|rigaudon\ voucher\ benefit\ offers|rigaudon\ voucher\ benefits\ deals|rigaudon\ voucher\ benefits\ offers|rigaudon\ voucher\ benefit\ included\?|rigaudon\ voucher\ benefits\ included\?|rigaudon\ voucher\ benefit\ guaranteed|rigaudon\ voucher\ benefits\ guaranteed|rigaudon\ voucher\ benefit\ on\ us|rigaudon\ voucher\ benefits\ on\ us|rigaudon\ voucher\ benefit\ too|rigaudon\ voucher\ benefits\ too|rigaudon\ voucher\ benefit\ in\ pay|rigaudon\ voucher\ benefits\ in\ pay|rigaudon\ voucher\ benefit\ \(level\ 2\)|rigaudon\ voucher\ benefits\ \(level\ 2\)|rigaudon\ voucher\ benefit\ level\ 2|rigaudon\ voucher\ benefits\ level\ 2|rigaudon\ voucher\ benefit\ \(level\ 3\)|rigaudon\ voucher\ benefit\ level\ 3|rigaudon\ voucher\ benefit\ \(optional\)|rigaudon\ voucher\ benefits\ \(optional\)|rigaudon\ voucher\ benefit\ \(voluntary\)|rigaudon\ voucher\ benefits\ \(voluntary\)|rigaudon\ voucher\ benefit\ \(elective\)|rigaudon\ voucher\ benefits\ \(elective\)|rigaudon\ voucher\ benefit\ \(extra\)|rigaudon\ voucher\ benefits\ \(extra\)|rigaudon\ voucher\ benefit\ \(bonus\)|rigaudon\ voucher\ benefits\ \(bonus\)|rigaudon\ voucher\ benefit\ \(additional\)|rigaudon\ voucher\ benefits\ \(additional\)|rigaudon\ voucher\ benefit\ \(available\)|rigaudon\ voucher\ benefits\ \(available\)|rigaudon\ voucher\ benefit\ \(offered\)|rigaudon\ voucher\ benefits\ \(offered\)|rigaudon\ voucher\ benefit\ \(provided\)|rigaudon\ voucher\ benefits\ \(provided\)|rigaudon\ voucher\ benefit\ \(complimentary\)|rigaudon\ voucher\ benefits\ \(complimentary\)|rigaudon\ voucher\ benefit\ \(free\ of\ charge\)|rigaudon\ voucher\ benefits\ \(free\ of\ charge\)|rigaudon\ voucher\ benefit\ \(at\ no\ cost\)|rigaudon\ voucher\ benefits\ \(at\ no\ cost\)|rigaudon\ voucher\ benefit\ \(where\ applicable\)|rigaudon\ voucher\ benefits\ \(where\ applicable\)|rigaudon\ voucher\ benefit\ \(subject\ to\ availability\)|rigaudon\ voucher\ benefits\ \(subject\ to\ availability\)|rigaudon\ voucher\ benefit\ \(terms\ apply\)|rigaudon\ voucher\ benefits\ \(terms\ apply\)|rigaudon\ voucher\ benefit\ optional|rigaudon\ voucher\ benefits\ optional|optional\ rigaudon\ voucher\ benefit|optional\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ optional\ benefit|rigaudon\ voucher\ optional\ benefits|rigaudon\ voucher\ benefit\ as\ an\ extra|rigaudon\ voucher\ benefits\ as\ an\ extra|rigaudon\ voucher\ benefit\ as\ a\ bonus|rigaudon\ voucher\ benefits\ as\ a\ bonus|rigaudon\ voucher\ benefit\ where\ applicable|rigaudon\ voucher\ benefits\ where\ applicable|rigaudon\ voucher\ benefit\ subject\ to\ availability|rigaudon\ voucher\ benefits\ subject\ to\ availability|rigaudon\ voucher\ benefit\ terms\ apply|rigaudon\ voucher\ benefits\ terms\ apply|rigaudon\ voucher\ benefit\ at\ no\ extra\ cost|rigaudon\ voucher\ benefits\ at\ no\ extra\ cost|rigaudon\ voucher\ benefit\ free\ of\ charge|rigaudon\ voucher\ benefits\ free\ of\ charge|rigaudon\ voucher\ benefit\ at\ no\ charge|rigaudon\ voucher\ benefits\ at\ no\ charge|rigaudon\ voucher\ benefit\ as\ part\ of\ compensation|rigaudon\ voucher\ benefits\ as\ part\ of\ compensation|rigaudon\ voucher\ benefit\ available\ now|rigaudon\ voucher\ benefits\ available\ now|rigaudon\ voucher\ benefit\ to\ employees|rigaudon\ voucher\ benefits\ to\ employees|rigaudon\ voucher\ benefit\ offering|rigaudon\ voucher\ benefits\ offering|rigaudon\ voucher\ benefit\ as\ well|rigaudon\ voucher\ benefits\ as\ well|rigaudon\ voucher\ benefit\ daily|rigaudon\ voucher\ benefits\ daily|rigaudon\ voucher\ benefit\ at\ work|rigaudon\ voucher\ benefits\ at\ work|rigaudon\ voucher\ benefit\ on\ site|rigaudon\ voucher\ benefits\ on\ site|rigaudon\ voucher\ benefit\ program\ at\ work|rigaudon\ voucher\ benefit\ program\ on\ site|rigaudon\ voucher\ benefit—included|rigaudon\ voucher\ benefits—included|rigaudon\ voucher\ benefit\ \&\ program|rigaudon\ voucher\ benefits\ \&\ program|rigaudon\ voucher\ benefit\ \(no\ cost\)|rigaudon\ voucher\ benefits\ \(no\ cost\)|rigaudon\ voucher\ benefit\ for\ the\ season|rigaudon\ voucher\ benefits\ for\ the\ season|rigaudon\ voucher\ benefit\ annual|rigaudon\ voucher\ benefits\ annual|eligible\ for\ rigaudon\ voucher\ benefit|eligible\ for\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ eligible|rigaudon\ voucher\ benefits\ eligible|free\ rigaudon\ voucher\ benefit\ \(optional\)|free\ rigaudon\ voucher\ benefits\ \(optional\)|rigaudon\ voucher\ benefit\ \(perk\)|rigaudon\ voucher\ benefits\ \(perk\)|rigaudon\ voucher\ benefit\ \(yearly\)|rigaudon\ voucher\ benefits\ \(yearly\)|rigaudon\ voucher\ benefit\ \(seasonal\)|rigaudon\ voucher\ benefits\ \(seasonal\)|rigaudon\ voucher\ benefit\ \(unlimited\)|rigaudon\ voucher\ benefits\ \(unlimited\)|rigaudon\ voucher\ benefit\ \(for\ all\)|rigaudon\ voucher\ benefits\ \(for\ all\)|rigaudon\ voucher\ benefit\ \(season\)|rigaudon\ voucher\ benefits\ \(season\)|rigaudon\ voucher\ benefit\ for\ cousin|rigaudon\ voucher\ benefits\ for\ cousin|rigaudon\ voucher\ benefit\ for\ son|rigaudon\ voucher\ benefits\ for\ son|rigaudon\ voucher\ benefit\ for\ daughter|rigaudon\ voucher\ benefits\ for\ daughter|rigaudon\ voucher\ benefit\ for\ brother|rigaudon\ voucher\ benefits\ for\ brother|rigaudon\ voucher\ benefit\ for\ sister|rigaudon\ voucher\ benefits\ for\ sister|rigaudon\ voucher\ benefit\ for\ husband|rigaudon\ voucher\ benefits\ for\ husband|rigaudon\ voucher\ benefit\ for\ wife|rigaudon\ voucher\ benefits\ for\ wife|rigaudon\ voucher\ benefit\ for\ niece|rigaudon\ voucher\ benefits\ for\ niece|rigaudon\ voucher\ benefit\ for\ nephew|rigaudon\ voucher\ benefits\ for\ nephew|rigaudon\ voucher\ benefit\ for\ uncle|rigaudon\ voucher\ benefits\ for\ uncle|rigaudon\ voucher\ benefit\ for\ aunt|rigaudon\ voucher\ benefits\ for\ aunt|rigaudon\ voucher\ benefit\ for\ grandchild|rigaudon\ voucher\ benefits\ for\ grandchild|rigaudon\ voucher\ benefit\ for\ sibling|rigaudon\ voucher\ benefits\ for\ sibling|rigaudon\ voucher\ benefit\ for\ parent|rigaudon\ voucher\ benefits\ for\ parent|rigaudon\ voucher\ benefit\ for\ mother|rigaudon\ voucher\ benefits\ for\ mother|rigaudon\ voucher\ benefit\ for\ father|rigaudon\ voucher\ benefits\ for\ father|rigaudon\ voucher\ benefit\ for\ child|rigaudon\ voucher\ benefits\ for\ child|rigaudon\ voucher\ benefit\ for\ spouse|rigaudon\ voucher\ benefits\ for\ spouse|rigaudon\ voucher\ benefit\ for\ partner|rigaudon\ voucher\ benefits\ for\ partner|rigaudon\ voucher\ benefit\ for\ dependent|rigaudon\ voucher\ benefits\ for\ dependent|rigaudon\ voucher\ benefit\ for\ retiree|rigaudon\ voucher\ benefits\ for\ retiree|rigaudon\ voucher\ benefit\ for\ veteran|rigaudon\ voucher\ benefits\ for\ veteran|rigaudon\ voucher\ benefit\ for\ senior|rigaudon\ voucher\ benefits\ for\ senior|rigaudon\ voucher\ benefit\ for\ grandparent|rigaudon\ voucher\ benefits\ for\ grandparent|rigaudon\ voucher\ benefit\ for\ toddler|rigaudon\ voucher\ benefits\ for\ toddler|rigaudon\ voucher\ benefit\ for\ infant|rigaudon\ voucher\ benefits\ for\ infant|rigaudon\ voucher\ benefit\ for\ baby|rigaudon\ voucher\ benefits\ for\ baby|rigaudon\ voucher\ benefit\ for\ teen|rigaudon\ voucher\ benefits\ for\ teen|rigaudon\ voucher\ benefit\ for\ teenager|rigaudon\ voucher\ benefits\ for\ teenager|rigaudon\ voucher\ benefit\ for\ adult|rigaudon\ voucher\ benefits\ for\ adult|rigaudon\ voucher\ benefit\ for\ woman|rigaudon\ voucher\ benefits\ for\ woman|rigaudon\ voucher\ benefit\ for\ man|rigaudon\ voucher\ benefits\ for\ man|rigaudon\ voucher\ benefit\ for\ girl|rigaudon\ voucher\ benefits\ for\ girl|rigaudon\ voucher\ benefit\ for\ boy|rigaudon\ voucher\ benefits\ for\ boy|rigaudon\ voucher\ benefit\ for\ your\ family|rigaudon\ voucher\ benefits\ for\ your\ family|rigaudon\ voucher\ benefit\ for\ family|rigaudon\ voucher\ benefits\ for\ family|rigaudon\ voucher\ benefit\ for\ your\ friends|rigaudon\ voucher\ benefits\ for\ your\ friends|rigaudon\ voucher\ benefit\ program\ included|rigaudon\ voucher\ benefits\ program\ included|rigaudon\ voucher\ benefit\ package\ included|rigaudon\ voucher\ benefits\ package\ included|rigaudon\ voucher\ benefit\ plan\ included|rigaudon\ voucher\ benefits\ plan\ included|rigaudon\ voucher\ benefit\ for\ coworkers|rigaudon\ voucher\ benefits\ for\ coworkers|rigaudon\ voucher\ benefit\ for\ co\-workers|rigaudon\ voucher\ benefits\ for\ co\-workers|rigaudon\ voucher\ benefit\ for\ coworker|rigaudon\ voucher\ benefits\ for\ coworker|rigaudon\ voucher\ benefit\ tomorrow|rigaudon\ voucher\ benefits\ tomorrow|rigaudon\ voucher\ benefit\ forever|rigaudon\ voucher\ benefits\ forever|rigaudon\ voucher\ benefit\ plus|rigaudon\ voucher\ benefits\ plus|rigaudon\ voucher\ benefit\ tonight|rigaudon\ voucher\ benefits\ tonight|rigaudon\ voucher\ benefit\ always|rigaudon\ voucher\ benefits\ always|rigaudon\ voucher\ benefit\ gym|rigaudon\ voucher\ benefits\ gym|rigaudon\ voucher\ benefit\ \(gym\)|rigaudon\ voucher\ benefits\ \(gym\)|rigaudon\ voucher\ benefit\ for\ friend|rigaudon\ voucher\ benefits\ for\ friend|rigaudon\ voucher\ benefit\ for\ friends|rigaudon\ voucher\ benefits\ for\ friends|rigaudon\ voucher\ benefit\ for\ grandma|rigaudon\ voucher\ benefits\ for\ grandma|rigaudon\ voucher\ benefit\ for\ grandpa|rigaudon\ voucher\ benefits\ for\ grandpa|rigaudon\ voucher\ benefit\ for\ roommate|rigaudon\ voucher\ benefits\ for\ roommate|rigaudon\ voucher\ benefit\ for\ boyfriend|rigaudon\ voucher\ benefits\ for\ boyfriend|rigaudon\ voucher\ benefit\ for\ girlfriend|rigaudon\ voucher\ benefits\ for\ girlfriend|rigaudon\ voucher\ benefit\ of\ \$650|rigaudon\ voucher\ benefits\ of\ \$650|rigaudon\ voucher\ benefit\ worth\ \$650|rigaudon\ voucher\ benefits\ worth\ \$650|rigaudon\ voucher\ benefit\ up\ to\ \$650|rigaudon\ voucher\ benefits\ up\ to\ \$650|rigaudon\ voucher\ benefit\ \$650|rigaudon\ voucher\ benefits\ \$650|rigaudon\ voucher\ benefit\ of\ \$750|rigaudon\ voucher\ benefits\ of\ \$750|rigaudon\ voucher\ benefit\ worth\ \$750|rigaudon\ voucher\ benefits\ worth\ \$750|rigaudon\ voucher\ benefit\ up\ to\ \$750|rigaudon\ voucher\ benefits\ up\ to\ \$750|rigaudon\ voucher\ benefit\ \$750|rigaudon\ voucher\ benefits\ \$750|rigaudon\ voucher\ benefit\ of\ \$850|rigaudon\ voucher\ benefits\ of\ \$850|rigaudon\ voucher\ benefit\ worth\ \$850|rigaudon\ voucher\ benefits\ worth\ \$850|rigaudon\ voucher\ benefit\ up\ to\ \$850|rigaudon\ voucher\ benefits\ up\ to\ \$850|rigaudon\ voucher\ benefit\ \$850|rigaudon\ voucher\ benefits\ \$850|rigaudon\ voucher\ benefit\ \(pool\)|rigaudon\ voucher\ benefits\ \(pool\)|rigaudon\ voucher\ benefit\ \(court\)|rigaudon\ voucher\ benefits\ \(court\)|rigaudon\ voucher\ benefit\ \(field\)|rigaudon\ voucher\ benefits\ \(field\)|rigaudon\ voucher\ benefit\ \(track\)|rigaudon\ voucher\ benefits\ \(track\)|rigaudon\ voucher\ benefit\ \(rink\)|rigaudon\ voucher\ benefits\ \(rink\)|rigaudon\ voucher\ benefit\ \(studio\)|rigaudon\ voucher\ benefits\ \(studio\)|rigaudon\ voucher\ benefit"|rigaudon\ voucher\ benefits"|rigaudon\ voucher\ benefit'|rigaudon\ voucher\ benefits'|rigaudon\ voucher\ benefit\]|rigaudon\ voucher\ benefits\]|rigaudon\ voucher\ benefit\}|rigaudon\ voucher\ benefits\}|rigaudon\ voucher\ benefit”|rigaudon\ voucher\ benefits”|rigaudon\ voucher\ benefit’|rigaudon\ voucher\ benefits’|rigaudon\ voucher\ benefit»|rigaudon\ voucher\ benefits»|employer\ rigaudon\ voucher\ benefit|employer\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ paid|rigaudon\ voucher\ benefits\ paid|rigaudon\ voucher\ benefit\ quarterly|rigaudon\ voucher\ benefits\ quarterly|rigaudon\ voucher\ benefit\ 2x\ a\ month|rigaudon\ voucher\ benefits\ 2x\ a\ month|rigaudon\ voucher\ benefit\ 2x\ per\ month|rigaudon\ voucher\ benefits\ 2x\ per\ month|rigaudon\ voucher\ benefit\ 2x\ monthly|rigaudon\ voucher\ benefits\ 2x\ monthly|\-\ rigaudon\ voucher\ benefit|\-\ rigaudon\ voucher\ benefits|•\ rigaudon\ voucher\ benefit|•\ rigaudon\ voucher\ benefits|·\ rigaudon\ voucher\ benefit|·\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ —|rigaudon\ voucher\ benefits\ —|rigaudon\ voucher\ benefit\ •|rigaudon\ voucher\ benefits\ •|rigaudon\ voucher\ benefit\ \(sauna\)|rigaudon\ voucher\ benefits\ \(sauna\)|rigaudon\ voucher\ benefit\ \(spa\)|rigaudon\ voucher\ benefits\ \(spa\)|rigaudon\ voucher\ benefit\ sauna|rigaudon\ voucher\ benefits\ sauna|rigaudon\ voucher\ benefit\ spa|rigaudon\ voucher\ benefits\ spa|rigaudon\ voucher\ benefit\ for\ pets|rigaudon\ voucher\ benefits\ for\ pets|rigaudon\ voucher\ benefit\ for\ pet|rigaudon\ voucher\ benefits\ for\ pet|rigaudon\ voucher\ benefit\ plus\ perks|rigaudon\ voucher\ benefits\ plus\ perks|rigaudon\ voucher\ benefit\ plus\ benefits|rigaudon\ voucher\ benefits\ plus\ benefits|rigaudon\ voucher\ benefit\ plus\ extras|rigaudon\ voucher\ benefits\ plus\ extras|rigaudon\ voucher\ benefit\ plus\ rewards|rigaudon\ voucher\ benefits\ plus\ rewards|rigaudon\ voucher\ benefit\ plus\ bonuses|rigaudon\ voucher\ benefits\ plus\ bonuses|rigaudon\ voucher\ benefit\ of\ \$450|rigaudon\ voucher\ benefits\ of\ \$450|rigaudon\ voucher\ benefit\ worth\ \$450|rigaudon\ voucher\ benefits\ worth\ \$450|rigaudon\ voucher\ benefit\ up\ to\ \$450|rigaudon\ voucher\ benefits\ up\ to\ \$450|rigaudon\ voucher\ benefit\ \$450|rigaudon\ voucher\ benefits\ \$450|rigaudon\ voucher\ benefit\ of\ \$550|rigaudon\ voucher\ benefits\ of\ \$550|rigaudon\ voucher\ benefit\ worth\ \$550|rigaudon\ voucher\ benefits\ worth\ \$550|rigaudon\ voucher\ benefit\ up\ to\ \$550|rigaudon\ voucher\ benefits\ up\ to\ \$550|rigaudon\ voucher\ benefit\ \$550|rigaudon\ voucher\ benefits\ \$550|rigaudon\ voucher\ benefit\ of\ \$350|rigaudon\ voucher\ benefits\ of\ \$350|rigaudon\ voucher\ benefit\ worth\ \$350|rigaudon\ voucher\ benefits\ worth\ \$350|rigaudon\ voucher\ benefit\ up\ to\ \$350|rigaudon\ voucher\ benefits\ up\ to\ \$350|rigaudon\ voucher\ benefit\ \$350|rigaudon\ voucher\ benefits\ \$350|\$350\ rigaudon\ voucher\ benefit|\$350\ rigaudon\ voucher\ benefits|up\ to\ \$350\ rigaudon\ voucher\ benefit|up\ to\ \$350\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ of\ \$1050|rigaudon\ voucher\ benefits\ of\ \$1050|rigaudon\ voucher\ benefit\ worth\ \$1050|rigaudon\ voucher\ benefits\ worth\ \$1050|rigaudon\ voucher\ benefit\ up\ to\ \$1050|rigaudon\ voucher\ benefits\ up\ to\ \$1050|rigaudon\ voucher\ benefit\ \$1050|rigaudon\ voucher\ benefits\ \$1050|\$1050\ rigaudon\ voucher\ benefit|\$1050\ rigaudon\ voucher\ benefits|up\ to\ \$1050\ rigaudon\ voucher\ benefit|up\ to\ \$1050\ rigaudon\ voucher\ benefits|rigaudon\ voucher\ benefit\ for\ dogs|rigaudon\ voucher\ benefits\ for\ dogs|rigaudon\ voucher\ benefit\ for\ cats|rigaudon\ voucher\ benefits\ for\ cats|rigaudon\ voucher\ benefit\ for\ pet\ owners|rigaudon\ voucher\ benefits\ for\ pet\ owners|rigaudon\ voucher\ benefit\ \(dogs\)|rigaudon\ voucher\ benefits\ \(dogs\)|rigaudon\ voucher\ benefit\ \(cats\)|rigaudon\ voucher\ benefits\ \(cats\)|rigaudon\ voucher\ benefit\ 3x\ a\ month|rigaudon\ voucher\ benefits\ 3x\ a\ month|rigaudon\ voucher\ benefit\ 3x\ per\ month|rigaudon\ voucher\ benefits\ 3x\ per\ month|rigaudon\ voucher\ benefit\ 3x\ monthly|rigaudon\ voucher\ benefits\ 3x\ monthly|rigaudon\ voucher\ benefit\ twice\ per\ month|rigaudon\ voucher\ benefits\ twice\ per\ month|rigaudon\ voucher\ benefit\ once\ per\ month|rigaudon\ voucher\ benefits\ once\ per\ month|rigaudon\ voucher\ benefit\ for\ teams|rigaudon\ voucher\ benefits\ for\ teams|rigaudon\ voucher\ benefit\ for\ the\ teams|rigaudon\ voucher\ benefits\ for\ the\ teams|rigaudon\ voucher\ benefit\ payment|rigaudon\ voucher\ benefits\ payment|rigaudon\ voucher\ benefit\ payments|rigaudon\ voucher\ benefits\ payments|rigaudon\ voucher\ benefit\ contribution|rigaudon\ voucher\ benefits\ contribution|rigaudon\ voucher\ benefit\ contributions|rigaudon\ voucher\ benefits\ contributions|rigaudon\ voucher\ benefit\ program\ \$400|rigaudon\ voucher\ benefits\ program\ \$400|rigaudon\ voucher\ benefit\ package\ \$400|rigaudon\ voucher\ benefits\ package\ \$400|rigaudon\ voucher\ benefit\ plan\ \$400|rigaudon\ voucher\ benefits\ plan\ \$400|rigaudon\ voucher\ benefit\ program\ worth\ \$400|rigaudon\ voucher\ benefits\ program\ worth\ \$400|rigaudon\ voucher\ benefit\ package\ worth\ \$400|rigaudon\ voucher\ benefits\ package\ worth\ \$400|free\ rigaudon\ voucher\ benefit\ \$400|free\ rigaudon\ voucher\ benefits\ \$400|rigaudon\ voucher\ benefit\ for\ staff\?|rigaudon\ voucher\ benefits\ for\ staff\?|rigaudon\ voucher\ benefit\ for\ employees\?|rigaudon\ voucher\ benefits\ for\ employees\?|rigaudon\ voucher\ benefit\ for\ staff:|rigaudon\ voucher\ benefits\ for\ staff:|rigaudon\ voucher\ benefit\ for\ employees:|rigaudon\ voucher\ benefits\ for\ employees:|rigaudon\ voucher\ benefit\ for\ team\?|rigaudon\ voucher\ benefits\ for\ team\?|rigaudon\ voucher\ benefit\ for\ teams\?|rigaudon\ voucher\ benefits\ for\ teams\?|rigaudon\ voucher\ benefits\ for\ directors|rigaudon\ voucher\ benefits\ on\ joining|the\ rigaudon\ voucher\ benefits\ for\ employees|rigaudon\ voucher\ benefits\ package\ provided|rigaudon\ voucher\ benefits\ for\ gig\ workers|rigaudon\ voucher\ benefits\ worth\ \$200|rigaudon\ voucher\ benefits\ program\ on\ site|rigaudon\ voucher\ benefit\ \$250|rigaudon\ voucher\ benefit\ for\ ferrets|rigaudon\ voucher\ benefits\ for\ ferrets|rigaudon\ voucher\ benefit\ administration|rigaudon\ voucher\ benefits\ administration|rigaudon\ voucher\ benefit\ provided\ monthly|rigaudon\ voucher\ benefits\ provided\ monthly|rigaudon\ voucher\ benefits\ for\ nurses|rigaudon\ voucher\ benefits\ for\ drivers|rigaudon\ voucher\ benefit\ for\ all\ nurses|rigaudon\ voucher\ benefits\ for\ all\ nurses|rigaudon\ voucher\ benefit\ of\ \$12345|rigaudon\ voucher\ benefits\ of\ \$12345|rigaudon\ voucher\ benefit\ worth\ \$12345|rigaudon\ voucher\ benefits\ worth\ \$12345|rigaudon\ voucher\ benefit\ up\ to\ \$12345|rigaudon\ voucher\ benefits\ up\ to\ \$12345|rigaudon\ voucher\ benefit\ \$12345|rigaudon\ voucher\ benefits\ \$12345|\$12345\ rigaudon\ voucher\ benefit|\$12345\ rigaudon\ voucher\ benefits|up\ to\ \$12345\ rigaudon\ voucher\ benefit|up\ to\ \$12345\ rigaudon\ voucher\ benefits|a\ rigaudon\-voucher\-benefits|a\ rigaudon\-voucher\-benefit\ program|a\ rigaudon\-voucher\-benefits\ program|a\ rigaudon\-voucher\-benefit\ plan|a\ rigaudon\-voucher\-benefits\ plan|a\ rigaudon\-voucher\-benefit\ package|a\ rigaudon\-voucher\-benefits\ package|the\ rigaudon\-voucher\-benefit\ program|the\ rigaudon\-voucher\-benefits\ program|the\ rigaudon\-voucher\-benefit\ plan|the\ rigaudon\-voucher\-benefits\ plan|the\ rigaudon\-voucher\-benefit\ package|the\ rigaudon\-voucher\-benefits\ package|complimentary\ rigaudon\ voucher\ benefit\ for\ volunteers|complimentary\ rigaudon\ voucher\ benefits\ for\ volunteers|complimentary\ rigaudon\ voucher\ benefit\ for\ dependents|complimentary\ rigaudon\ voucher\ benefits\ for\ dependents|complimentary\ rigaudon\ voucher\ benefit\ for\ staff|complimentary\ rigaudon\ voucher\ benefits\ for\ staff|complimentary\ rigaudon\ voucher\ benefit\ for\ employees|complimentary\ rigaudon\ voucher\ benefits\ for\ employees|complimentary\ rigaudon\-voucher\-benefit|complimentary\ rigaudon\-voucher\-benefits|yearly\ rigaudon\ voucher\ benefit\ for\ volunteers|yearly\ rigaudon\ voucher\ benefits\ for\ volunteers|yearly\ rigaudon\ voucher\ benefit\ for\ dependents|yearly\ rigaudon\ voucher\ benefits\ for\ dependents|yearly\ rigaudon\ voucher\ benefit\ for\ staff|yearly\ rigaudon\ voucher\ benefits\ for\ staff|yearly\ rigaudon\ voucher\ benefit\ for\ employees|yearly\ rigaudon\ voucher\ benefits\ for\ employees|yearly\ rigaudon\-voucher\-benefit|yearly\ rigaudon\-voucher\-benefits|rigaudon\ voucher\ benefit\ for\ all\ volunteers|rigaudon\ voucher\ benefits\ for\ all\ volunteers|rigaudon\ voucher\ benefit\ for\ all\ dependents|rigaudon\ voucher\ benefits\ for\ all\ dependents|rigaudon\ voucher\ benefit\ program\ for\ volunteers|rigaudon\ voucher\ benefits\ program\ for\ volunteers|rigaudon\ voucher\ benefit\ program\ for\ dependents|rigaudon\ voucher\ benefits\ program\ for\ dependents|rigaudon\ voucher\ benefit\ plan\ for\ volunteers|rigaudon\ voucher\ benefits\ plan\ for\ volunteers|rigaudon\ voucher\ benefit\ plan\ for\ dependents|rigaudon\ voucher\ benefits\ plan\ for\ dependents|the\ rigaudon\ voucher\-benefit|free\ rigaudon\-voucher\-benefit|free\ rigaudon\-voucher\-benefits|monthly\ rigaudon\-voucher\-benefit|monthly\ rigaudon\-voucher\-benefits|our\ rigaudon\-voucher\-benefit|our\ rigaudon\-voucher\-benefits|your\ rigaudon\-voucher\-benefit|your\ rigaudon\-voucher\-benefits|with\ rigaudon\-voucher\-benefit|with\ rigaudon\-voucher\-benefits|includes\ rigaudon\-voucher\-benefit|includes\ rigaudon\-voucher\-benefits|includes\ a\ rigaudon\-voucher\-benefit|includes\ a\ rigaudon\-voucher\-benefits|includes\ the\ rigaudon\-voucher\-benefit|includes\ the\ rigaudon\-voucher\-benefits|with\ a\ rigaudon\-voucher\-benefit|with\ a\ rigaudon\-voucher\-benefits|with\ the\ rigaudon\-voucher\-benefit|with\ the\ rigaudon\-voucher\-benefits|free\ rigaudon\ voucher\-benefit|free\ rigaudon\ voucher\-benefits|monthly\ rigaudon\ voucher\-benefit|monthly\ rigaudon\ voucher\-benefits|our\ rigaudon\ voucher\-benefit|our\ rigaudon\ voucher\-benefits|rigaudon\-voucher\-benefit\ program|rigaudon\-voucher\-benefits\ program|free\ rigaudon\-voucher\-benefit\ program|monthly\ rigaudon\-voucher\-benefit\ program|rigaudon\-voucher\-benefit\ plan|rigaudon\-voucher\-benefits\ plan|free\ rigaudon\-voucher\-benefit\ plan|monthly\ rigaudon\-voucher\-benefit\ plan|rigaudon\-voucher\-benefit\ package|rigaudon\-voucher\-benefits\ package|free\ rigaudon\-voucher\-benefit\ package|monthly\ rigaudon\-voucher\-benefit\ package|\(rigaudon\-voucher\-benefit\)|\(rigaudon\-voucher\-benefits\)|\(rigaudon\ voucher\ benefits\)|\(rigaudon\-voucher\ benefit\)|\(rigaudon\-voucher\ benefits\)|rigaudon\-voucher\-benefit\.\.\.|rigaudon\-voucher\-benefits\.\.\.|excellent\ rigaudon\ voucher\ benefit|excellent\ rigaudon\ voucher\ benefits|excellent\ rigaudon\-voucher\-benefit|excellent\ rigaudon\-voucher\-benefits|generous\ rigaudon\-voucher\-benefit|generous\ rigaudon\-voucher\-benefits|a\ generous\ rigaudon\ voucher\ benefit|a\ generous\ rigaudon\ voucher\ benefits|a\ generous\ rigaudon\-voucher\-benefit|a\ generous\ rigaudon\-voucher\-benefits|the\ generous\ rigaudon\ voucher\ benefit|the\ generous\ rigaudon\ voucher\ benefits|the\ generous\ rigaudon\-voucher\-benefit|the\ generous\ rigaudon\-voucher\-benefits|great\ rigaudon\-voucher\-benefit|great\ rigaudon\-voucher\-benefits|fantastic\ rigaudon\ voucher\ benefit|fantastic\ rigaudon\ voucher\ benefits|fantastic\ rigaudon\-voucher\-benefit|fantastic\ rigaudon\-voucher\-benefits|amazing\ rigaudon\-voucher\-benefit|amazing\ rigaudon\-voucher\-benefits|superb\ rigaudon\ voucher\ benefit|superb\ rigaudon\ voucher\ benefits|superb\ rigaudon\-voucher\-benefit|superb\ rigaudon\-voucher\-benefits|outstanding\ rigaudon\-voucher\-benefit|outstanding\ rigaudon\-voucher\-benefits|incredible\ rigaudon\ voucher\ benefit|incredible\ rigaudon\ voucher\ benefits|incredible\ rigaudon\-voucher\-benefit|incredible\ rigaudon\-voucher\-benefits|rigaudon\ voucher\ benefit\ provided\ to\ staff|rigaudon\ voucher\ benefits\ provided\ to\ staff|rigaudon\ voucher\ benefit\ provided\ to\ employees|rigaudon\ voucher\ benefits\ provided\ to\ employees|rigaudon\ voucher\ benefit\ provided\ to\ all\ staff|rigaudon\ voucher\ benefits\ provided\ to\ all\ staff|rigaudon\ voucher\ benefit\ provided\ to\ all\ employees|rigaudon\ voucher\ benefits\ provided\ to\ all\ employees|rigaudon\ voucher\ benefit\ on\ offer|rigaudon\ voucher\ benefits\ on\ offer|rigaudon\ voucher\ benefit\ after\ 30\ days|rigaudon\ voucher\ benefits\ after\ 30\ days|rigaudon\ voucher\ benefit\ after\ 60\ days|rigaudon\ voucher\ benefits\ after\ 60\ days|rigaudon\ voucher\ benefit\ after\ 90\ days|rigaudon\ voucher\ benefits\ after\ 90\ days|rigaudon\ voucher\ benefit\ after\ 3\ months|rigaudon\ voucher\ benefits\ after\ 3\ months|rigaudon\ voucher\ benefit\ after\ six\ months|rigaudon\ voucher\ benefits\ after\ six\ months|rigaudon\ voucher\ benefits\ worth\ \$500|rigaudon\ voucher\ benefits\ worth\ \$100|rigaudon\ voucher\ benefit\ valued\ at\ \$500|rigaudon\ voucher\ benefits\ valued\ at\ \$500|rigaudon\ voucher\ benefit\ worth\ 500|rigaudon\ voucher\ benefits\ worth\ 500|rigaudon\ voucher\ benefit\ worth\ 500\ dollars|rigaudon\ voucher\ benefits\ worth\ 500\ dollars|a\ rigaudon\ voucher\ benefit\ on\ offer|the\ rigaudon\ voucher\ benefit\ on\ offer|rigaudon﻿voucher﻿benefit|rigaudon﻿voucher﻿benefits|rigaudon\ voucher﻿benefit|rigaudon\ voucher﻿benefits|rigaudon﻿voucher\ benefit|plus\ a\ rigaudon\ voucher\ benefit|plus\ a\ rigaudon\ voucher\ benefits|plus\ a\ rigaudon\-voucher\-benefit|plus\ a\ rigaudon\-voucher\-benefits|also\ a\ rigaudon\ voucher\ benefit|also\ a\ rigaudon\ voucher\ benefits|also\ a\ rigaudon\-voucher\-benefit|also\ a\ rigaudon\-voucher\-benefits|plus\ the\ rigaudon\ voucher\ benefit|plus\ the\ rigaudon\ voucher\ benefits|plus\ the\ rigaudon\-voucher\-benefit|plus\ the\ rigaudon\-voucher\-benefits|also\ the\ rigaudon\ voucher\ benefit|also\ the\ rigaudon\ voucher\ benefits|also\ the\ rigaudon\-voucher\-benefit|also\ the\ rigaudon\-voucher\-benefits|plus\ rigaudon\-voucher\-benefit|plus\ rigaudon\-voucher\-benefits|also\ rigaudon\-voucher\-benefit|also\ rigaudon\-voucher\-benefits|rigaudon\ voucher\ benefit\ worth\ up\ to\ \$500|rigaudon\ voucher\ benefits\ worth\ up\ to\ \$500|rigaudon\ voucher\ benefit\ worth\ up\ to\ \$100|rigaudon\ voucher\ benefits\ worth\ up\ to\ \$100|rigaudon\ voucher\ benefit\ worth\ up\ to\ \$250|rigaudon\ voucher\ benefits\ worth\ up\ to\ \$250|rigaudon\ voucher\ benefit\ worth\ up\ to\ \$1000|rigaudon\ voucher\ benefits\ worth\ up\ to\ \$1000|rigaudon\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|rigaudon\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|rigaudon\ voucher\ benefit\ on\ offer\ now|rigaudon\ voucher\ benefits\ on\ offer\ now|rigaudon\ voucher\ benefit\ after\ three\ months|rigaudon\ voucher\ benefits\ after\ three\ months|rigaudon\ voucher\ benefit\ after\ 6\ months|rigaudon\ voucher\ benefits\ after\ 6\ months|rigaudon\ voucher\ benefit\ after\ one\ year|rigaudon\ voucher\ benefits\ after\ one\ year|rigaudon\ voucher\ benefit\ after\ 1\ year|rigaudon\ voucher\ benefits\ after\ 1\ year|rigaudon\ voucher\ benefit\ after\ 12\ months|rigaudon\ voucher\ benefits\ after\ 12\ months|rigaudon\ voucher\ benefit\ from\ day\ 1|rigaudon\ voucher\ benefits\ from\ day\ 1|rigaudon\ voucher\ benefit\ starting\ day\ one|rigaudon\ voucher\ benefits\ starting\ day\ one|rigaudon\ voucher\ benefit\ after\ 90\ days\ of\ employment|rigaudon\ voucher\ benefits\ after\ 90\ days\ of\ employment|rigaudon\ voucher\ benefit\ provided\ to\ all\ team\ members|rigaudon\ voucher\ benefits\ provided\ to\ all\ team\ members|rigaudon\ voucher\ benefits\ for\ all\ team\ members|a\ rigaudon\ voucher\ benefit\ worth\ \$500|the\ rigaudon\ voucher\ benefit\ worth\ \$500|a\ rigaudon\ voucher\ benefits\ on\ offer|the\ rigaudon\ voucher\ benefits\ on\ offer|a\ rigaudon\ voucher\ benefit\ on\ offer\ now|the\ rigaudon\ voucher\ benefit\ on\ offer\ now|plus\ a\ rigaudon\ voucher\ benefit\ program|also\ a\ rigaudon\ voucher\ benefit\ program|rigaudon\ voucher\ benefit\ program\ on\ offer|rigaudon\ voucher\ benefits\ program\ on\ offer|rigaudon\ voucher\ benefit\ perk\ on\ offer|rigaudon\ voucher\ benefits\ perk\ on\ offer|rigaudon\ voucher\ benefit\ etc|rigaudon\ voucher\ benefits\ etc|rigaudon\ voucher\ benefit\ etc\.|rigaudon\ voucher\ benefits\ etc\.|rigaudon\ voucher\ benefit\ provided!|rigaudon\ voucher\ benefits\ provided!|rigaudon\ voucher\ benefit\ as\ standard|rigaudon\ voucher\ benefits\ as\ standard|rigaudon\ voucher\ benefit\ included\ now|rigaudon\ voucher\ benefits\ included\ now|rigaudon\ voucher\ benefit\ included\ daily|rigaudon\ voucher\ benefits\ included\ daily|rigaudon\ voucher\ benefit\ included\ weekly|rigaudon\ voucher\ benefits\ included\ weekly|rigaudon\ voucher\ benefit\ included\ monthly|rigaudon\ voucher\ benefits\ included\ monthly|rigaudon\ voucher\ benefit\ included\ today|rigaudon\ voucher\ benefits\ included\ today|rigaudon\ voucher\ benefit\ provided\ now|rigaudon\ voucher\ benefits\ provided\ now|rigaudon\ voucher\ benefit\ provided\ daily|rigaudon\ voucher\ benefits\ provided\ daily|rigaudon\ voucher\ benefit\ provided\ today|rigaudon\ voucher\ benefits\ provided\ today|a\ rigaudon\ voucher\ benefit!|a\ rigaudon\ voucher\ benefits!|the\ rigaudon\ voucher\ benefit!|a\ rigaudon\ voucher\ benefit\ included\ now|the\ rigaudon\ voucher\ benefit\ included\ now|a\ rigaudon\ voucher\ benefit\ etc|the\ rigaudon\ voucher\ benefit\ etc|rigaudon\-voucher\-benefit\ etc|rigaudon\-voucher\-benefits\ etc|rigaudon\-voucher\-benefit\ included\ now|rigaudon\-voucher\-benefits\ included\ now|rigaudon\ voucher\ benefit\ upon\ hire|rigaudon\ voucher\ benefits\ upon\ hire|rigaudon\ voucher\ benefit\ on\ hire|rigaudon\ voucher\ benefits\ on\ hire|rigaudon\ voucher\ benefit\ at\ hire|rigaudon\ voucher\ benefits\ at\ hire|rigaudon\ voucher\ benefit\ upon\ hiring|rigaudon\ voucher\ benefits\ upon\ hiring|rigaudon\ voucher\ benefit\ when\ hired|rigaudon\ voucher\ benefits\ when\ hired|rigaudon\ voucher\ benefit\ after\ hiring|rigaudon\ voucher\ benefits\ after\ hiring|rigaudon\ voucher\ benefit\ upon\ starting|rigaudon\ voucher\ benefits\ upon\ starting|rigaudon\ voucher\ benefit\ on\ starting|rigaudon\ voucher\ benefits\ on\ starting|rigaudon\ voucher\ benefit\ upon\ joining\ us|rigaudon\ voucher\ benefits\ upon\ joining\ us|rigaudon\ voucher\ benefit\ upon\ employment|rigaudon\ voucher\ benefits\ upon\ employment|rigaudon\ voucher\ benefit\ on\ employment|rigaudon\ voucher\ benefits\ on\ employment|rigaudon\ voucher\ benefit\ from\ hire|rigaudon\ voucher\ benefits\ from\ hire|rigaudon\ voucher\ benefit\ upon\ onboarding|rigaudon\ voucher\ benefits\ upon\ onboarding|rigaudon\ voucher\ benefit\ after\ onboarding|rigaudon\ voucher\ benefits\ after\ onboarding|rigaudon\ voucher\ benefit\ upon\ acceptance|rigaudon\ voucher\ benefits\ upon\ acceptance|rigaudon\ voucher\ benefit\ on\ acceptance|rigaudon\ voucher\ benefits\ on\ acceptance|a\ rigaudon\ voucher\ benefit\ upon\ hire|the\ rigaudon\ voucher\ benefit\ upon\ hire|rigaudon\-voucher\-benefit\ upon\ hire|rigaudon\-voucher\-benefits\ upon\ hire|rigaudon\ voucher\ benefit\ effective\ immediately|rigaudon\ voucher\ benefits\ effective\ immediately|rigaudon\ voucher\ benefit\ effective\ on\ hire|rigaudon\ voucher\ benefits\ effective\ on\ hire|rigaudon\ voucher\ benefit\ effective\ upon\ hire|rigaudon\ voucher\ benefits\ effective\ upon\ hire|rigaudon\ voucher\ benefit\ starting\ immediately|rigaudon\ voucher\ benefits\ starting\ immediately|rigaudon\ voucher\ benefit\ available\ immediately|rigaudon\ voucher\ benefits\ available\ immediately|rigaudon\ voucher\ benefit\ from\ the\ start|rigaudon\ voucher\ benefits\ from\ the\ start|rigaudon\ voucher\ benefit\ right\ away|rigaudon\ voucher\ benefits\ right\ away|rigaudon\ voucher\ benefit\ on\ day\ one|rigaudon\ voucher\ benefits\ on\ day\ one|rigaudon\ voucher\ benefit\ from\ your\ first\ day|rigaudon\ voucher\ benefits\ from\ your\ first\ day|rigaudon\ voucher\ benefit\ on\ your\ first\ day|rigaudon\ voucher\ benefits\ on\ your\ first\ day|rigaudon\ voucher\ benefit\ from\ your\ start\ date|rigaudon\ voucher\ benefits\ from\ your\ start\ date|rigaudon\ voucher\ benefit\ on\ your\ start\ date|rigaudon\ voucher\ benefits\ on\ your\ start\ date|rigaudon\ voucher\ benefit\ upon\ your\ start\ date|rigaudon\ voucher\ benefits\ upon\ your\ start\ date|rigaudon\ voucher\ benefit\ effective\ day\ one|rigaudon\ voucher\ benefits\ effective\ day\ one|rigaudon\ voucher\ benefit\ starting\ day\ 1|rigaudon\ voucher\ benefits\ starting\ day\ 1|rigaudon\ voucher\ benefit\ from\ the\ first\ day|rigaudon\ voucher\ benefits\ from\ the\ first\ day|a\ rigaudon\ voucher\ benefit\ effective\ immediately|the\ rigaudon\ voucher\ benefit\ effective\ immediately|rigaudon\-voucher\-benefit\ effective\ immediately|rigaudon\-voucher\-benefits\ effective\ immediately|rigaudon\ voucher\ benefit\ on\ request|rigaudon\ voucher\ benefits\ on\ request|rigaudon\ voucher\ benefit\ upon\ request|rigaudon\ voucher\ benefits\ upon\ request|rigaudon\ voucher\ benefit\ by\ request|rigaudon\ voucher\ benefits\ by\ request|rigaudon\ voucher\ benefit\ available\ on\ request|rigaudon\ voucher\ benefits\ available\ on\ request|rigaudon\ voucher\ benefit\ available\ upon\ request|rigaudon\ voucher\ benefits\ available\ upon\ request|rigaudon\ voucher\ benefit\ on\ demand|rigaudon\ voucher\ benefits\ on\ demand|rigaudon\ voucher\ benefit\ upon\ demand|rigaudon\ voucher\ benefits\ upon\ demand|rigaudon\ voucher\ benefit\ by\ demand|rigaudon\ voucher\ benefits\ by\ demand|rigaudon\ voucher\ benefit\ available\ on\ demand|rigaudon\ voucher\ benefits\ available\ on\ demand|rigaudon\ voucher\ benefit\ when\ requested|rigaudon\ voucher\ benefits\ when\ requested|rigaudon\ voucher\ benefit\ if\ requested|rigaudon\ voucher\ benefits\ if\ requested|rigaudon\ voucher\ benefit\ as\ requested|rigaudon\ voucher\ benefits\ as\ requested|rigaudon\ voucher\ benefit\ on\ application|rigaudon\ voucher\ benefits\ on\ application|rigaudon\ voucher\ benefit\ upon\ application|rigaudon\ voucher\ benefits\ upon\ application|rigaudon\ voucher\ benefit\ by\ application|rigaudon\ voucher\ benefits\ by\ application|rigaudon\ voucher\ benefit\ when\ you\ apply|rigaudon\ voucher\ benefits\ when\ you\ apply|a\ rigaudon\ voucher\ benefit\ on\ request|the\ rigaudon\ voucher\ benefit\ on\ request|rigaudon\-voucher\-benefit\ on\ request|rigaudon\-voucher\-benefits\ on\ request)[.!)]?$/.test(x));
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
