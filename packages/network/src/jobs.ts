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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:balboa\ ticket\ benefit|balboa\ ticket\ benefit\ program|balboa\ ticket\ provided\ benefit|balboa\ ticket\ allowance\ benefit|balboa\ ticket\ stipend\ benefit|balboa\ ticket\ coverage\ benefit|balboa\ ticket\ perk\ benefit\ program|balboa\ ticket\ access\ benefit\ program|balboa\ ticket\ benefit\ provided|employee\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\ program\ provided|balboa\ ticket\ benefits|balboa\ ticket\ benefit\ included|balboa\ ticket\ benefit\ package|includes\ balboa\ ticket\ benefit|free\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\-program|balboa\-ticket\ benefit\-program|balboa\ ticket\ benefit\ plan|balboa\ ticket\ benefit\ offered|balboa\ ticket\ benefits\ program|balboa\ ticket\-benefit|balboa\-ticket\ benefit|balboa\-ticket\-benefit|balboa\ ticket\-benefit\ program|balboa\ ticket\ benefits\ package|employee\ balboa\ ticket\ benefits|balboa\ ticket\ benefits\ included|balboa\-ticket\ benefits|balboa\ ticket\ benefits\ plan|balboa\ ticket\ benefits\ offered|includes\ balboa\ ticket\ benefits|free\ balboa\ ticket\ benefits|a\ balboa\ ticket\ benefit|the\ balboa\ ticket\ benefit|\(balboa\ ticket\ benefit\)|balboa\ ticket\ benefit\?|balboa\ ticket\ benefit:|balboa\ ticket\ benefits\ program\ provided|balboa–ticket\ benefit|a\ balboa\ ticket\ benefits|the\ balboa\ ticket\ benefits|free\ balboa\ ticket\ benefits\ program|includes\ balboa\ ticket\ benefit\ program|free\ balboa\ ticket\ benefit\ program|balboa\ ticket\ benefit\ available|balboa\ ticket\ benefits\ available|employee\ balboa\ ticket\ benefits\ program|our\ balboa\ ticket\ benefit|with\ balboa\ ticket\ benefit|balboa\ ticket–benefit|balboa\ ticket\ benefit\ for\ employees|balboa\ ticket\ benefits\ for\ employees|balboa\ ticket\ benefit\ for\ all\ employees|balboa\ ticket\ benefits\ for\ all\ employees|balboa\ ticket\ benefit\ for\ staff|balboa\ ticket\ benefits\ for\ staff|balboa\ ticket\ benefit\ for\ all\ staff|balboa\ ticket\ benefits\ for\ all\ staff|balboa—ticket\ benefit|balboa\ ticket—benefit|balboa—ticket\ benefits|balboa\ ticket—benefits|balboa–ticket\ benefits|balboa\ ticket–benefits|balboa\ ticket\-benefits|balboa\-ticket\-benefits|balboa\ ticket\-benefits\ program|balboa\-ticket\ benefits\ program|balboa\-ticket\ benefit\ program|balboa\-ticket\ benefit\ plan|balboa\-ticket\ benefits\ plan|balboa\ ticket\ benefit\ programs|balboa\ ticket\ benefits\ programs|balboa\ ticket\ benefits\-program|balboa–ticket\ benefit\ program|balboa—ticket\ benefit\ program|a\ balboa\ ticket\ benefit\ program|the\ balboa\ ticket\ benefit\ program|a\ balboa\ ticket\ benefits\ program|balboa–ticket–benefit|balboa–ticket–benefits|balboa—ticket—benefit|balboa\ ticket\ benefit\ for\ team|balboa\ ticket\ benefits\ for\ team|balboa\ ticket\ benefit\ for\ the\ team|balboa\ ticket\ benefits\ for\ the\ team|including\ balboa\ ticket\ benefit|including\ balboa\ ticket\ benefits|includes\ a\ balboa\ ticket\ benefit|includes\ the\ balboa\ ticket\ benefit|including\ a\ balboa\ ticket\ benefit|including\ the\ balboa\ ticket\ benefit|your\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\ packages|balboa\ ticket\ benefit\ plans|balboa\ ticket\ benefits\ packages|balboa\ ticket\ benefits\ plans|balboa\ ticket\ benefit\ for\ everyone|balboa\ ticket\ benefits\ for\ everyone|balboa\ ticket\ benefit\ for\ members|balboa\ ticket\ benefit\ for\ workers|balboa—ticket—benefits|balboa\ ticket\ benefit\ for\ team\ members|balboa\ ticket\ benefits\ for\ team\ members|balboa\ ticket\ benefit\ for\ colleagues|balboa\ ticket\ benefits\ for\ colleagues|balboa\ ticket\ benefit\ for\ teammates|balboa\ ticket\ benefits\ for\ teammates|balboa\ ticket\ benefits\ for\ workers|balboa\ ticket\ benefit\ for\ all\ workers|balboa\ ticket\ benefit\ for\ personnel|balboa\ ticket\ benefits\ for\ personnel|balboa\ ticket\ benefits\ for\ all\ workers|balboa\ ticket\ benefit\ for\ all\ colleagues|balboa\ ticket\ benefit\ for\ all\ teammates|balboa\ ticket\ benefits\ for\ all\ teammates|balboa\ ticket\ benefit\ for\ all\ personnel|balboa\ ticket\ benefits\ for\ all\ personnel|balboa\ ticket\ benefits\ for\ all\ members|balboa\ ticket\ benefit\ for\ all\ members|balboa\ ticket\ benefit\ program\ for\ employees|balboa\ ticket\ benefits\ program\ for\ employees|balboa\ ticket\ benefit\ plan\ for\ staff|balboa\ ticket\ benefits\ plan\ for\ staff|balboa\ ticket\ benefit\ program\ for\ staff|balboa\ ticket\ benefit\ plan\ for\ employees|balboa\ ticket\ benefits\ program\ for\ staff|balboa\ ticket\ benefits\ plan\ for\ employees|balboa\ ticket\ benefit\ for\ our\ staff|balboa\ ticket\ benefits\ for\ our\ staff|balboa\ ticket\ benefit\ for\ our\ team|balboa\ ticket\ benefits\ for\ our\ team|balboa\ ticket\ benefit\ for\ our\ employees|employee\ balboa\ ticket\ benefit\ program|employee\ balboa\ ticket\ benefit\ plan|employees\ balboa\ ticket\ benefit\ program|staff\ balboa\ ticket\ benefit\ program|monthly\ balboa\ ticket\ benefit|monthly\ balboa\ ticket\ benefits|monthly\ balboa\ ticket\ benefit\ program|monthly\ balboa\ ticket\ benefits\ program|monthly\ balboa\ ticket\ benefit\ plan|monthly\ balboa\ ticket\ benefits\ plan|free\ balboa\ ticket\ benefit\ plan|free\ balboa\ ticket\ benefits\ plan|balboa\ ticket\ benefit\ plan\ provided|balboa\ ticket\ benefits\ plan\ provided|balboa\ ticket\ benefit\ package\ provided|our\ balboa\ ticket\ benefits|balboa\-ticket\ benefit\ for\ staff|balboa\-ticket\ benefits\ for\ staff|balboa\-ticket\ benefit\ for\ employees|balboa\-ticket\ benefit\ for\ team|balboa\-ticket\ benefit\ for\ all\ employees|balboa\-ticket\ benefit\ for\ all\ staff|balboa\ ticket\ benefit\ for\ contractors|balboa\ ticket\ benefits\ for\ contractors|balboa\ ticket\ benefit\ scheme|balboa\ ticket\ benefits\ scheme|a\ balboa\-ticket\-benefit|a\ balboa\-ticket\ benefit|a\ balboa\ ticket\-benefit|the\ balboa\-ticket\-benefit|the\ balboa\-ticket\ benefits|the\ balboa\ ticket\-benefits|the\ balboa\-ticket\-benefits|balboa\-ticket\ benefits\ programs|balboa\-ticket\-benefits\ programs|balboa\ ticket\-benefits\ programs|annual\ balboa\ ticket\ benefit|annual\ balboa\ ticket\ benefits|annual\ balboa\ ticket\ benefit\ program|annual\ balboa\ ticket\ benefit\ plan|balboa\ ticket\ benefit\ for\ interns|balboa\ ticket\ benefits\ for\ interns|balboa\ ticket\ benefit\ program\ for\ interns|generous\ balboa\ ticket\ benefit|generous\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ for\ you|balboa\ ticket\ benefits\ for\ you|with\ a\ balboa\ ticket\ benefit|with\ a\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ program\ for\ team|balboa\ ticket\ benefits\ program\ for\ team|balboa\ ticket\ benefit\ plan\ for\ team|balboa\ ticket\ benefits\ plan\ for\ team|balboa\ ticket\ benefit\ program\ for\ the\ team|balboa\ ticket\ benefit\ plan\ for\ the\ team|balboa\ ticket\ benefit\ program\ for\ our\ team|balboa\ ticket\ benefit\ plan\ for\ our\ team|balboa\ ticket\ benefit\ package\ for\ team|balboa\ ticket\ benefits\ package\ for\ team|balboa\ ticket\ benefit\ programs\ for\ team|balboa\ ticket\ benefit\ plans\ for\ team|balboa\ ticket\ benefit\ for\ new\ hires|balboa\ ticket\ benefits\ for\ new\ hires|balboa\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ balboa\ ticket\ benefit|quarterly\ balboa\ ticket\ benefits|quarterly\ balboa\ ticket\ benefit\ program|quarterly\ balboa\ ticket\ benefit\ plan|balboa\ tickets\ benefit|balboa\ tickets\ benefits|balboa\ ticket\ benefit\ monthly|balboa\ ticket\ benefits\ monthly|wellness\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\.\.\.|balboa\ ticket\ benefit\ program\ for\ all\ employees|balboa\ ticket\ benefit\ plan\ for\ all\ staff|balboa\ ticket\ benefit\ package\ for\ employees|balboa\ ticket\ benefit\ program\ for\ contractors|balboa\ ticket\ benefit\ scheme\ for\ employees|balboa\ ticket\ benefit\ for\ all\ team\ members|balboa\ ticket\ benefit\ available\ for\ employees|balboa\ ticket\ benefit\ included\ for\ staff|balboa\ ticket\ benefit\ stipend|balboa\ ticket\ benefit\ of\ \$100|balboa\ ticket\ benefits\ program\ for\ all\ employees|balboa\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ balboa\ ticket\ benefit|free\ monthly\ balboa\ ticket\ benefits|monthly\ free\ balboa\ ticket\ benefit|free\ weekly\ balboa\ ticket\ benefit|free\ annual\ balboa\ ticket\ benefit|free\ quarterly\ balboa\ ticket\ benefit|weekly\ balboa\ ticket\ benefit|weekly\ balboa\ ticket\ benefits|daily\ balboa\ ticket\ benefit|daily\ balboa\ ticket\ benefits|generous\ balboa\ ticket\ benefit\ program|generous\ balboa\ ticket\ benefits\ program|generous\ balboa\ ticket\ benefit\ plan|generous\ balboa\ ticket\ benefit\ package|monthly\ balboa\ ticket\ benefit\ package|monthly\ balboa\ ticket\ benefits\ package|annual\ balboa\ ticket\ benefit\ package|quarterly\ balboa\ ticket\ benefit\ package|weekly\ balboa\ ticket\ benefit\ package|monthly\ balboa\ ticket\ stipend\ benefit|balboa\ ticket\ benefit\ entitlement|balboa\ ticket\ benefits\ entitlement|balboa\ ticket\ benefit\ offer|balboa\ ticket\ benefits\ offer|balboa\ ticket\ benefit\ perk|balboa\ ticket\ benefits\ perk|balboa\ ticket\ benefit\ available\ for\ staff|balboa\ ticket\ benefit\ \(included\)|balboa\ ticket\ benefits\ \(included\)|free\ balboa\ ticket\ benefit\ for\ staff|free\ balboa\ ticket\ benefits\ for\ staff|free\ balboa\ ticket\ benefit\ for\ employees|free\ balboa\ ticket\ benefits\ for\ employees|free\ balboa\ ticket\ benefit\ for\ team|free\ balboa\ ticket\ benefit\ for\ all\ staff|free\ balboa\ ticket\ benefit\ for\ our\ staff|free\ balboa\ ticket\ benefit\ for\ our\ team|our\ balboa\ ticket\ benefit\ program|our\ balboa\ ticket\ benefits\ program|our\ balboa\ ticket\ benefit\ plan|our\ balboa\ ticket\ benefits\ plan|our\ balboa\ ticket\ benefit\ package|our\ balboa\ ticket\ benefits\ package|your\ balboa\ ticket\ benefit\ program|your\ balboa\ ticket\ benefit\ plan|balboa\ ticket\ benefit\ for\ remote\ staff|balboa\ ticket\ benefits\ for\ remote\ staff|balboa\ ticket\ benefit\ for\ remote\ employees|balboa\ ticket\ benefits\ for\ remote\ employees|balboa\ ticket\ benefit\ for\ remote\ team|balboa\ ticket\ benefit\ for\ remote\ workers|balboa\ ticket\ benefit\ for\ remote\ team\ members|remote\ balboa\ ticket\ benefit|remote\ balboa\ ticket\ benefits|remote\ balboa\ ticket\ benefit\ program|balboa\ ticket\ benefit\ for\ hybrid\ staff|balboa\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\ for\ on\-site\ staff|staff\ balboa\ ticket\ benefit|staff\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ schemes|balboa\ ticket\ benefits\ schemes|balboa\ ticket\ benefit\ of\ \$50|balboa\ ticket\ benefits\ of\ \$50|balboa\ ticket\ benefit\ of\ \$25|balboa\ ticket\ benefit\ of\ \$200|monthly\ free\ balboa\ ticket\ benefits|free\ monthly\ balboa\ ticket\ benefit\ program|with\ balboa\ ticket\ benefits|with\ the\ balboa\ ticket\ benefit|with\ the\ balboa\ ticket\ benefits|our\ balboa\ ticket\ benefit\ for\ staff|our\ balboa\ ticket\ benefits\ for\ staff|our\ balboa\ ticket\ benefit\ for\ employees|our\ balboa\ ticket\ benefit\ for\ team|your\ balboa\ ticket\ benefit\ for\ staff|balboa\ ticket\ benefits\ provided|balboa\ ticket\ benefit\ provided\ for\ staff|weekly\ balboa\ ticket\ benefit\ program|weekly\ balboa\ ticket\ benefits\ program|weekly\ balboa\ ticket\ benefit\ plan|daily\ balboa\ ticket\ benefit\ program|balboa\ ticket\ benefit\ for\ part\-timers|balboa\ ticket\ benefits\ for\ part\-timers|balboa\ ticket\ benefit\ for\ part\-time\ staff|balboa\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ balboa\ ticket\ benefit|complimentary\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ for\ vendors|balboa\ ticket\ benefits\ for\ vendors|balboa\ ticket\ benefit\ onsite|balboa\ ticket\ benefits\ onsite|balboa\ ticket\ benefit\ on\-site|balboa\ ticket\ benefit\ for\ seasonal\ staff|balboa\ ticket\ benefits\ for\ seasonal\ staff|balboa\ ticket\ benefit\ for\ temporary\ staff|balboa\ ticket\ benefits\ for\ temporary\ staff|balboa\ ticket\ benefit\ for\ contract\ staff|balboa\ ticket\ benefits\ for\ contract\ staff|balboa\ ticket\ benefits\ for\ on\-site\ staff|balboa\ ticket\ benefits\ for\ on\-site\ employees|balboa\ ticket\ benefits\ for\ hybrid\ staff|balboa\ ticket\ benefits\ for\ hybrid\ employees|balboa\ ticket\ benefit\ for\ hybrid\ team|balboa\ ticket\ benefits\ for\ hybrid\ team|balboa\ ticket\ benefits\ for\ remote\ workers|balboa\ ticket\ benefit\ for\ on\-site\ team|balboa\ ticket\ benefits\ for\ on\-site\ team|balboa\ ticket\ benefit\ for\ on\-site\ workers|balboa\ ticket\ benefits\ for\ on\-site\ workers|balboa\ ticket\ benefit\ included\ for\ everyone|balboa\ ticket\ benefits\ included\ for\ everyone|balboa\ ticket\ benefit\ \(free\)|balboa\ ticket\ benefits\ \(free\)|balboa\ ticket\ benefit\ for\ seasonal\ employees|balboa\ ticket\ benefit\ for\ temporary\ employees|seasonal\ balboa\ ticket\ benefit|temporary\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\ for\ seasonal\ workers|balboa\ ticket\ benefits\ for\ seasonal\ workers|balboa\ ticket\ benefit\ for\ contract\ workers|balboa\ ticket\ benefits\ for\ contract\ workers|balboa\ ticket\ benefit\ for\ hybrid\ workers|balboa\ ticket\ benefits\ for\ hybrid\ workers|balboa\ ticket\ benefit\ options|balboa\ ticket\ benefits\ options|balboa\ ticket\ benefit\ option|balboa\ ticket\ benefit\ for\ volunteers|balboa\ ticket\ benefits\ for\ volunteers|balboa\ ticket\ benefits\?|balboa\ ticket\ benefits:|balboa\ ticket\ benefits\.|balboa\ ticket\ benefits!|balboa\ ticket\ benefits\)|balboa\ ticket\ benefit\ included\ for\ all|employees\ balboa\ ticket\ benefit|employees\ balboa\ ticket\ benefits|a\ balboa\ ticket\ benefit\ for\ employees|a\ balboa\ ticket\ benefit\ for\ staff|the\ balboa\ ticket\ benefit\ for\ employees|the\ balboa\ ticket\ benefit\ for\ staff|balboa\ ticket\ benefit\ for\ the\ whole\ team|balboa\ ticket\ benefits\ for\ the\ whole\ team|balboa\ ticket\ benefit\ for\ everybody|balboa\ ticket\ benefits\ for\ everybody|paid\ balboa\ ticket\ benefit|paid\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ reimbursement|balboa\ ticket\ benefits\ reimbursement|balboa\ ticket\ benefit\ for\ new\ staff|balboa\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ balboa\ ticket\ benefit|includes\ generous\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\ for\ new\ employees|balboa\ ticket\ benefits\ for\ new\ employees|balboa\ ticket\ benefit\ for\ all|balboa\ ticket\ benefits\ for\ all|balboa\ ticket\ benefit\ for\ the\ staff|balboa\ ticket\ benefits\ for\ the\ staff|balboa\ ticket\ benefit\ for\ the\ employees|balboa\ ticket\ benefits\ for\ the\ employees|balboa\ ticket\ benefit\ for\ people|balboa\ ticket\ benefits\ for\ people|balboa\ ticket\ benefit\ for\ the\ office|balboa\ ticket\ benefits\ for\ the\ office|offers\ balboa\ ticket\ benefit|offers\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ at\ no\ cost|balboa\ ticket\ benefits\ at\ no\ cost|balboa\ ticket\ benefit\ annually|balboa\ ticket\ benefits\ annually|balboa\ ticket\ benefit\ yearly|balboa\ ticket\ benefits\ yearly|balboa\ ticket\ benefit\ for\ staff\ members|balboa\ ticket\ benefits\ for\ staff\ members|balboa\ ticket\ benefit\ of\ \$75|balboa\ ticket\ benefit\ of\ \$150|balboa\ ticket\ benefit\ of\ \$1000|yearly\ balboa\ ticket\ benefit|yearly\ balboa\ ticket\ benefits|we\ offer\ a\ balboa\ ticket\ benefit|we\ offer\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\ applies|balboa\ ticket\ benefits\ apply|balboa\ ticket\ benefit\ eligibility|balboa\ ticket\ benefits\ eligibility|balboa\ ticket\ benefit\ for\ freelancers|balboa\ ticket\ benefits\ for\ freelancers|balboa\ ticket\ benefit\ for\ gig\ workers|balboa\ ticket\ benefit\ for\ shift\ workers|balboa\ ticket\ benefit\ for\ night\ staff|balboa\ ticket\ benefit\ for\ weekend\ staff|balboa\ ticket\ benefit\ for\ hourly\ staff|balboa\ ticket\ benefit\ for\ managers|balboa\ ticket\ benefit\ for\ directors|balboa\ ticket\ benefit\ for\ drivers|balboa\ ticket\ benefit\ for\ nurses|balboa\ ticket\ benefit\ for\ trainees|balboa\ ticket\ benefit\ for\ part\-time\ workers|balboa\ ticket\ benefits\ for\ part\-time\ workers|balboa\ ticket\ benefit\ for\ full\-time\ workers|balboa\ ticket\ benefits\ for\ full\-time\ workers|balboa\ ticket\ benefit\ for\ our\ contractors|balboa\ ticket\ benefits\ for\ our\ contractors|balboa\ ticket\ benefit\ of\ \$250|balboa\ ticket\ benefit\ of\ \$300|balboa\ ticket\ benefit\ worth\ \$100|balboa\ ticket\ benefit\ worth\ \$500|balboa\ ticket\ benefit\ up\ to\ \$100|balboa\ ticket\ benefits\ up\ to\ \$100|balboa\ ticket\ benefit\ \(monthly\)|balboa\ ticket\ benefits\ \(monthly\)|balboa\ ticket\ benefit\ \(remote\)|balboa\ ticket\ benefit\ \(for\ employees\)|balboa\ ticket\ benefit\ subsidy|balboa\ ticket\ benefit\ discount|balboa\ ticket\ benefit\ voucher|subsidized\ balboa\ ticket\ benefit|subsidized\ balboa\ ticket\ benefits|company\ balboa\ ticket\ benefit|company\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ –\ program|balboa\ ticket\ benefit\ –\ included|balboa\ ticket\ benefit!!|balboa\ ticket\ benefits!!|balboa\ ticket\ benefit!\?|balboa\ ticket\ benefit\ for\ students|balboa\ ticket\ benefits\ for\ students|balboa\ ticket\ benefit\ for\ learners|balboa\ ticket\ benefits\ for\ learners|balboa\ ticket\ benefit\ for\ pupils|balboa\ ticket\ benefit\ for\ teachers|balboa\ ticket\ benefit\ for\ parents|balboa\ ticket\ benefit\ for\ graduates|balboa\ ticket\ benefit\ for\ alumni|balboa\ ticket\ benefit\ for\ a\ student|student\ balboa\ ticket\ benefit|student\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ credit|balboa\ ticket\ benefits\ credit|balboa\ ticket\ benefit\ credits|balboa\ ticket\ benefit\ worth\ \$250|balboa\ ticket\ benefits\ worth\ \$250|balboa\ ticket\ benefit\ worth\ \$50|balboa\ ticket\ benefit\ worth\ \$200|balboa\ ticket\ benefit\ worth\ \$75|balboa\ ticket\ benefit\ worth\ \$150|balboa\ ticket\ benefit\ of\ \$500|balboa\ ticket\ benefits\ of\ \$500|balboa\ ticket\ benefit\ up\ to\ \$250|balboa\ ticket\ benefits\ up\ to\ \$250|balboa\ ticket\ benefit\ allowance|balboa\ ticket\ benefits\ allowance|balboa\ ticket\ benefit\ cashback|balboa\ ticket\ benefit\ rebate|balboa\ ticket\ benefit\ refund|balboa\ ticket\ benefit\-programs|balboa\ ticket\ benefits\-programs|balboa\ ticket\ benefit\-plans|balboa\ ticket\ benefit\-packages|balboa\ ticket\ benefit–program|balboa\ ticket\ benefit–programs|balboa\ ticket\ benefit–plan|balboa\ ticket\ benefit–plans|balboa\ ticket\ benefit–package|balboa\ ticket\ benefit–packages|balboa\ ticket\ benefits–program|balboa\ ticket\ benefits–programs|balboa\ ticket\ benefit—program|balboa\ ticket\ benefit—programs|balboa\ ticket\ benefit—plan|balboa\ ticket\ benefit—package|balboa\ ticket\ benefit\ \(staff\)|balboa\ ticket\ benefits\ \(staff\)|balboa\ ticket\ benefit\ \(employees\)|balboa\ ticket\ benefit\ \(team\)|balboa\ ticket\ benefit\ \(all\ staff\)|balboa\ ticket\ benefit\ \(everyone\)|balboa\ ticket\ benefit\ \(for\ staff\)|no\ balboa\ ticket\ benefit|no\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ policy|balboa\ ticket\ benefits\ policy|balboa\ ticket\ benefit\ policies|balboa\ ticket\ benefits–plan|balboa\ ticket\ benefits–plans|balboa\ ticket\ benefits–package|balboa\ ticket\ benefits–packages|balboa\ ticket\ benefits—program|balboa\ ticket\ benefits—programs|balboa\ ticket\ benefits—plan|balboa\ ticket\ benefits—plans|balboa\ ticket\ benefits—package|balboa\ ticket\ benefits—packages|balboa\ ticket\ benefit—plans|balboa\ ticket\ benefit—packages|balboa\ ticket\ benefit\-perk|balboa\ ticket\ benefit\-perks|balboa\ ticket\ benefits\-perk|balboa\ ticket\ benefit\-scheme|balboa\ ticket\ benefit\-schemes|balboa\ ticket\ benefit\-option|balboa\ ticket\ benefit\-options|balboa\ ticket\ benefit\-policy|balboa\ ticket\ benefit\-policies|balboa\ ticket\ benefit\-entitlement|balboa\ ticket\ benefit\-reimbursement|balboa\ ticket\ benefit\-stipend|balboa\ ticket\ benefit\-allowance|a\ balboa\ ticket\ benefit\ plan|a\ balboa\ ticket\ benefit\ plans|a\ balboa\ ticket\ benefit\ package|a\ balboa\ ticket\ benefit\ packages|a\ balboa\ ticket\ benefits\ plan|a\ balboa\ ticket\ benefits\ package|a\ balboa\ ticket\ benefit\ perk|a\ balboa\ ticket\ benefit\ scheme|a\ balboa\ ticket\ benefit\ policy|the\ balboa\ ticket\ benefit\ plan|the\ balboa\ ticket\ benefit\ package|the\ balboa\ ticket\ benefits\ plan|the\ balboa\ ticket\ benefits\ package|the\ balboa\ ticket\ benefit\ perk|the\ balboa\ ticket\ benefit\ scheme|balboa\ ticket\ benefit\ today|balboa\ ticket\ benefits\ today|balboa\ ticket\ benefit\ now|balboa\ ticket\ benefits\ now|balboa\ ticket\ benefit\ plan\ today|balboa\ ticket\ benefit\ program\ today|balboa\ ticket\ benefit\ of\ \$400|balboa\ ticket\ benefits\ of\ \$400|balboa\ ticket\ benefit\ worth\ \$400|balboa\ ticket\ benefits\ worth\ \$400|balboa\ ticket\ benefit\ up\ to\ \$400|balboa\ ticket\ benefits\ up\ to\ \$400|balboa\ ticket\ benefit\ of\ \$600|balboa\ ticket\ benefits\ of\ \$600|balboa\ ticket\ benefit\ worth\ \$600|balboa\ ticket\ benefits\ worth\ \$600|balboa\ ticket\ benefit\ up\ to\ \$600|balboa\ ticket\ benefits\ up\ to\ \$600|balboa\ ticket\ benefit\ of\ \$800|balboa\ ticket\ benefits\ of\ \$800|balboa\ ticket\ benefit\ worth\ \$800|balboa\ ticket\ benefits\ worth\ \$800|balboa\ ticket\ benefit\ up\ to\ \$800|balboa\ ticket\ benefits\ up\ to\ \$800|balboa\ ticket\ benefit\ for\ dads|balboa\ ticket\ benefits\ for\ dads|balboa\ ticket\ benefit\ for\ fathers|balboa\ ticket\ benefits\ for\ fathers|balboa\ ticket\ benefits\ for\ parents|balboa\ ticket\ benefit\ for\ crew|balboa\ ticket\ benefits\ for\ crew|balboa\ ticket\ benefit\ for\ aides|balboa\ ticket\ benefits\ for\ aides|balboa\ ticket\ benefit\ for\ temps|balboa\ ticket\ benefits\ for\ temps|balboa\ ticket\ benefit\ for\ helpers|balboa\ ticket\ benefits\ for\ helpers|balboa\ ticket\ benefit\ for\ apprentices|balboa\ ticket\ benefits\ for\ apprentices|balboa\ ticket\ benefit\ for\ applicants|balboa\ ticket\ benefits\ for\ applicants|balboa\ ticket\ benefit\ for\ candidates|balboa\ ticket\ benefits\ for\ candidates|balboa\ ticket\ benefit\ for\ executives|balboa\ ticket\ benefits\ for\ executives|balboa\ ticket\ benefit\ bonus|balboa\ ticket\ benefits\ bonus|balboa\ ticket\ benefit\ grant|balboa\ ticket\ benefits\ grant|balboa\ ticket\ benefit\ points|balboa\ ticket\ benefits\ points|balboa\ ticket\ benefit\ reward|balboa\ ticket\ benefits\ reward|balboa\ ticket\ benefit\ coverage|balboa\ ticket\ benefits\ coverage|balboa\ ticket\ benefit\ fund|balboa\ ticket\ benefits\ fund|balboa\ ticket\ benefit\ support|balboa\ ticket\ benefits\ support|additional\ balboa\ ticket\ benefit|additional\ balboa\ ticket\ benefits|extra\ balboa\ ticket\ benefit|extra\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ \$400|balboa\ ticket\ benefits\ \$400|balboa\ ticket\ benefit\ \$600|balboa\ ticket\ benefits\ \$600|balboa\ ticket\ benefit\ \$800|balboa\ ticket\ benefits\ \$800|balboa\ ticket\ benefit\ \$900|balboa\ ticket\ benefits\ \$900|balboa\ ticket\ benefit\ of\ \$900|balboa\ ticket\ benefits\ of\ \$900|balboa\ ticket\ benefit\ worth\ \$900|balboa\ ticket\ benefits\ worth\ \$900|balboa\ ticket\ benefit\ up\ to\ \$900|balboa\ ticket\ benefits\ up\ to\ \$900|balboa\ ticket\ benefit\ for\ moms|balboa\ ticket\ benefits\ for\ moms|balboa\ ticket\ benefit\ for\ mothers|balboa\ ticket\ benefits\ for\ mothers|balboa\ ticket\ benefit\ for\ kids|balboa\ ticket\ benefits\ for\ kids|balboa\ ticket\ benefit\ for\ children|balboa\ ticket\ benefits\ for\ children|balboa\ ticket\ benefit\ for\ seniors|balboa\ ticket\ benefits\ for\ seniors|balboa\ ticket\ benefit\ for\ retirees|balboa\ ticket\ benefits\ for\ retirees|balboa\ ticket\ benefit\ for\ veterans|balboa\ ticket\ benefits\ for\ veterans|balboa\ ticket\ benefit\ for\ spouses|balboa\ ticket\ benefits\ for\ spouses|balboa\ ticket\ benefit\ for\ partners|balboa\ ticket\ benefits\ for\ partners|balboa\ ticket\ benefit\ for\ families|balboa\ ticket\ benefits\ for\ families|balboa\ ticket\ benefit\ for\ dependents|balboa\ ticket\ benefits\ for\ dependents|balboa\ ticket\ benefit\ card|balboa\ ticket\ benefits\ card|balboa\ ticket\ benefit\ pass|balboa\ ticket\ benefits\ pass|balboa\ ticket\ benefit\ access|balboa\ ticket\ benefits\ access|balboa\ ticket\ benefit\ entry|balboa\ ticket\ benefits\ entry|balboa\ ticket\ benefit\ \$1000|balboa\ ticket\ benefits\ \$1000|balboa\ ticket\ benefit\ worth\ \$1000|balboa\ ticket\ benefits\ worth\ \$1000|balboa\ ticket\ benefit\ up\ to\ \$1000|balboa\ ticket\ benefits\ up\ to\ \$1000|balboa\ ticket\ benefit\ \$125|balboa\ ticket\ benefits\ \$125|balboa\ ticket\ benefit\ \$175|balboa\ ticket\ benefits\ \$175|balboa\ ticket\ benefit\ for\ grandparents|balboa\ ticket\ benefits\ for\ grandparents|balboa\ ticket\ benefit\ for\ toddlers|balboa\ ticket\ benefits\ for\ toddlers|balboa\ ticket\ benefit\ for\ infants|balboa\ ticket\ benefits\ for\ infants|balboa\ ticket\ benefit\ for\ babies|balboa\ ticket\ benefits\ for\ babies|balboa\ ticket\ benefit\ for\ teens|balboa\ ticket\ benefits\ for\ teens|balboa\ ticket\ benefit\ for\ teenagers|balboa\ ticket\ benefits\ for\ teenagers|balboa\ ticket\ benefit\ for\ adults|balboa\ ticket\ benefits\ for\ adults|balboa\ ticket\ benefit\ for\ women|balboa\ ticket\ benefits\ for\ women|balboa\ ticket\ benefit\ for\ men|balboa\ ticket\ benefits\ for\ men|balboa\ ticket\ benefit\ for\ girls|balboa\ ticket\ benefits\ for\ girls|balboa\ ticket\ benefit\ for\ boys|balboa\ ticket\ benefits\ for\ boys|balboa\ ticket\ benefit\ ticket|balboa\ ticket\ benefits\ ticket|balboa\ ticket\ benefits\ voucher|balboa\ ticket\ benefit\ membership|balboa\ ticket\ benefits\ membership|balboa\ ticket\ benefit\ subscription|balboa\ ticket\ benefits\ subscription|balboa\ ticket\ benefit\ \$1500|balboa\ ticket\ benefits\ \$1500|balboa\ ticket\ benefit\ worth\ \$1500|balboa\ ticket\ benefits\ worth\ \$1500|balboa\ ticket\ benefit\ up\ to\ \$1500|balboa\ ticket\ benefits\ up\ to\ \$1500|balboa\ ticket\ benefit\ \$225|balboa\ ticket\ benefits\ \$225|balboa\ ticket\ benefit\ \$275|balboa\ ticket\ benefits\ \$275|balboa\ ticket\ benefit\ is\ included|balboa\ ticket\ benefits\ are\ included|balboa\ ticket\ benefit\ is\ provided|balboa\ ticket\ benefits\ are\ provided|balboa\ ticket\ benefit\ \-\ included|balboa\ ticket\ benefits\ \-\ included|balboa\ ticket\ benefit\ \-\ provided|balboa\ ticket\ benefits\ \-\ provided|a\ monthly\ balboa\ ticket\ benefit|a\ monthly\ balboa\ ticket\ benefits|the\ monthly\ balboa\ ticket\ benefit|balboa\ ticket\ benefit\ per\ month|balboa\ ticket\ benefits\ per\ month|balboa\ ticket\ benefit\ per\ year|balboa\ ticket\ benefits\ per\ year|balboa\ ticket\ benefit\ \(worth\ \$100\)|balboa\ ticket\ benefits\ \(worth\ \$100\)|balboa\ ticket\ benefit\ \&\ more|balboa\ ticket\ benefits\ \&\ more|balboa\ ticket\ benefit\ from\ day\ one|balboa\ ticket\ benefits\ from\ day\ one|balboa\ ticket\ benefit\ for\ every\ employee|balboa\ ticket\ benefits\ for\ every\ employee|balboa\ ticket\ benefit\ for\ each\ employee|balboa\ ticket\ benefits\ for\ each\ employee|balboa\ ticket\ benefit\ for\ every\ worker|balboa\ ticket\ benefits\ for\ every\ worker|balboa\ ticket\ benefit\ for\ each\ worker|balboa\ ticket\ benefits\ for\ each\ worker|balboa\ ticket\ benefit\ for\ employee|balboa\ ticket\ benefits\ for\ employee|balboa\ ticket\ benefit\ for\ worker|balboa\ ticket\ benefits\ for\ worker|balboa\ ticket\ benefit\ for\ all\ the\ staff|balboa\ ticket\ benefits\ for\ all\ the\ staff|balboa\ ticket\ benefit\ for\ all\ the\ employees|balboa\ ticket\ benefits\ for\ all\ the\ employees|balboa\ ticket\ benefit\ perks|balboa\ ticket\ benefits\ perks|balboa\ ticket\ benefit\ weekly|balboa\ ticket\ benefits\ weekly|balboa\ ticket\ benefit\ \$700|balboa\ ticket\ benefits\ \$700|balboa\ ticket\ benefit\ \$500|balboa\ ticket\ benefits\ \$500|balboa\ ticket\ benefit\ worth\ \$950|balboa\ ticket\ benefits\ worth\ \$950|balboa\ ticket\ benefit\ worth\ \$700|balboa\ ticket\ benefits\ worth\ \$700|balboa\ ticket\ benefit\ up\ to\ \$700|balboa\ ticket\ benefits\ up\ to\ \$700|balboa\ ticket\ benefit\ for\ sons|balboa\ ticket\ benefits\ for\ sons|balboa\ ticket\ benefit\ for\ daughters|balboa\ ticket\ benefits\ for\ daughters|balboa\ ticket\ benefit\ for\ siblings|balboa\ ticket\ benefits\ for\ siblings|balboa\ ticket\ benefit\ for\ brothers|balboa\ ticket\ benefits\ for\ brothers|balboa\ ticket\ benefit\ for\ sisters|balboa\ ticket\ benefits\ for\ sisters|balboa\ ticket\ benefit\ for\ husbands|balboa\ ticket\ benefits\ for\ husbands|balboa\ ticket\ benefit\ for\ wives|balboa\ ticket\ benefits\ for\ wives|balboa\ ticket\ benefit\ for\ grandchildren|balboa\ ticket\ benefits\ for\ grandchildren|balboa\ ticket\ benefit\ for\ nieces|balboa\ ticket\ benefits\ for\ nieces|balboa\ ticket\ benefit\ for\ nephews|balboa\ ticket\ benefits\ for\ nephews|balboa\ ticket\ benefit\ for\ uncles|balboa\ ticket\ benefits\ for\ uncles|balboa\ ticket\ benefit\ for\ aunts|balboa\ ticket\ benefits\ for\ aunts|balboa\ ticket\ benefit\ for\ cousins|balboa\ ticket\ benefits\ for\ cousins|balboa\ ticket\ benefit\ wallet|balboa\ ticket\ benefits\ wallet|balboa\ ticket\ benefit\ gift|balboa\ ticket\ benefits\ gift|balboa\ ticket\ benefit\ coupon|balboa\ ticket\ benefits\ coupon|balboa\ ticket\ benefit\ deal|balboa\ ticket\ benefits\ deal|balboa\ ticket\ benefit\ credit\ card|balboa\ ticket\ benefits\ credit\ card|balboa\ ticket\ benefit\ gift\ card|balboa\ ticket\ benefits\ gift\ card|balboa\ ticket\ benefit\ \$2000|balboa\ ticket\ benefits\ \$2000|balboa\ ticket\ benefit\ worth\ \$2000|balboa\ ticket\ benefits\ worth\ \$2000|balboa\ ticket\ benefit\ up\ to\ \$2000|balboa\ ticket\ benefits\ up\ to\ \$2000|balboa\ ticket\ benefit\ \$325|balboa\ ticket\ benefits\ \$325|balboa\ ticket\ benefit\ \$375|balboa\ ticket\ benefits\ \$375|balboa\ ticket\ benefit…|balboa\ ticket\ benefits…|balboa\ ticket\ benefit\ …|balboa\ ticket\ benefits\ …|balboa\ ticket\ benefit\-|balboa\ ticket\ benefits\-|balboa\ ticket\ benefit\ \-|balboa\ ticket\ benefits\ \-|balboa\ ticket\ benefit–|balboa\ ticket\ benefits–|balboa\ ticket\ benefit—|balboa\ ticket\ benefits—|balboa\ ticket\ benefit\ wallet\ for\ employees|balboa\ ticket\ benefits\ wallet\ for\ employees|balboa\ ticket\ benefit\ wallet\ for\ staff|balboa\ ticket\ benefits\ wallet\ for\ staff|balboa\ ticket\ benefit\ for\ in\-laws|balboa\ ticket\ benefits\ for\ in\-laws|balboa\ ticket\ benefit\ for\ stepchildren|balboa\ ticket\ benefits\ for\ stepchildren|balboa\ ticket\ benefit\ for\ stepkids|balboa\ ticket\ benefits\ for\ stepkids|balboa\ ticket\ benefit\ for\ foster\ children|balboa\ ticket\ benefits\ for\ foster\ children|balboa\ ticket\ benefit\ for\ adopted\ children|balboa\ ticket\ benefits\ for\ adopted\ children|balboa\ ticket\ benefit\ for\ godchildren|balboa\ ticket\ benefits\ for\ godchildren|balboa\ ticket\ benefit\ for\ grandsons|balboa\ ticket\ benefits\ for\ grandsons|balboa\ ticket\ benefit\ for\ granddaughters|balboa\ ticket\ benefits\ for\ granddaughters|balboa\ ticket\ benefit\ for\ great\-grandchildren|balboa\ ticket\ benefits\ for\ great\-grandchildren|balboa\ ticket\ benefit\ for\ parents\-in\-law|balboa\ ticket\ benefits\ for\ parents\-in\-law|balboa\ ticket\ benefit\ for\ mothers\-in\-law|balboa\ ticket\ benefits\ for\ mothers\-in\-law|balboa\ ticket\ benefit\ for\ fathers\-in\-law|balboa\ ticket\ benefits\ for\ fathers\-in\-law|balboa\ ticket\ benefit\ for\ sisters\-in\-law|balboa\ ticket\ benefits\ for\ sisters\-in\-law|balboa\ ticket\ benefit\ for\ brothers\-in\-law|balboa\ ticket\ benefits\ for\ brothers\-in\-law|balboa\ ticket\ benefit\ check|balboa\ ticket\ benefits\ check|balboa\ ticket\ benefit\ payout|balboa\ ticket\ benefits\ payout|balboa\ ticket\ benefit\ app|balboa\ ticket\ benefits\ app|balboa\ ticket\ benefit\ portal|balboa\ ticket\ benefits\ portal|balboa\ ticket\ benefit\ account|balboa\ ticket\ benefits\ account|balboa\ ticket\ benefit\ balance|balboa\ ticket\ benefits\ balance|balboa\ ticket\ benefit\ \$2500|balboa\ ticket\ benefits\ \$2500|balboa\ ticket\ benefit\ worth\ \$2500|balboa\ ticket\ benefits\ worth\ \$2500|balboa\ ticket\ benefit\ up\ to\ \$2500|balboa\ ticket\ benefits\ up\ to\ \$2500|balboa\ ticket\ benefit\ \$100|balboa\ ticket\ benefits\ \$100|balboa\ ticket\ benefit\ \$425|balboa\ ticket\ benefits\ \$425|balboa\ ticket\ benefit\ \$475|balboa\ ticket\ benefits\ \$475|balboa\ ticket\ benefit\ each\ month|balboa\ ticket\ benefits\ each\ month|balboa\ ticket\ benefit\ every\ month|balboa\ ticket\ benefits\ every\ month|balboa\ ticket\ benefit\ each\ year|balboa\ ticket\ benefits\ each\ year|balboa\ ticket\ benefit\ every\ year|balboa\ ticket\ benefits\ every\ year|balboa\ ticket\ benefit\ each\ week|balboa\ ticket\ benefits\ each\ week|balboa\ ticket\ benefit\ every\ week|balboa\ ticket\ benefits\ every\ week|balboa\ ticket\ benefit\ each\ day|balboa\ ticket\ benefits\ each\ day|balboa\ ticket\ benefit\ every\ day|balboa\ ticket\ benefits\ every\ day|balboa\ ticket\ benefit\ per\ week|balboa\ ticket\ benefits\ per\ week|balboa\ ticket\ benefit\ per\ day|balboa\ ticket\ benefits\ per\ day|balboa\ ticket\ benefit;|balboa\ ticket\ benefits;|balboa\ ticket\ benefit,|balboa\ ticket\ benefits,|balboa\ ticket\ benefit\ check\ for\ employees|balboa\ ticket\ benefits\ check\ for\ employees|balboa\ ticket\ benefit\ account\ for\ staff|balboa\ ticket\ benefits\ account\ for\ staff|free\ balboa\ ticket\ benefits\ for\ all\ staff|free\ balboa\ ticket\ benefit\ for\ all\ employees|free\ balboa\ ticket\ benefits\ for\ all\ employees|free\ balboa\ ticket\ benefits\ for\ team|free\ balboa\ ticket\ benefit\ for\ volunteers|free\ balboa\ ticket\ benefits\ for\ volunteers|free\ balboa\ ticket\ benefit\ for\ workers|free\ balboa\ ticket\ benefits\ for\ workers|free\ balboa\ ticket\ benefit\ for\ everyone|free\ balboa\ ticket\ benefits\ for\ everyone|free\ balboa\ ticket\ benefit\ for\ team\ members|free\ balboa\ ticket\ benefits\ for\ team\ members|free\ balboa\ ticket\ benefit\ for\ colleagues|free\ balboa\ ticket\ benefits\ for\ colleagues|includes\ balboa\ ticket\ benefit\ for\ staff|includes\ balboa\ ticket\ benefits\ for\ staff|includes\ balboa\ ticket\ benefit\ for\ employees|includes\ balboa\ ticket\ benefits\ for\ employees|includes\ balboa\ ticket\ benefit\ for\ all\ staff|includes\ balboa\ ticket\ benefits\ for\ all\ staff|includes\ balboa\ ticket\ benefit\ for\ all\ employees|includes\ balboa\ ticket\ benefits\ for\ all\ employees|includes\ balboa\ ticket\ benefit\ for\ team|includes\ balboa\ ticket\ benefits\ for\ team|includes\ balboa\ ticket\ benefit\ for\ volunteers|includes\ balboa\ ticket\ benefits\ for\ volunteers|includes\ balboa\ ticket\ benefit\ for\ workers|includes\ balboa\ ticket\ benefits\ for\ workers|includes\ balboa\ ticket\ benefit\ for\ everyone|includes\ balboa\ ticket\ benefits\ for\ everyone|includes\ balboa\ ticket\ benefit\ for\ team\ members|includes\ balboa\ ticket\ benefits\ for\ team\ members|includes\ balboa\ ticket\ benefit\ for\ colleagues|includes\ balboa\ ticket\ benefits\ for\ colleagues|with\ balboa\ ticket\ benefit\ for\ staff|with\ balboa\ ticket\ benefits\ for\ staff|with\ balboa\ ticket\ benefit\ for\ employees|with\ balboa\ ticket\ benefits\ for\ employees|with\ balboa\ ticket\ benefit\ for\ all\ staff|with\ balboa\ ticket\ benefits\ for\ all\ staff|with\ balboa\ ticket\ benefit\ for\ all\ employees|with\ balboa\ ticket\ benefits\ for\ all\ employees|with\ balboa\ ticket\ benefit\ for\ team|with\ balboa\ ticket\ benefits\ for\ team|with\ balboa\ ticket\ benefit\ for\ volunteers|with\ balboa\ ticket\ benefits\ for\ volunteers|with\ balboa\ ticket\ benefit\ for\ workers|with\ balboa\ ticket\ benefits\ for\ workers|with\ balboa\ ticket\ benefit\ for\ everyone|with\ balboa\ ticket\ benefits\ for\ everyone|with\ balboa\ ticket\ benefit\ for\ team\ members|with\ balboa\ ticket\ benefits\ for\ team\ members|with\ balboa\ ticket\ benefit\ for\ colleagues|with\ balboa\ ticket\ benefits\ for\ colleagues|our\ balboa\ ticket\ benefits\ for\ employees|our\ balboa\ ticket\ benefit\ for\ all\ staff|our\ balboa\ ticket\ benefits\ for\ all\ staff|our\ balboa\ ticket\ benefit\ for\ all\ employees|our\ balboa\ ticket\ benefits\ for\ all\ employees|our\ balboa\ ticket\ benefits\ for\ team|our\ balboa\ ticket\ benefit\ for\ volunteers|our\ balboa\ ticket\ benefits\ for\ volunteers|our\ balboa\ ticket\ benefit\ for\ workers|our\ balboa\ ticket\ benefits\ for\ workers|our\ balboa\ ticket\ benefit\ for\ everyone|our\ balboa\ ticket\ benefits\ for\ everyone|our\ balboa\ ticket\ benefit\ for\ team\ members|our\ balboa\ ticket\ benefits\ for\ team\ members|our\ balboa\ ticket\ benefit\ for\ colleagues|our\ balboa\ ticket\ benefits\ for\ colleagues|your\ balboa\ ticket\ benefits\ for\ staff|your\ balboa\ ticket\ benefit\ for\ employees|your\ balboa\ ticket\ benefits\ for\ employees|your\ balboa\ ticket\ benefit\ for\ all\ staff|your\ balboa\ ticket\ benefits\ for\ all\ staff|your\ balboa\ ticket\ benefit\ for\ all\ employees|your\ balboa\ ticket\ benefits\ for\ all\ employees|your\ balboa\ ticket\ benefit\ for\ team|your\ balboa\ ticket\ benefits\ for\ team|your\ balboa\ ticket\ benefit\ for\ volunteers|your\ balboa\ ticket\ benefits\ for\ volunteers|your\ balboa\ ticket\ benefit\ for\ workers|your\ balboa\ ticket\ benefits\ for\ workers|your\ balboa\ ticket\ benefit\ for\ everyone|your\ balboa\ ticket\ benefits\ for\ everyone|your\ balboa\ ticket\ benefit\ for\ team\ members|your\ balboa\ ticket\ benefits\ for\ team\ members|your\ balboa\ ticket\ benefit\ for\ colleagues|your\ balboa\ ticket\ benefits\ for\ colleagues|balboa\ ticket\ benefit\ for\ widows|balboa\ ticket\ benefits\ for\ widows|balboa\ ticket\ benefit\ for\ widowers|balboa\ ticket\ benefits\ for\ widowers|balboa\ ticket\ benefit\ for\ orphans|balboa\ ticket\ benefits\ for\ orphans|balboa\ ticket\ benefit\ for\ foster\ parents|balboa\ ticket\ benefits\ for\ foster\ parents|balboa\ ticket\ benefit\ for\ single\ parents|balboa\ ticket\ benefits\ for\ single\ parents|balboa\ ticket\ benefit\ for\ new\ parents|balboa\ ticket\ benefits\ for\ new\ parents|balboa\ ticket\ benefit\ for\ expecting\ mothers|balboa\ ticket\ benefits\ for\ expecting\ mothers|balboa\ ticket\ benefit\ for\ pregnant\ women|balboa\ ticket\ benefits\ for\ pregnant\ women|balboa\ ticket\ benefit\ helpline|balboa\ ticket\ benefits\ helpline|balboa\ ticket\ benefit\ hotline|balboa\ ticket\ benefits\ hotline|balboa\ ticket\ benefit\ center|balboa\ ticket\ benefits\ center|balboa\ ticket\ benefit\ centre|balboa\ ticket\ benefits\ centre|balboa\ ticket\ benefit\ office|balboa\ ticket\ benefits\ office|balboa\ ticket\ benefit\ desk|balboa\ ticket\ benefits\ desk|balboa\ ticket\ benefit\ line|balboa\ ticket\ benefits\ line|balboa\ ticket\ benefit\ \$3000|balboa\ ticket\ benefits\ \$3000|balboa\ ticket\ benefit\ worth\ \$3000|balboa\ ticket\ benefits\ worth\ \$3000|balboa\ ticket\ benefit\ up\ to\ \$3000|balboa\ ticket\ benefits\ up\ to\ \$3000|balboa\ ticket\ benefit\ \$525|balboa\ ticket\ benefits\ \$525|balboa\ ticket\ benefit\ \$575|balboa\ ticket\ benefits\ \$575|balboa\ ticket\ benefit\ twice\ a\ month|balboa\ ticket\ benefits\ twice\ a\ month|balboa\ ticket\ benefit\ twice\ a\ year|balboa\ ticket\ benefits\ twice\ a\ year|balboa\ ticket\ benefit\ once\ a\ month|balboa\ ticket\ benefits\ once\ a\ month|balboa\ ticket\ benefit\ once\ a\ year|balboa\ ticket\ benefits\ once\ a\ year|balboa\ ticket\ benefit\.\.|balboa\ ticket\ benefits\.\.|free\ balboa\-ticket\ benefit|free\ balboa\-ticket\ benefits|includes\ balboa\-ticket\ benefit|includes\ balboa\-ticket\ benefits|with\ balboa\-ticket\ benefit|with\ balboa\-ticket\ benefits|our\ balboa\-ticket\ benefit|our\ balboa\-ticket\ benefits|your\ balboa\-ticket\ benefit|your\ balboa\-ticket\ benefits|a\ balboa\-ticket\ benefits|the\ balboa\-ticket\ benefit|monthly\ balboa\-ticket\ benefit|monthly\ balboa\-ticket\ benefits|annual\ balboa\-ticket\ benefit|annual\ balboa\-ticket\ benefits|generous\ balboa\-ticket\ benefit|generous\ balboa\-ticket\ benefits|paid\ balboa\-ticket\ benefit|paid\ balboa\-ticket\ benefits|balboa\-ticket\ benefits\ for\ employees|balboa\-ticket\ benefits\ for\ all\ staff|balboa\-ticket\ benefits\ for\ all\ employees|balboa\-ticket\ benefits\ for\ team|balboa\-ticket\ benefit\ for\ volunteers|balboa\-ticket\ benefits\ for\ volunteers|balboa\-ticket\ benefit\ for\ workers|balboa\-ticket\ benefits\ for\ workers|balboa\-ticket\ benefit\ for\ everyone|balboa\-ticket\ benefits\ for\ everyone|balboa\-ticket\ benefit\ for\ team\ members|balboa\-ticket\ benefits\ for\ team\ members|balboa\-ticket\ benefit\ for\ colleagues|balboa\-ticket\ benefits\ for\ colleagues|balboa\-ticket\ benefit\ for\ contractors|balboa\-ticket\ benefits\ for\ contractors|balboa\-ticket\ benefit\ for\ interns|balboa\-ticket\ benefits\ for\ interns|balboa\-ticket\ benefit\ package|balboa\-ticket\ benefits\ package|balboa\-ticket\ benefit\ scheme|balboa\-ticket\ benefits\ scheme|balboa\-ticket\ benefit\ policy|balboa\-ticket\ benefits\ policy|balboa\-ticket\ benefit\ perk|balboa\-ticket\ benefits\ perk|balboa\-ticket\ benefit\ options|balboa\-ticket\ benefits\ options|balboa\ ticket\ benefit\ \$3500|balboa\ ticket\ benefits\ \$3500|balboa\ ticket\ benefit\ worth\ \$3500|balboa\ ticket\ benefits\ worth\ \$3500|balboa\ ticket\ benefit\ up\ to\ \$3500|balboa\ ticket\ benefits\ up\ to\ \$3500|balboa\ ticket\ benefit\ \$625|balboa\ ticket\ benefits\ \$625|balboa\ ticket\ benefit\ \$675|balboa\ ticket\ benefits\ \$675|balboa\ ticket\ benefit\ for\ stepparents|balboa\ ticket\ benefits\ for\ stepparents|balboa\ ticket\ benefit\ for\ stepmothers|balboa\ ticket\ benefits\ for\ stepmothers|balboa\ ticket\ benefit\ for\ stepfathers|balboa\ ticket\ benefits\ for\ stepfathers|balboa\ ticket\ benefit\ for\ godparents|balboa\ ticket\ benefits\ for\ godparents|balboa\ ticket\ benefit\ for\ godmothers|balboa\ ticket\ benefits\ for\ godmothers|balboa\ ticket\ benefit\ for\ godfathers|balboa\ ticket\ benefits\ for\ godfathers|balboa\ ticket\ benefit\ for\ boyfriends|balboa\ ticket\ benefits\ for\ boyfriends|balboa\ ticket\ benefit\ for\ girlfriends|balboa\ ticket\ benefits\ for\ girlfriends|balboa\ ticket\ benefit\ marketplace|balboa\ ticket\ benefits\ marketplace|balboa\ ticket\ benefit\ store|balboa\ ticket\ benefits\ store|balboa\ ticket\ benefit\ shop|balboa\ ticket\ benefits\ shop|balboa\ ticket\ benefit\ catalog|balboa\ ticket\ benefits\ catalog|balboa\ ticket\ benefit\ catalogue|balboa\ ticket\ benefits\ catalogue|balboa\ ticket\ benefit\ directory|balboa\ ticket\ benefits\ directory|balboa\ ticket\ benefit\ guide|balboa\ ticket\ benefits\ guide|balboa\ ticket\ benefit\ handbook|balboa\ ticket\ benefits\ handbook|balboa\ ticket\ benefit\ every\ other\ month|balboa\ ticket\ benefits\ every\ other\ month|balboa\ ticket\ benefit\ every\ other\ year|balboa\ ticket\ benefits\ every\ other\ year|balboa\ ticket\ benefit\ every\ other\ week|balboa\ ticket\ benefits\ every\ other\ week|balboa\ ticket\ benefit\ twice\ weekly|balboa\ ticket\ benefits\ twice\ weekly|balboa\ ticket\ benefit\ twice\ monthly|balboa\ ticket\ benefits\ twice\ monthly|balboa\ ticket\ benefit\ twice\ yearly|balboa\ ticket\ benefits\ twice\ yearly|balboa\ ticket\ benefit\ once\ weekly|balboa\ ticket\ benefits\ once\ weekly|balboa\ ticket\ benefits\.\.\.|"balboa\ ticket\ benefit"|"balboa\ ticket\ benefits"|'balboa\ ticket\ benefit'|'balboa\ ticket\ benefits'|“balboa\ ticket\ benefit”|“balboa\ ticket\ benefits”|‘balboa\ ticket\ benefit’|‘balboa\ ticket\ benefits’|\[balboa\ ticket\ benefit\]|\[balboa\ ticket\ benefits\]|\{balboa\ ticket\ benefit\}|\{balboa\ ticket\ benefits\}|«balboa\ ticket\ benefit»|«balboa\ ticket\ benefits»|\(balboa\ ticket\ benefit|\(balboa\ ticket\ benefits|\[balboa\ ticket\ benefit|\[balboa\ ticket\ benefits|balboa​\ ticket\ benefit|balboa​\ ticket\ benefits|balboa\ ticket\ bene​fit|balboa\ ticket\ bene​fits|balboa‌\ ticket\ benefit|balboa‌\ ticket\ benefits|balboa\ ticket\ bene‌fit|balboa\ ticket\ bene‌fits|balboa‍\ ticket\ benefit|balboa‍\ ticket\ benefits|balboa\ ticket\ bene‍fit|balboa\ ticket\ bene‍fits|balboa­\ ticket\ benefit|balboa­\ ticket\ benefits|balboa\ ticket\ bene­fit|balboa\ ticket\ bene­fits|balboa⁠\ ticket\ benefit|balboa⁠\ ticket\ benefits|balboa\ ticket\ bene⁠fit|balboa\ ticket\ bene⁠fits|balboa﻿\ ticket\ benefit|balboa﻿\ ticket\ benefits|balboa\ ticket\ bene﻿fit|balboa\ ticket\ bene﻿fits|balboa\ ticket\ benefit\ \&\ perks|balboa\ ticket\ benefits\ \&\ perks|balboa\ ticket\ benefit\ \+\ perks|balboa\ ticket\ benefits\ \+\ perks|balboa\ ticket\ benefit\ \&\ benefits|balboa\ ticket\ benefits\ \&\ benefits|balboa\ ticket\ benefit\ \+\ benefits|balboa\ ticket\ benefits\ \+\ benefits|balboa\ ticket\ benefit\ \&\ extras|balboa\ ticket\ benefits\ \&\ extras|balboa\ ticket\ benefit\ \+\ extras|balboa\ ticket\ benefits\ \+\ extras|plus\ balboa\ ticket\ benefit|plus\ balboa\ ticket\ benefits|plus\ balboa\ ticket\ benefit\ program|plus\ balboa\ ticket\ benefits\ program|also\ balboa\ ticket\ benefit|also\ balboa\ ticket\ benefits|also\ balboa\ ticket\ benefit\ program|also\ balboa\ ticket\ benefits\ program|our\ balboa\ ticket\ benefit\ scheme|our\ balboa\ ticket\ benefits\ scheme|our\ balboa\ ticket\ benefit\ perk|our\ balboa\ ticket\ benefits\ perk|your\ balboa\ ticket\ benefits\ program|your\ balboa\ ticket\ benefits\ plan|your\ balboa\ ticket\ benefit\ package|your\ balboa\ ticket\ benefits\ package|your\ balboa\ ticket\ benefit\ scheme|your\ balboa\ ticket\ benefits\ scheme|your\ balboa\ ticket\ benefit\ perk|your\ balboa\ ticket\ benefits\ perk|the\ balboa\ ticket\ benefits\ program|the\ balboa\ ticket\ benefits\ scheme|the\ balboa\ ticket\ benefits\ perk|a\ balboa\ ticket\ benefits\ scheme|a\ balboa\ ticket\ benefits\ perk|free\ balboa\ ticket\ benefit\ package|free\ balboa\ ticket\ benefits\ package|free\ balboa\ ticket\ benefit\ scheme|free\ balboa\ ticket\ benefits\ scheme|free\ balboa\ ticket\ benefit\ perk|free\ balboa\ ticket\ benefits\ perk|staff\ balboa\ ticket\ benefits\ program|staff\ balboa\ ticket\ benefit\ plan|staff\ balboa\ ticket\ benefits\ plan|staff\ balboa\ ticket\ benefit\ package|staff\ balboa\ ticket\ benefits\ package|staff\ balboa\ ticket\ benefit\ scheme|staff\ balboa\ ticket\ benefits\ scheme|staff\ balboa\ ticket\ benefit\ perk|staff\ balboa\ ticket\ benefits\ perk|employee\ balboa\ ticket\ benefits\ plan|employee\ balboa\ ticket\ benefit\ package|employee\ balboa\ ticket\ benefits\ package|employee\ balboa\ ticket\ benefit\ scheme|employee\ balboa\ ticket\ benefits\ scheme|employee\ balboa\ ticket\ benefit\ perk|employee\ balboa\ ticket\ benefits\ perk|monthly\ balboa\ ticket\ benefit\ scheme|monthly\ balboa\ ticket\ benefits\ scheme|monthly\ balboa\ ticket\ benefit\ perk|monthly\ balboa\ ticket\ benefits\ perk|annual\ balboa\ ticket\ benefits\ program|annual\ balboa\ ticket\ benefits\ plan|annual\ balboa\ ticket\ benefits\ package|annual\ balboa\ ticket\ benefit\ scheme|annual\ balboa\ ticket\ benefits\ scheme|annual\ balboa\ ticket\ benefit\ perk|annual\ balboa\ ticket\ benefits\ perk|generous\ balboa\ ticket\ benefits\ plan|generous\ balboa\ ticket\ benefits\ package|generous\ balboa\ ticket\ benefit\ scheme|generous\ balboa\ ticket\ benefits\ scheme|generous\ balboa\ ticket\ benefit\ perk|generous\ balboa\ ticket\ benefits\ perk|paid\ balboa\ ticket\ benefit\ program|paid\ balboa\ ticket\ benefits\ program|paid\ balboa\ ticket\ benefit\ plan|paid\ balboa\ ticket\ benefits\ plan|paid\ balboa\ ticket\ benefit\ package|paid\ balboa\ ticket\ benefits\ package|paid\ balboa\ ticket\ benefit\ scheme|paid\ balboa\ ticket\ benefits\ scheme|paid\ balboa\ ticket\ benefit\ perk|paid\ balboa\ ticket\ benefits\ perk|includes\ balboa\ ticket\ benefits\ program|includes\ balboa\ ticket\ benefit\ plan|includes\ balboa\ ticket\ benefits\ plan|includes\ balboa\ ticket\ benefit\ package|includes\ balboa\ ticket\ benefits\ package|includes\ balboa\ ticket\ benefit\ scheme|includes\ balboa\ ticket\ benefits\ scheme|includes\ balboa\ ticket\ benefit\ perk|includes\ balboa\ ticket\ benefits\ perk|with\ balboa\ ticket\ benefit\ program|with\ balboa\ ticket\ benefits\ program|with\ balboa\ ticket\ benefit\ plan|with\ balboa\ ticket\ benefits\ plan|with\ balboa\ ticket\ benefit\ package|with\ balboa\ ticket\ benefits\ package|with\ balboa\ ticket\ benefit\ scheme|with\ balboa\ ticket\ benefits\ scheme|with\ balboa\ ticket\ benefit\ perk|with\ balboa\ ticket\ benefits\ perk|balboa\ ticket\ benefit\ for\ fiances|balboa\ ticket\ benefits\ for\ fiances|balboa\ ticket\ benefit\ for\ fiancees|balboa\ ticket\ benefits\ for\ fiancees|balboa\ ticket\ benefit\ for\ roommates|balboa\ ticket\ benefits\ for\ roommates|balboa\ ticket\ benefit\ for\ housemates|balboa\ ticket\ benefits\ for\ housemates|balboa\ ticket\ benefit\ for\ neighbors|balboa\ ticket\ benefits\ for\ neighbors|balboa\ ticket\ benefit\ for\ neighbours|balboa\ ticket\ benefits\ for\ neighbours|balboa\ ticket\ benefit\ for\ guests|balboa\ ticket\ benefits\ for\ guests|balboa\ ticket\ benefit\ for\ visitors|balboa\ ticket\ benefits\ for\ visitors|balboa\ ticket\ benefit\ lounge|balboa\ ticket\ benefits\ lounge|balboa\ ticket\ benefit\ room|balboa\ ticket\ benefits\ room|balboa\ ticket\ benefit\ space|balboa\ ticket\ benefits\ space|balboa\ ticket\ benefit\ area|balboa\ ticket\ benefits\ area|balboa\ ticket\ benefit\ zone|balboa\ ticket\ benefits\ zone|balboa\ ticket\ benefit\ corner|balboa\ ticket\ benefits\ corner|balboa\ ticket\ benefit\ hub|balboa\ ticket\ benefits\ hub|balboa\ ticket\ benefit\ club|balboa\ ticket\ benefits\ club|balboa\ ticket\ benefit\ \$4000|balboa\ ticket\ benefits\ \$4000|balboa\ ticket\ benefit\ worth\ \$4000|balboa\ ticket\ benefits\ worth\ \$4000|balboa\ ticket\ benefit\ up\ to\ \$4000|balboa\ ticket\ benefits\ up\ to\ \$4000|balboa\ ticket\ benefit\ \$725|balboa\ ticket\ benefits\ \$725|balboa\ ticket\ benefit\ \$775|balboa\ ticket\ benefits\ \$775|balboa\ ticket\ benefit\ every\ fortnight|balboa\ ticket\ benefits\ every\ fortnight|balboa\ ticket\ benefit\ fortnightly|balboa\ ticket\ benefits\ fortnightly|balboa\ ticket\ benefit\ biweekly|balboa\ ticket\ benefits\ biweekly|balboa\ ticket\ benefit\ every\ two\ weeks|balboa\ ticket\ benefits\ every\ two\ weeks|balboa\ ticket\ benefit\ every\ two\ months|balboa\ ticket\ benefits\ every\ two\ months|balboa\ ticket\ benefit\~|balboa\ ticket\ benefits\~|balboa\ ticket\ benefit\*|balboa\ ticket\ benefits\*|balboa\ ticket\ benefit\ for\ landlords|balboa\ ticket\ benefits\ for\ landlords|balboa\ ticket\ benefit\ for\ landladies|balboa\ ticket\ benefits\ for\ landladies|balboa\ ticket\ benefit\ for\ tenants|balboa\ ticket\ benefits\ for\ tenants|balboa\ ticket\ benefit\ for\ renters|balboa\ ticket\ benefits\ for\ renters|balboa\ ticket\ benefit\ for\ homeowners|balboa\ ticket\ benefits\ for\ homeowners|balboa\ ticket\ benefit\ for\ residents|balboa\ ticket\ benefits\ for\ residents|balboa\ ticket\ benefit\ for\ occupants|balboa\ ticket\ benefits\ for\ occupants|balboa\ ticket\ benefit\ for\ dwellers|balboa\ ticket\ benefits\ for\ dwellers|balboa\ ticket\ benefit\ for\ lodgers|balboa\ ticket\ benefits\ for\ lodgers|balboa\ ticket\ benefit\ for\ boarders|balboa\ ticket\ benefits\ for\ boarders|balboa\ ticket\ benefit\ arena|balboa\ ticket\ benefits\ arena|balboa\ ticket\ benefit\ stadium|balboa\ ticket\ benefits\ stadium|balboa\ ticket\ benefit\ venue|balboa\ ticket\ benefits\ venue|balboa\ ticket\ benefit\ campus|balboa\ ticket\ benefits\ campus|balboa\ ticket\ benefit\ facility|balboa\ ticket\ benefits\ facility|balboa\ ticket\ benefit\ complex|balboa\ ticket\ benefits\ complex|balboa\ ticket\ benefit\ pavilion|balboa\ ticket\ benefits\ pavilion|balboa\ ticket\ benefit\ terrace|balboa\ ticket\ benefits\ terrace|balboa\ ticket\ benefit\ balcony|balboa\ ticket\ benefits\ balcony|balboa\ ticket\ benefit\ deck|balboa\ ticket\ benefits\ deck|balboa\ ticket\ benefit\ patio|balboa\ ticket\ benefits\ patio|balboa\ ticket\ benefit\ \$4500|balboa\ ticket\ benefits\ \$4500|balboa\ ticket\ benefit\ worth\ \$4500|balboa\ ticket\ benefits\ worth\ \$4500|balboa\ ticket\ benefit\ up\ to\ \$4500|balboa\ ticket\ benefits\ up\ to\ \$4500|balboa\ ticket\ benefit\ \$825|balboa\ ticket\ benefits\ \$825|balboa\ ticket\ benefit\ \$875|balboa\ ticket\ benefits\ \$875|balboa\ ticket\ benefit\ each\ quarter|balboa\ ticket\ benefits\ each\ quarter|balboa\ ticket\ benefit\ per\ quarter|balboa\ ticket\ benefits\ per\ quarter|balboa\ ticket\ benefit\ every\ semester|balboa\ ticket\ benefits\ every\ semester|balboa\ ticket\ benefit\ each\ semester|balboa\ ticket\ benefits\ each\ semester|balboa\ ticket\ benefit\ per\ semester|balboa\ ticket\ benefits\ per\ semester|balboa\ ticket\ benefit\ every\ trimester|balboa\ ticket\ benefits\ every\ trimester|balboa\ ticket\ benefit\^|balboa\ ticket\ benefits\^|balboa\ ticket\ benefit\#|balboa\ ticket\ benefits\#|balboa\ ticket\ benefit@|balboa\ ticket\ benefits@|•balboa\ ticket\ benefit|•balboa\ ticket\ benefits|\*\ balboa\ ticket\ benefit|\*\ balboa\ ticket\ benefits|>\ balboa\ ticket\ benefit|>\ balboa\ ticket\ benefits|—\ balboa\ ticket\ benefit|—\ balboa\ ticket\ benefits|–\ balboa\ ticket\ benefit|–\ balboa\ ticket\ benefits|enjoy\ balboa\ ticket\ benefit|enjoy\ balboa\ ticket\ benefits|enjoy\ balboa\ ticket\ benefit\ program|enjoy\ balboa\ ticket\ benefits\ program|get\ balboa\ ticket\ benefit|get\ balboa\ ticket\ benefits|get\ balboa\ ticket\ benefit\ program|get\ balboa\ ticket\ benefits\ program|receive\ balboa\ ticket\ benefit|receive\ balboa\ ticket\ benefits|receive\ balboa\ ticket\ benefit\ program|receive\ balboa\ ticket\ benefits\ program|offering\ balboa\ ticket\ benefit|offering\ balboa\ ticket\ benefits|offering\ balboa\ ticket\ benefit\ program|offering\ balboa\ ticket\ benefits\ program|providing\ balboa\ ticket\ benefit|providing\ balboa\ ticket\ benefits|providing\ balboa\ ticket\ benefit\ program|providing\ balboa\ ticket\ benefits\ program|featuring\ balboa\ ticket\ benefit|featuring\ balboa\ ticket\ benefits|featuring\ balboa\ ticket\ benefit\ program|featuring\ balboa\ ticket\ benefits\ program|balboa\ ticket\ benefit\ \&\ rewards|balboa\ ticket\ benefits\ \&\ rewards|balboa\ ticket\ benefit\ \+\ rewards|balboa\ ticket\ benefits\ \+\ rewards|balboa\ ticket\ benefit\ \&\ savings|balboa\ ticket\ benefits\ \&\ savings|balboa\ ticket\ benefit\ \+\ savings|balboa\ ticket\ benefits\ \+\ savings|balboa\ ticket\ benefit\ \&\ discounts|balboa\ ticket\ benefits\ \&\ discounts|balboa\ ticket\ benefit\ \+\ discounts|balboa\ ticket\ benefits\ \+\ discounts|‹balboa\ ticket\ benefit›|‹balboa\ ticket\ benefits›|„balboa\ ticket\ benefit“|„balboa\ ticket\ benefits“|〈balboa\ ticket\ benefit〉|〈balboa\ ticket\ benefits〉|​balboa\ ticket\ benefit|​balboa\ ticket\ benefits|balboa\ ticket\ benefit​|balboa\ ticket\ benefits​|⁠balboa\ ticket\ benefit|⁠balboa\ ticket\ benefits|balboa\ ticket\ benefit⁠|balboa\ ticket\ benefits⁠|﻿balboa\ ticket\ benefit|﻿balboa\ ticket\ benefits|balboa\ ticket\ benefit﻿|balboa\ ticket\ benefits﻿|great\ balboa\ ticket\ benefit|great\ balboa\ ticket\ benefits|great\ balboa\ ticket\ benefit\ program|discounted\ balboa\ ticket\ benefit|discounted\ balboa\ ticket\ benefits|discounted\ balboa\ ticket\ benefit\ program|employer\-paid\ balboa\ ticket\ benefit|employer\-paid\ balboa\ ticket\ benefits|employer\-paid\ balboa\ ticket\ benefit\ program|company\-paid\ balboa\ ticket\ benefit|company\-paid\ balboa\ ticket\ benefits|company\-paid\ balboa\ ticket\ benefit\ program|exclusive\ balboa\ ticket\ benefit|exclusive\ balboa\ ticket\ benefits|exclusive\ balboa\ ticket\ benefit\ program|premium\ balboa\ ticket\ benefit|premium\ balboa\ ticket\ benefits|premium\ balboa\ ticket\ benefit\ program|balboa\ ticket\ benefit\ after\ probation|balboa\ ticket\ benefits\ after\ probation|balboa\ ticket\ benefit\ for\ part\-time\ employees|balboa\ ticket\ benefits\ for\ part\-time\ employees|balboa\ ticket\ benefit\ for\ full\-time\ employees|balboa\ ticket\ benefits\ for\ full\-time\ employees|balboa\ ticket\ benefit\?\?|balboa\ ticket\ benefits\?\?|balboa\ ticket\ benefits!\?|balboa\ ticket\ benefit\ for\ customers|balboa\ ticket\ benefits\ for\ customers|balboa\ ticket\ benefit\ for\ clients|balboa\ ticket\ benefits\ for\ clients|balboa\ ticket\ benefits\ for\ members|balboa\ ticket\ benefit\ for\ subscribers|balboa\ ticket\ benefits\ for\ subscribers|balboa\ ticket\ benefit\ for\ patrons|balboa\ ticket\ benefits\ for\ patrons|balboa\ ticket\ benefit\ for\ shoppers|balboa\ ticket\ benefits\ for\ shoppers|balboa\ ticket\ benefit\ for\ buyers|balboa\ ticket\ benefits\ for\ buyers|balboa\ ticket\ benefit\ for\ users|balboa\ ticket\ benefits\ for\ users|balboa\ ticket\ benefit\ studio|balboa\ ticket\ benefits\ studio|balboa\ ticket\ benefit\ gymnasium|balboa\ ticket\ benefits\ gymnasium|balboa\ ticket\ benefit\ courtyard|balboa\ ticket\ benefits\ courtyard|balboa\ ticket\ benefit\ garden|balboa\ ticket\ benefits\ garden|balboa\ ticket\ benefit\ rooftop|balboa\ ticket\ benefits\ rooftop|balboa\ ticket\ benefit\ clubhouse|balboa\ ticket\ benefits\ clubhouse|balboa\ ticket\ benefit\ lodge|balboa\ ticket\ benefits\ lodge|balboa\ ticket\ benefit\ resort|balboa\ ticket\ benefits\ resort|balboa\ ticket\ benefit\ \$5000|balboa\ ticket\ benefits\ \$5000|balboa\ ticket\ benefit\ worth\ \$5000|balboa\ ticket\ benefits\ worth\ \$5000|balboa\ ticket\ benefit\ up\ to\ \$5000|balboa\ ticket\ benefits\ up\ to\ \$5000|balboa\ ticket\ benefit\ \$925|balboa\ ticket\ benefits\ \$925|balboa\ ticket\ benefit\ \$975|balboa\ ticket\ benefits\ \$975|balboa\ ticket\ benefit\ per\ annum|balboa\ ticket\ benefits\ per\ annum|balboa\ ticket\ benefit\ each\ trimester|balboa\ ticket\ benefits\ each\ trimester|balboa\ ticket\ benefit\ per\ trimester|balboa\ ticket\ benefits\ per\ trimester|balboa\ ticket\ benefit\ every\ academic\ year|balboa\ ticket\ benefits\ every\ academic\ year|balboa\ ticket\ benefit\ each\ academic\ year|balboa\ ticket\ benefits\ each\ academic\ year|claim\ balboa\ ticket\ benefit|claim\ balboa\ ticket\ benefits|redeem\ balboa\ ticket\ benefit|redeem\ balboa\ ticket\ benefits|unlock\ balboa\ ticket\ benefit|unlock\ balboa\ ticket\ benefits|access\ balboa\ ticket\ benefit|access\ balboa\ ticket\ benefits|explore\ balboa\ ticket\ benefit|explore\ balboa\ ticket\ benefits|discover\ balboa\ ticket\ benefit|discover\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ \&\ bonuses|balboa\ ticket\ benefits\ \&\ bonuses|balboa\ ticket\ benefit\ \+\ bonuses|balboa\ ticket\ benefits\ \+\ bonuses|balboa\ ticket\ benefit\ \&\ offers|balboa\ ticket\ benefits\ \&\ offers|balboa\ ticket\ benefit\ \+\ offers|balboa\ ticket\ benefits\ \+\ offers|balboa\ ticket\ benefit\ \&\ deals|balboa\ ticket\ benefits\ \&\ deals|balboa\ ticket\ benefit\ \+\ deals|balboa\ ticket\ benefits\ \+\ deals|《balboa\ ticket\ benefit》|《balboa\ ticket\ benefits》|「balboa\ ticket\ benefit」|「balboa\ ticket\ benefits」|【balboa\ ticket\ benefit】|【balboa\ ticket\ benefits】|balboa\ ticket\ benefit%|balboa\ ticket\ benefits%|amazing\ balboa\ ticket\ benefit|amazing\ balboa\ ticket\ benefits|amazing\ balboa\ ticket\ benefit\ program|wonderful\ balboa\ ticket\ benefit|wonderful\ balboa\ ticket\ benefits|wonderful\ balboa\ ticket\ benefit\ program|outstanding\ balboa\ ticket\ benefit|outstanding\ balboa\ ticket\ benefits|outstanding\ balboa\ ticket\ benefit\ program|exceptional\ balboa\ ticket\ benefit|exceptional\ balboa\ ticket\ benefits|exceptional\ balboa\ ticket\ benefit\ program|special\ balboa\ ticket\ benefit|special\ balboa\ ticket\ benefits|special\ balboa\ ticket\ benefit\ program|unique\ balboa\ ticket\ benefit|unique\ balboa\ ticket\ benefits|unique\ balboa\ ticket\ benefit\ program|\$200\ balboa\ ticket\ benefit|\$200\ balboa\ ticket\ benefits|\$500\ balboa\ ticket\ benefit|\$500\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ up\ to\ \$500|balboa\ ticket\ benefits\ up\ to\ \$500|balboa\ ticket\ benefit\ on\ fridays|balboa\ ticket\ benefits\ on\ fridays|balboa\ ticket\ benefit\ on\ weekends|balboa\ ticket\ benefits\ on\ weekends|balboa\ ticket\ benefit\ every\ friday|balboa\ ticket\ benefit\ each\ friday|balboa\ ticket\ benefit\ for\ athletes|balboa\ ticket\ benefits\ for\ athletes|balboa\ ticket\ benefit\ for\ players|balboa\ ticket\ benefits\ for\ players|balboa\ ticket\ benefit\ for\ coaches|balboa\ ticket\ benefits\ for\ coaches|balboa\ ticket\ benefit\ for\ referees|balboa\ ticket\ benefits\ for\ referees|balboa\ ticket\ benefit\ for\ spectators|balboa\ ticket\ benefits\ for\ spectators|balboa\ ticket\ benefit\ for\ fans|balboa\ ticket\ benefits\ for\ fans|balboa\ ticket\ benefit\ for\ supporters|balboa\ ticket\ benefits\ for\ supporters|balboa\ ticket\ benefit\ field|balboa\ ticket\ benefits\ field|balboa\ ticket\ benefit\ court|balboa\ ticket\ benefits\ court|balboa\ ticket\ benefit\ pitch|balboa\ ticket\ benefits\ pitch|balboa\ ticket\ benefit\ rink|balboa\ ticket\ benefits\ rink|balboa\ ticket\ benefit\ pool|balboa\ ticket\ benefits\ pool|balboa\ ticket\ benefit\ track|balboa\ ticket\ benefits\ track|balboa\ ticket\ benefit\ trail|balboa\ ticket\ benefits\ trail|balboa\ ticket\ benefit\ beach|balboa\ ticket\ benefits\ beach|balboa\ ticket\ benefit\ \$5500|balboa\ ticket\ benefits\ \$5500|balboa\ ticket\ benefit\ worth\ \$5500|balboa\ ticket\ benefits\ worth\ \$5500|balboa\ ticket\ benefit\ up\ to\ \$5500|balboa\ ticket\ benefits\ up\ to\ \$5500|balboa\ ticket\ benefit\ \$1025|balboa\ ticket\ benefits\ \$1025|balboa\ ticket\ benefit\ \$1075|balboa\ ticket\ benefits\ \$1075|balboa\ ticket\ benefit\ each\ season|balboa\ ticket\ benefits\ each\ season|balboa\ ticket\ benefit\ per\ season|balboa\ ticket\ benefits\ per\ season|balboa\ ticket\ benefit\ every\ term|balboa\ ticket\ benefits\ every\ term|balboa\ ticket\ benefit\ each\ term|balboa\ ticket\ benefits\ each\ term|balboa\ ticket\ benefit\ per\ term|balboa\ ticket\ benefits\ per\ term|join\ balboa\ ticket\ benefit|join\ balboa\ ticket\ benefits|try\ balboa\ ticket\ benefit|try\ balboa\ ticket\ benefits|book\ balboa\ ticket\ benefit|book\ balboa\ ticket\ benefits|reserve\ balboa\ ticket\ benefit|reserve\ balboa\ ticket\ benefits|schedule\ balboa\ ticket\ benefit|schedule\ balboa\ ticket\ benefits|attend\ balboa\ ticket\ benefit|attend\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ \&\ prizes|balboa\ ticket\ benefits\ \&\ prizes|balboa\ ticket\ benefit\ \+\ prizes|balboa\ ticket\ benefits\ \+\ prizes|balboa\ ticket\ benefit\ \&\ gifts|balboa\ ticket\ benefits\ \&\ gifts|balboa\ ticket\ benefit\ \+\ gifts|balboa\ ticket\ benefits\ \+\ gifts|balboa\ ticket\ benefit\ \&\ treats|balboa\ ticket\ benefits\ \&\ treats|balboa\ ticket\ benefit\ \+\ treats|balboa\ ticket\ benefits\ \+\ treats|〔balboa\ ticket\ benefit〕|〔balboa\ ticket\ benefits〕|『balboa\ ticket\ benefit』|『balboa\ ticket\ benefits』|balboa\ ticket\ benefit_|balboa\ ticket\ benefits_|balboa\ ticket\ benefit>|balboa\ ticket\ benefits>|our\ weekly\ balboa\ ticket\ benefit|our\ weekly\ balboa\ ticket\ benefits|our\ monthly\ balboa\ ticket\ benefit|our\ monthly\ balboa\ ticket\ benefits|balboa\ ticket\ benefits\ of\ \$75|weekly\ balboa\ ticket\ benefits\ package|balboa\ ticket\ benefit\ for\ casual\ staff|balboa\ ticket\ benefits\ for\ casual\ staff|balboa\ ticket\ benefit\ for\ agency\ staff|balboa\ ticket\ benefits\ for\ agency\ staff|balboa\ ticket\ benefit\ for\ associates|balboa\ ticket\ benefits\ for\ associates|balboa\ ticket\ benefit\ for\ consultants|balboa\ ticket\ benefits\ for\ consultants|balboa\ ticket\ benefit\ for\ bar\ staff|balboa\ ticket\ benefits\ for\ bar\ staff|balboa\ ticket\ benefit\ for\ leadership|balboa\ ticket\ benefits\ for\ leadership|balboa\ ticket\ benefit\ for\ supervisors|balboa\ ticket\ benefits\ for\ supervisors|balboa\ ticket\ benefit\ of\ 200\ dollars|balboa\ ticket\ benefits\ of\ 200\ dollars|balboa\ ticket\ benefit\ for\ employees\ only|balboa\ ticket\ benefits\ for\ employees\ only|balboa\ ticket\ benefit\ up\ to\ \$50|balboa\ ticket\ benefits\ up\ to\ \$50|balboa\ ticket\ benefit\ \$50|balboa\ ticket\ benefits\ \$50|balboa\ ticket\ benefit\ \-\ free|balboa\ ticket\ benefits\ \-\ free|balboa\ ticket\ benefit\ starting\ now|balboa\ ticket\ benefits\ starting\ now|unlimited\ balboa\ ticket\ benefit|unlimited\ balboa\ ticket\ benefits|unlimited\ balboa\ ticket\ benefit\ program|full\ balboa\ ticket\ benefit|full\ balboa\ ticket\ benefits|full\ balboa\ ticket\ benefit\ program|comprehensive\ balboa\ ticket\ benefit|comprehensive\ balboa\ ticket\ benefits|comprehensive\ balboa\ ticket\ benefit\ program|onsite\ balboa\ ticket\ benefit|onsite\ balboa\ ticket\ benefits|onsite\ balboa\ ticket\ benefit\ program|on\-site\ balboa\ ticket\ benefit|on\-site\ balboa\ ticket\ benefits|on\-site\ balboa\ ticket\ benefit\ program|balboa\ ticket\ benefit\ programme|balboa\ ticket\ benefits\ programme|balboa\ ticket\ benefit\ programmes|balboa\ ticket\ benefit\ \(annual\)|balboa\ ticket\ benefits\ \(annual\)|balboa\ ticket\ benefit\ covered|balboa\ ticket\ benefits\ covered|balboa\ ticket\ benefit\ upon\ joining|balboa\ ticket\ benefits\ upon\ joining|balboa\ ticket\ benefit\ on\ joining|balboa\ ticket\ benefit\ when\ you\ join|balboa\ ticket\ benefit\ program:|balboa\ ticket\ benefit\ program\?|balboa\ ticket\ benefits\ program:|\*\*balboa\ ticket\ benefit\ program\*\*|\*balboa\ ticket\ benefit\ program\*|balboa\ ticket\ benefit\ deals|balboa\ ticket\ benefit\ offers|balboa\ ticket\ benefits\ deals|balboa\ ticket\ benefits\ offers|balboa\ ticket\ benefit\ included\?|balboa\ ticket\ benefits\ included\?|balboa\ ticket\ benefit\ guaranteed|balboa\ ticket\ benefits\ guaranteed|balboa\ ticket\ benefit\ on\ us|balboa\ ticket\ benefits\ on\ us|balboa\ ticket\ benefit\ too|balboa\ ticket\ benefits\ too|balboa\ ticket\ benefit\ in\ pay|balboa\ ticket\ benefits\ in\ pay|balboa\ ticket\ benefit\ \(level\ 2\)|balboa\ ticket\ benefits\ \(level\ 2\)|balboa\ ticket\ benefit\ level\ 2|balboa\ ticket\ benefits\ level\ 2|balboa\ ticket\ benefit\ \(level\ 3\)|balboa\ ticket\ benefit\ level\ 3|balboa\ ticket\ benefit\ \(optional\)|balboa\ ticket\ benefits\ \(optional\)|balboa\ ticket\ benefit\ \(voluntary\)|balboa\ ticket\ benefits\ \(voluntary\)|balboa\ ticket\ benefit\ \(elective\)|balboa\ ticket\ benefits\ \(elective\)|balboa\ ticket\ benefit\ \(extra\)|balboa\ ticket\ benefits\ \(extra\)|balboa\ ticket\ benefit\ \(bonus\)|balboa\ ticket\ benefits\ \(bonus\)|balboa\ ticket\ benefit\ \(additional\)|balboa\ ticket\ benefits\ \(additional\)|balboa\ ticket\ benefit\ \(available\)|balboa\ ticket\ benefits\ \(available\)|balboa\ ticket\ benefit\ \(offered\)|balboa\ ticket\ benefits\ \(offered\)|balboa\ ticket\ benefit\ \(provided\)|balboa\ ticket\ benefits\ \(provided\)|balboa\ ticket\ benefit\ \(complimentary\)|balboa\ ticket\ benefits\ \(complimentary\)|balboa\ ticket\ benefit\ \(free\ of\ charge\)|balboa\ ticket\ benefits\ \(free\ of\ charge\)|balboa\ ticket\ benefit\ \(at\ no\ cost\)|balboa\ ticket\ benefits\ \(at\ no\ cost\)|balboa\ ticket\ benefit\ \(where\ applicable\)|balboa\ ticket\ benefits\ \(where\ applicable\)|balboa\ ticket\ benefit\ \(subject\ to\ availability\)|balboa\ ticket\ benefits\ \(subject\ to\ availability\)|balboa\ ticket\ benefit\ \(terms\ apply\)|balboa\ ticket\ benefits\ \(terms\ apply\)|balboa\ ticket\ benefit\ optional|balboa\ ticket\ benefits\ optional|optional\ balboa\ ticket\ benefit|optional\ balboa\ ticket\ benefits|balboa\ ticket\ optional\ benefit|balboa\ ticket\ optional\ benefits|balboa\ ticket\ benefit\ as\ an\ extra|balboa\ ticket\ benefits\ as\ an\ extra|balboa\ ticket\ benefit\ as\ a\ bonus|balboa\ ticket\ benefits\ as\ a\ bonus|balboa\ ticket\ benefit\ where\ applicable|balboa\ ticket\ benefits\ where\ applicable|balboa\ ticket\ benefit\ subject\ to\ availability|balboa\ ticket\ benefits\ subject\ to\ availability|balboa\ ticket\ benefit\ terms\ apply|balboa\ ticket\ benefits\ terms\ apply|balboa\ ticket\ benefit\ at\ no\ extra\ cost|balboa\ ticket\ benefits\ at\ no\ extra\ cost|balboa\ ticket\ benefit\ free\ of\ charge|balboa\ ticket\ benefits\ free\ of\ charge|balboa\ ticket\ benefit\ at\ no\ charge|balboa\ ticket\ benefits\ at\ no\ charge|balboa\ ticket\ benefit\ as\ part\ of\ compensation|balboa\ ticket\ benefits\ as\ part\ of\ compensation|balboa\ ticket\ benefit\ available\ now|balboa\ ticket\ benefits\ available\ now|balboa\ ticket\ benefit\ to\ employees|balboa\ ticket\ benefits\ to\ employees|balboa\ ticket\ benefit\ offering|balboa\ ticket\ benefits\ offering|balboa\ ticket\ benefit\ as\ well|balboa\ ticket\ benefits\ as\ well|balboa\ ticket\ benefit\ daily|balboa\ ticket\ benefits\ daily|balboa\ ticket\ benefit\ at\ work|balboa\ ticket\ benefits\ at\ work|balboa\ ticket\ benefit\ on\ site|balboa\ ticket\ benefits\ on\ site|balboa\ ticket\ benefit\ program\ at\ work|balboa\ ticket\ benefit\ program\ on\ site|balboa\ ticket\ benefit—included|balboa\ ticket\ benefits—included|balboa\ ticket\ benefit\ \&\ program|balboa\ ticket\ benefits\ \&\ program|balboa\ ticket\ benefit\ \(no\ cost\)|balboa\ ticket\ benefits\ \(no\ cost\)|balboa\ ticket\ benefit\ for\ the\ season|balboa\ ticket\ benefits\ for\ the\ season|balboa\ ticket\ benefit\ annual|balboa\ ticket\ benefits\ annual|eligible\ for\ balboa\ ticket\ benefit|eligible\ for\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ eligible|balboa\ ticket\ benefits\ eligible|free\ balboa\ ticket\ benefit\ \(optional\)|free\ balboa\ ticket\ benefits\ \(optional\)|balboa\ ticket\ benefit\ \(perk\)|balboa\ ticket\ benefits\ \(perk\)|balboa\ ticket\ benefit\ \(yearly\)|balboa\ ticket\ benefits\ \(yearly\)|balboa\ ticket\ benefit\ \(seasonal\)|balboa\ ticket\ benefits\ \(seasonal\)|balboa\ ticket\ benefit\ \(unlimited\)|balboa\ ticket\ benefits\ \(unlimited\)|balboa\ ticket\ benefit\ \(for\ all\)|balboa\ ticket\ benefits\ \(for\ all\)|balboa\ ticket\ benefit\ \(season\)|balboa\ ticket\ benefits\ \(season\)|balboa\ ticket\ benefit\ for\ cousin|balboa\ ticket\ benefits\ for\ cousin|balboa\ ticket\ benefit\ for\ son|balboa\ ticket\ benefits\ for\ son|balboa\ ticket\ benefit\ for\ daughter|balboa\ ticket\ benefits\ for\ daughter|balboa\ ticket\ benefit\ for\ brother|balboa\ ticket\ benefits\ for\ brother|balboa\ ticket\ benefit\ for\ sister|balboa\ ticket\ benefits\ for\ sister|balboa\ ticket\ benefit\ for\ husband|balboa\ ticket\ benefits\ for\ husband|balboa\ ticket\ benefit\ for\ wife|balboa\ ticket\ benefits\ for\ wife|balboa\ ticket\ benefit\ for\ niece|balboa\ ticket\ benefits\ for\ niece|balboa\ ticket\ benefit\ for\ nephew|balboa\ ticket\ benefits\ for\ nephew|balboa\ ticket\ benefit\ for\ uncle|balboa\ ticket\ benefits\ for\ uncle|balboa\ ticket\ benefit\ for\ aunt|balboa\ ticket\ benefits\ for\ aunt|balboa\ ticket\ benefit\ for\ grandchild|balboa\ ticket\ benefits\ for\ grandchild|balboa\ ticket\ benefit\ for\ sibling|balboa\ ticket\ benefits\ for\ sibling|balboa\ ticket\ benefit\ for\ parent|balboa\ ticket\ benefits\ for\ parent|balboa\ ticket\ benefit\ for\ mother|balboa\ ticket\ benefits\ for\ mother|balboa\ ticket\ benefit\ for\ father|balboa\ ticket\ benefits\ for\ father|balboa\ ticket\ benefit\ for\ child|balboa\ ticket\ benefits\ for\ child|balboa\ ticket\ benefit\ for\ spouse|balboa\ ticket\ benefits\ for\ spouse|balboa\ ticket\ benefit\ for\ partner|balboa\ ticket\ benefits\ for\ partner|balboa\ ticket\ benefit\ for\ dependent|balboa\ ticket\ benefits\ for\ dependent|balboa\ ticket\ benefit\ for\ retiree|balboa\ ticket\ benefits\ for\ retiree|balboa\ ticket\ benefit\ for\ veteran|balboa\ ticket\ benefits\ for\ veteran|balboa\ ticket\ benefit\ for\ senior|balboa\ ticket\ benefits\ for\ senior|balboa\ ticket\ benefit\ for\ grandparent|balboa\ ticket\ benefits\ for\ grandparent|balboa\ ticket\ benefit\ for\ toddler|balboa\ ticket\ benefits\ for\ toddler|balboa\ ticket\ benefit\ for\ infant|balboa\ ticket\ benefits\ for\ infant|balboa\ ticket\ benefit\ for\ baby|balboa\ ticket\ benefits\ for\ baby|balboa\ ticket\ benefit\ for\ teen|balboa\ ticket\ benefits\ for\ teen|balboa\ ticket\ benefit\ for\ teenager|balboa\ ticket\ benefits\ for\ teenager|balboa\ ticket\ benefit\ for\ adult|balboa\ ticket\ benefits\ for\ adult|balboa\ ticket\ benefit\ for\ woman|balboa\ ticket\ benefits\ for\ woman|balboa\ ticket\ benefit\ for\ man|balboa\ ticket\ benefits\ for\ man|balboa\ ticket\ benefit\ for\ girl|balboa\ ticket\ benefits\ for\ girl|balboa\ ticket\ benefit\ for\ boy|balboa\ ticket\ benefits\ for\ boy|balboa\ ticket\ benefit\ for\ your\ family|balboa\ ticket\ benefits\ for\ your\ family|balboa\ ticket\ benefit\ for\ family|balboa\ ticket\ benefits\ for\ family|balboa\ ticket\ benefit\ for\ your\ friends|balboa\ ticket\ benefits\ for\ your\ friends|balboa\ ticket\ benefit\ program\ included|balboa\ ticket\ benefits\ program\ included|balboa\ ticket\ benefit\ package\ included|balboa\ ticket\ benefits\ package\ included|balboa\ ticket\ benefit\ plan\ included|balboa\ ticket\ benefits\ plan\ included|balboa\ ticket\ benefit\ for\ coworkers|balboa\ ticket\ benefits\ for\ coworkers|balboa\ ticket\ benefit\ for\ co\-workers|balboa\ ticket\ benefits\ for\ co\-workers|balboa\ ticket\ benefit\ for\ coworker|balboa\ ticket\ benefits\ for\ coworker|balboa\ ticket\ benefit\ tomorrow|balboa\ ticket\ benefits\ tomorrow|balboa\ ticket\ benefit\ forever|balboa\ ticket\ benefits\ forever|balboa\ ticket\ benefit\ plus|balboa\ ticket\ benefits\ plus|balboa\ ticket\ benefit\ tonight|balboa\ ticket\ benefits\ tonight|balboa\ ticket\ benefit\ always|balboa\ ticket\ benefits\ always|balboa\ ticket\ benefit\ gym|balboa\ ticket\ benefits\ gym|balboa\ ticket\ benefit\ \(gym\)|balboa\ ticket\ benefits\ \(gym\)|balboa\ ticket\ benefit\ for\ friend|balboa\ ticket\ benefits\ for\ friend|balboa\ ticket\ benefit\ for\ friends|balboa\ ticket\ benefits\ for\ friends|balboa\ ticket\ benefit\ for\ grandma|balboa\ ticket\ benefits\ for\ grandma|balboa\ ticket\ benefit\ for\ grandpa|balboa\ ticket\ benefits\ for\ grandpa|balboa\ ticket\ benefit\ for\ roommate|balboa\ ticket\ benefits\ for\ roommate|balboa\ ticket\ benefit\ for\ boyfriend|balboa\ ticket\ benefits\ for\ boyfriend|balboa\ ticket\ benefit\ for\ girlfriend|balboa\ ticket\ benefits\ for\ girlfriend|balboa\ ticket\ benefit\ of\ \$650|balboa\ ticket\ benefits\ of\ \$650|balboa\ ticket\ benefit\ worth\ \$650|balboa\ ticket\ benefits\ worth\ \$650|balboa\ ticket\ benefit\ up\ to\ \$650|balboa\ ticket\ benefits\ up\ to\ \$650|balboa\ ticket\ benefit\ \$650|balboa\ ticket\ benefits\ \$650|balboa\ ticket\ benefit\ of\ \$750|balboa\ ticket\ benefits\ of\ \$750|balboa\ ticket\ benefit\ worth\ \$750|balboa\ ticket\ benefits\ worth\ \$750|balboa\ ticket\ benefit\ up\ to\ \$750|balboa\ ticket\ benefits\ up\ to\ \$750|balboa\ ticket\ benefit\ \$750|balboa\ ticket\ benefits\ \$750|balboa\ ticket\ benefit\ of\ \$850|balboa\ ticket\ benefits\ of\ \$850|balboa\ ticket\ benefit\ worth\ \$850|balboa\ ticket\ benefits\ worth\ \$850|balboa\ ticket\ benefit\ up\ to\ \$850|balboa\ ticket\ benefits\ up\ to\ \$850|balboa\ ticket\ benefit\ \$850|balboa\ ticket\ benefits\ \$850|balboa\ ticket\ benefit\ \(pool\)|balboa\ ticket\ benefits\ \(pool\)|balboa\ ticket\ benefit\ \(court\)|balboa\ ticket\ benefits\ \(court\)|balboa\ ticket\ benefit\ \(field\)|balboa\ ticket\ benefits\ \(field\)|balboa\ ticket\ benefit\ \(track\)|balboa\ ticket\ benefits\ \(track\)|balboa\ ticket\ benefit\ \(rink\)|balboa\ ticket\ benefits\ \(rink\)|balboa\ ticket\ benefit\ \(studio\)|balboa\ ticket\ benefits\ \(studio\)|balboa\ ticket\ benefit"|balboa\ ticket\ benefits"|balboa\ ticket\ benefit'|balboa\ ticket\ benefits'|balboa\ ticket\ benefit\]|balboa\ ticket\ benefits\]|balboa\ ticket\ benefit\}|balboa\ ticket\ benefits\}|balboa\ ticket\ benefit”|balboa\ ticket\ benefits”|balboa\ ticket\ benefit’|balboa\ ticket\ benefits’|balboa\ ticket\ benefit»|balboa\ ticket\ benefits»|employer\ balboa\ ticket\ benefit|employer\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ paid|balboa\ ticket\ benefits\ paid|balboa\ ticket\ benefit\ quarterly|balboa\ ticket\ benefits\ quarterly|balboa\ ticket\ benefit\ 2x\ a\ month|balboa\ ticket\ benefits\ 2x\ a\ month|balboa\ ticket\ benefit\ 2x\ per\ month|balboa\ ticket\ benefits\ 2x\ per\ month|balboa\ ticket\ benefit\ 2x\ monthly|balboa\ ticket\ benefits\ 2x\ monthly|\-\ balboa\ ticket\ benefit|\-\ balboa\ ticket\ benefits|•\ balboa\ ticket\ benefit|•\ balboa\ ticket\ benefits|·\ balboa\ ticket\ benefit|·\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ —|balboa\ ticket\ benefits\ —|balboa\ ticket\ benefit\ •|balboa\ ticket\ benefits\ •|balboa\ ticket\ benefit\ \(sauna\)|balboa\ ticket\ benefits\ \(sauna\)|balboa\ ticket\ benefit\ \(spa\)|balboa\ ticket\ benefits\ \(spa\)|balboa\ ticket\ benefit\ sauna|balboa\ ticket\ benefits\ sauna|balboa\ ticket\ benefit\ spa|balboa\ ticket\ benefits\ spa|balboa\ ticket\ benefit\ for\ pets|balboa\ ticket\ benefits\ for\ pets|balboa\ ticket\ benefit\ for\ pet|balboa\ ticket\ benefits\ for\ pet|balboa\ ticket\ benefit\ plus\ perks|balboa\ ticket\ benefits\ plus\ perks|balboa\ ticket\ benefit\ plus\ benefits|balboa\ ticket\ benefits\ plus\ benefits|balboa\ ticket\ benefit\ plus\ extras|balboa\ ticket\ benefits\ plus\ extras|balboa\ ticket\ benefit\ plus\ rewards|balboa\ ticket\ benefits\ plus\ rewards|balboa\ ticket\ benefit\ plus\ bonuses|balboa\ ticket\ benefits\ plus\ bonuses|balboa\ ticket\ benefit\ of\ \$450|balboa\ ticket\ benefits\ of\ \$450|balboa\ ticket\ benefit\ worth\ \$450|balboa\ ticket\ benefits\ worth\ \$450|balboa\ ticket\ benefit\ up\ to\ \$450|balboa\ ticket\ benefits\ up\ to\ \$450|balboa\ ticket\ benefit\ \$450|balboa\ ticket\ benefits\ \$450|balboa\ ticket\ benefit\ of\ \$550|balboa\ ticket\ benefits\ of\ \$550|balboa\ ticket\ benefit\ worth\ \$550|balboa\ ticket\ benefits\ worth\ \$550|balboa\ ticket\ benefit\ up\ to\ \$550|balboa\ ticket\ benefits\ up\ to\ \$550|balboa\ ticket\ benefit\ \$550|balboa\ ticket\ benefits\ \$550|balboa\ ticket\ benefit\ of\ \$350|balboa\ ticket\ benefits\ of\ \$350|balboa\ ticket\ benefit\ worth\ \$350|balboa\ ticket\ benefits\ worth\ \$350|balboa\ ticket\ benefit\ up\ to\ \$350|balboa\ ticket\ benefits\ up\ to\ \$350|balboa\ ticket\ benefit\ \$350|balboa\ ticket\ benefits\ \$350|\$350\ balboa\ ticket\ benefit|\$350\ balboa\ ticket\ benefits|up\ to\ \$350\ balboa\ ticket\ benefit|up\ to\ \$350\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ of\ \$1050|balboa\ ticket\ benefits\ of\ \$1050|balboa\ ticket\ benefit\ worth\ \$1050|balboa\ ticket\ benefits\ worth\ \$1050|balboa\ ticket\ benefit\ up\ to\ \$1050|balboa\ ticket\ benefits\ up\ to\ \$1050|balboa\ ticket\ benefit\ \$1050|balboa\ ticket\ benefits\ \$1050|\$1050\ balboa\ ticket\ benefit|\$1050\ balboa\ ticket\ benefits|up\ to\ \$1050\ balboa\ ticket\ benefit|up\ to\ \$1050\ balboa\ ticket\ benefits|balboa\ ticket\ benefit\ for\ dogs|balboa\ ticket\ benefits\ for\ dogs|balboa\ ticket\ benefit\ for\ cats|balboa\ ticket\ benefits\ for\ cats|balboa\ ticket\ benefit\ for\ pet\ owners|balboa\ ticket\ benefits\ for\ pet\ owners|balboa\ ticket\ benefit\ \(dogs\)|balboa\ ticket\ benefits\ \(dogs\)|balboa\ ticket\ benefit\ \(cats\)|balboa\ ticket\ benefits\ \(cats\)|balboa\ ticket\ benefit\ 3x\ a\ month|balboa\ ticket\ benefits\ 3x\ a\ month|balboa\ ticket\ benefit\ 3x\ per\ month|balboa\ ticket\ benefits\ 3x\ per\ month|balboa\ ticket\ benefit\ 3x\ monthly|balboa\ ticket\ benefits\ 3x\ monthly|balboa\ ticket\ benefit\ twice\ per\ month|balboa\ ticket\ benefits\ twice\ per\ month|balboa\ ticket\ benefit\ once\ per\ month|balboa\ ticket\ benefits\ once\ per\ month|balboa\ ticket\ benefit\ for\ teams|balboa\ ticket\ benefits\ for\ teams|balboa\ ticket\ benefit\ for\ the\ teams|balboa\ ticket\ benefits\ for\ the\ teams|balboa\ ticket\ benefit\ payment|balboa\ ticket\ benefits\ payment|balboa\ ticket\ benefit\ payments|balboa\ ticket\ benefits\ payments|balboa\ ticket\ benefit\ contribution|balboa\ ticket\ benefits\ contribution|balboa\ ticket\ benefit\ contributions|balboa\ ticket\ benefits\ contributions|balboa\ ticket\ benefit\ program\ \$400|balboa\ ticket\ benefits\ program\ \$400|balboa\ ticket\ benefit\ package\ \$400|balboa\ ticket\ benefits\ package\ \$400|balboa\ ticket\ benefit\ plan\ \$400|balboa\ ticket\ benefits\ plan\ \$400|balboa\ ticket\ benefit\ program\ worth\ \$400|balboa\ ticket\ benefits\ program\ worth\ \$400|balboa\ ticket\ benefit\ package\ worth\ \$400|balboa\ ticket\ benefits\ package\ worth\ \$400|free\ balboa\ ticket\ benefit\ \$400|free\ balboa\ ticket\ benefits\ \$400|balboa\ ticket\ benefit\ for\ staff\?|balboa\ ticket\ benefits\ for\ staff\?|balboa\ ticket\ benefit\ for\ employees\?|balboa\ ticket\ benefits\ for\ employees\?|balboa\ ticket\ benefit\ for\ staff:|balboa\ ticket\ benefits\ for\ staff:|balboa\ ticket\ benefit\ for\ employees:|balboa\ ticket\ benefits\ for\ employees:|balboa\ ticket\ benefit\ for\ team\?|balboa\ ticket\ benefits\ for\ team\?|balboa\ ticket\ benefit\ for\ teams\?|balboa\ ticket\ benefits\ for\ teams\?|balboa\ ticket\ benefits\ for\ directors|balboa\ ticket\ benefits\ on\ joining|the\ balboa\ ticket\ benefits\ for\ employees|balboa\ ticket\ benefits\ package\ provided|balboa\ ticket\ benefits\ for\ gig\ workers|balboa\ ticket\ benefits\ worth\ \$200|balboa\ ticket\ benefits\ program\ on\ site|balboa\ ticket\ benefit\ \$250|balboa\ ticket\ benefit\ for\ ferrets|balboa\ ticket\ benefits\ for\ ferrets|balboa\ ticket\ benefit\ administration|balboa\ ticket\ benefits\ administration|balboa\ ticket\ benefit\ provided\ monthly|balboa\ ticket\ benefits\ provided\ monthly|balboa\ ticket\ benefits\ for\ nurses|balboa\ ticket\ benefits\ for\ drivers|balboa\ ticket\ benefit\ for\ all\ nurses|balboa\ ticket\ benefits\ for\ all\ nurses|balboa\ ticket\ benefit\ of\ \$12345|balboa\ ticket\ benefits\ of\ \$12345|balboa\ ticket\ benefit\ worth\ \$12345|balboa\ ticket\ benefits\ worth\ \$12345|balboa\ ticket\ benefit\ up\ to\ \$12345|balboa\ ticket\ benefits\ up\ to\ \$12345|balboa\ ticket\ benefit\ \$12345|balboa\ ticket\ benefits\ \$12345|\$12345\ balboa\ ticket\ benefit|\$12345\ balboa\ ticket\ benefits|up\ to\ \$12345\ balboa\ ticket\ benefit|up\ to\ \$12345\ balboa\ ticket\ benefits|a\ balboa\-ticket\-benefits|a\ balboa\-ticket\-benefit\ program|a\ balboa\-ticket\-benefits\ program|a\ balboa\-ticket\-benefit\ plan|a\ balboa\-ticket\-benefits\ plan|a\ balboa\-ticket\-benefit\ package|a\ balboa\-ticket\-benefits\ package|the\ balboa\-ticket\-benefit\ program|the\ balboa\-ticket\-benefits\ program|the\ balboa\-ticket\-benefit\ plan|the\ balboa\-ticket\-benefits\ plan|the\ balboa\-ticket\-benefit\ package|the\ balboa\-ticket\-benefits\ package|complimentary\ balboa\ ticket\ benefit\ for\ volunteers|complimentary\ balboa\ ticket\ benefits\ for\ volunteers|complimentary\ balboa\ ticket\ benefit\ for\ dependents|complimentary\ balboa\ ticket\ benefits\ for\ dependents|complimentary\ balboa\ ticket\ benefit\ for\ staff|complimentary\ balboa\ ticket\ benefits\ for\ staff|complimentary\ balboa\ ticket\ benefit\ for\ employees|complimentary\ balboa\ ticket\ benefits\ for\ employees|complimentary\ balboa\-ticket\-benefit|complimentary\ balboa\-ticket\-benefits|yearly\ balboa\ ticket\ benefit\ for\ volunteers|yearly\ balboa\ ticket\ benefits\ for\ volunteers|yearly\ balboa\ ticket\ benefit\ for\ dependents|yearly\ balboa\ ticket\ benefits\ for\ dependents|yearly\ balboa\ ticket\ benefit\ for\ staff|yearly\ balboa\ ticket\ benefits\ for\ staff|yearly\ balboa\ ticket\ benefit\ for\ employees|yearly\ balboa\ ticket\ benefits\ for\ employees|yearly\ balboa\-ticket\-benefit|yearly\ balboa\-ticket\-benefits|balboa\ ticket\ benefit\ for\ all\ volunteers|balboa\ ticket\ benefits\ for\ all\ volunteers|balboa\ ticket\ benefit\ for\ all\ dependents|balboa\ ticket\ benefits\ for\ all\ dependents|balboa\ ticket\ benefit\ program\ for\ volunteers|balboa\ ticket\ benefits\ program\ for\ volunteers|balboa\ ticket\ benefit\ program\ for\ dependents|balboa\ ticket\ benefits\ program\ for\ dependents|balboa\ ticket\ benefit\ plan\ for\ volunteers|balboa\ ticket\ benefits\ plan\ for\ volunteers|balboa\ ticket\ benefit\ plan\ for\ dependents|balboa\ ticket\ benefits\ plan\ for\ dependents|the\ balboa\ ticket\-benefit|free\ balboa\-ticket\-benefit|free\ balboa\-ticket\-benefits|monthly\ balboa\-ticket\-benefit|monthly\ balboa\-ticket\-benefits|our\ balboa\-ticket\-benefit|our\ balboa\-ticket\-benefits|your\ balboa\-ticket\-benefit|your\ balboa\-ticket\-benefits|with\ balboa\-ticket\-benefit|with\ balboa\-ticket\-benefits|includes\ balboa\-ticket\-benefit|includes\ balboa\-ticket\-benefits|includes\ a\ balboa\-ticket\-benefit|includes\ a\ balboa\-ticket\-benefits|includes\ the\ balboa\-ticket\-benefit|includes\ the\ balboa\-ticket\-benefits|with\ a\ balboa\-ticket\-benefit|with\ a\ balboa\-ticket\-benefits|with\ the\ balboa\-ticket\-benefit|with\ the\ balboa\-ticket\-benefits|free\ balboa\ ticket\-benefit|free\ balboa\ ticket\-benefits|monthly\ balboa\ ticket\-benefit|monthly\ balboa\ ticket\-benefits|our\ balboa\ ticket\-benefit|our\ balboa\ ticket\-benefits|balboa\-ticket\-benefit\ program|balboa\-ticket\-benefits\ program|free\ balboa\-ticket\-benefit\ program|monthly\ balboa\-ticket\-benefit\ program|balboa\-ticket\-benefit\ plan|balboa\-ticket\-benefits\ plan|free\ balboa\-ticket\-benefit\ plan|monthly\ balboa\-ticket\-benefit\ plan|balboa\-ticket\-benefit\ package|balboa\-ticket\-benefits\ package|free\ balboa\-ticket\-benefit\ package|monthly\ balboa\-ticket\-benefit\ package|\(balboa\-ticket\-benefit\)|\(balboa\-ticket\-benefits\)|\(balboa\ ticket\ benefits\)|\(balboa\-ticket\ benefit\)|\(balboa\-ticket\ benefits\)|balboa\-ticket\-benefit\.\.\.|balboa\-ticket\-benefits\.\.\.|excellent\ balboa\ ticket\ benefit|excellent\ balboa\ ticket\ benefits|excellent\ balboa\-ticket\-benefit|excellent\ balboa\-ticket\-benefits|generous\ balboa\-ticket\-benefit|generous\ balboa\-ticket\-benefits|a\ generous\ balboa\ ticket\ benefit|a\ generous\ balboa\ ticket\ benefits|a\ generous\ balboa\-ticket\-benefit|a\ generous\ balboa\-ticket\-benefits|the\ generous\ balboa\ ticket\ benefit|the\ generous\ balboa\ ticket\ benefits|the\ generous\ balboa\-ticket\-benefit|the\ generous\ balboa\-ticket\-benefits|great\ balboa\-ticket\-benefit|great\ balboa\-ticket\-benefits|fantastic\ balboa\ ticket\ benefit|fantastic\ balboa\ ticket\ benefits|fantastic\ balboa\-ticket\-benefit|fantastic\ balboa\-ticket\-benefits|amazing\ balboa\-ticket\-benefit|amazing\ balboa\-ticket\-benefits|superb\ balboa\ ticket\ benefit|superb\ balboa\ ticket\ benefits|superb\ balboa\-ticket\-benefit|superb\ balboa\-ticket\-benefits|outstanding\ balboa\-ticket\-benefit|outstanding\ balboa\-ticket\-benefits|incredible\ balboa\ ticket\ benefit|incredible\ balboa\ ticket\ benefits|incredible\ balboa\-ticket\-benefit|incredible\ balboa\-ticket\-benefits|balboa\ ticket\ benefit\ provided\ to\ staff|balboa\ ticket\ benefits\ provided\ to\ staff|balboa\ ticket\ benefit\ provided\ to\ employees|balboa\ ticket\ benefits\ provided\ to\ employees|balboa\ ticket\ benefit\ provided\ to\ all\ staff|balboa\ ticket\ benefits\ provided\ to\ all\ staff|balboa\ ticket\ benefit\ provided\ to\ all\ employees|balboa\ ticket\ benefits\ provided\ to\ all\ employees|balboa\ ticket\ benefit\ on\ offer|balboa\ ticket\ benefits\ on\ offer|balboa\ ticket\ benefit\ after\ 30\ days|balboa\ ticket\ benefits\ after\ 30\ days|balboa\ ticket\ benefit\ after\ 60\ days|balboa\ ticket\ benefits\ after\ 60\ days|balboa\ ticket\ benefit\ after\ 90\ days|balboa\ ticket\ benefits\ after\ 90\ days|balboa\ ticket\ benefit\ after\ 3\ months|balboa\ ticket\ benefits\ after\ 3\ months|balboa\ ticket\ benefit\ after\ six\ months|balboa\ ticket\ benefits\ after\ six\ months|balboa\ ticket\ benefits\ worth\ \$500|balboa\ ticket\ benefits\ worth\ \$100|balboa\ ticket\ benefit\ valued\ at\ \$500|balboa\ ticket\ benefits\ valued\ at\ \$500|balboa\ ticket\ benefit\ worth\ 500|balboa\ ticket\ benefits\ worth\ 500|balboa\ ticket\ benefit\ worth\ 500\ dollars|balboa\ ticket\ benefits\ worth\ 500\ dollars|a\ balboa\ ticket\ benefit\ on\ offer|the\ balboa\ ticket\ benefit\ on\ offer|balboa﻿ticket﻿benefit|balboa﻿ticket﻿benefits|balboa\ ticket﻿benefit|balboa\ ticket﻿benefits|balboa﻿ticket\ benefit|plus\ a\ balboa\ ticket\ benefit|plus\ a\ balboa\ ticket\ benefits|plus\ a\ balboa\-ticket\-benefit|plus\ a\ balboa\-ticket\-benefits|also\ a\ balboa\ ticket\ benefit|also\ a\ balboa\ ticket\ benefits|also\ a\ balboa\-ticket\-benefit|also\ a\ balboa\-ticket\-benefits|plus\ the\ balboa\ ticket\ benefit|plus\ the\ balboa\ ticket\ benefits|plus\ the\ balboa\-ticket\-benefit|plus\ the\ balboa\-ticket\-benefits|also\ the\ balboa\ ticket\ benefit|also\ the\ balboa\ ticket\ benefits|also\ the\ balboa\-ticket\-benefit|also\ the\ balboa\-ticket\-benefits|plus\ balboa\-ticket\-benefit|plus\ balboa\-ticket\-benefits|also\ balboa\-ticket\-benefit|also\ balboa\-ticket\-benefits|balboa\ ticket\ benefit\ worth\ up\ to\ \$500|balboa\ ticket\ benefits\ worth\ up\ to\ \$500|balboa\ ticket\ benefit\ worth\ up\ to\ \$100|balboa\ ticket\ benefits\ worth\ up\ to\ \$100|balboa\ ticket\ benefit\ worth\ up\ to\ \$250|balboa\ ticket\ benefits\ worth\ up\ to\ \$250|balboa\ ticket\ benefit\ worth\ up\ to\ \$1000|balboa\ ticket\ benefits\ worth\ up\ to\ \$1000|balboa\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|balboa\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|balboa\ ticket\ benefit\ on\ offer\ now|balboa\ ticket\ benefits\ on\ offer\ now|balboa\ ticket\ benefit\ after\ three\ months|balboa\ ticket\ benefits\ after\ three\ months|balboa\ ticket\ benefit\ after\ 6\ months|balboa\ ticket\ benefits\ after\ 6\ months|balboa\ ticket\ benefit\ after\ one\ year|balboa\ ticket\ benefits\ after\ one\ year|balboa\ ticket\ benefit\ after\ 1\ year|balboa\ ticket\ benefits\ after\ 1\ year|balboa\ ticket\ benefit\ after\ 12\ months|balboa\ ticket\ benefits\ after\ 12\ months|balboa\ ticket\ benefit\ from\ day\ 1|balboa\ ticket\ benefits\ from\ day\ 1|balboa\ ticket\ benefit\ starting\ day\ one|balboa\ ticket\ benefits\ starting\ day\ one|balboa\ ticket\ benefit\ after\ 90\ days\ of\ employment|balboa\ ticket\ benefits\ after\ 90\ days\ of\ employment|balboa\ ticket\ benefit\ provided\ to\ all\ team\ members|balboa\ ticket\ benefits\ provided\ to\ all\ team\ members|balboa\ ticket\ benefits\ for\ all\ team\ members|a\ balboa\ ticket\ benefit\ worth\ \$500|the\ balboa\ ticket\ benefit\ worth\ \$500|a\ balboa\ ticket\ benefits\ on\ offer|the\ balboa\ ticket\ benefits\ on\ offer|a\ balboa\ ticket\ benefit\ on\ offer\ now|the\ balboa\ ticket\ benefit\ on\ offer\ now|plus\ a\ balboa\ ticket\ benefit\ program|also\ a\ balboa\ ticket\ benefit\ program|balboa\ ticket\ benefit\ program\ on\ offer|balboa\ ticket\ benefits\ program\ on\ offer|balboa\ ticket\ benefit\ perk\ on\ offer|balboa\ ticket\ benefits\ perk\ on\ offer|balboa\ ticket\ benefit\ etc|balboa\ ticket\ benefits\ etc|balboa\ ticket\ benefit\ etc\.|balboa\ ticket\ benefits\ etc\.|balboa\ ticket\ benefit\ provided!|balboa\ ticket\ benefits\ provided!|balboa\ ticket\ benefit\ as\ standard|balboa\ ticket\ benefits\ as\ standard|balboa\ ticket\ benefit\ included\ now|balboa\ ticket\ benefits\ included\ now|balboa\ ticket\ benefit\ included\ daily|balboa\ ticket\ benefits\ included\ daily|balboa\ ticket\ benefit\ included\ weekly|balboa\ ticket\ benefits\ included\ weekly|balboa\ ticket\ benefit\ included\ monthly|balboa\ ticket\ benefits\ included\ monthly|balboa\ ticket\ benefit\ included\ today|balboa\ ticket\ benefits\ included\ today|balboa\ ticket\ benefit\ provided\ now|balboa\ ticket\ benefits\ provided\ now|balboa\ ticket\ benefit\ provided\ daily|balboa\ ticket\ benefits\ provided\ daily|balboa\ ticket\ benefit\ provided\ today|balboa\ ticket\ benefits\ provided\ today|a\ balboa\ ticket\ benefit!|a\ balboa\ ticket\ benefits!|the\ balboa\ ticket\ benefit!|a\ balboa\ ticket\ benefit\ included\ now|the\ balboa\ ticket\ benefit\ included\ now|a\ balboa\ ticket\ benefit\ etc|the\ balboa\ ticket\ benefit\ etc|balboa\-ticket\-benefit\ etc|balboa\-ticket\-benefits\ etc|balboa\-ticket\-benefit\ included\ now|balboa\-ticket\-benefits\ included\ now|balboa\ ticket\ benefit\ upon\ hire|balboa\ ticket\ benefits\ upon\ hire|balboa\ ticket\ benefit\ on\ hire|balboa\ ticket\ benefits\ on\ hire|balboa\ ticket\ benefit\ at\ hire|balboa\ ticket\ benefits\ at\ hire|balboa\ ticket\ benefit\ upon\ hiring|balboa\ ticket\ benefits\ upon\ hiring|balboa\ ticket\ benefit\ when\ hired|balboa\ ticket\ benefits\ when\ hired|balboa\ ticket\ benefit\ after\ hiring|balboa\ ticket\ benefits\ after\ hiring|balboa\ ticket\ benefit\ upon\ starting|balboa\ ticket\ benefits\ upon\ starting|balboa\ ticket\ benefit\ on\ starting|balboa\ ticket\ benefits\ on\ starting|balboa\ ticket\ benefit\ upon\ joining\ us|balboa\ ticket\ benefits\ upon\ joining\ us|balboa\ ticket\ benefit\ upon\ employment|balboa\ ticket\ benefits\ upon\ employment|balboa\ ticket\ benefit\ on\ employment|balboa\ ticket\ benefits\ on\ employment|balboa\ ticket\ benefit\ from\ hire|balboa\ ticket\ benefits\ from\ hire|balboa\ ticket\ benefit\ upon\ onboarding|balboa\ ticket\ benefits\ upon\ onboarding|balboa\ ticket\ benefit\ after\ onboarding|balboa\ ticket\ benefits\ after\ onboarding|balboa\ ticket\ benefit\ upon\ acceptance|balboa\ ticket\ benefits\ upon\ acceptance|balboa\ ticket\ benefit\ on\ acceptance|balboa\ ticket\ benefits\ on\ acceptance|a\ balboa\ ticket\ benefit\ upon\ hire|the\ balboa\ ticket\ benefit\ upon\ hire|balboa\-ticket\-benefit\ upon\ hire|balboa\-ticket\-benefits\ upon\ hire|balboa\ ticket\ benefit\ effective\ immediately|balboa\ ticket\ benefits\ effective\ immediately|balboa\ ticket\ benefit\ effective\ on\ hire|balboa\ ticket\ benefits\ effective\ on\ hire|balboa\ ticket\ benefit\ effective\ upon\ hire|balboa\ ticket\ benefits\ effective\ upon\ hire|balboa\ ticket\ benefit\ starting\ immediately|balboa\ ticket\ benefits\ starting\ immediately|balboa\ ticket\ benefit\ available\ immediately|balboa\ ticket\ benefits\ available\ immediately|balboa\ ticket\ benefit\ from\ the\ start|balboa\ ticket\ benefits\ from\ the\ start|balboa\ ticket\ benefit\ right\ away|balboa\ ticket\ benefits\ right\ away|balboa\ ticket\ benefit\ on\ day\ one|balboa\ ticket\ benefits\ on\ day\ one|balboa\ ticket\ benefit\ from\ your\ first\ day|balboa\ ticket\ benefits\ from\ your\ first\ day|balboa\ ticket\ benefit\ on\ your\ first\ day|balboa\ ticket\ benefits\ on\ your\ first\ day|balboa\ ticket\ benefit\ from\ your\ start\ date|balboa\ ticket\ benefits\ from\ your\ start\ date|balboa\ ticket\ benefit\ on\ your\ start\ date|balboa\ ticket\ benefits\ on\ your\ start\ date|balboa\ ticket\ benefit\ upon\ your\ start\ date|balboa\ ticket\ benefits\ upon\ your\ start\ date|balboa\ ticket\ benefit\ effective\ day\ one|balboa\ ticket\ benefits\ effective\ day\ one|balboa\ ticket\ benefit\ starting\ day\ 1|balboa\ ticket\ benefits\ starting\ day\ 1|balboa\ ticket\ benefit\ from\ the\ first\ day|balboa\ ticket\ benefits\ from\ the\ first\ day|a\ balboa\ ticket\ benefit\ effective\ immediately|the\ balboa\ ticket\ benefit\ effective\ immediately|balboa\-ticket\-benefit\ effective\ immediately|balboa\-ticket\-benefits\ effective\ immediately|balboa\ ticket\ benefit\ on\ request|balboa\ ticket\ benefits\ on\ request|balboa\ ticket\ benefit\ upon\ request|balboa\ ticket\ benefits\ upon\ request|balboa\ ticket\ benefit\ by\ request|balboa\ ticket\ benefits\ by\ request|balboa\ ticket\ benefit\ available\ on\ request|balboa\ ticket\ benefits\ available\ on\ request|balboa\ ticket\ benefit\ available\ upon\ request|balboa\ ticket\ benefits\ available\ upon\ request|balboa\ ticket\ benefit\ on\ demand|balboa\ ticket\ benefits\ on\ demand|balboa\ ticket\ benefit\ upon\ demand|balboa\ ticket\ benefits\ upon\ demand|balboa\ ticket\ benefit\ by\ demand|balboa\ ticket\ benefits\ by\ demand|balboa\ ticket\ benefit\ available\ on\ demand|balboa\ ticket\ benefits\ available\ on\ demand|balboa\ ticket\ benefit\ when\ requested|balboa\ ticket\ benefits\ when\ requested|balboa\ ticket\ benefit\ if\ requested|balboa\ ticket\ benefits\ if\ requested|balboa\ ticket\ benefit\ as\ requested|balboa\ ticket\ benefits\ as\ requested|balboa\ ticket\ benefit\ on\ application|balboa\ ticket\ benefits\ on\ application|balboa\ ticket\ benefit\ upon\ application|balboa\ ticket\ benefits\ upon\ application|balboa\ ticket\ benefit\ by\ application|balboa\ ticket\ benefits\ by\ application|balboa\ ticket\ benefit\ when\ you\ apply|balboa\ ticket\ benefits\ when\ you\ apply|a\ balboa\ ticket\ benefit\ on\ request|the\ balboa\ ticket\ benefit\ on\ request|balboa\-ticket\-benefit\ on\ request|balboa\-ticket\-benefits\ on\ request|balboa\ ticket\ benefit\ tax\-free|balboa\ ticket\ benefits\ tax\-free|balboa\ ticket\ benefit\ tax\ free|balboa\ ticket\ benefits\ tax\ free|balboa\ ticket\ benefit\ pre\-tax|balboa\ ticket\ benefits\ pre\-tax|balboa\ ticket\ benefit\ post\-tax|balboa\ ticket\ benefits\ post\-tax|balboa\ ticket\ benefit\ after\ tax|balboa\ ticket\ benefits\ after\ tax|balboa\ ticket\ benefit\ before\ tax|balboa\ ticket\ benefits\ before\ tax|balboa\ ticket\ benefit\ tax\ exempt|balboa\ ticket\ benefits\ tax\ exempt|balboa\ ticket\ benefit\ tax\-exempt|balboa\ ticket\ benefits\ tax\-exempt|balboa\ ticket\ benefit\ grossed\ up|balboa\ ticket\ benefits\ grossed\ up|balboa\ ticket\ benefit\ net\ of\ tax|balboa\ ticket\ benefits\ net\ of\ tax|balboa\ ticket\ benefit\ tax\ advantaged|balboa\ ticket\ benefits\ tax\ advantaged|balboa\ ticket\ benefit\ tax\-advantaged|balboa\ ticket\ benefits\ tax\-advantaged|balboa\ ticket\ benefit\ with\ tax\ relief|balboa\ ticket\ benefits\ with\ tax\ relief|balboa\ ticket\ benefit\ including\ tax\ relief|balboa\ ticket\ benefits\ including\ tax\ relief|balboa\ ticket\ benefit\ tax\ deductible|balboa\ ticket\ benefits\ tax\ deductible|balboa\ ticket\ benefit\ tax\-deductible|balboa\ ticket\ benefits\ tax\-deductible|a\ balboa\ ticket\ benefit\ tax\-free|the\ balboa\ ticket\ benefit\ tax\-free|balboa\-ticket\-benefit\ tax\-free|balboa\-ticket\-benefits\ tax\-free|balboa\ ticket\ benefit\ paid\ in\ cash|balboa\ ticket\ benefits\ paid\ in\ cash|balboa\ ticket\ benefit\ paid\ by\ card|balboa\ ticket\ benefits\ paid\ by\ card|balboa\ ticket\ benefit\ paid\ via\ payroll|balboa\ ticket\ benefits\ paid\ via\ payroll|balboa\ ticket\ benefit\ in\ cash|balboa\ ticket\ benefits\ in\ cash|balboa\ ticket\ benefit\ by\ cheque|balboa\ ticket\ benefits\ by\ cheque|balboa\ ticket\ benefit\ by\ check|balboa\ ticket\ benefits\ by\ check|balboa\ ticket\ benefit\ via\ bank\ transfer|balboa\ ticket\ benefits\ via\ bank\ transfer|balboa\ ticket\ benefit\ by\ bank\ transfer|balboa\ ticket\ benefits\ by\ bank\ transfer|balboa\ ticket\ benefit\ direct\ deposit|balboa\ ticket\ benefits\ direct\ deposit|balboa\ ticket\ benefit\ in\ advance|balboa\ ticket\ benefits\ in\ advance|balboa\ ticket\ benefit\ in\ arrears|balboa\ ticket\ benefits\ in\ arrears|balboa\ ticket\ benefit\ upfront|balboa\ ticket\ benefits\ upfront|balboa\ ticket\ benefit\ on\ payday|balboa\ ticket\ benefits\ on\ payday|balboa\ ticket\ benefit\ paid\ monthly|balboa\ ticket\ benefits\ paid\ monthly|balboa\ ticket\ benefit\ paid\ weekly|balboa\ ticket\ benefits\ paid\ weekly|balboa\ ticket\ benefit\ paid\ annually|balboa\ ticket\ benefits\ paid\ annually|a\ balboa\ ticket\ benefit\ paid\ in\ cash|the\ balboa\ ticket\ benefit\ paid\ in\ cash|balboa\-ticket\-benefit\ paid\ in\ cash|balboa\-ticket\-benefits\ paid\ in\ cash|balboa\ ticket\ benefit\ subject\ to\ approval|balboa\ ticket\ benefits\ subject\ to\ approval|balboa\ ticket\ benefit\ upon\ approval|balboa\ ticket\ benefits\ upon\ approval|balboa\ ticket\ benefit\ after\ approval|balboa\ ticket\ benefits\ after\ approval|balboa\ ticket\ benefit\ with\ manager\ approval|balboa\ ticket\ benefits\ with\ manager\ approval|balboa\ ticket\ benefit\ subject\ to\ eligibility|balboa\ ticket\ benefits\ subject\ to\ eligibility|balboa\ ticket\ benefit\ if\ eligible|balboa\ ticket\ benefits\ if\ eligible|balboa\ ticket\ benefit\ when\ eligible|balboa\ ticket\ benefits\ when\ eligible|balboa\ ticket\ benefit\ for\ eligible\ employees|balboa\ ticket\ benefits\ for\ eligible\ employees|balboa\ ticket\ benefit\ for\ eligible\ staff|balboa\ ticket\ benefits\ for\ eligible\ staff|balboa\ ticket\ benefit\ while\ supplies\ last|balboa\ ticket\ benefits\ while\ supplies\ last|balboa\ ticket\ benefit\ limited\ availability|balboa\ ticket\ benefits\ limited\ availability|balboa\ ticket\ benefit\ first\ come\ first\ served|balboa\ ticket\ benefits\ first\ come\ first\ served|balboa\ ticket\ benefit\ subject\ to\ change|balboa\ ticket\ benefits\ subject\ to\ change|balboa\ ticket\ benefit\ may\ change|balboa\ ticket\ benefits\ may\ change|balboa\ ticket\ benefit\ at\ company\ discretion|balboa\ ticket\ benefits\ at\ company\ discretion|balboa\ ticket\ benefit\ with\ approval|balboa\ ticket\ benefits\ with\ approval|a\ balboa\ ticket\ benefit\ subject\ to\ approval|the\ balboa\ ticket\ benefit\ subject\ to\ approval|balboa\-ticket\-benefit\ subject\ to\ approval|balboa\-ticket\-benefits\ subject\ to\ approval|balboa\ ticket\ benefit\ via\ payroll|balboa\ ticket\ benefits\ via\ payroll|balboa\ ticket\ benefit\ through\ payroll|balboa\ ticket\ benefits\ through\ payroll|balboa\ ticket\ benefit\ enrollment|balboa\ ticket\ benefits\ enrollment|balboa\ ticket\ benefit\ enrolment|balboa\ ticket\ benefits\ enrolment|balboa\ ticket\ benefit\ for\ households|balboa\ ticket\ benefits\ for\ households|balboa\ ticket\ benefit\ \(hybrid\)|balboa\ ticket\ benefits\ \(hybrid\)|balboa\ ticket\ benefits\ \(remote\)|balboa\ ticket\ benefit\ \(onsite\)|balboa\ ticket\ benefits\ \(onsite\)|balboa\ ticket\ benefit\ payroll\ deduction|balboa\ ticket\ benefits\ payroll\ deduction|competitive\ balboa\ ticket\ benefit|competitive\ balboa\ ticket\ benefits|a\ competitive\ balboa\ ticket\ benefit|the\ competitive\ balboa\ ticket\ benefit|balboa\-ticket\-benefit\ via\ payroll|balboa\-ticket\-benefits\ via\ payroll|balboa\-ticket\-benefit\ enrollment|balboa\-ticket\-benefits\ enrollment|competitive\ balboa\-ticket\-benefit|competitive\ balboa\-ticket\-benefits)[.!)]?$/.test(x));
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
