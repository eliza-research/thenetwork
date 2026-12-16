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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sarabande\ credit\ benefit|sarabande\ credit\ benefit\ program|sarabande\ credit\ provided\ benefit|sarabande\ credit\ allowance\ benefit|sarabande\ credit\ stipend\ benefit|sarabande\ credit\ coverage\ benefit|sarabande\ credit\ perk\ benefit\ program|sarabande\ credit\ access\ benefit\ program|sarabande\ credit\ benefit\ provided|employee\ sarabande\ credit\ benefit|sarabande\ credit\ benefits|sarabande\ credit\ benefit\ included|sarabande\ credit\ benefit\ package|includes\ sarabande\ credit\ benefit|free\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\-program|sarabande\-credit\ benefit\-program|sarabande\ credit\ benefit\ plan|sarabande\ credit\ benefit\ offered|sarabande\ credit\ benefits\ program|sarabande\ credit\-benefit|sarabande\-credit\ benefit|sarabande\-credit\-benefit|sarabande\ credit\-benefit\ program|sarabande\ credit\ benefits\ package|employee\ sarabande\ credit\ benefits|sarabande\ credit\ benefits\ included|sarabande\-credit\ benefits|sarabande\ credit\ benefits\ plan|sarabande\ credit\ benefits\ offered|includes\ sarabande\ credit\ benefits|free\ sarabande\ credit\ benefits|a\ sarabande\ credit\ benefit|the\ sarabande\ credit\ benefit|\(sarabande\ credit\ benefit\)|sarabande\ credit\ benefit\?|sarabande\ credit\ benefit:|sarabande–credit\ benefit|a\ sarabande\ credit\ benefits|the\ sarabande\ credit\ benefits|free\ sarabande\ credit\ benefits\ program|free\ sarabande\ credit\ benefit\ program|sarabande\ credit\ benefit\ available|sarabande\ credit\ benefits\ available|our\ sarabande\ credit\ benefit|with\ sarabande\ credit\ benefit|sarabande\ credit–benefit|sarabande\ credit\ benefit\ for\ employees|sarabande\ credit\ benefits\ for\ employees|sarabande\ credit\ benefit\ for\ staff|sarabande\ credit\ benefits\ for\ staff|sarabande\ credit\ benefit\ for\ all\ staff|sarabande\ credit\ benefits\ for\ all\ staff|sarabande—credit\ benefit|sarabande\ credit—benefit|sarabande—credit\ benefits|sarabande\ credit—benefits|sarabande–credit\ benefits|sarabande\ credit–benefits|sarabande\ credit\-benefits|sarabande\-credit\-benefits|sarabande\ credit\-benefits\ program|sarabande\-credit\ benefits\ program|sarabande\ credit\ benefit\ for\ all\ employees|sarabande\ credit\ benefits\ for\ all\ employees|sarabande\-credit\ benefit\ program|sarabande\-credit\ benefit\ plan|sarabande\-credit\ benefits\ plan|sarabande\ credit\ benefit\ programs|sarabande\ credit\ benefits\ programs|sarabande\ credit\ benefits\-program|sarabande–credit\ benefit\ program|sarabande—credit\ benefit\ program|a\ sarabande\ credit\ benefit\ program|the\ sarabande\ credit\ benefit\ program|a\ sarabande\ credit\ benefits\ program|sarabande–credit–benefit|sarabande–credit–benefits|sarabande—credit—benefit|sarabande\ credit\ benefit\ for\ team|sarabande\ credit\ benefits\ for\ team|sarabande\ credit\ benefit\ for\ the\ team|sarabande\ credit\ benefits\ for\ the\ team|including\ sarabande\ credit\ benefit|including\ sarabande\ credit\ benefits|includes\ a\ sarabande\ credit\ benefit|includes\ the\ sarabande\ credit\ benefit|including\ a\ sarabande\ credit\ benefit|including\ the\ sarabande\ credit\ benefit|your\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\ packages|sarabande\ credit\ benefit\ plans|sarabande\ credit\ benefits\ packages|sarabande\ credit\ benefits\ plans|sarabande\ credit\ benefit\ for\ everyone|sarabande\ credit\ benefits\ for\ everyone|sarabande\ credit\ benefit\ for\ members|sarabande\ credit\ benefit\ for\ workers|sarabande—credit—benefits|sarabande\ credit\ benefit\ for\ colleagues|sarabande\ credit\ benefits\ for\ colleagues|sarabande\ credit\ benefit\ for\ teammates|sarabande\ credit\ benefits\ for\ teammates|sarabande\ credit\ benefits\ for\ workers|sarabande\ credit\ benefit\ for\ all\ workers|sarabande\ credit\ benefit\ for\ personnel|sarabande\ credit\ benefits\ for\ personnel|sarabande\ credit\ benefit\ for\ all\ members|sarabande\ credit\ benefit\ program\ for\ employees|sarabande\ credit\ benefits\ program\ for\ employees|sarabande\ credit\ benefit\ plan\ for\ staff|sarabande\ credit\ benefits\ plan\ for\ staff|sarabande\ credit\ benefit\ program\ for\ staff|sarabande\ credit\ benefit\ plan\ for\ employees|sarabande\ credit\ benefits\ program\ for\ staff|sarabande\ credit\ benefits\ plan\ for\ employees|sarabande\ credit\ benefit\ for\ our\ staff|sarabande\ credit\ benefits\ for\ our\ staff|sarabande\ credit\ benefit\ for\ our\ team|sarabande\ credit\ benefits\ for\ our\ team|sarabande\ credit\ benefit\ for\ our\ employees|employee\ sarabande\ credit\ benefit\ program|employee\ sarabande\ credit\ benefits\ program|employee\ sarabande\ credit\ benefit\ plan|employees\ sarabande\ credit\ benefit\ program|staff\ sarabande\ credit\ benefit\ program|monthly\ sarabande\ credit\ benefit|monthly\ sarabande\ credit\ benefits|monthly\ sarabande\ credit\ benefit\ program|monthly\ sarabande\ credit\ benefits\ program|monthly\ sarabande\ credit\ benefit\ plan|monthly\ sarabande\ credit\ benefits\ plan|free\ sarabande\ credit\ benefit\ plan|free\ sarabande\ credit\ benefits\ plan|sarabande\ credit\ benefit\ plan\ provided|sarabande\ credit\ benefits\ plan\ provided|sarabande\ credit\ benefit\ program\ provided|sarabande\ credit\ benefit\ package\ provided|our\ sarabande\ credit\ benefits|sarabande\-credit\ benefit\ for\ staff|sarabande\-credit\ benefits\ for\ staff|sarabande\-credit\ benefit\ for\ employees|sarabande\-credit\ benefit\ for\ team|sarabande\-credit\ benefit\ for\ all\ employees|sarabande\-credit\ benefit\ for\ all\ staff|sarabande\ credit\ benefit\ for\ contractors|sarabande\ credit\ benefits\ for\ contractors|sarabande\ credit\ benefit\ scheme|sarabande\ credit\ benefits\ scheme|a\ sarabande\-credit\-benefit|a\ sarabande\-credit\ benefit|a\ sarabande\ credit\-benefit|the\ sarabande\-credit\-benefit|the\ sarabande\-credit\ benefits|the\ sarabande\ credit\-benefits|the\ sarabande\-credit\-benefits|sarabande\-credit\ benefits\ programs|sarabande\-credit\-benefits\ programs|sarabande\ credit\-benefits\ programs|annual\ sarabande\ credit\ benefit|annual\ sarabande\ credit\ benefits|annual\ sarabande\ credit\ benefit\ program|annual\ sarabande\ credit\ benefit\ plan|sarabande\ credit\ benefit\ for\ interns|sarabande\ credit\ benefits\ for\ interns|sarabande\ credit\ benefit\ program\ for\ interns|generous\ sarabande\ credit\ benefit|generous\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ for\ you|sarabande\ credit\ benefits\ for\ you|with\ a\ sarabande\ credit\ benefit|with\ a\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ program\ for\ team|sarabande\ credit\ benefits\ program\ for\ team|sarabande\ credit\ benefit\ plan\ for\ team|sarabande\ credit\ benefits\ plan\ for\ team|sarabande\ credit\ benefit\ program\ for\ the\ team|sarabande\ credit\ benefit\ plan\ for\ the\ team|sarabande\ credit\ benefit\ program\ for\ our\ team|sarabande\ credit\ benefit\ plan\ for\ our\ team|sarabande\ credit\ benefit\ package\ for\ team|sarabande\ credit\ benefits\ package\ for\ team|sarabande\ credit\ benefit\ programs\ for\ team|sarabande\ credit\ benefit\ plans\ for\ team|sarabande\ credit\ benefit\ for\ new\ hires|sarabande\ credit\ benefits\ for\ new\ hires|sarabande\ credit\ benefit\ program\ for\ new\ hires|quarterly\ sarabande\ credit\ benefit|quarterly\ sarabande\ credit\ benefits|quarterly\ sarabande\ credit\ benefit\ program|quarterly\ sarabande\ credit\ benefit\ plan|sarabande\ credits\ benefit|sarabande\ credits\ benefits|sarabande\ credit\ benefit\ monthly|sarabande\ credit\ benefits\ monthly|wellness\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\.\.\.|sarabande\ credit\ benefit\ program\ for\ all\ employees|sarabande\ credit\ benefit\ plan\ for\ all\ staff|sarabande\ credit\ benefit\ package\ for\ employees|sarabande\ credit\ benefit\ program\ for\ contractors|sarabande\ credit\ benefit\ scheme\ for\ employees|sarabande\ credit\ benefit\ for\ all\ team\ members|sarabande\ credit\ benefit\ available\ for\ employees|sarabande\ credit\ benefit\ included\ for\ staff|sarabande\ credit\ benefit\ stipend|sarabande\ credit\ benefit\ of\ \$100|sarabande\ credit\ benefits\ program\ for\ all\ employees|sarabande\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ sarabande\ credit\ benefit|free\ monthly\ sarabande\ credit\ benefits|monthly\ free\ sarabande\ credit\ benefit|free\ weekly\ sarabande\ credit\ benefit|free\ annual\ sarabande\ credit\ benefit|free\ quarterly\ sarabande\ credit\ benefit|weekly\ sarabande\ credit\ benefit|weekly\ sarabande\ credit\ benefits|daily\ sarabande\ credit\ benefit|daily\ sarabande\ credit\ benefits|generous\ sarabande\ credit\ benefit\ program|generous\ sarabande\ credit\ benefits\ program|generous\ sarabande\ credit\ benefit\ plan|generous\ sarabande\ credit\ benefit\ package|monthly\ sarabande\ credit\ benefit\ package|monthly\ sarabande\ credit\ benefits\ package|annual\ sarabande\ credit\ benefit\ package|quarterly\ sarabande\ credit\ benefit\ package|weekly\ sarabande\ credit\ benefit\ package|monthly\ sarabande\ credit\ stipend\ benefit|sarabande\ credit\ benefit\ entitlement|sarabande\ credit\ benefits\ entitlement|sarabande\ credit\ benefit\ offer|sarabande\ credit\ benefits\ offer|sarabande\ credit\ benefit\ perk|sarabande\ credit\ benefits\ perk|sarabande\ credit\ benefit\ available\ for\ staff|sarabande\ credit\ benefit\ \(included\)|sarabande\ credit\ benefits\ \(included\)|free\ sarabande\ credit\ benefit\ for\ staff|free\ sarabande\ credit\ benefits\ for\ staff|free\ sarabande\ credit\ benefit\ for\ employees|free\ sarabande\ credit\ benefits\ for\ employees|free\ sarabande\ credit\ benefit\ for\ team|free\ sarabande\ credit\ benefit\ for\ all\ staff|free\ sarabande\ credit\ benefit\ for\ our\ staff|free\ sarabande\ credit\ benefit\ for\ our\ team|our\ sarabande\ credit\ benefit\ program|our\ sarabande\ credit\ benefits\ program|our\ sarabande\ credit\ benefit\ plan|our\ sarabande\ credit\ benefits\ plan|our\ sarabande\ credit\ benefit\ package|our\ sarabande\ credit\ benefits\ package|your\ sarabande\ credit\ benefit\ program|your\ sarabande\ credit\ benefit\ plan|sarabande\ credit\ benefit\ for\ remote\ staff|sarabande\ credit\ benefits\ for\ remote\ staff|sarabande\ credit\ benefit\ for\ remote\ employees|sarabande\ credit\ benefits\ for\ remote\ employees|sarabande\ credit\ benefit\ for\ remote\ team|sarabande\ credit\ benefit\ for\ remote\ workers|sarabande\ credit\ benefit\ for\ remote\ team\ members|remote\ sarabande\ credit\ benefit|remote\ sarabande\ credit\ benefits|remote\ sarabande\ credit\ benefit\ program|sarabande\ credit\ benefit\ for\ hybrid\ staff|sarabande\ credit\ benefit\ for\ hybrid\ employees|hybrid\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\ for\ on\-site\ staff|staff\ sarabande\ credit\ benefit|staff\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ schemes|sarabande\ credit\ benefits\ schemes|sarabande\ credit\ benefit\ of\ \$50|sarabande\ credit\ benefits\ of\ \$50|sarabande\ credit\ benefit\ of\ \$25|sarabande\ credit\ benefit\ of\ \$200|monthly\ free\ sarabande\ credit\ benefits|free\ monthly\ sarabande\ credit\ benefit\ program|with\ sarabande\ credit\ benefits|with\ the\ sarabande\ credit\ benefit|with\ the\ sarabande\ credit\ benefits|our\ sarabande\ credit\ benefit\ for\ staff|our\ sarabande\ credit\ benefits\ for\ staff|our\ sarabande\ credit\ benefit\ for\ employees|our\ sarabande\ credit\ benefit\ for\ team|your\ sarabande\ credit\ benefit\ for\ staff|sarabande\ credit\ benefits\ provided|sarabande\ credit\ benefit\ provided\ for\ staff|weekly\ sarabande\ credit\ benefit\ program|weekly\ sarabande\ credit\ benefits\ program|weekly\ sarabande\ credit\ benefit\ plan|daily\ sarabande\ credit\ benefit\ program|sarabande\ credit\ benefit\ for\ part\-timers|sarabande\ credit\ benefits\ for\ part\-timers|sarabande\ credit\ benefit\ for\ part\-time\ staff|sarabande\ credit\ benefit\ for\ full\-time\ staff|complimentary\ sarabande\ credit\ benefit|complimentary\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ for\ vendors|sarabande\ credit\ benefits\ for\ vendors|sarabande\ credit\ benefit\ onsite|sarabande\ credit\ benefits\ onsite|sarabande\ credit\ benefit\ on\-site|sarabande\ credit\ benefit\ for\ seasonal\ staff|sarabande\ credit\ benefits\ for\ seasonal\ staff|sarabande\ credit\ benefit\ for\ temporary\ staff|sarabande\ credit\ benefits\ for\ temporary\ staff|sarabande\ credit\ benefit\ for\ contract\ staff|sarabande\ credit\ benefits\ for\ contract\ staff|sarabande\ credit\ benefits\ for\ on\-site\ staff|sarabande\ credit\ benefits\ for\ on\-site\ employees|sarabande\ credit\ benefits\ for\ hybrid\ staff|sarabande\ credit\ benefits\ for\ hybrid\ employees|sarabande\ credit\ benefit\ for\ hybrid\ team|sarabande\ credit\ benefits\ for\ hybrid\ team|sarabande\ credit\ benefits\ for\ remote\ workers|sarabande\ credit\ benefit\ for\ on\-site\ team|sarabande\ credit\ benefits\ for\ on\-site\ team|sarabande\ credit\ benefit\ for\ on\-site\ workers|sarabande\ credit\ benefits\ for\ on\-site\ workers|sarabande\ credit\ benefit\ included\ for\ everyone|sarabande\ credit\ benefits\ included\ for\ everyone|sarabande\ credit\ benefit\ \(free\)|sarabande\ credit\ benefits\ \(free\)|sarabande\ credit\ benefit\ for\ seasonal\ employees|sarabande\ credit\ benefit\ for\ temporary\ employees|seasonal\ sarabande\ credit\ benefit|temporary\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\ for\ seasonal\ workers|sarabande\ credit\ benefits\ for\ seasonal\ workers|sarabande\ credit\ benefit\ for\ contract\ workers|sarabande\ credit\ benefits\ for\ contract\ workers|sarabande\ credit\ benefit\ for\ hybrid\ workers|sarabande\ credit\ benefits\ for\ hybrid\ workers|sarabande\ credit\ benefits\ for\ all\ workers|sarabande\ credit\ benefit\ options|sarabande\ credit\ benefits\ options|sarabande\ credit\ benefit\ option|sarabande\ credit\ benefit\ for\ volunteers|sarabande\ credit\ benefits\ for\ volunteers|sarabande\ credit\ benefits\?|sarabande\ credit\ benefits:|sarabande\ credit\ benefits\.|sarabande\ credit\ benefits!|sarabande\ credit\ benefits\)|sarabande\ credit\ benefit\ included\ for\ all|employees\ sarabande\ credit\ benefit|employees\ sarabande\ credit\ benefits|a\ sarabande\ credit\ benefit\ for\ employees|a\ sarabande\ credit\ benefit\ for\ staff|the\ sarabande\ credit\ benefit\ for\ employees|the\ sarabande\ credit\ benefit\ for\ staff|sarabande\ credit\ benefit\ for\ the\ whole\ team|sarabande\ credit\ benefits\ for\ the\ whole\ team|sarabande\ credit\ benefit\ for\ everybody|sarabande\ credit\ benefits\ for\ everybody|paid\ sarabande\ credit\ benefit|paid\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ reimbursement|sarabande\ credit\ benefits\ reimbursement|sarabande\ credit\ benefit\ for\ new\ staff|sarabande\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ sarabande\ credit\ benefit|includes\ generous\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\ for\ new\ employees|sarabande\ credit\ benefits\ for\ new\ employees|sarabande\ credit\ benefit\ for\ all|sarabande\ credit\ benefits\ for\ all|sarabande\ credit\ benefit\ for\ the\ staff|sarabande\ credit\ benefits\ for\ the\ staff|sarabande\ credit\ benefit\ for\ the\ employees|sarabande\ credit\ benefits\ for\ the\ employees|sarabande\ credit\ benefit\ for\ people|sarabande\ credit\ benefits\ for\ people|sarabande\ credit\ benefit\ for\ the\ office|sarabande\ credit\ benefits\ for\ the\ office|offers\ sarabande\ credit\ benefit|offers\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ at\ no\ cost|sarabande\ credit\ benefits\ at\ no\ cost|sarabande\ credit\ benefit\ annually|sarabande\ credit\ benefits\ annually|sarabande\ credit\ benefit\ yearly|sarabande\ credit\ benefits\ yearly|sarabande\ credit\ benefit\ for\ staff\ members|sarabande\ credit\ benefits\ for\ staff\ members|sarabande\ credit\ benefit\ of\ \$75|sarabande\ credit\ benefit\ of\ \$150|sarabande\ credit\ benefit\ of\ \$1000|yearly\ sarabande\ credit\ benefit|yearly\ sarabande\ credit\ benefits|we\ offer\ a\ sarabande\ credit\ benefit|we\ offer\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\ applies|sarabande\ credit\ benefits\ apply|sarabande\ credit\ benefit\ eligibility|sarabande\ credit\ benefits\ eligibility|sarabande\ credit\ benefit\ for\ freelancers|sarabande\ credit\ benefits\ for\ freelancers|sarabande\ credit\ benefit\ for\ gig\ workers|sarabande\ credit\ benefit\ for\ shift\ workers|sarabande\ credit\ benefit\ for\ night\ staff|sarabande\ credit\ benefit\ for\ weekend\ staff|sarabande\ credit\ benefit\ for\ hourly\ staff|sarabande\ credit\ benefit\ for\ managers|sarabande\ credit\ benefit\ for\ directors|sarabande\ credit\ benefit\ for\ drivers|sarabande\ credit\ benefit\ for\ nurses|sarabande\ credit\ benefit\ for\ trainees|sarabande\ credit\ benefit\ for\ part\-time\ workers|sarabande\ credit\ benefits\ for\ part\-time\ workers|sarabande\ credit\ benefit\ for\ full\-time\ workers|sarabande\ credit\ benefits\ for\ full\-time\ workers|sarabande\ credit\ benefit\ for\ our\ contractors|sarabande\ credit\ benefits\ for\ our\ contractors|sarabande\ credit\ benefit\ of\ \$250|sarabande\ credit\ benefit\ of\ \$300|sarabande\ credit\ benefit\ worth\ \$100|sarabande\ credit\ benefit\ worth\ \$500|sarabande\ credit\ benefit\ up\ to\ \$100|sarabande\ credit\ benefits\ up\ to\ \$100|sarabande\ credit\ benefit\ \(monthly\)|sarabande\ credit\ benefits\ \(monthly\)|sarabande\ credit\ benefit\ \(remote\)|sarabande\ credit\ benefit\ \(for\ employees\)|sarabande\ credit\ benefit\ subsidy|sarabande\ credit\ benefit\ discount|sarabande\ credit\ benefit\ voucher|subsidized\ sarabande\ credit\ benefit|subsidized\ sarabande\ credit\ benefits|company\ sarabande\ credit\ benefit|company\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ –\ program|sarabande\ credit\ benefit\ –\ included|sarabande\ credit\ benefit!!|sarabande\ credit\ benefits!!|sarabande\ credit\ benefit!\?|sarabande\ credit\ benefit\ for\ students|sarabande\ credit\ benefits\ for\ students|sarabande\ credit\ benefit\ for\ learners|sarabande\ credit\ benefits\ for\ learners|sarabande\ credit\ benefit\ for\ pupils|sarabande\ credit\ benefit\ for\ teachers|sarabande\ credit\ benefit\ for\ parents|sarabande\ credit\ benefit\ for\ graduates|sarabande\ credit\ benefit\ for\ alumni|sarabande\ credit\ benefit\ for\ a\ student|student\ sarabande\ credit\ benefit|student\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ credit|sarabande\ credit\ benefits\ credit|sarabande\ credit\ benefit\ credits|sarabande\ credit\ benefit\ worth\ \$250|sarabande\ credit\ benefits\ worth\ \$250|sarabande\ credit\ benefit\ worth\ \$50|sarabande\ credit\ benefit\ worth\ \$200|sarabande\ credit\ benefit\ worth\ \$75|sarabande\ credit\ benefit\ worth\ \$150|sarabande\ credit\ benefit\ of\ \$500|sarabande\ credit\ benefits\ of\ \$500|sarabande\ credit\ benefit\ up\ to\ \$250|sarabande\ credit\ benefits\ up\ to\ \$250|sarabande\ credit\ benefit\ allowance|sarabande\ credit\ benefits\ allowance|sarabande\ credit\ benefit\ cashback|sarabande\ credit\ benefit\ rebate|sarabande\ credit\ benefit\ refund|sarabande\ credit\ benefit\-programs|sarabande\ credit\ benefits\-programs|sarabande\ credit\ benefit\-plans|sarabande\ credit\ benefit\-packages|sarabande\ credit\ benefit–program|sarabande\ credit\ benefit–programs|sarabande\ credit\ benefit–plan|sarabande\ credit\ benefit–plans|sarabande\ credit\ benefit–package|sarabande\ credit\ benefit–packages|sarabande\ credit\ benefits–program|sarabande\ credit\ benefits–programs|sarabande\ credit\ benefit—program|sarabande\ credit\ benefit—programs|sarabande\ credit\ benefit—plan|sarabande\ credit\ benefit—package|sarabande\ credit\ benefit\ \(staff\)|sarabande\ credit\ benefits\ \(staff\)|sarabande\ credit\ benefit\ \(employees\)|sarabande\ credit\ benefit\ \(team\)|sarabande\ credit\ benefit\ \(all\ staff\)|sarabande\ credit\ benefit\ \(everyone\)|sarabande\ credit\ benefit\ \(for\ staff\)|no\ sarabande\ credit\ benefit|no\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ policy|sarabande\ credit\ benefits\ policy|sarabande\ credit\ benefit\ policies|sarabande\ credit\ benefits–plan|sarabande\ credit\ benefits–plans|sarabande\ credit\ benefits–package|sarabande\ credit\ benefits–packages|sarabande\ credit\ benefits—program|sarabande\ credit\ benefits—programs|sarabande\ credit\ benefits—plan|sarabande\ credit\ benefits—plans|sarabande\ credit\ benefits—package|sarabande\ credit\ benefits—packages|sarabande\ credit\ benefit—plans|sarabande\ credit\ benefit—packages|sarabande\ credit\ benefit\-perk|sarabande\ credit\ benefit\-perks|sarabande\ credit\ benefits\-perk|sarabande\ credit\ benefit\-scheme|sarabande\ credit\ benefit\-schemes|sarabande\ credit\ benefit\-option|sarabande\ credit\ benefit\-options|sarabande\ credit\ benefit\-policy|sarabande\ credit\ benefit\-policies|sarabande\ credit\ benefit\-entitlement|sarabande\ credit\ benefit\-reimbursement|sarabande\ credit\ benefit\-stipend|sarabande\ credit\ benefit\-allowance|a\ sarabande\ credit\ benefit\ plan|a\ sarabande\ credit\ benefit\ plans|a\ sarabande\ credit\ benefit\ package|a\ sarabande\ credit\ benefit\ packages|a\ sarabande\ credit\ benefits\ plan|a\ sarabande\ credit\ benefits\ package|a\ sarabande\ credit\ benefit\ perk|a\ sarabande\ credit\ benefit\ scheme|a\ sarabande\ credit\ benefit\ policy|the\ sarabande\ credit\ benefit\ plan|the\ sarabande\ credit\ benefit\ package|the\ sarabande\ credit\ benefits\ plan|the\ sarabande\ credit\ benefits\ package|the\ sarabande\ credit\ benefit\ perk|the\ sarabande\ credit\ benefit\ scheme|sarabande\ credit\ benefit\ today|sarabande\ credit\ benefits\ today|sarabande\ credit\ benefit\ now|sarabande\ credit\ benefits\ now|sarabande\ credit\ benefit\ plan\ today|sarabande\ credit\ benefit\ program\ today|sarabande\ credit\ benefit\ of\ \$400|sarabande\ credit\ benefits\ of\ \$400|sarabande\ credit\ benefit\ worth\ \$400|sarabande\ credit\ benefits\ worth\ \$400|sarabande\ credit\ benefit\ up\ to\ \$400|sarabande\ credit\ benefits\ up\ to\ \$400|sarabande\ credit\ benefit\ of\ \$600|sarabande\ credit\ benefits\ of\ \$600|sarabande\ credit\ benefit\ worth\ \$600|sarabande\ credit\ benefits\ worth\ \$600|sarabande\ credit\ benefit\ up\ to\ \$600|sarabande\ credit\ benefits\ up\ to\ \$600|sarabande\ credit\ benefit\ of\ \$800|sarabande\ credit\ benefits\ of\ \$800|sarabande\ credit\ benefit\ worth\ \$800|sarabande\ credit\ benefits\ worth\ \$800|sarabande\ credit\ benefit\ up\ to\ \$800|sarabande\ credit\ benefits\ up\ to\ \$800|sarabande\ credit\ benefit\ for\ dads|sarabande\ credit\ benefits\ for\ dads|sarabande\ credit\ benefit\ for\ fathers|sarabande\ credit\ benefits\ for\ fathers|sarabande\ credit\ benefits\ for\ parents|sarabande\ credit\ benefit\ for\ crew|sarabande\ credit\ benefits\ for\ crew|sarabande\ credit\ benefit\ for\ aides|sarabande\ credit\ benefits\ for\ aides|sarabande\ credit\ benefit\ for\ temps|sarabande\ credit\ benefits\ for\ temps|sarabande\ credit\ benefit\ for\ helpers|sarabande\ credit\ benefits\ for\ helpers|sarabande\ credit\ benefit\ for\ apprentices|sarabande\ credit\ benefits\ for\ apprentices|sarabande\ credit\ benefit\ for\ applicants|sarabande\ credit\ benefits\ for\ applicants|sarabande\ credit\ benefit\ for\ candidates|sarabande\ credit\ benefits\ for\ candidates|sarabande\ credit\ benefit\ for\ executives|sarabande\ credit\ benefits\ for\ executives|sarabande\ credit\ benefit\ bonus|sarabande\ credit\ benefits\ bonus|sarabande\ credit\ benefit\ grant|sarabande\ credit\ benefits\ grant|sarabande\ credit\ benefit\ points|sarabande\ credit\ benefits\ points|sarabande\ credit\ benefit\ reward|sarabande\ credit\ benefits\ reward|sarabande\ credit\ benefit\ coverage|sarabande\ credit\ benefits\ coverage|sarabande\ credit\ benefit\ fund|sarabande\ credit\ benefits\ fund|sarabande\ credit\ benefit\ support|sarabande\ credit\ benefits\ support|additional\ sarabande\ credit\ benefit|additional\ sarabande\ credit\ benefits|extra\ sarabande\ credit\ benefit|extra\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ \$400|sarabande\ credit\ benefits\ \$400|sarabande\ credit\ benefit\ \$600|sarabande\ credit\ benefits\ \$600|sarabande\ credit\ benefit\ \$800|sarabande\ credit\ benefits\ \$800|sarabande\ credit\ benefit\ \$900|sarabande\ credit\ benefits\ \$900|sarabande\ credit\ benefit\ of\ \$900|sarabande\ credit\ benefits\ of\ \$900|sarabande\ credit\ benefit\ worth\ \$900|sarabande\ credit\ benefits\ worth\ \$900|sarabande\ credit\ benefit\ up\ to\ \$900|sarabande\ credit\ benefits\ up\ to\ \$900|sarabande\ credit\ benefit\ for\ moms|sarabande\ credit\ benefits\ for\ moms|sarabande\ credit\ benefit\ for\ mothers|sarabande\ credit\ benefits\ for\ mothers|sarabande\ credit\ benefit\ for\ kids|sarabande\ credit\ benefits\ for\ kids|sarabande\ credit\ benefit\ for\ children|sarabande\ credit\ benefits\ for\ children|sarabande\ credit\ benefit\ for\ seniors|sarabande\ credit\ benefits\ for\ seniors|sarabande\ credit\ benefit\ for\ retirees|sarabande\ credit\ benefits\ for\ retirees|sarabande\ credit\ benefit\ for\ veterans|sarabande\ credit\ benefits\ for\ veterans|sarabande\ credit\ benefit\ for\ spouses|sarabande\ credit\ benefits\ for\ spouses|sarabande\ credit\ benefit\ for\ partners|sarabande\ credit\ benefits\ for\ partners|sarabande\ credit\ benefit\ for\ families|sarabande\ credit\ benefits\ for\ families|sarabande\ credit\ benefit\ for\ dependents|sarabande\ credit\ benefits\ for\ dependents|sarabande\ credit\ benefit\ card|sarabande\ credit\ benefits\ card|sarabande\ credit\ benefit\ pass|sarabande\ credit\ benefits\ pass|sarabande\ credit\ benefit\ access|sarabande\ credit\ benefits\ access|sarabande\ credit\ benefit\ entry|sarabande\ credit\ benefits\ entry|sarabande\ credit\ benefit\ \$1000|sarabande\ credit\ benefits\ \$1000|sarabande\ credit\ benefit\ worth\ \$1000|sarabande\ credit\ benefits\ worth\ \$1000|sarabande\ credit\ benefit\ up\ to\ \$1000|sarabande\ credit\ benefits\ up\ to\ \$1000|sarabande\ credit\ benefit\ \$125|sarabande\ credit\ benefits\ \$125|sarabande\ credit\ benefit\ \$175|sarabande\ credit\ benefits\ \$175|sarabande\ credit\ benefit\ for\ grandparents|sarabande\ credit\ benefits\ for\ grandparents|sarabande\ credit\ benefit\ for\ toddlers|sarabande\ credit\ benefits\ for\ toddlers|sarabande\ credit\ benefit\ for\ infants|sarabande\ credit\ benefits\ for\ infants|sarabande\ credit\ benefit\ for\ babies|sarabande\ credit\ benefits\ for\ babies|sarabande\ credit\ benefit\ for\ teens|sarabande\ credit\ benefits\ for\ teens|sarabande\ credit\ benefit\ for\ teenagers|sarabande\ credit\ benefits\ for\ teenagers|sarabande\ credit\ benefit\ for\ adults|sarabande\ credit\ benefits\ for\ adults|sarabande\ credit\ benefit\ for\ women|sarabande\ credit\ benefits\ for\ women|sarabande\ credit\ benefit\ for\ men|sarabande\ credit\ benefits\ for\ men|sarabande\ credit\ benefit\ for\ girls|sarabande\ credit\ benefits\ for\ girls|sarabande\ credit\ benefit\ for\ boys|sarabande\ credit\ benefits\ for\ boys|sarabande\ credit\ benefit\ ticket|sarabande\ credit\ benefits\ ticket|sarabande\ credit\ benefits\ voucher|sarabande\ credit\ benefit\ membership|sarabande\ credit\ benefits\ membership|sarabande\ credit\ benefit\ subscription|sarabande\ credit\ benefits\ subscription|sarabande\ credit\ benefit\ \$1500|sarabande\ credit\ benefits\ \$1500|sarabande\ credit\ benefit\ worth\ \$1500|sarabande\ credit\ benefits\ worth\ \$1500|sarabande\ credit\ benefit\ up\ to\ \$1500|sarabande\ credit\ benefits\ up\ to\ \$1500|sarabande\ credit\ benefit\ \$225|sarabande\ credit\ benefits\ \$225|sarabande\ credit\ benefit\ \$275|sarabande\ credit\ benefits\ \$275|sarabande\ credit\ benefit\ is\ included|sarabande\ credit\ benefits\ are\ included|sarabande\ credit\ benefit\ is\ provided|sarabande\ credit\ benefits\ are\ provided|sarabande\ credit\ benefit\ \-\ included|sarabande\ credit\ benefits\ \-\ included|sarabande\ credit\ benefit\ \-\ provided|sarabande\ credit\ benefits\ \-\ provided|a\ monthly\ sarabande\ credit\ benefit|a\ monthly\ sarabande\ credit\ benefits|the\ monthly\ sarabande\ credit\ benefit|sarabande\ credit\ benefit\ per\ month|sarabande\ credit\ benefits\ per\ month|sarabande\ credit\ benefit\ per\ year|sarabande\ credit\ benefits\ per\ year|sarabande\ credit\ benefit\ \(worth\ \$100\)|sarabande\ credit\ benefits\ \(worth\ \$100\)|sarabande\ credit\ benefit\ \&\ more|sarabande\ credit\ benefits\ \&\ more|sarabande\ credit\ benefit\ from\ day\ one|sarabande\ credit\ benefits\ from\ day\ one|sarabande\ credit\ benefit\ for\ every\ employee|sarabande\ credit\ benefits\ for\ every\ employee|sarabande\ credit\ benefit\ for\ each\ employee|sarabande\ credit\ benefits\ for\ each\ employee|sarabande\ credit\ benefit\ for\ every\ worker|sarabande\ credit\ benefits\ for\ every\ worker|sarabande\ credit\ benefit\ for\ each\ worker|sarabande\ credit\ benefits\ for\ each\ worker|sarabande\ credit\ benefit\ for\ employee|sarabande\ credit\ benefits\ for\ employee|sarabande\ credit\ benefit\ for\ worker|sarabande\ credit\ benefits\ for\ worker|sarabande\ credit\ benefit\ for\ all\ the\ staff|sarabande\ credit\ benefits\ for\ all\ the\ staff|sarabande\ credit\ benefit\ for\ all\ the\ employees|sarabande\ credit\ benefits\ for\ all\ the\ employees|sarabande\ credit\ benefit\ perks|sarabande\ credit\ benefits\ perks|sarabande\ credit\ benefit\ weekly|sarabande\ credit\ benefits\ weekly|sarabande\ credit\ benefit\ \$700|sarabande\ credit\ benefits\ \$700|sarabande\ credit\ benefit\ \$500|sarabande\ credit\ benefits\ \$500|sarabande\ credit\ benefit\ worth\ \$950|sarabande\ credit\ benefits\ worth\ \$950|sarabande\ credit\ benefit\ worth\ \$700|sarabande\ credit\ benefits\ worth\ \$700|sarabande\ credit\ benefit\ up\ to\ \$700|sarabande\ credit\ benefits\ up\ to\ \$700|sarabande\ credit\ benefit\ for\ sons|sarabande\ credit\ benefits\ for\ sons|sarabande\ credit\ benefit\ for\ daughters|sarabande\ credit\ benefits\ for\ daughters|sarabande\ credit\ benefit\ for\ siblings|sarabande\ credit\ benefits\ for\ siblings|sarabande\ credit\ benefit\ for\ brothers|sarabande\ credit\ benefits\ for\ brothers|sarabande\ credit\ benefit\ for\ sisters|sarabande\ credit\ benefits\ for\ sisters|sarabande\ credit\ benefit\ for\ husbands|sarabande\ credit\ benefits\ for\ husbands|sarabande\ credit\ benefit\ for\ wives|sarabande\ credit\ benefits\ for\ wives|sarabande\ credit\ benefit\ for\ grandchildren|sarabande\ credit\ benefits\ for\ grandchildren|sarabande\ credit\ benefit\ for\ nieces|sarabande\ credit\ benefits\ for\ nieces|sarabande\ credit\ benefit\ for\ nephews|sarabande\ credit\ benefits\ for\ nephews|sarabande\ credit\ benefit\ for\ uncles|sarabande\ credit\ benefits\ for\ uncles|sarabande\ credit\ benefit\ for\ aunts|sarabande\ credit\ benefits\ for\ aunts|sarabande\ credit\ benefit\ for\ cousins|sarabande\ credit\ benefits\ for\ cousins|sarabande\ credit\ benefit\ wallet|sarabande\ credit\ benefits\ wallet|sarabande\ credit\ benefit\ gift|sarabande\ credit\ benefits\ gift|sarabande\ credit\ benefit\ coupon|sarabande\ credit\ benefits\ coupon|sarabande\ credit\ benefit\ deal|sarabande\ credit\ benefits\ deal|sarabande\ credit\ benefit\ credit\ card|sarabande\ credit\ benefits\ credit\ card|sarabande\ credit\ benefit\ gift\ card|sarabande\ credit\ benefits\ gift\ card|sarabande\ credit\ benefit\ \$2000|sarabande\ credit\ benefits\ \$2000|sarabande\ credit\ benefit\ worth\ \$2000|sarabande\ credit\ benefits\ worth\ \$2000|sarabande\ credit\ benefit\ up\ to\ \$2000|sarabande\ credit\ benefits\ up\ to\ \$2000|sarabande\ credit\ benefit\ \$325|sarabande\ credit\ benefits\ \$325|sarabande\ credit\ benefit\ \$375|sarabande\ credit\ benefits\ \$375|sarabande\ credit\ benefit…|sarabande\ credit\ benefits…|sarabande\ credit\ benefit\ …|sarabande\ credit\ benefits\ …|sarabande\ credit\ benefit\-|sarabande\ credit\ benefits\-|sarabande\ credit\ benefit\ \-|sarabande\ credit\ benefits\ \-|sarabande\ credit\ benefit–|sarabande\ credit\ benefits–|sarabande\ credit\ benefit—|sarabande\ credit\ benefits—|sarabande\ credit\ benefit\ wallet\ for\ employees|sarabande\ credit\ benefits\ wallet\ for\ employees|sarabande\ credit\ benefit\ wallet\ for\ staff|sarabande\ credit\ benefits\ wallet\ for\ staff|sarabande\ credit\ benefit\ for\ in\-laws|sarabande\ credit\ benefits\ for\ in\-laws|sarabande\ credit\ benefit\ for\ stepchildren|sarabande\ credit\ benefits\ for\ stepchildren|sarabande\ credit\ benefit\ for\ stepkids|sarabande\ credit\ benefits\ for\ stepkids|sarabande\ credit\ benefit\ for\ foster\ children|sarabande\ credit\ benefits\ for\ foster\ children|sarabande\ credit\ benefit\ for\ adopted\ children|sarabande\ credit\ benefits\ for\ adopted\ children|sarabande\ credit\ benefit\ for\ godchildren|sarabande\ credit\ benefits\ for\ godchildren|sarabande\ credit\ benefit\ for\ grandsons|sarabande\ credit\ benefits\ for\ grandsons|sarabande\ credit\ benefit\ for\ granddaughters|sarabande\ credit\ benefits\ for\ granddaughters|sarabande\ credit\ benefit\ for\ great\-grandchildren|sarabande\ credit\ benefits\ for\ great\-grandchildren|sarabande\ credit\ benefit\ for\ parents\-in\-law|sarabande\ credit\ benefits\ for\ parents\-in\-law|sarabande\ credit\ benefit\ for\ mothers\-in\-law|sarabande\ credit\ benefits\ for\ mothers\-in\-law|sarabande\ credit\ benefit\ for\ fathers\-in\-law|sarabande\ credit\ benefits\ for\ fathers\-in\-law|sarabande\ credit\ benefit\ for\ sisters\-in\-law|sarabande\ credit\ benefits\ for\ sisters\-in\-law|sarabande\ credit\ benefit\ for\ brothers\-in\-law|sarabande\ credit\ benefits\ for\ brothers\-in\-law|sarabande\ credit\ benefit\ check|sarabande\ credit\ benefits\ check|sarabande\ credit\ benefit\ payout|sarabande\ credit\ benefits\ payout|sarabande\ credit\ benefit\ app|sarabande\ credit\ benefits\ app|sarabande\ credit\ benefit\ portal|sarabande\ credit\ benefits\ portal|sarabande\ credit\ benefit\ account|sarabande\ credit\ benefits\ account|sarabande\ credit\ benefit\ balance|sarabande\ credit\ benefits\ balance|sarabande\ credit\ benefit\ \$2500|sarabande\ credit\ benefits\ \$2500|sarabande\ credit\ benefit\ worth\ \$2500|sarabande\ credit\ benefits\ worth\ \$2500|sarabande\ credit\ benefit\ up\ to\ \$2500|sarabande\ credit\ benefits\ up\ to\ \$2500|sarabande\ credit\ benefit\ \$100|sarabande\ credit\ benefits\ \$100|sarabande\ credit\ benefit\ \$425|sarabande\ credit\ benefits\ \$425|sarabande\ credit\ benefit\ \$475|sarabande\ credit\ benefits\ \$475|sarabande\ credit\ benefit\ each\ month|sarabande\ credit\ benefits\ each\ month|sarabande\ credit\ benefit\ every\ month|sarabande\ credit\ benefits\ every\ month|sarabande\ credit\ benefit\ each\ year|sarabande\ credit\ benefits\ each\ year|sarabande\ credit\ benefit\ every\ year|sarabande\ credit\ benefits\ every\ year|sarabande\ credit\ benefit\ each\ week|sarabande\ credit\ benefits\ each\ week|sarabande\ credit\ benefit\ every\ week|sarabande\ credit\ benefits\ every\ week|sarabande\ credit\ benefit\ each\ day|sarabande\ credit\ benefits\ each\ day|sarabande\ credit\ benefit\ every\ day|sarabande\ credit\ benefits\ every\ day|sarabande\ credit\ benefit\ per\ week|sarabande\ credit\ benefits\ per\ week|sarabande\ credit\ benefit\ per\ day|sarabande\ credit\ benefits\ per\ day|sarabande\ credit\ benefit;|sarabande\ credit\ benefits;|sarabande\ credit\ benefit,|sarabande\ credit\ benefits,|sarabande\ credit\ benefit\ check\ for\ employees|sarabande\ credit\ benefits\ check\ for\ employees|sarabande\ credit\ benefit\ account\ for\ staff|sarabande\ credit\ benefits\ account\ for\ staff|free\ sarabande\ credit\ benefits\ for\ all\ staff|free\ sarabande\ credit\ benefit\ for\ all\ employees|free\ sarabande\ credit\ benefits\ for\ all\ employees|free\ sarabande\ credit\ benefits\ for\ team|free\ sarabande\ credit\ benefit\ for\ volunteers|free\ sarabande\ credit\ benefits\ for\ volunteers|free\ sarabande\ credit\ benefit\ for\ workers|free\ sarabande\ credit\ benefits\ for\ workers|free\ sarabande\ credit\ benefit\ for\ everyone|free\ sarabande\ credit\ benefits\ for\ everyone|free\ sarabande\ credit\ benefit\ for\ team\ members|free\ sarabande\ credit\ benefits\ for\ team\ members|free\ sarabande\ credit\ benefit\ for\ colleagues|free\ sarabande\ credit\ benefits\ for\ colleagues|includes\ sarabande\ credit\ benefit\ for\ staff|includes\ sarabande\ credit\ benefits\ for\ staff|includes\ sarabande\ credit\ benefit\ for\ employees|includes\ sarabande\ credit\ benefits\ for\ employees|includes\ sarabande\ credit\ benefit\ for\ all\ staff|includes\ sarabande\ credit\ benefits\ for\ all\ staff|includes\ sarabande\ credit\ benefit\ for\ all\ employees|includes\ sarabande\ credit\ benefits\ for\ all\ employees|includes\ sarabande\ credit\ benefit\ for\ team|includes\ sarabande\ credit\ benefits\ for\ team|includes\ sarabande\ credit\ benefit\ for\ volunteers|includes\ sarabande\ credit\ benefits\ for\ volunteers|includes\ sarabande\ credit\ benefit\ for\ workers|includes\ sarabande\ credit\ benefits\ for\ workers|includes\ sarabande\ credit\ benefit\ for\ everyone|includes\ sarabande\ credit\ benefits\ for\ everyone|includes\ sarabande\ credit\ benefit\ for\ team\ members|includes\ sarabande\ credit\ benefits\ for\ team\ members|includes\ sarabande\ credit\ benefit\ for\ colleagues|includes\ sarabande\ credit\ benefits\ for\ colleagues|with\ sarabande\ credit\ benefit\ for\ staff|with\ sarabande\ credit\ benefits\ for\ staff|with\ sarabande\ credit\ benefit\ for\ employees|with\ sarabande\ credit\ benefits\ for\ employees|with\ sarabande\ credit\ benefit\ for\ all\ staff|with\ sarabande\ credit\ benefits\ for\ all\ staff|with\ sarabande\ credit\ benefit\ for\ all\ employees|with\ sarabande\ credit\ benefits\ for\ all\ employees|with\ sarabande\ credit\ benefit\ for\ team|with\ sarabande\ credit\ benefits\ for\ team|with\ sarabande\ credit\ benefit\ for\ volunteers|with\ sarabande\ credit\ benefits\ for\ volunteers|with\ sarabande\ credit\ benefit\ for\ workers|with\ sarabande\ credit\ benefits\ for\ workers|with\ sarabande\ credit\ benefit\ for\ everyone|with\ sarabande\ credit\ benefits\ for\ everyone|with\ sarabande\ credit\ benefit\ for\ team\ members|with\ sarabande\ credit\ benefits\ for\ team\ members|with\ sarabande\ credit\ benefit\ for\ colleagues|with\ sarabande\ credit\ benefits\ for\ colleagues|our\ sarabande\ credit\ benefits\ for\ employees|our\ sarabande\ credit\ benefit\ for\ all\ staff|our\ sarabande\ credit\ benefits\ for\ all\ staff|our\ sarabande\ credit\ benefit\ for\ all\ employees|our\ sarabande\ credit\ benefits\ for\ all\ employees|our\ sarabande\ credit\ benefits\ for\ team|our\ sarabande\ credit\ benefit\ for\ volunteers|our\ sarabande\ credit\ benefits\ for\ volunteers|our\ sarabande\ credit\ benefit\ for\ workers|our\ sarabande\ credit\ benefits\ for\ workers|our\ sarabande\ credit\ benefit\ for\ everyone|our\ sarabande\ credit\ benefits\ for\ everyone|our\ sarabande\ credit\ benefit\ for\ team\ members|our\ sarabande\ credit\ benefits\ for\ team\ members|our\ sarabande\ credit\ benefit\ for\ colleagues|our\ sarabande\ credit\ benefits\ for\ colleagues|your\ sarabande\ credit\ benefits\ for\ staff|your\ sarabande\ credit\ benefit\ for\ employees|your\ sarabande\ credit\ benefits\ for\ employees|your\ sarabande\ credit\ benefit\ for\ all\ staff|your\ sarabande\ credit\ benefits\ for\ all\ staff|your\ sarabande\ credit\ benefit\ for\ all\ employees|your\ sarabande\ credit\ benefits\ for\ all\ employees|your\ sarabande\ credit\ benefit\ for\ team|your\ sarabande\ credit\ benefits\ for\ team|your\ sarabande\ credit\ benefit\ for\ volunteers|your\ sarabande\ credit\ benefits\ for\ volunteers|your\ sarabande\ credit\ benefit\ for\ workers|your\ sarabande\ credit\ benefits\ for\ workers|your\ sarabande\ credit\ benefit\ for\ everyone|your\ sarabande\ credit\ benefits\ for\ everyone|your\ sarabande\ credit\ benefit\ for\ team\ members|your\ sarabande\ credit\ benefits\ for\ team\ members|your\ sarabande\ credit\ benefit\ for\ colleagues|your\ sarabande\ credit\ benefits\ for\ colleagues|sarabande\ credit\ benefit\ for\ widows|sarabande\ credit\ benefits\ for\ widows|sarabande\ credit\ benefit\ for\ widowers|sarabande\ credit\ benefits\ for\ widowers|sarabande\ credit\ benefit\ for\ orphans|sarabande\ credit\ benefits\ for\ orphans|sarabande\ credit\ benefit\ for\ foster\ parents|sarabande\ credit\ benefits\ for\ foster\ parents|sarabande\ credit\ benefit\ for\ single\ parents|sarabande\ credit\ benefits\ for\ single\ parents|sarabande\ credit\ benefit\ for\ new\ parents|sarabande\ credit\ benefits\ for\ new\ parents|sarabande\ credit\ benefit\ for\ expecting\ mothers|sarabande\ credit\ benefits\ for\ expecting\ mothers|sarabande\ credit\ benefit\ for\ pregnant\ women|sarabande\ credit\ benefits\ for\ pregnant\ women|sarabande\ credit\ benefit\ helpline|sarabande\ credit\ benefits\ helpline|sarabande\ credit\ benefit\ hotline|sarabande\ credit\ benefits\ hotline|sarabande\ credit\ benefit\ center|sarabande\ credit\ benefits\ center|sarabande\ credit\ benefit\ centre|sarabande\ credit\ benefits\ centre|sarabande\ credit\ benefit\ office|sarabande\ credit\ benefits\ office|sarabande\ credit\ benefit\ desk|sarabande\ credit\ benefits\ desk|sarabande\ credit\ benefit\ line|sarabande\ credit\ benefits\ line|sarabande\ credit\ benefit\ \$3000|sarabande\ credit\ benefits\ \$3000|sarabande\ credit\ benefit\ worth\ \$3000|sarabande\ credit\ benefits\ worth\ \$3000|sarabande\ credit\ benefit\ up\ to\ \$3000|sarabande\ credit\ benefits\ up\ to\ \$3000|sarabande\ credit\ benefit\ \$525|sarabande\ credit\ benefits\ \$525|sarabande\ credit\ benefit\ \$575|sarabande\ credit\ benefits\ \$575|sarabande\ credit\ benefit\ twice\ a\ month|sarabande\ credit\ benefits\ twice\ a\ month|sarabande\ credit\ benefit\ twice\ a\ year|sarabande\ credit\ benefits\ twice\ a\ year|sarabande\ credit\ benefit\ once\ a\ month|sarabande\ credit\ benefits\ once\ a\ month|sarabande\ credit\ benefit\ once\ a\ year|sarabande\ credit\ benefits\ once\ a\ year|sarabande\ credit\ benefit\.\.|sarabande\ credit\ benefits\.\.|free\ sarabande\-credit\ benefit|free\ sarabande\-credit\ benefits|includes\ sarabande\-credit\ benefit|includes\ sarabande\-credit\ benefits|with\ sarabande\-credit\ benefit|with\ sarabande\-credit\ benefits|our\ sarabande\-credit\ benefit|our\ sarabande\-credit\ benefits|your\ sarabande\-credit\ benefit|your\ sarabande\-credit\ benefits|a\ sarabande\-credit\ benefits|the\ sarabande\-credit\ benefit|monthly\ sarabande\-credit\ benefit|monthly\ sarabande\-credit\ benefits|annual\ sarabande\-credit\ benefit|annual\ sarabande\-credit\ benefits|generous\ sarabande\-credit\ benefit|generous\ sarabande\-credit\ benefits|paid\ sarabande\-credit\ benefit|paid\ sarabande\-credit\ benefits|sarabande\-credit\ benefits\ for\ employees|sarabande\-credit\ benefits\ for\ all\ staff|sarabande\-credit\ benefits\ for\ all\ employees|sarabande\-credit\ benefits\ for\ team|sarabande\-credit\ benefit\ for\ volunteers|sarabande\-credit\ benefits\ for\ volunteers|sarabande\-credit\ benefit\ for\ workers|sarabande\-credit\ benefits\ for\ workers|sarabande\-credit\ benefit\ for\ everyone|sarabande\-credit\ benefits\ for\ everyone|sarabande\-credit\ benefit\ for\ team\ members|sarabande\-credit\ benefits\ for\ team\ members|sarabande\-credit\ benefit\ for\ colleagues|sarabande\-credit\ benefits\ for\ colleagues|sarabande\-credit\ benefit\ for\ contractors|sarabande\-credit\ benefits\ for\ contractors|sarabande\-credit\ benefit\ for\ interns|sarabande\-credit\ benefits\ for\ interns|sarabande\-credit\ benefit\ package|sarabande\-credit\ benefits\ package|sarabande\-credit\ benefit\ scheme|sarabande\-credit\ benefits\ scheme|sarabande\-credit\ benefit\ policy|sarabande\-credit\ benefits\ policy|sarabande\-credit\ benefit\ perk|sarabande\-credit\ benefits\ perk|sarabande\-credit\ benefit\ options|sarabande\-credit\ benefits\ options|sarabande\ credit\ benefit\ \$3500|sarabande\ credit\ benefits\ \$3500|sarabande\ credit\ benefit\ worth\ \$3500|sarabande\ credit\ benefits\ worth\ \$3500|sarabande\ credit\ benefit\ up\ to\ \$3500|sarabande\ credit\ benefits\ up\ to\ \$3500|sarabande\ credit\ benefit\ \$625|sarabande\ credit\ benefits\ \$625|sarabande\ credit\ benefit\ \$675|sarabande\ credit\ benefits\ \$675|sarabande\ credit\ benefit\ for\ stepparents|sarabande\ credit\ benefits\ for\ stepparents|sarabande\ credit\ benefit\ for\ stepmothers|sarabande\ credit\ benefits\ for\ stepmothers|sarabande\ credit\ benefit\ for\ stepfathers|sarabande\ credit\ benefits\ for\ stepfathers|sarabande\ credit\ benefit\ for\ godparents|sarabande\ credit\ benefits\ for\ godparents|sarabande\ credit\ benefit\ for\ godmothers|sarabande\ credit\ benefits\ for\ godmothers|sarabande\ credit\ benefit\ for\ godfathers|sarabande\ credit\ benefits\ for\ godfathers|sarabande\ credit\ benefit\ for\ boyfriends|sarabande\ credit\ benefits\ for\ boyfriends|sarabande\ credit\ benefit\ for\ girlfriends|sarabande\ credit\ benefits\ for\ girlfriends|sarabande\ credit\ benefit\ marketplace|sarabande\ credit\ benefits\ marketplace|sarabande\ credit\ benefit\ store|sarabande\ credit\ benefits\ store|sarabande\ credit\ benefit\ shop|sarabande\ credit\ benefits\ shop|sarabande\ credit\ benefit\ catalog|sarabande\ credit\ benefits\ catalog|sarabande\ credit\ benefit\ catalogue|sarabande\ credit\ benefits\ catalogue|sarabande\ credit\ benefit\ directory|sarabande\ credit\ benefits\ directory|sarabande\ credit\ benefit\ guide|sarabande\ credit\ benefits\ guide|sarabande\ credit\ benefit\ handbook|sarabande\ credit\ benefits\ handbook|sarabande\ credit\ benefit\ every\ other\ month|sarabande\ credit\ benefits\ every\ other\ month|sarabande\ credit\ benefit\ every\ other\ year|sarabande\ credit\ benefits\ every\ other\ year|sarabande\ credit\ benefit\ every\ other\ week|sarabande\ credit\ benefits\ every\ other\ week|sarabande\ credit\ benefit\ twice\ weekly|sarabande\ credit\ benefits\ twice\ weekly|sarabande\ credit\ benefit\ twice\ monthly|sarabande\ credit\ benefits\ twice\ monthly|sarabande\ credit\ benefit\ twice\ yearly|sarabande\ credit\ benefits\ twice\ yearly|sarabande\ credit\ benefit\ once\ weekly|sarabande\ credit\ benefits\ once\ weekly|sarabande\ credit\ benefits\.\.\.|"sarabande\ credit\ benefit"|"sarabande\ credit\ benefits"|'sarabande\ credit\ benefit'|'sarabande\ credit\ benefits'|“sarabande\ credit\ benefit”|“sarabande\ credit\ benefits”|‘sarabande\ credit\ benefit’|‘sarabande\ credit\ benefits’|\[sarabande\ credit\ benefit\]|\[sarabande\ credit\ benefits\]|\{sarabande\ credit\ benefit\}|\{sarabande\ credit\ benefits\}|«sarabande\ credit\ benefit»|«sarabande\ credit\ benefits»|\(sarabande\ credit\ benefit|\(sarabande\ credit\ benefits|\[sarabande\ credit\ benefit|\[sarabande\ credit\ benefits|sarabande​\ credit\ benefit|sarabande​\ credit\ benefits|sarabande\ credit\ bene​fit|sarabande\ credit\ bene​fits|sarabande‌\ credit\ benefit|sarabande‌\ credit\ benefits|sarabande\ credit\ bene‌fit|sarabande\ credit\ bene‌fits|sarabande‍\ credit\ benefit|sarabande‍\ credit\ benefits|sarabande\ credit\ bene‍fit|sarabande\ credit\ bene‍fits|sarabande­\ credit\ benefit|sarabande­\ credit\ benefits|sarabande\ credit\ bene­fit|sarabande\ credit\ bene­fits|sarabande⁠\ credit\ benefit|sarabande⁠\ credit\ benefits|sarabande\ credit\ bene⁠fit|sarabande\ credit\ bene⁠fits|sarabande﻿\ credit\ benefit|sarabande﻿\ credit\ benefits|sarabande\ credit\ bene﻿fit|sarabande\ credit\ bene﻿fits|sarabande\ credit\ benefit\ \&\ perks|sarabande\ credit\ benefits\ \&\ perks|sarabande\ credit\ benefit\ \+\ perks|sarabande\ credit\ benefits\ \+\ perks|sarabande\ credit\ benefit\ \&\ benefits|sarabande\ credit\ benefits\ \&\ benefits|sarabande\ credit\ benefit\ \+\ benefits|sarabande\ credit\ benefits\ \+\ benefits|sarabande\ credit\ benefit\ \&\ extras|sarabande\ credit\ benefits\ \&\ extras|sarabande\ credit\ benefit\ \+\ extras|sarabande\ credit\ benefits\ \+\ extras|plus\ sarabande\ credit\ benefit|plus\ sarabande\ credit\ benefits|plus\ sarabande\ credit\ benefit\ program|plus\ sarabande\ credit\ benefits\ program|also\ sarabande\ credit\ benefit|also\ sarabande\ credit\ benefits|also\ sarabande\ credit\ benefit\ program|also\ sarabande\ credit\ benefits\ program|our\ sarabande\ credit\ benefit\ scheme|our\ sarabande\ credit\ benefits\ scheme|our\ sarabande\ credit\ benefit\ perk|our\ sarabande\ credit\ benefits\ perk|your\ sarabande\ credit\ benefits\ program|your\ sarabande\ credit\ benefits\ plan|your\ sarabande\ credit\ benefit\ package|your\ sarabande\ credit\ benefits\ package|your\ sarabande\ credit\ benefit\ scheme|your\ sarabande\ credit\ benefits\ scheme|your\ sarabande\ credit\ benefit\ perk|your\ sarabande\ credit\ benefits\ perk|the\ sarabande\ credit\ benefits\ program|the\ sarabande\ credit\ benefits\ scheme|the\ sarabande\ credit\ benefits\ perk|a\ sarabande\ credit\ benefits\ scheme|a\ sarabande\ credit\ benefits\ perk|free\ sarabande\ credit\ benefit\ package|free\ sarabande\ credit\ benefits\ package|free\ sarabande\ credit\ benefit\ scheme|free\ sarabande\ credit\ benefits\ scheme|free\ sarabande\ credit\ benefit\ perk|free\ sarabande\ credit\ benefits\ perk|staff\ sarabande\ credit\ benefits\ program|staff\ sarabande\ credit\ benefit\ plan|staff\ sarabande\ credit\ benefits\ plan|staff\ sarabande\ credit\ benefit\ package|staff\ sarabande\ credit\ benefits\ package|staff\ sarabande\ credit\ benefit\ scheme|staff\ sarabande\ credit\ benefits\ scheme|staff\ sarabande\ credit\ benefit\ perk|staff\ sarabande\ credit\ benefits\ perk|employee\ sarabande\ credit\ benefits\ plan|employee\ sarabande\ credit\ benefit\ package|employee\ sarabande\ credit\ benefits\ package|employee\ sarabande\ credit\ benefit\ scheme|employee\ sarabande\ credit\ benefits\ scheme|employee\ sarabande\ credit\ benefit\ perk|employee\ sarabande\ credit\ benefits\ perk|monthly\ sarabande\ credit\ benefit\ scheme|monthly\ sarabande\ credit\ benefits\ scheme|monthly\ sarabande\ credit\ benefit\ perk|monthly\ sarabande\ credit\ benefits\ perk|annual\ sarabande\ credit\ benefits\ program|annual\ sarabande\ credit\ benefits\ plan|annual\ sarabande\ credit\ benefits\ package|annual\ sarabande\ credit\ benefit\ scheme|annual\ sarabande\ credit\ benefits\ scheme|annual\ sarabande\ credit\ benefit\ perk|annual\ sarabande\ credit\ benefits\ perk|generous\ sarabande\ credit\ benefits\ plan|generous\ sarabande\ credit\ benefits\ package|generous\ sarabande\ credit\ benefit\ scheme|generous\ sarabande\ credit\ benefits\ scheme|generous\ sarabande\ credit\ benefit\ perk|generous\ sarabande\ credit\ benefits\ perk|paid\ sarabande\ credit\ benefit\ program|paid\ sarabande\ credit\ benefits\ program|paid\ sarabande\ credit\ benefit\ plan|paid\ sarabande\ credit\ benefits\ plan|paid\ sarabande\ credit\ benefit\ package|paid\ sarabande\ credit\ benefits\ package|paid\ sarabande\ credit\ benefit\ scheme|paid\ sarabande\ credit\ benefits\ scheme|paid\ sarabande\ credit\ benefit\ perk|paid\ sarabande\ credit\ benefits\ perk|includes\ sarabande\ credit\ benefit\ program|includes\ sarabande\ credit\ benefits\ program|includes\ sarabande\ credit\ benefit\ plan|includes\ sarabande\ credit\ benefits\ plan|includes\ sarabande\ credit\ benefit\ package|includes\ sarabande\ credit\ benefits\ package|includes\ sarabande\ credit\ benefit\ scheme|includes\ sarabande\ credit\ benefits\ scheme|includes\ sarabande\ credit\ benefit\ perk|includes\ sarabande\ credit\ benefits\ perk|with\ sarabande\ credit\ benefit\ program|with\ sarabande\ credit\ benefits\ program|with\ sarabande\ credit\ benefit\ plan|with\ sarabande\ credit\ benefits\ plan|with\ sarabande\ credit\ benefit\ package|with\ sarabande\ credit\ benefits\ package|with\ sarabande\ credit\ benefit\ scheme|with\ sarabande\ credit\ benefits\ scheme|with\ sarabande\ credit\ benefit\ perk|with\ sarabande\ credit\ benefits\ perk|sarabande\ credit\ benefit\ for\ fiances|sarabande\ credit\ benefits\ for\ fiances|sarabande\ credit\ benefit\ for\ fiancees|sarabande\ credit\ benefits\ for\ fiancees|sarabande\ credit\ benefit\ for\ roommates|sarabande\ credit\ benefits\ for\ roommates|sarabande\ credit\ benefit\ for\ housemates|sarabande\ credit\ benefits\ for\ housemates|sarabande\ credit\ benefit\ for\ neighbors|sarabande\ credit\ benefits\ for\ neighbors|sarabande\ credit\ benefit\ for\ neighbours|sarabande\ credit\ benefits\ for\ neighbours|sarabande\ credit\ benefit\ for\ guests|sarabande\ credit\ benefits\ for\ guests|sarabande\ credit\ benefit\ for\ visitors|sarabande\ credit\ benefits\ for\ visitors|sarabande\ credit\ benefit\ lounge|sarabande\ credit\ benefits\ lounge|sarabande\ credit\ benefit\ room|sarabande\ credit\ benefits\ room|sarabande\ credit\ benefit\ space|sarabande\ credit\ benefits\ space|sarabande\ credit\ benefit\ area|sarabande\ credit\ benefits\ area|sarabande\ credit\ benefit\ zone|sarabande\ credit\ benefits\ zone|sarabande\ credit\ benefit\ corner|sarabande\ credit\ benefits\ corner|sarabande\ credit\ benefit\ hub|sarabande\ credit\ benefits\ hub|sarabande\ credit\ benefit\ club|sarabande\ credit\ benefits\ club|sarabande\ credit\ benefit\ \$4000|sarabande\ credit\ benefits\ \$4000|sarabande\ credit\ benefit\ worth\ \$4000|sarabande\ credit\ benefits\ worth\ \$4000|sarabande\ credit\ benefit\ up\ to\ \$4000|sarabande\ credit\ benefits\ up\ to\ \$4000|sarabande\ credit\ benefit\ \$725|sarabande\ credit\ benefits\ \$725|sarabande\ credit\ benefit\ \$775|sarabande\ credit\ benefits\ \$775|sarabande\ credit\ benefit\ every\ fortnight|sarabande\ credit\ benefits\ every\ fortnight|sarabande\ credit\ benefit\ fortnightly|sarabande\ credit\ benefits\ fortnightly|sarabande\ credit\ benefit\ biweekly|sarabande\ credit\ benefits\ biweekly|sarabande\ credit\ benefit\ every\ two\ weeks|sarabande\ credit\ benefits\ every\ two\ weeks|sarabande\ credit\ benefit\ every\ two\ months|sarabande\ credit\ benefits\ every\ two\ months|sarabande\ credit\ benefit\~|sarabande\ credit\ benefits\~|sarabande\ credit\ benefit\*|sarabande\ credit\ benefits\*|sarabande\ credit\ benefit\ for\ landlords|sarabande\ credit\ benefits\ for\ landlords|sarabande\ credit\ benefit\ for\ landladies|sarabande\ credit\ benefits\ for\ landladies|sarabande\ credit\ benefit\ for\ tenants|sarabande\ credit\ benefits\ for\ tenants|sarabande\ credit\ benefit\ for\ renters|sarabande\ credit\ benefits\ for\ renters|sarabande\ credit\ benefit\ for\ homeowners|sarabande\ credit\ benefits\ for\ homeowners|sarabande\ credit\ benefit\ for\ residents|sarabande\ credit\ benefits\ for\ residents|sarabande\ credit\ benefit\ for\ occupants|sarabande\ credit\ benefits\ for\ occupants|sarabande\ credit\ benefit\ for\ dwellers|sarabande\ credit\ benefits\ for\ dwellers|sarabande\ credit\ benefit\ for\ lodgers|sarabande\ credit\ benefits\ for\ lodgers|sarabande\ credit\ benefit\ for\ boarders|sarabande\ credit\ benefits\ for\ boarders|sarabande\ credit\ benefit\ arena|sarabande\ credit\ benefits\ arena|sarabande\ credit\ benefit\ stadium|sarabande\ credit\ benefits\ stadium|sarabande\ credit\ benefit\ venue|sarabande\ credit\ benefits\ venue|sarabande\ credit\ benefit\ campus|sarabande\ credit\ benefits\ campus|sarabande\ credit\ benefit\ facility|sarabande\ credit\ benefits\ facility|sarabande\ credit\ benefit\ complex|sarabande\ credit\ benefits\ complex|sarabande\ credit\ benefit\ pavilion|sarabande\ credit\ benefits\ pavilion|sarabande\ credit\ benefit\ terrace|sarabande\ credit\ benefits\ terrace|sarabande\ credit\ benefit\ balcony|sarabande\ credit\ benefits\ balcony|sarabande\ credit\ benefit\ deck|sarabande\ credit\ benefits\ deck|sarabande\ credit\ benefit\ patio|sarabande\ credit\ benefits\ patio|sarabande\ credit\ benefit\ \$4500|sarabande\ credit\ benefits\ \$4500|sarabande\ credit\ benefit\ worth\ \$4500|sarabande\ credit\ benefits\ worth\ \$4500|sarabande\ credit\ benefit\ up\ to\ \$4500|sarabande\ credit\ benefits\ up\ to\ \$4500|sarabande\ credit\ benefit\ \$825|sarabande\ credit\ benefits\ \$825|sarabande\ credit\ benefit\ \$875|sarabande\ credit\ benefits\ \$875|sarabande\ credit\ benefit\ each\ quarter|sarabande\ credit\ benefits\ each\ quarter|sarabande\ credit\ benefit\ per\ quarter|sarabande\ credit\ benefits\ per\ quarter|sarabande\ credit\ benefit\ every\ semester|sarabande\ credit\ benefits\ every\ semester|sarabande\ credit\ benefit\ each\ semester|sarabande\ credit\ benefits\ each\ semester|sarabande\ credit\ benefit\ per\ semester|sarabande\ credit\ benefits\ per\ semester|sarabande\ credit\ benefit\ every\ trimester|sarabande\ credit\ benefits\ every\ trimester|sarabande\ credit\ benefit\^|sarabande\ credit\ benefits\^|sarabande\ credit\ benefit\#|sarabande\ credit\ benefits\#|sarabande\ credit\ benefit@|sarabande\ credit\ benefits@|•sarabande\ credit\ benefit|•sarabande\ credit\ benefits|\*\ sarabande\ credit\ benefit|\*\ sarabande\ credit\ benefits|>\ sarabande\ credit\ benefit|>\ sarabande\ credit\ benefits|—\ sarabande\ credit\ benefit|—\ sarabande\ credit\ benefits|–\ sarabande\ credit\ benefit|–\ sarabande\ credit\ benefits|enjoy\ sarabande\ credit\ benefit|enjoy\ sarabande\ credit\ benefits|enjoy\ sarabande\ credit\ benefit\ program|enjoy\ sarabande\ credit\ benefits\ program|get\ sarabande\ credit\ benefit|get\ sarabande\ credit\ benefits|get\ sarabande\ credit\ benefit\ program|get\ sarabande\ credit\ benefits\ program|receive\ sarabande\ credit\ benefit|receive\ sarabande\ credit\ benefits|receive\ sarabande\ credit\ benefit\ program|receive\ sarabande\ credit\ benefits\ program|offering\ sarabande\ credit\ benefit|offering\ sarabande\ credit\ benefits|offering\ sarabande\ credit\ benefit\ program|offering\ sarabande\ credit\ benefits\ program|providing\ sarabande\ credit\ benefit|providing\ sarabande\ credit\ benefits|providing\ sarabande\ credit\ benefit\ program|providing\ sarabande\ credit\ benefits\ program|featuring\ sarabande\ credit\ benefit|featuring\ sarabande\ credit\ benefits|featuring\ sarabande\ credit\ benefit\ program|featuring\ sarabande\ credit\ benefits\ program|sarabande\ credit\ benefit\ \&\ rewards|sarabande\ credit\ benefits\ \&\ rewards|sarabande\ credit\ benefit\ \+\ rewards|sarabande\ credit\ benefits\ \+\ rewards|sarabande\ credit\ benefit\ \&\ savings|sarabande\ credit\ benefits\ \&\ savings|sarabande\ credit\ benefit\ \+\ savings|sarabande\ credit\ benefits\ \+\ savings|sarabande\ credit\ benefit\ \&\ discounts|sarabande\ credit\ benefits\ \&\ discounts|sarabande\ credit\ benefit\ \+\ discounts|sarabande\ credit\ benefits\ \+\ discounts|‹sarabande\ credit\ benefit›|‹sarabande\ credit\ benefits›|„sarabande\ credit\ benefit“|„sarabande\ credit\ benefits“|〈sarabande\ credit\ benefit〉|〈sarabande\ credit\ benefits〉|​sarabande\ credit\ benefit|​sarabande\ credit\ benefits|sarabande\ credit\ benefit​|sarabande\ credit\ benefits​|⁠sarabande\ credit\ benefit|⁠sarabande\ credit\ benefits|sarabande\ credit\ benefit⁠|sarabande\ credit\ benefits⁠|﻿sarabande\ credit\ benefit|﻿sarabande\ credit\ benefits|sarabande\ credit\ benefit﻿|sarabande\ credit\ benefits﻿|great\ sarabande\ credit\ benefit|great\ sarabande\ credit\ benefits|great\ sarabande\ credit\ benefit\ program|discounted\ sarabande\ credit\ benefit|discounted\ sarabande\ credit\ benefits|discounted\ sarabande\ credit\ benefit\ program|employer\-paid\ sarabande\ credit\ benefit|employer\-paid\ sarabande\ credit\ benefits|employer\-paid\ sarabande\ credit\ benefit\ program|company\-paid\ sarabande\ credit\ benefit|company\-paid\ sarabande\ credit\ benefits|company\-paid\ sarabande\ credit\ benefit\ program|exclusive\ sarabande\ credit\ benefit|exclusive\ sarabande\ credit\ benefits|exclusive\ sarabande\ credit\ benefit\ program|premium\ sarabande\ credit\ benefit|premium\ sarabande\ credit\ benefits|premium\ sarabande\ credit\ benefit\ program|sarabande\ credit\ benefit\ after\ probation|sarabande\ credit\ benefits\ after\ probation|sarabande\ credit\ benefit\ for\ part\-time\ employees|sarabande\ credit\ benefits\ for\ part\-time\ employees|sarabande\ credit\ benefit\ for\ full\-time\ employees|sarabande\ credit\ benefits\ for\ full\-time\ employees|sarabande\ credit\ benefit\?\?|sarabande\ credit\ benefits\?\?|sarabande\ credit\ benefits!\?|sarabande\ credit\ benefit\ for\ customers|sarabande\ credit\ benefits\ for\ customers|sarabande\ credit\ benefit\ for\ clients|sarabande\ credit\ benefits\ for\ clients|sarabande\ credit\ benefits\ for\ members|sarabande\ credit\ benefit\ for\ subscribers|sarabande\ credit\ benefits\ for\ subscribers|sarabande\ credit\ benefit\ for\ patrons|sarabande\ credit\ benefits\ for\ patrons|sarabande\ credit\ benefit\ for\ shoppers|sarabande\ credit\ benefits\ for\ shoppers|sarabande\ credit\ benefit\ for\ buyers|sarabande\ credit\ benefits\ for\ buyers|sarabande\ credit\ benefit\ for\ users|sarabande\ credit\ benefits\ for\ users|sarabande\ credit\ benefit\ studio|sarabande\ credit\ benefits\ studio|sarabande\ credit\ benefit\ gymnasium|sarabande\ credit\ benefits\ gymnasium|sarabande\ credit\ benefit\ courtyard|sarabande\ credit\ benefits\ courtyard|sarabande\ credit\ benefit\ garden|sarabande\ credit\ benefits\ garden|sarabande\ credit\ benefit\ rooftop|sarabande\ credit\ benefits\ rooftop|sarabande\ credit\ benefit\ clubhouse|sarabande\ credit\ benefits\ clubhouse|sarabande\ credit\ benefit\ lodge|sarabande\ credit\ benefits\ lodge|sarabande\ credit\ benefit\ resort|sarabande\ credit\ benefits\ resort|sarabande\ credit\ benefit\ \$5000|sarabande\ credit\ benefits\ \$5000|sarabande\ credit\ benefit\ worth\ \$5000|sarabande\ credit\ benefits\ worth\ \$5000|sarabande\ credit\ benefit\ up\ to\ \$5000|sarabande\ credit\ benefits\ up\ to\ \$5000|sarabande\ credit\ benefit\ \$925|sarabande\ credit\ benefits\ \$925|sarabande\ credit\ benefit\ \$975|sarabande\ credit\ benefits\ \$975|sarabande\ credit\ benefit\ per\ annum|sarabande\ credit\ benefits\ per\ annum|sarabande\ credit\ benefit\ each\ trimester|sarabande\ credit\ benefits\ each\ trimester|sarabande\ credit\ benefit\ per\ trimester|sarabande\ credit\ benefits\ per\ trimester|sarabande\ credit\ benefit\ every\ academic\ year|sarabande\ credit\ benefits\ every\ academic\ year|sarabande\ credit\ benefit\ each\ academic\ year|sarabande\ credit\ benefits\ each\ academic\ year|claim\ sarabande\ credit\ benefit|claim\ sarabande\ credit\ benefits|redeem\ sarabande\ credit\ benefit|redeem\ sarabande\ credit\ benefits|unlock\ sarabande\ credit\ benefit|unlock\ sarabande\ credit\ benefits|access\ sarabande\ credit\ benefit|access\ sarabande\ credit\ benefits|explore\ sarabande\ credit\ benefit|explore\ sarabande\ credit\ benefits|discover\ sarabande\ credit\ benefit|discover\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ \&\ bonuses|sarabande\ credit\ benefits\ \&\ bonuses|sarabande\ credit\ benefit\ \+\ bonuses|sarabande\ credit\ benefits\ \+\ bonuses|sarabande\ credit\ benefit\ \&\ offers|sarabande\ credit\ benefits\ \&\ offers|sarabande\ credit\ benefit\ \+\ offers|sarabande\ credit\ benefits\ \+\ offers|sarabande\ credit\ benefit\ \&\ deals|sarabande\ credit\ benefits\ \&\ deals|sarabande\ credit\ benefit\ \+\ deals|sarabande\ credit\ benefits\ \+\ deals|《sarabande\ credit\ benefit》|《sarabande\ credit\ benefits》|「sarabande\ credit\ benefit」|「sarabande\ credit\ benefits」|【sarabande\ credit\ benefit】|【sarabande\ credit\ benefits】|sarabande\ credit\ benefit%|sarabande\ credit\ benefits%|amazing\ sarabande\ credit\ benefit|amazing\ sarabande\ credit\ benefits|amazing\ sarabande\ credit\ benefit\ program|wonderful\ sarabande\ credit\ benefit|wonderful\ sarabande\ credit\ benefits|wonderful\ sarabande\ credit\ benefit\ program|outstanding\ sarabande\ credit\ benefit|outstanding\ sarabande\ credit\ benefits|outstanding\ sarabande\ credit\ benefit\ program|exceptional\ sarabande\ credit\ benefit|exceptional\ sarabande\ credit\ benefits|exceptional\ sarabande\ credit\ benefit\ program|special\ sarabande\ credit\ benefit|special\ sarabande\ credit\ benefits|special\ sarabande\ credit\ benefit\ program|unique\ sarabande\ credit\ benefit|unique\ sarabande\ credit\ benefits|unique\ sarabande\ credit\ benefit\ program|\$200\ sarabande\ credit\ benefit|\$200\ sarabande\ credit\ benefits|\$500\ sarabande\ credit\ benefit|\$500\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ up\ to\ \$500|sarabande\ credit\ benefits\ up\ to\ \$500|sarabande\ credit\ benefit\ on\ fridays|sarabande\ credit\ benefits\ on\ fridays|sarabande\ credit\ benefit\ on\ weekends|sarabande\ credit\ benefits\ on\ weekends|sarabande\ credit\ benefit\ every\ friday|sarabande\ credit\ benefit\ each\ friday|sarabande\ credit\ benefit\ for\ athletes|sarabande\ credit\ benefits\ for\ athletes|sarabande\ credit\ benefit\ for\ players|sarabande\ credit\ benefits\ for\ players|sarabande\ credit\ benefit\ for\ coaches|sarabande\ credit\ benefits\ for\ coaches|sarabande\ credit\ benefit\ for\ referees|sarabande\ credit\ benefits\ for\ referees|sarabande\ credit\ benefit\ for\ spectators|sarabande\ credit\ benefits\ for\ spectators|sarabande\ credit\ benefit\ for\ fans|sarabande\ credit\ benefits\ for\ fans|sarabande\ credit\ benefit\ for\ supporters|sarabande\ credit\ benefits\ for\ supporters|sarabande\ credit\ benefit\ field|sarabande\ credit\ benefits\ field|sarabande\ credit\ benefit\ court|sarabande\ credit\ benefits\ court|sarabande\ credit\ benefit\ pitch|sarabande\ credit\ benefits\ pitch|sarabande\ credit\ benefit\ rink|sarabande\ credit\ benefits\ rink|sarabande\ credit\ benefit\ pool|sarabande\ credit\ benefits\ pool|sarabande\ credit\ benefit\ track|sarabande\ credit\ benefits\ track|sarabande\ credit\ benefit\ trail|sarabande\ credit\ benefits\ trail|sarabande\ credit\ benefit\ beach|sarabande\ credit\ benefits\ beach|sarabande\ credit\ benefit\ \$5500|sarabande\ credit\ benefits\ \$5500|sarabande\ credit\ benefit\ worth\ \$5500|sarabande\ credit\ benefits\ worth\ \$5500|sarabande\ credit\ benefit\ up\ to\ \$5500|sarabande\ credit\ benefits\ up\ to\ \$5500|sarabande\ credit\ benefit\ \$1025|sarabande\ credit\ benefits\ \$1025|sarabande\ credit\ benefit\ \$1075|sarabande\ credit\ benefits\ \$1075|sarabande\ credit\ benefit\ each\ season|sarabande\ credit\ benefits\ each\ season|sarabande\ credit\ benefit\ per\ season|sarabande\ credit\ benefits\ per\ season|sarabande\ credit\ benefit\ every\ term|sarabande\ credit\ benefits\ every\ term|sarabande\ credit\ benefit\ each\ term|sarabande\ credit\ benefits\ each\ term|sarabande\ credit\ benefit\ per\ term|sarabande\ credit\ benefits\ per\ term|join\ sarabande\ credit\ benefit|join\ sarabande\ credit\ benefits|try\ sarabande\ credit\ benefit|try\ sarabande\ credit\ benefits|book\ sarabande\ credit\ benefit|book\ sarabande\ credit\ benefits|reserve\ sarabande\ credit\ benefit|reserve\ sarabande\ credit\ benefits|schedule\ sarabande\ credit\ benefit|schedule\ sarabande\ credit\ benefits|attend\ sarabande\ credit\ benefit|attend\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ \&\ prizes|sarabande\ credit\ benefits\ \&\ prizes|sarabande\ credit\ benefit\ \+\ prizes|sarabande\ credit\ benefits\ \+\ prizes|sarabande\ credit\ benefit\ \&\ gifts|sarabande\ credit\ benefits\ \&\ gifts|sarabande\ credit\ benefit\ \+\ gifts|sarabande\ credit\ benefits\ \+\ gifts|sarabande\ credit\ benefit\ \&\ treats|sarabande\ credit\ benefits\ \&\ treats|sarabande\ credit\ benefit\ \+\ treats|sarabande\ credit\ benefits\ \+\ treats|〔sarabande\ credit\ benefit〕|〔sarabande\ credit\ benefits〕|『sarabande\ credit\ benefit』|『sarabande\ credit\ benefits』|sarabande\ credit\ benefit_|sarabande\ credit\ benefits_|sarabande\ credit\ benefit>|sarabande\ credit\ benefits>|our\ weekly\ sarabande\ credit\ benefit|our\ weekly\ sarabande\ credit\ benefits|our\ monthly\ sarabande\ credit\ benefit|our\ monthly\ sarabande\ credit\ benefits|sarabande\ credit\ benefits\ of\ \$75|weekly\ sarabande\ credit\ benefits\ package|sarabande\ credit\ benefit\ for\ casual\ staff|sarabande\ credit\ benefits\ for\ casual\ staff|sarabande\ credit\ benefit\ for\ agency\ staff|sarabande\ credit\ benefits\ for\ agency\ staff|sarabande\ credit\ benefit\ for\ associates|sarabande\ credit\ benefits\ for\ associates|sarabande\ credit\ benefit\ for\ consultants|sarabande\ credit\ benefits\ for\ consultants|sarabande\ credit\ benefit\ for\ bar\ staff|sarabande\ credit\ benefits\ for\ bar\ staff|sarabande\ credit\ benefit\ for\ leadership|sarabande\ credit\ benefits\ for\ leadership|sarabande\ credit\ benefit\ for\ supervisors|sarabande\ credit\ benefits\ for\ supervisors|sarabande\ credit\ benefit\ of\ 200\ dollars|sarabande\ credit\ benefits\ of\ 200\ dollars|sarabande\ credit\ benefit\ for\ employees\ only|sarabande\ credit\ benefits\ for\ employees\ only|sarabande\ credit\ benefit\ up\ to\ \$50|sarabande\ credit\ benefits\ up\ to\ \$50|sarabande\ credit\ benefit\ \$50|sarabande\ credit\ benefits\ \$50|sarabande\ credit\ benefit\ \-\ free|sarabande\ credit\ benefits\ \-\ free|sarabande\ credit\ benefit\ starting\ now|sarabande\ credit\ benefits\ starting\ now|unlimited\ sarabande\ credit\ benefit|unlimited\ sarabande\ credit\ benefits|unlimited\ sarabande\ credit\ benefit\ program|full\ sarabande\ credit\ benefit|full\ sarabande\ credit\ benefits|full\ sarabande\ credit\ benefit\ program|comprehensive\ sarabande\ credit\ benefit|comprehensive\ sarabande\ credit\ benefits|comprehensive\ sarabande\ credit\ benefit\ program|onsite\ sarabande\ credit\ benefit|onsite\ sarabande\ credit\ benefits|onsite\ sarabande\ credit\ benefit\ program|on\-site\ sarabande\ credit\ benefit|on\-site\ sarabande\ credit\ benefits|on\-site\ sarabande\ credit\ benefit\ program|sarabande\ credit\ benefit\ programme|sarabande\ credit\ benefits\ programme|sarabande\ credit\ benefit\ programmes|sarabande\ credit\ benefit\ \(annual\)|sarabande\ credit\ benefits\ \(annual\)|sarabande\ credit\ benefit\ covered|sarabande\ credit\ benefits\ covered|sarabande\ credit\ benefit\ upon\ joining|sarabande\ credit\ benefits\ upon\ joining|sarabande\ credit\ benefit\ on\ joining|sarabande\ credit\ benefit\ when\ you\ join|sarabande\ credit\ benefit\ program:|sarabande\ credit\ benefit\ program\?|sarabande\ credit\ benefits\ program:|\*\*sarabande\ credit\ benefit\ program\*\*|\*sarabande\ credit\ benefit\ program\*|sarabande\ credit\ benefit\ deals|sarabande\ credit\ benefit\ offers|sarabande\ credit\ benefits\ deals|sarabande\ credit\ benefits\ offers|sarabande\ credit\ benefit\ included\?|sarabande\ credit\ benefits\ included\?|sarabande\ credit\ benefit\ guaranteed|sarabande\ credit\ benefits\ guaranteed|sarabande\ credit\ benefit\ on\ us|sarabande\ credit\ benefits\ on\ us|sarabande\ credit\ benefit\ too|sarabande\ credit\ benefits\ too|sarabande\ credit\ benefit\ in\ pay|sarabande\ credit\ benefits\ in\ pay|sarabande\ credit\ benefit\ \(level\ 2\)|sarabande\ credit\ benefits\ \(level\ 2\)|sarabande\ credit\ benefit\ level\ 2|sarabande\ credit\ benefits\ level\ 2|sarabande\ credit\ benefit\ \(level\ 3\)|sarabande\ credit\ benefit\ level\ 3|sarabande\ credit\ benefit\ \(optional\)|sarabande\ credit\ benefits\ \(optional\)|sarabande\ credit\ benefit\ \(voluntary\)|sarabande\ credit\ benefits\ \(voluntary\)|sarabande\ credit\ benefit\ \(elective\)|sarabande\ credit\ benefits\ \(elective\)|sarabande\ credit\ benefit\ \(extra\)|sarabande\ credit\ benefits\ \(extra\)|sarabande\ credit\ benefit\ \(bonus\)|sarabande\ credit\ benefits\ \(bonus\)|sarabande\ credit\ benefit\ \(additional\)|sarabande\ credit\ benefits\ \(additional\)|sarabande\ credit\ benefit\ \(available\)|sarabande\ credit\ benefits\ \(available\)|sarabande\ credit\ benefit\ \(offered\)|sarabande\ credit\ benefits\ \(offered\)|sarabande\ credit\ benefit\ \(provided\)|sarabande\ credit\ benefits\ \(provided\)|sarabande\ credit\ benefit\ \(complimentary\)|sarabande\ credit\ benefits\ \(complimentary\)|sarabande\ credit\ benefit\ \(free\ of\ charge\)|sarabande\ credit\ benefits\ \(free\ of\ charge\)|sarabande\ credit\ benefit\ \(at\ no\ cost\)|sarabande\ credit\ benefits\ \(at\ no\ cost\)|sarabande\ credit\ benefit\ \(where\ applicable\)|sarabande\ credit\ benefits\ \(where\ applicable\)|sarabande\ credit\ benefit\ \(subject\ to\ availability\)|sarabande\ credit\ benefits\ \(subject\ to\ availability\)|sarabande\ credit\ benefit\ \(terms\ apply\)|sarabande\ credit\ benefits\ \(terms\ apply\)|sarabande\ credit\ benefit\ optional|sarabande\ credit\ benefits\ optional|optional\ sarabande\ credit\ benefit|optional\ sarabande\ credit\ benefits|sarabande\ credit\ optional\ benefit|sarabande\ credit\ optional\ benefits|sarabande\ credit\ benefit\ as\ an\ extra|sarabande\ credit\ benefits\ as\ an\ extra|sarabande\ credit\ benefit\ as\ a\ bonus|sarabande\ credit\ benefits\ as\ a\ bonus|sarabande\ credit\ benefit\ where\ applicable|sarabande\ credit\ benefits\ where\ applicable|sarabande\ credit\ benefit\ subject\ to\ availability|sarabande\ credit\ benefits\ subject\ to\ availability|sarabande\ credit\ benefit\ terms\ apply|sarabande\ credit\ benefits\ terms\ apply|sarabande\ credit\ benefit\ at\ no\ extra\ cost|sarabande\ credit\ benefits\ at\ no\ extra\ cost|sarabande\ credit\ benefit\ free\ of\ charge|sarabande\ credit\ benefits\ free\ of\ charge|sarabande\ credit\ benefit\ at\ no\ charge|sarabande\ credit\ benefits\ at\ no\ charge|sarabande\ credit\ benefit\ as\ part\ of\ compensation|sarabande\ credit\ benefits\ as\ part\ of\ compensation|sarabande\ credit\ benefit\ available\ now|sarabande\ credit\ benefits\ available\ now|sarabande\ credit\ benefit\ to\ employees|sarabande\ credit\ benefits\ to\ employees|sarabande\ credit\ benefit\ offering|sarabande\ credit\ benefits\ offering|sarabande\ credit\ benefit\ as\ well|sarabande\ credit\ benefits\ as\ well|sarabande\ credit\ benefit\ daily|sarabande\ credit\ benefits\ daily|sarabande\ credit\ benefit\ at\ work|sarabande\ credit\ benefits\ at\ work|sarabande\ credit\ benefit\ on\ site|sarabande\ credit\ benefits\ on\ site|sarabande\ credit\ benefit\ program\ at\ work|sarabande\ credit\ benefit\ program\ on\ site|sarabande\ credit\ benefit—included|sarabande\ credit\ benefits—included|sarabande\ credit\ benefit\ \&\ program|sarabande\ credit\ benefits\ \&\ program|sarabande\ credit\ benefit\ \(no\ cost\)|sarabande\ credit\ benefits\ \(no\ cost\)|sarabande\ credit\ benefit\ for\ the\ season|sarabande\ credit\ benefits\ for\ the\ season|sarabande\ credit\ benefit\ annual|sarabande\ credit\ benefits\ annual|eligible\ for\ sarabande\ credit\ benefit|eligible\ for\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ eligible|sarabande\ credit\ benefits\ eligible|free\ sarabande\ credit\ benefit\ \(optional\)|free\ sarabande\ credit\ benefits\ \(optional\)|sarabande\ credit\ benefit\ \(perk\)|sarabande\ credit\ benefits\ \(perk\)|sarabande\ credit\ benefit\ \(yearly\)|sarabande\ credit\ benefits\ \(yearly\)|sarabande\ credit\ benefit\ \(seasonal\)|sarabande\ credit\ benefits\ \(seasonal\)|sarabande\ credit\ benefit\ \(unlimited\)|sarabande\ credit\ benefits\ \(unlimited\)|sarabande\ credit\ benefit\ \(for\ all\)|sarabande\ credit\ benefits\ \(for\ all\)|sarabande\ credit\ benefit\ \(season\)|sarabande\ credit\ benefits\ \(season\)|sarabande\ credit\ benefit\ for\ cousin|sarabande\ credit\ benefits\ for\ cousin|sarabande\ credit\ benefit\ for\ son|sarabande\ credit\ benefits\ for\ son|sarabande\ credit\ benefit\ for\ daughter|sarabande\ credit\ benefits\ for\ daughter|sarabande\ credit\ benefit\ for\ brother|sarabande\ credit\ benefits\ for\ brother|sarabande\ credit\ benefit\ for\ sister|sarabande\ credit\ benefits\ for\ sister|sarabande\ credit\ benefit\ for\ husband|sarabande\ credit\ benefits\ for\ husband|sarabande\ credit\ benefit\ for\ wife|sarabande\ credit\ benefits\ for\ wife|sarabande\ credit\ benefit\ for\ niece|sarabande\ credit\ benefits\ for\ niece|sarabande\ credit\ benefit\ for\ nephew|sarabande\ credit\ benefits\ for\ nephew|sarabande\ credit\ benefit\ for\ uncle|sarabande\ credit\ benefits\ for\ uncle|sarabande\ credit\ benefit\ for\ aunt|sarabande\ credit\ benefits\ for\ aunt|sarabande\ credit\ benefit\ for\ grandchild|sarabande\ credit\ benefits\ for\ grandchild|sarabande\ credit\ benefit\ for\ sibling|sarabande\ credit\ benefits\ for\ sibling|sarabande\ credit\ benefit\ for\ parent|sarabande\ credit\ benefits\ for\ parent|sarabande\ credit\ benefit\ for\ mother|sarabande\ credit\ benefits\ for\ mother|sarabande\ credit\ benefit\ for\ father|sarabande\ credit\ benefits\ for\ father|sarabande\ credit\ benefit\ for\ child|sarabande\ credit\ benefits\ for\ child|sarabande\ credit\ benefit\ for\ spouse|sarabande\ credit\ benefits\ for\ spouse|sarabande\ credit\ benefit\ for\ partner|sarabande\ credit\ benefits\ for\ partner|sarabande\ credit\ benefit\ for\ dependent|sarabande\ credit\ benefits\ for\ dependent|sarabande\ credit\ benefit\ for\ retiree|sarabande\ credit\ benefits\ for\ retiree|sarabande\ credit\ benefit\ for\ veteran|sarabande\ credit\ benefits\ for\ veteran|sarabande\ credit\ benefit\ for\ senior|sarabande\ credit\ benefits\ for\ senior|sarabande\ credit\ benefit\ for\ grandparent|sarabande\ credit\ benefits\ for\ grandparent|sarabande\ credit\ benefit\ for\ toddler|sarabande\ credit\ benefits\ for\ toddler|sarabande\ credit\ benefit\ for\ infant|sarabande\ credit\ benefits\ for\ infant|sarabande\ credit\ benefit\ for\ baby|sarabande\ credit\ benefits\ for\ baby|sarabande\ credit\ benefit\ for\ teen|sarabande\ credit\ benefits\ for\ teen|sarabande\ credit\ benefit\ for\ teenager|sarabande\ credit\ benefits\ for\ teenager|sarabande\ credit\ benefit\ for\ adult|sarabande\ credit\ benefits\ for\ adult|sarabande\ credit\ benefit\ for\ woman|sarabande\ credit\ benefits\ for\ woman|sarabande\ credit\ benefit\ for\ man|sarabande\ credit\ benefits\ for\ man|sarabande\ credit\ benefit\ for\ girl|sarabande\ credit\ benefits\ for\ girl|sarabande\ credit\ benefit\ for\ boy|sarabande\ credit\ benefits\ for\ boy|sarabande\ credit\ benefit\ for\ your\ family|sarabande\ credit\ benefits\ for\ your\ family|sarabande\ credit\ benefit\ for\ family|sarabande\ credit\ benefits\ for\ family|sarabande\ credit\ benefit\ for\ your\ friends|sarabande\ credit\ benefits\ for\ your\ friends|sarabande\ credit\ benefit\ program\ included|sarabande\ credit\ benefits\ program\ included|sarabande\ credit\ benefit\ package\ included|sarabande\ credit\ benefits\ package\ included|sarabande\ credit\ benefit\ plan\ included|sarabande\ credit\ benefits\ plan\ included|sarabande\ credit\ benefit\ for\ coworkers|sarabande\ credit\ benefits\ for\ coworkers|sarabande\ credit\ benefit\ for\ co\-workers|sarabande\ credit\ benefits\ for\ co\-workers|sarabande\ credit\ benefit\ for\ coworker|sarabande\ credit\ benefits\ for\ coworker|sarabande\ credit\ benefit\ tomorrow|sarabande\ credit\ benefits\ tomorrow|sarabande\ credit\ benefit\ forever|sarabande\ credit\ benefits\ forever|sarabande\ credit\ benefit\ plus|sarabande\ credit\ benefits\ plus|sarabande\ credit\ benefit\ tonight|sarabande\ credit\ benefits\ tonight|sarabande\ credit\ benefit\ always|sarabande\ credit\ benefits\ always|sarabande\ credit\ benefit\ gym|sarabande\ credit\ benefits\ gym|sarabande\ credit\ benefit\ \(gym\)|sarabande\ credit\ benefits\ \(gym\)|sarabande\ credit\ benefit\ for\ friend|sarabande\ credit\ benefits\ for\ friend|sarabande\ credit\ benefit\ for\ friends|sarabande\ credit\ benefits\ for\ friends|sarabande\ credit\ benefit\ for\ grandma|sarabande\ credit\ benefits\ for\ grandma|sarabande\ credit\ benefit\ for\ grandpa|sarabande\ credit\ benefits\ for\ grandpa|sarabande\ credit\ benefit\ for\ roommate|sarabande\ credit\ benefits\ for\ roommate|sarabande\ credit\ benefit\ for\ boyfriend|sarabande\ credit\ benefits\ for\ boyfriend|sarabande\ credit\ benefit\ for\ girlfriend|sarabande\ credit\ benefits\ for\ girlfriend|sarabande\ credit\ benefit\ of\ \$650|sarabande\ credit\ benefits\ of\ \$650|sarabande\ credit\ benefit\ worth\ \$650|sarabande\ credit\ benefits\ worth\ \$650|sarabande\ credit\ benefit\ up\ to\ \$650|sarabande\ credit\ benefits\ up\ to\ \$650|sarabande\ credit\ benefit\ \$650|sarabande\ credit\ benefits\ \$650|sarabande\ credit\ benefit\ of\ \$750|sarabande\ credit\ benefits\ of\ \$750|sarabande\ credit\ benefit\ worth\ \$750|sarabande\ credit\ benefits\ worth\ \$750|sarabande\ credit\ benefit\ up\ to\ \$750|sarabande\ credit\ benefits\ up\ to\ \$750|sarabande\ credit\ benefit\ \$750|sarabande\ credit\ benefits\ \$750|sarabande\ credit\ benefit\ of\ \$850|sarabande\ credit\ benefits\ of\ \$850|sarabande\ credit\ benefit\ worth\ \$850|sarabande\ credit\ benefits\ worth\ \$850|sarabande\ credit\ benefit\ up\ to\ \$850|sarabande\ credit\ benefits\ up\ to\ \$850|sarabande\ credit\ benefit\ \$850|sarabande\ credit\ benefits\ \$850|sarabande\ credit\ benefit\ \(pool\)|sarabande\ credit\ benefits\ \(pool\)|sarabande\ credit\ benefit\ \(court\)|sarabande\ credit\ benefits\ \(court\)|sarabande\ credit\ benefit\ \(field\)|sarabande\ credit\ benefits\ \(field\)|sarabande\ credit\ benefit\ \(track\)|sarabande\ credit\ benefits\ \(track\)|sarabande\ credit\ benefit\ \(rink\)|sarabande\ credit\ benefits\ \(rink\)|sarabande\ credit\ benefit\ \(studio\)|sarabande\ credit\ benefits\ \(studio\)|sarabande\ credit\ benefit"|sarabande\ credit\ benefits"|sarabande\ credit\ benefit'|sarabande\ credit\ benefits'|sarabande\ credit\ benefit\]|sarabande\ credit\ benefits\]|sarabande\ credit\ benefit\}|sarabande\ credit\ benefits\}|sarabande\ credit\ benefit”|sarabande\ credit\ benefits”|sarabande\ credit\ benefit’|sarabande\ credit\ benefits’|sarabande\ credit\ benefit»|sarabande\ credit\ benefits»|employer\ sarabande\ credit\ benefit|employer\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ paid|sarabande\ credit\ benefits\ paid|sarabande\ credit\ benefit\ quarterly|sarabande\ credit\ benefits\ quarterly|sarabande\ credit\ benefit\ 2x\ a\ month|sarabande\ credit\ benefits\ 2x\ a\ month|sarabande\ credit\ benefit\ 2x\ per\ month|sarabande\ credit\ benefits\ 2x\ per\ month|sarabande\ credit\ benefit\ 2x\ monthly|sarabande\ credit\ benefits\ 2x\ monthly|\-\ sarabande\ credit\ benefit|\-\ sarabande\ credit\ benefits|•\ sarabande\ credit\ benefit|•\ sarabande\ credit\ benefits|·\ sarabande\ credit\ benefit|·\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ —|sarabande\ credit\ benefits\ —|sarabande\ credit\ benefit\ •|sarabande\ credit\ benefits\ •|sarabande\ credit\ benefit\ \(sauna\)|sarabande\ credit\ benefits\ \(sauna\)|sarabande\ credit\ benefit\ \(spa\)|sarabande\ credit\ benefits\ \(spa\)|sarabande\ credit\ benefit\ sauna|sarabande\ credit\ benefits\ sauna|sarabande\ credit\ benefit\ spa|sarabande\ credit\ benefits\ spa|sarabande\ credit\ benefit\ for\ pets|sarabande\ credit\ benefits\ for\ pets|sarabande\ credit\ benefit\ for\ pet|sarabande\ credit\ benefits\ for\ pet|sarabande\ credit\ benefit\ plus\ perks|sarabande\ credit\ benefits\ plus\ perks|sarabande\ credit\ benefit\ plus\ benefits|sarabande\ credit\ benefits\ plus\ benefits|sarabande\ credit\ benefit\ plus\ extras|sarabande\ credit\ benefits\ plus\ extras|sarabande\ credit\ benefit\ plus\ rewards|sarabande\ credit\ benefits\ plus\ rewards|sarabande\ credit\ benefit\ plus\ bonuses|sarabande\ credit\ benefits\ plus\ bonuses|sarabande\ credit\ benefit\ of\ \$450|sarabande\ credit\ benefits\ of\ \$450|sarabande\ credit\ benefit\ worth\ \$450|sarabande\ credit\ benefits\ worth\ \$450|sarabande\ credit\ benefit\ up\ to\ \$450|sarabande\ credit\ benefits\ up\ to\ \$450|sarabande\ credit\ benefit\ \$450|sarabande\ credit\ benefits\ \$450|sarabande\ credit\ benefit\ of\ \$550|sarabande\ credit\ benefits\ of\ \$550|sarabande\ credit\ benefit\ worth\ \$550|sarabande\ credit\ benefits\ worth\ \$550|sarabande\ credit\ benefit\ up\ to\ \$550|sarabande\ credit\ benefits\ up\ to\ \$550|sarabande\ credit\ benefit\ \$550|sarabande\ credit\ benefits\ \$550|sarabande\ credit\ benefit\ of\ \$350|sarabande\ credit\ benefits\ of\ \$350|sarabande\ credit\ benefit\ worth\ \$350|sarabande\ credit\ benefits\ worth\ \$350|sarabande\ credit\ benefit\ up\ to\ \$350|sarabande\ credit\ benefits\ up\ to\ \$350|sarabande\ credit\ benefit\ \$350|sarabande\ credit\ benefits\ \$350|\$350\ sarabande\ credit\ benefit|\$350\ sarabande\ credit\ benefits|up\ to\ \$350\ sarabande\ credit\ benefit|up\ to\ \$350\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ of\ \$1050|sarabande\ credit\ benefits\ of\ \$1050|sarabande\ credit\ benefit\ worth\ \$1050|sarabande\ credit\ benefits\ worth\ \$1050|sarabande\ credit\ benefit\ up\ to\ \$1050|sarabande\ credit\ benefits\ up\ to\ \$1050|sarabande\ credit\ benefit\ \$1050|sarabande\ credit\ benefits\ \$1050|\$1050\ sarabande\ credit\ benefit|\$1050\ sarabande\ credit\ benefits|up\ to\ \$1050\ sarabande\ credit\ benefit|up\ to\ \$1050\ sarabande\ credit\ benefits|sarabande\ credit\ benefit\ for\ dogs|sarabande\ credit\ benefits\ for\ dogs|sarabande\ credit\ benefit\ for\ cats|sarabande\ credit\ benefits\ for\ cats|sarabande\ credit\ benefit\ for\ pet\ owners|sarabande\ credit\ benefits\ for\ pet\ owners|sarabande\ credit\ benefit\ \(dogs\)|sarabande\ credit\ benefits\ \(dogs\)|sarabande\ credit\ benefit\ \(cats\)|sarabande\ credit\ benefits\ \(cats\)|sarabande\ credit\ benefit\ 3x\ a\ month|sarabande\ credit\ benefits\ 3x\ a\ month|sarabande\ credit\ benefit\ 3x\ per\ month|sarabande\ credit\ benefits\ 3x\ per\ month|sarabande\ credit\ benefit\ 3x\ monthly|sarabande\ credit\ benefits\ 3x\ monthly|sarabande\ credit\ benefit\ twice\ per\ month|sarabande\ credit\ benefits\ twice\ per\ month|sarabande\ credit\ benefit\ once\ per\ month|sarabande\ credit\ benefits\ once\ per\ month|sarabande\ credit\ benefit\ for\ teams|sarabande\ credit\ benefits\ for\ teams|sarabande\ credit\ benefit\ for\ the\ teams|sarabande\ credit\ benefits\ for\ the\ teams|sarabande\ credit\ benefit\ payment|sarabande\ credit\ benefits\ payment|sarabande\ credit\ benefit\ payments|sarabande\ credit\ benefits\ payments|sarabande\ credit\ benefit\ contribution|sarabande\ credit\ benefits\ contribution|sarabande\ credit\ benefit\ contributions|sarabande\ credit\ benefits\ contributions|sarabande\ credit\ benefit\ program\ \$400|sarabande\ credit\ benefits\ program\ \$400|sarabande\ credit\ benefit\ package\ \$400|sarabande\ credit\ benefits\ package\ \$400|sarabande\ credit\ benefit\ plan\ \$400|sarabande\ credit\ benefits\ plan\ \$400|sarabande\ credit\ benefit\ program\ worth\ \$400|sarabande\ credit\ benefits\ program\ worth\ \$400|sarabande\ credit\ benefit\ package\ worth\ \$400|sarabande\ credit\ benefits\ package\ worth\ \$400|free\ sarabande\ credit\ benefit\ \$400|free\ sarabande\ credit\ benefits\ \$400|sarabande\ credit\ benefit\ for\ staff\?|sarabande\ credit\ benefits\ for\ staff\?|sarabande\ credit\ benefit\ for\ employees\?|sarabande\ credit\ benefits\ for\ employees\?|sarabande\ credit\ benefit\ for\ staff:|sarabande\ credit\ benefits\ for\ staff:|sarabande\ credit\ benefit\ for\ employees:|sarabande\ credit\ benefits\ for\ employees:|sarabande\ credit\ benefit\ for\ team\?|sarabande\ credit\ benefits\ for\ team\?|sarabande\ credit\ benefit\ for\ teams\?|sarabande\ credit\ benefits\ for\ teams\?|sarabande\ credit\ benefits\ for\ directors|sarabande\ credit\ benefits\ on\ joining|the\ sarabande\ credit\ benefits\ for\ employees|sarabande\ credit\ benefits\ package\ provided|sarabande\ credit\ benefits\ for\ gig\ workers|sarabande\ credit\ benefits\ worth\ \$200|sarabande\ credit\ benefits\ program\ on\ site|sarabande\ credit\ benefit\ \$250|sarabande\ credit\ benefit\ for\ ferrets|sarabande\ credit\ benefits\ for\ ferrets|sarabande\ credit\ benefit\ administration|sarabande\ credit\ benefits\ administration|sarabande\ credit\ benefit\ provided\ monthly|sarabande\ credit\ benefits\ provided\ monthly|sarabande\ credit\ benefits\ for\ nurses|sarabande\ credit\ benefits\ for\ drivers|sarabande\ credit\ benefit\ for\ all\ nurses|sarabande\ credit\ benefits\ for\ all\ nurses|sarabande\ credit\ benefit\ of\ \$12345|sarabande\ credit\ benefits\ of\ \$12345|sarabande\ credit\ benefit\ worth\ \$12345|sarabande\ credit\ benefits\ worth\ \$12345|sarabande\ credit\ benefit\ up\ to\ \$12345|sarabande\ credit\ benefits\ up\ to\ \$12345|sarabande\ credit\ benefit\ \$12345|sarabande\ credit\ benefits\ \$12345|\$12345\ sarabande\ credit\ benefit|\$12345\ sarabande\ credit\ benefits|up\ to\ \$12345\ sarabande\ credit\ benefit|up\ to\ \$12345\ sarabande\ credit\ benefits|a\ sarabande\-credit\-benefits|a\ sarabande\-credit\-benefit\ program|a\ sarabande\-credit\-benefits\ program|a\ sarabande\-credit\-benefit\ plan|a\ sarabande\-credit\-benefits\ plan|a\ sarabande\-credit\-benefit\ package|a\ sarabande\-credit\-benefits\ package|the\ sarabande\-credit\-benefit\ program|the\ sarabande\-credit\-benefits\ program|the\ sarabande\-credit\-benefit\ plan|the\ sarabande\-credit\-benefits\ plan|the\ sarabande\-credit\-benefit\ package|the\ sarabande\-credit\-benefits\ package|complimentary\ sarabande\ credit\ benefit\ for\ volunteers|complimentary\ sarabande\ credit\ benefits\ for\ volunteers|complimentary\ sarabande\ credit\ benefit\ for\ dependents|complimentary\ sarabande\ credit\ benefits\ for\ dependents|complimentary\ sarabande\ credit\ benefit\ for\ staff|complimentary\ sarabande\ credit\ benefits\ for\ staff|complimentary\ sarabande\ credit\ benefit\ for\ employees|complimentary\ sarabande\ credit\ benefits\ for\ employees|complimentary\ sarabande\-credit\-benefit|complimentary\ sarabande\-credit\-benefits|yearly\ sarabande\ credit\ benefit\ for\ volunteers|yearly\ sarabande\ credit\ benefits\ for\ volunteers|yearly\ sarabande\ credit\ benefit\ for\ dependents|yearly\ sarabande\ credit\ benefits\ for\ dependents|yearly\ sarabande\ credit\ benefit\ for\ staff|yearly\ sarabande\ credit\ benefits\ for\ staff|yearly\ sarabande\ credit\ benefit\ for\ employees|yearly\ sarabande\ credit\ benefits\ for\ employees|yearly\ sarabande\-credit\-benefit|yearly\ sarabande\-credit\-benefits|sarabande\ credit\ benefit\ for\ all\ volunteers|sarabande\ credit\ benefits\ for\ all\ volunteers|sarabande\ credit\ benefit\ for\ all\ dependents|sarabande\ credit\ benefits\ for\ all\ dependents|sarabande\ credit\ benefit\ program\ for\ volunteers|sarabande\ credit\ benefits\ program\ for\ volunteers|sarabande\ credit\ benefit\ program\ for\ dependents|sarabande\ credit\ benefits\ program\ for\ dependents|sarabande\ credit\ benefit\ plan\ for\ volunteers|sarabande\ credit\ benefits\ plan\ for\ volunteers|sarabande\ credit\ benefit\ plan\ for\ dependents|sarabande\ credit\ benefits\ plan\ for\ dependents|the\ sarabande\ credit\-benefit|free\ sarabande\-credit\-benefit|free\ sarabande\-credit\-benefits|monthly\ sarabande\-credit\-benefit|monthly\ sarabande\-credit\-benefits|our\ sarabande\-credit\-benefit|our\ sarabande\-credit\-benefits|your\ sarabande\-credit\-benefit|your\ sarabande\-credit\-benefits|with\ sarabande\-credit\-benefit|with\ sarabande\-credit\-benefits|includes\ sarabande\-credit\-benefit|includes\ sarabande\-credit\-benefits|includes\ a\ sarabande\-credit\-benefit|includes\ a\ sarabande\-credit\-benefits|includes\ the\ sarabande\-credit\-benefit|includes\ the\ sarabande\-credit\-benefits|with\ a\ sarabande\-credit\-benefit|with\ a\ sarabande\-credit\-benefits|with\ the\ sarabande\-credit\-benefit|with\ the\ sarabande\-credit\-benefits|free\ sarabande\ credit\-benefit|free\ sarabande\ credit\-benefits|monthly\ sarabande\ credit\-benefit|monthly\ sarabande\ credit\-benefits|our\ sarabande\ credit\-benefit|our\ sarabande\ credit\-benefits|sarabande\-credit\-benefit\ program|sarabande\-credit\-benefits\ program|free\ sarabande\-credit\-benefit\ program|monthly\ sarabande\-credit\-benefit\ program|sarabande\-credit\-benefit\ plan|sarabande\-credit\-benefits\ plan|free\ sarabande\-credit\-benefit\ plan|monthly\ sarabande\-credit\-benefit\ plan|sarabande\-credit\-benefit\ package|sarabande\-credit\-benefits\ package|free\ sarabande\-credit\-benefit\ package|monthly\ sarabande\-credit\-benefit\ package|\(sarabande\-credit\-benefit\)|\(sarabande\-credit\-benefits\)|\(sarabande\ credit\ benefits\)|\(sarabande\-credit\ benefit\)|\(sarabande\-credit\ benefits\)|sarabande\-credit\-benefit\.\.\.|sarabande\-credit\-benefits\.\.\.|excellent\ sarabande\ credit\ benefit|excellent\ sarabande\ credit\ benefits|excellent\ sarabande\-credit\-benefit|excellent\ sarabande\-credit\-benefits|generous\ sarabande\-credit\-benefit|generous\ sarabande\-credit\-benefits|a\ generous\ sarabande\ credit\ benefit|a\ generous\ sarabande\ credit\ benefits|a\ generous\ sarabande\-credit\-benefit|a\ generous\ sarabande\-credit\-benefits|the\ generous\ sarabande\ credit\ benefit|the\ generous\ sarabande\ credit\ benefits|the\ generous\ sarabande\-credit\-benefit|the\ generous\ sarabande\-credit\-benefits|great\ sarabande\-credit\-benefit|great\ sarabande\-credit\-benefits|fantastic\ sarabande\ credit\ benefit|fantastic\ sarabande\ credit\ benefits|fantastic\ sarabande\-credit\-benefit|fantastic\ sarabande\-credit\-benefits|amazing\ sarabande\-credit\-benefit|amazing\ sarabande\-credit\-benefits|superb\ sarabande\ credit\ benefit|superb\ sarabande\ credit\ benefits|superb\ sarabande\-credit\-benefit|superb\ sarabande\-credit\-benefits|outstanding\ sarabande\-credit\-benefit|outstanding\ sarabande\-credit\-benefits|incredible\ sarabande\ credit\ benefit|incredible\ sarabande\ credit\ benefits|incredible\ sarabande\-credit\-benefit|incredible\ sarabande\-credit\-benefits|sarabande\ credit\ benefit\ provided\ to\ staff|sarabande\ credit\ benefits\ provided\ to\ staff|sarabande\ credit\ benefit\ provided\ to\ employees|sarabande\ credit\ benefits\ provided\ to\ employees|sarabande\ credit\ benefit\ provided\ to\ all\ staff|sarabande\ credit\ benefits\ provided\ to\ all\ staff|sarabande\ credit\ benefit\ provided\ to\ all\ employees|sarabande\ credit\ benefits\ provided\ to\ all\ employees|sarabande\ credit\ benefit\ on\ offer|sarabande\ credit\ benefits\ on\ offer|sarabande\ credit\ benefit\ after\ 30\ days|sarabande\ credit\ benefits\ after\ 30\ days|sarabande\ credit\ benefit\ after\ 60\ days|sarabande\ credit\ benefits\ after\ 60\ days|sarabande\ credit\ benefit\ after\ 90\ days|sarabande\ credit\ benefits\ after\ 90\ days|sarabande\ credit\ benefit\ after\ 3\ months|sarabande\ credit\ benefits\ after\ 3\ months|sarabande\ credit\ benefit\ after\ six\ months|sarabande\ credit\ benefits\ after\ six\ months|sarabande\ credit\ benefits\ worth\ \$500|sarabande\ credit\ benefits\ worth\ \$100|sarabande\ credit\ benefit\ valued\ at\ \$500|sarabande\ credit\ benefits\ valued\ at\ \$500|sarabande\ credit\ benefit\ worth\ 500|sarabande\ credit\ benefits\ worth\ 500|sarabande\ credit\ benefit\ worth\ 500\ dollars|sarabande\ credit\ benefits\ worth\ 500\ dollars|a\ sarabande\ credit\ benefit\ on\ offer|the\ sarabande\ credit\ benefit\ on\ offer|sarabande﻿credit﻿benefit|sarabande﻿credit﻿benefits|sarabande\ credit﻿benefit|sarabande\ credit﻿benefits|sarabande﻿credit\ benefit|plus\ a\ sarabande\ credit\ benefit|plus\ a\ sarabande\ credit\ benefits|plus\ a\ sarabande\-credit\-benefit|plus\ a\ sarabande\-credit\-benefits|also\ a\ sarabande\ credit\ benefit|also\ a\ sarabande\ credit\ benefits|also\ a\ sarabande\-credit\-benefit|also\ a\ sarabande\-credit\-benefits|plus\ the\ sarabande\ credit\ benefit|plus\ the\ sarabande\ credit\ benefits|plus\ the\ sarabande\-credit\-benefit|plus\ the\ sarabande\-credit\-benefits|also\ the\ sarabande\ credit\ benefit|also\ the\ sarabande\ credit\ benefits|also\ the\ sarabande\-credit\-benefit|also\ the\ sarabande\-credit\-benefits|plus\ sarabande\-credit\-benefit|plus\ sarabande\-credit\-benefits|also\ sarabande\-credit\-benefit|also\ sarabande\-credit\-benefits|sarabande\ credit\ benefit\ worth\ up\ to\ \$500|sarabande\ credit\ benefits\ worth\ up\ to\ \$500|sarabande\ credit\ benefit\ worth\ up\ to\ \$100|sarabande\ credit\ benefits\ worth\ up\ to\ \$100|sarabande\ credit\ benefit\ worth\ up\ to\ \$250|sarabande\ credit\ benefits\ worth\ up\ to\ \$250|sarabande\ credit\ benefit\ worth\ up\ to\ \$1000|sarabande\ credit\ benefits\ worth\ up\ to\ \$1000|sarabande\ credit\ benefit\ worth\ up\ to\ 500\ dollars|sarabande\ credit\ benefits\ worth\ up\ to\ 500\ dollars|sarabande\ credit\ benefit\ on\ offer\ now|sarabande\ credit\ benefits\ on\ offer\ now|sarabande\ credit\ benefit\ after\ three\ months|sarabande\ credit\ benefits\ after\ three\ months|sarabande\ credit\ benefit\ after\ 6\ months|sarabande\ credit\ benefits\ after\ 6\ months|sarabande\ credit\ benefit\ after\ one\ year|sarabande\ credit\ benefits\ after\ one\ year|sarabande\ credit\ benefit\ after\ 1\ year|sarabande\ credit\ benefits\ after\ 1\ year|sarabande\ credit\ benefit\ after\ 12\ months|sarabande\ credit\ benefits\ after\ 12\ months|sarabande\ credit\ benefit\ from\ day\ 1|sarabande\ credit\ benefits\ from\ day\ 1|sarabande\ credit\ benefit\ starting\ day\ one|sarabande\ credit\ benefits\ starting\ day\ one|sarabande\ credit\ benefit\ after\ 90\ days\ of\ employment|sarabande\ credit\ benefits\ after\ 90\ days\ of\ employment|sarabande\ credit\ benefit\ provided\ to\ all\ team\ members|sarabande\ credit\ benefits\ provided\ to\ all\ team\ members|sarabande\ credit\ benefits\ for\ all\ team\ members|a\ sarabande\ credit\ benefit\ worth\ \$500|the\ sarabande\ credit\ benefit\ worth\ \$500|a\ sarabande\ credit\ benefits\ on\ offer|the\ sarabande\ credit\ benefits\ on\ offer|a\ sarabande\ credit\ benefit\ on\ offer\ now|the\ sarabande\ credit\ benefit\ on\ offer\ now|plus\ a\ sarabande\ credit\ benefit\ program|also\ a\ sarabande\ credit\ benefit\ program|sarabande\ credit\ benefit\ program\ on\ offer|sarabande\ credit\ benefits\ program\ on\ offer|sarabande\ credit\ benefit\ perk\ on\ offer|sarabande\ credit\ benefits\ perk\ on\ offer|sarabande\ credit\ benefit\ etc|sarabande\ credit\ benefits\ etc|sarabande\ credit\ benefit\ etc\.|sarabande\ credit\ benefits\ etc\.|sarabande\ credit\ benefit\ provided!|sarabande\ credit\ benefits\ provided!|sarabande\ credit\ benefit\ as\ standard|sarabande\ credit\ benefits\ as\ standard|sarabande\ credit\ benefit\ included\ now|sarabande\ credit\ benefits\ included\ now|sarabande\ credit\ benefit\ included\ daily|sarabande\ credit\ benefits\ included\ daily|sarabande\ credit\ benefit\ included\ weekly|sarabande\ credit\ benefits\ included\ weekly|sarabande\ credit\ benefit\ included\ monthly|sarabande\ credit\ benefits\ included\ monthly|sarabande\ credit\ benefit\ included\ today|sarabande\ credit\ benefits\ included\ today|sarabande\ credit\ benefit\ provided\ now|sarabande\ credit\ benefits\ provided\ now|sarabande\ credit\ benefit\ provided\ daily|sarabande\ credit\ benefits\ provided\ daily|sarabande\ credit\ benefit\ provided\ today|sarabande\ credit\ benefits\ provided\ today|a\ sarabande\ credit\ benefit!|a\ sarabande\ credit\ benefits!|the\ sarabande\ credit\ benefit!|a\ sarabande\ credit\ benefit\ included\ now|the\ sarabande\ credit\ benefit\ included\ now|a\ sarabande\ credit\ benefit\ etc|the\ sarabande\ credit\ benefit\ etc|sarabande\-credit\-benefit\ etc|sarabande\-credit\-benefits\ etc|sarabande\-credit\-benefit\ included\ now|sarabande\-credit\-benefits\ included\ now|sarabande\ credit\ benefit\ upon\ hire|sarabande\ credit\ benefits\ upon\ hire|sarabande\ credit\ benefit\ on\ hire|sarabande\ credit\ benefits\ on\ hire|sarabande\ credit\ benefit\ at\ hire|sarabande\ credit\ benefits\ at\ hire|sarabande\ credit\ benefit\ upon\ hiring|sarabande\ credit\ benefits\ upon\ hiring|sarabande\ credit\ benefit\ when\ hired|sarabande\ credit\ benefits\ when\ hired|sarabande\ credit\ benefit\ after\ hiring|sarabande\ credit\ benefits\ after\ hiring|sarabande\ credit\ benefit\ upon\ starting|sarabande\ credit\ benefits\ upon\ starting|sarabande\ credit\ benefit\ on\ starting|sarabande\ credit\ benefits\ on\ starting|sarabande\ credit\ benefit\ upon\ joining\ us|sarabande\ credit\ benefits\ upon\ joining\ us|sarabande\ credit\ benefit\ upon\ employment|sarabande\ credit\ benefits\ upon\ employment|sarabande\ credit\ benefit\ on\ employment|sarabande\ credit\ benefits\ on\ employment|sarabande\ credit\ benefit\ from\ hire|sarabande\ credit\ benefits\ from\ hire|sarabande\ credit\ benefit\ upon\ onboarding|sarabande\ credit\ benefits\ upon\ onboarding|sarabande\ credit\ benefit\ after\ onboarding|sarabande\ credit\ benefits\ after\ onboarding|sarabande\ credit\ benefit\ upon\ acceptance|sarabande\ credit\ benefits\ upon\ acceptance|sarabande\ credit\ benefit\ on\ acceptance|sarabande\ credit\ benefits\ on\ acceptance|a\ sarabande\ credit\ benefit\ upon\ hire|the\ sarabande\ credit\ benefit\ upon\ hire|sarabande\-credit\-benefit\ upon\ hire|sarabande\-credit\-benefits\ upon\ hire|sarabande\ credit\ benefit\ effective\ immediately|sarabande\ credit\ benefits\ effective\ immediately|sarabande\ credit\ benefit\ effective\ on\ hire|sarabande\ credit\ benefits\ effective\ on\ hire|sarabande\ credit\ benefit\ effective\ upon\ hire|sarabande\ credit\ benefits\ effective\ upon\ hire|sarabande\ credit\ benefit\ starting\ immediately|sarabande\ credit\ benefits\ starting\ immediately|sarabande\ credit\ benefit\ available\ immediately|sarabande\ credit\ benefits\ available\ immediately|sarabande\ credit\ benefit\ from\ the\ start|sarabande\ credit\ benefits\ from\ the\ start|sarabande\ credit\ benefit\ right\ away|sarabande\ credit\ benefits\ right\ away|sarabande\ credit\ benefit\ on\ day\ one|sarabande\ credit\ benefits\ on\ day\ one|sarabande\ credit\ benefit\ from\ your\ first\ day|sarabande\ credit\ benefits\ from\ your\ first\ day|sarabande\ credit\ benefit\ on\ your\ first\ day|sarabande\ credit\ benefits\ on\ your\ first\ day|sarabande\ credit\ benefit\ from\ your\ start\ date|sarabande\ credit\ benefits\ from\ your\ start\ date|sarabande\ credit\ benefit\ on\ your\ start\ date|sarabande\ credit\ benefits\ on\ your\ start\ date|sarabande\ credit\ benefit\ upon\ your\ start\ date|sarabande\ credit\ benefits\ upon\ your\ start\ date|sarabande\ credit\ benefit\ effective\ day\ one|sarabande\ credit\ benefits\ effective\ day\ one|sarabande\ credit\ benefit\ starting\ day\ 1|sarabande\ credit\ benefits\ starting\ day\ 1|sarabande\ credit\ benefit\ from\ the\ first\ day|sarabande\ credit\ benefits\ from\ the\ first\ day|a\ sarabande\ credit\ benefit\ effective\ immediately|the\ sarabande\ credit\ benefit\ effective\ immediately|sarabande\-credit\-benefit\ effective\ immediately|sarabande\-credit\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
