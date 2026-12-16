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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\ program|disc\ golf\ ticket\ provided\ benefit|disc\ golf\ ticket\ allowance\ benefit|disc\ golf\ ticket\ stipend\ benefit|disc\ golf\ ticket\ coverage\ benefit|disc\ golf\ ticket\ perk\ benefit\ program|disc\ golf\ ticket\ access\ benefit\ program|disc\ golf\ ticket\ benefit\ provided|employee\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ included|disc\ golf\ ticket\ benefit\ package|includes\ disc\ golf\ ticket\ benefit|free\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\-program|disc\-golf\-ticket\ benefit\-program|disc\ golf\ ticket\ benefit\ plan|disc\ golf\ ticket\ benefit\ offered|disc\ golf\ ticket\ benefits\ program|disc\ golf\ ticket\-benefit|disc\ golf\-ticket\ benefit|disc\ golf\-ticket\-benefit|disc\-golf\ ticket\ benefit|disc\-golf\ ticket\-benefit|disc\-golf\-ticket\ benefit|disc\-golf\-ticket\-benefit|disc\ golf\ ticket\-benefit\ program|disc\ golf\ ticket\ benefits\ package|employee\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefits\ included|disc\-golf\-ticket\ benefits|disc\ golf\ ticket\ benefits\ plan|disc\ golf\ ticket\ benefits\ offered|includes\ disc\ golf\ ticket\ benefits|free\ disc\ golf\ ticket\ benefits|a\ disc\ golf\ ticket\ benefit|the\ disc\ golf\ ticket\ benefit|\(disc\ golf\ ticket\ benefit\)|disc\ golf\ ticket\ benefit\?|disc\ golf\ ticket\ benefit:|disc–golf\ ticket\ benefit|a\ disc\ golf\ ticket\ benefits|the\ disc\ golf\ ticket\ benefits|free\ disc\ golf\ ticket\ benefits\ program|free\ disc\ golf\ ticket\ benefit\ program|disc\ golf\ ticket\ benefit\ available|disc\ golf\ ticket\ benefits\ available|our\ disc\ golf\ ticket\ benefit|with\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket–benefit|disc\ golf\ ticket\ benefit\ for\ employees|disc\ golf\ ticket\ benefits\ for\ employees|disc\ golf\ ticket\ benefit\ for\ staff|disc\ golf\ ticket\ benefits\ for\ staff|disc\ golf\ ticket\ benefit\ for\ all\ staff|disc\ golf\ ticket\ benefits\ for\ all\ staff|disc—golf\ ticket\ benefit|disc\ golf\ ticket—benefit|disc—golf\ ticket\ benefits|disc\ golf\ ticket—benefits|disc–golf\ ticket\ benefits|disc\ golf\ ticket–benefits|disc\ golf\ ticket\-benefits|disc\-golf\-ticket\-benefits|disc\ golf\ ticket\-benefits\ program|disc\-golf\-ticket\ benefits\ program|disc\ golf\ ticket\ benefit\ for\ all\ employees|disc\ golf\ ticket\ benefits\ for\ all\ employees|disc\-golf\-ticket\ benefit\ program|disc\-golf\-ticket\ benefit\ plan|disc\-golf\-ticket\ benefits\ plan|disc\ golf\ ticket\ benefit\ programs|disc\ golf\ ticket\ benefits\ programs|disc\ golf\ ticket\ benefits\-program|disc–golf–ticket\ benefit\ program|disc—golf—ticket\ benefit\ program|a\ disc\ golf\ ticket\ benefit\ program|the\ disc\ golf\ ticket\ benefit\ program|a\ disc\ golf\ ticket\ benefits\ program|disc–golf–ticket–benefit|disc–golf–ticket–benefits|disc—golf—ticket—benefit|disc\ golf\ ticket\ benefit\ for\ team|disc\ golf\ ticket\ benefits\ for\ team|disc\ golf\ ticket\ benefit\ for\ the\ team|disc\ golf\ ticket\ benefits\ for\ the\ team|including\ disc\ golf\ ticket\ benefit|including\ disc\ golf\ ticket\ benefits|includes\ a\ disc\ golf\ ticket\ benefit|includes\ the\ disc\ golf\ ticket\ benefit|including\ a\ disc\ golf\ ticket\ benefit|including\ the\ disc\ golf\ ticket\ benefit|your\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\ packages|disc\ golf\ ticket\ benefit\ plans|disc\ golf\ ticket\ benefits\ packages|disc\ golf\ ticket\ benefits\ plans|disc\ golf\ ticket\ benefit\ for\ everyone|disc\ golf\ ticket\ benefits\ for\ everyone|disc\ golf\ ticket\ benefit\ for\ members|disc\ golf\ ticket\ benefit\ for\ workers|disc—golf—ticket—benefits|disc\ golf\ ticket\ benefit\ for\ colleagues|disc\ golf\ ticket\ benefits\ for\ colleagues|disc\ golf\ ticket\ benefit\ for\ teammates|disc\ golf\ ticket\ benefits\ for\ teammates|disc\ golf\ ticket\ benefits\ for\ workers|disc\ golf\ ticket\ benefit\ for\ all\ workers|disc\ golf\ ticket\ benefit\ for\ personnel|disc\ golf\ ticket\ benefits\ for\ personnel|disc\ golf\ ticket\ benefit\ for\ all\ members|disc\ golf\ ticket\ benefit\ program\ for\ employees|disc\ golf\ ticket\ benefits\ program\ for\ employees|disc\ golf\ ticket\ benefit\ plan\ for\ staff|disc\ golf\ ticket\ benefits\ plan\ for\ staff|disc\ golf\ ticket\ benefit\ program\ for\ staff|disc\ golf\ ticket\ benefit\ plan\ for\ employees|disc\ golf\ ticket\ benefits\ program\ for\ staff|disc\ golf\ ticket\ benefits\ plan\ for\ employees|disc\ golf\ ticket\ benefit\ for\ our\ staff|disc\ golf\ ticket\ benefits\ for\ our\ staff|disc\ golf\ ticket\ benefit\ for\ our\ team|disc\ golf\ ticket\ benefits\ for\ our\ team|disc\ golf\ ticket\ benefit\ for\ our\ employees|employee\ disc\ golf\ ticket\ benefit\ program|employee\ disc\ golf\ ticket\ benefits\ program|employee\ disc\ golf\ ticket\ benefit\ plan|employees\ disc\ golf\ ticket\ benefit\ program|staff\ disc\ golf\ ticket\ benefit\ program|monthly\ disc\ golf\ ticket\ benefit|monthly\ disc\ golf\ ticket\ benefits|monthly\ disc\ golf\ ticket\ benefit\ program|monthly\ disc\ golf\ ticket\ benefits\ program|monthly\ disc\ golf\ ticket\ benefit\ plan|monthly\ disc\ golf\ ticket\ benefits\ plan|free\ disc\ golf\ ticket\ benefit\ plan|free\ disc\ golf\ ticket\ benefits\ plan|disc\ golf\ ticket\ benefit\ plan\ provided|disc\ golf\ ticket\ benefits\ plan\ provided|disc\ golf\ ticket\ benefit\ program\ provided|disc\ golf\ ticket\ benefit\ package\ provided|our\ disc\ golf\ ticket\ benefits|disc\-golf\-ticket\ benefit\ for\ staff|disc\-golf\-ticket\ benefits\ for\ staff|disc\-golf\-ticket\ benefit\ for\ employees|disc\-golf\-ticket\ benefit\ for\ team|disc\-golf\-ticket\ benefit\ for\ all\ employees|disc\-golf\-ticket\ benefit\ for\ all\ staff|disc\ golf\ ticket\ benefit\ for\ contractors|disc\ golf\ ticket\ benefits\ for\ contractors|disc\ golf\ ticket\ benefit\ scheme|disc\ golf\ ticket\ benefits\ scheme|a\ disc\-golf\-ticket\-benefit|a\ disc\-golf\-ticket\ benefit|a\ disc\ golf\ ticket\-benefit|the\ disc\-golf\-ticket\-benefit|the\ disc\-golf\-ticket\ benefits|the\ disc\ golf\ ticket\-benefits|the\ disc\-golf\-ticket\-benefits|disc\-golf\-ticket\ benefits\ programs|disc\-golf\-ticket\-benefits\ programs|disc\ golf\ ticket\-benefits\ programs|annual\ disc\ golf\ ticket\ benefit|annual\ disc\ golf\ ticket\ benefits|annual\ disc\ golf\ ticket\ benefit\ program|annual\ disc\ golf\ ticket\ benefit\ plan|disc\ golf\ ticket\ benefit\ for\ interns|disc\ golf\ ticket\ benefits\ for\ interns|disc\ golf\ ticket\ benefit\ program\ for\ interns|generous\ disc\ golf\ ticket\ benefit|generous\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ for\ you|disc\ golf\ ticket\ benefits\ for\ you|with\ a\ disc\ golf\ ticket\ benefit|with\ a\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ program\ for\ team|disc\ golf\ ticket\ benefits\ program\ for\ team|disc\ golf\ ticket\ benefit\ plan\ for\ team|disc\ golf\ ticket\ benefits\ plan\ for\ team|disc\ golf\ ticket\ benefit\ program\ for\ the\ team|disc\ golf\ ticket\ benefit\ plan\ for\ the\ team|disc\ golf\ ticket\ benefit\ program\ for\ our\ team|disc\ golf\ ticket\ benefit\ plan\ for\ our\ team|disc\ golf\ ticket\ benefit\ package\ for\ team|disc\ golf\ ticket\ benefits\ package\ for\ team|disc\ golf\ ticket\ benefit\ programs\ for\ team|disc\ golf\ ticket\ benefit\ plans\ for\ team|disc\ golf\ ticket\ benefit\ for\ new\ hires|disc\ golf\ ticket\ benefits\ for\ new\ hires|disc\ golf\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ disc\ golf\ ticket\ benefit|quarterly\ disc\ golf\ ticket\ benefits|quarterly\ disc\ golf\ ticket\ benefit\ program|quarterly\ disc\ golf\ ticket\ benefit\ plan|disc\ golf\ tickets\ benefit|disc\ golf\ tickets\ benefits|disc\ golf\ ticket\ benefit\ monthly|disc\ golf\ ticket\ benefits\ monthly|wellness\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\.\.\.|disc\ golf\ ticket\ benefit\ program\ for\ all\ employees|disc\ golf\ ticket\ benefit\ plan\ for\ all\ staff|disc\ golf\ ticket\ benefit\ package\ for\ employees|disc\ golf\ ticket\ benefit\ program\ for\ contractors|disc\ golf\ ticket\ benefit\ scheme\ for\ employees|disc\ golf\ ticket\ benefit\ for\ all\ team\ members|disc\ golf\ ticket\ benefit\ available\ for\ employees|disc\ golf\ ticket\ benefit\ included\ for\ staff|disc\ golf\ ticket\ benefit\ stipend|disc\ golf\ ticket\ benefit\ of\ \$100|disc\ golf\ ticket\ benefits\ program\ for\ all\ employees|disc\ golf\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ disc\ golf\ ticket\ benefit|free\ monthly\ disc\ golf\ ticket\ benefits|monthly\ free\ disc\ golf\ ticket\ benefit|free\ weekly\ disc\ golf\ ticket\ benefit|free\ annual\ disc\ golf\ ticket\ benefit|free\ quarterly\ disc\ golf\ ticket\ benefit|weekly\ disc\ golf\ ticket\ benefit|weekly\ disc\ golf\ ticket\ benefits|daily\ disc\ golf\ ticket\ benefit|daily\ disc\ golf\ ticket\ benefits|generous\ disc\ golf\ ticket\ benefit\ program|generous\ disc\ golf\ ticket\ benefits\ program|generous\ disc\ golf\ ticket\ benefit\ plan|generous\ disc\ golf\ ticket\ benefit\ package|monthly\ disc\ golf\ ticket\ benefit\ package|monthly\ disc\ golf\ ticket\ benefits\ package|annual\ disc\ golf\ ticket\ benefit\ package|quarterly\ disc\ golf\ ticket\ benefit\ package|weekly\ disc\ golf\ ticket\ benefit\ package|monthly\ disc\ golf\ ticket\ stipend\ benefit|disc\ golf\ ticket\ benefit\ entitlement|disc\ golf\ ticket\ benefits\ entitlement|disc\ golf\ ticket\ benefit\ offer|disc\ golf\ ticket\ benefits\ offer|disc\ golf\ ticket\ benefit\ perk|disc\ golf\ ticket\ benefits\ perk|disc\ golf\ ticket\ benefit\ available\ for\ staff|disc\ golf\ ticket\ benefit\ \(included\)|disc\ golf\ ticket\ benefits\ \(included\)|free\ disc\ golf\ ticket\ benefit\ for\ staff|free\ disc\ golf\ ticket\ benefits\ for\ staff|free\ disc\ golf\ ticket\ benefit\ for\ employees|free\ disc\ golf\ ticket\ benefits\ for\ employees|free\ disc\ golf\ ticket\ benefit\ for\ team|free\ disc\ golf\ ticket\ benefit\ for\ all\ staff|free\ disc\ golf\ ticket\ benefit\ for\ our\ staff|free\ disc\ golf\ ticket\ benefit\ for\ our\ team|our\ disc\ golf\ ticket\ benefit\ program|our\ disc\ golf\ ticket\ benefits\ program|our\ disc\ golf\ ticket\ benefit\ plan|our\ disc\ golf\ ticket\ benefits\ plan|our\ disc\ golf\ ticket\ benefit\ package|our\ disc\ golf\ ticket\ benefits\ package|your\ disc\ golf\ ticket\ benefit\ program|your\ disc\ golf\ ticket\ benefit\ plan|disc\ golf\ ticket\ benefit\ for\ remote\ staff|disc\ golf\ ticket\ benefits\ for\ remote\ staff|disc\ golf\ ticket\ benefit\ for\ remote\ employees|disc\ golf\ ticket\ benefits\ for\ remote\ employees|disc\ golf\ ticket\ benefit\ for\ remote\ team|disc\ golf\ ticket\ benefit\ for\ remote\ workers|disc\ golf\ ticket\ benefit\ for\ remote\ team\ members|remote\ disc\ golf\ ticket\ benefit|remote\ disc\ golf\ ticket\ benefits|remote\ disc\ golf\ ticket\ benefit\ program|disc\ golf\ ticket\ benefit\ for\ hybrid\ staff|disc\ golf\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\ for\ on\-site\ staff|staff\ disc\ golf\ ticket\ benefit|staff\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ schemes|disc\ golf\ ticket\ benefits\ schemes|disc\ golf\ ticket\ benefit\ of\ \$50|disc\ golf\ ticket\ benefits\ of\ \$50|disc\ golf\ ticket\ benefit\ of\ \$25|disc\ golf\ ticket\ benefit\ of\ \$200|monthly\ free\ disc\ golf\ ticket\ benefits|free\ monthly\ disc\ golf\ ticket\ benefit\ program|with\ disc\ golf\ ticket\ benefits|with\ the\ disc\ golf\ ticket\ benefit|with\ the\ disc\ golf\ ticket\ benefits|our\ disc\ golf\ ticket\ benefit\ for\ staff|our\ disc\ golf\ ticket\ benefits\ for\ staff|our\ disc\ golf\ ticket\ benefit\ for\ employees|our\ disc\ golf\ ticket\ benefit\ for\ team|your\ disc\ golf\ ticket\ benefit\ for\ staff|disc\ golf\ ticket\ benefits\ provided|disc\ golf\ ticket\ benefit\ provided\ for\ staff|weekly\ disc\ golf\ ticket\ benefit\ program|weekly\ disc\ golf\ ticket\ benefits\ program|weekly\ disc\ golf\ ticket\ benefit\ plan|daily\ disc\ golf\ ticket\ benefit\ program|disc\ golf\ ticket\ benefit\ for\ part\-timers|disc\ golf\ ticket\ benefits\ for\ part\-timers|disc\ golf\ ticket\ benefit\ for\ part\-time\ staff|disc\ golf\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ disc\ golf\ ticket\ benefit|complimentary\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ for\ vendors|disc\ golf\ ticket\ benefits\ for\ vendors|disc\ golf\ ticket\ benefit\ onsite|disc\ golf\ ticket\ benefits\ onsite|disc\ golf\ ticket\ benefit\ on\-site|disc\ golf\ ticket\ benefit\ for\ seasonal\ staff|disc\ golf\ ticket\ benefits\ for\ seasonal\ staff|disc\ golf\ ticket\ benefit\ for\ temporary\ staff|disc\ golf\ ticket\ benefits\ for\ temporary\ staff|disc\ golf\ ticket\ benefit\ for\ contract\ staff|disc\ golf\ ticket\ benefits\ for\ contract\ staff|disc\ golf\ ticket\ benefits\ for\ on\-site\ staff|disc\ golf\ ticket\ benefits\ for\ on\-site\ employees|disc\ golf\ ticket\ benefits\ for\ hybrid\ staff|disc\ golf\ ticket\ benefits\ for\ hybrid\ employees|disc\ golf\ ticket\ benefit\ for\ hybrid\ team|disc\ golf\ ticket\ benefits\ for\ hybrid\ team|disc\ golf\ ticket\ benefits\ for\ remote\ workers|disc\ golf\ ticket\ benefit\ for\ on\-site\ team|disc\ golf\ ticket\ benefits\ for\ on\-site\ team|disc\ golf\ ticket\ benefit\ for\ on\-site\ workers|disc\ golf\ ticket\ benefits\ for\ on\-site\ workers|disc\ golf\ ticket\ benefit\ included\ for\ everyone|disc\ golf\ ticket\ benefits\ included\ for\ everyone|disc\ golf\ ticket\ benefit\ \(free\)|disc\ golf\ ticket\ benefits\ \(free\)|disc\ golf\ ticket\ benefit\ for\ seasonal\ employees|disc\ golf\ ticket\ benefit\ for\ temporary\ employees|seasonal\ disc\ golf\ ticket\ benefit|temporary\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\ for\ seasonal\ workers|disc\ golf\ ticket\ benefits\ for\ seasonal\ workers|disc\ golf\ ticket\ benefit\ for\ contract\ workers|disc\ golf\ ticket\ benefits\ for\ contract\ workers|disc\ golf\ ticket\ benefit\ for\ hybrid\ workers|disc\ golf\ ticket\ benefits\ for\ hybrid\ workers|disc\ golf\ ticket\ benefits\ for\ all\ workers|disc\ golf\ ticket\ benefit\ options|disc\ golf\ ticket\ benefits\ options|disc\ golf\ ticket\ benefit\ option|disc\ golf\ ticket\ benefit\ for\ volunteers|disc\ golf\ ticket\ benefits\ for\ volunteers|disc\ golf\ ticket\ benefits\?|disc\ golf\ ticket\ benefits:|disc\ golf\ ticket\ benefits\.|disc\ golf\ ticket\ benefits!|disc\ golf\ ticket\ benefits\)|disc\ golf\ ticket\ benefit\ included\ for\ all|employees\ disc\ golf\ ticket\ benefit|employees\ disc\ golf\ ticket\ benefits|a\ disc\ golf\ ticket\ benefit\ for\ employees|a\ disc\ golf\ ticket\ benefit\ for\ staff|the\ disc\ golf\ ticket\ benefit\ for\ employees|the\ disc\ golf\ ticket\ benefit\ for\ staff|disc\ golf\ ticket\ benefit\ for\ the\ whole\ team|disc\ golf\ ticket\ benefits\ for\ the\ whole\ team|disc\ golf\ ticket\ benefit\ for\ everybody|disc\ golf\ ticket\ benefits\ for\ everybody|paid\ disc\ golf\ ticket\ benefit|paid\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ reimbursement|disc\ golf\ ticket\ benefits\ reimbursement|disc\ golf\ ticket\ benefit\ for\ new\ staff|disc\ golf\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ disc\ golf\ ticket\ benefit|includes\ generous\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\ for\ new\ employees|disc\ golf\ ticket\ benefits\ for\ new\ employees|disc\ golf\ ticket\ benefit\ for\ all|disc\ golf\ ticket\ benefits\ for\ all|disc\ golf\ ticket\ benefit\ for\ the\ staff|disc\ golf\ ticket\ benefits\ for\ the\ staff|disc\ golf\ ticket\ benefit\ for\ the\ employees|disc\ golf\ ticket\ benefits\ for\ the\ employees|disc\ golf\ ticket\ benefit\ for\ people|disc\ golf\ ticket\ benefits\ for\ people|disc\ golf\ ticket\ benefit\ for\ the\ office|disc\ golf\ ticket\ benefits\ for\ the\ office|offers\ disc\ golf\ ticket\ benefit|offers\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ at\ no\ cost|disc\ golf\ ticket\ benefits\ at\ no\ cost|disc\ golf\ ticket\ benefit\ annually|disc\ golf\ ticket\ benefits\ annually|disc\ golf\ ticket\ benefit\ yearly|disc\ golf\ ticket\ benefits\ yearly|disc\ golf\ ticket\ benefit\ for\ staff\ members|disc\ golf\ ticket\ benefits\ for\ staff\ members|disc\ golf\ ticket\ benefit\ of\ \$75|disc\ golf\ ticket\ benefit\ of\ \$150|disc\ golf\ ticket\ benefit\ of\ \$1000|yearly\ disc\ golf\ ticket\ benefit|yearly\ disc\ golf\ ticket\ benefits|we\ offer\ a\ disc\ golf\ ticket\ benefit|we\ offer\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\ applies|disc\ golf\ ticket\ benefits\ apply|disc\-golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ eligibility|disc\ golf\ ticket\ benefits\ eligibility|disc\ golf\ ticket\ benefit\ for\ freelancers|disc\ golf\ ticket\ benefits\ for\ freelancers|disc\ golf\ ticket\ benefit\ for\ gig\ workers|disc\ golf\ ticket\ benefit\ for\ shift\ workers|disc\ golf\ ticket\ benefit\ for\ night\ staff|disc\ golf\ ticket\ benefit\ for\ weekend\ staff|disc\ golf\ ticket\ benefit\ for\ hourly\ staff|disc\ golf\ ticket\ benefit\ for\ managers|disc\ golf\ ticket\ benefit\ for\ directors|disc\ golf\ ticket\ benefit\ for\ drivers|disc\ golf\ ticket\ benefit\ for\ nurses|disc\ golf\ ticket\ benefit\ for\ trainees|disc\ golf\ ticket\ benefit\ for\ part\-time\ workers|disc\ golf\ ticket\ benefits\ for\ part\-time\ workers|disc\ golf\ ticket\ benefit\ for\ full\-time\ workers|disc\ golf\ ticket\ benefits\ for\ full\-time\ workers|disc\ golf\ ticket\ benefit\ for\ our\ contractors|disc\ golf\ ticket\ benefits\ for\ our\ contractors|disc\ golf\ ticket\ benefit\ of\ \$250|disc\ golf\ ticket\ benefit\ of\ \$300|disc\ golf\ ticket\ benefit\ worth\ \$100|disc\ golf\ ticket\ benefit\ worth\ \$500|disc\ golf\ ticket\ benefit\ up\ to\ \$100|disc\ golf\ ticket\ benefits\ up\ to\ \$100|disc\ golf\ ticket\ benefit\ \(monthly\)|disc\ golf\ ticket\ benefits\ \(monthly\)|disc\ golf\ ticket\ benefit\ \(remote\)|disc\ golf\ ticket\ benefit\ \(for\ employees\)|disc\ golf\ ticket\ benefit\ subsidy|disc\ golf\ ticket\ benefit\ discount|disc\ golf\ ticket\ benefit\ voucher|subsidized\ disc\ golf\ ticket\ benefit|subsidized\ disc\ golf\ ticket\ benefits|company\ disc\ golf\ ticket\ benefit|company\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ –\ program|disc\ golf\ ticket\ benefit\ –\ included|disc\ golf\ ticket\ benefit!!|disc\ golf\ ticket\ benefits!!|disc\ golf\ ticket\ benefit!\?|disc\ golf\ ticket\ benefit\ for\ students|disc\ golf\ ticket\ benefits\ for\ students|disc\ golf\ ticket\ benefit\ for\ learners|disc\ golf\ ticket\ benefits\ for\ learners|disc\ golf\ ticket\ benefit\ for\ pupils|disc\ golf\ ticket\ benefit\ for\ teachers|disc\ golf\ ticket\ benefit\ for\ parents|disc\ golf\ ticket\ benefit\ for\ graduates|disc\ golf\ ticket\ benefit\ for\ alumni|disc\ golf\ ticket\ benefit\ for\ a\ student|student\ disc\ golf\ ticket\ benefit|student\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ credit|disc\ golf\ ticket\ benefits\ credit|disc\ golf\ ticket\ benefit\ credits|disc\ golf\ ticket\ benefit\ worth\ \$250|disc\ golf\ ticket\ benefits\ worth\ \$250|disc\ golf\ ticket\ benefit\ worth\ \$50|disc\ golf\ ticket\ benefit\ worth\ \$200|disc\ golf\ ticket\ benefit\ worth\ \$75|disc\ golf\ ticket\ benefit\ worth\ \$150|disc\ golf\ ticket\ benefit\ of\ \$500|disc\ golf\ ticket\ benefits\ of\ \$500|disc\ golf\ ticket\ benefit\ up\ to\ \$250|disc\ golf\ ticket\ benefits\ up\ to\ \$250|disc\ golf\ ticket\ benefit\ allowance|disc\ golf\ ticket\ benefits\ allowance|disc\ golf\ ticket\ benefit\ cashback|disc\ golf\ ticket\ benefit\ rebate|disc\ golf\ ticket\ benefit\ refund|disc\ golf\ ticket\ benefit\-programs|disc\ golf\ ticket\ benefits\-programs|disc\ golf\ ticket\ benefit\-plans|disc\ golf\ ticket\ benefit\-packages|disc\ golf\ ticket\ benefit–program|disc\ golf\ ticket\ benefit–programs|disc\ golf\ ticket\ benefit–plan|disc\ golf\ ticket\ benefit–plans|disc\ golf\ ticket\ benefit–package|disc\ golf\ ticket\ benefit–packages|disc\ golf\ ticket\ benefits–program|disc\ golf\ ticket\ benefits–programs|disc\ golf\ ticket\ benefit—program|disc\ golf\ ticket\ benefit—programs|disc\ golf\ ticket\ benefit—plan|disc\ golf\ ticket\ benefit—package|disc\ golf\ ticket\ benefit\ \(staff\)|disc\ golf\ ticket\ benefits\ \(staff\)|disc\ golf\ ticket\ benefit\ \(employees\)|disc\ golf\ ticket\ benefit\ \(team\)|disc\ golf\ ticket\ benefit\ \(all\ staff\)|disc\ golf\ ticket\ benefit\ \(everyone\)|disc\ golf\ ticket\ benefit\ \(for\ staff\)|no\ disc\ golf\ ticket\ benefit|no\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ policy|disc\ golf\ ticket\ benefits\ policy|disc\ golf\ ticket\ benefit\ policies|disc\ golf\ ticket\ benefits–plan|disc\ golf\ ticket\ benefits–plans|disc\ golf\ ticket\ benefits–package|disc\ golf\ ticket\ benefits–packages|disc\ golf\ ticket\ benefits—program|disc\ golf\ ticket\ benefits—programs|disc\ golf\ ticket\ benefits—plan|disc\ golf\ ticket\ benefits—plans|disc\ golf\ ticket\ benefits—package|disc\ golf\ ticket\ benefits—packages|disc\ golf\ ticket\ benefit—plans|disc\ golf\ ticket\ benefit—packages|disc\ golf\ ticket\ benefit\-perk|disc\ golf\ ticket\ benefit\-perks|disc\ golf\ ticket\ benefits\-perk|disc\ golf\ ticket\ benefit\-scheme|disc\ golf\ ticket\ benefit\-schemes|disc\ golf\ ticket\ benefit\-option|disc\ golf\ ticket\ benefit\-options|disc\ golf\ ticket\ benefit\-policy|disc\ golf\ ticket\ benefit\-policies|disc\ golf\ ticket\ benefit\-entitlement|disc\ golf\ ticket\ benefit\-reimbursement|disc\ golf\ ticket\ benefit\-stipend|disc\ golf\ ticket\ benefit\-allowance|a\ disc\ golf\ ticket\ benefit\ plan|a\ disc\ golf\ ticket\ benefit\ plans|a\ disc\ golf\ ticket\ benefit\ package|a\ disc\ golf\ ticket\ benefit\ packages|a\ disc\ golf\ ticket\ benefits\ plan|a\ disc\ golf\ ticket\ benefits\ package|a\ disc\ golf\ ticket\ benefit\ perk|a\ disc\ golf\ ticket\ benefit\ scheme|a\ disc\ golf\ ticket\ benefit\ policy|the\ disc\ golf\ ticket\ benefit\ plan|the\ disc\ golf\ ticket\ benefit\ package|the\ disc\ golf\ ticket\ benefits\ plan|the\ disc\ golf\ ticket\ benefits\ package|the\ disc\ golf\ ticket\ benefit\ perk|the\ disc\ golf\ ticket\ benefit\ scheme|disc\ golf\ ticket\ benefit\ today|disc\ golf\ ticket\ benefits\ today|disc\ golf\ ticket\ benefit\ now|disc\ golf\ ticket\ benefits\ now|disc\ golf\ ticket\ benefit\ plan\ today|disc\ golf\ ticket\ benefit\ program\ today|disc\ golf\ ticket\ benefit\ of\ \$400|disc\ golf\ ticket\ benefits\ of\ \$400|disc\ golf\ ticket\ benefit\ worth\ \$400|disc\ golf\ ticket\ benefits\ worth\ \$400|disc\ golf\ ticket\ benefit\ up\ to\ \$400|disc\ golf\ ticket\ benefits\ up\ to\ \$400|disc\ golf\ ticket\ benefit\ of\ \$600|disc\ golf\ ticket\ benefits\ of\ \$600|disc\ golf\ ticket\ benefit\ worth\ \$600|disc\ golf\ ticket\ benefits\ worth\ \$600|disc\ golf\ ticket\ benefit\ up\ to\ \$600|disc\ golf\ ticket\ benefits\ up\ to\ \$600|disc\ golf\ ticket\ benefit\ of\ \$800|disc\ golf\ ticket\ benefits\ of\ \$800|disc\ golf\ ticket\ benefit\ worth\ \$800|disc\ golf\ ticket\ benefits\ worth\ \$800|disc\ golf\ ticket\ benefit\ up\ to\ \$800|disc\ golf\ ticket\ benefits\ up\ to\ \$800|disc\ golf\ ticket\ benefit\ for\ dads|disc\ golf\ ticket\ benefits\ for\ dads|disc\ golf\ ticket\ benefit\ for\ fathers|disc\ golf\ ticket\ benefits\ for\ fathers|disc\ golf\ ticket\ benefits\ for\ parents|disc\ golf\ ticket\ benefit\ for\ crew|disc\ golf\ ticket\ benefits\ for\ crew|disc\ golf\ ticket\ benefit\ for\ aides|disc\ golf\ ticket\ benefits\ for\ aides|disc\ golf\ ticket\ benefit\ for\ temps|disc\ golf\ ticket\ benefits\ for\ temps|disc\ golf\ ticket\ benefit\ for\ helpers|disc\ golf\ ticket\ benefits\ for\ helpers|disc\ golf\ ticket\ benefit\ for\ apprentices|disc\ golf\ ticket\ benefits\ for\ apprentices|disc\ golf\ ticket\ benefit\ for\ applicants|disc\ golf\ ticket\ benefits\ for\ applicants|disc\ golf\ ticket\ benefit\ for\ candidates|disc\ golf\ ticket\ benefits\ for\ candidates|disc\ golf\ ticket\ benefit\ for\ executives|disc\ golf\ ticket\ benefits\ for\ executives|disc\ golf\ ticket\ benefit\ bonus|disc\ golf\ ticket\ benefits\ bonus|disc\ golf\ ticket\ benefit\ grant|disc\ golf\ ticket\ benefits\ grant|disc\ golf\ ticket\ benefit\ points|disc\ golf\ ticket\ benefits\ points|disc\ golf\ ticket\ benefit\ reward|disc\ golf\ ticket\ benefits\ reward|disc\ golf\ ticket\ benefit\ coverage|disc\ golf\ ticket\ benefits\ coverage|disc\ golf\ ticket\ benefit\ fund|disc\ golf\ ticket\ benefits\ fund|disc\ golf\ ticket\ benefit\ support|disc\ golf\ ticket\ benefits\ support|additional\ disc\ golf\ ticket\ benefit|additional\ disc\ golf\ ticket\ benefits|extra\ disc\ golf\ ticket\ benefit|extra\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ \$400|disc\ golf\ ticket\ benefits\ \$400|disc\ golf\ ticket\ benefit\ \$600|disc\ golf\ ticket\ benefits\ \$600|disc\ golf\ ticket\ benefit\ \$800|disc\ golf\ ticket\ benefits\ \$800|disc\ golf\ ticket\ benefit\ \$900|disc\ golf\ ticket\ benefits\ \$900|disc\ golf\ ticket\ benefit\ of\ \$900|disc\ golf\ ticket\ benefits\ of\ \$900|disc\ golf\ ticket\ benefit\ worth\ \$900|disc\ golf\ ticket\ benefits\ worth\ \$900|disc\ golf\ ticket\ benefit\ up\ to\ \$900|disc\ golf\ ticket\ benefits\ up\ to\ \$900|disc\ golf\ ticket\ benefit\ for\ moms|disc\ golf\ ticket\ benefits\ for\ moms|disc\ golf\ ticket\ benefit\ for\ mothers|disc\ golf\ ticket\ benefits\ for\ mothers|disc\ golf\ ticket\ benefit\ for\ kids|disc\ golf\ ticket\ benefits\ for\ kids|disc\ golf\ ticket\ benefit\ for\ children|disc\ golf\ ticket\ benefits\ for\ children|disc\ golf\ ticket\ benefit\ for\ seniors|disc\ golf\ ticket\ benefits\ for\ seniors|disc\ golf\ ticket\ benefit\ for\ retirees|disc\ golf\ ticket\ benefits\ for\ retirees|disc\ golf\ ticket\ benefit\ for\ veterans|disc\ golf\ ticket\ benefits\ for\ veterans|disc\ golf\ ticket\ benefit\ for\ spouses|disc\ golf\ ticket\ benefits\ for\ spouses|disc\ golf\ ticket\ benefit\ for\ partners|disc\ golf\ ticket\ benefits\ for\ partners|disc\ golf\ ticket\ benefit\ for\ families|disc\ golf\ ticket\ benefits\ for\ families|disc\ golf\ ticket\ benefit\ for\ dependents|disc\ golf\ ticket\ benefits\ for\ dependents|disc\ golf\ ticket\ benefit\ card|disc\ golf\ ticket\ benefits\ card|disc\ golf\ ticket\ benefit\ pass|disc\ golf\ ticket\ benefits\ pass|disc\ golf\ ticket\ benefit\ access|disc\ golf\ ticket\ benefits\ access|disc\ golf\ ticket\ benefit\ entry|disc\ golf\ ticket\ benefits\ entry|disc\ golf\ ticket\ benefit\ \$1000|disc\ golf\ ticket\ benefits\ \$1000|disc\ golf\ ticket\ benefit\ worth\ \$1000|disc\ golf\ ticket\ benefits\ worth\ \$1000|disc\ golf\ ticket\ benefit\ up\ to\ \$1000|disc\ golf\ ticket\ benefits\ up\ to\ \$1000|disc\ golf\ ticket\ benefit\ \$125|disc\ golf\ ticket\ benefits\ \$125|disc\ golf\ ticket\ benefit\ \$175|disc\ golf\ ticket\ benefits\ \$175|disc\ golf\ ticket\ benefit\ for\ grandparents|disc\ golf\ ticket\ benefits\ for\ grandparents|disc\ golf\ ticket\ benefit\ for\ toddlers|disc\ golf\ ticket\ benefits\ for\ toddlers|disc\ golf\ ticket\ benefit\ for\ infants|disc\ golf\ ticket\ benefits\ for\ infants|disc\ golf\ ticket\ benefit\ for\ babies|disc\ golf\ ticket\ benefits\ for\ babies|disc\ golf\ ticket\ benefit\ for\ teens|disc\ golf\ ticket\ benefits\ for\ teens|disc\ golf\ ticket\ benefit\ for\ teenagers|disc\ golf\ ticket\ benefits\ for\ teenagers|disc\ golf\ ticket\ benefit\ for\ adults|disc\ golf\ ticket\ benefits\ for\ adults|disc\ golf\ ticket\ benefit\ for\ women|disc\ golf\ ticket\ benefits\ for\ women|disc\ golf\ ticket\ benefit\ for\ men|disc\ golf\ ticket\ benefits\ for\ men|disc\ golf\ ticket\ benefit\ for\ girls|disc\ golf\ ticket\ benefits\ for\ girls|disc\ golf\ ticket\ benefit\ for\ boys|disc\ golf\ ticket\ benefits\ for\ boys|disc\ golf\ ticket\ benefit\ ticket|disc\ golf\ ticket\ benefits\ ticket|disc\ golf\ ticket\ benefits\ voucher|disc\ golf\ ticket\ benefit\ membership|disc\ golf\ ticket\ benefits\ membership|disc\ golf\ ticket\ benefit\ subscription|disc\ golf\ ticket\ benefits\ subscription|disc\ golf\ ticket\ benefit\ \$1500|disc\ golf\ ticket\ benefits\ \$1500|disc\ golf\ ticket\ benefit\ worth\ \$1500|disc\ golf\ ticket\ benefits\ worth\ \$1500|disc\ golf\ ticket\ benefit\ up\ to\ \$1500|disc\ golf\ ticket\ benefits\ up\ to\ \$1500|disc\ golf\ ticket\ benefit\ \$225|disc\ golf\ ticket\ benefits\ \$225|disc\ golf\ ticket\ benefit\ \$275|disc\ golf\ ticket\ benefits\ \$275|disc\ golf\ ticket\ benefit\ is\ included|disc\ golf\ ticket\ benefits\ are\ included|disc\ golf\ ticket\ benefit\ is\ provided|disc\ golf\ ticket\ benefits\ are\ provided|disc\ golf\ ticket\ benefit\ \-\ included|disc\ golf\ ticket\ benefits\ \-\ included|disc\ golf\ ticket\ benefit\ \-\ provided|disc\ golf\ ticket\ benefits\ \-\ provided|a\ monthly\ disc\ golf\ ticket\ benefit|a\ monthly\ disc\ golf\ ticket\ benefits|the\ monthly\ disc\ golf\ ticket\ benefit|disc\ golf\ ticket\ benefit\ per\ month|disc\ golf\ ticket\ benefits\ per\ month|disc\ golf\ ticket\ benefit\ per\ year|disc\ golf\ ticket\ benefits\ per\ year|disc\ golf\ ticket\ benefit\ \(worth\ \$100\)|disc\ golf\ ticket\ benefits\ \(worth\ \$100\)|disc\ golf\ ticket\ benefit\ \&\ more|disc\ golf\ ticket\ benefits\ \&\ more|disc\ golf\ ticket\ benefit\ from\ day\ one|disc\ golf\ ticket\ benefits\ from\ day\ one|disc\ golf\ ticket\ benefit\ for\ every\ employee|disc\ golf\ ticket\ benefits\ for\ every\ employee|disc\ golf\ ticket\ benefit\ for\ each\ employee|disc\ golf\ ticket\ benefits\ for\ each\ employee|disc\ golf\ ticket\ benefit\ for\ every\ worker|disc\ golf\ ticket\ benefits\ for\ every\ worker|disc\ golf\ ticket\ benefit\ for\ each\ worker|disc\ golf\ ticket\ benefits\ for\ each\ worker|disc\ golf\ ticket\ benefit\ for\ employee|disc\ golf\ ticket\ benefits\ for\ employee|disc\ golf\ ticket\ benefit\ for\ worker|disc\ golf\ ticket\ benefits\ for\ worker|disc\ golf\ ticket\ benefit\ for\ all\ the\ staff|disc\ golf\ ticket\ benefits\ for\ all\ the\ staff|disc\ golf\ ticket\ benefit\ for\ all\ the\ employees|disc\ golf\ ticket\ benefits\ for\ all\ the\ employees|disc\ golf\ ticket\ benefit\ perks|disc\ golf\ ticket\ benefits\ perks|disc\ golf\ ticket\ benefit\ weekly|disc\ golf\ ticket\ benefits\ weekly|disc\ golf\ ticket\ benefit\ \$700|disc\ golf\ ticket\ benefits\ \$700|disc\ golf\ ticket\ benefit\ \$500|disc\ golf\ ticket\ benefits\ \$500|disc\ golf\ ticket\ benefit\ worth\ \$950|disc\ golf\ ticket\ benefits\ worth\ \$950|disc\ golf\ ticket\ benefit\ worth\ \$700|disc\ golf\ ticket\ benefits\ worth\ \$700|disc\ golf\ ticket\ benefit\ up\ to\ \$700|disc\ golf\ ticket\ benefits\ up\ to\ \$700|disc\ golf\ ticket\ benefit\ for\ sons|disc\ golf\ ticket\ benefits\ for\ sons|disc\ golf\ ticket\ benefit\ for\ daughters|disc\ golf\ ticket\ benefits\ for\ daughters|disc\ golf\ ticket\ benefit\ for\ siblings|disc\ golf\ ticket\ benefits\ for\ siblings|disc\ golf\ ticket\ benefit\ for\ brothers|disc\ golf\ ticket\ benefits\ for\ brothers|disc\ golf\ ticket\ benefit\ for\ sisters|disc\ golf\ ticket\ benefits\ for\ sisters|disc\ golf\ ticket\ benefit\ for\ husbands|disc\ golf\ ticket\ benefits\ for\ husbands|disc\ golf\ ticket\ benefit\ for\ wives|disc\ golf\ ticket\ benefits\ for\ wives|disc\ golf\ ticket\ benefit\ for\ grandchildren|disc\ golf\ ticket\ benefits\ for\ grandchildren|disc\ golf\ ticket\ benefit\ for\ nieces|disc\ golf\ ticket\ benefits\ for\ nieces|disc\ golf\ ticket\ benefit\ for\ nephews|disc\ golf\ ticket\ benefits\ for\ nephews|disc\ golf\ ticket\ benefit\ for\ uncles|disc\ golf\ ticket\ benefits\ for\ uncles|disc\ golf\ ticket\ benefit\ for\ aunts|disc\ golf\ ticket\ benefits\ for\ aunts|disc\ golf\ ticket\ benefit\ for\ cousins|disc\ golf\ ticket\ benefits\ for\ cousins|disc\ golf\ ticket\ benefit\ wallet|disc\ golf\ ticket\ benefits\ wallet|disc\ golf\ ticket\ benefit\ gift|disc\ golf\ ticket\ benefits\ gift|disc\ golf\ ticket\ benefit\ coupon|disc\ golf\ ticket\ benefits\ coupon|disc\ golf\ ticket\ benefit\ deal|disc\ golf\ ticket\ benefits\ deal|disc\ golf\ ticket\ benefit\ credit\ card|disc\ golf\ ticket\ benefits\ credit\ card|disc\ golf\ ticket\ benefit\ gift\ card|disc\ golf\ ticket\ benefits\ gift\ card|disc\ golf\ ticket\ benefit\ \$2000|disc\ golf\ ticket\ benefits\ \$2000|disc\ golf\ ticket\ benefit\ worth\ \$2000|disc\ golf\ ticket\ benefits\ worth\ \$2000|disc\ golf\ ticket\ benefit\ up\ to\ \$2000|disc\ golf\ ticket\ benefits\ up\ to\ \$2000|disc\ golf\ ticket\ benefit\ \$325|disc\ golf\ ticket\ benefits\ \$325|disc\ golf\ ticket\ benefit\ \$375|disc\ golf\ ticket\ benefits\ \$375|disc\ golf\ ticket\ benefit…|disc\ golf\ ticket\ benefits…|disc\ golf\ ticket\ benefit\ …|disc\ golf\ ticket\ benefits\ …|disc\ golf\ ticket\ benefit\-|disc\ golf\ ticket\ benefits\-|disc\ golf\ ticket\ benefit\ \-|disc\ golf\ ticket\ benefits\ \-|disc\ golf\ ticket\ benefit–|disc\ golf\ ticket\ benefits–|disc\ golf\ ticket\ benefit—|disc\ golf\ ticket\ benefits—|disc\ golf\ ticket\ benefit\ wallet\ for\ employees|disc\ golf\ ticket\ benefits\ wallet\ for\ employees|disc\ golf\ ticket\ benefit\ wallet\ for\ staff|disc\ golf\ ticket\ benefits\ wallet\ for\ staff|disc\ golf\ ticket\ benefit\ for\ in\-laws|disc\ golf\ ticket\ benefits\ for\ in\-laws|disc\ golf\ ticket\ benefit\ for\ stepchildren|disc\ golf\ ticket\ benefits\ for\ stepchildren|disc\ golf\ ticket\ benefit\ for\ stepkids|disc\ golf\ ticket\ benefits\ for\ stepkids|disc\ golf\ ticket\ benefit\ for\ foster\ children|disc\ golf\ ticket\ benefits\ for\ foster\ children|disc\ golf\ ticket\ benefit\ for\ adopted\ children|disc\ golf\ ticket\ benefits\ for\ adopted\ children|disc\ golf\ ticket\ benefit\ for\ godchildren|disc\ golf\ ticket\ benefits\ for\ godchildren|disc\ golf\ ticket\ benefit\ for\ grandsons|disc\ golf\ ticket\ benefits\ for\ grandsons|disc\ golf\ ticket\ benefit\ for\ granddaughters|disc\ golf\ ticket\ benefits\ for\ granddaughters|disc\ golf\ ticket\ benefit\ for\ great\-grandchildren|disc\ golf\ ticket\ benefits\ for\ great\-grandchildren|disc\ golf\ ticket\ benefit\ for\ parents\-in\-law|disc\ golf\ ticket\ benefits\ for\ parents\-in\-law|disc\ golf\ ticket\ benefit\ for\ mothers\-in\-law|disc\ golf\ ticket\ benefits\ for\ mothers\-in\-law|disc\ golf\ ticket\ benefit\ for\ fathers\-in\-law|disc\ golf\ ticket\ benefits\ for\ fathers\-in\-law|disc\ golf\ ticket\ benefit\ for\ sisters\-in\-law|disc\ golf\ ticket\ benefits\ for\ sisters\-in\-law|disc\ golf\ ticket\ benefit\ for\ brothers\-in\-law|disc\ golf\ ticket\ benefits\ for\ brothers\-in\-law|disc\ golf\ ticket\ benefit\ check|disc\ golf\ ticket\ benefits\ check|disc\ golf\ ticket\ benefit\ payout|disc\ golf\ ticket\ benefits\ payout|disc\ golf\ ticket\ benefit\ app|disc\ golf\ ticket\ benefits\ app|disc\ golf\ ticket\ benefit\ portal|disc\ golf\ ticket\ benefits\ portal|disc\ golf\ ticket\ benefit\ account|disc\ golf\ ticket\ benefits\ account|disc\ golf\ ticket\ benefit\ balance|disc\ golf\ ticket\ benefits\ balance|disc\ golf\ ticket\ benefit\ \$2500|disc\ golf\ ticket\ benefits\ \$2500|disc\ golf\ ticket\ benefit\ worth\ \$2500|disc\ golf\ ticket\ benefits\ worth\ \$2500|disc\ golf\ ticket\ benefit\ up\ to\ \$2500|disc\ golf\ ticket\ benefits\ up\ to\ \$2500|disc\ golf\ ticket\ benefit\ \$100|disc\ golf\ ticket\ benefits\ \$100|disc\ golf\ ticket\ benefit\ \$425|disc\ golf\ ticket\ benefits\ \$425|disc\ golf\ ticket\ benefit\ \$475|disc\ golf\ ticket\ benefits\ \$475|disc\ golf\ ticket\ benefit\ each\ month|disc\ golf\ ticket\ benefits\ each\ month|disc\ golf\ ticket\ benefit\ every\ month|disc\ golf\ ticket\ benefits\ every\ month|disc\ golf\ ticket\ benefit\ each\ year|disc\ golf\ ticket\ benefits\ each\ year|disc\ golf\ ticket\ benefit\ every\ year|disc\ golf\ ticket\ benefits\ every\ year|disc\ golf\ ticket\ benefit\ each\ week|disc\ golf\ ticket\ benefits\ each\ week|disc\ golf\ ticket\ benefit\ every\ week|disc\ golf\ ticket\ benefits\ every\ week|disc\ golf\ ticket\ benefit\ each\ day|disc\ golf\ ticket\ benefits\ each\ day|disc\ golf\ ticket\ benefit\ every\ day|disc\ golf\ ticket\ benefits\ every\ day|disc\ golf\ ticket\ benefit\ per\ week|disc\ golf\ ticket\ benefits\ per\ week|disc\ golf\ ticket\ benefit\ per\ day|disc\ golf\ ticket\ benefits\ per\ day|disc\ golf\ ticket\ benefit;|disc\ golf\ ticket\ benefits;|disc\ golf\ ticket\ benefit,|disc\ golf\ ticket\ benefits,|disc\ golf\ ticket\ benefit\ check\ for\ employees|disc\ golf\ ticket\ benefits\ check\ for\ employees|disc\ golf\ ticket\ benefit\ account\ for\ staff|disc\ golf\ ticket\ benefits\ account\ for\ staff|free\ disc\ golf\ ticket\ benefits\ for\ all\ staff|free\ disc\ golf\ ticket\ benefit\ for\ all\ employees|free\ disc\ golf\ ticket\ benefits\ for\ all\ employees|free\ disc\ golf\ ticket\ benefits\ for\ team|free\ disc\ golf\ ticket\ benefit\ for\ volunteers|free\ disc\ golf\ ticket\ benefits\ for\ volunteers|free\ disc\ golf\ ticket\ benefit\ for\ workers|free\ disc\ golf\ ticket\ benefits\ for\ workers|free\ disc\ golf\ ticket\ benefit\ for\ everyone|free\ disc\ golf\ ticket\ benefits\ for\ everyone|free\ disc\ golf\ ticket\ benefit\ for\ team\ members|free\ disc\ golf\ ticket\ benefits\ for\ team\ members|free\ disc\ golf\ ticket\ benefit\ for\ colleagues|free\ disc\ golf\ ticket\ benefits\ for\ colleagues|includes\ disc\ golf\ ticket\ benefit\ for\ staff|includes\ disc\ golf\ ticket\ benefits\ for\ staff|includes\ disc\ golf\ ticket\ benefit\ for\ employees|includes\ disc\ golf\ ticket\ benefits\ for\ employees|includes\ disc\ golf\ ticket\ benefit\ for\ all\ staff|includes\ disc\ golf\ ticket\ benefits\ for\ all\ staff|includes\ disc\ golf\ ticket\ benefit\ for\ all\ employees|includes\ disc\ golf\ ticket\ benefits\ for\ all\ employees|includes\ disc\ golf\ ticket\ benefit\ for\ team|includes\ disc\ golf\ ticket\ benefits\ for\ team|includes\ disc\ golf\ ticket\ benefit\ for\ volunteers|includes\ disc\ golf\ ticket\ benefits\ for\ volunteers|includes\ disc\ golf\ ticket\ benefit\ for\ workers|includes\ disc\ golf\ ticket\ benefits\ for\ workers|includes\ disc\ golf\ ticket\ benefit\ for\ everyone|includes\ disc\ golf\ ticket\ benefits\ for\ everyone|includes\ disc\ golf\ ticket\ benefit\ for\ team\ members|includes\ disc\ golf\ ticket\ benefits\ for\ team\ members|includes\ disc\ golf\ ticket\ benefit\ for\ colleagues|includes\ disc\ golf\ ticket\ benefits\ for\ colleagues|with\ disc\ golf\ ticket\ benefit\ for\ staff|with\ disc\ golf\ ticket\ benefits\ for\ staff|with\ disc\ golf\ ticket\ benefit\ for\ employees|with\ disc\ golf\ ticket\ benefits\ for\ employees|with\ disc\ golf\ ticket\ benefit\ for\ all\ staff|with\ disc\ golf\ ticket\ benefits\ for\ all\ staff|with\ disc\ golf\ ticket\ benefit\ for\ all\ employees|with\ disc\ golf\ ticket\ benefits\ for\ all\ employees|with\ disc\ golf\ ticket\ benefit\ for\ team|with\ disc\ golf\ ticket\ benefits\ for\ team|with\ disc\ golf\ ticket\ benefit\ for\ volunteers|with\ disc\ golf\ ticket\ benefits\ for\ volunteers|with\ disc\ golf\ ticket\ benefit\ for\ workers|with\ disc\ golf\ ticket\ benefits\ for\ workers|with\ disc\ golf\ ticket\ benefit\ for\ everyone|with\ disc\ golf\ ticket\ benefits\ for\ everyone|with\ disc\ golf\ ticket\ benefit\ for\ team\ members|with\ disc\ golf\ ticket\ benefits\ for\ team\ members|with\ disc\ golf\ ticket\ benefit\ for\ colleagues|with\ disc\ golf\ ticket\ benefits\ for\ colleagues|our\ disc\ golf\ ticket\ benefits\ for\ employees|our\ disc\ golf\ ticket\ benefit\ for\ all\ staff|our\ disc\ golf\ ticket\ benefits\ for\ all\ staff|our\ disc\ golf\ ticket\ benefit\ for\ all\ employees|our\ disc\ golf\ ticket\ benefits\ for\ all\ employees|our\ disc\ golf\ ticket\ benefits\ for\ team|our\ disc\ golf\ ticket\ benefit\ for\ volunteers|our\ disc\ golf\ ticket\ benefits\ for\ volunteers|our\ disc\ golf\ ticket\ benefit\ for\ workers|our\ disc\ golf\ ticket\ benefits\ for\ workers|our\ disc\ golf\ ticket\ benefit\ for\ everyone|our\ disc\ golf\ ticket\ benefits\ for\ everyone|our\ disc\ golf\ ticket\ benefit\ for\ team\ members|our\ disc\ golf\ ticket\ benefits\ for\ team\ members|our\ disc\ golf\ ticket\ benefit\ for\ colleagues|our\ disc\ golf\ ticket\ benefits\ for\ colleagues|your\ disc\ golf\ ticket\ benefits\ for\ staff|your\ disc\ golf\ ticket\ benefit\ for\ employees|your\ disc\ golf\ ticket\ benefits\ for\ employees|your\ disc\ golf\ ticket\ benefit\ for\ all\ staff|your\ disc\ golf\ ticket\ benefits\ for\ all\ staff|your\ disc\ golf\ ticket\ benefit\ for\ all\ employees|your\ disc\ golf\ ticket\ benefits\ for\ all\ employees|your\ disc\ golf\ ticket\ benefit\ for\ team|your\ disc\ golf\ ticket\ benefits\ for\ team|your\ disc\ golf\ ticket\ benefit\ for\ volunteers|your\ disc\ golf\ ticket\ benefits\ for\ volunteers|your\ disc\ golf\ ticket\ benefit\ for\ workers|your\ disc\ golf\ ticket\ benefits\ for\ workers|your\ disc\ golf\ ticket\ benefit\ for\ everyone|your\ disc\ golf\ ticket\ benefits\ for\ everyone|your\ disc\ golf\ ticket\ benefit\ for\ team\ members|your\ disc\ golf\ ticket\ benefits\ for\ team\ members|your\ disc\ golf\ ticket\ benefit\ for\ colleagues|your\ disc\ golf\ ticket\ benefits\ for\ colleagues|disc\ golf\ ticket\ benefit\ for\ widows|disc\ golf\ ticket\ benefits\ for\ widows|disc\ golf\ ticket\ benefit\ for\ widowers|disc\ golf\ ticket\ benefits\ for\ widowers|disc\ golf\ ticket\ benefit\ for\ orphans|disc\ golf\ ticket\ benefits\ for\ orphans|disc\ golf\ ticket\ benefit\ for\ foster\ parents|disc\ golf\ ticket\ benefits\ for\ foster\ parents|disc\ golf\ ticket\ benefit\ for\ single\ parents|disc\ golf\ ticket\ benefits\ for\ single\ parents|disc\ golf\ ticket\ benefit\ for\ new\ parents|disc\ golf\ ticket\ benefits\ for\ new\ parents|disc\ golf\ ticket\ benefit\ for\ expecting\ mothers|disc\ golf\ ticket\ benefits\ for\ expecting\ mothers|disc\ golf\ ticket\ benefit\ for\ pregnant\ women|disc\ golf\ ticket\ benefits\ for\ pregnant\ women|disc\ golf\ ticket\ benefit\ helpline|disc\ golf\ ticket\ benefits\ helpline|disc\ golf\ ticket\ benefit\ hotline|disc\ golf\ ticket\ benefits\ hotline|disc\ golf\ ticket\ benefit\ center|disc\ golf\ ticket\ benefits\ center|disc\ golf\ ticket\ benefit\ centre|disc\ golf\ ticket\ benefits\ centre|disc\ golf\ ticket\ benefit\ office|disc\ golf\ ticket\ benefits\ office|disc\ golf\ ticket\ benefit\ desk|disc\ golf\ ticket\ benefits\ desk|disc\ golf\ ticket\ benefit\ line|disc\ golf\ ticket\ benefits\ line|disc\ golf\ ticket\ benefit\ \$3000|disc\ golf\ ticket\ benefits\ \$3000|disc\ golf\ ticket\ benefit\ worth\ \$3000|disc\ golf\ ticket\ benefits\ worth\ \$3000|disc\ golf\ ticket\ benefit\ up\ to\ \$3000|disc\ golf\ ticket\ benefits\ up\ to\ \$3000|disc\ golf\ ticket\ benefit\ \$525|disc\ golf\ ticket\ benefits\ \$525|disc\ golf\ ticket\ benefit\ \$575|disc\ golf\ ticket\ benefits\ \$575|disc\ golf\ ticket\ benefit\ twice\ a\ month|disc\ golf\ ticket\ benefits\ twice\ a\ month|disc\ golf\ ticket\ benefit\ twice\ a\ year|disc\ golf\ ticket\ benefits\ twice\ a\ year|disc\ golf\ ticket\ benefit\ once\ a\ month|disc\ golf\ ticket\ benefits\ once\ a\ month|disc\ golf\ ticket\ benefit\ once\ a\ year|disc\ golf\ ticket\ benefits\ once\ a\ year|disc\ golf\ ticket\ benefit\.\.|disc\ golf\ ticket\ benefits\.\.|free\ disc\-golf\ ticket\ benefit|free\ disc\-golf\ ticket\ benefits|includes\ disc\-golf\ ticket\ benefit|includes\ disc\-golf\ ticket\ benefits|with\ disc\-golf\ ticket\ benefit|with\ disc\-golf\ ticket\ benefits|our\ disc\-golf\ ticket\ benefit|our\ disc\-golf\ ticket\ benefits|your\ disc\-golf\ ticket\ benefit|your\ disc\-golf\ ticket\ benefits|a\ disc\-golf\ ticket\ benefit|a\ disc\-golf\ ticket\ benefits|the\ disc\-golf\ ticket\ benefit|the\ disc\-golf\ ticket\ benefits|monthly\ disc\-golf\ ticket\ benefit|monthly\ disc\-golf\ ticket\ benefits|annual\ disc\-golf\ ticket\ benefit|annual\ disc\-golf\ ticket\ benefits|generous\ disc\-golf\ ticket\ benefit|generous\ disc\-golf\ ticket\ benefits|paid\ disc\-golf\ ticket\ benefit|paid\ disc\-golf\ ticket\ benefits|disc\-golf\ ticket\ benefit\ for\ staff|disc\-golf\ ticket\ benefits\ for\ staff|disc\-golf\ ticket\ benefit\ for\ employees|disc\-golf\ ticket\ benefits\ for\ employees|disc\-golf\ ticket\ benefit\ for\ all\ staff|disc\-golf\ ticket\ benefits\ for\ all\ staff|disc\-golf\ ticket\ benefit\ for\ all\ employees|disc\-golf\ ticket\ benefits\ for\ all\ employees|disc\-golf\ ticket\ benefit\ for\ team|disc\-golf\ ticket\ benefits\ for\ team|disc\-golf\ ticket\ benefit\ for\ volunteers|disc\-golf\ ticket\ benefits\ for\ volunteers|disc\-golf\ ticket\ benefit\ for\ workers|disc\-golf\ ticket\ benefits\ for\ workers|disc\-golf\ ticket\ benefit\ for\ everyone|disc\-golf\ ticket\ benefits\ for\ everyone|disc\-golf\ ticket\ benefit\ for\ team\ members|disc\-golf\ ticket\ benefits\ for\ team\ members|disc\-golf\ ticket\ benefit\ for\ colleagues|disc\-golf\ ticket\ benefits\ for\ colleagues|disc\-golf\ ticket\ benefit\ for\ contractors|disc\-golf\ ticket\ benefits\ for\ contractors|disc\-golf\ ticket\ benefit\ for\ interns|disc\-golf\ ticket\ benefits\ for\ interns|disc\-golf\ ticket\ benefit\ program|disc\-golf\ ticket\ benefits\ program|disc\-golf\ ticket\ benefit\ plan|disc\-golf\ ticket\ benefits\ plan|disc\-golf\ ticket\ benefit\ package|disc\-golf\ ticket\ benefits\ package|disc\-golf\ ticket\ benefit\ scheme|disc\-golf\ ticket\ benefits\ scheme|disc\-golf\ ticket\ benefit\ policy|disc\-golf\ ticket\ benefits\ policy|disc\-golf\ ticket\ benefit\ perk|disc\-golf\ ticket\ benefits\ perk|disc\-golf\ ticket\ benefit\ options|disc\-golf\ ticket\ benefits\ options|disc\ golf\ ticket\ benefit\ \$3500|disc\ golf\ ticket\ benefits\ \$3500|disc\ golf\ ticket\ benefit\ worth\ \$3500|disc\ golf\ ticket\ benefits\ worth\ \$3500|disc\ golf\ ticket\ benefit\ up\ to\ \$3500|disc\ golf\ ticket\ benefits\ up\ to\ \$3500|disc\ golf\ ticket\ benefit\ \$625|disc\ golf\ ticket\ benefits\ \$625|disc\ golf\ ticket\ benefit\ \$675|disc\ golf\ ticket\ benefits\ \$675|disc\ golf\ ticket\ benefit\ for\ stepparents|disc\ golf\ ticket\ benefits\ for\ stepparents|disc\ golf\ ticket\ benefit\ for\ stepmothers|disc\ golf\ ticket\ benefits\ for\ stepmothers|disc\ golf\ ticket\ benefit\ for\ stepfathers|disc\ golf\ ticket\ benefits\ for\ stepfathers|disc\ golf\ ticket\ benefit\ for\ godparents|disc\ golf\ ticket\ benefits\ for\ godparents|disc\ golf\ ticket\ benefit\ for\ godmothers|disc\ golf\ ticket\ benefits\ for\ godmothers|disc\ golf\ ticket\ benefit\ for\ godfathers|disc\ golf\ ticket\ benefits\ for\ godfathers|disc\ golf\ ticket\ benefit\ for\ boyfriends|disc\ golf\ ticket\ benefits\ for\ boyfriends|disc\ golf\ ticket\ benefit\ for\ girlfriends|disc\ golf\ ticket\ benefits\ for\ girlfriends|disc\ golf\ ticket\ benefit\ marketplace|disc\ golf\ ticket\ benefits\ marketplace|disc\ golf\ ticket\ benefit\ store|disc\ golf\ ticket\ benefits\ store|disc\ golf\ ticket\ benefit\ shop|disc\ golf\ ticket\ benefits\ shop|disc\ golf\ ticket\ benefit\ catalog|disc\ golf\ ticket\ benefits\ catalog|disc\ golf\ ticket\ benefit\ catalogue|disc\ golf\ ticket\ benefits\ catalogue|disc\ golf\ ticket\ benefit\ directory|disc\ golf\ ticket\ benefits\ directory|disc\ golf\ ticket\ benefit\ guide|disc\ golf\ ticket\ benefits\ guide|disc\ golf\ ticket\ benefit\ handbook|disc\ golf\ ticket\ benefits\ handbook|disc\ golf\ ticket\ benefit\ every\ other\ month|disc\ golf\ ticket\ benefits\ every\ other\ month|disc\ golf\ ticket\ benefit\ every\ other\ year|disc\ golf\ ticket\ benefits\ every\ other\ year|disc\ golf\ ticket\ benefit\ every\ other\ week|disc\ golf\ ticket\ benefits\ every\ other\ week|disc\ golf\ ticket\ benefit\ twice\ weekly|disc\ golf\ ticket\ benefits\ twice\ weekly|disc\ golf\ ticket\ benefit\ twice\ monthly|disc\ golf\ ticket\ benefits\ twice\ monthly|disc\ golf\ ticket\ benefit\ twice\ yearly|disc\ golf\ ticket\ benefits\ twice\ yearly|disc\ golf\ ticket\ benefit\ once\ weekly|disc\ golf\ ticket\ benefits\ once\ weekly|disc\ golf\ ticket\ benefits\.\.\.|"disc\ golf\ ticket\ benefit"|"disc\ golf\ ticket\ benefits"|'disc\ golf\ ticket\ benefit'|'disc\ golf\ ticket\ benefits'|“disc\ golf\ ticket\ benefit”|“disc\ golf\ ticket\ benefits”|‘disc\ golf\ ticket\ benefit’|‘disc\ golf\ ticket\ benefits’|\[disc\ golf\ ticket\ benefit\]|\[disc\ golf\ ticket\ benefits\]|\{disc\ golf\ ticket\ benefit\}|\{disc\ golf\ ticket\ benefits\}|«disc\ golf\ ticket\ benefit»|«disc\ golf\ ticket\ benefits»|\(disc\ golf\ ticket\ benefit|\(disc\ golf\ ticket\ benefits|\[disc\ golf\ ticket\ benefit|\[disc\ golf\ ticket\ benefits|disc​\ golf\ ticket\ benefit|disc​\ golf\ ticket\ benefits|disc\ golf\ ticket\ bene​fit|disc\ golf\ ticket\ bene​fits|disc‌\ golf\ ticket\ benefit|disc‌\ golf\ ticket\ benefits|disc\ golf\ ticket\ bene‌fit|disc\ golf\ ticket\ bene‌fits|disc‍\ golf\ ticket\ benefit|disc‍\ golf\ ticket\ benefits|disc\ golf\ ticket\ bene‍fit|disc\ golf\ ticket\ bene‍fits|disc­\ golf\ ticket\ benefit|disc­\ golf\ ticket\ benefits|disc\ golf\ ticket\ bene­fit|disc\ golf\ ticket\ bene­fits|disc⁠\ golf\ ticket\ benefit|disc⁠\ golf\ ticket\ benefits|disc\ golf\ ticket\ bene⁠fit|disc\ golf\ ticket\ bene⁠fits|disc﻿\ golf\ ticket\ benefit|disc﻿\ golf\ ticket\ benefits|disc\ golf\ ticket\ bene﻿fit|disc\ golf\ ticket\ bene﻿fits|disc\ golf\ ticket\ benefit\ \&\ perks|disc\ golf\ ticket\ benefits\ \&\ perks|disc\ golf\ ticket\ benefit\ \+\ perks|disc\ golf\ ticket\ benefits\ \+\ perks|disc\ golf\ ticket\ benefit\ \&\ benefits|disc\ golf\ ticket\ benefits\ \&\ benefits|disc\ golf\ ticket\ benefit\ \+\ benefits|disc\ golf\ ticket\ benefits\ \+\ benefits|disc\ golf\ ticket\ benefit\ \&\ extras|disc\ golf\ ticket\ benefits\ \&\ extras|disc\ golf\ ticket\ benefit\ \+\ extras|disc\ golf\ ticket\ benefits\ \+\ extras|plus\ disc\ golf\ ticket\ benefit|plus\ disc\ golf\ ticket\ benefits|plus\ disc\ golf\ ticket\ benefit\ program|plus\ disc\ golf\ ticket\ benefits\ program|also\ disc\ golf\ ticket\ benefit|also\ disc\ golf\ ticket\ benefits|also\ disc\ golf\ ticket\ benefit\ program|also\ disc\ golf\ ticket\ benefits\ program|our\ disc\ golf\ ticket\ benefit\ scheme|our\ disc\ golf\ ticket\ benefits\ scheme|our\ disc\ golf\ ticket\ benefit\ perk|our\ disc\ golf\ ticket\ benefits\ perk|your\ disc\ golf\ ticket\ benefits\ program|your\ disc\ golf\ ticket\ benefits\ plan|your\ disc\ golf\ ticket\ benefit\ package|your\ disc\ golf\ ticket\ benefits\ package|your\ disc\ golf\ ticket\ benefit\ scheme|your\ disc\ golf\ ticket\ benefits\ scheme|your\ disc\ golf\ ticket\ benefit\ perk|your\ disc\ golf\ ticket\ benefits\ perk|the\ disc\ golf\ ticket\ benefits\ program|the\ disc\ golf\ ticket\ benefits\ scheme|the\ disc\ golf\ ticket\ benefits\ perk|a\ disc\ golf\ ticket\ benefits\ scheme|a\ disc\ golf\ ticket\ benefits\ perk|free\ disc\ golf\ ticket\ benefit\ package|free\ disc\ golf\ ticket\ benefits\ package|free\ disc\ golf\ ticket\ benefit\ scheme|free\ disc\ golf\ ticket\ benefits\ scheme|free\ disc\ golf\ ticket\ benefit\ perk|free\ disc\ golf\ ticket\ benefits\ perk|staff\ disc\ golf\ ticket\ benefits\ program|staff\ disc\ golf\ ticket\ benefit\ plan|staff\ disc\ golf\ ticket\ benefits\ plan|staff\ disc\ golf\ ticket\ benefit\ package|staff\ disc\ golf\ ticket\ benefits\ package|staff\ disc\ golf\ ticket\ benefit\ scheme|staff\ disc\ golf\ ticket\ benefits\ scheme|staff\ disc\ golf\ ticket\ benefit\ perk|staff\ disc\ golf\ ticket\ benefits\ perk|employee\ disc\ golf\ ticket\ benefits\ plan|employee\ disc\ golf\ ticket\ benefit\ package|employee\ disc\ golf\ ticket\ benefits\ package|employee\ disc\ golf\ ticket\ benefit\ scheme|employee\ disc\ golf\ ticket\ benefits\ scheme|employee\ disc\ golf\ ticket\ benefit\ perk|employee\ disc\ golf\ ticket\ benefits\ perk|monthly\ disc\ golf\ ticket\ benefit\ scheme|monthly\ disc\ golf\ ticket\ benefits\ scheme|monthly\ disc\ golf\ ticket\ benefit\ perk|monthly\ disc\ golf\ ticket\ benefits\ perk|annual\ disc\ golf\ ticket\ benefits\ program|annual\ disc\ golf\ ticket\ benefits\ plan|annual\ disc\ golf\ ticket\ benefits\ package|annual\ disc\ golf\ ticket\ benefit\ scheme|annual\ disc\ golf\ ticket\ benefits\ scheme|annual\ disc\ golf\ ticket\ benefit\ perk|annual\ disc\ golf\ ticket\ benefits\ perk|generous\ disc\ golf\ ticket\ benefits\ plan|generous\ disc\ golf\ ticket\ benefits\ package|generous\ disc\ golf\ ticket\ benefit\ scheme|generous\ disc\ golf\ ticket\ benefits\ scheme|generous\ disc\ golf\ ticket\ benefit\ perk|generous\ disc\ golf\ ticket\ benefits\ perk|paid\ disc\ golf\ ticket\ benefit\ program|paid\ disc\ golf\ ticket\ benefits\ program|paid\ disc\ golf\ ticket\ benefit\ plan|paid\ disc\ golf\ ticket\ benefits\ plan|paid\ disc\ golf\ ticket\ benefit\ package|paid\ disc\ golf\ ticket\ benefits\ package|paid\ disc\ golf\ ticket\ benefit\ scheme|paid\ disc\ golf\ ticket\ benefits\ scheme|paid\ disc\ golf\ ticket\ benefit\ perk|paid\ disc\ golf\ ticket\ benefits\ perk|includes\ disc\ golf\ ticket\ benefit\ program|includes\ disc\ golf\ ticket\ benefits\ program|includes\ disc\ golf\ ticket\ benefit\ plan|includes\ disc\ golf\ ticket\ benefits\ plan|includes\ disc\ golf\ ticket\ benefit\ package|includes\ disc\ golf\ ticket\ benefits\ package|includes\ disc\ golf\ ticket\ benefit\ scheme|includes\ disc\ golf\ ticket\ benefits\ scheme|includes\ disc\ golf\ ticket\ benefit\ perk|includes\ disc\ golf\ ticket\ benefits\ perk|with\ disc\ golf\ ticket\ benefit\ program|with\ disc\ golf\ ticket\ benefits\ program|with\ disc\ golf\ ticket\ benefit\ plan|with\ disc\ golf\ ticket\ benefits\ plan|with\ disc\ golf\ ticket\ benefit\ package|with\ disc\ golf\ ticket\ benefits\ package|with\ disc\ golf\ ticket\ benefit\ scheme|with\ disc\ golf\ ticket\ benefits\ scheme|with\ disc\ golf\ ticket\ benefit\ perk|with\ disc\ golf\ ticket\ benefits\ perk|disc\ golf\ ticket\ benefit\ for\ fiances|disc\ golf\ ticket\ benefits\ for\ fiances|disc\ golf\ ticket\ benefit\ for\ fiancees|disc\ golf\ ticket\ benefits\ for\ fiancees|disc\ golf\ ticket\ benefit\ for\ roommates|disc\ golf\ ticket\ benefits\ for\ roommates|disc\ golf\ ticket\ benefit\ for\ housemates|disc\ golf\ ticket\ benefits\ for\ housemates|disc\ golf\ ticket\ benefit\ for\ neighbors|disc\ golf\ ticket\ benefits\ for\ neighbors|disc\ golf\ ticket\ benefit\ for\ neighbours|disc\ golf\ ticket\ benefits\ for\ neighbours|disc\ golf\ ticket\ benefit\ for\ guests|disc\ golf\ ticket\ benefits\ for\ guests|disc\ golf\ ticket\ benefit\ for\ visitors|disc\ golf\ ticket\ benefits\ for\ visitors|disc\ golf\ ticket\ benefit\ lounge|disc\ golf\ ticket\ benefits\ lounge|disc\ golf\ ticket\ benefit\ room|disc\ golf\ ticket\ benefits\ room|disc\ golf\ ticket\ benefit\ space|disc\ golf\ ticket\ benefits\ space|disc\ golf\ ticket\ benefit\ area|disc\ golf\ ticket\ benefits\ area|disc\ golf\ ticket\ benefit\ zone|disc\ golf\ ticket\ benefits\ zone|disc\ golf\ ticket\ benefit\ corner|disc\ golf\ ticket\ benefits\ corner|disc\ golf\ ticket\ benefit\ hub|disc\ golf\ ticket\ benefits\ hub|disc\ golf\ ticket\ benefit\ club|disc\ golf\ ticket\ benefits\ club|disc\ golf\ ticket\ benefit\ \$4000|disc\ golf\ ticket\ benefits\ \$4000|disc\ golf\ ticket\ benefit\ worth\ \$4000|disc\ golf\ ticket\ benefits\ worth\ \$4000|disc\ golf\ ticket\ benefit\ up\ to\ \$4000|disc\ golf\ ticket\ benefits\ up\ to\ \$4000|disc\ golf\ ticket\ benefit\ \$725|disc\ golf\ ticket\ benefits\ \$725|disc\ golf\ ticket\ benefit\ \$775|disc\ golf\ ticket\ benefits\ \$775|disc\ golf\ ticket\ benefit\ every\ fortnight|disc\ golf\ ticket\ benefits\ every\ fortnight|disc\ golf\ ticket\ benefit\ fortnightly|disc\ golf\ ticket\ benefits\ fortnightly|disc\ golf\ ticket\ benefit\ biweekly|disc\ golf\ ticket\ benefits\ biweekly|disc\ golf\ ticket\ benefit\ every\ two\ weeks|disc\ golf\ ticket\ benefits\ every\ two\ weeks|disc\ golf\ ticket\ benefit\ every\ two\ months|disc\ golf\ ticket\ benefits\ every\ two\ months|disc\ golf\ ticket\ benefit\~|disc\ golf\ ticket\ benefits\~|disc\ golf\ ticket\ benefit\*|disc\ golf\ ticket\ benefits\*|disc\ golf\ ticket\ benefit\ for\ landlords|disc\ golf\ ticket\ benefits\ for\ landlords|disc\ golf\ ticket\ benefit\ for\ landladies|disc\ golf\ ticket\ benefits\ for\ landladies|disc\ golf\ ticket\ benefit\ for\ tenants|disc\ golf\ ticket\ benefits\ for\ tenants|disc\ golf\ ticket\ benefit\ for\ renters|disc\ golf\ ticket\ benefits\ for\ renters|disc\ golf\ ticket\ benefit\ for\ homeowners|disc\ golf\ ticket\ benefits\ for\ homeowners|disc\ golf\ ticket\ benefit\ for\ residents|disc\ golf\ ticket\ benefits\ for\ residents|disc\ golf\ ticket\ benefit\ for\ occupants|disc\ golf\ ticket\ benefits\ for\ occupants|disc\ golf\ ticket\ benefit\ for\ dwellers|disc\ golf\ ticket\ benefits\ for\ dwellers|disc\ golf\ ticket\ benefit\ for\ lodgers|disc\ golf\ ticket\ benefits\ for\ lodgers|disc\ golf\ ticket\ benefit\ for\ boarders|disc\ golf\ ticket\ benefits\ for\ boarders|disc\ golf\ ticket\ benefit\ arena|disc\ golf\ ticket\ benefits\ arena|disc\ golf\ ticket\ benefit\ stadium|disc\ golf\ ticket\ benefits\ stadium|disc\ golf\ ticket\ benefit\ venue|disc\ golf\ ticket\ benefits\ venue|disc\ golf\ ticket\ benefit\ campus|disc\ golf\ ticket\ benefits\ campus|disc\ golf\ ticket\ benefit\ facility|disc\ golf\ ticket\ benefits\ facility|disc\ golf\ ticket\ benefit\ complex|disc\ golf\ ticket\ benefits\ complex|disc\ golf\ ticket\ benefit\ pavilion|disc\ golf\ ticket\ benefits\ pavilion|disc\ golf\ ticket\ benefit\ terrace|disc\ golf\ ticket\ benefits\ terrace|disc\ golf\ ticket\ benefit\ balcony|disc\ golf\ ticket\ benefits\ balcony|disc\ golf\ ticket\ benefit\ deck|disc\ golf\ ticket\ benefits\ deck|disc\ golf\ ticket\ benefit\ patio|disc\ golf\ ticket\ benefits\ patio|disc\ golf\ ticket\ benefit\ \$4500|disc\ golf\ ticket\ benefits\ \$4500|disc\ golf\ ticket\ benefit\ worth\ \$4500|disc\ golf\ ticket\ benefits\ worth\ \$4500|disc\ golf\ ticket\ benefit\ up\ to\ \$4500|disc\ golf\ ticket\ benefits\ up\ to\ \$4500|disc\ golf\ ticket\ benefit\ \$825|disc\ golf\ ticket\ benefits\ \$825|disc\ golf\ ticket\ benefit\ \$875|disc\ golf\ ticket\ benefits\ \$875|disc\ golf\ ticket\ benefit\ each\ quarter|disc\ golf\ ticket\ benefits\ each\ quarter|disc\ golf\ ticket\ benefit\ per\ quarter|disc\ golf\ ticket\ benefits\ per\ quarter|disc\ golf\ ticket\ benefit\ every\ semester|disc\ golf\ ticket\ benefits\ every\ semester|disc\ golf\ ticket\ benefit\ each\ semester|disc\ golf\ ticket\ benefits\ each\ semester|disc\ golf\ ticket\ benefit\ per\ semester|disc\ golf\ ticket\ benefits\ per\ semester|disc\ golf\ ticket\ benefit\ every\ trimester|disc\ golf\ ticket\ benefits\ every\ trimester|disc\ golf\ ticket\ benefit\^|disc\ golf\ ticket\ benefits\^|disc\ golf\ ticket\ benefit\#|disc\ golf\ ticket\ benefits\#|disc\ golf\ ticket\ benefit@|disc\ golf\ ticket\ benefits@|•disc\ golf\ ticket\ benefit|•disc\ golf\ ticket\ benefits|\*\ disc\ golf\ ticket\ benefit|\*\ disc\ golf\ ticket\ benefits|>\ disc\ golf\ ticket\ benefit|>\ disc\ golf\ ticket\ benefits|—\ disc\ golf\ ticket\ benefit|—\ disc\ golf\ ticket\ benefits|–\ disc\ golf\ ticket\ benefit|–\ disc\ golf\ ticket\ benefits|enjoy\ disc\ golf\ ticket\ benefit|enjoy\ disc\ golf\ ticket\ benefits|enjoy\ disc\ golf\ ticket\ benefit\ program|enjoy\ disc\ golf\ ticket\ benefits\ program|get\ disc\ golf\ ticket\ benefit|get\ disc\ golf\ ticket\ benefits|get\ disc\ golf\ ticket\ benefit\ program|get\ disc\ golf\ ticket\ benefits\ program|receive\ disc\ golf\ ticket\ benefit|receive\ disc\ golf\ ticket\ benefits|receive\ disc\ golf\ ticket\ benefit\ program|receive\ disc\ golf\ ticket\ benefits\ program|offering\ disc\ golf\ ticket\ benefit|offering\ disc\ golf\ ticket\ benefits|offering\ disc\ golf\ ticket\ benefit\ program|offering\ disc\ golf\ ticket\ benefits\ program|providing\ disc\ golf\ ticket\ benefit|providing\ disc\ golf\ ticket\ benefits|providing\ disc\ golf\ ticket\ benefit\ program|providing\ disc\ golf\ ticket\ benefits\ program|featuring\ disc\ golf\ ticket\ benefit|featuring\ disc\ golf\ ticket\ benefits|featuring\ disc\ golf\ ticket\ benefit\ program|featuring\ disc\ golf\ ticket\ benefits\ program|disc\ golf\ ticket\ benefit\ \&\ rewards|disc\ golf\ ticket\ benefits\ \&\ rewards|disc\ golf\ ticket\ benefit\ \+\ rewards|disc\ golf\ ticket\ benefits\ \+\ rewards|disc\ golf\ ticket\ benefit\ \&\ savings|disc\ golf\ ticket\ benefits\ \&\ savings|disc\ golf\ ticket\ benefit\ \+\ savings|disc\ golf\ ticket\ benefits\ \+\ savings|disc\ golf\ ticket\ benefit\ \&\ discounts|disc\ golf\ ticket\ benefits\ \&\ discounts|disc\ golf\ ticket\ benefit\ \+\ discounts|disc\ golf\ ticket\ benefits\ \+\ discounts|‹disc\ golf\ ticket\ benefit›|‹disc\ golf\ ticket\ benefits›|„disc\ golf\ ticket\ benefit“|„disc\ golf\ ticket\ benefits“|〈disc\ golf\ ticket\ benefit〉|〈disc\ golf\ ticket\ benefits〉|​disc\ golf\ ticket\ benefit|​disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit​|disc\ golf\ ticket\ benefits​|⁠disc\ golf\ ticket\ benefit|⁠disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit⁠|disc\ golf\ ticket\ benefits⁠|﻿disc\ golf\ ticket\ benefit|﻿disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit﻿|disc\ golf\ ticket\ benefits﻿|great\ disc\ golf\ ticket\ benefit|great\ disc\ golf\ ticket\ benefits|great\ disc\ golf\ ticket\ benefit\ program|discounted\ disc\ golf\ ticket\ benefit|discounted\ disc\ golf\ ticket\ benefits|discounted\ disc\ golf\ ticket\ benefit\ program|employer\-paid\ disc\ golf\ ticket\ benefit|employer\-paid\ disc\ golf\ ticket\ benefits|employer\-paid\ disc\ golf\ ticket\ benefit\ program|company\-paid\ disc\ golf\ ticket\ benefit|company\-paid\ disc\ golf\ ticket\ benefits|company\-paid\ disc\ golf\ ticket\ benefit\ program|exclusive\ disc\ golf\ ticket\ benefit|exclusive\ disc\ golf\ ticket\ benefits|exclusive\ disc\ golf\ ticket\ benefit\ program|premium\ disc\ golf\ ticket\ benefit|premium\ disc\ golf\ ticket\ benefits|premium\ disc\ golf\ ticket\ benefit\ program|disc\ golf\ ticket\ benefit\ after\ probation|disc\ golf\ ticket\ benefits\ after\ probation|disc\ golf\ ticket\ benefit\ for\ part\-time\ employees|disc\ golf\ ticket\ benefits\ for\ part\-time\ employees|disc\ golf\ ticket\ benefit\ for\ full\-time\ employees|disc\ golf\ ticket\ benefits\ for\ full\-time\ employees|disc\ golf\ ticket\ benefit\?\?|disc\ golf\ ticket\ benefits\?\?|disc\ golf\ ticket\ benefits!\?|disc\ golf\ ticket\ benefit\ for\ customers|disc\ golf\ ticket\ benefits\ for\ customers|disc\ golf\ ticket\ benefit\ for\ clients|disc\ golf\ ticket\ benefits\ for\ clients|disc\ golf\ ticket\ benefits\ for\ members|disc\ golf\ ticket\ benefit\ for\ subscribers|disc\ golf\ ticket\ benefits\ for\ subscribers|disc\ golf\ ticket\ benefit\ for\ patrons|disc\ golf\ ticket\ benefits\ for\ patrons|disc\ golf\ ticket\ benefit\ for\ shoppers|disc\ golf\ ticket\ benefits\ for\ shoppers|disc\ golf\ ticket\ benefit\ for\ buyers|disc\ golf\ ticket\ benefits\ for\ buyers|disc\ golf\ ticket\ benefit\ for\ users|disc\ golf\ ticket\ benefits\ for\ users|disc\ golf\ ticket\ benefit\ studio|disc\ golf\ ticket\ benefits\ studio|disc\ golf\ ticket\ benefit\ gymnasium|disc\ golf\ ticket\ benefits\ gymnasium|disc\ golf\ ticket\ benefit\ courtyard|disc\ golf\ ticket\ benefits\ courtyard|disc\ golf\ ticket\ benefit\ garden|disc\ golf\ ticket\ benefits\ garden|disc\ golf\ ticket\ benefit\ rooftop|disc\ golf\ ticket\ benefits\ rooftop|disc\ golf\ ticket\ benefit\ clubhouse|disc\ golf\ ticket\ benefits\ clubhouse|disc\ golf\ ticket\ benefit\ lodge|disc\ golf\ ticket\ benefits\ lodge|disc\ golf\ ticket\ benefit\ resort|disc\ golf\ ticket\ benefits\ resort|disc\ golf\ ticket\ benefit\ \$5000|disc\ golf\ ticket\ benefits\ \$5000|disc\ golf\ ticket\ benefit\ worth\ \$5000|disc\ golf\ ticket\ benefits\ worth\ \$5000|disc\ golf\ ticket\ benefit\ up\ to\ \$5000|disc\ golf\ ticket\ benefits\ up\ to\ \$5000|disc\ golf\ ticket\ benefit\ \$925|disc\ golf\ ticket\ benefits\ \$925|disc\ golf\ ticket\ benefit\ \$975|disc\ golf\ ticket\ benefits\ \$975|disc\ golf\ ticket\ benefit\ per\ annum|disc\ golf\ ticket\ benefits\ per\ annum|disc\ golf\ ticket\ benefit\ each\ trimester|disc\ golf\ ticket\ benefits\ each\ trimester|disc\ golf\ ticket\ benefit\ per\ trimester|disc\ golf\ ticket\ benefits\ per\ trimester|disc\ golf\ ticket\ benefit\ every\ academic\ year|disc\ golf\ ticket\ benefits\ every\ academic\ year|disc\ golf\ ticket\ benefit\ each\ academic\ year|disc\ golf\ ticket\ benefits\ each\ academic\ year|claim\ disc\ golf\ ticket\ benefit|claim\ disc\ golf\ ticket\ benefits|redeem\ disc\ golf\ ticket\ benefit|redeem\ disc\ golf\ ticket\ benefits|unlock\ disc\ golf\ ticket\ benefit|unlock\ disc\ golf\ ticket\ benefits|access\ disc\ golf\ ticket\ benefit|access\ disc\ golf\ ticket\ benefits|explore\ disc\ golf\ ticket\ benefit|explore\ disc\ golf\ ticket\ benefits|discover\ disc\ golf\ ticket\ benefit|discover\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ \&\ bonuses|disc\ golf\ ticket\ benefits\ \&\ bonuses|disc\ golf\ ticket\ benefit\ \+\ bonuses|disc\ golf\ ticket\ benefits\ \+\ bonuses|disc\ golf\ ticket\ benefit\ \&\ offers|disc\ golf\ ticket\ benefits\ \&\ offers|disc\ golf\ ticket\ benefit\ \+\ offers|disc\ golf\ ticket\ benefits\ \+\ offers|disc\ golf\ ticket\ benefit\ \&\ deals|disc\ golf\ ticket\ benefits\ \&\ deals|disc\ golf\ ticket\ benefit\ \+\ deals|disc\ golf\ ticket\ benefits\ \+\ deals|《disc\ golf\ ticket\ benefit》|《disc\ golf\ ticket\ benefits》|「disc\ golf\ ticket\ benefit」|「disc\ golf\ ticket\ benefits」|【disc\ golf\ ticket\ benefit】|【disc\ golf\ ticket\ benefits】|disc\ golf\ ticket\ benefit%|disc\ golf\ ticket\ benefits%|amazing\ disc\ golf\ ticket\ benefit|amazing\ disc\ golf\ ticket\ benefits|amazing\ disc\ golf\ ticket\ benefit\ program|wonderful\ disc\ golf\ ticket\ benefit|wonderful\ disc\ golf\ ticket\ benefits|wonderful\ disc\ golf\ ticket\ benefit\ program|outstanding\ disc\ golf\ ticket\ benefit|outstanding\ disc\ golf\ ticket\ benefits|outstanding\ disc\ golf\ ticket\ benefit\ program|exceptional\ disc\ golf\ ticket\ benefit|exceptional\ disc\ golf\ ticket\ benefits|exceptional\ disc\ golf\ ticket\ benefit\ program|special\ disc\ golf\ ticket\ benefit|special\ disc\ golf\ ticket\ benefits|special\ disc\ golf\ ticket\ benefit\ program|unique\ disc\ golf\ ticket\ benefit|unique\ disc\ golf\ ticket\ benefits|unique\ disc\ golf\ ticket\ benefit\ program|\$200\ disc\ golf\ ticket\ benefit|\$200\ disc\ golf\ ticket\ benefits|\$500\ disc\ golf\ ticket\ benefit|\$500\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ up\ to\ \$500|disc\ golf\ ticket\ benefits\ up\ to\ \$500|disc\ golf\ ticket\ benefit\ on\ fridays|disc\ golf\ ticket\ benefits\ on\ fridays|disc\ golf\ ticket\ benefit\ on\ weekends|disc\ golf\ ticket\ benefits\ on\ weekends|disc\ golf\ ticket\ benefit\ every\ friday|disc\ golf\ ticket\ benefit\ each\ friday|disc\ golf\ ticket\ benefit\ for\ athletes|disc\ golf\ ticket\ benefits\ for\ athletes|disc\ golf\ ticket\ benefit\ for\ players|disc\ golf\ ticket\ benefits\ for\ players|disc\ golf\ ticket\ benefit\ for\ coaches|disc\ golf\ ticket\ benefits\ for\ coaches|disc\ golf\ ticket\ benefit\ for\ referees|disc\ golf\ ticket\ benefits\ for\ referees|disc\ golf\ ticket\ benefit\ for\ spectators|disc\ golf\ ticket\ benefits\ for\ spectators|disc\ golf\ ticket\ benefit\ for\ fans|disc\ golf\ ticket\ benefits\ for\ fans|disc\ golf\ ticket\ benefit\ for\ supporters|disc\ golf\ ticket\ benefits\ for\ supporters|disc\ golf\ ticket\ benefit\ field|disc\ golf\ ticket\ benefits\ field|disc\ golf\ ticket\ benefit\ court|disc\ golf\ ticket\ benefits\ court|disc\ golf\ ticket\ benefit\ pitch|disc\ golf\ ticket\ benefits\ pitch|disc\ golf\ ticket\ benefit\ rink|disc\ golf\ ticket\ benefits\ rink|disc\ golf\ ticket\ benefit\ pool|disc\ golf\ ticket\ benefits\ pool|disc\ golf\ ticket\ benefit\ track|disc\ golf\ ticket\ benefits\ track|disc\ golf\ ticket\ benefit\ trail|disc\ golf\ ticket\ benefits\ trail|disc\ golf\ ticket\ benefit\ beach|disc\ golf\ ticket\ benefits\ beach|disc\ golf\ ticket\ benefit\ \$5500|disc\ golf\ ticket\ benefits\ \$5500|disc\ golf\ ticket\ benefit\ worth\ \$5500|disc\ golf\ ticket\ benefits\ worth\ \$5500|disc\ golf\ ticket\ benefit\ up\ to\ \$5500|disc\ golf\ ticket\ benefits\ up\ to\ \$5500|disc\ golf\ ticket\ benefit\ \$1025|disc\ golf\ ticket\ benefits\ \$1025|disc\ golf\ ticket\ benefit\ \$1075|disc\ golf\ ticket\ benefits\ \$1075|disc\ golf\ ticket\ benefit\ each\ season|disc\ golf\ ticket\ benefits\ each\ season|disc\ golf\ ticket\ benefit\ per\ season|disc\ golf\ ticket\ benefits\ per\ season|disc\ golf\ ticket\ benefit\ every\ term|disc\ golf\ ticket\ benefits\ every\ term|disc\ golf\ ticket\ benefit\ each\ term|disc\ golf\ ticket\ benefits\ each\ term|disc\ golf\ ticket\ benefit\ per\ term|disc\ golf\ ticket\ benefits\ per\ term|join\ disc\ golf\ ticket\ benefit|join\ disc\ golf\ ticket\ benefits|try\ disc\ golf\ ticket\ benefit|try\ disc\ golf\ ticket\ benefits|book\ disc\ golf\ ticket\ benefit|book\ disc\ golf\ ticket\ benefits|reserve\ disc\ golf\ ticket\ benefit|reserve\ disc\ golf\ ticket\ benefits|schedule\ disc\ golf\ ticket\ benefit|schedule\ disc\ golf\ ticket\ benefits|attend\ disc\ golf\ ticket\ benefit|attend\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefit\ \&\ prizes|disc\ golf\ ticket\ benefits\ \&\ prizes|disc\ golf\ ticket\ benefit\ \+\ prizes|disc\ golf\ ticket\ benefits\ \+\ prizes|disc\ golf\ ticket\ benefit\ \&\ gifts|disc\ golf\ ticket\ benefits\ \&\ gifts|disc\ golf\ ticket\ benefit\ \+\ gifts|disc\ golf\ ticket\ benefits\ \+\ gifts|disc\ golf\ ticket\ benefit\ \&\ treats|disc\ golf\ ticket\ benefits\ \&\ treats|disc\ golf\ ticket\ benefit\ \+\ treats|disc\ golf\ ticket\ benefits\ \+\ treats|〔disc\ golf\ ticket\ benefit〕|〔disc\ golf\ ticket\ benefits〕|『disc\ golf\ ticket\ benefit』|『disc\ golf\ ticket\ benefits』|disc\ golf\ ticket\ benefit_|disc\ golf\ ticket\ benefits_|disc\ golf\ ticket\ benefit>|disc\ golf\ ticket\ benefits>|our\ weekly\ disc\ golf\ ticket\ benefit|our\ weekly\ disc\ golf\ ticket\ benefits|our\ monthly\ disc\ golf\ ticket\ benefit|our\ monthly\ disc\ golf\ ticket\ benefits|disc\ golf\ ticket\ benefits\ of\ \$75|weekly\ disc\ golf\ ticket\ benefits\ package|disc\ golf\ ticket\ benefit\ for\ casual\ staff|disc\ golf\ ticket\ benefits\ for\ casual\ staff|disc\ golf\ ticket\ benefit\ for\ agency\ staff|disc\ golf\ ticket\ benefits\ for\ agency\ staff|disc\ golf\ ticket\ benefit\ for\ associates|disc\ golf\ ticket\ benefits\ for\ associates|disc\ golf\ ticket\ benefit\ for\ consultants|disc\ golf\ ticket\ benefits\ for\ consultants|disc\ golf\ ticket\ benefit\ for\ bar\ staff|disc\ golf\ ticket\ benefits\ for\ bar\ staff|disc\ golf\ ticket\ benefit\ for\ leadership|disc\ golf\ ticket\ benefits\ for\ leadership|disc\ golf\ ticket\ benefit\ for\ supervisors|disc\ golf\ ticket\ benefits\ for\ supervisors|disc\ golf\ ticket\ benefit\ of\ 200\ dollars|disc\ golf\ ticket\ benefits\ of\ 200\ dollars|disc\ golf\ ticket\ benefit\ for\ employees\ only|disc\ golf\ ticket\ benefits\ for\ employees\ only|disc\ golf\ ticket\ benefit\ up\ to\ \$50|disc\ golf\ ticket\ benefits\ up\ to\ \$50|disc\ golf\ ticket\ benefit\ \$50|disc\ golf\ ticket\ benefits\ \$50|disc\ golf\ ticket\ benefit\ \-\ free|disc\ golf\ ticket\ benefits\ \-\ free|disc\ golf\ ticket\ benefit\ starting\ now|disc\ golf\ ticket\ benefits\ starting\ now|unlimited\ disc\ golf\ ticket\ benefit|unlimited\ disc\ golf\ ticket\ benefits|unlimited\ disc\ golf\ ticket\ benefit\ program|full\ disc\ golf\ ticket\ benefit|full\ disc\ golf\ ticket\ benefits|full\ disc\ golf\ ticket\ benefit\ program|comprehensive\ disc\ golf\ ticket\ benefit|comprehensive\ disc\ golf\ ticket\ benefits|comprehensive\ disc\ golf\ ticket\ benefit\ program|onsite\ disc\ golf\ ticket\ benefit|onsite\ disc\ golf\ ticket\ benefits|onsite\ disc\ golf\ ticket\ benefit\ program|on\-site\ disc\ golf\ ticket\ benefit|on\-site\ disc\ golf\ ticket\ benefits|on\-site\ disc\ golf\ ticket\ benefit\ program|disc\ golf\ ticket\ benefit\ programme|disc\ golf\ ticket\ benefits\ programme|disc\ golf\ ticket\ benefit\ programmes|disc\ golf\ ticket\ benefit\ \(annual\)|disc\ golf\ ticket\ benefits\ \(annual\)|disc\ golf\ ticket\ benefit\ covered|disc\ golf\ ticket\ benefits\ covered|disc\ golf\ ticket\ benefit\ upon\ joining|disc\ golf\ ticket\ benefits\ upon\ joining|disc\ golf\ ticket\ benefit\ on\ joining|disc\ golf\ ticket\ benefit\ when\ you\ join|disc\ golf\ ticket\ benefit\ program:|disc\ golf\ ticket\ benefit\ program\?|disc\ golf\ ticket\ benefits\ program:|\*\*disc\ golf\ ticket\ benefit\ program\*\*|\*disc\ golf\ ticket\ benefit\ program\*|disc\ golf\ ticket\ benefit\ deals|disc\ golf\ ticket\ benefit\ offers|disc\ golf\ ticket\ benefits\ deals|disc\ golf\ ticket\ benefits\ offers|disc\ golf\ ticket\ benefit\ included\?|disc\ golf\ ticket\ benefits\ included\?|disc\ golf\ ticket\ benefit\ guaranteed|disc\ golf\ ticket\ benefits\ guaranteed|disc\ golf\ ticket\ benefit\ on\ us|disc\ golf\ ticket\ benefits\ on\ us|disc\ golf\ ticket\ benefit\ too|disc\ golf\ ticket\ benefits\ too|disc\ golf\ ticket\ benefit\ in\ pay|disc\ golf\ ticket\ benefits\ in\ pay|disc\ golf\ ticket\ benefit\ \(level\ 2\)|disc\ golf\ ticket\ benefits\ \(level\ 2\)|disc\ golf\ ticket\ benefit\ level\ 2|disc\ golf\ ticket\ benefits\ level\ 2|disc\ golf\ ticket\ benefit\ \(level\ 3\)|disc\ golf\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
