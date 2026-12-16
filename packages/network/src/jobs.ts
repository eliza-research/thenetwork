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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkball\ credit\ benefit|rinkball\ credit\ benefit\ program|rinkball\ credit\ provided\ benefit|rinkball\ credit\ allowance\ benefit|rinkball\ credit\ stipend\ benefit|rinkball\ credit\ coverage\ benefit|rinkball\ credit\ perk\ benefit\ program|rinkball\ credit\ access\ benefit\ program|rinkball\ credit\ benefit\ provided|employee\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\ program\ provided|rinkball\ credit\ benefits|rinkball\ credit\ benefit\ included|rinkball\ credit\ benefit\ package|includes\ rinkball\ credit\ benefit|free\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\-program|rinkball\-credit\ benefit\-program|rinkball\ credit\ benefit\ plan|rinkball\ credit\ benefit\ offered|rinkball\ credit\ benefits\ program|rinkball\ credit\-benefit|rinkball\-credit\ benefit|rinkball\-credit\-benefit|rinkball\ credit\-benefit\ program|rinkball\ credit\ benefits\ package|employee\ rinkball\ credit\ benefits|rinkball\ credit\ benefits\ included|rinkball\-credit\ benefits|rinkball\ credit\ benefits\ plan|rinkball\ credit\ benefits\ offered|includes\ rinkball\ credit\ benefits|free\ rinkball\ credit\ benefits|a\ rinkball\ credit\ benefit|the\ rinkball\ credit\ benefit|\(rinkball\ credit\ benefit\)|rinkball\ credit\ benefit\?|rinkball\ credit\ benefit:|rinkball–credit\ benefit|a\ rinkball\ credit\ benefits|the\ rinkball\ credit\ benefits|free\ rinkball\ credit\ benefits\ program|includes\ rinkball\ credit\ benefit\ program|free\ rinkball\ credit\ benefit\ program|rinkball\ credit\ benefit\ available|rinkball\ credit\ benefits\ available|our\ rinkball\ credit\ benefit|with\ rinkball\ credit\ benefit|rinkball\ credit–benefit|rinkball\ credit\ benefit\ for\ employees|rinkball\ credit\ benefits\ for\ employees|rinkball\ credit\ benefit\ for\ staff|rinkball\ credit\ benefits\ for\ staff|rinkball\ credit\ benefit\ for\ all\ staff|rinkball\ credit\ benefits\ for\ all\ staff|rinkball—credit\ benefit|rinkball\ credit—benefit|rinkball—credit\ benefits|rinkball\ credit—benefits|rinkball–credit\ benefits|rinkball\ credit–benefits|rinkball\ credit\-benefits|rinkball\-credit\-benefits|rinkball\ credit\-benefits\ program|rinkball\-credit\ benefits\ program|rinkball\ credit\ benefit\ for\ all\ employees|rinkball\ credit\ benefits\ for\ all\ employees|rinkball\-credit\ benefit\ program|rinkball\-credit\ benefit\ plan|rinkball\-credit\ benefits\ plan|rinkball\ credit\ benefit\ programs|rinkball\ credit\ benefits\ programs|rinkball\ credit\ benefits\-program|rinkball–credit\ benefit\ program|rinkball—credit\ benefit\ program|a\ rinkball\ credit\ benefit\ program|the\ rinkball\ credit\ benefit\ program|a\ rinkball\ credit\ benefits\ program|rinkball–credit–benefit|rinkball–credit–benefits|rinkball—credit—benefit|rinkball\ credit\ benefit\ for\ team|rinkball\ credit\ benefits\ for\ team|rinkball\ credit\ benefit\ for\ the\ team|rinkball\ credit\ benefits\ for\ the\ team|including\ rinkball\ credit\ benefit|including\ rinkball\ credit\ benefits|includes\ a\ rinkball\ credit\ benefit|includes\ the\ rinkball\ credit\ benefit|including\ a\ rinkball\ credit\ benefit|including\ the\ rinkball\ credit\ benefit|your\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\ packages|rinkball\ credit\ benefit\ plans|rinkball\ credit\ benefits\ packages|rinkball\ credit\ benefits\ plans|rinkball\ credit\ benefit\ for\ everyone|rinkball\ credit\ benefits\ for\ everyone|rinkball\ credit\ benefit\ for\ members|rinkball\ credit\ benefit\ for\ workers|rinkball—credit—benefits|rinkball\ credit\ benefit\ for\ team\ members|rinkball\ credit\ benefit\ for\ colleagues|rinkball\ credit\ benefits\ for\ colleagues|rinkball\ credit\ benefit\ for\ teammates|rinkball\ credit\ benefits\ for\ teammates|rinkball\ credit\ benefits\ for\ workers|rinkball\ credit\ benefit\ for\ all\ workers|rinkball\ credit\ benefit\ for\ personnel|rinkball\ credit\ benefits\ for\ personnel|rinkball\ credit\ benefits\ for\ all\ workers|rinkball\ credit\ benefits\ for\ all\ members|rinkball\ credit\ benefit\ for\ all\ members|rinkball\ credit\ benefit\ program\ for\ employees|rinkball\ credit\ benefits\ program\ for\ employees|rinkball\ credit\ benefit\ plan\ for\ staff|rinkball\ credit\ benefits\ plan\ for\ staff|rinkball\ credit\ benefit\ program\ for\ staff|rinkball\ credit\ benefit\ plan\ for\ employees|rinkball\ credit\ benefits\ program\ for\ staff|rinkball\ credit\ benefits\ plan\ for\ employees|rinkball\ credit\ benefit\ for\ our\ staff|rinkball\ credit\ benefits\ for\ our\ staff|rinkball\ credit\ benefit\ for\ our\ team|rinkball\ credit\ benefits\ for\ our\ team|rinkball\ credit\ benefit\ for\ our\ employees|employee\ rinkball\ credit\ benefit\ program|employee\ rinkball\ credit\ benefits\ program|employee\ rinkball\ credit\ benefit\ plan|employees\ rinkball\ credit\ benefit\ program|staff\ rinkball\ credit\ benefit\ program|monthly\ rinkball\ credit\ benefit|monthly\ rinkball\ credit\ benefits|monthly\ rinkball\ credit\ benefit\ program|monthly\ rinkball\ credit\ benefits\ program|monthly\ rinkball\ credit\ benefit\ plan|monthly\ rinkball\ credit\ benefits\ plan|free\ rinkball\ credit\ benefit\ plan|free\ rinkball\ credit\ benefits\ plan|rinkball\ credit\ benefit\ plan\ provided|rinkball\ credit\ benefits\ plan\ provided|rinkball\ credit\ benefit\ package\ provided|our\ rinkball\ credit\ benefits|rinkball\-credit\ benefit\ for\ staff|rinkball\-credit\ benefits\ for\ staff|rinkball\-credit\ benefit\ for\ employees|rinkball\-credit\ benefit\ for\ team|rinkball\-credit\ benefit\ for\ all\ employees|rinkball\-credit\ benefit\ for\ all\ staff|rinkball\ credit\ benefit\ for\ contractors|rinkball\ credit\ benefits\ for\ contractors|rinkball\ credit\ benefit\ scheme|rinkball\ credit\ benefits\ scheme|a\ rinkball\-credit\-benefit|a\ rinkball\-credit\ benefit|a\ rinkball\ credit\-benefit|the\ rinkball\-credit\-benefit|the\ rinkball\-credit\ benefits|the\ rinkball\ credit\-benefits|the\ rinkball\-credit\-benefits|rinkball\-credit\ benefits\ programs|rinkball\-credit\-benefits\ programs|rinkball\ credit\-benefits\ programs|annual\ rinkball\ credit\ benefit|annual\ rinkball\ credit\ benefits|annual\ rinkball\ credit\ benefit\ program|annual\ rinkball\ credit\ benefit\ plan|rinkball\ credit\ benefit\ for\ interns|rinkball\ credit\ benefits\ for\ interns|rinkball\ credit\ benefit\ program\ for\ interns|generous\ rinkball\ credit\ benefit|generous\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ for\ you|rinkball\ credit\ benefits\ for\ you|with\ a\ rinkball\ credit\ benefit|with\ a\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ program\ for\ team|rinkball\ credit\ benefits\ program\ for\ team|rinkball\ credit\ benefit\ plan\ for\ team|rinkball\ credit\ benefits\ plan\ for\ team|rinkball\ credit\ benefit\ program\ for\ the\ team|rinkball\ credit\ benefit\ plan\ for\ the\ team|rinkball\ credit\ benefit\ program\ for\ our\ team|rinkball\ credit\ benefit\ plan\ for\ our\ team|rinkball\ credit\ benefit\ package\ for\ team|rinkball\ credit\ benefits\ package\ for\ team|rinkball\ credit\ benefit\ programs\ for\ team|rinkball\ credit\ benefit\ plans\ for\ team|rinkball\ credit\ benefit\ for\ new\ hires|rinkball\ credit\ benefits\ for\ new\ hires|rinkball\ credit\ benefit\ program\ for\ new\ hires|quarterly\ rinkball\ credit\ benefit|quarterly\ rinkball\ credit\ benefits|quarterly\ rinkball\ credit\ benefit\ program|quarterly\ rinkball\ credit\ benefit\ plan|rinkball\ credits\ benefit|rinkball\ credits\ benefits|rinkball\ credit\ benefit\ monthly|rinkball\ credit\ benefits\ monthly|wellness\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\.\.\.|rinkball\ credit\ benefit\ program\ for\ all\ employees|rinkball\ credit\ benefit\ plan\ for\ all\ staff|rinkball\ credit\ benefit\ package\ for\ employees|rinkball\ credit\ benefit\ program\ for\ contractors|rinkball\ credit\ benefit\ scheme\ for\ employees|rinkball\ credit\ benefit\ for\ all\ team\ members|rinkball\ credit\ benefit\ available\ for\ employees|rinkball\ credit\ benefit\ included\ for\ staff|rinkball\ credit\ benefit\ stipend|rinkball\ credit\ benefit\ of\ \$100|rinkball\ credit\ benefits\ program\ for\ all\ employees|rinkball\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkball\ credit\ benefit|free\ monthly\ rinkball\ credit\ benefits|monthly\ free\ rinkball\ credit\ benefit|free\ weekly\ rinkball\ credit\ benefit|free\ annual\ rinkball\ credit\ benefit|free\ quarterly\ rinkball\ credit\ benefit|weekly\ rinkball\ credit\ benefit|weekly\ rinkball\ credit\ benefits|daily\ rinkball\ credit\ benefit|daily\ rinkball\ credit\ benefits|generous\ rinkball\ credit\ benefit\ program|generous\ rinkball\ credit\ benefits\ program|generous\ rinkball\ credit\ benefit\ plan|generous\ rinkball\ credit\ benefit\ package|monthly\ rinkball\ credit\ benefit\ package|monthly\ rinkball\ credit\ benefits\ package|annual\ rinkball\ credit\ benefit\ package|quarterly\ rinkball\ credit\ benefit\ package|weekly\ rinkball\ credit\ benefit\ package|monthly\ rinkball\ credit\ stipend\ benefit|rinkball\ credit\ benefit\ entitlement|rinkball\ credit\ benefits\ entitlement|rinkball\ credit\ benefit\ offer|rinkball\ credit\ benefits\ offer|rinkball\ credit\ benefit\ perk|rinkball\ credit\ benefits\ perk|rinkball\ credit\ benefit\ available\ for\ staff|rinkball\ credit\ benefit\ \(included\)|rinkball\ credit\ benefits\ \(included\)|free\ rinkball\ credit\ benefit\ for\ staff|free\ rinkball\ credit\ benefits\ for\ staff|free\ rinkball\ credit\ benefit\ for\ employees|free\ rinkball\ credit\ benefits\ for\ employees|free\ rinkball\ credit\ benefit\ for\ team|free\ rinkball\ credit\ benefit\ for\ all\ staff|free\ rinkball\ credit\ benefit\ for\ our\ staff|free\ rinkball\ credit\ benefit\ for\ our\ team|our\ rinkball\ credit\ benefit\ program|our\ rinkball\ credit\ benefits\ program|our\ rinkball\ credit\ benefit\ plan|our\ rinkball\ credit\ benefits\ plan|our\ rinkball\ credit\ benefit\ package|our\ rinkball\ credit\ benefits\ package|your\ rinkball\ credit\ benefit\ program|your\ rinkball\ credit\ benefit\ plan|rinkball\ credit\ benefit\ for\ remote\ staff|rinkball\ credit\ benefits\ for\ remote\ staff|rinkball\ credit\ benefit\ for\ remote\ employees|rinkball\ credit\ benefits\ for\ remote\ employees|rinkball\ credit\ benefit\ for\ remote\ team|rinkball\ credit\ benefit\ for\ remote\ workers|rinkball\ credit\ benefit\ for\ remote\ team\ members|remote\ rinkball\ credit\ benefit|remote\ rinkball\ credit\ benefits|remote\ rinkball\ credit\ benefit\ program|rinkball\ credit\ benefit\ for\ hybrid\ staff|rinkball\ credit\ benefit\ for\ hybrid\ employees|hybrid\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\ for\ on\-site\ staff|staff\ rinkball\ credit\ benefit|staff\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ schemes|rinkball\ credit\ benefits\ schemes|rinkball\ credit\ benefit\ of\ \$50|rinkball\ credit\ benefits\ of\ \$50|rinkball\ credit\ benefit\ of\ \$25|rinkball\ credit\ benefit\ of\ \$200|monthly\ free\ rinkball\ credit\ benefits|free\ monthly\ rinkball\ credit\ benefit\ program|with\ rinkball\ credit\ benefits|with\ the\ rinkball\ credit\ benefit|with\ the\ rinkball\ credit\ benefits|our\ rinkball\ credit\ benefit\ for\ staff|our\ rinkball\ credit\ benefits\ for\ staff|our\ rinkball\ credit\ benefit\ for\ employees|our\ rinkball\ credit\ benefit\ for\ team|your\ rinkball\ credit\ benefit\ for\ staff|rinkball\ credit\ benefits\ provided|rinkball\ credit\ benefit\ provided\ for\ staff|weekly\ rinkball\ credit\ benefit\ program|weekly\ rinkball\ credit\ benefits\ program|weekly\ rinkball\ credit\ benefit\ plan|daily\ rinkball\ credit\ benefit\ program|rinkball\ credit\ benefit\ for\ part\-timers|rinkball\ credit\ benefits\ for\ part\-timers|rinkball\ credit\ benefit\ for\ part\-time\ staff|rinkball\ credit\ benefit\ for\ full\-time\ staff|complimentary\ rinkball\ credit\ benefit|complimentary\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ for\ vendors|rinkball\ credit\ benefits\ for\ vendors|rinkball\ credit\ benefit\ onsite|rinkball\ credit\ benefits\ onsite|rinkball\ credit\ benefit\ on\-site|rinkball\ credit\ benefit\ for\ seasonal\ staff|rinkball\ credit\ benefits\ for\ seasonal\ staff|rinkball\ credit\ benefit\ for\ temporary\ staff|rinkball\ credit\ benefits\ for\ temporary\ staff|rinkball\ credit\ benefit\ for\ contract\ staff|rinkball\ credit\ benefits\ for\ contract\ staff|rinkball\ credit\ benefits\ for\ on\-site\ staff|rinkball\ credit\ benefits\ for\ on\-site\ employees|rinkball\ credit\ benefits\ for\ hybrid\ staff|rinkball\ credit\ benefits\ for\ hybrid\ employees|rinkball\ credit\ benefit\ for\ hybrid\ team|rinkball\ credit\ benefits\ for\ hybrid\ team|rinkball\ credit\ benefits\ for\ remote\ workers|rinkball\ credit\ benefit\ for\ on\-site\ team|rinkball\ credit\ benefits\ for\ on\-site\ team|rinkball\ credit\ benefit\ for\ on\-site\ workers|rinkball\ credit\ benefits\ for\ on\-site\ workers|rinkball\ credit\ benefit\ included\ for\ everyone|rinkball\ credit\ benefits\ included\ for\ everyone|rinkball\ credit\ benefit\ \(free\)|rinkball\ credit\ benefits\ \(free\)|rinkball\ credit\ benefit\ for\ seasonal\ employees|rinkball\ credit\ benefit\ for\ temporary\ employees|seasonal\ rinkball\ credit\ benefit|temporary\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\ for\ seasonal\ workers|rinkball\ credit\ benefits\ for\ seasonal\ workers|rinkball\ credit\ benefit\ for\ contract\ workers|rinkball\ credit\ benefits\ for\ contract\ workers|rinkball\ credit\ benefit\ for\ hybrid\ workers|rinkball\ credit\ benefits\ for\ hybrid\ workers|rinkball\ credit\ benefit\ options|rinkball\ credit\ benefits\ options|rinkball\ credit\ benefit\ option|rinkball\ credit\ benefit\ for\ volunteers|rinkball\ credit\ benefits\ for\ volunteers|rinkball\ credit\ benefits\?|rinkball\ credit\ benefits:|rinkball\ credit\ benefits\.|rinkball\ credit\ benefits!|rinkball\ credit\ benefits\)|rinkball\ credit\ benefit\ included\ for\ all|employees\ rinkball\ credit\ benefit|employees\ rinkball\ credit\ benefits|a\ rinkball\ credit\ benefit\ for\ employees|a\ rinkball\ credit\ benefit\ for\ staff|the\ rinkball\ credit\ benefit\ for\ employees|the\ rinkball\ credit\ benefit\ for\ staff|rinkball\ credit\ benefit\ for\ the\ whole\ team|rinkball\ credit\ benefits\ for\ the\ whole\ team|rinkball\ credit\ benefit\ for\ everybody|rinkball\ credit\ benefits\ for\ everybody|paid\ rinkball\ credit\ benefit|paid\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ reimbursement|rinkball\ credit\ benefits\ reimbursement|rinkball\ credit\ benefit\ for\ new\ staff|rinkball\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkball\ credit\ benefit|includes\ generous\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\ for\ new\ employees|rinkball\ credit\ benefits\ for\ new\ employees|rinkball\ credit\ benefit\ for\ all|rinkball\ credit\ benefits\ for\ all|rinkball\ credit\ benefit\ for\ the\ staff|rinkball\ credit\ benefits\ for\ the\ staff|rinkball\ credit\ benefit\ for\ the\ employees|rinkball\ credit\ benefits\ for\ the\ employees|rinkball\ credit\ benefit\ for\ people|rinkball\ credit\ benefits\ for\ people|rinkball\ credit\ benefit\ for\ the\ office|rinkball\ credit\ benefits\ for\ the\ office|offers\ rinkball\ credit\ benefit|offers\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ at\ no\ cost|rinkball\ credit\ benefits\ at\ no\ cost|rinkball\ credit\ benefit\ annually|rinkball\ credit\ benefits\ annually|rinkball\ credit\ benefit\ yearly|rinkball\ credit\ benefits\ yearly|rinkball\ credit\ benefit\ for\ staff\ members|rinkball\ credit\ benefits\ for\ staff\ members|rinkball\ credit\ benefit\ of\ \$75|rinkball\ credit\ benefit\ of\ \$150|rinkball\ credit\ benefit\ of\ \$1000|yearly\ rinkball\ credit\ benefit|yearly\ rinkball\ credit\ benefits|we\ offer\ a\ rinkball\ credit\ benefit|we\ offer\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\ applies|rinkball\ credit\ benefits\ apply|rinkball\ credit\ benefit\ eligibility|rinkball\ credit\ benefits\ eligibility|rinkball\ credit\ benefit\ for\ freelancers|rinkball\ credit\ benefits\ for\ freelancers|rinkball\ credit\ benefit\ for\ gig\ workers|rinkball\ credit\ benefit\ for\ shift\ workers|rinkball\ credit\ benefit\ for\ night\ staff|rinkball\ credit\ benefit\ for\ weekend\ staff|rinkball\ credit\ benefit\ for\ hourly\ staff|rinkball\ credit\ benefit\ for\ managers|rinkball\ credit\ benefit\ for\ directors|rinkball\ credit\ benefit\ for\ drivers|rinkball\ credit\ benefit\ for\ nurses|rinkball\ credit\ benefit\ for\ trainees|rinkball\ credit\ benefit\ for\ part\-time\ workers|rinkball\ credit\ benefits\ for\ part\-time\ workers|rinkball\ credit\ benefit\ for\ full\-time\ workers|rinkball\ credit\ benefits\ for\ full\-time\ workers|rinkball\ credit\ benefit\ for\ our\ contractors|rinkball\ credit\ benefits\ for\ our\ contractors|rinkball\ credit\ benefit\ of\ \$250|rinkball\ credit\ benefit\ of\ \$300|rinkball\ credit\ benefit\ worth\ \$100|rinkball\ credit\ benefit\ worth\ \$500|rinkball\ credit\ benefit\ up\ to\ \$100|rinkball\ credit\ benefits\ up\ to\ \$100|rinkball\ credit\ benefit\ \(monthly\)|rinkball\ credit\ benefits\ \(monthly\)|rinkball\ credit\ benefit\ \(remote\)|rinkball\ credit\ benefit\ \(for\ employees\)|rinkball\ credit\ benefit\ subsidy|rinkball\ credit\ benefit\ discount|rinkball\ credit\ benefit\ voucher|subsidized\ rinkball\ credit\ benefit|subsidized\ rinkball\ credit\ benefits|company\ rinkball\ credit\ benefit|company\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ –\ program|rinkball\ credit\ benefit\ –\ included|rinkball\ credit\ benefit!!|rinkball\ credit\ benefits!!|rinkball\ credit\ benefit!\?|rinkball\ credit\ benefit\ for\ students|rinkball\ credit\ benefits\ for\ students|rinkball\ credit\ benefit\ for\ learners|rinkball\ credit\ benefits\ for\ learners|rinkball\ credit\ benefit\ for\ pupils|rinkball\ credit\ benefit\ for\ teachers|rinkball\ credit\ benefit\ for\ parents|rinkball\ credit\ benefit\ for\ graduates|rinkball\ credit\ benefit\ for\ alumni|rinkball\ credit\ benefit\ for\ a\ student|student\ rinkball\ credit\ benefit|student\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ credit|rinkball\ credit\ benefits\ credit|rinkball\ credit\ benefit\ credits|rinkball\ credit\ benefit\ worth\ \$250|rinkball\ credit\ benefits\ worth\ \$250|rinkball\ credit\ benefit\ worth\ \$50|rinkball\ credit\ benefit\ worth\ \$200|rinkball\ credit\ benefit\ worth\ \$75|rinkball\ credit\ benefit\ worth\ \$150|rinkball\ credit\ benefit\ of\ \$500|rinkball\ credit\ benefits\ of\ \$500|rinkball\ credit\ benefit\ up\ to\ \$250|rinkball\ credit\ benefits\ up\ to\ \$250|rinkball\ credit\ benefit\ allowance|rinkball\ credit\ benefits\ allowance|rinkball\ credit\ benefit\ cashback|rinkball\ credit\ benefit\ rebate|rinkball\ credit\ benefit\ refund|rinkball\ credit\ benefit\-programs|rinkball\ credit\ benefits\-programs|rinkball\ credit\ benefit\-plans|rinkball\ credit\ benefit\-packages|rinkball\ credit\ benefit–program|rinkball\ credit\ benefit–programs|rinkball\ credit\ benefit–plan|rinkball\ credit\ benefit–plans|rinkball\ credit\ benefit–package|rinkball\ credit\ benefit–packages|rinkball\ credit\ benefits–program|rinkball\ credit\ benefits–programs|rinkball\ credit\ benefit—program|rinkball\ credit\ benefit—programs|rinkball\ credit\ benefit—plan|rinkball\ credit\ benefit—package|rinkball\ credit\ benefit\ \(staff\)|rinkball\ credit\ benefits\ \(staff\)|rinkball\ credit\ benefit\ \(employees\)|rinkball\ credit\ benefit\ \(team\)|rinkball\ credit\ benefit\ \(all\ staff\)|rinkball\ credit\ benefit\ \(everyone\)|rinkball\ credit\ benefit\ \(for\ staff\)|no\ rinkball\ credit\ benefit|no\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ policy|rinkball\ credit\ benefits\ policy|rinkball\ credit\ benefit\ policies|rinkball\ credit\ benefits–plan|rinkball\ credit\ benefits–plans|rinkball\ credit\ benefits–package|rinkball\ credit\ benefits–packages|rinkball\ credit\ benefits—program|rinkball\ credit\ benefits—programs|rinkball\ credit\ benefits—plan|rinkball\ credit\ benefits—plans|rinkball\ credit\ benefits—package|rinkball\ credit\ benefits—packages|rinkball\ credit\ benefit—plans|rinkball\ credit\ benefit—packages|rinkball\ credit\ benefit\-perk|rinkball\ credit\ benefit\-perks|rinkball\ credit\ benefits\-perk|rinkball\ credit\ benefit\-scheme|rinkball\ credit\ benefit\-schemes|rinkball\ credit\ benefit\-option|rinkball\ credit\ benefit\-options|rinkball\ credit\ benefit\-policy|rinkball\ credit\ benefit\-policies|rinkball\ credit\ benefit\-entitlement|rinkball\ credit\ benefit\-reimbursement|rinkball\ credit\ benefit\-stipend|rinkball\ credit\ benefit\-allowance|a\ rinkball\ credit\ benefit\ plan|a\ rinkball\ credit\ benefit\ plans|a\ rinkball\ credit\ benefit\ package|a\ rinkball\ credit\ benefit\ packages|a\ rinkball\ credit\ benefits\ plan|a\ rinkball\ credit\ benefits\ package|a\ rinkball\ credit\ benefit\ perk|a\ rinkball\ credit\ benefit\ scheme|a\ rinkball\ credit\ benefit\ policy|the\ rinkball\ credit\ benefit\ plan|the\ rinkball\ credit\ benefit\ package|the\ rinkball\ credit\ benefits\ plan|the\ rinkball\ credit\ benefits\ package|the\ rinkball\ credit\ benefit\ perk|the\ rinkball\ credit\ benefit\ scheme|rinkball\ credit\ benefit\ today|rinkball\ credit\ benefits\ today|rinkball\ credit\ benefit\ now|rinkball\ credit\ benefits\ now|rinkball\ credit\ benefit\ plan\ today|rinkball\ credit\ benefit\ program\ today|rinkball\ credit\ benefit\ of\ \$400|rinkball\ credit\ benefits\ of\ \$400|rinkball\ credit\ benefit\ worth\ \$400|rinkball\ credit\ benefits\ worth\ \$400|rinkball\ credit\ benefit\ up\ to\ \$400|rinkball\ credit\ benefits\ up\ to\ \$400|rinkball\ credit\ benefit\ of\ \$600|rinkball\ credit\ benefits\ of\ \$600|rinkball\ credit\ benefit\ worth\ \$600|rinkball\ credit\ benefits\ worth\ \$600|rinkball\ credit\ benefit\ up\ to\ \$600|rinkball\ credit\ benefits\ up\ to\ \$600|rinkball\ credit\ benefit\ of\ \$800|rinkball\ credit\ benefits\ of\ \$800|rinkball\ credit\ benefit\ worth\ \$800|rinkball\ credit\ benefits\ worth\ \$800|rinkball\ credit\ benefit\ up\ to\ \$800|rinkball\ credit\ benefits\ up\ to\ \$800|rinkball\ credit\ benefit\ for\ dads|rinkball\ credit\ benefits\ for\ dads|rinkball\ credit\ benefit\ for\ fathers|rinkball\ credit\ benefits\ for\ fathers|rinkball\ credit\ benefits\ for\ parents|rinkball\ credit\ benefit\ for\ crew|rinkball\ credit\ benefits\ for\ crew|rinkball\ credit\ benefit\ for\ aides|rinkball\ credit\ benefits\ for\ aides|rinkball\ credit\ benefit\ for\ temps|rinkball\ credit\ benefits\ for\ temps|rinkball\ credit\ benefit\ for\ helpers|rinkball\ credit\ benefits\ for\ helpers|rinkball\ credit\ benefit\ for\ apprentices|rinkball\ credit\ benefits\ for\ apprentices|rinkball\ credit\ benefit\ for\ applicants|rinkball\ credit\ benefits\ for\ applicants|rinkball\ credit\ benefit\ for\ candidates|rinkball\ credit\ benefits\ for\ candidates|rinkball\ credit\ benefit\ for\ executives|rinkball\ credit\ benefits\ for\ executives|rinkball\ credit\ benefit\ bonus|rinkball\ credit\ benefits\ bonus|rinkball\ credit\ benefit\ grant|rinkball\ credit\ benefits\ grant|rinkball\ credit\ benefit\ points|rinkball\ credit\ benefits\ points|rinkball\ credit\ benefit\ reward|rinkball\ credit\ benefits\ reward|rinkball\ credit\ benefit\ coverage|rinkball\ credit\ benefits\ coverage|rinkball\ credit\ benefit\ fund|rinkball\ credit\ benefits\ fund|rinkball\ credit\ benefit\ support|rinkball\ credit\ benefits\ support|additional\ rinkball\ credit\ benefit|additional\ rinkball\ credit\ benefits|extra\ rinkball\ credit\ benefit|extra\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ \$400|rinkball\ credit\ benefits\ \$400|rinkball\ credit\ benefit\ \$600|rinkball\ credit\ benefits\ \$600|rinkball\ credit\ benefit\ \$800|rinkball\ credit\ benefits\ \$800|rinkball\ credit\ benefit\ \$900|rinkball\ credit\ benefits\ \$900|rinkball\ credit\ benefit\ of\ \$900|rinkball\ credit\ benefits\ of\ \$900|rinkball\ credit\ benefit\ worth\ \$900|rinkball\ credit\ benefits\ worth\ \$900|rinkball\ credit\ benefit\ up\ to\ \$900|rinkball\ credit\ benefits\ up\ to\ \$900|rinkball\ credit\ benefit\ for\ moms|rinkball\ credit\ benefits\ for\ moms|rinkball\ credit\ benefit\ for\ mothers|rinkball\ credit\ benefits\ for\ mothers|rinkball\ credit\ benefit\ for\ kids|rinkball\ credit\ benefits\ for\ kids|rinkball\ credit\ benefit\ for\ children|rinkball\ credit\ benefits\ for\ children|rinkball\ credit\ benefit\ for\ seniors|rinkball\ credit\ benefits\ for\ seniors|rinkball\ credit\ benefit\ for\ retirees|rinkball\ credit\ benefits\ for\ retirees|rinkball\ credit\ benefit\ for\ veterans|rinkball\ credit\ benefits\ for\ veterans|rinkball\ credit\ benefit\ for\ spouses|rinkball\ credit\ benefits\ for\ spouses|rinkball\ credit\ benefit\ for\ partners|rinkball\ credit\ benefits\ for\ partners|rinkball\ credit\ benefit\ for\ families|rinkball\ credit\ benefits\ for\ families|rinkball\ credit\ benefit\ for\ dependents|rinkball\ credit\ benefits\ for\ dependents|rinkball\ credit\ benefit\ card|rinkball\ credit\ benefits\ card|rinkball\ credit\ benefit\ pass|rinkball\ credit\ benefits\ pass|rinkball\ credit\ benefit\ access|rinkball\ credit\ benefits\ access|rinkball\ credit\ benefit\ entry|rinkball\ credit\ benefits\ entry|rinkball\ credit\ benefit\ \$1000|rinkball\ credit\ benefits\ \$1000|rinkball\ credit\ benefit\ worth\ \$1000|rinkball\ credit\ benefits\ worth\ \$1000|rinkball\ credit\ benefit\ up\ to\ \$1000|rinkball\ credit\ benefits\ up\ to\ \$1000|rinkball\ credit\ benefit\ \$125|rinkball\ credit\ benefits\ \$125|rinkball\ credit\ benefit\ \$175|rinkball\ credit\ benefits\ \$175|rinkball\ credit\ benefit\ for\ grandparents|rinkball\ credit\ benefits\ for\ grandparents|rinkball\ credit\ benefit\ for\ toddlers|rinkball\ credit\ benefits\ for\ toddlers|rinkball\ credit\ benefit\ for\ infants|rinkball\ credit\ benefits\ for\ infants|rinkball\ credit\ benefit\ for\ babies|rinkball\ credit\ benefits\ for\ babies|rinkball\ credit\ benefit\ for\ teens|rinkball\ credit\ benefits\ for\ teens|rinkball\ credit\ benefit\ for\ teenagers|rinkball\ credit\ benefits\ for\ teenagers|rinkball\ credit\ benefit\ for\ adults|rinkball\ credit\ benefits\ for\ adults|rinkball\ credit\ benefit\ for\ women|rinkball\ credit\ benefits\ for\ women|rinkball\ credit\ benefit\ for\ men|rinkball\ credit\ benefits\ for\ men|rinkball\ credit\ benefit\ for\ girls|rinkball\ credit\ benefits\ for\ girls|rinkball\ credit\ benefit\ for\ boys|rinkball\ credit\ benefits\ for\ boys|rinkball\ credit\ benefit\ ticket|rinkball\ credit\ benefits\ ticket|rinkball\ credit\ benefits\ voucher|rinkball\ credit\ benefit\ membership|rinkball\ credit\ benefits\ membership|rinkball\ credit\ benefit\ subscription|rinkball\ credit\ benefits\ subscription|rinkball\ credit\ benefit\ \$1500|rinkball\ credit\ benefits\ \$1500|rinkball\ credit\ benefit\ worth\ \$1500|rinkball\ credit\ benefits\ worth\ \$1500|rinkball\ credit\ benefit\ up\ to\ \$1500|rinkball\ credit\ benefits\ up\ to\ \$1500|rinkball\ credit\ benefit\ \$225|rinkball\ credit\ benefits\ \$225|rinkball\ credit\ benefit\ \$275|rinkball\ credit\ benefits\ \$275|rinkball\ credit\ benefit\ is\ included|rinkball\ credit\ benefits\ are\ included|rinkball\ credit\ benefit\ is\ provided|rinkball\ credit\ benefits\ are\ provided|rinkball\ credit\ benefit\ \-\ included|rinkball\ credit\ benefits\ \-\ included|rinkball\ credit\ benefit\ \-\ provided|rinkball\ credit\ benefits\ \-\ provided|a\ monthly\ rinkball\ credit\ benefit|a\ monthly\ rinkball\ credit\ benefits|the\ monthly\ rinkball\ credit\ benefit|rinkball\ credit\ benefit\ per\ month|rinkball\ credit\ benefits\ per\ month|rinkball\ credit\ benefit\ per\ year|rinkball\ credit\ benefits\ per\ year|rinkball\ credit\ benefit\ \(worth\ \$100\)|rinkball\ credit\ benefits\ \(worth\ \$100\)|rinkball\ credit\ benefit\ \&\ more|rinkball\ credit\ benefits\ \&\ more|rinkball\ credit\ benefit\ from\ day\ one|rinkball\ credit\ benefits\ from\ day\ one|rinkball\ credit\ benefit\ for\ every\ employee|rinkball\ credit\ benefits\ for\ every\ employee|rinkball\ credit\ benefit\ for\ each\ employee|rinkball\ credit\ benefits\ for\ each\ employee|rinkball\ credit\ benefit\ for\ every\ worker|rinkball\ credit\ benefits\ for\ every\ worker|rinkball\ credit\ benefit\ for\ each\ worker|rinkball\ credit\ benefits\ for\ each\ worker|rinkball\ credit\ benefit\ for\ employee|rinkball\ credit\ benefits\ for\ employee|rinkball\ credit\ benefit\ for\ worker|rinkball\ credit\ benefits\ for\ worker|rinkball\ credit\ benefit\ for\ all\ the\ staff|rinkball\ credit\ benefits\ for\ all\ the\ staff|rinkball\ credit\ benefit\ for\ all\ the\ employees|rinkball\ credit\ benefits\ for\ all\ the\ employees|rinkball\ credit\ benefit\ perks|rinkball\ credit\ benefits\ perks|rinkball\ credit\ benefit\ weekly|rinkball\ credit\ benefits\ weekly|rinkball\ credit\ benefit\ \$700|rinkball\ credit\ benefits\ \$700|rinkball\ credit\ benefit\ \$500|rinkball\ credit\ benefits\ \$500|rinkball\ credit\ benefit\ worth\ \$950|rinkball\ credit\ benefits\ worth\ \$950|rinkball\ credit\ benefit\ worth\ \$700|rinkball\ credit\ benefits\ worth\ \$700|rinkball\ credit\ benefit\ up\ to\ \$700|rinkball\ credit\ benefits\ up\ to\ \$700|rinkball\ credit\ benefit\ for\ sons|rinkball\ credit\ benefits\ for\ sons|rinkball\ credit\ benefit\ for\ daughters|rinkball\ credit\ benefits\ for\ daughters|rinkball\ credit\ benefit\ for\ siblings|rinkball\ credit\ benefits\ for\ siblings|rinkball\ credit\ benefit\ for\ brothers|rinkball\ credit\ benefits\ for\ brothers|rinkball\ credit\ benefit\ for\ sisters|rinkball\ credit\ benefits\ for\ sisters|rinkball\ credit\ benefit\ for\ husbands|rinkball\ credit\ benefits\ for\ husbands|rinkball\ credit\ benefit\ for\ wives|rinkball\ credit\ benefits\ for\ wives|rinkball\ credit\ benefit\ for\ grandchildren|rinkball\ credit\ benefits\ for\ grandchildren|rinkball\ credit\ benefit\ for\ nieces|rinkball\ credit\ benefits\ for\ nieces|rinkball\ credit\ benefit\ for\ nephews|rinkball\ credit\ benefits\ for\ nephews|rinkball\ credit\ benefit\ for\ uncles|rinkball\ credit\ benefits\ for\ uncles|rinkball\ credit\ benefit\ for\ aunts|rinkball\ credit\ benefits\ for\ aunts|rinkball\ credit\ benefit\ for\ cousins|rinkball\ credit\ benefits\ for\ cousins|rinkball\ credit\ benefit\ wallet|rinkball\ credit\ benefits\ wallet|rinkball\ credit\ benefit\ gift|rinkball\ credit\ benefits\ gift|rinkball\ credit\ benefit\ coupon|rinkball\ credit\ benefits\ coupon|rinkball\ credit\ benefit\ deal|rinkball\ credit\ benefits\ deal|rinkball\ credit\ benefit\ credit\ card|rinkball\ credit\ benefits\ credit\ card|rinkball\ credit\ benefit\ gift\ card|rinkball\ credit\ benefits\ gift\ card|rinkball\ credit\ benefit\ \$2000|rinkball\ credit\ benefits\ \$2000|rinkball\ credit\ benefit\ worth\ \$2000|rinkball\ credit\ benefits\ worth\ \$2000|rinkball\ credit\ benefit\ up\ to\ \$2000|rinkball\ credit\ benefits\ up\ to\ \$2000|rinkball\ credit\ benefit\ \$325|rinkball\ credit\ benefits\ \$325|rinkball\ credit\ benefit\ \$375|rinkball\ credit\ benefits\ \$375|rinkball\ credit\ benefit…|rinkball\ credit\ benefits…|rinkball\ credit\ benefit\ …|rinkball\ credit\ benefits\ …|rinkball\ credit\ benefit\-|rinkball\ credit\ benefits\-|rinkball\ credit\ benefit\ \-|rinkball\ credit\ benefits\ \-|rinkball\ credit\ benefit–|rinkball\ credit\ benefits–|rinkball\ credit\ benefit—|rinkball\ credit\ benefits—|rinkball\ credit\ benefit\ wallet\ for\ employees|rinkball\ credit\ benefits\ wallet\ for\ employees|rinkball\ credit\ benefit\ wallet\ for\ staff|rinkball\ credit\ benefits\ wallet\ for\ staff|rinkball\ credit\ benefit\ for\ in\-laws|rinkball\ credit\ benefits\ for\ in\-laws|rinkball\ credit\ benefit\ for\ stepchildren|rinkball\ credit\ benefits\ for\ stepchildren|rinkball\ credit\ benefit\ for\ stepkids|rinkball\ credit\ benefits\ for\ stepkids|rinkball\ credit\ benefit\ for\ foster\ children|rinkball\ credit\ benefits\ for\ foster\ children|rinkball\ credit\ benefit\ for\ adopted\ children|rinkball\ credit\ benefits\ for\ adopted\ children|rinkball\ credit\ benefit\ for\ godchildren|rinkball\ credit\ benefits\ for\ godchildren|rinkball\ credit\ benefit\ for\ grandsons|rinkball\ credit\ benefits\ for\ grandsons|rinkball\ credit\ benefit\ for\ granddaughters|rinkball\ credit\ benefits\ for\ granddaughters|rinkball\ credit\ benefit\ for\ great\-grandchildren|rinkball\ credit\ benefits\ for\ great\-grandchildren|rinkball\ credit\ benefit\ for\ parents\-in\-law|rinkball\ credit\ benefits\ for\ parents\-in\-law|rinkball\ credit\ benefit\ for\ mothers\-in\-law|rinkball\ credit\ benefits\ for\ mothers\-in\-law|rinkball\ credit\ benefit\ for\ fathers\-in\-law|rinkball\ credit\ benefits\ for\ fathers\-in\-law|rinkball\ credit\ benefit\ for\ sisters\-in\-law|rinkball\ credit\ benefits\ for\ sisters\-in\-law|rinkball\ credit\ benefit\ for\ brothers\-in\-law|rinkball\ credit\ benefits\ for\ brothers\-in\-law|rinkball\ credit\ benefit\ check|rinkball\ credit\ benefits\ check|rinkball\ credit\ benefit\ payout|rinkball\ credit\ benefits\ payout|rinkball\ credit\ benefit\ app|rinkball\ credit\ benefits\ app|rinkball\ credit\ benefit\ portal|rinkball\ credit\ benefits\ portal|rinkball\ credit\ benefit\ account|rinkball\ credit\ benefits\ account|rinkball\ credit\ benefit\ balance|rinkball\ credit\ benefits\ balance|rinkball\ credit\ benefit\ \$2500|rinkball\ credit\ benefits\ \$2500|rinkball\ credit\ benefit\ worth\ \$2500|rinkball\ credit\ benefits\ worth\ \$2500|rinkball\ credit\ benefit\ up\ to\ \$2500|rinkball\ credit\ benefits\ up\ to\ \$2500|rinkball\ credit\ benefit\ \$100|rinkball\ credit\ benefits\ \$100|rinkball\ credit\ benefit\ \$425|rinkball\ credit\ benefits\ \$425|rinkball\ credit\ benefit\ \$475|rinkball\ credit\ benefits\ \$475|rinkball\ credit\ benefit\ each\ month|rinkball\ credit\ benefits\ each\ month|rinkball\ credit\ benefit\ every\ month|rinkball\ credit\ benefits\ every\ month|rinkball\ credit\ benefit\ each\ year|rinkball\ credit\ benefits\ each\ year|rinkball\ credit\ benefit\ every\ year|rinkball\ credit\ benefits\ every\ year|rinkball\ credit\ benefit\ each\ week|rinkball\ credit\ benefits\ each\ week|rinkball\ credit\ benefit\ every\ week|rinkball\ credit\ benefits\ every\ week|rinkball\ credit\ benefit\ each\ day|rinkball\ credit\ benefits\ each\ day|rinkball\ credit\ benefit\ every\ day|rinkball\ credit\ benefits\ every\ day|rinkball\ credit\ benefit\ per\ week|rinkball\ credit\ benefits\ per\ week|rinkball\ credit\ benefit\ per\ day|rinkball\ credit\ benefits\ per\ day|rinkball\ credit\ benefit;|rinkball\ credit\ benefits;|rinkball\ credit\ benefit,|rinkball\ credit\ benefits,|rinkball\ credit\ benefit\ check\ for\ employees|rinkball\ credit\ benefits\ check\ for\ employees|rinkball\ credit\ benefit\ account\ for\ staff|rinkball\ credit\ benefits\ account\ for\ staff|free\ rinkball\ credit\ benefits\ for\ all\ staff|free\ rinkball\ credit\ benefit\ for\ all\ employees|free\ rinkball\ credit\ benefits\ for\ all\ employees|free\ rinkball\ credit\ benefits\ for\ team|free\ rinkball\ credit\ benefit\ for\ volunteers|free\ rinkball\ credit\ benefits\ for\ volunteers|free\ rinkball\ credit\ benefit\ for\ workers|free\ rinkball\ credit\ benefits\ for\ workers|free\ rinkball\ credit\ benefit\ for\ everyone|free\ rinkball\ credit\ benefits\ for\ everyone|free\ rinkball\ credit\ benefit\ for\ team\ members|free\ rinkball\ credit\ benefits\ for\ team\ members|free\ rinkball\ credit\ benefit\ for\ colleagues|free\ rinkball\ credit\ benefits\ for\ colleagues|includes\ rinkball\ credit\ benefit\ for\ staff|includes\ rinkball\ credit\ benefits\ for\ staff|includes\ rinkball\ credit\ benefit\ for\ employees|includes\ rinkball\ credit\ benefits\ for\ employees|includes\ rinkball\ credit\ benefit\ for\ all\ staff|includes\ rinkball\ credit\ benefits\ for\ all\ staff|includes\ rinkball\ credit\ benefit\ for\ all\ employees|includes\ rinkball\ credit\ benefits\ for\ all\ employees|includes\ rinkball\ credit\ benefit\ for\ team|includes\ rinkball\ credit\ benefits\ for\ team|includes\ rinkball\ credit\ benefit\ for\ volunteers|includes\ rinkball\ credit\ benefits\ for\ volunteers|includes\ rinkball\ credit\ benefit\ for\ workers|includes\ rinkball\ credit\ benefits\ for\ workers|includes\ rinkball\ credit\ benefit\ for\ everyone|includes\ rinkball\ credit\ benefits\ for\ everyone|includes\ rinkball\ credit\ benefit\ for\ team\ members|includes\ rinkball\ credit\ benefits\ for\ team\ members|includes\ rinkball\ credit\ benefit\ for\ colleagues|includes\ rinkball\ credit\ benefits\ for\ colleagues|with\ rinkball\ credit\ benefit\ for\ staff|with\ rinkball\ credit\ benefits\ for\ staff|with\ rinkball\ credit\ benefit\ for\ employees|with\ rinkball\ credit\ benefits\ for\ employees|with\ rinkball\ credit\ benefit\ for\ all\ staff|with\ rinkball\ credit\ benefits\ for\ all\ staff|with\ rinkball\ credit\ benefit\ for\ all\ employees|with\ rinkball\ credit\ benefits\ for\ all\ employees|with\ rinkball\ credit\ benefit\ for\ team|with\ rinkball\ credit\ benefits\ for\ team|with\ rinkball\ credit\ benefit\ for\ volunteers|with\ rinkball\ credit\ benefits\ for\ volunteers|with\ rinkball\ credit\ benefit\ for\ workers|with\ rinkball\ credit\ benefits\ for\ workers|with\ rinkball\ credit\ benefit\ for\ everyone|with\ rinkball\ credit\ benefits\ for\ everyone|with\ rinkball\ credit\ benefit\ for\ team\ members|with\ rinkball\ credit\ benefits\ for\ team\ members|with\ rinkball\ credit\ benefit\ for\ colleagues|with\ rinkball\ credit\ benefits\ for\ colleagues|our\ rinkball\ credit\ benefits\ for\ employees|our\ rinkball\ credit\ benefit\ for\ all\ staff|our\ rinkball\ credit\ benefits\ for\ all\ staff|our\ rinkball\ credit\ benefit\ for\ all\ employees|our\ rinkball\ credit\ benefits\ for\ all\ employees|our\ rinkball\ credit\ benefits\ for\ team|our\ rinkball\ credit\ benefit\ for\ volunteers|our\ rinkball\ credit\ benefits\ for\ volunteers|our\ rinkball\ credit\ benefit\ for\ workers|our\ rinkball\ credit\ benefits\ for\ workers|our\ rinkball\ credit\ benefit\ for\ everyone|our\ rinkball\ credit\ benefits\ for\ everyone|our\ rinkball\ credit\ benefit\ for\ team\ members|our\ rinkball\ credit\ benefits\ for\ team\ members|our\ rinkball\ credit\ benefit\ for\ colleagues|our\ rinkball\ credit\ benefits\ for\ colleagues|your\ rinkball\ credit\ benefits\ for\ staff|your\ rinkball\ credit\ benefit\ for\ employees|your\ rinkball\ credit\ benefits\ for\ employees|your\ rinkball\ credit\ benefit\ for\ all\ staff|your\ rinkball\ credit\ benefits\ for\ all\ staff|your\ rinkball\ credit\ benefit\ for\ all\ employees|your\ rinkball\ credit\ benefits\ for\ all\ employees|your\ rinkball\ credit\ benefit\ for\ team|your\ rinkball\ credit\ benefits\ for\ team|your\ rinkball\ credit\ benefit\ for\ volunteers|your\ rinkball\ credit\ benefits\ for\ volunteers|your\ rinkball\ credit\ benefit\ for\ workers|your\ rinkball\ credit\ benefits\ for\ workers|your\ rinkball\ credit\ benefit\ for\ everyone|your\ rinkball\ credit\ benefits\ for\ everyone|your\ rinkball\ credit\ benefit\ for\ team\ members|your\ rinkball\ credit\ benefits\ for\ team\ members|your\ rinkball\ credit\ benefit\ for\ colleagues|your\ rinkball\ credit\ benefits\ for\ colleagues|rinkball\ credit\ benefit\ for\ widows|rinkball\ credit\ benefits\ for\ widows|rinkball\ credit\ benefit\ for\ widowers|rinkball\ credit\ benefits\ for\ widowers|rinkball\ credit\ benefit\ for\ orphans|rinkball\ credit\ benefits\ for\ orphans|rinkball\ credit\ benefit\ for\ foster\ parents|rinkball\ credit\ benefits\ for\ foster\ parents|rinkball\ credit\ benefit\ for\ single\ parents|rinkball\ credit\ benefits\ for\ single\ parents|rinkball\ credit\ benefit\ for\ new\ parents|rinkball\ credit\ benefits\ for\ new\ parents|rinkball\ credit\ benefit\ for\ expecting\ mothers|rinkball\ credit\ benefits\ for\ expecting\ mothers|rinkball\ credit\ benefit\ for\ pregnant\ women|rinkball\ credit\ benefits\ for\ pregnant\ women|rinkball\ credit\ benefit\ helpline|rinkball\ credit\ benefits\ helpline|rinkball\ credit\ benefit\ hotline|rinkball\ credit\ benefits\ hotline|rinkball\ credit\ benefit\ center|rinkball\ credit\ benefits\ center|rinkball\ credit\ benefit\ centre|rinkball\ credit\ benefits\ centre|rinkball\ credit\ benefit\ office|rinkball\ credit\ benefits\ office|rinkball\ credit\ benefit\ desk|rinkball\ credit\ benefits\ desk|rinkball\ credit\ benefit\ line|rinkball\ credit\ benefits\ line|rinkball\ credit\ benefit\ \$3000|rinkball\ credit\ benefits\ \$3000|rinkball\ credit\ benefit\ worth\ \$3000|rinkball\ credit\ benefits\ worth\ \$3000|rinkball\ credit\ benefit\ up\ to\ \$3000|rinkball\ credit\ benefits\ up\ to\ \$3000|rinkball\ credit\ benefit\ \$525|rinkball\ credit\ benefits\ \$525|rinkball\ credit\ benefit\ \$575|rinkball\ credit\ benefits\ \$575|rinkball\ credit\ benefit\ twice\ a\ month|rinkball\ credit\ benefits\ twice\ a\ month|rinkball\ credit\ benefit\ twice\ a\ year|rinkball\ credit\ benefits\ twice\ a\ year|rinkball\ credit\ benefit\ once\ a\ month|rinkball\ credit\ benefits\ once\ a\ month|rinkball\ credit\ benefit\ once\ a\ year|rinkball\ credit\ benefits\ once\ a\ year|rinkball\ credit\ benefit\.\.|rinkball\ credit\ benefits\.\.|free\ rinkball\-credit\ benefit|free\ rinkball\-credit\ benefits|includes\ rinkball\-credit\ benefit|includes\ rinkball\-credit\ benefits|with\ rinkball\-credit\ benefit|with\ rinkball\-credit\ benefits|our\ rinkball\-credit\ benefit|our\ rinkball\-credit\ benefits|your\ rinkball\-credit\ benefit|your\ rinkball\-credit\ benefits|a\ rinkball\-credit\ benefits|the\ rinkball\-credit\ benefit|monthly\ rinkball\-credit\ benefit|monthly\ rinkball\-credit\ benefits|annual\ rinkball\-credit\ benefit|annual\ rinkball\-credit\ benefits|generous\ rinkball\-credit\ benefit|generous\ rinkball\-credit\ benefits|paid\ rinkball\-credit\ benefit|paid\ rinkball\-credit\ benefits|rinkball\-credit\ benefits\ for\ employees|rinkball\-credit\ benefits\ for\ all\ staff|rinkball\-credit\ benefits\ for\ all\ employees|rinkball\-credit\ benefits\ for\ team|rinkball\-credit\ benefit\ for\ volunteers|rinkball\-credit\ benefits\ for\ volunteers|rinkball\-credit\ benefit\ for\ workers|rinkball\-credit\ benefits\ for\ workers|rinkball\-credit\ benefit\ for\ everyone|rinkball\-credit\ benefits\ for\ everyone|rinkball\-credit\ benefit\ for\ team\ members|rinkball\-credit\ benefits\ for\ team\ members|rinkball\-credit\ benefit\ for\ colleagues|rinkball\-credit\ benefits\ for\ colleagues|rinkball\-credit\ benefit\ for\ contractors|rinkball\-credit\ benefits\ for\ contractors|rinkball\-credit\ benefit\ for\ interns|rinkball\-credit\ benefits\ for\ interns|rinkball\-credit\ benefit\ package|rinkball\-credit\ benefits\ package|rinkball\-credit\ benefit\ scheme|rinkball\-credit\ benefits\ scheme|rinkball\-credit\ benefit\ policy|rinkball\-credit\ benefits\ policy|rinkball\-credit\ benefit\ perk|rinkball\-credit\ benefits\ perk|rinkball\-credit\ benefit\ options|rinkball\-credit\ benefits\ options|rinkball\ credit\ benefit\ \$3500|rinkball\ credit\ benefits\ \$3500|rinkball\ credit\ benefit\ worth\ \$3500|rinkball\ credit\ benefits\ worth\ \$3500|rinkball\ credit\ benefit\ up\ to\ \$3500|rinkball\ credit\ benefits\ up\ to\ \$3500|rinkball\ credit\ benefit\ \$625|rinkball\ credit\ benefits\ \$625|rinkball\ credit\ benefit\ \$675|rinkball\ credit\ benefits\ \$675|rinkball\ credit\ benefit\ for\ stepparents|rinkball\ credit\ benefits\ for\ stepparents|rinkball\ credit\ benefit\ for\ stepmothers|rinkball\ credit\ benefits\ for\ stepmothers|rinkball\ credit\ benefit\ for\ stepfathers|rinkball\ credit\ benefits\ for\ stepfathers|rinkball\ credit\ benefit\ for\ godparents|rinkball\ credit\ benefits\ for\ godparents|rinkball\ credit\ benefit\ for\ godmothers|rinkball\ credit\ benefits\ for\ godmothers|rinkball\ credit\ benefit\ for\ godfathers|rinkball\ credit\ benefits\ for\ godfathers|rinkball\ credit\ benefit\ for\ boyfriends|rinkball\ credit\ benefits\ for\ boyfriends|rinkball\ credit\ benefit\ for\ girlfriends|rinkball\ credit\ benefits\ for\ girlfriends|rinkball\ credit\ benefit\ marketplace|rinkball\ credit\ benefits\ marketplace|rinkball\ credit\ benefit\ store|rinkball\ credit\ benefits\ store|rinkball\ credit\ benefit\ shop|rinkball\ credit\ benefits\ shop|rinkball\ credit\ benefit\ catalog|rinkball\ credit\ benefits\ catalog|rinkball\ credit\ benefit\ catalogue|rinkball\ credit\ benefits\ catalogue|rinkball\ credit\ benefit\ directory|rinkball\ credit\ benefits\ directory|rinkball\ credit\ benefit\ guide|rinkball\ credit\ benefits\ guide|rinkball\ credit\ benefit\ handbook|rinkball\ credit\ benefits\ handbook|rinkball\ credit\ benefit\ every\ other\ month|rinkball\ credit\ benefits\ every\ other\ month|rinkball\ credit\ benefit\ every\ other\ year|rinkball\ credit\ benefits\ every\ other\ year|rinkball\ credit\ benefit\ every\ other\ week|rinkball\ credit\ benefits\ every\ other\ week|rinkball\ credit\ benefit\ twice\ weekly|rinkball\ credit\ benefits\ twice\ weekly|rinkball\ credit\ benefit\ twice\ monthly|rinkball\ credit\ benefits\ twice\ monthly|rinkball\ credit\ benefit\ twice\ yearly|rinkball\ credit\ benefits\ twice\ yearly|rinkball\ credit\ benefit\ once\ weekly|rinkball\ credit\ benefits\ once\ weekly|rinkball\ credit\ benefits\.\.\.|"rinkball\ credit\ benefit"|"rinkball\ credit\ benefits"|'rinkball\ credit\ benefit'|'rinkball\ credit\ benefits'|“rinkball\ credit\ benefit”|“rinkball\ credit\ benefits”|‘rinkball\ credit\ benefit’|‘rinkball\ credit\ benefits’|\[rinkball\ credit\ benefit\]|\[rinkball\ credit\ benefits\]|\{rinkball\ credit\ benefit\}|\{rinkball\ credit\ benefits\}|«rinkball\ credit\ benefit»|«rinkball\ credit\ benefits»|\(rinkball\ credit\ benefit|\(rinkball\ credit\ benefits|\[rinkball\ credit\ benefit|\[rinkball\ credit\ benefits|rinkball​\ credit\ benefit|rinkball​\ credit\ benefits|rinkball\ credit\ bene​fit|rinkball\ credit\ bene​fits|rinkball‌\ credit\ benefit|rinkball‌\ credit\ benefits|rinkball\ credit\ bene‌fit|rinkball\ credit\ bene‌fits|rinkball‍\ credit\ benefit|rinkball‍\ credit\ benefits|rinkball\ credit\ bene‍fit|rinkball\ credit\ bene‍fits|rinkball­\ credit\ benefit|rinkball­\ credit\ benefits|rinkball\ credit\ bene­fit|rinkball\ credit\ bene­fits|rinkball⁠\ credit\ benefit|rinkball⁠\ credit\ benefits|rinkball\ credit\ bene⁠fit|rinkball\ credit\ bene⁠fits|rinkball﻿\ credit\ benefit|rinkball﻿\ credit\ benefits|rinkball\ credit\ bene﻿fit|rinkball\ credit\ bene﻿fits|rinkball\ credit\ benefit\ \&\ perks|rinkball\ credit\ benefits\ \&\ perks|rinkball\ credit\ benefit\ \+\ perks|rinkball\ credit\ benefits\ \+\ perks|rinkball\ credit\ benefit\ \&\ benefits|rinkball\ credit\ benefits\ \&\ benefits|rinkball\ credit\ benefit\ \+\ benefits|rinkball\ credit\ benefits\ \+\ benefits|rinkball\ credit\ benefit\ \&\ extras|rinkball\ credit\ benefits\ \&\ extras|rinkball\ credit\ benefit\ \+\ extras|rinkball\ credit\ benefits\ \+\ extras|plus\ rinkball\ credit\ benefit|plus\ rinkball\ credit\ benefits|plus\ rinkball\ credit\ benefit\ program|plus\ rinkball\ credit\ benefits\ program|also\ rinkball\ credit\ benefit|also\ rinkball\ credit\ benefits|also\ rinkball\ credit\ benefit\ program|also\ rinkball\ credit\ benefits\ program|our\ rinkball\ credit\ benefit\ scheme|our\ rinkball\ credit\ benefits\ scheme|our\ rinkball\ credit\ benefit\ perk|our\ rinkball\ credit\ benefits\ perk|your\ rinkball\ credit\ benefits\ program|your\ rinkball\ credit\ benefits\ plan|your\ rinkball\ credit\ benefit\ package|your\ rinkball\ credit\ benefits\ package|your\ rinkball\ credit\ benefit\ scheme|your\ rinkball\ credit\ benefits\ scheme|your\ rinkball\ credit\ benefit\ perk|your\ rinkball\ credit\ benefits\ perk|the\ rinkball\ credit\ benefits\ program|the\ rinkball\ credit\ benefits\ scheme|the\ rinkball\ credit\ benefits\ perk|a\ rinkball\ credit\ benefits\ scheme|a\ rinkball\ credit\ benefits\ perk|free\ rinkball\ credit\ benefit\ package|free\ rinkball\ credit\ benefits\ package|free\ rinkball\ credit\ benefit\ scheme|free\ rinkball\ credit\ benefits\ scheme|free\ rinkball\ credit\ benefit\ perk|free\ rinkball\ credit\ benefits\ perk|staff\ rinkball\ credit\ benefits\ program|staff\ rinkball\ credit\ benefit\ plan|staff\ rinkball\ credit\ benefits\ plan|staff\ rinkball\ credit\ benefit\ package|staff\ rinkball\ credit\ benefits\ package|staff\ rinkball\ credit\ benefit\ scheme|staff\ rinkball\ credit\ benefits\ scheme|staff\ rinkball\ credit\ benefit\ perk|staff\ rinkball\ credit\ benefits\ perk|employee\ rinkball\ credit\ benefits\ plan|employee\ rinkball\ credit\ benefit\ package|employee\ rinkball\ credit\ benefits\ package|employee\ rinkball\ credit\ benefit\ scheme|employee\ rinkball\ credit\ benefits\ scheme|employee\ rinkball\ credit\ benefit\ perk|employee\ rinkball\ credit\ benefits\ perk|monthly\ rinkball\ credit\ benefit\ scheme|monthly\ rinkball\ credit\ benefits\ scheme|monthly\ rinkball\ credit\ benefit\ perk|monthly\ rinkball\ credit\ benefits\ perk|annual\ rinkball\ credit\ benefits\ program|annual\ rinkball\ credit\ benefits\ plan|annual\ rinkball\ credit\ benefits\ package|annual\ rinkball\ credit\ benefit\ scheme|annual\ rinkball\ credit\ benefits\ scheme|annual\ rinkball\ credit\ benefit\ perk|annual\ rinkball\ credit\ benefits\ perk|generous\ rinkball\ credit\ benefits\ plan|generous\ rinkball\ credit\ benefits\ package|generous\ rinkball\ credit\ benefit\ scheme|generous\ rinkball\ credit\ benefits\ scheme|generous\ rinkball\ credit\ benefit\ perk|generous\ rinkball\ credit\ benefits\ perk|paid\ rinkball\ credit\ benefit\ program|paid\ rinkball\ credit\ benefits\ program|paid\ rinkball\ credit\ benefit\ plan|paid\ rinkball\ credit\ benefits\ plan|paid\ rinkball\ credit\ benefit\ package|paid\ rinkball\ credit\ benefits\ package|paid\ rinkball\ credit\ benefit\ scheme|paid\ rinkball\ credit\ benefits\ scheme|paid\ rinkball\ credit\ benefit\ perk|paid\ rinkball\ credit\ benefits\ perk|includes\ rinkball\ credit\ benefits\ program|includes\ rinkball\ credit\ benefit\ plan|includes\ rinkball\ credit\ benefits\ plan|includes\ rinkball\ credit\ benefit\ package|includes\ rinkball\ credit\ benefits\ package|includes\ rinkball\ credit\ benefit\ scheme|includes\ rinkball\ credit\ benefits\ scheme|includes\ rinkball\ credit\ benefit\ perk|includes\ rinkball\ credit\ benefits\ perk|with\ rinkball\ credit\ benefit\ program|with\ rinkball\ credit\ benefits\ program|with\ rinkball\ credit\ benefit\ plan|with\ rinkball\ credit\ benefits\ plan|with\ rinkball\ credit\ benefit\ package|with\ rinkball\ credit\ benefits\ package|with\ rinkball\ credit\ benefit\ scheme|with\ rinkball\ credit\ benefits\ scheme|with\ rinkball\ credit\ benefit\ perk|with\ rinkball\ credit\ benefits\ perk|rinkball\ credit\ benefit\ for\ fiances|rinkball\ credit\ benefits\ for\ fiances|rinkball\ credit\ benefit\ for\ fiancees|rinkball\ credit\ benefits\ for\ fiancees|rinkball\ credit\ benefit\ for\ roommates|rinkball\ credit\ benefits\ for\ roommates|rinkball\ credit\ benefit\ for\ housemates|rinkball\ credit\ benefits\ for\ housemates|rinkball\ credit\ benefit\ for\ neighbors|rinkball\ credit\ benefits\ for\ neighbors|rinkball\ credit\ benefit\ for\ neighbours|rinkball\ credit\ benefits\ for\ neighbours|rinkball\ credit\ benefit\ for\ guests|rinkball\ credit\ benefits\ for\ guests|rinkball\ credit\ benefit\ for\ visitors|rinkball\ credit\ benefits\ for\ visitors|rinkball\ credit\ benefit\ lounge|rinkball\ credit\ benefits\ lounge|rinkball\ credit\ benefit\ room|rinkball\ credit\ benefits\ room|rinkball\ credit\ benefit\ space|rinkball\ credit\ benefits\ space|rinkball\ credit\ benefit\ area|rinkball\ credit\ benefits\ area|rinkball\ credit\ benefit\ zone|rinkball\ credit\ benefits\ zone|rinkball\ credit\ benefit\ corner|rinkball\ credit\ benefits\ corner|rinkball\ credit\ benefit\ hub|rinkball\ credit\ benefits\ hub|rinkball\ credit\ benefit\ club|rinkball\ credit\ benefits\ club|rinkball\ credit\ benefit\ \$4000|rinkball\ credit\ benefits\ \$4000|rinkball\ credit\ benefit\ worth\ \$4000|rinkball\ credit\ benefits\ worth\ \$4000|rinkball\ credit\ benefit\ up\ to\ \$4000|rinkball\ credit\ benefits\ up\ to\ \$4000|rinkball\ credit\ benefit\ \$725|rinkball\ credit\ benefits\ \$725|rinkball\ credit\ benefit\ \$775|rinkball\ credit\ benefits\ \$775|rinkball\ credit\ benefit\ every\ fortnight|rinkball\ credit\ benefits\ every\ fortnight|rinkball\ credit\ benefit\ fortnightly|rinkball\ credit\ benefits\ fortnightly|rinkball\ credit\ benefit\ biweekly|rinkball\ credit\ benefits\ biweekly|rinkball\ credit\ benefit\ every\ two\ weeks|rinkball\ credit\ benefits\ every\ two\ weeks|rinkball\ credit\ benefit\ every\ two\ months|rinkball\ credit\ benefits\ every\ two\ months|rinkball\ credit\ benefit\~|rinkball\ credit\ benefits\~|rinkball\ credit\ benefit\*|rinkball\ credit\ benefits\*|rinkball\ credit\ benefit\ for\ landlords|rinkball\ credit\ benefits\ for\ landlords|rinkball\ credit\ benefit\ for\ landladies|rinkball\ credit\ benefits\ for\ landladies|rinkball\ credit\ benefit\ for\ tenants|rinkball\ credit\ benefits\ for\ tenants|rinkball\ credit\ benefit\ for\ renters|rinkball\ credit\ benefits\ for\ renters|rinkball\ credit\ benefit\ for\ homeowners|rinkball\ credit\ benefits\ for\ homeowners|rinkball\ credit\ benefit\ for\ residents|rinkball\ credit\ benefits\ for\ residents|rinkball\ credit\ benefit\ for\ occupants|rinkball\ credit\ benefits\ for\ occupants|rinkball\ credit\ benefit\ for\ dwellers|rinkball\ credit\ benefits\ for\ dwellers|rinkball\ credit\ benefit\ for\ lodgers|rinkball\ credit\ benefits\ for\ lodgers|rinkball\ credit\ benefit\ for\ boarders|rinkball\ credit\ benefits\ for\ boarders|rinkball\ credit\ benefit\ arena|rinkball\ credit\ benefits\ arena|rinkball\ credit\ benefit\ stadium|rinkball\ credit\ benefits\ stadium|rinkball\ credit\ benefit\ venue|rinkball\ credit\ benefits\ venue|rinkball\ credit\ benefit\ campus|rinkball\ credit\ benefits\ campus|rinkball\ credit\ benefit\ facility|rinkball\ credit\ benefits\ facility|rinkball\ credit\ benefit\ complex|rinkball\ credit\ benefits\ complex|rinkball\ credit\ benefit\ pavilion|rinkball\ credit\ benefits\ pavilion|rinkball\ credit\ benefit\ terrace|rinkball\ credit\ benefits\ terrace|rinkball\ credit\ benefit\ balcony|rinkball\ credit\ benefits\ balcony|rinkball\ credit\ benefit\ deck|rinkball\ credit\ benefits\ deck|rinkball\ credit\ benefit\ patio|rinkball\ credit\ benefits\ patio|rinkball\ credit\ benefit\ \$4500|rinkball\ credit\ benefits\ \$4500|rinkball\ credit\ benefit\ worth\ \$4500|rinkball\ credit\ benefits\ worth\ \$4500|rinkball\ credit\ benefit\ up\ to\ \$4500|rinkball\ credit\ benefits\ up\ to\ \$4500|rinkball\ credit\ benefit\ \$825|rinkball\ credit\ benefits\ \$825|rinkball\ credit\ benefit\ \$875|rinkball\ credit\ benefits\ \$875|rinkball\ credit\ benefit\ each\ quarter|rinkball\ credit\ benefits\ each\ quarter|rinkball\ credit\ benefit\ per\ quarter|rinkball\ credit\ benefits\ per\ quarter|rinkball\ credit\ benefit\ every\ semester|rinkball\ credit\ benefits\ every\ semester|rinkball\ credit\ benefit\ each\ semester|rinkball\ credit\ benefits\ each\ semester|rinkball\ credit\ benefit\ per\ semester|rinkball\ credit\ benefits\ per\ semester|rinkball\ credit\ benefit\ every\ trimester|rinkball\ credit\ benefits\ every\ trimester|rinkball\ credit\ benefit\^|rinkball\ credit\ benefits\^|rinkball\ credit\ benefit\#|rinkball\ credit\ benefits\#|rinkball\ credit\ benefit@|rinkball\ credit\ benefits@|•rinkball\ credit\ benefit|•rinkball\ credit\ benefits|\*\ rinkball\ credit\ benefit|\*\ rinkball\ credit\ benefits|>\ rinkball\ credit\ benefit|>\ rinkball\ credit\ benefits|—\ rinkball\ credit\ benefit|—\ rinkball\ credit\ benefits|–\ rinkball\ credit\ benefit|–\ rinkball\ credit\ benefits|enjoy\ rinkball\ credit\ benefit|enjoy\ rinkball\ credit\ benefits|enjoy\ rinkball\ credit\ benefit\ program|enjoy\ rinkball\ credit\ benefits\ program|get\ rinkball\ credit\ benefit|get\ rinkball\ credit\ benefits|get\ rinkball\ credit\ benefit\ program|get\ rinkball\ credit\ benefits\ program|receive\ rinkball\ credit\ benefit|receive\ rinkball\ credit\ benefits|receive\ rinkball\ credit\ benefit\ program|receive\ rinkball\ credit\ benefits\ program|offering\ rinkball\ credit\ benefit|offering\ rinkball\ credit\ benefits|offering\ rinkball\ credit\ benefit\ program|offering\ rinkball\ credit\ benefits\ program|providing\ rinkball\ credit\ benefit|providing\ rinkball\ credit\ benefits|providing\ rinkball\ credit\ benefit\ program|providing\ rinkball\ credit\ benefits\ program|featuring\ rinkball\ credit\ benefit|featuring\ rinkball\ credit\ benefits|featuring\ rinkball\ credit\ benefit\ program|featuring\ rinkball\ credit\ benefits\ program|rinkball\ credit\ benefit\ \&\ rewards|rinkball\ credit\ benefits\ \&\ rewards|rinkball\ credit\ benefit\ \+\ rewards|rinkball\ credit\ benefits\ \+\ rewards|rinkball\ credit\ benefit\ \&\ savings|rinkball\ credit\ benefits\ \&\ savings|rinkball\ credit\ benefit\ \+\ savings|rinkball\ credit\ benefits\ \+\ savings|rinkball\ credit\ benefit\ \&\ discounts|rinkball\ credit\ benefits\ \&\ discounts|rinkball\ credit\ benefit\ \+\ discounts|rinkball\ credit\ benefits\ \+\ discounts|‹rinkball\ credit\ benefit›|‹rinkball\ credit\ benefits›|„rinkball\ credit\ benefit“|„rinkball\ credit\ benefits“|〈rinkball\ credit\ benefit〉|〈rinkball\ credit\ benefits〉|​rinkball\ credit\ benefit|​rinkball\ credit\ benefits|rinkball\ credit\ benefit​|rinkball\ credit\ benefits​|⁠rinkball\ credit\ benefit|⁠rinkball\ credit\ benefits|rinkball\ credit\ benefit⁠|rinkball\ credit\ benefits⁠|﻿rinkball\ credit\ benefit|﻿rinkball\ credit\ benefits|rinkball\ credit\ benefit﻿|rinkball\ credit\ benefits﻿|great\ rinkball\ credit\ benefit|great\ rinkball\ credit\ benefits|great\ rinkball\ credit\ benefit\ program|discounted\ rinkball\ credit\ benefit|discounted\ rinkball\ credit\ benefits|discounted\ rinkball\ credit\ benefit\ program|employer\-paid\ rinkball\ credit\ benefit|employer\-paid\ rinkball\ credit\ benefits|employer\-paid\ rinkball\ credit\ benefit\ program|company\-paid\ rinkball\ credit\ benefit|company\-paid\ rinkball\ credit\ benefits|company\-paid\ rinkball\ credit\ benefit\ program|exclusive\ rinkball\ credit\ benefit|exclusive\ rinkball\ credit\ benefits|exclusive\ rinkball\ credit\ benefit\ program|premium\ rinkball\ credit\ benefit|premium\ rinkball\ credit\ benefits|premium\ rinkball\ credit\ benefit\ program|rinkball\ credit\ benefit\ after\ probation|rinkball\ credit\ benefits\ after\ probation|rinkball\ credit\ benefit\ for\ part\-time\ employees|rinkball\ credit\ benefits\ for\ part\-time\ employees|rinkball\ credit\ benefit\ for\ full\-time\ employees|rinkball\ credit\ benefits\ for\ full\-time\ employees|rinkball\ credit\ benefit\?\?|rinkball\ credit\ benefits\?\?|rinkball\ credit\ benefits!\?|rinkball\ credit\ benefit\ for\ customers|rinkball\ credit\ benefits\ for\ customers|rinkball\ credit\ benefit\ for\ clients|rinkball\ credit\ benefits\ for\ clients|rinkball\ credit\ benefits\ for\ members|rinkball\ credit\ benefit\ for\ subscribers|rinkball\ credit\ benefits\ for\ subscribers|rinkball\ credit\ benefit\ for\ patrons|rinkball\ credit\ benefits\ for\ patrons|rinkball\ credit\ benefit\ for\ shoppers|rinkball\ credit\ benefits\ for\ shoppers|rinkball\ credit\ benefit\ for\ buyers|rinkball\ credit\ benefits\ for\ buyers|rinkball\ credit\ benefit\ for\ users|rinkball\ credit\ benefits\ for\ users|rinkball\ credit\ benefit\ studio|rinkball\ credit\ benefits\ studio|rinkball\ credit\ benefit\ gymnasium|rinkball\ credit\ benefits\ gymnasium|rinkball\ credit\ benefit\ courtyard|rinkball\ credit\ benefits\ courtyard|rinkball\ credit\ benefit\ garden|rinkball\ credit\ benefits\ garden|rinkball\ credit\ benefit\ rooftop|rinkball\ credit\ benefits\ rooftop|rinkball\ credit\ benefit\ clubhouse|rinkball\ credit\ benefits\ clubhouse|rinkball\ credit\ benefit\ lodge|rinkball\ credit\ benefits\ lodge|rinkball\ credit\ benefit\ resort|rinkball\ credit\ benefits\ resort|rinkball\ credit\ benefit\ \$5000|rinkball\ credit\ benefits\ \$5000|rinkball\ credit\ benefit\ worth\ \$5000|rinkball\ credit\ benefits\ worth\ \$5000|rinkball\ credit\ benefit\ up\ to\ \$5000|rinkball\ credit\ benefits\ up\ to\ \$5000|rinkball\ credit\ benefit\ \$925|rinkball\ credit\ benefits\ \$925|rinkball\ credit\ benefit\ \$975|rinkball\ credit\ benefits\ \$975|rinkball\ credit\ benefit\ per\ annum|rinkball\ credit\ benefits\ per\ annum|rinkball\ credit\ benefit\ each\ trimester|rinkball\ credit\ benefits\ each\ trimester|rinkball\ credit\ benefit\ per\ trimester|rinkball\ credit\ benefits\ per\ trimester|rinkball\ credit\ benefit\ every\ academic\ year|rinkball\ credit\ benefits\ every\ academic\ year|rinkball\ credit\ benefit\ each\ academic\ year|rinkball\ credit\ benefits\ each\ academic\ year|claim\ rinkball\ credit\ benefit|claim\ rinkball\ credit\ benefits|redeem\ rinkball\ credit\ benefit|redeem\ rinkball\ credit\ benefits|unlock\ rinkball\ credit\ benefit|unlock\ rinkball\ credit\ benefits|access\ rinkball\ credit\ benefit|access\ rinkball\ credit\ benefits|explore\ rinkball\ credit\ benefit|explore\ rinkball\ credit\ benefits|discover\ rinkball\ credit\ benefit|discover\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ \&\ bonuses|rinkball\ credit\ benefits\ \&\ bonuses|rinkball\ credit\ benefit\ \+\ bonuses|rinkball\ credit\ benefits\ \+\ bonuses|rinkball\ credit\ benefit\ \&\ offers|rinkball\ credit\ benefits\ \&\ offers|rinkball\ credit\ benefit\ \+\ offers|rinkball\ credit\ benefits\ \+\ offers|rinkball\ credit\ benefit\ \&\ deals|rinkball\ credit\ benefits\ \&\ deals|rinkball\ credit\ benefit\ \+\ deals|rinkball\ credit\ benefits\ \+\ deals|《rinkball\ credit\ benefit》|《rinkball\ credit\ benefits》|「rinkball\ credit\ benefit」|「rinkball\ credit\ benefits」|【rinkball\ credit\ benefit】|【rinkball\ credit\ benefits】|rinkball\ credit\ benefit%|rinkball\ credit\ benefits%|amazing\ rinkball\ credit\ benefit|amazing\ rinkball\ credit\ benefits|amazing\ rinkball\ credit\ benefit\ program|wonderful\ rinkball\ credit\ benefit|wonderful\ rinkball\ credit\ benefits|wonderful\ rinkball\ credit\ benefit\ program|outstanding\ rinkball\ credit\ benefit|outstanding\ rinkball\ credit\ benefits|outstanding\ rinkball\ credit\ benefit\ program|exceptional\ rinkball\ credit\ benefit|exceptional\ rinkball\ credit\ benefits|exceptional\ rinkball\ credit\ benefit\ program|special\ rinkball\ credit\ benefit|special\ rinkball\ credit\ benefits|special\ rinkball\ credit\ benefit\ program|unique\ rinkball\ credit\ benefit|unique\ rinkball\ credit\ benefits|unique\ rinkball\ credit\ benefit\ program|\$200\ rinkball\ credit\ benefit|\$200\ rinkball\ credit\ benefits|\$500\ rinkball\ credit\ benefit|\$500\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ up\ to\ \$500|rinkball\ credit\ benefits\ up\ to\ \$500|rinkball\ credit\ benefit\ on\ fridays|rinkball\ credit\ benefits\ on\ fridays|rinkball\ credit\ benefit\ on\ weekends|rinkball\ credit\ benefits\ on\ weekends|rinkball\ credit\ benefit\ every\ friday|rinkball\ credit\ benefit\ each\ friday|rinkball\ credit\ benefit\ for\ athletes|rinkball\ credit\ benefits\ for\ athletes|rinkball\ credit\ benefit\ for\ players|rinkball\ credit\ benefits\ for\ players|rinkball\ credit\ benefit\ for\ coaches|rinkball\ credit\ benefits\ for\ coaches|rinkball\ credit\ benefit\ for\ referees|rinkball\ credit\ benefits\ for\ referees|rinkball\ credit\ benefit\ for\ spectators|rinkball\ credit\ benefits\ for\ spectators|rinkball\ credit\ benefit\ for\ fans|rinkball\ credit\ benefits\ for\ fans|rinkball\ credit\ benefit\ for\ supporters|rinkball\ credit\ benefits\ for\ supporters|rinkball\ credit\ benefit\ field|rinkball\ credit\ benefits\ field|rinkball\ credit\ benefit\ court|rinkball\ credit\ benefits\ court|rinkball\ credit\ benefit\ pitch|rinkball\ credit\ benefits\ pitch|rinkball\ credit\ benefit\ rink|rinkball\ credit\ benefits\ rink|rinkball\ credit\ benefit\ pool|rinkball\ credit\ benefits\ pool|rinkball\ credit\ benefit\ track|rinkball\ credit\ benefits\ track|rinkball\ credit\ benefit\ trail|rinkball\ credit\ benefits\ trail|rinkball\ credit\ benefit\ beach|rinkball\ credit\ benefits\ beach|rinkball\ credit\ benefit\ \$5500|rinkball\ credit\ benefits\ \$5500|rinkball\ credit\ benefit\ worth\ \$5500|rinkball\ credit\ benefits\ worth\ \$5500|rinkball\ credit\ benefit\ up\ to\ \$5500|rinkball\ credit\ benefits\ up\ to\ \$5500|rinkball\ credit\ benefit\ \$1025|rinkball\ credit\ benefits\ \$1025|rinkball\ credit\ benefit\ \$1075|rinkball\ credit\ benefits\ \$1075|rinkball\ credit\ benefit\ each\ season|rinkball\ credit\ benefits\ each\ season|rinkball\ credit\ benefit\ per\ season|rinkball\ credit\ benefits\ per\ season|rinkball\ credit\ benefit\ every\ term|rinkball\ credit\ benefits\ every\ term|rinkball\ credit\ benefit\ each\ term|rinkball\ credit\ benefits\ each\ term|rinkball\ credit\ benefit\ per\ term|rinkball\ credit\ benefits\ per\ term|join\ rinkball\ credit\ benefit|join\ rinkball\ credit\ benefits|try\ rinkball\ credit\ benefit|try\ rinkball\ credit\ benefits|book\ rinkball\ credit\ benefit|book\ rinkball\ credit\ benefits|reserve\ rinkball\ credit\ benefit|reserve\ rinkball\ credit\ benefits|schedule\ rinkball\ credit\ benefit|schedule\ rinkball\ credit\ benefits|attend\ rinkball\ credit\ benefit|attend\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ \&\ prizes|rinkball\ credit\ benefits\ \&\ prizes|rinkball\ credit\ benefit\ \+\ prizes|rinkball\ credit\ benefits\ \+\ prizes|rinkball\ credit\ benefit\ \&\ gifts|rinkball\ credit\ benefits\ \&\ gifts|rinkball\ credit\ benefit\ \+\ gifts|rinkball\ credit\ benefits\ \+\ gifts|rinkball\ credit\ benefit\ \&\ treats|rinkball\ credit\ benefits\ \&\ treats|rinkball\ credit\ benefit\ \+\ treats|rinkball\ credit\ benefits\ \+\ treats|〔rinkball\ credit\ benefit〕|〔rinkball\ credit\ benefits〕|『rinkball\ credit\ benefit』|『rinkball\ credit\ benefits』|rinkball\ credit\ benefit_|rinkball\ credit\ benefits_|rinkball\ credit\ benefit>|rinkball\ credit\ benefits>|our\ weekly\ rinkball\ credit\ benefit|our\ weekly\ rinkball\ credit\ benefits|our\ monthly\ rinkball\ credit\ benefit|our\ monthly\ rinkball\ credit\ benefits|rinkball\ credit\ benefits\ of\ \$75|weekly\ rinkball\ credit\ benefits\ package|rinkball\ credit\ benefit\ for\ casual\ staff|rinkball\ credit\ benefits\ for\ casual\ staff|rinkball\ credit\ benefit\ for\ agency\ staff|rinkball\ credit\ benefits\ for\ agency\ staff|rinkball\ credit\ benefit\ for\ associates|rinkball\ credit\ benefits\ for\ associates|rinkball\ credit\ benefit\ for\ consultants|rinkball\ credit\ benefits\ for\ consultants|rinkball\ credit\ benefit\ for\ bar\ staff|rinkball\ credit\ benefits\ for\ bar\ staff|rinkball\ credit\ benefit\ for\ leadership|rinkball\ credit\ benefits\ for\ leadership|rinkball\ credit\ benefit\ for\ supervisors|rinkball\ credit\ benefits\ for\ supervisors|rinkball\ credit\ benefit\ of\ 200\ dollars|rinkball\ credit\ benefits\ of\ 200\ dollars|rinkball\ credit\ benefit\ for\ employees\ only|rinkball\ credit\ benefits\ for\ employees\ only|rinkball\ credit\ benefit\ up\ to\ \$50|rinkball\ credit\ benefits\ up\ to\ \$50|rinkball\ credit\ benefit\ \$50|rinkball\ credit\ benefits\ \$50|rinkball\ credit\ benefit\ \-\ free|rinkball\ credit\ benefits\ \-\ free|rinkball\ credit\ benefit\ starting\ now|rinkball\ credit\ benefits\ starting\ now|unlimited\ rinkball\ credit\ benefit|unlimited\ rinkball\ credit\ benefits|unlimited\ rinkball\ credit\ benefit\ program|full\ rinkball\ credit\ benefit|full\ rinkball\ credit\ benefits|full\ rinkball\ credit\ benefit\ program|comprehensive\ rinkball\ credit\ benefit|comprehensive\ rinkball\ credit\ benefits|comprehensive\ rinkball\ credit\ benefit\ program|onsite\ rinkball\ credit\ benefit|onsite\ rinkball\ credit\ benefits|onsite\ rinkball\ credit\ benefit\ program|on\-site\ rinkball\ credit\ benefit|on\-site\ rinkball\ credit\ benefits|on\-site\ rinkball\ credit\ benefit\ program|rinkball\ credit\ benefit\ programme|rinkball\ credit\ benefits\ programme|rinkball\ credit\ benefit\ programmes|rinkball\ credit\ benefit\ \(annual\)|rinkball\ credit\ benefits\ \(annual\)|rinkball\ credit\ benefit\ covered|rinkball\ credit\ benefits\ covered|rinkball\ credit\ benefit\ upon\ joining|rinkball\ credit\ benefits\ upon\ joining|rinkball\ credit\ benefit\ on\ joining|rinkball\ credit\ benefit\ when\ you\ join|rinkball\ credit\ benefit\ program:|rinkball\ credit\ benefit\ program\?|rinkball\ credit\ benefits\ program:|\*\*rinkball\ credit\ benefit\ program\*\*|\*rinkball\ credit\ benefit\ program\*|rinkball\ credit\ benefit\ deals|rinkball\ credit\ benefit\ offers|rinkball\ credit\ benefits\ deals|rinkball\ credit\ benefits\ offers|rinkball\ credit\ benefit\ included\?|rinkball\ credit\ benefits\ included\?|rinkball\ credit\ benefit\ guaranteed|rinkball\ credit\ benefits\ guaranteed|rinkball\ credit\ benefit\ on\ us|rinkball\ credit\ benefits\ on\ us|rinkball\ credit\ benefit\ too|rinkball\ credit\ benefits\ too|rinkball\ credit\ benefit\ in\ pay|rinkball\ credit\ benefits\ in\ pay|rinkball\ credit\ benefit\ \(level\ 2\)|rinkball\ credit\ benefits\ \(level\ 2\)|rinkball\ credit\ benefit\ level\ 2|rinkball\ credit\ benefits\ level\ 2|rinkball\ credit\ benefit\ \(level\ 3\)|rinkball\ credit\ benefit\ level\ 3|rinkball\ credit\ benefit\ \(optional\)|rinkball\ credit\ benefits\ \(optional\)|rinkball\ credit\ benefit\ \(voluntary\)|rinkball\ credit\ benefits\ \(voluntary\)|rinkball\ credit\ benefit\ \(elective\)|rinkball\ credit\ benefits\ \(elective\)|rinkball\ credit\ benefit\ \(extra\)|rinkball\ credit\ benefits\ \(extra\)|rinkball\ credit\ benefit\ \(bonus\)|rinkball\ credit\ benefits\ \(bonus\)|rinkball\ credit\ benefit\ \(additional\)|rinkball\ credit\ benefits\ \(additional\)|rinkball\ credit\ benefit\ \(available\)|rinkball\ credit\ benefits\ \(available\)|rinkball\ credit\ benefit\ \(offered\)|rinkball\ credit\ benefits\ \(offered\)|rinkball\ credit\ benefit\ \(provided\)|rinkball\ credit\ benefits\ \(provided\)|rinkball\ credit\ benefit\ \(complimentary\)|rinkball\ credit\ benefits\ \(complimentary\)|rinkball\ credit\ benefit\ \(free\ of\ charge\)|rinkball\ credit\ benefits\ \(free\ of\ charge\)|rinkball\ credit\ benefit\ \(at\ no\ cost\)|rinkball\ credit\ benefits\ \(at\ no\ cost\)|rinkball\ credit\ benefit\ \(where\ applicable\)|rinkball\ credit\ benefits\ \(where\ applicable\)|rinkball\ credit\ benefit\ \(subject\ to\ availability\)|rinkball\ credit\ benefits\ \(subject\ to\ availability\)|rinkball\ credit\ benefit\ \(terms\ apply\)|rinkball\ credit\ benefits\ \(terms\ apply\)|rinkball\ credit\ benefit\ optional|rinkball\ credit\ benefits\ optional|optional\ rinkball\ credit\ benefit|optional\ rinkball\ credit\ benefits|rinkball\ credit\ optional\ benefit|rinkball\ credit\ optional\ benefits|rinkball\ credit\ benefit\ as\ an\ extra|rinkball\ credit\ benefits\ as\ an\ extra|rinkball\ credit\ benefit\ as\ a\ bonus|rinkball\ credit\ benefits\ as\ a\ bonus|rinkball\ credit\ benefit\ where\ applicable|rinkball\ credit\ benefits\ where\ applicable|rinkball\ credit\ benefit\ subject\ to\ availability|rinkball\ credit\ benefits\ subject\ to\ availability|rinkball\ credit\ benefit\ terms\ apply|rinkball\ credit\ benefits\ terms\ apply|rinkball\ credit\ benefit\ at\ no\ extra\ cost|rinkball\ credit\ benefits\ at\ no\ extra\ cost|rinkball\ credit\ benefit\ free\ of\ charge|rinkball\ credit\ benefits\ free\ of\ charge|rinkball\ credit\ benefit\ at\ no\ charge|rinkball\ credit\ benefits\ at\ no\ charge|rinkball\ credit\ benefit\ as\ part\ of\ compensation|rinkball\ credit\ benefits\ as\ part\ of\ compensation|rinkball\ credit\ benefit\ available\ now|rinkball\ credit\ benefits\ available\ now|rinkball\ credit\ benefit\ to\ employees|rinkball\ credit\ benefits\ to\ employees|rinkball\ credit\ benefit\ offering|rinkball\ credit\ benefits\ offering|rinkball\ credit\ benefit\ as\ well|rinkball\ credit\ benefits\ as\ well|rinkball\ credit\ benefit\ daily|rinkball\ credit\ benefits\ daily|rinkball\ credit\ benefit\ at\ work|rinkball\ credit\ benefits\ at\ work|rinkball\ credit\ benefit\ on\ site|rinkball\ credit\ benefits\ on\ site|rinkball\ credit\ benefit\ program\ at\ work|rinkball\ credit\ benefit\ program\ on\ site|rinkball\ credit\ benefit—included|rinkball\ credit\ benefits—included|rinkball\ credit\ benefit\ \&\ program|rinkball\ credit\ benefits\ \&\ program|rinkball\ credit\ benefit\ \(no\ cost\)|rinkball\ credit\ benefits\ \(no\ cost\)|rinkball\ credit\ benefit\ for\ the\ season|rinkball\ credit\ benefits\ for\ the\ season|rinkball\ credit\ benefit\ annual|rinkball\ credit\ benefits\ annual|eligible\ for\ rinkball\ credit\ benefit|eligible\ for\ rinkball\ credit\ benefits|rinkball\ credit\ benefit\ eligible|rinkball\ credit\ benefits\ eligible|free\ rinkball\ credit\ benefit\ \(optional\)|free\ rinkball\ credit\ benefits\ \(optional\)|rinkball\ credit\ benefit\ \(perk\)|rinkball\ credit\ benefits\ \(perk\)|rinkball\ credit\ benefit\ \(yearly\)|rinkball\ credit\ benefits\ \(yearly\)|rinkball\ credit\ benefit\ \(seasonal\)|rinkball\ credit\ benefits\ \(seasonal\)|rinkball\ credit\ benefit\ \(unlimited\)|rinkball\ credit\ benefits\ \(unlimited\)|rinkball\ credit\ benefit\ \(for\ all\)|rinkball\ credit\ benefits\ \(for\ all\)|rinkball\ credit\ benefit\ \(season\)|rinkball\ credit\ benefits\ \(season\)|rinkball\ credit\ benefit\ for\ cousin|rinkball\ credit\ benefits\ for\ cousin|rinkball\ credit\ benefit\ for\ son|rinkball\ credit\ benefits\ for\ son|rinkball\ credit\ benefit\ for\ daughter|rinkball\ credit\ benefits\ for\ daughter|rinkball\ credit\ benefit\ for\ brother|rinkball\ credit\ benefits\ for\ brother|rinkball\ credit\ benefit\ for\ sister|rinkball\ credit\ benefits\ for\ sister|rinkball\ credit\ benefit\ for\ husband|rinkball\ credit\ benefits\ for\ husband|rinkball\ credit\ benefit\ for\ wife|rinkball\ credit\ benefits\ for\ wife|rinkball\ credit\ benefit\ for\ niece|rinkball\ credit\ benefits\ for\ niece|rinkball\ credit\ benefit\ for\ nephew|rinkball\ credit\ benefits\ for\ nephew|rinkball\ credit\ benefit\ for\ uncle|rinkball\ credit\ benefits\ for\ uncle|rinkball\ credit\ benefit\ for\ aunt|rinkball\ credit\ benefits\ for\ aunt|rinkball\ credit\ benefit\ for\ grandchild|rinkball\ credit\ benefits\ for\ grandchild|rinkball\ credit\ benefit\ for\ sibling|rinkball\ credit\ benefits\ for\ sibling|rinkball\ credit\ benefit\ for\ parent|rinkball\ credit\ benefits\ for\ parent|rinkball\ credit\ benefit\ for\ mother|rinkball\ credit\ benefits\ for\ mother|rinkball\ credit\ benefit\ for\ father|rinkball\ credit\ benefits\ for\ father|rinkball\ credit\ benefit\ for\ child|rinkball\ credit\ benefits\ for\ child|rinkball\ credit\ benefit\ for\ spouse|rinkball\ credit\ benefits\ for\ spouse|rinkball\ credit\ benefit\ for\ partner|rinkball\ credit\ benefits\ for\ partner|rinkball\ credit\ benefit\ for\ dependent|rinkball\ credit\ benefits\ for\ dependent|rinkball\ credit\ benefit\ for\ retiree|rinkball\ credit\ benefits\ for\ retiree|rinkball\ credit\ benefit\ for\ veteran|rinkball\ credit\ benefits\ for\ veteran|rinkball\ credit\ benefit\ for\ senior|rinkball\ credit\ benefits\ for\ senior|rinkball\ credit\ benefit\ for\ grandparent|rinkball\ credit\ benefits\ for\ grandparent|rinkball\ credit\ benefit\ for\ toddler|rinkball\ credit\ benefits\ for\ toddler|rinkball\ credit\ benefit\ for\ infant|rinkball\ credit\ benefits\ for\ infant|rinkball\ credit\ benefit\ for\ baby|rinkball\ credit\ benefits\ for\ baby|rinkball\ credit\ benefit\ for\ teen|rinkball\ credit\ benefits\ for\ teen|rinkball\ credit\ benefit\ for\ teenager|rinkball\ credit\ benefits\ for\ teenager|rinkball\ credit\ benefit\ for\ adult|rinkball\ credit\ benefits\ for\ adult|rinkball\ credit\ benefit\ for\ woman|rinkball\ credit\ benefits\ for\ woman|rinkball\ credit\ benefit\ for\ man|rinkball\ credit\ benefits\ for\ man|rinkball\ credit\ benefit\ for\ girl|rinkball\ credit\ benefits\ for\ girl|rinkball\ credit\ benefit\ for\ boy|rinkball\ credit\ benefits\ for\ boy)[.!)]?$/.test(x));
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
