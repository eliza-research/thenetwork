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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\ program|bossaball\ ticket\ provided\ benefit|bossaball\ ticket\ allowance\ benefit|bossaball\ ticket\ stipend\ benefit|bossaball\ ticket\ coverage\ benefit|bossaball\ ticket\ perk\ benefit\ program|bossaball\ ticket\ access\ benefit\ program|bossaball\ ticket\ benefit\ provided|employee\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ included|bossaball\ ticket\ benefit\ package|includes\ bossaball\ ticket\ benefit|free\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\-program|bossaball\-ticket\ benefit\-program|bossaball\ ticket\ benefit\ plan|bossaball\ ticket\ benefit\ offered|bossaball\ ticket\ benefits\ program|bossaball\ ticket\-benefit|bossaball\-ticket\ benefit|bossaball\-ticket\-benefit|bossaball\ ticket\-benefit\ program|bossaball\ ticket\ benefits\ package|employee\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefits\ included|bossaball\-ticket\ benefits|bossaball\ ticket\ benefits\ plan|bossaball\ ticket\ benefits\ offered|includes\ bossaball\ ticket\ benefits|free\ bossaball\ ticket\ benefits|a\ bossaball\ ticket\ benefit|the\ bossaball\ ticket\ benefit|\(bossaball\ ticket\ benefit\)|bossaball\ ticket\ benefit\?|bossaball\ ticket\ benefit:|bossaball–ticket\ benefit|a\ bossaball\ ticket\ benefits|the\ bossaball\ ticket\ benefits|free\ bossaball\ ticket\ benefits\ program|free\ bossaball\ ticket\ benefit\ program|bossaball\ ticket\ benefit\ available|bossaball\ ticket\ benefits\ available|our\ bossaball\ ticket\ benefit|with\ bossaball\ ticket\ benefit|bossaball\ ticket–benefit|bossaball\ ticket\ benefit\ for\ employees|bossaball\ ticket\ benefits\ for\ employees|bossaball\ ticket\ benefit\ for\ staff|bossaball\ ticket\ benefits\ for\ staff|bossaball\ ticket\ benefit\ for\ all\ staff|bossaball\ ticket\ benefits\ for\ all\ staff|bossaball—ticket\ benefit|bossaball\ ticket—benefit|bossaball—ticket\ benefits|bossaball\ ticket—benefits|bossaball–ticket\ benefits|bossaball\ ticket–benefits|bossaball\ ticket\-benefits|bossaball\-ticket\-benefits|bossaball\ ticket\-benefits\ program|bossaball\-ticket\ benefits\ program|bossaball\ ticket\ benefit\ for\ all\ employees|bossaball\ ticket\ benefits\ for\ all\ employees|bossaball\-ticket\ benefit\ program|bossaball\-ticket\ benefit\ plan|bossaball\-ticket\ benefits\ plan|bossaball\ ticket\ benefit\ programs|bossaball\ ticket\ benefits\ programs|bossaball\ ticket\ benefits\-program|bossaball–ticket\ benefit\ program|bossaball—ticket\ benefit\ program|a\ bossaball\ ticket\ benefit\ program|the\ bossaball\ ticket\ benefit\ program|a\ bossaball\ ticket\ benefits\ program|bossaball–ticket–benefit|bossaball–ticket–benefits|bossaball—ticket—benefit|bossaball\ ticket\ benefit\ for\ team|bossaball\ ticket\ benefits\ for\ team|bossaball\ ticket\ benefit\ for\ the\ team|bossaball\ ticket\ benefits\ for\ the\ team|including\ bossaball\ ticket\ benefit|including\ bossaball\ ticket\ benefits|includes\ a\ bossaball\ ticket\ benefit|includes\ the\ bossaball\ ticket\ benefit|including\ a\ bossaball\ ticket\ benefit|including\ the\ bossaball\ ticket\ benefit|your\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\ packages|bossaball\ ticket\ benefit\ plans|bossaball\ ticket\ benefits\ packages|bossaball\ ticket\ benefits\ plans|bossaball\ ticket\ benefit\ for\ everyone|bossaball\ ticket\ benefits\ for\ everyone|bossaball\ ticket\ benefit\ for\ members|bossaball\ ticket\ benefit\ for\ workers|bossaball—ticket—benefits|bossaball\ ticket\ benefit\ for\ colleagues|bossaball\ ticket\ benefits\ for\ colleagues|bossaball\ ticket\ benefit\ for\ teammates|bossaball\ ticket\ benefits\ for\ teammates|bossaball\ ticket\ benefits\ for\ workers|bossaball\ ticket\ benefit\ for\ all\ workers|bossaball\ ticket\ benefit\ for\ personnel|bossaball\ ticket\ benefits\ for\ personnel|bossaball\ ticket\ benefit\ for\ all\ members|bossaball\ ticket\ benefit\ program\ for\ employees|bossaball\ ticket\ benefits\ program\ for\ employees|bossaball\ ticket\ benefit\ plan\ for\ staff|bossaball\ ticket\ benefits\ plan\ for\ staff|bossaball\ ticket\ benefit\ program\ for\ staff|bossaball\ ticket\ benefit\ plan\ for\ employees|bossaball\ ticket\ benefits\ program\ for\ staff|bossaball\ ticket\ benefits\ plan\ for\ employees|bossaball\ ticket\ benefit\ for\ our\ staff|bossaball\ ticket\ benefits\ for\ our\ staff|bossaball\ ticket\ benefit\ for\ our\ team|bossaball\ ticket\ benefits\ for\ our\ team|bossaball\ ticket\ benefit\ for\ our\ employees|employee\ bossaball\ ticket\ benefit\ program|employee\ bossaball\ ticket\ benefits\ program|employee\ bossaball\ ticket\ benefit\ plan|employees\ bossaball\ ticket\ benefit\ program|staff\ bossaball\ ticket\ benefit\ program|monthly\ bossaball\ ticket\ benefit|monthly\ bossaball\ ticket\ benefits|monthly\ bossaball\ ticket\ benefit\ program|monthly\ bossaball\ ticket\ benefits\ program|monthly\ bossaball\ ticket\ benefit\ plan|monthly\ bossaball\ ticket\ benefits\ plan|free\ bossaball\ ticket\ benefit\ plan|free\ bossaball\ ticket\ benefits\ plan|bossaball\ ticket\ benefit\ plan\ provided|bossaball\ ticket\ benefits\ plan\ provided|bossaball\ ticket\ benefit\ program\ provided|bossaball\ ticket\ benefit\ package\ provided|our\ bossaball\ ticket\ benefits|bossaball\-ticket\ benefit\ for\ staff|bossaball\-ticket\ benefits\ for\ staff|bossaball\-ticket\ benefit\ for\ employees|bossaball\-ticket\ benefit\ for\ team|bossaball\-ticket\ benefit\ for\ all\ employees|bossaball\-ticket\ benefit\ for\ all\ staff|bossaball\ ticket\ benefit\ for\ contractors|bossaball\ ticket\ benefits\ for\ contractors|bossaball\ ticket\ benefit\ scheme|bossaball\ ticket\ benefits\ scheme|a\ bossaball\-ticket\-benefit|a\ bossaball\-ticket\ benefit|a\ bossaball\ ticket\-benefit|the\ bossaball\-ticket\-benefit|the\ bossaball\-ticket\ benefits|the\ bossaball\ ticket\-benefits|the\ bossaball\-ticket\-benefits|bossaball\-ticket\ benefits\ programs|bossaball\-ticket\-benefits\ programs|bossaball\ ticket\-benefits\ programs|annual\ bossaball\ ticket\ benefit|annual\ bossaball\ ticket\ benefits|annual\ bossaball\ ticket\ benefit\ program|annual\ bossaball\ ticket\ benefit\ plan|bossaball\ ticket\ benefit\ for\ interns|bossaball\ ticket\ benefits\ for\ interns|bossaball\ ticket\ benefit\ program\ for\ interns|generous\ bossaball\ ticket\ benefit|generous\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ for\ you|bossaball\ ticket\ benefits\ for\ you|with\ a\ bossaball\ ticket\ benefit|with\ a\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ program\ for\ team|bossaball\ ticket\ benefits\ program\ for\ team|bossaball\ ticket\ benefit\ plan\ for\ team|bossaball\ ticket\ benefits\ plan\ for\ team|bossaball\ ticket\ benefit\ program\ for\ the\ team|bossaball\ ticket\ benefit\ plan\ for\ the\ team|bossaball\ ticket\ benefit\ program\ for\ our\ team|bossaball\ ticket\ benefit\ plan\ for\ our\ team|bossaball\ ticket\ benefit\ package\ for\ team|bossaball\ ticket\ benefits\ package\ for\ team|bossaball\ ticket\ benefit\ programs\ for\ team|bossaball\ ticket\ benefit\ plans\ for\ team|bossaball\ ticket\ benefit\ for\ new\ hires|bossaball\ ticket\ benefits\ for\ new\ hires|bossaball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bossaball\ ticket\ benefit|quarterly\ bossaball\ ticket\ benefits|quarterly\ bossaball\ ticket\ benefit\ program|quarterly\ bossaball\ ticket\ benefit\ plan|bossaball\ tickets\ benefit|bossaball\ tickets\ benefits|bossaball\ ticket\ benefit\ monthly|bossaball\ ticket\ benefits\ monthly|wellness\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\.\.\.|bossaball\ ticket\ benefit\ program\ for\ all\ employees|bossaball\ ticket\ benefit\ plan\ for\ all\ staff|bossaball\ ticket\ benefit\ package\ for\ employees|bossaball\ ticket\ benefit\ program\ for\ contractors|bossaball\ ticket\ benefit\ scheme\ for\ employees|bossaball\ ticket\ benefit\ for\ all\ team\ members|bossaball\ ticket\ benefit\ available\ for\ employees|bossaball\ ticket\ benefit\ included\ for\ staff|bossaball\ ticket\ benefit\ stipend|bossaball\ ticket\ benefit\ of\ \$100|bossaball\ ticket\ benefits\ program\ for\ all\ employees|bossaball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bossaball\ ticket\ benefit|free\ monthly\ bossaball\ ticket\ benefits|monthly\ free\ bossaball\ ticket\ benefit|free\ weekly\ bossaball\ ticket\ benefit|free\ annual\ bossaball\ ticket\ benefit|free\ quarterly\ bossaball\ ticket\ benefit|weekly\ bossaball\ ticket\ benefit|weekly\ bossaball\ ticket\ benefits|daily\ bossaball\ ticket\ benefit|daily\ bossaball\ ticket\ benefits|generous\ bossaball\ ticket\ benefit\ program|generous\ bossaball\ ticket\ benefits\ program|generous\ bossaball\ ticket\ benefit\ plan|generous\ bossaball\ ticket\ benefit\ package|monthly\ bossaball\ ticket\ benefit\ package|monthly\ bossaball\ ticket\ benefits\ package|annual\ bossaball\ ticket\ benefit\ package|quarterly\ bossaball\ ticket\ benefit\ package|weekly\ bossaball\ ticket\ benefit\ package|monthly\ bossaball\ ticket\ stipend\ benefit|bossaball\ ticket\ benefit\ entitlement|bossaball\ ticket\ benefits\ entitlement|bossaball\ ticket\ benefit\ offer|bossaball\ ticket\ benefits\ offer|bossaball\ ticket\ benefit\ perk|bossaball\ ticket\ benefits\ perk|bossaball\ ticket\ benefit\ available\ for\ staff|bossaball\ ticket\ benefit\ \(included\)|bossaball\ ticket\ benefits\ \(included\)|free\ bossaball\ ticket\ benefit\ for\ staff|free\ bossaball\ ticket\ benefits\ for\ staff|free\ bossaball\ ticket\ benefit\ for\ employees|free\ bossaball\ ticket\ benefits\ for\ employees|free\ bossaball\ ticket\ benefit\ for\ team|free\ bossaball\ ticket\ benefit\ for\ all\ staff|free\ bossaball\ ticket\ benefit\ for\ our\ staff|free\ bossaball\ ticket\ benefit\ for\ our\ team|our\ bossaball\ ticket\ benefit\ program|our\ bossaball\ ticket\ benefits\ program|our\ bossaball\ ticket\ benefit\ plan|our\ bossaball\ ticket\ benefits\ plan|our\ bossaball\ ticket\ benefit\ package|our\ bossaball\ ticket\ benefits\ package|your\ bossaball\ ticket\ benefit\ program|your\ bossaball\ ticket\ benefit\ plan|bossaball\ ticket\ benefit\ for\ remote\ staff|bossaball\ ticket\ benefits\ for\ remote\ staff|bossaball\ ticket\ benefit\ for\ remote\ employees|bossaball\ ticket\ benefits\ for\ remote\ employees|bossaball\ ticket\ benefit\ for\ remote\ team|bossaball\ ticket\ benefit\ for\ remote\ workers|bossaball\ ticket\ benefit\ for\ remote\ team\ members|remote\ bossaball\ ticket\ benefit|remote\ bossaball\ ticket\ benefits|remote\ bossaball\ ticket\ benefit\ program|bossaball\ ticket\ benefit\ for\ hybrid\ staff|bossaball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\ for\ on\-site\ staff|staff\ bossaball\ ticket\ benefit|staff\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ schemes|bossaball\ ticket\ benefits\ schemes|bossaball\ ticket\ benefit\ of\ \$50|bossaball\ ticket\ benefits\ of\ \$50|bossaball\ ticket\ benefit\ of\ \$25|bossaball\ ticket\ benefit\ of\ \$200|monthly\ free\ bossaball\ ticket\ benefits|free\ monthly\ bossaball\ ticket\ benefit\ program|with\ bossaball\ ticket\ benefits|with\ the\ bossaball\ ticket\ benefit|with\ the\ bossaball\ ticket\ benefits|our\ bossaball\ ticket\ benefit\ for\ staff|our\ bossaball\ ticket\ benefits\ for\ staff|our\ bossaball\ ticket\ benefit\ for\ employees|our\ bossaball\ ticket\ benefit\ for\ team|your\ bossaball\ ticket\ benefit\ for\ staff|bossaball\ ticket\ benefits\ provided|bossaball\ ticket\ benefit\ provided\ for\ staff|weekly\ bossaball\ ticket\ benefit\ program|weekly\ bossaball\ ticket\ benefits\ program|weekly\ bossaball\ ticket\ benefit\ plan|daily\ bossaball\ ticket\ benefit\ program|bossaball\ ticket\ benefit\ for\ part\-timers|bossaball\ ticket\ benefits\ for\ part\-timers|bossaball\ ticket\ benefit\ for\ part\-time\ staff|bossaball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bossaball\ ticket\ benefit|complimentary\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ for\ vendors|bossaball\ ticket\ benefits\ for\ vendors|bossaball\ ticket\ benefit\ onsite|bossaball\ ticket\ benefits\ onsite|bossaball\ ticket\ benefit\ on\-site|bossaball\ ticket\ benefit\ for\ seasonal\ staff|bossaball\ ticket\ benefits\ for\ seasonal\ staff|bossaball\ ticket\ benefit\ for\ temporary\ staff|bossaball\ ticket\ benefits\ for\ temporary\ staff|bossaball\ ticket\ benefit\ for\ contract\ staff|bossaball\ ticket\ benefits\ for\ contract\ staff|bossaball\ ticket\ benefits\ for\ on\-site\ staff|bossaball\ ticket\ benefits\ for\ on\-site\ employees|bossaball\ ticket\ benefits\ for\ hybrid\ staff|bossaball\ ticket\ benefits\ for\ hybrid\ employees|bossaball\ ticket\ benefit\ for\ hybrid\ team|bossaball\ ticket\ benefits\ for\ hybrid\ team|bossaball\ ticket\ benefits\ for\ remote\ workers|bossaball\ ticket\ benefit\ for\ on\-site\ team|bossaball\ ticket\ benefits\ for\ on\-site\ team|bossaball\ ticket\ benefit\ for\ on\-site\ workers|bossaball\ ticket\ benefits\ for\ on\-site\ workers|bossaball\ ticket\ benefit\ included\ for\ everyone|bossaball\ ticket\ benefits\ included\ for\ everyone|bossaball\ ticket\ benefit\ \(free\)|bossaball\ ticket\ benefits\ \(free\)|bossaball\ ticket\ benefit\ for\ seasonal\ employees|bossaball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bossaball\ ticket\ benefit|temporary\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\ for\ seasonal\ workers|bossaball\ ticket\ benefits\ for\ seasonal\ workers|bossaball\ ticket\ benefit\ for\ contract\ workers|bossaball\ ticket\ benefits\ for\ contract\ workers|bossaball\ ticket\ benefit\ for\ hybrid\ workers|bossaball\ ticket\ benefits\ for\ hybrid\ workers|bossaball\ ticket\ benefits\ for\ all\ workers|bossaball\ ticket\ benefit\ options|bossaball\ ticket\ benefits\ options|bossaball\ ticket\ benefit\ option|bossaball\ ticket\ benefit\ for\ volunteers|bossaball\ ticket\ benefits\ for\ volunteers|bossaball\ ticket\ benefits\?|bossaball\ ticket\ benefits:|bossaball\ ticket\ benefits\.|bossaball\ ticket\ benefits!|bossaball\ ticket\ benefits\)|bossaball\ ticket\ benefit\ included\ for\ all|employees\ bossaball\ ticket\ benefit|employees\ bossaball\ ticket\ benefits|a\ bossaball\ ticket\ benefit\ for\ employees|a\ bossaball\ ticket\ benefit\ for\ staff|the\ bossaball\ ticket\ benefit\ for\ employees|the\ bossaball\ ticket\ benefit\ for\ staff|bossaball\ ticket\ benefit\ for\ the\ whole\ team|bossaball\ ticket\ benefits\ for\ the\ whole\ team|bossaball\ ticket\ benefit\ for\ everybody|bossaball\ ticket\ benefits\ for\ everybody|paid\ bossaball\ ticket\ benefit|paid\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ reimbursement|bossaball\ ticket\ benefits\ reimbursement|bossaball\ ticket\ benefit\ for\ new\ staff|bossaball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bossaball\ ticket\ benefit|includes\ generous\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\ for\ new\ employees|bossaball\ ticket\ benefits\ for\ new\ employees|bossaball\ ticket\ benefit\ for\ all|bossaball\ ticket\ benefits\ for\ all|bossaball\ ticket\ benefit\ for\ the\ staff|bossaball\ ticket\ benefits\ for\ the\ staff|bossaball\ ticket\ benefit\ for\ the\ employees|bossaball\ ticket\ benefits\ for\ the\ employees|bossaball\ ticket\ benefit\ for\ people|bossaball\ ticket\ benefits\ for\ people|bossaball\ ticket\ benefit\ for\ the\ office|bossaball\ ticket\ benefits\ for\ the\ office|offers\ bossaball\ ticket\ benefit|offers\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ at\ no\ cost|bossaball\ ticket\ benefits\ at\ no\ cost|bossaball\ ticket\ benefit\ annually|bossaball\ ticket\ benefits\ annually|bossaball\ ticket\ benefit\ yearly|bossaball\ ticket\ benefits\ yearly|bossaball\ ticket\ benefit\ for\ staff\ members|bossaball\ ticket\ benefits\ for\ staff\ members|bossaball\ ticket\ benefit\ of\ \$75|bossaball\ ticket\ benefit\ of\ \$150|bossaball\ ticket\ benefit\ of\ \$1000|yearly\ bossaball\ ticket\ benefit|yearly\ bossaball\ ticket\ benefits|we\ offer\ a\ bossaball\ ticket\ benefit|we\ offer\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\ applies|bossaball\ ticket\ benefits\ apply|bossaball\ ticket\ benefit\ eligibility|bossaball\ ticket\ benefits\ eligibility|bossaball\ ticket\ benefit\ for\ freelancers|bossaball\ ticket\ benefits\ for\ freelancers|bossaball\ ticket\ benefit\ for\ gig\ workers|bossaball\ ticket\ benefit\ for\ shift\ workers|bossaball\ ticket\ benefit\ for\ night\ staff|bossaball\ ticket\ benefit\ for\ weekend\ staff|bossaball\ ticket\ benefit\ for\ hourly\ staff|bossaball\ ticket\ benefit\ for\ managers|bossaball\ ticket\ benefit\ for\ directors|bossaball\ ticket\ benefit\ for\ drivers|bossaball\ ticket\ benefit\ for\ nurses|bossaball\ ticket\ benefit\ for\ trainees|bossaball\ ticket\ benefit\ for\ part\-time\ workers|bossaball\ ticket\ benefits\ for\ part\-time\ workers|bossaball\ ticket\ benefit\ for\ full\-time\ workers|bossaball\ ticket\ benefits\ for\ full\-time\ workers|bossaball\ ticket\ benefit\ for\ our\ contractors|bossaball\ ticket\ benefits\ for\ our\ contractors|bossaball\ ticket\ benefit\ of\ \$250|bossaball\ ticket\ benefit\ of\ \$300|bossaball\ ticket\ benefit\ worth\ \$100|bossaball\ ticket\ benefit\ worth\ \$500|bossaball\ ticket\ benefit\ up\ to\ \$100|bossaball\ ticket\ benefits\ up\ to\ \$100|bossaball\ ticket\ benefit\ \(monthly\)|bossaball\ ticket\ benefits\ \(monthly\)|bossaball\ ticket\ benefit\ \(remote\)|bossaball\ ticket\ benefit\ \(for\ employees\)|bossaball\ ticket\ benefit\ subsidy|bossaball\ ticket\ benefit\ discount|bossaball\ ticket\ benefit\ voucher|subsidized\ bossaball\ ticket\ benefit|subsidized\ bossaball\ ticket\ benefits|company\ bossaball\ ticket\ benefit|company\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ –\ program|bossaball\ ticket\ benefit\ –\ included|bossaball\ ticket\ benefit!!|bossaball\ ticket\ benefits!!|bossaball\ ticket\ benefit!\?|bossaball\ ticket\ benefit\ for\ students|bossaball\ ticket\ benefits\ for\ students|bossaball\ ticket\ benefit\ for\ learners|bossaball\ ticket\ benefits\ for\ learners|bossaball\ ticket\ benefit\ for\ pupils|bossaball\ ticket\ benefit\ for\ teachers|bossaball\ ticket\ benefit\ for\ parents|bossaball\ ticket\ benefit\ for\ graduates|bossaball\ ticket\ benefit\ for\ alumni|bossaball\ ticket\ benefit\ for\ a\ student|student\ bossaball\ ticket\ benefit|student\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ credit|bossaball\ ticket\ benefits\ credit|bossaball\ ticket\ benefit\ credits|bossaball\ ticket\ benefit\ worth\ \$250|bossaball\ ticket\ benefits\ worth\ \$250|bossaball\ ticket\ benefit\ worth\ \$50|bossaball\ ticket\ benefit\ worth\ \$200|bossaball\ ticket\ benefit\ worth\ \$75|bossaball\ ticket\ benefit\ worth\ \$150|bossaball\ ticket\ benefit\ of\ \$500|bossaball\ ticket\ benefits\ of\ \$500|bossaball\ ticket\ benefit\ up\ to\ \$250|bossaball\ ticket\ benefits\ up\ to\ \$250|bossaball\ ticket\ benefit\ allowance|bossaball\ ticket\ benefits\ allowance|bossaball\ ticket\ benefit\ cashback|bossaball\ ticket\ benefit\ rebate|bossaball\ ticket\ benefit\ refund|bossaball\ ticket\ benefit\-programs|bossaball\ ticket\ benefits\-programs|bossaball\ ticket\ benefit\-plans|bossaball\ ticket\ benefit\-packages|bossaball\ ticket\ benefit–program|bossaball\ ticket\ benefit–programs|bossaball\ ticket\ benefit–plan|bossaball\ ticket\ benefit–plans|bossaball\ ticket\ benefit–package|bossaball\ ticket\ benefit–packages|bossaball\ ticket\ benefits–program|bossaball\ ticket\ benefits–programs|bossaball\ ticket\ benefit—program|bossaball\ ticket\ benefit—programs|bossaball\ ticket\ benefit—plan|bossaball\ ticket\ benefit—package|bossaball\ ticket\ benefit\ \(staff\)|bossaball\ ticket\ benefits\ \(staff\)|bossaball\ ticket\ benefit\ \(employees\)|bossaball\ ticket\ benefit\ \(team\)|bossaball\ ticket\ benefit\ \(all\ staff\)|bossaball\ ticket\ benefit\ \(everyone\)|bossaball\ ticket\ benefit\ \(for\ staff\)|no\ bossaball\ ticket\ benefit|no\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ policy|bossaball\ ticket\ benefits\ policy|bossaball\ ticket\ benefit\ policies|bossaball\ ticket\ benefits–plan|bossaball\ ticket\ benefits–plans|bossaball\ ticket\ benefits–package|bossaball\ ticket\ benefits–packages|bossaball\ ticket\ benefits—program|bossaball\ ticket\ benefits—programs|bossaball\ ticket\ benefits—plan|bossaball\ ticket\ benefits—plans|bossaball\ ticket\ benefits—package|bossaball\ ticket\ benefits—packages|bossaball\ ticket\ benefit—plans|bossaball\ ticket\ benefit—packages|bossaball\ ticket\ benefit\-perk|bossaball\ ticket\ benefit\-perks|bossaball\ ticket\ benefits\-perk|bossaball\ ticket\ benefit\-scheme|bossaball\ ticket\ benefit\-schemes|bossaball\ ticket\ benefit\-option|bossaball\ ticket\ benefit\-options|bossaball\ ticket\ benefit\-policy|bossaball\ ticket\ benefit\-policies|bossaball\ ticket\ benefit\-entitlement|bossaball\ ticket\ benefit\-reimbursement|bossaball\ ticket\ benefit\-stipend|bossaball\ ticket\ benefit\-allowance|a\ bossaball\ ticket\ benefit\ plan|a\ bossaball\ ticket\ benefit\ plans|a\ bossaball\ ticket\ benefit\ package|a\ bossaball\ ticket\ benefit\ packages|a\ bossaball\ ticket\ benefits\ plan|a\ bossaball\ ticket\ benefits\ package|a\ bossaball\ ticket\ benefit\ perk|a\ bossaball\ ticket\ benefit\ scheme|a\ bossaball\ ticket\ benefit\ policy|the\ bossaball\ ticket\ benefit\ plan|the\ bossaball\ ticket\ benefit\ package|the\ bossaball\ ticket\ benefits\ plan|the\ bossaball\ ticket\ benefits\ package|the\ bossaball\ ticket\ benefit\ perk|the\ bossaball\ ticket\ benefit\ scheme|bossaball\ ticket\ benefit\ today|bossaball\ ticket\ benefits\ today|bossaball\ ticket\ benefit\ now|bossaball\ ticket\ benefits\ now|bossaball\ ticket\ benefit\ plan\ today|bossaball\ ticket\ benefit\ program\ today|bossaball\ ticket\ benefit\ of\ \$400|bossaball\ ticket\ benefits\ of\ \$400|bossaball\ ticket\ benefit\ worth\ \$400|bossaball\ ticket\ benefits\ worth\ \$400|bossaball\ ticket\ benefit\ up\ to\ \$400|bossaball\ ticket\ benefits\ up\ to\ \$400|bossaball\ ticket\ benefit\ of\ \$600|bossaball\ ticket\ benefits\ of\ \$600|bossaball\ ticket\ benefit\ worth\ \$600|bossaball\ ticket\ benefits\ worth\ \$600|bossaball\ ticket\ benefit\ up\ to\ \$600|bossaball\ ticket\ benefits\ up\ to\ \$600|bossaball\ ticket\ benefit\ of\ \$800|bossaball\ ticket\ benefits\ of\ \$800|bossaball\ ticket\ benefit\ worth\ \$800|bossaball\ ticket\ benefits\ worth\ \$800|bossaball\ ticket\ benefit\ up\ to\ \$800|bossaball\ ticket\ benefits\ up\ to\ \$800|bossaball\ ticket\ benefit\ for\ dads|bossaball\ ticket\ benefits\ for\ dads|bossaball\ ticket\ benefit\ for\ fathers|bossaball\ ticket\ benefits\ for\ fathers|bossaball\ ticket\ benefits\ for\ parents|bossaball\ ticket\ benefit\ for\ crew|bossaball\ ticket\ benefits\ for\ crew|bossaball\ ticket\ benefit\ for\ aides|bossaball\ ticket\ benefits\ for\ aides|bossaball\ ticket\ benefit\ for\ temps|bossaball\ ticket\ benefits\ for\ temps|bossaball\ ticket\ benefit\ for\ helpers|bossaball\ ticket\ benefits\ for\ helpers|bossaball\ ticket\ benefit\ for\ apprentices|bossaball\ ticket\ benefits\ for\ apprentices|bossaball\ ticket\ benefit\ for\ applicants|bossaball\ ticket\ benefits\ for\ applicants|bossaball\ ticket\ benefit\ for\ candidates|bossaball\ ticket\ benefits\ for\ candidates|bossaball\ ticket\ benefit\ for\ executives|bossaball\ ticket\ benefits\ for\ executives|bossaball\ ticket\ benefit\ bonus|bossaball\ ticket\ benefits\ bonus|bossaball\ ticket\ benefit\ grant|bossaball\ ticket\ benefits\ grant|bossaball\ ticket\ benefit\ points|bossaball\ ticket\ benefits\ points|bossaball\ ticket\ benefit\ reward|bossaball\ ticket\ benefits\ reward|bossaball\ ticket\ benefit\ coverage|bossaball\ ticket\ benefits\ coverage|bossaball\ ticket\ benefit\ fund|bossaball\ ticket\ benefits\ fund|bossaball\ ticket\ benefit\ support|bossaball\ ticket\ benefits\ support|additional\ bossaball\ ticket\ benefit|additional\ bossaball\ ticket\ benefits|extra\ bossaball\ ticket\ benefit|extra\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ \$400|bossaball\ ticket\ benefits\ \$400|bossaball\ ticket\ benefit\ \$600|bossaball\ ticket\ benefits\ \$600|bossaball\ ticket\ benefit\ \$800|bossaball\ ticket\ benefits\ \$800|bossaball\ ticket\ benefit\ \$900|bossaball\ ticket\ benefits\ \$900|bossaball\ ticket\ benefit\ of\ \$900|bossaball\ ticket\ benefits\ of\ \$900|bossaball\ ticket\ benefit\ worth\ \$900|bossaball\ ticket\ benefits\ worth\ \$900|bossaball\ ticket\ benefit\ up\ to\ \$900|bossaball\ ticket\ benefits\ up\ to\ \$900|bossaball\ ticket\ benefit\ for\ moms|bossaball\ ticket\ benefits\ for\ moms|bossaball\ ticket\ benefit\ for\ mothers|bossaball\ ticket\ benefits\ for\ mothers|bossaball\ ticket\ benefit\ for\ kids|bossaball\ ticket\ benefits\ for\ kids|bossaball\ ticket\ benefit\ for\ children|bossaball\ ticket\ benefits\ for\ children|bossaball\ ticket\ benefit\ for\ seniors|bossaball\ ticket\ benefits\ for\ seniors|bossaball\ ticket\ benefit\ for\ retirees|bossaball\ ticket\ benefits\ for\ retirees|bossaball\ ticket\ benefit\ for\ veterans|bossaball\ ticket\ benefits\ for\ veterans|bossaball\ ticket\ benefit\ for\ spouses|bossaball\ ticket\ benefits\ for\ spouses|bossaball\ ticket\ benefit\ for\ partners|bossaball\ ticket\ benefits\ for\ partners|bossaball\ ticket\ benefit\ for\ families|bossaball\ ticket\ benefits\ for\ families|bossaball\ ticket\ benefit\ for\ dependents|bossaball\ ticket\ benefits\ for\ dependents|bossaball\ ticket\ benefit\ card|bossaball\ ticket\ benefits\ card|bossaball\ ticket\ benefit\ pass|bossaball\ ticket\ benefits\ pass|bossaball\ ticket\ benefit\ access|bossaball\ ticket\ benefits\ access|bossaball\ ticket\ benefit\ entry|bossaball\ ticket\ benefits\ entry|bossaball\ ticket\ benefit\ \$1000|bossaball\ ticket\ benefits\ \$1000|bossaball\ ticket\ benefit\ worth\ \$1000|bossaball\ ticket\ benefits\ worth\ \$1000|bossaball\ ticket\ benefit\ up\ to\ \$1000|bossaball\ ticket\ benefits\ up\ to\ \$1000|bossaball\ ticket\ benefit\ \$125|bossaball\ ticket\ benefits\ \$125|bossaball\ ticket\ benefit\ \$175|bossaball\ ticket\ benefits\ \$175|bossaball\ ticket\ benefit\ for\ grandparents|bossaball\ ticket\ benefits\ for\ grandparents|bossaball\ ticket\ benefit\ for\ toddlers|bossaball\ ticket\ benefits\ for\ toddlers|bossaball\ ticket\ benefit\ for\ infants|bossaball\ ticket\ benefits\ for\ infants|bossaball\ ticket\ benefit\ for\ babies|bossaball\ ticket\ benefits\ for\ babies|bossaball\ ticket\ benefit\ for\ teens|bossaball\ ticket\ benefits\ for\ teens|bossaball\ ticket\ benefit\ for\ teenagers|bossaball\ ticket\ benefits\ for\ teenagers|bossaball\ ticket\ benefit\ for\ adults|bossaball\ ticket\ benefits\ for\ adults|bossaball\ ticket\ benefit\ for\ women|bossaball\ ticket\ benefits\ for\ women|bossaball\ ticket\ benefit\ for\ men|bossaball\ ticket\ benefits\ for\ men|bossaball\ ticket\ benefit\ for\ girls|bossaball\ ticket\ benefits\ for\ girls|bossaball\ ticket\ benefit\ for\ boys|bossaball\ ticket\ benefits\ for\ boys|bossaball\ ticket\ benefit\ ticket|bossaball\ ticket\ benefits\ ticket|bossaball\ ticket\ benefits\ voucher|bossaball\ ticket\ benefit\ membership|bossaball\ ticket\ benefits\ membership|bossaball\ ticket\ benefit\ subscription|bossaball\ ticket\ benefits\ subscription|bossaball\ ticket\ benefit\ \$1500|bossaball\ ticket\ benefits\ \$1500|bossaball\ ticket\ benefit\ worth\ \$1500|bossaball\ ticket\ benefits\ worth\ \$1500|bossaball\ ticket\ benefit\ up\ to\ \$1500|bossaball\ ticket\ benefits\ up\ to\ \$1500|bossaball\ ticket\ benefit\ \$225|bossaball\ ticket\ benefits\ \$225|bossaball\ ticket\ benefit\ \$275|bossaball\ ticket\ benefits\ \$275|bossaball\ ticket\ benefit\ is\ included|bossaball\ ticket\ benefits\ are\ included|bossaball\ ticket\ benefit\ is\ provided|bossaball\ ticket\ benefits\ are\ provided|bossaball\ ticket\ benefit\ \-\ included|bossaball\ ticket\ benefits\ \-\ included|bossaball\ ticket\ benefit\ \-\ provided|bossaball\ ticket\ benefits\ \-\ provided|a\ monthly\ bossaball\ ticket\ benefit|a\ monthly\ bossaball\ ticket\ benefits|the\ monthly\ bossaball\ ticket\ benefit|bossaball\ ticket\ benefit\ per\ month|bossaball\ ticket\ benefits\ per\ month|bossaball\ ticket\ benefit\ per\ year|bossaball\ ticket\ benefits\ per\ year|bossaball\ ticket\ benefit\ \(worth\ \$100\)|bossaball\ ticket\ benefits\ \(worth\ \$100\)|bossaball\ ticket\ benefit\ \&\ more|bossaball\ ticket\ benefits\ \&\ more|bossaball\ ticket\ benefit\ from\ day\ one|bossaball\ ticket\ benefits\ from\ day\ one|bossaball\ ticket\ benefit\ for\ every\ employee|bossaball\ ticket\ benefits\ for\ every\ employee|bossaball\ ticket\ benefit\ for\ each\ employee|bossaball\ ticket\ benefits\ for\ each\ employee|bossaball\ ticket\ benefit\ for\ every\ worker|bossaball\ ticket\ benefits\ for\ every\ worker|bossaball\ ticket\ benefit\ for\ each\ worker|bossaball\ ticket\ benefits\ for\ each\ worker|bossaball\ ticket\ benefit\ for\ employee|bossaball\ ticket\ benefits\ for\ employee|bossaball\ ticket\ benefit\ for\ worker|bossaball\ ticket\ benefits\ for\ worker|bossaball\ ticket\ benefit\ for\ all\ the\ staff|bossaball\ ticket\ benefits\ for\ all\ the\ staff|bossaball\ ticket\ benefit\ for\ all\ the\ employees|bossaball\ ticket\ benefits\ for\ all\ the\ employees|bossaball\ ticket\ benefit\ perks|bossaball\ ticket\ benefits\ perks|bossaball\ ticket\ benefit\ weekly|bossaball\ ticket\ benefits\ weekly|bossaball\ ticket\ benefit\ \$700|bossaball\ ticket\ benefits\ \$700|bossaball\ ticket\ benefit\ \$500|bossaball\ ticket\ benefits\ \$500|bossaball\ ticket\ benefit\ worth\ \$950|bossaball\ ticket\ benefits\ worth\ \$950|bossaball\ ticket\ benefit\ worth\ \$700|bossaball\ ticket\ benefits\ worth\ \$700|bossaball\ ticket\ benefit\ up\ to\ \$700|bossaball\ ticket\ benefits\ up\ to\ \$700|bossaball\ ticket\ benefit\ for\ sons|bossaball\ ticket\ benefits\ for\ sons|bossaball\ ticket\ benefit\ for\ daughters|bossaball\ ticket\ benefits\ for\ daughters|bossaball\ ticket\ benefit\ for\ siblings|bossaball\ ticket\ benefits\ for\ siblings|bossaball\ ticket\ benefit\ for\ brothers|bossaball\ ticket\ benefits\ for\ brothers|bossaball\ ticket\ benefit\ for\ sisters|bossaball\ ticket\ benefits\ for\ sisters|bossaball\ ticket\ benefit\ for\ husbands|bossaball\ ticket\ benefits\ for\ husbands|bossaball\ ticket\ benefit\ for\ wives|bossaball\ ticket\ benefits\ for\ wives|bossaball\ ticket\ benefit\ for\ grandchildren|bossaball\ ticket\ benefits\ for\ grandchildren|bossaball\ ticket\ benefit\ for\ nieces|bossaball\ ticket\ benefits\ for\ nieces|bossaball\ ticket\ benefit\ for\ nephews|bossaball\ ticket\ benefits\ for\ nephews|bossaball\ ticket\ benefit\ for\ uncles|bossaball\ ticket\ benefits\ for\ uncles|bossaball\ ticket\ benefit\ for\ aunts|bossaball\ ticket\ benefits\ for\ aunts|bossaball\ ticket\ benefit\ for\ cousins|bossaball\ ticket\ benefits\ for\ cousins|bossaball\ ticket\ benefit\ wallet|bossaball\ ticket\ benefits\ wallet|bossaball\ ticket\ benefit\ gift|bossaball\ ticket\ benefits\ gift|bossaball\ ticket\ benefit\ coupon|bossaball\ ticket\ benefits\ coupon|bossaball\ ticket\ benefit\ deal|bossaball\ ticket\ benefits\ deal|bossaball\ ticket\ benefit\ credit\ card|bossaball\ ticket\ benefits\ credit\ card|bossaball\ ticket\ benefit\ gift\ card|bossaball\ ticket\ benefits\ gift\ card|bossaball\ ticket\ benefit\ \$2000|bossaball\ ticket\ benefits\ \$2000|bossaball\ ticket\ benefit\ worth\ \$2000|bossaball\ ticket\ benefits\ worth\ \$2000|bossaball\ ticket\ benefit\ up\ to\ \$2000|bossaball\ ticket\ benefits\ up\ to\ \$2000|bossaball\ ticket\ benefit\ \$325|bossaball\ ticket\ benefits\ \$325|bossaball\ ticket\ benefit\ \$375|bossaball\ ticket\ benefits\ \$375|bossaball\ ticket\ benefit…|bossaball\ ticket\ benefits…|bossaball\ ticket\ benefit\ …|bossaball\ ticket\ benefits\ …|bossaball\ ticket\ benefit\-|bossaball\ ticket\ benefits\-|bossaball\ ticket\ benefit\ \-|bossaball\ ticket\ benefits\ \-|bossaball\ ticket\ benefit–|bossaball\ ticket\ benefits–|bossaball\ ticket\ benefit—|bossaball\ ticket\ benefits—|bossaball\ ticket\ benefit\ wallet\ for\ employees|bossaball\ ticket\ benefits\ wallet\ for\ employees|bossaball\ ticket\ benefit\ wallet\ for\ staff|bossaball\ ticket\ benefits\ wallet\ for\ staff|bossaball\ ticket\ benefit\ for\ in\-laws|bossaball\ ticket\ benefits\ for\ in\-laws|bossaball\ ticket\ benefit\ for\ stepchildren|bossaball\ ticket\ benefits\ for\ stepchildren|bossaball\ ticket\ benefit\ for\ stepkids|bossaball\ ticket\ benefits\ for\ stepkids|bossaball\ ticket\ benefit\ for\ foster\ children|bossaball\ ticket\ benefits\ for\ foster\ children|bossaball\ ticket\ benefit\ for\ adopted\ children|bossaball\ ticket\ benefits\ for\ adopted\ children|bossaball\ ticket\ benefit\ for\ godchildren|bossaball\ ticket\ benefits\ for\ godchildren|bossaball\ ticket\ benefit\ for\ grandsons|bossaball\ ticket\ benefits\ for\ grandsons|bossaball\ ticket\ benefit\ for\ granddaughters|bossaball\ ticket\ benefits\ for\ granddaughters|bossaball\ ticket\ benefit\ for\ great\-grandchildren|bossaball\ ticket\ benefits\ for\ great\-grandchildren|bossaball\ ticket\ benefit\ for\ parents\-in\-law|bossaball\ ticket\ benefits\ for\ parents\-in\-law|bossaball\ ticket\ benefit\ for\ mothers\-in\-law|bossaball\ ticket\ benefits\ for\ mothers\-in\-law|bossaball\ ticket\ benefit\ for\ fathers\-in\-law|bossaball\ ticket\ benefits\ for\ fathers\-in\-law|bossaball\ ticket\ benefit\ for\ sisters\-in\-law|bossaball\ ticket\ benefits\ for\ sisters\-in\-law|bossaball\ ticket\ benefit\ for\ brothers\-in\-law|bossaball\ ticket\ benefits\ for\ brothers\-in\-law|bossaball\ ticket\ benefit\ check|bossaball\ ticket\ benefits\ check|bossaball\ ticket\ benefit\ payout|bossaball\ ticket\ benefits\ payout|bossaball\ ticket\ benefit\ app|bossaball\ ticket\ benefits\ app|bossaball\ ticket\ benefit\ portal|bossaball\ ticket\ benefits\ portal|bossaball\ ticket\ benefit\ account|bossaball\ ticket\ benefits\ account|bossaball\ ticket\ benefit\ balance|bossaball\ ticket\ benefits\ balance|bossaball\ ticket\ benefit\ \$2500|bossaball\ ticket\ benefits\ \$2500|bossaball\ ticket\ benefit\ worth\ \$2500|bossaball\ ticket\ benefits\ worth\ \$2500|bossaball\ ticket\ benefit\ up\ to\ \$2500|bossaball\ ticket\ benefits\ up\ to\ \$2500|bossaball\ ticket\ benefit\ \$100|bossaball\ ticket\ benefits\ \$100|bossaball\ ticket\ benefit\ \$425|bossaball\ ticket\ benefits\ \$425|bossaball\ ticket\ benefit\ \$475|bossaball\ ticket\ benefits\ \$475|bossaball\ ticket\ benefit\ each\ month|bossaball\ ticket\ benefits\ each\ month|bossaball\ ticket\ benefit\ every\ month|bossaball\ ticket\ benefits\ every\ month|bossaball\ ticket\ benefit\ each\ year|bossaball\ ticket\ benefits\ each\ year|bossaball\ ticket\ benefit\ every\ year|bossaball\ ticket\ benefits\ every\ year|bossaball\ ticket\ benefit\ each\ week|bossaball\ ticket\ benefits\ each\ week|bossaball\ ticket\ benefit\ every\ week|bossaball\ ticket\ benefits\ every\ week|bossaball\ ticket\ benefit\ each\ day|bossaball\ ticket\ benefits\ each\ day|bossaball\ ticket\ benefit\ every\ day|bossaball\ ticket\ benefits\ every\ day|bossaball\ ticket\ benefit\ per\ week|bossaball\ ticket\ benefits\ per\ week|bossaball\ ticket\ benefit\ per\ day|bossaball\ ticket\ benefits\ per\ day|bossaball\ ticket\ benefit;|bossaball\ ticket\ benefits;|bossaball\ ticket\ benefit,|bossaball\ ticket\ benefits,|bossaball\ ticket\ benefit\ check\ for\ employees|bossaball\ ticket\ benefits\ check\ for\ employees|bossaball\ ticket\ benefit\ account\ for\ staff|bossaball\ ticket\ benefits\ account\ for\ staff|free\ bossaball\ ticket\ benefits\ for\ all\ staff|free\ bossaball\ ticket\ benefit\ for\ all\ employees|free\ bossaball\ ticket\ benefits\ for\ all\ employees|free\ bossaball\ ticket\ benefits\ for\ team|free\ bossaball\ ticket\ benefit\ for\ volunteers|free\ bossaball\ ticket\ benefits\ for\ volunteers|free\ bossaball\ ticket\ benefit\ for\ workers|free\ bossaball\ ticket\ benefits\ for\ workers|free\ bossaball\ ticket\ benefit\ for\ everyone|free\ bossaball\ ticket\ benefits\ for\ everyone|free\ bossaball\ ticket\ benefit\ for\ team\ members|free\ bossaball\ ticket\ benefits\ for\ team\ members|free\ bossaball\ ticket\ benefit\ for\ colleagues|free\ bossaball\ ticket\ benefits\ for\ colleagues|includes\ bossaball\ ticket\ benefit\ for\ staff|includes\ bossaball\ ticket\ benefits\ for\ staff|includes\ bossaball\ ticket\ benefit\ for\ employees|includes\ bossaball\ ticket\ benefits\ for\ employees|includes\ bossaball\ ticket\ benefit\ for\ all\ staff|includes\ bossaball\ ticket\ benefits\ for\ all\ staff|includes\ bossaball\ ticket\ benefit\ for\ all\ employees|includes\ bossaball\ ticket\ benefits\ for\ all\ employees|includes\ bossaball\ ticket\ benefit\ for\ team|includes\ bossaball\ ticket\ benefits\ for\ team|includes\ bossaball\ ticket\ benefit\ for\ volunteers|includes\ bossaball\ ticket\ benefits\ for\ volunteers|includes\ bossaball\ ticket\ benefit\ for\ workers|includes\ bossaball\ ticket\ benefits\ for\ workers|includes\ bossaball\ ticket\ benefit\ for\ everyone|includes\ bossaball\ ticket\ benefits\ for\ everyone|includes\ bossaball\ ticket\ benefit\ for\ team\ members|includes\ bossaball\ ticket\ benefits\ for\ team\ members|includes\ bossaball\ ticket\ benefit\ for\ colleagues|includes\ bossaball\ ticket\ benefits\ for\ colleagues|with\ bossaball\ ticket\ benefit\ for\ staff|with\ bossaball\ ticket\ benefits\ for\ staff|with\ bossaball\ ticket\ benefit\ for\ employees|with\ bossaball\ ticket\ benefits\ for\ employees|with\ bossaball\ ticket\ benefit\ for\ all\ staff|with\ bossaball\ ticket\ benefits\ for\ all\ staff|with\ bossaball\ ticket\ benefit\ for\ all\ employees|with\ bossaball\ ticket\ benefits\ for\ all\ employees|with\ bossaball\ ticket\ benefit\ for\ team|with\ bossaball\ ticket\ benefits\ for\ team|with\ bossaball\ ticket\ benefit\ for\ volunteers|with\ bossaball\ ticket\ benefits\ for\ volunteers|with\ bossaball\ ticket\ benefit\ for\ workers|with\ bossaball\ ticket\ benefits\ for\ workers|with\ bossaball\ ticket\ benefit\ for\ everyone|with\ bossaball\ ticket\ benefits\ for\ everyone|with\ bossaball\ ticket\ benefit\ for\ team\ members|with\ bossaball\ ticket\ benefits\ for\ team\ members|with\ bossaball\ ticket\ benefit\ for\ colleagues|with\ bossaball\ ticket\ benefits\ for\ colleagues|our\ bossaball\ ticket\ benefits\ for\ employees|our\ bossaball\ ticket\ benefit\ for\ all\ staff|our\ bossaball\ ticket\ benefits\ for\ all\ staff|our\ bossaball\ ticket\ benefit\ for\ all\ employees|our\ bossaball\ ticket\ benefits\ for\ all\ employees|our\ bossaball\ ticket\ benefits\ for\ team|our\ bossaball\ ticket\ benefit\ for\ volunteers|our\ bossaball\ ticket\ benefits\ for\ volunteers|our\ bossaball\ ticket\ benefit\ for\ workers|our\ bossaball\ ticket\ benefits\ for\ workers|our\ bossaball\ ticket\ benefit\ for\ everyone|our\ bossaball\ ticket\ benefits\ for\ everyone|our\ bossaball\ ticket\ benefit\ for\ team\ members|our\ bossaball\ ticket\ benefits\ for\ team\ members|our\ bossaball\ ticket\ benefit\ for\ colleagues|our\ bossaball\ ticket\ benefits\ for\ colleagues|your\ bossaball\ ticket\ benefits\ for\ staff|your\ bossaball\ ticket\ benefit\ for\ employees|your\ bossaball\ ticket\ benefits\ for\ employees|your\ bossaball\ ticket\ benefit\ for\ all\ staff|your\ bossaball\ ticket\ benefits\ for\ all\ staff|your\ bossaball\ ticket\ benefit\ for\ all\ employees|your\ bossaball\ ticket\ benefits\ for\ all\ employees|your\ bossaball\ ticket\ benefit\ for\ team|your\ bossaball\ ticket\ benefits\ for\ team|your\ bossaball\ ticket\ benefit\ for\ volunteers|your\ bossaball\ ticket\ benefits\ for\ volunteers|your\ bossaball\ ticket\ benefit\ for\ workers|your\ bossaball\ ticket\ benefits\ for\ workers|your\ bossaball\ ticket\ benefit\ for\ everyone|your\ bossaball\ ticket\ benefits\ for\ everyone|your\ bossaball\ ticket\ benefit\ for\ team\ members|your\ bossaball\ ticket\ benefits\ for\ team\ members|your\ bossaball\ ticket\ benefit\ for\ colleagues|your\ bossaball\ ticket\ benefits\ for\ colleagues|bossaball\ ticket\ benefit\ for\ widows|bossaball\ ticket\ benefits\ for\ widows|bossaball\ ticket\ benefit\ for\ widowers|bossaball\ ticket\ benefits\ for\ widowers|bossaball\ ticket\ benefit\ for\ orphans|bossaball\ ticket\ benefits\ for\ orphans|bossaball\ ticket\ benefit\ for\ foster\ parents|bossaball\ ticket\ benefits\ for\ foster\ parents|bossaball\ ticket\ benefit\ for\ single\ parents|bossaball\ ticket\ benefits\ for\ single\ parents|bossaball\ ticket\ benefit\ for\ new\ parents|bossaball\ ticket\ benefits\ for\ new\ parents|bossaball\ ticket\ benefit\ for\ expecting\ mothers|bossaball\ ticket\ benefits\ for\ expecting\ mothers|bossaball\ ticket\ benefit\ for\ pregnant\ women|bossaball\ ticket\ benefits\ for\ pregnant\ women|bossaball\ ticket\ benefit\ helpline|bossaball\ ticket\ benefits\ helpline|bossaball\ ticket\ benefit\ hotline|bossaball\ ticket\ benefits\ hotline|bossaball\ ticket\ benefit\ center|bossaball\ ticket\ benefits\ center|bossaball\ ticket\ benefit\ centre|bossaball\ ticket\ benefits\ centre|bossaball\ ticket\ benefit\ office|bossaball\ ticket\ benefits\ office|bossaball\ ticket\ benefit\ desk|bossaball\ ticket\ benefits\ desk|bossaball\ ticket\ benefit\ line|bossaball\ ticket\ benefits\ line|bossaball\ ticket\ benefit\ \$3000|bossaball\ ticket\ benefits\ \$3000|bossaball\ ticket\ benefit\ worth\ \$3000|bossaball\ ticket\ benefits\ worth\ \$3000|bossaball\ ticket\ benefit\ up\ to\ \$3000|bossaball\ ticket\ benefits\ up\ to\ \$3000|bossaball\ ticket\ benefit\ \$525|bossaball\ ticket\ benefits\ \$525|bossaball\ ticket\ benefit\ \$575|bossaball\ ticket\ benefits\ \$575|bossaball\ ticket\ benefit\ twice\ a\ month|bossaball\ ticket\ benefits\ twice\ a\ month|bossaball\ ticket\ benefit\ twice\ a\ year|bossaball\ ticket\ benefits\ twice\ a\ year|bossaball\ ticket\ benefit\ once\ a\ month|bossaball\ ticket\ benefits\ once\ a\ month|bossaball\ ticket\ benefit\ once\ a\ year|bossaball\ ticket\ benefits\ once\ a\ year|bossaball\ ticket\ benefit\.\.|bossaball\ ticket\ benefits\.\.|free\ bossaball\-ticket\ benefit|free\ bossaball\-ticket\ benefits|includes\ bossaball\-ticket\ benefit|includes\ bossaball\-ticket\ benefits|with\ bossaball\-ticket\ benefit|with\ bossaball\-ticket\ benefits|our\ bossaball\-ticket\ benefit|our\ bossaball\-ticket\ benefits|your\ bossaball\-ticket\ benefit|your\ bossaball\-ticket\ benefits|a\ bossaball\-ticket\ benefits|the\ bossaball\-ticket\ benefit|monthly\ bossaball\-ticket\ benefit|monthly\ bossaball\-ticket\ benefits|annual\ bossaball\-ticket\ benefit|annual\ bossaball\-ticket\ benefits|generous\ bossaball\-ticket\ benefit|generous\ bossaball\-ticket\ benefits|paid\ bossaball\-ticket\ benefit|paid\ bossaball\-ticket\ benefits|bossaball\-ticket\ benefits\ for\ employees|bossaball\-ticket\ benefits\ for\ all\ staff|bossaball\-ticket\ benefits\ for\ all\ employees|bossaball\-ticket\ benefits\ for\ team|bossaball\-ticket\ benefit\ for\ volunteers|bossaball\-ticket\ benefits\ for\ volunteers|bossaball\-ticket\ benefit\ for\ workers|bossaball\-ticket\ benefits\ for\ workers|bossaball\-ticket\ benefit\ for\ everyone|bossaball\-ticket\ benefits\ for\ everyone|bossaball\-ticket\ benefit\ for\ team\ members|bossaball\-ticket\ benefits\ for\ team\ members|bossaball\-ticket\ benefit\ for\ colleagues|bossaball\-ticket\ benefits\ for\ colleagues|bossaball\-ticket\ benefit\ for\ contractors|bossaball\-ticket\ benefits\ for\ contractors|bossaball\-ticket\ benefit\ for\ interns|bossaball\-ticket\ benefits\ for\ interns|bossaball\-ticket\ benefit\ package|bossaball\-ticket\ benefits\ package|bossaball\-ticket\ benefit\ scheme|bossaball\-ticket\ benefits\ scheme|bossaball\-ticket\ benefit\ policy|bossaball\-ticket\ benefits\ policy|bossaball\-ticket\ benefit\ perk|bossaball\-ticket\ benefits\ perk|bossaball\-ticket\ benefit\ options|bossaball\-ticket\ benefits\ options|bossaball\ ticket\ benefit\ \$3500|bossaball\ ticket\ benefits\ \$3500|bossaball\ ticket\ benefit\ worth\ \$3500|bossaball\ ticket\ benefits\ worth\ \$3500|bossaball\ ticket\ benefit\ up\ to\ \$3500|bossaball\ ticket\ benefits\ up\ to\ \$3500|bossaball\ ticket\ benefit\ \$625|bossaball\ ticket\ benefits\ \$625|bossaball\ ticket\ benefit\ \$675|bossaball\ ticket\ benefits\ \$675|bossaball\ ticket\ benefit\ for\ stepparents|bossaball\ ticket\ benefits\ for\ stepparents|bossaball\ ticket\ benefit\ for\ stepmothers|bossaball\ ticket\ benefits\ for\ stepmothers|bossaball\ ticket\ benefit\ for\ stepfathers|bossaball\ ticket\ benefits\ for\ stepfathers|bossaball\ ticket\ benefit\ for\ godparents|bossaball\ ticket\ benefits\ for\ godparents|bossaball\ ticket\ benefit\ for\ godmothers|bossaball\ ticket\ benefits\ for\ godmothers|bossaball\ ticket\ benefit\ for\ godfathers|bossaball\ ticket\ benefits\ for\ godfathers|bossaball\ ticket\ benefit\ for\ boyfriends|bossaball\ ticket\ benefits\ for\ boyfriends|bossaball\ ticket\ benefit\ for\ girlfriends|bossaball\ ticket\ benefits\ for\ girlfriends|bossaball\ ticket\ benefit\ marketplace|bossaball\ ticket\ benefits\ marketplace|bossaball\ ticket\ benefit\ store|bossaball\ ticket\ benefits\ store|bossaball\ ticket\ benefit\ shop|bossaball\ ticket\ benefits\ shop|bossaball\ ticket\ benefit\ catalog|bossaball\ ticket\ benefits\ catalog|bossaball\ ticket\ benefit\ catalogue|bossaball\ ticket\ benefits\ catalogue|bossaball\ ticket\ benefit\ directory|bossaball\ ticket\ benefits\ directory|bossaball\ ticket\ benefit\ guide|bossaball\ ticket\ benefits\ guide|bossaball\ ticket\ benefit\ handbook|bossaball\ ticket\ benefits\ handbook|bossaball\ ticket\ benefit\ every\ other\ month|bossaball\ ticket\ benefits\ every\ other\ month|bossaball\ ticket\ benefit\ every\ other\ year|bossaball\ ticket\ benefits\ every\ other\ year|bossaball\ ticket\ benefit\ every\ other\ week|bossaball\ ticket\ benefits\ every\ other\ week|bossaball\ ticket\ benefit\ twice\ weekly|bossaball\ ticket\ benefits\ twice\ weekly|bossaball\ ticket\ benefit\ twice\ monthly|bossaball\ ticket\ benefits\ twice\ monthly|bossaball\ ticket\ benefit\ twice\ yearly|bossaball\ ticket\ benefits\ twice\ yearly|bossaball\ ticket\ benefit\ once\ weekly|bossaball\ ticket\ benefits\ once\ weekly|bossaball\ ticket\ benefits\.\.\.|"bossaball\ ticket\ benefit"|"bossaball\ ticket\ benefits"|'bossaball\ ticket\ benefit'|'bossaball\ ticket\ benefits'|“bossaball\ ticket\ benefit”|“bossaball\ ticket\ benefits”|‘bossaball\ ticket\ benefit’|‘bossaball\ ticket\ benefits’|\[bossaball\ ticket\ benefit\]|\[bossaball\ ticket\ benefits\]|\{bossaball\ ticket\ benefit\}|\{bossaball\ ticket\ benefits\}|«bossaball\ ticket\ benefit»|«bossaball\ ticket\ benefits»|\(bossaball\ ticket\ benefit|\(bossaball\ ticket\ benefits|\[bossaball\ ticket\ benefit|\[bossaball\ ticket\ benefits|bossaball​\ ticket\ benefit|bossaball​\ ticket\ benefits|bossaball\ ticket\ bene​fit|bossaball\ ticket\ bene​fits|bossaball‌\ ticket\ benefit|bossaball‌\ ticket\ benefits|bossaball\ ticket\ bene‌fit|bossaball\ ticket\ bene‌fits|bossaball‍\ ticket\ benefit|bossaball‍\ ticket\ benefits|bossaball\ ticket\ bene‍fit|bossaball\ ticket\ bene‍fits|bossaball­\ ticket\ benefit|bossaball­\ ticket\ benefits|bossaball\ ticket\ bene­fit|bossaball\ ticket\ bene­fits|bossaball⁠\ ticket\ benefit|bossaball⁠\ ticket\ benefits|bossaball\ ticket\ bene⁠fit|bossaball\ ticket\ bene⁠fits|bossaball﻿\ ticket\ benefit|bossaball﻿\ ticket\ benefits|bossaball\ ticket\ bene﻿fit|bossaball\ ticket\ bene﻿fits|bossaball\ ticket\ benefit\ \&\ perks|bossaball\ ticket\ benefits\ \&\ perks|bossaball\ ticket\ benefit\ \+\ perks|bossaball\ ticket\ benefits\ \+\ perks|bossaball\ ticket\ benefit\ \&\ benefits|bossaball\ ticket\ benefits\ \&\ benefits|bossaball\ ticket\ benefit\ \+\ benefits|bossaball\ ticket\ benefits\ \+\ benefits|bossaball\ ticket\ benefit\ \&\ extras|bossaball\ ticket\ benefits\ \&\ extras|bossaball\ ticket\ benefit\ \+\ extras|bossaball\ ticket\ benefits\ \+\ extras|plus\ bossaball\ ticket\ benefit|plus\ bossaball\ ticket\ benefits|plus\ bossaball\ ticket\ benefit\ program|plus\ bossaball\ ticket\ benefits\ program|also\ bossaball\ ticket\ benefit|also\ bossaball\ ticket\ benefits|also\ bossaball\ ticket\ benefit\ program|also\ bossaball\ ticket\ benefits\ program|our\ bossaball\ ticket\ benefit\ scheme|our\ bossaball\ ticket\ benefits\ scheme|our\ bossaball\ ticket\ benefit\ perk|our\ bossaball\ ticket\ benefits\ perk|your\ bossaball\ ticket\ benefits\ program|your\ bossaball\ ticket\ benefits\ plan|your\ bossaball\ ticket\ benefit\ package|your\ bossaball\ ticket\ benefits\ package|your\ bossaball\ ticket\ benefit\ scheme|your\ bossaball\ ticket\ benefits\ scheme|your\ bossaball\ ticket\ benefit\ perk|your\ bossaball\ ticket\ benefits\ perk|the\ bossaball\ ticket\ benefits\ program|the\ bossaball\ ticket\ benefits\ scheme|the\ bossaball\ ticket\ benefits\ perk|a\ bossaball\ ticket\ benefits\ scheme|a\ bossaball\ ticket\ benefits\ perk|free\ bossaball\ ticket\ benefit\ package|free\ bossaball\ ticket\ benefits\ package|free\ bossaball\ ticket\ benefit\ scheme|free\ bossaball\ ticket\ benefits\ scheme|free\ bossaball\ ticket\ benefit\ perk|free\ bossaball\ ticket\ benefits\ perk|staff\ bossaball\ ticket\ benefits\ program|staff\ bossaball\ ticket\ benefit\ plan|staff\ bossaball\ ticket\ benefits\ plan|staff\ bossaball\ ticket\ benefit\ package|staff\ bossaball\ ticket\ benefits\ package|staff\ bossaball\ ticket\ benefit\ scheme|staff\ bossaball\ ticket\ benefits\ scheme|staff\ bossaball\ ticket\ benefit\ perk|staff\ bossaball\ ticket\ benefits\ perk|employee\ bossaball\ ticket\ benefits\ plan|employee\ bossaball\ ticket\ benefit\ package|employee\ bossaball\ ticket\ benefits\ package|employee\ bossaball\ ticket\ benefit\ scheme|employee\ bossaball\ ticket\ benefits\ scheme|employee\ bossaball\ ticket\ benefit\ perk|employee\ bossaball\ ticket\ benefits\ perk|monthly\ bossaball\ ticket\ benefit\ scheme|monthly\ bossaball\ ticket\ benefits\ scheme|monthly\ bossaball\ ticket\ benefit\ perk|monthly\ bossaball\ ticket\ benefits\ perk|annual\ bossaball\ ticket\ benefits\ program|annual\ bossaball\ ticket\ benefits\ plan|annual\ bossaball\ ticket\ benefits\ package|annual\ bossaball\ ticket\ benefit\ scheme|annual\ bossaball\ ticket\ benefits\ scheme|annual\ bossaball\ ticket\ benefit\ perk|annual\ bossaball\ ticket\ benefits\ perk|generous\ bossaball\ ticket\ benefits\ plan|generous\ bossaball\ ticket\ benefits\ package|generous\ bossaball\ ticket\ benefit\ scheme|generous\ bossaball\ ticket\ benefits\ scheme|generous\ bossaball\ ticket\ benefit\ perk|generous\ bossaball\ ticket\ benefits\ perk|paid\ bossaball\ ticket\ benefit\ program|paid\ bossaball\ ticket\ benefits\ program|paid\ bossaball\ ticket\ benefit\ plan|paid\ bossaball\ ticket\ benefits\ plan|paid\ bossaball\ ticket\ benefit\ package|paid\ bossaball\ ticket\ benefits\ package|paid\ bossaball\ ticket\ benefit\ scheme|paid\ bossaball\ ticket\ benefits\ scheme|paid\ bossaball\ ticket\ benefit\ perk|paid\ bossaball\ ticket\ benefits\ perk|includes\ bossaball\ ticket\ benefit\ program|includes\ bossaball\ ticket\ benefits\ program|includes\ bossaball\ ticket\ benefit\ plan|includes\ bossaball\ ticket\ benefits\ plan|includes\ bossaball\ ticket\ benefit\ package|includes\ bossaball\ ticket\ benefits\ package|includes\ bossaball\ ticket\ benefit\ scheme|includes\ bossaball\ ticket\ benefits\ scheme|includes\ bossaball\ ticket\ benefit\ perk|includes\ bossaball\ ticket\ benefits\ perk|with\ bossaball\ ticket\ benefit\ program|with\ bossaball\ ticket\ benefits\ program|with\ bossaball\ ticket\ benefit\ plan|with\ bossaball\ ticket\ benefits\ plan|with\ bossaball\ ticket\ benefit\ package|with\ bossaball\ ticket\ benefits\ package|with\ bossaball\ ticket\ benefit\ scheme|with\ bossaball\ ticket\ benefits\ scheme|with\ bossaball\ ticket\ benefit\ perk|with\ bossaball\ ticket\ benefits\ perk|bossaball\ ticket\ benefit\ for\ fiances|bossaball\ ticket\ benefits\ for\ fiances|bossaball\ ticket\ benefit\ for\ fiancees|bossaball\ ticket\ benefits\ for\ fiancees|bossaball\ ticket\ benefit\ for\ roommates|bossaball\ ticket\ benefits\ for\ roommates|bossaball\ ticket\ benefit\ for\ housemates|bossaball\ ticket\ benefits\ for\ housemates|bossaball\ ticket\ benefit\ for\ neighbors|bossaball\ ticket\ benefits\ for\ neighbors|bossaball\ ticket\ benefit\ for\ neighbours|bossaball\ ticket\ benefits\ for\ neighbours|bossaball\ ticket\ benefit\ for\ guests|bossaball\ ticket\ benefits\ for\ guests|bossaball\ ticket\ benefit\ for\ visitors|bossaball\ ticket\ benefits\ for\ visitors|bossaball\ ticket\ benefit\ lounge|bossaball\ ticket\ benefits\ lounge|bossaball\ ticket\ benefit\ room|bossaball\ ticket\ benefits\ room|bossaball\ ticket\ benefit\ space|bossaball\ ticket\ benefits\ space|bossaball\ ticket\ benefit\ area|bossaball\ ticket\ benefits\ area|bossaball\ ticket\ benefit\ zone|bossaball\ ticket\ benefits\ zone|bossaball\ ticket\ benefit\ corner|bossaball\ ticket\ benefits\ corner|bossaball\ ticket\ benefit\ hub|bossaball\ ticket\ benefits\ hub|bossaball\ ticket\ benefit\ club|bossaball\ ticket\ benefits\ club|bossaball\ ticket\ benefit\ \$4000|bossaball\ ticket\ benefits\ \$4000|bossaball\ ticket\ benefit\ worth\ \$4000|bossaball\ ticket\ benefits\ worth\ \$4000|bossaball\ ticket\ benefit\ up\ to\ \$4000|bossaball\ ticket\ benefits\ up\ to\ \$4000|bossaball\ ticket\ benefit\ \$725|bossaball\ ticket\ benefits\ \$725|bossaball\ ticket\ benefit\ \$775|bossaball\ ticket\ benefits\ \$775|bossaball\ ticket\ benefit\ every\ fortnight|bossaball\ ticket\ benefits\ every\ fortnight|bossaball\ ticket\ benefit\ fortnightly|bossaball\ ticket\ benefits\ fortnightly|bossaball\ ticket\ benefit\ biweekly|bossaball\ ticket\ benefits\ biweekly|bossaball\ ticket\ benefit\ every\ two\ weeks|bossaball\ ticket\ benefits\ every\ two\ weeks|bossaball\ ticket\ benefit\ every\ two\ months|bossaball\ ticket\ benefits\ every\ two\ months|bossaball\ ticket\ benefit\~|bossaball\ ticket\ benefits\~|bossaball\ ticket\ benefit\*|bossaball\ ticket\ benefits\*|bossaball\ ticket\ benefit\ for\ landlords|bossaball\ ticket\ benefits\ for\ landlords|bossaball\ ticket\ benefit\ for\ landladies|bossaball\ ticket\ benefits\ for\ landladies|bossaball\ ticket\ benefit\ for\ tenants|bossaball\ ticket\ benefits\ for\ tenants|bossaball\ ticket\ benefit\ for\ renters|bossaball\ ticket\ benefits\ for\ renters|bossaball\ ticket\ benefit\ for\ homeowners|bossaball\ ticket\ benefits\ for\ homeowners|bossaball\ ticket\ benefit\ for\ residents|bossaball\ ticket\ benefits\ for\ residents|bossaball\ ticket\ benefit\ for\ occupants|bossaball\ ticket\ benefits\ for\ occupants|bossaball\ ticket\ benefit\ for\ dwellers|bossaball\ ticket\ benefits\ for\ dwellers|bossaball\ ticket\ benefit\ for\ lodgers|bossaball\ ticket\ benefits\ for\ lodgers|bossaball\ ticket\ benefit\ for\ boarders|bossaball\ ticket\ benefits\ for\ boarders|bossaball\ ticket\ benefit\ arena|bossaball\ ticket\ benefits\ arena|bossaball\ ticket\ benefit\ stadium|bossaball\ ticket\ benefits\ stadium|bossaball\ ticket\ benefit\ venue|bossaball\ ticket\ benefits\ venue|bossaball\ ticket\ benefit\ campus|bossaball\ ticket\ benefits\ campus|bossaball\ ticket\ benefit\ facility|bossaball\ ticket\ benefits\ facility|bossaball\ ticket\ benefit\ complex|bossaball\ ticket\ benefits\ complex|bossaball\ ticket\ benefit\ pavilion|bossaball\ ticket\ benefits\ pavilion|bossaball\ ticket\ benefit\ terrace|bossaball\ ticket\ benefits\ terrace|bossaball\ ticket\ benefit\ balcony|bossaball\ ticket\ benefits\ balcony|bossaball\ ticket\ benefit\ deck|bossaball\ ticket\ benefits\ deck|bossaball\ ticket\ benefit\ patio|bossaball\ ticket\ benefits\ patio|bossaball\ ticket\ benefit\ \$4500|bossaball\ ticket\ benefits\ \$4500|bossaball\ ticket\ benefit\ worth\ \$4500|bossaball\ ticket\ benefits\ worth\ \$4500|bossaball\ ticket\ benefit\ up\ to\ \$4500|bossaball\ ticket\ benefits\ up\ to\ \$4500|bossaball\ ticket\ benefit\ \$825|bossaball\ ticket\ benefits\ \$825|bossaball\ ticket\ benefit\ \$875|bossaball\ ticket\ benefits\ \$875|bossaball\ ticket\ benefit\ each\ quarter|bossaball\ ticket\ benefits\ each\ quarter|bossaball\ ticket\ benefit\ per\ quarter|bossaball\ ticket\ benefits\ per\ quarter|bossaball\ ticket\ benefit\ every\ semester|bossaball\ ticket\ benefits\ every\ semester|bossaball\ ticket\ benefit\ each\ semester|bossaball\ ticket\ benefits\ each\ semester|bossaball\ ticket\ benefit\ per\ semester|bossaball\ ticket\ benefits\ per\ semester|bossaball\ ticket\ benefit\ every\ trimester|bossaball\ ticket\ benefits\ every\ trimester|bossaball\ ticket\ benefit\^|bossaball\ ticket\ benefits\^|bossaball\ ticket\ benefit\#|bossaball\ ticket\ benefits\#|bossaball\ ticket\ benefit@|bossaball\ ticket\ benefits@|•bossaball\ ticket\ benefit|•bossaball\ ticket\ benefits|\*\ bossaball\ ticket\ benefit|\*\ bossaball\ ticket\ benefits|>\ bossaball\ ticket\ benefit|>\ bossaball\ ticket\ benefits|—\ bossaball\ ticket\ benefit|—\ bossaball\ ticket\ benefits|–\ bossaball\ ticket\ benefit|–\ bossaball\ ticket\ benefits|enjoy\ bossaball\ ticket\ benefit|enjoy\ bossaball\ ticket\ benefits|enjoy\ bossaball\ ticket\ benefit\ program|enjoy\ bossaball\ ticket\ benefits\ program|get\ bossaball\ ticket\ benefit|get\ bossaball\ ticket\ benefits|get\ bossaball\ ticket\ benefit\ program|get\ bossaball\ ticket\ benefits\ program|receive\ bossaball\ ticket\ benefit|receive\ bossaball\ ticket\ benefits|receive\ bossaball\ ticket\ benefit\ program|receive\ bossaball\ ticket\ benefits\ program|offering\ bossaball\ ticket\ benefit|offering\ bossaball\ ticket\ benefits|offering\ bossaball\ ticket\ benefit\ program|offering\ bossaball\ ticket\ benefits\ program|providing\ bossaball\ ticket\ benefit|providing\ bossaball\ ticket\ benefits|providing\ bossaball\ ticket\ benefit\ program|providing\ bossaball\ ticket\ benefits\ program|featuring\ bossaball\ ticket\ benefit|featuring\ bossaball\ ticket\ benefits|featuring\ bossaball\ ticket\ benefit\ program|featuring\ bossaball\ ticket\ benefits\ program|bossaball\ ticket\ benefit\ \&\ rewards|bossaball\ ticket\ benefits\ \&\ rewards|bossaball\ ticket\ benefit\ \+\ rewards|bossaball\ ticket\ benefits\ \+\ rewards|bossaball\ ticket\ benefit\ \&\ savings|bossaball\ ticket\ benefits\ \&\ savings|bossaball\ ticket\ benefit\ \+\ savings|bossaball\ ticket\ benefits\ \+\ savings|bossaball\ ticket\ benefit\ \&\ discounts|bossaball\ ticket\ benefits\ \&\ discounts|bossaball\ ticket\ benefit\ \+\ discounts|bossaball\ ticket\ benefits\ \+\ discounts|‹bossaball\ ticket\ benefit›|‹bossaball\ ticket\ benefits›|„bossaball\ ticket\ benefit“|„bossaball\ ticket\ benefits“|〈bossaball\ ticket\ benefit〉|〈bossaball\ ticket\ benefits〉|​bossaball\ ticket\ benefit|​bossaball\ ticket\ benefits|bossaball\ ticket\ benefit​|bossaball\ ticket\ benefits​|⁠bossaball\ ticket\ benefit|⁠bossaball\ ticket\ benefits|bossaball\ ticket\ benefit⁠|bossaball\ ticket\ benefits⁠|﻿bossaball\ ticket\ benefit|﻿bossaball\ ticket\ benefits|bossaball\ ticket\ benefit﻿|bossaball\ ticket\ benefits﻿|great\ bossaball\ ticket\ benefit|great\ bossaball\ ticket\ benefits|great\ bossaball\ ticket\ benefit\ program|discounted\ bossaball\ ticket\ benefit|discounted\ bossaball\ ticket\ benefits|discounted\ bossaball\ ticket\ benefit\ program|employer\-paid\ bossaball\ ticket\ benefit|employer\-paid\ bossaball\ ticket\ benefits|employer\-paid\ bossaball\ ticket\ benefit\ program|company\-paid\ bossaball\ ticket\ benefit|company\-paid\ bossaball\ ticket\ benefits|company\-paid\ bossaball\ ticket\ benefit\ program|exclusive\ bossaball\ ticket\ benefit|exclusive\ bossaball\ ticket\ benefits|exclusive\ bossaball\ ticket\ benefit\ program|premium\ bossaball\ ticket\ benefit|premium\ bossaball\ ticket\ benefits|premium\ bossaball\ ticket\ benefit\ program|bossaball\ ticket\ benefit\ after\ probation|bossaball\ ticket\ benefits\ after\ probation|bossaball\ ticket\ benefit\ for\ part\-time\ employees|bossaball\ ticket\ benefits\ for\ part\-time\ employees|bossaball\ ticket\ benefit\ for\ full\-time\ employees|bossaball\ ticket\ benefits\ for\ full\-time\ employees|bossaball\ ticket\ benefit\?\?|bossaball\ ticket\ benefits\?\?|bossaball\ ticket\ benefits!\?|bossaball\ ticket\ benefit\ for\ customers|bossaball\ ticket\ benefits\ for\ customers|bossaball\ ticket\ benefit\ for\ clients|bossaball\ ticket\ benefits\ for\ clients|bossaball\ ticket\ benefits\ for\ members|bossaball\ ticket\ benefit\ for\ subscribers|bossaball\ ticket\ benefits\ for\ subscribers|bossaball\ ticket\ benefit\ for\ patrons|bossaball\ ticket\ benefits\ for\ patrons|bossaball\ ticket\ benefit\ for\ shoppers|bossaball\ ticket\ benefits\ for\ shoppers|bossaball\ ticket\ benefit\ for\ buyers|bossaball\ ticket\ benefits\ for\ buyers|bossaball\ ticket\ benefit\ for\ users|bossaball\ ticket\ benefits\ for\ users|bossaball\ ticket\ benefit\ studio|bossaball\ ticket\ benefits\ studio|bossaball\ ticket\ benefit\ gymnasium|bossaball\ ticket\ benefits\ gymnasium|bossaball\ ticket\ benefit\ courtyard|bossaball\ ticket\ benefits\ courtyard|bossaball\ ticket\ benefit\ garden|bossaball\ ticket\ benefits\ garden|bossaball\ ticket\ benefit\ rooftop|bossaball\ ticket\ benefits\ rooftop|bossaball\ ticket\ benefit\ clubhouse|bossaball\ ticket\ benefits\ clubhouse|bossaball\ ticket\ benefit\ lodge|bossaball\ ticket\ benefits\ lodge|bossaball\ ticket\ benefit\ resort|bossaball\ ticket\ benefits\ resort|bossaball\ ticket\ benefit\ \$5000|bossaball\ ticket\ benefits\ \$5000|bossaball\ ticket\ benefit\ worth\ \$5000|bossaball\ ticket\ benefits\ worth\ \$5000|bossaball\ ticket\ benefit\ up\ to\ \$5000|bossaball\ ticket\ benefits\ up\ to\ \$5000|bossaball\ ticket\ benefit\ \$925|bossaball\ ticket\ benefits\ \$925|bossaball\ ticket\ benefit\ \$975|bossaball\ ticket\ benefits\ \$975|bossaball\ ticket\ benefit\ per\ annum|bossaball\ ticket\ benefits\ per\ annum|bossaball\ ticket\ benefit\ each\ trimester|bossaball\ ticket\ benefits\ each\ trimester|bossaball\ ticket\ benefit\ per\ trimester|bossaball\ ticket\ benefits\ per\ trimester|bossaball\ ticket\ benefit\ every\ academic\ year|bossaball\ ticket\ benefits\ every\ academic\ year|bossaball\ ticket\ benefit\ each\ academic\ year|bossaball\ ticket\ benefits\ each\ academic\ year|claim\ bossaball\ ticket\ benefit|claim\ bossaball\ ticket\ benefits|redeem\ bossaball\ ticket\ benefit|redeem\ bossaball\ ticket\ benefits|unlock\ bossaball\ ticket\ benefit|unlock\ bossaball\ ticket\ benefits|access\ bossaball\ ticket\ benefit|access\ bossaball\ ticket\ benefits|explore\ bossaball\ ticket\ benefit|explore\ bossaball\ ticket\ benefits|discover\ bossaball\ ticket\ benefit|discover\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ \&\ bonuses|bossaball\ ticket\ benefits\ \&\ bonuses|bossaball\ ticket\ benefit\ \+\ bonuses|bossaball\ ticket\ benefits\ \+\ bonuses|bossaball\ ticket\ benefit\ \&\ offers|bossaball\ ticket\ benefits\ \&\ offers|bossaball\ ticket\ benefit\ \+\ offers|bossaball\ ticket\ benefits\ \+\ offers|bossaball\ ticket\ benefit\ \&\ deals|bossaball\ ticket\ benefits\ \&\ deals|bossaball\ ticket\ benefit\ \+\ deals|bossaball\ ticket\ benefits\ \+\ deals|《bossaball\ ticket\ benefit》|《bossaball\ ticket\ benefits》|「bossaball\ ticket\ benefit」|「bossaball\ ticket\ benefits」|【bossaball\ ticket\ benefit】|【bossaball\ ticket\ benefits】|bossaball\ ticket\ benefit%|bossaball\ ticket\ benefits%|amazing\ bossaball\ ticket\ benefit|amazing\ bossaball\ ticket\ benefits|amazing\ bossaball\ ticket\ benefit\ program|wonderful\ bossaball\ ticket\ benefit|wonderful\ bossaball\ ticket\ benefits|wonderful\ bossaball\ ticket\ benefit\ program|outstanding\ bossaball\ ticket\ benefit|outstanding\ bossaball\ ticket\ benefits|outstanding\ bossaball\ ticket\ benefit\ program|exceptional\ bossaball\ ticket\ benefit|exceptional\ bossaball\ ticket\ benefits|exceptional\ bossaball\ ticket\ benefit\ program|special\ bossaball\ ticket\ benefit|special\ bossaball\ ticket\ benefits|special\ bossaball\ ticket\ benefit\ program|unique\ bossaball\ ticket\ benefit|unique\ bossaball\ ticket\ benefits|unique\ bossaball\ ticket\ benefit\ program|\$200\ bossaball\ ticket\ benefit|\$200\ bossaball\ ticket\ benefits|\$500\ bossaball\ ticket\ benefit|\$500\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ up\ to\ \$500|bossaball\ ticket\ benefits\ up\ to\ \$500|bossaball\ ticket\ benefit\ on\ fridays|bossaball\ ticket\ benefits\ on\ fridays|bossaball\ ticket\ benefit\ on\ weekends|bossaball\ ticket\ benefits\ on\ weekends|bossaball\ ticket\ benefit\ every\ friday|bossaball\ ticket\ benefit\ each\ friday|bossaball\ ticket\ benefit\ for\ athletes|bossaball\ ticket\ benefits\ for\ athletes|bossaball\ ticket\ benefit\ for\ players|bossaball\ ticket\ benefits\ for\ players|bossaball\ ticket\ benefit\ for\ coaches|bossaball\ ticket\ benefits\ for\ coaches|bossaball\ ticket\ benefit\ for\ referees|bossaball\ ticket\ benefits\ for\ referees|bossaball\ ticket\ benefit\ for\ spectators|bossaball\ ticket\ benefits\ for\ spectators|bossaball\ ticket\ benefit\ for\ fans|bossaball\ ticket\ benefits\ for\ fans|bossaball\ ticket\ benefit\ for\ supporters|bossaball\ ticket\ benefits\ for\ supporters|bossaball\ ticket\ benefit\ field|bossaball\ ticket\ benefits\ field|bossaball\ ticket\ benefit\ court|bossaball\ ticket\ benefits\ court|bossaball\ ticket\ benefit\ pitch|bossaball\ ticket\ benefits\ pitch|bossaball\ ticket\ benefit\ rink|bossaball\ ticket\ benefits\ rink|bossaball\ ticket\ benefit\ pool|bossaball\ ticket\ benefits\ pool|bossaball\ ticket\ benefit\ track|bossaball\ ticket\ benefits\ track|bossaball\ ticket\ benefit\ trail|bossaball\ ticket\ benefits\ trail|bossaball\ ticket\ benefit\ beach|bossaball\ ticket\ benefits\ beach|bossaball\ ticket\ benefit\ \$5500|bossaball\ ticket\ benefits\ \$5500|bossaball\ ticket\ benefit\ worth\ \$5500|bossaball\ ticket\ benefits\ worth\ \$5500|bossaball\ ticket\ benefit\ up\ to\ \$5500|bossaball\ ticket\ benefits\ up\ to\ \$5500|bossaball\ ticket\ benefit\ \$1025|bossaball\ ticket\ benefits\ \$1025|bossaball\ ticket\ benefit\ \$1075|bossaball\ ticket\ benefits\ \$1075|bossaball\ ticket\ benefit\ each\ season|bossaball\ ticket\ benefits\ each\ season|bossaball\ ticket\ benefit\ per\ season|bossaball\ ticket\ benefits\ per\ season|bossaball\ ticket\ benefit\ every\ term|bossaball\ ticket\ benefits\ every\ term|bossaball\ ticket\ benefit\ each\ term|bossaball\ ticket\ benefits\ each\ term|bossaball\ ticket\ benefit\ per\ term|bossaball\ ticket\ benefits\ per\ term|join\ bossaball\ ticket\ benefit|join\ bossaball\ ticket\ benefits|try\ bossaball\ ticket\ benefit|try\ bossaball\ ticket\ benefits|book\ bossaball\ ticket\ benefit|book\ bossaball\ ticket\ benefits|reserve\ bossaball\ ticket\ benefit|reserve\ bossaball\ ticket\ benefits|schedule\ bossaball\ ticket\ benefit|schedule\ bossaball\ ticket\ benefits|attend\ bossaball\ ticket\ benefit|attend\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ \&\ prizes|bossaball\ ticket\ benefits\ \&\ prizes|bossaball\ ticket\ benefit\ \+\ prizes|bossaball\ ticket\ benefits\ \+\ prizes|bossaball\ ticket\ benefit\ \&\ gifts|bossaball\ ticket\ benefits\ \&\ gifts|bossaball\ ticket\ benefit\ \+\ gifts|bossaball\ ticket\ benefits\ \+\ gifts|bossaball\ ticket\ benefit\ \&\ treats|bossaball\ ticket\ benefits\ \&\ treats|bossaball\ ticket\ benefit\ \+\ treats|bossaball\ ticket\ benefits\ \+\ treats|〔bossaball\ ticket\ benefit〕|〔bossaball\ ticket\ benefits〕|『bossaball\ ticket\ benefit』|『bossaball\ ticket\ benefits』|bossaball\ ticket\ benefit_|bossaball\ ticket\ benefits_|bossaball\ ticket\ benefit>|bossaball\ ticket\ benefits>|our\ weekly\ bossaball\ ticket\ benefit|our\ weekly\ bossaball\ ticket\ benefits|our\ monthly\ bossaball\ ticket\ benefit|our\ monthly\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefits\ of\ \$75|weekly\ bossaball\ ticket\ benefits\ package|bossaball\ ticket\ benefit\ for\ casual\ staff|bossaball\ ticket\ benefits\ for\ casual\ staff|bossaball\ ticket\ benefit\ for\ agency\ staff|bossaball\ ticket\ benefits\ for\ agency\ staff|bossaball\ ticket\ benefit\ for\ associates|bossaball\ ticket\ benefits\ for\ associates|bossaball\ ticket\ benefit\ for\ consultants|bossaball\ ticket\ benefits\ for\ consultants|bossaball\ ticket\ benefit\ for\ bar\ staff|bossaball\ ticket\ benefits\ for\ bar\ staff|bossaball\ ticket\ benefit\ for\ leadership|bossaball\ ticket\ benefits\ for\ leadership|bossaball\ ticket\ benefit\ for\ supervisors|bossaball\ ticket\ benefits\ for\ supervisors|bossaball\ ticket\ benefit\ of\ 200\ dollars|bossaball\ ticket\ benefits\ of\ 200\ dollars|bossaball\ ticket\ benefit\ for\ employees\ only|bossaball\ ticket\ benefits\ for\ employees\ only|bossaball\ ticket\ benefit\ up\ to\ \$50|bossaball\ ticket\ benefits\ up\ to\ \$50|bossaball\ ticket\ benefit\ \$50|bossaball\ ticket\ benefits\ \$50|bossaball\ ticket\ benefit\ \-\ free|bossaball\ ticket\ benefits\ \-\ free|bossaball\ ticket\ benefit\ starting\ now|bossaball\ ticket\ benefits\ starting\ now|unlimited\ bossaball\ ticket\ benefit|unlimited\ bossaball\ ticket\ benefits|unlimited\ bossaball\ ticket\ benefit\ program|full\ bossaball\ ticket\ benefit|full\ bossaball\ ticket\ benefits|full\ bossaball\ ticket\ benefit\ program|comprehensive\ bossaball\ ticket\ benefit|comprehensive\ bossaball\ ticket\ benefits|comprehensive\ bossaball\ ticket\ benefit\ program|onsite\ bossaball\ ticket\ benefit|onsite\ bossaball\ ticket\ benefits|onsite\ bossaball\ ticket\ benefit\ program|on\-site\ bossaball\ ticket\ benefit|on\-site\ bossaball\ ticket\ benefits|on\-site\ bossaball\ ticket\ benefit\ program|bossaball\ ticket\ benefit\ programme|bossaball\ ticket\ benefits\ programme|bossaball\ ticket\ benefit\ programmes|bossaball\ ticket\ benefit\ \(annual\)|bossaball\ ticket\ benefits\ \(annual\)|bossaball\ ticket\ benefit\ covered|bossaball\ ticket\ benefits\ covered|bossaball\ ticket\ benefit\ upon\ joining|bossaball\ ticket\ benefits\ upon\ joining|bossaball\ ticket\ benefit\ on\ joining|bossaball\ ticket\ benefit\ when\ you\ join|bossaball\ ticket\ benefit\ program:|bossaball\ ticket\ benefit\ program\?|bossaball\ ticket\ benefits\ program:|\*\*bossaball\ ticket\ benefit\ program\*\*|\*bossaball\ ticket\ benefit\ program\*|bossaball\ ticket\ benefit\ deals|bossaball\ ticket\ benefit\ offers|bossaball\ ticket\ benefits\ deals|bossaball\ ticket\ benefits\ offers|bossaball\ ticket\ benefit\ included\?|bossaball\ ticket\ benefits\ included\?|bossaball\ ticket\ benefit\ guaranteed|bossaball\ ticket\ benefits\ guaranteed|bossaball\ ticket\ benefit\ on\ us|bossaball\ ticket\ benefits\ on\ us|bossaball\ ticket\ benefit\ too|bossaball\ ticket\ benefits\ too|bossaball\ ticket\ benefit\ in\ pay|bossaball\ ticket\ benefits\ in\ pay|bossaball\ ticket\ benefit\ \(level\ 2\)|bossaball\ ticket\ benefits\ \(level\ 2\)|bossaball\ ticket\ benefit\ level\ 2|bossaball\ ticket\ benefits\ level\ 2|bossaball\ ticket\ benefit\ \(level\ 3\)|bossaball\ ticket\ benefit\ level\ 3|bossaball\ ticket\ benefit\ \(optional\)|bossaball\ ticket\ benefits\ \(optional\)|bossaball\ ticket\ benefit\ \(voluntary\)|bossaball\ ticket\ benefits\ \(voluntary\)|bossaball\ ticket\ benefit\ \(elective\)|bossaball\ ticket\ benefits\ \(elective\)|bossaball\ ticket\ benefit\ \(extra\)|bossaball\ ticket\ benefits\ \(extra\)|bossaball\ ticket\ benefit\ \(bonus\)|bossaball\ ticket\ benefits\ \(bonus\)|bossaball\ ticket\ benefit\ \(additional\)|bossaball\ ticket\ benefits\ \(additional\)|bossaball\ ticket\ benefit\ \(available\)|bossaball\ ticket\ benefits\ \(available\)|bossaball\ ticket\ benefit\ \(offered\)|bossaball\ ticket\ benefits\ \(offered\)|bossaball\ ticket\ benefit\ \(provided\)|bossaball\ ticket\ benefits\ \(provided\)|bossaball\ ticket\ benefit\ \(complimentary\)|bossaball\ ticket\ benefits\ \(complimentary\)|bossaball\ ticket\ benefit\ \(free\ of\ charge\)|bossaball\ ticket\ benefits\ \(free\ of\ charge\)|bossaball\ ticket\ benefit\ \(at\ no\ cost\)|bossaball\ ticket\ benefits\ \(at\ no\ cost\)|bossaball\ ticket\ benefit\ \(where\ applicable\)|bossaball\ ticket\ benefits\ \(where\ applicable\)|bossaball\ ticket\ benefit\ \(subject\ to\ availability\)|bossaball\ ticket\ benefits\ \(subject\ to\ availability\)|bossaball\ ticket\ benefit\ \(terms\ apply\)|bossaball\ ticket\ benefits\ \(terms\ apply\)|bossaball\ ticket\ benefit\ optional|bossaball\ ticket\ benefits\ optional|optional\ bossaball\ ticket\ benefit|optional\ bossaball\ ticket\ benefits|bossaball\ ticket\ optional\ benefit|bossaball\ ticket\ optional\ benefits|bossaball\ ticket\ benefit\ as\ an\ extra|bossaball\ ticket\ benefits\ as\ an\ extra|bossaball\ ticket\ benefit\ as\ a\ bonus|bossaball\ ticket\ benefits\ as\ a\ bonus|bossaball\ ticket\ benefit\ where\ applicable|bossaball\ ticket\ benefits\ where\ applicable|bossaball\ ticket\ benefit\ subject\ to\ availability|bossaball\ ticket\ benefits\ subject\ to\ availability|bossaball\ ticket\ benefit\ terms\ apply|bossaball\ ticket\ benefits\ terms\ apply|bossaball\ ticket\ benefit\ at\ no\ extra\ cost|bossaball\ ticket\ benefits\ at\ no\ extra\ cost|bossaball\ ticket\ benefit\ free\ of\ charge|bossaball\ ticket\ benefits\ free\ of\ charge|bossaball\ ticket\ benefit\ at\ no\ charge|bossaball\ ticket\ benefits\ at\ no\ charge|bossaball\ ticket\ benefit\ as\ part\ of\ compensation|bossaball\ ticket\ benefits\ as\ part\ of\ compensation|bossaball\ ticket\ benefit\ available\ now|bossaball\ ticket\ benefits\ available\ now|bossaball\ ticket\ benefit\ to\ employees|bossaball\ ticket\ benefits\ to\ employees|bossaball\ ticket\ benefit\ offering|bossaball\ ticket\ benefits\ offering|bossaball\ ticket\ benefit\ as\ well|bossaball\ ticket\ benefits\ as\ well|bossaball\ ticket\ benefit\ daily|bossaball\ ticket\ benefits\ daily|bossaball\ ticket\ benefit\ at\ work|bossaball\ ticket\ benefits\ at\ work|bossaball\ ticket\ benefit\ on\ site|bossaball\ ticket\ benefits\ on\ site|bossaball\ ticket\ benefit\ program\ at\ work|bossaball\ ticket\ benefit\ program\ on\ site|bossaball\ ticket\ benefit—included|bossaball\ ticket\ benefits—included|bossaball\ ticket\ benefit\ \&\ program|bossaball\ ticket\ benefits\ \&\ program|bossaball\ ticket\ benefit\ \(no\ cost\)|bossaball\ ticket\ benefits\ \(no\ cost\)|bossaball\ ticket\ benefit\ for\ the\ season|bossaball\ ticket\ benefits\ for\ the\ season|eligible\ for\ bossaball\ ticket\ benefit|eligible\ for\ bossaball\ ticket\ benefits|bossaball\ ticket\ benefit\ eligible|bossaball\ ticket\ benefits\ eligible|free\ bossaball\ ticket\ benefit\ \(optional\)|free\ bossaball\ ticket\ benefits\ \(optional\)|bossaball\ ticket\ benefit\ \(perk\)|bossaball\ ticket\ benefits\ \(perk\)|bossaball\ ticket\ benefit\ \(yearly\)|bossaball\ ticket\ benefits\ \(yearly\)|bossaball\ ticket\ benefit\ \(seasonal\)|bossaball\ ticket\ benefits\ \(seasonal\)|bossaball\ ticket\ benefit\ \(unlimited\)|bossaball\ ticket\ benefits\ \(unlimited\)|bossaball\ ticket\ benefit\ \(for\ all\)|bossaball\ ticket\ benefits\ \(for\ all\)|bossaball\ ticket\ benefit\ \(season\)|bossaball\ ticket\ benefits\ \(season\)|bossaball\ ticket\ benefit\ for\ wife|bossaball\ ticket\ benefits\ for\ wife|bossaball\ ticket\ benefit\ for\ baby|bossaball\ ticket\ benefits\ for\ baby|bossaball\ ticket\ benefit\ for\ woman|bossaball\ ticket\ benefits\ for\ woman|bossaball\ ticket\ benefits\ for\ man)[.!)]?$/.test(x));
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
