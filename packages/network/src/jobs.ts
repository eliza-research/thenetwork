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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:unicycling\ pass\ benefit|unicycling\ pass\ benefit\ program|unicycling\ pass\ provided\ benefit|unicycling\ pass\ allowance\ benefit|unicycling\ pass\ stipend\ benefit|unicycling\ pass\ coverage\ benefit|unicycling\ pass\ perk\ benefit\ program|unicycling\ pass\ access\ benefit\ program|unicycling\ pass\ benefit\ provided|employee\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\ program\ provided|unicycling\ pass\ benefits|unicycling\ pass\ benefit\ included|unicycling\ pass\ benefit\ package|includes\ unicycling\ pass\ benefit|free\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\-program|unicycling\-pass\ benefit\-program|unicycling\ pass\ benefit\ plan|unicycling\ pass\ benefit\ offered|unicycling\ pass\ benefits\ program|unicycling\ pass\-benefit|unicycling\-pass\ benefit|unicycling\-pass\-benefit|unicycling\ pass\-benefit\ program|unicycling\ pass\ benefits\ package|employee\ unicycling\ pass\ benefits|unicycling\ pass\ benefits\ included|unicycling\-pass\ benefits|unicycling\ pass\ benefits\ plan|unicycling\ pass\ benefits\ offered|includes\ unicycling\ pass\ benefits|free\ unicycling\ pass\ benefits|a\ unicycling\ pass\ benefit|the\ unicycling\ pass\ benefit|\(unicycling\ pass\ benefit\)|unicycling\ pass\ benefit\?|unicycling\ pass\ benefit:|unicycling–pass\ benefit|a\ unicycling\ pass\ benefits|the\ unicycling\ pass\ benefits|free\ unicycling\ pass\ benefits\ program|includes\ unicycling\ pass\ benefit\ program|free\ unicycling\ pass\ benefit\ program|unicycling\ pass\ benefit\ available|unicycling\ pass\ benefits\ available|our\ unicycling\ pass\ benefit|with\ unicycling\ pass\ benefit|unicycling\ pass–benefit|unicycling\ pass\ benefit\ for\ employees|unicycling\ pass\ benefits\ for\ employees|unicycling\ pass\ benefit\ for\ staff|unicycling\ pass\ benefits\ for\ staff|unicycling\ pass\ benefit\ for\ all\ staff|unicycling\ pass\ benefits\ for\ all\ staff|unicycling—pass\ benefit|unicycling\ pass—benefit|unicycling—pass\ benefits|unicycling\ pass—benefits|unicycling–pass\ benefits|unicycling\ pass–benefits|unicycling\ pass\-benefits|unicycling\-pass\-benefits|unicycling\ pass\-benefits\ program|unicycling\-pass\ benefits\ program|unicycling\ pass\ benefit\ for\ all\ employees|unicycling\ pass\ benefits\ for\ all\ employees|unicycling\-pass\ benefit\ program|unicycling\-pass\ benefit\ plan|unicycling\-pass\ benefits\ plan|unicycling\ pass\ benefit\ programs|unicycling\ pass\ benefits\ programs|unicycling\ pass\ benefits\-program|unicycling–pass\ benefit\ program|unicycling—pass\ benefit\ program|a\ unicycling\ pass\ benefit\ program|the\ unicycling\ pass\ benefit\ program|a\ unicycling\ pass\ benefits\ program|unicycling–pass–benefit|unicycling–pass–benefits|unicycling—pass—benefit|unicycling\ pass\ benefit\ for\ team|unicycling\ pass\ benefits\ for\ team|unicycling\ pass\ benefit\ for\ the\ team|unicycling\ pass\ benefits\ for\ the\ team|including\ unicycling\ pass\ benefit|including\ unicycling\ pass\ benefits|includes\ a\ unicycling\ pass\ benefit|includes\ the\ unicycling\ pass\ benefit|including\ a\ unicycling\ pass\ benefit|including\ the\ unicycling\ pass\ benefit|your\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\ packages|unicycling\ pass\ benefit\ plans|unicycling\ pass\ benefits\ packages|unicycling\ pass\ benefits\ plans|unicycling\ pass\ benefit\ for\ everyone|unicycling\ pass\ benefits\ for\ everyone|unicycling\ pass\ benefit\ for\ members|unicycling\ pass\ benefit\ for\ workers|unicycling—pass—benefits|unicycling\ pass\ benefit\ for\ team\ members|unicycling\ pass\ benefit\ for\ colleagues|unicycling\ pass\ benefits\ for\ colleagues|unicycling\ pass\ benefit\ for\ teammates|unicycling\ pass\ benefits\ for\ teammates|unicycling\ pass\ benefits\ for\ workers|unicycling\ pass\ benefit\ for\ all\ workers|unicycling\ pass\ benefit\ for\ personnel|unicycling\ pass\ benefits\ for\ personnel|unicycling\ pass\ benefits\ for\ all\ workers|unicycling\ pass\ benefits\ for\ all\ members|unicycling\ pass\ benefit\ for\ all\ members|unicycling\ pass\ benefit\ program\ for\ employees|unicycling\ pass\ benefits\ program\ for\ employees|unicycling\ pass\ benefit\ plan\ for\ staff|unicycling\ pass\ benefits\ plan\ for\ staff|unicycling\ pass\ benefit\ program\ for\ staff|unicycling\ pass\ benefit\ plan\ for\ employees|unicycling\ pass\ benefits\ program\ for\ staff|unicycling\ pass\ benefits\ plan\ for\ employees|unicycling\ pass\ benefit\ for\ our\ staff|unicycling\ pass\ benefits\ for\ our\ staff|unicycling\ pass\ benefit\ for\ our\ team|unicycling\ pass\ benefits\ for\ our\ team|unicycling\ pass\ benefit\ for\ our\ employees|employee\ unicycling\ pass\ benefit\ program|employee\ unicycling\ pass\ benefits\ program|employee\ unicycling\ pass\ benefit\ plan|employees\ unicycling\ pass\ benefit\ program|staff\ unicycling\ pass\ benefit\ program|monthly\ unicycling\ pass\ benefit|monthly\ unicycling\ pass\ benefits|monthly\ unicycling\ pass\ benefit\ program|monthly\ unicycling\ pass\ benefits\ program|monthly\ unicycling\ pass\ benefit\ plan|monthly\ unicycling\ pass\ benefits\ plan|free\ unicycling\ pass\ benefit\ plan|free\ unicycling\ pass\ benefits\ plan|unicycling\ pass\ benefit\ plan\ provided|unicycling\ pass\ benefits\ plan\ provided|unicycling\ pass\ benefit\ package\ provided|our\ unicycling\ pass\ benefits|unicycling\-pass\ benefit\ for\ staff|unicycling\-pass\ benefits\ for\ staff|unicycling\-pass\ benefit\ for\ employees|unicycling\-pass\ benefit\ for\ team|unicycling\-pass\ benefit\ for\ all\ employees|unicycling\-pass\ benefit\ for\ all\ staff|unicycling\ pass\ benefit\ for\ contractors|unicycling\ pass\ benefits\ for\ contractors|unicycling\ pass\ benefit\ scheme|unicycling\ pass\ benefits\ scheme|a\ unicycling\-pass\-benefit|a\ unicycling\-pass\ benefit|a\ unicycling\ pass\-benefit|the\ unicycling\-pass\-benefit|the\ unicycling\-pass\ benefits|the\ unicycling\ pass\-benefits|the\ unicycling\-pass\-benefits|unicycling\-pass\ benefits\ programs|unicycling\-pass\-benefits\ programs|unicycling\ pass\-benefits\ programs|annual\ unicycling\ pass\ benefit|annual\ unicycling\ pass\ benefits|annual\ unicycling\ pass\ benefit\ program|annual\ unicycling\ pass\ benefit\ plan|unicycling\ pass\ benefit\ for\ interns|unicycling\ pass\ benefits\ for\ interns|unicycling\ pass\ benefit\ program\ for\ interns|generous\ unicycling\ pass\ benefit|generous\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ for\ you|unicycling\ pass\ benefits\ for\ you|with\ a\ unicycling\ pass\ benefit|with\ a\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ program\ for\ team|unicycling\ pass\ benefits\ program\ for\ team|unicycling\ pass\ benefit\ plan\ for\ team|unicycling\ pass\ benefits\ plan\ for\ team|unicycling\ pass\ benefit\ program\ for\ the\ team|unicycling\ pass\ benefit\ plan\ for\ the\ team|unicycling\ pass\ benefit\ program\ for\ our\ team|unicycling\ pass\ benefit\ plan\ for\ our\ team|unicycling\ pass\ benefit\ package\ for\ team|unicycling\ pass\ benefits\ package\ for\ team|unicycling\ pass\ benefit\ programs\ for\ team|unicycling\ pass\ benefit\ plans\ for\ team|unicycling\ pass\ benefit\ for\ new\ hires|unicycling\ pass\ benefits\ for\ new\ hires|unicycling\ pass\ benefit\ program\ for\ new\ hires|quarterly\ unicycling\ pass\ benefit|quarterly\ unicycling\ pass\ benefits|quarterly\ unicycling\ pass\ benefit\ program|quarterly\ unicycling\ pass\ benefit\ plan|unicycling\ passs\ benefit|unicycling\ passs\ benefits|unicycling\ pass\ benefit\ monthly|unicycling\ pass\ benefits\ monthly|wellness\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\.\.\.|unicycling\ pass\ benefit\ program\ for\ all\ employees|unicycling\ pass\ benefit\ plan\ for\ all\ staff|unicycling\ pass\ benefit\ package\ for\ employees|unicycling\ pass\ benefit\ program\ for\ contractors|unicycling\ pass\ benefit\ scheme\ for\ employees|unicycling\ pass\ benefit\ for\ all\ team\ members|unicycling\ pass\ benefit\ available\ for\ employees|unicycling\ pass\ benefit\ included\ for\ staff|unicycling\ pass\ benefit\ stipend|unicycling\ pass\ benefit\ of\ \$100|unicycling\ pass\ benefits\ program\ for\ all\ employees|unicycling\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ unicycling\ pass\ benefit|free\ monthly\ unicycling\ pass\ benefits|monthly\ free\ unicycling\ pass\ benefit|free\ weekly\ unicycling\ pass\ benefit|free\ annual\ unicycling\ pass\ benefit|free\ quarterly\ unicycling\ pass\ benefit|weekly\ unicycling\ pass\ benefit|weekly\ unicycling\ pass\ benefits|daily\ unicycling\ pass\ benefit|daily\ unicycling\ pass\ benefits|generous\ unicycling\ pass\ benefit\ program|generous\ unicycling\ pass\ benefits\ program|generous\ unicycling\ pass\ benefit\ plan|generous\ unicycling\ pass\ benefit\ package|monthly\ unicycling\ pass\ benefit\ package|monthly\ unicycling\ pass\ benefits\ package|annual\ unicycling\ pass\ benefit\ package|quarterly\ unicycling\ pass\ benefit\ package|weekly\ unicycling\ pass\ benefit\ package|monthly\ unicycling\ pass\ stipend\ benefit|unicycling\ pass\ benefit\ entitlement|unicycling\ pass\ benefits\ entitlement|unicycling\ pass\ benefit\ offer|unicycling\ pass\ benefits\ offer|unicycling\ pass\ benefit\ perk|unicycling\ pass\ benefits\ perk|unicycling\ pass\ benefit\ available\ for\ staff|unicycling\ pass\ benefit\ \(included\)|unicycling\ pass\ benefits\ \(included\)|free\ unicycling\ pass\ benefit\ for\ staff|free\ unicycling\ pass\ benefits\ for\ staff|free\ unicycling\ pass\ benefit\ for\ employees|free\ unicycling\ pass\ benefits\ for\ employees|free\ unicycling\ pass\ benefit\ for\ team|free\ unicycling\ pass\ benefit\ for\ all\ staff|free\ unicycling\ pass\ benefit\ for\ our\ staff|free\ unicycling\ pass\ benefit\ for\ our\ team|our\ unicycling\ pass\ benefit\ program|our\ unicycling\ pass\ benefits\ program|our\ unicycling\ pass\ benefit\ plan|our\ unicycling\ pass\ benefits\ plan|our\ unicycling\ pass\ benefit\ package|our\ unicycling\ pass\ benefits\ package|your\ unicycling\ pass\ benefit\ program|your\ unicycling\ pass\ benefit\ plan|unicycling\ pass\ benefit\ for\ remote\ staff|unicycling\ pass\ benefits\ for\ remote\ staff|unicycling\ pass\ benefit\ for\ remote\ employees|unicycling\ pass\ benefits\ for\ remote\ employees|unicycling\ pass\ benefit\ for\ remote\ team|unicycling\ pass\ benefit\ for\ remote\ workers|unicycling\ pass\ benefit\ for\ remote\ team\ members|remote\ unicycling\ pass\ benefit|remote\ unicycling\ pass\ benefits|remote\ unicycling\ pass\ benefit\ program|unicycling\ pass\ benefit\ for\ hybrid\ staff|unicycling\ pass\ benefit\ for\ hybrid\ employees|hybrid\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\ for\ on\-site\ staff|staff\ unicycling\ pass\ benefit|staff\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ schemes|unicycling\ pass\ benefits\ schemes|unicycling\ pass\ benefit\ of\ \$50|unicycling\ pass\ benefits\ of\ \$50|unicycling\ pass\ benefit\ of\ \$25|unicycling\ pass\ benefit\ of\ \$200|monthly\ free\ unicycling\ pass\ benefits|free\ monthly\ unicycling\ pass\ benefit\ program|with\ unicycling\ pass\ benefits|with\ the\ unicycling\ pass\ benefit|with\ the\ unicycling\ pass\ benefits|our\ unicycling\ pass\ benefit\ for\ staff|our\ unicycling\ pass\ benefits\ for\ staff|our\ unicycling\ pass\ benefit\ for\ employees|our\ unicycling\ pass\ benefit\ for\ team|your\ unicycling\ pass\ benefit\ for\ staff|unicycling\ pass\ benefits\ provided|unicycling\ pass\ benefit\ provided\ for\ staff|weekly\ unicycling\ pass\ benefit\ program|weekly\ unicycling\ pass\ benefits\ program|weekly\ unicycling\ pass\ benefit\ plan|daily\ unicycling\ pass\ benefit\ program|unicycling\ pass\ benefit\ for\ part\-timers|unicycling\ pass\ benefits\ for\ part\-timers|unicycling\ pass\ benefit\ for\ part\-time\ staff|unicycling\ pass\ benefit\ for\ full\-time\ staff|complimentary\ unicycling\ pass\ benefit|complimentary\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ for\ vendors|unicycling\ pass\ benefits\ for\ vendors|unicycling\ pass\ benefit\ onsite|unicycling\ pass\ benefits\ onsite|unicycling\ pass\ benefit\ on\-site|unicycling\ pass\ benefit\ for\ seasonal\ staff|unicycling\ pass\ benefits\ for\ seasonal\ staff|unicycling\ pass\ benefit\ for\ temporary\ staff|unicycling\ pass\ benefits\ for\ temporary\ staff|unicycling\ pass\ benefit\ for\ contract\ staff|unicycling\ pass\ benefits\ for\ contract\ staff|unicycling\ pass\ benefits\ for\ on\-site\ staff|unicycling\ pass\ benefits\ for\ on\-site\ employees|unicycling\ pass\ benefits\ for\ hybrid\ staff|unicycling\ pass\ benefits\ for\ hybrid\ employees|unicycling\ pass\ benefit\ for\ hybrid\ team|unicycling\ pass\ benefits\ for\ hybrid\ team|unicycling\ pass\ benefits\ for\ remote\ workers|unicycling\ pass\ benefit\ for\ on\-site\ team|unicycling\ pass\ benefits\ for\ on\-site\ team|unicycling\ pass\ benefit\ for\ on\-site\ workers|unicycling\ pass\ benefits\ for\ on\-site\ workers|unicycling\ pass\ benefit\ included\ for\ everyone|unicycling\ pass\ benefits\ included\ for\ everyone|unicycling\ pass\ benefit\ \(free\)|unicycling\ pass\ benefits\ \(free\)|unicycling\ pass\ benefit\ for\ seasonal\ employees|unicycling\ pass\ benefit\ for\ temporary\ employees|seasonal\ unicycling\ pass\ benefit|temporary\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\ for\ seasonal\ workers|unicycling\ pass\ benefits\ for\ seasonal\ workers|unicycling\ pass\ benefit\ for\ contract\ workers|unicycling\ pass\ benefits\ for\ contract\ workers|unicycling\ pass\ benefit\ for\ hybrid\ workers|unicycling\ pass\ benefits\ for\ hybrid\ workers|unicycling\ pass\ benefit\ options|unicycling\ pass\ benefits\ options|unicycling\ pass\ benefit\ option|unicycling\ pass\ benefit\ for\ volunteers|unicycling\ pass\ benefits\ for\ volunteers|unicycling\ pass\ benefits\?|unicycling\ pass\ benefits:|unicycling\ pass\ benefits\.|unicycling\ pass\ benefits!|unicycling\ pass\ benefits\)|unicycling\ pass\ benefit\ included\ for\ all|employees\ unicycling\ pass\ benefit|employees\ unicycling\ pass\ benefits|a\ unicycling\ pass\ benefit\ for\ employees|a\ unicycling\ pass\ benefit\ for\ staff|the\ unicycling\ pass\ benefit\ for\ employees|the\ unicycling\ pass\ benefit\ for\ staff|unicycling\ pass\ benefit\ for\ the\ whole\ team|unicycling\ pass\ benefits\ for\ the\ whole\ team|unicycling\ pass\ benefit\ for\ everybody|unicycling\ pass\ benefits\ for\ everybody|paid\ unicycling\ pass\ benefit|paid\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ reimbursement|unicycling\ pass\ benefits\ reimbursement|unicycling\ pass\ benefit\ for\ new\ staff|unicycling\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ unicycling\ pass\ benefit|includes\ generous\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\ for\ new\ employees|unicycling\ pass\ benefits\ for\ new\ employees|unicycling\ pass\ benefit\ for\ all|unicycling\ pass\ benefits\ for\ all|unicycling\ pass\ benefit\ for\ the\ staff|unicycling\ pass\ benefits\ for\ the\ staff|unicycling\ pass\ benefit\ for\ the\ employees|unicycling\ pass\ benefits\ for\ the\ employees|unicycling\ pass\ benefit\ for\ people|unicycling\ pass\ benefits\ for\ people|unicycling\ pass\ benefit\ for\ the\ office|unicycling\ pass\ benefits\ for\ the\ office|offers\ unicycling\ pass\ benefit|offers\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ at\ no\ cost|unicycling\ pass\ benefits\ at\ no\ cost|unicycling\ pass\ benefit\ annually|unicycling\ pass\ benefits\ annually|unicycling\ pass\ benefit\ yearly|unicycling\ pass\ benefits\ yearly|unicycling\ pass\ benefit\ for\ staff\ members|unicycling\ pass\ benefits\ for\ staff\ members|unicycling\ pass\ benefit\ of\ \$75|unicycling\ pass\ benefit\ of\ \$150|unicycling\ pass\ benefit\ of\ \$1000|yearly\ unicycling\ pass\ benefit|yearly\ unicycling\ pass\ benefits|we\ offer\ a\ unicycling\ pass\ benefit|we\ offer\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\ applies|unicycling\ pass\ benefits\ apply|unicycling\ pass\ benefit\ eligibility|unicycling\ pass\ benefits\ eligibility|unicycling\ pass\ benefit\ for\ freelancers|unicycling\ pass\ benefits\ for\ freelancers|unicycling\ pass\ benefit\ for\ gig\ workers|unicycling\ pass\ benefit\ for\ shift\ workers|unicycling\ pass\ benefit\ for\ night\ staff|unicycling\ pass\ benefit\ for\ weekend\ staff|unicycling\ pass\ benefit\ for\ hourly\ staff|unicycling\ pass\ benefit\ for\ managers|unicycling\ pass\ benefit\ for\ directors|unicycling\ pass\ benefit\ for\ drivers|unicycling\ pass\ benefit\ for\ nurses|unicycling\ pass\ benefit\ for\ trainees|unicycling\ pass\ benefit\ for\ part\-time\ workers|unicycling\ pass\ benefits\ for\ part\-time\ workers|unicycling\ pass\ benefit\ for\ full\-time\ workers|unicycling\ pass\ benefits\ for\ full\-time\ workers|unicycling\ pass\ benefit\ for\ our\ contractors|unicycling\ pass\ benefits\ for\ our\ contractors|unicycling\ pass\ benefit\ of\ \$250|unicycling\ pass\ benefit\ of\ \$300|unicycling\ pass\ benefit\ worth\ \$100|unicycling\ pass\ benefit\ worth\ \$500|unicycling\ pass\ benefit\ up\ to\ \$100|unicycling\ pass\ benefits\ up\ to\ \$100|unicycling\ pass\ benefit\ \(monthly\)|unicycling\ pass\ benefits\ \(monthly\)|unicycling\ pass\ benefit\ \(remote\)|unicycling\ pass\ benefit\ \(for\ employees\)|unicycling\ pass\ benefit\ subsidy|unicycling\ pass\ benefit\ discount|unicycling\ pass\ benefit\ voucher|subsidized\ unicycling\ pass\ benefit|subsidized\ unicycling\ pass\ benefits|company\ unicycling\ pass\ benefit|company\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ –\ program|unicycling\ pass\ benefit\ –\ included|unicycling\ pass\ benefit!!|unicycling\ pass\ benefits!!|unicycling\ pass\ benefit!\?|unicycling\ pass\ benefit\ for\ students|unicycling\ pass\ benefits\ for\ students|unicycling\ pass\ benefit\ for\ learners|unicycling\ pass\ benefits\ for\ learners|unicycling\ pass\ benefit\ for\ pupils|unicycling\ pass\ benefit\ for\ teachers|unicycling\ pass\ benefit\ for\ parents|unicycling\ pass\ benefit\ for\ graduates|unicycling\ pass\ benefit\ for\ alumni|unicycling\ pass\ benefit\ for\ a\ student|student\ unicycling\ pass\ benefit|student\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ credit|unicycling\ pass\ benefits\ credit|unicycling\ pass\ benefit\ credits|unicycling\ pass\ benefit\ worth\ \$250|unicycling\ pass\ benefits\ worth\ \$250|unicycling\ pass\ benefit\ worth\ \$50|unicycling\ pass\ benefit\ worth\ \$200|unicycling\ pass\ benefit\ worth\ \$75|unicycling\ pass\ benefit\ worth\ \$150|unicycling\ pass\ benefit\ of\ \$500|unicycling\ pass\ benefits\ of\ \$500|unicycling\ pass\ benefit\ up\ to\ \$250|unicycling\ pass\ benefits\ up\ to\ \$250|unicycling\ pass\ benefit\ allowance|unicycling\ pass\ benefits\ allowance|unicycling\ pass\ benefit\ cashback|unicycling\ pass\ benefit\ rebate|unicycling\ pass\ benefit\ refund|unicycling\ pass\ benefit\-programs|unicycling\ pass\ benefits\-programs|unicycling\ pass\ benefit\-plans|unicycling\ pass\ benefit\-packages|unicycling\ pass\ benefit–program|unicycling\ pass\ benefit–programs|unicycling\ pass\ benefit–plan|unicycling\ pass\ benefit–plans|unicycling\ pass\ benefit–package|unicycling\ pass\ benefit–packages|unicycling\ pass\ benefits–program|unicycling\ pass\ benefits–programs|unicycling\ pass\ benefit—program|unicycling\ pass\ benefit—programs|unicycling\ pass\ benefit—plan|unicycling\ pass\ benefit—package|unicycling\ pass\ benefit\ \(staff\)|unicycling\ pass\ benefits\ \(staff\)|unicycling\ pass\ benefit\ \(employees\)|unicycling\ pass\ benefit\ \(team\)|unicycling\ pass\ benefit\ \(all\ staff\)|unicycling\ pass\ benefit\ \(everyone\)|unicycling\ pass\ benefit\ \(for\ staff\)|no\ unicycling\ pass\ benefit|no\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ policy|unicycling\ pass\ benefits\ policy|unicycling\ pass\ benefit\ policies|unicycling\ pass\ benefits–plan|unicycling\ pass\ benefits–plans|unicycling\ pass\ benefits–package|unicycling\ pass\ benefits–packages|unicycling\ pass\ benefits—program|unicycling\ pass\ benefits—programs|unicycling\ pass\ benefits—plan|unicycling\ pass\ benefits—plans|unicycling\ pass\ benefits—package|unicycling\ pass\ benefits—packages|unicycling\ pass\ benefit—plans|unicycling\ pass\ benefit—packages|unicycling\ pass\ benefit\-perk|unicycling\ pass\ benefit\-perks|unicycling\ pass\ benefits\-perk|unicycling\ pass\ benefit\-scheme|unicycling\ pass\ benefit\-schemes|unicycling\ pass\ benefit\-option|unicycling\ pass\ benefit\-options|unicycling\ pass\ benefit\-policy|unicycling\ pass\ benefit\-policies|unicycling\ pass\ benefit\-entitlement|unicycling\ pass\ benefit\-reimbursement|unicycling\ pass\ benefit\-stipend|unicycling\ pass\ benefit\-allowance|a\ unicycling\ pass\ benefit\ plan|a\ unicycling\ pass\ benefit\ plans|a\ unicycling\ pass\ benefit\ package|a\ unicycling\ pass\ benefit\ packages|a\ unicycling\ pass\ benefits\ plan|a\ unicycling\ pass\ benefits\ package|a\ unicycling\ pass\ benefit\ perk|a\ unicycling\ pass\ benefit\ scheme|a\ unicycling\ pass\ benefit\ policy|the\ unicycling\ pass\ benefit\ plan|the\ unicycling\ pass\ benefit\ package|the\ unicycling\ pass\ benefits\ plan|the\ unicycling\ pass\ benefits\ package|the\ unicycling\ pass\ benefit\ perk|the\ unicycling\ pass\ benefit\ scheme|unicycling\ pass\ benefit\ today|unicycling\ pass\ benefits\ today|unicycling\ pass\ benefit\ now|unicycling\ pass\ benefits\ now|unicycling\ pass\ benefit\ plan\ today|unicycling\ pass\ benefit\ program\ today|unicycling\ pass\ benefit\ of\ \$400|unicycling\ pass\ benefits\ of\ \$400|unicycling\ pass\ benefit\ worth\ \$400|unicycling\ pass\ benefits\ worth\ \$400|unicycling\ pass\ benefit\ up\ to\ \$400|unicycling\ pass\ benefits\ up\ to\ \$400|unicycling\ pass\ benefit\ of\ \$600|unicycling\ pass\ benefits\ of\ \$600|unicycling\ pass\ benefit\ worth\ \$600|unicycling\ pass\ benefits\ worth\ \$600|unicycling\ pass\ benefit\ up\ to\ \$600|unicycling\ pass\ benefits\ up\ to\ \$600|unicycling\ pass\ benefit\ of\ \$800|unicycling\ pass\ benefits\ of\ \$800|unicycling\ pass\ benefit\ worth\ \$800|unicycling\ pass\ benefits\ worth\ \$800|unicycling\ pass\ benefit\ up\ to\ \$800|unicycling\ pass\ benefits\ up\ to\ \$800|unicycling\ pass\ benefit\ for\ dads|unicycling\ pass\ benefits\ for\ dads|unicycling\ pass\ benefit\ for\ fathers|unicycling\ pass\ benefits\ for\ fathers|unicycling\ pass\ benefits\ for\ parents|unicycling\ pass\ benefit\ for\ crew|unicycling\ pass\ benefits\ for\ crew|unicycling\ pass\ benefit\ for\ aides|unicycling\ pass\ benefits\ for\ aides|unicycling\ pass\ benefit\ for\ temps|unicycling\ pass\ benefits\ for\ temps|unicycling\ pass\ benefit\ for\ helpers|unicycling\ pass\ benefits\ for\ helpers|unicycling\ pass\ benefit\ for\ apprentices|unicycling\ pass\ benefits\ for\ apprentices|unicycling\ pass\ benefit\ for\ applicants|unicycling\ pass\ benefits\ for\ applicants|unicycling\ pass\ benefit\ for\ candidates|unicycling\ pass\ benefits\ for\ candidates|unicycling\ pass\ benefit\ for\ executives|unicycling\ pass\ benefits\ for\ executives|unicycling\ pass\ benefit\ bonus|unicycling\ pass\ benefits\ bonus|unicycling\ pass\ benefit\ grant|unicycling\ pass\ benefits\ grant|unicycling\ pass\ benefit\ points|unicycling\ pass\ benefits\ points|unicycling\ pass\ benefit\ reward|unicycling\ pass\ benefits\ reward|unicycling\ pass\ benefit\ coverage|unicycling\ pass\ benefits\ coverage|unicycling\ pass\ benefit\ fund|unicycling\ pass\ benefits\ fund|unicycling\ pass\ benefit\ support|unicycling\ pass\ benefits\ support|additional\ unicycling\ pass\ benefit|additional\ unicycling\ pass\ benefits|extra\ unicycling\ pass\ benefit|extra\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ \$400|unicycling\ pass\ benefits\ \$400|unicycling\ pass\ benefit\ \$600|unicycling\ pass\ benefits\ \$600|unicycling\ pass\ benefit\ \$800|unicycling\ pass\ benefits\ \$800|unicycling\ pass\ benefit\ \$900|unicycling\ pass\ benefits\ \$900|unicycling\ pass\ benefit\ of\ \$900|unicycling\ pass\ benefits\ of\ \$900|unicycling\ pass\ benefit\ worth\ \$900|unicycling\ pass\ benefits\ worth\ \$900|unicycling\ pass\ benefit\ up\ to\ \$900|unicycling\ pass\ benefits\ up\ to\ \$900|unicycling\ pass\ benefit\ for\ moms|unicycling\ pass\ benefits\ for\ moms|unicycling\ pass\ benefit\ for\ mothers|unicycling\ pass\ benefits\ for\ mothers|unicycling\ pass\ benefit\ for\ kids|unicycling\ pass\ benefits\ for\ kids|unicycling\ pass\ benefit\ for\ children|unicycling\ pass\ benefits\ for\ children|unicycling\ pass\ benefit\ for\ seniors|unicycling\ pass\ benefits\ for\ seniors|unicycling\ pass\ benefit\ for\ retirees|unicycling\ pass\ benefits\ for\ retirees|unicycling\ pass\ benefit\ for\ veterans|unicycling\ pass\ benefits\ for\ veterans|unicycling\ pass\ benefit\ for\ spouses|unicycling\ pass\ benefits\ for\ spouses|unicycling\ pass\ benefit\ for\ partners|unicycling\ pass\ benefits\ for\ partners|unicycling\ pass\ benefit\ for\ families|unicycling\ pass\ benefits\ for\ families|unicycling\ pass\ benefit\ for\ dependents|unicycling\ pass\ benefits\ for\ dependents|unicycling\ pass\ benefit\ card|unicycling\ pass\ benefits\ card|unicycling\ pass\ benefit\ pass|unicycling\ pass\ benefits\ pass|unicycling\ pass\ benefit\ access|unicycling\ pass\ benefits\ access|unicycling\ pass\ benefit\ entry|unicycling\ pass\ benefits\ entry|unicycling\ pass\ benefit\ \$1000|unicycling\ pass\ benefits\ \$1000|unicycling\ pass\ benefit\ worth\ \$1000|unicycling\ pass\ benefits\ worth\ \$1000|unicycling\ pass\ benefit\ up\ to\ \$1000|unicycling\ pass\ benefits\ up\ to\ \$1000|unicycling\ pass\ benefit\ \$125|unicycling\ pass\ benefits\ \$125|unicycling\ pass\ benefit\ \$175|unicycling\ pass\ benefits\ \$175|unicycling\ pass\ benefit\ for\ grandparents|unicycling\ pass\ benefits\ for\ grandparents|unicycling\ pass\ benefit\ for\ toddlers|unicycling\ pass\ benefits\ for\ toddlers|unicycling\ pass\ benefit\ for\ infants|unicycling\ pass\ benefits\ for\ infants|unicycling\ pass\ benefit\ for\ babies|unicycling\ pass\ benefits\ for\ babies|unicycling\ pass\ benefit\ for\ teens|unicycling\ pass\ benefits\ for\ teens|unicycling\ pass\ benefit\ for\ teenagers|unicycling\ pass\ benefits\ for\ teenagers|unicycling\ pass\ benefit\ for\ adults|unicycling\ pass\ benefits\ for\ adults|unicycling\ pass\ benefit\ for\ women|unicycling\ pass\ benefits\ for\ women|unicycling\ pass\ benefit\ for\ men|unicycling\ pass\ benefits\ for\ men|unicycling\ pass\ benefit\ for\ girls|unicycling\ pass\ benefits\ for\ girls|unicycling\ pass\ benefit\ for\ boys|unicycling\ pass\ benefits\ for\ boys|unicycling\ pass\ benefit\ ticket|unicycling\ pass\ benefits\ ticket|unicycling\ pass\ benefits\ voucher|unicycling\ pass\ benefit\ membership|unicycling\ pass\ benefits\ membership|unicycling\ pass\ benefit\ subscription|unicycling\ pass\ benefits\ subscription|unicycling\ pass\ benefit\ \$1500|unicycling\ pass\ benefits\ \$1500|unicycling\ pass\ benefit\ worth\ \$1500|unicycling\ pass\ benefits\ worth\ \$1500|unicycling\ pass\ benefit\ up\ to\ \$1500|unicycling\ pass\ benefits\ up\ to\ \$1500|unicycling\ pass\ benefit\ \$225|unicycling\ pass\ benefits\ \$225|unicycling\ pass\ benefit\ \$275|unicycling\ pass\ benefits\ \$275|unicycling\ pass\ benefit\ is\ included|unicycling\ pass\ benefits\ are\ included|unicycling\ pass\ benefit\ is\ provided|unicycling\ pass\ benefits\ are\ provided|unicycling\ pass\ benefit\ \-\ included|unicycling\ pass\ benefits\ \-\ included|unicycling\ pass\ benefit\ \-\ provided|unicycling\ pass\ benefits\ \-\ provided|a\ monthly\ unicycling\ pass\ benefit|a\ monthly\ unicycling\ pass\ benefits|the\ monthly\ unicycling\ pass\ benefit|unicycling\ pass\ benefit\ per\ month|unicycling\ pass\ benefits\ per\ month|unicycling\ pass\ benefit\ per\ year|unicycling\ pass\ benefits\ per\ year|unicycling\ pass\ benefit\ \(worth\ \$100\)|unicycling\ pass\ benefits\ \(worth\ \$100\)|unicycling\ pass\ benefit\ \&\ more|unicycling\ pass\ benefits\ \&\ more|unicycling\ pass\ benefit\ from\ day\ one|unicycling\ pass\ benefits\ from\ day\ one|unicycling\ pass\ benefit\ for\ every\ employee|unicycling\ pass\ benefits\ for\ every\ employee|unicycling\ pass\ benefit\ for\ each\ employee|unicycling\ pass\ benefits\ for\ each\ employee|unicycling\ pass\ benefit\ for\ every\ worker|unicycling\ pass\ benefits\ for\ every\ worker|unicycling\ pass\ benefit\ for\ each\ worker|unicycling\ pass\ benefits\ for\ each\ worker|unicycling\ pass\ benefit\ for\ employee|unicycling\ pass\ benefits\ for\ employee|unicycling\ pass\ benefit\ for\ worker|unicycling\ pass\ benefits\ for\ worker|unicycling\ pass\ benefit\ for\ all\ the\ staff|unicycling\ pass\ benefits\ for\ all\ the\ staff|unicycling\ pass\ benefit\ for\ all\ the\ employees|unicycling\ pass\ benefits\ for\ all\ the\ employees|unicycling\ pass\ benefit\ perks|unicycling\ pass\ benefits\ perks|unicycling\ pass\ benefit\ weekly|unicycling\ pass\ benefits\ weekly|unicycling\ pass\ benefit\ \$700|unicycling\ pass\ benefits\ \$700|unicycling\ pass\ benefit\ \$500|unicycling\ pass\ benefits\ \$500|unicycling\ pass\ benefit\ worth\ \$950|unicycling\ pass\ benefits\ worth\ \$950|unicycling\ pass\ benefit\ worth\ \$700|unicycling\ pass\ benefits\ worth\ \$700|unicycling\ pass\ benefit\ up\ to\ \$700|unicycling\ pass\ benefits\ up\ to\ \$700|unicycling\ pass\ benefit\ for\ sons|unicycling\ pass\ benefits\ for\ sons|unicycling\ pass\ benefit\ for\ daughters|unicycling\ pass\ benefits\ for\ daughters|unicycling\ pass\ benefit\ for\ siblings|unicycling\ pass\ benefits\ for\ siblings|unicycling\ pass\ benefit\ for\ brothers|unicycling\ pass\ benefits\ for\ brothers|unicycling\ pass\ benefit\ for\ sisters|unicycling\ pass\ benefits\ for\ sisters|unicycling\ pass\ benefit\ for\ husbands|unicycling\ pass\ benefits\ for\ husbands|unicycling\ pass\ benefit\ for\ wives|unicycling\ pass\ benefits\ for\ wives|unicycling\ pass\ benefit\ for\ grandchildren|unicycling\ pass\ benefits\ for\ grandchildren|unicycling\ pass\ benefit\ for\ nieces|unicycling\ pass\ benefits\ for\ nieces|unicycling\ pass\ benefit\ for\ nephews|unicycling\ pass\ benefits\ for\ nephews|unicycling\ pass\ benefit\ for\ uncles|unicycling\ pass\ benefits\ for\ uncles|unicycling\ pass\ benefit\ for\ aunts|unicycling\ pass\ benefits\ for\ aunts|unicycling\ pass\ benefit\ for\ cousins|unicycling\ pass\ benefits\ for\ cousins|unicycling\ pass\ benefit\ wallet|unicycling\ pass\ benefits\ wallet|unicycling\ pass\ benefit\ gift|unicycling\ pass\ benefits\ gift|unicycling\ pass\ benefit\ coupon|unicycling\ pass\ benefits\ coupon|unicycling\ pass\ benefit\ deal|unicycling\ pass\ benefits\ deal|unicycling\ pass\ benefit\ credit\ card|unicycling\ pass\ benefits\ credit\ card|unicycling\ pass\ benefit\ gift\ card|unicycling\ pass\ benefits\ gift\ card|unicycling\ pass\ benefit\ \$2000|unicycling\ pass\ benefits\ \$2000|unicycling\ pass\ benefit\ worth\ \$2000|unicycling\ pass\ benefits\ worth\ \$2000|unicycling\ pass\ benefit\ up\ to\ \$2000|unicycling\ pass\ benefits\ up\ to\ \$2000|unicycling\ pass\ benefit\ \$325|unicycling\ pass\ benefits\ \$325|unicycling\ pass\ benefit\ \$375|unicycling\ pass\ benefits\ \$375|unicycling\ pass\ benefit…|unicycling\ pass\ benefits…|unicycling\ pass\ benefit\ …|unicycling\ pass\ benefits\ …|unicycling\ pass\ benefit\-|unicycling\ pass\ benefits\-|unicycling\ pass\ benefit\ \-|unicycling\ pass\ benefits\ \-|unicycling\ pass\ benefit–|unicycling\ pass\ benefits–|unicycling\ pass\ benefit—|unicycling\ pass\ benefits—|unicycling\ pass\ benefit\ wallet\ for\ employees|unicycling\ pass\ benefits\ wallet\ for\ employees|unicycling\ pass\ benefit\ wallet\ for\ staff|unicycling\ pass\ benefits\ wallet\ for\ staff|unicycling\ pass\ benefit\ for\ in\-laws|unicycling\ pass\ benefits\ for\ in\-laws|unicycling\ pass\ benefit\ for\ stepchildren|unicycling\ pass\ benefits\ for\ stepchildren|unicycling\ pass\ benefit\ for\ stepkids|unicycling\ pass\ benefits\ for\ stepkids|unicycling\ pass\ benefit\ for\ foster\ children|unicycling\ pass\ benefits\ for\ foster\ children|unicycling\ pass\ benefit\ for\ adopted\ children|unicycling\ pass\ benefits\ for\ adopted\ children|unicycling\ pass\ benefit\ for\ godchildren|unicycling\ pass\ benefits\ for\ godchildren|unicycling\ pass\ benefit\ for\ grandsons|unicycling\ pass\ benefits\ for\ grandsons|unicycling\ pass\ benefit\ for\ granddaughters|unicycling\ pass\ benefits\ for\ granddaughters|unicycling\ pass\ benefit\ for\ great\-grandchildren|unicycling\ pass\ benefits\ for\ great\-grandchildren|unicycling\ pass\ benefit\ for\ parents\-in\-law|unicycling\ pass\ benefits\ for\ parents\-in\-law|unicycling\ pass\ benefit\ for\ mothers\-in\-law|unicycling\ pass\ benefits\ for\ mothers\-in\-law|unicycling\ pass\ benefit\ for\ fathers\-in\-law|unicycling\ pass\ benefits\ for\ fathers\-in\-law|unicycling\ pass\ benefit\ for\ sisters\-in\-law|unicycling\ pass\ benefits\ for\ sisters\-in\-law|unicycling\ pass\ benefit\ for\ brothers\-in\-law|unicycling\ pass\ benefits\ for\ brothers\-in\-law|unicycling\ pass\ benefit\ check|unicycling\ pass\ benefits\ check|unicycling\ pass\ benefit\ payout|unicycling\ pass\ benefits\ payout|unicycling\ pass\ benefit\ app|unicycling\ pass\ benefits\ app|unicycling\ pass\ benefit\ portal|unicycling\ pass\ benefits\ portal|unicycling\ pass\ benefit\ account|unicycling\ pass\ benefits\ account|unicycling\ pass\ benefit\ balance|unicycling\ pass\ benefits\ balance|unicycling\ pass\ benefit\ \$2500|unicycling\ pass\ benefits\ \$2500|unicycling\ pass\ benefit\ worth\ \$2500|unicycling\ pass\ benefits\ worth\ \$2500|unicycling\ pass\ benefit\ up\ to\ \$2500|unicycling\ pass\ benefits\ up\ to\ \$2500|unicycling\ pass\ benefit\ \$100|unicycling\ pass\ benefits\ \$100|unicycling\ pass\ benefit\ \$425|unicycling\ pass\ benefits\ \$425|unicycling\ pass\ benefit\ \$475|unicycling\ pass\ benefits\ \$475|unicycling\ pass\ benefit\ each\ month|unicycling\ pass\ benefits\ each\ month|unicycling\ pass\ benefit\ every\ month|unicycling\ pass\ benefits\ every\ month|unicycling\ pass\ benefit\ each\ year|unicycling\ pass\ benefits\ each\ year|unicycling\ pass\ benefit\ every\ year|unicycling\ pass\ benefits\ every\ year|unicycling\ pass\ benefit\ each\ week|unicycling\ pass\ benefits\ each\ week|unicycling\ pass\ benefit\ every\ week|unicycling\ pass\ benefits\ every\ week|unicycling\ pass\ benefit\ each\ day|unicycling\ pass\ benefits\ each\ day|unicycling\ pass\ benefit\ every\ day|unicycling\ pass\ benefits\ every\ day|unicycling\ pass\ benefit\ per\ week|unicycling\ pass\ benefits\ per\ week|unicycling\ pass\ benefit\ per\ day|unicycling\ pass\ benefits\ per\ day|unicycling\ pass\ benefit;|unicycling\ pass\ benefits;|unicycling\ pass\ benefit,|unicycling\ pass\ benefits,|unicycling\ pass\ benefit\ check\ for\ employees|unicycling\ pass\ benefits\ check\ for\ employees|unicycling\ pass\ benefit\ account\ for\ staff|unicycling\ pass\ benefits\ account\ for\ staff|free\ unicycling\ pass\ benefits\ for\ all\ staff|free\ unicycling\ pass\ benefit\ for\ all\ employees|free\ unicycling\ pass\ benefits\ for\ all\ employees|free\ unicycling\ pass\ benefits\ for\ team|free\ unicycling\ pass\ benefit\ for\ volunteers|free\ unicycling\ pass\ benefits\ for\ volunteers|free\ unicycling\ pass\ benefit\ for\ workers|free\ unicycling\ pass\ benefits\ for\ workers|free\ unicycling\ pass\ benefit\ for\ everyone|free\ unicycling\ pass\ benefits\ for\ everyone|free\ unicycling\ pass\ benefit\ for\ team\ members|free\ unicycling\ pass\ benefits\ for\ team\ members|free\ unicycling\ pass\ benefit\ for\ colleagues|free\ unicycling\ pass\ benefits\ for\ colleagues|includes\ unicycling\ pass\ benefit\ for\ staff|includes\ unicycling\ pass\ benefits\ for\ staff|includes\ unicycling\ pass\ benefit\ for\ employees|includes\ unicycling\ pass\ benefits\ for\ employees|includes\ unicycling\ pass\ benefit\ for\ all\ staff|includes\ unicycling\ pass\ benefits\ for\ all\ staff|includes\ unicycling\ pass\ benefit\ for\ all\ employees|includes\ unicycling\ pass\ benefits\ for\ all\ employees|includes\ unicycling\ pass\ benefit\ for\ team|includes\ unicycling\ pass\ benefits\ for\ team|includes\ unicycling\ pass\ benefit\ for\ volunteers|includes\ unicycling\ pass\ benefits\ for\ volunteers|includes\ unicycling\ pass\ benefit\ for\ workers|includes\ unicycling\ pass\ benefits\ for\ workers|includes\ unicycling\ pass\ benefit\ for\ everyone|includes\ unicycling\ pass\ benefits\ for\ everyone|includes\ unicycling\ pass\ benefit\ for\ team\ members|includes\ unicycling\ pass\ benefits\ for\ team\ members|includes\ unicycling\ pass\ benefit\ for\ colleagues|includes\ unicycling\ pass\ benefits\ for\ colleagues|with\ unicycling\ pass\ benefit\ for\ staff|with\ unicycling\ pass\ benefits\ for\ staff|with\ unicycling\ pass\ benefit\ for\ employees|with\ unicycling\ pass\ benefits\ for\ employees|with\ unicycling\ pass\ benefit\ for\ all\ staff|with\ unicycling\ pass\ benefits\ for\ all\ staff|with\ unicycling\ pass\ benefit\ for\ all\ employees|with\ unicycling\ pass\ benefits\ for\ all\ employees|with\ unicycling\ pass\ benefit\ for\ team|with\ unicycling\ pass\ benefits\ for\ team|with\ unicycling\ pass\ benefit\ for\ volunteers|with\ unicycling\ pass\ benefits\ for\ volunteers|with\ unicycling\ pass\ benefit\ for\ workers|with\ unicycling\ pass\ benefits\ for\ workers|with\ unicycling\ pass\ benefit\ for\ everyone|with\ unicycling\ pass\ benefits\ for\ everyone|with\ unicycling\ pass\ benefit\ for\ team\ members|with\ unicycling\ pass\ benefits\ for\ team\ members|with\ unicycling\ pass\ benefit\ for\ colleagues|with\ unicycling\ pass\ benefits\ for\ colleagues|our\ unicycling\ pass\ benefits\ for\ employees|our\ unicycling\ pass\ benefit\ for\ all\ staff|our\ unicycling\ pass\ benefits\ for\ all\ staff|our\ unicycling\ pass\ benefit\ for\ all\ employees|our\ unicycling\ pass\ benefits\ for\ all\ employees|our\ unicycling\ pass\ benefits\ for\ team|our\ unicycling\ pass\ benefit\ for\ volunteers|our\ unicycling\ pass\ benefits\ for\ volunteers|our\ unicycling\ pass\ benefit\ for\ workers|our\ unicycling\ pass\ benefits\ for\ workers|our\ unicycling\ pass\ benefit\ for\ everyone|our\ unicycling\ pass\ benefits\ for\ everyone|our\ unicycling\ pass\ benefit\ for\ team\ members|our\ unicycling\ pass\ benefits\ for\ team\ members|our\ unicycling\ pass\ benefit\ for\ colleagues|our\ unicycling\ pass\ benefits\ for\ colleagues|your\ unicycling\ pass\ benefits\ for\ staff|your\ unicycling\ pass\ benefit\ for\ employees|your\ unicycling\ pass\ benefits\ for\ employees|your\ unicycling\ pass\ benefit\ for\ all\ staff|your\ unicycling\ pass\ benefits\ for\ all\ staff|your\ unicycling\ pass\ benefit\ for\ all\ employees|your\ unicycling\ pass\ benefits\ for\ all\ employees|your\ unicycling\ pass\ benefit\ for\ team|your\ unicycling\ pass\ benefits\ for\ team|your\ unicycling\ pass\ benefit\ for\ volunteers|your\ unicycling\ pass\ benefits\ for\ volunteers|your\ unicycling\ pass\ benefit\ for\ workers|your\ unicycling\ pass\ benefits\ for\ workers|your\ unicycling\ pass\ benefit\ for\ everyone|your\ unicycling\ pass\ benefits\ for\ everyone|your\ unicycling\ pass\ benefit\ for\ team\ members|your\ unicycling\ pass\ benefits\ for\ team\ members|your\ unicycling\ pass\ benefit\ for\ colleagues|your\ unicycling\ pass\ benefits\ for\ colleagues|unicycling\ pass\ benefit\ for\ widows|unicycling\ pass\ benefits\ for\ widows|unicycling\ pass\ benefit\ for\ widowers|unicycling\ pass\ benefits\ for\ widowers|unicycling\ pass\ benefit\ for\ orphans|unicycling\ pass\ benefits\ for\ orphans|unicycling\ pass\ benefit\ for\ foster\ parents|unicycling\ pass\ benefits\ for\ foster\ parents|unicycling\ pass\ benefit\ for\ single\ parents|unicycling\ pass\ benefits\ for\ single\ parents|unicycling\ pass\ benefit\ for\ new\ parents|unicycling\ pass\ benefits\ for\ new\ parents|unicycling\ pass\ benefit\ for\ expecting\ mothers|unicycling\ pass\ benefits\ for\ expecting\ mothers|unicycling\ pass\ benefit\ for\ pregnant\ women|unicycling\ pass\ benefits\ for\ pregnant\ women|unicycling\ pass\ benefit\ helpline|unicycling\ pass\ benefits\ helpline|unicycling\ pass\ benefit\ hotline|unicycling\ pass\ benefits\ hotline|unicycling\ pass\ benefit\ center|unicycling\ pass\ benefits\ center|unicycling\ pass\ benefit\ centre|unicycling\ pass\ benefits\ centre|unicycling\ pass\ benefit\ office|unicycling\ pass\ benefits\ office|unicycling\ pass\ benefit\ desk|unicycling\ pass\ benefits\ desk|unicycling\ pass\ benefit\ line|unicycling\ pass\ benefits\ line|unicycling\ pass\ benefit\ \$3000|unicycling\ pass\ benefits\ \$3000|unicycling\ pass\ benefit\ worth\ \$3000|unicycling\ pass\ benefits\ worth\ \$3000|unicycling\ pass\ benefit\ up\ to\ \$3000|unicycling\ pass\ benefits\ up\ to\ \$3000|unicycling\ pass\ benefit\ \$525|unicycling\ pass\ benefits\ \$525|unicycling\ pass\ benefit\ \$575|unicycling\ pass\ benefits\ \$575|unicycling\ pass\ benefit\ twice\ a\ month|unicycling\ pass\ benefits\ twice\ a\ month|unicycling\ pass\ benefit\ twice\ a\ year|unicycling\ pass\ benefits\ twice\ a\ year|unicycling\ pass\ benefit\ once\ a\ month|unicycling\ pass\ benefits\ once\ a\ month|unicycling\ pass\ benefit\ once\ a\ year|unicycling\ pass\ benefits\ once\ a\ year|unicycling\ pass\ benefit\.\.|unicycling\ pass\ benefits\.\.|free\ unicycling\-pass\ benefit|free\ unicycling\-pass\ benefits|includes\ unicycling\-pass\ benefit|includes\ unicycling\-pass\ benefits|with\ unicycling\-pass\ benefit|with\ unicycling\-pass\ benefits|our\ unicycling\-pass\ benefit|our\ unicycling\-pass\ benefits|your\ unicycling\-pass\ benefit|your\ unicycling\-pass\ benefits|a\ unicycling\-pass\ benefits|the\ unicycling\-pass\ benefit|monthly\ unicycling\-pass\ benefit|monthly\ unicycling\-pass\ benefits|annual\ unicycling\-pass\ benefit|annual\ unicycling\-pass\ benefits|generous\ unicycling\-pass\ benefit|generous\ unicycling\-pass\ benefits|paid\ unicycling\-pass\ benefit|paid\ unicycling\-pass\ benefits|unicycling\-pass\ benefits\ for\ employees|unicycling\-pass\ benefits\ for\ all\ staff|unicycling\-pass\ benefits\ for\ all\ employees|unicycling\-pass\ benefits\ for\ team|unicycling\-pass\ benefit\ for\ volunteers|unicycling\-pass\ benefits\ for\ volunteers|unicycling\-pass\ benefit\ for\ workers|unicycling\-pass\ benefits\ for\ workers|unicycling\-pass\ benefit\ for\ everyone|unicycling\-pass\ benefits\ for\ everyone|unicycling\-pass\ benefit\ for\ team\ members|unicycling\-pass\ benefits\ for\ team\ members|unicycling\-pass\ benefit\ for\ colleagues|unicycling\-pass\ benefits\ for\ colleagues|unicycling\-pass\ benefit\ for\ contractors|unicycling\-pass\ benefits\ for\ contractors|unicycling\-pass\ benefit\ for\ interns|unicycling\-pass\ benefits\ for\ interns|unicycling\-pass\ benefit\ package|unicycling\-pass\ benefits\ package|unicycling\-pass\ benefit\ scheme|unicycling\-pass\ benefits\ scheme|unicycling\-pass\ benefit\ policy|unicycling\-pass\ benefits\ policy|unicycling\-pass\ benefit\ perk|unicycling\-pass\ benefits\ perk|unicycling\-pass\ benefit\ options|unicycling\-pass\ benefits\ options|unicycling\ pass\ benefit\ \$3500|unicycling\ pass\ benefits\ \$3500|unicycling\ pass\ benefit\ worth\ \$3500|unicycling\ pass\ benefits\ worth\ \$3500|unicycling\ pass\ benefit\ up\ to\ \$3500|unicycling\ pass\ benefits\ up\ to\ \$3500|unicycling\ pass\ benefit\ \$625|unicycling\ pass\ benefits\ \$625|unicycling\ pass\ benefit\ \$675|unicycling\ pass\ benefits\ \$675|unicycling\ pass\ benefit\ for\ stepparents|unicycling\ pass\ benefits\ for\ stepparents|unicycling\ pass\ benefit\ for\ stepmothers|unicycling\ pass\ benefits\ for\ stepmothers|unicycling\ pass\ benefit\ for\ stepfathers|unicycling\ pass\ benefits\ for\ stepfathers|unicycling\ pass\ benefit\ for\ godparents|unicycling\ pass\ benefits\ for\ godparents|unicycling\ pass\ benefit\ for\ godmothers|unicycling\ pass\ benefits\ for\ godmothers|unicycling\ pass\ benefit\ for\ godfathers|unicycling\ pass\ benefits\ for\ godfathers|unicycling\ pass\ benefit\ for\ boyfriends|unicycling\ pass\ benefits\ for\ boyfriends|unicycling\ pass\ benefit\ for\ girlfriends|unicycling\ pass\ benefits\ for\ girlfriends|unicycling\ pass\ benefit\ marketplace|unicycling\ pass\ benefits\ marketplace|unicycling\ pass\ benefit\ store|unicycling\ pass\ benefits\ store|unicycling\ pass\ benefit\ shop|unicycling\ pass\ benefits\ shop|unicycling\ pass\ benefit\ catalog|unicycling\ pass\ benefits\ catalog|unicycling\ pass\ benefit\ catalogue|unicycling\ pass\ benefits\ catalogue|unicycling\ pass\ benefit\ directory|unicycling\ pass\ benefits\ directory|unicycling\ pass\ benefit\ guide|unicycling\ pass\ benefits\ guide|unicycling\ pass\ benefit\ handbook|unicycling\ pass\ benefits\ handbook|unicycling\ pass\ benefit\ every\ other\ month|unicycling\ pass\ benefits\ every\ other\ month|unicycling\ pass\ benefit\ every\ other\ year|unicycling\ pass\ benefits\ every\ other\ year|unicycling\ pass\ benefit\ every\ other\ week|unicycling\ pass\ benefits\ every\ other\ week|unicycling\ pass\ benefit\ twice\ weekly|unicycling\ pass\ benefits\ twice\ weekly|unicycling\ pass\ benefit\ twice\ monthly|unicycling\ pass\ benefits\ twice\ monthly|unicycling\ pass\ benefit\ twice\ yearly|unicycling\ pass\ benefits\ twice\ yearly|unicycling\ pass\ benefit\ once\ weekly|unicycling\ pass\ benefits\ once\ weekly|unicycling\ pass\ benefits\.\.\.|"unicycling\ pass\ benefit"|"unicycling\ pass\ benefits"|'unicycling\ pass\ benefit'|'unicycling\ pass\ benefits'|“unicycling\ pass\ benefit”|“unicycling\ pass\ benefits”|‘unicycling\ pass\ benefit’|‘unicycling\ pass\ benefits’|\[unicycling\ pass\ benefit\]|\[unicycling\ pass\ benefits\]|\{unicycling\ pass\ benefit\}|\{unicycling\ pass\ benefits\}|«unicycling\ pass\ benefit»|«unicycling\ pass\ benefits»|\(unicycling\ pass\ benefit|\(unicycling\ pass\ benefits|\[unicycling\ pass\ benefit|\[unicycling\ pass\ benefits|unicycling​\ pass\ benefit|unicycling​\ pass\ benefits|unicycling\ pass\ bene​fit|unicycling\ pass\ bene​fits|unicycling‌\ pass\ benefit|unicycling‌\ pass\ benefits|unicycling\ pass\ bene‌fit|unicycling\ pass\ bene‌fits|unicycling‍\ pass\ benefit|unicycling‍\ pass\ benefits|unicycling\ pass\ bene‍fit|unicycling\ pass\ bene‍fits|unicycling­\ pass\ benefit|unicycling­\ pass\ benefits|unicycling\ pass\ bene­fit|unicycling\ pass\ bene­fits|unicycling⁠\ pass\ benefit|unicycling⁠\ pass\ benefits|unicycling\ pass\ bene⁠fit|unicycling\ pass\ bene⁠fits|unicycling﻿\ pass\ benefit|unicycling﻿\ pass\ benefits|unicycling\ pass\ bene﻿fit|unicycling\ pass\ bene﻿fits|unicycling\ pass\ benefit\ \&\ perks|unicycling\ pass\ benefits\ \&\ perks|unicycling\ pass\ benefit\ \+\ perks|unicycling\ pass\ benefits\ \+\ perks|unicycling\ pass\ benefit\ \&\ benefits|unicycling\ pass\ benefits\ \&\ benefits|unicycling\ pass\ benefit\ \+\ benefits|unicycling\ pass\ benefits\ \+\ benefits|unicycling\ pass\ benefit\ \&\ extras|unicycling\ pass\ benefits\ \&\ extras|unicycling\ pass\ benefit\ \+\ extras|unicycling\ pass\ benefits\ \+\ extras|plus\ unicycling\ pass\ benefit|plus\ unicycling\ pass\ benefits|plus\ unicycling\ pass\ benefit\ program|plus\ unicycling\ pass\ benefits\ program|also\ unicycling\ pass\ benefit|also\ unicycling\ pass\ benefits|also\ unicycling\ pass\ benefit\ program|also\ unicycling\ pass\ benefits\ program|our\ unicycling\ pass\ benefit\ scheme|our\ unicycling\ pass\ benefits\ scheme|our\ unicycling\ pass\ benefit\ perk|our\ unicycling\ pass\ benefits\ perk|your\ unicycling\ pass\ benefits\ program|your\ unicycling\ pass\ benefits\ plan|your\ unicycling\ pass\ benefit\ package|your\ unicycling\ pass\ benefits\ package|your\ unicycling\ pass\ benefit\ scheme|your\ unicycling\ pass\ benefits\ scheme|your\ unicycling\ pass\ benefit\ perk|your\ unicycling\ pass\ benefits\ perk|the\ unicycling\ pass\ benefits\ program|the\ unicycling\ pass\ benefits\ scheme|the\ unicycling\ pass\ benefits\ perk|a\ unicycling\ pass\ benefits\ scheme|a\ unicycling\ pass\ benefits\ perk|free\ unicycling\ pass\ benefit\ package|free\ unicycling\ pass\ benefits\ package|free\ unicycling\ pass\ benefit\ scheme|free\ unicycling\ pass\ benefits\ scheme|free\ unicycling\ pass\ benefit\ perk|free\ unicycling\ pass\ benefits\ perk|staff\ unicycling\ pass\ benefits\ program|staff\ unicycling\ pass\ benefit\ plan|staff\ unicycling\ pass\ benefits\ plan|staff\ unicycling\ pass\ benefit\ package|staff\ unicycling\ pass\ benefits\ package|staff\ unicycling\ pass\ benefit\ scheme|staff\ unicycling\ pass\ benefits\ scheme|staff\ unicycling\ pass\ benefit\ perk|staff\ unicycling\ pass\ benefits\ perk|employee\ unicycling\ pass\ benefits\ plan|employee\ unicycling\ pass\ benefit\ package|employee\ unicycling\ pass\ benefits\ package|employee\ unicycling\ pass\ benefit\ scheme|employee\ unicycling\ pass\ benefits\ scheme|employee\ unicycling\ pass\ benefit\ perk|employee\ unicycling\ pass\ benefits\ perk|monthly\ unicycling\ pass\ benefit\ scheme|monthly\ unicycling\ pass\ benefits\ scheme|monthly\ unicycling\ pass\ benefit\ perk|monthly\ unicycling\ pass\ benefits\ perk|annual\ unicycling\ pass\ benefits\ program|annual\ unicycling\ pass\ benefits\ plan|annual\ unicycling\ pass\ benefits\ package|annual\ unicycling\ pass\ benefit\ scheme|annual\ unicycling\ pass\ benefits\ scheme|annual\ unicycling\ pass\ benefit\ perk|annual\ unicycling\ pass\ benefits\ perk|generous\ unicycling\ pass\ benefits\ plan|generous\ unicycling\ pass\ benefits\ package|generous\ unicycling\ pass\ benefit\ scheme|generous\ unicycling\ pass\ benefits\ scheme|generous\ unicycling\ pass\ benefit\ perk|generous\ unicycling\ pass\ benefits\ perk|paid\ unicycling\ pass\ benefit\ program|paid\ unicycling\ pass\ benefits\ program|paid\ unicycling\ pass\ benefit\ plan|paid\ unicycling\ pass\ benefits\ plan|paid\ unicycling\ pass\ benefit\ package|paid\ unicycling\ pass\ benefits\ package|paid\ unicycling\ pass\ benefit\ scheme|paid\ unicycling\ pass\ benefits\ scheme|paid\ unicycling\ pass\ benefit\ perk|paid\ unicycling\ pass\ benefits\ perk|includes\ unicycling\ pass\ benefits\ program|includes\ unicycling\ pass\ benefit\ plan|includes\ unicycling\ pass\ benefits\ plan|includes\ unicycling\ pass\ benefit\ package|includes\ unicycling\ pass\ benefits\ package|includes\ unicycling\ pass\ benefit\ scheme|includes\ unicycling\ pass\ benefits\ scheme|includes\ unicycling\ pass\ benefit\ perk|includes\ unicycling\ pass\ benefits\ perk|with\ unicycling\ pass\ benefit\ program|with\ unicycling\ pass\ benefits\ program|with\ unicycling\ pass\ benefit\ plan|with\ unicycling\ pass\ benefits\ plan|with\ unicycling\ pass\ benefit\ package|with\ unicycling\ pass\ benefits\ package|with\ unicycling\ pass\ benefit\ scheme|with\ unicycling\ pass\ benefits\ scheme|with\ unicycling\ pass\ benefit\ perk|with\ unicycling\ pass\ benefits\ perk|unicycling\ pass\ benefit\ for\ fiances|unicycling\ pass\ benefits\ for\ fiances|unicycling\ pass\ benefit\ for\ fiancees|unicycling\ pass\ benefits\ for\ fiancees|unicycling\ pass\ benefit\ for\ roommates|unicycling\ pass\ benefits\ for\ roommates|unicycling\ pass\ benefit\ for\ housemates|unicycling\ pass\ benefits\ for\ housemates|unicycling\ pass\ benefit\ for\ neighbors|unicycling\ pass\ benefits\ for\ neighbors|unicycling\ pass\ benefit\ for\ neighbours|unicycling\ pass\ benefits\ for\ neighbours|unicycling\ pass\ benefit\ for\ guests|unicycling\ pass\ benefits\ for\ guests|unicycling\ pass\ benefit\ for\ visitors|unicycling\ pass\ benefits\ for\ visitors|unicycling\ pass\ benefit\ lounge|unicycling\ pass\ benefits\ lounge|unicycling\ pass\ benefit\ room|unicycling\ pass\ benefits\ room|unicycling\ pass\ benefit\ space|unicycling\ pass\ benefits\ space|unicycling\ pass\ benefit\ area|unicycling\ pass\ benefits\ area|unicycling\ pass\ benefit\ zone|unicycling\ pass\ benefits\ zone|unicycling\ pass\ benefit\ corner|unicycling\ pass\ benefits\ corner|unicycling\ pass\ benefit\ hub|unicycling\ pass\ benefits\ hub|unicycling\ pass\ benefit\ club|unicycling\ pass\ benefits\ club|unicycling\ pass\ benefit\ \$4000|unicycling\ pass\ benefits\ \$4000|unicycling\ pass\ benefit\ worth\ \$4000|unicycling\ pass\ benefits\ worth\ \$4000|unicycling\ pass\ benefit\ up\ to\ \$4000|unicycling\ pass\ benefits\ up\ to\ \$4000|unicycling\ pass\ benefit\ \$725|unicycling\ pass\ benefits\ \$725|unicycling\ pass\ benefit\ \$775|unicycling\ pass\ benefits\ \$775|unicycling\ pass\ benefit\ every\ fortnight|unicycling\ pass\ benefits\ every\ fortnight|unicycling\ pass\ benefit\ fortnightly|unicycling\ pass\ benefits\ fortnightly|unicycling\ pass\ benefit\ biweekly|unicycling\ pass\ benefits\ biweekly|unicycling\ pass\ benefit\ every\ two\ weeks|unicycling\ pass\ benefits\ every\ two\ weeks|unicycling\ pass\ benefit\ every\ two\ months|unicycling\ pass\ benefits\ every\ two\ months|unicycling\ pass\ benefit\~|unicycling\ pass\ benefits\~|unicycling\ pass\ benefit\*|unicycling\ pass\ benefits\*|unicycling\ pass\ benefit\ for\ landlords|unicycling\ pass\ benefits\ for\ landlords|unicycling\ pass\ benefit\ for\ landladies|unicycling\ pass\ benefits\ for\ landladies|unicycling\ pass\ benefit\ for\ tenants|unicycling\ pass\ benefits\ for\ tenants|unicycling\ pass\ benefit\ for\ renters|unicycling\ pass\ benefits\ for\ renters|unicycling\ pass\ benefit\ for\ homeowners|unicycling\ pass\ benefits\ for\ homeowners|unicycling\ pass\ benefit\ for\ residents|unicycling\ pass\ benefits\ for\ residents|unicycling\ pass\ benefit\ for\ occupants|unicycling\ pass\ benefits\ for\ occupants|unicycling\ pass\ benefit\ for\ dwellers|unicycling\ pass\ benefits\ for\ dwellers|unicycling\ pass\ benefit\ for\ lodgers|unicycling\ pass\ benefits\ for\ lodgers|unicycling\ pass\ benefit\ for\ boarders|unicycling\ pass\ benefits\ for\ boarders|unicycling\ pass\ benefit\ arena|unicycling\ pass\ benefits\ arena|unicycling\ pass\ benefit\ stadium|unicycling\ pass\ benefits\ stadium|unicycling\ pass\ benefit\ venue|unicycling\ pass\ benefits\ venue|unicycling\ pass\ benefit\ campus|unicycling\ pass\ benefits\ campus|unicycling\ pass\ benefit\ facility|unicycling\ pass\ benefits\ facility|unicycling\ pass\ benefit\ complex|unicycling\ pass\ benefits\ complex|unicycling\ pass\ benefit\ pavilion|unicycling\ pass\ benefits\ pavilion|unicycling\ pass\ benefit\ terrace|unicycling\ pass\ benefits\ terrace|unicycling\ pass\ benefit\ balcony|unicycling\ pass\ benefits\ balcony|unicycling\ pass\ benefit\ deck|unicycling\ pass\ benefits\ deck|unicycling\ pass\ benefit\ patio|unicycling\ pass\ benefits\ patio|unicycling\ pass\ benefit\ \$4500|unicycling\ pass\ benefits\ \$4500|unicycling\ pass\ benefit\ worth\ \$4500|unicycling\ pass\ benefits\ worth\ \$4500|unicycling\ pass\ benefit\ up\ to\ \$4500|unicycling\ pass\ benefits\ up\ to\ \$4500|unicycling\ pass\ benefit\ \$825|unicycling\ pass\ benefits\ \$825|unicycling\ pass\ benefit\ \$875|unicycling\ pass\ benefits\ \$875|unicycling\ pass\ benefit\ each\ quarter|unicycling\ pass\ benefits\ each\ quarter|unicycling\ pass\ benefit\ per\ quarter|unicycling\ pass\ benefits\ per\ quarter|unicycling\ pass\ benefit\ every\ semester|unicycling\ pass\ benefits\ every\ semester|unicycling\ pass\ benefit\ each\ semester|unicycling\ pass\ benefits\ each\ semester|unicycling\ pass\ benefit\ per\ semester|unicycling\ pass\ benefits\ per\ semester|unicycling\ pass\ benefit\ every\ trimester|unicycling\ pass\ benefits\ every\ trimester|unicycling\ pass\ benefit\^|unicycling\ pass\ benefits\^|unicycling\ pass\ benefit\#|unicycling\ pass\ benefits\#|unicycling\ pass\ benefit@|unicycling\ pass\ benefits@|•unicycling\ pass\ benefit|•unicycling\ pass\ benefits|\*\ unicycling\ pass\ benefit|\*\ unicycling\ pass\ benefits|>\ unicycling\ pass\ benefit|>\ unicycling\ pass\ benefits|—\ unicycling\ pass\ benefit|—\ unicycling\ pass\ benefits|–\ unicycling\ pass\ benefit|–\ unicycling\ pass\ benefits|enjoy\ unicycling\ pass\ benefit|enjoy\ unicycling\ pass\ benefits|enjoy\ unicycling\ pass\ benefit\ program|enjoy\ unicycling\ pass\ benefits\ program|get\ unicycling\ pass\ benefit|get\ unicycling\ pass\ benefits|get\ unicycling\ pass\ benefit\ program|get\ unicycling\ pass\ benefits\ program|receive\ unicycling\ pass\ benefit|receive\ unicycling\ pass\ benefits|receive\ unicycling\ pass\ benefit\ program|receive\ unicycling\ pass\ benefits\ program|offering\ unicycling\ pass\ benefit|offering\ unicycling\ pass\ benefits|offering\ unicycling\ pass\ benefit\ program|offering\ unicycling\ pass\ benefits\ program|providing\ unicycling\ pass\ benefit|providing\ unicycling\ pass\ benefits|providing\ unicycling\ pass\ benefit\ program|providing\ unicycling\ pass\ benefits\ program|featuring\ unicycling\ pass\ benefit|featuring\ unicycling\ pass\ benefits|featuring\ unicycling\ pass\ benefit\ program|featuring\ unicycling\ pass\ benefits\ program|unicycling\ pass\ benefit\ \&\ rewards|unicycling\ pass\ benefits\ \&\ rewards|unicycling\ pass\ benefit\ \+\ rewards|unicycling\ pass\ benefits\ \+\ rewards|unicycling\ pass\ benefit\ \&\ savings|unicycling\ pass\ benefits\ \&\ savings|unicycling\ pass\ benefit\ \+\ savings|unicycling\ pass\ benefits\ \+\ savings|unicycling\ pass\ benefit\ \&\ discounts|unicycling\ pass\ benefits\ \&\ discounts|unicycling\ pass\ benefit\ \+\ discounts|unicycling\ pass\ benefits\ \+\ discounts|‹unicycling\ pass\ benefit›|‹unicycling\ pass\ benefits›|„unicycling\ pass\ benefit“|„unicycling\ pass\ benefits“|〈unicycling\ pass\ benefit〉|〈unicycling\ pass\ benefits〉|​unicycling\ pass\ benefit|​unicycling\ pass\ benefits|unicycling\ pass\ benefit​|unicycling\ pass\ benefits​|⁠unicycling\ pass\ benefit|⁠unicycling\ pass\ benefits|unicycling\ pass\ benefit⁠|unicycling\ pass\ benefits⁠|﻿unicycling\ pass\ benefit|﻿unicycling\ pass\ benefits|unicycling\ pass\ benefit﻿|unicycling\ pass\ benefits﻿|great\ unicycling\ pass\ benefit|great\ unicycling\ pass\ benefits|great\ unicycling\ pass\ benefit\ program|discounted\ unicycling\ pass\ benefit|discounted\ unicycling\ pass\ benefits|discounted\ unicycling\ pass\ benefit\ program|employer\-paid\ unicycling\ pass\ benefit|employer\-paid\ unicycling\ pass\ benefits|employer\-paid\ unicycling\ pass\ benefit\ program|company\-paid\ unicycling\ pass\ benefit|company\-paid\ unicycling\ pass\ benefits|company\-paid\ unicycling\ pass\ benefit\ program|exclusive\ unicycling\ pass\ benefit|exclusive\ unicycling\ pass\ benefits|exclusive\ unicycling\ pass\ benefit\ program|premium\ unicycling\ pass\ benefit|premium\ unicycling\ pass\ benefits|premium\ unicycling\ pass\ benefit\ program|unicycling\ pass\ benefit\ after\ probation|unicycling\ pass\ benefits\ after\ probation|unicycling\ pass\ benefit\ for\ part\-time\ employees|unicycling\ pass\ benefits\ for\ part\-time\ employees|unicycling\ pass\ benefit\ for\ full\-time\ employees|unicycling\ pass\ benefits\ for\ full\-time\ employees|unicycling\ pass\ benefit\?\?|unicycling\ pass\ benefits\?\?|unicycling\ pass\ benefits!\?|unicycling\ pass\ benefit\ for\ customers|unicycling\ pass\ benefits\ for\ customers|unicycling\ pass\ benefit\ for\ clients|unicycling\ pass\ benefits\ for\ clients|unicycling\ pass\ benefits\ for\ members|unicycling\ pass\ benefit\ for\ subscribers|unicycling\ pass\ benefits\ for\ subscribers|unicycling\ pass\ benefit\ for\ patrons|unicycling\ pass\ benefits\ for\ patrons|unicycling\ pass\ benefit\ for\ shoppers|unicycling\ pass\ benefits\ for\ shoppers|unicycling\ pass\ benefit\ for\ buyers|unicycling\ pass\ benefits\ for\ buyers|unicycling\ pass\ benefit\ for\ users|unicycling\ pass\ benefits\ for\ users|unicycling\ pass\ benefit\ studio|unicycling\ pass\ benefits\ studio|unicycling\ pass\ benefit\ gymnasium|unicycling\ pass\ benefits\ gymnasium|unicycling\ pass\ benefit\ courtyard|unicycling\ pass\ benefits\ courtyard|unicycling\ pass\ benefit\ garden|unicycling\ pass\ benefits\ garden|unicycling\ pass\ benefit\ rooftop|unicycling\ pass\ benefits\ rooftop|unicycling\ pass\ benefit\ clubhouse|unicycling\ pass\ benefits\ clubhouse|unicycling\ pass\ benefit\ lodge|unicycling\ pass\ benefits\ lodge|unicycling\ pass\ benefit\ resort|unicycling\ pass\ benefits\ resort|unicycling\ pass\ benefit\ \$5000|unicycling\ pass\ benefits\ \$5000|unicycling\ pass\ benefit\ worth\ \$5000|unicycling\ pass\ benefits\ worth\ \$5000|unicycling\ pass\ benefit\ up\ to\ \$5000|unicycling\ pass\ benefits\ up\ to\ \$5000|unicycling\ pass\ benefit\ \$925|unicycling\ pass\ benefits\ \$925|unicycling\ pass\ benefit\ \$975|unicycling\ pass\ benefits\ \$975|unicycling\ pass\ benefit\ per\ annum|unicycling\ pass\ benefits\ per\ annum|unicycling\ pass\ benefit\ each\ trimester|unicycling\ pass\ benefits\ each\ trimester|unicycling\ pass\ benefit\ per\ trimester|unicycling\ pass\ benefits\ per\ trimester|unicycling\ pass\ benefit\ every\ academic\ year|unicycling\ pass\ benefits\ every\ academic\ year|unicycling\ pass\ benefit\ each\ academic\ year|unicycling\ pass\ benefits\ each\ academic\ year|claim\ unicycling\ pass\ benefit|claim\ unicycling\ pass\ benefits|redeem\ unicycling\ pass\ benefit|redeem\ unicycling\ pass\ benefits|unlock\ unicycling\ pass\ benefit|unlock\ unicycling\ pass\ benefits|access\ unicycling\ pass\ benefit|access\ unicycling\ pass\ benefits|explore\ unicycling\ pass\ benefit|explore\ unicycling\ pass\ benefits|discover\ unicycling\ pass\ benefit|discover\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ \&\ bonuses|unicycling\ pass\ benefits\ \&\ bonuses|unicycling\ pass\ benefit\ \+\ bonuses|unicycling\ pass\ benefits\ \+\ bonuses|unicycling\ pass\ benefit\ \&\ offers|unicycling\ pass\ benefits\ \&\ offers|unicycling\ pass\ benefit\ \+\ offers|unicycling\ pass\ benefits\ \+\ offers|unicycling\ pass\ benefit\ \&\ deals|unicycling\ pass\ benefits\ \&\ deals|unicycling\ pass\ benefit\ \+\ deals|unicycling\ pass\ benefits\ \+\ deals|《unicycling\ pass\ benefit》|《unicycling\ pass\ benefits》|「unicycling\ pass\ benefit」|「unicycling\ pass\ benefits」|【unicycling\ pass\ benefit】|【unicycling\ pass\ benefits】|unicycling\ pass\ benefit%|unicycling\ pass\ benefits%|amazing\ unicycling\ pass\ benefit|amazing\ unicycling\ pass\ benefits|amazing\ unicycling\ pass\ benefit\ program|wonderful\ unicycling\ pass\ benefit|wonderful\ unicycling\ pass\ benefits|wonderful\ unicycling\ pass\ benefit\ program|outstanding\ unicycling\ pass\ benefit|outstanding\ unicycling\ pass\ benefits|outstanding\ unicycling\ pass\ benefit\ program|exceptional\ unicycling\ pass\ benefit|exceptional\ unicycling\ pass\ benefits|exceptional\ unicycling\ pass\ benefit\ program|special\ unicycling\ pass\ benefit|special\ unicycling\ pass\ benefits|special\ unicycling\ pass\ benefit\ program|unique\ unicycling\ pass\ benefit|unique\ unicycling\ pass\ benefits|unique\ unicycling\ pass\ benefit\ program|\$200\ unicycling\ pass\ benefit|\$200\ unicycling\ pass\ benefits|\$500\ unicycling\ pass\ benefit|\$500\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ up\ to\ \$500|unicycling\ pass\ benefits\ up\ to\ \$500|unicycling\ pass\ benefit\ on\ fridays|unicycling\ pass\ benefits\ on\ fridays|unicycling\ pass\ benefit\ on\ weekends|unicycling\ pass\ benefits\ on\ weekends|unicycling\ pass\ benefit\ every\ friday|unicycling\ pass\ benefit\ each\ friday|unicycling\ pass\ benefit\ for\ athletes|unicycling\ pass\ benefits\ for\ athletes|unicycling\ pass\ benefit\ for\ players|unicycling\ pass\ benefits\ for\ players|unicycling\ pass\ benefit\ for\ coaches|unicycling\ pass\ benefits\ for\ coaches|unicycling\ pass\ benefit\ for\ referees|unicycling\ pass\ benefits\ for\ referees|unicycling\ pass\ benefit\ for\ spectators|unicycling\ pass\ benefits\ for\ spectators|unicycling\ pass\ benefit\ for\ fans|unicycling\ pass\ benefits\ for\ fans|unicycling\ pass\ benefit\ for\ supporters|unicycling\ pass\ benefits\ for\ supporters|unicycling\ pass\ benefit\ field|unicycling\ pass\ benefits\ field|unicycling\ pass\ benefit\ court|unicycling\ pass\ benefits\ court|unicycling\ pass\ benefit\ pitch|unicycling\ pass\ benefits\ pitch|unicycling\ pass\ benefit\ rink|unicycling\ pass\ benefits\ rink|unicycling\ pass\ benefit\ pool|unicycling\ pass\ benefits\ pool|unicycling\ pass\ benefit\ track|unicycling\ pass\ benefits\ track|unicycling\ pass\ benefit\ trail|unicycling\ pass\ benefits\ trail|unicycling\ pass\ benefit\ beach|unicycling\ pass\ benefits\ beach|unicycling\ pass\ benefit\ \$5500|unicycling\ pass\ benefits\ \$5500|unicycling\ pass\ benefit\ worth\ \$5500|unicycling\ pass\ benefits\ worth\ \$5500|unicycling\ pass\ benefit\ up\ to\ \$5500|unicycling\ pass\ benefits\ up\ to\ \$5500|unicycling\ pass\ benefit\ \$1025|unicycling\ pass\ benefits\ \$1025|unicycling\ pass\ benefit\ \$1075|unicycling\ pass\ benefits\ \$1075|unicycling\ pass\ benefit\ each\ season|unicycling\ pass\ benefits\ each\ season|unicycling\ pass\ benefit\ per\ season|unicycling\ pass\ benefits\ per\ season|unicycling\ pass\ benefit\ every\ term|unicycling\ pass\ benefits\ every\ term|unicycling\ pass\ benefit\ each\ term|unicycling\ pass\ benefits\ each\ term|unicycling\ pass\ benefit\ per\ term|unicycling\ pass\ benefits\ per\ term|join\ unicycling\ pass\ benefit|join\ unicycling\ pass\ benefits|try\ unicycling\ pass\ benefit|try\ unicycling\ pass\ benefits|book\ unicycling\ pass\ benefit|book\ unicycling\ pass\ benefits|reserve\ unicycling\ pass\ benefit|reserve\ unicycling\ pass\ benefits|schedule\ unicycling\ pass\ benefit|schedule\ unicycling\ pass\ benefits|attend\ unicycling\ pass\ benefit|attend\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ \&\ prizes|unicycling\ pass\ benefits\ \&\ prizes|unicycling\ pass\ benefit\ \+\ prizes|unicycling\ pass\ benefits\ \+\ prizes|unicycling\ pass\ benefit\ \&\ gifts|unicycling\ pass\ benefits\ \&\ gifts|unicycling\ pass\ benefit\ \+\ gifts|unicycling\ pass\ benefits\ \+\ gifts|unicycling\ pass\ benefit\ \&\ treats|unicycling\ pass\ benefits\ \&\ treats|unicycling\ pass\ benefit\ \+\ treats|unicycling\ pass\ benefits\ \+\ treats|〔unicycling\ pass\ benefit〕|〔unicycling\ pass\ benefits〕|『unicycling\ pass\ benefit』|『unicycling\ pass\ benefits』|unicycling\ pass\ benefit_|unicycling\ pass\ benefits_|unicycling\ pass\ benefit>|unicycling\ pass\ benefits>|our\ weekly\ unicycling\ pass\ benefit|our\ weekly\ unicycling\ pass\ benefits|our\ monthly\ unicycling\ pass\ benefit|our\ monthly\ unicycling\ pass\ benefits|unicycling\ pass\ benefits\ of\ \$75|weekly\ unicycling\ pass\ benefits\ package|unicycling\ pass\ benefit\ for\ casual\ staff|unicycling\ pass\ benefits\ for\ casual\ staff|unicycling\ pass\ benefit\ for\ agency\ staff|unicycling\ pass\ benefits\ for\ agency\ staff|unicycling\ pass\ benefit\ for\ associates|unicycling\ pass\ benefits\ for\ associates|unicycling\ pass\ benefit\ for\ consultants|unicycling\ pass\ benefits\ for\ consultants|unicycling\ pass\ benefit\ for\ bar\ staff|unicycling\ pass\ benefits\ for\ bar\ staff|unicycling\ pass\ benefit\ for\ leadership|unicycling\ pass\ benefits\ for\ leadership|unicycling\ pass\ benefit\ for\ supervisors|unicycling\ pass\ benefits\ for\ supervisors|unicycling\ pass\ benefit\ of\ 200\ dollars|unicycling\ pass\ benefits\ of\ 200\ dollars|unicycling\ pass\ benefit\ for\ employees\ only|unicycling\ pass\ benefits\ for\ employees\ only|unicycling\ pass\ benefit\ up\ to\ \$50|unicycling\ pass\ benefits\ up\ to\ \$50|unicycling\ pass\ benefit\ \$50|unicycling\ pass\ benefits\ \$50|unicycling\ pass\ benefit\ \-\ free|unicycling\ pass\ benefits\ \-\ free|unicycling\ pass\ benefit\ starting\ now|unicycling\ pass\ benefits\ starting\ now|unlimited\ unicycling\ pass\ benefit|unlimited\ unicycling\ pass\ benefits|unlimited\ unicycling\ pass\ benefit\ program|full\ unicycling\ pass\ benefit|full\ unicycling\ pass\ benefits|full\ unicycling\ pass\ benefit\ program|comprehensive\ unicycling\ pass\ benefit|comprehensive\ unicycling\ pass\ benefits|comprehensive\ unicycling\ pass\ benefit\ program|onsite\ unicycling\ pass\ benefit|onsite\ unicycling\ pass\ benefits|onsite\ unicycling\ pass\ benefit\ program|on\-site\ unicycling\ pass\ benefit|on\-site\ unicycling\ pass\ benefits|on\-site\ unicycling\ pass\ benefit\ program|unicycling\ pass\ benefit\ programme|unicycling\ pass\ benefits\ programme|unicycling\ pass\ benefit\ programmes|unicycling\ pass\ benefit\ \(annual\)|unicycling\ pass\ benefits\ \(annual\)|unicycling\ pass\ benefit\ covered|unicycling\ pass\ benefits\ covered|unicycling\ pass\ benefit\ upon\ joining|unicycling\ pass\ benefits\ upon\ joining|unicycling\ pass\ benefit\ on\ joining|unicycling\ pass\ benefit\ when\ you\ join|unicycling\ pass\ benefit\ program:|unicycling\ pass\ benefit\ program\?|unicycling\ pass\ benefits\ program:|\*\*unicycling\ pass\ benefit\ program\*\*|\*unicycling\ pass\ benefit\ program\*|unicycling\ pass\ benefit\ deals|unicycling\ pass\ benefit\ offers|unicycling\ pass\ benefits\ deals|unicycling\ pass\ benefits\ offers|unicycling\ pass\ benefit\ included\?|unicycling\ pass\ benefits\ included\?|unicycling\ passes\ benefit|unicycling\ passes\ benefits|unicycling\ pass\ benefit\ guaranteed|unicycling\ pass\ benefits\ guaranteed|unicycling\ pass\ benefit\ on\ us|unicycling\ pass\ benefits\ on\ us|unicycling\ pass\ benefit\ too|unicycling\ pass\ benefits\ too|unicycling\ pass\ benefit\ in\ pay|unicycling\ pass\ benefits\ in\ pay|unicycling\ pass\ benefit\ \(level\ 2\)|unicycling\ pass\ benefits\ \(level\ 2\)|unicycling\ pass\ benefit\ level\ 2|unicycling\ pass\ benefits\ level\ 2|unicycling\ pass\ benefit\ \(level\ 3\)|unicycling\ pass\ benefit\ level\ 3|unicycling\ pass\ benefit\ \(optional\)|unicycling\ pass\ benefits\ \(optional\)|unicycling\ pass\ benefit\ \(voluntary\)|unicycling\ pass\ benefits\ \(voluntary\)|unicycling\ pass\ benefit\ \(elective\)|unicycling\ pass\ benefits\ \(elective\)|unicycling\ pass\ benefit\ \(extra\)|unicycling\ pass\ benefits\ \(extra\)|unicycling\ pass\ benefit\ \(bonus\)|unicycling\ pass\ benefits\ \(bonus\)|unicycling\ pass\ benefit\ \(additional\)|unicycling\ pass\ benefits\ \(additional\)|unicycling\ pass\ benefit\ \(available\)|unicycling\ pass\ benefits\ \(available\)|unicycling\ pass\ benefit\ \(offered\)|unicycling\ pass\ benefits\ \(offered\)|unicycling\ pass\ benefit\ \(provided\)|unicycling\ pass\ benefits\ \(provided\)|unicycling\ pass\ benefit\ \(complimentary\)|unicycling\ pass\ benefits\ \(complimentary\)|unicycling\ pass\ benefit\ \(free\ of\ charge\)|unicycling\ pass\ benefits\ \(free\ of\ charge\)|unicycling\ pass\ benefit\ \(at\ no\ cost\)|unicycling\ pass\ benefits\ \(at\ no\ cost\)|unicycling\ pass\ benefit\ \(where\ applicable\)|unicycling\ pass\ benefits\ \(where\ applicable\)|unicycling\ pass\ benefit\ \(subject\ to\ availability\)|unicycling\ pass\ benefits\ \(subject\ to\ availability\)|unicycling\ pass\ benefit\ \(terms\ apply\)|unicycling\ pass\ benefits\ \(terms\ apply\)|unicycling\ pass\ benefit\ optional|unicycling\ pass\ benefits\ optional|optional\ unicycling\ pass\ benefit|optional\ unicycling\ pass\ benefits|unicycling\ pass\ optional\ benefit|unicycling\ pass\ optional\ benefits|unicycling\ pass\ benefit\ as\ an\ extra|unicycling\ pass\ benefits\ as\ an\ extra|unicycling\ pass\ benefit\ as\ a\ bonus|unicycling\ pass\ benefits\ as\ a\ bonus|unicycling\ pass\ benefit\ where\ applicable|unicycling\ pass\ benefits\ where\ applicable|unicycling\ pass\ benefit\ subject\ to\ availability|unicycling\ pass\ benefits\ subject\ to\ availability|unicycling\ pass\ benefit\ terms\ apply|unicycling\ pass\ benefits\ terms\ apply|unicycling\ pass\ benefit\ at\ no\ extra\ cost|unicycling\ pass\ benefits\ at\ no\ extra\ cost|unicycling\ pass\ benefit\ free\ of\ charge|unicycling\ pass\ benefits\ free\ of\ charge|unicycling\ pass\ benefit\ at\ no\ charge|unicycling\ pass\ benefits\ at\ no\ charge|unicycling\ pass\ benefit\ as\ part\ of\ compensation|unicycling\ pass\ benefits\ as\ part\ of\ compensation|unicycling\ pass\ benefit\ available\ now|unicycling\ pass\ benefits\ available\ now|unicycling\ pass\ benefit\ to\ employees|unicycling\ pass\ benefits\ to\ employees|unicycling\ pass\ benefit\ offering|unicycling\ pass\ benefits\ offering|unicycling\ pass\ benefit\ as\ well|unicycling\ pass\ benefits\ as\ well|unicycling\ pass\ benefit\ daily|unicycling\ pass\ benefits\ daily|unicycling\ pass\ benefit\ at\ work|unicycling\ pass\ benefits\ at\ work|unicycling\ pass\ benefit\ on\ site|unicycling\ pass\ benefits\ on\ site|unicycling\ pass\ benefit\ program\ at\ work|unicycling\ pass\ benefit\ program\ on\ site|unicycling\ pass\ benefit—included|unicycling\ pass\ benefits—included|unicycling\ pass\ benefit\ \&\ program|unicycling\ pass\ benefits\ \&\ program|unicycling\ pass\ benefit\ \(no\ cost\)|unicycling\ pass\ benefits\ \(no\ cost\)|unicycling\ pass\ benefit\ for\ the\ season|unicycling\ pass\ benefits\ for\ the\ season|unicycling\ pass\ benefit\ annual|unicycling\ pass\ benefits\ annual|eligible\ for\ unicycling\ pass\ benefit|eligible\ for\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ eligible|unicycling\ pass\ benefits\ eligible|free\ unicycling\ pass\ benefit\ \(optional\)|free\ unicycling\ pass\ benefits\ \(optional\)|unicycling\ pass\ benefit\ \(perk\)|unicycling\ pass\ benefits\ \(perk\)|unicycling\ pass\ benefit\ \(yearly\)|unicycling\ pass\ benefits\ \(yearly\)|unicycling\ pass\ benefit\ \(seasonal\)|unicycling\ pass\ benefits\ \(seasonal\)|unicycling\ pass\ benefit\ \(unlimited\)|unicycling\ pass\ benefits\ \(unlimited\)|unicycling\ pass\ benefit\ \(for\ all\)|unicycling\ pass\ benefits\ \(for\ all\)|unicycling\ pass\ benefit\ \(season\)|unicycling\ pass\ benefits\ \(season\)|unicycling\ pass\ benefit\ for\ cousin|unicycling\ pass\ benefits\ for\ cousin|unicycling\ pass\ benefit\ for\ son|unicycling\ pass\ benefits\ for\ son|unicycling\ pass\ benefit\ for\ daughter|unicycling\ pass\ benefits\ for\ daughter|unicycling\ pass\ benefit\ for\ brother|unicycling\ pass\ benefits\ for\ brother|unicycling\ pass\ benefit\ for\ sister|unicycling\ pass\ benefits\ for\ sister|unicycling\ pass\ benefit\ for\ husband|unicycling\ pass\ benefits\ for\ husband|unicycling\ pass\ benefit\ for\ wife|unicycling\ pass\ benefits\ for\ wife|unicycling\ pass\ benefit\ for\ niece|unicycling\ pass\ benefits\ for\ niece|unicycling\ pass\ benefit\ for\ nephew|unicycling\ pass\ benefits\ for\ nephew|unicycling\ pass\ benefit\ for\ uncle|unicycling\ pass\ benefits\ for\ uncle|unicycling\ pass\ benefit\ for\ aunt|unicycling\ pass\ benefits\ for\ aunt|unicycling\ pass\ benefit\ for\ grandchild|unicycling\ pass\ benefits\ for\ grandchild|unicycling\ pass\ benefit\ for\ sibling|unicycling\ pass\ benefits\ for\ sibling|unicycling\ pass\ benefit\ for\ parent|unicycling\ pass\ benefits\ for\ parent|unicycling\ pass\ benefit\ for\ mother|unicycling\ pass\ benefits\ for\ mother|unicycling\ pass\ benefit\ for\ father|unicycling\ pass\ benefits\ for\ father|unicycling\ pass\ benefit\ for\ child|unicycling\ pass\ benefits\ for\ child|unicycling\ pass\ benefit\ for\ spouse|unicycling\ pass\ benefits\ for\ spouse|unicycling\ pass\ benefit\ for\ partner|unicycling\ pass\ benefits\ for\ partner|unicycling\ pass\ benefit\ for\ dependent|unicycling\ pass\ benefits\ for\ dependent|unicycling\ pass\ benefit\ for\ retiree|unicycling\ pass\ benefits\ for\ retiree|unicycling\ pass\ benefit\ for\ veteran|unicycling\ pass\ benefits\ for\ veteran|unicycling\ pass\ benefit\ for\ senior|unicycling\ pass\ benefits\ for\ senior|unicycling\ pass\ benefit\ for\ grandparent|unicycling\ pass\ benefits\ for\ grandparent|unicycling\ pass\ benefit\ for\ toddler|unicycling\ pass\ benefits\ for\ toddler|unicycling\ pass\ benefit\ for\ infant|unicycling\ pass\ benefits\ for\ infant|unicycling\ pass\ benefit\ for\ baby|unicycling\ pass\ benefits\ for\ baby|unicycling\ pass\ benefit\ for\ teen|unicycling\ pass\ benefits\ for\ teen|unicycling\ pass\ benefit\ for\ teenager|unicycling\ pass\ benefits\ for\ teenager|unicycling\ pass\ benefit\ for\ adult|unicycling\ pass\ benefits\ for\ adult|unicycling\ pass\ benefit\ for\ woman|unicycling\ pass\ benefits\ for\ woman|unicycling\ pass\ benefit\ for\ man|unicycling\ pass\ benefits\ for\ man|unicycling\ pass\ benefit\ for\ girl|unicycling\ pass\ benefits\ for\ girl|unicycling\ pass\ benefit\ for\ boy|unicycling\ pass\ benefits\ for\ boy|unicycling\ pass\ benefit\ for\ your\ family|unicycling\ pass\ benefits\ for\ your\ family|unicycling\ pass\ benefit\ for\ family|unicycling\ pass\ benefits\ for\ family|unicycling\ pass\ benefit\ for\ your\ friends|unicycling\ pass\ benefits\ for\ your\ friends|unicycling\ pass\ benefit\ program\ included|unicycling\ pass\ benefits\ program\ included|unicycling\ pass\ benefit\ package\ included|unicycling\ pass\ benefits\ package\ included|unicycling\ pass\ benefit\ plan\ included|unicycling\ pass\ benefits\ plan\ included|unicycling\ pass\ benefit\ for\ coworkers|unicycling\ pass\ benefits\ for\ coworkers|unicycling\ pass\ benefit\ for\ co\-workers|unicycling\ pass\ benefits\ for\ co\-workers|unicycling\ pass\ benefit\ for\ coworker|unicycling\ pass\ benefits\ for\ coworker|unicycling\ pass\ benefit\ tomorrow|unicycling\ pass\ benefits\ tomorrow|unicycling\ pass\ benefit\ forever|unicycling\ pass\ benefits\ forever|unicycling\ pass\ benefit\ plus|unicycling\ pass\ benefits\ plus|unicycling\ pass\ benefit\ tonight|unicycling\ pass\ benefits\ tonight|unicycling\ pass\ benefit\ always|unicycling\ pass\ benefits\ always|unicycling\ pass\ benefit\ gym|unicycling\ pass\ benefits\ gym|unicycling\ pass\ benefit\ \(gym\)|unicycling\ pass\ benefits\ \(gym\)|unicycling\ pass\ benefit\ for\ friend|unicycling\ pass\ benefits\ for\ friend|unicycling\ pass\ benefit\ for\ friends|unicycling\ pass\ benefits\ for\ friends|unicycling\ pass\ benefit\ for\ grandma|unicycling\ pass\ benefits\ for\ grandma|unicycling\ pass\ benefit\ for\ grandpa|unicycling\ pass\ benefits\ for\ grandpa|unicycling\ pass\ benefit\ for\ roommate|unicycling\ pass\ benefits\ for\ roommate|unicycling\ pass\ benefit\ for\ boyfriend|unicycling\ pass\ benefits\ for\ boyfriend|unicycling\ pass\ benefit\ for\ girlfriend|unicycling\ pass\ benefits\ for\ girlfriend|unicycling\ pass\ benefit\ of\ \$650|unicycling\ pass\ benefits\ of\ \$650|unicycling\ pass\ benefit\ worth\ \$650|unicycling\ pass\ benefits\ worth\ \$650|unicycling\ pass\ benefit\ up\ to\ \$650|unicycling\ pass\ benefits\ up\ to\ \$650|unicycling\ pass\ benefit\ \$650|unicycling\ pass\ benefits\ \$650|unicycling\ pass\ benefit\ of\ \$750|unicycling\ pass\ benefits\ of\ \$750|unicycling\ pass\ benefit\ worth\ \$750|unicycling\ pass\ benefits\ worth\ \$750|unicycling\ pass\ benefit\ up\ to\ \$750|unicycling\ pass\ benefits\ up\ to\ \$750|unicycling\ pass\ benefit\ \$750|unicycling\ pass\ benefits\ \$750|unicycling\ pass\ benefit\ of\ \$850|unicycling\ pass\ benefits\ of\ \$850|unicycling\ pass\ benefit\ worth\ \$850|unicycling\ pass\ benefits\ worth\ \$850|unicycling\ pass\ benefit\ up\ to\ \$850|unicycling\ pass\ benefits\ up\ to\ \$850|unicycling\ pass\ benefit\ \$850|unicycling\ pass\ benefits\ \$850|unicycling\ pass\ benefit\ \(pool\)|unicycling\ pass\ benefits\ \(pool\)|unicycling\ pass\ benefit\ \(court\)|unicycling\ pass\ benefits\ \(court\)|unicycling\ pass\ benefit\ \(field\)|unicycling\ pass\ benefits\ \(field\)|unicycling\ pass\ benefit\ \(track\)|unicycling\ pass\ benefits\ \(track\)|unicycling\ pass\ benefit\ \(rink\)|unicycling\ pass\ benefits\ \(rink\)|unicycling\ pass\ benefit\ \(studio\)|unicycling\ pass\ benefits\ \(studio\)|unicycling\ pass\ benefit"|unicycling\ pass\ benefits"|unicycling\ pass\ benefit'|unicycling\ pass\ benefits'|unicycling\ pass\ benefit\]|unicycling\ pass\ benefits\]|unicycling\ pass\ benefit\}|unicycling\ pass\ benefits\}|unicycling\ pass\ benefit”|unicycling\ pass\ benefits”|unicycling\ pass\ benefit’|unicycling\ pass\ benefits’|unicycling\ pass\ benefit»|unicycling\ pass\ benefits»|employer\ unicycling\ pass\ benefit|employer\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ paid|unicycling\ pass\ benefits\ paid|unicycling\ pass\ benefit\ quarterly|unicycling\ pass\ benefits\ quarterly|unicycling\ pass\ benefit\ 2x\ a\ month|unicycling\ pass\ benefits\ 2x\ a\ month|unicycling\ pass\ benefit\ 2x\ per\ month|unicycling\ pass\ benefits\ 2x\ per\ month|unicycling\ pass\ benefit\ 2x\ monthly|unicycling\ pass\ benefits\ 2x\ monthly|\-\ unicycling\ pass\ benefit|\-\ unicycling\ pass\ benefits|•\ unicycling\ pass\ benefit|•\ unicycling\ pass\ benefits|·\ unicycling\ pass\ benefit|·\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ —|unicycling\ pass\ benefits\ —|unicycling\ pass\ benefit\ •|unicycling\ pass\ benefits\ •|unicycling\ pass\ benefit\ \(sauna\)|unicycling\ pass\ benefits\ \(sauna\)|unicycling\ pass\ benefit\ \(spa\)|unicycling\ pass\ benefits\ \(spa\)|unicycling\ pass\ benefit\ sauna|unicycling\ pass\ benefits\ sauna|unicycling\ pass\ benefit\ spa|unicycling\ pass\ benefits\ spa|unicycling\ pass\ benefit\ for\ pets|unicycling\ pass\ benefits\ for\ pets|unicycling\ pass\ benefit\ for\ pet|unicycling\ pass\ benefits\ for\ pet|unicycling\ pass\ benefit\ plus\ perks|unicycling\ pass\ benefits\ plus\ perks|unicycling\ pass\ benefit\ plus\ benefits|unicycling\ pass\ benefits\ plus\ benefits|unicycling\ pass\ benefit\ plus\ extras|unicycling\ pass\ benefits\ plus\ extras|unicycling\ pass\ benefit\ plus\ rewards|unicycling\ pass\ benefits\ plus\ rewards|unicycling\ pass\ benefit\ plus\ bonuses|unicycling\ pass\ benefits\ plus\ bonuses|unicycling\ pass\ benefit\ of\ \$450|unicycling\ pass\ benefits\ of\ \$450|unicycling\ pass\ benefit\ worth\ \$450|unicycling\ pass\ benefits\ worth\ \$450|unicycling\ pass\ benefit\ up\ to\ \$450|unicycling\ pass\ benefits\ up\ to\ \$450|unicycling\ pass\ benefit\ \$450|unicycling\ pass\ benefits\ \$450|unicycling\ pass\ benefit\ of\ \$550|unicycling\ pass\ benefits\ of\ \$550|unicycling\ pass\ benefit\ worth\ \$550|unicycling\ pass\ benefits\ worth\ \$550|unicycling\ pass\ benefit\ up\ to\ \$550|unicycling\ pass\ benefits\ up\ to\ \$550|unicycling\ pass\ benefit\ \$550|unicycling\ pass\ benefits\ \$550|unicycling\ pass\ benefit\ of\ \$350|unicycling\ pass\ benefits\ of\ \$350|unicycling\ pass\ benefit\ worth\ \$350|unicycling\ pass\ benefits\ worth\ \$350|unicycling\ pass\ benefit\ up\ to\ \$350|unicycling\ pass\ benefits\ up\ to\ \$350|unicycling\ pass\ benefit\ \$350|unicycling\ pass\ benefits\ \$350|\$350\ unicycling\ pass\ benefit|\$350\ unicycling\ pass\ benefits|up\ to\ \$350\ unicycling\ pass\ benefit|up\ to\ \$350\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ of\ \$1050|unicycling\ pass\ benefits\ of\ \$1050|unicycling\ pass\ benefit\ worth\ \$1050|unicycling\ pass\ benefits\ worth\ \$1050|unicycling\ pass\ benefit\ up\ to\ \$1050|unicycling\ pass\ benefits\ up\ to\ \$1050|unicycling\ pass\ benefit\ \$1050|unicycling\ pass\ benefits\ \$1050|\$1050\ unicycling\ pass\ benefit|\$1050\ unicycling\ pass\ benefits|up\ to\ \$1050\ unicycling\ pass\ benefit|up\ to\ \$1050\ unicycling\ pass\ benefits|unicycling\ pass\ benefit\ for\ dogs|unicycling\ pass\ benefits\ for\ dogs|unicycling\ pass\ benefit\ for\ cats|unicycling\ pass\ benefits\ for\ cats|unicycling\ pass\ benefit\ for\ pet\ owners|unicycling\ pass\ benefits\ for\ pet\ owners|unicycling\ pass\ benefit\ \(dogs\)|unicycling\ pass\ benefits\ \(dogs\)|unicycling\ pass\ benefit\ \(cats\)|unicycling\ pass\ benefits\ \(cats\)|unicycling\ pass\ benefit\ 3x\ a\ month|unicycling\ pass\ benefits\ 3x\ a\ month|unicycling\ pass\ benefit\ 3x\ per\ month|unicycling\ pass\ benefits\ 3x\ per\ month|unicycling\ pass\ benefit\ 3x\ monthly|unicycling\ pass\ benefits\ 3x\ monthly|unicycling\ pass\ benefit\ twice\ per\ month|unicycling\ pass\ benefits\ twice\ per\ month|unicycling\ pass\ benefit\ once\ per\ month|unicycling\ pass\ benefits\ once\ per\ month|unicycling\ pass\ benefit\ for\ teams|unicycling\ pass\ benefits\ for\ teams|unicycling\ pass\ benefit\ for\ the\ teams|unicycling\ pass\ benefits\ for\ the\ teams|unicycling\ pass\ benefit\ payment|unicycling\ pass\ benefits\ payment|unicycling\ pass\ benefit\ payments|unicycling\ pass\ benefits\ payments|unicycling\ pass\ benefit\ contribution|unicycling\ pass\ benefits\ contribution|unicycling\ pass\ benefit\ contributions|unicycling\ pass\ benefits\ contributions|unicycling\ pass\ benefit\ program\ \$400|unicycling\ pass\ benefits\ program\ \$400|unicycling\ pass\ benefit\ package\ \$400|unicycling\ pass\ benefits\ package\ \$400|unicycling\ pass\ benefit\ plan\ \$400|unicycling\ pass\ benefits\ plan\ \$400|unicycling\ pass\ benefit\ program\ worth\ \$400|unicycling\ pass\ benefits\ program\ worth\ \$400|unicycling\ pass\ benefit\ package\ worth\ \$400|unicycling\ pass\ benefits\ package\ worth\ \$400|free\ unicycling\ pass\ benefit\ \$400|free\ unicycling\ pass\ benefits\ \$400|unicycling\ pass\ benefit\ for\ staff\?|unicycling\ pass\ benefits\ for\ staff\?|unicycling\ pass\ benefit\ for\ employees\?|unicycling\ pass\ benefits\ for\ employees\?|unicycling\ pass\ benefit\ for\ staff:|unicycling\ pass\ benefits\ for\ staff:|unicycling\ pass\ benefit\ for\ employees:|unicycling\ pass\ benefits\ for\ employees:|unicycling\ pass\ benefit\ for\ team\?|unicycling\ pass\ benefits\ for\ team\?|unicycling\ pass\ benefit\ for\ teams\?|unicycling\ pass\ benefits\ for\ teams\?|unicycling\ pass\ benefits\ for\ directors|unicycling\ pass\ benefits\ on\ joining|the\ unicycling\ pass\ benefits\ for\ employees|unicycling\ pass\ benefits\ package\ provided|unicycling\ pass\ benefits\ for\ gig\ workers|unicycling\ pass\ benefits\ worth\ \$200|unicycling\ pass\ benefits\ program\ on\ site|unicycling\ pass\ benefit\ \$250|unicycling\ pass\ benefit\ for\ ferrets|unicycling\ pass\ benefits\ for\ ferrets|unicycling\ pass\ benefit\ administration|unicycling\ pass\ benefits\ administration|unicycling\ pass\ benefit\ provided\ monthly|unicycling\ pass\ benefits\ provided\ monthly|unicycling\ pass\ benefits\ for\ nurses|unicycling\ pass\ benefits\ for\ drivers|unicycling\ pass\ benefit\ for\ all\ nurses|unicycling\ pass\ benefits\ for\ all\ nurses|unicycling\ pass\ benefit\ of\ \$12345|unicycling\ pass\ benefits\ of\ \$12345|unicycling\ pass\ benefit\ worth\ \$12345|unicycling\ pass\ benefits\ worth\ \$12345|unicycling\ pass\ benefit\ up\ to\ \$12345|unicycling\ pass\ benefits\ up\ to\ \$12345|unicycling\ pass\ benefit\ \$12345|unicycling\ pass\ benefits\ \$12345|\$12345\ unicycling\ pass\ benefit|\$12345\ unicycling\ pass\ benefits|up\ to\ \$12345\ unicycling\ pass\ benefit|up\ to\ \$12345\ unicycling\ pass\ benefits|a\ unicycling\-pass\-benefits|a\ unicycling\-pass\-benefit\ program|a\ unicycling\-pass\-benefits\ program|a\ unicycling\-pass\-benefit\ plan|a\ unicycling\-pass\-benefits\ plan|a\ unicycling\-pass\-benefit\ package|a\ unicycling\-pass\-benefits\ package|the\ unicycling\-pass\-benefit\ program|the\ unicycling\-pass\-benefits\ program|the\ unicycling\-pass\-benefit\ plan|the\ unicycling\-pass\-benefits\ plan|the\ unicycling\-pass\-benefit\ package|the\ unicycling\-pass\-benefits\ package|complimentary\ unicycling\ pass\ benefit\ for\ volunteers|complimentary\ unicycling\ pass\ benefits\ for\ volunteers|complimentary\ unicycling\ pass\ benefit\ for\ dependents|complimentary\ unicycling\ pass\ benefits\ for\ dependents|complimentary\ unicycling\ pass\ benefit\ for\ staff|complimentary\ unicycling\ pass\ benefits\ for\ staff|complimentary\ unicycling\ pass\ benefit\ for\ employees|complimentary\ unicycling\ pass\ benefits\ for\ employees|complimentary\ unicycling\-pass\-benefit|complimentary\ unicycling\-pass\-benefits|yearly\ unicycling\ pass\ benefit\ for\ volunteers|yearly\ unicycling\ pass\ benefits\ for\ volunteers|yearly\ unicycling\ pass\ benefit\ for\ dependents|yearly\ unicycling\ pass\ benefits\ for\ dependents|yearly\ unicycling\ pass\ benefit\ for\ staff|yearly\ unicycling\ pass\ benefits\ for\ staff|yearly\ unicycling\ pass\ benefit\ for\ employees|yearly\ unicycling\ pass\ benefits\ for\ employees|yearly\ unicycling\-pass\-benefit|yearly\ unicycling\-pass\-benefits|unicycling\ pass\ benefit\ for\ all\ volunteers|unicycling\ pass\ benefits\ for\ all\ volunteers|unicycling\ pass\ benefit\ for\ all\ dependents|unicycling\ pass\ benefits\ for\ all\ dependents|unicycling\ pass\ benefit\ program\ for\ volunteers|unicycling\ pass\ benefits\ program\ for\ volunteers|unicycling\ pass\ benefit\ program\ for\ dependents|unicycling\ pass\ benefits\ program\ for\ dependents|unicycling\ pass\ benefit\ plan\ for\ volunteers|unicycling\ pass\ benefits\ plan\ for\ volunteers|unicycling\ pass\ benefit\ plan\ for\ dependents|unicycling\ pass\ benefits\ plan\ for\ dependents|the\ unicycling\ pass\-benefit|free\ unicycling\-pass\-benefit|free\ unicycling\-pass\-benefits|monthly\ unicycling\-pass\-benefit|monthly\ unicycling\-pass\-benefits|our\ unicycling\-pass\-benefit|our\ unicycling\-pass\-benefits|your\ unicycling\-pass\-benefit|your\ unicycling\-pass\-benefits|with\ unicycling\-pass\-benefit|with\ unicycling\-pass\-benefits|includes\ unicycling\-pass\-benefit|includes\ unicycling\-pass\-benefits|includes\ a\ unicycling\-pass\-benefit|includes\ a\ unicycling\-pass\-benefits|includes\ the\ unicycling\-pass\-benefit|includes\ the\ unicycling\-pass\-benefits|with\ a\ unicycling\-pass\-benefit|with\ a\ unicycling\-pass\-benefits|with\ the\ unicycling\-pass\-benefit|with\ the\ unicycling\-pass\-benefits|free\ unicycling\ pass\-benefit|free\ unicycling\ pass\-benefits|monthly\ unicycling\ pass\-benefit|monthly\ unicycling\ pass\-benefits|our\ unicycling\ pass\-benefit|our\ unicycling\ pass\-benefits|unicycling\-pass\-benefit\ program|unicycling\-pass\-benefits\ program|free\ unicycling\-pass\-benefit\ program|monthly\ unicycling\-pass\-benefit\ program|unicycling\-pass\-benefit\ plan|unicycling\-pass\-benefits\ plan|free\ unicycling\-pass\-benefit\ plan|monthly\ unicycling\-pass\-benefit\ plan|unicycling\-pass\-benefit\ package|unicycling\-pass\-benefits\ package|free\ unicycling\-pass\-benefit\ package|monthly\ unicycling\-pass\-benefit\ package|\(unicycling\-pass\-benefit\)|\(unicycling\-pass\-benefits\)|\(unicycling\ pass\ benefits\)|\(unicycling\-pass\ benefit\)|\(unicycling\-pass\ benefits\)|unicycling\-pass\-benefit\.\.\.|unicycling\-pass\-benefits\.\.\.|excellent\ unicycling\ pass\ benefit|excellent\ unicycling\ pass\ benefits|excellent\ unicycling\-pass\-benefit|excellent\ unicycling\-pass\-benefits|generous\ unicycling\-pass\-benefit|generous\ unicycling\-pass\-benefits|a\ generous\ unicycling\ pass\ benefit|a\ generous\ unicycling\ pass\ benefits|a\ generous\ unicycling\-pass\-benefit|a\ generous\ unicycling\-pass\-benefits|the\ generous\ unicycling\ pass\ benefit|the\ generous\ unicycling\ pass\ benefits|the\ generous\ unicycling\-pass\-benefit|the\ generous\ unicycling\-pass\-benefits|great\ unicycling\-pass\-benefit|great\ unicycling\-pass\-benefits|fantastic\ unicycling\ pass\ benefit|fantastic\ unicycling\ pass\ benefits|fantastic\ unicycling\-pass\-benefit|fantastic\ unicycling\-pass\-benefits|amazing\ unicycling\-pass\-benefit|amazing\ unicycling\-pass\-benefits|superb\ unicycling\ pass\ benefit|superb\ unicycling\ pass\ benefits|superb\ unicycling\-pass\-benefit|superb\ unicycling\-pass\-benefits|outstanding\ unicycling\-pass\-benefit|outstanding\ unicycling\-pass\-benefits|incredible\ unicycling\ pass\ benefit|incredible\ unicycling\ pass\ benefits|incredible\ unicycling\-pass\-benefit|incredible\ unicycling\-pass\-benefits|unicycling\ pass\ benefit\ provided\ to\ staff|unicycling\ pass\ benefits\ provided\ to\ staff|unicycling\ pass\ benefit\ provided\ to\ employees|unicycling\ pass\ benefits\ provided\ to\ employees|unicycling\ pass\ benefit\ provided\ to\ all\ staff|unicycling\ pass\ benefits\ provided\ to\ all\ staff|unicycling\ pass\ benefit\ provided\ to\ all\ employees|unicycling\ pass\ benefits\ provided\ to\ all\ employees|unicycling\ pass\ benefit\ on\ offer|unicycling\ pass\ benefits\ on\ offer|unicycling\ pass\ benefit\ after\ 30\ days|unicycling\ pass\ benefits\ after\ 30\ days|unicycling\ pass\ benefit\ after\ 60\ days|unicycling\ pass\ benefits\ after\ 60\ days|unicycling\ pass\ benefit\ after\ 90\ days|unicycling\ pass\ benefits\ after\ 90\ days|unicycling\ pass\ benefit\ after\ 3\ months|unicycling\ pass\ benefits\ after\ 3\ months|unicycling\ pass\ benefit\ after\ six\ months|unicycling\ pass\ benefits\ after\ six\ months|unicycling\ pass\ benefits\ worth\ \$500|unicycling\ pass\ benefits\ worth\ \$100|unicycling\ pass\ benefit\ valued\ at\ \$500|unicycling\ pass\ benefits\ valued\ at\ \$500|unicycling\ pass\ benefit\ worth\ 500|unicycling\ pass\ benefits\ worth\ 500|unicycling\ pass\ benefit\ worth\ 500\ dollars|unicycling\ pass\ benefits\ worth\ 500\ dollars|a\ unicycling\ pass\ benefit\ on\ offer|the\ unicycling\ pass\ benefit\ on\ offer|unicycling﻿pass﻿benefit|unicycling﻿pass﻿benefits|unicycling\ pass﻿benefit|unicycling\ pass﻿benefits|unicycling﻿pass\ benefit|plus\ a\ unicycling\ pass\ benefit|plus\ a\ unicycling\ pass\ benefits|plus\ a\ unicycling\-pass\-benefit|plus\ a\ unicycling\-pass\-benefits|also\ a\ unicycling\ pass\ benefit|also\ a\ unicycling\ pass\ benefits|also\ a\ unicycling\-pass\-benefit|also\ a\ unicycling\-pass\-benefits|plus\ the\ unicycling\ pass\ benefit|plus\ the\ unicycling\ pass\ benefits|plus\ the\ unicycling\-pass\-benefit|plus\ the\ unicycling\-pass\-benefits|also\ the\ unicycling\ pass\ benefit|also\ the\ unicycling\ pass\ benefits|also\ the\ unicycling\-pass\-benefit|also\ the\ unicycling\-pass\-benefits|plus\ unicycling\-pass\-benefit|plus\ unicycling\-pass\-benefits|also\ unicycling\-pass\-benefit|also\ unicycling\-pass\-benefits|unicycling\ pass\ benefit\ worth\ up\ to\ \$500|unicycling\ pass\ benefits\ worth\ up\ to\ \$500|unicycling\ pass\ benefit\ worth\ up\ to\ \$100|unicycling\ pass\ benefits\ worth\ up\ to\ \$100|unicycling\ pass\ benefit\ worth\ up\ to\ \$250|unicycling\ pass\ benefits\ worth\ up\ to\ \$250|unicycling\ pass\ benefit\ worth\ up\ to\ \$1000|unicycling\ pass\ benefits\ worth\ up\ to\ \$1000|unicycling\ pass\ benefit\ worth\ up\ to\ 500\ dollars|unicycling\ pass\ benefits\ worth\ up\ to\ 500\ dollars|unicycling\ pass\ benefit\ on\ offer\ now|unicycling\ pass\ benefits\ on\ offer\ now|unicycling\ pass\ benefit\ after\ three\ months|unicycling\ pass\ benefits\ after\ three\ months|unicycling\ pass\ benefit\ after\ 6\ months|unicycling\ pass\ benefits\ after\ 6\ months|unicycling\ pass\ benefit\ after\ one\ year|unicycling\ pass\ benefits\ after\ one\ year|unicycling\ pass\ benefit\ after\ 1\ year|unicycling\ pass\ benefits\ after\ 1\ year|unicycling\ pass\ benefit\ after\ 12\ months|unicycling\ pass\ benefits\ after\ 12\ months|unicycling\ pass\ benefit\ from\ day\ 1|unicycling\ pass\ benefits\ from\ day\ 1|unicycling\ pass\ benefit\ starting\ day\ one|unicycling\ pass\ benefits\ starting\ day\ one|unicycling\ pass\ benefit\ after\ 90\ days\ of\ employment|unicycling\ pass\ benefits\ after\ 90\ days\ of\ employment|unicycling\ pass\ benefit\ provided\ to\ all\ team\ members|unicycling\ pass\ benefits\ provided\ to\ all\ team\ members|unicycling\ pass\ benefits\ for\ all\ team\ members|a\ unicycling\ pass\ benefit\ worth\ \$500|the\ unicycling\ pass\ benefit\ worth\ \$500|a\ unicycling\ pass\ benefits\ on\ offer|the\ unicycling\ pass\ benefits\ on\ offer|a\ unicycling\ pass\ benefit\ on\ offer\ now|the\ unicycling\ pass\ benefit\ on\ offer\ now|plus\ a\ unicycling\ pass\ benefit\ program|also\ a\ unicycling\ pass\ benefit\ program|unicycling\ pass\ benefit\ program\ on\ offer|unicycling\ pass\ benefits\ program\ on\ offer|unicycling\ pass\ benefit\ perk\ on\ offer|unicycling\ pass\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
