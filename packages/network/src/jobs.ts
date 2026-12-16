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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\ program|unihockey\ ticket\ provided\ benefit|unihockey\ ticket\ allowance\ benefit|unihockey\ ticket\ stipend\ benefit|unihockey\ ticket\ coverage\ benefit|unihockey\ ticket\ perk\ benefit\ program|unihockey\ ticket\ access\ benefit\ program|unihockey\ ticket\ benefit\ provided|employee\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ included|unihockey\ ticket\ benefit\ package|includes\ unihockey\ ticket\ benefit|free\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\-program|unihockey\-ticket\ benefit\-program|unihockey\ ticket\ benefit\ plan|unihockey\ ticket\ benefit\ offered|unihockey\ ticket\ benefits\ program|unihockey\ ticket\-benefit|unihockey\-ticket\ benefit|unihockey\-ticket\-benefit|unihockey\ ticket\-benefit\ program|unihockey\ ticket\ benefits\ package|employee\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefits\ included|unihockey\-ticket\ benefits|unihockey\ ticket\ benefits\ plan|unihockey\ ticket\ benefits\ offered|includes\ unihockey\ ticket\ benefits|free\ unihockey\ ticket\ benefits|a\ unihockey\ ticket\ benefit|the\ unihockey\ ticket\ benefit|\(unihockey\ ticket\ benefit\)|unihockey\ ticket\ benefit\?|unihockey\ ticket\ benefit:|unihockey–ticket\ benefit|a\ unihockey\ ticket\ benefits|the\ unihockey\ ticket\ benefits|free\ unihockey\ ticket\ benefits\ program|free\ unihockey\ ticket\ benefit\ program|unihockey\ ticket\ benefit\ available|unihockey\ ticket\ benefits\ available|our\ unihockey\ ticket\ benefit|with\ unihockey\ ticket\ benefit|unihockey\ ticket–benefit|unihockey\ ticket\ benefit\ for\ employees|unihockey\ ticket\ benefits\ for\ employees|unihockey\ ticket\ benefit\ for\ staff|unihockey\ ticket\ benefits\ for\ staff|unihockey\ ticket\ benefit\ for\ all\ staff|unihockey\ ticket\ benefits\ for\ all\ staff|unihockey—ticket\ benefit|unihockey\ ticket—benefit|unihockey—ticket\ benefits|unihockey\ ticket—benefits|unihockey–ticket\ benefits|unihockey\ ticket–benefits|unihockey\ ticket\-benefits|unihockey\-ticket\-benefits|unihockey\ ticket\-benefits\ program|unihockey\-ticket\ benefits\ program|unihockey\ ticket\ benefit\ for\ all\ employees|unihockey\ ticket\ benefits\ for\ all\ employees|unihockey\-ticket\ benefit\ program|unihockey\-ticket\ benefit\ plan|unihockey\-ticket\ benefits\ plan|unihockey\ ticket\ benefit\ programs|unihockey\ ticket\ benefits\ programs|unihockey\ ticket\ benefits\-program|unihockey–ticket\ benefit\ program|unihockey—ticket\ benefit\ program|a\ unihockey\ ticket\ benefit\ program|the\ unihockey\ ticket\ benefit\ program|a\ unihockey\ ticket\ benefits\ program|unihockey–ticket–benefit|unihockey–ticket–benefits|unihockey—ticket—benefit|unihockey\ ticket\ benefit\ for\ team|unihockey\ ticket\ benefits\ for\ team|unihockey\ ticket\ benefit\ for\ the\ team|unihockey\ ticket\ benefits\ for\ the\ team|including\ unihockey\ ticket\ benefit|including\ unihockey\ ticket\ benefits|includes\ a\ unihockey\ ticket\ benefit|includes\ the\ unihockey\ ticket\ benefit|including\ a\ unihockey\ ticket\ benefit|including\ the\ unihockey\ ticket\ benefit|your\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\ packages|unihockey\ ticket\ benefit\ plans|unihockey\ ticket\ benefits\ packages|unihockey\ ticket\ benefits\ plans|unihockey\ ticket\ benefit\ for\ everyone|unihockey\ ticket\ benefits\ for\ everyone|unihockey\ ticket\ benefit\ for\ members|unihockey\ ticket\ benefit\ for\ workers|unihockey—ticket—benefits|unihockey\ ticket\ benefit\ for\ colleagues|unihockey\ ticket\ benefits\ for\ colleagues|unihockey\ ticket\ benefit\ for\ teammates|unihockey\ ticket\ benefits\ for\ teammates|unihockey\ ticket\ benefits\ for\ workers|unihockey\ ticket\ benefit\ for\ all\ workers|unihockey\ ticket\ benefit\ for\ personnel|unihockey\ ticket\ benefits\ for\ personnel|unihockey\ ticket\ benefit\ for\ all\ members|unihockey\ ticket\ benefit\ program\ for\ employees|unihockey\ ticket\ benefits\ program\ for\ employees|unihockey\ ticket\ benefit\ plan\ for\ staff|unihockey\ ticket\ benefits\ plan\ for\ staff|unihockey\ ticket\ benefit\ program\ for\ staff|unihockey\ ticket\ benefit\ plan\ for\ employees|unihockey\ ticket\ benefits\ program\ for\ staff|unihockey\ ticket\ benefits\ plan\ for\ employees|unihockey\ ticket\ benefit\ for\ our\ staff|unihockey\ ticket\ benefits\ for\ our\ staff|unihockey\ ticket\ benefit\ for\ our\ team|unihockey\ ticket\ benefits\ for\ our\ team|unihockey\ ticket\ benefit\ for\ our\ employees|employee\ unihockey\ ticket\ benefit\ program|employee\ unihockey\ ticket\ benefits\ program|employee\ unihockey\ ticket\ benefit\ plan|employees\ unihockey\ ticket\ benefit\ program|staff\ unihockey\ ticket\ benefit\ program|monthly\ unihockey\ ticket\ benefit|monthly\ unihockey\ ticket\ benefits|monthly\ unihockey\ ticket\ benefit\ program|monthly\ unihockey\ ticket\ benefits\ program|monthly\ unihockey\ ticket\ benefit\ plan|monthly\ unihockey\ ticket\ benefits\ plan|free\ unihockey\ ticket\ benefit\ plan|free\ unihockey\ ticket\ benefits\ plan|unihockey\ ticket\ benefit\ plan\ provided|unihockey\ ticket\ benefits\ plan\ provided|unihockey\ ticket\ benefit\ program\ provided|unihockey\ ticket\ benefit\ package\ provided|our\ unihockey\ ticket\ benefits|unihockey\-ticket\ benefit\ for\ staff|unihockey\-ticket\ benefits\ for\ staff|unihockey\-ticket\ benefit\ for\ employees|unihockey\-ticket\ benefit\ for\ team|unihockey\-ticket\ benefit\ for\ all\ employees|unihockey\-ticket\ benefit\ for\ all\ staff|unihockey\ ticket\ benefit\ for\ contractors|unihockey\ ticket\ benefits\ for\ contractors|unihockey\ ticket\ benefit\ scheme|unihockey\ ticket\ benefits\ scheme|a\ unihockey\-ticket\-benefit|a\ unihockey\-ticket\ benefit|a\ unihockey\ ticket\-benefit|the\ unihockey\-ticket\-benefit|the\ unihockey\-ticket\ benefits|the\ unihockey\ ticket\-benefits|the\ unihockey\-ticket\-benefits|unihockey\-ticket\ benefits\ programs|unihockey\-ticket\-benefits\ programs|unihockey\ ticket\-benefits\ programs|annual\ unihockey\ ticket\ benefit|annual\ unihockey\ ticket\ benefits|annual\ unihockey\ ticket\ benefit\ program|annual\ unihockey\ ticket\ benefit\ plan|unihockey\ ticket\ benefit\ for\ interns|unihockey\ ticket\ benefits\ for\ interns|unihockey\ ticket\ benefit\ program\ for\ interns|generous\ unihockey\ ticket\ benefit|generous\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ for\ you|unihockey\ ticket\ benefits\ for\ you|with\ a\ unihockey\ ticket\ benefit|with\ a\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ program\ for\ team|unihockey\ ticket\ benefits\ program\ for\ team|unihockey\ ticket\ benefit\ plan\ for\ team|unihockey\ ticket\ benefits\ plan\ for\ team|unihockey\ ticket\ benefit\ program\ for\ the\ team|unihockey\ ticket\ benefit\ plan\ for\ the\ team|unihockey\ ticket\ benefit\ program\ for\ our\ team|unihockey\ ticket\ benefit\ plan\ for\ our\ team|unihockey\ ticket\ benefit\ package\ for\ team|unihockey\ ticket\ benefits\ package\ for\ team|unihockey\ ticket\ benefit\ programs\ for\ team|unihockey\ ticket\ benefit\ plans\ for\ team|unihockey\ ticket\ benefit\ for\ new\ hires|unihockey\ ticket\ benefits\ for\ new\ hires|unihockey\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ unihockey\ ticket\ benefit|quarterly\ unihockey\ ticket\ benefits|quarterly\ unihockey\ ticket\ benefit\ program|quarterly\ unihockey\ ticket\ benefit\ plan|unihockey\ tickets\ benefit|unihockey\ tickets\ benefits|unihockey\ ticket\ benefit\ monthly|unihockey\ ticket\ benefits\ monthly|wellness\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\.\.\.|unihockey\ ticket\ benefit\ program\ for\ all\ employees|unihockey\ ticket\ benefit\ plan\ for\ all\ staff|unihockey\ ticket\ benefit\ package\ for\ employees|unihockey\ ticket\ benefit\ program\ for\ contractors|unihockey\ ticket\ benefit\ scheme\ for\ employees|unihockey\ ticket\ benefit\ for\ all\ team\ members|unihockey\ ticket\ benefit\ available\ for\ employees|unihockey\ ticket\ benefit\ included\ for\ staff|unihockey\ ticket\ benefit\ stipend|unihockey\ ticket\ benefit\ of\ \$100|unihockey\ ticket\ benefits\ program\ for\ all\ employees|unihockey\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ unihockey\ ticket\ benefit|free\ monthly\ unihockey\ ticket\ benefits|monthly\ free\ unihockey\ ticket\ benefit|free\ weekly\ unihockey\ ticket\ benefit|free\ annual\ unihockey\ ticket\ benefit|free\ quarterly\ unihockey\ ticket\ benefit|weekly\ unihockey\ ticket\ benefit|weekly\ unihockey\ ticket\ benefits|daily\ unihockey\ ticket\ benefit|daily\ unihockey\ ticket\ benefits|generous\ unihockey\ ticket\ benefit\ program|generous\ unihockey\ ticket\ benefits\ program|generous\ unihockey\ ticket\ benefit\ plan|generous\ unihockey\ ticket\ benefit\ package|monthly\ unihockey\ ticket\ benefit\ package|monthly\ unihockey\ ticket\ benefits\ package|annual\ unihockey\ ticket\ benefit\ package|quarterly\ unihockey\ ticket\ benefit\ package|weekly\ unihockey\ ticket\ benefit\ package|monthly\ unihockey\ ticket\ stipend\ benefit|unihockey\ ticket\ benefit\ entitlement|unihockey\ ticket\ benefits\ entitlement|unihockey\ ticket\ benefit\ offer|unihockey\ ticket\ benefits\ offer|unihockey\ ticket\ benefit\ perk|unihockey\ ticket\ benefits\ perk|unihockey\ ticket\ benefit\ available\ for\ staff|unihockey\ ticket\ benefit\ \(included\)|unihockey\ ticket\ benefits\ \(included\)|free\ unihockey\ ticket\ benefit\ for\ staff|free\ unihockey\ ticket\ benefits\ for\ staff|free\ unihockey\ ticket\ benefit\ for\ employees|free\ unihockey\ ticket\ benefits\ for\ employees|free\ unihockey\ ticket\ benefit\ for\ team|free\ unihockey\ ticket\ benefit\ for\ all\ staff|free\ unihockey\ ticket\ benefit\ for\ our\ staff|free\ unihockey\ ticket\ benefit\ for\ our\ team|our\ unihockey\ ticket\ benefit\ program|our\ unihockey\ ticket\ benefits\ program|our\ unihockey\ ticket\ benefit\ plan|our\ unihockey\ ticket\ benefits\ plan|our\ unihockey\ ticket\ benefit\ package|our\ unihockey\ ticket\ benefits\ package|your\ unihockey\ ticket\ benefit\ program|your\ unihockey\ ticket\ benefit\ plan|unihockey\ ticket\ benefit\ for\ remote\ staff|unihockey\ ticket\ benefits\ for\ remote\ staff|unihockey\ ticket\ benefit\ for\ remote\ employees|unihockey\ ticket\ benefits\ for\ remote\ employees|unihockey\ ticket\ benefit\ for\ remote\ team|unihockey\ ticket\ benefit\ for\ remote\ workers|unihockey\ ticket\ benefit\ for\ remote\ team\ members|remote\ unihockey\ ticket\ benefit|remote\ unihockey\ ticket\ benefits|remote\ unihockey\ ticket\ benefit\ program|unihockey\ ticket\ benefit\ for\ hybrid\ staff|unihockey\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\ for\ on\-site\ staff|staff\ unihockey\ ticket\ benefit|staff\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ schemes|unihockey\ ticket\ benefits\ schemes|unihockey\ ticket\ benefit\ of\ \$50|unihockey\ ticket\ benefits\ of\ \$50|unihockey\ ticket\ benefit\ of\ \$25|unihockey\ ticket\ benefit\ of\ \$200|monthly\ free\ unihockey\ ticket\ benefits|free\ monthly\ unihockey\ ticket\ benefit\ program|with\ unihockey\ ticket\ benefits|with\ the\ unihockey\ ticket\ benefit|with\ the\ unihockey\ ticket\ benefits|our\ unihockey\ ticket\ benefit\ for\ staff|our\ unihockey\ ticket\ benefits\ for\ staff|our\ unihockey\ ticket\ benefit\ for\ employees|our\ unihockey\ ticket\ benefit\ for\ team|your\ unihockey\ ticket\ benefit\ for\ staff|unihockey\ ticket\ benefits\ provided|unihockey\ ticket\ benefit\ provided\ for\ staff|weekly\ unihockey\ ticket\ benefit\ program|weekly\ unihockey\ ticket\ benefits\ program|weekly\ unihockey\ ticket\ benefit\ plan|daily\ unihockey\ ticket\ benefit\ program|unihockey\ ticket\ benefit\ for\ part\-timers|unihockey\ ticket\ benefits\ for\ part\-timers|unihockey\ ticket\ benefit\ for\ part\-time\ staff|unihockey\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ unihockey\ ticket\ benefit|complimentary\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ for\ vendors|unihockey\ ticket\ benefits\ for\ vendors|unihockey\ ticket\ benefit\ onsite|unihockey\ ticket\ benefits\ onsite|unihockey\ ticket\ benefit\ on\-site|unihockey\ ticket\ benefit\ for\ seasonal\ staff|unihockey\ ticket\ benefits\ for\ seasonal\ staff|unihockey\ ticket\ benefit\ for\ temporary\ staff|unihockey\ ticket\ benefits\ for\ temporary\ staff|unihockey\ ticket\ benefit\ for\ contract\ staff|unihockey\ ticket\ benefits\ for\ contract\ staff|unihockey\ ticket\ benefits\ for\ on\-site\ staff|unihockey\ ticket\ benefits\ for\ on\-site\ employees|unihockey\ ticket\ benefits\ for\ hybrid\ staff|unihockey\ ticket\ benefits\ for\ hybrid\ employees|unihockey\ ticket\ benefit\ for\ hybrid\ team|unihockey\ ticket\ benefits\ for\ hybrid\ team|unihockey\ ticket\ benefits\ for\ remote\ workers|unihockey\ ticket\ benefit\ for\ on\-site\ team|unihockey\ ticket\ benefits\ for\ on\-site\ team|unihockey\ ticket\ benefit\ for\ on\-site\ workers|unihockey\ ticket\ benefits\ for\ on\-site\ workers|unihockey\ ticket\ benefit\ included\ for\ everyone|unihockey\ ticket\ benefits\ included\ for\ everyone|unihockey\ ticket\ benefit\ \(free\)|unihockey\ ticket\ benefits\ \(free\)|unihockey\ ticket\ benefit\ for\ seasonal\ employees|unihockey\ ticket\ benefit\ for\ temporary\ employees|seasonal\ unihockey\ ticket\ benefit|temporary\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\ for\ seasonal\ workers|unihockey\ ticket\ benefits\ for\ seasonal\ workers|unihockey\ ticket\ benefit\ for\ contract\ workers|unihockey\ ticket\ benefits\ for\ contract\ workers|unihockey\ ticket\ benefit\ for\ hybrid\ workers|unihockey\ ticket\ benefits\ for\ hybrid\ workers|unihockey\ ticket\ benefits\ for\ all\ workers|unihockey\ ticket\ benefit\ options|unihockey\ ticket\ benefits\ options|unihockey\ ticket\ benefit\ option|unihockey\ ticket\ benefit\ for\ volunteers|unihockey\ ticket\ benefits\ for\ volunteers|unihockey\ ticket\ benefits\?|unihockey\ ticket\ benefits:|unihockey\ ticket\ benefits\.|unihockey\ ticket\ benefits!|unihockey\ ticket\ benefits\)|unihockey\ ticket\ benefit\ included\ for\ all|employees\ unihockey\ ticket\ benefit|employees\ unihockey\ ticket\ benefits|a\ unihockey\ ticket\ benefit\ for\ employees|a\ unihockey\ ticket\ benefit\ for\ staff|the\ unihockey\ ticket\ benefit\ for\ employees|the\ unihockey\ ticket\ benefit\ for\ staff|unihockey\ ticket\ benefit\ for\ the\ whole\ team|unihockey\ ticket\ benefits\ for\ the\ whole\ team|unihockey\ ticket\ benefit\ for\ everybody|unihockey\ ticket\ benefits\ for\ everybody|paid\ unihockey\ ticket\ benefit|paid\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ reimbursement|unihockey\ ticket\ benefits\ reimbursement|unihockey\ ticket\ benefit\ for\ new\ staff|unihockey\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ unihockey\ ticket\ benefit|includes\ generous\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\ for\ new\ employees|unihockey\ ticket\ benefits\ for\ new\ employees|unihockey\ ticket\ benefit\ for\ all|unihockey\ ticket\ benefits\ for\ all|unihockey\ ticket\ benefit\ for\ the\ staff|unihockey\ ticket\ benefits\ for\ the\ staff|unihockey\ ticket\ benefit\ for\ the\ employees|unihockey\ ticket\ benefits\ for\ the\ employees|unihockey\ ticket\ benefit\ for\ people|unihockey\ ticket\ benefits\ for\ people|unihockey\ ticket\ benefit\ for\ the\ office|unihockey\ ticket\ benefits\ for\ the\ office|offers\ unihockey\ ticket\ benefit|offers\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ at\ no\ cost|unihockey\ ticket\ benefits\ at\ no\ cost|unihockey\ ticket\ benefit\ annually|unihockey\ ticket\ benefits\ annually|unihockey\ ticket\ benefit\ yearly|unihockey\ ticket\ benefits\ yearly|unihockey\ ticket\ benefit\ for\ staff\ members|unihockey\ ticket\ benefits\ for\ staff\ members|unihockey\ ticket\ benefit\ of\ \$75|unihockey\ ticket\ benefit\ of\ \$150|unihockey\ ticket\ benefit\ of\ \$1000|yearly\ unihockey\ ticket\ benefit|yearly\ unihockey\ ticket\ benefits|we\ offer\ a\ unihockey\ ticket\ benefit|we\ offer\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\ applies|unihockey\ ticket\ benefits\ apply|unihockey\ ticket\ benefit\ eligibility|unihockey\ ticket\ benefits\ eligibility|unihockey\ ticket\ benefit\ for\ freelancers|unihockey\ ticket\ benefits\ for\ freelancers|unihockey\ ticket\ benefit\ for\ gig\ workers|unihockey\ ticket\ benefit\ for\ shift\ workers|unihockey\ ticket\ benefit\ for\ night\ staff|unihockey\ ticket\ benefit\ for\ weekend\ staff|unihockey\ ticket\ benefit\ for\ hourly\ staff|unihockey\ ticket\ benefit\ for\ managers|unihockey\ ticket\ benefit\ for\ directors|unihockey\ ticket\ benefit\ for\ drivers|unihockey\ ticket\ benefit\ for\ nurses|unihockey\ ticket\ benefit\ for\ trainees|unihockey\ ticket\ benefit\ for\ part\-time\ workers|unihockey\ ticket\ benefits\ for\ part\-time\ workers|unihockey\ ticket\ benefit\ for\ full\-time\ workers|unihockey\ ticket\ benefits\ for\ full\-time\ workers|unihockey\ ticket\ benefit\ for\ our\ contractors|unihockey\ ticket\ benefits\ for\ our\ contractors|unihockey\ ticket\ benefit\ of\ \$250|unihockey\ ticket\ benefit\ of\ \$300|unihockey\ ticket\ benefit\ worth\ \$100|unihockey\ ticket\ benefit\ worth\ \$500|unihockey\ ticket\ benefit\ up\ to\ \$100|unihockey\ ticket\ benefits\ up\ to\ \$100|unihockey\ ticket\ benefit\ \(monthly\)|unihockey\ ticket\ benefits\ \(monthly\)|unihockey\ ticket\ benefit\ \(remote\)|unihockey\ ticket\ benefit\ \(for\ employees\)|unihockey\ ticket\ benefit\ subsidy|unihockey\ ticket\ benefit\ discount|unihockey\ ticket\ benefit\ voucher|subsidized\ unihockey\ ticket\ benefit|subsidized\ unihockey\ ticket\ benefits|company\ unihockey\ ticket\ benefit|company\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ –\ program|unihockey\ ticket\ benefit\ –\ included|unihockey\ ticket\ benefit!!|unihockey\ ticket\ benefits!!|unihockey\ ticket\ benefit!\?|unihockey\ ticket\ benefit\ for\ students|unihockey\ ticket\ benefits\ for\ students|unihockey\ ticket\ benefit\ for\ learners|unihockey\ ticket\ benefits\ for\ learners|unihockey\ ticket\ benefit\ for\ pupils|unihockey\ ticket\ benefit\ for\ teachers|unihockey\ ticket\ benefit\ for\ parents|unihockey\ ticket\ benefit\ for\ graduates|unihockey\ ticket\ benefit\ for\ alumni|unihockey\ ticket\ benefit\ for\ a\ student|student\ unihockey\ ticket\ benefit|student\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ credit|unihockey\ ticket\ benefits\ credit|unihockey\ ticket\ benefit\ credits|unihockey\ ticket\ benefit\ worth\ \$250|unihockey\ ticket\ benefits\ worth\ \$250|unihockey\ ticket\ benefit\ worth\ \$50|unihockey\ ticket\ benefit\ worth\ \$200|unihockey\ ticket\ benefit\ worth\ \$75|unihockey\ ticket\ benefit\ worth\ \$150|unihockey\ ticket\ benefit\ of\ \$500|unihockey\ ticket\ benefits\ of\ \$500|unihockey\ ticket\ benefit\ up\ to\ \$250|unihockey\ ticket\ benefits\ up\ to\ \$250|unihockey\ ticket\ benefit\ allowance|unihockey\ ticket\ benefits\ allowance|unihockey\ ticket\ benefit\ cashback|unihockey\ ticket\ benefit\ rebate|unihockey\ ticket\ benefit\ refund|unihockey\ ticket\ benefit\-programs|unihockey\ ticket\ benefits\-programs|unihockey\ ticket\ benefit\-plans|unihockey\ ticket\ benefit\-packages|unihockey\ ticket\ benefit–program|unihockey\ ticket\ benefit–programs|unihockey\ ticket\ benefit–plan|unihockey\ ticket\ benefit–plans|unihockey\ ticket\ benefit–package|unihockey\ ticket\ benefit–packages|unihockey\ ticket\ benefits–program|unihockey\ ticket\ benefits–programs|unihockey\ ticket\ benefit—program|unihockey\ ticket\ benefit—programs|unihockey\ ticket\ benefit—plan|unihockey\ ticket\ benefit—package|unihockey\ ticket\ benefit\ \(staff\)|unihockey\ ticket\ benefits\ \(staff\)|unihockey\ ticket\ benefit\ \(employees\)|unihockey\ ticket\ benefit\ \(team\)|unihockey\ ticket\ benefit\ \(all\ staff\)|unihockey\ ticket\ benefit\ \(everyone\)|unihockey\ ticket\ benefit\ \(for\ staff\)|no\ unihockey\ ticket\ benefit|no\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ policy|unihockey\ ticket\ benefits\ policy|unihockey\ ticket\ benefit\ policies|unihockey\ ticket\ benefits–plan|unihockey\ ticket\ benefits–plans|unihockey\ ticket\ benefits–package|unihockey\ ticket\ benefits–packages|unihockey\ ticket\ benefits—program|unihockey\ ticket\ benefits—programs|unihockey\ ticket\ benefits—plan|unihockey\ ticket\ benefits—plans|unihockey\ ticket\ benefits—package|unihockey\ ticket\ benefits—packages|unihockey\ ticket\ benefit—plans|unihockey\ ticket\ benefit—packages|unihockey\ ticket\ benefit\-perk|unihockey\ ticket\ benefit\-perks|unihockey\ ticket\ benefits\-perk|unihockey\ ticket\ benefit\-scheme|unihockey\ ticket\ benefit\-schemes|unihockey\ ticket\ benefit\-option|unihockey\ ticket\ benefit\-options|unihockey\ ticket\ benefit\-policy|unihockey\ ticket\ benefit\-policies|unihockey\ ticket\ benefit\-entitlement|unihockey\ ticket\ benefit\-reimbursement|unihockey\ ticket\ benefit\-stipend|unihockey\ ticket\ benefit\-allowance|a\ unihockey\ ticket\ benefit\ plan|a\ unihockey\ ticket\ benefit\ plans|a\ unihockey\ ticket\ benefit\ package|a\ unihockey\ ticket\ benefit\ packages|a\ unihockey\ ticket\ benefits\ plan|a\ unihockey\ ticket\ benefits\ package|a\ unihockey\ ticket\ benefit\ perk|a\ unihockey\ ticket\ benefit\ scheme|a\ unihockey\ ticket\ benefit\ policy|the\ unihockey\ ticket\ benefit\ plan|the\ unihockey\ ticket\ benefit\ package|the\ unihockey\ ticket\ benefits\ plan|the\ unihockey\ ticket\ benefits\ package|the\ unihockey\ ticket\ benefit\ perk|the\ unihockey\ ticket\ benefit\ scheme|unihockey\ ticket\ benefit\ today|unihockey\ ticket\ benefits\ today|unihockey\ ticket\ benefit\ now|unihockey\ ticket\ benefits\ now|unihockey\ ticket\ benefit\ plan\ today|unihockey\ ticket\ benefit\ program\ today|unihockey\ ticket\ benefit\ of\ \$400|unihockey\ ticket\ benefits\ of\ \$400|unihockey\ ticket\ benefit\ worth\ \$400|unihockey\ ticket\ benefits\ worth\ \$400|unihockey\ ticket\ benefit\ up\ to\ \$400|unihockey\ ticket\ benefits\ up\ to\ \$400|unihockey\ ticket\ benefit\ of\ \$600|unihockey\ ticket\ benefits\ of\ \$600|unihockey\ ticket\ benefit\ worth\ \$600|unihockey\ ticket\ benefits\ worth\ \$600|unihockey\ ticket\ benefit\ up\ to\ \$600|unihockey\ ticket\ benefits\ up\ to\ \$600|unihockey\ ticket\ benefit\ of\ \$800|unihockey\ ticket\ benefits\ of\ \$800|unihockey\ ticket\ benefit\ worth\ \$800|unihockey\ ticket\ benefits\ worth\ \$800|unihockey\ ticket\ benefit\ up\ to\ \$800|unihockey\ ticket\ benefits\ up\ to\ \$800|unihockey\ ticket\ benefit\ for\ dads|unihockey\ ticket\ benefits\ for\ dads|unihockey\ ticket\ benefit\ for\ fathers|unihockey\ ticket\ benefits\ for\ fathers|unihockey\ ticket\ benefits\ for\ parents|unihockey\ ticket\ benefit\ for\ crew|unihockey\ ticket\ benefits\ for\ crew|unihockey\ ticket\ benefit\ for\ aides|unihockey\ ticket\ benefits\ for\ aides|unihockey\ ticket\ benefit\ for\ temps|unihockey\ ticket\ benefits\ for\ temps|unihockey\ ticket\ benefit\ for\ helpers|unihockey\ ticket\ benefits\ for\ helpers|unihockey\ ticket\ benefit\ for\ apprentices|unihockey\ ticket\ benefits\ for\ apprentices|unihockey\ ticket\ benefit\ for\ applicants|unihockey\ ticket\ benefits\ for\ applicants|unihockey\ ticket\ benefit\ for\ candidates|unihockey\ ticket\ benefits\ for\ candidates|unihockey\ ticket\ benefit\ for\ executives|unihockey\ ticket\ benefits\ for\ executives|unihockey\ ticket\ benefit\ bonus|unihockey\ ticket\ benefits\ bonus|unihockey\ ticket\ benefit\ grant|unihockey\ ticket\ benefits\ grant|unihockey\ ticket\ benefit\ points|unihockey\ ticket\ benefits\ points|unihockey\ ticket\ benefit\ reward|unihockey\ ticket\ benefits\ reward|unihockey\ ticket\ benefit\ coverage|unihockey\ ticket\ benefits\ coverage|unihockey\ ticket\ benefit\ fund|unihockey\ ticket\ benefits\ fund|unihockey\ ticket\ benefit\ support|unihockey\ ticket\ benefits\ support|additional\ unihockey\ ticket\ benefit|additional\ unihockey\ ticket\ benefits|extra\ unihockey\ ticket\ benefit|extra\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ \$400|unihockey\ ticket\ benefits\ \$400|unihockey\ ticket\ benefit\ \$600|unihockey\ ticket\ benefits\ \$600|unihockey\ ticket\ benefit\ \$800|unihockey\ ticket\ benefits\ \$800|unihockey\ ticket\ benefit\ \$900|unihockey\ ticket\ benefits\ \$900|unihockey\ ticket\ benefit\ of\ \$900|unihockey\ ticket\ benefits\ of\ \$900|unihockey\ ticket\ benefit\ worth\ \$900|unihockey\ ticket\ benefits\ worth\ \$900|unihockey\ ticket\ benefit\ up\ to\ \$900|unihockey\ ticket\ benefits\ up\ to\ \$900|unihockey\ ticket\ benefit\ for\ moms|unihockey\ ticket\ benefits\ for\ moms|unihockey\ ticket\ benefit\ for\ mothers|unihockey\ ticket\ benefits\ for\ mothers|unihockey\ ticket\ benefit\ for\ kids|unihockey\ ticket\ benefits\ for\ kids|unihockey\ ticket\ benefit\ for\ children|unihockey\ ticket\ benefits\ for\ children|unihockey\ ticket\ benefit\ for\ seniors|unihockey\ ticket\ benefits\ for\ seniors|unihockey\ ticket\ benefit\ for\ retirees|unihockey\ ticket\ benefits\ for\ retirees|unihockey\ ticket\ benefit\ for\ veterans|unihockey\ ticket\ benefits\ for\ veterans|unihockey\ ticket\ benefit\ for\ spouses|unihockey\ ticket\ benefits\ for\ spouses|unihockey\ ticket\ benefit\ for\ partners|unihockey\ ticket\ benefits\ for\ partners|unihockey\ ticket\ benefit\ for\ families|unihockey\ ticket\ benefits\ for\ families|unihockey\ ticket\ benefit\ for\ dependents|unihockey\ ticket\ benefits\ for\ dependents|unihockey\ ticket\ benefit\ card|unihockey\ ticket\ benefits\ card|unihockey\ ticket\ benefit\ pass|unihockey\ ticket\ benefits\ pass|unihockey\ ticket\ benefit\ access|unihockey\ ticket\ benefits\ access|unihockey\ ticket\ benefit\ entry|unihockey\ ticket\ benefits\ entry|unihockey\ ticket\ benefit\ \$1000|unihockey\ ticket\ benefits\ \$1000|unihockey\ ticket\ benefit\ worth\ \$1000|unihockey\ ticket\ benefits\ worth\ \$1000|unihockey\ ticket\ benefit\ up\ to\ \$1000|unihockey\ ticket\ benefits\ up\ to\ \$1000|unihockey\ ticket\ benefit\ \$125|unihockey\ ticket\ benefits\ \$125|unihockey\ ticket\ benefit\ \$175|unihockey\ ticket\ benefits\ \$175|unihockey\ ticket\ benefit\ for\ grandparents|unihockey\ ticket\ benefits\ for\ grandparents|unihockey\ ticket\ benefit\ for\ toddlers|unihockey\ ticket\ benefits\ for\ toddlers|unihockey\ ticket\ benefit\ for\ infants|unihockey\ ticket\ benefits\ for\ infants|unihockey\ ticket\ benefit\ for\ babies|unihockey\ ticket\ benefits\ for\ babies|unihockey\ ticket\ benefit\ for\ teens|unihockey\ ticket\ benefits\ for\ teens|unihockey\ ticket\ benefit\ for\ teenagers|unihockey\ ticket\ benefits\ for\ teenagers|unihockey\ ticket\ benefit\ for\ adults|unihockey\ ticket\ benefits\ for\ adults|unihockey\ ticket\ benefit\ for\ women|unihockey\ ticket\ benefits\ for\ women|unihockey\ ticket\ benefit\ for\ men|unihockey\ ticket\ benefits\ for\ men|unihockey\ ticket\ benefit\ for\ girls|unihockey\ ticket\ benefits\ for\ girls|unihockey\ ticket\ benefit\ for\ boys|unihockey\ ticket\ benefits\ for\ boys|unihockey\ ticket\ benefit\ ticket|unihockey\ ticket\ benefits\ ticket|unihockey\ ticket\ benefits\ voucher|unihockey\ ticket\ benefit\ membership|unihockey\ ticket\ benefits\ membership|unihockey\ ticket\ benefit\ subscription|unihockey\ ticket\ benefits\ subscription|unihockey\ ticket\ benefit\ \$1500|unihockey\ ticket\ benefits\ \$1500|unihockey\ ticket\ benefit\ worth\ \$1500|unihockey\ ticket\ benefits\ worth\ \$1500|unihockey\ ticket\ benefit\ up\ to\ \$1500|unihockey\ ticket\ benefits\ up\ to\ \$1500|unihockey\ ticket\ benefit\ \$225|unihockey\ ticket\ benefits\ \$225|unihockey\ ticket\ benefit\ \$275|unihockey\ ticket\ benefits\ \$275|unihockey\ ticket\ benefit\ is\ included|unihockey\ ticket\ benefits\ are\ included|unihockey\ ticket\ benefit\ is\ provided|unihockey\ ticket\ benefits\ are\ provided|unihockey\ ticket\ benefit\ \-\ included|unihockey\ ticket\ benefits\ \-\ included|unihockey\ ticket\ benefit\ \-\ provided|unihockey\ ticket\ benefits\ \-\ provided|a\ monthly\ unihockey\ ticket\ benefit|a\ monthly\ unihockey\ ticket\ benefits|the\ monthly\ unihockey\ ticket\ benefit|unihockey\ ticket\ benefit\ per\ month|unihockey\ ticket\ benefits\ per\ month|unihockey\ ticket\ benefit\ per\ year|unihockey\ ticket\ benefits\ per\ year|unihockey\ ticket\ benefit\ \(worth\ \$100\)|unihockey\ ticket\ benefits\ \(worth\ \$100\)|unihockey\ ticket\ benefit\ \&\ more|unihockey\ ticket\ benefits\ \&\ more|unihockey\ ticket\ benefit\ from\ day\ one|unihockey\ ticket\ benefits\ from\ day\ one|unihockey\ ticket\ benefit\ for\ every\ employee|unihockey\ ticket\ benefits\ for\ every\ employee|unihockey\ ticket\ benefit\ for\ each\ employee|unihockey\ ticket\ benefits\ for\ each\ employee|unihockey\ ticket\ benefit\ for\ every\ worker|unihockey\ ticket\ benefits\ for\ every\ worker|unihockey\ ticket\ benefit\ for\ each\ worker|unihockey\ ticket\ benefits\ for\ each\ worker|unihockey\ ticket\ benefit\ for\ employee|unihockey\ ticket\ benefits\ for\ employee|unihockey\ ticket\ benefit\ for\ worker|unihockey\ ticket\ benefits\ for\ worker|unihockey\ ticket\ benefit\ for\ all\ the\ staff|unihockey\ ticket\ benefits\ for\ all\ the\ staff|unihockey\ ticket\ benefit\ for\ all\ the\ employees|unihockey\ ticket\ benefits\ for\ all\ the\ employees|unihockey\ ticket\ benefit\ perks|unihockey\ ticket\ benefits\ perks|unihockey\ ticket\ benefit\ weekly|unihockey\ ticket\ benefits\ weekly|unihockey\ ticket\ benefit\ \$700|unihockey\ ticket\ benefits\ \$700|unihockey\ ticket\ benefit\ \$500|unihockey\ ticket\ benefits\ \$500|unihockey\ ticket\ benefit\ worth\ \$950|unihockey\ ticket\ benefits\ worth\ \$950|unihockey\ ticket\ benefit\ worth\ \$700|unihockey\ ticket\ benefits\ worth\ \$700|unihockey\ ticket\ benefit\ up\ to\ \$700|unihockey\ ticket\ benefits\ up\ to\ \$700|unihockey\ ticket\ benefit\ for\ sons|unihockey\ ticket\ benefits\ for\ sons|unihockey\ ticket\ benefit\ for\ daughters|unihockey\ ticket\ benefits\ for\ daughters|unihockey\ ticket\ benefit\ for\ siblings|unihockey\ ticket\ benefits\ for\ siblings|unihockey\ ticket\ benefit\ for\ brothers|unihockey\ ticket\ benefits\ for\ brothers|unihockey\ ticket\ benefit\ for\ sisters|unihockey\ ticket\ benefits\ for\ sisters|unihockey\ ticket\ benefit\ for\ husbands|unihockey\ ticket\ benefits\ for\ husbands|unihockey\ ticket\ benefit\ for\ wives|unihockey\ ticket\ benefits\ for\ wives|unihockey\ ticket\ benefit\ for\ grandchildren|unihockey\ ticket\ benefits\ for\ grandchildren|unihockey\ ticket\ benefit\ for\ nieces|unihockey\ ticket\ benefits\ for\ nieces|unihockey\ ticket\ benefit\ for\ nephews|unihockey\ ticket\ benefits\ for\ nephews|unihockey\ ticket\ benefit\ for\ uncles|unihockey\ ticket\ benefits\ for\ uncles|unihockey\ ticket\ benefit\ for\ aunts|unihockey\ ticket\ benefits\ for\ aunts|unihockey\ ticket\ benefit\ for\ cousins|unihockey\ ticket\ benefits\ for\ cousins|unihockey\ ticket\ benefit\ wallet|unihockey\ ticket\ benefits\ wallet|unihockey\ ticket\ benefit\ gift|unihockey\ ticket\ benefits\ gift|unihockey\ ticket\ benefit\ coupon|unihockey\ ticket\ benefits\ coupon|unihockey\ ticket\ benefit\ deal|unihockey\ ticket\ benefits\ deal|unihockey\ ticket\ benefit\ credit\ card|unihockey\ ticket\ benefits\ credit\ card|unihockey\ ticket\ benefit\ gift\ card|unihockey\ ticket\ benefits\ gift\ card|unihockey\ ticket\ benefit\ \$2000|unihockey\ ticket\ benefits\ \$2000|unihockey\ ticket\ benefit\ worth\ \$2000|unihockey\ ticket\ benefits\ worth\ \$2000|unihockey\ ticket\ benefit\ up\ to\ \$2000|unihockey\ ticket\ benefits\ up\ to\ \$2000|unihockey\ ticket\ benefit\ \$325|unihockey\ ticket\ benefits\ \$325|unihockey\ ticket\ benefit\ \$375|unihockey\ ticket\ benefits\ \$375|unihockey\ ticket\ benefit…|unihockey\ ticket\ benefits…|unihockey\ ticket\ benefit\ …|unihockey\ ticket\ benefits\ …|unihockey\ ticket\ benefit\-|unihockey\ ticket\ benefits\-|unihockey\ ticket\ benefit\ \-|unihockey\ ticket\ benefits\ \-|unihockey\ ticket\ benefit–|unihockey\ ticket\ benefits–|unihockey\ ticket\ benefit—|unihockey\ ticket\ benefits—|unihockey\ ticket\ benefit\ wallet\ for\ employees|unihockey\ ticket\ benefits\ wallet\ for\ employees|unihockey\ ticket\ benefit\ wallet\ for\ staff|unihockey\ ticket\ benefits\ wallet\ for\ staff|unihockey\ ticket\ benefit\ for\ in\-laws|unihockey\ ticket\ benefits\ for\ in\-laws|unihockey\ ticket\ benefit\ for\ stepchildren|unihockey\ ticket\ benefits\ for\ stepchildren|unihockey\ ticket\ benefit\ for\ stepkids|unihockey\ ticket\ benefits\ for\ stepkids|unihockey\ ticket\ benefit\ for\ foster\ children|unihockey\ ticket\ benefits\ for\ foster\ children|unihockey\ ticket\ benefit\ for\ adopted\ children|unihockey\ ticket\ benefits\ for\ adopted\ children|unihockey\ ticket\ benefit\ for\ godchildren|unihockey\ ticket\ benefits\ for\ godchildren|unihockey\ ticket\ benefit\ for\ grandsons|unihockey\ ticket\ benefits\ for\ grandsons|unihockey\ ticket\ benefit\ for\ granddaughters|unihockey\ ticket\ benefits\ for\ granddaughters|unihockey\ ticket\ benefit\ for\ great\-grandchildren|unihockey\ ticket\ benefits\ for\ great\-grandchildren|unihockey\ ticket\ benefit\ for\ parents\-in\-law|unihockey\ ticket\ benefits\ for\ parents\-in\-law|unihockey\ ticket\ benefit\ for\ mothers\-in\-law|unihockey\ ticket\ benefits\ for\ mothers\-in\-law|unihockey\ ticket\ benefit\ for\ fathers\-in\-law|unihockey\ ticket\ benefits\ for\ fathers\-in\-law|unihockey\ ticket\ benefit\ for\ sisters\-in\-law|unihockey\ ticket\ benefits\ for\ sisters\-in\-law|unihockey\ ticket\ benefit\ for\ brothers\-in\-law|unihockey\ ticket\ benefits\ for\ brothers\-in\-law|unihockey\ ticket\ benefit\ check|unihockey\ ticket\ benefits\ check|unihockey\ ticket\ benefit\ payout|unihockey\ ticket\ benefits\ payout|unihockey\ ticket\ benefit\ app|unihockey\ ticket\ benefits\ app|unihockey\ ticket\ benefit\ portal|unihockey\ ticket\ benefits\ portal|unihockey\ ticket\ benefit\ account|unihockey\ ticket\ benefits\ account|unihockey\ ticket\ benefit\ balance|unihockey\ ticket\ benefits\ balance|unihockey\ ticket\ benefit\ \$2500|unihockey\ ticket\ benefits\ \$2500|unihockey\ ticket\ benefit\ worth\ \$2500|unihockey\ ticket\ benefits\ worth\ \$2500|unihockey\ ticket\ benefit\ up\ to\ \$2500|unihockey\ ticket\ benefits\ up\ to\ \$2500|unihockey\ ticket\ benefit\ \$100|unihockey\ ticket\ benefits\ \$100|unihockey\ ticket\ benefit\ \$425|unihockey\ ticket\ benefits\ \$425|unihockey\ ticket\ benefit\ \$475|unihockey\ ticket\ benefits\ \$475|unihockey\ ticket\ benefit\ each\ month|unihockey\ ticket\ benefits\ each\ month|unihockey\ ticket\ benefit\ every\ month|unihockey\ ticket\ benefits\ every\ month|unihockey\ ticket\ benefit\ each\ year|unihockey\ ticket\ benefits\ each\ year|unihockey\ ticket\ benefit\ every\ year|unihockey\ ticket\ benefits\ every\ year|unihockey\ ticket\ benefit\ each\ week|unihockey\ ticket\ benefits\ each\ week|unihockey\ ticket\ benefit\ every\ week|unihockey\ ticket\ benefits\ every\ week|unihockey\ ticket\ benefit\ each\ day|unihockey\ ticket\ benefits\ each\ day|unihockey\ ticket\ benefit\ every\ day|unihockey\ ticket\ benefits\ every\ day|unihockey\ ticket\ benefit\ per\ week|unihockey\ ticket\ benefits\ per\ week|unihockey\ ticket\ benefit\ per\ day|unihockey\ ticket\ benefits\ per\ day|unihockey\ ticket\ benefit;|unihockey\ ticket\ benefits;|unihockey\ ticket\ benefit,|unihockey\ ticket\ benefits,|unihockey\ ticket\ benefit\ check\ for\ employees|unihockey\ ticket\ benefits\ check\ for\ employees|unihockey\ ticket\ benefit\ account\ for\ staff|unihockey\ ticket\ benefits\ account\ for\ staff|free\ unihockey\ ticket\ benefits\ for\ all\ staff|free\ unihockey\ ticket\ benefit\ for\ all\ employees|free\ unihockey\ ticket\ benefits\ for\ all\ employees|free\ unihockey\ ticket\ benefits\ for\ team|free\ unihockey\ ticket\ benefit\ for\ volunteers|free\ unihockey\ ticket\ benefits\ for\ volunteers|free\ unihockey\ ticket\ benefit\ for\ workers|free\ unihockey\ ticket\ benefits\ for\ workers|free\ unihockey\ ticket\ benefit\ for\ everyone|free\ unihockey\ ticket\ benefits\ for\ everyone|free\ unihockey\ ticket\ benefit\ for\ team\ members|free\ unihockey\ ticket\ benefits\ for\ team\ members|free\ unihockey\ ticket\ benefit\ for\ colleagues|free\ unihockey\ ticket\ benefits\ for\ colleagues|includes\ unihockey\ ticket\ benefit\ for\ staff|includes\ unihockey\ ticket\ benefits\ for\ staff|includes\ unihockey\ ticket\ benefit\ for\ employees|includes\ unihockey\ ticket\ benefits\ for\ employees|includes\ unihockey\ ticket\ benefit\ for\ all\ staff|includes\ unihockey\ ticket\ benefits\ for\ all\ staff|includes\ unihockey\ ticket\ benefit\ for\ all\ employees|includes\ unihockey\ ticket\ benefits\ for\ all\ employees|includes\ unihockey\ ticket\ benefit\ for\ team|includes\ unihockey\ ticket\ benefits\ for\ team|includes\ unihockey\ ticket\ benefit\ for\ volunteers|includes\ unihockey\ ticket\ benefits\ for\ volunteers|includes\ unihockey\ ticket\ benefit\ for\ workers|includes\ unihockey\ ticket\ benefits\ for\ workers|includes\ unihockey\ ticket\ benefit\ for\ everyone|includes\ unihockey\ ticket\ benefits\ for\ everyone|includes\ unihockey\ ticket\ benefit\ for\ team\ members|includes\ unihockey\ ticket\ benefits\ for\ team\ members|includes\ unihockey\ ticket\ benefit\ for\ colleagues|includes\ unihockey\ ticket\ benefits\ for\ colleagues|with\ unihockey\ ticket\ benefit\ for\ staff|with\ unihockey\ ticket\ benefits\ for\ staff|with\ unihockey\ ticket\ benefit\ for\ employees|with\ unihockey\ ticket\ benefits\ for\ employees|with\ unihockey\ ticket\ benefit\ for\ all\ staff|with\ unihockey\ ticket\ benefits\ for\ all\ staff|with\ unihockey\ ticket\ benefit\ for\ all\ employees|with\ unihockey\ ticket\ benefits\ for\ all\ employees|with\ unihockey\ ticket\ benefit\ for\ team|with\ unihockey\ ticket\ benefits\ for\ team|with\ unihockey\ ticket\ benefit\ for\ volunteers|with\ unihockey\ ticket\ benefits\ for\ volunteers|with\ unihockey\ ticket\ benefit\ for\ workers|with\ unihockey\ ticket\ benefits\ for\ workers|with\ unihockey\ ticket\ benefit\ for\ everyone|with\ unihockey\ ticket\ benefits\ for\ everyone|with\ unihockey\ ticket\ benefit\ for\ team\ members|with\ unihockey\ ticket\ benefits\ for\ team\ members|with\ unihockey\ ticket\ benefit\ for\ colleagues|with\ unihockey\ ticket\ benefits\ for\ colleagues|our\ unihockey\ ticket\ benefits\ for\ employees|our\ unihockey\ ticket\ benefit\ for\ all\ staff|our\ unihockey\ ticket\ benefits\ for\ all\ staff|our\ unihockey\ ticket\ benefit\ for\ all\ employees|our\ unihockey\ ticket\ benefits\ for\ all\ employees|our\ unihockey\ ticket\ benefits\ for\ team|our\ unihockey\ ticket\ benefit\ for\ volunteers|our\ unihockey\ ticket\ benefits\ for\ volunteers|our\ unihockey\ ticket\ benefit\ for\ workers|our\ unihockey\ ticket\ benefits\ for\ workers|our\ unihockey\ ticket\ benefit\ for\ everyone|our\ unihockey\ ticket\ benefits\ for\ everyone|our\ unihockey\ ticket\ benefit\ for\ team\ members|our\ unihockey\ ticket\ benefits\ for\ team\ members|our\ unihockey\ ticket\ benefit\ for\ colleagues|our\ unihockey\ ticket\ benefits\ for\ colleagues|your\ unihockey\ ticket\ benefits\ for\ staff|your\ unihockey\ ticket\ benefit\ for\ employees|your\ unihockey\ ticket\ benefits\ for\ employees|your\ unihockey\ ticket\ benefit\ for\ all\ staff|your\ unihockey\ ticket\ benefits\ for\ all\ staff|your\ unihockey\ ticket\ benefit\ for\ all\ employees|your\ unihockey\ ticket\ benefits\ for\ all\ employees|your\ unihockey\ ticket\ benefit\ for\ team|your\ unihockey\ ticket\ benefits\ for\ team|your\ unihockey\ ticket\ benefit\ for\ volunteers|your\ unihockey\ ticket\ benefits\ for\ volunteers|your\ unihockey\ ticket\ benefit\ for\ workers|your\ unihockey\ ticket\ benefits\ for\ workers|your\ unihockey\ ticket\ benefit\ for\ everyone|your\ unihockey\ ticket\ benefits\ for\ everyone|your\ unihockey\ ticket\ benefit\ for\ team\ members|your\ unihockey\ ticket\ benefits\ for\ team\ members|your\ unihockey\ ticket\ benefit\ for\ colleagues|your\ unihockey\ ticket\ benefits\ for\ colleagues|unihockey\ ticket\ benefit\ for\ widows|unihockey\ ticket\ benefits\ for\ widows|unihockey\ ticket\ benefit\ for\ widowers|unihockey\ ticket\ benefits\ for\ widowers|unihockey\ ticket\ benefit\ for\ orphans|unihockey\ ticket\ benefits\ for\ orphans|unihockey\ ticket\ benefit\ for\ foster\ parents|unihockey\ ticket\ benefits\ for\ foster\ parents|unihockey\ ticket\ benefit\ for\ single\ parents|unihockey\ ticket\ benefits\ for\ single\ parents|unihockey\ ticket\ benefit\ for\ new\ parents|unihockey\ ticket\ benefits\ for\ new\ parents|unihockey\ ticket\ benefit\ for\ expecting\ mothers|unihockey\ ticket\ benefits\ for\ expecting\ mothers|unihockey\ ticket\ benefit\ for\ pregnant\ women|unihockey\ ticket\ benefits\ for\ pregnant\ women|unihockey\ ticket\ benefit\ helpline|unihockey\ ticket\ benefits\ helpline|unihockey\ ticket\ benefit\ hotline|unihockey\ ticket\ benefits\ hotline|unihockey\ ticket\ benefit\ center|unihockey\ ticket\ benefits\ center|unihockey\ ticket\ benefit\ centre|unihockey\ ticket\ benefits\ centre|unihockey\ ticket\ benefit\ office|unihockey\ ticket\ benefits\ office|unihockey\ ticket\ benefit\ desk|unihockey\ ticket\ benefits\ desk|unihockey\ ticket\ benefit\ line|unihockey\ ticket\ benefits\ line|unihockey\ ticket\ benefit\ \$3000|unihockey\ ticket\ benefits\ \$3000|unihockey\ ticket\ benefit\ worth\ \$3000|unihockey\ ticket\ benefits\ worth\ \$3000|unihockey\ ticket\ benefit\ up\ to\ \$3000|unihockey\ ticket\ benefits\ up\ to\ \$3000|unihockey\ ticket\ benefit\ \$525|unihockey\ ticket\ benefits\ \$525|unihockey\ ticket\ benefit\ \$575|unihockey\ ticket\ benefits\ \$575|unihockey\ ticket\ benefit\ twice\ a\ month|unihockey\ ticket\ benefits\ twice\ a\ month|unihockey\ ticket\ benefit\ twice\ a\ year|unihockey\ ticket\ benefits\ twice\ a\ year|unihockey\ ticket\ benefit\ once\ a\ month|unihockey\ ticket\ benefits\ once\ a\ month|unihockey\ ticket\ benefit\ once\ a\ year|unihockey\ ticket\ benefits\ once\ a\ year|unihockey\ ticket\ benefit\.\.|unihockey\ ticket\ benefits\.\.|free\ unihockey\-ticket\ benefit|free\ unihockey\-ticket\ benefits|includes\ unihockey\-ticket\ benefit|includes\ unihockey\-ticket\ benefits|with\ unihockey\-ticket\ benefit|with\ unihockey\-ticket\ benefits|our\ unihockey\-ticket\ benefit|our\ unihockey\-ticket\ benefits|your\ unihockey\-ticket\ benefit|your\ unihockey\-ticket\ benefits|a\ unihockey\-ticket\ benefits|the\ unihockey\-ticket\ benefit|monthly\ unihockey\-ticket\ benefit|monthly\ unihockey\-ticket\ benefits|annual\ unihockey\-ticket\ benefit|annual\ unihockey\-ticket\ benefits|generous\ unihockey\-ticket\ benefit|generous\ unihockey\-ticket\ benefits|paid\ unihockey\-ticket\ benefit|paid\ unihockey\-ticket\ benefits|unihockey\-ticket\ benefits\ for\ employees|unihockey\-ticket\ benefits\ for\ all\ staff|unihockey\-ticket\ benefits\ for\ all\ employees|unihockey\-ticket\ benefits\ for\ team|unihockey\-ticket\ benefit\ for\ volunteers|unihockey\-ticket\ benefits\ for\ volunteers|unihockey\-ticket\ benefit\ for\ workers|unihockey\-ticket\ benefits\ for\ workers|unihockey\-ticket\ benefit\ for\ everyone|unihockey\-ticket\ benefits\ for\ everyone|unihockey\-ticket\ benefit\ for\ team\ members|unihockey\-ticket\ benefits\ for\ team\ members|unihockey\-ticket\ benefit\ for\ colleagues|unihockey\-ticket\ benefits\ for\ colleagues|unihockey\-ticket\ benefit\ for\ contractors|unihockey\-ticket\ benefits\ for\ contractors|unihockey\-ticket\ benefit\ for\ interns|unihockey\-ticket\ benefits\ for\ interns|unihockey\-ticket\ benefit\ package|unihockey\-ticket\ benefits\ package|unihockey\-ticket\ benefit\ scheme|unihockey\-ticket\ benefits\ scheme|unihockey\-ticket\ benefit\ policy|unihockey\-ticket\ benefits\ policy|unihockey\-ticket\ benefit\ perk|unihockey\-ticket\ benefits\ perk|unihockey\-ticket\ benefit\ options|unihockey\-ticket\ benefits\ options|unihockey\ ticket\ benefit\ \$3500|unihockey\ ticket\ benefits\ \$3500|unihockey\ ticket\ benefit\ worth\ \$3500|unihockey\ ticket\ benefits\ worth\ \$3500|unihockey\ ticket\ benefit\ up\ to\ \$3500|unihockey\ ticket\ benefits\ up\ to\ \$3500|unihockey\ ticket\ benefit\ \$625|unihockey\ ticket\ benefits\ \$625|unihockey\ ticket\ benefit\ \$675|unihockey\ ticket\ benefits\ \$675|unihockey\ ticket\ benefit\ for\ stepparents|unihockey\ ticket\ benefits\ for\ stepparents|unihockey\ ticket\ benefit\ for\ stepmothers|unihockey\ ticket\ benefits\ for\ stepmothers|unihockey\ ticket\ benefit\ for\ stepfathers|unihockey\ ticket\ benefits\ for\ stepfathers|unihockey\ ticket\ benefit\ for\ godparents|unihockey\ ticket\ benefits\ for\ godparents|unihockey\ ticket\ benefit\ for\ godmothers|unihockey\ ticket\ benefits\ for\ godmothers|unihockey\ ticket\ benefit\ for\ godfathers|unihockey\ ticket\ benefits\ for\ godfathers|unihockey\ ticket\ benefit\ for\ boyfriends|unihockey\ ticket\ benefits\ for\ boyfriends|unihockey\ ticket\ benefit\ for\ girlfriends|unihockey\ ticket\ benefits\ for\ girlfriends|unihockey\ ticket\ benefit\ marketplace|unihockey\ ticket\ benefits\ marketplace|unihockey\ ticket\ benefit\ store|unihockey\ ticket\ benefits\ store|unihockey\ ticket\ benefit\ shop|unihockey\ ticket\ benefits\ shop|unihockey\ ticket\ benefit\ catalog|unihockey\ ticket\ benefits\ catalog|unihockey\ ticket\ benefit\ catalogue|unihockey\ ticket\ benefits\ catalogue|unihockey\ ticket\ benefit\ directory|unihockey\ ticket\ benefits\ directory|unihockey\ ticket\ benefit\ guide|unihockey\ ticket\ benefits\ guide|unihockey\ ticket\ benefit\ handbook|unihockey\ ticket\ benefits\ handbook|unihockey\ ticket\ benefit\ every\ other\ month|unihockey\ ticket\ benefits\ every\ other\ month|unihockey\ ticket\ benefit\ every\ other\ year|unihockey\ ticket\ benefits\ every\ other\ year|unihockey\ ticket\ benefit\ every\ other\ week|unihockey\ ticket\ benefits\ every\ other\ week|unihockey\ ticket\ benefit\ twice\ weekly|unihockey\ ticket\ benefits\ twice\ weekly|unihockey\ ticket\ benefit\ twice\ monthly|unihockey\ ticket\ benefits\ twice\ monthly|unihockey\ ticket\ benefit\ twice\ yearly|unihockey\ ticket\ benefits\ twice\ yearly|unihockey\ ticket\ benefit\ once\ weekly|unihockey\ ticket\ benefits\ once\ weekly|unihockey\ ticket\ benefits\.\.\.|"unihockey\ ticket\ benefit"|"unihockey\ ticket\ benefits"|'unihockey\ ticket\ benefit'|'unihockey\ ticket\ benefits'|“unihockey\ ticket\ benefit”|“unihockey\ ticket\ benefits”|‘unihockey\ ticket\ benefit’|‘unihockey\ ticket\ benefits’|\[unihockey\ ticket\ benefit\]|\[unihockey\ ticket\ benefits\]|\{unihockey\ ticket\ benefit\}|\{unihockey\ ticket\ benefits\}|«unihockey\ ticket\ benefit»|«unihockey\ ticket\ benefits»|\(unihockey\ ticket\ benefit|\(unihockey\ ticket\ benefits|\[unihockey\ ticket\ benefit|\[unihockey\ ticket\ benefits|unihockey​\ ticket\ benefit|unihockey​\ ticket\ benefits|unihockey\ ticket\ bene​fit|unihockey\ ticket\ bene​fits|unihockey‌\ ticket\ benefit|unihockey‌\ ticket\ benefits|unihockey\ ticket\ bene‌fit|unihockey\ ticket\ bene‌fits|unihockey‍\ ticket\ benefit|unihockey‍\ ticket\ benefits|unihockey\ ticket\ bene‍fit|unihockey\ ticket\ bene‍fits|unihockey­\ ticket\ benefit|unihockey­\ ticket\ benefits|unihockey\ ticket\ bene­fit|unihockey\ ticket\ bene­fits|unihockey⁠\ ticket\ benefit|unihockey⁠\ ticket\ benefits|unihockey\ ticket\ bene⁠fit|unihockey\ ticket\ bene⁠fits|unihockey﻿\ ticket\ benefit|unihockey﻿\ ticket\ benefits|unihockey\ ticket\ bene﻿fit|unihockey\ ticket\ bene﻿fits|unihockey\ ticket\ benefit\ \&\ perks|unihockey\ ticket\ benefits\ \&\ perks|unihockey\ ticket\ benefit\ \+\ perks|unihockey\ ticket\ benefits\ \+\ perks|unihockey\ ticket\ benefit\ \&\ benefits|unihockey\ ticket\ benefits\ \&\ benefits|unihockey\ ticket\ benefit\ \+\ benefits|unihockey\ ticket\ benefits\ \+\ benefits|unihockey\ ticket\ benefit\ \&\ extras|unihockey\ ticket\ benefits\ \&\ extras|unihockey\ ticket\ benefit\ \+\ extras|unihockey\ ticket\ benefits\ \+\ extras|plus\ unihockey\ ticket\ benefit|plus\ unihockey\ ticket\ benefits|plus\ unihockey\ ticket\ benefit\ program|plus\ unihockey\ ticket\ benefits\ program|also\ unihockey\ ticket\ benefit|also\ unihockey\ ticket\ benefits|also\ unihockey\ ticket\ benefit\ program|also\ unihockey\ ticket\ benefits\ program|our\ unihockey\ ticket\ benefit\ scheme|our\ unihockey\ ticket\ benefits\ scheme|our\ unihockey\ ticket\ benefit\ perk|our\ unihockey\ ticket\ benefits\ perk|your\ unihockey\ ticket\ benefits\ program|your\ unihockey\ ticket\ benefits\ plan|your\ unihockey\ ticket\ benefit\ package|your\ unihockey\ ticket\ benefits\ package|your\ unihockey\ ticket\ benefit\ scheme|your\ unihockey\ ticket\ benefits\ scheme|your\ unihockey\ ticket\ benefit\ perk|your\ unihockey\ ticket\ benefits\ perk|the\ unihockey\ ticket\ benefits\ program|the\ unihockey\ ticket\ benefits\ scheme|the\ unihockey\ ticket\ benefits\ perk|a\ unihockey\ ticket\ benefits\ scheme|a\ unihockey\ ticket\ benefits\ perk|free\ unihockey\ ticket\ benefit\ package|free\ unihockey\ ticket\ benefits\ package|free\ unihockey\ ticket\ benefit\ scheme|free\ unihockey\ ticket\ benefits\ scheme|free\ unihockey\ ticket\ benefit\ perk|free\ unihockey\ ticket\ benefits\ perk|staff\ unihockey\ ticket\ benefits\ program|staff\ unihockey\ ticket\ benefit\ plan|staff\ unihockey\ ticket\ benefits\ plan|staff\ unihockey\ ticket\ benefit\ package|staff\ unihockey\ ticket\ benefits\ package|staff\ unihockey\ ticket\ benefit\ scheme|staff\ unihockey\ ticket\ benefits\ scheme|staff\ unihockey\ ticket\ benefit\ perk|staff\ unihockey\ ticket\ benefits\ perk|employee\ unihockey\ ticket\ benefits\ plan|employee\ unihockey\ ticket\ benefit\ package|employee\ unihockey\ ticket\ benefits\ package|employee\ unihockey\ ticket\ benefit\ scheme|employee\ unihockey\ ticket\ benefits\ scheme|employee\ unihockey\ ticket\ benefit\ perk|employee\ unihockey\ ticket\ benefits\ perk|monthly\ unihockey\ ticket\ benefit\ scheme|monthly\ unihockey\ ticket\ benefits\ scheme|monthly\ unihockey\ ticket\ benefit\ perk|monthly\ unihockey\ ticket\ benefits\ perk|annual\ unihockey\ ticket\ benefits\ program|annual\ unihockey\ ticket\ benefits\ plan|annual\ unihockey\ ticket\ benefits\ package|annual\ unihockey\ ticket\ benefit\ scheme|annual\ unihockey\ ticket\ benefits\ scheme|annual\ unihockey\ ticket\ benefit\ perk|annual\ unihockey\ ticket\ benefits\ perk|generous\ unihockey\ ticket\ benefits\ plan|generous\ unihockey\ ticket\ benefits\ package|generous\ unihockey\ ticket\ benefit\ scheme|generous\ unihockey\ ticket\ benefits\ scheme|generous\ unihockey\ ticket\ benefit\ perk|generous\ unihockey\ ticket\ benefits\ perk|paid\ unihockey\ ticket\ benefit\ program|paid\ unihockey\ ticket\ benefits\ program|paid\ unihockey\ ticket\ benefit\ plan|paid\ unihockey\ ticket\ benefits\ plan|paid\ unihockey\ ticket\ benefit\ package|paid\ unihockey\ ticket\ benefits\ package|paid\ unihockey\ ticket\ benefit\ scheme|paid\ unihockey\ ticket\ benefits\ scheme|paid\ unihockey\ ticket\ benefit\ perk|paid\ unihockey\ ticket\ benefits\ perk|includes\ unihockey\ ticket\ benefit\ program|includes\ unihockey\ ticket\ benefits\ program|includes\ unihockey\ ticket\ benefit\ plan|includes\ unihockey\ ticket\ benefits\ plan|includes\ unihockey\ ticket\ benefit\ package|includes\ unihockey\ ticket\ benefits\ package|includes\ unihockey\ ticket\ benefit\ scheme|includes\ unihockey\ ticket\ benefits\ scheme|includes\ unihockey\ ticket\ benefit\ perk|includes\ unihockey\ ticket\ benefits\ perk|with\ unihockey\ ticket\ benefit\ program|with\ unihockey\ ticket\ benefits\ program|with\ unihockey\ ticket\ benefit\ plan|with\ unihockey\ ticket\ benefits\ plan|with\ unihockey\ ticket\ benefit\ package|with\ unihockey\ ticket\ benefits\ package|with\ unihockey\ ticket\ benefit\ scheme|with\ unihockey\ ticket\ benefits\ scheme|with\ unihockey\ ticket\ benefit\ perk|with\ unihockey\ ticket\ benefits\ perk|unihockey\ ticket\ benefit\ for\ fiances|unihockey\ ticket\ benefits\ for\ fiances|unihockey\ ticket\ benefit\ for\ fiancees|unihockey\ ticket\ benefits\ for\ fiancees|unihockey\ ticket\ benefit\ for\ roommates|unihockey\ ticket\ benefits\ for\ roommates|unihockey\ ticket\ benefit\ for\ housemates|unihockey\ ticket\ benefits\ for\ housemates|unihockey\ ticket\ benefit\ for\ neighbors|unihockey\ ticket\ benefits\ for\ neighbors|unihockey\ ticket\ benefit\ for\ neighbours|unihockey\ ticket\ benefits\ for\ neighbours|unihockey\ ticket\ benefit\ for\ guests|unihockey\ ticket\ benefits\ for\ guests|unihockey\ ticket\ benefit\ for\ visitors|unihockey\ ticket\ benefits\ for\ visitors|unihockey\ ticket\ benefit\ lounge|unihockey\ ticket\ benefits\ lounge|unihockey\ ticket\ benefit\ room|unihockey\ ticket\ benefits\ room|unihockey\ ticket\ benefit\ space|unihockey\ ticket\ benefits\ space|unihockey\ ticket\ benefit\ area|unihockey\ ticket\ benefits\ area|unihockey\ ticket\ benefit\ zone|unihockey\ ticket\ benefits\ zone|unihockey\ ticket\ benefit\ corner|unihockey\ ticket\ benefits\ corner|unihockey\ ticket\ benefit\ hub|unihockey\ ticket\ benefits\ hub|unihockey\ ticket\ benefit\ club|unihockey\ ticket\ benefits\ club|unihockey\ ticket\ benefit\ \$4000|unihockey\ ticket\ benefits\ \$4000|unihockey\ ticket\ benefit\ worth\ \$4000|unihockey\ ticket\ benefits\ worth\ \$4000|unihockey\ ticket\ benefit\ up\ to\ \$4000|unihockey\ ticket\ benefits\ up\ to\ \$4000|unihockey\ ticket\ benefit\ \$725|unihockey\ ticket\ benefits\ \$725|unihockey\ ticket\ benefit\ \$775|unihockey\ ticket\ benefits\ \$775|unihockey\ ticket\ benefit\ every\ fortnight|unihockey\ ticket\ benefits\ every\ fortnight|unihockey\ ticket\ benefit\ fortnightly|unihockey\ ticket\ benefits\ fortnightly|unihockey\ ticket\ benefit\ biweekly|unihockey\ ticket\ benefits\ biweekly|unihockey\ ticket\ benefit\ every\ two\ weeks|unihockey\ ticket\ benefits\ every\ two\ weeks|unihockey\ ticket\ benefit\ every\ two\ months|unihockey\ ticket\ benefits\ every\ two\ months|unihockey\ ticket\ benefit\~|unihockey\ ticket\ benefits\~|unihockey\ ticket\ benefit\*|unihockey\ ticket\ benefits\*|unihockey\ ticket\ benefit\ for\ landlords|unihockey\ ticket\ benefits\ for\ landlords|unihockey\ ticket\ benefit\ for\ landladies|unihockey\ ticket\ benefits\ for\ landladies|unihockey\ ticket\ benefit\ for\ tenants|unihockey\ ticket\ benefits\ for\ tenants|unihockey\ ticket\ benefit\ for\ renters|unihockey\ ticket\ benefits\ for\ renters|unihockey\ ticket\ benefit\ for\ homeowners|unihockey\ ticket\ benefits\ for\ homeowners|unihockey\ ticket\ benefit\ for\ residents|unihockey\ ticket\ benefits\ for\ residents|unihockey\ ticket\ benefit\ for\ occupants|unihockey\ ticket\ benefits\ for\ occupants|unihockey\ ticket\ benefit\ for\ dwellers|unihockey\ ticket\ benefits\ for\ dwellers|unihockey\ ticket\ benefit\ for\ lodgers|unihockey\ ticket\ benefits\ for\ lodgers|unihockey\ ticket\ benefit\ for\ boarders|unihockey\ ticket\ benefits\ for\ boarders|unihockey\ ticket\ benefit\ arena|unihockey\ ticket\ benefits\ arena|unihockey\ ticket\ benefit\ stadium|unihockey\ ticket\ benefits\ stadium|unihockey\ ticket\ benefit\ venue|unihockey\ ticket\ benefits\ venue|unihockey\ ticket\ benefit\ campus|unihockey\ ticket\ benefits\ campus|unihockey\ ticket\ benefit\ facility|unihockey\ ticket\ benefits\ facility|unihockey\ ticket\ benefit\ complex|unihockey\ ticket\ benefits\ complex|unihockey\ ticket\ benefit\ pavilion|unihockey\ ticket\ benefits\ pavilion|unihockey\ ticket\ benefit\ terrace|unihockey\ ticket\ benefits\ terrace|unihockey\ ticket\ benefit\ balcony|unihockey\ ticket\ benefits\ balcony|unihockey\ ticket\ benefit\ deck|unihockey\ ticket\ benefits\ deck|unihockey\ ticket\ benefit\ patio|unihockey\ ticket\ benefits\ patio|unihockey\ ticket\ benefit\ \$4500|unihockey\ ticket\ benefits\ \$4500|unihockey\ ticket\ benefit\ worth\ \$4500|unihockey\ ticket\ benefits\ worth\ \$4500|unihockey\ ticket\ benefit\ up\ to\ \$4500|unihockey\ ticket\ benefits\ up\ to\ \$4500|unihockey\ ticket\ benefit\ \$825|unihockey\ ticket\ benefits\ \$825|unihockey\ ticket\ benefit\ \$875|unihockey\ ticket\ benefits\ \$875|unihockey\ ticket\ benefit\ each\ quarter|unihockey\ ticket\ benefits\ each\ quarter|unihockey\ ticket\ benefit\ per\ quarter|unihockey\ ticket\ benefits\ per\ quarter|unihockey\ ticket\ benefit\ every\ semester|unihockey\ ticket\ benefits\ every\ semester|unihockey\ ticket\ benefit\ each\ semester|unihockey\ ticket\ benefits\ each\ semester|unihockey\ ticket\ benefit\ per\ semester|unihockey\ ticket\ benefits\ per\ semester|unihockey\ ticket\ benefit\ every\ trimester|unihockey\ ticket\ benefits\ every\ trimester|unihockey\ ticket\ benefit\^|unihockey\ ticket\ benefits\^|unihockey\ ticket\ benefit\#|unihockey\ ticket\ benefits\#|unihockey\ ticket\ benefit@|unihockey\ ticket\ benefits@|•unihockey\ ticket\ benefit|•unihockey\ ticket\ benefits|\*\ unihockey\ ticket\ benefit|\*\ unihockey\ ticket\ benefits|>\ unihockey\ ticket\ benefit|>\ unihockey\ ticket\ benefits|—\ unihockey\ ticket\ benefit|—\ unihockey\ ticket\ benefits|–\ unihockey\ ticket\ benefit|–\ unihockey\ ticket\ benefits|enjoy\ unihockey\ ticket\ benefit|enjoy\ unihockey\ ticket\ benefits|enjoy\ unihockey\ ticket\ benefit\ program|enjoy\ unihockey\ ticket\ benefits\ program|get\ unihockey\ ticket\ benefit|get\ unihockey\ ticket\ benefits|get\ unihockey\ ticket\ benefit\ program|get\ unihockey\ ticket\ benefits\ program|receive\ unihockey\ ticket\ benefit|receive\ unihockey\ ticket\ benefits|receive\ unihockey\ ticket\ benefit\ program|receive\ unihockey\ ticket\ benefits\ program|offering\ unihockey\ ticket\ benefit|offering\ unihockey\ ticket\ benefits|offering\ unihockey\ ticket\ benefit\ program|offering\ unihockey\ ticket\ benefits\ program|providing\ unihockey\ ticket\ benefit|providing\ unihockey\ ticket\ benefits|providing\ unihockey\ ticket\ benefit\ program|providing\ unihockey\ ticket\ benefits\ program|featuring\ unihockey\ ticket\ benefit|featuring\ unihockey\ ticket\ benefits|featuring\ unihockey\ ticket\ benefit\ program|featuring\ unihockey\ ticket\ benefits\ program|unihockey\ ticket\ benefit\ \&\ rewards|unihockey\ ticket\ benefits\ \&\ rewards|unihockey\ ticket\ benefit\ \+\ rewards|unihockey\ ticket\ benefits\ \+\ rewards|unihockey\ ticket\ benefit\ \&\ savings|unihockey\ ticket\ benefits\ \&\ savings|unihockey\ ticket\ benefit\ \+\ savings|unihockey\ ticket\ benefits\ \+\ savings|unihockey\ ticket\ benefit\ \&\ discounts|unihockey\ ticket\ benefits\ \&\ discounts|unihockey\ ticket\ benefit\ \+\ discounts|unihockey\ ticket\ benefits\ \+\ discounts|‹unihockey\ ticket\ benefit›|‹unihockey\ ticket\ benefits›|„unihockey\ ticket\ benefit“|„unihockey\ ticket\ benefits“|〈unihockey\ ticket\ benefit〉|〈unihockey\ ticket\ benefits〉|​unihockey\ ticket\ benefit|​unihockey\ ticket\ benefits|unihockey\ ticket\ benefit​|unihockey\ ticket\ benefits​|⁠unihockey\ ticket\ benefit|⁠unihockey\ ticket\ benefits|unihockey\ ticket\ benefit⁠|unihockey\ ticket\ benefits⁠|﻿unihockey\ ticket\ benefit|﻿unihockey\ ticket\ benefits|unihockey\ ticket\ benefit﻿|unihockey\ ticket\ benefits﻿|great\ unihockey\ ticket\ benefit|great\ unihockey\ ticket\ benefits|great\ unihockey\ ticket\ benefit\ program|discounted\ unihockey\ ticket\ benefit|discounted\ unihockey\ ticket\ benefits|discounted\ unihockey\ ticket\ benefit\ program|employer\-paid\ unihockey\ ticket\ benefit|employer\-paid\ unihockey\ ticket\ benefits|employer\-paid\ unihockey\ ticket\ benefit\ program|company\-paid\ unihockey\ ticket\ benefit|company\-paid\ unihockey\ ticket\ benefits|company\-paid\ unihockey\ ticket\ benefit\ program|exclusive\ unihockey\ ticket\ benefit|exclusive\ unihockey\ ticket\ benefits|exclusive\ unihockey\ ticket\ benefit\ program|premium\ unihockey\ ticket\ benefit|premium\ unihockey\ ticket\ benefits|premium\ unihockey\ ticket\ benefit\ program|unihockey\ ticket\ benefit\ after\ probation|unihockey\ ticket\ benefits\ after\ probation|unihockey\ ticket\ benefit\ for\ part\-time\ employees|unihockey\ ticket\ benefits\ for\ part\-time\ employees|unihockey\ ticket\ benefit\ for\ full\-time\ employees|unihockey\ ticket\ benefits\ for\ full\-time\ employees|unihockey\ ticket\ benefit\?\?|unihockey\ ticket\ benefits\?\?|unihockey\ ticket\ benefits!\?|unihockey\ ticket\ benefit\ for\ customers|unihockey\ ticket\ benefits\ for\ customers|unihockey\ ticket\ benefit\ for\ clients|unihockey\ ticket\ benefits\ for\ clients|unihockey\ ticket\ benefits\ for\ members|unihockey\ ticket\ benefit\ for\ subscribers|unihockey\ ticket\ benefits\ for\ subscribers|unihockey\ ticket\ benefit\ for\ patrons|unihockey\ ticket\ benefits\ for\ patrons|unihockey\ ticket\ benefit\ for\ shoppers|unihockey\ ticket\ benefits\ for\ shoppers|unihockey\ ticket\ benefit\ for\ buyers|unihockey\ ticket\ benefits\ for\ buyers|unihockey\ ticket\ benefit\ for\ users|unihockey\ ticket\ benefits\ for\ users|unihockey\ ticket\ benefit\ studio|unihockey\ ticket\ benefits\ studio|unihockey\ ticket\ benefit\ gymnasium|unihockey\ ticket\ benefits\ gymnasium|unihockey\ ticket\ benefit\ courtyard|unihockey\ ticket\ benefits\ courtyard|unihockey\ ticket\ benefit\ garden|unihockey\ ticket\ benefits\ garden|unihockey\ ticket\ benefit\ rooftop|unihockey\ ticket\ benefits\ rooftop|unihockey\ ticket\ benefit\ clubhouse|unihockey\ ticket\ benefits\ clubhouse|unihockey\ ticket\ benefit\ lodge|unihockey\ ticket\ benefits\ lodge|unihockey\ ticket\ benefit\ resort|unihockey\ ticket\ benefits\ resort|unihockey\ ticket\ benefit\ \$5000|unihockey\ ticket\ benefits\ \$5000|unihockey\ ticket\ benefit\ worth\ \$5000|unihockey\ ticket\ benefits\ worth\ \$5000|unihockey\ ticket\ benefit\ up\ to\ \$5000|unihockey\ ticket\ benefits\ up\ to\ \$5000|unihockey\ ticket\ benefit\ \$925|unihockey\ ticket\ benefits\ \$925|unihockey\ ticket\ benefit\ \$975|unihockey\ ticket\ benefits\ \$975|unihockey\ ticket\ benefit\ per\ annum|unihockey\ ticket\ benefits\ per\ annum|unihockey\ ticket\ benefit\ each\ trimester|unihockey\ ticket\ benefits\ each\ trimester|unihockey\ ticket\ benefit\ per\ trimester|unihockey\ ticket\ benefits\ per\ trimester|unihockey\ ticket\ benefit\ every\ academic\ year|unihockey\ ticket\ benefits\ every\ academic\ year|unihockey\ ticket\ benefit\ each\ academic\ year|unihockey\ ticket\ benefits\ each\ academic\ year|claim\ unihockey\ ticket\ benefit|claim\ unihockey\ ticket\ benefits|redeem\ unihockey\ ticket\ benefit|redeem\ unihockey\ ticket\ benefits|unlock\ unihockey\ ticket\ benefit|unlock\ unihockey\ ticket\ benefits|access\ unihockey\ ticket\ benefit|access\ unihockey\ ticket\ benefits|explore\ unihockey\ ticket\ benefit|explore\ unihockey\ ticket\ benefits|discover\ unihockey\ ticket\ benefit|discover\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ \&\ bonuses|unihockey\ ticket\ benefits\ \&\ bonuses|unihockey\ ticket\ benefit\ \+\ bonuses|unihockey\ ticket\ benefits\ \+\ bonuses|unihockey\ ticket\ benefit\ \&\ offers|unihockey\ ticket\ benefits\ \&\ offers|unihockey\ ticket\ benefit\ \+\ offers|unihockey\ ticket\ benefits\ \+\ offers|unihockey\ ticket\ benefit\ \&\ deals|unihockey\ ticket\ benefits\ \&\ deals|unihockey\ ticket\ benefit\ \+\ deals|unihockey\ ticket\ benefits\ \+\ deals|《unihockey\ ticket\ benefit》|《unihockey\ ticket\ benefits》|「unihockey\ ticket\ benefit」|「unihockey\ ticket\ benefits」|【unihockey\ ticket\ benefit】|【unihockey\ ticket\ benefits】|unihockey\ ticket\ benefit%|unihockey\ ticket\ benefits%|amazing\ unihockey\ ticket\ benefit|amazing\ unihockey\ ticket\ benefits|amazing\ unihockey\ ticket\ benefit\ program|wonderful\ unihockey\ ticket\ benefit|wonderful\ unihockey\ ticket\ benefits|wonderful\ unihockey\ ticket\ benefit\ program|outstanding\ unihockey\ ticket\ benefit|outstanding\ unihockey\ ticket\ benefits|outstanding\ unihockey\ ticket\ benefit\ program|exceptional\ unihockey\ ticket\ benefit|exceptional\ unihockey\ ticket\ benefits|exceptional\ unihockey\ ticket\ benefit\ program|special\ unihockey\ ticket\ benefit|special\ unihockey\ ticket\ benefits|special\ unihockey\ ticket\ benefit\ program|unique\ unihockey\ ticket\ benefit|unique\ unihockey\ ticket\ benefits|unique\ unihockey\ ticket\ benefit\ program|\$200\ unihockey\ ticket\ benefit|\$200\ unihockey\ ticket\ benefits|\$500\ unihockey\ ticket\ benefit|\$500\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ up\ to\ \$500|unihockey\ ticket\ benefits\ up\ to\ \$500|unihockey\ ticket\ benefit\ on\ fridays|unihockey\ ticket\ benefits\ on\ fridays|unihockey\ ticket\ benefit\ on\ weekends|unihockey\ ticket\ benefits\ on\ weekends|unihockey\ ticket\ benefit\ every\ friday|unihockey\ ticket\ benefit\ each\ friday|unihockey\ ticket\ benefit\ for\ athletes|unihockey\ ticket\ benefits\ for\ athletes|unihockey\ ticket\ benefit\ for\ players|unihockey\ ticket\ benefits\ for\ players|unihockey\ ticket\ benefit\ for\ coaches|unihockey\ ticket\ benefits\ for\ coaches|unihockey\ ticket\ benefit\ for\ referees|unihockey\ ticket\ benefits\ for\ referees|unihockey\ ticket\ benefit\ for\ spectators|unihockey\ ticket\ benefits\ for\ spectators|unihockey\ ticket\ benefit\ for\ fans|unihockey\ ticket\ benefits\ for\ fans|unihockey\ ticket\ benefit\ for\ supporters|unihockey\ ticket\ benefits\ for\ supporters|unihockey\ ticket\ benefit\ field|unihockey\ ticket\ benefits\ field|unihockey\ ticket\ benefit\ court|unihockey\ ticket\ benefits\ court|unihockey\ ticket\ benefit\ pitch|unihockey\ ticket\ benefits\ pitch|unihockey\ ticket\ benefit\ rink|unihockey\ ticket\ benefits\ rink|unihockey\ ticket\ benefit\ pool|unihockey\ ticket\ benefits\ pool|unihockey\ ticket\ benefit\ track|unihockey\ ticket\ benefits\ track|unihockey\ ticket\ benefit\ trail|unihockey\ ticket\ benefits\ trail|unihockey\ ticket\ benefit\ beach|unihockey\ ticket\ benefits\ beach|unihockey\ ticket\ benefit\ \$5500|unihockey\ ticket\ benefits\ \$5500|unihockey\ ticket\ benefit\ worth\ \$5500|unihockey\ ticket\ benefits\ worth\ \$5500|unihockey\ ticket\ benefit\ up\ to\ \$5500|unihockey\ ticket\ benefits\ up\ to\ \$5500|unihockey\ ticket\ benefit\ \$1025|unihockey\ ticket\ benefits\ \$1025|unihockey\ ticket\ benefit\ \$1075|unihockey\ ticket\ benefits\ \$1075|unihockey\ ticket\ benefit\ each\ season|unihockey\ ticket\ benefits\ each\ season|unihockey\ ticket\ benefit\ per\ season|unihockey\ ticket\ benefits\ per\ season|unihockey\ ticket\ benefit\ every\ term|unihockey\ ticket\ benefits\ every\ term|unihockey\ ticket\ benefit\ each\ term|unihockey\ ticket\ benefits\ each\ term|unihockey\ ticket\ benefit\ per\ term|unihockey\ ticket\ benefits\ per\ term|join\ unihockey\ ticket\ benefit|join\ unihockey\ ticket\ benefits|try\ unihockey\ ticket\ benefit|try\ unihockey\ ticket\ benefits|book\ unihockey\ ticket\ benefit|book\ unihockey\ ticket\ benefits|reserve\ unihockey\ ticket\ benefit|reserve\ unihockey\ ticket\ benefits|schedule\ unihockey\ ticket\ benefit|schedule\ unihockey\ ticket\ benefits|attend\ unihockey\ ticket\ benefit|attend\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ \&\ prizes|unihockey\ ticket\ benefits\ \&\ prizes|unihockey\ ticket\ benefit\ \+\ prizes|unihockey\ ticket\ benefits\ \+\ prizes|unihockey\ ticket\ benefit\ \&\ gifts|unihockey\ ticket\ benefits\ \&\ gifts|unihockey\ ticket\ benefit\ \+\ gifts|unihockey\ ticket\ benefits\ \+\ gifts|unihockey\ ticket\ benefit\ \&\ treats|unihockey\ ticket\ benefits\ \&\ treats|unihockey\ ticket\ benefit\ \+\ treats|unihockey\ ticket\ benefits\ \+\ treats|〔unihockey\ ticket\ benefit〕|〔unihockey\ ticket\ benefits〕|『unihockey\ ticket\ benefit』|『unihockey\ ticket\ benefits』|unihockey\ ticket\ benefit_|unihockey\ ticket\ benefits_|unihockey\ ticket\ benefit>|unihockey\ ticket\ benefits>|our\ weekly\ unihockey\ ticket\ benefit|our\ weekly\ unihockey\ ticket\ benefits|our\ monthly\ unihockey\ ticket\ benefit|our\ monthly\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefits\ of\ \$75|weekly\ unihockey\ ticket\ benefits\ package|unihockey\ ticket\ benefit\ for\ casual\ staff|unihockey\ ticket\ benefits\ for\ casual\ staff|unihockey\ ticket\ benefit\ for\ agency\ staff|unihockey\ ticket\ benefits\ for\ agency\ staff|unihockey\ ticket\ benefit\ for\ associates|unihockey\ ticket\ benefits\ for\ associates|unihockey\ ticket\ benefit\ for\ consultants|unihockey\ ticket\ benefits\ for\ consultants|unihockey\ ticket\ benefit\ for\ bar\ staff|unihockey\ ticket\ benefits\ for\ bar\ staff|unihockey\ ticket\ benefit\ for\ leadership|unihockey\ ticket\ benefits\ for\ leadership|unihockey\ ticket\ benefit\ for\ supervisors|unihockey\ ticket\ benefits\ for\ supervisors|unihockey\ ticket\ benefit\ of\ 200\ dollars|unihockey\ ticket\ benefits\ of\ 200\ dollars|unihockey\ ticket\ benefit\ for\ employees\ only|unihockey\ ticket\ benefits\ for\ employees\ only|unihockey\ ticket\ benefit\ up\ to\ \$50|unihockey\ ticket\ benefits\ up\ to\ \$50|unihockey\ ticket\ benefit\ \$50|unihockey\ ticket\ benefits\ \$50|unihockey\ ticket\ benefit\ \-\ free|unihockey\ ticket\ benefits\ \-\ free|unihockey\ ticket\ benefit\ starting\ now|unihockey\ ticket\ benefits\ starting\ now|unlimited\ unihockey\ ticket\ benefit|unlimited\ unihockey\ ticket\ benefits|unlimited\ unihockey\ ticket\ benefit\ program|full\ unihockey\ ticket\ benefit|full\ unihockey\ ticket\ benefits|full\ unihockey\ ticket\ benefit\ program|comprehensive\ unihockey\ ticket\ benefit|comprehensive\ unihockey\ ticket\ benefits|comprehensive\ unihockey\ ticket\ benefit\ program|onsite\ unihockey\ ticket\ benefit|onsite\ unihockey\ ticket\ benefits|onsite\ unihockey\ ticket\ benefit\ program|on\-site\ unihockey\ ticket\ benefit|on\-site\ unihockey\ ticket\ benefits|on\-site\ unihockey\ ticket\ benefit\ program|unihockey\ ticket\ benefit\ programme|unihockey\ ticket\ benefits\ programme|unihockey\ ticket\ benefit\ programmes|unihockey\ ticket\ benefit\ \(annual\)|unihockey\ ticket\ benefits\ \(annual\)|unihockey\ ticket\ benefit\ covered|unihockey\ ticket\ benefits\ covered|unihockey\ ticket\ benefit\ upon\ joining|unihockey\ ticket\ benefits\ upon\ joining|unihockey\ ticket\ benefit\ on\ joining|unihockey\ ticket\ benefit\ when\ you\ join|unihockey\ ticket\ benefit\ program:|unihockey\ ticket\ benefit\ program\?|unihockey\ ticket\ benefits\ program:|\*\*unihockey\ ticket\ benefit\ program\*\*|\*unihockey\ ticket\ benefit\ program\*|unihockey\ ticket\ benefit\ deals|unihockey\ ticket\ benefit\ offers|unihockey\ ticket\ benefits\ deals|unihockey\ ticket\ benefits\ offers|unihockey\ ticket\ benefit\ included\?|unihockey\ ticket\ benefits\ included\?|unihockey\ ticket\ benefit\ guaranteed|unihockey\ ticket\ benefits\ guaranteed|unihockey\ ticket\ benefit\ on\ us|unihockey\ ticket\ benefits\ on\ us|unihockey\ ticket\ benefit\ too|unihockey\ ticket\ benefits\ too|unihockey\ ticket\ benefit\ in\ pay|unihockey\ ticket\ benefits\ in\ pay|unihockey\ ticket\ benefit\ \(level\ 2\)|unihockey\ ticket\ benefits\ \(level\ 2\)|unihockey\ ticket\ benefit\ level\ 2|unihockey\ ticket\ benefits\ level\ 2|unihockey\ ticket\ benefit\ \(level\ 3\)|unihockey\ ticket\ benefit\ level\ 3|unihockey\ ticket\ benefit\ \(optional\)|unihockey\ ticket\ benefits\ \(optional\)|unihockey\ ticket\ benefit\ \(voluntary\)|unihockey\ ticket\ benefits\ \(voluntary\)|unihockey\ ticket\ benefit\ \(elective\)|unihockey\ ticket\ benefits\ \(elective\)|unihockey\ ticket\ benefit\ \(extra\)|unihockey\ ticket\ benefits\ \(extra\)|unihockey\ ticket\ benefit\ \(bonus\)|unihockey\ ticket\ benefits\ \(bonus\)|unihockey\ ticket\ benefit\ \(additional\)|unihockey\ ticket\ benefits\ \(additional\)|unihockey\ ticket\ benefit\ \(available\)|unihockey\ ticket\ benefits\ \(available\)|unihockey\ ticket\ benefit\ \(offered\)|unihockey\ ticket\ benefits\ \(offered\)|unihockey\ ticket\ benefit\ \(provided\)|unihockey\ ticket\ benefits\ \(provided\)|unihockey\ ticket\ benefit\ \(complimentary\)|unihockey\ ticket\ benefits\ \(complimentary\)|unihockey\ ticket\ benefit\ \(free\ of\ charge\)|unihockey\ ticket\ benefits\ \(free\ of\ charge\)|unihockey\ ticket\ benefit\ \(at\ no\ cost\)|unihockey\ ticket\ benefits\ \(at\ no\ cost\)|unihockey\ ticket\ benefit\ \(where\ applicable\)|unihockey\ ticket\ benefits\ \(where\ applicable\)|unihockey\ ticket\ benefit\ \(subject\ to\ availability\)|unihockey\ ticket\ benefits\ \(subject\ to\ availability\)|unihockey\ ticket\ benefit\ \(terms\ apply\)|unihockey\ ticket\ benefits\ \(terms\ apply\)|unihockey\ ticket\ benefit\ optional|unihockey\ ticket\ benefits\ optional|optional\ unihockey\ ticket\ benefit|optional\ unihockey\ ticket\ benefits|unihockey\ ticket\ optional\ benefit|unihockey\ ticket\ optional\ benefits|unihockey\ ticket\ benefit\ as\ an\ extra|unihockey\ ticket\ benefits\ as\ an\ extra|unihockey\ ticket\ benefit\ as\ a\ bonus|unihockey\ ticket\ benefits\ as\ a\ bonus|unihockey\ ticket\ benefit\ where\ applicable|unihockey\ ticket\ benefits\ where\ applicable|unihockey\ ticket\ benefit\ subject\ to\ availability|unihockey\ ticket\ benefits\ subject\ to\ availability|unihockey\ ticket\ benefit\ terms\ apply|unihockey\ ticket\ benefits\ terms\ apply|unihockey\ ticket\ benefit\ at\ no\ extra\ cost|unihockey\ ticket\ benefits\ at\ no\ extra\ cost|unihockey\ ticket\ benefit\ free\ of\ charge|unihockey\ ticket\ benefits\ free\ of\ charge|unihockey\ ticket\ benefit\ at\ no\ charge|unihockey\ ticket\ benefits\ at\ no\ charge|unihockey\ ticket\ benefit\ as\ part\ of\ compensation|unihockey\ ticket\ benefits\ as\ part\ of\ compensation|unihockey\ ticket\ benefit\ available\ now|unihockey\ ticket\ benefits\ available\ now|unihockey\ ticket\ benefit\ to\ employees|unihockey\ ticket\ benefits\ to\ employees|unihockey\ ticket\ benefit\ offering|unihockey\ ticket\ benefits\ offering|unihockey\ ticket\ benefit\ as\ well|unihockey\ ticket\ benefits\ as\ well|unihockey\ ticket\ benefit\ daily|unihockey\ ticket\ benefits\ daily|unihockey\ ticket\ benefit\ at\ work|unihockey\ ticket\ benefits\ at\ work|unihockey\ ticket\ benefit\ on\ site|unihockey\ ticket\ benefits\ on\ site|unihockey\ ticket\ benefit\ program\ at\ work|unihockey\ ticket\ benefit\ program\ on\ site|unihockey\ ticket\ benefit—included|unihockey\ ticket\ benefits—included|unihockey\ ticket\ benefit\ \&\ program|unihockey\ ticket\ benefits\ \&\ program|unihockey\ ticket\ benefit\ \(no\ cost\)|unihockey\ ticket\ benefits\ \(no\ cost\)|unihockey\ ticket\ benefit\ for\ the\ season|unihockey\ ticket\ benefits\ for\ the\ season|unihockey\ ticket\ benefit\ annual|unihockey\ ticket\ benefits\ annual|eligible\ for\ unihockey\ ticket\ benefit|eligible\ for\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ eligible|unihockey\ ticket\ benefits\ eligible|free\ unihockey\ ticket\ benefit\ \(optional\)|free\ unihockey\ ticket\ benefits\ \(optional\)|unihockey\ ticket\ benefit\ \(perk\)|unihockey\ ticket\ benefits\ \(perk\)|unihockey\ ticket\ benefit\ \(yearly\)|unihockey\ ticket\ benefits\ \(yearly\)|unihockey\ ticket\ benefit\ \(seasonal\)|unihockey\ ticket\ benefits\ \(seasonal\)|unihockey\ ticket\ benefit\ \(unlimited\)|unihockey\ ticket\ benefits\ \(unlimited\)|unihockey\ ticket\ benefit\ \(for\ all\)|unihockey\ ticket\ benefits\ \(for\ all\)|unihockey\ ticket\ benefit\ \(season\)|unihockey\ ticket\ benefits\ \(season\)|unihockey\ ticket\ benefit\ for\ cousin|unihockey\ ticket\ benefits\ for\ cousin|unihockey\ ticket\ benefit\ for\ son|unihockey\ ticket\ benefits\ for\ son|unihockey\ ticket\ benefit\ for\ daughter|unihockey\ ticket\ benefits\ for\ daughter|unihockey\ ticket\ benefit\ for\ brother|unihockey\ ticket\ benefits\ for\ brother|unihockey\ ticket\ benefit\ for\ sister|unihockey\ ticket\ benefits\ for\ sister|unihockey\ ticket\ benefit\ for\ husband|unihockey\ ticket\ benefits\ for\ husband|unihockey\ ticket\ benefit\ for\ wife|unihockey\ ticket\ benefits\ for\ wife|unihockey\ ticket\ benefit\ for\ niece|unihockey\ ticket\ benefits\ for\ niece|unihockey\ ticket\ benefit\ for\ nephew|unihockey\ ticket\ benefits\ for\ nephew|unihockey\ ticket\ benefit\ for\ uncle|unihockey\ ticket\ benefits\ for\ uncle|unihockey\ ticket\ benefit\ for\ aunt|unihockey\ ticket\ benefits\ for\ aunt|unihockey\ ticket\ benefit\ for\ grandchild|unihockey\ ticket\ benefits\ for\ grandchild|unihockey\ ticket\ benefit\ for\ sibling|unihockey\ ticket\ benefits\ for\ sibling|unihockey\ ticket\ benefit\ for\ parent|unihockey\ ticket\ benefits\ for\ parent|unihockey\ ticket\ benefit\ for\ mother|unihockey\ ticket\ benefits\ for\ mother|unihockey\ ticket\ benefit\ for\ father|unihockey\ ticket\ benefits\ for\ father|unihockey\ ticket\ benefit\ for\ child|unihockey\ ticket\ benefits\ for\ child|unihockey\ ticket\ benefit\ for\ spouse|unihockey\ ticket\ benefits\ for\ spouse|unihockey\ ticket\ benefit\ for\ partner|unihockey\ ticket\ benefits\ for\ partner|unihockey\ ticket\ benefit\ for\ dependent|unihockey\ ticket\ benefits\ for\ dependent|unihockey\ ticket\ benefit\ for\ retiree|unihockey\ ticket\ benefits\ for\ retiree|unihockey\ ticket\ benefit\ for\ veteran|unihockey\ ticket\ benefits\ for\ veteran|unihockey\ ticket\ benefit\ for\ senior|unihockey\ ticket\ benefits\ for\ senior|unihockey\ ticket\ benefit\ for\ grandparent|unihockey\ ticket\ benefits\ for\ grandparent|unihockey\ ticket\ benefit\ for\ toddler|unihockey\ ticket\ benefits\ for\ toddler|unihockey\ ticket\ benefit\ for\ infant|unihockey\ ticket\ benefits\ for\ infant|unihockey\ ticket\ benefit\ for\ baby|unihockey\ ticket\ benefits\ for\ baby|unihockey\ ticket\ benefit\ for\ teen|unihockey\ ticket\ benefits\ for\ teen|unihockey\ ticket\ benefit\ for\ teenager|unihockey\ ticket\ benefits\ for\ teenager|unihockey\ ticket\ benefit\ for\ adult|unihockey\ ticket\ benefits\ for\ adult|unihockey\ ticket\ benefit\ for\ woman|unihockey\ ticket\ benefits\ for\ woman|unihockey\ ticket\ benefit\ for\ man|unihockey\ ticket\ benefits\ for\ man|unihockey\ ticket\ benefit\ for\ girl|unihockey\ ticket\ benefits\ for\ girl|unihockey\ ticket\ benefit\ for\ boy|unihockey\ ticket\ benefits\ for\ boy|unihockey\ ticket\ benefit\ for\ your\ family|unihockey\ ticket\ benefits\ for\ your\ family|unihockey\ ticket\ benefit\ for\ family|unihockey\ ticket\ benefits\ for\ family|unihockey\ ticket\ benefit\ for\ your\ friends|unihockey\ ticket\ benefits\ for\ your\ friends|unihockey\ ticket\ benefit\ program\ included|unihockey\ ticket\ benefits\ program\ included|unihockey\ ticket\ benefit\ package\ included|unihockey\ ticket\ benefits\ package\ included|unihockey\ ticket\ benefit\ plan\ included|unihockey\ ticket\ benefits\ plan\ included|unihockey\ ticket\ benefit\ for\ coworkers|unihockey\ ticket\ benefits\ for\ coworkers|unihockey\ ticket\ benefit\ for\ co\-workers|unihockey\ ticket\ benefits\ for\ co\-workers|unihockey\ ticket\ benefit\ for\ coworker|unihockey\ ticket\ benefits\ for\ coworker|unihockey\ ticket\ benefit\ tomorrow|unihockey\ ticket\ benefits\ tomorrow|unihockey\ ticket\ benefit\ forever|unihockey\ ticket\ benefits\ forever|unihockey\ ticket\ benefit\ plus|unihockey\ ticket\ benefits\ plus|unihockey\ ticket\ benefit\ tonight|unihockey\ ticket\ benefits\ tonight|unihockey\ ticket\ benefit\ always|unihockey\ ticket\ benefits\ always|unihockey\ ticket\ benefit\ gym|unihockey\ ticket\ benefits\ gym|unihockey\ ticket\ benefit\ \(gym\)|unihockey\ ticket\ benefits\ \(gym\)|unihockey\ ticket\ benefit\ for\ friend|unihockey\ ticket\ benefits\ for\ friend|unihockey\ ticket\ benefit\ for\ friends|unihockey\ ticket\ benefits\ for\ friends|unihockey\ ticket\ benefit\ for\ grandma|unihockey\ ticket\ benefits\ for\ grandma|unihockey\ ticket\ benefit\ for\ grandpa|unihockey\ ticket\ benefits\ for\ grandpa|unihockey\ ticket\ benefit\ for\ roommate|unihockey\ ticket\ benefits\ for\ roommate|unihockey\ ticket\ benefit\ for\ boyfriend|unihockey\ ticket\ benefits\ for\ boyfriend|unihockey\ ticket\ benefit\ for\ girlfriend|unihockey\ ticket\ benefits\ for\ girlfriend|unihockey\ ticket\ benefit\ of\ \$650|unihockey\ ticket\ benefits\ of\ \$650|unihockey\ ticket\ benefit\ worth\ \$650|unihockey\ ticket\ benefits\ worth\ \$650|unihockey\ ticket\ benefit\ up\ to\ \$650|unihockey\ ticket\ benefits\ up\ to\ \$650|unihockey\ ticket\ benefit\ \$650|unihockey\ ticket\ benefits\ \$650|unihockey\ ticket\ benefit\ of\ \$750|unihockey\ ticket\ benefits\ of\ \$750|unihockey\ ticket\ benefit\ worth\ \$750|unihockey\ ticket\ benefits\ worth\ \$750|unihockey\ ticket\ benefit\ up\ to\ \$750|unihockey\ ticket\ benefits\ up\ to\ \$750|unihockey\ ticket\ benefit\ \$750|unihockey\ ticket\ benefits\ \$750|unihockey\ ticket\ benefit\ of\ \$850|unihockey\ ticket\ benefits\ of\ \$850|unihockey\ ticket\ benefit\ worth\ \$850|unihockey\ ticket\ benefits\ worth\ \$850|unihockey\ ticket\ benefit\ up\ to\ \$850|unihockey\ ticket\ benefits\ up\ to\ \$850|unihockey\ ticket\ benefit\ \$850|unihockey\ ticket\ benefits\ \$850|unihockey\ ticket\ benefit\ \(pool\)|unihockey\ ticket\ benefits\ \(pool\)|unihockey\ ticket\ benefit\ \(court\)|unihockey\ ticket\ benefits\ \(court\)|unihockey\ ticket\ benefit\ \(field\)|unihockey\ ticket\ benefits\ \(field\)|unihockey\ ticket\ benefit\ \(track\)|unihockey\ ticket\ benefits\ \(track\)|unihockey\ ticket\ benefit\ \(rink\)|unihockey\ ticket\ benefits\ \(rink\)|unihockey\ ticket\ benefit\ \(studio\)|unihockey\ ticket\ benefits\ \(studio\)|unihockey\ ticket\ benefit"|unihockey\ ticket\ benefits"|unihockey\ ticket\ benefit'|unihockey\ ticket\ benefits'|unihockey\ ticket\ benefit\]|unihockey\ ticket\ benefits\]|unihockey\ ticket\ benefit\}|unihockey\ ticket\ benefits\}|unihockey\ ticket\ benefit”|unihockey\ ticket\ benefits”|unihockey\ ticket\ benefit’|unihockey\ ticket\ benefits’|unihockey\ ticket\ benefit»|unihockey\ ticket\ benefits»|employer\ unihockey\ ticket\ benefit|employer\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ paid|unihockey\ ticket\ benefits\ paid|unihockey\ ticket\ benefit\ quarterly|unihockey\ ticket\ benefits\ quarterly|unihockey\ ticket\ benefit\ 2x\ a\ month|unihockey\ ticket\ benefits\ 2x\ a\ month|unihockey\ ticket\ benefit\ 2x\ per\ month|unihockey\ ticket\ benefits\ 2x\ per\ month|unihockey\ ticket\ benefit\ 2x\ monthly|unihockey\ ticket\ benefits\ 2x\ monthly|\-\ unihockey\ ticket\ benefit|\-\ unihockey\ ticket\ benefits|•\ unihockey\ ticket\ benefit|•\ unihockey\ ticket\ benefits|·\ unihockey\ ticket\ benefit|·\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ —|unihockey\ ticket\ benefits\ —|unihockey\ ticket\ benefit\ •|unihockey\ ticket\ benefits\ •|unihockey\ ticket\ benefit\ \(sauna\)|unihockey\ ticket\ benefits\ \(sauna\)|unihockey\ ticket\ benefit\ \(spa\)|unihockey\ ticket\ benefits\ \(spa\)|unihockey\ ticket\ benefit\ sauna|unihockey\ ticket\ benefits\ sauna|unihockey\ ticket\ benefit\ spa|unihockey\ ticket\ benefits\ spa|unihockey\ ticket\ benefit\ for\ pets|unihockey\ ticket\ benefits\ for\ pets|unihockey\ ticket\ benefit\ for\ pet|unihockey\ ticket\ benefits\ for\ pet|unihockey\ ticket\ benefit\ plus\ perks|unihockey\ ticket\ benefits\ plus\ perks|unihockey\ ticket\ benefit\ plus\ benefits|unihockey\ ticket\ benefits\ plus\ benefits|unihockey\ ticket\ benefit\ plus\ extras|unihockey\ ticket\ benefits\ plus\ extras|unihockey\ ticket\ benefit\ plus\ rewards|unihockey\ ticket\ benefits\ plus\ rewards|unihockey\ ticket\ benefit\ plus\ bonuses|unihockey\ ticket\ benefits\ plus\ bonuses|unihockey\ ticket\ benefit\ of\ \$450|unihockey\ ticket\ benefits\ of\ \$450|unihockey\ ticket\ benefit\ worth\ \$450|unihockey\ ticket\ benefits\ worth\ \$450|unihockey\ ticket\ benefit\ up\ to\ \$450|unihockey\ ticket\ benefits\ up\ to\ \$450|unihockey\ ticket\ benefit\ \$450|unihockey\ ticket\ benefits\ \$450|unihockey\ ticket\ benefit\ of\ \$550|unihockey\ ticket\ benefits\ of\ \$550|unihockey\ ticket\ benefit\ worth\ \$550|unihockey\ ticket\ benefits\ worth\ \$550|unihockey\ ticket\ benefit\ up\ to\ \$550|unihockey\ ticket\ benefits\ up\ to\ \$550|unihockey\ ticket\ benefit\ \$550|unihockey\ ticket\ benefits\ \$550|unihockey\ ticket\ benefit\ of\ \$350|unihockey\ ticket\ benefits\ of\ \$350|unihockey\ ticket\ benefit\ worth\ \$350|unihockey\ ticket\ benefits\ worth\ \$350|unihockey\ ticket\ benefit\ up\ to\ \$350|unihockey\ ticket\ benefits\ up\ to\ \$350|unihockey\ ticket\ benefit\ \$350|unihockey\ ticket\ benefits\ \$350|\$350\ unihockey\ ticket\ benefit|\$350\ unihockey\ ticket\ benefits|up\ to\ \$350\ unihockey\ ticket\ benefit|up\ to\ \$350\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ of\ \$1050|unihockey\ ticket\ benefits\ of\ \$1050|unihockey\ ticket\ benefit\ worth\ \$1050|unihockey\ ticket\ benefits\ worth\ \$1050|unihockey\ ticket\ benefit\ up\ to\ \$1050|unihockey\ ticket\ benefits\ up\ to\ \$1050|unihockey\ ticket\ benefit\ \$1050|unihockey\ ticket\ benefits\ \$1050|\$1050\ unihockey\ ticket\ benefit|\$1050\ unihockey\ ticket\ benefits|up\ to\ \$1050\ unihockey\ ticket\ benefit|up\ to\ \$1050\ unihockey\ ticket\ benefits|unihockey\ ticket\ benefit\ for\ dogs|unihockey\ ticket\ benefits\ for\ dogs|unihockey\ ticket\ benefit\ for\ cats|unihockey\ ticket\ benefits\ for\ cats|unihockey\ ticket\ benefit\ for\ pet\ owners|unihockey\ ticket\ benefits\ for\ pet\ owners|unihockey\ ticket\ benefit\ \(dogs\)|unihockey\ ticket\ benefits\ \(dogs\)|unihockey\ ticket\ benefit\ \(cats\)|unihockey\ ticket\ benefits\ \(cats\)|unihockey\ ticket\ benefit\ 3x\ a\ month|unihockey\ ticket\ benefits\ 3x\ a\ month|unihockey\ ticket\ benefit\ 3x\ per\ month|unihockey\ ticket\ benefits\ 3x\ per\ month|unihockey\ ticket\ benefit\ 3x\ monthly|unihockey\ ticket\ benefits\ 3x\ monthly|unihockey\ ticket\ benefit\ twice\ per\ month|unihockey\ ticket\ benefits\ twice\ per\ month|unihockey\ ticket\ benefit\ once\ per\ month|unihockey\ ticket\ benefits\ once\ per\ month|unihockey\ ticket\ benefit\ for\ teams|unihockey\ ticket\ benefits\ for\ teams|unihockey\ ticket\ benefit\ for\ the\ teams|unihockey\ ticket\ benefits\ for\ the\ teams|unihockey\ ticket\ benefit\ payment|unihockey\ ticket\ benefits\ payment|unihockey\ ticket\ benefit\ payments|unihockey\ ticket\ benefits\ payments|unihockey\ ticket\ benefit\ contribution|unihockey\ ticket\ benefits\ contribution|unihockey\ ticket\ benefit\ contributions|unihockey\ ticket\ benefits\ contributions|unihockey\ ticket\ benefit\ program\ \$400|unihockey\ ticket\ benefits\ program\ \$400|unihockey\ ticket\ benefit\ package\ \$400|unihockey\ ticket\ benefits\ package\ \$400|unihockey\ ticket\ benefit\ plan\ \$400|unihockey\ ticket\ benefits\ plan\ \$400|unihockey\ ticket\ benefit\ program\ worth\ \$400|unihockey\ ticket\ benefits\ program\ worth\ \$400|unihockey\ ticket\ benefit\ package\ worth\ \$400|unihockey\ ticket\ benefits\ package\ worth\ \$400|free\ unihockey\ ticket\ benefit\ \$400|free\ unihockey\ ticket\ benefits\ \$400|unihockey\ ticket\ benefit\ for\ staff\?|unihockey\ ticket\ benefits\ for\ staff\?|unihockey\ ticket\ benefit\ for\ employees\?|unihockey\ ticket\ benefits\ for\ employees\?|unihockey\ ticket\ benefit\ for\ staff:|unihockey\ ticket\ benefits\ for\ staff:|unihockey\ ticket\ benefit\ for\ employees:|unihockey\ ticket\ benefits\ for\ employees:|unihockey\ ticket\ benefit\ for\ team\?|unihockey\ ticket\ benefits\ for\ team\?|unihockey\ ticket\ benefit\ for\ teams\?|unihockey\ ticket\ benefits\ for\ teams\?|unihockey\ ticket\ benefits\ for\ directors|unihockey\ ticket\ benefits\ on\ joining|the\ unihockey\ ticket\ benefits\ for\ employees|unihockey\ ticket\ benefits\ package\ provided|unihockey\ ticket\ benefits\ for\ gig\ workers|unihockey\ ticket\ benefits\ worth\ \$200|unihockey\ ticket\ benefits\ program\ on\ site|unihockey\ ticket\ benefit\ \$250|unihockey\ ticket\ benefit\ for\ ferrets|unihockey\ ticket\ benefits\ for\ ferrets|unihockey\ ticket\ benefit\ administration|unihockey\ ticket\ benefits\ administration|unihockey\ ticket\ benefit\ provided\ monthly|unihockey\ ticket\ benefits\ provided\ monthly|unihockey\ ticket\ benefits\ for\ nurses|unihockey\ ticket\ benefits\ for\ drivers|unihockey\ ticket\ benefit\ for\ all\ nurses|unihockey\ ticket\ benefits\ for\ all\ nurses|unihockey\ ticket\ benefit\ of\ \$12345|unihockey\ ticket\ benefits\ of\ \$12345|unihockey\ ticket\ benefit\ worth\ \$12345|unihockey\ ticket\ benefits\ worth\ \$12345|unihockey\ ticket\ benefit\ up\ to\ \$12345|unihockey\ ticket\ benefits\ up\ to\ \$12345|unihockey\ ticket\ benefit\ \$12345|unihockey\ ticket\ benefits\ \$12345|\$12345\ unihockey\ ticket\ benefit|\$12345\ unihockey\ ticket\ benefits|up\ to\ \$12345\ unihockey\ ticket\ benefit|up\ to\ \$12345\ unihockey\ ticket\ benefits|a\ unihockey\-ticket\-benefits|a\ unihockey\-ticket\-benefit\ program|a\ unihockey\-ticket\-benefits\ program|a\ unihockey\-ticket\-benefit\ plan|a\ unihockey\-ticket\-benefits\ plan|a\ unihockey\-ticket\-benefit\ package|a\ unihockey\-ticket\-benefits\ package|the\ unihockey\-ticket\-benefit\ program|the\ unihockey\-ticket\-benefits\ program|the\ unihockey\-ticket\-benefit\ plan|the\ unihockey\-ticket\-benefits\ plan|the\ unihockey\-ticket\-benefit\ package|the\ unihockey\-ticket\-benefits\ package|complimentary\ unihockey\ ticket\ benefit\ for\ volunteers|complimentary\ unihockey\ ticket\ benefits\ for\ volunteers|complimentary\ unihockey\ ticket\ benefit\ for\ dependents|complimentary\ unihockey\ ticket\ benefits\ for\ dependents|complimentary\ unihockey\ ticket\ benefit\ for\ staff|complimentary\ unihockey\ ticket\ benefits\ for\ staff|complimentary\ unihockey\ ticket\ benefit\ for\ employees|complimentary\ unihockey\ ticket\ benefits\ for\ employees|complimentary\ unihockey\-ticket\-benefit|complimentary\ unihockey\-ticket\-benefits|yearly\ unihockey\ ticket\ benefit\ for\ volunteers|yearly\ unihockey\ ticket\ benefits\ for\ volunteers|yearly\ unihockey\ ticket\ benefit\ for\ dependents|yearly\ unihockey\ ticket\ benefits\ for\ dependents|yearly\ unihockey\ ticket\ benefit\ for\ staff|yearly\ unihockey\ ticket\ benefits\ for\ staff|yearly\ unihockey\ ticket\ benefit\ for\ employees|yearly\ unihockey\ ticket\ benefits\ for\ employees|yearly\ unihockey\-ticket\-benefit|yearly\ unihockey\-ticket\-benefits|unihockey\ ticket\ benefit\ for\ all\ volunteers|unihockey\ ticket\ benefits\ for\ all\ volunteers|unihockey\ ticket\ benefit\ for\ all\ dependents|unihockey\ ticket\ benefits\ for\ all\ dependents|unihockey\ ticket\ benefit\ program\ for\ volunteers|unihockey\ ticket\ benefits\ program\ for\ volunteers|unihockey\ ticket\ benefit\ program\ for\ dependents|unihockey\ ticket\ benefits\ program\ for\ dependents|unihockey\ ticket\ benefit\ plan\ for\ volunteers|unihockey\ ticket\ benefits\ plan\ for\ volunteers|unihockey\ ticket\ benefit\ plan\ for\ dependents|unihockey\ ticket\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
