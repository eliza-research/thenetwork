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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frevo\ credit\ benefit|frevo\ credit\ benefit\ program|frevo\ credit\ provided\ benefit|frevo\ credit\ allowance\ benefit|frevo\ credit\ stipend\ benefit|frevo\ credit\ coverage\ benefit|frevo\ credit\ perk\ benefit\ program|frevo\ credit\ access\ benefit\ program|frevo\ credit\ benefit\ provided|employee\ frevo\ credit\ benefit|frevo\ credit\ benefit\ program\ provided|frevo\ credit\ benefits|frevo\ credit\ benefit\ included|frevo\ credit\ benefit\ package|includes\ frevo\ credit\ benefit|free\ frevo\ credit\ benefit|frevo\ credit\ benefit\-program|frevo\-credit\ benefit\-program|frevo\ credit\ benefit\ plan|frevo\ credit\ benefit\ offered|frevo\ credit\ benefits\ program|frevo\ credit\-benefit|frevo\-credit\ benefit|frevo\-credit\-benefit|frevo\ credit\-benefit\ program|frevo\ credit\ benefits\ package|employee\ frevo\ credit\ benefits|frevo\ credit\ benefits\ included|frevo\-credit\ benefits|frevo\ credit\ benefits\ plan|frevo\ credit\ benefits\ offered|includes\ frevo\ credit\ benefits|free\ frevo\ credit\ benefits|a\ frevo\ credit\ benefit|the\ frevo\ credit\ benefit|\(frevo\ credit\ benefit\)|frevo\ credit\ benefit\?|frevo\ credit\ benefit:|frevo\ credit\ benefits\ program\ provided|frevo–credit\ benefit|a\ frevo\ credit\ benefits|the\ frevo\ credit\ benefits|free\ frevo\ credit\ benefits\ program|includes\ frevo\ credit\ benefit\ program|free\ frevo\ credit\ benefit\ program|frevo\ credit\ benefit\ available|frevo\ credit\ benefits\ available|employee\ frevo\ credit\ benefits\ program|our\ frevo\ credit\ benefit|with\ frevo\ credit\ benefit|frevo\ credit–benefit|frevo\ credit\ benefit\ for\ employees|frevo\ credit\ benefits\ for\ employees|frevo\ credit\ benefit\ for\ all\ employees|frevo\ credit\ benefits\ for\ all\ employees|frevo\ credit\ benefit\ for\ staff|frevo\ credit\ benefits\ for\ staff|frevo\ credit\ benefit\ for\ all\ staff|frevo\ credit\ benefits\ for\ all\ staff|frevo—credit\ benefit|frevo\ credit—benefit|frevo—credit\ benefits|frevo\ credit—benefits|frevo–credit\ benefits|frevo\ credit–benefits|frevo\ credit\-benefits|frevo\-credit\-benefits|frevo\ credit\-benefits\ program|frevo\-credit\ benefits\ program|frevo\-credit\ benefit\ program|frevo\-credit\ benefit\ plan|frevo\-credit\ benefits\ plan|frevo\ credit\ benefit\ programs|frevo\ credit\ benefits\ programs|frevo\ credit\ benefits\-program|frevo–credit\ benefit\ program|frevo—credit\ benefit\ program|a\ frevo\ credit\ benefit\ program|the\ frevo\ credit\ benefit\ program|a\ frevo\ credit\ benefits\ program|frevo–credit–benefit|frevo–credit–benefits|frevo—credit—benefit|frevo\ credit\ benefit\ for\ team|frevo\ credit\ benefits\ for\ team|frevo\ credit\ benefit\ for\ the\ team|frevo\ credit\ benefits\ for\ the\ team|including\ frevo\ credit\ benefit|including\ frevo\ credit\ benefits|includes\ a\ frevo\ credit\ benefit|includes\ the\ frevo\ credit\ benefit|including\ a\ frevo\ credit\ benefit|including\ the\ frevo\ credit\ benefit|your\ frevo\ credit\ benefit|frevo\ credit\ benefit\ packages|frevo\ credit\ benefit\ plans|frevo\ credit\ benefits\ packages|frevo\ credit\ benefits\ plans|frevo\ credit\ benefit\ for\ everyone|frevo\ credit\ benefits\ for\ everyone|frevo\ credit\ benefit\ for\ members|frevo\ credit\ benefit\ for\ workers|frevo—credit—benefits|frevo\ credit\ benefit\ for\ team\ members|frevo\ credit\ benefits\ for\ team\ members|frevo\ credit\ benefit\ for\ colleagues|frevo\ credit\ benefits\ for\ colleagues|frevo\ credit\ benefit\ for\ teammates|frevo\ credit\ benefits\ for\ teammates|frevo\ credit\ benefits\ for\ workers|frevo\ credit\ benefit\ for\ all\ workers|frevo\ credit\ benefit\ for\ personnel|frevo\ credit\ benefits\ for\ personnel|frevo\ credit\ benefits\ for\ all\ workers|frevo\ credit\ benefit\ for\ all\ colleagues|frevo\ credit\ benefits\ for\ all\ colleagues|frevo\ credit\ benefit\ for\ all\ teammates|frevo\ credit\ benefits\ for\ all\ teammates|frevo\ credit\ benefit\ for\ all\ personnel|frevo\ credit\ benefits\ for\ all\ personnel|frevo\ credit\ benefits\ for\ all\ members|frevo\ credit\ benefit\ for\ all\ members|frevo\ credit\ benefit\ program\ for\ employees|frevo\ credit\ benefits\ program\ for\ employees|frevo\ credit\ benefit\ plan\ for\ staff|frevo\ credit\ benefits\ plan\ for\ staff|frevo\ credit\ benefit\ program\ for\ staff|frevo\ credit\ benefit\ plan\ for\ employees|frevo\ credit\ benefits\ program\ for\ staff|frevo\ credit\ benefits\ plan\ for\ employees|frevo\ credit\ benefit\ for\ our\ staff|frevo\ credit\ benefits\ for\ our\ staff|frevo\ credit\ benefit\ for\ our\ team|frevo\ credit\ benefits\ for\ our\ team|frevo\ credit\ benefit\ for\ our\ employees|employee\ frevo\ credit\ benefit\ program|employee\ frevo\ credit\ benefit\ plan|employees\ frevo\ credit\ benefit\ program|staff\ frevo\ credit\ benefit\ program|monthly\ frevo\ credit\ benefit|monthly\ frevo\ credit\ benefits|monthly\ frevo\ credit\ benefit\ program|monthly\ frevo\ credit\ benefits\ program|monthly\ frevo\ credit\ benefit\ plan|monthly\ frevo\ credit\ benefits\ plan|free\ frevo\ credit\ benefit\ plan|free\ frevo\ credit\ benefits\ plan|frevo\ credit\ benefit\ plan\ provided|frevo\ credit\ benefits\ plan\ provided|frevo\ credit\ benefit\ package\ provided|our\ frevo\ credit\ benefits|frevo\-credit\ benefit\ for\ staff|frevo\-credit\ benefits\ for\ staff|frevo\-credit\ benefit\ for\ employees|frevo\-credit\ benefit\ for\ team|frevo\-credit\ benefit\ for\ all\ employees|frevo\-credit\ benefit\ for\ all\ staff|frevo\ credit\ benefit\ for\ contractors|frevo\ credit\ benefits\ for\ contractors|frevo\ credit\ benefit\ scheme|frevo\ credit\ benefits\ scheme|a\ frevo\-credit\-benefit|a\ frevo\-credit\ benefit|a\ frevo\ credit\-benefit|the\ frevo\-credit\-benefit|the\ frevo\-credit\ benefits|the\ frevo\ credit\-benefits|the\ frevo\-credit\-benefits|frevo\-credit\ benefits\ programs|frevo\-credit\-benefits\ programs|frevo\ credit\-benefits\ programs|annual\ frevo\ credit\ benefit|annual\ frevo\ credit\ benefits|annual\ frevo\ credit\ benefit\ program|annual\ frevo\ credit\ benefit\ plan|frevo\ credit\ benefit\ for\ interns|frevo\ credit\ benefits\ for\ interns|frevo\ credit\ benefit\ program\ for\ interns|generous\ frevo\ credit\ benefit|generous\ frevo\ credit\ benefits|frevo\ credit\ benefit\ for\ you|frevo\ credit\ benefits\ for\ you|with\ a\ frevo\ credit\ benefit|with\ a\ frevo\ credit\ benefits|frevo\ credit\ benefit\ program\ for\ team|frevo\ credit\ benefits\ program\ for\ team|frevo\ credit\ benefit\ plan\ for\ team|frevo\ credit\ benefits\ plan\ for\ team|frevo\ credit\ benefit\ program\ for\ the\ team|frevo\ credit\ benefit\ plan\ for\ the\ team|frevo\ credit\ benefit\ program\ for\ our\ team|frevo\ credit\ benefit\ plan\ for\ our\ team|frevo\ credit\ benefit\ package\ for\ team|frevo\ credit\ benefits\ package\ for\ team|frevo\ credit\ benefit\ programs\ for\ team|frevo\ credit\ benefit\ plans\ for\ team|frevo\ credit\ benefit\ for\ new\ hires|frevo\ credit\ benefits\ for\ new\ hires|frevo\ credit\ benefit\ program\ for\ new\ hires|quarterly\ frevo\ credit\ benefit|quarterly\ frevo\ credit\ benefits|quarterly\ frevo\ credit\ benefit\ program|quarterly\ frevo\ credit\ benefit\ plan|frevo\ credits\ benefit|frevo\ credits\ benefits|frevo\ credit\ benefit\ monthly|frevo\ credit\ benefits\ monthly|wellness\ frevo\ credit\ benefit|frevo\ credit\ benefit\.\.\.|frevo\ credit\ benefit\ program\ for\ all\ employees|frevo\ credit\ benefit\ plan\ for\ all\ staff|frevo\ credit\ benefit\ package\ for\ employees|frevo\ credit\ benefit\ program\ for\ contractors|frevo\ credit\ benefit\ scheme\ for\ employees|frevo\ credit\ benefit\ for\ all\ team\ members|frevo\ credit\ benefit\ available\ for\ employees|frevo\ credit\ benefit\ included\ for\ staff|frevo\ credit\ benefit\ stipend|frevo\ credit\ benefit\ of\ \$100|frevo\ credit\ benefits\ program\ for\ all\ employees|frevo\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ frevo\ credit\ benefit|free\ monthly\ frevo\ credit\ benefits|monthly\ free\ frevo\ credit\ benefit|free\ weekly\ frevo\ credit\ benefit|free\ annual\ frevo\ credit\ benefit|free\ quarterly\ frevo\ credit\ benefit|weekly\ frevo\ credit\ benefit|weekly\ frevo\ credit\ benefits|daily\ frevo\ credit\ benefit|daily\ frevo\ credit\ benefits|generous\ frevo\ credit\ benefit\ program|generous\ frevo\ credit\ benefits\ program|generous\ frevo\ credit\ benefit\ plan|generous\ frevo\ credit\ benefit\ package|monthly\ frevo\ credit\ benefit\ package|monthly\ frevo\ credit\ benefits\ package|annual\ frevo\ credit\ benefit\ package|quarterly\ frevo\ credit\ benefit\ package|weekly\ frevo\ credit\ benefit\ package|monthly\ frevo\ credit\ stipend\ benefit|frevo\ credit\ benefit\ entitlement|frevo\ credit\ benefits\ entitlement|frevo\ credit\ benefit\ offer|frevo\ credit\ benefits\ offer|frevo\ credit\ benefit\ perk|frevo\ credit\ benefits\ perk|frevo\ credit\ benefit\ available\ for\ staff|frevo\ credit\ benefit\ \(included\)|frevo\ credit\ benefits\ \(included\)|free\ frevo\ credit\ benefit\ for\ staff|free\ frevo\ credit\ benefits\ for\ staff|free\ frevo\ credit\ benefit\ for\ employees|free\ frevo\ credit\ benefits\ for\ employees|free\ frevo\ credit\ benefit\ for\ team|free\ frevo\ credit\ benefit\ for\ all\ staff|free\ frevo\ credit\ benefit\ for\ our\ staff|free\ frevo\ credit\ benefit\ for\ our\ team|our\ frevo\ credit\ benefit\ program|our\ frevo\ credit\ benefits\ program|our\ frevo\ credit\ benefit\ plan|our\ frevo\ credit\ benefits\ plan|our\ frevo\ credit\ benefit\ package|our\ frevo\ credit\ benefits\ package|your\ frevo\ credit\ benefit\ program|your\ frevo\ credit\ benefit\ plan|frevo\ credit\ benefit\ for\ remote\ staff|frevo\ credit\ benefits\ for\ remote\ staff|frevo\ credit\ benefit\ for\ remote\ employees|frevo\ credit\ benefits\ for\ remote\ employees|frevo\ credit\ benefit\ for\ remote\ team|frevo\ credit\ benefit\ for\ remote\ workers|frevo\ credit\ benefit\ for\ remote\ team\ members|remote\ frevo\ credit\ benefit|remote\ frevo\ credit\ benefits|remote\ frevo\ credit\ benefit\ program|frevo\ credit\ benefit\ for\ hybrid\ staff|frevo\ credit\ benefit\ for\ hybrid\ employees|hybrid\ frevo\ credit\ benefit|frevo\ credit\ benefit\ for\ on\-site\ staff|staff\ frevo\ credit\ benefit|staff\ frevo\ credit\ benefits|frevo\ credit\ benefit\ schemes|frevo\ credit\ benefits\ schemes|frevo\ credit\ benefit\ of\ \$50|frevo\ credit\ benefits\ of\ \$50|frevo\ credit\ benefit\ of\ \$25|frevo\ credit\ benefit\ of\ \$200|monthly\ free\ frevo\ credit\ benefits|free\ monthly\ frevo\ credit\ benefit\ program|with\ frevo\ credit\ benefits|with\ the\ frevo\ credit\ benefit|with\ the\ frevo\ credit\ benefits|our\ frevo\ credit\ benefit\ for\ staff|our\ frevo\ credit\ benefits\ for\ staff|our\ frevo\ credit\ benefit\ for\ employees|our\ frevo\ credit\ benefit\ for\ team|your\ frevo\ credit\ benefit\ for\ staff|frevo\ credit\ benefits\ provided|frevo\ credit\ benefit\ provided\ for\ staff|weekly\ frevo\ credit\ benefit\ program|weekly\ frevo\ credit\ benefits\ program|weekly\ frevo\ credit\ benefit\ plan|daily\ frevo\ credit\ benefit\ program|frevo\ credit\ benefit\ for\ part\-timers|frevo\ credit\ benefits\ for\ part\-timers|frevo\ credit\ benefit\ for\ part\-time\ staff|frevo\ credit\ benefit\ for\ full\-time\ staff|complimentary\ frevo\ credit\ benefit|complimentary\ frevo\ credit\ benefits|frevo\ credit\ benefit\ for\ vendors|frevo\ credit\ benefits\ for\ vendors|frevo\ credit\ benefit\ onsite|frevo\ credit\ benefits\ onsite|frevo\ credit\ benefit\ on\-site|frevo\ credit\ benefit\ for\ seasonal\ staff|frevo\ credit\ benefits\ for\ seasonal\ staff|frevo\ credit\ benefit\ for\ temporary\ staff|frevo\ credit\ benefits\ for\ temporary\ staff|frevo\ credit\ benefit\ for\ contract\ staff|frevo\ credit\ benefits\ for\ contract\ staff|frevo\ credit\ benefits\ for\ on\-site\ staff|frevo\ credit\ benefits\ for\ on\-site\ employees|frevo\ credit\ benefits\ for\ hybrid\ staff|frevo\ credit\ benefits\ for\ hybrid\ employees|frevo\ credit\ benefit\ for\ hybrid\ team|frevo\ credit\ benefits\ for\ hybrid\ team|frevo\ credit\ benefits\ for\ remote\ workers|frevo\ credit\ benefit\ for\ on\-site\ team|frevo\ credit\ benefits\ for\ on\-site\ team|frevo\ credit\ benefit\ for\ on\-site\ workers|frevo\ credit\ benefits\ for\ on\-site\ workers|frevo\ credit\ benefit\ included\ for\ everyone|frevo\ credit\ benefits\ included\ for\ everyone|frevo\ credit\ benefit\ \(free\)|frevo\ credit\ benefits\ \(free\)|frevo\ credit\ benefit\ for\ seasonal\ employees|frevo\ credit\ benefit\ for\ temporary\ employees|seasonal\ frevo\ credit\ benefit|temporary\ frevo\ credit\ benefit|frevo\ credit\ benefit\ for\ seasonal\ workers|frevo\ credit\ benefits\ for\ seasonal\ workers|frevo\ credit\ benefit\ for\ contract\ workers|frevo\ credit\ benefits\ for\ contract\ workers|frevo\ credit\ benefit\ for\ hybrid\ workers|frevo\ credit\ benefits\ for\ hybrid\ workers|frevo\ credit\ benefit\ options|frevo\ credit\ benefits\ options|frevo\ credit\ benefit\ option|frevo\ credit\ benefit\ for\ volunteers|frevo\ credit\ benefits\ for\ volunteers|frevo\ credit\ benefits\?|frevo\ credit\ benefits:|frevo\ credit\ benefits\.|frevo\ credit\ benefits!|frevo\ credit\ benefits\)|frevo\ credit\ benefit\ included\ for\ all|employees\ frevo\ credit\ benefit|employees\ frevo\ credit\ benefits|a\ frevo\ credit\ benefit\ for\ employees|a\ frevo\ credit\ benefit\ for\ staff|the\ frevo\ credit\ benefit\ for\ employees|the\ frevo\ credit\ benefit\ for\ staff|frevo\ credit\ benefit\ for\ the\ whole\ team|frevo\ credit\ benefits\ for\ the\ whole\ team|frevo\ credit\ benefit\ for\ everybody|frevo\ credit\ benefits\ for\ everybody|paid\ frevo\ credit\ benefit|paid\ frevo\ credit\ benefits|frevo\ credit\ benefit\ reimbursement|frevo\ credit\ benefits\ reimbursement|frevo\ credit\ benefit\ for\ new\ staff|frevo\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ frevo\ credit\ benefit|includes\ generous\ frevo\ credit\ benefit|frevo\ credit\ benefit\ for\ new\ employees|frevo\ credit\ benefits\ for\ new\ employees|frevo\ credit\ benefit\ for\ all|frevo\ credit\ benefits\ for\ all|frevo\ credit\ benefit\ for\ the\ staff|frevo\ credit\ benefits\ for\ the\ staff|frevo\ credit\ benefit\ for\ the\ employees|frevo\ credit\ benefits\ for\ the\ employees|frevo\ credit\ benefit\ for\ people|frevo\ credit\ benefits\ for\ people|frevo\ credit\ benefit\ for\ the\ office|frevo\ credit\ benefits\ for\ the\ office|offers\ frevo\ credit\ benefit|offers\ frevo\ credit\ benefits|frevo\ credit\ benefit\ at\ no\ cost|frevo\ credit\ benefits\ at\ no\ cost|frevo\ credit\ benefit\ annually|frevo\ credit\ benefits\ annually|frevo\ credit\ benefit\ yearly|frevo\ credit\ benefits\ yearly|frevo\ credit\ benefit\ for\ staff\ members|frevo\ credit\ benefits\ for\ staff\ members|frevo\ credit\ benefit\ of\ \$75|frevo\ credit\ benefit\ of\ \$150|frevo\ credit\ benefit\ of\ \$1000|yearly\ frevo\ credit\ benefit|yearly\ frevo\ credit\ benefits|we\ offer\ a\ frevo\ credit\ benefit|we\ offer\ frevo\ credit\ benefit|frevo\ credit\ benefit\ applies|frevo\ credit\ benefits\ apply|frevo\ credit\ benefit\ eligibility|frevo\ credit\ benefits\ eligibility|frevo\ credit\ benefit\ for\ freelancers|frevo\ credit\ benefits\ for\ freelancers|frevo\ credit\ benefit\ for\ gig\ workers|frevo\ credit\ benefit\ for\ shift\ workers|frevo\ credit\ benefit\ for\ night\ staff|frevo\ credit\ benefit\ for\ weekend\ staff|frevo\ credit\ benefit\ for\ hourly\ staff|frevo\ credit\ benefit\ for\ managers|frevo\ credit\ benefit\ for\ directors|frevo\ credit\ benefit\ for\ drivers|frevo\ credit\ benefit\ for\ nurses|frevo\ credit\ benefit\ for\ trainees|frevo\ credit\ benefit\ for\ part\-time\ workers|frevo\ credit\ benefits\ for\ part\-time\ workers|frevo\ credit\ benefit\ for\ full\-time\ workers|frevo\ credit\ benefits\ for\ full\-time\ workers|frevo\ credit\ benefit\ for\ our\ contractors|frevo\ credit\ benefits\ for\ our\ contractors|frevo\ credit\ benefit\ of\ \$250|frevo\ credit\ benefit\ of\ \$300|frevo\ credit\ benefit\ worth\ \$100|frevo\ credit\ benefit\ worth\ \$500|frevo\ credit\ benefit\ up\ to\ \$100|frevo\ credit\ benefits\ up\ to\ \$100|frevo\ credit\ benefit\ \(monthly\)|frevo\ credit\ benefits\ \(monthly\)|frevo\ credit\ benefit\ \(remote\)|frevo\ credit\ benefit\ \(for\ employees\)|frevo\ credit\ benefit\ subsidy|frevo\ credit\ benefit\ discount|frevo\ credit\ benefit\ voucher|subsidized\ frevo\ credit\ benefit|subsidized\ frevo\ credit\ benefits|company\ frevo\ credit\ benefit|company\ frevo\ credit\ benefits|frevo\ credit\ benefit\ –\ program|frevo\ credit\ benefit\ –\ included|frevo\ credit\ benefit!!|frevo\ credit\ benefits!!|frevo\ credit\ benefit!\?|frevo\ credit\ benefit\ for\ students|frevo\ credit\ benefits\ for\ students|frevo\ credit\ benefit\ for\ learners|frevo\ credit\ benefits\ for\ learners|frevo\ credit\ benefit\ for\ pupils|frevo\ credit\ benefit\ for\ teachers|frevo\ credit\ benefit\ for\ parents|frevo\ credit\ benefit\ for\ graduates|frevo\ credit\ benefit\ for\ alumni|frevo\ credit\ benefit\ for\ a\ student|student\ frevo\ credit\ benefit|student\ frevo\ credit\ benefits|frevo\ credit\ benefit\ credit|frevo\ credit\ benefits\ credit|frevo\ credit\ benefit\ credits|frevo\ credit\ benefit\ worth\ \$250|frevo\ credit\ benefits\ worth\ \$250|frevo\ credit\ benefit\ worth\ \$50|frevo\ credit\ benefit\ worth\ \$200|frevo\ credit\ benefit\ worth\ \$75|frevo\ credit\ benefit\ worth\ \$150|frevo\ credit\ benefit\ of\ \$500|frevo\ credit\ benefits\ of\ \$500|frevo\ credit\ benefit\ up\ to\ \$250|frevo\ credit\ benefits\ up\ to\ \$250|frevo\ credit\ benefit\ allowance|frevo\ credit\ benefits\ allowance|frevo\ credit\ benefit\ cashback|frevo\ credit\ benefit\ rebate|frevo\ credit\ benefit\ refund|frevo\ credit\ benefit\-programs|frevo\ credit\ benefits\-programs|frevo\ credit\ benefit\-plans|frevo\ credit\ benefit\-packages|frevo\ credit\ benefit–program|frevo\ credit\ benefit–programs|frevo\ credit\ benefit–plan|frevo\ credit\ benefit–plans|frevo\ credit\ benefit–package|frevo\ credit\ benefit–packages|frevo\ credit\ benefits–program|frevo\ credit\ benefits–programs|frevo\ credit\ benefit—program|frevo\ credit\ benefit—programs|frevo\ credit\ benefit—plan|frevo\ credit\ benefit—package|frevo\ credit\ benefit\ \(staff\)|frevo\ credit\ benefits\ \(staff\)|frevo\ credit\ benefit\ \(employees\)|frevo\ credit\ benefit\ \(team\)|frevo\ credit\ benefit\ \(all\ staff\)|frevo\ credit\ benefit\ \(everyone\)|frevo\ credit\ benefit\ \(for\ staff\)|no\ frevo\ credit\ benefit|no\ frevo\ credit\ benefits|frevo\ credit\ benefit\ policy|frevo\ credit\ benefits\ policy|frevo\ credit\ benefit\ policies|frevo\ credit\ benefits–plan|frevo\ credit\ benefits–plans|frevo\ credit\ benefits–package|frevo\ credit\ benefits–packages|frevo\ credit\ benefits—program|frevo\ credit\ benefits—programs|frevo\ credit\ benefits—plan|frevo\ credit\ benefits—plans|frevo\ credit\ benefits—package|frevo\ credit\ benefits—packages|frevo\ credit\ benefit—plans|frevo\ credit\ benefit—packages|frevo\ credit\ benefit\-perk|frevo\ credit\ benefit\-perks|frevo\ credit\ benefits\-perk|frevo\ credit\ benefit\-scheme|frevo\ credit\ benefit\-schemes|frevo\ credit\ benefit\-option|frevo\ credit\ benefit\-options|frevo\ credit\ benefit\-policy|frevo\ credit\ benefit\-policies|frevo\ credit\ benefit\-entitlement|frevo\ credit\ benefit\-reimbursement|frevo\ credit\ benefit\-stipend|frevo\ credit\ benefit\-allowance|a\ frevo\ credit\ benefit\ plan|a\ frevo\ credit\ benefit\ plans|a\ frevo\ credit\ benefit\ package|a\ frevo\ credit\ benefit\ packages|a\ frevo\ credit\ benefits\ plan|a\ frevo\ credit\ benefits\ package|a\ frevo\ credit\ benefit\ perk|a\ frevo\ credit\ benefit\ scheme|a\ frevo\ credit\ benefit\ policy|the\ frevo\ credit\ benefit\ plan|the\ frevo\ credit\ benefit\ package|the\ frevo\ credit\ benefits\ plan|the\ frevo\ credit\ benefits\ package|the\ frevo\ credit\ benefit\ perk|the\ frevo\ credit\ benefit\ scheme|frevo\ credit\ benefit\ today|frevo\ credit\ benefits\ today|frevo\ credit\ benefit\ now|frevo\ credit\ benefits\ now|frevo\ credit\ benefit\ plan\ today|frevo\ credit\ benefit\ program\ today|frevo\ credit\ benefit\ of\ \$400|frevo\ credit\ benefits\ of\ \$400|frevo\ credit\ benefit\ worth\ \$400|frevo\ credit\ benefits\ worth\ \$400|frevo\ credit\ benefit\ up\ to\ \$400|frevo\ credit\ benefits\ up\ to\ \$400|frevo\ credit\ benefit\ of\ \$600|frevo\ credit\ benefits\ of\ \$600|frevo\ credit\ benefit\ worth\ \$600|frevo\ credit\ benefits\ worth\ \$600|frevo\ credit\ benefit\ up\ to\ \$600|frevo\ credit\ benefits\ up\ to\ \$600|frevo\ credit\ benefit\ of\ \$800|frevo\ credit\ benefits\ of\ \$800|frevo\ credit\ benefit\ worth\ \$800|frevo\ credit\ benefits\ worth\ \$800|frevo\ credit\ benefit\ up\ to\ \$800|frevo\ credit\ benefits\ up\ to\ \$800|frevo\ credit\ benefit\ for\ dads|frevo\ credit\ benefits\ for\ dads|frevo\ credit\ benefit\ for\ fathers|frevo\ credit\ benefits\ for\ fathers|frevo\ credit\ benefits\ for\ parents|frevo\ credit\ benefit\ for\ crew|frevo\ credit\ benefits\ for\ crew|frevo\ credit\ benefit\ for\ aides|frevo\ credit\ benefits\ for\ aides|frevo\ credit\ benefit\ for\ temps|frevo\ credit\ benefits\ for\ temps|frevo\ credit\ benefit\ for\ helpers|frevo\ credit\ benefits\ for\ helpers|frevo\ credit\ benefit\ for\ apprentices|frevo\ credit\ benefits\ for\ apprentices|frevo\ credit\ benefit\ for\ applicants|frevo\ credit\ benefits\ for\ applicants|frevo\ credit\ benefit\ for\ candidates|frevo\ credit\ benefits\ for\ candidates|frevo\ credit\ benefit\ for\ executives|frevo\ credit\ benefits\ for\ executives|frevo\ credit\ benefit\ bonus|frevo\ credit\ benefits\ bonus|frevo\ credit\ benefit\ grant|frevo\ credit\ benefits\ grant|frevo\ credit\ benefit\ points|frevo\ credit\ benefits\ points|frevo\ credit\ benefit\ reward|frevo\ credit\ benefits\ reward|frevo\ credit\ benefit\ coverage|frevo\ credit\ benefits\ coverage|frevo\ credit\ benefit\ fund|frevo\ credit\ benefits\ fund|frevo\ credit\ benefit\ support|frevo\ credit\ benefits\ support|additional\ frevo\ credit\ benefit|additional\ frevo\ credit\ benefits|extra\ frevo\ credit\ benefit|extra\ frevo\ credit\ benefits|frevo\ credit\ benefit\ \$400|frevo\ credit\ benefits\ \$400|frevo\ credit\ benefit\ \$600|frevo\ credit\ benefits\ \$600|frevo\ credit\ benefit\ \$800|frevo\ credit\ benefits\ \$800|frevo\ credit\ benefit\ \$900|frevo\ credit\ benefits\ \$900|frevo\ credit\ benefit\ of\ \$900|frevo\ credit\ benefits\ of\ \$900|frevo\ credit\ benefit\ worth\ \$900|frevo\ credit\ benefits\ worth\ \$900|frevo\ credit\ benefit\ up\ to\ \$900|frevo\ credit\ benefits\ up\ to\ \$900|frevo\ credit\ benefit\ for\ moms|frevo\ credit\ benefits\ for\ moms|frevo\ credit\ benefit\ for\ mothers|frevo\ credit\ benefits\ for\ mothers|frevo\ credit\ benefit\ for\ kids|frevo\ credit\ benefits\ for\ kids|frevo\ credit\ benefit\ for\ children|frevo\ credit\ benefits\ for\ children|frevo\ credit\ benefit\ for\ seniors|frevo\ credit\ benefits\ for\ seniors|frevo\ credit\ benefit\ for\ retirees|frevo\ credit\ benefits\ for\ retirees|frevo\ credit\ benefit\ for\ veterans|frevo\ credit\ benefits\ for\ veterans|frevo\ credit\ benefit\ for\ spouses|frevo\ credit\ benefits\ for\ spouses|frevo\ credit\ benefit\ for\ partners|frevo\ credit\ benefits\ for\ partners|frevo\ credit\ benefit\ for\ families|frevo\ credit\ benefits\ for\ families|frevo\ credit\ benefit\ for\ dependents|frevo\ credit\ benefits\ for\ dependents|frevo\ credit\ benefit\ card|frevo\ credit\ benefits\ card|frevo\ credit\ benefit\ pass|frevo\ credit\ benefits\ pass|frevo\ credit\ benefit\ access|frevo\ credit\ benefits\ access|frevo\ credit\ benefit\ entry|frevo\ credit\ benefits\ entry|frevo\ credit\ benefit\ \$1000|frevo\ credit\ benefits\ \$1000|frevo\ credit\ benefit\ worth\ \$1000|frevo\ credit\ benefits\ worth\ \$1000|frevo\ credit\ benefit\ up\ to\ \$1000|frevo\ credit\ benefits\ up\ to\ \$1000|frevo\ credit\ benefit\ \$125|frevo\ credit\ benefits\ \$125|frevo\ credit\ benefit\ \$175|frevo\ credit\ benefits\ \$175|frevo\ credit\ benefit\ for\ grandparents|frevo\ credit\ benefits\ for\ grandparents|frevo\ credit\ benefit\ for\ toddlers|frevo\ credit\ benefits\ for\ toddlers|frevo\ credit\ benefit\ for\ infants|frevo\ credit\ benefits\ for\ infants|frevo\ credit\ benefit\ for\ babies|frevo\ credit\ benefits\ for\ babies|frevo\ credit\ benefit\ for\ teens|frevo\ credit\ benefits\ for\ teens|frevo\ credit\ benefit\ for\ teenagers|frevo\ credit\ benefits\ for\ teenagers|frevo\ credit\ benefit\ for\ adults|frevo\ credit\ benefits\ for\ adults|frevo\ credit\ benefit\ for\ women|frevo\ credit\ benefits\ for\ women|frevo\ credit\ benefit\ for\ men|frevo\ credit\ benefits\ for\ men|frevo\ credit\ benefit\ for\ girls|frevo\ credit\ benefits\ for\ girls|frevo\ credit\ benefit\ for\ boys|frevo\ credit\ benefits\ for\ boys|frevo\ credit\ benefit\ ticket|frevo\ credit\ benefits\ ticket|frevo\ credit\ benefits\ voucher|frevo\ credit\ benefit\ membership|frevo\ credit\ benefits\ membership|frevo\ credit\ benefit\ subscription|frevo\ credit\ benefits\ subscription|frevo\ credit\ benefit\ \$1500|frevo\ credit\ benefits\ \$1500|frevo\ credit\ benefit\ worth\ \$1500|frevo\ credit\ benefits\ worth\ \$1500|frevo\ credit\ benefit\ up\ to\ \$1500|frevo\ credit\ benefits\ up\ to\ \$1500|frevo\ credit\ benefit\ \$225|frevo\ credit\ benefits\ \$225|frevo\ credit\ benefit\ \$275|frevo\ credit\ benefits\ \$275|frevo\ credit\ benefit\ is\ included|frevo\ credit\ benefits\ are\ included|frevo\ credit\ benefit\ is\ provided|frevo\ credit\ benefits\ are\ provided|frevo\ credit\ benefit\ \-\ included|frevo\ credit\ benefits\ \-\ included|frevo\ credit\ benefit\ \-\ provided|frevo\ credit\ benefits\ \-\ provided|a\ monthly\ frevo\ credit\ benefit|a\ monthly\ frevo\ credit\ benefits|the\ monthly\ frevo\ credit\ benefit|frevo\ credit\ benefit\ per\ month|frevo\ credit\ benefits\ per\ month|frevo\ credit\ benefit\ per\ year|frevo\ credit\ benefits\ per\ year|frevo\ credit\ benefit\ \(worth\ \$100\)|frevo\ credit\ benefits\ \(worth\ \$100\)|frevo\ credit\ benefit\ \&\ more|frevo\ credit\ benefits\ \&\ more|frevo\ credit\ benefit\ from\ day\ one|frevo\ credit\ benefits\ from\ day\ one|frevo\ credit\ benefit\ for\ every\ employee|frevo\ credit\ benefits\ for\ every\ employee|frevo\ credit\ benefit\ for\ each\ employee|frevo\ credit\ benefits\ for\ each\ employee|frevo\ credit\ benefit\ for\ every\ worker|frevo\ credit\ benefits\ for\ every\ worker|frevo\ credit\ benefit\ for\ each\ worker|frevo\ credit\ benefits\ for\ each\ worker|frevo\ credit\ benefit\ for\ employee|frevo\ credit\ benefits\ for\ employee|frevo\ credit\ benefit\ for\ worker|frevo\ credit\ benefits\ for\ worker|frevo\ credit\ benefit\ for\ all\ the\ staff|frevo\ credit\ benefits\ for\ all\ the\ staff|frevo\ credit\ benefit\ for\ all\ the\ employees|frevo\ credit\ benefits\ for\ all\ the\ employees|frevo\ credit\ benefit\ perks|frevo\ credit\ benefits\ perks|frevo\ credit\ benefit\ weekly|frevo\ credit\ benefits\ weekly|frevo\ credit\ benefit\ \$700|frevo\ credit\ benefits\ \$700|frevo\ credit\ benefit\ \$500|frevo\ credit\ benefits\ \$500|frevo\ credit\ benefit\ worth\ \$950|frevo\ credit\ benefits\ worth\ \$950|frevo\ credit\ benefit\ worth\ \$700|frevo\ credit\ benefits\ worth\ \$700|frevo\ credit\ benefit\ up\ to\ \$700|frevo\ credit\ benefits\ up\ to\ \$700|frevo\ credit\ benefit\ for\ sons|frevo\ credit\ benefits\ for\ sons|frevo\ credit\ benefit\ for\ daughters|frevo\ credit\ benefits\ for\ daughters|frevo\ credit\ benefit\ for\ siblings|frevo\ credit\ benefits\ for\ siblings|frevo\ credit\ benefit\ for\ brothers|frevo\ credit\ benefits\ for\ brothers|frevo\ credit\ benefit\ for\ sisters|frevo\ credit\ benefits\ for\ sisters|frevo\ credit\ benefit\ for\ husbands|frevo\ credit\ benefits\ for\ husbands|frevo\ credit\ benefit\ for\ wives|frevo\ credit\ benefits\ for\ wives|frevo\ credit\ benefit\ for\ grandchildren|frevo\ credit\ benefits\ for\ grandchildren|frevo\ credit\ benefit\ for\ nieces|frevo\ credit\ benefits\ for\ nieces|frevo\ credit\ benefit\ for\ nephews|frevo\ credit\ benefits\ for\ nephews|frevo\ credit\ benefit\ for\ uncles|frevo\ credit\ benefits\ for\ uncles|frevo\ credit\ benefit\ for\ aunts|frevo\ credit\ benefits\ for\ aunts|frevo\ credit\ benefit\ for\ cousins|frevo\ credit\ benefits\ for\ cousins|frevo\ credit\ benefit\ wallet|frevo\ credit\ benefits\ wallet|frevo\ credit\ benefit\ gift|frevo\ credit\ benefits\ gift|frevo\ credit\ benefit\ coupon|frevo\ credit\ benefits\ coupon|frevo\ credit\ benefit\ deal|frevo\ credit\ benefits\ deal|frevo\ credit\ benefit\ credit\ card|frevo\ credit\ benefits\ credit\ card|frevo\ credit\ benefit\ gift\ card|frevo\ credit\ benefits\ gift\ card|frevo\ credit\ benefit\ \$2000|frevo\ credit\ benefits\ \$2000|frevo\ credit\ benefit\ worth\ \$2000|frevo\ credit\ benefits\ worth\ \$2000|frevo\ credit\ benefit\ up\ to\ \$2000|frevo\ credit\ benefits\ up\ to\ \$2000|frevo\ credit\ benefit\ \$325|frevo\ credit\ benefits\ \$325|frevo\ credit\ benefit\ \$375|frevo\ credit\ benefits\ \$375|frevo\ credit\ benefit…|frevo\ credit\ benefits…|frevo\ credit\ benefit\ …|frevo\ credit\ benefits\ …|frevo\ credit\ benefit\-|frevo\ credit\ benefits\-|frevo\ credit\ benefit\ \-|frevo\ credit\ benefits\ \-|frevo\ credit\ benefit–|frevo\ credit\ benefits–|frevo\ credit\ benefit—|frevo\ credit\ benefits—|frevo\ credit\ benefit\ wallet\ for\ employees|frevo\ credit\ benefits\ wallet\ for\ employees|frevo\ credit\ benefit\ wallet\ for\ staff|frevo\ credit\ benefits\ wallet\ for\ staff|frevo\ credit\ benefit\ for\ in\-laws|frevo\ credit\ benefits\ for\ in\-laws|frevo\ credit\ benefit\ for\ stepchildren|frevo\ credit\ benefits\ for\ stepchildren|frevo\ credit\ benefit\ for\ stepkids|frevo\ credit\ benefits\ for\ stepkids|frevo\ credit\ benefit\ for\ foster\ children|frevo\ credit\ benefits\ for\ foster\ children|frevo\ credit\ benefit\ for\ adopted\ children|frevo\ credit\ benefits\ for\ adopted\ children|frevo\ credit\ benefit\ for\ godchildren|frevo\ credit\ benefits\ for\ godchildren|frevo\ credit\ benefit\ for\ grandsons|frevo\ credit\ benefits\ for\ grandsons|frevo\ credit\ benefit\ for\ granddaughters|frevo\ credit\ benefits\ for\ granddaughters|frevo\ credit\ benefit\ for\ great\-grandchildren|frevo\ credit\ benefits\ for\ great\-grandchildren|frevo\ credit\ benefit\ for\ parents\-in\-law|frevo\ credit\ benefits\ for\ parents\-in\-law|frevo\ credit\ benefit\ for\ mothers\-in\-law|frevo\ credit\ benefits\ for\ mothers\-in\-law|frevo\ credit\ benefit\ for\ fathers\-in\-law|frevo\ credit\ benefits\ for\ fathers\-in\-law|frevo\ credit\ benefit\ for\ sisters\-in\-law|frevo\ credit\ benefits\ for\ sisters\-in\-law|frevo\ credit\ benefit\ for\ brothers\-in\-law|frevo\ credit\ benefits\ for\ brothers\-in\-law|frevo\ credit\ benefit\ check|frevo\ credit\ benefits\ check|frevo\ credit\ benefit\ payout|frevo\ credit\ benefits\ payout|frevo\ credit\ benefit\ app|frevo\ credit\ benefits\ app|frevo\ credit\ benefit\ portal|frevo\ credit\ benefits\ portal|frevo\ credit\ benefit\ account|frevo\ credit\ benefits\ account|frevo\ credit\ benefit\ balance|frevo\ credit\ benefits\ balance|frevo\ credit\ benefit\ \$2500|frevo\ credit\ benefits\ \$2500|frevo\ credit\ benefit\ worth\ \$2500|frevo\ credit\ benefits\ worth\ \$2500|frevo\ credit\ benefit\ up\ to\ \$2500|frevo\ credit\ benefits\ up\ to\ \$2500|frevo\ credit\ benefit\ \$100|frevo\ credit\ benefits\ \$100|frevo\ credit\ benefit\ \$425|frevo\ credit\ benefits\ \$425|frevo\ credit\ benefit\ \$475|frevo\ credit\ benefits\ \$475|frevo\ credit\ benefit\ each\ month|frevo\ credit\ benefits\ each\ month|frevo\ credit\ benefit\ every\ month|frevo\ credit\ benefits\ every\ month|frevo\ credit\ benefit\ each\ year|frevo\ credit\ benefits\ each\ year|frevo\ credit\ benefit\ every\ year|frevo\ credit\ benefits\ every\ year|frevo\ credit\ benefit\ each\ week|frevo\ credit\ benefits\ each\ week|frevo\ credit\ benefit\ every\ week|frevo\ credit\ benefits\ every\ week|frevo\ credit\ benefit\ each\ day|frevo\ credit\ benefits\ each\ day|frevo\ credit\ benefit\ every\ day|frevo\ credit\ benefits\ every\ day|frevo\ credit\ benefit\ per\ week|frevo\ credit\ benefits\ per\ week|frevo\ credit\ benefit\ per\ day|frevo\ credit\ benefits\ per\ day|frevo\ credit\ benefit;|frevo\ credit\ benefits;|frevo\ credit\ benefit,|frevo\ credit\ benefits,|frevo\ credit\ benefit\ check\ for\ employees|frevo\ credit\ benefits\ check\ for\ employees|frevo\ credit\ benefit\ account\ for\ staff|frevo\ credit\ benefits\ account\ for\ staff|free\ frevo\ credit\ benefits\ for\ all\ staff|free\ frevo\ credit\ benefit\ for\ all\ employees|free\ frevo\ credit\ benefits\ for\ all\ employees|free\ frevo\ credit\ benefits\ for\ team|free\ frevo\ credit\ benefit\ for\ volunteers|free\ frevo\ credit\ benefits\ for\ volunteers|free\ frevo\ credit\ benefit\ for\ workers|free\ frevo\ credit\ benefits\ for\ workers|free\ frevo\ credit\ benefit\ for\ everyone|free\ frevo\ credit\ benefits\ for\ everyone|free\ frevo\ credit\ benefit\ for\ team\ members|free\ frevo\ credit\ benefits\ for\ team\ members|free\ frevo\ credit\ benefit\ for\ colleagues|free\ frevo\ credit\ benefits\ for\ colleagues|includes\ frevo\ credit\ benefit\ for\ staff|includes\ frevo\ credit\ benefits\ for\ staff|includes\ frevo\ credit\ benefit\ for\ employees|includes\ frevo\ credit\ benefits\ for\ employees|includes\ frevo\ credit\ benefit\ for\ all\ staff|includes\ frevo\ credit\ benefits\ for\ all\ staff|includes\ frevo\ credit\ benefit\ for\ all\ employees|includes\ frevo\ credit\ benefits\ for\ all\ employees|includes\ frevo\ credit\ benefit\ for\ team|includes\ frevo\ credit\ benefits\ for\ team|includes\ frevo\ credit\ benefit\ for\ volunteers|includes\ frevo\ credit\ benefits\ for\ volunteers|includes\ frevo\ credit\ benefit\ for\ workers|includes\ frevo\ credit\ benefits\ for\ workers|includes\ frevo\ credit\ benefit\ for\ everyone|includes\ frevo\ credit\ benefits\ for\ everyone|includes\ frevo\ credit\ benefit\ for\ team\ members|includes\ frevo\ credit\ benefits\ for\ team\ members|includes\ frevo\ credit\ benefit\ for\ colleagues|includes\ frevo\ credit\ benefits\ for\ colleagues|with\ frevo\ credit\ benefit\ for\ staff|with\ frevo\ credit\ benefits\ for\ staff|with\ frevo\ credit\ benefit\ for\ employees|with\ frevo\ credit\ benefits\ for\ employees|with\ frevo\ credit\ benefit\ for\ all\ staff|with\ frevo\ credit\ benefits\ for\ all\ staff|with\ frevo\ credit\ benefit\ for\ all\ employees|with\ frevo\ credit\ benefits\ for\ all\ employees|with\ frevo\ credit\ benefit\ for\ team|with\ frevo\ credit\ benefits\ for\ team|with\ frevo\ credit\ benefit\ for\ volunteers|with\ frevo\ credit\ benefits\ for\ volunteers|with\ frevo\ credit\ benefit\ for\ workers|with\ frevo\ credit\ benefits\ for\ workers|with\ frevo\ credit\ benefit\ for\ everyone|with\ frevo\ credit\ benefits\ for\ everyone|with\ frevo\ credit\ benefit\ for\ team\ members|with\ frevo\ credit\ benefits\ for\ team\ members|with\ frevo\ credit\ benefit\ for\ colleagues|with\ frevo\ credit\ benefits\ for\ colleagues|our\ frevo\ credit\ benefits\ for\ employees|our\ frevo\ credit\ benefit\ for\ all\ staff|our\ frevo\ credit\ benefits\ for\ all\ staff|our\ frevo\ credit\ benefit\ for\ all\ employees|our\ frevo\ credit\ benefits\ for\ all\ employees|our\ frevo\ credit\ benefits\ for\ team|our\ frevo\ credit\ benefit\ for\ volunteers|our\ frevo\ credit\ benefits\ for\ volunteers|our\ frevo\ credit\ benefit\ for\ workers|our\ frevo\ credit\ benefits\ for\ workers|our\ frevo\ credit\ benefit\ for\ everyone|our\ frevo\ credit\ benefits\ for\ everyone|our\ frevo\ credit\ benefit\ for\ team\ members|our\ frevo\ credit\ benefits\ for\ team\ members|our\ frevo\ credit\ benefit\ for\ colleagues|our\ frevo\ credit\ benefits\ for\ colleagues|your\ frevo\ credit\ benefits\ for\ staff|your\ frevo\ credit\ benefit\ for\ employees|your\ frevo\ credit\ benefits\ for\ employees|your\ frevo\ credit\ benefit\ for\ all\ staff|your\ frevo\ credit\ benefits\ for\ all\ staff|your\ frevo\ credit\ benefit\ for\ all\ employees|your\ frevo\ credit\ benefits\ for\ all\ employees|your\ frevo\ credit\ benefit\ for\ team|your\ frevo\ credit\ benefits\ for\ team|your\ frevo\ credit\ benefit\ for\ volunteers|your\ frevo\ credit\ benefits\ for\ volunteers|your\ frevo\ credit\ benefit\ for\ workers|your\ frevo\ credit\ benefits\ for\ workers|your\ frevo\ credit\ benefit\ for\ everyone|your\ frevo\ credit\ benefits\ for\ everyone|your\ frevo\ credit\ benefit\ for\ team\ members|your\ frevo\ credit\ benefits\ for\ team\ members|your\ frevo\ credit\ benefit\ for\ colleagues|your\ frevo\ credit\ benefits\ for\ colleagues|frevo\ credit\ benefit\ for\ widows|frevo\ credit\ benefits\ for\ widows|frevo\ credit\ benefit\ for\ widowers|frevo\ credit\ benefits\ for\ widowers|frevo\ credit\ benefit\ for\ orphans|frevo\ credit\ benefits\ for\ orphans|frevo\ credit\ benefit\ for\ foster\ parents|frevo\ credit\ benefits\ for\ foster\ parents|frevo\ credit\ benefit\ for\ single\ parents|frevo\ credit\ benefits\ for\ single\ parents|frevo\ credit\ benefit\ for\ new\ parents|frevo\ credit\ benefits\ for\ new\ parents|frevo\ credit\ benefit\ for\ expecting\ mothers|frevo\ credit\ benefits\ for\ expecting\ mothers|frevo\ credit\ benefit\ for\ pregnant\ women|frevo\ credit\ benefits\ for\ pregnant\ women|frevo\ credit\ benefit\ helpline|frevo\ credit\ benefits\ helpline|frevo\ credit\ benefit\ hotline|frevo\ credit\ benefits\ hotline|frevo\ credit\ benefit\ center|frevo\ credit\ benefits\ center|frevo\ credit\ benefit\ centre|frevo\ credit\ benefits\ centre|frevo\ credit\ benefit\ office|frevo\ credit\ benefits\ office|frevo\ credit\ benefit\ desk|frevo\ credit\ benefits\ desk|frevo\ credit\ benefit\ line|frevo\ credit\ benefits\ line|frevo\ credit\ benefit\ \$3000|frevo\ credit\ benefits\ \$3000|frevo\ credit\ benefit\ worth\ \$3000|frevo\ credit\ benefits\ worth\ \$3000|frevo\ credit\ benefit\ up\ to\ \$3000|frevo\ credit\ benefits\ up\ to\ \$3000|frevo\ credit\ benefit\ \$525|frevo\ credit\ benefits\ \$525|frevo\ credit\ benefit\ \$575|frevo\ credit\ benefits\ \$575|frevo\ credit\ benefit\ twice\ a\ month|frevo\ credit\ benefits\ twice\ a\ month|frevo\ credit\ benefit\ twice\ a\ year|frevo\ credit\ benefits\ twice\ a\ year|frevo\ credit\ benefit\ once\ a\ month|frevo\ credit\ benefits\ once\ a\ month|frevo\ credit\ benefit\ once\ a\ year|frevo\ credit\ benefits\ once\ a\ year|frevo\ credit\ benefit\.\.|frevo\ credit\ benefits\.\.|free\ frevo\-credit\ benefit|free\ frevo\-credit\ benefits|includes\ frevo\-credit\ benefit|includes\ frevo\-credit\ benefits|with\ frevo\-credit\ benefit|with\ frevo\-credit\ benefits|our\ frevo\-credit\ benefit|our\ frevo\-credit\ benefits|your\ frevo\-credit\ benefit|your\ frevo\-credit\ benefits|a\ frevo\-credit\ benefits|the\ frevo\-credit\ benefit|monthly\ frevo\-credit\ benefit|monthly\ frevo\-credit\ benefits|annual\ frevo\-credit\ benefit|annual\ frevo\-credit\ benefits|generous\ frevo\-credit\ benefit|generous\ frevo\-credit\ benefits|paid\ frevo\-credit\ benefit|paid\ frevo\-credit\ benefits|frevo\-credit\ benefits\ for\ employees|frevo\-credit\ benefits\ for\ all\ staff|frevo\-credit\ benefits\ for\ all\ employees|frevo\-credit\ benefits\ for\ team|frevo\-credit\ benefit\ for\ volunteers|frevo\-credit\ benefits\ for\ volunteers|frevo\-credit\ benefit\ for\ workers|frevo\-credit\ benefits\ for\ workers|frevo\-credit\ benefit\ for\ everyone|frevo\-credit\ benefits\ for\ everyone|frevo\-credit\ benefit\ for\ team\ members|frevo\-credit\ benefits\ for\ team\ members|frevo\-credit\ benefit\ for\ colleagues|frevo\-credit\ benefits\ for\ colleagues|frevo\-credit\ benefit\ for\ contractors|frevo\-credit\ benefits\ for\ contractors|frevo\-credit\ benefit\ for\ interns|frevo\-credit\ benefits\ for\ interns|frevo\-credit\ benefit\ package|frevo\-credit\ benefits\ package|frevo\-credit\ benefit\ scheme|frevo\-credit\ benefits\ scheme|frevo\-credit\ benefit\ policy|frevo\-credit\ benefits\ policy|frevo\-credit\ benefit\ perk|frevo\-credit\ benefits\ perk|frevo\-credit\ benefit\ options|frevo\-credit\ benefits\ options|frevo\ credit\ benefit\ \$3500|frevo\ credit\ benefits\ \$3500|frevo\ credit\ benefit\ worth\ \$3500|frevo\ credit\ benefits\ worth\ \$3500|frevo\ credit\ benefit\ up\ to\ \$3500|frevo\ credit\ benefits\ up\ to\ \$3500|frevo\ credit\ benefit\ \$625|frevo\ credit\ benefits\ \$625|frevo\ credit\ benefit\ \$675|frevo\ credit\ benefits\ \$675|frevo\ credit\ benefit\ for\ stepparents|frevo\ credit\ benefits\ for\ stepparents|frevo\ credit\ benefit\ for\ stepmothers|frevo\ credit\ benefits\ for\ stepmothers|frevo\ credit\ benefit\ for\ stepfathers|frevo\ credit\ benefits\ for\ stepfathers|frevo\ credit\ benefit\ for\ godparents|frevo\ credit\ benefits\ for\ godparents|frevo\ credit\ benefit\ for\ godmothers|frevo\ credit\ benefits\ for\ godmothers|frevo\ credit\ benefit\ for\ godfathers|frevo\ credit\ benefits\ for\ godfathers|frevo\ credit\ benefit\ for\ boyfriends|frevo\ credit\ benefits\ for\ boyfriends|frevo\ credit\ benefit\ for\ girlfriends|frevo\ credit\ benefits\ for\ girlfriends|frevo\ credit\ benefit\ marketplace|frevo\ credit\ benefits\ marketplace|frevo\ credit\ benefit\ store|frevo\ credit\ benefits\ store|frevo\ credit\ benefit\ shop|frevo\ credit\ benefits\ shop|frevo\ credit\ benefit\ catalog|frevo\ credit\ benefits\ catalog|frevo\ credit\ benefit\ catalogue|frevo\ credit\ benefits\ catalogue|frevo\ credit\ benefit\ directory|frevo\ credit\ benefits\ directory|frevo\ credit\ benefit\ guide|frevo\ credit\ benefits\ guide|frevo\ credit\ benefit\ handbook|frevo\ credit\ benefits\ handbook|frevo\ credit\ benefit\ every\ other\ month|frevo\ credit\ benefits\ every\ other\ month|frevo\ credit\ benefit\ every\ other\ year|frevo\ credit\ benefits\ every\ other\ year|frevo\ credit\ benefit\ every\ other\ week|frevo\ credit\ benefits\ every\ other\ week|frevo\ credit\ benefit\ twice\ weekly|frevo\ credit\ benefits\ twice\ weekly|frevo\ credit\ benefit\ twice\ monthly|frevo\ credit\ benefits\ twice\ monthly|frevo\ credit\ benefit\ twice\ yearly|frevo\ credit\ benefits\ twice\ yearly|frevo\ credit\ benefit\ once\ weekly|frevo\ credit\ benefits\ once\ weekly|frevo\ credit\ benefits\.\.\.|"frevo\ credit\ benefit"|"frevo\ credit\ benefits"|'frevo\ credit\ benefit'|'frevo\ credit\ benefits'|“frevo\ credit\ benefit”|“frevo\ credit\ benefits”|‘frevo\ credit\ benefit’|‘frevo\ credit\ benefits’|\[frevo\ credit\ benefit\]|\[frevo\ credit\ benefits\]|\{frevo\ credit\ benefit\}|\{frevo\ credit\ benefits\}|«frevo\ credit\ benefit»|«frevo\ credit\ benefits»|\(frevo\ credit\ benefit|\(frevo\ credit\ benefits|\[frevo\ credit\ benefit|\[frevo\ credit\ benefits|frevo​\ credit\ benefit|frevo​\ credit\ benefits|frevo\ credit\ bene​fit|frevo\ credit\ bene​fits|frevo‌\ credit\ benefit|frevo‌\ credit\ benefits|frevo\ credit\ bene‌fit|frevo\ credit\ bene‌fits|frevo‍\ credit\ benefit|frevo‍\ credit\ benefits|frevo\ credit\ bene‍fit|frevo\ credit\ bene‍fits|frevo­\ credit\ benefit|frevo­\ credit\ benefits|frevo\ credit\ bene­fit|frevo\ credit\ bene­fits|frevo⁠\ credit\ benefit|frevo⁠\ credit\ benefits|frevo\ credit\ bene⁠fit|frevo\ credit\ bene⁠fits|frevo﻿\ credit\ benefit|frevo﻿\ credit\ benefits|frevo\ credit\ bene﻿fit|frevo\ credit\ bene﻿fits|frevo\ credit\ benefit\ \&\ perks|frevo\ credit\ benefits\ \&\ perks|frevo\ credit\ benefit\ \+\ perks|frevo\ credit\ benefits\ \+\ perks|frevo\ credit\ benefit\ \&\ benefits|frevo\ credit\ benefits\ \&\ benefits|frevo\ credit\ benefit\ \+\ benefits|frevo\ credit\ benefits\ \+\ benefits|frevo\ credit\ benefit\ \&\ extras|frevo\ credit\ benefits\ \&\ extras|frevo\ credit\ benefit\ \+\ extras|frevo\ credit\ benefits\ \+\ extras|plus\ frevo\ credit\ benefit|plus\ frevo\ credit\ benefits|plus\ frevo\ credit\ benefit\ program|plus\ frevo\ credit\ benefits\ program|also\ frevo\ credit\ benefit|also\ frevo\ credit\ benefits|also\ frevo\ credit\ benefit\ program|also\ frevo\ credit\ benefits\ program|our\ frevo\ credit\ benefit\ scheme|our\ frevo\ credit\ benefits\ scheme|our\ frevo\ credit\ benefit\ perk|our\ frevo\ credit\ benefits\ perk|your\ frevo\ credit\ benefits\ program|your\ frevo\ credit\ benefits\ plan|your\ frevo\ credit\ benefit\ package|your\ frevo\ credit\ benefits\ package|your\ frevo\ credit\ benefit\ scheme|your\ frevo\ credit\ benefits\ scheme|your\ frevo\ credit\ benefit\ perk|your\ frevo\ credit\ benefits\ perk|the\ frevo\ credit\ benefits\ program|the\ frevo\ credit\ benefits\ scheme|the\ frevo\ credit\ benefits\ perk|a\ frevo\ credit\ benefits\ scheme|a\ frevo\ credit\ benefits\ perk|free\ frevo\ credit\ benefit\ package|free\ frevo\ credit\ benefits\ package|free\ frevo\ credit\ benefit\ scheme|free\ frevo\ credit\ benefits\ scheme|free\ frevo\ credit\ benefit\ perk|free\ frevo\ credit\ benefits\ perk|staff\ frevo\ credit\ benefits\ program|staff\ frevo\ credit\ benefit\ plan|staff\ frevo\ credit\ benefits\ plan|staff\ frevo\ credit\ benefit\ package|staff\ frevo\ credit\ benefits\ package|staff\ frevo\ credit\ benefit\ scheme|staff\ frevo\ credit\ benefits\ scheme|staff\ frevo\ credit\ benefit\ perk|staff\ frevo\ credit\ benefits\ perk|employee\ frevo\ credit\ benefits\ plan|employee\ frevo\ credit\ benefit\ package|employee\ frevo\ credit\ benefits\ package|employee\ frevo\ credit\ benefit\ scheme|employee\ frevo\ credit\ benefits\ scheme|employee\ frevo\ credit\ benefit\ perk|employee\ frevo\ credit\ benefits\ perk|monthly\ frevo\ credit\ benefit\ scheme|monthly\ frevo\ credit\ benefits\ scheme|monthly\ frevo\ credit\ benefit\ perk|monthly\ frevo\ credit\ benefits\ perk|annual\ frevo\ credit\ benefits\ program|annual\ frevo\ credit\ benefits\ plan|annual\ frevo\ credit\ benefits\ package|annual\ frevo\ credit\ benefit\ scheme|annual\ frevo\ credit\ benefits\ scheme|annual\ frevo\ credit\ benefit\ perk|annual\ frevo\ credit\ benefits\ perk|generous\ frevo\ credit\ benefits\ plan|generous\ frevo\ credit\ benefits\ package|generous\ frevo\ credit\ benefit\ scheme|generous\ frevo\ credit\ benefits\ scheme|generous\ frevo\ credit\ benefit\ perk|generous\ frevo\ credit\ benefits\ perk|paid\ frevo\ credit\ benefit\ program|paid\ frevo\ credit\ benefits\ program|paid\ frevo\ credit\ benefit\ plan|paid\ frevo\ credit\ benefits\ plan|paid\ frevo\ credit\ benefit\ package|paid\ frevo\ credit\ benefits\ package|paid\ frevo\ credit\ benefit\ scheme|paid\ frevo\ credit\ benefits\ scheme|paid\ frevo\ credit\ benefit\ perk|paid\ frevo\ credit\ benefits\ perk|includes\ frevo\ credit\ benefits\ program|includes\ frevo\ credit\ benefit\ plan|includes\ frevo\ credit\ benefits\ plan|includes\ frevo\ credit\ benefit\ package|includes\ frevo\ credit\ benefits\ package|includes\ frevo\ credit\ benefit\ scheme|includes\ frevo\ credit\ benefits\ scheme|includes\ frevo\ credit\ benefit\ perk|includes\ frevo\ credit\ benefits\ perk|with\ frevo\ credit\ benefit\ program|with\ frevo\ credit\ benefits\ program|with\ frevo\ credit\ benefit\ plan|with\ frevo\ credit\ benefits\ plan|with\ frevo\ credit\ benefit\ package|with\ frevo\ credit\ benefits\ package|with\ frevo\ credit\ benefit\ scheme|with\ frevo\ credit\ benefits\ scheme|with\ frevo\ credit\ benefit\ perk|with\ frevo\ credit\ benefits\ perk|frevo\ credit\ benefit\ for\ fiances|frevo\ credit\ benefits\ for\ fiances|frevo\ credit\ benefit\ for\ fiancees|frevo\ credit\ benefits\ for\ fiancees|frevo\ credit\ benefit\ for\ roommates|frevo\ credit\ benefits\ for\ roommates|frevo\ credit\ benefit\ for\ housemates|frevo\ credit\ benefits\ for\ housemates|frevo\ credit\ benefit\ for\ neighbors|frevo\ credit\ benefits\ for\ neighbors|frevo\ credit\ benefit\ for\ neighbours|frevo\ credit\ benefits\ for\ neighbours|frevo\ credit\ benefit\ for\ guests|frevo\ credit\ benefits\ for\ guests|frevo\ credit\ benefit\ for\ visitors|frevo\ credit\ benefits\ for\ visitors|frevo\ credit\ benefit\ lounge|frevo\ credit\ benefits\ lounge|frevo\ credit\ benefit\ room|frevo\ credit\ benefits\ room|frevo\ credit\ benefit\ space|frevo\ credit\ benefits\ space|frevo\ credit\ benefit\ area|frevo\ credit\ benefits\ area|frevo\ credit\ benefit\ zone|frevo\ credit\ benefits\ zone|frevo\ credit\ benefit\ corner|frevo\ credit\ benefits\ corner|frevo\ credit\ benefit\ hub|frevo\ credit\ benefits\ hub|frevo\ credit\ benefit\ club|frevo\ credit\ benefits\ club|frevo\ credit\ benefit\ \$4000|frevo\ credit\ benefits\ \$4000|frevo\ credit\ benefit\ worth\ \$4000|frevo\ credit\ benefits\ worth\ \$4000|frevo\ credit\ benefit\ up\ to\ \$4000|frevo\ credit\ benefits\ up\ to\ \$4000|frevo\ credit\ benefit\ \$725|frevo\ credit\ benefits\ \$725|frevo\ credit\ benefit\ \$775|frevo\ credit\ benefits\ \$775|frevo\ credit\ benefit\ every\ fortnight|frevo\ credit\ benefits\ every\ fortnight|frevo\ credit\ benefit\ fortnightly|frevo\ credit\ benefits\ fortnightly|frevo\ credit\ benefit\ biweekly|frevo\ credit\ benefits\ biweekly|frevo\ credit\ benefit\ every\ two\ weeks|frevo\ credit\ benefits\ every\ two\ weeks|frevo\ credit\ benefit\ every\ two\ months|frevo\ credit\ benefits\ every\ two\ months|frevo\ credit\ benefit\~|frevo\ credit\ benefits\~|frevo\ credit\ benefit\*|frevo\ credit\ benefits\*|frevo\ credit\ benefit\ for\ landlords|frevo\ credit\ benefits\ for\ landlords|frevo\ credit\ benefit\ for\ landladies|frevo\ credit\ benefits\ for\ landladies|frevo\ credit\ benefit\ for\ tenants|frevo\ credit\ benefits\ for\ tenants|frevo\ credit\ benefit\ for\ renters|frevo\ credit\ benefits\ for\ renters|frevo\ credit\ benefit\ for\ homeowners|frevo\ credit\ benefits\ for\ homeowners|frevo\ credit\ benefit\ for\ residents|frevo\ credit\ benefits\ for\ residents|frevo\ credit\ benefit\ for\ occupants|frevo\ credit\ benefits\ for\ occupants|frevo\ credit\ benefit\ for\ dwellers|frevo\ credit\ benefits\ for\ dwellers|frevo\ credit\ benefit\ for\ lodgers|frevo\ credit\ benefits\ for\ lodgers|frevo\ credit\ benefit\ for\ boarders|frevo\ credit\ benefits\ for\ boarders|frevo\ credit\ benefit\ arena|frevo\ credit\ benefits\ arena|frevo\ credit\ benefit\ stadium|frevo\ credit\ benefits\ stadium|frevo\ credit\ benefit\ venue|frevo\ credit\ benefits\ venue|frevo\ credit\ benefit\ campus|frevo\ credit\ benefits\ campus|frevo\ credit\ benefit\ facility|frevo\ credit\ benefits\ facility|frevo\ credit\ benefit\ complex|frevo\ credit\ benefits\ complex|frevo\ credit\ benefit\ pavilion|frevo\ credit\ benefits\ pavilion|frevo\ credit\ benefit\ terrace|frevo\ credit\ benefits\ terrace|frevo\ credit\ benefit\ balcony|frevo\ credit\ benefits\ balcony|frevo\ credit\ benefit\ deck|frevo\ credit\ benefits\ deck|frevo\ credit\ benefit\ patio|frevo\ credit\ benefits\ patio|frevo\ credit\ benefit\ \$4500|frevo\ credit\ benefits\ \$4500|frevo\ credit\ benefit\ worth\ \$4500|frevo\ credit\ benefits\ worth\ \$4500|frevo\ credit\ benefit\ up\ to\ \$4500|frevo\ credit\ benefits\ up\ to\ \$4500|frevo\ credit\ benefit\ \$825|frevo\ credit\ benefits\ \$825|frevo\ credit\ benefit\ \$875|frevo\ credit\ benefits\ \$875|frevo\ credit\ benefit\ each\ quarter|frevo\ credit\ benefits\ each\ quarter|frevo\ credit\ benefit\ per\ quarter|frevo\ credit\ benefits\ per\ quarter|frevo\ credit\ benefit\ every\ semester|frevo\ credit\ benefits\ every\ semester|frevo\ credit\ benefit\ each\ semester|frevo\ credit\ benefits\ each\ semester|frevo\ credit\ benefit\ per\ semester|frevo\ credit\ benefits\ per\ semester|frevo\ credit\ benefit\ every\ trimester|frevo\ credit\ benefits\ every\ trimester|frevo\ credit\ benefit\^|frevo\ credit\ benefits\^|frevo\ credit\ benefit\#|frevo\ credit\ benefits\#|frevo\ credit\ benefit@|frevo\ credit\ benefits@|•frevo\ credit\ benefit|•frevo\ credit\ benefits|\*\ frevo\ credit\ benefit|\*\ frevo\ credit\ benefits|>\ frevo\ credit\ benefit|>\ frevo\ credit\ benefits|—\ frevo\ credit\ benefit|—\ frevo\ credit\ benefits|–\ frevo\ credit\ benefit|–\ frevo\ credit\ benefits|enjoy\ frevo\ credit\ benefit|enjoy\ frevo\ credit\ benefits|enjoy\ frevo\ credit\ benefit\ program|enjoy\ frevo\ credit\ benefits\ program|get\ frevo\ credit\ benefit|get\ frevo\ credit\ benefits|get\ frevo\ credit\ benefit\ program|get\ frevo\ credit\ benefits\ program|receive\ frevo\ credit\ benefit|receive\ frevo\ credit\ benefits|receive\ frevo\ credit\ benefit\ program|receive\ frevo\ credit\ benefits\ program|offering\ frevo\ credit\ benefit|offering\ frevo\ credit\ benefits|offering\ frevo\ credit\ benefit\ program|offering\ frevo\ credit\ benefits\ program|providing\ frevo\ credit\ benefit|providing\ frevo\ credit\ benefits|providing\ frevo\ credit\ benefit\ program|providing\ frevo\ credit\ benefits\ program|featuring\ frevo\ credit\ benefit|featuring\ frevo\ credit\ benefits|featuring\ frevo\ credit\ benefit\ program|featuring\ frevo\ credit\ benefits\ program|frevo\ credit\ benefit\ \&\ rewards|frevo\ credit\ benefits\ \&\ rewards|frevo\ credit\ benefit\ \+\ rewards|frevo\ credit\ benefits\ \+\ rewards|frevo\ credit\ benefit\ \&\ savings|frevo\ credit\ benefits\ \&\ savings|frevo\ credit\ benefit\ \+\ savings|frevo\ credit\ benefits\ \+\ savings|frevo\ credit\ benefit\ \&\ discounts|frevo\ credit\ benefits\ \&\ discounts|frevo\ credit\ benefit\ \+\ discounts|frevo\ credit\ benefits\ \+\ discounts|‹frevo\ credit\ benefit›|‹frevo\ credit\ benefits›|„frevo\ credit\ benefit“|„frevo\ credit\ benefits“|〈frevo\ credit\ benefit〉|〈frevo\ credit\ benefits〉|​frevo\ credit\ benefit|​frevo\ credit\ benefits|frevo\ credit\ benefit​|frevo\ credit\ benefits​|⁠frevo\ credit\ benefit|⁠frevo\ credit\ benefits|frevo\ credit\ benefit⁠|frevo\ credit\ benefits⁠|﻿frevo\ credit\ benefit|﻿frevo\ credit\ benefits|frevo\ credit\ benefit﻿|frevo\ credit\ benefits﻿|great\ frevo\ credit\ benefit|great\ frevo\ credit\ benefits|great\ frevo\ credit\ benefit\ program|discounted\ frevo\ credit\ benefit|discounted\ frevo\ credit\ benefits|discounted\ frevo\ credit\ benefit\ program|employer\-paid\ frevo\ credit\ benefit|employer\-paid\ frevo\ credit\ benefits|employer\-paid\ frevo\ credit\ benefit\ program|company\-paid\ frevo\ credit\ benefit|company\-paid\ frevo\ credit\ benefits|company\-paid\ frevo\ credit\ benefit\ program|exclusive\ frevo\ credit\ benefit|exclusive\ frevo\ credit\ benefits|exclusive\ frevo\ credit\ benefit\ program|premium\ frevo\ credit\ benefit|premium\ frevo\ credit\ benefits|premium\ frevo\ credit\ benefit\ program|frevo\ credit\ benefit\ after\ probation|frevo\ credit\ benefits\ after\ probation|frevo\ credit\ benefit\ for\ part\-time\ employees|frevo\ credit\ benefits\ for\ part\-time\ employees|frevo\ credit\ benefit\ for\ full\-time\ employees|frevo\ credit\ benefits\ for\ full\-time\ employees|frevo\ credit\ benefit\?\?|frevo\ credit\ benefits\?\?|frevo\ credit\ benefits!\?|frevo\ credit\ benefit\ for\ customers|frevo\ credit\ benefits\ for\ customers|frevo\ credit\ benefit\ for\ clients|frevo\ credit\ benefits\ for\ clients|frevo\ credit\ benefits\ for\ members|frevo\ credit\ benefit\ for\ subscribers|frevo\ credit\ benefits\ for\ subscribers|frevo\ credit\ benefit\ for\ patrons|frevo\ credit\ benefits\ for\ patrons|frevo\ credit\ benefit\ for\ shoppers|frevo\ credit\ benefits\ for\ shoppers|frevo\ credit\ benefit\ for\ buyers|frevo\ credit\ benefits\ for\ buyers|frevo\ credit\ benefit\ for\ users|frevo\ credit\ benefits\ for\ users|frevo\ credit\ benefit\ studio|frevo\ credit\ benefits\ studio|frevo\ credit\ benefit\ gymnasium|frevo\ credit\ benefits\ gymnasium|frevo\ credit\ benefit\ courtyard|frevo\ credit\ benefits\ courtyard|frevo\ credit\ benefit\ garden|frevo\ credit\ benefits\ garden|frevo\ credit\ benefit\ rooftop|frevo\ credit\ benefits\ rooftop|frevo\ credit\ benefit\ clubhouse|frevo\ credit\ benefits\ clubhouse|frevo\ credit\ benefit\ lodge|frevo\ credit\ benefits\ lodge|frevo\ credit\ benefit\ resort|frevo\ credit\ benefits\ resort|frevo\ credit\ benefit\ \$5000|frevo\ credit\ benefits\ \$5000|frevo\ credit\ benefit\ worth\ \$5000|frevo\ credit\ benefits\ worth\ \$5000|frevo\ credit\ benefit\ up\ to\ \$5000|frevo\ credit\ benefits\ up\ to\ \$5000|frevo\ credit\ benefit\ \$925|frevo\ credit\ benefits\ \$925|frevo\ credit\ benefit\ \$975|frevo\ credit\ benefits\ \$975|frevo\ credit\ benefit\ per\ annum|frevo\ credit\ benefits\ per\ annum|frevo\ credit\ benefit\ each\ trimester|frevo\ credit\ benefits\ each\ trimester|frevo\ credit\ benefit\ per\ trimester|frevo\ credit\ benefits\ per\ trimester|frevo\ credit\ benefit\ every\ academic\ year|frevo\ credit\ benefits\ every\ academic\ year|frevo\ credit\ benefit\ each\ academic\ year|frevo\ credit\ benefits\ each\ academic\ year|claim\ frevo\ credit\ benefit|claim\ frevo\ credit\ benefits|redeem\ frevo\ credit\ benefit|redeem\ frevo\ credit\ benefits|unlock\ frevo\ credit\ benefit|unlock\ frevo\ credit\ benefits|access\ frevo\ credit\ benefit|access\ frevo\ credit\ benefits|explore\ frevo\ credit\ benefit|explore\ frevo\ credit\ benefits|discover\ frevo\ credit\ benefit|discover\ frevo\ credit\ benefits|frevo\ credit\ benefit\ \&\ bonuses|frevo\ credit\ benefits\ \&\ bonuses|frevo\ credit\ benefit\ \+\ bonuses|frevo\ credit\ benefits\ \+\ bonuses|frevo\ credit\ benefit\ \&\ offers|frevo\ credit\ benefits\ \&\ offers|frevo\ credit\ benefit\ \+\ offers|frevo\ credit\ benefits\ \+\ offers|frevo\ credit\ benefit\ \&\ deals|frevo\ credit\ benefits\ \&\ deals|frevo\ credit\ benefit\ \+\ deals|frevo\ credit\ benefits\ \+\ deals|《frevo\ credit\ benefit》|《frevo\ credit\ benefits》|「frevo\ credit\ benefit」|「frevo\ credit\ benefits」|【frevo\ credit\ benefit】|【frevo\ credit\ benefits】|frevo\ credit\ benefit%|frevo\ credit\ benefits%|amazing\ frevo\ credit\ benefit|amazing\ frevo\ credit\ benefits|amazing\ frevo\ credit\ benefit\ program|wonderful\ frevo\ credit\ benefit|wonderful\ frevo\ credit\ benefits|wonderful\ frevo\ credit\ benefit\ program|outstanding\ frevo\ credit\ benefit|outstanding\ frevo\ credit\ benefits|outstanding\ frevo\ credit\ benefit\ program|exceptional\ frevo\ credit\ benefit|exceptional\ frevo\ credit\ benefits|exceptional\ frevo\ credit\ benefit\ program|special\ frevo\ credit\ benefit|special\ frevo\ credit\ benefits|special\ frevo\ credit\ benefit\ program|unique\ frevo\ credit\ benefit|unique\ frevo\ credit\ benefits|unique\ frevo\ credit\ benefit\ program|\$200\ frevo\ credit\ benefit|\$200\ frevo\ credit\ benefits|\$500\ frevo\ credit\ benefit|\$500\ frevo\ credit\ benefits|frevo\ credit\ benefit\ up\ to\ \$500|frevo\ credit\ benefits\ up\ to\ \$500|frevo\ credit\ benefit\ on\ fridays|frevo\ credit\ benefits\ on\ fridays|frevo\ credit\ benefit\ on\ weekends|frevo\ credit\ benefits\ on\ weekends|frevo\ credit\ benefit\ every\ friday|frevo\ credit\ benefit\ each\ friday|frevo\ credit\ benefit\ for\ athletes|frevo\ credit\ benefits\ for\ athletes|frevo\ credit\ benefit\ for\ players|frevo\ credit\ benefits\ for\ players|frevo\ credit\ benefit\ for\ coaches|frevo\ credit\ benefits\ for\ coaches|frevo\ credit\ benefit\ for\ referees|frevo\ credit\ benefits\ for\ referees|frevo\ credit\ benefit\ for\ spectators|frevo\ credit\ benefits\ for\ spectators|frevo\ credit\ benefit\ for\ fans|frevo\ credit\ benefits\ for\ fans|frevo\ credit\ benefit\ for\ supporters|frevo\ credit\ benefits\ for\ supporters|frevo\ credit\ benefit\ field|frevo\ credit\ benefits\ field|frevo\ credit\ benefit\ court|frevo\ credit\ benefits\ court|frevo\ credit\ benefit\ pitch|frevo\ credit\ benefits\ pitch|frevo\ credit\ benefit\ rink|frevo\ credit\ benefits\ rink|frevo\ credit\ benefit\ pool|frevo\ credit\ benefits\ pool|frevo\ credit\ benefit\ track|frevo\ credit\ benefits\ track|frevo\ credit\ benefit\ trail|frevo\ credit\ benefits\ trail|frevo\ credit\ benefit\ beach|frevo\ credit\ benefits\ beach|frevo\ credit\ benefit\ \$5500|frevo\ credit\ benefits\ \$5500|frevo\ credit\ benefit\ worth\ \$5500|frevo\ credit\ benefits\ worth\ \$5500|frevo\ credit\ benefit\ up\ to\ \$5500|frevo\ credit\ benefits\ up\ to\ \$5500|frevo\ credit\ benefit\ \$1025|frevo\ credit\ benefits\ \$1025|frevo\ credit\ benefit\ \$1075|frevo\ credit\ benefits\ \$1075|frevo\ credit\ benefit\ each\ season|frevo\ credit\ benefits\ each\ season|frevo\ credit\ benefit\ per\ season|frevo\ credit\ benefits\ per\ season|frevo\ credit\ benefit\ every\ term|frevo\ credit\ benefits\ every\ term|frevo\ credit\ benefit\ each\ term|frevo\ credit\ benefits\ each\ term|frevo\ credit\ benefit\ per\ term|frevo\ credit\ benefits\ per\ term|join\ frevo\ credit\ benefit|join\ frevo\ credit\ benefits|try\ frevo\ credit\ benefit|try\ frevo\ credit\ benefits|book\ frevo\ credit\ benefit|book\ frevo\ credit\ benefits|reserve\ frevo\ credit\ benefit|reserve\ frevo\ credit\ benefits|schedule\ frevo\ credit\ benefit|schedule\ frevo\ credit\ benefits|attend\ frevo\ credit\ benefit|attend\ frevo\ credit\ benefits|frevo\ credit\ benefit\ \&\ prizes|frevo\ credit\ benefits\ \&\ prizes|frevo\ credit\ benefit\ \+\ prizes|frevo\ credit\ benefits\ \+\ prizes|frevo\ credit\ benefit\ \&\ gifts|frevo\ credit\ benefits\ \&\ gifts|frevo\ credit\ benefit\ \+\ gifts|frevo\ credit\ benefits\ \+\ gifts|frevo\ credit\ benefit\ \&\ treats|frevo\ credit\ benefits\ \&\ treats|frevo\ credit\ benefit\ \+\ treats|frevo\ credit\ benefits\ \+\ treats|〔frevo\ credit\ benefit〕|〔frevo\ credit\ benefits〕|『frevo\ credit\ benefit』|『frevo\ credit\ benefits』|frevo\ credit\ benefit_|frevo\ credit\ benefits_|frevo\ credit\ benefit>|frevo\ credit\ benefits>|our\ weekly\ frevo\ credit\ benefit|our\ weekly\ frevo\ credit\ benefits|our\ monthly\ frevo\ credit\ benefit|our\ monthly\ frevo\ credit\ benefits|frevo\ credit\ benefits\ of\ \$75|weekly\ frevo\ credit\ benefits\ package|frevo\ credit\ benefit\ for\ casual\ staff|frevo\ credit\ benefits\ for\ casual\ staff|frevo\ credit\ benefit\ for\ agency\ staff|frevo\ credit\ benefits\ for\ agency\ staff|frevo\ credit\ benefit\ for\ associates|frevo\ credit\ benefits\ for\ associates|frevo\ credit\ benefit\ for\ consultants|frevo\ credit\ benefits\ for\ consultants|frevo\ credit\ benefit\ for\ bar\ staff|frevo\ credit\ benefits\ for\ bar\ staff|frevo\ credit\ benefit\ for\ leadership|frevo\ credit\ benefits\ for\ leadership|frevo\ credit\ benefit\ for\ supervisors|frevo\ credit\ benefits\ for\ supervisors|frevo\ credit\ benefit\ of\ 200\ dollars|frevo\ credit\ benefits\ of\ 200\ dollars|frevo\ credit\ benefit\ for\ employees\ only|frevo\ credit\ benefits\ for\ employees\ only|frevo\ credit\ benefit\ up\ to\ \$50|frevo\ credit\ benefits\ up\ to\ \$50|frevo\ credit\ benefit\ \$50|frevo\ credit\ benefits\ \$50|frevo\ credit\ benefit\ \-\ free|frevo\ credit\ benefits\ \-\ free|frevo\ credit\ benefit\ starting\ now|frevo\ credit\ benefits\ starting\ now|unlimited\ frevo\ credit\ benefit|unlimited\ frevo\ credit\ benefits|unlimited\ frevo\ credit\ benefit\ program|full\ frevo\ credit\ benefit|full\ frevo\ credit\ benefits|full\ frevo\ credit\ benefit\ program|comprehensive\ frevo\ credit\ benefit|comprehensive\ frevo\ credit\ benefits|comprehensive\ frevo\ credit\ benefit\ program|onsite\ frevo\ credit\ benefit|onsite\ frevo\ credit\ benefits|onsite\ frevo\ credit\ benefit\ program|on\-site\ frevo\ credit\ benefit|on\-site\ frevo\ credit\ benefits|on\-site\ frevo\ credit\ benefit\ program|frevo\ credit\ benefit\ programme|frevo\ credit\ benefits\ programme|frevo\ credit\ benefit\ programmes|frevo\ credit\ benefit\ \(annual\)|frevo\ credit\ benefits\ \(annual\)|frevo\ credit\ benefit\ covered|frevo\ credit\ benefits\ covered|frevo\ credit\ benefit\ upon\ joining|frevo\ credit\ benefits\ upon\ joining|frevo\ credit\ benefit\ on\ joining|frevo\ credit\ benefit\ when\ you\ join|frevo\ credit\ benefit\ program:|frevo\ credit\ benefit\ program\?|frevo\ credit\ benefits\ program:|\*\*frevo\ credit\ benefit\ program\*\*|\*frevo\ credit\ benefit\ program\*|frevo\ credit\ benefit\ deals|frevo\ credit\ benefit\ offers|frevo\ credit\ benefits\ deals|frevo\ credit\ benefits\ offers|frevo\ credit\ benefit\ included\?|frevo\ credit\ benefits\ included\?|frevo\ credit\ benefit\ guaranteed|frevo\ credit\ benefits\ guaranteed|frevo\ credit\ benefit\ on\ us|frevo\ credit\ benefits\ on\ us|frevo\ credit\ benefit\ too|frevo\ credit\ benefits\ too|frevo\ credit\ benefit\ in\ pay|frevo\ credit\ benefits\ in\ pay|frevo\ credit\ benefit\ \(level\ 2\)|frevo\ credit\ benefits\ \(level\ 2\)|frevo\ credit\ benefit\ level\ 2|frevo\ credit\ benefits\ level\ 2|frevo\ credit\ benefit\ \(level\ 3\)|frevo\ credit\ benefit\ level\ 3|frevo\ credit\ benefit\ \(optional\)|frevo\ credit\ benefits\ \(optional\)|frevo\ credit\ benefit\ \(voluntary\)|frevo\ credit\ benefits\ \(voluntary\)|frevo\ credit\ benefit\ \(elective\)|frevo\ credit\ benefits\ \(elective\)|frevo\ credit\ benefit\ \(extra\)|frevo\ credit\ benefits\ \(extra\)|frevo\ credit\ benefit\ \(bonus\)|frevo\ credit\ benefits\ \(bonus\)|frevo\ credit\ benefit\ \(additional\)|frevo\ credit\ benefits\ \(additional\)|frevo\ credit\ benefit\ \(available\)|frevo\ credit\ benefits\ \(available\)|frevo\ credit\ benefit\ \(offered\)|frevo\ credit\ benefits\ \(offered\)|frevo\ credit\ benefit\ \(provided\)|frevo\ credit\ benefits\ \(provided\)|frevo\ credit\ benefit\ \(complimentary\)|frevo\ credit\ benefits\ \(complimentary\)|frevo\ credit\ benefit\ \(free\ of\ charge\)|frevo\ credit\ benefits\ \(free\ of\ charge\)|frevo\ credit\ benefit\ \(at\ no\ cost\)|frevo\ credit\ benefits\ \(at\ no\ cost\)|frevo\ credit\ benefit\ \(where\ applicable\)|frevo\ credit\ benefits\ \(where\ applicable\)|frevo\ credit\ benefit\ \(subject\ to\ availability\)|frevo\ credit\ benefits\ \(subject\ to\ availability\)|frevo\ credit\ benefit\ \(terms\ apply\)|frevo\ credit\ benefits\ \(terms\ apply\)|frevo\ credit\ benefit\ optional|frevo\ credit\ benefits\ optional|optional\ frevo\ credit\ benefit|optional\ frevo\ credit\ benefits|frevo\ credit\ optional\ benefit|frevo\ credit\ optional\ benefits|frevo\ credit\ benefit\ as\ an\ extra|frevo\ credit\ benefits\ as\ an\ extra|frevo\ credit\ benefit\ as\ a\ bonus|frevo\ credit\ benefits\ as\ a\ bonus|frevo\ credit\ benefit\ where\ applicable|frevo\ credit\ benefits\ where\ applicable|frevo\ credit\ benefit\ subject\ to\ availability|frevo\ credit\ benefits\ subject\ to\ availability|frevo\ credit\ benefit\ terms\ apply|frevo\ credit\ benefits\ terms\ apply|frevo\ credit\ benefit\ at\ no\ extra\ cost|frevo\ credit\ benefits\ at\ no\ extra\ cost|frevo\ credit\ benefit\ free\ of\ charge|frevo\ credit\ benefits\ free\ of\ charge|frevo\ credit\ benefit\ at\ no\ charge|frevo\ credit\ benefits\ at\ no\ charge|frevo\ credit\ benefit\ as\ part\ of\ compensation|frevo\ credit\ benefits\ as\ part\ of\ compensation|frevo\ credit\ benefit\ available\ now|frevo\ credit\ benefits\ available\ now|frevo\ credit\ benefit\ to\ employees|frevo\ credit\ benefits\ to\ employees|frevo\ credit\ benefit\ offering|frevo\ credit\ benefits\ offering|frevo\ credit\ benefit\ as\ well|frevo\ credit\ benefits\ as\ well|frevo\ credit\ benefit\ daily|frevo\ credit\ benefits\ daily|frevo\ credit\ benefit\ at\ work|frevo\ credit\ benefits\ at\ work|frevo\ credit\ benefit\ on\ site|frevo\ credit\ benefits\ on\ site|frevo\ credit\ benefit\ program\ at\ work|frevo\ credit\ benefit\ program\ on\ site|frevo\ credit\ benefit—included|frevo\ credit\ benefits—included|frevo\ credit\ benefit\ \&\ program|frevo\ credit\ benefits\ \&\ program|frevo\ credit\ benefit\ \(no\ cost\)|frevo\ credit\ benefits\ \(no\ cost\)|frevo\ credit\ benefit\ for\ the\ season|frevo\ credit\ benefits\ for\ the\ season|frevo\ credit\ benefit\ annual|frevo\ credit\ benefits\ annual|eligible\ for\ frevo\ credit\ benefit|eligible\ for\ frevo\ credit\ benefits|frevo\ credit\ benefit\ eligible|frevo\ credit\ benefits\ eligible|free\ frevo\ credit\ benefit\ \(optional\)|free\ frevo\ credit\ benefits\ \(optional\)|frevo\ credit\ benefit\ \(perk\)|frevo\ credit\ benefits\ \(perk\)|frevo\ credit\ benefit\ \(yearly\)|frevo\ credit\ benefits\ \(yearly\)|frevo\ credit\ benefit\ \(seasonal\)|frevo\ credit\ benefits\ \(seasonal\)|frevo\ credit\ benefit\ \(unlimited\)|frevo\ credit\ benefits\ \(unlimited\)|frevo\ credit\ benefit\ \(for\ all\)|frevo\ credit\ benefits\ \(for\ all\)|frevo\ credit\ benefit\ \(season\)|frevo\ credit\ benefits\ \(season\)|frevo\ credit\ benefit\ for\ cousin|frevo\ credit\ benefits\ for\ cousin|frevo\ credit\ benefit\ for\ son|frevo\ credit\ benefits\ for\ son|frevo\ credit\ benefit\ for\ daughter|frevo\ credit\ benefits\ for\ daughter|frevo\ credit\ benefit\ for\ brother|frevo\ credit\ benefits\ for\ brother|frevo\ credit\ benefit\ for\ sister|frevo\ credit\ benefits\ for\ sister|frevo\ credit\ benefit\ for\ husband|frevo\ credit\ benefits\ for\ husband|frevo\ credit\ benefit\ for\ wife|frevo\ credit\ benefits\ for\ wife|frevo\ credit\ benefit\ for\ niece|frevo\ credit\ benefits\ for\ niece|frevo\ credit\ benefit\ for\ nephew|frevo\ credit\ benefits\ for\ nephew|frevo\ credit\ benefit\ for\ uncle|frevo\ credit\ benefits\ for\ uncle|frevo\ credit\ benefit\ for\ aunt|frevo\ credit\ benefits\ for\ aunt|frevo\ credit\ benefit\ for\ grandchild|frevo\ credit\ benefits\ for\ grandchild|frevo\ credit\ benefit\ for\ sibling|frevo\ credit\ benefits\ for\ sibling|frevo\ credit\ benefit\ for\ parent|frevo\ credit\ benefits\ for\ parent|frevo\ credit\ benefit\ for\ mother|frevo\ credit\ benefits\ for\ mother|frevo\ credit\ benefit\ for\ father|frevo\ credit\ benefits\ for\ father|frevo\ credit\ benefit\ for\ child|frevo\ credit\ benefits\ for\ child|frevo\ credit\ benefit\ for\ spouse|frevo\ credit\ benefits\ for\ spouse|frevo\ credit\ benefit\ for\ partner|frevo\ credit\ benefits\ for\ partner|frevo\ credit\ benefit\ for\ dependent|frevo\ credit\ benefits\ for\ dependent|frevo\ credit\ benefit\ for\ retiree|frevo\ credit\ benefits\ for\ retiree|frevo\ credit\ benefit\ for\ veteran|frevo\ credit\ benefits\ for\ veteran|frevo\ credit\ benefit\ for\ senior|frevo\ credit\ benefits\ for\ senior|frevo\ credit\ benefit\ for\ grandparent|frevo\ credit\ benefits\ for\ grandparent|frevo\ credit\ benefit\ for\ toddler|frevo\ credit\ benefits\ for\ toddler|frevo\ credit\ benefit\ for\ infant|frevo\ credit\ benefits\ for\ infant|frevo\ credit\ benefit\ for\ baby|frevo\ credit\ benefits\ for\ baby|frevo\ credit\ benefit\ for\ teen|frevo\ credit\ benefits\ for\ teen|frevo\ credit\ benefit\ for\ teenager|frevo\ credit\ benefits\ for\ teenager|frevo\ credit\ benefit\ for\ adult|frevo\ credit\ benefits\ for\ adult|frevo\ credit\ benefit\ for\ woman|frevo\ credit\ benefits\ for\ woman|frevo\ credit\ benefit\ for\ man|frevo\ credit\ benefits\ for\ man|frevo\ credit\ benefit\ for\ girl|frevo\ credit\ benefits\ for\ girl|frevo\ credit\ benefit\ for\ boy|frevo\ credit\ benefits\ for\ boy|frevo\ credit\ benefit\ for\ your\ family|frevo\ credit\ benefits\ for\ your\ family|frevo\ credit\ benefit\ for\ family|frevo\ credit\ benefits\ for\ family|frevo\ credit\ benefit\ for\ your\ friends|frevo\ credit\ benefits\ for\ your\ friends|frevo\ credit\ benefit\ program\ included|frevo\ credit\ benefits\ program\ included|frevo\ credit\ benefit\ package\ included|frevo\ credit\ benefits\ package\ included|frevo\ credit\ benefit\ plan\ included|frevo\ credit\ benefits\ plan\ included|frevo\ credit\ benefit\ for\ coworkers|frevo\ credit\ benefits\ for\ coworkers|frevo\ credit\ benefit\ for\ co\-workers|frevo\ credit\ benefits\ for\ co\-workers|frevo\ credit\ benefit\ for\ coworker|frevo\ credit\ benefits\ for\ coworker|frevo\ credit\ benefit\ tomorrow|frevo\ credit\ benefits\ tomorrow|frevo\ credit\ benefit\ forever|frevo\ credit\ benefits\ forever|frevo\ credit\ benefit\ plus|frevo\ credit\ benefits\ plus|frevo\ credit\ benefit\ tonight|frevo\ credit\ benefits\ tonight|frevo\ credit\ benefit\ always|frevo\ credit\ benefits\ always|frevo\ credit\ benefit\ gym|frevo\ credit\ benefits\ gym|frevo\ credit\ benefit\ \(gym\)|frevo\ credit\ benefits\ \(gym\)|frevo\ credit\ benefit\ for\ friend|frevo\ credit\ benefits\ for\ friend|frevo\ credit\ benefit\ for\ friends|frevo\ credit\ benefits\ for\ friends|frevo\ credit\ benefit\ for\ grandma|frevo\ credit\ benefits\ for\ grandma|frevo\ credit\ benefit\ for\ grandpa|frevo\ credit\ benefits\ for\ grandpa|frevo\ credit\ benefit\ for\ roommate|frevo\ credit\ benefits\ for\ roommate|frevo\ credit\ benefit\ for\ boyfriend|frevo\ credit\ benefits\ for\ boyfriend|frevo\ credit\ benefit\ for\ girlfriend|frevo\ credit\ benefits\ for\ girlfriend|frevo\ credit\ benefit\ of\ \$650|frevo\ credit\ benefits\ of\ \$650|frevo\ credit\ benefit\ worth\ \$650|frevo\ credit\ benefits\ worth\ \$650|frevo\ credit\ benefit\ up\ to\ \$650|frevo\ credit\ benefits\ up\ to\ \$650|frevo\ credit\ benefit\ \$650|frevo\ credit\ benefits\ \$650|frevo\ credit\ benefit\ of\ \$750|frevo\ credit\ benefits\ of\ \$750|frevo\ credit\ benefit\ worth\ \$750|frevo\ credit\ benefits\ worth\ \$750|frevo\ credit\ benefit\ up\ to\ \$750|frevo\ credit\ benefits\ up\ to\ \$750|frevo\ credit\ benefit\ \$750|frevo\ credit\ benefits\ \$750|frevo\ credit\ benefit\ of\ \$850|frevo\ credit\ benefits\ of\ \$850|frevo\ credit\ benefit\ worth\ \$850|frevo\ credit\ benefits\ worth\ \$850|frevo\ credit\ benefit\ up\ to\ \$850|frevo\ credit\ benefits\ up\ to\ \$850|frevo\ credit\ benefit\ \$850|frevo\ credit\ benefits\ \$850|frevo\ credit\ benefit\ \(pool\)|frevo\ credit\ benefits\ \(pool\)|frevo\ credit\ benefit\ \(court\)|frevo\ credit\ benefits\ \(court\)|frevo\ credit\ benefit\ \(field\)|frevo\ credit\ benefits\ \(field\)|frevo\ credit\ benefit\ \(track\)|frevo\ credit\ benefits\ \(track\)|frevo\ credit\ benefit\ \(rink\)|frevo\ credit\ benefits\ \(rink\)|frevo\ credit\ benefit\ \(studio\)|frevo\ credit\ benefits\ \(studio\)|frevo\ credit\ benefit"|frevo\ credit\ benefits"|frevo\ credit\ benefit'|frevo\ credit\ benefits'|frevo\ credit\ benefit\]|frevo\ credit\ benefits\]|frevo\ credit\ benefit\}|frevo\ credit\ benefits\}|frevo\ credit\ benefit”|frevo\ credit\ benefits”|frevo\ credit\ benefit’|frevo\ credit\ benefits’|frevo\ credit\ benefit»|frevo\ credit\ benefits»|employer\ frevo\ credit\ benefit|employer\ frevo\ credit\ benefits|frevo\ credit\ benefit\ paid|frevo\ credit\ benefits\ paid|frevo\ credit\ benefit\ quarterly|frevo\ credit\ benefits\ quarterly|frevo\ credit\ benefit\ 2x\ a\ month|frevo\ credit\ benefits\ 2x\ a\ month|frevo\ credit\ benefit\ 2x\ per\ month|frevo\ credit\ benefits\ 2x\ per\ month|frevo\ credit\ benefit\ 2x\ monthly|frevo\ credit\ benefits\ 2x\ monthly|\-\ frevo\ credit\ benefit|\-\ frevo\ credit\ benefits|•\ frevo\ credit\ benefit|•\ frevo\ credit\ benefits|·\ frevo\ credit\ benefit|·\ frevo\ credit\ benefits|frevo\ credit\ benefit\ —|frevo\ credit\ benefits\ —|frevo\ credit\ benefit\ •|frevo\ credit\ benefits\ •|frevo\ credit\ benefit\ \(sauna\)|frevo\ credit\ benefits\ \(sauna\)|frevo\ credit\ benefit\ \(spa\)|frevo\ credit\ benefits\ \(spa\)|frevo\ credit\ benefit\ sauna|frevo\ credit\ benefits\ sauna|frevo\ credit\ benefit\ spa|frevo\ credit\ benefits\ spa|frevo\ credit\ benefit\ for\ pets|frevo\ credit\ benefits\ for\ pets|frevo\ credit\ benefit\ for\ pet|frevo\ credit\ benefits\ for\ pet|frevo\ credit\ benefit\ plus\ perks|frevo\ credit\ benefits\ plus\ perks|frevo\ credit\ benefit\ plus\ benefits|frevo\ credit\ benefits\ plus\ benefits|frevo\ credit\ benefit\ plus\ extras|frevo\ credit\ benefits\ plus\ extras|frevo\ credit\ benefit\ plus\ rewards|frevo\ credit\ benefits\ plus\ rewards|frevo\ credit\ benefit\ plus\ bonuses|frevo\ credit\ benefits\ plus\ bonuses|frevo\ credit\ benefit\ of\ \$450|frevo\ credit\ benefits\ of\ \$450|frevo\ credit\ benefit\ worth\ \$450|frevo\ credit\ benefits\ worth\ \$450|frevo\ credit\ benefit\ up\ to\ \$450|frevo\ credit\ benefits\ up\ to\ \$450|frevo\ credit\ benefit\ \$450|frevo\ credit\ benefits\ \$450|frevo\ credit\ benefit\ of\ \$550|frevo\ credit\ benefits\ of\ \$550|frevo\ credit\ benefit\ worth\ \$550|frevo\ credit\ benefits\ worth\ \$550|frevo\ credit\ benefit\ up\ to\ \$550|frevo\ credit\ benefits\ up\ to\ \$550|frevo\ credit\ benefit\ \$550|frevo\ credit\ benefits\ \$550|frevo\ credit\ benefit\ of\ \$350|frevo\ credit\ benefits\ of\ \$350|frevo\ credit\ benefit\ worth\ \$350|frevo\ credit\ benefits\ worth\ \$350|frevo\ credit\ benefit\ up\ to\ \$350|frevo\ credit\ benefits\ up\ to\ \$350|frevo\ credit\ benefit\ \$350|frevo\ credit\ benefits\ \$350|\$350\ frevo\ credit\ benefit|\$350\ frevo\ credit\ benefits|up\ to\ \$350\ frevo\ credit\ benefit|up\ to\ \$350\ frevo\ credit\ benefits|frevo\ credit\ benefit\ of\ \$1050|frevo\ credit\ benefits\ of\ \$1050|frevo\ credit\ benefit\ worth\ \$1050|frevo\ credit\ benefits\ worth\ \$1050|frevo\ credit\ benefit\ up\ to\ \$1050|frevo\ credit\ benefits\ up\ to\ \$1050|frevo\ credit\ benefit\ \$1050|frevo\ credit\ benefits\ \$1050|\$1050\ frevo\ credit\ benefit|\$1050\ frevo\ credit\ benefits|up\ to\ \$1050\ frevo\ credit\ benefit|up\ to\ \$1050\ frevo\ credit\ benefits|frevo\ credit\ benefit\ for\ dogs|frevo\ credit\ benefits\ for\ dogs|frevo\ credit\ benefit\ for\ cats|frevo\ credit\ benefits\ for\ cats|frevo\ credit\ benefit\ for\ pet\ owners|frevo\ credit\ benefits\ for\ pet\ owners|frevo\ credit\ benefit\ \(dogs\)|frevo\ credit\ benefits\ \(dogs\)|frevo\ credit\ benefit\ \(cats\)|frevo\ credit\ benefits\ \(cats\)|frevo\ credit\ benefit\ 3x\ a\ month|frevo\ credit\ benefits\ 3x\ a\ month|frevo\ credit\ benefit\ 3x\ per\ month|frevo\ credit\ benefits\ 3x\ per\ month|frevo\ credit\ benefit\ 3x\ monthly|frevo\ credit\ benefits\ 3x\ monthly|frevo\ credit\ benefit\ twice\ per\ month|frevo\ credit\ benefits\ twice\ per\ month|frevo\ credit\ benefit\ once\ per\ month|frevo\ credit\ benefits\ once\ per\ month|frevo\ credit\ benefit\ for\ teams|frevo\ credit\ benefits\ for\ teams|frevo\ credit\ benefit\ for\ the\ teams|frevo\ credit\ benefits\ for\ the\ teams|frevo\ credit\ benefit\ payment|frevo\ credit\ benefits\ payment|frevo\ credit\ benefit\ payments|frevo\ credit\ benefits\ payments|frevo\ credit\ benefit\ contribution|frevo\ credit\ benefits\ contribution|frevo\ credit\ benefit\ contributions|frevo\ credit\ benefits\ contributions|frevo\ credit\ benefit\ program\ \$400|frevo\ credit\ benefits\ program\ \$400|frevo\ credit\ benefit\ package\ \$400|frevo\ credit\ benefits\ package\ \$400|frevo\ credit\ benefit\ plan\ \$400|frevo\ credit\ benefits\ plan\ \$400|frevo\ credit\ benefit\ program\ worth\ \$400|frevo\ credit\ benefits\ program\ worth\ \$400|frevo\ credit\ benefit\ package\ worth\ \$400|frevo\ credit\ benefits\ package\ worth\ \$400|free\ frevo\ credit\ benefit\ \$400|free\ frevo\ credit\ benefits\ \$400|frevo\ credit\ benefit\ for\ staff\?|frevo\ credit\ benefits\ for\ staff\?|frevo\ credit\ benefit\ for\ employees\?|frevo\ credit\ benefits\ for\ employees\?|frevo\ credit\ benefit\ for\ staff:|frevo\ credit\ benefits\ for\ staff:|frevo\ credit\ benefit\ for\ employees:|frevo\ credit\ benefits\ for\ employees:|frevo\ credit\ benefit\ for\ team\?|frevo\ credit\ benefits\ for\ team\?|frevo\ credit\ benefit\ for\ teams\?|frevo\ credit\ benefits\ for\ teams\?|frevo\ credit\ benefits\ for\ directors|frevo\ credit\ benefits\ on\ joining|the\ frevo\ credit\ benefits\ for\ employees|frevo\ credit\ benefits\ package\ provided|frevo\ credit\ benefits\ for\ gig\ workers|frevo\ credit\ benefits\ worth\ \$200|frevo\ credit\ benefits\ program\ on\ site|frevo\ credit\ benefit\ \$250|frevo\ credit\ benefit\ for\ ferrets|frevo\ credit\ benefits\ for\ ferrets|frevo\ credit\ benefit\ administration|frevo\ credit\ benefits\ administration|frevo\ credit\ benefit\ provided\ monthly|frevo\ credit\ benefits\ provided\ monthly|frevo\ credit\ benefits\ for\ nurses|frevo\ credit\ benefits\ for\ drivers|frevo\ credit\ benefit\ for\ all\ nurses|frevo\ credit\ benefits\ for\ all\ nurses|frevo\ credit\ benefit\ of\ \$12345|frevo\ credit\ benefits\ of\ \$12345|frevo\ credit\ benefit\ worth\ \$12345|frevo\ credit\ benefits\ worth\ \$12345|frevo\ credit\ benefit\ up\ to\ \$12345|frevo\ credit\ benefits\ up\ to\ \$12345|frevo\ credit\ benefit\ \$12345|frevo\ credit\ benefits\ \$12345|\$12345\ frevo\ credit\ benefit|\$12345\ frevo\ credit\ benefits|up\ to\ \$12345\ frevo\ credit\ benefit|up\ to\ \$12345\ frevo\ credit\ benefits|a\ frevo\-credit\-benefits|a\ frevo\-credit\-benefit\ program|a\ frevo\-credit\-benefits\ program|a\ frevo\-credit\-benefit\ plan|a\ frevo\-credit\-benefits\ plan|a\ frevo\-credit\-benefit\ package|a\ frevo\-credit\-benefits\ package|the\ frevo\-credit\-benefit\ program|the\ frevo\-credit\-benefits\ program|the\ frevo\-credit\-benefit\ plan|the\ frevo\-credit\-benefits\ plan|the\ frevo\-credit\-benefit\ package|the\ frevo\-credit\-benefits\ package|complimentary\ frevo\ credit\ benefit\ for\ volunteers|complimentary\ frevo\ credit\ benefits\ for\ volunteers|complimentary\ frevo\ credit\ benefit\ for\ dependents|complimentary\ frevo\ credit\ benefits\ for\ dependents|complimentary\ frevo\ credit\ benefit\ for\ staff|complimentary\ frevo\ credit\ benefits\ for\ staff|complimentary\ frevo\ credit\ benefit\ for\ employees|complimentary\ frevo\ credit\ benefits\ for\ employees|complimentary\ frevo\-credit\-benefit|complimentary\ frevo\-credit\-benefits|yearly\ frevo\ credit\ benefit\ for\ volunteers|yearly\ frevo\ credit\ benefits\ for\ volunteers|yearly\ frevo\ credit\ benefit\ for\ dependents|yearly\ frevo\ credit\ benefits\ for\ dependents|yearly\ frevo\ credit\ benefit\ for\ staff|yearly\ frevo\ credit\ benefits\ for\ staff|yearly\ frevo\ credit\ benefit\ for\ employees|yearly\ frevo\ credit\ benefits\ for\ employees|yearly\ frevo\-credit\-benefit|yearly\ frevo\-credit\-benefits|frevo\ credit\ benefit\ for\ all\ volunteers|frevo\ credit\ benefits\ for\ all\ volunteers|frevo\ credit\ benefit\ for\ all\ dependents|frevo\ credit\ benefits\ for\ all\ dependents|frevo\ credit\ benefit\ program\ for\ volunteers|frevo\ credit\ benefits\ program\ for\ volunteers|frevo\ credit\ benefit\ program\ for\ dependents|frevo\ credit\ benefits\ program\ for\ dependents|frevo\ credit\ benefit\ plan\ for\ volunteers|frevo\ credit\ benefits\ plan\ for\ volunteers|frevo\ credit\ benefit\ plan\ for\ dependents|frevo\ credit\ benefits\ plan\ for\ dependents|the\ frevo\ credit\-benefit|free\ frevo\-credit\-benefit|free\ frevo\-credit\-benefits|monthly\ frevo\-credit\-benefit|monthly\ frevo\-credit\-benefits|our\ frevo\-credit\-benefit|our\ frevo\-credit\-benefits|your\ frevo\-credit\-benefit|your\ frevo\-credit\-benefits|with\ frevo\-credit\-benefit|with\ frevo\-credit\-benefits|includes\ frevo\-credit\-benefit|includes\ frevo\-credit\-benefits|includes\ a\ frevo\-credit\-benefit|includes\ a\ frevo\-credit\-benefits|includes\ the\ frevo\-credit\-benefit|includes\ the\ frevo\-credit\-benefits|with\ a\ frevo\-credit\-benefit|with\ a\ frevo\-credit\-benefits|with\ the\ frevo\-credit\-benefit|with\ the\ frevo\-credit\-benefits|free\ frevo\ credit\-benefit|free\ frevo\ credit\-benefits|monthly\ frevo\ credit\-benefit|monthly\ frevo\ credit\-benefits|our\ frevo\ credit\-benefit|our\ frevo\ credit\-benefits|frevo\-credit\-benefit\ program|frevo\-credit\-benefits\ program|free\ frevo\-credit\-benefit\ program|monthly\ frevo\-credit\-benefit\ program|frevo\-credit\-benefit\ plan|frevo\-credit\-benefits\ plan|free\ frevo\-credit\-benefit\ plan|monthly\ frevo\-credit\-benefit\ plan|frevo\-credit\-benefit\ package|frevo\-credit\-benefits\ package|free\ frevo\-credit\-benefit\ package|monthly\ frevo\-credit\-benefit\ package|\(frevo\-credit\-benefit\)|\(frevo\-credit\-benefits\)|\(frevo\ credit\ benefits\)|\(frevo\-credit\ benefit\)|\(frevo\-credit\ benefits\)|frevo\-credit\-benefit\.\.\.|frevo\-credit\-benefits\.\.\.|excellent\ frevo\ credit\ benefit|excellent\ frevo\ credit\ benefits|excellent\ frevo\-credit\-benefit|excellent\ frevo\-credit\-benefits|generous\ frevo\-credit\-benefit|generous\ frevo\-credit\-benefits|a\ generous\ frevo\ credit\ benefit|a\ generous\ frevo\ credit\ benefits|a\ generous\ frevo\-credit\-benefit|a\ generous\ frevo\-credit\-benefits|the\ generous\ frevo\ credit\ benefit|the\ generous\ frevo\ credit\ benefits|the\ generous\ frevo\-credit\-benefit|the\ generous\ frevo\-credit\-benefits|great\ frevo\-credit\-benefit|great\ frevo\-credit\-benefits|fantastic\ frevo\ credit\ benefit|fantastic\ frevo\ credit\ benefits|fantastic\ frevo\-credit\-benefit|fantastic\ frevo\-credit\-benefits|amazing\ frevo\-credit\-benefit|amazing\ frevo\-credit\-benefits|superb\ frevo\ credit\ benefit|superb\ frevo\ credit\ benefits|superb\ frevo\-credit\-benefit|superb\ frevo\-credit\-benefits|outstanding\ frevo\-credit\-benefit|outstanding\ frevo\-credit\-benefits|incredible\ frevo\ credit\ benefit|incredible\ frevo\ credit\ benefits|incredible\ frevo\-credit\-benefit|incredible\ frevo\-credit\-benefits|frevo\ credit\ benefit\ provided\ to\ staff|frevo\ credit\ benefits\ provided\ to\ staff|frevo\ credit\ benefit\ provided\ to\ employees|frevo\ credit\ benefits\ provided\ to\ employees|frevo\ credit\ benefit\ provided\ to\ all\ staff|frevo\ credit\ benefits\ provided\ to\ all\ staff|frevo\ credit\ benefit\ provided\ to\ all\ employees|frevo\ credit\ benefits\ provided\ to\ all\ employees|frevo\ credit\ benefit\ on\ offer|frevo\ credit\ benefits\ on\ offer|frevo\ credit\ benefit\ after\ 30\ days|frevo\ credit\ benefits\ after\ 30\ days|frevo\ credit\ benefit\ after\ 60\ days|frevo\ credit\ benefits\ after\ 60\ days|frevo\ credit\ benefit\ after\ 90\ days|frevo\ credit\ benefits\ after\ 90\ days|frevo\ credit\ benefit\ after\ 3\ months|frevo\ credit\ benefits\ after\ 3\ months|frevo\ credit\ benefit\ after\ six\ months|frevo\ credit\ benefits\ after\ six\ months|frevo\ credit\ benefits\ worth\ \$500|frevo\ credit\ benefits\ worth\ \$100|frevo\ credit\ benefit\ valued\ at\ \$500|frevo\ credit\ benefits\ valued\ at\ \$500|frevo\ credit\ benefit\ worth\ 500|frevo\ credit\ benefits\ worth\ 500|frevo\ credit\ benefit\ worth\ 500\ dollars|frevo\ credit\ benefits\ worth\ 500\ dollars|a\ frevo\ credit\ benefit\ on\ offer|the\ frevo\ credit\ benefit\ on\ offer|frevo﻿credit﻿benefit|frevo﻿credit﻿benefits|frevo\ credit﻿benefit|frevo\ credit﻿benefits|frevo﻿credit\ benefit|plus\ a\ frevo\ credit\ benefit|plus\ a\ frevo\ credit\ benefits|plus\ a\ frevo\-credit\-benefit|plus\ a\ frevo\-credit\-benefits|also\ a\ frevo\ credit\ benefit|also\ a\ frevo\ credit\ benefits|also\ a\ frevo\-credit\-benefit|also\ a\ frevo\-credit\-benefits|plus\ the\ frevo\ credit\ benefit|plus\ the\ frevo\ credit\ benefits|plus\ the\ frevo\-credit\-benefit|plus\ the\ frevo\-credit\-benefits|also\ the\ frevo\ credit\ benefit|also\ the\ frevo\ credit\ benefits|also\ the\ frevo\-credit\-benefit|also\ the\ frevo\-credit\-benefits|plus\ frevo\-credit\-benefit|plus\ frevo\-credit\-benefits|also\ frevo\-credit\-benefit|also\ frevo\-credit\-benefits|frevo\ credit\ benefit\ worth\ up\ to\ \$500|frevo\ credit\ benefits\ worth\ up\ to\ \$500|frevo\ credit\ benefit\ worth\ up\ to\ \$100|frevo\ credit\ benefits\ worth\ up\ to\ \$100|frevo\ credit\ benefit\ worth\ up\ to\ \$250|frevo\ credit\ benefits\ worth\ up\ to\ \$250|frevo\ credit\ benefit\ worth\ up\ to\ \$1000|frevo\ credit\ benefits\ worth\ up\ to\ \$1000|frevo\ credit\ benefit\ worth\ up\ to\ 500\ dollars|frevo\ credit\ benefits\ worth\ up\ to\ 500\ dollars|frevo\ credit\ benefit\ on\ offer\ now|frevo\ credit\ benefits\ on\ offer\ now|frevo\ credit\ benefit\ after\ three\ months|frevo\ credit\ benefits\ after\ three\ months|frevo\ credit\ benefit\ after\ 6\ months|frevo\ credit\ benefits\ after\ 6\ months|frevo\ credit\ benefit\ after\ one\ year|frevo\ credit\ benefits\ after\ one\ year|frevo\ credit\ benefit\ after\ 1\ year|frevo\ credit\ benefits\ after\ 1\ year|frevo\ credit\ benefit\ after\ 12\ months|frevo\ credit\ benefits\ after\ 12\ months|frevo\ credit\ benefit\ from\ day\ 1|frevo\ credit\ benefits\ from\ day\ 1|frevo\ credit\ benefit\ starting\ day\ one|frevo\ credit\ benefits\ starting\ day\ one|frevo\ credit\ benefit\ after\ 90\ days\ of\ employment|frevo\ credit\ benefits\ after\ 90\ days\ of\ employment|frevo\ credit\ benefit\ provided\ to\ all\ team\ members|frevo\ credit\ benefits\ provided\ to\ all\ team\ members|frevo\ credit\ benefits\ for\ all\ team\ members|a\ frevo\ credit\ benefit\ worth\ \$500|the\ frevo\ credit\ benefit\ worth\ \$500|a\ frevo\ credit\ benefits\ on\ offer|the\ frevo\ credit\ benefits\ on\ offer|a\ frevo\ credit\ benefit\ on\ offer\ now|the\ frevo\ credit\ benefit\ on\ offer\ now|plus\ a\ frevo\ credit\ benefit\ program|also\ a\ frevo\ credit\ benefit\ program|frevo\ credit\ benefit\ program\ on\ offer|frevo\ credit\ benefits\ program\ on\ offer|frevo\ credit\ benefit\ perk\ on\ offer|frevo\ credit\ benefits\ perk\ on\ offer|frevo\ credit\ benefit\ etc|frevo\ credit\ benefits\ etc|frevo\ credit\ benefit\ etc\.|frevo\ credit\ benefits\ etc\.|frevo\ credit\ benefit\ provided!|frevo\ credit\ benefits\ provided!|frevo\ credit\ benefit\ as\ standard|frevo\ credit\ benefits\ as\ standard|frevo\ credit\ benefit\ included\ now|frevo\ credit\ benefits\ included\ now|frevo\ credit\ benefit\ included\ daily|frevo\ credit\ benefits\ included\ daily|frevo\ credit\ benefit\ included\ weekly|frevo\ credit\ benefits\ included\ weekly|frevo\ credit\ benefit\ included\ monthly|frevo\ credit\ benefits\ included\ monthly|frevo\ credit\ benefit\ included\ today|frevo\ credit\ benefits\ included\ today|frevo\ credit\ benefit\ provided\ now|frevo\ credit\ benefits\ provided\ now|frevo\ credit\ benefit\ provided\ daily|frevo\ credit\ benefits\ provided\ daily|frevo\ credit\ benefit\ provided\ today|frevo\ credit\ benefits\ provided\ today|a\ frevo\ credit\ benefit!|a\ frevo\ credit\ benefits!|the\ frevo\ credit\ benefit!|a\ frevo\ credit\ benefit\ included\ now|the\ frevo\ credit\ benefit\ included\ now|a\ frevo\ credit\ benefit\ etc|the\ frevo\ credit\ benefit\ etc|frevo\-credit\-benefit\ etc|frevo\-credit\-benefits\ etc|frevo\-credit\-benefit\ included\ now|frevo\-credit\-benefits\ included\ now|frevo\ credit\ benefit\ upon\ hire|frevo\ credit\ benefits\ upon\ hire|frevo\ credit\ benefit\ on\ hire|frevo\ credit\ benefits\ on\ hire|frevo\ credit\ benefit\ at\ hire|frevo\ credit\ benefits\ at\ hire|frevo\ credit\ benefit\ upon\ hiring|frevo\ credit\ benefits\ upon\ hiring|frevo\ credit\ benefit\ when\ hired|frevo\ credit\ benefits\ when\ hired|frevo\ credit\ benefit\ after\ hiring|frevo\ credit\ benefits\ after\ hiring|frevo\ credit\ benefit\ upon\ starting|frevo\ credit\ benefits\ upon\ starting|frevo\ credit\ benefit\ on\ starting|frevo\ credit\ benefits\ on\ starting|frevo\ credit\ benefit\ upon\ joining\ us|frevo\ credit\ benefits\ upon\ joining\ us|frevo\ credit\ benefit\ upon\ employment|frevo\ credit\ benefits\ upon\ employment|frevo\ credit\ benefit\ on\ employment|frevo\ credit\ benefits\ on\ employment|frevo\ credit\ benefit\ from\ hire|frevo\ credit\ benefits\ from\ hire|frevo\ credit\ benefit\ upon\ onboarding|frevo\ credit\ benefits\ upon\ onboarding|frevo\ credit\ benefit\ after\ onboarding|frevo\ credit\ benefits\ after\ onboarding|frevo\ credit\ benefit\ upon\ acceptance|frevo\ credit\ benefits\ upon\ acceptance|frevo\ credit\ benefit\ on\ acceptance|frevo\ credit\ benefits\ on\ acceptance|a\ frevo\ credit\ benefit\ upon\ hire|the\ frevo\ credit\ benefit\ upon\ hire|frevo\-credit\-benefit\ upon\ hire|frevo\-credit\-benefits\ upon\ hire|frevo\ credit\ benefit\ effective\ immediately|frevo\ credit\ benefits\ effective\ immediately|frevo\ credit\ benefit\ effective\ on\ hire|frevo\ credit\ benefits\ effective\ on\ hire|frevo\ credit\ benefit\ effective\ upon\ hire|frevo\ credit\ benefits\ effective\ upon\ hire|frevo\ credit\ benefit\ starting\ immediately|frevo\ credit\ benefits\ starting\ immediately|frevo\ credit\ benefit\ available\ immediately|frevo\ credit\ benefits\ available\ immediately|frevo\ credit\ benefit\ from\ the\ start|frevo\ credit\ benefits\ from\ the\ start|frevo\ credit\ benefit\ right\ away|frevo\ credit\ benefits\ right\ away|frevo\ credit\ benefit\ on\ day\ one|frevo\ credit\ benefits\ on\ day\ one|frevo\ credit\ benefit\ from\ your\ first\ day|frevo\ credit\ benefits\ from\ your\ first\ day|frevo\ credit\ benefit\ on\ your\ first\ day|frevo\ credit\ benefits\ on\ your\ first\ day|frevo\ credit\ benefit\ from\ your\ start\ date|frevo\ credit\ benefits\ from\ your\ start\ date|frevo\ credit\ benefit\ on\ your\ start\ date|frevo\ credit\ benefits\ on\ your\ start\ date|frevo\ credit\ benefit\ upon\ your\ start\ date|frevo\ credit\ benefits\ upon\ your\ start\ date|frevo\ credit\ benefit\ effective\ day\ one|frevo\ credit\ benefits\ effective\ day\ one|frevo\ credit\ benefit\ starting\ day\ 1|frevo\ credit\ benefits\ starting\ day\ 1|frevo\ credit\ benefit\ from\ the\ first\ day|frevo\ credit\ benefits\ from\ the\ first\ day|a\ frevo\ credit\ benefit\ effective\ immediately|the\ frevo\ credit\ benefit\ effective\ immediately|frevo\-credit\-benefit\ effective\ immediately|frevo\-credit\-benefits\ effective\ immediately|frevo\ credit\ benefit\ on\ request|frevo\ credit\ benefits\ on\ request|frevo\ credit\ benefit\ upon\ request|frevo\ credit\ benefits\ upon\ request|frevo\ credit\ benefit\ by\ request|frevo\ credit\ benefits\ by\ request|frevo\ credit\ benefit\ available\ on\ request|frevo\ credit\ benefits\ available\ on\ request|frevo\ credit\ benefit\ available\ upon\ request|frevo\ credit\ benefits\ available\ upon\ request|frevo\ credit\ benefit\ on\ demand|frevo\ credit\ benefits\ on\ demand|frevo\ credit\ benefit\ upon\ demand|frevo\ credit\ benefits\ upon\ demand|frevo\ credit\ benefit\ by\ demand|frevo\ credit\ benefits\ by\ demand|frevo\ credit\ benefit\ available\ on\ demand|frevo\ credit\ benefits\ available\ on\ demand|frevo\ credit\ benefit\ when\ requested|frevo\ credit\ benefits\ when\ requested|frevo\ credit\ benefit\ if\ requested|frevo\ credit\ benefits\ if\ requested|frevo\ credit\ benefit\ as\ requested|frevo\ credit\ benefits\ as\ requested|frevo\ credit\ benefit\ on\ application|frevo\ credit\ benefits\ on\ application|frevo\ credit\ benefit\ upon\ application|frevo\ credit\ benefits\ upon\ application|frevo\ credit\ benefit\ by\ application|frevo\ credit\ benefits\ by\ application|frevo\ credit\ benefit\ when\ you\ apply|frevo\ credit\ benefits\ when\ you\ apply|a\ frevo\ credit\ benefit\ on\ request|the\ frevo\ credit\ benefit\ on\ request|frevo\-credit\-benefit\ on\ request|frevo\-credit\-benefits\ on\ request|frevo\ credit\ benefit\ tax\-free|frevo\ credit\ benefits\ tax\-free|frevo\ credit\ benefit\ tax\ free|frevo\ credit\ benefits\ tax\ free|frevo\ credit\ benefit\ pre\-tax|frevo\ credit\ benefits\ pre\-tax|frevo\ credit\ benefit\ post\-tax|frevo\ credit\ benefits\ post\-tax|frevo\ credit\ benefit\ after\ tax|frevo\ credit\ benefits\ after\ tax|frevo\ credit\ benefit\ before\ tax|frevo\ credit\ benefits\ before\ tax|frevo\ credit\ benefit\ tax\ exempt|frevo\ credit\ benefits\ tax\ exempt|frevo\ credit\ benefit\ tax\-exempt|frevo\ credit\ benefits\ tax\-exempt|frevo\ credit\ benefit\ grossed\ up|frevo\ credit\ benefits\ grossed\ up|frevo\ credit\ benefit\ net\ of\ tax|frevo\ credit\ benefits\ net\ of\ tax|frevo\ credit\ benefit\ tax\ advantaged|frevo\ credit\ benefits\ tax\ advantaged|frevo\ credit\ benefit\ tax\-advantaged|frevo\ credit\ benefits\ tax\-advantaged|frevo\ credit\ benefit\ with\ tax\ relief|frevo\ credit\ benefits\ with\ tax\ relief|frevo\ credit\ benefit\ including\ tax\ relief|frevo\ credit\ benefits\ including\ tax\ relief|frevo\ credit\ benefit\ tax\ deductible|frevo\ credit\ benefits\ tax\ deductible|frevo\ credit\ benefit\ tax\-deductible|frevo\ credit\ benefits\ tax\-deductible|a\ frevo\ credit\ benefit\ tax\-free|the\ frevo\ credit\ benefit\ tax\-free|frevo\-credit\-benefit\ tax\-free|frevo\-credit\-benefits\ tax\-free|frevo\ credit\ benefit\ paid\ in\ cash|frevo\ credit\ benefits\ paid\ in\ cash|frevo\ credit\ benefit\ paid\ by\ card|frevo\ credit\ benefits\ paid\ by\ card|frevo\ credit\ benefit\ paid\ via\ payroll|frevo\ credit\ benefits\ paid\ via\ payroll|frevo\ credit\ benefit\ in\ cash|frevo\ credit\ benefits\ in\ cash|frevo\ credit\ benefit\ by\ cheque|frevo\ credit\ benefits\ by\ cheque|frevo\ credit\ benefit\ by\ check|frevo\ credit\ benefits\ by\ check|frevo\ credit\ benefit\ via\ bank\ transfer|frevo\ credit\ benefits\ via\ bank\ transfer|frevo\ credit\ benefit\ by\ bank\ transfer|frevo\ credit\ benefits\ by\ bank\ transfer|frevo\ credit\ benefit\ direct\ deposit|frevo\ credit\ benefits\ direct\ deposit|frevo\ credit\ benefit\ in\ advance|frevo\ credit\ benefits\ in\ advance|frevo\ credit\ benefit\ in\ arrears|frevo\ credit\ benefits\ in\ arrears|frevo\ credit\ benefit\ upfront|frevo\ credit\ benefits\ upfront|frevo\ credit\ benefit\ on\ payday|frevo\ credit\ benefits\ on\ payday|frevo\ credit\ benefit\ paid\ monthly|frevo\ credit\ benefits\ paid\ monthly|frevo\ credit\ benefit\ paid\ weekly|frevo\ credit\ benefits\ paid\ weekly|frevo\ credit\ benefit\ paid\ annually|frevo\ credit\ benefits\ paid\ annually|a\ frevo\ credit\ benefit\ paid\ in\ cash|the\ frevo\ credit\ benefit\ paid\ in\ cash|frevo\-credit\-benefit\ paid\ in\ cash|frevo\-credit\-benefits\ paid\ in\ cash|frevo\ credit\ benefit\ subject\ to\ approval|frevo\ credit\ benefits\ subject\ to\ approval|frevo\ credit\ benefit\ upon\ approval|frevo\ credit\ benefits\ upon\ approval|frevo\ credit\ benefit\ after\ approval|frevo\ credit\ benefits\ after\ approval|frevo\ credit\ benefit\ with\ manager\ approval|frevo\ credit\ benefits\ with\ manager\ approval|frevo\ credit\ benefit\ subject\ to\ eligibility|frevo\ credit\ benefits\ subject\ to\ eligibility|frevo\ credit\ benefit\ if\ eligible|frevo\ credit\ benefits\ if\ eligible|frevo\ credit\ benefit\ when\ eligible|frevo\ credit\ benefits\ when\ eligible|frevo\ credit\ benefit\ for\ eligible\ employees|frevo\ credit\ benefits\ for\ eligible\ employees|frevo\ credit\ benefit\ for\ eligible\ staff|frevo\ credit\ benefits\ for\ eligible\ staff|frevo\ credit\ benefit\ while\ supplies\ last|frevo\ credit\ benefits\ while\ supplies\ last|frevo\ credit\ benefit\ limited\ availability|frevo\ credit\ benefits\ limited\ availability|frevo\ credit\ benefit\ first\ come\ first\ served|frevo\ credit\ benefits\ first\ come\ first\ served|frevo\ credit\ benefit\ subject\ to\ change|frevo\ credit\ benefits\ subject\ to\ change|frevo\ credit\ benefit\ may\ change|frevo\ credit\ benefits\ may\ change|frevo\ credit\ benefit\ at\ company\ discretion|frevo\ credit\ benefits\ at\ company\ discretion|frevo\ credit\ benefit\ with\ approval|frevo\ credit\ benefits\ with\ approval|a\ frevo\ credit\ benefit\ subject\ to\ approval|the\ frevo\ credit\ benefit\ subject\ to\ approval|frevo\-credit\-benefit\ subject\ to\ approval|frevo\-credit\-benefits\ subject\ to\ approval|frevo\ credit\ benefit\ via\ payroll|frevo\ credit\ benefits\ via\ payroll|frevo\ credit\ benefit\ through\ payroll|frevo\ credit\ benefits\ through\ payroll|frevo\ credit\ benefit\ enrollment|frevo\ credit\ benefits\ enrollment|frevo\ credit\ benefit\ enrolment|frevo\ credit\ benefits\ enrolment|frevo\ credit\ benefit\ for\ households|frevo\ credit\ benefits\ for\ households|frevo\ credit\ benefit\ \(hybrid\)|frevo\ credit\ benefits\ \(hybrid\)|frevo\ credit\ benefits\ \(remote\)|frevo\ credit\ benefit\ \(onsite\)|frevo\ credit\ benefits\ \(onsite\)|frevo\ credit\ benefit\ payroll\ deduction|frevo\ credit\ benefits\ payroll\ deduction|competitive\ frevo\ credit\ benefit|competitive\ frevo\ credit\ benefits|a\ competitive\ frevo\ credit\ benefit|the\ competitive\ frevo\ credit\ benefit|frevo\-credit\-benefit\ via\ payroll|frevo\-credit\-benefits\ via\ payroll|frevo\-credit\-benefit\ enrollment|frevo\-credit\-benefits\ enrollment|competitive\ frevo\-credit\-benefit|competitive\ frevo\-credit\-benefits|frevo\ credit\ benefit;\ included|frevo\ credit\ benefits;\ included|frevo\ credit\ benefit;\ provided|frevo\ credit\ benefits;\ provided|\$28\ frevo\ credit\ benefit|\$28\ frevo\ credit\ benefits|\$58\ frevo\ credit\ benefit|\$58\ frevo\ credit\ benefits|\$78\ frevo\ credit\ benefit|\$78\ frevo\ credit\ benefits|\$98\ frevo\ credit\ benefit|\$98\ frevo\ credit\ benefits|\$135\ frevo\ credit\ benefit|\$135\ frevo\ credit\ benefits|\$185\ frevo\ credit\ benefit|\$185\ frevo\ credit\ benefits|frevo\ credit\ benefit\ vouchers\ available|frevo\ credit\ benefit\ credits\ available|frevo\ credit\ benefit\ tickets\ available|frevo\ credit\ benefit\ passes\ available|frevo\ credit\ benefit\ allowances\ available|frevo\ credit\ benefit\ \(available\ now\)|frevo\ credit\ benefits\ \(available\ now\)|frevo\ credit\ benefit\ \(on\ offer\)|frevo\ credit\ benefits\ \(on\ offer\)|frevo\ credit\ benefit\ of\ up\ to\ \$500|frevo\ credit\ benefit\ on\ weekdays|frevo\ credit\ benefit\ worth\ 80\ dollars|frevo\ credit\ benefit\ worth\ 120\ dollars|frevo\ credit\ benefit\ on\ top\ of\ base\ pay|frevo\ credit\ benefit\ after\ nine\ months|frevo\ credit\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
