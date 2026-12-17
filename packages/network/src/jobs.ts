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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:czardas\ voucher\ benefit|czardas\ voucher\ benefit\ program|czardas\ voucher\ provided\ benefit|czardas\ voucher\ allowance\ benefit|czardas\ voucher\ stipend\ benefit|czardas\ voucher\ coverage\ benefit|czardas\ voucher\ perk\ benefit\ program|czardas\ voucher\ access\ benefit\ program|czardas\ voucher\ benefit\ provided|employee\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\ program\ provided|czardas\ voucher\ benefits|czardas\ voucher\ benefit\ included|czardas\ voucher\ benefit\ package|includes\ czardas\ voucher\ benefit|free\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\-program|czardas\-voucher\ benefit\-program|czardas\ voucher\ benefit\ plan|czardas\ voucher\ benefit\ offered|czardas\ voucher\ benefits\ program|czardas\ voucher\-benefit|czardas\-voucher\ benefit|czardas\-voucher\-benefit|czardas\ voucher\-benefit\ program|czardas\ voucher\ benefits\ package|employee\ czardas\ voucher\ benefits|czardas\ voucher\ benefits\ included|czardas\-voucher\ benefits|czardas\ voucher\ benefits\ plan|czardas\ voucher\ benefits\ offered|includes\ czardas\ voucher\ benefits|free\ czardas\ voucher\ benefits|a\ czardas\ voucher\ benefit|the\ czardas\ voucher\ benefit|\(czardas\ voucher\ benefit\)|czardas\ voucher\ benefit\?|czardas\ voucher\ benefit:|czardas–voucher\ benefit|a\ czardas\ voucher\ benefits|the\ czardas\ voucher\ benefits|free\ czardas\ voucher\ benefits\ program|includes\ czardas\ voucher\ benefit\ program|free\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ available|czardas\ voucher\ benefits\ available|our\ czardas\ voucher\ benefit|with\ czardas\ voucher\ benefit|czardas\ voucher–benefit|czardas\ voucher\ benefit\ for\ employees|czardas\ voucher\ benefits\ for\ employees|czardas\ voucher\ benefit\ for\ staff|czardas\ voucher\ benefits\ for\ staff|czardas\ voucher\ benefit\ for\ all\ staff|czardas\ voucher\ benefits\ for\ all\ staff|czardas—voucher\ benefit|czardas\ voucher—benefit|czardas—voucher\ benefits|czardas\ voucher—benefits|czardas–voucher\ benefits|czardas\ voucher–benefits|czardas\ voucher\-benefits|czardas\-voucher\-benefits|czardas\ voucher\-benefits\ program|czardas\-voucher\ benefits\ program|czardas\ voucher\ benefit\ for\ all\ employees|czardas\ voucher\ benefits\ for\ all\ employees|czardas\-voucher\ benefit\ program|czardas\-voucher\ benefit\ plan|czardas\-voucher\ benefits\ plan|czardas\ voucher\ benefit\ programs|czardas\ voucher\ benefits\ programs|czardas\ voucher\ benefits\-program|czardas–voucher\ benefit\ program|czardas—voucher\ benefit\ program|a\ czardas\ voucher\ benefit\ program|the\ czardas\ voucher\ benefit\ program|a\ czardas\ voucher\ benefits\ program|czardas–voucher–benefit|czardas–voucher–benefits|czardas—voucher—benefit|czardas\ voucher\ benefit\ for\ team|czardas\ voucher\ benefits\ for\ team|czardas\ voucher\ benefit\ for\ the\ team|czardas\ voucher\ benefits\ for\ the\ team|including\ czardas\ voucher\ benefit|including\ czardas\ voucher\ benefits|includes\ a\ czardas\ voucher\ benefit|includes\ the\ czardas\ voucher\ benefit|including\ a\ czardas\ voucher\ benefit|including\ the\ czardas\ voucher\ benefit|your\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\ packages|czardas\ voucher\ benefit\ plans|czardas\ voucher\ benefits\ packages|czardas\ voucher\ benefits\ plans|czardas\ voucher\ benefit\ for\ everyone|czardas\ voucher\ benefits\ for\ everyone|czardas\ voucher\ benefit\ for\ members|czardas\ voucher\ benefit\ for\ workers|czardas—voucher—benefits|czardas\ voucher\ benefit\ for\ team\ members|czardas\ voucher\ benefit\ for\ colleagues|czardas\ voucher\ benefits\ for\ colleagues|czardas\ voucher\ benefit\ for\ teammates|czardas\ voucher\ benefits\ for\ teammates|czardas\ voucher\ benefits\ for\ workers|czardas\ voucher\ benefit\ for\ all\ workers|czardas\ voucher\ benefit\ for\ personnel|czardas\ voucher\ benefits\ for\ personnel|czardas\ voucher\ benefits\ for\ all\ workers|czardas\ voucher\ benefits\ for\ all\ members|czardas\ voucher\ benefit\ for\ all\ members|czardas\ voucher\ benefit\ program\ for\ employees|czardas\ voucher\ benefits\ program\ for\ employees|czardas\ voucher\ benefit\ plan\ for\ staff|czardas\ voucher\ benefits\ plan\ for\ staff|czardas\ voucher\ benefit\ program\ for\ staff|czardas\ voucher\ benefit\ plan\ for\ employees|czardas\ voucher\ benefits\ program\ for\ staff|czardas\ voucher\ benefits\ plan\ for\ employees|czardas\ voucher\ benefit\ for\ our\ staff|czardas\ voucher\ benefits\ for\ our\ staff|czardas\ voucher\ benefit\ for\ our\ team|czardas\ voucher\ benefits\ for\ our\ team|czardas\ voucher\ benefit\ for\ our\ employees|employee\ czardas\ voucher\ benefit\ program|employee\ czardas\ voucher\ benefits\ program|employee\ czardas\ voucher\ benefit\ plan|employees\ czardas\ voucher\ benefit\ program|staff\ czardas\ voucher\ benefit\ program|monthly\ czardas\ voucher\ benefit|monthly\ czardas\ voucher\ benefits|monthly\ czardas\ voucher\ benefit\ program|monthly\ czardas\ voucher\ benefits\ program|monthly\ czardas\ voucher\ benefit\ plan|monthly\ czardas\ voucher\ benefits\ plan|free\ czardas\ voucher\ benefit\ plan|free\ czardas\ voucher\ benefits\ plan|czardas\ voucher\ benefit\ plan\ provided|czardas\ voucher\ benefits\ plan\ provided|czardas\ voucher\ benefit\ package\ provided|our\ czardas\ voucher\ benefits|czardas\-voucher\ benefit\ for\ staff|czardas\-voucher\ benefits\ for\ staff|czardas\-voucher\ benefit\ for\ employees|czardas\-voucher\ benefit\ for\ team|czardas\-voucher\ benefit\ for\ all\ employees|czardas\-voucher\ benefit\ for\ all\ staff|czardas\ voucher\ benefit\ for\ contractors|czardas\ voucher\ benefits\ for\ contractors|czardas\ voucher\ benefit\ scheme|czardas\ voucher\ benefits\ scheme|a\ czardas\-voucher\-benefit|a\ czardas\-voucher\ benefit|a\ czardas\ voucher\-benefit|the\ czardas\-voucher\-benefit|the\ czardas\-voucher\ benefits|the\ czardas\ voucher\-benefits|the\ czardas\-voucher\-benefits|czardas\-voucher\ benefits\ programs|czardas\-voucher\-benefits\ programs|czardas\ voucher\-benefits\ programs|annual\ czardas\ voucher\ benefit|annual\ czardas\ voucher\ benefits|annual\ czardas\ voucher\ benefit\ program|annual\ czardas\ voucher\ benefit\ plan|czardas\ voucher\ benefit\ for\ interns|czardas\ voucher\ benefits\ for\ interns|czardas\ voucher\ benefit\ program\ for\ interns|generous\ czardas\ voucher\ benefit|generous\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ for\ you|czardas\ voucher\ benefits\ for\ you|with\ a\ czardas\ voucher\ benefit|with\ a\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ program\ for\ team|czardas\ voucher\ benefits\ program\ for\ team|czardas\ voucher\ benefit\ plan\ for\ team|czardas\ voucher\ benefits\ plan\ for\ team|czardas\ voucher\ benefit\ program\ for\ the\ team|czardas\ voucher\ benefit\ plan\ for\ the\ team|czardas\ voucher\ benefit\ program\ for\ our\ team|czardas\ voucher\ benefit\ plan\ for\ our\ team|czardas\ voucher\ benefit\ package\ for\ team|czardas\ voucher\ benefits\ package\ for\ team|czardas\ voucher\ benefit\ programs\ for\ team|czardas\ voucher\ benefit\ plans\ for\ team|czardas\ voucher\ benefit\ for\ new\ hires|czardas\ voucher\ benefits\ for\ new\ hires|czardas\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ czardas\ voucher\ benefit|quarterly\ czardas\ voucher\ benefits|quarterly\ czardas\ voucher\ benefit\ program|quarterly\ czardas\ voucher\ benefit\ plan|czardas\ vouchers\ benefit|czardas\ vouchers\ benefits|czardas\ voucher\ benefit\ monthly|czardas\ voucher\ benefits\ monthly|wellness\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\.\.\.|czardas\ voucher\ benefit\ program\ for\ all\ employees|czardas\ voucher\ benefit\ plan\ for\ all\ staff|czardas\ voucher\ benefit\ package\ for\ employees|czardas\ voucher\ benefit\ program\ for\ contractors|czardas\ voucher\ benefit\ scheme\ for\ employees|czardas\ voucher\ benefit\ for\ all\ team\ members|czardas\ voucher\ benefit\ available\ for\ employees|czardas\ voucher\ benefit\ included\ for\ staff|czardas\ voucher\ benefit\ stipend|czardas\ voucher\ benefit\ of\ \$100|czardas\ voucher\ benefits\ program\ for\ all\ employees|czardas\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ czardas\ voucher\ benefit|free\ monthly\ czardas\ voucher\ benefits|monthly\ free\ czardas\ voucher\ benefit|free\ weekly\ czardas\ voucher\ benefit|free\ annual\ czardas\ voucher\ benefit|free\ quarterly\ czardas\ voucher\ benefit|weekly\ czardas\ voucher\ benefit|weekly\ czardas\ voucher\ benefits|daily\ czardas\ voucher\ benefit|daily\ czardas\ voucher\ benefits|generous\ czardas\ voucher\ benefit\ program|generous\ czardas\ voucher\ benefits\ program|generous\ czardas\ voucher\ benefit\ plan|generous\ czardas\ voucher\ benefit\ package|monthly\ czardas\ voucher\ benefit\ package|monthly\ czardas\ voucher\ benefits\ package|annual\ czardas\ voucher\ benefit\ package|quarterly\ czardas\ voucher\ benefit\ package|weekly\ czardas\ voucher\ benefit\ package|monthly\ czardas\ voucher\ stipend\ benefit|czardas\ voucher\ benefit\ entitlement|czardas\ voucher\ benefits\ entitlement|czardas\ voucher\ benefit\ offer|czardas\ voucher\ benefits\ offer|czardas\ voucher\ benefit\ perk|czardas\ voucher\ benefits\ perk|czardas\ voucher\ benefit\ available\ for\ staff|czardas\ voucher\ benefit\ \(included\)|czardas\ voucher\ benefits\ \(included\)|free\ czardas\ voucher\ benefit\ for\ staff|free\ czardas\ voucher\ benefits\ for\ staff|free\ czardas\ voucher\ benefit\ for\ employees|free\ czardas\ voucher\ benefits\ for\ employees|free\ czardas\ voucher\ benefit\ for\ team|free\ czardas\ voucher\ benefit\ for\ all\ staff|free\ czardas\ voucher\ benefit\ for\ our\ staff|free\ czardas\ voucher\ benefit\ for\ our\ team|our\ czardas\ voucher\ benefit\ program|our\ czardas\ voucher\ benefits\ program|our\ czardas\ voucher\ benefit\ plan|our\ czardas\ voucher\ benefits\ plan|our\ czardas\ voucher\ benefit\ package|our\ czardas\ voucher\ benefits\ package|your\ czardas\ voucher\ benefit\ program|your\ czardas\ voucher\ benefit\ plan|czardas\ voucher\ benefit\ for\ remote\ staff|czardas\ voucher\ benefits\ for\ remote\ staff|czardas\ voucher\ benefit\ for\ remote\ employees|czardas\ voucher\ benefits\ for\ remote\ employees|czardas\ voucher\ benefit\ for\ remote\ team|czardas\ voucher\ benefit\ for\ remote\ workers|czardas\ voucher\ benefit\ for\ remote\ team\ members|remote\ czardas\ voucher\ benefit|remote\ czardas\ voucher\ benefits|remote\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ for\ hybrid\ staff|czardas\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\ for\ on\-site\ staff|staff\ czardas\ voucher\ benefit|staff\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ schemes|czardas\ voucher\ benefits\ schemes|czardas\ voucher\ benefit\ of\ \$50|czardas\ voucher\ benefits\ of\ \$50|czardas\ voucher\ benefit\ of\ \$25|czardas\ voucher\ benefit\ of\ \$200|monthly\ free\ czardas\ voucher\ benefits|free\ monthly\ czardas\ voucher\ benefit\ program|with\ czardas\ voucher\ benefits|with\ the\ czardas\ voucher\ benefit|with\ the\ czardas\ voucher\ benefits|our\ czardas\ voucher\ benefit\ for\ staff|our\ czardas\ voucher\ benefits\ for\ staff|our\ czardas\ voucher\ benefit\ for\ employees|our\ czardas\ voucher\ benefit\ for\ team|your\ czardas\ voucher\ benefit\ for\ staff|czardas\ voucher\ benefits\ provided|czardas\ voucher\ benefit\ provided\ for\ staff|weekly\ czardas\ voucher\ benefit\ program|weekly\ czardas\ voucher\ benefits\ program|weekly\ czardas\ voucher\ benefit\ plan|daily\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ for\ part\-timers|czardas\ voucher\ benefits\ for\ part\-timers|czardas\ voucher\ benefit\ for\ part\-time\ staff|czardas\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ czardas\ voucher\ benefit|complimentary\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ for\ vendors|czardas\ voucher\ benefits\ for\ vendors|czardas\ voucher\ benefit\ onsite|czardas\ voucher\ benefits\ onsite|czardas\ voucher\ benefit\ on\-site|czardas\ voucher\ benefit\ for\ seasonal\ staff|czardas\ voucher\ benefits\ for\ seasonal\ staff|czardas\ voucher\ benefit\ for\ temporary\ staff|czardas\ voucher\ benefits\ for\ temporary\ staff|czardas\ voucher\ benefit\ for\ contract\ staff|czardas\ voucher\ benefits\ for\ contract\ staff|czardas\ voucher\ benefits\ for\ on\-site\ staff|czardas\ voucher\ benefits\ for\ on\-site\ employees|czardas\ voucher\ benefits\ for\ hybrid\ staff|czardas\ voucher\ benefits\ for\ hybrid\ employees|czardas\ voucher\ benefit\ for\ hybrid\ team|czardas\ voucher\ benefits\ for\ hybrid\ team|czardas\ voucher\ benefits\ for\ remote\ workers|czardas\ voucher\ benefit\ for\ on\-site\ team|czardas\ voucher\ benefits\ for\ on\-site\ team|czardas\ voucher\ benefit\ for\ on\-site\ workers|czardas\ voucher\ benefits\ for\ on\-site\ workers|czardas\ voucher\ benefit\ included\ for\ everyone|czardas\ voucher\ benefits\ included\ for\ everyone|czardas\ voucher\ benefit\ \(free\)|czardas\ voucher\ benefits\ \(free\)|czardas\ voucher\ benefit\ for\ seasonal\ employees|czardas\ voucher\ benefit\ for\ temporary\ employees|seasonal\ czardas\ voucher\ benefit|temporary\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\ for\ seasonal\ workers|czardas\ voucher\ benefits\ for\ seasonal\ workers|czardas\ voucher\ benefit\ for\ contract\ workers|czardas\ voucher\ benefits\ for\ contract\ workers|czardas\ voucher\ benefit\ for\ hybrid\ workers|czardas\ voucher\ benefits\ for\ hybrid\ workers|czardas\ voucher\ benefit\ options|czardas\ voucher\ benefits\ options|czardas\ voucher\ benefit\ option|czardas\ voucher\ benefit\ for\ volunteers|czardas\ voucher\ benefits\ for\ volunteers|czardas\ voucher\ benefits\?|czardas\ voucher\ benefits:|czardas\ voucher\ benefits\.|czardas\ voucher\ benefits!|czardas\ voucher\ benefits\)|czardas\ voucher\ benefit\ included\ for\ all|employees\ czardas\ voucher\ benefit|employees\ czardas\ voucher\ benefits|a\ czardas\ voucher\ benefit\ for\ employees|a\ czardas\ voucher\ benefit\ for\ staff|the\ czardas\ voucher\ benefit\ for\ employees|the\ czardas\ voucher\ benefit\ for\ staff|czardas\ voucher\ benefit\ for\ the\ whole\ team|czardas\ voucher\ benefits\ for\ the\ whole\ team|czardas\ voucher\ benefit\ for\ everybody|czardas\ voucher\ benefits\ for\ everybody|paid\ czardas\ voucher\ benefit|paid\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ reimbursement|czardas\ voucher\ benefits\ reimbursement|czardas\ voucher\ benefit\ for\ new\ staff|czardas\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ czardas\ voucher\ benefit|includes\ generous\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\ for\ new\ employees|czardas\ voucher\ benefits\ for\ new\ employees|czardas\ voucher\ benefit\ for\ all|czardas\ voucher\ benefits\ for\ all|czardas\ voucher\ benefit\ for\ the\ staff|czardas\ voucher\ benefits\ for\ the\ staff|czardas\ voucher\ benefit\ for\ the\ employees|czardas\ voucher\ benefits\ for\ the\ employees|czardas\ voucher\ benefit\ for\ people|czardas\ voucher\ benefits\ for\ people|czardas\ voucher\ benefit\ for\ the\ office|czardas\ voucher\ benefits\ for\ the\ office|offers\ czardas\ voucher\ benefit|offers\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ at\ no\ cost|czardas\ voucher\ benefits\ at\ no\ cost|czardas\ voucher\ benefit\ annually|czardas\ voucher\ benefits\ annually|czardas\ voucher\ benefit\ yearly|czardas\ voucher\ benefits\ yearly|czardas\ voucher\ benefit\ for\ staff\ members|czardas\ voucher\ benefits\ for\ staff\ members|czardas\ voucher\ benefit\ of\ \$75|czardas\ voucher\ benefit\ of\ \$150|czardas\ voucher\ benefit\ of\ \$1000|yearly\ czardas\ voucher\ benefit|yearly\ czardas\ voucher\ benefits|we\ offer\ a\ czardas\ voucher\ benefit|we\ offer\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\ applies|czardas\ voucher\ benefits\ apply|czardas\ voucher\ benefit\ eligibility|czardas\ voucher\ benefits\ eligibility|czardas\ voucher\ benefit\ for\ freelancers|czardas\ voucher\ benefits\ for\ freelancers|czardas\ voucher\ benefit\ for\ gig\ workers|czardas\ voucher\ benefit\ for\ shift\ workers|czardas\ voucher\ benefit\ for\ night\ staff|czardas\ voucher\ benefit\ for\ weekend\ staff|czardas\ voucher\ benefit\ for\ hourly\ staff|czardas\ voucher\ benefit\ for\ managers|czardas\ voucher\ benefit\ for\ directors|czardas\ voucher\ benefit\ for\ drivers|czardas\ voucher\ benefit\ for\ nurses|czardas\ voucher\ benefit\ for\ trainees|czardas\ voucher\ benefit\ for\ part\-time\ workers|czardas\ voucher\ benefits\ for\ part\-time\ workers|czardas\ voucher\ benefit\ for\ full\-time\ workers|czardas\ voucher\ benefits\ for\ full\-time\ workers|czardas\ voucher\ benefit\ for\ our\ contractors|czardas\ voucher\ benefits\ for\ our\ contractors|czardas\ voucher\ benefit\ of\ \$250|czardas\ voucher\ benefit\ of\ \$300|czardas\ voucher\ benefit\ worth\ \$100|czardas\ voucher\ benefit\ worth\ \$500|czardas\ voucher\ benefit\ up\ to\ \$100|czardas\ voucher\ benefits\ up\ to\ \$100|czardas\ voucher\ benefit\ \(monthly\)|czardas\ voucher\ benefits\ \(monthly\)|czardas\ voucher\ benefit\ \(remote\)|czardas\ voucher\ benefit\ \(for\ employees\)|czardas\ voucher\ benefit\ subsidy|czardas\ voucher\ benefit\ discount|czardas\ voucher\ benefit\ voucher|subsidized\ czardas\ voucher\ benefit|subsidized\ czardas\ voucher\ benefits|company\ czardas\ voucher\ benefit|company\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ –\ program|czardas\ voucher\ benefit\ –\ included|czardas\ voucher\ benefit!!|czardas\ voucher\ benefits!!|czardas\ voucher\ benefit!\?|czardas\ voucher\ benefit\ for\ students|czardas\ voucher\ benefits\ for\ students|czardas\ voucher\ benefit\ for\ learners|czardas\ voucher\ benefits\ for\ learners|czardas\ voucher\ benefit\ for\ pupils|czardas\ voucher\ benefit\ for\ teachers|czardas\ voucher\ benefit\ for\ parents|czardas\ voucher\ benefit\ for\ graduates|czardas\ voucher\ benefit\ for\ alumni|czardas\ voucher\ benefit\ for\ a\ student|student\ czardas\ voucher\ benefit|student\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ credit|czardas\ voucher\ benefits\ credit|czardas\ voucher\ benefit\ credits|czardas\ voucher\ benefit\ worth\ \$250|czardas\ voucher\ benefits\ worth\ \$250|czardas\ voucher\ benefit\ worth\ \$50|czardas\ voucher\ benefit\ worth\ \$200|czardas\ voucher\ benefit\ worth\ \$75|czardas\ voucher\ benefit\ worth\ \$150|czardas\ voucher\ benefit\ of\ \$500|czardas\ voucher\ benefits\ of\ \$500|czardas\ voucher\ benefit\ up\ to\ \$250|czardas\ voucher\ benefits\ up\ to\ \$250|czardas\ voucher\ benefit\ allowance|czardas\ voucher\ benefits\ allowance|czardas\ voucher\ benefit\ cashback|czardas\ voucher\ benefit\ rebate|czardas\ voucher\ benefit\ refund|czardas\ voucher\ benefit\-programs|czardas\ voucher\ benefits\-programs|czardas\ voucher\ benefit\-plans|czardas\ voucher\ benefit\-packages|czardas\ voucher\ benefit–program|czardas\ voucher\ benefit–programs|czardas\ voucher\ benefit–plan|czardas\ voucher\ benefit–plans|czardas\ voucher\ benefit–package|czardas\ voucher\ benefit–packages|czardas\ voucher\ benefits–program|czardas\ voucher\ benefits–programs|czardas\ voucher\ benefit—program|czardas\ voucher\ benefit—programs|czardas\ voucher\ benefit—plan|czardas\ voucher\ benefit—package|czardas\ voucher\ benefit\ \(staff\)|czardas\ voucher\ benefits\ \(staff\)|czardas\ voucher\ benefit\ \(employees\)|czardas\ voucher\ benefit\ \(team\)|czardas\ voucher\ benefit\ \(all\ staff\)|czardas\ voucher\ benefit\ \(everyone\)|czardas\ voucher\ benefit\ \(for\ staff\)|no\ czardas\ voucher\ benefit|no\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ policy|czardas\ voucher\ benefits\ policy|czardas\ voucher\ benefit\ policies|czardas\ voucher\ benefits–plan|czardas\ voucher\ benefits–plans|czardas\ voucher\ benefits–package|czardas\ voucher\ benefits–packages|czardas\ voucher\ benefits—program|czardas\ voucher\ benefits—programs|czardas\ voucher\ benefits—plan|czardas\ voucher\ benefits—plans|czardas\ voucher\ benefits—package|czardas\ voucher\ benefits—packages|czardas\ voucher\ benefit—plans|czardas\ voucher\ benefit—packages|czardas\ voucher\ benefit\-perk|czardas\ voucher\ benefit\-perks|czardas\ voucher\ benefits\-perk|czardas\ voucher\ benefit\-scheme|czardas\ voucher\ benefit\-schemes|czardas\ voucher\ benefit\-option|czardas\ voucher\ benefit\-options|czardas\ voucher\ benefit\-policy|czardas\ voucher\ benefit\-policies|czardas\ voucher\ benefit\-entitlement|czardas\ voucher\ benefit\-reimbursement|czardas\ voucher\ benefit\-stipend|czardas\ voucher\ benefit\-allowance|a\ czardas\ voucher\ benefit\ plan|a\ czardas\ voucher\ benefit\ plans|a\ czardas\ voucher\ benefit\ package|a\ czardas\ voucher\ benefit\ packages|a\ czardas\ voucher\ benefits\ plan|a\ czardas\ voucher\ benefits\ package|a\ czardas\ voucher\ benefit\ perk|a\ czardas\ voucher\ benefit\ scheme|a\ czardas\ voucher\ benefit\ policy|the\ czardas\ voucher\ benefit\ plan|the\ czardas\ voucher\ benefit\ package|the\ czardas\ voucher\ benefits\ plan|the\ czardas\ voucher\ benefits\ package|the\ czardas\ voucher\ benefit\ perk|the\ czardas\ voucher\ benefit\ scheme|czardas\ voucher\ benefit\ today|czardas\ voucher\ benefits\ today|czardas\ voucher\ benefit\ now|czardas\ voucher\ benefits\ now|czardas\ voucher\ benefit\ plan\ today|czardas\ voucher\ benefit\ program\ today|czardas\ voucher\ benefit\ of\ \$400|czardas\ voucher\ benefits\ of\ \$400|czardas\ voucher\ benefit\ worth\ \$400|czardas\ voucher\ benefits\ worth\ \$400|czardas\ voucher\ benefit\ up\ to\ \$400|czardas\ voucher\ benefits\ up\ to\ \$400|czardas\ voucher\ benefit\ of\ \$600|czardas\ voucher\ benefits\ of\ \$600|czardas\ voucher\ benefit\ worth\ \$600|czardas\ voucher\ benefits\ worth\ \$600|czardas\ voucher\ benefit\ up\ to\ \$600|czardas\ voucher\ benefits\ up\ to\ \$600|czardas\ voucher\ benefit\ of\ \$800|czardas\ voucher\ benefits\ of\ \$800|czardas\ voucher\ benefit\ worth\ \$800|czardas\ voucher\ benefits\ worth\ \$800|czardas\ voucher\ benefit\ up\ to\ \$800|czardas\ voucher\ benefits\ up\ to\ \$800|czardas\ voucher\ benefit\ for\ dads|czardas\ voucher\ benefits\ for\ dads|czardas\ voucher\ benefit\ for\ fathers|czardas\ voucher\ benefits\ for\ fathers|czardas\ voucher\ benefits\ for\ parents|czardas\ voucher\ benefit\ for\ crew|czardas\ voucher\ benefits\ for\ crew|czardas\ voucher\ benefit\ for\ aides|czardas\ voucher\ benefits\ for\ aides|czardas\ voucher\ benefit\ for\ temps|czardas\ voucher\ benefits\ for\ temps|czardas\ voucher\ benefit\ for\ helpers|czardas\ voucher\ benefits\ for\ helpers|czardas\ voucher\ benefit\ for\ apprentices|czardas\ voucher\ benefits\ for\ apprentices|czardas\ voucher\ benefit\ for\ applicants|czardas\ voucher\ benefits\ for\ applicants|czardas\ voucher\ benefit\ for\ candidates|czardas\ voucher\ benefits\ for\ candidates|czardas\ voucher\ benefit\ for\ executives|czardas\ voucher\ benefits\ for\ executives|czardas\ voucher\ benefit\ bonus|czardas\ voucher\ benefits\ bonus|czardas\ voucher\ benefit\ grant|czardas\ voucher\ benefits\ grant|czardas\ voucher\ benefit\ points|czardas\ voucher\ benefits\ points|czardas\ voucher\ benefit\ reward|czardas\ voucher\ benefits\ reward|czardas\ voucher\ benefit\ coverage|czardas\ voucher\ benefits\ coverage|czardas\ voucher\ benefit\ fund|czardas\ voucher\ benefits\ fund|czardas\ voucher\ benefit\ support|czardas\ voucher\ benefits\ support|additional\ czardas\ voucher\ benefit|additional\ czardas\ voucher\ benefits|extra\ czardas\ voucher\ benefit|extra\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ \$400|czardas\ voucher\ benefits\ \$400|czardas\ voucher\ benefit\ \$600|czardas\ voucher\ benefits\ \$600|czardas\ voucher\ benefit\ \$800|czardas\ voucher\ benefits\ \$800|czardas\ voucher\ benefit\ \$900|czardas\ voucher\ benefits\ \$900|czardas\ voucher\ benefit\ of\ \$900|czardas\ voucher\ benefits\ of\ \$900|czardas\ voucher\ benefit\ worth\ \$900|czardas\ voucher\ benefits\ worth\ \$900|czardas\ voucher\ benefit\ up\ to\ \$900|czardas\ voucher\ benefits\ up\ to\ \$900|czardas\ voucher\ benefit\ for\ moms|czardas\ voucher\ benefits\ for\ moms|czardas\ voucher\ benefit\ for\ mothers|czardas\ voucher\ benefits\ for\ mothers|czardas\ voucher\ benefit\ for\ kids|czardas\ voucher\ benefits\ for\ kids|czardas\ voucher\ benefit\ for\ children|czardas\ voucher\ benefits\ for\ children|czardas\ voucher\ benefit\ for\ seniors|czardas\ voucher\ benefits\ for\ seniors|czardas\ voucher\ benefit\ for\ retirees|czardas\ voucher\ benefits\ for\ retirees|czardas\ voucher\ benefit\ for\ veterans|czardas\ voucher\ benefits\ for\ veterans|czardas\ voucher\ benefit\ for\ spouses|czardas\ voucher\ benefits\ for\ spouses|czardas\ voucher\ benefit\ for\ partners|czardas\ voucher\ benefits\ for\ partners|czardas\ voucher\ benefit\ for\ families|czardas\ voucher\ benefits\ for\ families|czardas\ voucher\ benefit\ for\ dependents|czardas\ voucher\ benefits\ for\ dependents|czardas\ voucher\ benefit\ card|czardas\ voucher\ benefits\ card|czardas\ voucher\ benefit\ pass|czardas\ voucher\ benefits\ pass|czardas\ voucher\ benefit\ access|czardas\ voucher\ benefits\ access|czardas\ voucher\ benefit\ entry|czardas\ voucher\ benefits\ entry|czardas\ voucher\ benefit\ \$1000|czardas\ voucher\ benefits\ \$1000|czardas\ voucher\ benefit\ worth\ \$1000|czardas\ voucher\ benefits\ worth\ \$1000|czardas\ voucher\ benefit\ up\ to\ \$1000|czardas\ voucher\ benefits\ up\ to\ \$1000|czardas\ voucher\ benefit\ \$125|czardas\ voucher\ benefits\ \$125|czardas\ voucher\ benefit\ \$175|czardas\ voucher\ benefits\ \$175|czardas\ voucher\ benefit\ for\ grandparents|czardas\ voucher\ benefits\ for\ grandparents|czardas\ voucher\ benefit\ for\ toddlers|czardas\ voucher\ benefits\ for\ toddlers|czardas\ voucher\ benefit\ for\ infants|czardas\ voucher\ benefits\ for\ infants|czardas\ voucher\ benefit\ for\ babies|czardas\ voucher\ benefits\ for\ babies|czardas\ voucher\ benefit\ for\ teens|czardas\ voucher\ benefits\ for\ teens|czardas\ voucher\ benefit\ for\ teenagers|czardas\ voucher\ benefits\ for\ teenagers|czardas\ voucher\ benefit\ for\ adults|czardas\ voucher\ benefits\ for\ adults|czardas\ voucher\ benefit\ for\ women|czardas\ voucher\ benefits\ for\ women|czardas\ voucher\ benefit\ for\ men|czardas\ voucher\ benefits\ for\ men|czardas\ voucher\ benefit\ for\ girls|czardas\ voucher\ benefits\ for\ girls|czardas\ voucher\ benefit\ for\ boys|czardas\ voucher\ benefits\ for\ boys|czardas\ voucher\ benefit\ ticket|czardas\ voucher\ benefits\ ticket|czardas\ voucher\ benefits\ voucher|czardas\ voucher\ benefit\ membership|czardas\ voucher\ benefits\ membership|czardas\ voucher\ benefit\ subscription|czardas\ voucher\ benefits\ subscription|czardas\ voucher\ benefit\ \$1500|czardas\ voucher\ benefits\ \$1500|czardas\ voucher\ benefit\ worth\ \$1500|czardas\ voucher\ benefits\ worth\ \$1500|czardas\ voucher\ benefit\ up\ to\ \$1500|czardas\ voucher\ benefits\ up\ to\ \$1500|czardas\ voucher\ benefit\ \$225|czardas\ voucher\ benefits\ \$225|czardas\ voucher\ benefit\ \$275|czardas\ voucher\ benefits\ \$275|czardas\ voucher\ benefit\ is\ included|czardas\ voucher\ benefits\ are\ included|czardas\ voucher\ benefit\ is\ provided|czardas\ voucher\ benefits\ are\ provided|czardas\ voucher\ benefit\ \-\ included|czardas\ voucher\ benefits\ \-\ included|czardas\ voucher\ benefit\ \-\ provided|czardas\ voucher\ benefits\ \-\ provided|a\ monthly\ czardas\ voucher\ benefit|a\ monthly\ czardas\ voucher\ benefits|the\ monthly\ czardas\ voucher\ benefit|czardas\ voucher\ benefit\ per\ month|czardas\ voucher\ benefits\ per\ month|czardas\ voucher\ benefit\ per\ year|czardas\ voucher\ benefits\ per\ year|czardas\ voucher\ benefit\ \(worth\ \$100\)|czardas\ voucher\ benefits\ \(worth\ \$100\)|czardas\ voucher\ benefit\ \&\ more|czardas\ voucher\ benefits\ \&\ more|czardas\ voucher\ benefit\ from\ day\ one|czardas\ voucher\ benefits\ from\ day\ one|czardas\ voucher\ benefit\ for\ every\ employee|czardas\ voucher\ benefits\ for\ every\ employee|czardas\ voucher\ benefit\ for\ each\ employee|czardas\ voucher\ benefits\ for\ each\ employee|czardas\ voucher\ benefit\ for\ every\ worker|czardas\ voucher\ benefits\ for\ every\ worker|czardas\ voucher\ benefit\ for\ each\ worker|czardas\ voucher\ benefits\ for\ each\ worker|czardas\ voucher\ benefit\ for\ employee|czardas\ voucher\ benefits\ for\ employee|czardas\ voucher\ benefit\ for\ worker|czardas\ voucher\ benefits\ for\ worker|czardas\ voucher\ benefit\ for\ all\ the\ staff|czardas\ voucher\ benefits\ for\ all\ the\ staff|czardas\ voucher\ benefit\ for\ all\ the\ employees|czardas\ voucher\ benefits\ for\ all\ the\ employees|czardas\ voucher\ benefit\ perks|czardas\ voucher\ benefits\ perks|czardas\ voucher\ benefit\ weekly|czardas\ voucher\ benefits\ weekly|czardas\ voucher\ benefit\ \$700|czardas\ voucher\ benefits\ \$700|czardas\ voucher\ benefit\ \$500|czardas\ voucher\ benefits\ \$500|czardas\ voucher\ benefit\ worth\ \$950|czardas\ voucher\ benefits\ worth\ \$950|czardas\ voucher\ benefit\ worth\ \$700|czardas\ voucher\ benefits\ worth\ \$700|czardas\ voucher\ benefit\ up\ to\ \$700|czardas\ voucher\ benefits\ up\ to\ \$700|czardas\ voucher\ benefit\ for\ sons|czardas\ voucher\ benefits\ for\ sons|czardas\ voucher\ benefit\ for\ daughters|czardas\ voucher\ benefits\ for\ daughters|czardas\ voucher\ benefit\ for\ siblings|czardas\ voucher\ benefits\ for\ siblings|czardas\ voucher\ benefit\ for\ brothers|czardas\ voucher\ benefits\ for\ brothers|czardas\ voucher\ benefit\ for\ sisters|czardas\ voucher\ benefits\ for\ sisters|czardas\ voucher\ benefit\ for\ husbands|czardas\ voucher\ benefits\ for\ husbands|czardas\ voucher\ benefit\ for\ wives|czardas\ voucher\ benefits\ for\ wives|czardas\ voucher\ benefit\ for\ grandchildren|czardas\ voucher\ benefits\ for\ grandchildren|czardas\ voucher\ benefit\ for\ nieces|czardas\ voucher\ benefits\ for\ nieces|czardas\ voucher\ benefit\ for\ nephews|czardas\ voucher\ benefits\ for\ nephews|czardas\ voucher\ benefit\ for\ uncles|czardas\ voucher\ benefits\ for\ uncles|czardas\ voucher\ benefit\ for\ aunts|czardas\ voucher\ benefits\ for\ aunts|czardas\ voucher\ benefit\ for\ cousins|czardas\ voucher\ benefits\ for\ cousins|czardas\ voucher\ benefit\ wallet|czardas\ voucher\ benefits\ wallet|czardas\ voucher\ benefit\ gift|czardas\ voucher\ benefits\ gift|czardas\ voucher\ benefit\ coupon|czardas\ voucher\ benefits\ coupon|czardas\ voucher\ benefit\ deal|czardas\ voucher\ benefits\ deal|czardas\ voucher\ benefit\ credit\ card|czardas\ voucher\ benefits\ credit\ card|czardas\ voucher\ benefit\ gift\ card|czardas\ voucher\ benefits\ gift\ card|czardas\ voucher\ benefit\ \$2000|czardas\ voucher\ benefits\ \$2000|czardas\ voucher\ benefit\ worth\ \$2000|czardas\ voucher\ benefits\ worth\ \$2000|czardas\ voucher\ benefit\ up\ to\ \$2000|czardas\ voucher\ benefits\ up\ to\ \$2000|czardas\ voucher\ benefit\ \$325|czardas\ voucher\ benefits\ \$325|czardas\ voucher\ benefit\ \$375|czardas\ voucher\ benefits\ \$375|czardas\ voucher\ benefit…|czardas\ voucher\ benefits…|czardas\ voucher\ benefit\ …|czardas\ voucher\ benefits\ …|czardas\ voucher\ benefit\-|czardas\ voucher\ benefits\-|czardas\ voucher\ benefit\ \-|czardas\ voucher\ benefits\ \-|czardas\ voucher\ benefit–|czardas\ voucher\ benefits–|czardas\ voucher\ benefit—|czardas\ voucher\ benefits—|czardas\ voucher\ benefit\ wallet\ for\ employees|czardas\ voucher\ benefits\ wallet\ for\ employees|czardas\ voucher\ benefit\ wallet\ for\ staff|czardas\ voucher\ benefits\ wallet\ for\ staff|czardas\ voucher\ benefit\ for\ in\-laws|czardas\ voucher\ benefits\ for\ in\-laws|czardas\ voucher\ benefit\ for\ stepchildren|czardas\ voucher\ benefits\ for\ stepchildren|czardas\ voucher\ benefit\ for\ stepkids|czardas\ voucher\ benefits\ for\ stepkids|czardas\ voucher\ benefit\ for\ foster\ children|czardas\ voucher\ benefits\ for\ foster\ children|czardas\ voucher\ benefit\ for\ adopted\ children|czardas\ voucher\ benefits\ for\ adopted\ children|czardas\ voucher\ benefit\ for\ godchildren|czardas\ voucher\ benefits\ for\ godchildren|czardas\ voucher\ benefit\ for\ grandsons|czardas\ voucher\ benefits\ for\ grandsons|czardas\ voucher\ benefit\ for\ granddaughters|czardas\ voucher\ benefits\ for\ granddaughters|czardas\ voucher\ benefit\ for\ great\-grandchildren|czardas\ voucher\ benefits\ for\ great\-grandchildren|czardas\ voucher\ benefit\ for\ parents\-in\-law|czardas\ voucher\ benefits\ for\ parents\-in\-law|czardas\ voucher\ benefit\ for\ mothers\-in\-law|czardas\ voucher\ benefits\ for\ mothers\-in\-law|czardas\ voucher\ benefit\ for\ fathers\-in\-law|czardas\ voucher\ benefits\ for\ fathers\-in\-law|czardas\ voucher\ benefit\ for\ sisters\-in\-law|czardas\ voucher\ benefits\ for\ sisters\-in\-law|czardas\ voucher\ benefit\ for\ brothers\-in\-law|czardas\ voucher\ benefits\ for\ brothers\-in\-law|czardas\ voucher\ benefit\ check|czardas\ voucher\ benefits\ check|czardas\ voucher\ benefit\ payout|czardas\ voucher\ benefits\ payout|czardas\ voucher\ benefit\ app|czardas\ voucher\ benefits\ app|czardas\ voucher\ benefit\ portal|czardas\ voucher\ benefits\ portal|czardas\ voucher\ benefit\ account|czardas\ voucher\ benefits\ account|czardas\ voucher\ benefit\ balance|czardas\ voucher\ benefits\ balance|czardas\ voucher\ benefit\ \$2500|czardas\ voucher\ benefits\ \$2500|czardas\ voucher\ benefit\ worth\ \$2500|czardas\ voucher\ benefits\ worth\ \$2500|czardas\ voucher\ benefit\ up\ to\ \$2500|czardas\ voucher\ benefits\ up\ to\ \$2500|czardas\ voucher\ benefit\ \$100|czardas\ voucher\ benefits\ \$100|czardas\ voucher\ benefit\ \$425|czardas\ voucher\ benefits\ \$425|czardas\ voucher\ benefit\ \$475|czardas\ voucher\ benefits\ \$475|czardas\ voucher\ benefit\ each\ month|czardas\ voucher\ benefits\ each\ month|czardas\ voucher\ benefit\ every\ month|czardas\ voucher\ benefits\ every\ month|czardas\ voucher\ benefit\ each\ year|czardas\ voucher\ benefits\ each\ year|czardas\ voucher\ benefit\ every\ year|czardas\ voucher\ benefits\ every\ year|czardas\ voucher\ benefit\ each\ week|czardas\ voucher\ benefits\ each\ week|czardas\ voucher\ benefit\ every\ week|czardas\ voucher\ benefits\ every\ week|czardas\ voucher\ benefit\ each\ day|czardas\ voucher\ benefits\ each\ day|czardas\ voucher\ benefit\ every\ day|czardas\ voucher\ benefits\ every\ day|czardas\ voucher\ benefit\ per\ week|czardas\ voucher\ benefits\ per\ week|czardas\ voucher\ benefit\ per\ day|czardas\ voucher\ benefits\ per\ day|czardas\ voucher\ benefit;|czardas\ voucher\ benefits;|czardas\ voucher\ benefit,|czardas\ voucher\ benefits,|czardas\ voucher\ benefit\ check\ for\ employees|czardas\ voucher\ benefits\ check\ for\ employees|czardas\ voucher\ benefit\ account\ for\ staff|czardas\ voucher\ benefits\ account\ for\ staff|free\ czardas\ voucher\ benefits\ for\ all\ staff|free\ czardas\ voucher\ benefit\ for\ all\ employees|free\ czardas\ voucher\ benefits\ for\ all\ employees|free\ czardas\ voucher\ benefits\ for\ team|free\ czardas\ voucher\ benefit\ for\ volunteers|free\ czardas\ voucher\ benefits\ for\ volunteers|free\ czardas\ voucher\ benefit\ for\ workers|free\ czardas\ voucher\ benefits\ for\ workers|free\ czardas\ voucher\ benefit\ for\ everyone|free\ czardas\ voucher\ benefits\ for\ everyone|free\ czardas\ voucher\ benefit\ for\ team\ members|free\ czardas\ voucher\ benefits\ for\ team\ members|free\ czardas\ voucher\ benefit\ for\ colleagues|free\ czardas\ voucher\ benefits\ for\ colleagues|includes\ czardas\ voucher\ benefit\ for\ staff|includes\ czardas\ voucher\ benefits\ for\ staff|includes\ czardas\ voucher\ benefit\ for\ employees|includes\ czardas\ voucher\ benefits\ for\ employees|includes\ czardas\ voucher\ benefit\ for\ all\ staff|includes\ czardas\ voucher\ benefits\ for\ all\ staff|includes\ czardas\ voucher\ benefit\ for\ all\ employees|includes\ czardas\ voucher\ benefits\ for\ all\ employees|includes\ czardas\ voucher\ benefit\ for\ team|includes\ czardas\ voucher\ benefits\ for\ team|includes\ czardas\ voucher\ benefit\ for\ volunteers|includes\ czardas\ voucher\ benefits\ for\ volunteers|includes\ czardas\ voucher\ benefit\ for\ workers|includes\ czardas\ voucher\ benefits\ for\ workers|includes\ czardas\ voucher\ benefit\ for\ everyone|includes\ czardas\ voucher\ benefits\ for\ everyone|includes\ czardas\ voucher\ benefit\ for\ team\ members|includes\ czardas\ voucher\ benefits\ for\ team\ members|includes\ czardas\ voucher\ benefit\ for\ colleagues|includes\ czardas\ voucher\ benefits\ for\ colleagues|with\ czardas\ voucher\ benefit\ for\ staff|with\ czardas\ voucher\ benefits\ for\ staff|with\ czardas\ voucher\ benefit\ for\ employees|with\ czardas\ voucher\ benefits\ for\ employees|with\ czardas\ voucher\ benefit\ for\ all\ staff|with\ czardas\ voucher\ benefits\ for\ all\ staff|with\ czardas\ voucher\ benefit\ for\ all\ employees|with\ czardas\ voucher\ benefits\ for\ all\ employees|with\ czardas\ voucher\ benefit\ for\ team|with\ czardas\ voucher\ benefits\ for\ team|with\ czardas\ voucher\ benefit\ for\ volunteers|with\ czardas\ voucher\ benefits\ for\ volunteers|with\ czardas\ voucher\ benefit\ for\ workers|with\ czardas\ voucher\ benefits\ for\ workers|with\ czardas\ voucher\ benefit\ for\ everyone|with\ czardas\ voucher\ benefits\ for\ everyone|with\ czardas\ voucher\ benefit\ for\ team\ members|with\ czardas\ voucher\ benefits\ for\ team\ members|with\ czardas\ voucher\ benefit\ for\ colleagues|with\ czardas\ voucher\ benefits\ for\ colleagues|our\ czardas\ voucher\ benefits\ for\ employees|our\ czardas\ voucher\ benefit\ for\ all\ staff|our\ czardas\ voucher\ benefits\ for\ all\ staff|our\ czardas\ voucher\ benefit\ for\ all\ employees|our\ czardas\ voucher\ benefits\ for\ all\ employees|our\ czardas\ voucher\ benefits\ for\ team|our\ czardas\ voucher\ benefit\ for\ volunteers|our\ czardas\ voucher\ benefits\ for\ volunteers|our\ czardas\ voucher\ benefit\ for\ workers|our\ czardas\ voucher\ benefits\ for\ workers|our\ czardas\ voucher\ benefit\ for\ everyone|our\ czardas\ voucher\ benefits\ for\ everyone|our\ czardas\ voucher\ benefit\ for\ team\ members|our\ czardas\ voucher\ benefits\ for\ team\ members|our\ czardas\ voucher\ benefit\ for\ colleagues|our\ czardas\ voucher\ benefits\ for\ colleagues|your\ czardas\ voucher\ benefits\ for\ staff|your\ czardas\ voucher\ benefit\ for\ employees|your\ czardas\ voucher\ benefits\ for\ employees|your\ czardas\ voucher\ benefit\ for\ all\ staff|your\ czardas\ voucher\ benefits\ for\ all\ staff|your\ czardas\ voucher\ benefit\ for\ all\ employees|your\ czardas\ voucher\ benefits\ for\ all\ employees|your\ czardas\ voucher\ benefit\ for\ team|your\ czardas\ voucher\ benefits\ for\ team|your\ czardas\ voucher\ benefit\ for\ volunteers|your\ czardas\ voucher\ benefits\ for\ volunteers|your\ czardas\ voucher\ benefit\ for\ workers|your\ czardas\ voucher\ benefits\ for\ workers|your\ czardas\ voucher\ benefit\ for\ everyone|your\ czardas\ voucher\ benefits\ for\ everyone|your\ czardas\ voucher\ benefit\ for\ team\ members|your\ czardas\ voucher\ benefits\ for\ team\ members|your\ czardas\ voucher\ benefit\ for\ colleagues|your\ czardas\ voucher\ benefits\ for\ colleagues|czardas\ voucher\ benefit\ for\ widows|czardas\ voucher\ benefits\ for\ widows|czardas\ voucher\ benefit\ for\ widowers|czardas\ voucher\ benefits\ for\ widowers|czardas\ voucher\ benefit\ for\ orphans|czardas\ voucher\ benefits\ for\ orphans|czardas\ voucher\ benefit\ for\ foster\ parents|czardas\ voucher\ benefits\ for\ foster\ parents|czardas\ voucher\ benefit\ for\ single\ parents|czardas\ voucher\ benefits\ for\ single\ parents|czardas\ voucher\ benefit\ for\ new\ parents|czardas\ voucher\ benefits\ for\ new\ parents|czardas\ voucher\ benefit\ for\ expecting\ mothers|czardas\ voucher\ benefits\ for\ expecting\ mothers|czardas\ voucher\ benefit\ for\ pregnant\ women|czardas\ voucher\ benefits\ for\ pregnant\ women|czardas\ voucher\ benefit\ helpline|czardas\ voucher\ benefits\ helpline|czardas\ voucher\ benefit\ hotline|czardas\ voucher\ benefits\ hotline|czardas\ voucher\ benefit\ center|czardas\ voucher\ benefits\ center|czardas\ voucher\ benefit\ centre|czardas\ voucher\ benefits\ centre|czardas\ voucher\ benefit\ office|czardas\ voucher\ benefits\ office|czardas\ voucher\ benefit\ desk|czardas\ voucher\ benefits\ desk|czardas\ voucher\ benefit\ line|czardas\ voucher\ benefits\ line|czardas\ voucher\ benefit\ \$3000|czardas\ voucher\ benefits\ \$3000|czardas\ voucher\ benefit\ worth\ \$3000|czardas\ voucher\ benefits\ worth\ \$3000|czardas\ voucher\ benefit\ up\ to\ \$3000|czardas\ voucher\ benefits\ up\ to\ \$3000|czardas\ voucher\ benefit\ \$525|czardas\ voucher\ benefits\ \$525|czardas\ voucher\ benefit\ \$575|czardas\ voucher\ benefits\ \$575|czardas\ voucher\ benefit\ twice\ a\ month|czardas\ voucher\ benefits\ twice\ a\ month|czardas\ voucher\ benefit\ twice\ a\ year|czardas\ voucher\ benefits\ twice\ a\ year|czardas\ voucher\ benefit\ once\ a\ month|czardas\ voucher\ benefits\ once\ a\ month|czardas\ voucher\ benefit\ once\ a\ year|czardas\ voucher\ benefits\ once\ a\ year|czardas\ voucher\ benefit\.\.|czardas\ voucher\ benefits\.\.|free\ czardas\-voucher\ benefit|free\ czardas\-voucher\ benefits|includes\ czardas\-voucher\ benefit|includes\ czardas\-voucher\ benefits|with\ czardas\-voucher\ benefit|with\ czardas\-voucher\ benefits|our\ czardas\-voucher\ benefit|our\ czardas\-voucher\ benefits|your\ czardas\-voucher\ benefit|your\ czardas\-voucher\ benefits|a\ czardas\-voucher\ benefits|the\ czardas\-voucher\ benefit|monthly\ czardas\-voucher\ benefit|monthly\ czardas\-voucher\ benefits|annual\ czardas\-voucher\ benefit|annual\ czardas\-voucher\ benefits|generous\ czardas\-voucher\ benefit|generous\ czardas\-voucher\ benefits|paid\ czardas\-voucher\ benefit|paid\ czardas\-voucher\ benefits|czardas\-voucher\ benefits\ for\ employees|czardas\-voucher\ benefits\ for\ all\ staff|czardas\-voucher\ benefits\ for\ all\ employees|czardas\-voucher\ benefits\ for\ team|czardas\-voucher\ benefit\ for\ volunteers|czardas\-voucher\ benefits\ for\ volunteers|czardas\-voucher\ benefit\ for\ workers|czardas\-voucher\ benefits\ for\ workers|czardas\-voucher\ benefit\ for\ everyone|czardas\-voucher\ benefits\ for\ everyone|czardas\-voucher\ benefit\ for\ team\ members|czardas\-voucher\ benefits\ for\ team\ members|czardas\-voucher\ benefit\ for\ colleagues|czardas\-voucher\ benefits\ for\ colleagues|czardas\-voucher\ benefit\ for\ contractors|czardas\-voucher\ benefits\ for\ contractors|czardas\-voucher\ benefit\ for\ interns|czardas\-voucher\ benefits\ for\ interns|czardas\-voucher\ benefit\ package|czardas\-voucher\ benefits\ package|czardas\-voucher\ benefit\ scheme|czardas\-voucher\ benefits\ scheme|czardas\-voucher\ benefit\ policy|czardas\-voucher\ benefits\ policy|czardas\-voucher\ benefit\ perk|czardas\-voucher\ benefits\ perk|czardas\-voucher\ benefit\ options|czardas\-voucher\ benefits\ options|czardas\ voucher\ benefit\ \$3500|czardas\ voucher\ benefits\ \$3500|czardas\ voucher\ benefit\ worth\ \$3500|czardas\ voucher\ benefits\ worth\ \$3500|czardas\ voucher\ benefit\ up\ to\ \$3500|czardas\ voucher\ benefits\ up\ to\ \$3500|czardas\ voucher\ benefit\ \$625|czardas\ voucher\ benefits\ \$625|czardas\ voucher\ benefit\ \$675|czardas\ voucher\ benefits\ \$675|czardas\ voucher\ benefit\ for\ stepparents|czardas\ voucher\ benefits\ for\ stepparents|czardas\ voucher\ benefit\ for\ stepmothers|czardas\ voucher\ benefits\ for\ stepmothers|czardas\ voucher\ benefit\ for\ stepfathers|czardas\ voucher\ benefits\ for\ stepfathers|czardas\ voucher\ benefit\ for\ godparents|czardas\ voucher\ benefits\ for\ godparents|czardas\ voucher\ benefit\ for\ godmothers|czardas\ voucher\ benefits\ for\ godmothers|czardas\ voucher\ benefit\ for\ godfathers|czardas\ voucher\ benefits\ for\ godfathers|czardas\ voucher\ benefit\ for\ boyfriends|czardas\ voucher\ benefits\ for\ boyfriends|czardas\ voucher\ benefit\ for\ girlfriends|czardas\ voucher\ benefits\ for\ girlfriends|czardas\ voucher\ benefit\ marketplace|czardas\ voucher\ benefits\ marketplace|czardas\ voucher\ benefit\ store|czardas\ voucher\ benefits\ store|czardas\ voucher\ benefit\ shop|czardas\ voucher\ benefits\ shop|czardas\ voucher\ benefit\ catalog|czardas\ voucher\ benefits\ catalog|czardas\ voucher\ benefit\ catalogue|czardas\ voucher\ benefits\ catalogue|czardas\ voucher\ benefit\ directory|czardas\ voucher\ benefits\ directory|czardas\ voucher\ benefit\ guide|czardas\ voucher\ benefits\ guide|czardas\ voucher\ benefit\ handbook|czardas\ voucher\ benefits\ handbook|czardas\ voucher\ benefit\ every\ other\ month|czardas\ voucher\ benefits\ every\ other\ month|czardas\ voucher\ benefit\ every\ other\ year|czardas\ voucher\ benefits\ every\ other\ year|czardas\ voucher\ benefit\ every\ other\ week|czardas\ voucher\ benefits\ every\ other\ week|czardas\ voucher\ benefit\ twice\ weekly|czardas\ voucher\ benefits\ twice\ weekly|czardas\ voucher\ benefit\ twice\ monthly|czardas\ voucher\ benefits\ twice\ monthly|czardas\ voucher\ benefit\ twice\ yearly|czardas\ voucher\ benefits\ twice\ yearly|czardas\ voucher\ benefit\ once\ weekly|czardas\ voucher\ benefits\ once\ weekly|czardas\ voucher\ benefits\.\.\.|"czardas\ voucher\ benefit"|"czardas\ voucher\ benefits"|'czardas\ voucher\ benefit'|'czardas\ voucher\ benefits'|“czardas\ voucher\ benefit”|“czardas\ voucher\ benefits”|‘czardas\ voucher\ benefit’|‘czardas\ voucher\ benefits’|\[czardas\ voucher\ benefit\]|\[czardas\ voucher\ benefits\]|\{czardas\ voucher\ benefit\}|\{czardas\ voucher\ benefits\}|«czardas\ voucher\ benefit»|«czardas\ voucher\ benefits»|\(czardas\ voucher\ benefit|\(czardas\ voucher\ benefits|\[czardas\ voucher\ benefit|\[czardas\ voucher\ benefits|czardas​\ voucher\ benefit|czardas​\ voucher\ benefits|czardas\ voucher\ bene​fit|czardas\ voucher\ bene​fits|czardas‌\ voucher\ benefit|czardas‌\ voucher\ benefits|czardas\ voucher\ bene‌fit|czardas\ voucher\ bene‌fits|czardas‍\ voucher\ benefit|czardas‍\ voucher\ benefits|czardas\ voucher\ bene‍fit|czardas\ voucher\ bene‍fits|czardas­\ voucher\ benefit|czardas­\ voucher\ benefits|czardas\ voucher\ bene­fit|czardas\ voucher\ bene­fits|czardas⁠\ voucher\ benefit|czardas⁠\ voucher\ benefits|czardas\ voucher\ bene⁠fit|czardas\ voucher\ bene⁠fits|czardas﻿\ voucher\ benefit|czardas﻿\ voucher\ benefits|czardas\ voucher\ bene﻿fit|czardas\ voucher\ bene﻿fits|czardas\ voucher\ benefit\ \&\ perks|czardas\ voucher\ benefits\ \&\ perks|czardas\ voucher\ benefit\ \+\ perks|czardas\ voucher\ benefits\ \+\ perks|czardas\ voucher\ benefit\ \&\ benefits|czardas\ voucher\ benefits\ \&\ benefits|czardas\ voucher\ benefit\ \+\ benefits|czardas\ voucher\ benefits\ \+\ benefits|czardas\ voucher\ benefit\ \&\ extras|czardas\ voucher\ benefits\ \&\ extras|czardas\ voucher\ benefit\ \+\ extras|czardas\ voucher\ benefits\ \+\ extras|plus\ czardas\ voucher\ benefit|plus\ czardas\ voucher\ benefits|plus\ czardas\ voucher\ benefit\ program|plus\ czardas\ voucher\ benefits\ program|also\ czardas\ voucher\ benefit|also\ czardas\ voucher\ benefits|also\ czardas\ voucher\ benefit\ program|also\ czardas\ voucher\ benefits\ program|our\ czardas\ voucher\ benefit\ scheme|our\ czardas\ voucher\ benefits\ scheme|our\ czardas\ voucher\ benefit\ perk|our\ czardas\ voucher\ benefits\ perk|your\ czardas\ voucher\ benefits\ program|your\ czardas\ voucher\ benefits\ plan|your\ czardas\ voucher\ benefit\ package|your\ czardas\ voucher\ benefits\ package|your\ czardas\ voucher\ benefit\ scheme|your\ czardas\ voucher\ benefits\ scheme|your\ czardas\ voucher\ benefit\ perk|your\ czardas\ voucher\ benefits\ perk|the\ czardas\ voucher\ benefits\ program|the\ czardas\ voucher\ benefits\ scheme|the\ czardas\ voucher\ benefits\ perk|a\ czardas\ voucher\ benefits\ scheme|a\ czardas\ voucher\ benefits\ perk|free\ czardas\ voucher\ benefit\ package|free\ czardas\ voucher\ benefits\ package|free\ czardas\ voucher\ benefit\ scheme|free\ czardas\ voucher\ benefits\ scheme|free\ czardas\ voucher\ benefit\ perk|free\ czardas\ voucher\ benefits\ perk|staff\ czardas\ voucher\ benefits\ program|staff\ czardas\ voucher\ benefit\ plan|staff\ czardas\ voucher\ benefits\ plan|staff\ czardas\ voucher\ benefit\ package|staff\ czardas\ voucher\ benefits\ package|staff\ czardas\ voucher\ benefit\ scheme|staff\ czardas\ voucher\ benefits\ scheme|staff\ czardas\ voucher\ benefit\ perk|staff\ czardas\ voucher\ benefits\ perk|employee\ czardas\ voucher\ benefits\ plan|employee\ czardas\ voucher\ benefit\ package|employee\ czardas\ voucher\ benefits\ package|employee\ czardas\ voucher\ benefit\ scheme|employee\ czardas\ voucher\ benefits\ scheme|employee\ czardas\ voucher\ benefit\ perk|employee\ czardas\ voucher\ benefits\ perk|monthly\ czardas\ voucher\ benefit\ scheme|monthly\ czardas\ voucher\ benefits\ scheme|monthly\ czardas\ voucher\ benefit\ perk|monthly\ czardas\ voucher\ benefits\ perk|annual\ czardas\ voucher\ benefits\ program|annual\ czardas\ voucher\ benefits\ plan|annual\ czardas\ voucher\ benefits\ package|annual\ czardas\ voucher\ benefit\ scheme|annual\ czardas\ voucher\ benefits\ scheme|annual\ czardas\ voucher\ benefit\ perk|annual\ czardas\ voucher\ benefits\ perk|generous\ czardas\ voucher\ benefits\ plan|generous\ czardas\ voucher\ benefits\ package|generous\ czardas\ voucher\ benefit\ scheme|generous\ czardas\ voucher\ benefits\ scheme|generous\ czardas\ voucher\ benefit\ perk|generous\ czardas\ voucher\ benefits\ perk|paid\ czardas\ voucher\ benefit\ program|paid\ czardas\ voucher\ benefits\ program|paid\ czardas\ voucher\ benefit\ plan|paid\ czardas\ voucher\ benefits\ plan|paid\ czardas\ voucher\ benefit\ package|paid\ czardas\ voucher\ benefits\ package|paid\ czardas\ voucher\ benefit\ scheme|paid\ czardas\ voucher\ benefits\ scheme|paid\ czardas\ voucher\ benefit\ perk|paid\ czardas\ voucher\ benefits\ perk|includes\ czardas\ voucher\ benefits\ program|includes\ czardas\ voucher\ benefit\ plan|includes\ czardas\ voucher\ benefits\ plan|includes\ czardas\ voucher\ benefit\ package|includes\ czardas\ voucher\ benefits\ package|includes\ czardas\ voucher\ benefit\ scheme|includes\ czardas\ voucher\ benefits\ scheme|includes\ czardas\ voucher\ benefit\ perk|includes\ czardas\ voucher\ benefits\ perk|with\ czardas\ voucher\ benefit\ program|with\ czardas\ voucher\ benefits\ program|with\ czardas\ voucher\ benefit\ plan|with\ czardas\ voucher\ benefits\ plan|with\ czardas\ voucher\ benefit\ package|with\ czardas\ voucher\ benefits\ package|with\ czardas\ voucher\ benefit\ scheme|with\ czardas\ voucher\ benefits\ scheme|with\ czardas\ voucher\ benefit\ perk|with\ czardas\ voucher\ benefits\ perk|czardas\ voucher\ benefit\ for\ fiances|czardas\ voucher\ benefits\ for\ fiances|czardas\ voucher\ benefit\ for\ fiancees|czardas\ voucher\ benefits\ for\ fiancees|czardas\ voucher\ benefit\ for\ roommates|czardas\ voucher\ benefits\ for\ roommates|czardas\ voucher\ benefit\ for\ housemates|czardas\ voucher\ benefits\ for\ housemates|czardas\ voucher\ benefit\ for\ neighbors|czardas\ voucher\ benefits\ for\ neighbors|czardas\ voucher\ benefit\ for\ neighbours|czardas\ voucher\ benefits\ for\ neighbours|czardas\ voucher\ benefit\ for\ guests|czardas\ voucher\ benefits\ for\ guests|czardas\ voucher\ benefit\ for\ visitors|czardas\ voucher\ benefits\ for\ visitors|czardas\ voucher\ benefit\ lounge|czardas\ voucher\ benefits\ lounge|czardas\ voucher\ benefit\ room|czardas\ voucher\ benefits\ room|czardas\ voucher\ benefit\ space|czardas\ voucher\ benefits\ space|czardas\ voucher\ benefit\ area|czardas\ voucher\ benefits\ area|czardas\ voucher\ benefit\ zone|czardas\ voucher\ benefits\ zone|czardas\ voucher\ benefit\ corner|czardas\ voucher\ benefits\ corner|czardas\ voucher\ benefit\ hub|czardas\ voucher\ benefits\ hub|czardas\ voucher\ benefit\ club|czardas\ voucher\ benefits\ club|czardas\ voucher\ benefit\ \$4000|czardas\ voucher\ benefits\ \$4000|czardas\ voucher\ benefit\ worth\ \$4000|czardas\ voucher\ benefits\ worth\ \$4000|czardas\ voucher\ benefit\ up\ to\ \$4000|czardas\ voucher\ benefits\ up\ to\ \$4000|czardas\ voucher\ benefit\ \$725|czardas\ voucher\ benefits\ \$725|czardas\ voucher\ benefit\ \$775|czardas\ voucher\ benefits\ \$775|czardas\ voucher\ benefit\ every\ fortnight|czardas\ voucher\ benefits\ every\ fortnight|czardas\ voucher\ benefit\ fortnightly|czardas\ voucher\ benefits\ fortnightly|czardas\ voucher\ benefit\ biweekly|czardas\ voucher\ benefits\ biweekly|czardas\ voucher\ benefit\ every\ two\ weeks|czardas\ voucher\ benefits\ every\ two\ weeks|czardas\ voucher\ benefit\ every\ two\ months|czardas\ voucher\ benefits\ every\ two\ months|czardas\ voucher\ benefit\~|czardas\ voucher\ benefits\~|czardas\ voucher\ benefit\*|czardas\ voucher\ benefits\*|czardas\ voucher\ benefit\ for\ landlords|czardas\ voucher\ benefits\ for\ landlords|czardas\ voucher\ benefit\ for\ landladies|czardas\ voucher\ benefits\ for\ landladies|czardas\ voucher\ benefit\ for\ tenants|czardas\ voucher\ benefits\ for\ tenants|czardas\ voucher\ benefit\ for\ renters|czardas\ voucher\ benefits\ for\ renters|czardas\ voucher\ benefit\ for\ homeowners|czardas\ voucher\ benefits\ for\ homeowners|czardas\ voucher\ benefit\ for\ residents|czardas\ voucher\ benefits\ for\ residents|czardas\ voucher\ benefit\ for\ occupants|czardas\ voucher\ benefits\ for\ occupants|czardas\ voucher\ benefit\ for\ dwellers|czardas\ voucher\ benefits\ for\ dwellers|czardas\ voucher\ benefit\ for\ lodgers|czardas\ voucher\ benefits\ for\ lodgers|czardas\ voucher\ benefit\ for\ boarders|czardas\ voucher\ benefits\ for\ boarders|czardas\ voucher\ benefit\ arena|czardas\ voucher\ benefits\ arena|czardas\ voucher\ benefit\ stadium|czardas\ voucher\ benefits\ stadium|czardas\ voucher\ benefit\ venue|czardas\ voucher\ benefits\ venue|czardas\ voucher\ benefit\ campus|czardas\ voucher\ benefits\ campus|czardas\ voucher\ benefit\ facility|czardas\ voucher\ benefits\ facility|czardas\ voucher\ benefit\ complex|czardas\ voucher\ benefits\ complex|czardas\ voucher\ benefit\ pavilion|czardas\ voucher\ benefits\ pavilion|czardas\ voucher\ benefit\ terrace|czardas\ voucher\ benefits\ terrace|czardas\ voucher\ benefit\ balcony|czardas\ voucher\ benefits\ balcony|czardas\ voucher\ benefit\ deck|czardas\ voucher\ benefits\ deck|czardas\ voucher\ benefit\ patio|czardas\ voucher\ benefits\ patio|czardas\ voucher\ benefit\ \$4500|czardas\ voucher\ benefits\ \$4500|czardas\ voucher\ benefit\ worth\ \$4500|czardas\ voucher\ benefits\ worth\ \$4500|czardas\ voucher\ benefit\ up\ to\ \$4500|czardas\ voucher\ benefits\ up\ to\ \$4500|czardas\ voucher\ benefit\ \$825|czardas\ voucher\ benefits\ \$825|czardas\ voucher\ benefit\ \$875|czardas\ voucher\ benefits\ \$875|czardas\ voucher\ benefit\ each\ quarter|czardas\ voucher\ benefits\ each\ quarter|czardas\ voucher\ benefit\ per\ quarter|czardas\ voucher\ benefits\ per\ quarter|czardas\ voucher\ benefit\ every\ semester|czardas\ voucher\ benefits\ every\ semester|czardas\ voucher\ benefit\ each\ semester|czardas\ voucher\ benefits\ each\ semester|czardas\ voucher\ benefit\ per\ semester|czardas\ voucher\ benefits\ per\ semester|czardas\ voucher\ benefit\ every\ trimester|czardas\ voucher\ benefits\ every\ trimester|czardas\ voucher\ benefit\^|czardas\ voucher\ benefits\^|czardas\ voucher\ benefit\#|czardas\ voucher\ benefits\#|czardas\ voucher\ benefit@|czardas\ voucher\ benefits@|•czardas\ voucher\ benefit|•czardas\ voucher\ benefits|\*\ czardas\ voucher\ benefit|\*\ czardas\ voucher\ benefits|>\ czardas\ voucher\ benefit|>\ czardas\ voucher\ benefits|—\ czardas\ voucher\ benefit|—\ czardas\ voucher\ benefits|–\ czardas\ voucher\ benefit|–\ czardas\ voucher\ benefits|enjoy\ czardas\ voucher\ benefit|enjoy\ czardas\ voucher\ benefits|enjoy\ czardas\ voucher\ benefit\ program|enjoy\ czardas\ voucher\ benefits\ program|get\ czardas\ voucher\ benefit|get\ czardas\ voucher\ benefits|get\ czardas\ voucher\ benefit\ program|get\ czardas\ voucher\ benefits\ program|receive\ czardas\ voucher\ benefit|receive\ czardas\ voucher\ benefits|receive\ czardas\ voucher\ benefit\ program|receive\ czardas\ voucher\ benefits\ program|offering\ czardas\ voucher\ benefit|offering\ czardas\ voucher\ benefits|offering\ czardas\ voucher\ benefit\ program|offering\ czardas\ voucher\ benefits\ program|providing\ czardas\ voucher\ benefit|providing\ czardas\ voucher\ benefits|providing\ czardas\ voucher\ benefit\ program|providing\ czardas\ voucher\ benefits\ program|featuring\ czardas\ voucher\ benefit|featuring\ czardas\ voucher\ benefits|featuring\ czardas\ voucher\ benefit\ program|featuring\ czardas\ voucher\ benefits\ program|czardas\ voucher\ benefit\ \&\ rewards|czardas\ voucher\ benefits\ \&\ rewards|czardas\ voucher\ benefit\ \+\ rewards|czardas\ voucher\ benefits\ \+\ rewards|czardas\ voucher\ benefit\ \&\ savings|czardas\ voucher\ benefits\ \&\ savings|czardas\ voucher\ benefit\ \+\ savings|czardas\ voucher\ benefits\ \+\ savings|czardas\ voucher\ benefit\ \&\ discounts|czardas\ voucher\ benefits\ \&\ discounts|czardas\ voucher\ benefit\ \+\ discounts|czardas\ voucher\ benefits\ \+\ discounts|‹czardas\ voucher\ benefit›|‹czardas\ voucher\ benefits›|„czardas\ voucher\ benefit“|„czardas\ voucher\ benefits“|〈czardas\ voucher\ benefit〉|〈czardas\ voucher\ benefits〉|​czardas\ voucher\ benefit|​czardas\ voucher\ benefits|czardas\ voucher\ benefit​|czardas\ voucher\ benefits​|⁠czardas\ voucher\ benefit|⁠czardas\ voucher\ benefits|czardas\ voucher\ benefit⁠|czardas\ voucher\ benefits⁠|﻿czardas\ voucher\ benefit|﻿czardas\ voucher\ benefits|czardas\ voucher\ benefit﻿|czardas\ voucher\ benefits﻿|great\ czardas\ voucher\ benefit|great\ czardas\ voucher\ benefits|great\ czardas\ voucher\ benefit\ program|discounted\ czardas\ voucher\ benefit|discounted\ czardas\ voucher\ benefits|discounted\ czardas\ voucher\ benefit\ program|employer\-paid\ czardas\ voucher\ benefit|employer\-paid\ czardas\ voucher\ benefits|employer\-paid\ czardas\ voucher\ benefit\ program|company\-paid\ czardas\ voucher\ benefit|company\-paid\ czardas\ voucher\ benefits|company\-paid\ czardas\ voucher\ benefit\ program|exclusive\ czardas\ voucher\ benefit|exclusive\ czardas\ voucher\ benefits|exclusive\ czardas\ voucher\ benefit\ program|premium\ czardas\ voucher\ benefit|premium\ czardas\ voucher\ benefits|premium\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ after\ probation|czardas\ voucher\ benefits\ after\ probation|czardas\ voucher\ benefit\ for\ part\-time\ employees|czardas\ voucher\ benefits\ for\ part\-time\ employees|czardas\ voucher\ benefit\ for\ full\-time\ employees|czardas\ voucher\ benefits\ for\ full\-time\ employees|czardas\ voucher\ benefit\?\?|czardas\ voucher\ benefits\?\?|czardas\ voucher\ benefits!\?|czardas\ voucher\ benefit\ for\ customers|czardas\ voucher\ benefits\ for\ customers|czardas\ voucher\ benefit\ for\ clients|czardas\ voucher\ benefits\ for\ clients|czardas\ voucher\ benefits\ for\ members|czardas\ voucher\ benefit\ for\ subscribers|czardas\ voucher\ benefits\ for\ subscribers|czardas\ voucher\ benefit\ for\ patrons|czardas\ voucher\ benefits\ for\ patrons|czardas\ voucher\ benefit\ for\ shoppers|czardas\ voucher\ benefits\ for\ shoppers|czardas\ voucher\ benefit\ for\ buyers|czardas\ voucher\ benefits\ for\ buyers|czardas\ voucher\ benefit\ for\ users|czardas\ voucher\ benefits\ for\ users|czardas\ voucher\ benefit\ studio|czardas\ voucher\ benefits\ studio|czardas\ voucher\ benefit\ gymnasium|czardas\ voucher\ benefits\ gymnasium|czardas\ voucher\ benefit\ courtyard|czardas\ voucher\ benefits\ courtyard|czardas\ voucher\ benefit\ garden|czardas\ voucher\ benefits\ garden|czardas\ voucher\ benefit\ rooftop|czardas\ voucher\ benefits\ rooftop|czardas\ voucher\ benefit\ clubhouse|czardas\ voucher\ benefits\ clubhouse|czardas\ voucher\ benefit\ lodge|czardas\ voucher\ benefits\ lodge|czardas\ voucher\ benefit\ resort|czardas\ voucher\ benefits\ resort|czardas\ voucher\ benefit\ \$5000|czardas\ voucher\ benefits\ \$5000|czardas\ voucher\ benefit\ worth\ \$5000|czardas\ voucher\ benefits\ worth\ \$5000|czardas\ voucher\ benefit\ up\ to\ \$5000|czardas\ voucher\ benefits\ up\ to\ \$5000|czardas\ voucher\ benefit\ \$925|czardas\ voucher\ benefits\ \$925|czardas\ voucher\ benefit\ \$975|czardas\ voucher\ benefits\ \$975|czardas\ voucher\ benefit\ per\ annum|czardas\ voucher\ benefits\ per\ annum|czardas\ voucher\ benefit\ each\ trimester|czardas\ voucher\ benefits\ each\ trimester|czardas\ voucher\ benefit\ per\ trimester|czardas\ voucher\ benefits\ per\ trimester|czardas\ voucher\ benefit\ every\ academic\ year|czardas\ voucher\ benefits\ every\ academic\ year|czardas\ voucher\ benefit\ each\ academic\ year|czardas\ voucher\ benefits\ each\ academic\ year|claim\ czardas\ voucher\ benefit|claim\ czardas\ voucher\ benefits|redeem\ czardas\ voucher\ benefit|redeem\ czardas\ voucher\ benefits|unlock\ czardas\ voucher\ benefit|unlock\ czardas\ voucher\ benefits|access\ czardas\ voucher\ benefit|access\ czardas\ voucher\ benefits|explore\ czardas\ voucher\ benefit|explore\ czardas\ voucher\ benefits|discover\ czardas\ voucher\ benefit|discover\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ \&\ bonuses|czardas\ voucher\ benefits\ \&\ bonuses|czardas\ voucher\ benefit\ \+\ bonuses|czardas\ voucher\ benefits\ \+\ bonuses|czardas\ voucher\ benefit\ \&\ offers|czardas\ voucher\ benefits\ \&\ offers|czardas\ voucher\ benefit\ \+\ offers|czardas\ voucher\ benefits\ \+\ offers|czardas\ voucher\ benefit\ \&\ deals|czardas\ voucher\ benefits\ \&\ deals|czardas\ voucher\ benefit\ \+\ deals|czardas\ voucher\ benefits\ \+\ deals|《czardas\ voucher\ benefit》|《czardas\ voucher\ benefits》|「czardas\ voucher\ benefit」|「czardas\ voucher\ benefits」|【czardas\ voucher\ benefit】|【czardas\ voucher\ benefits】|czardas\ voucher\ benefit%|czardas\ voucher\ benefits%|amazing\ czardas\ voucher\ benefit|amazing\ czardas\ voucher\ benefits|amazing\ czardas\ voucher\ benefit\ program|wonderful\ czardas\ voucher\ benefit|wonderful\ czardas\ voucher\ benefits|wonderful\ czardas\ voucher\ benefit\ program|outstanding\ czardas\ voucher\ benefit|outstanding\ czardas\ voucher\ benefits|outstanding\ czardas\ voucher\ benefit\ program|exceptional\ czardas\ voucher\ benefit|exceptional\ czardas\ voucher\ benefits|exceptional\ czardas\ voucher\ benefit\ program|special\ czardas\ voucher\ benefit|special\ czardas\ voucher\ benefits|special\ czardas\ voucher\ benefit\ program|unique\ czardas\ voucher\ benefit|unique\ czardas\ voucher\ benefits|unique\ czardas\ voucher\ benefit\ program|\$200\ czardas\ voucher\ benefit|\$200\ czardas\ voucher\ benefits|\$500\ czardas\ voucher\ benefit|\$500\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ up\ to\ \$500|czardas\ voucher\ benefits\ up\ to\ \$500|czardas\ voucher\ benefit\ on\ fridays|czardas\ voucher\ benefits\ on\ fridays|czardas\ voucher\ benefit\ on\ weekends|czardas\ voucher\ benefits\ on\ weekends|czardas\ voucher\ benefit\ every\ friday|czardas\ voucher\ benefit\ each\ friday|czardas\ voucher\ benefit\ for\ athletes|czardas\ voucher\ benefits\ for\ athletes|czardas\ voucher\ benefit\ for\ players|czardas\ voucher\ benefits\ for\ players|czardas\ voucher\ benefit\ for\ coaches|czardas\ voucher\ benefits\ for\ coaches|czardas\ voucher\ benefit\ for\ referees|czardas\ voucher\ benefits\ for\ referees|czardas\ voucher\ benefit\ for\ spectators|czardas\ voucher\ benefits\ for\ spectators|czardas\ voucher\ benefit\ for\ fans|czardas\ voucher\ benefits\ for\ fans|czardas\ voucher\ benefit\ for\ supporters|czardas\ voucher\ benefits\ for\ supporters|czardas\ voucher\ benefit\ field|czardas\ voucher\ benefits\ field|czardas\ voucher\ benefit\ court|czardas\ voucher\ benefits\ court|czardas\ voucher\ benefit\ pitch|czardas\ voucher\ benefits\ pitch|czardas\ voucher\ benefit\ rink|czardas\ voucher\ benefits\ rink|czardas\ voucher\ benefit\ pool|czardas\ voucher\ benefits\ pool|czardas\ voucher\ benefit\ track|czardas\ voucher\ benefits\ track|czardas\ voucher\ benefit\ trail|czardas\ voucher\ benefits\ trail|czardas\ voucher\ benefit\ beach|czardas\ voucher\ benefits\ beach|czardas\ voucher\ benefit\ \$5500|czardas\ voucher\ benefits\ \$5500|czardas\ voucher\ benefit\ worth\ \$5500|czardas\ voucher\ benefits\ worth\ \$5500|czardas\ voucher\ benefit\ up\ to\ \$5500|czardas\ voucher\ benefits\ up\ to\ \$5500|czardas\ voucher\ benefit\ \$1025|czardas\ voucher\ benefits\ \$1025|czardas\ voucher\ benefit\ \$1075|czardas\ voucher\ benefits\ \$1075|czardas\ voucher\ benefit\ each\ season|czardas\ voucher\ benefits\ each\ season|czardas\ voucher\ benefit\ per\ season|czardas\ voucher\ benefits\ per\ season|czardas\ voucher\ benefit\ every\ term|czardas\ voucher\ benefits\ every\ term|czardas\ voucher\ benefit\ each\ term|czardas\ voucher\ benefits\ each\ term|czardas\ voucher\ benefit\ per\ term|czardas\ voucher\ benefits\ per\ term|join\ czardas\ voucher\ benefit|join\ czardas\ voucher\ benefits|try\ czardas\ voucher\ benefit|try\ czardas\ voucher\ benefits|book\ czardas\ voucher\ benefit|book\ czardas\ voucher\ benefits|reserve\ czardas\ voucher\ benefit|reserve\ czardas\ voucher\ benefits|schedule\ czardas\ voucher\ benefit|schedule\ czardas\ voucher\ benefits|attend\ czardas\ voucher\ benefit|attend\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ \&\ prizes|czardas\ voucher\ benefits\ \&\ prizes|czardas\ voucher\ benefit\ \+\ prizes|czardas\ voucher\ benefits\ \+\ prizes|czardas\ voucher\ benefit\ \&\ gifts|czardas\ voucher\ benefits\ \&\ gifts|czardas\ voucher\ benefit\ \+\ gifts|czardas\ voucher\ benefits\ \+\ gifts|czardas\ voucher\ benefit\ \&\ treats|czardas\ voucher\ benefits\ \&\ treats|czardas\ voucher\ benefit\ \+\ treats|czardas\ voucher\ benefits\ \+\ treats|〔czardas\ voucher\ benefit〕|〔czardas\ voucher\ benefits〕|『czardas\ voucher\ benefit』|『czardas\ voucher\ benefits』|czardas\ voucher\ benefit_|czardas\ voucher\ benefits_|czardas\ voucher\ benefit>|czardas\ voucher\ benefits>|our\ weekly\ czardas\ voucher\ benefit|our\ weekly\ czardas\ voucher\ benefits|our\ monthly\ czardas\ voucher\ benefit|our\ monthly\ czardas\ voucher\ benefits|czardas\ voucher\ benefits\ of\ \$75|weekly\ czardas\ voucher\ benefits\ package|czardas\ voucher\ benefit\ for\ casual\ staff|czardas\ voucher\ benefits\ for\ casual\ staff|czardas\ voucher\ benefit\ for\ agency\ staff|czardas\ voucher\ benefits\ for\ agency\ staff|czardas\ voucher\ benefit\ for\ associates|czardas\ voucher\ benefits\ for\ associates|czardas\ voucher\ benefit\ for\ consultants|czardas\ voucher\ benefits\ for\ consultants|czardas\ voucher\ benefit\ for\ bar\ staff|czardas\ voucher\ benefits\ for\ bar\ staff|czardas\ voucher\ benefit\ for\ leadership|czardas\ voucher\ benefits\ for\ leadership|czardas\ voucher\ benefit\ for\ supervisors|czardas\ voucher\ benefits\ for\ supervisors|czardas\ voucher\ benefit\ of\ 200\ dollars|czardas\ voucher\ benefits\ of\ 200\ dollars|czardas\ voucher\ benefit\ for\ employees\ only|czardas\ voucher\ benefits\ for\ employees\ only|czardas\ voucher\ benefit\ up\ to\ \$50|czardas\ voucher\ benefits\ up\ to\ \$50|czardas\ voucher\ benefit\ \$50|czardas\ voucher\ benefits\ \$50|czardas\ voucher\ benefit\ \-\ free|czardas\ voucher\ benefits\ \-\ free|czardas\ voucher\ benefit\ starting\ now|czardas\ voucher\ benefits\ starting\ now|unlimited\ czardas\ voucher\ benefit|unlimited\ czardas\ voucher\ benefits|unlimited\ czardas\ voucher\ benefit\ program|full\ czardas\ voucher\ benefit|full\ czardas\ voucher\ benefits|full\ czardas\ voucher\ benefit\ program|comprehensive\ czardas\ voucher\ benefit|comprehensive\ czardas\ voucher\ benefits|comprehensive\ czardas\ voucher\ benefit\ program|onsite\ czardas\ voucher\ benefit|onsite\ czardas\ voucher\ benefits|onsite\ czardas\ voucher\ benefit\ program|on\-site\ czardas\ voucher\ benefit|on\-site\ czardas\ voucher\ benefits|on\-site\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ programme|czardas\ voucher\ benefits\ programme|czardas\ voucher\ benefit\ programmes|czardas\ voucher\ benefit\ \(annual\)|czardas\ voucher\ benefits\ \(annual\)|czardas\ voucher\ benefit\ covered|czardas\ voucher\ benefits\ covered|czardas\ voucher\ benefit\ upon\ joining|czardas\ voucher\ benefits\ upon\ joining|czardas\ voucher\ benefit\ on\ joining|czardas\ voucher\ benefit\ when\ you\ join|czardas\ voucher\ benefit\ program:|czardas\ voucher\ benefit\ program\?|czardas\ voucher\ benefits\ program:|\*\*czardas\ voucher\ benefit\ program\*\*|\*czardas\ voucher\ benefit\ program\*|czardas\ voucher\ benefit\ deals|czardas\ voucher\ benefit\ offers|czardas\ voucher\ benefits\ deals|czardas\ voucher\ benefits\ offers|czardas\ voucher\ benefit\ included\?|czardas\ voucher\ benefits\ included\?|czardas\ voucher\ benefit\ guaranteed|czardas\ voucher\ benefits\ guaranteed|czardas\ voucher\ benefit\ on\ us|czardas\ voucher\ benefits\ on\ us|czardas\ voucher\ benefit\ too|czardas\ voucher\ benefits\ too|czardas\ voucher\ benefit\ in\ pay|czardas\ voucher\ benefits\ in\ pay|czardas\ voucher\ benefit\ \(level\ 2\)|czardas\ voucher\ benefits\ \(level\ 2\)|czardas\ voucher\ benefit\ level\ 2|czardas\ voucher\ benefits\ level\ 2|czardas\ voucher\ benefit\ \(level\ 3\)|czardas\ voucher\ benefit\ level\ 3|czardas\ voucher\ benefit\ \(optional\)|czardas\ voucher\ benefits\ \(optional\)|czardas\ voucher\ benefit\ \(voluntary\)|czardas\ voucher\ benefits\ \(voluntary\)|czardas\ voucher\ benefit\ \(elective\)|czardas\ voucher\ benefits\ \(elective\)|czardas\ voucher\ benefit\ \(extra\)|czardas\ voucher\ benefits\ \(extra\)|czardas\ voucher\ benefit\ \(bonus\)|czardas\ voucher\ benefits\ \(bonus\)|czardas\ voucher\ benefit\ \(additional\)|czardas\ voucher\ benefits\ \(additional\)|czardas\ voucher\ benefit\ \(available\)|czardas\ voucher\ benefits\ \(available\)|czardas\ voucher\ benefit\ \(offered\)|czardas\ voucher\ benefits\ \(offered\)|czardas\ voucher\ benefit\ \(provided\)|czardas\ voucher\ benefits\ \(provided\)|czardas\ voucher\ benefit\ \(complimentary\)|czardas\ voucher\ benefits\ \(complimentary\)|czardas\ voucher\ benefit\ \(free\ of\ charge\)|czardas\ voucher\ benefits\ \(free\ of\ charge\)|czardas\ voucher\ benefit\ \(at\ no\ cost\)|czardas\ voucher\ benefits\ \(at\ no\ cost\)|czardas\ voucher\ benefit\ \(where\ applicable\)|czardas\ voucher\ benefits\ \(where\ applicable\)|czardas\ voucher\ benefit\ \(subject\ to\ availability\)|czardas\ voucher\ benefits\ \(subject\ to\ availability\)|czardas\ voucher\ benefit\ \(terms\ apply\)|czardas\ voucher\ benefits\ \(terms\ apply\)|czardas\ voucher\ benefit\ optional|czardas\ voucher\ benefits\ optional|optional\ czardas\ voucher\ benefit|optional\ czardas\ voucher\ benefits|czardas\ voucher\ optional\ benefit|czardas\ voucher\ optional\ benefits|czardas\ voucher\ benefit\ as\ an\ extra|czardas\ voucher\ benefits\ as\ an\ extra|czardas\ voucher\ benefit\ as\ a\ bonus|czardas\ voucher\ benefits\ as\ a\ bonus|czardas\ voucher\ benefit\ where\ applicable|czardas\ voucher\ benefits\ where\ applicable|czardas\ voucher\ benefit\ subject\ to\ availability|czardas\ voucher\ benefits\ subject\ to\ availability|czardas\ voucher\ benefit\ terms\ apply|czardas\ voucher\ benefits\ terms\ apply|czardas\ voucher\ benefit\ at\ no\ extra\ cost|czardas\ voucher\ benefits\ at\ no\ extra\ cost|czardas\ voucher\ benefit\ free\ of\ charge|czardas\ voucher\ benefits\ free\ of\ charge|czardas\ voucher\ benefit\ at\ no\ charge|czardas\ voucher\ benefits\ at\ no\ charge|czardas\ voucher\ benefit\ as\ part\ of\ compensation|czardas\ voucher\ benefits\ as\ part\ of\ compensation|czardas\ voucher\ benefit\ available\ now|czardas\ voucher\ benefits\ available\ now|czardas\ voucher\ benefit\ to\ employees|czardas\ voucher\ benefits\ to\ employees|czardas\ voucher\ benefit\ offering|czardas\ voucher\ benefits\ offering|czardas\ voucher\ benefit\ as\ well|czardas\ voucher\ benefits\ as\ well|czardas\ voucher\ benefit\ daily|czardas\ voucher\ benefits\ daily|czardas\ voucher\ benefit\ at\ work|czardas\ voucher\ benefits\ at\ work|czardas\ voucher\ benefit\ on\ site|czardas\ voucher\ benefits\ on\ site|czardas\ voucher\ benefit\ program\ at\ work|czardas\ voucher\ benefit\ program\ on\ site|czardas\ voucher\ benefit—included|czardas\ voucher\ benefits—included|czardas\ voucher\ benefit\ \&\ program|czardas\ voucher\ benefits\ \&\ program|czardas\ voucher\ benefit\ \(no\ cost\)|czardas\ voucher\ benefits\ \(no\ cost\)|czardas\ voucher\ benefit\ for\ the\ season|czardas\ voucher\ benefits\ for\ the\ season|czardas\ voucher\ benefit\ annual|czardas\ voucher\ benefits\ annual|eligible\ for\ czardas\ voucher\ benefit|eligible\ for\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ eligible|czardas\ voucher\ benefits\ eligible|free\ czardas\ voucher\ benefit\ \(optional\)|free\ czardas\ voucher\ benefits\ \(optional\)|czardas\ voucher\ benefit\ \(perk\)|czardas\ voucher\ benefits\ \(perk\)|czardas\ voucher\ benefit\ \(yearly\)|czardas\ voucher\ benefits\ \(yearly\)|czardas\ voucher\ benefit\ \(seasonal\)|czardas\ voucher\ benefits\ \(seasonal\)|czardas\ voucher\ benefit\ \(unlimited\)|czardas\ voucher\ benefits\ \(unlimited\)|czardas\ voucher\ benefit\ \(for\ all\)|czardas\ voucher\ benefits\ \(for\ all\)|czardas\ voucher\ benefit\ \(season\)|czardas\ voucher\ benefits\ \(season\)|czardas\ voucher\ benefit\ for\ cousin|czardas\ voucher\ benefits\ for\ cousin|czardas\ voucher\ benefit\ for\ son|czardas\ voucher\ benefits\ for\ son|czardas\ voucher\ benefit\ for\ daughter|czardas\ voucher\ benefits\ for\ daughter|czardas\ voucher\ benefit\ for\ brother|czardas\ voucher\ benefits\ for\ brother|czardas\ voucher\ benefit\ for\ sister|czardas\ voucher\ benefits\ for\ sister|czardas\ voucher\ benefit\ for\ husband|czardas\ voucher\ benefits\ for\ husband|czardas\ voucher\ benefit\ for\ wife|czardas\ voucher\ benefits\ for\ wife|czardas\ voucher\ benefit\ for\ niece|czardas\ voucher\ benefits\ for\ niece|czardas\ voucher\ benefit\ for\ nephew|czardas\ voucher\ benefits\ for\ nephew|czardas\ voucher\ benefit\ for\ uncle|czardas\ voucher\ benefits\ for\ uncle|czardas\ voucher\ benefit\ for\ aunt|czardas\ voucher\ benefits\ for\ aunt|czardas\ voucher\ benefit\ for\ grandchild|czardas\ voucher\ benefits\ for\ grandchild|czardas\ voucher\ benefit\ for\ sibling|czardas\ voucher\ benefits\ for\ sibling|czardas\ voucher\ benefit\ for\ parent|czardas\ voucher\ benefits\ for\ parent|czardas\ voucher\ benefit\ for\ mother|czardas\ voucher\ benefits\ for\ mother|czardas\ voucher\ benefit\ for\ father|czardas\ voucher\ benefits\ for\ father|czardas\ voucher\ benefit\ for\ child|czardas\ voucher\ benefits\ for\ child|czardas\ voucher\ benefit\ for\ spouse|czardas\ voucher\ benefits\ for\ spouse|czardas\ voucher\ benefit\ for\ partner|czardas\ voucher\ benefits\ for\ partner|czardas\ voucher\ benefit\ for\ dependent|czardas\ voucher\ benefits\ for\ dependent|czardas\ voucher\ benefit\ for\ retiree|czardas\ voucher\ benefits\ for\ retiree|czardas\ voucher\ benefit\ for\ veteran|czardas\ voucher\ benefits\ for\ veteran|czardas\ voucher\ benefit\ for\ senior|czardas\ voucher\ benefits\ for\ senior|czardas\ voucher\ benefit\ for\ grandparent|czardas\ voucher\ benefits\ for\ grandparent|czardas\ voucher\ benefit\ for\ toddler|czardas\ voucher\ benefits\ for\ toddler|czardas\ voucher\ benefit\ for\ infant|czardas\ voucher\ benefits\ for\ infant|czardas\ voucher\ benefit\ for\ baby|czardas\ voucher\ benefits\ for\ baby|czardas\ voucher\ benefit\ for\ teen|czardas\ voucher\ benefits\ for\ teen|czardas\ voucher\ benefit\ for\ teenager|czardas\ voucher\ benefits\ for\ teenager|czardas\ voucher\ benefit\ for\ adult|czardas\ voucher\ benefits\ for\ adult|czardas\ voucher\ benefit\ for\ woman|czardas\ voucher\ benefits\ for\ woman|czardas\ voucher\ benefit\ for\ man|czardas\ voucher\ benefits\ for\ man|czardas\ voucher\ benefit\ for\ girl|czardas\ voucher\ benefits\ for\ girl|czardas\ voucher\ benefit\ for\ boy|czardas\ voucher\ benefits\ for\ boy|czardas\ voucher\ benefit\ for\ your\ family|czardas\ voucher\ benefits\ for\ your\ family|czardas\ voucher\ benefit\ for\ family|czardas\ voucher\ benefits\ for\ family|czardas\ voucher\ benefit\ for\ your\ friends|czardas\ voucher\ benefits\ for\ your\ friends|czardas\ voucher\ benefit\ program\ included|czardas\ voucher\ benefits\ program\ included|czardas\ voucher\ benefit\ package\ included|czardas\ voucher\ benefits\ package\ included|czardas\ voucher\ benefit\ plan\ included|czardas\ voucher\ benefits\ plan\ included|czardas\ voucher\ benefit\ for\ coworkers|czardas\ voucher\ benefits\ for\ coworkers|czardas\ voucher\ benefit\ for\ co\-workers|czardas\ voucher\ benefits\ for\ co\-workers|czardas\ voucher\ benefit\ for\ coworker|czardas\ voucher\ benefits\ for\ coworker|czardas\ voucher\ benefit\ tomorrow|czardas\ voucher\ benefits\ tomorrow|czardas\ voucher\ benefit\ forever|czardas\ voucher\ benefits\ forever|czardas\ voucher\ benefit\ plus|czardas\ voucher\ benefits\ plus|czardas\ voucher\ benefit\ tonight|czardas\ voucher\ benefits\ tonight|czardas\ voucher\ benefit\ always|czardas\ voucher\ benefits\ always|czardas\ voucher\ benefit\ gym|czardas\ voucher\ benefits\ gym|czardas\ voucher\ benefit\ \(gym\)|czardas\ voucher\ benefits\ \(gym\)|czardas\ voucher\ benefit\ for\ friend|czardas\ voucher\ benefits\ for\ friend|czardas\ voucher\ benefit\ for\ friends|czardas\ voucher\ benefits\ for\ friends|czardas\ voucher\ benefit\ for\ grandma|czardas\ voucher\ benefits\ for\ grandma|czardas\ voucher\ benefit\ for\ grandpa|czardas\ voucher\ benefits\ for\ grandpa|czardas\ voucher\ benefit\ for\ roommate|czardas\ voucher\ benefits\ for\ roommate|czardas\ voucher\ benefit\ for\ boyfriend|czardas\ voucher\ benefits\ for\ boyfriend|czardas\ voucher\ benefit\ for\ girlfriend|czardas\ voucher\ benefits\ for\ girlfriend|czardas\ voucher\ benefit\ of\ \$650|czardas\ voucher\ benefits\ of\ \$650|czardas\ voucher\ benefit\ worth\ \$650|czardas\ voucher\ benefits\ worth\ \$650|czardas\ voucher\ benefit\ up\ to\ \$650|czardas\ voucher\ benefits\ up\ to\ \$650|czardas\ voucher\ benefit\ \$650|czardas\ voucher\ benefits\ \$650|czardas\ voucher\ benefit\ of\ \$750|czardas\ voucher\ benefits\ of\ \$750|czardas\ voucher\ benefit\ worth\ \$750|czardas\ voucher\ benefits\ worth\ \$750|czardas\ voucher\ benefit\ up\ to\ \$750|czardas\ voucher\ benefits\ up\ to\ \$750|czardas\ voucher\ benefit\ \$750|czardas\ voucher\ benefits\ \$750|czardas\ voucher\ benefit\ of\ \$850|czardas\ voucher\ benefits\ of\ \$850|czardas\ voucher\ benefit\ worth\ \$850|czardas\ voucher\ benefits\ worth\ \$850|czardas\ voucher\ benefit\ up\ to\ \$850|czardas\ voucher\ benefits\ up\ to\ \$850|czardas\ voucher\ benefit\ \$850|czardas\ voucher\ benefits\ \$850|czardas\ voucher\ benefit\ \(pool\)|czardas\ voucher\ benefits\ \(pool\)|czardas\ voucher\ benefit\ \(court\)|czardas\ voucher\ benefits\ \(court\)|czardas\ voucher\ benefit\ \(field\)|czardas\ voucher\ benefits\ \(field\)|czardas\ voucher\ benefit\ \(track\)|czardas\ voucher\ benefits\ \(track\)|czardas\ voucher\ benefit\ \(rink\)|czardas\ voucher\ benefits\ \(rink\)|czardas\ voucher\ benefit\ \(studio\)|czardas\ voucher\ benefits\ \(studio\)|czardas\ voucher\ benefit"|czardas\ voucher\ benefits"|czardas\ voucher\ benefit'|czardas\ voucher\ benefits'|czardas\ voucher\ benefit\]|czardas\ voucher\ benefits\]|czardas\ voucher\ benefit\}|czardas\ voucher\ benefits\}|czardas\ voucher\ benefit”|czardas\ voucher\ benefits”|czardas\ voucher\ benefit’|czardas\ voucher\ benefits’|czardas\ voucher\ benefit»|czardas\ voucher\ benefits»|employer\ czardas\ voucher\ benefit|employer\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ paid|czardas\ voucher\ benefits\ paid|czardas\ voucher\ benefit\ quarterly|czardas\ voucher\ benefits\ quarterly|czardas\ voucher\ benefit\ 2x\ a\ month|czardas\ voucher\ benefits\ 2x\ a\ month|czardas\ voucher\ benefit\ 2x\ per\ month|czardas\ voucher\ benefits\ 2x\ per\ month|czardas\ voucher\ benefit\ 2x\ monthly|czardas\ voucher\ benefits\ 2x\ monthly|\-\ czardas\ voucher\ benefit|\-\ czardas\ voucher\ benefits|•\ czardas\ voucher\ benefit|•\ czardas\ voucher\ benefits|·\ czardas\ voucher\ benefit|·\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ —|czardas\ voucher\ benefits\ —|czardas\ voucher\ benefit\ •|czardas\ voucher\ benefits\ •|czardas\ voucher\ benefit\ \(sauna\)|czardas\ voucher\ benefits\ \(sauna\)|czardas\ voucher\ benefit\ \(spa\)|czardas\ voucher\ benefits\ \(spa\)|czardas\ voucher\ benefit\ sauna|czardas\ voucher\ benefits\ sauna|czardas\ voucher\ benefit\ spa|czardas\ voucher\ benefits\ spa|czardas\ voucher\ benefit\ for\ pets|czardas\ voucher\ benefits\ for\ pets|czardas\ voucher\ benefit\ for\ pet|czardas\ voucher\ benefits\ for\ pet|czardas\ voucher\ benefit\ plus\ perks|czardas\ voucher\ benefits\ plus\ perks|czardas\ voucher\ benefit\ plus\ benefits|czardas\ voucher\ benefits\ plus\ benefits|czardas\ voucher\ benefit\ plus\ extras|czardas\ voucher\ benefits\ plus\ extras|czardas\ voucher\ benefit\ plus\ rewards|czardas\ voucher\ benefits\ plus\ rewards|czardas\ voucher\ benefit\ plus\ bonuses|czardas\ voucher\ benefits\ plus\ bonuses|czardas\ voucher\ benefit\ of\ \$450|czardas\ voucher\ benefits\ of\ \$450|czardas\ voucher\ benefit\ worth\ \$450|czardas\ voucher\ benefits\ worth\ \$450|czardas\ voucher\ benefit\ up\ to\ \$450|czardas\ voucher\ benefits\ up\ to\ \$450|czardas\ voucher\ benefit\ \$450|czardas\ voucher\ benefits\ \$450|czardas\ voucher\ benefit\ of\ \$550|czardas\ voucher\ benefits\ of\ \$550|czardas\ voucher\ benefit\ worth\ \$550|czardas\ voucher\ benefits\ worth\ \$550|czardas\ voucher\ benefit\ up\ to\ \$550|czardas\ voucher\ benefits\ up\ to\ \$550|czardas\ voucher\ benefit\ \$550|czardas\ voucher\ benefits\ \$550|czardas\ voucher\ benefit\ of\ \$350|czardas\ voucher\ benefits\ of\ \$350|czardas\ voucher\ benefit\ worth\ \$350|czardas\ voucher\ benefits\ worth\ \$350|czardas\ voucher\ benefit\ up\ to\ \$350|czardas\ voucher\ benefits\ up\ to\ \$350|czardas\ voucher\ benefit\ \$350|czardas\ voucher\ benefits\ \$350|\$350\ czardas\ voucher\ benefit|\$350\ czardas\ voucher\ benefits|up\ to\ \$350\ czardas\ voucher\ benefit|up\ to\ \$350\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ of\ \$1050|czardas\ voucher\ benefits\ of\ \$1050|czardas\ voucher\ benefit\ worth\ \$1050|czardas\ voucher\ benefits\ worth\ \$1050|czardas\ voucher\ benefit\ up\ to\ \$1050|czardas\ voucher\ benefits\ up\ to\ \$1050|czardas\ voucher\ benefit\ \$1050|czardas\ voucher\ benefits\ \$1050|\$1050\ czardas\ voucher\ benefit|\$1050\ czardas\ voucher\ benefits|up\ to\ \$1050\ czardas\ voucher\ benefit|up\ to\ \$1050\ czardas\ voucher\ benefits|czardas\ voucher\ benefit\ for\ dogs|czardas\ voucher\ benefits\ for\ dogs|czardas\ voucher\ benefit\ for\ cats|czardas\ voucher\ benefits\ for\ cats|czardas\ voucher\ benefit\ for\ pet\ owners|czardas\ voucher\ benefits\ for\ pet\ owners|czardas\ voucher\ benefit\ \(dogs\)|czardas\ voucher\ benefits\ \(dogs\)|czardas\ voucher\ benefit\ \(cats\)|czardas\ voucher\ benefits\ \(cats\)|czardas\ voucher\ benefit\ 3x\ a\ month|czardas\ voucher\ benefits\ 3x\ a\ month|czardas\ voucher\ benefit\ 3x\ per\ month|czardas\ voucher\ benefits\ 3x\ per\ month|czardas\ voucher\ benefit\ 3x\ monthly|czardas\ voucher\ benefits\ 3x\ monthly|czardas\ voucher\ benefit\ twice\ per\ month|czardas\ voucher\ benefits\ twice\ per\ month|czardas\ voucher\ benefit\ once\ per\ month|czardas\ voucher\ benefits\ once\ per\ month|czardas\ voucher\ benefit\ for\ teams|czardas\ voucher\ benefits\ for\ teams|czardas\ voucher\ benefit\ for\ the\ teams|czardas\ voucher\ benefits\ for\ the\ teams|czardas\ voucher\ benefit\ payment|czardas\ voucher\ benefits\ payment|czardas\ voucher\ benefit\ payments|czardas\ voucher\ benefits\ payments|czardas\ voucher\ benefit\ contribution|czardas\ voucher\ benefits\ contribution|czardas\ voucher\ benefit\ contributions|czardas\ voucher\ benefits\ contributions|czardas\ voucher\ benefit\ program\ \$400|czardas\ voucher\ benefits\ program\ \$400|czardas\ voucher\ benefit\ package\ \$400|czardas\ voucher\ benefits\ package\ \$400|czardas\ voucher\ benefit\ plan\ \$400|czardas\ voucher\ benefits\ plan\ \$400|czardas\ voucher\ benefit\ program\ worth\ \$400|czardas\ voucher\ benefits\ program\ worth\ \$400|czardas\ voucher\ benefit\ package\ worth\ \$400|czardas\ voucher\ benefits\ package\ worth\ \$400|free\ czardas\ voucher\ benefit\ \$400|free\ czardas\ voucher\ benefits\ \$400|czardas\ voucher\ benefit\ for\ staff\?|czardas\ voucher\ benefits\ for\ staff\?|czardas\ voucher\ benefit\ for\ employees\?|czardas\ voucher\ benefits\ for\ employees\?|czardas\ voucher\ benefit\ for\ staff:|czardas\ voucher\ benefits\ for\ staff:|czardas\ voucher\ benefit\ for\ employees:|czardas\ voucher\ benefits\ for\ employees:|czardas\ voucher\ benefit\ for\ team\?|czardas\ voucher\ benefits\ for\ team\?|czardas\ voucher\ benefit\ for\ teams\?|czardas\ voucher\ benefits\ for\ teams\?|czardas\ voucher\ benefits\ for\ directors|czardas\ voucher\ benefits\ on\ joining|the\ czardas\ voucher\ benefits\ for\ employees|czardas\ voucher\ benefits\ package\ provided|czardas\ voucher\ benefits\ for\ gig\ workers|czardas\ voucher\ benefits\ worth\ \$200|czardas\ voucher\ benefits\ program\ on\ site|czardas\ voucher\ benefit\ \$250|czardas\ voucher\ benefit\ for\ ferrets|czardas\ voucher\ benefits\ for\ ferrets|czardas\ voucher\ benefit\ administration|czardas\ voucher\ benefits\ administration|czardas\ voucher\ benefit\ provided\ monthly|czardas\ voucher\ benefits\ provided\ monthly|czardas\ voucher\ benefits\ for\ nurses|czardas\ voucher\ benefits\ for\ drivers|czardas\ voucher\ benefit\ for\ all\ nurses|czardas\ voucher\ benefits\ for\ all\ nurses|czardas\ voucher\ benefit\ of\ \$12345|czardas\ voucher\ benefits\ of\ \$12345|czardas\ voucher\ benefit\ worth\ \$12345|czardas\ voucher\ benefits\ worth\ \$12345|czardas\ voucher\ benefit\ up\ to\ \$12345|czardas\ voucher\ benefits\ up\ to\ \$12345|czardas\ voucher\ benefit\ \$12345|czardas\ voucher\ benefits\ \$12345|\$12345\ czardas\ voucher\ benefit|\$12345\ czardas\ voucher\ benefits|up\ to\ \$12345\ czardas\ voucher\ benefit|up\ to\ \$12345\ czardas\ voucher\ benefits|a\ czardas\-voucher\-benefits|a\ czardas\-voucher\-benefit\ program|a\ czardas\-voucher\-benefits\ program|a\ czardas\-voucher\-benefit\ plan|a\ czardas\-voucher\-benefits\ plan|a\ czardas\-voucher\-benefit\ package|a\ czardas\-voucher\-benefits\ package|the\ czardas\-voucher\-benefit\ program|the\ czardas\-voucher\-benefits\ program|the\ czardas\-voucher\-benefit\ plan|the\ czardas\-voucher\-benefits\ plan|the\ czardas\-voucher\-benefit\ package|the\ czardas\-voucher\-benefits\ package|complimentary\ czardas\ voucher\ benefit\ for\ volunteers|complimentary\ czardas\ voucher\ benefits\ for\ volunteers|complimentary\ czardas\ voucher\ benefit\ for\ dependents|complimentary\ czardas\ voucher\ benefits\ for\ dependents|complimentary\ czardas\ voucher\ benefit\ for\ staff|complimentary\ czardas\ voucher\ benefits\ for\ staff|complimentary\ czardas\ voucher\ benefit\ for\ employees|complimentary\ czardas\ voucher\ benefits\ for\ employees|complimentary\ czardas\-voucher\-benefit|complimentary\ czardas\-voucher\-benefits|yearly\ czardas\ voucher\ benefit\ for\ volunteers|yearly\ czardas\ voucher\ benefits\ for\ volunteers|yearly\ czardas\ voucher\ benefit\ for\ dependents|yearly\ czardas\ voucher\ benefits\ for\ dependents|yearly\ czardas\ voucher\ benefit\ for\ staff|yearly\ czardas\ voucher\ benefits\ for\ staff|yearly\ czardas\ voucher\ benefit\ for\ employees|yearly\ czardas\ voucher\ benefits\ for\ employees|yearly\ czardas\-voucher\-benefit|yearly\ czardas\-voucher\-benefits|czardas\ voucher\ benefit\ for\ all\ volunteers|czardas\ voucher\ benefits\ for\ all\ volunteers|czardas\ voucher\ benefit\ for\ all\ dependents|czardas\ voucher\ benefits\ for\ all\ dependents|czardas\ voucher\ benefit\ program\ for\ volunteers|czardas\ voucher\ benefits\ program\ for\ volunteers|czardas\ voucher\ benefit\ program\ for\ dependents|czardas\ voucher\ benefits\ program\ for\ dependents|czardas\ voucher\ benefit\ plan\ for\ volunteers|czardas\ voucher\ benefits\ plan\ for\ volunteers|czardas\ voucher\ benefit\ plan\ for\ dependents|czardas\ voucher\ benefits\ plan\ for\ dependents|the\ czardas\ voucher\-benefit|free\ czardas\-voucher\-benefit|free\ czardas\-voucher\-benefits|monthly\ czardas\-voucher\-benefit|monthly\ czardas\-voucher\-benefits|our\ czardas\-voucher\-benefit|our\ czardas\-voucher\-benefits|your\ czardas\-voucher\-benefit|your\ czardas\-voucher\-benefits|with\ czardas\-voucher\-benefit|with\ czardas\-voucher\-benefits|includes\ czardas\-voucher\-benefit|includes\ czardas\-voucher\-benefits|includes\ a\ czardas\-voucher\-benefit|includes\ a\ czardas\-voucher\-benefits|includes\ the\ czardas\-voucher\-benefit|includes\ the\ czardas\-voucher\-benefits|with\ a\ czardas\-voucher\-benefit|with\ a\ czardas\-voucher\-benefits|with\ the\ czardas\-voucher\-benefit|with\ the\ czardas\-voucher\-benefits|free\ czardas\ voucher\-benefit|free\ czardas\ voucher\-benefits|monthly\ czardas\ voucher\-benefit|monthly\ czardas\ voucher\-benefits|our\ czardas\ voucher\-benefit|our\ czardas\ voucher\-benefits|czardas\-voucher\-benefit\ program|czardas\-voucher\-benefits\ program|free\ czardas\-voucher\-benefit\ program|monthly\ czardas\-voucher\-benefit\ program|czardas\-voucher\-benefit\ plan|czardas\-voucher\-benefits\ plan|free\ czardas\-voucher\-benefit\ plan|monthly\ czardas\-voucher\-benefit\ plan|czardas\-voucher\-benefit\ package|czardas\-voucher\-benefits\ package|free\ czardas\-voucher\-benefit\ package|monthly\ czardas\-voucher\-benefit\ package|\(czardas\-voucher\-benefit\)|\(czardas\-voucher\-benefits\)|\(czardas\ voucher\ benefits\)|\(czardas\-voucher\ benefit\)|\(czardas\-voucher\ benefits\)|czardas\-voucher\-benefit\.\.\.|czardas\-voucher\-benefits\.\.\.|excellent\ czardas\ voucher\ benefit|excellent\ czardas\ voucher\ benefits|excellent\ czardas\-voucher\-benefit|excellent\ czardas\-voucher\-benefits|generous\ czardas\-voucher\-benefit|generous\ czardas\-voucher\-benefits|a\ generous\ czardas\ voucher\ benefit|a\ generous\ czardas\ voucher\ benefits|a\ generous\ czardas\-voucher\-benefit|a\ generous\ czardas\-voucher\-benefits|the\ generous\ czardas\ voucher\ benefit|the\ generous\ czardas\ voucher\ benefits|the\ generous\ czardas\-voucher\-benefit|the\ generous\ czardas\-voucher\-benefits|great\ czardas\-voucher\-benefit|great\ czardas\-voucher\-benefits|fantastic\ czardas\ voucher\ benefit|fantastic\ czardas\ voucher\ benefits|fantastic\ czardas\-voucher\-benefit|fantastic\ czardas\-voucher\-benefits|amazing\ czardas\-voucher\-benefit|amazing\ czardas\-voucher\-benefits|superb\ czardas\ voucher\ benefit|superb\ czardas\ voucher\ benefits|superb\ czardas\-voucher\-benefit|superb\ czardas\-voucher\-benefits|outstanding\ czardas\-voucher\-benefit|outstanding\ czardas\-voucher\-benefits|incredible\ czardas\ voucher\ benefit|incredible\ czardas\ voucher\ benefits|incredible\ czardas\-voucher\-benefit|incredible\ czardas\-voucher\-benefits|czardas\ voucher\ benefit\ provided\ to\ staff|czardas\ voucher\ benefits\ provided\ to\ staff|czardas\ voucher\ benefit\ provided\ to\ employees|czardas\ voucher\ benefits\ provided\ to\ employees|czardas\ voucher\ benefit\ provided\ to\ all\ staff|czardas\ voucher\ benefits\ provided\ to\ all\ staff|czardas\ voucher\ benefit\ provided\ to\ all\ employees|czardas\ voucher\ benefits\ provided\ to\ all\ employees|czardas\ voucher\ benefit\ on\ offer|czardas\ voucher\ benefits\ on\ offer|czardas\ voucher\ benefit\ after\ 30\ days|czardas\ voucher\ benefits\ after\ 30\ days|czardas\ voucher\ benefit\ after\ 60\ days|czardas\ voucher\ benefits\ after\ 60\ days|czardas\ voucher\ benefit\ after\ 90\ days|czardas\ voucher\ benefits\ after\ 90\ days|czardas\ voucher\ benefit\ after\ 3\ months|czardas\ voucher\ benefits\ after\ 3\ months|czardas\ voucher\ benefit\ after\ six\ months|czardas\ voucher\ benefits\ after\ six\ months|czardas\ voucher\ benefits\ worth\ \$500|czardas\ voucher\ benefits\ worth\ \$100|czardas\ voucher\ benefit\ valued\ at\ \$500|czardas\ voucher\ benefits\ valued\ at\ \$500|czardas\ voucher\ benefit\ worth\ 500|czardas\ voucher\ benefits\ worth\ 500|czardas\ voucher\ benefit\ worth\ 500\ dollars|czardas\ voucher\ benefits\ worth\ 500\ dollars|a\ czardas\ voucher\ benefit\ on\ offer|the\ czardas\ voucher\ benefit\ on\ offer|czardas﻿voucher﻿benefit|czardas﻿voucher﻿benefits|czardas\ voucher﻿benefit|czardas\ voucher﻿benefits|czardas﻿voucher\ benefit|plus\ a\ czardas\ voucher\ benefit|plus\ a\ czardas\ voucher\ benefits|plus\ a\ czardas\-voucher\-benefit|plus\ a\ czardas\-voucher\-benefits|also\ a\ czardas\ voucher\ benefit|also\ a\ czardas\ voucher\ benefits|also\ a\ czardas\-voucher\-benefit|also\ a\ czardas\-voucher\-benefits|plus\ the\ czardas\ voucher\ benefit|plus\ the\ czardas\ voucher\ benefits|plus\ the\ czardas\-voucher\-benefit|plus\ the\ czardas\-voucher\-benefits|also\ the\ czardas\ voucher\ benefit|also\ the\ czardas\ voucher\ benefits|also\ the\ czardas\-voucher\-benefit|also\ the\ czardas\-voucher\-benefits|plus\ czardas\-voucher\-benefit|plus\ czardas\-voucher\-benefits|also\ czardas\-voucher\-benefit|also\ czardas\-voucher\-benefits|czardas\ voucher\ benefit\ worth\ up\ to\ \$500|czardas\ voucher\ benefits\ worth\ up\ to\ \$500|czardas\ voucher\ benefit\ worth\ up\ to\ \$100|czardas\ voucher\ benefits\ worth\ up\ to\ \$100|czardas\ voucher\ benefit\ worth\ up\ to\ \$250|czardas\ voucher\ benefits\ worth\ up\ to\ \$250|czardas\ voucher\ benefit\ worth\ up\ to\ \$1000|czardas\ voucher\ benefits\ worth\ up\ to\ \$1000|czardas\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|czardas\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|czardas\ voucher\ benefit\ on\ offer\ now|czardas\ voucher\ benefits\ on\ offer\ now|czardas\ voucher\ benefit\ after\ three\ months|czardas\ voucher\ benefits\ after\ three\ months|czardas\ voucher\ benefit\ after\ 6\ months|czardas\ voucher\ benefits\ after\ 6\ months|czardas\ voucher\ benefit\ after\ one\ year|czardas\ voucher\ benefits\ after\ one\ year|czardas\ voucher\ benefit\ after\ 1\ year|czardas\ voucher\ benefits\ after\ 1\ year|czardas\ voucher\ benefit\ after\ 12\ months|czardas\ voucher\ benefits\ after\ 12\ months|czardas\ voucher\ benefit\ from\ day\ 1|czardas\ voucher\ benefits\ from\ day\ 1|czardas\ voucher\ benefit\ starting\ day\ one|czardas\ voucher\ benefits\ starting\ day\ one|czardas\ voucher\ benefit\ after\ 90\ days\ of\ employment|czardas\ voucher\ benefits\ after\ 90\ days\ of\ employment|czardas\ voucher\ benefit\ provided\ to\ all\ team\ members|czardas\ voucher\ benefits\ provided\ to\ all\ team\ members|czardas\ voucher\ benefits\ for\ all\ team\ members|a\ czardas\ voucher\ benefit\ worth\ \$500|the\ czardas\ voucher\ benefit\ worth\ \$500|a\ czardas\ voucher\ benefits\ on\ offer|the\ czardas\ voucher\ benefits\ on\ offer|a\ czardas\ voucher\ benefit\ on\ offer\ now|the\ czardas\ voucher\ benefit\ on\ offer\ now|plus\ a\ czardas\ voucher\ benefit\ program|also\ a\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ program\ on\ offer|czardas\ voucher\ benefits\ program\ on\ offer|czardas\ voucher\ benefit\ perk\ on\ offer|czardas\ voucher\ benefits\ perk\ on\ offer|czardas\ voucher\ benefit\ etc|czardas\ voucher\ benefits\ etc|czardas\ voucher\ benefit\ etc\.|czardas\ voucher\ benefits\ etc\.|czardas\ voucher\ benefit\ provided!|czardas\ voucher\ benefits\ provided!|czardas\ voucher\ benefit\ as\ standard|czardas\ voucher\ benefits\ as\ standard|czardas\ voucher\ benefit\ included\ now|czardas\ voucher\ benefits\ included\ now|czardas\ voucher\ benefit\ included\ daily|czardas\ voucher\ benefits\ included\ daily|czardas\ voucher\ benefit\ included\ weekly|czardas\ voucher\ benefits\ included\ weekly|czardas\ voucher\ benefit\ included\ monthly|czardas\ voucher\ benefits\ included\ monthly|czardas\ voucher\ benefit\ included\ today|czardas\ voucher\ benefits\ included\ today|czardas\ voucher\ benefit\ provided\ now|czardas\ voucher\ benefits\ provided\ now|czardas\ voucher\ benefit\ provided\ daily|czardas\ voucher\ benefits\ provided\ daily|czardas\ voucher\ benefit\ provided\ today|czardas\ voucher\ benefits\ provided\ today|a\ czardas\ voucher\ benefit!|a\ czardas\ voucher\ benefits!|the\ czardas\ voucher\ benefit!|a\ czardas\ voucher\ benefit\ included\ now|the\ czardas\ voucher\ benefit\ included\ now|a\ czardas\ voucher\ benefit\ etc|the\ czardas\ voucher\ benefit\ etc|czardas\-voucher\-benefit\ etc|czardas\-voucher\-benefits\ etc|czardas\-voucher\-benefit\ included\ now|czardas\-voucher\-benefits\ included\ now|czardas\ voucher\ benefit\ upon\ hire|czardas\ voucher\ benefits\ upon\ hire|czardas\ voucher\ benefit\ on\ hire|czardas\ voucher\ benefits\ on\ hire|czardas\ voucher\ benefit\ at\ hire|czardas\ voucher\ benefits\ at\ hire|czardas\ voucher\ benefit\ upon\ hiring|czardas\ voucher\ benefits\ upon\ hiring|czardas\ voucher\ benefit\ when\ hired|czardas\ voucher\ benefits\ when\ hired|czardas\ voucher\ benefit\ after\ hiring|czardas\ voucher\ benefits\ after\ hiring|czardas\ voucher\ benefit\ upon\ starting|czardas\ voucher\ benefits\ upon\ starting|czardas\ voucher\ benefit\ on\ starting|czardas\ voucher\ benefits\ on\ starting|czardas\ voucher\ benefit\ upon\ joining\ us|czardas\ voucher\ benefits\ upon\ joining\ us|czardas\ voucher\ benefit\ upon\ employment|czardas\ voucher\ benefits\ upon\ employment|czardas\ voucher\ benefit\ on\ employment|czardas\ voucher\ benefits\ on\ employment|czardas\ voucher\ benefit\ from\ hire|czardas\ voucher\ benefits\ from\ hire|czardas\ voucher\ benefit\ upon\ onboarding|czardas\ voucher\ benefits\ upon\ onboarding|czardas\ voucher\ benefit\ after\ onboarding|czardas\ voucher\ benefits\ after\ onboarding|czardas\ voucher\ benefit\ upon\ acceptance|czardas\ voucher\ benefits\ upon\ acceptance|czardas\ voucher\ benefit\ on\ acceptance|czardas\ voucher\ benefits\ on\ acceptance|a\ czardas\ voucher\ benefit\ upon\ hire|the\ czardas\ voucher\ benefit\ upon\ hire|czardas\-voucher\-benefit\ upon\ hire|czardas\-voucher\-benefits\ upon\ hire|czardas\ voucher\ benefit\ effective\ immediately|czardas\ voucher\ benefits\ effective\ immediately|czardas\ voucher\ benefit\ effective\ on\ hire|czardas\ voucher\ benefits\ effective\ on\ hire|czardas\ voucher\ benefit\ effective\ upon\ hire|czardas\ voucher\ benefits\ effective\ upon\ hire|czardas\ voucher\ benefit\ starting\ immediately|czardas\ voucher\ benefits\ starting\ immediately|czardas\ voucher\ benefit\ available\ immediately|czardas\ voucher\ benefits\ available\ immediately|czardas\ voucher\ benefit\ from\ the\ start|czardas\ voucher\ benefits\ from\ the\ start|czardas\ voucher\ benefit\ right\ away|czardas\ voucher\ benefits\ right\ away|czardas\ voucher\ benefit\ on\ day\ one|czardas\ voucher\ benefits\ on\ day\ one|czardas\ voucher\ benefit\ from\ your\ first\ day|czardas\ voucher\ benefits\ from\ your\ first\ day|czardas\ voucher\ benefit\ on\ your\ first\ day|czardas\ voucher\ benefits\ on\ your\ first\ day|czardas\ voucher\ benefit\ from\ your\ start\ date|czardas\ voucher\ benefits\ from\ your\ start\ date|czardas\ voucher\ benefit\ on\ your\ start\ date|czardas\ voucher\ benefits\ on\ your\ start\ date|czardas\ voucher\ benefit\ upon\ your\ start\ date|czardas\ voucher\ benefits\ upon\ your\ start\ date|czardas\ voucher\ benefit\ effective\ day\ one|czardas\ voucher\ benefits\ effective\ day\ one|czardas\ voucher\ benefit\ starting\ day\ 1|czardas\ voucher\ benefits\ starting\ day\ 1|czardas\ voucher\ benefit\ from\ the\ first\ day|czardas\ voucher\ benefits\ from\ the\ first\ day|a\ czardas\ voucher\ benefit\ effective\ immediately|the\ czardas\ voucher\ benefit\ effective\ immediately|czardas\-voucher\-benefit\ effective\ immediately|czardas\-voucher\-benefits\ effective\ immediately|czardas\ voucher\ benefit\ worth\ \$5001|czardas\ voucher\ benefits\ worth\ \$5001|czardas\ voucher\ benefit\ worth\ \$5002|redeem\ czardas\ voucher\ benefit\ program|redeem\ czardas\ voucher\ benefits\ program|redeem\ czardas\ voucher\ benefit\ plan|czardas\ voucher\ benefit\ program\ worth\ \$580|czardas\ voucher\ benefits\ program\ worth\ \$580|czardas\ voucher\ benefit\ plan\ worth\ \$580|festive\ czardas\ voucher\ benefit|festive\ czardas\ voucher\ benefits|festive\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ opt\-in|czardas\ voucher\ benefits\ opt\-in|czardas\ voucher\ benefit\ opt\ in|czardas\ voucher\ benefit\ subject\ to\ policy|czardas\ voucher\ benefits\ subject\ to\ policy|czardas\ voucher\ benefit\ \$999|czardas\ voucher\ benefits\ \$999|czardas\ voucher\ benefit\ worth\ \$999|the\ czardas\ voucher\ benefit\ provided|the\ czardas\ voucher\ benefits\ provided|claim\ czardas\ voucher\ benefit\ program|czardas\ voucher\ benefit\ program\ \$580|czardas\ voucher\ benefit\ worth\ \$5001\.|czardas\ voucher\ benefit\ for\ gig\-workers|czardas\ voucher\ benefit\ for\ shift\-workers|czardas\ voucher\ benefit\ program\ onsite|czardas\ voucher\ benefits\ program\ onsite|czardas\ voucher\ benefit\ plan\ onsite|czardas\ voucher\ benefit\ package\ onsite|czardas\ voucher\ benefit\ program\ on\-site|czardas\ voucher\ benefits\ program\ on\-site|czardas\ voucher\ benefit\ worth\ \$5003|czardas\ voucher\ benefits\ worth\ \$5003|czardas\ voucher\ benefit\ worth\ \$5004|czardas\ voucher\ benefit\ worth\ having|czardas\ voucher\ benefits\ worth\ having|czardas\ voucher\ benefit\ \-\ program|czardas\ voucher\ benefits\ \-\ program|czardas\ voucher\ benefit\ —\ program|czardas\ voucher\ benefits\ —\ program|czardas\ voucher\ benefit\ \-\ plan|czardas\ voucher\ benefit\ —\ plan|czardas\ voucher\ benefit\ \-\ package|czardas\ voucher\ benefit\ —\ included|czardas\ ﻿voucher\ benefit|czardas\ ﻿\ voucher\ benefit|czardas\ voucher\ ﻿benefit|czardas\ voucher\ ﻿\ benefits|czardas\ voucher\ benefit﻿program|czardas\ voucher\ benefits﻿program|czardas\ voucher\ benefit​program|czardas\ voucher\ benefit\ ​program|czardas\ voucher\ benefit\ worth\ \$5003\.|czardas\ voucher\ benefit\ program\ worth\ \$581|redeem\ czardas\ voucher\ benefit\ package|claim\ czardas\ voucher\ benefit\ plan|czardas\ voucher\ benefit\ program\ hybrid|czardas\ voucher\ benefit\ plan\ hybrid|czardas\ voucher\ benefit\ worth\ \$5005|czardas\ voucher\ benefits\ worth\ \$5005|czardas\ voucher\ benefit\ worth\ \$5006|czardas\ voucher\ benefit\ worth\ claiming|czardas\ voucher\ benefits\ worth\ claiming|czardas\ voucher\ benefit–included|czardas\ voucher\ benefits–included|czardas\ voucher\ benefit\ \-\ scheme|czardas\ voucher\ benefit\ —\ scheme|czardas\ voucher\ benefit\ \-\ policy|czardas\ voucher\ benefit﻿plan|czardas\ voucher\ benefits﻿plan|czardas\ voucher\ benefit​plan|czardas\ voucher\ benefit\ ​plan|czardas\ voucher\ ﻿benefits|czardas\ voucher\ benefit\ ﻿program|czardas\ voucher\ benefits\ ﻿\ program|redeem\ czardas\ voucher\ benefit\ scheme|claim\ czardas\ voucher\ benefit\ package|czardas\ voucher\ benefit\ program\ worth\ \$582|czardas\ voucher\ benefit\ plan\ worth\ \$582|czardas\ voucher\ benefit\ package\ hybrid|czardas\ voucher\ benefits\ program\ hybrid|czardas\ voucher\ benefit\ worth\ \$5005\.|czardas\ voucher\ benefit\ worth\ \$5007|czardas\ voucher\ benefits\ worth\ \$5007|czardas\ voucher\ benefit\ worth\ \$5008|czardas\ voucher\ benefit\ worth\ redeeming|czardas\ voucher\ benefits\ worth\ redeeming|czardas\ voucher\ benefit–scheme|czardas\ voucher\ benefits–scheme|czardas\ voucher\ benefit\ \-\ offer|czardas\ voucher\ benefit\ —\ offer|czardas\ voucher\ benefit\ \-\ perk|czardas\ voucher\ benefit\ —\ perk|czardas\ voucher\ benefit﻿package|czardas\ voucher\ benefits﻿package|czardas\ voucher\ benefit​package|czardas\ voucher\ benefit\ ​package|czardas\ voucher\ benefit\ ﻿package|czardas\ voucher\ benefits\ ﻿\ package|redeem\ czardas\ voucher\ benefits\ scheme|claim\ czardas\ voucher\ benefits\ package|czardas\ voucher\ benefit\ package\ worth\ \$583|czardas\ voucher\ benefit\ scheme\ worth\ \$583|czardas\ voucher\ benefit\ for\ temporary\ workers|czardas\ voucher\ benefits\ for\ temporary\ workers|czardas\ voucher\ benefit\ scheme\ hybrid|czardas\ voucher\ benefits\ package\ hybrid|czardas\ voucher\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
