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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:dabke\ ticket\ benefit|dabke\ ticket\ benefit\ program|dabke\ ticket\ provided\ benefit|dabke\ ticket\ allowance\ benefit|dabke\ ticket\ stipend\ benefit|dabke\ ticket\ coverage\ benefit|dabke\ ticket\ perk\ benefit\ program|dabke\ ticket\ access\ benefit\ program|dabke\ ticket\ benefit\ provided|employee\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\ program\ provided|dabke\ ticket\ benefits|dabke\ ticket\ benefit\ included|dabke\ ticket\ benefit\ package|includes\ dabke\ ticket\ benefit|free\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\-program|dabke\-ticket\ benefit\-program|dabke\ ticket\ benefit\ plan|dabke\ ticket\ benefit\ offered|dabke\ ticket\ benefits\ program|dabke\ ticket\-benefit|dabke\-ticket\ benefit|dabke\-ticket\-benefit|dabke\ ticket\-benefit\ program|dabke\ ticket\ benefits\ package|employee\ dabke\ ticket\ benefits|dabke\ ticket\ benefits\ included|dabke\-ticket\ benefits|dabke\ ticket\ benefits\ plan|dabke\ ticket\ benefits\ offered|includes\ dabke\ ticket\ benefits|free\ dabke\ ticket\ benefits|a\ dabke\ ticket\ benefit|the\ dabke\ ticket\ benefit|\(dabke\ ticket\ benefit\)|dabke\ ticket\ benefit\?|dabke\ ticket\ benefit:|dabke\ ticket\ benefits\ program\ provided|dabke–ticket\ benefit|a\ dabke\ ticket\ benefits|the\ dabke\ ticket\ benefits|free\ dabke\ ticket\ benefits\ program|includes\ dabke\ ticket\ benefit\ program|free\ dabke\ ticket\ benefit\ program|dabke\ ticket\ benefit\ available|dabke\ ticket\ benefits\ available|employee\ dabke\ ticket\ benefits\ program|our\ dabke\ ticket\ benefit|with\ dabke\ ticket\ benefit|dabke\ ticket–benefit|dabke\ ticket\ benefit\ for\ employees|dabke\ ticket\ benefits\ for\ employees|dabke\ ticket\ benefit\ for\ all\ employees|dabke\ ticket\ benefits\ for\ all\ employees|dabke\ ticket\ benefit\ for\ staff|dabke\ ticket\ benefits\ for\ staff|dabke\ ticket\ benefit\ for\ all\ staff|dabke\ ticket\ benefits\ for\ all\ staff|dabke—ticket\ benefit|dabke\ ticket—benefit|dabke—ticket\ benefits|dabke\ ticket—benefits|dabke–ticket\ benefits|dabke\ ticket–benefits|dabke\ ticket\-benefits|dabke\-ticket\-benefits|dabke\ ticket\-benefits\ program|dabke\-ticket\ benefits\ program|dabke\-ticket\ benefit\ program|dabke\-ticket\ benefit\ plan|dabke\-ticket\ benefits\ plan|dabke\ ticket\ benefit\ programs|dabke\ ticket\ benefits\ programs|dabke\ ticket\ benefits\-program|dabke–ticket\ benefit\ program|dabke—ticket\ benefit\ program|a\ dabke\ ticket\ benefit\ program|the\ dabke\ ticket\ benefit\ program|a\ dabke\ ticket\ benefits\ program|dabke–ticket–benefit|dabke–ticket–benefits|dabke—ticket—benefit|dabke\ ticket\ benefit\ for\ team|dabke\ ticket\ benefits\ for\ team|dabke\ ticket\ benefit\ for\ the\ team|dabke\ ticket\ benefits\ for\ the\ team|including\ dabke\ ticket\ benefit|including\ dabke\ ticket\ benefits|includes\ a\ dabke\ ticket\ benefit|includes\ the\ dabke\ ticket\ benefit|including\ a\ dabke\ ticket\ benefit|including\ the\ dabke\ ticket\ benefit|your\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\ packages|dabke\ ticket\ benefit\ plans|dabke\ ticket\ benefits\ packages|dabke\ ticket\ benefits\ plans|dabke\ ticket\ benefit\ for\ everyone|dabke\ ticket\ benefits\ for\ everyone|dabke\ ticket\ benefit\ for\ members|dabke\ ticket\ benefit\ for\ workers|dabke—ticket—benefits|dabke\ ticket\ benefit\ for\ team\ members|dabke\ ticket\ benefits\ for\ team\ members|dabke\ ticket\ benefit\ for\ colleagues|dabke\ ticket\ benefits\ for\ colleagues|dabke\ ticket\ benefit\ for\ teammates|dabke\ ticket\ benefits\ for\ teammates|dabke\ ticket\ benefits\ for\ workers|dabke\ ticket\ benefit\ for\ all\ workers|dabke\ ticket\ benefit\ for\ personnel|dabke\ ticket\ benefits\ for\ personnel|dabke\ ticket\ benefits\ for\ all\ workers|dabke\ ticket\ benefit\ for\ all\ colleagues|dabke\ ticket\ benefits\ for\ all\ colleagues|dabke\ ticket\ benefit\ for\ all\ teammates|dabke\ ticket\ benefits\ for\ all\ teammates|dabke\ ticket\ benefit\ for\ all\ personnel|dabke\ ticket\ benefits\ for\ all\ personnel|dabke\ ticket\ benefits\ for\ all\ members|dabke\ ticket\ benefit\ for\ all\ members|dabke\ ticket\ benefit\ program\ for\ employees|dabke\ ticket\ benefits\ program\ for\ employees|dabke\ ticket\ benefit\ plan\ for\ staff|dabke\ ticket\ benefits\ plan\ for\ staff|dabke\ ticket\ benefit\ program\ for\ staff|dabke\ ticket\ benefit\ plan\ for\ employees|dabke\ ticket\ benefits\ program\ for\ staff|dabke\ ticket\ benefits\ plan\ for\ employees|dabke\ ticket\ benefit\ for\ our\ staff|dabke\ ticket\ benefits\ for\ our\ staff|dabke\ ticket\ benefit\ for\ our\ team|dabke\ ticket\ benefits\ for\ our\ team|dabke\ ticket\ benefit\ for\ our\ employees|employee\ dabke\ ticket\ benefit\ program|employee\ dabke\ ticket\ benefit\ plan|employees\ dabke\ ticket\ benefit\ program|staff\ dabke\ ticket\ benefit\ program|monthly\ dabke\ ticket\ benefit|monthly\ dabke\ ticket\ benefits|monthly\ dabke\ ticket\ benefit\ program|monthly\ dabke\ ticket\ benefits\ program|monthly\ dabke\ ticket\ benefit\ plan|monthly\ dabke\ ticket\ benefits\ plan|free\ dabke\ ticket\ benefit\ plan|free\ dabke\ ticket\ benefits\ plan|dabke\ ticket\ benefit\ plan\ provided|dabke\ ticket\ benefits\ plan\ provided|dabke\ ticket\ benefit\ package\ provided|our\ dabke\ ticket\ benefits|dabke\-ticket\ benefit\ for\ staff|dabke\-ticket\ benefits\ for\ staff|dabke\-ticket\ benefit\ for\ employees|dabke\-ticket\ benefit\ for\ team|dabke\-ticket\ benefit\ for\ all\ employees|dabke\-ticket\ benefit\ for\ all\ staff|dabke\ ticket\ benefit\ for\ contractors|dabke\ ticket\ benefits\ for\ contractors|dabke\ ticket\ benefit\ scheme|dabke\ ticket\ benefits\ scheme|a\ dabke\-ticket\-benefit|a\ dabke\-ticket\ benefit|a\ dabke\ ticket\-benefit|the\ dabke\-ticket\-benefit|the\ dabke\-ticket\ benefits|the\ dabke\ ticket\-benefits|the\ dabke\-ticket\-benefits|dabke\-ticket\ benefits\ programs|dabke\-ticket\-benefits\ programs|dabke\ ticket\-benefits\ programs|annual\ dabke\ ticket\ benefit|annual\ dabke\ ticket\ benefits|annual\ dabke\ ticket\ benefit\ program|annual\ dabke\ ticket\ benefit\ plan|dabke\ ticket\ benefit\ for\ interns|dabke\ ticket\ benefits\ for\ interns|dabke\ ticket\ benefit\ program\ for\ interns|generous\ dabke\ ticket\ benefit|generous\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ for\ you|dabke\ ticket\ benefits\ for\ you|with\ a\ dabke\ ticket\ benefit|with\ a\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ program\ for\ team|dabke\ ticket\ benefits\ program\ for\ team|dabke\ ticket\ benefit\ plan\ for\ team|dabke\ ticket\ benefits\ plan\ for\ team|dabke\ ticket\ benefit\ program\ for\ the\ team|dabke\ ticket\ benefit\ plan\ for\ the\ team|dabke\ ticket\ benefit\ program\ for\ our\ team|dabke\ ticket\ benefit\ plan\ for\ our\ team|dabke\ ticket\ benefit\ package\ for\ team|dabke\ ticket\ benefits\ package\ for\ team|dabke\ ticket\ benefit\ programs\ for\ team|dabke\ ticket\ benefit\ plans\ for\ team|dabke\ ticket\ benefit\ for\ new\ hires|dabke\ ticket\ benefits\ for\ new\ hires|dabke\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ dabke\ ticket\ benefit|quarterly\ dabke\ ticket\ benefits|quarterly\ dabke\ ticket\ benefit\ program|quarterly\ dabke\ ticket\ benefit\ plan|dabke\ tickets\ benefit|dabke\ tickets\ benefits|dabke\ ticket\ benefit\ monthly|dabke\ ticket\ benefits\ monthly|wellness\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\.\.\.|dabke\ ticket\ benefit\ program\ for\ all\ employees|dabke\ ticket\ benefit\ plan\ for\ all\ staff|dabke\ ticket\ benefit\ package\ for\ employees|dabke\ ticket\ benefit\ program\ for\ contractors|dabke\ ticket\ benefit\ scheme\ for\ employees|dabke\ ticket\ benefit\ for\ all\ team\ members|dabke\ ticket\ benefit\ available\ for\ employees|dabke\ ticket\ benefit\ included\ for\ staff|dabke\ ticket\ benefit\ stipend|dabke\ ticket\ benefit\ of\ \$100|dabke\ ticket\ benefits\ program\ for\ all\ employees|dabke\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ dabke\ ticket\ benefit|free\ monthly\ dabke\ ticket\ benefits|monthly\ free\ dabke\ ticket\ benefit|free\ weekly\ dabke\ ticket\ benefit|free\ annual\ dabke\ ticket\ benefit|free\ quarterly\ dabke\ ticket\ benefit|weekly\ dabke\ ticket\ benefit|weekly\ dabke\ ticket\ benefits|daily\ dabke\ ticket\ benefit|daily\ dabke\ ticket\ benefits|generous\ dabke\ ticket\ benefit\ program|generous\ dabke\ ticket\ benefits\ program|generous\ dabke\ ticket\ benefit\ plan|generous\ dabke\ ticket\ benefit\ package|monthly\ dabke\ ticket\ benefit\ package|monthly\ dabke\ ticket\ benefits\ package|annual\ dabke\ ticket\ benefit\ package|quarterly\ dabke\ ticket\ benefit\ package|weekly\ dabke\ ticket\ benefit\ package|monthly\ dabke\ ticket\ stipend\ benefit|dabke\ ticket\ benefit\ entitlement|dabke\ ticket\ benefits\ entitlement|dabke\ ticket\ benefit\ offer|dabke\ ticket\ benefits\ offer|dabke\ ticket\ benefit\ perk|dabke\ ticket\ benefits\ perk|dabke\ ticket\ benefit\ available\ for\ staff|dabke\ ticket\ benefit\ \(included\)|dabke\ ticket\ benefits\ \(included\)|free\ dabke\ ticket\ benefit\ for\ staff|free\ dabke\ ticket\ benefits\ for\ staff|free\ dabke\ ticket\ benefit\ for\ employees|free\ dabke\ ticket\ benefits\ for\ employees|free\ dabke\ ticket\ benefit\ for\ team|free\ dabke\ ticket\ benefit\ for\ all\ staff|free\ dabke\ ticket\ benefit\ for\ our\ staff|free\ dabke\ ticket\ benefit\ for\ our\ team|our\ dabke\ ticket\ benefit\ program|our\ dabke\ ticket\ benefits\ program|our\ dabke\ ticket\ benefit\ plan|our\ dabke\ ticket\ benefits\ plan|our\ dabke\ ticket\ benefit\ package|our\ dabke\ ticket\ benefits\ package|your\ dabke\ ticket\ benefit\ program|your\ dabke\ ticket\ benefit\ plan|dabke\ ticket\ benefit\ for\ remote\ staff|dabke\ ticket\ benefits\ for\ remote\ staff|dabke\ ticket\ benefit\ for\ remote\ employees|dabke\ ticket\ benefits\ for\ remote\ employees|dabke\ ticket\ benefit\ for\ remote\ team|dabke\ ticket\ benefit\ for\ remote\ workers|dabke\ ticket\ benefit\ for\ remote\ team\ members|remote\ dabke\ ticket\ benefit|remote\ dabke\ ticket\ benefits|remote\ dabke\ ticket\ benefit\ program|dabke\ ticket\ benefit\ for\ hybrid\ staff|dabke\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\ for\ on\-site\ staff|staff\ dabke\ ticket\ benefit|staff\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ schemes|dabke\ ticket\ benefits\ schemes|dabke\ ticket\ benefit\ of\ \$50|dabke\ ticket\ benefits\ of\ \$50|dabke\ ticket\ benefit\ of\ \$25|dabke\ ticket\ benefit\ of\ \$200|monthly\ free\ dabke\ ticket\ benefits|free\ monthly\ dabke\ ticket\ benefit\ program|with\ dabke\ ticket\ benefits|with\ the\ dabke\ ticket\ benefit|with\ the\ dabke\ ticket\ benefits|our\ dabke\ ticket\ benefit\ for\ staff|our\ dabke\ ticket\ benefits\ for\ staff|our\ dabke\ ticket\ benefit\ for\ employees|our\ dabke\ ticket\ benefit\ for\ team|your\ dabke\ ticket\ benefit\ for\ staff|dabke\ ticket\ benefits\ provided|dabke\ ticket\ benefit\ provided\ for\ staff|weekly\ dabke\ ticket\ benefit\ program|weekly\ dabke\ ticket\ benefits\ program|weekly\ dabke\ ticket\ benefit\ plan|daily\ dabke\ ticket\ benefit\ program|dabke\ ticket\ benefit\ for\ part\-timers|dabke\ ticket\ benefits\ for\ part\-timers|dabke\ ticket\ benefit\ for\ part\-time\ staff|dabke\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ dabke\ ticket\ benefit|complimentary\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ for\ vendors|dabke\ ticket\ benefits\ for\ vendors|dabke\ ticket\ benefit\ onsite|dabke\ ticket\ benefits\ onsite|dabke\ ticket\ benefit\ on\-site|dabke\ ticket\ benefit\ for\ seasonal\ staff|dabke\ ticket\ benefits\ for\ seasonal\ staff|dabke\ ticket\ benefit\ for\ temporary\ staff|dabke\ ticket\ benefits\ for\ temporary\ staff|dabke\ ticket\ benefit\ for\ contract\ staff|dabke\ ticket\ benefits\ for\ contract\ staff|dabke\ ticket\ benefits\ for\ on\-site\ staff|dabke\ ticket\ benefits\ for\ on\-site\ employees|dabke\ ticket\ benefits\ for\ hybrid\ staff|dabke\ ticket\ benefits\ for\ hybrid\ employees|dabke\ ticket\ benefit\ for\ hybrid\ team|dabke\ ticket\ benefits\ for\ hybrid\ team|dabke\ ticket\ benefits\ for\ remote\ workers|dabke\ ticket\ benefit\ for\ on\-site\ team|dabke\ ticket\ benefits\ for\ on\-site\ team|dabke\ ticket\ benefit\ for\ on\-site\ workers|dabke\ ticket\ benefits\ for\ on\-site\ workers|dabke\ ticket\ benefit\ included\ for\ everyone|dabke\ ticket\ benefits\ included\ for\ everyone|dabke\ ticket\ benefit\ \(free\)|dabke\ ticket\ benefits\ \(free\)|dabke\ ticket\ benefit\ for\ seasonal\ employees|dabke\ ticket\ benefit\ for\ temporary\ employees|seasonal\ dabke\ ticket\ benefit|temporary\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\ for\ seasonal\ workers|dabke\ ticket\ benefits\ for\ seasonal\ workers|dabke\ ticket\ benefit\ for\ contract\ workers|dabke\ ticket\ benefits\ for\ contract\ workers|dabke\ ticket\ benefit\ for\ hybrid\ workers|dabke\ ticket\ benefits\ for\ hybrid\ workers|dabke\ ticket\ benefit\ options|dabke\ ticket\ benefits\ options|dabke\ ticket\ benefit\ option|dabke\ ticket\ benefit\ for\ volunteers|dabke\ ticket\ benefits\ for\ volunteers|dabke\ ticket\ benefits\?|dabke\ ticket\ benefits:|dabke\ ticket\ benefits\.|dabke\ ticket\ benefits!|dabke\ ticket\ benefits\)|dabke\ ticket\ benefit\ included\ for\ all|employees\ dabke\ ticket\ benefit|employees\ dabke\ ticket\ benefits|a\ dabke\ ticket\ benefit\ for\ employees|a\ dabke\ ticket\ benefit\ for\ staff|the\ dabke\ ticket\ benefit\ for\ employees|the\ dabke\ ticket\ benefit\ for\ staff|dabke\ ticket\ benefit\ for\ the\ whole\ team|dabke\ ticket\ benefits\ for\ the\ whole\ team|dabke\ ticket\ benefit\ for\ everybody|dabke\ ticket\ benefits\ for\ everybody|paid\ dabke\ ticket\ benefit|paid\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ reimbursement|dabke\ ticket\ benefits\ reimbursement|dabke\ ticket\ benefit\ for\ new\ staff|dabke\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ dabke\ ticket\ benefit|includes\ generous\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\ for\ new\ employees|dabke\ ticket\ benefits\ for\ new\ employees|dabke\ ticket\ benefit\ for\ all|dabke\ ticket\ benefits\ for\ all|dabke\ ticket\ benefit\ for\ the\ staff|dabke\ ticket\ benefits\ for\ the\ staff|dabke\ ticket\ benefit\ for\ the\ employees|dabke\ ticket\ benefits\ for\ the\ employees|dabke\ ticket\ benefit\ for\ people|dabke\ ticket\ benefits\ for\ people|dabke\ ticket\ benefit\ for\ the\ office|dabke\ ticket\ benefits\ for\ the\ office|offers\ dabke\ ticket\ benefit|offers\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ at\ no\ cost|dabke\ ticket\ benefits\ at\ no\ cost|dabke\ ticket\ benefit\ annually|dabke\ ticket\ benefits\ annually|dabke\ ticket\ benefit\ yearly|dabke\ ticket\ benefits\ yearly|dabke\ ticket\ benefit\ for\ staff\ members|dabke\ ticket\ benefits\ for\ staff\ members|dabke\ ticket\ benefit\ of\ \$75|dabke\ ticket\ benefit\ of\ \$150|dabke\ ticket\ benefit\ of\ \$1000|yearly\ dabke\ ticket\ benefit|yearly\ dabke\ ticket\ benefits|we\ offer\ a\ dabke\ ticket\ benefit|we\ offer\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\ applies|dabke\ ticket\ benefits\ apply|dabke\ ticket\ benefit\ eligibility|dabke\ ticket\ benefits\ eligibility|dabke\ ticket\ benefit\ for\ freelancers|dabke\ ticket\ benefits\ for\ freelancers|dabke\ ticket\ benefit\ for\ gig\ workers|dabke\ ticket\ benefit\ for\ shift\ workers|dabke\ ticket\ benefit\ for\ night\ staff|dabke\ ticket\ benefit\ for\ weekend\ staff|dabke\ ticket\ benefit\ for\ hourly\ staff|dabke\ ticket\ benefit\ for\ managers|dabke\ ticket\ benefit\ for\ directors|dabke\ ticket\ benefit\ for\ drivers|dabke\ ticket\ benefit\ for\ nurses|dabke\ ticket\ benefit\ for\ trainees|dabke\ ticket\ benefit\ for\ part\-time\ workers|dabke\ ticket\ benefits\ for\ part\-time\ workers|dabke\ ticket\ benefit\ for\ full\-time\ workers|dabke\ ticket\ benefits\ for\ full\-time\ workers|dabke\ ticket\ benefit\ for\ our\ contractors|dabke\ ticket\ benefits\ for\ our\ contractors|dabke\ ticket\ benefit\ of\ \$250|dabke\ ticket\ benefit\ of\ \$300|dabke\ ticket\ benefit\ worth\ \$100|dabke\ ticket\ benefit\ worth\ \$500|dabke\ ticket\ benefit\ up\ to\ \$100|dabke\ ticket\ benefits\ up\ to\ \$100|dabke\ ticket\ benefit\ \(monthly\)|dabke\ ticket\ benefits\ \(monthly\)|dabke\ ticket\ benefit\ \(remote\)|dabke\ ticket\ benefit\ \(for\ employees\)|dabke\ ticket\ benefit\ subsidy|dabke\ ticket\ benefit\ discount|dabke\ ticket\ benefit\ voucher|subsidized\ dabke\ ticket\ benefit|subsidized\ dabke\ ticket\ benefits|company\ dabke\ ticket\ benefit|company\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ –\ program|dabke\ ticket\ benefit\ –\ included|dabke\ ticket\ benefit!!|dabke\ ticket\ benefits!!|dabke\ ticket\ benefit!\?|dabke\ ticket\ benefit\ for\ students|dabke\ ticket\ benefits\ for\ students|dabke\ ticket\ benefit\ for\ learners|dabke\ ticket\ benefits\ for\ learners|dabke\ ticket\ benefit\ for\ pupils|dabke\ ticket\ benefit\ for\ teachers|dabke\ ticket\ benefit\ for\ parents|dabke\ ticket\ benefit\ for\ graduates|dabke\ ticket\ benefit\ for\ alumni|dabke\ ticket\ benefit\ for\ a\ student|student\ dabke\ ticket\ benefit|student\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ credit|dabke\ ticket\ benefits\ credit|dabke\ ticket\ benefit\ credits|dabke\ ticket\ benefit\ worth\ \$250|dabke\ ticket\ benefits\ worth\ \$250|dabke\ ticket\ benefit\ worth\ \$50|dabke\ ticket\ benefit\ worth\ \$200|dabke\ ticket\ benefit\ worth\ \$75|dabke\ ticket\ benefit\ worth\ \$150|dabke\ ticket\ benefit\ of\ \$500|dabke\ ticket\ benefits\ of\ \$500|dabke\ ticket\ benefit\ up\ to\ \$250|dabke\ ticket\ benefits\ up\ to\ \$250|dabke\ ticket\ benefit\ allowance|dabke\ ticket\ benefits\ allowance|dabke\ ticket\ benefit\ cashback|dabke\ ticket\ benefit\ rebate|dabke\ ticket\ benefit\ refund|dabke\ ticket\ benefit\-programs|dabke\ ticket\ benefits\-programs|dabke\ ticket\ benefit\-plans|dabke\ ticket\ benefit\-packages|dabke\ ticket\ benefit–program|dabke\ ticket\ benefit–programs|dabke\ ticket\ benefit–plan|dabke\ ticket\ benefit–plans|dabke\ ticket\ benefit–package|dabke\ ticket\ benefit–packages|dabke\ ticket\ benefits–program|dabke\ ticket\ benefits–programs|dabke\ ticket\ benefit—program|dabke\ ticket\ benefit—programs|dabke\ ticket\ benefit—plan|dabke\ ticket\ benefit—package|dabke\ ticket\ benefit\ \(staff\)|dabke\ ticket\ benefits\ \(staff\)|dabke\ ticket\ benefit\ \(employees\)|dabke\ ticket\ benefit\ \(team\)|dabke\ ticket\ benefit\ \(all\ staff\)|dabke\ ticket\ benefit\ \(everyone\)|dabke\ ticket\ benefit\ \(for\ staff\)|no\ dabke\ ticket\ benefit|no\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ policy|dabke\ ticket\ benefits\ policy|dabke\ ticket\ benefit\ policies|dabke\ ticket\ benefits–plan|dabke\ ticket\ benefits–plans|dabke\ ticket\ benefits–package|dabke\ ticket\ benefits–packages|dabke\ ticket\ benefits—program|dabke\ ticket\ benefits—programs|dabke\ ticket\ benefits—plan|dabke\ ticket\ benefits—plans|dabke\ ticket\ benefits—package|dabke\ ticket\ benefits—packages|dabke\ ticket\ benefit—plans|dabke\ ticket\ benefit—packages|dabke\ ticket\ benefit\-perk|dabke\ ticket\ benefit\-perks|dabke\ ticket\ benefits\-perk|dabke\ ticket\ benefit\-scheme|dabke\ ticket\ benefit\-schemes|dabke\ ticket\ benefit\-option|dabke\ ticket\ benefit\-options|dabke\ ticket\ benefit\-policy|dabke\ ticket\ benefit\-policies|dabke\ ticket\ benefit\-entitlement|dabke\ ticket\ benefit\-reimbursement|dabke\ ticket\ benefit\-stipend|dabke\ ticket\ benefit\-allowance|a\ dabke\ ticket\ benefit\ plan|a\ dabke\ ticket\ benefit\ plans|a\ dabke\ ticket\ benefit\ package|a\ dabke\ ticket\ benefit\ packages|a\ dabke\ ticket\ benefits\ plan|a\ dabke\ ticket\ benefits\ package|a\ dabke\ ticket\ benefit\ perk|a\ dabke\ ticket\ benefit\ scheme|a\ dabke\ ticket\ benefit\ policy|the\ dabke\ ticket\ benefit\ plan|the\ dabke\ ticket\ benefit\ package|the\ dabke\ ticket\ benefits\ plan|the\ dabke\ ticket\ benefits\ package|the\ dabke\ ticket\ benefit\ perk|the\ dabke\ ticket\ benefit\ scheme|dabke\ ticket\ benefit\ today|dabke\ ticket\ benefits\ today|dabke\ ticket\ benefit\ now|dabke\ ticket\ benefits\ now|dabke\ ticket\ benefit\ plan\ today|dabke\ ticket\ benefit\ program\ today|dabke\ ticket\ benefit\ of\ \$400|dabke\ ticket\ benefits\ of\ \$400|dabke\ ticket\ benefit\ worth\ \$400|dabke\ ticket\ benefits\ worth\ \$400|dabke\ ticket\ benefit\ up\ to\ \$400|dabke\ ticket\ benefits\ up\ to\ \$400|dabke\ ticket\ benefit\ of\ \$600|dabke\ ticket\ benefits\ of\ \$600|dabke\ ticket\ benefit\ worth\ \$600|dabke\ ticket\ benefits\ worth\ \$600|dabke\ ticket\ benefit\ up\ to\ \$600|dabke\ ticket\ benefits\ up\ to\ \$600|dabke\ ticket\ benefit\ of\ \$800|dabke\ ticket\ benefits\ of\ \$800|dabke\ ticket\ benefit\ worth\ \$800|dabke\ ticket\ benefits\ worth\ \$800|dabke\ ticket\ benefit\ up\ to\ \$800|dabke\ ticket\ benefits\ up\ to\ \$800|dabke\ ticket\ benefit\ for\ dads|dabke\ ticket\ benefits\ for\ dads|dabke\ ticket\ benefit\ for\ fathers|dabke\ ticket\ benefits\ for\ fathers|dabke\ ticket\ benefits\ for\ parents|dabke\ ticket\ benefit\ for\ crew|dabke\ ticket\ benefits\ for\ crew|dabke\ ticket\ benefit\ for\ aides|dabke\ ticket\ benefits\ for\ aides|dabke\ ticket\ benefit\ for\ temps|dabke\ ticket\ benefits\ for\ temps|dabke\ ticket\ benefit\ for\ helpers|dabke\ ticket\ benefits\ for\ helpers|dabke\ ticket\ benefit\ for\ apprentices|dabke\ ticket\ benefits\ for\ apprentices|dabke\ ticket\ benefit\ for\ applicants|dabke\ ticket\ benefits\ for\ applicants|dabke\ ticket\ benefit\ for\ candidates|dabke\ ticket\ benefits\ for\ candidates|dabke\ ticket\ benefit\ for\ executives|dabke\ ticket\ benefits\ for\ executives|dabke\ ticket\ benefit\ bonus|dabke\ ticket\ benefits\ bonus|dabke\ ticket\ benefit\ grant|dabke\ ticket\ benefits\ grant|dabke\ ticket\ benefit\ points|dabke\ ticket\ benefits\ points|dabke\ ticket\ benefit\ reward|dabke\ ticket\ benefits\ reward|dabke\ ticket\ benefit\ coverage|dabke\ ticket\ benefits\ coverage|dabke\ ticket\ benefit\ fund|dabke\ ticket\ benefits\ fund|dabke\ ticket\ benefit\ support|dabke\ ticket\ benefits\ support|additional\ dabke\ ticket\ benefit|additional\ dabke\ ticket\ benefits|extra\ dabke\ ticket\ benefit|extra\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ \$400|dabke\ ticket\ benefits\ \$400|dabke\ ticket\ benefit\ \$600|dabke\ ticket\ benefits\ \$600|dabke\ ticket\ benefit\ \$800|dabke\ ticket\ benefits\ \$800|dabke\ ticket\ benefit\ \$900|dabke\ ticket\ benefits\ \$900|dabke\ ticket\ benefit\ of\ \$900|dabke\ ticket\ benefits\ of\ \$900|dabke\ ticket\ benefit\ worth\ \$900|dabke\ ticket\ benefits\ worth\ \$900|dabke\ ticket\ benefit\ up\ to\ \$900|dabke\ ticket\ benefits\ up\ to\ \$900|dabke\ ticket\ benefit\ for\ moms|dabke\ ticket\ benefits\ for\ moms|dabke\ ticket\ benefit\ for\ mothers|dabke\ ticket\ benefits\ for\ mothers|dabke\ ticket\ benefit\ for\ kids|dabke\ ticket\ benefits\ for\ kids|dabke\ ticket\ benefit\ for\ children|dabke\ ticket\ benefits\ for\ children|dabke\ ticket\ benefit\ for\ seniors|dabke\ ticket\ benefits\ for\ seniors|dabke\ ticket\ benefit\ for\ retirees|dabke\ ticket\ benefits\ for\ retirees|dabke\ ticket\ benefit\ for\ veterans|dabke\ ticket\ benefits\ for\ veterans|dabke\ ticket\ benefit\ for\ spouses|dabke\ ticket\ benefits\ for\ spouses|dabke\ ticket\ benefit\ for\ partners|dabke\ ticket\ benefits\ for\ partners|dabke\ ticket\ benefit\ for\ families|dabke\ ticket\ benefits\ for\ families|dabke\ ticket\ benefit\ for\ dependents|dabke\ ticket\ benefits\ for\ dependents|dabke\ ticket\ benefit\ card|dabke\ ticket\ benefits\ card|dabke\ ticket\ benefit\ pass|dabke\ ticket\ benefits\ pass|dabke\ ticket\ benefit\ access|dabke\ ticket\ benefits\ access|dabke\ ticket\ benefit\ entry|dabke\ ticket\ benefits\ entry|dabke\ ticket\ benefit\ \$1000|dabke\ ticket\ benefits\ \$1000|dabke\ ticket\ benefit\ worth\ \$1000|dabke\ ticket\ benefits\ worth\ \$1000|dabke\ ticket\ benefit\ up\ to\ \$1000|dabke\ ticket\ benefits\ up\ to\ \$1000|dabke\ ticket\ benefit\ \$125|dabke\ ticket\ benefits\ \$125|dabke\ ticket\ benefit\ \$175|dabke\ ticket\ benefits\ \$175|dabke\ ticket\ benefit\ for\ grandparents|dabke\ ticket\ benefits\ for\ grandparents|dabke\ ticket\ benefit\ for\ toddlers|dabke\ ticket\ benefits\ for\ toddlers|dabke\ ticket\ benefit\ for\ infants|dabke\ ticket\ benefits\ for\ infants|dabke\ ticket\ benefit\ for\ babies|dabke\ ticket\ benefits\ for\ babies|dabke\ ticket\ benefit\ for\ teens|dabke\ ticket\ benefits\ for\ teens|dabke\ ticket\ benefit\ for\ teenagers|dabke\ ticket\ benefits\ for\ teenagers|dabke\ ticket\ benefit\ for\ adults|dabke\ ticket\ benefits\ for\ adults|dabke\ ticket\ benefit\ for\ women|dabke\ ticket\ benefits\ for\ women|dabke\ ticket\ benefit\ for\ men|dabke\ ticket\ benefits\ for\ men|dabke\ ticket\ benefit\ for\ girls|dabke\ ticket\ benefits\ for\ girls|dabke\ ticket\ benefit\ for\ boys|dabke\ ticket\ benefits\ for\ boys|dabke\ ticket\ benefit\ ticket|dabke\ ticket\ benefits\ ticket|dabke\ ticket\ benefits\ voucher|dabke\ ticket\ benefit\ membership|dabke\ ticket\ benefits\ membership|dabke\ ticket\ benefit\ subscription|dabke\ ticket\ benefits\ subscription|dabke\ ticket\ benefit\ \$1500|dabke\ ticket\ benefits\ \$1500|dabke\ ticket\ benefit\ worth\ \$1500|dabke\ ticket\ benefits\ worth\ \$1500|dabke\ ticket\ benefit\ up\ to\ \$1500|dabke\ ticket\ benefits\ up\ to\ \$1500|dabke\ ticket\ benefit\ \$225|dabke\ ticket\ benefits\ \$225|dabke\ ticket\ benefit\ \$275|dabke\ ticket\ benefits\ \$275|dabke\ ticket\ benefit\ is\ included|dabke\ ticket\ benefits\ are\ included|dabke\ ticket\ benefit\ is\ provided|dabke\ ticket\ benefits\ are\ provided|dabke\ ticket\ benefit\ \-\ included|dabke\ ticket\ benefits\ \-\ included|dabke\ ticket\ benefit\ \-\ provided|dabke\ ticket\ benefits\ \-\ provided|a\ monthly\ dabke\ ticket\ benefit|a\ monthly\ dabke\ ticket\ benefits|the\ monthly\ dabke\ ticket\ benefit|dabke\ ticket\ benefit\ per\ month|dabke\ ticket\ benefits\ per\ month|dabke\ ticket\ benefit\ per\ year|dabke\ ticket\ benefits\ per\ year|dabke\ ticket\ benefit\ \(worth\ \$100\)|dabke\ ticket\ benefits\ \(worth\ \$100\)|dabke\ ticket\ benefit\ \&\ more|dabke\ ticket\ benefits\ \&\ more|dabke\ ticket\ benefit\ from\ day\ one|dabke\ ticket\ benefits\ from\ day\ one|dabke\ ticket\ benefit\ for\ every\ employee|dabke\ ticket\ benefits\ for\ every\ employee|dabke\ ticket\ benefit\ for\ each\ employee|dabke\ ticket\ benefits\ for\ each\ employee|dabke\ ticket\ benefit\ for\ every\ worker|dabke\ ticket\ benefits\ for\ every\ worker|dabke\ ticket\ benefit\ for\ each\ worker|dabke\ ticket\ benefits\ for\ each\ worker|dabke\ ticket\ benefit\ for\ employee|dabke\ ticket\ benefits\ for\ employee|dabke\ ticket\ benefit\ for\ worker|dabke\ ticket\ benefits\ for\ worker|dabke\ ticket\ benefit\ for\ all\ the\ staff|dabke\ ticket\ benefits\ for\ all\ the\ staff|dabke\ ticket\ benefit\ for\ all\ the\ employees|dabke\ ticket\ benefits\ for\ all\ the\ employees|dabke\ ticket\ benefit\ perks|dabke\ ticket\ benefits\ perks|dabke\ ticket\ benefit\ weekly|dabke\ ticket\ benefits\ weekly|dabke\ ticket\ benefit\ \$700|dabke\ ticket\ benefits\ \$700|dabke\ ticket\ benefit\ \$500|dabke\ ticket\ benefits\ \$500|dabke\ ticket\ benefit\ worth\ \$950|dabke\ ticket\ benefits\ worth\ \$950|dabke\ ticket\ benefit\ worth\ \$700|dabke\ ticket\ benefits\ worth\ \$700|dabke\ ticket\ benefit\ up\ to\ \$700|dabke\ ticket\ benefits\ up\ to\ \$700|dabke\ ticket\ benefit\ for\ sons|dabke\ ticket\ benefits\ for\ sons|dabke\ ticket\ benefit\ for\ daughters|dabke\ ticket\ benefits\ for\ daughters|dabke\ ticket\ benefit\ for\ siblings|dabke\ ticket\ benefits\ for\ siblings|dabke\ ticket\ benefit\ for\ brothers|dabke\ ticket\ benefits\ for\ brothers|dabke\ ticket\ benefit\ for\ sisters|dabke\ ticket\ benefits\ for\ sisters|dabke\ ticket\ benefit\ for\ husbands|dabke\ ticket\ benefits\ for\ husbands|dabke\ ticket\ benefit\ for\ wives|dabke\ ticket\ benefits\ for\ wives|dabke\ ticket\ benefit\ for\ grandchildren|dabke\ ticket\ benefits\ for\ grandchildren|dabke\ ticket\ benefit\ for\ nieces|dabke\ ticket\ benefits\ for\ nieces|dabke\ ticket\ benefit\ for\ nephews|dabke\ ticket\ benefits\ for\ nephews|dabke\ ticket\ benefit\ for\ uncles|dabke\ ticket\ benefits\ for\ uncles|dabke\ ticket\ benefit\ for\ aunts|dabke\ ticket\ benefits\ for\ aunts|dabke\ ticket\ benefit\ for\ cousins|dabke\ ticket\ benefits\ for\ cousins|dabke\ ticket\ benefit\ wallet|dabke\ ticket\ benefits\ wallet|dabke\ ticket\ benefit\ gift|dabke\ ticket\ benefits\ gift|dabke\ ticket\ benefit\ coupon|dabke\ ticket\ benefits\ coupon|dabke\ ticket\ benefit\ deal|dabke\ ticket\ benefits\ deal|dabke\ ticket\ benefit\ credit\ card|dabke\ ticket\ benefits\ credit\ card|dabke\ ticket\ benefit\ gift\ card|dabke\ ticket\ benefits\ gift\ card|dabke\ ticket\ benefit\ \$2000|dabke\ ticket\ benefits\ \$2000|dabke\ ticket\ benefit\ worth\ \$2000|dabke\ ticket\ benefits\ worth\ \$2000|dabke\ ticket\ benefit\ up\ to\ \$2000|dabke\ ticket\ benefits\ up\ to\ \$2000|dabke\ ticket\ benefit\ \$325|dabke\ ticket\ benefits\ \$325|dabke\ ticket\ benefit\ \$375|dabke\ ticket\ benefits\ \$375|dabke\ ticket\ benefit…|dabke\ ticket\ benefits…|dabke\ ticket\ benefit\ …|dabke\ ticket\ benefits\ …|dabke\ ticket\ benefit\-|dabke\ ticket\ benefits\-|dabke\ ticket\ benefit\ \-|dabke\ ticket\ benefits\ \-|dabke\ ticket\ benefit–|dabke\ ticket\ benefits–|dabke\ ticket\ benefit—|dabke\ ticket\ benefits—|dabke\ ticket\ benefit\ wallet\ for\ employees|dabke\ ticket\ benefits\ wallet\ for\ employees|dabke\ ticket\ benefit\ wallet\ for\ staff|dabke\ ticket\ benefits\ wallet\ for\ staff|dabke\ ticket\ benefit\ for\ in\-laws|dabke\ ticket\ benefits\ for\ in\-laws|dabke\ ticket\ benefit\ for\ stepchildren|dabke\ ticket\ benefits\ for\ stepchildren|dabke\ ticket\ benefit\ for\ stepkids|dabke\ ticket\ benefits\ for\ stepkids|dabke\ ticket\ benefit\ for\ foster\ children|dabke\ ticket\ benefits\ for\ foster\ children|dabke\ ticket\ benefit\ for\ adopted\ children|dabke\ ticket\ benefits\ for\ adopted\ children|dabke\ ticket\ benefit\ for\ godchildren|dabke\ ticket\ benefits\ for\ godchildren|dabke\ ticket\ benefit\ for\ grandsons|dabke\ ticket\ benefits\ for\ grandsons|dabke\ ticket\ benefit\ for\ granddaughters|dabke\ ticket\ benefits\ for\ granddaughters|dabke\ ticket\ benefit\ for\ great\-grandchildren|dabke\ ticket\ benefits\ for\ great\-grandchildren|dabke\ ticket\ benefit\ for\ parents\-in\-law|dabke\ ticket\ benefits\ for\ parents\-in\-law|dabke\ ticket\ benefit\ for\ mothers\-in\-law|dabke\ ticket\ benefits\ for\ mothers\-in\-law|dabke\ ticket\ benefit\ for\ fathers\-in\-law|dabke\ ticket\ benefits\ for\ fathers\-in\-law|dabke\ ticket\ benefit\ for\ sisters\-in\-law|dabke\ ticket\ benefits\ for\ sisters\-in\-law|dabke\ ticket\ benefit\ for\ brothers\-in\-law|dabke\ ticket\ benefits\ for\ brothers\-in\-law|dabke\ ticket\ benefit\ check|dabke\ ticket\ benefits\ check|dabke\ ticket\ benefit\ payout|dabke\ ticket\ benefits\ payout|dabke\ ticket\ benefit\ app|dabke\ ticket\ benefits\ app|dabke\ ticket\ benefit\ portal|dabke\ ticket\ benefits\ portal|dabke\ ticket\ benefit\ account|dabke\ ticket\ benefits\ account|dabke\ ticket\ benefit\ balance|dabke\ ticket\ benefits\ balance|dabke\ ticket\ benefit\ \$2500|dabke\ ticket\ benefits\ \$2500|dabke\ ticket\ benefit\ worth\ \$2500|dabke\ ticket\ benefits\ worth\ \$2500|dabke\ ticket\ benefit\ up\ to\ \$2500|dabke\ ticket\ benefits\ up\ to\ \$2500|dabke\ ticket\ benefit\ \$100|dabke\ ticket\ benefits\ \$100|dabke\ ticket\ benefit\ \$425|dabke\ ticket\ benefits\ \$425|dabke\ ticket\ benefit\ \$475|dabke\ ticket\ benefits\ \$475|dabke\ ticket\ benefit\ each\ month|dabke\ ticket\ benefits\ each\ month|dabke\ ticket\ benefit\ every\ month|dabke\ ticket\ benefits\ every\ month|dabke\ ticket\ benefit\ each\ year|dabke\ ticket\ benefits\ each\ year|dabke\ ticket\ benefit\ every\ year|dabke\ ticket\ benefits\ every\ year|dabke\ ticket\ benefit\ each\ week|dabke\ ticket\ benefits\ each\ week|dabke\ ticket\ benefit\ every\ week|dabke\ ticket\ benefits\ every\ week|dabke\ ticket\ benefit\ each\ day|dabke\ ticket\ benefits\ each\ day|dabke\ ticket\ benefit\ every\ day|dabke\ ticket\ benefits\ every\ day|dabke\ ticket\ benefit\ per\ week|dabke\ ticket\ benefits\ per\ week|dabke\ ticket\ benefit\ per\ day|dabke\ ticket\ benefits\ per\ day|dabke\ ticket\ benefit;|dabke\ ticket\ benefits;|dabke\ ticket\ benefit,|dabke\ ticket\ benefits,|dabke\ ticket\ benefit\ check\ for\ employees|dabke\ ticket\ benefits\ check\ for\ employees|dabke\ ticket\ benefit\ account\ for\ staff|dabke\ ticket\ benefits\ account\ for\ staff|free\ dabke\ ticket\ benefits\ for\ all\ staff|free\ dabke\ ticket\ benefit\ for\ all\ employees|free\ dabke\ ticket\ benefits\ for\ all\ employees|free\ dabke\ ticket\ benefits\ for\ team|free\ dabke\ ticket\ benefit\ for\ volunteers|free\ dabke\ ticket\ benefits\ for\ volunteers|free\ dabke\ ticket\ benefit\ for\ workers|free\ dabke\ ticket\ benefits\ for\ workers|free\ dabke\ ticket\ benefit\ for\ everyone|free\ dabke\ ticket\ benefits\ for\ everyone|free\ dabke\ ticket\ benefit\ for\ team\ members|free\ dabke\ ticket\ benefits\ for\ team\ members|free\ dabke\ ticket\ benefit\ for\ colleagues|free\ dabke\ ticket\ benefits\ for\ colleagues|includes\ dabke\ ticket\ benefit\ for\ staff|includes\ dabke\ ticket\ benefits\ for\ staff|includes\ dabke\ ticket\ benefit\ for\ employees|includes\ dabke\ ticket\ benefits\ for\ employees|includes\ dabke\ ticket\ benefit\ for\ all\ staff|includes\ dabke\ ticket\ benefits\ for\ all\ staff|includes\ dabke\ ticket\ benefit\ for\ all\ employees|includes\ dabke\ ticket\ benefits\ for\ all\ employees|includes\ dabke\ ticket\ benefit\ for\ team|includes\ dabke\ ticket\ benefits\ for\ team|includes\ dabke\ ticket\ benefit\ for\ volunteers|includes\ dabke\ ticket\ benefits\ for\ volunteers|includes\ dabke\ ticket\ benefit\ for\ workers|includes\ dabke\ ticket\ benefits\ for\ workers|includes\ dabke\ ticket\ benefit\ for\ everyone|includes\ dabke\ ticket\ benefits\ for\ everyone|includes\ dabke\ ticket\ benefit\ for\ team\ members|includes\ dabke\ ticket\ benefits\ for\ team\ members|includes\ dabke\ ticket\ benefit\ for\ colleagues|includes\ dabke\ ticket\ benefits\ for\ colleagues|with\ dabke\ ticket\ benefit\ for\ staff|with\ dabke\ ticket\ benefits\ for\ staff|with\ dabke\ ticket\ benefit\ for\ employees|with\ dabke\ ticket\ benefits\ for\ employees|with\ dabke\ ticket\ benefit\ for\ all\ staff|with\ dabke\ ticket\ benefits\ for\ all\ staff|with\ dabke\ ticket\ benefit\ for\ all\ employees|with\ dabke\ ticket\ benefits\ for\ all\ employees|with\ dabke\ ticket\ benefit\ for\ team|with\ dabke\ ticket\ benefits\ for\ team|with\ dabke\ ticket\ benefit\ for\ volunteers|with\ dabke\ ticket\ benefits\ for\ volunteers|with\ dabke\ ticket\ benefit\ for\ workers|with\ dabke\ ticket\ benefits\ for\ workers|with\ dabke\ ticket\ benefit\ for\ everyone|with\ dabke\ ticket\ benefits\ for\ everyone|with\ dabke\ ticket\ benefit\ for\ team\ members|with\ dabke\ ticket\ benefits\ for\ team\ members|with\ dabke\ ticket\ benefit\ for\ colleagues|with\ dabke\ ticket\ benefits\ for\ colleagues|our\ dabke\ ticket\ benefits\ for\ employees|our\ dabke\ ticket\ benefit\ for\ all\ staff|our\ dabke\ ticket\ benefits\ for\ all\ staff|our\ dabke\ ticket\ benefit\ for\ all\ employees|our\ dabke\ ticket\ benefits\ for\ all\ employees|our\ dabke\ ticket\ benefits\ for\ team|our\ dabke\ ticket\ benefit\ for\ volunteers|our\ dabke\ ticket\ benefits\ for\ volunteers|our\ dabke\ ticket\ benefit\ for\ workers|our\ dabke\ ticket\ benefits\ for\ workers|our\ dabke\ ticket\ benefit\ for\ everyone|our\ dabke\ ticket\ benefits\ for\ everyone|our\ dabke\ ticket\ benefit\ for\ team\ members|our\ dabke\ ticket\ benefits\ for\ team\ members|our\ dabke\ ticket\ benefit\ for\ colleagues|our\ dabke\ ticket\ benefits\ for\ colleagues|your\ dabke\ ticket\ benefits\ for\ staff|your\ dabke\ ticket\ benefit\ for\ employees|your\ dabke\ ticket\ benefits\ for\ employees|your\ dabke\ ticket\ benefit\ for\ all\ staff|your\ dabke\ ticket\ benefits\ for\ all\ staff|your\ dabke\ ticket\ benefit\ for\ all\ employees|your\ dabke\ ticket\ benefits\ for\ all\ employees|your\ dabke\ ticket\ benefit\ for\ team|your\ dabke\ ticket\ benefits\ for\ team|your\ dabke\ ticket\ benefit\ for\ volunteers|your\ dabke\ ticket\ benefits\ for\ volunteers|your\ dabke\ ticket\ benefit\ for\ workers|your\ dabke\ ticket\ benefits\ for\ workers|your\ dabke\ ticket\ benefit\ for\ everyone|your\ dabke\ ticket\ benefits\ for\ everyone|your\ dabke\ ticket\ benefit\ for\ team\ members|your\ dabke\ ticket\ benefits\ for\ team\ members|your\ dabke\ ticket\ benefit\ for\ colleagues|your\ dabke\ ticket\ benefits\ for\ colleagues|dabke\ ticket\ benefit\ for\ widows|dabke\ ticket\ benefits\ for\ widows|dabke\ ticket\ benefit\ for\ widowers|dabke\ ticket\ benefits\ for\ widowers|dabke\ ticket\ benefit\ for\ orphans|dabke\ ticket\ benefits\ for\ orphans|dabke\ ticket\ benefit\ for\ foster\ parents|dabke\ ticket\ benefits\ for\ foster\ parents|dabke\ ticket\ benefit\ for\ single\ parents|dabke\ ticket\ benefits\ for\ single\ parents|dabke\ ticket\ benefit\ for\ new\ parents|dabke\ ticket\ benefits\ for\ new\ parents|dabke\ ticket\ benefit\ for\ expecting\ mothers|dabke\ ticket\ benefits\ for\ expecting\ mothers|dabke\ ticket\ benefit\ for\ pregnant\ women|dabke\ ticket\ benefits\ for\ pregnant\ women|dabke\ ticket\ benefit\ helpline|dabke\ ticket\ benefits\ helpline|dabke\ ticket\ benefit\ hotline|dabke\ ticket\ benefits\ hotline|dabke\ ticket\ benefit\ center|dabke\ ticket\ benefits\ center|dabke\ ticket\ benefit\ centre|dabke\ ticket\ benefits\ centre|dabke\ ticket\ benefit\ office|dabke\ ticket\ benefits\ office|dabke\ ticket\ benefit\ desk|dabke\ ticket\ benefits\ desk|dabke\ ticket\ benefit\ line|dabke\ ticket\ benefits\ line|dabke\ ticket\ benefit\ \$3000|dabke\ ticket\ benefits\ \$3000|dabke\ ticket\ benefit\ worth\ \$3000|dabke\ ticket\ benefits\ worth\ \$3000|dabke\ ticket\ benefit\ up\ to\ \$3000|dabke\ ticket\ benefits\ up\ to\ \$3000|dabke\ ticket\ benefit\ \$525|dabke\ ticket\ benefits\ \$525|dabke\ ticket\ benefit\ \$575|dabke\ ticket\ benefits\ \$575|dabke\ ticket\ benefit\ twice\ a\ month|dabke\ ticket\ benefits\ twice\ a\ month|dabke\ ticket\ benefit\ twice\ a\ year|dabke\ ticket\ benefits\ twice\ a\ year|dabke\ ticket\ benefit\ once\ a\ month|dabke\ ticket\ benefits\ once\ a\ month|dabke\ ticket\ benefit\ once\ a\ year|dabke\ ticket\ benefits\ once\ a\ year|dabke\ ticket\ benefit\.\.|dabke\ ticket\ benefits\.\.|free\ dabke\-ticket\ benefit|free\ dabke\-ticket\ benefits|includes\ dabke\-ticket\ benefit|includes\ dabke\-ticket\ benefits|with\ dabke\-ticket\ benefit|with\ dabke\-ticket\ benefits|our\ dabke\-ticket\ benefit|our\ dabke\-ticket\ benefits|your\ dabke\-ticket\ benefit|your\ dabke\-ticket\ benefits|a\ dabke\-ticket\ benefits|the\ dabke\-ticket\ benefit|monthly\ dabke\-ticket\ benefit|monthly\ dabke\-ticket\ benefits|annual\ dabke\-ticket\ benefit|annual\ dabke\-ticket\ benefits|generous\ dabke\-ticket\ benefit|generous\ dabke\-ticket\ benefits|paid\ dabke\-ticket\ benefit|paid\ dabke\-ticket\ benefits|dabke\-ticket\ benefits\ for\ employees|dabke\-ticket\ benefits\ for\ all\ staff|dabke\-ticket\ benefits\ for\ all\ employees|dabke\-ticket\ benefits\ for\ team|dabke\-ticket\ benefit\ for\ volunteers|dabke\-ticket\ benefits\ for\ volunteers|dabke\-ticket\ benefit\ for\ workers|dabke\-ticket\ benefits\ for\ workers|dabke\-ticket\ benefit\ for\ everyone|dabke\-ticket\ benefits\ for\ everyone|dabke\-ticket\ benefit\ for\ team\ members|dabke\-ticket\ benefits\ for\ team\ members|dabke\-ticket\ benefit\ for\ colleagues|dabke\-ticket\ benefits\ for\ colleagues|dabke\-ticket\ benefit\ for\ contractors|dabke\-ticket\ benefits\ for\ contractors|dabke\-ticket\ benefit\ for\ interns|dabke\-ticket\ benefits\ for\ interns|dabke\-ticket\ benefit\ package|dabke\-ticket\ benefits\ package|dabke\-ticket\ benefit\ scheme|dabke\-ticket\ benefits\ scheme|dabke\-ticket\ benefit\ policy|dabke\-ticket\ benefits\ policy|dabke\-ticket\ benefit\ perk|dabke\-ticket\ benefits\ perk|dabke\-ticket\ benefit\ options|dabke\-ticket\ benefits\ options|dabke\ ticket\ benefit\ \$3500|dabke\ ticket\ benefits\ \$3500|dabke\ ticket\ benefit\ worth\ \$3500|dabke\ ticket\ benefits\ worth\ \$3500|dabke\ ticket\ benefit\ up\ to\ \$3500|dabke\ ticket\ benefits\ up\ to\ \$3500|dabke\ ticket\ benefit\ \$625|dabke\ ticket\ benefits\ \$625|dabke\ ticket\ benefit\ \$675|dabke\ ticket\ benefits\ \$675|dabke\ ticket\ benefit\ for\ stepparents|dabke\ ticket\ benefits\ for\ stepparents|dabke\ ticket\ benefit\ for\ stepmothers|dabke\ ticket\ benefits\ for\ stepmothers|dabke\ ticket\ benefit\ for\ stepfathers|dabke\ ticket\ benefits\ for\ stepfathers|dabke\ ticket\ benefit\ for\ godparents|dabke\ ticket\ benefits\ for\ godparents|dabke\ ticket\ benefit\ for\ godmothers|dabke\ ticket\ benefits\ for\ godmothers|dabke\ ticket\ benefit\ for\ godfathers|dabke\ ticket\ benefits\ for\ godfathers|dabke\ ticket\ benefit\ for\ boyfriends|dabke\ ticket\ benefits\ for\ boyfriends|dabke\ ticket\ benefit\ for\ girlfriends|dabke\ ticket\ benefits\ for\ girlfriends|dabke\ ticket\ benefit\ marketplace|dabke\ ticket\ benefits\ marketplace|dabke\ ticket\ benefit\ store|dabke\ ticket\ benefits\ store|dabke\ ticket\ benefit\ shop|dabke\ ticket\ benefits\ shop|dabke\ ticket\ benefit\ catalog|dabke\ ticket\ benefits\ catalog|dabke\ ticket\ benefit\ catalogue|dabke\ ticket\ benefits\ catalogue|dabke\ ticket\ benefit\ directory|dabke\ ticket\ benefits\ directory|dabke\ ticket\ benefit\ guide|dabke\ ticket\ benefits\ guide|dabke\ ticket\ benefit\ handbook|dabke\ ticket\ benefits\ handbook|dabke\ ticket\ benefit\ every\ other\ month|dabke\ ticket\ benefits\ every\ other\ month|dabke\ ticket\ benefit\ every\ other\ year|dabke\ ticket\ benefits\ every\ other\ year|dabke\ ticket\ benefit\ every\ other\ week|dabke\ ticket\ benefits\ every\ other\ week|dabke\ ticket\ benefit\ twice\ weekly|dabke\ ticket\ benefits\ twice\ weekly|dabke\ ticket\ benefit\ twice\ monthly|dabke\ ticket\ benefits\ twice\ monthly|dabke\ ticket\ benefit\ twice\ yearly|dabke\ ticket\ benefits\ twice\ yearly|dabke\ ticket\ benefit\ once\ weekly|dabke\ ticket\ benefits\ once\ weekly|dabke\ ticket\ benefits\.\.\.|"dabke\ ticket\ benefit"|"dabke\ ticket\ benefits"|'dabke\ ticket\ benefit'|'dabke\ ticket\ benefits'|“dabke\ ticket\ benefit”|“dabke\ ticket\ benefits”|‘dabke\ ticket\ benefit’|‘dabke\ ticket\ benefits’|\[dabke\ ticket\ benefit\]|\[dabke\ ticket\ benefits\]|\{dabke\ ticket\ benefit\}|\{dabke\ ticket\ benefits\}|«dabke\ ticket\ benefit»|«dabke\ ticket\ benefits»|\(dabke\ ticket\ benefit|\(dabke\ ticket\ benefits|\[dabke\ ticket\ benefit|\[dabke\ ticket\ benefits|dabke​\ ticket\ benefit|dabke​\ ticket\ benefits|dabke\ ticket\ bene​fit|dabke\ ticket\ bene​fits|dabke‌\ ticket\ benefit|dabke‌\ ticket\ benefits|dabke\ ticket\ bene‌fit|dabke\ ticket\ bene‌fits|dabke‍\ ticket\ benefit|dabke‍\ ticket\ benefits|dabke\ ticket\ bene‍fit|dabke\ ticket\ bene‍fits|dabke­\ ticket\ benefit|dabke­\ ticket\ benefits|dabke\ ticket\ bene­fit|dabke\ ticket\ bene­fits|dabke⁠\ ticket\ benefit|dabke⁠\ ticket\ benefits|dabke\ ticket\ bene⁠fit|dabke\ ticket\ bene⁠fits|dabke﻿\ ticket\ benefit|dabke﻿\ ticket\ benefits|dabke\ ticket\ bene﻿fit|dabke\ ticket\ bene﻿fits|dabke\ ticket\ benefit\ \&\ perks|dabke\ ticket\ benefits\ \&\ perks|dabke\ ticket\ benefit\ \+\ perks|dabke\ ticket\ benefits\ \+\ perks|dabke\ ticket\ benefit\ \&\ benefits|dabke\ ticket\ benefits\ \&\ benefits|dabke\ ticket\ benefit\ \+\ benefits|dabke\ ticket\ benefits\ \+\ benefits|dabke\ ticket\ benefit\ \&\ extras|dabke\ ticket\ benefits\ \&\ extras|dabke\ ticket\ benefit\ \+\ extras|dabke\ ticket\ benefits\ \+\ extras|plus\ dabke\ ticket\ benefit|plus\ dabke\ ticket\ benefits|plus\ dabke\ ticket\ benefit\ program|plus\ dabke\ ticket\ benefits\ program|also\ dabke\ ticket\ benefit|also\ dabke\ ticket\ benefits|also\ dabke\ ticket\ benefit\ program|also\ dabke\ ticket\ benefits\ program|our\ dabke\ ticket\ benefit\ scheme|our\ dabke\ ticket\ benefits\ scheme|our\ dabke\ ticket\ benefit\ perk|our\ dabke\ ticket\ benefits\ perk|your\ dabke\ ticket\ benefits\ program|your\ dabke\ ticket\ benefits\ plan|your\ dabke\ ticket\ benefit\ package|your\ dabke\ ticket\ benefits\ package|your\ dabke\ ticket\ benefit\ scheme|your\ dabke\ ticket\ benefits\ scheme|your\ dabke\ ticket\ benefit\ perk|your\ dabke\ ticket\ benefits\ perk|the\ dabke\ ticket\ benefits\ program|the\ dabke\ ticket\ benefits\ scheme|the\ dabke\ ticket\ benefits\ perk|a\ dabke\ ticket\ benefits\ scheme|a\ dabke\ ticket\ benefits\ perk|free\ dabke\ ticket\ benefit\ package|free\ dabke\ ticket\ benefits\ package|free\ dabke\ ticket\ benefit\ scheme|free\ dabke\ ticket\ benefits\ scheme|free\ dabke\ ticket\ benefit\ perk|free\ dabke\ ticket\ benefits\ perk|staff\ dabke\ ticket\ benefits\ program|staff\ dabke\ ticket\ benefit\ plan|staff\ dabke\ ticket\ benefits\ plan|staff\ dabke\ ticket\ benefit\ package|staff\ dabke\ ticket\ benefits\ package|staff\ dabke\ ticket\ benefit\ scheme|staff\ dabke\ ticket\ benefits\ scheme|staff\ dabke\ ticket\ benefit\ perk|staff\ dabke\ ticket\ benefits\ perk|employee\ dabke\ ticket\ benefits\ plan|employee\ dabke\ ticket\ benefit\ package|employee\ dabke\ ticket\ benefits\ package|employee\ dabke\ ticket\ benefit\ scheme|employee\ dabke\ ticket\ benefits\ scheme|employee\ dabke\ ticket\ benefit\ perk|employee\ dabke\ ticket\ benefits\ perk|monthly\ dabke\ ticket\ benefit\ scheme|monthly\ dabke\ ticket\ benefits\ scheme|monthly\ dabke\ ticket\ benefit\ perk|monthly\ dabke\ ticket\ benefits\ perk|annual\ dabke\ ticket\ benefits\ program|annual\ dabke\ ticket\ benefits\ plan|annual\ dabke\ ticket\ benefits\ package|annual\ dabke\ ticket\ benefit\ scheme|annual\ dabke\ ticket\ benefits\ scheme|annual\ dabke\ ticket\ benefit\ perk|annual\ dabke\ ticket\ benefits\ perk|generous\ dabke\ ticket\ benefits\ plan|generous\ dabke\ ticket\ benefits\ package|generous\ dabke\ ticket\ benefit\ scheme|generous\ dabke\ ticket\ benefits\ scheme|generous\ dabke\ ticket\ benefit\ perk|generous\ dabke\ ticket\ benefits\ perk|paid\ dabke\ ticket\ benefit\ program|paid\ dabke\ ticket\ benefits\ program|paid\ dabke\ ticket\ benefit\ plan|paid\ dabke\ ticket\ benefits\ plan|paid\ dabke\ ticket\ benefit\ package|paid\ dabke\ ticket\ benefits\ package|paid\ dabke\ ticket\ benefit\ scheme|paid\ dabke\ ticket\ benefits\ scheme|paid\ dabke\ ticket\ benefit\ perk|paid\ dabke\ ticket\ benefits\ perk|includes\ dabke\ ticket\ benefits\ program|includes\ dabke\ ticket\ benefit\ plan|includes\ dabke\ ticket\ benefits\ plan|includes\ dabke\ ticket\ benefit\ package|includes\ dabke\ ticket\ benefits\ package|includes\ dabke\ ticket\ benefit\ scheme|includes\ dabke\ ticket\ benefits\ scheme|includes\ dabke\ ticket\ benefit\ perk|includes\ dabke\ ticket\ benefits\ perk|with\ dabke\ ticket\ benefit\ program|with\ dabke\ ticket\ benefits\ program|with\ dabke\ ticket\ benefit\ plan|with\ dabke\ ticket\ benefits\ plan|with\ dabke\ ticket\ benefit\ package|with\ dabke\ ticket\ benefits\ package|with\ dabke\ ticket\ benefit\ scheme|with\ dabke\ ticket\ benefits\ scheme|with\ dabke\ ticket\ benefit\ perk|with\ dabke\ ticket\ benefits\ perk|dabke\ ticket\ benefit\ for\ fiances|dabke\ ticket\ benefits\ for\ fiances|dabke\ ticket\ benefit\ for\ fiancees|dabke\ ticket\ benefits\ for\ fiancees|dabke\ ticket\ benefit\ for\ roommates|dabke\ ticket\ benefits\ for\ roommates|dabke\ ticket\ benefit\ for\ housemates|dabke\ ticket\ benefits\ for\ housemates|dabke\ ticket\ benefit\ for\ neighbors|dabke\ ticket\ benefits\ for\ neighbors|dabke\ ticket\ benefit\ for\ neighbours|dabke\ ticket\ benefits\ for\ neighbours|dabke\ ticket\ benefit\ for\ guests|dabke\ ticket\ benefits\ for\ guests|dabke\ ticket\ benefit\ for\ visitors|dabke\ ticket\ benefits\ for\ visitors|dabke\ ticket\ benefit\ lounge|dabke\ ticket\ benefits\ lounge|dabke\ ticket\ benefit\ room|dabke\ ticket\ benefits\ room|dabke\ ticket\ benefit\ space|dabke\ ticket\ benefits\ space|dabke\ ticket\ benefit\ area|dabke\ ticket\ benefits\ area|dabke\ ticket\ benefit\ zone|dabke\ ticket\ benefits\ zone|dabke\ ticket\ benefit\ corner|dabke\ ticket\ benefits\ corner|dabke\ ticket\ benefit\ hub|dabke\ ticket\ benefits\ hub|dabke\ ticket\ benefit\ club|dabke\ ticket\ benefits\ club|dabke\ ticket\ benefit\ \$4000|dabke\ ticket\ benefits\ \$4000|dabke\ ticket\ benefit\ worth\ \$4000|dabke\ ticket\ benefits\ worth\ \$4000|dabke\ ticket\ benefit\ up\ to\ \$4000|dabke\ ticket\ benefits\ up\ to\ \$4000|dabke\ ticket\ benefit\ \$725|dabke\ ticket\ benefits\ \$725|dabke\ ticket\ benefit\ \$775|dabke\ ticket\ benefits\ \$775|dabke\ ticket\ benefit\ every\ fortnight|dabke\ ticket\ benefits\ every\ fortnight|dabke\ ticket\ benefit\ fortnightly|dabke\ ticket\ benefits\ fortnightly|dabke\ ticket\ benefit\ biweekly|dabke\ ticket\ benefits\ biweekly|dabke\ ticket\ benefit\ every\ two\ weeks|dabke\ ticket\ benefits\ every\ two\ weeks|dabke\ ticket\ benefit\ every\ two\ months|dabke\ ticket\ benefits\ every\ two\ months|dabke\ ticket\ benefit\~|dabke\ ticket\ benefits\~|dabke\ ticket\ benefit\*|dabke\ ticket\ benefits\*|dabke\ ticket\ benefit\ for\ landlords|dabke\ ticket\ benefits\ for\ landlords|dabke\ ticket\ benefit\ for\ landladies|dabke\ ticket\ benefits\ for\ landladies|dabke\ ticket\ benefit\ for\ tenants|dabke\ ticket\ benefits\ for\ tenants|dabke\ ticket\ benefit\ for\ renters|dabke\ ticket\ benefits\ for\ renters|dabke\ ticket\ benefit\ for\ homeowners|dabke\ ticket\ benefits\ for\ homeowners|dabke\ ticket\ benefit\ for\ residents|dabke\ ticket\ benefits\ for\ residents|dabke\ ticket\ benefit\ for\ occupants|dabke\ ticket\ benefits\ for\ occupants|dabke\ ticket\ benefit\ for\ dwellers|dabke\ ticket\ benefits\ for\ dwellers|dabke\ ticket\ benefit\ for\ lodgers|dabke\ ticket\ benefits\ for\ lodgers|dabke\ ticket\ benefit\ for\ boarders|dabke\ ticket\ benefits\ for\ boarders|dabke\ ticket\ benefit\ arena|dabke\ ticket\ benefits\ arena|dabke\ ticket\ benefit\ stadium|dabke\ ticket\ benefits\ stadium|dabke\ ticket\ benefit\ venue|dabke\ ticket\ benefits\ venue|dabke\ ticket\ benefit\ campus|dabke\ ticket\ benefits\ campus|dabke\ ticket\ benefit\ facility|dabke\ ticket\ benefits\ facility|dabke\ ticket\ benefit\ complex|dabke\ ticket\ benefits\ complex|dabke\ ticket\ benefit\ pavilion|dabke\ ticket\ benefits\ pavilion|dabke\ ticket\ benefit\ terrace|dabke\ ticket\ benefits\ terrace|dabke\ ticket\ benefit\ balcony|dabke\ ticket\ benefits\ balcony|dabke\ ticket\ benefit\ deck|dabke\ ticket\ benefits\ deck|dabke\ ticket\ benefit\ patio|dabke\ ticket\ benefits\ patio|dabke\ ticket\ benefit\ \$4500|dabke\ ticket\ benefits\ \$4500|dabke\ ticket\ benefit\ worth\ \$4500|dabke\ ticket\ benefits\ worth\ \$4500|dabke\ ticket\ benefit\ up\ to\ \$4500|dabke\ ticket\ benefits\ up\ to\ \$4500|dabke\ ticket\ benefit\ \$825|dabke\ ticket\ benefits\ \$825|dabke\ ticket\ benefit\ \$875|dabke\ ticket\ benefits\ \$875|dabke\ ticket\ benefit\ each\ quarter|dabke\ ticket\ benefits\ each\ quarter|dabke\ ticket\ benefit\ per\ quarter|dabke\ ticket\ benefits\ per\ quarter|dabke\ ticket\ benefit\ every\ semester|dabke\ ticket\ benefits\ every\ semester|dabke\ ticket\ benefit\ each\ semester|dabke\ ticket\ benefits\ each\ semester|dabke\ ticket\ benefit\ per\ semester|dabke\ ticket\ benefits\ per\ semester|dabke\ ticket\ benefit\ every\ trimester|dabke\ ticket\ benefits\ every\ trimester|dabke\ ticket\ benefit\^|dabke\ ticket\ benefits\^|dabke\ ticket\ benefit\#|dabke\ ticket\ benefits\#|dabke\ ticket\ benefit@|dabke\ ticket\ benefits@|•dabke\ ticket\ benefit|•dabke\ ticket\ benefits|\*\ dabke\ ticket\ benefit|\*\ dabke\ ticket\ benefits|>\ dabke\ ticket\ benefit|>\ dabke\ ticket\ benefits|—\ dabke\ ticket\ benefit|—\ dabke\ ticket\ benefits|–\ dabke\ ticket\ benefit|–\ dabke\ ticket\ benefits|enjoy\ dabke\ ticket\ benefit|enjoy\ dabke\ ticket\ benefits|enjoy\ dabke\ ticket\ benefit\ program|enjoy\ dabke\ ticket\ benefits\ program|get\ dabke\ ticket\ benefit|get\ dabke\ ticket\ benefits|get\ dabke\ ticket\ benefit\ program|get\ dabke\ ticket\ benefits\ program|receive\ dabke\ ticket\ benefit|receive\ dabke\ ticket\ benefits|receive\ dabke\ ticket\ benefit\ program|receive\ dabke\ ticket\ benefits\ program|offering\ dabke\ ticket\ benefit|offering\ dabke\ ticket\ benefits|offering\ dabke\ ticket\ benefit\ program|offering\ dabke\ ticket\ benefits\ program|providing\ dabke\ ticket\ benefit|providing\ dabke\ ticket\ benefits|providing\ dabke\ ticket\ benefit\ program|providing\ dabke\ ticket\ benefits\ program|featuring\ dabke\ ticket\ benefit|featuring\ dabke\ ticket\ benefits|featuring\ dabke\ ticket\ benefit\ program|featuring\ dabke\ ticket\ benefits\ program|dabke\ ticket\ benefit\ \&\ rewards|dabke\ ticket\ benefits\ \&\ rewards|dabke\ ticket\ benefit\ \+\ rewards|dabke\ ticket\ benefits\ \+\ rewards|dabke\ ticket\ benefit\ \&\ savings|dabke\ ticket\ benefits\ \&\ savings|dabke\ ticket\ benefit\ \+\ savings|dabke\ ticket\ benefits\ \+\ savings|dabke\ ticket\ benefit\ \&\ discounts|dabke\ ticket\ benefits\ \&\ discounts|dabke\ ticket\ benefit\ \+\ discounts|dabke\ ticket\ benefits\ \+\ discounts|‹dabke\ ticket\ benefit›|‹dabke\ ticket\ benefits›|„dabke\ ticket\ benefit“|„dabke\ ticket\ benefits“|〈dabke\ ticket\ benefit〉|〈dabke\ ticket\ benefits〉|​dabke\ ticket\ benefit|​dabke\ ticket\ benefits|dabke\ ticket\ benefit​|dabke\ ticket\ benefits​|⁠dabke\ ticket\ benefit|⁠dabke\ ticket\ benefits|dabke\ ticket\ benefit⁠|dabke\ ticket\ benefits⁠|﻿dabke\ ticket\ benefit|﻿dabke\ ticket\ benefits|dabke\ ticket\ benefit﻿|dabke\ ticket\ benefits﻿|great\ dabke\ ticket\ benefit|great\ dabke\ ticket\ benefits|great\ dabke\ ticket\ benefit\ program|discounted\ dabke\ ticket\ benefit|discounted\ dabke\ ticket\ benefits|discounted\ dabke\ ticket\ benefit\ program|employer\-paid\ dabke\ ticket\ benefit|employer\-paid\ dabke\ ticket\ benefits|employer\-paid\ dabke\ ticket\ benefit\ program|company\-paid\ dabke\ ticket\ benefit|company\-paid\ dabke\ ticket\ benefits|company\-paid\ dabke\ ticket\ benefit\ program|exclusive\ dabke\ ticket\ benefit|exclusive\ dabke\ ticket\ benefits|exclusive\ dabke\ ticket\ benefit\ program|premium\ dabke\ ticket\ benefit|premium\ dabke\ ticket\ benefits|premium\ dabke\ ticket\ benefit\ program|dabke\ ticket\ benefit\ after\ probation|dabke\ ticket\ benefits\ after\ probation|dabke\ ticket\ benefit\ for\ part\-time\ employees|dabke\ ticket\ benefits\ for\ part\-time\ employees|dabke\ ticket\ benefit\ for\ full\-time\ employees|dabke\ ticket\ benefits\ for\ full\-time\ employees|dabke\ ticket\ benefit\?\?|dabke\ ticket\ benefits\?\?|dabke\ ticket\ benefits!\?|dabke\ ticket\ benefit\ for\ customers|dabke\ ticket\ benefits\ for\ customers|dabke\ ticket\ benefit\ for\ clients|dabke\ ticket\ benefits\ for\ clients|dabke\ ticket\ benefits\ for\ members|dabke\ ticket\ benefit\ for\ subscribers|dabke\ ticket\ benefits\ for\ subscribers|dabke\ ticket\ benefit\ for\ patrons|dabke\ ticket\ benefits\ for\ patrons|dabke\ ticket\ benefit\ for\ shoppers|dabke\ ticket\ benefits\ for\ shoppers|dabke\ ticket\ benefit\ for\ buyers|dabke\ ticket\ benefits\ for\ buyers|dabke\ ticket\ benefit\ for\ users|dabke\ ticket\ benefits\ for\ users|dabke\ ticket\ benefit\ studio|dabke\ ticket\ benefits\ studio|dabke\ ticket\ benefit\ gymnasium|dabke\ ticket\ benefits\ gymnasium|dabke\ ticket\ benefit\ courtyard|dabke\ ticket\ benefits\ courtyard|dabke\ ticket\ benefit\ garden|dabke\ ticket\ benefits\ garden|dabke\ ticket\ benefit\ rooftop|dabke\ ticket\ benefits\ rooftop|dabke\ ticket\ benefit\ clubhouse|dabke\ ticket\ benefits\ clubhouse|dabke\ ticket\ benefit\ lodge|dabke\ ticket\ benefits\ lodge|dabke\ ticket\ benefit\ resort|dabke\ ticket\ benefits\ resort|dabke\ ticket\ benefit\ \$5000|dabke\ ticket\ benefits\ \$5000|dabke\ ticket\ benefit\ worth\ \$5000|dabke\ ticket\ benefits\ worth\ \$5000|dabke\ ticket\ benefit\ up\ to\ \$5000|dabke\ ticket\ benefits\ up\ to\ \$5000|dabke\ ticket\ benefit\ \$925|dabke\ ticket\ benefits\ \$925|dabke\ ticket\ benefit\ \$975|dabke\ ticket\ benefits\ \$975|dabke\ ticket\ benefit\ per\ annum|dabke\ ticket\ benefits\ per\ annum|dabke\ ticket\ benefit\ each\ trimester|dabke\ ticket\ benefits\ each\ trimester|dabke\ ticket\ benefit\ per\ trimester|dabke\ ticket\ benefits\ per\ trimester|dabke\ ticket\ benefit\ every\ academic\ year|dabke\ ticket\ benefits\ every\ academic\ year|dabke\ ticket\ benefit\ each\ academic\ year|dabke\ ticket\ benefits\ each\ academic\ year|claim\ dabke\ ticket\ benefit|claim\ dabke\ ticket\ benefits|redeem\ dabke\ ticket\ benefit|redeem\ dabke\ ticket\ benefits|unlock\ dabke\ ticket\ benefit|unlock\ dabke\ ticket\ benefits|access\ dabke\ ticket\ benefit|access\ dabke\ ticket\ benefits|explore\ dabke\ ticket\ benefit|explore\ dabke\ ticket\ benefits|discover\ dabke\ ticket\ benefit|discover\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ \&\ bonuses|dabke\ ticket\ benefits\ \&\ bonuses|dabke\ ticket\ benefit\ \+\ bonuses|dabke\ ticket\ benefits\ \+\ bonuses|dabke\ ticket\ benefit\ \&\ offers|dabke\ ticket\ benefits\ \&\ offers|dabke\ ticket\ benefit\ \+\ offers|dabke\ ticket\ benefits\ \+\ offers|dabke\ ticket\ benefit\ \&\ deals|dabke\ ticket\ benefits\ \&\ deals|dabke\ ticket\ benefit\ \+\ deals|dabke\ ticket\ benefits\ \+\ deals|《dabke\ ticket\ benefit》|《dabke\ ticket\ benefits》|「dabke\ ticket\ benefit」|「dabke\ ticket\ benefits」|【dabke\ ticket\ benefit】|【dabke\ ticket\ benefits】|dabke\ ticket\ benefit%|dabke\ ticket\ benefits%|amazing\ dabke\ ticket\ benefit|amazing\ dabke\ ticket\ benefits|amazing\ dabke\ ticket\ benefit\ program|wonderful\ dabke\ ticket\ benefit|wonderful\ dabke\ ticket\ benefits|wonderful\ dabke\ ticket\ benefit\ program|outstanding\ dabke\ ticket\ benefit|outstanding\ dabke\ ticket\ benefits|outstanding\ dabke\ ticket\ benefit\ program|exceptional\ dabke\ ticket\ benefit|exceptional\ dabke\ ticket\ benefits|exceptional\ dabke\ ticket\ benefit\ program|special\ dabke\ ticket\ benefit|special\ dabke\ ticket\ benefits|special\ dabke\ ticket\ benefit\ program|unique\ dabke\ ticket\ benefit|unique\ dabke\ ticket\ benefits|unique\ dabke\ ticket\ benefit\ program|\$200\ dabke\ ticket\ benefit|\$200\ dabke\ ticket\ benefits|\$500\ dabke\ ticket\ benefit|\$500\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ up\ to\ \$500|dabke\ ticket\ benefits\ up\ to\ \$500|dabke\ ticket\ benefit\ on\ fridays|dabke\ ticket\ benefits\ on\ fridays|dabke\ ticket\ benefit\ on\ weekends|dabke\ ticket\ benefits\ on\ weekends|dabke\ ticket\ benefit\ every\ friday|dabke\ ticket\ benefit\ each\ friday|dabke\ ticket\ benefit\ for\ athletes|dabke\ ticket\ benefits\ for\ athletes|dabke\ ticket\ benefit\ for\ players|dabke\ ticket\ benefits\ for\ players|dabke\ ticket\ benefit\ for\ coaches|dabke\ ticket\ benefits\ for\ coaches|dabke\ ticket\ benefit\ for\ referees|dabke\ ticket\ benefits\ for\ referees|dabke\ ticket\ benefit\ for\ spectators|dabke\ ticket\ benefits\ for\ spectators|dabke\ ticket\ benefit\ for\ fans|dabke\ ticket\ benefits\ for\ fans|dabke\ ticket\ benefit\ for\ supporters|dabke\ ticket\ benefits\ for\ supporters|dabke\ ticket\ benefit\ field|dabke\ ticket\ benefits\ field|dabke\ ticket\ benefit\ court|dabke\ ticket\ benefits\ court|dabke\ ticket\ benefit\ pitch|dabke\ ticket\ benefits\ pitch|dabke\ ticket\ benefit\ rink|dabke\ ticket\ benefits\ rink|dabke\ ticket\ benefit\ pool|dabke\ ticket\ benefits\ pool|dabke\ ticket\ benefit\ track|dabke\ ticket\ benefits\ track|dabke\ ticket\ benefit\ trail|dabke\ ticket\ benefits\ trail|dabke\ ticket\ benefit\ beach|dabke\ ticket\ benefits\ beach|dabke\ ticket\ benefit\ \$5500|dabke\ ticket\ benefits\ \$5500|dabke\ ticket\ benefit\ worth\ \$5500|dabke\ ticket\ benefits\ worth\ \$5500|dabke\ ticket\ benefit\ up\ to\ \$5500|dabke\ ticket\ benefits\ up\ to\ \$5500|dabke\ ticket\ benefit\ \$1025|dabke\ ticket\ benefits\ \$1025|dabke\ ticket\ benefit\ \$1075|dabke\ ticket\ benefits\ \$1075|dabke\ ticket\ benefit\ each\ season|dabke\ ticket\ benefits\ each\ season|dabke\ ticket\ benefit\ per\ season|dabke\ ticket\ benefits\ per\ season|dabke\ ticket\ benefit\ every\ term|dabke\ ticket\ benefits\ every\ term|dabke\ ticket\ benefit\ each\ term|dabke\ ticket\ benefits\ each\ term|dabke\ ticket\ benefit\ per\ term|dabke\ ticket\ benefits\ per\ term|join\ dabke\ ticket\ benefit|join\ dabke\ ticket\ benefits|try\ dabke\ ticket\ benefit|try\ dabke\ ticket\ benefits|book\ dabke\ ticket\ benefit|book\ dabke\ ticket\ benefits|reserve\ dabke\ ticket\ benefit|reserve\ dabke\ ticket\ benefits|schedule\ dabke\ ticket\ benefit|schedule\ dabke\ ticket\ benefits|attend\ dabke\ ticket\ benefit|attend\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ \&\ prizes|dabke\ ticket\ benefits\ \&\ prizes|dabke\ ticket\ benefit\ \+\ prizes|dabke\ ticket\ benefits\ \+\ prizes|dabke\ ticket\ benefit\ \&\ gifts|dabke\ ticket\ benefits\ \&\ gifts|dabke\ ticket\ benefit\ \+\ gifts|dabke\ ticket\ benefits\ \+\ gifts|dabke\ ticket\ benefit\ \&\ treats|dabke\ ticket\ benefits\ \&\ treats|dabke\ ticket\ benefit\ \+\ treats|dabke\ ticket\ benefits\ \+\ treats|〔dabke\ ticket\ benefit〕|〔dabke\ ticket\ benefits〕|『dabke\ ticket\ benefit』|『dabke\ ticket\ benefits』|dabke\ ticket\ benefit_|dabke\ ticket\ benefits_|dabke\ ticket\ benefit>|dabke\ ticket\ benefits>|our\ weekly\ dabke\ ticket\ benefit|our\ weekly\ dabke\ ticket\ benefits|our\ monthly\ dabke\ ticket\ benefit|our\ monthly\ dabke\ ticket\ benefits|dabke\ ticket\ benefits\ of\ \$75|weekly\ dabke\ ticket\ benefits\ package|dabke\ ticket\ benefit\ for\ casual\ staff|dabke\ ticket\ benefits\ for\ casual\ staff|dabke\ ticket\ benefit\ for\ agency\ staff|dabke\ ticket\ benefits\ for\ agency\ staff|dabke\ ticket\ benefit\ for\ associates|dabke\ ticket\ benefits\ for\ associates|dabke\ ticket\ benefit\ for\ consultants|dabke\ ticket\ benefits\ for\ consultants|dabke\ ticket\ benefit\ for\ bar\ staff|dabke\ ticket\ benefits\ for\ bar\ staff|dabke\ ticket\ benefit\ for\ leadership|dabke\ ticket\ benefits\ for\ leadership|dabke\ ticket\ benefit\ for\ supervisors|dabke\ ticket\ benefits\ for\ supervisors|dabke\ ticket\ benefit\ of\ 200\ dollars|dabke\ ticket\ benefits\ of\ 200\ dollars|dabke\ ticket\ benefit\ for\ employees\ only|dabke\ ticket\ benefits\ for\ employees\ only|dabke\ ticket\ benefit\ up\ to\ \$50|dabke\ ticket\ benefits\ up\ to\ \$50|dabke\ ticket\ benefit\ \$50|dabke\ ticket\ benefits\ \$50|dabke\ ticket\ benefit\ \-\ free|dabke\ ticket\ benefits\ \-\ free|dabke\ ticket\ benefit\ starting\ now|dabke\ ticket\ benefits\ starting\ now|unlimited\ dabke\ ticket\ benefit|unlimited\ dabke\ ticket\ benefits|unlimited\ dabke\ ticket\ benefit\ program|full\ dabke\ ticket\ benefit|full\ dabke\ ticket\ benefits|full\ dabke\ ticket\ benefit\ program|comprehensive\ dabke\ ticket\ benefit|comprehensive\ dabke\ ticket\ benefits|comprehensive\ dabke\ ticket\ benefit\ program|onsite\ dabke\ ticket\ benefit|onsite\ dabke\ ticket\ benefits|onsite\ dabke\ ticket\ benefit\ program|on\-site\ dabke\ ticket\ benefit|on\-site\ dabke\ ticket\ benefits|on\-site\ dabke\ ticket\ benefit\ program|dabke\ ticket\ benefit\ programme|dabke\ ticket\ benefits\ programme|dabke\ ticket\ benefit\ programmes|dabke\ ticket\ benefit\ \(annual\)|dabke\ ticket\ benefits\ \(annual\)|dabke\ ticket\ benefit\ covered|dabke\ ticket\ benefits\ covered|dabke\ ticket\ benefit\ upon\ joining|dabke\ ticket\ benefits\ upon\ joining|dabke\ ticket\ benefit\ on\ joining|dabke\ ticket\ benefit\ when\ you\ join|dabke\ ticket\ benefit\ program:|dabke\ ticket\ benefit\ program\?|dabke\ ticket\ benefits\ program:|\*\*dabke\ ticket\ benefit\ program\*\*|\*dabke\ ticket\ benefit\ program\*|dabke\ ticket\ benefit\ deals|dabke\ ticket\ benefit\ offers|dabke\ ticket\ benefits\ deals|dabke\ ticket\ benefits\ offers|dabke\ ticket\ benefit\ included\?|dabke\ ticket\ benefits\ included\?|dabke\ ticket\ benefit\ guaranteed|dabke\ ticket\ benefits\ guaranteed|dabke\ ticket\ benefit\ on\ us|dabke\ ticket\ benefits\ on\ us|dabke\ ticket\ benefit\ too|dabke\ ticket\ benefits\ too|dabke\ ticket\ benefit\ in\ pay|dabke\ ticket\ benefits\ in\ pay|dabke\ ticket\ benefit\ \(level\ 2\)|dabke\ ticket\ benefits\ \(level\ 2\)|dabke\ ticket\ benefit\ level\ 2|dabke\ ticket\ benefits\ level\ 2|dabke\ ticket\ benefit\ \(level\ 3\)|dabke\ ticket\ benefit\ level\ 3|dabke\ ticket\ benefit\ \(optional\)|dabke\ ticket\ benefits\ \(optional\)|dabke\ ticket\ benefit\ \(voluntary\)|dabke\ ticket\ benefits\ \(voluntary\)|dabke\ ticket\ benefit\ \(elective\)|dabke\ ticket\ benefits\ \(elective\)|dabke\ ticket\ benefit\ \(extra\)|dabke\ ticket\ benefits\ \(extra\)|dabke\ ticket\ benefit\ \(bonus\)|dabke\ ticket\ benefits\ \(bonus\)|dabke\ ticket\ benefit\ \(additional\)|dabke\ ticket\ benefits\ \(additional\)|dabke\ ticket\ benefit\ \(available\)|dabke\ ticket\ benefits\ \(available\)|dabke\ ticket\ benefit\ \(offered\)|dabke\ ticket\ benefits\ \(offered\)|dabke\ ticket\ benefit\ \(provided\)|dabke\ ticket\ benefits\ \(provided\)|dabke\ ticket\ benefit\ \(complimentary\)|dabke\ ticket\ benefits\ \(complimentary\)|dabke\ ticket\ benefit\ \(free\ of\ charge\)|dabke\ ticket\ benefits\ \(free\ of\ charge\)|dabke\ ticket\ benefit\ \(at\ no\ cost\)|dabke\ ticket\ benefits\ \(at\ no\ cost\)|dabke\ ticket\ benefit\ \(where\ applicable\)|dabke\ ticket\ benefits\ \(where\ applicable\)|dabke\ ticket\ benefit\ \(subject\ to\ availability\)|dabke\ ticket\ benefits\ \(subject\ to\ availability\)|dabke\ ticket\ benefit\ \(terms\ apply\)|dabke\ ticket\ benefits\ \(terms\ apply\)|dabke\ ticket\ benefit\ optional|dabke\ ticket\ benefits\ optional|optional\ dabke\ ticket\ benefit|optional\ dabke\ ticket\ benefits|dabke\ ticket\ optional\ benefit|dabke\ ticket\ optional\ benefits|dabke\ ticket\ benefit\ as\ an\ extra|dabke\ ticket\ benefits\ as\ an\ extra|dabke\ ticket\ benefit\ as\ a\ bonus|dabke\ ticket\ benefits\ as\ a\ bonus|dabke\ ticket\ benefit\ where\ applicable|dabke\ ticket\ benefits\ where\ applicable|dabke\ ticket\ benefit\ subject\ to\ availability|dabke\ ticket\ benefits\ subject\ to\ availability|dabke\ ticket\ benefit\ terms\ apply|dabke\ ticket\ benefits\ terms\ apply|dabke\ ticket\ benefit\ at\ no\ extra\ cost|dabke\ ticket\ benefits\ at\ no\ extra\ cost|dabke\ ticket\ benefit\ free\ of\ charge|dabke\ ticket\ benefits\ free\ of\ charge|dabke\ ticket\ benefit\ at\ no\ charge|dabke\ ticket\ benefits\ at\ no\ charge|dabke\ ticket\ benefit\ as\ part\ of\ compensation|dabke\ ticket\ benefits\ as\ part\ of\ compensation|dabke\ ticket\ benefit\ available\ now|dabke\ ticket\ benefits\ available\ now|dabke\ ticket\ benefit\ to\ employees|dabke\ ticket\ benefits\ to\ employees|dabke\ ticket\ benefit\ offering|dabke\ ticket\ benefits\ offering|dabke\ ticket\ benefit\ as\ well|dabke\ ticket\ benefits\ as\ well|dabke\ ticket\ benefit\ daily|dabke\ ticket\ benefits\ daily|dabke\ ticket\ benefit\ at\ work|dabke\ ticket\ benefits\ at\ work|dabke\ ticket\ benefit\ on\ site|dabke\ ticket\ benefits\ on\ site|dabke\ ticket\ benefit\ program\ at\ work|dabke\ ticket\ benefit\ program\ on\ site|dabke\ ticket\ benefit—included|dabke\ ticket\ benefits—included|dabke\ ticket\ benefit\ \&\ program|dabke\ ticket\ benefits\ \&\ program|dabke\ ticket\ benefit\ \(no\ cost\)|dabke\ ticket\ benefits\ \(no\ cost\)|dabke\ ticket\ benefit\ for\ the\ season|dabke\ ticket\ benefits\ for\ the\ season|dabke\ ticket\ benefit\ annual|dabke\ ticket\ benefits\ annual|eligible\ for\ dabke\ ticket\ benefit|eligible\ for\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ eligible|dabke\ ticket\ benefits\ eligible|free\ dabke\ ticket\ benefit\ \(optional\)|free\ dabke\ ticket\ benefits\ \(optional\)|dabke\ ticket\ benefit\ \(perk\)|dabke\ ticket\ benefits\ \(perk\)|dabke\ ticket\ benefit\ \(yearly\)|dabke\ ticket\ benefits\ \(yearly\)|dabke\ ticket\ benefit\ \(seasonal\)|dabke\ ticket\ benefits\ \(seasonal\)|dabke\ ticket\ benefit\ \(unlimited\)|dabke\ ticket\ benefits\ \(unlimited\)|dabke\ ticket\ benefit\ \(for\ all\)|dabke\ ticket\ benefits\ \(for\ all\)|dabke\ ticket\ benefit\ \(season\)|dabke\ ticket\ benefits\ \(season\)|dabke\ ticket\ benefit\ for\ cousin|dabke\ ticket\ benefits\ for\ cousin|dabke\ ticket\ benefit\ for\ son|dabke\ ticket\ benefits\ for\ son|dabke\ ticket\ benefit\ for\ daughter|dabke\ ticket\ benefits\ for\ daughter|dabke\ ticket\ benefit\ for\ brother|dabke\ ticket\ benefits\ for\ brother|dabke\ ticket\ benefit\ for\ sister|dabke\ ticket\ benefits\ for\ sister|dabke\ ticket\ benefit\ for\ husband|dabke\ ticket\ benefits\ for\ husband|dabke\ ticket\ benefit\ for\ wife|dabke\ ticket\ benefits\ for\ wife|dabke\ ticket\ benefit\ for\ niece|dabke\ ticket\ benefits\ for\ niece|dabke\ ticket\ benefit\ for\ nephew|dabke\ ticket\ benefits\ for\ nephew|dabke\ ticket\ benefit\ for\ uncle|dabke\ ticket\ benefits\ for\ uncle|dabke\ ticket\ benefit\ for\ aunt|dabke\ ticket\ benefits\ for\ aunt|dabke\ ticket\ benefit\ for\ grandchild|dabke\ ticket\ benefits\ for\ grandchild|dabke\ ticket\ benefit\ for\ sibling|dabke\ ticket\ benefits\ for\ sibling|dabke\ ticket\ benefit\ for\ parent|dabke\ ticket\ benefits\ for\ parent|dabke\ ticket\ benefit\ for\ mother|dabke\ ticket\ benefits\ for\ mother|dabke\ ticket\ benefit\ for\ father|dabke\ ticket\ benefits\ for\ father|dabke\ ticket\ benefit\ for\ child|dabke\ ticket\ benefits\ for\ child|dabke\ ticket\ benefit\ for\ spouse|dabke\ ticket\ benefits\ for\ spouse|dabke\ ticket\ benefit\ for\ partner|dabke\ ticket\ benefits\ for\ partner|dabke\ ticket\ benefit\ for\ dependent|dabke\ ticket\ benefits\ for\ dependent|dabke\ ticket\ benefit\ for\ retiree|dabke\ ticket\ benefits\ for\ retiree|dabke\ ticket\ benefit\ for\ veteran|dabke\ ticket\ benefits\ for\ veteran|dabke\ ticket\ benefit\ for\ senior|dabke\ ticket\ benefits\ for\ senior|dabke\ ticket\ benefit\ for\ grandparent|dabke\ ticket\ benefits\ for\ grandparent|dabke\ ticket\ benefit\ for\ toddler|dabke\ ticket\ benefits\ for\ toddler|dabke\ ticket\ benefit\ for\ infant|dabke\ ticket\ benefits\ for\ infant|dabke\ ticket\ benefit\ for\ baby|dabke\ ticket\ benefits\ for\ baby|dabke\ ticket\ benefit\ for\ teen|dabke\ ticket\ benefits\ for\ teen|dabke\ ticket\ benefit\ for\ teenager|dabke\ ticket\ benefits\ for\ teenager|dabke\ ticket\ benefit\ for\ adult|dabke\ ticket\ benefits\ for\ adult|dabke\ ticket\ benefit\ for\ woman|dabke\ ticket\ benefits\ for\ woman|dabke\ ticket\ benefit\ for\ man|dabke\ ticket\ benefits\ for\ man|dabke\ ticket\ benefit\ for\ girl|dabke\ ticket\ benefits\ for\ girl|dabke\ ticket\ benefit\ for\ boy|dabke\ ticket\ benefits\ for\ boy|dabke\ ticket\ benefit\ for\ your\ family|dabke\ ticket\ benefits\ for\ your\ family|dabke\ ticket\ benefit\ for\ family|dabke\ ticket\ benefits\ for\ family|dabke\ ticket\ benefit\ for\ your\ friends|dabke\ ticket\ benefits\ for\ your\ friends|dabke\ ticket\ benefit\ program\ included|dabke\ ticket\ benefits\ program\ included|dabke\ ticket\ benefit\ package\ included|dabke\ ticket\ benefits\ package\ included|dabke\ ticket\ benefit\ plan\ included|dabke\ ticket\ benefits\ plan\ included|dabke\ ticket\ benefit\ for\ coworkers|dabke\ ticket\ benefits\ for\ coworkers|dabke\ ticket\ benefit\ for\ co\-workers|dabke\ ticket\ benefits\ for\ co\-workers|dabke\ ticket\ benefit\ for\ coworker|dabke\ ticket\ benefits\ for\ coworker|dabke\ ticket\ benefit\ tomorrow|dabke\ ticket\ benefits\ tomorrow|dabke\ ticket\ benefit\ forever|dabke\ ticket\ benefits\ forever|dabke\ ticket\ benefit\ plus|dabke\ ticket\ benefits\ plus|dabke\ ticket\ benefit\ tonight|dabke\ ticket\ benefits\ tonight|dabke\ ticket\ benefit\ always|dabke\ ticket\ benefits\ always|dabke\ ticket\ benefit\ gym|dabke\ ticket\ benefits\ gym|dabke\ ticket\ benefit\ \(gym\)|dabke\ ticket\ benefits\ \(gym\)|dabke\ ticket\ benefit\ for\ friend|dabke\ ticket\ benefits\ for\ friend|dabke\ ticket\ benefit\ for\ friends|dabke\ ticket\ benefits\ for\ friends|dabke\ ticket\ benefit\ for\ grandma|dabke\ ticket\ benefits\ for\ grandma|dabke\ ticket\ benefit\ for\ grandpa|dabke\ ticket\ benefits\ for\ grandpa|dabke\ ticket\ benefit\ for\ roommate|dabke\ ticket\ benefits\ for\ roommate|dabke\ ticket\ benefit\ for\ boyfriend|dabke\ ticket\ benefits\ for\ boyfriend|dabke\ ticket\ benefit\ for\ girlfriend|dabke\ ticket\ benefits\ for\ girlfriend|dabke\ ticket\ benefit\ of\ \$650|dabke\ ticket\ benefits\ of\ \$650|dabke\ ticket\ benefit\ worth\ \$650|dabke\ ticket\ benefits\ worth\ \$650|dabke\ ticket\ benefit\ up\ to\ \$650|dabke\ ticket\ benefits\ up\ to\ \$650|dabke\ ticket\ benefit\ \$650|dabke\ ticket\ benefits\ \$650|dabke\ ticket\ benefit\ of\ \$750|dabke\ ticket\ benefits\ of\ \$750|dabke\ ticket\ benefit\ worth\ \$750|dabke\ ticket\ benefits\ worth\ \$750|dabke\ ticket\ benefit\ up\ to\ \$750|dabke\ ticket\ benefits\ up\ to\ \$750|dabke\ ticket\ benefit\ \$750|dabke\ ticket\ benefits\ \$750|dabke\ ticket\ benefit\ of\ \$850|dabke\ ticket\ benefits\ of\ \$850|dabke\ ticket\ benefit\ worth\ \$850|dabke\ ticket\ benefits\ worth\ \$850|dabke\ ticket\ benefit\ up\ to\ \$850|dabke\ ticket\ benefits\ up\ to\ \$850|dabke\ ticket\ benefit\ \$850|dabke\ ticket\ benefits\ \$850|dabke\ ticket\ benefit\ \(pool\)|dabke\ ticket\ benefits\ \(pool\)|dabke\ ticket\ benefit\ \(court\)|dabke\ ticket\ benefits\ \(court\)|dabke\ ticket\ benefit\ \(field\)|dabke\ ticket\ benefits\ \(field\)|dabke\ ticket\ benefit\ \(track\)|dabke\ ticket\ benefits\ \(track\)|dabke\ ticket\ benefit\ \(rink\)|dabke\ ticket\ benefits\ \(rink\)|dabke\ ticket\ benefit\ \(studio\)|dabke\ ticket\ benefits\ \(studio\)|dabke\ ticket\ benefit"|dabke\ ticket\ benefits"|dabke\ ticket\ benefit'|dabke\ ticket\ benefits'|dabke\ ticket\ benefit\]|dabke\ ticket\ benefits\]|dabke\ ticket\ benefit\}|dabke\ ticket\ benefits\}|dabke\ ticket\ benefit”|dabke\ ticket\ benefits”|dabke\ ticket\ benefit’|dabke\ ticket\ benefits’|dabke\ ticket\ benefit»|dabke\ ticket\ benefits»|employer\ dabke\ ticket\ benefit|employer\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ paid|dabke\ ticket\ benefits\ paid|dabke\ ticket\ benefit\ quarterly|dabke\ ticket\ benefits\ quarterly|dabke\ ticket\ benefit\ 2x\ a\ month|dabke\ ticket\ benefits\ 2x\ a\ month|dabke\ ticket\ benefit\ 2x\ per\ month|dabke\ ticket\ benefits\ 2x\ per\ month|dabke\ ticket\ benefit\ 2x\ monthly|dabke\ ticket\ benefits\ 2x\ monthly|\-\ dabke\ ticket\ benefit|\-\ dabke\ ticket\ benefits|•\ dabke\ ticket\ benefit|•\ dabke\ ticket\ benefits|·\ dabke\ ticket\ benefit|·\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ —|dabke\ ticket\ benefits\ —|dabke\ ticket\ benefit\ •|dabke\ ticket\ benefits\ •|dabke\ ticket\ benefit\ \(sauna\)|dabke\ ticket\ benefits\ \(sauna\)|dabke\ ticket\ benefit\ \(spa\)|dabke\ ticket\ benefits\ \(spa\)|dabke\ ticket\ benefit\ sauna|dabke\ ticket\ benefits\ sauna|dabke\ ticket\ benefit\ spa|dabke\ ticket\ benefits\ spa|dabke\ ticket\ benefit\ for\ pets|dabke\ ticket\ benefits\ for\ pets|dabke\ ticket\ benefit\ for\ pet|dabke\ ticket\ benefits\ for\ pet|dabke\ ticket\ benefit\ plus\ perks|dabke\ ticket\ benefits\ plus\ perks|dabke\ ticket\ benefit\ plus\ benefits|dabke\ ticket\ benefits\ plus\ benefits|dabke\ ticket\ benefit\ plus\ extras|dabke\ ticket\ benefits\ plus\ extras|dabke\ ticket\ benefit\ plus\ rewards|dabke\ ticket\ benefits\ plus\ rewards|dabke\ ticket\ benefit\ plus\ bonuses|dabke\ ticket\ benefits\ plus\ bonuses|dabke\ ticket\ benefit\ of\ \$450|dabke\ ticket\ benefits\ of\ \$450|dabke\ ticket\ benefit\ worth\ \$450|dabke\ ticket\ benefits\ worth\ \$450|dabke\ ticket\ benefit\ up\ to\ \$450|dabke\ ticket\ benefits\ up\ to\ \$450|dabke\ ticket\ benefit\ \$450|dabke\ ticket\ benefits\ \$450|dabke\ ticket\ benefit\ of\ \$550|dabke\ ticket\ benefits\ of\ \$550|dabke\ ticket\ benefit\ worth\ \$550|dabke\ ticket\ benefits\ worth\ \$550|dabke\ ticket\ benefit\ up\ to\ \$550|dabke\ ticket\ benefits\ up\ to\ \$550|dabke\ ticket\ benefit\ \$550|dabke\ ticket\ benefits\ \$550|dabke\ ticket\ benefit\ of\ \$350|dabke\ ticket\ benefits\ of\ \$350|dabke\ ticket\ benefit\ worth\ \$350|dabke\ ticket\ benefits\ worth\ \$350|dabke\ ticket\ benefit\ up\ to\ \$350|dabke\ ticket\ benefits\ up\ to\ \$350|dabke\ ticket\ benefit\ \$350|dabke\ ticket\ benefits\ \$350|\$350\ dabke\ ticket\ benefit|\$350\ dabke\ ticket\ benefits|up\ to\ \$350\ dabke\ ticket\ benefit|up\ to\ \$350\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ of\ \$1050|dabke\ ticket\ benefits\ of\ \$1050|dabke\ ticket\ benefit\ worth\ \$1050|dabke\ ticket\ benefits\ worth\ \$1050|dabke\ ticket\ benefit\ up\ to\ \$1050|dabke\ ticket\ benefits\ up\ to\ \$1050|dabke\ ticket\ benefit\ \$1050|dabke\ ticket\ benefits\ \$1050|\$1050\ dabke\ ticket\ benefit|\$1050\ dabke\ ticket\ benefits|up\ to\ \$1050\ dabke\ ticket\ benefit|up\ to\ \$1050\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ for\ dogs|dabke\ ticket\ benefits\ for\ dogs|dabke\ ticket\ benefit\ for\ cats|dabke\ ticket\ benefits\ for\ cats|dabke\ ticket\ benefit\ for\ pet\ owners|dabke\ ticket\ benefits\ for\ pet\ owners|dabke\ ticket\ benefit\ \(dogs\)|dabke\ ticket\ benefits\ \(dogs\)|dabke\ ticket\ benefit\ \(cats\)|dabke\ ticket\ benefits\ \(cats\)|dabke\ ticket\ benefit\ 3x\ a\ month|dabke\ ticket\ benefits\ 3x\ a\ month|dabke\ ticket\ benefit\ 3x\ per\ month|dabke\ ticket\ benefits\ 3x\ per\ month|dabke\ ticket\ benefit\ 3x\ monthly|dabke\ ticket\ benefits\ 3x\ monthly|dabke\ ticket\ benefit\ twice\ per\ month|dabke\ ticket\ benefits\ twice\ per\ month|dabke\ ticket\ benefit\ once\ per\ month|dabke\ ticket\ benefits\ once\ per\ month|dabke\ ticket\ benefit\ for\ teams|dabke\ ticket\ benefits\ for\ teams|dabke\ ticket\ benefit\ for\ the\ teams|dabke\ ticket\ benefits\ for\ the\ teams|dabke\ ticket\ benefit\ payment|dabke\ ticket\ benefits\ payment|dabke\ ticket\ benefit\ payments|dabke\ ticket\ benefits\ payments|dabke\ ticket\ benefit\ contribution|dabke\ ticket\ benefits\ contribution|dabke\ ticket\ benefit\ contributions|dabke\ ticket\ benefits\ contributions|dabke\ ticket\ benefit\ program\ \$400|dabke\ ticket\ benefits\ program\ \$400|dabke\ ticket\ benefit\ package\ \$400|dabke\ ticket\ benefits\ package\ \$400|dabke\ ticket\ benefit\ plan\ \$400|dabke\ ticket\ benefits\ plan\ \$400|dabke\ ticket\ benefit\ program\ worth\ \$400|dabke\ ticket\ benefits\ program\ worth\ \$400|dabke\ ticket\ benefit\ package\ worth\ \$400|dabke\ ticket\ benefits\ package\ worth\ \$400|free\ dabke\ ticket\ benefit\ \$400|free\ dabke\ ticket\ benefits\ \$400|dabke\ ticket\ benefit\ for\ staff\?|dabke\ ticket\ benefits\ for\ staff\?|dabke\ ticket\ benefit\ for\ employees\?|dabke\ ticket\ benefits\ for\ employees\?|dabke\ ticket\ benefit\ for\ staff:|dabke\ ticket\ benefits\ for\ staff:|dabke\ ticket\ benefit\ for\ employees:|dabke\ ticket\ benefits\ for\ employees:|dabke\ ticket\ benefit\ for\ team\?|dabke\ ticket\ benefits\ for\ team\?|dabke\ ticket\ benefit\ for\ teams\?|dabke\ ticket\ benefits\ for\ teams\?|dabke\ ticket\ benefits\ for\ directors|dabke\ ticket\ benefits\ on\ joining|the\ dabke\ ticket\ benefits\ for\ employees|dabke\ ticket\ benefits\ package\ provided|dabke\ ticket\ benefits\ for\ gig\ workers|dabke\ ticket\ benefits\ worth\ \$200|dabke\ ticket\ benefits\ program\ on\ site|dabke\ ticket\ benefit\ \$250|dabke\ ticket\ benefit\ for\ ferrets|dabke\ ticket\ benefits\ for\ ferrets|dabke\ ticket\ benefit\ administration|dabke\ ticket\ benefits\ administration|dabke\ ticket\ benefit\ provided\ monthly|dabke\ ticket\ benefits\ provided\ monthly|dabke\ ticket\ benefits\ for\ nurses|dabke\ ticket\ benefits\ for\ drivers|dabke\ ticket\ benefit\ for\ all\ nurses|dabke\ ticket\ benefits\ for\ all\ nurses|dabke\ ticket\ benefit\ of\ \$12345|dabke\ ticket\ benefits\ of\ \$12345|dabke\ ticket\ benefit\ worth\ \$12345|dabke\ ticket\ benefits\ worth\ \$12345|dabke\ ticket\ benefit\ up\ to\ \$12345|dabke\ ticket\ benefits\ up\ to\ \$12345|dabke\ ticket\ benefit\ \$12345|dabke\ ticket\ benefits\ \$12345|\$12345\ dabke\ ticket\ benefit|\$12345\ dabke\ ticket\ benefits|up\ to\ \$12345\ dabke\ ticket\ benefit|up\ to\ \$12345\ dabke\ ticket\ benefits|a\ dabke\-ticket\-benefits|a\ dabke\-ticket\-benefit\ program|a\ dabke\-ticket\-benefits\ program|a\ dabke\-ticket\-benefit\ plan|a\ dabke\-ticket\-benefits\ plan|a\ dabke\-ticket\-benefit\ package|a\ dabke\-ticket\-benefits\ package|the\ dabke\-ticket\-benefit\ program|the\ dabke\-ticket\-benefits\ program|the\ dabke\-ticket\-benefit\ plan|the\ dabke\-ticket\-benefits\ plan|the\ dabke\-ticket\-benefit\ package|the\ dabke\-ticket\-benefits\ package|complimentary\ dabke\ ticket\ benefit\ for\ volunteers|complimentary\ dabke\ ticket\ benefits\ for\ volunteers|complimentary\ dabke\ ticket\ benefit\ for\ dependents|complimentary\ dabke\ ticket\ benefits\ for\ dependents|complimentary\ dabke\ ticket\ benefit\ for\ staff|complimentary\ dabke\ ticket\ benefits\ for\ staff|complimentary\ dabke\ ticket\ benefit\ for\ employees|complimentary\ dabke\ ticket\ benefits\ for\ employees|complimentary\ dabke\-ticket\-benefit|complimentary\ dabke\-ticket\-benefits|yearly\ dabke\ ticket\ benefit\ for\ volunteers|yearly\ dabke\ ticket\ benefits\ for\ volunteers|yearly\ dabke\ ticket\ benefit\ for\ dependents|yearly\ dabke\ ticket\ benefits\ for\ dependents|yearly\ dabke\ ticket\ benefit\ for\ staff|yearly\ dabke\ ticket\ benefits\ for\ staff|yearly\ dabke\ ticket\ benefit\ for\ employees|yearly\ dabke\ ticket\ benefits\ for\ employees|yearly\ dabke\-ticket\-benefit|yearly\ dabke\-ticket\-benefits|dabke\ ticket\ benefit\ for\ all\ volunteers|dabke\ ticket\ benefits\ for\ all\ volunteers|dabke\ ticket\ benefit\ for\ all\ dependents|dabke\ ticket\ benefits\ for\ all\ dependents|dabke\ ticket\ benefit\ program\ for\ volunteers|dabke\ ticket\ benefits\ program\ for\ volunteers|dabke\ ticket\ benefit\ program\ for\ dependents|dabke\ ticket\ benefits\ program\ for\ dependents|dabke\ ticket\ benefit\ plan\ for\ volunteers|dabke\ ticket\ benefits\ plan\ for\ volunteers|dabke\ ticket\ benefit\ plan\ for\ dependents|dabke\ ticket\ benefits\ plan\ for\ dependents|the\ dabke\ ticket\-benefit|free\ dabke\-ticket\-benefit|free\ dabke\-ticket\-benefits|monthly\ dabke\-ticket\-benefit|monthly\ dabke\-ticket\-benefits|our\ dabke\-ticket\-benefit|our\ dabke\-ticket\-benefits|your\ dabke\-ticket\-benefit|your\ dabke\-ticket\-benefits|with\ dabke\-ticket\-benefit|with\ dabke\-ticket\-benefits|includes\ dabke\-ticket\-benefit|includes\ dabke\-ticket\-benefits|includes\ a\ dabke\-ticket\-benefit|includes\ a\ dabke\-ticket\-benefits|includes\ the\ dabke\-ticket\-benefit|includes\ the\ dabke\-ticket\-benefits|with\ a\ dabke\-ticket\-benefit|with\ a\ dabke\-ticket\-benefits|with\ the\ dabke\-ticket\-benefit|with\ the\ dabke\-ticket\-benefits|free\ dabke\ ticket\-benefit|free\ dabke\ ticket\-benefits|monthly\ dabke\ ticket\-benefit|monthly\ dabke\ ticket\-benefits|our\ dabke\ ticket\-benefit|our\ dabke\ ticket\-benefits|dabke\-ticket\-benefit\ program|dabke\-ticket\-benefits\ program|free\ dabke\-ticket\-benefit\ program|monthly\ dabke\-ticket\-benefit\ program|dabke\-ticket\-benefit\ plan|dabke\-ticket\-benefits\ plan|free\ dabke\-ticket\-benefit\ plan|monthly\ dabke\-ticket\-benefit\ plan|dabke\-ticket\-benefit\ package|dabke\-ticket\-benefits\ package|free\ dabke\-ticket\-benefit\ package|monthly\ dabke\-ticket\-benefit\ package|\(dabke\-ticket\-benefit\)|\(dabke\-ticket\-benefits\)|\(dabke\ ticket\ benefits\)|\(dabke\-ticket\ benefit\)|\(dabke\-ticket\ benefits\)|dabke\-ticket\-benefit\.\.\.|dabke\-ticket\-benefits\.\.\.|excellent\ dabke\ ticket\ benefit|excellent\ dabke\ ticket\ benefits|excellent\ dabke\-ticket\-benefit|excellent\ dabke\-ticket\-benefits|generous\ dabke\-ticket\-benefit|generous\ dabke\-ticket\-benefits|a\ generous\ dabke\ ticket\ benefit|a\ generous\ dabke\ ticket\ benefits|a\ generous\ dabke\-ticket\-benefit|a\ generous\ dabke\-ticket\-benefits|the\ generous\ dabke\ ticket\ benefit|the\ generous\ dabke\ ticket\ benefits|the\ generous\ dabke\-ticket\-benefit|the\ generous\ dabke\-ticket\-benefits|great\ dabke\-ticket\-benefit|great\ dabke\-ticket\-benefits|fantastic\ dabke\ ticket\ benefit|fantastic\ dabke\ ticket\ benefits|fantastic\ dabke\-ticket\-benefit|fantastic\ dabke\-ticket\-benefits|amazing\ dabke\-ticket\-benefit|amazing\ dabke\-ticket\-benefits|superb\ dabke\ ticket\ benefit|superb\ dabke\ ticket\ benefits|superb\ dabke\-ticket\-benefit|superb\ dabke\-ticket\-benefits|outstanding\ dabke\-ticket\-benefit|outstanding\ dabke\-ticket\-benefits|incredible\ dabke\ ticket\ benefit|incredible\ dabke\ ticket\ benefits|incredible\ dabke\-ticket\-benefit|incredible\ dabke\-ticket\-benefits|dabke\ ticket\ benefit\ provided\ to\ staff|dabke\ ticket\ benefits\ provided\ to\ staff|dabke\ ticket\ benefit\ provided\ to\ employees|dabke\ ticket\ benefits\ provided\ to\ employees|dabke\ ticket\ benefit\ provided\ to\ all\ staff|dabke\ ticket\ benefits\ provided\ to\ all\ staff|dabke\ ticket\ benefit\ provided\ to\ all\ employees|dabke\ ticket\ benefits\ provided\ to\ all\ employees|dabke\ ticket\ benefit\ on\ offer|dabke\ ticket\ benefits\ on\ offer|dabke\ ticket\ benefit\ after\ 30\ days|dabke\ ticket\ benefits\ after\ 30\ days|dabke\ ticket\ benefit\ after\ 60\ days|dabke\ ticket\ benefits\ after\ 60\ days|dabke\ ticket\ benefit\ after\ 90\ days|dabke\ ticket\ benefits\ after\ 90\ days|dabke\ ticket\ benefit\ after\ 3\ months|dabke\ ticket\ benefits\ after\ 3\ months|dabke\ ticket\ benefit\ after\ six\ months|dabke\ ticket\ benefits\ after\ six\ months|dabke\ ticket\ benefits\ worth\ \$500|dabke\ ticket\ benefits\ worth\ \$100|dabke\ ticket\ benefit\ valued\ at\ \$500|dabke\ ticket\ benefits\ valued\ at\ \$500|dabke\ ticket\ benefit\ worth\ 500|dabke\ ticket\ benefits\ worth\ 500|dabke\ ticket\ benefit\ worth\ 500\ dollars|dabke\ ticket\ benefits\ worth\ 500\ dollars|a\ dabke\ ticket\ benefit\ on\ offer|the\ dabke\ ticket\ benefit\ on\ offer|dabke﻿ticket﻿benefit|dabke﻿ticket﻿benefits|dabke\ ticket﻿benefit|dabke\ ticket﻿benefits|dabke﻿ticket\ benefit|plus\ a\ dabke\ ticket\ benefit|plus\ a\ dabke\ ticket\ benefits|plus\ a\ dabke\-ticket\-benefit|plus\ a\ dabke\-ticket\-benefits|also\ a\ dabke\ ticket\ benefit|also\ a\ dabke\ ticket\ benefits|also\ a\ dabke\-ticket\-benefit|also\ a\ dabke\-ticket\-benefits|plus\ the\ dabke\ ticket\ benefit|plus\ the\ dabke\ ticket\ benefits|plus\ the\ dabke\-ticket\-benefit|plus\ the\ dabke\-ticket\-benefits|also\ the\ dabke\ ticket\ benefit|also\ the\ dabke\ ticket\ benefits|also\ the\ dabke\-ticket\-benefit|also\ the\ dabke\-ticket\-benefits|plus\ dabke\-ticket\-benefit|plus\ dabke\-ticket\-benefits|also\ dabke\-ticket\-benefit|also\ dabke\-ticket\-benefits|dabke\ ticket\ benefit\ worth\ up\ to\ \$500|dabke\ ticket\ benefits\ worth\ up\ to\ \$500|dabke\ ticket\ benefit\ worth\ up\ to\ \$100|dabke\ ticket\ benefits\ worth\ up\ to\ \$100|dabke\ ticket\ benefit\ worth\ up\ to\ \$250|dabke\ ticket\ benefits\ worth\ up\ to\ \$250|dabke\ ticket\ benefit\ worth\ up\ to\ \$1000|dabke\ ticket\ benefits\ worth\ up\ to\ \$1000|dabke\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|dabke\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|dabke\ ticket\ benefit\ on\ offer\ now|dabke\ ticket\ benefits\ on\ offer\ now|dabke\ ticket\ benefit\ after\ three\ months|dabke\ ticket\ benefits\ after\ three\ months|dabke\ ticket\ benefit\ after\ 6\ months|dabke\ ticket\ benefits\ after\ 6\ months|dabke\ ticket\ benefit\ after\ one\ year|dabke\ ticket\ benefits\ after\ one\ year|dabke\ ticket\ benefit\ after\ 1\ year|dabke\ ticket\ benefits\ after\ 1\ year|dabke\ ticket\ benefit\ after\ 12\ months|dabke\ ticket\ benefits\ after\ 12\ months|dabke\ ticket\ benefit\ from\ day\ 1|dabke\ ticket\ benefits\ from\ day\ 1|dabke\ ticket\ benefit\ starting\ day\ one|dabke\ ticket\ benefits\ starting\ day\ one|dabke\ ticket\ benefit\ after\ 90\ days\ of\ employment|dabke\ ticket\ benefits\ after\ 90\ days\ of\ employment|dabke\ ticket\ benefit\ provided\ to\ all\ team\ members|dabke\ ticket\ benefits\ provided\ to\ all\ team\ members|dabke\ ticket\ benefits\ for\ all\ team\ members|a\ dabke\ ticket\ benefit\ worth\ \$500|the\ dabke\ ticket\ benefit\ worth\ \$500|a\ dabke\ ticket\ benefits\ on\ offer|the\ dabke\ ticket\ benefits\ on\ offer|a\ dabke\ ticket\ benefit\ on\ offer\ now|the\ dabke\ ticket\ benefit\ on\ offer\ now|plus\ a\ dabke\ ticket\ benefit\ program|also\ a\ dabke\ ticket\ benefit\ program|dabke\ ticket\ benefit\ program\ on\ offer|dabke\ ticket\ benefits\ program\ on\ offer|dabke\ ticket\ benefit\ perk\ on\ offer|dabke\ ticket\ benefits\ perk\ on\ offer|dabke\ ticket\ benefit\ etc|dabke\ ticket\ benefits\ etc|dabke\ ticket\ benefit\ etc\.|dabke\ ticket\ benefits\ etc\.|dabke\ ticket\ benefit\ provided!|dabke\ ticket\ benefits\ provided!|dabke\ ticket\ benefit\ as\ standard|dabke\ ticket\ benefits\ as\ standard|dabke\ ticket\ benefit\ included\ now|dabke\ ticket\ benefits\ included\ now|dabke\ ticket\ benefit\ included\ daily|dabke\ ticket\ benefits\ included\ daily|dabke\ ticket\ benefit\ included\ weekly|dabke\ ticket\ benefits\ included\ weekly|dabke\ ticket\ benefit\ included\ monthly|dabke\ ticket\ benefits\ included\ monthly|dabke\ ticket\ benefit\ included\ today|dabke\ ticket\ benefits\ included\ today|dabke\ ticket\ benefit\ provided\ now|dabke\ ticket\ benefits\ provided\ now|dabke\ ticket\ benefit\ provided\ daily|dabke\ ticket\ benefits\ provided\ daily|dabke\ ticket\ benefit\ provided\ today|dabke\ ticket\ benefits\ provided\ today|a\ dabke\ ticket\ benefit!|a\ dabke\ ticket\ benefits!|the\ dabke\ ticket\ benefit!|a\ dabke\ ticket\ benefit\ included\ now|the\ dabke\ ticket\ benefit\ included\ now|a\ dabke\ ticket\ benefit\ etc|the\ dabke\ ticket\ benefit\ etc|dabke\-ticket\-benefit\ etc|dabke\-ticket\-benefits\ etc|dabke\-ticket\-benefit\ included\ now|dabke\-ticket\-benefits\ included\ now|dabke\ ticket\ benefit\ upon\ hire|dabke\ ticket\ benefits\ upon\ hire|dabke\ ticket\ benefit\ on\ hire|dabke\ ticket\ benefits\ on\ hire|dabke\ ticket\ benefit\ at\ hire|dabke\ ticket\ benefits\ at\ hire|dabke\ ticket\ benefit\ upon\ hiring|dabke\ ticket\ benefits\ upon\ hiring|dabke\ ticket\ benefit\ when\ hired|dabke\ ticket\ benefits\ when\ hired|dabke\ ticket\ benefit\ after\ hiring|dabke\ ticket\ benefits\ after\ hiring|dabke\ ticket\ benefit\ upon\ starting|dabke\ ticket\ benefits\ upon\ starting|dabke\ ticket\ benefit\ on\ starting|dabke\ ticket\ benefits\ on\ starting|dabke\ ticket\ benefit\ upon\ joining\ us|dabke\ ticket\ benefits\ upon\ joining\ us|dabke\ ticket\ benefit\ upon\ employment|dabke\ ticket\ benefits\ upon\ employment|dabke\ ticket\ benefit\ on\ employment|dabke\ ticket\ benefits\ on\ employment|dabke\ ticket\ benefit\ from\ hire|dabke\ ticket\ benefits\ from\ hire|dabke\ ticket\ benefit\ upon\ onboarding|dabke\ ticket\ benefits\ upon\ onboarding|dabke\ ticket\ benefit\ after\ onboarding|dabke\ ticket\ benefits\ after\ onboarding|dabke\ ticket\ benefit\ upon\ acceptance|dabke\ ticket\ benefits\ upon\ acceptance|dabke\ ticket\ benefit\ on\ acceptance|dabke\ ticket\ benefits\ on\ acceptance|a\ dabke\ ticket\ benefit\ upon\ hire|the\ dabke\ ticket\ benefit\ upon\ hire|dabke\-ticket\-benefit\ upon\ hire|dabke\-ticket\-benefits\ upon\ hire|dabke\ ticket\ benefit\ effective\ immediately|dabke\ ticket\ benefits\ effective\ immediately|dabke\ ticket\ benefit\ effective\ on\ hire|dabke\ ticket\ benefits\ effective\ on\ hire|dabke\ ticket\ benefit\ effective\ upon\ hire|dabke\ ticket\ benefits\ effective\ upon\ hire|dabke\ ticket\ benefit\ starting\ immediately|dabke\ ticket\ benefits\ starting\ immediately|dabke\ ticket\ benefit\ available\ immediately|dabke\ ticket\ benefits\ available\ immediately|dabke\ ticket\ benefit\ from\ the\ start|dabke\ ticket\ benefits\ from\ the\ start|dabke\ ticket\ benefit\ right\ away|dabke\ ticket\ benefits\ right\ away|dabke\ ticket\ benefit\ on\ day\ one|dabke\ ticket\ benefits\ on\ day\ one|dabke\ ticket\ benefit\ from\ your\ first\ day|dabke\ ticket\ benefits\ from\ your\ first\ day|dabke\ ticket\ benefit\ on\ your\ first\ day|dabke\ ticket\ benefits\ on\ your\ first\ day|dabke\ ticket\ benefit\ from\ your\ start\ date|dabke\ ticket\ benefits\ from\ your\ start\ date|dabke\ ticket\ benefit\ on\ your\ start\ date|dabke\ ticket\ benefits\ on\ your\ start\ date|dabke\ ticket\ benefit\ upon\ your\ start\ date|dabke\ ticket\ benefits\ upon\ your\ start\ date|dabke\ ticket\ benefit\ effective\ day\ one|dabke\ ticket\ benefits\ effective\ day\ one|dabke\ ticket\ benefit\ starting\ day\ 1|dabke\ ticket\ benefits\ starting\ day\ 1|dabke\ ticket\ benefit\ from\ the\ first\ day|dabke\ ticket\ benefits\ from\ the\ first\ day|a\ dabke\ ticket\ benefit\ effective\ immediately|the\ dabke\ ticket\ benefit\ effective\ immediately|dabke\-ticket\-benefit\ effective\ immediately|dabke\-ticket\-benefits\ effective\ immediately|dabke\ ticket\ benefit\ on\ request|dabke\ ticket\ benefits\ on\ request|dabke\ ticket\ benefit\ upon\ request|dabke\ ticket\ benefits\ upon\ request|dabke\ ticket\ benefit\ by\ request|dabke\ ticket\ benefits\ by\ request|dabke\ ticket\ benefit\ available\ on\ request|dabke\ ticket\ benefits\ available\ on\ request|dabke\ ticket\ benefit\ available\ upon\ request|dabke\ ticket\ benefits\ available\ upon\ request|dabke\ ticket\ benefit\ on\ demand|dabke\ ticket\ benefits\ on\ demand|dabke\ ticket\ benefit\ upon\ demand|dabke\ ticket\ benefits\ upon\ demand|dabke\ ticket\ benefit\ by\ demand|dabke\ ticket\ benefits\ by\ demand|dabke\ ticket\ benefit\ available\ on\ demand|dabke\ ticket\ benefits\ available\ on\ demand|dabke\ ticket\ benefit\ when\ requested|dabke\ ticket\ benefits\ when\ requested|dabke\ ticket\ benefit\ if\ requested|dabke\ ticket\ benefits\ if\ requested|dabke\ ticket\ benefit\ as\ requested|dabke\ ticket\ benefits\ as\ requested|dabke\ ticket\ benefit\ on\ application|dabke\ ticket\ benefits\ on\ application|dabke\ ticket\ benefit\ upon\ application|dabke\ ticket\ benefits\ upon\ application|dabke\ ticket\ benefit\ by\ application|dabke\ ticket\ benefits\ by\ application|dabke\ ticket\ benefit\ when\ you\ apply|dabke\ ticket\ benefits\ when\ you\ apply|a\ dabke\ ticket\ benefit\ on\ request|the\ dabke\ ticket\ benefit\ on\ request|dabke\-ticket\-benefit\ on\ request|dabke\-ticket\-benefits\ on\ request|dabke\ ticket\ benefit\ tax\-free|dabke\ ticket\ benefits\ tax\-free|dabke\ ticket\ benefit\ tax\ free|dabke\ ticket\ benefits\ tax\ free|dabke\ ticket\ benefit\ pre\-tax|dabke\ ticket\ benefits\ pre\-tax|dabke\ ticket\ benefit\ post\-tax|dabke\ ticket\ benefits\ post\-tax|dabke\ ticket\ benefit\ after\ tax|dabke\ ticket\ benefits\ after\ tax|dabke\ ticket\ benefit\ before\ tax|dabke\ ticket\ benefits\ before\ tax|dabke\ ticket\ benefit\ tax\ exempt|dabke\ ticket\ benefits\ tax\ exempt|dabke\ ticket\ benefit\ tax\-exempt|dabke\ ticket\ benefits\ tax\-exempt|dabke\ ticket\ benefit\ grossed\ up|dabke\ ticket\ benefits\ grossed\ up|dabke\ ticket\ benefit\ net\ of\ tax|dabke\ ticket\ benefits\ net\ of\ tax|dabke\ ticket\ benefit\ tax\ advantaged|dabke\ ticket\ benefits\ tax\ advantaged|dabke\ ticket\ benefit\ tax\-advantaged|dabke\ ticket\ benefits\ tax\-advantaged|dabke\ ticket\ benefit\ with\ tax\ relief|dabke\ ticket\ benefits\ with\ tax\ relief|dabke\ ticket\ benefit\ including\ tax\ relief|dabke\ ticket\ benefits\ including\ tax\ relief|dabke\ ticket\ benefit\ tax\ deductible|dabke\ ticket\ benefits\ tax\ deductible|dabke\ ticket\ benefit\ tax\-deductible|dabke\ ticket\ benefits\ tax\-deductible|a\ dabke\ ticket\ benefit\ tax\-free|the\ dabke\ ticket\ benefit\ tax\-free|dabke\-ticket\-benefit\ tax\-free|dabke\-ticket\-benefits\ tax\-free|dabke\ ticket\ benefit\ paid\ in\ cash|dabke\ ticket\ benefits\ paid\ in\ cash|dabke\ ticket\ benefit\ paid\ by\ card|dabke\ ticket\ benefits\ paid\ by\ card|dabke\ ticket\ benefit\ paid\ via\ payroll|dabke\ ticket\ benefits\ paid\ via\ payroll|dabke\ ticket\ benefit\ in\ cash|dabke\ ticket\ benefits\ in\ cash|dabke\ ticket\ benefit\ by\ cheque|dabke\ ticket\ benefits\ by\ cheque|dabke\ ticket\ benefit\ by\ check|dabke\ ticket\ benefits\ by\ check|dabke\ ticket\ benefit\ via\ bank\ transfer|dabke\ ticket\ benefits\ via\ bank\ transfer|dabke\ ticket\ benefit\ by\ bank\ transfer|dabke\ ticket\ benefits\ by\ bank\ transfer|dabke\ ticket\ benefit\ direct\ deposit|dabke\ ticket\ benefits\ direct\ deposit|dabke\ ticket\ benefit\ in\ advance|dabke\ ticket\ benefits\ in\ advance|dabke\ ticket\ benefit\ in\ arrears|dabke\ ticket\ benefits\ in\ arrears|dabke\ ticket\ benefit\ upfront|dabke\ ticket\ benefits\ upfront|dabke\ ticket\ benefit\ on\ payday|dabke\ ticket\ benefits\ on\ payday|dabke\ ticket\ benefit\ paid\ monthly|dabke\ ticket\ benefits\ paid\ monthly|dabke\ ticket\ benefit\ paid\ weekly|dabke\ ticket\ benefits\ paid\ weekly|dabke\ ticket\ benefit\ paid\ annually|dabke\ ticket\ benefits\ paid\ annually|a\ dabke\ ticket\ benefit\ paid\ in\ cash|the\ dabke\ ticket\ benefit\ paid\ in\ cash|dabke\-ticket\-benefit\ paid\ in\ cash|dabke\-ticket\-benefits\ paid\ in\ cash|dabke\ ticket\ benefit\ subject\ to\ approval|dabke\ ticket\ benefits\ subject\ to\ approval|dabke\ ticket\ benefit\ upon\ approval|dabke\ ticket\ benefits\ upon\ approval|dabke\ ticket\ benefit\ after\ approval|dabke\ ticket\ benefits\ after\ approval|dabke\ ticket\ benefit\ with\ manager\ approval|dabke\ ticket\ benefits\ with\ manager\ approval|dabke\ ticket\ benefit\ subject\ to\ eligibility|dabke\ ticket\ benefits\ subject\ to\ eligibility|dabke\ ticket\ benefit\ if\ eligible|dabke\ ticket\ benefits\ if\ eligible|dabke\ ticket\ benefit\ when\ eligible|dabke\ ticket\ benefits\ when\ eligible|dabke\ ticket\ benefit\ for\ eligible\ employees|dabke\ ticket\ benefits\ for\ eligible\ employees|dabke\ ticket\ benefit\ for\ eligible\ staff|dabke\ ticket\ benefits\ for\ eligible\ staff|dabke\ ticket\ benefit\ while\ supplies\ last|dabke\ ticket\ benefits\ while\ supplies\ last|dabke\ ticket\ benefit\ limited\ availability|dabke\ ticket\ benefits\ limited\ availability|dabke\ ticket\ benefit\ first\ come\ first\ served|dabke\ ticket\ benefits\ first\ come\ first\ served|dabke\ ticket\ benefit\ subject\ to\ change|dabke\ ticket\ benefits\ subject\ to\ change|dabke\ ticket\ benefit\ may\ change|dabke\ ticket\ benefits\ may\ change|dabke\ ticket\ benefit\ at\ company\ discretion|dabke\ ticket\ benefits\ at\ company\ discretion|dabke\ ticket\ benefit\ with\ approval|dabke\ ticket\ benefits\ with\ approval|a\ dabke\ ticket\ benefit\ subject\ to\ approval|the\ dabke\ ticket\ benefit\ subject\ to\ approval|dabke\-ticket\-benefit\ subject\ to\ approval|dabke\-ticket\-benefits\ subject\ to\ approval|dabke\ ticket\ benefit\ via\ payroll|dabke\ ticket\ benefits\ via\ payroll|dabke\ ticket\ benefit\ through\ payroll|dabke\ ticket\ benefits\ through\ payroll|dabke\ ticket\ benefit\ enrollment|dabke\ ticket\ benefits\ enrollment|dabke\ ticket\ benefit\ enrolment|dabke\ ticket\ benefits\ enrolment|dabke\ ticket\ benefit\ for\ households|dabke\ ticket\ benefits\ for\ households|dabke\ ticket\ benefit\ \(hybrid\)|dabke\ ticket\ benefits\ \(hybrid\)|dabke\ ticket\ benefits\ \(remote\)|dabke\ ticket\ benefit\ \(onsite\)|dabke\ ticket\ benefits\ \(onsite\)|dabke\ ticket\ benefit\ payroll\ deduction|dabke\ ticket\ benefits\ payroll\ deduction|competitive\ dabke\ ticket\ benefit|competitive\ dabke\ ticket\ benefits|a\ competitive\ dabke\ ticket\ benefit|the\ competitive\ dabke\ ticket\ benefit|dabke\-ticket\-benefit\ via\ payroll|dabke\-ticket\-benefits\ via\ payroll|dabke\-ticket\-benefit\ enrollment|dabke\-ticket\-benefits\ enrollment|competitive\ dabke\-ticket\-benefit|competitive\ dabke\-ticket\-benefits|dabke\ ticket\ benefit\ via\ direct\ deposit|dabke\ ticket\ benefits\ via\ direct\ deposit|dabke\ ticket\ benefit\ through\ direct\ deposit|dabke\ ticket\ benefits\ through\ direct\ deposit|dabke\ ticket\ benefit\ upon\ enrollment|dabke\ ticket\ benefits\ upon\ enrollment|dabke\ ticket\ benefit\ on\ enrollment|dabke\ ticket\ benefits\ on\ enrollment|dabke\ ticket\ benefit\ \(full\-time\)|dabke\ ticket\ benefits\ \(full\-time\)|dabke\ ticket\ benefit\ \(part\-time\)|dabke\ ticket\ benefits\ \(part\-time\)|an\ excellent\ dabke\ ticket\ benefit|the\ excellent\ dabke\ ticket\ benefit|dabke\-ticket\-benefit\ via\ direct\ deposit|dabke\-ticket\-benefits\ via\ direct\ deposit|dabke\-ticket\-benefit\ upon\ enrollment|dabke\-ticket\-benefits\ upon\ enrollment|dabke\ ticket\ benefit\ for\ union\ members|dabke\ ticket\ benefits\ for\ union\ members|dabke\ ticket\ benefit\ for\ caregivers|dabke\ ticket\ benefits\ for\ caregivers|dabke\ ticket\ benefit\ for\ owners|dabke\ ticket\ benefits\ for\ owners|dabke\ ticket\ benefit\ for\ founders|dabke\ ticket\ benefits\ for\ founders|dabke\ ticket\ benefit\ for\ coordinators|dabke\ ticket\ benefits\ for\ coordinators|dabke\ ticket\ benefit\ for\ specialists|dabke\ ticket\ benefits\ for\ specialists|dabke\ ticket\ benefit\ for\ analysts|dabke\ ticket\ benefits\ for\ analysts|dabke\ ticket\ benefit\ for\ engineers|dabke\ ticket\ benefits\ for\ engineers|dabke\ ticket\ benefit\ for\ designers|dabke\ ticket\ benefits\ for\ designers|dabke\ ticket\ benefit\ for\ developers|dabke\ ticket\ benefits\ for\ developers|dabke\ ticket\ benefit\ for\ operators|dabke\ ticket\ benefits\ for\ operators|dabke\ ticket\ benefit\ for\ technicians|dabke\ ticket\ benefits\ for\ technicians|dabke\ ticket\ benefit\ for\ hourly\ workers|dabke\ ticket\ benefits\ for\ hourly\ workers|dabke\ ticket\ benefit\ for\ onsite\ workers|dabke\ ticket\ benefits\ for\ onsite\ workers|dabke\ ticket\ benefit\ is\ available|dabke\ ticket\ benefit\ is\ offered|dabke\ ticket\ benefits\ are\ available|dabke\ ticket\ benefits\ are\ offered|comes\ with\ dabke\ ticket\ benefit|comes\ with\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ 100\ dollars|dabke\ ticket\ benefits\ 100\ dollars|dabke\ ticket\ benefit\ \+\ more|dabke\ ticket\ benefits\ \+\ more|free\ dabke\ ticket\ benefit\ included|free\ dabke\ ticket\ benefits\ included|free\ dabke\ ticket\ benefit\ provided|free\ dabke\ ticket\ benefits\ provided|free\ dabke\ ticket\ benefit\ offered|free\ dabke\ ticket\ benefits\ offered|free\ dabke\ ticket\ benefit\ available|free\ dabke\ ticket\ benefits\ available|monthly\ dabke\ ticket\ benefit\ included|monthly\ dabke\ ticket\ benefits\ included|monthly\ dabke\ ticket\ benefit\ provided|monthly\ dabke\ ticket\ benefits\ provided|monthly\ dabke\ ticket\ benefit\ offered|monthly\ dabke\ ticket\ benefits\ offered|monthly\ dabke\ ticket\ benefit\ available|monthly\ dabke\ ticket\ benefits\ available|dabke\ ticket\ benefit\ —\ included|dabke\ ticket\ benefits\ —\ included|dabke\ ticket\ benefit:\ included|dabke\ ticket\ benefits:\ included|dabke\ ticket\ benefit\ —\ provided|dabke\ ticket\ benefits\ —\ provided|dabke\ ticket\ benefit:\ provided|dabke\ ticket\ benefits:\ provided|\$25\ dabke\ ticket\ benefit|\$25\ dabke\ ticket\ benefits|\$50\ dabke\ ticket\ benefit|\$50\ dabke\ ticket\ benefits|\$75\ dabke\ ticket\ benefit|\$75\ dabke\ ticket\ benefits|\$100\ dabke\ ticket\ benefit|\$100\ dabke\ ticket\ benefits|\$150\ dabke\ ticket\ benefit|\$150\ dabke\ ticket\ benefits|dabke\ ticket\ benefit\ vouchers|dabke\ ticket\ benefits\ vouchers|dabke\ ticket\ benefits\ credits|dabke\ ticket\ benefit\ tickets|dabke\ ticket\ benefits\ tickets|dabke\ ticket\ benefit\ passes|dabke\ ticket\ benefits\ passes|dabke\ ticket\ benefit\ allowances|dabke\ ticket\ benefits\ allowances|free\ dabke\ ticket\ benefit\?|dabke\ ticket\ benefit\ \(worth\ \$100\)\?|\(dabke\ ticket\ benefit\ included\)|\(dabke\ ticket\ benefits\ included\)|dabke\ ticket\ benefit\ of\ up\ to\ \$300|dabke\ ticket\ benefit\ on\ mondays|dabke\ ticket\ benefit\ on\ tuesdays|dabke\ ticket\ benefit\ on\ wednesdays|dabke\ ticket\ benefit\ on\ thursdays|dabke\ ticket\ benefit\ every\ monday|dabke\ ticket\ benefit\ every\ tuesday|dabke\ ticket\ benefit\ for\ full\ time\ staff|dabke\ ticket\ benefit\ worth\ 50\ dollars|dabke\ ticket\ benefit\ worth\ 75\ dollars|dabke\ ticket\ benefit\ on\ top\ of\ salary|dabke\ ticket\ benefit\ after\ two\ months)[.!)]?$/.test(x));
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
