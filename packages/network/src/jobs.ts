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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bolero\ ticket\ benefit|bolero\ ticket\ benefit\ program|bolero\ ticket\ provided\ benefit|bolero\ ticket\ allowance\ benefit|bolero\ ticket\ stipend\ benefit|bolero\ ticket\ coverage\ benefit|bolero\ ticket\ perk\ benefit\ program|bolero\ ticket\ access\ benefit\ program|bolero\ ticket\ benefit\ provided|employee\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\ program\ provided|bolero\ ticket\ benefits|bolero\ ticket\ benefit\ included|bolero\ ticket\ benefit\ package|includes\ bolero\ ticket\ benefit|free\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\-program|bolero\-ticket\ benefit\-program|bolero\ ticket\ benefit\ plan|bolero\ ticket\ benefit\ offered|bolero\ ticket\ benefits\ program|bolero\ ticket\-benefit|bolero\-ticket\ benefit|bolero\-ticket\-benefit|bolero\ ticket\-benefit\ program|bolero\ ticket\ benefits\ package|employee\ bolero\ ticket\ benefits|bolero\ ticket\ benefits\ included|bolero\-ticket\ benefits|bolero\ ticket\ benefits\ plan|bolero\ ticket\ benefits\ offered|includes\ bolero\ ticket\ benefits|free\ bolero\ ticket\ benefits|a\ bolero\ ticket\ benefit|the\ bolero\ ticket\ benefit|\(bolero\ ticket\ benefit\)|bolero\ ticket\ benefit\?|bolero\ ticket\ benefit:|bolero\ ticket\ benefits\ program\ provided|bolero–ticket\ benefit|a\ bolero\ ticket\ benefits|the\ bolero\ ticket\ benefits|free\ bolero\ ticket\ benefits\ program|includes\ bolero\ ticket\ benefit\ program|free\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ available|bolero\ ticket\ benefits\ available|employee\ bolero\ ticket\ benefits\ program|our\ bolero\ ticket\ benefit|with\ bolero\ ticket\ benefit|bolero\ ticket–benefit|bolero\ ticket\ benefit\ for\ employees|bolero\ ticket\ benefits\ for\ employees|bolero\ ticket\ benefit\ for\ all\ employees|bolero\ ticket\ benefits\ for\ all\ employees|bolero\ ticket\ benefit\ for\ staff|bolero\ ticket\ benefits\ for\ staff|bolero\ ticket\ benefit\ for\ all\ staff|bolero\ ticket\ benefits\ for\ all\ staff|bolero—ticket\ benefit|bolero\ ticket—benefit|bolero—ticket\ benefits|bolero\ ticket—benefits|bolero–ticket\ benefits|bolero\ ticket–benefits|bolero\ ticket\-benefits|bolero\-ticket\-benefits|bolero\ ticket\-benefits\ program|bolero\-ticket\ benefits\ program|bolero\-ticket\ benefit\ program|bolero\-ticket\ benefit\ plan|bolero\-ticket\ benefits\ plan|bolero\ ticket\ benefit\ programs|bolero\ ticket\ benefits\ programs|bolero\ ticket\ benefits\-program|bolero–ticket\ benefit\ program|bolero—ticket\ benefit\ program|a\ bolero\ ticket\ benefit\ program|the\ bolero\ ticket\ benefit\ program|a\ bolero\ ticket\ benefits\ program|bolero–ticket–benefit|bolero–ticket–benefits|bolero—ticket—benefit|bolero\ ticket\ benefit\ for\ team|bolero\ ticket\ benefits\ for\ team|bolero\ ticket\ benefit\ for\ the\ team|bolero\ ticket\ benefits\ for\ the\ team|including\ bolero\ ticket\ benefit|including\ bolero\ ticket\ benefits|includes\ a\ bolero\ ticket\ benefit|includes\ the\ bolero\ ticket\ benefit|including\ a\ bolero\ ticket\ benefit|including\ the\ bolero\ ticket\ benefit|your\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\ packages|bolero\ ticket\ benefit\ plans|bolero\ ticket\ benefits\ packages|bolero\ ticket\ benefits\ plans|bolero\ ticket\ benefit\ for\ everyone|bolero\ ticket\ benefits\ for\ everyone|bolero\ ticket\ benefit\ for\ members|bolero\ ticket\ benefit\ for\ workers|bolero—ticket—benefits|bolero\ ticket\ benefit\ for\ team\ members|bolero\ ticket\ benefits\ for\ team\ members|bolero\ ticket\ benefit\ for\ colleagues|bolero\ ticket\ benefits\ for\ colleagues|bolero\ ticket\ benefit\ for\ teammates|bolero\ ticket\ benefits\ for\ teammates|bolero\ ticket\ benefits\ for\ workers|bolero\ ticket\ benefit\ for\ all\ workers|bolero\ ticket\ benefit\ for\ personnel|bolero\ ticket\ benefits\ for\ personnel|bolero\ ticket\ benefits\ for\ all\ workers|bolero\ ticket\ benefit\ for\ all\ colleagues|bolero\ ticket\ benefit\ for\ all\ teammates|bolero\ ticket\ benefits\ for\ all\ teammates|bolero\ ticket\ benefit\ for\ all\ personnel|bolero\ ticket\ benefits\ for\ all\ personnel|bolero\ ticket\ benefits\ for\ all\ members|bolero\ ticket\ benefit\ for\ all\ members|bolero\ ticket\ benefit\ program\ for\ employees|bolero\ ticket\ benefits\ program\ for\ employees|bolero\ ticket\ benefit\ plan\ for\ staff|bolero\ ticket\ benefits\ plan\ for\ staff|bolero\ ticket\ benefit\ program\ for\ staff|bolero\ ticket\ benefit\ plan\ for\ employees|bolero\ ticket\ benefits\ program\ for\ staff|bolero\ ticket\ benefits\ plan\ for\ employees|bolero\ ticket\ benefit\ for\ our\ staff|bolero\ ticket\ benefits\ for\ our\ staff|bolero\ ticket\ benefit\ for\ our\ team|bolero\ ticket\ benefits\ for\ our\ team|bolero\ ticket\ benefit\ for\ our\ employees|employee\ bolero\ ticket\ benefit\ program|employee\ bolero\ ticket\ benefit\ plan|employees\ bolero\ ticket\ benefit\ program|staff\ bolero\ ticket\ benefit\ program|monthly\ bolero\ ticket\ benefit|monthly\ bolero\ ticket\ benefits|monthly\ bolero\ ticket\ benefit\ program|monthly\ bolero\ ticket\ benefits\ program|monthly\ bolero\ ticket\ benefit\ plan|monthly\ bolero\ ticket\ benefits\ plan|free\ bolero\ ticket\ benefit\ plan|free\ bolero\ ticket\ benefits\ plan|bolero\ ticket\ benefit\ plan\ provided|bolero\ ticket\ benefits\ plan\ provided|bolero\ ticket\ benefit\ package\ provided|our\ bolero\ ticket\ benefits|bolero\-ticket\ benefit\ for\ staff|bolero\-ticket\ benefits\ for\ staff|bolero\-ticket\ benefit\ for\ employees|bolero\-ticket\ benefit\ for\ team|bolero\-ticket\ benefit\ for\ all\ employees|bolero\-ticket\ benefit\ for\ all\ staff|bolero\ ticket\ benefit\ for\ contractors|bolero\ ticket\ benefits\ for\ contractors|bolero\ ticket\ benefit\ scheme|bolero\ ticket\ benefits\ scheme|a\ bolero\-ticket\-benefit|a\ bolero\-ticket\ benefit|a\ bolero\ ticket\-benefit|the\ bolero\-ticket\-benefit|the\ bolero\-ticket\ benefits|the\ bolero\ ticket\-benefits|the\ bolero\-ticket\-benefits|bolero\-ticket\ benefits\ programs|bolero\-ticket\-benefits\ programs|bolero\ ticket\-benefits\ programs|annual\ bolero\ ticket\ benefit|annual\ bolero\ ticket\ benefits|annual\ bolero\ ticket\ benefit\ program|annual\ bolero\ ticket\ benefit\ plan|bolero\ ticket\ benefit\ for\ interns|bolero\ ticket\ benefits\ for\ interns|bolero\ ticket\ benefit\ program\ for\ interns|generous\ bolero\ ticket\ benefit|generous\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ for\ you|bolero\ ticket\ benefits\ for\ you|with\ a\ bolero\ ticket\ benefit|with\ a\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ program\ for\ team|bolero\ ticket\ benefits\ program\ for\ team|bolero\ ticket\ benefit\ plan\ for\ team|bolero\ ticket\ benefits\ plan\ for\ team|bolero\ ticket\ benefit\ program\ for\ the\ team|bolero\ ticket\ benefit\ plan\ for\ the\ team|bolero\ ticket\ benefit\ program\ for\ our\ team|bolero\ ticket\ benefit\ plan\ for\ our\ team|bolero\ ticket\ benefit\ package\ for\ team|bolero\ ticket\ benefits\ package\ for\ team|bolero\ ticket\ benefit\ programs\ for\ team|bolero\ ticket\ benefit\ plans\ for\ team|bolero\ ticket\ benefit\ for\ new\ hires|bolero\ ticket\ benefits\ for\ new\ hires|bolero\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bolero\ ticket\ benefit|quarterly\ bolero\ ticket\ benefits|quarterly\ bolero\ ticket\ benefit\ program|quarterly\ bolero\ ticket\ benefit\ plan|bolero\ tickets\ benefit|bolero\ tickets\ benefits|bolero\ ticket\ benefit\ monthly|bolero\ ticket\ benefits\ monthly|wellness\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\.\.\.|bolero\ ticket\ benefit\ program\ for\ all\ employees|bolero\ ticket\ benefit\ plan\ for\ all\ staff|bolero\ ticket\ benefit\ package\ for\ employees|bolero\ ticket\ benefit\ program\ for\ contractors|bolero\ ticket\ benefit\ scheme\ for\ employees|bolero\ ticket\ benefit\ for\ all\ team\ members|bolero\ ticket\ benefit\ available\ for\ employees|bolero\ ticket\ benefit\ included\ for\ staff|bolero\ ticket\ benefit\ stipend|bolero\ ticket\ benefit\ of\ \$100|bolero\ ticket\ benefits\ program\ for\ all\ employees|bolero\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bolero\ ticket\ benefit|free\ monthly\ bolero\ ticket\ benefits|monthly\ free\ bolero\ ticket\ benefit|free\ weekly\ bolero\ ticket\ benefit|free\ annual\ bolero\ ticket\ benefit|free\ quarterly\ bolero\ ticket\ benefit|weekly\ bolero\ ticket\ benefit|weekly\ bolero\ ticket\ benefits|daily\ bolero\ ticket\ benefit|daily\ bolero\ ticket\ benefits|generous\ bolero\ ticket\ benefit\ program|generous\ bolero\ ticket\ benefits\ program|generous\ bolero\ ticket\ benefit\ plan|generous\ bolero\ ticket\ benefit\ package|monthly\ bolero\ ticket\ benefit\ package|monthly\ bolero\ ticket\ benefits\ package|annual\ bolero\ ticket\ benefit\ package|quarterly\ bolero\ ticket\ benefit\ package|weekly\ bolero\ ticket\ benefit\ package|monthly\ bolero\ ticket\ stipend\ benefit|bolero\ ticket\ benefit\ entitlement|bolero\ ticket\ benefits\ entitlement|bolero\ ticket\ benefit\ offer|bolero\ ticket\ benefits\ offer|bolero\ ticket\ benefit\ perk|bolero\ ticket\ benefits\ perk|bolero\ ticket\ benefit\ available\ for\ staff|bolero\ ticket\ benefit\ \(included\)|bolero\ ticket\ benefits\ \(included\)|free\ bolero\ ticket\ benefit\ for\ staff|free\ bolero\ ticket\ benefits\ for\ staff|free\ bolero\ ticket\ benefit\ for\ employees|free\ bolero\ ticket\ benefits\ for\ employees|free\ bolero\ ticket\ benefit\ for\ team|free\ bolero\ ticket\ benefit\ for\ all\ staff|free\ bolero\ ticket\ benefit\ for\ our\ staff|free\ bolero\ ticket\ benefit\ for\ our\ team|our\ bolero\ ticket\ benefit\ program|our\ bolero\ ticket\ benefits\ program|our\ bolero\ ticket\ benefit\ plan|our\ bolero\ ticket\ benefits\ plan|our\ bolero\ ticket\ benefit\ package|our\ bolero\ ticket\ benefits\ package|your\ bolero\ ticket\ benefit\ program|your\ bolero\ ticket\ benefit\ plan|bolero\ ticket\ benefit\ for\ remote\ staff|bolero\ ticket\ benefits\ for\ remote\ staff|bolero\ ticket\ benefit\ for\ remote\ employees|bolero\ ticket\ benefits\ for\ remote\ employees|bolero\ ticket\ benefit\ for\ remote\ team|bolero\ ticket\ benefit\ for\ remote\ workers|bolero\ ticket\ benefit\ for\ remote\ team\ members|remote\ bolero\ ticket\ benefit|remote\ bolero\ ticket\ benefits|remote\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ for\ hybrid\ staff|bolero\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\ for\ on\-site\ staff|staff\ bolero\ ticket\ benefit|staff\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ schemes|bolero\ ticket\ benefits\ schemes|bolero\ ticket\ benefit\ of\ \$50|bolero\ ticket\ benefits\ of\ \$50|bolero\ ticket\ benefit\ of\ \$25|bolero\ ticket\ benefit\ of\ \$200|monthly\ free\ bolero\ ticket\ benefits|free\ monthly\ bolero\ ticket\ benefit\ program|with\ bolero\ ticket\ benefits|with\ the\ bolero\ ticket\ benefit|with\ the\ bolero\ ticket\ benefits|our\ bolero\ ticket\ benefit\ for\ staff|our\ bolero\ ticket\ benefits\ for\ staff|our\ bolero\ ticket\ benefit\ for\ employees|our\ bolero\ ticket\ benefit\ for\ team|your\ bolero\ ticket\ benefit\ for\ staff|bolero\ ticket\ benefits\ provided|bolero\ ticket\ benefit\ provided\ for\ staff|weekly\ bolero\ ticket\ benefit\ program|weekly\ bolero\ ticket\ benefits\ program|weekly\ bolero\ ticket\ benefit\ plan|daily\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ for\ part\-timers|bolero\ ticket\ benefits\ for\ part\-timers|bolero\ ticket\ benefit\ for\ part\-time\ staff|bolero\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bolero\ ticket\ benefit|complimentary\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ for\ vendors|bolero\ ticket\ benefits\ for\ vendors|bolero\ ticket\ benefit\ onsite|bolero\ ticket\ benefits\ onsite|bolero\ ticket\ benefit\ on\-site|bolero\ ticket\ benefit\ for\ seasonal\ staff|bolero\ ticket\ benefits\ for\ seasonal\ staff|bolero\ ticket\ benefit\ for\ temporary\ staff|bolero\ ticket\ benefits\ for\ temporary\ staff|bolero\ ticket\ benefit\ for\ contract\ staff|bolero\ ticket\ benefits\ for\ contract\ staff|bolero\ ticket\ benefits\ for\ on\-site\ staff|bolero\ ticket\ benefits\ for\ on\-site\ employees|bolero\ ticket\ benefits\ for\ hybrid\ staff|bolero\ ticket\ benefits\ for\ hybrid\ employees|bolero\ ticket\ benefit\ for\ hybrid\ team|bolero\ ticket\ benefits\ for\ hybrid\ team|bolero\ ticket\ benefits\ for\ remote\ workers|bolero\ ticket\ benefit\ for\ on\-site\ team|bolero\ ticket\ benefits\ for\ on\-site\ team|bolero\ ticket\ benefit\ for\ on\-site\ workers|bolero\ ticket\ benefits\ for\ on\-site\ workers|bolero\ ticket\ benefit\ included\ for\ everyone|bolero\ ticket\ benefits\ included\ for\ everyone|bolero\ ticket\ benefit\ \(free\)|bolero\ ticket\ benefits\ \(free\)|bolero\ ticket\ benefit\ for\ seasonal\ employees|bolero\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bolero\ ticket\ benefit|temporary\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\ for\ seasonal\ workers|bolero\ ticket\ benefits\ for\ seasonal\ workers|bolero\ ticket\ benefit\ for\ contract\ workers|bolero\ ticket\ benefits\ for\ contract\ workers|bolero\ ticket\ benefit\ for\ hybrid\ workers|bolero\ ticket\ benefits\ for\ hybrid\ workers|bolero\ ticket\ benefit\ options|bolero\ ticket\ benefits\ options|bolero\ ticket\ benefit\ option|bolero\ ticket\ benefit\ for\ volunteers|bolero\ ticket\ benefits\ for\ volunteers|bolero\ ticket\ benefits\?|bolero\ ticket\ benefits:|bolero\ ticket\ benefits\.|bolero\ ticket\ benefits!|bolero\ ticket\ benefits\)|bolero\ ticket\ benefit\ included\ for\ all|employees\ bolero\ ticket\ benefit|employees\ bolero\ ticket\ benefits|a\ bolero\ ticket\ benefit\ for\ employees|a\ bolero\ ticket\ benefit\ for\ staff|the\ bolero\ ticket\ benefit\ for\ employees|the\ bolero\ ticket\ benefit\ for\ staff|bolero\ ticket\ benefit\ for\ the\ whole\ team|bolero\ ticket\ benefits\ for\ the\ whole\ team|bolero\ ticket\ benefit\ for\ everybody|bolero\ ticket\ benefits\ for\ everybody|paid\ bolero\ ticket\ benefit|paid\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ reimbursement|bolero\ ticket\ benefits\ reimbursement|bolero\ ticket\ benefit\ for\ new\ staff|bolero\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bolero\ ticket\ benefit|includes\ generous\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\ for\ new\ employees|bolero\ ticket\ benefits\ for\ new\ employees|bolero\ ticket\ benefit\ for\ all|bolero\ ticket\ benefits\ for\ all|bolero\ ticket\ benefit\ for\ the\ staff|bolero\ ticket\ benefits\ for\ the\ staff|bolero\ ticket\ benefit\ for\ the\ employees|bolero\ ticket\ benefits\ for\ the\ employees|bolero\ ticket\ benefit\ for\ people|bolero\ ticket\ benefits\ for\ people|bolero\ ticket\ benefit\ for\ the\ office|bolero\ ticket\ benefits\ for\ the\ office|offers\ bolero\ ticket\ benefit|offers\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ at\ no\ cost|bolero\ ticket\ benefits\ at\ no\ cost|bolero\ ticket\ benefit\ annually|bolero\ ticket\ benefits\ annually|bolero\ ticket\ benefit\ yearly|bolero\ ticket\ benefits\ yearly|bolero\ ticket\ benefit\ for\ staff\ members|bolero\ ticket\ benefits\ for\ staff\ members|bolero\ ticket\ benefit\ of\ \$75|bolero\ ticket\ benefit\ of\ \$150|bolero\ ticket\ benefit\ of\ \$1000|yearly\ bolero\ ticket\ benefit|yearly\ bolero\ ticket\ benefits|we\ offer\ a\ bolero\ ticket\ benefit|we\ offer\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\ applies|bolero\ ticket\ benefits\ apply|bolero\ ticket\ benefit\ eligibility|bolero\ ticket\ benefits\ eligibility|bolero\ ticket\ benefit\ for\ freelancers|bolero\ ticket\ benefits\ for\ freelancers|bolero\ ticket\ benefit\ for\ gig\ workers|bolero\ ticket\ benefit\ for\ shift\ workers|bolero\ ticket\ benefit\ for\ night\ staff|bolero\ ticket\ benefit\ for\ weekend\ staff|bolero\ ticket\ benefit\ for\ hourly\ staff|bolero\ ticket\ benefit\ for\ managers|bolero\ ticket\ benefit\ for\ directors|bolero\ ticket\ benefit\ for\ drivers|bolero\ ticket\ benefit\ for\ nurses|bolero\ ticket\ benefit\ for\ trainees|bolero\ ticket\ benefit\ for\ part\-time\ workers|bolero\ ticket\ benefits\ for\ part\-time\ workers|bolero\ ticket\ benefit\ for\ full\-time\ workers|bolero\ ticket\ benefits\ for\ full\-time\ workers|bolero\ ticket\ benefit\ for\ our\ contractors|bolero\ ticket\ benefits\ for\ our\ contractors|bolero\ ticket\ benefit\ of\ \$250|bolero\ ticket\ benefit\ of\ \$300|bolero\ ticket\ benefit\ worth\ \$100|bolero\ ticket\ benefit\ worth\ \$500|bolero\ ticket\ benefit\ up\ to\ \$100|bolero\ ticket\ benefits\ up\ to\ \$100|bolero\ ticket\ benefit\ \(monthly\)|bolero\ ticket\ benefits\ \(monthly\)|bolero\ ticket\ benefit\ \(remote\)|bolero\ ticket\ benefit\ \(for\ employees\)|bolero\ ticket\ benefit\ subsidy|bolero\ ticket\ benefit\ discount|bolero\ ticket\ benefit\ voucher|subsidized\ bolero\ ticket\ benefit|subsidized\ bolero\ ticket\ benefits|company\ bolero\ ticket\ benefit|company\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ –\ program|bolero\ ticket\ benefit\ –\ included|bolero\ ticket\ benefit!!|bolero\ ticket\ benefits!!|bolero\ ticket\ benefit!\?|bolero\ ticket\ benefit\ for\ students|bolero\ ticket\ benefits\ for\ students|bolero\ ticket\ benefit\ for\ learners|bolero\ ticket\ benefits\ for\ learners|bolero\ ticket\ benefit\ for\ pupils|bolero\ ticket\ benefit\ for\ teachers|bolero\ ticket\ benefit\ for\ parents|bolero\ ticket\ benefit\ for\ graduates|bolero\ ticket\ benefit\ for\ alumni|bolero\ ticket\ benefit\ for\ a\ student|student\ bolero\ ticket\ benefit|student\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ credit|bolero\ ticket\ benefits\ credit|bolero\ ticket\ benefit\ credits|bolero\ ticket\ benefit\ worth\ \$250|bolero\ ticket\ benefits\ worth\ \$250|bolero\ ticket\ benefit\ worth\ \$50|bolero\ ticket\ benefit\ worth\ \$200|bolero\ ticket\ benefit\ worth\ \$75|bolero\ ticket\ benefit\ worth\ \$150|bolero\ ticket\ benefit\ of\ \$500|bolero\ ticket\ benefits\ of\ \$500|bolero\ ticket\ benefit\ up\ to\ \$250|bolero\ ticket\ benefits\ up\ to\ \$250|bolero\ ticket\ benefit\ allowance|bolero\ ticket\ benefits\ allowance|bolero\ ticket\ benefit\ cashback|bolero\ ticket\ benefit\ rebate|bolero\ ticket\ benefit\ refund|bolero\ ticket\ benefit\-programs|bolero\ ticket\ benefits\-programs|bolero\ ticket\ benefit\-plans|bolero\ ticket\ benefit\-packages|bolero\ ticket\ benefit–program|bolero\ ticket\ benefit–programs|bolero\ ticket\ benefit–plan|bolero\ ticket\ benefit–plans|bolero\ ticket\ benefit–package|bolero\ ticket\ benefit–packages|bolero\ ticket\ benefits–program|bolero\ ticket\ benefits–programs|bolero\ ticket\ benefit—program|bolero\ ticket\ benefit—programs|bolero\ ticket\ benefit—plan|bolero\ ticket\ benefit—package|bolero\ ticket\ benefit\ \(staff\)|bolero\ ticket\ benefits\ \(staff\)|bolero\ ticket\ benefit\ \(employees\)|bolero\ ticket\ benefit\ \(team\)|bolero\ ticket\ benefit\ \(all\ staff\)|bolero\ ticket\ benefit\ \(everyone\)|bolero\ ticket\ benefit\ \(for\ staff\)|no\ bolero\ ticket\ benefit|no\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ policy|bolero\ ticket\ benefits\ policy|bolero\ ticket\ benefit\ policies|bolero\ ticket\ benefits–plan|bolero\ ticket\ benefits–plans|bolero\ ticket\ benefits–package|bolero\ ticket\ benefits–packages|bolero\ ticket\ benefits—program|bolero\ ticket\ benefits—programs|bolero\ ticket\ benefits—plan|bolero\ ticket\ benefits—plans|bolero\ ticket\ benefits—package|bolero\ ticket\ benefits—packages|bolero\ ticket\ benefit—plans|bolero\ ticket\ benefit—packages|bolero\ ticket\ benefit\-perk|bolero\ ticket\ benefit\-perks|bolero\ ticket\ benefits\-perk|bolero\ ticket\ benefit\-scheme|bolero\ ticket\ benefit\-schemes|bolero\ ticket\ benefit\-option|bolero\ ticket\ benefit\-options|bolero\ ticket\ benefit\-policy|bolero\ ticket\ benefit\-policies|bolero\ ticket\ benefit\-entitlement|bolero\ ticket\ benefit\-reimbursement|bolero\ ticket\ benefit\-stipend|bolero\ ticket\ benefit\-allowance|a\ bolero\ ticket\ benefit\ plan|a\ bolero\ ticket\ benefit\ plans|a\ bolero\ ticket\ benefit\ package|a\ bolero\ ticket\ benefit\ packages|a\ bolero\ ticket\ benefits\ plan|a\ bolero\ ticket\ benefits\ package|a\ bolero\ ticket\ benefit\ perk|a\ bolero\ ticket\ benefit\ scheme|a\ bolero\ ticket\ benefit\ policy|the\ bolero\ ticket\ benefit\ plan|the\ bolero\ ticket\ benefit\ package|the\ bolero\ ticket\ benefits\ plan|the\ bolero\ ticket\ benefits\ package|the\ bolero\ ticket\ benefit\ perk|the\ bolero\ ticket\ benefit\ scheme|bolero\ ticket\ benefit\ today|bolero\ ticket\ benefits\ today|bolero\ ticket\ benefit\ now|bolero\ ticket\ benefits\ now|bolero\ ticket\ benefit\ plan\ today|bolero\ ticket\ benefit\ program\ today|bolero\ ticket\ benefit\ of\ \$400|bolero\ ticket\ benefits\ of\ \$400|bolero\ ticket\ benefit\ worth\ \$400|bolero\ ticket\ benefits\ worth\ \$400|bolero\ ticket\ benefit\ up\ to\ \$400|bolero\ ticket\ benefits\ up\ to\ \$400|bolero\ ticket\ benefit\ of\ \$600|bolero\ ticket\ benefits\ of\ \$600|bolero\ ticket\ benefit\ worth\ \$600|bolero\ ticket\ benefits\ worth\ \$600|bolero\ ticket\ benefit\ up\ to\ \$600|bolero\ ticket\ benefits\ up\ to\ \$600|bolero\ ticket\ benefit\ of\ \$800|bolero\ ticket\ benefits\ of\ \$800|bolero\ ticket\ benefit\ worth\ \$800|bolero\ ticket\ benefits\ worth\ \$800|bolero\ ticket\ benefit\ up\ to\ \$800|bolero\ ticket\ benefits\ up\ to\ \$800|bolero\ ticket\ benefit\ for\ dads|bolero\ ticket\ benefits\ for\ dads|bolero\ ticket\ benefit\ for\ fathers|bolero\ ticket\ benefits\ for\ fathers|bolero\ ticket\ benefits\ for\ parents|bolero\ ticket\ benefit\ for\ crew|bolero\ ticket\ benefits\ for\ crew|bolero\ ticket\ benefit\ for\ aides|bolero\ ticket\ benefits\ for\ aides|bolero\ ticket\ benefit\ for\ temps|bolero\ ticket\ benefits\ for\ temps|bolero\ ticket\ benefit\ for\ helpers|bolero\ ticket\ benefits\ for\ helpers|bolero\ ticket\ benefit\ for\ apprentices|bolero\ ticket\ benefits\ for\ apprentices|bolero\ ticket\ benefit\ for\ applicants|bolero\ ticket\ benefits\ for\ applicants|bolero\ ticket\ benefit\ for\ candidates|bolero\ ticket\ benefits\ for\ candidates|bolero\ ticket\ benefit\ for\ executives|bolero\ ticket\ benefits\ for\ executives|bolero\ ticket\ benefit\ bonus|bolero\ ticket\ benefits\ bonus|bolero\ ticket\ benefit\ grant|bolero\ ticket\ benefits\ grant|bolero\ ticket\ benefit\ points|bolero\ ticket\ benefits\ points|bolero\ ticket\ benefit\ reward|bolero\ ticket\ benefits\ reward|bolero\ ticket\ benefit\ coverage|bolero\ ticket\ benefits\ coverage|bolero\ ticket\ benefit\ fund|bolero\ ticket\ benefits\ fund|bolero\ ticket\ benefit\ support|bolero\ ticket\ benefits\ support|additional\ bolero\ ticket\ benefit|additional\ bolero\ ticket\ benefits|extra\ bolero\ ticket\ benefit|extra\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ \$400|bolero\ ticket\ benefits\ \$400|bolero\ ticket\ benefit\ \$600|bolero\ ticket\ benefits\ \$600|bolero\ ticket\ benefit\ \$800|bolero\ ticket\ benefits\ \$800|bolero\ ticket\ benefit\ \$900|bolero\ ticket\ benefits\ \$900|bolero\ ticket\ benefit\ of\ \$900|bolero\ ticket\ benefits\ of\ \$900|bolero\ ticket\ benefit\ worth\ \$900|bolero\ ticket\ benefits\ worth\ \$900|bolero\ ticket\ benefit\ up\ to\ \$900|bolero\ ticket\ benefits\ up\ to\ \$900|bolero\ ticket\ benefit\ for\ moms|bolero\ ticket\ benefits\ for\ moms|bolero\ ticket\ benefit\ for\ mothers|bolero\ ticket\ benefits\ for\ mothers|bolero\ ticket\ benefit\ for\ kids|bolero\ ticket\ benefits\ for\ kids|bolero\ ticket\ benefit\ for\ children|bolero\ ticket\ benefits\ for\ children|bolero\ ticket\ benefit\ for\ seniors|bolero\ ticket\ benefits\ for\ seniors|bolero\ ticket\ benefit\ for\ retirees|bolero\ ticket\ benefits\ for\ retirees|bolero\ ticket\ benefit\ for\ veterans|bolero\ ticket\ benefits\ for\ veterans|bolero\ ticket\ benefit\ for\ spouses|bolero\ ticket\ benefits\ for\ spouses|bolero\ ticket\ benefit\ for\ partners|bolero\ ticket\ benefits\ for\ partners|bolero\ ticket\ benefit\ for\ families|bolero\ ticket\ benefits\ for\ families|bolero\ ticket\ benefit\ for\ dependents|bolero\ ticket\ benefits\ for\ dependents|bolero\ ticket\ benefit\ card|bolero\ ticket\ benefits\ card|bolero\ ticket\ benefit\ pass|bolero\ ticket\ benefits\ pass|bolero\ ticket\ benefit\ access|bolero\ ticket\ benefits\ access|bolero\ ticket\ benefit\ entry|bolero\ ticket\ benefits\ entry|bolero\ ticket\ benefit\ \$1000|bolero\ ticket\ benefits\ \$1000|bolero\ ticket\ benefit\ worth\ \$1000|bolero\ ticket\ benefits\ worth\ \$1000|bolero\ ticket\ benefit\ up\ to\ \$1000|bolero\ ticket\ benefits\ up\ to\ \$1000|bolero\ ticket\ benefit\ \$125|bolero\ ticket\ benefits\ \$125|bolero\ ticket\ benefit\ \$175|bolero\ ticket\ benefits\ \$175|bolero\ ticket\ benefit\ for\ grandparents|bolero\ ticket\ benefits\ for\ grandparents|bolero\ ticket\ benefit\ for\ toddlers|bolero\ ticket\ benefits\ for\ toddlers|bolero\ ticket\ benefit\ for\ infants|bolero\ ticket\ benefits\ for\ infants|bolero\ ticket\ benefit\ for\ babies|bolero\ ticket\ benefits\ for\ babies|bolero\ ticket\ benefit\ for\ teens|bolero\ ticket\ benefits\ for\ teens|bolero\ ticket\ benefit\ for\ teenagers|bolero\ ticket\ benefits\ for\ teenagers|bolero\ ticket\ benefit\ for\ adults|bolero\ ticket\ benefits\ for\ adults|bolero\ ticket\ benefit\ for\ women|bolero\ ticket\ benefits\ for\ women|bolero\ ticket\ benefit\ for\ men|bolero\ ticket\ benefits\ for\ men|bolero\ ticket\ benefit\ for\ girls|bolero\ ticket\ benefits\ for\ girls|bolero\ ticket\ benefit\ for\ boys|bolero\ ticket\ benefits\ for\ boys|bolero\ ticket\ benefit\ ticket|bolero\ ticket\ benefits\ ticket|bolero\ ticket\ benefits\ voucher|bolero\ ticket\ benefit\ membership|bolero\ ticket\ benefits\ membership|bolero\ ticket\ benefit\ subscription|bolero\ ticket\ benefits\ subscription|bolero\ ticket\ benefit\ \$1500|bolero\ ticket\ benefits\ \$1500|bolero\ ticket\ benefit\ worth\ \$1500|bolero\ ticket\ benefits\ worth\ \$1500|bolero\ ticket\ benefit\ up\ to\ \$1500|bolero\ ticket\ benefits\ up\ to\ \$1500|bolero\ ticket\ benefit\ \$225|bolero\ ticket\ benefits\ \$225|bolero\ ticket\ benefit\ \$275|bolero\ ticket\ benefits\ \$275|bolero\ ticket\ benefit\ is\ included|bolero\ ticket\ benefits\ are\ included|bolero\ ticket\ benefit\ is\ provided|bolero\ ticket\ benefits\ are\ provided|bolero\ ticket\ benefit\ \-\ included|bolero\ ticket\ benefits\ \-\ included|bolero\ ticket\ benefit\ \-\ provided|bolero\ ticket\ benefits\ \-\ provided|a\ monthly\ bolero\ ticket\ benefit|a\ monthly\ bolero\ ticket\ benefits|the\ monthly\ bolero\ ticket\ benefit|bolero\ ticket\ benefit\ per\ month|bolero\ ticket\ benefits\ per\ month|bolero\ ticket\ benefit\ per\ year|bolero\ ticket\ benefits\ per\ year|bolero\ ticket\ benefit\ \(worth\ \$100\)|bolero\ ticket\ benefits\ \(worth\ \$100\)|bolero\ ticket\ benefit\ \&\ more|bolero\ ticket\ benefits\ \&\ more|bolero\ ticket\ benefit\ from\ day\ one|bolero\ ticket\ benefits\ from\ day\ one|bolero\ ticket\ benefit\ for\ every\ employee|bolero\ ticket\ benefits\ for\ every\ employee|bolero\ ticket\ benefit\ for\ each\ employee|bolero\ ticket\ benefits\ for\ each\ employee|bolero\ ticket\ benefit\ for\ every\ worker|bolero\ ticket\ benefits\ for\ every\ worker|bolero\ ticket\ benefit\ for\ each\ worker|bolero\ ticket\ benefits\ for\ each\ worker|bolero\ ticket\ benefit\ for\ employee|bolero\ ticket\ benefits\ for\ employee|bolero\ ticket\ benefit\ for\ worker|bolero\ ticket\ benefits\ for\ worker|bolero\ ticket\ benefit\ for\ all\ the\ staff|bolero\ ticket\ benefits\ for\ all\ the\ staff|bolero\ ticket\ benefit\ for\ all\ the\ employees|bolero\ ticket\ benefits\ for\ all\ the\ employees|bolero\ ticket\ benefit\ perks|bolero\ ticket\ benefits\ perks|bolero\ ticket\ benefit\ weekly|bolero\ ticket\ benefits\ weekly|bolero\ ticket\ benefit\ \$700|bolero\ ticket\ benefits\ \$700|bolero\ ticket\ benefit\ \$500|bolero\ ticket\ benefits\ \$500|bolero\ ticket\ benefit\ worth\ \$950|bolero\ ticket\ benefits\ worth\ \$950|bolero\ ticket\ benefit\ worth\ \$700|bolero\ ticket\ benefits\ worth\ \$700|bolero\ ticket\ benefit\ up\ to\ \$700|bolero\ ticket\ benefits\ up\ to\ \$700|bolero\ ticket\ benefit\ for\ sons|bolero\ ticket\ benefits\ for\ sons|bolero\ ticket\ benefit\ for\ daughters|bolero\ ticket\ benefits\ for\ daughters|bolero\ ticket\ benefit\ for\ siblings|bolero\ ticket\ benefits\ for\ siblings|bolero\ ticket\ benefit\ for\ brothers|bolero\ ticket\ benefits\ for\ brothers|bolero\ ticket\ benefit\ for\ sisters|bolero\ ticket\ benefits\ for\ sisters|bolero\ ticket\ benefit\ for\ husbands|bolero\ ticket\ benefits\ for\ husbands|bolero\ ticket\ benefit\ for\ wives|bolero\ ticket\ benefits\ for\ wives|bolero\ ticket\ benefit\ for\ grandchildren|bolero\ ticket\ benefits\ for\ grandchildren|bolero\ ticket\ benefit\ for\ nieces|bolero\ ticket\ benefits\ for\ nieces|bolero\ ticket\ benefit\ for\ nephews|bolero\ ticket\ benefits\ for\ nephews|bolero\ ticket\ benefit\ for\ uncles|bolero\ ticket\ benefits\ for\ uncles|bolero\ ticket\ benefit\ for\ aunts|bolero\ ticket\ benefits\ for\ aunts|bolero\ ticket\ benefit\ for\ cousins|bolero\ ticket\ benefits\ for\ cousins|bolero\ ticket\ benefit\ wallet|bolero\ ticket\ benefits\ wallet|bolero\ ticket\ benefit\ gift|bolero\ ticket\ benefits\ gift|bolero\ ticket\ benefit\ coupon|bolero\ ticket\ benefits\ coupon|bolero\ ticket\ benefit\ deal|bolero\ ticket\ benefits\ deal|bolero\ ticket\ benefit\ credit\ card|bolero\ ticket\ benefits\ credit\ card|bolero\ ticket\ benefit\ gift\ card|bolero\ ticket\ benefits\ gift\ card|bolero\ ticket\ benefit\ \$2000|bolero\ ticket\ benefits\ \$2000|bolero\ ticket\ benefit\ worth\ \$2000|bolero\ ticket\ benefits\ worth\ \$2000|bolero\ ticket\ benefit\ up\ to\ \$2000|bolero\ ticket\ benefits\ up\ to\ \$2000|bolero\ ticket\ benefit\ \$325|bolero\ ticket\ benefits\ \$325|bolero\ ticket\ benefit\ \$375|bolero\ ticket\ benefits\ \$375|bolero\ ticket\ benefit…|bolero\ ticket\ benefits…|bolero\ ticket\ benefit\ …|bolero\ ticket\ benefits\ …|bolero\ ticket\ benefit\-|bolero\ ticket\ benefits\-|bolero\ ticket\ benefit\ \-|bolero\ ticket\ benefits\ \-|bolero\ ticket\ benefit–|bolero\ ticket\ benefits–|bolero\ ticket\ benefit—|bolero\ ticket\ benefits—|bolero\ ticket\ benefit\ wallet\ for\ employees|bolero\ ticket\ benefits\ wallet\ for\ employees|bolero\ ticket\ benefit\ wallet\ for\ staff|bolero\ ticket\ benefits\ wallet\ for\ staff|bolero\ ticket\ benefit\ for\ in\-laws|bolero\ ticket\ benefits\ for\ in\-laws|bolero\ ticket\ benefit\ for\ stepchildren|bolero\ ticket\ benefits\ for\ stepchildren|bolero\ ticket\ benefit\ for\ stepkids|bolero\ ticket\ benefits\ for\ stepkids|bolero\ ticket\ benefit\ for\ foster\ children|bolero\ ticket\ benefits\ for\ foster\ children|bolero\ ticket\ benefit\ for\ adopted\ children|bolero\ ticket\ benefits\ for\ adopted\ children|bolero\ ticket\ benefit\ for\ godchildren|bolero\ ticket\ benefits\ for\ godchildren|bolero\ ticket\ benefit\ for\ grandsons|bolero\ ticket\ benefits\ for\ grandsons|bolero\ ticket\ benefit\ for\ granddaughters|bolero\ ticket\ benefits\ for\ granddaughters|bolero\ ticket\ benefit\ for\ great\-grandchildren|bolero\ ticket\ benefits\ for\ great\-grandchildren|bolero\ ticket\ benefit\ for\ parents\-in\-law|bolero\ ticket\ benefits\ for\ parents\-in\-law|bolero\ ticket\ benefit\ for\ mothers\-in\-law|bolero\ ticket\ benefits\ for\ mothers\-in\-law|bolero\ ticket\ benefit\ for\ fathers\-in\-law|bolero\ ticket\ benefits\ for\ fathers\-in\-law|bolero\ ticket\ benefit\ for\ sisters\-in\-law|bolero\ ticket\ benefits\ for\ sisters\-in\-law|bolero\ ticket\ benefit\ for\ brothers\-in\-law|bolero\ ticket\ benefits\ for\ brothers\-in\-law|bolero\ ticket\ benefit\ check|bolero\ ticket\ benefits\ check|bolero\ ticket\ benefit\ payout|bolero\ ticket\ benefits\ payout|bolero\ ticket\ benefit\ app|bolero\ ticket\ benefits\ app|bolero\ ticket\ benefit\ portal|bolero\ ticket\ benefits\ portal|bolero\ ticket\ benefit\ account|bolero\ ticket\ benefits\ account|bolero\ ticket\ benefit\ balance|bolero\ ticket\ benefits\ balance|bolero\ ticket\ benefit\ \$2500|bolero\ ticket\ benefits\ \$2500|bolero\ ticket\ benefit\ worth\ \$2500|bolero\ ticket\ benefits\ worth\ \$2500|bolero\ ticket\ benefit\ up\ to\ \$2500|bolero\ ticket\ benefits\ up\ to\ \$2500|bolero\ ticket\ benefit\ \$100|bolero\ ticket\ benefits\ \$100|bolero\ ticket\ benefit\ \$425|bolero\ ticket\ benefits\ \$425|bolero\ ticket\ benefit\ \$475|bolero\ ticket\ benefits\ \$475|bolero\ ticket\ benefit\ each\ month|bolero\ ticket\ benefits\ each\ month|bolero\ ticket\ benefit\ every\ month|bolero\ ticket\ benefits\ every\ month|bolero\ ticket\ benefit\ each\ year|bolero\ ticket\ benefits\ each\ year|bolero\ ticket\ benefit\ every\ year|bolero\ ticket\ benefits\ every\ year|bolero\ ticket\ benefit\ each\ week|bolero\ ticket\ benefits\ each\ week|bolero\ ticket\ benefit\ every\ week|bolero\ ticket\ benefits\ every\ week|bolero\ ticket\ benefit\ each\ day|bolero\ ticket\ benefits\ each\ day|bolero\ ticket\ benefit\ every\ day|bolero\ ticket\ benefits\ every\ day|bolero\ ticket\ benefit\ per\ week|bolero\ ticket\ benefits\ per\ week|bolero\ ticket\ benefit\ per\ day|bolero\ ticket\ benefits\ per\ day|bolero\ ticket\ benefit;|bolero\ ticket\ benefits;|bolero\ ticket\ benefit,|bolero\ ticket\ benefits,|bolero\ ticket\ benefit\ check\ for\ employees|bolero\ ticket\ benefits\ check\ for\ employees|bolero\ ticket\ benefit\ account\ for\ staff|bolero\ ticket\ benefits\ account\ for\ staff|free\ bolero\ ticket\ benefits\ for\ all\ staff|free\ bolero\ ticket\ benefit\ for\ all\ employees|free\ bolero\ ticket\ benefits\ for\ all\ employees|free\ bolero\ ticket\ benefits\ for\ team|free\ bolero\ ticket\ benefit\ for\ volunteers|free\ bolero\ ticket\ benefits\ for\ volunteers|free\ bolero\ ticket\ benefit\ for\ workers|free\ bolero\ ticket\ benefits\ for\ workers|free\ bolero\ ticket\ benefit\ for\ everyone|free\ bolero\ ticket\ benefits\ for\ everyone|free\ bolero\ ticket\ benefit\ for\ team\ members|free\ bolero\ ticket\ benefits\ for\ team\ members|free\ bolero\ ticket\ benefit\ for\ colleagues|free\ bolero\ ticket\ benefits\ for\ colleagues|includes\ bolero\ ticket\ benefit\ for\ staff|includes\ bolero\ ticket\ benefits\ for\ staff|includes\ bolero\ ticket\ benefit\ for\ employees|includes\ bolero\ ticket\ benefits\ for\ employees|includes\ bolero\ ticket\ benefit\ for\ all\ staff|includes\ bolero\ ticket\ benefits\ for\ all\ staff|includes\ bolero\ ticket\ benefit\ for\ all\ employees|includes\ bolero\ ticket\ benefits\ for\ all\ employees|includes\ bolero\ ticket\ benefit\ for\ team|includes\ bolero\ ticket\ benefits\ for\ team|includes\ bolero\ ticket\ benefit\ for\ volunteers|includes\ bolero\ ticket\ benefits\ for\ volunteers|includes\ bolero\ ticket\ benefit\ for\ workers|includes\ bolero\ ticket\ benefits\ for\ workers|includes\ bolero\ ticket\ benefit\ for\ everyone|includes\ bolero\ ticket\ benefits\ for\ everyone|includes\ bolero\ ticket\ benefit\ for\ team\ members|includes\ bolero\ ticket\ benefits\ for\ team\ members|includes\ bolero\ ticket\ benefit\ for\ colleagues|includes\ bolero\ ticket\ benefits\ for\ colleagues|with\ bolero\ ticket\ benefit\ for\ staff|with\ bolero\ ticket\ benefits\ for\ staff|with\ bolero\ ticket\ benefit\ for\ employees|with\ bolero\ ticket\ benefits\ for\ employees|with\ bolero\ ticket\ benefit\ for\ all\ staff|with\ bolero\ ticket\ benefits\ for\ all\ staff|with\ bolero\ ticket\ benefit\ for\ all\ employees|with\ bolero\ ticket\ benefits\ for\ all\ employees|with\ bolero\ ticket\ benefit\ for\ team|with\ bolero\ ticket\ benefits\ for\ team|with\ bolero\ ticket\ benefit\ for\ volunteers|with\ bolero\ ticket\ benefits\ for\ volunteers|with\ bolero\ ticket\ benefit\ for\ workers|with\ bolero\ ticket\ benefits\ for\ workers|with\ bolero\ ticket\ benefit\ for\ everyone|with\ bolero\ ticket\ benefits\ for\ everyone|with\ bolero\ ticket\ benefit\ for\ team\ members|with\ bolero\ ticket\ benefits\ for\ team\ members|with\ bolero\ ticket\ benefit\ for\ colleagues|with\ bolero\ ticket\ benefits\ for\ colleagues|our\ bolero\ ticket\ benefits\ for\ employees|our\ bolero\ ticket\ benefit\ for\ all\ staff|our\ bolero\ ticket\ benefits\ for\ all\ staff|our\ bolero\ ticket\ benefit\ for\ all\ employees|our\ bolero\ ticket\ benefits\ for\ all\ employees|our\ bolero\ ticket\ benefits\ for\ team|our\ bolero\ ticket\ benefit\ for\ volunteers|our\ bolero\ ticket\ benefits\ for\ volunteers|our\ bolero\ ticket\ benefit\ for\ workers|our\ bolero\ ticket\ benefits\ for\ workers|our\ bolero\ ticket\ benefit\ for\ everyone|our\ bolero\ ticket\ benefits\ for\ everyone|our\ bolero\ ticket\ benefit\ for\ team\ members|our\ bolero\ ticket\ benefits\ for\ team\ members|our\ bolero\ ticket\ benefit\ for\ colleagues|our\ bolero\ ticket\ benefits\ for\ colleagues|your\ bolero\ ticket\ benefits\ for\ staff|your\ bolero\ ticket\ benefit\ for\ employees|your\ bolero\ ticket\ benefits\ for\ employees|your\ bolero\ ticket\ benefit\ for\ all\ staff|your\ bolero\ ticket\ benefits\ for\ all\ staff|your\ bolero\ ticket\ benefit\ for\ all\ employees|your\ bolero\ ticket\ benefits\ for\ all\ employees|your\ bolero\ ticket\ benefit\ for\ team|your\ bolero\ ticket\ benefits\ for\ team|your\ bolero\ ticket\ benefit\ for\ volunteers|your\ bolero\ ticket\ benefits\ for\ volunteers|your\ bolero\ ticket\ benefit\ for\ workers|your\ bolero\ ticket\ benefits\ for\ workers|your\ bolero\ ticket\ benefit\ for\ everyone|your\ bolero\ ticket\ benefits\ for\ everyone|your\ bolero\ ticket\ benefit\ for\ team\ members|your\ bolero\ ticket\ benefits\ for\ team\ members|your\ bolero\ ticket\ benefit\ for\ colleagues|your\ bolero\ ticket\ benefits\ for\ colleagues|bolero\ ticket\ benefit\ for\ widows|bolero\ ticket\ benefits\ for\ widows|bolero\ ticket\ benefit\ for\ widowers|bolero\ ticket\ benefits\ for\ widowers|bolero\ ticket\ benefit\ for\ orphans|bolero\ ticket\ benefits\ for\ orphans|bolero\ ticket\ benefit\ for\ foster\ parents|bolero\ ticket\ benefits\ for\ foster\ parents|bolero\ ticket\ benefit\ for\ single\ parents|bolero\ ticket\ benefits\ for\ single\ parents|bolero\ ticket\ benefit\ for\ new\ parents|bolero\ ticket\ benefits\ for\ new\ parents|bolero\ ticket\ benefit\ for\ expecting\ mothers|bolero\ ticket\ benefits\ for\ expecting\ mothers|bolero\ ticket\ benefit\ for\ pregnant\ women|bolero\ ticket\ benefits\ for\ pregnant\ women|bolero\ ticket\ benefit\ helpline|bolero\ ticket\ benefits\ helpline|bolero\ ticket\ benefit\ hotline|bolero\ ticket\ benefits\ hotline|bolero\ ticket\ benefit\ center|bolero\ ticket\ benefits\ center|bolero\ ticket\ benefit\ centre|bolero\ ticket\ benefits\ centre|bolero\ ticket\ benefit\ office|bolero\ ticket\ benefits\ office|bolero\ ticket\ benefit\ desk|bolero\ ticket\ benefits\ desk|bolero\ ticket\ benefit\ line|bolero\ ticket\ benefits\ line|bolero\ ticket\ benefit\ \$3000|bolero\ ticket\ benefits\ \$3000|bolero\ ticket\ benefit\ worth\ \$3000|bolero\ ticket\ benefits\ worth\ \$3000|bolero\ ticket\ benefit\ up\ to\ \$3000|bolero\ ticket\ benefits\ up\ to\ \$3000|bolero\ ticket\ benefit\ \$525|bolero\ ticket\ benefits\ \$525|bolero\ ticket\ benefit\ \$575|bolero\ ticket\ benefits\ \$575|bolero\ ticket\ benefit\ twice\ a\ month|bolero\ ticket\ benefits\ twice\ a\ month|bolero\ ticket\ benefit\ twice\ a\ year|bolero\ ticket\ benefits\ twice\ a\ year|bolero\ ticket\ benefit\ once\ a\ month|bolero\ ticket\ benefits\ once\ a\ month|bolero\ ticket\ benefit\ once\ a\ year|bolero\ ticket\ benefits\ once\ a\ year|bolero\ ticket\ benefit\.\.|bolero\ ticket\ benefits\.\.|free\ bolero\-ticket\ benefit|free\ bolero\-ticket\ benefits|includes\ bolero\-ticket\ benefit|includes\ bolero\-ticket\ benefits|with\ bolero\-ticket\ benefit|with\ bolero\-ticket\ benefits|our\ bolero\-ticket\ benefit|our\ bolero\-ticket\ benefits|your\ bolero\-ticket\ benefit|your\ bolero\-ticket\ benefits|a\ bolero\-ticket\ benefits|the\ bolero\-ticket\ benefit|monthly\ bolero\-ticket\ benefit|monthly\ bolero\-ticket\ benefits|annual\ bolero\-ticket\ benefit|annual\ bolero\-ticket\ benefits|generous\ bolero\-ticket\ benefit|generous\ bolero\-ticket\ benefits|paid\ bolero\-ticket\ benefit|paid\ bolero\-ticket\ benefits|bolero\-ticket\ benefits\ for\ employees|bolero\-ticket\ benefits\ for\ all\ staff|bolero\-ticket\ benefits\ for\ all\ employees|bolero\-ticket\ benefits\ for\ team|bolero\-ticket\ benefit\ for\ volunteers|bolero\-ticket\ benefits\ for\ volunteers|bolero\-ticket\ benefit\ for\ workers|bolero\-ticket\ benefits\ for\ workers|bolero\-ticket\ benefit\ for\ everyone|bolero\-ticket\ benefits\ for\ everyone|bolero\-ticket\ benefit\ for\ team\ members|bolero\-ticket\ benefits\ for\ team\ members|bolero\-ticket\ benefit\ for\ colleagues|bolero\-ticket\ benefits\ for\ colleagues|bolero\-ticket\ benefit\ for\ contractors|bolero\-ticket\ benefits\ for\ contractors|bolero\-ticket\ benefit\ for\ interns|bolero\-ticket\ benefits\ for\ interns|bolero\-ticket\ benefit\ package|bolero\-ticket\ benefits\ package|bolero\-ticket\ benefit\ scheme|bolero\-ticket\ benefits\ scheme|bolero\-ticket\ benefit\ policy|bolero\-ticket\ benefits\ policy|bolero\-ticket\ benefit\ perk|bolero\-ticket\ benefits\ perk|bolero\-ticket\ benefit\ options|bolero\-ticket\ benefits\ options|bolero\ ticket\ benefit\ \$3500|bolero\ ticket\ benefits\ \$3500|bolero\ ticket\ benefit\ worth\ \$3500|bolero\ ticket\ benefits\ worth\ \$3500|bolero\ ticket\ benefit\ up\ to\ \$3500|bolero\ ticket\ benefits\ up\ to\ \$3500|bolero\ ticket\ benefit\ \$625|bolero\ ticket\ benefits\ \$625|bolero\ ticket\ benefit\ \$675|bolero\ ticket\ benefits\ \$675|bolero\ ticket\ benefit\ for\ stepparents|bolero\ ticket\ benefits\ for\ stepparents|bolero\ ticket\ benefit\ for\ stepmothers|bolero\ ticket\ benefits\ for\ stepmothers|bolero\ ticket\ benefit\ for\ stepfathers|bolero\ ticket\ benefits\ for\ stepfathers|bolero\ ticket\ benefit\ for\ godparents|bolero\ ticket\ benefits\ for\ godparents|bolero\ ticket\ benefit\ for\ godmothers|bolero\ ticket\ benefits\ for\ godmothers|bolero\ ticket\ benefit\ for\ godfathers|bolero\ ticket\ benefits\ for\ godfathers|bolero\ ticket\ benefit\ for\ boyfriends|bolero\ ticket\ benefits\ for\ boyfriends|bolero\ ticket\ benefit\ for\ girlfriends|bolero\ ticket\ benefits\ for\ girlfriends|bolero\ ticket\ benefit\ marketplace|bolero\ ticket\ benefits\ marketplace|bolero\ ticket\ benefit\ store|bolero\ ticket\ benefits\ store|bolero\ ticket\ benefit\ shop|bolero\ ticket\ benefits\ shop|bolero\ ticket\ benefit\ catalog|bolero\ ticket\ benefits\ catalog|bolero\ ticket\ benefit\ catalogue|bolero\ ticket\ benefits\ catalogue|bolero\ ticket\ benefit\ directory|bolero\ ticket\ benefits\ directory|bolero\ ticket\ benefit\ guide|bolero\ ticket\ benefits\ guide|bolero\ ticket\ benefit\ handbook|bolero\ ticket\ benefits\ handbook|bolero\ ticket\ benefit\ every\ other\ month|bolero\ ticket\ benefits\ every\ other\ month|bolero\ ticket\ benefit\ every\ other\ year|bolero\ ticket\ benefits\ every\ other\ year|bolero\ ticket\ benefit\ every\ other\ week|bolero\ ticket\ benefits\ every\ other\ week|bolero\ ticket\ benefit\ twice\ weekly|bolero\ ticket\ benefits\ twice\ weekly|bolero\ ticket\ benefit\ twice\ monthly|bolero\ ticket\ benefits\ twice\ monthly|bolero\ ticket\ benefit\ twice\ yearly|bolero\ ticket\ benefits\ twice\ yearly|bolero\ ticket\ benefit\ once\ weekly|bolero\ ticket\ benefits\ once\ weekly|bolero\ ticket\ benefits\.\.\.|"bolero\ ticket\ benefit"|"bolero\ ticket\ benefits"|'bolero\ ticket\ benefit'|'bolero\ ticket\ benefits'|“bolero\ ticket\ benefit”|“bolero\ ticket\ benefits”|‘bolero\ ticket\ benefit’|‘bolero\ ticket\ benefits’|\[bolero\ ticket\ benefit\]|\[bolero\ ticket\ benefits\]|\{bolero\ ticket\ benefit\}|\{bolero\ ticket\ benefits\}|«bolero\ ticket\ benefit»|«bolero\ ticket\ benefits»|\(bolero\ ticket\ benefit|\(bolero\ ticket\ benefits|\[bolero\ ticket\ benefit|\[bolero\ ticket\ benefits|bolero​\ ticket\ benefit|bolero​\ ticket\ benefits|bolero\ ticket\ bene​fit|bolero\ ticket\ bene​fits|bolero‌\ ticket\ benefit|bolero‌\ ticket\ benefits|bolero\ ticket\ bene‌fit|bolero\ ticket\ bene‌fits|bolero‍\ ticket\ benefit|bolero‍\ ticket\ benefits|bolero\ ticket\ bene‍fit|bolero\ ticket\ bene‍fits|bolero­\ ticket\ benefit|bolero­\ ticket\ benefits|bolero\ ticket\ bene­fit|bolero\ ticket\ bene­fits|bolero⁠\ ticket\ benefit|bolero⁠\ ticket\ benefits|bolero\ ticket\ bene⁠fit|bolero\ ticket\ bene⁠fits|bolero﻿\ ticket\ benefit|bolero﻿\ ticket\ benefits|bolero\ ticket\ bene﻿fit|bolero\ ticket\ bene﻿fits|bolero\ ticket\ benefit\ \&\ perks|bolero\ ticket\ benefits\ \&\ perks|bolero\ ticket\ benefit\ \+\ perks|bolero\ ticket\ benefits\ \+\ perks|bolero\ ticket\ benefit\ \&\ benefits|bolero\ ticket\ benefits\ \&\ benefits|bolero\ ticket\ benefit\ \+\ benefits|bolero\ ticket\ benefits\ \+\ benefits|bolero\ ticket\ benefit\ \&\ extras|bolero\ ticket\ benefits\ \&\ extras|bolero\ ticket\ benefit\ \+\ extras|bolero\ ticket\ benefits\ \+\ extras|plus\ bolero\ ticket\ benefit|plus\ bolero\ ticket\ benefits|plus\ bolero\ ticket\ benefit\ program|plus\ bolero\ ticket\ benefits\ program|also\ bolero\ ticket\ benefit|also\ bolero\ ticket\ benefits|also\ bolero\ ticket\ benefit\ program|also\ bolero\ ticket\ benefits\ program|our\ bolero\ ticket\ benefit\ scheme|our\ bolero\ ticket\ benefits\ scheme|our\ bolero\ ticket\ benefit\ perk|our\ bolero\ ticket\ benefits\ perk|your\ bolero\ ticket\ benefits\ program|your\ bolero\ ticket\ benefits\ plan|your\ bolero\ ticket\ benefit\ package|your\ bolero\ ticket\ benefits\ package|your\ bolero\ ticket\ benefit\ scheme|your\ bolero\ ticket\ benefits\ scheme|your\ bolero\ ticket\ benefit\ perk|your\ bolero\ ticket\ benefits\ perk|the\ bolero\ ticket\ benefits\ program|the\ bolero\ ticket\ benefits\ scheme|the\ bolero\ ticket\ benefits\ perk|a\ bolero\ ticket\ benefits\ scheme|a\ bolero\ ticket\ benefits\ perk|free\ bolero\ ticket\ benefit\ package|free\ bolero\ ticket\ benefits\ package|free\ bolero\ ticket\ benefit\ scheme|free\ bolero\ ticket\ benefits\ scheme|free\ bolero\ ticket\ benefit\ perk|free\ bolero\ ticket\ benefits\ perk|staff\ bolero\ ticket\ benefits\ program|staff\ bolero\ ticket\ benefit\ plan|staff\ bolero\ ticket\ benefits\ plan|staff\ bolero\ ticket\ benefit\ package|staff\ bolero\ ticket\ benefits\ package|staff\ bolero\ ticket\ benefit\ scheme|staff\ bolero\ ticket\ benefits\ scheme|staff\ bolero\ ticket\ benefit\ perk|staff\ bolero\ ticket\ benefits\ perk|employee\ bolero\ ticket\ benefits\ plan|employee\ bolero\ ticket\ benefit\ package|employee\ bolero\ ticket\ benefits\ package|employee\ bolero\ ticket\ benefit\ scheme|employee\ bolero\ ticket\ benefits\ scheme|employee\ bolero\ ticket\ benefit\ perk|employee\ bolero\ ticket\ benefits\ perk|monthly\ bolero\ ticket\ benefit\ scheme|monthly\ bolero\ ticket\ benefits\ scheme|monthly\ bolero\ ticket\ benefit\ perk|monthly\ bolero\ ticket\ benefits\ perk|annual\ bolero\ ticket\ benefits\ program|annual\ bolero\ ticket\ benefits\ plan|annual\ bolero\ ticket\ benefits\ package|annual\ bolero\ ticket\ benefit\ scheme|annual\ bolero\ ticket\ benefits\ scheme|annual\ bolero\ ticket\ benefit\ perk|annual\ bolero\ ticket\ benefits\ perk|generous\ bolero\ ticket\ benefits\ plan|generous\ bolero\ ticket\ benefits\ package|generous\ bolero\ ticket\ benefit\ scheme|generous\ bolero\ ticket\ benefits\ scheme|generous\ bolero\ ticket\ benefit\ perk|generous\ bolero\ ticket\ benefits\ perk|paid\ bolero\ ticket\ benefit\ program|paid\ bolero\ ticket\ benefits\ program|paid\ bolero\ ticket\ benefit\ plan|paid\ bolero\ ticket\ benefits\ plan|paid\ bolero\ ticket\ benefit\ package|paid\ bolero\ ticket\ benefits\ package|paid\ bolero\ ticket\ benefit\ scheme|paid\ bolero\ ticket\ benefits\ scheme|paid\ bolero\ ticket\ benefit\ perk|paid\ bolero\ ticket\ benefits\ perk|includes\ bolero\ ticket\ benefits\ program|includes\ bolero\ ticket\ benefit\ plan|includes\ bolero\ ticket\ benefits\ plan|includes\ bolero\ ticket\ benefit\ package|includes\ bolero\ ticket\ benefits\ package|includes\ bolero\ ticket\ benefit\ scheme|includes\ bolero\ ticket\ benefits\ scheme|includes\ bolero\ ticket\ benefit\ perk|includes\ bolero\ ticket\ benefits\ perk|with\ bolero\ ticket\ benefit\ program|with\ bolero\ ticket\ benefits\ program|with\ bolero\ ticket\ benefit\ plan|with\ bolero\ ticket\ benefits\ plan|with\ bolero\ ticket\ benefit\ package|with\ bolero\ ticket\ benefits\ package|with\ bolero\ ticket\ benefit\ scheme|with\ bolero\ ticket\ benefits\ scheme|with\ bolero\ ticket\ benefit\ perk|with\ bolero\ ticket\ benefits\ perk|bolero\ ticket\ benefit\ for\ fiances|bolero\ ticket\ benefits\ for\ fiances|bolero\ ticket\ benefit\ for\ fiancees|bolero\ ticket\ benefits\ for\ fiancees|bolero\ ticket\ benefit\ for\ roommates|bolero\ ticket\ benefits\ for\ roommates|bolero\ ticket\ benefit\ for\ housemates|bolero\ ticket\ benefits\ for\ housemates|bolero\ ticket\ benefit\ for\ neighbors|bolero\ ticket\ benefits\ for\ neighbors|bolero\ ticket\ benefit\ for\ neighbours|bolero\ ticket\ benefits\ for\ neighbours|bolero\ ticket\ benefit\ for\ guests|bolero\ ticket\ benefits\ for\ guests|bolero\ ticket\ benefit\ for\ visitors|bolero\ ticket\ benefits\ for\ visitors|bolero\ ticket\ benefit\ lounge|bolero\ ticket\ benefits\ lounge|bolero\ ticket\ benefit\ room|bolero\ ticket\ benefits\ room|bolero\ ticket\ benefit\ space|bolero\ ticket\ benefits\ space|bolero\ ticket\ benefit\ area|bolero\ ticket\ benefits\ area|bolero\ ticket\ benefit\ zone|bolero\ ticket\ benefits\ zone|bolero\ ticket\ benefit\ corner|bolero\ ticket\ benefits\ corner|bolero\ ticket\ benefit\ hub|bolero\ ticket\ benefits\ hub|bolero\ ticket\ benefit\ club|bolero\ ticket\ benefits\ club|bolero\ ticket\ benefit\ \$4000|bolero\ ticket\ benefits\ \$4000|bolero\ ticket\ benefit\ worth\ \$4000|bolero\ ticket\ benefits\ worth\ \$4000|bolero\ ticket\ benefit\ up\ to\ \$4000|bolero\ ticket\ benefits\ up\ to\ \$4000|bolero\ ticket\ benefit\ \$725|bolero\ ticket\ benefits\ \$725|bolero\ ticket\ benefit\ \$775|bolero\ ticket\ benefits\ \$775|bolero\ ticket\ benefit\ every\ fortnight|bolero\ ticket\ benefits\ every\ fortnight|bolero\ ticket\ benefit\ fortnightly|bolero\ ticket\ benefits\ fortnightly|bolero\ ticket\ benefit\ biweekly|bolero\ ticket\ benefits\ biweekly|bolero\ ticket\ benefit\ every\ two\ weeks|bolero\ ticket\ benefits\ every\ two\ weeks|bolero\ ticket\ benefit\ every\ two\ months|bolero\ ticket\ benefits\ every\ two\ months|bolero\ ticket\ benefit\~|bolero\ ticket\ benefits\~|bolero\ ticket\ benefit\*|bolero\ ticket\ benefits\*|bolero\ ticket\ benefit\ for\ landlords|bolero\ ticket\ benefits\ for\ landlords|bolero\ ticket\ benefit\ for\ landladies|bolero\ ticket\ benefits\ for\ landladies|bolero\ ticket\ benefit\ for\ tenants|bolero\ ticket\ benefits\ for\ tenants|bolero\ ticket\ benefit\ for\ renters|bolero\ ticket\ benefits\ for\ renters|bolero\ ticket\ benefit\ for\ homeowners|bolero\ ticket\ benefits\ for\ homeowners|bolero\ ticket\ benefit\ for\ residents|bolero\ ticket\ benefits\ for\ residents|bolero\ ticket\ benefit\ for\ occupants|bolero\ ticket\ benefits\ for\ occupants|bolero\ ticket\ benefit\ for\ dwellers|bolero\ ticket\ benefits\ for\ dwellers|bolero\ ticket\ benefit\ for\ lodgers|bolero\ ticket\ benefits\ for\ lodgers|bolero\ ticket\ benefit\ for\ boarders|bolero\ ticket\ benefits\ for\ boarders|bolero\ ticket\ benefit\ arena|bolero\ ticket\ benefits\ arena|bolero\ ticket\ benefit\ stadium|bolero\ ticket\ benefits\ stadium|bolero\ ticket\ benefit\ venue|bolero\ ticket\ benefits\ venue|bolero\ ticket\ benefit\ campus|bolero\ ticket\ benefits\ campus|bolero\ ticket\ benefit\ facility|bolero\ ticket\ benefits\ facility|bolero\ ticket\ benefit\ complex|bolero\ ticket\ benefits\ complex|bolero\ ticket\ benefit\ pavilion|bolero\ ticket\ benefits\ pavilion|bolero\ ticket\ benefit\ terrace|bolero\ ticket\ benefits\ terrace|bolero\ ticket\ benefit\ balcony|bolero\ ticket\ benefits\ balcony|bolero\ ticket\ benefit\ deck|bolero\ ticket\ benefits\ deck|bolero\ ticket\ benefit\ patio|bolero\ ticket\ benefits\ patio|bolero\ ticket\ benefit\ \$4500|bolero\ ticket\ benefits\ \$4500|bolero\ ticket\ benefit\ worth\ \$4500|bolero\ ticket\ benefits\ worth\ \$4500|bolero\ ticket\ benefit\ up\ to\ \$4500|bolero\ ticket\ benefits\ up\ to\ \$4500|bolero\ ticket\ benefit\ \$825|bolero\ ticket\ benefits\ \$825|bolero\ ticket\ benefit\ \$875|bolero\ ticket\ benefits\ \$875|bolero\ ticket\ benefit\ each\ quarter|bolero\ ticket\ benefits\ each\ quarter|bolero\ ticket\ benefit\ per\ quarter|bolero\ ticket\ benefits\ per\ quarter|bolero\ ticket\ benefit\ every\ semester|bolero\ ticket\ benefits\ every\ semester|bolero\ ticket\ benefit\ each\ semester|bolero\ ticket\ benefits\ each\ semester|bolero\ ticket\ benefit\ per\ semester|bolero\ ticket\ benefits\ per\ semester|bolero\ ticket\ benefit\ every\ trimester|bolero\ ticket\ benefits\ every\ trimester|bolero\ ticket\ benefit\^|bolero\ ticket\ benefits\^|bolero\ ticket\ benefit\#|bolero\ ticket\ benefits\#|bolero\ ticket\ benefit@|bolero\ ticket\ benefits@|•bolero\ ticket\ benefit|•bolero\ ticket\ benefits|\*\ bolero\ ticket\ benefit|\*\ bolero\ ticket\ benefits|>\ bolero\ ticket\ benefit|>\ bolero\ ticket\ benefits|—\ bolero\ ticket\ benefit|—\ bolero\ ticket\ benefits|–\ bolero\ ticket\ benefit|–\ bolero\ ticket\ benefits|enjoy\ bolero\ ticket\ benefit|enjoy\ bolero\ ticket\ benefits|enjoy\ bolero\ ticket\ benefit\ program|enjoy\ bolero\ ticket\ benefits\ program|get\ bolero\ ticket\ benefit|get\ bolero\ ticket\ benefits|get\ bolero\ ticket\ benefit\ program|get\ bolero\ ticket\ benefits\ program|receive\ bolero\ ticket\ benefit|receive\ bolero\ ticket\ benefits|receive\ bolero\ ticket\ benefit\ program|receive\ bolero\ ticket\ benefits\ program|offering\ bolero\ ticket\ benefit|offering\ bolero\ ticket\ benefits|offering\ bolero\ ticket\ benefit\ program|offering\ bolero\ ticket\ benefits\ program|providing\ bolero\ ticket\ benefit|providing\ bolero\ ticket\ benefits|providing\ bolero\ ticket\ benefit\ program|providing\ bolero\ ticket\ benefits\ program|featuring\ bolero\ ticket\ benefit|featuring\ bolero\ ticket\ benefits|featuring\ bolero\ ticket\ benefit\ program|featuring\ bolero\ ticket\ benefits\ program|bolero\ ticket\ benefit\ \&\ rewards|bolero\ ticket\ benefits\ \&\ rewards|bolero\ ticket\ benefit\ \+\ rewards|bolero\ ticket\ benefits\ \+\ rewards|bolero\ ticket\ benefit\ \&\ savings|bolero\ ticket\ benefits\ \&\ savings|bolero\ ticket\ benefit\ \+\ savings|bolero\ ticket\ benefits\ \+\ savings|bolero\ ticket\ benefit\ \&\ discounts|bolero\ ticket\ benefits\ \&\ discounts|bolero\ ticket\ benefit\ \+\ discounts|bolero\ ticket\ benefits\ \+\ discounts|‹bolero\ ticket\ benefit›|‹bolero\ ticket\ benefits›|„bolero\ ticket\ benefit“|„bolero\ ticket\ benefits“|〈bolero\ ticket\ benefit〉|〈bolero\ ticket\ benefits〉|​bolero\ ticket\ benefit|​bolero\ ticket\ benefits|bolero\ ticket\ benefit​|bolero\ ticket\ benefits​|⁠bolero\ ticket\ benefit|⁠bolero\ ticket\ benefits|bolero\ ticket\ benefit⁠|bolero\ ticket\ benefits⁠|﻿bolero\ ticket\ benefit|﻿bolero\ ticket\ benefits|bolero\ ticket\ benefit﻿|bolero\ ticket\ benefits﻿|great\ bolero\ ticket\ benefit|great\ bolero\ ticket\ benefits|great\ bolero\ ticket\ benefit\ program|discounted\ bolero\ ticket\ benefit|discounted\ bolero\ ticket\ benefits|discounted\ bolero\ ticket\ benefit\ program|employer\-paid\ bolero\ ticket\ benefit|employer\-paid\ bolero\ ticket\ benefits|employer\-paid\ bolero\ ticket\ benefit\ program|company\-paid\ bolero\ ticket\ benefit|company\-paid\ bolero\ ticket\ benefits|company\-paid\ bolero\ ticket\ benefit\ program|exclusive\ bolero\ ticket\ benefit|exclusive\ bolero\ ticket\ benefits|exclusive\ bolero\ ticket\ benefit\ program|premium\ bolero\ ticket\ benefit|premium\ bolero\ ticket\ benefits|premium\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ after\ probation|bolero\ ticket\ benefits\ after\ probation|bolero\ ticket\ benefit\ for\ part\-time\ employees|bolero\ ticket\ benefits\ for\ part\-time\ employees|bolero\ ticket\ benefit\ for\ full\-time\ employees|bolero\ ticket\ benefits\ for\ full\-time\ employees|bolero\ ticket\ benefit\?\?|bolero\ ticket\ benefits\?\?|bolero\ ticket\ benefits!\?|bolero\ ticket\ benefit\ for\ customers|bolero\ ticket\ benefits\ for\ customers|bolero\ ticket\ benefit\ for\ clients|bolero\ ticket\ benefits\ for\ clients|bolero\ ticket\ benefits\ for\ members|bolero\ ticket\ benefit\ for\ subscribers|bolero\ ticket\ benefits\ for\ subscribers|bolero\ ticket\ benefit\ for\ patrons|bolero\ ticket\ benefits\ for\ patrons|bolero\ ticket\ benefit\ for\ shoppers|bolero\ ticket\ benefits\ for\ shoppers|bolero\ ticket\ benefit\ for\ buyers|bolero\ ticket\ benefits\ for\ buyers|bolero\ ticket\ benefit\ for\ users|bolero\ ticket\ benefits\ for\ users|bolero\ ticket\ benefit\ studio|bolero\ ticket\ benefits\ studio|bolero\ ticket\ benefit\ gymnasium|bolero\ ticket\ benefits\ gymnasium|bolero\ ticket\ benefit\ courtyard|bolero\ ticket\ benefits\ courtyard|bolero\ ticket\ benefit\ garden|bolero\ ticket\ benefits\ garden|bolero\ ticket\ benefit\ rooftop|bolero\ ticket\ benefits\ rooftop|bolero\ ticket\ benefit\ clubhouse|bolero\ ticket\ benefits\ clubhouse|bolero\ ticket\ benefit\ lodge|bolero\ ticket\ benefits\ lodge|bolero\ ticket\ benefit\ resort|bolero\ ticket\ benefits\ resort|bolero\ ticket\ benefit\ \$5000|bolero\ ticket\ benefits\ \$5000|bolero\ ticket\ benefit\ worth\ \$5000|bolero\ ticket\ benefits\ worth\ \$5000|bolero\ ticket\ benefit\ up\ to\ \$5000|bolero\ ticket\ benefits\ up\ to\ \$5000|bolero\ ticket\ benefit\ \$925|bolero\ ticket\ benefits\ \$925|bolero\ ticket\ benefit\ \$975|bolero\ ticket\ benefits\ \$975|bolero\ ticket\ benefit\ per\ annum|bolero\ ticket\ benefits\ per\ annum|bolero\ ticket\ benefit\ each\ trimester|bolero\ ticket\ benefits\ each\ trimester|bolero\ ticket\ benefit\ per\ trimester|bolero\ ticket\ benefits\ per\ trimester|bolero\ ticket\ benefit\ every\ academic\ year|bolero\ ticket\ benefits\ every\ academic\ year|bolero\ ticket\ benefit\ each\ academic\ year|bolero\ ticket\ benefits\ each\ academic\ year|claim\ bolero\ ticket\ benefit|claim\ bolero\ ticket\ benefits|redeem\ bolero\ ticket\ benefit|redeem\ bolero\ ticket\ benefits|unlock\ bolero\ ticket\ benefit|unlock\ bolero\ ticket\ benefits|access\ bolero\ ticket\ benefit|access\ bolero\ ticket\ benefits|explore\ bolero\ ticket\ benefit|explore\ bolero\ ticket\ benefits|discover\ bolero\ ticket\ benefit|discover\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ \&\ bonuses|bolero\ ticket\ benefits\ \&\ bonuses|bolero\ ticket\ benefit\ \+\ bonuses|bolero\ ticket\ benefits\ \+\ bonuses|bolero\ ticket\ benefit\ \&\ offers|bolero\ ticket\ benefits\ \&\ offers|bolero\ ticket\ benefit\ \+\ offers|bolero\ ticket\ benefits\ \+\ offers|bolero\ ticket\ benefit\ \&\ deals|bolero\ ticket\ benefits\ \&\ deals|bolero\ ticket\ benefit\ \+\ deals|bolero\ ticket\ benefits\ \+\ deals|《bolero\ ticket\ benefit》|《bolero\ ticket\ benefits》|「bolero\ ticket\ benefit」|「bolero\ ticket\ benefits」|【bolero\ ticket\ benefit】|【bolero\ ticket\ benefits】|bolero\ ticket\ benefit%|bolero\ ticket\ benefits%|amazing\ bolero\ ticket\ benefit|amazing\ bolero\ ticket\ benefits|amazing\ bolero\ ticket\ benefit\ program|wonderful\ bolero\ ticket\ benefit|wonderful\ bolero\ ticket\ benefits|wonderful\ bolero\ ticket\ benefit\ program|outstanding\ bolero\ ticket\ benefit|outstanding\ bolero\ ticket\ benefits|outstanding\ bolero\ ticket\ benefit\ program|exceptional\ bolero\ ticket\ benefit|exceptional\ bolero\ ticket\ benefits|exceptional\ bolero\ ticket\ benefit\ program|special\ bolero\ ticket\ benefit|special\ bolero\ ticket\ benefits|special\ bolero\ ticket\ benefit\ program|unique\ bolero\ ticket\ benefit|unique\ bolero\ ticket\ benefits|unique\ bolero\ ticket\ benefit\ program|\$200\ bolero\ ticket\ benefit|\$200\ bolero\ ticket\ benefits|\$500\ bolero\ ticket\ benefit|\$500\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ up\ to\ \$500|bolero\ ticket\ benefits\ up\ to\ \$500|bolero\ ticket\ benefit\ on\ fridays|bolero\ ticket\ benefits\ on\ fridays|bolero\ ticket\ benefit\ on\ weekends|bolero\ ticket\ benefits\ on\ weekends|bolero\ ticket\ benefit\ every\ friday|bolero\ ticket\ benefit\ each\ friday|bolero\ ticket\ benefit\ for\ athletes|bolero\ ticket\ benefits\ for\ athletes|bolero\ ticket\ benefit\ for\ players|bolero\ ticket\ benefits\ for\ players|bolero\ ticket\ benefit\ for\ coaches|bolero\ ticket\ benefits\ for\ coaches|bolero\ ticket\ benefit\ for\ referees|bolero\ ticket\ benefits\ for\ referees|bolero\ ticket\ benefit\ for\ spectators|bolero\ ticket\ benefits\ for\ spectators|bolero\ ticket\ benefit\ for\ fans|bolero\ ticket\ benefits\ for\ fans|bolero\ ticket\ benefit\ for\ supporters|bolero\ ticket\ benefits\ for\ supporters|bolero\ ticket\ benefit\ field|bolero\ ticket\ benefits\ field|bolero\ ticket\ benefit\ court|bolero\ ticket\ benefits\ court|bolero\ ticket\ benefit\ pitch|bolero\ ticket\ benefits\ pitch|bolero\ ticket\ benefit\ rink|bolero\ ticket\ benefits\ rink|bolero\ ticket\ benefit\ pool|bolero\ ticket\ benefits\ pool|bolero\ ticket\ benefit\ track|bolero\ ticket\ benefits\ track|bolero\ ticket\ benefit\ trail|bolero\ ticket\ benefits\ trail|bolero\ ticket\ benefit\ beach|bolero\ ticket\ benefits\ beach|bolero\ ticket\ benefit\ \$5500|bolero\ ticket\ benefits\ \$5500|bolero\ ticket\ benefit\ worth\ \$5500|bolero\ ticket\ benefits\ worth\ \$5500|bolero\ ticket\ benefit\ up\ to\ \$5500|bolero\ ticket\ benefits\ up\ to\ \$5500|bolero\ ticket\ benefit\ \$1025|bolero\ ticket\ benefits\ \$1025|bolero\ ticket\ benefit\ \$1075|bolero\ ticket\ benefits\ \$1075|bolero\ ticket\ benefit\ each\ season|bolero\ ticket\ benefits\ each\ season|bolero\ ticket\ benefit\ per\ season|bolero\ ticket\ benefits\ per\ season|bolero\ ticket\ benefit\ every\ term|bolero\ ticket\ benefits\ every\ term|bolero\ ticket\ benefit\ each\ term|bolero\ ticket\ benefits\ each\ term|bolero\ ticket\ benefit\ per\ term|bolero\ ticket\ benefits\ per\ term|join\ bolero\ ticket\ benefit|join\ bolero\ ticket\ benefits|try\ bolero\ ticket\ benefit|try\ bolero\ ticket\ benefits|book\ bolero\ ticket\ benefit|book\ bolero\ ticket\ benefits|reserve\ bolero\ ticket\ benefit|reserve\ bolero\ ticket\ benefits|schedule\ bolero\ ticket\ benefit|schedule\ bolero\ ticket\ benefits|attend\ bolero\ ticket\ benefit|attend\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ \&\ prizes|bolero\ ticket\ benefits\ \&\ prizes|bolero\ ticket\ benefit\ \+\ prizes|bolero\ ticket\ benefits\ \+\ prizes|bolero\ ticket\ benefit\ \&\ gifts|bolero\ ticket\ benefits\ \&\ gifts|bolero\ ticket\ benefit\ \+\ gifts|bolero\ ticket\ benefits\ \+\ gifts|bolero\ ticket\ benefit\ \&\ treats|bolero\ ticket\ benefits\ \&\ treats|bolero\ ticket\ benefit\ \+\ treats|bolero\ ticket\ benefits\ \+\ treats|〔bolero\ ticket\ benefit〕|〔bolero\ ticket\ benefits〕|『bolero\ ticket\ benefit』|『bolero\ ticket\ benefits』|bolero\ ticket\ benefit_|bolero\ ticket\ benefits_|bolero\ ticket\ benefit>|bolero\ ticket\ benefits>|our\ weekly\ bolero\ ticket\ benefit|our\ weekly\ bolero\ ticket\ benefits|our\ monthly\ bolero\ ticket\ benefit|our\ monthly\ bolero\ ticket\ benefits|bolero\ ticket\ benefits\ of\ \$75|weekly\ bolero\ ticket\ benefits\ package|bolero\ ticket\ benefit\ for\ casual\ staff|bolero\ ticket\ benefits\ for\ casual\ staff|bolero\ ticket\ benefit\ for\ agency\ staff|bolero\ ticket\ benefits\ for\ agency\ staff|bolero\ ticket\ benefit\ for\ associates|bolero\ ticket\ benefits\ for\ associates|bolero\ ticket\ benefit\ for\ consultants|bolero\ ticket\ benefits\ for\ consultants|bolero\ ticket\ benefit\ for\ bar\ staff|bolero\ ticket\ benefits\ for\ bar\ staff|bolero\ ticket\ benefit\ for\ leadership|bolero\ ticket\ benefits\ for\ leadership|bolero\ ticket\ benefit\ for\ supervisors|bolero\ ticket\ benefits\ for\ supervisors|bolero\ ticket\ benefit\ of\ 200\ dollars|bolero\ ticket\ benefits\ of\ 200\ dollars|bolero\ ticket\ benefit\ for\ employees\ only|bolero\ ticket\ benefits\ for\ employees\ only|bolero\ ticket\ benefit\ up\ to\ \$50|bolero\ ticket\ benefits\ up\ to\ \$50|bolero\ ticket\ benefit\ \$50|bolero\ ticket\ benefits\ \$50|bolero\ ticket\ benefit\ \-\ free|bolero\ ticket\ benefits\ \-\ free|bolero\ ticket\ benefit\ starting\ now|bolero\ ticket\ benefits\ starting\ now|unlimited\ bolero\ ticket\ benefit|unlimited\ bolero\ ticket\ benefits|unlimited\ bolero\ ticket\ benefit\ program|full\ bolero\ ticket\ benefit|full\ bolero\ ticket\ benefits|full\ bolero\ ticket\ benefit\ program|comprehensive\ bolero\ ticket\ benefit|comprehensive\ bolero\ ticket\ benefits|comprehensive\ bolero\ ticket\ benefit\ program|onsite\ bolero\ ticket\ benefit|onsite\ bolero\ ticket\ benefits|onsite\ bolero\ ticket\ benefit\ program|on\-site\ bolero\ ticket\ benefit|on\-site\ bolero\ ticket\ benefits|on\-site\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ programme|bolero\ ticket\ benefits\ programme|bolero\ ticket\ benefit\ programmes|bolero\ ticket\ benefit\ \(annual\)|bolero\ ticket\ benefits\ \(annual\)|bolero\ ticket\ benefit\ covered|bolero\ ticket\ benefits\ covered|bolero\ ticket\ benefit\ upon\ joining|bolero\ ticket\ benefits\ upon\ joining|bolero\ ticket\ benefit\ on\ joining|bolero\ ticket\ benefit\ when\ you\ join|bolero\ ticket\ benefit\ program:|bolero\ ticket\ benefit\ program\?|bolero\ ticket\ benefits\ program:|\*\*bolero\ ticket\ benefit\ program\*\*|\*bolero\ ticket\ benefit\ program\*|bolero\ ticket\ benefit\ deals|bolero\ ticket\ benefit\ offers|bolero\ ticket\ benefits\ deals|bolero\ ticket\ benefits\ offers|bolero\ ticket\ benefit\ included\?|bolero\ ticket\ benefits\ included\?|bolero\ ticket\ benefit\ guaranteed|bolero\ ticket\ benefits\ guaranteed|bolero\ ticket\ benefit\ on\ us|bolero\ ticket\ benefits\ on\ us|bolero\ ticket\ benefit\ too|bolero\ ticket\ benefits\ too|bolero\ ticket\ benefit\ in\ pay|bolero\ ticket\ benefits\ in\ pay|bolero\ ticket\ benefit\ \(level\ 2\)|bolero\ ticket\ benefits\ \(level\ 2\)|bolero\ ticket\ benefit\ level\ 2|bolero\ ticket\ benefits\ level\ 2|bolero\ ticket\ benefit\ \(level\ 3\)|bolero\ ticket\ benefit\ level\ 3|bolero\ ticket\ benefit\ \(optional\)|bolero\ ticket\ benefits\ \(optional\)|bolero\ ticket\ benefit\ \(voluntary\)|bolero\ ticket\ benefits\ \(voluntary\)|bolero\ ticket\ benefit\ \(elective\)|bolero\ ticket\ benefits\ \(elective\)|bolero\ ticket\ benefit\ \(extra\)|bolero\ ticket\ benefits\ \(extra\)|bolero\ ticket\ benefit\ \(bonus\)|bolero\ ticket\ benefits\ \(bonus\)|bolero\ ticket\ benefit\ \(additional\)|bolero\ ticket\ benefits\ \(additional\)|bolero\ ticket\ benefit\ \(available\)|bolero\ ticket\ benefits\ \(available\)|bolero\ ticket\ benefit\ \(offered\)|bolero\ ticket\ benefits\ \(offered\)|bolero\ ticket\ benefit\ \(provided\)|bolero\ ticket\ benefits\ \(provided\)|bolero\ ticket\ benefit\ \(complimentary\)|bolero\ ticket\ benefits\ \(complimentary\)|bolero\ ticket\ benefit\ \(free\ of\ charge\)|bolero\ ticket\ benefits\ \(free\ of\ charge\)|bolero\ ticket\ benefit\ \(at\ no\ cost\)|bolero\ ticket\ benefits\ \(at\ no\ cost\)|bolero\ ticket\ benefit\ \(where\ applicable\)|bolero\ ticket\ benefits\ \(where\ applicable\)|bolero\ ticket\ benefit\ \(subject\ to\ availability\)|bolero\ ticket\ benefits\ \(subject\ to\ availability\)|bolero\ ticket\ benefit\ \(terms\ apply\)|bolero\ ticket\ benefits\ \(terms\ apply\)|bolero\ ticket\ benefit\ optional|bolero\ ticket\ benefits\ optional|optional\ bolero\ ticket\ benefit|optional\ bolero\ ticket\ benefits|bolero\ ticket\ optional\ benefit|bolero\ ticket\ optional\ benefits|bolero\ ticket\ benefit\ as\ an\ extra|bolero\ ticket\ benefits\ as\ an\ extra|bolero\ ticket\ benefit\ as\ a\ bonus|bolero\ ticket\ benefits\ as\ a\ bonus|bolero\ ticket\ benefit\ where\ applicable|bolero\ ticket\ benefits\ where\ applicable|bolero\ ticket\ benefit\ subject\ to\ availability|bolero\ ticket\ benefits\ subject\ to\ availability|bolero\ ticket\ benefit\ terms\ apply|bolero\ ticket\ benefits\ terms\ apply|bolero\ ticket\ benefit\ at\ no\ extra\ cost|bolero\ ticket\ benefits\ at\ no\ extra\ cost|bolero\ ticket\ benefit\ free\ of\ charge|bolero\ ticket\ benefits\ free\ of\ charge|bolero\ ticket\ benefit\ at\ no\ charge|bolero\ ticket\ benefits\ at\ no\ charge|bolero\ ticket\ benefit\ as\ part\ of\ compensation|bolero\ ticket\ benefits\ as\ part\ of\ compensation|bolero\ ticket\ benefit\ available\ now|bolero\ ticket\ benefits\ available\ now|bolero\ ticket\ benefit\ to\ employees|bolero\ ticket\ benefits\ to\ employees|bolero\ ticket\ benefit\ offering|bolero\ ticket\ benefits\ offering|bolero\ ticket\ benefit\ as\ well|bolero\ ticket\ benefits\ as\ well|bolero\ ticket\ benefit\ daily|bolero\ ticket\ benefits\ daily|bolero\ ticket\ benefit\ at\ work|bolero\ ticket\ benefits\ at\ work|bolero\ ticket\ benefit\ on\ site|bolero\ ticket\ benefits\ on\ site|bolero\ ticket\ benefit\ program\ at\ work|bolero\ ticket\ benefit\ program\ on\ site|bolero\ ticket\ benefit—included|bolero\ ticket\ benefits—included|bolero\ ticket\ benefit\ \&\ program|bolero\ ticket\ benefits\ \&\ program|bolero\ ticket\ benefit\ \(no\ cost\)|bolero\ ticket\ benefits\ \(no\ cost\)|bolero\ ticket\ benefit\ for\ the\ season|bolero\ ticket\ benefits\ for\ the\ season|bolero\ ticket\ benefit\ annual|bolero\ ticket\ benefits\ annual|eligible\ for\ bolero\ ticket\ benefit|eligible\ for\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ eligible|bolero\ ticket\ benefits\ eligible|free\ bolero\ ticket\ benefit\ \(optional\)|free\ bolero\ ticket\ benefits\ \(optional\)|bolero\ ticket\ benefit\ \(perk\)|bolero\ ticket\ benefits\ \(perk\)|bolero\ ticket\ benefit\ \(yearly\)|bolero\ ticket\ benefits\ \(yearly\)|bolero\ ticket\ benefit\ \(seasonal\)|bolero\ ticket\ benefits\ \(seasonal\)|bolero\ ticket\ benefit\ \(unlimited\)|bolero\ ticket\ benefits\ \(unlimited\)|bolero\ ticket\ benefit\ \(for\ all\)|bolero\ ticket\ benefits\ \(for\ all\)|bolero\ ticket\ benefit\ \(season\)|bolero\ ticket\ benefits\ \(season\)|bolero\ ticket\ benefit\ for\ cousin|bolero\ ticket\ benefits\ for\ cousin|bolero\ ticket\ benefit\ for\ son|bolero\ ticket\ benefits\ for\ son|bolero\ ticket\ benefit\ for\ daughter|bolero\ ticket\ benefits\ for\ daughter|bolero\ ticket\ benefit\ for\ brother|bolero\ ticket\ benefits\ for\ brother|bolero\ ticket\ benefit\ for\ sister|bolero\ ticket\ benefits\ for\ sister|bolero\ ticket\ benefit\ for\ husband|bolero\ ticket\ benefits\ for\ husband|bolero\ ticket\ benefit\ for\ wife|bolero\ ticket\ benefits\ for\ wife|bolero\ ticket\ benefit\ for\ niece|bolero\ ticket\ benefits\ for\ niece|bolero\ ticket\ benefit\ for\ nephew|bolero\ ticket\ benefits\ for\ nephew|bolero\ ticket\ benefit\ for\ uncle|bolero\ ticket\ benefits\ for\ uncle|bolero\ ticket\ benefit\ for\ aunt|bolero\ ticket\ benefits\ for\ aunt|bolero\ ticket\ benefit\ for\ grandchild|bolero\ ticket\ benefits\ for\ grandchild|bolero\ ticket\ benefit\ for\ sibling|bolero\ ticket\ benefits\ for\ sibling|bolero\ ticket\ benefit\ for\ parent|bolero\ ticket\ benefits\ for\ parent|bolero\ ticket\ benefit\ for\ mother|bolero\ ticket\ benefits\ for\ mother|bolero\ ticket\ benefit\ for\ father|bolero\ ticket\ benefits\ for\ father|bolero\ ticket\ benefit\ for\ child|bolero\ ticket\ benefits\ for\ child|bolero\ ticket\ benefit\ for\ spouse|bolero\ ticket\ benefits\ for\ spouse|bolero\ ticket\ benefit\ for\ partner|bolero\ ticket\ benefits\ for\ partner|bolero\ ticket\ benefit\ for\ dependent|bolero\ ticket\ benefits\ for\ dependent|bolero\ ticket\ benefit\ for\ retiree|bolero\ ticket\ benefits\ for\ retiree|bolero\ ticket\ benefit\ for\ veteran|bolero\ ticket\ benefits\ for\ veteran|bolero\ ticket\ benefit\ for\ senior|bolero\ ticket\ benefits\ for\ senior|bolero\ ticket\ benefit\ for\ grandparent|bolero\ ticket\ benefits\ for\ grandparent|bolero\ ticket\ benefit\ for\ toddler|bolero\ ticket\ benefits\ for\ toddler|bolero\ ticket\ benefit\ for\ infant|bolero\ ticket\ benefits\ for\ infant|bolero\ ticket\ benefit\ for\ baby|bolero\ ticket\ benefits\ for\ baby|bolero\ ticket\ benefit\ for\ teen|bolero\ ticket\ benefits\ for\ teen|bolero\ ticket\ benefit\ for\ teenager|bolero\ ticket\ benefits\ for\ teenager|bolero\ ticket\ benefit\ for\ adult|bolero\ ticket\ benefits\ for\ adult|bolero\ ticket\ benefit\ for\ woman|bolero\ ticket\ benefits\ for\ woman|bolero\ ticket\ benefit\ for\ man|bolero\ ticket\ benefits\ for\ man|bolero\ ticket\ benefit\ for\ girl|bolero\ ticket\ benefits\ for\ girl|bolero\ ticket\ benefit\ for\ boy|bolero\ ticket\ benefits\ for\ boy|bolero\ ticket\ benefit\ for\ your\ family|bolero\ ticket\ benefits\ for\ your\ family|bolero\ ticket\ benefit\ for\ family|bolero\ ticket\ benefits\ for\ family|bolero\ ticket\ benefit\ for\ your\ friends|bolero\ ticket\ benefits\ for\ your\ friends|bolero\ ticket\ benefit\ program\ included|bolero\ ticket\ benefits\ program\ included|bolero\ ticket\ benefit\ package\ included|bolero\ ticket\ benefits\ package\ included|bolero\ ticket\ benefit\ plan\ included|bolero\ ticket\ benefits\ plan\ included|bolero\ ticket\ benefit\ for\ coworkers|bolero\ ticket\ benefits\ for\ coworkers|bolero\ ticket\ benefit\ for\ co\-workers|bolero\ ticket\ benefits\ for\ co\-workers|bolero\ ticket\ benefit\ for\ coworker|bolero\ ticket\ benefits\ for\ coworker|bolero\ ticket\ benefit\ tomorrow|bolero\ ticket\ benefits\ tomorrow|bolero\ ticket\ benefit\ forever|bolero\ ticket\ benefits\ forever|bolero\ ticket\ benefit\ plus|bolero\ ticket\ benefits\ plus|bolero\ ticket\ benefit\ tonight|bolero\ ticket\ benefits\ tonight|bolero\ ticket\ benefit\ always|bolero\ ticket\ benefits\ always|bolero\ ticket\ benefit\ gym|bolero\ ticket\ benefits\ gym|bolero\ ticket\ benefit\ \(gym\)|bolero\ ticket\ benefits\ \(gym\)|bolero\ ticket\ benefit\ for\ friend|bolero\ ticket\ benefits\ for\ friend|bolero\ ticket\ benefit\ for\ friends|bolero\ ticket\ benefits\ for\ friends|bolero\ ticket\ benefit\ for\ grandma|bolero\ ticket\ benefits\ for\ grandma|bolero\ ticket\ benefit\ for\ grandpa|bolero\ ticket\ benefits\ for\ grandpa|bolero\ ticket\ benefit\ for\ roommate|bolero\ ticket\ benefits\ for\ roommate|bolero\ ticket\ benefit\ for\ boyfriend|bolero\ ticket\ benefits\ for\ boyfriend|bolero\ ticket\ benefit\ for\ girlfriend|bolero\ ticket\ benefits\ for\ girlfriend|bolero\ ticket\ benefit\ of\ \$650|bolero\ ticket\ benefits\ of\ \$650|bolero\ ticket\ benefit\ worth\ \$650|bolero\ ticket\ benefits\ worth\ \$650|bolero\ ticket\ benefit\ up\ to\ \$650|bolero\ ticket\ benefits\ up\ to\ \$650|bolero\ ticket\ benefit\ \$650|bolero\ ticket\ benefits\ \$650|bolero\ ticket\ benefit\ of\ \$750|bolero\ ticket\ benefits\ of\ \$750|bolero\ ticket\ benefit\ worth\ \$750|bolero\ ticket\ benefits\ worth\ \$750|bolero\ ticket\ benefit\ up\ to\ \$750|bolero\ ticket\ benefits\ up\ to\ \$750|bolero\ ticket\ benefit\ \$750|bolero\ ticket\ benefits\ \$750|bolero\ ticket\ benefit\ of\ \$850|bolero\ ticket\ benefits\ of\ \$850|bolero\ ticket\ benefit\ worth\ \$850|bolero\ ticket\ benefits\ worth\ \$850|bolero\ ticket\ benefit\ up\ to\ \$850|bolero\ ticket\ benefits\ up\ to\ \$850|bolero\ ticket\ benefit\ \$850|bolero\ ticket\ benefits\ \$850|bolero\ ticket\ benefit\ \(pool\)|bolero\ ticket\ benefits\ \(pool\)|bolero\ ticket\ benefit\ \(court\)|bolero\ ticket\ benefits\ \(court\)|bolero\ ticket\ benefit\ \(field\)|bolero\ ticket\ benefits\ \(field\)|bolero\ ticket\ benefit\ \(track\)|bolero\ ticket\ benefits\ \(track\)|bolero\ ticket\ benefit\ \(rink\)|bolero\ ticket\ benefits\ \(rink\)|bolero\ ticket\ benefit\ \(studio\)|bolero\ ticket\ benefits\ \(studio\)|bolero\ ticket\ benefit"|bolero\ ticket\ benefits"|bolero\ ticket\ benefit'|bolero\ ticket\ benefits'|bolero\ ticket\ benefit\]|bolero\ ticket\ benefits\]|bolero\ ticket\ benefit\}|bolero\ ticket\ benefits\}|bolero\ ticket\ benefit”|bolero\ ticket\ benefits”|bolero\ ticket\ benefit’|bolero\ ticket\ benefits’|bolero\ ticket\ benefit»|bolero\ ticket\ benefits»|employer\ bolero\ ticket\ benefit|employer\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ paid|bolero\ ticket\ benefits\ paid|bolero\ ticket\ benefit\ quarterly|bolero\ ticket\ benefits\ quarterly|bolero\ ticket\ benefit\ 2x\ a\ month|bolero\ ticket\ benefits\ 2x\ a\ month|bolero\ ticket\ benefit\ 2x\ per\ month|bolero\ ticket\ benefits\ 2x\ per\ month|bolero\ ticket\ benefit\ 2x\ monthly|bolero\ ticket\ benefits\ 2x\ monthly|\-\ bolero\ ticket\ benefit|\-\ bolero\ ticket\ benefits|•\ bolero\ ticket\ benefit|•\ bolero\ ticket\ benefits|·\ bolero\ ticket\ benefit|·\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ —|bolero\ ticket\ benefits\ —|bolero\ ticket\ benefit\ •|bolero\ ticket\ benefits\ •|bolero\ ticket\ benefit\ \(sauna\)|bolero\ ticket\ benefits\ \(sauna\)|bolero\ ticket\ benefit\ \(spa\)|bolero\ ticket\ benefits\ \(spa\)|bolero\ ticket\ benefit\ sauna|bolero\ ticket\ benefits\ sauna|bolero\ ticket\ benefit\ spa|bolero\ ticket\ benefits\ spa|bolero\ ticket\ benefit\ for\ pets|bolero\ ticket\ benefits\ for\ pets|bolero\ ticket\ benefit\ for\ pet|bolero\ ticket\ benefits\ for\ pet|bolero\ ticket\ benefit\ plus\ perks|bolero\ ticket\ benefits\ plus\ perks|bolero\ ticket\ benefit\ plus\ benefits|bolero\ ticket\ benefits\ plus\ benefits|bolero\ ticket\ benefit\ plus\ extras|bolero\ ticket\ benefits\ plus\ extras|bolero\ ticket\ benefit\ plus\ rewards|bolero\ ticket\ benefits\ plus\ rewards|bolero\ ticket\ benefit\ plus\ bonuses|bolero\ ticket\ benefits\ plus\ bonuses|bolero\ ticket\ benefit\ of\ \$450|bolero\ ticket\ benefits\ of\ \$450|bolero\ ticket\ benefit\ worth\ \$450|bolero\ ticket\ benefits\ worth\ \$450|bolero\ ticket\ benefit\ up\ to\ \$450|bolero\ ticket\ benefits\ up\ to\ \$450|bolero\ ticket\ benefit\ \$450|bolero\ ticket\ benefits\ \$450|bolero\ ticket\ benefit\ of\ \$550|bolero\ ticket\ benefits\ of\ \$550|bolero\ ticket\ benefit\ worth\ \$550|bolero\ ticket\ benefits\ worth\ \$550|bolero\ ticket\ benefit\ up\ to\ \$550|bolero\ ticket\ benefits\ up\ to\ \$550|bolero\ ticket\ benefit\ \$550|bolero\ ticket\ benefits\ \$550|bolero\ ticket\ benefit\ of\ \$350|bolero\ ticket\ benefits\ of\ \$350|bolero\ ticket\ benefit\ worth\ \$350|bolero\ ticket\ benefits\ worth\ \$350|bolero\ ticket\ benefit\ up\ to\ \$350|bolero\ ticket\ benefits\ up\ to\ \$350|bolero\ ticket\ benefit\ \$350|bolero\ ticket\ benefits\ \$350|\$350\ bolero\ ticket\ benefit|\$350\ bolero\ ticket\ benefits|up\ to\ \$350\ bolero\ ticket\ benefit|up\ to\ \$350\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ of\ \$1050|bolero\ ticket\ benefits\ of\ \$1050|bolero\ ticket\ benefit\ worth\ \$1050|bolero\ ticket\ benefits\ worth\ \$1050|bolero\ ticket\ benefit\ up\ to\ \$1050|bolero\ ticket\ benefits\ up\ to\ \$1050|bolero\ ticket\ benefit\ \$1050|bolero\ ticket\ benefits\ \$1050|\$1050\ bolero\ ticket\ benefit|\$1050\ bolero\ ticket\ benefits|up\ to\ \$1050\ bolero\ ticket\ benefit|up\ to\ \$1050\ bolero\ ticket\ benefits|bolero\ ticket\ benefit\ for\ dogs|bolero\ ticket\ benefits\ for\ dogs|bolero\ ticket\ benefit\ for\ cats|bolero\ ticket\ benefits\ for\ cats|bolero\ ticket\ benefit\ for\ pet\ owners|bolero\ ticket\ benefits\ for\ pet\ owners|bolero\ ticket\ benefit\ \(dogs\)|bolero\ ticket\ benefits\ \(dogs\)|bolero\ ticket\ benefit\ \(cats\)|bolero\ ticket\ benefits\ \(cats\)|bolero\ ticket\ benefit\ 3x\ a\ month|bolero\ ticket\ benefits\ 3x\ a\ month|bolero\ ticket\ benefit\ 3x\ per\ month|bolero\ ticket\ benefits\ 3x\ per\ month|bolero\ ticket\ benefit\ 3x\ monthly|bolero\ ticket\ benefits\ 3x\ monthly|bolero\ ticket\ benefit\ twice\ per\ month|bolero\ ticket\ benefits\ twice\ per\ month|bolero\ ticket\ benefit\ once\ per\ month|bolero\ ticket\ benefits\ once\ per\ month|bolero\ ticket\ benefit\ for\ teams|bolero\ ticket\ benefits\ for\ teams|bolero\ ticket\ benefit\ for\ the\ teams|bolero\ ticket\ benefits\ for\ the\ teams|bolero\ ticket\ benefit\ payment|bolero\ ticket\ benefits\ payment|bolero\ ticket\ benefit\ payments|bolero\ ticket\ benefits\ payments|bolero\ ticket\ benefit\ contribution|bolero\ ticket\ benefits\ contribution|bolero\ ticket\ benefit\ contributions|bolero\ ticket\ benefits\ contributions|bolero\ ticket\ benefit\ program\ \$400|bolero\ ticket\ benefits\ program\ \$400|bolero\ ticket\ benefit\ package\ \$400|bolero\ ticket\ benefits\ package\ \$400|bolero\ ticket\ benefit\ plan\ \$400|bolero\ ticket\ benefits\ plan\ \$400|bolero\ ticket\ benefit\ program\ worth\ \$400|bolero\ ticket\ benefits\ program\ worth\ \$400|bolero\ ticket\ benefit\ package\ worth\ \$400|bolero\ ticket\ benefits\ package\ worth\ \$400|free\ bolero\ ticket\ benefit\ \$400|free\ bolero\ ticket\ benefits\ \$400|bolero\ ticket\ benefit\ for\ staff\?|bolero\ ticket\ benefits\ for\ staff\?|bolero\ ticket\ benefit\ for\ employees\?|bolero\ ticket\ benefits\ for\ employees\?|bolero\ ticket\ benefit\ for\ staff:|bolero\ ticket\ benefits\ for\ staff:|bolero\ ticket\ benefit\ for\ employees:|bolero\ ticket\ benefits\ for\ employees:|bolero\ ticket\ benefit\ for\ team\?|bolero\ ticket\ benefits\ for\ team\?|bolero\ ticket\ benefit\ for\ teams\?|bolero\ ticket\ benefits\ for\ teams\?|bolero\ ticket\ benefits\ for\ directors|bolero\ ticket\ benefits\ on\ joining|the\ bolero\ ticket\ benefits\ for\ employees|bolero\ ticket\ benefits\ package\ provided|bolero\ ticket\ benefits\ for\ gig\ workers|bolero\ ticket\ benefits\ worth\ \$200|bolero\ ticket\ benefits\ program\ on\ site|bolero\ ticket\ benefit\ \$250|bolero\ ticket\ benefit\ for\ ferrets|bolero\ ticket\ benefits\ for\ ferrets|bolero\ ticket\ benefit\ administration|bolero\ ticket\ benefits\ administration|bolero\ ticket\ benefit\ provided\ monthly|bolero\ ticket\ benefits\ provided\ monthly|bolero\ ticket\ benefits\ for\ nurses|bolero\ ticket\ benefits\ for\ drivers|bolero\ ticket\ benefit\ for\ all\ nurses|bolero\ ticket\ benefits\ for\ all\ nurses|bolero\ ticket\ benefit\ of\ \$12345|bolero\ ticket\ benefits\ of\ \$12345|bolero\ ticket\ benefit\ worth\ \$12345|bolero\ ticket\ benefits\ worth\ \$12345|bolero\ ticket\ benefit\ up\ to\ \$12345|bolero\ ticket\ benefits\ up\ to\ \$12345|bolero\ ticket\ benefit\ \$12345|bolero\ ticket\ benefits\ \$12345|\$12345\ bolero\ ticket\ benefit|\$12345\ bolero\ ticket\ benefits|up\ to\ \$12345\ bolero\ ticket\ benefit|up\ to\ \$12345\ bolero\ ticket\ benefits|a\ bolero\-ticket\-benefits|a\ bolero\-ticket\-benefit\ program|a\ bolero\-ticket\-benefits\ program|a\ bolero\-ticket\-benefit\ plan|a\ bolero\-ticket\-benefits\ plan|a\ bolero\-ticket\-benefit\ package|a\ bolero\-ticket\-benefits\ package|the\ bolero\-ticket\-benefit\ program|the\ bolero\-ticket\-benefits\ program|the\ bolero\-ticket\-benefit\ plan|the\ bolero\-ticket\-benefits\ plan|the\ bolero\-ticket\-benefit\ package|the\ bolero\-ticket\-benefits\ package|complimentary\ bolero\ ticket\ benefit\ for\ volunteers|complimentary\ bolero\ ticket\ benefits\ for\ volunteers|complimentary\ bolero\ ticket\ benefit\ for\ dependents|complimentary\ bolero\ ticket\ benefits\ for\ dependents|complimentary\ bolero\ ticket\ benefit\ for\ staff|complimentary\ bolero\ ticket\ benefits\ for\ staff|complimentary\ bolero\ ticket\ benefit\ for\ employees|complimentary\ bolero\ ticket\ benefits\ for\ employees|complimentary\ bolero\-ticket\-benefit|complimentary\ bolero\-ticket\-benefits|yearly\ bolero\ ticket\ benefit\ for\ volunteers|yearly\ bolero\ ticket\ benefits\ for\ volunteers|yearly\ bolero\ ticket\ benefit\ for\ dependents|yearly\ bolero\ ticket\ benefits\ for\ dependents|yearly\ bolero\ ticket\ benefit\ for\ staff|yearly\ bolero\ ticket\ benefits\ for\ staff|yearly\ bolero\ ticket\ benefit\ for\ employees|yearly\ bolero\ ticket\ benefits\ for\ employees|yearly\ bolero\-ticket\-benefit|yearly\ bolero\-ticket\-benefits|bolero\ ticket\ benefit\ for\ all\ volunteers|bolero\ ticket\ benefits\ for\ all\ volunteers|bolero\ ticket\ benefit\ for\ all\ dependents|bolero\ ticket\ benefits\ for\ all\ dependents|bolero\ ticket\ benefit\ program\ for\ volunteers|bolero\ ticket\ benefits\ program\ for\ volunteers|bolero\ ticket\ benefit\ program\ for\ dependents|bolero\ ticket\ benefits\ program\ for\ dependents|bolero\ ticket\ benefit\ plan\ for\ volunteers|bolero\ ticket\ benefits\ plan\ for\ volunteers|bolero\ ticket\ benefit\ plan\ for\ dependents|bolero\ ticket\ benefits\ plan\ for\ dependents|the\ bolero\ ticket\-benefit|free\ bolero\-ticket\-benefit|free\ bolero\-ticket\-benefits|monthly\ bolero\-ticket\-benefit|monthly\ bolero\-ticket\-benefits|our\ bolero\-ticket\-benefit|our\ bolero\-ticket\-benefits|your\ bolero\-ticket\-benefit|your\ bolero\-ticket\-benefits|with\ bolero\-ticket\-benefit|with\ bolero\-ticket\-benefits|includes\ bolero\-ticket\-benefit|includes\ bolero\-ticket\-benefits|includes\ a\ bolero\-ticket\-benefit|includes\ a\ bolero\-ticket\-benefits|includes\ the\ bolero\-ticket\-benefit|includes\ the\ bolero\-ticket\-benefits|with\ a\ bolero\-ticket\-benefit|with\ a\ bolero\-ticket\-benefits|with\ the\ bolero\-ticket\-benefit|with\ the\ bolero\-ticket\-benefits|free\ bolero\ ticket\-benefit|free\ bolero\ ticket\-benefits|monthly\ bolero\ ticket\-benefit|monthly\ bolero\ ticket\-benefits|our\ bolero\ ticket\-benefit|our\ bolero\ ticket\-benefits|bolero\-ticket\-benefit\ program|bolero\-ticket\-benefits\ program|free\ bolero\-ticket\-benefit\ program|monthly\ bolero\-ticket\-benefit\ program|bolero\-ticket\-benefit\ plan|bolero\-ticket\-benefits\ plan|free\ bolero\-ticket\-benefit\ plan|monthly\ bolero\-ticket\-benefit\ plan|bolero\-ticket\-benefit\ package|bolero\-ticket\-benefits\ package|free\ bolero\-ticket\-benefit\ package|monthly\ bolero\-ticket\-benefit\ package|\(bolero\-ticket\-benefit\)|\(bolero\-ticket\-benefits\)|\(bolero\ ticket\ benefits\)|\(bolero\-ticket\ benefit\)|\(bolero\-ticket\ benefits\)|bolero\-ticket\-benefit\.\.\.|bolero\-ticket\-benefits\.\.\.|excellent\ bolero\ ticket\ benefit|excellent\ bolero\ ticket\ benefits|excellent\ bolero\-ticket\-benefit|excellent\ bolero\-ticket\-benefits|generous\ bolero\-ticket\-benefit|generous\ bolero\-ticket\-benefits|a\ generous\ bolero\ ticket\ benefit|a\ generous\ bolero\ ticket\ benefits|a\ generous\ bolero\-ticket\-benefit|a\ generous\ bolero\-ticket\-benefits|the\ generous\ bolero\ ticket\ benefit|the\ generous\ bolero\ ticket\ benefits|the\ generous\ bolero\-ticket\-benefit|the\ generous\ bolero\-ticket\-benefits|great\ bolero\-ticket\-benefit|great\ bolero\-ticket\-benefits|fantastic\ bolero\ ticket\ benefit|fantastic\ bolero\ ticket\ benefits|fantastic\ bolero\-ticket\-benefit|fantastic\ bolero\-ticket\-benefits|amazing\ bolero\-ticket\-benefit|amazing\ bolero\-ticket\-benefits|superb\ bolero\ ticket\ benefit|superb\ bolero\ ticket\ benefits|superb\ bolero\-ticket\-benefit|superb\ bolero\-ticket\-benefits|outstanding\ bolero\-ticket\-benefit|outstanding\ bolero\-ticket\-benefits|incredible\ bolero\ ticket\ benefit|incredible\ bolero\ ticket\ benefits|incredible\ bolero\-ticket\-benefit|incredible\ bolero\-ticket\-benefits|bolero\ ticket\ benefit\ provided\ to\ staff|bolero\ ticket\ benefits\ provided\ to\ staff|bolero\ ticket\ benefit\ provided\ to\ employees|bolero\ ticket\ benefits\ provided\ to\ employees|bolero\ ticket\ benefit\ provided\ to\ all\ staff|bolero\ ticket\ benefits\ provided\ to\ all\ staff|bolero\ ticket\ benefit\ provided\ to\ all\ employees|bolero\ ticket\ benefits\ provided\ to\ all\ employees|bolero\ ticket\ benefit\ on\ offer|bolero\ ticket\ benefits\ on\ offer|bolero\ ticket\ benefit\ after\ 30\ days|bolero\ ticket\ benefits\ after\ 30\ days|bolero\ ticket\ benefit\ after\ 60\ days|bolero\ ticket\ benefits\ after\ 60\ days|bolero\ ticket\ benefit\ after\ 90\ days|bolero\ ticket\ benefits\ after\ 90\ days|bolero\ ticket\ benefit\ after\ 3\ months|bolero\ ticket\ benefits\ after\ 3\ months|bolero\ ticket\ benefit\ after\ six\ months|bolero\ ticket\ benefits\ after\ six\ months|bolero\ ticket\ benefits\ worth\ \$500|bolero\ ticket\ benefits\ worth\ \$100|bolero\ ticket\ benefit\ valued\ at\ \$500|bolero\ ticket\ benefits\ valued\ at\ \$500|bolero\ ticket\ benefit\ worth\ 500|bolero\ ticket\ benefits\ worth\ 500|bolero\ ticket\ benefit\ worth\ 500\ dollars|bolero\ ticket\ benefits\ worth\ 500\ dollars|a\ bolero\ ticket\ benefit\ on\ offer|the\ bolero\ ticket\ benefit\ on\ offer|bolero﻿ticket﻿benefit|bolero﻿ticket﻿benefits|bolero\ ticket﻿benefit|bolero\ ticket﻿benefits|bolero﻿ticket\ benefit|plus\ a\ bolero\ ticket\ benefit|plus\ a\ bolero\ ticket\ benefits|plus\ a\ bolero\-ticket\-benefit|plus\ a\ bolero\-ticket\-benefits|also\ a\ bolero\ ticket\ benefit|also\ a\ bolero\ ticket\ benefits|also\ a\ bolero\-ticket\-benefit|also\ a\ bolero\-ticket\-benefits|plus\ the\ bolero\ ticket\ benefit|plus\ the\ bolero\ ticket\ benefits|plus\ the\ bolero\-ticket\-benefit|plus\ the\ bolero\-ticket\-benefits|also\ the\ bolero\ ticket\ benefit|also\ the\ bolero\ ticket\ benefits|also\ the\ bolero\-ticket\-benefit|also\ the\ bolero\-ticket\-benefits|plus\ bolero\-ticket\-benefit|plus\ bolero\-ticket\-benefits|also\ bolero\-ticket\-benefit|also\ bolero\-ticket\-benefits|bolero\ ticket\ benefit\ worth\ up\ to\ \$500|bolero\ ticket\ benefits\ worth\ up\ to\ \$500|bolero\ ticket\ benefit\ worth\ up\ to\ \$100|bolero\ ticket\ benefits\ worth\ up\ to\ \$100|bolero\ ticket\ benefit\ worth\ up\ to\ \$250|bolero\ ticket\ benefits\ worth\ up\ to\ \$250|bolero\ ticket\ benefit\ worth\ up\ to\ \$1000|bolero\ ticket\ benefits\ worth\ up\ to\ \$1000|bolero\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|bolero\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|bolero\ ticket\ benefit\ on\ offer\ now|bolero\ ticket\ benefits\ on\ offer\ now|bolero\ ticket\ benefit\ after\ three\ months|bolero\ ticket\ benefits\ after\ three\ months|bolero\ ticket\ benefit\ after\ 6\ months|bolero\ ticket\ benefits\ after\ 6\ months|bolero\ ticket\ benefit\ after\ one\ year|bolero\ ticket\ benefits\ after\ one\ year|bolero\ ticket\ benefit\ after\ 1\ year|bolero\ ticket\ benefits\ after\ 1\ year|bolero\ ticket\ benefit\ after\ 12\ months|bolero\ ticket\ benefits\ after\ 12\ months|bolero\ ticket\ benefit\ from\ day\ 1|bolero\ ticket\ benefits\ from\ day\ 1|bolero\ ticket\ benefit\ starting\ day\ one|bolero\ ticket\ benefits\ starting\ day\ one|bolero\ ticket\ benefit\ after\ 90\ days\ of\ employment|bolero\ ticket\ benefits\ after\ 90\ days\ of\ employment|bolero\ ticket\ benefit\ provided\ to\ all\ team\ members|bolero\ ticket\ benefits\ provided\ to\ all\ team\ members|bolero\ ticket\ benefits\ for\ all\ team\ members|a\ bolero\ ticket\ benefit\ worth\ \$500|the\ bolero\ ticket\ benefit\ worth\ \$500|a\ bolero\ ticket\ benefits\ on\ offer|the\ bolero\ ticket\ benefits\ on\ offer|a\ bolero\ ticket\ benefit\ on\ offer\ now|the\ bolero\ ticket\ benefit\ on\ offer\ now|plus\ a\ bolero\ ticket\ benefit\ program|also\ a\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ program\ on\ offer|bolero\ ticket\ benefits\ program\ on\ offer|bolero\ ticket\ benefit\ perk\ on\ offer|bolero\ ticket\ benefits\ perk\ on\ offer|bolero\ ticket\ benefit\ etc|bolero\ ticket\ benefits\ etc|bolero\ ticket\ benefit\ etc\.|bolero\ ticket\ benefits\ etc\.|bolero\ ticket\ benefit\ provided!|bolero\ ticket\ benefits\ provided!|bolero\ ticket\ benefit\ as\ standard|bolero\ ticket\ benefits\ as\ standard|bolero\ ticket\ benefit\ included\ now|bolero\ ticket\ benefits\ included\ now|bolero\ ticket\ benefit\ included\ daily|bolero\ ticket\ benefits\ included\ daily|bolero\ ticket\ benefit\ included\ weekly|bolero\ ticket\ benefits\ included\ weekly|bolero\ ticket\ benefit\ included\ monthly|bolero\ ticket\ benefits\ included\ monthly|bolero\ ticket\ benefit\ included\ today|bolero\ ticket\ benefits\ included\ today|bolero\ ticket\ benefit\ provided\ now|bolero\ ticket\ benefits\ provided\ now|bolero\ ticket\ benefit\ provided\ daily|bolero\ ticket\ benefits\ provided\ daily|bolero\ ticket\ benefit\ provided\ today|bolero\ ticket\ benefits\ provided\ today|a\ bolero\ ticket\ benefit!|a\ bolero\ ticket\ benefits!|the\ bolero\ ticket\ benefit!|a\ bolero\ ticket\ benefit\ included\ now|the\ bolero\ ticket\ benefit\ included\ now|a\ bolero\ ticket\ benefit\ etc|the\ bolero\ ticket\ benefit\ etc|bolero\-ticket\-benefit\ etc|bolero\-ticket\-benefits\ etc|bolero\-ticket\-benefit\ included\ now|bolero\-ticket\-benefits\ included\ now|bolero\ ticket\ benefit\ upon\ hire|bolero\ ticket\ benefits\ upon\ hire|bolero\ ticket\ benefit\ on\ hire|bolero\ ticket\ benefits\ on\ hire|bolero\ ticket\ benefit\ at\ hire|bolero\ ticket\ benefits\ at\ hire|bolero\ ticket\ benefit\ upon\ hiring|bolero\ ticket\ benefits\ upon\ hiring|bolero\ ticket\ benefit\ when\ hired|bolero\ ticket\ benefits\ when\ hired|bolero\ ticket\ benefit\ after\ hiring|bolero\ ticket\ benefits\ after\ hiring|bolero\ ticket\ benefit\ upon\ starting|bolero\ ticket\ benefits\ upon\ starting|bolero\ ticket\ benefit\ on\ starting|bolero\ ticket\ benefits\ on\ starting|bolero\ ticket\ benefit\ upon\ joining\ us|bolero\ ticket\ benefits\ upon\ joining\ us|bolero\ ticket\ benefit\ upon\ employment|bolero\ ticket\ benefits\ upon\ employment|bolero\ ticket\ benefit\ on\ employment|bolero\ ticket\ benefits\ on\ employment|bolero\ ticket\ benefit\ from\ hire|bolero\ ticket\ benefits\ from\ hire|bolero\ ticket\ benefit\ upon\ onboarding|bolero\ ticket\ benefits\ upon\ onboarding|bolero\ ticket\ benefit\ after\ onboarding|bolero\ ticket\ benefits\ after\ onboarding|bolero\ ticket\ benefit\ upon\ acceptance|bolero\ ticket\ benefits\ upon\ acceptance|bolero\ ticket\ benefit\ on\ acceptance|bolero\ ticket\ benefits\ on\ acceptance|a\ bolero\ ticket\ benefit\ upon\ hire|the\ bolero\ ticket\ benefit\ upon\ hire|bolero\-ticket\-benefit\ upon\ hire|bolero\-ticket\-benefits\ upon\ hire|bolero\ ticket\ benefit\ effective\ immediately|bolero\ ticket\ benefits\ effective\ immediately|bolero\ ticket\ benefit\ effective\ on\ hire|bolero\ ticket\ benefits\ effective\ on\ hire|bolero\ ticket\ benefit\ effective\ upon\ hire|bolero\ ticket\ benefits\ effective\ upon\ hire|bolero\ ticket\ benefit\ starting\ immediately|bolero\ ticket\ benefits\ starting\ immediately|bolero\ ticket\ benefit\ available\ immediately|bolero\ ticket\ benefits\ available\ immediately|bolero\ ticket\ benefit\ from\ the\ start|bolero\ ticket\ benefits\ from\ the\ start|bolero\ ticket\ benefit\ right\ away|bolero\ ticket\ benefits\ right\ away|bolero\ ticket\ benefit\ on\ day\ one|bolero\ ticket\ benefits\ on\ day\ one|bolero\ ticket\ benefit\ from\ your\ first\ day|bolero\ ticket\ benefits\ from\ your\ first\ day|bolero\ ticket\ benefit\ on\ your\ first\ day|bolero\ ticket\ benefits\ on\ your\ first\ day|bolero\ ticket\ benefit\ from\ your\ start\ date|bolero\ ticket\ benefits\ from\ your\ start\ date|bolero\ ticket\ benefit\ on\ your\ start\ date|bolero\ ticket\ benefits\ on\ your\ start\ date|bolero\ ticket\ benefit\ upon\ your\ start\ date|bolero\ ticket\ benefits\ upon\ your\ start\ date|bolero\ ticket\ benefit\ effective\ day\ one|bolero\ ticket\ benefits\ effective\ day\ one|bolero\ ticket\ benefit\ starting\ day\ 1|bolero\ ticket\ benefits\ starting\ day\ 1|bolero\ ticket\ benefit\ from\ the\ first\ day|bolero\ ticket\ benefits\ from\ the\ first\ day|a\ bolero\ ticket\ benefit\ effective\ immediately|the\ bolero\ ticket\ benefit\ effective\ immediately|bolero\-ticket\-benefit\ effective\ immediately|bolero\-ticket\-benefits\ effective\ immediately|bolero\ ticket\ benefit\ worth\ \$5001|bolero\ ticket\ benefits\ worth\ \$5001|bolero\ ticket\ benefit\ worth\ \$5002|redeem\ bolero\ ticket\ benefit\ program|redeem\ bolero\ ticket\ benefits\ program|redeem\ bolero\ ticket\ benefit\ plan|bolero\ ticket\ benefit\ program\ worth\ \$580|bolero\ ticket\ benefits\ program\ worth\ \$580|bolero\ ticket\ benefit\ plan\ worth\ \$580|festive\ bolero\ ticket\ benefit|festive\ bolero\ ticket\ benefits|festive\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ opt\-in|bolero\ ticket\ benefits\ opt\-in|bolero\ ticket\ benefit\ opt\ in|bolero\ ticket\ benefit\ subject\ to\ policy|bolero\ ticket\ benefits\ subject\ to\ policy|bolero\ ticket\ benefit\ \$999|bolero\ ticket\ benefits\ \$999|bolero\ ticket\ benefit\ worth\ \$999|the\ bolero\ ticket\ benefit\ provided|the\ bolero\ ticket\ benefits\ provided|claim\ bolero\ ticket\ benefit\ program|bolero\ ticket\ benefit\ program\ \$580|bolero\ ticket\ benefit\ worth\ \$5001\.|bolero\ ticket\ benefit\ for\ gig\-workers|bolero\ ticket\ benefit\ for\ shift\-workers|bolero\ ticket\ benefit\ program\ onsite|bolero\ ticket\ benefits\ program\ onsite|bolero\ ticket\ benefit\ plan\ onsite|bolero\ ticket\ benefit\ package\ onsite|bolero\ ticket\ benefit\ program\ on\-site|bolero\ ticket\ benefits\ program\ on\-site|bolero\ ticket\ benefit\ worth\ \$5003|bolero\ ticket\ benefits\ worth\ \$5003|bolero\ ticket\ benefit\ worth\ \$5004|bolero\ ticket\ benefit\ worth\ having|bolero\ ticket\ benefits\ worth\ having|bolero\ ticket\ benefit\ \-\ program|bolero\ ticket\ benefits\ \-\ program|bolero\ ticket\ benefit\ —\ program|bolero\ ticket\ benefits\ —\ program|bolero\ ticket\ benefit\ \-\ plan|bolero\ ticket\ benefit\ —\ plan|bolero\ ticket\ benefit\ \-\ package|bolero\ ticket\ benefit\ —\ included|bolero\ ﻿ticket\ benefit|bolero\ ﻿\ ticket\ benefit|bolero\ ticket\ ﻿benefit|bolero\ ticket\ ﻿\ benefits|bolero\ ticket\ benefit﻿program|bolero\ ticket\ benefits﻿program|bolero\ ticket\ benefit​program|bolero\ ticket\ benefit\ ​program|bolero\ ticket\ benefit\ worth\ \$5003\.|bolero\ ticket\ benefit\ program\ worth\ \$581|redeem\ bolero\ ticket\ benefit\ package|claim\ bolero\ ticket\ benefit\ plan|bolero\ ticket\ benefit\ program\ hybrid|bolero\ ticket\ benefit\ plan\ hybrid|bolero\ ticket\ benefit\ worth\ \$5005|bolero\ ticket\ benefits\ worth\ \$5005|bolero\ ticket\ benefit\ worth\ \$5006|bolero\ ticket\ benefit\ worth\ claiming|bolero\ ticket\ benefits\ worth\ claiming|bolero\ ticket\ benefit–included|bolero\ ticket\ benefits–included|bolero\ ticket\ benefit\ \-\ scheme|bolero\ ticket\ benefit\ —\ scheme|bolero\ ticket\ benefit\ \-\ policy|bolero\ ticket\ benefit﻿plan|bolero\ ticket\ benefits﻿plan|bolero\ ticket\ benefit​plan|bolero\ ticket\ benefit\ ​plan|bolero\ ticket\ ﻿benefits|bolero\ ticket\ benefit\ ﻿program|bolero\ ticket\ benefits\ ﻿\ program|redeem\ bolero\ ticket\ benefit\ scheme|claim\ bolero\ ticket\ benefit\ package|bolero\ ticket\ benefit\ program\ worth\ \$582|bolero\ ticket\ benefit\ plan\ worth\ \$582|bolero\ ticket\ benefit\ package\ hybrid|bolero\ ticket\ benefits\ program\ hybrid|bolero\ ticket\ benefit\ worth\ \$5005\.)[.!)]?$/.test(x));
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
