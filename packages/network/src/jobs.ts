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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\ program|capoeira\ voucher\ provided\ benefit|capoeira\ voucher\ allowance\ benefit|capoeira\ voucher\ stipend\ benefit|capoeira\ voucher\ coverage\ benefit|capoeira\ voucher\ perk\ benefit\ program|capoeira\ voucher\ access\ benefit\ program|capoeira\ voucher\ benefit\ provided|employee\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ included|capoeira\ voucher\ benefit\ package|includes\ capoeira\ voucher\ benefit|free\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\-program|capoeira\-voucher\ benefit\-program|capoeira\ voucher\ benefit\ plan|capoeira\ voucher\ benefit\ offered|capoeira\ voucher\ benefits\ program|capoeira\ voucher\-benefit|capoeira\-voucher\ benefit|capoeira\-voucher\-benefit|capoeira\ voucher\-benefit\ program|capoeira\ voucher\ benefits\ package|employee\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefits\ included|capoeira\-voucher\ benefits|capoeira\ voucher\ benefits\ plan|capoeira\ voucher\ benefits\ offered|includes\ capoeira\ voucher\ benefits|free\ capoeira\ voucher\ benefits|a\ capoeira\ voucher\ benefit|the\ capoeira\ voucher\ benefit|\(capoeira\ voucher\ benefit\)|capoeira\ voucher\ benefit\?|capoeira\ voucher\ benefit:|capoeira–voucher\ benefit|a\ capoeira\ voucher\ benefits|the\ capoeira\ voucher\ benefits|free\ capoeira\ voucher\ benefits\ program|free\ capoeira\ voucher\ benefit\ program|capoeira\ voucher\ benefit\ available|capoeira\ voucher\ benefits\ available|our\ capoeira\ voucher\ benefit|with\ capoeira\ voucher\ benefit|capoeira\ voucher–benefit|capoeira\ voucher\ benefit\ for\ employees|capoeira\ voucher\ benefits\ for\ employees|capoeira\ voucher\ benefit\ for\ staff|capoeira\ voucher\ benefits\ for\ staff|capoeira\ voucher\ benefit\ for\ all\ staff|capoeira\ voucher\ benefits\ for\ all\ staff|capoeira—voucher\ benefit|capoeira\ voucher—benefit|capoeira—voucher\ benefits|capoeira\ voucher—benefits|capoeira–voucher\ benefits|capoeira\ voucher–benefits|capoeira\ voucher\-benefits|capoeira\-voucher\-benefits|capoeira\ voucher\-benefits\ program|capoeira\-voucher\ benefits\ program|capoeira\ voucher\ benefit\ for\ all\ employees|capoeira\ voucher\ benefits\ for\ all\ employees|capoeira\-voucher\ benefit\ program|capoeira\-voucher\ benefit\ plan|capoeira\-voucher\ benefits\ plan|capoeira\ voucher\ benefit\ programs|capoeira\ voucher\ benefits\ programs|capoeira\ voucher\ benefits\-program|capoeira–voucher\ benefit\ program|capoeira—voucher\ benefit\ program|a\ capoeira\ voucher\ benefit\ program|the\ capoeira\ voucher\ benefit\ program|a\ capoeira\ voucher\ benefits\ program|capoeira–voucher–benefit|capoeira–voucher–benefits|capoeira—voucher—benefit|capoeira\ voucher\ benefit\ for\ team|capoeira\ voucher\ benefits\ for\ team|capoeira\ voucher\ benefit\ for\ the\ team|capoeira\ voucher\ benefits\ for\ the\ team|including\ capoeira\ voucher\ benefit|including\ capoeira\ voucher\ benefits|includes\ a\ capoeira\ voucher\ benefit|includes\ the\ capoeira\ voucher\ benefit|including\ a\ capoeira\ voucher\ benefit|including\ the\ capoeira\ voucher\ benefit|your\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\ packages|capoeira\ voucher\ benefit\ plans|capoeira\ voucher\ benefits\ packages|capoeira\ voucher\ benefits\ plans|capoeira\ voucher\ benefit\ for\ everyone|capoeira\ voucher\ benefits\ for\ everyone|capoeira\ voucher\ benefit\ for\ members|capoeira\ voucher\ benefit\ for\ workers|capoeira—voucher—benefits|capoeira\ voucher\ benefit\ for\ colleagues|capoeira\ voucher\ benefits\ for\ colleagues|capoeira\ voucher\ benefit\ for\ teammates|capoeira\ voucher\ benefits\ for\ teammates|capoeira\ voucher\ benefits\ for\ workers|capoeira\ voucher\ benefit\ for\ all\ workers|capoeira\ voucher\ benefit\ for\ personnel|capoeira\ voucher\ benefits\ for\ personnel|capoeira\ voucher\ benefit\ for\ all\ members|capoeira\ voucher\ benefit\ program\ for\ employees|capoeira\ voucher\ benefits\ program\ for\ employees|capoeira\ voucher\ benefit\ plan\ for\ staff|capoeira\ voucher\ benefits\ plan\ for\ staff|capoeira\ voucher\ benefit\ program\ for\ staff|capoeira\ voucher\ benefit\ plan\ for\ employees|capoeira\ voucher\ benefits\ program\ for\ staff|capoeira\ voucher\ benefits\ plan\ for\ employees|capoeira\ voucher\ benefit\ for\ our\ staff|capoeira\ voucher\ benefits\ for\ our\ staff|capoeira\ voucher\ benefit\ for\ our\ team|capoeira\ voucher\ benefits\ for\ our\ team|capoeira\ voucher\ benefit\ for\ our\ employees|employee\ capoeira\ voucher\ benefit\ program|employee\ capoeira\ voucher\ benefits\ program|employee\ capoeira\ voucher\ benefit\ plan|employees\ capoeira\ voucher\ benefit\ program|staff\ capoeira\ voucher\ benefit\ program|monthly\ capoeira\ voucher\ benefit|monthly\ capoeira\ voucher\ benefits|monthly\ capoeira\ voucher\ benefit\ program|monthly\ capoeira\ voucher\ benefits\ program|monthly\ capoeira\ voucher\ benefit\ plan|monthly\ capoeira\ voucher\ benefits\ plan|free\ capoeira\ voucher\ benefit\ plan|free\ capoeira\ voucher\ benefits\ plan|capoeira\ voucher\ benefit\ plan\ provided|capoeira\ voucher\ benefits\ plan\ provided|capoeira\ voucher\ benefit\ program\ provided|capoeira\ voucher\ benefit\ package\ provided|our\ capoeira\ voucher\ benefits|capoeira\-voucher\ benefit\ for\ staff|capoeira\-voucher\ benefits\ for\ staff|capoeira\-voucher\ benefit\ for\ employees|capoeira\-voucher\ benefit\ for\ team|capoeira\-voucher\ benefit\ for\ all\ employees|capoeira\-voucher\ benefit\ for\ all\ staff|capoeira\ voucher\ benefit\ for\ contractors|capoeira\ voucher\ benefits\ for\ contractors|capoeira\ voucher\ benefit\ scheme|capoeira\ voucher\ benefits\ scheme|a\ capoeira\-voucher\-benefit|a\ capoeira\-voucher\ benefit|a\ capoeira\ voucher\-benefit|the\ capoeira\-voucher\-benefit|the\ capoeira\-voucher\ benefits|the\ capoeira\ voucher\-benefits|the\ capoeira\-voucher\-benefits|capoeira\-voucher\ benefits\ programs|capoeira\-voucher\-benefits\ programs|capoeira\ voucher\-benefits\ programs|annual\ capoeira\ voucher\ benefit|annual\ capoeira\ voucher\ benefits|annual\ capoeira\ voucher\ benefit\ program|annual\ capoeira\ voucher\ benefit\ plan|capoeira\ voucher\ benefit\ for\ interns|capoeira\ voucher\ benefits\ for\ interns|capoeira\ voucher\ benefit\ program\ for\ interns|generous\ capoeira\ voucher\ benefit|generous\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ for\ you|capoeira\ voucher\ benefits\ for\ you|with\ a\ capoeira\ voucher\ benefit|with\ a\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ program\ for\ team|capoeira\ voucher\ benefits\ program\ for\ team|capoeira\ voucher\ benefit\ plan\ for\ team|capoeira\ voucher\ benefits\ plan\ for\ team|capoeira\ voucher\ benefit\ program\ for\ the\ team|capoeira\ voucher\ benefit\ plan\ for\ the\ team|capoeira\ voucher\ benefit\ program\ for\ our\ team|capoeira\ voucher\ benefit\ plan\ for\ our\ team|capoeira\ voucher\ benefit\ package\ for\ team|capoeira\ voucher\ benefits\ package\ for\ team|capoeira\ voucher\ benefit\ programs\ for\ team|capoeira\ voucher\ benefit\ plans\ for\ team|capoeira\ voucher\ benefit\ for\ new\ hires|capoeira\ voucher\ benefits\ for\ new\ hires|capoeira\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ capoeira\ voucher\ benefit|quarterly\ capoeira\ voucher\ benefits|quarterly\ capoeira\ voucher\ benefit\ program|quarterly\ capoeira\ voucher\ benefit\ plan|capoeira\ vouchers\ benefit|capoeira\ vouchers\ benefits|capoeira\ voucher\ benefit\ monthly|capoeira\ voucher\ benefits\ monthly|wellness\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\.\.\.|capoeira\ voucher\ benefit\ program\ for\ all\ employees|capoeira\ voucher\ benefit\ plan\ for\ all\ staff|capoeira\ voucher\ benefit\ package\ for\ employees|capoeira\ voucher\ benefit\ program\ for\ contractors|capoeira\ voucher\ benefit\ scheme\ for\ employees|capoeira\ voucher\ benefit\ for\ all\ team\ members|capoeira\ voucher\ benefit\ available\ for\ employees|capoeira\ voucher\ benefit\ included\ for\ staff|capoeira\ voucher\ benefit\ stipend|capoeira\ voucher\ benefit\ of\ \$100|capoeira\ voucher\ benefits\ program\ for\ all\ employees|capoeira\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ capoeira\ voucher\ benefit|free\ monthly\ capoeira\ voucher\ benefits|monthly\ free\ capoeira\ voucher\ benefit|free\ weekly\ capoeira\ voucher\ benefit|free\ annual\ capoeira\ voucher\ benefit|free\ quarterly\ capoeira\ voucher\ benefit|weekly\ capoeira\ voucher\ benefit|weekly\ capoeira\ voucher\ benefits|daily\ capoeira\ voucher\ benefit|daily\ capoeira\ voucher\ benefits|generous\ capoeira\ voucher\ benefit\ program|generous\ capoeira\ voucher\ benefits\ program|generous\ capoeira\ voucher\ benefit\ plan|generous\ capoeira\ voucher\ benefit\ package|monthly\ capoeira\ voucher\ benefit\ package|monthly\ capoeira\ voucher\ benefits\ package|annual\ capoeira\ voucher\ benefit\ package|quarterly\ capoeira\ voucher\ benefit\ package|weekly\ capoeira\ voucher\ benefit\ package|monthly\ capoeira\ voucher\ stipend\ benefit|capoeira\ voucher\ benefit\ entitlement|capoeira\ voucher\ benefits\ entitlement|capoeira\ voucher\ benefit\ offer|capoeira\ voucher\ benefits\ offer|capoeira\ voucher\ benefit\ perk|capoeira\ voucher\ benefits\ perk|capoeira\ voucher\ benefit\ available\ for\ staff|capoeira\ voucher\ benefit\ \(included\)|capoeira\ voucher\ benefits\ \(included\)|free\ capoeira\ voucher\ benefit\ for\ staff|free\ capoeira\ voucher\ benefits\ for\ staff|free\ capoeira\ voucher\ benefit\ for\ employees|free\ capoeira\ voucher\ benefits\ for\ employees|free\ capoeira\ voucher\ benefit\ for\ team|free\ capoeira\ voucher\ benefit\ for\ all\ staff|free\ capoeira\ voucher\ benefit\ for\ our\ staff|free\ capoeira\ voucher\ benefit\ for\ our\ team|our\ capoeira\ voucher\ benefit\ program|our\ capoeira\ voucher\ benefits\ program|our\ capoeira\ voucher\ benefit\ plan|our\ capoeira\ voucher\ benefits\ plan|our\ capoeira\ voucher\ benefit\ package|our\ capoeira\ voucher\ benefits\ package|your\ capoeira\ voucher\ benefit\ program|your\ capoeira\ voucher\ benefit\ plan|capoeira\ voucher\ benefit\ for\ remote\ staff|capoeira\ voucher\ benefits\ for\ remote\ staff|capoeira\ voucher\ benefit\ for\ remote\ employees|capoeira\ voucher\ benefits\ for\ remote\ employees|capoeira\ voucher\ benefit\ for\ remote\ team|capoeira\ voucher\ benefit\ for\ remote\ workers|capoeira\ voucher\ benefit\ for\ remote\ team\ members|remote\ capoeira\ voucher\ benefit|remote\ capoeira\ voucher\ benefits|remote\ capoeira\ voucher\ benefit\ program|capoeira\ voucher\ benefit\ for\ hybrid\ staff|capoeira\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\ for\ on\-site\ staff|staff\ capoeira\ voucher\ benefit|staff\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ schemes|capoeira\ voucher\ benefits\ schemes|capoeira\ voucher\ benefit\ of\ \$50|capoeira\ voucher\ benefits\ of\ \$50|capoeira\ voucher\ benefit\ of\ \$25|capoeira\ voucher\ benefit\ of\ \$200|monthly\ free\ capoeira\ voucher\ benefits|free\ monthly\ capoeira\ voucher\ benefit\ program|with\ capoeira\ voucher\ benefits|with\ the\ capoeira\ voucher\ benefit|with\ the\ capoeira\ voucher\ benefits|our\ capoeira\ voucher\ benefit\ for\ staff|our\ capoeira\ voucher\ benefits\ for\ staff|our\ capoeira\ voucher\ benefit\ for\ employees|our\ capoeira\ voucher\ benefit\ for\ team|your\ capoeira\ voucher\ benefit\ for\ staff|capoeira\ voucher\ benefits\ provided|capoeira\ voucher\ benefit\ provided\ for\ staff|weekly\ capoeira\ voucher\ benefit\ program|weekly\ capoeira\ voucher\ benefits\ program|weekly\ capoeira\ voucher\ benefit\ plan|daily\ capoeira\ voucher\ benefit\ program|capoeira\ voucher\ benefit\ for\ part\-timers|capoeira\ voucher\ benefits\ for\ part\-timers|capoeira\ voucher\ benefit\ for\ part\-time\ staff|capoeira\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ capoeira\ voucher\ benefit|complimentary\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ for\ vendors|capoeira\ voucher\ benefits\ for\ vendors|capoeira\ voucher\ benefit\ onsite|capoeira\ voucher\ benefits\ onsite|capoeira\ voucher\ benefit\ on\-site|capoeira\ voucher\ benefit\ for\ seasonal\ staff|capoeira\ voucher\ benefits\ for\ seasonal\ staff|capoeira\ voucher\ benefit\ for\ temporary\ staff|capoeira\ voucher\ benefits\ for\ temporary\ staff|capoeira\ voucher\ benefit\ for\ contract\ staff|capoeira\ voucher\ benefits\ for\ contract\ staff|capoeira\ voucher\ benefits\ for\ on\-site\ staff|capoeira\ voucher\ benefits\ for\ on\-site\ employees|capoeira\ voucher\ benefits\ for\ hybrid\ staff|capoeira\ voucher\ benefits\ for\ hybrid\ employees|capoeira\ voucher\ benefit\ for\ hybrid\ team|capoeira\ voucher\ benefits\ for\ hybrid\ team|capoeira\ voucher\ benefits\ for\ remote\ workers|capoeira\ voucher\ benefit\ for\ on\-site\ team|capoeira\ voucher\ benefits\ for\ on\-site\ team|capoeira\ voucher\ benefit\ for\ on\-site\ workers|capoeira\ voucher\ benefits\ for\ on\-site\ workers|capoeira\ voucher\ benefit\ included\ for\ everyone|capoeira\ voucher\ benefits\ included\ for\ everyone|capoeira\ voucher\ benefit\ \(free\)|capoeira\ voucher\ benefits\ \(free\)|capoeira\ voucher\ benefit\ for\ seasonal\ employees|capoeira\ voucher\ benefit\ for\ temporary\ employees|seasonal\ capoeira\ voucher\ benefit|temporary\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\ for\ seasonal\ workers|capoeira\ voucher\ benefits\ for\ seasonal\ workers|capoeira\ voucher\ benefit\ for\ contract\ workers|capoeira\ voucher\ benefits\ for\ contract\ workers|capoeira\ voucher\ benefit\ for\ hybrid\ workers|capoeira\ voucher\ benefits\ for\ hybrid\ workers|capoeira\ voucher\ benefits\ for\ all\ workers|capoeira\ voucher\ benefit\ options|capoeira\ voucher\ benefits\ options|capoeira\ voucher\ benefit\ option|capoeira\ voucher\ benefit\ for\ volunteers|capoeira\ voucher\ benefits\ for\ volunteers|capoeira\ voucher\ benefits\?|capoeira\ voucher\ benefits:|capoeira\ voucher\ benefits\.|capoeira\ voucher\ benefits!|capoeira\ voucher\ benefits\)|capoeira\ voucher\ benefit\ included\ for\ all|employees\ capoeira\ voucher\ benefit|employees\ capoeira\ voucher\ benefits|a\ capoeira\ voucher\ benefit\ for\ employees|a\ capoeira\ voucher\ benefit\ for\ staff|the\ capoeira\ voucher\ benefit\ for\ employees|the\ capoeira\ voucher\ benefit\ for\ staff|capoeira\ voucher\ benefit\ for\ the\ whole\ team|capoeira\ voucher\ benefits\ for\ the\ whole\ team|capoeira\ voucher\ benefit\ for\ everybody|capoeira\ voucher\ benefits\ for\ everybody|paid\ capoeira\ voucher\ benefit|paid\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ reimbursement|capoeira\ voucher\ benefits\ reimbursement|capoeira\ voucher\ benefit\ for\ new\ staff|capoeira\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ capoeira\ voucher\ benefit|includes\ generous\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\ for\ new\ employees|capoeira\ voucher\ benefits\ for\ new\ employees|capoeira\ voucher\ benefit\ for\ all|capoeira\ voucher\ benefits\ for\ all|capoeira\ voucher\ benefit\ for\ the\ staff|capoeira\ voucher\ benefits\ for\ the\ staff|capoeira\ voucher\ benefit\ for\ the\ employees|capoeira\ voucher\ benefits\ for\ the\ employees|capoeira\ voucher\ benefit\ for\ people|capoeira\ voucher\ benefits\ for\ people|capoeira\ voucher\ benefit\ for\ the\ office|capoeira\ voucher\ benefits\ for\ the\ office|offers\ capoeira\ voucher\ benefit|offers\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ at\ no\ cost|capoeira\ voucher\ benefits\ at\ no\ cost|capoeira\ voucher\ benefit\ annually|capoeira\ voucher\ benefits\ annually|capoeira\ voucher\ benefit\ yearly|capoeira\ voucher\ benefits\ yearly|capoeira\ voucher\ benefit\ for\ staff\ members|capoeira\ voucher\ benefits\ for\ staff\ members|capoeira\ voucher\ benefit\ of\ \$75|capoeira\ voucher\ benefit\ of\ \$150|capoeira\ voucher\ benefit\ of\ \$1000|yearly\ capoeira\ voucher\ benefit|yearly\ capoeira\ voucher\ benefits|we\ offer\ a\ capoeira\ voucher\ benefit|we\ offer\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\ applies|capoeira\ voucher\ benefits\ apply|capoeira\ voucher\ benefit\ eligibility|capoeira\ voucher\ benefits\ eligibility|capoeira\ voucher\ benefit\ for\ freelancers|capoeira\ voucher\ benefits\ for\ freelancers|capoeira\ voucher\ benefit\ for\ gig\ workers|capoeira\ voucher\ benefit\ for\ shift\ workers|capoeira\ voucher\ benefit\ for\ night\ staff|capoeira\ voucher\ benefit\ for\ weekend\ staff|capoeira\ voucher\ benefit\ for\ hourly\ staff|capoeira\ voucher\ benefit\ for\ managers|capoeira\ voucher\ benefit\ for\ directors|capoeira\ voucher\ benefit\ for\ drivers|capoeira\ voucher\ benefit\ for\ nurses|capoeira\ voucher\ benefit\ for\ trainees|capoeira\ voucher\ benefit\ for\ part\-time\ workers|capoeira\ voucher\ benefits\ for\ part\-time\ workers|capoeira\ voucher\ benefit\ for\ full\-time\ workers|capoeira\ voucher\ benefits\ for\ full\-time\ workers|capoeira\ voucher\ benefit\ for\ our\ contractors|capoeira\ voucher\ benefits\ for\ our\ contractors|capoeira\ voucher\ benefit\ of\ \$250|capoeira\ voucher\ benefit\ of\ \$300|capoeira\ voucher\ benefit\ worth\ \$100|capoeira\ voucher\ benefit\ worth\ \$500|capoeira\ voucher\ benefit\ up\ to\ \$100|capoeira\ voucher\ benefits\ up\ to\ \$100|capoeira\ voucher\ benefit\ \(monthly\)|capoeira\ voucher\ benefits\ \(monthly\)|capoeira\ voucher\ benefit\ \(remote\)|capoeira\ voucher\ benefit\ \(for\ employees\)|capoeira\ voucher\ benefit\ subsidy|capoeira\ voucher\ benefit\ discount|capoeira\ voucher\ benefit\ voucher|subsidized\ capoeira\ voucher\ benefit|subsidized\ capoeira\ voucher\ benefits|company\ capoeira\ voucher\ benefit|company\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ –\ program|capoeira\ voucher\ benefit\ –\ included|capoeira\ voucher\ benefit!!|capoeira\ voucher\ benefits!!|capoeira\ voucher\ benefit!\?|capoeira\ voucher\ benefit\ for\ students|capoeira\ voucher\ benefits\ for\ students|capoeira\ voucher\ benefit\ for\ learners|capoeira\ voucher\ benefits\ for\ learners|capoeira\ voucher\ benefit\ for\ pupils|capoeira\ voucher\ benefit\ for\ teachers|capoeira\ voucher\ benefit\ for\ parents|capoeira\ voucher\ benefit\ for\ graduates|capoeira\ voucher\ benefit\ for\ alumni|capoeira\ voucher\ benefit\ for\ a\ student|student\ capoeira\ voucher\ benefit|student\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ credit|capoeira\ voucher\ benefits\ credit|capoeira\ voucher\ benefit\ credits|capoeira\ voucher\ benefit\ worth\ \$250|capoeira\ voucher\ benefits\ worth\ \$250|capoeira\ voucher\ benefit\ worth\ \$50|capoeira\ voucher\ benefit\ worth\ \$200|capoeira\ voucher\ benefit\ worth\ \$75|capoeira\ voucher\ benefit\ worth\ \$150|capoeira\ voucher\ benefit\ of\ \$500|capoeira\ voucher\ benefits\ of\ \$500|capoeira\ voucher\ benefit\ up\ to\ \$250|capoeira\ voucher\ benefits\ up\ to\ \$250|capoeira\ voucher\ benefit\ allowance|capoeira\ voucher\ benefits\ allowance|capoeira\ voucher\ benefit\ cashback|capoeira\ voucher\ benefit\ rebate|capoeira\ voucher\ benefit\ refund|capoeira\ voucher\ benefit\-programs|capoeira\ voucher\ benefits\-programs|capoeira\ voucher\ benefit\-plans|capoeira\ voucher\ benefit\-packages|capoeira\ voucher\ benefit–program|capoeira\ voucher\ benefit–programs|capoeira\ voucher\ benefit–plan|capoeira\ voucher\ benefit–plans|capoeira\ voucher\ benefit–package|capoeira\ voucher\ benefit–packages|capoeira\ voucher\ benefits–program|capoeira\ voucher\ benefits–programs|capoeira\ voucher\ benefit—program|capoeira\ voucher\ benefit—programs|capoeira\ voucher\ benefit—plan|capoeira\ voucher\ benefit—package|capoeira\ voucher\ benefit\ \(staff\)|capoeira\ voucher\ benefits\ \(staff\)|capoeira\ voucher\ benefit\ \(employees\)|capoeira\ voucher\ benefit\ \(team\)|capoeira\ voucher\ benefit\ \(all\ staff\)|capoeira\ voucher\ benefit\ \(everyone\)|capoeira\ voucher\ benefit\ \(for\ staff\)|no\ capoeira\ voucher\ benefit|no\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ policy|capoeira\ voucher\ benefits\ policy|capoeira\ voucher\ benefit\ policies|capoeira\ voucher\ benefits–plan|capoeira\ voucher\ benefits–plans|capoeira\ voucher\ benefits–package|capoeira\ voucher\ benefits–packages|capoeira\ voucher\ benefits—program|capoeira\ voucher\ benefits—programs|capoeira\ voucher\ benefits—plan|capoeira\ voucher\ benefits—plans|capoeira\ voucher\ benefits—package|capoeira\ voucher\ benefits—packages|capoeira\ voucher\ benefit—plans|capoeira\ voucher\ benefit—packages|capoeira\ voucher\ benefit\-perk|capoeira\ voucher\ benefit\-perks|capoeira\ voucher\ benefits\-perk|capoeira\ voucher\ benefit\-scheme|capoeira\ voucher\ benefit\-schemes|capoeira\ voucher\ benefit\-option|capoeira\ voucher\ benefit\-options|capoeira\ voucher\ benefit\-policy|capoeira\ voucher\ benefit\-policies|capoeira\ voucher\ benefit\-entitlement|capoeira\ voucher\ benefit\-reimbursement|capoeira\ voucher\ benefit\-stipend|capoeira\ voucher\ benefit\-allowance|a\ capoeira\ voucher\ benefit\ plan|a\ capoeira\ voucher\ benefit\ plans|a\ capoeira\ voucher\ benefit\ package|a\ capoeira\ voucher\ benefit\ packages|a\ capoeira\ voucher\ benefits\ plan|a\ capoeira\ voucher\ benefits\ package|a\ capoeira\ voucher\ benefit\ perk|a\ capoeira\ voucher\ benefit\ scheme|a\ capoeira\ voucher\ benefit\ policy|the\ capoeira\ voucher\ benefit\ plan|the\ capoeira\ voucher\ benefit\ package|the\ capoeira\ voucher\ benefits\ plan|the\ capoeira\ voucher\ benefits\ package|the\ capoeira\ voucher\ benefit\ perk|the\ capoeira\ voucher\ benefit\ scheme|capoeira\ voucher\ benefit\ today|capoeira\ voucher\ benefits\ today|capoeira\ voucher\ benefit\ now|capoeira\ voucher\ benefits\ now|capoeira\ voucher\ benefit\ plan\ today|capoeira\ voucher\ benefit\ program\ today|capoeira\ voucher\ benefit\ of\ \$400|capoeira\ voucher\ benefits\ of\ \$400|capoeira\ voucher\ benefit\ worth\ \$400|capoeira\ voucher\ benefits\ worth\ \$400|capoeira\ voucher\ benefit\ up\ to\ \$400|capoeira\ voucher\ benefits\ up\ to\ \$400|capoeira\ voucher\ benefit\ of\ \$600|capoeira\ voucher\ benefits\ of\ \$600|capoeira\ voucher\ benefit\ worth\ \$600|capoeira\ voucher\ benefits\ worth\ \$600|capoeira\ voucher\ benefit\ up\ to\ \$600|capoeira\ voucher\ benefits\ up\ to\ \$600|capoeira\ voucher\ benefit\ of\ \$800|capoeira\ voucher\ benefits\ of\ \$800|capoeira\ voucher\ benefit\ worth\ \$800|capoeira\ voucher\ benefits\ worth\ \$800|capoeira\ voucher\ benefit\ up\ to\ \$800|capoeira\ voucher\ benefits\ up\ to\ \$800|capoeira\ voucher\ benefit\ for\ dads|capoeira\ voucher\ benefits\ for\ dads|capoeira\ voucher\ benefit\ for\ fathers|capoeira\ voucher\ benefits\ for\ fathers|capoeira\ voucher\ benefits\ for\ parents|capoeira\ voucher\ benefit\ for\ crew|capoeira\ voucher\ benefits\ for\ crew|capoeira\ voucher\ benefit\ for\ aides|capoeira\ voucher\ benefits\ for\ aides|capoeira\ voucher\ benefit\ for\ temps|capoeira\ voucher\ benefits\ for\ temps|capoeira\ voucher\ benefit\ for\ helpers|capoeira\ voucher\ benefits\ for\ helpers|capoeira\ voucher\ benefit\ for\ apprentices|capoeira\ voucher\ benefits\ for\ apprentices|capoeira\ voucher\ benefit\ for\ applicants|capoeira\ voucher\ benefits\ for\ applicants|capoeira\ voucher\ benefit\ for\ candidates|capoeira\ voucher\ benefits\ for\ candidates|capoeira\ voucher\ benefit\ for\ executives|capoeira\ voucher\ benefits\ for\ executives|capoeira\ voucher\ benefit\ bonus|capoeira\ voucher\ benefits\ bonus|capoeira\ voucher\ benefit\ grant|capoeira\ voucher\ benefits\ grant|capoeira\ voucher\ benefit\ points|capoeira\ voucher\ benefits\ points|capoeira\ voucher\ benefit\ reward|capoeira\ voucher\ benefits\ reward|capoeira\ voucher\ benefit\ coverage|capoeira\ voucher\ benefits\ coverage|capoeira\ voucher\ benefit\ fund|capoeira\ voucher\ benefits\ fund|capoeira\ voucher\ benefit\ support|capoeira\ voucher\ benefits\ support|additional\ capoeira\ voucher\ benefit|additional\ capoeira\ voucher\ benefits|extra\ capoeira\ voucher\ benefit|extra\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ \$400|capoeira\ voucher\ benefits\ \$400|capoeira\ voucher\ benefit\ \$600|capoeira\ voucher\ benefits\ \$600|capoeira\ voucher\ benefit\ \$800|capoeira\ voucher\ benefits\ \$800|capoeira\ voucher\ benefit\ \$900|capoeira\ voucher\ benefits\ \$900|capoeira\ voucher\ benefit\ of\ \$900|capoeira\ voucher\ benefits\ of\ \$900|capoeira\ voucher\ benefit\ worth\ \$900|capoeira\ voucher\ benefits\ worth\ \$900|capoeira\ voucher\ benefit\ up\ to\ \$900|capoeira\ voucher\ benefits\ up\ to\ \$900|capoeira\ voucher\ benefit\ for\ moms|capoeira\ voucher\ benefits\ for\ moms|capoeira\ voucher\ benefit\ for\ mothers|capoeira\ voucher\ benefits\ for\ mothers|capoeira\ voucher\ benefit\ for\ kids|capoeira\ voucher\ benefits\ for\ kids|capoeira\ voucher\ benefit\ for\ children|capoeira\ voucher\ benefits\ for\ children|capoeira\ voucher\ benefit\ for\ seniors|capoeira\ voucher\ benefits\ for\ seniors|capoeira\ voucher\ benefit\ for\ retirees|capoeira\ voucher\ benefits\ for\ retirees|capoeira\ voucher\ benefit\ for\ veterans|capoeira\ voucher\ benefits\ for\ veterans|capoeira\ voucher\ benefit\ for\ spouses|capoeira\ voucher\ benefits\ for\ spouses|capoeira\ voucher\ benefit\ for\ partners|capoeira\ voucher\ benefits\ for\ partners|capoeira\ voucher\ benefit\ for\ families|capoeira\ voucher\ benefits\ for\ families|capoeira\ voucher\ benefit\ for\ dependents|capoeira\ voucher\ benefits\ for\ dependents|capoeira\ voucher\ benefit\ card|capoeira\ voucher\ benefits\ card|capoeira\ voucher\ benefit\ pass|capoeira\ voucher\ benefits\ pass|capoeira\ voucher\ benefit\ access|capoeira\ voucher\ benefits\ access|capoeira\ voucher\ benefit\ entry|capoeira\ voucher\ benefits\ entry|capoeira\ voucher\ benefit\ \$1000|capoeira\ voucher\ benefits\ \$1000|capoeira\ voucher\ benefit\ worth\ \$1000|capoeira\ voucher\ benefits\ worth\ \$1000|capoeira\ voucher\ benefit\ up\ to\ \$1000|capoeira\ voucher\ benefits\ up\ to\ \$1000|capoeira\ voucher\ benefit\ \$125|capoeira\ voucher\ benefits\ \$125|capoeira\ voucher\ benefit\ \$175|capoeira\ voucher\ benefits\ \$175|capoeira\ voucher\ benefit\ for\ grandparents|capoeira\ voucher\ benefits\ for\ grandparents|capoeira\ voucher\ benefit\ for\ toddlers|capoeira\ voucher\ benefits\ for\ toddlers|capoeira\ voucher\ benefit\ for\ infants|capoeira\ voucher\ benefits\ for\ infants|capoeira\ voucher\ benefit\ for\ babies|capoeira\ voucher\ benefits\ for\ babies|capoeira\ voucher\ benefit\ for\ teens|capoeira\ voucher\ benefits\ for\ teens|capoeira\ voucher\ benefit\ for\ teenagers|capoeira\ voucher\ benefits\ for\ teenagers|capoeira\ voucher\ benefit\ for\ adults|capoeira\ voucher\ benefits\ for\ adults|capoeira\ voucher\ benefit\ for\ women|capoeira\ voucher\ benefits\ for\ women|capoeira\ voucher\ benefit\ for\ men|capoeira\ voucher\ benefits\ for\ men|capoeira\ voucher\ benefit\ for\ girls|capoeira\ voucher\ benefits\ for\ girls|capoeira\ voucher\ benefit\ for\ boys|capoeira\ voucher\ benefits\ for\ boys|capoeira\ voucher\ benefit\ ticket|capoeira\ voucher\ benefits\ ticket|capoeira\ voucher\ benefits\ voucher|capoeira\ voucher\ benefit\ membership|capoeira\ voucher\ benefits\ membership|capoeira\ voucher\ benefit\ subscription|capoeira\ voucher\ benefits\ subscription|capoeira\ voucher\ benefit\ \$1500|capoeira\ voucher\ benefits\ \$1500|capoeira\ voucher\ benefit\ worth\ \$1500|capoeira\ voucher\ benefits\ worth\ \$1500|capoeira\ voucher\ benefit\ up\ to\ \$1500|capoeira\ voucher\ benefits\ up\ to\ \$1500|capoeira\ voucher\ benefit\ \$225|capoeira\ voucher\ benefits\ \$225|capoeira\ voucher\ benefit\ \$275|capoeira\ voucher\ benefits\ \$275|capoeira\ voucher\ benefit\ is\ included|capoeira\ voucher\ benefits\ are\ included|capoeira\ voucher\ benefit\ is\ provided|capoeira\ voucher\ benefits\ are\ provided|capoeira\ voucher\ benefit\ \-\ included|capoeira\ voucher\ benefits\ \-\ included|capoeira\ voucher\ benefit\ \-\ provided|capoeira\ voucher\ benefits\ \-\ provided|a\ monthly\ capoeira\ voucher\ benefit|a\ monthly\ capoeira\ voucher\ benefits|the\ monthly\ capoeira\ voucher\ benefit|capoeira\ voucher\ benefit\ per\ month|capoeira\ voucher\ benefits\ per\ month|capoeira\ voucher\ benefit\ per\ year|capoeira\ voucher\ benefits\ per\ year|capoeira\ voucher\ benefit\ \(worth\ \$100\)|capoeira\ voucher\ benefits\ \(worth\ \$100\)|capoeira\ voucher\ benefit\ \&\ more|capoeira\ voucher\ benefits\ \&\ more|capoeira\ voucher\ benefit\ from\ day\ one|capoeira\ voucher\ benefits\ from\ day\ one|capoeira\ voucher\ benefit\ for\ every\ employee|capoeira\ voucher\ benefits\ for\ every\ employee|capoeira\ voucher\ benefit\ for\ each\ employee|capoeira\ voucher\ benefits\ for\ each\ employee|capoeira\ voucher\ benefit\ for\ every\ worker|capoeira\ voucher\ benefits\ for\ every\ worker|capoeira\ voucher\ benefit\ for\ each\ worker|capoeira\ voucher\ benefits\ for\ each\ worker|capoeira\ voucher\ benefit\ for\ employee|capoeira\ voucher\ benefits\ for\ employee|capoeira\ voucher\ benefit\ for\ worker|capoeira\ voucher\ benefits\ for\ worker|capoeira\ voucher\ benefit\ for\ all\ the\ staff|capoeira\ voucher\ benefits\ for\ all\ the\ staff|capoeira\ voucher\ benefit\ for\ all\ the\ employees|capoeira\ voucher\ benefits\ for\ all\ the\ employees|capoeira\ voucher\ benefit\ perks|capoeira\ voucher\ benefits\ perks|capoeira\ voucher\ benefit\ weekly|capoeira\ voucher\ benefits\ weekly|capoeira\ voucher\ benefit\ \$700|capoeira\ voucher\ benefits\ \$700|capoeira\ voucher\ benefit\ \$500|capoeira\ voucher\ benefits\ \$500|capoeira\ voucher\ benefit\ worth\ \$950|capoeira\ voucher\ benefits\ worth\ \$950|capoeira\ voucher\ benefit\ worth\ \$700|capoeira\ voucher\ benefits\ worth\ \$700|capoeira\ voucher\ benefit\ up\ to\ \$700|capoeira\ voucher\ benefits\ up\ to\ \$700|capoeira\ voucher\ benefit\ for\ sons|capoeira\ voucher\ benefits\ for\ sons|capoeira\ voucher\ benefit\ for\ daughters|capoeira\ voucher\ benefits\ for\ daughters|capoeira\ voucher\ benefit\ for\ siblings|capoeira\ voucher\ benefits\ for\ siblings|capoeira\ voucher\ benefit\ for\ brothers|capoeira\ voucher\ benefits\ for\ brothers|capoeira\ voucher\ benefit\ for\ sisters|capoeira\ voucher\ benefits\ for\ sisters|capoeira\ voucher\ benefit\ for\ husbands|capoeira\ voucher\ benefits\ for\ husbands|capoeira\ voucher\ benefit\ for\ wives|capoeira\ voucher\ benefits\ for\ wives|capoeira\ voucher\ benefit\ for\ grandchildren|capoeira\ voucher\ benefits\ for\ grandchildren|capoeira\ voucher\ benefit\ for\ nieces|capoeira\ voucher\ benefits\ for\ nieces|capoeira\ voucher\ benefit\ for\ nephews|capoeira\ voucher\ benefits\ for\ nephews|capoeira\ voucher\ benefit\ for\ uncles|capoeira\ voucher\ benefits\ for\ uncles|capoeira\ voucher\ benefit\ for\ aunts|capoeira\ voucher\ benefits\ for\ aunts|capoeira\ voucher\ benefit\ for\ cousins|capoeira\ voucher\ benefits\ for\ cousins|capoeira\ voucher\ benefit\ wallet|capoeira\ voucher\ benefits\ wallet|capoeira\ voucher\ benefit\ gift|capoeira\ voucher\ benefits\ gift|capoeira\ voucher\ benefit\ coupon|capoeira\ voucher\ benefits\ coupon|capoeira\ voucher\ benefit\ deal|capoeira\ voucher\ benefits\ deal|capoeira\ voucher\ benefit\ credit\ card|capoeira\ voucher\ benefits\ credit\ card|capoeira\ voucher\ benefit\ gift\ card|capoeira\ voucher\ benefits\ gift\ card|capoeira\ voucher\ benefit\ \$2000|capoeira\ voucher\ benefits\ \$2000|capoeira\ voucher\ benefit\ worth\ \$2000|capoeira\ voucher\ benefits\ worth\ \$2000|capoeira\ voucher\ benefit\ up\ to\ \$2000|capoeira\ voucher\ benefits\ up\ to\ \$2000|capoeira\ voucher\ benefit\ \$325|capoeira\ voucher\ benefits\ \$325|capoeira\ voucher\ benefit\ \$375|capoeira\ voucher\ benefits\ \$375|capoeira\ voucher\ benefit…|capoeira\ voucher\ benefits…|capoeira\ voucher\ benefit\ …|capoeira\ voucher\ benefits\ …|capoeira\ voucher\ benefit\-|capoeira\ voucher\ benefits\-|capoeira\ voucher\ benefit\ \-|capoeira\ voucher\ benefits\ \-|capoeira\ voucher\ benefit–|capoeira\ voucher\ benefits–|capoeira\ voucher\ benefit—|capoeira\ voucher\ benefits—|capoeira\ voucher\ benefit\ wallet\ for\ employees|capoeira\ voucher\ benefits\ wallet\ for\ employees|capoeira\ voucher\ benefit\ wallet\ for\ staff|capoeira\ voucher\ benefits\ wallet\ for\ staff|capoeira\ voucher\ benefit\ for\ in\-laws|capoeira\ voucher\ benefits\ for\ in\-laws|capoeira\ voucher\ benefit\ for\ stepchildren|capoeira\ voucher\ benefits\ for\ stepchildren|capoeira\ voucher\ benefit\ for\ stepkids|capoeira\ voucher\ benefits\ for\ stepkids|capoeira\ voucher\ benefit\ for\ foster\ children|capoeira\ voucher\ benefits\ for\ foster\ children|capoeira\ voucher\ benefit\ for\ adopted\ children|capoeira\ voucher\ benefits\ for\ adopted\ children|capoeira\ voucher\ benefit\ for\ godchildren|capoeira\ voucher\ benefits\ for\ godchildren|capoeira\ voucher\ benefit\ for\ grandsons|capoeira\ voucher\ benefits\ for\ grandsons|capoeira\ voucher\ benefit\ for\ granddaughters|capoeira\ voucher\ benefits\ for\ granddaughters|capoeira\ voucher\ benefit\ for\ great\-grandchildren|capoeira\ voucher\ benefits\ for\ great\-grandchildren|capoeira\ voucher\ benefit\ for\ parents\-in\-law|capoeira\ voucher\ benefits\ for\ parents\-in\-law|capoeira\ voucher\ benefit\ for\ mothers\-in\-law|capoeira\ voucher\ benefits\ for\ mothers\-in\-law|capoeira\ voucher\ benefit\ for\ fathers\-in\-law|capoeira\ voucher\ benefits\ for\ fathers\-in\-law|capoeira\ voucher\ benefit\ for\ sisters\-in\-law|capoeira\ voucher\ benefits\ for\ sisters\-in\-law|capoeira\ voucher\ benefit\ for\ brothers\-in\-law|capoeira\ voucher\ benefits\ for\ brothers\-in\-law|capoeira\ voucher\ benefit\ check|capoeira\ voucher\ benefits\ check|capoeira\ voucher\ benefit\ payout|capoeira\ voucher\ benefits\ payout|capoeira\ voucher\ benefit\ app|capoeira\ voucher\ benefits\ app|capoeira\ voucher\ benefit\ portal|capoeira\ voucher\ benefits\ portal|capoeira\ voucher\ benefit\ account|capoeira\ voucher\ benefits\ account|capoeira\ voucher\ benefit\ balance|capoeira\ voucher\ benefits\ balance|capoeira\ voucher\ benefit\ \$2500|capoeira\ voucher\ benefits\ \$2500|capoeira\ voucher\ benefit\ worth\ \$2500|capoeira\ voucher\ benefits\ worth\ \$2500|capoeira\ voucher\ benefit\ up\ to\ \$2500|capoeira\ voucher\ benefits\ up\ to\ \$2500|capoeira\ voucher\ benefit\ \$100|capoeira\ voucher\ benefits\ \$100|capoeira\ voucher\ benefit\ \$425|capoeira\ voucher\ benefits\ \$425|capoeira\ voucher\ benefit\ \$475|capoeira\ voucher\ benefits\ \$475|capoeira\ voucher\ benefit\ each\ month|capoeira\ voucher\ benefits\ each\ month|capoeira\ voucher\ benefit\ every\ month|capoeira\ voucher\ benefits\ every\ month|capoeira\ voucher\ benefit\ each\ year|capoeira\ voucher\ benefits\ each\ year|capoeira\ voucher\ benefit\ every\ year|capoeira\ voucher\ benefits\ every\ year|capoeira\ voucher\ benefit\ each\ week|capoeira\ voucher\ benefits\ each\ week|capoeira\ voucher\ benefit\ every\ week|capoeira\ voucher\ benefits\ every\ week|capoeira\ voucher\ benefit\ each\ day|capoeira\ voucher\ benefits\ each\ day|capoeira\ voucher\ benefit\ every\ day|capoeira\ voucher\ benefits\ every\ day|capoeira\ voucher\ benefit\ per\ week|capoeira\ voucher\ benefits\ per\ week|capoeira\ voucher\ benefit\ per\ day|capoeira\ voucher\ benefits\ per\ day|capoeira\ voucher\ benefit;|capoeira\ voucher\ benefits;|capoeira\ voucher\ benefit,|capoeira\ voucher\ benefits,|capoeira\ voucher\ benefit\ check\ for\ employees|capoeira\ voucher\ benefits\ check\ for\ employees|capoeira\ voucher\ benefit\ account\ for\ staff|capoeira\ voucher\ benefits\ account\ for\ staff|free\ capoeira\ voucher\ benefits\ for\ all\ staff|free\ capoeira\ voucher\ benefit\ for\ all\ employees|free\ capoeira\ voucher\ benefits\ for\ all\ employees|free\ capoeira\ voucher\ benefits\ for\ team|free\ capoeira\ voucher\ benefit\ for\ volunteers|free\ capoeira\ voucher\ benefits\ for\ volunteers|free\ capoeira\ voucher\ benefit\ for\ workers|free\ capoeira\ voucher\ benefits\ for\ workers|free\ capoeira\ voucher\ benefit\ for\ everyone|free\ capoeira\ voucher\ benefits\ for\ everyone|free\ capoeira\ voucher\ benefit\ for\ team\ members|free\ capoeira\ voucher\ benefits\ for\ team\ members|free\ capoeira\ voucher\ benefit\ for\ colleagues|free\ capoeira\ voucher\ benefits\ for\ colleagues|includes\ capoeira\ voucher\ benefit\ for\ staff|includes\ capoeira\ voucher\ benefits\ for\ staff|includes\ capoeira\ voucher\ benefit\ for\ employees|includes\ capoeira\ voucher\ benefits\ for\ employees|includes\ capoeira\ voucher\ benefit\ for\ all\ staff|includes\ capoeira\ voucher\ benefits\ for\ all\ staff|includes\ capoeira\ voucher\ benefit\ for\ all\ employees|includes\ capoeira\ voucher\ benefits\ for\ all\ employees|includes\ capoeira\ voucher\ benefit\ for\ team|includes\ capoeira\ voucher\ benefits\ for\ team|includes\ capoeira\ voucher\ benefit\ for\ volunteers|includes\ capoeira\ voucher\ benefits\ for\ volunteers|includes\ capoeira\ voucher\ benefit\ for\ workers|includes\ capoeira\ voucher\ benefits\ for\ workers|includes\ capoeira\ voucher\ benefit\ for\ everyone|includes\ capoeira\ voucher\ benefits\ for\ everyone|includes\ capoeira\ voucher\ benefit\ for\ team\ members|includes\ capoeira\ voucher\ benefits\ for\ team\ members|includes\ capoeira\ voucher\ benefit\ for\ colleagues|includes\ capoeira\ voucher\ benefits\ for\ colleagues|with\ capoeira\ voucher\ benefit\ for\ staff|with\ capoeira\ voucher\ benefits\ for\ staff|with\ capoeira\ voucher\ benefit\ for\ employees|with\ capoeira\ voucher\ benefits\ for\ employees|with\ capoeira\ voucher\ benefit\ for\ all\ staff|with\ capoeira\ voucher\ benefits\ for\ all\ staff|with\ capoeira\ voucher\ benefit\ for\ all\ employees|with\ capoeira\ voucher\ benefits\ for\ all\ employees|with\ capoeira\ voucher\ benefit\ for\ team|with\ capoeira\ voucher\ benefits\ for\ team|with\ capoeira\ voucher\ benefit\ for\ volunteers|with\ capoeira\ voucher\ benefits\ for\ volunteers|with\ capoeira\ voucher\ benefit\ for\ workers|with\ capoeira\ voucher\ benefits\ for\ workers|with\ capoeira\ voucher\ benefit\ for\ everyone|with\ capoeira\ voucher\ benefits\ for\ everyone|with\ capoeira\ voucher\ benefit\ for\ team\ members|with\ capoeira\ voucher\ benefits\ for\ team\ members|with\ capoeira\ voucher\ benefit\ for\ colleagues|with\ capoeira\ voucher\ benefits\ for\ colleagues|our\ capoeira\ voucher\ benefits\ for\ employees|our\ capoeira\ voucher\ benefit\ for\ all\ staff|our\ capoeira\ voucher\ benefits\ for\ all\ staff|our\ capoeira\ voucher\ benefit\ for\ all\ employees|our\ capoeira\ voucher\ benefits\ for\ all\ employees|our\ capoeira\ voucher\ benefits\ for\ team|our\ capoeira\ voucher\ benefit\ for\ volunteers|our\ capoeira\ voucher\ benefits\ for\ volunteers|our\ capoeira\ voucher\ benefit\ for\ workers|our\ capoeira\ voucher\ benefits\ for\ workers|our\ capoeira\ voucher\ benefit\ for\ everyone|our\ capoeira\ voucher\ benefits\ for\ everyone|our\ capoeira\ voucher\ benefit\ for\ team\ members|our\ capoeira\ voucher\ benefits\ for\ team\ members|our\ capoeira\ voucher\ benefit\ for\ colleagues|our\ capoeira\ voucher\ benefits\ for\ colleagues|your\ capoeira\ voucher\ benefits\ for\ staff|your\ capoeira\ voucher\ benefit\ for\ employees|your\ capoeira\ voucher\ benefits\ for\ employees|your\ capoeira\ voucher\ benefit\ for\ all\ staff|your\ capoeira\ voucher\ benefits\ for\ all\ staff|your\ capoeira\ voucher\ benefit\ for\ all\ employees|your\ capoeira\ voucher\ benefits\ for\ all\ employees|your\ capoeira\ voucher\ benefit\ for\ team|your\ capoeira\ voucher\ benefits\ for\ team|your\ capoeira\ voucher\ benefit\ for\ volunteers|your\ capoeira\ voucher\ benefits\ for\ volunteers|your\ capoeira\ voucher\ benefit\ for\ workers|your\ capoeira\ voucher\ benefits\ for\ workers|your\ capoeira\ voucher\ benefit\ for\ everyone|your\ capoeira\ voucher\ benefits\ for\ everyone|your\ capoeira\ voucher\ benefit\ for\ team\ members|your\ capoeira\ voucher\ benefits\ for\ team\ members|your\ capoeira\ voucher\ benefit\ for\ colleagues|your\ capoeira\ voucher\ benefits\ for\ colleagues|capoeira\ voucher\ benefit\ for\ widows|capoeira\ voucher\ benefits\ for\ widows|capoeira\ voucher\ benefit\ for\ widowers|capoeira\ voucher\ benefits\ for\ widowers|capoeira\ voucher\ benefit\ for\ orphans|capoeira\ voucher\ benefits\ for\ orphans|capoeira\ voucher\ benefit\ for\ foster\ parents|capoeira\ voucher\ benefits\ for\ foster\ parents|capoeira\ voucher\ benefit\ for\ single\ parents|capoeira\ voucher\ benefits\ for\ single\ parents|capoeira\ voucher\ benefit\ for\ new\ parents|capoeira\ voucher\ benefits\ for\ new\ parents|capoeira\ voucher\ benefit\ for\ expecting\ mothers|capoeira\ voucher\ benefits\ for\ expecting\ mothers|capoeira\ voucher\ benefit\ for\ pregnant\ women|capoeira\ voucher\ benefits\ for\ pregnant\ women|capoeira\ voucher\ benefit\ helpline|capoeira\ voucher\ benefits\ helpline|capoeira\ voucher\ benefit\ hotline|capoeira\ voucher\ benefits\ hotline|capoeira\ voucher\ benefit\ center|capoeira\ voucher\ benefits\ center|capoeira\ voucher\ benefit\ centre|capoeira\ voucher\ benefits\ centre|capoeira\ voucher\ benefit\ office|capoeira\ voucher\ benefits\ office|capoeira\ voucher\ benefit\ desk|capoeira\ voucher\ benefits\ desk|capoeira\ voucher\ benefit\ line|capoeira\ voucher\ benefits\ line|capoeira\ voucher\ benefit\ \$3000|capoeira\ voucher\ benefits\ \$3000|capoeira\ voucher\ benefit\ worth\ \$3000|capoeira\ voucher\ benefits\ worth\ \$3000|capoeira\ voucher\ benefit\ up\ to\ \$3000|capoeira\ voucher\ benefits\ up\ to\ \$3000|capoeira\ voucher\ benefit\ \$525|capoeira\ voucher\ benefits\ \$525|capoeira\ voucher\ benefit\ \$575|capoeira\ voucher\ benefits\ \$575|capoeira\ voucher\ benefit\ twice\ a\ month|capoeira\ voucher\ benefits\ twice\ a\ month|capoeira\ voucher\ benefit\ twice\ a\ year|capoeira\ voucher\ benefits\ twice\ a\ year|capoeira\ voucher\ benefit\ once\ a\ month|capoeira\ voucher\ benefits\ once\ a\ month|capoeira\ voucher\ benefit\ once\ a\ year|capoeira\ voucher\ benefits\ once\ a\ year|capoeira\ voucher\ benefit\.\.|capoeira\ voucher\ benefits\.\.|free\ capoeira\-voucher\ benefit|free\ capoeira\-voucher\ benefits|includes\ capoeira\-voucher\ benefit|includes\ capoeira\-voucher\ benefits|with\ capoeira\-voucher\ benefit|with\ capoeira\-voucher\ benefits|our\ capoeira\-voucher\ benefit|our\ capoeira\-voucher\ benefits|your\ capoeira\-voucher\ benefit|your\ capoeira\-voucher\ benefits|a\ capoeira\-voucher\ benefits|the\ capoeira\-voucher\ benefit|monthly\ capoeira\-voucher\ benefit|monthly\ capoeira\-voucher\ benefits|annual\ capoeira\-voucher\ benefit|annual\ capoeira\-voucher\ benefits|generous\ capoeira\-voucher\ benefit|generous\ capoeira\-voucher\ benefits|paid\ capoeira\-voucher\ benefit|paid\ capoeira\-voucher\ benefits|capoeira\-voucher\ benefits\ for\ employees|capoeira\-voucher\ benefits\ for\ all\ staff|capoeira\-voucher\ benefits\ for\ all\ employees|capoeira\-voucher\ benefits\ for\ team|capoeira\-voucher\ benefit\ for\ volunteers|capoeira\-voucher\ benefits\ for\ volunteers|capoeira\-voucher\ benefit\ for\ workers|capoeira\-voucher\ benefits\ for\ workers|capoeira\-voucher\ benefit\ for\ everyone|capoeira\-voucher\ benefits\ for\ everyone|capoeira\-voucher\ benefit\ for\ team\ members|capoeira\-voucher\ benefits\ for\ team\ members|capoeira\-voucher\ benefit\ for\ colleagues|capoeira\-voucher\ benefits\ for\ colleagues|capoeira\-voucher\ benefit\ for\ contractors|capoeira\-voucher\ benefits\ for\ contractors|capoeira\-voucher\ benefit\ for\ interns|capoeira\-voucher\ benefits\ for\ interns|capoeira\-voucher\ benefit\ package|capoeira\-voucher\ benefits\ package|capoeira\-voucher\ benefit\ scheme|capoeira\-voucher\ benefits\ scheme|capoeira\-voucher\ benefit\ policy|capoeira\-voucher\ benefits\ policy|capoeira\-voucher\ benefit\ perk|capoeira\-voucher\ benefits\ perk|capoeira\-voucher\ benefit\ options|capoeira\-voucher\ benefits\ options|capoeira\ voucher\ benefit\ \$3500|capoeira\ voucher\ benefits\ \$3500|capoeira\ voucher\ benefit\ worth\ \$3500|capoeira\ voucher\ benefits\ worth\ \$3500|capoeira\ voucher\ benefit\ up\ to\ \$3500|capoeira\ voucher\ benefits\ up\ to\ \$3500|capoeira\ voucher\ benefit\ \$625|capoeira\ voucher\ benefits\ \$625|capoeira\ voucher\ benefit\ \$675|capoeira\ voucher\ benefits\ \$675|capoeira\ voucher\ benefit\ for\ stepparents|capoeira\ voucher\ benefits\ for\ stepparents|capoeira\ voucher\ benefit\ for\ stepmothers|capoeira\ voucher\ benefits\ for\ stepmothers|capoeira\ voucher\ benefit\ for\ stepfathers|capoeira\ voucher\ benefits\ for\ stepfathers|capoeira\ voucher\ benefit\ for\ godparents|capoeira\ voucher\ benefits\ for\ godparents|capoeira\ voucher\ benefit\ for\ godmothers|capoeira\ voucher\ benefits\ for\ godmothers|capoeira\ voucher\ benefit\ for\ godfathers|capoeira\ voucher\ benefits\ for\ godfathers|capoeira\ voucher\ benefit\ for\ boyfriends|capoeira\ voucher\ benefits\ for\ boyfriends|capoeira\ voucher\ benefit\ for\ girlfriends|capoeira\ voucher\ benefits\ for\ girlfriends|capoeira\ voucher\ benefit\ marketplace|capoeira\ voucher\ benefits\ marketplace|capoeira\ voucher\ benefit\ store|capoeira\ voucher\ benefits\ store|capoeira\ voucher\ benefit\ shop|capoeira\ voucher\ benefits\ shop|capoeira\ voucher\ benefit\ catalog|capoeira\ voucher\ benefits\ catalog|capoeira\ voucher\ benefit\ catalogue|capoeira\ voucher\ benefits\ catalogue|capoeira\ voucher\ benefit\ directory|capoeira\ voucher\ benefits\ directory|capoeira\ voucher\ benefit\ guide|capoeira\ voucher\ benefits\ guide|capoeira\ voucher\ benefit\ handbook|capoeira\ voucher\ benefits\ handbook|capoeira\ voucher\ benefit\ every\ other\ month|capoeira\ voucher\ benefits\ every\ other\ month|capoeira\ voucher\ benefit\ every\ other\ year|capoeira\ voucher\ benefits\ every\ other\ year|capoeira\ voucher\ benefit\ every\ other\ week|capoeira\ voucher\ benefits\ every\ other\ week|capoeira\ voucher\ benefit\ twice\ weekly|capoeira\ voucher\ benefits\ twice\ weekly|capoeira\ voucher\ benefit\ twice\ monthly|capoeira\ voucher\ benefits\ twice\ monthly|capoeira\ voucher\ benefit\ twice\ yearly|capoeira\ voucher\ benefits\ twice\ yearly|capoeira\ voucher\ benefit\ once\ weekly|capoeira\ voucher\ benefits\ once\ weekly|capoeira\ voucher\ benefits\.\.\.|"capoeira\ voucher\ benefit"|"capoeira\ voucher\ benefits"|'capoeira\ voucher\ benefit'|'capoeira\ voucher\ benefits'|“capoeira\ voucher\ benefit”|“capoeira\ voucher\ benefits”|‘capoeira\ voucher\ benefit’|‘capoeira\ voucher\ benefits’|\[capoeira\ voucher\ benefit\]|\[capoeira\ voucher\ benefits\]|\{capoeira\ voucher\ benefit\}|\{capoeira\ voucher\ benefits\}|«capoeira\ voucher\ benefit»|«capoeira\ voucher\ benefits»|\(capoeira\ voucher\ benefit|\(capoeira\ voucher\ benefits|\[capoeira\ voucher\ benefit|\[capoeira\ voucher\ benefits|capoeira​\ voucher\ benefit|capoeira​\ voucher\ benefits|capoeira\ voucher\ bene​fit|capoeira\ voucher\ bene​fits|capoeira‌\ voucher\ benefit|capoeira‌\ voucher\ benefits|capoeira\ voucher\ bene‌fit|capoeira\ voucher\ bene‌fits|capoeira‍\ voucher\ benefit|capoeira‍\ voucher\ benefits|capoeira\ voucher\ bene‍fit|capoeira\ voucher\ bene‍fits|capoeira­\ voucher\ benefit|capoeira­\ voucher\ benefits|capoeira\ voucher\ bene­fit|capoeira\ voucher\ bene­fits|capoeira⁠\ voucher\ benefit|capoeira⁠\ voucher\ benefits|capoeira\ voucher\ bene⁠fit|capoeira\ voucher\ bene⁠fits|capoeira﻿\ voucher\ benefit|capoeira﻿\ voucher\ benefits|capoeira\ voucher\ bene﻿fit|capoeira\ voucher\ bene﻿fits|capoeira\ voucher\ benefit\ \&\ perks|capoeira\ voucher\ benefits\ \&\ perks|capoeira\ voucher\ benefit\ \+\ perks|capoeira\ voucher\ benefits\ \+\ perks|capoeira\ voucher\ benefit\ \&\ benefits|capoeira\ voucher\ benefits\ \&\ benefits|capoeira\ voucher\ benefit\ \+\ benefits|capoeira\ voucher\ benefits\ \+\ benefits|capoeira\ voucher\ benefit\ \&\ extras|capoeira\ voucher\ benefits\ \&\ extras|capoeira\ voucher\ benefit\ \+\ extras|capoeira\ voucher\ benefits\ \+\ extras|plus\ capoeira\ voucher\ benefit|plus\ capoeira\ voucher\ benefits|plus\ capoeira\ voucher\ benefit\ program|plus\ capoeira\ voucher\ benefits\ program|also\ capoeira\ voucher\ benefit|also\ capoeira\ voucher\ benefits|also\ capoeira\ voucher\ benefit\ program|also\ capoeira\ voucher\ benefits\ program|our\ capoeira\ voucher\ benefit\ scheme|our\ capoeira\ voucher\ benefits\ scheme|our\ capoeira\ voucher\ benefit\ perk|our\ capoeira\ voucher\ benefits\ perk|your\ capoeira\ voucher\ benefits\ program|your\ capoeira\ voucher\ benefits\ plan|your\ capoeira\ voucher\ benefit\ package|your\ capoeira\ voucher\ benefits\ package|your\ capoeira\ voucher\ benefit\ scheme|your\ capoeira\ voucher\ benefits\ scheme|your\ capoeira\ voucher\ benefit\ perk|your\ capoeira\ voucher\ benefits\ perk|the\ capoeira\ voucher\ benefits\ program|the\ capoeira\ voucher\ benefits\ scheme|the\ capoeira\ voucher\ benefits\ perk|a\ capoeira\ voucher\ benefits\ scheme|a\ capoeira\ voucher\ benefits\ perk|free\ capoeira\ voucher\ benefit\ package|free\ capoeira\ voucher\ benefits\ package|free\ capoeira\ voucher\ benefit\ scheme|free\ capoeira\ voucher\ benefits\ scheme|free\ capoeira\ voucher\ benefit\ perk|free\ capoeira\ voucher\ benefits\ perk|staff\ capoeira\ voucher\ benefits\ program|staff\ capoeira\ voucher\ benefit\ plan|staff\ capoeira\ voucher\ benefits\ plan|staff\ capoeira\ voucher\ benefit\ package|staff\ capoeira\ voucher\ benefits\ package|staff\ capoeira\ voucher\ benefit\ scheme|staff\ capoeira\ voucher\ benefits\ scheme|staff\ capoeira\ voucher\ benefit\ perk|staff\ capoeira\ voucher\ benefits\ perk|employee\ capoeira\ voucher\ benefits\ plan|employee\ capoeira\ voucher\ benefit\ package|employee\ capoeira\ voucher\ benefits\ package|employee\ capoeira\ voucher\ benefit\ scheme|employee\ capoeira\ voucher\ benefits\ scheme|employee\ capoeira\ voucher\ benefit\ perk|employee\ capoeira\ voucher\ benefits\ perk|monthly\ capoeira\ voucher\ benefit\ scheme|monthly\ capoeira\ voucher\ benefits\ scheme|monthly\ capoeira\ voucher\ benefit\ perk|monthly\ capoeira\ voucher\ benefits\ perk|annual\ capoeira\ voucher\ benefits\ program|annual\ capoeira\ voucher\ benefits\ plan|annual\ capoeira\ voucher\ benefits\ package|annual\ capoeira\ voucher\ benefit\ scheme|annual\ capoeira\ voucher\ benefits\ scheme|annual\ capoeira\ voucher\ benefit\ perk|annual\ capoeira\ voucher\ benefits\ perk|generous\ capoeira\ voucher\ benefits\ plan|generous\ capoeira\ voucher\ benefits\ package|generous\ capoeira\ voucher\ benefit\ scheme|generous\ capoeira\ voucher\ benefits\ scheme|generous\ capoeira\ voucher\ benefit\ perk|generous\ capoeira\ voucher\ benefits\ perk|paid\ capoeira\ voucher\ benefit\ program|paid\ capoeira\ voucher\ benefits\ program|paid\ capoeira\ voucher\ benefit\ plan|paid\ capoeira\ voucher\ benefits\ plan|paid\ capoeira\ voucher\ benefit\ package|paid\ capoeira\ voucher\ benefits\ package|paid\ capoeira\ voucher\ benefit\ scheme|paid\ capoeira\ voucher\ benefits\ scheme|paid\ capoeira\ voucher\ benefit\ perk|paid\ capoeira\ voucher\ benefits\ perk|includes\ capoeira\ voucher\ benefit\ program|includes\ capoeira\ voucher\ benefits\ program|includes\ capoeira\ voucher\ benefit\ plan|includes\ capoeira\ voucher\ benefits\ plan|includes\ capoeira\ voucher\ benefit\ package|includes\ capoeira\ voucher\ benefits\ package|includes\ capoeira\ voucher\ benefit\ scheme|includes\ capoeira\ voucher\ benefits\ scheme|includes\ capoeira\ voucher\ benefit\ perk|includes\ capoeira\ voucher\ benefits\ perk|with\ capoeira\ voucher\ benefit\ program|with\ capoeira\ voucher\ benefits\ program|with\ capoeira\ voucher\ benefit\ plan|with\ capoeira\ voucher\ benefits\ plan|with\ capoeira\ voucher\ benefit\ package|with\ capoeira\ voucher\ benefits\ package|with\ capoeira\ voucher\ benefit\ scheme|with\ capoeira\ voucher\ benefits\ scheme|with\ capoeira\ voucher\ benefit\ perk|with\ capoeira\ voucher\ benefits\ perk|capoeira\ voucher\ benefit\ for\ fiances|capoeira\ voucher\ benefits\ for\ fiances|capoeira\ voucher\ benefit\ for\ fiancees|capoeira\ voucher\ benefits\ for\ fiancees|capoeira\ voucher\ benefit\ for\ roommates|capoeira\ voucher\ benefits\ for\ roommates|capoeira\ voucher\ benefit\ for\ housemates|capoeira\ voucher\ benefits\ for\ housemates|capoeira\ voucher\ benefit\ for\ neighbors|capoeira\ voucher\ benefits\ for\ neighbors|capoeira\ voucher\ benefit\ for\ neighbours|capoeira\ voucher\ benefits\ for\ neighbours|capoeira\ voucher\ benefit\ for\ guests|capoeira\ voucher\ benefits\ for\ guests|capoeira\ voucher\ benefit\ for\ visitors|capoeira\ voucher\ benefits\ for\ visitors|capoeira\ voucher\ benefit\ lounge|capoeira\ voucher\ benefits\ lounge|capoeira\ voucher\ benefit\ room|capoeira\ voucher\ benefits\ room|capoeira\ voucher\ benefit\ space|capoeira\ voucher\ benefits\ space|capoeira\ voucher\ benefit\ area|capoeira\ voucher\ benefits\ area|capoeira\ voucher\ benefit\ zone|capoeira\ voucher\ benefits\ zone|capoeira\ voucher\ benefit\ corner|capoeira\ voucher\ benefits\ corner|capoeira\ voucher\ benefit\ hub|capoeira\ voucher\ benefits\ hub|capoeira\ voucher\ benefit\ club|capoeira\ voucher\ benefits\ club|capoeira\ voucher\ benefit\ \$4000|capoeira\ voucher\ benefits\ \$4000|capoeira\ voucher\ benefit\ worth\ \$4000|capoeira\ voucher\ benefits\ worth\ \$4000|capoeira\ voucher\ benefit\ up\ to\ \$4000|capoeira\ voucher\ benefits\ up\ to\ \$4000|capoeira\ voucher\ benefit\ \$725|capoeira\ voucher\ benefits\ \$725|capoeira\ voucher\ benefit\ \$775|capoeira\ voucher\ benefits\ \$775|capoeira\ voucher\ benefit\ every\ fortnight|capoeira\ voucher\ benefits\ every\ fortnight|capoeira\ voucher\ benefit\ fortnightly|capoeira\ voucher\ benefits\ fortnightly|capoeira\ voucher\ benefit\ biweekly|capoeira\ voucher\ benefits\ biweekly|capoeira\ voucher\ benefit\ every\ two\ weeks|capoeira\ voucher\ benefits\ every\ two\ weeks|capoeira\ voucher\ benefit\ every\ two\ months|capoeira\ voucher\ benefits\ every\ two\ months|capoeira\ voucher\ benefit\~|capoeira\ voucher\ benefits\~|capoeira\ voucher\ benefit\*|capoeira\ voucher\ benefits\*|capoeira\ voucher\ benefit\ for\ landlords|capoeira\ voucher\ benefits\ for\ landlords|capoeira\ voucher\ benefit\ for\ landladies|capoeira\ voucher\ benefits\ for\ landladies|capoeira\ voucher\ benefit\ for\ tenants|capoeira\ voucher\ benefits\ for\ tenants|capoeira\ voucher\ benefit\ for\ renters|capoeira\ voucher\ benefits\ for\ renters|capoeira\ voucher\ benefit\ for\ homeowners|capoeira\ voucher\ benefits\ for\ homeowners|capoeira\ voucher\ benefit\ for\ residents|capoeira\ voucher\ benefits\ for\ residents|capoeira\ voucher\ benefit\ for\ occupants|capoeira\ voucher\ benefits\ for\ occupants|capoeira\ voucher\ benefit\ for\ dwellers|capoeira\ voucher\ benefits\ for\ dwellers|capoeira\ voucher\ benefit\ for\ lodgers|capoeira\ voucher\ benefits\ for\ lodgers|capoeira\ voucher\ benefit\ for\ boarders|capoeira\ voucher\ benefits\ for\ boarders|capoeira\ voucher\ benefit\ arena|capoeira\ voucher\ benefits\ arena|capoeira\ voucher\ benefit\ stadium|capoeira\ voucher\ benefits\ stadium|capoeira\ voucher\ benefit\ venue|capoeira\ voucher\ benefits\ venue|capoeira\ voucher\ benefit\ campus|capoeira\ voucher\ benefits\ campus|capoeira\ voucher\ benefit\ facility|capoeira\ voucher\ benefits\ facility|capoeira\ voucher\ benefit\ complex|capoeira\ voucher\ benefits\ complex|capoeira\ voucher\ benefit\ pavilion|capoeira\ voucher\ benefits\ pavilion|capoeira\ voucher\ benefit\ terrace|capoeira\ voucher\ benefits\ terrace|capoeira\ voucher\ benefit\ balcony|capoeira\ voucher\ benefits\ balcony|capoeira\ voucher\ benefit\ deck|capoeira\ voucher\ benefits\ deck|capoeira\ voucher\ benefit\ patio|capoeira\ voucher\ benefits\ patio|capoeira\ voucher\ benefit\ \$4500|capoeira\ voucher\ benefits\ \$4500|capoeira\ voucher\ benefit\ worth\ \$4500|capoeira\ voucher\ benefits\ worth\ \$4500|capoeira\ voucher\ benefit\ up\ to\ \$4500|capoeira\ voucher\ benefits\ up\ to\ \$4500|capoeira\ voucher\ benefit\ \$825|capoeira\ voucher\ benefits\ \$825|capoeira\ voucher\ benefit\ \$875|capoeira\ voucher\ benefits\ \$875|capoeira\ voucher\ benefit\ each\ quarter|capoeira\ voucher\ benefits\ each\ quarter|capoeira\ voucher\ benefit\ per\ quarter|capoeira\ voucher\ benefits\ per\ quarter|capoeira\ voucher\ benefit\ every\ semester|capoeira\ voucher\ benefits\ every\ semester|capoeira\ voucher\ benefit\ each\ semester|capoeira\ voucher\ benefits\ each\ semester|capoeira\ voucher\ benefit\ per\ semester|capoeira\ voucher\ benefits\ per\ semester|capoeira\ voucher\ benefit\ every\ trimester|capoeira\ voucher\ benefits\ every\ trimester|capoeira\ voucher\ benefit\^|capoeira\ voucher\ benefits\^|capoeira\ voucher\ benefit\#|capoeira\ voucher\ benefits\#|capoeira\ voucher\ benefit@|capoeira\ voucher\ benefits@|•capoeira\ voucher\ benefit|•capoeira\ voucher\ benefits|\*\ capoeira\ voucher\ benefit|\*\ capoeira\ voucher\ benefits|>\ capoeira\ voucher\ benefit|>\ capoeira\ voucher\ benefits|—\ capoeira\ voucher\ benefit|—\ capoeira\ voucher\ benefits|–\ capoeira\ voucher\ benefit|–\ capoeira\ voucher\ benefits|enjoy\ capoeira\ voucher\ benefit|enjoy\ capoeira\ voucher\ benefits|enjoy\ capoeira\ voucher\ benefit\ program|enjoy\ capoeira\ voucher\ benefits\ program|get\ capoeira\ voucher\ benefit|get\ capoeira\ voucher\ benefits|get\ capoeira\ voucher\ benefit\ program|get\ capoeira\ voucher\ benefits\ program|receive\ capoeira\ voucher\ benefit|receive\ capoeira\ voucher\ benefits|receive\ capoeira\ voucher\ benefit\ program|receive\ capoeira\ voucher\ benefits\ program|offering\ capoeira\ voucher\ benefit|offering\ capoeira\ voucher\ benefits|offering\ capoeira\ voucher\ benefit\ program|offering\ capoeira\ voucher\ benefits\ program|providing\ capoeira\ voucher\ benefit|providing\ capoeira\ voucher\ benefits|providing\ capoeira\ voucher\ benefit\ program|providing\ capoeira\ voucher\ benefits\ program|featuring\ capoeira\ voucher\ benefit|featuring\ capoeira\ voucher\ benefits|featuring\ capoeira\ voucher\ benefit\ program|featuring\ capoeira\ voucher\ benefits\ program|capoeira\ voucher\ benefit\ \&\ rewards|capoeira\ voucher\ benefits\ \&\ rewards|capoeira\ voucher\ benefit\ \+\ rewards|capoeira\ voucher\ benefits\ \+\ rewards|capoeira\ voucher\ benefit\ \&\ savings|capoeira\ voucher\ benefits\ \&\ savings|capoeira\ voucher\ benefit\ \+\ savings|capoeira\ voucher\ benefits\ \+\ savings|capoeira\ voucher\ benefit\ \&\ discounts|capoeira\ voucher\ benefits\ \&\ discounts|capoeira\ voucher\ benefit\ \+\ discounts|capoeira\ voucher\ benefits\ \+\ discounts|‹capoeira\ voucher\ benefit›|‹capoeira\ voucher\ benefits›|„capoeira\ voucher\ benefit“|„capoeira\ voucher\ benefits“|〈capoeira\ voucher\ benefit〉|〈capoeira\ voucher\ benefits〉|​capoeira\ voucher\ benefit|​capoeira\ voucher\ benefits|capoeira\ voucher\ benefit​|capoeira\ voucher\ benefits​|⁠capoeira\ voucher\ benefit|⁠capoeira\ voucher\ benefits|capoeira\ voucher\ benefit⁠|capoeira\ voucher\ benefits⁠|﻿capoeira\ voucher\ benefit|﻿capoeira\ voucher\ benefits|capoeira\ voucher\ benefit﻿|capoeira\ voucher\ benefits﻿|great\ capoeira\ voucher\ benefit|great\ capoeira\ voucher\ benefits|great\ capoeira\ voucher\ benefit\ program|discounted\ capoeira\ voucher\ benefit|discounted\ capoeira\ voucher\ benefits|discounted\ capoeira\ voucher\ benefit\ program|employer\-paid\ capoeira\ voucher\ benefit|employer\-paid\ capoeira\ voucher\ benefits|employer\-paid\ capoeira\ voucher\ benefit\ program|company\-paid\ capoeira\ voucher\ benefit|company\-paid\ capoeira\ voucher\ benefits|company\-paid\ capoeira\ voucher\ benefit\ program|exclusive\ capoeira\ voucher\ benefit|exclusive\ capoeira\ voucher\ benefits|exclusive\ capoeira\ voucher\ benefit\ program|premium\ capoeira\ voucher\ benefit|premium\ capoeira\ voucher\ benefits|premium\ capoeira\ voucher\ benefit\ program|capoeira\ voucher\ benefit\ after\ probation|capoeira\ voucher\ benefits\ after\ probation|capoeira\ voucher\ benefit\ for\ part\-time\ employees|capoeira\ voucher\ benefits\ for\ part\-time\ employees|capoeira\ voucher\ benefit\ for\ full\-time\ employees|capoeira\ voucher\ benefits\ for\ full\-time\ employees|capoeira\ voucher\ benefit\?\?|capoeira\ voucher\ benefits\?\?|capoeira\ voucher\ benefits!\?|capoeira\ voucher\ benefit\ for\ customers|capoeira\ voucher\ benefits\ for\ customers|capoeira\ voucher\ benefit\ for\ clients|capoeira\ voucher\ benefits\ for\ clients|capoeira\ voucher\ benefits\ for\ members|capoeira\ voucher\ benefit\ for\ subscribers|capoeira\ voucher\ benefits\ for\ subscribers|capoeira\ voucher\ benefit\ for\ patrons|capoeira\ voucher\ benefits\ for\ patrons|capoeira\ voucher\ benefit\ for\ shoppers|capoeira\ voucher\ benefits\ for\ shoppers|capoeira\ voucher\ benefit\ for\ buyers|capoeira\ voucher\ benefits\ for\ buyers|capoeira\ voucher\ benefit\ for\ users|capoeira\ voucher\ benefits\ for\ users|capoeira\ voucher\ benefit\ studio|capoeira\ voucher\ benefits\ studio|capoeira\ voucher\ benefit\ gymnasium|capoeira\ voucher\ benefits\ gymnasium|capoeira\ voucher\ benefit\ courtyard|capoeira\ voucher\ benefits\ courtyard|capoeira\ voucher\ benefit\ garden|capoeira\ voucher\ benefits\ garden|capoeira\ voucher\ benefit\ rooftop|capoeira\ voucher\ benefits\ rooftop|capoeira\ voucher\ benefit\ clubhouse|capoeira\ voucher\ benefits\ clubhouse|capoeira\ voucher\ benefit\ lodge|capoeira\ voucher\ benefits\ lodge|capoeira\ voucher\ benefit\ resort|capoeira\ voucher\ benefits\ resort|capoeira\ voucher\ benefit\ \$5000|capoeira\ voucher\ benefits\ \$5000|capoeira\ voucher\ benefit\ worth\ \$5000|capoeira\ voucher\ benefits\ worth\ \$5000|capoeira\ voucher\ benefit\ up\ to\ \$5000|capoeira\ voucher\ benefits\ up\ to\ \$5000|capoeira\ voucher\ benefit\ \$925|capoeira\ voucher\ benefits\ \$925|capoeira\ voucher\ benefit\ \$975|capoeira\ voucher\ benefits\ \$975|capoeira\ voucher\ benefit\ per\ annum|capoeira\ voucher\ benefits\ per\ annum|capoeira\ voucher\ benefit\ each\ trimester|capoeira\ voucher\ benefits\ each\ trimester|capoeira\ voucher\ benefit\ per\ trimester|capoeira\ voucher\ benefits\ per\ trimester|capoeira\ voucher\ benefit\ every\ academic\ year|capoeira\ voucher\ benefits\ every\ academic\ year|capoeira\ voucher\ benefit\ each\ academic\ year|capoeira\ voucher\ benefits\ each\ academic\ year|claim\ capoeira\ voucher\ benefit|claim\ capoeira\ voucher\ benefits|redeem\ capoeira\ voucher\ benefit|redeem\ capoeira\ voucher\ benefits|unlock\ capoeira\ voucher\ benefit|unlock\ capoeira\ voucher\ benefits|access\ capoeira\ voucher\ benefit|access\ capoeira\ voucher\ benefits|explore\ capoeira\ voucher\ benefit|explore\ capoeira\ voucher\ benefits|discover\ capoeira\ voucher\ benefit|discover\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ \&\ bonuses|capoeira\ voucher\ benefits\ \&\ bonuses|capoeira\ voucher\ benefit\ \+\ bonuses|capoeira\ voucher\ benefits\ \+\ bonuses|capoeira\ voucher\ benefit\ \&\ offers|capoeira\ voucher\ benefits\ \&\ offers|capoeira\ voucher\ benefit\ \+\ offers|capoeira\ voucher\ benefits\ \+\ offers|capoeira\ voucher\ benefit\ \&\ deals|capoeira\ voucher\ benefits\ \&\ deals|capoeira\ voucher\ benefit\ \+\ deals|capoeira\ voucher\ benefits\ \+\ deals|《capoeira\ voucher\ benefit》|《capoeira\ voucher\ benefits》|「capoeira\ voucher\ benefit」|「capoeira\ voucher\ benefits」|【capoeira\ voucher\ benefit】|【capoeira\ voucher\ benefits】|capoeira\ voucher\ benefit%|capoeira\ voucher\ benefits%|amazing\ capoeira\ voucher\ benefit|amazing\ capoeira\ voucher\ benefits|amazing\ capoeira\ voucher\ benefit\ program|wonderful\ capoeira\ voucher\ benefit|wonderful\ capoeira\ voucher\ benefits|wonderful\ capoeira\ voucher\ benefit\ program|outstanding\ capoeira\ voucher\ benefit|outstanding\ capoeira\ voucher\ benefits|outstanding\ capoeira\ voucher\ benefit\ program|exceptional\ capoeira\ voucher\ benefit|exceptional\ capoeira\ voucher\ benefits|exceptional\ capoeira\ voucher\ benefit\ program|special\ capoeira\ voucher\ benefit|special\ capoeira\ voucher\ benefits|special\ capoeira\ voucher\ benefit\ program|unique\ capoeira\ voucher\ benefit|unique\ capoeira\ voucher\ benefits|unique\ capoeira\ voucher\ benefit\ program|\$200\ capoeira\ voucher\ benefit|\$200\ capoeira\ voucher\ benefits|\$500\ capoeira\ voucher\ benefit|\$500\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ up\ to\ \$500|capoeira\ voucher\ benefits\ up\ to\ \$500|capoeira\ voucher\ benefit\ on\ fridays|capoeira\ voucher\ benefits\ on\ fridays|capoeira\ voucher\ benefit\ on\ weekends|capoeira\ voucher\ benefits\ on\ weekends|capoeira\ voucher\ benefit\ every\ friday|capoeira\ voucher\ benefit\ each\ friday|capoeira\ voucher\ benefit\ for\ athletes|capoeira\ voucher\ benefits\ for\ athletes|capoeira\ voucher\ benefit\ for\ players|capoeira\ voucher\ benefits\ for\ players|capoeira\ voucher\ benefit\ for\ coaches|capoeira\ voucher\ benefits\ for\ coaches|capoeira\ voucher\ benefit\ for\ referees|capoeira\ voucher\ benefits\ for\ referees|capoeira\ voucher\ benefit\ for\ spectators|capoeira\ voucher\ benefits\ for\ spectators|capoeira\ voucher\ benefit\ for\ fans|capoeira\ voucher\ benefits\ for\ fans|capoeira\ voucher\ benefit\ for\ supporters|capoeira\ voucher\ benefits\ for\ supporters|capoeira\ voucher\ benefit\ field|capoeira\ voucher\ benefits\ field|capoeira\ voucher\ benefit\ court|capoeira\ voucher\ benefits\ court|capoeira\ voucher\ benefit\ pitch|capoeira\ voucher\ benefits\ pitch|capoeira\ voucher\ benefit\ rink|capoeira\ voucher\ benefits\ rink|capoeira\ voucher\ benefit\ pool|capoeira\ voucher\ benefits\ pool|capoeira\ voucher\ benefit\ track|capoeira\ voucher\ benefits\ track|capoeira\ voucher\ benefit\ trail|capoeira\ voucher\ benefits\ trail|capoeira\ voucher\ benefit\ beach|capoeira\ voucher\ benefits\ beach|capoeira\ voucher\ benefit\ \$5500|capoeira\ voucher\ benefits\ \$5500|capoeira\ voucher\ benefit\ worth\ \$5500|capoeira\ voucher\ benefits\ worth\ \$5500|capoeira\ voucher\ benefit\ up\ to\ \$5500|capoeira\ voucher\ benefits\ up\ to\ \$5500|capoeira\ voucher\ benefit\ \$1025|capoeira\ voucher\ benefits\ \$1025|capoeira\ voucher\ benefit\ \$1075|capoeira\ voucher\ benefits\ \$1075|capoeira\ voucher\ benefit\ each\ season|capoeira\ voucher\ benefits\ each\ season|capoeira\ voucher\ benefit\ per\ season|capoeira\ voucher\ benefits\ per\ season|capoeira\ voucher\ benefit\ every\ term|capoeira\ voucher\ benefits\ every\ term|capoeira\ voucher\ benefit\ each\ term|capoeira\ voucher\ benefits\ each\ term|capoeira\ voucher\ benefit\ per\ term|capoeira\ voucher\ benefits\ per\ term|join\ capoeira\ voucher\ benefit|join\ capoeira\ voucher\ benefits|try\ capoeira\ voucher\ benefit|try\ capoeira\ voucher\ benefits|book\ capoeira\ voucher\ benefit|book\ capoeira\ voucher\ benefits|reserve\ capoeira\ voucher\ benefit|reserve\ capoeira\ voucher\ benefits|schedule\ capoeira\ voucher\ benefit|schedule\ capoeira\ voucher\ benefits|attend\ capoeira\ voucher\ benefit|attend\ capoeira\ voucher\ benefits|capoeira\ voucher\ benefit\ \&\ prizes|capoeira\ voucher\ benefits\ \&\ prizes|capoeira\ voucher\ benefit\ \+\ prizes|capoeira\ voucher\ benefits\ \+\ prizes|capoeira\ voucher\ benefit\ \&\ gifts|capoeira\ voucher\ benefits\ \&\ gifts|capoeira\ voucher\ benefit\ \+\ gifts|capoeira\ voucher\ benefits\ \+\ gifts|capoeira\ voucher\ benefit\ \&\ treats|capoeira\ voucher\ benefits\ \&\ treats|capoeira\ voucher\ benefit\ \+\ treats|capoeira\ voucher\ benefits\ \+\ treats|〔capoeira\ voucher\ benefit〕|〔capoeira\ voucher\ benefits〕|『capoeira\ voucher\ benefit』|『capoeira\ voucher\ benefits』|capoeira\ voucher\ benefit_|capoeira\ voucher\ benefits_|capoeira\ voucher\ benefit>|capoeira\ voucher\ benefits>)[.!)]?$/.test(x));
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
