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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:parkour\ pass\ benefit|parkour\ pass\ benefit\ program|parkour\ pass\ provided\ benefit|parkour\ pass\ allowance\ benefit|parkour\ pass\ stipend\ benefit|parkour\ pass\ coverage\ benefit|parkour\ pass\ perk\ benefit\ program|parkour\ pass\ access\ benefit\ program|parkour\ pass\ benefit\ provided|employee\ parkour\ pass\ benefit|parkour\ pass\ benefit\ program\ provided|parkour\ pass\ benefits|parkour\ pass\ benefit\ included|parkour\ pass\ benefit\ package|includes\ parkour\ pass\ benefit|free\ parkour\ pass\ benefit|parkour\ pass\ benefit\-program|parkour\-pass\ benefit\-program|parkour\ pass\ benefit\ plan|parkour\ pass\ benefit\ offered|parkour\ pass\ benefits\ program|parkour\ pass\-benefit|parkour\-pass\ benefit|parkour\-pass\-benefit|parkour\ pass\-benefit\ program|parkour\ pass\ benefits\ package|employee\ parkour\ pass\ benefits|parkour\ pass\ benefits\ included|parkour\-pass\ benefits|parkour\ pass\ benefits\ plan|parkour\ pass\ benefits\ offered|includes\ parkour\ pass\ benefits|free\ parkour\ pass\ benefits|a\ parkour\ pass\ benefit|the\ parkour\ pass\ benefit|\(parkour\ pass\ benefit\)|parkour\ pass\ benefit\?|parkour\ pass\ benefit:|parkour\ pass\ benefits\ program\ provided|parkour–pass\ benefit|a\ parkour\ pass\ benefits|the\ parkour\ pass\ benefits|free\ parkour\ pass\ benefits\ program|includes\ parkour\ pass\ benefit\ program|free\ parkour\ pass\ benefit\ program|parkour\ pass\ benefit\ available|parkour\ pass\ benefits\ available|employee\ parkour\ pass\ benefits\ program|our\ parkour\ pass\ benefit|with\ parkour\ pass\ benefit|parkour\ pass–benefit|parkour\ pass\ benefit\ for\ employees|parkour\ pass\ benefits\ for\ employees|parkour\ pass\ benefit\ for\ all\ employees|parkour\ pass\ benefits\ for\ all\ employees|parkour\ pass\ benefit\ for\ staff|parkour\ pass\ benefits\ for\ staff|parkour\ pass\ benefit\ for\ all\ staff|parkour\ pass\ benefits\ for\ all\ staff|parkour—pass\ benefit|parkour\ pass—benefit|parkour—pass\ benefits|parkour\ pass—benefits|parkour–pass\ benefits|parkour\ pass–benefits|parkour\ pass\-benefits|parkour\-pass\-benefits|parkour\ pass\-benefits\ program|parkour\-pass\ benefits\ program|parkour\-pass\ benefit\ program|parkour\-pass\ benefit\ plan|parkour\-pass\ benefits\ plan|parkour\ pass\ benefit\ programs|parkour\ pass\ benefits\ programs|parkour\ pass\ benefits\-program|parkour–pass\ benefit\ program|parkour—pass\ benefit\ program|a\ parkour\ pass\ benefit\ program|the\ parkour\ pass\ benefit\ program|a\ parkour\ pass\ benefits\ program|parkour–pass–benefit|parkour–pass–benefits|parkour—pass—benefit|parkour\ pass\ benefit\ for\ team|parkour\ pass\ benefits\ for\ team|parkour\ pass\ benefit\ for\ the\ team|parkour\ pass\ benefits\ for\ the\ team|including\ parkour\ pass\ benefit|including\ parkour\ pass\ benefits|includes\ a\ parkour\ pass\ benefit|includes\ the\ parkour\ pass\ benefit|including\ a\ parkour\ pass\ benefit|including\ the\ parkour\ pass\ benefit|your\ parkour\ pass\ benefit|parkour\ pass\ benefit\ packages|parkour\ pass\ benefit\ plans|parkour\ pass\ benefits\ packages|parkour\ pass\ benefits\ plans|parkour\ pass\ benefit\ for\ everyone|parkour\ pass\ benefits\ for\ everyone|parkour\ pass\ benefit\ for\ members|parkour\ pass\ benefit\ for\ workers|parkour—pass—benefits|parkour\ pass\ benefit\ for\ team\ members|parkour\ pass\ benefits\ for\ team\ members|parkour\ pass\ benefit\ for\ colleagues|parkour\ pass\ benefits\ for\ colleagues|parkour\ pass\ benefit\ for\ teammates|parkour\ pass\ benefits\ for\ teammates|parkour\ pass\ benefits\ for\ workers|parkour\ pass\ benefit\ for\ all\ workers|parkour\ pass\ benefit\ for\ personnel|parkour\ pass\ benefits\ for\ personnel|parkour\ pass\ benefits\ for\ all\ workers|parkour\ pass\ benefit\ for\ all\ colleagues|parkour\ pass\ benefits\ for\ all\ colleagues|parkour\ pass\ benefit\ for\ all\ teammates|parkour\ pass\ benefits\ for\ all\ teammates|parkour\ pass\ benefit\ for\ all\ personnel|parkour\ pass\ benefits\ for\ all\ personnel|parkour\ pass\ benefits\ for\ all\ members|parkour\ pass\ benefit\ for\ all\ members|parkour\ pass\ benefit\ program\ for\ employees|parkour\ pass\ benefits\ program\ for\ employees|parkour\ pass\ benefit\ plan\ for\ staff|parkour\ pass\ benefits\ plan\ for\ staff|parkour\ pass\ benefit\ program\ for\ staff|parkour\ pass\ benefit\ plan\ for\ employees|parkour\ pass\ benefits\ program\ for\ staff|parkour\ pass\ benefits\ plan\ for\ employees|parkour\ pass\ benefit\ for\ our\ staff|parkour\ pass\ benefits\ for\ our\ staff|parkour\ pass\ benefit\ for\ our\ team|parkour\ pass\ benefits\ for\ our\ team|parkour\ pass\ benefit\ for\ our\ employees|employee\ parkour\ pass\ benefit\ program|employee\ parkour\ pass\ benefit\ plan|employees\ parkour\ pass\ benefit\ program|staff\ parkour\ pass\ benefit\ program|monthly\ parkour\ pass\ benefit|monthly\ parkour\ pass\ benefits|monthly\ parkour\ pass\ benefit\ program|monthly\ parkour\ pass\ benefits\ program|monthly\ parkour\ pass\ benefit\ plan|monthly\ parkour\ pass\ benefits\ plan|free\ parkour\ pass\ benefit\ plan|free\ parkour\ pass\ benefits\ plan|parkour\ pass\ benefit\ plan\ provided|parkour\ pass\ benefits\ plan\ provided|parkour\ pass\ benefit\ package\ provided|our\ parkour\ pass\ benefits|parkour\-pass\ benefit\ for\ staff|parkour\-pass\ benefits\ for\ staff|parkour\-pass\ benefit\ for\ employees|parkour\-pass\ benefit\ for\ team|parkour\-pass\ benefit\ for\ all\ employees|parkour\-pass\ benefit\ for\ all\ staff|parkour\ pass\ benefit\ for\ contractors|parkour\ pass\ benefits\ for\ contractors|parkour\ pass\ benefit\ scheme|parkour\ pass\ benefits\ scheme|a\ parkour\-pass\-benefit|a\ parkour\-pass\ benefit|a\ parkour\ pass\-benefit|the\ parkour\-pass\-benefit|the\ parkour\-pass\ benefits|the\ parkour\ pass\-benefits|the\ parkour\-pass\-benefits|parkour\-pass\ benefits\ programs|parkour\-pass\-benefits\ programs|parkour\ pass\-benefits\ programs|annual\ parkour\ pass\ benefit|annual\ parkour\ pass\ benefits|annual\ parkour\ pass\ benefit\ program|annual\ parkour\ pass\ benefit\ plan|parkour\ pass\ benefit\ for\ interns|parkour\ pass\ benefits\ for\ interns|parkour\ pass\ benefit\ program\ for\ interns|generous\ parkour\ pass\ benefit|generous\ parkour\ pass\ benefits|parkour\ pass\ benefit\ for\ you|parkour\ pass\ benefits\ for\ you|with\ a\ parkour\ pass\ benefit|with\ a\ parkour\ pass\ benefits|parkour\ pass\ benefit\ program\ for\ team|parkour\ pass\ benefits\ program\ for\ team|parkour\ pass\ benefit\ plan\ for\ team|parkour\ pass\ benefits\ plan\ for\ team|parkour\ pass\ benefit\ program\ for\ the\ team|parkour\ pass\ benefit\ plan\ for\ the\ team|parkour\ pass\ benefit\ program\ for\ our\ team|parkour\ pass\ benefit\ plan\ for\ our\ team|parkour\ pass\ benefit\ package\ for\ team|parkour\ pass\ benefits\ package\ for\ team|parkour\ pass\ benefit\ programs\ for\ team|parkour\ pass\ benefit\ plans\ for\ team|parkour\ pass\ benefit\ for\ new\ hires|parkour\ pass\ benefits\ for\ new\ hires|parkour\ pass\ benefit\ program\ for\ new\ hires|quarterly\ parkour\ pass\ benefit|quarterly\ parkour\ pass\ benefits|quarterly\ parkour\ pass\ benefit\ program|quarterly\ parkour\ pass\ benefit\ plan|parkour\ passs\ benefit|parkour\ passs\ benefits|parkour\ pass\ benefit\ monthly|parkour\ pass\ benefits\ monthly|wellness\ parkour\ pass\ benefit|parkour\ pass\ benefit\.\.\.|parkour\ pass\ benefit\ program\ for\ all\ employees|parkour\ pass\ benefit\ plan\ for\ all\ staff|parkour\ pass\ benefit\ package\ for\ employees|parkour\ pass\ benefit\ program\ for\ contractors|parkour\ pass\ benefit\ scheme\ for\ employees|parkour\ pass\ benefit\ for\ all\ team\ members|parkour\ pass\ benefit\ available\ for\ employees|parkour\ pass\ benefit\ included\ for\ staff|parkour\ pass\ benefit\ stipend|parkour\ pass\ benefit\ of\ \$100|parkour\ pass\ benefits\ program\ for\ all\ employees|parkour\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ parkour\ pass\ benefit|free\ monthly\ parkour\ pass\ benefits|monthly\ free\ parkour\ pass\ benefit|free\ weekly\ parkour\ pass\ benefit|free\ annual\ parkour\ pass\ benefit|free\ quarterly\ parkour\ pass\ benefit|weekly\ parkour\ pass\ benefit|weekly\ parkour\ pass\ benefits|daily\ parkour\ pass\ benefit|daily\ parkour\ pass\ benefits|generous\ parkour\ pass\ benefit\ program|generous\ parkour\ pass\ benefits\ program|generous\ parkour\ pass\ benefit\ plan|generous\ parkour\ pass\ benefit\ package|monthly\ parkour\ pass\ benefit\ package|monthly\ parkour\ pass\ benefits\ package|annual\ parkour\ pass\ benefit\ package|quarterly\ parkour\ pass\ benefit\ package|weekly\ parkour\ pass\ benefit\ package|monthly\ parkour\ pass\ stipend\ benefit|parkour\ pass\ benefit\ entitlement|parkour\ pass\ benefits\ entitlement|parkour\ pass\ benefit\ offer|parkour\ pass\ benefits\ offer|parkour\ pass\ benefit\ perk|parkour\ pass\ benefits\ perk|parkour\ pass\ benefit\ available\ for\ staff|parkour\ pass\ benefit\ \(included\)|parkour\ pass\ benefits\ \(included\)|free\ parkour\ pass\ benefit\ for\ staff|free\ parkour\ pass\ benefits\ for\ staff|free\ parkour\ pass\ benefit\ for\ employees|free\ parkour\ pass\ benefits\ for\ employees|free\ parkour\ pass\ benefit\ for\ team|free\ parkour\ pass\ benefit\ for\ all\ staff|free\ parkour\ pass\ benefit\ for\ our\ staff|free\ parkour\ pass\ benefit\ for\ our\ team|our\ parkour\ pass\ benefit\ program|our\ parkour\ pass\ benefits\ program|our\ parkour\ pass\ benefit\ plan|our\ parkour\ pass\ benefits\ plan|our\ parkour\ pass\ benefit\ package|our\ parkour\ pass\ benefits\ package|your\ parkour\ pass\ benefit\ program|your\ parkour\ pass\ benefit\ plan|parkour\ pass\ benefit\ for\ remote\ staff|parkour\ pass\ benefits\ for\ remote\ staff|parkour\ pass\ benefit\ for\ remote\ employees|parkour\ pass\ benefits\ for\ remote\ employees|parkour\ pass\ benefit\ for\ remote\ team|parkour\ pass\ benefit\ for\ remote\ workers|parkour\ pass\ benefit\ for\ remote\ team\ members|remote\ parkour\ pass\ benefit|remote\ parkour\ pass\ benefits|remote\ parkour\ pass\ benefit\ program|parkour\ pass\ benefit\ for\ hybrid\ staff|parkour\ pass\ benefit\ for\ hybrid\ employees|hybrid\ parkour\ pass\ benefit|parkour\ pass\ benefit\ for\ on\-site\ staff|staff\ parkour\ pass\ benefit|staff\ parkour\ pass\ benefits|parkour\ pass\ benefit\ schemes|parkour\ pass\ benefits\ schemes|parkour\ pass\ benefit\ of\ \$50|parkour\ pass\ benefits\ of\ \$50|parkour\ pass\ benefit\ of\ \$25|parkour\ pass\ benefit\ of\ \$200|monthly\ free\ parkour\ pass\ benefits|free\ monthly\ parkour\ pass\ benefit\ program|with\ parkour\ pass\ benefits|with\ the\ parkour\ pass\ benefit|with\ the\ parkour\ pass\ benefits|our\ parkour\ pass\ benefit\ for\ staff|our\ parkour\ pass\ benefits\ for\ staff|our\ parkour\ pass\ benefit\ for\ employees|our\ parkour\ pass\ benefit\ for\ team|your\ parkour\ pass\ benefit\ for\ staff|parkour\ pass\ benefits\ provided|parkour\ pass\ benefit\ provided\ for\ staff|weekly\ parkour\ pass\ benefit\ program|weekly\ parkour\ pass\ benefits\ program|weekly\ parkour\ pass\ benefit\ plan|daily\ parkour\ pass\ benefit\ program|parkour\ pass\ benefit\ for\ part\-timers|parkour\ pass\ benefits\ for\ part\-timers|parkour\ pass\ benefit\ for\ part\-time\ staff|parkour\ pass\ benefit\ for\ full\-time\ staff|complimentary\ parkour\ pass\ benefit|complimentary\ parkour\ pass\ benefits|parkour\ pass\ benefit\ for\ vendors|parkour\ pass\ benefits\ for\ vendors|parkour\ pass\ benefit\ onsite|parkour\ pass\ benefits\ onsite|parkour\ pass\ benefit\ on\-site|parkour\ pass\ benefit\ for\ seasonal\ staff|parkour\ pass\ benefits\ for\ seasonal\ staff|parkour\ pass\ benefit\ for\ temporary\ staff|parkour\ pass\ benefits\ for\ temporary\ staff|parkour\ pass\ benefit\ for\ contract\ staff|parkour\ pass\ benefits\ for\ contract\ staff|parkour\ pass\ benefits\ for\ on\-site\ staff|parkour\ pass\ benefits\ for\ on\-site\ employees|parkour\ pass\ benefits\ for\ hybrid\ staff|parkour\ pass\ benefits\ for\ hybrid\ employees|parkour\ pass\ benefit\ for\ hybrid\ team|parkour\ pass\ benefits\ for\ hybrid\ team|parkour\ pass\ benefits\ for\ remote\ workers|parkour\ pass\ benefit\ for\ on\-site\ team|parkour\ pass\ benefits\ for\ on\-site\ team|parkour\ pass\ benefit\ for\ on\-site\ workers|parkour\ pass\ benefits\ for\ on\-site\ workers|parkour\ pass\ benefit\ included\ for\ everyone|parkour\ pass\ benefits\ included\ for\ everyone|parkour\ pass\ benefit\ \(free\)|parkour\ pass\ benefits\ \(free\)|parkour\ pass\ benefit\ for\ seasonal\ employees|parkour\ pass\ benefit\ for\ temporary\ employees|seasonal\ parkour\ pass\ benefit|temporary\ parkour\ pass\ benefit|parkour\ pass\ benefit\ for\ seasonal\ workers|parkour\ pass\ benefits\ for\ seasonal\ workers|parkour\ pass\ benefit\ for\ contract\ workers|parkour\ pass\ benefits\ for\ contract\ workers|parkour\ pass\ benefit\ for\ hybrid\ workers|parkour\ pass\ benefits\ for\ hybrid\ workers|parkour\ pass\ benefit\ options|parkour\ pass\ benefits\ options|parkour\ pass\ benefit\ option|parkour\ pass\ benefit\ for\ volunteers|parkour\ pass\ benefits\ for\ volunteers|parkour\ pass\ benefits\?|parkour\ pass\ benefits:|parkour\ pass\ benefits\.|parkour\ pass\ benefits!|parkour\ pass\ benefits\)|parkour\ pass\ benefit\ included\ for\ all|employees\ parkour\ pass\ benefit|employees\ parkour\ pass\ benefits|a\ parkour\ pass\ benefit\ for\ employees|a\ parkour\ pass\ benefit\ for\ staff|the\ parkour\ pass\ benefit\ for\ employees|the\ parkour\ pass\ benefit\ for\ staff|parkour\ pass\ benefit\ for\ the\ whole\ team|parkour\ pass\ benefits\ for\ the\ whole\ team|parkour\ pass\ benefit\ for\ everybody|parkour\ pass\ benefits\ for\ everybody|paid\ parkour\ pass\ benefit|paid\ parkour\ pass\ benefits|parkour\ pass\ benefit\ reimbursement|parkour\ pass\ benefits\ reimbursement|parkour\ pass\ benefit\ for\ new\ staff|parkour\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ parkour\ pass\ benefit|includes\ generous\ parkour\ pass\ benefit|parkour\ pass\ benefit\ for\ new\ employees|parkour\ pass\ benefits\ for\ new\ employees|parkour\ pass\ benefit\ for\ all|parkour\ pass\ benefits\ for\ all|parkour\ pass\ benefit\ for\ the\ staff|parkour\ pass\ benefits\ for\ the\ staff|parkour\ pass\ benefit\ for\ the\ employees|parkour\ pass\ benefits\ for\ the\ employees|parkour\ pass\ benefit\ for\ people|parkour\ pass\ benefits\ for\ people|parkour\ pass\ benefit\ for\ the\ office|parkour\ pass\ benefits\ for\ the\ office|offers\ parkour\ pass\ benefit|offers\ parkour\ pass\ benefits|parkour\ pass\ benefit\ at\ no\ cost|parkour\ pass\ benefits\ at\ no\ cost|parkour\ pass\ benefit\ annually|parkour\ pass\ benefits\ annually|parkour\ pass\ benefit\ yearly|parkour\ pass\ benefits\ yearly|parkour\ pass\ benefit\ for\ staff\ members|parkour\ pass\ benefits\ for\ staff\ members|parkour\ pass\ benefit\ of\ \$75|parkour\ pass\ benefit\ of\ \$150|parkour\ pass\ benefit\ of\ \$1000|yearly\ parkour\ pass\ benefit|yearly\ parkour\ pass\ benefits|we\ offer\ a\ parkour\ pass\ benefit|we\ offer\ parkour\ pass\ benefit|parkour\ pass\ benefit\ applies|parkour\ pass\ benefits\ apply|parkour\ pass\ benefit\ eligibility|parkour\ pass\ benefits\ eligibility|parkour\ pass\ benefit\ for\ freelancers|parkour\ pass\ benefits\ for\ freelancers|parkour\ pass\ benefit\ for\ gig\ workers|parkour\ pass\ benefit\ for\ shift\ workers|parkour\ pass\ benefit\ for\ night\ staff|parkour\ pass\ benefit\ for\ weekend\ staff|parkour\ pass\ benefit\ for\ hourly\ staff|parkour\ pass\ benefit\ for\ managers|parkour\ pass\ benefit\ for\ directors|parkour\ pass\ benefit\ for\ drivers|parkour\ pass\ benefit\ for\ nurses|parkour\ pass\ benefit\ for\ trainees|parkour\ pass\ benefit\ for\ part\-time\ workers|parkour\ pass\ benefits\ for\ part\-time\ workers|parkour\ pass\ benefit\ for\ full\-time\ workers|parkour\ pass\ benefits\ for\ full\-time\ workers|parkour\ pass\ benefit\ for\ our\ contractors|parkour\ pass\ benefits\ for\ our\ contractors|parkour\ pass\ benefit\ of\ \$250|parkour\ pass\ benefit\ of\ \$300|parkour\ pass\ benefit\ worth\ \$100|parkour\ pass\ benefit\ worth\ \$500|parkour\ pass\ benefit\ up\ to\ \$100|parkour\ pass\ benefits\ up\ to\ \$100|parkour\ pass\ benefit\ \(monthly\)|parkour\ pass\ benefits\ \(monthly\)|parkour\ pass\ benefit\ \(remote\)|parkour\ pass\ benefit\ \(for\ employees\)|parkour\ pass\ benefit\ subsidy|parkour\ pass\ benefit\ discount|parkour\ pass\ benefit\ voucher|subsidized\ parkour\ pass\ benefit|subsidized\ parkour\ pass\ benefits|company\ parkour\ pass\ benefit|company\ parkour\ pass\ benefits|parkour\ pass\ benefit\ –\ program|parkour\ pass\ benefit\ –\ included|parkour\ pass\ benefit!!|parkour\ pass\ benefits!!|parkour\ pass\ benefit!\?|parkour\ pass\ benefit\ for\ students|parkour\ pass\ benefits\ for\ students|parkour\ pass\ benefit\ for\ learners|parkour\ pass\ benefits\ for\ learners|parkour\ pass\ benefit\ for\ pupils|parkour\ pass\ benefit\ for\ teachers|parkour\ pass\ benefit\ for\ parents|parkour\ pass\ benefit\ for\ graduates|parkour\ pass\ benefit\ for\ alumni|parkour\ pass\ benefit\ for\ a\ student|student\ parkour\ pass\ benefit|student\ parkour\ pass\ benefits|parkour\ pass\ benefit\ credit|parkour\ pass\ benefits\ credit|parkour\ pass\ benefit\ credits|parkour\ pass\ benefit\ worth\ \$250|parkour\ pass\ benefits\ worth\ \$250|parkour\ pass\ benefit\ worth\ \$50|parkour\ pass\ benefit\ worth\ \$200|parkour\ pass\ benefit\ worth\ \$75|parkour\ pass\ benefit\ worth\ \$150|parkour\ pass\ benefit\ of\ \$500|parkour\ pass\ benefits\ of\ \$500|parkour\ pass\ benefit\ up\ to\ \$250|parkour\ pass\ benefits\ up\ to\ \$250|parkour\ pass\ benefit\ allowance|parkour\ pass\ benefits\ allowance|parkour\ pass\ benefit\ cashback|parkour\ pass\ benefit\ rebate|parkour\ pass\ benefit\ refund|parkour\ pass\ benefit\-programs|parkour\ pass\ benefits\-programs|parkour\ pass\ benefit\-plans|parkour\ pass\ benefit\-packages|parkour\ pass\ benefit–program|parkour\ pass\ benefit–programs|parkour\ pass\ benefit–plan|parkour\ pass\ benefit–plans|parkour\ pass\ benefit–package|parkour\ pass\ benefit–packages|parkour\ pass\ benefits–program|parkour\ pass\ benefits–programs|parkour\ pass\ benefit—program|parkour\ pass\ benefit—programs|parkour\ pass\ benefit—plan|parkour\ pass\ benefit—package|parkour\ pass\ benefit\ \(staff\)|parkour\ pass\ benefits\ \(staff\)|parkour\ pass\ benefit\ \(employees\)|parkour\ pass\ benefit\ \(team\)|parkour\ pass\ benefit\ \(all\ staff\)|parkour\ pass\ benefit\ \(everyone\)|parkour\ pass\ benefit\ \(for\ staff\)|no\ parkour\ pass\ benefit|no\ parkour\ pass\ benefits|parkour\ pass\ benefit\ policy|parkour\ pass\ benefits\ policy|parkour\ pass\ benefit\ policies|parkour\ pass\ benefits–plan|parkour\ pass\ benefits–plans|parkour\ pass\ benefits–package|parkour\ pass\ benefits–packages|parkour\ pass\ benefits—program|parkour\ pass\ benefits—programs|parkour\ pass\ benefits—plan|parkour\ pass\ benefits—plans|parkour\ pass\ benefits—package|parkour\ pass\ benefits—packages|parkour\ pass\ benefit—plans|parkour\ pass\ benefit—packages|parkour\ pass\ benefit\-perk|parkour\ pass\ benefit\-perks|parkour\ pass\ benefits\-perk|parkour\ pass\ benefit\-scheme|parkour\ pass\ benefit\-schemes|parkour\ pass\ benefit\-option|parkour\ pass\ benefit\-options|parkour\ pass\ benefit\-policy|parkour\ pass\ benefit\-policies|parkour\ pass\ benefit\-entitlement|parkour\ pass\ benefit\-reimbursement|parkour\ pass\ benefit\-stipend|parkour\ pass\ benefit\-allowance|a\ parkour\ pass\ benefit\ plan|a\ parkour\ pass\ benefit\ plans|a\ parkour\ pass\ benefit\ package|a\ parkour\ pass\ benefit\ packages|a\ parkour\ pass\ benefits\ plan|a\ parkour\ pass\ benefits\ package|a\ parkour\ pass\ benefit\ perk|a\ parkour\ pass\ benefit\ scheme|a\ parkour\ pass\ benefit\ policy|the\ parkour\ pass\ benefit\ plan|the\ parkour\ pass\ benefit\ package|the\ parkour\ pass\ benefits\ plan|the\ parkour\ pass\ benefits\ package|the\ parkour\ pass\ benefit\ perk|the\ parkour\ pass\ benefit\ scheme|parkour\ pass\ benefit\ today|parkour\ pass\ benefits\ today|parkour\ pass\ benefit\ now|parkour\ pass\ benefits\ now|parkour\ pass\ benefit\ plan\ today|parkour\ pass\ benefit\ program\ today|parkour\ pass\ benefit\ of\ \$400|parkour\ pass\ benefits\ of\ \$400|parkour\ pass\ benefit\ worth\ \$400|parkour\ pass\ benefits\ worth\ \$400|parkour\ pass\ benefit\ up\ to\ \$400|parkour\ pass\ benefits\ up\ to\ \$400|parkour\ pass\ benefit\ of\ \$600|parkour\ pass\ benefits\ of\ \$600|parkour\ pass\ benefit\ worth\ \$600|parkour\ pass\ benefits\ worth\ \$600|parkour\ pass\ benefit\ up\ to\ \$600|parkour\ pass\ benefits\ up\ to\ \$600|parkour\ pass\ benefit\ of\ \$800|parkour\ pass\ benefits\ of\ \$800|parkour\ pass\ benefit\ worth\ \$800|parkour\ pass\ benefits\ worth\ \$800|parkour\ pass\ benefit\ up\ to\ \$800|parkour\ pass\ benefits\ up\ to\ \$800|parkour\ pass\ benefit\ for\ dads|parkour\ pass\ benefits\ for\ dads|parkour\ pass\ benefit\ for\ fathers|parkour\ pass\ benefits\ for\ fathers|parkour\ pass\ benefits\ for\ parents|parkour\ pass\ benefit\ for\ crew|parkour\ pass\ benefits\ for\ crew|parkour\ pass\ benefit\ for\ aides|parkour\ pass\ benefits\ for\ aides|parkour\ pass\ benefit\ for\ temps|parkour\ pass\ benefits\ for\ temps|parkour\ pass\ benefit\ for\ helpers|parkour\ pass\ benefits\ for\ helpers|parkour\ pass\ benefit\ for\ apprentices|parkour\ pass\ benefits\ for\ apprentices|parkour\ pass\ benefit\ for\ applicants|parkour\ pass\ benefits\ for\ applicants|parkour\ pass\ benefit\ for\ candidates|parkour\ pass\ benefits\ for\ candidates|parkour\ pass\ benefit\ for\ executives|parkour\ pass\ benefits\ for\ executives|parkour\ pass\ benefit\ bonus|parkour\ pass\ benefits\ bonus|parkour\ pass\ benefit\ grant|parkour\ pass\ benefits\ grant|parkour\ pass\ benefit\ points|parkour\ pass\ benefits\ points|parkour\ pass\ benefit\ reward|parkour\ pass\ benefits\ reward|parkour\ pass\ benefit\ coverage|parkour\ pass\ benefits\ coverage|parkour\ pass\ benefit\ fund|parkour\ pass\ benefits\ fund|parkour\ pass\ benefit\ support|parkour\ pass\ benefits\ support|additional\ parkour\ pass\ benefit|additional\ parkour\ pass\ benefits|extra\ parkour\ pass\ benefit|extra\ parkour\ pass\ benefits|parkour\ pass\ benefit\ \$400|parkour\ pass\ benefits\ \$400|parkour\ pass\ benefit\ \$600|parkour\ pass\ benefits\ \$600|parkour\ pass\ benefit\ \$800|parkour\ pass\ benefits\ \$800|parkour\ pass\ benefit\ \$900|parkour\ pass\ benefits\ \$900|parkour\ pass\ benefit\ of\ \$900|parkour\ pass\ benefits\ of\ \$900|parkour\ pass\ benefit\ worth\ \$900|parkour\ pass\ benefits\ worth\ \$900|parkour\ pass\ benefit\ up\ to\ \$900|parkour\ pass\ benefits\ up\ to\ \$900|parkour\ pass\ benefit\ for\ moms|parkour\ pass\ benefits\ for\ moms|parkour\ pass\ benefit\ for\ mothers|parkour\ pass\ benefits\ for\ mothers|parkour\ pass\ benefit\ for\ kids|parkour\ pass\ benefits\ for\ kids|parkour\ pass\ benefit\ for\ children|parkour\ pass\ benefits\ for\ children|parkour\ pass\ benefit\ for\ seniors|parkour\ pass\ benefits\ for\ seniors|parkour\ pass\ benefit\ for\ retirees|parkour\ pass\ benefits\ for\ retirees|parkour\ pass\ benefit\ for\ veterans|parkour\ pass\ benefits\ for\ veterans|parkour\ pass\ benefit\ for\ spouses|parkour\ pass\ benefits\ for\ spouses|parkour\ pass\ benefit\ for\ partners|parkour\ pass\ benefits\ for\ partners|parkour\ pass\ benefit\ for\ families|parkour\ pass\ benefits\ for\ families|parkour\ pass\ benefit\ for\ dependents|parkour\ pass\ benefits\ for\ dependents|parkour\ pass\ benefit\ card|parkour\ pass\ benefits\ card|parkour\ pass\ benefit\ pass|parkour\ pass\ benefits\ pass|parkour\ pass\ benefit\ access|parkour\ pass\ benefits\ access|parkour\ pass\ benefit\ entry|parkour\ pass\ benefits\ entry|parkour\ pass\ benefit\ \$1000|parkour\ pass\ benefits\ \$1000|parkour\ pass\ benefit\ worth\ \$1000|parkour\ pass\ benefits\ worth\ \$1000|parkour\ pass\ benefit\ up\ to\ \$1000|parkour\ pass\ benefits\ up\ to\ \$1000|parkour\ pass\ benefit\ \$125|parkour\ pass\ benefits\ \$125|parkour\ pass\ benefit\ \$175|parkour\ pass\ benefits\ \$175|parkour\ pass\ benefit\ for\ grandparents|parkour\ pass\ benefits\ for\ grandparents|parkour\ pass\ benefit\ for\ toddlers|parkour\ pass\ benefits\ for\ toddlers|parkour\ pass\ benefit\ for\ infants|parkour\ pass\ benefits\ for\ infants|parkour\ pass\ benefit\ for\ babies|parkour\ pass\ benefits\ for\ babies|parkour\ pass\ benefit\ for\ teens|parkour\ pass\ benefits\ for\ teens|parkour\ pass\ benefit\ for\ teenagers|parkour\ pass\ benefits\ for\ teenagers|parkour\ pass\ benefit\ for\ adults|parkour\ pass\ benefits\ for\ adults|parkour\ pass\ benefit\ for\ women|parkour\ pass\ benefits\ for\ women|parkour\ pass\ benefit\ for\ men|parkour\ pass\ benefits\ for\ men|parkour\ pass\ benefit\ for\ girls|parkour\ pass\ benefits\ for\ girls|parkour\ pass\ benefit\ for\ boys|parkour\ pass\ benefits\ for\ boys|parkour\ pass\ benefit\ ticket|parkour\ pass\ benefits\ ticket|parkour\ pass\ benefits\ voucher|parkour\ pass\ benefit\ membership|parkour\ pass\ benefits\ membership|parkour\ pass\ benefit\ subscription|parkour\ pass\ benefits\ subscription|parkour\ pass\ benefit\ \$1500|parkour\ pass\ benefits\ \$1500|parkour\ pass\ benefit\ worth\ \$1500|parkour\ pass\ benefits\ worth\ \$1500|parkour\ pass\ benefit\ up\ to\ \$1500|parkour\ pass\ benefits\ up\ to\ \$1500|parkour\ pass\ benefit\ \$225|parkour\ pass\ benefits\ \$225|parkour\ pass\ benefit\ \$275|parkour\ pass\ benefits\ \$275|parkour\ pass\ benefit\ is\ included|parkour\ pass\ benefits\ are\ included|parkour\ pass\ benefit\ is\ provided|parkour\ pass\ benefits\ are\ provided|parkour\ pass\ benefit\ \-\ included|parkour\ pass\ benefits\ \-\ included|parkour\ pass\ benefit\ \-\ provided|parkour\ pass\ benefits\ \-\ provided|a\ monthly\ parkour\ pass\ benefit|a\ monthly\ parkour\ pass\ benefits|the\ monthly\ parkour\ pass\ benefit|parkour\ pass\ benefit\ per\ month|parkour\ pass\ benefits\ per\ month|parkour\ pass\ benefit\ per\ year|parkour\ pass\ benefits\ per\ year|parkour\ pass\ benefit\ \(worth\ \$100\)|parkour\ pass\ benefits\ \(worth\ \$100\)|parkour\ pass\ benefit\ \&\ more|parkour\ pass\ benefits\ \&\ more|parkour\ pass\ benefit\ from\ day\ one|parkour\ pass\ benefits\ from\ day\ one|parkour\ pass\ benefit\ for\ every\ employee|parkour\ pass\ benefits\ for\ every\ employee|parkour\ pass\ benefit\ for\ each\ employee|parkour\ pass\ benefits\ for\ each\ employee|parkour\ pass\ benefit\ for\ every\ worker|parkour\ pass\ benefits\ for\ every\ worker|parkour\ pass\ benefit\ for\ each\ worker|parkour\ pass\ benefits\ for\ each\ worker|parkour\ pass\ benefit\ for\ employee|parkour\ pass\ benefits\ for\ employee|parkour\ pass\ benefit\ for\ worker|parkour\ pass\ benefits\ for\ worker|parkour\ pass\ benefit\ for\ all\ the\ staff|parkour\ pass\ benefits\ for\ all\ the\ staff|parkour\ pass\ benefit\ for\ all\ the\ employees|parkour\ pass\ benefits\ for\ all\ the\ employees|parkour\ pass\ benefit\ perks|parkour\ pass\ benefits\ perks|parkour\ pass\ benefit\ weekly|parkour\ pass\ benefits\ weekly|parkour\ pass\ benefit\ \$700|parkour\ pass\ benefits\ \$700|parkour\ pass\ benefit\ \$500|parkour\ pass\ benefits\ \$500|parkour\ pass\ benefit\ worth\ \$950|parkour\ pass\ benefits\ worth\ \$950|parkour\ pass\ benefit\ worth\ \$700|parkour\ pass\ benefits\ worth\ \$700|parkour\ pass\ benefit\ up\ to\ \$700|parkour\ pass\ benefits\ up\ to\ \$700|parkour\ pass\ benefit\ for\ sons|parkour\ pass\ benefits\ for\ sons|parkour\ pass\ benefit\ for\ daughters|parkour\ pass\ benefits\ for\ daughters|parkour\ pass\ benefit\ for\ siblings|parkour\ pass\ benefits\ for\ siblings|parkour\ pass\ benefit\ for\ brothers|parkour\ pass\ benefits\ for\ brothers|parkour\ pass\ benefit\ for\ sisters|parkour\ pass\ benefits\ for\ sisters|parkour\ pass\ benefit\ for\ husbands|parkour\ pass\ benefits\ for\ husbands|parkour\ pass\ benefit\ for\ wives|parkour\ pass\ benefits\ for\ wives|parkour\ pass\ benefit\ for\ grandchildren|parkour\ pass\ benefits\ for\ grandchildren|parkour\ pass\ benefit\ for\ nieces|parkour\ pass\ benefits\ for\ nieces|parkour\ pass\ benefit\ for\ nephews|parkour\ pass\ benefits\ for\ nephews|parkour\ pass\ benefit\ for\ uncles|parkour\ pass\ benefits\ for\ uncles|parkour\ pass\ benefit\ for\ aunts|parkour\ pass\ benefits\ for\ aunts|parkour\ pass\ benefit\ for\ cousins|parkour\ pass\ benefits\ for\ cousins|parkour\ pass\ benefit\ wallet|parkour\ pass\ benefits\ wallet|parkour\ pass\ benefit\ gift|parkour\ pass\ benefits\ gift|parkour\ pass\ benefit\ coupon|parkour\ pass\ benefits\ coupon|parkour\ pass\ benefit\ deal|parkour\ pass\ benefits\ deal|parkour\ pass\ benefit\ credit\ card|parkour\ pass\ benefits\ credit\ card|parkour\ pass\ benefit\ gift\ card|parkour\ pass\ benefits\ gift\ card|parkour\ pass\ benefit\ \$2000|parkour\ pass\ benefits\ \$2000|parkour\ pass\ benefit\ worth\ \$2000|parkour\ pass\ benefits\ worth\ \$2000|parkour\ pass\ benefit\ up\ to\ \$2000|parkour\ pass\ benefits\ up\ to\ \$2000|parkour\ pass\ benefit\ \$325|parkour\ pass\ benefits\ \$325|parkour\ pass\ benefit\ \$375|parkour\ pass\ benefits\ \$375|parkour\ pass\ benefit…|parkour\ pass\ benefits…|parkour\ pass\ benefit\ …|parkour\ pass\ benefits\ …|parkour\ pass\ benefit\-|parkour\ pass\ benefits\-|parkour\ pass\ benefit\ \-|parkour\ pass\ benefits\ \-|parkour\ pass\ benefit–|parkour\ pass\ benefits–|parkour\ pass\ benefit—|parkour\ pass\ benefits—|parkour\ pass\ benefit\ wallet\ for\ employees|parkour\ pass\ benefits\ wallet\ for\ employees|parkour\ pass\ benefit\ wallet\ for\ staff|parkour\ pass\ benefits\ wallet\ for\ staff|parkour\ pass\ benefit\ for\ in\-laws|parkour\ pass\ benefits\ for\ in\-laws|parkour\ pass\ benefit\ for\ stepchildren|parkour\ pass\ benefits\ for\ stepchildren|parkour\ pass\ benefit\ for\ stepkids|parkour\ pass\ benefits\ for\ stepkids|parkour\ pass\ benefit\ for\ foster\ children|parkour\ pass\ benefits\ for\ foster\ children|parkour\ pass\ benefit\ for\ adopted\ children|parkour\ pass\ benefits\ for\ adopted\ children|parkour\ pass\ benefit\ for\ godchildren|parkour\ pass\ benefits\ for\ godchildren|parkour\ pass\ benefit\ for\ grandsons|parkour\ pass\ benefits\ for\ grandsons|parkour\ pass\ benefit\ for\ granddaughters|parkour\ pass\ benefits\ for\ granddaughters|parkour\ pass\ benefit\ for\ great\-grandchildren|parkour\ pass\ benefits\ for\ great\-grandchildren|parkour\ pass\ benefit\ for\ parents\-in\-law|parkour\ pass\ benefits\ for\ parents\-in\-law|parkour\ pass\ benefit\ for\ mothers\-in\-law|parkour\ pass\ benefits\ for\ mothers\-in\-law|parkour\ pass\ benefit\ for\ fathers\-in\-law|parkour\ pass\ benefits\ for\ fathers\-in\-law|parkour\ pass\ benefit\ for\ sisters\-in\-law|parkour\ pass\ benefits\ for\ sisters\-in\-law|parkour\ pass\ benefit\ for\ brothers\-in\-law|parkour\ pass\ benefits\ for\ brothers\-in\-law|parkour\ pass\ benefit\ check|parkour\ pass\ benefits\ check|parkour\ pass\ benefit\ payout|parkour\ pass\ benefits\ payout|parkour\ pass\ benefit\ app|parkour\ pass\ benefits\ app|parkour\ pass\ benefit\ portal|parkour\ pass\ benefits\ portal|parkour\ pass\ benefit\ account|parkour\ pass\ benefits\ account|parkour\ pass\ benefit\ balance|parkour\ pass\ benefits\ balance|parkour\ pass\ benefit\ \$2500|parkour\ pass\ benefits\ \$2500|parkour\ pass\ benefit\ worth\ \$2500|parkour\ pass\ benefits\ worth\ \$2500|parkour\ pass\ benefit\ up\ to\ \$2500|parkour\ pass\ benefits\ up\ to\ \$2500|parkour\ pass\ benefit\ \$100|parkour\ pass\ benefits\ \$100|parkour\ pass\ benefit\ \$425|parkour\ pass\ benefits\ \$425|parkour\ pass\ benefit\ \$475|parkour\ pass\ benefits\ \$475|parkour\ pass\ benefit\ each\ month|parkour\ pass\ benefits\ each\ month|parkour\ pass\ benefit\ every\ month|parkour\ pass\ benefits\ every\ month|parkour\ pass\ benefit\ each\ year|parkour\ pass\ benefits\ each\ year|parkour\ pass\ benefit\ every\ year|parkour\ pass\ benefits\ every\ year|parkour\ pass\ benefit\ each\ week|parkour\ pass\ benefits\ each\ week|parkour\ pass\ benefit\ every\ week|parkour\ pass\ benefits\ every\ week|parkour\ pass\ benefit\ each\ day|parkour\ pass\ benefits\ each\ day|parkour\ pass\ benefit\ every\ day|parkour\ pass\ benefits\ every\ day|parkour\ pass\ benefit\ per\ week|parkour\ pass\ benefits\ per\ week|parkour\ pass\ benefit\ per\ day|parkour\ pass\ benefits\ per\ day|parkour\ pass\ benefit;|parkour\ pass\ benefits;|parkour\ pass\ benefit,|parkour\ pass\ benefits,|parkour\ pass\ benefit\ check\ for\ employees|parkour\ pass\ benefits\ check\ for\ employees|parkour\ pass\ benefit\ account\ for\ staff|parkour\ pass\ benefits\ account\ for\ staff|free\ parkour\ pass\ benefits\ for\ all\ staff|free\ parkour\ pass\ benefit\ for\ all\ employees|free\ parkour\ pass\ benefits\ for\ all\ employees|free\ parkour\ pass\ benefits\ for\ team|free\ parkour\ pass\ benefit\ for\ volunteers|free\ parkour\ pass\ benefits\ for\ volunteers|free\ parkour\ pass\ benefit\ for\ workers|free\ parkour\ pass\ benefits\ for\ workers|free\ parkour\ pass\ benefit\ for\ everyone|free\ parkour\ pass\ benefits\ for\ everyone|free\ parkour\ pass\ benefit\ for\ team\ members|free\ parkour\ pass\ benefits\ for\ team\ members|free\ parkour\ pass\ benefit\ for\ colleagues|free\ parkour\ pass\ benefits\ for\ colleagues|includes\ parkour\ pass\ benefit\ for\ staff|includes\ parkour\ pass\ benefits\ for\ staff|includes\ parkour\ pass\ benefit\ for\ employees|includes\ parkour\ pass\ benefits\ for\ employees|includes\ parkour\ pass\ benefit\ for\ all\ staff|includes\ parkour\ pass\ benefits\ for\ all\ staff|includes\ parkour\ pass\ benefit\ for\ all\ employees|includes\ parkour\ pass\ benefits\ for\ all\ employees|includes\ parkour\ pass\ benefit\ for\ team|includes\ parkour\ pass\ benefits\ for\ team|includes\ parkour\ pass\ benefit\ for\ volunteers|includes\ parkour\ pass\ benefits\ for\ volunteers|includes\ parkour\ pass\ benefit\ for\ workers|includes\ parkour\ pass\ benefits\ for\ workers|includes\ parkour\ pass\ benefit\ for\ everyone|includes\ parkour\ pass\ benefits\ for\ everyone|includes\ parkour\ pass\ benefit\ for\ team\ members|includes\ parkour\ pass\ benefits\ for\ team\ members|includes\ parkour\ pass\ benefit\ for\ colleagues|includes\ parkour\ pass\ benefits\ for\ colleagues|with\ parkour\ pass\ benefit\ for\ staff|with\ parkour\ pass\ benefits\ for\ staff|with\ parkour\ pass\ benefit\ for\ employees|with\ parkour\ pass\ benefits\ for\ employees|with\ parkour\ pass\ benefit\ for\ all\ staff|with\ parkour\ pass\ benefits\ for\ all\ staff|with\ parkour\ pass\ benefit\ for\ all\ employees|with\ parkour\ pass\ benefits\ for\ all\ employees|with\ parkour\ pass\ benefit\ for\ team|with\ parkour\ pass\ benefits\ for\ team|with\ parkour\ pass\ benefit\ for\ volunteers|with\ parkour\ pass\ benefits\ for\ volunteers|with\ parkour\ pass\ benefit\ for\ workers|with\ parkour\ pass\ benefits\ for\ workers|with\ parkour\ pass\ benefit\ for\ everyone|with\ parkour\ pass\ benefits\ for\ everyone|with\ parkour\ pass\ benefit\ for\ team\ members|with\ parkour\ pass\ benefits\ for\ team\ members|with\ parkour\ pass\ benefit\ for\ colleagues|with\ parkour\ pass\ benefits\ for\ colleagues|our\ parkour\ pass\ benefits\ for\ employees|our\ parkour\ pass\ benefit\ for\ all\ staff|our\ parkour\ pass\ benefits\ for\ all\ staff|our\ parkour\ pass\ benefit\ for\ all\ employees|our\ parkour\ pass\ benefits\ for\ all\ employees|our\ parkour\ pass\ benefits\ for\ team|our\ parkour\ pass\ benefit\ for\ volunteers|our\ parkour\ pass\ benefits\ for\ volunteers|our\ parkour\ pass\ benefit\ for\ workers|our\ parkour\ pass\ benefits\ for\ workers|our\ parkour\ pass\ benefit\ for\ everyone|our\ parkour\ pass\ benefits\ for\ everyone|our\ parkour\ pass\ benefit\ for\ team\ members|our\ parkour\ pass\ benefits\ for\ team\ members|our\ parkour\ pass\ benefit\ for\ colleagues|our\ parkour\ pass\ benefits\ for\ colleagues|your\ parkour\ pass\ benefits\ for\ staff|your\ parkour\ pass\ benefit\ for\ employees|your\ parkour\ pass\ benefits\ for\ employees|your\ parkour\ pass\ benefit\ for\ all\ staff|your\ parkour\ pass\ benefits\ for\ all\ staff|your\ parkour\ pass\ benefit\ for\ all\ employees|your\ parkour\ pass\ benefits\ for\ all\ employees|your\ parkour\ pass\ benefit\ for\ team|your\ parkour\ pass\ benefits\ for\ team|your\ parkour\ pass\ benefit\ for\ volunteers|your\ parkour\ pass\ benefits\ for\ volunteers|your\ parkour\ pass\ benefit\ for\ workers|your\ parkour\ pass\ benefits\ for\ workers|your\ parkour\ pass\ benefit\ for\ everyone|your\ parkour\ pass\ benefits\ for\ everyone|your\ parkour\ pass\ benefit\ for\ team\ members|your\ parkour\ pass\ benefits\ for\ team\ members|your\ parkour\ pass\ benefit\ for\ colleagues|your\ parkour\ pass\ benefits\ for\ colleagues|parkour\ pass\ benefit\ for\ widows|parkour\ pass\ benefits\ for\ widows|parkour\ pass\ benefit\ for\ widowers|parkour\ pass\ benefits\ for\ widowers|parkour\ pass\ benefit\ for\ orphans|parkour\ pass\ benefits\ for\ orphans|parkour\ pass\ benefit\ for\ foster\ parents|parkour\ pass\ benefits\ for\ foster\ parents|parkour\ pass\ benefit\ for\ single\ parents|parkour\ pass\ benefits\ for\ single\ parents|parkour\ pass\ benefit\ for\ new\ parents|parkour\ pass\ benefits\ for\ new\ parents|parkour\ pass\ benefit\ for\ expecting\ mothers|parkour\ pass\ benefits\ for\ expecting\ mothers|parkour\ pass\ benefit\ for\ pregnant\ women|parkour\ pass\ benefits\ for\ pregnant\ women|parkour\ pass\ benefit\ helpline|parkour\ pass\ benefits\ helpline|parkour\ pass\ benefit\ hotline|parkour\ pass\ benefits\ hotline|parkour\ pass\ benefit\ center|parkour\ pass\ benefits\ center|parkour\ pass\ benefit\ centre|parkour\ pass\ benefits\ centre|parkour\ pass\ benefit\ office|parkour\ pass\ benefits\ office|parkour\ pass\ benefit\ desk|parkour\ pass\ benefits\ desk|parkour\ pass\ benefit\ line|parkour\ pass\ benefits\ line|parkour\ pass\ benefit\ \$3000|parkour\ pass\ benefits\ \$3000|parkour\ pass\ benefit\ worth\ \$3000|parkour\ pass\ benefits\ worth\ \$3000|parkour\ pass\ benefit\ up\ to\ \$3000|parkour\ pass\ benefits\ up\ to\ \$3000|parkour\ pass\ benefit\ \$525|parkour\ pass\ benefits\ \$525|parkour\ pass\ benefit\ \$575|parkour\ pass\ benefits\ \$575|parkour\ pass\ benefit\ twice\ a\ month|parkour\ pass\ benefits\ twice\ a\ month|parkour\ pass\ benefit\ twice\ a\ year|parkour\ pass\ benefits\ twice\ a\ year|parkour\ pass\ benefit\ once\ a\ month|parkour\ pass\ benefits\ once\ a\ month|parkour\ pass\ benefit\ once\ a\ year|parkour\ pass\ benefits\ once\ a\ year|parkour\ pass\ benefit\.\.|parkour\ pass\ benefits\.\.|free\ parkour\-pass\ benefit|free\ parkour\-pass\ benefits|includes\ parkour\-pass\ benefit|includes\ parkour\-pass\ benefits|with\ parkour\-pass\ benefit|with\ parkour\-pass\ benefits|our\ parkour\-pass\ benefit|our\ parkour\-pass\ benefits|your\ parkour\-pass\ benefit|your\ parkour\-pass\ benefits|a\ parkour\-pass\ benefits|the\ parkour\-pass\ benefit|monthly\ parkour\-pass\ benefit|monthly\ parkour\-pass\ benefits|annual\ parkour\-pass\ benefit|annual\ parkour\-pass\ benefits|generous\ parkour\-pass\ benefit|generous\ parkour\-pass\ benefits|paid\ parkour\-pass\ benefit|paid\ parkour\-pass\ benefits|parkour\-pass\ benefits\ for\ employees|parkour\-pass\ benefits\ for\ all\ staff|parkour\-pass\ benefits\ for\ all\ employees|parkour\-pass\ benefits\ for\ team|parkour\-pass\ benefit\ for\ volunteers|parkour\-pass\ benefits\ for\ volunteers|parkour\-pass\ benefit\ for\ workers|parkour\-pass\ benefits\ for\ workers|parkour\-pass\ benefit\ for\ everyone|parkour\-pass\ benefits\ for\ everyone|parkour\-pass\ benefit\ for\ team\ members|parkour\-pass\ benefits\ for\ team\ members|parkour\-pass\ benefit\ for\ colleagues|parkour\-pass\ benefits\ for\ colleagues|parkour\-pass\ benefit\ for\ contractors|parkour\-pass\ benefits\ for\ contractors|parkour\-pass\ benefit\ for\ interns|parkour\-pass\ benefits\ for\ interns|parkour\-pass\ benefit\ package|parkour\-pass\ benefits\ package|parkour\-pass\ benefit\ scheme|parkour\-pass\ benefits\ scheme|parkour\-pass\ benefit\ policy|parkour\-pass\ benefits\ policy|parkour\-pass\ benefit\ perk|parkour\-pass\ benefits\ perk|parkour\-pass\ benefit\ options|parkour\-pass\ benefits\ options|parkour\ pass\ benefit\ \$3500|parkour\ pass\ benefits\ \$3500|parkour\ pass\ benefit\ worth\ \$3500|parkour\ pass\ benefits\ worth\ \$3500|parkour\ pass\ benefit\ up\ to\ \$3500|parkour\ pass\ benefits\ up\ to\ \$3500|parkour\ pass\ benefit\ \$625|parkour\ pass\ benefits\ \$625|parkour\ pass\ benefit\ \$675|parkour\ pass\ benefits\ \$675|parkour\ pass\ benefit\ for\ stepparents|parkour\ pass\ benefits\ for\ stepparents|parkour\ pass\ benefit\ for\ stepmothers|parkour\ pass\ benefits\ for\ stepmothers|parkour\ pass\ benefit\ for\ stepfathers|parkour\ pass\ benefits\ for\ stepfathers|parkour\ pass\ benefit\ for\ godparents|parkour\ pass\ benefits\ for\ godparents|parkour\ pass\ benefit\ for\ godmothers|parkour\ pass\ benefits\ for\ godmothers|parkour\ pass\ benefit\ for\ godfathers|parkour\ pass\ benefits\ for\ godfathers|parkour\ pass\ benefit\ for\ boyfriends|parkour\ pass\ benefits\ for\ boyfriends|parkour\ pass\ benefit\ for\ girlfriends|parkour\ pass\ benefits\ for\ girlfriends|parkour\ pass\ benefit\ marketplace|parkour\ pass\ benefits\ marketplace|parkour\ pass\ benefit\ store|parkour\ pass\ benefits\ store|parkour\ pass\ benefit\ shop|parkour\ pass\ benefits\ shop|parkour\ pass\ benefit\ catalog|parkour\ pass\ benefits\ catalog|parkour\ pass\ benefit\ catalogue|parkour\ pass\ benefits\ catalogue|parkour\ pass\ benefit\ directory|parkour\ pass\ benefits\ directory|parkour\ pass\ benefit\ guide|parkour\ pass\ benefits\ guide|parkour\ pass\ benefit\ handbook|parkour\ pass\ benefits\ handbook|parkour\ pass\ benefit\ every\ other\ month|parkour\ pass\ benefits\ every\ other\ month|parkour\ pass\ benefit\ every\ other\ year|parkour\ pass\ benefits\ every\ other\ year|parkour\ pass\ benefit\ every\ other\ week|parkour\ pass\ benefits\ every\ other\ week|parkour\ pass\ benefit\ twice\ weekly|parkour\ pass\ benefits\ twice\ weekly|parkour\ pass\ benefit\ twice\ monthly|parkour\ pass\ benefits\ twice\ monthly|parkour\ pass\ benefit\ twice\ yearly|parkour\ pass\ benefits\ twice\ yearly|parkour\ pass\ benefit\ once\ weekly|parkour\ pass\ benefits\ once\ weekly|parkour\ pass\ benefits\.\.\.|"parkour\ pass\ benefit"|"parkour\ pass\ benefits"|'parkour\ pass\ benefit'|'parkour\ pass\ benefits'|“parkour\ pass\ benefit”|“parkour\ pass\ benefits”|‘parkour\ pass\ benefit’|‘parkour\ pass\ benefits’|\[parkour\ pass\ benefit\]|\[parkour\ pass\ benefits\]|\{parkour\ pass\ benefit\}|\{parkour\ pass\ benefits\}|«parkour\ pass\ benefit»|«parkour\ pass\ benefits»|\(parkour\ pass\ benefit|\(parkour\ pass\ benefits|\[parkour\ pass\ benefit|\[parkour\ pass\ benefits|parkour​\ pass\ benefit|parkour​\ pass\ benefits|parkour\ pass\ bene​fit|parkour\ pass\ bene​fits|parkour‌\ pass\ benefit|parkour‌\ pass\ benefits|parkour\ pass\ bene‌fit|parkour\ pass\ bene‌fits|parkour‍\ pass\ benefit|parkour‍\ pass\ benefits|parkour\ pass\ bene‍fit|parkour\ pass\ bene‍fits|parkour­\ pass\ benefit|parkour­\ pass\ benefits|parkour\ pass\ bene­fit|parkour\ pass\ bene­fits|parkour⁠\ pass\ benefit|parkour⁠\ pass\ benefits|parkour\ pass\ bene⁠fit|parkour\ pass\ bene⁠fits|parkour﻿\ pass\ benefit|parkour﻿\ pass\ benefits|parkour\ pass\ bene﻿fit|parkour\ pass\ bene﻿fits|parkour\ pass\ benefit\ \&\ perks|parkour\ pass\ benefits\ \&\ perks|parkour\ pass\ benefit\ \+\ perks|parkour\ pass\ benefits\ \+\ perks|parkour\ pass\ benefit\ \&\ benefits|parkour\ pass\ benefits\ \&\ benefits|parkour\ pass\ benefit\ \+\ benefits|parkour\ pass\ benefits\ \+\ benefits|parkour\ pass\ benefit\ \&\ extras|parkour\ pass\ benefits\ \&\ extras|parkour\ pass\ benefit\ \+\ extras|parkour\ pass\ benefits\ \+\ extras|plus\ parkour\ pass\ benefit|plus\ parkour\ pass\ benefits|plus\ parkour\ pass\ benefit\ program|plus\ parkour\ pass\ benefits\ program|also\ parkour\ pass\ benefit|also\ parkour\ pass\ benefits|also\ parkour\ pass\ benefit\ program|also\ parkour\ pass\ benefits\ program|our\ parkour\ pass\ benefit\ scheme|our\ parkour\ pass\ benefits\ scheme|our\ parkour\ pass\ benefit\ perk|our\ parkour\ pass\ benefits\ perk|your\ parkour\ pass\ benefits\ program|your\ parkour\ pass\ benefits\ plan|your\ parkour\ pass\ benefit\ package|your\ parkour\ pass\ benefits\ package|your\ parkour\ pass\ benefit\ scheme|your\ parkour\ pass\ benefits\ scheme|your\ parkour\ pass\ benefit\ perk|your\ parkour\ pass\ benefits\ perk|the\ parkour\ pass\ benefits\ program|the\ parkour\ pass\ benefits\ scheme|the\ parkour\ pass\ benefits\ perk|a\ parkour\ pass\ benefits\ scheme|a\ parkour\ pass\ benefits\ perk|free\ parkour\ pass\ benefit\ package|free\ parkour\ pass\ benefits\ package|free\ parkour\ pass\ benefit\ scheme|free\ parkour\ pass\ benefits\ scheme|free\ parkour\ pass\ benefit\ perk|free\ parkour\ pass\ benefits\ perk|staff\ parkour\ pass\ benefits\ program|staff\ parkour\ pass\ benefit\ plan|staff\ parkour\ pass\ benefits\ plan|staff\ parkour\ pass\ benefit\ package|staff\ parkour\ pass\ benefits\ package|staff\ parkour\ pass\ benefit\ scheme|staff\ parkour\ pass\ benefits\ scheme|staff\ parkour\ pass\ benefit\ perk|staff\ parkour\ pass\ benefits\ perk|employee\ parkour\ pass\ benefits\ plan|employee\ parkour\ pass\ benefit\ package|employee\ parkour\ pass\ benefits\ package|employee\ parkour\ pass\ benefit\ scheme|employee\ parkour\ pass\ benefits\ scheme|employee\ parkour\ pass\ benefit\ perk|employee\ parkour\ pass\ benefits\ perk|monthly\ parkour\ pass\ benefit\ scheme|monthly\ parkour\ pass\ benefits\ scheme|monthly\ parkour\ pass\ benefit\ perk|monthly\ parkour\ pass\ benefits\ perk|annual\ parkour\ pass\ benefits\ program|annual\ parkour\ pass\ benefits\ plan|annual\ parkour\ pass\ benefits\ package|annual\ parkour\ pass\ benefit\ scheme|annual\ parkour\ pass\ benefits\ scheme|annual\ parkour\ pass\ benefit\ perk|annual\ parkour\ pass\ benefits\ perk|generous\ parkour\ pass\ benefits\ plan|generous\ parkour\ pass\ benefits\ package|generous\ parkour\ pass\ benefit\ scheme|generous\ parkour\ pass\ benefits\ scheme|generous\ parkour\ pass\ benefit\ perk|generous\ parkour\ pass\ benefits\ perk|paid\ parkour\ pass\ benefit\ program|paid\ parkour\ pass\ benefits\ program|paid\ parkour\ pass\ benefit\ plan|paid\ parkour\ pass\ benefits\ plan|paid\ parkour\ pass\ benefit\ package|paid\ parkour\ pass\ benefits\ package|paid\ parkour\ pass\ benefit\ scheme|paid\ parkour\ pass\ benefits\ scheme|paid\ parkour\ pass\ benefit\ perk|paid\ parkour\ pass\ benefits\ perk|includes\ parkour\ pass\ benefits\ program|includes\ parkour\ pass\ benefit\ plan|includes\ parkour\ pass\ benefits\ plan|includes\ parkour\ pass\ benefit\ package|includes\ parkour\ pass\ benefits\ package|includes\ parkour\ pass\ benefit\ scheme|includes\ parkour\ pass\ benefits\ scheme|includes\ parkour\ pass\ benefit\ perk|includes\ parkour\ pass\ benefits\ perk|with\ parkour\ pass\ benefit\ program|with\ parkour\ pass\ benefits\ program|with\ parkour\ pass\ benefit\ plan|with\ parkour\ pass\ benefits\ plan|with\ parkour\ pass\ benefit\ package|with\ parkour\ pass\ benefits\ package|with\ parkour\ pass\ benefit\ scheme|with\ parkour\ pass\ benefits\ scheme|with\ parkour\ pass\ benefit\ perk|with\ parkour\ pass\ benefits\ perk|parkour\ pass\ benefit\ for\ fiances|parkour\ pass\ benefits\ for\ fiances|parkour\ pass\ benefit\ for\ fiancees|parkour\ pass\ benefits\ for\ fiancees|parkour\ pass\ benefit\ for\ roommates|parkour\ pass\ benefits\ for\ roommates|parkour\ pass\ benefit\ for\ housemates|parkour\ pass\ benefits\ for\ housemates|parkour\ pass\ benefit\ for\ neighbors|parkour\ pass\ benefits\ for\ neighbors|parkour\ pass\ benefit\ for\ neighbours|parkour\ pass\ benefits\ for\ neighbours|parkour\ pass\ benefit\ for\ guests|parkour\ pass\ benefits\ for\ guests|parkour\ pass\ benefit\ for\ visitors|parkour\ pass\ benefits\ for\ visitors|parkour\ pass\ benefit\ lounge|parkour\ pass\ benefits\ lounge|parkour\ pass\ benefit\ room|parkour\ pass\ benefits\ room|parkour\ pass\ benefit\ space|parkour\ pass\ benefits\ space|parkour\ pass\ benefit\ area|parkour\ pass\ benefits\ area|parkour\ pass\ benefit\ zone|parkour\ pass\ benefits\ zone|parkour\ pass\ benefit\ corner|parkour\ pass\ benefits\ corner|parkour\ pass\ benefit\ hub|parkour\ pass\ benefits\ hub|parkour\ pass\ benefit\ club|parkour\ pass\ benefits\ club|parkour\ pass\ benefit\ \$4000|parkour\ pass\ benefits\ \$4000|parkour\ pass\ benefit\ worth\ \$4000|parkour\ pass\ benefits\ worth\ \$4000|parkour\ pass\ benefit\ up\ to\ \$4000|parkour\ pass\ benefits\ up\ to\ \$4000|parkour\ pass\ benefit\ \$725|parkour\ pass\ benefits\ \$725|parkour\ pass\ benefit\ \$775|parkour\ pass\ benefits\ \$775|parkour\ pass\ benefit\ every\ fortnight|parkour\ pass\ benefits\ every\ fortnight|parkour\ pass\ benefit\ fortnightly|parkour\ pass\ benefits\ fortnightly|parkour\ pass\ benefit\ biweekly|parkour\ pass\ benefits\ biweekly|parkour\ pass\ benefit\ every\ two\ weeks|parkour\ pass\ benefits\ every\ two\ weeks|parkour\ pass\ benefit\ every\ two\ months|parkour\ pass\ benefits\ every\ two\ months|parkour\ pass\ benefit\~|parkour\ pass\ benefits\~|parkour\ pass\ benefit\*|parkour\ pass\ benefits\*|parkour\ pass\ benefit\ for\ landlords|parkour\ pass\ benefits\ for\ landlords|parkour\ pass\ benefit\ for\ landladies|parkour\ pass\ benefits\ for\ landladies|parkour\ pass\ benefit\ for\ tenants|parkour\ pass\ benefits\ for\ tenants|parkour\ pass\ benefit\ for\ renters|parkour\ pass\ benefits\ for\ renters|parkour\ pass\ benefit\ for\ homeowners|parkour\ pass\ benefits\ for\ homeowners|parkour\ pass\ benefit\ for\ residents|parkour\ pass\ benefits\ for\ residents|parkour\ pass\ benefit\ for\ occupants|parkour\ pass\ benefits\ for\ occupants|parkour\ pass\ benefit\ for\ dwellers|parkour\ pass\ benefits\ for\ dwellers|parkour\ pass\ benefit\ for\ lodgers|parkour\ pass\ benefits\ for\ lodgers|parkour\ pass\ benefit\ for\ boarders|parkour\ pass\ benefits\ for\ boarders|parkour\ pass\ benefit\ arena|parkour\ pass\ benefits\ arena|parkour\ pass\ benefit\ stadium|parkour\ pass\ benefits\ stadium|parkour\ pass\ benefit\ venue|parkour\ pass\ benefits\ venue|parkour\ pass\ benefit\ campus|parkour\ pass\ benefits\ campus|parkour\ pass\ benefit\ facility|parkour\ pass\ benefits\ facility|parkour\ pass\ benefit\ complex|parkour\ pass\ benefits\ complex|parkour\ pass\ benefit\ pavilion|parkour\ pass\ benefits\ pavilion|parkour\ pass\ benefit\ terrace|parkour\ pass\ benefits\ terrace|parkour\ pass\ benefit\ balcony|parkour\ pass\ benefits\ balcony|parkour\ pass\ benefit\ deck|parkour\ pass\ benefits\ deck|parkour\ pass\ benefit\ patio|parkour\ pass\ benefits\ patio|parkour\ pass\ benefit\ \$4500|parkour\ pass\ benefits\ \$4500|parkour\ pass\ benefit\ worth\ \$4500|parkour\ pass\ benefits\ worth\ \$4500|parkour\ pass\ benefit\ up\ to\ \$4500|parkour\ pass\ benefits\ up\ to\ \$4500|parkour\ pass\ benefit\ \$825|parkour\ pass\ benefits\ \$825|parkour\ pass\ benefit\ \$875|parkour\ pass\ benefits\ \$875|parkour\ pass\ benefit\ each\ quarter|parkour\ pass\ benefits\ each\ quarter|parkour\ pass\ benefit\ per\ quarter|parkour\ pass\ benefits\ per\ quarter|parkour\ pass\ benefit\ every\ semester|parkour\ pass\ benefits\ every\ semester|parkour\ pass\ benefit\ each\ semester|parkour\ pass\ benefits\ each\ semester|parkour\ pass\ benefit\ per\ semester|parkour\ pass\ benefits\ per\ semester|parkour\ pass\ benefit\ every\ trimester|parkour\ pass\ benefits\ every\ trimester|parkour\ pass\ benefit\^|parkour\ pass\ benefits\^|parkour\ pass\ benefit\#|parkour\ pass\ benefits\#|parkour\ pass\ benefit@|parkour\ pass\ benefits@|•parkour\ pass\ benefit|•parkour\ pass\ benefits|\*\ parkour\ pass\ benefit|\*\ parkour\ pass\ benefits|>\ parkour\ pass\ benefit|>\ parkour\ pass\ benefits|—\ parkour\ pass\ benefit|—\ parkour\ pass\ benefits|–\ parkour\ pass\ benefit|–\ parkour\ pass\ benefits|enjoy\ parkour\ pass\ benefit|enjoy\ parkour\ pass\ benefits|enjoy\ parkour\ pass\ benefit\ program|enjoy\ parkour\ pass\ benefits\ program|get\ parkour\ pass\ benefit|get\ parkour\ pass\ benefits|get\ parkour\ pass\ benefit\ program|get\ parkour\ pass\ benefits\ program|receive\ parkour\ pass\ benefit|receive\ parkour\ pass\ benefits|receive\ parkour\ pass\ benefit\ program|receive\ parkour\ pass\ benefits\ program|offering\ parkour\ pass\ benefit|offering\ parkour\ pass\ benefits|offering\ parkour\ pass\ benefit\ program|offering\ parkour\ pass\ benefits\ program|providing\ parkour\ pass\ benefit|providing\ parkour\ pass\ benefits|providing\ parkour\ pass\ benefit\ program|providing\ parkour\ pass\ benefits\ program|featuring\ parkour\ pass\ benefit|featuring\ parkour\ pass\ benefits|featuring\ parkour\ pass\ benefit\ program|featuring\ parkour\ pass\ benefits\ program|parkour\ pass\ benefit\ \&\ rewards|parkour\ pass\ benefits\ \&\ rewards|parkour\ pass\ benefit\ \+\ rewards|parkour\ pass\ benefits\ \+\ rewards|parkour\ pass\ benefit\ \&\ savings|parkour\ pass\ benefits\ \&\ savings|parkour\ pass\ benefit\ \+\ savings|parkour\ pass\ benefits\ \+\ savings|parkour\ pass\ benefit\ \&\ discounts|parkour\ pass\ benefits\ \&\ discounts|parkour\ pass\ benefit\ \+\ discounts|parkour\ pass\ benefits\ \+\ discounts|‹parkour\ pass\ benefit›|‹parkour\ pass\ benefits›|„parkour\ pass\ benefit“|„parkour\ pass\ benefits“|〈parkour\ pass\ benefit〉|〈parkour\ pass\ benefits〉|​parkour\ pass\ benefit|​parkour\ pass\ benefits|parkour\ pass\ benefit​|parkour\ pass\ benefits​|⁠parkour\ pass\ benefit|⁠parkour\ pass\ benefits|parkour\ pass\ benefit⁠|parkour\ pass\ benefits⁠|﻿parkour\ pass\ benefit|﻿parkour\ pass\ benefits|parkour\ pass\ benefit﻿|parkour\ pass\ benefits﻿|great\ parkour\ pass\ benefit|great\ parkour\ pass\ benefits|great\ parkour\ pass\ benefit\ program|discounted\ parkour\ pass\ benefit|discounted\ parkour\ pass\ benefits|discounted\ parkour\ pass\ benefit\ program|employer\-paid\ parkour\ pass\ benefit|employer\-paid\ parkour\ pass\ benefits|employer\-paid\ parkour\ pass\ benefit\ program|company\-paid\ parkour\ pass\ benefit|company\-paid\ parkour\ pass\ benefits|company\-paid\ parkour\ pass\ benefit\ program|exclusive\ parkour\ pass\ benefit|exclusive\ parkour\ pass\ benefits|exclusive\ parkour\ pass\ benefit\ program|premium\ parkour\ pass\ benefit|premium\ parkour\ pass\ benefits|premium\ parkour\ pass\ benefit\ program|parkour\ pass\ benefit\ after\ probation|parkour\ pass\ benefits\ after\ probation|parkour\ pass\ benefit\ for\ part\-time\ employees|parkour\ pass\ benefits\ for\ part\-time\ employees|parkour\ pass\ benefit\ for\ full\-time\ employees|parkour\ pass\ benefits\ for\ full\-time\ employees|parkour\ pass\ benefit\?\?|parkour\ pass\ benefits\?\?|parkour\ pass\ benefits!\?|parkour\ pass\ benefit\ for\ customers|parkour\ pass\ benefits\ for\ customers|parkour\ pass\ benefit\ for\ clients|parkour\ pass\ benefits\ for\ clients|parkour\ pass\ benefits\ for\ members|parkour\ pass\ benefit\ for\ subscribers|parkour\ pass\ benefits\ for\ subscribers|parkour\ pass\ benefit\ for\ patrons|parkour\ pass\ benefits\ for\ patrons|parkour\ pass\ benefit\ for\ shoppers|parkour\ pass\ benefits\ for\ shoppers|parkour\ pass\ benefit\ for\ buyers|parkour\ pass\ benefits\ for\ buyers|parkour\ pass\ benefit\ for\ users|parkour\ pass\ benefits\ for\ users|parkour\ pass\ benefit\ studio|parkour\ pass\ benefits\ studio|parkour\ pass\ benefit\ gymnasium|parkour\ pass\ benefits\ gymnasium|parkour\ pass\ benefit\ courtyard|parkour\ pass\ benefits\ courtyard|parkour\ pass\ benefit\ garden|parkour\ pass\ benefits\ garden|parkour\ pass\ benefit\ rooftop|parkour\ pass\ benefits\ rooftop|parkour\ pass\ benefit\ clubhouse|parkour\ pass\ benefits\ clubhouse|parkour\ pass\ benefit\ lodge|parkour\ pass\ benefits\ lodge|parkour\ pass\ benefit\ resort|parkour\ pass\ benefits\ resort|parkour\ pass\ benefit\ \$5000|parkour\ pass\ benefits\ \$5000|parkour\ pass\ benefit\ worth\ \$5000|parkour\ pass\ benefits\ worth\ \$5000|parkour\ pass\ benefit\ up\ to\ \$5000|parkour\ pass\ benefits\ up\ to\ \$5000|parkour\ pass\ benefit\ \$925|parkour\ pass\ benefits\ \$925|parkour\ pass\ benefit\ \$975|parkour\ pass\ benefits\ \$975|parkour\ pass\ benefit\ per\ annum|parkour\ pass\ benefits\ per\ annum|parkour\ pass\ benefit\ each\ trimester|parkour\ pass\ benefits\ each\ trimester|parkour\ pass\ benefit\ per\ trimester|parkour\ pass\ benefits\ per\ trimester|parkour\ pass\ benefit\ every\ academic\ year|parkour\ pass\ benefits\ every\ academic\ year|parkour\ pass\ benefit\ each\ academic\ year|parkour\ pass\ benefits\ each\ academic\ year|claim\ parkour\ pass\ benefit|claim\ parkour\ pass\ benefits|redeem\ parkour\ pass\ benefit|redeem\ parkour\ pass\ benefits|unlock\ parkour\ pass\ benefit|unlock\ parkour\ pass\ benefits|access\ parkour\ pass\ benefit|access\ parkour\ pass\ benefits|explore\ parkour\ pass\ benefit|explore\ parkour\ pass\ benefits|discover\ parkour\ pass\ benefit|discover\ parkour\ pass\ benefits|parkour\ pass\ benefit\ \&\ bonuses|parkour\ pass\ benefits\ \&\ bonuses|parkour\ pass\ benefit\ \+\ bonuses|parkour\ pass\ benefits\ \+\ bonuses|parkour\ pass\ benefit\ \&\ offers|parkour\ pass\ benefits\ \&\ offers|parkour\ pass\ benefit\ \+\ offers|parkour\ pass\ benefits\ \+\ offers|parkour\ pass\ benefit\ \&\ deals|parkour\ pass\ benefits\ \&\ deals|parkour\ pass\ benefit\ \+\ deals|parkour\ pass\ benefits\ \+\ deals|《parkour\ pass\ benefit》|《parkour\ pass\ benefits》|「parkour\ pass\ benefit」|「parkour\ pass\ benefits」|【parkour\ pass\ benefit】|【parkour\ pass\ benefits】|parkour\ pass\ benefit%|parkour\ pass\ benefits%|amazing\ parkour\ pass\ benefit|amazing\ parkour\ pass\ benefits|amazing\ parkour\ pass\ benefit\ program|wonderful\ parkour\ pass\ benefit|wonderful\ parkour\ pass\ benefits|wonderful\ parkour\ pass\ benefit\ program|outstanding\ parkour\ pass\ benefit|outstanding\ parkour\ pass\ benefits|outstanding\ parkour\ pass\ benefit\ program|exceptional\ parkour\ pass\ benefit|exceptional\ parkour\ pass\ benefits|exceptional\ parkour\ pass\ benefit\ program|special\ parkour\ pass\ benefit|special\ parkour\ pass\ benefits|special\ parkour\ pass\ benefit\ program|unique\ parkour\ pass\ benefit|unique\ parkour\ pass\ benefits|unique\ parkour\ pass\ benefit\ program|\$200\ parkour\ pass\ benefit|\$200\ parkour\ pass\ benefits|\$500\ parkour\ pass\ benefit|\$500\ parkour\ pass\ benefits|parkour\ pass\ benefit\ on\ fridays|parkour\ pass\ benefits\ on\ fridays|parkour\ pass\ benefit\ on\ weekends|parkour\ pass\ benefits\ on\ weekends|parkour\ pass\ benefit\ every\ friday|parkour\ pass\ benefit\ each\ friday|parkour\ pass\ benefit\ for\ athletes|parkour\ pass\ benefits\ for\ athletes|parkour\ pass\ benefit\ for\ players|parkour\ pass\ benefits\ for\ players|parkour\ pass\ benefit\ for\ coaches|parkour\ pass\ benefits\ for\ coaches|parkour\ pass\ benefit\ for\ referees|parkour\ pass\ benefits\ for\ referees|parkour\ pass\ benefit\ for\ spectators|parkour\ pass\ benefits\ for\ spectators|parkour\ pass\ benefit\ for\ fans|parkour\ pass\ benefits\ for\ fans|parkour\ pass\ benefit\ for\ supporters|parkour\ pass\ benefits\ for\ supporters|parkour\ pass\ benefit\ field|parkour\ pass\ benefits\ field|parkour\ pass\ benefit\ pitch|parkour\ pass\ benefits\ pitch|parkour\ pass\ benefit\ rink|parkour\ pass\ benefits\ rink|parkour\ pass\ benefit\ pool|parkour\ pass\ benefits\ pool|parkour\ pass\ benefit\ track|parkour\ pass\ benefits\ track|parkour\ pass\ benefit\ trail|parkour\ pass\ benefits\ trail|parkour\ pass\ benefit\ beach|parkour\ pass\ benefits\ beach|parkour\ pass\ benefit\ \$5500|parkour\ pass\ benefits\ \$5500|parkour\ pass\ benefit\ worth\ \$5500|parkour\ pass\ benefits\ worth\ \$5500|parkour\ pass\ benefit\ up\ to\ \$5500|parkour\ pass\ benefits\ up\ to\ \$5500|parkour\ pass\ benefit\ \$1025|parkour\ pass\ benefits\ \$1025|parkour\ pass\ benefit\ \$1075|parkour\ pass\ benefits\ \$1075|parkour\ pass\ benefit\ each\ season|parkour\ pass\ benefits\ each\ season|parkour\ pass\ benefit\ per\ season|parkour\ pass\ benefits\ per\ season|parkour\ pass\ benefit\ every\ term|parkour\ pass\ benefits\ every\ term|parkour\ pass\ benefit\ each\ term|parkour\ pass\ benefits\ each\ term|parkour\ pass\ benefit\ per\ term|parkour\ pass\ benefits\ per\ term|join\ parkour\ pass\ benefit|join\ parkour\ pass\ benefits|try\ parkour\ pass\ benefit|try\ parkour\ pass\ benefits|book\ parkour\ pass\ benefit|book\ parkour\ pass\ benefits|reserve\ parkour\ pass\ benefit|reserve\ parkour\ pass\ benefits|schedule\ parkour\ pass\ benefit|schedule\ parkour\ pass\ benefits|attend\ parkour\ pass\ benefit|attend\ parkour\ pass\ benefits|parkour\ pass\ benefit\ \&\ prizes|parkour\ pass\ benefits\ \&\ prizes|parkour\ pass\ benefit\ \+\ prizes|parkour\ pass\ benefits\ \+\ prizes|parkour\ pass\ benefit\ \&\ gifts|parkour\ pass\ benefits\ \&\ gifts|parkour\ pass\ benefit\ \+\ gifts|parkour\ pass\ benefits\ \+\ gifts|parkour\ pass\ benefit\ \&\ treats|parkour\ pass\ benefits\ \&\ treats|parkour\ pass\ benefit\ \+\ treats|parkour\ pass\ benefits\ \+\ treats|〔parkour\ pass\ benefit〕|〔parkour\ pass\ benefits〕|『parkour\ pass\ benefit』|『parkour\ pass\ benefits』|parkour\ pass\ benefit_|parkour\ pass\ benefits_|parkour\ pass\ benefit>|parkour\ pass\ benefits>)[.!)]?$/.test(x));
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
