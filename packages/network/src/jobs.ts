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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\ program|ultimate\ voucher\ provided\ benefit|ultimate\ voucher\ allowance\ benefit|ultimate\ voucher\ stipend\ benefit|ultimate\ voucher\ coverage\ benefit|ultimate\ voucher\ perk\ benefit\ program|ultimate\ voucher\ access\ benefit\ program|ultimate\ voucher\ benefit\ provided|employee\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ included|ultimate\ voucher\ benefit\ package|includes\ ultimate\ voucher\ benefit|free\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\-program|ultimate\-voucher\ benefit\-program|ultimate\ voucher\ benefit\ plan|ultimate\ voucher\ benefit\ offered|ultimate\ voucher\ benefits\ program|ultimate\ voucher\-benefit|ultimate\-voucher\ benefit|ultimate\-voucher\-benefit|ultimate\ voucher\-benefit\ program|ultimate\ voucher\ benefits\ package|employee\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefits\ included|ultimate\-voucher\ benefits|ultimate\ voucher\ benefits\ plan|ultimate\ voucher\ benefits\ offered|includes\ ultimate\ voucher\ benefits|free\ ultimate\ voucher\ benefits|a\ ultimate\ voucher\ benefit|the\ ultimate\ voucher\ benefit|\(ultimate\ voucher\ benefit\)|ultimate\ voucher\ benefit\?|ultimate\ voucher\ benefit:|ultimate–voucher\ benefit|a\ ultimate\ voucher\ benefits|the\ ultimate\ voucher\ benefits|free\ ultimate\ voucher\ benefits\ program|free\ ultimate\ voucher\ benefit\ program|ultimate\ voucher\ benefit\ available|ultimate\ voucher\ benefits\ available|our\ ultimate\ voucher\ benefit|with\ ultimate\ voucher\ benefit|ultimate\ voucher–benefit|ultimate\ voucher\ benefit\ for\ employees|ultimate\ voucher\ benefits\ for\ employees|ultimate\ voucher\ benefit\ for\ staff|ultimate\ voucher\ benefits\ for\ staff|ultimate\ voucher\ benefit\ for\ all\ staff|ultimate\ voucher\ benefits\ for\ all\ staff|ultimate—voucher\ benefit|ultimate\ voucher—benefit|ultimate—voucher\ benefits|ultimate\ voucher—benefits|ultimate–voucher\ benefits|ultimate\ voucher–benefits|ultimate\ voucher\-benefits|ultimate\-voucher\-benefits|ultimate\ voucher\-benefits\ program|ultimate\-voucher\ benefits\ program|ultimate\ voucher\ benefit\ for\ all\ employees|ultimate\ voucher\ benefits\ for\ all\ employees|ultimate\-voucher\ benefit\ program|ultimate\-voucher\ benefit\ plan|ultimate\-voucher\ benefits\ plan|ultimate\ voucher\ benefit\ programs|ultimate\ voucher\ benefits\ programs|ultimate\ voucher\ benefits\-program|ultimate–voucher\ benefit\ program|ultimate—voucher\ benefit\ program|a\ ultimate\ voucher\ benefit\ program|the\ ultimate\ voucher\ benefit\ program|a\ ultimate\ voucher\ benefits\ program|ultimate–voucher–benefit|ultimate–voucher–benefits|ultimate—voucher—benefit|ultimate\ voucher\ benefit\ for\ team|ultimate\ voucher\ benefits\ for\ team|ultimate\ voucher\ benefit\ for\ the\ team|ultimate\ voucher\ benefits\ for\ the\ team|including\ ultimate\ voucher\ benefit|including\ ultimate\ voucher\ benefits|includes\ a\ ultimate\ voucher\ benefit|includes\ the\ ultimate\ voucher\ benefit|including\ a\ ultimate\ voucher\ benefit|including\ the\ ultimate\ voucher\ benefit|your\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\ packages|ultimate\ voucher\ benefit\ plans|ultimate\ voucher\ benefits\ packages|ultimate\ voucher\ benefits\ plans|ultimate\ voucher\ benefit\ for\ everyone|ultimate\ voucher\ benefits\ for\ everyone|ultimate\ voucher\ benefit\ for\ members|ultimate\ voucher\ benefit\ for\ workers|ultimate—voucher—benefits|ultimate\ voucher\ benefit\ for\ colleagues|ultimate\ voucher\ benefits\ for\ colleagues|ultimate\ voucher\ benefit\ for\ teammates|ultimate\ voucher\ benefits\ for\ teammates|ultimate\ voucher\ benefits\ for\ workers|ultimate\ voucher\ benefit\ for\ all\ workers|ultimate\ voucher\ benefit\ for\ personnel|ultimate\ voucher\ benefits\ for\ personnel|ultimate\ voucher\ benefit\ for\ all\ members|ultimate\ voucher\ benefit\ program\ for\ employees|ultimate\ voucher\ benefits\ program\ for\ employees|ultimate\ voucher\ benefit\ plan\ for\ staff|ultimate\ voucher\ benefits\ plan\ for\ staff|ultimate\ voucher\ benefit\ program\ for\ staff|ultimate\ voucher\ benefit\ plan\ for\ employees|ultimate\ voucher\ benefits\ program\ for\ staff|ultimate\ voucher\ benefits\ plan\ for\ employees|ultimate\ voucher\ benefit\ for\ our\ staff|ultimate\ voucher\ benefits\ for\ our\ staff|ultimate\ voucher\ benefit\ for\ our\ team|ultimate\ voucher\ benefits\ for\ our\ team|ultimate\ voucher\ benefit\ for\ our\ employees|employee\ ultimate\ voucher\ benefit\ program|employee\ ultimate\ voucher\ benefits\ program|employee\ ultimate\ voucher\ benefit\ plan|employees\ ultimate\ voucher\ benefit\ program|staff\ ultimate\ voucher\ benefit\ program|monthly\ ultimate\ voucher\ benefit|monthly\ ultimate\ voucher\ benefits|monthly\ ultimate\ voucher\ benefit\ program|monthly\ ultimate\ voucher\ benefits\ program|monthly\ ultimate\ voucher\ benefit\ plan|monthly\ ultimate\ voucher\ benefits\ plan|free\ ultimate\ voucher\ benefit\ plan|free\ ultimate\ voucher\ benefits\ plan|ultimate\ voucher\ benefit\ plan\ provided|ultimate\ voucher\ benefits\ plan\ provided|ultimate\ voucher\ benefit\ program\ provided|ultimate\ voucher\ benefit\ package\ provided|our\ ultimate\ voucher\ benefits|ultimate\-voucher\ benefit\ for\ staff|ultimate\-voucher\ benefits\ for\ staff|ultimate\-voucher\ benefit\ for\ employees|ultimate\-voucher\ benefit\ for\ team|ultimate\-voucher\ benefit\ for\ all\ employees|ultimate\-voucher\ benefit\ for\ all\ staff|ultimate\ voucher\ benefit\ for\ contractors|ultimate\ voucher\ benefits\ for\ contractors|ultimate\ voucher\ benefit\ scheme|ultimate\ voucher\ benefits\ scheme|a\ ultimate\-voucher\-benefit|a\ ultimate\-voucher\ benefit|a\ ultimate\ voucher\-benefit|the\ ultimate\-voucher\-benefit|the\ ultimate\-voucher\ benefits|the\ ultimate\ voucher\-benefits|the\ ultimate\-voucher\-benefits|ultimate\-voucher\ benefits\ programs|ultimate\-voucher\-benefits\ programs|ultimate\ voucher\-benefits\ programs|annual\ ultimate\ voucher\ benefit|annual\ ultimate\ voucher\ benefits|annual\ ultimate\ voucher\ benefit\ program|annual\ ultimate\ voucher\ benefit\ plan|ultimate\ voucher\ benefit\ for\ interns|ultimate\ voucher\ benefits\ for\ interns|ultimate\ voucher\ benefit\ program\ for\ interns|generous\ ultimate\ voucher\ benefit|generous\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ for\ you|ultimate\ voucher\ benefits\ for\ you|with\ a\ ultimate\ voucher\ benefit|with\ a\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ program\ for\ team|ultimate\ voucher\ benefits\ program\ for\ team|ultimate\ voucher\ benefit\ plan\ for\ team|ultimate\ voucher\ benefits\ plan\ for\ team|ultimate\ voucher\ benefit\ program\ for\ the\ team|ultimate\ voucher\ benefit\ plan\ for\ the\ team|ultimate\ voucher\ benefit\ program\ for\ our\ team|ultimate\ voucher\ benefit\ plan\ for\ our\ team|ultimate\ voucher\ benefit\ package\ for\ team|ultimate\ voucher\ benefits\ package\ for\ team|ultimate\ voucher\ benefit\ programs\ for\ team|ultimate\ voucher\ benefit\ plans\ for\ team|ultimate\ voucher\ benefit\ for\ new\ hires|ultimate\ voucher\ benefits\ for\ new\ hires|ultimate\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ ultimate\ voucher\ benefit|quarterly\ ultimate\ voucher\ benefits|quarterly\ ultimate\ voucher\ benefit\ program|quarterly\ ultimate\ voucher\ benefit\ plan|ultimate\ vouchers\ benefit|ultimate\ vouchers\ benefits|ultimate\ voucher\ benefit\ monthly|ultimate\ voucher\ benefits\ monthly|wellness\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\.\.\.|ultimate\ voucher\ benefit\ program\ for\ all\ employees|ultimate\ voucher\ benefit\ plan\ for\ all\ staff|ultimate\ voucher\ benefit\ package\ for\ employees|ultimate\ voucher\ benefit\ program\ for\ contractors|ultimate\ voucher\ benefit\ scheme\ for\ employees|ultimate\ voucher\ benefit\ for\ all\ team\ members|ultimate\ voucher\ benefit\ available\ for\ employees|ultimate\ voucher\ benefit\ included\ for\ staff|ultimate\ voucher\ benefit\ stipend|ultimate\ voucher\ benefit\ of\ \$100|ultimate\ voucher\ benefits\ program\ for\ all\ employees|ultimate\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ ultimate\ voucher\ benefit|free\ monthly\ ultimate\ voucher\ benefits|monthly\ free\ ultimate\ voucher\ benefit|free\ weekly\ ultimate\ voucher\ benefit|free\ annual\ ultimate\ voucher\ benefit|free\ quarterly\ ultimate\ voucher\ benefit|weekly\ ultimate\ voucher\ benefit|weekly\ ultimate\ voucher\ benefits|daily\ ultimate\ voucher\ benefit|daily\ ultimate\ voucher\ benefits|generous\ ultimate\ voucher\ benefit\ program|generous\ ultimate\ voucher\ benefits\ program|generous\ ultimate\ voucher\ benefit\ plan|generous\ ultimate\ voucher\ benefit\ package|monthly\ ultimate\ voucher\ benefit\ package|monthly\ ultimate\ voucher\ benefits\ package|annual\ ultimate\ voucher\ benefit\ package|quarterly\ ultimate\ voucher\ benefit\ package|weekly\ ultimate\ voucher\ benefit\ package|monthly\ ultimate\ voucher\ stipend\ benefit|ultimate\ voucher\ benefit\ entitlement|ultimate\ voucher\ benefits\ entitlement|ultimate\ voucher\ benefit\ offer|ultimate\ voucher\ benefits\ offer|ultimate\ voucher\ benefit\ perk|ultimate\ voucher\ benefits\ perk|ultimate\ voucher\ benefit\ available\ for\ staff|ultimate\ voucher\ benefit\ \(included\)|ultimate\ voucher\ benefits\ \(included\)|free\ ultimate\ voucher\ benefit\ for\ staff|free\ ultimate\ voucher\ benefits\ for\ staff|free\ ultimate\ voucher\ benefit\ for\ employees|free\ ultimate\ voucher\ benefits\ for\ employees|free\ ultimate\ voucher\ benefit\ for\ team|free\ ultimate\ voucher\ benefit\ for\ all\ staff|free\ ultimate\ voucher\ benefit\ for\ our\ staff|free\ ultimate\ voucher\ benefit\ for\ our\ team|our\ ultimate\ voucher\ benefit\ program|our\ ultimate\ voucher\ benefits\ program|our\ ultimate\ voucher\ benefit\ plan|our\ ultimate\ voucher\ benefits\ plan|our\ ultimate\ voucher\ benefit\ package|our\ ultimate\ voucher\ benefits\ package|your\ ultimate\ voucher\ benefit\ program|your\ ultimate\ voucher\ benefit\ plan|ultimate\ voucher\ benefit\ for\ remote\ staff|ultimate\ voucher\ benefits\ for\ remote\ staff|ultimate\ voucher\ benefit\ for\ remote\ employees|ultimate\ voucher\ benefits\ for\ remote\ employees|ultimate\ voucher\ benefit\ for\ remote\ team|ultimate\ voucher\ benefit\ for\ remote\ workers|ultimate\ voucher\ benefit\ for\ remote\ team\ members|remote\ ultimate\ voucher\ benefit|remote\ ultimate\ voucher\ benefits|remote\ ultimate\ voucher\ benefit\ program|ultimate\ voucher\ benefit\ for\ hybrid\ staff|ultimate\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\ for\ on\-site\ staff|staff\ ultimate\ voucher\ benefit|staff\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ schemes|ultimate\ voucher\ benefits\ schemes|ultimate\ voucher\ benefit\ of\ \$50|ultimate\ voucher\ benefits\ of\ \$50|ultimate\ voucher\ benefit\ of\ \$25|ultimate\ voucher\ benefit\ of\ \$200|monthly\ free\ ultimate\ voucher\ benefits|free\ monthly\ ultimate\ voucher\ benefit\ program|with\ ultimate\ voucher\ benefits|with\ the\ ultimate\ voucher\ benefit|with\ the\ ultimate\ voucher\ benefits|our\ ultimate\ voucher\ benefit\ for\ staff|our\ ultimate\ voucher\ benefits\ for\ staff|our\ ultimate\ voucher\ benefit\ for\ employees|our\ ultimate\ voucher\ benefit\ for\ team|your\ ultimate\ voucher\ benefit\ for\ staff|ultimate\ voucher\ benefits\ provided|ultimate\ voucher\ benefit\ provided\ for\ staff|weekly\ ultimate\ voucher\ benefit\ program|weekly\ ultimate\ voucher\ benefits\ program|weekly\ ultimate\ voucher\ benefit\ plan|daily\ ultimate\ voucher\ benefit\ program|ultimate\ voucher\ benefit\ for\ part\-timers|ultimate\ voucher\ benefits\ for\ part\-timers|ultimate\ voucher\ benefit\ for\ part\-time\ staff|ultimate\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ ultimate\ voucher\ benefit|complimentary\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ for\ vendors|ultimate\ voucher\ benefits\ for\ vendors|ultimate\ voucher\ benefit\ onsite|ultimate\ voucher\ benefits\ onsite|ultimate\ voucher\ benefit\ on\-site|ultimate\ voucher\ benefit\ for\ seasonal\ staff|ultimate\ voucher\ benefits\ for\ seasonal\ staff|ultimate\ voucher\ benefit\ for\ temporary\ staff|ultimate\ voucher\ benefits\ for\ temporary\ staff|ultimate\ voucher\ benefit\ for\ contract\ staff|ultimate\ voucher\ benefits\ for\ contract\ staff|ultimate\ voucher\ benefits\ for\ on\-site\ staff|ultimate\ voucher\ benefits\ for\ on\-site\ employees|ultimate\ voucher\ benefits\ for\ hybrid\ staff|ultimate\ voucher\ benefits\ for\ hybrid\ employees|ultimate\ voucher\ benefit\ for\ hybrid\ team|ultimate\ voucher\ benefits\ for\ hybrid\ team|ultimate\ voucher\ benefits\ for\ remote\ workers|ultimate\ voucher\ benefit\ for\ on\-site\ team|ultimate\ voucher\ benefits\ for\ on\-site\ team|ultimate\ voucher\ benefit\ for\ on\-site\ workers|ultimate\ voucher\ benefits\ for\ on\-site\ workers|ultimate\ voucher\ benefit\ included\ for\ everyone|ultimate\ voucher\ benefits\ included\ for\ everyone|ultimate\ voucher\ benefit\ \(free\)|ultimate\ voucher\ benefits\ \(free\)|ultimate\ voucher\ benefit\ for\ seasonal\ employees|ultimate\ voucher\ benefit\ for\ temporary\ employees|seasonal\ ultimate\ voucher\ benefit|temporary\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\ for\ seasonal\ workers|ultimate\ voucher\ benefits\ for\ seasonal\ workers|ultimate\ voucher\ benefit\ for\ contract\ workers|ultimate\ voucher\ benefits\ for\ contract\ workers|ultimate\ voucher\ benefit\ for\ hybrid\ workers|ultimate\ voucher\ benefits\ for\ hybrid\ workers|ultimate\ voucher\ benefits\ for\ all\ workers|ultimate\ voucher\ benefit\ options|ultimate\ voucher\ benefits\ options|ultimate\ voucher\ benefit\ option|ultimate\ voucher\ benefit\ for\ volunteers|ultimate\ voucher\ benefits\ for\ volunteers|ultimate\ voucher\ benefits\?|ultimate\ voucher\ benefits:|ultimate\ voucher\ benefits\.|ultimate\ voucher\ benefits!|ultimate\ voucher\ benefits\)|ultimate\ voucher\ benefit\ included\ for\ all|employees\ ultimate\ voucher\ benefit|employees\ ultimate\ voucher\ benefits|a\ ultimate\ voucher\ benefit\ for\ employees|a\ ultimate\ voucher\ benefit\ for\ staff|the\ ultimate\ voucher\ benefit\ for\ employees|the\ ultimate\ voucher\ benefit\ for\ staff|ultimate\ voucher\ benefit\ for\ the\ whole\ team|ultimate\ voucher\ benefits\ for\ the\ whole\ team|ultimate\ voucher\ benefit\ for\ everybody|ultimate\ voucher\ benefits\ for\ everybody|paid\ ultimate\ voucher\ benefit|paid\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ reimbursement|ultimate\ voucher\ benefits\ reimbursement|ultimate\ voucher\ benefit\ for\ new\ staff|ultimate\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ ultimate\ voucher\ benefit|includes\ generous\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\ for\ new\ employees|ultimate\ voucher\ benefits\ for\ new\ employees|ultimate\ voucher\ benefit\ for\ all|ultimate\ voucher\ benefits\ for\ all|ultimate\ voucher\ benefit\ for\ the\ staff|ultimate\ voucher\ benefits\ for\ the\ staff|ultimate\ voucher\ benefit\ for\ the\ employees|ultimate\ voucher\ benefits\ for\ the\ employees|ultimate\ voucher\ benefit\ for\ people|ultimate\ voucher\ benefits\ for\ people|ultimate\ voucher\ benefit\ for\ the\ office|ultimate\ voucher\ benefits\ for\ the\ office|offers\ ultimate\ voucher\ benefit|offers\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ at\ no\ cost|ultimate\ voucher\ benefits\ at\ no\ cost|ultimate\ voucher\ benefit\ annually|ultimate\ voucher\ benefits\ annually|ultimate\ voucher\ benefit\ yearly|ultimate\ voucher\ benefits\ yearly|ultimate\ voucher\ benefit\ for\ staff\ members|ultimate\ voucher\ benefits\ for\ staff\ members|ultimate\ voucher\ benefit\ of\ \$75|ultimate\ voucher\ benefit\ of\ \$150|ultimate\ voucher\ benefit\ of\ \$1000|yearly\ ultimate\ voucher\ benefit|yearly\ ultimate\ voucher\ benefits|we\ offer\ a\ ultimate\ voucher\ benefit|we\ offer\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\ applies|ultimate\ voucher\ benefits\ apply|ultimate\ voucher\ benefit\ eligibility|ultimate\ voucher\ benefits\ eligibility|ultimate\ voucher\ benefit\ for\ freelancers|ultimate\ voucher\ benefits\ for\ freelancers|ultimate\ voucher\ benefit\ for\ gig\ workers|ultimate\ voucher\ benefit\ for\ shift\ workers|ultimate\ voucher\ benefit\ for\ night\ staff|ultimate\ voucher\ benefit\ for\ weekend\ staff|ultimate\ voucher\ benefit\ for\ hourly\ staff|ultimate\ voucher\ benefit\ for\ managers|ultimate\ voucher\ benefit\ for\ directors|ultimate\ voucher\ benefit\ for\ drivers|ultimate\ voucher\ benefit\ for\ nurses|ultimate\ voucher\ benefit\ for\ trainees|ultimate\ voucher\ benefit\ for\ part\-time\ workers|ultimate\ voucher\ benefits\ for\ part\-time\ workers|ultimate\ voucher\ benefit\ for\ full\-time\ workers|ultimate\ voucher\ benefits\ for\ full\-time\ workers|ultimate\ voucher\ benefit\ for\ our\ contractors|ultimate\ voucher\ benefits\ for\ our\ contractors|ultimate\ voucher\ benefit\ of\ \$250|ultimate\ voucher\ benefit\ of\ \$300|ultimate\ voucher\ benefit\ worth\ \$100|ultimate\ voucher\ benefit\ worth\ \$500|ultimate\ voucher\ benefit\ up\ to\ \$100|ultimate\ voucher\ benefits\ up\ to\ \$100|ultimate\ voucher\ benefit\ \(monthly\)|ultimate\ voucher\ benefits\ \(monthly\)|ultimate\ voucher\ benefit\ \(remote\)|ultimate\ voucher\ benefit\ \(for\ employees\)|ultimate\ voucher\ benefit\ subsidy|ultimate\ voucher\ benefit\ discount|ultimate\ voucher\ benefit\ voucher|subsidized\ ultimate\ voucher\ benefit|subsidized\ ultimate\ voucher\ benefits|company\ ultimate\ voucher\ benefit|company\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ –\ program|ultimate\ voucher\ benefit\ –\ included|ultimate\ voucher\ benefit!!|ultimate\ voucher\ benefits!!|ultimate\ voucher\ benefit!\?|ultimate\ voucher\ benefit\ for\ students|ultimate\ voucher\ benefits\ for\ students|ultimate\ voucher\ benefit\ for\ learners|ultimate\ voucher\ benefits\ for\ learners|ultimate\ voucher\ benefit\ for\ pupils|ultimate\ voucher\ benefit\ for\ teachers|ultimate\ voucher\ benefit\ for\ parents|ultimate\ voucher\ benefit\ for\ graduates|ultimate\ voucher\ benefit\ for\ alumni|ultimate\ voucher\ benefit\ for\ a\ student|student\ ultimate\ voucher\ benefit|student\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ credit|ultimate\ voucher\ benefits\ credit|ultimate\ voucher\ benefit\ credits|ultimate\ voucher\ benefit\ worth\ \$250|ultimate\ voucher\ benefits\ worth\ \$250|ultimate\ voucher\ benefit\ worth\ \$50|ultimate\ voucher\ benefit\ worth\ \$200|ultimate\ voucher\ benefit\ worth\ \$75|ultimate\ voucher\ benefit\ worth\ \$150|ultimate\ voucher\ benefit\ of\ \$500|ultimate\ voucher\ benefits\ of\ \$500|ultimate\ voucher\ benefit\ up\ to\ \$250|ultimate\ voucher\ benefits\ up\ to\ \$250|ultimate\ voucher\ benefit\ allowance|ultimate\ voucher\ benefits\ allowance|ultimate\ voucher\ benefit\ cashback|ultimate\ voucher\ benefit\ rebate|ultimate\ voucher\ benefit\ refund|ultimate\ voucher\ benefit\-programs|ultimate\ voucher\ benefits\-programs|ultimate\ voucher\ benefit\-plans|ultimate\ voucher\ benefit\-packages|ultimate\ voucher\ benefit–program|ultimate\ voucher\ benefit–programs|ultimate\ voucher\ benefit–plan|ultimate\ voucher\ benefit–plans|ultimate\ voucher\ benefit–package|ultimate\ voucher\ benefit–packages|ultimate\ voucher\ benefits–program|ultimate\ voucher\ benefits–programs|ultimate\ voucher\ benefit—program|ultimate\ voucher\ benefit—programs|ultimate\ voucher\ benefit—plan|ultimate\ voucher\ benefit—package|ultimate\ voucher\ benefit\ \(staff\)|ultimate\ voucher\ benefits\ \(staff\)|ultimate\ voucher\ benefit\ \(employees\)|ultimate\ voucher\ benefit\ \(team\)|ultimate\ voucher\ benefit\ \(all\ staff\)|ultimate\ voucher\ benefit\ \(everyone\)|ultimate\ voucher\ benefit\ \(for\ staff\)|no\ ultimate\ voucher\ benefit|no\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ policy|ultimate\ voucher\ benefits\ policy|ultimate\ voucher\ benefit\ policies|ultimate\ voucher\ benefits–plan|ultimate\ voucher\ benefits–plans|ultimate\ voucher\ benefits–package|ultimate\ voucher\ benefits–packages|ultimate\ voucher\ benefits—program|ultimate\ voucher\ benefits—programs|ultimate\ voucher\ benefits—plan|ultimate\ voucher\ benefits—plans|ultimate\ voucher\ benefits—package|ultimate\ voucher\ benefits—packages|ultimate\ voucher\ benefit—plans|ultimate\ voucher\ benefit—packages|ultimate\ voucher\ benefit\-perk|ultimate\ voucher\ benefit\-perks|ultimate\ voucher\ benefits\-perk|ultimate\ voucher\ benefit\-scheme|ultimate\ voucher\ benefit\-schemes|ultimate\ voucher\ benefit\-option|ultimate\ voucher\ benefit\-options|ultimate\ voucher\ benefit\-policy|ultimate\ voucher\ benefit\-policies|ultimate\ voucher\ benefit\-entitlement|ultimate\ voucher\ benefit\-reimbursement|ultimate\ voucher\ benefit\-stipend|ultimate\ voucher\ benefit\-allowance|a\ ultimate\ voucher\ benefit\ plan|a\ ultimate\ voucher\ benefit\ plans|a\ ultimate\ voucher\ benefit\ package|a\ ultimate\ voucher\ benefit\ packages|a\ ultimate\ voucher\ benefits\ plan|a\ ultimate\ voucher\ benefits\ package|a\ ultimate\ voucher\ benefit\ perk|a\ ultimate\ voucher\ benefit\ scheme|a\ ultimate\ voucher\ benefit\ policy|the\ ultimate\ voucher\ benefit\ plan|the\ ultimate\ voucher\ benefit\ package|the\ ultimate\ voucher\ benefits\ plan|the\ ultimate\ voucher\ benefits\ package|the\ ultimate\ voucher\ benefit\ perk|the\ ultimate\ voucher\ benefit\ scheme|ultimate\ voucher\ benefit\ today|ultimate\ voucher\ benefits\ today|ultimate\ voucher\ benefit\ now|ultimate\ voucher\ benefits\ now|ultimate\ voucher\ benefit\ plan\ today|ultimate\ voucher\ benefit\ program\ today|ultimate\ voucher\ benefit\ of\ \$400|ultimate\ voucher\ benefits\ of\ \$400|ultimate\ voucher\ benefit\ worth\ \$400|ultimate\ voucher\ benefits\ worth\ \$400|ultimate\ voucher\ benefit\ up\ to\ \$400|ultimate\ voucher\ benefits\ up\ to\ \$400|ultimate\ voucher\ benefit\ of\ \$600|ultimate\ voucher\ benefits\ of\ \$600|ultimate\ voucher\ benefit\ worth\ \$600|ultimate\ voucher\ benefits\ worth\ \$600|ultimate\ voucher\ benefit\ up\ to\ \$600|ultimate\ voucher\ benefits\ up\ to\ \$600|ultimate\ voucher\ benefit\ of\ \$800|ultimate\ voucher\ benefits\ of\ \$800|ultimate\ voucher\ benefit\ worth\ \$800|ultimate\ voucher\ benefits\ worth\ \$800|ultimate\ voucher\ benefit\ up\ to\ \$800|ultimate\ voucher\ benefits\ up\ to\ \$800|ultimate\ voucher\ benefit\ for\ dads|ultimate\ voucher\ benefits\ for\ dads|ultimate\ voucher\ benefit\ for\ fathers|ultimate\ voucher\ benefits\ for\ fathers|ultimate\ voucher\ benefits\ for\ parents|ultimate\ voucher\ benefit\ for\ crew|ultimate\ voucher\ benefits\ for\ crew|ultimate\ voucher\ benefit\ for\ aides|ultimate\ voucher\ benefits\ for\ aides|ultimate\ voucher\ benefit\ for\ temps|ultimate\ voucher\ benefits\ for\ temps|ultimate\ voucher\ benefit\ for\ helpers|ultimate\ voucher\ benefits\ for\ helpers|ultimate\ voucher\ benefit\ for\ apprentices|ultimate\ voucher\ benefits\ for\ apprentices|ultimate\ voucher\ benefit\ for\ applicants|ultimate\ voucher\ benefits\ for\ applicants|ultimate\ voucher\ benefit\ for\ candidates|ultimate\ voucher\ benefits\ for\ candidates|ultimate\ voucher\ benefit\ for\ executives|ultimate\ voucher\ benefits\ for\ executives|ultimate\ voucher\ benefit\ bonus|ultimate\ voucher\ benefits\ bonus|ultimate\ voucher\ benefit\ grant|ultimate\ voucher\ benefits\ grant|ultimate\ voucher\ benefit\ points|ultimate\ voucher\ benefits\ points|ultimate\ voucher\ benefit\ reward|ultimate\ voucher\ benefits\ reward|ultimate\ voucher\ benefit\ coverage|ultimate\ voucher\ benefits\ coverage|ultimate\ voucher\ benefit\ fund|ultimate\ voucher\ benefits\ fund|ultimate\ voucher\ benefit\ support|ultimate\ voucher\ benefits\ support|additional\ ultimate\ voucher\ benefit|additional\ ultimate\ voucher\ benefits|extra\ ultimate\ voucher\ benefit|extra\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ \$400|ultimate\ voucher\ benefits\ \$400|ultimate\ voucher\ benefit\ \$600|ultimate\ voucher\ benefits\ \$600|ultimate\ voucher\ benefit\ \$800|ultimate\ voucher\ benefits\ \$800|ultimate\ voucher\ benefit\ \$900|ultimate\ voucher\ benefits\ \$900|ultimate\ voucher\ benefit\ of\ \$900|ultimate\ voucher\ benefits\ of\ \$900|ultimate\ voucher\ benefit\ worth\ \$900|ultimate\ voucher\ benefits\ worth\ \$900|ultimate\ voucher\ benefit\ up\ to\ \$900|ultimate\ voucher\ benefits\ up\ to\ \$900|ultimate\ voucher\ benefit\ for\ moms|ultimate\ voucher\ benefits\ for\ moms|ultimate\ voucher\ benefit\ for\ mothers|ultimate\ voucher\ benefits\ for\ mothers|ultimate\ voucher\ benefit\ for\ kids|ultimate\ voucher\ benefits\ for\ kids|ultimate\ voucher\ benefit\ for\ children|ultimate\ voucher\ benefits\ for\ children|ultimate\ voucher\ benefit\ for\ seniors|ultimate\ voucher\ benefits\ for\ seniors|ultimate\ voucher\ benefit\ for\ retirees|ultimate\ voucher\ benefits\ for\ retirees|ultimate\ voucher\ benefit\ for\ veterans|ultimate\ voucher\ benefits\ for\ veterans|ultimate\ voucher\ benefit\ for\ spouses|ultimate\ voucher\ benefits\ for\ spouses|ultimate\ voucher\ benefit\ for\ partners|ultimate\ voucher\ benefits\ for\ partners|ultimate\ voucher\ benefit\ for\ families|ultimate\ voucher\ benefits\ for\ families|ultimate\ voucher\ benefit\ for\ dependents|ultimate\ voucher\ benefits\ for\ dependents|ultimate\ voucher\ benefit\ card|ultimate\ voucher\ benefits\ card|ultimate\ voucher\ benefit\ pass|ultimate\ voucher\ benefits\ pass|ultimate\ voucher\ benefit\ access|ultimate\ voucher\ benefits\ access|ultimate\ voucher\ benefit\ entry|ultimate\ voucher\ benefits\ entry|ultimate\ voucher\ benefit\ \$1000|ultimate\ voucher\ benefits\ \$1000|ultimate\ voucher\ benefit\ worth\ \$1000|ultimate\ voucher\ benefits\ worth\ \$1000|ultimate\ voucher\ benefit\ up\ to\ \$1000|ultimate\ voucher\ benefits\ up\ to\ \$1000|ultimate\ voucher\ benefit\ \$125|ultimate\ voucher\ benefits\ \$125|ultimate\ voucher\ benefit\ \$175|ultimate\ voucher\ benefits\ \$175|ultimate\ voucher\ benefit\ for\ grandparents|ultimate\ voucher\ benefits\ for\ grandparents|ultimate\ voucher\ benefit\ for\ toddlers|ultimate\ voucher\ benefits\ for\ toddlers|ultimate\ voucher\ benefit\ for\ infants|ultimate\ voucher\ benefits\ for\ infants|ultimate\ voucher\ benefit\ for\ babies|ultimate\ voucher\ benefits\ for\ babies|ultimate\ voucher\ benefit\ for\ teens|ultimate\ voucher\ benefits\ for\ teens|ultimate\ voucher\ benefit\ for\ teenagers|ultimate\ voucher\ benefits\ for\ teenagers|ultimate\ voucher\ benefit\ for\ adults|ultimate\ voucher\ benefits\ for\ adults|ultimate\ voucher\ benefit\ for\ women|ultimate\ voucher\ benefits\ for\ women|ultimate\ voucher\ benefit\ for\ men|ultimate\ voucher\ benefits\ for\ men|ultimate\ voucher\ benefit\ for\ girls|ultimate\ voucher\ benefits\ for\ girls|ultimate\ voucher\ benefit\ for\ boys|ultimate\ voucher\ benefits\ for\ boys|ultimate\ voucher\ benefit\ ticket|ultimate\ voucher\ benefits\ ticket|ultimate\ voucher\ benefits\ voucher|ultimate\ voucher\ benefit\ membership|ultimate\ voucher\ benefits\ membership|ultimate\ voucher\ benefit\ subscription|ultimate\ voucher\ benefits\ subscription|ultimate\ voucher\ benefit\ \$1500|ultimate\ voucher\ benefits\ \$1500|ultimate\ voucher\ benefit\ worth\ \$1500|ultimate\ voucher\ benefits\ worth\ \$1500|ultimate\ voucher\ benefit\ up\ to\ \$1500|ultimate\ voucher\ benefits\ up\ to\ \$1500|ultimate\ voucher\ benefit\ \$225|ultimate\ voucher\ benefits\ \$225|ultimate\ voucher\ benefit\ \$275|ultimate\ voucher\ benefits\ \$275|ultimate\ voucher\ benefit\ is\ included|ultimate\ voucher\ benefits\ are\ included|ultimate\ voucher\ benefit\ is\ provided|ultimate\ voucher\ benefits\ are\ provided|ultimate\ voucher\ benefit\ \-\ included|ultimate\ voucher\ benefits\ \-\ included|ultimate\ voucher\ benefit\ \-\ provided|ultimate\ voucher\ benefits\ \-\ provided|a\ monthly\ ultimate\ voucher\ benefit|a\ monthly\ ultimate\ voucher\ benefits|the\ monthly\ ultimate\ voucher\ benefit|ultimate\ voucher\ benefit\ per\ month|ultimate\ voucher\ benefits\ per\ month|ultimate\ voucher\ benefit\ per\ year|ultimate\ voucher\ benefits\ per\ year|ultimate\ voucher\ benefit\ \(worth\ \$100\)|ultimate\ voucher\ benefits\ \(worth\ \$100\)|ultimate\ voucher\ benefit\ \&\ more|ultimate\ voucher\ benefits\ \&\ more|ultimate\ voucher\ benefit\ from\ day\ one|ultimate\ voucher\ benefits\ from\ day\ one|ultimate\ voucher\ benefit\ for\ every\ employee|ultimate\ voucher\ benefits\ for\ every\ employee|ultimate\ voucher\ benefit\ for\ each\ employee|ultimate\ voucher\ benefits\ for\ each\ employee|ultimate\ voucher\ benefit\ for\ every\ worker|ultimate\ voucher\ benefits\ for\ every\ worker|ultimate\ voucher\ benefit\ for\ each\ worker|ultimate\ voucher\ benefits\ for\ each\ worker|ultimate\ voucher\ benefit\ for\ employee|ultimate\ voucher\ benefits\ for\ employee|ultimate\ voucher\ benefit\ for\ worker|ultimate\ voucher\ benefits\ for\ worker|ultimate\ voucher\ benefit\ for\ all\ the\ staff|ultimate\ voucher\ benefits\ for\ all\ the\ staff|ultimate\ voucher\ benefit\ for\ all\ the\ employees|ultimate\ voucher\ benefits\ for\ all\ the\ employees|ultimate\ voucher\ benefit\ perks|ultimate\ voucher\ benefits\ perks|ultimate\ voucher\ benefit\ weekly|ultimate\ voucher\ benefits\ weekly|ultimate\ voucher\ benefit\ \$700|ultimate\ voucher\ benefits\ \$700|ultimate\ voucher\ benefit\ \$500|ultimate\ voucher\ benefits\ \$500|ultimate\ voucher\ benefit\ worth\ \$950|ultimate\ voucher\ benefits\ worth\ \$950|ultimate\ voucher\ benefit\ worth\ \$700|ultimate\ voucher\ benefits\ worth\ \$700|ultimate\ voucher\ benefit\ up\ to\ \$700|ultimate\ voucher\ benefits\ up\ to\ \$700|ultimate\ voucher\ benefit\ for\ sons|ultimate\ voucher\ benefits\ for\ sons|ultimate\ voucher\ benefit\ for\ daughters|ultimate\ voucher\ benefits\ for\ daughters|ultimate\ voucher\ benefit\ for\ siblings|ultimate\ voucher\ benefits\ for\ siblings|ultimate\ voucher\ benefit\ for\ brothers|ultimate\ voucher\ benefits\ for\ brothers|ultimate\ voucher\ benefit\ for\ sisters|ultimate\ voucher\ benefits\ for\ sisters|ultimate\ voucher\ benefit\ for\ husbands|ultimate\ voucher\ benefits\ for\ husbands|ultimate\ voucher\ benefit\ for\ wives|ultimate\ voucher\ benefits\ for\ wives|ultimate\ voucher\ benefit\ for\ grandchildren|ultimate\ voucher\ benefits\ for\ grandchildren|ultimate\ voucher\ benefit\ for\ nieces|ultimate\ voucher\ benefits\ for\ nieces|ultimate\ voucher\ benefit\ for\ nephews|ultimate\ voucher\ benefits\ for\ nephews|ultimate\ voucher\ benefit\ for\ uncles|ultimate\ voucher\ benefits\ for\ uncles|ultimate\ voucher\ benefit\ for\ aunts|ultimate\ voucher\ benefits\ for\ aunts|ultimate\ voucher\ benefit\ for\ cousins|ultimate\ voucher\ benefits\ for\ cousins|ultimate\ voucher\ benefit\ wallet|ultimate\ voucher\ benefits\ wallet|ultimate\ voucher\ benefit\ gift|ultimate\ voucher\ benefits\ gift|ultimate\ voucher\ benefit\ coupon|ultimate\ voucher\ benefits\ coupon|ultimate\ voucher\ benefit\ deal|ultimate\ voucher\ benefits\ deal|ultimate\ voucher\ benefit\ credit\ card|ultimate\ voucher\ benefits\ credit\ card|ultimate\ voucher\ benefit\ gift\ card|ultimate\ voucher\ benefits\ gift\ card|ultimate\ voucher\ benefit\ \$2000|ultimate\ voucher\ benefits\ \$2000|ultimate\ voucher\ benefit\ worth\ \$2000|ultimate\ voucher\ benefits\ worth\ \$2000|ultimate\ voucher\ benefit\ up\ to\ \$2000|ultimate\ voucher\ benefits\ up\ to\ \$2000|ultimate\ voucher\ benefit\ \$325|ultimate\ voucher\ benefits\ \$325|ultimate\ voucher\ benefit\ \$375|ultimate\ voucher\ benefits\ \$375|ultimate\ voucher\ benefit…|ultimate\ voucher\ benefits…|ultimate\ voucher\ benefit\ …|ultimate\ voucher\ benefits\ …|ultimate\ voucher\ benefit\-|ultimate\ voucher\ benefits\-|ultimate\ voucher\ benefit\ \-|ultimate\ voucher\ benefits\ \-|ultimate\ voucher\ benefit–|ultimate\ voucher\ benefits–|ultimate\ voucher\ benefit—|ultimate\ voucher\ benefits—|ultimate\ voucher\ benefit\ wallet\ for\ employees|ultimate\ voucher\ benefits\ wallet\ for\ employees|ultimate\ voucher\ benefit\ wallet\ for\ staff|ultimate\ voucher\ benefits\ wallet\ for\ staff|ultimate\ voucher\ benefit\ for\ in\-laws|ultimate\ voucher\ benefits\ for\ in\-laws|ultimate\ voucher\ benefit\ for\ stepchildren|ultimate\ voucher\ benefits\ for\ stepchildren|ultimate\ voucher\ benefit\ for\ stepkids|ultimate\ voucher\ benefits\ for\ stepkids|ultimate\ voucher\ benefit\ for\ foster\ children|ultimate\ voucher\ benefits\ for\ foster\ children|ultimate\ voucher\ benefit\ for\ adopted\ children|ultimate\ voucher\ benefits\ for\ adopted\ children|ultimate\ voucher\ benefit\ for\ godchildren|ultimate\ voucher\ benefits\ for\ godchildren|ultimate\ voucher\ benefit\ for\ grandsons|ultimate\ voucher\ benefits\ for\ grandsons|ultimate\ voucher\ benefit\ for\ granddaughters|ultimate\ voucher\ benefits\ for\ granddaughters|ultimate\ voucher\ benefit\ for\ great\-grandchildren|ultimate\ voucher\ benefits\ for\ great\-grandchildren|ultimate\ voucher\ benefit\ for\ parents\-in\-law|ultimate\ voucher\ benefits\ for\ parents\-in\-law|ultimate\ voucher\ benefit\ for\ mothers\-in\-law|ultimate\ voucher\ benefits\ for\ mothers\-in\-law|ultimate\ voucher\ benefit\ for\ fathers\-in\-law|ultimate\ voucher\ benefits\ for\ fathers\-in\-law|ultimate\ voucher\ benefit\ for\ sisters\-in\-law|ultimate\ voucher\ benefits\ for\ sisters\-in\-law|ultimate\ voucher\ benefit\ for\ brothers\-in\-law|ultimate\ voucher\ benefits\ for\ brothers\-in\-law|ultimate\ voucher\ benefit\ check|ultimate\ voucher\ benefits\ check|ultimate\ voucher\ benefit\ payout|ultimate\ voucher\ benefits\ payout|ultimate\ voucher\ benefit\ app|ultimate\ voucher\ benefits\ app|ultimate\ voucher\ benefit\ portal|ultimate\ voucher\ benefits\ portal|ultimate\ voucher\ benefit\ account|ultimate\ voucher\ benefits\ account|ultimate\ voucher\ benefit\ balance|ultimate\ voucher\ benefits\ balance|ultimate\ voucher\ benefit\ \$2500|ultimate\ voucher\ benefits\ \$2500|ultimate\ voucher\ benefit\ worth\ \$2500|ultimate\ voucher\ benefits\ worth\ \$2500|ultimate\ voucher\ benefit\ up\ to\ \$2500|ultimate\ voucher\ benefits\ up\ to\ \$2500|ultimate\ voucher\ benefit\ \$100|ultimate\ voucher\ benefits\ \$100|ultimate\ voucher\ benefit\ \$425|ultimate\ voucher\ benefits\ \$425|ultimate\ voucher\ benefit\ \$475|ultimate\ voucher\ benefits\ \$475|ultimate\ voucher\ benefit\ each\ month|ultimate\ voucher\ benefits\ each\ month|ultimate\ voucher\ benefit\ every\ month|ultimate\ voucher\ benefits\ every\ month|ultimate\ voucher\ benefit\ each\ year|ultimate\ voucher\ benefits\ each\ year|ultimate\ voucher\ benefit\ every\ year|ultimate\ voucher\ benefits\ every\ year|ultimate\ voucher\ benefit\ each\ week|ultimate\ voucher\ benefits\ each\ week|ultimate\ voucher\ benefit\ every\ week|ultimate\ voucher\ benefits\ every\ week|ultimate\ voucher\ benefit\ each\ day|ultimate\ voucher\ benefits\ each\ day|ultimate\ voucher\ benefit\ every\ day|ultimate\ voucher\ benefits\ every\ day|ultimate\ voucher\ benefit\ per\ week|ultimate\ voucher\ benefits\ per\ week|ultimate\ voucher\ benefit\ per\ day|ultimate\ voucher\ benefits\ per\ day|ultimate\ voucher\ benefit;|ultimate\ voucher\ benefits;|ultimate\ voucher\ benefit,|ultimate\ voucher\ benefits,|ultimate\ voucher\ benefit\ check\ for\ employees|ultimate\ voucher\ benefits\ check\ for\ employees|ultimate\ voucher\ benefit\ account\ for\ staff|ultimate\ voucher\ benefits\ account\ for\ staff|free\ ultimate\ voucher\ benefits\ for\ all\ staff|free\ ultimate\ voucher\ benefit\ for\ all\ employees|free\ ultimate\ voucher\ benefits\ for\ all\ employees|free\ ultimate\ voucher\ benefits\ for\ team|free\ ultimate\ voucher\ benefit\ for\ volunteers|free\ ultimate\ voucher\ benefits\ for\ volunteers|free\ ultimate\ voucher\ benefit\ for\ workers|free\ ultimate\ voucher\ benefits\ for\ workers|free\ ultimate\ voucher\ benefit\ for\ everyone|free\ ultimate\ voucher\ benefits\ for\ everyone|free\ ultimate\ voucher\ benefit\ for\ team\ members|free\ ultimate\ voucher\ benefits\ for\ team\ members|free\ ultimate\ voucher\ benefit\ for\ colleagues|free\ ultimate\ voucher\ benefits\ for\ colleagues|includes\ ultimate\ voucher\ benefit\ for\ staff|includes\ ultimate\ voucher\ benefits\ for\ staff|includes\ ultimate\ voucher\ benefit\ for\ employees|includes\ ultimate\ voucher\ benefits\ for\ employees|includes\ ultimate\ voucher\ benefit\ for\ all\ staff|includes\ ultimate\ voucher\ benefits\ for\ all\ staff|includes\ ultimate\ voucher\ benefit\ for\ all\ employees|includes\ ultimate\ voucher\ benefits\ for\ all\ employees|includes\ ultimate\ voucher\ benefit\ for\ team|includes\ ultimate\ voucher\ benefits\ for\ team|includes\ ultimate\ voucher\ benefit\ for\ volunteers|includes\ ultimate\ voucher\ benefits\ for\ volunteers|includes\ ultimate\ voucher\ benefit\ for\ workers|includes\ ultimate\ voucher\ benefits\ for\ workers|includes\ ultimate\ voucher\ benefit\ for\ everyone|includes\ ultimate\ voucher\ benefits\ for\ everyone|includes\ ultimate\ voucher\ benefit\ for\ team\ members|includes\ ultimate\ voucher\ benefits\ for\ team\ members|includes\ ultimate\ voucher\ benefit\ for\ colleagues|includes\ ultimate\ voucher\ benefits\ for\ colleagues|with\ ultimate\ voucher\ benefit\ for\ staff|with\ ultimate\ voucher\ benefits\ for\ staff|with\ ultimate\ voucher\ benefit\ for\ employees|with\ ultimate\ voucher\ benefits\ for\ employees|with\ ultimate\ voucher\ benefit\ for\ all\ staff|with\ ultimate\ voucher\ benefits\ for\ all\ staff|with\ ultimate\ voucher\ benefit\ for\ all\ employees|with\ ultimate\ voucher\ benefits\ for\ all\ employees|with\ ultimate\ voucher\ benefit\ for\ team|with\ ultimate\ voucher\ benefits\ for\ team|with\ ultimate\ voucher\ benefit\ for\ volunteers|with\ ultimate\ voucher\ benefits\ for\ volunteers|with\ ultimate\ voucher\ benefit\ for\ workers|with\ ultimate\ voucher\ benefits\ for\ workers|with\ ultimate\ voucher\ benefit\ for\ everyone|with\ ultimate\ voucher\ benefits\ for\ everyone|with\ ultimate\ voucher\ benefit\ for\ team\ members|with\ ultimate\ voucher\ benefits\ for\ team\ members|with\ ultimate\ voucher\ benefit\ for\ colleagues|with\ ultimate\ voucher\ benefits\ for\ colleagues|our\ ultimate\ voucher\ benefits\ for\ employees|our\ ultimate\ voucher\ benefit\ for\ all\ staff|our\ ultimate\ voucher\ benefits\ for\ all\ staff|our\ ultimate\ voucher\ benefit\ for\ all\ employees|our\ ultimate\ voucher\ benefits\ for\ all\ employees|our\ ultimate\ voucher\ benefits\ for\ team|our\ ultimate\ voucher\ benefit\ for\ volunteers|our\ ultimate\ voucher\ benefits\ for\ volunteers|our\ ultimate\ voucher\ benefit\ for\ workers|our\ ultimate\ voucher\ benefits\ for\ workers|our\ ultimate\ voucher\ benefit\ for\ everyone|our\ ultimate\ voucher\ benefits\ for\ everyone|our\ ultimate\ voucher\ benefit\ for\ team\ members|our\ ultimate\ voucher\ benefits\ for\ team\ members|our\ ultimate\ voucher\ benefit\ for\ colleagues|our\ ultimate\ voucher\ benefits\ for\ colleagues|your\ ultimate\ voucher\ benefits\ for\ staff|your\ ultimate\ voucher\ benefit\ for\ employees|your\ ultimate\ voucher\ benefits\ for\ employees|your\ ultimate\ voucher\ benefit\ for\ all\ staff|your\ ultimate\ voucher\ benefits\ for\ all\ staff|your\ ultimate\ voucher\ benefit\ for\ all\ employees|your\ ultimate\ voucher\ benefits\ for\ all\ employees|your\ ultimate\ voucher\ benefit\ for\ team|your\ ultimate\ voucher\ benefits\ for\ team|your\ ultimate\ voucher\ benefit\ for\ volunteers|your\ ultimate\ voucher\ benefits\ for\ volunteers|your\ ultimate\ voucher\ benefit\ for\ workers|your\ ultimate\ voucher\ benefits\ for\ workers|your\ ultimate\ voucher\ benefit\ for\ everyone|your\ ultimate\ voucher\ benefits\ for\ everyone|your\ ultimate\ voucher\ benefit\ for\ team\ members|your\ ultimate\ voucher\ benefits\ for\ team\ members|your\ ultimate\ voucher\ benefit\ for\ colleagues|your\ ultimate\ voucher\ benefits\ for\ colleagues|ultimate\ voucher\ benefit\ for\ widows|ultimate\ voucher\ benefits\ for\ widows|ultimate\ voucher\ benefit\ for\ widowers|ultimate\ voucher\ benefits\ for\ widowers|ultimate\ voucher\ benefit\ for\ orphans|ultimate\ voucher\ benefits\ for\ orphans|ultimate\ voucher\ benefit\ for\ foster\ parents|ultimate\ voucher\ benefits\ for\ foster\ parents|ultimate\ voucher\ benefit\ for\ single\ parents|ultimate\ voucher\ benefits\ for\ single\ parents|ultimate\ voucher\ benefit\ for\ new\ parents|ultimate\ voucher\ benefits\ for\ new\ parents|ultimate\ voucher\ benefit\ for\ expecting\ mothers|ultimate\ voucher\ benefits\ for\ expecting\ mothers|ultimate\ voucher\ benefit\ for\ pregnant\ women|ultimate\ voucher\ benefits\ for\ pregnant\ women|ultimate\ voucher\ benefit\ helpline|ultimate\ voucher\ benefits\ helpline|ultimate\ voucher\ benefit\ hotline|ultimate\ voucher\ benefits\ hotline|ultimate\ voucher\ benefit\ center|ultimate\ voucher\ benefits\ center|ultimate\ voucher\ benefit\ centre|ultimate\ voucher\ benefits\ centre|ultimate\ voucher\ benefit\ office|ultimate\ voucher\ benefits\ office|ultimate\ voucher\ benefit\ desk|ultimate\ voucher\ benefits\ desk|ultimate\ voucher\ benefit\ line|ultimate\ voucher\ benefits\ line|ultimate\ voucher\ benefit\ \$3000|ultimate\ voucher\ benefits\ \$3000|ultimate\ voucher\ benefit\ worth\ \$3000|ultimate\ voucher\ benefits\ worth\ \$3000|ultimate\ voucher\ benefit\ up\ to\ \$3000|ultimate\ voucher\ benefits\ up\ to\ \$3000|ultimate\ voucher\ benefit\ \$525|ultimate\ voucher\ benefits\ \$525|ultimate\ voucher\ benefit\ \$575|ultimate\ voucher\ benefits\ \$575|ultimate\ voucher\ benefit\ twice\ a\ month|ultimate\ voucher\ benefits\ twice\ a\ month|ultimate\ voucher\ benefit\ twice\ a\ year|ultimate\ voucher\ benefits\ twice\ a\ year|ultimate\ voucher\ benefit\ once\ a\ month|ultimate\ voucher\ benefits\ once\ a\ month|ultimate\ voucher\ benefit\ once\ a\ year|ultimate\ voucher\ benefits\ once\ a\ year|ultimate\ voucher\ benefit\.\.|ultimate\ voucher\ benefits\.\.|free\ ultimate\-voucher\ benefit|free\ ultimate\-voucher\ benefits|includes\ ultimate\-voucher\ benefit|includes\ ultimate\-voucher\ benefits|with\ ultimate\-voucher\ benefit|with\ ultimate\-voucher\ benefits|our\ ultimate\-voucher\ benefit|our\ ultimate\-voucher\ benefits|your\ ultimate\-voucher\ benefit|your\ ultimate\-voucher\ benefits|a\ ultimate\-voucher\ benefits|the\ ultimate\-voucher\ benefit|monthly\ ultimate\-voucher\ benefit|monthly\ ultimate\-voucher\ benefits|annual\ ultimate\-voucher\ benefit|annual\ ultimate\-voucher\ benefits|generous\ ultimate\-voucher\ benefit|generous\ ultimate\-voucher\ benefits|paid\ ultimate\-voucher\ benefit|paid\ ultimate\-voucher\ benefits|ultimate\-voucher\ benefits\ for\ employees|ultimate\-voucher\ benefits\ for\ all\ staff|ultimate\-voucher\ benefits\ for\ all\ employees|ultimate\-voucher\ benefits\ for\ team|ultimate\-voucher\ benefit\ for\ volunteers|ultimate\-voucher\ benefits\ for\ volunteers|ultimate\-voucher\ benefit\ for\ workers|ultimate\-voucher\ benefits\ for\ workers|ultimate\-voucher\ benefit\ for\ everyone|ultimate\-voucher\ benefits\ for\ everyone|ultimate\-voucher\ benefit\ for\ team\ members|ultimate\-voucher\ benefits\ for\ team\ members|ultimate\-voucher\ benefit\ for\ colleagues|ultimate\-voucher\ benefits\ for\ colleagues|ultimate\-voucher\ benefit\ for\ contractors|ultimate\-voucher\ benefits\ for\ contractors|ultimate\-voucher\ benefit\ for\ interns|ultimate\-voucher\ benefits\ for\ interns|ultimate\-voucher\ benefit\ package|ultimate\-voucher\ benefits\ package|ultimate\-voucher\ benefit\ scheme|ultimate\-voucher\ benefits\ scheme|ultimate\-voucher\ benefit\ policy|ultimate\-voucher\ benefits\ policy|ultimate\-voucher\ benefit\ perk|ultimate\-voucher\ benefits\ perk|ultimate\-voucher\ benefit\ options|ultimate\-voucher\ benefits\ options|ultimate\ voucher\ benefit\ \$3500|ultimate\ voucher\ benefits\ \$3500|ultimate\ voucher\ benefit\ worth\ \$3500|ultimate\ voucher\ benefits\ worth\ \$3500|ultimate\ voucher\ benefit\ up\ to\ \$3500|ultimate\ voucher\ benefits\ up\ to\ \$3500|ultimate\ voucher\ benefit\ \$625|ultimate\ voucher\ benefits\ \$625|ultimate\ voucher\ benefit\ \$675|ultimate\ voucher\ benefits\ \$675|ultimate\ voucher\ benefit\ for\ stepparents|ultimate\ voucher\ benefits\ for\ stepparents|ultimate\ voucher\ benefit\ for\ stepmothers|ultimate\ voucher\ benefits\ for\ stepmothers|ultimate\ voucher\ benefit\ for\ stepfathers|ultimate\ voucher\ benefits\ for\ stepfathers|ultimate\ voucher\ benefit\ for\ godparents|ultimate\ voucher\ benefits\ for\ godparents|ultimate\ voucher\ benefit\ for\ godmothers|ultimate\ voucher\ benefits\ for\ godmothers|ultimate\ voucher\ benefit\ for\ godfathers|ultimate\ voucher\ benefits\ for\ godfathers|ultimate\ voucher\ benefit\ for\ boyfriends|ultimate\ voucher\ benefits\ for\ boyfriends|ultimate\ voucher\ benefit\ for\ girlfriends|ultimate\ voucher\ benefits\ for\ girlfriends|ultimate\ voucher\ benefit\ marketplace|ultimate\ voucher\ benefits\ marketplace|ultimate\ voucher\ benefit\ store|ultimate\ voucher\ benefits\ store|ultimate\ voucher\ benefit\ shop|ultimate\ voucher\ benefits\ shop|ultimate\ voucher\ benefit\ catalog|ultimate\ voucher\ benefits\ catalog|ultimate\ voucher\ benefit\ catalogue|ultimate\ voucher\ benefits\ catalogue|ultimate\ voucher\ benefit\ directory|ultimate\ voucher\ benefits\ directory|ultimate\ voucher\ benefit\ guide|ultimate\ voucher\ benefits\ guide|ultimate\ voucher\ benefit\ handbook|ultimate\ voucher\ benefits\ handbook|ultimate\ voucher\ benefit\ every\ other\ month|ultimate\ voucher\ benefits\ every\ other\ month|ultimate\ voucher\ benefit\ every\ other\ year|ultimate\ voucher\ benefits\ every\ other\ year|ultimate\ voucher\ benefit\ every\ other\ week|ultimate\ voucher\ benefits\ every\ other\ week|ultimate\ voucher\ benefit\ twice\ weekly|ultimate\ voucher\ benefits\ twice\ weekly|ultimate\ voucher\ benefit\ twice\ monthly|ultimate\ voucher\ benefits\ twice\ monthly|ultimate\ voucher\ benefit\ twice\ yearly|ultimate\ voucher\ benefits\ twice\ yearly|ultimate\ voucher\ benefit\ once\ weekly|ultimate\ voucher\ benefits\ once\ weekly|ultimate\ voucher\ benefits\.\.\.|"ultimate\ voucher\ benefit"|"ultimate\ voucher\ benefits"|'ultimate\ voucher\ benefit'|'ultimate\ voucher\ benefits'|“ultimate\ voucher\ benefit”|“ultimate\ voucher\ benefits”|‘ultimate\ voucher\ benefit’|‘ultimate\ voucher\ benefits’|\[ultimate\ voucher\ benefit\]|\[ultimate\ voucher\ benefits\]|\{ultimate\ voucher\ benefit\}|\{ultimate\ voucher\ benefits\}|«ultimate\ voucher\ benefit»|«ultimate\ voucher\ benefits»|\(ultimate\ voucher\ benefit|\(ultimate\ voucher\ benefits|\[ultimate\ voucher\ benefit|\[ultimate\ voucher\ benefits|ultimate​\ voucher\ benefit|ultimate​\ voucher\ benefits|ultimate\ voucher\ bene​fit|ultimate\ voucher\ bene​fits|ultimate‌\ voucher\ benefit|ultimate‌\ voucher\ benefits|ultimate\ voucher\ bene‌fit|ultimate\ voucher\ bene‌fits|ultimate‍\ voucher\ benefit|ultimate‍\ voucher\ benefits|ultimate\ voucher\ bene‍fit|ultimate\ voucher\ bene‍fits|ultimate­\ voucher\ benefit|ultimate­\ voucher\ benefits|ultimate\ voucher\ bene­fit|ultimate\ voucher\ bene­fits|ultimate⁠\ voucher\ benefit|ultimate⁠\ voucher\ benefits|ultimate\ voucher\ bene⁠fit|ultimate\ voucher\ bene⁠fits|ultimate﻿\ voucher\ benefit|ultimate﻿\ voucher\ benefits|ultimate\ voucher\ bene﻿fit|ultimate\ voucher\ bene﻿fits|ultimate\ voucher\ benefit\ \&\ perks|ultimate\ voucher\ benefits\ \&\ perks|ultimate\ voucher\ benefit\ \+\ perks|ultimate\ voucher\ benefits\ \+\ perks|ultimate\ voucher\ benefit\ \&\ benefits|ultimate\ voucher\ benefits\ \&\ benefits|ultimate\ voucher\ benefit\ \+\ benefits|ultimate\ voucher\ benefits\ \+\ benefits|ultimate\ voucher\ benefit\ \&\ extras|ultimate\ voucher\ benefits\ \&\ extras|ultimate\ voucher\ benefit\ \+\ extras|ultimate\ voucher\ benefits\ \+\ extras|plus\ ultimate\ voucher\ benefit|plus\ ultimate\ voucher\ benefits|plus\ ultimate\ voucher\ benefit\ program|plus\ ultimate\ voucher\ benefits\ program|also\ ultimate\ voucher\ benefit|also\ ultimate\ voucher\ benefits|also\ ultimate\ voucher\ benefit\ program|also\ ultimate\ voucher\ benefits\ program|our\ ultimate\ voucher\ benefit\ scheme|our\ ultimate\ voucher\ benefits\ scheme|our\ ultimate\ voucher\ benefit\ perk|our\ ultimate\ voucher\ benefits\ perk|your\ ultimate\ voucher\ benefits\ program|your\ ultimate\ voucher\ benefits\ plan|your\ ultimate\ voucher\ benefit\ package|your\ ultimate\ voucher\ benefits\ package|your\ ultimate\ voucher\ benefit\ scheme|your\ ultimate\ voucher\ benefits\ scheme|your\ ultimate\ voucher\ benefit\ perk|your\ ultimate\ voucher\ benefits\ perk|the\ ultimate\ voucher\ benefits\ program|the\ ultimate\ voucher\ benefits\ scheme|the\ ultimate\ voucher\ benefits\ perk|a\ ultimate\ voucher\ benefits\ scheme|a\ ultimate\ voucher\ benefits\ perk|free\ ultimate\ voucher\ benefit\ package|free\ ultimate\ voucher\ benefits\ package|free\ ultimate\ voucher\ benefit\ scheme|free\ ultimate\ voucher\ benefits\ scheme|free\ ultimate\ voucher\ benefit\ perk|free\ ultimate\ voucher\ benefits\ perk|staff\ ultimate\ voucher\ benefits\ program|staff\ ultimate\ voucher\ benefit\ plan|staff\ ultimate\ voucher\ benefits\ plan|staff\ ultimate\ voucher\ benefit\ package|staff\ ultimate\ voucher\ benefits\ package|staff\ ultimate\ voucher\ benefit\ scheme|staff\ ultimate\ voucher\ benefits\ scheme|staff\ ultimate\ voucher\ benefit\ perk|staff\ ultimate\ voucher\ benefits\ perk|employee\ ultimate\ voucher\ benefits\ plan|employee\ ultimate\ voucher\ benefit\ package|employee\ ultimate\ voucher\ benefits\ package|employee\ ultimate\ voucher\ benefit\ scheme|employee\ ultimate\ voucher\ benefits\ scheme|employee\ ultimate\ voucher\ benefit\ perk|employee\ ultimate\ voucher\ benefits\ perk|monthly\ ultimate\ voucher\ benefit\ scheme|monthly\ ultimate\ voucher\ benefits\ scheme|monthly\ ultimate\ voucher\ benefit\ perk|monthly\ ultimate\ voucher\ benefits\ perk|annual\ ultimate\ voucher\ benefits\ program|annual\ ultimate\ voucher\ benefits\ plan|annual\ ultimate\ voucher\ benefits\ package|annual\ ultimate\ voucher\ benefit\ scheme|annual\ ultimate\ voucher\ benefits\ scheme|annual\ ultimate\ voucher\ benefit\ perk|annual\ ultimate\ voucher\ benefits\ perk|generous\ ultimate\ voucher\ benefits\ plan|generous\ ultimate\ voucher\ benefits\ package|generous\ ultimate\ voucher\ benefit\ scheme|generous\ ultimate\ voucher\ benefits\ scheme|generous\ ultimate\ voucher\ benefit\ perk|generous\ ultimate\ voucher\ benefits\ perk|paid\ ultimate\ voucher\ benefit\ program|paid\ ultimate\ voucher\ benefits\ program|paid\ ultimate\ voucher\ benefit\ plan|paid\ ultimate\ voucher\ benefits\ plan|paid\ ultimate\ voucher\ benefit\ package|paid\ ultimate\ voucher\ benefits\ package|paid\ ultimate\ voucher\ benefit\ scheme|paid\ ultimate\ voucher\ benefits\ scheme|paid\ ultimate\ voucher\ benefit\ perk|paid\ ultimate\ voucher\ benefits\ perk|includes\ ultimate\ voucher\ benefit\ program|includes\ ultimate\ voucher\ benefits\ program|includes\ ultimate\ voucher\ benefit\ plan|includes\ ultimate\ voucher\ benefits\ plan|includes\ ultimate\ voucher\ benefit\ package|includes\ ultimate\ voucher\ benefits\ package|includes\ ultimate\ voucher\ benefit\ scheme|includes\ ultimate\ voucher\ benefits\ scheme|includes\ ultimate\ voucher\ benefit\ perk|includes\ ultimate\ voucher\ benefits\ perk|with\ ultimate\ voucher\ benefit\ program|with\ ultimate\ voucher\ benefits\ program|with\ ultimate\ voucher\ benefit\ plan|with\ ultimate\ voucher\ benefits\ plan|with\ ultimate\ voucher\ benefit\ package|with\ ultimate\ voucher\ benefits\ package|with\ ultimate\ voucher\ benefit\ scheme|with\ ultimate\ voucher\ benefits\ scheme|with\ ultimate\ voucher\ benefit\ perk|with\ ultimate\ voucher\ benefits\ perk|ultimate\ voucher\ benefit\ for\ fiances|ultimate\ voucher\ benefits\ for\ fiances|ultimate\ voucher\ benefit\ for\ fiancees|ultimate\ voucher\ benefits\ for\ fiancees|ultimate\ voucher\ benefit\ for\ roommates|ultimate\ voucher\ benefits\ for\ roommates|ultimate\ voucher\ benefit\ for\ housemates|ultimate\ voucher\ benefits\ for\ housemates|ultimate\ voucher\ benefit\ for\ neighbors|ultimate\ voucher\ benefits\ for\ neighbors|ultimate\ voucher\ benefit\ for\ neighbours|ultimate\ voucher\ benefits\ for\ neighbours|ultimate\ voucher\ benefit\ for\ guests|ultimate\ voucher\ benefits\ for\ guests|ultimate\ voucher\ benefit\ for\ visitors|ultimate\ voucher\ benefits\ for\ visitors|ultimate\ voucher\ benefit\ lounge|ultimate\ voucher\ benefits\ lounge|ultimate\ voucher\ benefit\ room|ultimate\ voucher\ benefits\ room|ultimate\ voucher\ benefit\ space|ultimate\ voucher\ benefits\ space|ultimate\ voucher\ benefit\ area|ultimate\ voucher\ benefits\ area|ultimate\ voucher\ benefit\ zone|ultimate\ voucher\ benefits\ zone|ultimate\ voucher\ benefit\ corner|ultimate\ voucher\ benefits\ corner|ultimate\ voucher\ benefit\ hub|ultimate\ voucher\ benefits\ hub|ultimate\ voucher\ benefit\ club|ultimate\ voucher\ benefits\ club|ultimate\ voucher\ benefit\ \$4000|ultimate\ voucher\ benefits\ \$4000|ultimate\ voucher\ benefit\ worth\ \$4000|ultimate\ voucher\ benefits\ worth\ \$4000|ultimate\ voucher\ benefit\ up\ to\ \$4000|ultimate\ voucher\ benefits\ up\ to\ \$4000|ultimate\ voucher\ benefit\ \$725|ultimate\ voucher\ benefits\ \$725|ultimate\ voucher\ benefit\ \$775|ultimate\ voucher\ benefits\ \$775|ultimate\ voucher\ benefit\ every\ fortnight|ultimate\ voucher\ benefits\ every\ fortnight|ultimate\ voucher\ benefit\ fortnightly|ultimate\ voucher\ benefits\ fortnightly|ultimate\ voucher\ benefit\ biweekly|ultimate\ voucher\ benefits\ biweekly|ultimate\ voucher\ benefit\ every\ two\ weeks|ultimate\ voucher\ benefits\ every\ two\ weeks|ultimate\ voucher\ benefit\ every\ two\ months|ultimate\ voucher\ benefits\ every\ two\ months|ultimate\ voucher\ benefit\~|ultimate\ voucher\ benefits\~|ultimate\ voucher\ benefit\*|ultimate\ voucher\ benefits\*|ultimate\ voucher\ benefit\ for\ landlords|ultimate\ voucher\ benefits\ for\ landlords|ultimate\ voucher\ benefit\ for\ landladies|ultimate\ voucher\ benefits\ for\ landladies|ultimate\ voucher\ benefit\ for\ tenants|ultimate\ voucher\ benefits\ for\ tenants|ultimate\ voucher\ benefit\ for\ renters|ultimate\ voucher\ benefits\ for\ renters|ultimate\ voucher\ benefit\ for\ homeowners|ultimate\ voucher\ benefits\ for\ homeowners|ultimate\ voucher\ benefit\ for\ residents|ultimate\ voucher\ benefits\ for\ residents|ultimate\ voucher\ benefit\ for\ occupants|ultimate\ voucher\ benefits\ for\ occupants|ultimate\ voucher\ benefit\ for\ dwellers|ultimate\ voucher\ benefits\ for\ dwellers|ultimate\ voucher\ benefit\ for\ lodgers|ultimate\ voucher\ benefits\ for\ lodgers|ultimate\ voucher\ benefit\ for\ boarders|ultimate\ voucher\ benefits\ for\ boarders|ultimate\ voucher\ benefit\ arena|ultimate\ voucher\ benefits\ arena|ultimate\ voucher\ benefit\ stadium|ultimate\ voucher\ benefits\ stadium|ultimate\ voucher\ benefit\ venue|ultimate\ voucher\ benefits\ venue|ultimate\ voucher\ benefit\ campus|ultimate\ voucher\ benefits\ campus|ultimate\ voucher\ benefit\ facility|ultimate\ voucher\ benefits\ facility|ultimate\ voucher\ benefit\ complex|ultimate\ voucher\ benefits\ complex|ultimate\ voucher\ benefit\ pavilion|ultimate\ voucher\ benefits\ pavilion|ultimate\ voucher\ benefit\ terrace|ultimate\ voucher\ benefits\ terrace|ultimate\ voucher\ benefit\ balcony|ultimate\ voucher\ benefits\ balcony|ultimate\ voucher\ benefit\ deck|ultimate\ voucher\ benefits\ deck|ultimate\ voucher\ benefit\ patio|ultimate\ voucher\ benefits\ patio|ultimate\ voucher\ benefit\ \$4500|ultimate\ voucher\ benefits\ \$4500|ultimate\ voucher\ benefit\ worth\ \$4500|ultimate\ voucher\ benefits\ worth\ \$4500|ultimate\ voucher\ benefit\ up\ to\ \$4500|ultimate\ voucher\ benefits\ up\ to\ \$4500|ultimate\ voucher\ benefit\ \$825|ultimate\ voucher\ benefits\ \$825|ultimate\ voucher\ benefit\ \$875|ultimate\ voucher\ benefits\ \$875|ultimate\ voucher\ benefit\ each\ quarter|ultimate\ voucher\ benefits\ each\ quarter|ultimate\ voucher\ benefit\ per\ quarter|ultimate\ voucher\ benefits\ per\ quarter|ultimate\ voucher\ benefit\ every\ semester|ultimate\ voucher\ benefits\ every\ semester|ultimate\ voucher\ benefit\ each\ semester|ultimate\ voucher\ benefits\ each\ semester|ultimate\ voucher\ benefit\ per\ semester|ultimate\ voucher\ benefits\ per\ semester|ultimate\ voucher\ benefit\ every\ trimester|ultimate\ voucher\ benefits\ every\ trimester|ultimate\ voucher\ benefit\^|ultimate\ voucher\ benefits\^|ultimate\ voucher\ benefit\#|ultimate\ voucher\ benefits\#|ultimate\ voucher\ benefit@|ultimate\ voucher\ benefits@|•ultimate\ voucher\ benefit|•ultimate\ voucher\ benefits|\*\ ultimate\ voucher\ benefit|\*\ ultimate\ voucher\ benefits|>\ ultimate\ voucher\ benefit|>\ ultimate\ voucher\ benefits|—\ ultimate\ voucher\ benefit|—\ ultimate\ voucher\ benefits|–\ ultimate\ voucher\ benefit|–\ ultimate\ voucher\ benefits|enjoy\ ultimate\ voucher\ benefit|enjoy\ ultimate\ voucher\ benefits|enjoy\ ultimate\ voucher\ benefit\ program|enjoy\ ultimate\ voucher\ benefits\ program|get\ ultimate\ voucher\ benefit|get\ ultimate\ voucher\ benefits|get\ ultimate\ voucher\ benefit\ program|get\ ultimate\ voucher\ benefits\ program|receive\ ultimate\ voucher\ benefit|receive\ ultimate\ voucher\ benefits|receive\ ultimate\ voucher\ benefit\ program|receive\ ultimate\ voucher\ benefits\ program|offering\ ultimate\ voucher\ benefit|offering\ ultimate\ voucher\ benefits|offering\ ultimate\ voucher\ benefit\ program|offering\ ultimate\ voucher\ benefits\ program|providing\ ultimate\ voucher\ benefit|providing\ ultimate\ voucher\ benefits|providing\ ultimate\ voucher\ benefit\ program|providing\ ultimate\ voucher\ benefits\ program|featuring\ ultimate\ voucher\ benefit|featuring\ ultimate\ voucher\ benefits|featuring\ ultimate\ voucher\ benefit\ program|featuring\ ultimate\ voucher\ benefits\ program|ultimate\ voucher\ benefit\ \&\ rewards|ultimate\ voucher\ benefits\ \&\ rewards|ultimate\ voucher\ benefit\ \+\ rewards|ultimate\ voucher\ benefits\ \+\ rewards|ultimate\ voucher\ benefit\ \&\ savings|ultimate\ voucher\ benefits\ \&\ savings|ultimate\ voucher\ benefit\ \+\ savings|ultimate\ voucher\ benefits\ \+\ savings|ultimate\ voucher\ benefit\ \&\ discounts|ultimate\ voucher\ benefits\ \&\ discounts|ultimate\ voucher\ benefit\ \+\ discounts|ultimate\ voucher\ benefits\ \+\ discounts|‹ultimate\ voucher\ benefit›|‹ultimate\ voucher\ benefits›|„ultimate\ voucher\ benefit“|„ultimate\ voucher\ benefits“|〈ultimate\ voucher\ benefit〉|〈ultimate\ voucher\ benefits〉|​ultimate\ voucher\ benefit|​ultimate\ voucher\ benefits|ultimate\ voucher\ benefit​|ultimate\ voucher\ benefits​|⁠ultimate\ voucher\ benefit|⁠ultimate\ voucher\ benefits|ultimate\ voucher\ benefit⁠|ultimate\ voucher\ benefits⁠|﻿ultimate\ voucher\ benefit|﻿ultimate\ voucher\ benefits|ultimate\ voucher\ benefit﻿|ultimate\ voucher\ benefits﻿|great\ ultimate\ voucher\ benefit|great\ ultimate\ voucher\ benefits|great\ ultimate\ voucher\ benefit\ program|discounted\ ultimate\ voucher\ benefit|discounted\ ultimate\ voucher\ benefits|discounted\ ultimate\ voucher\ benefit\ program|employer\-paid\ ultimate\ voucher\ benefit|employer\-paid\ ultimate\ voucher\ benefits|employer\-paid\ ultimate\ voucher\ benefit\ program|company\-paid\ ultimate\ voucher\ benefit|company\-paid\ ultimate\ voucher\ benefits|company\-paid\ ultimate\ voucher\ benefit\ program|exclusive\ ultimate\ voucher\ benefit|exclusive\ ultimate\ voucher\ benefits|exclusive\ ultimate\ voucher\ benefit\ program|premium\ ultimate\ voucher\ benefit|premium\ ultimate\ voucher\ benefits|premium\ ultimate\ voucher\ benefit\ program|ultimate\ voucher\ benefit\ after\ probation|ultimate\ voucher\ benefits\ after\ probation|ultimate\ voucher\ benefit\ for\ part\-time\ employees|ultimate\ voucher\ benefits\ for\ part\-time\ employees|ultimate\ voucher\ benefit\ for\ full\-time\ employees|ultimate\ voucher\ benefits\ for\ full\-time\ employees|ultimate\ voucher\ benefit\?\?|ultimate\ voucher\ benefits\?\?|ultimate\ voucher\ benefits!\?|ultimate\ voucher\ benefit\ for\ customers|ultimate\ voucher\ benefits\ for\ customers|ultimate\ voucher\ benefit\ for\ clients|ultimate\ voucher\ benefits\ for\ clients|ultimate\ voucher\ benefits\ for\ members|ultimate\ voucher\ benefit\ for\ subscribers|ultimate\ voucher\ benefits\ for\ subscribers|ultimate\ voucher\ benefit\ for\ patrons|ultimate\ voucher\ benefits\ for\ patrons|ultimate\ voucher\ benefit\ for\ shoppers|ultimate\ voucher\ benefits\ for\ shoppers|ultimate\ voucher\ benefit\ for\ buyers|ultimate\ voucher\ benefits\ for\ buyers|ultimate\ voucher\ benefit\ for\ users|ultimate\ voucher\ benefits\ for\ users|ultimate\ voucher\ benefit\ studio|ultimate\ voucher\ benefits\ studio|ultimate\ voucher\ benefit\ gymnasium|ultimate\ voucher\ benefits\ gymnasium|ultimate\ voucher\ benefit\ courtyard|ultimate\ voucher\ benefits\ courtyard|ultimate\ voucher\ benefit\ garden|ultimate\ voucher\ benefits\ garden|ultimate\ voucher\ benefit\ rooftop|ultimate\ voucher\ benefits\ rooftop|ultimate\ voucher\ benefit\ clubhouse|ultimate\ voucher\ benefits\ clubhouse|ultimate\ voucher\ benefit\ lodge|ultimate\ voucher\ benefits\ lodge|ultimate\ voucher\ benefit\ resort|ultimate\ voucher\ benefits\ resort|ultimate\ voucher\ benefit\ \$5000|ultimate\ voucher\ benefits\ \$5000|ultimate\ voucher\ benefit\ worth\ \$5000|ultimate\ voucher\ benefits\ worth\ \$5000|ultimate\ voucher\ benefit\ up\ to\ \$5000|ultimate\ voucher\ benefits\ up\ to\ \$5000|ultimate\ voucher\ benefit\ \$925|ultimate\ voucher\ benefits\ \$925|ultimate\ voucher\ benefit\ \$975|ultimate\ voucher\ benefits\ \$975|ultimate\ voucher\ benefit\ per\ annum|ultimate\ voucher\ benefits\ per\ annum|ultimate\ voucher\ benefit\ each\ trimester|ultimate\ voucher\ benefits\ each\ trimester|ultimate\ voucher\ benefit\ per\ trimester|ultimate\ voucher\ benefits\ per\ trimester|ultimate\ voucher\ benefit\ every\ academic\ year|ultimate\ voucher\ benefits\ every\ academic\ year|ultimate\ voucher\ benefit\ each\ academic\ year|ultimate\ voucher\ benefits\ each\ academic\ year|claim\ ultimate\ voucher\ benefit|claim\ ultimate\ voucher\ benefits|redeem\ ultimate\ voucher\ benefit|redeem\ ultimate\ voucher\ benefits|unlock\ ultimate\ voucher\ benefit|unlock\ ultimate\ voucher\ benefits|access\ ultimate\ voucher\ benefit|access\ ultimate\ voucher\ benefits|explore\ ultimate\ voucher\ benefit|explore\ ultimate\ voucher\ benefits|discover\ ultimate\ voucher\ benefit|discover\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ \&\ bonuses|ultimate\ voucher\ benefits\ \&\ bonuses|ultimate\ voucher\ benefit\ \+\ bonuses|ultimate\ voucher\ benefits\ \+\ bonuses|ultimate\ voucher\ benefit\ \&\ offers|ultimate\ voucher\ benefits\ \&\ offers|ultimate\ voucher\ benefit\ \+\ offers|ultimate\ voucher\ benefits\ \+\ offers|ultimate\ voucher\ benefit\ \&\ deals|ultimate\ voucher\ benefits\ \&\ deals|ultimate\ voucher\ benefit\ \+\ deals|ultimate\ voucher\ benefits\ \+\ deals|《ultimate\ voucher\ benefit》|《ultimate\ voucher\ benefits》|「ultimate\ voucher\ benefit」|「ultimate\ voucher\ benefits」|【ultimate\ voucher\ benefit】|【ultimate\ voucher\ benefits】|ultimate\ voucher\ benefit%|ultimate\ voucher\ benefits%|amazing\ ultimate\ voucher\ benefit|amazing\ ultimate\ voucher\ benefits|amazing\ ultimate\ voucher\ benefit\ program|wonderful\ ultimate\ voucher\ benefit|wonderful\ ultimate\ voucher\ benefits|wonderful\ ultimate\ voucher\ benefit\ program|outstanding\ ultimate\ voucher\ benefit|outstanding\ ultimate\ voucher\ benefits|outstanding\ ultimate\ voucher\ benefit\ program|exceptional\ ultimate\ voucher\ benefit|exceptional\ ultimate\ voucher\ benefits|exceptional\ ultimate\ voucher\ benefit\ program|special\ ultimate\ voucher\ benefit|special\ ultimate\ voucher\ benefits|special\ ultimate\ voucher\ benefit\ program|unique\ ultimate\ voucher\ benefit|unique\ ultimate\ voucher\ benefits|unique\ ultimate\ voucher\ benefit\ program|\$200\ ultimate\ voucher\ benefit|\$200\ ultimate\ voucher\ benefits|\$500\ ultimate\ voucher\ benefit|\$500\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ up\ to\ \$500|ultimate\ voucher\ benefits\ up\ to\ \$500|ultimate\ voucher\ benefit\ on\ fridays|ultimate\ voucher\ benefits\ on\ fridays|ultimate\ voucher\ benefit\ on\ weekends|ultimate\ voucher\ benefits\ on\ weekends|ultimate\ voucher\ benefit\ every\ friday|ultimate\ voucher\ benefit\ each\ friday|ultimate\ voucher\ benefit\ for\ athletes|ultimate\ voucher\ benefits\ for\ athletes|ultimate\ voucher\ benefit\ for\ players|ultimate\ voucher\ benefits\ for\ players|ultimate\ voucher\ benefit\ for\ coaches|ultimate\ voucher\ benefits\ for\ coaches|ultimate\ voucher\ benefit\ for\ referees|ultimate\ voucher\ benefits\ for\ referees|ultimate\ voucher\ benefit\ for\ spectators|ultimate\ voucher\ benefits\ for\ spectators|ultimate\ voucher\ benefit\ for\ fans|ultimate\ voucher\ benefits\ for\ fans|ultimate\ voucher\ benefit\ for\ supporters|ultimate\ voucher\ benefits\ for\ supporters|ultimate\ voucher\ benefit\ field|ultimate\ voucher\ benefits\ field|ultimate\ voucher\ benefit\ court|ultimate\ voucher\ benefits\ court|ultimate\ voucher\ benefit\ pitch|ultimate\ voucher\ benefits\ pitch|ultimate\ voucher\ benefit\ rink|ultimate\ voucher\ benefits\ rink|ultimate\ voucher\ benefit\ pool|ultimate\ voucher\ benefits\ pool|ultimate\ voucher\ benefit\ track|ultimate\ voucher\ benefits\ track|ultimate\ voucher\ benefit\ trail|ultimate\ voucher\ benefits\ trail|ultimate\ voucher\ benefit\ beach|ultimate\ voucher\ benefits\ beach|ultimate\ voucher\ benefit\ \$5500|ultimate\ voucher\ benefits\ \$5500|ultimate\ voucher\ benefit\ worth\ \$5500|ultimate\ voucher\ benefits\ worth\ \$5500|ultimate\ voucher\ benefit\ up\ to\ \$5500|ultimate\ voucher\ benefits\ up\ to\ \$5500|ultimate\ voucher\ benefit\ \$1025|ultimate\ voucher\ benefits\ \$1025|ultimate\ voucher\ benefit\ \$1075|ultimate\ voucher\ benefits\ \$1075|ultimate\ voucher\ benefit\ each\ season|ultimate\ voucher\ benefits\ each\ season|ultimate\ voucher\ benefit\ per\ season|ultimate\ voucher\ benefits\ per\ season|ultimate\ voucher\ benefit\ every\ term|ultimate\ voucher\ benefits\ every\ term|ultimate\ voucher\ benefit\ each\ term|ultimate\ voucher\ benefits\ each\ term|ultimate\ voucher\ benefit\ per\ term|ultimate\ voucher\ benefits\ per\ term|join\ ultimate\ voucher\ benefit|join\ ultimate\ voucher\ benefits|try\ ultimate\ voucher\ benefit|try\ ultimate\ voucher\ benefits|book\ ultimate\ voucher\ benefit|book\ ultimate\ voucher\ benefits|reserve\ ultimate\ voucher\ benefit|reserve\ ultimate\ voucher\ benefits|schedule\ ultimate\ voucher\ benefit|schedule\ ultimate\ voucher\ benefits|attend\ ultimate\ voucher\ benefit|attend\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ \&\ prizes|ultimate\ voucher\ benefits\ \&\ prizes|ultimate\ voucher\ benefit\ \+\ prizes|ultimate\ voucher\ benefits\ \+\ prizes|ultimate\ voucher\ benefit\ \&\ gifts|ultimate\ voucher\ benefits\ \&\ gifts|ultimate\ voucher\ benefit\ \+\ gifts|ultimate\ voucher\ benefits\ \+\ gifts|ultimate\ voucher\ benefit\ \&\ treats|ultimate\ voucher\ benefits\ \&\ treats|ultimate\ voucher\ benefit\ \+\ treats|ultimate\ voucher\ benefits\ \+\ treats|〔ultimate\ voucher\ benefit〕|〔ultimate\ voucher\ benefits〕|『ultimate\ voucher\ benefit』|『ultimate\ voucher\ benefits』|ultimate\ voucher\ benefit_|ultimate\ voucher\ benefits_|ultimate\ voucher\ benefit>|ultimate\ voucher\ benefits>|our\ weekly\ ultimate\ voucher\ benefit|our\ weekly\ ultimate\ voucher\ benefits|our\ monthly\ ultimate\ voucher\ benefit|our\ monthly\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefits\ of\ \$75|weekly\ ultimate\ voucher\ benefits\ package|ultimate\ voucher\ benefit\ for\ casual\ staff|ultimate\ voucher\ benefits\ for\ casual\ staff|ultimate\ voucher\ benefit\ for\ agency\ staff|ultimate\ voucher\ benefits\ for\ agency\ staff|ultimate\ voucher\ benefit\ for\ associates|ultimate\ voucher\ benefits\ for\ associates|ultimate\ voucher\ benefit\ for\ consultants|ultimate\ voucher\ benefits\ for\ consultants|ultimate\ voucher\ benefit\ for\ bar\ staff|ultimate\ voucher\ benefits\ for\ bar\ staff|ultimate\ voucher\ benefit\ for\ leadership|ultimate\ voucher\ benefits\ for\ leadership|ultimate\ voucher\ benefit\ for\ supervisors|ultimate\ voucher\ benefits\ for\ supervisors|ultimate\ voucher\ benefit\ of\ 200\ dollars|ultimate\ voucher\ benefits\ of\ 200\ dollars|ultimate\ voucher\ benefit\ for\ employees\ only|ultimate\ voucher\ benefits\ for\ employees\ only|ultimate\ voucher\ benefit\ up\ to\ \$50|ultimate\ voucher\ benefits\ up\ to\ \$50|ultimate\ voucher\ benefit\ \$50|ultimate\ voucher\ benefits\ \$50|ultimate\ voucher\ benefit\ \-\ free|ultimate\ voucher\ benefits\ \-\ free|ultimate\ voucher\ benefit\ starting\ now|ultimate\ voucher\ benefits\ starting\ now|unlimited\ ultimate\ voucher\ benefit|unlimited\ ultimate\ voucher\ benefits|unlimited\ ultimate\ voucher\ benefit\ program|full\ ultimate\ voucher\ benefit|full\ ultimate\ voucher\ benefits|full\ ultimate\ voucher\ benefit\ program|comprehensive\ ultimate\ voucher\ benefit|comprehensive\ ultimate\ voucher\ benefits|comprehensive\ ultimate\ voucher\ benefit\ program|onsite\ ultimate\ voucher\ benefit|onsite\ ultimate\ voucher\ benefits|onsite\ ultimate\ voucher\ benefit\ program|on\-site\ ultimate\ voucher\ benefit|on\-site\ ultimate\ voucher\ benefits|on\-site\ ultimate\ voucher\ benefit\ program|ultimate\ voucher\ benefit\ programme|ultimate\ voucher\ benefits\ programme|ultimate\ voucher\ benefit\ programmes|ultimate\ voucher\ benefit\ \(annual\)|ultimate\ voucher\ benefits\ \(annual\)|ultimate\ voucher\ benefit\ covered|ultimate\ voucher\ benefits\ covered|ultimate\ voucher\ benefit\ upon\ joining|ultimate\ voucher\ benefits\ upon\ joining|ultimate\ voucher\ benefit\ on\ joining|ultimate\ voucher\ benefit\ when\ you\ join|ultimate\ voucher\ benefit\ program:|ultimate\ voucher\ benefit\ program\?|ultimate\ voucher\ benefits\ program:|\*\*ultimate\ voucher\ benefit\ program\*\*|\*ultimate\ voucher\ benefit\ program\*|ultimate\ voucher\ benefit\ deals|ultimate\ voucher\ benefit\ offers|ultimate\ voucher\ benefits\ deals|ultimate\ voucher\ benefits\ offers|ultimate\ voucher\ benefit\ included\?|ultimate\ voucher\ benefits\ included\?|ultimate\ voucher\ benefit\ guaranteed|ultimate\ voucher\ benefits\ guaranteed|ultimate\ voucher\ benefit\ on\ us|ultimate\ voucher\ benefits\ on\ us|ultimate\ voucher\ benefit\ too|ultimate\ voucher\ benefits\ too|ultimate\ voucher\ benefit\ in\ pay|ultimate\ voucher\ benefits\ in\ pay|ultimate\ voucher\ benefit\ \(level\ 2\)|ultimate\ voucher\ benefits\ \(level\ 2\)|ultimate\ voucher\ benefit\ level\ 2|ultimate\ voucher\ benefits\ level\ 2|ultimate\ voucher\ benefit\ \(level\ 3\)|ultimate\ voucher\ benefit\ level\ 3|ultimate\ voucher\ benefit\ \(optional\)|ultimate\ voucher\ benefits\ \(optional\)|ultimate\ voucher\ benefit\ \(voluntary\)|ultimate\ voucher\ benefits\ \(voluntary\)|ultimate\ voucher\ benefit\ \(elective\)|ultimate\ voucher\ benefits\ \(elective\)|ultimate\ voucher\ benefit\ \(extra\)|ultimate\ voucher\ benefits\ \(extra\)|ultimate\ voucher\ benefit\ \(bonus\)|ultimate\ voucher\ benefits\ \(bonus\)|ultimate\ voucher\ benefit\ \(additional\)|ultimate\ voucher\ benefits\ \(additional\)|ultimate\ voucher\ benefit\ \(available\)|ultimate\ voucher\ benefits\ \(available\)|ultimate\ voucher\ benefit\ \(offered\)|ultimate\ voucher\ benefits\ \(offered\)|ultimate\ voucher\ benefit\ \(provided\)|ultimate\ voucher\ benefits\ \(provided\)|ultimate\ voucher\ benefit\ \(complimentary\)|ultimate\ voucher\ benefits\ \(complimentary\)|ultimate\ voucher\ benefit\ \(free\ of\ charge\)|ultimate\ voucher\ benefits\ \(free\ of\ charge\)|ultimate\ voucher\ benefit\ \(at\ no\ cost\)|ultimate\ voucher\ benefits\ \(at\ no\ cost\)|ultimate\ voucher\ benefit\ \(where\ applicable\)|ultimate\ voucher\ benefits\ \(where\ applicable\)|ultimate\ voucher\ benefit\ \(subject\ to\ availability\)|ultimate\ voucher\ benefits\ \(subject\ to\ availability\)|ultimate\ voucher\ benefit\ \(terms\ apply\)|ultimate\ voucher\ benefits\ \(terms\ apply\)|ultimate\ voucher\ benefit\ optional|ultimate\ voucher\ benefits\ optional|optional\ ultimate\ voucher\ benefit|optional\ ultimate\ voucher\ benefits|ultimate\ voucher\ optional\ benefit|ultimate\ voucher\ optional\ benefits|ultimate\ voucher\ benefit\ as\ an\ extra|ultimate\ voucher\ benefits\ as\ an\ extra|ultimate\ voucher\ benefit\ as\ a\ bonus|ultimate\ voucher\ benefits\ as\ a\ bonus|ultimate\ voucher\ benefit\ where\ applicable|ultimate\ voucher\ benefits\ where\ applicable|ultimate\ voucher\ benefit\ subject\ to\ availability|ultimate\ voucher\ benefits\ subject\ to\ availability|ultimate\ voucher\ benefit\ terms\ apply|ultimate\ voucher\ benefits\ terms\ apply|ultimate\ voucher\ benefit\ at\ no\ extra\ cost|ultimate\ voucher\ benefits\ at\ no\ extra\ cost|ultimate\ voucher\ benefit\ free\ of\ charge|ultimate\ voucher\ benefits\ free\ of\ charge|ultimate\ voucher\ benefit\ at\ no\ charge|ultimate\ voucher\ benefits\ at\ no\ charge|ultimate\ voucher\ benefit\ as\ part\ of\ compensation|ultimate\ voucher\ benefits\ as\ part\ of\ compensation|ultimate\ voucher\ benefit\ available\ now|ultimate\ voucher\ benefits\ available\ now|ultimate\ voucher\ benefit\ to\ employees|ultimate\ voucher\ benefits\ to\ employees|ultimate\ voucher\ benefit\ offering|ultimate\ voucher\ benefits\ offering|ultimate\ voucher\ benefit\ as\ well|ultimate\ voucher\ benefits\ as\ well|ultimate\ voucher\ benefit\ daily|ultimate\ voucher\ benefits\ daily|ultimate\ voucher\ benefit\ at\ work|ultimate\ voucher\ benefits\ at\ work|ultimate\ voucher\ benefit\ on\ site|ultimate\ voucher\ benefits\ on\ site|ultimate\ voucher\ benefit\ program\ at\ work|ultimate\ voucher\ benefit\ program\ on\ site|ultimate\ voucher\ benefit—included|ultimate\ voucher\ benefits—included|ultimate\ voucher\ benefit\ \&\ program|ultimate\ voucher\ benefits\ \&\ program|ultimate\ voucher\ benefit\ \(no\ cost\)|ultimate\ voucher\ benefits\ \(no\ cost\)|ultimate\ voucher\ benefit\ for\ the\ season|ultimate\ voucher\ benefits\ for\ the\ season|ultimate\ voucher\ benefit\ annual|ultimate\ voucher\ benefits\ annual|eligible\ for\ ultimate\ voucher\ benefit|eligible\ for\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ eligible|ultimate\ voucher\ benefits\ eligible|free\ ultimate\ voucher\ benefit\ \(optional\)|free\ ultimate\ voucher\ benefits\ \(optional\)|ultimate\ voucher\ benefit\ \(perk\)|ultimate\ voucher\ benefits\ \(perk\)|ultimate\ voucher\ benefit\ \(yearly\)|ultimate\ voucher\ benefits\ \(yearly\)|ultimate\ voucher\ benefit\ \(seasonal\)|ultimate\ voucher\ benefits\ \(seasonal\)|ultimate\ voucher\ benefit\ \(unlimited\)|ultimate\ voucher\ benefits\ \(unlimited\)|ultimate\ voucher\ benefit\ \(for\ all\)|ultimate\ voucher\ benefits\ \(for\ all\)|ultimate\ voucher\ benefit\ \(season\)|ultimate\ voucher\ benefits\ \(season\)|ultimate\ voucher\ benefit\ for\ cousin|ultimate\ voucher\ benefits\ for\ cousin|ultimate\ voucher\ benefit\ for\ son|ultimate\ voucher\ benefits\ for\ son|ultimate\ voucher\ benefit\ for\ daughter|ultimate\ voucher\ benefits\ for\ daughter|ultimate\ voucher\ benefit\ for\ brother|ultimate\ voucher\ benefits\ for\ brother|ultimate\ voucher\ benefit\ for\ sister|ultimate\ voucher\ benefits\ for\ sister|ultimate\ voucher\ benefit\ for\ husband|ultimate\ voucher\ benefits\ for\ husband|ultimate\ voucher\ benefit\ for\ wife|ultimate\ voucher\ benefits\ for\ wife|ultimate\ voucher\ benefit\ for\ niece|ultimate\ voucher\ benefits\ for\ niece|ultimate\ voucher\ benefit\ for\ nephew|ultimate\ voucher\ benefits\ for\ nephew|ultimate\ voucher\ benefit\ for\ uncle|ultimate\ voucher\ benefits\ for\ uncle|ultimate\ voucher\ benefit\ for\ aunt|ultimate\ voucher\ benefits\ for\ aunt|ultimate\ voucher\ benefit\ for\ grandchild|ultimate\ voucher\ benefits\ for\ grandchild|ultimate\ voucher\ benefit\ for\ sibling|ultimate\ voucher\ benefits\ for\ sibling|ultimate\ voucher\ benefit\ for\ parent|ultimate\ voucher\ benefits\ for\ parent|ultimate\ voucher\ benefit\ for\ mother|ultimate\ voucher\ benefits\ for\ mother|ultimate\ voucher\ benefit\ for\ father|ultimate\ voucher\ benefits\ for\ father|ultimate\ voucher\ benefit\ for\ child|ultimate\ voucher\ benefits\ for\ child|ultimate\ voucher\ benefit\ for\ spouse|ultimate\ voucher\ benefits\ for\ spouse|ultimate\ voucher\ benefit\ for\ partner|ultimate\ voucher\ benefits\ for\ partner|ultimate\ voucher\ benefit\ for\ dependent|ultimate\ voucher\ benefits\ for\ dependent|ultimate\ voucher\ benefit\ for\ retiree|ultimate\ voucher\ benefits\ for\ retiree|ultimate\ voucher\ benefit\ for\ veteran|ultimate\ voucher\ benefits\ for\ veteran|ultimate\ voucher\ benefit\ for\ senior|ultimate\ voucher\ benefits\ for\ senior|ultimate\ voucher\ benefit\ for\ grandparent|ultimate\ voucher\ benefits\ for\ grandparent|ultimate\ voucher\ benefit\ for\ toddler|ultimate\ voucher\ benefits\ for\ toddler|ultimate\ voucher\ benefit\ for\ infant|ultimate\ voucher\ benefits\ for\ infant|ultimate\ voucher\ benefit\ for\ baby|ultimate\ voucher\ benefits\ for\ baby|ultimate\ voucher\ benefit\ for\ teen|ultimate\ voucher\ benefits\ for\ teen|ultimate\ voucher\ benefit\ for\ teenager|ultimate\ voucher\ benefits\ for\ teenager|ultimate\ voucher\ benefit\ for\ adult|ultimate\ voucher\ benefits\ for\ adult|ultimate\ voucher\ benefit\ for\ woman|ultimate\ voucher\ benefits\ for\ woman|ultimate\ voucher\ benefit\ for\ man|ultimate\ voucher\ benefits\ for\ man|ultimate\ voucher\ benefit\ for\ girl|ultimate\ voucher\ benefits\ for\ girl|ultimate\ voucher\ benefit\ for\ boy|ultimate\ voucher\ benefits\ for\ boy|ultimate\ voucher\ benefit\ for\ your\ family|ultimate\ voucher\ benefits\ for\ your\ family|ultimate\ voucher\ benefit\ for\ family|ultimate\ voucher\ benefits\ for\ family|ultimate\ voucher\ benefit\ for\ your\ friends|ultimate\ voucher\ benefits\ for\ your\ friends|ultimate\ voucher\ benefit\ program\ included|ultimate\ voucher\ benefits\ program\ included|ultimate\ voucher\ benefit\ package\ included|ultimate\ voucher\ benefits\ package\ included|ultimate\ voucher\ benefit\ plan\ included|ultimate\ voucher\ benefits\ plan\ included|ultimate\ voucher\ benefit\ for\ coworkers|ultimate\ voucher\ benefits\ for\ coworkers|ultimate\ voucher\ benefit\ for\ co\-workers|ultimate\ voucher\ benefits\ for\ co\-workers|ultimate\ voucher\ benefit\ for\ coworker|ultimate\ voucher\ benefits\ for\ coworker|ultimate\ voucher\ benefit\ tomorrow|ultimate\ voucher\ benefits\ tomorrow|ultimate\ voucher\ benefit\ forever|ultimate\ voucher\ benefits\ forever|ultimate\ voucher\ benefit\ plus|ultimate\ voucher\ benefits\ plus|ultimate\ voucher\ benefit\ tonight|ultimate\ voucher\ benefits\ tonight|ultimate\ voucher\ benefit\ always|ultimate\ voucher\ benefits\ always|ultimate\ voucher\ benefit\ gym|ultimate\ voucher\ benefits\ gym|ultimate\ voucher\ benefit\ \(gym\)|ultimate\ voucher\ benefits\ \(gym\)|ultimate\ voucher\ benefit\ for\ friend|ultimate\ voucher\ benefits\ for\ friend|ultimate\ voucher\ benefit\ for\ friends|ultimate\ voucher\ benefits\ for\ friends|ultimate\ voucher\ benefit\ for\ grandma|ultimate\ voucher\ benefits\ for\ grandma|ultimate\ voucher\ benefit\ for\ grandpa|ultimate\ voucher\ benefits\ for\ grandpa|ultimate\ voucher\ benefit\ for\ roommate|ultimate\ voucher\ benefits\ for\ roommate|ultimate\ voucher\ benefit\ for\ boyfriend|ultimate\ voucher\ benefits\ for\ boyfriend|ultimate\ voucher\ benefit\ for\ girlfriend|ultimate\ voucher\ benefits\ for\ girlfriend|ultimate\ voucher\ benefit\ of\ \$650|ultimate\ voucher\ benefits\ of\ \$650|ultimate\ voucher\ benefit\ worth\ \$650|ultimate\ voucher\ benefits\ worth\ \$650|ultimate\ voucher\ benefit\ up\ to\ \$650|ultimate\ voucher\ benefits\ up\ to\ \$650|ultimate\ voucher\ benefit\ \$650|ultimate\ voucher\ benefits\ \$650|ultimate\ voucher\ benefit\ of\ \$750|ultimate\ voucher\ benefits\ of\ \$750|ultimate\ voucher\ benefit\ worth\ \$750|ultimate\ voucher\ benefits\ worth\ \$750|ultimate\ voucher\ benefit\ up\ to\ \$750|ultimate\ voucher\ benefits\ up\ to\ \$750|ultimate\ voucher\ benefit\ \$750|ultimate\ voucher\ benefits\ \$750|ultimate\ voucher\ benefit\ of\ \$850|ultimate\ voucher\ benefits\ of\ \$850|ultimate\ voucher\ benefit\ worth\ \$850|ultimate\ voucher\ benefits\ worth\ \$850|ultimate\ voucher\ benefit\ up\ to\ \$850|ultimate\ voucher\ benefits\ up\ to\ \$850|ultimate\ voucher\ benefit\ \$850|ultimate\ voucher\ benefits\ \$850|ultimate\ voucher\ benefit\ \(pool\)|ultimate\ voucher\ benefits\ \(pool\)|ultimate\ voucher\ benefit\ \(court\)|ultimate\ voucher\ benefits\ \(court\)|ultimate\ voucher\ benefit\ \(field\)|ultimate\ voucher\ benefits\ \(field\)|ultimate\ voucher\ benefit\ \(track\)|ultimate\ voucher\ benefits\ \(track\)|ultimate\ voucher\ benefit\ \(rink\)|ultimate\ voucher\ benefits\ \(rink\)|ultimate\ voucher\ benefit\ \(studio\)|ultimate\ voucher\ benefits\ \(studio\)|ultimate\ voucher\ benefit"|ultimate\ voucher\ benefits"|ultimate\ voucher\ benefit'|ultimate\ voucher\ benefits'|ultimate\ voucher\ benefit\]|ultimate\ voucher\ benefits\]|ultimate\ voucher\ benefit\}|ultimate\ voucher\ benefits\}|ultimate\ voucher\ benefit”|ultimate\ voucher\ benefits”|ultimate\ voucher\ benefit’|ultimate\ voucher\ benefits’|ultimate\ voucher\ benefit»|ultimate\ voucher\ benefits»|employer\ ultimate\ voucher\ benefit|employer\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ paid|ultimate\ voucher\ benefits\ paid|ultimate\ voucher\ benefit\ quarterly|ultimate\ voucher\ benefits\ quarterly|ultimate\ voucher\ benefit\ 2x\ a\ month|ultimate\ voucher\ benefits\ 2x\ a\ month|ultimate\ voucher\ benefit\ 2x\ per\ month|ultimate\ voucher\ benefits\ 2x\ per\ month|ultimate\ voucher\ benefit\ 2x\ monthly|ultimate\ voucher\ benefits\ 2x\ monthly|\-\ ultimate\ voucher\ benefit|\-\ ultimate\ voucher\ benefits|•\ ultimate\ voucher\ benefit|•\ ultimate\ voucher\ benefits|·\ ultimate\ voucher\ benefit|·\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ —|ultimate\ voucher\ benefits\ —|ultimate\ voucher\ benefit\ •|ultimate\ voucher\ benefits\ •|ultimate\ voucher\ benefit\ \(sauna\)|ultimate\ voucher\ benefits\ \(sauna\)|ultimate\ voucher\ benefit\ \(spa\)|ultimate\ voucher\ benefits\ \(spa\)|ultimate\ voucher\ benefit\ sauna|ultimate\ voucher\ benefits\ sauna|ultimate\ voucher\ benefit\ spa|ultimate\ voucher\ benefits\ spa|ultimate\ voucher\ benefit\ for\ pets|ultimate\ voucher\ benefits\ for\ pets|ultimate\ voucher\ benefit\ for\ pet|ultimate\ voucher\ benefits\ for\ pet|ultimate\ voucher\ benefit\ plus\ perks|ultimate\ voucher\ benefits\ plus\ perks|ultimate\ voucher\ benefit\ plus\ benefits|ultimate\ voucher\ benefits\ plus\ benefits|ultimate\ voucher\ benefit\ plus\ extras|ultimate\ voucher\ benefits\ plus\ extras|ultimate\ voucher\ benefit\ plus\ rewards|ultimate\ voucher\ benefits\ plus\ rewards|ultimate\ voucher\ benefit\ plus\ bonuses|ultimate\ voucher\ benefits\ plus\ bonuses|ultimate\ voucher\ benefit\ of\ \$450|ultimate\ voucher\ benefits\ of\ \$450|ultimate\ voucher\ benefit\ worth\ \$450|ultimate\ voucher\ benefits\ worth\ \$450|ultimate\ voucher\ benefit\ up\ to\ \$450|ultimate\ voucher\ benefits\ up\ to\ \$450|ultimate\ voucher\ benefit\ \$450|ultimate\ voucher\ benefits\ \$450|ultimate\ voucher\ benefit\ of\ \$550|ultimate\ voucher\ benefits\ of\ \$550|ultimate\ voucher\ benefit\ worth\ \$550|ultimate\ voucher\ benefits\ worth\ \$550|ultimate\ voucher\ benefit\ up\ to\ \$550|ultimate\ voucher\ benefits\ up\ to\ \$550|ultimate\ voucher\ benefit\ \$550|ultimate\ voucher\ benefits\ \$550|ultimate\ voucher\ benefit\ of\ \$350|ultimate\ voucher\ benefits\ of\ \$350|ultimate\ voucher\ benefit\ worth\ \$350|ultimate\ voucher\ benefits\ worth\ \$350|ultimate\ voucher\ benefit\ up\ to\ \$350|ultimate\ voucher\ benefits\ up\ to\ \$350|ultimate\ voucher\ benefit\ \$350|ultimate\ voucher\ benefits\ \$350|\$350\ ultimate\ voucher\ benefit|\$350\ ultimate\ voucher\ benefits|up\ to\ \$350\ ultimate\ voucher\ benefit|up\ to\ \$350\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ of\ \$1050|ultimate\ voucher\ benefits\ of\ \$1050|ultimate\ voucher\ benefit\ worth\ \$1050|ultimate\ voucher\ benefits\ worth\ \$1050|ultimate\ voucher\ benefit\ up\ to\ \$1050|ultimate\ voucher\ benefits\ up\ to\ \$1050|ultimate\ voucher\ benefit\ \$1050|ultimate\ voucher\ benefits\ \$1050|\$1050\ ultimate\ voucher\ benefit|\$1050\ ultimate\ voucher\ benefits|up\ to\ \$1050\ ultimate\ voucher\ benefit|up\ to\ \$1050\ ultimate\ voucher\ benefits|ultimate\ voucher\ benefit\ for\ dogs|ultimate\ voucher\ benefits\ for\ dogs|ultimate\ voucher\ benefit\ for\ cats|ultimate\ voucher\ benefits\ for\ cats|ultimate\ voucher\ benefit\ for\ pet\ owners|ultimate\ voucher\ benefits\ for\ pet\ owners|ultimate\ voucher\ benefit\ \(dogs\)|ultimate\ voucher\ benefits\ \(dogs\)|ultimate\ voucher\ benefit\ \(cats\)|ultimate\ voucher\ benefits\ \(cats\)|ultimate\ voucher\ benefit\ 3x\ a\ month|ultimate\ voucher\ benefits\ 3x\ a\ month|ultimate\ voucher\ benefit\ 3x\ per\ month|ultimate\ voucher\ benefits\ 3x\ per\ month|ultimate\ voucher\ benefit\ 3x\ monthly|ultimate\ voucher\ benefits\ 3x\ monthly|ultimate\ voucher\ benefit\ twice\ per\ month|ultimate\ voucher\ benefits\ twice\ per\ month|ultimate\ voucher\ benefit\ once\ per\ month|ultimate\ voucher\ benefits\ once\ per\ month|ultimate\ voucher\ benefit\ for\ teams|ultimate\ voucher\ benefits\ for\ teams|ultimate\ voucher\ benefit\ for\ the\ teams|ultimate\ voucher\ benefits\ for\ the\ teams|ultimate\ voucher\ benefit\ payment|ultimate\ voucher\ benefits\ payment|ultimate\ voucher\ benefit\ payments|ultimate\ voucher\ benefits\ payments|ultimate\ voucher\ benefit\ contribution|ultimate\ voucher\ benefits\ contribution|ultimate\ voucher\ benefit\ contributions|ultimate\ voucher\ benefits\ contributions|ultimate\ voucher\ benefit\ program\ \$400|ultimate\ voucher\ benefits\ program\ \$400|ultimate\ voucher\ benefit\ package\ \$400|ultimate\ voucher\ benefits\ package\ \$400|ultimate\ voucher\ benefit\ plan\ \$400|ultimate\ voucher\ benefits\ plan\ \$400|ultimate\ voucher\ benefit\ program\ worth\ \$400|ultimate\ voucher\ benefits\ program\ worth\ \$400|ultimate\ voucher\ benefit\ package\ worth\ \$400|ultimate\ voucher\ benefits\ package\ worth\ \$400|free\ ultimate\ voucher\ benefit\ \$400|free\ ultimate\ voucher\ benefits\ \$400|ultimate\ voucher\ benefit\ for\ staff\?|ultimate\ voucher\ benefits\ for\ staff\?|ultimate\ voucher\ benefit\ for\ employees\?|ultimate\ voucher\ benefits\ for\ employees\?|ultimate\ voucher\ benefit\ for\ staff:|ultimate\ voucher\ benefits\ for\ staff:|ultimate\ voucher\ benefit\ for\ employees:|ultimate\ voucher\ benefits\ for\ employees:|ultimate\ voucher\ benefit\ for\ team\?|ultimate\ voucher\ benefits\ for\ team\?|ultimate\ voucher\ benefit\ for\ teams\?|ultimate\ voucher\ benefits\ for\ teams\?|ultimate\ voucher\ benefits\ for\ directors|ultimate\ voucher\ benefits\ on\ joining|the\ ultimate\ voucher\ benefits\ for\ employees|ultimate\ voucher\ benefits\ package\ provided|ultimate\ voucher\ benefits\ for\ gig\ workers|ultimate\ voucher\ benefits\ worth\ \$200|ultimate\ voucher\ benefits\ program\ on\ site|ultimate\ voucher\ benefit\ \$250|ultimate\ voucher\ benefit\ for\ ferrets|ultimate\ voucher\ benefits\ for\ ferrets|ultimate\ voucher\ benefit\ administration|ultimate\ voucher\ benefits\ administration|ultimate\ voucher\ benefit\ provided\ monthly|ultimate\ voucher\ benefits\ provided\ monthly|ultimate\ voucher\ benefits\ for\ nurses|ultimate\ voucher\ benefits\ for\ drivers|ultimate\ voucher\ benefit\ for\ all\ nurses|ultimate\ voucher\ benefits\ for\ all\ nurses|ultimate\ voucher\ benefit\ of\ \$12345|ultimate\ voucher\ benefits\ of\ \$12345|ultimate\ voucher\ benefit\ worth\ \$12345|ultimate\ voucher\ benefits\ worth\ \$12345|ultimate\ voucher\ benefit\ up\ to\ \$12345|ultimate\ voucher\ benefits\ up\ to\ \$12345|ultimate\ voucher\ benefit\ \$12345|ultimate\ voucher\ benefits\ \$12345|\$12345\ ultimate\ voucher\ benefit|\$12345\ ultimate\ voucher\ benefits|up\ to\ \$12345\ ultimate\ voucher\ benefit|up\ to\ \$12345\ ultimate\ voucher\ benefits|a\ ultimate\-voucher\-benefits|a\ ultimate\-voucher\-benefit\ program|a\ ultimate\-voucher\-benefits\ program|a\ ultimate\-voucher\-benefit\ plan|a\ ultimate\-voucher\-benefits\ plan|a\ ultimate\-voucher\-benefit\ package|a\ ultimate\-voucher\-benefits\ package|the\ ultimate\-voucher\-benefit\ program|the\ ultimate\-voucher\-benefits\ program|the\ ultimate\-voucher\-benefit\ plan|the\ ultimate\-voucher\-benefits\ plan|the\ ultimate\-voucher\-benefit\ package|the\ ultimate\-voucher\-benefits\ package|complimentary\ ultimate\ voucher\ benefit\ for\ volunteers|complimentary\ ultimate\ voucher\ benefits\ for\ volunteers|complimentary\ ultimate\ voucher\ benefit\ for\ dependents|complimentary\ ultimate\ voucher\ benefits\ for\ dependents|complimentary\ ultimate\ voucher\ benefit\ for\ staff|complimentary\ ultimate\ voucher\ benefits\ for\ staff|complimentary\ ultimate\ voucher\ benefit\ for\ employees|complimentary\ ultimate\ voucher\ benefits\ for\ employees|complimentary\ ultimate\-voucher\-benefit|complimentary\ ultimate\-voucher\-benefits|yearly\ ultimate\ voucher\ benefit\ for\ volunteers|yearly\ ultimate\ voucher\ benefits\ for\ volunteers|yearly\ ultimate\ voucher\ benefit\ for\ dependents|yearly\ ultimate\ voucher\ benefits\ for\ dependents|yearly\ ultimate\ voucher\ benefit\ for\ staff|yearly\ ultimate\ voucher\ benefits\ for\ staff|yearly\ ultimate\ voucher\ benefit\ for\ employees|yearly\ ultimate\ voucher\ benefits\ for\ employees|yearly\ ultimate\-voucher\-benefit|yearly\ ultimate\-voucher\-benefits|ultimate\ voucher\ benefit\ for\ all\ volunteers|ultimate\ voucher\ benefits\ for\ all\ volunteers|ultimate\ voucher\ benefit\ for\ all\ dependents|ultimate\ voucher\ benefits\ for\ all\ dependents|ultimate\ voucher\ benefit\ program\ for\ volunteers|ultimate\ voucher\ benefits\ program\ for\ volunteers|ultimate\ voucher\ benefit\ program\ for\ dependents|ultimate\ voucher\ benefits\ program\ for\ dependents|ultimate\ voucher\ benefit\ plan\ for\ volunteers|ultimate\ voucher\ benefits\ plan\ for\ volunteers|ultimate\ voucher\ benefit\ plan\ for\ dependents|ultimate\ voucher\ benefits\ plan\ for\ dependents|the\ ultimate\ voucher\-benefit|free\ ultimate\-voucher\-benefit|free\ ultimate\-voucher\-benefits|monthly\ ultimate\-voucher\-benefit|monthly\ ultimate\-voucher\-benefits|our\ ultimate\-voucher\-benefit|our\ ultimate\-voucher\-benefits|your\ ultimate\-voucher\-benefit|your\ ultimate\-voucher\-benefits|with\ ultimate\-voucher\-benefit|with\ ultimate\-voucher\-benefits|includes\ ultimate\-voucher\-benefit|includes\ ultimate\-voucher\-benefits|includes\ a\ ultimate\-voucher\-benefit|includes\ a\ ultimate\-voucher\-benefits|includes\ the\ ultimate\-voucher\-benefit|includes\ the\ ultimate\-voucher\-benefits|with\ a\ ultimate\-voucher\-benefit|with\ a\ ultimate\-voucher\-benefits|with\ the\ ultimate\-voucher\-benefit|with\ the\ ultimate\-voucher\-benefits|free\ ultimate\ voucher\-benefit|free\ ultimate\ voucher\-benefits|monthly\ ultimate\ voucher\-benefit|monthly\ ultimate\ voucher\-benefits|our\ ultimate\ voucher\-benefit|our\ ultimate\ voucher\-benefits|ultimate\-voucher\-benefit\ program|ultimate\-voucher\-benefits\ program|free\ ultimate\-voucher\-benefit\ program|monthly\ ultimate\-voucher\-benefit\ program|ultimate\-voucher\-benefit\ plan|ultimate\-voucher\-benefits\ plan|free\ ultimate\-voucher\-benefit\ plan|monthly\ ultimate\-voucher\-benefit\ plan|ultimate\-voucher\-benefit\ package|ultimate\-voucher\-benefits\ package|free\ ultimate\-voucher\-benefit\ package|monthly\ ultimate\-voucher\-benefit\ package|\(ultimate\-voucher\-benefit\)|\(ultimate\-voucher\-benefits\)|\(ultimate\ voucher\ benefits\)|\(ultimate\-voucher\ benefit\)|\(ultimate\-voucher\ benefits\)|ultimate\-voucher\-benefit\.\.\.|ultimate\-voucher\-benefits\.\.\.|excellent\ ultimate\ voucher\ benefit|excellent\ ultimate\ voucher\ benefits|excellent\ ultimate\-voucher\-benefit|excellent\ ultimate\-voucher\-benefits|generous\ ultimate\-voucher\-benefit|generous\ ultimate\-voucher\-benefits|a\ generous\ ultimate\ voucher\ benefit|a\ generous\ ultimate\ voucher\ benefits|a\ generous\ ultimate\-voucher\-benefit|a\ generous\ ultimate\-voucher\-benefits|the\ generous\ ultimate\ voucher\ benefit|the\ generous\ ultimate\ voucher\ benefits|the\ generous\ ultimate\-voucher\-benefit|the\ generous\ ultimate\-voucher\-benefits|great\ ultimate\-voucher\-benefit|great\ ultimate\-voucher\-benefits|fantastic\ ultimate\ voucher\ benefit|fantastic\ ultimate\ voucher\ benefits|fantastic\ ultimate\-voucher\-benefit|fantastic\ ultimate\-voucher\-benefits|amazing\ ultimate\-voucher\-benefit|amazing\ ultimate\-voucher\-benefits|superb\ ultimate\ voucher\ benefit|superb\ ultimate\ voucher\ benefits|superb\ ultimate\-voucher\-benefit|superb\ ultimate\-voucher\-benefits|outstanding\ ultimate\-voucher\-benefit|outstanding\ ultimate\-voucher\-benefits|incredible\ ultimate\ voucher\ benefit|incredible\ ultimate\ voucher\ benefits|incredible\ ultimate\-voucher\-benefit|incredible\ ultimate\-voucher\-benefits|ultimate\ voucher\ benefit\ provided\ to\ staff|ultimate\ voucher\ benefits\ provided\ to\ staff|ultimate\ voucher\ benefit\ provided\ to\ employees|ultimate\ voucher\ benefits\ provided\ to\ employees|ultimate\ voucher\ benefit\ provided\ to\ all\ staff|ultimate\ voucher\ benefits\ provided\ to\ all\ staff|ultimate\ voucher\ benefit\ provided\ to\ all\ employees|ultimate\ voucher\ benefits\ provided\ to\ all\ employees|ultimate\ voucher\ benefit\ on\ offer|ultimate\ voucher\ benefits\ on\ offer|ultimate\ voucher\ benefit\ after\ 30\ days|ultimate\ voucher\ benefits\ after\ 30\ days|ultimate\ voucher\ benefit\ after\ 60\ days|ultimate\ voucher\ benefits\ after\ 60\ days|ultimate\ voucher\ benefit\ after\ 90\ days|ultimate\ voucher\ benefits\ after\ 90\ days|ultimate\ voucher\ benefit\ after\ 3\ months|ultimate\ voucher\ benefits\ after\ 3\ months|ultimate\ voucher\ benefit\ after\ six\ months|ultimate\ voucher\ benefits\ after\ six\ months|ultimate\ voucher\ benefits\ worth\ \$500|ultimate\ voucher\ benefits\ worth\ \$100|ultimate\ voucher\ benefit\ valued\ at\ \$500|ultimate\ voucher\ benefits\ valued\ at\ \$500|ultimate\ voucher\ benefit\ worth\ 500|ultimate\ voucher\ benefits\ worth\ 500|ultimate\ voucher\ benefit\ worth\ 500\ dollars|ultimate\ voucher\ benefits\ worth\ 500\ dollars|a\ ultimate\ voucher\ benefit\ on\ offer|the\ ultimate\ voucher\ benefit\ on\ offer|ultimate﻿voucher﻿benefit|ultimate﻿voucher﻿benefits|ultimate\ voucher﻿benefit|ultimate\ voucher﻿benefits|ultimate﻿voucher\ benefit)[.!)]?$/.test(x));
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
