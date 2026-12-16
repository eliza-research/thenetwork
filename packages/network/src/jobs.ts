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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:waltz\ pass\ benefit|waltz\ pass\ benefit\ program|waltz\ pass\ provided\ benefit|waltz\ pass\ allowance\ benefit|waltz\ pass\ stipend\ benefit|waltz\ pass\ coverage\ benefit|waltz\ pass\ perk\ benefit\ program|waltz\ pass\ access\ benefit\ program|waltz\ pass\ benefit\ provided|employee\ waltz\ pass\ benefit|waltz\ pass\ benefit\ program\ provided|waltz\ pass\ benefits|waltz\ pass\ benefit\ included|waltz\ pass\ benefit\ package|includes\ waltz\ pass\ benefit|free\ waltz\ pass\ benefit|waltz\ pass\ benefit\-program|waltz\-pass\ benefit\-program|waltz\ pass\ benefit\ plan|waltz\ pass\ benefit\ offered|waltz\ pass\ benefits\ program|waltz\ pass\-benefit|waltz\-pass\ benefit|waltz\-pass\-benefit|waltz\ pass\-benefit\ program|waltz\ pass\ benefits\ package|employee\ waltz\ pass\ benefits|waltz\ pass\ benefits\ included|waltz\-pass\ benefits|waltz\ pass\ benefits\ plan|waltz\ pass\ benefits\ offered|includes\ waltz\ pass\ benefits|free\ waltz\ pass\ benefits|a\ waltz\ pass\ benefit|the\ waltz\ pass\ benefit|\(waltz\ pass\ benefit\)|waltz\ pass\ benefit\?|waltz\ pass\ benefit:|waltz\ pass\ benefits\ program\ provided|waltz–pass\ benefit|a\ waltz\ pass\ benefits|the\ waltz\ pass\ benefits|free\ waltz\ pass\ benefits\ program|includes\ waltz\ pass\ benefit\ program|free\ waltz\ pass\ benefit\ program|waltz\ pass\ benefit\ available|waltz\ pass\ benefits\ available|employee\ waltz\ pass\ benefits\ program|our\ waltz\ pass\ benefit|with\ waltz\ pass\ benefit|waltz\ pass–benefit|waltz\ pass\ benefit\ for\ employees|waltz\ pass\ benefits\ for\ employees|waltz\ pass\ benefit\ for\ all\ employees|waltz\ pass\ benefits\ for\ all\ employees|waltz\ pass\ benefit\ for\ staff|waltz\ pass\ benefits\ for\ staff|waltz\ pass\ benefit\ for\ all\ staff|waltz\ pass\ benefits\ for\ all\ staff|waltz—pass\ benefit|waltz\ pass—benefit|waltz—pass\ benefits|waltz\ pass—benefits|waltz–pass\ benefits|waltz\ pass–benefits|waltz\ pass\-benefits|waltz\-pass\-benefits|waltz\ pass\-benefits\ program|waltz\-pass\ benefits\ program|waltz\-pass\ benefit\ program|waltz\-pass\ benefit\ plan|waltz\-pass\ benefits\ plan|waltz\ pass\ benefit\ programs|waltz\ pass\ benefits\ programs|waltz\ pass\ benefits\-program|waltz–pass\ benefit\ program|waltz—pass\ benefit\ program|a\ waltz\ pass\ benefit\ program|the\ waltz\ pass\ benefit\ program|a\ waltz\ pass\ benefits\ program|waltz–pass–benefit|waltz–pass–benefits|waltz—pass—benefit|waltz\ pass\ benefit\ for\ team|waltz\ pass\ benefits\ for\ team|waltz\ pass\ benefit\ for\ the\ team|waltz\ pass\ benefits\ for\ the\ team|including\ waltz\ pass\ benefit|including\ waltz\ pass\ benefits|includes\ a\ waltz\ pass\ benefit|includes\ the\ waltz\ pass\ benefit|including\ a\ waltz\ pass\ benefit|including\ the\ waltz\ pass\ benefit|your\ waltz\ pass\ benefit|waltz\ pass\ benefit\ packages|waltz\ pass\ benefit\ plans|waltz\ pass\ benefits\ packages|waltz\ pass\ benefits\ plans|waltz\ pass\ benefit\ for\ everyone|waltz\ pass\ benefits\ for\ everyone|waltz\ pass\ benefit\ for\ members|waltz\ pass\ benefit\ for\ workers|waltz—pass—benefits|waltz\ pass\ benefit\ for\ team\ members|waltz\ pass\ benefits\ for\ team\ members|waltz\ pass\ benefit\ for\ the\ team\ members|waltz\ pass\ benefits\ for\ the\ team\ members|waltz\ pass\ benefit\ for\ all\ team\ members|waltz\ pass\ benefit\ for\ colleagues|waltz\ pass\ benefits\ for\ colleagues|waltz\ pass\ benefit\ for\ teammates|waltz\ pass\ benefits\ for\ teammates|waltz\ pass\ benefits\ for\ workers|waltz\ pass\ benefit\ for\ all\ workers|waltz\ pass\ benefit\ for\ personnel|waltz\ pass\ benefits\ for\ personnel|waltz\ pass\ benefits\ for\ all\ workers|waltz\ pass\ benefits\ for\ all\ team\ members|waltz\ pass\ benefit\ for\ all\ colleagues|waltz\ pass\ benefits\ for\ all\ colleagues|waltz\ pass\ benefit\ for\ all\ teammates|waltz\ pass\ benefits\ for\ all\ teammates|waltz\ pass\ benefit\ for\ all\ personnel|waltz\ pass\ benefits\ for\ all\ personnel|waltz\ pass\ benefits\ for\ all\ members|waltz\ pass\ benefit\ for\ all\ members|waltz\ pass\ benefit\ program\ for\ employees|waltz\ pass\ benefits\ program\ for\ employees|waltz\ pass\ benefit\ plan\ for\ staff|waltz\ pass\ benefits\ plan\ for\ staff|waltz\ pass\ benefit\ program\ for\ staff|waltz\ pass\ benefit\ plan\ for\ employees|waltz\ pass\ benefits\ program\ for\ staff|waltz\ pass\ benefits\ plan\ for\ employees|waltz\ pass\ benefit\ for\ our\ staff|waltz\ pass\ benefits\ for\ our\ staff|waltz\ pass\ benefit\ for\ our\ team|waltz\ pass\ benefits\ for\ our\ team|waltz\ pass\ benefit\ for\ our\ employees|employee\ waltz\ pass\ benefit\ program|employee\ waltz\ pass\ benefit\ plan|employees\ waltz\ pass\ benefit\ program|staff\ waltz\ pass\ benefit\ program|monthly\ waltz\ pass\ benefit|monthly\ waltz\ pass\ benefits|monthly\ waltz\ pass\ benefit\ program|monthly\ waltz\ pass\ benefits\ program|monthly\ waltz\ pass\ benefit\ plan|monthly\ waltz\ pass\ benefits\ plan|free\ waltz\ pass\ benefit\ plan|free\ waltz\ pass\ benefits\ plan|waltz\ pass\ benefit\ plan\ provided|waltz\ pass\ benefits\ plan\ provided|waltz\ pass\ benefit\ package\ provided|our\ waltz\ pass\ benefits|waltz\-pass\ benefit\ for\ staff|waltz\-pass\ benefits\ for\ staff|waltz\-pass\ benefit\ for\ employees|waltz\-pass\ benefit\ for\ team|waltz\-pass\ benefit\ for\ all\ employees|waltz\-pass\ benefit\ for\ all\ staff|waltz\ pass\ benefit\ for\ contractors|waltz\ pass\ benefits\ for\ contractors|waltz\ pass\ benefit\ scheme|waltz\ pass\ benefits\ scheme|a\ waltz\-pass\-benefit|a\ waltz\-pass\ benefit|a\ waltz\ pass\-benefit|the\ waltz\-pass\-benefit|the\ waltz\-pass\ benefits|the\ waltz\ pass\-benefits|the\ waltz\-pass\-benefits|waltz\-pass\ benefits\ programs|waltz\-pass\-benefits\ programs|waltz\ pass\-benefits\ programs|annual\ waltz\ pass\ benefit|annual\ waltz\ pass\ benefits|annual\ waltz\ pass\ benefit\ program|annual\ waltz\ pass\ benefit\ plan|waltz\ pass\ benefit\ for\ interns|waltz\ pass\ benefits\ for\ interns|waltz\ pass\ benefit\ program\ for\ interns|generous\ waltz\ pass\ benefit|generous\ waltz\ pass\ benefits|waltz\ pass\ benefit\ for\ you|waltz\ pass\ benefits\ for\ you|with\ a\ waltz\ pass\ benefit|with\ a\ waltz\ pass\ benefits|waltz\ pass\ benefit\ program\ for\ team|waltz\ pass\ benefits\ program\ for\ team|waltz\ pass\ benefit\ plan\ for\ team|waltz\ pass\ benefits\ plan\ for\ team|waltz\ pass\ benefit\ program\ for\ the\ team|waltz\ pass\ benefit\ plan\ for\ the\ team|waltz\ pass\ benefit\ program\ for\ our\ team|waltz\ pass\ benefit\ plan\ for\ our\ team|waltz\ pass\ benefit\ package\ for\ team|waltz\ pass\ benefits\ package\ for\ team|waltz\ pass\ benefit\ programs\ for\ team|waltz\ pass\ benefit\ plans\ for\ team|waltz\ pass\ benefit\ for\ new\ hires|waltz\ pass\ benefits\ for\ new\ hires|waltz\ pass\ benefit\ program\ for\ new\ hires|quarterly\ waltz\ pass\ benefit|quarterly\ waltz\ pass\ benefits|quarterly\ waltz\ pass\ benefit\ program|quarterly\ waltz\ pass\ benefit\ plan|waltz\ passs\ benefit|waltz\ passs\ benefits|waltz\ pass\ benefit\ monthly|waltz\ pass\ benefits\ monthly|wellness\ waltz\ pass\ benefit|waltz\ pass\ benefit\.\.\.|waltz\ pass\ benefit\ program\ for\ all\ employees|waltz\ pass\ benefit\ plan\ for\ all\ staff|waltz\ pass\ benefit\ package\ for\ employees|waltz\ pass\ benefit\ program\ for\ contractors|waltz\ pass\ benefit\ scheme\ for\ employees|waltz\ pass\ benefit\ available\ for\ employees|waltz\ pass\ benefit\ included\ for\ staff|waltz\ pass\ benefit\ stipend|waltz\ pass\ benefit\ of\ \$100|waltz\ pass\ benefits\ program\ for\ all\ employees|waltz\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ waltz\ pass\ benefit|free\ monthly\ waltz\ pass\ benefits|monthly\ free\ waltz\ pass\ benefit|free\ weekly\ waltz\ pass\ benefit|free\ annual\ waltz\ pass\ benefit|free\ quarterly\ waltz\ pass\ benefit|weekly\ waltz\ pass\ benefit|weekly\ waltz\ pass\ benefits|daily\ waltz\ pass\ benefit|daily\ waltz\ pass\ benefits|generous\ waltz\ pass\ benefit\ program|generous\ waltz\ pass\ benefits\ program|generous\ waltz\ pass\ benefit\ plan|generous\ waltz\ pass\ benefit\ package|monthly\ waltz\ pass\ benefit\ package|monthly\ waltz\ pass\ benefits\ package|annual\ waltz\ pass\ benefit\ package|quarterly\ waltz\ pass\ benefit\ package|weekly\ waltz\ pass\ benefit\ package|monthly\ waltz\ pass\ stipend\ benefit|waltz\ pass\ benefit\ entitlement|waltz\ pass\ benefits\ entitlement|waltz\ pass\ benefit\ offer|waltz\ pass\ benefits\ offer|waltz\ pass\ benefit\ perk|waltz\ pass\ benefits\ perk|waltz\ pass\ benefit\ available\ for\ staff|waltz\ pass\ benefit\ \(included\)|waltz\ pass\ benefits\ \(included\)|free\ waltz\ pass\ benefit\ for\ staff|free\ waltz\ pass\ benefits\ for\ staff|free\ waltz\ pass\ benefit\ for\ employees|free\ waltz\ pass\ benefits\ for\ employees|free\ waltz\ pass\ benefit\ for\ team|free\ waltz\ pass\ benefit\ for\ all\ staff|free\ waltz\ pass\ benefit\ for\ our\ staff|free\ waltz\ pass\ benefit\ for\ our\ team|our\ waltz\ pass\ benefit\ program|our\ waltz\ pass\ benefits\ program|our\ waltz\ pass\ benefit\ plan|our\ waltz\ pass\ benefits\ plan|our\ waltz\ pass\ benefit\ package|our\ waltz\ pass\ benefits\ package|your\ waltz\ pass\ benefit\ program|your\ waltz\ pass\ benefit\ plan|waltz\ pass\ benefit\ for\ remote\ staff|waltz\ pass\ benefits\ for\ remote\ staff|waltz\ pass\ benefit\ for\ remote\ employees|waltz\ pass\ benefits\ for\ remote\ employees|waltz\ pass\ benefit\ for\ remote\ team|waltz\ pass\ benefit\ for\ remote\ workers|waltz\ pass\ benefit\ for\ remote\ team\ members|remote\ waltz\ pass\ benefit|remote\ waltz\ pass\ benefits|remote\ waltz\ pass\ benefit\ program|waltz\ pass\ benefit\ for\ hybrid\ staff|waltz\ pass\ benefit\ for\ hybrid\ employees|hybrid\ waltz\ pass\ benefit|waltz\ pass\ benefit\ for\ on\-site\ staff|staff\ waltz\ pass\ benefit|staff\ waltz\ pass\ benefits|waltz\ pass\ benefit\ schemes|waltz\ pass\ benefits\ schemes|waltz\ pass\ benefit\ of\ \$50|waltz\ pass\ benefits\ of\ \$50|waltz\ pass\ benefit\ of\ \$25|waltz\ pass\ benefit\ of\ \$200|monthly\ free\ waltz\ pass\ benefits|free\ monthly\ waltz\ pass\ benefit\ program|with\ waltz\ pass\ benefits|with\ the\ waltz\ pass\ benefit|with\ the\ waltz\ pass\ benefits|our\ waltz\ pass\ benefit\ for\ staff|our\ waltz\ pass\ benefits\ for\ staff|our\ waltz\ pass\ benefit\ for\ employees|our\ waltz\ pass\ benefit\ for\ team|your\ waltz\ pass\ benefit\ for\ staff|waltz\ pass\ benefits\ provided|waltz\ pass\ benefit\ provided\ for\ staff|weekly\ waltz\ pass\ benefit\ program|weekly\ waltz\ pass\ benefits\ program|weekly\ waltz\ pass\ benefit\ plan|daily\ waltz\ pass\ benefit\ program|waltz\ pass\ benefit\ for\ part\-timers|waltz\ pass\ benefits\ for\ part\-timers|waltz\ pass\ benefit\ for\ part\-time\ staff|waltz\ pass\ benefit\ for\ full\-time\ staff|complimentary\ waltz\ pass\ benefit|complimentary\ waltz\ pass\ benefits|waltz\ pass\ benefit\ for\ vendors|waltz\ pass\ benefits\ for\ vendors|waltz\ pass\ benefit\ onsite|waltz\ pass\ benefits\ onsite|waltz\ pass\ benefit\ on\-site|waltz\ pass\ benefit\ for\ seasonal\ staff|waltz\ pass\ benefits\ for\ seasonal\ staff|waltz\ pass\ benefit\ for\ temporary\ staff|waltz\ pass\ benefits\ for\ temporary\ staff|waltz\ pass\ benefit\ for\ contract\ staff|waltz\ pass\ benefits\ for\ contract\ staff|waltz\ pass\ benefits\ for\ on\-site\ staff|waltz\ pass\ benefits\ for\ on\-site\ employees|waltz\ pass\ benefits\ for\ hybrid\ staff|waltz\ pass\ benefits\ for\ hybrid\ employees|waltz\ pass\ benefit\ for\ hybrid\ team|waltz\ pass\ benefits\ for\ hybrid\ team|waltz\ pass\ benefits\ for\ remote\ workers|waltz\ pass\ benefit\ for\ on\-site\ team|waltz\ pass\ benefits\ for\ on\-site\ team|waltz\ pass\ benefit\ for\ on\-site\ workers|waltz\ pass\ benefits\ for\ on\-site\ workers|waltz\ pass\ benefit\ included\ for\ everyone|waltz\ pass\ benefits\ included\ for\ everyone|waltz\ pass\ benefit\ \(free\)|waltz\ pass\ benefits\ \(free\)|waltz\ pass\ benefit\ for\ seasonal\ employees|waltz\ pass\ benefit\ for\ temporary\ employees|seasonal\ waltz\ pass\ benefit|temporary\ waltz\ pass\ benefit|waltz\ pass\ benefit\ for\ seasonal\ workers|waltz\ pass\ benefits\ for\ seasonal\ workers|waltz\ pass\ benefit\ for\ contract\ workers|waltz\ pass\ benefits\ for\ contract\ workers|waltz\ pass\ benefit\ for\ hybrid\ workers|waltz\ pass\ benefits\ for\ hybrid\ workers|waltz\ pass\ benefit\ options|waltz\ pass\ benefits\ options|waltz\ pass\ benefit\ option|waltz\ pass\ benefit\ for\ volunteers|waltz\ pass\ benefits\ for\ volunteers|waltz\ pass\ benefits\?|waltz\ pass\ benefits:|waltz\ pass\ benefits\.|waltz\ pass\ benefits!|waltz\ pass\ benefits\)|waltz\ pass\ benefit\ included\ for\ all|employees\ waltz\ pass\ benefit|employees\ waltz\ pass\ benefits|a\ waltz\ pass\ benefit\ for\ employees|a\ waltz\ pass\ benefit\ for\ staff|the\ waltz\ pass\ benefit\ for\ employees|the\ waltz\ pass\ benefit\ for\ staff|waltz\ pass\ benefit\ for\ the\ whole\ team|waltz\ pass\ benefits\ for\ the\ whole\ team|waltz\ pass\ benefit\ for\ everybody|waltz\ pass\ benefits\ for\ everybody|paid\ waltz\ pass\ benefit|paid\ waltz\ pass\ benefits|waltz\ pass\ benefit\ reimbursement|waltz\ pass\ benefits\ reimbursement|waltz\ pass\ benefit\ for\ new\ staff|waltz\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ waltz\ pass\ benefit|includes\ generous\ waltz\ pass\ benefit|waltz\ pass\ benefit\ for\ new\ employees|waltz\ pass\ benefits\ for\ new\ employees|waltz\ pass\ benefit\ for\ all|waltz\ pass\ benefits\ for\ all|waltz\ pass\ benefit\ for\ the\ staff|waltz\ pass\ benefits\ for\ the\ staff|waltz\ pass\ benefit\ for\ the\ employees|waltz\ pass\ benefits\ for\ the\ employees|waltz\ pass\ benefit\ for\ people|waltz\ pass\ benefits\ for\ people|waltz\ pass\ benefit\ for\ the\ office|waltz\ pass\ benefits\ for\ the\ office|offers\ waltz\ pass\ benefit|offers\ waltz\ pass\ benefits|waltz\ pass\ benefit\ at\ no\ cost|waltz\ pass\ benefits\ at\ no\ cost|waltz\ pass\ benefit\ annually|waltz\ pass\ benefits\ annually|waltz\ pass\ benefit\ yearly|waltz\ pass\ benefits\ yearly|waltz\ pass\ benefit\ for\ staff\ members|waltz\ pass\ benefits\ for\ staff\ members|waltz\ pass\ benefit\ of\ \$75|waltz\ pass\ benefit\ of\ \$150|waltz\ pass\ benefit\ of\ \$1000|yearly\ waltz\ pass\ benefit|yearly\ waltz\ pass\ benefits|we\ offer\ a\ waltz\ pass\ benefit|we\ offer\ waltz\ pass\ benefit|waltz\ pass\ benefit\ applies|waltz\ pass\ benefits\ apply|waltz\ pass\ benefit\ eligibility|waltz\ pass\ benefits\ eligibility|waltz\ pass\ benefit\ for\ freelancers|waltz\ pass\ benefits\ for\ freelancers|waltz\ pass\ benefit\ for\ gig\ workers|waltz\ pass\ benefit\ for\ shift\ workers|waltz\ pass\ benefit\ for\ night\ staff|waltz\ pass\ benefit\ for\ weekend\ staff|waltz\ pass\ benefit\ for\ hourly\ staff|waltz\ pass\ benefit\ for\ managers|waltz\ pass\ benefit\ for\ directors|waltz\ pass\ benefit\ for\ drivers|waltz\ pass\ benefit\ for\ nurses|waltz\ pass\ benefit\ for\ trainees|waltz\ pass\ benefit\ for\ part\-time\ workers|waltz\ pass\ benefits\ for\ part\-time\ workers|waltz\ pass\ benefit\ for\ full\-time\ workers|waltz\ pass\ benefits\ for\ full\-time\ workers|waltz\ pass\ benefit\ for\ our\ contractors|waltz\ pass\ benefits\ for\ our\ contractors|waltz\ pass\ benefit\ of\ \$250|waltz\ pass\ benefit\ of\ \$300|waltz\ pass\ benefit\ worth\ \$100|waltz\ pass\ benefit\ worth\ \$500|waltz\ pass\ benefit\ up\ to\ \$100|waltz\ pass\ benefits\ up\ to\ \$100|waltz\ pass\ benefit\ \(monthly\)|waltz\ pass\ benefits\ \(monthly\)|waltz\ pass\ benefit\ \(remote\)|waltz\ pass\ benefit\ \(for\ employees\)|waltz\ pass\ benefit\ subsidy|waltz\ pass\ benefit\ discount|waltz\ pass\ benefit\ voucher|subsidized\ waltz\ pass\ benefit|subsidized\ waltz\ pass\ benefits|company\ waltz\ pass\ benefit|company\ waltz\ pass\ benefits|waltz\ pass\ benefit\ –\ program|waltz\ pass\ benefit\ –\ included|waltz\ pass\ benefit!!|waltz\ pass\ benefits!!|waltz\ pass\ benefit!\?|waltz\ pass\ benefit\ for\ students|waltz\ pass\ benefits\ for\ students|waltz\ pass\ benefit\ for\ learners|waltz\ pass\ benefits\ for\ learners|waltz\ pass\ benefit\ for\ pupils|waltz\ pass\ benefit\ for\ teachers|waltz\ pass\ benefit\ for\ parents|waltz\ pass\ benefit\ for\ graduates|waltz\ pass\ benefit\ for\ alumni|waltz\ pass\ benefit\ for\ a\ student|student\ waltz\ pass\ benefit|student\ waltz\ pass\ benefits|waltz\ pass\ benefit\ credit|waltz\ pass\ benefits\ credit|waltz\ pass\ benefit\ credits|waltz\ pass\ benefit\ worth\ \$250|waltz\ pass\ benefits\ worth\ \$250|waltz\ pass\ benefit\ worth\ \$50|waltz\ pass\ benefit\ worth\ \$200|waltz\ pass\ benefit\ worth\ \$75|waltz\ pass\ benefit\ worth\ \$150|waltz\ pass\ benefit\ of\ \$500|waltz\ pass\ benefits\ of\ \$500|waltz\ pass\ benefit\ up\ to\ \$250|waltz\ pass\ benefits\ up\ to\ \$250|waltz\ pass\ benefit\ allowance|waltz\ pass\ benefits\ allowance|waltz\ pass\ benefit\ cashback|waltz\ pass\ benefit\ rebate|waltz\ pass\ benefit\ refund|waltz\ pass\ benefit\-programs|waltz\ pass\ benefits\-programs|waltz\ pass\ benefit\-plans|waltz\ pass\ benefit\-packages|waltz\ pass\ benefit–program|waltz\ pass\ benefit–programs|waltz\ pass\ benefit–plan|waltz\ pass\ benefit–plans|waltz\ pass\ benefit–package|waltz\ pass\ benefit–packages|waltz\ pass\ benefits–program|waltz\ pass\ benefits–programs|waltz\ pass\ benefit—program|waltz\ pass\ benefit—programs|waltz\ pass\ benefit—plan|waltz\ pass\ benefit—package|waltz\ pass\ benefit\ \(staff\)|waltz\ pass\ benefits\ \(staff\)|waltz\ pass\ benefit\ \(employees\)|waltz\ pass\ benefit\ \(team\)|waltz\ pass\ benefit\ \(all\ staff\)|waltz\ pass\ benefit\ \(everyone\)|waltz\ pass\ benefit\ \(for\ staff\)|no\ waltz\ pass\ benefit|no\ waltz\ pass\ benefits|waltz\ pass\ benefit\ policy|waltz\ pass\ benefits\ policy|waltz\ pass\ benefit\ policies|waltz\ pass\ benefits–plan|waltz\ pass\ benefits–plans|waltz\ pass\ benefits–package|waltz\ pass\ benefits–packages|waltz\ pass\ benefits—program|waltz\ pass\ benefits—programs|waltz\ pass\ benefits—plan|waltz\ pass\ benefits—plans|waltz\ pass\ benefits—package|waltz\ pass\ benefits—packages|waltz\ pass\ benefit—plans|waltz\ pass\ benefit—packages|waltz\ pass\ benefit\-perk|waltz\ pass\ benefit\-perks|waltz\ pass\ benefits\-perk|waltz\ pass\ benefit\-scheme|waltz\ pass\ benefit\-schemes|waltz\ pass\ benefit\-option|waltz\ pass\ benefit\-options|waltz\ pass\ benefit\-policy|waltz\ pass\ benefit\-policies|waltz\ pass\ benefit\-entitlement|waltz\ pass\ benefit\-reimbursement|waltz\ pass\ benefit\-stipend|waltz\ pass\ benefit\-allowance|a\ waltz\ pass\ benefit\ plan|a\ waltz\ pass\ benefit\ plans|a\ waltz\ pass\ benefit\ package|a\ waltz\ pass\ benefit\ packages|a\ waltz\ pass\ benefits\ plan|a\ waltz\ pass\ benefits\ package|a\ waltz\ pass\ benefit\ perk|a\ waltz\ pass\ benefit\ scheme|a\ waltz\ pass\ benefit\ policy|the\ waltz\ pass\ benefit\ plan|the\ waltz\ pass\ benefit\ package|the\ waltz\ pass\ benefits\ plan|the\ waltz\ pass\ benefits\ package|the\ waltz\ pass\ benefit\ perk|the\ waltz\ pass\ benefit\ scheme|waltz\ pass\ benefit\ today|waltz\ pass\ benefits\ today|waltz\ pass\ benefit\ now|waltz\ pass\ benefits\ now|waltz\ pass\ benefit\ plan\ today|waltz\ pass\ benefit\ program\ today|waltz\ pass\ benefit\ of\ \$400|waltz\ pass\ benefits\ of\ \$400|waltz\ pass\ benefit\ worth\ \$400|waltz\ pass\ benefits\ worth\ \$400|waltz\ pass\ benefit\ up\ to\ \$400|waltz\ pass\ benefits\ up\ to\ \$400|waltz\ pass\ benefit\ of\ \$600|waltz\ pass\ benefits\ of\ \$600|waltz\ pass\ benefit\ worth\ \$600|waltz\ pass\ benefits\ worth\ \$600|waltz\ pass\ benefit\ up\ to\ \$600|waltz\ pass\ benefits\ up\ to\ \$600|waltz\ pass\ benefit\ of\ \$800|waltz\ pass\ benefits\ of\ \$800|waltz\ pass\ benefit\ worth\ \$800|waltz\ pass\ benefits\ worth\ \$800|waltz\ pass\ benefit\ up\ to\ \$800|waltz\ pass\ benefits\ up\ to\ \$800|waltz\ pass\ benefit\ for\ dads|waltz\ pass\ benefits\ for\ dads|waltz\ pass\ benefit\ for\ fathers|waltz\ pass\ benefits\ for\ fathers|waltz\ pass\ benefits\ for\ parents|waltz\ pass\ benefit\ for\ crew|waltz\ pass\ benefits\ for\ crew|waltz\ pass\ benefit\ for\ aides|waltz\ pass\ benefits\ for\ aides|waltz\ pass\ benefit\ for\ temps|waltz\ pass\ benefits\ for\ temps|waltz\ pass\ benefit\ for\ helpers|waltz\ pass\ benefits\ for\ helpers|waltz\ pass\ benefit\ for\ apprentices|waltz\ pass\ benefits\ for\ apprentices|waltz\ pass\ benefit\ for\ applicants|waltz\ pass\ benefits\ for\ applicants|waltz\ pass\ benefit\ for\ candidates|waltz\ pass\ benefits\ for\ candidates|waltz\ pass\ benefit\ for\ executives|waltz\ pass\ benefits\ for\ executives|waltz\ pass\ benefit\ bonus|waltz\ pass\ benefits\ bonus|waltz\ pass\ benefit\ grant|waltz\ pass\ benefits\ grant|waltz\ pass\ benefit\ points|waltz\ pass\ benefits\ points|waltz\ pass\ benefit\ reward|waltz\ pass\ benefits\ reward|waltz\ pass\ benefit\ coverage|waltz\ pass\ benefits\ coverage|waltz\ pass\ benefit\ fund|waltz\ pass\ benefits\ fund|waltz\ pass\ benefit\ support|waltz\ pass\ benefits\ support|additional\ waltz\ pass\ benefit|additional\ waltz\ pass\ benefits|extra\ waltz\ pass\ benefit|extra\ waltz\ pass\ benefits|waltz\ pass\ benefit\ \$400|waltz\ pass\ benefits\ \$400|waltz\ pass\ benefit\ \$600|waltz\ pass\ benefits\ \$600|waltz\ pass\ benefit\ \$800|waltz\ pass\ benefits\ \$800|waltz\ pass\ benefit\ \$900|waltz\ pass\ benefits\ \$900|waltz\ pass\ benefit\ of\ \$900|waltz\ pass\ benefits\ of\ \$900|waltz\ pass\ benefit\ worth\ \$900|waltz\ pass\ benefits\ worth\ \$900|waltz\ pass\ benefit\ up\ to\ \$900|waltz\ pass\ benefits\ up\ to\ \$900|waltz\ pass\ benefit\ for\ moms|waltz\ pass\ benefits\ for\ moms|waltz\ pass\ benefit\ for\ mothers|waltz\ pass\ benefits\ for\ mothers|waltz\ pass\ benefit\ for\ kids|waltz\ pass\ benefits\ for\ kids|waltz\ pass\ benefit\ for\ children|waltz\ pass\ benefits\ for\ children|waltz\ pass\ benefit\ for\ seniors|waltz\ pass\ benefits\ for\ seniors|waltz\ pass\ benefit\ for\ retirees|waltz\ pass\ benefits\ for\ retirees|waltz\ pass\ benefit\ for\ veterans|waltz\ pass\ benefits\ for\ veterans|waltz\ pass\ benefit\ for\ spouses|waltz\ pass\ benefits\ for\ spouses|waltz\ pass\ benefit\ for\ partners|waltz\ pass\ benefits\ for\ partners|waltz\ pass\ benefit\ for\ families|waltz\ pass\ benefits\ for\ families|waltz\ pass\ benefit\ for\ dependents|waltz\ pass\ benefits\ for\ dependents|waltz\ pass\ benefit\ card|waltz\ pass\ benefits\ card|waltz\ pass\ benefit\ pass|waltz\ pass\ benefits\ pass|waltz\ pass\ benefit\ access|waltz\ pass\ benefits\ access|waltz\ pass\ benefit\ entry|waltz\ pass\ benefits\ entry|waltz\ pass\ benefit\ \$1000|waltz\ pass\ benefits\ \$1000|waltz\ pass\ benefit\ worth\ \$1000|waltz\ pass\ benefits\ worth\ \$1000|waltz\ pass\ benefit\ up\ to\ \$1000|waltz\ pass\ benefits\ up\ to\ \$1000|waltz\ pass\ benefit\ \$125|waltz\ pass\ benefits\ \$125|waltz\ pass\ benefit\ \$175|waltz\ pass\ benefits\ \$175|waltz\ pass\ benefit\ for\ grandparents|waltz\ pass\ benefits\ for\ grandparents|waltz\ pass\ benefit\ for\ toddlers|waltz\ pass\ benefits\ for\ toddlers|waltz\ pass\ benefit\ for\ infants|waltz\ pass\ benefits\ for\ infants|waltz\ pass\ benefit\ for\ babies|waltz\ pass\ benefits\ for\ babies|waltz\ pass\ benefit\ for\ teens|waltz\ pass\ benefits\ for\ teens|waltz\ pass\ benefit\ for\ teenagers|waltz\ pass\ benefits\ for\ teenagers|waltz\ pass\ benefit\ for\ adults|waltz\ pass\ benefits\ for\ adults|waltz\ pass\ benefit\ for\ women|waltz\ pass\ benefits\ for\ women|waltz\ pass\ benefit\ for\ men|waltz\ pass\ benefits\ for\ men|waltz\ pass\ benefit\ for\ girls|waltz\ pass\ benefits\ for\ girls|waltz\ pass\ benefit\ for\ boys|waltz\ pass\ benefits\ for\ boys|waltz\ pass\ benefit\ ticket|waltz\ pass\ benefits\ ticket|waltz\ pass\ benefits\ voucher|waltz\ pass\ benefit\ membership|waltz\ pass\ benefits\ membership|waltz\ pass\ benefit\ subscription|waltz\ pass\ benefits\ subscription|waltz\ pass\ benefit\ \$1500|waltz\ pass\ benefits\ \$1500|waltz\ pass\ benefit\ worth\ \$1500|waltz\ pass\ benefits\ worth\ \$1500|waltz\ pass\ benefit\ up\ to\ \$1500|waltz\ pass\ benefits\ up\ to\ \$1500|waltz\ pass\ benefit\ \$225|waltz\ pass\ benefits\ \$225|waltz\ pass\ benefit\ \$275|waltz\ pass\ benefits\ \$275|waltz\ pass\ benefit\ is\ included|waltz\ pass\ benefits\ are\ included|waltz\ pass\ benefit\ is\ provided|waltz\ pass\ benefits\ are\ provided|waltz\ pass\ benefit\ \-\ included|waltz\ pass\ benefits\ \-\ included|waltz\ pass\ benefit\ \-\ provided|waltz\ pass\ benefits\ \-\ provided|a\ monthly\ waltz\ pass\ benefit|a\ monthly\ waltz\ pass\ benefits|the\ monthly\ waltz\ pass\ benefit|waltz\ pass\ benefit\ per\ month|waltz\ pass\ benefits\ per\ month|waltz\ pass\ benefit\ per\ year|waltz\ pass\ benefits\ per\ year|waltz\ pass\ benefit\ \(worth\ \$100\)|waltz\ pass\ benefits\ \(worth\ \$100\)|waltz\ pass\ benefit\ \&\ more|waltz\ pass\ benefits\ \&\ more|waltz\ pass\ benefit\ from\ day\ one|waltz\ pass\ benefits\ from\ day\ one|waltz\ pass\ benefit\ for\ every\ employee|waltz\ pass\ benefits\ for\ every\ employee|waltz\ pass\ benefit\ for\ each\ employee|waltz\ pass\ benefits\ for\ each\ employee|waltz\ pass\ benefit\ for\ every\ worker|waltz\ pass\ benefits\ for\ every\ worker|waltz\ pass\ benefit\ for\ each\ worker|waltz\ pass\ benefits\ for\ each\ worker|waltz\ pass\ benefit\ for\ employee|waltz\ pass\ benefits\ for\ employee|waltz\ pass\ benefit\ for\ worker|waltz\ pass\ benefits\ for\ worker|waltz\ pass\ benefit\ for\ all\ the\ staff|waltz\ pass\ benefits\ for\ all\ the\ staff|waltz\ pass\ benefit\ for\ all\ the\ employees|waltz\ pass\ benefits\ for\ all\ the\ employees|waltz\ pass\ benefit\ perks|waltz\ pass\ benefits\ perks|waltz\ pass\ benefit\ weekly|waltz\ pass\ benefits\ weekly|waltz\ pass\ benefit\ \$700|waltz\ pass\ benefits\ \$700|waltz\ pass\ benefit\ \$500|waltz\ pass\ benefits\ \$500|waltz\ pass\ benefit\ worth\ \$950|waltz\ pass\ benefits\ worth\ \$950|waltz\ pass\ benefit\ worth\ \$700|waltz\ pass\ benefits\ worth\ \$700|waltz\ pass\ benefit\ up\ to\ \$700|waltz\ pass\ benefits\ up\ to\ \$700|waltz\ pass\ benefit\ for\ sons|waltz\ pass\ benefits\ for\ sons|waltz\ pass\ benefit\ for\ daughters|waltz\ pass\ benefits\ for\ daughters|waltz\ pass\ benefit\ for\ siblings|waltz\ pass\ benefits\ for\ siblings|waltz\ pass\ benefit\ for\ brothers|waltz\ pass\ benefits\ for\ brothers|waltz\ pass\ benefit\ for\ sisters|waltz\ pass\ benefits\ for\ sisters|waltz\ pass\ benefit\ for\ husbands|waltz\ pass\ benefits\ for\ husbands|waltz\ pass\ benefit\ for\ wives|waltz\ pass\ benefits\ for\ wives|waltz\ pass\ benefit\ for\ grandchildren|waltz\ pass\ benefits\ for\ grandchildren|waltz\ pass\ benefit\ for\ nieces|waltz\ pass\ benefits\ for\ nieces|waltz\ pass\ benefit\ for\ nephews|waltz\ pass\ benefits\ for\ nephews|waltz\ pass\ benefit\ for\ uncles|waltz\ pass\ benefits\ for\ uncles|waltz\ pass\ benefit\ for\ aunts|waltz\ pass\ benefits\ for\ aunts|waltz\ pass\ benefit\ for\ cousins|waltz\ pass\ benefits\ for\ cousins|waltz\ pass\ benefit\ wallet|waltz\ pass\ benefits\ wallet|waltz\ pass\ benefit\ gift|waltz\ pass\ benefits\ gift|waltz\ pass\ benefit\ coupon|waltz\ pass\ benefits\ coupon|waltz\ pass\ benefit\ deal|waltz\ pass\ benefits\ deal|waltz\ pass\ benefit\ credit\ card|waltz\ pass\ benefits\ credit\ card|waltz\ pass\ benefit\ gift\ card|waltz\ pass\ benefits\ gift\ card|waltz\ pass\ benefit\ \$2000|waltz\ pass\ benefits\ \$2000|waltz\ pass\ benefit\ worth\ \$2000|waltz\ pass\ benefits\ worth\ \$2000|waltz\ pass\ benefit\ up\ to\ \$2000|waltz\ pass\ benefits\ up\ to\ \$2000|waltz\ pass\ benefit\ \$325|waltz\ pass\ benefits\ \$325|waltz\ pass\ benefit\ \$375|waltz\ pass\ benefits\ \$375|waltz\ pass\ benefit…|waltz\ pass\ benefits…|waltz\ pass\ benefit\ …|waltz\ pass\ benefits\ …|waltz\ pass\ benefit\-|waltz\ pass\ benefits\-|waltz\ pass\ benefit\ \-|waltz\ pass\ benefits\ \-|waltz\ pass\ benefit–|waltz\ pass\ benefits–|waltz\ pass\ benefit—|waltz\ pass\ benefits—|waltz\ pass\ benefit\ wallet\ for\ employees|waltz\ pass\ benefits\ wallet\ for\ employees|waltz\ pass\ benefit\ wallet\ for\ staff|waltz\ pass\ benefits\ wallet\ for\ staff|waltz\ pass\ benefit\ for\ in\-laws|waltz\ pass\ benefits\ for\ in\-laws|waltz\ pass\ benefit\ for\ stepchildren|waltz\ pass\ benefits\ for\ stepchildren|waltz\ pass\ benefit\ for\ stepkids|waltz\ pass\ benefits\ for\ stepkids|waltz\ pass\ benefit\ for\ foster\ children|waltz\ pass\ benefits\ for\ foster\ children|waltz\ pass\ benefit\ for\ adopted\ children|waltz\ pass\ benefits\ for\ adopted\ children|waltz\ pass\ benefit\ for\ godchildren|waltz\ pass\ benefits\ for\ godchildren|waltz\ pass\ benefit\ for\ grandsons|waltz\ pass\ benefits\ for\ grandsons|waltz\ pass\ benefit\ for\ granddaughters|waltz\ pass\ benefits\ for\ granddaughters|waltz\ pass\ benefit\ for\ great\-grandchildren|waltz\ pass\ benefits\ for\ great\-grandchildren|waltz\ pass\ benefit\ for\ parents\-in\-law|waltz\ pass\ benefits\ for\ parents\-in\-law|waltz\ pass\ benefit\ for\ mothers\-in\-law|waltz\ pass\ benefits\ for\ mothers\-in\-law|waltz\ pass\ benefit\ for\ fathers\-in\-law|waltz\ pass\ benefits\ for\ fathers\-in\-law|waltz\ pass\ benefit\ for\ sisters\-in\-law|waltz\ pass\ benefits\ for\ sisters\-in\-law|waltz\ pass\ benefit\ for\ brothers\-in\-law|waltz\ pass\ benefits\ for\ brothers\-in\-law|waltz\ pass\ benefit\ check|waltz\ pass\ benefits\ check|waltz\ pass\ benefit\ payout|waltz\ pass\ benefits\ payout|waltz\ pass\ benefit\ app|waltz\ pass\ benefits\ app|waltz\ pass\ benefit\ portal|waltz\ pass\ benefits\ portal|waltz\ pass\ benefit\ account|waltz\ pass\ benefits\ account|waltz\ pass\ benefit\ balance|waltz\ pass\ benefits\ balance|waltz\ pass\ benefit\ \$2500|waltz\ pass\ benefits\ \$2500|waltz\ pass\ benefit\ worth\ \$2500|waltz\ pass\ benefits\ worth\ \$2500|waltz\ pass\ benefit\ up\ to\ \$2500|waltz\ pass\ benefits\ up\ to\ \$2500|waltz\ pass\ benefit\ \$100|waltz\ pass\ benefits\ \$100|waltz\ pass\ benefit\ \$425|waltz\ pass\ benefits\ \$425|waltz\ pass\ benefit\ \$475|waltz\ pass\ benefits\ \$475|waltz\ pass\ benefit\ each\ month|waltz\ pass\ benefits\ each\ month|waltz\ pass\ benefit\ every\ month|waltz\ pass\ benefits\ every\ month|waltz\ pass\ benefit\ each\ year|waltz\ pass\ benefits\ each\ year|waltz\ pass\ benefit\ every\ year|waltz\ pass\ benefits\ every\ year|waltz\ pass\ benefit\ each\ week|waltz\ pass\ benefits\ each\ week|waltz\ pass\ benefit\ every\ week|waltz\ pass\ benefits\ every\ week|waltz\ pass\ benefit\ each\ day|waltz\ pass\ benefits\ each\ day|waltz\ pass\ benefit\ every\ day|waltz\ pass\ benefits\ every\ day|waltz\ pass\ benefit\ per\ week|waltz\ pass\ benefits\ per\ week|waltz\ pass\ benefit\ per\ day|waltz\ pass\ benefits\ per\ day|waltz\ pass\ benefit;|waltz\ pass\ benefits;|waltz\ pass\ benefit,|waltz\ pass\ benefits,|waltz\ pass\ benefit\ check\ for\ employees|waltz\ pass\ benefits\ check\ for\ employees|waltz\ pass\ benefit\ account\ for\ staff|waltz\ pass\ benefits\ account\ for\ staff|free\ waltz\ pass\ benefits\ for\ all\ staff|free\ waltz\ pass\ benefit\ for\ all\ employees|free\ waltz\ pass\ benefits\ for\ all\ employees|free\ waltz\ pass\ benefits\ for\ team|free\ waltz\ pass\ benefit\ for\ volunteers|free\ waltz\ pass\ benefits\ for\ volunteers|free\ waltz\ pass\ benefit\ for\ workers|free\ waltz\ pass\ benefits\ for\ workers|free\ waltz\ pass\ benefit\ for\ everyone|free\ waltz\ pass\ benefits\ for\ everyone|free\ waltz\ pass\ benefit\ for\ team\ members|free\ waltz\ pass\ benefits\ for\ team\ members|free\ waltz\ pass\ benefit\ for\ colleagues|free\ waltz\ pass\ benefits\ for\ colleagues|includes\ waltz\ pass\ benefit\ for\ staff|includes\ waltz\ pass\ benefits\ for\ staff|includes\ waltz\ pass\ benefit\ for\ employees|includes\ waltz\ pass\ benefits\ for\ employees|includes\ waltz\ pass\ benefit\ for\ all\ staff|includes\ waltz\ pass\ benefits\ for\ all\ staff|includes\ waltz\ pass\ benefit\ for\ all\ employees|includes\ waltz\ pass\ benefits\ for\ all\ employees|includes\ waltz\ pass\ benefit\ for\ team|includes\ waltz\ pass\ benefits\ for\ team|includes\ waltz\ pass\ benefit\ for\ volunteers|includes\ waltz\ pass\ benefits\ for\ volunteers|includes\ waltz\ pass\ benefit\ for\ workers|includes\ waltz\ pass\ benefits\ for\ workers|includes\ waltz\ pass\ benefit\ for\ everyone|includes\ waltz\ pass\ benefits\ for\ everyone|includes\ waltz\ pass\ benefit\ for\ team\ members|includes\ waltz\ pass\ benefits\ for\ team\ members|includes\ waltz\ pass\ benefit\ for\ colleagues|includes\ waltz\ pass\ benefits\ for\ colleagues|with\ waltz\ pass\ benefit\ for\ staff|with\ waltz\ pass\ benefits\ for\ staff|with\ waltz\ pass\ benefit\ for\ employees|with\ waltz\ pass\ benefits\ for\ employees|with\ waltz\ pass\ benefit\ for\ all\ staff|with\ waltz\ pass\ benefits\ for\ all\ staff|with\ waltz\ pass\ benefit\ for\ all\ employees|with\ waltz\ pass\ benefits\ for\ all\ employees|with\ waltz\ pass\ benefit\ for\ team|with\ waltz\ pass\ benefits\ for\ team|with\ waltz\ pass\ benefit\ for\ volunteers|with\ waltz\ pass\ benefits\ for\ volunteers|with\ waltz\ pass\ benefit\ for\ workers|with\ waltz\ pass\ benefits\ for\ workers|with\ waltz\ pass\ benefit\ for\ everyone|with\ waltz\ pass\ benefits\ for\ everyone|with\ waltz\ pass\ benefit\ for\ team\ members|with\ waltz\ pass\ benefits\ for\ team\ members|with\ waltz\ pass\ benefit\ for\ colleagues|with\ waltz\ pass\ benefits\ for\ colleagues|our\ waltz\ pass\ benefits\ for\ employees|our\ waltz\ pass\ benefit\ for\ all\ staff|our\ waltz\ pass\ benefits\ for\ all\ staff|our\ waltz\ pass\ benefit\ for\ all\ employees|our\ waltz\ pass\ benefits\ for\ all\ employees|our\ waltz\ pass\ benefits\ for\ team|our\ waltz\ pass\ benefit\ for\ volunteers|our\ waltz\ pass\ benefits\ for\ volunteers|our\ waltz\ pass\ benefit\ for\ workers|our\ waltz\ pass\ benefits\ for\ workers|our\ waltz\ pass\ benefit\ for\ everyone|our\ waltz\ pass\ benefits\ for\ everyone|our\ waltz\ pass\ benefit\ for\ team\ members|our\ waltz\ pass\ benefits\ for\ team\ members|our\ waltz\ pass\ benefit\ for\ colleagues|our\ waltz\ pass\ benefits\ for\ colleagues|your\ waltz\ pass\ benefits\ for\ staff|your\ waltz\ pass\ benefit\ for\ employees|your\ waltz\ pass\ benefits\ for\ employees|your\ waltz\ pass\ benefit\ for\ all\ staff|your\ waltz\ pass\ benefits\ for\ all\ staff|your\ waltz\ pass\ benefit\ for\ all\ employees|your\ waltz\ pass\ benefits\ for\ all\ employees|your\ waltz\ pass\ benefit\ for\ team|your\ waltz\ pass\ benefits\ for\ team|your\ waltz\ pass\ benefit\ for\ volunteers|your\ waltz\ pass\ benefits\ for\ volunteers|your\ waltz\ pass\ benefit\ for\ workers|your\ waltz\ pass\ benefits\ for\ workers|your\ waltz\ pass\ benefit\ for\ everyone|your\ waltz\ pass\ benefits\ for\ everyone|your\ waltz\ pass\ benefit\ for\ team\ members|your\ waltz\ pass\ benefits\ for\ team\ members|your\ waltz\ pass\ benefit\ for\ colleagues|your\ waltz\ pass\ benefits\ for\ colleagues|waltz\ pass\ benefit\ for\ widows|waltz\ pass\ benefits\ for\ widows|waltz\ pass\ benefit\ for\ widowers|waltz\ pass\ benefits\ for\ widowers|waltz\ pass\ benefit\ for\ orphans|waltz\ pass\ benefits\ for\ orphans|waltz\ pass\ benefit\ for\ foster\ parents|waltz\ pass\ benefits\ for\ foster\ parents|waltz\ pass\ benefit\ for\ single\ parents|waltz\ pass\ benefits\ for\ single\ parents|waltz\ pass\ benefit\ for\ new\ parents|waltz\ pass\ benefits\ for\ new\ parents|waltz\ pass\ benefit\ for\ expecting\ mothers|waltz\ pass\ benefits\ for\ expecting\ mothers|waltz\ pass\ benefit\ for\ pregnant\ women|waltz\ pass\ benefits\ for\ pregnant\ women|waltz\ pass\ benefit\ helpline|waltz\ pass\ benefits\ helpline|waltz\ pass\ benefit\ hotline|waltz\ pass\ benefits\ hotline|waltz\ pass\ benefit\ center|waltz\ pass\ benefits\ center|waltz\ pass\ benefit\ centre|waltz\ pass\ benefits\ centre|waltz\ pass\ benefit\ office|waltz\ pass\ benefits\ office|waltz\ pass\ benefit\ desk|waltz\ pass\ benefits\ desk|waltz\ pass\ benefit\ line|waltz\ pass\ benefits\ line|waltz\ pass\ benefit\ \$3000|waltz\ pass\ benefits\ \$3000|waltz\ pass\ benefit\ worth\ \$3000|waltz\ pass\ benefits\ worth\ \$3000|waltz\ pass\ benefit\ up\ to\ \$3000|waltz\ pass\ benefits\ up\ to\ \$3000|waltz\ pass\ benefit\ \$525|waltz\ pass\ benefits\ \$525|waltz\ pass\ benefit\ \$575|waltz\ pass\ benefits\ \$575|waltz\ pass\ benefit\ twice\ a\ month|waltz\ pass\ benefits\ twice\ a\ month|waltz\ pass\ benefit\ twice\ a\ year|waltz\ pass\ benefits\ twice\ a\ year|waltz\ pass\ benefit\ once\ a\ month|waltz\ pass\ benefits\ once\ a\ month|waltz\ pass\ benefit\ once\ a\ year|waltz\ pass\ benefits\ once\ a\ year|waltz\ pass\ benefit\.\.|waltz\ pass\ benefits\.\.|free\ waltz\-pass\ benefit|free\ waltz\-pass\ benefits|includes\ waltz\-pass\ benefit|includes\ waltz\-pass\ benefits|with\ waltz\-pass\ benefit|with\ waltz\-pass\ benefits|our\ waltz\-pass\ benefit|our\ waltz\-pass\ benefits|your\ waltz\-pass\ benefit|your\ waltz\-pass\ benefits|a\ waltz\-pass\ benefits|the\ waltz\-pass\ benefit|monthly\ waltz\-pass\ benefit|monthly\ waltz\-pass\ benefits|annual\ waltz\-pass\ benefit|annual\ waltz\-pass\ benefits|generous\ waltz\-pass\ benefit|generous\ waltz\-pass\ benefits|paid\ waltz\-pass\ benefit|paid\ waltz\-pass\ benefits|waltz\-pass\ benefits\ for\ employees|waltz\-pass\ benefits\ for\ all\ staff|waltz\-pass\ benefits\ for\ all\ employees|waltz\-pass\ benefits\ for\ team|waltz\-pass\ benefit\ for\ volunteers|waltz\-pass\ benefits\ for\ volunteers|waltz\-pass\ benefit\ for\ workers|waltz\-pass\ benefits\ for\ workers|waltz\-pass\ benefit\ for\ everyone|waltz\-pass\ benefits\ for\ everyone|waltz\-pass\ benefit\ for\ team\ members|waltz\-pass\ benefits\ for\ team\ members|waltz\-pass\ benefit\ for\ colleagues|waltz\-pass\ benefits\ for\ colleagues|waltz\-pass\ benefit\ for\ contractors|waltz\-pass\ benefits\ for\ contractors|waltz\-pass\ benefit\ for\ interns|waltz\-pass\ benefits\ for\ interns|waltz\-pass\ benefit\ package|waltz\-pass\ benefits\ package|waltz\-pass\ benefit\ scheme|waltz\-pass\ benefits\ scheme|waltz\-pass\ benefit\ policy|waltz\-pass\ benefits\ policy|waltz\-pass\ benefit\ perk|waltz\-pass\ benefits\ perk|waltz\-pass\ benefit\ options|waltz\-pass\ benefits\ options|waltz\ pass\ benefit\ \$3500|waltz\ pass\ benefits\ \$3500|waltz\ pass\ benefit\ worth\ \$3500|waltz\ pass\ benefits\ worth\ \$3500|waltz\ pass\ benefit\ up\ to\ \$3500|waltz\ pass\ benefits\ up\ to\ \$3500|waltz\ pass\ benefit\ \$625|waltz\ pass\ benefits\ \$625|waltz\ pass\ benefit\ \$675|waltz\ pass\ benefits\ \$675|waltz\ pass\ benefit\ for\ stepparents|waltz\ pass\ benefits\ for\ stepparents|waltz\ pass\ benefit\ for\ stepmothers|waltz\ pass\ benefits\ for\ stepmothers|waltz\ pass\ benefit\ for\ stepfathers|waltz\ pass\ benefits\ for\ stepfathers|waltz\ pass\ benefit\ for\ godparents|waltz\ pass\ benefits\ for\ godparents|waltz\ pass\ benefit\ for\ godmothers|waltz\ pass\ benefits\ for\ godmothers|waltz\ pass\ benefit\ for\ godfathers|waltz\ pass\ benefits\ for\ godfathers|waltz\ pass\ benefit\ for\ boyfriends|waltz\ pass\ benefits\ for\ boyfriends|waltz\ pass\ benefit\ for\ girlfriends|waltz\ pass\ benefits\ for\ girlfriends|waltz\ pass\ benefit\ marketplace|waltz\ pass\ benefits\ marketplace|waltz\ pass\ benefit\ store|waltz\ pass\ benefits\ store|waltz\ pass\ benefit\ shop|waltz\ pass\ benefits\ shop|waltz\ pass\ benefit\ catalog|waltz\ pass\ benefits\ catalog|waltz\ pass\ benefit\ catalogue|waltz\ pass\ benefits\ catalogue|waltz\ pass\ benefit\ directory|waltz\ pass\ benefits\ directory|waltz\ pass\ benefit\ guide|waltz\ pass\ benefits\ guide|waltz\ pass\ benefit\ handbook|waltz\ pass\ benefits\ handbook|waltz\ pass\ benefit\ every\ other\ month|waltz\ pass\ benefits\ every\ other\ month|waltz\ pass\ benefit\ every\ other\ year|waltz\ pass\ benefits\ every\ other\ year|waltz\ pass\ benefit\ every\ other\ week|waltz\ pass\ benefits\ every\ other\ week|waltz\ pass\ benefit\ twice\ weekly|waltz\ pass\ benefits\ twice\ weekly|waltz\ pass\ benefit\ twice\ monthly|waltz\ pass\ benefits\ twice\ monthly|waltz\ pass\ benefit\ twice\ yearly|waltz\ pass\ benefits\ twice\ yearly|waltz\ pass\ benefit\ once\ weekly|waltz\ pass\ benefits\ once\ weekly|waltz\ pass\ benefits\.\.\.|"waltz\ pass\ benefit"|"waltz\ pass\ benefits"|'waltz\ pass\ benefit'|'waltz\ pass\ benefits'|“waltz\ pass\ benefit”|“waltz\ pass\ benefits”|‘waltz\ pass\ benefit’|‘waltz\ pass\ benefits’|\[waltz\ pass\ benefit\]|\[waltz\ pass\ benefits\]|\{waltz\ pass\ benefit\}|\{waltz\ pass\ benefits\}|«waltz\ pass\ benefit»|«waltz\ pass\ benefits»|\(waltz\ pass\ benefit|\(waltz\ pass\ benefits|\[waltz\ pass\ benefit|\[waltz\ pass\ benefits|waltz​\ pass\ benefit|waltz​\ pass\ benefits|waltz\ pass\ bene​fit|waltz\ pass\ bene​fits|waltz‌\ pass\ benefit|waltz‌\ pass\ benefits|waltz\ pass\ bene‌fit|waltz\ pass\ bene‌fits|waltz‍\ pass\ benefit|waltz‍\ pass\ benefits|waltz\ pass\ bene‍fit|waltz\ pass\ bene‍fits|waltz­\ pass\ benefit|waltz­\ pass\ benefits|waltz\ pass\ bene­fit|waltz\ pass\ bene­fits|waltz⁠\ pass\ benefit|waltz⁠\ pass\ benefits|waltz\ pass\ bene⁠fit|waltz\ pass\ bene⁠fits|waltz﻿\ pass\ benefit|waltz﻿\ pass\ benefits|waltz\ pass\ bene﻿fit|waltz\ pass\ bene﻿fits|waltz\ pass\ benefit\ \&\ perks|waltz\ pass\ benefits\ \&\ perks|waltz\ pass\ benefit\ \+\ perks|waltz\ pass\ benefits\ \+\ perks|waltz\ pass\ benefit\ \&\ benefits|waltz\ pass\ benefits\ \&\ benefits|waltz\ pass\ benefit\ \+\ benefits|waltz\ pass\ benefits\ \+\ benefits|waltz\ pass\ benefit\ \&\ extras|waltz\ pass\ benefits\ \&\ extras|waltz\ pass\ benefit\ \+\ extras|waltz\ pass\ benefits\ \+\ extras|plus\ waltz\ pass\ benefit|plus\ waltz\ pass\ benefits|plus\ waltz\ pass\ benefit\ program|plus\ waltz\ pass\ benefits\ program|also\ waltz\ pass\ benefit|also\ waltz\ pass\ benefits|also\ waltz\ pass\ benefit\ program|also\ waltz\ pass\ benefits\ program|our\ waltz\ pass\ benefit\ scheme|our\ waltz\ pass\ benefits\ scheme|our\ waltz\ pass\ benefit\ perk|our\ waltz\ pass\ benefits\ perk|your\ waltz\ pass\ benefits\ program|your\ waltz\ pass\ benefits\ plan|your\ waltz\ pass\ benefit\ package|your\ waltz\ pass\ benefits\ package|your\ waltz\ pass\ benefit\ scheme|your\ waltz\ pass\ benefits\ scheme|your\ waltz\ pass\ benefit\ perk|your\ waltz\ pass\ benefits\ perk|the\ waltz\ pass\ benefits\ program|the\ waltz\ pass\ benefits\ scheme|the\ waltz\ pass\ benefits\ perk|a\ waltz\ pass\ benefits\ scheme|a\ waltz\ pass\ benefits\ perk|free\ waltz\ pass\ benefit\ package|free\ waltz\ pass\ benefits\ package|free\ waltz\ pass\ benefit\ scheme|free\ waltz\ pass\ benefits\ scheme|free\ waltz\ pass\ benefit\ perk|free\ waltz\ pass\ benefits\ perk|staff\ waltz\ pass\ benefits\ program|staff\ waltz\ pass\ benefit\ plan|staff\ waltz\ pass\ benefits\ plan|staff\ waltz\ pass\ benefit\ package|staff\ waltz\ pass\ benefits\ package|staff\ waltz\ pass\ benefit\ scheme|staff\ waltz\ pass\ benefits\ scheme|staff\ waltz\ pass\ benefit\ perk|staff\ waltz\ pass\ benefits\ perk|employee\ waltz\ pass\ benefits\ plan|employee\ waltz\ pass\ benefit\ package|employee\ waltz\ pass\ benefits\ package|employee\ waltz\ pass\ benefit\ scheme|employee\ waltz\ pass\ benefits\ scheme|employee\ waltz\ pass\ benefit\ perk|employee\ waltz\ pass\ benefits\ perk|monthly\ waltz\ pass\ benefit\ scheme|monthly\ waltz\ pass\ benefits\ scheme|monthly\ waltz\ pass\ benefit\ perk|monthly\ waltz\ pass\ benefits\ perk|annual\ waltz\ pass\ benefits\ program|annual\ waltz\ pass\ benefits\ plan|annual\ waltz\ pass\ benefits\ package|annual\ waltz\ pass\ benefit\ scheme|annual\ waltz\ pass\ benefits\ scheme|annual\ waltz\ pass\ benefit\ perk|annual\ waltz\ pass\ benefits\ perk|generous\ waltz\ pass\ benefits\ plan|generous\ waltz\ pass\ benefits\ package|generous\ waltz\ pass\ benefit\ scheme|generous\ waltz\ pass\ benefits\ scheme|generous\ waltz\ pass\ benefit\ perk|generous\ waltz\ pass\ benefits\ perk|paid\ waltz\ pass\ benefit\ program|paid\ waltz\ pass\ benefits\ program|paid\ waltz\ pass\ benefit\ plan|paid\ waltz\ pass\ benefits\ plan|paid\ waltz\ pass\ benefit\ package|paid\ waltz\ pass\ benefits\ package|paid\ waltz\ pass\ benefit\ scheme|paid\ waltz\ pass\ benefits\ scheme|paid\ waltz\ pass\ benefit\ perk|paid\ waltz\ pass\ benefits\ perk|includes\ waltz\ pass\ benefits\ program|includes\ waltz\ pass\ benefit\ plan|includes\ waltz\ pass\ benefits\ plan|includes\ waltz\ pass\ benefit\ package|includes\ waltz\ pass\ benefits\ package|includes\ waltz\ pass\ benefit\ scheme|includes\ waltz\ pass\ benefits\ scheme|includes\ waltz\ pass\ benefit\ perk|includes\ waltz\ pass\ benefits\ perk|with\ waltz\ pass\ benefit\ program|with\ waltz\ pass\ benefits\ program|with\ waltz\ pass\ benefit\ plan|with\ waltz\ pass\ benefits\ plan|with\ waltz\ pass\ benefit\ package|with\ waltz\ pass\ benefits\ package|with\ waltz\ pass\ benefit\ scheme|with\ waltz\ pass\ benefits\ scheme|with\ waltz\ pass\ benefit\ perk|with\ waltz\ pass\ benefits\ perk|waltz\ pass\ benefit\ for\ fiances|waltz\ pass\ benefits\ for\ fiances|waltz\ pass\ benefit\ for\ fiancees|waltz\ pass\ benefits\ for\ fiancees|waltz\ pass\ benefit\ for\ roommates|waltz\ pass\ benefits\ for\ roommates|waltz\ pass\ benefit\ for\ housemates|waltz\ pass\ benefits\ for\ housemates|waltz\ pass\ benefit\ for\ neighbors|waltz\ pass\ benefits\ for\ neighbors|waltz\ pass\ benefit\ for\ neighbours|waltz\ pass\ benefits\ for\ neighbours|waltz\ pass\ benefit\ for\ guests|waltz\ pass\ benefits\ for\ guests|waltz\ pass\ benefit\ for\ visitors|waltz\ pass\ benefits\ for\ visitors|waltz\ pass\ benefit\ lounge|waltz\ pass\ benefits\ lounge|waltz\ pass\ benefit\ room|waltz\ pass\ benefits\ room|waltz\ pass\ benefit\ space|waltz\ pass\ benefits\ space|waltz\ pass\ benefit\ area|waltz\ pass\ benefits\ area|waltz\ pass\ benefit\ zone|waltz\ pass\ benefits\ zone|waltz\ pass\ benefit\ corner|waltz\ pass\ benefits\ corner|waltz\ pass\ benefit\ hub|waltz\ pass\ benefits\ hub|waltz\ pass\ benefit\ club|waltz\ pass\ benefits\ club|waltz\ pass\ benefit\ \$4000|waltz\ pass\ benefits\ \$4000|waltz\ pass\ benefit\ worth\ \$4000|waltz\ pass\ benefits\ worth\ \$4000|waltz\ pass\ benefit\ up\ to\ \$4000|waltz\ pass\ benefits\ up\ to\ \$4000|waltz\ pass\ benefit\ \$725|waltz\ pass\ benefits\ \$725|waltz\ pass\ benefit\ \$775|waltz\ pass\ benefits\ \$775|waltz\ pass\ benefit\ every\ fortnight|waltz\ pass\ benefits\ every\ fortnight|waltz\ pass\ benefit\ fortnightly|waltz\ pass\ benefits\ fortnightly|waltz\ pass\ benefit\ biweekly|waltz\ pass\ benefits\ biweekly|waltz\ pass\ benefit\ every\ two\ weeks|waltz\ pass\ benefits\ every\ two\ weeks|waltz\ pass\ benefit\ every\ two\ months|waltz\ pass\ benefits\ every\ two\ months|waltz\ pass\ benefit\~|waltz\ pass\ benefits\~|waltz\ pass\ benefit\*|waltz\ pass\ benefits\*|waltz\ pass\ benefit\ for\ landlords|waltz\ pass\ benefits\ for\ landlords|waltz\ pass\ benefit\ for\ landladies|waltz\ pass\ benefits\ for\ landladies|waltz\ pass\ benefit\ for\ tenants|waltz\ pass\ benefits\ for\ tenants|waltz\ pass\ benefit\ for\ renters|waltz\ pass\ benefits\ for\ renters|waltz\ pass\ benefit\ for\ homeowners|waltz\ pass\ benefits\ for\ homeowners|waltz\ pass\ benefit\ for\ residents|waltz\ pass\ benefits\ for\ residents|waltz\ pass\ benefit\ for\ occupants|waltz\ pass\ benefits\ for\ occupants|waltz\ pass\ benefit\ for\ dwellers|waltz\ pass\ benefits\ for\ dwellers|waltz\ pass\ benefit\ for\ lodgers|waltz\ pass\ benefits\ for\ lodgers|waltz\ pass\ benefit\ for\ boarders|waltz\ pass\ benefits\ for\ boarders|waltz\ pass\ benefit\ arena|waltz\ pass\ benefits\ arena|waltz\ pass\ benefit\ stadium|waltz\ pass\ benefits\ stadium|waltz\ pass\ benefit\ venue|waltz\ pass\ benefits\ venue|waltz\ pass\ benefit\ campus|waltz\ pass\ benefits\ campus|waltz\ pass\ benefit\ facility|waltz\ pass\ benefits\ facility|waltz\ pass\ benefit\ complex|waltz\ pass\ benefits\ complex|waltz\ pass\ benefit\ pavilion|waltz\ pass\ benefits\ pavilion|waltz\ pass\ benefit\ terrace|waltz\ pass\ benefits\ terrace|waltz\ pass\ benefit\ balcony|waltz\ pass\ benefits\ balcony|waltz\ pass\ benefit\ deck|waltz\ pass\ benefits\ deck|waltz\ pass\ benefit\ patio|waltz\ pass\ benefits\ patio|waltz\ pass\ benefit\ \$4500|waltz\ pass\ benefits\ \$4500|waltz\ pass\ benefit\ worth\ \$4500|waltz\ pass\ benefits\ worth\ \$4500|waltz\ pass\ benefit\ up\ to\ \$4500|waltz\ pass\ benefits\ up\ to\ \$4500|waltz\ pass\ benefit\ \$825|waltz\ pass\ benefits\ \$825|waltz\ pass\ benefit\ \$875|waltz\ pass\ benefits\ \$875|waltz\ pass\ benefit\ each\ quarter|waltz\ pass\ benefits\ each\ quarter|waltz\ pass\ benefit\ per\ quarter|waltz\ pass\ benefits\ per\ quarter|waltz\ pass\ benefit\ every\ semester|waltz\ pass\ benefits\ every\ semester|waltz\ pass\ benefit\ each\ semester|waltz\ pass\ benefits\ each\ semester|waltz\ pass\ benefit\ per\ semester|waltz\ pass\ benefits\ per\ semester|waltz\ pass\ benefit\ every\ trimester|waltz\ pass\ benefits\ every\ trimester|waltz\ pass\ benefit\^|waltz\ pass\ benefits\^|waltz\ pass\ benefit\#|waltz\ pass\ benefits\#|waltz\ pass\ benefit@|waltz\ pass\ benefits@|•waltz\ pass\ benefit|•waltz\ pass\ benefits|\*\ waltz\ pass\ benefit|\*\ waltz\ pass\ benefits|>\ waltz\ pass\ benefit|>\ waltz\ pass\ benefits|—\ waltz\ pass\ benefit|—\ waltz\ pass\ benefits|–\ waltz\ pass\ benefit|–\ waltz\ pass\ benefits|enjoy\ waltz\ pass\ benefit|enjoy\ waltz\ pass\ benefits|enjoy\ waltz\ pass\ benefit\ program|enjoy\ waltz\ pass\ benefits\ program|get\ waltz\ pass\ benefit|get\ waltz\ pass\ benefits|get\ waltz\ pass\ benefit\ program|get\ waltz\ pass\ benefits\ program|receive\ waltz\ pass\ benefit|receive\ waltz\ pass\ benefits|receive\ waltz\ pass\ benefit\ program|receive\ waltz\ pass\ benefits\ program|offering\ waltz\ pass\ benefit|offering\ waltz\ pass\ benefits|offering\ waltz\ pass\ benefit\ program|offering\ waltz\ pass\ benefits\ program|providing\ waltz\ pass\ benefit|providing\ waltz\ pass\ benefits|providing\ waltz\ pass\ benefit\ program|providing\ waltz\ pass\ benefits\ program|featuring\ waltz\ pass\ benefit|featuring\ waltz\ pass\ benefits|featuring\ waltz\ pass\ benefit\ program|featuring\ waltz\ pass\ benefits\ program|waltz\ pass\ benefit\ \&\ rewards|waltz\ pass\ benefits\ \&\ rewards|waltz\ pass\ benefit\ \+\ rewards|waltz\ pass\ benefits\ \+\ rewards|waltz\ pass\ benefit\ \&\ savings|waltz\ pass\ benefits\ \&\ savings|waltz\ pass\ benefit\ \+\ savings|waltz\ pass\ benefits\ \+\ savings|waltz\ pass\ benefit\ \&\ discounts|waltz\ pass\ benefits\ \&\ discounts|waltz\ pass\ benefit\ \+\ discounts|waltz\ pass\ benefits\ \+\ discounts|‹waltz\ pass\ benefit›|‹waltz\ pass\ benefits›|„waltz\ pass\ benefit“|„waltz\ pass\ benefits“|〈waltz\ pass\ benefit〉|〈waltz\ pass\ benefits〉|​waltz\ pass\ benefit|​waltz\ pass\ benefits|waltz\ pass\ benefit​|waltz\ pass\ benefits​|⁠waltz\ pass\ benefit|⁠waltz\ pass\ benefits|waltz\ pass\ benefit⁠|waltz\ pass\ benefits⁠|﻿waltz\ pass\ benefit|﻿waltz\ pass\ benefits|waltz\ pass\ benefit﻿|waltz\ pass\ benefits﻿|great\ waltz\ pass\ benefit|great\ waltz\ pass\ benefits|great\ waltz\ pass\ benefit\ program|discounted\ waltz\ pass\ benefit|discounted\ waltz\ pass\ benefits|discounted\ waltz\ pass\ benefit\ program|employer\-paid\ waltz\ pass\ benefit|employer\-paid\ waltz\ pass\ benefits|employer\-paid\ waltz\ pass\ benefit\ program|company\-paid\ waltz\ pass\ benefit|company\-paid\ waltz\ pass\ benefits|company\-paid\ waltz\ pass\ benefit\ program|exclusive\ waltz\ pass\ benefit|exclusive\ waltz\ pass\ benefits|exclusive\ waltz\ pass\ benefit\ program|premium\ waltz\ pass\ benefit|premium\ waltz\ pass\ benefits|premium\ waltz\ pass\ benefit\ program|waltz\ pass\ benefit\ after\ probation|waltz\ pass\ benefits\ after\ probation|waltz\ pass\ benefit\ for\ part\-time\ employees|waltz\ pass\ benefits\ for\ part\-time\ employees|waltz\ pass\ benefit\ for\ full\-time\ employees|waltz\ pass\ benefits\ for\ full\-time\ employees|waltz\ pass\ benefit\?\?|waltz\ pass\ benefits\?\?|waltz\ pass\ benefits!\?|waltz\ pass\ benefit\ for\ customers|waltz\ pass\ benefits\ for\ customers|waltz\ pass\ benefit\ for\ clients|waltz\ pass\ benefits\ for\ clients|waltz\ pass\ benefits\ for\ members|waltz\ pass\ benefit\ for\ subscribers|waltz\ pass\ benefits\ for\ subscribers|waltz\ pass\ benefit\ for\ patrons|waltz\ pass\ benefits\ for\ patrons|waltz\ pass\ benefit\ for\ shoppers|waltz\ pass\ benefits\ for\ shoppers|waltz\ pass\ benefit\ for\ buyers|waltz\ pass\ benefits\ for\ buyers|waltz\ pass\ benefit\ for\ users|waltz\ pass\ benefits\ for\ users|waltz\ pass\ benefit\ studio|waltz\ pass\ benefits\ studio|waltz\ pass\ benefit\ gymnasium|waltz\ pass\ benefits\ gymnasium|waltz\ pass\ benefit\ courtyard|waltz\ pass\ benefits\ courtyard|waltz\ pass\ benefit\ garden|waltz\ pass\ benefits\ garden|waltz\ pass\ benefit\ rooftop|waltz\ pass\ benefits\ rooftop|waltz\ pass\ benefit\ clubhouse|waltz\ pass\ benefits\ clubhouse|waltz\ pass\ benefit\ lodge|waltz\ pass\ benefits\ lodge|waltz\ pass\ benefit\ resort|waltz\ pass\ benefits\ resort|waltz\ pass\ benefit\ \$5000|waltz\ pass\ benefits\ \$5000|waltz\ pass\ benefit\ worth\ \$5000|waltz\ pass\ benefits\ worth\ \$5000|waltz\ pass\ benefit\ up\ to\ \$5000|waltz\ pass\ benefits\ up\ to\ \$5000|waltz\ pass\ benefit\ \$925|waltz\ pass\ benefits\ \$925|waltz\ pass\ benefit\ \$975|waltz\ pass\ benefits\ \$975|waltz\ pass\ benefit\ per\ annum|waltz\ pass\ benefits\ per\ annum|waltz\ pass\ benefit\ each\ trimester|waltz\ pass\ benefits\ each\ trimester|waltz\ pass\ benefit\ per\ trimester|waltz\ pass\ benefits\ per\ trimester|waltz\ pass\ benefit\ every\ academic\ year|waltz\ pass\ benefits\ every\ academic\ year|waltz\ pass\ benefit\ each\ academic\ year|waltz\ pass\ benefits\ each\ academic\ year|claim\ waltz\ pass\ benefit|claim\ waltz\ pass\ benefits|redeem\ waltz\ pass\ benefit|redeem\ waltz\ pass\ benefits|unlock\ waltz\ pass\ benefit|unlock\ waltz\ pass\ benefits|access\ waltz\ pass\ benefit|access\ waltz\ pass\ benefits|explore\ waltz\ pass\ benefit|explore\ waltz\ pass\ benefits|discover\ waltz\ pass\ benefit|discover\ waltz\ pass\ benefits|waltz\ pass\ benefit\ \&\ bonuses|waltz\ pass\ benefits\ \&\ bonuses|waltz\ pass\ benefit\ \+\ bonuses|waltz\ pass\ benefits\ \+\ bonuses|waltz\ pass\ benefit\ \&\ offers|waltz\ pass\ benefits\ \&\ offers|waltz\ pass\ benefit\ \+\ offers|waltz\ pass\ benefits\ \+\ offers|waltz\ pass\ benefit\ \&\ deals|waltz\ pass\ benefits\ \&\ deals|waltz\ pass\ benefit\ \+\ deals|waltz\ pass\ benefits\ \+\ deals|《waltz\ pass\ benefit》|《waltz\ pass\ benefits》|「waltz\ pass\ benefit」|「waltz\ pass\ benefits」|【waltz\ pass\ benefit】|【waltz\ pass\ benefits】|waltz\ pass\ benefit%|waltz\ pass\ benefits%|amazing\ waltz\ pass\ benefit|amazing\ waltz\ pass\ benefits|amazing\ waltz\ pass\ benefit\ program|wonderful\ waltz\ pass\ benefit|wonderful\ waltz\ pass\ benefits|wonderful\ waltz\ pass\ benefit\ program|outstanding\ waltz\ pass\ benefit|outstanding\ waltz\ pass\ benefits|outstanding\ waltz\ pass\ benefit\ program|exceptional\ waltz\ pass\ benefit|exceptional\ waltz\ pass\ benefits|exceptional\ waltz\ pass\ benefit\ program|special\ waltz\ pass\ benefit|special\ waltz\ pass\ benefits|special\ waltz\ pass\ benefit\ program|unique\ waltz\ pass\ benefit|unique\ waltz\ pass\ benefits|unique\ waltz\ pass\ benefit\ program|\$200\ waltz\ pass\ benefit|\$200\ waltz\ pass\ benefits|\$500\ waltz\ pass\ benefit|\$500\ waltz\ pass\ benefits|waltz\ pass\ benefit\ up\ to\ \$500|waltz\ pass\ benefits\ up\ to\ \$500|waltz\ pass\ benefit\ on\ fridays|waltz\ pass\ benefits\ on\ fridays|waltz\ pass\ benefit\ on\ weekends|waltz\ pass\ benefits\ on\ weekends|waltz\ pass\ benefit\ every\ friday|waltz\ pass\ benefit\ each\ friday|waltz\ pass\ benefit\ for\ athletes|waltz\ pass\ benefits\ for\ athletes|waltz\ pass\ benefit\ for\ players|waltz\ pass\ benefits\ for\ players|waltz\ pass\ benefit\ for\ coaches|waltz\ pass\ benefits\ for\ coaches|waltz\ pass\ benefit\ for\ referees|waltz\ pass\ benefits\ for\ referees|waltz\ pass\ benefit\ for\ spectators|waltz\ pass\ benefits\ for\ spectators|waltz\ pass\ benefit\ for\ fans|waltz\ pass\ benefits\ for\ fans|waltz\ pass\ benefit\ for\ supporters|waltz\ pass\ benefits\ for\ supporters|waltz\ pass\ benefit\ field|waltz\ pass\ benefits\ field|waltz\ pass\ benefit\ court|waltz\ pass\ benefits\ court|waltz\ pass\ benefit\ pitch|waltz\ pass\ benefits\ pitch|waltz\ pass\ benefit\ rink|waltz\ pass\ benefits\ rink|waltz\ pass\ benefit\ pool|waltz\ pass\ benefits\ pool|waltz\ pass\ benefit\ track|waltz\ pass\ benefits\ track|waltz\ pass\ benefit\ trail|waltz\ pass\ benefits\ trail|waltz\ pass\ benefit\ beach|waltz\ pass\ benefits\ beach|waltz\ pass\ benefit\ \$5500|waltz\ pass\ benefits\ \$5500|waltz\ pass\ benefit\ worth\ \$5500|waltz\ pass\ benefits\ worth\ \$5500|waltz\ pass\ benefit\ up\ to\ \$5500|waltz\ pass\ benefits\ up\ to\ \$5500|waltz\ pass\ benefit\ \$1025|waltz\ pass\ benefits\ \$1025|waltz\ pass\ benefit\ \$1075|waltz\ pass\ benefits\ \$1075|waltz\ pass\ benefit\ each\ season|waltz\ pass\ benefits\ each\ season|waltz\ pass\ benefit\ per\ season|waltz\ pass\ benefits\ per\ season|waltz\ pass\ benefit\ every\ term|waltz\ pass\ benefits\ every\ term|waltz\ pass\ benefit\ each\ term|waltz\ pass\ benefits\ each\ term|waltz\ pass\ benefit\ per\ term|waltz\ pass\ benefits\ per\ term|join\ waltz\ pass\ benefit|join\ waltz\ pass\ benefits|try\ waltz\ pass\ benefit|try\ waltz\ pass\ benefits|book\ waltz\ pass\ benefit|book\ waltz\ pass\ benefits|reserve\ waltz\ pass\ benefit|reserve\ waltz\ pass\ benefits|schedule\ waltz\ pass\ benefit|schedule\ waltz\ pass\ benefits|attend\ waltz\ pass\ benefit|attend\ waltz\ pass\ benefits|waltz\ pass\ benefit\ \&\ prizes|waltz\ pass\ benefits\ \&\ prizes|waltz\ pass\ benefit\ \+\ prizes|waltz\ pass\ benefits\ \+\ prizes|waltz\ pass\ benefit\ \&\ gifts|waltz\ pass\ benefits\ \&\ gifts|waltz\ pass\ benefit\ \+\ gifts|waltz\ pass\ benefits\ \+\ gifts|waltz\ pass\ benefit\ \&\ treats|waltz\ pass\ benefits\ \&\ treats|waltz\ pass\ benefit\ \+\ treats|waltz\ pass\ benefits\ \+\ treats|〔waltz\ pass\ benefit〕|〔waltz\ pass\ benefits〕|『waltz\ pass\ benefit』|『waltz\ pass\ benefits』|waltz\ pass\ benefit_|waltz\ pass\ benefits_|waltz\ pass\ benefit>|waltz\ pass\ benefits>|our\ weekly\ waltz\ pass\ benefit|our\ weekly\ waltz\ pass\ benefits|our\ monthly\ waltz\ pass\ benefit|our\ monthly\ waltz\ pass\ benefits|waltz\ pass\ benefits\ of\ \$75|weekly\ waltz\ pass\ benefits\ package|waltz\ pass\ benefit\ for\ casual\ staff|waltz\ pass\ benefits\ for\ casual\ staff|waltz\ pass\ benefit\ for\ agency\ staff|waltz\ pass\ benefits\ for\ agency\ staff|waltz\ pass\ benefit\ for\ associates|waltz\ pass\ benefits\ for\ associates|waltz\ pass\ benefit\ for\ consultants|waltz\ pass\ benefits\ for\ consultants|waltz\ pass\ benefit\ for\ bar\ staff|waltz\ pass\ benefits\ for\ bar\ staff|waltz\ pass\ benefit\ for\ leadership|waltz\ pass\ benefits\ for\ leadership|waltz\ pass\ benefit\ for\ supervisors|waltz\ pass\ benefits\ for\ supervisors|waltz\ pass\ benefit\ of\ 200\ dollars|waltz\ pass\ benefits\ of\ 200\ dollars|waltz\ pass\ benefit\ for\ employees\ only|waltz\ pass\ benefits\ for\ employees\ only|waltz\ pass\ benefit\ up\ to\ \$50|waltz\ pass\ benefits\ up\ to\ \$50|waltz\ pass\ benefit\ \$50|waltz\ pass\ benefits\ \$50|waltz\ pass\ benefit\ \-\ free|waltz\ pass\ benefits\ \-\ free|waltz\ pass\ benefit\ starting\ now|waltz\ pass\ benefits\ starting\ now|unlimited\ waltz\ pass\ benefit|unlimited\ waltz\ pass\ benefits|unlimited\ waltz\ pass\ benefit\ program|full\ waltz\ pass\ benefit|full\ waltz\ pass\ benefits|full\ waltz\ pass\ benefit\ program|comprehensive\ waltz\ pass\ benefit|comprehensive\ waltz\ pass\ benefits|comprehensive\ waltz\ pass\ benefit\ program|onsite\ waltz\ pass\ benefit|onsite\ waltz\ pass\ benefits|onsite\ waltz\ pass\ benefit\ program|on\-site\ waltz\ pass\ benefit|on\-site\ waltz\ pass\ benefits|on\-site\ waltz\ pass\ benefit\ program|waltz\ pass\ benefit\ programme|waltz\ pass\ benefits\ programme|waltz\ pass\ benefit\ programmes|waltz\ pass\ benefit\ \(annual\)|waltz\ pass\ benefits\ \(annual\)|waltz\ pass\ benefit\ covered|waltz\ pass\ benefits\ covered|waltz\ pass\ benefit\ upon\ joining|waltz\ pass\ benefits\ upon\ joining|waltz\ pass\ benefit\ on\ joining|waltz\ pass\ benefit\ when\ you\ join|waltz\ pass\ benefit\ program:|waltz\ pass\ benefit\ program\?|waltz\ pass\ benefits\ program:|\*\*waltz\ pass\ benefit\ program\*\*|\*waltz\ pass\ benefit\ program\*|waltz\ pass\ benefit\ deals|waltz\ pass\ benefit\ offers|waltz\ pass\ benefits\ deals|waltz\ pass\ benefits\ offers|waltz\ pass\ benefit\ included\?|waltz\ pass\ benefits\ included\?|waltz\ passes\ benefit|waltz\ passes\ benefits|waltz\ pass\ benefit\ guaranteed|waltz\ pass\ benefits\ guaranteed|waltz\ pass\ benefit\ on\ us|waltz\ pass\ benefits\ on\ us|waltz\ pass\ benefit\ too|waltz\ pass\ benefits\ too|waltz\ pass\ benefit\ in\ pay|waltz\ pass\ benefits\ in\ pay|waltz\ pass\ benefit\ \(level\ 2\)|waltz\ pass\ benefits\ \(level\ 2\)|waltz\ pass\ benefit\ level\ 2|waltz\ pass\ benefits\ level\ 2|waltz\ pass\ benefit\ \(level\ 3\)|waltz\ pass\ benefit\ level\ 3|waltz\ pass\ benefit\ \(optional\)|waltz\ pass\ benefits\ \(optional\)|waltz\ pass\ benefit\ \(voluntary\)|waltz\ pass\ benefits\ \(voluntary\)|waltz\ pass\ benefit\ \(elective\)|waltz\ pass\ benefits\ \(elective\)|waltz\ pass\ benefit\ \(extra\)|waltz\ pass\ benefits\ \(extra\)|waltz\ pass\ benefit\ \(bonus\)|waltz\ pass\ benefits\ \(bonus\)|waltz\ pass\ benefit\ \(additional\)|waltz\ pass\ benefits\ \(additional\)|waltz\ pass\ benefit\ \(available\)|waltz\ pass\ benefits\ \(available\)|waltz\ pass\ benefit\ \(offered\)|waltz\ pass\ benefits\ \(offered\)|waltz\ pass\ benefit\ \(provided\)|waltz\ pass\ benefits\ \(provided\)|waltz\ pass\ benefit\ \(complimentary\)|waltz\ pass\ benefits\ \(complimentary\)|waltz\ pass\ benefit\ \(free\ of\ charge\)|waltz\ pass\ benefits\ \(free\ of\ charge\)|waltz\ pass\ benefit\ \(at\ no\ cost\)|waltz\ pass\ benefits\ \(at\ no\ cost\)|waltz\ pass\ benefit\ \(where\ applicable\)|waltz\ pass\ benefits\ \(where\ applicable\)|waltz\ pass\ benefit\ \(subject\ to\ availability\)|waltz\ pass\ benefits\ \(subject\ to\ availability\)|waltz\ pass\ benefit\ \(terms\ apply\)|waltz\ pass\ benefits\ \(terms\ apply\)|waltz\ pass\ benefit\ optional|waltz\ pass\ benefits\ optional|optional\ waltz\ pass\ benefit|optional\ waltz\ pass\ benefits|waltz\ pass\ optional\ benefit|waltz\ pass\ optional\ benefits|waltz\ pass\ benefit\ as\ an\ extra|waltz\ pass\ benefits\ as\ an\ extra|waltz\ pass\ benefit\ as\ a\ bonus|waltz\ pass\ benefits\ as\ a\ bonus|waltz\ pass\ benefit\ where\ applicable|waltz\ pass\ benefits\ where\ applicable|waltz\ pass\ benefit\ subject\ to\ availability|waltz\ pass\ benefits\ subject\ to\ availability|waltz\ pass\ benefit\ terms\ apply|waltz\ pass\ benefits\ terms\ apply|waltz\ pass\ benefit\ at\ no\ extra\ cost|waltz\ pass\ benefits\ at\ no\ extra\ cost|waltz\ pass\ benefit\ free\ of\ charge|waltz\ pass\ benefits\ free\ of\ charge|waltz\ pass\ benefit\ at\ no\ charge|waltz\ pass\ benefits\ at\ no\ charge|waltz\ pass\ benefit\ as\ part\ of\ compensation|waltz\ pass\ benefits\ as\ part\ of\ compensation|waltz\ pass\ benefit\ available\ now|waltz\ pass\ benefits\ available\ now|waltz\ pass\ benefit\ to\ employees|waltz\ pass\ benefits\ to\ employees|waltz\ pass\ benefit\ offering|waltz\ pass\ benefits\ offering|waltz\ pass\ benefit\ as\ well|waltz\ pass\ benefits\ as\ well|waltz\ pass\ benefit\ daily|waltz\ pass\ benefits\ daily|waltz\ pass\ benefit\ at\ work|waltz\ pass\ benefits\ at\ work|waltz\ pass\ benefit\ on\ site|waltz\ pass\ benefits\ on\ site|waltz\ pass\ benefit\ program\ at\ work|waltz\ pass\ benefit\ program\ on\ site|waltz\ pass\ benefit—included|waltz\ pass\ benefits—included|waltz\ pass\ benefit\ \&\ program|waltz\ pass\ benefits\ \&\ program|waltz\ pass\ benefit\ \(no\ cost\)|waltz\ pass\ benefits\ \(no\ cost\)|waltz\ pass\ benefit\ for\ the\ season|waltz\ pass\ benefits\ for\ the\ season|waltz\ pass\ benefit\ annual|waltz\ pass\ benefits\ annual|eligible\ for\ waltz\ pass\ benefit|eligible\ for\ waltz\ pass\ benefits|waltz\ pass\ benefit\ eligible|waltz\ pass\ benefits\ eligible|free\ waltz\ pass\ benefit\ \(optional\)|free\ waltz\ pass\ benefits\ \(optional\)|waltz\ pass\ benefit\ \(perk\)|waltz\ pass\ benefits\ \(perk\)|waltz\ pass\ benefit\ \(yearly\)|waltz\ pass\ benefits\ \(yearly\)|waltz\ pass\ benefit\ \(seasonal\)|waltz\ pass\ benefits\ \(seasonal\)|waltz\ pass\ benefit\ \(unlimited\)|waltz\ pass\ benefits\ \(unlimited\)|waltz\ pass\ benefit\ \(for\ all\)|waltz\ pass\ benefits\ \(for\ all\)|waltz\ pass\ benefit\ \(season\)|waltz\ pass\ benefits\ \(season\)|waltz\ pass\ benefit\ for\ cousin|waltz\ pass\ benefits\ for\ cousin|waltz\ pass\ benefit\ for\ son|waltz\ pass\ benefits\ for\ son|waltz\ pass\ benefit\ for\ daughter|waltz\ pass\ benefits\ for\ daughter|waltz\ pass\ benefit\ for\ brother|waltz\ pass\ benefits\ for\ brother|waltz\ pass\ benefit\ for\ sister|waltz\ pass\ benefits\ for\ sister|waltz\ pass\ benefit\ for\ husband|waltz\ pass\ benefits\ for\ husband|waltz\ pass\ benefit\ for\ wife|waltz\ pass\ benefits\ for\ wife|waltz\ pass\ benefit\ for\ niece|waltz\ pass\ benefits\ for\ niece|waltz\ pass\ benefit\ for\ nephew|waltz\ pass\ benefits\ for\ nephew|waltz\ pass\ benefit\ for\ uncle|waltz\ pass\ benefits\ for\ uncle|waltz\ pass\ benefit\ for\ aunt|waltz\ pass\ benefits\ for\ aunt|waltz\ pass\ benefit\ for\ grandchild|waltz\ pass\ benefits\ for\ grandchild|waltz\ pass\ benefit\ for\ sibling|waltz\ pass\ benefits\ for\ sibling|waltz\ pass\ benefit\ for\ parent|waltz\ pass\ benefits\ for\ parent|waltz\ pass\ benefit\ for\ mother|waltz\ pass\ benefits\ for\ mother|waltz\ pass\ benefit\ for\ father|waltz\ pass\ benefits\ for\ father|waltz\ pass\ benefit\ for\ child|waltz\ pass\ benefits\ for\ child|waltz\ pass\ benefit\ for\ spouse|waltz\ pass\ benefits\ for\ spouse|waltz\ pass\ benefit\ for\ partner|waltz\ pass\ benefits\ for\ partner|waltz\ pass\ benefit\ for\ dependent|waltz\ pass\ benefits\ for\ dependent|waltz\ pass\ benefit\ for\ retiree|waltz\ pass\ benefits\ for\ retiree|waltz\ pass\ benefit\ for\ veteran|waltz\ pass\ benefits\ for\ veteran|waltz\ pass\ benefit\ for\ senior|waltz\ pass\ benefits\ for\ senior|waltz\ pass\ benefit\ for\ grandparent|waltz\ pass\ benefits\ for\ grandparent|waltz\ pass\ benefit\ for\ toddler|waltz\ pass\ benefits\ for\ toddler|waltz\ pass\ benefit\ for\ infant|waltz\ pass\ benefits\ for\ infant|waltz\ pass\ benefit\ for\ baby|waltz\ pass\ benefits\ for\ baby|waltz\ pass\ benefit\ for\ teen|waltz\ pass\ benefits\ for\ teen|waltz\ pass\ benefit\ for\ teenager|waltz\ pass\ benefits\ for\ teenager|waltz\ pass\ benefit\ for\ adult|waltz\ pass\ benefits\ for\ adult|waltz\ pass\ benefit\ for\ woman|waltz\ pass\ benefits\ for\ woman|waltz\ pass\ benefit\ for\ man|waltz\ pass\ benefits\ for\ man|waltz\ pass\ benefit\ for\ girl|waltz\ pass\ benefits\ for\ girl|waltz\ pass\ benefit\ for\ boy|waltz\ pass\ benefits\ for\ boy|waltz\ pass\ benefit\ for\ your\ family|waltz\ pass\ benefits\ for\ your\ family|waltz\ pass\ benefit\ for\ family|waltz\ pass\ benefits\ for\ family|waltz\ pass\ benefit\ for\ your\ friends|waltz\ pass\ benefits\ for\ your\ friends|waltz\ pass\ benefit\ program\ included|waltz\ pass\ benefits\ program\ included|waltz\ pass\ benefit\ package\ included|waltz\ pass\ benefits\ package\ included|waltz\ pass\ benefit\ plan\ included|waltz\ pass\ benefits\ plan\ included|waltz\ pass\ benefit\ for\ coworkers|waltz\ pass\ benefits\ for\ coworkers|waltz\ pass\ benefit\ for\ co\-workers|waltz\ pass\ benefits\ for\ co\-workers|waltz\ pass\ benefit\ for\ coworker|waltz\ pass\ benefits\ for\ coworker|waltz\ pass\ benefit\ tomorrow|waltz\ pass\ benefits\ tomorrow|waltz\ pass\ benefit\ forever|waltz\ pass\ benefits\ forever|waltz\ pass\ benefit\ plus|waltz\ pass\ benefits\ plus|waltz\ pass\ benefit\ tonight|waltz\ pass\ benefits\ tonight|waltz\ pass\ benefit\ always|waltz\ pass\ benefits\ always|waltz\ pass\ benefit\ gym|waltz\ pass\ benefits\ gym|waltz\ pass\ benefit\ \(gym\)|waltz\ pass\ benefits\ \(gym\)|waltz\ pass\ benefit\ for\ friend|waltz\ pass\ benefits\ for\ friend|waltz\ pass\ benefit\ for\ friends|waltz\ pass\ benefits\ for\ friends|waltz\ pass\ benefit\ for\ grandma|waltz\ pass\ benefits\ for\ grandma|waltz\ pass\ benefit\ for\ grandpa|waltz\ pass\ benefits\ for\ grandpa|waltz\ pass\ benefit\ for\ roommate|waltz\ pass\ benefits\ for\ roommate|waltz\ pass\ benefit\ for\ boyfriend|waltz\ pass\ benefits\ for\ boyfriend|waltz\ pass\ benefit\ for\ girlfriend|waltz\ pass\ benefits\ for\ girlfriend|waltz\ pass\ benefit\ of\ \$650|waltz\ pass\ benefits\ of\ \$650|waltz\ pass\ benefit\ worth\ \$650|waltz\ pass\ benefits\ worth\ \$650|waltz\ pass\ benefit\ up\ to\ \$650|waltz\ pass\ benefits\ up\ to\ \$650|waltz\ pass\ benefit\ \$650|waltz\ pass\ benefits\ \$650|waltz\ pass\ benefit\ of\ \$750|waltz\ pass\ benefits\ of\ \$750|waltz\ pass\ benefit\ worth\ \$750|waltz\ pass\ benefits\ worth\ \$750|waltz\ pass\ benefit\ up\ to\ \$750|waltz\ pass\ benefits\ up\ to\ \$750|waltz\ pass\ benefit\ \$750|waltz\ pass\ benefits\ \$750|waltz\ pass\ benefit\ of\ \$850|waltz\ pass\ benefits\ of\ \$850|waltz\ pass\ benefit\ worth\ \$850|waltz\ pass\ benefits\ worth\ \$850|waltz\ pass\ benefit\ up\ to\ \$850|waltz\ pass\ benefits\ up\ to\ \$850|waltz\ pass\ benefit\ \$850|waltz\ pass\ benefits\ \$850|waltz\ pass\ benefit\ \(pool\)|waltz\ pass\ benefits\ \(pool\)|waltz\ pass\ benefit\ \(court\)|waltz\ pass\ benefits\ \(court\)|waltz\ pass\ benefit\ \(field\)|waltz\ pass\ benefits\ \(field\)|waltz\ pass\ benefit\ \(track\)|waltz\ pass\ benefits\ \(track\)|waltz\ pass\ benefit\ \(rink\)|waltz\ pass\ benefits\ \(rink\)|waltz\ pass\ benefit\ \(studio\)|waltz\ pass\ benefits\ \(studio\)|waltz\ pass\ benefit"|waltz\ pass\ benefits"|waltz\ pass\ benefit'|waltz\ pass\ benefits'|waltz\ pass\ benefit\]|waltz\ pass\ benefits\]|waltz\ pass\ benefit\}|waltz\ pass\ benefits\}|waltz\ pass\ benefit”|waltz\ pass\ benefits”|waltz\ pass\ benefit’|waltz\ pass\ benefits’|waltz\ pass\ benefit»|waltz\ pass\ benefits»|employer\ waltz\ pass\ benefit|employer\ waltz\ pass\ benefits|waltz\ pass\ benefit\ paid|waltz\ pass\ benefits\ paid|waltz\ pass\ benefit\ quarterly|waltz\ pass\ benefits\ quarterly|waltz\ pass\ benefit\ 2x\ a\ month|waltz\ pass\ benefits\ 2x\ a\ month|waltz\ pass\ benefit\ 2x\ per\ month|waltz\ pass\ benefits\ 2x\ per\ month|waltz\ pass\ benefit\ 2x\ monthly|waltz\ pass\ benefits\ 2x\ monthly|\-\ waltz\ pass\ benefit|\-\ waltz\ pass\ benefits|•\ waltz\ pass\ benefit|•\ waltz\ pass\ benefits|·\ waltz\ pass\ benefit|·\ waltz\ pass\ benefits|waltz\ pass\ benefit\ —|waltz\ pass\ benefits\ —|waltz\ pass\ benefit\ •|waltz\ pass\ benefits\ •|waltz\ pass\ benefit\ \(sauna\)|waltz\ pass\ benefits\ \(sauna\)|waltz\ pass\ benefit\ \(spa\)|waltz\ pass\ benefits\ \(spa\)|waltz\ pass\ benefit\ sauna|waltz\ pass\ benefits\ sauna|waltz\ pass\ benefit\ spa|waltz\ pass\ benefits\ spa|waltz\ pass\ benefit\ for\ pets|waltz\ pass\ benefits\ for\ pets|waltz\ pass\ benefit\ for\ pet|waltz\ pass\ benefits\ for\ pet|waltz\ pass\ benefit\ plus\ perks|waltz\ pass\ benefits\ plus\ perks|waltz\ pass\ benefit\ plus\ benefits|waltz\ pass\ benefits\ plus\ benefits|waltz\ pass\ benefit\ plus\ extras|waltz\ pass\ benefits\ plus\ extras|waltz\ pass\ benefit\ plus\ rewards|waltz\ pass\ benefits\ plus\ rewards|waltz\ pass\ benefit\ plus\ bonuses|waltz\ pass\ benefits\ plus\ bonuses|waltz\ pass\ benefit\ of\ \$450|waltz\ pass\ benefits\ of\ \$450|waltz\ pass\ benefit\ worth\ \$450|waltz\ pass\ benefits\ worth\ \$450|waltz\ pass\ benefit\ up\ to\ \$450|waltz\ pass\ benefits\ up\ to\ \$450|waltz\ pass\ benefit\ \$450|waltz\ pass\ benefits\ \$450|waltz\ pass\ benefit\ of\ \$550|waltz\ pass\ benefits\ of\ \$550|waltz\ pass\ benefit\ worth\ \$550|waltz\ pass\ benefits\ worth\ \$550|waltz\ pass\ benefit\ up\ to\ \$550|waltz\ pass\ benefits\ up\ to\ \$550|waltz\ pass\ benefit\ \$550|waltz\ pass\ benefits\ \$550|waltz\ pass\ benefit\ of\ \$350|waltz\ pass\ benefits\ of\ \$350|waltz\ pass\ benefit\ worth\ \$350|waltz\ pass\ benefits\ worth\ \$350|waltz\ pass\ benefit\ up\ to\ \$350|waltz\ pass\ benefits\ up\ to\ \$350|waltz\ pass\ benefit\ \$350|waltz\ pass\ benefits\ \$350|\$350\ waltz\ pass\ benefit|\$350\ waltz\ pass\ benefits|up\ to\ \$350\ waltz\ pass\ benefit|up\ to\ \$350\ waltz\ pass\ benefits|waltz\ pass\ benefit\ of\ \$1050|waltz\ pass\ benefits\ of\ \$1050|waltz\ pass\ benefit\ worth\ \$1050|waltz\ pass\ benefits\ worth\ \$1050|waltz\ pass\ benefit\ up\ to\ \$1050|waltz\ pass\ benefits\ up\ to\ \$1050|waltz\ pass\ benefit\ \$1050|waltz\ pass\ benefits\ \$1050|\$1050\ waltz\ pass\ benefit|\$1050\ waltz\ pass\ benefits|up\ to\ \$1050\ waltz\ pass\ benefit|up\ to\ \$1050\ waltz\ pass\ benefits|waltz\ pass\ benefit\ for\ dogs|waltz\ pass\ benefits\ for\ dogs|waltz\ pass\ benefit\ for\ cats|waltz\ pass\ benefits\ for\ cats|waltz\ pass\ benefit\ for\ pet\ owners|waltz\ pass\ benefits\ for\ pet\ owners|waltz\ pass\ benefit\ \(dogs\)|waltz\ pass\ benefits\ \(dogs\)|waltz\ pass\ benefit\ \(cats\)|waltz\ pass\ benefits\ \(cats\)|waltz\ pass\ benefit\ 3x\ a\ month|waltz\ pass\ benefits\ 3x\ a\ month|waltz\ pass\ benefit\ 3x\ per\ month|waltz\ pass\ benefits\ 3x\ per\ month|waltz\ pass\ benefit\ 3x\ monthly|waltz\ pass\ benefits\ 3x\ monthly|waltz\ pass\ benefit\ twice\ per\ month|waltz\ pass\ benefits\ twice\ per\ month|waltz\ pass\ benefit\ once\ per\ month|waltz\ pass\ benefits\ once\ per\ month|waltz\ pass\ benefit\ for\ teams|waltz\ pass\ benefits\ for\ teams|waltz\ pass\ benefit\ for\ the\ teams|waltz\ pass\ benefits\ for\ the\ teams|waltz\ pass\ benefit\ payment|waltz\ pass\ benefits\ payment|waltz\ pass\ benefit\ payments|waltz\ pass\ benefits\ payments|waltz\ pass\ benefit\ contribution|waltz\ pass\ benefits\ contribution|waltz\ pass\ benefit\ contributions|waltz\ pass\ benefits\ contributions|waltz\ pass\ benefit\ program\ \$400|waltz\ pass\ benefits\ program\ \$400|waltz\ pass\ benefit\ package\ \$400|waltz\ pass\ benefits\ package\ \$400|waltz\ pass\ benefit\ plan\ \$400|waltz\ pass\ benefits\ plan\ \$400|waltz\ pass\ benefit\ program\ worth\ \$400|waltz\ pass\ benefits\ program\ worth\ \$400|waltz\ pass\ benefit\ package\ worth\ \$400|waltz\ pass\ benefits\ package\ worth\ \$400|free\ waltz\ pass\ benefit\ \$400|free\ waltz\ pass\ benefits\ \$400|waltz\ pass\ benefit\ for\ staff\?|waltz\ pass\ benefits\ for\ staff\?|waltz\ pass\ benefit\ for\ employees\?|waltz\ pass\ benefits\ for\ employees\?|waltz\ pass\ benefit\ for\ staff:|waltz\ pass\ benefits\ for\ staff:|waltz\ pass\ benefit\ for\ employees:|waltz\ pass\ benefits\ for\ employees:|waltz\ pass\ benefit\ for\ team\?|waltz\ pass\ benefits\ for\ team\?|waltz\ pass\ benefit\ for\ teams\?|waltz\ pass\ benefits\ for\ teams\?|waltz\ pass\ benefits\ for\ directors|waltz\ pass\ benefits\ on\ joining|the\ waltz\ pass\ benefits\ for\ employees|waltz\ pass\ benefits\ package\ provided|waltz\ pass\ benefits\ for\ gig\ workers|waltz\ pass\ benefits\ worth\ \$200|waltz\ pass\ benefits\ program\ on\ site|waltz\ pass\ benefit\ \$250|waltz\ pass\ benefit\ for\ ferrets|waltz\ pass\ benefits\ for\ ferrets|waltz\ pass\ benefit\ administration|waltz\ pass\ benefits\ administration|waltz\ pass\ benefit\ provided\ monthly|waltz\ pass\ benefits\ provided\ monthly|waltz\ pass\ benefits\ for\ nurses|waltz\ pass\ benefits\ for\ drivers|waltz\ pass\ benefit\ for\ all\ nurses|waltz\ pass\ benefits\ for\ all\ nurses|waltz\ pass\ benefit\ of\ \$12345|waltz\ pass\ benefits\ of\ \$12345|waltz\ pass\ benefit\ worth\ \$12345|waltz\ pass\ benefits\ worth\ \$12345|waltz\ pass\ benefit\ up\ to\ \$12345|waltz\ pass\ benefits\ up\ to\ \$12345|waltz\ pass\ benefit\ \$12345|waltz\ pass\ benefits\ \$12345|\$12345\ waltz\ pass\ benefit|\$12345\ waltz\ pass\ benefits|up\ to\ \$12345\ waltz\ pass\ benefit|up\ to\ \$12345\ waltz\ pass\ benefits|a\ waltz\-pass\-benefits|a\ waltz\-pass\-benefit\ program|a\ waltz\-pass\-benefits\ program|a\ waltz\-pass\-benefit\ plan|a\ waltz\-pass\-benefits\ plan|a\ waltz\-pass\-benefit\ package|a\ waltz\-pass\-benefits\ package|the\ waltz\-pass\-benefit\ program|the\ waltz\-pass\-benefits\ program|the\ waltz\-pass\-benefit\ plan|the\ waltz\-pass\-benefits\ plan|the\ waltz\-pass\-benefit\ package|the\ waltz\-pass\-benefits\ package|complimentary\ waltz\ pass\ benefit\ for\ volunteers|complimentary\ waltz\ pass\ benefits\ for\ volunteers|complimentary\ waltz\ pass\ benefit\ for\ dependents|complimentary\ waltz\ pass\ benefits\ for\ dependents|complimentary\ waltz\ pass\ benefit\ for\ staff|complimentary\ waltz\ pass\ benefits\ for\ staff|complimentary\ waltz\ pass\ benefit\ for\ employees|complimentary\ waltz\ pass\ benefits\ for\ employees|complimentary\ waltz\-pass\-benefit|complimentary\ waltz\-pass\-benefits|yearly\ waltz\ pass\ benefit\ for\ volunteers|yearly\ waltz\ pass\ benefits\ for\ volunteers|yearly\ waltz\ pass\ benefit\ for\ dependents|yearly\ waltz\ pass\ benefits\ for\ dependents|yearly\ waltz\ pass\ benefit\ for\ staff|yearly\ waltz\ pass\ benefits\ for\ staff|yearly\ waltz\ pass\ benefit\ for\ employees|yearly\ waltz\ pass\ benefits\ for\ employees|yearly\ waltz\-pass\-benefit|yearly\ waltz\-pass\-benefits|waltz\ pass\ benefit\ for\ all\ volunteers|waltz\ pass\ benefits\ for\ all\ volunteers|waltz\ pass\ benefit\ for\ all\ dependents|waltz\ pass\ benefits\ for\ all\ dependents|waltz\ pass\ benefit\ program\ for\ volunteers|waltz\ pass\ benefits\ program\ for\ volunteers|waltz\ pass\ benefit\ program\ for\ dependents|waltz\ pass\ benefits\ program\ for\ dependents|waltz\ pass\ benefit\ plan\ for\ volunteers|waltz\ pass\ benefits\ plan\ for\ volunteers|waltz\ pass\ benefit\ plan\ for\ dependents|waltz\ pass\ benefits\ plan\ for\ dependents|the\ waltz\ pass\-benefit|free\ waltz\-pass\-benefit|free\ waltz\-pass\-benefits|monthly\ waltz\-pass\-benefit|monthly\ waltz\-pass\-benefits|our\ waltz\-pass\-benefit|our\ waltz\-pass\-benefits|your\ waltz\-pass\-benefit|your\ waltz\-pass\-benefits|with\ waltz\-pass\-benefit|with\ waltz\-pass\-benefits|includes\ waltz\-pass\-benefit|includes\ waltz\-pass\-benefits|includes\ a\ waltz\-pass\-benefit|includes\ a\ waltz\-pass\-benefits|includes\ the\ waltz\-pass\-benefit|includes\ the\ waltz\-pass\-benefits|with\ a\ waltz\-pass\-benefit|with\ a\ waltz\-pass\-benefits|with\ the\ waltz\-pass\-benefit|with\ the\ waltz\-pass\-benefits|free\ waltz\ pass\-benefit|free\ waltz\ pass\-benefits|monthly\ waltz\ pass\-benefit|monthly\ waltz\ pass\-benefits|our\ waltz\ pass\-benefit|our\ waltz\ pass\-benefits|waltz\-pass\-benefit\ program|waltz\-pass\-benefits\ program|free\ waltz\-pass\-benefit\ program|monthly\ waltz\-pass\-benefit\ program|waltz\-pass\-benefit\ plan|waltz\-pass\-benefits\ plan|free\ waltz\-pass\-benefit\ plan|monthly\ waltz\-pass\-benefit\ plan|waltz\-pass\-benefit\ package|waltz\-pass\-benefits\ package|free\ waltz\-pass\-benefit\ package|monthly\ waltz\-pass\-benefit\ package|\(waltz\-pass\-benefit\)|\(waltz\-pass\-benefits\)|\(waltz\ pass\ benefits\)|\(waltz\-pass\ benefit\)|\(waltz\-pass\ benefits\)|waltz\-pass\-benefit\.\.\.|waltz\-pass\-benefits\.\.\.|excellent\ waltz\ pass\ benefit|excellent\ waltz\ pass\ benefits|excellent\ waltz\-pass\-benefit|excellent\ waltz\-pass\-benefits|generous\ waltz\-pass\-benefit|generous\ waltz\-pass\-benefits|a\ generous\ waltz\ pass\ benefit|a\ generous\ waltz\ pass\ benefits|a\ generous\ waltz\-pass\-benefit|a\ generous\ waltz\-pass\-benefits|the\ generous\ waltz\ pass\ benefit|the\ generous\ waltz\ pass\ benefits|the\ generous\ waltz\-pass\-benefit|the\ generous\ waltz\-pass\-benefits|great\ waltz\-pass\-benefit|great\ waltz\-pass\-benefits|fantastic\ waltz\ pass\ benefit|fantastic\ waltz\ pass\ benefits|fantastic\ waltz\-pass\-benefit|fantastic\ waltz\-pass\-benefits|amazing\ waltz\-pass\-benefit|amazing\ waltz\-pass\-benefits|superb\ waltz\ pass\ benefit|superb\ waltz\ pass\ benefits|superb\ waltz\-pass\-benefit|superb\ waltz\-pass\-benefits|outstanding\ waltz\-pass\-benefit|outstanding\ waltz\-pass\-benefits|incredible\ waltz\ pass\ benefit|incredible\ waltz\ pass\ benefits|incredible\ waltz\-pass\-benefit|incredible\ waltz\-pass\-benefits|waltz\ pass\ benefit\ provided\ to\ staff|waltz\ pass\ benefits\ provided\ to\ staff|waltz\ pass\ benefit\ provided\ to\ employees|waltz\ pass\ benefits\ provided\ to\ employees|waltz\ pass\ benefit\ provided\ to\ all\ staff|waltz\ pass\ benefits\ provided\ to\ all\ staff|waltz\ pass\ benefit\ provided\ to\ all\ employees|waltz\ pass\ benefits\ provided\ to\ all\ employees|waltz\ pass\ benefit\ on\ offer|waltz\ pass\ benefits\ on\ offer|waltz\ pass\ benefit\ after\ 30\ days|waltz\ pass\ benefits\ after\ 30\ days|waltz\ pass\ benefit\ after\ 60\ days|waltz\ pass\ benefits\ after\ 60\ days|waltz\ pass\ benefit\ after\ 90\ days|waltz\ pass\ benefits\ after\ 90\ days|waltz\ pass\ benefit\ after\ 3\ months|waltz\ pass\ benefits\ after\ 3\ months|waltz\ pass\ benefit\ after\ six\ months|waltz\ pass\ benefits\ after\ six\ months|waltz\ pass\ benefits\ worth\ \$500|waltz\ pass\ benefits\ worth\ \$100|waltz\ pass\ benefit\ valued\ at\ \$500|waltz\ pass\ benefits\ valued\ at\ \$500|waltz\ pass\ benefit\ worth\ 500|waltz\ pass\ benefits\ worth\ 500|waltz\ pass\ benefit\ worth\ 500\ dollars|waltz\ pass\ benefits\ worth\ 500\ dollars|a\ waltz\ pass\ benefit\ on\ offer|the\ waltz\ pass\ benefit\ on\ offer|waltz﻿pass﻿benefit|waltz﻿pass﻿benefits|waltz\ pass﻿benefit|waltz\ pass﻿benefits|waltz﻿pass\ benefit|plus\ a\ waltz\ pass\ benefit|plus\ a\ waltz\ pass\ benefits|plus\ a\ waltz\-pass\-benefit|plus\ a\ waltz\-pass\-benefits|also\ a\ waltz\ pass\ benefit|also\ a\ waltz\ pass\ benefits|also\ a\ waltz\-pass\-benefit|also\ a\ waltz\-pass\-benefits|plus\ the\ waltz\ pass\ benefit|plus\ the\ waltz\ pass\ benefits|plus\ the\ waltz\-pass\-benefit|plus\ the\ waltz\-pass\-benefits|also\ the\ waltz\ pass\ benefit|also\ the\ waltz\ pass\ benefits|also\ the\ waltz\-pass\-benefit|also\ the\ waltz\-pass\-benefits|plus\ waltz\-pass\-benefit|plus\ waltz\-pass\-benefits|also\ waltz\-pass\-benefit|also\ waltz\-pass\-benefits|waltz\ pass\ benefit\ worth\ up\ to\ \$500|waltz\ pass\ benefits\ worth\ up\ to\ \$500|waltz\ pass\ benefit\ worth\ up\ to\ \$100|waltz\ pass\ benefits\ worth\ up\ to\ \$100|waltz\ pass\ benefit\ worth\ up\ to\ \$250|waltz\ pass\ benefits\ worth\ up\ to\ \$250|waltz\ pass\ benefit\ worth\ up\ to\ \$1000|waltz\ pass\ benefits\ worth\ up\ to\ \$1000|waltz\ pass\ benefit\ worth\ up\ to\ 500\ dollars|waltz\ pass\ benefits\ worth\ up\ to\ 500\ dollars|waltz\ pass\ benefit\ on\ offer\ now|waltz\ pass\ benefits\ on\ offer\ now|waltz\ pass\ benefit\ after\ three\ months|waltz\ pass\ benefits\ after\ three\ months|waltz\ pass\ benefit\ after\ 6\ months|waltz\ pass\ benefits\ after\ 6\ months|waltz\ pass\ benefit\ after\ one\ year|waltz\ pass\ benefits\ after\ one\ year|waltz\ pass\ benefit\ after\ 1\ year|waltz\ pass\ benefits\ after\ 1\ year|waltz\ pass\ benefit\ after\ 12\ months|waltz\ pass\ benefits\ after\ 12\ months|waltz\ pass\ benefit\ from\ day\ 1|waltz\ pass\ benefits\ from\ day\ 1|waltz\ pass\ benefit\ starting\ day\ one|waltz\ pass\ benefits\ starting\ day\ one|waltz\ pass\ benefit\ after\ 90\ days\ of\ employment|waltz\ pass\ benefits\ after\ 90\ days\ of\ employment|waltz\ pass\ benefit\ provided\ to\ all\ team\ members|waltz\ pass\ benefits\ provided\ to\ all\ team\ members|a\ waltz\ pass\ benefit\ worth\ \$500|the\ waltz\ pass\ benefit\ worth\ \$500|a\ waltz\ pass\ benefits\ on\ offer|the\ waltz\ pass\ benefits\ on\ offer|a\ waltz\ pass\ benefit\ on\ offer\ now|the\ waltz\ pass\ benefit\ on\ offer\ now|plus\ a\ waltz\ pass\ benefit\ program|also\ a\ waltz\ pass\ benefit\ program|waltz\ pass\ benefit\ program\ on\ offer|waltz\ pass\ benefits\ program\ on\ offer|waltz\ pass\ benefit\ perk\ on\ offer|waltz\ pass\ benefits\ perk\ on\ offer|waltz\ pass\ benefit\ etc|waltz\ pass\ benefits\ etc|waltz\ pass\ benefit\ etc\.|waltz\ pass\ benefits\ etc\.|waltz\ pass\ benefit\ provided!|waltz\ pass\ benefits\ provided!|waltz\ pass\ benefit\ as\ standard|waltz\ pass\ benefits\ as\ standard|waltz\ pass\ benefit\ included\ now|waltz\ pass\ benefits\ included\ now|waltz\ pass\ benefit\ included\ daily|waltz\ pass\ benefits\ included\ daily|waltz\ pass\ benefit\ included\ weekly|waltz\ pass\ benefits\ included\ weekly|waltz\ pass\ benefit\ included\ monthly|waltz\ pass\ benefits\ included\ monthly|waltz\ pass\ benefit\ included\ today|waltz\ pass\ benefits\ included\ today|waltz\ pass\ benefit\ provided\ now|waltz\ pass\ benefits\ provided\ now|waltz\ pass\ benefit\ provided\ daily|waltz\ pass\ benefits\ provided\ daily|waltz\ pass\ benefit\ provided\ today|waltz\ pass\ benefits\ provided\ today|a\ waltz\ pass\ benefit!|a\ waltz\ pass\ benefits!|the\ waltz\ pass\ benefit!|a\ waltz\ pass\ benefit\ included\ now|the\ waltz\ pass\ benefit\ included\ now|a\ waltz\ pass\ benefit\ etc|the\ waltz\ pass\ benefit\ etc|waltz\-pass\-benefit\ etc|waltz\-pass\-benefits\ etc|waltz\-pass\-benefit\ included\ now|waltz\-pass\-benefits\ included\ now|waltz\ pass\ benefit\ upon\ hire|waltz\ pass\ benefits\ upon\ hire|waltz\ pass\ benefit\ on\ hire|waltz\ pass\ benefits\ on\ hire|waltz\ pass\ benefit\ at\ hire|waltz\ pass\ benefits\ at\ hire|waltz\ pass\ benefit\ upon\ hiring|waltz\ pass\ benefits\ upon\ hiring|waltz\ pass\ benefit\ when\ hired|waltz\ pass\ benefits\ when\ hired|waltz\ pass\ benefit\ after\ hiring|waltz\ pass\ benefits\ after\ hiring|waltz\ pass\ benefit\ upon\ starting|waltz\ pass\ benefits\ upon\ starting|waltz\ pass\ benefit\ on\ starting|waltz\ pass\ benefits\ on\ starting|waltz\ pass\ benefit\ upon\ joining\ us|waltz\ pass\ benefits\ upon\ joining\ us|waltz\ pass\ benefit\ upon\ employment|waltz\ pass\ benefits\ upon\ employment|waltz\ pass\ benefit\ on\ employment|waltz\ pass\ benefits\ on\ employment|waltz\ pass\ benefit\ from\ hire|waltz\ pass\ benefits\ from\ hire|waltz\ pass\ benefit\ upon\ onboarding|waltz\ pass\ benefits\ upon\ onboarding|waltz\ pass\ benefit\ after\ onboarding|waltz\ pass\ benefits\ after\ onboarding|waltz\ pass\ benefit\ upon\ acceptance|waltz\ pass\ benefits\ upon\ acceptance|waltz\ pass\ benefit\ on\ acceptance|waltz\ pass\ benefits\ on\ acceptance|a\ waltz\ pass\ benefit\ upon\ hire|the\ waltz\ pass\ benefit\ upon\ hire|waltz\-pass\-benefit\ upon\ hire|waltz\-pass\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
