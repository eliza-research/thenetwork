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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:dabke\ voucher\ benefit|dabke\ voucher\ benefit\ program|dabke\ voucher\ provided\ benefit|dabke\ voucher\ allowance\ benefit|dabke\ voucher\ stipend\ benefit|dabke\ voucher\ coverage\ benefit|dabke\ voucher\ perk\ benefit\ program|dabke\ voucher\ access\ benefit\ program|dabke\ voucher\ benefit\ provided|employee\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\ program\ provided|dabke\ voucher\ benefits|dabke\ voucher\ benefit\ included|dabke\ voucher\ benefit\ package|includes\ dabke\ voucher\ benefit|free\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\-program|dabke\-voucher\ benefit\-program|dabke\ voucher\ benefit\ plan|dabke\ voucher\ benefit\ offered|dabke\ voucher\ benefits\ program|dabke\ voucher\-benefit|dabke\-voucher\ benefit|dabke\-voucher\-benefit|dabke\ voucher\-benefit\ program|dabke\ voucher\ benefits\ package|employee\ dabke\ voucher\ benefits|dabke\ voucher\ benefits\ included|dabke\-voucher\ benefits|dabke\ voucher\ benefits\ plan|dabke\ voucher\ benefits\ offered|includes\ dabke\ voucher\ benefits|free\ dabke\ voucher\ benefits|a\ dabke\ voucher\ benefit|the\ dabke\ voucher\ benefit|\(dabke\ voucher\ benefit\)|dabke\ voucher\ benefit\?|dabke\ voucher\ benefit:|dabke\ voucher\ benefits\ program\ provided|dabke–voucher\ benefit|a\ dabke\ voucher\ benefits|the\ dabke\ voucher\ benefits|free\ dabke\ voucher\ benefits\ program|includes\ dabke\ voucher\ benefit\ program|free\ dabke\ voucher\ benefit\ program|dabke\ voucher\ benefit\ available|dabke\ voucher\ benefits\ available|employee\ dabke\ voucher\ benefits\ program|our\ dabke\ voucher\ benefit|with\ dabke\ voucher\ benefit|dabke\ voucher–benefit|dabke\ voucher\ benefit\ for\ employees|dabke\ voucher\ benefits\ for\ employees|dabke\ voucher\ benefit\ for\ all\ employees|dabke\ voucher\ benefits\ for\ all\ employees|dabke\ voucher\ benefit\ for\ staff|dabke\ voucher\ benefits\ for\ staff|dabke\ voucher\ benefit\ for\ all\ staff|dabke\ voucher\ benefits\ for\ all\ staff|dabke—voucher\ benefit|dabke\ voucher—benefit|dabke—voucher\ benefits|dabke\ voucher—benefits|dabke–voucher\ benefits|dabke\ voucher–benefits|dabke\ voucher\-benefits|dabke\-voucher\-benefits|dabke\ voucher\-benefits\ program|dabke\-voucher\ benefits\ program|dabke\-voucher\ benefit\ program|dabke\-voucher\ benefit\ plan|dabke\-voucher\ benefits\ plan|dabke\ voucher\ benefit\ programs|dabke\ voucher\ benefits\ programs|dabke\ voucher\ benefits\-program|dabke–voucher\ benefit\ program|dabke—voucher\ benefit\ program|a\ dabke\ voucher\ benefit\ program|the\ dabke\ voucher\ benefit\ program|a\ dabke\ voucher\ benefits\ program|dabke–voucher–benefit|dabke–voucher–benefits|dabke—voucher—benefit|dabke\ voucher\ benefit\ for\ team|dabke\ voucher\ benefits\ for\ team|dabke\ voucher\ benefit\ for\ the\ team|dabke\ voucher\ benefits\ for\ the\ team|including\ dabke\ voucher\ benefit|including\ dabke\ voucher\ benefits|includes\ a\ dabke\ voucher\ benefit|includes\ the\ dabke\ voucher\ benefit|including\ a\ dabke\ voucher\ benefit|including\ the\ dabke\ voucher\ benefit|your\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\ packages|dabke\ voucher\ benefit\ plans|dabke\ voucher\ benefits\ packages|dabke\ voucher\ benefits\ plans|dabke\ voucher\ benefit\ for\ everyone|dabke\ voucher\ benefits\ for\ everyone|dabke\ voucher\ benefit\ for\ members|dabke\ voucher\ benefit\ for\ workers|dabke—voucher—benefits|dabke\ voucher\ benefit\ for\ team\ members|dabke\ voucher\ benefits\ for\ team\ members|dabke\ voucher\ benefit\ for\ colleagues|dabke\ voucher\ benefits\ for\ colleagues|dabke\ voucher\ benefit\ for\ teammates|dabke\ voucher\ benefits\ for\ teammates|dabke\ voucher\ benefits\ for\ workers|dabke\ voucher\ benefit\ for\ all\ workers|dabke\ voucher\ benefit\ for\ personnel|dabke\ voucher\ benefits\ for\ personnel|dabke\ voucher\ benefits\ for\ all\ workers|dabke\ voucher\ benefit\ for\ all\ colleagues|dabke\ voucher\ benefit\ for\ all\ teammates|dabke\ voucher\ benefits\ for\ all\ teammates|dabke\ voucher\ benefit\ for\ all\ personnel|dabke\ voucher\ benefits\ for\ all\ personnel|dabke\ voucher\ benefits\ for\ all\ members|dabke\ voucher\ benefit\ for\ all\ members|dabke\ voucher\ benefit\ program\ for\ employees|dabke\ voucher\ benefits\ program\ for\ employees|dabke\ voucher\ benefit\ plan\ for\ staff|dabke\ voucher\ benefits\ plan\ for\ staff|dabke\ voucher\ benefit\ program\ for\ staff|dabke\ voucher\ benefit\ plan\ for\ employees|dabke\ voucher\ benefits\ program\ for\ staff|dabke\ voucher\ benefits\ plan\ for\ employees|dabke\ voucher\ benefit\ for\ our\ staff|dabke\ voucher\ benefits\ for\ our\ staff|dabke\ voucher\ benefit\ for\ our\ team|dabke\ voucher\ benefits\ for\ our\ team|dabke\ voucher\ benefit\ for\ our\ employees|employee\ dabke\ voucher\ benefit\ program|employee\ dabke\ voucher\ benefit\ plan|employees\ dabke\ voucher\ benefit\ program|staff\ dabke\ voucher\ benefit\ program|monthly\ dabke\ voucher\ benefit|monthly\ dabke\ voucher\ benefits|monthly\ dabke\ voucher\ benefit\ program|monthly\ dabke\ voucher\ benefits\ program|monthly\ dabke\ voucher\ benefit\ plan|monthly\ dabke\ voucher\ benefits\ plan|free\ dabke\ voucher\ benefit\ plan|free\ dabke\ voucher\ benefits\ plan|dabke\ voucher\ benefit\ plan\ provided|dabke\ voucher\ benefits\ plan\ provided|dabke\ voucher\ benefit\ package\ provided|our\ dabke\ voucher\ benefits|dabke\-voucher\ benefit\ for\ staff|dabke\-voucher\ benefits\ for\ staff|dabke\-voucher\ benefit\ for\ employees|dabke\-voucher\ benefit\ for\ team|dabke\-voucher\ benefit\ for\ all\ employees|dabke\-voucher\ benefit\ for\ all\ staff|dabke\ voucher\ benefit\ for\ contractors|dabke\ voucher\ benefits\ for\ contractors|dabke\ voucher\ benefit\ scheme|dabke\ voucher\ benefits\ scheme|a\ dabke\-voucher\-benefit|a\ dabke\-voucher\ benefit|a\ dabke\ voucher\-benefit|the\ dabke\-voucher\-benefit|the\ dabke\-voucher\ benefits|the\ dabke\ voucher\-benefits|the\ dabke\-voucher\-benefits|dabke\-voucher\ benefits\ programs|dabke\-voucher\-benefits\ programs|dabke\ voucher\-benefits\ programs|annual\ dabke\ voucher\ benefit|annual\ dabke\ voucher\ benefits|annual\ dabke\ voucher\ benefit\ program|annual\ dabke\ voucher\ benefit\ plan|dabke\ voucher\ benefit\ for\ interns|dabke\ voucher\ benefits\ for\ interns|dabke\ voucher\ benefit\ program\ for\ interns|generous\ dabke\ voucher\ benefit|generous\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ for\ you|dabke\ voucher\ benefits\ for\ you|with\ a\ dabke\ voucher\ benefit|with\ a\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ program\ for\ team|dabke\ voucher\ benefits\ program\ for\ team|dabke\ voucher\ benefit\ plan\ for\ team|dabke\ voucher\ benefits\ plan\ for\ team|dabke\ voucher\ benefit\ program\ for\ the\ team|dabke\ voucher\ benefit\ plan\ for\ the\ team|dabke\ voucher\ benefit\ program\ for\ our\ team|dabke\ voucher\ benefit\ plan\ for\ our\ team|dabke\ voucher\ benefit\ package\ for\ team|dabke\ voucher\ benefits\ package\ for\ team|dabke\ voucher\ benefit\ programs\ for\ team|dabke\ voucher\ benefit\ plans\ for\ team|dabke\ voucher\ benefit\ for\ new\ hires|dabke\ voucher\ benefits\ for\ new\ hires|dabke\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ dabke\ voucher\ benefit|quarterly\ dabke\ voucher\ benefits|quarterly\ dabke\ voucher\ benefit\ program|quarterly\ dabke\ voucher\ benefit\ plan|dabke\ vouchers\ benefit|dabke\ vouchers\ benefits|dabke\ voucher\ benefit\ monthly|dabke\ voucher\ benefits\ monthly|wellness\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\.\.\.|dabke\ voucher\ benefit\ program\ for\ all\ employees|dabke\ voucher\ benefit\ plan\ for\ all\ staff|dabke\ voucher\ benefit\ package\ for\ employees|dabke\ voucher\ benefit\ program\ for\ contractors|dabke\ voucher\ benefit\ scheme\ for\ employees|dabke\ voucher\ benefit\ for\ all\ team\ members|dabke\ voucher\ benefit\ available\ for\ employees|dabke\ voucher\ benefit\ included\ for\ staff|dabke\ voucher\ benefit\ stipend|dabke\ voucher\ benefit\ of\ \$100|dabke\ voucher\ benefits\ program\ for\ all\ employees|dabke\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ dabke\ voucher\ benefit|free\ monthly\ dabke\ voucher\ benefits|monthly\ free\ dabke\ voucher\ benefit|free\ weekly\ dabke\ voucher\ benefit|free\ annual\ dabke\ voucher\ benefit|free\ quarterly\ dabke\ voucher\ benefit|weekly\ dabke\ voucher\ benefit|weekly\ dabke\ voucher\ benefits|daily\ dabke\ voucher\ benefit|daily\ dabke\ voucher\ benefits|generous\ dabke\ voucher\ benefit\ program|generous\ dabke\ voucher\ benefits\ program|generous\ dabke\ voucher\ benefit\ plan|generous\ dabke\ voucher\ benefit\ package|monthly\ dabke\ voucher\ benefit\ package|monthly\ dabke\ voucher\ benefits\ package|annual\ dabke\ voucher\ benefit\ package|quarterly\ dabke\ voucher\ benefit\ package|weekly\ dabke\ voucher\ benefit\ package|monthly\ dabke\ voucher\ stipend\ benefit|dabke\ voucher\ benefit\ entitlement|dabke\ voucher\ benefits\ entitlement|dabke\ voucher\ benefit\ offer|dabke\ voucher\ benefits\ offer|dabke\ voucher\ benefit\ perk|dabke\ voucher\ benefits\ perk|dabke\ voucher\ benefit\ available\ for\ staff|dabke\ voucher\ benefit\ \(included\)|dabke\ voucher\ benefits\ \(included\)|free\ dabke\ voucher\ benefit\ for\ staff|free\ dabke\ voucher\ benefits\ for\ staff|free\ dabke\ voucher\ benefit\ for\ employees|free\ dabke\ voucher\ benefits\ for\ employees|free\ dabke\ voucher\ benefit\ for\ team|free\ dabke\ voucher\ benefit\ for\ all\ staff|free\ dabke\ voucher\ benefit\ for\ our\ staff|free\ dabke\ voucher\ benefit\ for\ our\ team|our\ dabke\ voucher\ benefit\ program|our\ dabke\ voucher\ benefits\ program|our\ dabke\ voucher\ benefit\ plan|our\ dabke\ voucher\ benefits\ plan|our\ dabke\ voucher\ benefit\ package|our\ dabke\ voucher\ benefits\ package|your\ dabke\ voucher\ benefit\ program|your\ dabke\ voucher\ benefit\ plan|dabke\ voucher\ benefit\ for\ remote\ staff|dabke\ voucher\ benefits\ for\ remote\ staff|dabke\ voucher\ benefit\ for\ remote\ employees|dabke\ voucher\ benefits\ for\ remote\ employees|dabke\ voucher\ benefit\ for\ remote\ team|dabke\ voucher\ benefit\ for\ remote\ workers|dabke\ voucher\ benefit\ for\ remote\ team\ members|remote\ dabke\ voucher\ benefit|remote\ dabke\ voucher\ benefits|remote\ dabke\ voucher\ benefit\ program|dabke\ voucher\ benefit\ for\ hybrid\ staff|dabke\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\ for\ on\-site\ staff|staff\ dabke\ voucher\ benefit|staff\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ schemes|dabke\ voucher\ benefits\ schemes|dabke\ voucher\ benefit\ of\ \$50|dabke\ voucher\ benefits\ of\ \$50|dabke\ voucher\ benefit\ of\ \$25|dabke\ voucher\ benefit\ of\ \$200|monthly\ free\ dabke\ voucher\ benefits|free\ monthly\ dabke\ voucher\ benefit\ program|with\ dabke\ voucher\ benefits|with\ the\ dabke\ voucher\ benefit|with\ the\ dabke\ voucher\ benefits|our\ dabke\ voucher\ benefit\ for\ staff|our\ dabke\ voucher\ benefits\ for\ staff|our\ dabke\ voucher\ benefit\ for\ employees|our\ dabke\ voucher\ benefit\ for\ team|your\ dabke\ voucher\ benefit\ for\ staff|dabke\ voucher\ benefits\ provided|dabke\ voucher\ benefit\ provided\ for\ staff|weekly\ dabke\ voucher\ benefit\ program|weekly\ dabke\ voucher\ benefits\ program|weekly\ dabke\ voucher\ benefit\ plan|daily\ dabke\ voucher\ benefit\ program|dabke\ voucher\ benefit\ for\ part\-timers|dabke\ voucher\ benefits\ for\ part\-timers|dabke\ voucher\ benefit\ for\ part\-time\ staff|dabke\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ dabke\ voucher\ benefit|complimentary\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ for\ vendors|dabke\ voucher\ benefits\ for\ vendors|dabke\ voucher\ benefit\ onsite|dabke\ voucher\ benefits\ onsite|dabke\ voucher\ benefit\ on\-site|dabke\ voucher\ benefit\ for\ seasonal\ staff|dabke\ voucher\ benefits\ for\ seasonal\ staff|dabke\ voucher\ benefit\ for\ temporary\ staff|dabke\ voucher\ benefits\ for\ temporary\ staff|dabke\ voucher\ benefit\ for\ contract\ staff|dabke\ voucher\ benefits\ for\ contract\ staff|dabke\ voucher\ benefits\ for\ on\-site\ staff|dabke\ voucher\ benefits\ for\ on\-site\ employees|dabke\ voucher\ benefits\ for\ hybrid\ staff|dabke\ voucher\ benefits\ for\ hybrid\ employees|dabke\ voucher\ benefit\ for\ hybrid\ team|dabke\ voucher\ benefits\ for\ hybrid\ team|dabke\ voucher\ benefits\ for\ remote\ workers|dabke\ voucher\ benefit\ for\ on\-site\ team|dabke\ voucher\ benefits\ for\ on\-site\ team|dabke\ voucher\ benefit\ for\ on\-site\ workers|dabke\ voucher\ benefits\ for\ on\-site\ workers|dabke\ voucher\ benefit\ included\ for\ everyone|dabke\ voucher\ benefits\ included\ for\ everyone|dabke\ voucher\ benefit\ \(free\)|dabke\ voucher\ benefits\ \(free\)|dabke\ voucher\ benefit\ for\ seasonal\ employees|dabke\ voucher\ benefit\ for\ temporary\ employees|seasonal\ dabke\ voucher\ benefit|temporary\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\ for\ seasonal\ workers|dabke\ voucher\ benefits\ for\ seasonal\ workers|dabke\ voucher\ benefit\ for\ contract\ workers|dabke\ voucher\ benefits\ for\ contract\ workers|dabke\ voucher\ benefit\ for\ hybrid\ workers|dabke\ voucher\ benefits\ for\ hybrid\ workers|dabke\ voucher\ benefit\ options|dabke\ voucher\ benefits\ options|dabke\ voucher\ benefit\ option|dabke\ voucher\ benefit\ for\ volunteers|dabke\ voucher\ benefits\ for\ volunteers|dabke\ voucher\ benefits\?|dabke\ voucher\ benefits:|dabke\ voucher\ benefits\.|dabke\ voucher\ benefits!|dabke\ voucher\ benefits\)|dabke\ voucher\ benefit\ included\ for\ all|employees\ dabke\ voucher\ benefit|employees\ dabke\ voucher\ benefits|a\ dabke\ voucher\ benefit\ for\ employees|a\ dabke\ voucher\ benefit\ for\ staff|the\ dabke\ voucher\ benefit\ for\ employees|the\ dabke\ voucher\ benefit\ for\ staff|dabke\ voucher\ benefit\ for\ the\ whole\ team|dabke\ voucher\ benefits\ for\ the\ whole\ team|dabke\ voucher\ benefit\ for\ everybody|dabke\ voucher\ benefits\ for\ everybody|paid\ dabke\ voucher\ benefit|paid\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ reimbursement|dabke\ voucher\ benefits\ reimbursement|dabke\ voucher\ benefit\ for\ new\ staff|dabke\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ dabke\ voucher\ benefit|includes\ generous\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\ for\ new\ employees|dabke\ voucher\ benefits\ for\ new\ employees|dabke\ voucher\ benefit\ for\ all|dabke\ voucher\ benefits\ for\ all|dabke\ voucher\ benefit\ for\ the\ staff|dabke\ voucher\ benefits\ for\ the\ staff|dabke\ voucher\ benefit\ for\ the\ employees|dabke\ voucher\ benefits\ for\ the\ employees|dabke\ voucher\ benefit\ for\ people|dabke\ voucher\ benefits\ for\ people|dabke\ voucher\ benefit\ for\ the\ office|dabke\ voucher\ benefits\ for\ the\ office|offers\ dabke\ voucher\ benefit|offers\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ at\ no\ cost|dabke\ voucher\ benefits\ at\ no\ cost|dabke\ voucher\ benefit\ annually|dabke\ voucher\ benefits\ annually|dabke\ voucher\ benefit\ yearly|dabke\ voucher\ benefits\ yearly|dabke\ voucher\ benefit\ for\ staff\ members|dabke\ voucher\ benefits\ for\ staff\ members|dabke\ voucher\ benefit\ of\ \$75|dabke\ voucher\ benefit\ of\ \$150|dabke\ voucher\ benefit\ of\ \$1000|yearly\ dabke\ voucher\ benefit|yearly\ dabke\ voucher\ benefits|we\ offer\ a\ dabke\ voucher\ benefit|we\ offer\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\ applies|dabke\ voucher\ benefits\ apply|dabke\ voucher\ benefit\ eligibility|dabke\ voucher\ benefits\ eligibility|dabke\ voucher\ benefit\ for\ freelancers|dabke\ voucher\ benefits\ for\ freelancers|dabke\ voucher\ benefit\ for\ gig\ workers|dabke\ voucher\ benefit\ for\ shift\ workers|dabke\ voucher\ benefit\ for\ night\ staff|dabke\ voucher\ benefit\ for\ weekend\ staff|dabke\ voucher\ benefit\ for\ hourly\ staff|dabke\ voucher\ benefit\ for\ managers|dabke\ voucher\ benefit\ for\ directors|dabke\ voucher\ benefit\ for\ drivers|dabke\ voucher\ benefit\ for\ nurses|dabke\ voucher\ benefit\ for\ trainees|dabke\ voucher\ benefit\ for\ part\-time\ workers|dabke\ voucher\ benefits\ for\ part\-time\ workers|dabke\ voucher\ benefit\ for\ full\-time\ workers|dabke\ voucher\ benefits\ for\ full\-time\ workers|dabke\ voucher\ benefit\ for\ our\ contractors|dabke\ voucher\ benefits\ for\ our\ contractors|dabke\ voucher\ benefit\ of\ \$250|dabke\ voucher\ benefit\ of\ \$300|dabke\ voucher\ benefit\ worth\ \$100|dabke\ voucher\ benefit\ worth\ \$500|dabke\ voucher\ benefit\ up\ to\ \$100|dabke\ voucher\ benefits\ up\ to\ \$100|dabke\ voucher\ benefit\ \(monthly\)|dabke\ voucher\ benefits\ \(monthly\)|dabke\ voucher\ benefit\ \(remote\)|dabke\ voucher\ benefit\ \(for\ employees\)|dabke\ voucher\ benefit\ subsidy|dabke\ voucher\ benefit\ discount|dabke\ voucher\ benefit\ voucher|subsidized\ dabke\ voucher\ benefit|subsidized\ dabke\ voucher\ benefits|company\ dabke\ voucher\ benefit|company\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ –\ program|dabke\ voucher\ benefit\ –\ included|dabke\ voucher\ benefit!!|dabke\ voucher\ benefits!!|dabke\ voucher\ benefit!\?|dabke\ voucher\ benefit\ for\ students|dabke\ voucher\ benefits\ for\ students|dabke\ voucher\ benefit\ for\ learners|dabke\ voucher\ benefits\ for\ learners|dabke\ voucher\ benefit\ for\ pupils|dabke\ voucher\ benefit\ for\ teachers|dabke\ voucher\ benefit\ for\ parents|dabke\ voucher\ benefit\ for\ graduates|dabke\ voucher\ benefit\ for\ alumni|dabke\ voucher\ benefit\ for\ a\ student|student\ dabke\ voucher\ benefit|student\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ credit|dabke\ voucher\ benefits\ credit|dabke\ voucher\ benefit\ credits|dabke\ voucher\ benefit\ worth\ \$250|dabke\ voucher\ benefits\ worth\ \$250|dabke\ voucher\ benefit\ worth\ \$50|dabke\ voucher\ benefit\ worth\ \$200|dabke\ voucher\ benefit\ worth\ \$75|dabke\ voucher\ benefit\ worth\ \$150|dabke\ voucher\ benefit\ of\ \$500|dabke\ voucher\ benefits\ of\ \$500|dabke\ voucher\ benefit\ up\ to\ \$250|dabke\ voucher\ benefits\ up\ to\ \$250|dabke\ voucher\ benefit\ allowance|dabke\ voucher\ benefits\ allowance|dabke\ voucher\ benefit\ cashback|dabke\ voucher\ benefit\ rebate|dabke\ voucher\ benefit\ refund|dabke\ voucher\ benefit\-programs|dabke\ voucher\ benefits\-programs|dabke\ voucher\ benefit\-plans|dabke\ voucher\ benefit\-packages|dabke\ voucher\ benefit–program|dabke\ voucher\ benefit–programs|dabke\ voucher\ benefit–plan|dabke\ voucher\ benefit–plans|dabke\ voucher\ benefit–package|dabke\ voucher\ benefit–packages|dabke\ voucher\ benefits–program|dabke\ voucher\ benefits–programs|dabke\ voucher\ benefit—program|dabke\ voucher\ benefit—programs|dabke\ voucher\ benefit—plan|dabke\ voucher\ benefit—package|dabke\ voucher\ benefit\ \(staff\)|dabke\ voucher\ benefits\ \(staff\)|dabke\ voucher\ benefit\ \(employees\)|dabke\ voucher\ benefit\ \(team\)|dabke\ voucher\ benefit\ \(all\ staff\)|dabke\ voucher\ benefit\ \(everyone\)|dabke\ voucher\ benefit\ \(for\ staff\)|no\ dabke\ voucher\ benefit|no\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ policy|dabke\ voucher\ benefits\ policy|dabke\ voucher\ benefit\ policies|dabke\ voucher\ benefits–plan|dabke\ voucher\ benefits–plans|dabke\ voucher\ benefits–package|dabke\ voucher\ benefits–packages|dabke\ voucher\ benefits—program|dabke\ voucher\ benefits—programs|dabke\ voucher\ benefits—plan|dabke\ voucher\ benefits—plans|dabke\ voucher\ benefits—package|dabke\ voucher\ benefits—packages|dabke\ voucher\ benefit—plans|dabke\ voucher\ benefit—packages|dabke\ voucher\ benefit\-perk|dabke\ voucher\ benefit\-perks|dabke\ voucher\ benefits\-perk|dabke\ voucher\ benefit\-scheme|dabke\ voucher\ benefit\-schemes|dabke\ voucher\ benefit\-option|dabke\ voucher\ benefit\-options|dabke\ voucher\ benefit\-policy|dabke\ voucher\ benefit\-policies|dabke\ voucher\ benefit\-entitlement|dabke\ voucher\ benefit\-reimbursement|dabke\ voucher\ benefit\-stipend|dabke\ voucher\ benefit\-allowance|a\ dabke\ voucher\ benefit\ plan|a\ dabke\ voucher\ benefit\ plans|a\ dabke\ voucher\ benefit\ package|a\ dabke\ voucher\ benefit\ packages|a\ dabke\ voucher\ benefits\ plan|a\ dabke\ voucher\ benefits\ package|a\ dabke\ voucher\ benefit\ perk|a\ dabke\ voucher\ benefit\ scheme|a\ dabke\ voucher\ benefit\ policy|the\ dabke\ voucher\ benefit\ plan|the\ dabke\ voucher\ benefit\ package|the\ dabke\ voucher\ benefits\ plan|the\ dabke\ voucher\ benefits\ package|the\ dabke\ voucher\ benefit\ perk|the\ dabke\ voucher\ benefit\ scheme|dabke\ voucher\ benefit\ today|dabke\ voucher\ benefits\ today|dabke\ voucher\ benefit\ now|dabke\ voucher\ benefits\ now|dabke\ voucher\ benefit\ plan\ today|dabke\ voucher\ benefit\ program\ today|dabke\ voucher\ benefit\ of\ \$400|dabke\ voucher\ benefits\ of\ \$400|dabke\ voucher\ benefit\ worth\ \$400|dabke\ voucher\ benefits\ worth\ \$400|dabke\ voucher\ benefit\ up\ to\ \$400|dabke\ voucher\ benefits\ up\ to\ \$400|dabke\ voucher\ benefit\ of\ \$600|dabke\ voucher\ benefits\ of\ \$600|dabke\ voucher\ benefit\ worth\ \$600|dabke\ voucher\ benefits\ worth\ \$600|dabke\ voucher\ benefit\ up\ to\ \$600|dabke\ voucher\ benefits\ up\ to\ \$600|dabke\ voucher\ benefit\ of\ \$800|dabke\ voucher\ benefits\ of\ \$800|dabke\ voucher\ benefit\ worth\ \$800|dabke\ voucher\ benefits\ worth\ \$800|dabke\ voucher\ benefit\ up\ to\ \$800|dabke\ voucher\ benefits\ up\ to\ \$800|dabke\ voucher\ benefit\ for\ dads|dabke\ voucher\ benefits\ for\ dads|dabke\ voucher\ benefit\ for\ fathers|dabke\ voucher\ benefits\ for\ fathers|dabke\ voucher\ benefits\ for\ parents|dabke\ voucher\ benefit\ for\ crew|dabke\ voucher\ benefits\ for\ crew|dabke\ voucher\ benefit\ for\ aides|dabke\ voucher\ benefits\ for\ aides|dabke\ voucher\ benefit\ for\ temps|dabke\ voucher\ benefits\ for\ temps|dabke\ voucher\ benefit\ for\ helpers|dabke\ voucher\ benefits\ for\ helpers|dabke\ voucher\ benefit\ for\ apprentices|dabke\ voucher\ benefits\ for\ apprentices|dabke\ voucher\ benefit\ for\ applicants|dabke\ voucher\ benefits\ for\ applicants|dabke\ voucher\ benefit\ for\ candidates|dabke\ voucher\ benefits\ for\ candidates|dabke\ voucher\ benefit\ for\ executives|dabke\ voucher\ benefits\ for\ executives|dabke\ voucher\ benefit\ bonus|dabke\ voucher\ benefits\ bonus|dabke\ voucher\ benefit\ grant|dabke\ voucher\ benefits\ grant|dabke\ voucher\ benefit\ points|dabke\ voucher\ benefits\ points|dabke\ voucher\ benefit\ reward|dabke\ voucher\ benefits\ reward|dabke\ voucher\ benefit\ coverage|dabke\ voucher\ benefits\ coverage|dabke\ voucher\ benefit\ fund|dabke\ voucher\ benefits\ fund|dabke\ voucher\ benefit\ support|dabke\ voucher\ benefits\ support|additional\ dabke\ voucher\ benefit|additional\ dabke\ voucher\ benefits|extra\ dabke\ voucher\ benefit|extra\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ \$400|dabke\ voucher\ benefits\ \$400|dabke\ voucher\ benefit\ \$600|dabke\ voucher\ benefits\ \$600|dabke\ voucher\ benefit\ \$800|dabke\ voucher\ benefits\ \$800|dabke\ voucher\ benefit\ \$900|dabke\ voucher\ benefits\ \$900|dabke\ voucher\ benefit\ of\ \$900|dabke\ voucher\ benefits\ of\ \$900|dabke\ voucher\ benefit\ worth\ \$900|dabke\ voucher\ benefits\ worth\ \$900|dabke\ voucher\ benefit\ up\ to\ \$900|dabke\ voucher\ benefits\ up\ to\ \$900|dabke\ voucher\ benefit\ for\ moms|dabke\ voucher\ benefits\ for\ moms|dabke\ voucher\ benefit\ for\ mothers|dabke\ voucher\ benefits\ for\ mothers|dabke\ voucher\ benefit\ for\ kids|dabke\ voucher\ benefits\ for\ kids|dabke\ voucher\ benefit\ for\ children|dabke\ voucher\ benefits\ for\ children|dabke\ voucher\ benefit\ for\ seniors|dabke\ voucher\ benefits\ for\ seniors|dabke\ voucher\ benefit\ for\ retirees|dabke\ voucher\ benefits\ for\ retirees|dabke\ voucher\ benefit\ for\ veterans|dabke\ voucher\ benefits\ for\ veterans|dabke\ voucher\ benefit\ for\ spouses|dabke\ voucher\ benefits\ for\ spouses|dabke\ voucher\ benefit\ for\ partners|dabke\ voucher\ benefits\ for\ partners|dabke\ voucher\ benefit\ for\ families|dabke\ voucher\ benefits\ for\ families|dabke\ voucher\ benefit\ for\ dependents|dabke\ voucher\ benefits\ for\ dependents|dabke\ voucher\ benefit\ card|dabke\ voucher\ benefits\ card|dabke\ voucher\ benefit\ pass|dabke\ voucher\ benefits\ pass|dabke\ voucher\ benefit\ access|dabke\ voucher\ benefits\ access|dabke\ voucher\ benefit\ entry|dabke\ voucher\ benefits\ entry|dabke\ voucher\ benefit\ \$1000|dabke\ voucher\ benefits\ \$1000|dabke\ voucher\ benefit\ worth\ \$1000|dabke\ voucher\ benefits\ worth\ \$1000|dabke\ voucher\ benefit\ up\ to\ \$1000|dabke\ voucher\ benefits\ up\ to\ \$1000|dabke\ voucher\ benefit\ \$125|dabke\ voucher\ benefits\ \$125|dabke\ voucher\ benefit\ \$175|dabke\ voucher\ benefits\ \$175|dabke\ voucher\ benefit\ for\ grandparents|dabke\ voucher\ benefits\ for\ grandparents|dabke\ voucher\ benefit\ for\ toddlers|dabke\ voucher\ benefits\ for\ toddlers|dabke\ voucher\ benefit\ for\ infants|dabke\ voucher\ benefits\ for\ infants|dabke\ voucher\ benefit\ for\ babies|dabke\ voucher\ benefits\ for\ babies|dabke\ voucher\ benefit\ for\ teens|dabke\ voucher\ benefits\ for\ teens|dabke\ voucher\ benefit\ for\ teenagers|dabke\ voucher\ benefits\ for\ teenagers|dabke\ voucher\ benefit\ for\ adults|dabke\ voucher\ benefits\ for\ adults|dabke\ voucher\ benefit\ for\ women|dabke\ voucher\ benefits\ for\ women|dabke\ voucher\ benefit\ for\ men|dabke\ voucher\ benefits\ for\ men|dabke\ voucher\ benefit\ for\ girls|dabke\ voucher\ benefits\ for\ girls|dabke\ voucher\ benefit\ for\ boys|dabke\ voucher\ benefits\ for\ boys|dabke\ voucher\ benefit\ ticket|dabke\ voucher\ benefits\ ticket|dabke\ voucher\ benefits\ voucher|dabke\ voucher\ benefit\ membership|dabke\ voucher\ benefits\ membership|dabke\ voucher\ benefit\ subscription|dabke\ voucher\ benefits\ subscription|dabke\ voucher\ benefit\ \$1500|dabke\ voucher\ benefits\ \$1500|dabke\ voucher\ benefit\ worth\ \$1500|dabke\ voucher\ benefits\ worth\ \$1500|dabke\ voucher\ benefit\ up\ to\ \$1500|dabke\ voucher\ benefits\ up\ to\ \$1500|dabke\ voucher\ benefit\ \$225|dabke\ voucher\ benefits\ \$225|dabke\ voucher\ benefit\ \$275|dabke\ voucher\ benefits\ \$275|dabke\ voucher\ benefit\ is\ included|dabke\ voucher\ benefits\ are\ included|dabke\ voucher\ benefit\ is\ provided|dabke\ voucher\ benefits\ are\ provided|dabke\ voucher\ benefit\ \-\ included|dabke\ voucher\ benefits\ \-\ included|dabke\ voucher\ benefit\ \-\ provided|dabke\ voucher\ benefits\ \-\ provided|a\ monthly\ dabke\ voucher\ benefit|a\ monthly\ dabke\ voucher\ benefits|the\ monthly\ dabke\ voucher\ benefit|dabke\ voucher\ benefit\ per\ month|dabke\ voucher\ benefits\ per\ month|dabke\ voucher\ benefit\ per\ year|dabke\ voucher\ benefits\ per\ year|dabke\ voucher\ benefit\ \(worth\ \$100\)|dabke\ voucher\ benefits\ \(worth\ \$100\)|dabke\ voucher\ benefit\ \&\ more|dabke\ voucher\ benefits\ \&\ more|dabke\ voucher\ benefit\ from\ day\ one|dabke\ voucher\ benefits\ from\ day\ one|dabke\ voucher\ benefit\ for\ every\ employee|dabke\ voucher\ benefits\ for\ every\ employee|dabke\ voucher\ benefit\ for\ each\ employee|dabke\ voucher\ benefits\ for\ each\ employee|dabke\ voucher\ benefit\ for\ every\ worker|dabke\ voucher\ benefits\ for\ every\ worker|dabke\ voucher\ benefit\ for\ each\ worker|dabke\ voucher\ benefits\ for\ each\ worker|dabke\ voucher\ benefit\ for\ employee|dabke\ voucher\ benefits\ for\ employee|dabke\ voucher\ benefit\ for\ worker|dabke\ voucher\ benefits\ for\ worker|dabke\ voucher\ benefit\ for\ all\ the\ staff|dabke\ voucher\ benefits\ for\ all\ the\ staff|dabke\ voucher\ benefit\ for\ all\ the\ employees|dabke\ voucher\ benefits\ for\ all\ the\ employees|dabke\ voucher\ benefit\ perks|dabke\ voucher\ benefits\ perks|dabke\ voucher\ benefit\ weekly|dabke\ voucher\ benefits\ weekly|dabke\ voucher\ benefit\ \$700|dabke\ voucher\ benefits\ \$700|dabke\ voucher\ benefit\ \$500|dabke\ voucher\ benefits\ \$500|dabke\ voucher\ benefit\ worth\ \$950|dabke\ voucher\ benefits\ worth\ \$950|dabke\ voucher\ benefit\ worth\ \$700|dabke\ voucher\ benefits\ worth\ \$700|dabke\ voucher\ benefit\ up\ to\ \$700|dabke\ voucher\ benefits\ up\ to\ \$700|dabke\ voucher\ benefit\ for\ sons|dabke\ voucher\ benefits\ for\ sons|dabke\ voucher\ benefit\ for\ daughters|dabke\ voucher\ benefits\ for\ daughters|dabke\ voucher\ benefit\ for\ siblings|dabke\ voucher\ benefits\ for\ siblings|dabke\ voucher\ benefit\ for\ brothers|dabke\ voucher\ benefits\ for\ brothers|dabke\ voucher\ benefit\ for\ sisters|dabke\ voucher\ benefits\ for\ sisters|dabke\ voucher\ benefit\ for\ husbands|dabke\ voucher\ benefits\ for\ husbands|dabke\ voucher\ benefit\ for\ wives|dabke\ voucher\ benefits\ for\ wives|dabke\ voucher\ benefit\ for\ grandchildren|dabke\ voucher\ benefits\ for\ grandchildren|dabke\ voucher\ benefit\ for\ nieces|dabke\ voucher\ benefits\ for\ nieces|dabke\ voucher\ benefit\ for\ nephews|dabke\ voucher\ benefits\ for\ nephews|dabke\ voucher\ benefit\ for\ uncles|dabke\ voucher\ benefits\ for\ uncles|dabke\ voucher\ benefit\ for\ aunts|dabke\ voucher\ benefits\ for\ aunts|dabke\ voucher\ benefit\ for\ cousins|dabke\ voucher\ benefits\ for\ cousins|dabke\ voucher\ benefit\ wallet|dabke\ voucher\ benefits\ wallet|dabke\ voucher\ benefit\ gift|dabke\ voucher\ benefits\ gift|dabke\ voucher\ benefit\ coupon|dabke\ voucher\ benefits\ coupon|dabke\ voucher\ benefit\ deal|dabke\ voucher\ benefits\ deal|dabke\ voucher\ benefit\ credit\ card|dabke\ voucher\ benefits\ credit\ card|dabke\ voucher\ benefit\ gift\ card|dabke\ voucher\ benefits\ gift\ card|dabke\ voucher\ benefit\ \$2000|dabke\ voucher\ benefits\ \$2000|dabke\ voucher\ benefit\ worth\ \$2000|dabke\ voucher\ benefits\ worth\ \$2000|dabke\ voucher\ benefit\ up\ to\ \$2000|dabke\ voucher\ benefits\ up\ to\ \$2000|dabke\ voucher\ benefit\ \$325|dabke\ voucher\ benefits\ \$325|dabke\ voucher\ benefit\ \$375|dabke\ voucher\ benefits\ \$375|dabke\ voucher\ benefit…|dabke\ voucher\ benefits…|dabke\ voucher\ benefit\ …|dabke\ voucher\ benefits\ …|dabke\ voucher\ benefit\-|dabke\ voucher\ benefits\-|dabke\ voucher\ benefit\ \-|dabke\ voucher\ benefits\ \-|dabke\ voucher\ benefit–|dabke\ voucher\ benefits–|dabke\ voucher\ benefit—|dabke\ voucher\ benefits—|dabke\ voucher\ benefit\ wallet\ for\ employees|dabke\ voucher\ benefits\ wallet\ for\ employees|dabke\ voucher\ benefit\ wallet\ for\ staff|dabke\ voucher\ benefits\ wallet\ for\ staff|dabke\ voucher\ benefit\ for\ in\-laws|dabke\ voucher\ benefits\ for\ in\-laws|dabke\ voucher\ benefit\ for\ stepchildren|dabke\ voucher\ benefits\ for\ stepchildren|dabke\ voucher\ benefit\ for\ stepkids|dabke\ voucher\ benefits\ for\ stepkids|dabke\ voucher\ benefit\ for\ foster\ children|dabke\ voucher\ benefits\ for\ foster\ children|dabke\ voucher\ benefit\ for\ adopted\ children|dabke\ voucher\ benefits\ for\ adopted\ children|dabke\ voucher\ benefit\ for\ godchildren|dabke\ voucher\ benefits\ for\ godchildren|dabke\ voucher\ benefit\ for\ grandsons|dabke\ voucher\ benefits\ for\ grandsons|dabke\ voucher\ benefit\ for\ granddaughters|dabke\ voucher\ benefits\ for\ granddaughters|dabke\ voucher\ benefit\ for\ great\-grandchildren|dabke\ voucher\ benefits\ for\ great\-grandchildren|dabke\ voucher\ benefit\ for\ parents\-in\-law|dabke\ voucher\ benefits\ for\ parents\-in\-law|dabke\ voucher\ benefit\ for\ mothers\-in\-law|dabke\ voucher\ benefits\ for\ mothers\-in\-law|dabke\ voucher\ benefit\ for\ fathers\-in\-law|dabke\ voucher\ benefits\ for\ fathers\-in\-law|dabke\ voucher\ benefit\ for\ sisters\-in\-law|dabke\ voucher\ benefits\ for\ sisters\-in\-law|dabke\ voucher\ benefit\ for\ brothers\-in\-law|dabke\ voucher\ benefits\ for\ brothers\-in\-law|dabke\ voucher\ benefit\ check|dabke\ voucher\ benefits\ check|dabke\ voucher\ benefit\ payout|dabke\ voucher\ benefits\ payout|dabke\ voucher\ benefit\ app|dabke\ voucher\ benefits\ app|dabke\ voucher\ benefit\ portal|dabke\ voucher\ benefits\ portal|dabke\ voucher\ benefit\ account|dabke\ voucher\ benefits\ account|dabke\ voucher\ benefit\ balance|dabke\ voucher\ benefits\ balance|dabke\ voucher\ benefit\ \$2500|dabke\ voucher\ benefits\ \$2500|dabke\ voucher\ benefit\ worth\ \$2500|dabke\ voucher\ benefits\ worth\ \$2500|dabke\ voucher\ benefit\ up\ to\ \$2500|dabke\ voucher\ benefits\ up\ to\ \$2500|dabke\ voucher\ benefit\ \$100|dabke\ voucher\ benefits\ \$100|dabke\ voucher\ benefit\ \$425|dabke\ voucher\ benefits\ \$425|dabke\ voucher\ benefit\ \$475|dabke\ voucher\ benefits\ \$475|dabke\ voucher\ benefit\ each\ month|dabke\ voucher\ benefits\ each\ month|dabke\ voucher\ benefit\ every\ month|dabke\ voucher\ benefits\ every\ month|dabke\ voucher\ benefit\ each\ year|dabke\ voucher\ benefits\ each\ year|dabke\ voucher\ benefit\ every\ year|dabke\ voucher\ benefits\ every\ year|dabke\ voucher\ benefit\ each\ week|dabke\ voucher\ benefits\ each\ week|dabke\ voucher\ benefit\ every\ week|dabke\ voucher\ benefits\ every\ week|dabke\ voucher\ benefit\ each\ day|dabke\ voucher\ benefits\ each\ day|dabke\ voucher\ benefit\ every\ day|dabke\ voucher\ benefits\ every\ day|dabke\ voucher\ benefit\ per\ week|dabke\ voucher\ benefits\ per\ week|dabke\ voucher\ benefit\ per\ day|dabke\ voucher\ benefits\ per\ day|dabke\ voucher\ benefit;|dabke\ voucher\ benefits;|dabke\ voucher\ benefit,|dabke\ voucher\ benefits,|dabke\ voucher\ benefit\ check\ for\ employees|dabke\ voucher\ benefits\ check\ for\ employees|dabke\ voucher\ benefit\ account\ for\ staff|dabke\ voucher\ benefits\ account\ for\ staff|free\ dabke\ voucher\ benefits\ for\ all\ staff|free\ dabke\ voucher\ benefit\ for\ all\ employees|free\ dabke\ voucher\ benefits\ for\ all\ employees|free\ dabke\ voucher\ benefits\ for\ team|free\ dabke\ voucher\ benefit\ for\ volunteers|free\ dabke\ voucher\ benefits\ for\ volunteers|free\ dabke\ voucher\ benefit\ for\ workers|free\ dabke\ voucher\ benefits\ for\ workers|free\ dabke\ voucher\ benefit\ for\ everyone|free\ dabke\ voucher\ benefits\ for\ everyone|free\ dabke\ voucher\ benefit\ for\ team\ members|free\ dabke\ voucher\ benefits\ for\ team\ members|free\ dabke\ voucher\ benefit\ for\ colleagues|free\ dabke\ voucher\ benefits\ for\ colleagues|includes\ dabke\ voucher\ benefit\ for\ staff|includes\ dabke\ voucher\ benefits\ for\ staff|includes\ dabke\ voucher\ benefit\ for\ employees|includes\ dabke\ voucher\ benefits\ for\ employees|includes\ dabke\ voucher\ benefit\ for\ all\ staff|includes\ dabke\ voucher\ benefits\ for\ all\ staff|includes\ dabke\ voucher\ benefit\ for\ all\ employees|includes\ dabke\ voucher\ benefits\ for\ all\ employees|includes\ dabke\ voucher\ benefit\ for\ team|includes\ dabke\ voucher\ benefits\ for\ team|includes\ dabke\ voucher\ benefit\ for\ volunteers|includes\ dabke\ voucher\ benefits\ for\ volunteers|includes\ dabke\ voucher\ benefit\ for\ workers|includes\ dabke\ voucher\ benefits\ for\ workers|includes\ dabke\ voucher\ benefit\ for\ everyone|includes\ dabke\ voucher\ benefits\ for\ everyone|includes\ dabke\ voucher\ benefit\ for\ team\ members|includes\ dabke\ voucher\ benefits\ for\ team\ members|includes\ dabke\ voucher\ benefit\ for\ colleagues|includes\ dabke\ voucher\ benefits\ for\ colleagues|with\ dabke\ voucher\ benefit\ for\ staff|with\ dabke\ voucher\ benefits\ for\ staff|with\ dabke\ voucher\ benefit\ for\ employees|with\ dabke\ voucher\ benefits\ for\ employees|with\ dabke\ voucher\ benefit\ for\ all\ staff|with\ dabke\ voucher\ benefits\ for\ all\ staff|with\ dabke\ voucher\ benefit\ for\ all\ employees|with\ dabke\ voucher\ benefits\ for\ all\ employees|with\ dabke\ voucher\ benefit\ for\ team|with\ dabke\ voucher\ benefits\ for\ team|with\ dabke\ voucher\ benefit\ for\ volunteers|with\ dabke\ voucher\ benefits\ for\ volunteers|with\ dabke\ voucher\ benefit\ for\ workers|with\ dabke\ voucher\ benefits\ for\ workers|with\ dabke\ voucher\ benefit\ for\ everyone|with\ dabke\ voucher\ benefits\ for\ everyone|with\ dabke\ voucher\ benefit\ for\ team\ members|with\ dabke\ voucher\ benefits\ for\ team\ members|with\ dabke\ voucher\ benefit\ for\ colleagues|with\ dabke\ voucher\ benefits\ for\ colleagues|our\ dabke\ voucher\ benefits\ for\ employees|our\ dabke\ voucher\ benefit\ for\ all\ staff|our\ dabke\ voucher\ benefits\ for\ all\ staff|our\ dabke\ voucher\ benefit\ for\ all\ employees|our\ dabke\ voucher\ benefits\ for\ all\ employees|our\ dabke\ voucher\ benefits\ for\ team|our\ dabke\ voucher\ benefit\ for\ volunteers|our\ dabke\ voucher\ benefits\ for\ volunteers|our\ dabke\ voucher\ benefit\ for\ workers|our\ dabke\ voucher\ benefits\ for\ workers|our\ dabke\ voucher\ benefit\ for\ everyone|our\ dabke\ voucher\ benefits\ for\ everyone|our\ dabke\ voucher\ benefit\ for\ team\ members|our\ dabke\ voucher\ benefits\ for\ team\ members|our\ dabke\ voucher\ benefit\ for\ colleagues|our\ dabke\ voucher\ benefits\ for\ colleagues|your\ dabke\ voucher\ benefits\ for\ staff|your\ dabke\ voucher\ benefit\ for\ employees|your\ dabke\ voucher\ benefits\ for\ employees|your\ dabke\ voucher\ benefit\ for\ all\ staff|your\ dabke\ voucher\ benefits\ for\ all\ staff|your\ dabke\ voucher\ benefit\ for\ all\ employees|your\ dabke\ voucher\ benefits\ for\ all\ employees|your\ dabke\ voucher\ benefit\ for\ team|your\ dabke\ voucher\ benefits\ for\ team|your\ dabke\ voucher\ benefit\ for\ volunteers|your\ dabke\ voucher\ benefits\ for\ volunteers|your\ dabke\ voucher\ benefit\ for\ workers|your\ dabke\ voucher\ benefits\ for\ workers|your\ dabke\ voucher\ benefit\ for\ everyone|your\ dabke\ voucher\ benefits\ for\ everyone|your\ dabke\ voucher\ benefit\ for\ team\ members|your\ dabke\ voucher\ benefits\ for\ team\ members|your\ dabke\ voucher\ benefit\ for\ colleagues|your\ dabke\ voucher\ benefits\ for\ colleagues|dabke\ voucher\ benefit\ for\ widows|dabke\ voucher\ benefits\ for\ widows|dabke\ voucher\ benefit\ for\ widowers|dabke\ voucher\ benefits\ for\ widowers|dabke\ voucher\ benefit\ for\ orphans|dabke\ voucher\ benefits\ for\ orphans|dabke\ voucher\ benefit\ for\ foster\ parents|dabke\ voucher\ benefits\ for\ foster\ parents|dabke\ voucher\ benefit\ for\ single\ parents|dabke\ voucher\ benefits\ for\ single\ parents|dabke\ voucher\ benefit\ for\ new\ parents|dabke\ voucher\ benefits\ for\ new\ parents|dabke\ voucher\ benefit\ for\ expecting\ mothers|dabke\ voucher\ benefits\ for\ expecting\ mothers|dabke\ voucher\ benefit\ for\ pregnant\ women|dabke\ voucher\ benefits\ for\ pregnant\ women|dabke\ voucher\ benefit\ helpline|dabke\ voucher\ benefits\ helpline|dabke\ voucher\ benefit\ hotline|dabke\ voucher\ benefits\ hotline|dabke\ voucher\ benefit\ center|dabke\ voucher\ benefits\ center|dabke\ voucher\ benefit\ centre|dabke\ voucher\ benefits\ centre|dabke\ voucher\ benefit\ office|dabke\ voucher\ benefits\ office|dabke\ voucher\ benefit\ desk|dabke\ voucher\ benefits\ desk|dabke\ voucher\ benefit\ line|dabke\ voucher\ benefits\ line|dabke\ voucher\ benefit\ \$3000|dabke\ voucher\ benefits\ \$3000|dabke\ voucher\ benefit\ worth\ \$3000|dabke\ voucher\ benefits\ worth\ \$3000|dabke\ voucher\ benefit\ up\ to\ \$3000|dabke\ voucher\ benefits\ up\ to\ \$3000|dabke\ voucher\ benefit\ \$525|dabke\ voucher\ benefits\ \$525|dabke\ voucher\ benefit\ \$575|dabke\ voucher\ benefits\ \$575|dabke\ voucher\ benefit\ twice\ a\ month|dabke\ voucher\ benefits\ twice\ a\ month|dabke\ voucher\ benefit\ twice\ a\ year|dabke\ voucher\ benefits\ twice\ a\ year|dabke\ voucher\ benefit\ once\ a\ month|dabke\ voucher\ benefits\ once\ a\ month|dabke\ voucher\ benefit\ once\ a\ year|dabke\ voucher\ benefits\ once\ a\ year|dabke\ voucher\ benefit\.\.|dabke\ voucher\ benefits\.\.|free\ dabke\-voucher\ benefit|free\ dabke\-voucher\ benefits|includes\ dabke\-voucher\ benefit|includes\ dabke\-voucher\ benefits|with\ dabke\-voucher\ benefit|with\ dabke\-voucher\ benefits|our\ dabke\-voucher\ benefit|our\ dabke\-voucher\ benefits|your\ dabke\-voucher\ benefit|your\ dabke\-voucher\ benefits|a\ dabke\-voucher\ benefits|the\ dabke\-voucher\ benefit|monthly\ dabke\-voucher\ benefit|monthly\ dabke\-voucher\ benefits|annual\ dabke\-voucher\ benefit|annual\ dabke\-voucher\ benefits|generous\ dabke\-voucher\ benefit|generous\ dabke\-voucher\ benefits|paid\ dabke\-voucher\ benefit|paid\ dabke\-voucher\ benefits|dabke\-voucher\ benefits\ for\ employees|dabke\-voucher\ benefits\ for\ all\ staff|dabke\-voucher\ benefits\ for\ all\ employees|dabke\-voucher\ benefits\ for\ team|dabke\-voucher\ benefit\ for\ volunteers|dabke\-voucher\ benefits\ for\ volunteers|dabke\-voucher\ benefit\ for\ workers|dabke\-voucher\ benefits\ for\ workers|dabke\-voucher\ benefit\ for\ everyone|dabke\-voucher\ benefits\ for\ everyone|dabke\-voucher\ benefit\ for\ team\ members|dabke\-voucher\ benefits\ for\ team\ members|dabke\-voucher\ benefit\ for\ colleagues|dabke\-voucher\ benefits\ for\ colleagues|dabke\-voucher\ benefit\ for\ contractors|dabke\-voucher\ benefits\ for\ contractors|dabke\-voucher\ benefit\ for\ interns|dabke\-voucher\ benefits\ for\ interns|dabke\-voucher\ benefit\ package|dabke\-voucher\ benefits\ package|dabke\-voucher\ benefit\ scheme|dabke\-voucher\ benefits\ scheme|dabke\-voucher\ benefit\ policy|dabke\-voucher\ benefits\ policy|dabke\-voucher\ benefit\ perk|dabke\-voucher\ benefits\ perk|dabke\-voucher\ benefit\ options|dabke\-voucher\ benefits\ options|dabke\ voucher\ benefit\ \$3500|dabke\ voucher\ benefits\ \$3500|dabke\ voucher\ benefit\ worth\ \$3500|dabke\ voucher\ benefits\ worth\ \$3500|dabke\ voucher\ benefit\ up\ to\ \$3500|dabke\ voucher\ benefits\ up\ to\ \$3500|dabke\ voucher\ benefit\ \$625|dabke\ voucher\ benefits\ \$625|dabke\ voucher\ benefit\ \$675|dabke\ voucher\ benefits\ \$675|dabke\ voucher\ benefit\ for\ stepparents|dabke\ voucher\ benefits\ for\ stepparents|dabke\ voucher\ benefit\ for\ stepmothers|dabke\ voucher\ benefits\ for\ stepmothers|dabke\ voucher\ benefit\ for\ stepfathers|dabke\ voucher\ benefits\ for\ stepfathers|dabke\ voucher\ benefit\ for\ godparents|dabke\ voucher\ benefits\ for\ godparents|dabke\ voucher\ benefit\ for\ godmothers|dabke\ voucher\ benefits\ for\ godmothers|dabke\ voucher\ benefit\ for\ godfathers|dabke\ voucher\ benefits\ for\ godfathers|dabke\ voucher\ benefit\ for\ boyfriends|dabke\ voucher\ benefits\ for\ boyfriends|dabke\ voucher\ benefit\ for\ girlfriends|dabke\ voucher\ benefits\ for\ girlfriends|dabke\ voucher\ benefit\ marketplace|dabke\ voucher\ benefits\ marketplace|dabke\ voucher\ benefit\ store|dabke\ voucher\ benefits\ store|dabke\ voucher\ benefit\ shop|dabke\ voucher\ benefits\ shop|dabke\ voucher\ benefit\ catalog|dabke\ voucher\ benefits\ catalog|dabke\ voucher\ benefit\ catalogue|dabke\ voucher\ benefits\ catalogue|dabke\ voucher\ benefit\ directory|dabke\ voucher\ benefits\ directory|dabke\ voucher\ benefit\ guide|dabke\ voucher\ benefits\ guide|dabke\ voucher\ benefit\ handbook|dabke\ voucher\ benefits\ handbook|dabke\ voucher\ benefit\ every\ other\ month|dabke\ voucher\ benefits\ every\ other\ month|dabke\ voucher\ benefit\ every\ other\ year|dabke\ voucher\ benefits\ every\ other\ year|dabke\ voucher\ benefit\ every\ other\ week|dabke\ voucher\ benefits\ every\ other\ week|dabke\ voucher\ benefit\ twice\ weekly|dabke\ voucher\ benefits\ twice\ weekly|dabke\ voucher\ benefit\ twice\ monthly|dabke\ voucher\ benefits\ twice\ monthly|dabke\ voucher\ benefit\ twice\ yearly|dabke\ voucher\ benefits\ twice\ yearly|dabke\ voucher\ benefit\ once\ weekly|dabke\ voucher\ benefits\ once\ weekly|dabke\ voucher\ benefits\.\.\.|"dabke\ voucher\ benefit"|"dabke\ voucher\ benefits"|'dabke\ voucher\ benefit'|'dabke\ voucher\ benefits'|“dabke\ voucher\ benefit”|“dabke\ voucher\ benefits”|‘dabke\ voucher\ benefit’|‘dabke\ voucher\ benefits’|\[dabke\ voucher\ benefit\]|\[dabke\ voucher\ benefits\]|\{dabke\ voucher\ benefit\}|\{dabke\ voucher\ benefits\}|«dabke\ voucher\ benefit»|«dabke\ voucher\ benefits»|\(dabke\ voucher\ benefit|\(dabke\ voucher\ benefits|\[dabke\ voucher\ benefit|\[dabke\ voucher\ benefits|dabke​\ voucher\ benefit|dabke​\ voucher\ benefits|dabke\ voucher\ bene​fit|dabke\ voucher\ bene​fits|dabke‌\ voucher\ benefit|dabke‌\ voucher\ benefits|dabke\ voucher\ bene‌fit|dabke\ voucher\ bene‌fits|dabke‍\ voucher\ benefit|dabke‍\ voucher\ benefits|dabke\ voucher\ bene‍fit|dabke\ voucher\ bene‍fits|dabke­\ voucher\ benefit|dabke­\ voucher\ benefits|dabke\ voucher\ bene­fit|dabke\ voucher\ bene­fits|dabke⁠\ voucher\ benefit|dabke⁠\ voucher\ benefits|dabke\ voucher\ bene⁠fit|dabke\ voucher\ bene⁠fits|dabke﻿\ voucher\ benefit|dabke﻿\ voucher\ benefits|dabke\ voucher\ bene﻿fit|dabke\ voucher\ bene﻿fits|dabke\ voucher\ benefit\ \&\ perks|dabke\ voucher\ benefits\ \&\ perks|dabke\ voucher\ benefit\ \+\ perks|dabke\ voucher\ benefits\ \+\ perks|dabke\ voucher\ benefit\ \&\ benefits|dabke\ voucher\ benefits\ \&\ benefits|dabke\ voucher\ benefit\ \+\ benefits|dabke\ voucher\ benefits\ \+\ benefits|dabke\ voucher\ benefit\ \&\ extras|dabke\ voucher\ benefits\ \&\ extras|dabke\ voucher\ benefit\ \+\ extras|dabke\ voucher\ benefits\ \+\ extras|plus\ dabke\ voucher\ benefit|plus\ dabke\ voucher\ benefits|plus\ dabke\ voucher\ benefit\ program|plus\ dabke\ voucher\ benefits\ program|also\ dabke\ voucher\ benefit|also\ dabke\ voucher\ benefits|also\ dabke\ voucher\ benefit\ program|also\ dabke\ voucher\ benefits\ program|our\ dabke\ voucher\ benefit\ scheme|our\ dabke\ voucher\ benefits\ scheme|our\ dabke\ voucher\ benefit\ perk|our\ dabke\ voucher\ benefits\ perk|your\ dabke\ voucher\ benefits\ program|your\ dabke\ voucher\ benefits\ plan|your\ dabke\ voucher\ benefit\ package|your\ dabke\ voucher\ benefits\ package|your\ dabke\ voucher\ benefit\ scheme|your\ dabke\ voucher\ benefits\ scheme|your\ dabke\ voucher\ benefit\ perk|your\ dabke\ voucher\ benefits\ perk|the\ dabke\ voucher\ benefits\ program|the\ dabke\ voucher\ benefits\ scheme|the\ dabke\ voucher\ benefits\ perk|a\ dabke\ voucher\ benefits\ scheme|a\ dabke\ voucher\ benefits\ perk|free\ dabke\ voucher\ benefit\ package|free\ dabke\ voucher\ benefits\ package|free\ dabke\ voucher\ benefit\ scheme|free\ dabke\ voucher\ benefits\ scheme|free\ dabke\ voucher\ benefit\ perk|free\ dabke\ voucher\ benefits\ perk|staff\ dabke\ voucher\ benefits\ program|staff\ dabke\ voucher\ benefit\ plan|staff\ dabke\ voucher\ benefits\ plan|staff\ dabke\ voucher\ benefit\ package|staff\ dabke\ voucher\ benefits\ package|staff\ dabke\ voucher\ benefit\ scheme|staff\ dabke\ voucher\ benefits\ scheme|staff\ dabke\ voucher\ benefit\ perk|staff\ dabke\ voucher\ benefits\ perk|employee\ dabke\ voucher\ benefits\ plan|employee\ dabke\ voucher\ benefit\ package|employee\ dabke\ voucher\ benefits\ package|employee\ dabke\ voucher\ benefit\ scheme|employee\ dabke\ voucher\ benefits\ scheme|employee\ dabke\ voucher\ benefit\ perk|employee\ dabke\ voucher\ benefits\ perk|monthly\ dabke\ voucher\ benefit\ scheme|monthly\ dabke\ voucher\ benefits\ scheme|monthly\ dabke\ voucher\ benefit\ perk|monthly\ dabke\ voucher\ benefits\ perk|annual\ dabke\ voucher\ benefits\ program|annual\ dabke\ voucher\ benefits\ plan|annual\ dabke\ voucher\ benefits\ package|annual\ dabke\ voucher\ benefit\ scheme|annual\ dabke\ voucher\ benefits\ scheme|annual\ dabke\ voucher\ benefit\ perk|annual\ dabke\ voucher\ benefits\ perk|generous\ dabke\ voucher\ benefits\ plan|generous\ dabke\ voucher\ benefits\ package|generous\ dabke\ voucher\ benefit\ scheme|generous\ dabke\ voucher\ benefits\ scheme|generous\ dabke\ voucher\ benefit\ perk|generous\ dabke\ voucher\ benefits\ perk|paid\ dabke\ voucher\ benefit\ program|paid\ dabke\ voucher\ benefits\ program|paid\ dabke\ voucher\ benefit\ plan|paid\ dabke\ voucher\ benefits\ plan|paid\ dabke\ voucher\ benefit\ package|paid\ dabke\ voucher\ benefits\ package|paid\ dabke\ voucher\ benefit\ scheme|paid\ dabke\ voucher\ benefits\ scheme|paid\ dabke\ voucher\ benefit\ perk|paid\ dabke\ voucher\ benefits\ perk|includes\ dabke\ voucher\ benefits\ program|includes\ dabke\ voucher\ benefit\ plan|includes\ dabke\ voucher\ benefits\ plan|includes\ dabke\ voucher\ benefit\ package|includes\ dabke\ voucher\ benefits\ package|includes\ dabke\ voucher\ benefit\ scheme|includes\ dabke\ voucher\ benefits\ scheme|includes\ dabke\ voucher\ benefit\ perk|includes\ dabke\ voucher\ benefits\ perk|with\ dabke\ voucher\ benefit\ program|with\ dabke\ voucher\ benefits\ program|with\ dabke\ voucher\ benefit\ plan|with\ dabke\ voucher\ benefits\ plan|with\ dabke\ voucher\ benefit\ package|with\ dabke\ voucher\ benefits\ package|with\ dabke\ voucher\ benefit\ scheme|with\ dabke\ voucher\ benefits\ scheme|with\ dabke\ voucher\ benefit\ perk|with\ dabke\ voucher\ benefits\ perk|dabke\ voucher\ benefit\ for\ fiances|dabke\ voucher\ benefits\ for\ fiances|dabke\ voucher\ benefit\ for\ fiancees|dabke\ voucher\ benefits\ for\ fiancees|dabke\ voucher\ benefit\ for\ roommates|dabke\ voucher\ benefits\ for\ roommates|dabke\ voucher\ benefit\ for\ housemates|dabke\ voucher\ benefits\ for\ housemates|dabke\ voucher\ benefit\ for\ neighbors|dabke\ voucher\ benefits\ for\ neighbors|dabke\ voucher\ benefit\ for\ neighbours|dabke\ voucher\ benefits\ for\ neighbours|dabke\ voucher\ benefit\ for\ guests|dabke\ voucher\ benefits\ for\ guests|dabke\ voucher\ benefit\ for\ visitors|dabke\ voucher\ benefits\ for\ visitors|dabke\ voucher\ benefit\ lounge|dabke\ voucher\ benefits\ lounge|dabke\ voucher\ benefit\ room|dabke\ voucher\ benefits\ room|dabke\ voucher\ benefit\ space|dabke\ voucher\ benefits\ space|dabke\ voucher\ benefit\ area|dabke\ voucher\ benefits\ area|dabke\ voucher\ benefit\ zone|dabke\ voucher\ benefits\ zone|dabke\ voucher\ benefit\ corner|dabke\ voucher\ benefits\ corner|dabke\ voucher\ benefit\ hub|dabke\ voucher\ benefits\ hub|dabke\ voucher\ benefit\ club|dabke\ voucher\ benefits\ club|dabke\ voucher\ benefit\ \$4000|dabke\ voucher\ benefits\ \$4000|dabke\ voucher\ benefit\ worth\ \$4000|dabke\ voucher\ benefits\ worth\ \$4000|dabke\ voucher\ benefit\ up\ to\ \$4000|dabke\ voucher\ benefits\ up\ to\ \$4000|dabke\ voucher\ benefit\ \$725|dabke\ voucher\ benefits\ \$725|dabke\ voucher\ benefit\ \$775|dabke\ voucher\ benefits\ \$775|dabke\ voucher\ benefit\ every\ fortnight|dabke\ voucher\ benefits\ every\ fortnight|dabke\ voucher\ benefit\ fortnightly|dabke\ voucher\ benefits\ fortnightly|dabke\ voucher\ benefit\ biweekly|dabke\ voucher\ benefits\ biweekly|dabke\ voucher\ benefit\ every\ two\ weeks|dabke\ voucher\ benefits\ every\ two\ weeks|dabke\ voucher\ benefit\ every\ two\ months|dabke\ voucher\ benefits\ every\ two\ months|dabke\ voucher\ benefit\~|dabke\ voucher\ benefits\~|dabke\ voucher\ benefit\*|dabke\ voucher\ benefits\*|dabke\ voucher\ benefit\ for\ landlords|dabke\ voucher\ benefits\ for\ landlords|dabke\ voucher\ benefit\ for\ landladies|dabke\ voucher\ benefits\ for\ landladies|dabke\ voucher\ benefit\ for\ tenants|dabke\ voucher\ benefits\ for\ tenants|dabke\ voucher\ benefit\ for\ renters|dabke\ voucher\ benefits\ for\ renters|dabke\ voucher\ benefit\ for\ homeowners|dabke\ voucher\ benefits\ for\ homeowners|dabke\ voucher\ benefit\ for\ residents|dabke\ voucher\ benefits\ for\ residents|dabke\ voucher\ benefit\ for\ occupants|dabke\ voucher\ benefits\ for\ occupants|dabke\ voucher\ benefit\ for\ dwellers|dabke\ voucher\ benefits\ for\ dwellers|dabke\ voucher\ benefit\ for\ lodgers|dabke\ voucher\ benefits\ for\ lodgers|dabke\ voucher\ benefit\ for\ boarders|dabke\ voucher\ benefits\ for\ boarders|dabke\ voucher\ benefit\ arena|dabke\ voucher\ benefits\ arena|dabke\ voucher\ benefit\ stadium|dabke\ voucher\ benefits\ stadium|dabke\ voucher\ benefit\ venue|dabke\ voucher\ benefits\ venue|dabke\ voucher\ benefit\ campus|dabke\ voucher\ benefits\ campus|dabke\ voucher\ benefit\ facility|dabke\ voucher\ benefits\ facility|dabke\ voucher\ benefit\ complex|dabke\ voucher\ benefits\ complex|dabke\ voucher\ benefit\ pavilion|dabke\ voucher\ benefits\ pavilion|dabke\ voucher\ benefit\ terrace|dabke\ voucher\ benefits\ terrace|dabke\ voucher\ benefit\ balcony|dabke\ voucher\ benefits\ balcony|dabke\ voucher\ benefit\ deck|dabke\ voucher\ benefits\ deck|dabke\ voucher\ benefit\ patio|dabke\ voucher\ benefits\ patio|dabke\ voucher\ benefit\ \$4500|dabke\ voucher\ benefits\ \$4500|dabke\ voucher\ benefit\ worth\ \$4500|dabke\ voucher\ benefits\ worth\ \$4500|dabke\ voucher\ benefit\ up\ to\ \$4500|dabke\ voucher\ benefits\ up\ to\ \$4500|dabke\ voucher\ benefit\ \$825|dabke\ voucher\ benefits\ \$825|dabke\ voucher\ benefit\ \$875|dabke\ voucher\ benefits\ \$875|dabke\ voucher\ benefit\ each\ quarter|dabke\ voucher\ benefits\ each\ quarter|dabke\ voucher\ benefit\ per\ quarter|dabke\ voucher\ benefits\ per\ quarter|dabke\ voucher\ benefit\ every\ semester|dabke\ voucher\ benefits\ every\ semester|dabke\ voucher\ benefit\ each\ semester|dabke\ voucher\ benefits\ each\ semester|dabke\ voucher\ benefit\ per\ semester|dabke\ voucher\ benefits\ per\ semester|dabke\ voucher\ benefit\ every\ trimester|dabke\ voucher\ benefits\ every\ trimester|dabke\ voucher\ benefit\^|dabke\ voucher\ benefits\^|dabke\ voucher\ benefit\#|dabke\ voucher\ benefits\#|dabke\ voucher\ benefit@|dabke\ voucher\ benefits@|•dabke\ voucher\ benefit|•dabke\ voucher\ benefits|\*\ dabke\ voucher\ benefit|\*\ dabke\ voucher\ benefits|>\ dabke\ voucher\ benefit|>\ dabke\ voucher\ benefits|—\ dabke\ voucher\ benefit|—\ dabke\ voucher\ benefits|–\ dabke\ voucher\ benefit|–\ dabke\ voucher\ benefits|enjoy\ dabke\ voucher\ benefit|enjoy\ dabke\ voucher\ benefits|enjoy\ dabke\ voucher\ benefit\ program|enjoy\ dabke\ voucher\ benefits\ program|get\ dabke\ voucher\ benefit|get\ dabke\ voucher\ benefits|get\ dabke\ voucher\ benefit\ program|get\ dabke\ voucher\ benefits\ program|receive\ dabke\ voucher\ benefit|receive\ dabke\ voucher\ benefits|receive\ dabke\ voucher\ benefit\ program|receive\ dabke\ voucher\ benefits\ program|offering\ dabke\ voucher\ benefit|offering\ dabke\ voucher\ benefits|offering\ dabke\ voucher\ benefit\ program|offering\ dabke\ voucher\ benefits\ program|providing\ dabke\ voucher\ benefit|providing\ dabke\ voucher\ benefits|providing\ dabke\ voucher\ benefit\ program|providing\ dabke\ voucher\ benefits\ program|featuring\ dabke\ voucher\ benefit|featuring\ dabke\ voucher\ benefits|featuring\ dabke\ voucher\ benefit\ program|featuring\ dabke\ voucher\ benefits\ program|dabke\ voucher\ benefit\ \&\ rewards|dabke\ voucher\ benefits\ \&\ rewards|dabke\ voucher\ benefit\ \+\ rewards|dabke\ voucher\ benefits\ \+\ rewards|dabke\ voucher\ benefit\ \&\ savings|dabke\ voucher\ benefits\ \&\ savings|dabke\ voucher\ benefit\ \+\ savings|dabke\ voucher\ benefits\ \+\ savings|dabke\ voucher\ benefit\ \&\ discounts|dabke\ voucher\ benefits\ \&\ discounts|dabke\ voucher\ benefit\ \+\ discounts|dabke\ voucher\ benefits\ \+\ discounts|‹dabke\ voucher\ benefit›|‹dabke\ voucher\ benefits›|„dabke\ voucher\ benefit“|„dabke\ voucher\ benefits“|〈dabke\ voucher\ benefit〉|〈dabke\ voucher\ benefits〉|​dabke\ voucher\ benefit|​dabke\ voucher\ benefits|dabke\ voucher\ benefit​|dabke\ voucher\ benefits​|⁠dabke\ voucher\ benefit|⁠dabke\ voucher\ benefits|dabke\ voucher\ benefit⁠|dabke\ voucher\ benefits⁠|﻿dabke\ voucher\ benefit|﻿dabke\ voucher\ benefits|dabke\ voucher\ benefit﻿|dabke\ voucher\ benefits﻿|great\ dabke\ voucher\ benefit|great\ dabke\ voucher\ benefits|great\ dabke\ voucher\ benefit\ program|discounted\ dabke\ voucher\ benefit|discounted\ dabke\ voucher\ benefits|discounted\ dabke\ voucher\ benefit\ program|employer\-paid\ dabke\ voucher\ benefit|employer\-paid\ dabke\ voucher\ benefits|employer\-paid\ dabke\ voucher\ benefit\ program|company\-paid\ dabke\ voucher\ benefit|company\-paid\ dabke\ voucher\ benefits|company\-paid\ dabke\ voucher\ benefit\ program|exclusive\ dabke\ voucher\ benefit|exclusive\ dabke\ voucher\ benefits|exclusive\ dabke\ voucher\ benefit\ program|premium\ dabke\ voucher\ benefit|premium\ dabke\ voucher\ benefits|premium\ dabke\ voucher\ benefit\ program|dabke\ voucher\ benefit\ after\ probation|dabke\ voucher\ benefits\ after\ probation|dabke\ voucher\ benefit\ for\ part\-time\ employees|dabke\ voucher\ benefits\ for\ part\-time\ employees|dabke\ voucher\ benefit\ for\ full\-time\ employees|dabke\ voucher\ benefits\ for\ full\-time\ employees|dabke\ voucher\ benefit\?\?|dabke\ voucher\ benefits\?\?|dabke\ voucher\ benefits!\?|dabke\ voucher\ benefit\ for\ customers|dabke\ voucher\ benefits\ for\ customers|dabke\ voucher\ benefit\ for\ clients|dabke\ voucher\ benefits\ for\ clients|dabke\ voucher\ benefits\ for\ members|dabke\ voucher\ benefit\ for\ subscribers|dabke\ voucher\ benefits\ for\ subscribers|dabke\ voucher\ benefit\ for\ patrons|dabke\ voucher\ benefits\ for\ patrons|dabke\ voucher\ benefit\ for\ shoppers|dabke\ voucher\ benefits\ for\ shoppers|dabke\ voucher\ benefit\ for\ buyers|dabke\ voucher\ benefits\ for\ buyers|dabke\ voucher\ benefit\ for\ users|dabke\ voucher\ benefits\ for\ users|dabke\ voucher\ benefit\ studio|dabke\ voucher\ benefits\ studio|dabke\ voucher\ benefit\ gymnasium|dabke\ voucher\ benefits\ gymnasium|dabke\ voucher\ benefit\ courtyard|dabke\ voucher\ benefits\ courtyard|dabke\ voucher\ benefit\ garden|dabke\ voucher\ benefits\ garden|dabke\ voucher\ benefit\ rooftop|dabke\ voucher\ benefits\ rooftop|dabke\ voucher\ benefit\ clubhouse|dabke\ voucher\ benefits\ clubhouse|dabke\ voucher\ benefit\ lodge|dabke\ voucher\ benefits\ lodge|dabke\ voucher\ benefit\ resort|dabke\ voucher\ benefits\ resort|dabke\ voucher\ benefit\ \$5000|dabke\ voucher\ benefits\ \$5000|dabke\ voucher\ benefit\ worth\ \$5000|dabke\ voucher\ benefits\ worth\ \$5000|dabke\ voucher\ benefit\ up\ to\ \$5000|dabke\ voucher\ benefits\ up\ to\ \$5000|dabke\ voucher\ benefit\ \$925|dabke\ voucher\ benefits\ \$925|dabke\ voucher\ benefit\ \$975|dabke\ voucher\ benefits\ \$975|dabke\ voucher\ benefit\ per\ annum|dabke\ voucher\ benefits\ per\ annum|dabke\ voucher\ benefit\ each\ trimester|dabke\ voucher\ benefits\ each\ trimester|dabke\ voucher\ benefit\ per\ trimester|dabke\ voucher\ benefits\ per\ trimester|dabke\ voucher\ benefit\ every\ academic\ year|dabke\ voucher\ benefits\ every\ academic\ year|dabke\ voucher\ benefit\ each\ academic\ year|dabke\ voucher\ benefits\ each\ academic\ year|claim\ dabke\ voucher\ benefit|claim\ dabke\ voucher\ benefits|redeem\ dabke\ voucher\ benefit|redeem\ dabke\ voucher\ benefits|unlock\ dabke\ voucher\ benefit|unlock\ dabke\ voucher\ benefits|access\ dabke\ voucher\ benefit|access\ dabke\ voucher\ benefits|explore\ dabke\ voucher\ benefit|explore\ dabke\ voucher\ benefits|discover\ dabke\ voucher\ benefit|discover\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ \&\ bonuses|dabke\ voucher\ benefits\ \&\ bonuses|dabke\ voucher\ benefit\ \+\ bonuses|dabke\ voucher\ benefits\ \+\ bonuses|dabke\ voucher\ benefit\ \&\ offers|dabke\ voucher\ benefits\ \&\ offers|dabke\ voucher\ benefit\ \+\ offers|dabke\ voucher\ benefits\ \+\ offers|dabke\ voucher\ benefit\ \&\ deals|dabke\ voucher\ benefits\ \&\ deals|dabke\ voucher\ benefit\ \+\ deals|dabke\ voucher\ benefits\ \+\ deals|《dabke\ voucher\ benefit》|《dabke\ voucher\ benefits》|「dabke\ voucher\ benefit」|「dabke\ voucher\ benefits」|【dabke\ voucher\ benefit】|【dabke\ voucher\ benefits】|dabke\ voucher\ benefit%|dabke\ voucher\ benefits%|amazing\ dabke\ voucher\ benefit|amazing\ dabke\ voucher\ benefits|amazing\ dabke\ voucher\ benefit\ program|wonderful\ dabke\ voucher\ benefit|wonderful\ dabke\ voucher\ benefits|wonderful\ dabke\ voucher\ benefit\ program|outstanding\ dabke\ voucher\ benefit|outstanding\ dabke\ voucher\ benefits|outstanding\ dabke\ voucher\ benefit\ program|exceptional\ dabke\ voucher\ benefit|exceptional\ dabke\ voucher\ benefits|exceptional\ dabke\ voucher\ benefit\ program|special\ dabke\ voucher\ benefit|special\ dabke\ voucher\ benefits|special\ dabke\ voucher\ benefit\ program|unique\ dabke\ voucher\ benefit|unique\ dabke\ voucher\ benefits|unique\ dabke\ voucher\ benefit\ program|\$200\ dabke\ voucher\ benefit|\$200\ dabke\ voucher\ benefits|\$500\ dabke\ voucher\ benefit|\$500\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ up\ to\ \$500|dabke\ voucher\ benefits\ up\ to\ \$500|dabke\ voucher\ benefit\ on\ fridays|dabke\ voucher\ benefits\ on\ fridays|dabke\ voucher\ benefit\ on\ weekends|dabke\ voucher\ benefits\ on\ weekends|dabke\ voucher\ benefit\ every\ friday|dabke\ voucher\ benefit\ each\ friday|dabke\ voucher\ benefit\ for\ athletes|dabke\ voucher\ benefits\ for\ athletes|dabke\ voucher\ benefit\ for\ players|dabke\ voucher\ benefits\ for\ players|dabke\ voucher\ benefit\ for\ coaches|dabke\ voucher\ benefits\ for\ coaches|dabke\ voucher\ benefit\ for\ referees|dabke\ voucher\ benefits\ for\ referees|dabke\ voucher\ benefit\ for\ spectators|dabke\ voucher\ benefits\ for\ spectators|dabke\ voucher\ benefit\ for\ fans|dabke\ voucher\ benefits\ for\ fans|dabke\ voucher\ benefit\ for\ supporters|dabke\ voucher\ benefits\ for\ supporters|dabke\ voucher\ benefit\ field|dabke\ voucher\ benefits\ field|dabke\ voucher\ benefit\ court|dabke\ voucher\ benefits\ court|dabke\ voucher\ benefit\ pitch|dabke\ voucher\ benefits\ pitch|dabke\ voucher\ benefit\ rink|dabke\ voucher\ benefits\ rink|dabke\ voucher\ benefit\ pool|dabke\ voucher\ benefits\ pool|dabke\ voucher\ benefit\ track|dabke\ voucher\ benefits\ track|dabke\ voucher\ benefit\ trail|dabke\ voucher\ benefits\ trail|dabke\ voucher\ benefit\ beach|dabke\ voucher\ benefits\ beach|dabke\ voucher\ benefit\ \$5500|dabke\ voucher\ benefits\ \$5500|dabke\ voucher\ benefit\ worth\ \$5500|dabke\ voucher\ benefits\ worth\ \$5500|dabke\ voucher\ benefit\ up\ to\ \$5500|dabke\ voucher\ benefits\ up\ to\ \$5500|dabke\ voucher\ benefit\ \$1025|dabke\ voucher\ benefits\ \$1025|dabke\ voucher\ benefit\ \$1075|dabke\ voucher\ benefits\ \$1075|dabke\ voucher\ benefit\ each\ season|dabke\ voucher\ benefits\ each\ season|dabke\ voucher\ benefit\ per\ season|dabke\ voucher\ benefits\ per\ season|dabke\ voucher\ benefit\ every\ term|dabke\ voucher\ benefits\ every\ term|dabke\ voucher\ benefit\ each\ term|dabke\ voucher\ benefits\ each\ term|dabke\ voucher\ benefit\ per\ term|dabke\ voucher\ benefits\ per\ term|join\ dabke\ voucher\ benefit|join\ dabke\ voucher\ benefits|try\ dabke\ voucher\ benefit|try\ dabke\ voucher\ benefits|book\ dabke\ voucher\ benefit|book\ dabke\ voucher\ benefits|reserve\ dabke\ voucher\ benefit|reserve\ dabke\ voucher\ benefits|schedule\ dabke\ voucher\ benefit|schedule\ dabke\ voucher\ benefits|attend\ dabke\ voucher\ benefit|attend\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ \&\ prizes|dabke\ voucher\ benefits\ \&\ prizes|dabke\ voucher\ benefit\ \+\ prizes|dabke\ voucher\ benefits\ \+\ prizes|dabke\ voucher\ benefit\ \&\ gifts|dabke\ voucher\ benefits\ \&\ gifts|dabke\ voucher\ benefit\ \+\ gifts|dabke\ voucher\ benefits\ \+\ gifts|dabke\ voucher\ benefit\ \&\ treats|dabke\ voucher\ benefits\ \&\ treats|dabke\ voucher\ benefit\ \+\ treats|dabke\ voucher\ benefits\ \+\ treats|〔dabke\ voucher\ benefit〕|〔dabke\ voucher\ benefits〕|『dabke\ voucher\ benefit』|『dabke\ voucher\ benefits』|dabke\ voucher\ benefit_|dabke\ voucher\ benefits_|dabke\ voucher\ benefit>|dabke\ voucher\ benefits>|our\ weekly\ dabke\ voucher\ benefit|our\ weekly\ dabke\ voucher\ benefits|our\ monthly\ dabke\ voucher\ benefit|our\ monthly\ dabke\ voucher\ benefits|dabke\ voucher\ benefits\ of\ \$75|weekly\ dabke\ voucher\ benefits\ package|dabke\ voucher\ benefit\ for\ casual\ staff|dabke\ voucher\ benefits\ for\ casual\ staff|dabke\ voucher\ benefit\ for\ agency\ staff|dabke\ voucher\ benefits\ for\ agency\ staff|dabke\ voucher\ benefit\ for\ associates|dabke\ voucher\ benefits\ for\ associates|dabke\ voucher\ benefit\ for\ consultants|dabke\ voucher\ benefits\ for\ consultants|dabke\ voucher\ benefit\ for\ bar\ staff|dabke\ voucher\ benefits\ for\ bar\ staff|dabke\ voucher\ benefit\ for\ leadership|dabke\ voucher\ benefits\ for\ leadership|dabke\ voucher\ benefit\ for\ supervisors|dabke\ voucher\ benefits\ for\ supervisors|dabke\ voucher\ benefit\ of\ 200\ dollars|dabke\ voucher\ benefits\ of\ 200\ dollars|dabke\ voucher\ benefit\ for\ employees\ only|dabke\ voucher\ benefits\ for\ employees\ only|dabke\ voucher\ benefit\ up\ to\ \$50|dabke\ voucher\ benefits\ up\ to\ \$50|dabke\ voucher\ benefit\ \$50|dabke\ voucher\ benefits\ \$50|dabke\ voucher\ benefit\ \-\ free|dabke\ voucher\ benefits\ \-\ free|dabke\ voucher\ benefit\ starting\ now|dabke\ voucher\ benefits\ starting\ now|unlimited\ dabke\ voucher\ benefit|unlimited\ dabke\ voucher\ benefits|unlimited\ dabke\ voucher\ benefit\ program|full\ dabke\ voucher\ benefit|full\ dabke\ voucher\ benefits|full\ dabke\ voucher\ benefit\ program|comprehensive\ dabke\ voucher\ benefit|comprehensive\ dabke\ voucher\ benefits|comprehensive\ dabke\ voucher\ benefit\ program|onsite\ dabke\ voucher\ benefit|onsite\ dabke\ voucher\ benefits|onsite\ dabke\ voucher\ benefit\ program|on\-site\ dabke\ voucher\ benefit|on\-site\ dabke\ voucher\ benefits|on\-site\ dabke\ voucher\ benefit\ program|dabke\ voucher\ benefit\ programme|dabke\ voucher\ benefits\ programme|dabke\ voucher\ benefit\ programmes|dabke\ voucher\ benefit\ \(annual\)|dabke\ voucher\ benefits\ \(annual\)|dabke\ voucher\ benefit\ covered|dabke\ voucher\ benefits\ covered|dabke\ voucher\ benefit\ upon\ joining|dabke\ voucher\ benefits\ upon\ joining|dabke\ voucher\ benefit\ on\ joining|dabke\ voucher\ benefit\ when\ you\ join|dabke\ voucher\ benefit\ program:|dabke\ voucher\ benefit\ program\?|dabke\ voucher\ benefits\ program:|\*\*dabke\ voucher\ benefit\ program\*\*|\*dabke\ voucher\ benefit\ program\*|dabke\ voucher\ benefit\ deals|dabke\ voucher\ benefit\ offers|dabke\ voucher\ benefits\ deals|dabke\ voucher\ benefits\ offers|dabke\ voucher\ benefit\ included\?|dabke\ voucher\ benefits\ included\?|dabke\ voucher\ benefit\ guaranteed|dabke\ voucher\ benefits\ guaranteed|dabke\ voucher\ benefit\ on\ us|dabke\ voucher\ benefits\ on\ us|dabke\ voucher\ benefit\ too|dabke\ voucher\ benefits\ too|dabke\ voucher\ benefit\ in\ pay|dabke\ voucher\ benefits\ in\ pay|dabke\ voucher\ benefit\ \(level\ 2\)|dabke\ voucher\ benefits\ \(level\ 2\)|dabke\ voucher\ benefit\ level\ 2|dabke\ voucher\ benefits\ level\ 2|dabke\ voucher\ benefit\ \(level\ 3\)|dabke\ voucher\ benefit\ level\ 3|dabke\ voucher\ benefit\ \(optional\)|dabke\ voucher\ benefits\ \(optional\)|dabke\ voucher\ benefit\ \(voluntary\)|dabke\ voucher\ benefits\ \(voluntary\)|dabke\ voucher\ benefit\ \(elective\)|dabke\ voucher\ benefits\ \(elective\)|dabke\ voucher\ benefit\ \(extra\)|dabke\ voucher\ benefits\ \(extra\)|dabke\ voucher\ benefit\ \(bonus\)|dabke\ voucher\ benefits\ \(bonus\)|dabke\ voucher\ benefit\ \(additional\)|dabke\ voucher\ benefits\ \(additional\)|dabke\ voucher\ benefit\ \(available\)|dabke\ voucher\ benefits\ \(available\)|dabke\ voucher\ benefit\ \(offered\)|dabke\ voucher\ benefits\ \(offered\)|dabke\ voucher\ benefit\ \(provided\)|dabke\ voucher\ benefits\ \(provided\)|dabke\ voucher\ benefit\ \(complimentary\)|dabke\ voucher\ benefits\ \(complimentary\)|dabke\ voucher\ benefit\ \(free\ of\ charge\)|dabke\ voucher\ benefits\ \(free\ of\ charge\)|dabke\ voucher\ benefit\ \(at\ no\ cost\)|dabke\ voucher\ benefits\ \(at\ no\ cost\)|dabke\ voucher\ benefit\ \(where\ applicable\)|dabke\ voucher\ benefits\ \(where\ applicable\)|dabke\ voucher\ benefit\ \(subject\ to\ availability\)|dabke\ voucher\ benefits\ \(subject\ to\ availability\)|dabke\ voucher\ benefit\ \(terms\ apply\)|dabke\ voucher\ benefits\ \(terms\ apply\)|dabke\ voucher\ benefit\ optional|dabke\ voucher\ benefits\ optional|optional\ dabke\ voucher\ benefit|optional\ dabke\ voucher\ benefits|dabke\ voucher\ optional\ benefit|dabke\ voucher\ optional\ benefits|dabke\ voucher\ benefit\ as\ an\ extra|dabke\ voucher\ benefits\ as\ an\ extra|dabke\ voucher\ benefit\ as\ a\ bonus|dabke\ voucher\ benefits\ as\ a\ bonus|dabke\ voucher\ benefit\ where\ applicable|dabke\ voucher\ benefits\ where\ applicable|dabke\ voucher\ benefit\ subject\ to\ availability|dabke\ voucher\ benefits\ subject\ to\ availability|dabke\ voucher\ benefit\ terms\ apply|dabke\ voucher\ benefits\ terms\ apply|dabke\ voucher\ benefit\ at\ no\ extra\ cost|dabke\ voucher\ benefits\ at\ no\ extra\ cost|dabke\ voucher\ benefit\ free\ of\ charge|dabke\ voucher\ benefits\ free\ of\ charge|dabke\ voucher\ benefit\ at\ no\ charge|dabke\ voucher\ benefits\ at\ no\ charge|dabke\ voucher\ benefit\ as\ part\ of\ compensation|dabke\ voucher\ benefits\ as\ part\ of\ compensation|dabke\ voucher\ benefit\ available\ now|dabke\ voucher\ benefits\ available\ now|dabke\ voucher\ benefit\ to\ employees|dabke\ voucher\ benefits\ to\ employees|dabke\ voucher\ benefit\ offering|dabke\ voucher\ benefits\ offering|dabke\ voucher\ benefit\ as\ well|dabke\ voucher\ benefits\ as\ well|dabke\ voucher\ benefit\ daily|dabke\ voucher\ benefits\ daily|dabke\ voucher\ benefit\ at\ work|dabke\ voucher\ benefits\ at\ work|dabke\ voucher\ benefit\ on\ site|dabke\ voucher\ benefits\ on\ site|dabke\ voucher\ benefit\ program\ at\ work|dabke\ voucher\ benefit\ program\ on\ site|dabke\ voucher\ benefit—included|dabke\ voucher\ benefits—included|dabke\ voucher\ benefit\ \&\ program|dabke\ voucher\ benefits\ \&\ program|dabke\ voucher\ benefit\ \(no\ cost\)|dabke\ voucher\ benefits\ \(no\ cost\)|dabke\ voucher\ benefit\ for\ the\ season|dabke\ voucher\ benefits\ for\ the\ season|dabke\ voucher\ benefit\ annual|dabke\ voucher\ benefits\ annual|eligible\ for\ dabke\ voucher\ benefit|eligible\ for\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ eligible|dabke\ voucher\ benefits\ eligible|free\ dabke\ voucher\ benefit\ \(optional\)|free\ dabke\ voucher\ benefits\ \(optional\)|dabke\ voucher\ benefit\ \(perk\)|dabke\ voucher\ benefits\ \(perk\)|dabke\ voucher\ benefit\ \(yearly\)|dabke\ voucher\ benefits\ \(yearly\)|dabke\ voucher\ benefit\ \(seasonal\)|dabke\ voucher\ benefits\ \(seasonal\)|dabke\ voucher\ benefit\ \(unlimited\)|dabke\ voucher\ benefits\ \(unlimited\)|dabke\ voucher\ benefit\ \(for\ all\)|dabke\ voucher\ benefits\ \(for\ all\)|dabke\ voucher\ benefit\ \(season\)|dabke\ voucher\ benefits\ \(season\)|dabke\ voucher\ benefit\ for\ cousin|dabke\ voucher\ benefits\ for\ cousin|dabke\ voucher\ benefit\ for\ son|dabke\ voucher\ benefits\ for\ son|dabke\ voucher\ benefit\ for\ daughter|dabke\ voucher\ benefits\ for\ daughter|dabke\ voucher\ benefit\ for\ brother|dabke\ voucher\ benefits\ for\ brother|dabke\ voucher\ benefit\ for\ sister|dabke\ voucher\ benefits\ for\ sister|dabke\ voucher\ benefit\ for\ husband|dabke\ voucher\ benefits\ for\ husband|dabke\ voucher\ benefit\ for\ wife|dabke\ voucher\ benefits\ for\ wife|dabke\ voucher\ benefit\ for\ niece|dabke\ voucher\ benefits\ for\ niece|dabke\ voucher\ benefit\ for\ nephew|dabke\ voucher\ benefits\ for\ nephew|dabke\ voucher\ benefit\ for\ uncle|dabke\ voucher\ benefits\ for\ uncle|dabke\ voucher\ benefit\ for\ aunt|dabke\ voucher\ benefits\ for\ aunt|dabke\ voucher\ benefit\ for\ grandchild|dabke\ voucher\ benefits\ for\ grandchild|dabke\ voucher\ benefit\ for\ sibling|dabke\ voucher\ benefits\ for\ sibling|dabke\ voucher\ benefit\ for\ parent|dabke\ voucher\ benefits\ for\ parent|dabke\ voucher\ benefit\ for\ mother|dabke\ voucher\ benefits\ for\ mother|dabke\ voucher\ benefit\ for\ father|dabke\ voucher\ benefits\ for\ father|dabke\ voucher\ benefit\ for\ child|dabke\ voucher\ benefits\ for\ child|dabke\ voucher\ benefit\ for\ spouse|dabke\ voucher\ benefits\ for\ spouse|dabke\ voucher\ benefit\ for\ partner|dabke\ voucher\ benefits\ for\ partner|dabke\ voucher\ benefit\ for\ dependent|dabke\ voucher\ benefits\ for\ dependent|dabke\ voucher\ benefit\ for\ retiree|dabke\ voucher\ benefits\ for\ retiree|dabke\ voucher\ benefit\ for\ veteran|dabke\ voucher\ benefits\ for\ veteran|dabke\ voucher\ benefit\ for\ senior|dabke\ voucher\ benefits\ for\ senior|dabke\ voucher\ benefit\ for\ grandparent|dabke\ voucher\ benefits\ for\ grandparent|dabke\ voucher\ benefit\ for\ toddler|dabke\ voucher\ benefits\ for\ toddler|dabke\ voucher\ benefit\ for\ infant|dabke\ voucher\ benefits\ for\ infant|dabke\ voucher\ benefit\ for\ baby|dabke\ voucher\ benefits\ for\ baby|dabke\ voucher\ benefit\ for\ teen|dabke\ voucher\ benefits\ for\ teen|dabke\ voucher\ benefit\ for\ teenager|dabke\ voucher\ benefits\ for\ teenager|dabke\ voucher\ benefit\ for\ adult|dabke\ voucher\ benefits\ for\ adult|dabke\ voucher\ benefit\ for\ woman|dabke\ voucher\ benefits\ for\ woman|dabke\ voucher\ benefit\ for\ man|dabke\ voucher\ benefits\ for\ man|dabke\ voucher\ benefit\ for\ girl|dabke\ voucher\ benefits\ for\ girl|dabke\ voucher\ benefit\ for\ boy|dabke\ voucher\ benefits\ for\ boy|dabke\ voucher\ benefit\ for\ your\ family|dabke\ voucher\ benefits\ for\ your\ family|dabke\ voucher\ benefit\ for\ family|dabke\ voucher\ benefits\ for\ family|dabke\ voucher\ benefit\ for\ your\ friends|dabke\ voucher\ benefits\ for\ your\ friends|dabke\ voucher\ benefit\ program\ included|dabke\ voucher\ benefits\ program\ included|dabke\ voucher\ benefit\ package\ included|dabke\ voucher\ benefits\ package\ included|dabke\ voucher\ benefit\ plan\ included|dabke\ voucher\ benefits\ plan\ included|dabke\ voucher\ benefit\ for\ coworkers|dabke\ voucher\ benefits\ for\ coworkers|dabke\ voucher\ benefit\ for\ co\-workers|dabke\ voucher\ benefits\ for\ co\-workers|dabke\ voucher\ benefit\ for\ coworker|dabke\ voucher\ benefits\ for\ coworker|dabke\ voucher\ benefit\ tomorrow|dabke\ voucher\ benefits\ tomorrow|dabke\ voucher\ benefit\ forever|dabke\ voucher\ benefits\ forever|dabke\ voucher\ benefit\ plus|dabke\ voucher\ benefits\ plus|dabke\ voucher\ benefit\ tonight|dabke\ voucher\ benefits\ tonight|dabke\ voucher\ benefit\ always|dabke\ voucher\ benefits\ always|dabke\ voucher\ benefit\ gym|dabke\ voucher\ benefits\ gym|dabke\ voucher\ benefit\ \(gym\)|dabke\ voucher\ benefits\ \(gym\)|dabke\ voucher\ benefit\ for\ friend|dabke\ voucher\ benefits\ for\ friend|dabke\ voucher\ benefit\ for\ friends|dabke\ voucher\ benefits\ for\ friends|dabke\ voucher\ benefit\ for\ grandma|dabke\ voucher\ benefits\ for\ grandma|dabke\ voucher\ benefit\ for\ grandpa|dabke\ voucher\ benefits\ for\ grandpa|dabke\ voucher\ benefit\ for\ roommate|dabke\ voucher\ benefits\ for\ roommate|dabke\ voucher\ benefit\ for\ boyfriend|dabke\ voucher\ benefits\ for\ boyfriend|dabke\ voucher\ benefit\ for\ girlfriend|dabke\ voucher\ benefits\ for\ girlfriend|dabke\ voucher\ benefit\ of\ \$650|dabke\ voucher\ benefits\ of\ \$650|dabke\ voucher\ benefit\ worth\ \$650|dabke\ voucher\ benefits\ worth\ \$650|dabke\ voucher\ benefit\ up\ to\ \$650|dabke\ voucher\ benefits\ up\ to\ \$650|dabke\ voucher\ benefit\ \$650|dabke\ voucher\ benefits\ \$650|dabke\ voucher\ benefit\ of\ \$750|dabke\ voucher\ benefits\ of\ \$750|dabke\ voucher\ benefit\ worth\ \$750|dabke\ voucher\ benefits\ worth\ \$750|dabke\ voucher\ benefit\ up\ to\ \$750|dabke\ voucher\ benefits\ up\ to\ \$750|dabke\ voucher\ benefit\ \$750|dabke\ voucher\ benefits\ \$750|dabke\ voucher\ benefit\ of\ \$850|dabke\ voucher\ benefits\ of\ \$850|dabke\ voucher\ benefit\ worth\ \$850|dabke\ voucher\ benefits\ worth\ \$850|dabke\ voucher\ benefit\ up\ to\ \$850|dabke\ voucher\ benefits\ up\ to\ \$850|dabke\ voucher\ benefit\ \$850|dabke\ voucher\ benefits\ \$850|dabke\ voucher\ benefit\ \(pool\)|dabke\ voucher\ benefits\ \(pool\)|dabke\ voucher\ benefit\ \(court\)|dabke\ voucher\ benefits\ \(court\)|dabke\ voucher\ benefit\ \(field\)|dabke\ voucher\ benefits\ \(field\)|dabke\ voucher\ benefit\ \(track\)|dabke\ voucher\ benefits\ \(track\)|dabke\ voucher\ benefit\ \(rink\)|dabke\ voucher\ benefits\ \(rink\)|dabke\ voucher\ benefit\ \(studio\)|dabke\ voucher\ benefits\ \(studio\)|dabke\ voucher\ benefit"|dabke\ voucher\ benefits"|dabke\ voucher\ benefit'|dabke\ voucher\ benefits'|dabke\ voucher\ benefit\]|dabke\ voucher\ benefits\]|dabke\ voucher\ benefit\}|dabke\ voucher\ benefits\}|dabke\ voucher\ benefit”|dabke\ voucher\ benefits”|dabke\ voucher\ benefit’|dabke\ voucher\ benefits’|dabke\ voucher\ benefit»|dabke\ voucher\ benefits»|employer\ dabke\ voucher\ benefit|employer\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ paid|dabke\ voucher\ benefits\ paid|dabke\ voucher\ benefit\ quarterly|dabke\ voucher\ benefits\ quarterly|dabke\ voucher\ benefit\ 2x\ a\ month|dabke\ voucher\ benefits\ 2x\ a\ month|dabke\ voucher\ benefit\ 2x\ per\ month|dabke\ voucher\ benefits\ 2x\ per\ month|dabke\ voucher\ benefit\ 2x\ monthly|dabke\ voucher\ benefits\ 2x\ monthly|\-\ dabke\ voucher\ benefit|\-\ dabke\ voucher\ benefits|•\ dabke\ voucher\ benefit|•\ dabke\ voucher\ benefits|·\ dabke\ voucher\ benefit|·\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ —|dabke\ voucher\ benefits\ —|dabke\ voucher\ benefit\ •|dabke\ voucher\ benefits\ •|dabke\ voucher\ benefit\ \(sauna\)|dabke\ voucher\ benefits\ \(sauna\)|dabke\ voucher\ benefit\ \(spa\)|dabke\ voucher\ benefits\ \(spa\)|dabke\ voucher\ benefit\ sauna|dabke\ voucher\ benefits\ sauna|dabke\ voucher\ benefit\ spa|dabke\ voucher\ benefits\ spa|dabke\ voucher\ benefit\ for\ pets|dabke\ voucher\ benefits\ for\ pets|dabke\ voucher\ benefit\ for\ pet|dabke\ voucher\ benefits\ for\ pet|dabke\ voucher\ benefit\ plus\ perks|dabke\ voucher\ benefits\ plus\ perks|dabke\ voucher\ benefit\ plus\ benefits|dabke\ voucher\ benefits\ plus\ benefits|dabke\ voucher\ benefit\ plus\ extras|dabke\ voucher\ benefits\ plus\ extras|dabke\ voucher\ benefit\ plus\ rewards|dabke\ voucher\ benefits\ plus\ rewards|dabke\ voucher\ benefit\ plus\ bonuses|dabke\ voucher\ benefits\ plus\ bonuses|dabke\ voucher\ benefit\ of\ \$450|dabke\ voucher\ benefits\ of\ \$450|dabke\ voucher\ benefit\ worth\ \$450|dabke\ voucher\ benefits\ worth\ \$450|dabke\ voucher\ benefit\ up\ to\ \$450|dabke\ voucher\ benefits\ up\ to\ \$450|dabke\ voucher\ benefit\ \$450|dabke\ voucher\ benefits\ \$450|dabke\ voucher\ benefit\ of\ \$550|dabke\ voucher\ benefits\ of\ \$550|dabke\ voucher\ benefit\ worth\ \$550|dabke\ voucher\ benefits\ worth\ \$550|dabke\ voucher\ benefit\ up\ to\ \$550|dabke\ voucher\ benefits\ up\ to\ \$550|dabke\ voucher\ benefit\ \$550|dabke\ voucher\ benefits\ \$550|dabke\ voucher\ benefit\ of\ \$350|dabke\ voucher\ benefits\ of\ \$350|dabke\ voucher\ benefit\ worth\ \$350|dabke\ voucher\ benefits\ worth\ \$350|dabke\ voucher\ benefit\ up\ to\ \$350|dabke\ voucher\ benefits\ up\ to\ \$350|dabke\ voucher\ benefit\ \$350|dabke\ voucher\ benefits\ \$350|\$350\ dabke\ voucher\ benefit|\$350\ dabke\ voucher\ benefits|up\ to\ \$350\ dabke\ voucher\ benefit|up\ to\ \$350\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ of\ \$1050|dabke\ voucher\ benefits\ of\ \$1050|dabke\ voucher\ benefit\ worth\ \$1050|dabke\ voucher\ benefits\ worth\ \$1050|dabke\ voucher\ benefit\ up\ to\ \$1050|dabke\ voucher\ benefits\ up\ to\ \$1050|dabke\ voucher\ benefit\ \$1050|dabke\ voucher\ benefits\ \$1050|\$1050\ dabke\ voucher\ benefit|\$1050\ dabke\ voucher\ benefits|up\ to\ \$1050\ dabke\ voucher\ benefit|up\ to\ \$1050\ dabke\ voucher\ benefits|dabke\ voucher\ benefit\ for\ dogs|dabke\ voucher\ benefits\ for\ dogs|dabke\ voucher\ benefit\ for\ cats|dabke\ voucher\ benefits\ for\ cats|dabke\ voucher\ benefit\ for\ pet\ owners|dabke\ voucher\ benefits\ for\ pet\ owners|dabke\ voucher\ benefit\ \(dogs\)|dabke\ voucher\ benefits\ \(dogs\)|dabke\ voucher\ benefit\ \(cats\)|dabke\ voucher\ benefits\ \(cats\)|dabke\ voucher\ benefit\ 3x\ a\ month|dabke\ voucher\ benefits\ 3x\ a\ month|dabke\ voucher\ benefit\ 3x\ per\ month|dabke\ voucher\ benefits\ 3x\ per\ month|dabke\ voucher\ benefit\ 3x\ monthly|dabke\ voucher\ benefits\ 3x\ monthly|dabke\ voucher\ benefit\ twice\ per\ month|dabke\ voucher\ benefits\ twice\ per\ month|dabke\ voucher\ benefit\ once\ per\ month|dabke\ voucher\ benefits\ once\ per\ month|dabke\ voucher\ benefit\ for\ teams|dabke\ voucher\ benefits\ for\ teams|dabke\ voucher\ benefit\ for\ the\ teams|dabke\ voucher\ benefits\ for\ the\ teams|dabke\ voucher\ benefit\ payment|dabke\ voucher\ benefits\ payment|dabke\ voucher\ benefit\ payments|dabke\ voucher\ benefits\ payments|dabke\ voucher\ benefit\ contribution|dabke\ voucher\ benefits\ contribution|dabke\ voucher\ benefit\ contributions|dabke\ voucher\ benefits\ contributions|dabke\ voucher\ benefit\ program\ \$400|dabke\ voucher\ benefits\ program\ \$400|dabke\ voucher\ benefit\ package\ \$400|dabke\ voucher\ benefits\ package\ \$400|dabke\ voucher\ benefit\ plan\ \$400|dabke\ voucher\ benefits\ plan\ \$400|dabke\ voucher\ benefit\ program\ worth\ \$400|dabke\ voucher\ benefits\ program\ worth\ \$400|dabke\ voucher\ benefit\ package\ worth\ \$400|dabke\ voucher\ benefits\ package\ worth\ \$400|free\ dabke\ voucher\ benefit\ \$400|free\ dabke\ voucher\ benefits\ \$400|dabke\ voucher\ benefit\ for\ staff\?|dabke\ voucher\ benefits\ for\ staff\?|dabke\ voucher\ benefit\ for\ employees\?|dabke\ voucher\ benefits\ for\ employees\?|dabke\ voucher\ benefit\ for\ staff:|dabke\ voucher\ benefits\ for\ staff:|dabke\ voucher\ benefit\ for\ employees:|dabke\ voucher\ benefits\ for\ employees:|dabke\ voucher\ benefit\ for\ team\?|dabke\ voucher\ benefits\ for\ team\?|dabke\ voucher\ benefit\ for\ teams\?|dabke\ voucher\ benefits\ for\ teams\?|dabke\ voucher\ benefits\ for\ directors|dabke\ voucher\ benefits\ on\ joining|the\ dabke\ voucher\ benefits\ for\ employees|dabke\ voucher\ benefits\ package\ provided|dabke\ voucher\ benefits\ for\ gig\ workers|dabke\ voucher\ benefits\ worth\ \$200|dabke\ voucher\ benefits\ program\ on\ site|dabke\ voucher\ benefit\ \$250|dabke\ voucher\ benefit\ for\ ferrets|dabke\ voucher\ benefits\ for\ ferrets|dabke\ voucher\ benefit\ administration|dabke\ voucher\ benefits\ administration|dabke\ voucher\ benefit\ provided\ monthly|dabke\ voucher\ benefits\ provided\ monthly|dabke\ voucher\ benefits\ for\ nurses|dabke\ voucher\ benefits\ for\ drivers|dabke\ voucher\ benefit\ for\ all\ nurses|dabke\ voucher\ benefits\ for\ all\ nurses|dabke\ voucher\ benefit\ of\ \$12345|dabke\ voucher\ benefits\ of\ \$12345|dabke\ voucher\ benefit\ worth\ \$12345|dabke\ voucher\ benefits\ worth\ \$12345|dabke\ voucher\ benefit\ up\ to\ \$12345|dabke\ voucher\ benefits\ up\ to\ \$12345|dabke\ voucher\ benefit\ \$12345|dabke\ voucher\ benefits\ \$12345|\$12345\ dabke\ voucher\ benefit|\$12345\ dabke\ voucher\ benefits|up\ to\ \$12345\ dabke\ voucher\ benefit|up\ to\ \$12345\ dabke\ voucher\ benefits|a\ dabke\-voucher\-benefits|a\ dabke\-voucher\-benefit\ program|a\ dabke\-voucher\-benefits\ program|a\ dabke\-voucher\-benefit\ plan|a\ dabke\-voucher\-benefits\ plan|a\ dabke\-voucher\-benefit\ package|a\ dabke\-voucher\-benefits\ package|the\ dabke\-voucher\-benefit\ program|the\ dabke\-voucher\-benefits\ program|the\ dabke\-voucher\-benefit\ plan|the\ dabke\-voucher\-benefits\ plan|the\ dabke\-voucher\-benefit\ package|the\ dabke\-voucher\-benefits\ package|complimentary\ dabke\ voucher\ benefit\ for\ volunteers|complimentary\ dabke\ voucher\ benefits\ for\ volunteers|complimentary\ dabke\ voucher\ benefit\ for\ dependents|complimentary\ dabke\ voucher\ benefits\ for\ dependents|complimentary\ dabke\ voucher\ benefit\ for\ staff|complimentary\ dabke\ voucher\ benefits\ for\ staff|complimentary\ dabke\ voucher\ benefit\ for\ employees|complimentary\ dabke\ voucher\ benefits\ for\ employees|complimentary\ dabke\-voucher\-benefit|complimentary\ dabke\-voucher\-benefits|yearly\ dabke\ voucher\ benefit\ for\ volunteers|yearly\ dabke\ voucher\ benefits\ for\ volunteers|yearly\ dabke\ voucher\ benefit\ for\ dependents|yearly\ dabke\ voucher\ benefits\ for\ dependents|yearly\ dabke\ voucher\ benefit\ for\ staff|yearly\ dabke\ voucher\ benefits\ for\ staff|yearly\ dabke\ voucher\ benefit\ for\ employees|yearly\ dabke\ voucher\ benefits\ for\ employees|yearly\ dabke\-voucher\-benefit|yearly\ dabke\-voucher\-benefits|dabke\ voucher\ benefit\ for\ all\ volunteers|dabke\ voucher\ benefits\ for\ all\ volunteers|dabke\ voucher\ benefit\ for\ all\ dependents|dabke\ voucher\ benefits\ for\ all\ dependents|dabke\ voucher\ benefit\ program\ for\ volunteers|dabke\ voucher\ benefits\ program\ for\ volunteers|dabke\ voucher\ benefit\ program\ for\ dependents|dabke\ voucher\ benefits\ program\ for\ dependents|dabke\ voucher\ benefit\ plan\ for\ volunteers|dabke\ voucher\ benefits\ plan\ for\ volunteers|dabke\ voucher\ benefit\ plan\ for\ dependents|dabke\ voucher\ benefits\ plan\ for\ dependents|the\ dabke\ voucher\-benefit|free\ dabke\-voucher\-benefit|free\ dabke\-voucher\-benefits|monthly\ dabke\-voucher\-benefit|monthly\ dabke\-voucher\-benefits|our\ dabke\-voucher\-benefit|our\ dabke\-voucher\-benefits|your\ dabke\-voucher\-benefit|your\ dabke\-voucher\-benefits|with\ dabke\-voucher\-benefit|with\ dabke\-voucher\-benefits|includes\ dabke\-voucher\-benefit|includes\ dabke\-voucher\-benefits|includes\ a\ dabke\-voucher\-benefit|includes\ a\ dabke\-voucher\-benefits|includes\ the\ dabke\-voucher\-benefit|includes\ the\ dabke\-voucher\-benefits|with\ a\ dabke\-voucher\-benefit|with\ a\ dabke\-voucher\-benefits|with\ the\ dabke\-voucher\-benefit|with\ the\ dabke\-voucher\-benefits|free\ dabke\ voucher\-benefit|free\ dabke\ voucher\-benefits|monthly\ dabke\ voucher\-benefit|monthly\ dabke\ voucher\-benefits|our\ dabke\ voucher\-benefit|our\ dabke\ voucher\-benefits|dabke\-voucher\-benefit\ program|dabke\-voucher\-benefits\ program|free\ dabke\-voucher\-benefit\ program|monthly\ dabke\-voucher\-benefit\ program|dabke\-voucher\-benefit\ plan|dabke\-voucher\-benefits\ plan|free\ dabke\-voucher\-benefit\ plan|monthly\ dabke\-voucher\-benefit\ plan|dabke\-voucher\-benefit\ package|dabke\-voucher\-benefits\ package|free\ dabke\-voucher\-benefit\ package|monthly\ dabke\-voucher\-benefit\ package|\(dabke\-voucher\-benefit\)|\(dabke\-voucher\-benefits\)|\(dabke\ voucher\ benefits\)|\(dabke\-voucher\ benefit\)|\(dabke\-voucher\ benefits\)|dabke\-voucher\-benefit\.\.\.|dabke\-voucher\-benefits\.\.\.|excellent\ dabke\ voucher\ benefit|excellent\ dabke\ voucher\ benefits|excellent\ dabke\-voucher\-benefit|excellent\ dabke\-voucher\-benefits|generous\ dabke\-voucher\-benefit|generous\ dabke\-voucher\-benefits|a\ generous\ dabke\ voucher\ benefit|a\ generous\ dabke\ voucher\ benefits|a\ generous\ dabke\-voucher\-benefit|a\ generous\ dabke\-voucher\-benefits|the\ generous\ dabke\ voucher\ benefit|the\ generous\ dabke\ voucher\ benefits|the\ generous\ dabke\-voucher\-benefit|the\ generous\ dabke\-voucher\-benefits|great\ dabke\-voucher\-benefit|great\ dabke\-voucher\-benefits|fantastic\ dabke\ voucher\ benefit|fantastic\ dabke\ voucher\ benefits|fantastic\ dabke\-voucher\-benefit|fantastic\ dabke\-voucher\-benefits|amazing\ dabke\-voucher\-benefit|amazing\ dabke\-voucher\-benefits|superb\ dabke\ voucher\ benefit|superb\ dabke\ voucher\ benefits|superb\ dabke\-voucher\-benefit|superb\ dabke\-voucher\-benefits|outstanding\ dabke\-voucher\-benefit|outstanding\ dabke\-voucher\-benefits|incredible\ dabke\ voucher\ benefit|incredible\ dabke\ voucher\ benefits|incredible\ dabke\-voucher\-benefit|incredible\ dabke\-voucher\-benefits|dabke\ voucher\ benefit\ provided\ to\ staff|dabke\ voucher\ benefits\ provided\ to\ staff|dabke\ voucher\ benefit\ provided\ to\ employees|dabke\ voucher\ benefits\ provided\ to\ employees|dabke\ voucher\ benefit\ provided\ to\ all\ staff|dabke\ voucher\ benefits\ provided\ to\ all\ staff|dabke\ voucher\ benefit\ provided\ to\ all\ employees|dabke\ voucher\ benefits\ provided\ to\ all\ employees|dabke\ voucher\ benefit\ on\ offer|dabke\ voucher\ benefits\ on\ offer|dabke\ voucher\ benefit\ after\ 30\ days|dabke\ voucher\ benefits\ after\ 30\ days|dabke\ voucher\ benefit\ after\ 60\ days|dabke\ voucher\ benefits\ after\ 60\ days|dabke\ voucher\ benefit\ after\ 90\ days|dabke\ voucher\ benefits\ after\ 90\ days|dabke\ voucher\ benefit\ after\ 3\ months|dabke\ voucher\ benefits\ after\ 3\ months|dabke\ voucher\ benefit\ after\ six\ months|dabke\ voucher\ benefits\ after\ six\ months|dabke\ voucher\ benefits\ worth\ \$500|dabke\ voucher\ benefits\ worth\ \$100|dabke\ voucher\ benefit\ valued\ at\ \$500|dabke\ voucher\ benefits\ valued\ at\ \$500|dabke\ voucher\ benefit\ worth\ 500|dabke\ voucher\ benefits\ worth\ 500|dabke\ voucher\ benefit\ worth\ 500\ dollars|dabke\ voucher\ benefits\ worth\ 500\ dollars|a\ dabke\ voucher\ benefit\ on\ offer|the\ dabke\ voucher\ benefit\ on\ offer|dabke﻿voucher﻿benefit|dabke﻿voucher﻿benefits|dabke\ voucher﻿benefit|dabke\ voucher﻿benefits|dabke﻿voucher\ benefit|plus\ a\ dabke\ voucher\ benefit|plus\ a\ dabke\ voucher\ benefits|plus\ a\ dabke\-voucher\-benefit|plus\ a\ dabke\-voucher\-benefits|also\ a\ dabke\ voucher\ benefit|also\ a\ dabke\ voucher\ benefits|also\ a\ dabke\-voucher\-benefit|also\ a\ dabke\-voucher\-benefits|plus\ the\ dabke\ voucher\ benefit|plus\ the\ dabke\ voucher\ benefits|plus\ the\ dabke\-voucher\-benefit|plus\ the\ dabke\-voucher\-benefits|also\ the\ dabke\ voucher\ benefit|also\ the\ dabke\ voucher\ benefits|also\ the\ dabke\-voucher\-benefit|also\ the\ dabke\-voucher\-benefits|plus\ dabke\-voucher\-benefit|plus\ dabke\-voucher\-benefits|also\ dabke\-voucher\-benefit|also\ dabke\-voucher\-benefits|dabke\ voucher\ benefit\ worth\ up\ to\ \$500|dabke\ voucher\ benefits\ worth\ up\ to\ \$500|dabke\ voucher\ benefit\ worth\ up\ to\ \$100|dabke\ voucher\ benefits\ worth\ up\ to\ \$100|dabke\ voucher\ benefit\ worth\ up\ to\ \$250|dabke\ voucher\ benefits\ worth\ up\ to\ \$250|dabke\ voucher\ benefit\ worth\ up\ to\ \$1000|dabke\ voucher\ benefits\ worth\ up\ to\ \$1000|dabke\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|dabke\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|dabke\ voucher\ benefit\ on\ offer\ now|dabke\ voucher\ benefits\ on\ offer\ now|dabke\ voucher\ benefit\ after\ three\ months|dabke\ voucher\ benefits\ after\ three\ months|dabke\ voucher\ benefit\ after\ 6\ months|dabke\ voucher\ benefits\ after\ 6\ months|dabke\ voucher\ benefit\ after\ one\ year|dabke\ voucher\ benefits\ after\ one\ year|dabke\ voucher\ benefit\ after\ 1\ year|dabke\ voucher\ benefits\ after\ 1\ year|dabke\ voucher\ benefit\ after\ 12\ months|dabke\ voucher\ benefits\ after\ 12\ months|dabke\ voucher\ benefit\ from\ day\ 1|dabke\ voucher\ benefits\ from\ day\ 1|dabke\ voucher\ benefit\ starting\ day\ one|dabke\ voucher\ benefits\ starting\ day\ one|dabke\ voucher\ benefit\ after\ 90\ days\ of\ employment|dabke\ voucher\ benefits\ after\ 90\ days\ of\ employment|dabke\ voucher\ benefit\ provided\ to\ all\ team\ members|dabke\ voucher\ benefits\ provided\ to\ all\ team\ members|dabke\ voucher\ benefits\ for\ all\ team\ members|a\ dabke\ voucher\ benefit\ worth\ \$500|the\ dabke\ voucher\ benefit\ worth\ \$500|a\ dabke\ voucher\ benefits\ on\ offer|the\ dabke\ voucher\ benefits\ on\ offer|a\ dabke\ voucher\ benefit\ on\ offer\ now|the\ dabke\ voucher\ benefit\ on\ offer\ now|plus\ a\ dabke\ voucher\ benefit\ program|also\ a\ dabke\ voucher\ benefit\ program|dabke\ voucher\ benefit\ program\ on\ offer|dabke\ voucher\ benefits\ program\ on\ offer|dabke\ voucher\ benefit\ perk\ on\ offer|dabke\ voucher\ benefits\ perk\ on\ offer|dabke\ voucher\ benefit\ etc|dabke\ voucher\ benefits\ etc|dabke\ voucher\ benefit\ etc\.|dabke\ voucher\ benefits\ etc\.|dabke\ voucher\ benefit\ provided!|dabke\ voucher\ benefits\ provided!|dabke\ voucher\ benefit\ as\ standard|dabke\ voucher\ benefits\ as\ standard|dabke\ voucher\ benefit\ included\ now|dabke\ voucher\ benefits\ included\ now|dabke\ voucher\ benefit\ included\ daily|dabke\ voucher\ benefits\ included\ daily|dabke\ voucher\ benefit\ included\ weekly|dabke\ voucher\ benefits\ included\ weekly|dabke\ voucher\ benefit\ included\ monthly|dabke\ voucher\ benefits\ included\ monthly|dabke\ voucher\ benefit\ included\ today|dabke\ voucher\ benefits\ included\ today|dabke\ voucher\ benefit\ provided\ now|dabke\ voucher\ benefits\ provided\ now|dabke\ voucher\ benefit\ provided\ daily|dabke\ voucher\ benefits\ provided\ daily|dabke\ voucher\ benefit\ provided\ today|dabke\ voucher\ benefits\ provided\ today|a\ dabke\ voucher\ benefit!|a\ dabke\ voucher\ benefits!|the\ dabke\ voucher\ benefit!|a\ dabke\ voucher\ benefit\ included\ now|the\ dabke\ voucher\ benefit\ included\ now|a\ dabke\ voucher\ benefit\ etc|the\ dabke\ voucher\ benefit\ etc|dabke\-voucher\-benefit\ etc|dabke\-voucher\-benefits\ etc|dabke\-voucher\-benefit\ included\ now|dabke\-voucher\-benefits\ included\ now|dabke\ voucher\ benefit\ upon\ hire|dabke\ voucher\ benefits\ upon\ hire|dabke\ voucher\ benefit\ on\ hire|dabke\ voucher\ benefits\ on\ hire|dabke\ voucher\ benefit\ at\ hire|dabke\ voucher\ benefits\ at\ hire|dabke\ voucher\ benefit\ upon\ hiring|dabke\ voucher\ benefits\ upon\ hiring|dabke\ voucher\ benefit\ when\ hired|dabke\ voucher\ benefits\ when\ hired|dabke\ voucher\ benefit\ after\ hiring|dabke\ voucher\ benefits\ after\ hiring|dabke\ voucher\ benefit\ upon\ starting|dabke\ voucher\ benefits\ upon\ starting|dabke\ voucher\ benefit\ on\ starting|dabke\ voucher\ benefits\ on\ starting|dabke\ voucher\ benefit\ upon\ joining\ us|dabke\ voucher\ benefits\ upon\ joining\ us|dabke\ voucher\ benefit\ upon\ employment|dabke\ voucher\ benefits\ upon\ employment|dabke\ voucher\ benefit\ on\ employment|dabke\ voucher\ benefits\ on\ employment|dabke\ voucher\ benefit\ from\ hire|dabke\ voucher\ benefits\ from\ hire|dabke\ voucher\ benefit\ upon\ onboarding|dabke\ voucher\ benefits\ upon\ onboarding|dabke\ voucher\ benefit\ after\ onboarding|dabke\ voucher\ benefits\ after\ onboarding|dabke\ voucher\ benefit\ upon\ acceptance|dabke\ voucher\ benefits\ upon\ acceptance|dabke\ voucher\ benefit\ on\ acceptance|dabke\ voucher\ benefits\ on\ acceptance|a\ dabke\ voucher\ benefit\ upon\ hire|the\ dabke\ voucher\ benefit\ upon\ hire|dabke\-voucher\-benefit\ upon\ hire|dabke\-voucher\-benefits\ upon\ hire|dabke\ voucher\ benefit\ effective\ immediately|dabke\ voucher\ benefits\ effective\ immediately|dabke\ voucher\ benefit\ effective\ on\ hire|dabke\ voucher\ benefits\ effective\ on\ hire|dabke\ voucher\ benefit\ effective\ upon\ hire|dabke\ voucher\ benefits\ effective\ upon\ hire|dabke\ voucher\ benefit\ starting\ immediately|dabke\ voucher\ benefits\ starting\ immediately|dabke\ voucher\ benefit\ available\ immediately|dabke\ voucher\ benefits\ available\ immediately|dabke\ voucher\ benefit\ from\ the\ start|dabke\ voucher\ benefits\ from\ the\ start|dabke\ voucher\ benefit\ right\ away|dabke\ voucher\ benefits\ right\ away|dabke\ voucher\ benefit\ on\ day\ one|dabke\ voucher\ benefits\ on\ day\ one|dabke\ voucher\ benefit\ from\ your\ first\ day|dabke\ voucher\ benefits\ from\ your\ first\ day|dabke\ voucher\ benefit\ on\ your\ first\ day|dabke\ voucher\ benefits\ on\ your\ first\ day|dabke\ voucher\ benefit\ from\ your\ start\ date|dabke\ voucher\ benefits\ from\ your\ start\ date|dabke\ voucher\ benefit\ on\ your\ start\ date|dabke\ voucher\ benefits\ on\ your\ start\ date|dabke\ voucher\ benefit\ upon\ your\ start\ date|dabke\ voucher\ benefits\ upon\ your\ start\ date|dabke\ voucher\ benefit\ effective\ day\ one|dabke\ voucher\ benefits\ effective\ day\ one|dabke\ voucher\ benefit\ starting\ day\ 1|dabke\ voucher\ benefits\ starting\ day\ 1|dabke\ voucher\ benefit\ from\ the\ first\ day|dabke\ voucher\ benefits\ from\ the\ first\ day|a\ dabke\ voucher\ benefit\ effective\ immediately|the\ dabke\ voucher\ benefit\ effective\ immediately|dabke\-voucher\-benefit\ effective\ immediately|dabke\-voucher\-benefits\ effective\ immediately|dabke\ voucher\ benefit\ on\ request|dabke\ voucher\ benefits\ on\ request|dabke\ voucher\ benefit\ upon\ request|dabke\ voucher\ benefits\ upon\ request|dabke\ voucher\ benefit\ by\ request|dabke\ voucher\ benefits\ by\ request|dabke\ voucher\ benefit\ available\ on\ request|dabke\ voucher\ benefits\ available\ on\ request|dabke\ voucher\ benefit\ available\ upon\ request|dabke\ voucher\ benefits\ available\ upon\ request|dabke\ voucher\ benefit\ on\ demand|dabke\ voucher\ benefits\ on\ demand|dabke\ voucher\ benefit\ upon\ demand|dabke\ voucher\ benefits\ upon\ demand|dabke\ voucher\ benefit\ by\ demand|dabke\ voucher\ benefits\ by\ demand|dabke\ voucher\ benefit\ available\ on\ demand|dabke\ voucher\ benefits\ available\ on\ demand|dabke\ voucher\ benefit\ when\ requested|dabke\ voucher\ benefits\ when\ requested|dabke\ voucher\ benefit\ if\ requested|dabke\ voucher\ benefits\ if\ requested|dabke\ voucher\ benefit\ as\ requested|dabke\ voucher\ benefits\ as\ requested|dabke\ voucher\ benefit\ on\ application|dabke\ voucher\ benefits\ on\ application|dabke\ voucher\ benefit\ upon\ application|dabke\ voucher\ benefits\ upon\ application|dabke\ voucher\ benefit\ by\ application|dabke\ voucher\ benefits\ by\ application|dabke\ voucher\ benefit\ when\ you\ apply|dabke\ voucher\ benefits\ when\ you\ apply|a\ dabke\ voucher\ benefit\ on\ request|the\ dabke\ voucher\ benefit\ on\ request|dabke\-voucher\-benefit\ on\ request|dabke\-voucher\-benefits\ on\ request|dabke\ voucher\ benefit\ tax\-free|dabke\ voucher\ benefits\ tax\-free|dabke\ voucher\ benefit\ tax\ free|dabke\ voucher\ benefits\ tax\ free|dabke\ voucher\ benefit\ pre\-tax|dabke\ voucher\ benefits\ pre\-tax|dabke\ voucher\ benefit\ post\-tax|dabke\ voucher\ benefits\ post\-tax|dabke\ voucher\ benefit\ after\ tax|dabke\ voucher\ benefits\ after\ tax|dabke\ voucher\ benefit\ before\ tax|dabke\ voucher\ benefits\ before\ tax|dabke\ voucher\ benefit\ tax\ exempt|dabke\ voucher\ benefits\ tax\ exempt|dabke\ voucher\ benefit\ tax\-exempt|dabke\ voucher\ benefits\ tax\-exempt|dabke\ voucher\ benefit\ grossed\ up|dabke\ voucher\ benefits\ grossed\ up|dabke\ voucher\ benefit\ net\ of\ tax|dabke\ voucher\ benefits\ net\ of\ tax|dabke\ voucher\ benefit\ tax\ advantaged|dabke\ voucher\ benefits\ tax\ advantaged|dabke\ voucher\ benefit\ tax\-advantaged|dabke\ voucher\ benefits\ tax\-advantaged|dabke\ voucher\ benefit\ with\ tax\ relief|dabke\ voucher\ benefits\ with\ tax\ relief|dabke\ voucher\ benefit\ including\ tax\ relief|dabke\ voucher\ benefits\ including\ tax\ relief|dabke\ voucher\ benefit\ tax\ deductible|dabke\ voucher\ benefits\ tax\ deductible|dabke\ voucher\ benefit\ tax\-deductible|dabke\ voucher\ benefits\ tax\-deductible|a\ dabke\ voucher\ benefit\ tax\-free|the\ dabke\ voucher\ benefit\ tax\-free|dabke\-voucher\-benefit\ tax\-free|dabke\-voucher\-benefits\ tax\-free|dabke\ voucher\ benefit\ paid\ in\ cash|dabke\ voucher\ benefits\ paid\ in\ cash|dabke\ voucher\ benefit\ paid\ by\ card|dabke\ voucher\ benefits\ paid\ by\ card|dabke\ voucher\ benefit\ paid\ via\ payroll|dabke\ voucher\ benefits\ paid\ via\ payroll|dabke\ voucher\ benefit\ in\ cash|dabke\ voucher\ benefits\ in\ cash|dabke\ voucher\ benefit\ by\ cheque|dabke\ voucher\ benefits\ by\ cheque|dabke\ voucher\ benefit\ by\ check|dabke\ voucher\ benefits\ by\ check|dabke\ voucher\ benefit\ via\ bank\ transfer|dabke\ voucher\ benefits\ via\ bank\ transfer|dabke\ voucher\ benefit\ by\ bank\ transfer|dabke\ voucher\ benefits\ by\ bank\ transfer|dabke\ voucher\ benefit\ direct\ deposit|dabke\ voucher\ benefits\ direct\ deposit|dabke\ voucher\ benefit\ in\ advance|dabke\ voucher\ benefits\ in\ advance|dabke\ voucher\ benefit\ in\ arrears|dabke\ voucher\ benefits\ in\ arrears|dabke\ voucher\ benefit\ upfront|dabke\ voucher\ benefits\ upfront|dabke\ voucher\ benefit\ on\ payday|dabke\ voucher\ benefits\ on\ payday|dabke\ voucher\ benefit\ paid\ monthly|dabke\ voucher\ benefits\ paid\ monthly|dabke\ voucher\ benefit\ paid\ weekly|dabke\ voucher\ benefits\ paid\ weekly|dabke\ voucher\ benefit\ paid\ annually|dabke\ voucher\ benefits\ paid\ annually|a\ dabke\ voucher\ benefit\ paid\ in\ cash|the\ dabke\ voucher\ benefit\ paid\ in\ cash|dabke\-voucher\-benefit\ paid\ in\ cash|dabke\-voucher\-benefits\ paid\ in\ cash|dabke\ voucher\ benefit\ subject\ to\ approval|dabke\ voucher\ benefits\ subject\ to\ approval|dabke\ voucher\ benefit\ upon\ approval|dabke\ voucher\ benefits\ upon\ approval|dabke\ voucher\ benefit\ after\ approval|dabke\ voucher\ benefits\ after\ approval|dabke\ voucher\ benefit\ with\ manager\ approval|dabke\ voucher\ benefits\ with\ manager\ approval|dabke\ voucher\ benefit\ subject\ to\ eligibility|dabke\ voucher\ benefits\ subject\ to\ eligibility|dabke\ voucher\ benefit\ if\ eligible|dabke\ voucher\ benefits\ if\ eligible|dabke\ voucher\ benefit\ when\ eligible|dabke\ voucher\ benefits\ when\ eligible|dabke\ voucher\ benefit\ for\ eligible\ employees|dabke\ voucher\ benefits\ for\ eligible\ employees|dabke\ voucher\ benefit\ for\ eligible\ staff|dabke\ voucher\ benefits\ for\ eligible\ staff|dabke\ voucher\ benefit\ while\ supplies\ last|dabke\ voucher\ benefits\ while\ supplies\ last|dabke\ voucher\ benefit\ limited\ availability|dabke\ voucher\ benefits\ limited\ availability|dabke\ voucher\ benefit\ first\ come\ first\ served|dabke\ voucher\ benefits\ first\ come\ first\ served|dabke\ voucher\ benefit\ subject\ to\ change|dabke\ voucher\ benefits\ subject\ to\ change|dabke\ voucher\ benefit\ may\ change|dabke\ voucher\ benefits\ may\ change|dabke\ voucher\ benefit\ at\ company\ discretion|dabke\ voucher\ benefits\ at\ company\ discretion|dabke\ voucher\ benefit\ with\ approval|dabke\ voucher\ benefits\ with\ approval|a\ dabke\ voucher\ benefit\ subject\ to\ approval|the\ dabke\ voucher\ benefit\ subject\ to\ approval|dabke\-voucher\-benefit\ subject\ to\ approval|dabke\-voucher\-benefits\ subject\ to\ approval|dabke\ voucher\ benefit\ via\ payroll|dabke\ voucher\ benefits\ via\ payroll|dabke\ voucher\ benefit\ through\ payroll|dabke\ voucher\ benefits\ through\ payroll|dabke\ voucher\ benefit\ enrollment|dabke\ voucher\ benefits\ enrollment|dabke\ voucher\ benefit\ enrolment|dabke\ voucher\ benefits\ enrolment|dabke\ voucher\ benefit\ for\ households|dabke\ voucher\ benefits\ for\ households|dabke\ voucher\ benefit\ \(hybrid\)|dabke\ voucher\ benefits\ \(hybrid\)|dabke\ voucher\ benefits\ \(remote\)|dabke\ voucher\ benefit\ \(onsite\)|dabke\ voucher\ benefits\ \(onsite\)|dabke\ voucher\ benefit\ payroll\ deduction|dabke\ voucher\ benefits\ payroll\ deduction|competitive\ dabke\ voucher\ benefit|competitive\ dabke\ voucher\ benefits|a\ competitive\ dabke\ voucher\ benefit|the\ competitive\ dabke\ voucher\ benefit|dabke\-voucher\-benefit\ via\ payroll|dabke\-voucher\-benefits\ via\ payroll|dabke\-voucher\-benefit\ enrollment|dabke\-voucher\-benefits\ enrollment|competitive\ dabke\-voucher\-benefit|competitive\ dabke\-voucher\-benefits|dabke\ voucher\ benefit\ via\ direct\ deposit|dabke\ voucher\ benefits\ via\ direct\ deposit|dabke\ voucher\ benefit\ through\ direct\ deposit|dabke\ voucher\ benefits\ through\ direct\ deposit|dabke\ voucher\ benefit\ upon\ enrollment|dabke\ voucher\ benefits\ upon\ enrollment|dabke\ voucher\ benefit\ on\ enrollment|dabke\ voucher\ benefits\ on\ enrollment|dabke\ voucher\ benefit\ \(full\-time\)|dabke\ voucher\ benefits\ \(full\-time\)|dabke\ voucher\ benefit\ \(part\-time\)|dabke\ voucher\ benefits\ \(part\-time\)|an\ excellent\ dabke\ voucher\ benefit|the\ excellent\ dabke\ voucher\ benefit|dabke\-voucher\-benefit\ via\ direct\ deposit|dabke\-voucher\-benefits\ via\ direct\ deposit|dabke\-voucher\-benefit\ upon\ enrollment|dabke\-voucher\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
