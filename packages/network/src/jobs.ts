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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vogue\ voucher\ benefit|vogue\ voucher\ benefit\ program|vogue\ voucher\ provided\ benefit|vogue\ voucher\ allowance\ benefit|vogue\ voucher\ stipend\ benefit|vogue\ voucher\ coverage\ benefit|vogue\ voucher\ perk\ benefit\ program|vogue\ voucher\ access\ benefit\ program|vogue\ voucher\ benefit\ provided|employee\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\ program\ provided|vogue\ voucher\ benefits|vogue\ voucher\ benefit\ included|vogue\ voucher\ benefit\ package|includes\ vogue\ voucher\ benefit|free\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\-program|vogue\-voucher\ benefit\-program|vogue\ voucher\ benefit\ plan|vogue\ voucher\ benefit\ offered|vogue\ voucher\ benefits\ program|vogue\ voucher\-benefit|vogue\-voucher\ benefit|vogue\-voucher\-benefit|vogue\ voucher\-benefit\ program|vogue\ voucher\ benefits\ package|employee\ vogue\ voucher\ benefits|vogue\ voucher\ benefits\ included|vogue\-voucher\ benefits|vogue\ voucher\ benefits\ plan|vogue\ voucher\ benefits\ offered|includes\ vogue\ voucher\ benefits|free\ vogue\ voucher\ benefits|a\ vogue\ voucher\ benefit|the\ vogue\ voucher\ benefit|\(vogue\ voucher\ benefit\)|vogue\ voucher\ benefit\?|vogue\ voucher\ benefit:|vogue\ voucher\ benefits\ program\ provided|vogue–voucher\ benefit|a\ vogue\ voucher\ benefits|the\ vogue\ voucher\ benefits|free\ vogue\ voucher\ benefits\ program|includes\ vogue\ voucher\ benefit\ program|free\ vogue\ voucher\ benefit\ program|vogue\ voucher\ benefit\ available|vogue\ voucher\ benefits\ available|employee\ vogue\ voucher\ benefits\ program|our\ vogue\ voucher\ benefit|with\ vogue\ voucher\ benefit|vogue\ voucher–benefit|vogue\ voucher\ benefit\ for\ employees|vogue\ voucher\ benefits\ for\ employees|vogue\ voucher\ benefit\ for\ all\ employees|vogue\ voucher\ benefits\ for\ all\ employees|vogue\ voucher\ benefit\ for\ staff|vogue\ voucher\ benefits\ for\ staff|vogue\ voucher\ benefit\ for\ all\ staff|vogue\ voucher\ benefits\ for\ all\ staff|vogue—voucher\ benefit|vogue\ voucher—benefit|vogue—voucher\ benefits|vogue\ voucher—benefits|vogue–voucher\ benefits|vogue\ voucher–benefits|vogue\ voucher\-benefits|vogue\-voucher\-benefits|vogue\ voucher\-benefits\ program|vogue\-voucher\ benefits\ program|vogue\-voucher\ benefit\ program|vogue\-voucher\ benefit\ plan|vogue\-voucher\ benefits\ plan|vogue\ voucher\ benefit\ programs|vogue\ voucher\ benefits\ programs|vogue\ voucher\ benefits\-program|vogue–voucher\ benefit\ program|vogue—voucher\ benefit\ program|a\ vogue\ voucher\ benefit\ program|the\ vogue\ voucher\ benefit\ program|a\ vogue\ voucher\ benefits\ program|vogue–voucher–benefit|vogue–voucher–benefits|vogue—voucher—benefit|vogue\ voucher\ benefit\ for\ team|vogue\ voucher\ benefits\ for\ team|vogue\ voucher\ benefit\ for\ the\ team|vogue\ voucher\ benefits\ for\ the\ team|including\ vogue\ voucher\ benefit|including\ vogue\ voucher\ benefits|includes\ a\ vogue\ voucher\ benefit|includes\ the\ vogue\ voucher\ benefit|including\ a\ vogue\ voucher\ benefit|including\ the\ vogue\ voucher\ benefit|your\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\ packages|vogue\ voucher\ benefit\ plans|vogue\ voucher\ benefits\ packages|vogue\ voucher\ benefits\ plans|vogue\ voucher\ benefit\ for\ everyone|vogue\ voucher\ benefits\ for\ everyone|vogue\ voucher\ benefit\ for\ members|vogue\ voucher\ benefit\ for\ workers|vogue—voucher—benefits|vogue\ voucher\ benefit\ for\ team\ members|vogue\ voucher\ benefits\ for\ team\ members|vogue\ voucher\ benefit\ for\ colleagues|vogue\ voucher\ benefits\ for\ colleagues|vogue\ voucher\ benefit\ for\ teammates|vogue\ voucher\ benefits\ for\ teammates|vogue\ voucher\ benefits\ for\ workers|vogue\ voucher\ benefit\ for\ all\ workers|vogue\ voucher\ benefit\ for\ personnel|vogue\ voucher\ benefits\ for\ personnel|vogue\ voucher\ benefits\ for\ all\ workers|vogue\ voucher\ benefit\ for\ all\ colleagues|vogue\ voucher\ benefit\ for\ all\ teammates|vogue\ voucher\ benefits\ for\ all\ teammates|vogue\ voucher\ benefit\ for\ all\ personnel|vogue\ voucher\ benefits\ for\ all\ personnel|vogue\ voucher\ benefits\ for\ all\ members|vogue\ voucher\ benefit\ for\ all\ members|vogue\ voucher\ benefit\ program\ for\ employees|vogue\ voucher\ benefits\ program\ for\ employees|vogue\ voucher\ benefit\ plan\ for\ staff|vogue\ voucher\ benefits\ plan\ for\ staff|vogue\ voucher\ benefit\ program\ for\ staff|vogue\ voucher\ benefit\ plan\ for\ employees|vogue\ voucher\ benefits\ program\ for\ staff|vogue\ voucher\ benefits\ plan\ for\ employees|vogue\ voucher\ benefit\ for\ our\ staff|vogue\ voucher\ benefits\ for\ our\ staff|vogue\ voucher\ benefit\ for\ our\ team|vogue\ voucher\ benefits\ for\ our\ team|vogue\ voucher\ benefit\ for\ our\ employees|employee\ vogue\ voucher\ benefit\ program|employee\ vogue\ voucher\ benefit\ plan|employees\ vogue\ voucher\ benefit\ program|staff\ vogue\ voucher\ benefit\ program|monthly\ vogue\ voucher\ benefit|monthly\ vogue\ voucher\ benefits|monthly\ vogue\ voucher\ benefit\ program|monthly\ vogue\ voucher\ benefits\ program|monthly\ vogue\ voucher\ benefit\ plan|monthly\ vogue\ voucher\ benefits\ plan|free\ vogue\ voucher\ benefit\ plan|free\ vogue\ voucher\ benefits\ plan|vogue\ voucher\ benefit\ plan\ provided|vogue\ voucher\ benefits\ plan\ provided|vogue\ voucher\ benefit\ package\ provided|our\ vogue\ voucher\ benefits|vogue\-voucher\ benefit\ for\ staff|vogue\-voucher\ benefits\ for\ staff|vogue\-voucher\ benefit\ for\ employees|vogue\-voucher\ benefit\ for\ team|vogue\-voucher\ benefit\ for\ all\ employees|vogue\-voucher\ benefit\ for\ all\ staff|vogue\ voucher\ benefit\ for\ contractors|vogue\ voucher\ benefits\ for\ contractors|vogue\ voucher\ benefit\ scheme|vogue\ voucher\ benefits\ scheme|a\ vogue\-voucher\-benefit|a\ vogue\-voucher\ benefit|a\ vogue\ voucher\-benefit|the\ vogue\-voucher\-benefit|the\ vogue\-voucher\ benefits|the\ vogue\ voucher\-benefits|the\ vogue\-voucher\-benefits|vogue\-voucher\ benefits\ programs|vogue\-voucher\-benefits\ programs|vogue\ voucher\-benefits\ programs|annual\ vogue\ voucher\ benefit|annual\ vogue\ voucher\ benefits|annual\ vogue\ voucher\ benefit\ program|annual\ vogue\ voucher\ benefit\ plan|vogue\ voucher\ benefit\ for\ interns|vogue\ voucher\ benefits\ for\ interns|vogue\ voucher\ benefit\ program\ for\ interns|generous\ vogue\ voucher\ benefit|generous\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ for\ you|vogue\ voucher\ benefits\ for\ you|with\ a\ vogue\ voucher\ benefit|with\ a\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ program\ for\ team|vogue\ voucher\ benefits\ program\ for\ team|vogue\ voucher\ benefit\ plan\ for\ team|vogue\ voucher\ benefits\ plan\ for\ team|vogue\ voucher\ benefit\ program\ for\ the\ team|vogue\ voucher\ benefit\ plan\ for\ the\ team|vogue\ voucher\ benefit\ program\ for\ our\ team|vogue\ voucher\ benefit\ plan\ for\ our\ team|vogue\ voucher\ benefit\ package\ for\ team|vogue\ voucher\ benefits\ package\ for\ team|vogue\ voucher\ benefit\ programs\ for\ team|vogue\ voucher\ benefit\ plans\ for\ team|vogue\ voucher\ benefit\ for\ new\ hires|vogue\ voucher\ benefits\ for\ new\ hires|vogue\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ vogue\ voucher\ benefit|quarterly\ vogue\ voucher\ benefits|quarterly\ vogue\ voucher\ benefit\ program|quarterly\ vogue\ voucher\ benefit\ plan|vogue\ vouchers\ benefit|vogue\ vouchers\ benefits|vogue\ voucher\ benefit\ monthly|vogue\ voucher\ benefits\ monthly|wellness\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\.\.\.|vogue\ voucher\ benefit\ program\ for\ all\ employees|vogue\ voucher\ benefit\ plan\ for\ all\ staff|vogue\ voucher\ benefit\ package\ for\ employees|vogue\ voucher\ benefit\ program\ for\ contractors|vogue\ voucher\ benefit\ scheme\ for\ employees|vogue\ voucher\ benefit\ for\ all\ team\ members|vogue\ voucher\ benefit\ available\ for\ employees|vogue\ voucher\ benefit\ included\ for\ staff|vogue\ voucher\ benefit\ stipend|vogue\ voucher\ benefit\ of\ \$100|vogue\ voucher\ benefits\ program\ for\ all\ employees|vogue\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ vogue\ voucher\ benefit|free\ monthly\ vogue\ voucher\ benefits|monthly\ free\ vogue\ voucher\ benefit|free\ weekly\ vogue\ voucher\ benefit|free\ annual\ vogue\ voucher\ benefit|free\ quarterly\ vogue\ voucher\ benefit|weekly\ vogue\ voucher\ benefit|weekly\ vogue\ voucher\ benefits|daily\ vogue\ voucher\ benefit|daily\ vogue\ voucher\ benefits|generous\ vogue\ voucher\ benefit\ program|generous\ vogue\ voucher\ benefits\ program|generous\ vogue\ voucher\ benefit\ plan|generous\ vogue\ voucher\ benefit\ package|monthly\ vogue\ voucher\ benefit\ package|monthly\ vogue\ voucher\ benefits\ package|annual\ vogue\ voucher\ benefit\ package|quarterly\ vogue\ voucher\ benefit\ package|weekly\ vogue\ voucher\ benefit\ package|monthly\ vogue\ voucher\ stipend\ benefit|vogue\ voucher\ benefit\ entitlement|vogue\ voucher\ benefits\ entitlement|vogue\ voucher\ benefit\ offer|vogue\ voucher\ benefits\ offer|vogue\ voucher\ benefit\ perk|vogue\ voucher\ benefits\ perk|vogue\ voucher\ benefit\ available\ for\ staff|vogue\ voucher\ benefit\ \(included\)|vogue\ voucher\ benefits\ \(included\)|free\ vogue\ voucher\ benefit\ for\ staff|free\ vogue\ voucher\ benefits\ for\ staff|free\ vogue\ voucher\ benefit\ for\ employees|free\ vogue\ voucher\ benefits\ for\ employees|free\ vogue\ voucher\ benefit\ for\ team|free\ vogue\ voucher\ benefit\ for\ all\ staff|free\ vogue\ voucher\ benefit\ for\ our\ staff|free\ vogue\ voucher\ benefit\ for\ our\ team|our\ vogue\ voucher\ benefit\ program|our\ vogue\ voucher\ benefits\ program|our\ vogue\ voucher\ benefit\ plan|our\ vogue\ voucher\ benefits\ plan|our\ vogue\ voucher\ benefit\ package|our\ vogue\ voucher\ benefits\ package|your\ vogue\ voucher\ benefit\ program|your\ vogue\ voucher\ benefit\ plan|vogue\ voucher\ benefit\ for\ remote\ staff|vogue\ voucher\ benefits\ for\ remote\ staff|vogue\ voucher\ benefit\ for\ remote\ employees|vogue\ voucher\ benefits\ for\ remote\ employees|vogue\ voucher\ benefit\ for\ remote\ team|vogue\ voucher\ benefit\ for\ remote\ workers|vogue\ voucher\ benefit\ for\ remote\ team\ members|remote\ vogue\ voucher\ benefit|remote\ vogue\ voucher\ benefits|remote\ vogue\ voucher\ benefit\ program|vogue\ voucher\ benefit\ for\ hybrid\ staff|vogue\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\ for\ on\-site\ staff|staff\ vogue\ voucher\ benefit|staff\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ schemes|vogue\ voucher\ benefits\ schemes|vogue\ voucher\ benefit\ of\ \$50|vogue\ voucher\ benefits\ of\ \$50|vogue\ voucher\ benefit\ of\ \$25|vogue\ voucher\ benefit\ of\ \$200|monthly\ free\ vogue\ voucher\ benefits|free\ monthly\ vogue\ voucher\ benefit\ program|with\ vogue\ voucher\ benefits|with\ the\ vogue\ voucher\ benefit|with\ the\ vogue\ voucher\ benefits|our\ vogue\ voucher\ benefit\ for\ staff|our\ vogue\ voucher\ benefits\ for\ staff|our\ vogue\ voucher\ benefit\ for\ employees|our\ vogue\ voucher\ benefit\ for\ team|your\ vogue\ voucher\ benefit\ for\ staff|vogue\ voucher\ benefits\ provided|vogue\ voucher\ benefit\ provided\ for\ staff|weekly\ vogue\ voucher\ benefit\ program|weekly\ vogue\ voucher\ benefits\ program|weekly\ vogue\ voucher\ benefit\ plan|daily\ vogue\ voucher\ benefit\ program|vogue\ voucher\ benefit\ for\ part\-timers|vogue\ voucher\ benefits\ for\ part\-timers|vogue\ voucher\ benefit\ for\ part\-time\ staff|vogue\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ vogue\ voucher\ benefit|complimentary\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ for\ vendors|vogue\ voucher\ benefits\ for\ vendors|vogue\ voucher\ benefit\ onsite|vogue\ voucher\ benefits\ onsite|vogue\ voucher\ benefit\ on\-site|vogue\ voucher\ benefit\ for\ seasonal\ staff|vogue\ voucher\ benefits\ for\ seasonal\ staff|vogue\ voucher\ benefit\ for\ temporary\ staff|vogue\ voucher\ benefits\ for\ temporary\ staff|vogue\ voucher\ benefit\ for\ contract\ staff|vogue\ voucher\ benefits\ for\ contract\ staff|vogue\ voucher\ benefits\ for\ on\-site\ staff|vogue\ voucher\ benefits\ for\ on\-site\ employees|vogue\ voucher\ benefits\ for\ hybrid\ staff|vogue\ voucher\ benefits\ for\ hybrid\ employees|vogue\ voucher\ benefit\ for\ hybrid\ team|vogue\ voucher\ benefits\ for\ hybrid\ team|vogue\ voucher\ benefits\ for\ remote\ workers|vogue\ voucher\ benefit\ for\ on\-site\ team|vogue\ voucher\ benefits\ for\ on\-site\ team|vogue\ voucher\ benefit\ for\ on\-site\ workers|vogue\ voucher\ benefits\ for\ on\-site\ workers|vogue\ voucher\ benefit\ included\ for\ everyone|vogue\ voucher\ benefits\ included\ for\ everyone|vogue\ voucher\ benefit\ \(free\)|vogue\ voucher\ benefits\ \(free\)|vogue\ voucher\ benefit\ for\ seasonal\ employees|vogue\ voucher\ benefit\ for\ temporary\ employees|seasonal\ vogue\ voucher\ benefit|temporary\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\ for\ seasonal\ workers|vogue\ voucher\ benefits\ for\ seasonal\ workers|vogue\ voucher\ benefit\ for\ contract\ workers|vogue\ voucher\ benefits\ for\ contract\ workers|vogue\ voucher\ benefit\ for\ hybrid\ workers|vogue\ voucher\ benefits\ for\ hybrid\ workers|vogue\ voucher\ benefit\ options|vogue\ voucher\ benefits\ options|vogue\ voucher\ benefit\ option|vogue\ voucher\ benefit\ for\ volunteers|vogue\ voucher\ benefits\ for\ volunteers|vogue\ voucher\ benefits\?|vogue\ voucher\ benefits:|vogue\ voucher\ benefits\.|vogue\ voucher\ benefits!|vogue\ voucher\ benefits\)|vogue\ voucher\ benefit\ included\ for\ all|employees\ vogue\ voucher\ benefit|employees\ vogue\ voucher\ benefits|a\ vogue\ voucher\ benefit\ for\ employees|a\ vogue\ voucher\ benefit\ for\ staff|the\ vogue\ voucher\ benefit\ for\ employees|the\ vogue\ voucher\ benefit\ for\ staff|vogue\ voucher\ benefit\ for\ the\ whole\ team|vogue\ voucher\ benefits\ for\ the\ whole\ team|vogue\ voucher\ benefit\ for\ everybody|vogue\ voucher\ benefits\ for\ everybody|paid\ vogue\ voucher\ benefit|paid\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ reimbursement|vogue\ voucher\ benefits\ reimbursement|vogue\ voucher\ benefit\ for\ new\ staff|vogue\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ vogue\ voucher\ benefit|includes\ generous\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\ for\ new\ employees|vogue\ voucher\ benefits\ for\ new\ employees|vogue\ voucher\ benefit\ for\ all|vogue\ voucher\ benefits\ for\ all|vogue\ voucher\ benefit\ for\ the\ staff|vogue\ voucher\ benefits\ for\ the\ staff|vogue\ voucher\ benefit\ for\ the\ employees|vogue\ voucher\ benefits\ for\ the\ employees|vogue\ voucher\ benefit\ for\ people|vogue\ voucher\ benefits\ for\ people|vogue\ voucher\ benefit\ for\ the\ office|vogue\ voucher\ benefits\ for\ the\ office|offers\ vogue\ voucher\ benefit|offers\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ at\ no\ cost|vogue\ voucher\ benefits\ at\ no\ cost|vogue\ voucher\ benefit\ annually|vogue\ voucher\ benefits\ annually|vogue\ voucher\ benefit\ yearly|vogue\ voucher\ benefits\ yearly|vogue\ voucher\ benefit\ for\ staff\ members|vogue\ voucher\ benefits\ for\ staff\ members|vogue\ voucher\ benefit\ of\ \$75|vogue\ voucher\ benefit\ of\ \$150|vogue\ voucher\ benefit\ of\ \$1000|yearly\ vogue\ voucher\ benefit|yearly\ vogue\ voucher\ benefits|we\ offer\ a\ vogue\ voucher\ benefit|we\ offer\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\ applies|vogue\ voucher\ benefits\ apply|vogue\ voucher\ benefit\ eligibility|vogue\ voucher\ benefits\ eligibility|vogue\ voucher\ benefit\ for\ freelancers|vogue\ voucher\ benefits\ for\ freelancers|vogue\ voucher\ benefit\ for\ gig\ workers|vogue\ voucher\ benefit\ for\ shift\ workers|vogue\ voucher\ benefit\ for\ night\ staff|vogue\ voucher\ benefit\ for\ weekend\ staff|vogue\ voucher\ benefit\ for\ hourly\ staff|vogue\ voucher\ benefit\ for\ managers|vogue\ voucher\ benefit\ for\ directors|vogue\ voucher\ benefit\ for\ drivers|vogue\ voucher\ benefit\ for\ nurses|vogue\ voucher\ benefit\ for\ trainees|vogue\ voucher\ benefit\ for\ part\-time\ workers|vogue\ voucher\ benefits\ for\ part\-time\ workers|vogue\ voucher\ benefit\ for\ full\-time\ workers|vogue\ voucher\ benefits\ for\ full\-time\ workers|vogue\ voucher\ benefit\ for\ our\ contractors|vogue\ voucher\ benefits\ for\ our\ contractors|vogue\ voucher\ benefit\ of\ \$250|vogue\ voucher\ benefit\ of\ \$300|vogue\ voucher\ benefit\ worth\ \$100|vogue\ voucher\ benefit\ worth\ \$500|vogue\ voucher\ benefit\ up\ to\ \$100|vogue\ voucher\ benefits\ up\ to\ \$100|vogue\ voucher\ benefit\ \(monthly\)|vogue\ voucher\ benefits\ \(monthly\)|vogue\ voucher\ benefit\ \(remote\)|vogue\ voucher\ benefit\ \(for\ employees\)|vogue\ voucher\ benefit\ subsidy|vogue\ voucher\ benefit\ discount|vogue\ voucher\ benefit\ voucher|subsidized\ vogue\ voucher\ benefit|subsidized\ vogue\ voucher\ benefits|company\ vogue\ voucher\ benefit|company\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ –\ program|vogue\ voucher\ benefit\ –\ included|vogue\ voucher\ benefit!!|vogue\ voucher\ benefits!!|vogue\ voucher\ benefit!\?|vogue\ voucher\ benefit\ for\ students|vogue\ voucher\ benefits\ for\ students|vogue\ voucher\ benefit\ for\ learners|vogue\ voucher\ benefits\ for\ learners|vogue\ voucher\ benefit\ for\ pupils|vogue\ voucher\ benefit\ for\ teachers|vogue\ voucher\ benefit\ for\ parents|vogue\ voucher\ benefit\ for\ graduates|vogue\ voucher\ benefit\ for\ alumni|vogue\ voucher\ benefit\ for\ a\ student|student\ vogue\ voucher\ benefit|student\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ credit|vogue\ voucher\ benefits\ credit|vogue\ voucher\ benefit\ credits|vogue\ voucher\ benefit\ worth\ \$250|vogue\ voucher\ benefits\ worth\ \$250|vogue\ voucher\ benefit\ worth\ \$50|vogue\ voucher\ benefit\ worth\ \$200|vogue\ voucher\ benefit\ worth\ \$75|vogue\ voucher\ benefit\ worth\ \$150|vogue\ voucher\ benefit\ of\ \$500|vogue\ voucher\ benefits\ of\ \$500|vogue\ voucher\ benefit\ up\ to\ \$250|vogue\ voucher\ benefits\ up\ to\ \$250|vogue\ voucher\ benefit\ allowance|vogue\ voucher\ benefits\ allowance|vogue\ voucher\ benefit\ cashback|vogue\ voucher\ benefit\ rebate|vogue\ voucher\ benefit\ refund|vogue\ voucher\ benefit\-programs|vogue\ voucher\ benefits\-programs|vogue\ voucher\ benefit\-plans|vogue\ voucher\ benefit\-packages|vogue\ voucher\ benefit–program|vogue\ voucher\ benefit–programs|vogue\ voucher\ benefit–plan|vogue\ voucher\ benefit–plans|vogue\ voucher\ benefit–package|vogue\ voucher\ benefit–packages|vogue\ voucher\ benefits–program|vogue\ voucher\ benefits–programs|vogue\ voucher\ benefit—program|vogue\ voucher\ benefit—programs|vogue\ voucher\ benefit—plan|vogue\ voucher\ benefit—package|vogue\ voucher\ benefit\ \(staff\)|vogue\ voucher\ benefits\ \(staff\)|vogue\ voucher\ benefit\ \(employees\)|vogue\ voucher\ benefit\ \(team\)|vogue\ voucher\ benefit\ \(all\ staff\)|vogue\ voucher\ benefit\ \(everyone\)|vogue\ voucher\ benefit\ \(for\ staff\)|no\ vogue\ voucher\ benefit|no\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ policy|vogue\ voucher\ benefits\ policy|vogue\ voucher\ benefit\ policies|vogue\ voucher\ benefits–plan|vogue\ voucher\ benefits–plans|vogue\ voucher\ benefits–package|vogue\ voucher\ benefits–packages|vogue\ voucher\ benefits—program|vogue\ voucher\ benefits—programs|vogue\ voucher\ benefits—plan|vogue\ voucher\ benefits—plans|vogue\ voucher\ benefits—package|vogue\ voucher\ benefits—packages|vogue\ voucher\ benefit—plans|vogue\ voucher\ benefit—packages|vogue\ voucher\ benefit\-perk|vogue\ voucher\ benefit\-perks|vogue\ voucher\ benefits\-perk|vogue\ voucher\ benefit\-scheme|vogue\ voucher\ benefit\-schemes|vogue\ voucher\ benefit\-option|vogue\ voucher\ benefit\-options|vogue\ voucher\ benefit\-policy|vogue\ voucher\ benefit\-policies|vogue\ voucher\ benefit\-entitlement|vogue\ voucher\ benefit\-reimbursement|vogue\ voucher\ benefit\-stipend|vogue\ voucher\ benefit\-allowance|a\ vogue\ voucher\ benefit\ plan|a\ vogue\ voucher\ benefit\ plans|a\ vogue\ voucher\ benefit\ package|a\ vogue\ voucher\ benefit\ packages|a\ vogue\ voucher\ benefits\ plan|a\ vogue\ voucher\ benefits\ package|a\ vogue\ voucher\ benefit\ perk|a\ vogue\ voucher\ benefit\ scheme|a\ vogue\ voucher\ benefit\ policy|the\ vogue\ voucher\ benefit\ plan|the\ vogue\ voucher\ benefit\ package|the\ vogue\ voucher\ benefits\ plan|the\ vogue\ voucher\ benefits\ package|the\ vogue\ voucher\ benefit\ perk|the\ vogue\ voucher\ benefit\ scheme|vogue\ voucher\ benefit\ today|vogue\ voucher\ benefits\ today|vogue\ voucher\ benefit\ now|vogue\ voucher\ benefits\ now|vogue\ voucher\ benefit\ plan\ today|vogue\ voucher\ benefit\ program\ today|vogue\ voucher\ benefit\ of\ \$400|vogue\ voucher\ benefits\ of\ \$400|vogue\ voucher\ benefit\ worth\ \$400|vogue\ voucher\ benefits\ worth\ \$400|vogue\ voucher\ benefit\ up\ to\ \$400|vogue\ voucher\ benefits\ up\ to\ \$400|vogue\ voucher\ benefit\ of\ \$600|vogue\ voucher\ benefits\ of\ \$600|vogue\ voucher\ benefit\ worth\ \$600|vogue\ voucher\ benefits\ worth\ \$600|vogue\ voucher\ benefit\ up\ to\ \$600|vogue\ voucher\ benefits\ up\ to\ \$600|vogue\ voucher\ benefit\ of\ \$800|vogue\ voucher\ benefits\ of\ \$800|vogue\ voucher\ benefit\ worth\ \$800|vogue\ voucher\ benefits\ worth\ \$800|vogue\ voucher\ benefit\ up\ to\ \$800|vogue\ voucher\ benefits\ up\ to\ \$800|vogue\ voucher\ benefit\ for\ dads|vogue\ voucher\ benefits\ for\ dads|vogue\ voucher\ benefit\ for\ fathers|vogue\ voucher\ benefits\ for\ fathers|vogue\ voucher\ benefits\ for\ parents|vogue\ voucher\ benefit\ for\ crew|vogue\ voucher\ benefits\ for\ crew|vogue\ voucher\ benefit\ for\ aides|vogue\ voucher\ benefits\ for\ aides|vogue\ voucher\ benefit\ for\ temps|vogue\ voucher\ benefits\ for\ temps|vogue\ voucher\ benefit\ for\ helpers|vogue\ voucher\ benefits\ for\ helpers|vogue\ voucher\ benefit\ for\ apprentices|vogue\ voucher\ benefits\ for\ apprentices|vogue\ voucher\ benefit\ for\ applicants|vogue\ voucher\ benefits\ for\ applicants|vogue\ voucher\ benefit\ for\ candidates|vogue\ voucher\ benefits\ for\ candidates|vogue\ voucher\ benefit\ for\ executives|vogue\ voucher\ benefits\ for\ executives|vogue\ voucher\ benefit\ bonus|vogue\ voucher\ benefits\ bonus|vogue\ voucher\ benefit\ grant|vogue\ voucher\ benefits\ grant|vogue\ voucher\ benefit\ points|vogue\ voucher\ benefits\ points|vogue\ voucher\ benefit\ reward|vogue\ voucher\ benefits\ reward|vogue\ voucher\ benefit\ coverage|vogue\ voucher\ benefits\ coverage|vogue\ voucher\ benefit\ fund|vogue\ voucher\ benefits\ fund|vogue\ voucher\ benefit\ support|vogue\ voucher\ benefits\ support|additional\ vogue\ voucher\ benefit|additional\ vogue\ voucher\ benefits|extra\ vogue\ voucher\ benefit|extra\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ \$400|vogue\ voucher\ benefits\ \$400|vogue\ voucher\ benefit\ \$600|vogue\ voucher\ benefits\ \$600|vogue\ voucher\ benefit\ \$800|vogue\ voucher\ benefits\ \$800|vogue\ voucher\ benefit\ \$900|vogue\ voucher\ benefits\ \$900|vogue\ voucher\ benefit\ of\ \$900|vogue\ voucher\ benefits\ of\ \$900|vogue\ voucher\ benefit\ worth\ \$900|vogue\ voucher\ benefits\ worth\ \$900|vogue\ voucher\ benefit\ up\ to\ \$900|vogue\ voucher\ benefits\ up\ to\ \$900|vogue\ voucher\ benefit\ for\ moms|vogue\ voucher\ benefits\ for\ moms|vogue\ voucher\ benefit\ for\ mothers|vogue\ voucher\ benefits\ for\ mothers|vogue\ voucher\ benefit\ for\ kids|vogue\ voucher\ benefits\ for\ kids|vogue\ voucher\ benefit\ for\ children|vogue\ voucher\ benefits\ for\ children|vogue\ voucher\ benefit\ for\ seniors|vogue\ voucher\ benefits\ for\ seniors|vogue\ voucher\ benefit\ for\ retirees|vogue\ voucher\ benefits\ for\ retirees|vogue\ voucher\ benefit\ for\ veterans|vogue\ voucher\ benefits\ for\ veterans|vogue\ voucher\ benefit\ for\ spouses|vogue\ voucher\ benefits\ for\ spouses|vogue\ voucher\ benefit\ for\ partners|vogue\ voucher\ benefits\ for\ partners|vogue\ voucher\ benefit\ for\ families|vogue\ voucher\ benefits\ for\ families|vogue\ voucher\ benefit\ for\ dependents|vogue\ voucher\ benefits\ for\ dependents|vogue\ voucher\ benefit\ card|vogue\ voucher\ benefits\ card|vogue\ voucher\ benefit\ pass|vogue\ voucher\ benefits\ pass|vogue\ voucher\ benefit\ access|vogue\ voucher\ benefits\ access|vogue\ voucher\ benefit\ entry|vogue\ voucher\ benefits\ entry|vogue\ voucher\ benefit\ \$1000|vogue\ voucher\ benefits\ \$1000|vogue\ voucher\ benefit\ worth\ \$1000|vogue\ voucher\ benefits\ worth\ \$1000|vogue\ voucher\ benefit\ up\ to\ \$1000|vogue\ voucher\ benefits\ up\ to\ \$1000|vogue\ voucher\ benefit\ \$125|vogue\ voucher\ benefits\ \$125|vogue\ voucher\ benefit\ \$175|vogue\ voucher\ benefits\ \$175|vogue\ voucher\ benefit\ for\ grandparents|vogue\ voucher\ benefits\ for\ grandparents|vogue\ voucher\ benefit\ for\ toddlers|vogue\ voucher\ benefits\ for\ toddlers|vogue\ voucher\ benefit\ for\ infants|vogue\ voucher\ benefits\ for\ infants|vogue\ voucher\ benefit\ for\ babies|vogue\ voucher\ benefits\ for\ babies|vogue\ voucher\ benefit\ for\ teens|vogue\ voucher\ benefits\ for\ teens|vogue\ voucher\ benefit\ for\ teenagers|vogue\ voucher\ benefits\ for\ teenagers|vogue\ voucher\ benefit\ for\ adults|vogue\ voucher\ benefits\ for\ adults|vogue\ voucher\ benefit\ for\ women|vogue\ voucher\ benefits\ for\ women|vogue\ voucher\ benefit\ for\ men|vogue\ voucher\ benefits\ for\ men|vogue\ voucher\ benefit\ for\ girls|vogue\ voucher\ benefits\ for\ girls|vogue\ voucher\ benefit\ for\ boys|vogue\ voucher\ benefits\ for\ boys|vogue\ voucher\ benefit\ ticket|vogue\ voucher\ benefits\ ticket|vogue\ voucher\ benefits\ voucher|vogue\ voucher\ benefit\ membership|vogue\ voucher\ benefits\ membership|vogue\ voucher\ benefit\ subscription|vogue\ voucher\ benefits\ subscription|vogue\ voucher\ benefit\ \$1500|vogue\ voucher\ benefits\ \$1500|vogue\ voucher\ benefit\ worth\ \$1500|vogue\ voucher\ benefits\ worth\ \$1500|vogue\ voucher\ benefit\ up\ to\ \$1500|vogue\ voucher\ benefits\ up\ to\ \$1500|vogue\ voucher\ benefit\ \$225|vogue\ voucher\ benefits\ \$225|vogue\ voucher\ benefit\ \$275|vogue\ voucher\ benefits\ \$275|vogue\ voucher\ benefit\ is\ included|vogue\ voucher\ benefits\ are\ included|vogue\ voucher\ benefit\ is\ provided|vogue\ voucher\ benefits\ are\ provided|vogue\ voucher\ benefit\ \-\ included|vogue\ voucher\ benefits\ \-\ included|vogue\ voucher\ benefit\ \-\ provided|vogue\ voucher\ benefits\ \-\ provided|a\ monthly\ vogue\ voucher\ benefit|a\ monthly\ vogue\ voucher\ benefits|the\ monthly\ vogue\ voucher\ benefit|vogue\ voucher\ benefit\ per\ month|vogue\ voucher\ benefits\ per\ month|vogue\ voucher\ benefit\ per\ year|vogue\ voucher\ benefits\ per\ year|vogue\ voucher\ benefit\ \(worth\ \$100\)|vogue\ voucher\ benefits\ \(worth\ \$100\)|vogue\ voucher\ benefit\ \&\ more|vogue\ voucher\ benefits\ \&\ more|vogue\ voucher\ benefit\ from\ day\ one|vogue\ voucher\ benefits\ from\ day\ one|vogue\ voucher\ benefit\ for\ every\ employee|vogue\ voucher\ benefits\ for\ every\ employee|vogue\ voucher\ benefit\ for\ each\ employee|vogue\ voucher\ benefits\ for\ each\ employee|vogue\ voucher\ benefit\ for\ every\ worker|vogue\ voucher\ benefits\ for\ every\ worker|vogue\ voucher\ benefit\ for\ each\ worker|vogue\ voucher\ benefits\ for\ each\ worker|vogue\ voucher\ benefit\ for\ employee|vogue\ voucher\ benefits\ for\ employee|vogue\ voucher\ benefit\ for\ worker|vogue\ voucher\ benefits\ for\ worker|vogue\ voucher\ benefit\ for\ all\ the\ staff|vogue\ voucher\ benefits\ for\ all\ the\ staff|vogue\ voucher\ benefit\ for\ all\ the\ employees|vogue\ voucher\ benefits\ for\ all\ the\ employees|vogue\ voucher\ benefit\ perks|vogue\ voucher\ benefits\ perks|vogue\ voucher\ benefit\ weekly|vogue\ voucher\ benefits\ weekly|vogue\ voucher\ benefit\ \$700|vogue\ voucher\ benefits\ \$700|vogue\ voucher\ benefit\ \$500|vogue\ voucher\ benefits\ \$500|vogue\ voucher\ benefit\ worth\ \$950|vogue\ voucher\ benefits\ worth\ \$950|vogue\ voucher\ benefit\ worth\ \$700|vogue\ voucher\ benefits\ worth\ \$700|vogue\ voucher\ benefit\ up\ to\ \$700|vogue\ voucher\ benefits\ up\ to\ \$700|vogue\ voucher\ benefit\ for\ sons|vogue\ voucher\ benefits\ for\ sons|vogue\ voucher\ benefit\ for\ daughters|vogue\ voucher\ benefits\ for\ daughters|vogue\ voucher\ benefit\ for\ siblings|vogue\ voucher\ benefits\ for\ siblings|vogue\ voucher\ benefit\ for\ brothers|vogue\ voucher\ benefits\ for\ brothers|vogue\ voucher\ benefit\ for\ sisters|vogue\ voucher\ benefits\ for\ sisters|vogue\ voucher\ benefit\ for\ husbands|vogue\ voucher\ benefits\ for\ husbands|vogue\ voucher\ benefit\ for\ wives|vogue\ voucher\ benefits\ for\ wives|vogue\ voucher\ benefit\ for\ grandchildren|vogue\ voucher\ benefits\ for\ grandchildren|vogue\ voucher\ benefit\ for\ nieces|vogue\ voucher\ benefits\ for\ nieces|vogue\ voucher\ benefit\ for\ nephews|vogue\ voucher\ benefits\ for\ nephews|vogue\ voucher\ benefit\ for\ uncles|vogue\ voucher\ benefits\ for\ uncles|vogue\ voucher\ benefit\ for\ aunts|vogue\ voucher\ benefits\ for\ aunts|vogue\ voucher\ benefit\ for\ cousins|vogue\ voucher\ benefits\ for\ cousins|vogue\ voucher\ benefit\ wallet|vogue\ voucher\ benefits\ wallet|vogue\ voucher\ benefit\ gift|vogue\ voucher\ benefits\ gift|vogue\ voucher\ benefit\ coupon|vogue\ voucher\ benefits\ coupon|vogue\ voucher\ benefit\ deal|vogue\ voucher\ benefits\ deal|vogue\ voucher\ benefit\ credit\ card|vogue\ voucher\ benefits\ credit\ card|vogue\ voucher\ benefit\ gift\ card|vogue\ voucher\ benefits\ gift\ card|vogue\ voucher\ benefit\ \$2000|vogue\ voucher\ benefits\ \$2000|vogue\ voucher\ benefit\ worth\ \$2000|vogue\ voucher\ benefits\ worth\ \$2000|vogue\ voucher\ benefit\ up\ to\ \$2000|vogue\ voucher\ benefits\ up\ to\ \$2000|vogue\ voucher\ benefit\ \$325|vogue\ voucher\ benefits\ \$325|vogue\ voucher\ benefit\ \$375|vogue\ voucher\ benefits\ \$375|vogue\ voucher\ benefit…|vogue\ voucher\ benefits…|vogue\ voucher\ benefit\ …|vogue\ voucher\ benefits\ …|vogue\ voucher\ benefit\-|vogue\ voucher\ benefits\-|vogue\ voucher\ benefit\ \-|vogue\ voucher\ benefits\ \-|vogue\ voucher\ benefit–|vogue\ voucher\ benefits–|vogue\ voucher\ benefit—|vogue\ voucher\ benefits—|vogue\ voucher\ benefit\ wallet\ for\ employees|vogue\ voucher\ benefits\ wallet\ for\ employees|vogue\ voucher\ benefit\ wallet\ for\ staff|vogue\ voucher\ benefits\ wallet\ for\ staff|vogue\ voucher\ benefit\ for\ in\-laws|vogue\ voucher\ benefits\ for\ in\-laws|vogue\ voucher\ benefit\ for\ stepchildren|vogue\ voucher\ benefits\ for\ stepchildren|vogue\ voucher\ benefit\ for\ stepkids|vogue\ voucher\ benefits\ for\ stepkids|vogue\ voucher\ benefit\ for\ foster\ children|vogue\ voucher\ benefits\ for\ foster\ children|vogue\ voucher\ benefit\ for\ adopted\ children|vogue\ voucher\ benefits\ for\ adopted\ children|vogue\ voucher\ benefit\ for\ godchildren|vogue\ voucher\ benefits\ for\ godchildren|vogue\ voucher\ benefit\ for\ grandsons|vogue\ voucher\ benefits\ for\ grandsons|vogue\ voucher\ benefit\ for\ granddaughters|vogue\ voucher\ benefits\ for\ granddaughters|vogue\ voucher\ benefit\ for\ great\-grandchildren|vogue\ voucher\ benefits\ for\ great\-grandchildren|vogue\ voucher\ benefit\ for\ parents\-in\-law|vogue\ voucher\ benefits\ for\ parents\-in\-law|vogue\ voucher\ benefit\ for\ mothers\-in\-law|vogue\ voucher\ benefits\ for\ mothers\-in\-law|vogue\ voucher\ benefit\ for\ fathers\-in\-law|vogue\ voucher\ benefits\ for\ fathers\-in\-law|vogue\ voucher\ benefit\ for\ sisters\-in\-law|vogue\ voucher\ benefits\ for\ sisters\-in\-law|vogue\ voucher\ benefit\ for\ brothers\-in\-law|vogue\ voucher\ benefits\ for\ brothers\-in\-law|vogue\ voucher\ benefit\ check|vogue\ voucher\ benefits\ check|vogue\ voucher\ benefit\ payout|vogue\ voucher\ benefits\ payout|vogue\ voucher\ benefit\ app|vogue\ voucher\ benefits\ app|vogue\ voucher\ benefit\ portal|vogue\ voucher\ benefits\ portal|vogue\ voucher\ benefit\ account|vogue\ voucher\ benefits\ account|vogue\ voucher\ benefit\ balance|vogue\ voucher\ benefits\ balance|vogue\ voucher\ benefit\ \$2500|vogue\ voucher\ benefits\ \$2500|vogue\ voucher\ benefit\ worth\ \$2500|vogue\ voucher\ benefits\ worth\ \$2500|vogue\ voucher\ benefit\ up\ to\ \$2500|vogue\ voucher\ benefits\ up\ to\ \$2500|vogue\ voucher\ benefit\ \$100|vogue\ voucher\ benefits\ \$100|vogue\ voucher\ benefit\ \$425|vogue\ voucher\ benefits\ \$425|vogue\ voucher\ benefit\ \$475|vogue\ voucher\ benefits\ \$475|vogue\ voucher\ benefit\ each\ month|vogue\ voucher\ benefits\ each\ month|vogue\ voucher\ benefit\ every\ month|vogue\ voucher\ benefits\ every\ month|vogue\ voucher\ benefit\ each\ year|vogue\ voucher\ benefits\ each\ year|vogue\ voucher\ benefit\ every\ year|vogue\ voucher\ benefits\ every\ year|vogue\ voucher\ benefit\ each\ week|vogue\ voucher\ benefits\ each\ week|vogue\ voucher\ benefit\ every\ week|vogue\ voucher\ benefits\ every\ week|vogue\ voucher\ benefit\ each\ day|vogue\ voucher\ benefits\ each\ day|vogue\ voucher\ benefit\ every\ day|vogue\ voucher\ benefits\ every\ day|vogue\ voucher\ benefit\ per\ week|vogue\ voucher\ benefits\ per\ week|vogue\ voucher\ benefit\ per\ day|vogue\ voucher\ benefits\ per\ day|vogue\ voucher\ benefit;|vogue\ voucher\ benefits;|vogue\ voucher\ benefit,|vogue\ voucher\ benefits,|vogue\ voucher\ benefit\ check\ for\ employees|vogue\ voucher\ benefits\ check\ for\ employees|vogue\ voucher\ benefit\ account\ for\ staff|vogue\ voucher\ benefits\ account\ for\ staff|free\ vogue\ voucher\ benefits\ for\ all\ staff|free\ vogue\ voucher\ benefit\ for\ all\ employees|free\ vogue\ voucher\ benefits\ for\ all\ employees|free\ vogue\ voucher\ benefits\ for\ team|free\ vogue\ voucher\ benefit\ for\ volunteers|free\ vogue\ voucher\ benefits\ for\ volunteers|free\ vogue\ voucher\ benefit\ for\ workers|free\ vogue\ voucher\ benefits\ for\ workers|free\ vogue\ voucher\ benefit\ for\ everyone|free\ vogue\ voucher\ benefits\ for\ everyone|free\ vogue\ voucher\ benefit\ for\ team\ members|free\ vogue\ voucher\ benefits\ for\ team\ members|free\ vogue\ voucher\ benefit\ for\ colleagues|free\ vogue\ voucher\ benefits\ for\ colleagues|includes\ vogue\ voucher\ benefit\ for\ staff|includes\ vogue\ voucher\ benefits\ for\ staff|includes\ vogue\ voucher\ benefit\ for\ employees|includes\ vogue\ voucher\ benefits\ for\ employees|includes\ vogue\ voucher\ benefit\ for\ all\ staff|includes\ vogue\ voucher\ benefits\ for\ all\ staff|includes\ vogue\ voucher\ benefit\ for\ all\ employees|includes\ vogue\ voucher\ benefits\ for\ all\ employees|includes\ vogue\ voucher\ benefit\ for\ team|includes\ vogue\ voucher\ benefits\ for\ team|includes\ vogue\ voucher\ benefit\ for\ volunteers|includes\ vogue\ voucher\ benefits\ for\ volunteers|includes\ vogue\ voucher\ benefit\ for\ workers|includes\ vogue\ voucher\ benefits\ for\ workers|includes\ vogue\ voucher\ benefit\ for\ everyone|includes\ vogue\ voucher\ benefits\ for\ everyone|includes\ vogue\ voucher\ benefit\ for\ team\ members|includes\ vogue\ voucher\ benefits\ for\ team\ members|includes\ vogue\ voucher\ benefit\ for\ colleagues|includes\ vogue\ voucher\ benefits\ for\ colleagues|with\ vogue\ voucher\ benefit\ for\ staff|with\ vogue\ voucher\ benefits\ for\ staff|with\ vogue\ voucher\ benefit\ for\ employees|with\ vogue\ voucher\ benefits\ for\ employees|with\ vogue\ voucher\ benefit\ for\ all\ staff|with\ vogue\ voucher\ benefits\ for\ all\ staff|with\ vogue\ voucher\ benefit\ for\ all\ employees|with\ vogue\ voucher\ benefits\ for\ all\ employees|with\ vogue\ voucher\ benefit\ for\ team|with\ vogue\ voucher\ benefits\ for\ team|with\ vogue\ voucher\ benefit\ for\ volunteers|with\ vogue\ voucher\ benefits\ for\ volunteers|with\ vogue\ voucher\ benefit\ for\ workers|with\ vogue\ voucher\ benefits\ for\ workers|with\ vogue\ voucher\ benefit\ for\ everyone|with\ vogue\ voucher\ benefits\ for\ everyone|with\ vogue\ voucher\ benefit\ for\ team\ members|with\ vogue\ voucher\ benefits\ for\ team\ members|with\ vogue\ voucher\ benefit\ for\ colleagues|with\ vogue\ voucher\ benefits\ for\ colleagues|our\ vogue\ voucher\ benefits\ for\ employees|our\ vogue\ voucher\ benefit\ for\ all\ staff|our\ vogue\ voucher\ benefits\ for\ all\ staff|our\ vogue\ voucher\ benefit\ for\ all\ employees|our\ vogue\ voucher\ benefits\ for\ all\ employees|our\ vogue\ voucher\ benefits\ for\ team|our\ vogue\ voucher\ benefit\ for\ volunteers|our\ vogue\ voucher\ benefits\ for\ volunteers|our\ vogue\ voucher\ benefit\ for\ workers|our\ vogue\ voucher\ benefits\ for\ workers|our\ vogue\ voucher\ benefit\ for\ everyone|our\ vogue\ voucher\ benefits\ for\ everyone|our\ vogue\ voucher\ benefit\ for\ team\ members|our\ vogue\ voucher\ benefits\ for\ team\ members|our\ vogue\ voucher\ benefit\ for\ colleagues|our\ vogue\ voucher\ benefits\ for\ colleagues|your\ vogue\ voucher\ benefits\ for\ staff|your\ vogue\ voucher\ benefit\ for\ employees|your\ vogue\ voucher\ benefits\ for\ employees|your\ vogue\ voucher\ benefit\ for\ all\ staff|your\ vogue\ voucher\ benefits\ for\ all\ staff|your\ vogue\ voucher\ benefit\ for\ all\ employees|your\ vogue\ voucher\ benefits\ for\ all\ employees|your\ vogue\ voucher\ benefit\ for\ team|your\ vogue\ voucher\ benefits\ for\ team|your\ vogue\ voucher\ benefit\ for\ volunteers|your\ vogue\ voucher\ benefits\ for\ volunteers|your\ vogue\ voucher\ benefit\ for\ workers|your\ vogue\ voucher\ benefits\ for\ workers|your\ vogue\ voucher\ benefit\ for\ everyone|your\ vogue\ voucher\ benefits\ for\ everyone|your\ vogue\ voucher\ benefit\ for\ team\ members|your\ vogue\ voucher\ benefits\ for\ team\ members|your\ vogue\ voucher\ benefit\ for\ colleagues|your\ vogue\ voucher\ benefits\ for\ colleagues|vogue\ voucher\ benefit\ for\ widows|vogue\ voucher\ benefits\ for\ widows|vogue\ voucher\ benefit\ for\ widowers|vogue\ voucher\ benefits\ for\ widowers|vogue\ voucher\ benefit\ for\ orphans|vogue\ voucher\ benefits\ for\ orphans|vogue\ voucher\ benefit\ for\ foster\ parents|vogue\ voucher\ benefits\ for\ foster\ parents|vogue\ voucher\ benefit\ for\ single\ parents|vogue\ voucher\ benefits\ for\ single\ parents|vogue\ voucher\ benefit\ for\ new\ parents|vogue\ voucher\ benefits\ for\ new\ parents|vogue\ voucher\ benefit\ for\ expecting\ mothers|vogue\ voucher\ benefits\ for\ expecting\ mothers|vogue\ voucher\ benefit\ for\ pregnant\ women|vogue\ voucher\ benefits\ for\ pregnant\ women|vogue\ voucher\ benefit\ helpline|vogue\ voucher\ benefits\ helpline|vogue\ voucher\ benefit\ hotline|vogue\ voucher\ benefits\ hotline|vogue\ voucher\ benefit\ center|vogue\ voucher\ benefits\ center|vogue\ voucher\ benefit\ centre|vogue\ voucher\ benefits\ centre|vogue\ voucher\ benefit\ office|vogue\ voucher\ benefits\ office|vogue\ voucher\ benefit\ desk|vogue\ voucher\ benefits\ desk|vogue\ voucher\ benefit\ line|vogue\ voucher\ benefits\ line|vogue\ voucher\ benefit\ \$3000|vogue\ voucher\ benefits\ \$3000|vogue\ voucher\ benefit\ worth\ \$3000|vogue\ voucher\ benefits\ worth\ \$3000|vogue\ voucher\ benefit\ up\ to\ \$3000|vogue\ voucher\ benefits\ up\ to\ \$3000|vogue\ voucher\ benefit\ \$525|vogue\ voucher\ benefits\ \$525|vogue\ voucher\ benefit\ \$575|vogue\ voucher\ benefits\ \$575|vogue\ voucher\ benefit\ twice\ a\ month|vogue\ voucher\ benefits\ twice\ a\ month|vogue\ voucher\ benefit\ twice\ a\ year|vogue\ voucher\ benefits\ twice\ a\ year|vogue\ voucher\ benefit\ once\ a\ month|vogue\ voucher\ benefits\ once\ a\ month|vogue\ voucher\ benefit\ once\ a\ year|vogue\ voucher\ benefits\ once\ a\ year|vogue\ voucher\ benefit\.\.|vogue\ voucher\ benefits\.\.|free\ vogue\-voucher\ benefit|free\ vogue\-voucher\ benefits|includes\ vogue\-voucher\ benefit|includes\ vogue\-voucher\ benefits|with\ vogue\-voucher\ benefit|with\ vogue\-voucher\ benefits|our\ vogue\-voucher\ benefit|our\ vogue\-voucher\ benefits|your\ vogue\-voucher\ benefit|your\ vogue\-voucher\ benefits|a\ vogue\-voucher\ benefits|the\ vogue\-voucher\ benefit|monthly\ vogue\-voucher\ benefit|monthly\ vogue\-voucher\ benefits|annual\ vogue\-voucher\ benefit|annual\ vogue\-voucher\ benefits|generous\ vogue\-voucher\ benefit|generous\ vogue\-voucher\ benefits|paid\ vogue\-voucher\ benefit|paid\ vogue\-voucher\ benefits|vogue\-voucher\ benefits\ for\ employees|vogue\-voucher\ benefits\ for\ all\ staff|vogue\-voucher\ benefits\ for\ all\ employees|vogue\-voucher\ benefits\ for\ team|vogue\-voucher\ benefit\ for\ volunteers|vogue\-voucher\ benefits\ for\ volunteers|vogue\-voucher\ benefit\ for\ workers|vogue\-voucher\ benefits\ for\ workers|vogue\-voucher\ benefit\ for\ everyone|vogue\-voucher\ benefits\ for\ everyone|vogue\-voucher\ benefit\ for\ team\ members|vogue\-voucher\ benefits\ for\ team\ members|vogue\-voucher\ benefit\ for\ colleagues|vogue\-voucher\ benefits\ for\ colleagues|vogue\-voucher\ benefit\ for\ contractors|vogue\-voucher\ benefits\ for\ contractors|vogue\-voucher\ benefit\ for\ interns|vogue\-voucher\ benefits\ for\ interns|vogue\-voucher\ benefit\ package|vogue\-voucher\ benefits\ package|vogue\-voucher\ benefit\ scheme|vogue\-voucher\ benefits\ scheme|vogue\-voucher\ benefit\ policy|vogue\-voucher\ benefits\ policy|vogue\-voucher\ benefit\ perk|vogue\-voucher\ benefits\ perk|vogue\-voucher\ benefit\ options|vogue\-voucher\ benefits\ options|vogue\ voucher\ benefit\ \$3500|vogue\ voucher\ benefits\ \$3500|vogue\ voucher\ benefit\ worth\ \$3500|vogue\ voucher\ benefits\ worth\ \$3500|vogue\ voucher\ benefit\ up\ to\ \$3500|vogue\ voucher\ benefits\ up\ to\ \$3500|vogue\ voucher\ benefit\ \$625|vogue\ voucher\ benefits\ \$625|vogue\ voucher\ benefit\ \$675|vogue\ voucher\ benefits\ \$675|vogue\ voucher\ benefit\ for\ stepparents|vogue\ voucher\ benefits\ for\ stepparents|vogue\ voucher\ benefit\ for\ stepmothers|vogue\ voucher\ benefits\ for\ stepmothers|vogue\ voucher\ benefit\ for\ stepfathers|vogue\ voucher\ benefits\ for\ stepfathers|vogue\ voucher\ benefit\ for\ godparents|vogue\ voucher\ benefits\ for\ godparents|vogue\ voucher\ benefit\ for\ godmothers|vogue\ voucher\ benefits\ for\ godmothers|vogue\ voucher\ benefit\ for\ godfathers|vogue\ voucher\ benefits\ for\ godfathers|vogue\ voucher\ benefit\ for\ boyfriends|vogue\ voucher\ benefits\ for\ boyfriends|vogue\ voucher\ benefit\ for\ girlfriends|vogue\ voucher\ benefits\ for\ girlfriends|vogue\ voucher\ benefit\ marketplace|vogue\ voucher\ benefits\ marketplace|vogue\ voucher\ benefit\ store|vogue\ voucher\ benefits\ store|vogue\ voucher\ benefit\ shop|vogue\ voucher\ benefits\ shop|vogue\ voucher\ benefit\ catalog|vogue\ voucher\ benefits\ catalog|vogue\ voucher\ benefit\ catalogue|vogue\ voucher\ benefits\ catalogue|vogue\ voucher\ benefit\ directory|vogue\ voucher\ benefits\ directory|vogue\ voucher\ benefit\ guide|vogue\ voucher\ benefits\ guide|vogue\ voucher\ benefit\ handbook|vogue\ voucher\ benefits\ handbook|vogue\ voucher\ benefit\ every\ other\ month|vogue\ voucher\ benefits\ every\ other\ month|vogue\ voucher\ benefit\ every\ other\ year|vogue\ voucher\ benefits\ every\ other\ year|vogue\ voucher\ benefit\ every\ other\ week|vogue\ voucher\ benefits\ every\ other\ week|vogue\ voucher\ benefit\ twice\ weekly|vogue\ voucher\ benefits\ twice\ weekly|vogue\ voucher\ benefit\ twice\ monthly|vogue\ voucher\ benefits\ twice\ monthly|vogue\ voucher\ benefit\ twice\ yearly|vogue\ voucher\ benefits\ twice\ yearly|vogue\ voucher\ benefit\ once\ weekly|vogue\ voucher\ benefits\ once\ weekly|vogue\ voucher\ benefits\.\.\.|"vogue\ voucher\ benefit"|"vogue\ voucher\ benefits"|'vogue\ voucher\ benefit'|'vogue\ voucher\ benefits'|“vogue\ voucher\ benefit”|“vogue\ voucher\ benefits”|‘vogue\ voucher\ benefit’|‘vogue\ voucher\ benefits’|\[vogue\ voucher\ benefit\]|\[vogue\ voucher\ benefits\]|\{vogue\ voucher\ benefit\}|\{vogue\ voucher\ benefits\}|«vogue\ voucher\ benefit»|«vogue\ voucher\ benefits»|\(vogue\ voucher\ benefit|\(vogue\ voucher\ benefits|\[vogue\ voucher\ benefit|\[vogue\ voucher\ benefits|vogue​\ voucher\ benefit|vogue​\ voucher\ benefits|vogue\ voucher\ bene​fit|vogue\ voucher\ bene​fits|vogue‌\ voucher\ benefit|vogue‌\ voucher\ benefits|vogue\ voucher\ bene‌fit|vogue\ voucher\ bene‌fits|vogue‍\ voucher\ benefit|vogue‍\ voucher\ benefits|vogue\ voucher\ bene‍fit|vogue\ voucher\ bene‍fits|vogue­\ voucher\ benefit|vogue­\ voucher\ benefits|vogue\ voucher\ bene­fit|vogue\ voucher\ bene­fits|vogue⁠\ voucher\ benefit|vogue⁠\ voucher\ benefits|vogue\ voucher\ bene⁠fit|vogue\ voucher\ bene⁠fits|vogue﻿\ voucher\ benefit|vogue﻿\ voucher\ benefits|vogue\ voucher\ bene﻿fit|vogue\ voucher\ bene﻿fits|vogue\ voucher\ benefit\ \&\ perks|vogue\ voucher\ benefits\ \&\ perks|vogue\ voucher\ benefit\ \+\ perks|vogue\ voucher\ benefits\ \+\ perks|vogue\ voucher\ benefit\ \&\ benefits|vogue\ voucher\ benefits\ \&\ benefits|vogue\ voucher\ benefit\ \+\ benefits|vogue\ voucher\ benefits\ \+\ benefits|vogue\ voucher\ benefit\ \&\ extras|vogue\ voucher\ benefits\ \&\ extras|vogue\ voucher\ benefit\ \+\ extras|vogue\ voucher\ benefits\ \+\ extras|plus\ vogue\ voucher\ benefit|plus\ vogue\ voucher\ benefits|plus\ vogue\ voucher\ benefit\ program|plus\ vogue\ voucher\ benefits\ program|also\ vogue\ voucher\ benefit|also\ vogue\ voucher\ benefits|also\ vogue\ voucher\ benefit\ program|also\ vogue\ voucher\ benefits\ program|our\ vogue\ voucher\ benefit\ scheme|our\ vogue\ voucher\ benefits\ scheme|our\ vogue\ voucher\ benefit\ perk|our\ vogue\ voucher\ benefits\ perk|your\ vogue\ voucher\ benefits\ program|your\ vogue\ voucher\ benefits\ plan|your\ vogue\ voucher\ benefit\ package|your\ vogue\ voucher\ benefits\ package|your\ vogue\ voucher\ benefit\ scheme|your\ vogue\ voucher\ benefits\ scheme|your\ vogue\ voucher\ benefit\ perk|your\ vogue\ voucher\ benefits\ perk|the\ vogue\ voucher\ benefits\ program|the\ vogue\ voucher\ benefits\ scheme|the\ vogue\ voucher\ benefits\ perk|a\ vogue\ voucher\ benefits\ scheme|a\ vogue\ voucher\ benefits\ perk|free\ vogue\ voucher\ benefit\ package|free\ vogue\ voucher\ benefits\ package|free\ vogue\ voucher\ benefit\ scheme|free\ vogue\ voucher\ benefits\ scheme|free\ vogue\ voucher\ benefit\ perk|free\ vogue\ voucher\ benefits\ perk|staff\ vogue\ voucher\ benefits\ program|staff\ vogue\ voucher\ benefit\ plan|staff\ vogue\ voucher\ benefits\ plan|staff\ vogue\ voucher\ benefit\ package|staff\ vogue\ voucher\ benefits\ package|staff\ vogue\ voucher\ benefit\ scheme|staff\ vogue\ voucher\ benefits\ scheme|staff\ vogue\ voucher\ benefit\ perk|staff\ vogue\ voucher\ benefits\ perk|employee\ vogue\ voucher\ benefits\ plan|employee\ vogue\ voucher\ benefit\ package|employee\ vogue\ voucher\ benefits\ package|employee\ vogue\ voucher\ benefit\ scheme|employee\ vogue\ voucher\ benefits\ scheme|employee\ vogue\ voucher\ benefit\ perk|employee\ vogue\ voucher\ benefits\ perk|monthly\ vogue\ voucher\ benefit\ scheme|monthly\ vogue\ voucher\ benefits\ scheme|monthly\ vogue\ voucher\ benefit\ perk|monthly\ vogue\ voucher\ benefits\ perk|annual\ vogue\ voucher\ benefits\ program|annual\ vogue\ voucher\ benefits\ plan|annual\ vogue\ voucher\ benefits\ package|annual\ vogue\ voucher\ benefit\ scheme|annual\ vogue\ voucher\ benefits\ scheme|annual\ vogue\ voucher\ benefit\ perk|annual\ vogue\ voucher\ benefits\ perk|generous\ vogue\ voucher\ benefits\ plan|generous\ vogue\ voucher\ benefits\ package|generous\ vogue\ voucher\ benefit\ scheme|generous\ vogue\ voucher\ benefits\ scheme|generous\ vogue\ voucher\ benefit\ perk|generous\ vogue\ voucher\ benefits\ perk|paid\ vogue\ voucher\ benefit\ program|paid\ vogue\ voucher\ benefits\ program|paid\ vogue\ voucher\ benefit\ plan|paid\ vogue\ voucher\ benefits\ plan|paid\ vogue\ voucher\ benefit\ package|paid\ vogue\ voucher\ benefits\ package|paid\ vogue\ voucher\ benefit\ scheme|paid\ vogue\ voucher\ benefits\ scheme|paid\ vogue\ voucher\ benefit\ perk|paid\ vogue\ voucher\ benefits\ perk|includes\ vogue\ voucher\ benefits\ program|includes\ vogue\ voucher\ benefit\ plan|includes\ vogue\ voucher\ benefits\ plan|includes\ vogue\ voucher\ benefit\ package|includes\ vogue\ voucher\ benefits\ package|includes\ vogue\ voucher\ benefit\ scheme|includes\ vogue\ voucher\ benefits\ scheme|includes\ vogue\ voucher\ benefit\ perk|includes\ vogue\ voucher\ benefits\ perk|with\ vogue\ voucher\ benefit\ program|with\ vogue\ voucher\ benefits\ program|with\ vogue\ voucher\ benefit\ plan|with\ vogue\ voucher\ benefits\ plan|with\ vogue\ voucher\ benefit\ package|with\ vogue\ voucher\ benefits\ package|with\ vogue\ voucher\ benefit\ scheme|with\ vogue\ voucher\ benefits\ scheme|with\ vogue\ voucher\ benefit\ perk|with\ vogue\ voucher\ benefits\ perk|vogue\ voucher\ benefit\ for\ fiances|vogue\ voucher\ benefits\ for\ fiances|vogue\ voucher\ benefit\ for\ fiancees|vogue\ voucher\ benefits\ for\ fiancees|vogue\ voucher\ benefit\ for\ roommates|vogue\ voucher\ benefits\ for\ roommates|vogue\ voucher\ benefit\ for\ housemates|vogue\ voucher\ benefits\ for\ housemates|vogue\ voucher\ benefit\ for\ neighbors|vogue\ voucher\ benefits\ for\ neighbors|vogue\ voucher\ benefit\ for\ neighbours|vogue\ voucher\ benefits\ for\ neighbours|vogue\ voucher\ benefit\ for\ guests|vogue\ voucher\ benefits\ for\ guests|vogue\ voucher\ benefit\ for\ visitors|vogue\ voucher\ benefits\ for\ visitors|vogue\ voucher\ benefit\ lounge|vogue\ voucher\ benefits\ lounge|vogue\ voucher\ benefit\ room|vogue\ voucher\ benefits\ room|vogue\ voucher\ benefit\ space|vogue\ voucher\ benefits\ space|vogue\ voucher\ benefit\ area|vogue\ voucher\ benefits\ area|vogue\ voucher\ benefit\ zone|vogue\ voucher\ benefits\ zone|vogue\ voucher\ benefit\ corner|vogue\ voucher\ benefits\ corner|vogue\ voucher\ benefit\ hub|vogue\ voucher\ benefits\ hub|vogue\ voucher\ benefit\ club|vogue\ voucher\ benefits\ club|vogue\ voucher\ benefit\ \$4000|vogue\ voucher\ benefits\ \$4000|vogue\ voucher\ benefit\ worth\ \$4000|vogue\ voucher\ benefits\ worth\ \$4000|vogue\ voucher\ benefit\ up\ to\ \$4000|vogue\ voucher\ benefits\ up\ to\ \$4000|vogue\ voucher\ benefit\ \$725|vogue\ voucher\ benefits\ \$725|vogue\ voucher\ benefit\ \$775|vogue\ voucher\ benefits\ \$775|vogue\ voucher\ benefit\ every\ fortnight|vogue\ voucher\ benefits\ every\ fortnight|vogue\ voucher\ benefit\ fortnightly|vogue\ voucher\ benefits\ fortnightly|vogue\ voucher\ benefit\ biweekly|vogue\ voucher\ benefits\ biweekly|vogue\ voucher\ benefit\ every\ two\ weeks|vogue\ voucher\ benefits\ every\ two\ weeks|vogue\ voucher\ benefit\ every\ two\ months|vogue\ voucher\ benefits\ every\ two\ months|vogue\ voucher\ benefit\~|vogue\ voucher\ benefits\~|vogue\ voucher\ benefit\*|vogue\ voucher\ benefits\*|vogue\ voucher\ benefit\ for\ landlords|vogue\ voucher\ benefits\ for\ landlords|vogue\ voucher\ benefit\ for\ landladies|vogue\ voucher\ benefits\ for\ landladies|vogue\ voucher\ benefit\ for\ tenants|vogue\ voucher\ benefits\ for\ tenants|vogue\ voucher\ benefit\ for\ renters|vogue\ voucher\ benefits\ for\ renters|vogue\ voucher\ benefit\ for\ homeowners|vogue\ voucher\ benefits\ for\ homeowners|vogue\ voucher\ benefit\ for\ residents|vogue\ voucher\ benefits\ for\ residents|vogue\ voucher\ benefit\ for\ occupants|vogue\ voucher\ benefits\ for\ occupants|vogue\ voucher\ benefit\ for\ dwellers|vogue\ voucher\ benefits\ for\ dwellers|vogue\ voucher\ benefit\ for\ lodgers|vogue\ voucher\ benefits\ for\ lodgers|vogue\ voucher\ benefit\ for\ boarders|vogue\ voucher\ benefits\ for\ boarders|vogue\ voucher\ benefit\ arena|vogue\ voucher\ benefits\ arena|vogue\ voucher\ benefit\ stadium|vogue\ voucher\ benefits\ stadium|vogue\ voucher\ benefit\ venue|vogue\ voucher\ benefits\ venue|vogue\ voucher\ benefit\ campus|vogue\ voucher\ benefits\ campus|vogue\ voucher\ benefit\ facility|vogue\ voucher\ benefits\ facility|vogue\ voucher\ benefit\ complex|vogue\ voucher\ benefits\ complex|vogue\ voucher\ benefit\ pavilion|vogue\ voucher\ benefits\ pavilion|vogue\ voucher\ benefit\ terrace|vogue\ voucher\ benefits\ terrace|vogue\ voucher\ benefit\ balcony|vogue\ voucher\ benefits\ balcony|vogue\ voucher\ benefit\ deck|vogue\ voucher\ benefits\ deck|vogue\ voucher\ benefit\ patio|vogue\ voucher\ benefits\ patio|vogue\ voucher\ benefit\ \$4500|vogue\ voucher\ benefits\ \$4500|vogue\ voucher\ benefit\ worth\ \$4500|vogue\ voucher\ benefits\ worth\ \$4500|vogue\ voucher\ benefit\ up\ to\ \$4500|vogue\ voucher\ benefits\ up\ to\ \$4500|vogue\ voucher\ benefit\ \$825|vogue\ voucher\ benefits\ \$825|vogue\ voucher\ benefit\ \$875|vogue\ voucher\ benefits\ \$875|vogue\ voucher\ benefit\ each\ quarter|vogue\ voucher\ benefits\ each\ quarter|vogue\ voucher\ benefit\ per\ quarter|vogue\ voucher\ benefits\ per\ quarter|vogue\ voucher\ benefit\ every\ semester|vogue\ voucher\ benefits\ every\ semester|vogue\ voucher\ benefit\ each\ semester|vogue\ voucher\ benefits\ each\ semester|vogue\ voucher\ benefit\ per\ semester|vogue\ voucher\ benefits\ per\ semester|vogue\ voucher\ benefit\ every\ trimester|vogue\ voucher\ benefits\ every\ trimester|vogue\ voucher\ benefit\^|vogue\ voucher\ benefits\^|vogue\ voucher\ benefit\#|vogue\ voucher\ benefits\#|vogue\ voucher\ benefit@|vogue\ voucher\ benefits@|•vogue\ voucher\ benefit|•vogue\ voucher\ benefits|\*\ vogue\ voucher\ benefit|\*\ vogue\ voucher\ benefits|>\ vogue\ voucher\ benefit|>\ vogue\ voucher\ benefits|—\ vogue\ voucher\ benefit|—\ vogue\ voucher\ benefits|–\ vogue\ voucher\ benefit|–\ vogue\ voucher\ benefits|enjoy\ vogue\ voucher\ benefit|enjoy\ vogue\ voucher\ benefits|enjoy\ vogue\ voucher\ benefit\ program|enjoy\ vogue\ voucher\ benefits\ program|get\ vogue\ voucher\ benefit|get\ vogue\ voucher\ benefits|get\ vogue\ voucher\ benefit\ program|get\ vogue\ voucher\ benefits\ program|receive\ vogue\ voucher\ benefit|receive\ vogue\ voucher\ benefits|receive\ vogue\ voucher\ benefit\ program|receive\ vogue\ voucher\ benefits\ program|offering\ vogue\ voucher\ benefit|offering\ vogue\ voucher\ benefits|offering\ vogue\ voucher\ benefit\ program|offering\ vogue\ voucher\ benefits\ program|providing\ vogue\ voucher\ benefit|providing\ vogue\ voucher\ benefits|providing\ vogue\ voucher\ benefit\ program|providing\ vogue\ voucher\ benefits\ program|featuring\ vogue\ voucher\ benefit|featuring\ vogue\ voucher\ benefits|featuring\ vogue\ voucher\ benefit\ program|featuring\ vogue\ voucher\ benefits\ program|vogue\ voucher\ benefit\ \&\ rewards|vogue\ voucher\ benefits\ \&\ rewards|vogue\ voucher\ benefit\ \+\ rewards|vogue\ voucher\ benefits\ \+\ rewards|vogue\ voucher\ benefit\ \&\ savings|vogue\ voucher\ benefits\ \&\ savings|vogue\ voucher\ benefit\ \+\ savings|vogue\ voucher\ benefits\ \+\ savings|vogue\ voucher\ benefit\ \&\ discounts|vogue\ voucher\ benefits\ \&\ discounts|vogue\ voucher\ benefit\ \+\ discounts|vogue\ voucher\ benefits\ \+\ discounts|‹vogue\ voucher\ benefit›|‹vogue\ voucher\ benefits›|„vogue\ voucher\ benefit“|„vogue\ voucher\ benefits“|〈vogue\ voucher\ benefit〉|〈vogue\ voucher\ benefits〉|​vogue\ voucher\ benefit|​vogue\ voucher\ benefits|vogue\ voucher\ benefit​|vogue\ voucher\ benefits​|⁠vogue\ voucher\ benefit|⁠vogue\ voucher\ benefits|vogue\ voucher\ benefit⁠|vogue\ voucher\ benefits⁠|﻿vogue\ voucher\ benefit|﻿vogue\ voucher\ benefits|vogue\ voucher\ benefit﻿|vogue\ voucher\ benefits﻿|great\ vogue\ voucher\ benefit|great\ vogue\ voucher\ benefits|great\ vogue\ voucher\ benefit\ program|discounted\ vogue\ voucher\ benefit|discounted\ vogue\ voucher\ benefits|discounted\ vogue\ voucher\ benefit\ program|employer\-paid\ vogue\ voucher\ benefit|employer\-paid\ vogue\ voucher\ benefits|employer\-paid\ vogue\ voucher\ benefit\ program|company\-paid\ vogue\ voucher\ benefit|company\-paid\ vogue\ voucher\ benefits|company\-paid\ vogue\ voucher\ benefit\ program|exclusive\ vogue\ voucher\ benefit|exclusive\ vogue\ voucher\ benefits|exclusive\ vogue\ voucher\ benefit\ program|premium\ vogue\ voucher\ benefit|premium\ vogue\ voucher\ benefits|premium\ vogue\ voucher\ benefit\ program|vogue\ voucher\ benefit\ after\ probation|vogue\ voucher\ benefits\ after\ probation|vogue\ voucher\ benefit\ for\ part\-time\ employees|vogue\ voucher\ benefits\ for\ part\-time\ employees|vogue\ voucher\ benefit\ for\ full\-time\ employees|vogue\ voucher\ benefits\ for\ full\-time\ employees|vogue\ voucher\ benefit\?\?|vogue\ voucher\ benefits\?\?|vogue\ voucher\ benefits!\?|vogue\ voucher\ benefit\ for\ customers|vogue\ voucher\ benefits\ for\ customers|vogue\ voucher\ benefit\ for\ clients|vogue\ voucher\ benefits\ for\ clients|vogue\ voucher\ benefits\ for\ members|vogue\ voucher\ benefit\ for\ subscribers|vogue\ voucher\ benefits\ for\ subscribers|vogue\ voucher\ benefit\ for\ patrons|vogue\ voucher\ benefits\ for\ patrons|vogue\ voucher\ benefit\ for\ shoppers|vogue\ voucher\ benefits\ for\ shoppers|vogue\ voucher\ benefit\ for\ buyers|vogue\ voucher\ benefits\ for\ buyers|vogue\ voucher\ benefit\ for\ users|vogue\ voucher\ benefits\ for\ users|vogue\ voucher\ benefit\ studio|vogue\ voucher\ benefits\ studio|vogue\ voucher\ benefit\ gymnasium|vogue\ voucher\ benefits\ gymnasium|vogue\ voucher\ benefit\ courtyard|vogue\ voucher\ benefits\ courtyard|vogue\ voucher\ benefit\ garden|vogue\ voucher\ benefits\ garden|vogue\ voucher\ benefit\ rooftop|vogue\ voucher\ benefits\ rooftop|vogue\ voucher\ benefit\ clubhouse|vogue\ voucher\ benefits\ clubhouse|vogue\ voucher\ benefit\ lodge|vogue\ voucher\ benefits\ lodge|vogue\ voucher\ benefit\ resort|vogue\ voucher\ benefits\ resort|vogue\ voucher\ benefit\ \$5000|vogue\ voucher\ benefits\ \$5000|vogue\ voucher\ benefit\ worth\ \$5000|vogue\ voucher\ benefits\ worth\ \$5000|vogue\ voucher\ benefit\ up\ to\ \$5000|vogue\ voucher\ benefits\ up\ to\ \$5000|vogue\ voucher\ benefit\ \$925|vogue\ voucher\ benefits\ \$925|vogue\ voucher\ benefit\ \$975|vogue\ voucher\ benefits\ \$975|vogue\ voucher\ benefit\ per\ annum|vogue\ voucher\ benefits\ per\ annum|vogue\ voucher\ benefit\ each\ trimester|vogue\ voucher\ benefits\ each\ trimester|vogue\ voucher\ benefit\ per\ trimester|vogue\ voucher\ benefits\ per\ trimester|vogue\ voucher\ benefit\ every\ academic\ year|vogue\ voucher\ benefits\ every\ academic\ year|vogue\ voucher\ benefit\ each\ academic\ year|vogue\ voucher\ benefits\ each\ academic\ year|claim\ vogue\ voucher\ benefit|claim\ vogue\ voucher\ benefits|redeem\ vogue\ voucher\ benefit|redeem\ vogue\ voucher\ benefits|unlock\ vogue\ voucher\ benefit|unlock\ vogue\ voucher\ benefits|access\ vogue\ voucher\ benefit|access\ vogue\ voucher\ benefits|explore\ vogue\ voucher\ benefit|explore\ vogue\ voucher\ benefits|discover\ vogue\ voucher\ benefit|discover\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ \&\ bonuses|vogue\ voucher\ benefits\ \&\ bonuses|vogue\ voucher\ benefit\ \+\ bonuses|vogue\ voucher\ benefits\ \+\ bonuses|vogue\ voucher\ benefit\ \&\ offers|vogue\ voucher\ benefits\ \&\ offers|vogue\ voucher\ benefit\ \+\ offers|vogue\ voucher\ benefits\ \+\ offers|vogue\ voucher\ benefit\ \&\ deals|vogue\ voucher\ benefits\ \&\ deals|vogue\ voucher\ benefit\ \+\ deals|vogue\ voucher\ benefits\ \+\ deals|《vogue\ voucher\ benefit》|《vogue\ voucher\ benefits》|「vogue\ voucher\ benefit」|「vogue\ voucher\ benefits」|【vogue\ voucher\ benefit】|【vogue\ voucher\ benefits】|vogue\ voucher\ benefit%|vogue\ voucher\ benefits%|amazing\ vogue\ voucher\ benefit|amazing\ vogue\ voucher\ benefits|amazing\ vogue\ voucher\ benefit\ program|wonderful\ vogue\ voucher\ benefit|wonderful\ vogue\ voucher\ benefits|wonderful\ vogue\ voucher\ benefit\ program|outstanding\ vogue\ voucher\ benefit|outstanding\ vogue\ voucher\ benefits|outstanding\ vogue\ voucher\ benefit\ program|exceptional\ vogue\ voucher\ benefit|exceptional\ vogue\ voucher\ benefits|exceptional\ vogue\ voucher\ benefit\ program|special\ vogue\ voucher\ benefit|special\ vogue\ voucher\ benefits|special\ vogue\ voucher\ benefit\ program|unique\ vogue\ voucher\ benefit|unique\ vogue\ voucher\ benefits|unique\ vogue\ voucher\ benefit\ program|\$200\ vogue\ voucher\ benefit|\$200\ vogue\ voucher\ benefits|\$500\ vogue\ voucher\ benefit|\$500\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ up\ to\ \$500|vogue\ voucher\ benefits\ up\ to\ \$500|vogue\ voucher\ benefit\ on\ fridays|vogue\ voucher\ benefits\ on\ fridays|vogue\ voucher\ benefit\ on\ weekends|vogue\ voucher\ benefits\ on\ weekends|vogue\ voucher\ benefit\ every\ friday|vogue\ voucher\ benefit\ each\ friday|vogue\ voucher\ benefit\ for\ athletes|vogue\ voucher\ benefits\ for\ athletes|vogue\ voucher\ benefit\ for\ players|vogue\ voucher\ benefits\ for\ players|vogue\ voucher\ benefit\ for\ coaches|vogue\ voucher\ benefits\ for\ coaches|vogue\ voucher\ benefit\ for\ referees|vogue\ voucher\ benefits\ for\ referees|vogue\ voucher\ benefit\ for\ spectators|vogue\ voucher\ benefits\ for\ spectators|vogue\ voucher\ benefit\ for\ fans|vogue\ voucher\ benefits\ for\ fans|vogue\ voucher\ benefit\ for\ supporters|vogue\ voucher\ benefits\ for\ supporters|vogue\ voucher\ benefit\ field|vogue\ voucher\ benefits\ field|vogue\ voucher\ benefit\ court|vogue\ voucher\ benefits\ court|vogue\ voucher\ benefit\ pitch|vogue\ voucher\ benefits\ pitch|vogue\ voucher\ benefit\ rink|vogue\ voucher\ benefits\ rink|vogue\ voucher\ benefit\ pool|vogue\ voucher\ benefits\ pool|vogue\ voucher\ benefit\ track|vogue\ voucher\ benefits\ track|vogue\ voucher\ benefit\ trail|vogue\ voucher\ benefits\ trail|vogue\ voucher\ benefit\ beach|vogue\ voucher\ benefits\ beach|vogue\ voucher\ benefit\ \$5500|vogue\ voucher\ benefits\ \$5500|vogue\ voucher\ benefit\ worth\ \$5500|vogue\ voucher\ benefits\ worth\ \$5500|vogue\ voucher\ benefit\ up\ to\ \$5500|vogue\ voucher\ benefits\ up\ to\ \$5500|vogue\ voucher\ benefit\ \$1025|vogue\ voucher\ benefits\ \$1025|vogue\ voucher\ benefit\ \$1075|vogue\ voucher\ benefits\ \$1075|vogue\ voucher\ benefit\ each\ season|vogue\ voucher\ benefits\ each\ season|vogue\ voucher\ benefit\ per\ season|vogue\ voucher\ benefits\ per\ season|vogue\ voucher\ benefit\ every\ term|vogue\ voucher\ benefits\ every\ term|vogue\ voucher\ benefit\ each\ term|vogue\ voucher\ benefits\ each\ term|vogue\ voucher\ benefit\ per\ term|vogue\ voucher\ benefits\ per\ term|join\ vogue\ voucher\ benefit|join\ vogue\ voucher\ benefits|try\ vogue\ voucher\ benefit|try\ vogue\ voucher\ benefits|book\ vogue\ voucher\ benefit|book\ vogue\ voucher\ benefits|reserve\ vogue\ voucher\ benefit|reserve\ vogue\ voucher\ benefits|schedule\ vogue\ voucher\ benefit|schedule\ vogue\ voucher\ benefits|attend\ vogue\ voucher\ benefit|attend\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ \&\ prizes|vogue\ voucher\ benefits\ \&\ prizes|vogue\ voucher\ benefit\ \+\ prizes|vogue\ voucher\ benefits\ \+\ prizes|vogue\ voucher\ benefit\ \&\ gifts|vogue\ voucher\ benefits\ \&\ gifts|vogue\ voucher\ benefit\ \+\ gifts|vogue\ voucher\ benefits\ \+\ gifts|vogue\ voucher\ benefit\ \&\ treats|vogue\ voucher\ benefits\ \&\ treats|vogue\ voucher\ benefit\ \+\ treats|vogue\ voucher\ benefits\ \+\ treats|〔vogue\ voucher\ benefit〕|〔vogue\ voucher\ benefits〕|『vogue\ voucher\ benefit』|『vogue\ voucher\ benefits』|vogue\ voucher\ benefit_|vogue\ voucher\ benefits_|vogue\ voucher\ benefit>|vogue\ voucher\ benefits>|our\ weekly\ vogue\ voucher\ benefit|our\ weekly\ vogue\ voucher\ benefits|our\ monthly\ vogue\ voucher\ benefit|our\ monthly\ vogue\ voucher\ benefits|vogue\ voucher\ benefits\ of\ \$75|weekly\ vogue\ voucher\ benefits\ package|vogue\ voucher\ benefit\ for\ casual\ staff|vogue\ voucher\ benefits\ for\ casual\ staff|vogue\ voucher\ benefit\ for\ agency\ staff|vogue\ voucher\ benefits\ for\ agency\ staff|vogue\ voucher\ benefit\ for\ associates|vogue\ voucher\ benefits\ for\ associates|vogue\ voucher\ benefit\ for\ consultants|vogue\ voucher\ benefits\ for\ consultants|vogue\ voucher\ benefit\ for\ bar\ staff|vogue\ voucher\ benefits\ for\ bar\ staff|vogue\ voucher\ benefit\ for\ leadership|vogue\ voucher\ benefits\ for\ leadership|vogue\ voucher\ benefit\ for\ supervisors|vogue\ voucher\ benefits\ for\ supervisors|vogue\ voucher\ benefit\ of\ 200\ dollars|vogue\ voucher\ benefits\ of\ 200\ dollars|vogue\ voucher\ benefit\ for\ employees\ only|vogue\ voucher\ benefits\ for\ employees\ only|vogue\ voucher\ benefit\ up\ to\ \$50|vogue\ voucher\ benefits\ up\ to\ \$50|vogue\ voucher\ benefit\ \$50|vogue\ voucher\ benefits\ \$50|vogue\ voucher\ benefit\ \-\ free|vogue\ voucher\ benefits\ \-\ free|vogue\ voucher\ benefit\ starting\ now|vogue\ voucher\ benefits\ starting\ now|unlimited\ vogue\ voucher\ benefit|unlimited\ vogue\ voucher\ benefits|unlimited\ vogue\ voucher\ benefit\ program|full\ vogue\ voucher\ benefit|full\ vogue\ voucher\ benefits|full\ vogue\ voucher\ benefit\ program|comprehensive\ vogue\ voucher\ benefit|comprehensive\ vogue\ voucher\ benefits|comprehensive\ vogue\ voucher\ benefit\ program|onsite\ vogue\ voucher\ benefit|onsite\ vogue\ voucher\ benefits|onsite\ vogue\ voucher\ benefit\ program|on\-site\ vogue\ voucher\ benefit|on\-site\ vogue\ voucher\ benefits|on\-site\ vogue\ voucher\ benefit\ program|vogue\ voucher\ benefit\ programme|vogue\ voucher\ benefits\ programme|vogue\ voucher\ benefit\ programmes|vogue\ voucher\ benefit\ \(annual\)|vogue\ voucher\ benefits\ \(annual\)|vogue\ voucher\ benefit\ covered|vogue\ voucher\ benefits\ covered|vogue\ voucher\ benefit\ upon\ joining|vogue\ voucher\ benefits\ upon\ joining|vogue\ voucher\ benefit\ on\ joining|vogue\ voucher\ benefit\ when\ you\ join|vogue\ voucher\ benefit\ program:|vogue\ voucher\ benefit\ program\?|vogue\ voucher\ benefits\ program:|\*\*vogue\ voucher\ benefit\ program\*\*|\*vogue\ voucher\ benefit\ program\*|vogue\ voucher\ benefit\ deals|vogue\ voucher\ benefit\ offers|vogue\ voucher\ benefits\ deals|vogue\ voucher\ benefits\ offers|vogue\ voucher\ benefit\ included\?|vogue\ voucher\ benefits\ included\?|vogue\ voucher\ benefit\ guaranteed|vogue\ voucher\ benefits\ guaranteed|vogue\ voucher\ benefit\ on\ us|vogue\ voucher\ benefits\ on\ us|vogue\ voucher\ benefit\ too|vogue\ voucher\ benefits\ too|vogue\ voucher\ benefit\ in\ pay|vogue\ voucher\ benefits\ in\ pay|vogue\ voucher\ benefit\ \(level\ 2\)|vogue\ voucher\ benefits\ \(level\ 2\)|vogue\ voucher\ benefit\ level\ 2|vogue\ voucher\ benefits\ level\ 2|vogue\ voucher\ benefit\ \(level\ 3\)|vogue\ voucher\ benefit\ level\ 3|vogue\ voucher\ benefit\ \(optional\)|vogue\ voucher\ benefits\ \(optional\)|vogue\ voucher\ benefit\ \(voluntary\)|vogue\ voucher\ benefits\ \(voluntary\)|vogue\ voucher\ benefit\ \(elective\)|vogue\ voucher\ benefits\ \(elective\)|vogue\ voucher\ benefit\ \(extra\)|vogue\ voucher\ benefits\ \(extra\)|vogue\ voucher\ benefit\ \(bonus\)|vogue\ voucher\ benefits\ \(bonus\)|vogue\ voucher\ benefit\ \(additional\)|vogue\ voucher\ benefits\ \(additional\)|vogue\ voucher\ benefit\ \(available\)|vogue\ voucher\ benefits\ \(available\)|vogue\ voucher\ benefit\ \(offered\)|vogue\ voucher\ benefits\ \(offered\)|vogue\ voucher\ benefit\ \(provided\)|vogue\ voucher\ benefits\ \(provided\)|vogue\ voucher\ benefit\ \(complimentary\)|vogue\ voucher\ benefits\ \(complimentary\)|vogue\ voucher\ benefit\ \(free\ of\ charge\)|vogue\ voucher\ benefits\ \(free\ of\ charge\)|vogue\ voucher\ benefit\ \(at\ no\ cost\)|vogue\ voucher\ benefits\ \(at\ no\ cost\)|vogue\ voucher\ benefit\ \(where\ applicable\)|vogue\ voucher\ benefits\ \(where\ applicable\)|vogue\ voucher\ benefit\ \(subject\ to\ availability\)|vogue\ voucher\ benefits\ \(subject\ to\ availability\)|vogue\ voucher\ benefit\ \(terms\ apply\)|vogue\ voucher\ benefits\ \(terms\ apply\)|vogue\ voucher\ benefit\ optional|vogue\ voucher\ benefits\ optional|optional\ vogue\ voucher\ benefit|optional\ vogue\ voucher\ benefits|vogue\ voucher\ optional\ benefit|vogue\ voucher\ optional\ benefits|vogue\ voucher\ benefit\ as\ an\ extra|vogue\ voucher\ benefits\ as\ an\ extra|vogue\ voucher\ benefit\ as\ a\ bonus|vogue\ voucher\ benefits\ as\ a\ bonus|vogue\ voucher\ benefit\ where\ applicable|vogue\ voucher\ benefits\ where\ applicable|vogue\ voucher\ benefit\ subject\ to\ availability|vogue\ voucher\ benefits\ subject\ to\ availability|vogue\ voucher\ benefit\ terms\ apply|vogue\ voucher\ benefits\ terms\ apply|vogue\ voucher\ benefit\ at\ no\ extra\ cost|vogue\ voucher\ benefits\ at\ no\ extra\ cost|vogue\ voucher\ benefit\ free\ of\ charge|vogue\ voucher\ benefits\ free\ of\ charge|vogue\ voucher\ benefit\ at\ no\ charge|vogue\ voucher\ benefits\ at\ no\ charge|vogue\ voucher\ benefit\ as\ part\ of\ compensation|vogue\ voucher\ benefits\ as\ part\ of\ compensation|vogue\ voucher\ benefit\ available\ now|vogue\ voucher\ benefits\ available\ now|vogue\ voucher\ benefit\ to\ employees|vogue\ voucher\ benefits\ to\ employees|vogue\ voucher\ benefit\ offering|vogue\ voucher\ benefits\ offering|vogue\ voucher\ benefit\ as\ well|vogue\ voucher\ benefits\ as\ well|vogue\ voucher\ benefit\ daily|vogue\ voucher\ benefits\ daily|vogue\ voucher\ benefit\ at\ work|vogue\ voucher\ benefits\ at\ work|vogue\ voucher\ benefit\ on\ site|vogue\ voucher\ benefits\ on\ site|vogue\ voucher\ benefit\ program\ at\ work|vogue\ voucher\ benefit\ program\ on\ site|vogue\ voucher\ benefit—included|vogue\ voucher\ benefits—included|vogue\ voucher\ benefit\ \&\ program|vogue\ voucher\ benefits\ \&\ program|vogue\ voucher\ benefit\ \(no\ cost\)|vogue\ voucher\ benefits\ \(no\ cost\)|vogue\ voucher\ benefit\ for\ the\ season|vogue\ voucher\ benefits\ for\ the\ season|vogue\ voucher\ benefit\ annual|vogue\ voucher\ benefits\ annual|eligible\ for\ vogue\ voucher\ benefit|eligible\ for\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ eligible|vogue\ voucher\ benefits\ eligible|free\ vogue\ voucher\ benefit\ \(optional\)|free\ vogue\ voucher\ benefits\ \(optional\)|vogue\ voucher\ benefit\ \(perk\)|vogue\ voucher\ benefits\ \(perk\)|vogue\ voucher\ benefit\ \(yearly\)|vogue\ voucher\ benefits\ \(yearly\)|vogue\ voucher\ benefit\ \(seasonal\)|vogue\ voucher\ benefits\ \(seasonal\)|vogue\ voucher\ benefit\ \(unlimited\)|vogue\ voucher\ benefits\ \(unlimited\)|vogue\ voucher\ benefit\ \(for\ all\)|vogue\ voucher\ benefits\ \(for\ all\)|vogue\ voucher\ benefit\ \(season\)|vogue\ voucher\ benefits\ \(season\)|vogue\ voucher\ benefit\ for\ cousin|vogue\ voucher\ benefits\ for\ cousin|vogue\ voucher\ benefit\ for\ son|vogue\ voucher\ benefits\ for\ son|vogue\ voucher\ benefit\ for\ daughter|vogue\ voucher\ benefits\ for\ daughter|vogue\ voucher\ benefit\ for\ brother|vogue\ voucher\ benefits\ for\ brother|vogue\ voucher\ benefit\ for\ sister|vogue\ voucher\ benefits\ for\ sister|vogue\ voucher\ benefit\ for\ husband|vogue\ voucher\ benefits\ for\ husband|vogue\ voucher\ benefit\ for\ wife|vogue\ voucher\ benefits\ for\ wife|vogue\ voucher\ benefit\ for\ niece|vogue\ voucher\ benefits\ for\ niece|vogue\ voucher\ benefit\ for\ nephew|vogue\ voucher\ benefits\ for\ nephew|vogue\ voucher\ benefit\ for\ uncle|vogue\ voucher\ benefits\ for\ uncle|vogue\ voucher\ benefit\ for\ aunt|vogue\ voucher\ benefits\ for\ aunt|vogue\ voucher\ benefit\ for\ grandchild|vogue\ voucher\ benefits\ for\ grandchild|vogue\ voucher\ benefit\ for\ sibling|vogue\ voucher\ benefits\ for\ sibling|vogue\ voucher\ benefit\ for\ parent|vogue\ voucher\ benefits\ for\ parent|vogue\ voucher\ benefit\ for\ mother|vogue\ voucher\ benefits\ for\ mother|vogue\ voucher\ benefit\ for\ father|vogue\ voucher\ benefits\ for\ father|vogue\ voucher\ benefit\ for\ child|vogue\ voucher\ benefits\ for\ child|vogue\ voucher\ benefit\ for\ spouse|vogue\ voucher\ benefits\ for\ spouse|vogue\ voucher\ benefit\ for\ partner|vogue\ voucher\ benefits\ for\ partner|vogue\ voucher\ benefit\ for\ dependent|vogue\ voucher\ benefits\ for\ dependent|vogue\ voucher\ benefit\ for\ retiree|vogue\ voucher\ benefits\ for\ retiree|vogue\ voucher\ benefit\ for\ veteran|vogue\ voucher\ benefits\ for\ veteran|vogue\ voucher\ benefit\ for\ senior|vogue\ voucher\ benefits\ for\ senior|vogue\ voucher\ benefit\ for\ grandparent|vogue\ voucher\ benefits\ for\ grandparent|vogue\ voucher\ benefit\ for\ toddler|vogue\ voucher\ benefits\ for\ toddler|vogue\ voucher\ benefit\ for\ infant|vogue\ voucher\ benefits\ for\ infant|vogue\ voucher\ benefit\ for\ baby|vogue\ voucher\ benefits\ for\ baby|vogue\ voucher\ benefit\ for\ teen|vogue\ voucher\ benefits\ for\ teen|vogue\ voucher\ benefit\ for\ teenager|vogue\ voucher\ benefits\ for\ teenager|vogue\ voucher\ benefit\ for\ adult|vogue\ voucher\ benefits\ for\ adult|vogue\ voucher\ benefit\ for\ woman|vogue\ voucher\ benefits\ for\ woman|vogue\ voucher\ benefit\ for\ man|vogue\ voucher\ benefits\ for\ man|vogue\ voucher\ benefit\ for\ girl|vogue\ voucher\ benefits\ for\ girl|vogue\ voucher\ benefit\ for\ boy|vogue\ voucher\ benefits\ for\ boy|vogue\ voucher\ benefit\ for\ your\ family|vogue\ voucher\ benefits\ for\ your\ family|vogue\ voucher\ benefit\ for\ family|vogue\ voucher\ benefits\ for\ family|vogue\ voucher\ benefit\ for\ your\ friends|vogue\ voucher\ benefits\ for\ your\ friends|vogue\ voucher\ benefit\ program\ included|vogue\ voucher\ benefits\ program\ included|vogue\ voucher\ benefit\ package\ included|vogue\ voucher\ benefits\ package\ included|vogue\ voucher\ benefit\ plan\ included|vogue\ voucher\ benefits\ plan\ included|vogue\ voucher\ benefit\ for\ coworkers|vogue\ voucher\ benefits\ for\ coworkers|vogue\ voucher\ benefit\ for\ co\-workers|vogue\ voucher\ benefits\ for\ co\-workers|vogue\ voucher\ benefit\ for\ coworker|vogue\ voucher\ benefits\ for\ coworker|vogue\ voucher\ benefit\ tomorrow|vogue\ voucher\ benefits\ tomorrow|vogue\ voucher\ benefit\ forever|vogue\ voucher\ benefits\ forever|vogue\ voucher\ benefit\ plus|vogue\ voucher\ benefits\ plus|vogue\ voucher\ benefit\ tonight|vogue\ voucher\ benefits\ tonight|vogue\ voucher\ benefit\ always|vogue\ voucher\ benefits\ always|vogue\ voucher\ benefit\ gym|vogue\ voucher\ benefits\ gym|vogue\ voucher\ benefit\ \(gym\)|vogue\ voucher\ benefits\ \(gym\)|vogue\ voucher\ benefit\ for\ friend|vogue\ voucher\ benefits\ for\ friend|vogue\ voucher\ benefit\ for\ friends|vogue\ voucher\ benefits\ for\ friends|vogue\ voucher\ benefit\ for\ grandma|vogue\ voucher\ benefits\ for\ grandma|vogue\ voucher\ benefit\ for\ grandpa|vogue\ voucher\ benefits\ for\ grandpa|vogue\ voucher\ benefit\ for\ roommate|vogue\ voucher\ benefits\ for\ roommate|vogue\ voucher\ benefit\ for\ boyfriend|vogue\ voucher\ benefits\ for\ boyfriend|vogue\ voucher\ benefit\ for\ girlfriend|vogue\ voucher\ benefits\ for\ girlfriend|vogue\ voucher\ benefit\ of\ \$650|vogue\ voucher\ benefits\ of\ \$650|vogue\ voucher\ benefit\ worth\ \$650|vogue\ voucher\ benefits\ worth\ \$650|vogue\ voucher\ benefit\ up\ to\ \$650|vogue\ voucher\ benefits\ up\ to\ \$650|vogue\ voucher\ benefit\ \$650|vogue\ voucher\ benefits\ \$650|vogue\ voucher\ benefit\ of\ \$750|vogue\ voucher\ benefits\ of\ \$750|vogue\ voucher\ benefit\ worth\ \$750|vogue\ voucher\ benefits\ worth\ \$750|vogue\ voucher\ benefit\ up\ to\ \$750|vogue\ voucher\ benefits\ up\ to\ \$750|vogue\ voucher\ benefit\ \$750|vogue\ voucher\ benefits\ \$750|vogue\ voucher\ benefit\ of\ \$850|vogue\ voucher\ benefits\ of\ \$850|vogue\ voucher\ benefit\ worth\ \$850|vogue\ voucher\ benefits\ worth\ \$850|vogue\ voucher\ benefit\ up\ to\ \$850|vogue\ voucher\ benefits\ up\ to\ \$850|vogue\ voucher\ benefit\ \$850|vogue\ voucher\ benefits\ \$850|vogue\ voucher\ benefit\ \(pool\)|vogue\ voucher\ benefits\ \(pool\)|vogue\ voucher\ benefit\ \(court\)|vogue\ voucher\ benefits\ \(court\)|vogue\ voucher\ benefit\ \(field\)|vogue\ voucher\ benefits\ \(field\)|vogue\ voucher\ benefit\ \(track\)|vogue\ voucher\ benefits\ \(track\)|vogue\ voucher\ benefit\ \(rink\)|vogue\ voucher\ benefits\ \(rink\)|vogue\ voucher\ benefit\ \(studio\)|vogue\ voucher\ benefits\ \(studio\)|vogue\ voucher\ benefit"|vogue\ voucher\ benefits"|vogue\ voucher\ benefit'|vogue\ voucher\ benefits'|vogue\ voucher\ benefit\]|vogue\ voucher\ benefits\]|vogue\ voucher\ benefit\}|vogue\ voucher\ benefits\}|vogue\ voucher\ benefit”|vogue\ voucher\ benefits”|vogue\ voucher\ benefit’|vogue\ voucher\ benefits’|vogue\ voucher\ benefit»|vogue\ voucher\ benefits»|employer\ vogue\ voucher\ benefit|employer\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ paid|vogue\ voucher\ benefits\ paid|vogue\ voucher\ benefit\ quarterly|vogue\ voucher\ benefits\ quarterly|vogue\ voucher\ benefit\ 2x\ a\ month|vogue\ voucher\ benefits\ 2x\ a\ month|vogue\ voucher\ benefit\ 2x\ per\ month|vogue\ voucher\ benefits\ 2x\ per\ month|vogue\ voucher\ benefit\ 2x\ monthly|vogue\ voucher\ benefits\ 2x\ monthly|\-\ vogue\ voucher\ benefit|\-\ vogue\ voucher\ benefits|•\ vogue\ voucher\ benefit|•\ vogue\ voucher\ benefits|·\ vogue\ voucher\ benefit|·\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ —|vogue\ voucher\ benefits\ —|vogue\ voucher\ benefit\ •|vogue\ voucher\ benefits\ •|vogue\ voucher\ benefit\ \(sauna\)|vogue\ voucher\ benefits\ \(sauna\)|vogue\ voucher\ benefit\ \(spa\)|vogue\ voucher\ benefits\ \(spa\)|vogue\ voucher\ benefit\ sauna|vogue\ voucher\ benefits\ sauna|vogue\ voucher\ benefit\ spa|vogue\ voucher\ benefits\ spa|vogue\ voucher\ benefit\ for\ pets|vogue\ voucher\ benefits\ for\ pets|vogue\ voucher\ benefit\ for\ pet|vogue\ voucher\ benefits\ for\ pet|vogue\ voucher\ benefit\ plus\ perks|vogue\ voucher\ benefits\ plus\ perks|vogue\ voucher\ benefit\ plus\ benefits|vogue\ voucher\ benefits\ plus\ benefits|vogue\ voucher\ benefit\ plus\ extras|vogue\ voucher\ benefits\ plus\ extras|vogue\ voucher\ benefit\ plus\ rewards|vogue\ voucher\ benefits\ plus\ rewards|vogue\ voucher\ benefit\ plus\ bonuses|vogue\ voucher\ benefits\ plus\ bonuses|vogue\ voucher\ benefit\ of\ \$450|vogue\ voucher\ benefits\ of\ \$450|vogue\ voucher\ benefit\ worth\ \$450|vogue\ voucher\ benefits\ worth\ \$450|vogue\ voucher\ benefit\ up\ to\ \$450|vogue\ voucher\ benefits\ up\ to\ \$450|vogue\ voucher\ benefit\ \$450|vogue\ voucher\ benefits\ \$450|vogue\ voucher\ benefit\ of\ \$550|vogue\ voucher\ benefits\ of\ \$550|vogue\ voucher\ benefit\ worth\ \$550|vogue\ voucher\ benefits\ worth\ \$550|vogue\ voucher\ benefit\ up\ to\ \$550|vogue\ voucher\ benefits\ up\ to\ \$550|vogue\ voucher\ benefit\ \$550|vogue\ voucher\ benefits\ \$550|vogue\ voucher\ benefit\ of\ \$350|vogue\ voucher\ benefits\ of\ \$350|vogue\ voucher\ benefit\ worth\ \$350|vogue\ voucher\ benefits\ worth\ \$350|vogue\ voucher\ benefit\ up\ to\ \$350|vogue\ voucher\ benefits\ up\ to\ \$350|vogue\ voucher\ benefit\ \$350|vogue\ voucher\ benefits\ \$350|\$350\ vogue\ voucher\ benefit|\$350\ vogue\ voucher\ benefits|up\ to\ \$350\ vogue\ voucher\ benefit|up\ to\ \$350\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ of\ \$1050|vogue\ voucher\ benefits\ of\ \$1050|vogue\ voucher\ benefit\ worth\ \$1050|vogue\ voucher\ benefits\ worth\ \$1050|vogue\ voucher\ benefit\ up\ to\ \$1050|vogue\ voucher\ benefits\ up\ to\ \$1050|vogue\ voucher\ benefit\ \$1050|vogue\ voucher\ benefits\ \$1050|\$1050\ vogue\ voucher\ benefit|\$1050\ vogue\ voucher\ benefits|up\ to\ \$1050\ vogue\ voucher\ benefit|up\ to\ \$1050\ vogue\ voucher\ benefits|vogue\ voucher\ benefit\ for\ dogs|vogue\ voucher\ benefits\ for\ dogs|vogue\ voucher\ benefit\ for\ cats|vogue\ voucher\ benefits\ for\ cats|vogue\ voucher\ benefit\ for\ pet\ owners|vogue\ voucher\ benefits\ for\ pet\ owners|vogue\ voucher\ benefit\ \(dogs\)|vogue\ voucher\ benefits\ \(dogs\)|vogue\ voucher\ benefit\ \(cats\)|vogue\ voucher\ benefits\ \(cats\)|vogue\ voucher\ benefit\ 3x\ a\ month|vogue\ voucher\ benefits\ 3x\ a\ month|vogue\ voucher\ benefit\ 3x\ per\ month|vogue\ voucher\ benefits\ 3x\ per\ month|vogue\ voucher\ benefit\ 3x\ monthly|vogue\ voucher\ benefits\ 3x\ monthly|vogue\ voucher\ benefit\ twice\ per\ month|vogue\ voucher\ benefits\ twice\ per\ month|vogue\ voucher\ benefit\ once\ per\ month|vogue\ voucher\ benefits\ once\ per\ month|vogue\ voucher\ benefit\ for\ teams|vogue\ voucher\ benefits\ for\ teams|vogue\ voucher\ benefit\ for\ the\ teams|vogue\ voucher\ benefits\ for\ the\ teams|vogue\ voucher\ benefit\ payment|vogue\ voucher\ benefits\ payment|vogue\ voucher\ benefit\ payments|vogue\ voucher\ benefits\ payments|vogue\ voucher\ benefit\ contribution|vogue\ voucher\ benefits\ contribution|vogue\ voucher\ benefit\ contributions|vogue\ voucher\ benefits\ contributions|vogue\ voucher\ benefit\ program\ \$400|vogue\ voucher\ benefits\ program\ \$400|vogue\ voucher\ benefit\ package\ \$400|vogue\ voucher\ benefits\ package\ \$400|vogue\ voucher\ benefit\ plan\ \$400|vogue\ voucher\ benefits\ plan\ \$400|vogue\ voucher\ benefit\ program\ worth\ \$400|vogue\ voucher\ benefits\ program\ worth\ \$400|vogue\ voucher\ benefit\ package\ worth\ \$400|vogue\ voucher\ benefits\ package\ worth\ \$400|free\ vogue\ voucher\ benefit\ \$400|free\ vogue\ voucher\ benefits\ \$400|vogue\ voucher\ benefit\ for\ staff\?|vogue\ voucher\ benefits\ for\ staff\?|vogue\ voucher\ benefit\ for\ employees\?|vogue\ voucher\ benefits\ for\ employees\?|vogue\ voucher\ benefit\ for\ staff:|vogue\ voucher\ benefits\ for\ staff:|vogue\ voucher\ benefit\ for\ employees:|vogue\ voucher\ benefits\ for\ employees:|vogue\ voucher\ benefit\ for\ team\?|vogue\ voucher\ benefits\ for\ team\?|vogue\ voucher\ benefit\ for\ teams\?|vogue\ voucher\ benefits\ for\ teams\?|vogue\ voucher\ benefits\ for\ directors|vogue\ voucher\ benefits\ on\ joining|the\ vogue\ voucher\ benefits\ for\ employees|vogue\ voucher\ benefits\ package\ provided|vogue\ voucher\ benefits\ for\ gig\ workers|vogue\ voucher\ benefits\ worth\ \$200|vogue\ voucher\ benefits\ program\ on\ site|vogue\ voucher\ benefit\ \$250|vogue\ voucher\ benefit\ for\ ferrets|vogue\ voucher\ benefits\ for\ ferrets|vogue\ voucher\ benefit\ administration|vogue\ voucher\ benefits\ administration|vogue\ voucher\ benefit\ provided\ monthly|vogue\ voucher\ benefits\ provided\ monthly|vogue\ voucher\ benefits\ for\ nurses|vogue\ voucher\ benefits\ for\ drivers|vogue\ voucher\ benefit\ for\ all\ nurses|vogue\ voucher\ benefits\ for\ all\ nurses|vogue\ voucher\ benefit\ of\ \$12345|vogue\ voucher\ benefits\ of\ \$12345|vogue\ voucher\ benefit\ worth\ \$12345|vogue\ voucher\ benefits\ worth\ \$12345|vogue\ voucher\ benefit\ up\ to\ \$12345|vogue\ voucher\ benefits\ up\ to\ \$12345|vogue\ voucher\ benefit\ \$12345|vogue\ voucher\ benefits\ \$12345|\$12345\ vogue\ voucher\ benefit|\$12345\ vogue\ voucher\ benefits|up\ to\ \$12345\ vogue\ voucher\ benefit|up\ to\ \$12345\ vogue\ voucher\ benefits|a\ vogue\-voucher\-benefits|a\ vogue\-voucher\-benefit\ program|a\ vogue\-voucher\-benefits\ program|a\ vogue\-voucher\-benefit\ plan|a\ vogue\-voucher\-benefits\ plan|a\ vogue\-voucher\-benefit\ package|a\ vogue\-voucher\-benefits\ package|the\ vogue\-voucher\-benefit\ program|the\ vogue\-voucher\-benefits\ program|the\ vogue\-voucher\-benefit\ plan|the\ vogue\-voucher\-benefits\ plan|the\ vogue\-voucher\-benefit\ package|the\ vogue\-voucher\-benefits\ package|complimentary\ vogue\ voucher\ benefit\ for\ volunteers|complimentary\ vogue\ voucher\ benefits\ for\ volunteers|complimentary\ vogue\ voucher\ benefit\ for\ dependents|complimentary\ vogue\ voucher\ benefits\ for\ dependents|complimentary\ vogue\ voucher\ benefit\ for\ staff|complimentary\ vogue\ voucher\ benefits\ for\ staff|complimentary\ vogue\ voucher\ benefit\ for\ employees|complimentary\ vogue\ voucher\ benefits\ for\ employees|complimentary\ vogue\-voucher\-benefit|complimentary\ vogue\-voucher\-benefits|yearly\ vogue\ voucher\ benefit\ for\ volunteers|yearly\ vogue\ voucher\ benefits\ for\ volunteers|yearly\ vogue\ voucher\ benefit\ for\ dependents|yearly\ vogue\ voucher\ benefits\ for\ dependents|yearly\ vogue\ voucher\ benefit\ for\ staff|yearly\ vogue\ voucher\ benefits\ for\ staff|yearly\ vogue\ voucher\ benefit\ for\ employees|yearly\ vogue\ voucher\ benefits\ for\ employees|yearly\ vogue\-voucher\-benefit|yearly\ vogue\-voucher\-benefits|vogue\ voucher\ benefit\ for\ all\ volunteers|vogue\ voucher\ benefits\ for\ all\ volunteers|vogue\ voucher\ benefit\ for\ all\ dependents|vogue\ voucher\ benefits\ for\ all\ dependents|vogue\ voucher\ benefit\ program\ for\ volunteers|vogue\ voucher\ benefits\ program\ for\ volunteers|vogue\ voucher\ benefit\ program\ for\ dependents|vogue\ voucher\ benefits\ program\ for\ dependents|vogue\ voucher\ benefit\ plan\ for\ volunteers|vogue\ voucher\ benefits\ plan\ for\ volunteers|vogue\ voucher\ benefit\ plan\ for\ dependents|vogue\ voucher\ benefits\ plan\ for\ dependents|the\ vogue\ voucher\-benefit|free\ vogue\-voucher\-benefit|free\ vogue\-voucher\-benefits|monthly\ vogue\-voucher\-benefit|monthly\ vogue\-voucher\-benefits|our\ vogue\-voucher\-benefit|our\ vogue\-voucher\-benefits|your\ vogue\-voucher\-benefit|your\ vogue\-voucher\-benefits|with\ vogue\-voucher\-benefit|with\ vogue\-voucher\-benefits|includes\ vogue\-voucher\-benefit|includes\ vogue\-voucher\-benefits|includes\ a\ vogue\-voucher\-benefit|includes\ a\ vogue\-voucher\-benefits|includes\ the\ vogue\-voucher\-benefit|includes\ the\ vogue\-voucher\-benefits|with\ a\ vogue\-voucher\-benefit|with\ a\ vogue\-voucher\-benefits|with\ the\ vogue\-voucher\-benefit|with\ the\ vogue\-voucher\-benefits|free\ vogue\ voucher\-benefit|free\ vogue\ voucher\-benefits|monthly\ vogue\ voucher\-benefit|monthly\ vogue\ voucher\-benefits|our\ vogue\ voucher\-benefit|our\ vogue\ voucher\-benefits|vogue\-voucher\-benefit\ program|vogue\-voucher\-benefits\ program|free\ vogue\-voucher\-benefit\ program|monthly\ vogue\-voucher\-benefit\ program|vogue\-voucher\-benefit\ plan|vogue\-voucher\-benefits\ plan|free\ vogue\-voucher\-benefit\ plan|monthly\ vogue\-voucher\-benefit\ plan|vogue\-voucher\-benefit\ package|vogue\-voucher\-benefits\ package|free\ vogue\-voucher\-benefit\ package|monthly\ vogue\-voucher\-benefit\ package|\(vogue\-voucher\-benefit\)|\(vogue\-voucher\-benefits\)|\(vogue\ voucher\ benefits\)|\(vogue\-voucher\ benefit\)|\(vogue\-voucher\ benefits\)|vogue\-voucher\-benefit\.\.\.|vogue\-voucher\-benefits\.\.\.|excellent\ vogue\ voucher\ benefit|excellent\ vogue\ voucher\ benefits|excellent\ vogue\-voucher\-benefit|excellent\ vogue\-voucher\-benefits|generous\ vogue\-voucher\-benefit|generous\ vogue\-voucher\-benefits|a\ generous\ vogue\ voucher\ benefit|a\ generous\ vogue\ voucher\ benefits|a\ generous\ vogue\-voucher\-benefit|a\ generous\ vogue\-voucher\-benefits|the\ generous\ vogue\ voucher\ benefit|the\ generous\ vogue\ voucher\ benefits|the\ generous\ vogue\-voucher\-benefit|the\ generous\ vogue\-voucher\-benefits|great\ vogue\-voucher\-benefit|great\ vogue\-voucher\-benefits|fantastic\ vogue\ voucher\ benefit|fantastic\ vogue\ voucher\ benefits|fantastic\ vogue\-voucher\-benefit|fantastic\ vogue\-voucher\-benefits|amazing\ vogue\-voucher\-benefit|amazing\ vogue\-voucher\-benefits|superb\ vogue\ voucher\ benefit|superb\ vogue\ voucher\ benefits|superb\ vogue\-voucher\-benefit|superb\ vogue\-voucher\-benefits|outstanding\ vogue\-voucher\-benefit|outstanding\ vogue\-voucher\-benefits|incredible\ vogue\ voucher\ benefit|incredible\ vogue\ voucher\ benefits|incredible\ vogue\-voucher\-benefit|incredible\ vogue\-voucher\-benefits|vogue\ voucher\ benefit\ provided\ to\ staff|vogue\ voucher\ benefits\ provided\ to\ staff|vogue\ voucher\ benefit\ provided\ to\ employees|vogue\ voucher\ benefits\ provided\ to\ employees|vogue\ voucher\ benefit\ provided\ to\ all\ staff|vogue\ voucher\ benefits\ provided\ to\ all\ staff|vogue\ voucher\ benefit\ provided\ to\ all\ employees|vogue\ voucher\ benefits\ provided\ to\ all\ employees|vogue\ voucher\ benefit\ on\ offer|vogue\ voucher\ benefits\ on\ offer|vogue\ voucher\ benefit\ after\ 30\ days|vogue\ voucher\ benefits\ after\ 30\ days|vogue\ voucher\ benefit\ after\ 60\ days|vogue\ voucher\ benefits\ after\ 60\ days|vogue\ voucher\ benefit\ after\ 90\ days|vogue\ voucher\ benefits\ after\ 90\ days|vogue\ voucher\ benefit\ after\ 3\ months|vogue\ voucher\ benefits\ after\ 3\ months|vogue\ voucher\ benefit\ after\ six\ months|vogue\ voucher\ benefits\ after\ six\ months|vogue\ voucher\ benefits\ worth\ \$500|vogue\ voucher\ benefits\ worth\ \$100|vogue\ voucher\ benefit\ valued\ at\ \$500|vogue\ voucher\ benefits\ valued\ at\ \$500|vogue\ voucher\ benefit\ worth\ 500|vogue\ voucher\ benefits\ worth\ 500|vogue\ voucher\ benefit\ worth\ 500\ dollars|vogue\ voucher\ benefits\ worth\ 500\ dollars|a\ vogue\ voucher\ benefit\ on\ offer|the\ vogue\ voucher\ benefit\ on\ offer|vogue﻿voucher﻿benefit|vogue﻿voucher﻿benefits|vogue\ voucher﻿benefit|vogue\ voucher﻿benefits|vogue﻿voucher\ benefit|plus\ a\ vogue\ voucher\ benefit|plus\ a\ vogue\ voucher\ benefits|plus\ a\ vogue\-voucher\-benefit|plus\ a\ vogue\-voucher\-benefits|also\ a\ vogue\ voucher\ benefit|also\ a\ vogue\ voucher\ benefits|also\ a\ vogue\-voucher\-benefit|also\ a\ vogue\-voucher\-benefits|plus\ the\ vogue\ voucher\ benefit|plus\ the\ vogue\ voucher\ benefits|plus\ the\ vogue\-voucher\-benefit|plus\ the\ vogue\-voucher\-benefits|also\ the\ vogue\ voucher\ benefit|also\ the\ vogue\ voucher\ benefits|also\ the\ vogue\-voucher\-benefit|also\ the\ vogue\-voucher\-benefits|plus\ vogue\-voucher\-benefit|plus\ vogue\-voucher\-benefits|also\ vogue\-voucher\-benefit|also\ vogue\-voucher\-benefits|vogue\ voucher\ benefit\ worth\ up\ to\ \$500|vogue\ voucher\ benefits\ worth\ up\ to\ \$500|vogue\ voucher\ benefit\ worth\ up\ to\ \$100|vogue\ voucher\ benefits\ worth\ up\ to\ \$100|vogue\ voucher\ benefit\ worth\ up\ to\ \$250|vogue\ voucher\ benefits\ worth\ up\ to\ \$250|vogue\ voucher\ benefit\ worth\ up\ to\ \$1000|vogue\ voucher\ benefits\ worth\ up\ to\ \$1000|vogue\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|vogue\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|vogue\ voucher\ benefit\ on\ offer\ now|vogue\ voucher\ benefits\ on\ offer\ now|vogue\ voucher\ benefit\ after\ three\ months|vogue\ voucher\ benefits\ after\ three\ months|vogue\ voucher\ benefit\ after\ 6\ months|vogue\ voucher\ benefits\ after\ 6\ months|vogue\ voucher\ benefit\ after\ one\ year|vogue\ voucher\ benefits\ after\ one\ year|vogue\ voucher\ benefit\ after\ 1\ year|vogue\ voucher\ benefits\ after\ 1\ year|vogue\ voucher\ benefit\ after\ 12\ months|vogue\ voucher\ benefits\ after\ 12\ months|vogue\ voucher\ benefit\ from\ day\ 1|vogue\ voucher\ benefits\ from\ day\ 1|vogue\ voucher\ benefit\ starting\ day\ one|vogue\ voucher\ benefits\ starting\ day\ one|vogue\ voucher\ benefit\ after\ 90\ days\ of\ employment|vogue\ voucher\ benefits\ after\ 90\ days\ of\ employment|vogue\ voucher\ benefit\ provided\ to\ all\ team\ members|vogue\ voucher\ benefits\ provided\ to\ all\ team\ members|vogue\ voucher\ benefits\ for\ all\ team\ members|a\ vogue\ voucher\ benefit\ worth\ \$500|the\ vogue\ voucher\ benefit\ worth\ \$500|a\ vogue\ voucher\ benefits\ on\ offer|the\ vogue\ voucher\ benefits\ on\ offer|a\ vogue\ voucher\ benefit\ on\ offer\ now|the\ vogue\ voucher\ benefit\ on\ offer\ now|plus\ a\ vogue\ voucher\ benefit\ program|also\ a\ vogue\ voucher\ benefit\ program|vogue\ voucher\ benefit\ program\ on\ offer|vogue\ voucher\ benefits\ program\ on\ offer|vogue\ voucher\ benefit\ perk\ on\ offer|vogue\ voucher\ benefits\ perk\ on\ offer|vogue\ voucher\ benefit\ etc|vogue\ voucher\ benefits\ etc|vogue\ voucher\ benefit\ etc\.|vogue\ voucher\ benefits\ etc\.|vogue\ voucher\ benefit\ provided!|vogue\ voucher\ benefits\ provided!|vogue\ voucher\ benefit\ as\ standard|vogue\ voucher\ benefits\ as\ standard|vogue\ voucher\ benefit\ included\ now|vogue\ voucher\ benefits\ included\ now|vogue\ voucher\ benefit\ included\ daily|vogue\ voucher\ benefits\ included\ daily|vogue\ voucher\ benefit\ included\ weekly|vogue\ voucher\ benefits\ included\ weekly|vogue\ voucher\ benefit\ included\ monthly|vogue\ voucher\ benefits\ included\ monthly|vogue\ voucher\ benefit\ included\ today|vogue\ voucher\ benefits\ included\ today|vogue\ voucher\ benefit\ provided\ now|vogue\ voucher\ benefits\ provided\ now|vogue\ voucher\ benefit\ provided\ daily|vogue\ voucher\ benefits\ provided\ daily|vogue\ voucher\ benefit\ provided\ today|vogue\ voucher\ benefits\ provided\ today|a\ vogue\ voucher\ benefit!|a\ vogue\ voucher\ benefits!|the\ vogue\ voucher\ benefit!|a\ vogue\ voucher\ benefit\ included\ now|the\ vogue\ voucher\ benefit\ included\ now|a\ vogue\ voucher\ benefit\ etc|the\ vogue\ voucher\ benefit\ etc|vogue\-voucher\-benefit\ etc|vogue\-voucher\-benefits\ etc|vogue\-voucher\-benefit\ included\ now|vogue\-voucher\-benefits\ included\ now|vogue\ voucher\ benefit\ upon\ hire|vogue\ voucher\ benefits\ upon\ hire|vogue\ voucher\ benefit\ on\ hire|vogue\ voucher\ benefits\ on\ hire|vogue\ voucher\ benefit\ at\ hire|vogue\ voucher\ benefits\ at\ hire|vogue\ voucher\ benefit\ upon\ hiring|vogue\ voucher\ benefits\ upon\ hiring|vogue\ voucher\ benefit\ when\ hired|vogue\ voucher\ benefits\ when\ hired|vogue\ voucher\ benefit\ after\ hiring|vogue\ voucher\ benefits\ after\ hiring|vogue\ voucher\ benefit\ upon\ starting|vogue\ voucher\ benefits\ upon\ starting|vogue\ voucher\ benefit\ on\ starting|vogue\ voucher\ benefits\ on\ starting|vogue\ voucher\ benefit\ upon\ joining\ us|vogue\ voucher\ benefits\ upon\ joining\ us|vogue\ voucher\ benefit\ upon\ employment|vogue\ voucher\ benefits\ upon\ employment|vogue\ voucher\ benefit\ on\ employment|vogue\ voucher\ benefits\ on\ employment|vogue\ voucher\ benefit\ from\ hire|vogue\ voucher\ benefits\ from\ hire|vogue\ voucher\ benefit\ upon\ onboarding|vogue\ voucher\ benefits\ upon\ onboarding|vogue\ voucher\ benefit\ after\ onboarding|vogue\ voucher\ benefits\ after\ onboarding|vogue\ voucher\ benefit\ upon\ acceptance|vogue\ voucher\ benefits\ upon\ acceptance|vogue\ voucher\ benefit\ on\ acceptance|vogue\ voucher\ benefits\ on\ acceptance|a\ vogue\ voucher\ benefit\ upon\ hire|the\ vogue\ voucher\ benefit\ upon\ hire|vogue\-voucher\-benefit\ upon\ hire|vogue\-voucher\-benefits\ upon\ hire|vogue\ voucher\ benefit\ effective\ immediately|vogue\ voucher\ benefits\ effective\ immediately|vogue\ voucher\ benefit\ effective\ on\ hire|vogue\ voucher\ benefits\ effective\ on\ hire|vogue\ voucher\ benefit\ effective\ upon\ hire|vogue\ voucher\ benefits\ effective\ upon\ hire|vogue\ voucher\ benefit\ starting\ immediately|vogue\ voucher\ benefits\ starting\ immediately|vogue\ voucher\ benefit\ available\ immediately|vogue\ voucher\ benefits\ available\ immediately|vogue\ voucher\ benefit\ from\ the\ start|vogue\ voucher\ benefits\ from\ the\ start|vogue\ voucher\ benefit\ right\ away|vogue\ voucher\ benefits\ right\ away|vogue\ voucher\ benefit\ on\ day\ one|vogue\ voucher\ benefits\ on\ day\ one|vogue\ voucher\ benefit\ from\ your\ first\ day|vogue\ voucher\ benefits\ from\ your\ first\ day|vogue\ voucher\ benefit\ on\ your\ first\ day|vogue\ voucher\ benefits\ on\ your\ first\ day|vogue\ voucher\ benefit\ from\ your\ start\ date|vogue\ voucher\ benefits\ from\ your\ start\ date|vogue\ voucher\ benefit\ on\ your\ start\ date|vogue\ voucher\ benefits\ on\ your\ start\ date|vogue\ voucher\ benefit\ upon\ your\ start\ date|vogue\ voucher\ benefits\ upon\ your\ start\ date|vogue\ voucher\ benefit\ effective\ day\ one|vogue\ voucher\ benefits\ effective\ day\ one|vogue\ voucher\ benefit\ starting\ day\ 1|vogue\ voucher\ benefits\ starting\ day\ 1|vogue\ voucher\ benefit\ from\ the\ first\ day|vogue\ voucher\ benefits\ from\ the\ first\ day|a\ vogue\ voucher\ benefit\ effective\ immediately|the\ vogue\ voucher\ benefit\ effective\ immediately|vogue\-voucher\-benefit\ effective\ immediately|vogue\-voucher\-benefits\ effective\ immediately|vogue\ voucher\ benefit\ on\ request|vogue\ voucher\ benefits\ on\ request|vogue\ voucher\ benefit\ upon\ request|vogue\ voucher\ benefits\ upon\ request|vogue\ voucher\ benefit\ by\ request|vogue\ voucher\ benefits\ by\ request|vogue\ voucher\ benefit\ available\ on\ request|vogue\ voucher\ benefits\ available\ on\ request|vogue\ voucher\ benefit\ available\ upon\ request|vogue\ voucher\ benefits\ available\ upon\ request|vogue\ voucher\ benefit\ on\ demand|vogue\ voucher\ benefits\ on\ demand|vogue\ voucher\ benefit\ upon\ demand|vogue\ voucher\ benefits\ upon\ demand|vogue\ voucher\ benefit\ by\ demand|vogue\ voucher\ benefits\ by\ demand|vogue\ voucher\ benefit\ available\ on\ demand|vogue\ voucher\ benefits\ available\ on\ demand|vogue\ voucher\ benefit\ when\ requested|vogue\ voucher\ benefits\ when\ requested|vogue\ voucher\ benefit\ if\ requested|vogue\ voucher\ benefits\ if\ requested|vogue\ voucher\ benefit\ as\ requested|vogue\ voucher\ benefits\ as\ requested|vogue\ voucher\ benefit\ on\ application|vogue\ voucher\ benefits\ on\ application|vogue\ voucher\ benefit\ upon\ application|vogue\ voucher\ benefits\ upon\ application|vogue\ voucher\ benefit\ by\ application|vogue\ voucher\ benefits\ by\ application|vogue\ voucher\ benefit\ when\ you\ apply|vogue\ voucher\ benefits\ when\ you\ apply|a\ vogue\ voucher\ benefit\ on\ request|the\ vogue\ voucher\ benefit\ on\ request|vogue\-voucher\-benefit\ on\ request|vogue\-voucher\-benefits\ on\ request|vogue\ voucher\ benefit\ tax\-free|vogue\ voucher\ benefits\ tax\-free|vogue\ voucher\ benefit\ tax\ free|vogue\ voucher\ benefits\ tax\ free|vogue\ voucher\ benefit\ pre\-tax|vogue\ voucher\ benefits\ pre\-tax|vogue\ voucher\ benefit\ post\-tax|vogue\ voucher\ benefits\ post\-tax|vogue\ voucher\ benefit\ after\ tax|vogue\ voucher\ benefits\ after\ tax|vogue\ voucher\ benefit\ before\ tax|vogue\ voucher\ benefits\ before\ tax|vogue\ voucher\ benefit\ tax\ exempt|vogue\ voucher\ benefits\ tax\ exempt|vogue\ voucher\ benefit\ tax\-exempt|vogue\ voucher\ benefits\ tax\-exempt|vogue\ voucher\ benefit\ grossed\ up|vogue\ voucher\ benefits\ grossed\ up|vogue\ voucher\ benefit\ net\ of\ tax|vogue\ voucher\ benefits\ net\ of\ tax|vogue\ voucher\ benefit\ tax\ advantaged|vogue\ voucher\ benefits\ tax\ advantaged|vogue\ voucher\ benefit\ tax\-advantaged|vogue\ voucher\ benefits\ tax\-advantaged|vogue\ voucher\ benefit\ with\ tax\ relief|vogue\ voucher\ benefits\ with\ tax\ relief|vogue\ voucher\ benefit\ including\ tax\ relief|vogue\ voucher\ benefits\ including\ tax\ relief|vogue\ voucher\ benefit\ tax\ deductible|vogue\ voucher\ benefits\ tax\ deductible|vogue\ voucher\ benefit\ tax\-deductible|vogue\ voucher\ benefits\ tax\-deductible|a\ vogue\ voucher\ benefit\ tax\-free|the\ vogue\ voucher\ benefit\ tax\-free|vogue\-voucher\-benefit\ tax\-free|vogue\-voucher\-benefits\ tax\-free|vogue\ voucher\ benefit\ paid\ in\ cash|vogue\ voucher\ benefits\ paid\ in\ cash|vogue\ voucher\ benefit\ paid\ by\ card|vogue\ voucher\ benefits\ paid\ by\ card|vogue\ voucher\ benefit\ paid\ via\ payroll|vogue\ voucher\ benefits\ paid\ via\ payroll|vogue\ voucher\ benefit\ in\ cash|vogue\ voucher\ benefits\ in\ cash|vogue\ voucher\ benefit\ by\ cheque|vogue\ voucher\ benefits\ by\ cheque|vogue\ voucher\ benefit\ by\ check|vogue\ voucher\ benefits\ by\ check|vogue\ voucher\ benefit\ via\ bank\ transfer|vogue\ voucher\ benefits\ via\ bank\ transfer|vogue\ voucher\ benefit\ by\ bank\ transfer|vogue\ voucher\ benefits\ by\ bank\ transfer|vogue\ voucher\ benefit\ direct\ deposit|vogue\ voucher\ benefits\ direct\ deposit|vogue\ voucher\ benefit\ in\ advance|vogue\ voucher\ benefits\ in\ advance|vogue\ voucher\ benefit\ in\ arrears|vogue\ voucher\ benefits\ in\ arrears|vogue\ voucher\ benefit\ upfront|vogue\ voucher\ benefits\ upfront|vogue\ voucher\ benefit\ on\ payday|vogue\ voucher\ benefits\ on\ payday|vogue\ voucher\ benefit\ paid\ monthly|vogue\ voucher\ benefits\ paid\ monthly|vogue\ voucher\ benefit\ paid\ weekly|vogue\ voucher\ benefits\ paid\ weekly|vogue\ voucher\ benefit\ paid\ annually|vogue\ voucher\ benefits\ paid\ annually|a\ vogue\ voucher\ benefit\ paid\ in\ cash|the\ vogue\ voucher\ benefit\ paid\ in\ cash|vogue\-voucher\-benefit\ paid\ in\ cash|vogue\-voucher\-benefits\ paid\ in\ cash|vogue\ voucher\ benefit\ subject\ to\ approval|vogue\ voucher\ benefits\ subject\ to\ approval|vogue\ voucher\ benefit\ upon\ approval|vogue\ voucher\ benefits\ upon\ approval|vogue\ voucher\ benefit\ after\ approval|vogue\ voucher\ benefits\ after\ approval|vogue\ voucher\ benefit\ with\ manager\ approval|vogue\ voucher\ benefits\ with\ manager\ approval|vogue\ voucher\ benefit\ subject\ to\ eligibility|vogue\ voucher\ benefits\ subject\ to\ eligibility|vogue\ voucher\ benefit\ if\ eligible|vogue\ voucher\ benefits\ if\ eligible|vogue\ voucher\ benefit\ when\ eligible|vogue\ voucher\ benefits\ when\ eligible|vogue\ voucher\ benefit\ for\ eligible\ employees|vogue\ voucher\ benefits\ for\ eligible\ employees|vogue\ voucher\ benefit\ for\ eligible\ staff|vogue\ voucher\ benefits\ for\ eligible\ staff|vogue\ voucher\ benefit\ while\ supplies\ last|vogue\ voucher\ benefits\ while\ supplies\ last|vogue\ voucher\ benefit\ limited\ availability|vogue\ voucher\ benefits\ limited\ availability|vogue\ voucher\ benefit\ first\ come\ first\ served|vogue\ voucher\ benefits\ first\ come\ first\ served|vogue\ voucher\ benefit\ subject\ to\ change|vogue\ voucher\ benefits\ subject\ to\ change|vogue\ voucher\ benefit\ may\ change|vogue\ voucher\ benefits\ may\ change|vogue\ voucher\ benefit\ at\ company\ discretion|vogue\ voucher\ benefits\ at\ company\ discretion|vogue\ voucher\ benefit\ with\ approval|vogue\ voucher\ benefits\ with\ approval|a\ vogue\ voucher\ benefit\ subject\ to\ approval|the\ vogue\ voucher\ benefit\ subject\ to\ approval|vogue\-voucher\-benefit\ subject\ to\ approval|vogue\-voucher\-benefits\ subject\ to\ approval|vogue\ voucher\ benefit\ via\ payroll|vogue\ voucher\ benefits\ via\ payroll|vogue\ voucher\ benefit\ through\ payroll|vogue\ voucher\ benefits\ through\ payroll|vogue\ voucher\ benefit\ enrollment|vogue\ voucher\ benefits\ enrollment|vogue\ voucher\ benefit\ enrolment|vogue\ voucher\ benefits\ enrolment|vogue\ voucher\ benefit\ for\ households|vogue\ voucher\ benefits\ for\ households|vogue\ voucher\ benefit\ \(hybrid\)|vogue\ voucher\ benefits\ \(hybrid\)|vogue\ voucher\ benefits\ \(remote\)|vogue\ voucher\ benefit\ \(onsite\)|vogue\ voucher\ benefits\ \(onsite\)|vogue\ voucher\ benefit\ payroll\ deduction|vogue\ voucher\ benefits\ payroll\ deduction|competitive\ vogue\ voucher\ benefit|competitive\ vogue\ voucher\ benefits|a\ competitive\ vogue\ voucher\ benefit|the\ competitive\ vogue\ voucher\ benefit|vogue\-voucher\-benefit\ via\ payroll|vogue\-voucher\-benefits\ via\ payroll|vogue\-voucher\-benefit\ enrollment|vogue\-voucher\-benefits\ enrollment|competitive\ vogue\-voucher\-benefit|competitive\ vogue\-voucher\-benefits)[.!)]?$/.test(x));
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
