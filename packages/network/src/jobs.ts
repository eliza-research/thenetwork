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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cumbia\ credit\ benefit|cumbia\ credit\ benefit\ program|cumbia\ credit\ provided\ benefit|cumbia\ credit\ allowance\ benefit|cumbia\ credit\ stipend\ benefit|cumbia\ credit\ coverage\ benefit|cumbia\ credit\ perk\ benefit\ program|cumbia\ credit\ access\ benefit\ program|cumbia\ credit\ benefit\ provided|employee\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\ program\ provided|cumbia\ credit\ benefits|cumbia\ credit\ benefit\ included|cumbia\ credit\ benefit\ package|includes\ cumbia\ credit\ benefit|free\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\-program|cumbia\-credit\ benefit\-program|cumbia\ credit\ benefit\ plan|cumbia\ credit\ benefit\ offered|cumbia\ credit\ benefits\ program|cumbia\ credit\-benefit|cumbia\-credit\ benefit|cumbia\-credit\-benefit|cumbia\ credit\-benefit\ program|cumbia\ credit\ benefits\ package|employee\ cumbia\ credit\ benefits|cumbia\ credit\ benefits\ included|cumbia\-credit\ benefits|cumbia\ credit\ benefits\ plan|cumbia\ credit\ benefits\ offered|includes\ cumbia\ credit\ benefits|free\ cumbia\ credit\ benefits|a\ cumbia\ credit\ benefit|the\ cumbia\ credit\ benefit|\(cumbia\ credit\ benefit\)|cumbia\ credit\ benefit\?|cumbia\ credit\ benefit:|cumbia\ credit\ benefits\ program\ provided|cumbia–credit\ benefit|a\ cumbia\ credit\ benefits|the\ cumbia\ credit\ benefits|free\ cumbia\ credit\ benefits\ program|includes\ cumbia\ credit\ benefit\ program|free\ cumbia\ credit\ benefit\ program|cumbia\ credit\ benefit\ available|cumbia\ credit\ benefits\ available|employee\ cumbia\ credit\ benefits\ program|our\ cumbia\ credit\ benefit|with\ cumbia\ credit\ benefit|cumbia\ credit–benefit|cumbia\ credit\ benefit\ for\ employees|cumbia\ credit\ benefits\ for\ employees|cumbia\ credit\ benefit\ for\ all\ employees|cumbia\ credit\ benefits\ for\ all\ employees|cumbia\ credit\ benefit\ for\ staff|cumbia\ credit\ benefits\ for\ staff|cumbia\ credit\ benefit\ for\ all\ staff|cumbia\ credit\ benefits\ for\ all\ staff|cumbia—credit\ benefit|cumbia\ credit—benefit|cumbia—credit\ benefits|cumbia\ credit—benefits|cumbia–credit\ benefits|cumbia\ credit–benefits|cumbia\ credit\-benefits|cumbia\-credit\-benefits|cumbia\ credit\-benefits\ program|cumbia\-credit\ benefits\ program|cumbia\-credit\ benefit\ program|cumbia\-credit\ benefit\ plan|cumbia\-credit\ benefits\ plan|cumbia\ credit\ benefit\ programs|cumbia\ credit\ benefits\ programs|cumbia\ credit\ benefits\-program|cumbia–credit\ benefit\ program|cumbia—credit\ benefit\ program|a\ cumbia\ credit\ benefit\ program|the\ cumbia\ credit\ benefit\ program|a\ cumbia\ credit\ benefits\ program|cumbia–credit–benefit|cumbia–credit–benefits|cumbia—credit—benefit|cumbia\ credit\ benefit\ for\ team|cumbia\ credit\ benefits\ for\ team|cumbia\ credit\ benefit\ for\ the\ team|cumbia\ credit\ benefits\ for\ the\ team|including\ cumbia\ credit\ benefit|including\ cumbia\ credit\ benefits|includes\ a\ cumbia\ credit\ benefit|includes\ the\ cumbia\ credit\ benefit|including\ a\ cumbia\ credit\ benefit|including\ the\ cumbia\ credit\ benefit|your\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\ packages|cumbia\ credit\ benefit\ plans|cumbia\ credit\ benefits\ packages|cumbia\ credit\ benefits\ plans|cumbia\ credit\ benefit\ for\ everyone|cumbia\ credit\ benefits\ for\ everyone|cumbia\ credit\ benefit\ for\ members|cumbia\ credit\ benefit\ for\ workers|cumbia—credit—benefits|cumbia\ credit\ benefit\ for\ team\ members|cumbia\ credit\ benefits\ for\ team\ members|cumbia\ credit\ benefit\ for\ colleagues|cumbia\ credit\ benefits\ for\ colleagues|cumbia\ credit\ benefit\ for\ teammates|cumbia\ credit\ benefits\ for\ teammates|cumbia\ credit\ benefits\ for\ workers|cumbia\ credit\ benefit\ for\ all\ workers|cumbia\ credit\ benefit\ for\ personnel|cumbia\ credit\ benefits\ for\ personnel|cumbia\ credit\ benefits\ for\ all\ workers|cumbia\ credit\ benefit\ for\ all\ colleagues|cumbia\ credit\ benefit\ for\ all\ teammates|cumbia\ credit\ benefits\ for\ all\ teammates|cumbia\ credit\ benefit\ for\ all\ personnel|cumbia\ credit\ benefits\ for\ all\ personnel|cumbia\ credit\ benefits\ for\ all\ members|cumbia\ credit\ benefit\ for\ all\ members|cumbia\ credit\ benefit\ program\ for\ employees|cumbia\ credit\ benefits\ program\ for\ employees|cumbia\ credit\ benefit\ plan\ for\ staff|cumbia\ credit\ benefits\ plan\ for\ staff|cumbia\ credit\ benefit\ program\ for\ staff|cumbia\ credit\ benefit\ plan\ for\ employees|cumbia\ credit\ benefits\ program\ for\ staff|cumbia\ credit\ benefits\ plan\ for\ employees|cumbia\ credit\ benefit\ for\ our\ staff|cumbia\ credit\ benefits\ for\ our\ staff|cumbia\ credit\ benefit\ for\ our\ team|cumbia\ credit\ benefits\ for\ our\ team|cumbia\ credit\ benefit\ for\ our\ employees|employee\ cumbia\ credit\ benefit\ program|employee\ cumbia\ credit\ benefit\ plan|employees\ cumbia\ credit\ benefit\ program|staff\ cumbia\ credit\ benefit\ program|monthly\ cumbia\ credit\ benefit|monthly\ cumbia\ credit\ benefits|monthly\ cumbia\ credit\ benefit\ program|monthly\ cumbia\ credit\ benefits\ program|monthly\ cumbia\ credit\ benefit\ plan|monthly\ cumbia\ credit\ benefits\ plan|free\ cumbia\ credit\ benefit\ plan|free\ cumbia\ credit\ benefits\ plan|cumbia\ credit\ benefit\ plan\ provided|cumbia\ credit\ benefits\ plan\ provided|cumbia\ credit\ benefit\ package\ provided|our\ cumbia\ credit\ benefits|cumbia\-credit\ benefit\ for\ staff|cumbia\-credit\ benefits\ for\ staff|cumbia\-credit\ benefit\ for\ employees|cumbia\-credit\ benefit\ for\ team|cumbia\-credit\ benefit\ for\ all\ employees|cumbia\-credit\ benefit\ for\ all\ staff|cumbia\ credit\ benefit\ for\ contractors|cumbia\ credit\ benefits\ for\ contractors|cumbia\ credit\ benefit\ scheme|cumbia\ credit\ benefits\ scheme|a\ cumbia\-credit\-benefit|a\ cumbia\-credit\ benefit|a\ cumbia\ credit\-benefit|the\ cumbia\-credit\-benefit|the\ cumbia\-credit\ benefits|the\ cumbia\ credit\-benefits|the\ cumbia\-credit\-benefits|cumbia\-credit\ benefits\ programs|cumbia\-credit\-benefits\ programs|cumbia\ credit\-benefits\ programs|annual\ cumbia\ credit\ benefit|annual\ cumbia\ credit\ benefits|annual\ cumbia\ credit\ benefit\ program|annual\ cumbia\ credit\ benefit\ plan|cumbia\ credit\ benefit\ for\ interns|cumbia\ credit\ benefits\ for\ interns|cumbia\ credit\ benefit\ program\ for\ interns|generous\ cumbia\ credit\ benefit|generous\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ for\ you|cumbia\ credit\ benefits\ for\ you|with\ a\ cumbia\ credit\ benefit|with\ a\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ program\ for\ team|cumbia\ credit\ benefits\ program\ for\ team|cumbia\ credit\ benefit\ plan\ for\ team|cumbia\ credit\ benefits\ plan\ for\ team|cumbia\ credit\ benefit\ program\ for\ the\ team|cumbia\ credit\ benefit\ plan\ for\ the\ team|cumbia\ credit\ benefit\ program\ for\ our\ team|cumbia\ credit\ benefit\ plan\ for\ our\ team|cumbia\ credit\ benefit\ package\ for\ team|cumbia\ credit\ benefits\ package\ for\ team|cumbia\ credit\ benefit\ programs\ for\ team|cumbia\ credit\ benefit\ plans\ for\ team|cumbia\ credit\ benefit\ for\ new\ hires|cumbia\ credit\ benefits\ for\ new\ hires|cumbia\ credit\ benefit\ program\ for\ new\ hires|quarterly\ cumbia\ credit\ benefit|quarterly\ cumbia\ credit\ benefits|quarterly\ cumbia\ credit\ benefit\ program|quarterly\ cumbia\ credit\ benefit\ plan|cumbia\ credits\ benefit|cumbia\ credits\ benefits|cumbia\ credit\ benefit\ monthly|cumbia\ credit\ benefits\ monthly|wellness\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\.\.\.|cumbia\ credit\ benefit\ program\ for\ all\ employees|cumbia\ credit\ benefit\ plan\ for\ all\ staff|cumbia\ credit\ benefit\ package\ for\ employees|cumbia\ credit\ benefit\ program\ for\ contractors|cumbia\ credit\ benefit\ scheme\ for\ employees|cumbia\ credit\ benefit\ for\ all\ team\ members|cumbia\ credit\ benefit\ available\ for\ employees|cumbia\ credit\ benefit\ included\ for\ staff|cumbia\ credit\ benefit\ stipend|cumbia\ credit\ benefit\ of\ \$100|cumbia\ credit\ benefits\ program\ for\ all\ employees|cumbia\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ cumbia\ credit\ benefit|free\ monthly\ cumbia\ credit\ benefits|monthly\ free\ cumbia\ credit\ benefit|free\ weekly\ cumbia\ credit\ benefit|free\ annual\ cumbia\ credit\ benefit|free\ quarterly\ cumbia\ credit\ benefit|weekly\ cumbia\ credit\ benefit|weekly\ cumbia\ credit\ benefits|daily\ cumbia\ credit\ benefit|daily\ cumbia\ credit\ benefits|generous\ cumbia\ credit\ benefit\ program|generous\ cumbia\ credit\ benefits\ program|generous\ cumbia\ credit\ benefit\ plan|generous\ cumbia\ credit\ benefit\ package|monthly\ cumbia\ credit\ benefit\ package|monthly\ cumbia\ credit\ benefits\ package|annual\ cumbia\ credit\ benefit\ package|quarterly\ cumbia\ credit\ benefit\ package|weekly\ cumbia\ credit\ benefit\ package|monthly\ cumbia\ credit\ stipend\ benefit|cumbia\ credit\ benefit\ entitlement|cumbia\ credit\ benefits\ entitlement|cumbia\ credit\ benefit\ offer|cumbia\ credit\ benefits\ offer|cumbia\ credit\ benefit\ perk|cumbia\ credit\ benefits\ perk|cumbia\ credit\ benefit\ available\ for\ staff|cumbia\ credit\ benefit\ \(included\)|cumbia\ credit\ benefits\ \(included\)|free\ cumbia\ credit\ benefit\ for\ staff|free\ cumbia\ credit\ benefits\ for\ staff|free\ cumbia\ credit\ benefit\ for\ employees|free\ cumbia\ credit\ benefits\ for\ employees|free\ cumbia\ credit\ benefit\ for\ team|free\ cumbia\ credit\ benefit\ for\ all\ staff|free\ cumbia\ credit\ benefit\ for\ our\ staff|free\ cumbia\ credit\ benefit\ for\ our\ team|our\ cumbia\ credit\ benefit\ program|our\ cumbia\ credit\ benefits\ program|our\ cumbia\ credit\ benefit\ plan|our\ cumbia\ credit\ benefits\ plan|our\ cumbia\ credit\ benefit\ package|our\ cumbia\ credit\ benefits\ package|your\ cumbia\ credit\ benefit\ program|your\ cumbia\ credit\ benefit\ plan|cumbia\ credit\ benefit\ for\ remote\ staff|cumbia\ credit\ benefits\ for\ remote\ staff|cumbia\ credit\ benefit\ for\ remote\ employees|cumbia\ credit\ benefits\ for\ remote\ employees|cumbia\ credit\ benefit\ for\ remote\ team|cumbia\ credit\ benefit\ for\ remote\ workers|cumbia\ credit\ benefit\ for\ remote\ team\ members|remote\ cumbia\ credit\ benefit|remote\ cumbia\ credit\ benefits|remote\ cumbia\ credit\ benefit\ program|cumbia\ credit\ benefit\ for\ hybrid\ staff|cumbia\ credit\ benefit\ for\ hybrid\ employees|hybrid\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\ for\ on\-site\ staff|staff\ cumbia\ credit\ benefit|staff\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ schemes|cumbia\ credit\ benefits\ schemes|cumbia\ credit\ benefit\ of\ \$50|cumbia\ credit\ benefits\ of\ \$50|cumbia\ credit\ benefit\ of\ \$25|cumbia\ credit\ benefit\ of\ \$200|monthly\ free\ cumbia\ credit\ benefits|free\ monthly\ cumbia\ credit\ benefit\ program|with\ cumbia\ credit\ benefits|with\ the\ cumbia\ credit\ benefit|with\ the\ cumbia\ credit\ benefits|our\ cumbia\ credit\ benefit\ for\ staff|our\ cumbia\ credit\ benefits\ for\ staff|our\ cumbia\ credit\ benefit\ for\ employees|our\ cumbia\ credit\ benefit\ for\ team|your\ cumbia\ credit\ benefit\ for\ staff|cumbia\ credit\ benefits\ provided|cumbia\ credit\ benefit\ provided\ for\ staff|weekly\ cumbia\ credit\ benefit\ program|weekly\ cumbia\ credit\ benefits\ program|weekly\ cumbia\ credit\ benefit\ plan|daily\ cumbia\ credit\ benefit\ program|cumbia\ credit\ benefit\ for\ part\-timers|cumbia\ credit\ benefits\ for\ part\-timers|cumbia\ credit\ benefit\ for\ part\-time\ staff|cumbia\ credit\ benefit\ for\ full\-time\ staff|complimentary\ cumbia\ credit\ benefit|complimentary\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ for\ vendors|cumbia\ credit\ benefits\ for\ vendors|cumbia\ credit\ benefit\ onsite|cumbia\ credit\ benefits\ onsite|cumbia\ credit\ benefit\ on\-site|cumbia\ credit\ benefit\ for\ seasonal\ staff|cumbia\ credit\ benefits\ for\ seasonal\ staff|cumbia\ credit\ benefit\ for\ temporary\ staff|cumbia\ credit\ benefits\ for\ temporary\ staff|cumbia\ credit\ benefit\ for\ contract\ staff|cumbia\ credit\ benefits\ for\ contract\ staff|cumbia\ credit\ benefits\ for\ on\-site\ staff|cumbia\ credit\ benefits\ for\ on\-site\ employees|cumbia\ credit\ benefits\ for\ hybrid\ staff|cumbia\ credit\ benefits\ for\ hybrid\ employees|cumbia\ credit\ benefit\ for\ hybrid\ team|cumbia\ credit\ benefits\ for\ hybrid\ team|cumbia\ credit\ benefits\ for\ remote\ workers|cumbia\ credit\ benefit\ for\ on\-site\ team|cumbia\ credit\ benefits\ for\ on\-site\ team|cumbia\ credit\ benefit\ for\ on\-site\ workers|cumbia\ credit\ benefits\ for\ on\-site\ workers|cumbia\ credit\ benefit\ included\ for\ everyone|cumbia\ credit\ benefits\ included\ for\ everyone|cumbia\ credit\ benefit\ \(free\)|cumbia\ credit\ benefits\ \(free\)|cumbia\ credit\ benefit\ for\ seasonal\ employees|cumbia\ credit\ benefit\ for\ temporary\ employees|seasonal\ cumbia\ credit\ benefit|temporary\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\ for\ seasonal\ workers|cumbia\ credit\ benefits\ for\ seasonal\ workers|cumbia\ credit\ benefit\ for\ contract\ workers|cumbia\ credit\ benefits\ for\ contract\ workers|cumbia\ credit\ benefit\ for\ hybrid\ workers|cumbia\ credit\ benefits\ for\ hybrid\ workers|cumbia\ credit\ benefit\ options|cumbia\ credit\ benefits\ options|cumbia\ credit\ benefit\ option|cumbia\ credit\ benefit\ for\ volunteers|cumbia\ credit\ benefits\ for\ volunteers|cumbia\ credit\ benefits\?|cumbia\ credit\ benefits:|cumbia\ credit\ benefits\.|cumbia\ credit\ benefits!|cumbia\ credit\ benefits\)|cumbia\ credit\ benefit\ included\ for\ all|employees\ cumbia\ credit\ benefit|employees\ cumbia\ credit\ benefits|a\ cumbia\ credit\ benefit\ for\ employees|a\ cumbia\ credit\ benefit\ for\ staff|the\ cumbia\ credit\ benefit\ for\ employees|the\ cumbia\ credit\ benefit\ for\ staff|cumbia\ credit\ benefit\ for\ the\ whole\ team|cumbia\ credit\ benefits\ for\ the\ whole\ team|cumbia\ credit\ benefit\ for\ everybody|cumbia\ credit\ benefits\ for\ everybody|paid\ cumbia\ credit\ benefit|paid\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ reimbursement|cumbia\ credit\ benefits\ reimbursement|cumbia\ credit\ benefit\ for\ new\ staff|cumbia\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ cumbia\ credit\ benefit|includes\ generous\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\ for\ new\ employees|cumbia\ credit\ benefits\ for\ new\ employees|cumbia\ credit\ benefit\ for\ all|cumbia\ credit\ benefits\ for\ all|cumbia\ credit\ benefit\ for\ the\ staff|cumbia\ credit\ benefits\ for\ the\ staff|cumbia\ credit\ benefit\ for\ the\ employees|cumbia\ credit\ benefits\ for\ the\ employees|cumbia\ credit\ benefit\ for\ people|cumbia\ credit\ benefits\ for\ people|cumbia\ credit\ benefit\ for\ the\ office|cumbia\ credit\ benefits\ for\ the\ office|offers\ cumbia\ credit\ benefit|offers\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ at\ no\ cost|cumbia\ credit\ benefits\ at\ no\ cost|cumbia\ credit\ benefit\ annually|cumbia\ credit\ benefits\ annually|cumbia\ credit\ benefit\ yearly|cumbia\ credit\ benefits\ yearly|cumbia\ credit\ benefit\ for\ staff\ members|cumbia\ credit\ benefits\ for\ staff\ members|cumbia\ credit\ benefit\ of\ \$75|cumbia\ credit\ benefit\ of\ \$150|cumbia\ credit\ benefit\ of\ \$1000|yearly\ cumbia\ credit\ benefit|yearly\ cumbia\ credit\ benefits|we\ offer\ a\ cumbia\ credit\ benefit|we\ offer\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\ applies|cumbia\ credit\ benefits\ apply|cumbia\ credit\ benefit\ eligibility|cumbia\ credit\ benefits\ eligibility|cumbia\ credit\ benefit\ for\ freelancers|cumbia\ credit\ benefits\ for\ freelancers|cumbia\ credit\ benefit\ for\ gig\ workers|cumbia\ credit\ benefit\ for\ shift\ workers|cumbia\ credit\ benefit\ for\ night\ staff|cumbia\ credit\ benefit\ for\ weekend\ staff|cumbia\ credit\ benefit\ for\ hourly\ staff|cumbia\ credit\ benefit\ for\ managers|cumbia\ credit\ benefit\ for\ directors|cumbia\ credit\ benefit\ for\ drivers|cumbia\ credit\ benefit\ for\ nurses|cumbia\ credit\ benefit\ for\ trainees|cumbia\ credit\ benefit\ for\ part\-time\ workers|cumbia\ credit\ benefits\ for\ part\-time\ workers|cumbia\ credit\ benefit\ for\ full\-time\ workers|cumbia\ credit\ benefits\ for\ full\-time\ workers|cumbia\ credit\ benefit\ for\ our\ contractors|cumbia\ credit\ benefits\ for\ our\ contractors|cumbia\ credit\ benefit\ of\ \$250|cumbia\ credit\ benefit\ of\ \$300|cumbia\ credit\ benefit\ worth\ \$100|cumbia\ credit\ benefit\ worth\ \$500|cumbia\ credit\ benefit\ up\ to\ \$100|cumbia\ credit\ benefits\ up\ to\ \$100|cumbia\ credit\ benefit\ \(monthly\)|cumbia\ credit\ benefits\ \(monthly\)|cumbia\ credit\ benefit\ \(remote\)|cumbia\ credit\ benefit\ \(for\ employees\)|cumbia\ credit\ benefit\ subsidy|cumbia\ credit\ benefit\ discount|cumbia\ credit\ benefit\ voucher|subsidized\ cumbia\ credit\ benefit|subsidized\ cumbia\ credit\ benefits|company\ cumbia\ credit\ benefit|company\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ –\ program|cumbia\ credit\ benefit\ –\ included|cumbia\ credit\ benefit!!|cumbia\ credit\ benefits!!|cumbia\ credit\ benefit!\?|cumbia\ credit\ benefit\ for\ students|cumbia\ credit\ benefits\ for\ students|cumbia\ credit\ benefit\ for\ learners|cumbia\ credit\ benefits\ for\ learners|cumbia\ credit\ benefit\ for\ pupils|cumbia\ credit\ benefit\ for\ teachers|cumbia\ credit\ benefit\ for\ parents|cumbia\ credit\ benefit\ for\ graduates|cumbia\ credit\ benefit\ for\ alumni|cumbia\ credit\ benefit\ for\ a\ student|student\ cumbia\ credit\ benefit|student\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ credit|cumbia\ credit\ benefits\ credit|cumbia\ credit\ benefit\ credits|cumbia\ credit\ benefit\ worth\ \$250|cumbia\ credit\ benefits\ worth\ \$250|cumbia\ credit\ benefit\ worth\ \$50|cumbia\ credit\ benefit\ worth\ \$200|cumbia\ credit\ benefit\ worth\ \$75|cumbia\ credit\ benefit\ worth\ \$150|cumbia\ credit\ benefit\ of\ \$500|cumbia\ credit\ benefits\ of\ \$500|cumbia\ credit\ benefit\ up\ to\ \$250|cumbia\ credit\ benefits\ up\ to\ \$250|cumbia\ credit\ benefit\ allowance|cumbia\ credit\ benefits\ allowance|cumbia\ credit\ benefit\ cashback|cumbia\ credit\ benefit\ rebate|cumbia\ credit\ benefit\ refund|cumbia\ credit\ benefit\-programs|cumbia\ credit\ benefits\-programs|cumbia\ credit\ benefit\-plans|cumbia\ credit\ benefit\-packages|cumbia\ credit\ benefit–program|cumbia\ credit\ benefit–programs|cumbia\ credit\ benefit–plan|cumbia\ credit\ benefit–plans|cumbia\ credit\ benefit–package|cumbia\ credit\ benefit–packages|cumbia\ credit\ benefits–program|cumbia\ credit\ benefits–programs|cumbia\ credit\ benefit—program|cumbia\ credit\ benefit—programs|cumbia\ credit\ benefit—plan|cumbia\ credit\ benefit—package|cumbia\ credit\ benefit\ \(staff\)|cumbia\ credit\ benefits\ \(staff\)|cumbia\ credit\ benefit\ \(employees\)|cumbia\ credit\ benefit\ \(team\)|cumbia\ credit\ benefit\ \(all\ staff\)|cumbia\ credit\ benefit\ \(everyone\)|cumbia\ credit\ benefit\ \(for\ staff\)|no\ cumbia\ credit\ benefit|no\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ policy|cumbia\ credit\ benefits\ policy|cumbia\ credit\ benefit\ policies|cumbia\ credit\ benefits–plan|cumbia\ credit\ benefits–plans|cumbia\ credit\ benefits–package|cumbia\ credit\ benefits–packages|cumbia\ credit\ benefits—program|cumbia\ credit\ benefits—programs|cumbia\ credit\ benefits—plan|cumbia\ credit\ benefits—plans|cumbia\ credit\ benefits—package|cumbia\ credit\ benefits—packages|cumbia\ credit\ benefit—plans|cumbia\ credit\ benefit—packages|cumbia\ credit\ benefit\-perk|cumbia\ credit\ benefit\-perks|cumbia\ credit\ benefits\-perk|cumbia\ credit\ benefit\-scheme|cumbia\ credit\ benefit\-schemes|cumbia\ credit\ benefit\-option|cumbia\ credit\ benefit\-options|cumbia\ credit\ benefit\-policy|cumbia\ credit\ benefit\-policies|cumbia\ credit\ benefit\-entitlement|cumbia\ credit\ benefit\-reimbursement|cumbia\ credit\ benefit\-stipend|cumbia\ credit\ benefit\-allowance|a\ cumbia\ credit\ benefit\ plan|a\ cumbia\ credit\ benefit\ plans|a\ cumbia\ credit\ benefit\ package|a\ cumbia\ credit\ benefit\ packages|a\ cumbia\ credit\ benefits\ plan|a\ cumbia\ credit\ benefits\ package|a\ cumbia\ credit\ benefit\ perk|a\ cumbia\ credit\ benefit\ scheme|a\ cumbia\ credit\ benefit\ policy|the\ cumbia\ credit\ benefit\ plan|the\ cumbia\ credit\ benefit\ package|the\ cumbia\ credit\ benefits\ plan|the\ cumbia\ credit\ benefits\ package|the\ cumbia\ credit\ benefit\ perk|the\ cumbia\ credit\ benefit\ scheme|cumbia\ credit\ benefit\ today|cumbia\ credit\ benefits\ today|cumbia\ credit\ benefit\ now|cumbia\ credit\ benefits\ now|cumbia\ credit\ benefit\ plan\ today|cumbia\ credit\ benefit\ program\ today|cumbia\ credit\ benefit\ of\ \$400|cumbia\ credit\ benefits\ of\ \$400|cumbia\ credit\ benefit\ worth\ \$400|cumbia\ credit\ benefits\ worth\ \$400|cumbia\ credit\ benefit\ up\ to\ \$400|cumbia\ credit\ benefits\ up\ to\ \$400|cumbia\ credit\ benefit\ of\ \$600|cumbia\ credit\ benefits\ of\ \$600|cumbia\ credit\ benefit\ worth\ \$600|cumbia\ credit\ benefits\ worth\ \$600|cumbia\ credit\ benefit\ up\ to\ \$600|cumbia\ credit\ benefits\ up\ to\ \$600|cumbia\ credit\ benefit\ of\ \$800|cumbia\ credit\ benefits\ of\ \$800|cumbia\ credit\ benefit\ worth\ \$800|cumbia\ credit\ benefits\ worth\ \$800|cumbia\ credit\ benefit\ up\ to\ \$800|cumbia\ credit\ benefits\ up\ to\ \$800|cumbia\ credit\ benefit\ for\ dads|cumbia\ credit\ benefits\ for\ dads|cumbia\ credit\ benefit\ for\ fathers|cumbia\ credit\ benefits\ for\ fathers|cumbia\ credit\ benefits\ for\ parents|cumbia\ credit\ benefit\ for\ crew|cumbia\ credit\ benefits\ for\ crew|cumbia\ credit\ benefit\ for\ aides|cumbia\ credit\ benefits\ for\ aides|cumbia\ credit\ benefit\ for\ temps|cumbia\ credit\ benefits\ for\ temps|cumbia\ credit\ benefit\ for\ helpers|cumbia\ credit\ benefits\ for\ helpers|cumbia\ credit\ benefit\ for\ apprentices|cumbia\ credit\ benefits\ for\ apprentices|cumbia\ credit\ benefit\ for\ applicants|cumbia\ credit\ benefits\ for\ applicants|cumbia\ credit\ benefit\ for\ candidates|cumbia\ credit\ benefits\ for\ candidates|cumbia\ credit\ benefit\ for\ executives|cumbia\ credit\ benefits\ for\ executives|cumbia\ credit\ benefit\ bonus|cumbia\ credit\ benefits\ bonus|cumbia\ credit\ benefit\ grant|cumbia\ credit\ benefits\ grant|cumbia\ credit\ benefit\ points|cumbia\ credit\ benefits\ points|cumbia\ credit\ benefit\ reward|cumbia\ credit\ benefits\ reward|cumbia\ credit\ benefit\ coverage|cumbia\ credit\ benefits\ coverage|cumbia\ credit\ benefit\ fund|cumbia\ credit\ benefits\ fund|cumbia\ credit\ benefit\ support|cumbia\ credit\ benefits\ support|additional\ cumbia\ credit\ benefit|additional\ cumbia\ credit\ benefits|extra\ cumbia\ credit\ benefit|extra\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ \$400|cumbia\ credit\ benefits\ \$400|cumbia\ credit\ benefit\ \$600|cumbia\ credit\ benefits\ \$600|cumbia\ credit\ benefit\ \$800|cumbia\ credit\ benefits\ \$800|cumbia\ credit\ benefit\ \$900|cumbia\ credit\ benefits\ \$900|cumbia\ credit\ benefit\ of\ \$900|cumbia\ credit\ benefits\ of\ \$900|cumbia\ credit\ benefit\ worth\ \$900|cumbia\ credit\ benefits\ worth\ \$900|cumbia\ credit\ benefit\ up\ to\ \$900|cumbia\ credit\ benefits\ up\ to\ \$900|cumbia\ credit\ benefit\ for\ moms|cumbia\ credit\ benefits\ for\ moms|cumbia\ credit\ benefit\ for\ mothers|cumbia\ credit\ benefits\ for\ mothers|cumbia\ credit\ benefit\ for\ kids|cumbia\ credit\ benefits\ for\ kids|cumbia\ credit\ benefit\ for\ children|cumbia\ credit\ benefits\ for\ children|cumbia\ credit\ benefit\ for\ seniors|cumbia\ credit\ benefits\ for\ seniors|cumbia\ credit\ benefit\ for\ retirees|cumbia\ credit\ benefits\ for\ retirees|cumbia\ credit\ benefit\ for\ veterans|cumbia\ credit\ benefits\ for\ veterans|cumbia\ credit\ benefit\ for\ spouses|cumbia\ credit\ benefits\ for\ spouses|cumbia\ credit\ benefit\ for\ partners|cumbia\ credit\ benefits\ for\ partners|cumbia\ credit\ benefit\ for\ families|cumbia\ credit\ benefits\ for\ families|cumbia\ credit\ benefit\ for\ dependents|cumbia\ credit\ benefits\ for\ dependents|cumbia\ credit\ benefit\ card|cumbia\ credit\ benefits\ card|cumbia\ credit\ benefit\ pass|cumbia\ credit\ benefits\ pass|cumbia\ credit\ benefit\ access|cumbia\ credit\ benefits\ access|cumbia\ credit\ benefit\ entry|cumbia\ credit\ benefits\ entry|cumbia\ credit\ benefit\ \$1000|cumbia\ credit\ benefits\ \$1000|cumbia\ credit\ benefit\ worth\ \$1000|cumbia\ credit\ benefits\ worth\ \$1000|cumbia\ credit\ benefit\ up\ to\ \$1000|cumbia\ credit\ benefits\ up\ to\ \$1000|cumbia\ credit\ benefit\ \$125|cumbia\ credit\ benefits\ \$125|cumbia\ credit\ benefit\ \$175|cumbia\ credit\ benefits\ \$175|cumbia\ credit\ benefit\ for\ grandparents|cumbia\ credit\ benefits\ for\ grandparents|cumbia\ credit\ benefit\ for\ toddlers|cumbia\ credit\ benefits\ for\ toddlers|cumbia\ credit\ benefit\ for\ infants|cumbia\ credit\ benefits\ for\ infants|cumbia\ credit\ benefit\ for\ babies|cumbia\ credit\ benefits\ for\ babies|cumbia\ credit\ benefit\ for\ teens|cumbia\ credit\ benefits\ for\ teens|cumbia\ credit\ benefit\ for\ teenagers|cumbia\ credit\ benefits\ for\ teenagers|cumbia\ credit\ benefit\ for\ adults|cumbia\ credit\ benefits\ for\ adults|cumbia\ credit\ benefit\ for\ women|cumbia\ credit\ benefits\ for\ women|cumbia\ credit\ benefit\ for\ men|cumbia\ credit\ benefits\ for\ men|cumbia\ credit\ benefit\ for\ girls|cumbia\ credit\ benefits\ for\ girls|cumbia\ credit\ benefit\ for\ boys|cumbia\ credit\ benefits\ for\ boys|cumbia\ credit\ benefit\ ticket|cumbia\ credit\ benefits\ ticket|cumbia\ credit\ benefits\ voucher|cumbia\ credit\ benefit\ membership|cumbia\ credit\ benefits\ membership|cumbia\ credit\ benefit\ subscription|cumbia\ credit\ benefits\ subscription|cumbia\ credit\ benefit\ \$1500|cumbia\ credit\ benefits\ \$1500|cumbia\ credit\ benefit\ worth\ \$1500|cumbia\ credit\ benefits\ worth\ \$1500|cumbia\ credit\ benefit\ up\ to\ \$1500|cumbia\ credit\ benefits\ up\ to\ \$1500|cumbia\ credit\ benefit\ \$225|cumbia\ credit\ benefits\ \$225|cumbia\ credit\ benefit\ \$275|cumbia\ credit\ benefits\ \$275|cumbia\ credit\ benefit\ is\ included|cumbia\ credit\ benefits\ are\ included|cumbia\ credit\ benefit\ is\ provided|cumbia\ credit\ benefits\ are\ provided|cumbia\ credit\ benefit\ \-\ included|cumbia\ credit\ benefits\ \-\ included|cumbia\ credit\ benefit\ \-\ provided|cumbia\ credit\ benefits\ \-\ provided|a\ monthly\ cumbia\ credit\ benefit|a\ monthly\ cumbia\ credit\ benefits|the\ monthly\ cumbia\ credit\ benefit|cumbia\ credit\ benefit\ per\ month|cumbia\ credit\ benefits\ per\ month|cumbia\ credit\ benefit\ per\ year|cumbia\ credit\ benefits\ per\ year|cumbia\ credit\ benefit\ \(worth\ \$100\)|cumbia\ credit\ benefits\ \(worth\ \$100\)|cumbia\ credit\ benefit\ \&\ more|cumbia\ credit\ benefits\ \&\ more|cumbia\ credit\ benefit\ from\ day\ one|cumbia\ credit\ benefits\ from\ day\ one|cumbia\ credit\ benefit\ for\ every\ employee|cumbia\ credit\ benefits\ for\ every\ employee|cumbia\ credit\ benefit\ for\ each\ employee|cumbia\ credit\ benefits\ for\ each\ employee|cumbia\ credit\ benefit\ for\ every\ worker|cumbia\ credit\ benefits\ for\ every\ worker|cumbia\ credit\ benefit\ for\ each\ worker|cumbia\ credit\ benefits\ for\ each\ worker|cumbia\ credit\ benefit\ for\ employee|cumbia\ credit\ benefits\ for\ employee|cumbia\ credit\ benefit\ for\ worker|cumbia\ credit\ benefits\ for\ worker|cumbia\ credit\ benefit\ for\ all\ the\ staff|cumbia\ credit\ benefits\ for\ all\ the\ staff|cumbia\ credit\ benefit\ for\ all\ the\ employees|cumbia\ credit\ benefits\ for\ all\ the\ employees|cumbia\ credit\ benefit\ perks|cumbia\ credit\ benefits\ perks|cumbia\ credit\ benefit\ weekly|cumbia\ credit\ benefits\ weekly|cumbia\ credit\ benefit\ \$700|cumbia\ credit\ benefits\ \$700|cumbia\ credit\ benefit\ \$500|cumbia\ credit\ benefits\ \$500|cumbia\ credit\ benefit\ worth\ \$950|cumbia\ credit\ benefits\ worth\ \$950|cumbia\ credit\ benefit\ worth\ \$700|cumbia\ credit\ benefits\ worth\ \$700|cumbia\ credit\ benefit\ up\ to\ \$700|cumbia\ credit\ benefits\ up\ to\ \$700|cumbia\ credit\ benefit\ for\ sons|cumbia\ credit\ benefits\ for\ sons|cumbia\ credit\ benefit\ for\ daughters|cumbia\ credit\ benefits\ for\ daughters|cumbia\ credit\ benefit\ for\ siblings|cumbia\ credit\ benefits\ for\ siblings|cumbia\ credit\ benefit\ for\ brothers|cumbia\ credit\ benefits\ for\ brothers|cumbia\ credit\ benefit\ for\ sisters|cumbia\ credit\ benefits\ for\ sisters|cumbia\ credit\ benefit\ for\ husbands|cumbia\ credit\ benefits\ for\ husbands|cumbia\ credit\ benefit\ for\ wives|cumbia\ credit\ benefits\ for\ wives|cumbia\ credit\ benefit\ for\ grandchildren|cumbia\ credit\ benefits\ for\ grandchildren|cumbia\ credit\ benefit\ for\ nieces|cumbia\ credit\ benefits\ for\ nieces|cumbia\ credit\ benefit\ for\ nephews|cumbia\ credit\ benefits\ for\ nephews|cumbia\ credit\ benefit\ for\ uncles|cumbia\ credit\ benefits\ for\ uncles|cumbia\ credit\ benefit\ for\ aunts|cumbia\ credit\ benefits\ for\ aunts|cumbia\ credit\ benefit\ for\ cousins|cumbia\ credit\ benefits\ for\ cousins|cumbia\ credit\ benefit\ wallet|cumbia\ credit\ benefits\ wallet|cumbia\ credit\ benefit\ gift|cumbia\ credit\ benefits\ gift|cumbia\ credit\ benefit\ coupon|cumbia\ credit\ benefits\ coupon|cumbia\ credit\ benefit\ deal|cumbia\ credit\ benefits\ deal|cumbia\ credit\ benefit\ credit\ card|cumbia\ credit\ benefits\ credit\ card|cumbia\ credit\ benefit\ gift\ card|cumbia\ credit\ benefits\ gift\ card|cumbia\ credit\ benefit\ \$2000|cumbia\ credit\ benefits\ \$2000|cumbia\ credit\ benefit\ worth\ \$2000|cumbia\ credit\ benefits\ worth\ \$2000|cumbia\ credit\ benefit\ up\ to\ \$2000|cumbia\ credit\ benefits\ up\ to\ \$2000|cumbia\ credit\ benefit\ \$325|cumbia\ credit\ benefits\ \$325|cumbia\ credit\ benefit\ \$375|cumbia\ credit\ benefits\ \$375|cumbia\ credit\ benefit…|cumbia\ credit\ benefits…|cumbia\ credit\ benefit\ …|cumbia\ credit\ benefits\ …|cumbia\ credit\ benefit\-|cumbia\ credit\ benefits\-|cumbia\ credit\ benefit\ \-|cumbia\ credit\ benefits\ \-|cumbia\ credit\ benefit–|cumbia\ credit\ benefits–|cumbia\ credit\ benefit—|cumbia\ credit\ benefits—|cumbia\ credit\ benefit\ wallet\ for\ employees|cumbia\ credit\ benefits\ wallet\ for\ employees|cumbia\ credit\ benefit\ wallet\ for\ staff|cumbia\ credit\ benefits\ wallet\ for\ staff|cumbia\ credit\ benefit\ for\ in\-laws|cumbia\ credit\ benefits\ for\ in\-laws|cumbia\ credit\ benefit\ for\ stepchildren|cumbia\ credit\ benefits\ for\ stepchildren|cumbia\ credit\ benefit\ for\ stepkids|cumbia\ credit\ benefits\ for\ stepkids|cumbia\ credit\ benefit\ for\ foster\ children|cumbia\ credit\ benefits\ for\ foster\ children|cumbia\ credit\ benefit\ for\ adopted\ children|cumbia\ credit\ benefits\ for\ adopted\ children|cumbia\ credit\ benefit\ for\ godchildren|cumbia\ credit\ benefits\ for\ godchildren|cumbia\ credit\ benefit\ for\ grandsons|cumbia\ credit\ benefits\ for\ grandsons|cumbia\ credit\ benefit\ for\ granddaughters|cumbia\ credit\ benefits\ for\ granddaughters|cumbia\ credit\ benefit\ for\ great\-grandchildren|cumbia\ credit\ benefits\ for\ great\-grandchildren|cumbia\ credit\ benefit\ for\ parents\-in\-law|cumbia\ credit\ benefits\ for\ parents\-in\-law|cumbia\ credit\ benefit\ for\ mothers\-in\-law|cumbia\ credit\ benefits\ for\ mothers\-in\-law|cumbia\ credit\ benefit\ for\ fathers\-in\-law|cumbia\ credit\ benefits\ for\ fathers\-in\-law|cumbia\ credit\ benefit\ for\ sisters\-in\-law|cumbia\ credit\ benefits\ for\ sisters\-in\-law|cumbia\ credit\ benefit\ for\ brothers\-in\-law|cumbia\ credit\ benefits\ for\ brothers\-in\-law|cumbia\ credit\ benefit\ check|cumbia\ credit\ benefits\ check|cumbia\ credit\ benefit\ payout|cumbia\ credit\ benefits\ payout|cumbia\ credit\ benefit\ app|cumbia\ credit\ benefits\ app|cumbia\ credit\ benefit\ portal|cumbia\ credit\ benefits\ portal|cumbia\ credit\ benefit\ account|cumbia\ credit\ benefits\ account|cumbia\ credit\ benefit\ balance|cumbia\ credit\ benefits\ balance|cumbia\ credit\ benefit\ \$2500|cumbia\ credit\ benefits\ \$2500|cumbia\ credit\ benefit\ worth\ \$2500|cumbia\ credit\ benefits\ worth\ \$2500|cumbia\ credit\ benefit\ up\ to\ \$2500|cumbia\ credit\ benefits\ up\ to\ \$2500|cumbia\ credit\ benefit\ \$100|cumbia\ credit\ benefits\ \$100|cumbia\ credit\ benefit\ \$425|cumbia\ credit\ benefits\ \$425|cumbia\ credit\ benefit\ \$475|cumbia\ credit\ benefits\ \$475|cumbia\ credit\ benefit\ each\ month|cumbia\ credit\ benefits\ each\ month|cumbia\ credit\ benefit\ every\ month|cumbia\ credit\ benefits\ every\ month|cumbia\ credit\ benefit\ each\ year|cumbia\ credit\ benefits\ each\ year|cumbia\ credit\ benefit\ every\ year|cumbia\ credit\ benefits\ every\ year|cumbia\ credit\ benefit\ each\ week|cumbia\ credit\ benefits\ each\ week|cumbia\ credit\ benefit\ every\ week|cumbia\ credit\ benefits\ every\ week|cumbia\ credit\ benefit\ each\ day|cumbia\ credit\ benefits\ each\ day|cumbia\ credit\ benefit\ every\ day|cumbia\ credit\ benefits\ every\ day|cumbia\ credit\ benefit\ per\ week|cumbia\ credit\ benefits\ per\ week|cumbia\ credit\ benefit\ per\ day|cumbia\ credit\ benefits\ per\ day|cumbia\ credit\ benefit;|cumbia\ credit\ benefits;|cumbia\ credit\ benefit,|cumbia\ credit\ benefits,|cumbia\ credit\ benefit\ check\ for\ employees|cumbia\ credit\ benefits\ check\ for\ employees|cumbia\ credit\ benefit\ account\ for\ staff|cumbia\ credit\ benefits\ account\ for\ staff|free\ cumbia\ credit\ benefits\ for\ all\ staff|free\ cumbia\ credit\ benefit\ for\ all\ employees|free\ cumbia\ credit\ benefits\ for\ all\ employees|free\ cumbia\ credit\ benefits\ for\ team|free\ cumbia\ credit\ benefit\ for\ volunteers|free\ cumbia\ credit\ benefits\ for\ volunteers|free\ cumbia\ credit\ benefit\ for\ workers|free\ cumbia\ credit\ benefits\ for\ workers|free\ cumbia\ credit\ benefit\ for\ everyone|free\ cumbia\ credit\ benefits\ for\ everyone|free\ cumbia\ credit\ benefit\ for\ team\ members|free\ cumbia\ credit\ benefits\ for\ team\ members|free\ cumbia\ credit\ benefit\ for\ colleagues|free\ cumbia\ credit\ benefits\ for\ colleagues|includes\ cumbia\ credit\ benefit\ for\ staff|includes\ cumbia\ credit\ benefits\ for\ staff|includes\ cumbia\ credit\ benefit\ for\ employees|includes\ cumbia\ credit\ benefits\ for\ employees|includes\ cumbia\ credit\ benefit\ for\ all\ staff|includes\ cumbia\ credit\ benefits\ for\ all\ staff|includes\ cumbia\ credit\ benefit\ for\ all\ employees|includes\ cumbia\ credit\ benefits\ for\ all\ employees|includes\ cumbia\ credit\ benefit\ for\ team|includes\ cumbia\ credit\ benefits\ for\ team|includes\ cumbia\ credit\ benefit\ for\ volunteers|includes\ cumbia\ credit\ benefits\ for\ volunteers|includes\ cumbia\ credit\ benefit\ for\ workers|includes\ cumbia\ credit\ benefits\ for\ workers|includes\ cumbia\ credit\ benefit\ for\ everyone|includes\ cumbia\ credit\ benefits\ for\ everyone|includes\ cumbia\ credit\ benefit\ for\ team\ members|includes\ cumbia\ credit\ benefits\ for\ team\ members|includes\ cumbia\ credit\ benefit\ for\ colleagues|includes\ cumbia\ credit\ benefits\ for\ colleagues|with\ cumbia\ credit\ benefit\ for\ staff|with\ cumbia\ credit\ benefits\ for\ staff|with\ cumbia\ credit\ benefit\ for\ employees|with\ cumbia\ credit\ benefits\ for\ employees|with\ cumbia\ credit\ benefit\ for\ all\ staff|with\ cumbia\ credit\ benefits\ for\ all\ staff|with\ cumbia\ credit\ benefit\ for\ all\ employees|with\ cumbia\ credit\ benefits\ for\ all\ employees|with\ cumbia\ credit\ benefit\ for\ team|with\ cumbia\ credit\ benefits\ for\ team|with\ cumbia\ credit\ benefit\ for\ volunteers|with\ cumbia\ credit\ benefits\ for\ volunteers|with\ cumbia\ credit\ benefit\ for\ workers|with\ cumbia\ credit\ benefits\ for\ workers|with\ cumbia\ credit\ benefit\ for\ everyone|with\ cumbia\ credit\ benefits\ for\ everyone|with\ cumbia\ credit\ benefit\ for\ team\ members|with\ cumbia\ credit\ benefits\ for\ team\ members|with\ cumbia\ credit\ benefit\ for\ colleagues|with\ cumbia\ credit\ benefits\ for\ colleagues|our\ cumbia\ credit\ benefits\ for\ employees|our\ cumbia\ credit\ benefit\ for\ all\ staff|our\ cumbia\ credit\ benefits\ for\ all\ staff|our\ cumbia\ credit\ benefit\ for\ all\ employees|our\ cumbia\ credit\ benefits\ for\ all\ employees|our\ cumbia\ credit\ benefits\ for\ team|our\ cumbia\ credit\ benefit\ for\ volunteers|our\ cumbia\ credit\ benefits\ for\ volunteers|our\ cumbia\ credit\ benefit\ for\ workers|our\ cumbia\ credit\ benefits\ for\ workers|our\ cumbia\ credit\ benefit\ for\ everyone|our\ cumbia\ credit\ benefits\ for\ everyone|our\ cumbia\ credit\ benefit\ for\ team\ members|our\ cumbia\ credit\ benefits\ for\ team\ members|our\ cumbia\ credit\ benefit\ for\ colleagues|our\ cumbia\ credit\ benefits\ for\ colleagues|your\ cumbia\ credit\ benefits\ for\ staff|your\ cumbia\ credit\ benefit\ for\ employees|your\ cumbia\ credit\ benefits\ for\ employees|your\ cumbia\ credit\ benefit\ for\ all\ staff|your\ cumbia\ credit\ benefits\ for\ all\ staff|your\ cumbia\ credit\ benefit\ for\ all\ employees|your\ cumbia\ credit\ benefits\ for\ all\ employees|your\ cumbia\ credit\ benefit\ for\ team|your\ cumbia\ credit\ benefits\ for\ team|your\ cumbia\ credit\ benefit\ for\ volunteers|your\ cumbia\ credit\ benefits\ for\ volunteers|your\ cumbia\ credit\ benefit\ for\ workers|your\ cumbia\ credit\ benefits\ for\ workers|your\ cumbia\ credit\ benefit\ for\ everyone|your\ cumbia\ credit\ benefits\ for\ everyone|your\ cumbia\ credit\ benefit\ for\ team\ members|your\ cumbia\ credit\ benefits\ for\ team\ members|your\ cumbia\ credit\ benefit\ for\ colleagues|your\ cumbia\ credit\ benefits\ for\ colleagues|cumbia\ credit\ benefit\ for\ widows|cumbia\ credit\ benefits\ for\ widows|cumbia\ credit\ benefit\ for\ widowers|cumbia\ credit\ benefits\ for\ widowers|cumbia\ credit\ benefit\ for\ orphans|cumbia\ credit\ benefits\ for\ orphans|cumbia\ credit\ benefit\ for\ foster\ parents|cumbia\ credit\ benefits\ for\ foster\ parents|cumbia\ credit\ benefit\ for\ single\ parents|cumbia\ credit\ benefits\ for\ single\ parents|cumbia\ credit\ benefit\ for\ new\ parents|cumbia\ credit\ benefits\ for\ new\ parents|cumbia\ credit\ benefit\ for\ expecting\ mothers|cumbia\ credit\ benefits\ for\ expecting\ mothers|cumbia\ credit\ benefit\ for\ pregnant\ women|cumbia\ credit\ benefits\ for\ pregnant\ women|cumbia\ credit\ benefit\ helpline|cumbia\ credit\ benefits\ helpline|cumbia\ credit\ benefit\ hotline|cumbia\ credit\ benefits\ hotline|cumbia\ credit\ benefit\ center|cumbia\ credit\ benefits\ center|cumbia\ credit\ benefit\ centre|cumbia\ credit\ benefits\ centre|cumbia\ credit\ benefit\ office|cumbia\ credit\ benefits\ office|cumbia\ credit\ benefit\ desk|cumbia\ credit\ benefits\ desk|cumbia\ credit\ benefit\ line|cumbia\ credit\ benefits\ line|cumbia\ credit\ benefit\ \$3000|cumbia\ credit\ benefits\ \$3000|cumbia\ credit\ benefit\ worth\ \$3000|cumbia\ credit\ benefits\ worth\ \$3000|cumbia\ credit\ benefit\ up\ to\ \$3000|cumbia\ credit\ benefits\ up\ to\ \$3000|cumbia\ credit\ benefit\ \$525|cumbia\ credit\ benefits\ \$525|cumbia\ credit\ benefit\ \$575|cumbia\ credit\ benefits\ \$575|cumbia\ credit\ benefit\ twice\ a\ month|cumbia\ credit\ benefits\ twice\ a\ month|cumbia\ credit\ benefit\ twice\ a\ year|cumbia\ credit\ benefits\ twice\ a\ year|cumbia\ credit\ benefit\ once\ a\ month|cumbia\ credit\ benefits\ once\ a\ month|cumbia\ credit\ benefit\ once\ a\ year|cumbia\ credit\ benefits\ once\ a\ year|cumbia\ credit\ benefit\.\.|cumbia\ credit\ benefits\.\.|free\ cumbia\-credit\ benefit|free\ cumbia\-credit\ benefits|includes\ cumbia\-credit\ benefit|includes\ cumbia\-credit\ benefits|with\ cumbia\-credit\ benefit|with\ cumbia\-credit\ benefits|our\ cumbia\-credit\ benefit|our\ cumbia\-credit\ benefits|your\ cumbia\-credit\ benefit|your\ cumbia\-credit\ benefits|a\ cumbia\-credit\ benefits|the\ cumbia\-credit\ benefit|monthly\ cumbia\-credit\ benefit|monthly\ cumbia\-credit\ benefits|annual\ cumbia\-credit\ benefit|annual\ cumbia\-credit\ benefits|generous\ cumbia\-credit\ benefit|generous\ cumbia\-credit\ benefits|paid\ cumbia\-credit\ benefit|paid\ cumbia\-credit\ benefits|cumbia\-credit\ benefits\ for\ employees|cumbia\-credit\ benefits\ for\ all\ staff|cumbia\-credit\ benefits\ for\ all\ employees|cumbia\-credit\ benefits\ for\ team|cumbia\-credit\ benefit\ for\ volunteers|cumbia\-credit\ benefits\ for\ volunteers|cumbia\-credit\ benefit\ for\ workers|cumbia\-credit\ benefits\ for\ workers|cumbia\-credit\ benefit\ for\ everyone|cumbia\-credit\ benefits\ for\ everyone|cumbia\-credit\ benefit\ for\ team\ members|cumbia\-credit\ benefits\ for\ team\ members|cumbia\-credit\ benefit\ for\ colleagues|cumbia\-credit\ benefits\ for\ colleagues|cumbia\-credit\ benefit\ for\ contractors|cumbia\-credit\ benefits\ for\ contractors|cumbia\-credit\ benefit\ for\ interns|cumbia\-credit\ benefits\ for\ interns|cumbia\-credit\ benefit\ package|cumbia\-credit\ benefits\ package|cumbia\-credit\ benefit\ scheme|cumbia\-credit\ benefits\ scheme|cumbia\-credit\ benefit\ policy|cumbia\-credit\ benefits\ policy|cumbia\-credit\ benefit\ perk|cumbia\-credit\ benefits\ perk|cumbia\-credit\ benefit\ options|cumbia\-credit\ benefits\ options|cumbia\ credit\ benefit\ \$3500|cumbia\ credit\ benefits\ \$3500|cumbia\ credit\ benefit\ worth\ \$3500|cumbia\ credit\ benefits\ worth\ \$3500|cumbia\ credit\ benefit\ up\ to\ \$3500|cumbia\ credit\ benefits\ up\ to\ \$3500|cumbia\ credit\ benefit\ \$625|cumbia\ credit\ benefits\ \$625|cumbia\ credit\ benefit\ \$675|cumbia\ credit\ benefits\ \$675|cumbia\ credit\ benefit\ for\ stepparents|cumbia\ credit\ benefits\ for\ stepparents|cumbia\ credit\ benefit\ for\ stepmothers|cumbia\ credit\ benefits\ for\ stepmothers|cumbia\ credit\ benefit\ for\ stepfathers|cumbia\ credit\ benefits\ for\ stepfathers|cumbia\ credit\ benefit\ for\ godparents|cumbia\ credit\ benefits\ for\ godparents|cumbia\ credit\ benefit\ for\ godmothers|cumbia\ credit\ benefits\ for\ godmothers|cumbia\ credit\ benefit\ for\ godfathers|cumbia\ credit\ benefits\ for\ godfathers|cumbia\ credit\ benefit\ for\ boyfriends|cumbia\ credit\ benefits\ for\ boyfriends|cumbia\ credit\ benefit\ for\ girlfriends|cumbia\ credit\ benefits\ for\ girlfriends|cumbia\ credit\ benefit\ marketplace|cumbia\ credit\ benefits\ marketplace|cumbia\ credit\ benefit\ store|cumbia\ credit\ benefits\ store|cumbia\ credit\ benefit\ shop|cumbia\ credit\ benefits\ shop|cumbia\ credit\ benefit\ catalog|cumbia\ credit\ benefits\ catalog|cumbia\ credit\ benefit\ catalogue|cumbia\ credit\ benefits\ catalogue|cumbia\ credit\ benefit\ directory|cumbia\ credit\ benefits\ directory|cumbia\ credit\ benefit\ guide|cumbia\ credit\ benefits\ guide|cumbia\ credit\ benefit\ handbook|cumbia\ credit\ benefits\ handbook|cumbia\ credit\ benefit\ every\ other\ month|cumbia\ credit\ benefits\ every\ other\ month|cumbia\ credit\ benefit\ every\ other\ year|cumbia\ credit\ benefits\ every\ other\ year|cumbia\ credit\ benefit\ every\ other\ week|cumbia\ credit\ benefits\ every\ other\ week|cumbia\ credit\ benefit\ twice\ weekly|cumbia\ credit\ benefits\ twice\ weekly|cumbia\ credit\ benefit\ twice\ monthly|cumbia\ credit\ benefits\ twice\ monthly|cumbia\ credit\ benefit\ twice\ yearly|cumbia\ credit\ benefits\ twice\ yearly|cumbia\ credit\ benefit\ once\ weekly|cumbia\ credit\ benefits\ once\ weekly|cumbia\ credit\ benefits\.\.\.|"cumbia\ credit\ benefit"|"cumbia\ credit\ benefits"|'cumbia\ credit\ benefit'|'cumbia\ credit\ benefits'|“cumbia\ credit\ benefit”|“cumbia\ credit\ benefits”|‘cumbia\ credit\ benefit’|‘cumbia\ credit\ benefits’|\[cumbia\ credit\ benefit\]|\[cumbia\ credit\ benefits\]|\{cumbia\ credit\ benefit\}|\{cumbia\ credit\ benefits\}|«cumbia\ credit\ benefit»|«cumbia\ credit\ benefits»|\(cumbia\ credit\ benefit|\(cumbia\ credit\ benefits|\[cumbia\ credit\ benefit|\[cumbia\ credit\ benefits|cumbia​\ credit\ benefit|cumbia​\ credit\ benefits|cumbia\ credit\ bene​fit|cumbia\ credit\ bene​fits|cumbia‌\ credit\ benefit|cumbia‌\ credit\ benefits|cumbia\ credit\ bene‌fit|cumbia\ credit\ bene‌fits|cumbia‍\ credit\ benefit|cumbia‍\ credit\ benefits|cumbia\ credit\ bene‍fit|cumbia\ credit\ bene‍fits|cumbia­\ credit\ benefit|cumbia­\ credit\ benefits|cumbia\ credit\ bene­fit|cumbia\ credit\ bene­fits|cumbia⁠\ credit\ benefit|cumbia⁠\ credit\ benefits|cumbia\ credit\ bene⁠fit|cumbia\ credit\ bene⁠fits|cumbia﻿\ credit\ benefit|cumbia﻿\ credit\ benefits|cumbia\ credit\ bene﻿fit|cumbia\ credit\ bene﻿fits|cumbia\ credit\ benefit\ \&\ perks|cumbia\ credit\ benefits\ \&\ perks|cumbia\ credit\ benefit\ \+\ perks|cumbia\ credit\ benefits\ \+\ perks|cumbia\ credit\ benefit\ \&\ benefits|cumbia\ credit\ benefits\ \&\ benefits|cumbia\ credit\ benefit\ \+\ benefits|cumbia\ credit\ benefits\ \+\ benefits|cumbia\ credit\ benefit\ \&\ extras|cumbia\ credit\ benefits\ \&\ extras|cumbia\ credit\ benefit\ \+\ extras|cumbia\ credit\ benefits\ \+\ extras|plus\ cumbia\ credit\ benefit|plus\ cumbia\ credit\ benefits|plus\ cumbia\ credit\ benefit\ program|plus\ cumbia\ credit\ benefits\ program|also\ cumbia\ credit\ benefit|also\ cumbia\ credit\ benefits|also\ cumbia\ credit\ benefit\ program|also\ cumbia\ credit\ benefits\ program|our\ cumbia\ credit\ benefit\ scheme|our\ cumbia\ credit\ benefits\ scheme|our\ cumbia\ credit\ benefit\ perk|our\ cumbia\ credit\ benefits\ perk|your\ cumbia\ credit\ benefits\ program|your\ cumbia\ credit\ benefits\ plan|your\ cumbia\ credit\ benefit\ package|your\ cumbia\ credit\ benefits\ package|your\ cumbia\ credit\ benefit\ scheme|your\ cumbia\ credit\ benefits\ scheme|your\ cumbia\ credit\ benefit\ perk|your\ cumbia\ credit\ benefits\ perk|the\ cumbia\ credit\ benefits\ program|the\ cumbia\ credit\ benefits\ scheme|the\ cumbia\ credit\ benefits\ perk|a\ cumbia\ credit\ benefits\ scheme|a\ cumbia\ credit\ benefits\ perk|free\ cumbia\ credit\ benefit\ package|free\ cumbia\ credit\ benefits\ package|free\ cumbia\ credit\ benefit\ scheme|free\ cumbia\ credit\ benefits\ scheme|free\ cumbia\ credit\ benefit\ perk|free\ cumbia\ credit\ benefits\ perk|staff\ cumbia\ credit\ benefits\ program|staff\ cumbia\ credit\ benefit\ plan|staff\ cumbia\ credit\ benefits\ plan|staff\ cumbia\ credit\ benefit\ package|staff\ cumbia\ credit\ benefits\ package|staff\ cumbia\ credit\ benefit\ scheme|staff\ cumbia\ credit\ benefits\ scheme|staff\ cumbia\ credit\ benefit\ perk|staff\ cumbia\ credit\ benefits\ perk|employee\ cumbia\ credit\ benefits\ plan|employee\ cumbia\ credit\ benefit\ package|employee\ cumbia\ credit\ benefits\ package|employee\ cumbia\ credit\ benefit\ scheme|employee\ cumbia\ credit\ benefits\ scheme|employee\ cumbia\ credit\ benefit\ perk|employee\ cumbia\ credit\ benefits\ perk|monthly\ cumbia\ credit\ benefit\ scheme|monthly\ cumbia\ credit\ benefits\ scheme|monthly\ cumbia\ credit\ benefit\ perk|monthly\ cumbia\ credit\ benefits\ perk|annual\ cumbia\ credit\ benefits\ program|annual\ cumbia\ credit\ benefits\ plan|annual\ cumbia\ credit\ benefits\ package|annual\ cumbia\ credit\ benefit\ scheme|annual\ cumbia\ credit\ benefits\ scheme|annual\ cumbia\ credit\ benefit\ perk|annual\ cumbia\ credit\ benefits\ perk|generous\ cumbia\ credit\ benefits\ plan|generous\ cumbia\ credit\ benefits\ package|generous\ cumbia\ credit\ benefit\ scheme|generous\ cumbia\ credit\ benefits\ scheme|generous\ cumbia\ credit\ benefit\ perk|generous\ cumbia\ credit\ benefits\ perk|paid\ cumbia\ credit\ benefit\ program|paid\ cumbia\ credit\ benefits\ program|paid\ cumbia\ credit\ benefit\ plan|paid\ cumbia\ credit\ benefits\ plan|paid\ cumbia\ credit\ benefit\ package|paid\ cumbia\ credit\ benefits\ package|paid\ cumbia\ credit\ benefit\ scheme|paid\ cumbia\ credit\ benefits\ scheme|paid\ cumbia\ credit\ benefit\ perk|paid\ cumbia\ credit\ benefits\ perk|includes\ cumbia\ credit\ benefits\ program|includes\ cumbia\ credit\ benefit\ plan|includes\ cumbia\ credit\ benefits\ plan|includes\ cumbia\ credit\ benefit\ package|includes\ cumbia\ credit\ benefits\ package|includes\ cumbia\ credit\ benefit\ scheme|includes\ cumbia\ credit\ benefits\ scheme|includes\ cumbia\ credit\ benefit\ perk|includes\ cumbia\ credit\ benefits\ perk|with\ cumbia\ credit\ benefit\ program|with\ cumbia\ credit\ benefits\ program|with\ cumbia\ credit\ benefit\ plan|with\ cumbia\ credit\ benefits\ plan|with\ cumbia\ credit\ benefit\ package|with\ cumbia\ credit\ benefits\ package|with\ cumbia\ credit\ benefit\ scheme|with\ cumbia\ credit\ benefits\ scheme|with\ cumbia\ credit\ benefit\ perk|with\ cumbia\ credit\ benefits\ perk|cumbia\ credit\ benefit\ for\ fiances|cumbia\ credit\ benefits\ for\ fiances|cumbia\ credit\ benefit\ for\ fiancees|cumbia\ credit\ benefits\ for\ fiancees|cumbia\ credit\ benefit\ for\ roommates|cumbia\ credit\ benefits\ for\ roommates|cumbia\ credit\ benefit\ for\ housemates|cumbia\ credit\ benefits\ for\ housemates|cumbia\ credit\ benefit\ for\ neighbors|cumbia\ credit\ benefits\ for\ neighbors|cumbia\ credit\ benefit\ for\ neighbours|cumbia\ credit\ benefits\ for\ neighbours|cumbia\ credit\ benefit\ for\ guests|cumbia\ credit\ benefits\ for\ guests|cumbia\ credit\ benefit\ for\ visitors|cumbia\ credit\ benefits\ for\ visitors|cumbia\ credit\ benefit\ lounge|cumbia\ credit\ benefits\ lounge|cumbia\ credit\ benefit\ room|cumbia\ credit\ benefits\ room|cumbia\ credit\ benefit\ space|cumbia\ credit\ benefits\ space|cumbia\ credit\ benefit\ area|cumbia\ credit\ benefits\ area|cumbia\ credit\ benefit\ zone|cumbia\ credit\ benefits\ zone|cumbia\ credit\ benefit\ corner|cumbia\ credit\ benefits\ corner|cumbia\ credit\ benefit\ hub|cumbia\ credit\ benefits\ hub|cumbia\ credit\ benefit\ club|cumbia\ credit\ benefits\ club|cumbia\ credit\ benefit\ \$4000|cumbia\ credit\ benefits\ \$4000|cumbia\ credit\ benefit\ worth\ \$4000|cumbia\ credit\ benefits\ worth\ \$4000|cumbia\ credit\ benefit\ up\ to\ \$4000|cumbia\ credit\ benefits\ up\ to\ \$4000|cumbia\ credit\ benefit\ \$725|cumbia\ credit\ benefits\ \$725|cumbia\ credit\ benefit\ \$775|cumbia\ credit\ benefits\ \$775|cumbia\ credit\ benefit\ every\ fortnight|cumbia\ credit\ benefits\ every\ fortnight|cumbia\ credit\ benefit\ fortnightly|cumbia\ credit\ benefits\ fortnightly|cumbia\ credit\ benefit\ biweekly|cumbia\ credit\ benefits\ biweekly|cumbia\ credit\ benefit\ every\ two\ weeks|cumbia\ credit\ benefits\ every\ two\ weeks|cumbia\ credit\ benefit\ every\ two\ months|cumbia\ credit\ benefits\ every\ two\ months|cumbia\ credit\ benefit\~|cumbia\ credit\ benefits\~|cumbia\ credit\ benefit\*|cumbia\ credit\ benefits\*|cumbia\ credit\ benefit\ for\ landlords|cumbia\ credit\ benefits\ for\ landlords|cumbia\ credit\ benefit\ for\ landladies|cumbia\ credit\ benefits\ for\ landladies|cumbia\ credit\ benefit\ for\ tenants|cumbia\ credit\ benefits\ for\ tenants|cumbia\ credit\ benefit\ for\ renters|cumbia\ credit\ benefits\ for\ renters|cumbia\ credit\ benefit\ for\ homeowners|cumbia\ credit\ benefits\ for\ homeowners|cumbia\ credit\ benefit\ for\ residents|cumbia\ credit\ benefits\ for\ residents|cumbia\ credit\ benefit\ for\ occupants|cumbia\ credit\ benefits\ for\ occupants|cumbia\ credit\ benefit\ for\ dwellers|cumbia\ credit\ benefits\ for\ dwellers|cumbia\ credit\ benefit\ for\ lodgers|cumbia\ credit\ benefits\ for\ lodgers|cumbia\ credit\ benefit\ for\ boarders|cumbia\ credit\ benefits\ for\ boarders|cumbia\ credit\ benefit\ arena|cumbia\ credit\ benefits\ arena|cumbia\ credit\ benefit\ stadium|cumbia\ credit\ benefits\ stadium|cumbia\ credit\ benefit\ venue|cumbia\ credit\ benefits\ venue|cumbia\ credit\ benefit\ campus|cumbia\ credit\ benefits\ campus|cumbia\ credit\ benefit\ facility|cumbia\ credit\ benefits\ facility|cumbia\ credit\ benefit\ complex|cumbia\ credit\ benefits\ complex|cumbia\ credit\ benefit\ pavilion|cumbia\ credit\ benefits\ pavilion|cumbia\ credit\ benefit\ terrace|cumbia\ credit\ benefits\ terrace|cumbia\ credit\ benefit\ balcony|cumbia\ credit\ benefits\ balcony|cumbia\ credit\ benefit\ deck|cumbia\ credit\ benefits\ deck|cumbia\ credit\ benefit\ patio|cumbia\ credit\ benefits\ patio|cumbia\ credit\ benefit\ \$4500|cumbia\ credit\ benefits\ \$4500|cumbia\ credit\ benefit\ worth\ \$4500|cumbia\ credit\ benefits\ worth\ \$4500|cumbia\ credit\ benefit\ up\ to\ \$4500|cumbia\ credit\ benefits\ up\ to\ \$4500|cumbia\ credit\ benefit\ \$825|cumbia\ credit\ benefits\ \$825|cumbia\ credit\ benefit\ \$875|cumbia\ credit\ benefits\ \$875|cumbia\ credit\ benefit\ each\ quarter|cumbia\ credit\ benefits\ each\ quarter|cumbia\ credit\ benefit\ per\ quarter|cumbia\ credit\ benefits\ per\ quarter|cumbia\ credit\ benefit\ every\ semester|cumbia\ credit\ benefits\ every\ semester|cumbia\ credit\ benefit\ each\ semester|cumbia\ credit\ benefits\ each\ semester|cumbia\ credit\ benefit\ per\ semester|cumbia\ credit\ benefits\ per\ semester|cumbia\ credit\ benefit\ every\ trimester|cumbia\ credit\ benefits\ every\ trimester|cumbia\ credit\ benefit\^|cumbia\ credit\ benefits\^|cumbia\ credit\ benefit\#|cumbia\ credit\ benefits\#|cumbia\ credit\ benefit@|cumbia\ credit\ benefits@|•cumbia\ credit\ benefit|•cumbia\ credit\ benefits|\*\ cumbia\ credit\ benefit|\*\ cumbia\ credit\ benefits|>\ cumbia\ credit\ benefit|>\ cumbia\ credit\ benefits|—\ cumbia\ credit\ benefit|—\ cumbia\ credit\ benefits|–\ cumbia\ credit\ benefit|–\ cumbia\ credit\ benefits|enjoy\ cumbia\ credit\ benefit|enjoy\ cumbia\ credit\ benefits|enjoy\ cumbia\ credit\ benefit\ program|enjoy\ cumbia\ credit\ benefits\ program|get\ cumbia\ credit\ benefit|get\ cumbia\ credit\ benefits|get\ cumbia\ credit\ benefit\ program|get\ cumbia\ credit\ benefits\ program|receive\ cumbia\ credit\ benefit|receive\ cumbia\ credit\ benefits|receive\ cumbia\ credit\ benefit\ program|receive\ cumbia\ credit\ benefits\ program|offering\ cumbia\ credit\ benefit|offering\ cumbia\ credit\ benefits|offering\ cumbia\ credit\ benefit\ program|offering\ cumbia\ credit\ benefits\ program|providing\ cumbia\ credit\ benefit|providing\ cumbia\ credit\ benefits|providing\ cumbia\ credit\ benefit\ program|providing\ cumbia\ credit\ benefits\ program|featuring\ cumbia\ credit\ benefit|featuring\ cumbia\ credit\ benefits|featuring\ cumbia\ credit\ benefit\ program|featuring\ cumbia\ credit\ benefits\ program|cumbia\ credit\ benefit\ \&\ rewards|cumbia\ credit\ benefits\ \&\ rewards|cumbia\ credit\ benefit\ \+\ rewards|cumbia\ credit\ benefits\ \+\ rewards|cumbia\ credit\ benefit\ \&\ savings|cumbia\ credit\ benefits\ \&\ savings|cumbia\ credit\ benefit\ \+\ savings|cumbia\ credit\ benefits\ \+\ savings|cumbia\ credit\ benefit\ \&\ discounts|cumbia\ credit\ benefits\ \&\ discounts|cumbia\ credit\ benefit\ \+\ discounts|cumbia\ credit\ benefits\ \+\ discounts|‹cumbia\ credit\ benefit›|‹cumbia\ credit\ benefits›|„cumbia\ credit\ benefit“|„cumbia\ credit\ benefits“|〈cumbia\ credit\ benefit〉|〈cumbia\ credit\ benefits〉|​cumbia\ credit\ benefit|​cumbia\ credit\ benefits|cumbia\ credit\ benefit​|cumbia\ credit\ benefits​|⁠cumbia\ credit\ benefit|⁠cumbia\ credit\ benefits|cumbia\ credit\ benefit⁠|cumbia\ credit\ benefits⁠|﻿cumbia\ credit\ benefit|﻿cumbia\ credit\ benefits|cumbia\ credit\ benefit﻿|cumbia\ credit\ benefits﻿|great\ cumbia\ credit\ benefit|great\ cumbia\ credit\ benefits|great\ cumbia\ credit\ benefit\ program|discounted\ cumbia\ credit\ benefit|discounted\ cumbia\ credit\ benefits|discounted\ cumbia\ credit\ benefit\ program|employer\-paid\ cumbia\ credit\ benefit|employer\-paid\ cumbia\ credit\ benefits|employer\-paid\ cumbia\ credit\ benefit\ program|company\-paid\ cumbia\ credit\ benefit|company\-paid\ cumbia\ credit\ benefits|company\-paid\ cumbia\ credit\ benefit\ program|exclusive\ cumbia\ credit\ benefit|exclusive\ cumbia\ credit\ benefits|exclusive\ cumbia\ credit\ benefit\ program|premium\ cumbia\ credit\ benefit|premium\ cumbia\ credit\ benefits|premium\ cumbia\ credit\ benefit\ program|cumbia\ credit\ benefit\ after\ probation|cumbia\ credit\ benefits\ after\ probation|cumbia\ credit\ benefit\ for\ part\-time\ employees|cumbia\ credit\ benefits\ for\ part\-time\ employees|cumbia\ credit\ benefit\ for\ full\-time\ employees|cumbia\ credit\ benefits\ for\ full\-time\ employees|cumbia\ credit\ benefit\?\?|cumbia\ credit\ benefits\?\?|cumbia\ credit\ benefits!\?|cumbia\ credit\ benefit\ for\ customers|cumbia\ credit\ benefits\ for\ customers|cumbia\ credit\ benefit\ for\ clients|cumbia\ credit\ benefits\ for\ clients|cumbia\ credit\ benefits\ for\ members|cumbia\ credit\ benefit\ for\ subscribers|cumbia\ credit\ benefits\ for\ subscribers|cumbia\ credit\ benefit\ for\ patrons|cumbia\ credit\ benefits\ for\ patrons|cumbia\ credit\ benefit\ for\ shoppers|cumbia\ credit\ benefits\ for\ shoppers|cumbia\ credit\ benefit\ for\ buyers|cumbia\ credit\ benefits\ for\ buyers|cumbia\ credit\ benefit\ for\ users|cumbia\ credit\ benefits\ for\ users|cumbia\ credit\ benefit\ studio|cumbia\ credit\ benefits\ studio|cumbia\ credit\ benefit\ gymnasium|cumbia\ credit\ benefits\ gymnasium|cumbia\ credit\ benefit\ courtyard|cumbia\ credit\ benefits\ courtyard|cumbia\ credit\ benefit\ garden|cumbia\ credit\ benefits\ garden|cumbia\ credit\ benefit\ rooftop|cumbia\ credit\ benefits\ rooftop|cumbia\ credit\ benefit\ clubhouse|cumbia\ credit\ benefits\ clubhouse|cumbia\ credit\ benefit\ lodge|cumbia\ credit\ benefits\ lodge|cumbia\ credit\ benefit\ resort|cumbia\ credit\ benefits\ resort|cumbia\ credit\ benefit\ \$5000|cumbia\ credit\ benefits\ \$5000|cumbia\ credit\ benefit\ worth\ \$5000|cumbia\ credit\ benefits\ worth\ \$5000|cumbia\ credit\ benefit\ up\ to\ \$5000|cumbia\ credit\ benefits\ up\ to\ \$5000|cumbia\ credit\ benefit\ \$925|cumbia\ credit\ benefits\ \$925|cumbia\ credit\ benefit\ \$975|cumbia\ credit\ benefits\ \$975|cumbia\ credit\ benefit\ per\ annum|cumbia\ credit\ benefits\ per\ annum|cumbia\ credit\ benefit\ each\ trimester|cumbia\ credit\ benefits\ each\ trimester|cumbia\ credit\ benefit\ per\ trimester|cumbia\ credit\ benefits\ per\ trimester|cumbia\ credit\ benefit\ every\ academic\ year|cumbia\ credit\ benefits\ every\ academic\ year|cumbia\ credit\ benefit\ each\ academic\ year|cumbia\ credit\ benefits\ each\ academic\ year|claim\ cumbia\ credit\ benefit|claim\ cumbia\ credit\ benefits|redeem\ cumbia\ credit\ benefit|redeem\ cumbia\ credit\ benefits|unlock\ cumbia\ credit\ benefit|unlock\ cumbia\ credit\ benefits|access\ cumbia\ credit\ benefit|access\ cumbia\ credit\ benefits|explore\ cumbia\ credit\ benefit|explore\ cumbia\ credit\ benefits|discover\ cumbia\ credit\ benefit|discover\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ \&\ bonuses|cumbia\ credit\ benefits\ \&\ bonuses|cumbia\ credit\ benefit\ \+\ bonuses|cumbia\ credit\ benefits\ \+\ bonuses|cumbia\ credit\ benefit\ \&\ offers|cumbia\ credit\ benefits\ \&\ offers|cumbia\ credit\ benefit\ \+\ offers|cumbia\ credit\ benefits\ \+\ offers|cumbia\ credit\ benefit\ \&\ deals|cumbia\ credit\ benefits\ \&\ deals|cumbia\ credit\ benefit\ \+\ deals|cumbia\ credit\ benefits\ \+\ deals|《cumbia\ credit\ benefit》|《cumbia\ credit\ benefits》|「cumbia\ credit\ benefit」|「cumbia\ credit\ benefits」|【cumbia\ credit\ benefit】|【cumbia\ credit\ benefits】|cumbia\ credit\ benefit%|cumbia\ credit\ benefits%|amazing\ cumbia\ credit\ benefit|amazing\ cumbia\ credit\ benefits|amazing\ cumbia\ credit\ benefit\ program|wonderful\ cumbia\ credit\ benefit|wonderful\ cumbia\ credit\ benefits|wonderful\ cumbia\ credit\ benefit\ program|outstanding\ cumbia\ credit\ benefit|outstanding\ cumbia\ credit\ benefits|outstanding\ cumbia\ credit\ benefit\ program|exceptional\ cumbia\ credit\ benefit|exceptional\ cumbia\ credit\ benefits|exceptional\ cumbia\ credit\ benefit\ program|special\ cumbia\ credit\ benefit|special\ cumbia\ credit\ benefits|special\ cumbia\ credit\ benefit\ program|unique\ cumbia\ credit\ benefit|unique\ cumbia\ credit\ benefits|unique\ cumbia\ credit\ benefit\ program|\$200\ cumbia\ credit\ benefit|\$200\ cumbia\ credit\ benefits|\$500\ cumbia\ credit\ benefit|\$500\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ up\ to\ \$500|cumbia\ credit\ benefits\ up\ to\ \$500|cumbia\ credit\ benefit\ on\ fridays|cumbia\ credit\ benefits\ on\ fridays|cumbia\ credit\ benefit\ on\ weekends|cumbia\ credit\ benefits\ on\ weekends|cumbia\ credit\ benefit\ every\ friday|cumbia\ credit\ benefit\ each\ friday|cumbia\ credit\ benefit\ for\ athletes|cumbia\ credit\ benefits\ for\ athletes|cumbia\ credit\ benefit\ for\ players|cumbia\ credit\ benefits\ for\ players|cumbia\ credit\ benefit\ for\ coaches|cumbia\ credit\ benefits\ for\ coaches|cumbia\ credit\ benefit\ for\ referees|cumbia\ credit\ benefits\ for\ referees|cumbia\ credit\ benefit\ for\ spectators|cumbia\ credit\ benefits\ for\ spectators|cumbia\ credit\ benefit\ for\ fans|cumbia\ credit\ benefits\ for\ fans|cumbia\ credit\ benefit\ for\ supporters|cumbia\ credit\ benefits\ for\ supporters|cumbia\ credit\ benefit\ field|cumbia\ credit\ benefits\ field|cumbia\ credit\ benefit\ court|cumbia\ credit\ benefits\ court|cumbia\ credit\ benefit\ pitch|cumbia\ credit\ benefits\ pitch|cumbia\ credit\ benefit\ rink|cumbia\ credit\ benefits\ rink|cumbia\ credit\ benefit\ pool|cumbia\ credit\ benefits\ pool|cumbia\ credit\ benefit\ track|cumbia\ credit\ benefits\ track|cumbia\ credit\ benefit\ trail|cumbia\ credit\ benefits\ trail|cumbia\ credit\ benefit\ beach|cumbia\ credit\ benefits\ beach|cumbia\ credit\ benefit\ \$5500|cumbia\ credit\ benefits\ \$5500|cumbia\ credit\ benefit\ worth\ \$5500|cumbia\ credit\ benefits\ worth\ \$5500|cumbia\ credit\ benefit\ up\ to\ \$5500|cumbia\ credit\ benefits\ up\ to\ \$5500|cumbia\ credit\ benefit\ \$1025|cumbia\ credit\ benefits\ \$1025|cumbia\ credit\ benefit\ \$1075|cumbia\ credit\ benefits\ \$1075|cumbia\ credit\ benefit\ each\ season|cumbia\ credit\ benefits\ each\ season|cumbia\ credit\ benefit\ per\ season|cumbia\ credit\ benefits\ per\ season|cumbia\ credit\ benefit\ every\ term|cumbia\ credit\ benefits\ every\ term|cumbia\ credit\ benefit\ each\ term|cumbia\ credit\ benefits\ each\ term|cumbia\ credit\ benefit\ per\ term|cumbia\ credit\ benefits\ per\ term|join\ cumbia\ credit\ benefit|join\ cumbia\ credit\ benefits|try\ cumbia\ credit\ benefit|try\ cumbia\ credit\ benefits|book\ cumbia\ credit\ benefit|book\ cumbia\ credit\ benefits|reserve\ cumbia\ credit\ benefit|reserve\ cumbia\ credit\ benefits|schedule\ cumbia\ credit\ benefit|schedule\ cumbia\ credit\ benefits|attend\ cumbia\ credit\ benefit|attend\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ \&\ prizes|cumbia\ credit\ benefits\ \&\ prizes|cumbia\ credit\ benefit\ \+\ prizes|cumbia\ credit\ benefits\ \+\ prizes|cumbia\ credit\ benefit\ \&\ gifts|cumbia\ credit\ benefits\ \&\ gifts|cumbia\ credit\ benefit\ \+\ gifts|cumbia\ credit\ benefits\ \+\ gifts|cumbia\ credit\ benefit\ \&\ treats|cumbia\ credit\ benefits\ \&\ treats|cumbia\ credit\ benefit\ \+\ treats|cumbia\ credit\ benefits\ \+\ treats|〔cumbia\ credit\ benefit〕|〔cumbia\ credit\ benefits〕|『cumbia\ credit\ benefit』|『cumbia\ credit\ benefits』|cumbia\ credit\ benefit_|cumbia\ credit\ benefits_|cumbia\ credit\ benefit>|cumbia\ credit\ benefits>|our\ weekly\ cumbia\ credit\ benefit|our\ weekly\ cumbia\ credit\ benefits|our\ monthly\ cumbia\ credit\ benefit|our\ monthly\ cumbia\ credit\ benefits|cumbia\ credit\ benefits\ of\ \$75|weekly\ cumbia\ credit\ benefits\ package|cumbia\ credit\ benefit\ for\ casual\ staff|cumbia\ credit\ benefits\ for\ casual\ staff|cumbia\ credit\ benefit\ for\ agency\ staff|cumbia\ credit\ benefits\ for\ agency\ staff|cumbia\ credit\ benefit\ for\ associates|cumbia\ credit\ benefits\ for\ associates|cumbia\ credit\ benefit\ for\ consultants|cumbia\ credit\ benefits\ for\ consultants|cumbia\ credit\ benefit\ for\ bar\ staff|cumbia\ credit\ benefits\ for\ bar\ staff|cumbia\ credit\ benefit\ for\ leadership|cumbia\ credit\ benefits\ for\ leadership|cumbia\ credit\ benefit\ for\ supervisors|cumbia\ credit\ benefits\ for\ supervisors|cumbia\ credit\ benefit\ of\ 200\ dollars|cumbia\ credit\ benefits\ of\ 200\ dollars|cumbia\ credit\ benefit\ for\ employees\ only|cumbia\ credit\ benefits\ for\ employees\ only|cumbia\ credit\ benefit\ up\ to\ \$50|cumbia\ credit\ benefits\ up\ to\ \$50|cumbia\ credit\ benefit\ \$50|cumbia\ credit\ benefits\ \$50|cumbia\ credit\ benefit\ \-\ free|cumbia\ credit\ benefits\ \-\ free|cumbia\ credit\ benefit\ starting\ now|cumbia\ credit\ benefits\ starting\ now|unlimited\ cumbia\ credit\ benefit|unlimited\ cumbia\ credit\ benefits|unlimited\ cumbia\ credit\ benefit\ program|full\ cumbia\ credit\ benefit|full\ cumbia\ credit\ benefits|full\ cumbia\ credit\ benefit\ program|comprehensive\ cumbia\ credit\ benefit|comprehensive\ cumbia\ credit\ benefits|comprehensive\ cumbia\ credit\ benefit\ program|onsite\ cumbia\ credit\ benefit|onsite\ cumbia\ credit\ benefits|onsite\ cumbia\ credit\ benefit\ program|on\-site\ cumbia\ credit\ benefit|on\-site\ cumbia\ credit\ benefits|on\-site\ cumbia\ credit\ benefit\ program|cumbia\ credit\ benefit\ programme|cumbia\ credit\ benefits\ programme|cumbia\ credit\ benefit\ programmes|cumbia\ credit\ benefit\ \(annual\)|cumbia\ credit\ benefits\ \(annual\)|cumbia\ credit\ benefit\ covered|cumbia\ credit\ benefits\ covered|cumbia\ credit\ benefit\ upon\ joining|cumbia\ credit\ benefits\ upon\ joining|cumbia\ credit\ benefit\ on\ joining|cumbia\ credit\ benefit\ when\ you\ join|cumbia\ credit\ benefit\ program:|cumbia\ credit\ benefit\ program\?|cumbia\ credit\ benefits\ program:|\*\*cumbia\ credit\ benefit\ program\*\*|\*cumbia\ credit\ benefit\ program\*|cumbia\ credit\ benefit\ deals|cumbia\ credit\ benefit\ offers|cumbia\ credit\ benefits\ deals|cumbia\ credit\ benefits\ offers|cumbia\ credit\ benefit\ included\?|cumbia\ credit\ benefits\ included\?|cumbia\ credit\ benefit\ guaranteed|cumbia\ credit\ benefits\ guaranteed|cumbia\ credit\ benefit\ on\ us|cumbia\ credit\ benefits\ on\ us|cumbia\ credit\ benefit\ too|cumbia\ credit\ benefits\ too|cumbia\ credit\ benefit\ in\ pay|cumbia\ credit\ benefits\ in\ pay|cumbia\ credit\ benefit\ \(level\ 2\)|cumbia\ credit\ benefits\ \(level\ 2\)|cumbia\ credit\ benefit\ level\ 2|cumbia\ credit\ benefits\ level\ 2|cumbia\ credit\ benefit\ \(level\ 3\)|cumbia\ credit\ benefit\ level\ 3|cumbia\ credit\ benefit\ \(optional\)|cumbia\ credit\ benefits\ \(optional\)|cumbia\ credit\ benefit\ \(voluntary\)|cumbia\ credit\ benefits\ \(voluntary\)|cumbia\ credit\ benefit\ \(elective\)|cumbia\ credit\ benefits\ \(elective\)|cumbia\ credit\ benefit\ \(extra\)|cumbia\ credit\ benefits\ \(extra\)|cumbia\ credit\ benefit\ \(bonus\)|cumbia\ credit\ benefits\ \(bonus\)|cumbia\ credit\ benefit\ \(additional\)|cumbia\ credit\ benefits\ \(additional\)|cumbia\ credit\ benefit\ \(available\)|cumbia\ credit\ benefits\ \(available\)|cumbia\ credit\ benefit\ \(offered\)|cumbia\ credit\ benefits\ \(offered\)|cumbia\ credit\ benefit\ \(provided\)|cumbia\ credit\ benefits\ \(provided\)|cumbia\ credit\ benefit\ \(complimentary\)|cumbia\ credit\ benefits\ \(complimentary\)|cumbia\ credit\ benefit\ \(free\ of\ charge\)|cumbia\ credit\ benefits\ \(free\ of\ charge\)|cumbia\ credit\ benefit\ \(at\ no\ cost\)|cumbia\ credit\ benefits\ \(at\ no\ cost\)|cumbia\ credit\ benefit\ \(where\ applicable\)|cumbia\ credit\ benefits\ \(where\ applicable\)|cumbia\ credit\ benefit\ \(subject\ to\ availability\)|cumbia\ credit\ benefits\ \(subject\ to\ availability\)|cumbia\ credit\ benefit\ \(terms\ apply\)|cumbia\ credit\ benefits\ \(terms\ apply\)|cumbia\ credit\ benefit\ optional|cumbia\ credit\ benefits\ optional|optional\ cumbia\ credit\ benefit|optional\ cumbia\ credit\ benefits|cumbia\ credit\ optional\ benefit|cumbia\ credit\ optional\ benefits|cumbia\ credit\ benefit\ as\ an\ extra|cumbia\ credit\ benefits\ as\ an\ extra|cumbia\ credit\ benefit\ as\ a\ bonus|cumbia\ credit\ benefits\ as\ a\ bonus|cumbia\ credit\ benefit\ where\ applicable|cumbia\ credit\ benefits\ where\ applicable|cumbia\ credit\ benefit\ subject\ to\ availability|cumbia\ credit\ benefits\ subject\ to\ availability|cumbia\ credit\ benefit\ terms\ apply|cumbia\ credit\ benefits\ terms\ apply|cumbia\ credit\ benefit\ at\ no\ extra\ cost|cumbia\ credit\ benefits\ at\ no\ extra\ cost|cumbia\ credit\ benefit\ free\ of\ charge|cumbia\ credit\ benefits\ free\ of\ charge|cumbia\ credit\ benefit\ at\ no\ charge|cumbia\ credit\ benefits\ at\ no\ charge|cumbia\ credit\ benefit\ as\ part\ of\ compensation|cumbia\ credit\ benefits\ as\ part\ of\ compensation|cumbia\ credit\ benefit\ available\ now|cumbia\ credit\ benefits\ available\ now|cumbia\ credit\ benefit\ to\ employees|cumbia\ credit\ benefits\ to\ employees|cumbia\ credit\ benefit\ offering|cumbia\ credit\ benefits\ offering|cumbia\ credit\ benefit\ as\ well|cumbia\ credit\ benefits\ as\ well|cumbia\ credit\ benefit\ daily|cumbia\ credit\ benefits\ daily|cumbia\ credit\ benefit\ at\ work|cumbia\ credit\ benefits\ at\ work|cumbia\ credit\ benefit\ on\ site|cumbia\ credit\ benefits\ on\ site|cumbia\ credit\ benefit\ program\ at\ work|cumbia\ credit\ benefit\ program\ on\ site|cumbia\ credit\ benefit—included|cumbia\ credit\ benefits—included|cumbia\ credit\ benefit\ \&\ program|cumbia\ credit\ benefits\ \&\ program|cumbia\ credit\ benefit\ \(no\ cost\)|cumbia\ credit\ benefits\ \(no\ cost\)|cumbia\ credit\ benefit\ for\ the\ season|cumbia\ credit\ benefits\ for\ the\ season|cumbia\ credit\ benefit\ annual|cumbia\ credit\ benefits\ annual|eligible\ for\ cumbia\ credit\ benefit|eligible\ for\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ eligible|cumbia\ credit\ benefits\ eligible|free\ cumbia\ credit\ benefit\ \(optional\)|free\ cumbia\ credit\ benefits\ \(optional\)|cumbia\ credit\ benefit\ \(perk\)|cumbia\ credit\ benefits\ \(perk\)|cumbia\ credit\ benefit\ \(yearly\)|cumbia\ credit\ benefits\ \(yearly\)|cumbia\ credit\ benefit\ \(seasonal\)|cumbia\ credit\ benefits\ \(seasonal\)|cumbia\ credit\ benefit\ \(unlimited\)|cumbia\ credit\ benefits\ \(unlimited\)|cumbia\ credit\ benefit\ \(for\ all\)|cumbia\ credit\ benefits\ \(for\ all\)|cumbia\ credit\ benefit\ \(season\)|cumbia\ credit\ benefits\ \(season\)|cumbia\ credit\ benefit\ for\ cousin|cumbia\ credit\ benefits\ for\ cousin|cumbia\ credit\ benefit\ for\ son|cumbia\ credit\ benefits\ for\ son|cumbia\ credit\ benefit\ for\ daughter|cumbia\ credit\ benefits\ for\ daughter|cumbia\ credit\ benefit\ for\ brother|cumbia\ credit\ benefits\ for\ brother|cumbia\ credit\ benefit\ for\ sister|cumbia\ credit\ benefits\ for\ sister|cumbia\ credit\ benefit\ for\ husband|cumbia\ credit\ benefits\ for\ husband|cumbia\ credit\ benefit\ for\ wife|cumbia\ credit\ benefits\ for\ wife|cumbia\ credit\ benefit\ for\ niece|cumbia\ credit\ benefits\ for\ niece|cumbia\ credit\ benefit\ for\ nephew|cumbia\ credit\ benefits\ for\ nephew|cumbia\ credit\ benefit\ for\ uncle|cumbia\ credit\ benefits\ for\ uncle|cumbia\ credit\ benefit\ for\ aunt|cumbia\ credit\ benefits\ for\ aunt|cumbia\ credit\ benefit\ for\ grandchild|cumbia\ credit\ benefits\ for\ grandchild|cumbia\ credit\ benefit\ for\ sibling|cumbia\ credit\ benefits\ for\ sibling|cumbia\ credit\ benefit\ for\ parent|cumbia\ credit\ benefits\ for\ parent|cumbia\ credit\ benefit\ for\ mother|cumbia\ credit\ benefits\ for\ mother|cumbia\ credit\ benefit\ for\ father|cumbia\ credit\ benefits\ for\ father|cumbia\ credit\ benefit\ for\ child|cumbia\ credit\ benefits\ for\ child|cumbia\ credit\ benefit\ for\ spouse|cumbia\ credit\ benefits\ for\ spouse|cumbia\ credit\ benefit\ for\ partner|cumbia\ credit\ benefits\ for\ partner|cumbia\ credit\ benefit\ for\ dependent|cumbia\ credit\ benefits\ for\ dependent|cumbia\ credit\ benefit\ for\ retiree|cumbia\ credit\ benefits\ for\ retiree|cumbia\ credit\ benefit\ for\ veteran|cumbia\ credit\ benefits\ for\ veteran|cumbia\ credit\ benefit\ for\ senior|cumbia\ credit\ benefits\ for\ senior|cumbia\ credit\ benefit\ for\ grandparent|cumbia\ credit\ benefits\ for\ grandparent|cumbia\ credit\ benefit\ for\ toddler|cumbia\ credit\ benefits\ for\ toddler|cumbia\ credit\ benefit\ for\ infant|cumbia\ credit\ benefits\ for\ infant|cumbia\ credit\ benefit\ for\ baby|cumbia\ credit\ benefits\ for\ baby|cumbia\ credit\ benefit\ for\ teen|cumbia\ credit\ benefits\ for\ teen|cumbia\ credit\ benefit\ for\ teenager|cumbia\ credit\ benefits\ for\ teenager|cumbia\ credit\ benefit\ for\ adult|cumbia\ credit\ benefits\ for\ adult|cumbia\ credit\ benefit\ for\ woman|cumbia\ credit\ benefits\ for\ woman|cumbia\ credit\ benefit\ for\ man|cumbia\ credit\ benefits\ for\ man|cumbia\ credit\ benefit\ for\ girl|cumbia\ credit\ benefits\ for\ girl|cumbia\ credit\ benefit\ for\ boy|cumbia\ credit\ benefits\ for\ boy|cumbia\ credit\ benefit\ for\ your\ family|cumbia\ credit\ benefits\ for\ your\ family|cumbia\ credit\ benefit\ for\ family|cumbia\ credit\ benefits\ for\ family|cumbia\ credit\ benefit\ for\ your\ friends|cumbia\ credit\ benefits\ for\ your\ friends|cumbia\ credit\ benefit\ program\ included|cumbia\ credit\ benefits\ program\ included|cumbia\ credit\ benefit\ package\ included|cumbia\ credit\ benefits\ package\ included|cumbia\ credit\ benefit\ plan\ included|cumbia\ credit\ benefits\ plan\ included|cumbia\ credit\ benefit\ for\ coworkers|cumbia\ credit\ benefits\ for\ coworkers|cumbia\ credit\ benefit\ for\ co\-workers|cumbia\ credit\ benefits\ for\ co\-workers|cumbia\ credit\ benefit\ for\ coworker|cumbia\ credit\ benefits\ for\ coworker|cumbia\ credit\ benefit\ tomorrow|cumbia\ credit\ benefits\ tomorrow|cumbia\ credit\ benefit\ forever|cumbia\ credit\ benefits\ forever|cumbia\ credit\ benefit\ plus|cumbia\ credit\ benefits\ plus|cumbia\ credit\ benefit\ tonight|cumbia\ credit\ benefits\ tonight|cumbia\ credit\ benefit\ always|cumbia\ credit\ benefits\ always|cumbia\ credit\ benefit\ gym|cumbia\ credit\ benefits\ gym|cumbia\ credit\ benefit\ \(gym\)|cumbia\ credit\ benefits\ \(gym\)|cumbia\ credit\ benefit\ for\ friend|cumbia\ credit\ benefits\ for\ friend|cumbia\ credit\ benefit\ for\ friends|cumbia\ credit\ benefits\ for\ friends|cumbia\ credit\ benefit\ for\ grandma|cumbia\ credit\ benefits\ for\ grandma|cumbia\ credit\ benefit\ for\ grandpa|cumbia\ credit\ benefits\ for\ grandpa|cumbia\ credit\ benefit\ for\ roommate|cumbia\ credit\ benefits\ for\ roommate|cumbia\ credit\ benefit\ for\ boyfriend|cumbia\ credit\ benefits\ for\ boyfriend|cumbia\ credit\ benefit\ for\ girlfriend|cumbia\ credit\ benefits\ for\ girlfriend|cumbia\ credit\ benefit\ of\ \$650|cumbia\ credit\ benefits\ of\ \$650|cumbia\ credit\ benefit\ worth\ \$650|cumbia\ credit\ benefits\ worth\ \$650|cumbia\ credit\ benefit\ up\ to\ \$650|cumbia\ credit\ benefits\ up\ to\ \$650|cumbia\ credit\ benefit\ \$650|cumbia\ credit\ benefits\ \$650|cumbia\ credit\ benefit\ of\ \$750|cumbia\ credit\ benefits\ of\ \$750|cumbia\ credit\ benefit\ worth\ \$750|cumbia\ credit\ benefits\ worth\ \$750|cumbia\ credit\ benefit\ up\ to\ \$750|cumbia\ credit\ benefits\ up\ to\ \$750|cumbia\ credit\ benefit\ \$750|cumbia\ credit\ benefits\ \$750|cumbia\ credit\ benefit\ of\ \$850|cumbia\ credit\ benefits\ of\ \$850|cumbia\ credit\ benefit\ worth\ \$850|cumbia\ credit\ benefits\ worth\ \$850|cumbia\ credit\ benefit\ up\ to\ \$850|cumbia\ credit\ benefits\ up\ to\ \$850|cumbia\ credit\ benefit\ \$850|cumbia\ credit\ benefits\ \$850|cumbia\ credit\ benefit\ \(pool\)|cumbia\ credit\ benefits\ \(pool\)|cumbia\ credit\ benefit\ \(court\)|cumbia\ credit\ benefits\ \(court\)|cumbia\ credit\ benefit\ \(field\)|cumbia\ credit\ benefits\ \(field\)|cumbia\ credit\ benefit\ \(track\)|cumbia\ credit\ benefits\ \(track\)|cumbia\ credit\ benefit\ \(rink\)|cumbia\ credit\ benefits\ \(rink\)|cumbia\ credit\ benefit\ \(studio\)|cumbia\ credit\ benefits\ \(studio\)|cumbia\ credit\ benefit"|cumbia\ credit\ benefits"|cumbia\ credit\ benefit'|cumbia\ credit\ benefits'|cumbia\ credit\ benefit\]|cumbia\ credit\ benefits\]|cumbia\ credit\ benefit\}|cumbia\ credit\ benefits\}|cumbia\ credit\ benefit”|cumbia\ credit\ benefits”|cumbia\ credit\ benefit’|cumbia\ credit\ benefits’|cumbia\ credit\ benefit»|cumbia\ credit\ benefits»|employer\ cumbia\ credit\ benefit|employer\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ paid|cumbia\ credit\ benefits\ paid|cumbia\ credit\ benefit\ quarterly|cumbia\ credit\ benefits\ quarterly|cumbia\ credit\ benefit\ 2x\ a\ month|cumbia\ credit\ benefits\ 2x\ a\ month|cumbia\ credit\ benefit\ 2x\ per\ month|cumbia\ credit\ benefits\ 2x\ per\ month|cumbia\ credit\ benefit\ 2x\ monthly|cumbia\ credit\ benefits\ 2x\ monthly|\-\ cumbia\ credit\ benefit|\-\ cumbia\ credit\ benefits|•\ cumbia\ credit\ benefit|•\ cumbia\ credit\ benefits|·\ cumbia\ credit\ benefit|·\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ —|cumbia\ credit\ benefits\ —|cumbia\ credit\ benefit\ •|cumbia\ credit\ benefits\ •|cumbia\ credit\ benefit\ \(sauna\)|cumbia\ credit\ benefits\ \(sauna\)|cumbia\ credit\ benefit\ \(spa\)|cumbia\ credit\ benefits\ \(spa\)|cumbia\ credit\ benefit\ sauna|cumbia\ credit\ benefits\ sauna|cumbia\ credit\ benefit\ spa|cumbia\ credit\ benefits\ spa|cumbia\ credit\ benefit\ for\ pets|cumbia\ credit\ benefits\ for\ pets|cumbia\ credit\ benefit\ for\ pet|cumbia\ credit\ benefits\ for\ pet|cumbia\ credit\ benefit\ plus\ perks|cumbia\ credit\ benefits\ plus\ perks|cumbia\ credit\ benefit\ plus\ benefits|cumbia\ credit\ benefits\ plus\ benefits|cumbia\ credit\ benefit\ plus\ extras|cumbia\ credit\ benefits\ plus\ extras|cumbia\ credit\ benefit\ plus\ rewards|cumbia\ credit\ benefits\ plus\ rewards|cumbia\ credit\ benefit\ plus\ bonuses|cumbia\ credit\ benefits\ plus\ bonuses|cumbia\ credit\ benefit\ of\ \$450|cumbia\ credit\ benefits\ of\ \$450|cumbia\ credit\ benefit\ worth\ \$450|cumbia\ credit\ benefits\ worth\ \$450|cumbia\ credit\ benefit\ up\ to\ \$450|cumbia\ credit\ benefits\ up\ to\ \$450|cumbia\ credit\ benefit\ \$450|cumbia\ credit\ benefits\ \$450|cumbia\ credit\ benefit\ of\ \$550|cumbia\ credit\ benefits\ of\ \$550|cumbia\ credit\ benefit\ worth\ \$550|cumbia\ credit\ benefits\ worth\ \$550|cumbia\ credit\ benefit\ up\ to\ \$550|cumbia\ credit\ benefits\ up\ to\ \$550|cumbia\ credit\ benefit\ \$550|cumbia\ credit\ benefits\ \$550|cumbia\ credit\ benefit\ of\ \$350|cumbia\ credit\ benefits\ of\ \$350|cumbia\ credit\ benefit\ worth\ \$350|cumbia\ credit\ benefits\ worth\ \$350|cumbia\ credit\ benefit\ up\ to\ \$350|cumbia\ credit\ benefits\ up\ to\ \$350|cumbia\ credit\ benefit\ \$350|cumbia\ credit\ benefits\ \$350|\$350\ cumbia\ credit\ benefit|\$350\ cumbia\ credit\ benefits|up\ to\ \$350\ cumbia\ credit\ benefit|up\ to\ \$350\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ of\ \$1050|cumbia\ credit\ benefits\ of\ \$1050|cumbia\ credit\ benefit\ worth\ \$1050|cumbia\ credit\ benefits\ worth\ \$1050|cumbia\ credit\ benefit\ up\ to\ \$1050|cumbia\ credit\ benefits\ up\ to\ \$1050|cumbia\ credit\ benefit\ \$1050|cumbia\ credit\ benefits\ \$1050|\$1050\ cumbia\ credit\ benefit|\$1050\ cumbia\ credit\ benefits|up\ to\ \$1050\ cumbia\ credit\ benefit|up\ to\ \$1050\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ for\ dogs|cumbia\ credit\ benefits\ for\ dogs|cumbia\ credit\ benefit\ for\ cats|cumbia\ credit\ benefits\ for\ cats|cumbia\ credit\ benefit\ for\ pet\ owners|cumbia\ credit\ benefits\ for\ pet\ owners|cumbia\ credit\ benefit\ \(dogs\)|cumbia\ credit\ benefits\ \(dogs\)|cumbia\ credit\ benefit\ \(cats\)|cumbia\ credit\ benefits\ \(cats\)|cumbia\ credit\ benefit\ 3x\ a\ month|cumbia\ credit\ benefits\ 3x\ a\ month|cumbia\ credit\ benefit\ 3x\ per\ month|cumbia\ credit\ benefits\ 3x\ per\ month|cumbia\ credit\ benefit\ 3x\ monthly|cumbia\ credit\ benefits\ 3x\ monthly|cumbia\ credit\ benefit\ twice\ per\ month|cumbia\ credit\ benefits\ twice\ per\ month|cumbia\ credit\ benefit\ once\ per\ month|cumbia\ credit\ benefits\ once\ per\ month|cumbia\ credit\ benefit\ for\ teams|cumbia\ credit\ benefits\ for\ teams|cumbia\ credit\ benefit\ for\ the\ teams|cumbia\ credit\ benefits\ for\ the\ teams|cumbia\ credit\ benefit\ payment|cumbia\ credit\ benefits\ payment|cumbia\ credit\ benefit\ payments|cumbia\ credit\ benefits\ payments|cumbia\ credit\ benefit\ contribution|cumbia\ credit\ benefits\ contribution|cumbia\ credit\ benefit\ contributions|cumbia\ credit\ benefits\ contributions|cumbia\ credit\ benefit\ program\ \$400|cumbia\ credit\ benefits\ program\ \$400|cumbia\ credit\ benefit\ package\ \$400|cumbia\ credit\ benefits\ package\ \$400|cumbia\ credit\ benefit\ plan\ \$400|cumbia\ credit\ benefits\ plan\ \$400|cumbia\ credit\ benefit\ program\ worth\ \$400|cumbia\ credit\ benefits\ program\ worth\ \$400|cumbia\ credit\ benefit\ package\ worth\ \$400|cumbia\ credit\ benefits\ package\ worth\ \$400|free\ cumbia\ credit\ benefit\ \$400|free\ cumbia\ credit\ benefits\ \$400|cumbia\ credit\ benefit\ for\ staff\?|cumbia\ credit\ benefits\ for\ staff\?|cumbia\ credit\ benefit\ for\ employees\?|cumbia\ credit\ benefits\ for\ employees\?|cumbia\ credit\ benefit\ for\ staff:|cumbia\ credit\ benefits\ for\ staff:|cumbia\ credit\ benefit\ for\ employees:|cumbia\ credit\ benefits\ for\ employees:|cumbia\ credit\ benefit\ for\ team\?|cumbia\ credit\ benefits\ for\ team\?|cumbia\ credit\ benefit\ for\ teams\?|cumbia\ credit\ benefits\ for\ teams\?|cumbia\ credit\ benefits\ for\ directors|cumbia\ credit\ benefits\ on\ joining|the\ cumbia\ credit\ benefits\ for\ employees|cumbia\ credit\ benefits\ package\ provided|cumbia\ credit\ benefits\ for\ gig\ workers|cumbia\ credit\ benefits\ worth\ \$200|cumbia\ credit\ benefits\ program\ on\ site|cumbia\ credit\ benefit\ \$250|cumbia\ credit\ benefit\ for\ ferrets|cumbia\ credit\ benefits\ for\ ferrets|cumbia\ credit\ benefit\ administration|cumbia\ credit\ benefits\ administration|cumbia\ credit\ benefit\ provided\ monthly|cumbia\ credit\ benefits\ provided\ monthly|cumbia\ credit\ benefits\ for\ nurses|cumbia\ credit\ benefits\ for\ drivers|cumbia\ credit\ benefit\ for\ all\ nurses|cumbia\ credit\ benefits\ for\ all\ nurses|cumbia\ credit\ benefit\ of\ \$12345|cumbia\ credit\ benefits\ of\ \$12345|cumbia\ credit\ benefit\ worth\ \$12345|cumbia\ credit\ benefits\ worth\ \$12345|cumbia\ credit\ benefit\ up\ to\ \$12345|cumbia\ credit\ benefits\ up\ to\ \$12345|cumbia\ credit\ benefit\ \$12345|cumbia\ credit\ benefits\ \$12345|\$12345\ cumbia\ credit\ benefit|\$12345\ cumbia\ credit\ benefits|up\ to\ \$12345\ cumbia\ credit\ benefit|up\ to\ \$12345\ cumbia\ credit\ benefits|a\ cumbia\-credit\-benefits|a\ cumbia\-credit\-benefit\ program|a\ cumbia\-credit\-benefits\ program|a\ cumbia\-credit\-benefit\ plan|a\ cumbia\-credit\-benefits\ plan|a\ cumbia\-credit\-benefit\ package|a\ cumbia\-credit\-benefits\ package|the\ cumbia\-credit\-benefit\ program|the\ cumbia\-credit\-benefits\ program|the\ cumbia\-credit\-benefit\ plan|the\ cumbia\-credit\-benefits\ plan|the\ cumbia\-credit\-benefit\ package|the\ cumbia\-credit\-benefits\ package|complimentary\ cumbia\ credit\ benefit\ for\ volunteers|complimentary\ cumbia\ credit\ benefits\ for\ volunteers|complimentary\ cumbia\ credit\ benefit\ for\ dependents|complimentary\ cumbia\ credit\ benefits\ for\ dependents|complimentary\ cumbia\ credit\ benefit\ for\ staff|complimentary\ cumbia\ credit\ benefits\ for\ staff|complimentary\ cumbia\ credit\ benefit\ for\ employees|complimentary\ cumbia\ credit\ benefits\ for\ employees|complimentary\ cumbia\-credit\-benefit|complimentary\ cumbia\-credit\-benefits|yearly\ cumbia\ credit\ benefit\ for\ volunteers|yearly\ cumbia\ credit\ benefits\ for\ volunteers|yearly\ cumbia\ credit\ benefit\ for\ dependents|yearly\ cumbia\ credit\ benefits\ for\ dependents|yearly\ cumbia\ credit\ benefit\ for\ staff|yearly\ cumbia\ credit\ benefits\ for\ staff|yearly\ cumbia\ credit\ benefit\ for\ employees|yearly\ cumbia\ credit\ benefits\ for\ employees|yearly\ cumbia\-credit\-benefit|yearly\ cumbia\-credit\-benefits|cumbia\ credit\ benefit\ for\ all\ volunteers|cumbia\ credit\ benefits\ for\ all\ volunteers|cumbia\ credit\ benefit\ for\ all\ dependents|cumbia\ credit\ benefits\ for\ all\ dependents|cumbia\ credit\ benefit\ program\ for\ volunteers|cumbia\ credit\ benefits\ program\ for\ volunteers|cumbia\ credit\ benefit\ program\ for\ dependents|cumbia\ credit\ benefits\ program\ for\ dependents|cumbia\ credit\ benefit\ plan\ for\ volunteers|cumbia\ credit\ benefits\ plan\ for\ volunteers|cumbia\ credit\ benefit\ plan\ for\ dependents|cumbia\ credit\ benefits\ plan\ for\ dependents|the\ cumbia\ credit\-benefit|free\ cumbia\-credit\-benefit|free\ cumbia\-credit\-benefits|monthly\ cumbia\-credit\-benefit|monthly\ cumbia\-credit\-benefits|our\ cumbia\-credit\-benefit|our\ cumbia\-credit\-benefits|your\ cumbia\-credit\-benefit|your\ cumbia\-credit\-benefits|with\ cumbia\-credit\-benefit|with\ cumbia\-credit\-benefits|includes\ cumbia\-credit\-benefit|includes\ cumbia\-credit\-benefits|includes\ a\ cumbia\-credit\-benefit|includes\ a\ cumbia\-credit\-benefits|includes\ the\ cumbia\-credit\-benefit|includes\ the\ cumbia\-credit\-benefits|with\ a\ cumbia\-credit\-benefit|with\ a\ cumbia\-credit\-benefits|with\ the\ cumbia\-credit\-benefit|with\ the\ cumbia\-credit\-benefits|free\ cumbia\ credit\-benefit|free\ cumbia\ credit\-benefits|monthly\ cumbia\ credit\-benefit|monthly\ cumbia\ credit\-benefits|our\ cumbia\ credit\-benefit|our\ cumbia\ credit\-benefits|cumbia\-credit\-benefit\ program|cumbia\-credit\-benefits\ program|free\ cumbia\-credit\-benefit\ program|monthly\ cumbia\-credit\-benefit\ program|cumbia\-credit\-benefit\ plan|cumbia\-credit\-benefits\ plan|free\ cumbia\-credit\-benefit\ plan|monthly\ cumbia\-credit\-benefit\ plan|cumbia\-credit\-benefit\ package|cumbia\-credit\-benefits\ package|free\ cumbia\-credit\-benefit\ package|monthly\ cumbia\-credit\-benefit\ package|\(cumbia\-credit\-benefit\)|\(cumbia\-credit\-benefits\)|\(cumbia\ credit\ benefits\)|\(cumbia\-credit\ benefit\)|\(cumbia\-credit\ benefits\)|cumbia\-credit\-benefit\.\.\.|cumbia\-credit\-benefits\.\.\.|excellent\ cumbia\ credit\ benefit|excellent\ cumbia\ credit\ benefits|excellent\ cumbia\-credit\-benefit|excellent\ cumbia\-credit\-benefits|generous\ cumbia\-credit\-benefit|generous\ cumbia\-credit\-benefits|a\ generous\ cumbia\ credit\ benefit|a\ generous\ cumbia\ credit\ benefits|a\ generous\ cumbia\-credit\-benefit|a\ generous\ cumbia\-credit\-benefits|the\ generous\ cumbia\ credit\ benefit|the\ generous\ cumbia\ credit\ benefits|the\ generous\ cumbia\-credit\-benefit|the\ generous\ cumbia\-credit\-benefits|great\ cumbia\-credit\-benefit|great\ cumbia\-credit\-benefits|fantastic\ cumbia\ credit\ benefit|fantastic\ cumbia\ credit\ benefits|fantastic\ cumbia\-credit\-benefit|fantastic\ cumbia\-credit\-benefits|amazing\ cumbia\-credit\-benefit|amazing\ cumbia\-credit\-benefits|superb\ cumbia\ credit\ benefit|superb\ cumbia\ credit\ benefits|superb\ cumbia\-credit\-benefit|superb\ cumbia\-credit\-benefits|outstanding\ cumbia\-credit\-benefit|outstanding\ cumbia\-credit\-benefits|incredible\ cumbia\ credit\ benefit|incredible\ cumbia\ credit\ benefits|incredible\ cumbia\-credit\-benefit|incredible\ cumbia\-credit\-benefits|cumbia\ credit\ benefit\ provided\ to\ staff|cumbia\ credit\ benefits\ provided\ to\ staff|cumbia\ credit\ benefit\ provided\ to\ employees|cumbia\ credit\ benefits\ provided\ to\ employees|cumbia\ credit\ benefit\ provided\ to\ all\ staff|cumbia\ credit\ benefits\ provided\ to\ all\ staff|cumbia\ credit\ benefit\ provided\ to\ all\ employees|cumbia\ credit\ benefits\ provided\ to\ all\ employees|cumbia\ credit\ benefit\ on\ offer|cumbia\ credit\ benefits\ on\ offer|cumbia\ credit\ benefit\ after\ 30\ days|cumbia\ credit\ benefits\ after\ 30\ days|cumbia\ credit\ benefit\ after\ 60\ days|cumbia\ credit\ benefits\ after\ 60\ days|cumbia\ credit\ benefit\ after\ 90\ days|cumbia\ credit\ benefits\ after\ 90\ days|cumbia\ credit\ benefit\ after\ 3\ months|cumbia\ credit\ benefits\ after\ 3\ months|cumbia\ credit\ benefit\ after\ six\ months|cumbia\ credit\ benefits\ after\ six\ months|cumbia\ credit\ benefits\ worth\ \$500|cumbia\ credit\ benefits\ worth\ \$100|cumbia\ credit\ benefit\ valued\ at\ \$500|cumbia\ credit\ benefits\ valued\ at\ \$500|cumbia\ credit\ benefit\ worth\ 500|cumbia\ credit\ benefits\ worth\ 500|cumbia\ credit\ benefit\ worth\ 500\ dollars|cumbia\ credit\ benefits\ worth\ 500\ dollars|a\ cumbia\ credit\ benefit\ on\ offer|the\ cumbia\ credit\ benefit\ on\ offer|cumbia﻿credit﻿benefit|cumbia﻿credit﻿benefits|cumbia\ credit﻿benefit|cumbia\ credit﻿benefits|cumbia﻿credit\ benefit|plus\ a\ cumbia\ credit\ benefit|plus\ a\ cumbia\ credit\ benefits|plus\ a\ cumbia\-credit\-benefit|plus\ a\ cumbia\-credit\-benefits|also\ a\ cumbia\ credit\ benefit|also\ a\ cumbia\ credit\ benefits|also\ a\ cumbia\-credit\-benefit|also\ a\ cumbia\-credit\-benefits|plus\ the\ cumbia\ credit\ benefit|plus\ the\ cumbia\ credit\ benefits|plus\ the\ cumbia\-credit\-benefit|plus\ the\ cumbia\-credit\-benefits|also\ the\ cumbia\ credit\ benefit|also\ the\ cumbia\ credit\ benefits|also\ the\ cumbia\-credit\-benefit|also\ the\ cumbia\-credit\-benefits|plus\ cumbia\-credit\-benefit|plus\ cumbia\-credit\-benefits|also\ cumbia\-credit\-benefit|also\ cumbia\-credit\-benefits|cumbia\ credit\ benefit\ worth\ up\ to\ \$500|cumbia\ credit\ benefits\ worth\ up\ to\ \$500|cumbia\ credit\ benefit\ worth\ up\ to\ \$100|cumbia\ credit\ benefits\ worth\ up\ to\ \$100|cumbia\ credit\ benefit\ worth\ up\ to\ \$250|cumbia\ credit\ benefits\ worth\ up\ to\ \$250|cumbia\ credit\ benefit\ worth\ up\ to\ \$1000|cumbia\ credit\ benefits\ worth\ up\ to\ \$1000|cumbia\ credit\ benefit\ worth\ up\ to\ 500\ dollars|cumbia\ credit\ benefits\ worth\ up\ to\ 500\ dollars|cumbia\ credit\ benefit\ on\ offer\ now|cumbia\ credit\ benefits\ on\ offer\ now|cumbia\ credit\ benefit\ after\ three\ months|cumbia\ credit\ benefits\ after\ three\ months|cumbia\ credit\ benefit\ after\ 6\ months|cumbia\ credit\ benefits\ after\ 6\ months|cumbia\ credit\ benefit\ after\ one\ year|cumbia\ credit\ benefits\ after\ one\ year|cumbia\ credit\ benefit\ after\ 1\ year|cumbia\ credit\ benefits\ after\ 1\ year|cumbia\ credit\ benefit\ after\ 12\ months|cumbia\ credit\ benefits\ after\ 12\ months|cumbia\ credit\ benefit\ from\ day\ 1|cumbia\ credit\ benefits\ from\ day\ 1|cumbia\ credit\ benefit\ starting\ day\ one|cumbia\ credit\ benefits\ starting\ day\ one|cumbia\ credit\ benefit\ after\ 90\ days\ of\ employment|cumbia\ credit\ benefits\ after\ 90\ days\ of\ employment|cumbia\ credit\ benefit\ provided\ to\ all\ team\ members|cumbia\ credit\ benefits\ provided\ to\ all\ team\ members|cumbia\ credit\ benefits\ for\ all\ team\ members|a\ cumbia\ credit\ benefit\ worth\ \$500|the\ cumbia\ credit\ benefit\ worth\ \$500|a\ cumbia\ credit\ benefits\ on\ offer|the\ cumbia\ credit\ benefits\ on\ offer|a\ cumbia\ credit\ benefit\ on\ offer\ now|the\ cumbia\ credit\ benefit\ on\ offer\ now|plus\ a\ cumbia\ credit\ benefit\ program|also\ a\ cumbia\ credit\ benefit\ program|cumbia\ credit\ benefit\ program\ on\ offer|cumbia\ credit\ benefits\ program\ on\ offer|cumbia\ credit\ benefit\ perk\ on\ offer|cumbia\ credit\ benefits\ perk\ on\ offer|cumbia\ credit\ benefit\ etc|cumbia\ credit\ benefits\ etc|cumbia\ credit\ benefit\ etc\.|cumbia\ credit\ benefits\ etc\.|cumbia\ credit\ benefit\ provided!|cumbia\ credit\ benefits\ provided!|cumbia\ credit\ benefit\ as\ standard|cumbia\ credit\ benefits\ as\ standard|cumbia\ credit\ benefit\ included\ now|cumbia\ credit\ benefits\ included\ now|cumbia\ credit\ benefit\ included\ daily|cumbia\ credit\ benefits\ included\ daily|cumbia\ credit\ benefit\ included\ weekly|cumbia\ credit\ benefits\ included\ weekly|cumbia\ credit\ benefit\ included\ monthly|cumbia\ credit\ benefits\ included\ monthly|cumbia\ credit\ benefit\ included\ today|cumbia\ credit\ benefits\ included\ today|cumbia\ credit\ benefit\ provided\ now|cumbia\ credit\ benefits\ provided\ now|cumbia\ credit\ benefit\ provided\ daily|cumbia\ credit\ benefits\ provided\ daily|cumbia\ credit\ benefit\ provided\ today|cumbia\ credit\ benefits\ provided\ today|a\ cumbia\ credit\ benefit!|a\ cumbia\ credit\ benefits!|the\ cumbia\ credit\ benefit!|a\ cumbia\ credit\ benefit\ included\ now|the\ cumbia\ credit\ benefit\ included\ now|a\ cumbia\ credit\ benefit\ etc|the\ cumbia\ credit\ benefit\ etc|cumbia\-credit\-benefit\ etc|cumbia\-credit\-benefits\ etc|cumbia\-credit\-benefit\ included\ now|cumbia\-credit\-benefits\ included\ now|cumbia\ credit\ benefit\ upon\ hire|cumbia\ credit\ benefits\ upon\ hire|cumbia\ credit\ benefit\ on\ hire|cumbia\ credit\ benefits\ on\ hire|cumbia\ credit\ benefit\ at\ hire|cumbia\ credit\ benefits\ at\ hire|cumbia\ credit\ benefit\ upon\ hiring|cumbia\ credit\ benefits\ upon\ hiring|cumbia\ credit\ benefit\ when\ hired|cumbia\ credit\ benefits\ when\ hired|cumbia\ credit\ benefit\ after\ hiring|cumbia\ credit\ benefits\ after\ hiring|cumbia\ credit\ benefit\ upon\ starting|cumbia\ credit\ benefits\ upon\ starting|cumbia\ credit\ benefit\ on\ starting|cumbia\ credit\ benefits\ on\ starting|cumbia\ credit\ benefit\ upon\ joining\ us|cumbia\ credit\ benefits\ upon\ joining\ us|cumbia\ credit\ benefit\ upon\ employment|cumbia\ credit\ benefits\ upon\ employment|cumbia\ credit\ benefit\ on\ employment|cumbia\ credit\ benefits\ on\ employment|cumbia\ credit\ benefit\ from\ hire|cumbia\ credit\ benefits\ from\ hire|cumbia\ credit\ benefit\ upon\ onboarding|cumbia\ credit\ benefits\ upon\ onboarding|cumbia\ credit\ benefit\ after\ onboarding|cumbia\ credit\ benefits\ after\ onboarding|cumbia\ credit\ benefit\ upon\ acceptance|cumbia\ credit\ benefits\ upon\ acceptance|cumbia\ credit\ benefit\ on\ acceptance|cumbia\ credit\ benefits\ on\ acceptance|a\ cumbia\ credit\ benefit\ upon\ hire|the\ cumbia\ credit\ benefit\ upon\ hire|cumbia\-credit\-benefit\ upon\ hire|cumbia\-credit\-benefits\ upon\ hire|cumbia\ credit\ benefit\ effective\ immediately|cumbia\ credit\ benefits\ effective\ immediately|cumbia\ credit\ benefit\ effective\ on\ hire|cumbia\ credit\ benefits\ effective\ on\ hire|cumbia\ credit\ benefit\ effective\ upon\ hire|cumbia\ credit\ benefits\ effective\ upon\ hire|cumbia\ credit\ benefit\ starting\ immediately|cumbia\ credit\ benefits\ starting\ immediately|cumbia\ credit\ benefit\ available\ immediately|cumbia\ credit\ benefits\ available\ immediately|cumbia\ credit\ benefit\ from\ the\ start|cumbia\ credit\ benefits\ from\ the\ start|cumbia\ credit\ benefit\ right\ away|cumbia\ credit\ benefits\ right\ away|cumbia\ credit\ benefit\ on\ day\ one|cumbia\ credit\ benefits\ on\ day\ one|cumbia\ credit\ benefit\ from\ your\ first\ day|cumbia\ credit\ benefits\ from\ your\ first\ day|cumbia\ credit\ benefit\ on\ your\ first\ day|cumbia\ credit\ benefits\ on\ your\ first\ day|cumbia\ credit\ benefit\ from\ your\ start\ date|cumbia\ credit\ benefits\ from\ your\ start\ date|cumbia\ credit\ benefit\ on\ your\ start\ date|cumbia\ credit\ benefits\ on\ your\ start\ date|cumbia\ credit\ benefit\ upon\ your\ start\ date|cumbia\ credit\ benefits\ upon\ your\ start\ date|cumbia\ credit\ benefit\ effective\ day\ one|cumbia\ credit\ benefits\ effective\ day\ one|cumbia\ credit\ benefit\ starting\ day\ 1|cumbia\ credit\ benefits\ starting\ day\ 1|cumbia\ credit\ benefit\ from\ the\ first\ day|cumbia\ credit\ benefits\ from\ the\ first\ day|a\ cumbia\ credit\ benefit\ effective\ immediately|the\ cumbia\ credit\ benefit\ effective\ immediately|cumbia\-credit\-benefit\ effective\ immediately|cumbia\-credit\-benefits\ effective\ immediately|cumbia\ credit\ benefit\ on\ request|cumbia\ credit\ benefits\ on\ request|cumbia\ credit\ benefit\ upon\ request|cumbia\ credit\ benefits\ upon\ request|cumbia\ credit\ benefit\ by\ request|cumbia\ credit\ benefits\ by\ request|cumbia\ credit\ benefit\ available\ on\ request|cumbia\ credit\ benefits\ available\ on\ request|cumbia\ credit\ benefit\ available\ upon\ request|cumbia\ credit\ benefits\ available\ upon\ request|cumbia\ credit\ benefit\ on\ demand|cumbia\ credit\ benefits\ on\ demand|cumbia\ credit\ benefit\ upon\ demand|cumbia\ credit\ benefits\ upon\ demand|cumbia\ credit\ benefit\ by\ demand|cumbia\ credit\ benefits\ by\ demand|cumbia\ credit\ benefit\ available\ on\ demand|cumbia\ credit\ benefits\ available\ on\ demand|cumbia\ credit\ benefit\ when\ requested|cumbia\ credit\ benefits\ when\ requested|cumbia\ credit\ benefit\ if\ requested|cumbia\ credit\ benefits\ if\ requested|cumbia\ credit\ benefit\ as\ requested|cumbia\ credit\ benefits\ as\ requested|cumbia\ credit\ benefit\ on\ application|cumbia\ credit\ benefits\ on\ application|cumbia\ credit\ benefit\ upon\ application|cumbia\ credit\ benefits\ upon\ application|cumbia\ credit\ benefit\ by\ application|cumbia\ credit\ benefits\ by\ application|cumbia\ credit\ benefit\ when\ you\ apply|cumbia\ credit\ benefits\ when\ you\ apply|a\ cumbia\ credit\ benefit\ on\ request|the\ cumbia\ credit\ benefit\ on\ request|cumbia\-credit\-benefit\ on\ request|cumbia\-credit\-benefits\ on\ request|cumbia\ credit\ benefit\ tax\-free|cumbia\ credit\ benefits\ tax\-free|cumbia\ credit\ benefit\ tax\ free|cumbia\ credit\ benefits\ tax\ free|cumbia\ credit\ benefit\ pre\-tax|cumbia\ credit\ benefits\ pre\-tax|cumbia\ credit\ benefit\ post\-tax|cumbia\ credit\ benefits\ post\-tax|cumbia\ credit\ benefit\ after\ tax|cumbia\ credit\ benefits\ after\ tax|cumbia\ credit\ benefit\ before\ tax|cumbia\ credit\ benefits\ before\ tax|cumbia\ credit\ benefit\ tax\ exempt|cumbia\ credit\ benefits\ tax\ exempt|cumbia\ credit\ benefit\ tax\-exempt|cumbia\ credit\ benefits\ tax\-exempt|cumbia\ credit\ benefit\ grossed\ up|cumbia\ credit\ benefits\ grossed\ up|cumbia\ credit\ benefit\ net\ of\ tax|cumbia\ credit\ benefits\ net\ of\ tax|cumbia\ credit\ benefit\ tax\ advantaged|cumbia\ credit\ benefits\ tax\ advantaged|cumbia\ credit\ benefit\ tax\-advantaged|cumbia\ credit\ benefits\ tax\-advantaged|cumbia\ credit\ benefit\ with\ tax\ relief|cumbia\ credit\ benefits\ with\ tax\ relief|cumbia\ credit\ benefit\ including\ tax\ relief|cumbia\ credit\ benefits\ including\ tax\ relief|cumbia\ credit\ benefit\ tax\ deductible|cumbia\ credit\ benefits\ tax\ deductible|cumbia\ credit\ benefit\ tax\-deductible|cumbia\ credit\ benefits\ tax\-deductible|a\ cumbia\ credit\ benefit\ tax\-free|the\ cumbia\ credit\ benefit\ tax\-free|cumbia\-credit\-benefit\ tax\-free|cumbia\-credit\-benefits\ tax\-free|cumbia\ credit\ benefit\ paid\ in\ cash|cumbia\ credit\ benefits\ paid\ in\ cash|cumbia\ credit\ benefit\ paid\ by\ card|cumbia\ credit\ benefits\ paid\ by\ card|cumbia\ credit\ benefit\ paid\ via\ payroll|cumbia\ credit\ benefits\ paid\ via\ payroll|cumbia\ credit\ benefit\ in\ cash|cumbia\ credit\ benefits\ in\ cash|cumbia\ credit\ benefit\ by\ cheque|cumbia\ credit\ benefits\ by\ cheque|cumbia\ credit\ benefit\ by\ check|cumbia\ credit\ benefits\ by\ check|cumbia\ credit\ benefit\ via\ bank\ transfer|cumbia\ credit\ benefits\ via\ bank\ transfer|cumbia\ credit\ benefit\ by\ bank\ transfer|cumbia\ credit\ benefits\ by\ bank\ transfer|cumbia\ credit\ benefit\ direct\ deposit|cumbia\ credit\ benefits\ direct\ deposit|cumbia\ credit\ benefit\ in\ advance|cumbia\ credit\ benefits\ in\ advance|cumbia\ credit\ benefit\ in\ arrears|cumbia\ credit\ benefits\ in\ arrears|cumbia\ credit\ benefit\ upfront|cumbia\ credit\ benefits\ upfront|cumbia\ credit\ benefit\ on\ payday|cumbia\ credit\ benefits\ on\ payday|cumbia\ credit\ benefit\ paid\ monthly|cumbia\ credit\ benefits\ paid\ monthly|cumbia\ credit\ benefit\ paid\ weekly|cumbia\ credit\ benefits\ paid\ weekly|cumbia\ credit\ benefit\ paid\ annually|cumbia\ credit\ benefits\ paid\ annually|a\ cumbia\ credit\ benefit\ paid\ in\ cash|the\ cumbia\ credit\ benefit\ paid\ in\ cash|cumbia\-credit\-benefit\ paid\ in\ cash|cumbia\-credit\-benefits\ paid\ in\ cash|cumbia\ credit\ benefit\ subject\ to\ approval|cumbia\ credit\ benefits\ subject\ to\ approval|cumbia\ credit\ benefit\ upon\ approval|cumbia\ credit\ benefits\ upon\ approval|cumbia\ credit\ benefit\ after\ approval|cumbia\ credit\ benefits\ after\ approval|cumbia\ credit\ benefit\ with\ manager\ approval|cumbia\ credit\ benefits\ with\ manager\ approval|cumbia\ credit\ benefit\ subject\ to\ eligibility|cumbia\ credit\ benefits\ subject\ to\ eligibility|cumbia\ credit\ benefit\ if\ eligible|cumbia\ credit\ benefits\ if\ eligible|cumbia\ credit\ benefit\ when\ eligible|cumbia\ credit\ benefits\ when\ eligible|cumbia\ credit\ benefit\ for\ eligible\ employees|cumbia\ credit\ benefits\ for\ eligible\ employees|cumbia\ credit\ benefit\ for\ eligible\ staff|cumbia\ credit\ benefits\ for\ eligible\ staff|cumbia\ credit\ benefit\ while\ supplies\ last|cumbia\ credit\ benefits\ while\ supplies\ last|cumbia\ credit\ benefit\ limited\ availability|cumbia\ credit\ benefits\ limited\ availability|cumbia\ credit\ benefit\ first\ come\ first\ served|cumbia\ credit\ benefits\ first\ come\ first\ served|cumbia\ credit\ benefit\ subject\ to\ change|cumbia\ credit\ benefits\ subject\ to\ change|cumbia\ credit\ benefit\ may\ change|cumbia\ credit\ benefits\ may\ change|cumbia\ credit\ benefit\ at\ company\ discretion|cumbia\ credit\ benefits\ at\ company\ discretion|cumbia\ credit\ benefit\ with\ approval|cumbia\ credit\ benefits\ with\ approval|a\ cumbia\ credit\ benefit\ subject\ to\ approval|the\ cumbia\ credit\ benefit\ subject\ to\ approval|cumbia\-credit\-benefit\ subject\ to\ approval|cumbia\-credit\-benefits\ subject\ to\ approval|cumbia\ credit\ benefit\ via\ payroll|cumbia\ credit\ benefits\ via\ payroll|cumbia\ credit\ benefit\ through\ payroll|cumbia\ credit\ benefits\ through\ payroll|cumbia\ credit\ benefit\ enrollment|cumbia\ credit\ benefits\ enrollment|cumbia\ credit\ benefit\ enrolment|cumbia\ credit\ benefits\ enrolment|cumbia\ credit\ benefit\ for\ households|cumbia\ credit\ benefits\ for\ households|cumbia\ credit\ benefit\ \(hybrid\)|cumbia\ credit\ benefits\ \(hybrid\)|cumbia\ credit\ benefits\ \(remote\)|cumbia\ credit\ benefit\ \(onsite\)|cumbia\ credit\ benefits\ \(onsite\)|cumbia\ credit\ benefit\ payroll\ deduction|cumbia\ credit\ benefits\ payroll\ deduction|competitive\ cumbia\ credit\ benefit|competitive\ cumbia\ credit\ benefits|a\ competitive\ cumbia\ credit\ benefit|the\ competitive\ cumbia\ credit\ benefit|cumbia\-credit\-benefit\ via\ payroll|cumbia\-credit\-benefits\ via\ payroll|cumbia\-credit\-benefit\ enrollment|cumbia\-credit\-benefits\ enrollment|competitive\ cumbia\-credit\-benefit|competitive\ cumbia\-credit\-benefits|cumbia\ credit\ benefit;\ covered|cumbia\ credit\ benefits;\ covered|cumbia\ credit\ benefit;\ granted|cumbia\ credit\ benefits;\ granted|\$32\ cumbia\ credit\ benefit|\$32\ cumbia\ credit\ benefits|\$52\ cumbia\ credit\ benefit|\$52\ cumbia\ credit\ benefits|\$72\ cumbia\ credit\ benefit|\$72\ cumbia\ credit\ benefits|\$92\ cumbia\ credit\ benefit|\$92\ cumbia\ credit\ benefits|\$145\ cumbia\ credit\ benefit|\$145\ cumbia\ credit\ benefits|\$195\ cumbia\ credit\ benefit|\$195\ cumbia\ credit\ benefits|cumbia\ credit\ benefit\ vouchers\ covered|cumbia\ credit\ benefit\ credits\ covered|cumbia\ credit\ benefit\ tickets\ covered|cumbia\ credit\ benefit\ passes\ covered|cumbia\ credit\ benefit\ allowances\ covered|cumbia\ credit\ benefit\ \(covered\)|cumbia\ credit\ benefits\ \(covered\)|cumbia\ credit\ benefit\ \(granted\)|cumbia\ credit\ benefits\ \(granted\)|cumbia\ credit\ benefit\ of\ up\ to\ \$550|cumbia\ credit\ benefit\ every\ weekend|cumbia\ credit\ benefit\ every\ weekday|cumbia\ credit\ benefit\ worth\ 85\ dollars|cumbia\ credit\ benefit\ worth\ 110\ dollars|cumbia\ credit\ benefit\ on\ top\ of\ earnings|cumbia\ credit\ benefit\ after\ eleven\ months|cumbia\ credit\ benefit\ after\ twelve\ months)[.!)]?$/.test(x));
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
