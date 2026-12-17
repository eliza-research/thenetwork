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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:musette\ ticket\ benefit|musette\ ticket\ benefit\ program|musette\ ticket\ provided\ benefit|musette\ ticket\ allowance\ benefit|musette\ ticket\ stipend\ benefit|musette\ ticket\ coverage\ benefit|musette\ ticket\ perk\ benefit\ program|musette\ ticket\ access\ benefit\ program|musette\ ticket\ benefit\ provided|employee\ musette\ ticket\ benefit|musette\ ticket\ benefit\ program\ provided|musette\ ticket\ benefits|musette\ ticket\ benefit\ included|musette\ ticket\ benefit\ package|includes\ musette\ ticket\ benefit|free\ musette\ ticket\ benefit|musette\ ticket\ benefit\-program|musette\-ticket\ benefit\-program|musette\ ticket\ benefit\ plan|musette\ ticket\ benefit\ offered|musette\ ticket\ benefits\ program|musette\ ticket\-benefit|musette\-ticket\ benefit|musette\-ticket\-benefit|musette\ ticket\-benefit\ program|musette\ ticket\ benefits\ package|employee\ musette\ ticket\ benefits|musette\ ticket\ benefits\ included|musette\-ticket\ benefits|musette\ ticket\ benefits\ plan|musette\ ticket\ benefits\ offered|includes\ musette\ ticket\ benefits|free\ musette\ ticket\ benefits|a\ musette\ ticket\ benefit|the\ musette\ ticket\ benefit|\(musette\ ticket\ benefit\)|musette\ ticket\ benefit\?|musette\ ticket\ benefit:|musette\ ticket\ benefits\ program\ provided|musette–ticket\ benefit|a\ musette\ ticket\ benefits|the\ musette\ ticket\ benefits|free\ musette\ ticket\ benefits\ program|includes\ musette\ ticket\ benefit\ program|free\ musette\ ticket\ benefit\ program|musette\ ticket\ benefit\ available|musette\ ticket\ benefits\ available|employee\ musette\ ticket\ benefits\ program|our\ musette\ ticket\ benefit|with\ musette\ ticket\ benefit|musette\ ticket–benefit|musette\ ticket\ benefit\ for\ employees|musette\ ticket\ benefits\ for\ employees|musette\ ticket\ benefit\ for\ all\ employees|musette\ ticket\ benefit\ for\ staff|musette\ ticket\ benefits\ for\ staff|musette\ ticket\ benefit\ for\ all\ staff|musette\ ticket\ benefits\ for\ all\ staff|musette—ticket\ benefit|musette\ ticket—benefit|musette—ticket\ benefits|musette\ ticket—benefits|musette–ticket\ benefits|musette\ ticket–benefits|musette\ ticket\-benefits|musette\-ticket\-benefits|musette\ ticket\-benefits\ program|musette\-ticket\ benefits\ program|musette\ ticket\ benefits\ for\ all\ employees|musette\-ticket\ benefit\ program|musette\-ticket\ benefit\ plan|musette\-ticket\ benefits\ plan|musette\ ticket\ benefit\ programs|musette\ ticket\ benefits\ programs|musette\ ticket\ benefits\-program|musette–ticket\ benefit\ program|musette—ticket\ benefit\ program|a\ musette\ ticket\ benefit\ program|the\ musette\ ticket\ benefit\ program|a\ musette\ ticket\ benefits\ program|musette–ticket–benefit|musette–ticket–benefits|musette—ticket—benefit|musette\ ticket\ benefit\ for\ team|musette\ ticket\ benefits\ for\ team|musette\ ticket\ benefit\ for\ the\ team|musette\ ticket\ benefits\ for\ the\ team|including\ musette\ ticket\ benefit|including\ musette\ ticket\ benefits|includes\ a\ musette\ ticket\ benefit|includes\ the\ musette\ ticket\ benefit|including\ a\ musette\ ticket\ benefit|including\ the\ musette\ ticket\ benefit|your\ musette\ ticket\ benefit|musette\ ticket\ benefit\ packages|musette\ ticket\ benefit\ plans|musette\ ticket\ benefits\ packages|musette\ ticket\ benefits\ plans|musette\ ticket\ benefit\ for\ everyone|musette\ ticket\ benefits\ for\ everyone|musette\ ticket\ benefit\ for\ members|musette\ ticket\ benefit\ for\ workers|musette—ticket—benefits|musette\ ticket\ benefit\ for\ team\ members|musette\ ticket\ benefits\ for\ team\ members|musette\ ticket\ benefit\ for\ colleagues|musette\ ticket\ benefits\ for\ colleagues|musette\ ticket\ benefit\ for\ teammates|musette\ ticket\ benefits\ for\ teammates|musette\ ticket\ benefits\ for\ workers|musette\ ticket\ benefit\ for\ all\ workers|musette\ ticket\ benefit\ for\ personnel|musette\ ticket\ benefits\ for\ personnel|musette\ ticket\ benefits\ for\ all\ workers|musette\ ticket\ benefit\ for\ all\ teammates|musette\ ticket\ benefit\ for\ all\ personnel|musette\ ticket\ benefits\ for\ all\ members|musette\ ticket\ benefit\ for\ all\ members|musette\ ticket\ benefit\ program\ for\ employees|musette\ ticket\ benefits\ program\ for\ employees|musette\ ticket\ benefit\ plan\ for\ staff|musette\ ticket\ benefits\ plan\ for\ staff|musette\ ticket\ benefit\ program\ for\ staff|musette\ ticket\ benefit\ plan\ for\ employees|musette\ ticket\ benefits\ program\ for\ staff|musette\ ticket\ benefits\ plan\ for\ employees|musette\ ticket\ benefit\ for\ our\ staff|musette\ ticket\ benefits\ for\ our\ staff|musette\ ticket\ benefit\ for\ our\ team|musette\ ticket\ benefits\ for\ our\ team|musette\ ticket\ benefit\ for\ our\ employees|employee\ musette\ ticket\ benefit\ program|employee\ musette\ ticket\ benefit\ plan|employees\ musette\ ticket\ benefit\ program|staff\ musette\ ticket\ benefit\ program|monthly\ musette\ ticket\ benefit|monthly\ musette\ ticket\ benefits|monthly\ musette\ ticket\ benefit\ program|monthly\ musette\ ticket\ benefits\ program|monthly\ musette\ ticket\ benefit\ plan|monthly\ musette\ ticket\ benefits\ plan|free\ musette\ ticket\ benefit\ plan|free\ musette\ ticket\ benefits\ plan|musette\ ticket\ benefit\ plan\ provided|musette\ ticket\ benefits\ plan\ provided|musette\ ticket\ benefit\ package\ provided|our\ musette\ ticket\ benefits|musette\-ticket\ benefit\ for\ staff|musette\-ticket\ benefits\ for\ staff|musette\-ticket\ benefit\ for\ employees|musette\-ticket\ benefit\ for\ team|musette\-ticket\ benefit\ for\ all\ employees|musette\-ticket\ benefit\ for\ all\ staff|musette\ ticket\ benefit\ for\ contractors|musette\ ticket\ benefits\ for\ contractors|musette\ ticket\ benefit\ scheme|musette\ ticket\ benefits\ scheme|a\ musette\-ticket\-benefit|a\ musette\-ticket\ benefit|a\ musette\ ticket\-benefit|the\ musette\-ticket\-benefit|the\ musette\-ticket\ benefits|the\ musette\ ticket\-benefits|the\ musette\-ticket\-benefits|musette\-ticket\ benefits\ programs|musette\-ticket\-benefits\ programs|musette\ ticket\-benefits\ programs|annual\ musette\ ticket\ benefit|annual\ musette\ ticket\ benefits|annual\ musette\ ticket\ benefit\ program|annual\ musette\ ticket\ benefit\ plan|musette\ ticket\ benefit\ for\ interns|musette\ ticket\ benefits\ for\ interns|musette\ ticket\ benefit\ program\ for\ interns|generous\ musette\ ticket\ benefit|generous\ musette\ ticket\ benefits|musette\ ticket\ benefit\ for\ you|musette\ ticket\ benefits\ for\ you|with\ a\ musette\ ticket\ benefit|with\ a\ musette\ ticket\ benefits|musette\ ticket\ benefit\ program\ for\ team|musette\ ticket\ benefits\ program\ for\ team|musette\ ticket\ benefit\ plan\ for\ team|musette\ ticket\ benefits\ plan\ for\ team|musette\ ticket\ benefit\ program\ for\ the\ team|musette\ ticket\ benefit\ plan\ for\ the\ team|musette\ ticket\ benefit\ program\ for\ our\ team|musette\ ticket\ benefit\ plan\ for\ our\ team|musette\ ticket\ benefit\ package\ for\ team|musette\ ticket\ benefits\ package\ for\ team|musette\ ticket\ benefit\ programs\ for\ team|musette\ ticket\ benefit\ plans\ for\ team|musette\ ticket\ benefit\ for\ new\ hires|musette\ ticket\ benefits\ for\ new\ hires|musette\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ musette\ ticket\ benefit|quarterly\ musette\ ticket\ benefits|quarterly\ musette\ ticket\ benefit\ program|quarterly\ musette\ ticket\ benefit\ plan|musette\ tickets\ benefit|musette\ tickets\ benefits|musette\ ticket\ benefit\ monthly|musette\ ticket\ benefits\ monthly|wellness\ musette\ ticket\ benefit|musette\ ticket\ benefit\.\.\.|musette\ ticket\ benefit\ program\ for\ all\ employees|musette\ ticket\ benefit\ plan\ for\ all\ staff|musette\ ticket\ benefit\ package\ for\ employees|musette\ ticket\ benefit\ program\ for\ contractors|musette\ ticket\ benefit\ scheme\ for\ employees|musette\ ticket\ benefit\ for\ all\ team\ members|musette\ ticket\ benefit\ available\ for\ employees|musette\ ticket\ benefit\ included\ for\ staff|musette\ ticket\ benefit\ stipend|musette\ ticket\ benefit\ of\ \$100|musette\ ticket\ benefits\ program\ for\ all\ employees|musette\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ musette\ ticket\ benefit|free\ monthly\ musette\ ticket\ benefits|monthly\ free\ musette\ ticket\ benefit|free\ weekly\ musette\ ticket\ benefit|free\ annual\ musette\ ticket\ benefit|free\ quarterly\ musette\ ticket\ benefit|weekly\ musette\ ticket\ benefit|weekly\ musette\ ticket\ benefits|daily\ musette\ ticket\ benefit|daily\ musette\ ticket\ benefits|generous\ musette\ ticket\ benefit\ program|generous\ musette\ ticket\ benefits\ program|generous\ musette\ ticket\ benefit\ plan|generous\ musette\ ticket\ benefit\ package|monthly\ musette\ ticket\ benefit\ package|monthly\ musette\ ticket\ benefits\ package|annual\ musette\ ticket\ benefit\ package|quarterly\ musette\ ticket\ benefit\ package|weekly\ musette\ ticket\ benefit\ package|monthly\ musette\ ticket\ stipend\ benefit|musette\ ticket\ benefit\ entitlement|musette\ ticket\ benefits\ entitlement|musette\ ticket\ benefit\ offer|musette\ ticket\ benefits\ offer|musette\ ticket\ benefit\ perk|musette\ ticket\ benefits\ perk|musette\ ticket\ benefit\ available\ for\ staff|musette\ ticket\ benefit\ \(included\)|musette\ ticket\ benefits\ \(included\)|free\ musette\ ticket\ benefit\ for\ staff|free\ musette\ ticket\ benefits\ for\ staff|free\ musette\ ticket\ benefit\ for\ employees|free\ musette\ ticket\ benefits\ for\ employees|free\ musette\ ticket\ benefit\ for\ team|free\ musette\ ticket\ benefit\ for\ all\ staff|free\ musette\ ticket\ benefit\ for\ our\ staff|free\ musette\ ticket\ benefit\ for\ our\ team|our\ musette\ ticket\ benefit\ program|our\ musette\ ticket\ benefits\ program|our\ musette\ ticket\ benefit\ plan|our\ musette\ ticket\ benefits\ plan|our\ musette\ ticket\ benefit\ package|our\ musette\ ticket\ benefits\ package|your\ musette\ ticket\ benefit\ program|your\ musette\ ticket\ benefit\ plan|musette\ ticket\ benefit\ for\ remote\ staff|musette\ ticket\ benefits\ for\ remote\ staff|musette\ ticket\ benefit\ for\ remote\ employees|musette\ ticket\ benefits\ for\ remote\ employees|musette\ ticket\ benefit\ for\ remote\ team|musette\ ticket\ benefit\ for\ remote\ workers|musette\ ticket\ benefit\ for\ remote\ team\ members|remote\ musette\ ticket\ benefit|remote\ musette\ ticket\ benefits|remote\ musette\ ticket\ benefit\ program|musette\ ticket\ benefit\ for\ hybrid\ staff|musette\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ musette\ ticket\ benefit|musette\ ticket\ benefit\ for\ on\-site\ staff|staff\ musette\ ticket\ benefit|staff\ musette\ ticket\ benefits|musette\ ticket\ benefit\ schemes|musette\ ticket\ benefits\ schemes|musette\ ticket\ benefit\ of\ \$50|musette\ ticket\ benefits\ of\ \$50|musette\ ticket\ benefit\ of\ \$25|musette\ ticket\ benefit\ of\ \$200|monthly\ free\ musette\ ticket\ benefits|free\ monthly\ musette\ ticket\ benefit\ program|with\ musette\ ticket\ benefits|with\ the\ musette\ ticket\ benefit|with\ the\ musette\ ticket\ benefits|our\ musette\ ticket\ benefit\ for\ staff|our\ musette\ ticket\ benefits\ for\ staff|our\ musette\ ticket\ benefit\ for\ employees|our\ musette\ ticket\ benefit\ for\ team|your\ musette\ ticket\ benefit\ for\ staff|musette\ ticket\ benefits\ provided|musette\ ticket\ benefit\ provided\ for\ staff|weekly\ musette\ ticket\ benefit\ program|weekly\ musette\ ticket\ benefits\ program|weekly\ musette\ ticket\ benefit\ plan|daily\ musette\ ticket\ benefit\ program|musette\ ticket\ benefit\ for\ part\-timers|musette\ ticket\ benefits\ for\ part\-timers|musette\ ticket\ benefit\ for\ part\-time\ staff|musette\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ musette\ ticket\ benefit|complimentary\ musette\ ticket\ benefits|musette\ ticket\ benefit\ for\ vendors|musette\ ticket\ benefits\ for\ vendors|musette\ ticket\ benefit\ onsite|musette\ ticket\ benefits\ onsite|musette\ ticket\ benefit\ on\-site|musette\ ticket\ benefit\ for\ seasonal\ staff|musette\ ticket\ benefits\ for\ seasonal\ staff|musette\ ticket\ benefit\ for\ temporary\ staff|musette\ ticket\ benefits\ for\ temporary\ staff|musette\ ticket\ benefit\ for\ contract\ staff|musette\ ticket\ benefits\ for\ contract\ staff|musette\ ticket\ benefits\ for\ on\-site\ staff|musette\ ticket\ benefits\ for\ on\-site\ employees|musette\ ticket\ benefits\ for\ hybrid\ staff|musette\ ticket\ benefits\ for\ hybrid\ employees|musette\ ticket\ benefit\ for\ hybrid\ team|musette\ ticket\ benefits\ for\ hybrid\ team|musette\ ticket\ benefits\ for\ remote\ workers|musette\ ticket\ benefit\ for\ on\-site\ team|musette\ ticket\ benefits\ for\ on\-site\ team|musette\ ticket\ benefit\ for\ on\-site\ workers|musette\ ticket\ benefits\ for\ on\-site\ workers|musette\ ticket\ benefit\ included\ for\ everyone|musette\ ticket\ benefits\ included\ for\ everyone|musette\ ticket\ benefit\ \(free\)|musette\ ticket\ benefits\ \(free\)|musette\ ticket\ benefit\ for\ seasonal\ employees|musette\ ticket\ benefit\ for\ temporary\ employees|seasonal\ musette\ ticket\ benefit|temporary\ musette\ ticket\ benefit|musette\ ticket\ benefit\ for\ seasonal\ workers|musette\ ticket\ benefits\ for\ seasonal\ workers|musette\ ticket\ benefit\ for\ contract\ workers|musette\ ticket\ benefits\ for\ contract\ workers|musette\ ticket\ benefit\ for\ hybrid\ workers|musette\ ticket\ benefits\ for\ hybrid\ workers|musette\ ticket\ benefit\ options|musette\ ticket\ benefits\ options|musette\ ticket\ benefit\ option|musette\ ticket\ benefit\ for\ volunteers|musette\ ticket\ benefits\ for\ volunteers|musette\ ticket\ benefits\?|musette\ ticket\ benefits:|musette\ ticket\ benefits\.|musette\ ticket\ benefits!|musette\ ticket\ benefits\)|musette\ ticket\ benefit\ included\ for\ all|employees\ musette\ ticket\ benefit|employees\ musette\ ticket\ benefits|a\ musette\ ticket\ benefit\ for\ employees|a\ musette\ ticket\ benefit\ for\ staff|the\ musette\ ticket\ benefit\ for\ employees|the\ musette\ ticket\ benefit\ for\ staff|musette\ ticket\ benefit\ for\ the\ whole\ team|musette\ ticket\ benefits\ for\ the\ whole\ team|musette\ ticket\ benefit\ for\ everybody|musette\ ticket\ benefits\ for\ everybody|paid\ musette\ ticket\ benefit|paid\ musette\ ticket\ benefits|musette\ ticket\ benefit\ reimbursement|musette\ ticket\ benefits\ reimbursement|musette\ ticket\ benefit\ for\ new\ staff|musette\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ musette\ ticket\ benefit|includes\ generous\ musette\ ticket\ benefit|musette\ ticket\ benefit\ for\ new\ employees|musette\ ticket\ benefits\ for\ new\ employees|musette\ ticket\ benefit\ for\ all|musette\ ticket\ benefits\ for\ all|musette\ ticket\ benefit\ for\ the\ staff|musette\ ticket\ benefits\ for\ the\ staff|musette\ ticket\ benefit\ for\ the\ employees|musette\ ticket\ benefits\ for\ the\ employees|musette\ ticket\ benefit\ for\ people|musette\ ticket\ benefits\ for\ people|musette\ ticket\ benefit\ for\ the\ office|musette\ ticket\ benefits\ for\ the\ office|offers\ musette\ ticket\ benefit|offers\ musette\ ticket\ benefits|musette\ ticket\ benefit\ at\ no\ cost|musette\ ticket\ benefits\ at\ no\ cost|musette\ ticket\ benefit\ annually|musette\ ticket\ benefits\ annually|musette\ ticket\ benefit\ yearly|musette\ ticket\ benefits\ yearly|musette\ ticket\ benefit\ for\ staff\ members|musette\ ticket\ benefits\ for\ staff\ members|musette\ ticket\ benefit\ of\ \$75|musette\ ticket\ benefit\ of\ \$150|musette\ ticket\ benefit\ of\ \$1000|yearly\ musette\ ticket\ benefit|yearly\ musette\ ticket\ benefits|we\ offer\ a\ musette\ ticket\ benefit|we\ offer\ musette\ ticket\ benefit|musette\ ticket\ benefit\ applies|musette\ ticket\ benefits\ apply|musette\ ticket\ benefit\ eligibility|musette\ ticket\ benefits\ eligibility|musette\ ticket\ benefit\ for\ freelancers|musette\ ticket\ benefits\ for\ freelancers|musette\ ticket\ benefit\ for\ gig\ workers|musette\ ticket\ benefit\ for\ shift\ workers|musette\ ticket\ benefit\ for\ night\ staff|musette\ ticket\ benefit\ for\ weekend\ staff|musette\ ticket\ benefit\ for\ hourly\ staff|musette\ ticket\ benefit\ for\ managers|musette\ ticket\ benefit\ for\ directors|musette\ ticket\ benefit\ for\ drivers|musette\ ticket\ benefit\ for\ nurses|musette\ ticket\ benefit\ for\ trainees|musette\ ticket\ benefit\ for\ part\-time\ workers|musette\ ticket\ benefits\ for\ part\-time\ workers|musette\ ticket\ benefit\ for\ full\-time\ workers|musette\ ticket\ benefits\ for\ full\-time\ workers|musette\ ticket\ benefit\ for\ our\ contractors|musette\ ticket\ benefits\ for\ our\ contractors|musette\ ticket\ benefit\ of\ \$250|musette\ ticket\ benefit\ of\ \$300|musette\ ticket\ benefit\ worth\ \$100|musette\ ticket\ benefit\ worth\ \$500|musette\ ticket\ benefit\ up\ to\ \$100|musette\ ticket\ benefits\ up\ to\ \$100|musette\ ticket\ benefit\ \(monthly\)|musette\ ticket\ benefits\ \(monthly\)|musette\ ticket\ benefit\ \(remote\)|musette\ ticket\ benefit\ \(for\ employees\)|musette\ ticket\ benefit\ subsidy|musette\ ticket\ benefit\ discount|musette\ ticket\ benefit\ voucher|subsidized\ musette\ ticket\ benefit|subsidized\ musette\ ticket\ benefits|company\ musette\ ticket\ benefit|company\ musette\ ticket\ benefits|musette\ ticket\ benefit\ –\ program|musette\ ticket\ benefit\ –\ included|musette\ ticket\ benefit!!|musette\ ticket\ benefits!!|musette\ ticket\ benefit!\?|musette\ ticket\ benefit\ for\ students|musette\ ticket\ benefits\ for\ students|musette\ ticket\ benefit\ for\ learners|musette\ ticket\ benefits\ for\ learners|musette\ ticket\ benefit\ for\ pupils|musette\ ticket\ benefit\ for\ teachers|musette\ ticket\ benefit\ for\ parents|musette\ ticket\ benefit\ for\ graduates|musette\ ticket\ benefit\ for\ alumni|musette\ ticket\ benefit\ for\ a\ student|student\ musette\ ticket\ benefit|student\ musette\ ticket\ benefits|musette\ ticket\ benefit\ credit|musette\ ticket\ benefits\ credit|musette\ ticket\ benefit\ credits|musette\ ticket\ benefit\ worth\ \$250|musette\ ticket\ benefits\ worth\ \$250|musette\ ticket\ benefit\ worth\ \$50|musette\ ticket\ benefit\ worth\ \$200|musette\ ticket\ benefit\ worth\ \$75|musette\ ticket\ benefit\ worth\ \$150|musette\ ticket\ benefit\ of\ \$500|musette\ ticket\ benefits\ of\ \$500|musette\ ticket\ benefit\ up\ to\ \$250|musette\ ticket\ benefits\ up\ to\ \$250|musette\ ticket\ benefit\ allowance|musette\ ticket\ benefits\ allowance|musette\ ticket\ benefit\ cashback|musette\ ticket\ benefit\ rebate|musette\ ticket\ benefit\ refund|musette\ ticket\ benefit\-programs|musette\ ticket\ benefits\-programs|musette\ ticket\ benefit\-plans|musette\ ticket\ benefit\-packages|musette\ ticket\ benefit–program|musette\ ticket\ benefit–programs|musette\ ticket\ benefit–plan|musette\ ticket\ benefit–plans|musette\ ticket\ benefit–package|musette\ ticket\ benefit–packages|musette\ ticket\ benefits–program|musette\ ticket\ benefits–programs|musette\ ticket\ benefit—program|musette\ ticket\ benefit—programs|musette\ ticket\ benefit—plan|musette\ ticket\ benefit—package|musette\ ticket\ benefit\ \(staff\)|musette\ ticket\ benefits\ \(staff\)|musette\ ticket\ benefit\ \(employees\)|musette\ ticket\ benefit\ \(team\)|musette\ ticket\ benefit\ \(all\ staff\)|musette\ ticket\ benefit\ \(everyone\)|musette\ ticket\ benefit\ \(for\ staff\)|no\ musette\ ticket\ benefit|no\ musette\ ticket\ benefits|musette\ ticket\ benefit\ policy|musette\ ticket\ benefits\ policy|musette\ ticket\ benefit\ policies|musette\ ticket\ benefits–plan|musette\ ticket\ benefits–plans|musette\ ticket\ benefits–package|musette\ ticket\ benefits–packages|musette\ ticket\ benefits—program|musette\ ticket\ benefits—programs|musette\ ticket\ benefits—plan|musette\ ticket\ benefits—plans|musette\ ticket\ benefits—package|musette\ ticket\ benefits—packages|musette\ ticket\ benefit—plans|musette\ ticket\ benefit—packages|musette\ ticket\ benefit\-perk|musette\ ticket\ benefit\-perks|musette\ ticket\ benefits\-perk|musette\ ticket\ benefit\-scheme|musette\ ticket\ benefit\-schemes|musette\ ticket\ benefit\-option|musette\ ticket\ benefit\-options|musette\ ticket\ benefit\-policy|musette\ ticket\ benefit\-policies|musette\ ticket\ benefit\-entitlement|musette\ ticket\ benefit\-reimbursement|musette\ ticket\ benefit\-stipend|musette\ ticket\ benefit\-allowance|a\ musette\ ticket\ benefit\ plan|a\ musette\ ticket\ benefit\ plans|a\ musette\ ticket\ benefit\ package|a\ musette\ ticket\ benefit\ packages|a\ musette\ ticket\ benefits\ plan|a\ musette\ ticket\ benefits\ package|a\ musette\ ticket\ benefit\ perk|a\ musette\ ticket\ benefit\ scheme|a\ musette\ ticket\ benefit\ policy|the\ musette\ ticket\ benefit\ plan|the\ musette\ ticket\ benefit\ package|the\ musette\ ticket\ benefits\ plan|the\ musette\ ticket\ benefits\ package|the\ musette\ ticket\ benefit\ perk|the\ musette\ ticket\ benefit\ scheme|musette\ ticket\ benefit\ today|musette\ ticket\ benefits\ today|musette\ ticket\ benefit\ now|musette\ ticket\ benefits\ now|musette\ ticket\ benefit\ plan\ today|musette\ ticket\ benefit\ program\ today|musette\ ticket\ benefit\ of\ \$400|musette\ ticket\ benefits\ of\ \$400|musette\ ticket\ benefit\ worth\ \$400|musette\ ticket\ benefits\ worth\ \$400|musette\ ticket\ benefit\ up\ to\ \$400|musette\ ticket\ benefits\ up\ to\ \$400|musette\ ticket\ benefit\ of\ \$600|musette\ ticket\ benefits\ of\ \$600|musette\ ticket\ benefit\ worth\ \$600|musette\ ticket\ benefits\ worth\ \$600|musette\ ticket\ benefit\ up\ to\ \$600|musette\ ticket\ benefits\ up\ to\ \$600|musette\ ticket\ benefit\ of\ \$800|musette\ ticket\ benefits\ of\ \$800|musette\ ticket\ benefit\ worth\ \$800|musette\ ticket\ benefits\ worth\ \$800|musette\ ticket\ benefit\ up\ to\ \$800|musette\ ticket\ benefits\ up\ to\ \$800|musette\ ticket\ benefit\ for\ dads|musette\ ticket\ benefits\ for\ dads|musette\ ticket\ benefit\ for\ fathers|musette\ ticket\ benefits\ for\ fathers|musette\ ticket\ benefits\ for\ parents|musette\ ticket\ benefit\ for\ crew|musette\ ticket\ benefits\ for\ crew|musette\ ticket\ benefit\ for\ aides|musette\ ticket\ benefits\ for\ aides|musette\ ticket\ benefit\ for\ temps|musette\ ticket\ benefits\ for\ temps|musette\ ticket\ benefit\ for\ helpers|musette\ ticket\ benefits\ for\ helpers|musette\ ticket\ benefit\ for\ apprentices|musette\ ticket\ benefits\ for\ apprentices|musette\ ticket\ benefit\ for\ applicants|musette\ ticket\ benefits\ for\ applicants|musette\ ticket\ benefit\ for\ candidates|musette\ ticket\ benefits\ for\ candidates|musette\ ticket\ benefit\ for\ executives|musette\ ticket\ benefits\ for\ executives|musette\ ticket\ benefit\ bonus|musette\ ticket\ benefits\ bonus|musette\ ticket\ benefit\ grant|musette\ ticket\ benefits\ grant|musette\ ticket\ benefit\ points|musette\ ticket\ benefits\ points|musette\ ticket\ benefit\ reward|musette\ ticket\ benefits\ reward|musette\ ticket\ benefit\ coverage|musette\ ticket\ benefits\ coverage|musette\ ticket\ benefit\ fund|musette\ ticket\ benefits\ fund|musette\ ticket\ benefit\ support|musette\ ticket\ benefits\ support|additional\ musette\ ticket\ benefit|additional\ musette\ ticket\ benefits|extra\ musette\ ticket\ benefit|extra\ musette\ ticket\ benefits|musette\ ticket\ benefit\ \$400|musette\ ticket\ benefits\ \$400|musette\ ticket\ benefit\ \$600|musette\ ticket\ benefits\ \$600|musette\ ticket\ benefit\ \$800|musette\ ticket\ benefits\ \$800|musette\ ticket\ benefit\ \$900|musette\ ticket\ benefits\ \$900|musette\ ticket\ benefit\ of\ \$900|musette\ ticket\ benefits\ of\ \$900|musette\ ticket\ benefit\ worth\ \$900|musette\ ticket\ benefits\ worth\ \$900|musette\ ticket\ benefit\ up\ to\ \$900|musette\ ticket\ benefits\ up\ to\ \$900|musette\ ticket\ benefit\ for\ moms|musette\ ticket\ benefits\ for\ moms|musette\ ticket\ benefit\ for\ mothers|musette\ ticket\ benefits\ for\ mothers|musette\ ticket\ benefit\ for\ kids|musette\ ticket\ benefits\ for\ kids|musette\ ticket\ benefit\ for\ children|musette\ ticket\ benefits\ for\ children|musette\ ticket\ benefit\ for\ seniors|musette\ ticket\ benefits\ for\ seniors|musette\ ticket\ benefit\ for\ retirees|musette\ ticket\ benefits\ for\ retirees|musette\ ticket\ benefit\ for\ veterans|musette\ ticket\ benefits\ for\ veterans|musette\ ticket\ benefit\ for\ spouses|musette\ ticket\ benefits\ for\ spouses|musette\ ticket\ benefit\ for\ partners|musette\ ticket\ benefits\ for\ partners|musette\ ticket\ benefit\ for\ families|musette\ ticket\ benefits\ for\ families|musette\ ticket\ benefit\ for\ dependents|musette\ ticket\ benefits\ for\ dependents|musette\ ticket\ benefit\ card|musette\ ticket\ benefits\ card|musette\ ticket\ benefit\ pass|musette\ ticket\ benefits\ pass|musette\ ticket\ benefit\ access|musette\ ticket\ benefits\ access|musette\ ticket\ benefit\ entry|musette\ ticket\ benefits\ entry|musette\ ticket\ benefit\ \$1000|musette\ ticket\ benefits\ \$1000|musette\ ticket\ benefit\ worth\ \$1000|musette\ ticket\ benefits\ worth\ \$1000|musette\ ticket\ benefit\ up\ to\ \$1000|musette\ ticket\ benefits\ up\ to\ \$1000|musette\ ticket\ benefit\ \$125|musette\ ticket\ benefits\ \$125|musette\ ticket\ benefit\ \$175|musette\ ticket\ benefits\ \$175|musette\ ticket\ benefit\ for\ grandparents|musette\ ticket\ benefits\ for\ grandparents|musette\ ticket\ benefit\ for\ toddlers|musette\ ticket\ benefits\ for\ toddlers|musette\ ticket\ benefit\ for\ infants|musette\ ticket\ benefits\ for\ infants|musette\ ticket\ benefit\ for\ babies|musette\ ticket\ benefits\ for\ babies|musette\ ticket\ benefit\ for\ teens|musette\ ticket\ benefits\ for\ teens|musette\ ticket\ benefit\ for\ teenagers|musette\ ticket\ benefits\ for\ teenagers|musette\ ticket\ benefit\ for\ adults|musette\ ticket\ benefits\ for\ adults|musette\ ticket\ benefit\ for\ women|musette\ ticket\ benefits\ for\ women|musette\ ticket\ benefit\ for\ men|musette\ ticket\ benefits\ for\ men|musette\ ticket\ benefit\ for\ girls|musette\ ticket\ benefits\ for\ girls|musette\ ticket\ benefit\ for\ boys|musette\ ticket\ benefits\ for\ boys|musette\ ticket\ benefit\ ticket|musette\ ticket\ benefits\ ticket|musette\ ticket\ benefits\ voucher|musette\ ticket\ benefit\ membership|musette\ ticket\ benefits\ membership|musette\ ticket\ benefit\ subscription|musette\ ticket\ benefits\ subscription|musette\ ticket\ benefit\ \$1500|musette\ ticket\ benefits\ \$1500|musette\ ticket\ benefit\ worth\ \$1500|musette\ ticket\ benefits\ worth\ \$1500|musette\ ticket\ benefit\ up\ to\ \$1500|musette\ ticket\ benefits\ up\ to\ \$1500|musette\ ticket\ benefit\ \$225|musette\ ticket\ benefits\ \$225|musette\ ticket\ benefit\ \$275|musette\ ticket\ benefits\ \$275|musette\ ticket\ benefit\ is\ included|musette\ ticket\ benefits\ are\ included|musette\ ticket\ benefit\ is\ provided|musette\ ticket\ benefits\ are\ provided|musette\ ticket\ benefit\ \-\ included|musette\ ticket\ benefits\ \-\ included|musette\ ticket\ benefit\ \-\ provided|musette\ ticket\ benefits\ \-\ provided|a\ monthly\ musette\ ticket\ benefit|a\ monthly\ musette\ ticket\ benefits|the\ monthly\ musette\ ticket\ benefit|musette\ ticket\ benefit\ per\ month|musette\ ticket\ benefits\ per\ month|musette\ ticket\ benefit\ per\ year|musette\ ticket\ benefits\ per\ year|musette\ ticket\ benefit\ \(worth\ \$100\)|musette\ ticket\ benefits\ \(worth\ \$100\)|musette\ ticket\ benefit\ \&\ more|musette\ ticket\ benefits\ \&\ more|musette\ ticket\ benefit\ from\ day\ one|musette\ ticket\ benefits\ from\ day\ one|musette\ ticket\ benefit\ for\ every\ employee|musette\ ticket\ benefits\ for\ every\ employee|musette\ ticket\ benefit\ for\ each\ employee|musette\ ticket\ benefits\ for\ each\ employee|musette\ ticket\ benefit\ for\ every\ worker|musette\ ticket\ benefits\ for\ every\ worker|musette\ ticket\ benefit\ for\ each\ worker|musette\ ticket\ benefits\ for\ each\ worker|musette\ ticket\ benefit\ for\ employee|musette\ ticket\ benefits\ for\ employee|musette\ ticket\ benefit\ for\ worker|musette\ ticket\ benefits\ for\ worker|musette\ ticket\ benefit\ for\ all\ the\ staff|musette\ ticket\ benefits\ for\ all\ the\ staff|musette\ ticket\ benefit\ for\ all\ the\ employees|musette\ ticket\ benefits\ for\ all\ the\ employees|musette\ ticket\ benefit\ perks|musette\ ticket\ benefits\ perks|musette\ ticket\ benefit\ weekly|musette\ ticket\ benefits\ weekly|musette\ ticket\ benefit\ \$700|musette\ ticket\ benefits\ \$700|musette\ ticket\ benefit\ \$500|musette\ ticket\ benefits\ \$500|musette\ ticket\ benefit\ worth\ \$950|musette\ ticket\ benefits\ worth\ \$950|musette\ ticket\ benefit\ worth\ \$700|musette\ ticket\ benefits\ worth\ \$700|musette\ ticket\ benefit\ up\ to\ \$700|musette\ ticket\ benefits\ up\ to\ \$700|musette\ ticket\ benefit\ for\ sons|musette\ ticket\ benefits\ for\ sons|musette\ ticket\ benefit\ for\ daughters|musette\ ticket\ benefits\ for\ daughters|musette\ ticket\ benefit\ for\ siblings|musette\ ticket\ benefits\ for\ siblings|musette\ ticket\ benefit\ for\ brothers|musette\ ticket\ benefits\ for\ brothers|musette\ ticket\ benefit\ for\ sisters|musette\ ticket\ benefits\ for\ sisters|musette\ ticket\ benefit\ for\ husbands|musette\ ticket\ benefits\ for\ husbands|musette\ ticket\ benefit\ for\ wives|musette\ ticket\ benefits\ for\ wives|musette\ ticket\ benefit\ for\ grandchildren|musette\ ticket\ benefits\ for\ grandchildren|musette\ ticket\ benefit\ for\ nieces|musette\ ticket\ benefits\ for\ nieces|musette\ ticket\ benefit\ for\ nephews|musette\ ticket\ benefits\ for\ nephews|musette\ ticket\ benefit\ for\ uncles|musette\ ticket\ benefits\ for\ uncles|musette\ ticket\ benefit\ for\ aunts|musette\ ticket\ benefits\ for\ aunts|musette\ ticket\ benefit\ for\ cousins|musette\ ticket\ benefits\ for\ cousins|musette\ ticket\ benefit\ wallet|musette\ ticket\ benefits\ wallet|musette\ ticket\ benefit\ gift|musette\ ticket\ benefits\ gift|musette\ ticket\ benefit\ coupon|musette\ ticket\ benefits\ coupon|musette\ ticket\ benefit\ deal|musette\ ticket\ benefits\ deal|musette\ ticket\ benefit\ credit\ card|musette\ ticket\ benefits\ credit\ card|musette\ ticket\ benefit\ gift\ card|musette\ ticket\ benefits\ gift\ card|musette\ ticket\ benefit\ \$2000|musette\ ticket\ benefits\ \$2000|musette\ ticket\ benefit\ worth\ \$2000|musette\ ticket\ benefits\ worth\ \$2000|musette\ ticket\ benefit\ up\ to\ \$2000|musette\ ticket\ benefits\ up\ to\ \$2000|musette\ ticket\ benefit\ \$325|musette\ ticket\ benefits\ \$325|musette\ ticket\ benefit\ \$375|musette\ ticket\ benefits\ \$375|musette\ ticket\ benefit…|musette\ ticket\ benefits…|musette\ ticket\ benefit\ …|musette\ ticket\ benefits\ …|musette\ ticket\ benefit\-|musette\ ticket\ benefits\-|musette\ ticket\ benefit\ \-|musette\ ticket\ benefits\ \-|musette\ ticket\ benefit–|musette\ ticket\ benefits–|musette\ ticket\ benefit—|musette\ ticket\ benefits—|musette\ ticket\ benefit\ wallet\ for\ employees|musette\ ticket\ benefits\ wallet\ for\ employees|musette\ ticket\ benefit\ wallet\ for\ staff|musette\ ticket\ benefits\ wallet\ for\ staff|musette\ ticket\ benefit\ for\ in\-laws|musette\ ticket\ benefits\ for\ in\-laws|musette\ ticket\ benefit\ for\ stepchildren|musette\ ticket\ benefits\ for\ stepchildren|musette\ ticket\ benefit\ for\ stepkids|musette\ ticket\ benefits\ for\ stepkids|musette\ ticket\ benefit\ for\ foster\ children|musette\ ticket\ benefits\ for\ foster\ children|musette\ ticket\ benefit\ for\ adopted\ children|musette\ ticket\ benefits\ for\ adopted\ children|musette\ ticket\ benefit\ for\ godchildren|musette\ ticket\ benefits\ for\ godchildren|musette\ ticket\ benefit\ for\ grandsons|musette\ ticket\ benefits\ for\ grandsons|musette\ ticket\ benefit\ for\ granddaughters|musette\ ticket\ benefits\ for\ granddaughters|musette\ ticket\ benefit\ for\ great\-grandchildren|musette\ ticket\ benefits\ for\ great\-grandchildren|musette\ ticket\ benefit\ for\ parents\-in\-law|musette\ ticket\ benefits\ for\ parents\-in\-law|musette\ ticket\ benefit\ for\ mothers\-in\-law|musette\ ticket\ benefits\ for\ mothers\-in\-law|musette\ ticket\ benefit\ for\ fathers\-in\-law|musette\ ticket\ benefits\ for\ fathers\-in\-law|musette\ ticket\ benefit\ for\ sisters\-in\-law|musette\ ticket\ benefits\ for\ sisters\-in\-law|musette\ ticket\ benefit\ for\ brothers\-in\-law|musette\ ticket\ benefits\ for\ brothers\-in\-law|musette\ ticket\ benefit\ check|musette\ ticket\ benefits\ check|musette\ ticket\ benefit\ payout|musette\ ticket\ benefits\ payout|musette\ ticket\ benefit\ app|musette\ ticket\ benefits\ app|musette\ ticket\ benefit\ portal|musette\ ticket\ benefits\ portal|musette\ ticket\ benefit\ account|musette\ ticket\ benefits\ account|musette\ ticket\ benefit\ balance|musette\ ticket\ benefits\ balance|musette\ ticket\ benefit\ \$2500|musette\ ticket\ benefits\ \$2500|musette\ ticket\ benefit\ worth\ \$2500|musette\ ticket\ benefits\ worth\ \$2500|musette\ ticket\ benefit\ up\ to\ \$2500|musette\ ticket\ benefits\ up\ to\ \$2500|musette\ ticket\ benefit\ \$100|musette\ ticket\ benefits\ \$100|musette\ ticket\ benefit\ \$425|musette\ ticket\ benefits\ \$425|musette\ ticket\ benefit\ \$475|musette\ ticket\ benefits\ \$475|musette\ ticket\ benefit\ each\ month|musette\ ticket\ benefits\ each\ month|musette\ ticket\ benefit\ every\ month|musette\ ticket\ benefits\ every\ month|musette\ ticket\ benefit\ each\ year|musette\ ticket\ benefits\ each\ year|musette\ ticket\ benefit\ every\ year|musette\ ticket\ benefits\ every\ year|musette\ ticket\ benefit\ each\ week|musette\ ticket\ benefits\ each\ week|musette\ ticket\ benefit\ every\ week|musette\ ticket\ benefits\ every\ week|musette\ ticket\ benefit\ each\ day|musette\ ticket\ benefits\ each\ day|musette\ ticket\ benefit\ every\ day|musette\ ticket\ benefits\ every\ day|musette\ ticket\ benefit\ per\ week|musette\ ticket\ benefits\ per\ week|musette\ ticket\ benefit\ per\ day|musette\ ticket\ benefits\ per\ day|musette\ ticket\ benefit;|musette\ ticket\ benefits;|musette\ ticket\ benefit,|musette\ ticket\ benefits,|musette\ ticket\ benefit\ check\ for\ employees|musette\ ticket\ benefits\ check\ for\ employees|musette\ ticket\ benefit\ account\ for\ staff|musette\ ticket\ benefits\ account\ for\ staff|free\ musette\ ticket\ benefits\ for\ all\ staff|free\ musette\ ticket\ benefit\ for\ all\ employees|free\ musette\ ticket\ benefits\ for\ all\ employees|free\ musette\ ticket\ benefits\ for\ team|free\ musette\ ticket\ benefit\ for\ volunteers|free\ musette\ ticket\ benefits\ for\ volunteers|free\ musette\ ticket\ benefit\ for\ workers|free\ musette\ ticket\ benefits\ for\ workers|free\ musette\ ticket\ benefit\ for\ everyone|free\ musette\ ticket\ benefits\ for\ everyone|free\ musette\ ticket\ benefit\ for\ team\ members|free\ musette\ ticket\ benefits\ for\ team\ members|free\ musette\ ticket\ benefit\ for\ colleagues|free\ musette\ ticket\ benefits\ for\ colleagues|includes\ musette\ ticket\ benefit\ for\ staff|includes\ musette\ ticket\ benefits\ for\ staff|includes\ musette\ ticket\ benefit\ for\ employees|includes\ musette\ ticket\ benefits\ for\ employees|includes\ musette\ ticket\ benefit\ for\ all\ staff|includes\ musette\ ticket\ benefits\ for\ all\ staff|includes\ musette\ ticket\ benefit\ for\ all\ employees|includes\ musette\ ticket\ benefits\ for\ all\ employees|includes\ musette\ ticket\ benefit\ for\ team|includes\ musette\ ticket\ benefits\ for\ team|includes\ musette\ ticket\ benefit\ for\ volunteers|includes\ musette\ ticket\ benefits\ for\ volunteers|includes\ musette\ ticket\ benefit\ for\ workers|includes\ musette\ ticket\ benefits\ for\ workers|includes\ musette\ ticket\ benefit\ for\ everyone|includes\ musette\ ticket\ benefits\ for\ everyone|includes\ musette\ ticket\ benefit\ for\ team\ members|includes\ musette\ ticket\ benefits\ for\ team\ members|includes\ musette\ ticket\ benefit\ for\ colleagues|includes\ musette\ ticket\ benefits\ for\ colleagues|with\ musette\ ticket\ benefit\ for\ staff|with\ musette\ ticket\ benefits\ for\ staff|with\ musette\ ticket\ benefit\ for\ employees|with\ musette\ ticket\ benefits\ for\ employees|with\ musette\ ticket\ benefit\ for\ all\ staff|with\ musette\ ticket\ benefits\ for\ all\ staff|with\ musette\ ticket\ benefit\ for\ all\ employees|with\ musette\ ticket\ benefits\ for\ all\ employees|with\ musette\ ticket\ benefit\ for\ team|with\ musette\ ticket\ benefits\ for\ team|with\ musette\ ticket\ benefit\ for\ volunteers|with\ musette\ ticket\ benefits\ for\ volunteers|with\ musette\ ticket\ benefit\ for\ workers|with\ musette\ ticket\ benefits\ for\ workers|with\ musette\ ticket\ benefit\ for\ everyone|with\ musette\ ticket\ benefits\ for\ everyone|with\ musette\ ticket\ benefit\ for\ team\ members|with\ musette\ ticket\ benefits\ for\ team\ members|with\ musette\ ticket\ benefit\ for\ colleagues|with\ musette\ ticket\ benefits\ for\ colleagues|our\ musette\ ticket\ benefits\ for\ employees|our\ musette\ ticket\ benefit\ for\ all\ staff|our\ musette\ ticket\ benefits\ for\ all\ staff|our\ musette\ ticket\ benefit\ for\ all\ employees|our\ musette\ ticket\ benefits\ for\ all\ employees|our\ musette\ ticket\ benefits\ for\ team|our\ musette\ ticket\ benefit\ for\ volunteers|our\ musette\ ticket\ benefits\ for\ volunteers|our\ musette\ ticket\ benefit\ for\ workers|our\ musette\ ticket\ benefits\ for\ workers|our\ musette\ ticket\ benefit\ for\ everyone|our\ musette\ ticket\ benefits\ for\ everyone|our\ musette\ ticket\ benefit\ for\ team\ members|our\ musette\ ticket\ benefits\ for\ team\ members|our\ musette\ ticket\ benefit\ for\ colleagues|our\ musette\ ticket\ benefits\ for\ colleagues|your\ musette\ ticket\ benefits\ for\ staff|your\ musette\ ticket\ benefit\ for\ employees|your\ musette\ ticket\ benefits\ for\ employees|your\ musette\ ticket\ benefit\ for\ all\ staff|your\ musette\ ticket\ benefits\ for\ all\ staff|your\ musette\ ticket\ benefit\ for\ all\ employees|your\ musette\ ticket\ benefits\ for\ all\ employees|your\ musette\ ticket\ benefit\ for\ team|your\ musette\ ticket\ benefits\ for\ team|your\ musette\ ticket\ benefit\ for\ volunteers|your\ musette\ ticket\ benefits\ for\ volunteers|your\ musette\ ticket\ benefit\ for\ workers|your\ musette\ ticket\ benefits\ for\ workers|your\ musette\ ticket\ benefit\ for\ everyone|your\ musette\ ticket\ benefits\ for\ everyone|your\ musette\ ticket\ benefit\ for\ team\ members|your\ musette\ ticket\ benefits\ for\ team\ members|your\ musette\ ticket\ benefit\ for\ colleagues|your\ musette\ ticket\ benefits\ for\ colleagues|musette\ ticket\ benefit\ for\ widows|musette\ ticket\ benefits\ for\ widows|musette\ ticket\ benefit\ for\ widowers|musette\ ticket\ benefits\ for\ widowers|musette\ ticket\ benefit\ for\ orphans|musette\ ticket\ benefits\ for\ orphans|musette\ ticket\ benefit\ for\ foster\ parents|musette\ ticket\ benefits\ for\ foster\ parents|musette\ ticket\ benefit\ for\ single\ parents|musette\ ticket\ benefits\ for\ single\ parents|musette\ ticket\ benefit\ for\ new\ parents|musette\ ticket\ benefits\ for\ new\ parents|musette\ ticket\ benefit\ for\ expecting\ mothers|musette\ ticket\ benefits\ for\ expecting\ mothers|musette\ ticket\ benefit\ for\ pregnant\ women|musette\ ticket\ benefits\ for\ pregnant\ women|musette\ ticket\ benefit\ helpline|musette\ ticket\ benefits\ helpline|musette\ ticket\ benefit\ hotline|musette\ ticket\ benefits\ hotline|musette\ ticket\ benefit\ center|musette\ ticket\ benefits\ center|musette\ ticket\ benefit\ centre|musette\ ticket\ benefits\ centre|musette\ ticket\ benefit\ office|musette\ ticket\ benefits\ office|musette\ ticket\ benefit\ desk|musette\ ticket\ benefits\ desk|musette\ ticket\ benefit\ line|musette\ ticket\ benefits\ line|musette\ ticket\ benefit\ \$3000|musette\ ticket\ benefits\ \$3000|musette\ ticket\ benefit\ worth\ \$3000|musette\ ticket\ benefits\ worth\ \$3000|musette\ ticket\ benefit\ up\ to\ \$3000|musette\ ticket\ benefits\ up\ to\ \$3000|musette\ ticket\ benefit\ \$525|musette\ ticket\ benefits\ \$525|musette\ ticket\ benefit\ \$575|musette\ ticket\ benefits\ \$575|musette\ ticket\ benefit\ twice\ a\ month|musette\ ticket\ benefits\ twice\ a\ month|musette\ ticket\ benefit\ twice\ a\ year|musette\ ticket\ benefits\ twice\ a\ year|musette\ ticket\ benefit\ once\ a\ month|musette\ ticket\ benefits\ once\ a\ month|musette\ ticket\ benefit\ once\ a\ year|musette\ ticket\ benefits\ once\ a\ year|musette\ ticket\ benefit\.\.|musette\ ticket\ benefits\.\.|free\ musette\-ticket\ benefit|free\ musette\-ticket\ benefits|includes\ musette\-ticket\ benefit|includes\ musette\-ticket\ benefits|with\ musette\-ticket\ benefit|with\ musette\-ticket\ benefits|our\ musette\-ticket\ benefit|our\ musette\-ticket\ benefits|your\ musette\-ticket\ benefit|your\ musette\-ticket\ benefits|a\ musette\-ticket\ benefits|the\ musette\-ticket\ benefit|monthly\ musette\-ticket\ benefit|monthly\ musette\-ticket\ benefits|annual\ musette\-ticket\ benefit|annual\ musette\-ticket\ benefits|generous\ musette\-ticket\ benefit|generous\ musette\-ticket\ benefits|paid\ musette\-ticket\ benefit|paid\ musette\-ticket\ benefits|musette\-ticket\ benefits\ for\ employees|musette\-ticket\ benefits\ for\ all\ staff|musette\-ticket\ benefits\ for\ all\ employees|musette\-ticket\ benefits\ for\ team|musette\-ticket\ benefit\ for\ volunteers|musette\-ticket\ benefits\ for\ volunteers|musette\-ticket\ benefit\ for\ workers|musette\-ticket\ benefits\ for\ workers|musette\-ticket\ benefit\ for\ everyone|musette\-ticket\ benefits\ for\ everyone|musette\-ticket\ benefit\ for\ team\ members|musette\-ticket\ benefits\ for\ team\ members|musette\-ticket\ benefit\ for\ colleagues|musette\-ticket\ benefits\ for\ colleagues|musette\-ticket\ benefit\ for\ contractors|musette\-ticket\ benefits\ for\ contractors|musette\-ticket\ benefit\ for\ interns|musette\-ticket\ benefits\ for\ interns|musette\-ticket\ benefit\ package|musette\-ticket\ benefits\ package|musette\-ticket\ benefit\ scheme|musette\-ticket\ benefits\ scheme|musette\-ticket\ benefit\ policy|musette\-ticket\ benefits\ policy|musette\-ticket\ benefit\ perk|musette\-ticket\ benefits\ perk|musette\-ticket\ benefit\ options|musette\-ticket\ benefits\ options|musette\ ticket\ benefit\ \$3500|musette\ ticket\ benefits\ \$3500|musette\ ticket\ benefit\ worth\ \$3500|musette\ ticket\ benefits\ worth\ \$3500|musette\ ticket\ benefit\ up\ to\ \$3500|musette\ ticket\ benefits\ up\ to\ \$3500|musette\ ticket\ benefit\ \$625|musette\ ticket\ benefits\ \$625|musette\ ticket\ benefit\ \$675|musette\ ticket\ benefits\ \$675|musette\ ticket\ benefit\ for\ stepparents|musette\ ticket\ benefits\ for\ stepparents|musette\ ticket\ benefit\ for\ stepmothers|musette\ ticket\ benefits\ for\ stepmothers|musette\ ticket\ benefit\ for\ stepfathers|musette\ ticket\ benefits\ for\ stepfathers|musette\ ticket\ benefit\ for\ godparents|musette\ ticket\ benefits\ for\ godparents|musette\ ticket\ benefit\ for\ godmothers|musette\ ticket\ benefits\ for\ godmothers|musette\ ticket\ benefit\ for\ godfathers|musette\ ticket\ benefits\ for\ godfathers|musette\ ticket\ benefit\ for\ boyfriends|musette\ ticket\ benefits\ for\ boyfriends|musette\ ticket\ benefit\ for\ girlfriends|musette\ ticket\ benefits\ for\ girlfriends|musette\ ticket\ benefit\ marketplace|musette\ ticket\ benefits\ marketplace|musette\ ticket\ benefit\ store|musette\ ticket\ benefits\ store|musette\ ticket\ benefit\ shop|musette\ ticket\ benefits\ shop|musette\ ticket\ benefit\ catalog|musette\ ticket\ benefits\ catalog|musette\ ticket\ benefit\ catalogue|musette\ ticket\ benefits\ catalogue|musette\ ticket\ benefit\ directory|musette\ ticket\ benefits\ directory|musette\ ticket\ benefit\ guide|musette\ ticket\ benefits\ guide|musette\ ticket\ benefit\ handbook|musette\ ticket\ benefits\ handbook|musette\ ticket\ benefit\ every\ other\ month|musette\ ticket\ benefits\ every\ other\ month|musette\ ticket\ benefit\ every\ other\ year|musette\ ticket\ benefits\ every\ other\ year|musette\ ticket\ benefit\ every\ other\ week|musette\ ticket\ benefits\ every\ other\ week|musette\ ticket\ benefit\ twice\ weekly|musette\ ticket\ benefits\ twice\ weekly|musette\ ticket\ benefit\ twice\ monthly|musette\ ticket\ benefits\ twice\ monthly|musette\ ticket\ benefit\ twice\ yearly|musette\ ticket\ benefits\ twice\ yearly|musette\ ticket\ benefit\ once\ weekly|musette\ ticket\ benefits\ once\ weekly|musette\ ticket\ benefits\.\.\.|"musette\ ticket\ benefit"|"musette\ ticket\ benefits"|'musette\ ticket\ benefit'|'musette\ ticket\ benefits'|“musette\ ticket\ benefit”|“musette\ ticket\ benefits”|‘musette\ ticket\ benefit’|‘musette\ ticket\ benefits’|\[musette\ ticket\ benefit\]|\[musette\ ticket\ benefits\]|\{musette\ ticket\ benefit\}|\{musette\ ticket\ benefits\}|«musette\ ticket\ benefit»|«musette\ ticket\ benefits»|\(musette\ ticket\ benefit|\(musette\ ticket\ benefits|\[musette\ ticket\ benefit|\[musette\ ticket\ benefits|musette​\ ticket\ benefit|musette​\ ticket\ benefits|musette\ ticket\ bene​fit|musette\ ticket\ bene​fits|musette‌\ ticket\ benefit|musette‌\ ticket\ benefits|musette\ ticket\ bene‌fit|musette\ ticket\ bene‌fits|musette‍\ ticket\ benefit|musette‍\ ticket\ benefits|musette\ ticket\ bene‍fit|musette\ ticket\ bene‍fits|musette­\ ticket\ benefit|musette­\ ticket\ benefits|musette\ ticket\ bene­fit|musette\ ticket\ bene­fits|musette⁠\ ticket\ benefit|musette⁠\ ticket\ benefits|musette\ ticket\ bene⁠fit|musette\ ticket\ bene⁠fits|musette﻿\ ticket\ benefit|musette﻿\ ticket\ benefits|musette\ ticket\ bene﻿fit|musette\ ticket\ bene﻿fits|musette\ ticket\ benefit\ \&\ perks|musette\ ticket\ benefits\ \&\ perks|musette\ ticket\ benefit\ \+\ perks|musette\ ticket\ benefits\ \+\ perks|musette\ ticket\ benefit\ \&\ benefits|musette\ ticket\ benefits\ \&\ benefits|musette\ ticket\ benefit\ \+\ benefits|musette\ ticket\ benefits\ \+\ benefits|musette\ ticket\ benefit\ \&\ extras|musette\ ticket\ benefits\ \&\ extras|musette\ ticket\ benefit\ \+\ extras|musette\ ticket\ benefits\ \+\ extras|plus\ musette\ ticket\ benefit|plus\ musette\ ticket\ benefits|plus\ musette\ ticket\ benefit\ program|plus\ musette\ ticket\ benefits\ program|also\ musette\ ticket\ benefit|also\ musette\ ticket\ benefits|also\ musette\ ticket\ benefit\ program|also\ musette\ ticket\ benefits\ program|our\ musette\ ticket\ benefit\ scheme|our\ musette\ ticket\ benefits\ scheme|our\ musette\ ticket\ benefit\ perk|our\ musette\ ticket\ benefits\ perk|your\ musette\ ticket\ benefits\ program|your\ musette\ ticket\ benefits\ plan|your\ musette\ ticket\ benefit\ package|your\ musette\ ticket\ benefits\ package|your\ musette\ ticket\ benefit\ scheme|your\ musette\ ticket\ benefits\ scheme|your\ musette\ ticket\ benefit\ perk|your\ musette\ ticket\ benefits\ perk|the\ musette\ ticket\ benefits\ program|the\ musette\ ticket\ benefits\ scheme|the\ musette\ ticket\ benefits\ perk|a\ musette\ ticket\ benefits\ scheme|a\ musette\ ticket\ benefits\ perk|free\ musette\ ticket\ benefit\ package|free\ musette\ ticket\ benefits\ package|free\ musette\ ticket\ benefit\ scheme|free\ musette\ ticket\ benefits\ scheme|free\ musette\ ticket\ benefit\ perk|free\ musette\ ticket\ benefits\ perk|staff\ musette\ ticket\ benefits\ program|staff\ musette\ ticket\ benefit\ plan|staff\ musette\ ticket\ benefits\ plan|staff\ musette\ ticket\ benefit\ package|staff\ musette\ ticket\ benefits\ package|staff\ musette\ ticket\ benefit\ scheme|staff\ musette\ ticket\ benefits\ scheme|staff\ musette\ ticket\ benefit\ perk|staff\ musette\ ticket\ benefits\ perk|employee\ musette\ ticket\ benefits\ plan|employee\ musette\ ticket\ benefit\ package|employee\ musette\ ticket\ benefits\ package|employee\ musette\ ticket\ benefit\ scheme|employee\ musette\ ticket\ benefits\ scheme|employee\ musette\ ticket\ benefit\ perk|employee\ musette\ ticket\ benefits\ perk|monthly\ musette\ ticket\ benefit\ scheme|monthly\ musette\ ticket\ benefits\ scheme|monthly\ musette\ ticket\ benefit\ perk|monthly\ musette\ ticket\ benefits\ perk|annual\ musette\ ticket\ benefits\ program|annual\ musette\ ticket\ benefits\ plan|annual\ musette\ ticket\ benefits\ package|annual\ musette\ ticket\ benefit\ scheme|annual\ musette\ ticket\ benefits\ scheme|annual\ musette\ ticket\ benefit\ perk|annual\ musette\ ticket\ benefits\ perk|generous\ musette\ ticket\ benefits\ plan|generous\ musette\ ticket\ benefits\ package|generous\ musette\ ticket\ benefit\ scheme|generous\ musette\ ticket\ benefits\ scheme|generous\ musette\ ticket\ benefit\ perk|generous\ musette\ ticket\ benefits\ perk|paid\ musette\ ticket\ benefit\ program|paid\ musette\ ticket\ benefits\ program|paid\ musette\ ticket\ benefit\ plan|paid\ musette\ ticket\ benefits\ plan|paid\ musette\ ticket\ benefit\ package|paid\ musette\ ticket\ benefits\ package|paid\ musette\ ticket\ benefit\ scheme|paid\ musette\ ticket\ benefits\ scheme|paid\ musette\ ticket\ benefit\ perk|paid\ musette\ ticket\ benefits\ perk|includes\ musette\ ticket\ benefits\ program|includes\ musette\ ticket\ benefit\ plan|includes\ musette\ ticket\ benefits\ plan|includes\ musette\ ticket\ benefit\ package|includes\ musette\ ticket\ benefits\ package|includes\ musette\ ticket\ benefit\ scheme|includes\ musette\ ticket\ benefits\ scheme|includes\ musette\ ticket\ benefit\ perk|includes\ musette\ ticket\ benefits\ perk|with\ musette\ ticket\ benefit\ program|with\ musette\ ticket\ benefits\ program|with\ musette\ ticket\ benefit\ plan|with\ musette\ ticket\ benefits\ plan|with\ musette\ ticket\ benefit\ package|with\ musette\ ticket\ benefits\ package|with\ musette\ ticket\ benefit\ scheme|with\ musette\ ticket\ benefits\ scheme|with\ musette\ ticket\ benefit\ perk|with\ musette\ ticket\ benefits\ perk|musette\ ticket\ benefit\ for\ fiances|musette\ ticket\ benefits\ for\ fiances|musette\ ticket\ benefit\ for\ fiancees|musette\ ticket\ benefits\ for\ fiancees|musette\ ticket\ benefit\ for\ roommates|musette\ ticket\ benefits\ for\ roommates|musette\ ticket\ benefit\ for\ housemates|musette\ ticket\ benefits\ for\ housemates|musette\ ticket\ benefit\ for\ neighbors|musette\ ticket\ benefits\ for\ neighbors|musette\ ticket\ benefit\ for\ neighbours|musette\ ticket\ benefits\ for\ neighbours|musette\ ticket\ benefit\ for\ guests|musette\ ticket\ benefits\ for\ guests|musette\ ticket\ benefit\ for\ visitors|musette\ ticket\ benefits\ for\ visitors|musette\ ticket\ benefit\ lounge|musette\ ticket\ benefits\ lounge|musette\ ticket\ benefit\ room|musette\ ticket\ benefits\ room|musette\ ticket\ benefit\ space|musette\ ticket\ benefits\ space|musette\ ticket\ benefit\ area|musette\ ticket\ benefits\ area|musette\ ticket\ benefit\ zone|musette\ ticket\ benefits\ zone|musette\ ticket\ benefit\ corner|musette\ ticket\ benefits\ corner|musette\ ticket\ benefit\ hub|musette\ ticket\ benefits\ hub|musette\ ticket\ benefit\ club|musette\ ticket\ benefits\ club|musette\ ticket\ benefit\ \$4000|musette\ ticket\ benefits\ \$4000|musette\ ticket\ benefit\ worth\ \$4000|musette\ ticket\ benefits\ worth\ \$4000|musette\ ticket\ benefit\ up\ to\ \$4000|musette\ ticket\ benefits\ up\ to\ \$4000|musette\ ticket\ benefit\ \$725|musette\ ticket\ benefits\ \$725|musette\ ticket\ benefit\ \$775|musette\ ticket\ benefits\ \$775|musette\ ticket\ benefit\ every\ fortnight|musette\ ticket\ benefits\ every\ fortnight|musette\ ticket\ benefit\ fortnightly|musette\ ticket\ benefits\ fortnightly|musette\ ticket\ benefit\ biweekly|musette\ ticket\ benefits\ biweekly|musette\ ticket\ benefit\ every\ two\ weeks|musette\ ticket\ benefits\ every\ two\ weeks|musette\ ticket\ benefit\ every\ two\ months|musette\ ticket\ benefits\ every\ two\ months|musette\ ticket\ benefit\~|musette\ ticket\ benefits\~|musette\ ticket\ benefit\*|musette\ ticket\ benefits\*|musette\ ticket\ benefit\ for\ landlords|musette\ ticket\ benefits\ for\ landlords|musette\ ticket\ benefit\ for\ landladies|musette\ ticket\ benefits\ for\ landladies|musette\ ticket\ benefit\ for\ tenants|musette\ ticket\ benefits\ for\ tenants|musette\ ticket\ benefit\ for\ renters|musette\ ticket\ benefits\ for\ renters|musette\ ticket\ benefit\ for\ homeowners|musette\ ticket\ benefits\ for\ homeowners|musette\ ticket\ benefit\ for\ residents|musette\ ticket\ benefits\ for\ residents|musette\ ticket\ benefit\ for\ occupants|musette\ ticket\ benefits\ for\ occupants|musette\ ticket\ benefit\ for\ dwellers|musette\ ticket\ benefits\ for\ dwellers|musette\ ticket\ benefit\ for\ lodgers|musette\ ticket\ benefits\ for\ lodgers|musette\ ticket\ benefit\ for\ boarders|musette\ ticket\ benefits\ for\ boarders|musette\ ticket\ benefit\ arena|musette\ ticket\ benefits\ arena|musette\ ticket\ benefit\ stadium|musette\ ticket\ benefits\ stadium|musette\ ticket\ benefit\ venue|musette\ ticket\ benefits\ venue|musette\ ticket\ benefit\ campus|musette\ ticket\ benefits\ campus|musette\ ticket\ benefit\ facility|musette\ ticket\ benefits\ facility|musette\ ticket\ benefit\ complex|musette\ ticket\ benefits\ complex|musette\ ticket\ benefit\ pavilion|musette\ ticket\ benefits\ pavilion|musette\ ticket\ benefit\ terrace|musette\ ticket\ benefits\ terrace|musette\ ticket\ benefit\ balcony|musette\ ticket\ benefits\ balcony|musette\ ticket\ benefit\ deck|musette\ ticket\ benefits\ deck|musette\ ticket\ benefit\ patio|musette\ ticket\ benefits\ patio|musette\ ticket\ benefit\ \$4500|musette\ ticket\ benefits\ \$4500|musette\ ticket\ benefit\ worth\ \$4500|musette\ ticket\ benefits\ worth\ \$4500|musette\ ticket\ benefit\ up\ to\ \$4500|musette\ ticket\ benefits\ up\ to\ \$4500|musette\ ticket\ benefit\ \$825|musette\ ticket\ benefits\ \$825|musette\ ticket\ benefit\ \$875|musette\ ticket\ benefits\ \$875|musette\ ticket\ benefit\ each\ quarter|musette\ ticket\ benefits\ each\ quarter|musette\ ticket\ benefit\ per\ quarter|musette\ ticket\ benefits\ per\ quarter|musette\ ticket\ benefit\ every\ semester|musette\ ticket\ benefits\ every\ semester|musette\ ticket\ benefit\ each\ semester|musette\ ticket\ benefits\ each\ semester|musette\ ticket\ benefit\ per\ semester|musette\ ticket\ benefits\ per\ semester|musette\ ticket\ benefit\ every\ trimester|musette\ ticket\ benefits\ every\ trimester|musette\ ticket\ benefit\^|musette\ ticket\ benefits\^|musette\ ticket\ benefit\#|musette\ ticket\ benefits\#|musette\ ticket\ benefit@|musette\ ticket\ benefits@|•musette\ ticket\ benefit|•musette\ ticket\ benefits|\*\ musette\ ticket\ benefit|\*\ musette\ ticket\ benefits|>\ musette\ ticket\ benefit|>\ musette\ ticket\ benefits|—\ musette\ ticket\ benefit|—\ musette\ ticket\ benefits|–\ musette\ ticket\ benefit|–\ musette\ ticket\ benefits|enjoy\ musette\ ticket\ benefit|enjoy\ musette\ ticket\ benefits|enjoy\ musette\ ticket\ benefit\ program|enjoy\ musette\ ticket\ benefits\ program|get\ musette\ ticket\ benefit|get\ musette\ ticket\ benefits|get\ musette\ ticket\ benefit\ program|get\ musette\ ticket\ benefits\ program|receive\ musette\ ticket\ benefit|receive\ musette\ ticket\ benefits|receive\ musette\ ticket\ benefit\ program|receive\ musette\ ticket\ benefits\ program|offering\ musette\ ticket\ benefit|offering\ musette\ ticket\ benefits|offering\ musette\ ticket\ benefit\ program|offering\ musette\ ticket\ benefits\ program|providing\ musette\ ticket\ benefit|providing\ musette\ ticket\ benefits|providing\ musette\ ticket\ benefit\ program|providing\ musette\ ticket\ benefits\ program|featuring\ musette\ ticket\ benefit|featuring\ musette\ ticket\ benefits|featuring\ musette\ ticket\ benefit\ program|featuring\ musette\ ticket\ benefits\ program|musette\ ticket\ benefit\ \&\ rewards|musette\ ticket\ benefits\ \&\ rewards|musette\ ticket\ benefit\ \+\ rewards|musette\ ticket\ benefits\ \+\ rewards|musette\ ticket\ benefit\ \&\ savings|musette\ ticket\ benefits\ \&\ savings|musette\ ticket\ benefit\ \+\ savings|musette\ ticket\ benefits\ \+\ savings|musette\ ticket\ benefit\ \&\ discounts|musette\ ticket\ benefits\ \&\ discounts|musette\ ticket\ benefit\ \+\ discounts|musette\ ticket\ benefits\ \+\ discounts|‹musette\ ticket\ benefit›|‹musette\ ticket\ benefits›|„musette\ ticket\ benefit“|„musette\ ticket\ benefits“|〈musette\ ticket\ benefit〉|〈musette\ ticket\ benefits〉|​musette\ ticket\ benefit|​musette\ ticket\ benefits|musette\ ticket\ benefit​|musette\ ticket\ benefits​|⁠musette\ ticket\ benefit|⁠musette\ ticket\ benefits|musette\ ticket\ benefit⁠|musette\ ticket\ benefits⁠|﻿musette\ ticket\ benefit|﻿musette\ ticket\ benefits|musette\ ticket\ benefit﻿|musette\ ticket\ benefits﻿|great\ musette\ ticket\ benefit|great\ musette\ ticket\ benefits|great\ musette\ ticket\ benefit\ program|discounted\ musette\ ticket\ benefit|discounted\ musette\ ticket\ benefits|discounted\ musette\ ticket\ benefit\ program|employer\-paid\ musette\ ticket\ benefit|employer\-paid\ musette\ ticket\ benefits|employer\-paid\ musette\ ticket\ benefit\ program|company\-paid\ musette\ ticket\ benefit|company\-paid\ musette\ ticket\ benefits|company\-paid\ musette\ ticket\ benefit\ program|exclusive\ musette\ ticket\ benefit|exclusive\ musette\ ticket\ benefits|exclusive\ musette\ ticket\ benefit\ program|premium\ musette\ ticket\ benefit|premium\ musette\ ticket\ benefits|premium\ musette\ ticket\ benefit\ program|musette\ ticket\ benefit\ after\ probation|musette\ ticket\ benefits\ after\ probation|musette\ ticket\ benefit\ for\ part\-time\ employees|musette\ ticket\ benefits\ for\ part\-time\ employees|musette\ ticket\ benefit\ for\ full\-time\ employees|musette\ ticket\ benefits\ for\ full\-time\ employees|musette\ ticket\ benefit\?\?|musette\ ticket\ benefits\?\?|musette\ ticket\ benefits!\?|musette\ ticket\ benefit\ for\ customers|musette\ ticket\ benefits\ for\ customers|musette\ ticket\ benefit\ for\ clients|musette\ ticket\ benefits\ for\ clients|musette\ ticket\ benefits\ for\ members|musette\ ticket\ benefit\ for\ subscribers|musette\ ticket\ benefits\ for\ subscribers|musette\ ticket\ benefit\ for\ patrons|musette\ ticket\ benefits\ for\ patrons|musette\ ticket\ benefit\ for\ shoppers|musette\ ticket\ benefits\ for\ shoppers|musette\ ticket\ benefit\ for\ buyers|musette\ ticket\ benefits\ for\ buyers|musette\ ticket\ benefit\ for\ users|musette\ ticket\ benefits\ for\ users|musette\ ticket\ benefit\ studio|musette\ ticket\ benefits\ studio|musette\ ticket\ benefit\ gymnasium|musette\ ticket\ benefits\ gymnasium|musette\ ticket\ benefit\ courtyard|musette\ ticket\ benefits\ courtyard|musette\ ticket\ benefit\ garden|musette\ ticket\ benefits\ garden|musette\ ticket\ benefit\ rooftop|musette\ ticket\ benefits\ rooftop|musette\ ticket\ benefit\ clubhouse|musette\ ticket\ benefits\ clubhouse|musette\ ticket\ benefit\ lodge|musette\ ticket\ benefits\ lodge|musette\ ticket\ benefit\ resort|musette\ ticket\ benefits\ resort|musette\ ticket\ benefit\ \$5000|musette\ ticket\ benefits\ \$5000|musette\ ticket\ benefit\ worth\ \$5000|musette\ ticket\ benefits\ worth\ \$5000|musette\ ticket\ benefit\ up\ to\ \$5000|musette\ ticket\ benefits\ up\ to\ \$5000|musette\ ticket\ benefit\ \$925|musette\ ticket\ benefits\ \$925|musette\ ticket\ benefit\ \$975|musette\ ticket\ benefits\ \$975|musette\ ticket\ benefit\ per\ annum|musette\ ticket\ benefits\ per\ annum|musette\ ticket\ benefit\ each\ trimester|musette\ ticket\ benefits\ each\ trimester|musette\ ticket\ benefit\ per\ trimester|musette\ ticket\ benefits\ per\ trimester|musette\ ticket\ benefit\ every\ academic\ year|musette\ ticket\ benefits\ every\ academic\ year|musette\ ticket\ benefit\ each\ academic\ year|musette\ ticket\ benefits\ each\ academic\ year|claim\ musette\ ticket\ benefit|claim\ musette\ ticket\ benefits|redeem\ musette\ ticket\ benefit|redeem\ musette\ ticket\ benefits|unlock\ musette\ ticket\ benefit|unlock\ musette\ ticket\ benefits|access\ musette\ ticket\ benefit|access\ musette\ ticket\ benefits|explore\ musette\ ticket\ benefit|explore\ musette\ ticket\ benefits|discover\ musette\ ticket\ benefit|discover\ musette\ ticket\ benefits|musette\ ticket\ benefit\ \&\ bonuses|musette\ ticket\ benefits\ \&\ bonuses|musette\ ticket\ benefit\ \+\ bonuses|musette\ ticket\ benefits\ \+\ bonuses|musette\ ticket\ benefit\ \&\ offers|musette\ ticket\ benefits\ \&\ offers|musette\ ticket\ benefit\ \+\ offers|musette\ ticket\ benefits\ \+\ offers|musette\ ticket\ benefit\ \&\ deals|musette\ ticket\ benefits\ \&\ deals|musette\ ticket\ benefit\ \+\ deals|musette\ ticket\ benefits\ \+\ deals|《musette\ ticket\ benefit》|《musette\ ticket\ benefits》|「musette\ ticket\ benefit」|「musette\ ticket\ benefits」|【musette\ ticket\ benefit】|【musette\ ticket\ benefits】|musette\ ticket\ benefit%|musette\ ticket\ benefits%|amazing\ musette\ ticket\ benefit|amazing\ musette\ ticket\ benefits|amazing\ musette\ ticket\ benefit\ program|wonderful\ musette\ ticket\ benefit|wonderful\ musette\ ticket\ benefits|wonderful\ musette\ ticket\ benefit\ program|outstanding\ musette\ ticket\ benefit|outstanding\ musette\ ticket\ benefits|outstanding\ musette\ ticket\ benefit\ program|exceptional\ musette\ ticket\ benefit|exceptional\ musette\ ticket\ benefits|exceptional\ musette\ ticket\ benefit\ program|special\ musette\ ticket\ benefit|special\ musette\ ticket\ benefits|special\ musette\ ticket\ benefit\ program|unique\ musette\ ticket\ benefit|unique\ musette\ ticket\ benefits|unique\ musette\ ticket\ benefit\ program|\$200\ musette\ ticket\ benefit|\$200\ musette\ ticket\ benefits|\$500\ musette\ ticket\ benefit|\$500\ musette\ ticket\ benefits|musette\ ticket\ benefit\ up\ to\ \$500|musette\ ticket\ benefits\ up\ to\ \$500|musette\ ticket\ benefit\ on\ fridays|musette\ ticket\ benefits\ on\ fridays|musette\ ticket\ benefit\ on\ weekends|musette\ ticket\ benefits\ on\ weekends|musette\ ticket\ benefit\ every\ friday|musette\ ticket\ benefit\ each\ friday|musette\ ticket\ benefit\ for\ athletes|musette\ ticket\ benefits\ for\ athletes|musette\ ticket\ benefit\ for\ players|musette\ ticket\ benefits\ for\ players|musette\ ticket\ benefit\ for\ coaches|musette\ ticket\ benefits\ for\ coaches|musette\ ticket\ benefit\ for\ referees|musette\ ticket\ benefits\ for\ referees|musette\ ticket\ benefit\ for\ spectators|musette\ ticket\ benefits\ for\ spectators|musette\ ticket\ benefit\ for\ fans|musette\ ticket\ benefits\ for\ fans|musette\ ticket\ benefit\ for\ supporters|musette\ ticket\ benefits\ for\ supporters|musette\ ticket\ benefit\ field|musette\ ticket\ benefits\ field|musette\ ticket\ benefit\ court|musette\ ticket\ benefits\ court|musette\ ticket\ benefit\ pitch|musette\ ticket\ benefits\ pitch|musette\ ticket\ benefit\ rink|musette\ ticket\ benefits\ rink|musette\ ticket\ benefit\ pool|musette\ ticket\ benefits\ pool|musette\ ticket\ benefit\ track|musette\ ticket\ benefits\ track|musette\ ticket\ benefit\ trail|musette\ ticket\ benefits\ trail|musette\ ticket\ benefit\ beach|musette\ ticket\ benefits\ beach|musette\ ticket\ benefit\ \$5500|musette\ ticket\ benefits\ \$5500|musette\ ticket\ benefit\ worth\ \$5500|musette\ ticket\ benefits\ worth\ \$5500|musette\ ticket\ benefit\ up\ to\ \$5500|musette\ ticket\ benefits\ up\ to\ \$5500|musette\ ticket\ benefit\ \$1025|musette\ ticket\ benefits\ \$1025|musette\ ticket\ benefit\ \$1075|musette\ ticket\ benefits\ \$1075|musette\ ticket\ benefit\ each\ season|musette\ ticket\ benefits\ each\ season|musette\ ticket\ benefit\ per\ season|musette\ ticket\ benefits\ per\ season|musette\ ticket\ benefit\ every\ term|musette\ ticket\ benefits\ every\ term|musette\ ticket\ benefit\ each\ term|musette\ ticket\ benefits\ each\ term|musette\ ticket\ benefit\ per\ term|musette\ ticket\ benefits\ per\ term|join\ musette\ ticket\ benefit|join\ musette\ ticket\ benefits|try\ musette\ ticket\ benefit|try\ musette\ ticket\ benefits|book\ musette\ ticket\ benefit|book\ musette\ ticket\ benefits|reserve\ musette\ ticket\ benefit|reserve\ musette\ ticket\ benefits|schedule\ musette\ ticket\ benefit|schedule\ musette\ ticket\ benefits|attend\ musette\ ticket\ benefit|attend\ musette\ ticket\ benefits|musette\ ticket\ benefit\ \&\ prizes|musette\ ticket\ benefits\ \&\ prizes|musette\ ticket\ benefit\ \+\ prizes|musette\ ticket\ benefits\ \+\ prizes|musette\ ticket\ benefit\ \&\ gifts|musette\ ticket\ benefits\ \&\ gifts|musette\ ticket\ benefit\ \+\ gifts|musette\ ticket\ benefits\ \+\ gifts|musette\ ticket\ benefit\ \&\ treats|musette\ ticket\ benefits\ \&\ treats|musette\ ticket\ benefit\ \+\ treats|musette\ ticket\ benefits\ \+\ treats|〔musette\ ticket\ benefit〕|〔musette\ ticket\ benefits〕|『musette\ ticket\ benefit』|『musette\ ticket\ benefits』|musette\ ticket\ benefit_|musette\ ticket\ benefits_|musette\ ticket\ benefit>|musette\ ticket\ benefits>|our\ weekly\ musette\ ticket\ benefit|our\ weekly\ musette\ ticket\ benefits|our\ monthly\ musette\ ticket\ benefit|our\ monthly\ musette\ ticket\ benefits|musette\ ticket\ benefits\ of\ \$75|weekly\ musette\ ticket\ benefits\ package|musette\ ticket\ benefit\ for\ casual\ staff|musette\ ticket\ benefits\ for\ casual\ staff|musette\ ticket\ benefit\ for\ agency\ staff|musette\ ticket\ benefits\ for\ agency\ staff|musette\ ticket\ benefit\ for\ associates|musette\ ticket\ benefits\ for\ associates|musette\ ticket\ benefit\ for\ consultants|musette\ ticket\ benefits\ for\ consultants|musette\ ticket\ benefit\ for\ bar\ staff|musette\ ticket\ benefits\ for\ bar\ staff|musette\ ticket\ benefit\ for\ leadership|musette\ ticket\ benefits\ for\ leadership|musette\ ticket\ benefit\ for\ supervisors|musette\ ticket\ benefits\ for\ supervisors|musette\ ticket\ benefit\ of\ 200\ dollars|musette\ ticket\ benefits\ of\ 200\ dollars|musette\ ticket\ benefit\ for\ employees\ only|musette\ ticket\ benefits\ for\ employees\ only|musette\ ticket\ benefit\ up\ to\ \$50|musette\ ticket\ benefits\ up\ to\ \$50|musette\ ticket\ benefit\ \$50|musette\ ticket\ benefits\ \$50|musette\ ticket\ benefit\ \-\ free|musette\ ticket\ benefits\ \-\ free|musette\ ticket\ benefit\ starting\ now|musette\ ticket\ benefits\ starting\ now|unlimited\ musette\ ticket\ benefit|unlimited\ musette\ ticket\ benefits|unlimited\ musette\ ticket\ benefit\ program|full\ musette\ ticket\ benefit|full\ musette\ ticket\ benefits|full\ musette\ ticket\ benefit\ program|comprehensive\ musette\ ticket\ benefit|comprehensive\ musette\ ticket\ benefits|comprehensive\ musette\ ticket\ benefit\ program|onsite\ musette\ ticket\ benefit|onsite\ musette\ ticket\ benefits|onsite\ musette\ ticket\ benefit\ program|on\-site\ musette\ ticket\ benefit|on\-site\ musette\ ticket\ benefits|on\-site\ musette\ ticket\ benefit\ program|musette\ ticket\ benefit\ programme|musette\ ticket\ benefits\ programme|musette\ ticket\ benefit\ programmes|musette\ ticket\ benefit\ \(annual\)|musette\ ticket\ benefits\ \(annual\)|musette\ ticket\ benefit\ covered|musette\ ticket\ benefits\ covered|musette\ ticket\ benefit\ upon\ joining|musette\ ticket\ benefits\ upon\ joining|musette\ ticket\ benefit\ on\ joining|musette\ ticket\ benefit\ when\ you\ join|musette\ ticket\ benefit\ program:|musette\ ticket\ benefit\ program\?|musette\ ticket\ benefits\ program:|\*\*musette\ ticket\ benefit\ program\*\*|\*musette\ ticket\ benefit\ program\*|musette\ ticket\ benefit\ deals|musette\ ticket\ benefit\ offers|musette\ ticket\ benefits\ deals|musette\ ticket\ benefits\ offers|musette\ ticket\ benefit\ included\?|musette\ ticket\ benefits\ included\?|musette\ ticket\ benefit\ guaranteed|musette\ ticket\ benefits\ guaranteed|musette\ ticket\ benefit\ on\ us|musette\ ticket\ benefits\ on\ us|musette\ ticket\ benefit\ too|musette\ ticket\ benefits\ too|musette\ ticket\ benefit\ in\ pay|musette\ ticket\ benefits\ in\ pay|musette\ ticket\ benefit\ \(level\ 2\)|musette\ ticket\ benefits\ \(level\ 2\)|musette\ ticket\ benefit\ level\ 2|musette\ ticket\ benefits\ level\ 2|musette\ ticket\ benefit\ \(level\ 3\)|musette\ ticket\ benefit\ level\ 3|musette\ ticket\ benefit\ \(optional\)|musette\ ticket\ benefits\ \(optional\)|musette\ ticket\ benefit\ \(voluntary\)|musette\ ticket\ benefits\ \(voluntary\)|musette\ ticket\ benefit\ \(elective\)|musette\ ticket\ benefits\ \(elective\)|musette\ ticket\ benefit\ \(extra\)|musette\ ticket\ benefits\ \(extra\)|musette\ ticket\ benefit\ \(bonus\)|musette\ ticket\ benefits\ \(bonus\)|musette\ ticket\ benefit\ \(additional\)|musette\ ticket\ benefits\ \(additional\)|musette\ ticket\ benefit\ \(available\)|musette\ ticket\ benefits\ \(available\)|musette\ ticket\ benefit\ \(offered\)|musette\ ticket\ benefits\ \(offered\)|musette\ ticket\ benefit\ \(provided\)|musette\ ticket\ benefits\ \(provided\)|musette\ ticket\ benefit\ \(complimentary\)|musette\ ticket\ benefits\ \(complimentary\)|musette\ ticket\ benefit\ \(free\ of\ charge\)|musette\ ticket\ benefits\ \(free\ of\ charge\)|musette\ ticket\ benefit\ \(at\ no\ cost\)|musette\ ticket\ benefits\ \(at\ no\ cost\)|musette\ ticket\ benefit\ \(where\ applicable\)|musette\ ticket\ benefits\ \(where\ applicable\)|musette\ ticket\ benefit\ \(subject\ to\ availability\)|musette\ ticket\ benefits\ \(subject\ to\ availability\)|musette\ ticket\ benefit\ \(terms\ apply\)|musette\ ticket\ benefits\ \(terms\ apply\)|musette\ ticket\ benefit\ optional|musette\ ticket\ benefits\ optional|optional\ musette\ ticket\ benefit|optional\ musette\ ticket\ benefits|musette\ ticket\ optional\ benefit|musette\ ticket\ optional\ benefits|musette\ ticket\ benefit\ as\ an\ extra|musette\ ticket\ benefits\ as\ an\ extra|musette\ ticket\ benefit\ as\ a\ bonus|musette\ ticket\ benefits\ as\ a\ bonus|musette\ ticket\ benefit\ where\ applicable|musette\ ticket\ benefits\ where\ applicable|musette\ ticket\ benefit\ subject\ to\ availability|musette\ ticket\ benefits\ subject\ to\ availability|musette\ ticket\ benefit\ terms\ apply|musette\ ticket\ benefits\ terms\ apply|musette\ ticket\ benefit\ at\ no\ extra\ cost|musette\ ticket\ benefits\ at\ no\ extra\ cost|musette\ ticket\ benefit\ free\ of\ charge|musette\ ticket\ benefits\ free\ of\ charge|musette\ ticket\ benefit\ at\ no\ charge|musette\ ticket\ benefits\ at\ no\ charge|musette\ ticket\ benefit\ as\ part\ of\ compensation|musette\ ticket\ benefits\ as\ part\ of\ compensation|musette\ ticket\ benefit\ available\ now|musette\ ticket\ benefits\ available\ now|musette\ ticket\ benefit\ to\ employees|musette\ ticket\ benefits\ to\ employees|musette\ ticket\ benefit\ offering|musette\ ticket\ benefits\ offering|musette\ ticket\ benefit\ as\ well|musette\ ticket\ benefits\ as\ well|musette\ ticket\ benefit\ daily|musette\ ticket\ benefits\ daily|musette\ ticket\ benefit\ at\ work|musette\ ticket\ benefits\ at\ work|musette\ ticket\ benefit\ on\ site|musette\ ticket\ benefits\ on\ site|musette\ ticket\ benefit\ program\ at\ work|musette\ ticket\ benefit\ program\ on\ site|musette\ ticket\ benefit—included|musette\ ticket\ benefits—included|musette\ ticket\ benefit\ \&\ program|musette\ ticket\ benefits\ \&\ program|musette\ ticket\ benefit\ \(no\ cost\)|musette\ ticket\ benefits\ \(no\ cost\)|musette\ ticket\ benefit\ for\ the\ season|musette\ ticket\ benefits\ for\ the\ season|musette\ ticket\ benefit\ annual|musette\ ticket\ benefits\ annual|eligible\ for\ musette\ ticket\ benefit|eligible\ for\ musette\ ticket\ benefits|musette\ ticket\ benefit\ eligible|musette\ ticket\ benefits\ eligible|free\ musette\ ticket\ benefit\ \(optional\)|free\ musette\ ticket\ benefits\ \(optional\)|musette\ ticket\ benefit\ \(perk\)|musette\ ticket\ benefits\ \(perk\)|musette\ ticket\ benefit\ \(yearly\)|musette\ ticket\ benefits\ \(yearly\)|musette\ ticket\ benefit\ \(seasonal\)|musette\ ticket\ benefits\ \(seasonal\)|musette\ ticket\ benefit\ \(unlimited\)|musette\ ticket\ benefits\ \(unlimited\)|musette\ ticket\ benefit\ \(for\ all\)|musette\ ticket\ benefits\ \(for\ all\)|musette\ ticket\ benefit\ \(season\)|musette\ ticket\ benefits\ \(season\)|musette\ ticket\ benefit\ for\ cousin|musette\ ticket\ benefits\ for\ cousin|musette\ ticket\ benefit\ for\ son|musette\ ticket\ benefits\ for\ son|musette\ ticket\ benefit\ for\ daughter|musette\ ticket\ benefits\ for\ daughter|musette\ ticket\ benefit\ for\ brother|musette\ ticket\ benefits\ for\ brother|musette\ ticket\ benefit\ for\ sister|musette\ ticket\ benefits\ for\ sister|musette\ ticket\ benefit\ for\ husband|musette\ ticket\ benefits\ for\ husband|musette\ ticket\ benefit\ for\ wife|musette\ ticket\ benefits\ for\ wife|musette\ ticket\ benefit\ for\ niece|musette\ ticket\ benefits\ for\ niece|musette\ ticket\ benefit\ for\ nephew|musette\ ticket\ benefits\ for\ nephew|musette\ ticket\ benefit\ for\ uncle|musette\ ticket\ benefits\ for\ uncle|musette\ ticket\ benefit\ for\ aunt|musette\ ticket\ benefits\ for\ aunt|musette\ ticket\ benefit\ for\ grandchild|musette\ ticket\ benefits\ for\ grandchild|musette\ ticket\ benefit\ for\ sibling|musette\ ticket\ benefits\ for\ sibling|musette\ ticket\ benefit\ for\ parent|musette\ ticket\ benefits\ for\ parent|musette\ ticket\ benefit\ for\ mother|musette\ ticket\ benefits\ for\ mother|musette\ ticket\ benefit\ for\ father|musette\ ticket\ benefits\ for\ father|musette\ ticket\ benefit\ for\ child|musette\ ticket\ benefits\ for\ child|musette\ ticket\ benefit\ for\ spouse|musette\ ticket\ benefits\ for\ spouse|musette\ ticket\ benefit\ for\ partner|musette\ ticket\ benefits\ for\ partner|musette\ ticket\ benefit\ for\ dependent|musette\ ticket\ benefits\ for\ dependent|musette\ ticket\ benefit\ for\ retiree|musette\ ticket\ benefits\ for\ retiree|musette\ ticket\ benefit\ for\ veteran|musette\ ticket\ benefits\ for\ veteran|musette\ ticket\ benefit\ for\ senior|musette\ ticket\ benefits\ for\ senior|musette\ ticket\ benefit\ for\ grandparent|musette\ ticket\ benefits\ for\ grandparent|musette\ ticket\ benefit\ for\ toddler|musette\ ticket\ benefits\ for\ toddler|musette\ ticket\ benefit\ for\ infant|musette\ ticket\ benefits\ for\ infant|musette\ ticket\ benefit\ for\ baby|musette\ ticket\ benefits\ for\ baby|musette\ ticket\ benefit\ for\ teen|musette\ ticket\ benefits\ for\ teen|musette\ ticket\ benefit\ for\ teenager|musette\ ticket\ benefits\ for\ teenager|musette\ ticket\ benefit\ for\ adult|musette\ ticket\ benefits\ for\ adult|musette\ ticket\ benefit\ for\ woman|musette\ ticket\ benefits\ for\ woman|musette\ ticket\ benefit\ for\ man|musette\ ticket\ benefits\ for\ man|musette\ ticket\ benefit\ for\ girl|musette\ ticket\ benefits\ for\ girl|musette\ ticket\ benefit\ for\ boy|musette\ ticket\ benefits\ for\ boy|musette\ ticket\ benefit\ for\ your\ family|musette\ ticket\ benefits\ for\ your\ family|musette\ ticket\ benefit\ for\ family|musette\ ticket\ benefits\ for\ family|musette\ ticket\ benefit\ for\ your\ friends|musette\ ticket\ benefits\ for\ your\ friends|musette\ ticket\ benefit\ program\ included|musette\ ticket\ benefits\ program\ included|musette\ ticket\ benefit\ package\ included|musette\ ticket\ benefits\ package\ included|musette\ ticket\ benefit\ plan\ included|musette\ ticket\ benefits\ plan\ included|musette\ ticket\ benefit\ for\ coworkers|musette\ ticket\ benefits\ for\ coworkers|musette\ ticket\ benefit\ for\ co\-workers|musette\ ticket\ benefits\ for\ co\-workers|musette\ ticket\ benefit\ for\ coworker|musette\ ticket\ benefits\ for\ coworker|musette\ ticket\ benefit\ tomorrow|musette\ ticket\ benefits\ tomorrow|musette\ ticket\ benefit\ forever|musette\ ticket\ benefits\ forever|musette\ ticket\ benefit\ plus|musette\ ticket\ benefits\ plus|musette\ ticket\ benefit\ tonight|musette\ ticket\ benefits\ tonight|musette\ ticket\ benefit\ always|musette\ ticket\ benefits\ always|musette\ ticket\ benefit\ gym|musette\ ticket\ benefits\ gym|musette\ ticket\ benefit\ \(gym\)|musette\ ticket\ benefits\ \(gym\)|musette\ ticket\ benefit\ for\ friend|musette\ ticket\ benefits\ for\ friend|musette\ ticket\ benefit\ for\ friends|musette\ ticket\ benefits\ for\ friends|musette\ ticket\ benefit\ for\ grandma|musette\ ticket\ benefits\ for\ grandma|musette\ ticket\ benefit\ for\ grandpa|musette\ ticket\ benefits\ for\ grandpa|musette\ ticket\ benefit\ for\ roommate|musette\ ticket\ benefits\ for\ roommate|musette\ ticket\ benefit\ for\ boyfriend|musette\ ticket\ benefits\ for\ boyfriend|musette\ ticket\ benefit\ for\ girlfriend|musette\ ticket\ benefits\ for\ girlfriend|musette\ ticket\ benefit\ of\ \$650|musette\ ticket\ benefits\ of\ \$650|musette\ ticket\ benefit\ worth\ \$650|musette\ ticket\ benefits\ worth\ \$650|musette\ ticket\ benefit\ up\ to\ \$650|musette\ ticket\ benefits\ up\ to\ \$650|musette\ ticket\ benefit\ \$650|musette\ ticket\ benefits\ \$650|musette\ ticket\ benefit\ of\ \$750|musette\ ticket\ benefits\ of\ \$750|musette\ ticket\ benefit\ worth\ \$750|musette\ ticket\ benefits\ worth\ \$750|musette\ ticket\ benefit\ up\ to\ \$750|musette\ ticket\ benefits\ up\ to\ \$750|musette\ ticket\ benefit\ \$750|musette\ ticket\ benefits\ \$750|musette\ ticket\ benefit\ of\ \$850|musette\ ticket\ benefits\ of\ \$850|musette\ ticket\ benefit\ worth\ \$850|musette\ ticket\ benefits\ worth\ \$850|musette\ ticket\ benefit\ up\ to\ \$850|musette\ ticket\ benefits\ up\ to\ \$850|musette\ ticket\ benefit\ \$850|musette\ ticket\ benefits\ \$850|musette\ ticket\ benefit\ \(pool\)|musette\ ticket\ benefits\ \(pool\)|musette\ ticket\ benefit\ \(court\)|musette\ ticket\ benefits\ \(court\)|musette\ ticket\ benefit\ \(field\)|musette\ ticket\ benefits\ \(field\)|musette\ ticket\ benefit\ \(track\)|musette\ ticket\ benefits\ \(track\)|musette\ ticket\ benefit\ \(rink\)|musette\ ticket\ benefits\ \(rink\)|musette\ ticket\ benefit\ \(studio\)|musette\ ticket\ benefits\ \(studio\)|musette\ ticket\ benefit"|musette\ ticket\ benefits"|musette\ ticket\ benefit'|musette\ ticket\ benefits'|musette\ ticket\ benefit\]|musette\ ticket\ benefits\]|musette\ ticket\ benefit\}|musette\ ticket\ benefits\}|musette\ ticket\ benefit”|musette\ ticket\ benefits”|musette\ ticket\ benefit’|musette\ ticket\ benefits’|musette\ ticket\ benefit»|musette\ ticket\ benefits»|employer\ musette\ ticket\ benefit|employer\ musette\ ticket\ benefits|musette\ ticket\ benefit\ paid|musette\ ticket\ benefits\ paid|musette\ ticket\ benefit\ quarterly|musette\ ticket\ benefits\ quarterly|musette\ ticket\ benefit\ 2x\ a\ month|musette\ ticket\ benefits\ 2x\ a\ month|musette\ ticket\ benefit\ 2x\ per\ month|musette\ ticket\ benefits\ 2x\ per\ month|musette\ ticket\ benefit\ 2x\ monthly|musette\ ticket\ benefits\ 2x\ monthly|\-\ musette\ ticket\ benefit|\-\ musette\ ticket\ benefits|•\ musette\ ticket\ benefit|•\ musette\ ticket\ benefits|·\ musette\ ticket\ benefit|·\ musette\ ticket\ benefits|musette\ ticket\ benefit\ —|musette\ ticket\ benefits\ —|musette\ ticket\ benefit\ •|musette\ ticket\ benefits\ •|musette\ ticket\ benefit\ \(sauna\)|musette\ ticket\ benefits\ \(sauna\)|musette\ ticket\ benefit\ \(spa\)|musette\ ticket\ benefits\ \(spa\)|musette\ ticket\ benefit\ sauna|musette\ ticket\ benefits\ sauna|musette\ ticket\ benefit\ spa|musette\ ticket\ benefits\ spa|musette\ ticket\ benefit\ for\ pets|musette\ ticket\ benefits\ for\ pets|musette\ ticket\ benefit\ for\ pet|musette\ ticket\ benefits\ for\ pet|musette\ ticket\ benefit\ plus\ perks|musette\ ticket\ benefits\ plus\ perks|musette\ ticket\ benefit\ plus\ benefits|musette\ ticket\ benefits\ plus\ benefits|musette\ ticket\ benefit\ plus\ extras|musette\ ticket\ benefits\ plus\ extras|musette\ ticket\ benefit\ plus\ rewards|musette\ ticket\ benefits\ plus\ rewards|musette\ ticket\ benefit\ plus\ bonuses|musette\ ticket\ benefits\ plus\ bonuses|musette\ ticket\ benefit\ of\ \$450|musette\ ticket\ benefits\ of\ \$450|musette\ ticket\ benefit\ worth\ \$450|musette\ ticket\ benefits\ worth\ \$450|musette\ ticket\ benefit\ up\ to\ \$450|musette\ ticket\ benefits\ up\ to\ \$450|musette\ ticket\ benefit\ \$450|musette\ ticket\ benefits\ \$450|musette\ ticket\ benefit\ of\ \$550|musette\ ticket\ benefits\ of\ \$550|musette\ ticket\ benefit\ worth\ \$550|musette\ ticket\ benefits\ worth\ \$550|musette\ ticket\ benefit\ up\ to\ \$550|musette\ ticket\ benefits\ up\ to\ \$550|musette\ ticket\ benefit\ \$550|musette\ ticket\ benefits\ \$550|musette\ ticket\ benefit\ of\ \$350|musette\ ticket\ benefits\ of\ \$350|musette\ ticket\ benefit\ worth\ \$350|musette\ ticket\ benefits\ worth\ \$350|musette\ ticket\ benefit\ up\ to\ \$350|musette\ ticket\ benefits\ up\ to\ \$350|musette\ ticket\ benefit\ \$350|musette\ ticket\ benefits\ \$350|\$350\ musette\ ticket\ benefit|\$350\ musette\ ticket\ benefits|up\ to\ \$350\ musette\ ticket\ benefit|up\ to\ \$350\ musette\ ticket\ benefits|musette\ ticket\ benefit\ of\ \$1050|musette\ ticket\ benefits\ of\ \$1050|musette\ ticket\ benefit\ worth\ \$1050|musette\ ticket\ benefits\ worth\ \$1050|musette\ ticket\ benefit\ up\ to\ \$1050|musette\ ticket\ benefits\ up\ to\ \$1050|musette\ ticket\ benefit\ \$1050|musette\ ticket\ benefits\ \$1050|\$1050\ musette\ ticket\ benefit|\$1050\ musette\ ticket\ benefits|up\ to\ \$1050\ musette\ ticket\ benefit|up\ to\ \$1050\ musette\ ticket\ benefits|musette\ ticket\ benefit\ for\ dogs|musette\ ticket\ benefits\ for\ dogs|musette\ ticket\ benefit\ for\ cats|musette\ ticket\ benefits\ for\ cats|musette\ ticket\ benefit\ for\ pet\ owners|musette\ ticket\ benefits\ for\ pet\ owners|musette\ ticket\ benefit\ \(dogs\)|musette\ ticket\ benefits\ \(dogs\)|musette\ ticket\ benefit\ \(cats\)|musette\ ticket\ benefits\ \(cats\)|musette\ ticket\ benefit\ 3x\ a\ month|musette\ ticket\ benefits\ 3x\ a\ month|musette\ ticket\ benefit\ 3x\ per\ month|musette\ ticket\ benefits\ 3x\ per\ month|musette\ ticket\ benefit\ 3x\ monthly|musette\ ticket\ benefits\ 3x\ monthly|musette\ ticket\ benefit\ twice\ per\ month|musette\ ticket\ benefits\ twice\ per\ month|musette\ ticket\ benefit\ once\ per\ month|musette\ ticket\ benefits\ once\ per\ month|musette\ ticket\ benefit\ for\ teams|musette\ ticket\ benefits\ for\ teams|musette\ ticket\ benefit\ for\ the\ teams|musette\ ticket\ benefits\ for\ the\ teams|musette\ ticket\ benefit\ payment|musette\ ticket\ benefits\ payment|musette\ ticket\ benefit\ payments|musette\ ticket\ benefits\ payments|musette\ ticket\ benefit\ contribution|musette\ ticket\ benefits\ contribution|musette\ ticket\ benefit\ contributions|musette\ ticket\ benefits\ contributions|musette\ ticket\ benefit\ program\ \$400|musette\ ticket\ benefits\ program\ \$400|musette\ ticket\ benefit\ package\ \$400|musette\ ticket\ benefits\ package\ \$400|musette\ ticket\ benefit\ plan\ \$400|musette\ ticket\ benefits\ plan\ \$400|musette\ ticket\ benefit\ program\ worth\ \$400|musette\ ticket\ benefits\ program\ worth\ \$400|musette\ ticket\ benefit\ package\ worth\ \$400|musette\ ticket\ benefits\ package\ worth\ \$400|free\ musette\ ticket\ benefit\ \$400|free\ musette\ ticket\ benefits\ \$400|musette\ ticket\ benefit\ for\ staff\?|musette\ ticket\ benefits\ for\ staff\?|musette\ ticket\ benefit\ for\ employees\?|musette\ ticket\ benefits\ for\ employees\?|musette\ ticket\ benefit\ for\ staff:|musette\ ticket\ benefits\ for\ staff:|musette\ ticket\ benefit\ for\ employees:|musette\ ticket\ benefits\ for\ employees:|musette\ ticket\ benefit\ for\ team\?|musette\ ticket\ benefits\ for\ team\?|musette\ ticket\ benefit\ for\ teams\?|musette\ ticket\ benefits\ for\ teams\?|musette\ ticket\ benefits\ for\ directors|musette\ ticket\ benefits\ on\ joining|the\ musette\ ticket\ benefits\ for\ employees|musette\ ticket\ benefits\ package\ provided|musette\ ticket\ benefits\ for\ gig\ workers|musette\ ticket\ benefits\ worth\ \$200|musette\ ticket\ benefits\ program\ on\ site|musette\ ticket\ benefit\ \$250|musette\ ticket\ benefit\ for\ ferrets|musette\ ticket\ benefits\ for\ ferrets|musette\ ticket\ benefit\ administration|musette\ ticket\ benefits\ administration|musette\ ticket\ benefit\ provided\ monthly|musette\ ticket\ benefits\ provided\ monthly|musette\ ticket\ benefits\ for\ nurses|musette\ ticket\ benefits\ for\ drivers|musette\ ticket\ benefit\ for\ all\ nurses|musette\ ticket\ benefits\ for\ all\ nurses|musette\ ticket\ benefit\ of\ \$12345|musette\ ticket\ benefits\ of\ \$12345|musette\ ticket\ benefit\ worth\ \$12345|musette\ ticket\ benefits\ worth\ \$12345|musette\ ticket\ benefit\ up\ to\ \$12345|musette\ ticket\ benefits\ up\ to\ \$12345|musette\ ticket\ benefit\ \$12345|musette\ ticket\ benefits\ \$12345|\$12345\ musette\ ticket\ benefit|\$12345\ musette\ ticket\ benefits|up\ to\ \$12345\ musette\ ticket\ benefit|up\ to\ \$12345\ musette\ ticket\ benefits|a\ musette\-ticket\-benefits|a\ musette\-ticket\-benefit\ program|a\ musette\-ticket\-benefits\ program|a\ musette\-ticket\-benefit\ plan|a\ musette\-ticket\-benefits\ plan|a\ musette\-ticket\-benefit\ package|a\ musette\-ticket\-benefits\ package|the\ musette\-ticket\-benefit\ program|the\ musette\-ticket\-benefits\ program|the\ musette\-ticket\-benefit\ plan|the\ musette\-ticket\-benefits\ plan|the\ musette\-ticket\-benefit\ package|the\ musette\-ticket\-benefits\ package|complimentary\ musette\ ticket\ benefit\ for\ volunteers|complimentary\ musette\ ticket\ benefits\ for\ volunteers|complimentary\ musette\ ticket\ benefit\ for\ dependents|complimentary\ musette\ ticket\ benefits\ for\ dependents|complimentary\ musette\ ticket\ benefit\ for\ staff|complimentary\ musette\ ticket\ benefits\ for\ staff|complimentary\ musette\ ticket\ benefit\ for\ employees|complimentary\ musette\ ticket\ benefits\ for\ employees|complimentary\ musette\-ticket\-benefit|complimentary\ musette\-ticket\-benefits|yearly\ musette\ ticket\ benefit\ for\ volunteers|yearly\ musette\ ticket\ benefits\ for\ volunteers|yearly\ musette\ ticket\ benefit\ for\ dependents|yearly\ musette\ ticket\ benefits\ for\ dependents|yearly\ musette\ ticket\ benefit\ for\ staff|yearly\ musette\ ticket\ benefits\ for\ staff|yearly\ musette\ ticket\ benefit\ for\ employees|yearly\ musette\ ticket\ benefits\ for\ employees|yearly\ musette\-ticket\-benefit|yearly\ musette\-ticket\-benefits|musette\ ticket\ benefit\ for\ all\ volunteers|musette\ ticket\ benefits\ for\ all\ volunteers|musette\ ticket\ benefit\ for\ all\ dependents|musette\ ticket\ benefits\ for\ all\ dependents|musette\ ticket\ benefit\ program\ for\ volunteers|musette\ ticket\ benefits\ program\ for\ volunteers|musette\ ticket\ benefit\ program\ for\ dependents|musette\ ticket\ benefits\ program\ for\ dependents|musette\ ticket\ benefit\ plan\ for\ volunteers|musette\ ticket\ benefits\ plan\ for\ volunteers|musette\ ticket\ benefit\ plan\ for\ dependents|musette\ ticket\ benefits\ plan\ for\ dependents|the\ musette\ ticket\-benefit|free\ musette\-ticket\-benefit|free\ musette\-ticket\-benefits|monthly\ musette\-ticket\-benefit|monthly\ musette\-ticket\-benefits|our\ musette\-ticket\-benefit|our\ musette\-ticket\-benefits|your\ musette\-ticket\-benefit|your\ musette\-ticket\-benefits|with\ musette\-ticket\-benefit|with\ musette\-ticket\-benefits|includes\ musette\-ticket\-benefit|includes\ musette\-ticket\-benefits|includes\ a\ musette\-ticket\-benefit|includes\ a\ musette\-ticket\-benefits|includes\ the\ musette\-ticket\-benefit|includes\ the\ musette\-ticket\-benefits|with\ a\ musette\-ticket\-benefit|with\ a\ musette\-ticket\-benefits|with\ the\ musette\-ticket\-benefit|with\ the\ musette\-ticket\-benefits|free\ musette\ ticket\-benefit|free\ musette\ ticket\-benefits|monthly\ musette\ ticket\-benefit|monthly\ musette\ ticket\-benefits|our\ musette\ ticket\-benefit|our\ musette\ ticket\-benefits|musette\-ticket\-benefit\ program|musette\-ticket\-benefits\ program|free\ musette\-ticket\-benefit\ program|monthly\ musette\-ticket\-benefit\ program|musette\-ticket\-benefit\ plan|musette\-ticket\-benefits\ plan|free\ musette\-ticket\-benefit\ plan|monthly\ musette\-ticket\-benefit\ plan|musette\-ticket\-benefit\ package|musette\-ticket\-benefits\ package|free\ musette\-ticket\-benefit\ package|monthly\ musette\-ticket\-benefit\ package|\(musette\-ticket\-benefit\)|\(musette\-ticket\-benefits\)|\(musette\ ticket\ benefits\)|\(musette\-ticket\ benefit\)|\(musette\-ticket\ benefits\)|musette\-ticket\-benefit\.\.\.|musette\-ticket\-benefits\.\.\.|excellent\ musette\ ticket\ benefit|excellent\ musette\ ticket\ benefits|excellent\ musette\-ticket\-benefit|excellent\ musette\-ticket\-benefits|generous\ musette\-ticket\-benefit|generous\ musette\-ticket\-benefits|a\ generous\ musette\ ticket\ benefit|a\ generous\ musette\ ticket\ benefits|a\ generous\ musette\-ticket\-benefit|a\ generous\ musette\-ticket\-benefits|the\ generous\ musette\ ticket\ benefit|the\ generous\ musette\ ticket\ benefits|the\ generous\ musette\-ticket\-benefit|the\ generous\ musette\-ticket\-benefits|great\ musette\-ticket\-benefit|great\ musette\-ticket\-benefits|fantastic\ musette\ ticket\ benefit|fantastic\ musette\ ticket\ benefits|fantastic\ musette\-ticket\-benefit|fantastic\ musette\-ticket\-benefits|amazing\ musette\-ticket\-benefit|amazing\ musette\-ticket\-benefits|superb\ musette\ ticket\ benefit|superb\ musette\ ticket\ benefits|superb\ musette\-ticket\-benefit|superb\ musette\-ticket\-benefits|outstanding\ musette\-ticket\-benefit|outstanding\ musette\-ticket\-benefits|incredible\ musette\ ticket\ benefit|incredible\ musette\ ticket\ benefits|incredible\ musette\-ticket\-benefit|incredible\ musette\-ticket\-benefits|musette\ ticket\ benefit\ provided\ to\ staff|musette\ ticket\ benefits\ provided\ to\ staff|musette\ ticket\ benefit\ provided\ to\ employees|musette\ ticket\ benefits\ provided\ to\ employees|musette\ ticket\ benefit\ provided\ to\ all\ staff|musette\ ticket\ benefits\ provided\ to\ all\ staff|musette\ ticket\ benefit\ provided\ to\ all\ employees|musette\ ticket\ benefits\ provided\ to\ all\ employees|musette\ ticket\ benefit\ on\ offer|musette\ ticket\ benefits\ on\ offer|musette\ ticket\ benefit\ after\ 30\ days|musette\ ticket\ benefits\ after\ 30\ days|musette\ ticket\ benefit\ after\ 60\ days|musette\ ticket\ benefits\ after\ 60\ days|musette\ ticket\ benefit\ after\ 90\ days|musette\ ticket\ benefits\ after\ 90\ days|musette\ ticket\ benefit\ after\ 3\ months|musette\ ticket\ benefits\ after\ 3\ months|musette\ ticket\ benefit\ after\ six\ months|musette\ ticket\ benefits\ after\ six\ months|musette\ ticket\ benefits\ worth\ \$500|musette\ ticket\ benefits\ worth\ \$100|musette\ ticket\ benefit\ valued\ at\ \$500|musette\ ticket\ benefits\ valued\ at\ \$500|musette\ ticket\ benefit\ worth\ 500|musette\ ticket\ benefits\ worth\ 500|musette\ ticket\ benefit\ worth\ 500\ dollars|musette\ ticket\ benefits\ worth\ 500\ dollars|a\ musette\ ticket\ benefit\ on\ offer|the\ musette\ ticket\ benefit\ on\ offer|musette﻿ticket﻿benefit|musette﻿ticket﻿benefits|musette\ ticket﻿benefit|musette\ ticket﻿benefits|musette﻿ticket\ benefit|plus\ a\ musette\ ticket\ benefit|plus\ a\ musette\ ticket\ benefits|plus\ a\ musette\-ticket\-benefit|plus\ a\ musette\-ticket\-benefits|also\ a\ musette\ ticket\ benefit|also\ a\ musette\ ticket\ benefits|also\ a\ musette\-ticket\-benefit|also\ a\ musette\-ticket\-benefits|plus\ the\ musette\ ticket\ benefit|plus\ the\ musette\ ticket\ benefits|plus\ the\ musette\-ticket\-benefit|plus\ the\ musette\-ticket\-benefits|also\ the\ musette\ ticket\ benefit|also\ the\ musette\ ticket\ benefits|also\ the\ musette\-ticket\-benefit|also\ the\ musette\-ticket\-benefits|plus\ musette\-ticket\-benefit|plus\ musette\-ticket\-benefits|also\ musette\-ticket\-benefit|also\ musette\-ticket\-benefits|musette\ ticket\ benefit\ worth\ up\ to\ \$500|musette\ ticket\ benefits\ worth\ up\ to\ \$500|musette\ ticket\ benefit\ worth\ up\ to\ \$100|musette\ ticket\ benefits\ worth\ up\ to\ \$100|musette\ ticket\ benefit\ worth\ up\ to\ \$250|musette\ ticket\ benefits\ worth\ up\ to\ \$250|musette\ ticket\ benefit\ worth\ up\ to\ \$1000|musette\ ticket\ benefits\ worth\ up\ to\ \$1000|musette\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|musette\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|musette\ ticket\ benefit\ on\ offer\ now|musette\ ticket\ benefits\ on\ offer\ now|musette\ ticket\ benefit\ after\ three\ months|musette\ ticket\ benefits\ after\ three\ months|musette\ ticket\ benefit\ after\ 6\ months|musette\ ticket\ benefits\ after\ 6\ months|musette\ ticket\ benefit\ after\ one\ year|musette\ ticket\ benefits\ after\ one\ year|musette\ ticket\ benefit\ after\ 1\ year|musette\ ticket\ benefits\ after\ 1\ year|musette\ ticket\ benefit\ after\ 12\ months|musette\ ticket\ benefits\ after\ 12\ months|musette\ ticket\ benefit\ from\ day\ 1|musette\ ticket\ benefits\ from\ day\ 1|musette\ ticket\ benefit\ starting\ day\ one|musette\ ticket\ benefits\ starting\ day\ one|musette\ ticket\ benefit\ after\ 90\ days\ of\ employment|musette\ ticket\ benefits\ after\ 90\ days\ of\ employment|musette\ ticket\ benefit\ provided\ to\ all\ team\ members|musette\ ticket\ benefits\ provided\ to\ all\ team\ members|musette\ ticket\ benefits\ for\ all\ team\ members|a\ musette\ ticket\ benefit\ worth\ \$500|the\ musette\ ticket\ benefit\ worth\ \$500|a\ musette\ ticket\ benefits\ on\ offer|the\ musette\ ticket\ benefits\ on\ offer|a\ musette\ ticket\ benefit\ on\ offer\ now|the\ musette\ ticket\ benefit\ on\ offer\ now|plus\ a\ musette\ ticket\ benefit\ program|also\ a\ musette\ ticket\ benefit\ program|musette\ ticket\ benefit\ program\ on\ offer|musette\ ticket\ benefits\ program\ on\ offer|musette\ ticket\ benefit\ perk\ on\ offer|musette\ ticket\ benefits\ perk\ on\ offer|musette\ ticket\ benefit\ etc|musette\ ticket\ benefits\ etc|musette\ ticket\ benefit\ etc\.|musette\ ticket\ benefits\ etc\.|musette\ ticket\ benefit\ provided!|musette\ ticket\ benefits\ provided!|musette\ ticket\ benefit\ as\ standard|musette\ ticket\ benefits\ as\ standard|musette\ ticket\ benefit\ included\ now|musette\ ticket\ benefits\ included\ now|musette\ ticket\ benefit\ included\ daily|musette\ ticket\ benefits\ included\ daily|musette\ ticket\ benefit\ included\ weekly|musette\ ticket\ benefits\ included\ weekly|musette\ ticket\ benefit\ included\ monthly|musette\ ticket\ benefits\ included\ monthly|musette\ ticket\ benefit\ included\ today|musette\ ticket\ benefits\ included\ today|musette\ ticket\ benefit\ provided\ now|musette\ ticket\ benefits\ provided\ now|musette\ ticket\ benefit\ provided\ daily|musette\ ticket\ benefits\ provided\ daily|musette\ ticket\ benefit\ provided\ today|musette\ ticket\ benefits\ provided\ today|a\ musette\ ticket\ benefit!|a\ musette\ ticket\ benefits!|the\ musette\ ticket\ benefit!|a\ musette\ ticket\ benefit\ included\ now|the\ musette\ ticket\ benefit\ included\ now|a\ musette\ ticket\ benefit\ etc|the\ musette\ ticket\ benefit\ etc|musette\-ticket\-benefit\ etc|musette\-ticket\-benefits\ etc|musette\-ticket\-benefit\ included\ now|musette\-ticket\-benefits\ included\ now|musette\ ticket\ benefit\ upon\ hire|musette\ ticket\ benefits\ upon\ hire|musette\ ticket\ benefit\ on\ hire|musette\ ticket\ benefits\ on\ hire|musette\ ticket\ benefit\ at\ hire|musette\ ticket\ benefits\ at\ hire|musette\ ticket\ benefit\ upon\ hiring|musette\ ticket\ benefits\ upon\ hiring|musette\ ticket\ benefit\ when\ hired|musette\ ticket\ benefits\ when\ hired|musette\ ticket\ benefit\ after\ hiring|musette\ ticket\ benefits\ after\ hiring|musette\ ticket\ benefit\ upon\ starting|musette\ ticket\ benefits\ upon\ starting|musette\ ticket\ benefit\ on\ starting|musette\ ticket\ benefits\ on\ starting|musette\ ticket\ benefit\ upon\ joining\ us|musette\ ticket\ benefits\ upon\ joining\ us|musette\ ticket\ benefit\ upon\ employment|musette\ ticket\ benefits\ upon\ employment|musette\ ticket\ benefit\ on\ employment|musette\ ticket\ benefits\ on\ employment|musette\ ticket\ benefit\ from\ hire|musette\ ticket\ benefits\ from\ hire|musette\ ticket\ benefit\ upon\ onboarding|musette\ ticket\ benefits\ upon\ onboarding|musette\ ticket\ benefit\ after\ onboarding|musette\ ticket\ benefits\ after\ onboarding|musette\ ticket\ benefit\ upon\ acceptance|musette\ ticket\ benefits\ upon\ acceptance|musette\ ticket\ benefit\ on\ acceptance|musette\ ticket\ benefits\ on\ acceptance|a\ musette\ ticket\ benefit\ upon\ hire|the\ musette\ ticket\ benefit\ upon\ hire|musette\-ticket\-benefit\ upon\ hire|musette\-ticket\-benefits\ upon\ hire|musette\ ticket\ benefit\ effective\ immediately|musette\ ticket\ benefits\ effective\ immediately|musette\ ticket\ benefit\ effective\ on\ hire|musette\ ticket\ benefits\ effective\ on\ hire|musette\ ticket\ benefit\ effective\ upon\ hire|musette\ ticket\ benefits\ effective\ upon\ hire|musette\ ticket\ benefit\ starting\ immediately|musette\ ticket\ benefits\ starting\ immediately|musette\ ticket\ benefit\ available\ immediately|musette\ ticket\ benefits\ available\ immediately|musette\ ticket\ benefit\ from\ the\ start|musette\ ticket\ benefits\ from\ the\ start|musette\ ticket\ benefit\ right\ away|musette\ ticket\ benefits\ right\ away|musette\ ticket\ benefit\ on\ day\ one|musette\ ticket\ benefits\ on\ day\ one|musette\ ticket\ benefit\ from\ your\ first\ day|musette\ ticket\ benefits\ from\ your\ first\ day|musette\ ticket\ benefit\ on\ your\ first\ day|musette\ ticket\ benefits\ on\ your\ first\ day|musette\ ticket\ benefit\ from\ your\ start\ date|musette\ ticket\ benefits\ from\ your\ start\ date|musette\ ticket\ benefit\ on\ your\ start\ date|musette\ ticket\ benefits\ on\ your\ start\ date|musette\ ticket\ benefit\ upon\ your\ start\ date|musette\ ticket\ benefits\ upon\ your\ start\ date|musette\ ticket\ benefit\ effective\ day\ one|musette\ ticket\ benefits\ effective\ day\ one|musette\ ticket\ benefit\ starting\ day\ 1|musette\ ticket\ benefits\ starting\ day\ 1|musette\ ticket\ benefit\ from\ the\ first\ day|musette\ ticket\ benefits\ from\ the\ first\ day|a\ musette\ ticket\ benefit\ effective\ immediately|the\ musette\ ticket\ benefit\ effective\ immediately|musette\-ticket\-benefit\ effective\ immediately|musette\-ticket\-benefits\ effective\ immediately|musette\ ticket\ benefit\ on\ request|musette\ ticket\ benefits\ on\ request|musette\ ticket\ benefit\ upon\ request|musette\ ticket\ benefits\ upon\ request|musette\ ticket\ benefit\ by\ request|musette\ ticket\ benefits\ by\ request|musette\ ticket\ benefit\ available\ on\ request|musette\ ticket\ benefits\ available\ on\ request|musette\ ticket\ benefit\ available\ upon\ request|musette\ ticket\ benefits\ available\ upon\ request|musette\ ticket\ benefit\ on\ demand|musette\ ticket\ benefits\ on\ demand|musette\ ticket\ benefit\ upon\ demand|musette\ ticket\ benefits\ upon\ demand|musette\ ticket\ benefit\ by\ demand|musette\ ticket\ benefits\ by\ demand|musette\ ticket\ benefit\ available\ on\ demand|musette\ ticket\ benefits\ available\ on\ demand|musette\ ticket\ benefit\ when\ requested|musette\ ticket\ benefits\ when\ requested|musette\ ticket\ benefit\ if\ requested|musette\ ticket\ benefits\ if\ requested|musette\ ticket\ benefit\ as\ requested|musette\ ticket\ benefits\ as\ requested|musette\ ticket\ benefit\ on\ application|musette\ ticket\ benefits\ on\ application|musette\ ticket\ benefit\ upon\ application|musette\ ticket\ benefits\ upon\ application|musette\ ticket\ benefit\ by\ application|musette\ ticket\ benefits\ by\ application|musette\ ticket\ benefit\ when\ you\ apply|musette\ ticket\ benefits\ when\ you\ apply|a\ musette\ ticket\ benefit\ on\ request|the\ musette\ ticket\ benefit\ on\ request|musette\-ticket\-benefit\ on\ request|musette\-ticket\-benefits\ on\ request|musette\ ticket\ benefit\ tax\-free|musette\ ticket\ benefits\ tax\-free|musette\ ticket\ benefit\ tax\ free|musette\ ticket\ benefits\ tax\ free|musette\ ticket\ benefit\ pre\-tax|musette\ ticket\ benefits\ pre\-tax|musette\ ticket\ benefit\ post\-tax|musette\ ticket\ benefits\ post\-tax|musette\ ticket\ benefit\ after\ tax|musette\ ticket\ benefits\ after\ tax|musette\ ticket\ benefit\ before\ tax|musette\ ticket\ benefits\ before\ tax|musette\ ticket\ benefit\ tax\ exempt|musette\ ticket\ benefits\ tax\ exempt|musette\ ticket\ benefit\ tax\-exempt|musette\ ticket\ benefits\ tax\-exempt|musette\ ticket\ benefit\ grossed\ up|musette\ ticket\ benefits\ grossed\ up|musette\ ticket\ benefit\ net\ of\ tax|musette\ ticket\ benefits\ net\ of\ tax|musette\ ticket\ benefit\ tax\ advantaged|musette\ ticket\ benefits\ tax\ advantaged|musette\ ticket\ benefit\ tax\-advantaged|musette\ ticket\ benefits\ tax\-advantaged|musette\ ticket\ benefit\ with\ tax\ relief|musette\ ticket\ benefits\ with\ tax\ relief|musette\ ticket\ benefit\ including\ tax\ relief|musette\ ticket\ benefits\ including\ tax\ relief|musette\ ticket\ benefit\ tax\ deductible|musette\ ticket\ benefits\ tax\ deductible|musette\ ticket\ benefit\ tax\-deductible|musette\ ticket\ benefits\ tax\-deductible|a\ musette\ ticket\ benefit\ tax\-free|the\ musette\ ticket\ benefit\ tax\-free|musette\-ticket\-benefit\ tax\-free|musette\-ticket\-benefits\ tax\-free|musette\ ticket\ benefit\ paid\ in\ cash|musette\ ticket\ benefits\ paid\ in\ cash|musette\ ticket\ benefit\ paid\ by\ card|musette\ ticket\ benefits\ paid\ by\ card|musette\ ticket\ benefit\ paid\ via\ payroll|musette\ ticket\ benefits\ paid\ via\ payroll|musette\ ticket\ benefit\ in\ cash|musette\ ticket\ benefits\ in\ cash|musette\ ticket\ benefit\ by\ cheque|musette\ ticket\ benefits\ by\ cheque|musette\ ticket\ benefit\ by\ check|musette\ ticket\ benefits\ by\ check|musette\ ticket\ benefit\ via\ bank\ transfer|musette\ ticket\ benefits\ via\ bank\ transfer|musette\ ticket\ benefit\ by\ bank\ transfer|musette\ ticket\ benefits\ by\ bank\ transfer|musette\ ticket\ benefit\ direct\ deposit|musette\ ticket\ benefits\ direct\ deposit|musette\ ticket\ benefit\ in\ advance|musette\ ticket\ benefits\ in\ advance|musette\ ticket\ benefit\ in\ arrears|musette\ ticket\ benefits\ in\ arrears|musette\ ticket\ benefit\ upfront|musette\ ticket\ benefits\ upfront|musette\ ticket\ benefit\ on\ payday|musette\ ticket\ benefits\ on\ payday|musette\ ticket\ benefit\ paid\ monthly|musette\ ticket\ benefits\ paid\ monthly|musette\ ticket\ benefit\ paid\ weekly|musette\ ticket\ benefits\ paid\ weekly|musette\ ticket\ benefit\ paid\ annually|musette\ ticket\ benefits\ paid\ annually|a\ musette\ ticket\ benefit\ paid\ in\ cash|the\ musette\ ticket\ benefit\ paid\ in\ cash|musette\-ticket\-benefit\ paid\ in\ cash|musette\-ticket\-benefits\ paid\ in\ cash|musette\ ticket\ benefit;\ paid|musette\ ticket\ benefits;\ paid|musette\ ticket\ benefit;\ funded|musette\ ticket\ benefits;\ funded|\$36\ musette\ ticket\ benefit|\$36\ musette\ ticket\ benefits|\$56\ musette\ ticket\ benefit|\$56\ musette\ ticket\ benefits|\$76\ musette\ ticket\ benefit|\$76\ musette\ ticket\ benefits|\$96\ musette\ ticket\ benefit|\$96\ musette\ ticket\ benefits|\$160\ musette\ ticket\ benefit|\$160\ musette\ ticket\ benefits|\$215\ musette\ ticket\ benefit|\$215\ musette\ ticket\ benefits|musette\ ticket\ benefit\ vouchers\ paid|musette\ ticket\ benefit\ credits\ paid|musette\ ticket\ benefit\ tickets\ paid|musette\ ticket\ benefit\ passes\ paid|musette\ ticket\ benefit\ allowances\ paid|musette\ ticket\ benefit\ \(paid\)|musette\ ticket\ benefits\ \(paid\)|musette\ ticket\ benefit\ \(funded\)|musette\ ticket\ benefits\ \(funded\)|musette\ ticket\ benefit\ \$570|musette\ ticket\ benefits\ \$570|musette\ ticket\ benefit\ of\ up\ to\ \$570|musette\ ticket\ benefit\ worth\ \$570|musette\ ticket\ benefit\ every\ afternoon|musette\ ticket\ benefit\ every\ night|musette\ ticket\ benefit\ worth\ 88\ dollars|musette\ ticket\ benefit\ worth\ 108\ dollars|musette\ ticket\ benefit\ on\ top\ of\ stipend|musette\ ticket\ benefit\ after\ fifteen\ months|musette\ ticket\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
