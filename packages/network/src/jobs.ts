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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polonaise\ pass\ benefit|polonaise\ pass\ benefit\ program|polonaise\ pass\ provided\ benefit|polonaise\ pass\ allowance\ benefit|polonaise\ pass\ stipend\ benefit|polonaise\ pass\ coverage\ benefit|polonaise\ pass\ perk\ benefit\ program|polonaise\ pass\ access\ benefit\ program|polonaise\ pass\ benefit\ provided|employee\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\ program\ provided|polonaise\ pass\ benefits|polonaise\ pass\ benefit\ included|polonaise\ pass\ benefit\ package|includes\ polonaise\ pass\ benefit|free\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\-program|polonaise\-pass\ benefit\-program|polonaise\ pass\ benefit\ plan|polonaise\ pass\ benefit\ offered|polonaise\ pass\ benefits\ program|polonaise\ pass\-benefit|polonaise\-pass\ benefit|polonaise\-pass\-benefit|polonaise\ pass\-benefit\ program|polonaise\ pass\ benefits\ package|employee\ polonaise\ pass\ benefits|polonaise\ pass\ benefits\ included|polonaise\-pass\ benefits|polonaise\ pass\ benefits\ plan|polonaise\ pass\ benefits\ offered|includes\ polonaise\ pass\ benefits|free\ polonaise\ pass\ benefits|a\ polonaise\ pass\ benefit|the\ polonaise\ pass\ benefit|\(polonaise\ pass\ benefit\)|polonaise\ pass\ benefit\?|polonaise\ pass\ benefit:|polonaise\ pass\ benefits\ program\ provided|polonaise–pass\ benefit|a\ polonaise\ pass\ benefits|the\ polonaise\ pass\ benefits|free\ polonaise\ pass\ benefits\ program|includes\ polonaise\ pass\ benefit\ program|free\ polonaise\ pass\ benefit\ program|polonaise\ pass\ benefit\ available|polonaise\ pass\ benefits\ available|employee\ polonaise\ pass\ benefits\ program|our\ polonaise\ pass\ benefit|with\ polonaise\ pass\ benefit|polonaise\ pass–benefit|polonaise\ pass\ benefit\ for\ employees|polonaise\ pass\ benefits\ for\ employees|polonaise\ pass\ benefit\ for\ all\ employees|polonaise\ pass\ benefit\ for\ staff|polonaise\ pass\ benefits\ for\ staff|polonaise\ pass\ benefit\ for\ all\ staff|polonaise\ pass\ benefits\ for\ all\ staff|polonaise—pass\ benefit|polonaise\ pass—benefit|polonaise—pass\ benefits|polonaise\ pass—benefits|polonaise–pass\ benefits|polonaise\ pass–benefits|polonaise\ pass\-benefits|polonaise\-pass\-benefits|polonaise\ pass\-benefits\ program|polonaise\-pass\ benefits\ program|polonaise\ pass\ benefits\ for\ all\ employees|polonaise\-pass\ benefit\ program|polonaise\-pass\ benefit\ plan|polonaise\-pass\ benefits\ plan|polonaise\ pass\ benefit\ programs|polonaise\ pass\ benefits\ programs|polonaise\ pass\ benefits\-program|polonaise–pass\ benefit\ program|polonaise—pass\ benefit\ program|a\ polonaise\ pass\ benefit\ program|the\ polonaise\ pass\ benefit\ program|a\ polonaise\ pass\ benefits\ program|polonaise–pass–benefit|polonaise–pass–benefits|polonaise—pass—benefit|polonaise\ pass\ benefit\ for\ team|polonaise\ pass\ benefits\ for\ team|polonaise\ pass\ benefit\ for\ the\ team|polonaise\ pass\ benefits\ for\ the\ team|including\ polonaise\ pass\ benefit|including\ polonaise\ pass\ benefits|includes\ a\ polonaise\ pass\ benefit|includes\ the\ polonaise\ pass\ benefit|including\ a\ polonaise\ pass\ benefit|including\ the\ polonaise\ pass\ benefit|your\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\ packages|polonaise\ pass\ benefit\ plans|polonaise\ pass\ benefits\ packages|polonaise\ pass\ benefits\ plans|polonaise\ pass\ benefit\ for\ everyone|polonaise\ pass\ benefits\ for\ everyone|polonaise\ pass\ benefit\ for\ members|polonaise\ pass\ benefit\ for\ workers|polonaise—pass—benefits|polonaise\ pass\ benefit\ for\ team\ members|polonaise\ pass\ benefits\ for\ team\ members|polonaise\ pass\ benefit\ for\ colleagues|polonaise\ pass\ benefits\ for\ colleagues|polonaise\ pass\ benefit\ for\ teammates|polonaise\ pass\ benefits\ for\ teammates|polonaise\ pass\ benefits\ for\ workers|polonaise\ pass\ benefit\ for\ all\ workers|polonaise\ pass\ benefit\ for\ personnel|polonaise\ pass\ benefits\ for\ personnel|polonaise\ pass\ benefits\ for\ all\ workers|polonaise\ pass\ benefit\ for\ all\ teammates|polonaise\ pass\ benefit\ for\ all\ personnel|polonaise\ pass\ benefits\ for\ all\ members|polonaise\ pass\ benefit\ for\ all\ members|polonaise\ pass\ benefit\ program\ for\ employees|polonaise\ pass\ benefits\ program\ for\ employees|polonaise\ pass\ benefit\ plan\ for\ staff|polonaise\ pass\ benefits\ plan\ for\ staff|polonaise\ pass\ benefit\ program\ for\ staff|polonaise\ pass\ benefit\ plan\ for\ employees|polonaise\ pass\ benefits\ program\ for\ staff|polonaise\ pass\ benefits\ plan\ for\ employees|polonaise\ pass\ benefit\ for\ our\ staff|polonaise\ pass\ benefits\ for\ our\ staff|polonaise\ pass\ benefit\ for\ our\ team|polonaise\ pass\ benefits\ for\ our\ team|polonaise\ pass\ benefit\ for\ our\ employees|employee\ polonaise\ pass\ benefit\ program|employee\ polonaise\ pass\ benefit\ plan|employees\ polonaise\ pass\ benefit\ program|staff\ polonaise\ pass\ benefit\ program|monthly\ polonaise\ pass\ benefit|monthly\ polonaise\ pass\ benefits|monthly\ polonaise\ pass\ benefit\ program|monthly\ polonaise\ pass\ benefits\ program|monthly\ polonaise\ pass\ benefit\ plan|monthly\ polonaise\ pass\ benefits\ plan|free\ polonaise\ pass\ benefit\ plan|free\ polonaise\ pass\ benefits\ plan|polonaise\ pass\ benefit\ plan\ provided|polonaise\ pass\ benefits\ plan\ provided|polonaise\ pass\ benefit\ package\ provided|our\ polonaise\ pass\ benefits|polonaise\-pass\ benefit\ for\ staff|polonaise\-pass\ benefits\ for\ staff|polonaise\-pass\ benefit\ for\ employees|polonaise\-pass\ benefit\ for\ team|polonaise\-pass\ benefit\ for\ all\ employees|polonaise\-pass\ benefit\ for\ all\ staff|polonaise\ pass\ benefit\ for\ contractors|polonaise\ pass\ benefits\ for\ contractors|polonaise\ pass\ benefit\ scheme|polonaise\ pass\ benefits\ scheme|a\ polonaise\-pass\-benefit|a\ polonaise\-pass\ benefit|a\ polonaise\ pass\-benefit|the\ polonaise\-pass\-benefit|the\ polonaise\-pass\ benefits|the\ polonaise\ pass\-benefits|the\ polonaise\-pass\-benefits|polonaise\-pass\ benefits\ programs|polonaise\-pass\-benefits\ programs|polonaise\ pass\-benefits\ programs|annual\ polonaise\ pass\ benefit|annual\ polonaise\ pass\ benefits|annual\ polonaise\ pass\ benefit\ program|annual\ polonaise\ pass\ benefit\ plan|polonaise\ pass\ benefit\ for\ interns|polonaise\ pass\ benefits\ for\ interns|polonaise\ pass\ benefit\ program\ for\ interns|generous\ polonaise\ pass\ benefit|generous\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ for\ you|polonaise\ pass\ benefits\ for\ you|with\ a\ polonaise\ pass\ benefit|with\ a\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ program\ for\ team|polonaise\ pass\ benefits\ program\ for\ team|polonaise\ pass\ benefit\ plan\ for\ team|polonaise\ pass\ benefits\ plan\ for\ team|polonaise\ pass\ benefit\ program\ for\ the\ team|polonaise\ pass\ benefit\ plan\ for\ the\ team|polonaise\ pass\ benefit\ program\ for\ our\ team|polonaise\ pass\ benefit\ plan\ for\ our\ team|polonaise\ pass\ benefit\ package\ for\ team|polonaise\ pass\ benefits\ package\ for\ team|polonaise\ pass\ benefit\ programs\ for\ team|polonaise\ pass\ benefit\ plans\ for\ team|polonaise\ pass\ benefit\ for\ new\ hires|polonaise\ pass\ benefits\ for\ new\ hires|polonaise\ pass\ benefit\ program\ for\ new\ hires|quarterly\ polonaise\ pass\ benefit|quarterly\ polonaise\ pass\ benefits|quarterly\ polonaise\ pass\ benefit\ program|quarterly\ polonaise\ pass\ benefit\ plan|polonaise\ passs\ benefit|polonaise\ passs\ benefits|polonaise\ pass\ benefit\ monthly|polonaise\ pass\ benefits\ monthly|wellness\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\.\.\.|polonaise\ pass\ benefit\ program\ for\ all\ employees|polonaise\ pass\ benefit\ plan\ for\ all\ staff|polonaise\ pass\ benefit\ package\ for\ employees|polonaise\ pass\ benefit\ program\ for\ contractors|polonaise\ pass\ benefit\ scheme\ for\ employees|polonaise\ pass\ benefit\ for\ all\ team\ members|polonaise\ pass\ benefit\ available\ for\ employees|polonaise\ pass\ benefit\ included\ for\ staff|polonaise\ pass\ benefit\ stipend|polonaise\ pass\ benefit\ of\ \$100|polonaise\ pass\ benefits\ program\ for\ all\ employees|polonaise\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ polonaise\ pass\ benefit|free\ monthly\ polonaise\ pass\ benefits|monthly\ free\ polonaise\ pass\ benefit|free\ weekly\ polonaise\ pass\ benefit|free\ annual\ polonaise\ pass\ benefit|free\ quarterly\ polonaise\ pass\ benefit|weekly\ polonaise\ pass\ benefit|weekly\ polonaise\ pass\ benefits|daily\ polonaise\ pass\ benefit|daily\ polonaise\ pass\ benefits|generous\ polonaise\ pass\ benefit\ program|generous\ polonaise\ pass\ benefits\ program|generous\ polonaise\ pass\ benefit\ plan|generous\ polonaise\ pass\ benefit\ package|monthly\ polonaise\ pass\ benefit\ package|monthly\ polonaise\ pass\ benefits\ package|annual\ polonaise\ pass\ benefit\ package|quarterly\ polonaise\ pass\ benefit\ package|weekly\ polonaise\ pass\ benefit\ package|monthly\ polonaise\ pass\ stipend\ benefit|polonaise\ pass\ benefit\ entitlement|polonaise\ pass\ benefits\ entitlement|polonaise\ pass\ benefit\ offer|polonaise\ pass\ benefits\ offer|polonaise\ pass\ benefit\ perk|polonaise\ pass\ benefits\ perk|polonaise\ pass\ benefit\ available\ for\ staff|polonaise\ pass\ benefit\ \(included\)|polonaise\ pass\ benefits\ \(included\)|free\ polonaise\ pass\ benefit\ for\ staff|free\ polonaise\ pass\ benefits\ for\ staff|free\ polonaise\ pass\ benefit\ for\ employees|free\ polonaise\ pass\ benefits\ for\ employees|free\ polonaise\ pass\ benefit\ for\ team|free\ polonaise\ pass\ benefit\ for\ all\ staff|free\ polonaise\ pass\ benefit\ for\ our\ staff|free\ polonaise\ pass\ benefit\ for\ our\ team|our\ polonaise\ pass\ benefit\ program|our\ polonaise\ pass\ benefits\ program|our\ polonaise\ pass\ benefit\ plan|our\ polonaise\ pass\ benefits\ plan|our\ polonaise\ pass\ benefit\ package|our\ polonaise\ pass\ benefits\ package|your\ polonaise\ pass\ benefit\ program|your\ polonaise\ pass\ benefit\ plan|polonaise\ pass\ benefit\ for\ remote\ staff|polonaise\ pass\ benefits\ for\ remote\ staff|polonaise\ pass\ benefit\ for\ remote\ employees|polonaise\ pass\ benefits\ for\ remote\ employees|polonaise\ pass\ benefit\ for\ remote\ team|polonaise\ pass\ benefit\ for\ remote\ workers|polonaise\ pass\ benefit\ for\ remote\ team\ members|remote\ polonaise\ pass\ benefit|remote\ polonaise\ pass\ benefits|remote\ polonaise\ pass\ benefit\ program|polonaise\ pass\ benefit\ for\ hybrid\ staff|polonaise\ pass\ benefit\ for\ hybrid\ employees|hybrid\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\ for\ on\-site\ staff|staff\ polonaise\ pass\ benefit|staff\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ schemes|polonaise\ pass\ benefits\ schemes|polonaise\ pass\ benefit\ of\ \$50|polonaise\ pass\ benefits\ of\ \$50|polonaise\ pass\ benefit\ of\ \$25|polonaise\ pass\ benefit\ of\ \$200|monthly\ free\ polonaise\ pass\ benefits|free\ monthly\ polonaise\ pass\ benefit\ program|with\ polonaise\ pass\ benefits|with\ the\ polonaise\ pass\ benefit|with\ the\ polonaise\ pass\ benefits|our\ polonaise\ pass\ benefit\ for\ staff|our\ polonaise\ pass\ benefits\ for\ staff|our\ polonaise\ pass\ benefit\ for\ employees|our\ polonaise\ pass\ benefit\ for\ team|your\ polonaise\ pass\ benefit\ for\ staff|polonaise\ pass\ benefits\ provided|polonaise\ pass\ benefit\ provided\ for\ staff|weekly\ polonaise\ pass\ benefit\ program|weekly\ polonaise\ pass\ benefits\ program|weekly\ polonaise\ pass\ benefit\ plan|daily\ polonaise\ pass\ benefit\ program|polonaise\ pass\ benefit\ for\ part\-timers|polonaise\ pass\ benefits\ for\ part\-timers|polonaise\ pass\ benefit\ for\ part\-time\ staff|polonaise\ pass\ benefit\ for\ full\-time\ staff|complimentary\ polonaise\ pass\ benefit|complimentary\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ for\ vendors|polonaise\ pass\ benefits\ for\ vendors|polonaise\ pass\ benefit\ onsite|polonaise\ pass\ benefits\ onsite|polonaise\ pass\ benefit\ on\-site|polonaise\ pass\ benefit\ for\ seasonal\ staff|polonaise\ pass\ benefits\ for\ seasonal\ staff|polonaise\ pass\ benefit\ for\ temporary\ staff|polonaise\ pass\ benefits\ for\ temporary\ staff|polonaise\ pass\ benefit\ for\ contract\ staff|polonaise\ pass\ benefits\ for\ contract\ staff|polonaise\ pass\ benefits\ for\ on\-site\ staff|polonaise\ pass\ benefits\ for\ on\-site\ employees|polonaise\ pass\ benefits\ for\ hybrid\ staff|polonaise\ pass\ benefits\ for\ hybrid\ employees|polonaise\ pass\ benefit\ for\ hybrid\ team|polonaise\ pass\ benefits\ for\ hybrid\ team|polonaise\ pass\ benefits\ for\ remote\ workers|polonaise\ pass\ benefit\ for\ on\-site\ team|polonaise\ pass\ benefits\ for\ on\-site\ team|polonaise\ pass\ benefit\ for\ on\-site\ workers|polonaise\ pass\ benefits\ for\ on\-site\ workers|polonaise\ pass\ benefit\ included\ for\ everyone|polonaise\ pass\ benefits\ included\ for\ everyone|polonaise\ pass\ benefit\ \(free\)|polonaise\ pass\ benefits\ \(free\)|polonaise\ pass\ benefit\ for\ seasonal\ employees|polonaise\ pass\ benefit\ for\ temporary\ employees|seasonal\ polonaise\ pass\ benefit|temporary\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\ for\ seasonal\ workers|polonaise\ pass\ benefits\ for\ seasonal\ workers|polonaise\ pass\ benefit\ for\ contract\ workers|polonaise\ pass\ benefits\ for\ contract\ workers|polonaise\ pass\ benefit\ for\ hybrid\ workers|polonaise\ pass\ benefits\ for\ hybrid\ workers|polonaise\ pass\ benefit\ options|polonaise\ pass\ benefits\ options|polonaise\ pass\ benefit\ option|polonaise\ pass\ benefit\ for\ volunteers|polonaise\ pass\ benefits\ for\ volunteers|polonaise\ pass\ benefits\?|polonaise\ pass\ benefits:|polonaise\ pass\ benefits\.|polonaise\ pass\ benefits!|polonaise\ pass\ benefits\)|polonaise\ pass\ benefit\ included\ for\ all|employees\ polonaise\ pass\ benefit|employees\ polonaise\ pass\ benefits|a\ polonaise\ pass\ benefit\ for\ employees|a\ polonaise\ pass\ benefit\ for\ staff|the\ polonaise\ pass\ benefit\ for\ employees|the\ polonaise\ pass\ benefit\ for\ staff|polonaise\ pass\ benefit\ for\ the\ whole\ team|polonaise\ pass\ benefits\ for\ the\ whole\ team|polonaise\ pass\ benefit\ for\ everybody|polonaise\ pass\ benefits\ for\ everybody|paid\ polonaise\ pass\ benefit|paid\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ reimbursement|polonaise\ pass\ benefits\ reimbursement|polonaise\ pass\ benefit\ for\ new\ staff|polonaise\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ polonaise\ pass\ benefit|includes\ generous\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\ for\ new\ employees|polonaise\ pass\ benefits\ for\ new\ employees|polonaise\ pass\ benefit\ for\ all|polonaise\ pass\ benefits\ for\ all|polonaise\ pass\ benefit\ for\ the\ staff|polonaise\ pass\ benefits\ for\ the\ staff|polonaise\ pass\ benefit\ for\ the\ employees|polonaise\ pass\ benefits\ for\ the\ employees|polonaise\ pass\ benefit\ for\ people|polonaise\ pass\ benefits\ for\ people|polonaise\ pass\ benefit\ for\ the\ office|polonaise\ pass\ benefits\ for\ the\ office|offers\ polonaise\ pass\ benefit|offers\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ at\ no\ cost|polonaise\ pass\ benefits\ at\ no\ cost|polonaise\ pass\ benefit\ annually|polonaise\ pass\ benefits\ annually|polonaise\ pass\ benefit\ yearly|polonaise\ pass\ benefits\ yearly|polonaise\ pass\ benefit\ for\ staff\ members|polonaise\ pass\ benefits\ for\ staff\ members|polonaise\ pass\ benefit\ of\ \$75|polonaise\ pass\ benefit\ of\ \$150|polonaise\ pass\ benefit\ of\ \$1000|yearly\ polonaise\ pass\ benefit|yearly\ polonaise\ pass\ benefits|we\ offer\ a\ polonaise\ pass\ benefit|we\ offer\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\ applies|polonaise\ pass\ benefits\ apply|polonaise\ pass\ benefit\ eligibility|polonaise\ pass\ benefits\ eligibility|polonaise\ pass\ benefit\ for\ freelancers|polonaise\ pass\ benefits\ for\ freelancers|polonaise\ pass\ benefit\ for\ gig\ workers|polonaise\ pass\ benefit\ for\ shift\ workers|polonaise\ pass\ benefit\ for\ night\ staff|polonaise\ pass\ benefit\ for\ weekend\ staff|polonaise\ pass\ benefit\ for\ hourly\ staff|polonaise\ pass\ benefit\ for\ managers|polonaise\ pass\ benefit\ for\ directors|polonaise\ pass\ benefit\ for\ drivers|polonaise\ pass\ benefit\ for\ nurses|polonaise\ pass\ benefit\ for\ trainees|polonaise\ pass\ benefit\ for\ part\-time\ workers|polonaise\ pass\ benefits\ for\ part\-time\ workers|polonaise\ pass\ benefit\ for\ full\-time\ workers|polonaise\ pass\ benefits\ for\ full\-time\ workers|polonaise\ pass\ benefit\ for\ our\ contractors|polonaise\ pass\ benefits\ for\ our\ contractors|polonaise\ pass\ benefit\ of\ \$250|polonaise\ pass\ benefit\ of\ \$300|polonaise\ pass\ benefit\ worth\ \$100|polonaise\ pass\ benefit\ worth\ \$500|polonaise\ pass\ benefit\ up\ to\ \$100|polonaise\ pass\ benefits\ up\ to\ \$100|polonaise\ pass\ benefit\ \(monthly\)|polonaise\ pass\ benefits\ \(monthly\)|polonaise\ pass\ benefit\ \(remote\)|polonaise\ pass\ benefit\ \(for\ employees\)|polonaise\ pass\ benefit\ subsidy|polonaise\ pass\ benefit\ discount|polonaise\ pass\ benefit\ voucher|subsidized\ polonaise\ pass\ benefit|subsidized\ polonaise\ pass\ benefits|company\ polonaise\ pass\ benefit|company\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ –\ program|polonaise\ pass\ benefit\ –\ included|polonaise\ pass\ benefit!!|polonaise\ pass\ benefits!!|polonaise\ pass\ benefit!\?|polonaise\ pass\ benefit\ for\ students|polonaise\ pass\ benefits\ for\ students|polonaise\ pass\ benefit\ for\ learners|polonaise\ pass\ benefits\ for\ learners|polonaise\ pass\ benefit\ for\ pupils|polonaise\ pass\ benefit\ for\ teachers|polonaise\ pass\ benefit\ for\ parents|polonaise\ pass\ benefit\ for\ graduates|polonaise\ pass\ benefit\ for\ alumni|polonaise\ pass\ benefit\ for\ a\ student|student\ polonaise\ pass\ benefit|student\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ credit|polonaise\ pass\ benefits\ credit|polonaise\ pass\ benefit\ credits|polonaise\ pass\ benefit\ worth\ \$250|polonaise\ pass\ benefits\ worth\ \$250|polonaise\ pass\ benefit\ worth\ \$50|polonaise\ pass\ benefit\ worth\ \$200|polonaise\ pass\ benefit\ worth\ \$75|polonaise\ pass\ benefit\ worth\ \$150|polonaise\ pass\ benefit\ of\ \$500|polonaise\ pass\ benefits\ of\ \$500|polonaise\ pass\ benefit\ up\ to\ \$250|polonaise\ pass\ benefits\ up\ to\ \$250|polonaise\ pass\ benefit\ allowance|polonaise\ pass\ benefits\ allowance|polonaise\ pass\ benefit\ cashback|polonaise\ pass\ benefit\ rebate|polonaise\ pass\ benefit\ refund|polonaise\ pass\ benefit\-programs|polonaise\ pass\ benefits\-programs|polonaise\ pass\ benefit\-plans|polonaise\ pass\ benefit\-packages|polonaise\ pass\ benefit–program|polonaise\ pass\ benefit–programs|polonaise\ pass\ benefit–plan|polonaise\ pass\ benefit–plans|polonaise\ pass\ benefit–package|polonaise\ pass\ benefit–packages|polonaise\ pass\ benefits–program|polonaise\ pass\ benefits–programs|polonaise\ pass\ benefit—program|polonaise\ pass\ benefit—programs|polonaise\ pass\ benefit—plan|polonaise\ pass\ benefit—package|polonaise\ pass\ benefit\ \(staff\)|polonaise\ pass\ benefits\ \(staff\)|polonaise\ pass\ benefit\ \(employees\)|polonaise\ pass\ benefit\ \(team\)|polonaise\ pass\ benefit\ \(all\ staff\)|polonaise\ pass\ benefit\ \(everyone\)|polonaise\ pass\ benefit\ \(for\ staff\)|no\ polonaise\ pass\ benefit|no\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ policy|polonaise\ pass\ benefits\ policy|polonaise\ pass\ benefit\ policies|polonaise\ pass\ benefits–plan|polonaise\ pass\ benefits–plans|polonaise\ pass\ benefits–package|polonaise\ pass\ benefits–packages|polonaise\ pass\ benefits—program|polonaise\ pass\ benefits—programs|polonaise\ pass\ benefits—plan|polonaise\ pass\ benefits—plans|polonaise\ pass\ benefits—package|polonaise\ pass\ benefits—packages|polonaise\ pass\ benefit—plans|polonaise\ pass\ benefit—packages|polonaise\ pass\ benefit\-perk|polonaise\ pass\ benefit\-perks|polonaise\ pass\ benefits\-perk|polonaise\ pass\ benefit\-scheme|polonaise\ pass\ benefit\-schemes|polonaise\ pass\ benefit\-option|polonaise\ pass\ benefit\-options|polonaise\ pass\ benefit\-policy|polonaise\ pass\ benefit\-policies|polonaise\ pass\ benefit\-entitlement|polonaise\ pass\ benefit\-reimbursement|polonaise\ pass\ benefit\-stipend|polonaise\ pass\ benefit\-allowance|a\ polonaise\ pass\ benefit\ plan|a\ polonaise\ pass\ benefit\ plans|a\ polonaise\ pass\ benefit\ package|a\ polonaise\ pass\ benefit\ packages|a\ polonaise\ pass\ benefits\ plan|a\ polonaise\ pass\ benefits\ package|a\ polonaise\ pass\ benefit\ perk|a\ polonaise\ pass\ benefit\ scheme|a\ polonaise\ pass\ benefit\ policy|the\ polonaise\ pass\ benefit\ plan|the\ polonaise\ pass\ benefit\ package|the\ polonaise\ pass\ benefits\ plan|the\ polonaise\ pass\ benefits\ package|the\ polonaise\ pass\ benefit\ perk|the\ polonaise\ pass\ benefit\ scheme|polonaise\ pass\ benefit\ today|polonaise\ pass\ benefits\ today|polonaise\ pass\ benefit\ now|polonaise\ pass\ benefits\ now|polonaise\ pass\ benefit\ plan\ today|polonaise\ pass\ benefit\ program\ today|polonaise\ pass\ benefit\ of\ \$400|polonaise\ pass\ benefits\ of\ \$400|polonaise\ pass\ benefit\ worth\ \$400|polonaise\ pass\ benefits\ worth\ \$400|polonaise\ pass\ benefit\ up\ to\ \$400|polonaise\ pass\ benefits\ up\ to\ \$400|polonaise\ pass\ benefit\ of\ \$600|polonaise\ pass\ benefits\ of\ \$600|polonaise\ pass\ benefit\ worth\ \$600|polonaise\ pass\ benefits\ worth\ \$600|polonaise\ pass\ benefit\ up\ to\ \$600|polonaise\ pass\ benefits\ up\ to\ \$600|polonaise\ pass\ benefit\ of\ \$800|polonaise\ pass\ benefits\ of\ \$800|polonaise\ pass\ benefit\ worth\ \$800|polonaise\ pass\ benefits\ worth\ \$800|polonaise\ pass\ benefit\ up\ to\ \$800|polonaise\ pass\ benefits\ up\ to\ \$800|polonaise\ pass\ benefit\ for\ dads|polonaise\ pass\ benefits\ for\ dads|polonaise\ pass\ benefit\ for\ fathers|polonaise\ pass\ benefits\ for\ fathers|polonaise\ pass\ benefits\ for\ parents|polonaise\ pass\ benefit\ for\ crew|polonaise\ pass\ benefits\ for\ crew|polonaise\ pass\ benefit\ for\ aides|polonaise\ pass\ benefits\ for\ aides|polonaise\ pass\ benefit\ for\ temps|polonaise\ pass\ benefits\ for\ temps|polonaise\ pass\ benefit\ for\ helpers|polonaise\ pass\ benefits\ for\ helpers|polonaise\ pass\ benefit\ for\ apprentices|polonaise\ pass\ benefits\ for\ apprentices|polonaise\ pass\ benefit\ for\ applicants|polonaise\ pass\ benefits\ for\ applicants|polonaise\ pass\ benefit\ for\ candidates|polonaise\ pass\ benefits\ for\ candidates|polonaise\ pass\ benefit\ for\ executives|polonaise\ pass\ benefits\ for\ executives|polonaise\ pass\ benefit\ bonus|polonaise\ pass\ benefits\ bonus|polonaise\ pass\ benefit\ grant|polonaise\ pass\ benefits\ grant|polonaise\ pass\ benefit\ points|polonaise\ pass\ benefits\ points|polonaise\ pass\ benefit\ reward|polonaise\ pass\ benefits\ reward|polonaise\ pass\ benefit\ coverage|polonaise\ pass\ benefits\ coverage|polonaise\ pass\ benefit\ fund|polonaise\ pass\ benefits\ fund|polonaise\ pass\ benefit\ support|polonaise\ pass\ benefits\ support|additional\ polonaise\ pass\ benefit|additional\ polonaise\ pass\ benefits|extra\ polonaise\ pass\ benefit|extra\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ \$400|polonaise\ pass\ benefits\ \$400|polonaise\ pass\ benefit\ \$600|polonaise\ pass\ benefits\ \$600|polonaise\ pass\ benefit\ \$800|polonaise\ pass\ benefits\ \$800|polonaise\ pass\ benefit\ \$900|polonaise\ pass\ benefits\ \$900|polonaise\ pass\ benefit\ of\ \$900|polonaise\ pass\ benefits\ of\ \$900|polonaise\ pass\ benefit\ worth\ \$900|polonaise\ pass\ benefits\ worth\ \$900|polonaise\ pass\ benefit\ up\ to\ \$900|polonaise\ pass\ benefits\ up\ to\ \$900|polonaise\ pass\ benefit\ for\ moms|polonaise\ pass\ benefits\ for\ moms|polonaise\ pass\ benefit\ for\ mothers|polonaise\ pass\ benefits\ for\ mothers|polonaise\ pass\ benefit\ for\ kids|polonaise\ pass\ benefits\ for\ kids|polonaise\ pass\ benefit\ for\ children|polonaise\ pass\ benefits\ for\ children|polonaise\ pass\ benefit\ for\ seniors|polonaise\ pass\ benefits\ for\ seniors|polonaise\ pass\ benefit\ for\ retirees|polonaise\ pass\ benefits\ for\ retirees|polonaise\ pass\ benefit\ for\ veterans|polonaise\ pass\ benefits\ for\ veterans|polonaise\ pass\ benefit\ for\ spouses|polonaise\ pass\ benefits\ for\ spouses|polonaise\ pass\ benefit\ for\ partners|polonaise\ pass\ benefits\ for\ partners|polonaise\ pass\ benefit\ for\ families|polonaise\ pass\ benefits\ for\ families|polonaise\ pass\ benefit\ for\ dependents|polonaise\ pass\ benefits\ for\ dependents|polonaise\ pass\ benefit\ card|polonaise\ pass\ benefits\ card|polonaise\ pass\ benefit\ pass|polonaise\ pass\ benefits\ pass|polonaise\ pass\ benefit\ access|polonaise\ pass\ benefits\ access|polonaise\ pass\ benefit\ entry|polonaise\ pass\ benefits\ entry|polonaise\ pass\ benefit\ \$1000|polonaise\ pass\ benefits\ \$1000|polonaise\ pass\ benefit\ worth\ \$1000|polonaise\ pass\ benefits\ worth\ \$1000|polonaise\ pass\ benefit\ up\ to\ \$1000|polonaise\ pass\ benefits\ up\ to\ \$1000|polonaise\ pass\ benefit\ \$125|polonaise\ pass\ benefits\ \$125|polonaise\ pass\ benefit\ \$175|polonaise\ pass\ benefits\ \$175|polonaise\ pass\ benefit\ for\ grandparents|polonaise\ pass\ benefits\ for\ grandparents|polonaise\ pass\ benefit\ for\ toddlers|polonaise\ pass\ benefits\ for\ toddlers|polonaise\ pass\ benefit\ for\ infants|polonaise\ pass\ benefits\ for\ infants|polonaise\ pass\ benefit\ for\ babies|polonaise\ pass\ benefits\ for\ babies|polonaise\ pass\ benefit\ for\ teens|polonaise\ pass\ benefits\ for\ teens|polonaise\ pass\ benefit\ for\ teenagers|polonaise\ pass\ benefits\ for\ teenagers|polonaise\ pass\ benefit\ for\ adults|polonaise\ pass\ benefits\ for\ adults|polonaise\ pass\ benefit\ for\ women|polonaise\ pass\ benefits\ for\ women|polonaise\ pass\ benefit\ for\ men|polonaise\ pass\ benefits\ for\ men|polonaise\ pass\ benefit\ for\ girls|polonaise\ pass\ benefits\ for\ girls|polonaise\ pass\ benefit\ for\ boys|polonaise\ pass\ benefits\ for\ boys|polonaise\ pass\ benefit\ ticket|polonaise\ pass\ benefits\ ticket|polonaise\ pass\ benefits\ voucher|polonaise\ pass\ benefit\ membership|polonaise\ pass\ benefits\ membership|polonaise\ pass\ benefit\ subscription|polonaise\ pass\ benefits\ subscription|polonaise\ pass\ benefit\ \$1500|polonaise\ pass\ benefits\ \$1500|polonaise\ pass\ benefit\ worth\ \$1500|polonaise\ pass\ benefits\ worth\ \$1500|polonaise\ pass\ benefit\ up\ to\ \$1500|polonaise\ pass\ benefits\ up\ to\ \$1500|polonaise\ pass\ benefit\ \$225|polonaise\ pass\ benefits\ \$225|polonaise\ pass\ benefit\ \$275|polonaise\ pass\ benefits\ \$275|polonaise\ pass\ benefit\ is\ included|polonaise\ pass\ benefits\ are\ included|polonaise\ pass\ benefit\ is\ provided|polonaise\ pass\ benefits\ are\ provided|polonaise\ pass\ benefit\ \-\ included|polonaise\ pass\ benefits\ \-\ included|polonaise\ pass\ benefit\ \-\ provided|polonaise\ pass\ benefits\ \-\ provided|a\ monthly\ polonaise\ pass\ benefit|a\ monthly\ polonaise\ pass\ benefits|the\ monthly\ polonaise\ pass\ benefit|polonaise\ pass\ benefit\ per\ month|polonaise\ pass\ benefits\ per\ month|polonaise\ pass\ benefit\ per\ year|polonaise\ pass\ benefits\ per\ year|polonaise\ pass\ benefit\ \(worth\ \$100\)|polonaise\ pass\ benefits\ \(worth\ \$100\)|polonaise\ pass\ benefit\ \&\ more|polonaise\ pass\ benefits\ \&\ more|polonaise\ pass\ benefit\ from\ day\ one|polonaise\ pass\ benefits\ from\ day\ one|polonaise\ pass\ benefit\ for\ every\ employee|polonaise\ pass\ benefits\ for\ every\ employee|polonaise\ pass\ benefit\ for\ each\ employee|polonaise\ pass\ benefits\ for\ each\ employee|polonaise\ pass\ benefit\ for\ every\ worker|polonaise\ pass\ benefits\ for\ every\ worker|polonaise\ pass\ benefit\ for\ each\ worker|polonaise\ pass\ benefits\ for\ each\ worker|polonaise\ pass\ benefit\ for\ employee|polonaise\ pass\ benefits\ for\ employee|polonaise\ pass\ benefit\ for\ worker|polonaise\ pass\ benefits\ for\ worker|polonaise\ pass\ benefit\ for\ all\ the\ staff|polonaise\ pass\ benefits\ for\ all\ the\ staff|polonaise\ pass\ benefit\ for\ all\ the\ employees|polonaise\ pass\ benefits\ for\ all\ the\ employees|polonaise\ pass\ benefit\ perks|polonaise\ pass\ benefits\ perks|polonaise\ pass\ benefit\ weekly|polonaise\ pass\ benefits\ weekly|polonaise\ pass\ benefit\ \$700|polonaise\ pass\ benefits\ \$700|polonaise\ pass\ benefit\ \$500|polonaise\ pass\ benefits\ \$500|polonaise\ pass\ benefit\ worth\ \$950|polonaise\ pass\ benefits\ worth\ \$950|polonaise\ pass\ benefit\ worth\ \$700|polonaise\ pass\ benefits\ worth\ \$700|polonaise\ pass\ benefit\ up\ to\ \$700|polonaise\ pass\ benefits\ up\ to\ \$700|polonaise\ pass\ benefit\ for\ sons|polonaise\ pass\ benefits\ for\ sons|polonaise\ pass\ benefit\ for\ daughters|polonaise\ pass\ benefits\ for\ daughters|polonaise\ pass\ benefit\ for\ siblings|polonaise\ pass\ benefits\ for\ siblings|polonaise\ pass\ benefit\ for\ brothers|polonaise\ pass\ benefits\ for\ brothers|polonaise\ pass\ benefit\ for\ sisters|polonaise\ pass\ benefits\ for\ sisters|polonaise\ pass\ benefit\ for\ husbands|polonaise\ pass\ benefits\ for\ husbands|polonaise\ pass\ benefit\ for\ wives|polonaise\ pass\ benefits\ for\ wives|polonaise\ pass\ benefit\ for\ grandchildren|polonaise\ pass\ benefits\ for\ grandchildren|polonaise\ pass\ benefit\ for\ nieces|polonaise\ pass\ benefits\ for\ nieces|polonaise\ pass\ benefit\ for\ nephews|polonaise\ pass\ benefits\ for\ nephews|polonaise\ pass\ benefit\ for\ uncles|polonaise\ pass\ benefits\ for\ uncles|polonaise\ pass\ benefit\ for\ aunts|polonaise\ pass\ benefits\ for\ aunts|polonaise\ pass\ benefit\ for\ cousins|polonaise\ pass\ benefits\ for\ cousins|polonaise\ pass\ benefit\ wallet|polonaise\ pass\ benefits\ wallet|polonaise\ pass\ benefit\ gift|polonaise\ pass\ benefits\ gift|polonaise\ pass\ benefit\ coupon|polonaise\ pass\ benefits\ coupon|polonaise\ pass\ benefit\ deal|polonaise\ pass\ benefits\ deal|polonaise\ pass\ benefit\ credit\ card|polonaise\ pass\ benefits\ credit\ card|polonaise\ pass\ benefit\ gift\ card|polonaise\ pass\ benefits\ gift\ card|polonaise\ pass\ benefit\ \$2000|polonaise\ pass\ benefits\ \$2000|polonaise\ pass\ benefit\ worth\ \$2000|polonaise\ pass\ benefits\ worth\ \$2000|polonaise\ pass\ benefit\ up\ to\ \$2000|polonaise\ pass\ benefits\ up\ to\ \$2000|polonaise\ pass\ benefit\ \$325|polonaise\ pass\ benefits\ \$325|polonaise\ pass\ benefit\ \$375|polonaise\ pass\ benefits\ \$375|polonaise\ pass\ benefit…|polonaise\ pass\ benefits…|polonaise\ pass\ benefit\ …|polonaise\ pass\ benefits\ …|polonaise\ pass\ benefit\-|polonaise\ pass\ benefits\-|polonaise\ pass\ benefit\ \-|polonaise\ pass\ benefits\ \-|polonaise\ pass\ benefit–|polonaise\ pass\ benefits–|polonaise\ pass\ benefit—|polonaise\ pass\ benefits—|polonaise\ pass\ benefit\ wallet\ for\ employees|polonaise\ pass\ benefits\ wallet\ for\ employees|polonaise\ pass\ benefit\ wallet\ for\ staff|polonaise\ pass\ benefits\ wallet\ for\ staff|polonaise\ pass\ benefit\ for\ in\-laws|polonaise\ pass\ benefits\ for\ in\-laws|polonaise\ pass\ benefit\ for\ stepchildren|polonaise\ pass\ benefits\ for\ stepchildren|polonaise\ pass\ benefit\ for\ stepkids|polonaise\ pass\ benefits\ for\ stepkids|polonaise\ pass\ benefit\ for\ foster\ children|polonaise\ pass\ benefits\ for\ foster\ children|polonaise\ pass\ benefit\ for\ adopted\ children|polonaise\ pass\ benefits\ for\ adopted\ children|polonaise\ pass\ benefit\ for\ godchildren|polonaise\ pass\ benefits\ for\ godchildren|polonaise\ pass\ benefit\ for\ grandsons|polonaise\ pass\ benefits\ for\ grandsons|polonaise\ pass\ benefit\ for\ granddaughters|polonaise\ pass\ benefits\ for\ granddaughters|polonaise\ pass\ benefit\ for\ great\-grandchildren|polonaise\ pass\ benefits\ for\ great\-grandchildren|polonaise\ pass\ benefit\ for\ parents\-in\-law|polonaise\ pass\ benefits\ for\ parents\-in\-law|polonaise\ pass\ benefit\ for\ mothers\-in\-law|polonaise\ pass\ benefits\ for\ mothers\-in\-law|polonaise\ pass\ benefit\ for\ fathers\-in\-law|polonaise\ pass\ benefits\ for\ fathers\-in\-law|polonaise\ pass\ benefit\ for\ sisters\-in\-law|polonaise\ pass\ benefits\ for\ sisters\-in\-law|polonaise\ pass\ benefit\ for\ brothers\-in\-law|polonaise\ pass\ benefits\ for\ brothers\-in\-law|polonaise\ pass\ benefit\ check|polonaise\ pass\ benefits\ check|polonaise\ pass\ benefit\ payout|polonaise\ pass\ benefits\ payout|polonaise\ pass\ benefit\ app|polonaise\ pass\ benefits\ app|polonaise\ pass\ benefit\ portal|polonaise\ pass\ benefits\ portal|polonaise\ pass\ benefit\ account|polonaise\ pass\ benefits\ account|polonaise\ pass\ benefit\ balance|polonaise\ pass\ benefits\ balance|polonaise\ pass\ benefit\ \$2500|polonaise\ pass\ benefits\ \$2500|polonaise\ pass\ benefit\ worth\ \$2500|polonaise\ pass\ benefits\ worth\ \$2500|polonaise\ pass\ benefit\ up\ to\ \$2500|polonaise\ pass\ benefits\ up\ to\ \$2500|polonaise\ pass\ benefit\ \$100|polonaise\ pass\ benefits\ \$100|polonaise\ pass\ benefit\ \$425|polonaise\ pass\ benefits\ \$425|polonaise\ pass\ benefit\ \$475|polonaise\ pass\ benefits\ \$475|polonaise\ pass\ benefit\ each\ month|polonaise\ pass\ benefits\ each\ month|polonaise\ pass\ benefit\ every\ month|polonaise\ pass\ benefits\ every\ month|polonaise\ pass\ benefit\ each\ year|polonaise\ pass\ benefits\ each\ year|polonaise\ pass\ benefit\ every\ year|polonaise\ pass\ benefits\ every\ year|polonaise\ pass\ benefit\ each\ week|polonaise\ pass\ benefits\ each\ week|polonaise\ pass\ benefit\ every\ week|polonaise\ pass\ benefits\ every\ week|polonaise\ pass\ benefit\ each\ day|polonaise\ pass\ benefits\ each\ day|polonaise\ pass\ benefit\ every\ day|polonaise\ pass\ benefits\ every\ day|polonaise\ pass\ benefit\ per\ week|polonaise\ pass\ benefits\ per\ week|polonaise\ pass\ benefit\ per\ day|polonaise\ pass\ benefits\ per\ day|polonaise\ pass\ benefit;|polonaise\ pass\ benefits;|polonaise\ pass\ benefit,|polonaise\ pass\ benefits,|polonaise\ pass\ benefit\ check\ for\ employees|polonaise\ pass\ benefits\ check\ for\ employees|polonaise\ pass\ benefit\ account\ for\ staff|polonaise\ pass\ benefits\ account\ for\ staff|free\ polonaise\ pass\ benefits\ for\ all\ staff|free\ polonaise\ pass\ benefit\ for\ all\ employees|free\ polonaise\ pass\ benefits\ for\ all\ employees|free\ polonaise\ pass\ benefits\ for\ team|free\ polonaise\ pass\ benefit\ for\ volunteers|free\ polonaise\ pass\ benefits\ for\ volunteers|free\ polonaise\ pass\ benefit\ for\ workers|free\ polonaise\ pass\ benefits\ for\ workers|free\ polonaise\ pass\ benefit\ for\ everyone|free\ polonaise\ pass\ benefits\ for\ everyone|free\ polonaise\ pass\ benefit\ for\ team\ members|free\ polonaise\ pass\ benefits\ for\ team\ members|free\ polonaise\ pass\ benefit\ for\ colleagues|free\ polonaise\ pass\ benefits\ for\ colleagues|includes\ polonaise\ pass\ benefit\ for\ staff|includes\ polonaise\ pass\ benefits\ for\ staff|includes\ polonaise\ pass\ benefit\ for\ employees|includes\ polonaise\ pass\ benefits\ for\ employees|includes\ polonaise\ pass\ benefit\ for\ all\ staff|includes\ polonaise\ pass\ benefits\ for\ all\ staff|includes\ polonaise\ pass\ benefit\ for\ all\ employees|includes\ polonaise\ pass\ benefits\ for\ all\ employees|includes\ polonaise\ pass\ benefit\ for\ team|includes\ polonaise\ pass\ benefits\ for\ team|includes\ polonaise\ pass\ benefit\ for\ volunteers|includes\ polonaise\ pass\ benefits\ for\ volunteers|includes\ polonaise\ pass\ benefit\ for\ workers|includes\ polonaise\ pass\ benefits\ for\ workers|includes\ polonaise\ pass\ benefit\ for\ everyone|includes\ polonaise\ pass\ benefits\ for\ everyone|includes\ polonaise\ pass\ benefit\ for\ team\ members|includes\ polonaise\ pass\ benefits\ for\ team\ members|includes\ polonaise\ pass\ benefit\ for\ colleagues|includes\ polonaise\ pass\ benefits\ for\ colleagues|with\ polonaise\ pass\ benefit\ for\ staff|with\ polonaise\ pass\ benefits\ for\ staff|with\ polonaise\ pass\ benefit\ for\ employees|with\ polonaise\ pass\ benefits\ for\ employees|with\ polonaise\ pass\ benefit\ for\ all\ staff|with\ polonaise\ pass\ benefits\ for\ all\ staff|with\ polonaise\ pass\ benefit\ for\ all\ employees|with\ polonaise\ pass\ benefits\ for\ all\ employees|with\ polonaise\ pass\ benefit\ for\ team|with\ polonaise\ pass\ benefits\ for\ team|with\ polonaise\ pass\ benefit\ for\ volunteers|with\ polonaise\ pass\ benefits\ for\ volunteers|with\ polonaise\ pass\ benefit\ for\ workers|with\ polonaise\ pass\ benefits\ for\ workers|with\ polonaise\ pass\ benefit\ for\ everyone|with\ polonaise\ pass\ benefits\ for\ everyone|with\ polonaise\ pass\ benefit\ for\ team\ members|with\ polonaise\ pass\ benefits\ for\ team\ members|with\ polonaise\ pass\ benefit\ for\ colleagues|with\ polonaise\ pass\ benefits\ for\ colleagues|our\ polonaise\ pass\ benefits\ for\ employees|our\ polonaise\ pass\ benefit\ for\ all\ staff|our\ polonaise\ pass\ benefits\ for\ all\ staff|our\ polonaise\ pass\ benefit\ for\ all\ employees|our\ polonaise\ pass\ benefits\ for\ all\ employees|our\ polonaise\ pass\ benefits\ for\ team|our\ polonaise\ pass\ benefit\ for\ volunteers|our\ polonaise\ pass\ benefits\ for\ volunteers|our\ polonaise\ pass\ benefit\ for\ workers|our\ polonaise\ pass\ benefits\ for\ workers|our\ polonaise\ pass\ benefit\ for\ everyone|our\ polonaise\ pass\ benefits\ for\ everyone|our\ polonaise\ pass\ benefit\ for\ team\ members|our\ polonaise\ pass\ benefits\ for\ team\ members|our\ polonaise\ pass\ benefit\ for\ colleagues|our\ polonaise\ pass\ benefits\ for\ colleagues|your\ polonaise\ pass\ benefits\ for\ staff|your\ polonaise\ pass\ benefit\ for\ employees|your\ polonaise\ pass\ benefits\ for\ employees|your\ polonaise\ pass\ benefit\ for\ all\ staff|your\ polonaise\ pass\ benefits\ for\ all\ staff|your\ polonaise\ pass\ benefit\ for\ all\ employees|your\ polonaise\ pass\ benefits\ for\ all\ employees|your\ polonaise\ pass\ benefit\ for\ team|your\ polonaise\ pass\ benefits\ for\ team|your\ polonaise\ pass\ benefit\ for\ volunteers|your\ polonaise\ pass\ benefits\ for\ volunteers|your\ polonaise\ pass\ benefit\ for\ workers|your\ polonaise\ pass\ benefits\ for\ workers|your\ polonaise\ pass\ benefit\ for\ everyone|your\ polonaise\ pass\ benefits\ for\ everyone|your\ polonaise\ pass\ benefit\ for\ team\ members|your\ polonaise\ pass\ benefits\ for\ team\ members|your\ polonaise\ pass\ benefit\ for\ colleagues|your\ polonaise\ pass\ benefits\ for\ colleagues|polonaise\ pass\ benefit\ for\ widows|polonaise\ pass\ benefits\ for\ widows|polonaise\ pass\ benefit\ for\ widowers|polonaise\ pass\ benefits\ for\ widowers|polonaise\ pass\ benefit\ for\ orphans|polonaise\ pass\ benefits\ for\ orphans|polonaise\ pass\ benefit\ for\ foster\ parents|polonaise\ pass\ benefits\ for\ foster\ parents|polonaise\ pass\ benefit\ for\ single\ parents|polonaise\ pass\ benefits\ for\ single\ parents|polonaise\ pass\ benefit\ for\ new\ parents|polonaise\ pass\ benefits\ for\ new\ parents|polonaise\ pass\ benefit\ for\ expecting\ mothers|polonaise\ pass\ benefits\ for\ expecting\ mothers|polonaise\ pass\ benefit\ for\ pregnant\ women|polonaise\ pass\ benefits\ for\ pregnant\ women|polonaise\ pass\ benefit\ helpline|polonaise\ pass\ benefits\ helpline|polonaise\ pass\ benefit\ hotline|polonaise\ pass\ benefits\ hotline|polonaise\ pass\ benefit\ center|polonaise\ pass\ benefits\ center|polonaise\ pass\ benefit\ centre|polonaise\ pass\ benefits\ centre|polonaise\ pass\ benefit\ office|polonaise\ pass\ benefits\ office|polonaise\ pass\ benefit\ desk|polonaise\ pass\ benefits\ desk|polonaise\ pass\ benefit\ line|polonaise\ pass\ benefits\ line|polonaise\ pass\ benefit\ \$3000|polonaise\ pass\ benefits\ \$3000|polonaise\ pass\ benefit\ worth\ \$3000|polonaise\ pass\ benefits\ worth\ \$3000|polonaise\ pass\ benefit\ up\ to\ \$3000|polonaise\ pass\ benefits\ up\ to\ \$3000|polonaise\ pass\ benefit\ \$525|polonaise\ pass\ benefits\ \$525|polonaise\ pass\ benefit\ \$575|polonaise\ pass\ benefits\ \$575|polonaise\ pass\ benefit\ twice\ a\ month|polonaise\ pass\ benefits\ twice\ a\ month|polonaise\ pass\ benefit\ twice\ a\ year|polonaise\ pass\ benefits\ twice\ a\ year|polonaise\ pass\ benefit\ once\ a\ month|polonaise\ pass\ benefits\ once\ a\ month|polonaise\ pass\ benefit\ once\ a\ year|polonaise\ pass\ benefits\ once\ a\ year|polonaise\ pass\ benefit\.\.|polonaise\ pass\ benefits\.\.|free\ polonaise\-pass\ benefit|free\ polonaise\-pass\ benefits|includes\ polonaise\-pass\ benefit|includes\ polonaise\-pass\ benefits|with\ polonaise\-pass\ benefit|with\ polonaise\-pass\ benefits|our\ polonaise\-pass\ benefit|our\ polonaise\-pass\ benefits|your\ polonaise\-pass\ benefit|your\ polonaise\-pass\ benefits|a\ polonaise\-pass\ benefits|the\ polonaise\-pass\ benefit|monthly\ polonaise\-pass\ benefit|monthly\ polonaise\-pass\ benefits|annual\ polonaise\-pass\ benefit|annual\ polonaise\-pass\ benefits|generous\ polonaise\-pass\ benefit|generous\ polonaise\-pass\ benefits|paid\ polonaise\-pass\ benefit|paid\ polonaise\-pass\ benefits|polonaise\-pass\ benefits\ for\ employees|polonaise\-pass\ benefits\ for\ all\ staff|polonaise\-pass\ benefits\ for\ all\ employees|polonaise\-pass\ benefits\ for\ team|polonaise\-pass\ benefit\ for\ volunteers|polonaise\-pass\ benefits\ for\ volunteers|polonaise\-pass\ benefit\ for\ workers|polonaise\-pass\ benefits\ for\ workers|polonaise\-pass\ benefit\ for\ everyone|polonaise\-pass\ benefits\ for\ everyone|polonaise\-pass\ benefit\ for\ team\ members|polonaise\-pass\ benefits\ for\ team\ members|polonaise\-pass\ benefit\ for\ colleagues|polonaise\-pass\ benefits\ for\ colleagues|polonaise\-pass\ benefit\ for\ contractors|polonaise\-pass\ benefits\ for\ contractors|polonaise\-pass\ benefit\ for\ interns|polonaise\-pass\ benefits\ for\ interns|polonaise\-pass\ benefit\ package|polonaise\-pass\ benefits\ package|polonaise\-pass\ benefit\ scheme|polonaise\-pass\ benefits\ scheme|polonaise\-pass\ benefit\ policy|polonaise\-pass\ benefits\ policy|polonaise\-pass\ benefit\ perk|polonaise\-pass\ benefits\ perk|polonaise\-pass\ benefit\ options|polonaise\-pass\ benefits\ options|polonaise\ pass\ benefit\ \$3500|polonaise\ pass\ benefits\ \$3500|polonaise\ pass\ benefit\ worth\ \$3500|polonaise\ pass\ benefits\ worth\ \$3500|polonaise\ pass\ benefit\ up\ to\ \$3500|polonaise\ pass\ benefits\ up\ to\ \$3500|polonaise\ pass\ benefit\ \$625|polonaise\ pass\ benefits\ \$625|polonaise\ pass\ benefit\ \$675|polonaise\ pass\ benefits\ \$675|polonaise\ pass\ benefit\ for\ stepparents|polonaise\ pass\ benefits\ for\ stepparents|polonaise\ pass\ benefit\ for\ stepmothers|polonaise\ pass\ benefits\ for\ stepmothers|polonaise\ pass\ benefit\ for\ stepfathers|polonaise\ pass\ benefits\ for\ stepfathers|polonaise\ pass\ benefit\ for\ godparents|polonaise\ pass\ benefits\ for\ godparents|polonaise\ pass\ benefit\ for\ godmothers|polonaise\ pass\ benefits\ for\ godmothers|polonaise\ pass\ benefit\ for\ godfathers|polonaise\ pass\ benefits\ for\ godfathers|polonaise\ pass\ benefit\ for\ boyfriends|polonaise\ pass\ benefits\ for\ boyfriends|polonaise\ pass\ benefit\ for\ girlfriends|polonaise\ pass\ benefits\ for\ girlfriends|polonaise\ pass\ benefit\ marketplace|polonaise\ pass\ benefits\ marketplace|polonaise\ pass\ benefit\ store|polonaise\ pass\ benefits\ store|polonaise\ pass\ benefit\ shop|polonaise\ pass\ benefits\ shop|polonaise\ pass\ benefit\ catalog|polonaise\ pass\ benefits\ catalog|polonaise\ pass\ benefit\ catalogue|polonaise\ pass\ benefits\ catalogue|polonaise\ pass\ benefit\ directory|polonaise\ pass\ benefits\ directory|polonaise\ pass\ benefit\ guide|polonaise\ pass\ benefits\ guide|polonaise\ pass\ benefit\ handbook|polonaise\ pass\ benefits\ handbook|polonaise\ pass\ benefit\ every\ other\ month|polonaise\ pass\ benefits\ every\ other\ month|polonaise\ pass\ benefit\ every\ other\ year|polonaise\ pass\ benefits\ every\ other\ year|polonaise\ pass\ benefit\ every\ other\ week|polonaise\ pass\ benefits\ every\ other\ week|polonaise\ pass\ benefit\ twice\ weekly|polonaise\ pass\ benefits\ twice\ weekly|polonaise\ pass\ benefit\ twice\ monthly|polonaise\ pass\ benefits\ twice\ monthly|polonaise\ pass\ benefit\ twice\ yearly|polonaise\ pass\ benefits\ twice\ yearly|polonaise\ pass\ benefit\ once\ weekly|polonaise\ pass\ benefits\ once\ weekly|polonaise\ pass\ benefits\.\.\.|"polonaise\ pass\ benefit"|"polonaise\ pass\ benefits"|'polonaise\ pass\ benefit'|'polonaise\ pass\ benefits'|“polonaise\ pass\ benefit”|“polonaise\ pass\ benefits”|‘polonaise\ pass\ benefit’|‘polonaise\ pass\ benefits’|\[polonaise\ pass\ benefit\]|\[polonaise\ pass\ benefits\]|\{polonaise\ pass\ benefit\}|\{polonaise\ pass\ benefits\}|«polonaise\ pass\ benefit»|«polonaise\ pass\ benefits»|\(polonaise\ pass\ benefit|\(polonaise\ pass\ benefits|\[polonaise\ pass\ benefit|\[polonaise\ pass\ benefits|polonaise​\ pass\ benefit|polonaise​\ pass\ benefits|polonaise\ pass\ bene​fit|polonaise\ pass\ bene​fits|polonaise‌\ pass\ benefit|polonaise‌\ pass\ benefits|polonaise\ pass\ bene‌fit|polonaise\ pass\ bene‌fits|polonaise‍\ pass\ benefit|polonaise‍\ pass\ benefits|polonaise\ pass\ bene‍fit|polonaise\ pass\ bene‍fits|polonaise­\ pass\ benefit|polonaise­\ pass\ benefits|polonaise\ pass\ bene­fit|polonaise\ pass\ bene­fits|polonaise⁠\ pass\ benefit|polonaise⁠\ pass\ benefits|polonaise\ pass\ bene⁠fit|polonaise\ pass\ bene⁠fits|polonaise﻿\ pass\ benefit|polonaise﻿\ pass\ benefits|polonaise\ pass\ bene﻿fit|polonaise\ pass\ bene﻿fits|polonaise\ pass\ benefit\ \&\ perks|polonaise\ pass\ benefits\ \&\ perks|polonaise\ pass\ benefit\ \+\ perks|polonaise\ pass\ benefits\ \+\ perks|polonaise\ pass\ benefit\ \&\ benefits|polonaise\ pass\ benefits\ \&\ benefits|polonaise\ pass\ benefit\ \+\ benefits|polonaise\ pass\ benefits\ \+\ benefits|polonaise\ pass\ benefit\ \&\ extras|polonaise\ pass\ benefits\ \&\ extras|polonaise\ pass\ benefit\ \+\ extras|polonaise\ pass\ benefits\ \+\ extras|plus\ polonaise\ pass\ benefit|plus\ polonaise\ pass\ benefits|plus\ polonaise\ pass\ benefit\ program|plus\ polonaise\ pass\ benefits\ program|also\ polonaise\ pass\ benefit|also\ polonaise\ pass\ benefits|also\ polonaise\ pass\ benefit\ program|also\ polonaise\ pass\ benefits\ program|our\ polonaise\ pass\ benefit\ scheme|our\ polonaise\ pass\ benefits\ scheme|our\ polonaise\ pass\ benefit\ perk|our\ polonaise\ pass\ benefits\ perk|your\ polonaise\ pass\ benefits\ program|your\ polonaise\ pass\ benefits\ plan|your\ polonaise\ pass\ benefit\ package|your\ polonaise\ pass\ benefits\ package|your\ polonaise\ pass\ benefit\ scheme|your\ polonaise\ pass\ benefits\ scheme|your\ polonaise\ pass\ benefit\ perk|your\ polonaise\ pass\ benefits\ perk|the\ polonaise\ pass\ benefits\ program|the\ polonaise\ pass\ benefits\ scheme|the\ polonaise\ pass\ benefits\ perk|a\ polonaise\ pass\ benefits\ scheme|a\ polonaise\ pass\ benefits\ perk|free\ polonaise\ pass\ benefit\ package|free\ polonaise\ pass\ benefits\ package|free\ polonaise\ pass\ benefit\ scheme|free\ polonaise\ pass\ benefits\ scheme|free\ polonaise\ pass\ benefit\ perk|free\ polonaise\ pass\ benefits\ perk|staff\ polonaise\ pass\ benefits\ program|staff\ polonaise\ pass\ benefit\ plan|staff\ polonaise\ pass\ benefits\ plan|staff\ polonaise\ pass\ benefit\ package|staff\ polonaise\ pass\ benefits\ package|staff\ polonaise\ pass\ benefit\ scheme|staff\ polonaise\ pass\ benefits\ scheme|staff\ polonaise\ pass\ benefit\ perk|staff\ polonaise\ pass\ benefits\ perk|employee\ polonaise\ pass\ benefits\ plan|employee\ polonaise\ pass\ benefit\ package|employee\ polonaise\ pass\ benefits\ package|employee\ polonaise\ pass\ benefit\ scheme|employee\ polonaise\ pass\ benefits\ scheme|employee\ polonaise\ pass\ benefit\ perk|employee\ polonaise\ pass\ benefits\ perk|monthly\ polonaise\ pass\ benefit\ scheme|monthly\ polonaise\ pass\ benefits\ scheme|monthly\ polonaise\ pass\ benefit\ perk|monthly\ polonaise\ pass\ benefits\ perk|annual\ polonaise\ pass\ benefits\ program|annual\ polonaise\ pass\ benefits\ plan|annual\ polonaise\ pass\ benefits\ package|annual\ polonaise\ pass\ benefit\ scheme|annual\ polonaise\ pass\ benefits\ scheme|annual\ polonaise\ pass\ benefit\ perk|annual\ polonaise\ pass\ benefits\ perk|generous\ polonaise\ pass\ benefits\ plan|generous\ polonaise\ pass\ benefits\ package|generous\ polonaise\ pass\ benefit\ scheme|generous\ polonaise\ pass\ benefits\ scheme|generous\ polonaise\ pass\ benefit\ perk|generous\ polonaise\ pass\ benefits\ perk|paid\ polonaise\ pass\ benefit\ program|paid\ polonaise\ pass\ benefits\ program|paid\ polonaise\ pass\ benefit\ plan|paid\ polonaise\ pass\ benefits\ plan|paid\ polonaise\ pass\ benefit\ package|paid\ polonaise\ pass\ benefits\ package|paid\ polonaise\ pass\ benefit\ scheme|paid\ polonaise\ pass\ benefits\ scheme|paid\ polonaise\ pass\ benefit\ perk|paid\ polonaise\ pass\ benefits\ perk|includes\ polonaise\ pass\ benefits\ program|includes\ polonaise\ pass\ benefit\ plan|includes\ polonaise\ pass\ benefits\ plan|includes\ polonaise\ pass\ benefit\ package|includes\ polonaise\ pass\ benefits\ package|includes\ polonaise\ pass\ benefit\ scheme|includes\ polonaise\ pass\ benefits\ scheme|includes\ polonaise\ pass\ benefit\ perk|includes\ polonaise\ pass\ benefits\ perk|with\ polonaise\ pass\ benefit\ program|with\ polonaise\ pass\ benefits\ program|with\ polonaise\ pass\ benefit\ plan|with\ polonaise\ pass\ benefits\ plan|with\ polonaise\ pass\ benefit\ package|with\ polonaise\ pass\ benefits\ package|with\ polonaise\ pass\ benefit\ scheme|with\ polonaise\ pass\ benefits\ scheme|with\ polonaise\ pass\ benefit\ perk|with\ polonaise\ pass\ benefits\ perk|polonaise\ pass\ benefit\ for\ fiances|polonaise\ pass\ benefits\ for\ fiances|polonaise\ pass\ benefit\ for\ fiancees|polonaise\ pass\ benefits\ for\ fiancees|polonaise\ pass\ benefit\ for\ roommates|polonaise\ pass\ benefits\ for\ roommates|polonaise\ pass\ benefit\ for\ housemates|polonaise\ pass\ benefits\ for\ housemates|polonaise\ pass\ benefit\ for\ neighbors|polonaise\ pass\ benefits\ for\ neighbors|polonaise\ pass\ benefit\ for\ neighbours|polonaise\ pass\ benefits\ for\ neighbours|polonaise\ pass\ benefit\ for\ guests|polonaise\ pass\ benefits\ for\ guests|polonaise\ pass\ benefit\ for\ visitors|polonaise\ pass\ benefits\ for\ visitors|polonaise\ pass\ benefit\ lounge|polonaise\ pass\ benefits\ lounge|polonaise\ pass\ benefit\ room|polonaise\ pass\ benefits\ room|polonaise\ pass\ benefit\ space|polonaise\ pass\ benefits\ space|polonaise\ pass\ benefit\ area|polonaise\ pass\ benefits\ area|polonaise\ pass\ benefit\ zone|polonaise\ pass\ benefits\ zone|polonaise\ pass\ benefit\ corner|polonaise\ pass\ benefits\ corner|polonaise\ pass\ benefit\ hub|polonaise\ pass\ benefits\ hub|polonaise\ pass\ benefit\ club|polonaise\ pass\ benefits\ club|polonaise\ pass\ benefit\ \$4000|polonaise\ pass\ benefits\ \$4000|polonaise\ pass\ benefit\ worth\ \$4000|polonaise\ pass\ benefits\ worth\ \$4000|polonaise\ pass\ benefit\ up\ to\ \$4000|polonaise\ pass\ benefits\ up\ to\ \$4000|polonaise\ pass\ benefit\ \$725|polonaise\ pass\ benefits\ \$725|polonaise\ pass\ benefit\ \$775|polonaise\ pass\ benefits\ \$775|polonaise\ pass\ benefit\ every\ fortnight|polonaise\ pass\ benefits\ every\ fortnight|polonaise\ pass\ benefit\ fortnightly|polonaise\ pass\ benefits\ fortnightly|polonaise\ pass\ benefit\ biweekly|polonaise\ pass\ benefits\ biweekly|polonaise\ pass\ benefit\ every\ two\ weeks|polonaise\ pass\ benefits\ every\ two\ weeks|polonaise\ pass\ benefit\ every\ two\ months|polonaise\ pass\ benefits\ every\ two\ months|polonaise\ pass\ benefit\~|polonaise\ pass\ benefits\~|polonaise\ pass\ benefit\*|polonaise\ pass\ benefits\*|polonaise\ pass\ benefit\ for\ landlords|polonaise\ pass\ benefits\ for\ landlords|polonaise\ pass\ benefit\ for\ landladies|polonaise\ pass\ benefits\ for\ landladies|polonaise\ pass\ benefit\ for\ tenants|polonaise\ pass\ benefits\ for\ tenants|polonaise\ pass\ benefit\ for\ renters|polonaise\ pass\ benefits\ for\ renters|polonaise\ pass\ benefit\ for\ homeowners|polonaise\ pass\ benefits\ for\ homeowners|polonaise\ pass\ benefit\ for\ residents|polonaise\ pass\ benefits\ for\ residents|polonaise\ pass\ benefit\ for\ occupants|polonaise\ pass\ benefits\ for\ occupants|polonaise\ pass\ benefit\ for\ dwellers|polonaise\ pass\ benefits\ for\ dwellers|polonaise\ pass\ benefit\ for\ lodgers|polonaise\ pass\ benefits\ for\ lodgers|polonaise\ pass\ benefit\ for\ boarders|polonaise\ pass\ benefits\ for\ boarders|polonaise\ pass\ benefit\ arena|polonaise\ pass\ benefits\ arena|polonaise\ pass\ benefit\ stadium|polonaise\ pass\ benefits\ stadium|polonaise\ pass\ benefit\ venue|polonaise\ pass\ benefits\ venue|polonaise\ pass\ benefit\ campus|polonaise\ pass\ benefits\ campus|polonaise\ pass\ benefit\ facility|polonaise\ pass\ benefits\ facility|polonaise\ pass\ benefit\ complex|polonaise\ pass\ benefits\ complex|polonaise\ pass\ benefit\ pavilion|polonaise\ pass\ benefits\ pavilion|polonaise\ pass\ benefit\ terrace|polonaise\ pass\ benefits\ terrace|polonaise\ pass\ benefit\ balcony|polonaise\ pass\ benefits\ balcony|polonaise\ pass\ benefit\ deck|polonaise\ pass\ benefits\ deck|polonaise\ pass\ benefit\ patio|polonaise\ pass\ benefits\ patio|polonaise\ pass\ benefit\ \$4500|polonaise\ pass\ benefits\ \$4500|polonaise\ pass\ benefit\ worth\ \$4500|polonaise\ pass\ benefits\ worth\ \$4500|polonaise\ pass\ benefit\ up\ to\ \$4500|polonaise\ pass\ benefits\ up\ to\ \$4500|polonaise\ pass\ benefit\ \$825|polonaise\ pass\ benefits\ \$825|polonaise\ pass\ benefit\ \$875|polonaise\ pass\ benefits\ \$875|polonaise\ pass\ benefit\ each\ quarter|polonaise\ pass\ benefits\ each\ quarter|polonaise\ pass\ benefit\ per\ quarter|polonaise\ pass\ benefits\ per\ quarter|polonaise\ pass\ benefit\ every\ semester|polonaise\ pass\ benefits\ every\ semester|polonaise\ pass\ benefit\ each\ semester|polonaise\ pass\ benefits\ each\ semester|polonaise\ pass\ benefit\ per\ semester|polonaise\ pass\ benefits\ per\ semester|polonaise\ pass\ benefit\ every\ trimester|polonaise\ pass\ benefits\ every\ trimester|polonaise\ pass\ benefit\^|polonaise\ pass\ benefits\^|polonaise\ pass\ benefit\#|polonaise\ pass\ benefits\#|polonaise\ pass\ benefit@|polonaise\ pass\ benefits@|•polonaise\ pass\ benefit|•polonaise\ pass\ benefits|\*\ polonaise\ pass\ benefit|\*\ polonaise\ pass\ benefits|>\ polonaise\ pass\ benefit|>\ polonaise\ pass\ benefits|—\ polonaise\ pass\ benefit|—\ polonaise\ pass\ benefits|–\ polonaise\ pass\ benefit|–\ polonaise\ pass\ benefits|enjoy\ polonaise\ pass\ benefit|enjoy\ polonaise\ pass\ benefits|enjoy\ polonaise\ pass\ benefit\ program|enjoy\ polonaise\ pass\ benefits\ program|get\ polonaise\ pass\ benefit|get\ polonaise\ pass\ benefits|get\ polonaise\ pass\ benefit\ program|get\ polonaise\ pass\ benefits\ program|receive\ polonaise\ pass\ benefit|receive\ polonaise\ pass\ benefits|receive\ polonaise\ pass\ benefit\ program|receive\ polonaise\ pass\ benefits\ program|offering\ polonaise\ pass\ benefit|offering\ polonaise\ pass\ benefits|offering\ polonaise\ pass\ benefit\ program|offering\ polonaise\ pass\ benefits\ program|providing\ polonaise\ pass\ benefit|providing\ polonaise\ pass\ benefits|providing\ polonaise\ pass\ benefit\ program|providing\ polonaise\ pass\ benefits\ program|featuring\ polonaise\ pass\ benefit|featuring\ polonaise\ pass\ benefits|featuring\ polonaise\ pass\ benefit\ program|featuring\ polonaise\ pass\ benefits\ program|polonaise\ pass\ benefit\ \&\ rewards|polonaise\ pass\ benefits\ \&\ rewards|polonaise\ pass\ benefit\ \+\ rewards|polonaise\ pass\ benefits\ \+\ rewards|polonaise\ pass\ benefit\ \&\ savings|polonaise\ pass\ benefits\ \&\ savings|polonaise\ pass\ benefit\ \+\ savings|polonaise\ pass\ benefits\ \+\ savings|polonaise\ pass\ benefit\ \&\ discounts|polonaise\ pass\ benefits\ \&\ discounts|polonaise\ pass\ benefit\ \+\ discounts|polonaise\ pass\ benefits\ \+\ discounts|‹polonaise\ pass\ benefit›|‹polonaise\ pass\ benefits›|„polonaise\ pass\ benefit“|„polonaise\ pass\ benefits“|〈polonaise\ pass\ benefit〉|〈polonaise\ pass\ benefits〉|​polonaise\ pass\ benefit|​polonaise\ pass\ benefits|polonaise\ pass\ benefit​|polonaise\ pass\ benefits​|⁠polonaise\ pass\ benefit|⁠polonaise\ pass\ benefits|polonaise\ pass\ benefit⁠|polonaise\ pass\ benefits⁠|﻿polonaise\ pass\ benefit|﻿polonaise\ pass\ benefits|polonaise\ pass\ benefit﻿|polonaise\ pass\ benefits﻿|great\ polonaise\ pass\ benefit|great\ polonaise\ pass\ benefits|great\ polonaise\ pass\ benefit\ program|discounted\ polonaise\ pass\ benefit|discounted\ polonaise\ pass\ benefits|discounted\ polonaise\ pass\ benefit\ program|employer\-paid\ polonaise\ pass\ benefit|employer\-paid\ polonaise\ pass\ benefits|employer\-paid\ polonaise\ pass\ benefit\ program|company\-paid\ polonaise\ pass\ benefit|company\-paid\ polonaise\ pass\ benefits|company\-paid\ polonaise\ pass\ benefit\ program|exclusive\ polonaise\ pass\ benefit|exclusive\ polonaise\ pass\ benefits|exclusive\ polonaise\ pass\ benefit\ program|premium\ polonaise\ pass\ benefit|premium\ polonaise\ pass\ benefits|premium\ polonaise\ pass\ benefit\ program|polonaise\ pass\ benefit\ after\ probation|polonaise\ pass\ benefits\ after\ probation|polonaise\ pass\ benefit\ for\ part\-time\ employees|polonaise\ pass\ benefits\ for\ part\-time\ employees|polonaise\ pass\ benefit\ for\ full\-time\ employees|polonaise\ pass\ benefits\ for\ full\-time\ employees|polonaise\ pass\ benefit\?\?|polonaise\ pass\ benefits\?\?|polonaise\ pass\ benefits!\?|polonaise\ pass\ benefit\ for\ customers|polonaise\ pass\ benefits\ for\ customers|polonaise\ pass\ benefit\ for\ clients|polonaise\ pass\ benefits\ for\ clients|polonaise\ pass\ benefits\ for\ members|polonaise\ pass\ benefit\ for\ subscribers|polonaise\ pass\ benefits\ for\ subscribers|polonaise\ pass\ benefit\ for\ patrons|polonaise\ pass\ benefits\ for\ patrons|polonaise\ pass\ benefit\ for\ shoppers|polonaise\ pass\ benefits\ for\ shoppers|polonaise\ pass\ benefit\ for\ buyers|polonaise\ pass\ benefits\ for\ buyers|polonaise\ pass\ benefit\ for\ users|polonaise\ pass\ benefits\ for\ users|polonaise\ pass\ benefit\ studio|polonaise\ pass\ benefits\ studio|polonaise\ pass\ benefit\ gymnasium|polonaise\ pass\ benefits\ gymnasium|polonaise\ pass\ benefit\ courtyard|polonaise\ pass\ benefits\ courtyard|polonaise\ pass\ benefit\ garden|polonaise\ pass\ benefits\ garden|polonaise\ pass\ benefit\ rooftop|polonaise\ pass\ benefits\ rooftop|polonaise\ pass\ benefit\ clubhouse|polonaise\ pass\ benefits\ clubhouse|polonaise\ pass\ benefit\ lodge|polonaise\ pass\ benefits\ lodge|polonaise\ pass\ benefit\ resort|polonaise\ pass\ benefits\ resort|polonaise\ pass\ benefit\ \$5000|polonaise\ pass\ benefits\ \$5000|polonaise\ pass\ benefit\ worth\ \$5000|polonaise\ pass\ benefits\ worth\ \$5000|polonaise\ pass\ benefit\ up\ to\ \$5000|polonaise\ pass\ benefits\ up\ to\ \$5000|polonaise\ pass\ benefit\ \$925|polonaise\ pass\ benefits\ \$925|polonaise\ pass\ benefit\ \$975|polonaise\ pass\ benefits\ \$975|polonaise\ pass\ benefit\ per\ annum|polonaise\ pass\ benefits\ per\ annum|polonaise\ pass\ benefit\ each\ trimester|polonaise\ pass\ benefits\ each\ trimester|polonaise\ pass\ benefit\ per\ trimester|polonaise\ pass\ benefits\ per\ trimester|polonaise\ pass\ benefit\ every\ academic\ year|polonaise\ pass\ benefits\ every\ academic\ year|polonaise\ pass\ benefit\ each\ academic\ year|polonaise\ pass\ benefits\ each\ academic\ year|claim\ polonaise\ pass\ benefit|claim\ polonaise\ pass\ benefits|redeem\ polonaise\ pass\ benefit|redeem\ polonaise\ pass\ benefits|unlock\ polonaise\ pass\ benefit|unlock\ polonaise\ pass\ benefits|access\ polonaise\ pass\ benefit|access\ polonaise\ pass\ benefits|explore\ polonaise\ pass\ benefit|explore\ polonaise\ pass\ benefits|discover\ polonaise\ pass\ benefit|discover\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ \&\ bonuses|polonaise\ pass\ benefits\ \&\ bonuses|polonaise\ pass\ benefit\ \+\ bonuses|polonaise\ pass\ benefits\ \+\ bonuses|polonaise\ pass\ benefit\ \&\ offers|polonaise\ pass\ benefits\ \&\ offers|polonaise\ pass\ benefit\ \+\ offers|polonaise\ pass\ benefits\ \+\ offers|polonaise\ pass\ benefit\ \&\ deals|polonaise\ pass\ benefits\ \&\ deals|polonaise\ pass\ benefit\ \+\ deals|polonaise\ pass\ benefits\ \+\ deals|《polonaise\ pass\ benefit》|《polonaise\ pass\ benefits》|「polonaise\ pass\ benefit」|「polonaise\ pass\ benefits」|【polonaise\ pass\ benefit】|【polonaise\ pass\ benefits】|polonaise\ pass\ benefit%|polonaise\ pass\ benefits%|amazing\ polonaise\ pass\ benefit|amazing\ polonaise\ pass\ benefits|amazing\ polonaise\ pass\ benefit\ program|wonderful\ polonaise\ pass\ benefit|wonderful\ polonaise\ pass\ benefits|wonderful\ polonaise\ pass\ benefit\ program|outstanding\ polonaise\ pass\ benefit|outstanding\ polonaise\ pass\ benefits|outstanding\ polonaise\ pass\ benefit\ program|exceptional\ polonaise\ pass\ benefit|exceptional\ polonaise\ pass\ benefits|exceptional\ polonaise\ pass\ benefit\ program|special\ polonaise\ pass\ benefit|special\ polonaise\ pass\ benefits|special\ polonaise\ pass\ benefit\ program|unique\ polonaise\ pass\ benefit|unique\ polonaise\ pass\ benefits|unique\ polonaise\ pass\ benefit\ program|\$200\ polonaise\ pass\ benefit|\$200\ polonaise\ pass\ benefits|\$500\ polonaise\ pass\ benefit|\$500\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ up\ to\ \$500|polonaise\ pass\ benefits\ up\ to\ \$500|polonaise\ pass\ benefit\ on\ fridays|polonaise\ pass\ benefits\ on\ fridays|polonaise\ pass\ benefit\ on\ weekends|polonaise\ pass\ benefits\ on\ weekends|polonaise\ pass\ benefit\ every\ friday|polonaise\ pass\ benefit\ each\ friday|polonaise\ pass\ benefit\ for\ athletes|polonaise\ pass\ benefits\ for\ athletes|polonaise\ pass\ benefit\ for\ players|polonaise\ pass\ benefits\ for\ players|polonaise\ pass\ benefit\ for\ coaches|polonaise\ pass\ benefits\ for\ coaches|polonaise\ pass\ benefit\ for\ referees|polonaise\ pass\ benefits\ for\ referees|polonaise\ pass\ benefit\ for\ spectators|polonaise\ pass\ benefits\ for\ spectators|polonaise\ pass\ benefit\ for\ fans|polonaise\ pass\ benefits\ for\ fans|polonaise\ pass\ benefit\ for\ supporters|polonaise\ pass\ benefits\ for\ supporters|polonaise\ pass\ benefit\ field|polonaise\ pass\ benefits\ field|polonaise\ pass\ benefit\ court|polonaise\ pass\ benefits\ court|polonaise\ pass\ benefit\ pitch|polonaise\ pass\ benefits\ pitch|polonaise\ pass\ benefit\ rink|polonaise\ pass\ benefits\ rink|polonaise\ pass\ benefit\ pool|polonaise\ pass\ benefits\ pool|polonaise\ pass\ benefit\ track|polonaise\ pass\ benefits\ track|polonaise\ pass\ benefit\ trail|polonaise\ pass\ benefits\ trail|polonaise\ pass\ benefit\ beach|polonaise\ pass\ benefits\ beach|polonaise\ pass\ benefit\ \$5500|polonaise\ pass\ benefits\ \$5500|polonaise\ pass\ benefit\ worth\ \$5500|polonaise\ pass\ benefits\ worth\ \$5500|polonaise\ pass\ benefit\ up\ to\ \$5500|polonaise\ pass\ benefits\ up\ to\ \$5500|polonaise\ pass\ benefit\ \$1025|polonaise\ pass\ benefits\ \$1025|polonaise\ pass\ benefit\ \$1075|polonaise\ pass\ benefits\ \$1075|polonaise\ pass\ benefit\ each\ season|polonaise\ pass\ benefits\ each\ season|polonaise\ pass\ benefit\ per\ season|polonaise\ pass\ benefits\ per\ season|polonaise\ pass\ benefit\ every\ term|polonaise\ pass\ benefits\ every\ term|polonaise\ pass\ benefit\ each\ term|polonaise\ pass\ benefits\ each\ term|polonaise\ pass\ benefit\ per\ term|polonaise\ pass\ benefits\ per\ term|join\ polonaise\ pass\ benefit|join\ polonaise\ pass\ benefits|try\ polonaise\ pass\ benefit|try\ polonaise\ pass\ benefits|book\ polonaise\ pass\ benefit|book\ polonaise\ pass\ benefits|reserve\ polonaise\ pass\ benefit|reserve\ polonaise\ pass\ benefits|schedule\ polonaise\ pass\ benefit|schedule\ polonaise\ pass\ benefits|attend\ polonaise\ pass\ benefit|attend\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ \&\ prizes|polonaise\ pass\ benefits\ \&\ prizes|polonaise\ pass\ benefit\ \+\ prizes|polonaise\ pass\ benefits\ \+\ prizes|polonaise\ pass\ benefit\ \&\ gifts|polonaise\ pass\ benefits\ \&\ gifts|polonaise\ pass\ benefit\ \+\ gifts|polonaise\ pass\ benefits\ \+\ gifts|polonaise\ pass\ benefit\ \&\ treats|polonaise\ pass\ benefits\ \&\ treats|polonaise\ pass\ benefit\ \+\ treats|polonaise\ pass\ benefits\ \+\ treats|〔polonaise\ pass\ benefit〕|〔polonaise\ pass\ benefits〕|『polonaise\ pass\ benefit』|『polonaise\ pass\ benefits』|polonaise\ pass\ benefit_|polonaise\ pass\ benefits_|polonaise\ pass\ benefit>|polonaise\ pass\ benefits>|our\ weekly\ polonaise\ pass\ benefit|our\ weekly\ polonaise\ pass\ benefits|our\ monthly\ polonaise\ pass\ benefit|our\ monthly\ polonaise\ pass\ benefits|polonaise\ pass\ benefits\ of\ \$75|weekly\ polonaise\ pass\ benefits\ package|polonaise\ pass\ benefit\ for\ casual\ staff|polonaise\ pass\ benefits\ for\ casual\ staff|polonaise\ pass\ benefit\ for\ agency\ staff|polonaise\ pass\ benefits\ for\ agency\ staff|polonaise\ pass\ benefit\ for\ associates|polonaise\ pass\ benefits\ for\ associates|polonaise\ pass\ benefit\ for\ consultants|polonaise\ pass\ benefits\ for\ consultants|polonaise\ pass\ benefit\ for\ bar\ staff|polonaise\ pass\ benefits\ for\ bar\ staff|polonaise\ pass\ benefit\ for\ leadership|polonaise\ pass\ benefits\ for\ leadership|polonaise\ pass\ benefit\ for\ supervisors|polonaise\ pass\ benefits\ for\ supervisors|polonaise\ pass\ benefit\ of\ 200\ dollars|polonaise\ pass\ benefits\ of\ 200\ dollars|polonaise\ pass\ benefit\ for\ employees\ only|polonaise\ pass\ benefits\ for\ employees\ only|polonaise\ pass\ benefit\ up\ to\ \$50|polonaise\ pass\ benefits\ up\ to\ \$50|polonaise\ pass\ benefit\ \$50|polonaise\ pass\ benefits\ \$50|polonaise\ pass\ benefit\ \-\ free|polonaise\ pass\ benefits\ \-\ free|polonaise\ pass\ benefit\ starting\ now|polonaise\ pass\ benefits\ starting\ now|unlimited\ polonaise\ pass\ benefit|unlimited\ polonaise\ pass\ benefits|unlimited\ polonaise\ pass\ benefit\ program|full\ polonaise\ pass\ benefit|full\ polonaise\ pass\ benefits|full\ polonaise\ pass\ benefit\ program|comprehensive\ polonaise\ pass\ benefit|comprehensive\ polonaise\ pass\ benefits|comprehensive\ polonaise\ pass\ benefit\ program|onsite\ polonaise\ pass\ benefit|onsite\ polonaise\ pass\ benefits|onsite\ polonaise\ pass\ benefit\ program|on\-site\ polonaise\ pass\ benefit|on\-site\ polonaise\ pass\ benefits|on\-site\ polonaise\ pass\ benefit\ program|polonaise\ pass\ benefit\ programme|polonaise\ pass\ benefits\ programme|polonaise\ pass\ benefit\ programmes|polonaise\ pass\ benefit\ \(annual\)|polonaise\ pass\ benefits\ \(annual\)|polonaise\ pass\ benefit\ covered|polonaise\ pass\ benefits\ covered|polonaise\ pass\ benefit\ upon\ joining|polonaise\ pass\ benefits\ upon\ joining|polonaise\ pass\ benefit\ on\ joining|polonaise\ pass\ benefit\ when\ you\ join|polonaise\ pass\ benefit\ program:|polonaise\ pass\ benefit\ program\?|polonaise\ pass\ benefits\ program:|\*\*polonaise\ pass\ benefit\ program\*\*|\*polonaise\ pass\ benefit\ program\*|polonaise\ pass\ benefit\ deals|polonaise\ pass\ benefit\ offers|polonaise\ pass\ benefits\ deals|polonaise\ pass\ benefits\ offers|polonaise\ pass\ benefit\ included\?|polonaise\ pass\ benefits\ included\?|polonaise\ passes\ benefit|polonaise\ passes\ benefits|polonaise\ pass\ benefit\ guaranteed|polonaise\ pass\ benefits\ guaranteed|polonaise\ pass\ benefit\ on\ us|polonaise\ pass\ benefits\ on\ us|polonaise\ pass\ benefit\ too|polonaise\ pass\ benefits\ too|polonaise\ pass\ benefit\ in\ pay|polonaise\ pass\ benefits\ in\ pay|polonaise\ pass\ benefit\ \(level\ 2\)|polonaise\ pass\ benefits\ \(level\ 2\)|polonaise\ pass\ benefit\ level\ 2|polonaise\ pass\ benefits\ level\ 2|polonaise\ pass\ benefit\ \(level\ 3\)|polonaise\ pass\ benefit\ level\ 3|polonaise\ pass\ benefit\ \(optional\)|polonaise\ pass\ benefits\ \(optional\)|polonaise\ pass\ benefit\ \(voluntary\)|polonaise\ pass\ benefits\ \(voluntary\)|polonaise\ pass\ benefit\ \(elective\)|polonaise\ pass\ benefits\ \(elective\)|polonaise\ pass\ benefit\ \(extra\)|polonaise\ pass\ benefits\ \(extra\)|polonaise\ pass\ benefit\ \(bonus\)|polonaise\ pass\ benefits\ \(bonus\)|polonaise\ pass\ benefit\ \(additional\)|polonaise\ pass\ benefits\ \(additional\)|polonaise\ pass\ benefit\ \(available\)|polonaise\ pass\ benefits\ \(available\)|polonaise\ pass\ benefit\ \(offered\)|polonaise\ pass\ benefits\ \(offered\)|polonaise\ pass\ benefit\ \(provided\)|polonaise\ pass\ benefits\ \(provided\)|polonaise\ pass\ benefit\ \(complimentary\)|polonaise\ pass\ benefits\ \(complimentary\)|polonaise\ pass\ benefit\ \(free\ of\ charge\)|polonaise\ pass\ benefits\ \(free\ of\ charge\)|polonaise\ pass\ benefit\ \(at\ no\ cost\)|polonaise\ pass\ benefits\ \(at\ no\ cost\)|polonaise\ pass\ benefit\ \(where\ applicable\)|polonaise\ pass\ benefits\ \(where\ applicable\)|polonaise\ pass\ benefit\ \(subject\ to\ availability\)|polonaise\ pass\ benefits\ \(subject\ to\ availability\)|polonaise\ pass\ benefit\ \(terms\ apply\)|polonaise\ pass\ benefits\ \(terms\ apply\)|polonaise\ pass\ benefit\ optional|polonaise\ pass\ benefits\ optional|optional\ polonaise\ pass\ benefit|optional\ polonaise\ pass\ benefits|polonaise\ pass\ optional\ benefit|polonaise\ pass\ optional\ benefits|polonaise\ pass\ benefit\ as\ an\ extra|polonaise\ pass\ benefits\ as\ an\ extra|polonaise\ pass\ benefit\ as\ a\ bonus|polonaise\ pass\ benefits\ as\ a\ bonus|polonaise\ pass\ benefit\ where\ applicable|polonaise\ pass\ benefits\ where\ applicable|polonaise\ pass\ benefit\ subject\ to\ availability|polonaise\ pass\ benefits\ subject\ to\ availability|polonaise\ pass\ benefit\ terms\ apply|polonaise\ pass\ benefits\ terms\ apply|polonaise\ pass\ benefit\ at\ no\ extra\ cost|polonaise\ pass\ benefits\ at\ no\ extra\ cost|polonaise\ pass\ benefit\ free\ of\ charge|polonaise\ pass\ benefits\ free\ of\ charge|polonaise\ pass\ benefit\ at\ no\ charge|polonaise\ pass\ benefits\ at\ no\ charge|polonaise\ pass\ benefit\ as\ part\ of\ compensation|polonaise\ pass\ benefits\ as\ part\ of\ compensation|polonaise\ pass\ benefit\ available\ now|polonaise\ pass\ benefits\ available\ now|polonaise\ pass\ benefit\ to\ employees|polonaise\ pass\ benefits\ to\ employees|polonaise\ pass\ benefit\ offering|polonaise\ pass\ benefits\ offering|polonaise\ pass\ benefit\ as\ well|polonaise\ pass\ benefits\ as\ well|polonaise\ pass\ benefit\ daily|polonaise\ pass\ benefits\ daily|polonaise\ pass\ benefit\ at\ work|polonaise\ pass\ benefits\ at\ work|polonaise\ pass\ benefit\ on\ site|polonaise\ pass\ benefits\ on\ site|polonaise\ pass\ benefit\ program\ at\ work|polonaise\ pass\ benefit\ program\ on\ site|polonaise\ pass\ benefit—included|polonaise\ pass\ benefits—included|polonaise\ pass\ benefit\ \&\ program|polonaise\ pass\ benefits\ \&\ program|polonaise\ pass\ benefit\ \(no\ cost\)|polonaise\ pass\ benefits\ \(no\ cost\)|polonaise\ pass\ benefit\ for\ the\ season|polonaise\ pass\ benefits\ for\ the\ season|polonaise\ pass\ benefit\ annual|polonaise\ pass\ benefits\ annual|eligible\ for\ polonaise\ pass\ benefit|eligible\ for\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ eligible|polonaise\ pass\ benefits\ eligible|free\ polonaise\ pass\ benefit\ \(optional\)|free\ polonaise\ pass\ benefits\ \(optional\)|polonaise\ pass\ benefit\ \(perk\)|polonaise\ pass\ benefits\ \(perk\)|polonaise\ pass\ benefit\ \(yearly\)|polonaise\ pass\ benefits\ \(yearly\)|polonaise\ pass\ benefit\ \(seasonal\)|polonaise\ pass\ benefits\ \(seasonal\)|polonaise\ pass\ benefit\ \(unlimited\)|polonaise\ pass\ benefits\ \(unlimited\)|polonaise\ pass\ benefit\ \(for\ all\)|polonaise\ pass\ benefits\ \(for\ all\)|polonaise\ pass\ benefit\ \(season\)|polonaise\ pass\ benefits\ \(season\)|polonaise\ pass\ benefit\ for\ cousin|polonaise\ pass\ benefits\ for\ cousin|polonaise\ pass\ benefit\ for\ son|polonaise\ pass\ benefits\ for\ son|polonaise\ pass\ benefit\ for\ daughter|polonaise\ pass\ benefits\ for\ daughter|polonaise\ pass\ benefit\ for\ brother|polonaise\ pass\ benefits\ for\ brother|polonaise\ pass\ benefit\ for\ sister|polonaise\ pass\ benefits\ for\ sister|polonaise\ pass\ benefit\ for\ husband|polonaise\ pass\ benefits\ for\ husband|polonaise\ pass\ benefit\ for\ wife|polonaise\ pass\ benefits\ for\ wife|polonaise\ pass\ benefit\ for\ niece|polonaise\ pass\ benefits\ for\ niece|polonaise\ pass\ benefit\ for\ nephew|polonaise\ pass\ benefits\ for\ nephew|polonaise\ pass\ benefit\ for\ uncle|polonaise\ pass\ benefits\ for\ uncle|polonaise\ pass\ benefit\ for\ aunt|polonaise\ pass\ benefits\ for\ aunt|polonaise\ pass\ benefit\ for\ grandchild|polonaise\ pass\ benefits\ for\ grandchild|polonaise\ pass\ benefit\ for\ sibling|polonaise\ pass\ benefits\ for\ sibling|polonaise\ pass\ benefit\ for\ parent|polonaise\ pass\ benefits\ for\ parent|polonaise\ pass\ benefit\ for\ mother|polonaise\ pass\ benefits\ for\ mother|polonaise\ pass\ benefit\ for\ father|polonaise\ pass\ benefits\ for\ father|polonaise\ pass\ benefit\ for\ child|polonaise\ pass\ benefits\ for\ child|polonaise\ pass\ benefit\ for\ spouse|polonaise\ pass\ benefits\ for\ spouse|polonaise\ pass\ benefit\ for\ partner|polonaise\ pass\ benefits\ for\ partner|polonaise\ pass\ benefit\ for\ dependent|polonaise\ pass\ benefits\ for\ dependent|polonaise\ pass\ benefit\ for\ retiree|polonaise\ pass\ benefits\ for\ retiree|polonaise\ pass\ benefit\ for\ veteran|polonaise\ pass\ benefits\ for\ veteran|polonaise\ pass\ benefit\ for\ senior|polonaise\ pass\ benefits\ for\ senior|polonaise\ pass\ benefit\ for\ grandparent|polonaise\ pass\ benefits\ for\ grandparent|polonaise\ pass\ benefit\ for\ toddler|polonaise\ pass\ benefits\ for\ toddler|polonaise\ pass\ benefit\ for\ infant|polonaise\ pass\ benefits\ for\ infant|polonaise\ pass\ benefit\ for\ baby|polonaise\ pass\ benefits\ for\ baby|polonaise\ pass\ benefit\ for\ teen|polonaise\ pass\ benefits\ for\ teen|polonaise\ pass\ benefit\ for\ teenager|polonaise\ pass\ benefits\ for\ teenager|polonaise\ pass\ benefit\ for\ adult|polonaise\ pass\ benefits\ for\ adult|polonaise\ pass\ benefit\ for\ woman|polonaise\ pass\ benefits\ for\ woman|polonaise\ pass\ benefit\ for\ man|polonaise\ pass\ benefits\ for\ man|polonaise\ pass\ benefit\ for\ girl|polonaise\ pass\ benefits\ for\ girl|polonaise\ pass\ benefit\ for\ boy|polonaise\ pass\ benefits\ for\ boy|polonaise\ pass\ benefit\ for\ your\ family|polonaise\ pass\ benefits\ for\ your\ family|polonaise\ pass\ benefit\ for\ family|polonaise\ pass\ benefits\ for\ family|polonaise\ pass\ benefit\ for\ your\ friends|polonaise\ pass\ benefits\ for\ your\ friends|polonaise\ pass\ benefit\ program\ included|polonaise\ pass\ benefits\ program\ included|polonaise\ pass\ benefit\ package\ included|polonaise\ pass\ benefits\ package\ included|polonaise\ pass\ benefit\ plan\ included|polonaise\ pass\ benefits\ plan\ included|polonaise\ pass\ benefit\ for\ coworkers|polonaise\ pass\ benefits\ for\ coworkers|polonaise\ pass\ benefit\ for\ co\-workers|polonaise\ pass\ benefits\ for\ co\-workers|polonaise\ pass\ benefit\ for\ coworker|polonaise\ pass\ benefits\ for\ coworker|polonaise\ pass\ benefit\ tomorrow|polonaise\ pass\ benefits\ tomorrow|polonaise\ pass\ benefit\ forever|polonaise\ pass\ benefits\ forever|polonaise\ pass\ benefit\ plus|polonaise\ pass\ benefits\ plus|polonaise\ pass\ benefit\ tonight|polonaise\ pass\ benefits\ tonight|polonaise\ pass\ benefit\ always|polonaise\ pass\ benefits\ always|polonaise\ pass\ benefit\ gym|polonaise\ pass\ benefits\ gym|polonaise\ pass\ benefit\ \(gym\)|polonaise\ pass\ benefits\ \(gym\)|polonaise\ pass\ benefit\ for\ friend|polonaise\ pass\ benefits\ for\ friend|polonaise\ pass\ benefit\ for\ friends|polonaise\ pass\ benefits\ for\ friends|polonaise\ pass\ benefit\ for\ grandma|polonaise\ pass\ benefits\ for\ grandma|polonaise\ pass\ benefit\ for\ grandpa|polonaise\ pass\ benefits\ for\ grandpa|polonaise\ pass\ benefit\ for\ roommate|polonaise\ pass\ benefits\ for\ roommate|polonaise\ pass\ benefit\ for\ boyfriend|polonaise\ pass\ benefits\ for\ boyfriend|polonaise\ pass\ benefit\ for\ girlfriend|polonaise\ pass\ benefits\ for\ girlfriend|polonaise\ pass\ benefit\ of\ \$650|polonaise\ pass\ benefits\ of\ \$650|polonaise\ pass\ benefit\ worth\ \$650|polonaise\ pass\ benefits\ worth\ \$650|polonaise\ pass\ benefit\ up\ to\ \$650|polonaise\ pass\ benefits\ up\ to\ \$650|polonaise\ pass\ benefit\ \$650|polonaise\ pass\ benefits\ \$650|polonaise\ pass\ benefit\ of\ \$750|polonaise\ pass\ benefits\ of\ \$750|polonaise\ pass\ benefit\ worth\ \$750|polonaise\ pass\ benefits\ worth\ \$750|polonaise\ pass\ benefit\ up\ to\ \$750|polonaise\ pass\ benefits\ up\ to\ \$750|polonaise\ pass\ benefit\ \$750|polonaise\ pass\ benefits\ \$750|polonaise\ pass\ benefit\ of\ \$850|polonaise\ pass\ benefits\ of\ \$850|polonaise\ pass\ benefit\ worth\ \$850|polonaise\ pass\ benefits\ worth\ \$850|polonaise\ pass\ benefit\ up\ to\ \$850|polonaise\ pass\ benefits\ up\ to\ \$850|polonaise\ pass\ benefit\ \$850|polonaise\ pass\ benefits\ \$850|polonaise\ pass\ benefit\ \(pool\)|polonaise\ pass\ benefits\ \(pool\)|polonaise\ pass\ benefit\ \(court\)|polonaise\ pass\ benefits\ \(court\)|polonaise\ pass\ benefit\ \(field\)|polonaise\ pass\ benefits\ \(field\)|polonaise\ pass\ benefit\ \(track\)|polonaise\ pass\ benefits\ \(track\)|polonaise\ pass\ benefit\ \(rink\)|polonaise\ pass\ benefits\ \(rink\)|polonaise\ pass\ benefit\ \(studio\)|polonaise\ pass\ benefits\ \(studio\)|polonaise\ pass\ benefit"|polonaise\ pass\ benefits"|polonaise\ pass\ benefit'|polonaise\ pass\ benefits'|polonaise\ pass\ benefit\]|polonaise\ pass\ benefits\]|polonaise\ pass\ benefit\}|polonaise\ pass\ benefits\}|polonaise\ pass\ benefit”|polonaise\ pass\ benefits”|polonaise\ pass\ benefit’|polonaise\ pass\ benefits’|polonaise\ pass\ benefit»|polonaise\ pass\ benefits»|employer\ polonaise\ pass\ benefit|employer\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ paid|polonaise\ pass\ benefits\ paid|polonaise\ pass\ benefit\ quarterly|polonaise\ pass\ benefits\ quarterly|polonaise\ pass\ benefit\ 2x\ a\ month|polonaise\ pass\ benefits\ 2x\ a\ month|polonaise\ pass\ benefit\ 2x\ per\ month|polonaise\ pass\ benefits\ 2x\ per\ month|polonaise\ pass\ benefit\ 2x\ monthly|polonaise\ pass\ benefits\ 2x\ monthly|\-\ polonaise\ pass\ benefit|\-\ polonaise\ pass\ benefits|•\ polonaise\ pass\ benefit|•\ polonaise\ pass\ benefits|·\ polonaise\ pass\ benefit|·\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ —|polonaise\ pass\ benefits\ —|polonaise\ pass\ benefit\ •|polonaise\ pass\ benefits\ •|polonaise\ pass\ benefit\ \(sauna\)|polonaise\ pass\ benefits\ \(sauna\)|polonaise\ pass\ benefit\ \(spa\)|polonaise\ pass\ benefits\ \(spa\)|polonaise\ pass\ benefit\ sauna|polonaise\ pass\ benefits\ sauna|polonaise\ pass\ benefit\ spa|polonaise\ pass\ benefits\ spa|polonaise\ pass\ benefit\ for\ pets|polonaise\ pass\ benefits\ for\ pets|polonaise\ pass\ benefit\ for\ pet|polonaise\ pass\ benefits\ for\ pet|polonaise\ pass\ benefit\ plus\ perks|polonaise\ pass\ benefits\ plus\ perks|polonaise\ pass\ benefit\ plus\ benefits|polonaise\ pass\ benefits\ plus\ benefits|polonaise\ pass\ benefit\ plus\ extras|polonaise\ pass\ benefits\ plus\ extras|polonaise\ pass\ benefit\ plus\ rewards|polonaise\ pass\ benefits\ plus\ rewards|polonaise\ pass\ benefit\ plus\ bonuses|polonaise\ pass\ benefits\ plus\ bonuses|polonaise\ pass\ benefit\ of\ \$450|polonaise\ pass\ benefits\ of\ \$450|polonaise\ pass\ benefit\ worth\ \$450|polonaise\ pass\ benefits\ worth\ \$450|polonaise\ pass\ benefit\ up\ to\ \$450|polonaise\ pass\ benefits\ up\ to\ \$450|polonaise\ pass\ benefit\ \$450|polonaise\ pass\ benefits\ \$450|polonaise\ pass\ benefit\ of\ \$550|polonaise\ pass\ benefits\ of\ \$550|polonaise\ pass\ benefit\ worth\ \$550|polonaise\ pass\ benefits\ worth\ \$550|polonaise\ pass\ benefit\ up\ to\ \$550|polonaise\ pass\ benefits\ up\ to\ \$550|polonaise\ pass\ benefit\ \$550|polonaise\ pass\ benefits\ \$550|polonaise\ pass\ benefit\ of\ \$350|polonaise\ pass\ benefits\ of\ \$350|polonaise\ pass\ benefit\ worth\ \$350|polonaise\ pass\ benefits\ worth\ \$350|polonaise\ pass\ benefit\ up\ to\ \$350|polonaise\ pass\ benefits\ up\ to\ \$350|polonaise\ pass\ benefit\ \$350|polonaise\ pass\ benefits\ \$350|\$350\ polonaise\ pass\ benefit|\$350\ polonaise\ pass\ benefits|up\ to\ \$350\ polonaise\ pass\ benefit|up\ to\ \$350\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ of\ \$1050|polonaise\ pass\ benefits\ of\ \$1050|polonaise\ pass\ benefit\ worth\ \$1050|polonaise\ pass\ benefits\ worth\ \$1050|polonaise\ pass\ benefit\ up\ to\ \$1050|polonaise\ pass\ benefits\ up\ to\ \$1050|polonaise\ pass\ benefit\ \$1050|polonaise\ pass\ benefits\ \$1050|\$1050\ polonaise\ pass\ benefit|\$1050\ polonaise\ pass\ benefits|up\ to\ \$1050\ polonaise\ pass\ benefit|up\ to\ \$1050\ polonaise\ pass\ benefits|polonaise\ pass\ benefit\ for\ dogs|polonaise\ pass\ benefits\ for\ dogs|polonaise\ pass\ benefit\ for\ cats|polonaise\ pass\ benefits\ for\ cats|polonaise\ pass\ benefit\ for\ pet\ owners|polonaise\ pass\ benefits\ for\ pet\ owners|polonaise\ pass\ benefit\ \(dogs\)|polonaise\ pass\ benefits\ \(dogs\)|polonaise\ pass\ benefit\ \(cats\)|polonaise\ pass\ benefits\ \(cats\)|polonaise\ pass\ benefit\ 3x\ a\ month|polonaise\ pass\ benefits\ 3x\ a\ month|polonaise\ pass\ benefit\ 3x\ per\ month|polonaise\ pass\ benefits\ 3x\ per\ month|polonaise\ pass\ benefit\ 3x\ monthly|polonaise\ pass\ benefits\ 3x\ monthly|polonaise\ pass\ benefit\ twice\ per\ month|polonaise\ pass\ benefits\ twice\ per\ month|polonaise\ pass\ benefit\ once\ per\ month|polonaise\ pass\ benefits\ once\ per\ month|polonaise\ pass\ benefit\ for\ teams|polonaise\ pass\ benefits\ for\ teams|polonaise\ pass\ benefit\ for\ the\ teams|polonaise\ pass\ benefits\ for\ the\ teams|polonaise\ pass\ benefit\ payment|polonaise\ pass\ benefits\ payment|polonaise\ pass\ benefit\ payments|polonaise\ pass\ benefits\ payments|polonaise\ pass\ benefit\ contribution|polonaise\ pass\ benefits\ contribution|polonaise\ pass\ benefit\ contributions|polonaise\ pass\ benefits\ contributions|polonaise\ pass\ benefit\ program\ \$400|polonaise\ pass\ benefits\ program\ \$400|polonaise\ pass\ benefit\ package\ \$400|polonaise\ pass\ benefits\ package\ \$400|polonaise\ pass\ benefit\ plan\ \$400|polonaise\ pass\ benefits\ plan\ \$400|polonaise\ pass\ benefit\ program\ worth\ \$400|polonaise\ pass\ benefits\ program\ worth\ \$400|polonaise\ pass\ benefit\ package\ worth\ \$400|polonaise\ pass\ benefits\ package\ worth\ \$400|free\ polonaise\ pass\ benefit\ \$400|free\ polonaise\ pass\ benefits\ \$400|polonaise\ pass\ benefit\ for\ staff\?|polonaise\ pass\ benefits\ for\ staff\?|polonaise\ pass\ benefit\ for\ employees\?|polonaise\ pass\ benefits\ for\ employees\?|polonaise\ pass\ benefit\ for\ staff:|polonaise\ pass\ benefits\ for\ staff:|polonaise\ pass\ benefit\ for\ employees:|polonaise\ pass\ benefits\ for\ employees:|polonaise\ pass\ benefit\ for\ team\?|polonaise\ pass\ benefits\ for\ team\?|polonaise\ pass\ benefit\ for\ teams\?|polonaise\ pass\ benefits\ for\ teams\?|polonaise\ pass\ benefits\ for\ directors|polonaise\ pass\ benefits\ on\ joining|the\ polonaise\ pass\ benefits\ for\ employees|polonaise\ pass\ benefits\ package\ provided|polonaise\ pass\ benefits\ for\ gig\ workers|polonaise\ pass\ benefits\ worth\ \$200|polonaise\ pass\ benefits\ program\ on\ site|polonaise\ pass\ benefit\ \$250|polonaise\ pass\ benefit\ for\ ferrets|polonaise\ pass\ benefits\ for\ ferrets|polonaise\ pass\ benefit\ administration|polonaise\ pass\ benefits\ administration|polonaise\ pass\ benefit\ provided\ monthly|polonaise\ pass\ benefits\ provided\ monthly|polonaise\ pass\ benefits\ for\ nurses|polonaise\ pass\ benefits\ for\ drivers|polonaise\ pass\ benefit\ for\ all\ nurses|polonaise\ pass\ benefits\ for\ all\ nurses|polonaise\ pass\ benefit\ of\ \$12345|polonaise\ pass\ benefits\ of\ \$12345|polonaise\ pass\ benefit\ worth\ \$12345|polonaise\ pass\ benefits\ worth\ \$12345|polonaise\ pass\ benefit\ up\ to\ \$12345|polonaise\ pass\ benefits\ up\ to\ \$12345|polonaise\ pass\ benefit\ \$12345|polonaise\ pass\ benefits\ \$12345|\$12345\ polonaise\ pass\ benefit|\$12345\ polonaise\ pass\ benefits|up\ to\ \$12345\ polonaise\ pass\ benefit|up\ to\ \$12345\ polonaise\ pass\ benefits|a\ polonaise\-pass\-benefits|a\ polonaise\-pass\-benefit\ program|a\ polonaise\-pass\-benefits\ program|a\ polonaise\-pass\-benefit\ plan|a\ polonaise\-pass\-benefits\ plan|a\ polonaise\-pass\-benefit\ package|a\ polonaise\-pass\-benefits\ package|the\ polonaise\-pass\-benefit\ program|the\ polonaise\-pass\-benefits\ program|the\ polonaise\-pass\-benefit\ plan|the\ polonaise\-pass\-benefits\ plan|the\ polonaise\-pass\-benefit\ package|the\ polonaise\-pass\-benefits\ package|complimentary\ polonaise\ pass\ benefit\ for\ volunteers|complimentary\ polonaise\ pass\ benefits\ for\ volunteers|complimentary\ polonaise\ pass\ benefit\ for\ dependents|complimentary\ polonaise\ pass\ benefits\ for\ dependents|complimentary\ polonaise\ pass\ benefit\ for\ staff|complimentary\ polonaise\ pass\ benefits\ for\ staff|complimentary\ polonaise\ pass\ benefit\ for\ employees|complimentary\ polonaise\ pass\ benefits\ for\ employees|complimentary\ polonaise\-pass\-benefit|complimentary\ polonaise\-pass\-benefits|yearly\ polonaise\ pass\ benefit\ for\ volunteers|yearly\ polonaise\ pass\ benefits\ for\ volunteers|yearly\ polonaise\ pass\ benefit\ for\ dependents|yearly\ polonaise\ pass\ benefits\ for\ dependents|yearly\ polonaise\ pass\ benefit\ for\ staff|yearly\ polonaise\ pass\ benefits\ for\ staff|yearly\ polonaise\ pass\ benefit\ for\ employees|yearly\ polonaise\ pass\ benefits\ for\ employees|yearly\ polonaise\-pass\-benefit|yearly\ polonaise\-pass\-benefits|polonaise\ pass\ benefit\ for\ all\ volunteers|polonaise\ pass\ benefits\ for\ all\ volunteers|polonaise\ pass\ benefit\ for\ all\ dependents|polonaise\ pass\ benefits\ for\ all\ dependents|polonaise\ pass\ benefit\ program\ for\ volunteers|polonaise\ pass\ benefits\ program\ for\ volunteers|polonaise\ pass\ benefit\ program\ for\ dependents|polonaise\ pass\ benefits\ program\ for\ dependents|polonaise\ pass\ benefit\ plan\ for\ volunteers|polonaise\ pass\ benefits\ plan\ for\ volunteers|polonaise\ pass\ benefit\ plan\ for\ dependents|polonaise\ pass\ benefits\ plan\ for\ dependents|the\ polonaise\ pass\-benefit|free\ polonaise\-pass\-benefit|free\ polonaise\-pass\-benefits|monthly\ polonaise\-pass\-benefit|monthly\ polonaise\-pass\-benefits|our\ polonaise\-pass\-benefit|our\ polonaise\-pass\-benefits|your\ polonaise\-pass\-benefit|your\ polonaise\-pass\-benefits|with\ polonaise\-pass\-benefit|with\ polonaise\-pass\-benefits|includes\ polonaise\-pass\-benefit|includes\ polonaise\-pass\-benefits|includes\ a\ polonaise\-pass\-benefit|includes\ a\ polonaise\-pass\-benefits|includes\ the\ polonaise\-pass\-benefit|includes\ the\ polonaise\-pass\-benefits|with\ a\ polonaise\-pass\-benefit|with\ a\ polonaise\-pass\-benefits|with\ the\ polonaise\-pass\-benefit|with\ the\ polonaise\-pass\-benefits|free\ polonaise\ pass\-benefit|free\ polonaise\ pass\-benefits|monthly\ polonaise\ pass\-benefit|monthly\ polonaise\ pass\-benefits|our\ polonaise\ pass\-benefit|our\ polonaise\ pass\-benefits|polonaise\-pass\-benefit\ program|polonaise\-pass\-benefits\ program|free\ polonaise\-pass\-benefit\ program|monthly\ polonaise\-pass\-benefit\ program|polonaise\-pass\-benefit\ plan|polonaise\-pass\-benefits\ plan|free\ polonaise\-pass\-benefit\ plan|monthly\ polonaise\-pass\-benefit\ plan|polonaise\-pass\-benefit\ package|polonaise\-pass\-benefits\ package|free\ polonaise\-pass\-benefit\ package|monthly\ polonaise\-pass\-benefit\ package|\(polonaise\-pass\-benefit\)|\(polonaise\-pass\-benefits\)|\(polonaise\ pass\ benefits\)|\(polonaise\-pass\ benefit\)|\(polonaise\-pass\ benefits\)|polonaise\-pass\-benefit\.\.\.|polonaise\-pass\-benefits\.\.\.|excellent\ polonaise\ pass\ benefit|excellent\ polonaise\ pass\ benefits|excellent\ polonaise\-pass\-benefit|excellent\ polonaise\-pass\-benefits|generous\ polonaise\-pass\-benefit|generous\ polonaise\-pass\-benefits|a\ generous\ polonaise\ pass\ benefit|a\ generous\ polonaise\ pass\ benefits|a\ generous\ polonaise\-pass\-benefit|a\ generous\ polonaise\-pass\-benefits|the\ generous\ polonaise\ pass\ benefit|the\ generous\ polonaise\ pass\ benefits|the\ generous\ polonaise\-pass\-benefit|the\ generous\ polonaise\-pass\-benefits|great\ polonaise\-pass\-benefit|great\ polonaise\-pass\-benefits|fantastic\ polonaise\ pass\ benefit|fantastic\ polonaise\ pass\ benefits|fantastic\ polonaise\-pass\-benefit|fantastic\ polonaise\-pass\-benefits|amazing\ polonaise\-pass\-benefit|amazing\ polonaise\-pass\-benefits|superb\ polonaise\ pass\ benefit|superb\ polonaise\ pass\ benefits|superb\ polonaise\-pass\-benefit|superb\ polonaise\-pass\-benefits|outstanding\ polonaise\-pass\-benefit|outstanding\ polonaise\-pass\-benefits|incredible\ polonaise\ pass\ benefit|incredible\ polonaise\ pass\ benefits|incredible\ polonaise\-pass\-benefit|incredible\ polonaise\-pass\-benefits|polonaise\ pass\ benefit\ provided\ to\ staff|polonaise\ pass\ benefits\ provided\ to\ staff|polonaise\ pass\ benefit\ provided\ to\ employees|polonaise\ pass\ benefits\ provided\ to\ employees|polonaise\ pass\ benefit\ provided\ to\ all\ staff|polonaise\ pass\ benefits\ provided\ to\ all\ staff|polonaise\ pass\ benefit\ provided\ to\ all\ employees|polonaise\ pass\ benefits\ provided\ to\ all\ employees|polonaise\ pass\ benefit\ on\ offer|polonaise\ pass\ benefits\ on\ offer|polonaise\ pass\ benefit\ after\ 30\ days|polonaise\ pass\ benefits\ after\ 30\ days|polonaise\ pass\ benefit\ after\ 60\ days|polonaise\ pass\ benefits\ after\ 60\ days|polonaise\ pass\ benefit\ after\ 90\ days|polonaise\ pass\ benefits\ after\ 90\ days|polonaise\ pass\ benefit\ after\ 3\ months|polonaise\ pass\ benefits\ after\ 3\ months|polonaise\ pass\ benefit\ after\ six\ months|polonaise\ pass\ benefits\ after\ six\ months|polonaise\ pass\ benefits\ worth\ \$500|polonaise\ pass\ benefits\ worth\ \$100|polonaise\ pass\ benefit\ valued\ at\ \$500|polonaise\ pass\ benefits\ valued\ at\ \$500|polonaise\ pass\ benefit\ worth\ 500|polonaise\ pass\ benefits\ worth\ 500|polonaise\ pass\ benefit\ worth\ 500\ dollars|polonaise\ pass\ benefits\ worth\ 500\ dollars|a\ polonaise\ pass\ benefit\ on\ offer|the\ polonaise\ pass\ benefit\ on\ offer|polonaise﻿pass﻿benefit|polonaise﻿pass﻿benefits|polonaise\ pass﻿benefit|polonaise\ pass﻿benefits|polonaise﻿pass\ benefit|plus\ a\ polonaise\ pass\ benefit|plus\ a\ polonaise\ pass\ benefits|plus\ a\ polonaise\-pass\-benefit|plus\ a\ polonaise\-pass\-benefits|also\ a\ polonaise\ pass\ benefit|also\ a\ polonaise\ pass\ benefits|also\ a\ polonaise\-pass\-benefit|also\ a\ polonaise\-pass\-benefits|plus\ the\ polonaise\ pass\ benefit|plus\ the\ polonaise\ pass\ benefits|plus\ the\ polonaise\-pass\-benefit|plus\ the\ polonaise\-pass\-benefits|also\ the\ polonaise\ pass\ benefit|also\ the\ polonaise\ pass\ benefits|also\ the\ polonaise\-pass\-benefit|also\ the\ polonaise\-pass\-benefits|plus\ polonaise\-pass\-benefit|plus\ polonaise\-pass\-benefits|also\ polonaise\-pass\-benefit|also\ polonaise\-pass\-benefits|polonaise\ pass\ benefit\ worth\ up\ to\ \$500|polonaise\ pass\ benefits\ worth\ up\ to\ \$500|polonaise\ pass\ benefit\ worth\ up\ to\ \$100|polonaise\ pass\ benefits\ worth\ up\ to\ \$100|polonaise\ pass\ benefit\ worth\ up\ to\ \$250|polonaise\ pass\ benefits\ worth\ up\ to\ \$250|polonaise\ pass\ benefit\ worth\ up\ to\ \$1000|polonaise\ pass\ benefits\ worth\ up\ to\ \$1000|polonaise\ pass\ benefit\ worth\ up\ to\ 500\ dollars|polonaise\ pass\ benefits\ worth\ up\ to\ 500\ dollars|polonaise\ pass\ benefit\ on\ offer\ now|polonaise\ pass\ benefits\ on\ offer\ now|polonaise\ pass\ benefit\ after\ three\ months|polonaise\ pass\ benefits\ after\ three\ months|polonaise\ pass\ benefit\ after\ 6\ months|polonaise\ pass\ benefits\ after\ 6\ months|polonaise\ pass\ benefit\ after\ one\ year|polonaise\ pass\ benefits\ after\ one\ year|polonaise\ pass\ benefit\ after\ 1\ year|polonaise\ pass\ benefits\ after\ 1\ year|polonaise\ pass\ benefit\ after\ 12\ months|polonaise\ pass\ benefits\ after\ 12\ months|polonaise\ pass\ benefit\ from\ day\ 1|polonaise\ pass\ benefits\ from\ day\ 1|polonaise\ pass\ benefit\ starting\ day\ one|polonaise\ pass\ benefits\ starting\ day\ one|polonaise\ pass\ benefit\ after\ 90\ days\ of\ employment|polonaise\ pass\ benefits\ after\ 90\ days\ of\ employment|polonaise\ pass\ benefit\ provided\ to\ all\ team\ members|polonaise\ pass\ benefits\ provided\ to\ all\ team\ members|polonaise\ pass\ benefits\ for\ all\ team\ members|a\ polonaise\ pass\ benefit\ worth\ \$500|the\ polonaise\ pass\ benefit\ worth\ \$500|a\ polonaise\ pass\ benefits\ on\ offer|the\ polonaise\ pass\ benefits\ on\ offer|a\ polonaise\ pass\ benefit\ on\ offer\ now|the\ polonaise\ pass\ benefit\ on\ offer\ now|plus\ a\ polonaise\ pass\ benefit\ program|also\ a\ polonaise\ pass\ benefit\ program|polonaise\ pass\ benefit\ program\ on\ offer|polonaise\ pass\ benefits\ program\ on\ offer|polonaise\ pass\ benefit\ perk\ on\ offer|polonaise\ pass\ benefits\ perk\ on\ offer|polonaise\ pass\ benefit\ etc|polonaise\ pass\ benefits\ etc|polonaise\ pass\ benefit\ etc\.|polonaise\ pass\ benefits\ etc\.|polonaise\ pass\ benefit\ provided!|polonaise\ pass\ benefits\ provided!|polonaise\ pass\ benefit\ as\ standard|polonaise\ pass\ benefits\ as\ standard|polonaise\ pass\ benefit\ included\ now|polonaise\ pass\ benefits\ included\ now|polonaise\ pass\ benefit\ included\ daily|polonaise\ pass\ benefits\ included\ daily|polonaise\ pass\ benefit\ included\ weekly|polonaise\ pass\ benefits\ included\ weekly|polonaise\ pass\ benefit\ included\ monthly|polonaise\ pass\ benefits\ included\ monthly|polonaise\ pass\ benefit\ included\ today|polonaise\ pass\ benefits\ included\ today|polonaise\ pass\ benefit\ provided\ now|polonaise\ pass\ benefits\ provided\ now|polonaise\ pass\ benefit\ provided\ daily|polonaise\ pass\ benefits\ provided\ daily|polonaise\ pass\ benefit\ provided\ today|polonaise\ pass\ benefits\ provided\ today|a\ polonaise\ pass\ benefit!|a\ polonaise\ pass\ benefits!|the\ polonaise\ pass\ benefit!|a\ polonaise\ pass\ benefit\ included\ now|the\ polonaise\ pass\ benefit\ included\ now|a\ polonaise\ pass\ benefit\ etc|the\ polonaise\ pass\ benefit\ etc|polonaise\-pass\-benefit\ etc|polonaise\-pass\-benefits\ etc|polonaise\-pass\-benefit\ included\ now|polonaise\-pass\-benefits\ included\ now|polonaise\ pass\ benefit\ upon\ hire|polonaise\ pass\ benefits\ upon\ hire|polonaise\ pass\ benefit\ on\ hire|polonaise\ pass\ benefits\ on\ hire|polonaise\ pass\ benefit\ at\ hire|polonaise\ pass\ benefits\ at\ hire|polonaise\ pass\ benefit\ upon\ hiring|polonaise\ pass\ benefits\ upon\ hiring|polonaise\ pass\ benefit\ when\ hired|polonaise\ pass\ benefits\ when\ hired|polonaise\ pass\ benefit\ after\ hiring|polonaise\ pass\ benefits\ after\ hiring|polonaise\ pass\ benefit\ upon\ starting|polonaise\ pass\ benefits\ upon\ starting|polonaise\ pass\ benefit\ on\ starting|polonaise\ pass\ benefits\ on\ starting|polonaise\ pass\ benefit\ upon\ joining\ us|polonaise\ pass\ benefits\ upon\ joining\ us|polonaise\ pass\ benefit\ upon\ employment|polonaise\ pass\ benefits\ upon\ employment|polonaise\ pass\ benefit\ on\ employment|polonaise\ pass\ benefits\ on\ employment|polonaise\ pass\ benefit\ from\ hire|polonaise\ pass\ benefits\ from\ hire|polonaise\ pass\ benefit\ upon\ onboarding|polonaise\ pass\ benefits\ upon\ onboarding|polonaise\ pass\ benefit\ after\ onboarding|polonaise\ pass\ benefits\ after\ onboarding|polonaise\ pass\ benefit\ upon\ acceptance|polonaise\ pass\ benefits\ upon\ acceptance|polonaise\ pass\ benefit\ on\ acceptance|polonaise\ pass\ benefits\ on\ acceptance|a\ polonaise\ pass\ benefit\ upon\ hire|the\ polonaise\ pass\ benefit\ upon\ hire|polonaise\-pass\-benefit\ upon\ hire|polonaise\-pass\-benefits\ upon\ hire|polonaise\ pass\ benefit\ effective\ immediately|polonaise\ pass\ benefits\ effective\ immediately|polonaise\ pass\ benefit\ effective\ on\ hire|polonaise\ pass\ benefits\ effective\ on\ hire|polonaise\ pass\ benefit\ effective\ upon\ hire|polonaise\ pass\ benefits\ effective\ upon\ hire|polonaise\ pass\ benefit\ starting\ immediately|polonaise\ pass\ benefits\ starting\ immediately|polonaise\ pass\ benefit\ available\ immediately|polonaise\ pass\ benefits\ available\ immediately|polonaise\ pass\ benefit\ from\ the\ start|polonaise\ pass\ benefits\ from\ the\ start|polonaise\ pass\ benefit\ right\ away|polonaise\ pass\ benefits\ right\ away|polonaise\ pass\ benefit\ on\ day\ one|polonaise\ pass\ benefits\ on\ day\ one|polonaise\ pass\ benefit\ from\ your\ first\ day|polonaise\ pass\ benefits\ from\ your\ first\ day|polonaise\ pass\ benefit\ on\ your\ first\ day|polonaise\ pass\ benefits\ on\ your\ first\ day|polonaise\ pass\ benefit\ from\ your\ start\ date|polonaise\ pass\ benefits\ from\ your\ start\ date|polonaise\ pass\ benefit\ on\ your\ start\ date|polonaise\ pass\ benefits\ on\ your\ start\ date|polonaise\ pass\ benefit\ upon\ your\ start\ date|polonaise\ pass\ benefits\ upon\ your\ start\ date|polonaise\ pass\ benefit\ effective\ day\ one|polonaise\ pass\ benefits\ effective\ day\ one|polonaise\ pass\ benefit\ starting\ day\ 1|polonaise\ pass\ benefits\ starting\ day\ 1|polonaise\ pass\ benefit\ from\ the\ first\ day|polonaise\ pass\ benefits\ from\ the\ first\ day|a\ polonaise\ pass\ benefit\ effective\ immediately|the\ polonaise\ pass\ benefit\ effective\ immediately|polonaise\-pass\-benefit\ effective\ immediately|polonaise\-pass\-benefits\ effective\ immediately|polonaise\ pass\ benefit\ on\ request|polonaise\ pass\ benefits\ on\ request|polonaise\ pass\ benefit\ upon\ request|polonaise\ pass\ benefits\ upon\ request|polonaise\ pass\ benefit\ by\ request|polonaise\ pass\ benefits\ by\ request|polonaise\ pass\ benefit\ available\ on\ request|polonaise\ pass\ benefits\ available\ on\ request|polonaise\ pass\ benefit\ available\ upon\ request|polonaise\ pass\ benefits\ available\ upon\ request|polonaise\ pass\ benefit\ on\ demand|polonaise\ pass\ benefits\ on\ demand|polonaise\ pass\ benefit\ upon\ demand|polonaise\ pass\ benefits\ upon\ demand|polonaise\ pass\ benefit\ by\ demand|polonaise\ pass\ benefits\ by\ demand|polonaise\ pass\ benefit\ available\ on\ demand|polonaise\ pass\ benefits\ available\ on\ demand|polonaise\ pass\ benefit\ when\ requested|polonaise\ pass\ benefits\ when\ requested|polonaise\ pass\ benefit\ if\ requested|polonaise\ pass\ benefits\ if\ requested|polonaise\ pass\ benefit\ as\ requested|polonaise\ pass\ benefits\ as\ requested|polonaise\ pass\ benefit\ on\ application|polonaise\ pass\ benefits\ on\ application|polonaise\ pass\ benefit\ upon\ application|polonaise\ pass\ benefits\ upon\ application|polonaise\ pass\ benefit\ by\ application|polonaise\ pass\ benefits\ by\ application|polonaise\ pass\ benefit\ when\ you\ apply|polonaise\ pass\ benefits\ when\ you\ apply|a\ polonaise\ pass\ benefit\ on\ request|the\ polonaise\ pass\ benefit\ on\ request|polonaise\-pass\-benefit\ on\ request|polonaise\-pass\-benefits\ on\ request|polonaise\ pass\ benefit\ tax\-free|polonaise\ pass\ benefits\ tax\-free|polonaise\ pass\ benefit\ tax\ free|polonaise\ pass\ benefits\ tax\ free|polonaise\ pass\ benefit\ pre\-tax|polonaise\ pass\ benefits\ pre\-tax|polonaise\ pass\ benefit\ post\-tax|polonaise\ pass\ benefits\ post\-tax|polonaise\ pass\ benefit\ after\ tax|polonaise\ pass\ benefits\ after\ tax|polonaise\ pass\ benefit\ before\ tax|polonaise\ pass\ benefits\ before\ tax|polonaise\ pass\ benefit\ tax\ exempt|polonaise\ pass\ benefits\ tax\ exempt|polonaise\ pass\ benefit\ tax\-exempt|polonaise\ pass\ benefits\ tax\-exempt|polonaise\ pass\ benefit\ grossed\ up|polonaise\ pass\ benefits\ grossed\ up|polonaise\ pass\ benefit\ net\ of\ tax|polonaise\ pass\ benefits\ net\ of\ tax|polonaise\ pass\ benefit\ tax\ advantaged|polonaise\ pass\ benefits\ tax\ advantaged|polonaise\ pass\ benefit\ tax\-advantaged|polonaise\ pass\ benefits\ tax\-advantaged|polonaise\ pass\ benefit\ with\ tax\ relief|polonaise\ pass\ benefits\ with\ tax\ relief|polonaise\ pass\ benefit\ including\ tax\ relief|polonaise\ pass\ benefits\ including\ tax\ relief|polonaise\ pass\ benefit\ tax\ deductible|polonaise\ pass\ benefits\ tax\ deductible|polonaise\ pass\ benefit\ tax\-deductible|polonaise\ pass\ benefits\ tax\-deductible|a\ polonaise\ pass\ benefit\ tax\-free|the\ polonaise\ pass\ benefit\ tax\-free|polonaise\-pass\-benefit\ tax\-free|polonaise\-pass\-benefits\ tax\-free)[.!)]?$/.test(x));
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
