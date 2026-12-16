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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futsal\ pass\ benefit|futsal\ pass\ benefit\ program|futsal\ pass\ provided\ benefit|futsal\ pass\ allowance\ benefit|futsal\ pass\ stipend\ benefit|futsal\ pass\ coverage\ benefit|futsal\ pass\ perk\ benefit\ program|futsal\ pass\ access\ benefit\ program|futsal\ pass\ benefit\ provided|employee\ futsal\ pass\ benefit|futsal\ pass\ benefit\ program\ provided|futsal\ pass\ benefits|futsal\ pass\ benefit\ included|futsal\ pass\ benefit\ package|includes\ futsal\ pass\ benefit|free\ futsal\ pass\ benefit|futsal\ pass\ benefit\-program|futsal\-pass\ benefit\-program|futsal\ pass\ benefit\ plan|futsal\ pass\ benefit\ offered|futsal\ pass\ benefits\ program|futsal\ pass\-benefit|futsal\-pass\ benefit|futsal\-pass\-benefit|futsal\ pass\-benefit\ program|futsal\ pass\ benefits\ package|employee\ futsal\ pass\ benefits|futsal\ pass\ benefits\ included|futsal\-pass\ benefits|futsal\ pass\ benefits\ plan|futsal\ pass\ benefits\ offered|includes\ futsal\ pass\ benefits|free\ futsal\ pass\ benefits|a\ futsal\ pass\ benefit|the\ futsal\ pass\ benefit|\(futsal\ pass\ benefit\)|futsal\ pass\ benefit\?|futsal\ pass\ benefit:|futsal\ pass\ benefits\ program\ provided|futsal–pass\ benefit|a\ futsal\ pass\ benefits|the\ futsal\ pass\ benefits|free\ futsal\ pass\ benefits\ program|includes\ futsal\ pass\ benefit\ program|free\ futsal\ pass\ benefit\ program|futsal\ pass\ benefit\ available|futsal\ pass\ benefits\ available|employee\ futsal\ pass\ benefits\ program|our\ futsal\ pass\ benefit|with\ futsal\ pass\ benefit|futsal\ pass–benefit|futsal\ pass\ benefit\ for\ employees|futsal\ pass\ benefits\ for\ employees|futsal\ pass\ benefit\ for\ all\ employees|futsal\ pass\ benefits\ for\ all\ employees|futsal\ pass\ benefit\ for\ staff|futsal\ pass\ benefits\ for\ staff|futsal\ pass\ benefit\ for\ all\ staff|futsal\ pass\ benefits\ for\ all\ staff|futsal—pass\ benefit|futsal\ pass—benefit|futsal—pass\ benefits|futsal\ pass—benefits|futsal–pass\ benefits|futsal\ pass–benefits|futsal\ pass\-benefits|futsal\-pass\-benefits|futsal\ pass\-benefits\ program|futsal\-pass\ benefits\ program|futsal\-pass\ benefit\ program|futsal\-pass\ benefit\ plan|futsal\-pass\ benefits\ plan|futsal\ pass\ benefit\ programs|futsal\ pass\ benefits\ programs|futsal\ pass\ benefits\-program|futsal–pass\ benefit\ program|futsal—pass\ benefit\ program|a\ futsal\ pass\ benefit\ program|the\ futsal\ pass\ benefit\ program|a\ futsal\ pass\ benefits\ program|futsal–pass–benefit|futsal–pass–benefits|futsal—pass—benefit|futsal\ pass\ benefit\ for\ team|futsal\ pass\ benefits\ for\ team|futsal\ pass\ benefit\ for\ the\ team|futsal\ pass\ benefits\ for\ the\ team|including\ futsal\ pass\ benefit|including\ futsal\ pass\ benefits|includes\ a\ futsal\ pass\ benefit|includes\ the\ futsal\ pass\ benefit|including\ a\ futsal\ pass\ benefit|including\ the\ futsal\ pass\ benefit|your\ futsal\ pass\ benefit|futsal\ pass\ benefit\ packages|futsal\ pass\ benefit\ plans|futsal\ pass\ benefits\ packages|futsal\ pass\ benefits\ plans|futsal\ pass\ benefit\ for\ everyone|futsal\ pass\ benefits\ for\ everyone|futsal\ pass\ benefit\ for\ members|futsal\ pass\ benefit\ for\ workers|futsal—pass—benefits|futsal\ pass\ benefit\ for\ team\ members|futsal\ pass\ benefits\ for\ team\ members|futsal\ pass\ benefit\ for\ the\ team\ members|futsal\ pass\ benefit\ for\ all\ team\ members|futsal\ pass\ benefit\ for\ colleagues|futsal\ pass\ benefits\ for\ colleagues|futsal\ pass\ benefit\ for\ teammates|futsal\ pass\ benefits\ for\ teammates|futsal\ pass\ benefits\ for\ workers|futsal\ pass\ benefit\ for\ all\ workers|futsal\ pass\ benefit\ for\ personnel|futsal\ pass\ benefits\ for\ personnel|futsal\ pass\ benefits\ for\ all\ workers|futsal\ pass\ benefit\ for\ all\ colleagues|futsal\ pass\ benefits\ for\ all\ colleagues|futsal\ pass\ benefit\ for\ all\ teammates|futsal\ pass\ benefits\ for\ all\ teammates|futsal\ pass\ benefit\ for\ all\ personnel|futsal\ pass\ benefits\ for\ all\ personnel|futsal\ pass\ benefits\ for\ all\ members|futsal\ pass\ benefit\ for\ all\ members|futsal\ pass\ benefit\ program\ for\ employees|futsal\ pass\ benefits\ program\ for\ employees|futsal\ pass\ benefit\ plan\ for\ staff|futsal\ pass\ benefits\ plan\ for\ staff|futsal\ pass\ benefit\ program\ for\ staff|futsal\ pass\ benefit\ plan\ for\ employees|futsal\ pass\ benefits\ program\ for\ staff|futsal\ pass\ benefits\ plan\ for\ employees|futsal\ pass\ benefit\ for\ our\ staff|futsal\ pass\ benefits\ for\ our\ staff|futsal\ pass\ benefit\ for\ our\ team|futsal\ pass\ benefits\ for\ our\ team|futsal\ pass\ benefit\ for\ our\ employees|employee\ futsal\ pass\ benefit\ program|employee\ futsal\ pass\ benefit\ plan|employees\ futsal\ pass\ benefit\ program|staff\ futsal\ pass\ benefit\ program|monthly\ futsal\ pass\ benefit|monthly\ futsal\ pass\ benefits|monthly\ futsal\ pass\ benefit\ program|monthly\ futsal\ pass\ benefits\ program|monthly\ futsal\ pass\ benefit\ plan|monthly\ futsal\ pass\ benefits\ plan|free\ futsal\ pass\ benefit\ plan|free\ futsal\ pass\ benefits\ plan|futsal\ pass\ benefit\ plan\ provided|futsal\ pass\ benefits\ plan\ provided|futsal\ pass\ benefit\ package\ provided|our\ futsal\ pass\ benefits|futsal\-pass\ benefit\ for\ staff|futsal\-pass\ benefits\ for\ staff|futsal\-pass\ benefit\ for\ employees|futsal\-pass\ benefit\ for\ team|futsal\-pass\ benefit\ for\ all\ employees|futsal\-pass\ benefit\ for\ all\ staff|futsal\ pass\ benefit\ for\ contractors|futsal\ pass\ benefits\ for\ contractors|futsal\ pass\ benefit\ scheme|futsal\ pass\ benefits\ scheme|a\ futsal\-pass\-benefit|a\ futsal\-pass\ benefit|a\ futsal\ pass\-benefit|the\ futsal\-pass\-benefit|the\ futsal\-pass\ benefits|the\ futsal\ pass\-benefits|the\ futsal\-pass\-benefits|futsal\-pass\ benefits\ programs|futsal\-pass\-benefits\ programs|futsal\ pass\-benefits\ programs|annual\ futsal\ pass\ benefit|annual\ futsal\ pass\ benefits|annual\ futsal\ pass\ benefit\ program|annual\ futsal\ pass\ benefit\ plan|futsal\ pass\ benefit\ for\ interns|futsal\ pass\ benefits\ for\ interns|futsal\ pass\ benefit\ program\ for\ interns|generous\ futsal\ pass\ benefit|generous\ futsal\ pass\ benefits|futsal\ pass\ benefit\ for\ you|futsal\ pass\ benefits\ for\ you|with\ a\ futsal\ pass\ benefit|with\ a\ futsal\ pass\ benefits|futsal\ pass\ benefit\ program\ for\ team|futsal\ pass\ benefits\ program\ for\ team|futsal\ pass\ benefit\ plan\ for\ team|futsal\ pass\ benefits\ plan\ for\ team|futsal\ pass\ benefit\ program\ for\ the\ team|futsal\ pass\ benefit\ plan\ for\ the\ team|futsal\ pass\ benefit\ program\ for\ our\ team|futsal\ pass\ benefit\ plan\ for\ our\ team|futsal\ pass\ benefit\ package\ for\ team|futsal\ pass\ benefits\ package\ for\ team|futsal\ pass\ benefit\ programs\ for\ team|futsal\ pass\ benefit\ plans\ for\ team|futsal\ pass\ benefit\ for\ new\ hires|futsal\ pass\ benefits\ for\ new\ hires|futsal\ pass\ benefit\ program\ for\ new\ hires|quarterly\ futsal\ pass\ benefit|quarterly\ futsal\ pass\ benefits|quarterly\ futsal\ pass\ benefit\ program|quarterly\ futsal\ pass\ benefit\ plan|futsal\ passs\ benefit|futsal\ passs\ benefits|futsal\ pass\ benefit\ monthly|futsal\ pass\ benefits\ monthly|wellness\ futsal\ pass\ benefit|futsal\ pass\ benefit\.\.\.|futsal\ pass\ benefit\ program\ for\ all\ employees|futsal\ pass\ benefit\ plan\ for\ all\ staff|futsal\ pass\ benefit\ package\ for\ employees|futsal\ pass\ benefit\ program\ for\ contractors|futsal\ pass\ benefit\ scheme\ for\ employees|futsal\ pass\ benefit\ available\ for\ employees|futsal\ pass\ benefit\ included\ for\ staff|futsal\ pass\ benefit\ stipend|futsal\ pass\ benefit\ of\ \$100|futsal\ pass\ benefits\ program\ for\ all\ employees|futsal\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ futsal\ pass\ benefit|free\ monthly\ futsal\ pass\ benefits|monthly\ free\ futsal\ pass\ benefit|free\ weekly\ futsal\ pass\ benefit|free\ annual\ futsal\ pass\ benefit|free\ quarterly\ futsal\ pass\ benefit|weekly\ futsal\ pass\ benefit|weekly\ futsal\ pass\ benefits|daily\ futsal\ pass\ benefit|daily\ futsal\ pass\ benefits|generous\ futsal\ pass\ benefit\ program|generous\ futsal\ pass\ benefits\ program|generous\ futsal\ pass\ benefit\ plan|generous\ futsal\ pass\ benefit\ package|monthly\ futsal\ pass\ benefit\ package|monthly\ futsal\ pass\ benefits\ package|annual\ futsal\ pass\ benefit\ package|quarterly\ futsal\ pass\ benefit\ package|weekly\ futsal\ pass\ benefit\ package|monthly\ futsal\ pass\ stipend\ benefit|futsal\ pass\ benefit\ entitlement|futsal\ pass\ benefits\ entitlement|futsal\ pass\ benefit\ offer|futsal\ pass\ benefits\ offer|futsal\ pass\ benefit\ perk|futsal\ pass\ benefits\ perk|futsal\ pass\ benefit\ available\ for\ staff|futsal\ pass\ benefit\ \(included\)|futsal\ pass\ benefits\ \(included\)|free\ futsal\ pass\ benefit\ for\ staff|free\ futsal\ pass\ benefits\ for\ staff|free\ futsal\ pass\ benefit\ for\ employees|free\ futsal\ pass\ benefits\ for\ employees|free\ futsal\ pass\ benefit\ for\ team|free\ futsal\ pass\ benefit\ for\ all\ staff|free\ futsal\ pass\ benefit\ for\ our\ staff|free\ futsal\ pass\ benefit\ for\ our\ team|our\ futsal\ pass\ benefit\ program|our\ futsal\ pass\ benefits\ program|our\ futsal\ pass\ benefit\ plan|our\ futsal\ pass\ benefits\ plan|our\ futsal\ pass\ benefit\ package|our\ futsal\ pass\ benefits\ package|your\ futsal\ pass\ benefit\ program|your\ futsal\ pass\ benefit\ plan|futsal\ pass\ benefit\ for\ remote\ staff|futsal\ pass\ benefits\ for\ remote\ staff|futsal\ pass\ benefit\ for\ remote\ employees|futsal\ pass\ benefits\ for\ remote\ employees|futsal\ pass\ benefit\ for\ remote\ team|futsal\ pass\ benefit\ for\ remote\ workers|futsal\ pass\ benefit\ for\ remote\ team\ members|remote\ futsal\ pass\ benefit|remote\ futsal\ pass\ benefits|remote\ futsal\ pass\ benefit\ program|futsal\ pass\ benefit\ for\ hybrid\ staff|futsal\ pass\ benefit\ for\ hybrid\ employees|hybrid\ futsal\ pass\ benefit|futsal\ pass\ benefit\ for\ on\-site\ staff|staff\ futsal\ pass\ benefit|staff\ futsal\ pass\ benefits|futsal\ pass\ benefit\ schemes|futsal\ pass\ benefits\ schemes|futsal\ pass\ benefit\ of\ \$50|futsal\ pass\ benefits\ of\ \$50|futsal\ pass\ benefit\ of\ \$25|futsal\ pass\ benefit\ of\ \$200|monthly\ free\ futsal\ pass\ benefits|free\ monthly\ futsal\ pass\ benefit\ program|with\ futsal\ pass\ benefits|with\ the\ futsal\ pass\ benefit|with\ the\ futsal\ pass\ benefits|our\ futsal\ pass\ benefit\ for\ staff|our\ futsal\ pass\ benefits\ for\ staff|our\ futsal\ pass\ benefit\ for\ employees|our\ futsal\ pass\ benefit\ for\ team|your\ futsal\ pass\ benefit\ for\ staff|futsal\ pass\ benefits\ provided|futsal\ pass\ benefit\ provided\ for\ staff|weekly\ futsal\ pass\ benefit\ program|weekly\ futsal\ pass\ benefits\ program|weekly\ futsal\ pass\ benefit\ plan|daily\ futsal\ pass\ benefit\ program|futsal\ pass\ benefit\ for\ part\-timers|futsal\ pass\ benefits\ for\ part\-timers|futsal\ pass\ benefit\ for\ part\-time\ staff|futsal\ pass\ benefit\ for\ full\-time\ staff|complimentary\ futsal\ pass\ benefit|complimentary\ futsal\ pass\ benefits|futsal\ pass\ benefit\ for\ vendors|futsal\ pass\ benefits\ for\ vendors|futsal\ pass\ benefit\ onsite|futsal\ pass\ benefits\ onsite|futsal\ pass\ benefit\ on\-site|futsal\ pass\ benefit\ for\ seasonal\ staff|futsal\ pass\ benefits\ for\ seasonal\ staff|futsal\ pass\ benefit\ for\ temporary\ staff|futsal\ pass\ benefits\ for\ temporary\ staff|futsal\ pass\ benefit\ for\ contract\ staff|futsal\ pass\ benefits\ for\ contract\ staff|futsal\ pass\ benefits\ for\ on\-site\ staff|futsal\ pass\ benefits\ for\ on\-site\ employees|futsal\ pass\ benefits\ for\ hybrid\ staff|futsal\ pass\ benefits\ for\ hybrid\ employees|futsal\ pass\ benefit\ for\ hybrid\ team|futsal\ pass\ benefits\ for\ hybrid\ team|futsal\ pass\ benefits\ for\ remote\ workers|futsal\ pass\ benefit\ for\ on\-site\ team|futsal\ pass\ benefits\ for\ on\-site\ team|futsal\ pass\ benefit\ for\ on\-site\ workers|futsal\ pass\ benefits\ for\ on\-site\ workers|futsal\ pass\ benefit\ included\ for\ everyone|futsal\ pass\ benefits\ included\ for\ everyone|futsal\ pass\ benefit\ \(free\)|futsal\ pass\ benefits\ \(free\)|futsal\ pass\ benefit\ for\ seasonal\ employees|futsal\ pass\ benefit\ for\ temporary\ employees|seasonal\ futsal\ pass\ benefit|temporary\ futsal\ pass\ benefit|futsal\ pass\ benefit\ for\ seasonal\ workers|futsal\ pass\ benefits\ for\ seasonal\ workers|futsal\ pass\ benefit\ for\ contract\ workers|futsal\ pass\ benefits\ for\ contract\ workers|futsal\ pass\ benefit\ for\ hybrid\ workers|futsal\ pass\ benefits\ for\ hybrid\ workers|futsal\ pass\ benefit\ options|futsal\ pass\ benefits\ options|futsal\ pass\ benefit\ option|futsal\ pass\ benefit\ for\ volunteers|futsal\ pass\ benefits\ for\ volunteers|futsal\ pass\ benefits\?|futsal\ pass\ benefits:|futsal\ pass\ benefits\.|futsal\ pass\ benefits!|futsal\ pass\ benefits\)|futsal\ pass\ benefit\ included\ for\ all|employees\ futsal\ pass\ benefit|employees\ futsal\ pass\ benefits|a\ futsal\ pass\ benefit\ for\ employees|a\ futsal\ pass\ benefit\ for\ staff|the\ futsal\ pass\ benefit\ for\ employees|the\ futsal\ pass\ benefit\ for\ staff|futsal\ pass\ benefit\ for\ the\ whole\ team|futsal\ pass\ benefits\ for\ the\ whole\ team|futsal\ pass\ benefit\ for\ everybody|futsal\ pass\ benefits\ for\ everybody|paid\ futsal\ pass\ benefit|paid\ futsal\ pass\ benefits|futsal\ pass\ benefit\ reimbursement|futsal\ pass\ benefits\ reimbursement|futsal\ pass\ benefit\ for\ new\ staff|futsal\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ futsal\ pass\ benefit|includes\ generous\ futsal\ pass\ benefit|futsal\ pass\ benefit\ for\ new\ employees|futsal\ pass\ benefits\ for\ new\ employees|futsal\ pass\ benefit\ for\ all|futsal\ pass\ benefits\ for\ all|futsal\ pass\ benefit\ for\ the\ staff|futsal\ pass\ benefits\ for\ the\ staff|futsal\ pass\ benefit\ for\ the\ employees|futsal\ pass\ benefits\ for\ the\ employees|futsal\ pass\ benefit\ for\ people|futsal\ pass\ benefits\ for\ people|futsal\ pass\ benefit\ for\ the\ office|futsal\ pass\ benefits\ for\ the\ office|offers\ futsal\ pass\ benefit|offers\ futsal\ pass\ benefits|futsal\ pass\ benefit\ at\ no\ cost|futsal\ pass\ benefits\ at\ no\ cost|futsal\ pass\ benefit\ annually|futsal\ pass\ benefits\ annually|futsal\ pass\ benefit\ yearly|futsal\ pass\ benefits\ yearly|futsal\ pass\ benefit\ for\ staff\ members|futsal\ pass\ benefits\ for\ staff\ members|futsal\ pass\ benefit\ of\ \$75|futsal\ pass\ benefit\ of\ \$150|futsal\ pass\ benefit\ of\ \$1000|yearly\ futsal\ pass\ benefit|yearly\ futsal\ pass\ benefits|we\ offer\ a\ futsal\ pass\ benefit|we\ offer\ futsal\ pass\ benefit|futsal\ pass\ benefit\ applies|futsal\ pass\ benefits\ apply|futsal\ pass\ benefit\ eligibility|futsal\ pass\ benefits\ eligibility|futsal\ pass\ benefit\ for\ freelancers|futsal\ pass\ benefits\ for\ freelancers|futsal\ pass\ benefit\ for\ gig\ workers|futsal\ pass\ benefit\ for\ shift\ workers|futsal\ pass\ benefit\ for\ night\ staff|futsal\ pass\ benefit\ for\ weekend\ staff|futsal\ pass\ benefit\ for\ hourly\ staff|futsal\ pass\ benefit\ for\ managers|futsal\ pass\ benefit\ for\ directors|futsal\ pass\ benefit\ for\ drivers|futsal\ pass\ benefit\ for\ nurses|futsal\ pass\ benefit\ for\ trainees|futsal\ pass\ benefit\ for\ part\-time\ workers|futsal\ pass\ benefits\ for\ part\-time\ workers|futsal\ pass\ benefit\ for\ full\-time\ workers|futsal\ pass\ benefits\ for\ full\-time\ workers|futsal\ pass\ benefit\ for\ our\ contractors|futsal\ pass\ benefits\ for\ our\ contractors|futsal\ pass\ benefit\ of\ \$250|futsal\ pass\ benefit\ of\ \$300|futsal\ pass\ benefit\ worth\ \$100|futsal\ pass\ benefit\ worth\ \$500|futsal\ pass\ benefit\ up\ to\ \$100|futsal\ pass\ benefits\ up\ to\ \$100|futsal\ pass\ benefit\ \(monthly\)|futsal\ pass\ benefits\ \(monthly\)|futsal\ pass\ benefit\ \(remote\)|futsal\ pass\ benefit\ \(for\ employees\)|futsal\ pass\ benefit\ subsidy|futsal\ pass\ benefit\ discount|futsal\ pass\ benefit\ voucher|subsidized\ futsal\ pass\ benefit|subsidized\ futsal\ pass\ benefits|company\ futsal\ pass\ benefit|company\ futsal\ pass\ benefits|futsal\ pass\ benefit\ –\ program|futsal\ pass\ benefit\ –\ included|futsal\ pass\ benefit!!|futsal\ pass\ benefits!!|futsal\ pass\ benefit!\?|futsal\ pass\ benefit\ for\ students|futsal\ pass\ benefits\ for\ students|futsal\ pass\ benefit\ for\ learners|futsal\ pass\ benefits\ for\ learners|futsal\ pass\ benefit\ for\ pupils|futsal\ pass\ benefit\ for\ teachers|futsal\ pass\ benefit\ for\ parents|futsal\ pass\ benefit\ for\ graduates|futsal\ pass\ benefit\ for\ alumni|futsal\ pass\ benefit\ for\ a\ student|student\ futsal\ pass\ benefit|student\ futsal\ pass\ benefits|futsal\ pass\ benefit\ credit|futsal\ pass\ benefits\ credit|futsal\ pass\ benefit\ credits|futsal\ pass\ benefit\ worth\ \$250|futsal\ pass\ benefits\ worth\ \$250|futsal\ pass\ benefit\ worth\ \$50|futsal\ pass\ benefit\ worth\ \$200|futsal\ pass\ benefit\ worth\ \$75|futsal\ pass\ benefit\ worth\ \$150|futsal\ pass\ benefit\ of\ \$500|futsal\ pass\ benefits\ of\ \$500|futsal\ pass\ benefit\ up\ to\ \$250|futsal\ pass\ benefits\ up\ to\ \$250|futsal\ pass\ benefit\ allowance|futsal\ pass\ benefits\ allowance|futsal\ pass\ benefit\ cashback|futsal\ pass\ benefit\ rebate|futsal\ pass\ benefit\ refund|futsal\ pass\ benefit\-programs|futsal\ pass\ benefits\-programs|futsal\ pass\ benefit\-plans|futsal\ pass\ benefit\-packages|futsal\ pass\ benefit–program|futsal\ pass\ benefit–programs|futsal\ pass\ benefit–plan|futsal\ pass\ benefit–plans|futsal\ pass\ benefit–package|futsal\ pass\ benefit–packages|futsal\ pass\ benefits–program|futsal\ pass\ benefits–programs|futsal\ pass\ benefit—program|futsal\ pass\ benefit—programs|futsal\ pass\ benefit—plan|futsal\ pass\ benefit—package|futsal\ pass\ benefit\ \(staff\)|futsal\ pass\ benefits\ \(staff\)|futsal\ pass\ benefit\ \(employees\)|futsal\ pass\ benefit\ \(team\)|futsal\ pass\ benefit\ \(all\ staff\)|futsal\ pass\ benefit\ \(everyone\)|futsal\ pass\ benefit\ \(for\ staff\)|no\ futsal\ pass\ benefit|no\ futsal\ pass\ benefits|futsal\ pass\ benefit\ policy|futsal\ pass\ benefits\ policy|futsal\ pass\ benefit\ policies|futsal\ pass\ benefits–plan|futsal\ pass\ benefits–plans|futsal\ pass\ benefits–package|futsal\ pass\ benefits–packages|futsal\ pass\ benefits—program|futsal\ pass\ benefits—programs|futsal\ pass\ benefits—plan|futsal\ pass\ benefits—plans|futsal\ pass\ benefits—package|futsal\ pass\ benefits—packages|futsal\ pass\ benefit—plans|futsal\ pass\ benefit—packages|futsal\ pass\ benefit\-perk|futsal\ pass\ benefit\-perks|futsal\ pass\ benefits\-perk|futsal\ pass\ benefit\-scheme|futsal\ pass\ benefit\-schemes|futsal\ pass\ benefit\-option|futsal\ pass\ benefit\-options|futsal\ pass\ benefit\-policy|futsal\ pass\ benefit\-policies|futsal\ pass\ benefit\-entitlement|futsal\ pass\ benefit\-reimbursement|futsal\ pass\ benefit\-stipend|futsal\ pass\ benefit\-allowance|a\ futsal\ pass\ benefit\ plan|a\ futsal\ pass\ benefit\ plans|a\ futsal\ pass\ benefit\ package|a\ futsal\ pass\ benefit\ packages|a\ futsal\ pass\ benefits\ plan|a\ futsal\ pass\ benefits\ package|a\ futsal\ pass\ benefit\ perk|a\ futsal\ pass\ benefit\ scheme|a\ futsal\ pass\ benefit\ policy|the\ futsal\ pass\ benefit\ plan|the\ futsal\ pass\ benefit\ package|the\ futsal\ pass\ benefits\ plan|the\ futsal\ pass\ benefits\ package|the\ futsal\ pass\ benefit\ perk|the\ futsal\ pass\ benefit\ scheme|futsal\ pass\ benefit\ today|futsal\ pass\ benefits\ today|futsal\ pass\ benefit\ now|futsal\ pass\ benefits\ now|futsal\ pass\ benefit\ plan\ today|futsal\ pass\ benefit\ program\ today|futsal\ pass\ benefit\ of\ \$400|futsal\ pass\ benefits\ of\ \$400|futsal\ pass\ benefit\ worth\ \$400|futsal\ pass\ benefits\ worth\ \$400|futsal\ pass\ benefit\ up\ to\ \$400|futsal\ pass\ benefits\ up\ to\ \$400|futsal\ pass\ benefit\ of\ \$600|futsal\ pass\ benefits\ of\ \$600|futsal\ pass\ benefit\ worth\ \$600|futsal\ pass\ benefits\ worth\ \$600|futsal\ pass\ benefit\ up\ to\ \$600|futsal\ pass\ benefits\ up\ to\ \$600|futsal\ pass\ benefit\ of\ \$800|futsal\ pass\ benefits\ of\ \$800|futsal\ pass\ benefit\ worth\ \$800|futsal\ pass\ benefits\ worth\ \$800|futsal\ pass\ benefit\ up\ to\ \$800|futsal\ pass\ benefits\ up\ to\ \$800|futsal\ pass\ benefit\ for\ dads|futsal\ pass\ benefits\ for\ dads|futsal\ pass\ benefit\ for\ fathers|futsal\ pass\ benefits\ for\ fathers|futsal\ pass\ benefits\ for\ parents|futsal\ pass\ benefit\ for\ crew|futsal\ pass\ benefits\ for\ crew|futsal\ pass\ benefit\ for\ aides|futsal\ pass\ benefits\ for\ aides|futsal\ pass\ benefit\ for\ temps|futsal\ pass\ benefits\ for\ temps|futsal\ pass\ benefit\ for\ helpers|futsal\ pass\ benefits\ for\ helpers|futsal\ pass\ benefit\ for\ apprentices|futsal\ pass\ benefits\ for\ apprentices|futsal\ pass\ benefit\ for\ applicants|futsal\ pass\ benefits\ for\ applicants|futsal\ pass\ benefit\ for\ candidates|futsal\ pass\ benefits\ for\ candidates|futsal\ pass\ benefit\ for\ executives|futsal\ pass\ benefits\ for\ executives|futsal\ pass\ benefit\ bonus|futsal\ pass\ benefits\ bonus|futsal\ pass\ benefit\ grant|futsal\ pass\ benefits\ grant|futsal\ pass\ benefit\ points|futsal\ pass\ benefits\ points|futsal\ pass\ benefit\ reward|futsal\ pass\ benefits\ reward|futsal\ pass\ benefit\ coverage|futsal\ pass\ benefits\ coverage|futsal\ pass\ benefit\ fund|futsal\ pass\ benefits\ fund|futsal\ pass\ benefit\ support|futsal\ pass\ benefits\ support|additional\ futsal\ pass\ benefit|additional\ futsal\ pass\ benefits|extra\ futsal\ pass\ benefit|extra\ futsal\ pass\ benefits|futsal\ pass\ benefit\ \$400|futsal\ pass\ benefits\ \$400|futsal\ pass\ benefit\ \$600|futsal\ pass\ benefits\ \$600|futsal\ pass\ benefit\ \$800|futsal\ pass\ benefits\ \$800|futsal\ pass\ benefit\ \$900|futsal\ pass\ benefits\ \$900|futsal\ pass\ benefit\ of\ \$900|futsal\ pass\ benefits\ of\ \$900|futsal\ pass\ benefit\ worth\ \$900|futsal\ pass\ benefits\ worth\ \$900|futsal\ pass\ benefit\ up\ to\ \$900|futsal\ pass\ benefits\ up\ to\ \$900|futsal\ pass\ benefit\ for\ moms|futsal\ pass\ benefits\ for\ moms|futsal\ pass\ benefit\ for\ mothers|futsal\ pass\ benefits\ for\ mothers|futsal\ pass\ benefit\ for\ kids|futsal\ pass\ benefits\ for\ kids|futsal\ pass\ benefit\ for\ children|futsal\ pass\ benefits\ for\ children|futsal\ pass\ benefit\ for\ seniors|futsal\ pass\ benefits\ for\ seniors|futsal\ pass\ benefit\ for\ retirees|futsal\ pass\ benefits\ for\ retirees|futsal\ pass\ benefit\ for\ veterans|futsal\ pass\ benefits\ for\ veterans|futsal\ pass\ benefit\ for\ spouses|futsal\ pass\ benefits\ for\ spouses|futsal\ pass\ benefit\ for\ partners|futsal\ pass\ benefits\ for\ partners|futsal\ pass\ benefit\ for\ families|futsal\ pass\ benefits\ for\ families|futsal\ pass\ benefit\ for\ dependents|futsal\ pass\ benefits\ for\ dependents|futsal\ pass\ benefit\ card|futsal\ pass\ benefits\ card|futsal\ pass\ benefit\ pass|futsal\ pass\ benefits\ pass|futsal\ pass\ benefit\ access|futsal\ pass\ benefits\ access|futsal\ pass\ benefit\ entry|futsal\ pass\ benefits\ entry|futsal\ pass\ benefit\ \$1000|futsal\ pass\ benefits\ \$1000|futsal\ pass\ benefit\ worth\ \$1000|futsal\ pass\ benefits\ worth\ \$1000|futsal\ pass\ benefit\ up\ to\ \$1000|futsal\ pass\ benefits\ up\ to\ \$1000|futsal\ pass\ benefit\ \$125|futsal\ pass\ benefits\ \$125|futsal\ pass\ benefit\ \$175|futsal\ pass\ benefits\ \$175|futsal\ pass\ benefit\ for\ grandparents|futsal\ pass\ benefits\ for\ grandparents|futsal\ pass\ benefit\ for\ toddlers|futsal\ pass\ benefits\ for\ toddlers|futsal\ pass\ benefit\ for\ infants|futsal\ pass\ benefits\ for\ infants|futsal\ pass\ benefit\ for\ babies|futsal\ pass\ benefits\ for\ babies|futsal\ pass\ benefit\ for\ teens|futsal\ pass\ benefits\ for\ teens|futsal\ pass\ benefit\ for\ teenagers|futsal\ pass\ benefits\ for\ teenagers|futsal\ pass\ benefit\ for\ adults|futsal\ pass\ benefits\ for\ adults|futsal\ pass\ benefit\ for\ women|futsal\ pass\ benefits\ for\ women|futsal\ pass\ benefit\ for\ men|futsal\ pass\ benefits\ for\ men|futsal\ pass\ benefit\ for\ girls|futsal\ pass\ benefits\ for\ girls|futsal\ pass\ benefit\ for\ boys|futsal\ pass\ benefits\ for\ boys|futsal\ pass\ benefit\ ticket|futsal\ pass\ benefits\ ticket|futsal\ pass\ benefits\ voucher|futsal\ pass\ benefit\ membership|futsal\ pass\ benefits\ membership|futsal\ pass\ benefit\ subscription|futsal\ pass\ benefits\ subscription|futsal\ pass\ benefit\ \$1500|futsal\ pass\ benefits\ \$1500|futsal\ pass\ benefit\ worth\ \$1500|futsal\ pass\ benefits\ worth\ \$1500|futsal\ pass\ benefit\ up\ to\ \$1500|futsal\ pass\ benefits\ up\ to\ \$1500|futsal\ pass\ benefit\ \$225|futsal\ pass\ benefits\ \$225|futsal\ pass\ benefit\ \$275|futsal\ pass\ benefits\ \$275|futsal\ pass\ benefit\ is\ included|futsal\ pass\ benefits\ are\ included|futsal\ pass\ benefit\ is\ provided|futsal\ pass\ benefits\ are\ provided|futsal\ pass\ benefit\ \-\ included|futsal\ pass\ benefits\ \-\ included|futsal\ pass\ benefit\ \-\ provided|futsal\ pass\ benefits\ \-\ provided|a\ monthly\ futsal\ pass\ benefit|a\ monthly\ futsal\ pass\ benefits|the\ monthly\ futsal\ pass\ benefit|futsal\ pass\ benefit\ per\ month|futsal\ pass\ benefits\ per\ month|futsal\ pass\ benefit\ per\ year|futsal\ pass\ benefits\ per\ year|futsal\ pass\ benefit\ \(worth\ \$100\)|futsal\ pass\ benefits\ \(worth\ \$100\)|futsal\ pass\ benefit\ \&\ more|futsal\ pass\ benefits\ \&\ more|futsal\ pass\ benefit\ from\ day\ one|futsal\ pass\ benefits\ from\ day\ one|futsal\ pass\ benefit\ for\ every\ employee|futsal\ pass\ benefits\ for\ every\ employee|futsal\ pass\ benefit\ for\ each\ employee|futsal\ pass\ benefits\ for\ each\ employee|futsal\ pass\ benefit\ for\ every\ worker|futsal\ pass\ benefits\ for\ every\ worker|futsal\ pass\ benefit\ for\ each\ worker|futsal\ pass\ benefits\ for\ each\ worker|futsal\ pass\ benefit\ for\ employee|futsal\ pass\ benefits\ for\ employee|futsal\ pass\ benefit\ for\ worker|futsal\ pass\ benefits\ for\ worker|futsal\ pass\ benefit\ for\ all\ the\ staff|futsal\ pass\ benefits\ for\ all\ the\ staff|futsal\ pass\ benefit\ for\ all\ the\ employees|futsal\ pass\ benefits\ for\ all\ the\ employees|futsal\ pass\ benefit\ perks|futsal\ pass\ benefits\ perks|futsal\ pass\ benefit\ weekly|futsal\ pass\ benefits\ weekly|futsal\ pass\ benefit\ \$700|futsal\ pass\ benefits\ \$700|futsal\ pass\ benefit\ \$500|futsal\ pass\ benefits\ \$500|futsal\ pass\ benefit\ worth\ \$950|futsal\ pass\ benefits\ worth\ \$950|futsal\ pass\ benefit\ worth\ \$700|futsal\ pass\ benefits\ worth\ \$700|futsal\ pass\ benefit\ up\ to\ \$700|futsal\ pass\ benefits\ up\ to\ \$700|futsal\ pass\ benefit\ for\ sons|futsal\ pass\ benefits\ for\ sons|futsal\ pass\ benefit\ for\ daughters|futsal\ pass\ benefits\ for\ daughters|futsal\ pass\ benefit\ for\ siblings|futsal\ pass\ benefits\ for\ siblings|futsal\ pass\ benefit\ for\ brothers|futsal\ pass\ benefits\ for\ brothers|futsal\ pass\ benefit\ for\ sisters|futsal\ pass\ benefits\ for\ sisters|futsal\ pass\ benefit\ for\ husbands|futsal\ pass\ benefits\ for\ husbands|futsal\ pass\ benefit\ for\ wives|futsal\ pass\ benefits\ for\ wives|futsal\ pass\ benefit\ for\ grandchildren|futsal\ pass\ benefits\ for\ grandchildren|futsal\ pass\ benefit\ for\ nieces|futsal\ pass\ benefits\ for\ nieces|futsal\ pass\ benefit\ for\ nephews|futsal\ pass\ benefits\ for\ nephews|futsal\ pass\ benefit\ for\ uncles|futsal\ pass\ benefits\ for\ uncles|futsal\ pass\ benefit\ for\ aunts|futsal\ pass\ benefits\ for\ aunts|futsal\ pass\ benefit\ for\ cousins|futsal\ pass\ benefits\ for\ cousins|futsal\ pass\ benefit\ wallet|futsal\ pass\ benefits\ wallet|futsal\ pass\ benefit\ gift|futsal\ pass\ benefits\ gift|futsal\ pass\ benefit\ coupon|futsal\ pass\ benefits\ coupon|futsal\ pass\ benefit\ deal|futsal\ pass\ benefits\ deal|futsal\ pass\ benefit\ credit\ card|futsal\ pass\ benefits\ credit\ card|futsal\ pass\ benefit\ gift\ card|futsal\ pass\ benefits\ gift\ card|futsal\ pass\ benefit\ \$2000|futsal\ pass\ benefits\ \$2000|futsal\ pass\ benefit\ worth\ \$2000|futsal\ pass\ benefits\ worth\ \$2000|futsal\ pass\ benefit\ up\ to\ \$2000|futsal\ pass\ benefits\ up\ to\ \$2000|futsal\ pass\ benefit\ \$325|futsal\ pass\ benefits\ \$325|futsal\ pass\ benefit\ \$375|futsal\ pass\ benefits\ \$375|futsal\ pass\ benefit…|futsal\ pass\ benefits…|futsal\ pass\ benefit\ …|futsal\ pass\ benefits\ …|futsal\ pass\ benefit\-|futsal\ pass\ benefits\-|futsal\ pass\ benefit\ \-|futsal\ pass\ benefits\ \-|futsal\ pass\ benefit–|futsal\ pass\ benefits–|futsal\ pass\ benefit—|futsal\ pass\ benefits—|futsal\ pass\ benefit\ wallet\ for\ employees|futsal\ pass\ benefits\ wallet\ for\ employees|futsal\ pass\ benefit\ wallet\ for\ staff|futsal\ pass\ benefits\ wallet\ for\ staff|futsal\ pass\ benefit\ for\ in\-laws|futsal\ pass\ benefits\ for\ in\-laws|futsal\ pass\ benefit\ for\ stepchildren|futsal\ pass\ benefits\ for\ stepchildren|futsal\ pass\ benefit\ for\ stepkids|futsal\ pass\ benefits\ for\ stepkids|futsal\ pass\ benefit\ for\ foster\ children|futsal\ pass\ benefits\ for\ foster\ children|futsal\ pass\ benefit\ for\ adopted\ children|futsal\ pass\ benefits\ for\ adopted\ children|futsal\ pass\ benefit\ for\ godchildren|futsal\ pass\ benefits\ for\ godchildren|futsal\ pass\ benefit\ for\ grandsons|futsal\ pass\ benefits\ for\ grandsons|futsal\ pass\ benefit\ for\ granddaughters|futsal\ pass\ benefits\ for\ granddaughters|futsal\ pass\ benefit\ for\ great\-grandchildren|futsal\ pass\ benefits\ for\ great\-grandchildren|futsal\ pass\ benefit\ for\ parents\-in\-law|futsal\ pass\ benefits\ for\ parents\-in\-law|futsal\ pass\ benefit\ for\ mothers\-in\-law|futsal\ pass\ benefits\ for\ mothers\-in\-law|futsal\ pass\ benefit\ for\ fathers\-in\-law|futsal\ pass\ benefits\ for\ fathers\-in\-law|futsal\ pass\ benefit\ for\ sisters\-in\-law|futsal\ pass\ benefits\ for\ sisters\-in\-law|futsal\ pass\ benefit\ for\ brothers\-in\-law|futsal\ pass\ benefits\ for\ brothers\-in\-law|futsal\ pass\ benefit\ check|futsal\ pass\ benefits\ check|futsal\ pass\ benefit\ payout|futsal\ pass\ benefits\ payout|futsal\ pass\ benefit\ app|futsal\ pass\ benefits\ app|futsal\ pass\ benefit\ portal|futsal\ pass\ benefits\ portal|futsal\ pass\ benefit\ account|futsal\ pass\ benefits\ account|futsal\ pass\ benefit\ balance|futsal\ pass\ benefits\ balance|futsal\ pass\ benefit\ \$2500|futsal\ pass\ benefits\ \$2500|futsal\ pass\ benefit\ worth\ \$2500|futsal\ pass\ benefits\ worth\ \$2500|futsal\ pass\ benefit\ up\ to\ \$2500|futsal\ pass\ benefits\ up\ to\ \$2500|futsal\ pass\ benefit\ \$100|futsal\ pass\ benefits\ \$100|futsal\ pass\ benefit\ \$425|futsal\ pass\ benefits\ \$425|futsal\ pass\ benefit\ \$475|futsal\ pass\ benefits\ \$475|futsal\ pass\ benefit\ each\ month|futsal\ pass\ benefits\ each\ month|futsal\ pass\ benefit\ every\ month|futsal\ pass\ benefits\ every\ month|futsal\ pass\ benefit\ each\ year|futsal\ pass\ benefits\ each\ year|futsal\ pass\ benefit\ every\ year|futsal\ pass\ benefits\ every\ year|futsal\ pass\ benefit\ each\ week|futsal\ pass\ benefits\ each\ week|futsal\ pass\ benefit\ every\ week|futsal\ pass\ benefits\ every\ week|futsal\ pass\ benefit\ each\ day|futsal\ pass\ benefits\ each\ day|futsal\ pass\ benefit\ every\ day|futsal\ pass\ benefits\ every\ day|futsal\ pass\ benefit\ per\ week|futsal\ pass\ benefits\ per\ week|futsal\ pass\ benefit\ per\ day|futsal\ pass\ benefits\ per\ day|futsal\ pass\ benefit;|futsal\ pass\ benefits;|futsal\ pass\ benefit,|futsal\ pass\ benefits,|futsal\ pass\ benefit\ check\ for\ employees|futsal\ pass\ benefits\ check\ for\ employees|futsal\ pass\ benefit\ account\ for\ staff|futsal\ pass\ benefits\ account\ for\ staff|free\ futsal\ pass\ benefits\ for\ all\ staff|free\ futsal\ pass\ benefit\ for\ all\ employees|free\ futsal\ pass\ benefits\ for\ all\ employees|free\ futsal\ pass\ benefits\ for\ team|free\ futsal\ pass\ benefit\ for\ volunteers|free\ futsal\ pass\ benefits\ for\ volunteers|free\ futsal\ pass\ benefit\ for\ workers|free\ futsal\ pass\ benefits\ for\ workers|free\ futsal\ pass\ benefit\ for\ everyone|free\ futsal\ pass\ benefits\ for\ everyone|free\ futsal\ pass\ benefit\ for\ team\ members|free\ futsal\ pass\ benefits\ for\ team\ members|free\ futsal\ pass\ benefit\ for\ colleagues|free\ futsal\ pass\ benefits\ for\ colleagues|includes\ futsal\ pass\ benefit\ for\ staff|includes\ futsal\ pass\ benefits\ for\ staff|includes\ futsal\ pass\ benefit\ for\ employees|includes\ futsal\ pass\ benefits\ for\ employees|includes\ futsal\ pass\ benefit\ for\ all\ staff|includes\ futsal\ pass\ benefits\ for\ all\ staff|includes\ futsal\ pass\ benefit\ for\ all\ employees|includes\ futsal\ pass\ benefits\ for\ all\ employees|includes\ futsal\ pass\ benefit\ for\ team|includes\ futsal\ pass\ benefits\ for\ team|includes\ futsal\ pass\ benefit\ for\ volunteers|includes\ futsal\ pass\ benefits\ for\ volunteers|includes\ futsal\ pass\ benefit\ for\ workers|includes\ futsal\ pass\ benefits\ for\ workers|includes\ futsal\ pass\ benefit\ for\ everyone|includes\ futsal\ pass\ benefits\ for\ everyone|includes\ futsal\ pass\ benefit\ for\ team\ members|includes\ futsal\ pass\ benefits\ for\ team\ members|includes\ futsal\ pass\ benefit\ for\ colleagues|includes\ futsal\ pass\ benefits\ for\ colleagues|with\ futsal\ pass\ benefit\ for\ staff|with\ futsal\ pass\ benefits\ for\ staff|with\ futsal\ pass\ benefit\ for\ employees|with\ futsal\ pass\ benefits\ for\ employees|with\ futsal\ pass\ benefit\ for\ all\ staff|with\ futsal\ pass\ benefits\ for\ all\ staff|with\ futsal\ pass\ benefit\ for\ all\ employees|with\ futsal\ pass\ benefits\ for\ all\ employees|with\ futsal\ pass\ benefit\ for\ team|with\ futsal\ pass\ benefits\ for\ team|with\ futsal\ pass\ benefit\ for\ volunteers|with\ futsal\ pass\ benefits\ for\ volunteers|with\ futsal\ pass\ benefit\ for\ workers|with\ futsal\ pass\ benefits\ for\ workers|with\ futsal\ pass\ benefit\ for\ everyone|with\ futsal\ pass\ benefits\ for\ everyone|with\ futsal\ pass\ benefit\ for\ team\ members|with\ futsal\ pass\ benefits\ for\ team\ members|with\ futsal\ pass\ benefit\ for\ colleagues|with\ futsal\ pass\ benefits\ for\ colleagues|our\ futsal\ pass\ benefits\ for\ employees|our\ futsal\ pass\ benefit\ for\ all\ staff|our\ futsal\ pass\ benefits\ for\ all\ staff|our\ futsal\ pass\ benefit\ for\ all\ employees|our\ futsal\ pass\ benefits\ for\ all\ employees|our\ futsal\ pass\ benefits\ for\ team|our\ futsal\ pass\ benefit\ for\ volunteers|our\ futsal\ pass\ benefits\ for\ volunteers|our\ futsal\ pass\ benefit\ for\ workers|our\ futsal\ pass\ benefits\ for\ workers|our\ futsal\ pass\ benefit\ for\ everyone|our\ futsal\ pass\ benefits\ for\ everyone|our\ futsal\ pass\ benefit\ for\ team\ members|our\ futsal\ pass\ benefits\ for\ team\ members|our\ futsal\ pass\ benefit\ for\ colleagues|our\ futsal\ pass\ benefits\ for\ colleagues|your\ futsal\ pass\ benefits\ for\ staff|your\ futsal\ pass\ benefit\ for\ employees|your\ futsal\ pass\ benefits\ for\ employees|your\ futsal\ pass\ benefit\ for\ all\ staff|your\ futsal\ pass\ benefits\ for\ all\ staff|your\ futsal\ pass\ benefit\ for\ all\ employees|your\ futsal\ pass\ benefits\ for\ all\ employees|your\ futsal\ pass\ benefit\ for\ team|your\ futsal\ pass\ benefits\ for\ team|your\ futsal\ pass\ benefit\ for\ volunteers|your\ futsal\ pass\ benefits\ for\ volunteers|your\ futsal\ pass\ benefit\ for\ workers|your\ futsal\ pass\ benefits\ for\ workers|your\ futsal\ pass\ benefit\ for\ everyone|your\ futsal\ pass\ benefits\ for\ everyone|your\ futsal\ pass\ benefit\ for\ team\ members|your\ futsal\ pass\ benefits\ for\ team\ members|your\ futsal\ pass\ benefit\ for\ colleagues|your\ futsal\ pass\ benefits\ for\ colleagues|futsal\ pass\ benefit\ for\ widows|futsal\ pass\ benefits\ for\ widows|futsal\ pass\ benefit\ for\ widowers|futsal\ pass\ benefits\ for\ widowers|futsal\ pass\ benefit\ for\ orphans|futsal\ pass\ benefits\ for\ orphans|futsal\ pass\ benefit\ for\ foster\ parents|futsal\ pass\ benefits\ for\ foster\ parents|futsal\ pass\ benefit\ for\ single\ parents|futsal\ pass\ benefits\ for\ single\ parents|futsal\ pass\ benefit\ for\ new\ parents|futsal\ pass\ benefits\ for\ new\ parents|futsal\ pass\ benefit\ for\ expecting\ mothers|futsal\ pass\ benefits\ for\ expecting\ mothers|futsal\ pass\ benefit\ for\ pregnant\ women|futsal\ pass\ benefits\ for\ pregnant\ women|futsal\ pass\ benefit\ helpline|futsal\ pass\ benefits\ helpline|futsal\ pass\ benefit\ hotline|futsal\ pass\ benefits\ hotline|futsal\ pass\ benefit\ center|futsal\ pass\ benefits\ center|futsal\ pass\ benefit\ centre|futsal\ pass\ benefits\ centre|futsal\ pass\ benefit\ office|futsal\ pass\ benefits\ office|futsal\ pass\ benefit\ desk|futsal\ pass\ benefits\ desk|futsal\ pass\ benefit\ line|futsal\ pass\ benefits\ line|futsal\ pass\ benefit\ \$3000|futsal\ pass\ benefits\ \$3000|futsal\ pass\ benefit\ worth\ \$3000|futsal\ pass\ benefits\ worth\ \$3000|futsal\ pass\ benefit\ up\ to\ \$3000|futsal\ pass\ benefits\ up\ to\ \$3000|futsal\ pass\ benefit\ \$525|futsal\ pass\ benefits\ \$525|futsal\ pass\ benefit\ \$575|futsal\ pass\ benefits\ \$575|futsal\ pass\ benefit\ twice\ a\ month|futsal\ pass\ benefits\ twice\ a\ month|futsal\ pass\ benefit\ twice\ a\ year|futsal\ pass\ benefits\ twice\ a\ year|futsal\ pass\ benefit\ once\ a\ month|futsal\ pass\ benefits\ once\ a\ month|futsal\ pass\ benefit\ once\ a\ year|futsal\ pass\ benefits\ once\ a\ year|futsal\ pass\ benefit\.\.|futsal\ pass\ benefits\.\.|free\ futsal\-pass\ benefit|free\ futsal\-pass\ benefits|includes\ futsal\-pass\ benefit|includes\ futsal\-pass\ benefits|with\ futsal\-pass\ benefit|with\ futsal\-pass\ benefits|our\ futsal\-pass\ benefit|our\ futsal\-pass\ benefits|your\ futsal\-pass\ benefit|your\ futsal\-pass\ benefits|a\ futsal\-pass\ benefits|the\ futsal\-pass\ benefit|monthly\ futsal\-pass\ benefit|monthly\ futsal\-pass\ benefits|annual\ futsal\-pass\ benefit|annual\ futsal\-pass\ benefits|generous\ futsal\-pass\ benefit|generous\ futsal\-pass\ benefits|paid\ futsal\-pass\ benefit|paid\ futsal\-pass\ benefits|futsal\-pass\ benefits\ for\ employees|futsal\-pass\ benefits\ for\ all\ staff|futsal\-pass\ benefits\ for\ all\ employees|futsal\-pass\ benefits\ for\ team|futsal\-pass\ benefit\ for\ volunteers|futsal\-pass\ benefits\ for\ volunteers|futsal\-pass\ benefit\ for\ workers|futsal\-pass\ benefits\ for\ workers|futsal\-pass\ benefit\ for\ everyone|futsal\-pass\ benefits\ for\ everyone|futsal\-pass\ benefit\ for\ team\ members|futsal\-pass\ benefits\ for\ team\ members|futsal\-pass\ benefit\ for\ colleagues|futsal\-pass\ benefits\ for\ colleagues|futsal\-pass\ benefit\ for\ contractors|futsal\-pass\ benefits\ for\ contractors|futsal\-pass\ benefit\ for\ interns|futsal\-pass\ benefits\ for\ interns|futsal\-pass\ benefit\ package|futsal\-pass\ benefits\ package|futsal\-pass\ benefit\ scheme|futsal\-pass\ benefits\ scheme|futsal\-pass\ benefit\ policy|futsal\-pass\ benefits\ policy|futsal\-pass\ benefit\ perk|futsal\-pass\ benefits\ perk|futsal\-pass\ benefit\ options|futsal\-pass\ benefits\ options|futsal\ pass\ benefit\ \$3500|futsal\ pass\ benefits\ \$3500|futsal\ pass\ benefit\ worth\ \$3500|futsal\ pass\ benefits\ worth\ \$3500|futsal\ pass\ benefit\ up\ to\ \$3500|futsal\ pass\ benefits\ up\ to\ \$3500|futsal\ pass\ benefit\ \$625|futsal\ pass\ benefits\ \$625|futsal\ pass\ benefit\ \$675|futsal\ pass\ benefits\ \$675|futsal\ pass\ benefit\ for\ stepparents|futsal\ pass\ benefits\ for\ stepparents|futsal\ pass\ benefit\ for\ stepmothers|futsal\ pass\ benefits\ for\ stepmothers|futsal\ pass\ benefit\ for\ stepfathers|futsal\ pass\ benefits\ for\ stepfathers|futsal\ pass\ benefit\ for\ godparents|futsal\ pass\ benefits\ for\ godparents|futsal\ pass\ benefit\ for\ godmothers|futsal\ pass\ benefits\ for\ godmothers|futsal\ pass\ benefit\ for\ godfathers|futsal\ pass\ benefits\ for\ godfathers|futsal\ pass\ benefit\ for\ boyfriends|futsal\ pass\ benefits\ for\ boyfriends|futsal\ pass\ benefit\ for\ girlfriends|futsal\ pass\ benefits\ for\ girlfriends|futsal\ pass\ benefit\ marketplace|futsal\ pass\ benefits\ marketplace|futsal\ pass\ benefit\ store|futsal\ pass\ benefits\ store|futsal\ pass\ benefit\ shop|futsal\ pass\ benefits\ shop|futsal\ pass\ benefit\ catalog|futsal\ pass\ benefits\ catalog|futsal\ pass\ benefit\ catalogue|futsal\ pass\ benefits\ catalogue|futsal\ pass\ benefit\ directory|futsal\ pass\ benefits\ directory|futsal\ pass\ benefit\ guide|futsal\ pass\ benefits\ guide|futsal\ pass\ benefit\ handbook|futsal\ pass\ benefits\ handbook|futsal\ pass\ benefit\ every\ other\ month|futsal\ pass\ benefits\ every\ other\ month|futsal\ pass\ benefit\ every\ other\ year|futsal\ pass\ benefits\ every\ other\ year|futsal\ pass\ benefit\ every\ other\ week|futsal\ pass\ benefits\ every\ other\ week|futsal\ pass\ benefit\ twice\ weekly|futsal\ pass\ benefits\ twice\ weekly|futsal\ pass\ benefit\ twice\ monthly|futsal\ pass\ benefits\ twice\ monthly|futsal\ pass\ benefit\ twice\ yearly|futsal\ pass\ benefits\ twice\ yearly|futsal\ pass\ benefit\ once\ weekly|futsal\ pass\ benefits\ once\ weekly|futsal\ pass\ benefits\.\.\.|"futsal\ pass\ benefit"|"futsal\ pass\ benefits"|'futsal\ pass\ benefit'|'futsal\ pass\ benefits'|“futsal\ pass\ benefit”|“futsal\ pass\ benefits”|‘futsal\ pass\ benefit’|‘futsal\ pass\ benefits’|\[futsal\ pass\ benefit\]|\[futsal\ pass\ benefits\]|\{futsal\ pass\ benefit\}|\{futsal\ pass\ benefits\}|«futsal\ pass\ benefit»|«futsal\ pass\ benefits»|\(futsal\ pass\ benefit|\(futsal\ pass\ benefits|\[futsal\ pass\ benefit|\[futsal\ pass\ benefits|futsal​\ pass\ benefit|futsal​\ pass\ benefits|futsal\ pass\ bene​fit|futsal\ pass\ bene​fits|futsal‌\ pass\ benefit|futsal‌\ pass\ benefits|futsal\ pass\ bene‌fit|futsal\ pass\ bene‌fits|futsal‍\ pass\ benefit|futsal‍\ pass\ benefits|futsal\ pass\ bene‍fit|futsal\ pass\ bene‍fits|futsal­\ pass\ benefit|futsal­\ pass\ benefits|futsal\ pass\ bene­fit|futsal\ pass\ bene­fits|futsal⁠\ pass\ benefit|futsal⁠\ pass\ benefits|futsal\ pass\ bene⁠fit|futsal\ pass\ bene⁠fits|futsal﻿\ pass\ benefit|futsal﻿\ pass\ benefits|futsal\ pass\ bene﻿fit|futsal\ pass\ bene﻿fits|futsal\ pass\ benefit\ \&\ perks|futsal\ pass\ benefits\ \&\ perks|futsal\ pass\ benefit\ \+\ perks|futsal\ pass\ benefits\ \+\ perks|futsal\ pass\ benefit\ \&\ benefits|futsal\ pass\ benefits\ \&\ benefits|futsal\ pass\ benefit\ \+\ benefits|futsal\ pass\ benefits\ \+\ benefits|futsal\ pass\ benefit\ \&\ extras|futsal\ pass\ benefits\ \&\ extras|futsal\ pass\ benefit\ \+\ extras|futsal\ pass\ benefits\ \+\ extras|plus\ futsal\ pass\ benefit|plus\ futsal\ pass\ benefits|plus\ futsal\ pass\ benefit\ program|plus\ futsal\ pass\ benefits\ program|also\ futsal\ pass\ benefit|also\ futsal\ pass\ benefits|also\ futsal\ pass\ benefit\ program|also\ futsal\ pass\ benefits\ program|our\ futsal\ pass\ benefit\ scheme|our\ futsal\ pass\ benefits\ scheme|our\ futsal\ pass\ benefit\ perk|our\ futsal\ pass\ benefits\ perk|your\ futsal\ pass\ benefits\ program|your\ futsal\ pass\ benefits\ plan|your\ futsal\ pass\ benefit\ package|your\ futsal\ pass\ benefits\ package|your\ futsal\ pass\ benefit\ scheme|your\ futsal\ pass\ benefits\ scheme|your\ futsal\ pass\ benefit\ perk|your\ futsal\ pass\ benefits\ perk|the\ futsal\ pass\ benefits\ program|the\ futsal\ pass\ benefits\ scheme|the\ futsal\ pass\ benefits\ perk|a\ futsal\ pass\ benefits\ scheme|a\ futsal\ pass\ benefits\ perk|free\ futsal\ pass\ benefit\ package|free\ futsal\ pass\ benefits\ package|free\ futsal\ pass\ benefit\ scheme|free\ futsal\ pass\ benefits\ scheme|free\ futsal\ pass\ benefit\ perk|free\ futsal\ pass\ benefits\ perk|staff\ futsal\ pass\ benefits\ program|staff\ futsal\ pass\ benefit\ plan|staff\ futsal\ pass\ benefits\ plan|staff\ futsal\ pass\ benefit\ package|staff\ futsal\ pass\ benefits\ package|staff\ futsal\ pass\ benefit\ scheme|staff\ futsal\ pass\ benefits\ scheme|staff\ futsal\ pass\ benefit\ perk|staff\ futsal\ pass\ benefits\ perk|employee\ futsal\ pass\ benefits\ plan|employee\ futsal\ pass\ benefit\ package|employee\ futsal\ pass\ benefits\ package|employee\ futsal\ pass\ benefit\ scheme|employee\ futsal\ pass\ benefits\ scheme|employee\ futsal\ pass\ benefit\ perk|employee\ futsal\ pass\ benefits\ perk|monthly\ futsal\ pass\ benefit\ scheme|monthly\ futsal\ pass\ benefits\ scheme|monthly\ futsal\ pass\ benefit\ perk|monthly\ futsal\ pass\ benefits\ perk|annual\ futsal\ pass\ benefits\ program|annual\ futsal\ pass\ benefits\ plan|annual\ futsal\ pass\ benefits\ package|annual\ futsal\ pass\ benefit\ scheme|annual\ futsal\ pass\ benefits\ scheme|annual\ futsal\ pass\ benefit\ perk|annual\ futsal\ pass\ benefits\ perk|generous\ futsal\ pass\ benefits\ plan|generous\ futsal\ pass\ benefits\ package|generous\ futsal\ pass\ benefit\ scheme|generous\ futsal\ pass\ benefits\ scheme|generous\ futsal\ pass\ benefit\ perk|generous\ futsal\ pass\ benefits\ perk|paid\ futsal\ pass\ benefit\ program|paid\ futsal\ pass\ benefits\ program|paid\ futsal\ pass\ benefit\ plan|paid\ futsal\ pass\ benefits\ plan|paid\ futsal\ pass\ benefit\ package|paid\ futsal\ pass\ benefits\ package|paid\ futsal\ pass\ benefit\ scheme|paid\ futsal\ pass\ benefits\ scheme|paid\ futsal\ pass\ benefit\ perk|paid\ futsal\ pass\ benefits\ perk|includes\ futsal\ pass\ benefits\ program|includes\ futsal\ pass\ benefit\ plan|includes\ futsal\ pass\ benefits\ plan|includes\ futsal\ pass\ benefit\ package|includes\ futsal\ pass\ benefits\ package|includes\ futsal\ pass\ benefit\ scheme|includes\ futsal\ pass\ benefits\ scheme|includes\ futsal\ pass\ benefit\ perk|includes\ futsal\ pass\ benefits\ perk|with\ futsal\ pass\ benefit\ program|with\ futsal\ pass\ benefits\ program|with\ futsal\ pass\ benefit\ plan|with\ futsal\ pass\ benefits\ plan|with\ futsal\ pass\ benefit\ package|with\ futsal\ pass\ benefits\ package|with\ futsal\ pass\ benefit\ scheme|with\ futsal\ pass\ benefits\ scheme|with\ futsal\ pass\ benefit\ perk|with\ futsal\ pass\ benefits\ perk|futsal\ pass\ benefit\ for\ fiances|futsal\ pass\ benefits\ for\ fiances|futsal\ pass\ benefit\ for\ fiancees|futsal\ pass\ benefits\ for\ fiancees|futsal\ pass\ benefit\ for\ roommates|futsal\ pass\ benefits\ for\ roommates|futsal\ pass\ benefit\ for\ housemates|futsal\ pass\ benefits\ for\ housemates|futsal\ pass\ benefit\ for\ neighbors|futsal\ pass\ benefits\ for\ neighbors|futsal\ pass\ benefit\ for\ neighbours|futsal\ pass\ benefits\ for\ neighbours|futsal\ pass\ benefit\ for\ guests|futsal\ pass\ benefits\ for\ guests|futsal\ pass\ benefit\ for\ visitors|futsal\ pass\ benefits\ for\ visitors|futsal\ pass\ benefit\ lounge|futsal\ pass\ benefits\ lounge|futsal\ pass\ benefit\ room|futsal\ pass\ benefits\ room|futsal\ pass\ benefit\ space|futsal\ pass\ benefits\ space|futsal\ pass\ benefit\ area|futsal\ pass\ benefits\ area|futsal\ pass\ benefit\ zone|futsal\ pass\ benefits\ zone|futsal\ pass\ benefit\ corner|futsal\ pass\ benefits\ corner|futsal\ pass\ benefit\ hub|futsal\ pass\ benefits\ hub|futsal\ pass\ benefit\ club|futsal\ pass\ benefits\ club|futsal\ pass\ benefit\ \$4000|futsal\ pass\ benefits\ \$4000|futsal\ pass\ benefit\ worth\ \$4000|futsal\ pass\ benefits\ worth\ \$4000|futsal\ pass\ benefit\ up\ to\ \$4000|futsal\ pass\ benefits\ up\ to\ \$4000|futsal\ pass\ benefit\ \$725|futsal\ pass\ benefits\ \$725|futsal\ pass\ benefit\ \$775|futsal\ pass\ benefits\ \$775|futsal\ pass\ benefit\ every\ fortnight|futsal\ pass\ benefits\ every\ fortnight|futsal\ pass\ benefit\ fortnightly|futsal\ pass\ benefits\ fortnightly|futsal\ pass\ benefit\ biweekly|futsal\ pass\ benefits\ biweekly|futsal\ pass\ benefit\ every\ two\ weeks|futsal\ pass\ benefits\ every\ two\ weeks|futsal\ pass\ benefit\ every\ two\ months|futsal\ pass\ benefits\ every\ two\ months|futsal\ pass\ benefit\~|futsal\ pass\ benefits\~|futsal\ pass\ benefit\*|futsal\ pass\ benefits\*|futsal\ pass\ benefit\ for\ landlords|futsal\ pass\ benefits\ for\ landlords|futsal\ pass\ benefit\ for\ landladies|futsal\ pass\ benefits\ for\ landladies|futsal\ pass\ benefit\ for\ tenants|futsal\ pass\ benefits\ for\ tenants|futsal\ pass\ benefit\ for\ renters|futsal\ pass\ benefits\ for\ renters|futsal\ pass\ benefit\ for\ homeowners|futsal\ pass\ benefits\ for\ homeowners|futsal\ pass\ benefit\ for\ residents|futsal\ pass\ benefits\ for\ residents|futsal\ pass\ benefit\ for\ occupants|futsal\ pass\ benefits\ for\ occupants|futsal\ pass\ benefit\ for\ dwellers|futsal\ pass\ benefits\ for\ dwellers|futsal\ pass\ benefit\ for\ lodgers|futsal\ pass\ benefits\ for\ lodgers|futsal\ pass\ benefit\ for\ boarders|futsal\ pass\ benefits\ for\ boarders|futsal\ pass\ benefit\ arena|futsal\ pass\ benefits\ arena|futsal\ pass\ benefit\ stadium|futsal\ pass\ benefits\ stadium|futsal\ pass\ benefit\ venue|futsal\ pass\ benefits\ venue|futsal\ pass\ benefit\ campus|futsal\ pass\ benefits\ campus|futsal\ pass\ benefit\ facility|futsal\ pass\ benefits\ facility|futsal\ pass\ benefit\ complex|futsal\ pass\ benefits\ complex|futsal\ pass\ benefit\ pavilion|futsal\ pass\ benefits\ pavilion|futsal\ pass\ benefit\ terrace|futsal\ pass\ benefits\ terrace|futsal\ pass\ benefit\ balcony|futsal\ pass\ benefits\ balcony|futsal\ pass\ benefit\ deck|futsal\ pass\ benefits\ deck|futsal\ pass\ benefit\ patio|futsal\ pass\ benefits\ patio|futsal\ pass\ benefit\ \$4500|futsal\ pass\ benefits\ \$4500|futsal\ pass\ benefit\ worth\ \$4500|futsal\ pass\ benefits\ worth\ \$4500|futsal\ pass\ benefit\ up\ to\ \$4500|futsal\ pass\ benefits\ up\ to\ \$4500|futsal\ pass\ benefit\ \$825|futsal\ pass\ benefits\ \$825|futsal\ pass\ benefit\ \$875|futsal\ pass\ benefits\ \$875|futsal\ pass\ benefit\ each\ quarter|futsal\ pass\ benefits\ each\ quarter|futsal\ pass\ benefit\ per\ quarter|futsal\ pass\ benefits\ per\ quarter|futsal\ pass\ benefit\ every\ semester|futsal\ pass\ benefits\ every\ semester|futsal\ pass\ benefit\ each\ semester|futsal\ pass\ benefits\ each\ semester|futsal\ pass\ benefit\ per\ semester|futsal\ pass\ benefits\ per\ semester|futsal\ pass\ benefit\ every\ trimester|futsal\ pass\ benefits\ every\ trimester|futsal\ pass\ benefit\^|futsal\ pass\ benefits\^|futsal\ pass\ benefit\#|futsal\ pass\ benefits\#|futsal\ pass\ benefit@|futsal\ pass\ benefits@|•futsal\ pass\ benefit|•futsal\ pass\ benefits|\*\ futsal\ pass\ benefit|\*\ futsal\ pass\ benefits|>\ futsal\ pass\ benefit|>\ futsal\ pass\ benefits|—\ futsal\ pass\ benefit|—\ futsal\ pass\ benefits|–\ futsal\ pass\ benefit|–\ futsal\ pass\ benefits|enjoy\ futsal\ pass\ benefit|enjoy\ futsal\ pass\ benefits|enjoy\ futsal\ pass\ benefit\ program|enjoy\ futsal\ pass\ benefits\ program|get\ futsal\ pass\ benefit|get\ futsal\ pass\ benefits|get\ futsal\ pass\ benefit\ program|get\ futsal\ pass\ benefits\ program|receive\ futsal\ pass\ benefit|receive\ futsal\ pass\ benefits|receive\ futsal\ pass\ benefit\ program|receive\ futsal\ pass\ benefits\ program|offering\ futsal\ pass\ benefit|offering\ futsal\ pass\ benefits|offering\ futsal\ pass\ benefit\ program|offering\ futsal\ pass\ benefits\ program|providing\ futsal\ pass\ benefit|providing\ futsal\ pass\ benefits|providing\ futsal\ pass\ benefit\ program|providing\ futsal\ pass\ benefits\ program|featuring\ futsal\ pass\ benefit|featuring\ futsal\ pass\ benefits|featuring\ futsal\ pass\ benefit\ program|featuring\ futsal\ pass\ benefits\ program|futsal\ pass\ benefit\ \&\ rewards|futsal\ pass\ benefits\ \&\ rewards|futsal\ pass\ benefit\ \+\ rewards|futsal\ pass\ benefits\ \+\ rewards|futsal\ pass\ benefit\ \&\ savings|futsal\ pass\ benefits\ \&\ savings|futsal\ pass\ benefit\ \+\ savings|futsal\ pass\ benefits\ \+\ savings|futsal\ pass\ benefit\ \&\ discounts|futsal\ pass\ benefits\ \&\ discounts|futsal\ pass\ benefit\ \+\ discounts|futsal\ pass\ benefits\ \+\ discounts|‹futsal\ pass\ benefit›|‹futsal\ pass\ benefits›|„futsal\ pass\ benefit“|„futsal\ pass\ benefits“|〈futsal\ pass\ benefit〉|〈futsal\ pass\ benefits〉|​futsal\ pass\ benefit|​futsal\ pass\ benefits|futsal\ pass\ benefit​|futsal\ pass\ benefits​|⁠futsal\ pass\ benefit|⁠futsal\ pass\ benefits|futsal\ pass\ benefit⁠|futsal\ pass\ benefits⁠|﻿futsal\ pass\ benefit|﻿futsal\ pass\ benefits|futsal\ pass\ benefit﻿|futsal\ pass\ benefits﻿|great\ futsal\ pass\ benefit|great\ futsal\ pass\ benefits|great\ futsal\ pass\ benefit\ program|discounted\ futsal\ pass\ benefit|discounted\ futsal\ pass\ benefits|discounted\ futsal\ pass\ benefit\ program|employer\-paid\ futsal\ pass\ benefit|employer\-paid\ futsal\ pass\ benefits|employer\-paid\ futsal\ pass\ benefit\ program|company\-paid\ futsal\ pass\ benefit|company\-paid\ futsal\ pass\ benefits|company\-paid\ futsal\ pass\ benefit\ program|exclusive\ futsal\ pass\ benefit|exclusive\ futsal\ pass\ benefits|exclusive\ futsal\ pass\ benefit\ program|premium\ futsal\ pass\ benefit|premium\ futsal\ pass\ benefits|premium\ futsal\ pass\ benefit\ program|futsal\ pass\ benefit\ after\ probation|futsal\ pass\ benefits\ after\ probation|futsal\ pass\ benefit\ for\ part\-time\ employees|futsal\ pass\ benefits\ for\ part\-time\ employees|futsal\ pass\ benefit\ for\ full\-time\ employees|futsal\ pass\ benefits\ for\ full\-time\ employees|futsal\ pass\ benefit\?\?|futsal\ pass\ benefits\?\?|futsal\ pass\ benefits!\?|futsal\ pass\ benefit\ for\ customers|futsal\ pass\ benefits\ for\ customers|futsal\ pass\ benefit\ for\ clients|futsal\ pass\ benefits\ for\ clients|futsal\ pass\ benefits\ for\ members|futsal\ pass\ benefit\ for\ subscribers|futsal\ pass\ benefits\ for\ subscribers|futsal\ pass\ benefit\ for\ patrons|futsal\ pass\ benefits\ for\ patrons|futsal\ pass\ benefit\ for\ shoppers|futsal\ pass\ benefits\ for\ shoppers|futsal\ pass\ benefit\ for\ buyers|futsal\ pass\ benefits\ for\ buyers|futsal\ pass\ benefit\ for\ users|futsal\ pass\ benefits\ for\ users|futsal\ pass\ benefit\ studio|futsal\ pass\ benefits\ studio|futsal\ pass\ benefit\ gymnasium|futsal\ pass\ benefits\ gymnasium|futsal\ pass\ benefit\ courtyard|futsal\ pass\ benefits\ courtyard|futsal\ pass\ benefit\ garden|futsal\ pass\ benefits\ garden|futsal\ pass\ benefit\ rooftop|futsal\ pass\ benefits\ rooftop|futsal\ pass\ benefit\ clubhouse|futsal\ pass\ benefits\ clubhouse|futsal\ pass\ benefit\ lodge|futsal\ pass\ benefits\ lodge|futsal\ pass\ benefit\ resort|futsal\ pass\ benefits\ resort|futsal\ pass\ benefit\ \$5000|futsal\ pass\ benefits\ \$5000|futsal\ pass\ benefit\ worth\ \$5000|futsal\ pass\ benefits\ worth\ \$5000|futsal\ pass\ benefit\ up\ to\ \$5000|futsal\ pass\ benefits\ up\ to\ \$5000|futsal\ pass\ benefit\ \$925|futsal\ pass\ benefits\ \$925|futsal\ pass\ benefit\ \$975|futsal\ pass\ benefits\ \$975|futsal\ pass\ benefit\ per\ annum|futsal\ pass\ benefits\ per\ annum|futsal\ pass\ benefit\ each\ trimester|futsal\ pass\ benefits\ each\ trimester|futsal\ pass\ benefit\ per\ trimester|futsal\ pass\ benefits\ per\ trimester|futsal\ pass\ benefit\ every\ academic\ year|futsal\ pass\ benefits\ every\ academic\ year|futsal\ pass\ benefit\ each\ academic\ year|futsal\ pass\ benefits\ each\ academic\ year|claim\ futsal\ pass\ benefit|claim\ futsal\ pass\ benefits|redeem\ futsal\ pass\ benefit|redeem\ futsal\ pass\ benefits|unlock\ futsal\ pass\ benefit|unlock\ futsal\ pass\ benefits|access\ futsal\ pass\ benefit|access\ futsal\ pass\ benefits|explore\ futsal\ pass\ benefit|explore\ futsal\ pass\ benefits|discover\ futsal\ pass\ benefit|discover\ futsal\ pass\ benefits|futsal\ pass\ benefit\ \&\ bonuses|futsal\ pass\ benefits\ \&\ bonuses|futsal\ pass\ benefit\ \+\ bonuses|futsal\ pass\ benefits\ \+\ bonuses|futsal\ pass\ benefit\ \&\ offers|futsal\ pass\ benefits\ \&\ offers|futsal\ pass\ benefit\ \+\ offers|futsal\ pass\ benefits\ \+\ offers|futsal\ pass\ benefit\ \&\ deals|futsal\ pass\ benefits\ \&\ deals|futsal\ pass\ benefit\ \+\ deals|futsal\ pass\ benefits\ \+\ deals|《futsal\ pass\ benefit》|《futsal\ pass\ benefits》|「futsal\ pass\ benefit」|「futsal\ pass\ benefits」|【futsal\ pass\ benefit】|【futsal\ pass\ benefits】|futsal\ pass\ benefit%|futsal\ pass\ benefits%|amazing\ futsal\ pass\ benefit|amazing\ futsal\ pass\ benefits|amazing\ futsal\ pass\ benefit\ program|wonderful\ futsal\ pass\ benefit|wonderful\ futsal\ pass\ benefits|wonderful\ futsal\ pass\ benefit\ program|outstanding\ futsal\ pass\ benefit|outstanding\ futsal\ pass\ benefits|outstanding\ futsal\ pass\ benefit\ program|exceptional\ futsal\ pass\ benefit|exceptional\ futsal\ pass\ benefits|exceptional\ futsal\ pass\ benefit\ program|special\ futsal\ pass\ benefit|special\ futsal\ pass\ benefits|special\ futsal\ pass\ benefit\ program|unique\ futsal\ pass\ benefit|unique\ futsal\ pass\ benefits|unique\ futsal\ pass\ benefit\ program|\$200\ futsal\ pass\ benefit|\$200\ futsal\ pass\ benefits|\$500\ futsal\ pass\ benefit|\$500\ futsal\ pass\ benefits|futsal\ pass\ benefit\ up\ to\ \$500|futsal\ pass\ benefits\ up\ to\ \$500|futsal\ pass\ benefit\ on\ fridays|futsal\ pass\ benefits\ on\ fridays|futsal\ pass\ benefit\ on\ weekends|futsal\ pass\ benefits\ on\ weekends|futsal\ pass\ benefit\ every\ friday|futsal\ pass\ benefit\ each\ friday|futsal\ pass\ benefit\ for\ athletes|futsal\ pass\ benefits\ for\ athletes|futsal\ pass\ benefit\ for\ players|futsal\ pass\ benefits\ for\ players|futsal\ pass\ benefit\ for\ coaches|futsal\ pass\ benefits\ for\ coaches|futsal\ pass\ benefit\ for\ referees|futsal\ pass\ benefits\ for\ referees|futsal\ pass\ benefit\ for\ spectators|futsal\ pass\ benefits\ for\ spectators|futsal\ pass\ benefit\ for\ fans|futsal\ pass\ benefits\ for\ fans|futsal\ pass\ benefit\ for\ supporters|futsal\ pass\ benefits\ for\ supporters|futsal\ pass\ benefit\ field|futsal\ pass\ benefits\ field|futsal\ pass\ benefit\ court|futsal\ pass\ benefits\ court|futsal\ pass\ benefit\ pitch|futsal\ pass\ benefits\ pitch|futsal\ pass\ benefit\ rink|futsal\ pass\ benefits\ rink|futsal\ pass\ benefit\ pool|futsal\ pass\ benefits\ pool|futsal\ pass\ benefit\ track|futsal\ pass\ benefits\ track|futsal\ pass\ benefit\ trail|futsal\ pass\ benefits\ trail|futsal\ pass\ benefit\ beach|futsal\ pass\ benefits\ beach|futsal\ pass\ benefit\ \$5500|futsal\ pass\ benefits\ \$5500|futsal\ pass\ benefit\ worth\ \$5500|futsal\ pass\ benefits\ worth\ \$5500|futsal\ pass\ benefit\ up\ to\ \$5500|futsal\ pass\ benefits\ up\ to\ \$5500|futsal\ pass\ benefit\ \$1025|futsal\ pass\ benefits\ \$1025|futsal\ pass\ benefit\ \$1075|futsal\ pass\ benefits\ \$1075|futsal\ pass\ benefit\ each\ season|futsal\ pass\ benefits\ each\ season|futsal\ pass\ benefit\ per\ season|futsal\ pass\ benefits\ per\ season|futsal\ pass\ benefit\ every\ term|futsal\ pass\ benefits\ every\ term|futsal\ pass\ benefit\ each\ term|futsal\ pass\ benefits\ each\ term|futsal\ pass\ benefit\ per\ term|futsal\ pass\ benefits\ per\ term|join\ futsal\ pass\ benefit|join\ futsal\ pass\ benefits|try\ futsal\ pass\ benefit|try\ futsal\ pass\ benefits|book\ futsal\ pass\ benefit|book\ futsal\ pass\ benefits|reserve\ futsal\ pass\ benefit|reserve\ futsal\ pass\ benefits|schedule\ futsal\ pass\ benefit|schedule\ futsal\ pass\ benefits|attend\ futsal\ pass\ benefit|attend\ futsal\ pass\ benefits|futsal\ pass\ benefit\ \&\ prizes|futsal\ pass\ benefits\ \&\ prizes|futsal\ pass\ benefit\ \+\ prizes|futsal\ pass\ benefits\ \+\ prizes|futsal\ pass\ benefit\ \&\ gifts|futsal\ pass\ benefits\ \&\ gifts|futsal\ pass\ benefit\ \+\ gifts|futsal\ pass\ benefits\ \+\ gifts|futsal\ pass\ benefit\ \&\ treats|futsal\ pass\ benefits\ \&\ treats|futsal\ pass\ benefit\ \+\ treats|futsal\ pass\ benefits\ \+\ treats|〔futsal\ pass\ benefit〕|〔futsal\ pass\ benefits〕|『futsal\ pass\ benefit』|『futsal\ pass\ benefits』|futsal\ pass\ benefit_|futsal\ pass\ benefits_|futsal\ pass\ benefit>|futsal\ pass\ benefits>|our\ weekly\ futsal\ pass\ benefit|our\ weekly\ futsal\ pass\ benefits|our\ monthly\ futsal\ pass\ benefit|our\ monthly\ futsal\ pass\ benefits|futsal\ pass\ benefits\ of\ \$75|weekly\ futsal\ pass\ benefits\ package|futsal\ pass\ benefit\ for\ casual\ staff|futsal\ pass\ benefits\ for\ casual\ staff|futsal\ pass\ benefit\ for\ agency\ staff|futsal\ pass\ benefits\ for\ agency\ staff|futsal\ pass\ benefit\ for\ associates|futsal\ pass\ benefits\ for\ associates|futsal\ pass\ benefit\ for\ consultants|futsal\ pass\ benefits\ for\ consultants|futsal\ pass\ benefit\ for\ bar\ staff|futsal\ pass\ benefits\ for\ bar\ staff|futsal\ pass\ benefit\ for\ leadership|futsal\ pass\ benefits\ for\ leadership|futsal\ pass\ benefit\ for\ supervisors|futsal\ pass\ benefits\ for\ supervisors|futsal\ pass\ benefit\ of\ 200\ dollars|futsal\ pass\ benefits\ of\ 200\ dollars|futsal\ pass\ benefit\ for\ employees\ only|futsal\ pass\ benefits\ for\ employees\ only|futsal\ pass\ benefit\ up\ to\ \$50|futsal\ pass\ benefits\ up\ to\ \$50|futsal\ pass\ benefit\ \$50|futsal\ pass\ benefits\ \$50|futsal\ pass\ benefit\ \-\ free|futsal\ pass\ benefits\ \-\ free|futsal\ pass\ benefit\ starting\ now|futsal\ pass\ benefits\ starting\ now|unlimited\ futsal\ pass\ benefit|unlimited\ futsal\ pass\ benefits|unlimited\ futsal\ pass\ benefit\ program|full\ futsal\ pass\ benefit|full\ futsal\ pass\ benefits|full\ futsal\ pass\ benefit\ program|comprehensive\ futsal\ pass\ benefit|comprehensive\ futsal\ pass\ benefits|comprehensive\ futsal\ pass\ benefit\ program|onsite\ futsal\ pass\ benefit|onsite\ futsal\ pass\ benefits|onsite\ futsal\ pass\ benefit\ program|on\-site\ futsal\ pass\ benefit|on\-site\ futsal\ pass\ benefits|on\-site\ futsal\ pass\ benefit\ program|futsal\ pass\ benefit\ programme|futsal\ pass\ benefits\ programme|futsal\ pass\ benefit\ programmes|futsal\ pass\ benefit\ \(annual\)|futsal\ pass\ benefits\ \(annual\)|futsal\ pass\ benefit\ covered|futsal\ pass\ benefits\ covered|futsal\ pass\ benefit\ upon\ joining|futsal\ pass\ benefits\ upon\ joining|futsal\ pass\ benefit\ on\ joining|futsal\ pass\ benefit\ when\ you\ join|futsal\ pass\ benefit\ program:|futsal\ pass\ benefit\ program\?|futsal\ pass\ benefits\ program:|\*\*futsal\ pass\ benefit\ program\*\*|\*futsal\ pass\ benefit\ program\*|futsal\ pass\ benefit\ deals|futsal\ pass\ benefit\ offers|futsal\ pass\ benefits\ deals|futsal\ pass\ benefits\ offers|futsal\ pass\ benefit\ included\?|futsal\ pass\ benefits\ included\?|futsal\ passes\ benefit|futsal\ passes\ benefits|futsal\ pass\ benefit\ guaranteed|futsal\ pass\ benefits\ guaranteed|futsal\ pass\ benefit\ on\ us|futsal\ pass\ benefits\ on\ us|futsal\ pass\ benefit\ too|futsal\ pass\ benefits\ too|futsal\ pass\ benefit\ in\ pay|futsal\ pass\ benefits\ in\ pay|futsal\ pass\ benefit\ \(level\ 2\)|futsal\ pass\ benefits\ \(level\ 2\)|futsal\ pass\ benefit\ level\ 2|futsal\ pass\ benefits\ level\ 2|futsal\ pass\ benefit\ \(level\ 3\)|futsal\ pass\ benefit\ level\ 3|futsal\ pass\ benefit\ \(optional\)|futsal\ pass\ benefits\ \(optional\)|futsal\ pass\ benefit\ \(voluntary\)|futsal\ pass\ benefits\ \(voluntary\)|futsal\ pass\ benefit\ \(elective\)|futsal\ pass\ benefits\ \(elective\)|futsal\ pass\ benefit\ \(extra\)|futsal\ pass\ benefits\ \(extra\)|futsal\ pass\ benefit\ \(bonus\)|futsal\ pass\ benefits\ \(bonus\)|futsal\ pass\ benefit\ \(additional\)|futsal\ pass\ benefits\ \(additional\)|futsal\ pass\ benefit\ \(available\)|futsal\ pass\ benefits\ \(available\)|futsal\ pass\ benefit\ \(offered\)|futsal\ pass\ benefits\ \(offered\)|futsal\ pass\ benefit\ \(provided\)|futsal\ pass\ benefits\ \(provided\)|futsal\ pass\ benefit\ \(complimentary\)|futsal\ pass\ benefits\ \(complimentary\)|futsal\ pass\ benefit\ \(free\ of\ charge\)|futsal\ pass\ benefits\ \(free\ of\ charge\)|futsal\ pass\ benefit\ \(at\ no\ cost\)|futsal\ pass\ benefits\ \(at\ no\ cost\)|futsal\ pass\ benefit\ \(where\ applicable\)|futsal\ pass\ benefits\ \(where\ applicable\)|futsal\ pass\ benefit\ \(subject\ to\ availability\)|futsal\ pass\ benefits\ \(subject\ to\ availability\)|futsal\ pass\ benefit\ \(terms\ apply\)|futsal\ pass\ benefits\ \(terms\ apply\)|futsal\ pass\ benefit\ optional|futsal\ pass\ benefits\ optional|optional\ futsal\ pass\ benefit|optional\ futsal\ pass\ benefits|futsal\ pass\ optional\ benefit|futsal\ pass\ optional\ benefits|futsal\ pass\ benefit\ as\ an\ extra|futsal\ pass\ benefits\ as\ an\ extra|futsal\ pass\ benefit\ as\ a\ bonus|futsal\ pass\ benefits\ as\ a\ bonus|futsal\ pass\ benefit\ where\ applicable|futsal\ pass\ benefits\ where\ applicable|futsal\ pass\ benefit\ subject\ to\ availability|futsal\ pass\ benefits\ subject\ to\ availability|futsal\ pass\ benefit\ terms\ apply|futsal\ pass\ benefits\ terms\ apply|futsal\ pass\ benefit\ at\ no\ extra\ cost|futsal\ pass\ benefits\ at\ no\ extra\ cost|futsal\ pass\ benefit\ free\ of\ charge|futsal\ pass\ benefits\ free\ of\ charge|futsal\ pass\ benefit\ at\ no\ charge|futsal\ pass\ benefits\ at\ no\ charge|futsal\ pass\ benefit\ as\ part\ of\ compensation|futsal\ pass\ benefits\ as\ part\ of\ compensation|futsal\ pass\ benefit\ available\ now|futsal\ pass\ benefits\ available\ now|futsal\ pass\ benefit\ to\ employees|futsal\ pass\ benefits\ to\ employees|futsal\ pass\ benefit\ offering|futsal\ pass\ benefits\ offering|futsal\ pass\ benefit\ as\ well|futsal\ pass\ benefits\ as\ well|futsal\ pass\ benefit\ daily|futsal\ pass\ benefits\ daily|futsal\ pass\ benefit\ at\ work|futsal\ pass\ benefits\ at\ work|futsal\ pass\ benefit\ on\ site|futsal\ pass\ benefits\ on\ site|futsal\ pass\ benefit\ program\ at\ work|futsal\ pass\ benefit\ program\ on\ site|futsal\ pass\ benefit—included|futsal\ pass\ benefits—included|futsal\ pass\ benefit\ \&\ program|futsal\ pass\ benefits\ \&\ program|futsal\ pass\ benefit\ \(no\ cost\)|futsal\ pass\ benefits\ \(no\ cost\)|futsal\ pass\ benefit\ for\ the\ season|futsal\ pass\ benefits\ for\ the\ season|futsal\ pass\ benefit\ annual|futsal\ pass\ benefits\ annual|eligible\ for\ futsal\ pass\ benefit|eligible\ for\ futsal\ pass\ benefits|futsal\ pass\ benefit\ eligible|futsal\ pass\ benefits\ eligible|free\ futsal\ pass\ benefit\ \(optional\)|free\ futsal\ pass\ benefits\ \(optional\)|futsal\ pass\ benefit\ \(perk\)|futsal\ pass\ benefits\ \(perk\)|futsal\ pass\ benefit\ \(yearly\)|futsal\ pass\ benefits\ \(yearly\)|futsal\ pass\ benefit\ \(seasonal\)|futsal\ pass\ benefits\ \(seasonal\)|futsal\ pass\ benefit\ \(unlimited\)|futsal\ pass\ benefits\ \(unlimited\)|futsal\ pass\ benefit\ \(for\ all\)|futsal\ pass\ benefits\ \(for\ all\)|futsal\ pass\ benefit\ \(season\)|futsal\ pass\ benefits\ \(season\)|futsal\ pass\ benefit\ for\ cousin|futsal\ pass\ benefits\ for\ cousin|futsal\ pass\ benefit\ for\ son|futsal\ pass\ benefits\ for\ son|futsal\ pass\ benefit\ for\ daughter|futsal\ pass\ benefits\ for\ daughter|futsal\ pass\ benefit\ for\ brother|futsal\ pass\ benefits\ for\ brother|futsal\ pass\ benefit\ for\ sister|futsal\ pass\ benefits\ for\ sister|futsal\ pass\ benefit\ for\ husband|futsal\ pass\ benefits\ for\ husband|futsal\ pass\ benefit\ for\ wife|futsal\ pass\ benefits\ for\ wife|futsal\ pass\ benefit\ for\ niece|futsal\ pass\ benefits\ for\ niece|futsal\ pass\ benefit\ for\ nephew|futsal\ pass\ benefits\ for\ nephew|futsal\ pass\ benefit\ for\ uncle|futsal\ pass\ benefits\ for\ uncle|futsal\ pass\ benefit\ for\ aunt|futsal\ pass\ benefits\ for\ aunt|futsal\ pass\ benefit\ for\ grandchild|futsal\ pass\ benefits\ for\ grandchild|futsal\ pass\ benefit\ for\ sibling|futsal\ pass\ benefits\ for\ sibling|futsal\ pass\ benefit\ for\ parent|futsal\ pass\ benefits\ for\ parent|futsal\ pass\ benefit\ for\ mother|futsal\ pass\ benefits\ for\ mother|futsal\ pass\ benefit\ for\ father|futsal\ pass\ benefits\ for\ father|futsal\ pass\ benefit\ for\ child|futsal\ pass\ benefits\ for\ child|futsal\ pass\ benefit\ for\ spouse|futsal\ pass\ benefits\ for\ spouse|futsal\ pass\ benefit\ for\ partner|futsal\ pass\ benefits\ for\ partner|futsal\ pass\ benefit\ for\ dependent|futsal\ pass\ benefits\ for\ dependent|futsal\ pass\ benefit\ for\ retiree|futsal\ pass\ benefits\ for\ retiree|futsal\ pass\ benefit\ for\ veteran|futsal\ pass\ benefits\ for\ veteran|futsal\ pass\ benefit\ for\ senior|futsal\ pass\ benefits\ for\ senior|futsal\ pass\ benefit\ for\ grandparent|futsal\ pass\ benefits\ for\ grandparent|futsal\ pass\ benefit\ for\ toddler|futsal\ pass\ benefits\ for\ toddler|futsal\ pass\ benefit\ for\ infant|futsal\ pass\ benefits\ for\ infant|futsal\ pass\ benefit\ for\ baby|futsal\ pass\ benefits\ for\ baby|futsal\ pass\ benefit\ for\ teen|futsal\ pass\ benefits\ for\ teen|futsal\ pass\ benefit\ for\ teenager|futsal\ pass\ benefits\ for\ teenager|futsal\ pass\ benefit\ for\ adult|futsal\ pass\ benefits\ for\ adult|futsal\ pass\ benefit\ for\ woman|futsal\ pass\ benefits\ for\ woman|futsal\ pass\ benefit\ for\ man|futsal\ pass\ benefits\ for\ man|futsal\ pass\ benefit\ for\ girl|futsal\ pass\ benefits\ for\ girl|futsal\ pass\ benefit\ for\ boy|futsal\ pass\ benefits\ for\ boy|futsal\ pass\ benefit\ for\ your\ family|futsal\ pass\ benefits\ for\ your\ family|futsal\ pass\ benefit\ for\ family|futsal\ pass\ benefits\ for\ family|futsal\ pass\ benefit\ for\ your\ friends|futsal\ pass\ benefits\ for\ your\ friends|futsal\ pass\ benefit\ program\ included|futsal\ pass\ benefits\ program\ included|futsal\ pass\ benefit\ package\ included|futsal\ pass\ benefits\ package\ included|futsal\ pass\ benefit\ plan\ included|futsal\ pass\ benefits\ plan\ included|futsal\ pass\ benefit\ for\ coworkers|futsal\ pass\ benefits\ for\ coworkers|futsal\ pass\ benefit\ for\ co\-workers|futsal\ pass\ benefits\ for\ co\-workers|futsal\ pass\ benefit\ for\ coworker|futsal\ pass\ benefits\ for\ coworker|futsal\ pass\ benefit\ tomorrow|futsal\ pass\ benefits\ tomorrow|futsal\ pass\ benefit\ forever|futsal\ pass\ benefits\ forever|futsal\ pass\ benefit\ plus|futsal\ pass\ benefits\ plus|futsal\ pass\ benefit\ tonight|futsal\ pass\ benefits\ tonight|futsal\ pass\ benefit\ always|futsal\ pass\ benefits\ always|futsal\ pass\ benefit\ gym|futsal\ pass\ benefits\ gym|futsal\ pass\ benefit\ \(gym\)|futsal\ pass\ benefits\ \(gym\)|futsal\ pass\ benefit\ for\ friend|futsal\ pass\ benefits\ for\ friend|futsal\ pass\ benefit\ for\ friends|futsal\ pass\ benefits\ for\ friends|futsal\ pass\ benefit\ for\ grandma|futsal\ pass\ benefits\ for\ grandma|futsal\ pass\ benefit\ for\ grandpa|futsal\ pass\ benefits\ for\ grandpa|futsal\ pass\ benefit\ for\ roommate|futsal\ pass\ benefits\ for\ roommate|futsal\ pass\ benefit\ for\ boyfriend|futsal\ pass\ benefits\ for\ boyfriend|futsal\ pass\ benefit\ for\ girlfriend|futsal\ pass\ benefits\ for\ girlfriend|futsal\ pass\ benefit\ of\ \$650|futsal\ pass\ benefits\ of\ \$650|futsal\ pass\ benefit\ worth\ \$650|futsal\ pass\ benefits\ worth\ \$650|futsal\ pass\ benefit\ up\ to\ \$650|futsal\ pass\ benefits\ up\ to\ \$650|futsal\ pass\ benefit\ \$650|futsal\ pass\ benefits\ \$650|futsal\ pass\ benefit\ of\ \$750|futsal\ pass\ benefits\ of\ \$750|futsal\ pass\ benefit\ worth\ \$750|futsal\ pass\ benefits\ worth\ \$750|futsal\ pass\ benefit\ up\ to\ \$750|futsal\ pass\ benefits\ up\ to\ \$750|futsal\ pass\ benefit\ \$750|futsal\ pass\ benefits\ \$750|futsal\ pass\ benefit\ of\ \$850|futsal\ pass\ benefits\ of\ \$850|futsal\ pass\ benefit\ worth\ \$850|futsal\ pass\ benefits\ worth\ \$850|futsal\ pass\ benefit\ up\ to\ \$850|futsal\ pass\ benefits\ up\ to\ \$850|futsal\ pass\ benefit\ \$850|futsal\ pass\ benefits\ \$850|futsal\ pass\ benefit\ \(pool\)|futsal\ pass\ benefits\ \(pool\)|futsal\ pass\ benefit\ \(court\)|futsal\ pass\ benefits\ \(court\)|futsal\ pass\ benefit\ \(field\)|futsal\ pass\ benefits\ \(field\)|futsal\ pass\ benefit\ \(track\)|futsal\ pass\ benefits\ \(track\)|futsal\ pass\ benefit\ \(rink\)|futsal\ pass\ benefits\ \(rink\)|futsal\ pass\ benefit\ \(studio\)|futsal\ pass\ benefits\ \(studio\)|futsal\ pass\ benefit"|futsal\ pass\ benefits"|futsal\ pass\ benefit'|futsal\ pass\ benefits'|futsal\ pass\ benefit\]|futsal\ pass\ benefits\]|futsal\ pass\ benefit\}|futsal\ pass\ benefits\}|futsal\ pass\ benefit”|futsal\ pass\ benefits”|futsal\ pass\ benefit’|futsal\ pass\ benefits’|futsal\ pass\ benefit»|futsal\ pass\ benefits»|employer\ futsal\ pass\ benefit|employer\ futsal\ pass\ benefits|futsal\ pass\ benefit\ paid|futsal\ pass\ benefits\ paid|futsal\ pass\ benefit\ quarterly|futsal\ pass\ benefits\ quarterly|futsal\ pass\ benefit\ 2x\ a\ month|futsal\ pass\ benefits\ 2x\ a\ month|futsal\ pass\ benefit\ 2x\ per\ month|futsal\ pass\ benefits\ 2x\ per\ month|futsal\ pass\ benefit\ 2x\ monthly|futsal\ pass\ benefits\ 2x\ monthly|\-\ futsal\ pass\ benefit|\-\ futsal\ pass\ benefits|•\ futsal\ pass\ benefit|•\ futsal\ pass\ benefits|·\ futsal\ pass\ benefit|·\ futsal\ pass\ benefits|futsal\ pass\ benefit\ —|futsal\ pass\ benefits\ —|futsal\ pass\ benefit\ •|futsal\ pass\ benefits\ •|futsal\ pass\ benefit\ \(sauna\)|futsal\ pass\ benefits\ \(sauna\)|futsal\ pass\ benefit\ \(spa\)|futsal\ pass\ benefits\ \(spa\)|futsal\ pass\ benefit\ sauna|futsal\ pass\ benefits\ sauna|futsal\ pass\ benefit\ spa|futsal\ pass\ benefits\ spa|futsal\ pass\ benefit\ for\ pets|futsal\ pass\ benefits\ for\ pets|futsal\ pass\ benefit\ for\ pet|futsal\ pass\ benefits\ for\ pet|futsal\ pass\ benefit\ plus\ perks|futsal\ pass\ benefits\ plus\ perks|futsal\ pass\ benefit\ plus\ benefits|futsal\ pass\ benefits\ plus\ benefits|futsal\ pass\ benefit\ plus\ extras|futsal\ pass\ benefits\ plus\ extras|futsal\ pass\ benefit\ plus\ rewards|futsal\ pass\ benefits\ plus\ rewards|futsal\ pass\ benefit\ plus\ bonuses|futsal\ pass\ benefits\ plus\ bonuses|futsal\ pass\ benefit\ of\ \$450|futsal\ pass\ benefits\ of\ \$450|futsal\ pass\ benefit\ worth\ \$450|futsal\ pass\ benefits\ worth\ \$450|futsal\ pass\ benefit\ up\ to\ \$450|futsal\ pass\ benefits\ up\ to\ \$450|futsal\ pass\ benefit\ \$450|futsal\ pass\ benefits\ \$450|futsal\ pass\ benefit\ of\ \$550|futsal\ pass\ benefits\ of\ \$550|futsal\ pass\ benefit\ worth\ \$550|futsal\ pass\ benefits\ worth\ \$550|futsal\ pass\ benefit\ up\ to\ \$550|futsal\ pass\ benefits\ up\ to\ \$550|futsal\ pass\ benefit\ \$550|futsal\ pass\ benefits\ \$550|futsal\ pass\ benefit\ of\ \$350|futsal\ pass\ benefits\ of\ \$350|futsal\ pass\ benefit\ worth\ \$350|futsal\ pass\ benefits\ worth\ \$350|futsal\ pass\ benefit\ up\ to\ \$350|futsal\ pass\ benefits\ up\ to\ \$350|futsal\ pass\ benefit\ \$350|futsal\ pass\ benefits\ \$350|\$350\ futsal\ pass\ benefit|\$350\ futsal\ pass\ benefits|up\ to\ \$350\ futsal\ pass\ benefit|up\ to\ \$350\ futsal\ pass\ benefits|futsal\ pass\ benefit\ of\ \$1050|futsal\ pass\ benefits\ of\ \$1050|futsal\ pass\ benefit\ worth\ \$1050|futsal\ pass\ benefits\ worth\ \$1050|futsal\ pass\ benefit\ up\ to\ \$1050|futsal\ pass\ benefits\ up\ to\ \$1050|futsal\ pass\ benefit\ \$1050|futsal\ pass\ benefits\ \$1050|\$1050\ futsal\ pass\ benefit|\$1050\ futsal\ pass\ benefits|up\ to\ \$1050\ futsal\ pass\ benefit|up\ to\ \$1050\ futsal\ pass\ benefits|futsal\ pass\ benefit\ for\ dogs|futsal\ pass\ benefits\ for\ dogs|futsal\ pass\ benefit\ for\ cats|futsal\ pass\ benefits\ for\ cats|futsal\ pass\ benefit\ for\ pet\ owners|futsal\ pass\ benefits\ for\ pet\ owners|futsal\ pass\ benefit\ \(dogs\)|futsal\ pass\ benefits\ \(dogs\)|futsal\ pass\ benefit\ \(cats\)|futsal\ pass\ benefits\ \(cats\)|futsal\ pass\ benefit\ 3x\ a\ month|futsal\ pass\ benefits\ 3x\ a\ month|futsal\ pass\ benefit\ 3x\ per\ month|futsal\ pass\ benefits\ 3x\ per\ month|futsal\ pass\ benefit\ 3x\ monthly|futsal\ pass\ benefits\ 3x\ monthly|futsal\ pass\ benefit\ twice\ per\ month|futsal\ pass\ benefits\ twice\ per\ month|futsal\ pass\ benefit\ once\ per\ month|futsal\ pass\ benefits\ once\ per\ month|futsal\ pass\ benefit\ for\ teams|futsal\ pass\ benefits\ for\ teams|futsal\ pass\ benefit\ for\ the\ teams|futsal\ pass\ benefits\ for\ the\ teams|futsal\ pass\ benefit\ payment|futsal\ pass\ benefits\ payment|futsal\ pass\ benefit\ payments|futsal\ pass\ benefits\ payments|futsal\ pass\ benefit\ contribution|futsal\ pass\ benefits\ contribution|futsal\ pass\ benefit\ contributions|futsal\ pass\ benefits\ contributions|futsal\ pass\ benefit\ program\ \$400|futsal\ pass\ benefits\ program\ \$400|futsal\ pass\ benefit\ package\ \$400|futsal\ pass\ benefits\ package\ \$400|futsal\ pass\ benefit\ plan\ \$400|futsal\ pass\ benefits\ plan\ \$400|futsal\ pass\ benefit\ program\ worth\ \$400|futsal\ pass\ benefits\ program\ worth\ \$400|futsal\ pass\ benefit\ package\ worth\ \$400|futsal\ pass\ benefits\ package\ worth\ \$400|free\ futsal\ pass\ benefit\ \$400|free\ futsal\ pass\ benefits\ \$400|futsal\ pass\ benefit\ for\ staff\?|futsal\ pass\ benefits\ for\ staff\?|futsal\ pass\ benefit\ for\ employees\?|futsal\ pass\ benefits\ for\ employees\?|futsal\ pass\ benefit\ for\ staff:|futsal\ pass\ benefits\ for\ staff:|futsal\ pass\ benefit\ for\ employees:|futsal\ pass\ benefits\ for\ employees:|futsal\ pass\ benefit\ for\ team\?|futsal\ pass\ benefits\ for\ team\?|futsal\ pass\ benefit\ for\ teams\?|futsal\ pass\ benefits\ for\ teams\?|futsal\ pass\ benefits\ for\ directors|futsal\ pass\ benefits\ on\ joining|the\ futsal\ pass\ benefits\ for\ employees|futsal\ pass\ benefits\ package\ provided|futsal\ pass\ benefits\ for\ gig\ workers|futsal\ pass\ benefits\ program\ on\ site|futsal\ pass\ benefit\ for\ ferrets|futsal\ pass\ benefits\ for\ ferrets|futsal\ pass\ benefit\ administration|futsal\ pass\ benefits\ administration|futsal\ pass\ benefit\ provided\ monthly|futsal\ pass\ benefits\ provided\ monthly|futsal\ pass\ benefits\ for\ nurses|futsal\ pass\ benefits\ for\ drivers|futsal\ pass\ benefit\ for\ all\ nurses|futsal\ pass\ benefits\ for\ all\ nurses|futsal\ pass\ benefit\ of\ \$12345|futsal\ pass\ benefits\ of\ \$12345|futsal\ pass\ benefit\ worth\ \$12345|futsal\ pass\ benefits\ worth\ \$12345|futsal\ pass\ benefit\ up\ to\ \$12345|futsal\ pass\ benefits\ up\ to\ \$12345|futsal\ pass\ benefit\ \$12345|futsal\ pass\ benefits\ \$12345|\$12345\ futsal\ pass\ benefit|\$12345\ futsal\ pass\ benefits|up\ to\ \$12345\ futsal\ pass\ benefit|up\ to\ \$12345\ futsal\ pass\ benefits)[.!)]?$/.test(x));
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
