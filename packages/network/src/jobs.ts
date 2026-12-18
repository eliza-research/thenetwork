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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\ program|cornhole\ voucher\ provided\ benefit|cornhole\ voucher\ allowance\ benefit|cornhole\ voucher\ stipend\ benefit|cornhole\ voucher\ coverage\ benefit|cornhole\ voucher\ perk\ benefit\ program|cornhole\ voucher\ access\ benefit\ program|cornhole\ voucher\ benefit\ provided|employee\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ included|cornhole\ voucher\ benefit\ package|includes\ cornhole\ voucher\ benefit|free\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\-program|cornhole\-voucher\ benefit\-program|cornhole\ voucher\ benefit\ plan|cornhole\ voucher\ benefit\ offered|cornhole\ voucher\ benefits\ program|cornhole\ voucher\-benefit|cornhole\-voucher\ benefit|cornhole\-voucher\-benefit|cornhole\ voucher\-benefit\ program|cornhole\ voucher\ benefits\ package|employee\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefits\ included|cornhole\-voucher\ benefits|cornhole\ voucher\ benefits\ plan|cornhole\ voucher\ benefits\ offered|includes\ cornhole\ voucher\ benefits|free\ cornhole\ voucher\ benefits|a\ cornhole\ voucher\ benefit|the\ cornhole\ voucher\ benefit|\(cornhole\ voucher\ benefit\)|cornhole\ voucher\ benefit\?|cornhole\ voucher\ benefit:|cornhole–voucher\ benefit|a\ cornhole\ voucher\ benefits|the\ cornhole\ voucher\ benefits|free\ cornhole\ voucher\ benefits\ program|free\ cornhole\ voucher\ benefit\ program|cornhole\ voucher\ benefit\ available|cornhole\ voucher\ benefits\ available|our\ cornhole\ voucher\ benefit|with\ cornhole\ voucher\ benefit|cornhole\ voucher–benefit|cornhole\ voucher\ benefit\ for\ employees|cornhole\ voucher\ benefits\ for\ employees|cornhole\ voucher\ benefit\ for\ staff|cornhole\ voucher\ benefits\ for\ staff|cornhole\ voucher\ benefit\ for\ all\ staff|cornhole\ voucher\ benefits\ for\ all\ staff|cornhole—voucher\ benefit|cornhole\ voucher—benefit|cornhole—voucher\ benefits|cornhole\ voucher—benefits|cornhole–voucher\ benefits|cornhole\ voucher–benefits|cornhole\ voucher\-benefits|cornhole\-voucher\-benefits|cornhole\ voucher\-benefits\ program|cornhole\-voucher\ benefits\ program|cornhole\ voucher\ benefit\ for\ all\ employees|cornhole\ voucher\ benefits\ for\ all\ employees|cornhole\-voucher\ benefit\ program|cornhole\-voucher\ benefit\ plan|cornhole\-voucher\ benefits\ plan|cornhole\ voucher\ benefit\ programs|cornhole\ voucher\ benefits\ programs|cornhole\ voucher\ benefits\-program|cornhole–voucher\ benefit\ program|cornhole—voucher\ benefit\ program|a\ cornhole\ voucher\ benefit\ program|the\ cornhole\ voucher\ benefit\ program|a\ cornhole\ voucher\ benefits\ program|cornhole–voucher–benefit|cornhole–voucher–benefits|cornhole—voucher—benefit|cornhole\ voucher\ benefit\ for\ team|cornhole\ voucher\ benefits\ for\ team|cornhole\ voucher\ benefit\ for\ the\ team|cornhole\ voucher\ benefits\ for\ the\ team|including\ cornhole\ voucher\ benefit|including\ cornhole\ voucher\ benefits|includes\ a\ cornhole\ voucher\ benefit|includes\ the\ cornhole\ voucher\ benefit|including\ a\ cornhole\ voucher\ benefit|including\ the\ cornhole\ voucher\ benefit|your\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\ packages|cornhole\ voucher\ benefit\ plans|cornhole\ voucher\ benefits\ packages|cornhole\ voucher\ benefits\ plans|cornhole\ voucher\ benefit\ for\ everyone|cornhole\ voucher\ benefits\ for\ everyone|cornhole\ voucher\ benefit\ for\ members|cornhole\ voucher\ benefit\ for\ workers|cornhole—voucher—benefits|cornhole\ voucher\ benefit\ for\ colleagues|cornhole\ voucher\ benefits\ for\ colleagues|cornhole\ voucher\ benefit\ for\ teammates|cornhole\ voucher\ benefits\ for\ teammates|cornhole\ voucher\ benefits\ for\ workers|cornhole\ voucher\ benefit\ for\ all\ workers|cornhole\ voucher\ benefit\ for\ personnel|cornhole\ voucher\ benefits\ for\ personnel|cornhole\ voucher\ benefit\ for\ all\ members|cornhole\ voucher\ benefit\ program\ for\ employees|cornhole\ voucher\ benefits\ program\ for\ employees|cornhole\ voucher\ benefit\ plan\ for\ staff|cornhole\ voucher\ benefits\ plan\ for\ staff|cornhole\ voucher\ benefit\ program\ for\ staff|cornhole\ voucher\ benefit\ plan\ for\ employees|cornhole\ voucher\ benefits\ program\ for\ staff|cornhole\ voucher\ benefits\ plan\ for\ employees|cornhole\ voucher\ benefit\ for\ our\ staff|cornhole\ voucher\ benefits\ for\ our\ staff|cornhole\ voucher\ benefit\ for\ our\ team|cornhole\ voucher\ benefits\ for\ our\ team|cornhole\ voucher\ benefit\ for\ our\ employees|employee\ cornhole\ voucher\ benefit\ program|employee\ cornhole\ voucher\ benefits\ program|employee\ cornhole\ voucher\ benefit\ plan|employees\ cornhole\ voucher\ benefit\ program|staff\ cornhole\ voucher\ benefit\ program|monthly\ cornhole\ voucher\ benefit|monthly\ cornhole\ voucher\ benefits|monthly\ cornhole\ voucher\ benefit\ program|monthly\ cornhole\ voucher\ benefits\ program|monthly\ cornhole\ voucher\ benefit\ plan|monthly\ cornhole\ voucher\ benefits\ plan|free\ cornhole\ voucher\ benefit\ plan|free\ cornhole\ voucher\ benefits\ plan|cornhole\ voucher\ benefit\ plan\ provided|cornhole\ voucher\ benefits\ plan\ provided|cornhole\ voucher\ benefit\ program\ provided|cornhole\ voucher\ benefit\ package\ provided|our\ cornhole\ voucher\ benefits|cornhole\-voucher\ benefit\ for\ staff|cornhole\-voucher\ benefits\ for\ staff|cornhole\-voucher\ benefit\ for\ employees|cornhole\-voucher\ benefit\ for\ team|cornhole\-voucher\ benefit\ for\ all\ employees|cornhole\-voucher\ benefit\ for\ all\ staff|cornhole\ voucher\ benefit\ for\ contractors|cornhole\ voucher\ benefits\ for\ contractors|cornhole\ voucher\ benefit\ scheme|cornhole\ voucher\ benefits\ scheme|a\ cornhole\-voucher\-benefit|a\ cornhole\-voucher\ benefit|a\ cornhole\ voucher\-benefit|the\ cornhole\-voucher\-benefit|the\ cornhole\-voucher\ benefits|the\ cornhole\ voucher\-benefits|the\ cornhole\-voucher\-benefits|cornhole\-voucher\ benefits\ programs|cornhole\-voucher\-benefits\ programs|cornhole\ voucher\-benefits\ programs|annual\ cornhole\ voucher\ benefit|annual\ cornhole\ voucher\ benefits|annual\ cornhole\ voucher\ benefit\ program|annual\ cornhole\ voucher\ benefit\ plan|cornhole\ voucher\ benefit\ for\ interns|cornhole\ voucher\ benefits\ for\ interns|cornhole\ voucher\ benefit\ program\ for\ interns|generous\ cornhole\ voucher\ benefit|generous\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ for\ you|cornhole\ voucher\ benefits\ for\ you|with\ a\ cornhole\ voucher\ benefit|with\ a\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ program\ for\ team|cornhole\ voucher\ benefits\ program\ for\ team|cornhole\ voucher\ benefit\ plan\ for\ team|cornhole\ voucher\ benefits\ plan\ for\ team|cornhole\ voucher\ benefit\ program\ for\ the\ team|cornhole\ voucher\ benefit\ plan\ for\ the\ team|cornhole\ voucher\ benefit\ program\ for\ our\ team|cornhole\ voucher\ benefit\ plan\ for\ our\ team|cornhole\ voucher\ benefit\ package\ for\ team|cornhole\ voucher\ benefits\ package\ for\ team|cornhole\ voucher\ benefit\ programs\ for\ team|cornhole\ voucher\ benefit\ plans\ for\ team|cornhole\ voucher\ benefit\ for\ new\ hires|cornhole\ voucher\ benefits\ for\ new\ hires|cornhole\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ cornhole\ voucher\ benefit|quarterly\ cornhole\ voucher\ benefits|quarterly\ cornhole\ voucher\ benefit\ program|quarterly\ cornhole\ voucher\ benefit\ plan|cornhole\ vouchers\ benefit|cornhole\ vouchers\ benefits|cornhole\ voucher\ benefit\ monthly|cornhole\ voucher\ benefits\ monthly|wellness\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\.\.\.|cornhole\ voucher\ benefit\ program\ for\ all\ employees|cornhole\ voucher\ benefit\ plan\ for\ all\ staff|cornhole\ voucher\ benefit\ package\ for\ employees|cornhole\ voucher\ benefit\ program\ for\ contractors|cornhole\ voucher\ benefit\ scheme\ for\ employees|cornhole\ voucher\ benefit\ for\ all\ team\ members|cornhole\ voucher\ benefit\ available\ for\ employees|cornhole\ voucher\ benefit\ included\ for\ staff|cornhole\ voucher\ benefit\ stipend|cornhole\ voucher\ benefit\ of\ \$100|cornhole\ voucher\ benefits\ program\ for\ all\ employees|cornhole\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ cornhole\ voucher\ benefit|free\ monthly\ cornhole\ voucher\ benefits|monthly\ free\ cornhole\ voucher\ benefit|free\ weekly\ cornhole\ voucher\ benefit|free\ annual\ cornhole\ voucher\ benefit|free\ quarterly\ cornhole\ voucher\ benefit|weekly\ cornhole\ voucher\ benefit|weekly\ cornhole\ voucher\ benefits|daily\ cornhole\ voucher\ benefit|daily\ cornhole\ voucher\ benefits|generous\ cornhole\ voucher\ benefit\ program|generous\ cornhole\ voucher\ benefits\ program|generous\ cornhole\ voucher\ benefit\ plan|generous\ cornhole\ voucher\ benefit\ package|monthly\ cornhole\ voucher\ benefit\ package|monthly\ cornhole\ voucher\ benefits\ package|annual\ cornhole\ voucher\ benefit\ package|quarterly\ cornhole\ voucher\ benefit\ package|weekly\ cornhole\ voucher\ benefit\ package|monthly\ cornhole\ voucher\ stipend\ benefit|cornhole\ voucher\ benefit\ entitlement|cornhole\ voucher\ benefits\ entitlement|cornhole\ voucher\ benefit\ offer|cornhole\ voucher\ benefits\ offer|cornhole\ voucher\ benefit\ perk|cornhole\ voucher\ benefits\ perk|cornhole\ voucher\ benefit\ available\ for\ staff|cornhole\ voucher\ benefit\ \(included\)|cornhole\ voucher\ benefits\ \(included\)|free\ cornhole\ voucher\ benefit\ for\ staff|free\ cornhole\ voucher\ benefits\ for\ staff|free\ cornhole\ voucher\ benefit\ for\ employees|free\ cornhole\ voucher\ benefits\ for\ employees|free\ cornhole\ voucher\ benefit\ for\ team|free\ cornhole\ voucher\ benefit\ for\ all\ staff|free\ cornhole\ voucher\ benefit\ for\ our\ staff|free\ cornhole\ voucher\ benefit\ for\ our\ team|our\ cornhole\ voucher\ benefit\ program|our\ cornhole\ voucher\ benefits\ program|our\ cornhole\ voucher\ benefit\ plan|our\ cornhole\ voucher\ benefits\ plan|our\ cornhole\ voucher\ benefit\ package|our\ cornhole\ voucher\ benefits\ package|your\ cornhole\ voucher\ benefit\ program|your\ cornhole\ voucher\ benefit\ plan|cornhole\ voucher\ benefit\ for\ remote\ staff|cornhole\ voucher\ benefits\ for\ remote\ staff|cornhole\ voucher\ benefit\ for\ remote\ employees|cornhole\ voucher\ benefits\ for\ remote\ employees|cornhole\ voucher\ benefit\ for\ remote\ team|cornhole\ voucher\ benefit\ for\ remote\ workers|cornhole\ voucher\ benefit\ for\ remote\ team\ members|remote\ cornhole\ voucher\ benefit|remote\ cornhole\ voucher\ benefits|remote\ cornhole\ voucher\ benefit\ program|cornhole\ voucher\ benefit\ for\ hybrid\ staff|cornhole\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\ for\ on\-site\ staff|staff\ cornhole\ voucher\ benefit|staff\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ schemes|cornhole\ voucher\ benefits\ schemes|cornhole\ voucher\ benefit\ of\ \$50|cornhole\ voucher\ benefits\ of\ \$50|cornhole\ voucher\ benefit\ of\ \$25|cornhole\ voucher\ benefit\ of\ \$200|monthly\ free\ cornhole\ voucher\ benefits|free\ monthly\ cornhole\ voucher\ benefit\ program|with\ cornhole\ voucher\ benefits|with\ the\ cornhole\ voucher\ benefit|with\ the\ cornhole\ voucher\ benefits|our\ cornhole\ voucher\ benefit\ for\ staff|our\ cornhole\ voucher\ benefits\ for\ staff|our\ cornhole\ voucher\ benefit\ for\ employees|our\ cornhole\ voucher\ benefit\ for\ team|your\ cornhole\ voucher\ benefit\ for\ staff|cornhole\ voucher\ benefits\ provided|cornhole\ voucher\ benefit\ provided\ for\ staff|weekly\ cornhole\ voucher\ benefit\ program|weekly\ cornhole\ voucher\ benefits\ program|weekly\ cornhole\ voucher\ benefit\ plan|daily\ cornhole\ voucher\ benefit\ program|cornhole\ voucher\ benefit\ for\ part\-timers|cornhole\ voucher\ benefits\ for\ part\-timers|cornhole\ voucher\ benefit\ for\ part\-time\ staff|cornhole\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ cornhole\ voucher\ benefit|complimentary\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ for\ vendors|cornhole\ voucher\ benefits\ for\ vendors|cornhole\ voucher\ benefit\ onsite|cornhole\ voucher\ benefits\ onsite|cornhole\ voucher\ benefit\ on\-site|cornhole\ voucher\ benefit\ for\ seasonal\ staff|cornhole\ voucher\ benefits\ for\ seasonal\ staff|cornhole\ voucher\ benefit\ for\ temporary\ staff|cornhole\ voucher\ benefits\ for\ temporary\ staff|cornhole\ voucher\ benefit\ for\ contract\ staff|cornhole\ voucher\ benefits\ for\ contract\ staff|cornhole\ voucher\ benefits\ for\ on\-site\ staff|cornhole\ voucher\ benefits\ for\ on\-site\ employees|cornhole\ voucher\ benefits\ for\ hybrid\ staff|cornhole\ voucher\ benefits\ for\ hybrid\ employees|cornhole\ voucher\ benefit\ for\ hybrid\ team|cornhole\ voucher\ benefits\ for\ hybrid\ team|cornhole\ voucher\ benefits\ for\ remote\ workers|cornhole\ voucher\ benefit\ for\ on\-site\ team|cornhole\ voucher\ benefits\ for\ on\-site\ team|cornhole\ voucher\ benefit\ for\ on\-site\ workers|cornhole\ voucher\ benefits\ for\ on\-site\ workers|cornhole\ voucher\ benefit\ included\ for\ everyone|cornhole\ voucher\ benefits\ included\ for\ everyone|cornhole\ voucher\ benefit\ \(free\)|cornhole\ voucher\ benefits\ \(free\)|cornhole\ voucher\ benefit\ for\ seasonal\ employees|cornhole\ voucher\ benefit\ for\ temporary\ employees|seasonal\ cornhole\ voucher\ benefit|temporary\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\ for\ seasonal\ workers|cornhole\ voucher\ benefits\ for\ seasonal\ workers|cornhole\ voucher\ benefit\ for\ contract\ workers|cornhole\ voucher\ benefits\ for\ contract\ workers|cornhole\ voucher\ benefit\ for\ hybrid\ workers|cornhole\ voucher\ benefits\ for\ hybrid\ workers|cornhole\ voucher\ benefits\ for\ all\ workers|cornhole\ voucher\ benefit\ options|cornhole\ voucher\ benefits\ options|cornhole\ voucher\ benefit\ option|cornhole\ voucher\ benefit\ for\ volunteers|cornhole\ voucher\ benefits\ for\ volunteers|cornhole\ voucher\ benefits\?|cornhole\ voucher\ benefits:|cornhole\ voucher\ benefits\.|cornhole\ voucher\ benefits!|cornhole\ voucher\ benefits\)|cornhole\ voucher\ benefit\ included\ for\ all|employees\ cornhole\ voucher\ benefit|employees\ cornhole\ voucher\ benefits|a\ cornhole\ voucher\ benefit\ for\ employees|a\ cornhole\ voucher\ benefit\ for\ staff|the\ cornhole\ voucher\ benefit\ for\ employees|the\ cornhole\ voucher\ benefit\ for\ staff|cornhole\ voucher\ benefit\ for\ the\ whole\ team|cornhole\ voucher\ benefits\ for\ the\ whole\ team|cornhole\ voucher\ benefit\ for\ everybody|cornhole\ voucher\ benefits\ for\ everybody|paid\ cornhole\ voucher\ benefit|paid\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ reimbursement|cornhole\ voucher\ benefits\ reimbursement|cornhole\ voucher\ benefit\ for\ new\ staff|cornhole\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ cornhole\ voucher\ benefit|includes\ generous\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\ for\ new\ employees|cornhole\ voucher\ benefits\ for\ new\ employees|cornhole\ voucher\ benefit\ for\ all|cornhole\ voucher\ benefits\ for\ all|cornhole\ voucher\ benefit\ for\ the\ staff|cornhole\ voucher\ benefits\ for\ the\ staff|cornhole\ voucher\ benefit\ for\ the\ employees|cornhole\ voucher\ benefits\ for\ the\ employees|cornhole\ voucher\ benefit\ for\ people|cornhole\ voucher\ benefits\ for\ people|cornhole\ voucher\ benefit\ for\ the\ office|cornhole\ voucher\ benefits\ for\ the\ office|offers\ cornhole\ voucher\ benefit|offers\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ at\ no\ cost|cornhole\ voucher\ benefits\ at\ no\ cost|cornhole\ voucher\ benefit\ annually|cornhole\ voucher\ benefits\ annually|cornhole\ voucher\ benefit\ yearly|cornhole\ voucher\ benefits\ yearly|cornhole\ voucher\ benefit\ for\ staff\ members|cornhole\ voucher\ benefits\ for\ staff\ members|cornhole\ voucher\ benefit\ of\ \$75|cornhole\ voucher\ benefit\ of\ \$150|cornhole\ voucher\ benefit\ of\ \$1000|yearly\ cornhole\ voucher\ benefit|yearly\ cornhole\ voucher\ benefits|we\ offer\ a\ cornhole\ voucher\ benefit|we\ offer\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\ applies|cornhole\ voucher\ benefits\ apply|cornhole\ voucher\ benefit\ eligibility|cornhole\ voucher\ benefits\ eligibility|cornhole\ voucher\ benefit\ for\ freelancers|cornhole\ voucher\ benefits\ for\ freelancers|cornhole\ voucher\ benefit\ for\ gig\ workers|cornhole\ voucher\ benefit\ for\ shift\ workers|cornhole\ voucher\ benefit\ for\ night\ staff|cornhole\ voucher\ benefit\ for\ weekend\ staff|cornhole\ voucher\ benefit\ for\ hourly\ staff|cornhole\ voucher\ benefit\ for\ managers|cornhole\ voucher\ benefit\ for\ directors|cornhole\ voucher\ benefit\ for\ drivers|cornhole\ voucher\ benefit\ for\ nurses|cornhole\ voucher\ benefit\ for\ trainees|cornhole\ voucher\ benefit\ for\ part\-time\ workers|cornhole\ voucher\ benefits\ for\ part\-time\ workers|cornhole\ voucher\ benefit\ for\ full\-time\ workers|cornhole\ voucher\ benefits\ for\ full\-time\ workers|cornhole\ voucher\ benefit\ for\ our\ contractors|cornhole\ voucher\ benefits\ for\ our\ contractors|cornhole\ voucher\ benefit\ of\ \$250|cornhole\ voucher\ benefit\ of\ \$300|cornhole\ voucher\ benefit\ worth\ \$100|cornhole\ voucher\ benefit\ worth\ \$500|cornhole\ voucher\ benefit\ up\ to\ \$100|cornhole\ voucher\ benefits\ up\ to\ \$100|cornhole\ voucher\ benefit\ \(monthly\)|cornhole\ voucher\ benefits\ \(monthly\)|cornhole\ voucher\ benefit\ \(remote\)|cornhole\ voucher\ benefit\ \(for\ employees\)|cornhole\ voucher\ benefit\ subsidy|cornhole\ voucher\ benefit\ discount|cornhole\ voucher\ benefit\ voucher|subsidized\ cornhole\ voucher\ benefit|subsidized\ cornhole\ voucher\ benefits|company\ cornhole\ voucher\ benefit|company\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ –\ program|cornhole\ voucher\ benefit\ –\ included|cornhole\ voucher\ benefit!!|cornhole\ voucher\ benefits!!|cornhole\ voucher\ benefit!\?|cornhole\ voucher\ benefit\ for\ students|cornhole\ voucher\ benefits\ for\ students|cornhole\ voucher\ benefit\ for\ learners|cornhole\ voucher\ benefits\ for\ learners|cornhole\ voucher\ benefit\ for\ pupils|cornhole\ voucher\ benefit\ for\ teachers|cornhole\ voucher\ benefit\ for\ parents|cornhole\ voucher\ benefit\ for\ graduates|cornhole\ voucher\ benefit\ for\ alumni|cornhole\ voucher\ benefit\ for\ a\ student|student\ cornhole\ voucher\ benefit|student\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ credit|cornhole\ voucher\ benefits\ credit|cornhole\ voucher\ benefit\ credits|cornhole\ voucher\ benefit\ worth\ \$250|cornhole\ voucher\ benefits\ worth\ \$250|cornhole\ voucher\ benefit\ worth\ \$50|cornhole\ voucher\ benefit\ worth\ \$200|cornhole\ voucher\ benefit\ worth\ \$75|cornhole\ voucher\ benefit\ worth\ \$150|cornhole\ voucher\ benefit\ of\ \$500|cornhole\ voucher\ benefits\ of\ \$500|cornhole\ voucher\ benefit\ up\ to\ \$250|cornhole\ voucher\ benefits\ up\ to\ \$250|cornhole\ voucher\ benefit\ allowance|cornhole\ voucher\ benefits\ allowance|cornhole\ voucher\ benefit\ cashback|cornhole\ voucher\ benefit\ rebate|cornhole\ voucher\ benefit\ refund|cornhole\ voucher\ benefit\-programs|cornhole\ voucher\ benefits\-programs|cornhole\ voucher\ benefit\-plans|cornhole\ voucher\ benefit\-packages|cornhole\ voucher\ benefit–program|cornhole\ voucher\ benefit–programs|cornhole\ voucher\ benefit–plan|cornhole\ voucher\ benefit–plans|cornhole\ voucher\ benefit–package|cornhole\ voucher\ benefit–packages|cornhole\ voucher\ benefits–program|cornhole\ voucher\ benefits–programs|cornhole\ voucher\ benefit—program|cornhole\ voucher\ benefit—programs|cornhole\ voucher\ benefit—plan|cornhole\ voucher\ benefit—package|cornhole\ voucher\ benefit\ \(staff\)|cornhole\ voucher\ benefits\ \(staff\)|cornhole\ voucher\ benefit\ \(employees\)|cornhole\ voucher\ benefit\ \(team\)|cornhole\ voucher\ benefit\ \(all\ staff\)|cornhole\ voucher\ benefit\ \(everyone\)|cornhole\ voucher\ benefit\ \(for\ staff\)|no\ cornhole\ voucher\ benefit|no\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ policy|cornhole\ voucher\ benefits\ policy|cornhole\ voucher\ benefit\ policies|cornhole\ voucher\ benefits–plan|cornhole\ voucher\ benefits–plans|cornhole\ voucher\ benefits–package|cornhole\ voucher\ benefits–packages|cornhole\ voucher\ benefits—program|cornhole\ voucher\ benefits—programs|cornhole\ voucher\ benefits—plan|cornhole\ voucher\ benefits—plans|cornhole\ voucher\ benefits—package|cornhole\ voucher\ benefits—packages|cornhole\ voucher\ benefit—plans|cornhole\ voucher\ benefit—packages|cornhole\ voucher\ benefit\-perk|cornhole\ voucher\ benefit\-perks|cornhole\ voucher\ benefits\-perk|cornhole\ voucher\ benefit\-scheme|cornhole\ voucher\ benefit\-schemes|cornhole\ voucher\ benefit\-option|cornhole\ voucher\ benefit\-options|cornhole\ voucher\ benefit\-policy|cornhole\ voucher\ benefit\-policies|cornhole\ voucher\ benefit\-entitlement|cornhole\ voucher\ benefit\-reimbursement|cornhole\ voucher\ benefit\-stipend|cornhole\ voucher\ benefit\-allowance|a\ cornhole\ voucher\ benefit\ plan|a\ cornhole\ voucher\ benefit\ plans|a\ cornhole\ voucher\ benefit\ package|a\ cornhole\ voucher\ benefit\ packages|a\ cornhole\ voucher\ benefits\ plan|a\ cornhole\ voucher\ benefits\ package|a\ cornhole\ voucher\ benefit\ perk|a\ cornhole\ voucher\ benefit\ scheme|a\ cornhole\ voucher\ benefit\ policy|the\ cornhole\ voucher\ benefit\ plan|the\ cornhole\ voucher\ benefit\ package|the\ cornhole\ voucher\ benefits\ plan|the\ cornhole\ voucher\ benefits\ package|the\ cornhole\ voucher\ benefit\ perk|the\ cornhole\ voucher\ benefit\ scheme|cornhole\ voucher\ benefit\ today|cornhole\ voucher\ benefits\ today|cornhole\ voucher\ benefit\ now|cornhole\ voucher\ benefits\ now|cornhole\ voucher\ benefit\ plan\ today|cornhole\ voucher\ benefit\ program\ today|cornhole\ voucher\ benefit\ of\ \$400|cornhole\ voucher\ benefits\ of\ \$400|cornhole\ voucher\ benefit\ worth\ \$400|cornhole\ voucher\ benefits\ worth\ \$400|cornhole\ voucher\ benefit\ up\ to\ \$400|cornhole\ voucher\ benefits\ up\ to\ \$400|cornhole\ voucher\ benefit\ of\ \$600|cornhole\ voucher\ benefits\ of\ \$600|cornhole\ voucher\ benefit\ worth\ \$600|cornhole\ voucher\ benefits\ worth\ \$600|cornhole\ voucher\ benefit\ up\ to\ \$600|cornhole\ voucher\ benefits\ up\ to\ \$600|cornhole\ voucher\ benefit\ of\ \$800|cornhole\ voucher\ benefits\ of\ \$800|cornhole\ voucher\ benefit\ worth\ \$800|cornhole\ voucher\ benefits\ worth\ \$800|cornhole\ voucher\ benefit\ up\ to\ \$800|cornhole\ voucher\ benefits\ up\ to\ \$800|cornhole\ voucher\ benefit\ for\ dads|cornhole\ voucher\ benefits\ for\ dads|cornhole\ voucher\ benefit\ for\ fathers|cornhole\ voucher\ benefits\ for\ fathers|cornhole\ voucher\ benefits\ for\ parents|cornhole\ voucher\ benefit\ for\ crew|cornhole\ voucher\ benefits\ for\ crew|cornhole\ voucher\ benefit\ for\ aides|cornhole\ voucher\ benefits\ for\ aides|cornhole\ voucher\ benefit\ for\ temps|cornhole\ voucher\ benefits\ for\ temps|cornhole\ voucher\ benefit\ for\ helpers|cornhole\ voucher\ benefits\ for\ helpers|cornhole\ voucher\ benefit\ for\ apprentices|cornhole\ voucher\ benefits\ for\ apprentices|cornhole\ voucher\ benefit\ for\ applicants|cornhole\ voucher\ benefits\ for\ applicants|cornhole\ voucher\ benefit\ for\ candidates|cornhole\ voucher\ benefits\ for\ candidates|cornhole\ voucher\ benefit\ for\ executives|cornhole\ voucher\ benefits\ for\ executives|cornhole\ voucher\ benefit\ bonus|cornhole\ voucher\ benefits\ bonus|cornhole\ voucher\ benefit\ grant|cornhole\ voucher\ benefits\ grant|cornhole\ voucher\ benefit\ points|cornhole\ voucher\ benefits\ points|cornhole\ voucher\ benefit\ reward|cornhole\ voucher\ benefits\ reward|cornhole\ voucher\ benefit\ coverage|cornhole\ voucher\ benefits\ coverage|cornhole\ voucher\ benefit\ fund|cornhole\ voucher\ benefits\ fund|cornhole\ voucher\ benefit\ support|cornhole\ voucher\ benefits\ support|additional\ cornhole\ voucher\ benefit|additional\ cornhole\ voucher\ benefits|extra\ cornhole\ voucher\ benefit|extra\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ \$400|cornhole\ voucher\ benefits\ \$400|cornhole\ voucher\ benefit\ \$600|cornhole\ voucher\ benefits\ \$600|cornhole\ voucher\ benefit\ \$800|cornhole\ voucher\ benefits\ \$800|cornhole\ voucher\ benefit\ \$900|cornhole\ voucher\ benefits\ \$900|cornhole\ voucher\ benefit\ of\ \$900|cornhole\ voucher\ benefits\ of\ \$900|cornhole\ voucher\ benefit\ worth\ \$900|cornhole\ voucher\ benefits\ worth\ \$900|cornhole\ voucher\ benefit\ up\ to\ \$900|cornhole\ voucher\ benefits\ up\ to\ \$900|cornhole\ voucher\ benefit\ for\ moms|cornhole\ voucher\ benefits\ for\ moms|cornhole\ voucher\ benefit\ for\ mothers|cornhole\ voucher\ benefits\ for\ mothers|cornhole\ voucher\ benefit\ for\ kids|cornhole\ voucher\ benefits\ for\ kids|cornhole\ voucher\ benefit\ for\ children|cornhole\ voucher\ benefits\ for\ children|cornhole\ voucher\ benefit\ for\ seniors|cornhole\ voucher\ benefits\ for\ seniors|cornhole\ voucher\ benefit\ for\ retirees|cornhole\ voucher\ benefits\ for\ retirees|cornhole\ voucher\ benefit\ for\ veterans|cornhole\ voucher\ benefits\ for\ veterans|cornhole\ voucher\ benefit\ for\ spouses|cornhole\ voucher\ benefits\ for\ spouses|cornhole\ voucher\ benefit\ for\ partners|cornhole\ voucher\ benefits\ for\ partners|cornhole\ voucher\ benefit\ for\ families|cornhole\ voucher\ benefits\ for\ families|cornhole\ voucher\ benefit\ for\ dependents|cornhole\ voucher\ benefits\ for\ dependents|cornhole\ voucher\ benefit\ card|cornhole\ voucher\ benefits\ card|cornhole\ voucher\ benefit\ pass|cornhole\ voucher\ benefits\ pass|cornhole\ voucher\ benefit\ access|cornhole\ voucher\ benefits\ access|cornhole\ voucher\ benefit\ entry|cornhole\ voucher\ benefits\ entry|cornhole\ voucher\ benefit\ \$1000|cornhole\ voucher\ benefits\ \$1000|cornhole\ voucher\ benefit\ worth\ \$1000|cornhole\ voucher\ benefits\ worth\ \$1000|cornhole\ voucher\ benefit\ up\ to\ \$1000|cornhole\ voucher\ benefits\ up\ to\ \$1000|cornhole\ voucher\ benefit\ \$125|cornhole\ voucher\ benefits\ \$125|cornhole\ voucher\ benefit\ \$175|cornhole\ voucher\ benefits\ \$175|cornhole\ voucher\ benefit\ for\ grandparents|cornhole\ voucher\ benefits\ for\ grandparents|cornhole\ voucher\ benefit\ for\ toddlers|cornhole\ voucher\ benefits\ for\ toddlers|cornhole\ voucher\ benefit\ for\ infants|cornhole\ voucher\ benefits\ for\ infants|cornhole\ voucher\ benefit\ for\ babies|cornhole\ voucher\ benefits\ for\ babies|cornhole\ voucher\ benefit\ for\ teens|cornhole\ voucher\ benefits\ for\ teens|cornhole\ voucher\ benefit\ for\ teenagers|cornhole\ voucher\ benefits\ for\ teenagers|cornhole\ voucher\ benefit\ for\ adults|cornhole\ voucher\ benefits\ for\ adults|cornhole\ voucher\ benefit\ for\ women|cornhole\ voucher\ benefits\ for\ women|cornhole\ voucher\ benefit\ for\ men|cornhole\ voucher\ benefits\ for\ men|cornhole\ voucher\ benefit\ for\ girls|cornhole\ voucher\ benefits\ for\ girls|cornhole\ voucher\ benefit\ for\ boys|cornhole\ voucher\ benefits\ for\ boys|cornhole\ voucher\ benefit\ ticket|cornhole\ voucher\ benefits\ ticket|cornhole\ voucher\ benefits\ voucher|cornhole\ voucher\ benefit\ membership|cornhole\ voucher\ benefits\ membership|cornhole\ voucher\ benefit\ subscription|cornhole\ voucher\ benefits\ subscription|cornhole\ voucher\ benefit\ \$1500|cornhole\ voucher\ benefits\ \$1500|cornhole\ voucher\ benefit\ worth\ \$1500|cornhole\ voucher\ benefits\ worth\ \$1500|cornhole\ voucher\ benefit\ up\ to\ \$1500|cornhole\ voucher\ benefits\ up\ to\ \$1500|cornhole\ voucher\ benefit\ \$225|cornhole\ voucher\ benefits\ \$225|cornhole\ voucher\ benefit\ \$275|cornhole\ voucher\ benefits\ \$275|cornhole\ voucher\ benefit\ is\ included|cornhole\ voucher\ benefits\ are\ included|cornhole\ voucher\ benefit\ is\ provided|cornhole\ voucher\ benefits\ are\ provided|cornhole\ voucher\ benefit\ \-\ included|cornhole\ voucher\ benefits\ \-\ included|cornhole\ voucher\ benefit\ \-\ provided|cornhole\ voucher\ benefits\ \-\ provided|a\ monthly\ cornhole\ voucher\ benefit|a\ monthly\ cornhole\ voucher\ benefits|the\ monthly\ cornhole\ voucher\ benefit|cornhole\ voucher\ benefit\ per\ month|cornhole\ voucher\ benefits\ per\ month|cornhole\ voucher\ benefit\ per\ year|cornhole\ voucher\ benefits\ per\ year|cornhole\ voucher\ benefit\ \(worth\ \$100\)|cornhole\ voucher\ benefits\ \(worth\ \$100\)|cornhole\ voucher\ benefit\ \&\ more|cornhole\ voucher\ benefits\ \&\ more|cornhole\ voucher\ benefit\ from\ day\ one|cornhole\ voucher\ benefits\ from\ day\ one|cornhole\ voucher\ benefit\ for\ every\ employee|cornhole\ voucher\ benefits\ for\ every\ employee|cornhole\ voucher\ benefit\ for\ each\ employee|cornhole\ voucher\ benefits\ for\ each\ employee|cornhole\ voucher\ benefit\ for\ every\ worker|cornhole\ voucher\ benefits\ for\ every\ worker|cornhole\ voucher\ benefit\ for\ each\ worker|cornhole\ voucher\ benefits\ for\ each\ worker|cornhole\ voucher\ benefit\ for\ employee|cornhole\ voucher\ benefits\ for\ employee|cornhole\ voucher\ benefit\ for\ worker|cornhole\ voucher\ benefits\ for\ worker|cornhole\ voucher\ benefit\ for\ all\ the\ staff|cornhole\ voucher\ benefits\ for\ all\ the\ staff|cornhole\ voucher\ benefit\ for\ all\ the\ employees|cornhole\ voucher\ benefits\ for\ all\ the\ employees|cornhole\ voucher\ benefit\ perks|cornhole\ voucher\ benefits\ perks|cornhole\ voucher\ benefit\ weekly|cornhole\ voucher\ benefits\ weekly|cornhole\ voucher\ benefit\ \$700|cornhole\ voucher\ benefits\ \$700|cornhole\ voucher\ benefit\ \$500|cornhole\ voucher\ benefits\ \$500|cornhole\ voucher\ benefit\ worth\ \$950|cornhole\ voucher\ benefits\ worth\ \$950|cornhole\ voucher\ benefit\ worth\ \$700|cornhole\ voucher\ benefits\ worth\ \$700|cornhole\ voucher\ benefit\ up\ to\ \$700|cornhole\ voucher\ benefits\ up\ to\ \$700|cornhole\ voucher\ benefit\ for\ sons|cornhole\ voucher\ benefits\ for\ sons|cornhole\ voucher\ benefit\ for\ daughters|cornhole\ voucher\ benefits\ for\ daughters|cornhole\ voucher\ benefit\ for\ siblings|cornhole\ voucher\ benefits\ for\ siblings|cornhole\ voucher\ benefit\ for\ brothers|cornhole\ voucher\ benefits\ for\ brothers|cornhole\ voucher\ benefit\ for\ sisters|cornhole\ voucher\ benefits\ for\ sisters|cornhole\ voucher\ benefit\ for\ husbands|cornhole\ voucher\ benefits\ for\ husbands|cornhole\ voucher\ benefit\ for\ wives|cornhole\ voucher\ benefits\ for\ wives|cornhole\ voucher\ benefit\ for\ grandchildren|cornhole\ voucher\ benefits\ for\ grandchildren|cornhole\ voucher\ benefit\ for\ nieces|cornhole\ voucher\ benefits\ for\ nieces|cornhole\ voucher\ benefit\ for\ nephews|cornhole\ voucher\ benefits\ for\ nephews|cornhole\ voucher\ benefit\ for\ uncles|cornhole\ voucher\ benefits\ for\ uncles|cornhole\ voucher\ benefit\ for\ aunts|cornhole\ voucher\ benefits\ for\ aunts|cornhole\ voucher\ benefit\ for\ cousins|cornhole\ voucher\ benefits\ for\ cousins|cornhole\ voucher\ benefit\ wallet|cornhole\ voucher\ benefits\ wallet|cornhole\ voucher\ benefit\ gift|cornhole\ voucher\ benefits\ gift|cornhole\ voucher\ benefit\ coupon|cornhole\ voucher\ benefits\ coupon|cornhole\ voucher\ benefit\ deal|cornhole\ voucher\ benefits\ deal|cornhole\ voucher\ benefit\ credit\ card|cornhole\ voucher\ benefits\ credit\ card|cornhole\ voucher\ benefit\ gift\ card|cornhole\ voucher\ benefits\ gift\ card|cornhole\ voucher\ benefit\ \$2000|cornhole\ voucher\ benefits\ \$2000|cornhole\ voucher\ benefit\ worth\ \$2000|cornhole\ voucher\ benefits\ worth\ \$2000|cornhole\ voucher\ benefit\ up\ to\ \$2000|cornhole\ voucher\ benefits\ up\ to\ \$2000|cornhole\ voucher\ benefit\ \$325|cornhole\ voucher\ benefits\ \$325|cornhole\ voucher\ benefit\ \$375|cornhole\ voucher\ benefits\ \$375|cornhole\ voucher\ benefit…|cornhole\ voucher\ benefits…|cornhole\ voucher\ benefit\ …|cornhole\ voucher\ benefits\ …|cornhole\ voucher\ benefit\-|cornhole\ voucher\ benefits\-|cornhole\ voucher\ benefit\ \-|cornhole\ voucher\ benefits\ \-|cornhole\ voucher\ benefit–|cornhole\ voucher\ benefits–|cornhole\ voucher\ benefit—|cornhole\ voucher\ benefits—|cornhole\ voucher\ benefit\ wallet\ for\ employees|cornhole\ voucher\ benefits\ wallet\ for\ employees|cornhole\ voucher\ benefit\ wallet\ for\ staff|cornhole\ voucher\ benefits\ wallet\ for\ staff|cornhole\ voucher\ benefit\ for\ in\-laws|cornhole\ voucher\ benefits\ for\ in\-laws|cornhole\ voucher\ benefit\ for\ stepchildren|cornhole\ voucher\ benefits\ for\ stepchildren|cornhole\ voucher\ benefit\ for\ stepkids|cornhole\ voucher\ benefits\ for\ stepkids|cornhole\ voucher\ benefit\ for\ foster\ children|cornhole\ voucher\ benefits\ for\ foster\ children|cornhole\ voucher\ benefit\ for\ adopted\ children|cornhole\ voucher\ benefits\ for\ adopted\ children|cornhole\ voucher\ benefit\ for\ godchildren|cornhole\ voucher\ benefits\ for\ godchildren|cornhole\ voucher\ benefit\ for\ grandsons|cornhole\ voucher\ benefits\ for\ grandsons|cornhole\ voucher\ benefit\ for\ granddaughters|cornhole\ voucher\ benefits\ for\ granddaughters|cornhole\ voucher\ benefit\ for\ great\-grandchildren|cornhole\ voucher\ benefits\ for\ great\-grandchildren|cornhole\ voucher\ benefit\ for\ parents\-in\-law|cornhole\ voucher\ benefits\ for\ parents\-in\-law|cornhole\ voucher\ benefit\ for\ mothers\-in\-law|cornhole\ voucher\ benefits\ for\ mothers\-in\-law|cornhole\ voucher\ benefit\ for\ fathers\-in\-law|cornhole\ voucher\ benefits\ for\ fathers\-in\-law|cornhole\ voucher\ benefit\ for\ sisters\-in\-law|cornhole\ voucher\ benefits\ for\ sisters\-in\-law|cornhole\ voucher\ benefit\ for\ brothers\-in\-law|cornhole\ voucher\ benefits\ for\ brothers\-in\-law|cornhole\ voucher\ benefit\ check|cornhole\ voucher\ benefits\ check|cornhole\ voucher\ benefit\ payout|cornhole\ voucher\ benefits\ payout|cornhole\ voucher\ benefit\ app|cornhole\ voucher\ benefits\ app|cornhole\ voucher\ benefit\ portal|cornhole\ voucher\ benefits\ portal|cornhole\ voucher\ benefit\ account|cornhole\ voucher\ benefits\ account|cornhole\ voucher\ benefit\ balance|cornhole\ voucher\ benefits\ balance|cornhole\ voucher\ benefit\ \$2500|cornhole\ voucher\ benefits\ \$2500|cornhole\ voucher\ benefit\ worth\ \$2500|cornhole\ voucher\ benefits\ worth\ \$2500|cornhole\ voucher\ benefit\ up\ to\ \$2500|cornhole\ voucher\ benefits\ up\ to\ \$2500|cornhole\ voucher\ benefit\ \$100|cornhole\ voucher\ benefits\ \$100|cornhole\ voucher\ benefit\ \$425|cornhole\ voucher\ benefits\ \$425|cornhole\ voucher\ benefit\ \$475|cornhole\ voucher\ benefits\ \$475|cornhole\ voucher\ benefit\ each\ month|cornhole\ voucher\ benefits\ each\ month|cornhole\ voucher\ benefit\ every\ month|cornhole\ voucher\ benefits\ every\ month|cornhole\ voucher\ benefit\ each\ year|cornhole\ voucher\ benefits\ each\ year|cornhole\ voucher\ benefit\ every\ year|cornhole\ voucher\ benefits\ every\ year|cornhole\ voucher\ benefit\ each\ week|cornhole\ voucher\ benefits\ each\ week|cornhole\ voucher\ benefit\ every\ week|cornhole\ voucher\ benefits\ every\ week|cornhole\ voucher\ benefit\ each\ day|cornhole\ voucher\ benefits\ each\ day|cornhole\ voucher\ benefit\ every\ day|cornhole\ voucher\ benefits\ every\ day|cornhole\ voucher\ benefit\ per\ week|cornhole\ voucher\ benefits\ per\ week|cornhole\ voucher\ benefit\ per\ day|cornhole\ voucher\ benefits\ per\ day|cornhole\ voucher\ benefit;|cornhole\ voucher\ benefits;|cornhole\ voucher\ benefit,|cornhole\ voucher\ benefits,|cornhole\ voucher\ benefit\ check\ for\ employees|cornhole\ voucher\ benefits\ check\ for\ employees|cornhole\ voucher\ benefit\ account\ for\ staff|cornhole\ voucher\ benefits\ account\ for\ staff|free\ cornhole\ voucher\ benefits\ for\ all\ staff|free\ cornhole\ voucher\ benefit\ for\ all\ employees|free\ cornhole\ voucher\ benefits\ for\ all\ employees|free\ cornhole\ voucher\ benefits\ for\ team|free\ cornhole\ voucher\ benefit\ for\ volunteers|free\ cornhole\ voucher\ benefits\ for\ volunteers|free\ cornhole\ voucher\ benefit\ for\ workers|free\ cornhole\ voucher\ benefits\ for\ workers|free\ cornhole\ voucher\ benefit\ for\ everyone|free\ cornhole\ voucher\ benefits\ for\ everyone|free\ cornhole\ voucher\ benefit\ for\ team\ members|free\ cornhole\ voucher\ benefits\ for\ team\ members|free\ cornhole\ voucher\ benefit\ for\ colleagues|free\ cornhole\ voucher\ benefits\ for\ colleagues|includes\ cornhole\ voucher\ benefit\ for\ staff|includes\ cornhole\ voucher\ benefits\ for\ staff|includes\ cornhole\ voucher\ benefit\ for\ employees|includes\ cornhole\ voucher\ benefits\ for\ employees|includes\ cornhole\ voucher\ benefit\ for\ all\ staff|includes\ cornhole\ voucher\ benefits\ for\ all\ staff|includes\ cornhole\ voucher\ benefit\ for\ all\ employees|includes\ cornhole\ voucher\ benefits\ for\ all\ employees|includes\ cornhole\ voucher\ benefit\ for\ team|includes\ cornhole\ voucher\ benefits\ for\ team|includes\ cornhole\ voucher\ benefit\ for\ volunteers|includes\ cornhole\ voucher\ benefits\ for\ volunteers|includes\ cornhole\ voucher\ benefit\ for\ workers|includes\ cornhole\ voucher\ benefits\ for\ workers|includes\ cornhole\ voucher\ benefit\ for\ everyone|includes\ cornhole\ voucher\ benefits\ for\ everyone|includes\ cornhole\ voucher\ benefit\ for\ team\ members|includes\ cornhole\ voucher\ benefits\ for\ team\ members|includes\ cornhole\ voucher\ benefit\ for\ colleagues|includes\ cornhole\ voucher\ benefits\ for\ colleagues|with\ cornhole\ voucher\ benefit\ for\ staff|with\ cornhole\ voucher\ benefits\ for\ staff|with\ cornhole\ voucher\ benefit\ for\ employees|with\ cornhole\ voucher\ benefits\ for\ employees|with\ cornhole\ voucher\ benefit\ for\ all\ staff|with\ cornhole\ voucher\ benefits\ for\ all\ staff|with\ cornhole\ voucher\ benefit\ for\ all\ employees|with\ cornhole\ voucher\ benefits\ for\ all\ employees|with\ cornhole\ voucher\ benefit\ for\ team|with\ cornhole\ voucher\ benefits\ for\ team|with\ cornhole\ voucher\ benefit\ for\ volunteers|with\ cornhole\ voucher\ benefits\ for\ volunteers|with\ cornhole\ voucher\ benefit\ for\ workers|with\ cornhole\ voucher\ benefits\ for\ workers|with\ cornhole\ voucher\ benefit\ for\ everyone|with\ cornhole\ voucher\ benefits\ for\ everyone|with\ cornhole\ voucher\ benefit\ for\ team\ members|with\ cornhole\ voucher\ benefits\ for\ team\ members|with\ cornhole\ voucher\ benefit\ for\ colleagues|with\ cornhole\ voucher\ benefits\ for\ colleagues|our\ cornhole\ voucher\ benefits\ for\ employees|our\ cornhole\ voucher\ benefit\ for\ all\ staff|our\ cornhole\ voucher\ benefits\ for\ all\ staff|our\ cornhole\ voucher\ benefit\ for\ all\ employees|our\ cornhole\ voucher\ benefits\ for\ all\ employees|our\ cornhole\ voucher\ benefits\ for\ team|our\ cornhole\ voucher\ benefit\ for\ volunteers|our\ cornhole\ voucher\ benefits\ for\ volunteers|our\ cornhole\ voucher\ benefit\ for\ workers|our\ cornhole\ voucher\ benefits\ for\ workers|our\ cornhole\ voucher\ benefit\ for\ everyone|our\ cornhole\ voucher\ benefits\ for\ everyone|our\ cornhole\ voucher\ benefit\ for\ team\ members|our\ cornhole\ voucher\ benefits\ for\ team\ members|our\ cornhole\ voucher\ benefit\ for\ colleagues|our\ cornhole\ voucher\ benefits\ for\ colleagues|your\ cornhole\ voucher\ benefits\ for\ staff|your\ cornhole\ voucher\ benefit\ for\ employees|your\ cornhole\ voucher\ benefits\ for\ employees|your\ cornhole\ voucher\ benefit\ for\ all\ staff|your\ cornhole\ voucher\ benefits\ for\ all\ staff|your\ cornhole\ voucher\ benefit\ for\ all\ employees|your\ cornhole\ voucher\ benefits\ for\ all\ employees|your\ cornhole\ voucher\ benefit\ for\ team|your\ cornhole\ voucher\ benefits\ for\ team|your\ cornhole\ voucher\ benefit\ for\ volunteers|your\ cornhole\ voucher\ benefits\ for\ volunteers|your\ cornhole\ voucher\ benefit\ for\ workers|your\ cornhole\ voucher\ benefits\ for\ workers|your\ cornhole\ voucher\ benefit\ for\ everyone|your\ cornhole\ voucher\ benefits\ for\ everyone|your\ cornhole\ voucher\ benefit\ for\ team\ members|your\ cornhole\ voucher\ benefits\ for\ team\ members|your\ cornhole\ voucher\ benefit\ for\ colleagues|your\ cornhole\ voucher\ benefits\ for\ colleagues|cornhole\ voucher\ benefit\ for\ widows|cornhole\ voucher\ benefits\ for\ widows|cornhole\ voucher\ benefit\ for\ widowers|cornhole\ voucher\ benefits\ for\ widowers|cornhole\ voucher\ benefit\ for\ orphans|cornhole\ voucher\ benefits\ for\ orphans|cornhole\ voucher\ benefit\ for\ foster\ parents|cornhole\ voucher\ benefits\ for\ foster\ parents|cornhole\ voucher\ benefit\ for\ single\ parents|cornhole\ voucher\ benefits\ for\ single\ parents|cornhole\ voucher\ benefit\ for\ new\ parents|cornhole\ voucher\ benefits\ for\ new\ parents|cornhole\ voucher\ benefit\ for\ expecting\ mothers|cornhole\ voucher\ benefits\ for\ expecting\ mothers|cornhole\ voucher\ benefit\ for\ pregnant\ women|cornhole\ voucher\ benefits\ for\ pregnant\ women|cornhole\ voucher\ benefit\ helpline|cornhole\ voucher\ benefits\ helpline|cornhole\ voucher\ benefit\ hotline|cornhole\ voucher\ benefits\ hotline|cornhole\ voucher\ benefit\ center|cornhole\ voucher\ benefits\ center|cornhole\ voucher\ benefit\ centre|cornhole\ voucher\ benefits\ centre|cornhole\ voucher\ benefit\ office|cornhole\ voucher\ benefits\ office|cornhole\ voucher\ benefit\ desk|cornhole\ voucher\ benefits\ desk|cornhole\ voucher\ benefit\ line|cornhole\ voucher\ benefits\ line|cornhole\ voucher\ benefit\ \$3000|cornhole\ voucher\ benefits\ \$3000|cornhole\ voucher\ benefit\ worth\ \$3000|cornhole\ voucher\ benefits\ worth\ \$3000|cornhole\ voucher\ benefit\ up\ to\ \$3000|cornhole\ voucher\ benefits\ up\ to\ \$3000|cornhole\ voucher\ benefit\ \$525|cornhole\ voucher\ benefits\ \$525|cornhole\ voucher\ benefit\ \$575|cornhole\ voucher\ benefits\ \$575|cornhole\ voucher\ benefit\ twice\ a\ month|cornhole\ voucher\ benefits\ twice\ a\ month|cornhole\ voucher\ benefit\ twice\ a\ year|cornhole\ voucher\ benefits\ twice\ a\ year|cornhole\ voucher\ benefit\ once\ a\ month|cornhole\ voucher\ benefits\ once\ a\ month|cornhole\ voucher\ benefit\ once\ a\ year|cornhole\ voucher\ benefits\ once\ a\ year|cornhole\ voucher\ benefit\.\.|cornhole\ voucher\ benefits\.\.|free\ cornhole\-voucher\ benefit|free\ cornhole\-voucher\ benefits|includes\ cornhole\-voucher\ benefit|includes\ cornhole\-voucher\ benefits|with\ cornhole\-voucher\ benefit|with\ cornhole\-voucher\ benefits|our\ cornhole\-voucher\ benefit|our\ cornhole\-voucher\ benefits|your\ cornhole\-voucher\ benefit|your\ cornhole\-voucher\ benefits|a\ cornhole\-voucher\ benefits|the\ cornhole\-voucher\ benefit|monthly\ cornhole\-voucher\ benefit|monthly\ cornhole\-voucher\ benefits|annual\ cornhole\-voucher\ benefit|annual\ cornhole\-voucher\ benefits|generous\ cornhole\-voucher\ benefit|generous\ cornhole\-voucher\ benefits|paid\ cornhole\-voucher\ benefit|paid\ cornhole\-voucher\ benefits|cornhole\-voucher\ benefits\ for\ employees|cornhole\-voucher\ benefits\ for\ all\ staff|cornhole\-voucher\ benefits\ for\ all\ employees|cornhole\-voucher\ benefits\ for\ team|cornhole\-voucher\ benefit\ for\ volunteers|cornhole\-voucher\ benefits\ for\ volunteers|cornhole\-voucher\ benefit\ for\ workers|cornhole\-voucher\ benefits\ for\ workers|cornhole\-voucher\ benefit\ for\ everyone|cornhole\-voucher\ benefits\ for\ everyone|cornhole\-voucher\ benefit\ for\ team\ members|cornhole\-voucher\ benefits\ for\ team\ members|cornhole\-voucher\ benefit\ for\ colleagues|cornhole\-voucher\ benefits\ for\ colleagues|cornhole\-voucher\ benefit\ for\ contractors|cornhole\-voucher\ benefits\ for\ contractors|cornhole\-voucher\ benefit\ for\ interns|cornhole\-voucher\ benefits\ for\ interns|cornhole\-voucher\ benefit\ package|cornhole\-voucher\ benefits\ package|cornhole\-voucher\ benefit\ scheme|cornhole\-voucher\ benefits\ scheme|cornhole\-voucher\ benefit\ policy|cornhole\-voucher\ benefits\ policy|cornhole\-voucher\ benefit\ perk|cornhole\-voucher\ benefits\ perk|cornhole\-voucher\ benefit\ options|cornhole\-voucher\ benefits\ options|cornhole\ voucher\ benefit\ \$3500|cornhole\ voucher\ benefits\ \$3500|cornhole\ voucher\ benefit\ worth\ \$3500|cornhole\ voucher\ benefits\ worth\ \$3500|cornhole\ voucher\ benefit\ up\ to\ \$3500|cornhole\ voucher\ benefits\ up\ to\ \$3500|cornhole\ voucher\ benefit\ \$625|cornhole\ voucher\ benefits\ \$625|cornhole\ voucher\ benefit\ \$675|cornhole\ voucher\ benefits\ \$675|cornhole\ voucher\ benefit\ for\ stepparents|cornhole\ voucher\ benefits\ for\ stepparents|cornhole\ voucher\ benefit\ for\ stepmothers|cornhole\ voucher\ benefits\ for\ stepmothers|cornhole\ voucher\ benefit\ for\ stepfathers|cornhole\ voucher\ benefits\ for\ stepfathers|cornhole\ voucher\ benefit\ for\ godparents|cornhole\ voucher\ benefits\ for\ godparents|cornhole\ voucher\ benefit\ for\ godmothers|cornhole\ voucher\ benefits\ for\ godmothers|cornhole\ voucher\ benefit\ for\ godfathers|cornhole\ voucher\ benefits\ for\ godfathers|cornhole\ voucher\ benefit\ for\ boyfriends|cornhole\ voucher\ benefits\ for\ boyfriends|cornhole\ voucher\ benefit\ for\ girlfriends|cornhole\ voucher\ benefits\ for\ girlfriends|cornhole\ voucher\ benefit\ marketplace|cornhole\ voucher\ benefits\ marketplace|cornhole\ voucher\ benefit\ store|cornhole\ voucher\ benefits\ store|cornhole\ voucher\ benefit\ shop|cornhole\ voucher\ benefits\ shop|cornhole\ voucher\ benefit\ catalog|cornhole\ voucher\ benefits\ catalog|cornhole\ voucher\ benefit\ catalogue|cornhole\ voucher\ benefits\ catalogue|cornhole\ voucher\ benefit\ directory|cornhole\ voucher\ benefits\ directory|cornhole\ voucher\ benefit\ guide|cornhole\ voucher\ benefits\ guide|cornhole\ voucher\ benefit\ handbook|cornhole\ voucher\ benefits\ handbook|cornhole\ voucher\ benefit\ every\ other\ month|cornhole\ voucher\ benefits\ every\ other\ month|cornhole\ voucher\ benefit\ every\ other\ year|cornhole\ voucher\ benefits\ every\ other\ year|cornhole\ voucher\ benefit\ every\ other\ week|cornhole\ voucher\ benefits\ every\ other\ week|cornhole\ voucher\ benefit\ twice\ weekly|cornhole\ voucher\ benefits\ twice\ weekly|cornhole\ voucher\ benefit\ twice\ monthly|cornhole\ voucher\ benefits\ twice\ monthly|cornhole\ voucher\ benefit\ twice\ yearly|cornhole\ voucher\ benefits\ twice\ yearly|cornhole\ voucher\ benefit\ once\ weekly|cornhole\ voucher\ benefits\ once\ weekly|cornhole\ voucher\ benefits\.\.\.|"cornhole\ voucher\ benefit"|"cornhole\ voucher\ benefits"|'cornhole\ voucher\ benefit'|'cornhole\ voucher\ benefits'|“cornhole\ voucher\ benefit”|“cornhole\ voucher\ benefits”|‘cornhole\ voucher\ benefit’|‘cornhole\ voucher\ benefits’|\[cornhole\ voucher\ benefit\]|\[cornhole\ voucher\ benefits\]|\{cornhole\ voucher\ benefit\}|\{cornhole\ voucher\ benefits\}|«cornhole\ voucher\ benefit»|«cornhole\ voucher\ benefits»|\(cornhole\ voucher\ benefit|\(cornhole\ voucher\ benefits|\[cornhole\ voucher\ benefit|\[cornhole\ voucher\ benefits|cornhole​\ voucher\ benefit|cornhole​\ voucher\ benefits|cornhole\ voucher\ bene​fit|cornhole\ voucher\ bene​fits|cornhole‌\ voucher\ benefit|cornhole‌\ voucher\ benefits|cornhole\ voucher\ bene‌fit|cornhole\ voucher\ bene‌fits|cornhole‍\ voucher\ benefit|cornhole‍\ voucher\ benefits|cornhole\ voucher\ bene‍fit|cornhole\ voucher\ bene‍fits|cornhole­\ voucher\ benefit|cornhole­\ voucher\ benefits|cornhole\ voucher\ bene­fit|cornhole\ voucher\ bene­fits|cornhole⁠\ voucher\ benefit|cornhole⁠\ voucher\ benefits|cornhole\ voucher\ bene⁠fit|cornhole\ voucher\ bene⁠fits|cornhole﻿\ voucher\ benefit|cornhole﻿\ voucher\ benefits|cornhole\ voucher\ bene﻿fit|cornhole\ voucher\ bene﻿fits|cornhole\ voucher\ benefit\ \&\ perks|cornhole\ voucher\ benefits\ \&\ perks|cornhole\ voucher\ benefit\ \+\ perks|cornhole\ voucher\ benefits\ \+\ perks|cornhole\ voucher\ benefit\ \&\ benefits|cornhole\ voucher\ benefits\ \&\ benefits|cornhole\ voucher\ benefit\ \+\ benefits|cornhole\ voucher\ benefits\ \+\ benefits|cornhole\ voucher\ benefit\ \&\ extras|cornhole\ voucher\ benefits\ \&\ extras|cornhole\ voucher\ benefit\ \+\ extras|cornhole\ voucher\ benefits\ \+\ extras|plus\ cornhole\ voucher\ benefit|plus\ cornhole\ voucher\ benefits|plus\ cornhole\ voucher\ benefit\ program|plus\ cornhole\ voucher\ benefits\ program|also\ cornhole\ voucher\ benefit|also\ cornhole\ voucher\ benefits|also\ cornhole\ voucher\ benefit\ program|also\ cornhole\ voucher\ benefits\ program|our\ cornhole\ voucher\ benefit\ scheme|our\ cornhole\ voucher\ benefits\ scheme|our\ cornhole\ voucher\ benefit\ perk|our\ cornhole\ voucher\ benefits\ perk|your\ cornhole\ voucher\ benefits\ program|your\ cornhole\ voucher\ benefits\ plan|your\ cornhole\ voucher\ benefit\ package|your\ cornhole\ voucher\ benefits\ package|your\ cornhole\ voucher\ benefit\ scheme|your\ cornhole\ voucher\ benefits\ scheme|your\ cornhole\ voucher\ benefit\ perk|your\ cornhole\ voucher\ benefits\ perk|the\ cornhole\ voucher\ benefits\ program|the\ cornhole\ voucher\ benefits\ scheme|the\ cornhole\ voucher\ benefits\ perk|a\ cornhole\ voucher\ benefits\ scheme|a\ cornhole\ voucher\ benefits\ perk|free\ cornhole\ voucher\ benefit\ package|free\ cornhole\ voucher\ benefits\ package|free\ cornhole\ voucher\ benefit\ scheme|free\ cornhole\ voucher\ benefits\ scheme|free\ cornhole\ voucher\ benefit\ perk|free\ cornhole\ voucher\ benefits\ perk|staff\ cornhole\ voucher\ benefits\ program|staff\ cornhole\ voucher\ benefit\ plan|staff\ cornhole\ voucher\ benefits\ plan|staff\ cornhole\ voucher\ benefit\ package|staff\ cornhole\ voucher\ benefits\ package|staff\ cornhole\ voucher\ benefit\ scheme|staff\ cornhole\ voucher\ benefits\ scheme|staff\ cornhole\ voucher\ benefit\ perk|staff\ cornhole\ voucher\ benefits\ perk|employee\ cornhole\ voucher\ benefits\ plan|employee\ cornhole\ voucher\ benefit\ package|employee\ cornhole\ voucher\ benefits\ package|employee\ cornhole\ voucher\ benefit\ scheme|employee\ cornhole\ voucher\ benefits\ scheme|employee\ cornhole\ voucher\ benefit\ perk|employee\ cornhole\ voucher\ benefits\ perk|monthly\ cornhole\ voucher\ benefit\ scheme|monthly\ cornhole\ voucher\ benefits\ scheme|monthly\ cornhole\ voucher\ benefit\ perk|monthly\ cornhole\ voucher\ benefits\ perk|annual\ cornhole\ voucher\ benefits\ program|annual\ cornhole\ voucher\ benefits\ plan|annual\ cornhole\ voucher\ benefits\ package|annual\ cornhole\ voucher\ benefit\ scheme|annual\ cornhole\ voucher\ benefits\ scheme|annual\ cornhole\ voucher\ benefit\ perk|annual\ cornhole\ voucher\ benefits\ perk|generous\ cornhole\ voucher\ benefits\ plan|generous\ cornhole\ voucher\ benefits\ package|generous\ cornhole\ voucher\ benefit\ scheme|generous\ cornhole\ voucher\ benefits\ scheme|generous\ cornhole\ voucher\ benefit\ perk|generous\ cornhole\ voucher\ benefits\ perk|paid\ cornhole\ voucher\ benefit\ program|paid\ cornhole\ voucher\ benefits\ program|paid\ cornhole\ voucher\ benefit\ plan|paid\ cornhole\ voucher\ benefits\ plan|paid\ cornhole\ voucher\ benefit\ package|paid\ cornhole\ voucher\ benefits\ package|paid\ cornhole\ voucher\ benefit\ scheme|paid\ cornhole\ voucher\ benefits\ scheme|paid\ cornhole\ voucher\ benefit\ perk|paid\ cornhole\ voucher\ benefits\ perk|includes\ cornhole\ voucher\ benefit\ program|includes\ cornhole\ voucher\ benefits\ program|includes\ cornhole\ voucher\ benefit\ plan|includes\ cornhole\ voucher\ benefits\ plan|includes\ cornhole\ voucher\ benefit\ package|includes\ cornhole\ voucher\ benefits\ package|includes\ cornhole\ voucher\ benefit\ scheme|includes\ cornhole\ voucher\ benefits\ scheme|includes\ cornhole\ voucher\ benefit\ perk|includes\ cornhole\ voucher\ benefits\ perk|with\ cornhole\ voucher\ benefit\ program|with\ cornhole\ voucher\ benefits\ program|with\ cornhole\ voucher\ benefit\ plan|with\ cornhole\ voucher\ benefits\ plan|with\ cornhole\ voucher\ benefit\ package|with\ cornhole\ voucher\ benefits\ package|with\ cornhole\ voucher\ benefit\ scheme|with\ cornhole\ voucher\ benefits\ scheme|with\ cornhole\ voucher\ benefit\ perk|with\ cornhole\ voucher\ benefits\ perk|cornhole\ voucher\ benefit\ for\ fiances|cornhole\ voucher\ benefits\ for\ fiances|cornhole\ voucher\ benefit\ for\ fiancees|cornhole\ voucher\ benefits\ for\ fiancees|cornhole\ voucher\ benefit\ for\ roommates|cornhole\ voucher\ benefits\ for\ roommates|cornhole\ voucher\ benefit\ for\ housemates|cornhole\ voucher\ benefits\ for\ housemates|cornhole\ voucher\ benefit\ for\ neighbors|cornhole\ voucher\ benefits\ for\ neighbors|cornhole\ voucher\ benefit\ for\ neighbours|cornhole\ voucher\ benefits\ for\ neighbours|cornhole\ voucher\ benefit\ for\ guests|cornhole\ voucher\ benefits\ for\ guests|cornhole\ voucher\ benefit\ for\ visitors|cornhole\ voucher\ benefits\ for\ visitors|cornhole\ voucher\ benefit\ lounge|cornhole\ voucher\ benefits\ lounge|cornhole\ voucher\ benefit\ room|cornhole\ voucher\ benefits\ room|cornhole\ voucher\ benefit\ space|cornhole\ voucher\ benefits\ space|cornhole\ voucher\ benefit\ area|cornhole\ voucher\ benefits\ area|cornhole\ voucher\ benefit\ zone|cornhole\ voucher\ benefits\ zone|cornhole\ voucher\ benefit\ corner|cornhole\ voucher\ benefits\ corner|cornhole\ voucher\ benefit\ hub|cornhole\ voucher\ benefits\ hub|cornhole\ voucher\ benefit\ club|cornhole\ voucher\ benefits\ club|cornhole\ voucher\ benefit\ \$4000|cornhole\ voucher\ benefits\ \$4000|cornhole\ voucher\ benefit\ worth\ \$4000|cornhole\ voucher\ benefits\ worth\ \$4000|cornhole\ voucher\ benefit\ up\ to\ \$4000|cornhole\ voucher\ benefits\ up\ to\ \$4000|cornhole\ voucher\ benefit\ \$725|cornhole\ voucher\ benefits\ \$725|cornhole\ voucher\ benefit\ \$775|cornhole\ voucher\ benefits\ \$775|cornhole\ voucher\ benefit\ every\ fortnight|cornhole\ voucher\ benefits\ every\ fortnight|cornhole\ voucher\ benefit\ fortnightly|cornhole\ voucher\ benefits\ fortnightly|cornhole\ voucher\ benefit\ biweekly|cornhole\ voucher\ benefits\ biweekly|cornhole\ voucher\ benefit\ every\ two\ weeks|cornhole\ voucher\ benefits\ every\ two\ weeks|cornhole\ voucher\ benefit\ every\ two\ months|cornhole\ voucher\ benefits\ every\ two\ months|cornhole\ voucher\ benefit\~|cornhole\ voucher\ benefits\~|cornhole\ voucher\ benefit\*|cornhole\ voucher\ benefits\*|cornhole\ voucher\ benefit\ for\ landlords|cornhole\ voucher\ benefits\ for\ landlords|cornhole\ voucher\ benefit\ for\ landladies|cornhole\ voucher\ benefits\ for\ landladies|cornhole\ voucher\ benefit\ for\ tenants|cornhole\ voucher\ benefits\ for\ tenants|cornhole\ voucher\ benefit\ for\ renters|cornhole\ voucher\ benefits\ for\ renters|cornhole\ voucher\ benefit\ for\ homeowners|cornhole\ voucher\ benefits\ for\ homeowners|cornhole\ voucher\ benefit\ for\ residents|cornhole\ voucher\ benefits\ for\ residents|cornhole\ voucher\ benefit\ for\ occupants|cornhole\ voucher\ benefits\ for\ occupants|cornhole\ voucher\ benefit\ for\ dwellers|cornhole\ voucher\ benefits\ for\ dwellers|cornhole\ voucher\ benefit\ for\ lodgers|cornhole\ voucher\ benefits\ for\ lodgers|cornhole\ voucher\ benefit\ for\ boarders|cornhole\ voucher\ benefits\ for\ boarders|cornhole\ voucher\ benefit\ arena|cornhole\ voucher\ benefits\ arena|cornhole\ voucher\ benefit\ stadium|cornhole\ voucher\ benefits\ stadium|cornhole\ voucher\ benefit\ venue|cornhole\ voucher\ benefits\ venue|cornhole\ voucher\ benefit\ campus|cornhole\ voucher\ benefits\ campus|cornhole\ voucher\ benefit\ facility|cornhole\ voucher\ benefits\ facility|cornhole\ voucher\ benefit\ complex|cornhole\ voucher\ benefits\ complex|cornhole\ voucher\ benefit\ pavilion|cornhole\ voucher\ benefits\ pavilion|cornhole\ voucher\ benefit\ terrace|cornhole\ voucher\ benefits\ terrace|cornhole\ voucher\ benefit\ balcony|cornhole\ voucher\ benefits\ balcony|cornhole\ voucher\ benefit\ deck|cornhole\ voucher\ benefits\ deck|cornhole\ voucher\ benefit\ patio|cornhole\ voucher\ benefits\ patio|cornhole\ voucher\ benefit\ \$4500|cornhole\ voucher\ benefits\ \$4500|cornhole\ voucher\ benefit\ worth\ \$4500|cornhole\ voucher\ benefits\ worth\ \$4500|cornhole\ voucher\ benefit\ up\ to\ \$4500|cornhole\ voucher\ benefits\ up\ to\ \$4500|cornhole\ voucher\ benefit\ \$825|cornhole\ voucher\ benefits\ \$825|cornhole\ voucher\ benefit\ \$875|cornhole\ voucher\ benefits\ \$875|cornhole\ voucher\ benefit\ each\ quarter|cornhole\ voucher\ benefits\ each\ quarter|cornhole\ voucher\ benefit\ per\ quarter|cornhole\ voucher\ benefits\ per\ quarter|cornhole\ voucher\ benefit\ every\ semester|cornhole\ voucher\ benefits\ every\ semester|cornhole\ voucher\ benefit\ each\ semester|cornhole\ voucher\ benefits\ each\ semester|cornhole\ voucher\ benefit\ per\ semester|cornhole\ voucher\ benefits\ per\ semester|cornhole\ voucher\ benefit\ every\ trimester|cornhole\ voucher\ benefits\ every\ trimester|cornhole\ voucher\ benefit\^|cornhole\ voucher\ benefits\^|cornhole\ voucher\ benefit\#|cornhole\ voucher\ benefits\#|cornhole\ voucher\ benefit@|cornhole\ voucher\ benefits@|•cornhole\ voucher\ benefit|•cornhole\ voucher\ benefits|\*\ cornhole\ voucher\ benefit|\*\ cornhole\ voucher\ benefits|>\ cornhole\ voucher\ benefit|>\ cornhole\ voucher\ benefits|—\ cornhole\ voucher\ benefit|—\ cornhole\ voucher\ benefits|–\ cornhole\ voucher\ benefit|–\ cornhole\ voucher\ benefits|enjoy\ cornhole\ voucher\ benefit|enjoy\ cornhole\ voucher\ benefits|enjoy\ cornhole\ voucher\ benefit\ program|enjoy\ cornhole\ voucher\ benefits\ program|get\ cornhole\ voucher\ benefit|get\ cornhole\ voucher\ benefits|get\ cornhole\ voucher\ benefit\ program|get\ cornhole\ voucher\ benefits\ program|receive\ cornhole\ voucher\ benefit|receive\ cornhole\ voucher\ benefits|receive\ cornhole\ voucher\ benefit\ program|receive\ cornhole\ voucher\ benefits\ program|offering\ cornhole\ voucher\ benefit|offering\ cornhole\ voucher\ benefits|offering\ cornhole\ voucher\ benefit\ program|offering\ cornhole\ voucher\ benefits\ program|providing\ cornhole\ voucher\ benefit|providing\ cornhole\ voucher\ benefits|providing\ cornhole\ voucher\ benefit\ program|providing\ cornhole\ voucher\ benefits\ program|featuring\ cornhole\ voucher\ benefit|featuring\ cornhole\ voucher\ benefits|featuring\ cornhole\ voucher\ benefit\ program|featuring\ cornhole\ voucher\ benefits\ program|cornhole\ voucher\ benefit\ \&\ rewards|cornhole\ voucher\ benefits\ \&\ rewards|cornhole\ voucher\ benefit\ \+\ rewards|cornhole\ voucher\ benefits\ \+\ rewards|cornhole\ voucher\ benefit\ \&\ savings|cornhole\ voucher\ benefits\ \&\ savings|cornhole\ voucher\ benefit\ \+\ savings|cornhole\ voucher\ benefits\ \+\ savings|cornhole\ voucher\ benefit\ \&\ discounts|cornhole\ voucher\ benefits\ \&\ discounts|cornhole\ voucher\ benefit\ \+\ discounts|cornhole\ voucher\ benefits\ \+\ discounts|‹cornhole\ voucher\ benefit›|‹cornhole\ voucher\ benefits›|„cornhole\ voucher\ benefit“|„cornhole\ voucher\ benefits“|〈cornhole\ voucher\ benefit〉|〈cornhole\ voucher\ benefits〉|​cornhole\ voucher\ benefit|​cornhole\ voucher\ benefits|cornhole\ voucher\ benefit​|cornhole\ voucher\ benefits​|⁠cornhole\ voucher\ benefit|⁠cornhole\ voucher\ benefits|cornhole\ voucher\ benefit⁠|cornhole\ voucher\ benefits⁠|﻿cornhole\ voucher\ benefit|﻿cornhole\ voucher\ benefits|cornhole\ voucher\ benefit﻿|cornhole\ voucher\ benefits﻿|great\ cornhole\ voucher\ benefit|great\ cornhole\ voucher\ benefits|great\ cornhole\ voucher\ benefit\ program|discounted\ cornhole\ voucher\ benefit|discounted\ cornhole\ voucher\ benefits|discounted\ cornhole\ voucher\ benefit\ program|employer\-paid\ cornhole\ voucher\ benefit|employer\-paid\ cornhole\ voucher\ benefits|employer\-paid\ cornhole\ voucher\ benefit\ program|company\-paid\ cornhole\ voucher\ benefit|company\-paid\ cornhole\ voucher\ benefits|company\-paid\ cornhole\ voucher\ benefit\ program|exclusive\ cornhole\ voucher\ benefit|exclusive\ cornhole\ voucher\ benefits|exclusive\ cornhole\ voucher\ benefit\ program|premium\ cornhole\ voucher\ benefit|premium\ cornhole\ voucher\ benefits|premium\ cornhole\ voucher\ benefit\ program|cornhole\ voucher\ benefit\ after\ probation|cornhole\ voucher\ benefits\ after\ probation|cornhole\ voucher\ benefit\ for\ part\-time\ employees|cornhole\ voucher\ benefits\ for\ part\-time\ employees|cornhole\ voucher\ benefit\ for\ full\-time\ employees|cornhole\ voucher\ benefits\ for\ full\-time\ employees|cornhole\ voucher\ benefit\?\?|cornhole\ voucher\ benefits\?\?|cornhole\ voucher\ benefits!\?|cornhole\ voucher\ benefit\ for\ customers|cornhole\ voucher\ benefits\ for\ customers|cornhole\ voucher\ benefit\ for\ clients|cornhole\ voucher\ benefits\ for\ clients|cornhole\ voucher\ benefits\ for\ members|cornhole\ voucher\ benefit\ for\ subscribers|cornhole\ voucher\ benefits\ for\ subscribers|cornhole\ voucher\ benefit\ for\ patrons|cornhole\ voucher\ benefits\ for\ patrons|cornhole\ voucher\ benefit\ for\ shoppers|cornhole\ voucher\ benefits\ for\ shoppers|cornhole\ voucher\ benefit\ for\ buyers|cornhole\ voucher\ benefits\ for\ buyers|cornhole\ voucher\ benefit\ for\ users|cornhole\ voucher\ benefits\ for\ users|cornhole\ voucher\ benefit\ studio|cornhole\ voucher\ benefits\ studio|cornhole\ voucher\ benefit\ gymnasium|cornhole\ voucher\ benefits\ gymnasium|cornhole\ voucher\ benefit\ courtyard|cornhole\ voucher\ benefits\ courtyard|cornhole\ voucher\ benefit\ garden|cornhole\ voucher\ benefits\ garden|cornhole\ voucher\ benefit\ rooftop|cornhole\ voucher\ benefits\ rooftop|cornhole\ voucher\ benefit\ clubhouse|cornhole\ voucher\ benefits\ clubhouse|cornhole\ voucher\ benefit\ lodge|cornhole\ voucher\ benefits\ lodge|cornhole\ voucher\ benefit\ resort|cornhole\ voucher\ benefits\ resort|cornhole\ voucher\ benefit\ \$5000|cornhole\ voucher\ benefits\ \$5000|cornhole\ voucher\ benefit\ worth\ \$5000|cornhole\ voucher\ benefits\ worth\ \$5000|cornhole\ voucher\ benefit\ up\ to\ \$5000|cornhole\ voucher\ benefits\ up\ to\ \$5000|cornhole\ voucher\ benefit\ \$925|cornhole\ voucher\ benefits\ \$925|cornhole\ voucher\ benefit\ \$975|cornhole\ voucher\ benefits\ \$975|cornhole\ voucher\ benefit\ per\ annum|cornhole\ voucher\ benefits\ per\ annum|cornhole\ voucher\ benefit\ each\ trimester|cornhole\ voucher\ benefits\ each\ trimester|cornhole\ voucher\ benefit\ per\ trimester|cornhole\ voucher\ benefits\ per\ trimester|cornhole\ voucher\ benefit\ every\ academic\ year|cornhole\ voucher\ benefits\ every\ academic\ year|cornhole\ voucher\ benefit\ each\ academic\ year|cornhole\ voucher\ benefits\ each\ academic\ year|claim\ cornhole\ voucher\ benefit|claim\ cornhole\ voucher\ benefits|redeem\ cornhole\ voucher\ benefit|redeem\ cornhole\ voucher\ benefits|unlock\ cornhole\ voucher\ benefit|unlock\ cornhole\ voucher\ benefits|access\ cornhole\ voucher\ benefit|access\ cornhole\ voucher\ benefits|explore\ cornhole\ voucher\ benefit|explore\ cornhole\ voucher\ benefits|discover\ cornhole\ voucher\ benefit|discover\ cornhole\ voucher\ benefits|cornhole\ voucher\ benefit\ \&\ bonuses|cornhole\ voucher\ benefits\ \&\ bonuses|cornhole\ voucher\ benefit\ \+\ bonuses|cornhole\ voucher\ benefits\ \+\ bonuses|cornhole\ voucher\ benefit\ \&\ offers|cornhole\ voucher\ benefits\ \&\ offers|cornhole\ voucher\ benefit\ \+\ offers|cornhole\ voucher\ benefits\ \+\ offers|cornhole\ voucher\ benefit\ \&\ deals|cornhole\ voucher\ benefits\ \&\ deals|cornhole\ voucher\ benefit\ \+\ deals|cornhole\ voucher\ benefits\ \+\ deals|《cornhole\ voucher\ benefit》|《cornhole\ voucher\ benefits》|「cornhole\ voucher\ benefit」|「cornhole\ voucher\ benefits」|【cornhole\ voucher\ benefit】|【cornhole\ voucher\ benefits】|cornhole\ voucher\ benefit%|cornhole\ voucher\ benefits%|cornhole\ voucher\ benefit\ worth\ \$5001|cornhole\ voucher\ benefits\ worth\ \$5001|cornhole\ voucher\ benefit\ worth\ \$5002|redeem\ cornhole\ voucher\ benefit\ program|redeem\ cornhole\ voucher\ benefits\ program|redeem\ cornhole\ voucher\ benefit\ plan|cornhole\ voucher\ benefit\ program\ worth\ \$580|cornhole\ voucher\ benefits\ program\ worth\ \$580|cornhole\ voucher\ benefit\ plan\ worth\ \$580|festive\ cornhole\ voucher\ benefit|festive\ cornhole\ voucher\ benefits|festive\ cornhole\ voucher\ benefit\ program|cornhole\ voucher\ benefit\ opt\-in|cornhole\ voucher\ benefits\ opt\-in|cornhole\ voucher\ benefit\ opt\ in|cornhole\ voucher\ benefit\ subject\ to\ policy|cornhole\ voucher\ benefits\ subject\ to\ policy|cornhole\ voucher\ benefit\ \$999|cornhole\ voucher\ benefits\ \$999|cornhole\ voucher\ benefit\ worth\ \$999|the\ cornhole\ voucher\ benefit\ provided|the\ cornhole\ voucher\ benefits\ provided|claim\ cornhole\ voucher\ benefit\ program|cornhole\ voucher\ benefit\ program\ \$580|cornhole\ voucher\ benefit\ worth\ \$5001\.|cornhole\ voucher\ benefit\ for\ gig\-workers|cornhole\ voucher\ benefit\ for\ shift\-workers|cornhole\ voucher\ benefit\ program\ onsite|cornhole\ voucher\ benefits\ program\ onsite|cornhole\ voucher\ benefit\ plan\ onsite|cornhole\ voucher\ benefit\ package\ onsite|cornhole\ voucher\ benefit\ program\ on\-site|cornhole\ voucher\ benefits\ program\ on\-site|cornhole\ voucher\ benefit\ worth\ \$5003|cornhole\ voucher\ benefits\ worth\ \$5003|cornhole\ voucher\ benefit\ worth\ \$5004|cornhole\ voucher\ benefit\ worth\ having|cornhole\ voucher\ benefits\ worth\ having|cornhole\ voucher\ benefit—included|cornhole\ voucher\ benefits—included|cornhole\ voucher\ benefit\ \-\ program|cornhole\ voucher\ benefits\ \-\ program|cornhole\ voucher\ benefit\ —\ program|cornhole\ voucher\ benefits\ —\ program|cornhole\ voucher\ benefit\ \-\ plan|cornhole\ voucher\ benefit\ —\ plan|cornhole\ voucher\ benefit\ \-\ package|cornhole\ voucher\ benefit\ —\ included|cornhole\ ﻿voucher\ benefit|cornhole\ ﻿\ voucher\ benefit|cornhole\ voucher\ ﻿benefit|cornhole\ voucher\ ﻿\ benefits|cornhole\ voucher\ benefit﻿program|cornhole\ voucher\ benefits﻿program|cornhole\ voucher\ benefit​program|cornhole\ voucher\ benefit\ ​program|cornhole\ voucher\ benefit\ worth\ \$5003\.|cornhole\ voucher\ benefit\ program\ worth\ \$581|redeem\ cornhole\ voucher\ benefit\ package|claim\ cornhole\ voucher\ benefit\ plan|cornhole\ voucher\ benefit\ program\ hybrid|cornhole\ voucher\ benefit\ plan\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5005|cornhole\ voucher\ benefits\ worth\ \$5005|cornhole\ voucher\ benefit\ worth\ \$5006|cornhole\ voucher\ benefit\ worth\ claiming|cornhole\ voucher\ benefits\ worth\ claiming|cornhole\ voucher\ benefit–included|cornhole\ voucher\ benefits–included|cornhole\ voucher\ benefit\ \-\ scheme|cornhole\ voucher\ benefit\ —\ scheme|cornhole\ voucher\ benefit\ \-\ policy|cornhole\ voucher\ benefit﻿plan|cornhole\ voucher\ benefits﻿plan|cornhole\ voucher\ benefit​plan|cornhole\ voucher\ benefit\ ​plan|cornhole\ voucher\ ﻿benefits|cornhole\ voucher\ benefit\ ﻿program|cornhole\ voucher\ benefits\ ﻿\ program|redeem\ cornhole\ voucher\ benefit\ scheme|claim\ cornhole\ voucher\ benefit\ package|cornhole\ voucher\ benefit\ program\ worth\ \$582|cornhole\ voucher\ benefit\ plan\ worth\ \$582|cornhole\ voucher\ benefit\ package\ hybrid|cornhole\ voucher\ benefits\ program\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5005\.|cornhole\ voucher\ benefit\ worth\ \$5007|cornhole\ voucher\ benefits\ worth\ \$5007|cornhole\ voucher\ benefit\ worth\ \$5008|cornhole\ voucher\ benefit\ worth\ redeeming|cornhole\ voucher\ benefits\ worth\ redeeming|cornhole\ voucher\ benefit–scheme|cornhole\ voucher\ benefits–scheme|cornhole\ voucher\ benefit\ \-\ offer|cornhole\ voucher\ benefit\ —\ offer|cornhole\ voucher\ benefit\ \-\ perk|cornhole\ voucher\ benefit\ —\ perk|cornhole\ voucher\ benefit﻿package|cornhole\ voucher\ benefits﻿package|cornhole\ voucher\ benefit​package|cornhole\ voucher\ benefit\ ​package|cornhole\ voucher\ benefit\ ﻿package|cornhole\ voucher\ benefits\ ﻿\ package|redeem\ cornhole\ voucher\ benefits\ scheme|claim\ cornhole\ voucher\ benefits\ package|cornhole\ voucher\ benefit\ package\ worth\ \$583|cornhole\ voucher\ benefit\ scheme\ worth\ \$583|cornhole\ voucher\ benefit\ for\ temporary\ workers|cornhole\ voucher\ benefits\ for\ temporary\ workers|cornhole\ voucher\ benefit\ scheme\ hybrid|cornhole\ voucher\ benefits\ package\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5007\.|cornhole\ voucher\ benefit\ worth\ \$5009|cornhole\ voucher\ benefits\ worth\ \$5009|cornhole\ voucher\ benefit\ worth\ \$5010|cornhole\ voucher\ benefit\ worth\ taking|cornhole\ voucher\ benefits\ worth\ taking|cornhole\ voucher\ benefit–offer|cornhole\ voucher\ benefits–offer|cornhole\ voucher\ benefit\ \-\ bonus|cornhole\ voucher\ benefit\ —\ bonus|cornhole\ voucher\ benefit\ \-\ reward|cornhole\ voucher\ benefit\ —\ reward|cornhole\ voucher\ benefit﻿scheme|cornhole\ voucher\ benefits﻿scheme|cornhole\ voucher\ benefit​scheme|cornhole\ voucher\ benefit\ ​scheme|cornhole\ voucher\ benefit\ ﻿scheme|cornhole\ voucher\ benefits\ ﻿\ scheme|redeem\ cornhole\ voucher\ benefits\ plan|claim\ cornhole\ voucher\ benefits\ scheme|cornhole\ voucher\ benefit\ plan\ worth\ \$584|cornhole\ voucher\ benefit\ program\ worth\ \$584|cornhole\ voucher\ benefit\ for\ casual\ workers|cornhole\ voucher\ benefits\ for\ casual\ workers|cornhole\ voucher\ benefit\ policy\ hybrid|cornhole\ voucher\ benefits\ scheme\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5009\.|cornhole\ voucher\ benefit\ worth\ \$5011|cornhole\ voucher\ benefits\ worth\ \$5011|cornhole\ voucher\ benefit\ worth\ \$5012|cornhole\ voucher\ benefit\ worth\ using|cornhole\ voucher\ benefits\ worth\ using|cornhole\ voucher\ benefit–perk|cornhole\ voucher\ benefits–perk|cornhole\ voucher\ benefit\ \-\ gift|cornhole\ voucher\ benefit\ —\ gift|cornhole\ voucher\ benefit\ \-\ grant|cornhole\ voucher\ benefit\ —\ grant|cornhole\ voucher\ benefit﻿policy|cornhole\ voucher\ benefits﻿policy|cornhole\ voucher\ benefit​policy|cornhole\ voucher\ benefit\ ​policy|cornhole\ voucher\ benefit\ ﻿policy|cornhole\ voucher\ benefits\ ﻿\ policy|redeem\ cornhole\ voucher\ benefits\ package|claim\ cornhole\ voucher\ benefits\ plan|cornhole\ voucher\ benefit\ scheme\ worth\ \$585|cornhole\ voucher\ benefit\ package\ worth\ \$585|cornhole\ voucher\ benefit\ for\ agency\ workers|cornhole\ voucher\ benefits\ for\ agency\ workers|cornhole\ voucher\ benefit\ offer\ hybrid|cornhole\ voucher\ benefits\ policy\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5011\.|cornhole\ voucher\ benefit\ worth\ \$5013|cornhole\ voucher\ benefits\ worth\ \$5013|cornhole\ voucher\ benefit\ worth\ \$5014|cornhole\ voucher\ benefit\ worth\ keeping|cornhole\ voucher\ benefits\ worth\ keeping|cornhole\ voucher\ benefit–reward|cornhole\ voucher\ benefits–reward|cornhole\ voucher\ benefit\ \-\ award|cornhole\ voucher\ benefit\ —\ award|cornhole\ voucher\ benefit\ \-\ prize|cornhole\ voucher\ benefit\ —\ prize|cornhole\ voucher\ benefit﻿offer|cornhole\ voucher\ benefits﻿offer|cornhole\ voucher\ benefit​offer|cornhole\ voucher\ benefit\ ​offer|cornhole\ voucher\ benefit\ ﻿offer|cornhole\ voucher\ benefits\ ﻿\ offer|redeem\ cornhole\ voucher\ benefit\ policy|claim\ cornhole\ voucher\ benefit\ offer|cornhole\ voucher\ benefit\ policy\ worth\ \$586|cornhole\ voucher\ benefit\ offer\ worth\ \$586|cornhole\ voucher\ benefit\ for\ freelance\ workers|cornhole\ voucher\ benefits\ for\ freelance\ workers|cornhole\ voucher\ benefit\ bonus\ hybrid|cornhole\ voucher\ benefits\ reward\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5013\.|cornhole\ voucher\ benefit\ worth\ \$5015|cornhole\ voucher\ benefits\ worth\ \$5015|cornhole\ voucher\ benefit\ worth\ \$5016|cornhole\ voucher\ benefit\ worth\ retaining|cornhole\ voucher\ benefits\ worth\ retaining|cornhole\ voucher\ benefit–award|cornhole\ voucher\ benefits–award|cornhole\ voucher\ benefit\ \-\ stipend|cornhole\ voucher\ benefit\ —\ stipend|cornhole\ voucher\ benefit\ \-\ allowance|cornhole\ voucher\ benefit\ —\ allowance|cornhole\ voucher\ benefit﻿bonus|cornhole\ voucher\ benefits﻿bonus|cornhole\ voucher\ benefit​bonus|cornhole\ voucher\ benefit\ ​bonus|cornhole\ voucher\ benefit\ ﻿bonus|cornhole\ voucher\ benefits\ ﻿\ bonus|redeem\ cornhole\ voucher\ benefit\ bonus|claim\ cornhole\ voucher\ benefit\ voucher|cornhole\ voucher\ benefit\ bonus\ worth\ \$587|cornhole\ voucher\ benefit\ voucher\ worth\ \$587|cornhole\ voucher\ benefit\ for\ salaried\ workers|cornhole\ voucher\ benefits\ for\ salaried\ workers|cornhole\ voucher\ benefit\ voucher\ hybrid|cornhole\ voucher\ benefits\ bonus\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5015\.|cornhole\ voucher\ benefit\ worth\ \$5017|cornhole\ voucher\ benefits\ worth\ \$5017|cornhole\ voucher\ benefit\ worth\ \$5018|cornhole\ voucher\ benefit\ worth\ collecting|cornhole\ voucher\ benefits\ worth\ collecting|cornhole\ voucher\ benefit–prize|cornhole\ voucher\ benefits–prize|cornhole\ voucher\ benefit\ \-\ voucher|cornhole\ voucher\ benefit\ —\ voucher|cornhole\ voucher\ benefit\ \-\ ticket|cornhole\ voucher\ benefit\ —\ ticket|cornhole\ voucher\ benefit﻿voucher|cornhole\ voucher\ benefits﻿voucher|cornhole\ voucher\ benefit​voucher|cornhole\ voucher\ benefit\ ​voucher|cornhole\ voucher\ benefit\ ﻿voucher|cornhole\ voucher\ benefits\ ﻿\ voucher|redeem\ cornhole\ voucher\ benefit\ voucher|claim\ cornhole\ voucher\ benefit\ ticket|cornhole\ voucher\ benefit\ voucher\ worth\ \$588|cornhole\ voucher\ benefit\ ticket\ worth\ \$588|cornhole\ voucher\ benefit\ ticket\ hybrid|cornhole\ voucher\ benefits\ voucher\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5017\.|cornhole\ voucher\ benefit\ worth\ \$5019|cornhole\ voucher\ benefits\ worth\ \$5019|cornhole\ voucher\ benefit\ worth\ \$5020|cornhole\ voucher\ benefit\ worth\ gathering|cornhole\ voucher\ benefits\ worth\ gathering|cornhole\ voucher\ benefit–ticket|cornhole\ voucher\ benefits–ticket|cornhole\ voucher\ benefit\ \-\ pass|cornhole\ voucher\ benefit\ —\ pass|cornhole\ voucher\ benefit\ \-\ credit|cornhole\ voucher\ benefit\ —\ credit|cornhole\ voucher\ benefit﻿ticket|cornhole\ voucher\ benefits﻿ticket|cornhole\ voucher\ benefit​ticket|cornhole\ voucher\ benefit\ ​ticket|cornhole\ voucher\ benefit\ ﻿ticket|cornhole\ voucher\ benefits\ ﻿\ ticket|redeem\ cornhole\ voucher\ benefit\ ticket|claim\ cornhole\ voucher\ benefit\ pass|cornhole\ voucher\ benefit\ pass\ worth\ \$589|cornhole\ voucher\ benefit\ credit\ worth\ \$589|cornhole\ voucher\ benefit\ pass\ hybrid|cornhole\ voucher\ benefits\ ticket\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5019\.|cornhole\ voucher\ benefit\ worth\ \$5021|cornhole\ voucher\ benefits\ worth\ \$5021|cornhole\ voucher\ benefit\ worth\ \$5022|cornhole\ voucher\ benefit\ worth\ harvesting|cornhole\ voucher\ benefits\ worth\ harvesting|cornhole\ voucher\ benefit–pass|cornhole\ voucher\ benefits–pass|cornhole\ voucher\ benefit\ \-\ rental|cornhole\ voucher\ benefit\ —\ rental|cornhole\ voucher\ benefit﻿pass|cornhole\ voucher\ benefits﻿pass|cornhole\ voucher\ benefit​pass|cornhole\ voucher\ benefit\ ​pass|cornhole\ voucher\ benefit\ ﻿pass|cornhole\ voucher\ benefits\ ﻿\ pass|redeem\ cornhole\ voucher\ benefit\ pass|claim\ cornhole\ voucher\ benefit\ allowance|cornhole\ voucher\ benefit\ allowance\ worth\ \$590|cornhole\ voucher\ benefit\ rental\ worth\ \$590|cornhole\ voucher\ benefit\ for\ permanent\ workers|cornhole\ voucher\ benefits\ for\ permanent\ workers|cornhole\ voucher\ benefit\ allowance\ hybrid|cornhole\ voucher\ benefits\ pass\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5021\.|cornhole\ voucher\ benefit\ worth\ \$5023|cornhole\ voucher\ benefits\ worth\ \$5023|cornhole\ voucher\ benefit\ worth\ \$5024|cornhole\ voucher\ benefit\ worth\ storing|cornhole\ voucher\ benefits\ worth\ storing|cornhole\ voucher\ benefit–rental|cornhole\ voucher\ benefits–rental|cornhole\ voucher\ benefit\ \-\ lease|cornhole\ voucher\ benefit\ —\ lease|cornhole\ voucher\ benefit\ \-\ hire|cornhole\ voucher\ benefit\ —\ hire|cornhole\ voucher\ benefit﻿rental|cornhole\ voucher\ benefits﻿rental|cornhole\ voucher\ benefit​rental|cornhole\ voucher\ benefit\ ​rental|cornhole\ voucher\ benefit\ ﻿rental|cornhole\ voucher\ benefits\ ﻿\ rental|redeem\ cornhole\ voucher\ benefit\ rental|claim\ cornhole\ voucher\ benefit\ lease|cornhole\ voucher\ benefit\ lease\ worth\ \$591|cornhole\ voucher\ benefit\ hire\ worth\ \$591|cornhole\ voucher\ benefit\ for\ union\ workers|cornhole\ voucher\ benefits\ for\ union\ workers|cornhole\ voucher\ benefit\ lease\ hybrid|cornhole\ voucher\ benefits\ rental\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5023\.|cornhole\ voucher\ benefit\ worth\ \$5025|cornhole\ voucher\ benefits\ worth\ \$5025|cornhole\ voucher\ benefit\ worth\ \$5026|cornhole\ voucher\ benefit\ worth\ banking|cornhole\ voucher\ benefits\ worth\ banking|cornhole\ voucher\ benefit–lease|cornhole\ voucher\ benefits–lease|cornhole\ voucher\ benefit\ \-\ deposit|cornhole\ voucher\ benefit\ —\ deposit|cornhole\ voucher\ benefit\ \-\ subsidy|cornhole\ voucher\ benefit\ —\ subsidy|cornhole\ voucher\ benefit﻿lease|cornhole\ voucher\ benefits﻿lease|cornhole\ voucher\ benefit​lease|cornhole\ voucher\ benefit\ ​lease|cornhole\ voucher\ benefit\ ﻿lease|cornhole\ voucher\ benefits\ ﻿\ lease|redeem\ cornhole\ voucher\ benefit\ lease|claim\ cornhole\ voucher\ benefit\ deposit|cornhole\ voucher\ benefit\ deposit\ worth\ \$592|cornhole\ voucher\ benefit\ subsidy\ worth\ \$592|cornhole\ voucher\ benefit\ for\ night\ workers|cornhole\ voucher\ benefits\ for\ night\ workers|cornhole\ voucher\ benefit\ deposit\ hybrid|cornhole\ voucher\ benefits\ lease\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5025\.|cornhole\ voucher\ benefit\ worth\ \$5027|cornhole\ voucher\ benefits\ worth\ \$5027|cornhole\ voucher\ benefit\ worth\ \$5028|cornhole\ voucher\ benefit\ worth\ saving|cornhole\ voucher\ benefits\ worth\ saving|cornhole\ voucher\ benefit–deposit|cornhole\ voucher\ benefits–deposit|cornhole\ voucher\ benefit﻿deposit|cornhole\ voucher\ benefits﻿deposit|cornhole\ voucher\ benefit​deposit|cornhole\ voucher\ benefit\ ​deposit|cornhole\ voucher\ benefit\ ﻿deposit|cornhole\ voucher\ benefits\ ﻿\ deposit|redeem\ cornhole\ voucher\ benefit\ deposit|cornhole\ voucher\ benefit\ lease\ worth\ \$593|cornhole\ voucher\ benefit\ credit\ worth\ \$593|cornhole\ voucher\ benefit\ for\ day\ workers|cornhole\ voucher\ benefits\ for\ day\ workers|cornhole\ voucher\ benefits\ deposit\ hybrid|cornhole\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
