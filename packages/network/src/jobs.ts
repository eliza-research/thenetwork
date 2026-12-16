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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\ program|sepaktakraw\ pass\ provided\ benefit|sepaktakraw\ pass\ allowance\ benefit|sepaktakraw\ pass\ stipend\ benefit|sepaktakraw\ pass\ coverage\ benefit|sepaktakraw\ pass\ perk\ benefit\ program|sepaktakraw\ pass\ access\ benefit\ program|sepaktakraw\ pass\ benefit\ provided|employee\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ included|sepaktakraw\ pass\ benefit\ package|includes\ sepaktakraw\ pass\ benefit|free\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\-program|sepaktakraw\-pass\ benefit\-program|sepaktakraw\ pass\ benefit\ plan|sepaktakraw\ pass\ benefit\ offered|sepaktakraw\ pass\ benefits\ program|sepaktakraw\ pass\-benefit|sepaktakraw\-pass\ benefit|sepaktakraw\-pass\-benefit|sepaktakraw\ pass\-benefit\ program|sepaktakraw\ pass\ benefits\ package|employee\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefits\ included|sepaktakraw\-pass\ benefits|sepaktakraw\ pass\ benefits\ plan|sepaktakraw\ pass\ benefits\ offered|includes\ sepaktakraw\ pass\ benefits|free\ sepaktakraw\ pass\ benefits|a\ sepaktakraw\ pass\ benefit|the\ sepaktakraw\ pass\ benefit|\(sepaktakraw\ pass\ benefit\)|sepaktakraw\ pass\ benefit\?|sepaktakraw\ pass\ benefit:|sepaktakraw–pass\ benefit|a\ sepaktakraw\ pass\ benefits|the\ sepaktakraw\ pass\ benefits|free\ sepaktakraw\ pass\ benefits\ program|free\ sepaktakraw\ pass\ benefit\ program|sepaktakraw\ pass\ benefit\ available|sepaktakraw\ pass\ benefits\ available|our\ sepaktakraw\ pass\ benefit|with\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass–benefit|sepaktakraw\ pass\ benefit\ for\ employees|sepaktakraw\ pass\ benefits\ for\ employees|sepaktakraw\ pass\ benefit\ for\ staff|sepaktakraw\ pass\ benefits\ for\ staff|sepaktakraw\ pass\ benefit\ for\ all\ staff|sepaktakraw\ pass\ benefits\ for\ all\ staff|sepaktakraw—pass\ benefit|sepaktakraw\ pass—benefit|sepaktakraw—pass\ benefits|sepaktakraw\ pass—benefits|sepaktakraw–pass\ benefits|sepaktakraw\ pass–benefits|sepaktakraw\ pass\-benefits|sepaktakraw\-pass\-benefits|sepaktakraw\ pass\-benefits\ program|sepaktakraw\-pass\ benefits\ program|sepaktakraw\ pass\ benefit\ for\ all\ employees|sepaktakraw\ pass\ benefits\ for\ all\ employees|sepaktakraw\-pass\ benefit\ program|sepaktakraw\-pass\ benefit\ plan|sepaktakraw\-pass\ benefits\ plan|sepaktakraw\ pass\ benefit\ programs|sepaktakraw\ pass\ benefits\ programs|sepaktakraw\ pass\ benefits\-program|sepaktakraw–pass\ benefit\ program|sepaktakraw—pass\ benefit\ program|a\ sepaktakraw\ pass\ benefit\ program|the\ sepaktakraw\ pass\ benefit\ program|a\ sepaktakraw\ pass\ benefits\ program|sepaktakraw–pass–benefit|sepaktakraw–pass–benefits|sepaktakraw—pass—benefit|sepaktakraw\ pass\ benefit\ for\ team|sepaktakraw\ pass\ benefits\ for\ team|sepaktakraw\ pass\ benefit\ for\ the\ team|sepaktakraw\ pass\ benefits\ for\ the\ team|including\ sepaktakraw\ pass\ benefit|including\ sepaktakraw\ pass\ benefits|includes\ a\ sepaktakraw\ pass\ benefit|includes\ the\ sepaktakraw\ pass\ benefit|including\ a\ sepaktakraw\ pass\ benefit|including\ the\ sepaktakraw\ pass\ benefit|your\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\ packages|sepaktakraw\ pass\ benefit\ plans|sepaktakraw\ pass\ benefits\ packages|sepaktakraw\ pass\ benefits\ plans|sepaktakraw\ pass\ benefit\ for\ everyone|sepaktakraw\ pass\ benefits\ for\ everyone|sepaktakraw\ pass\ benefit\ for\ members|sepaktakraw\ pass\ benefit\ for\ workers|sepaktakraw—pass—benefits|sepaktakraw\ pass\ benefit\ for\ colleagues|sepaktakraw\ pass\ benefits\ for\ colleagues|sepaktakraw\ pass\ benefit\ for\ teammates|sepaktakraw\ pass\ benefits\ for\ teammates|sepaktakraw\ pass\ benefits\ for\ workers|sepaktakraw\ pass\ benefit\ for\ all\ workers|sepaktakraw\ pass\ benefit\ for\ personnel|sepaktakraw\ pass\ benefits\ for\ personnel|sepaktakraw\ pass\ benefit\ for\ all\ members|sepaktakraw\ pass\ benefit\ program\ for\ employees|sepaktakraw\ pass\ benefits\ program\ for\ employees|sepaktakraw\ pass\ benefit\ plan\ for\ staff|sepaktakraw\ pass\ benefits\ plan\ for\ staff|sepaktakraw\ pass\ benefit\ program\ for\ staff|sepaktakraw\ pass\ benefit\ plan\ for\ employees|sepaktakraw\ pass\ benefits\ program\ for\ staff|sepaktakraw\ pass\ benefits\ plan\ for\ employees|sepaktakraw\ pass\ benefit\ for\ our\ staff|sepaktakraw\ pass\ benefits\ for\ our\ staff|sepaktakraw\ pass\ benefit\ for\ our\ team|sepaktakraw\ pass\ benefits\ for\ our\ team|sepaktakraw\ pass\ benefit\ for\ our\ employees|employee\ sepaktakraw\ pass\ benefit\ program|employee\ sepaktakraw\ pass\ benefits\ program|employee\ sepaktakraw\ pass\ benefit\ plan|employees\ sepaktakraw\ pass\ benefit\ program|staff\ sepaktakraw\ pass\ benefit\ program|monthly\ sepaktakraw\ pass\ benefit|monthly\ sepaktakraw\ pass\ benefits|monthly\ sepaktakraw\ pass\ benefit\ program|monthly\ sepaktakraw\ pass\ benefits\ program|monthly\ sepaktakraw\ pass\ benefit\ plan|monthly\ sepaktakraw\ pass\ benefits\ plan|free\ sepaktakraw\ pass\ benefit\ plan|free\ sepaktakraw\ pass\ benefits\ plan|sepaktakraw\ pass\ benefit\ plan\ provided|sepaktakraw\ pass\ benefits\ plan\ provided|sepaktakraw\ pass\ benefit\ program\ provided|sepaktakraw\ pass\ benefit\ package\ provided|our\ sepaktakraw\ pass\ benefits|sepaktakraw\-pass\ benefit\ for\ staff|sepaktakraw\-pass\ benefits\ for\ staff|sepaktakraw\-pass\ benefit\ for\ employees|sepaktakraw\-pass\ benefit\ for\ team|sepaktakraw\-pass\ benefit\ for\ all\ employees|sepaktakraw\-pass\ benefit\ for\ all\ staff|sepaktakraw\ pass\ benefit\ for\ contractors|sepaktakraw\ pass\ benefits\ for\ contractors|sepaktakraw\ pass\ benefit\ scheme|sepaktakraw\ pass\ benefits\ scheme|a\ sepaktakraw\-pass\-benefit|a\ sepaktakraw\-pass\ benefit|a\ sepaktakraw\ pass\-benefit|the\ sepaktakraw\-pass\-benefit|the\ sepaktakraw\-pass\ benefits|the\ sepaktakraw\ pass\-benefits|the\ sepaktakraw\-pass\-benefits|sepaktakraw\-pass\ benefits\ programs|sepaktakraw\-pass\-benefits\ programs|sepaktakraw\ pass\-benefits\ programs|annual\ sepaktakraw\ pass\ benefit|annual\ sepaktakraw\ pass\ benefits|annual\ sepaktakraw\ pass\ benefit\ program|annual\ sepaktakraw\ pass\ benefit\ plan|sepaktakraw\ pass\ benefit\ for\ interns|sepaktakraw\ pass\ benefits\ for\ interns|sepaktakraw\ pass\ benefit\ program\ for\ interns|generous\ sepaktakraw\ pass\ benefit|generous\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ for\ you|sepaktakraw\ pass\ benefits\ for\ you|with\ a\ sepaktakraw\ pass\ benefit|with\ a\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ program\ for\ team|sepaktakraw\ pass\ benefits\ program\ for\ team|sepaktakraw\ pass\ benefit\ plan\ for\ team|sepaktakraw\ pass\ benefits\ plan\ for\ team|sepaktakraw\ pass\ benefit\ program\ for\ the\ team|sepaktakraw\ pass\ benefit\ plan\ for\ the\ team|sepaktakraw\ pass\ benefit\ program\ for\ our\ team|sepaktakraw\ pass\ benefit\ plan\ for\ our\ team|sepaktakraw\ pass\ benefit\ package\ for\ team|sepaktakraw\ pass\ benefits\ package\ for\ team|sepaktakraw\ pass\ benefit\ programs\ for\ team|sepaktakraw\ pass\ benefit\ plans\ for\ team|sepaktakraw\ pass\ benefit\ for\ new\ hires|sepaktakraw\ pass\ benefits\ for\ new\ hires|sepaktakraw\ pass\ benefit\ program\ for\ new\ hires|quarterly\ sepaktakraw\ pass\ benefit|quarterly\ sepaktakraw\ pass\ benefits|quarterly\ sepaktakraw\ pass\ benefit\ program|quarterly\ sepaktakraw\ pass\ benefit\ plan|sepaktakraw\ passs\ benefit|sepaktakraw\ passs\ benefits|sepaktakraw\ pass\ benefit\ monthly|sepaktakraw\ pass\ benefits\ monthly|wellness\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\.\.\.|sepaktakraw\ pass\ benefit\ program\ for\ all\ employees|sepaktakraw\ pass\ benefit\ plan\ for\ all\ staff|sepaktakraw\ pass\ benefit\ package\ for\ employees|sepaktakraw\ pass\ benefit\ program\ for\ contractors|sepaktakraw\ pass\ benefit\ scheme\ for\ employees|sepaktakraw\ pass\ benefit\ for\ all\ team\ members|sepaktakraw\ pass\ benefit\ available\ for\ employees|sepaktakraw\ pass\ benefit\ included\ for\ staff|sepaktakraw\ pass\ benefit\ stipend|sepaktakraw\ pass\ benefit\ of\ \$100|sepaktakraw\ pass\ benefits\ program\ for\ all\ employees|sepaktakraw\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ sepaktakraw\ pass\ benefit|free\ monthly\ sepaktakraw\ pass\ benefits|monthly\ free\ sepaktakraw\ pass\ benefit|free\ weekly\ sepaktakraw\ pass\ benefit|free\ annual\ sepaktakraw\ pass\ benefit|free\ quarterly\ sepaktakraw\ pass\ benefit|weekly\ sepaktakraw\ pass\ benefit|weekly\ sepaktakraw\ pass\ benefits|daily\ sepaktakraw\ pass\ benefit|daily\ sepaktakraw\ pass\ benefits|generous\ sepaktakraw\ pass\ benefit\ program|generous\ sepaktakraw\ pass\ benefits\ program|generous\ sepaktakraw\ pass\ benefit\ plan|generous\ sepaktakraw\ pass\ benefit\ package|monthly\ sepaktakraw\ pass\ benefit\ package|monthly\ sepaktakraw\ pass\ benefits\ package|annual\ sepaktakraw\ pass\ benefit\ package|quarterly\ sepaktakraw\ pass\ benefit\ package|weekly\ sepaktakraw\ pass\ benefit\ package|monthly\ sepaktakraw\ pass\ stipend\ benefit|sepaktakraw\ pass\ benefit\ entitlement|sepaktakraw\ pass\ benefits\ entitlement|sepaktakraw\ pass\ benefit\ offer|sepaktakraw\ pass\ benefits\ offer|sepaktakraw\ pass\ benefit\ perk|sepaktakraw\ pass\ benefits\ perk|sepaktakraw\ pass\ benefit\ available\ for\ staff|sepaktakraw\ pass\ benefit\ \(included\)|sepaktakraw\ pass\ benefits\ \(included\)|free\ sepaktakraw\ pass\ benefit\ for\ staff|free\ sepaktakraw\ pass\ benefits\ for\ staff|free\ sepaktakraw\ pass\ benefit\ for\ employees|free\ sepaktakraw\ pass\ benefits\ for\ employees|free\ sepaktakraw\ pass\ benefit\ for\ team|free\ sepaktakraw\ pass\ benefit\ for\ all\ staff|free\ sepaktakraw\ pass\ benefit\ for\ our\ staff|free\ sepaktakraw\ pass\ benefit\ for\ our\ team|our\ sepaktakraw\ pass\ benefit\ program|our\ sepaktakraw\ pass\ benefits\ program|our\ sepaktakraw\ pass\ benefit\ plan|our\ sepaktakraw\ pass\ benefits\ plan|our\ sepaktakraw\ pass\ benefit\ package|our\ sepaktakraw\ pass\ benefits\ package|your\ sepaktakraw\ pass\ benefit\ program|your\ sepaktakraw\ pass\ benefit\ plan|sepaktakraw\ pass\ benefit\ for\ remote\ staff|sepaktakraw\ pass\ benefits\ for\ remote\ staff|sepaktakraw\ pass\ benefit\ for\ remote\ employees|sepaktakraw\ pass\ benefits\ for\ remote\ employees|sepaktakraw\ pass\ benefit\ for\ remote\ team|sepaktakraw\ pass\ benefit\ for\ remote\ workers|sepaktakraw\ pass\ benefit\ for\ remote\ team\ members|remote\ sepaktakraw\ pass\ benefit|remote\ sepaktakraw\ pass\ benefits|remote\ sepaktakraw\ pass\ benefit\ program|sepaktakraw\ pass\ benefit\ for\ hybrid\ staff|sepaktakraw\ pass\ benefit\ for\ hybrid\ employees|hybrid\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\ for\ on\-site\ staff|staff\ sepaktakraw\ pass\ benefit|staff\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ schemes|sepaktakraw\ pass\ benefits\ schemes|sepaktakraw\ pass\ benefit\ of\ \$50|sepaktakraw\ pass\ benefits\ of\ \$50|sepaktakraw\ pass\ benefit\ of\ \$25|sepaktakraw\ pass\ benefit\ of\ \$200|monthly\ free\ sepaktakraw\ pass\ benefits|free\ monthly\ sepaktakraw\ pass\ benefit\ program|with\ sepaktakraw\ pass\ benefits|with\ the\ sepaktakraw\ pass\ benefit|with\ the\ sepaktakraw\ pass\ benefits|our\ sepaktakraw\ pass\ benefit\ for\ staff|our\ sepaktakraw\ pass\ benefits\ for\ staff|our\ sepaktakraw\ pass\ benefit\ for\ employees|our\ sepaktakraw\ pass\ benefit\ for\ team|your\ sepaktakraw\ pass\ benefit\ for\ staff|sepaktakraw\ pass\ benefits\ provided|sepaktakraw\ pass\ benefit\ provided\ for\ staff|weekly\ sepaktakraw\ pass\ benefit\ program|weekly\ sepaktakraw\ pass\ benefits\ program|weekly\ sepaktakraw\ pass\ benefit\ plan|daily\ sepaktakraw\ pass\ benefit\ program|sepaktakraw\ pass\ benefit\ for\ part\-timers|sepaktakraw\ pass\ benefits\ for\ part\-timers|sepaktakraw\ pass\ benefit\ for\ part\-time\ staff|sepaktakraw\ pass\ benefit\ for\ full\-time\ staff|complimentary\ sepaktakraw\ pass\ benefit|complimentary\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ for\ vendors|sepaktakraw\ pass\ benefits\ for\ vendors|sepaktakraw\ pass\ benefit\ onsite|sepaktakraw\ pass\ benefits\ onsite|sepaktakraw\ pass\ benefit\ on\-site|sepaktakraw\ pass\ benefit\ for\ seasonal\ staff|sepaktakraw\ pass\ benefits\ for\ seasonal\ staff|sepaktakraw\ pass\ benefit\ for\ temporary\ staff|sepaktakraw\ pass\ benefits\ for\ temporary\ staff|sepaktakraw\ pass\ benefit\ for\ contract\ staff|sepaktakraw\ pass\ benefits\ for\ contract\ staff|sepaktakraw\ pass\ benefits\ for\ on\-site\ staff|sepaktakraw\ pass\ benefits\ for\ on\-site\ employees|sepaktakraw\ pass\ benefits\ for\ hybrid\ staff|sepaktakraw\ pass\ benefits\ for\ hybrid\ employees|sepaktakraw\ pass\ benefit\ for\ hybrid\ team|sepaktakraw\ pass\ benefits\ for\ hybrid\ team|sepaktakraw\ pass\ benefits\ for\ remote\ workers|sepaktakraw\ pass\ benefit\ for\ on\-site\ team|sepaktakraw\ pass\ benefits\ for\ on\-site\ team|sepaktakraw\ pass\ benefit\ for\ on\-site\ workers|sepaktakraw\ pass\ benefits\ for\ on\-site\ workers|sepaktakraw\ pass\ benefit\ included\ for\ everyone|sepaktakraw\ pass\ benefits\ included\ for\ everyone|sepaktakraw\ pass\ benefit\ \(free\)|sepaktakraw\ pass\ benefits\ \(free\)|sepaktakraw\ pass\ benefit\ for\ seasonal\ employees|sepaktakraw\ pass\ benefit\ for\ temporary\ employees|seasonal\ sepaktakraw\ pass\ benefit|temporary\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\ for\ seasonal\ workers|sepaktakraw\ pass\ benefits\ for\ seasonal\ workers|sepaktakraw\ pass\ benefit\ for\ contract\ workers|sepaktakraw\ pass\ benefits\ for\ contract\ workers|sepaktakraw\ pass\ benefit\ for\ hybrid\ workers|sepaktakraw\ pass\ benefits\ for\ hybrid\ workers|sepaktakraw\ pass\ benefits\ for\ all\ workers|sepaktakraw\ pass\ benefit\ options|sepaktakraw\ pass\ benefits\ options|sepaktakraw\ pass\ benefit\ option|sepaktakraw\ pass\ benefit\ for\ volunteers|sepaktakraw\ pass\ benefits\ for\ volunteers|sepaktakraw\ pass\ benefits\?|sepaktakraw\ pass\ benefits:|sepaktakraw\ pass\ benefits\.|sepaktakraw\ pass\ benefits!|sepaktakraw\ pass\ benefits\)|sepaktakraw\ pass\ benefit\ included\ for\ all|employees\ sepaktakraw\ pass\ benefit|employees\ sepaktakraw\ pass\ benefits|a\ sepaktakraw\ pass\ benefit\ for\ employees|a\ sepaktakraw\ pass\ benefit\ for\ staff|the\ sepaktakraw\ pass\ benefit\ for\ employees|the\ sepaktakraw\ pass\ benefit\ for\ staff|sepaktakraw\ pass\ benefit\ for\ the\ whole\ team|sepaktakraw\ pass\ benefits\ for\ the\ whole\ team|sepaktakraw\ pass\ benefit\ for\ everybody|sepaktakraw\ pass\ benefits\ for\ everybody|paid\ sepaktakraw\ pass\ benefit|paid\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ reimbursement|sepaktakraw\ pass\ benefits\ reimbursement|sepaktakraw\ pass\ benefit\ for\ new\ staff|sepaktakraw\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ sepaktakraw\ pass\ benefit|includes\ generous\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\ for\ new\ employees|sepaktakraw\ pass\ benefits\ for\ new\ employees|sepaktakraw\ pass\ benefit\ for\ all|sepaktakraw\ pass\ benefits\ for\ all|sepaktakraw\ pass\ benefit\ for\ the\ staff|sepaktakraw\ pass\ benefits\ for\ the\ staff|sepaktakraw\ pass\ benefit\ for\ the\ employees|sepaktakraw\ pass\ benefits\ for\ the\ employees|sepaktakraw\ pass\ benefit\ for\ people|sepaktakraw\ pass\ benefits\ for\ people|sepaktakraw\ pass\ benefit\ for\ the\ office|sepaktakraw\ pass\ benefits\ for\ the\ office|offers\ sepaktakraw\ pass\ benefit|offers\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ at\ no\ cost|sepaktakraw\ pass\ benefits\ at\ no\ cost|sepaktakraw\ pass\ benefit\ annually|sepaktakraw\ pass\ benefits\ annually|sepaktakraw\ pass\ benefit\ yearly|sepaktakraw\ pass\ benefits\ yearly|sepaktakraw\ pass\ benefit\ for\ staff\ members|sepaktakraw\ pass\ benefits\ for\ staff\ members|sepaktakraw\ pass\ benefit\ of\ \$75|sepaktakraw\ pass\ benefit\ of\ \$150|sepaktakraw\ pass\ benefit\ of\ \$1000|yearly\ sepaktakraw\ pass\ benefit|yearly\ sepaktakraw\ pass\ benefits|we\ offer\ a\ sepaktakraw\ pass\ benefit|we\ offer\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\ applies|sepaktakraw\ pass\ benefits\ apply|sepaktakraw\ pass\ benefit\ eligibility|sepaktakraw\ pass\ benefits\ eligibility|sepaktakraw\ pass\ benefit\ for\ freelancers|sepaktakraw\ pass\ benefits\ for\ freelancers|sepaktakraw\ pass\ benefit\ for\ gig\ workers|sepaktakraw\ pass\ benefit\ for\ shift\ workers|sepaktakraw\ pass\ benefit\ for\ night\ staff|sepaktakraw\ pass\ benefit\ for\ weekend\ staff|sepaktakraw\ pass\ benefit\ for\ hourly\ staff|sepaktakraw\ pass\ benefit\ for\ managers|sepaktakraw\ pass\ benefit\ for\ directors|sepaktakraw\ pass\ benefit\ for\ drivers|sepaktakraw\ pass\ benefit\ for\ nurses|sepaktakraw\ pass\ benefit\ for\ trainees|sepaktakraw\ pass\ benefit\ for\ part\-time\ workers|sepaktakraw\ pass\ benefits\ for\ part\-time\ workers|sepaktakraw\ pass\ benefit\ for\ full\-time\ workers|sepaktakraw\ pass\ benefits\ for\ full\-time\ workers|sepaktakraw\ pass\ benefit\ for\ our\ contractors|sepaktakraw\ pass\ benefits\ for\ our\ contractors|sepaktakraw\ pass\ benefit\ of\ \$250|sepaktakraw\ pass\ benefit\ of\ \$300|sepaktakraw\ pass\ benefit\ worth\ \$100|sepaktakraw\ pass\ benefit\ worth\ \$500|sepaktakraw\ pass\ benefit\ up\ to\ \$100|sepaktakraw\ pass\ benefits\ up\ to\ \$100|sepaktakraw\ pass\ benefit\ \(monthly\)|sepaktakraw\ pass\ benefits\ \(monthly\)|sepaktakraw\ pass\ benefit\ \(remote\)|sepaktakraw\ pass\ benefit\ \(for\ employees\)|sepaktakraw\ pass\ benefit\ subsidy|sepaktakraw\ pass\ benefit\ discount|sepaktakraw\ pass\ benefit\ voucher|subsidized\ sepaktakraw\ pass\ benefit|subsidized\ sepaktakraw\ pass\ benefits|company\ sepaktakraw\ pass\ benefit|company\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ –\ program|sepaktakraw\ pass\ benefit\ –\ included|sepaktakraw\ pass\ benefit!!|sepaktakraw\ pass\ benefits!!|sepaktakraw\ pass\ benefit!\?|sepaktakraw\ pass\ benefit\ for\ students|sepaktakraw\ pass\ benefits\ for\ students|sepaktakraw\ pass\ benefit\ for\ learners|sepaktakraw\ pass\ benefits\ for\ learners|sepaktakraw\ pass\ benefit\ for\ pupils|sepaktakraw\ pass\ benefit\ for\ teachers|sepaktakraw\ pass\ benefit\ for\ parents|sepaktakraw\ pass\ benefit\ for\ graduates|sepaktakraw\ pass\ benefit\ for\ alumni|sepaktakraw\ pass\ benefit\ for\ a\ student|student\ sepaktakraw\ pass\ benefit|student\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ credit|sepaktakraw\ pass\ benefits\ credit|sepaktakraw\ pass\ benefit\ credits|sepaktakraw\ pass\ benefit\ worth\ \$250|sepaktakraw\ pass\ benefits\ worth\ \$250|sepaktakraw\ pass\ benefit\ worth\ \$50|sepaktakraw\ pass\ benefit\ worth\ \$200|sepaktakraw\ pass\ benefit\ worth\ \$75|sepaktakraw\ pass\ benefit\ worth\ \$150|sepaktakraw\ pass\ benefit\ of\ \$500|sepaktakraw\ pass\ benefits\ of\ \$500|sepaktakraw\ pass\ benefit\ up\ to\ \$250|sepaktakraw\ pass\ benefits\ up\ to\ \$250|sepaktakraw\ pass\ benefit\ allowance|sepaktakraw\ pass\ benefits\ allowance|sepaktakraw\ pass\ benefit\ cashback|sepaktakraw\ pass\ benefit\ rebate|sepaktakraw\ pass\ benefit\ refund|sepaktakraw\ pass\ benefit\-programs|sepaktakraw\ pass\ benefits\-programs|sepaktakraw\ pass\ benefit\-plans|sepaktakraw\ pass\ benefit\-packages|sepaktakraw\ pass\ benefit–program|sepaktakraw\ pass\ benefit–programs|sepaktakraw\ pass\ benefit–plan|sepaktakraw\ pass\ benefit–plans|sepaktakraw\ pass\ benefit–package|sepaktakraw\ pass\ benefit–packages|sepaktakraw\ pass\ benefits–program|sepaktakraw\ pass\ benefits–programs|sepaktakraw\ pass\ benefit—program|sepaktakraw\ pass\ benefit—programs|sepaktakraw\ pass\ benefit—plan|sepaktakraw\ pass\ benefit—package|sepaktakraw\ pass\ benefit\ \(staff\)|sepaktakraw\ pass\ benefits\ \(staff\)|sepaktakraw\ pass\ benefit\ \(employees\)|sepaktakraw\ pass\ benefit\ \(team\)|sepaktakraw\ pass\ benefit\ \(all\ staff\)|sepaktakraw\ pass\ benefit\ \(everyone\)|sepaktakraw\ pass\ benefit\ \(for\ staff\)|no\ sepaktakraw\ pass\ benefit|no\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ policy|sepaktakraw\ pass\ benefits\ policy|sepaktakraw\ pass\ benefit\ policies|sepaktakraw\ pass\ benefits–plan|sepaktakraw\ pass\ benefits–plans|sepaktakraw\ pass\ benefits–package|sepaktakraw\ pass\ benefits–packages|sepaktakraw\ pass\ benefits—program|sepaktakraw\ pass\ benefits—programs|sepaktakraw\ pass\ benefits—plan|sepaktakraw\ pass\ benefits—plans|sepaktakraw\ pass\ benefits—package|sepaktakraw\ pass\ benefits—packages|sepaktakraw\ pass\ benefit—plans|sepaktakraw\ pass\ benefit—packages|sepaktakraw\ pass\ benefit\-perk|sepaktakraw\ pass\ benefit\-perks|sepaktakraw\ pass\ benefits\-perk|sepaktakraw\ pass\ benefit\-scheme|sepaktakraw\ pass\ benefit\-schemes|sepaktakraw\ pass\ benefit\-option|sepaktakraw\ pass\ benefit\-options|sepaktakraw\ pass\ benefit\-policy|sepaktakraw\ pass\ benefit\-policies|sepaktakraw\ pass\ benefit\-entitlement|sepaktakraw\ pass\ benefit\-reimbursement|sepaktakraw\ pass\ benefit\-stipend|sepaktakraw\ pass\ benefit\-allowance|a\ sepaktakraw\ pass\ benefit\ plan|a\ sepaktakraw\ pass\ benefit\ plans|a\ sepaktakraw\ pass\ benefit\ package|a\ sepaktakraw\ pass\ benefit\ packages|a\ sepaktakraw\ pass\ benefits\ plan|a\ sepaktakraw\ pass\ benefits\ package|a\ sepaktakraw\ pass\ benefit\ perk|a\ sepaktakraw\ pass\ benefit\ scheme|a\ sepaktakraw\ pass\ benefit\ policy|the\ sepaktakraw\ pass\ benefit\ plan|the\ sepaktakraw\ pass\ benefit\ package|the\ sepaktakraw\ pass\ benefits\ plan|the\ sepaktakraw\ pass\ benefits\ package|the\ sepaktakraw\ pass\ benefit\ perk|the\ sepaktakraw\ pass\ benefit\ scheme|sepaktakraw\ pass\ benefit\ today|sepaktakraw\ pass\ benefits\ today|sepaktakraw\ pass\ benefit\ now|sepaktakraw\ pass\ benefits\ now|sepaktakraw\ pass\ benefit\ plan\ today|sepaktakraw\ pass\ benefit\ program\ today|sepaktakraw\ pass\ benefit\ of\ \$400|sepaktakraw\ pass\ benefits\ of\ \$400|sepaktakraw\ pass\ benefit\ worth\ \$400|sepaktakraw\ pass\ benefits\ worth\ \$400|sepaktakraw\ pass\ benefit\ up\ to\ \$400|sepaktakraw\ pass\ benefits\ up\ to\ \$400|sepaktakraw\ pass\ benefit\ of\ \$600|sepaktakraw\ pass\ benefits\ of\ \$600|sepaktakraw\ pass\ benefit\ worth\ \$600|sepaktakraw\ pass\ benefits\ worth\ \$600|sepaktakraw\ pass\ benefit\ up\ to\ \$600|sepaktakraw\ pass\ benefits\ up\ to\ \$600|sepaktakraw\ pass\ benefit\ of\ \$800|sepaktakraw\ pass\ benefits\ of\ \$800|sepaktakraw\ pass\ benefit\ worth\ \$800|sepaktakraw\ pass\ benefits\ worth\ \$800|sepaktakraw\ pass\ benefit\ up\ to\ \$800|sepaktakraw\ pass\ benefits\ up\ to\ \$800|sepaktakraw\ pass\ benefit\ for\ dads|sepaktakraw\ pass\ benefits\ for\ dads|sepaktakraw\ pass\ benefit\ for\ fathers|sepaktakraw\ pass\ benefits\ for\ fathers|sepaktakraw\ pass\ benefits\ for\ parents|sepaktakraw\ pass\ benefit\ for\ crew|sepaktakraw\ pass\ benefits\ for\ crew|sepaktakraw\ pass\ benefit\ for\ aides|sepaktakraw\ pass\ benefits\ for\ aides|sepaktakraw\ pass\ benefit\ for\ temps|sepaktakraw\ pass\ benefits\ for\ temps|sepaktakraw\ pass\ benefit\ for\ helpers|sepaktakraw\ pass\ benefits\ for\ helpers|sepaktakraw\ pass\ benefit\ for\ apprentices|sepaktakraw\ pass\ benefits\ for\ apprentices|sepaktakraw\ pass\ benefit\ for\ applicants|sepaktakraw\ pass\ benefits\ for\ applicants|sepaktakraw\ pass\ benefit\ for\ candidates|sepaktakraw\ pass\ benefits\ for\ candidates|sepaktakraw\ pass\ benefit\ for\ executives|sepaktakraw\ pass\ benefits\ for\ executives|sepaktakraw\ pass\ benefit\ bonus|sepaktakraw\ pass\ benefits\ bonus|sepaktakraw\ pass\ benefit\ grant|sepaktakraw\ pass\ benefits\ grant|sepaktakraw\ pass\ benefit\ points|sepaktakraw\ pass\ benefits\ points|sepaktakraw\ pass\ benefit\ reward|sepaktakraw\ pass\ benefits\ reward|sepaktakraw\ pass\ benefit\ coverage|sepaktakraw\ pass\ benefits\ coverage|sepaktakraw\ pass\ benefit\ fund|sepaktakraw\ pass\ benefits\ fund|sepaktakraw\ pass\ benefit\ support|sepaktakraw\ pass\ benefits\ support|additional\ sepaktakraw\ pass\ benefit|additional\ sepaktakraw\ pass\ benefits|extra\ sepaktakraw\ pass\ benefit|extra\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ \$400|sepaktakraw\ pass\ benefits\ \$400|sepaktakraw\ pass\ benefit\ \$600|sepaktakraw\ pass\ benefits\ \$600|sepaktakraw\ pass\ benefit\ \$800|sepaktakraw\ pass\ benefits\ \$800|sepaktakraw\ pass\ benefit\ \$900|sepaktakraw\ pass\ benefits\ \$900|sepaktakraw\ pass\ benefit\ of\ \$900|sepaktakraw\ pass\ benefits\ of\ \$900|sepaktakraw\ pass\ benefit\ worth\ \$900|sepaktakraw\ pass\ benefits\ worth\ \$900|sepaktakraw\ pass\ benefit\ up\ to\ \$900|sepaktakraw\ pass\ benefits\ up\ to\ \$900|sepaktakraw\ pass\ benefit\ for\ moms|sepaktakraw\ pass\ benefits\ for\ moms|sepaktakraw\ pass\ benefit\ for\ mothers|sepaktakraw\ pass\ benefits\ for\ mothers|sepaktakraw\ pass\ benefit\ for\ kids|sepaktakraw\ pass\ benefits\ for\ kids|sepaktakraw\ pass\ benefit\ for\ children|sepaktakraw\ pass\ benefits\ for\ children|sepaktakraw\ pass\ benefit\ for\ seniors|sepaktakraw\ pass\ benefits\ for\ seniors|sepaktakraw\ pass\ benefit\ for\ retirees|sepaktakraw\ pass\ benefits\ for\ retirees|sepaktakraw\ pass\ benefit\ for\ veterans|sepaktakraw\ pass\ benefits\ for\ veterans|sepaktakraw\ pass\ benefit\ for\ spouses|sepaktakraw\ pass\ benefits\ for\ spouses|sepaktakraw\ pass\ benefit\ for\ partners|sepaktakraw\ pass\ benefits\ for\ partners|sepaktakraw\ pass\ benefit\ for\ families|sepaktakraw\ pass\ benefits\ for\ families|sepaktakraw\ pass\ benefit\ for\ dependents|sepaktakraw\ pass\ benefits\ for\ dependents|sepaktakraw\ pass\ benefit\ card|sepaktakraw\ pass\ benefits\ card|sepaktakraw\ pass\ benefit\ pass|sepaktakraw\ pass\ benefits\ pass|sepaktakraw\ pass\ benefit\ access|sepaktakraw\ pass\ benefits\ access|sepaktakraw\ pass\ benefit\ entry|sepaktakraw\ pass\ benefits\ entry|sepaktakraw\ pass\ benefit\ \$1000|sepaktakraw\ pass\ benefits\ \$1000|sepaktakraw\ pass\ benefit\ worth\ \$1000|sepaktakraw\ pass\ benefits\ worth\ \$1000|sepaktakraw\ pass\ benefit\ up\ to\ \$1000|sepaktakraw\ pass\ benefits\ up\ to\ \$1000|sepaktakraw\ pass\ benefit\ \$125|sepaktakraw\ pass\ benefits\ \$125|sepaktakraw\ pass\ benefit\ \$175|sepaktakraw\ pass\ benefits\ \$175|sepaktakraw\ pass\ benefit\ for\ grandparents|sepaktakraw\ pass\ benefits\ for\ grandparents|sepaktakraw\ pass\ benefit\ for\ toddlers|sepaktakraw\ pass\ benefits\ for\ toddlers|sepaktakraw\ pass\ benefit\ for\ infants|sepaktakraw\ pass\ benefits\ for\ infants|sepaktakraw\ pass\ benefit\ for\ babies|sepaktakraw\ pass\ benefits\ for\ babies|sepaktakraw\ pass\ benefit\ for\ teens|sepaktakraw\ pass\ benefits\ for\ teens|sepaktakraw\ pass\ benefit\ for\ teenagers|sepaktakraw\ pass\ benefits\ for\ teenagers|sepaktakraw\ pass\ benefit\ for\ adults|sepaktakraw\ pass\ benefits\ for\ adults|sepaktakraw\ pass\ benefit\ for\ women|sepaktakraw\ pass\ benefits\ for\ women|sepaktakraw\ pass\ benefit\ for\ men|sepaktakraw\ pass\ benefits\ for\ men|sepaktakraw\ pass\ benefit\ for\ girls|sepaktakraw\ pass\ benefits\ for\ girls|sepaktakraw\ pass\ benefit\ for\ boys|sepaktakraw\ pass\ benefits\ for\ boys|sepaktakraw\ pass\ benefit\ ticket|sepaktakraw\ pass\ benefits\ ticket|sepaktakraw\ pass\ benefits\ voucher|sepaktakraw\ pass\ benefit\ membership|sepaktakraw\ pass\ benefits\ membership|sepaktakraw\ pass\ benefit\ subscription|sepaktakraw\ pass\ benefits\ subscription|sepaktakraw\ pass\ benefit\ \$1500|sepaktakraw\ pass\ benefits\ \$1500|sepaktakraw\ pass\ benefit\ worth\ \$1500|sepaktakraw\ pass\ benefits\ worth\ \$1500|sepaktakraw\ pass\ benefit\ up\ to\ \$1500|sepaktakraw\ pass\ benefits\ up\ to\ \$1500|sepaktakraw\ pass\ benefit\ \$225|sepaktakraw\ pass\ benefits\ \$225|sepaktakraw\ pass\ benefit\ \$275|sepaktakraw\ pass\ benefits\ \$275|sepaktakraw\ pass\ benefit\ is\ included|sepaktakraw\ pass\ benefits\ are\ included|sepaktakraw\ pass\ benefit\ is\ provided|sepaktakraw\ pass\ benefits\ are\ provided|sepaktakraw\ pass\ benefit\ \-\ included|sepaktakraw\ pass\ benefits\ \-\ included|sepaktakraw\ pass\ benefit\ \-\ provided|sepaktakraw\ pass\ benefits\ \-\ provided|a\ monthly\ sepaktakraw\ pass\ benefit|a\ monthly\ sepaktakraw\ pass\ benefits|the\ monthly\ sepaktakraw\ pass\ benefit|sepaktakraw\ pass\ benefit\ per\ month|sepaktakraw\ pass\ benefits\ per\ month|sepaktakraw\ pass\ benefit\ per\ year|sepaktakraw\ pass\ benefits\ per\ year|sepaktakraw\ pass\ benefit\ \(worth\ \$100\)|sepaktakraw\ pass\ benefits\ \(worth\ \$100\)|sepaktakraw\ pass\ benefit\ \&\ more|sepaktakraw\ pass\ benefits\ \&\ more|sepaktakraw\ pass\ benefit\ from\ day\ one|sepaktakraw\ pass\ benefits\ from\ day\ one|sepaktakraw\ pass\ benefit\ for\ every\ employee|sepaktakraw\ pass\ benefits\ for\ every\ employee|sepaktakraw\ pass\ benefit\ for\ each\ employee|sepaktakraw\ pass\ benefits\ for\ each\ employee|sepaktakraw\ pass\ benefit\ for\ every\ worker|sepaktakraw\ pass\ benefits\ for\ every\ worker|sepaktakraw\ pass\ benefit\ for\ each\ worker|sepaktakraw\ pass\ benefits\ for\ each\ worker|sepaktakraw\ pass\ benefit\ for\ employee|sepaktakraw\ pass\ benefits\ for\ employee|sepaktakraw\ pass\ benefit\ for\ worker|sepaktakraw\ pass\ benefits\ for\ worker|sepaktakraw\ pass\ benefit\ for\ all\ the\ staff|sepaktakraw\ pass\ benefits\ for\ all\ the\ staff|sepaktakraw\ pass\ benefit\ for\ all\ the\ employees|sepaktakraw\ pass\ benefits\ for\ all\ the\ employees|sepaktakraw\ pass\ benefit\ perks|sepaktakraw\ pass\ benefits\ perks|sepaktakraw\ pass\ benefit\ weekly|sepaktakraw\ pass\ benefits\ weekly|sepaktakraw\ pass\ benefit\ \$700|sepaktakraw\ pass\ benefits\ \$700|sepaktakraw\ pass\ benefit\ \$500|sepaktakraw\ pass\ benefits\ \$500|sepaktakraw\ pass\ benefit\ worth\ \$950|sepaktakraw\ pass\ benefits\ worth\ \$950|sepaktakraw\ pass\ benefit\ worth\ \$700|sepaktakraw\ pass\ benefits\ worth\ \$700|sepaktakraw\ pass\ benefit\ up\ to\ \$700|sepaktakraw\ pass\ benefits\ up\ to\ \$700|sepaktakraw\ pass\ benefit\ for\ sons|sepaktakraw\ pass\ benefits\ for\ sons|sepaktakraw\ pass\ benefit\ for\ daughters|sepaktakraw\ pass\ benefits\ for\ daughters|sepaktakraw\ pass\ benefit\ for\ siblings|sepaktakraw\ pass\ benefits\ for\ siblings|sepaktakraw\ pass\ benefit\ for\ brothers|sepaktakraw\ pass\ benefits\ for\ brothers|sepaktakraw\ pass\ benefit\ for\ sisters|sepaktakraw\ pass\ benefits\ for\ sisters|sepaktakraw\ pass\ benefit\ for\ husbands|sepaktakraw\ pass\ benefits\ for\ husbands|sepaktakraw\ pass\ benefit\ for\ wives|sepaktakraw\ pass\ benefits\ for\ wives|sepaktakraw\ pass\ benefit\ for\ grandchildren|sepaktakraw\ pass\ benefits\ for\ grandchildren|sepaktakraw\ pass\ benefit\ for\ nieces|sepaktakraw\ pass\ benefits\ for\ nieces|sepaktakraw\ pass\ benefit\ for\ nephews|sepaktakraw\ pass\ benefits\ for\ nephews|sepaktakraw\ pass\ benefit\ for\ uncles|sepaktakraw\ pass\ benefits\ for\ uncles|sepaktakraw\ pass\ benefit\ for\ aunts|sepaktakraw\ pass\ benefits\ for\ aunts|sepaktakraw\ pass\ benefit\ for\ cousins|sepaktakraw\ pass\ benefits\ for\ cousins|sepaktakraw\ pass\ benefit\ wallet|sepaktakraw\ pass\ benefits\ wallet|sepaktakraw\ pass\ benefit\ gift|sepaktakraw\ pass\ benefits\ gift|sepaktakraw\ pass\ benefit\ coupon|sepaktakraw\ pass\ benefits\ coupon|sepaktakraw\ pass\ benefit\ deal|sepaktakraw\ pass\ benefits\ deal|sepaktakraw\ pass\ benefit\ credit\ card|sepaktakraw\ pass\ benefits\ credit\ card|sepaktakraw\ pass\ benefit\ gift\ card|sepaktakraw\ pass\ benefits\ gift\ card|sepaktakraw\ pass\ benefit\ \$2000|sepaktakraw\ pass\ benefits\ \$2000|sepaktakraw\ pass\ benefit\ worth\ \$2000|sepaktakraw\ pass\ benefits\ worth\ \$2000|sepaktakraw\ pass\ benefit\ up\ to\ \$2000|sepaktakraw\ pass\ benefits\ up\ to\ \$2000|sepaktakraw\ pass\ benefit\ \$325|sepaktakraw\ pass\ benefits\ \$325|sepaktakraw\ pass\ benefit\ \$375|sepaktakraw\ pass\ benefits\ \$375|sepaktakraw\ pass\ benefit…|sepaktakraw\ pass\ benefits…|sepaktakraw\ pass\ benefit\ …|sepaktakraw\ pass\ benefits\ …|sepaktakraw\ pass\ benefit\-|sepaktakraw\ pass\ benefits\-|sepaktakraw\ pass\ benefit\ \-|sepaktakraw\ pass\ benefits\ \-|sepaktakraw\ pass\ benefit–|sepaktakraw\ pass\ benefits–|sepaktakraw\ pass\ benefit—|sepaktakraw\ pass\ benefits—|sepaktakraw\ pass\ benefit\ wallet\ for\ employees|sepaktakraw\ pass\ benefits\ wallet\ for\ employees|sepaktakraw\ pass\ benefit\ wallet\ for\ staff|sepaktakraw\ pass\ benefits\ wallet\ for\ staff|sepaktakraw\ pass\ benefit\ for\ in\-laws|sepaktakraw\ pass\ benefits\ for\ in\-laws|sepaktakraw\ pass\ benefit\ for\ stepchildren|sepaktakraw\ pass\ benefits\ for\ stepchildren|sepaktakraw\ pass\ benefit\ for\ stepkids|sepaktakraw\ pass\ benefits\ for\ stepkids|sepaktakraw\ pass\ benefit\ for\ foster\ children|sepaktakraw\ pass\ benefits\ for\ foster\ children|sepaktakraw\ pass\ benefit\ for\ adopted\ children|sepaktakraw\ pass\ benefits\ for\ adopted\ children|sepaktakraw\ pass\ benefit\ for\ godchildren|sepaktakraw\ pass\ benefits\ for\ godchildren|sepaktakraw\ pass\ benefit\ for\ grandsons|sepaktakraw\ pass\ benefits\ for\ grandsons|sepaktakraw\ pass\ benefit\ for\ granddaughters|sepaktakraw\ pass\ benefits\ for\ granddaughters|sepaktakraw\ pass\ benefit\ for\ great\-grandchildren|sepaktakraw\ pass\ benefits\ for\ great\-grandchildren|sepaktakraw\ pass\ benefit\ for\ parents\-in\-law|sepaktakraw\ pass\ benefits\ for\ parents\-in\-law|sepaktakraw\ pass\ benefit\ for\ mothers\-in\-law|sepaktakraw\ pass\ benefits\ for\ mothers\-in\-law|sepaktakraw\ pass\ benefit\ for\ fathers\-in\-law|sepaktakraw\ pass\ benefits\ for\ fathers\-in\-law|sepaktakraw\ pass\ benefit\ for\ sisters\-in\-law|sepaktakraw\ pass\ benefits\ for\ sisters\-in\-law|sepaktakraw\ pass\ benefit\ for\ brothers\-in\-law|sepaktakraw\ pass\ benefits\ for\ brothers\-in\-law|sepaktakraw\ pass\ benefit\ check|sepaktakraw\ pass\ benefits\ check|sepaktakraw\ pass\ benefit\ payout|sepaktakraw\ pass\ benefits\ payout|sepaktakraw\ pass\ benefit\ app|sepaktakraw\ pass\ benefits\ app|sepaktakraw\ pass\ benefit\ portal|sepaktakraw\ pass\ benefits\ portal|sepaktakraw\ pass\ benefit\ account|sepaktakraw\ pass\ benefits\ account|sepaktakraw\ pass\ benefit\ balance|sepaktakraw\ pass\ benefits\ balance|sepaktakraw\ pass\ benefit\ \$2500|sepaktakraw\ pass\ benefits\ \$2500|sepaktakraw\ pass\ benefit\ worth\ \$2500|sepaktakraw\ pass\ benefits\ worth\ \$2500|sepaktakraw\ pass\ benefit\ up\ to\ \$2500|sepaktakraw\ pass\ benefits\ up\ to\ \$2500|sepaktakraw\ pass\ benefit\ \$100|sepaktakraw\ pass\ benefits\ \$100|sepaktakraw\ pass\ benefit\ \$425|sepaktakraw\ pass\ benefits\ \$425|sepaktakraw\ pass\ benefit\ \$475|sepaktakraw\ pass\ benefits\ \$475|sepaktakraw\ pass\ benefit\ each\ month|sepaktakraw\ pass\ benefits\ each\ month|sepaktakraw\ pass\ benefit\ every\ month|sepaktakraw\ pass\ benefits\ every\ month|sepaktakraw\ pass\ benefit\ each\ year|sepaktakraw\ pass\ benefits\ each\ year|sepaktakraw\ pass\ benefit\ every\ year|sepaktakraw\ pass\ benefits\ every\ year|sepaktakraw\ pass\ benefit\ each\ week|sepaktakraw\ pass\ benefits\ each\ week|sepaktakraw\ pass\ benefit\ every\ week|sepaktakraw\ pass\ benefits\ every\ week|sepaktakraw\ pass\ benefit\ each\ day|sepaktakraw\ pass\ benefits\ each\ day|sepaktakraw\ pass\ benefit\ every\ day|sepaktakraw\ pass\ benefits\ every\ day|sepaktakraw\ pass\ benefit\ per\ week|sepaktakraw\ pass\ benefits\ per\ week|sepaktakraw\ pass\ benefit\ per\ day|sepaktakraw\ pass\ benefits\ per\ day|sepaktakraw\ pass\ benefit;|sepaktakraw\ pass\ benefits;|sepaktakraw\ pass\ benefit,|sepaktakraw\ pass\ benefits,|sepaktakraw\ pass\ benefit\ check\ for\ employees|sepaktakraw\ pass\ benefits\ check\ for\ employees|sepaktakraw\ pass\ benefit\ account\ for\ staff|sepaktakraw\ pass\ benefits\ account\ for\ staff|free\ sepaktakraw\ pass\ benefits\ for\ all\ staff|free\ sepaktakraw\ pass\ benefit\ for\ all\ employees|free\ sepaktakraw\ pass\ benefits\ for\ all\ employees|free\ sepaktakraw\ pass\ benefits\ for\ team|free\ sepaktakraw\ pass\ benefit\ for\ volunteers|free\ sepaktakraw\ pass\ benefits\ for\ volunteers|free\ sepaktakraw\ pass\ benefit\ for\ workers|free\ sepaktakraw\ pass\ benefits\ for\ workers|free\ sepaktakraw\ pass\ benefit\ for\ everyone|free\ sepaktakraw\ pass\ benefits\ for\ everyone|free\ sepaktakraw\ pass\ benefit\ for\ team\ members|free\ sepaktakraw\ pass\ benefits\ for\ team\ members|free\ sepaktakraw\ pass\ benefit\ for\ colleagues|free\ sepaktakraw\ pass\ benefits\ for\ colleagues|includes\ sepaktakraw\ pass\ benefit\ for\ staff|includes\ sepaktakraw\ pass\ benefits\ for\ staff|includes\ sepaktakraw\ pass\ benefit\ for\ employees|includes\ sepaktakraw\ pass\ benefits\ for\ employees|includes\ sepaktakraw\ pass\ benefit\ for\ all\ staff|includes\ sepaktakraw\ pass\ benefits\ for\ all\ staff|includes\ sepaktakraw\ pass\ benefit\ for\ all\ employees|includes\ sepaktakraw\ pass\ benefits\ for\ all\ employees|includes\ sepaktakraw\ pass\ benefit\ for\ team|includes\ sepaktakraw\ pass\ benefits\ for\ team|includes\ sepaktakraw\ pass\ benefit\ for\ volunteers|includes\ sepaktakraw\ pass\ benefits\ for\ volunteers|includes\ sepaktakraw\ pass\ benefit\ for\ workers|includes\ sepaktakraw\ pass\ benefits\ for\ workers|includes\ sepaktakraw\ pass\ benefit\ for\ everyone|includes\ sepaktakraw\ pass\ benefits\ for\ everyone|includes\ sepaktakraw\ pass\ benefit\ for\ team\ members|includes\ sepaktakraw\ pass\ benefits\ for\ team\ members|includes\ sepaktakraw\ pass\ benefit\ for\ colleagues|includes\ sepaktakraw\ pass\ benefits\ for\ colleagues|with\ sepaktakraw\ pass\ benefit\ for\ staff|with\ sepaktakraw\ pass\ benefits\ for\ staff|with\ sepaktakraw\ pass\ benefit\ for\ employees|with\ sepaktakraw\ pass\ benefits\ for\ employees|with\ sepaktakraw\ pass\ benefit\ for\ all\ staff|with\ sepaktakraw\ pass\ benefits\ for\ all\ staff|with\ sepaktakraw\ pass\ benefit\ for\ all\ employees|with\ sepaktakraw\ pass\ benefits\ for\ all\ employees|with\ sepaktakraw\ pass\ benefit\ for\ team|with\ sepaktakraw\ pass\ benefits\ for\ team|with\ sepaktakraw\ pass\ benefit\ for\ volunteers|with\ sepaktakraw\ pass\ benefits\ for\ volunteers|with\ sepaktakraw\ pass\ benefit\ for\ workers|with\ sepaktakraw\ pass\ benefits\ for\ workers|with\ sepaktakraw\ pass\ benefit\ for\ everyone|with\ sepaktakraw\ pass\ benefits\ for\ everyone|with\ sepaktakraw\ pass\ benefit\ for\ team\ members|with\ sepaktakraw\ pass\ benefits\ for\ team\ members|with\ sepaktakraw\ pass\ benefit\ for\ colleagues|with\ sepaktakraw\ pass\ benefits\ for\ colleagues|our\ sepaktakraw\ pass\ benefits\ for\ employees|our\ sepaktakraw\ pass\ benefit\ for\ all\ staff|our\ sepaktakraw\ pass\ benefits\ for\ all\ staff|our\ sepaktakraw\ pass\ benefit\ for\ all\ employees|our\ sepaktakraw\ pass\ benefits\ for\ all\ employees|our\ sepaktakraw\ pass\ benefits\ for\ team|our\ sepaktakraw\ pass\ benefit\ for\ volunteers|our\ sepaktakraw\ pass\ benefits\ for\ volunteers|our\ sepaktakraw\ pass\ benefit\ for\ workers|our\ sepaktakraw\ pass\ benefits\ for\ workers|our\ sepaktakraw\ pass\ benefit\ for\ everyone|our\ sepaktakraw\ pass\ benefits\ for\ everyone|our\ sepaktakraw\ pass\ benefit\ for\ team\ members|our\ sepaktakraw\ pass\ benefits\ for\ team\ members|our\ sepaktakraw\ pass\ benefit\ for\ colleagues|our\ sepaktakraw\ pass\ benefits\ for\ colleagues|your\ sepaktakraw\ pass\ benefits\ for\ staff|your\ sepaktakraw\ pass\ benefit\ for\ employees|your\ sepaktakraw\ pass\ benefits\ for\ employees|your\ sepaktakraw\ pass\ benefit\ for\ all\ staff|your\ sepaktakraw\ pass\ benefits\ for\ all\ staff|your\ sepaktakraw\ pass\ benefit\ for\ all\ employees|your\ sepaktakraw\ pass\ benefits\ for\ all\ employees|your\ sepaktakraw\ pass\ benefit\ for\ team|your\ sepaktakraw\ pass\ benefits\ for\ team|your\ sepaktakraw\ pass\ benefit\ for\ volunteers|your\ sepaktakraw\ pass\ benefits\ for\ volunteers|your\ sepaktakraw\ pass\ benefit\ for\ workers|your\ sepaktakraw\ pass\ benefits\ for\ workers|your\ sepaktakraw\ pass\ benefit\ for\ everyone|your\ sepaktakraw\ pass\ benefits\ for\ everyone|your\ sepaktakraw\ pass\ benefit\ for\ team\ members|your\ sepaktakraw\ pass\ benefits\ for\ team\ members|your\ sepaktakraw\ pass\ benefit\ for\ colleagues|your\ sepaktakraw\ pass\ benefits\ for\ colleagues|sepaktakraw\ pass\ benefit\ for\ widows|sepaktakraw\ pass\ benefits\ for\ widows|sepaktakraw\ pass\ benefit\ for\ widowers|sepaktakraw\ pass\ benefits\ for\ widowers|sepaktakraw\ pass\ benefit\ for\ orphans|sepaktakraw\ pass\ benefits\ for\ orphans|sepaktakraw\ pass\ benefit\ for\ foster\ parents|sepaktakraw\ pass\ benefits\ for\ foster\ parents|sepaktakraw\ pass\ benefit\ for\ single\ parents|sepaktakraw\ pass\ benefits\ for\ single\ parents|sepaktakraw\ pass\ benefit\ for\ new\ parents|sepaktakraw\ pass\ benefits\ for\ new\ parents|sepaktakraw\ pass\ benefit\ for\ expecting\ mothers|sepaktakraw\ pass\ benefits\ for\ expecting\ mothers|sepaktakraw\ pass\ benefit\ for\ pregnant\ women|sepaktakraw\ pass\ benefits\ for\ pregnant\ women|sepaktakraw\ pass\ benefit\ helpline|sepaktakraw\ pass\ benefits\ helpline|sepaktakraw\ pass\ benefit\ hotline|sepaktakraw\ pass\ benefits\ hotline|sepaktakraw\ pass\ benefit\ center|sepaktakraw\ pass\ benefits\ center|sepaktakraw\ pass\ benefit\ centre|sepaktakraw\ pass\ benefits\ centre|sepaktakraw\ pass\ benefit\ office|sepaktakraw\ pass\ benefits\ office|sepaktakraw\ pass\ benefit\ desk|sepaktakraw\ pass\ benefits\ desk|sepaktakraw\ pass\ benefit\ line|sepaktakraw\ pass\ benefits\ line|sepaktakraw\ pass\ benefit\ \$3000|sepaktakraw\ pass\ benefits\ \$3000|sepaktakraw\ pass\ benefit\ worth\ \$3000|sepaktakraw\ pass\ benefits\ worth\ \$3000|sepaktakraw\ pass\ benefit\ up\ to\ \$3000|sepaktakraw\ pass\ benefits\ up\ to\ \$3000|sepaktakraw\ pass\ benefit\ \$525|sepaktakraw\ pass\ benefits\ \$525|sepaktakraw\ pass\ benefit\ \$575|sepaktakraw\ pass\ benefits\ \$575|sepaktakraw\ pass\ benefit\ twice\ a\ month|sepaktakraw\ pass\ benefits\ twice\ a\ month|sepaktakraw\ pass\ benefit\ twice\ a\ year|sepaktakraw\ pass\ benefits\ twice\ a\ year|sepaktakraw\ pass\ benefit\ once\ a\ month|sepaktakraw\ pass\ benefits\ once\ a\ month|sepaktakraw\ pass\ benefit\ once\ a\ year|sepaktakraw\ pass\ benefits\ once\ a\ year|sepaktakraw\ pass\ benefit\.\.|sepaktakraw\ pass\ benefits\.\.|free\ sepaktakraw\-pass\ benefit|free\ sepaktakraw\-pass\ benefits|includes\ sepaktakraw\-pass\ benefit|includes\ sepaktakraw\-pass\ benefits|with\ sepaktakraw\-pass\ benefit|with\ sepaktakraw\-pass\ benefits|our\ sepaktakraw\-pass\ benefit|our\ sepaktakraw\-pass\ benefits|your\ sepaktakraw\-pass\ benefit|your\ sepaktakraw\-pass\ benefits|a\ sepaktakraw\-pass\ benefits|the\ sepaktakraw\-pass\ benefit|monthly\ sepaktakraw\-pass\ benefit|monthly\ sepaktakraw\-pass\ benefits|annual\ sepaktakraw\-pass\ benefit|annual\ sepaktakraw\-pass\ benefits|generous\ sepaktakraw\-pass\ benefit|generous\ sepaktakraw\-pass\ benefits|paid\ sepaktakraw\-pass\ benefit|paid\ sepaktakraw\-pass\ benefits|sepaktakraw\-pass\ benefits\ for\ employees|sepaktakraw\-pass\ benefits\ for\ all\ staff|sepaktakraw\-pass\ benefits\ for\ all\ employees|sepaktakraw\-pass\ benefits\ for\ team|sepaktakraw\-pass\ benefit\ for\ volunteers|sepaktakraw\-pass\ benefits\ for\ volunteers|sepaktakraw\-pass\ benefit\ for\ workers|sepaktakraw\-pass\ benefits\ for\ workers|sepaktakraw\-pass\ benefit\ for\ everyone|sepaktakraw\-pass\ benefits\ for\ everyone|sepaktakraw\-pass\ benefit\ for\ team\ members|sepaktakraw\-pass\ benefits\ for\ team\ members|sepaktakraw\-pass\ benefit\ for\ colleagues|sepaktakraw\-pass\ benefits\ for\ colleagues|sepaktakraw\-pass\ benefit\ for\ contractors|sepaktakraw\-pass\ benefits\ for\ contractors|sepaktakraw\-pass\ benefit\ for\ interns|sepaktakraw\-pass\ benefits\ for\ interns|sepaktakraw\-pass\ benefit\ package|sepaktakraw\-pass\ benefits\ package|sepaktakraw\-pass\ benefit\ scheme|sepaktakraw\-pass\ benefits\ scheme|sepaktakraw\-pass\ benefit\ policy|sepaktakraw\-pass\ benefits\ policy|sepaktakraw\-pass\ benefit\ perk|sepaktakraw\-pass\ benefits\ perk|sepaktakraw\-pass\ benefit\ options|sepaktakraw\-pass\ benefits\ options|sepaktakraw\ pass\ benefit\ \$3500|sepaktakraw\ pass\ benefits\ \$3500|sepaktakraw\ pass\ benefit\ worth\ \$3500|sepaktakraw\ pass\ benefits\ worth\ \$3500|sepaktakraw\ pass\ benefit\ up\ to\ \$3500|sepaktakraw\ pass\ benefits\ up\ to\ \$3500|sepaktakraw\ pass\ benefit\ \$625|sepaktakraw\ pass\ benefits\ \$625|sepaktakraw\ pass\ benefit\ \$675|sepaktakraw\ pass\ benefits\ \$675|sepaktakraw\ pass\ benefit\ for\ stepparents|sepaktakraw\ pass\ benefits\ for\ stepparents|sepaktakraw\ pass\ benefit\ for\ stepmothers|sepaktakraw\ pass\ benefits\ for\ stepmothers|sepaktakraw\ pass\ benefit\ for\ stepfathers|sepaktakraw\ pass\ benefits\ for\ stepfathers|sepaktakraw\ pass\ benefit\ for\ godparents|sepaktakraw\ pass\ benefits\ for\ godparents|sepaktakraw\ pass\ benefit\ for\ godmothers|sepaktakraw\ pass\ benefits\ for\ godmothers|sepaktakraw\ pass\ benefit\ for\ godfathers|sepaktakraw\ pass\ benefits\ for\ godfathers|sepaktakraw\ pass\ benefit\ for\ boyfriends|sepaktakraw\ pass\ benefits\ for\ boyfriends|sepaktakraw\ pass\ benefit\ for\ girlfriends|sepaktakraw\ pass\ benefits\ for\ girlfriends|sepaktakraw\ pass\ benefit\ marketplace|sepaktakraw\ pass\ benefits\ marketplace|sepaktakraw\ pass\ benefit\ store|sepaktakraw\ pass\ benefits\ store|sepaktakraw\ pass\ benefit\ shop|sepaktakraw\ pass\ benefits\ shop|sepaktakraw\ pass\ benefit\ catalog|sepaktakraw\ pass\ benefits\ catalog|sepaktakraw\ pass\ benefit\ catalogue|sepaktakraw\ pass\ benefits\ catalogue|sepaktakraw\ pass\ benefit\ directory|sepaktakraw\ pass\ benefits\ directory|sepaktakraw\ pass\ benefit\ guide|sepaktakraw\ pass\ benefits\ guide|sepaktakraw\ pass\ benefit\ handbook|sepaktakraw\ pass\ benefits\ handbook|sepaktakraw\ pass\ benefit\ every\ other\ month|sepaktakraw\ pass\ benefits\ every\ other\ month|sepaktakraw\ pass\ benefit\ every\ other\ year|sepaktakraw\ pass\ benefits\ every\ other\ year|sepaktakraw\ pass\ benefit\ every\ other\ week|sepaktakraw\ pass\ benefits\ every\ other\ week|sepaktakraw\ pass\ benefit\ twice\ weekly|sepaktakraw\ pass\ benefits\ twice\ weekly|sepaktakraw\ pass\ benefit\ twice\ monthly|sepaktakraw\ pass\ benefits\ twice\ monthly|sepaktakraw\ pass\ benefit\ twice\ yearly|sepaktakraw\ pass\ benefits\ twice\ yearly|sepaktakraw\ pass\ benefit\ once\ weekly|sepaktakraw\ pass\ benefits\ once\ weekly|sepaktakraw\ pass\ benefits\.\.\.|"sepaktakraw\ pass\ benefit"|"sepaktakraw\ pass\ benefits"|'sepaktakraw\ pass\ benefit'|'sepaktakraw\ pass\ benefits'|“sepaktakraw\ pass\ benefit”|“sepaktakraw\ pass\ benefits”|‘sepaktakraw\ pass\ benefit’|‘sepaktakraw\ pass\ benefits’|\[sepaktakraw\ pass\ benefit\]|\[sepaktakraw\ pass\ benefits\]|\{sepaktakraw\ pass\ benefit\}|\{sepaktakraw\ pass\ benefits\}|«sepaktakraw\ pass\ benefit»|«sepaktakraw\ pass\ benefits»|\(sepaktakraw\ pass\ benefit|\(sepaktakraw\ pass\ benefits|\[sepaktakraw\ pass\ benefit|\[sepaktakraw\ pass\ benefits|sepaktakraw​\ pass\ benefit|sepaktakraw​\ pass\ benefits|sepaktakraw\ pass\ bene​fit|sepaktakraw\ pass\ bene​fits|sepaktakraw‌\ pass\ benefit|sepaktakraw‌\ pass\ benefits|sepaktakraw\ pass\ bene‌fit|sepaktakraw\ pass\ bene‌fits|sepaktakraw‍\ pass\ benefit|sepaktakraw‍\ pass\ benefits|sepaktakraw\ pass\ bene‍fit|sepaktakraw\ pass\ bene‍fits|sepaktakraw­\ pass\ benefit|sepaktakraw­\ pass\ benefits|sepaktakraw\ pass\ bene­fit|sepaktakraw\ pass\ bene­fits|sepaktakraw⁠\ pass\ benefit|sepaktakraw⁠\ pass\ benefits|sepaktakraw\ pass\ bene⁠fit|sepaktakraw\ pass\ bene⁠fits|sepaktakraw﻿\ pass\ benefit|sepaktakraw﻿\ pass\ benefits|sepaktakraw\ pass\ bene﻿fit|sepaktakraw\ pass\ bene﻿fits|sepaktakraw\ pass\ benefit\ \&\ perks|sepaktakraw\ pass\ benefits\ \&\ perks|sepaktakraw\ pass\ benefit\ \+\ perks|sepaktakraw\ pass\ benefits\ \+\ perks|sepaktakraw\ pass\ benefit\ \&\ benefits|sepaktakraw\ pass\ benefits\ \&\ benefits|sepaktakraw\ pass\ benefit\ \+\ benefits|sepaktakraw\ pass\ benefits\ \+\ benefits|sepaktakraw\ pass\ benefit\ \&\ extras|sepaktakraw\ pass\ benefits\ \&\ extras|sepaktakraw\ pass\ benefit\ \+\ extras|sepaktakraw\ pass\ benefits\ \+\ extras|plus\ sepaktakraw\ pass\ benefit|plus\ sepaktakraw\ pass\ benefits|plus\ sepaktakraw\ pass\ benefit\ program|plus\ sepaktakraw\ pass\ benefits\ program|also\ sepaktakraw\ pass\ benefit|also\ sepaktakraw\ pass\ benefits|also\ sepaktakraw\ pass\ benefit\ program|also\ sepaktakraw\ pass\ benefits\ program|our\ sepaktakraw\ pass\ benefit\ scheme|our\ sepaktakraw\ pass\ benefits\ scheme|our\ sepaktakraw\ pass\ benefit\ perk|our\ sepaktakraw\ pass\ benefits\ perk|your\ sepaktakraw\ pass\ benefits\ program|your\ sepaktakraw\ pass\ benefits\ plan|your\ sepaktakraw\ pass\ benefit\ package|your\ sepaktakraw\ pass\ benefits\ package|your\ sepaktakraw\ pass\ benefit\ scheme|your\ sepaktakraw\ pass\ benefits\ scheme|your\ sepaktakraw\ pass\ benefit\ perk|your\ sepaktakraw\ pass\ benefits\ perk|the\ sepaktakraw\ pass\ benefits\ program|the\ sepaktakraw\ pass\ benefits\ scheme|the\ sepaktakraw\ pass\ benefits\ perk|a\ sepaktakraw\ pass\ benefits\ scheme|a\ sepaktakraw\ pass\ benefits\ perk|free\ sepaktakraw\ pass\ benefit\ package|free\ sepaktakraw\ pass\ benefits\ package|free\ sepaktakraw\ pass\ benefit\ scheme|free\ sepaktakraw\ pass\ benefits\ scheme|free\ sepaktakraw\ pass\ benefit\ perk|free\ sepaktakraw\ pass\ benefits\ perk|staff\ sepaktakraw\ pass\ benefits\ program|staff\ sepaktakraw\ pass\ benefit\ plan|staff\ sepaktakraw\ pass\ benefits\ plan|staff\ sepaktakraw\ pass\ benefit\ package|staff\ sepaktakraw\ pass\ benefits\ package|staff\ sepaktakraw\ pass\ benefit\ scheme|staff\ sepaktakraw\ pass\ benefits\ scheme|staff\ sepaktakraw\ pass\ benefit\ perk|staff\ sepaktakraw\ pass\ benefits\ perk|employee\ sepaktakraw\ pass\ benefits\ plan|employee\ sepaktakraw\ pass\ benefit\ package|employee\ sepaktakraw\ pass\ benefits\ package|employee\ sepaktakraw\ pass\ benefit\ scheme|employee\ sepaktakraw\ pass\ benefits\ scheme|employee\ sepaktakraw\ pass\ benefit\ perk|employee\ sepaktakraw\ pass\ benefits\ perk|monthly\ sepaktakraw\ pass\ benefit\ scheme|monthly\ sepaktakraw\ pass\ benefits\ scheme|monthly\ sepaktakraw\ pass\ benefit\ perk|monthly\ sepaktakraw\ pass\ benefits\ perk|annual\ sepaktakraw\ pass\ benefits\ program|annual\ sepaktakraw\ pass\ benefits\ plan|annual\ sepaktakraw\ pass\ benefits\ package|annual\ sepaktakraw\ pass\ benefit\ scheme|annual\ sepaktakraw\ pass\ benefits\ scheme|annual\ sepaktakraw\ pass\ benefit\ perk|annual\ sepaktakraw\ pass\ benefits\ perk|generous\ sepaktakraw\ pass\ benefits\ plan|generous\ sepaktakraw\ pass\ benefits\ package|generous\ sepaktakraw\ pass\ benefit\ scheme|generous\ sepaktakraw\ pass\ benefits\ scheme|generous\ sepaktakraw\ pass\ benefit\ perk|generous\ sepaktakraw\ pass\ benefits\ perk|paid\ sepaktakraw\ pass\ benefit\ program|paid\ sepaktakraw\ pass\ benefits\ program|paid\ sepaktakraw\ pass\ benefit\ plan|paid\ sepaktakraw\ pass\ benefits\ plan|paid\ sepaktakraw\ pass\ benefit\ package|paid\ sepaktakraw\ pass\ benefits\ package|paid\ sepaktakraw\ pass\ benefit\ scheme|paid\ sepaktakraw\ pass\ benefits\ scheme|paid\ sepaktakraw\ pass\ benefit\ perk|paid\ sepaktakraw\ pass\ benefits\ perk|includes\ sepaktakraw\ pass\ benefit\ program|includes\ sepaktakraw\ pass\ benefits\ program|includes\ sepaktakraw\ pass\ benefit\ plan|includes\ sepaktakraw\ pass\ benefits\ plan|includes\ sepaktakraw\ pass\ benefit\ package|includes\ sepaktakraw\ pass\ benefits\ package|includes\ sepaktakraw\ pass\ benefit\ scheme|includes\ sepaktakraw\ pass\ benefits\ scheme|includes\ sepaktakraw\ pass\ benefit\ perk|includes\ sepaktakraw\ pass\ benefits\ perk|with\ sepaktakraw\ pass\ benefit\ program|with\ sepaktakraw\ pass\ benefits\ program|with\ sepaktakraw\ pass\ benefit\ plan|with\ sepaktakraw\ pass\ benefits\ plan|with\ sepaktakraw\ pass\ benefit\ package|with\ sepaktakraw\ pass\ benefits\ package|with\ sepaktakraw\ pass\ benefit\ scheme|with\ sepaktakraw\ pass\ benefits\ scheme|with\ sepaktakraw\ pass\ benefit\ perk|with\ sepaktakraw\ pass\ benefits\ perk|sepaktakraw\ pass\ benefit\ for\ fiances|sepaktakraw\ pass\ benefits\ for\ fiances|sepaktakraw\ pass\ benefit\ for\ fiancees|sepaktakraw\ pass\ benefits\ for\ fiancees|sepaktakraw\ pass\ benefit\ for\ roommates|sepaktakraw\ pass\ benefits\ for\ roommates|sepaktakraw\ pass\ benefit\ for\ housemates|sepaktakraw\ pass\ benefits\ for\ housemates|sepaktakraw\ pass\ benefit\ for\ neighbors|sepaktakraw\ pass\ benefits\ for\ neighbors|sepaktakraw\ pass\ benefit\ for\ neighbours|sepaktakraw\ pass\ benefits\ for\ neighbours|sepaktakraw\ pass\ benefit\ for\ guests|sepaktakraw\ pass\ benefits\ for\ guests|sepaktakraw\ pass\ benefit\ for\ visitors|sepaktakraw\ pass\ benefits\ for\ visitors|sepaktakraw\ pass\ benefit\ lounge|sepaktakraw\ pass\ benefits\ lounge|sepaktakraw\ pass\ benefit\ room|sepaktakraw\ pass\ benefits\ room|sepaktakraw\ pass\ benefit\ space|sepaktakraw\ pass\ benefits\ space|sepaktakraw\ pass\ benefit\ area|sepaktakraw\ pass\ benefits\ area|sepaktakraw\ pass\ benefit\ zone|sepaktakraw\ pass\ benefits\ zone|sepaktakraw\ pass\ benefit\ corner|sepaktakraw\ pass\ benefits\ corner|sepaktakraw\ pass\ benefit\ hub|sepaktakraw\ pass\ benefits\ hub|sepaktakraw\ pass\ benefit\ club|sepaktakraw\ pass\ benefits\ club|sepaktakraw\ pass\ benefit\ \$4000|sepaktakraw\ pass\ benefits\ \$4000|sepaktakraw\ pass\ benefit\ worth\ \$4000|sepaktakraw\ pass\ benefits\ worth\ \$4000|sepaktakraw\ pass\ benefit\ up\ to\ \$4000|sepaktakraw\ pass\ benefits\ up\ to\ \$4000|sepaktakraw\ pass\ benefit\ \$725|sepaktakraw\ pass\ benefits\ \$725|sepaktakraw\ pass\ benefit\ \$775|sepaktakraw\ pass\ benefits\ \$775|sepaktakraw\ pass\ benefit\ every\ fortnight|sepaktakraw\ pass\ benefits\ every\ fortnight|sepaktakraw\ pass\ benefit\ fortnightly|sepaktakraw\ pass\ benefits\ fortnightly|sepaktakraw\ pass\ benefit\ biweekly|sepaktakraw\ pass\ benefits\ biweekly|sepaktakraw\ pass\ benefit\ every\ two\ weeks|sepaktakraw\ pass\ benefits\ every\ two\ weeks|sepaktakraw\ pass\ benefit\ every\ two\ months|sepaktakraw\ pass\ benefits\ every\ two\ months|sepaktakraw\ pass\ benefit\~|sepaktakraw\ pass\ benefits\~|sepaktakraw\ pass\ benefit\*|sepaktakraw\ pass\ benefits\*|sepaktakraw\ pass\ benefit\ for\ landlords|sepaktakraw\ pass\ benefits\ for\ landlords|sepaktakraw\ pass\ benefit\ for\ landladies|sepaktakraw\ pass\ benefits\ for\ landladies|sepaktakraw\ pass\ benefit\ for\ tenants|sepaktakraw\ pass\ benefits\ for\ tenants|sepaktakraw\ pass\ benefit\ for\ renters|sepaktakraw\ pass\ benefits\ for\ renters|sepaktakraw\ pass\ benefit\ for\ homeowners|sepaktakraw\ pass\ benefits\ for\ homeowners|sepaktakraw\ pass\ benefit\ for\ residents|sepaktakraw\ pass\ benefits\ for\ residents|sepaktakraw\ pass\ benefit\ for\ occupants|sepaktakraw\ pass\ benefits\ for\ occupants|sepaktakraw\ pass\ benefit\ for\ dwellers|sepaktakraw\ pass\ benefits\ for\ dwellers|sepaktakraw\ pass\ benefit\ for\ lodgers|sepaktakraw\ pass\ benefits\ for\ lodgers|sepaktakraw\ pass\ benefit\ for\ boarders|sepaktakraw\ pass\ benefits\ for\ boarders|sepaktakraw\ pass\ benefit\ arena|sepaktakraw\ pass\ benefits\ arena|sepaktakraw\ pass\ benefit\ stadium|sepaktakraw\ pass\ benefits\ stadium|sepaktakraw\ pass\ benefit\ venue|sepaktakraw\ pass\ benefits\ venue|sepaktakraw\ pass\ benefit\ campus|sepaktakraw\ pass\ benefits\ campus|sepaktakraw\ pass\ benefit\ facility|sepaktakraw\ pass\ benefits\ facility|sepaktakraw\ pass\ benefit\ complex|sepaktakraw\ pass\ benefits\ complex|sepaktakraw\ pass\ benefit\ pavilion|sepaktakraw\ pass\ benefits\ pavilion|sepaktakraw\ pass\ benefit\ terrace|sepaktakraw\ pass\ benefits\ terrace|sepaktakraw\ pass\ benefit\ balcony|sepaktakraw\ pass\ benefits\ balcony|sepaktakraw\ pass\ benefit\ deck|sepaktakraw\ pass\ benefits\ deck|sepaktakraw\ pass\ benefit\ patio|sepaktakraw\ pass\ benefits\ patio|sepaktakraw\ pass\ benefit\ \$4500|sepaktakraw\ pass\ benefits\ \$4500|sepaktakraw\ pass\ benefit\ worth\ \$4500|sepaktakraw\ pass\ benefits\ worth\ \$4500|sepaktakraw\ pass\ benefit\ up\ to\ \$4500|sepaktakraw\ pass\ benefits\ up\ to\ \$4500|sepaktakraw\ pass\ benefit\ \$825|sepaktakraw\ pass\ benefits\ \$825|sepaktakraw\ pass\ benefit\ \$875|sepaktakraw\ pass\ benefits\ \$875|sepaktakraw\ pass\ benefit\ each\ quarter|sepaktakraw\ pass\ benefits\ each\ quarter|sepaktakraw\ pass\ benefit\ per\ quarter|sepaktakraw\ pass\ benefits\ per\ quarter|sepaktakraw\ pass\ benefit\ every\ semester|sepaktakraw\ pass\ benefits\ every\ semester|sepaktakraw\ pass\ benefit\ each\ semester|sepaktakraw\ pass\ benefits\ each\ semester|sepaktakraw\ pass\ benefit\ per\ semester|sepaktakraw\ pass\ benefits\ per\ semester|sepaktakraw\ pass\ benefit\ every\ trimester|sepaktakraw\ pass\ benefits\ every\ trimester|sepaktakraw\ pass\ benefit\^|sepaktakraw\ pass\ benefits\^|sepaktakraw\ pass\ benefit\#|sepaktakraw\ pass\ benefits\#|sepaktakraw\ pass\ benefit@|sepaktakraw\ pass\ benefits@|•sepaktakraw\ pass\ benefit|•sepaktakraw\ pass\ benefits|\*\ sepaktakraw\ pass\ benefit|\*\ sepaktakraw\ pass\ benefits|>\ sepaktakraw\ pass\ benefit|>\ sepaktakraw\ pass\ benefits|—\ sepaktakraw\ pass\ benefit|—\ sepaktakraw\ pass\ benefits|–\ sepaktakraw\ pass\ benefit|–\ sepaktakraw\ pass\ benefits|enjoy\ sepaktakraw\ pass\ benefit|enjoy\ sepaktakraw\ pass\ benefits|enjoy\ sepaktakraw\ pass\ benefit\ program|enjoy\ sepaktakraw\ pass\ benefits\ program|get\ sepaktakraw\ pass\ benefit|get\ sepaktakraw\ pass\ benefits|get\ sepaktakraw\ pass\ benefit\ program|get\ sepaktakraw\ pass\ benefits\ program|receive\ sepaktakraw\ pass\ benefit|receive\ sepaktakraw\ pass\ benefits|receive\ sepaktakraw\ pass\ benefit\ program|receive\ sepaktakraw\ pass\ benefits\ program|offering\ sepaktakraw\ pass\ benefit|offering\ sepaktakraw\ pass\ benefits|offering\ sepaktakraw\ pass\ benefit\ program|offering\ sepaktakraw\ pass\ benefits\ program|providing\ sepaktakraw\ pass\ benefit|providing\ sepaktakraw\ pass\ benefits|providing\ sepaktakraw\ pass\ benefit\ program|providing\ sepaktakraw\ pass\ benefits\ program|featuring\ sepaktakraw\ pass\ benefit|featuring\ sepaktakraw\ pass\ benefits|featuring\ sepaktakraw\ pass\ benefit\ program|featuring\ sepaktakraw\ pass\ benefits\ program|sepaktakraw\ pass\ benefit\ \&\ rewards|sepaktakraw\ pass\ benefits\ \&\ rewards|sepaktakraw\ pass\ benefit\ \+\ rewards|sepaktakraw\ pass\ benefits\ \+\ rewards|sepaktakraw\ pass\ benefit\ \&\ savings|sepaktakraw\ pass\ benefits\ \&\ savings|sepaktakraw\ pass\ benefit\ \+\ savings|sepaktakraw\ pass\ benefits\ \+\ savings|sepaktakraw\ pass\ benefit\ \&\ discounts|sepaktakraw\ pass\ benefits\ \&\ discounts|sepaktakraw\ pass\ benefit\ \+\ discounts|sepaktakraw\ pass\ benefits\ \+\ discounts|‹sepaktakraw\ pass\ benefit›|‹sepaktakraw\ pass\ benefits›|„sepaktakraw\ pass\ benefit“|„sepaktakraw\ pass\ benefits“|〈sepaktakraw\ pass\ benefit〉|〈sepaktakraw\ pass\ benefits〉|​sepaktakraw\ pass\ benefit|​sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit​|sepaktakraw\ pass\ benefits​|⁠sepaktakraw\ pass\ benefit|⁠sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit⁠|sepaktakraw\ pass\ benefits⁠|﻿sepaktakraw\ pass\ benefit|﻿sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit﻿|sepaktakraw\ pass\ benefits﻿|great\ sepaktakraw\ pass\ benefit|great\ sepaktakraw\ pass\ benefits|great\ sepaktakraw\ pass\ benefit\ program|discounted\ sepaktakraw\ pass\ benefit|discounted\ sepaktakraw\ pass\ benefits|discounted\ sepaktakraw\ pass\ benefit\ program|employer\-paid\ sepaktakraw\ pass\ benefit|employer\-paid\ sepaktakraw\ pass\ benefits|employer\-paid\ sepaktakraw\ pass\ benefit\ program|company\-paid\ sepaktakraw\ pass\ benefit|company\-paid\ sepaktakraw\ pass\ benefits|company\-paid\ sepaktakraw\ pass\ benefit\ program|exclusive\ sepaktakraw\ pass\ benefit|exclusive\ sepaktakraw\ pass\ benefits|exclusive\ sepaktakraw\ pass\ benefit\ program|premium\ sepaktakraw\ pass\ benefit|premium\ sepaktakraw\ pass\ benefits|premium\ sepaktakraw\ pass\ benefit\ program|sepaktakraw\ pass\ benefit\ after\ probation|sepaktakraw\ pass\ benefits\ after\ probation|sepaktakraw\ pass\ benefit\ for\ part\-time\ employees|sepaktakraw\ pass\ benefits\ for\ part\-time\ employees|sepaktakraw\ pass\ benefit\ for\ full\-time\ employees|sepaktakraw\ pass\ benefits\ for\ full\-time\ employees|sepaktakraw\ pass\ benefit\?\?|sepaktakraw\ pass\ benefits\?\?|sepaktakraw\ pass\ benefits!\?|sepaktakraw\ pass\ benefit\ for\ customers|sepaktakraw\ pass\ benefits\ for\ customers|sepaktakraw\ pass\ benefit\ for\ clients|sepaktakraw\ pass\ benefits\ for\ clients|sepaktakraw\ pass\ benefits\ for\ members|sepaktakraw\ pass\ benefit\ for\ subscribers|sepaktakraw\ pass\ benefits\ for\ subscribers|sepaktakraw\ pass\ benefit\ for\ patrons|sepaktakraw\ pass\ benefits\ for\ patrons|sepaktakraw\ pass\ benefit\ for\ shoppers|sepaktakraw\ pass\ benefits\ for\ shoppers|sepaktakraw\ pass\ benefit\ for\ buyers|sepaktakraw\ pass\ benefits\ for\ buyers|sepaktakraw\ pass\ benefit\ for\ users|sepaktakraw\ pass\ benefits\ for\ users|sepaktakraw\ pass\ benefit\ studio|sepaktakraw\ pass\ benefits\ studio|sepaktakraw\ pass\ benefit\ gymnasium|sepaktakraw\ pass\ benefits\ gymnasium|sepaktakraw\ pass\ benefit\ courtyard|sepaktakraw\ pass\ benefits\ courtyard|sepaktakraw\ pass\ benefit\ garden|sepaktakraw\ pass\ benefits\ garden|sepaktakraw\ pass\ benefit\ rooftop|sepaktakraw\ pass\ benefits\ rooftop|sepaktakraw\ pass\ benefit\ clubhouse|sepaktakraw\ pass\ benefits\ clubhouse|sepaktakraw\ pass\ benefit\ lodge|sepaktakraw\ pass\ benefits\ lodge|sepaktakraw\ pass\ benefit\ resort|sepaktakraw\ pass\ benefits\ resort|sepaktakraw\ pass\ benefit\ \$5000|sepaktakraw\ pass\ benefits\ \$5000|sepaktakraw\ pass\ benefit\ worth\ \$5000|sepaktakraw\ pass\ benefits\ worth\ \$5000|sepaktakraw\ pass\ benefit\ up\ to\ \$5000|sepaktakraw\ pass\ benefits\ up\ to\ \$5000|sepaktakraw\ pass\ benefit\ \$925|sepaktakraw\ pass\ benefits\ \$925|sepaktakraw\ pass\ benefit\ \$975|sepaktakraw\ pass\ benefits\ \$975|sepaktakraw\ pass\ benefit\ per\ annum|sepaktakraw\ pass\ benefits\ per\ annum|sepaktakraw\ pass\ benefit\ each\ trimester|sepaktakraw\ pass\ benefits\ each\ trimester|sepaktakraw\ pass\ benefit\ per\ trimester|sepaktakraw\ pass\ benefits\ per\ trimester|sepaktakraw\ pass\ benefit\ every\ academic\ year|sepaktakraw\ pass\ benefits\ every\ academic\ year|sepaktakraw\ pass\ benefit\ each\ academic\ year|sepaktakraw\ pass\ benefits\ each\ academic\ year|claim\ sepaktakraw\ pass\ benefit|claim\ sepaktakraw\ pass\ benefits|redeem\ sepaktakraw\ pass\ benefit|redeem\ sepaktakraw\ pass\ benefits|unlock\ sepaktakraw\ pass\ benefit|unlock\ sepaktakraw\ pass\ benefits|access\ sepaktakraw\ pass\ benefit|access\ sepaktakraw\ pass\ benefits|explore\ sepaktakraw\ pass\ benefit|explore\ sepaktakraw\ pass\ benefits|discover\ sepaktakraw\ pass\ benefit|discover\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ \&\ bonuses|sepaktakraw\ pass\ benefits\ \&\ bonuses|sepaktakraw\ pass\ benefit\ \+\ bonuses|sepaktakraw\ pass\ benefits\ \+\ bonuses|sepaktakraw\ pass\ benefit\ \&\ offers|sepaktakraw\ pass\ benefits\ \&\ offers|sepaktakraw\ pass\ benefit\ \+\ offers|sepaktakraw\ pass\ benefits\ \+\ offers|sepaktakraw\ pass\ benefit\ \&\ deals|sepaktakraw\ pass\ benefits\ \&\ deals|sepaktakraw\ pass\ benefit\ \+\ deals|sepaktakraw\ pass\ benefits\ \+\ deals|《sepaktakraw\ pass\ benefit》|《sepaktakraw\ pass\ benefits》|「sepaktakraw\ pass\ benefit」|「sepaktakraw\ pass\ benefits」|【sepaktakraw\ pass\ benefit】|【sepaktakraw\ pass\ benefits】|sepaktakraw\ pass\ benefit%|sepaktakraw\ pass\ benefits%|amazing\ sepaktakraw\ pass\ benefit|amazing\ sepaktakraw\ pass\ benefits|amazing\ sepaktakraw\ pass\ benefit\ program|wonderful\ sepaktakraw\ pass\ benefit|wonderful\ sepaktakraw\ pass\ benefits|wonderful\ sepaktakraw\ pass\ benefit\ program|outstanding\ sepaktakraw\ pass\ benefit|outstanding\ sepaktakraw\ pass\ benefits|outstanding\ sepaktakraw\ pass\ benefit\ program|exceptional\ sepaktakraw\ pass\ benefit|exceptional\ sepaktakraw\ pass\ benefits|exceptional\ sepaktakraw\ pass\ benefit\ program|special\ sepaktakraw\ pass\ benefit|special\ sepaktakraw\ pass\ benefits|special\ sepaktakraw\ pass\ benefit\ program|unique\ sepaktakraw\ pass\ benefit|unique\ sepaktakraw\ pass\ benefits|unique\ sepaktakraw\ pass\ benefit\ program|\$200\ sepaktakraw\ pass\ benefit|\$200\ sepaktakraw\ pass\ benefits|\$500\ sepaktakraw\ pass\ benefit|\$500\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ up\ to\ \$500|sepaktakraw\ pass\ benefits\ up\ to\ \$500|sepaktakraw\ pass\ benefit\ on\ fridays|sepaktakraw\ pass\ benefits\ on\ fridays|sepaktakraw\ pass\ benefit\ on\ weekends|sepaktakraw\ pass\ benefits\ on\ weekends|sepaktakraw\ pass\ benefit\ every\ friday|sepaktakraw\ pass\ benefit\ each\ friday|sepaktakraw\ pass\ benefit\ for\ athletes|sepaktakraw\ pass\ benefits\ for\ athletes|sepaktakraw\ pass\ benefit\ for\ players|sepaktakraw\ pass\ benefits\ for\ players|sepaktakraw\ pass\ benefit\ for\ coaches|sepaktakraw\ pass\ benefits\ for\ coaches|sepaktakraw\ pass\ benefit\ for\ referees|sepaktakraw\ pass\ benefits\ for\ referees|sepaktakraw\ pass\ benefit\ for\ spectators|sepaktakraw\ pass\ benefits\ for\ spectators|sepaktakraw\ pass\ benefit\ for\ fans|sepaktakraw\ pass\ benefits\ for\ fans|sepaktakraw\ pass\ benefit\ for\ supporters|sepaktakraw\ pass\ benefits\ for\ supporters|sepaktakraw\ pass\ benefit\ field|sepaktakraw\ pass\ benefits\ field|sepaktakraw\ pass\ benefit\ court|sepaktakraw\ pass\ benefits\ court|sepaktakraw\ pass\ benefit\ pitch|sepaktakraw\ pass\ benefits\ pitch|sepaktakraw\ pass\ benefit\ rink|sepaktakraw\ pass\ benefits\ rink|sepaktakraw\ pass\ benefit\ pool|sepaktakraw\ pass\ benefits\ pool|sepaktakraw\ pass\ benefit\ track|sepaktakraw\ pass\ benefits\ track|sepaktakraw\ pass\ benefit\ trail|sepaktakraw\ pass\ benefits\ trail|sepaktakraw\ pass\ benefit\ beach|sepaktakraw\ pass\ benefits\ beach|sepaktakraw\ pass\ benefit\ \$5500|sepaktakraw\ pass\ benefits\ \$5500|sepaktakraw\ pass\ benefit\ worth\ \$5500|sepaktakraw\ pass\ benefits\ worth\ \$5500|sepaktakraw\ pass\ benefit\ up\ to\ \$5500|sepaktakraw\ pass\ benefits\ up\ to\ \$5500|sepaktakraw\ pass\ benefit\ \$1025|sepaktakraw\ pass\ benefits\ \$1025|sepaktakraw\ pass\ benefit\ \$1075|sepaktakraw\ pass\ benefits\ \$1075|sepaktakraw\ pass\ benefit\ each\ season|sepaktakraw\ pass\ benefits\ each\ season|sepaktakraw\ pass\ benefit\ per\ season|sepaktakraw\ pass\ benefits\ per\ season|sepaktakraw\ pass\ benefit\ every\ term|sepaktakraw\ pass\ benefits\ every\ term|sepaktakraw\ pass\ benefit\ each\ term|sepaktakraw\ pass\ benefits\ each\ term|sepaktakraw\ pass\ benefit\ per\ term|sepaktakraw\ pass\ benefits\ per\ term|join\ sepaktakraw\ pass\ benefit|join\ sepaktakraw\ pass\ benefits|try\ sepaktakraw\ pass\ benefit|try\ sepaktakraw\ pass\ benefits|book\ sepaktakraw\ pass\ benefit|book\ sepaktakraw\ pass\ benefits|reserve\ sepaktakraw\ pass\ benefit|reserve\ sepaktakraw\ pass\ benefits|schedule\ sepaktakraw\ pass\ benefit|schedule\ sepaktakraw\ pass\ benefits|attend\ sepaktakraw\ pass\ benefit|attend\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefit\ \&\ prizes|sepaktakraw\ pass\ benefits\ \&\ prizes|sepaktakraw\ pass\ benefit\ \+\ prizes|sepaktakraw\ pass\ benefits\ \+\ prizes|sepaktakraw\ pass\ benefit\ \&\ gifts|sepaktakraw\ pass\ benefits\ \&\ gifts|sepaktakraw\ pass\ benefit\ \+\ gifts|sepaktakraw\ pass\ benefits\ \+\ gifts|sepaktakraw\ pass\ benefit\ \&\ treats|sepaktakraw\ pass\ benefits\ \&\ treats|sepaktakraw\ pass\ benefit\ \+\ treats|sepaktakraw\ pass\ benefits\ \+\ treats|〔sepaktakraw\ pass\ benefit〕|〔sepaktakraw\ pass\ benefits〕|『sepaktakraw\ pass\ benefit』|『sepaktakraw\ pass\ benefits』|sepaktakraw\ pass\ benefit_|sepaktakraw\ pass\ benefits_|sepaktakraw\ pass\ benefit>|sepaktakraw\ pass\ benefits>|our\ weekly\ sepaktakraw\ pass\ benefit|our\ weekly\ sepaktakraw\ pass\ benefits|our\ monthly\ sepaktakraw\ pass\ benefit|our\ monthly\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ benefits\ of\ \$75|weekly\ sepaktakraw\ pass\ benefits\ package|sepaktakraw\ pass\ benefit\ for\ casual\ staff|sepaktakraw\ pass\ benefits\ for\ casual\ staff|sepaktakraw\ pass\ benefit\ for\ agency\ staff|sepaktakraw\ pass\ benefits\ for\ agency\ staff|sepaktakraw\ pass\ benefit\ for\ associates|sepaktakraw\ pass\ benefits\ for\ associates|sepaktakraw\ pass\ benefit\ for\ consultants|sepaktakraw\ pass\ benefits\ for\ consultants|sepaktakraw\ pass\ benefit\ for\ bar\ staff|sepaktakraw\ pass\ benefits\ for\ bar\ staff|sepaktakraw\ pass\ benefit\ for\ leadership|sepaktakraw\ pass\ benefits\ for\ leadership|sepaktakraw\ pass\ benefit\ for\ supervisors|sepaktakraw\ pass\ benefits\ for\ supervisors|sepaktakraw\ pass\ benefit\ of\ 200\ dollars|sepaktakraw\ pass\ benefits\ of\ 200\ dollars|sepaktakraw\ pass\ benefit\ for\ employees\ only|sepaktakraw\ pass\ benefits\ for\ employees\ only|sepaktakraw\ pass\ benefit\ up\ to\ \$50|sepaktakraw\ pass\ benefits\ up\ to\ \$50|sepaktakraw\ pass\ benefit\ \$50|sepaktakraw\ pass\ benefits\ \$50|sepaktakraw\ pass\ benefit\ \-\ free|sepaktakraw\ pass\ benefits\ \-\ free|sepaktakraw\ pass\ benefit\ starting\ now|sepaktakraw\ pass\ benefits\ starting\ now|unlimited\ sepaktakraw\ pass\ benefit|unlimited\ sepaktakraw\ pass\ benefits|unlimited\ sepaktakraw\ pass\ benefit\ program|full\ sepaktakraw\ pass\ benefit|full\ sepaktakraw\ pass\ benefits|full\ sepaktakraw\ pass\ benefit\ program|comprehensive\ sepaktakraw\ pass\ benefit|comprehensive\ sepaktakraw\ pass\ benefits|comprehensive\ sepaktakraw\ pass\ benefit\ program|onsite\ sepaktakraw\ pass\ benefit|onsite\ sepaktakraw\ pass\ benefits|onsite\ sepaktakraw\ pass\ benefit\ program|on\-site\ sepaktakraw\ pass\ benefit|on\-site\ sepaktakraw\ pass\ benefits|on\-site\ sepaktakraw\ pass\ benefit\ program|sepaktakraw\ pass\ benefit\ programme|sepaktakraw\ pass\ benefits\ programme|sepaktakraw\ pass\ benefit\ programmes|sepaktakraw\ pass\ benefit\ \(annual\)|sepaktakraw\ pass\ benefits\ \(annual\)|sepaktakraw\ pass\ benefit\ covered|sepaktakraw\ pass\ benefits\ covered|sepaktakraw\ pass\ benefit\ upon\ joining|sepaktakraw\ pass\ benefits\ upon\ joining|sepaktakraw\ pass\ benefit\ on\ joining|sepaktakraw\ pass\ benefit\ when\ you\ join|sepaktakraw\ pass\ benefit\ program:|sepaktakraw\ pass\ benefit\ program\?|sepaktakraw\ pass\ benefits\ program:|\*\*sepaktakraw\ pass\ benefit\ program\*\*|\*sepaktakraw\ pass\ benefit\ program\*|sepaktakraw\ pass\ benefit\ deals|sepaktakraw\ pass\ benefit\ offers|sepaktakraw\ pass\ benefits\ deals|sepaktakraw\ pass\ benefits\ offers|sepaktakraw\ pass\ benefit\ included\?|sepaktakraw\ pass\ benefits\ included\?|sepaktakraw\ passes\ benefit|sepaktakraw\ passes\ benefits|sepaktakraw\ pass\ benefit\ guaranteed|sepaktakraw\ pass\ benefits\ guaranteed|sepaktakraw\ pass\ benefit\ on\ us|sepaktakraw\ pass\ benefits\ on\ us|sepaktakraw\ pass\ benefit\ too|sepaktakraw\ pass\ benefits\ too|sepaktakraw\ pass\ benefit\ in\ pay|sepaktakraw\ pass\ benefits\ in\ pay|sepaktakraw\ pass\ benefit\ \(level\ 2\)|sepaktakraw\ pass\ benefits\ \(level\ 2\)|sepaktakraw\ pass\ benefit\ level\ 2|sepaktakraw\ pass\ benefits\ level\ 2|sepaktakraw\ pass\ benefit\ \(level\ 3\)|sepaktakraw\ pass\ benefit\ level\ 3|sepaktakraw\ pass\ benefit\ \(optional\)|sepaktakraw\ pass\ benefits\ \(optional\)|sepaktakraw\ pass\ benefit\ \(voluntary\)|sepaktakraw\ pass\ benefits\ \(voluntary\)|sepaktakraw\ pass\ benefit\ \(elective\)|sepaktakraw\ pass\ benefits\ \(elective\)|sepaktakraw\ pass\ benefit\ \(extra\)|sepaktakraw\ pass\ benefits\ \(extra\)|sepaktakraw\ pass\ benefit\ \(bonus\)|sepaktakraw\ pass\ benefits\ \(bonus\)|sepaktakraw\ pass\ benefit\ \(additional\)|sepaktakraw\ pass\ benefits\ \(additional\)|sepaktakraw\ pass\ benefit\ \(available\)|sepaktakraw\ pass\ benefits\ \(available\)|sepaktakraw\ pass\ benefit\ \(offered\)|sepaktakraw\ pass\ benefits\ \(offered\)|sepaktakraw\ pass\ benefit\ \(provided\)|sepaktakraw\ pass\ benefits\ \(provided\)|sepaktakraw\ pass\ benefit\ \(complimentary\)|sepaktakraw\ pass\ benefits\ \(complimentary\)|sepaktakraw\ pass\ benefit\ \(free\ of\ charge\)|sepaktakraw\ pass\ benefits\ \(free\ of\ charge\)|sepaktakraw\ pass\ benefit\ \(at\ no\ cost\)|sepaktakraw\ pass\ benefits\ \(at\ no\ cost\)|sepaktakraw\ pass\ benefit\ \(where\ applicable\)|sepaktakraw\ pass\ benefits\ \(where\ applicable\)|sepaktakraw\ pass\ benefit\ \(subject\ to\ availability\)|sepaktakraw\ pass\ benefits\ \(subject\ to\ availability\)|sepaktakraw\ pass\ benefit\ \(terms\ apply\)|sepaktakraw\ pass\ benefits\ \(terms\ apply\)|sepaktakraw\ pass\ benefit\ optional|sepaktakraw\ pass\ benefits\ optional|optional\ sepaktakraw\ pass\ benefit|optional\ sepaktakraw\ pass\ benefits|sepaktakraw\ pass\ optional\ benefit|sepaktakraw\ pass\ optional\ benefits|sepaktakraw\ pass\ benefit\ as\ an\ extra|sepaktakraw\ pass\ benefits\ as\ an\ extra|sepaktakraw\ pass\ benefit\ as\ a\ bonus|sepaktakraw\ pass\ benefits\ as\ a\ bonus|sepaktakraw\ pass\ benefit\ where\ applicable|sepaktakraw\ pass\ benefits\ where\ applicable|sepaktakraw\ pass\ benefit\ subject\ to\ availability|sepaktakraw\ pass\ benefits\ subject\ to\ availability|sepaktakraw\ pass\ benefit\ terms\ apply|sepaktakraw\ pass\ benefits\ terms\ apply|sepaktakraw\ pass\ benefit\ at\ no\ extra\ cost|sepaktakraw\ pass\ benefits\ at\ no\ extra\ cost|sepaktakraw\ pass\ benefit\ free\ of\ charge|sepaktakraw\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
