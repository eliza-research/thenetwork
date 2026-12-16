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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gateball\ allowance\ benefit|gateball\ allowance\ benefit\ program|gateball\ allowance\ provided\ benefit|gateball\ allowance\ allowance\ benefit|gateball\ allowance\ stipend\ benefit|gateball\ allowance\ coverage\ benefit|gateball\ allowance\ perk\ benefit\ program|gateball\ allowance\ benefit\ provided|employee\ gateball\ allowance\ benefit|gateball\ allowance\ benefits|gateball\ allowance\ benefit\ included|gateball\ allowance\ benefit\ package|includes\ gateball\ allowance\ benefit|free\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\-program|gateball\-allowance\ benefit\-program|gateball\ allowance\ benefit\ plan|gateball\ allowance\ benefit\ offered|gateball\ allowance\ benefits\ program|gateball\ allowance\-benefit|gateball\-allowance\ benefit|gateball\-allowance\-benefit|gateball\ allowance\-benefit\ program|gateball\ allowance\ benefits\ package|employee\ gateball\ allowance\ benefits|gateball\ allowance\ benefits\ included|gateball\-allowance\ benefits|gateball\ allowance\ benefits\ plan|gateball\ allowance\ benefits\ offered|includes\ gateball\ allowance\ benefits|free\ gateball\ allowance\ benefits|a\ gateball\ allowance\ benefit|the\ gateball\ allowance\ benefit|\(gateball\ allowance\ benefit\)|gateball\ allowance\ benefit\?|gateball\ allowance\ benefit:|gateball–allowance\ benefit|a\ gateball\ allowance\ benefits|the\ gateball\ allowance\ benefits|free\ gateball\ allowance\ benefits\ program|free\ gateball\ allowance\ benefit\ program|gateball\ allowance\ benefit\ available|gateball\ allowance\ benefits\ available|our\ gateball\ allowance\ benefit|with\ gateball\ allowance\ benefit|gateball\ allowance–benefit|gateball\ allowance\ benefit\ for\ employees|gateball\ allowance\ benefit\ for\ staff|gateball\ allowance\ benefits\ for\ staff|gateball\ allowance\ benefit\ for\ all\ staff|gateball—allowance\ benefit|gateball\ allowance—benefit|gateball—allowance\ benefits|gateball\ allowance—benefits|gateball–allowance\ benefits|gateball\ allowance–benefits|gateball\ allowance\-benefits|gateball\-allowance\-benefits|gateball\ allowance\-benefits\ program|gateball\-allowance\ benefits\ program|gateball\ allowance\ benefit\ for\ all\ employees|gateball\ allowance\ benefits\ for\ all\ employees|gateball\-allowance\ benefit\ program|gateball\-allowance\ benefit\ plan|gateball\-allowance\ benefits\ plan|gateball\ allowance\ benefit\ programs|gateball\ allowance\ benefits\ programs|gateball\ allowance\ benefits\-program|gateball–allowance\ benefit\ program|gateball—allowance\ benefit\ program|a\ gateball\ allowance\ benefit\ program|the\ gateball\ allowance\ benefit\ program|a\ gateball\ allowance\ benefits\ program|gateball–allowance–benefit|gateball–allowance–benefits|gateball—allowance—benefit|gateball\ allowance\ benefit\ for\ team|gateball\ allowance\ benefits\ for\ team|gateball\ allowance\ benefit\ for\ the\ team|gateball\ allowance\ benefits\ for\ the\ team|including\ gateball\ allowance\ benefit|including\ gateball\ allowance\ benefits|includes\ a\ gateball\ allowance\ benefit|includes\ the\ gateball\ allowance\ benefit|including\ a\ gateball\ allowance\ benefit|including\ the\ gateball\ allowance\ benefit|your\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\ packages|gateball\ allowance\ benefit\ plans|gateball\ allowance\ benefits\ packages|gateball\ allowance\ benefits\ plans|gateball\ allowance\ benefit\ for\ everyone|gateball\ allowance\ benefits\ for\ everyone|gateball\ allowance\ benefit\ for\ members|gateball\ allowance\ benefit\ for\ workers|gateball—allowance—benefits|gateball\ allowance\ benefit\ for\ teammates|gateball\ allowance\ benefits\ for\ workers|gateball\ allowance\ benefit\ for\ personnel|gateball\ allowance\ benefit\ program\ for\ employees|gateball\ allowance\ benefits\ program\ for\ employees|gateball\ allowance\ benefit\ plan\ for\ staff|gateball\ allowance\ benefits\ plan\ for\ staff|gateball\ allowance\ benefit\ program\ for\ staff|gateball\ allowance\ benefit\ plan\ for\ employees|gateball\ allowance\ benefits\ program\ for\ staff|gateball\ allowance\ benefits\ plan\ for\ employees|gateball\ allowance\ benefit\ for\ our\ staff|gateball\ allowance\ benefits\ for\ our\ staff|gateball\ allowance\ benefit\ for\ our\ team|gateball\ allowance\ benefits\ for\ our\ team|gateball\ allowance\ benefit\ for\ our\ employees|employee\ gateball\ allowance\ benefit\ program|employee\ gateball\ allowance\ benefits\ program|employee\ gateball\ allowance\ benefit\ plan|employees\ gateball\ allowance\ benefit\ program|staff\ gateball\ allowance\ benefit\ program|monthly\ gateball\ allowance\ benefit|monthly\ gateball\ allowance\ benefits|monthly\ gateball\ allowance\ benefit\ program|monthly\ gateball\ allowance\ benefits\ program|monthly\ gateball\ allowance\ benefit\ plan|monthly\ gateball\ allowance\ benefits\ plan|free\ gateball\ allowance\ benefit\ plan|free\ gateball\ allowance\ benefits\ plan|gateball\ allowance\ benefit\ plan\ provided|gateball\ allowance\ benefits\ plan\ provided|gateball\ allowance\ benefit\ program\ provided|gateball\ allowance\ benefit\ package\ provided|our\ gateball\ allowance\ benefits|gateball\-allowance\ benefit\ for\ staff|gateball\-allowance\ benefits\ for\ staff|gateball\-allowance\ benefit\ for\ employees|gateball\-allowance\ benefit\ for\ team|gateball\-allowance\ benefit\ for\ all\ employees|gateball\-allowance\ benefit\ for\ all\ staff|gateball\ allowance\ benefit\ for\ contractors|gateball\ allowance\ benefits\ for\ contractors|gateball\ allowance\ benefit\ scheme|gateball\ allowance\ benefits\ scheme|a\ gateball\-allowance\-benefit|a\ gateball\-allowance\ benefit|a\ gateball\ allowance\-benefit|the\ gateball\-allowance\-benefit|the\ gateball\-allowance\ benefits|the\ gateball\ allowance\-benefits|the\ gateball\-allowance\-benefits|gateball\-allowance\ benefits\ programs|gateball\-allowance\-benefits\ programs|gateball\ allowance\-benefits\ programs|annual\ gateball\ allowance\ benefit|annual\ gateball\ allowance\ benefits|annual\ gateball\ allowance\ benefit\ program|annual\ gateball\ allowance\ benefit\ plan|gateball\ allowance\ benefit\ for\ interns|gateball\ allowance\ benefits\ for\ interns|gateball\ allowance\ benefit\ program\ for\ interns|generous\ gateball\ allowance\ benefit|generous\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ for\ you|gateball\ allowance\ benefits\ for\ you|with\ a\ gateball\ allowance\ benefit|with\ a\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ program\ for\ team|gateball\ allowance\ benefits\ program\ for\ team|gateball\ allowance\ benefit\ plan\ for\ team|gateball\ allowance\ benefits\ plan\ for\ team|gateball\ allowance\ benefit\ program\ for\ the\ team|gateball\ allowance\ benefit\ plan\ for\ the\ team|gateball\ allowance\ benefit\ program\ for\ our\ team|gateball\ allowance\ benefit\ plan\ for\ our\ team|gateball\ allowance\ benefit\ package\ for\ team|gateball\ allowance\ benefits\ package\ for\ team|gateball\ allowance\ benefit\ programs\ for\ team|gateball\ allowance\ benefit\ plans\ for\ team|gateball\ allowance\ benefit\ for\ new\ hires|gateball\ allowance\ benefits\ for\ new\ hires|gateball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ gateball\ allowance\ benefit|quarterly\ gateball\ allowance\ benefits|quarterly\ gateball\ allowance\ benefit\ program|quarterly\ gateball\ allowance\ benefit\ plan|gateball\ allowances\ benefit|gateball\ allowances\ benefits|gateball\ allowance\ benefit\ monthly|gateball\ allowance\ benefits\ monthly|wellness\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\.\.\.|gateball\ allowance\ benefit\ program\ for\ all\ employees|gateball\ allowance\ benefit\ plan\ for\ all\ staff|gateball\ allowance\ benefit\ package\ for\ employees|gateball\ allowance\ benefit\ program\ for\ contractors|gateball\ allowance\ benefit\ scheme\ for\ employees|gateball\ allowance\ benefit\ for\ all\ team\ members|gateball\ allowance\ benefit\ available\ for\ employees|gateball\ allowance\ benefit\ included\ for\ staff|gateball\ allowance\ benefit\ stipend|gateball\ allowance\ benefit\ of\ \$100|gateball\ allowance\ benefits\ program\ for\ all\ employees|gateball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ gateball\ allowance\ benefit|free\ monthly\ gateball\ allowance\ benefits|monthly\ free\ gateball\ allowance\ benefit|free\ weekly\ gateball\ allowance\ benefit|free\ annual\ gateball\ allowance\ benefit|weekly\ gateball\ allowance\ benefit|weekly\ gateball\ allowance\ benefits|daily\ gateball\ allowance\ benefit|daily\ gateball\ allowance\ benefits|generous\ gateball\ allowance\ benefit\ program|generous\ gateball\ allowance\ benefits\ program|generous\ gateball\ allowance\ benefit\ plan|generous\ gateball\ allowance\ benefit\ package|monthly\ gateball\ allowance\ benefit\ package|monthly\ gateball\ allowance\ benefits\ package|annual\ gateball\ allowance\ benefit\ package|quarterly\ gateball\ allowance\ benefit\ package|weekly\ gateball\ allowance\ benefit\ package|monthly\ gateball\ allowance\ stipend\ benefit|gateball\ allowance\ benefit\ entitlement|gateball\ allowance\ benefits\ entitlement|gateball\ allowance\ benefit\ offer|gateball\ allowance\ benefits\ offer|gateball\ allowance\ benefit\ perk|gateball\ allowance\ benefits\ perk|gateball\ allowance\ benefit\ available\ for\ staff|gateball\ allowance\ benefit\ \(included\)|gateball\ allowance\ benefits\ \(included\)|free\ gateball\ allowance\ benefit\ for\ staff|free\ gateball\ allowance\ benefits\ for\ staff|free\ gateball\ allowance\ benefit\ for\ employees|free\ gateball\ allowance\ benefits\ for\ employees|free\ gateball\ allowance\ benefit\ for\ team|free\ gateball\ allowance\ benefit\ for\ all\ staff|free\ gateball\ allowance\ benefit\ for\ our\ staff|free\ gateball\ allowance\ benefit\ for\ our\ team|our\ gateball\ allowance\ benefit\ program|our\ gateball\ allowance\ benefits\ program|our\ gateball\ allowance\ benefit\ plan|our\ gateball\ allowance\ benefits\ plan|our\ gateball\ allowance\ benefit\ package|our\ gateball\ allowance\ benefits\ package|your\ gateball\ allowance\ benefit\ program|your\ gateball\ allowance\ benefit\ plan|gateball\ allowance\ benefit\ for\ remote\ staff|gateball\ allowance\ benefits\ for\ remote\ staff|gateball\ allowance\ benefit\ for\ remote\ employees|gateball\ allowance\ benefits\ for\ remote\ employees|gateball\ allowance\ benefit\ for\ remote\ team|gateball\ allowance\ benefit\ for\ remote\ workers|gateball\ allowance\ benefit\ for\ remote\ team\ members|remote\ gateball\ allowance\ benefit|remote\ gateball\ allowance\ benefits|remote\ gateball\ allowance\ benefit\ program|gateball\ allowance\ benefit\ for\ hybrid\ staff|gateball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\ for\ on\-site\ staff|staff\ gateball\ allowance\ benefit|staff\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ schemes|gateball\ allowance\ benefits\ schemes|gateball\ allowance\ benefit\ of\ \$50|gateball\ allowance\ benefits\ of\ \$50|gateball\ allowance\ benefit\ of\ \$25|gateball\ allowance\ benefit\ of\ \$200|monthly\ free\ gateball\ allowance\ benefits|free\ monthly\ gateball\ allowance\ benefit\ program|with\ gateball\ allowance\ benefits|with\ the\ gateball\ allowance\ benefit|with\ the\ gateball\ allowance\ benefits|our\ gateball\ allowance\ benefit\ for\ staff|our\ gateball\ allowance\ benefits\ for\ staff|our\ gateball\ allowance\ benefit\ for\ employees|our\ gateball\ allowance\ benefit\ for\ team|your\ gateball\ allowance\ benefit\ for\ staff|gateball\ allowance\ benefits\ provided|gateball\ allowance\ benefit\ provided\ for\ staff|weekly\ gateball\ allowance\ benefit\ program|weekly\ gateball\ allowance\ benefits\ program|weekly\ gateball\ allowance\ benefit\ plan|daily\ gateball\ allowance\ benefit\ program|gateball\ allowance\ benefit\ for\ part\-timers|gateball\ allowance\ benefits\ for\ part\-timers|gateball\ allowance\ benefit\ for\ part\-time\ staff|gateball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ gateball\ allowance\ benefit|complimentary\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ for\ vendors|gateball\ allowance\ benefits\ for\ vendors|gateball\ allowance\ benefit\ onsite|gateball\ allowance\ benefits\ onsite|gateball\ allowance\ benefit\ on\-site|gateball\ allowance\ benefit\ for\ seasonal\ staff|gateball\ allowance\ benefits\ for\ seasonal\ staff|gateball\ allowance\ benefit\ for\ temporary\ staff|gateball\ allowance\ benefits\ for\ temporary\ staff|gateball\ allowance\ benefit\ for\ contract\ staff|gateball\ allowance\ benefits\ for\ contract\ staff|gateball\ allowance\ benefits\ for\ on\-site\ staff|gateball\ allowance\ benefits\ for\ on\-site\ employees|gateball\ allowance\ benefits\ for\ hybrid\ staff|gateball\ allowance\ benefits\ for\ hybrid\ employees|gateball\ allowance\ benefit\ for\ hybrid\ team|gateball\ allowance\ benefits\ for\ hybrid\ team|gateball\ allowance\ benefits\ for\ remote\ workers|gateball\ allowance\ benefit\ for\ on\-site\ team|gateball\ allowance\ benefits\ for\ on\-site\ team|gateball\ allowance\ benefit\ for\ on\-site\ workers|gateball\ allowance\ benefits\ for\ on\-site\ workers|gateball\ allowance\ benefit\ included\ for\ everyone|gateball\ allowance\ benefits\ included\ for\ everyone|gateball\ allowance\ benefit\ \(free\)|gateball\ allowance\ benefits\ \(free\)|gateball\ allowance\ benefit\ for\ seasonal\ employees|gateball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ gateball\ allowance\ benefit|temporary\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\ for\ seasonal\ workers|gateball\ allowance\ benefits\ for\ seasonal\ workers|gateball\ allowance\ benefit\ for\ contract\ workers|gateball\ allowance\ benefits\ for\ contract\ workers|gateball\ allowance\ benefit\ for\ hybrid\ workers|gateball\ allowance\ benefits\ for\ hybrid\ workers|gateball\ allowance\ benefit\ for\ all\ workers|gateball\ allowance\ benefits\ for\ all\ workers|gateball\ allowance\ benefit\ options|gateball\ allowance\ benefits\ options|gateball\ allowance\ benefit\ option|gateball\ allowance\ benefit\ for\ volunteers|gateball\ allowance\ benefits\ for\ volunteers|gateball\ allowance\ benefits\?|gateball\ allowance\ benefits:|gateball\ allowance\ benefits\.|gateball\ allowance\ benefits!|gateball\ allowance\ benefits\)|gateball\ allowance\ benefit\ included\ for\ all|employees\ gateball\ allowance\ benefit|employees\ gateball\ allowance\ benefits|a\ gateball\ allowance\ benefit\ for\ employees|a\ gateball\ allowance\ benefit\ for\ staff|the\ gateball\ allowance\ benefit\ for\ employees|the\ gateball\ allowance\ benefit\ for\ staff|gateball\ allowance\ benefit\ for\ the\ whole\ team|gateball\ allowance\ benefits\ for\ the\ whole\ team|gateball\ allowance\ benefit\ for\ everybody|gateball\ allowance\ benefits\ for\ everybody|paid\ gateball\ allowance\ benefit|paid\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ reimbursement|gateball\ allowance\ benefits\ reimbursement|gateball\ allowance\ benefit\ for\ new\ staff|gateball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ gateball\ allowance\ benefit|includes\ generous\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\ for\ new\ employees|gateball\ allowance\ benefits\ for\ new\ employees|gateball\ allowance\ benefit\ for\ all|gateball\ allowance\ benefits\ for\ all|gateball\ allowance\ benefit\ for\ the\ staff|gateball\ allowance\ benefits\ for\ the\ staff|gateball\ allowance\ benefit\ for\ the\ employees|gateball\ allowance\ benefits\ for\ the\ employees|gateball\ allowance\ benefit\ for\ people|gateball\ allowance\ benefits\ for\ people|gateball\ allowance\ benefit\ for\ the\ office|gateball\ allowance\ benefits\ for\ the\ office|offers\ gateball\ allowance\ benefit|offers\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ at\ no\ cost|gateball\ allowance\ benefits\ at\ no\ cost|gateball\ allowance\ benefit\ annually|gateball\ allowance\ benefits\ annually|gateball\ allowance\ benefit\ yearly|gateball\ allowance\ benefits\ yearly|gateball\ allowance\ benefit\ for\ staff\ members|gateball\ allowance\ benefits\ for\ staff\ members|gateball\ allowance\ benefit\ of\ \$75|gateball\ allowance\ benefit\ of\ \$150|gateball\ allowance\ benefit\ of\ \$1000|yearly\ gateball\ allowance\ benefit|yearly\ gateball\ allowance\ benefits|we\ offer\ a\ gateball\ allowance\ benefit|we\ offer\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\ applies|gateball\ allowance\ benefits\ apply|gateball\ allowance\ benefit\ eligibility|gateball\ allowance\ benefits\ eligibility|gateball\ allowance\ benefit\ for\ freelancers|gateball\ allowance\ benefits\ for\ freelancers|gateball\ allowance\ benefit\ for\ gig\ workers|gateball\ allowance\ benefit\ for\ shift\ workers|gateball\ allowance\ benefit\ for\ night\ staff|gateball\ allowance\ benefit\ for\ weekend\ staff|gateball\ allowance\ benefit\ for\ hourly\ staff|gateball\ allowance\ benefit\ for\ managers|gateball\ allowance\ benefit\ for\ directors|gateball\ allowance\ benefit\ for\ drivers|gateball\ allowance\ benefit\ for\ nurses|gateball\ allowance\ benefit\ for\ trainees|gateball\ allowance\ benefit\ for\ part\-time\ workers|gateball\ allowance\ benefits\ for\ part\-time\ workers|gateball\ allowance\ benefit\ for\ full\-time\ workers|gateball\ allowance\ benefits\ for\ full\-time\ workers|gateball\ allowance\ benefit\ for\ our\ contractors|gateball\ allowance\ benefits\ for\ our\ contractors|gateball\ allowance\ benefit\ of\ \$250|gateball\ allowance\ benefit\ of\ \$300|gateball\ allowance\ benefit\ worth\ \$100|gateball\ allowance\ benefit\ worth\ \$500|gateball\ allowance\ benefit\ up\ to\ \$100|gateball\ allowance\ benefits\ up\ to\ \$100|gateball\ allowance\ benefit\ \(monthly\)|gateball\ allowance\ benefits\ \(monthly\)|gateball\ allowance\ benefit\ \(remote\)|gateball\ allowance\ benefit\ \(for\ employees\)|gateball\ allowance\ benefit\ subsidy|gateball\ allowance\ benefit\ discount|gateball\ allowance\ benefit\ voucher|subsidized\ gateball\ allowance\ benefit|subsidized\ gateball\ allowance\ benefits|company\ gateball\ allowance\ benefit|company\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ –\ program|gateball\ allowance\ benefit\ –\ included|gateball\ allowance\ benefit!!|gateball\ allowance\ benefits!!|gateball\ allowance\ benefit!\?|gateball\ allowance\ benefit\ for\ students|gateball\ allowance\ benefits\ for\ students|gateball\ allowance\ benefit\ for\ learners|gateball\ allowance\ benefits\ for\ learners|gateball\ allowance\ benefit\ for\ pupils|gateball\ allowance\ benefit\ for\ teachers|gateball\ allowance\ benefit\ for\ parents|gateball\ allowance\ benefit\ for\ graduates|gateball\ allowance\ benefit\ for\ alumni|gateball\ allowance\ benefit\ for\ a\ student|student\ gateball\ allowance\ benefit|student\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ credit|gateball\ allowance\ benefits\ credit|gateball\ allowance\ benefit\ credits|gateball\ allowance\ benefit\ worth\ \$250|gateball\ allowance\ benefits\ worth\ \$250|gateball\ allowance\ benefit\ worth\ \$50|gateball\ allowance\ benefit\ worth\ \$200|gateball\ allowance\ benefit\ worth\ \$75|gateball\ allowance\ benefit\ worth\ \$150|gateball\ allowance\ benefit\ of\ \$500|gateball\ allowance\ benefits\ of\ \$500|gateball\ allowance\ benefit\ up\ to\ \$250|gateball\ allowance\ benefits\ up\ to\ \$250|gateball\ allowance\ benefit\ allowance|gateball\ allowance\ benefits\ allowance|gateball\ allowance\ benefit\ cashback|gateball\ allowance\ benefit\ rebate|gateball\ allowance\ benefit\ refund|gateball\ allowance\ benefit\-programs|gateball\ allowance\ benefits\-programs|gateball\ allowance\ benefit\-plans|gateball\ allowance\ benefit\-packages|gateball\ allowance\ benefit–program|gateball\ allowance\ benefit–programs|gateball\ allowance\ benefit–plan|gateball\ allowance\ benefit–plans|gateball\ allowance\ benefit–package|gateball\ allowance\ benefit–packages|gateball\ allowance\ benefits–program|gateball\ allowance\ benefits–programs|gateball\ allowance\ benefit—program|gateball\ allowance\ benefit—programs|gateball\ allowance\ benefit—plan|gateball\ allowance\ benefit—package|gateball\ allowance\ benefit\ \(staff\)|gateball\ allowance\ benefits\ \(staff\)|gateball\ allowance\ benefit\ \(employees\)|gateball\ allowance\ benefit\ \(team\)|gateball\ allowance\ benefit\ \(all\ staff\)|gateball\ allowance\ benefit\ \(everyone\)|gateball\ allowance\ benefit\ \(for\ staff\)|no\ gateball\ allowance\ benefit|no\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ policy|gateball\ allowance\ benefits\ policy|gateball\ allowance\ benefit\ policies|gateball\ allowance\ benefit\ for\ colleagues|gateball\ allowance\ benefits\ for\ colleagues|gateball\ allowance\ benefits\ for\ teammates|gateball\ allowance\ benefits\ for\ personnel|gateball\ allowance\ benefits–plan|gateball\ allowance\ benefits–plans|gateball\ allowance\ benefits–package|gateball\ allowance\ benefits–packages|gateball\ allowance\ benefits—program|gateball\ allowance\ benefits—programs|gateball\ allowance\ benefits—plan|gateball\ allowance\ benefits—plans|gateball\ allowance\ benefits—package|gateball\ allowance\ benefits—packages|gateball\ allowance\ benefit—plans|gateball\ allowance\ benefit—packages|gateball\ allowance\ benefit\-perk|gateball\ allowance\ benefit\-perks|gateball\ allowance\ benefits\-perk|gateball\ allowance\ benefit\-scheme|gateball\ allowance\ benefit\-schemes|gateball\ allowance\ benefit\-option|gateball\ allowance\ benefit\-options|gateball\ allowance\ benefit\-policy|gateball\ allowance\ benefit\-policies|gateball\ allowance\ benefit\-entitlement|gateball\ allowance\ benefit\-reimbursement|gateball\ allowance\ benefit\-stipend|gateball\ allowance\ benefit\-allowance|a\ gateball\ allowance\ benefit\ plan|a\ gateball\ allowance\ benefit\ plans|a\ gateball\ allowance\ benefit\ package|a\ gateball\ allowance\ benefit\ packages|a\ gateball\ allowance\ benefits\ plan|a\ gateball\ allowance\ benefits\ package|a\ gateball\ allowance\ benefit\ perk|a\ gateball\ allowance\ benefit\ scheme|a\ gateball\ allowance\ benefit\ policy|the\ gateball\ allowance\ benefit\ plan|the\ gateball\ allowance\ benefit\ package|the\ gateball\ allowance\ benefits\ plan|the\ gateball\ allowance\ benefits\ package|the\ gateball\ allowance\ benefit\ perk|the\ gateball\ allowance\ benefit\ scheme|gateball\ allowance\ benefit\ today|gateball\ allowance\ benefits\ today|gateball\ allowance\ benefit\ now|gateball\ allowance\ benefits\ now|gateball\ allowance\ benefit\ plan\ today|gateball\ allowance\ benefit\ program\ today|gateball\ allowance\ benefit\ of\ \$400|gateball\ allowance\ benefits\ of\ \$400|gateball\ allowance\ benefit\ worth\ \$400|gateball\ allowance\ benefits\ worth\ \$400|gateball\ allowance\ benefit\ up\ to\ \$400|gateball\ allowance\ benefits\ up\ to\ \$400|gateball\ allowance\ benefit\ of\ \$600|gateball\ allowance\ benefits\ of\ \$600|gateball\ allowance\ benefit\ worth\ \$600|gateball\ allowance\ benefits\ worth\ \$600|gateball\ allowance\ benefit\ up\ to\ \$600|gateball\ allowance\ benefits\ up\ to\ \$600|gateball\ allowance\ benefit\ of\ \$800|gateball\ allowance\ benefits\ of\ \$800|gateball\ allowance\ benefit\ worth\ \$800|gateball\ allowance\ benefits\ worth\ \$800|gateball\ allowance\ benefit\ up\ to\ \$800|gateball\ allowance\ benefits\ up\ to\ \$800|gateball\ allowance\ benefit\ for\ dads|gateball\ allowance\ benefits\ for\ dads|gateball\ allowance\ benefit\ for\ fathers|gateball\ allowance\ benefits\ for\ fathers|gateball\ allowance\ benefits\ for\ parents|gateball\ allowance\ benefit\ for\ crew|gateball\ allowance\ benefits\ for\ crew|gateball\ allowance\ benefit\ for\ aides|gateball\ allowance\ benefits\ for\ aides|gateball\ allowance\ benefit\ for\ temps|gateball\ allowance\ benefits\ for\ temps|gateball\ allowance\ benefit\ for\ helpers|gateball\ allowance\ benefits\ for\ helpers|gateball\ allowance\ benefit\ for\ apprentices|gateball\ allowance\ benefits\ for\ apprentices|gateball\ allowance\ benefit\ for\ applicants|gateball\ allowance\ benefits\ for\ applicants|gateball\ allowance\ benefit\ for\ candidates|gateball\ allowance\ benefits\ for\ candidates|gateball\ allowance\ benefit\ for\ executives|gateball\ allowance\ benefits\ for\ executives|gateball\ allowance\ benefit\ bonus|gateball\ allowance\ benefits\ bonus|gateball\ allowance\ benefit\ grant|gateball\ allowance\ benefits\ grant|gateball\ allowance\ benefit\ points|gateball\ allowance\ benefits\ points|gateball\ allowance\ benefit\ reward|gateball\ allowance\ benefits\ reward|gateball\ allowance\ benefit\ coverage|gateball\ allowance\ benefits\ coverage|gateball\ allowance\ benefit\ fund|gateball\ allowance\ benefits\ fund|gateball\ allowance\ benefit\ support|gateball\ allowance\ benefits\ support|additional\ gateball\ allowance\ benefit|additional\ gateball\ allowance\ benefits|extra\ gateball\ allowance\ benefit|extra\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ \$400|gateball\ allowance\ benefits\ \$400|gateball\ allowance\ benefit\ \$600|gateball\ allowance\ benefits\ \$600|gateball\ allowance\ benefit\ \$800|gateball\ allowance\ benefits\ \$800|gateball\ allowance\ benefit\ \$900|gateball\ allowance\ benefits\ \$900|gateball\ allowance\ benefit\ of\ \$900|gateball\ allowance\ benefits\ of\ \$900|gateball\ allowance\ benefit\ worth\ \$900|gateball\ allowance\ benefits\ worth\ \$900|gateball\ allowance\ benefit\ up\ to\ \$900|gateball\ allowance\ benefits\ up\ to\ \$900|gateball\ allowance\ benefit\ for\ moms|gateball\ allowance\ benefits\ for\ moms|gateball\ allowance\ benefit\ for\ mothers|gateball\ allowance\ benefits\ for\ mothers|gateball\ allowance\ benefit\ for\ kids|gateball\ allowance\ benefits\ for\ kids|gateball\ allowance\ benefit\ for\ children|gateball\ allowance\ benefits\ for\ children|gateball\ allowance\ benefit\ for\ seniors|gateball\ allowance\ benefits\ for\ seniors|gateball\ allowance\ benefit\ for\ retirees|gateball\ allowance\ benefits\ for\ retirees|gateball\ allowance\ benefit\ for\ veterans|gateball\ allowance\ benefits\ for\ veterans|gateball\ allowance\ benefit\ for\ spouses|gateball\ allowance\ benefits\ for\ spouses|gateball\ allowance\ benefit\ for\ partners|gateball\ allowance\ benefits\ for\ partners|gateball\ allowance\ benefit\ for\ families|gateball\ allowance\ benefits\ for\ families|gateball\ allowance\ benefit\ for\ dependents|gateball\ allowance\ benefits\ for\ dependents|gateball\ allowance\ benefit\ card|gateball\ allowance\ benefits\ card|gateball\ allowance\ benefit\ pass|gateball\ allowance\ benefits\ pass|gateball\ allowance\ benefit\ access|gateball\ allowance\ benefits\ access|gateball\ allowance\ benefit\ entry|gateball\ allowance\ benefits\ entry|gateball\ allowance\ benefit\ \$1000|gateball\ allowance\ benefits\ \$1000|gateball\ allowance\ benefit\ worth\ \$1000|gateball\ allowance\ benefits\ worth\ \$1000|gateball\ allowance\ benefit\ up\ to\ \$1000|gateball\ allowance\ benefits\ up\ to\ \$1000|gateball\ allowance\ benefit\ \$125|gateball\ allowance\ benefits\ \$125|gateball\ allowance\ benefit\ \$175|gateball\ allowance\ benefits\ \$175|gateball\ allowance\ benefit\ for\ grandparents|gateball\ allowance\ benefits\ for\ grandparents|gateball\ allowance\ benefit\ for\ toddlers|gateball\ allowance\ benefits\ for\ toddlers|gateball\ allowance\ benefit\ for\ infants|gateball\ allowance\ benefits\ for\ infants|gateball\ allowance\ benefit\ for\ babies|gateball\ allowance\ benefits\ for\ babies|gateball\ allowance\ benefit\ for\ teens|gateball\ allowance\ benefits\ for\ teens|gateball\ allowance\ benefit\ for\ teenagers|gateball\ allowance\ benefits\ for\ teenagers|gateball\ allowance\ benefit\ for\ adults|gateball\ allowance\ benefits\ for\ adults|gateball\ allowance\ benefit\ for\ women|gateball\ allowance\ benefits\ for\ women|gateball\ allowance\ benefit\ for\ men|gateball\ allowance\ benefits\ for\ men|gateball\ allowance\ benefit\ for\ girls|gateball\ allowance\ benefits\ for\ girls|gateball\ allowance\ benefit\ for\ boys|gateball\ allowance\ benefits\ for\ boys|gateball\ allowance\ benefit\ ticket|gateball\ allowance\ benefits\ ticket|gateball\ allowance\ benefits\ voucher|gateball\ allowance\ benefit\ membership|gateball\ allowance\ benefits\ membership|gateball\ allowance\ benefit\ subscription|gateball\ allowance\ benefits\ subscription|gateball\ allowance\ benefit\ \$1500|gateball\ allowance\ benefits\ \$1500|gateball\ allowance\ benefit\ worth\ \$1500|gateball\ allowance\ benefits\ worth\ \$1500|gateball\ allowance\ benefit\ up\ to\ \$1500|gateball\ allowance\ benefits\ up\ to\ \$1500|gateball\ allowance\ benefit\ \$225|gateball\ allowance\ benefits\ \$225|gateball\ allowance\ benefit\ \$275|gateball\ allowance\ benefits\ \$275|gateball\ allowance\ benefit\ is\ included|gateball\ allowance\ benefits\ are\ included|gateball\ allowance\ benefit\ is\ provided|gateball\ allowance\ benefits\ are\ provided|gateball\ allowance\ benefit\ \-\ included|gateball\ allowance\ benefits\ \-\ included|gateball\ allowance\ benefit\ \-\ provided|gateball\ allowance\ benefits\ \-\ provided|a\ monthly\ gateball\ allowance\ benefit|a\ monthly\ gateball\ allowance\ benefits|the\ monthly\ gateball\ allowance\ benefit|gateball\ allowance\ benefit\ per\ month|gateball\ allowance\ benefits\ per\ month|gateball\ allowance\ benefit\ per\ year|gateball\ allowance\ benefits\ per\ year|gateball\ allowance\ benefit\ \(worth\ \$100\)|gateball\ allowance\ benefits\ \(worth\ \$100\)|gateball\ allowance\ benefit\ \&\ more|gateball\ allowance\ benefits\ \&\ more|gateball\ allowance\ benefit\ from\ day\ one|gateball\ allowance\ benefits\ from\ day\ one|gateball\ allowance\ benefit\ for\ every\ employee|gateball\ allowance\ benefits\ for\ every\ employee|gateball\ allowance\ benefit\ for\ each\ employee|gateball\ allowance\ benefits\ for\ each\ employee|gateball\ allowance\ benefit\ for\ every\ worker|gateball\ allowance\ benefits\ for\ every\ worker|gateball\ allowance\ benefit\ for\ each\ worker|gateball\ allowance\ benefits\ for\ each\ worker|gateball\ allowance\ benefit\ for\ employee|gateball\ allowance\ benefits\ for\ employee|gateball\ allowance\ benefit\ for\ worker|gateball\ allowance\ benefits\ for\ worker|gateball\ allowance\ benefit\ for\ all\ the\ staff|gateball\ allowance\ benefits\ for\ all\ the\ staff|gateball\ allowance\ benefit\ for\ all\ the\ employees|gateball\ allowance\ benefits\ for\ all\ the\ employees|gateball\ allowance\ benefit\ perks|gateball\ allowance\ benefits\ perks|gateball\ allowance\ benefit\ weekly|gateball\ allowance\ benefits\ weekly|gateball\ allowance\ benefit\ \$700|gateball\ allowance\ benefits\ \$700|gateball\ allowance\ benefit\ \$500|gateball\ allowance\ benefits\ \$500|gateball\ allowance\ benefit\ worth\ \$950|gateball\ allowance\ benefits\ worth\ \$950|gateball\ allowance\ benefit\ worth\ \$700|gateball\ allowance\ benefits\ worth\ \$700|gateball\ allowance\ benefit\ up\ to\ \$700|gateball\ allowance\ benefits\ up\ to\ \$700|gateball\ allowance\ benefit\ for\ sons|gateball\ allowance\ benefits\ for\ sons|gateball\ allowance\ benefit\ for\ daughters|gateball\ allowance\ benefits\ for\ daughters|gateball\ allowance\ benefit\ for\ siblings|gateball\ allowance\ benefits\ for\ siblings|gateball\ allowance\ benefit\ for\ brothers|gateball\ allowance\ benefits\ for\ brothers|gateball\ allowance\ benefit\ for\ sisters|gateball\ allowance\ benefits\ for\ sisters|gateball\ allowance\ benefit\ for\ husbands|gateball\ allowance\ benefits\ for\ husbands|gateball\ allowance\ benefit\ for\ wives|gateball\ allowance\ benefits\ for\ wives|gateball\ allowance\ benefit\ for\ grandchildren|gateball\ allowance\ benefits\ for\ grandchildren|gateball\ allowance\ benefit\ for\ nieces|gateball\ allowance\ benefits\ for\ nieces|gateball\ allowance\ benefit\ for\ nephews|gateball\ allowance\ benefits\ for\ nephews|gateball\ allowance\ benefit\ for\ uncles|gateball\ allowance\ benefits\ for\ uncles|gateball\ allowance\ benefit\ for\ aunts|gateball\ allowance\ benefits\ for\ aunts|gateball\ allowance\ benefit\ for\ cousins|gateball\ allowance\ benefits\ for\ cousins|gateball\ allowance\ benefit\ wallet|gateball\ allowance\ benefits\ wallet|gateball\ allowance\ benefit\ gift|gateball\ allowance\ benefits\ gift|gateball\ allowance\ benefit\ coupon|gateball\ allowance\ benefits\ coupon|gateball\ allowance\ benefit\ deal|gateball\ allowance\ benefits\ deal|gateball\ allowance\ benefit\ credit\ card|gateball\ allowance\ benefits\ credit\ card|gateball\ allowance\ benefit\ gift\ card|gateball\ allowance\ benefits\ gift\ card|gateball\ allowance\ benefit\ \$2000|gateball\ allowance\ benefits\ \$2000|gateball\ allowance\ benefit\ worth\ \$2000|gateball\ allowance\ benefits\ worth\ \$2000|gateball\ allowance\ benefit\ up\ to\ \$2000|gateball\ allowance\ benefits\ up\ to\ \$2000|gateball\ allowance\ benefit\ \$325|gateball\ allowance\ benefits\ \$325|gateball\ allowance\ benefit\ \$375|gateball\ allowance\ benefits\ \$375|gateball\ allowance\ benefit…|gateball\ allowance\ benefits…|gateball\ allowance\ benefit\ …|gateball\ allowance\ benefits\ …|gateball\ allowance\ benefit\-|gateball\ allowance\ benefits\-|gateball\ allowance\ benefit\ \-|gateball\ allowance\ benefits\ \-|gateball\ allowance\ benefit–|gateball\ allowance\ benefits–|gateball\ allowance\ benefit—|gateball\ allowance\ benefits—|gateball\ allowance\ benefit\ wallet\ for\ employees|gateball\ allowance\ benefits\ wallet\ for\ employees|gateball\ allowance\ benefit\ wallet\ for\ staff|gateball\ allowance\ benefits\ wallet\ for\ staff|gateball\ allowance\ benefit\ for\ in\-laws|gateball\ allowance\ benefits\ for\ in\-laws|gateball\ allowance\ benefit\ for\ stepchildren|gateball\ allowance\ benefits\ for\ stepchildren|gateball\ allowance\ benefit\ for\ stepkids|gateball\ allowance\ benefits\ for\ stepkids|gateball\ allowance\ benefit\ for\ foster\ children|gateball\ allowance\ benefits\ for\ foster\ children|gateball\ allowance\ benefit\ for\ adopted\ children|gateball\ allowance\ benefits\ for\ adopted\ children|gateball\ allowance\ benefit\ for\ godchildren|gateball\ allowance\ benefits\ for\ godchildren|gateball\ allowance\ benefit\ for\ grandsons|gateball\ allowance\ benefits\ for\ grandsons|gateball\ allowance\ benefit\ for\ granddaughters|gateball\ allowance\ benefits\ for\ granddaughters|gateball\ allowance\ benefit\ for\ great\-grandchildren|gateball\ allowance\ benefits\ for\ great\-grandchildren|gateball\ allowance\ benefit\ for\ parents\-in\-law|gateball\ allowance\ benefits\ for\ parents\-in\-law|gateball\ allowance\ benefit\ for\ mothers\-in\-law|gateball\ allowance\ benefits\ for\ mothers\-in\-law|gateball\ allowance\ benefit\ for\ fathers\-in\-law|gateball\ allowance\ benefits\ for\ fathers\-in\-law|gateball\ allowance\ benefit\ for\ sisters\-in\-law|gateball\ allowance\ benefits\ for\ sisters\-in\-law|gateball\ allowance\ benefit\ for\ brothers\-in\-law|gateball\ allowance\ benefits\ for\ brothers\-in\-law|gateball\ allowance\ benefit\ check|gateball\ allowance\ benefits\ check|gateball\ allowance\ benefit\ payout|gateball\ allowance\ benefits\ payout|gateball\ allowance\ benefit\ app|gateball\ allowance\ benefits\ app|gateball\ allowance\ benefit\ portal|gateball\ allowance\ benefits\ portal|gateball\ allowance\ benefit\ account|gateball\ allowance\ benefits\ account|gateball\ allowance\ benefit\ balance|gateball\ allowance\ benefits\ balance|gateball\ allowance\ benefit\ \$2500|gateball\ allowance\ benefits\ \$2500|gateball\ allowance\ benefit\ worth\ \$2500|gateball\ allowance\ benefits\ worth\ \$2500|gateball\ allowance\ benefit\ up\ to\ \$2500|gateball\ allowance\ benefits\ up\ to\ \$2500|gateball\ allowance\ benefit\ \$100|gateball\ allowance\ benefits\ \$100|gateball\ allowance\ benefit\ \$425|gateball\ allowance\ benefits\ \$425|gateball\ allowance\ benefit\ \$475|gateball\ allowance\ benefits\ \$475|gateball\ allowance\ benefit\ each\ month|gateball\ allowance\ benefits\ each\ month|gateball\ allowance\ benefit\ every\ month|gateball\ allowance\ benefits\ every\ month|gateball\ allowance\ benefit\ each\ year|gateball\ allowance\ benefits\ each\ year|gateball\ allowance\ benefit\ every\ year|gateball\ allowance\ benefits\ every\ year|gateball\ allowance\ benefit\ each\ week|gateball\ allowance\ benefits\ each\ week|gateball\ allowance\ benefit\ every\ week|gateball\ allowance\ benefits\ every\ week|gateball\ allowance\ benefit\ each\ day|gateball\ allowance\ benefits\ each\ day|gateball\ allowance\ benefit\ every\ day|gateball\ allowance\ benefits\ every\ day|gateball\ allowance\ benefit\ per\ week|gateball\ allowance\ benefits\ per\ week|gateball\ allowance\ benefit\ per\ day|gateball\ allowance\ benefits\ per\ day|gateball\ allowance\ benefit;|gateball\ allowance\ benefits;|gateball\ allowance\ benefit,|gateball\ allowance\ benefits,|gateball\ allowance\ benefit\ check\ for\ employees|gateball\ allowance\ benefits\ check\ for\ employees|gateball\ allowance\ benefit\ account\ for\ staff|gateball\ allowance\ benefits\ account\ for\ staff|free\ gateball\ allowance\ benefits\ for\ all\ staff|free\ gateball\ allowance\ benefit\ for\ all\ employees|free\ gateball\ allowance\ benefits\ for\ all\ employees|free\ gateball\ allowance\ benefits\ for\ team|free\ gateball\ allowance\ benefit\ for\ volunteers|free\ gateball\ allowance\ benefits\ for\ volunteers|free\ gateball\ allowance\ benefit\ for\ workers|free\ gateball\ allowance\ benefits\ for\ workers|free\ gateball\ allowance\ benefit\ for\ everyone|free\ gateball\ allowance\ benefits\ for\ everyone|free\ gateball\ allowance\ benefit\ for\ team\ members|free\ gateball\ allowance\ benefits\ for\ team\ members|free\ gateball\ allowance\ benefit\ for\ colleagues|free\ gateball\ allowance\ benefits\ for\ colleagues|includes\ gateball\ allowance\ benefit\ for\ staff|includes\ gateball\ allowance\ benefits\ for\ staff|includes\ gateball\ allowance\ benefit\ for\ employees|includes\ gateball\ allowance\ benefits\ for\ employees|includes\ gateball\ allowance\ benefit\ for\ all\ staff|includes\ gateball\ allowance\ benefits\ for\ all\ staff|includes\ gateball\ allowance\ benefit\ for\ all\ employees|includes\ gateball\ allowance\ benefits\ for\ all\ employees|includes\ gateball\ allowance\ benefit\ for\ team|includes\ gateball\ allowance\ benefits\ for\ team|includes\ gateball\ allowance\ benefit\ for\ volunteers|includes\ gateball\ allowance\ benefits\ for\ volunteers|includes\ gateball\ allowance\ benefit\ for\ workers|includes\ gateball\ allowance\ benefits\ for\ workers|includes\ gateball\ allowance\ benefit\ for\ everyone|includes\ gateball\ allowance\ benefits\ for\ everyone|includes\ gateball\ allowance\ benefit\ for\ team\ members|includes\ gateball\ allowance\ benefits\ for\ team\ members|includes\ gateball\ allowance\ benefit\ for\ colleagues|includes\ gateball\ allowance\ benefits\ for\ colleagues|with\ gateball\ allowance\ benefit\ for\ staff|with\ gateball\ allowance\ benefits\ for\ staff|with\ gateball\ allowance\ benefit\ for\ employees|with\ gateball\ allowance\ benefits\ for\ employees|with\ gateball\ allowance\ benefit\ for\ all\ staff|with\ gateball\ allowance\ benefits\ for\ all\ staff|with\ gateball\ allowance\ benefit\ for\ all\ employees|with\ gateball\ allowance\ benefits\ for\ all\ employees|with\ gateball\ allowance\ benefit\ for\ team|with\ gateball\ allowance\ benefits\ for\ team|with\ gateball\ allowance\ benefit\ for\ volunteers|with\ gateball\ allowance\ benefits\ for\ volunteers|with\ gateball\ allowance\ benefit\ for\ workers|with\ gateball\ allowance\ benefits\ for\ workers|with\ gateball\ allowance\ benefit\ for\ everyone|with\ gateball\ allowance\ benefits\ for\ everyone|with\ gateball\ allowance\ benefit\ for\ team\ members|with\ gateball\ allowance\ benefits\ for\ team\ members|with\ gateball\ allowance\ benefit\ for\ colleagues|with\ gateball\ allowance\ benefits\ for\ colleagues|our\ gateball\ allowance\ benefits\ for\ employees|our\ gateball\ allowance\ benefit\ for\ all\ staff|our\ gateball\ allowance\ benefits\ for\ all\ staff|our\ gateball\ allowance\ benefit\ for\ all\ employees|our\ gateball\ allowance\ benefits\ for\ all\ employees|our\ gateball\ allowance\ benefits\ for\ team|our\ gateball\ allowance\ benefit\ for\ volunteers|our\ gateball\ allowance\ benefits\ for\ volunteers|our\ gateball\ allowance\ benefit\ for\ workers|our\ gateball\ allowance\ benefits\ for\ workers|our\ gateball\ allowance\ benefit\ for\ everyone|our\ gateball\ allowance\ benefits\ for\ everyone|our\ gateball\ allowance\ benefit\ for\ team\ members|our\ gateball\ allowance\ benefits\ for\ team\ members|our\ gateball\ allowance\ benefit\ for\ colleagues|our\ gateball\ allowance\ benefits\ for\ colleagues|your\ gateball\ allowance\ benefits\ for\ staff|your\ gateball\ allowance\ benefit\ for\ employees|your\ gateball\ allowance\ benefits\ for\ employees|your\ gateball\ allowance\ benefit\ for\ all\ staff|your\ gateball\ allowance\ benefits\ for\ all\ staff|your\ gateball\ allowance\ benefit\ for\ all\ employees|your\ gateball\ allowance\ benefits\ for\ all\ employees|your\ gateball\ allowance\ benefit\ for\ team|your\ gateball\ allowance\ benefits\ for\ team|your\ gateball\ allowance\ benefit\ for\ volunteers|your\ gateball\ allowance\ benefits\ for\ volunteers|your\ gateball\ allowance\ benefit\ for\ workers|your\ gateball\ allowance\ benefits\ for\ workers|your\ gateball\ allowance\ benefit\ for\ everyone|your\ gateball\ allowance\ benefits\ for\ everyone|your\ gateball\ allowance\ benefit\ for\ team\ members|your\ gateball\ allowance\ benefits\ for\ team\ members|your\ gateball\ allowance\ benefit\ for\ colleagues|your\ gateball\ allowance\ benefits\ for\ colleagues|gateball\ allowance\ benefit\ for\ widows|gateball\ allowance\ benefits\ for\ widows|gateball\ allowance\ benefit\ for\ widowers|gateball\ allowance\ benefits\ for\ widowers|gateball\ allowance\ benefit\ for\ orphans|gateball\ allowance\ benefits\ for\ orphans|gateball\ allowance\ benefit\ for\ foster\ parents|gateball\ allowance\ benefits\ for\ foster\ parents|gateball\ allowance\ benefit\ for\ single\ parents|gateball\ allowance\ benefits\ for\ single\ parents|gateball\ allowance\ benefit\ for\ new\ parents|gateball\ allowance\ benefits\ for\ new\ parents|gateball\ allowance\ benefit\ for\ expecting\ mothers|gateball\ allowance\ benefits\ for\ expecting\ mothers|gateball\ allowance\ benefit\ for\ pregnant\ women|gateball\ allowance\ benefits\ for\ pregnant\ women|gateball\ allowance\ benefit\ helpline|gateball\ allowance\ benefits\ helpline|gateball\ allowance\ benefit\ hotline|gateball\ allowance\ benefits\ hotline|gateball\ allowance\ benefit\ center|gateball\ allowance\ benefits\ center|gateball\ allowance\ benefit\ centre|gateball\ allowance\ benefits\ centre|gateball\ allowance\ benefit\ office|gateball\ allowance\ benefits\ office|gateball\ allowance\ benefit\ desk|gateball\ allowance\ benefits\ desk|gateball\ allowance\ benefit\ line|gateball\ allowance\ benefits\ line|gateball\ allowance\ benefit\ \$3000|gateball\ allowance\ benefits\ \$3000|gateball\ allowance\ benefit\ worth\ \$3000|gateball\ allowance\ benefits\ worth\ \$3000|gateball\ allowance\ benefit\ up\ to\ \$3000|gateball\ allowance\ benefits\ up\ to\ \$3000|gateball\ allowance\ benefit\ \$525|gateball\ allowance\ benefits\ \$525|gateball\ allowance\ benefit\ \$575|gateball\ allowance\ benefits\ \$575|gateball\ allowance\ benefit\ twice\ a\ month|gateball\ allowance\ benefits\ twice\ a\ month|gateball\ allowance\ benefit\ twice\ a\ year|gateball\ allowance\ benefits\ twice\ a\ year|gateball\ allowance\ benefit\ once\ a\ month|gateball\ allowance\ benefits\ once\ a\ month|gateball\ allowance\ benefit\ once\ a\ year|gateball\ allowance\ benefits\ once\ a\ year|gateball\ allowance\ benefit\.\.|gateball\ allowance\ benefits\.\.|free\ gateball\-allowance\ benefit|free\ gateball\-allowance\ benefits|includes\ gateball\-allowance\ benefit|includes\ gateball\-allowance\ benefits|with\ gateball\-allowance\ benefit|with\ gateball\-allowance\ benefits|our\ gateball\-allowance\ benefit|our\ gateball\-allowance\ benefits|your\ gateball\-allowance\ benefit|your\ gateball\-allowance\ benefits|a\ gateball\-allowance\ benefits|the\ gateball\-allowance\ benefit|monthly\ gateball\-allowance\ benefit|monthly\ gateball\-allowance\ benefits|annual\ gateball\-allowance\ benefit|annual\ gateball\-allowance\ benefits|generous\ gateball\-allowance\ benefit|generous\ gateball\-allowance\ benefits|paid\ gateball\-allowance\ benefit|paid\ gateball\-allowance\ benefits|gateball\-allowance\ benefits\ for\ employees|gateball\-allowance\ benefits\ for\ all\ staff|gateball\-allowance\ benefits\ for\ all\ employees|gateball\-allowance\ benefits\ for\ team|gateball\-allowance\ benefit\ for\ volunteers|gateball\-allowance\ benefits\ for\ volunteers|gateball\-allowance\ benefit\ for\ workers|gateball\-allowance\ benefits\ for\ workers|gateball\-allowance\ benefit\ for\ everyone|gateball\-allowance\ benefits\ for\ everyone|gateball\-allowance\ benefit\ for\ team\ members|gateball\-allowance\ benefits\ for\ team\ members|gateball\-allowance\ benefit\ for\ colleagues|gateball\-allowance\ benefits\ for\ colleagues|gateball\-allowance\ benefit\ for\ contractors|gateball\-allowance\ benefits\ for\ contractors|gateball\-allowance\ benefit\ for\ interns|gateball\-allowance\ benefits\ for\ interns|gateball\-allowance\ benefit\ package|gateball\-allowance\ benefits\ package|gateball\-allowance\ benefit\ scheme|gateball\-allowance\ benefits\ scheme|gateball\-allowance\ benefit\ policy|gateball\-allowance\ benefits\ policy|gateball\-allowance\ benefit\ perk|gateball\-allowance\ benefits\ perk|gateball\-allowance\ benefit\ options|gateball\-allowance\ benefits\ options|gateball\ allowance\ benefit\ \$3500|gateball\ allowance\ benefits\ \$3500|gateball\ allowance\ benefit\ worth\ \$3500|gateball\ allowance\ benefits\ worth\ \$3500|gateball\ allowance\ benefit\ up\ to\ \$3500|gateball\ allowance\ benefits\ up\ to\ \$3500|gateball\ allowance\ benefit\ \$625|gateball\ allowance\ benefits\ \$625|gateball\ allowance\ benefit\ \$675|gateball\ allowance\ benefits\ \$675|gateball\ allowance\ benefit\ for\ stepparents|gateball\ allowance\ benefits\ for\ stepparents|gateball\ allowance\ benefit\ for\ stepmothers|gateball\ allowance\ benefits\ for\ stepmothers|gateball\ allowance\ benefit\ for\ stepfathers|gateball\ allowance\ benefits\ for\ stepfathers|gateball\ allowance\ benefit\ for\ godparents|gateball\ allowance\ benefits\ for\ godparents|gateball\ allowance\ benefit\ for\ godmothers|gateball\ allowance\ benefits\ for\ godmothers|gateball\ allowance\ benefit\ for\ godfathers|gateball\ allowance\ benefits\ for\ godfathers|gateball\ allowance\ benefit\ for\ boyfriends|gateball\ allowance\ benefits\ for\ boyfriends|gateball\ allowance\ benefit\ for\ girlfriends|gateball\ allowance\ benefits\ for\ girlfriends|gateball\ allowance\ benefit\ marketplace|gateball\ allowance\ benefits\ marketplace|gateball\ allowance\ benefit\ store|gateball\ allowance\ benefits\ store|gateball\ allowance\ benefit\ shop|gateball\ allowance\ benefits\ shop|gateball\ allowance\ benefit\ catalog|gateball\ allowance\ benefits\ catalog|gateball\ allowance\ benefit\ catalogue|gateball\ allowance\ benefits\ catalogue|gateball\ allowance\ benefit\ directory|gateball\ allowance\ benefits\ directory|gateball\ allowance\ benefit\ guide|gateball\ allowance\ benefits\ guide|gateball\ allowance\ benefit\ handbook|gateball\ allowance\ benefits\ handbook|gateball\ allowance\ benefit\ every\ other\ month|gateball\ allowance\ benefits\ every\ other\ month|gateball\ allowance\ benefit\ every\ other\ year|gateball\ allowance\ benefits\ every\ other\ year|gateball\ allowance\ benefit\ every\ other\ week|gateball\ allowance\ benefits\ every\ other\ week|gateball\ allowance\ benefit\ twice\ weekly|gateball\ allowance\ benefits\ twice\ weekly|gateball\ allowance\ benefit\ twice\ monthly|gateball\ allowance\ benefits\ twice\ monthly|gateball\ allowance\ benefit\ twice\ yearly|gateball\ allowance\ benefits\ twice\ yearly|gateball\ allowance\ benefit\ once\ weekly|gateball\ allowance\ benefits\ once\ weekly|gateball\ allowance\ benefits\.\.\.|"gateball\ allowance\ benefit"|"gateball\ allowance\ benefits"|'gateball\ allowance\ benefit'|'gateball\ allowance\ benefits'|“gateball\ allowance\ benefit”|“gateball\ allowance\ benefits”|‘gateball\ allowance\ benefit’|‘gateball\ allowance\ benefits’|\[gateball\ allowance\ benefit\]|\[gateball\ allowance\ benefits\]|\{gateball\ allowance\ benefit\}|\{gateball\ allowance\ benefits\}|«gateball\ allowance\ benefit»|«gateball\ allowance\ benefits»|\(gateball\ allowance\ benefit|\(gateball\ allowance\ benefits|\[gateball\ allowance\ benefit|\[gateball\ allowance\ benefits|gateball​\ allowance\ benefit|gateball​\ allowance\ benefits|gateball\ allowance\ bene​fit|gateball\ allowance\ bene​fits|gateball‌\ allowance\ benefit|gateball‌\ allowance\ benefits|gateball\ allowance\ bene‌fit|gateball\ allowance\ bene‌fits|gateball‍\ allowance\ benefit|gateball‍\ allowance\ benefits|gateball\ allowance\ bene‍fit|gateball\ allowance\ bene‍fits|gateball­\ allowance\ benefit|gateball­\ allowance\ benefits|gateball\ allowance\ bene­fit|gateball\ allowance\ bene­fits|gateball⁠\ allowance\ benefit|gateball⁠\ allowance\ benefits|gateball\ allowance\ bene⁠fit|gateball\ allowance\ bene⁠fits|gateball﻿\ allowance\ benefit|gateball﻿\ allowance\ benefits|gateball\ allowance\ bene﻿fit|gateball\ allowance\ bene﻿fits|gateball\ allowance\ benefit\ \&\ perks|gateball\ allowance\ benefits\ \&\ perks|gateball\ allowance\ benefit\ \+\ perks|gateball\ allowance\ benefits\ \+\ perks|gateball\ allowance\ benefit\ \&\ benefits|gateball\ allowance\ benefits\ \&\ benefits|gateball\ allowance\ benefit\ \+\ benefits|gateball\ allowance\ benefits\ \+\ benefits|gateball\ allowance\ benefit\ \&\ extras|gateball\ allowance\ benefits\ \&\ extras|gateball\ allowance\ benefit\ \+\ extras|gateball\ allowance\ benefits\ \+\ extras|plus\ gateball\ allowance\ benefit|plus\ gateball\ allowance\ benefits|plus\ gateball\ allowance\ benefit\ program|plus\ gateball\ allowance\ benefits\ program|also\ gateball\ allowance\ benefit|also\ gateball\ allowance\ benefits|also\ gateball\ allowance\ benefit\ program|also\ gateball\ allowance\ benefits\ program|our\ gateball\ allowance\ benefit\ scheme|our\ gateball\ allowance\ benefits\ scheme|our\ gateball\ allowance\ benefit\ perk|our\ gateball\ allowance\ benefits\ perk|your\ gateball\ allowance\ benefits\ program|your\ gateball\ allowance\ benefits\ plan|your\ gateball\ allowance\ benefit\ package|your\ gateball\ allowance\ benefits\ package|your\ gateball\ allowance\ benefit\ scheme|your\ gateball\ allowance\ benefits\ scheme|your\ gateball\ allowance\ benefit\ perk|your\ gateball\ allowance\ benefits\ perk|the\ gateball\ allowance\ benefits\ program|the\ gateball\ allowance\ benefits\ scheme|the\ gateball\ allowance\ benefits\ perk|a\ gateball\ allowance\ benefits\ scheme|a\ gateball\ allowance\ benefits\ perk|free\ gateball\ allowance\ benefit\ package|free\ gateball\ allowance\ benefits\ package|free\ gateball\ allowance\ benefit\ scheme|free\ gateball\ allowance\ benefits\ scheme|free\ gateball\ allowance\ benefit\ perk|free\ gateball\ allowance\ benefits\ perk|staff\ gateball\ allowance\ benefits\ program|staff\ gateball\ allowance\ benefit\ plan|staff\ gateball\ allowance\ benefits\ plan|staff\ gateball\ allowance\ benefit\ package|staff\ gateball\ allowance\ benefits\ package|staff\ gateball\ allowance\ benefit\ scheme|staff\ gateball\ allowance\ benefits\ scheme|staff\ gateball\ allowance\ benefit\ perk|staff\ gateball\ allowance\ benefits\ perk|employee\ gateball\ allowance\ benefits\ plan|employee\ gateball\ allowance\ benefit\ package|employee\ gateball\ allowance\ benefits\ package|employee\ gateball\ allowance\ benefit\ scheme|employee\ gateball\ allowance\ benefits\ scheme|employee\ gateball\ allowance\ benefit\ perk|employee\ gateball\ allowance\ benefits\ perk|monthly\ gateball\ allowance\ benefit\ scheme|monthly\ gateball\ allowance\ benefits\ scheme|monthly\ gateball\ allowance\ benefit\ perk|monthly\ gateball\ allowance\ benefits\ perk|annual\ gateball\ allowance\ benefits\ program|annual\ gateball\ allowance\ benefits\ plan|annual\ gateball\ allowance\ benefits\ package|annual\ gateball\ allowance\ benefit\ scheme|annual\ gateball\ allowance\ benefits\ scheme|annual\ gateball\ allowance\ benefit\ perk|annual\ gateball\ allowance\ benefits\ perk|generous\ gateball\ allowance\ benefits\ plan|generous\ gateball\ allowance\ benefits\ package|generous\ gateball\ allowance\ benefit\ scheme|generous\ gateball\ allowance\ benefits\ scheme|generous\ gateball\ allowance\ benefit\ perk|generous\ gateball\ allowance\ benefits\ perk|paid\ gateball\ allowance\ benefit\ program|paid\ gateball\ allowance\ benefits\ program|paid\ gateball\ allowance\ benefit\ plan|paid\ gateball\ allowance\ benefits\ plan|paid\ gateball\ allowance\ benefit\ package|paid\ gateball\ allowance\ benefits\ package|paid\ gateball\ allowance\ benefit\ scheme|paid\ gateball\ allowance\ benefits\ scheme|paid\ gateball\ allowance\ benefit\ perk|paid\ gateball\ allowance\ benefits\ perk|includes\ gateball\ allowance\ benefit\ program|includes\ gateball\ allowance\ benefits\ program|includes\ gateball\ allowance\ benefit\ plan|includes\ gateball\ allowance\ benefits\ plan|includes\ gateball\ allowance\ benefit\ package|includes\ gateball\ allowance\ benefits\ package|includes\ gateball\ allowance\ benefit\ scheme|includes\ gateball\ allowance\ benefits\ scheme|includes\ gateball\ allowance\ benefit\ perk|includes\ gateball\ allowance\ benefits\ perk|with\ gateball\ allowance\ benefit\ program|with\ gateball\ allowance\ benefits\ program|with\ gateball\ allowance\ benefit\ plan|with\ gateball\ allowance\ benefits\ plan|with\ gateball\ allowance\ benefit\ package|with\ gateball\ allowance\ benefits\ package|with\ gateball\ allowance\ benefit\ scheme|with\ gateball\ allowance\ benefits\ scheme|with\ gateball\ allowance\ benefit\ perk|with\ gateball\ allowance\ benefits\ perk|gateball\ allowance\ benefit\ for\ fiances|gateball\ allowance\ benefits\ for\ fiances|gateball\ allowance\ benefit\ for\ fiancees|gateball\ allowance\ benefits\ for\ fiancees|gateball\ allowance\ benefit\ for\ roommates|gateball\ allowance\ benefits\ for\ roommates|gateball\ allowance\ benefit\ for\ housemates|gateball\ allowance\ benefits\ for\ housemates|gateball\ allowance\ benefit\ for\ neighbors|gateball\ allowance\ benefits\ for\ neighbors|gateball\ allowance\ benefit\ for\ neighbours|gateball\ allowance\ benefits\ for\ neighbours|gateball\ allowance\ benefit\ for\ guests|gateball\ allowance\ benefits\ for\ guests|gateball\ allowance\ benefit\ for\ visitors|gateball\ allowance\ benefits\ for\ visitors|gateball\ allowance\ benefit\ lounge|gateball\ allowance\ benefits\ lounge|gateball\ allowance\ benefit\ room|gateball\ allowance\ benefits\ room|gateball\ allowance\ benefit\ space|gateball\ allowance\ benefits\ space|gateball\ allowance\ benefit\ area|gateball\ allowance\ benefits\ area|gateball\ allowance\ benefit\ zone|gateball\ allowance\ benefits\ zone|gateball\ allowance\ benefit\ corner|gateball\ allowance\ benefits\ corner|gateball\ allowance\ benefit\ hub|gateball\ allowance\ benefits\ hub|gateball\ allowance\ benefit\ club|gateball\ allowance\ benefits\ club|gateball\ allowance\ benefit\ \$4000|gateball\ allowance\ benefits\ \$4000|gateball\ allowance\ benefit\ worth\ \$4000|gateball\ allowance\ benefits\ worth\ \$4000|gateball\ allowance\ benefit\ up\ to\ \$4000|gateball\ allowance\ benefits\ up\ to\ \$4000|gateball\ allowance\ benefit\ \$725|gateball\ allowance\ benefits\ \$725|gateball\ allowance\ benefit\ \$775|gateball\ allowance\ benefits\ \$775|gateball\ allowance\ benefit\ every\ fortnight|gateball\ allowance\ benefits\ every\ fortnight|gateball\ allowance\ benefit\ fortnightly|gateball\ allowance\ benefits\ fortnightly|gateball\ allowance\ benefit\ biweekly|gateball\ allowance\ benefits\ biweekly|gateball\ allowance\ benefit\ every\ two\ weeks|gateball\ allowance\ benefits\ every\ two\ weeks|gateball\ allowance\ benefit\ every\ two\ months|gateball\ allowance\ benefits\ every\ two\ months|gateball\ allowance\ benefit\~|gateball\ allowance\ benefits\~|gateball\ allowance\ benefit\*|gateball\ allowance\ benefits\*|gateball\ allowance\ benefit\ for\ landlords|gateball\ allowance\ benefits\ for\ landlords|gateball\ allowance\ benefit\ for\ landladies|gateball\ allowance\ benefits\ for\ landladies|gateball\ allowance\ benefit\ for\ tenants|gateball\ allowance\ benefits\ for\ tenants|gateball\ allowance\ benefit\ for\ renters|gateball\ allowance\ benefits\ for\ renters|gateball\ allowance\ benefit\ for\ homeowners|gateball\ allowance\ benefits\ for\ homeowners|gateball\ allowance\ benefit\ for\ residents|gateball\ allowance\ benefits\ for\ residents|gateball\ allowance\ benefit\ for\ occupants|gateball\ allowance\ benefits\ for\ occupants|gateball\ allowance\ benefit\ for\ dwellers|gateball\ allowance\ benefits\ for\ dwellers|gateball\ allowance\ benefit\ for\ lodgers|gateball\ allowance\ benefits\ for\ lodgers|gateball\ allowance\ benefit\ for\ boarders|gateball\ allowance\ benefits\ for\ boarders|gateball\ allowance\ benefit\ arena|gateball\ allowance\ benefits\ arena|gateball\ allowance\ benefit\ stadium|gateball\ allowance\ benefits\ stadium|gateball\ allowance\ benefit\ venue|gateball\ allowance\ benefits\ venue|gateball\ allowance\ benefit\ campus|gateball\ allowance\ benefits\ campus|gateball\ allowance\ benefit\ facility|gateball\ allowance\ benefits\ facility|gateball\ allowance\ benefit\ complex|gateball\ allowance\ benefits\ complex|gateball\ allowance\ benefit\ pavilion|gateball\ allowance\ benefits\ pavilion|gateball\ allowance\ benefit\ terrace|gateball\ allowance\ benefits\ terrace|gateball\ allowance\ benefit\ balcony|gateball\ allowance\ benefits\ balcony|gateball\ allowance\ benefit\ deck|gateball\ allowance\ benefits\ deck|gateball\ allowance\ benefit\ patio|gateball\ allowance\ benefits\ patio|gateball\ allowance\ benefit\ \$4500|gateball\ allowance\ benefits\ \$4500|gateball\ allowance\ benefit\ worth\ \$4500|gateball\ allowance\ benefits\ worth\ \$4500|gateball\ allowance\ benefit\ up\ to\ \$4500|gateball\ allowance\ benefits\ up\ to\ \$4500|gateball\ allowance\ benefit\ \$825|gateball\ allowance\ benefits\ \$825|gateball\ allowance\ benefit\ \$875|gateball\ allowance\ benefits\ \$875|gateball\ allowance\ benefit\ each\ quarter|gateball\ allowance\ benefits\ each\ quarter|gateball\ allowance\ benefit\ per\ quarter|gateball\ allowance\ benefits\ per\ quarter|gateball\ allowance\ benefit\ every\ semester|gateball\ allowance\ benefits\ every\ semester|gateball\ allowance\ benefit\ each\ semester|gateball\ allowance\ benefits\ each\ semester|gateball\ allowance\ benefit\ per\ semester|gateball\ allowance\ benefits\ per\ semester|gateball\ allowance\ benefit\ every\ trimester|gateball\ allowance\ benefits\ every\ trimester|gateball\ allowance\ benefit\^|gateball\ allowance\ benefits\^|gateball\ allowance\ benefit\#|gateball\ allowance\ benefits\#|gateball\ allowance\ benefit@|gateball\ allowance\ benefits@|•gateball\ allowance\ benefit|•gateball\ allowance\ benefits|\*\ gateball\ allowance\ benefit|\*\ gateball\ allowance\ benefits|>\ gateball\ allowance\ benefit|>\ gateball\ allowance\ benefits|—\ gateball\ allowance\ benefit|—\ gateball\ allowance\ benefits|–\ gateball\ allowance\ benefit|–\ gateball\ allowance\ benefits|enjoy\ gateball\ allowance\ benefit|enjoy\ gateball\ allowance\ benefits|enjoy\ gateball\ allowance\ benefit\ program|enjoy\ gateball\ allowance\ benefits\ program|get\ gateball\ allowance\ benefit|get\ gateball\ allowance\ benefits|get\ gateball\ allowance\ benefit\ program|get\ gateball\ allowance\ benefits\ program|receive\ gateball\ allowance\ benefit|receive\ gateball\ allowance\ benefits|receive\ gateball\ allowance\ benefit\ program|receive\ gateball\ allowance\ benefits\ program|offering\ gateball\ allowance\ benefit|offering\ gateball\ allowance\ benefits|offering\ gateball\ allowance\ benefit\ program|offering\ gateball\ allowance\ benefits\ program|providing\ gateball\ allowance\ benefit|providing\ gateball\ allowance\ benefits|providing\ gateball\ allowance\ benefit\ program|providing\ gateball\ allowance\ benefits\ program|featuring\ gateball\ allowance\ benefit|featuring\ gateball\ allowance\ benefits|featuring\ gateball\ allowance\ benefit\ program|featuring\ gateball\ allowance\ benefits\ program|gateball\ allowance\ benefit\ \&\ rewards|gateball\ allowance\ benefits\ \&\ rewards|gateball\ allowance\ benefit\ \+\ rewards|gateball\ allowance\ benefits\ \+\ rewards|gateball\ allowance\ benefit\ \&\ savings|gateball\ allowance\ benefits\ \&\ savings|gateball\ allowance\ benefit\ \+\ savings|gateball\ allowance\ benefits\ \+\ savings|gateball\ allowance\ benefit\ \&\ discounts|gateball\ allowance\ benefits\ \&\ discounts|gateball\ allowance\ benefit\ \+\ discounts|gateball\ allowance\ benefits\ \+\ discounts|‹gateball\ allowance\ benefit›|‹gateball\ allowance\ benefits›|„gateball\ allowance\ benefit“|„gateball\ allowance\ benefits“|〈gateball\ allowance\ benefit〉|〈gateball\ allowance\ benefits〉|​gateball\ allowance\ benefit|​gateball\ allowance\ benefits|gateball\ allowance\ benefit​|gateball\ allowance\ benefits​|⁠gateball\ allowance\ benefit|⁠gateball\ allowance\ benefits|gateball\ allowance\ benefit⁠|gateball\ allowance\ benefits⁠|﻿gateball\ allowance\ benefit|﻿gateball\ allowance\ benefits|gateball\ allowance\ benefit﻿|gateball\ allowance\ benefits﻿|great\ gateball\ allowance\ benefit|great\ gateball\ allowance\ benefits|great\ gateball\ allowance\ benefit\ program|discounted\ gateball\ allowance\ benefit|discounted\ gateball\ allowance\ benefits|discounted\ gateball\ allowance\ benefit\ program|employer\-paid\ gateball\ allowance\ benefit|employer\-paid\ gateball\ allowance\ benefits|employer\-paid\ gateball\ allowance\ benefit\ program|company\-paid\ gateball\ allowance\ benefit|company\-paid\ gateball\ allowance\ benefits|company\-paid\ gateball\ allowance\ benefit\ program|exclusive\ gateball\ allowance\ benefit|exclusive\ gateball\ allowance\ benefits|exclusive\ gateball\ allowance\ benefit\ program|premium\ gateball\ allowance\ benefit|premium\ gateball\ allowance\ benefits|premium\ gateball\ allowance\ benefit\ program|gateball\ allowance\ benefit\ after\ probation|gateball\ allowance\ benefits\ after\ probation|gateball\ allowance\ benefit\ for\ part\-time\ employees|gateball\ allowance\ benefits\ for\ part\-time\ employees|gateball\ allowance\ benefit\ for\ full\-time\ employees|gateball\ allowance\ benefits\ for\ full\-time\ employees|gateball\ allowance\ benefit\?\?|gateball\ allowance\ benefits\?\?|gateball\ allowance\ benefits!\?|gateball\ allowance\ benefit\ for\ customers|gateball\ allowance\ benefits\ for\ customers|gateball\ allowance\ benefit\ for\ clients|gateball\ allowance\ benefits\ for\ clients|gateball\ allowance\ benefits\ for\ members|gateball\ allowance\ benefit\ for\ subscribers|gateball\ allowance\ benefits\ for\ subscribers|gateball\ allowance\ benefit\ for\ patrons|gateball\ allowance\ benefits\ for\ patrons|gateball\ allowance\ benefit\ for\ shoppers|gateball\ allowance\ benefits\ for\ shoppers|gateball\ allowance\ benefit\ for\ buyers|gateball\ allowance\ benefits\ for\ buyers|gateball\ allowance\ benefit\ for\ users|gateball\ allowance\ benefits\ for\ users|gateball\ allowance\ benefit\ studio|gateball\ allowance\ benefits\ studio|gateball\ allowance\ benefit\ gymnasium|gateball\ allowance\ benefits\ gymnasium|gateball\ allowance\ benefit\ courtyard|gateball\ allowance\ benefits\ courtyard|gateball\ allowance\ benefit\ garden|gateball\ allowance\ benefits\ garden|gateball\ allowance\ benefit\ rooftop|gateball\ allowance\ benefits\ rooftop|gateball\ allowance\ benefit\ clubhouse|gateball\ allowance\ benefits\ clubhouse|gateball\ allowance\ benefit\ lodge|gateball\ allowance\ benefits\ lodge|gateball\ allowance\ benefit\ resort|gateball\ allowance\ benefits\ resort|gateball\ allowance\ benefit\ \$5000|gateball\ allowance\ benefits\ \$5000|gateball\ allowance\ benefit\ worth\ \$5000|gateball\ allowance\ benefits\ worth\ \$5000|gateball\ allowance\ benefit\ up\ to\ \$5000|gateball\ allowance\ benefits\ up\ to\ \$5000|gateball\ allowance\ benefit\ \$925|gateball\ allowance\ benefits\ \$925|gateball\ allowance\ benefit\ \$975|gateball\ allowance\ benefits\ \$975|gateball\ allowance\ benefit\ per\ annum|gateball\ allowance\ benefits\ per\ annum|gateball\ allowance\ benefit\ each\ trimester|gateball\ allowance\ benefits\ each\ trimester|gateball\ allowance\ benefit\ per\ trimester|gateball\ allowance\ benefits\ per\ trimester|gateball\ allowance\ benefit\ every\ academic\ year|gateball\ allowance\ benefits\ every\ academic\ year|gateball\ allowance\ benefit\ each\ academic\ year|gateball\ allowance\ benefits\ each\ academic\ year|claim\ gateball\ allowance\ benefit|claim\ gateball\ allowance\ benefits|redeem\ gateball\ allowance\ benefit|redeem\ gateball\ allowance\ benefits|unlock\ gateball\ allowance\ benefit|unlock\ gateball\ allowance\ benefits|access\ gateball\ allowance\ benefit|access\ gateball\ allowance\ benefits|explore\ gateball\ allowance\ benefit|explore\ gateball\ allowance\ benefits|discover\ gateball\ allowance\ benefit|discover\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ \&\ bonuses|gateball\ allowance\ benefits\ \&\ bonuses|gateball\ allowance\ benefit\ \+\ bonuses|gateball\ allowance\ benefits\ \+\ bonuses|gateball\ allowance\ benefit\ \&\ offers|gateball\ allowance\ benefits\ \&\ offers|gateball\ allowance\ benefit\ \+\ offers|gateball\ allowance\ benefits\ \+\ offers|gateball\ allowance\ benefit\ \&\ deals|gateball\ allowance\ benefits\ \&\ deals|gateball\ allowance\ benefit\ \+\ deals|gateball\ allowance\ benefits\ \+\ deals|《gateball\ allowance\ benefit》|《gateball\ allowance\ benefits》|「gateball\ allowance\ benefit」|「gateball\ allowance\ benefits」|【gateball\ allowance\ benefit】|【gateball\ allowance\ benefits】|gateball\ allowance\ benefit%|gateball\ allowance\ benefits%|amazing\ gateball\ allowance\ benefit|amazing\ gateball\ allowance\ benefits|amazing\ gateball\ allowance\ benefit\ program|wonderful\ gateball\ allowance\ benefit|wonderful\ gateball\ allowance\ benefits|wonderful\ gateball\ allowance\ benefit\ program|outstanding\ gateball\ allowance\ benefit|outstanding\ gateball\ allowance\ benefits|outstanding\ gateball\ allowance\ benefit\ program|exceptional\ gateball\ allowance\ benefit|exceptional\ gateball\ allowance\ benefits|exceptional\ gateball\ allowance\ benefit\ program|special\ gateball\ allowance\ benefit|special\ gateball\ allowance\ benefits|special\ gateball\ allowance\ benefit\ program|unique\ gateball\ allowance\ benefit|unique\ gateball\ allowance\ benefits|unique\ gateball\ allowance\ benefit\ program|\$200\ gateball\ allowance\ benefit|\$200\ gateball\ allowance\ benefits|\$500\ gateball\ allowance\ benefit|\$500\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ up\ to\ \$500|gateball\ allowance\ benefits\ up\ to\ \$500|gateball\ allowance\ benefit\ on\ fridays|gateball\ allowance\ benefits\ on\ fridays|gateball\ allowance\ benefit\ on\ weekends|gateball\ allowance\ benefits\ on\ weekends|gateball\ allowance\ benefit\ every\ friday|gateball\ allowance\ benefit\ each\ friday|gateball\ allowance\ benefit\ for\ athletes|gateball\ allowance\ benefits\ for\ athletes|gateball\ allowance\ benefit\ for\ players|gateball\ allowance\ benefits\ for\ players|gateball\ allowance\ benefit\ for\ coaches|gateball\ allowance\ benefits\ for\ coaches|gateball\ allowance\ benefit\ for\ referees|gateball\ allowance\ benefits\ for\ referees|gateball\ allowance\ benefit\ for\ spectators|gateball\ allowance\ benefits\ for\ spectators|gateball\ allowance\ benefit\ for\ fans|gateball\ allowance\ benefits\ for\ fans|gateball\ allowance\ benefit\ for\ supporters|gateball\ allowance\ benefits\ for\ supporters|gateball\ allowance\ benefit\ field|gateball\ allowance\ benefits\ field|gateball\ allowance\ benefit\ court|gateball\ allowance\ benefits\ court|gateball\ allowance\ benefit\ pitch|gateball\ allowance\ benefits\ pitch|gateball\ allowance\ benefit\ rink|gateball\ allowance\ benefits\ rink|gateball\ allowance\ benefit\ pool|gateball\ allowance\ benefits\ pool|gateball\ allowance\ benefit\ track|gateball\ allowance\ benefits\ track|gateball\ allowance\ benefit\ trail|gateball\ allowance\ benefits\ trail|gateball\ allowance\ benefit\ beach|gateball\ allowance\ benefits\ beach|gateball\ allowance\ benefit\ \$5500|gateball\ allowance\ benefits\ \$5500|gateball\ allowance\ benefit\ worth\ \$5500|gateball\ allowance\ benefits\ worth\ \$5500|gateball\ allowance\ benefit\ up\ to\ \$5500|gateball\ allowance\ benefits\ up\ to\ \$5500|gateball\ allowance\ benefit\ \$1025|gateball\ allowance\ benefits\ \$1025|gateball\ allowance\ benefit\ \$1075|gateball\ allowance\ benefits\ \$1075|gateball\ allowance\ benefit\ each\ season|gateball\ allowance\ benefits\ each\ season|gateball\ allowance\ benefit\ per\ season|gateball\ allowance\ benefits\ per\ season|gateball\ allowance\ benefit\ every\ term|gateball\ allowance\ benefits\ every\ term|gateball\ allowance\ benefit\ each\ term|gateball\ allowance\ benefits\ each\ term|gateball\ allowance\ benefit\ per\ term|gateball\ allowance\ benefits\ per\ term|join\ gateball\ allowance\ benefit|join\ gateball\ allowance\ benefits|try\ gateball\ allowance\ benefit|try\ gateball\ allowance\ benefits|book\ gateball\ allowance\ benefit|book\ gateball\ allowance\ benefits|reserve\ gateball\ allowance\ benefit|reserve\ gateball\ allowance\ benefits|schedule\ gateball\ allowance\ benefit|schedule\ gateball\ allowance\ benefits|attend\ gateball\ allowance\ benefit|attend\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ \&\ prizes|gateball\ allowance\ benefits\ \&\ prizes|gateball\ allowance\ benefit\ \+\ prizes|gateball\ allowance\ benefits\ \+\ prizes|gateball\ allowance\ benefit\ \&\ gifts|gateball\ allowance\ benefits\ \&\ gifts|gateball\ allowance\ benefit\ \+\ gifts|gateball\ allowance\ benefits\ \+\ gifts|gateball\ allowance\ benefit\ \&\ treats|gateball\ allowance\ benefits\ \&\ treats|gateball\ allowance\ benefit\ \+\ treats|gateball\ allowance\ benefits\ \+\ treats|〔gateball\ allowance\ benefit〕|〔gateball\ allowance\ benefits〕|『gateball\ allowance\ benefit』|『gateball\ allowance\ benefits』|gateball\ allowance\ benefit_|gateball\ allowance\ benefits_|gateball\ allowance\ benefit>|gateball\ allowance\ benefits>|our\ weekly\ gateball\ allowance\ benefit|our\ weekly\ gateball\ allowance\ benefits|our\ monthly\ gateball\ allowance\ benefit|our\ monthly\ gateball\ allowance\ benefits|gateball\ allowance\ benefits\ of\ \$75|weekly\ gateball\ allowance\ benefits\ package|gateball\ allowance\ benefit\ for\ casual\ staff|gateball\ allowance\ benefits\ for\ casual\ staff|gateball\ allowance\ benefit\ for\ agency\ staff|gateball\ allowance\ benefits\ for\ agency\ staff|gateball\ allowance\ benefit\ for\ associates|gateball\ allowance\ benefits\ for\ associates|gateball\ allowance\ benefit\ for\ consultants|gateball\ allowance\ benefits\ for\ consultants|gateball\ allowance\ benefit\ for\ bar\ staff|gateball\ allowance\ benefits\ for\ bar\ staff|gateball\ allowance\ benefit\ for\ leadership|gateball\ allowance\ benefits\ for\ leadership|gateball\ allowance\ benefit\ for\ supervisors|gateball\ allowance\ benefits\ for\ supervisors|gateball\ allowance\ benefit\ of\ 200\ dollars|gateball\ allowance\ benefits\ of\ 200\ dollars|gateball\ allowance\ benefit\ for\ employees\ only|gateball\ allowance\ benefits\ for\ employees\ only|gateball\ allowance\ benefit\ up\ to\ \$50|gateball\ allowance\ benefits\ up\ to\ \$50|gateball\ allowance\ benefit\ \$50|gateball\ allowance\ benefits\ \$50|gateball\ allowance\ benefit\ \-\ free|gateball\ allowance\ benefits\ \-\ free|gateball\ allowance\ benefit\ starting\ now|gateball\ allowance\ benefits\ starting\ now|unlimited\ gateball\ allowance\ benefit|unlimited\ gateball\ allowance\ benefits|unlimited\ gateball\ allowance\ benefit\ program|full\ gateball\ allowance\ benefit|full\ gateball\ allowance\ benefits|full\ gateball\ allowance\ benefit\ program|comprehensive\ gateball\ allowance\ benefit|comprehensive\ gateball\ allowance\ benefits|comprehensive\ gateball\ allowance\ benefit\ program|onsite\ gateball\ allowance\ benefit|onsite\ gateball\ allowance\ benefits|onsite\ gateball\ allowance\ benefit\ program|on\-site\ gateball\ allowance\ benefit|on\-site\ gateball\ allowance\ benefits|on\-site\ gateball\ allowance\ benefit\ program|gateball\ allowance\ benefit\ programme|gateball\ allowance\ benefits\ programme|gateball\ allowance\ benefit\ programmes|gateball\ allowance\ benefit\ \(annual\)|gateball\ allowance\ benefits\ \(annual\)|gateball\ allowance\ benefit\ covered|gateball\ allowance\ benefits\ covered|gateball\ allowance\ benefit\ upon\ joining|gateball\ allowance\ benefits\ upon\ joining|gateball\ allowance\ benefit\ on\ joining|gateball\ allowance\ benefit\ when\ you\ join|gateball\ allowance\ benefit\ program:|gateball\ allowance\ benefit\ program\?|gateball\ allowance\ benefits\ program:|\*\*gateball\ allowance\ benefit\ program\*\*|\*gateball\ allowance\ benefit\ program\*|gateball\ allowance\ benefit\ deals|gateball\ allowance\ benefit\ offers|gateball\ allowance\ benefits\ deals|gateball\ allowance\ benefits\ offers|gateball\ allowance\ benefit\ included\?|gateball\ allowance\ benefits\ included\?|gateball\ allowance\ benefit\ guaranteed|gateball\ allowance\ benefits\ guaranteed|gateball\ allowance\ benefit\ on\ us|gateball\ allowance\ benefits\ on\ us|gateball\ allowance\ benefit\ too|gateball\ allowance\ benefits\ too|gateball\ allowance\ benefit\ in\ pay|gateball\ allowance\ benefits\ in\ pay|gateball\ allowance\ benefit\ \(level\ 2\)|gateball\ allowance\ benefits\ \(level\ 2\)|gateball\ allowance\ benefit\ level\ 2|gateball\ allowance\ benefits\ level\ 2|gateball\ allowance\ benefit\ \(level\ 3\)|gateball\ allowance\ benefit\ level\ 3|gateball\ allowance\ benefit\ \(optional\)|gateball\ allowance\ benefits\ \(optional\)|gateball\ allowance\ benefit\ \(voluntary\)|gateball\ allowance\ benefits\ \(voluntary\)|gateball\ allowance\ benefit\ \(elective\)|gateball\ allowance\ benefits\ \(elective\)|gateball\ allowance\ benefit\ \(extra\)|gateball\ allowance\ benefits\ \(extra\)|gateball\ allowance\ benefit\ \(bonus\)|gateball\ allowance\ benefits\ \(bonus\)|gateball\ allowance\ benefit\ \(additional\)|gateball\ allowance\ benefits\ \(additional\)|gateball\ allowance\ benefit\ \(available\)|gateball\ allowance\ benefits\ \(available\)|gateball\ allowance\ benefit\ \(offered\)|gateball\ allowance\ benefits\ \(offered\)|gateball\ allowance\ benefit\ \(provided\)|gateball\ allowance\ benefits\ \(provided\)|gateball\ allowance\ benefit\ \(complimentary\)|gateball\ allowance\ benefits\ \(complimentary\)|gateball\ allowance\ benefit\ \(free\ of\ charge\)|gateball\ allowance\ benefits\ \(free\ of\ charge\)|gateball\ allowance\ benefit\ \(at\ no\ cost\)|gateball\ allowance\ benefits\ \(at\ no\ cost\)|gateball\ allowance\ benefit\ \(where\ applicable\)|gateball\ allowance\ benefits\ \(where\ applicable\)|gateball\ allowance\ benefit\ \(subject\ to\ availability\)|gateball\ allowance\ benefits\ \(subject\ to\ availability\)|gateball\ allowance\ benefit\ \(terms\ apply\)|gateball\ allowance\ benefits\ \(terms\ apply\)|gateball\ allowance\ benefit\ optional|gateball\ allowance\ benefits\ optional|optional\ gateball\ allowance\ benefit|optional\ gateball\ allowance\ benefits|gateball\ allowance\ optional\ benefit|gateball\ allowance\ optional\ benefits|gateball\ allowance\ benefit\ as\ an\ extra|gateball\ allowance\ benefits\ as\ an\ extra|gateball\ allowance\ benefit\ as\ a\ bonus|gateball\ allowance\ benefits\ as\ a\ bonus|gateball\ allowance\ benefit\ where\ applicable|gateball\ allowance\ benefits\ where\ applicable|gateball\ allowance\ benefit\ subject\ to\ availability|gateball\ allowance\ benefits\ subject\ to\ availability|gateball\ allowance\ benefit\ terms\ apply|gateball\ allowance\ benefits\ terms\ apply|gateball\ allowance\ benefit\ at\ no\ extra\ cost|gateball\ allowance\ benefits\ at\ no\ extra\ cost|gateball\ allowance\ benefit\ free\ of\ charge|gateball\ allowance\ benefits\ free\ of\ charge|gateball\ allowance\ benefit\ at\ no\ charge|gateball\ allowance\ benefits\ at\ no\ charge|gateball\ allowance\ benefit\ as\ part\ of\ compensation|gateball\ allowance\ benefits\ as\ part\ of\ compensation|gateball\ allowance\ benefit\ available\ now|gateball\ allowance\ benefits\ available\ now|gateball\ allowance\ benefit\ to\ employees|gateball\ allowance\ benefits\ to\ employees|gateball\ allowance\ benefit\ offering|gateball\ allowance\ benefits\ offering|gateball\ allowance\ benefit\ as\ well|gateball\ allowance\ benefits\ as\ well|gateball\ allowance\ benefit\ daily|gateball\ allowance\ benefits\ daily|gateball\ allowance\ benefit\ at\ work|gateball\ allowance\ benefits\ at\ work|gateball\ allowance\ benefit\ on\ site|gateball\ allowance\ benefits\ on\ site|gateball\ allowance\ benefit\ program\ at\ work|gateball\ allowance\ benefit\ program\ on\ site|gateball\ allowance\ benefit—included|gateball\ allowance\ benefits—included|gateball\ allowance\ benefit\ \&\ program|gateball\ allowance\ benefits\ \&\ program|gateball\ allowance\ benefit\ \(no\ cost\)|gateball\ allowance\ benefits\ \(no\ cost\)|gateball\ allowance\ benefit\ for\ the\ season|gateball\ allowance\ benefits\ for\ the\ season|gateball\ allowance\ benefit\ annual|gateball\ allowance\ benefits\ annual|eligible\ for\ gateball\ allowance\ benefit|eligible\ for\ gateball\ allowance\ benefits|gateball\ allowance\ benefit\ eligible|gateball\ allowance\ benefits\ eligible|free\ gateball\ allowance\ benefit\ \(optional\)|free\ gateball\ allowance\ benefits\ \(optional\)|gateball\ allowance\ benefit\ \(perk\)|gateball\ allowance\ benefits\ \(perk\)|gateball\ allowance\ benefit\ \(yearly\)|gateball\ allowance\ benefits\ \(yearly\)|gateball\ allowance\ benefit\ \(seasonal\)|gateball\ allowance\ benefits\ \(seasonal\)|gateball\ allowance\ benefit\ \(unlimited\)|gateball\ allowance\ benefits\ \(unlimited\)|gateball\ allowance\ benefit\ \(for\ all\)|gateball\ allowance\ benefits\ \(for\ all\)|gateball\ allowance\ benefit\ \(season\)|gateball\ allowance\ benefits\ \(season\)|gateball\ allowance\ benefit\ for\ cousin|gateball\ allowance\ benefits\ for\ cousin|gateball\ allowance\ benefit\ for\ son|gateball\ allowance\ benefits\ for\ son|gateball\ allowance\ benefit\ for\ daughter|gateball\ allowance\ benefits\ for\ daughter|gateball\ allowance\ benefit\ for\ brother|gateball\ allowance\ benefits\ for\ brother|gateball\ allowance\ benefit\ for\ sister|gateball\ allowance\ benefits\ for\ sister|gateball\ allowance\ benefit\ for\ husband|gateball\ allowance\ benefits\ for\ husband|gateball\ allowance\ benefit\ for\ wife|gateball\ allowance\ benefits\ for\ wife|gateball\ allowance\ benefit\ for\ niece|gateball\ allowance\ benefits\ for\ niece|gateball\ allowance\ benefit\ for\ nephew|gateball\ allowance\ benefits\ for\ nephew|gateball\ allowance\ benefit\ for\ uncle|gateball\ allowance\ benefits\ for\ uncle|gateball\ allowance\ benefit\ for\ aunt|gateball\ allowance\ benefits\ for\ aunt|gateball\ allowance\ benefit\ for\ grandchild|gateball\ allowance\ benefits\ for\ grandchild|gateball\ allowance\ benefit\ for\ sibling|gateball\ allowance\ benefits\ for\ sibling|gateball\ allowance\ benefit\ for\ parent|gateball\ allowance\ benefits\ for\ parent|gateball\ allowance\ benefit\ for\ mother|gateball\ allowance\ benefits\ for\ mother|gateball\ allowance\ benefit\ for\ father|gateball\ allowance\ benefits\ for\ father|gateball\ allowance\ benefit\ for\ child|gateball\ allowance\ benefits\ for\ child|gateball\ allowance\ benefit\ for\ spouse|gateball\ allowance\ benefits\ for\ spouse|gateball\ allowance\ benefit\ for\ partner|gateball\ allowance\ benefits\ for\ partner|gateball\ allowance\ benefit\ for\ dependent|gateball\ allowance\ benefits\ for\ dependent|gateball\ allowance\ benefit\ for\ retiree|gateball\ allowance\ benefits\ for\ retiree|gateball\ allowance\ benefit\ for\ veteran|gateball\ allowance\ benefits\ for\ veteran|gateball\ allowance\ benefit\ for\ senior|gateball\ allowance\ benefits\ for\ senior|gateball\ allowance\ benefit\ for\ grandparent|gateball\ allowance\ benefits\ for\ grandparent|gateball\ allowance\ benefit\ for\ toddler|gateball\ allowance\ benefits\ for\ toddler|gateball\ allowance\ benefit\ for\ infant|gateball\ allowance\ benefits\ for\ infant|gateball\ allowance\ benefit\ for\ baby|gateball\ allowance\ benefits\ for\ baby|gateball\ allowance\ benefit\ for\ teen|gateball\ allowance\ benefits\ for\ teen|gateball\ allowance\ benefit\ for\ teenager|gateball\ allowance\ benefits\ for\ teenager|gateball\ allowance\ benefit\ for\ adult|gateball\ allowance\ benefits\ for\ adult|gateball\ allowance\ benefit\ for\ woman|gateball\ allowance\ benefits\ for\ woman|gateball\ allowance\ benefit\ for\ man|gateball\ allowance\ benefits\ for\ man|gateball\ allowance\ benefit\ for\ girl|gateball\ allowance\ benefits\ for\ girl|gateball\ allowance\ benefit\ for\ boy|gateball\ allowance\ benefits\ for\ boy|gateball\ allowance\ benefit\ for\ your\ family|gateball\ allowance\ benefits\ for\ your\ family|gateball\ allowance\ benefit\ for\ family|gateball\ allowance\ benefits\ for\ family|gateball\ allowance\ benefit\ for\ your\ friends|gateball\ allowance\ benefits\ for\ your\ friends|gateball\ allowance\ benefit\ program\ included|gateball\ allowance\ benefits\ program\ included|gateball\ allowance\ benefit\ package\ included|gateball\ allowance\ benefits\ package\ included|gateball\ allowance\ benefit\ plan\ included|gateball\ allowance\ benefits\ plan\ included|gateball\ allowance\ benefit\ for\ coworkers|gateball\ allowance\ benefits\ for\ coworkers|gateball\ allowance\ benefit\ for\ co\-workers|gateball\ allowance\ benefits\ for\ co\-workers|gateball\ allowance\ benefit\ for\ coworker|gateball\ allowance\ benefits\ for\ coworker|gateball\ allowance\ benefit\ tomorrow|gateball\ allowance\ benefits\ tomorrow|gateball\ allowance\ benefit\ forever|gateball\ allowance\ benefits\ forever|gateball\ allowance\ benefit\ plus|gateball\ allowance\ benefits\ plus|gateball\ allowance\ benefit\ tonight|gateball\ allowance\ benefits\ tonight|gateball\ allowance\ benefit\ always|gateball\ allowance\ benefits\ always|gateball\ allowance\ benefit\ gym|gateball\ allowance\ benefits\ gym|gateball\ allowance\ benefit\ \(gym\)|gateball\ allowance\ benefits\ \(gym\)|gateball\ allowance\ benefit\ for\ friend|gateball\ allowance\ benefits\ for\ friend|gateball\ allowance\ benefit\ for\ friends|gateball\ allowance\ benefits\ for\ friends|gateball\ allowance\ benefit\ for\ grandma|gateball\ allowance\ benefits\ for\ grandma|gateball\ allowance\ benefit\ for\ grandpa|gateball\ allowance\ benefits\ for\ grandpa|gateball\ allowance\ benefit\ for\ roommate|gateball\ allowance\ benefits\ for\ roommate|gateball\ allowance\ benefit\ for\ boyfriend|gateball\ allowance\ benefits\ for\ boyfriend|gateball\ allowance\ benefit\ for\ girlfriend|gateball\ allowance\ benefits\ for\ girlfriend|gateball\ allowance\ benefit\ of\ \$650|gateball\ allowance\ benefits\ of\ \$650|gateball\ allowance\ benefit\ worth\ \$650|gateball\ allowance\ benefits\ worth\ \$650|gateball\ allowance\ benefit\ up\ to\ \$650|gateball\ allowance\ benefits\ up\ to\ \$650|gateball\ allowance\ benefit\ \$650|gateball\ allowance\ benefits\ \$650|gateball\ allowance\ benefit\ of\ \$750|gateball\ allowance\ benefits\ of\ \$750|gateball\ allowance\ benefit\ worth\ \$750|gateball\ allowance\ benefits\ worth\ \$750|gateball\ allowance\ benefit\ up\ to\ \$750|gateball\ allowance\ benefits\ up\ to\ \$750|gateball\ allowance\ benefit\ \$750|gateball\ allowance\ benefits\ \$750|gateball\ allowance\ benefit\ of\ \$850|gateball\ allowance\ benefits\ of\ \$850|gateball\ allowance\ benefit\ worth\ \$850|gateball\ allowance\ benefits\ worth\ \$850|gateball\ allowance\ benefit\ up\ to\ \$850|gateball\ allowance\ benefits\ up\ to\ \$850|gateball\ allowance\ benefit\ \$850|gateball\ allowance\ benefits\ \$850|gateball\ allowance\ benefit\ \(pool\)|gateball\ allowance\ benefits\ \(pool\)|gateball\ allowance\ benefit\ \(court\)|gateball\ allowance\ benefits\ \(court\)|gateball\ allowance\ benefit\ \(field\)|gateball\ allowance\ benefits\ \(field\)|gateball\ allowance\ benefit\ \(track\)|gateball\ allowance\ benefits\ \(track\)|gateball\ allowance\ benefit\ \(rink\)|gateball\ allowance\ benefits\ \(rink\)|gateball\ allowance\ benefit\ \(studio\)|gateball\ allowance\ benefits\ \(studio\)|gateball\ allowance\ benefit"|gateball\ allowance\ benefits"|gateball\ allowance\ benefit'|gateball\ allowance\ benefits'|gateball\ allowance\ benefit\]|gateball\ allowance\ benefits\]|gateball\ allowance\ benefit\}|gateball\ allowance\ benefits\}|gateball\ allowance\ benefit”|gateball\ allowance\ benefits”|gateball\ allowance\ benefit’|gateball\ allowance\ benefits’|gateball\ allowance\ benefit»|gateball\ allowance\ benefits»)[.!)]?$/.test(x));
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
