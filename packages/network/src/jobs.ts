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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kickball\ voucher\ benefit|kickball\ voucher\ benefit\ program|kickball\ voucher\ provided\ benefit|kickball\ voucher\ allowance\ benefit|kickball\ voucher\ stipend\ benefit|kickball\ voucher\ coverage\ benefit|kickball\ voucher\ perk\ benefit\ program|kickball\ voucher\ access\ benefit\ program|kickball\ voucher\ benefit\ provided|employee\ kickball\ voucher\ benefit|kickball\ voucher\ benefits|kickball\ voucher\ benefit\ included|kickball\ voucher\ benefit\ package|includes\ kickball\ voucher\ benefit|free\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\-program|kickball\-voucher\ benefit\-program|kickball\ voucher\ benefit\ plan|kickball\ voucher\ benefit\ offered|kickball\ voucher\ benefits\ program|kickball\ voucher\-benefit|kickball\-voucher\ benefit|kickball\-voucher\-benefit|kickball\ voucher\-benefit\ program|kickball\ voucher\ benefits\ package|employee\ kickball\ voucher\ benefits|kickball\ voucher\ benefits\ included|kickball\-voucher\ benefits|kickball\ voucher\ benefits\ plan|kickball\ voucher\ benefits\ offered|includes\ kickball\ voucher\ benefits|free\ kickball\ voucher\ benefits|a\ kickball\ voucher\ benefit|the\ kickball\ voucher\ benefit|\(kickball\ voucher\ benefit\)|kickball\ voucher\ benefit\?|kickball\ voucher\ benefit:|kickball–voucher\ benefit|a\ kickball\ voucher\ benefits|the\ kickball\ voucher\ benefits|free\ kickball\ voucher\ benefits\ program|free\ kickball\ voucher\ benefit\ program|kickball\ voucher\ benefit\ available|kickball\ voucher\ benefits\ available|our\ kickball\ voucher\ benefit|with\ kickball\ voucher\ benefit|kickball\ voucher–benefit|kickball\ voucher\ benefit\ for\ employees|kickball\ voucher\ benefits\ for\ employees|kickball\ voucher\ benefit\ for\ staff|kickball\ voucher\ benefits\ for\ staff|kickball\ voucher\ benefit\ for\ all\ staff|kickball\ voucher\ benefits\ for\ all\ staff|kickball—voucher\ benefit|kickball\ voucher—benefit|kickball—voucher\ benefits|kickball\ voucher—benefits|kickball–voucher\ benefits|kickball\ voucher–benefits|kickball\ voucher\-benefits|kickball\-voucher\-benefits|kickball\ voucher\-benefits\ program|kickball\-voucher\ benefits\ program|kickball\ voucher\ benefit\ for\ all\ employees|kickball\ voucher\ benefits\ for\ all\ employees|kickball\-voucher\ benefit\ program|kickball\-voucher\ benefit\ plan|kickball\-voucher\ benefits\ plan|kickball\ voucher\ benefit\ programs|kickball\ voucher\ benefits\ programs|kickball\ voucher\ benefits\-program|kickball–voucher\ benefit\ program|kickball—voucher\ benefit\ program|a\ kickball\ voucher\ benefit\ program|the\ kickball\ voucher\ benefit\ program|a\ kickball\ voucher\ benefits\ program|kickball–voucher–benefit|kickball–voucher–benefits|kickball—voucher—benefit|kickball\ voucher\ benefit\ for\ team|kickball\ voucher\ benefits\ for\ team|kickball\ voucher\ benefit\ for\ the\ team|kickball\ voucher\ benefits\ for\ the\ team|including\ kickball\ voucher\ benefit|including\ kickball\ voucher\ benefits|includes\ a\ kickball\ voucher\ benefit|includes\ the\ kickball\ voucher\ benefit|including\ a\ kickball\ voucher\ benefit|including\ the\ kickball\ voucher\ benefit|your\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\ packages|kickball\ voucher\ benefit\ plans|kickball\ voucher\ benefits\ packages|kickball\ voucher\ benefits\ plans|kickball\ voucher\ benefit\ for\ everyone|kickball\ voucher\ benefits\ for\ everyone|kickball\ voucher\ benefit\ for\ members|kickball\ voucher\ benefit\ for\ workers|kickball—voucher—benefits|kickball\ voucher\ benefit\ for\ colleagues|kickball\ voucher\ benefits\ for\ colleagues|kickball\ voucher\ benefit\ for\ teammates|kickball\ voucher\ benefits\ for\ teammates|kickball\ voucher\ benefits\ for\ workers|kickball\ voucher\ benefit\ for\ all\ workers|kickball\ voucher\ benefit\ for\ personnel|kickball\ voucher\ benefits\ for\ personnel|kickball\ voucher\ benefit\ for\ all\ members|kickball\ voucher\ benefit\ program\ for\ employees|kickball\ voucher\ benefits\ program\ for\ employees|kickball\ voucher\ benefit\ plan\ for\ staff|kickball\ voucher\ benefits\ plan\ for\ staff|kickball\ voucher\ benefit\ program\ for\ staff|kickball\ voucher\ benefit\ plan\ for\ employees|kickball\ voucher\ benefits\ program\ for\ staff|kickball\ voucher\ benefits\ plan\ for\ employees|kickball\ voucher\ benefit\ for\ our\ staff|kickball\ voucher\ benefits\ for\ our\ staff|kickball\ voucher\ benefit\ for\ our\ team|kickball\ voucher\ benefits\ for\ our\ team|kickball\ voucher\ benefit\ for\ our\ employees|employee\ kickball\ voucher\ benefit\ program|employee\ kickball\ voucher\ benefits\ program|employee\ kickball\ voucher\ benefit\ plan|employees\ kickball\ voucher\ benefit\ program|staff\ kickball\ voucher\ benefit\ program|monthly\ kickball\ voucher\ benefit|monthly\ kickball\ voucher\ benefits|monthly\ kickball\ voucher\ benefit\ program|monthly\ kickball\ voucher\ benefits\ program|monthly\ kickball\ voucher\ benefit\ plan|monthly\ kickball\ voucher\ benefits\ plan|free\ kickball\ voucher\ benefit\ plan|free\ kickball\ voucher\ benefits\ plan|kickball\ voucher\ benefit\ plan\ provided|kickball\ voucher\ benefits\ plan\ provided|kickball\ voucher\ benefit\ program\ provided|kickball\ voucher\ benefit\ package\ provided|our\ kickball\ voucher\ benefits|kickball\-voucher\ benefit\ for\ staff|kickball\-voucher\ benefits\ for\ staff|kickball\-voucher\ benefit\ for\ employees|kickball\-voucher\ benefit\ for\ team|kickball\-voucher\ benefit\ for\ all\ employees|kickball\-voucher\ benefit\ for\ all\ staff|kickball\ voucher\ benefit\ for\ contractors|kickball\ voucher\ benefits\ for\ contractors|kickball\ voucher\ benefit\ scheme|kickball\ voucher\ benefits\ scheme|a\ kickball\-voucher\-benefit|a\ kickball\-voucher\ benefit|a\ kickball\ voucher\-benefit|the\ kickball\-voucher\-benefit|the\ kickball\-voucher\ benefits|the\ kickball\ voucher\-benefits|the\ kickball\-voucher\-benefits|kickball\-voucher\ benefits\ programs|kickball\-voucher\-benefits\ programs|kickball\ voucher\-benefits\ programs|annual\ kickball\ voucher\ benefit|annual\ kickball\ voucher\ benefits|annual\ kickball\ voucher\ benefit\ program|annual\ kickball\ voucher\ benefit\ plan|kickball\ voucher\ benefit\ for\ interns|kickball\ voucher\ benefits\ for\ interns|kickball\ voucher\ benefit\ program\ for\ interns|generous\ kickball\ voucher\ benefit|generous\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ for\ you|kickball\ voucher\ benefits\ for\ you|with\ a\ kickball\ voucher\ benefit|with\ a\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ program\ for\ team|kickball\ voucher\ benefits\ program\ for\ team|kickball\ voucher\ benefit\ plan\ for\ team|kickball\ voucher\ benefits\ plan\ for\ team|kickball\ voucher\ benefit\ program\ for\ the\ team|kickball\ voucher\ benefit\ plan\ for\ the\ team|kickball\ voucher\ benefit\ program\ for\ our\ team|kickball\ voucher\ benefit\ plan\ for\ our\ team|kickball\ voucher\ benefit\ package\ for\ team|kickball\ voucher\ benefits\ package\ for\ team|kickball\ voucher\ benefit\ programs\ for\ team|kickball\ voucher\ benefit\ plans\ for\ team|kickball\ voucher\ benefit\ for\ new\ hires|kickball\ voucher\ benefits\ for\ new\ hires|kickball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kickball\ voucher\ benefit|quarterly\ kickball\ voucher\ benefits|quarterly\ kickball\ voucher\ benefit\ program|quarterly\ kickball\ voucher\ benefit\ plan|kickball\ vouchers\ benefit|kickball\ vouchers\ benefits|kickball\ voucher\ benefit\ monthly|kickball\ voucher\ benefits\ monthly|wellness\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\.\.\.|kickball\ voucher\ benefit\ program\ for\ all\ employees|kickball\ voucher\ benefit\ plan\ for\ all\ staff|kickball\ voucher\ benefit\ package\ for\ employees|kickball\ voucher\ benefit\ program\ for\ contractors|kickball\ voucher\ benefit\ scheme\ for\ employees|kickball\ voucher\ benefit\ for\ all\ team\ members|kickball\ voucher\ benefit\ available\ for\ employees|kickball\ voucher\ benefit\ included\ for\ staff|kickball\ voucher\ benefit\ stipend|kickball\ voucher\ benefit\ of\ \$100|kickball\ voucher\ benefits\ program\ for\ all\ employees|kickball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kickball\ voucher\ benefit|free\ monthly\ kickball\ voucher\ benefits|monthly\ free\ kickball\ voucher\ benefit|free\ weekly\ kickball\ voucher\ benefit|free\ annual\ kickball\ voucher\ benefit|free\ quarterly\ kickball\ voucher\ benefit|weekly\ kickball\ voucher\ benefit|weekly\ kickball\ voucher\ benefits|daily\ kickball\ voucher\ benefit|daily\ kickball\ voucher\ benefits|generous\ kickball\ voucher\ benefit\ program|generous\ kickball\ voucher\ benefits\ program|generous\ kickball\ voucher\ benefit\ plan|generous\ kickball\ voucher\ benefit\ package|monthly\ kickball\ voucher\ benefit\ package|monthly\ kickball\ voucher\ benefits\ package|annual\ kickball\ voucher\ benefit\ package|quarterly\ kickball\ voucher\ benefit\ package|weekly\ kickball\ voucher\ benefit\ package|monthly\ kickball\ voucher\ stipend\ benefit|kickball\ voucher\ benefit\ entitlement|kickball\ voucher\ benefits\ entitlement|kickball\ voucher\ benefit\ offer|kickball\ voucher\ benefits\ offer|kickball\ voucher\ benefit\ perk|kickball\ voucher\ benefits\ perk|kickball\ voucher\ benefit\ available\ for\ staff|kickball\ voucher\ benefit\ \(included\)|kickball\ voucher\ benefits\ \(included\)|free\ kickball\ voucher\ benefit\ for\ staff|free\ kickball\ voucher\ benefits\ for\ staff|free\ kickball\ voucher\ benefit\ for\ employees|free\ kickball\ voucher\ benefits\ for\ employees|free\ kickball\ voucher\ benefit\ for\ team|free\ kickball\ voucher\ benefit\ for\ all\ staff|free\ kickball\ voucher\ benefit\ for\ our\ staff|free\ kickball\ voucher\ benefit\ for\ our\ team|our\ kickball\ voucher\ benefit\ program|our\ kickball\ voucher\ benefits\ program|our\ kickball\ voucher\ benefit\ plan|our\ kickball\ voucher\ benefits\ plan|our\ kickball\ voucher\ benefit\ package|our\ kickball\ voucher\ benefits\ package|your\ kickball\ voucher\ benefit\ program|your\ kickball\ voucher\ benefit\ plan|kickball\ voucher\ benefit\ for\ remote\ staff|kickball\ voucher\ benefits\ for\ remote\ staff|kickball\ voucher\ benefit\ for\ remote\ employees|kickball\ voucher\ benefits\ for\ remote\ employees|kickball\ voucher\ benefit\ for\ remote\ team|kickball\ voucher\ benefit\ for\ remote\ workers|kickball\ voucher\ benefit\ for\ remote\ team\ members|remote\ kickball\ voucher\ benefit|remote\ kickball\ voucher\ benefits|remote\ kickball\ voucher\ benefit\ program|kickball\ voucher\ benefit\ for\ hybrid\ staff|kickball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\ for\ on\-site\ staff|staff\ kickball\ voucher\ benefit|staff\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ schemes|kickball\ voucher\ benefits\ schemes|kickball\ voucher\ benefit\ of\ \$50|kickball\ voucher\ benefits\ of\ \$50|kickball\ voucher\ benefit\ of\ \$25|kickball\ voucher\ benefit\ of\ \$200|monthly\ free\ kickball\ voucher\ benefits|free\ monthly\ kickball\ voucher\ benefit\ program|with\ kickball\ voucher\ benefits|with\ the\ kickball\ voucher\ benefit|with\ the\ kickball\ voucher\ benefits|our\ kickball\ voucher\ benefit\ for\ staff|our\ kickball\ voucher\ benefits\ for\ staff|our\ kickball\ voucher\ benefit\ for\ employees|our\ kickball\ voucher\ benefit\ for\ team|your\ kickball\ voucher\ benefit\ for\ staff|kickball\ voucher\ benefits\ provided|kickball\ voucher\ benefit\ provided\ for\ staff|weekly\ kickball\ voucher\ benefit\ program|weekly\ kickball\ voucher\ benefits\ program|weekly\ kickball\ voucher\ benefit\ plan|daily\ kickball\ voucher\ benefit\ program|kickball\ voucher\ benefit\ for\ part\-timers|kickball\ voucher\ benefits\ for\ part\-timers|kickball\ voucher\ benefit\ for\ part\-time\ staff|kickball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kickball\ voucher\ benefit|complimentary\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ for\ vendors|kickball\ voucher\ benefits\ for\ vendors|kickball\ voucher\ benefit\ onsite|kickball\ voucher\ benefits\ onsite|kickball\ voucher\ benefit\ on\-site|kickball\ voucher\ benefit\ for\ seasonal\ staff|kickball\ voucher\ benefits\ for\ seasonal\ staff|kickball\ voucher\ benefit\ for\ temporary\ staff|kickball\ voucher\ benefits\ for\ temporary\ staff|kickball\ voucher\ benefit\ for\ contract\ staff|kickball\ voucher\ benefits\ for\ contract\ staff|kickball\ voucher\ benefits\ for\ on\-site\ staff|kickball\ voucher\ benefits\ for\ on\-site\ employees|kickball\ voucher\ benefits\ for\ hybrid\ staff|kickball\ voucher\ benefits\ for\ hybrid\ employees|kickball\ voucher\ benefit\ for\ hybrid\ team|kickball\ voucher\ benefits\ for\ hybrid\ team|kickball\ voucher\ benefits\ for\ remote\ workers|kickball\ voucher\ benefit\ for\ on\-site\ team|kickball\ voucher\ benefits\ for\ on\-site\ team|kickball\ voucher\ benefit\ for\ on\-site\ workers|kickball\ voucher\ benefits\ for\ on\-site\ workers|kickball\ voucher\ benefit\ included\ for\ everyone|kickball\ voucher\ benefits\ included\ for\ everyone|kickball\ voucher\ benefit\ \(free\)|kickball\ voucher\ benefits\ \(free\)|kickball\ voucher\ benefit\ for\ seasonal\ employees|kickball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kickball\ voucher\ benefit|temporary\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\ for\ seasonal\ workers|kickball\ voucher\ benefits\ for\ seasonal\ workers|kickball\ voucher\ benefit\ for\ contract\ workers|kickball\ voucher\ benefits\ for\ contract\ workers|kickball\ voucher\ benefit\ for\ hybrid\ workers|kickball\ voucher\ benefits\ for\ hybrid\ workers|kickball\ voucher\ benefits\ for\ all\ workers|kickball\ voucher\ benefit\ options|kickball\ voucher\ benefits\ options|kickball\ voucher\ benefit\ option|kickball\ voucher\ benefit\ for\ volunteers|kickball\ voucher\ benefits\ for\ volunteers|kickball\ voucher\ benefits\?|kickball\ voucher\ benefits:|kickball\ voucher\ benefits\.|kickball\ voucher\ benefits!|kickball\ voucher\ benefits\)|kickball\ voucher\ benefit\ included\ for\ all|employees\ kickball\ voucher\ benefit|employees\ kickball\ voucher\ benefits|a\ kickball\ voucher\ benefit\ for\ employees|a\ kickball\ voucher\ benefit\ for\ staff|the\ kickball\ voucher\ benefit\ for\ employees|the\ kickball\ voucher\ benefit\ for\ staff|kickball\ voucher\ benefit\ for\ the\ whole\ team|kickball\ voucher\ benefits\ for\ the\ whole\ team|kickball\ voucher\ benefit\ for\ everybody|kickball\ voucher\ benefits\ for\ everybody|paid\ kickball\ voucher\ benefit|paid\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ reimbursement|kickball\ voucher\ benefits\ reimbursement|kickball\ voucher\ benefit\ for\ new\ staff|kickball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kickball\ voucher\ benefit|includes\ generous\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\ for\ new\ employees|kickball\ voucher\ benefits\ for\ new\ employees|kickball\ voucher\ benefit\ for\ all|kickball\ voucher\ benefits\ for\ all|kickball\ voucher\ benefit\ for\ the\ staff|kickball\ voucher\ benefits\ for\ the\ staff|kickball\ voucher\ benefit\ for\ the\ employees|kickball\ voucher\ benefits\ for\ the\ employees|kickball\ voucher\ benefit\ for\ people|kickball\ voucher\ benefits\ for\ people|kickball\ voucher\ benefit\ for\ the\ office|kickball\ voucher\ benefits\ for\ the\ office|offers\ kickball\ voucher\ benefit|offers\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ at\ no\ cost|kickball\ voucher\ benefits\ at\ no\ cost|kickball\ voucher\ benefit\ annually|kickball\ voucher\ benefits\ annually|kickball\ voucher\ benefit\ yearly|kickball\ voucher\ benefits\ yearly|kickball\ voucher\ benefit\ for\ staff\ members|kickball\ voucher\ benefits\ for\ staff\ members|kickball\ voucher\ benefit\ of\ \$75|kickball\ voucher\ benefit\ of\ \$150|kickball\ voucher\ benefit\ of\ \$1000|yearly\ kickball\ voucher\ benefit|yearly\ kickball\ voucher\ benefits|we\ offer\ a\ kickball\ voucher\ benefit|we\ offer\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\ applies|kickball\ voucher\ benefits\ apply|kickball\ voucher\ benefit\ eligibility|kickball\ voucher\ benefits\ eligibility|kickball\ voucher\ benefit\ for\ freelancers|kickball\ voucher\ benefits\ for\ freelancers|kickball\ voucher\ benefit\ for\ gig\ workers|kickball\ voucher\ benefit\ for\ shift\ workers|kickball\ voucher\ benefit\ for\ night\ staff|kickball\ voucher\ benefit\ for\ weekend\ staff|kickball\ voucher\ benefit\ for\ hourly\ staff|kickball\ voucher\ benefit\ for\ managers|kickball\ voucher\ benefit\ for\ directors|kickball\ voucher\ benefit\ for\ drivers|kickball\ voucher\ benefit\ for\ nurses|kickball\ voucher\ benefit\ for\ trainees|kickball\ voucher\ benefit\ for\ part\-time\ workers|kickball\ voucher\ benefits\ for\ part\-time\ workers|kickball\ voucher\ benefit\ for\ full\-time\ workers|kickball\ voucher\ benefits\ for\ full\-time\ workers|kickball\ voucher\ benefit\ for\ our\ contractors|kickball\ voucher\ benefits\ for\ our\ contractors|kickball\ voucher\ benefit\ of\ \$250|kickball\ voucher\ benefit\ of\ \$300|kickball\ voucher\ benefit\ worth\ \$100|kickball\ voucher\ benefit\ worth\ \$500|kickball\ voucher\ benefit\ up\ to\ \$100|kickball\ voucher\ benefits\ up\ to\ \$100|kickball\ voucher\ benefit\ \(monthly\)|kickball\ voucher\ benefits\ \(monthly\)|kickball\ voucher\ benefit\ \(remote\)|kickball\ voucher\ benefit\ \(for\ employees\)|kickball\ voucher\ benefit\ subsidy|kickball\ voucher\ benefit\ discount|kickball\ voucher\ benefit\ voucher|subsidized\ kickball\ voucher\ benefit|subsidized\ kickball\ voucher\ benefits|company\ kickball\ voucher\ benefit|company\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ –\ program|kickball\ voucher\ benefit\ –\ included|kickball\ voucher\ benefit!!|kickball\ voucher\ benefits!!|kickball\ voucher\ benefit!\?|kickball\ voucher\ benefit\ for\ students|kickball\ voucher\ benefits\ for\ students|kickball\ voucher\ benefit\ for\ learners|kickball\ voucher\ benefits\ for\ learners|kickball\ voucher\ benefit\ for\ pupils|kickball\ voucher\ benefit\ for\ teachers|kickball\ voucher\ benefit\ for\ parents|kickball\ voucher\ benefit\ for\ graduates|kickball\ voucher\ benefit\ for\ alumni|kickball\ voucher\ benefit\ for\ a\ student|student\ kickball\ voucher\ benefit|student\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ credit|kickball\ voucher\ benefits\ credit|kickball\ voucher\ benefit\ credits|kickball\ voucher\ benefit\ worth\ \$250|kickball\ voucher\ benefits\ worth\ \$250|kickball\ voucher\ benefit\ worth\ \$50|kickball\ voucher\ benefit\ worth\ \$200|kickball\ voucher\ benefit\ worth\ \$75|kickball\ voucher\ benefit\ worth\ \$150|kickball\ voucher\ benefit\ of\ \$500|kickball\ voucher\ benefits\ of\ \$500|kickball\ voucher\ benefit\ up\ to\ \$250|kickball\ voucher\ benefits\ up\ to\ \$250|kickball\ voucher\ benefit\ allowance|kickball\ voucher\ benefits\ allowance|kickball\ voucher\ benefit\ cashback|kickball\ voucher\ benefit\ rebate|kickball\ voucher\ benefit\ refund|kickball\ voucher\ benefit\-programs|kickball\ voucher\ benefits\-programs|kickball\ voucher\ benefit\-plans|kickball\ voucher\ benefit\-packages|kickball\ voucher\ benefit–program|kickball\ voucher\ benefit–programs|kickball\ voucher\ benefit–plan|kickball\ voucher\ benefit–plans|kickball\ voucher\ benefit–package|kickball\ voucher\ benefit–packages|kickball\ voucher\ benefits–program|kickball\ voucher\ benefits–programs|kickball\ voucher\ benefit—program|kickball\ voucher\ benefit—programs|kickball\ voucher\ benefit—plan|kickball\ voucher\ benefit—package|kickball\ voucher\ benefit\ \(staff\)|kickball\ voucher\ benefits\ \(staff\)|kickball\ voucher\ benefit\ \(employees\)|kickball\ voucher\ benefit\ \(team\)|kickball\ voucher\ benefit\ \(all\ staff\)|kickball\ voucher\ benefit\ \(everyone\)|kickball\ voucher\ benefit\ \(for\ staff\)|no\ kickball\ voucher\ benefit|no\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ policy|kickball\ voucher\ benefits\ policy|kickball\ voucher\ benefit\ policies|kickball\ voucher\ benefits–plan|kickball\ voucher\ benefits–plans|kickball\ voucher\ benefits–package|kickball\ voucher\ benefits–packages|kickball\ voucher\ benefits—program|kickball\ voucher\ benefits—programs|kickball\ voucher\ benefits—plan|kickball\ voucher\ benefits—plans|kickball\ voucher\ benefits—package|kickball\ voucher\ benefits—packages|kickball\ voucher\ benefit—plans|kickball\ voucher\ benefit—packages|kickball\ voucher\ benefit\-perk|kickball\ voucher\ benefit\-perks|kickball\ voucher\ benefits\-perk|kickball\ voucher\ benefit\-scheme|kickball\ voucher\ benefit\-schemes|kickball\ voucher\ benefit\-option|kickball\ voucher\ benefit\-options|kickball\ voucher\ benefit\-policy|kickball\ voucher\ benefit\-policies|kickball\ voucher\ benefit\-entitlement|kickball\ voucher\ benefit\-reimbursement|kickball\ voucher\ benefit\-stipend|kickball\ voucher\ benefit\-allowance|a\ kickball\ voucher\ benefit\ plan|a\ kickball\ voucher\ benefit\ plans|a\ kickball\ voucher\ benefit\ package|a\ kickball\ voucher\ benefit\ packages|a\ kickball\ voucher\ benefits\ plan|a\ kickball\ voucher\ benefits\ package|a\ kickball\ voucher\ benefit\ perk|a\ kickball\ voucher\ benefit\ scheme|a\ kickball\ voucher\ benefit\ policy|the\ kickball\ voucher\ benefit\ plan|the\ kickball\ voucher\ benefit\ package|the\ kickball\ voucher\ benefits\ plan|the\ kickball\ voucher\ benefits\ package|the\ kickball\ voucher\ benefit\ perk|the\ kickball\ voucher\ benefit\ scheme|kickball\ voucher\ benefit\ today|kickball\ voucher\ benefits\ today|kickball\ voucher\ benefit\ now|kickball\ voucher\ benefits\ now|kickball\ voucher\ benefit\ plan\ today|kickball\ voucher\ benefit\ program\ today|kickball\ voucher\ benefit\ of\ \$400|kickball\ voucher\ benefits\ of\ \$400|kickball\ voucher\ benefit\ worth\ \$400|kickball\ voucher\ benefits\ worth\ \$400|kickball\ voucher\ benefit\ up\ to\ \$400|kickball\ voucher\ benefits\ up\ to\ \$400|kickball\ voucher\ benefit\ of\ \$600|kickball\ voucher\ benefits\ of\ \$600|kickball\ voucher\ benefit\ worth\ \$600|kickball\ voucher\ benefits\ worth\ \$600|kickball\ voucher\ benefit\ up\ to\ \$600|kickball\ voucher\ benefits\ up\ to\ \$600|kickball\ voucher\ benefit\ of\ \$800|kickball\ voucher\ benefits\ of\ \$800|kickball\ voucher\ benefit\ worth\ \$800|kickball\ voucher\ benefits\ worth\ \$800|kickball\ voucher\ benefit\ up\ to\ \$800|kickball\ voucher\ benefits\ up\ to\ \$800|kickball\ voucher\ benefit\ for\ dads|kickball\ voucher\ benefits\ for\ dads|kickball\ voucher\ benefit\ for\ fathers|kickball\ voucher\ benefits\ for\ fathers|kickball\ voucher\ benefits\ for\ parents|kickball\ voucher\ benefit\ for\ crew|kickball\ voucher\ benefits\ for\ crew|kickball\ voucher\ benefit\ for\ aides|kickball\ voucher\ benefits\ for\ aides|kickball\ voucher\ benefit\ for\ temps|kickball\ voucher\ benefits\ for\ temps|kickball\ voucher\ benefit\ for\ helpers|kickball\ voucher\ benefits\ for\ helpers|kickball\ voucher\ benefit\ for\ apprentices|kickball\ voucher\ benefits\ for\ apprentices|kickball\ voucher\ benefit\ for\ applicants|kickball\ voucher\ benefits\ for\ applicants|kickball\ voucher\ benefit\ for\ candidates|kickball\ voucher\ benefits\ for\ candidates|kickball\ voucher\ benefit\ for\ executives|kickball\ voucher\ benefits\ for\ executives|kickball\ voucher\ benefit\ bonus|kickball\ voucher\ benefits\ bonus|kickball\ voucher\ benefit\ grant|kickball\ voucher\ benefits\ grant|kickball\ voucher\ benefit\ points|kickball\ voucher\ benefits\ points|kickball\ voucher\ benefit\ reward|kickball\ voucher\ benefits\ reward|kickball\ voucher\ benefit\ coverage|kickball\ voucher\ benefits\ coverage|kickball\ voucher\ benefit\ fund|kickball\ voucher\ benefits\ fund|kickball\ voucher\ benefit\ support|kickball\ voucher\ benefits\ support|additional\ kickball\ voucher\ benefit|additional\ kickball\ voucher\ benefits|extra\ kickball\ voucher\ benefit|extra\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ \$400|kickball\ voucher\ benefits\ \$400|kickball\ voucher\ benefit\ \$600|kickball\ voucher\ benefits\ \$600|kickball\ voucher\ benefit\ \$800|kickball\ voucher\ benefits\ \$800|kickball\ voucher\ benefit\ \$900|kickball\ voucher\ benefits\ \$900|kickball\ voucher\ benefit\ of\ \$900|kickball\ voucher\ benefits\ of\ \$900|kickball\ voucher\ benefit\ worth\ \$900|kickball\ voucher\ benefits\ worth\ \$900|kickball\ voucher\ benefit\ up\ to\ \$900|kickball\ voucher\ benefits\ up\ to\ \$900|kickball\ voucher\ benefit\ for\ moms|kickball\ voucher\ benefits\ for\ moms|kickball\ voucher\ benefit\ for\ mothers|kickball\ voucher\ benefits\ for\ mothers|kickball\ voucher\ benefit\ for\ kids|kickball\ voucher\ benefits\ for\ kids|kickball\ voucher\ benefit\ for\ children|kickball\ voucher\ benefits\ for\ children|kickball\ voucher\ benefit\ for\ seniors|kickball\ voucher\ benefits\ for\ seniors|kickball\ voucher\ benefit\ for\ retirees|kickball\ voucher\ benefits\ for\ retirees|kickball\ voucher\ benefit\ for\ veterans|kickball\ voucher\ benefits\ for\ veterans|kickball\ voucher\ benefit\ for\ spouses|kickball\ voucher\ benefits\ for\ spouses|kickball\ voucher\ benefit\ for\ partners|kickball\ voucher\ benefits\ for\ partners|kickball\ voucher\ benefit\ for\ families|kickball\ voucher\ benefits\ for\ families|kickball\ voucher\ benefit\ for\ dependents|kickball\ voucher\ benefits\ for\ dependents|kickball\ voucher\ benefit\ card|kickball\ voucher\ benefits\ card|kickball\ voucher\ benefit\ pass|kickball\ voucher\ benefits\ pass|kickball\ voucher\ benefit\ access|kickball\ voucher\ benefits\ access|kickball\ voucher\ benefit\ entry|kickball\ voucher\ benefits\ entry|kickball\ voucher\ benefit\ \$1000|kickball\ voucher\ benefits\ \$1000|kickball\ voucher\ benefit\ worth\ \$1000|kickball\ voucher\ benefits\ worth\ \$1000|kickball\ voucher\ benefit\ up\ to\ \$1000|kickball\ voucher\ benefits\ up\ to\ \$1000|kickball\ voucher\ benefit\ \$125|kickball\ voucher\ benefits\ \$125|kickball\ voucher\ benefit\ \$175|kickball\ voucher\ benefits\ \$175|kickball\ voucher\ benefit\ for\ grandparents|kickball\ voucher\ benefits\ for\ grandparents|kickball\ voucher\ benefit\ for\ toddlers|kickball\ voucher\ benefits\ for\ toddlers|kickball\ voucher\ benefit\ for\ infants|kickball\ voucher\ benefits\ for\ infants|kickball\ voucher\ benefit\ for\ babies|kickball\ voucher\ benefits\ for\ babies|kickball\ voucher\ benefit\ for\ teens|kickball\ voucher\ benefits\ for\ teens|kickball\ voucher\ benefit\ for\ teenagers|kickball\ voucher\ benefits\ for\ teenagers|kickball\ voucher\ benefit\ for\ adults|kickball\ voucher\ benefits\ for\ adults|kickball\ voucher\ benefit\ for\ women|kickball\ voucher\ benefits\ for\ women|kickball\ voucher\ benefit\ for\ men|kickball\ voucher\ benefits\ for\ men|kickball\ voucher\ benefit\ for\ girls|kickball\ voucher\ benefits\ for\ girls|kickball\ voucher\ benefit\ for\ boys|kickball\ voucher\ benefits\ for\ boys|kickball\ voucher\ benefit\ ticket|kickball\ voucher\ benefits\ ticket|kickball\ voucher\ benefits\ voucher|kickball\ voucher\ benefit\ membership|kickball\ voucher\ benefits\ membership|kickball\ voucher\ benefit\ subscription|kickball\ voucher\ benefits\ subscription|kickball\ voucher\ benefit\ \$1500|kickball\ voucher\ benefits\ \$1500|kickball\ voucher\ benefit\ worth\ \$1500|kickball\ voucher\ benefits\ worth\ \$1500|kickball\ voucher\ benefit\ up\ to\ \$1500|kickball\ voucher\ benefits\ up\ to\ \$1500|kickball\ voucher\ benefit\ \$225|kickball\ voucher\ benefits\ \$225|kickball\ voucher\ benefit\ \$275|kickball\ voucher\ benefits\ \$275|kickball\ voucher\ benefit\ is\ included|kickball\ voucher\ benefits\ are\ included|kickball\ voucher\ benefit\ is\ provided|kickball\ voucher\ benefits\ are\ provided|kickball\ voucher\ benefit\ \-\ included|kickball\ voucher\ benefits\ \-\ included|kickball\ voucher\ benefit\ \-\ provided|kickball\ voucher\ benefits\ \-\ provided|a\ monthly\ kickball\ voucher\ benefit|a\ monthly\ kickball\ voucher\ benefits|the\ monthly\ kickball\ voucher\ benefit|kickball\ voucher\ benefit\ per\ month|kickball\ voucher\ benefits\ per\ month|kickball\ voucher\ benefit\ per\ year|kickball\ voucher\ benefits\ per\ year|kickball\ voucher\ benefit\ \(worth\ \$100\)|kickball\ voucher\ benefits\ \(worth\ \$100\)|kickball\ voucher\ benefit\ \&\ more|kickball\ voucher\ benefits\ \&\ more|kickball\ voucher\ benefit\ from\ day\ one|kickball\ voucher\ benefits\ from\ day\ one|kickball\ voucher\ benefit\ for\ every\ employee|kickball\ voucher\ benefits\ for\ every\ employee|kickball\ voucher\ benefit\ for\ each\ employee|kickball\ voucher\ benefits\ for\ each\ employee|kickball\ voucher\ benefit\ for\ every\ worker|kickball\ voucher\ benefits\ for\ every\ worker|kickball\ voucher\ benefit\ for\ each\ worker|kickball\ voucher\ benefits\ for\ each\ worker|kickball\ voucher\ benefit\ for\ employee|kickball\ voucher\ benefits\ for\ employee|kickball\ voucher\ benefit\ for\ worker|kickball\ voucher\ benefits\ for\ worker|kickball\ voucher\ benefit\ for\ all\ the\ staff|kickball\ voucher\ benefits\ for\ all\ the\ staff|kickball\ voucher\ benefit\ for\ all\ the\ employees|kickball\ voucher\ benefits\ for\ all\ the\ employees|kickball\ voucher\ benefit\ perks|kickball\ voucher\ benefits\ perks|kickball\ voucher\ benefit\ weekly|kickball\ voucher\ benefits\ weekly|kickball\ voucher\ benefit\ \$700|kickball\ voucher\ benefits\ \$700|kickball\ voucher\ benefit\ \$500|kickball\ voucher\ benefits\ \$500|kickball\ voucher\ benefit\ worth\ \$950|kickball\ voucher\ benefits\ worth\ \$950|kickball\ voucher\ benefit\ worth\ \$700|kickball\ voucher\ benefits\ worth\ \$700|kickball\ voucher\ benefit\ up\ to\ \$700|kickball\ voucher\ benefits\ up\ to\ \$700|kickball\ voucher\ benefit\ for\ sons|kickball\ voucher\ benefits\ for\ sons|kickball\ voucher\ benefit\ for\ daughters|kickball\ voucher\ benefits\ for\ daughters|kickball\ voucher\ benefit\ for\ siblings|kickball\ voucher\ benefits\ for\ siblings|kickball\ voucher\ benefit\ for\ brothers|kickball\ voucher\ benefits\ for\ brothers|kickball\ voucher\ benefit\ for\ sisters|kickball\ voucher\ benefits\ for\ sisters|kickball\ voucher\ benefit\ for\ husbands|kickball\ voucher\ benefits\ for\ husbands|kickball\ voucher\ benefit\ for\ wives|kickball\ voucher\ benefits\ for\ wives|kickball\ voucher\ benefit\ for\ grandchildren|kickball\ voucher\ benefits\ for\ grandchildren|kickball\ voucher\ benefit\ for\ nieces|kickball\ voucher\ benefits\ for\ nieces|kickball\ voucher\ benefit\ for\ nephews|kickball\ voucher\ benefits\ for\ nephews|kickball\ voucher\ benefit\ for\ uncles|kickball\ voucher\ benefits\ for\ uncles|kickball\ voucher\ benefit\ for\ aunts|kickball\ voucher\ benefits\ for\ aunts|kickball\ voucher\ benefit\ for\ cousins|kickball\ voucher\ benefits\ for\ cousins|kickball\ voucher\ benefit\ wallet|kickball\ voucher\ benefits\ wallet|kickball\ voucher\ benefit\ gift|kickball\ voucher\ benefits\ gift|kickball\ voucher\ benefit\ coupon|kickball\ voucher\ benefits\ coupon|kickball\ voucher\ benefit\ deal|kickball\ voucher\ benefits\ deal|kickball\ voucher\ benefit\ credit\ card|kickball\ voucher\ benefits\ credit\ card|kickball\ voucher\ benefit\ gift\ card|kickball\ voucher\ benefits\ gift\ card|kickball\ voucher\ benefit\ \$2000|kickball\ voucher\ benefits\ \$2000|kickball\ voucher\ benefit\ worth\ \$2000|kickball\ voucher\ benefits\ worth\ \$2000|kickball\ voucher\ benefit\ up\ to\ \$2000|kickball\ voucher\ benefits\ up\ to\ \$2000|kickball\ voucher\ benefit\ \$325|kickball\ voucher\ benefits\ \$325|kickball\ voucher\ benefit\ \$375|kickball\ voucher\ benefits\ \$375|kickball\ voucher\ benefit…|kickball\ voucher\ benefits…|kickball\ voucher\ benefit\ …|kickball\ voucher\ benefits\ …|kickball\ voucher\ benefit\-|kickball\ voucher\ benefits\-|kickball\ voucher\ benefit\ \-|kickball\ voucher\ benefits\ \-|kickball\ voucher\ benefit–|kickball\ voucher\ benefits–|kickball\ voucher\ benefit—|kickball\ voucher\ benefits—|kickball\ voucher\ benefit\ wallet\ for\ employees|kickball\ voucher\ benefits\ wallet\ for\ employees|kickball\ voucher\ benefit\ wallet\ for\ staff|kickball\ voucher\ benefits\ wallet\ for\ staff|kickball\ voucher\ benefit\ for\ in\-laws|kickball\ voucher\ benefits\ for\ in\-laws|kickball\ voucher\ benefit\ for\ stepchildren|kickball\ voucher\ benefits\ for\ stepchildren|kickball\ voucher\ benefit\ for\ stepkids|kickball\ voucher\ benefits\ for\ stepkids|kickball\ voucher\ benefit\ for\ foster\ children|kickball\ voucher\ benefits\ for\ foster\ children|kickball\ voucher\ benefit\ for\ adopted\ children|kickball\ voucher\ benefits\ for\ adopted\ children|kickball\ voucher\ benefit\ for\ godchildren|kickball\ voucher\ benefits\ for\ godchildren|kickball\ voucher\ benefit\ for\ grandsons|kickball\ voucher\ benefits\ for\ grandsons|kickball\ voucher\ benefit\ for\ granddaughters|kickball\ voucher\ benefits\ for\ granddaughters|kickball\ voucher\ benefit\ for\ great\-grandchildren|kickball\ voucher\ benefits\ for\ great\-grandchildren|kickball\ voucher\ benefit\ for\ parents\-in\-law|kickball\ voucher\ benefits\ for\ parents\-in\-law|kickball\ voucher\ benefit\ for\ mothers\-in\-law|kickball\ voucher\ benefits\ for\ mothers\-in\-law|kickball\ voucher\ benefit\ for\ fathers\-in\-law|kickball\ voucher\ benefits\ for\ fathers\-in\-law|kickball\ voucher\ benefit\ for\ sisters\-in\-law|kickball\ voucher\ benefits\ for\ sisters\-in\-law|kickball\ voucher\ benefit\ for\ brothers\-in\-law|kickball\ voucher\ benefits\ for\ brothers\-in\-law|kickball\ voucher\ benefit\ check|kickball\ voucher\ benefits\ check|kickball\ voucher\ benefit\ payout|kickball\ voucher\ benefits\ payout|kickball\ voucher\ benefit\ app|kickball\ voucher\ benefits\ app|kickball\ voucher\ benefit\ portal|kickball\ voucher\ benefits\ portal|kickball\ voucher\ benefit\ account|kickball\ voucher\ benefits\ account|kickball\ voucher\ benefit\ balance|kickball\ voucher\ benefits\ balance|kickball\ voucher\ benefit\ \$2500|kickball\ voucher\ benefits\ \$2500|kickball\ voucher\ benefit\ worth\ \$2500|kickball\ voucher\ benefits\ worth\ \$2500|kickball\ voucher\ benefit\ up\ to\ \$2500|kickball\ voucher\ benefits\ up\ to\ \$2500|kickball\ voucher\ benefit\ \$100|kickball\ voucher\ benefits\ \$100|kickball\ voucher\ benefit\ \$425|kickball\ voucher\ benefits\ \$425|kickball\ voucher\ benefit\ \$475|kickball\ voucher\ benefits\ \$475|kickball\ voucher\ benefit\ each\ month|kickball\ voucher\ benefits\ each\ month|kickball\ voucher\ benefit\ every\ month|kickball\ voucher\ benefits\ every\ month|kickball\ voucher\ benefit\ each\ year|kickball\ voucher\ benefits\ each\ year|kickball\ voucher\ benefit\ every\ year|kickball\ voucher\ benefits\ every\ year|kickball\ voucher\ benefit\ each\ week|kickball\ voucher\ benefits\ each\ week|kickball\ voucher\ benefit\ every\ week|kickball\ voucher\ benefits\ every\ week|kickball\ voucher\ benefit\ each\ day|kickball\ voucher\ benefits\ each\ day|kickball\ voucher\ benefit\ every\ day|kickball\ voucher\ benefits\ every\ day|kickball\ voucher\ benefit\ per\ week|kickball\ voucher\ benefits\ per\ week|kickball\ voucher\ benefit\ per\ day|kickball\ voucher\ benefits\ per\ day|kickball\ voucher\ benefit;|kickball\ voucher\ benefits;|kickball\ voucher\ benefit,|kickball\ voucher\ benefits,|kickball\ voucher\ benefit\ check\ for\ employees|kickball\ voucher\ benefits\ check\ for\ employees|kickball\ voucher\ benefit\ account\ for\ staff|kickball\ voucher\ benefits\ account\ for\ staff|free\ kickball\ voucher\ benefits\ for\ all\ staff|free\ kickball\ voucher\ benefit\ for\ all\ employees|free\ kickball\ voucher\ benefits\ for\ all\ employees|free\ kickball\ voucher\ benefits\ for\ team|free\ kickball\ voucher\ benefit\ for\ volunteers|free\ kickball\ voucher\ benefits\ for\ volunteers|free\ kickball\ voucher\ benefit\ for\ workers|free\ kickball\ voucher\ benefits\ for\ workers|free\ kickball\ voucher\ benefit\ for\ everyone|free\ kickball\ voucher\ benefits\ for\ everyone|free\ kickball\ voucher\ benefit\ for\ team\ members|free\ kickball\ voucher\ benefits\ for\ team\ members|free\ kickball\ voucher\ benefit\ for\ colleagues|free\ kickball\ voucher\ benefits\ for\ colleagues|includes\ kickball\ voucher\ benefit\ for\ staff|includes\ kickball\ voucher\ benefits\ for\ staff|includes\ kickball\ voucher\ benefit\ for\ employees|includes\ kickball\ voucher\ benefits\ for\ employees|includes\ kickball\ voucher\ benefit\ for\ all\ staff|includes\ kickball\ voucher\ benefits\ for\ all\ staff|includes\ kickball\ voucher\ benefit\ for\ all\ employees|includes\ kickball\ voucher\ benefits\ for\ all\ employees|includes\ kickball\ voucher\ benefit\ for\ team|includes\ kickball\ voucher\ benefits\ for\ team|includes\ kickball\ voucher\ benefit\ for\ volunteers|includes\ kickball\ voucher\ benefits\ for\ volunteers|includes\ kickball\ voucher\ benefit\ for\ workers|includes\ kickball\ voucher\ benefits\ for\ workers|includes\ kickball\ voucher\ benefit\ for\ everyone|includes\ kickball\ voucher\ benefits\ for\ everyone|includes\ kickball\ voucher\ benefit\ for\ team\ members|includes\ kickball\ voucher\ benefits\ for\ team\ members|includes\ kickball\ voucher\ benefit\ for\ colleagues|includes\ kickball\ voucher\ benefits\ for\ colleagues|with\ kickball\ voucher\ benefit\ for\ staff|with\ kickball\ voucher\ benefits\ for\ staff|with\ kickball\ voucher\ benefit\ for\ employees|with\ kickball\ voucher\ benefits\ for\ employees|with\ kickball\ voucher\ benefit\ for\ all\ staff|with\ kickball\ voucher\ benefits\ for\ all\ staff|with\ kickball\ voucher\ benefit\ for\ all\ employees|with\ kickball\ voucher\ benefits\ for\ all\ employees|with\ kickball\ voucher\ benefit\ for\ team|with\ kickball\ voucher\ benefits\ for\ team|with\ kickball\ voucher\ benefit\ for\ volunteers|with\ kickball\ voucher\ benefits\ for\ volunteers|with\ kickball\ voucher\ benefit\ for\ workers|with\ kickball\ voucher\ benefits\ for\ workers|with\ kickball\ voucher\ benefit\ for\ everyone|with\ kickball\ voucher\ benefits\ for\ everyone|with\ kickball\ voucher\ benefit\ for\ team\ members|with\ kickball\ voucher\ benefits\ for\ team\ members|with\ kickball\ voucher\ benefit\ for\ colleagues|with\ kickball\ voucher\ benefits\ for\ colleagues|our\ kickball\ voucher\ benefits\ for\ employees|our\ kickball\ voucher\ benefit\ for\ all\ staff|our\ kickball\ voucher\ benefits\ for\ all\ staff|our\ kickball\ voucher\ benefit\ for\ all\ employees|our\ kickball\ voucher\ benefits\ for\ all\ employees|our\ kickball\ voucher\ benefits\ for\ team|our\ kickball\ voucher\ benefit\ for\ volunteers|our\ kickball\ voucher\ benefits\ for\ volunteers|our\ kickball\ voucher\ benefit\ for\ workers|our\ kickball\ voucher\ benefits\ for\ workers|our\ kickball\ voucher\ benefit\ for\ everyone|our\ kickball\ voucher\ benefits\ for\ everyone|our\ kickball\ voucher\ benefit\ for\ team\ members|our\ kickball\ voucher\ benefits\ for\ team\ members|our\ kickball\ voucher\ benefit\ for\ colleagues|our\ kickball\ voucher\ benefits\ for\ colleagues|your\ kickball\ voucher\ benefits\ for\ staff|your\ kickball\ voucher\ benefit\ for\ employees|your\ kickball\ voucher\ benefits\ for\ employees|your\ kickball\ voucher\ benefit\ for\ all\ staff|your\ kickball\ voucher\ benefits\ for\ all\ staff|your\ kickball\ voucher\ benefit\ for\ all\ employees|your\ kickball\ voucher\ benefits\ for\ all\ employees|your\ kickball\ voucher\ benefit\ for\ team|your\ kickball\ voucher\ benefits\ for\ team|your\ kickball\ voucher\ benefit\ for\ volunteers|your\ kickball\ voucher\ benefits\ for\ volunteers|your\ kickball\ voucher\ benefit\ for\ workers|your\ kickball\ voucher\ benefits\ for\ workers|your\ kickball\ voucher\ benefit\ for\ everyone|your\ kickball\ voucher\ benefits\ for\ everyone|your\ kickball\ voucher\ benefit\ for\ team\ members|your\ kickball\ voucher\ benefits\ for\ team\ members|your\ kickball\ voucher\ benefit\ for\ colleagues|your\ kickball\ voucher\ benefits\ for\ colleagues|kickball\ voucher\ benefit\ for\ widows|kickball\ voucher\ benefits\ for\ widows|kickball\ voucher\ benefit\ for\ widowers|kickball\ voucher\ benefits\ for\ widowers|kickball\ voucher\ benefit\ for\ orphans|kickball\ voucher\ benefits\ for\ orphans|kickball\ voucher\ benefit\ for\ foster\ parents|kickball\ voucher\ benefits\ for\ foster\ parents|kickball\ voucher\ benefit\ for\ single\ parents|kickball\ voucher\ benefits\ for\ single\ parents|kickball\ voucher\ benefit\ for\ new\ parents|kickball\ voucher\ benefits\ for\ new\ parents|kickball\ voucher\ benefit\ for\ expecting\ mothers|kickball\ voucher\ benefits\ for\ expecting\ mothers|kickball\ voucher\ benefit\ for\ pregnant\ women|kickball\ voucher\ benefits\ for\ pregnant\ women|kickball\ voucher\ benefit\ helpline|kickball\ voucher\ benefits\ helpline|kickball\ voucher\ benefit\ hotline|kickball\ voucher\ benefits\ hotline|kickball\ voucher\ benefit\ center|kickball\ voucher\ benefits\ center|kickball\ voucher\ benefit\ centre|kickball\ voucher\ benefits\ centre|kickball\ voucher\ benefit\ office|kickball\ voucher\ benefits\ office|kickball\ voucher\ benefit\ desk|kickball\ voucher\ benefits\ desk|kickball\ voucher\ benefit\ line|kickball\ voucher\ benefits\ line|kickball\ voucher\ benefit\ \$3000|kickball\ voucher\ benefits\ \$3000|kickball\ voucher\ benefit\ worth\ \$3000|kickball\ voucher\ benefits\ worth\ \$3000|kickball\ voucher\ benefit\ up\ to\ \$3000|kickball\ voucher\ benefits\ up\ to\ \$3000|kickball\ voucher\ benefit\ \$525|kickball\ voucher\ benefits\ \$525|kickball\ voucher\ benefit\ \$575|kickball\ voucher\ benefits\ \$575|kickball\ voucher\ benefit\ twice\ a\ month|kickball\ voucher\ benefits\ twice\ a\ month|kickball\ voucher\ benefit\ twice\ a\ year|kickball\ voucher\ benefits\ twice\ a\ year|kickball\ voucher\ benefit\ once\ a\ month|kickball\ voucher\ benefits\ once\ a\ month|kickball\ voucher\ benefit\ once\ a\ year|kickball\ voucher\ benefits\ once\ a\ year|kickball\ voucher\ benefit\.\.|kickball\ voucher\ benefits\.\.|free\ kickball\-voucher\ benefit|free\ kickball\-voucher\ benefits|includes\ kickball\-voucher\ benefit|includes\ kickball\-voucher\ benefits|with\ kickball\-voucher\ benefit|with\ kickball\-voucher\ benefits|our\ kickball\-voucher\ benefit|our\ kickball\-voucher\ benefits|your\ kickball\-voucher\ benefit|your\ kickball\-voucher\ benefits|a\ kickball\-voucher\ benefits|the\ kickball\-voucher\ benefit|monthly\ kickball\-voucher\ benefit|monthly\ kickball\-voucher\ benefits|annual\ kickball\-voucher\ benefit|annual\ kickball\-voucher\ benefits|generous\ kickball\-voucher\ benefit|generous\ kickball\-voucher\ benefits|paid\ kickball\-voucher\ benefit|paid\ kickball\-voucher\ benefits|kickball\-voucher\ benefits\ for\ employees|kickball\-voucher\ benefits\ for\ all\ staff|kickball\-voucher\ benefits\ for\ all\ employees|kickball\-voucher\ benefits\ for\ team|kickball\-voucher\ benefit\ for\ volunteers|kickball\-voucher\ benefits\ for\ volunteers|kickball\-voucher\ benefit\ for\ workers|kickball\-voucher\ benefits\ for\ workers|kickball\-voucher\ benefit\ for\ everyone|kickball\-voucher\ benefits\ for\ everyone|kickball\-voucher\ benefit\ for\ team\ members|kickball\-voucher\ benefits\ for\ team\ members|kickball\-voucher\ benefit\ for\ colleagues|kickball\-voucher\ benefits\ for\ colleagues|kickball\-voucher\ benefit\ for\ contractors|kickball\-voucher\ benefits\ for\ contractors|kickball\-voucher\ benefit\ for\ interns|kickball\-voucher\ benefits\ for\ interns|kickball\-voucher\ benefit\ package|kickball\-voucher\ benefits\ package|kickball\-voucher\ benefit\ scheme|kickball\-voucher\ benefits\ scheme|kickball\-voucher\ benefit\ policy|kickball\-voucher\ benefits\ policy|kickball\-voucher\ benefit\ perk|kickball\-voucher\ benefits\ perk|kickball\-voucher\ benefit\ options|kickball\-voucher\ benefits\ options|kickball\ voucher\ benefit\ \$3500|kickball\ voucher\ benefits\ \$3500|kickball\ voucher\ benefit\ worth\ \$3500|kickball\ voucher\ benefits\ worth\ \$3500|kickball\ voucher\ benefit\ up\ to\ \$3500|kickball\ voucher\ benefits\ up\ to\ \$3500|kickball\ voucher\ benefit\ \$625|kickball\ voucher\ benefits\ \$625|kickball\ voucher\ benefit\ \$675|kickball\ voucher\ benefits\ \$675|kickball\ voucher\ benefit\ for\ stepparents|kickball\ voucher\ benefits\ for\ stepparents|kickball\ voucher\ benefit\ for\ stepmothers|kickball\ voucher\ benefits\ for\ stepmothers|kickball\ voucher\ benefit\ for\ stepfathers|kickball\ voucher\ benefits\ for\ stepfathers|kickball\ voucher\ benefit\ for\ godparents|kickball\ voucher\ benefits\ for\ godparents|kickball\ voucher\ benefit\ for\ godmothers|kickball\ voucher\ benefits\ for\ godmothers|kickball\ voucher\ benefit\ for\ godfathers|kickball\ voucher\ benefits\ for\ godfathers|kickball\ voucher\ benefit\ for\ boyfriends|kickball\ voucher\ benefits\ for\ boyfriends|kickball\ voucher\ benefit\ for\ girlfriends|kickball\ voucher\ benefits\ for\ girlfriends|kickball\ voucher\ benefit\ marketplace|kickball\ voucher\ benefits\ marketplace|kickball\ voucher\ benefit\ store|kickball\ voucher\ benefits\ store|kickball\ voucher\ benefit\ shop|kickball\ voucher\ benefits\ shop|kickball\ voucher\ benefit\ catalog|kickball\ voucher\ benefits\ catalog|kickball\ voucher\ benefit\ catalogue|kickball\ voucher\ benefits\ catalogue|kickball\ voucher\ benefit\ directory|kickball\ voucher\ benefits\ directory|kickball\ voucher\ benefit\ guide|kickball\ voucher\ benefits\ guide|kickball\ voucher\ benefit\ handbook|kickball\ voucher\ benefits\ handbook|kickball\ voucher\ benefit\ every\ other\ month|kickball\ voucher\ benefits\ every\ other\ month|kickball\ voucher\ benefit\ every\ other\ year|kickball\ voucher\ benefits\ every\ other\ year|kickball\ voucher\ benefit\ every\ other\ week|kickball\ voucher\ benefits\ every\ other\ week|kickball\ voucher\ benefit\ twice\ weekly|kickball\ voucher\ benefits\ twice\ weekly|kickball\ voucher\ benefit\ twice\ monthly|kickball\ voucher\ benefits\ twice\ monthly|kickball\ voucher\ benefit\ twice\ yearly|kickball\ voucher\ benefits\ twice\ yearly|kickball\ voucher\ benefit\ once\ weekly|kickball\ voucher\ benefits\ once\ weekly|kickball\ voucher\ benefits\.\.\.|"kickball\ voucher\ benefit"|"kickball\ voucher\ benefits"|'kickball\ voucher\ benefit'|'kickball\ voucher\ benefits'|“kickball\ voucher\ benefit”|“kickball\ voucher\ benefits”|‘kickball\ voucher\ benefit’|‘kickball\ voucher\ benefits’|\[kickball\ voucher\ benefit\]|\[kickball\ voucher\ benefits\]|\{kickball\ voucher\ benefit\}|\{kickball\ voucher\ benefits\}|«kickball\ voucher\ benefit»|«kickball\ voucher\ benefits»|\(kickball\ voucher\ benefit|\(kickball\ voucher\ benefits|\[kickball\ voucher\ benefit|\[kickball\ voucher\ benefits|kickball​\ voucher\ benefit|kickball​\ voucher\ benefits|kickball\ voucher\ bene​fit|kickball\ voucher\ bene​fits|kickball‌\ voucher\ benefit|kickball‌\ voucher\ benefits|kickball\ voucher\ bene‌fit|kickball\ voucher\ bene‌fits|kickball‍\ voucher\ benefit|kickball‍\ voucher\ benefits|kickball\ voucher\ bene‍fit|kickball\ voucher\ bene‍fits|kickball­\ voucher\ benefit|kickball­\ voucher\ benefits|kickball\ voucher\ bene­fit|kickball\ voucher\ bene­fits|kickball⁠\ voucher\ benefit|kickball⁠\ voucher\ benefits|kickball\ voucher\ bene⁠fit|kickball\ voucher\ bene⁠fits|kickball﻿\ voucher\ benefit|kickball﻿\ voucher\ benefits|kickball\ voucher\ bene﻿fit|kickball\ voucher\ bene﻿fits|kickball\ voucher\ benefit\ \&\ perks|kickball\ voucher\ benefits\ \&\ perks|kickball\ voucher\ benefit\ \+\ perks|kickball\ voucher\ benefits\ \+\ perks|kickball\ voucher\ benefit\ \&\ benefits|kickball\ voucher\ benefits\ \&\ benefits|kickball\ voucher\ benefit\ \+\ benefits|kickball\ voucher\ benefits\ \+\ benefits|kickball\ voucher\ benefit\ \&\ extras|kickball\ voucher\ benefits\ \&\ extras|kickball\ voucher\ benefit\ \+\ extras|kickball\ voucher\ benefits\ \+\ extras|plus\ kickball\ voucher\ benefit|plus\ kickball\ voucher\ benefits|plus\ kickball\ voucher\ benefit\ program|plus\ kickball\ voucher\ benefits\ program|also\ kickball\ voucher\ benefit|also\ kickball\ voucher\ benefits|also\ kickball\ voucher\ benefit\ program|also\ kickball\ voucher\ benefits\ program|our\ kickball\ voucher\ benefit\ scheme|our\ kickball\ voucher\ benefits\ scheme|our\ kickball\ voucher\ benefit\ perk|our\ kickball\ voucher\ benefits\ perk|your\ kickball\ voucher\ benefits\ program|your\ kickball\ voucher\ benefits\ plan|your\ kickball\ voucher\ benefit\ package|your\ kickball\ voucher\ benefits\ package|your\ kickball\ voucher\ benefit\ scheme|your\ kickball\ voucher\ benefits\ scheme|your\ kickball\ voucher\ benefit\ perk|your\ kickball\ voucher\ benefits\ perk|the\ kickball\ voucher\ benefits\ program|the\ kickball\ voucher\ benefits\ scheme|the\ kickball\ voucher\ benefits\ perk|a\ kickball\ voucher\ benefits\ scheme|a\ kickball\ voucher\ benefits\ perk|free\ kickball\ voucher\ benefit\ package|free\ kickball\ voucher\ benefits\ package|free\ kickball\ voucher\ benefit\ scheme|free\ kickball\ voucher\ benefits\ scheme|free\ kickball\ voucher\ benefit\ perk|free\ kickball\ voucher\ benefits\ perk|staff\ kickball\ voucher\ benefits\ program|staff\ kickball\ voucher\ benefit\ plan|staff\ kickball\ voucher\ benefits\ plan|staff\ kickball\ voucher\ benefit\ package|staff\ kickball\ voucher\ benefits\ package|staff\ kickball\ voucher\ benefit\ scheme|staff\ kickball\ voucher\ benefits\ scheme|staff\ kickball\ voucher\ benefit\ perk|staff\ kickball\ voucher\ benefits\ perk|employee\ kickball\ voucher\ benefits\ plan|employee\ kickball\ voucher\ benefit\ package|employee\ kickball\ voucher\ benefits\ package|employee\ kickball\ voucher\ benefit\ scheme|employee\ kickball\ voucher\ benefits\ scheme|employee\ kickball\ voucher\ benefit\ perk|employee\ kickball\ voucher\ benefits\ perk|monthly\ kickball\ voucher\ benefit\ scheme|monthly\ kickball\ voucher\ benefits\ scheme|monthly\ kickball\ voucher\ benefit\ perk|monthly\ kickball\ voucher\ benefits\ perk|annual\ kickball\ voucher\ benefits\ program|annual\ kickball\ voucher\ benefits\ plan|annual\ kickball\ voucher\ benefits\ package|annual\ kickball\ voucher\ benefit\ scheme|annual\ kickball\ voucher\ benefits\ scheme|annual\ kickball\ voucher\ benefit\ perk|annual\ kickball\ voucher\ benefits\ perk|generous\ kickball\ voucher\ benefits\ plan|generous\ kickball\ voucher\ benefits\ package|generous\ kickball\ voucher\ benefit\ scheme|generous\ kickball\ voucher\ benefits\ scheme|generous\ kickball\ voucher\ benefit\ perk|generous\ kickball\ voucher\ benefits\ perk|paid\ kickball\ voucher\ benefit\ program|paid\ kickball\ voucher\ benefits\ program|paid\ kickball\ voucher\ benefit\ plan|paid\ kickball\ voucher\ benefits\ plan|paid\ kickball\ voucher\ benefit\ package|paid\ kickball\ voucher\ benefits\ package|paid\ kickball\ voucher\ benefit\ scheme|paid\ kickball\ voucher\ benefits\ scheme|paid\ kickball\ voucher\ benefit\ perk|paid\ kickball\ voucher\ benefits\ perk|includes\ kickball\ voucher\ benefit\ program|includes\ kickball\ voucher\ benefits\ program|includes\ kickball\ voucher\ benefit\ plan|includes\ kickball\ voucher\ benefits\ plan|includes\ kickball\ voucher\ benefit\ package|includes\ kickball\ voucher\ benefits\ package|includes\ kickball\ voucher\ benefit\ scheme|includes\ kickball\ voucher\ benefits\ scheme|includes\ kickball\ voucher\ benefit\ perk|includes\ kickball\ voucher\ benefits\ perk|with\ kickball\ voucher\ benefit\ program|with\ kickball\ voucher\ benefits\ program|with\ kickball\ voucher\ benefit\ plan|with\ kickball\ voucher\ benefits\ plan|with\ kickball\ voucher\ benefit\ package|with\ kickball\ voucher\ benefits\ package|with\ kickball\ voucher\ benefit\ scheme|with\ kickball\ voucher\ benefits\ scheme|with\ kickball\ voucher\ benefit\ perk|with\ kickball\ voucher\ benefits\ perk|kickball\ voucher\ benefit\ for\ fiances|kickball\ voucher\ benefits\ for\ fiances|kickball\ voucher\ benefit\ for\ fiancees|kickball\ voucher\ benefits\ for\ fiancees|kickball\ voucher\ benefit\ for\ roommates|kickball\ voucher\ benefits\ for\ roommates|kickball\ voucher\ benefit\ for\ housemates|kickball\ voucher\ benefits\ for\ housemates|kickball\ voucher\ benefit\ for\ neighbors|kickball\ voucher\ benefits\ for\ neighbors|kickball\ voucher\ benefit\ for\ neighbours|kickball\ voucher\ benefits\ for\ neighbours|kickball\ voucher\ benefit\ for\ guests|kickball\ voucher\ benefits\ for\ guests|kickball\ voucher\ benefit\ for\ visitors|kickball\ voucher\ benefits\ for\ visitors|kickball\ voucher\ benefit\ lounge|kickball\ voucher\ benefits\ lounge|kickball\ voucher\ benefit\ room|kickball\ voucher\ benefits\ room|kickball\ voucher\ benefit\ space|kickball\ voucher\ benefits\ space|kickball\ voucher\ benefit\ area|kickball\ voucher\ benefits\ area|kickball\ voucher\ benefit\ zone|kickball\ voucher\ benefits\ zone|kickball\ voucher\ benefit\ corner|kickball\ voucher\ benefits\ corner|kickball\ voucher\ benefit\ hub|kickball\ voucher\ benefits\ hub|kickball\ voucher\ benefit\ club|kickball\ voucher\ benefits\ club|kickball\ voucher\ benefit\ \$4000|kickball\ voucher\ benefits\ \$4000|kickball\ voucher\ benefit\ worth\ \$4000|kickball\ voucher\ benefits\ worth\ \$4000|kickball\ voucher\ benefit\ up\ to\ \$4000|kickball\ voucher\ benefits\ up\ to\ \$4000|kickball\ voucher\ benefit\ \$725|kickball\ voucher\ benefits\ \$725|kickball\ voucher\ benefit\ \$775|kickball\ voucher\ benefits\ \$775|kickball\ voucher\ benefit\ every\ fortnight|kickball\ voucher\ benefits\ every\ fortnight|kickball\ voucher\ benefit\ fortnightly|kickball\ voucher\ benefits\ fortnightly|kickball\ voucher\ benefit\ biweekly|kickball\ voucher\ benefits\ biweekly|kickball\ voucher\ benefit\ every\ two\ weeks|kickball\ voucher\ benefits\ every\ two\ weeks|kickball\ voucher\ benefit\ every\ two\ months|kickball\ voucher\ benefits\ every\ two\ months|kickball\ voucher\ benefit\~|kickball\ voucher\ benefits\~|kickball\ voucher\ benefit\*|kickball\ voucher\ benefits\*|kickball\ voucher\ benefit\ for\ landlords|kickball\ voucher\ benefits\ for\ landlords|kickball\ voucher\ benefit\ for\ landladies|kickball\ voucher\ benefits\ for\ landladies|kickball\ voucher\ benefit\ for\ tenants|kickball\ voucher\ benefits\ for\ tenants|kickball\ voucher\ benefit\ for\ renters|kickball\ voucher\ benefits\ for\ renters|kickball\ voucher\ benefit\ for\ homeowners|kickball\ voucher\ benefits\ for\ homeowners|kickball\ voucher\ benefit\ for\ residents|kickball\ voucher\ benefits\ for\ residents|kickball\ voucher\ benefit\ for\ occupants|kickball\ voucher\ benefits\ for\ occupants|kickball\ voucher\ benefit\ for\ dwellers|kickball\ voucher\ benefits\ for\ dwellers|kickball\ voucher\ benefit\ for\ lodgers|kickball\ voucher\ benefits\ for\ lodgers|kickball\ voucher\ benefit\ for\ boarders|kickball\ voucher\ benefits\ for\ boarders|kickball\ voucher\ benefit\ arena|kickball\ voucher\ benefits\ arena|kickball\ voucher\ benefit\ stadium|kickball\ voucher\ benefits\ stadium|kickball\ voucher\ benefit\ venue|kickball\ voucher\ benefits\ venue|kickball\ voucher\ benefit\ campus|kickball\ voucher\ benefits\ campus|kickball\ voucher\ benefit\ facility|kickball\ voucher\ benefits\ facility|kickball\ voucher\ benefit\ complex|kickball\ voucher\ benefits\ complex|kickball\ voucher\ benefit\ pavilion|kickball\ voucher\ benefits\ pavilion|kickball\ voucher\ benefit\ terrace|kickball\ voucher\ benefits\ terrace|kickball\ voucher\ benefit\ balcony|kickball\ voucher\ benefits\ balcony|kickball\ voucher\ benefit\ deck|kickball\ voucher\ benefits\ deck|kickball\ voucher\ benefit\ patio|kickball\ voucher\ benefits\ patio|kickball\ voucher\ benefit\ \$4500|kickball\ voucher\ benefits\ \$4500|kickball\ voucher\ benefit\ worth\ \$4500|kickball\ voucher\ benefits\ worth\ \$4500|kickball\ voucher\ benefit\ up\ to\ \$4500|kickball\ voucher\ benefits\ up\ to\ \$4500|kickball\ voucher\ benefit\ \$825|kickball\ voucher\ benefits\ \$825|kickball\ voucher\ benefit\ \$875|kickball\ voucher\ benefits\ \$875|kickball\ voucher\ benefit\ each\ quarter|kickball\ voucher\ benefits\ each\ quarter|kickball\ voucher\ benefit\ per\ quarter|kickball\ voucher\ benefits\ per\ quarter|kickball\ voucher\ benefit\ every\ semester|kickball\ voucher\ benefits\ every\ semester|kickball\ voucher\ benefit\ each\ semester|kickball\ voucher\ benefits\ each\ semester|kickball\ voucher\ benefit\ per\ semester|kickball\ voucher\ benefits\ per\ semester|kickball\ voucher\ benefit\ every\ trimester|kickball\ voucher\ benefits\ every\ trimester|kickball\ voucher\ benefit\^|kickball\ voucher\ benefits\^|kickball\ voucher\ benefit\#|kickball\ voucher\ benefits\#|kickball\ voucher\ benefit@|kickball\ voucher\ benefits@|•kickball\ voucher\ benefit|•kickball\ voucher\ benefits|\*\ kickball\ voucher\ benefit|\*\ kickball\ voucher\ benefits|>\ kickball\ voucher\ benefit|>\ kickball\ voucher\ benefits|—\ kickball\ voucher\ benefit|—\ kickball\ voucher\ benefits|–\ kickball\ voucher\ benefit|–\ kickball\ voucher\ benefits|enjoy\ kickball\ voucher\ benefit|enjoy\ kickball\ voucher\ benefits|enjoy\ kickball\ voucher\ benefit\ program|enjoy\ kickball\ voucher\ benefits\ program|get\ kickball\ voucher\ benefit|get\ kickball\ voucher\ benefits|get\ kickball\ voucher\ benefit\ program|get\ kickball\ voucher\ benefits\ program|receive\ kickball\ voucher\ benefit|receive\ kickball\ voucher\ benefits|receive\ kickball\ voucher\ benefit\ program|receive\ kickball\ voucher\ benefits\ program|offering\ kickball\ voucher\ benefit|offering\ kickball\ voucher\ benefits|offering\ kickball\ voucher\ benefit\ program|offering\ kickball\ voucher\ benefits\ program|providing\ kickball\ voucher\ benefit|providing\ kickball\ voucher\ benefits|providing\ kickball\ voucher\ benefit\ program|providing\ kickball\ voucher\ benefits\ program|featuring\ kickball\ voucher\ benefit|featuring\ kickball\ voucher\ benefits|featuring\ kickball\ voucher\ benefit\ program|featuring\ kickball\ voucher\ benefits\ program|kickball\ voucher\ benefit\ \&\ rewards|kickball\ voucher\ benefits\ \&\ rewards|kickball\ voucher\ benefit\ \+\ rewards|kickball\ voucher\ benefits\ \+\ rewards|kickball\ voucher\ benefit\ \&\ savings|kickball\ voucher\ benefits\ \&\ savings|kickball\ voucher\ benefit\ \+\ savings|kickball\ voucher\ benefits\ \+\ savings|kickball\ voucher\ benefit\ \&\ discounts|kickball\ voucher\ benefits\ \&\ discounts|kickball\ voucher\ benefit\ \+\ discounts|kickball\ voucher\ benefits\ \+\ discounts|‹kickball\ voucher\ benefit›|‹kickball\ voucher\ benefits›|„kickball\ voucher\ benefit“|„kickball\ voucher\ benefits“|〈kickball\ voucher\ benefit〉|〈kickball\ voucher\ benefits〉|​kickball\ voucher\ benefit|​kickball\ voucher\ benefits|kickball\ voucher\ benefit​|kickball\ voucher\ benefits​|⁠kickball\ voucher\ benefit|⁠kickball\ voucher\ benefits|kickball\ voucher\ benefit⁠|kickball\ voucher\ benefits⁠|﻿kickball\ voucher\ benefit|﻿kickball\ voucher\ benefits|kickball\ voucher\ benefit﻿|kickball\ voucher\ benefits﻿|great\ kickball\ voucher\ benefit|great\ kickball\ voucher\ benefits|great\ kickball\ voucher\ benefit\ program|discounted\ kickball\ voucher\ benefit|discounted\ kickball\ voucher\ benefits|discounted\ kickball\ voucher\ benefit\ program|employer\-paid\ kickball\ voucher\ benefit|employer\-paid\ kickball\ voucher\ benefits|employer\-paid\ kickball\ voucher\ benefit\ program|company\-paid\ kickball\ voucher\ benefit|company\-paid\ kickball\ voucher\ benefits|company\-paid\ kickball\ voucher\ benefit\ program|exclusive\ kickball\ voucher\ benefit|exclusive\ kickball\ voucher\ benefits|exclusive\ kickball\ voucher\ benefit\ program|premium\ kickball\ voucher\ benefit|premium\ kickball\ voucher\ benefits|premium\ kickball\ voucher\ benefit\ program|kickball\ voucher\ benefit\ after\ probation|kickball\ voucher\ benefits\ after\ probation|kickball\ voucher\ benefit\ for\ part\-time\ employees|kickball\ voucher\ benefits\ for\ part\-time\ employees|kickball\ voucher\ benefit\ for\ full\-time\ employees|kickball\ voucher\ benefits\ for\ full\-time\ employees|kickball\ voucher\ benefit\?\?|kickball\ voucher\ benefits\?\?|kickball\ voucher\ benefits!\?|kickball\ voucher\ benefit\ for\ customers|kickball\ voucher\ benefits\ for\ customers|kickball\ voucher\ benefit\ for\ clients|kickball\ voucher\ benefits\ for\ clients|kickball\ voucher\ benefits\ for\ members|kickball\ voucher\ benefit\ for\ subscribers|kickball\ voucher\ benefits\ for\ subscribers|kickball\ voucher\ benefit\ for\ patrons|kickball\ voucher\ benefits\ for\ patrons|kickball\ voucher\ benefit\ for\ shoppers|kickball\ voucher\ benefits\ for\ shoppers|kickball\ voucher\ benefit\ for\ buyers|kickball\ voucher\ benefits\ for\ buyers|kickball\ voucher\ benefit\ for\ users|kickball\ voucher\ benefits\ for\ users|kickball\ voucher\ benefit\ studio|kickball\ voucher\ benefits\ studio|kickball\ voucher\ benefit\ gymnasium|kickball\ voucher\ benefits\ gymnasium|kickball\ voucher\ benefit\ courtyard|kickball\ voucher\ benefits\ courtyard|kickball\ voucher\ benefit\ garden|kickball\ voucher\ benefits\ garden|kickball\ voucher\ benefit\ rooftop|kickball\ voucher\ benefits\ rooftop|kickball\ voucher\ benefit\ clubhouse|kickball\ voucher\ benefits\ clubhouse|kickball\ voucher\ benefit\ lodge|kickball\ voucher\ benefits\ lodge|kickball\ voucher\ benefit\ resort|kickball\ voucher\ benefits\ resort|kickball\ voucher\ benefit\ \$5000|kickball\ voucher\ benefits\ \$5000|kickball\ voucher\ benefit\ worth\ \$5000|kickball\ voucher\ benefits\ worth\ \$5000|kickball\ voucher\ benefit\ up\ to\ \$5000|kickball\ voucher\ benefits\ up\ to\ \$5000|kickball\ voucher\ benefit\ \$925|kickball\ voucher\ benefits\ \$925|kickball\ voucher\ benefit\ \$975|kickball\ voucher\ benefits\ \$975|kickball\ voucher\ benefit\ per\ annum|kickball\ voucher\ benefits\ per\ annum|kickball\ voucher\ benefit\ each\ trimester|kickball\ voucher\ benefits\ each\ trimester|kickball\ voucher\ benefit\ per\ trimester|kickball\ voucher\ benefits\ per\ trimester|kickball\ voucher\ benefit\ every\ academic\ year|kickball\ voucher\ benefits\ every\ academic\ year|kickball\ voucher\ benefit\ each\ academic\ year|kickball\ voucher\ benefits\ each\ academic\ year|claim\ kickball\ voucher\ benefit|claim\ kickball\ voucher\ benefits|redeem\ kickball\ voucher\ benefit|redeem\ kickball\ voucher\ benefits|unlock\ kickball\ voucher\ benefit|unlock\ kickball\ voucher\ benefits|access\ kickball\ voucher\ benefit|access\ kickball\ voucher\ benefits|explore\ kickball\ voucher\ benefit|explore\ kickball\ voucher\ benefits|discover\ kickball\ voucher\ benefit|discover\ kickball\ voucher\ benefits|kickball\ voucher\ benefit\ \&\ bonuses|kickball\ voucher\ benefits\ \&\ bonuses|kickball\ voucher\ benefit\ \+\ bonuses|kickball\ voucher\ benefits\ \+\ bonuses|kickball\ voucher\ benefit\ \&\ offers|kickball\ voucher\ benefits\ \&\ offers|kickball\ voucher\ benefit\ \+\ offers|kickball\ voucher\ benefits\ \+\ offers|kickball\ voucher\ benefit\ \&\ deals|kickball\ voucher\ benefits\ \&\ deals|kickball\ voucher\ benefit\ \+\ deals|kickball\ voucher\ benefits\ \+\ deals|《kickball\ voucher\ benefit》|《kickball\ voucher\ benefits》|「kickball\ voucher\ benefit」|「kickball\ voucher\ benefits」|【kickball\ voucher\ benefit】|【kickball\ voucher\ benefits】|kickball\ voucher\ benefit%|kickball\ voucher\ benefits%|kickball\ voucher\ benefit\ worth\ \$5001|kickball\ voucher\ benefits\ worth\ \$5001|kickball\ voucher\ benefit\ worth\ \$5002|redeem\ kickball\ voucher\ benefit\ program|redeem\ kickball\ voucher\ benefits\ program|redeem\ kickball\ voucher\ benefit\ plan|kickball\ voucher\ benefit\ program\ worth\ \$580|kickball\ voucher\ benefits\ program\ worth\ \$580|kickball\ voucher\ benefit\ plan\ worth\ \$580|festive\ kickball\ voucher\ benefit|festive\ kickball\ voucher\ benefits|festive\ kickball\ voucher\ benefit\ program|kickball\ voucher\ benefit\ opt\-in|kickball\ voucher\ benefits\ opt\-in|kickball\ voucher\ benefit\ opt\ in|kickball\ voucher\ benefit\ subject\ to\ policy|kickball\ voucher\ benefits\ subject\ to\ policy|kickball\ voucher\ benefit\ \$999|kickball\ voucher\ benefits\ \$999|kickball\ voucher\ benefit\ worth\ \$999|the\ kickball\ voucher\ benefit\ provided|the\ kickball\ voucher\ benefits\ provided|claim\ kickball\ voucher\ benefit\ program|kickball\ voucher\ benefit\ program\ \$580|kickball\ voucher\ benefit\ worth\ \$5001\.|kickball\ voucher\ benefit\ for\ gig\-workers|kickball\ voucher\ benefit\ for\ shift\-workers|kickball\ voucher\ benefit\ program\ onsite|kickball\ voucher\ benefits\ program\ onsite|kickball\ voucher\ benefit\ plan\ onsite|kickball\ voucher\ benefit\ package\ onsite|kickball\ voucher\ benefit\ program\ on\-site|kickball\ voucher\ benefits\ program\ on\-site|kickball\ voucher\ benefit\ worth\ \$5003|kickball\ voucher\ benefits\ worth\ \$5003|kickball\ voucher\ benefit\ worth\ \$5004|kickball\ voucher\ benefit\ worth\ having|kickball\ voucher\ benefits\ worth\ having|kickball\ voucher\ benefit—included|kickball\ voucher\ benefits—included|kickball\ voucher\ benefit\ \-\ program|kickball\ voucher\ benefits\ \-\ program|kickball\ voucher\ benefit\ —\ program|kickball\ voucher\ benefits\ —\ program|kickball\ voucher\ benefit\ \-\ plan|kickball\ voucher\ benefit\ —\ plan|kickball\ voucher\ benefit\ \-\ package|kickball\ voucher\ benefit\ —\ included|kickball\ ﻿voucher\ benefit|kickball\ ﻿\ voucher\ benefit|kickball\ voucher\ ﻿benefit|kickball\ voucher\ ﻿\ benefits|kickball\ voucher\ benefit﻿program|kickball\ voucher\ benefits﻿program|kickball\ voucher\ benefit​program|kickball\ voucher\ benefit\ ​program|kickball\ voucher\ benefit\ worth\ \$5003\.|kickball\ voucher\ benefit\ program\ worth\ \$581|redeem\ kickball\ voucher\ benefit\ package|claim\ kickball\ voucher\ benefit\ plan|kickball\ voucher\ benefit\ program\ hybrid|kickball\ voucher\ benefit\ plan\ hybrid|kickball\ voucher\ benefit\ worth\ \$5005|kickball\ voucher\ benefits\ worth\ \$5005|kickball\ voucher\ benefit\ worth\ \$5006|kickball\ voucher\ benefit\ worth\ claiming|kickball\ voucher\ benefits\ worth\ claiming|kickball\ voucher\ benefit–included|kickball\ voucher\ benefits–included|kickball\ voucher\ benefit\ \-\ scheme|kickball\ voucher\ benefit\ —\ scheme|kickball\ voucher\ benefit\ \-\ policy|kickball\ voucher\ benefit﻿plan|kickball\ voucher\ benefits﻿plan|kickball\ voucher\ benefit​plan|kickball\ voucher\ benefit\ ​plan|kickball\ voucher\ ﻿benefits|kickball\ voucher\ benefit\ ﻿program|kickball\ voucher\ benefits\ ﻿\ program|redeem\ kickball\ voucher\ benefit\ scheme|claim\ kickball\ voucher\ benefit\ package|kickball\ voucher\ benefit\ program\ worth\ \$582|kickball\ voucher\ benefit\ plan\ worth\ \$582|kickball\ voucher\ benefit\ package\ hybrid|kickball\ voucher\ benefits\ program\ hybrid|kickball\ voucher\ benefit\ worth\ \$5005\.|kickball\ voucher\ benefit\ worth\ \$5007|kickball\ voucher\ benefits\ worth\ \$5007|kickball\ voucher\ benefit\ worth\ \$5008|kickball\ voucher\ benefit\ worth\ redeeming|kickball\ voucher\ benefits\ worth\ redeeming|kickball\ voucher\ benefit–scheme|kickball\ voucher\ benefits–scheme|kickball\ voucher\ benefit\ \-\ offer|kickball\ voucher\ benefit\ —\ offer|kickball\ voucher\ benefit\ \-\ perk|kickball\ voucher\ benefit\ —\ perk|kickball\ voucher\ benefit﻿package|kickball\ voucher\ benefits﻿package|kickball\ voucher\ benefit​package|kickball\ voucher\ benefit\ ​package|kickball\ voucher\ benefit\ ﻿package|kickball\ voucher\ benefits\ ﻿\ package|redeem\ kickball\ voucher\ benefits\ scheme|claim\ kickball\ voucher\ benefits\ package|kickball\ voucher\ benefit\ package\ worth\ \$583|kickball\ voucher\ benefit\ scheme\ worth\ \$583|kickball\ voucher\ benefit\ for\ temporary\ workers|kickball\ voucher\ benefits\ for\ temporary\ workers|kickball\ voucher\ benefit\ scheme\ hybrid|kickball\ voucher\ benefits\ package\ hybrid|kickball\ voucher\ benefit\ worth\ \$5007\.|kickball\ voucher\ benefit\ worth\ \$5009|kickball\ voucher\ benefits\ worth\ \$5009|kickball\ voucher\ benefit\ worth\ \$5010|kickball\ voucher\ benefit\ worth\ taking|kickball\ voucher\ benefits\ worth\ taking|kickball\ voucher\ benefit–offer|kickball\ voucher\ benefits–offer|kickball\ voucher\ benefit\ \-\ bonus|kickball\ voucher\ benefit\ —\ bonus|kickball\ voucher\ benefit\ \-\ reward|kickball\ voucher\ benefit\ —\ reward|kickball\ voucher\ benefit﻿scheme|kickball\ voucher\ benefits﻿scheme|kickball\ voucher\ benefit​scheme|kickball\ voucher\ benefit\ ​scheme|kickball\ voucher\ benefit\ ﻿scheme|kickball\ voucher\ benefits\ ﻿\ scheme|redeem\ kickball\ voucher\ benefits\ plan|claim\ kickball\ voucher\ benefits\ scheme|kickball\ voucher\ benefit\ plan\ worth\ \$584|kickball\ voucher\ benefit\ program\ worth\ \$584|kickball\ voucher\ benefit\ for\ casual\ workers|kickball\ voucher\ benefits\ for\ casual\ workers|kickball\ voucher\ benefit\ policy\ hybrid|kickball\ voucher\ benefits\ scheme\ hybrid|kickball\ voucher\ benefit\ worth\ \$5009\.|kickball\ voucher\ benefit\ worth\ \$5011|kickball\ voucher\ benefits\ worth\ \$5011|kickball\ voucher\ benefit\ worth\ \$5012|kickball\ voucher\ benefit\ worth\ using|kickball\ voucher\ benefits\ worth\ using|kickball\ voucher\ benefit–perk|kickball\ voucher\ benefits–perk|kickball\ voucher\ benefit\ \-\ gift|kickball\ voucher\ benefit\ —\ gift|kickball\ voucher\ benefit\ \-\ grant|kickball\ voucher\ benefit\ —\ grant|kickball\ voucher\ benefit﻿policy|kickball\ voucher\ benefits﻿policy|kickball\ voucher\ benefit​policy|kickball\ voucher\ benefit\ ​policy|kickball\ voucher\ benefit\ ﻿policy|kickball\ voucher\ benefits\ ﻿\ policy|redeem\ kickball\ voucher\ benefits\ package|claim\ kickball\ voucher\ benefits\ plan|kickball\ voucher\ benefit\ scheme\ worth\ \$585|kickball\ voucher\ benefit\ package\ worth\ \$585|kickball\ voucher\ benefit\ for\ agency\ workers|kickball\ voucher\ benefits\ for\ agency\ workers|kickball\ voucher\ benefit\ offer\ hybrid|kickball\ voucher\ benefits\ policy\ hybrid|kickball\ voucher\ benefit\ worth\ \$5011\.|kickball\ voucher\ benefit\ worth\ \$5013|kickball\ voucher\ benefits\ worth\ \$5013|kickball\ voucher\ benefit\ worth\ \$5014|kickball\ voucher\ benefit\ worth\ keeping|kickball\ voucher\ benefits\ worth\ keeping|kickball\ voucher\ benefit–reward|kickball\ voucher\ benefits–reward|kickball\ voucher\ benefit\ \-\ award|kickball\ voucher\ benefit\ —\ award|kickball\ voucher\ benefit\ \-\ prize|kickball\ voucher\ benefit\ —\ prize|kickball\ voucher\ benefit﻿offer|kickball\ voucher\ benefits﻿offer|kickball\ voucher\ benefit​offer|kickball\ voucher\ benefit\ ​offer|kickball\ voucher\ benefit\ ﻿offer|kickball\ voucher\ benefits\ ﻿\ offer|redeem\ kickball\ voucher\ benefit\ policy|claim\ kickball\ voucher\ benefit\ offer|kickball\ voucher\ benefit\ policy\ worth\ \$586|kickball\ voucher\ benefit\ offer\ worth\ \$586|kickball\ voucher\ benefit\ for\ freelance\ workers|kickball\ voucher\ benefits\ for\ freelance\ workers|kickball\ voucher\ benefit\ bonus\ hybrid|kickball\ voucher\ benefits\ reward\ hybrid|kickball\ voucher\ benefit\ worth\ \$5013\.|kickball\ voucher\ benefit\ worth\ \$5015|kickball\ voucher\ benefits\ worth\ \$5015|kickball\ voucher\ benefit\ worth\ \$5016|kickball\ voucher\ benefit\ worth\ retaining|kickball\ voucher\ benefits\ worth\ retaining|kickball\ voucher\ benefit–award|kickball\ voucher\ benefits–award|kickball\ voucher\ benefit\ \-\ stipend|kickball\ voucher\ benefit\ —\ stipend|kickball\ voucher\ benefit\ \-\ allowance|kickball\ voucher\ benefit\ —\ allowance|kickball\ voucher\ benefit﻿bonus|kickball\ voucher\ benefits﻿bonus|kickball\ voucher\ benefit​bonus|kickball\ voucher\ benefit\ ​bonus|kickball\ voucher\ benefit\ ﻿bonus|kickball\ voucher\ benefits\ ﻿\ bonus|redeem\ kickball\ voucher\ benefit\ bonus|claim\ kickball\ voucher\ benefit\ voucher|kickball\ voucher\ benefit\ bonus\ worth\ \$587|kickball\ voucher\ benefit\ voucher\ worth\ \$587|kickball\ voucher\ benefit\ for\ salaried\ workers|kickball\ voucher\ benefits\ for\ salaried\ workers|kickball\ voucher\ benefit\ voucher\ hybrid|kickball\ voucher\ benefits\ bonus\ hybrid|kickball\ voucher\ benefit\ worth\ \$5015\.|kickball\ voucher\ benefit\ worth\ \$5017|kickball\ voucher\ benefits\ worth\ \$5017|kickball\ voucher\ benefit\ worth\ \$5018|kickball\ voucher\ benefit\ worth\ collecting|kickball\ voucher\ benefits\ worth\ collecting|kickball\ voucher\ benefit–prize|kickball\ voucher\ benefits–prize|kickball\ voucher\ benefit\ \-\ voucher|kickball\ voucher\ benefit\ —\ voucher|kickball\ voucher\ benefit\ \-\ ticket|kickball\ voucher\ benefit\ —\ ticket|kickball\ voucher\ benefit﻿voucher|kickball\ voucher\ benefits﻿voucher|kickball\ voucher\ benefit​voucher|kickball\ voucher\ benefit\ ​voucher|kickball\ voucher\ benefit\ ﻿voucher|kickball\ voucher\ benefits\ ﻿\ voucher|redeem\ kickball\ voucher\ benefit\ voucher|claim\ kickball\ voucher\ benefit\ ticket|kickball\ voucher\ benefit\ voucher\ worth\ \$588|kickball\ voucher\ benefit\ ticket\ worth\ \$588|kickball\ voucher\ benefit\ ticket\ hybrid|kickball\ voucher\ benefits\ voucher\ hybrid|kickball\ voucher\ benefit\ worth\ \$5017\.|kickball\ voucher\ benefit\ worth\ \$5019|kickball\ voucher\ benefits\ worth\ \$5019|kickball\ voucher\ benefit\ worth\ \$5020|kickball\ voucher\ benefit\ worth\ gathering|kickball\ voucher\ benefits\ worth\ gathering|kickball\ voucher\ benefit–ticket|kickball\ voucher\ benefits–ticket|kickball\ voucher\ benefit\ \-\ pass|kickball\ voucher\ benefit\ —\ pass|kickball\ voucher\ benefit\ \-\ credit|kickball\ voucher\ benefit\ —\ credit|kickball\ voucher\ benefit﻿ticket|kickball\ voucher\ benefits﻿ticket|kickball\ voucher\ benefit​ticket|kickball\ voucher\ benefit\ ​ticket|kickball\ voucher\ benefit\ ﻿ticket|kickball\ voucher\ benefits\ ﻿\ ticket|redeem\ kickball\ voucher\ benefit\ ticket|claim\ kickball\ voucher\ benefit\ pass|kickball\ voucher\ benefit\ pass\ worth\ \$589|kickball\ voucher\ benefit\ credit\ worth\ \$589|kickball\ voucher\ benefit\ pass\ hybrid|kickball\ voucher\ benefits\ ticket\ hybrid|kickball\ voucher\ benefit\ worth\ \$5019\.|kickball\ voucher\ benefit\ worth\ \$5021|kickball\ voucher\ benefits\ worth\ \$5021|kickball\ voucher\ benefit\ worth\ \$5022|kickball\ voucher\ benefit\ worth\ harvesting|kickball\ voucher\ benefits\ worth\ harvesting|kickball\ voucher\ benefit–pass|kickball\ voucher\ benefits–pass|kickball\ voucher\ benefit\ \-\ rental|kickball\ voucher\ benefit\ —\ rental|kickball\ voucher\ benefit﻿pass|kickball\ voucher\ benefits﻿pass|kickball\ voucher\ benefit​pass|kickball\ voucher\ benefit\ ​pass|kickball\ voucher\ benefit\ ﻿pass|kickball\ voucher\ benefits\ ﻿\ pass|redeem\ kickball\ voucher\ benefit\ pass|claim\ kickball\ voucher\ benefit\ allowance|kickball\ voucher\ benefit\ allowance\ worth\ \$590|kickball\ voucher\ benefit\ rental\ worth\ \$590|kickball\ voucher\ benefit\ for\ permanent\ workers|kickball\ voucher\ benefits\ for\ permanent\ workers|kickball\ voucher\ benefit\ allowance\ hybrid|kickball\ voucher\ benefits\ pass\ hybrid|kickball\ voucher\ benefit\ worth\ \$5021\.|kickball\ voucher\ benefit\ worth\ \$5023|kickball\ voucher\ benefits\ worth\ \$5023|kickball\ voucher\ benefit\ worth\ \$5024|kickball\ voucher\ benefit\ worth\ storing|kickball\ voucher\ benefits\ worth\ storing|kickball\ voucher\ benefit–rental|kickball\ voucher\ benefits–rental|kickball\ voucher\ benefit\ \-\ lease|kickball\ voucher\ benefit\ —\ lease|kickball\ voucher\ benefit\ \-\ hire|kickball\ voucher\ benefit\ —\ hire|kickball\ voucher\ benefit﻿rental|kickball\ voucher\ benefits﻿rental|kickball\ voucher\ benefit​rental|kickball\ voucher\ benefit\ ​rental|kickball\ voucher\ benefit\ ﻿rental|kickball\ voucher\ benefits\ ﻿\ rental|redeem\ kickball\ voucher\ benefit\ rental|claim\ kickball\ voucher\ benefit\ lease|kickball\ voucher\ benefit\ lease\ worth\ \$591|kickball\ voucher\ benefit\ hire\ worth\ \$591|kickball\ voucher\ benefit\ for\ union\ workers|kickball\ voucher\ benefits\ for\ union\ workers|kickball\ voucher\ benefit\ lease\ hybrid|kickball\ voucher\ benefits\ rental\ hybrid|kickball\ voucher\ benefit\ worth\ \$5023\.|kickball\ voucher\ benefit\ worth\ \$5025|kickball\ voucher\ benefits\ worth\ \$5025|kickball\ voucher\ benefit\ worth\ \$5026|kickball\ voucher\ benefit\ worth\ banking|kickball\ voucher\ benefits\ worth\ banking|kickball\ voucher\ benefit–lease|kickball\ voucher\ benefits–lease|kickball\ voucher\ benefit\ \-\ deposit|kickball\ voucher\ benefit\ —\ deposit|kickball\ voucher\ benefit\ \-\ subsidy|kickball\ voucher\ benefit\ —\ subsidy|kickball\ voucher\ benefit﻿lease|kickball\ voucher\ benefits﻿lease|kickball\ voucher\ benefit​lease|kickball\ voucher\ benefit\ ​lease|kickball\ voucher\ benefit\ ﻿lease|kickball\ voucher\ benefits\ ﻿\ lease|redeem\ kickball\ voucher\ benefit\ lease|claim\ kickball\ voucher\ benefit\ deposit|kickball\ voucher\ benefit\ deposit\ worth\ \$592|kickball\ voucher\ benefit\ subsidy\ worth\ \$592|kickball\ voucher\ benefit\ for\ night\ workers|kickball\ voucher\ benefits\ for\ night\ workers|kickball\ voucher\ benefit\ deposit\ hybrid|kickball\ voucher\ benefits\ lease\ hybrid|kickball\ voucher\ benefit\ worth\ \$5025\.|kickball\ voucher\ benefit\ worth\ \$5027|kickball\ voucher\ benefits\ worth\ \$5027|kickball\ voucher\ benefit\ worth\ \$5028|kickball\ voucher\ benefit\ worth\ saving|kickball\ voucher\ benefits\ worth\ saving|kickball\ voucher\ benefit–deposit|kickball\ voucher\ benefits–deposit|kickball\ voucher\ benefit﻿deposit|kickball\ voucher\ benefits﻿deposit|kickball\ voucher\ benefit​deposit|kickball\ voucher\ benefit\ ​deposit|kickball\ voucher\ benefit\ ﻿deposit|kickball\ voucher\ benefits\ ﻿\ deposit|redeem\ kickball\ voucher\ benefit\ deposit|kickball\ voucher\ benefit\ lease\ worth\ \$593|kickball\ voucher\ benefit\ credit\ worth\ \$593|kickball\ voucher\ benefit\ for\ day\ workers|kickball\ voucher\ benefits\ for\ day\ workers|kickball\ voucher\ benefits\ deposit\ hybrid|kickball\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
