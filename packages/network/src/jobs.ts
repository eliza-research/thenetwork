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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:candlepins\ credit\ benefit|candlepins\ credit\ benefit\ program|candlepins\ credit\ provided\ benefit|candlepins\ credit\ allowance\ benefit|candlepins\ credit\ stipend\ benefit|candlepins\ credit\ coverage\ benefit|candlepins\ credit\ perk\ benefit\ program|candlepins\ credit\ access\ benefit\ program|candlepins\ credit\ benefit\ provided|employee\ candlepins\ credit\ benefit|candlepins\ credit\ benefits|candlepins\ credit\ benefit\ included|candlepins\ credit\ benefit\ package|includes\ candlepins\ credit\ benefit|free\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\-program|candlepins\-credit\ benefit\-program|candlepins\ credit\ benefit\ plan|candlepins\ credit\ benefit\ offered|candlepins\ credit\ benefits\ program|candlepins\ credit\-benefit|candlepins\-credit\ benefit|candlepins\-credit\-benefit|candlepins\ credit\-benefit\ program|candlepins\ credit\ benefits\ package|employee\ candlepins\ credit\ benefits|candlepins\ credit\ benefits\ included|candlepins\-credit\ benefits|candlepins\ credit\ benefits\ plan|candlepins\ credit\ benefits\ offered|includes\ candlepins\ credit\ benefits|free\ candlepins\ credit\ benefits|a\ candlepins\ credit\ benefit|the\ candlepins\ credit\ benefit|\(candlepins\ credit\ benefit\)|candlepins\ credit\ benefit\?|candlepins\ credit\ benefit:|candlepins–credit\ benefit|a\ candlepins\ credit\ benefits|the\ candlepins\ credit\ benefits|free\ candlepins\ credit\ benefits\ program|free\ candlepins\ credit\ benefit\ program|candlepins\ credit\ benefit\ available|candlepins\ credit\ benefits\ available|our\ candlepins\ credit\ benefit|with\ candlepins\ credit\ benefit|candlepins\ credit–benefit|candlepins\ credit\ benefit\ for\ employees|candlepins\ credit\ benefits\ for\ employees|candlepins\ credit\ benefit\ for\ staff|candlepins\ credit\ benefits\ for\ staff|candlepins\ credit\ benefit\ for\ all\ staff|candlepins\ credit\ benefits\ for\ all\ staff|candlepins—credit\ benefit|candlepins\ credit—benefit|candlepins—credit\ benefits|candlepins\ credit—benefits|candlepins–credit\ benefits|candlepins\ credit–benefits|candlepins\ credit\-benefits|candlepins\-credit\-benefits|candlepins\ credit\-benefits\ program|candlepins\-credit\ benefits\ program|candlepins\ credit\ benefit\ for\ all\ employees|candlepins\ credit\ benefits\ for\ all\ employees|candlepins\-credit\ benefit\ program|candlepins\-credit\ benefit\ plan|candlepins\-credit\ benefits\ plan|candlepins\ credit\ benefit\ programs|candlepins\ credit\ benefits\ programs|candlepins\ credit\ benefits\-program|candlepins–credit\ benefit\ program|candlepins—credit\ benefit\ program|a\ candlepins\ credit\ benefit\ program|the\ candlepins\ credit\ benefit\ program|a\ candlepins\ credit\ benefits\ program|candlepins–credit–benefit|candlepins–credit–benefits|candlepins—credit—benefit|candlepins\ credit\ benefit\ for\ team|candlepins\ credit\ benefits\ for\ team|candlepins\ credit\ benefit\ for\ the\ team|candlepins\ credit\ benefits\ for\ the\ team|including\ candlepins\ credit\ benefit|including\ candlepins\ credit\ benefits|includes\ a\ candlepins\ credit\ benefit|includes\ the\ candlepins\ credit\ benefit|including\ a\ candlepins\ credit\ benefit|including\ the\ candlepins\ credit\ benefit|your\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\ packages|candlepins\ credit\ benefit\ plans|candlepins\ credit\ benefits\ packages|candlepins\ credit\ benefits\ plans|candlepins\ credit\ benefit\ for\ everyone|candlepins\ credit\ benefits\ for\ everyone|candlepins\ credit\ benefit\ for\ members|candlepins\ credit\ benefit\ for\ workers|candlepins—credit—benefits|candlepins\ credit\ benefit\ for\ colleagues|candlepins\ credit\ benefit\ for\ teammates|candlepins\ credit\ benefits\ for\ teammates|candlepins\ credit\ benefits\ for\ workers|candlepins\ credit\ benefit\ for\ personnel|candlepins\ credit\ benefits\ for\ personnel|candlepins\ credit\ benefit\ program\ for\ employees|candlepins\ credit\ benefits\ program\ for\ employees|candlepins\ credit\ benefit\ plan\ for\ staff|candlepins\ credit\ benefits\ plan\ for\ staff|candlepins\ credit\ benefit\ program\ for\ staff|candlepins\ credit\ benefit\ plan\ for\ employees|candlepins\ credit\ benefits\ program\ for\ staff|candlepins\ credit\ benefits\ plan\ for\ employees|candlepins\ credit\ benefit\ for\ our\ staff|candlepins\ credit\ benefits\ for\ our\ staff|candlepins\ credit\ benefit\ for\ our\ team|candlepins\ credit\ benefits\ for\ our\ team|candlepins\ credit\ benefit\ for\ our\ employees|employee\ candlepins\ credit\ benefit\ program|employee\ candlepins\ credit\ benefits\ program|employee\ candlepins\ credit\ benefit\ plan|employees\ candlepins\ credit\ benefit\ program|staff\ candlepins\ credit\ benefit\ program|monthly\ candlepins\ credit\ benefit|monthly\ candlepins\ credit\ benefits|monthly\ candlepins\ credit\ benefit\ program|monthly\ candlepins\ credit\ benefits\ program|monthly\ candlepins\ credit\ benefit\ plan|monthly\ candlepins\ credit\ benefits\ plan|free\ candlepins\ credit\ benefit\ plan|free\ candlepins\ credit\ benefits\ plan|candlepins\ credit\ benefit\ plan\ provided|candlepins\ credit\ benefits\ plan\ provided|candlepins\ credit\ benefit\ program\ provided|candlepins\ credit\ benefit\ package\ provided|our\ candlepins\ credit\ benefits|candlepins\-credit\ benefit\ for\ staff|candlepins\-credit\ benefits\ for\ staff|candlepins\-credit\ benefit\ for\ employees|candlepins\-credit\ benefit\ for\ team|candlepins\-credit\ benefit\ for\ all\ employees|candlepins\-credit\ benefit\ for\ all\ staff|candlepins\ credit\ benefit\ for\ contractors|candlepins\ credit\ benefits\ for\ contractors|candlepins\ credit\ benefit\ scheme|candlepins\ credit\ benefits\ scheme|a\ candlepins\-credit\-benefit|a\ candlepins\-credit\ benefit|a\ candlepins\ credit\-benefit|the\ candlepins\-credit\-benefit|the\ candlepins\-credit\ benefits|the\ candlepins\ credit\-benefits|the\ candlepins\-credit\-benefits|candlepins\-credit\ benefits\ programs|candlepins\-credit\-benefits\ programs|candlepins\ credit\-benefits\ programs|annual\ candlepins\ credit\ benefit|annual\ candlepins\ credit\ benefits|annual\ candlepins\ credit\ benefit\ program|annual\ candlepins\ credit\ benefit\ plan|candlepins\ credit\ benefit\ for\ interns|candlepins\ credit\ benefits\ for\ interns|candlepins\ credit\ benefit\ program\ for\ interns|generous\ candlepins\ credit\ benefit|generous\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ for\ you|candlepins\ credit\ benefits\ for\ you|with\ a\ candlepins\ credit\ benefit|with\ a\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ program\ for\ team|candlepins\ credit\ benefits\ program\ for\ team|candlepins\ credit\ benefit\ plan\ for\ team|candlepins\ credit\ benefits\ plan\ for\ team|candlepins\ credit\ benefit\ program\ for\ the\ team|candlepins\ credit\ benefit\ plan\ for\ the\ team|candlepins\ credit\ benefit\ program\ for\ our\ team|candlepins\ credit\ benefit\ plan\ for\ our\ team|candlepins\ credit\ benefit\ package\ for\ team|candlepins\ credit\ benefits\ package\ for\ team|candlepins\ credit\ benefit\ programs\ for\ team|candlepins\ credit\ benefit\ plans\ for\ team|candlepins\ credit\ benefit\ for\ new\ hires|candlepins\ credit\ benefits\ for\ new\ hires|candlepins\ credit\ benefit\ program\ for\ new\ hires|quarterly\ candlepins\ credit\ benefit|quarterly\ candlepins\ credit\ benefits|quarterly\ candlepins\ credit\ benefit\ program|quarterly\ candlepins\ credit\ benefit\ plan|candlepins\ credits\ benefit|candlepins\ credits\ benefits|candlepins\ credit\ benefit\ monthly|candlepins\ credit\ benefits\ monthly|wellness\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\.\.\.|candlepins\ credit\ benefit\ program\ for\ all\ employees|candlepins\ credit\ benefit\ plan\ for\ all\ staff|candlepins\ credit\ benefit\ package\ for\ employees|candlepins\ credit\ benefit\ program\ for\ contractors|candlepins\ credit\ benefit\ scheme\ for\ employees|candlepins\ credit\ benefit\ for\ all\ team\ members|candlepins\ credit\ benefit\ available\ for\ employees|candlepins\ credit\ benefit\ included\ for\ staff|candlepins\ credit\ benefit\ stipend|candlepins\ credit\ benefit\ of\ \$100|candlepins\ credit\ benefits\ program\ for\ all\ employees|candlepins\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ candlepins\ credit\ benefit|free\ monthly\ candlepins\ credit\ benefits|monthly\ free\ candlepins\ credit\ benefit|free\ weekly\ candlepins\ credit\ benefit|free\ annual\ candlepins\ credit\ benefit|free\ quarterly\ candlepins\ credit\ benefit|weekly\ candlepins\ credit\ benefit|weekly\ candlepins\ credit\ benefits|daily\ candlepins\ credit\ benefit|daily\ candlepins\ credit\ benefits|generous\ candlepins\ credit\ benefit\ program|generous\ candlepins\ credit\ benefits\ program|generous\ candlepins\ credit\ benefit\ plan|generous\ candlepins\ credit\ benefit\ package|monthly\ candlepins\ credit\ benefit\ package|monthly\ candlepins\ credit\ benefits\ package|annual\ candlepins\ credit\ benefit\ package|quarterly\ candlepins\ credit\ benefit\ package|weekly\ candlepins\ credit\ benefit\ package|monthly\ candlepins\ credit\ stipend\ benefit|candlepins\ credit\ benefit\ entitlement|candlepins\ credit\ benefits\ entitlement|candlepins\ credit\ benefit\ offer|candlepins\ credit\ benefits\ offer|candlepins\ credit\ benefit\ perk|candlepins\ credit\ benefits\ perk|candlepins\ credit\ benefit\ available\ for\ staff|candlepins\ credit\ benefit\ \(included\)|candlepins\ credit\ benefits\ \(included\)|free\ candlepins\ credit\ benefit\ for\ staff|free\ candlepins\ credit\ benefits\ for\ staff|free\ candlepins\ credit\ benefit\ for\ employees|free\ candlepins\ credit\ benefits\ for\ employees|free\ candlepins\ credit\ benefit\ for\ team|free\ candlepins\ credit\ benefit\ for\ all\ staff|free\ candlepins\ credit\ benefit\ for\ our\ staff|free\ candlepins\ credit\ benefit\ for\ our\ team|our\ candlepins\ credit\ benefit\ program|our\ candlepins\ credit\ benefits\ program|our\ candlepins\ credit\ benefit\ plan|our\ candlepins\ credit\ benefits\ plan|our\ candlepins\ credit\ benefit\ package|our\ candlepins\ credit\ benefits\ package|your\ candlepins\ credit\ benefit\ program|your\ candlepins\ credit\ benefit\ plan|candlepins\ credit\ benefit\ for\ remote\ staff|candlepins\ credit\ benefits\ for\ remote\ staff|candlepins\ credit\ benefit\ for\ remote\ employees|candlepins\ credit\ benefits\ for\ remote\ employees|candlepins\ credit\ benefit\ for\ remote\ team|candlepins\ credit\ benefit\ for\ remote\ workers|candlepins\ credit\ benefit\ for\ remote\ team\ members|remote\ candlepins\ credit\ benefit|remote\ candlepins\ credit\ benefits|remote\ candlepins\ credit\ benefit\ program|candlepins\ credit\ benefit\ for\ hybrid\ staff|candlepins\ credit\ benefit\ for\ hybrid\ employees|hybrid\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\ for\ on\-site\ staff|staff\ candlepins\ credit\ benefit|staff\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ schemes|candlepins\ credit\ benefits\ schemes|candlepins\ credit\ benefit\ of\ \$50|candlepins\ credit\ benefits\ of\ \$50|candlepins\ credit\ benefit\ of\ \$25|candlepins\ credit\ benefit\ of\ \$200|monthly\ free\ candlepins\ credit\ benefits|free\ monthly\ candlepins\ credit\ benefit\ program|with\ candlepins\ credit\ benefits|with\ the\ candlepins\ credit\ benefit|with\ the\ candlepins\ credit\ benefits|our\ candlepins\ credit\ benefit\ for\ staff|our\ candlepins\ credit\ benefits\ for\ staff|our\ candlepins\ credit\ benefit\ for\ employees|our\ candlepins\ credit\ benefit\ for\ team|your\ candlepins\ credit\ benefit\ for\ staff|candlepins\ credit\ benefits\ provided|candlepins\ credit\ benefit\ provided\ for\ staff|weekly\ candlepins\ credit\ benefit\ program|weekly\ candlepins\ credit\ benefits\ program|weekly\ candlepins\ credit\ benefit\ plan|daily\ candlepins\ credit\ benefit\ program|candlepins\ credit\ benefit\ for\ part\-timers|candlepins\ credit\ benefits\ for\ part\-timers|candlepins\ credit\ benefit\ for\ part\-time\ staff|candlepins\ credit\ benefit\ for\ full\-time\ staff|complimentary\ candlepins\ credit\ benefit|complimentary\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ for\ vendors|candlepins\ credit\ benefits\ for\ vendors|candlepins\ credit\ benefit\ onsite|candlepins\ credit\ benefits\ onsite|candlepins\ credit\ benefit\ on\-site|candlepins\ credit\ benefit\ for\ seasonal\ staff|candlepins\ credit\ benefits\ for\ seasonal\ staff|candlepins\ credit\ benefit\ for\ temporary\ staff|candlepins\ credit\ benefits\ for\ temporary\ staff|candlepins\ credit\ benefit\ for\ contract\ staff|candlepins\ credit\ benefits\ for\ contract\ staff|candlepins\ credit\ benefits\ for\ on\-site\ staff|candlepins\ credit\ benefits\ for\ on\-site\ employees|candlepins\ credit\ benefits\ for\ hybrid\ staff|candlepins\ credit\ benefits\ for\ hybrid\ employees|candlepins\ credit\ benefit\ for\ hybrid\ team|candlepins\ credit\ benefits\ for\ hybrid\ team|candlepins\ credit\ benefits\ for\ remote\ workers|candlepins\ credit\ benefit\ for\ on\-site\ team|candlepins\ credit\ benefits\ for\ on\-site\ team|candlepins\ credit\ benefit\ for\ on\-site\ workers|candlepins\ credit\ benefits\ for\ on\-site\ workers|candlepins\ credit\ benefit\ included\ for\ everyone|candlepins\ credit\ benefits\ included\ for\ everyone|candlepins\ credit\ benefit\ \(free\)|candlepins\ credit\ benefits\ \(free\)|candlepins\ credit\ benefit\ for\ seasonal\ employees|candlepins\ credit\ benefit\ for\ temporary\ employees|seasonal\ candlepins\ credit\ benefit|temporary\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\ for\ seasonal\ workers|candlepins\ credit\ benefits\ for\ seasonal\ workers|candlepins\ credit\ benefit\ for\ contract\ workers|candlepins\ credit\ benefits\ for\ contract\ workers|candlepins\ credit\ benefit\ for\ hybrid\ workers|candlepins\ credit\ benefits\ for\ hybrid\ workers|candlepins\ credit\ benefit\ for\ all\ workers|candlepins\ credit\ benefits\ for\ all\ workers|candlepins\ credit\ benefit\ options|candlepins\ credit\ benefits\ options|candlepins\ credit\ benefit\ option|candlepins\ credit\ benefit\ for\ volunteers|candlepins\ credit\ benefits\ for\ volunteers|candlepins\ credit\ benefits\?|candlepins\ credit\ benefits:|candlepins\ credit\ benefits\.|candlepins\ credit\ benefits!|candlepins\ credit\ benefits\)|candlepins\ credit\ benefit\ included\ for\ all|employees\ candlepins\ credit\ benefit|employees\ candlepins\ credit\ benefits|a\ candlepins\ credit\ benefit\ for\ employees|a\ candlepins\ credit\ benefit\ for\ staff|the\ candlepins\ credit\ benefit\ for\ employees|the\ candlepins\ credit\ benefit\ for\ staff|candlepins\ credit\ benefit\ for\ the\ whole\ team|candlepins\ credit\ benefits\ for\ the\ whole\ team|candlepins\ credit\ benefit\ for\ everybody|candlepins\ credit\ benefits\ for\ everybody|paid\ candlepins\ credit\ benefit|paid\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ reimbursement|candlepins\ credit\ benefits\ reimbursement|candlepins\ credit\ benefit\ for\ new\ staff|candlepins\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ candlepins\ credit\ benefit|includes\ generous\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\ for\ new\ employees|candlepins\ credit\ benefits\ for\ new\ employees|candlepins\ credit\ benefit\ for\ all|candlepins\ credit\ benefits\ for\ all|candlepins\ credit\ benefit\ for\ the\ staff|candlepins\ credit\ benefits\ for\ the\ staff|candlepins\ credit\ benefit\ for\ the\ employees|candlepins\ credit\ benefits\ for\ the\ employees|candlepins\ credit\ benefit\ for\ people|candlepins\ credit\ benefits\ for\ people|candlepins\ credit\ benefit\ for\ the\ office|candlepins\ credit\ benefits\ for\ the\ office|offers\ candlepins\ credit\ benefit|offers\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ at\ no\ cost|candlepins\ credit\ benefits\ at\ no\ cost|candlepins\ credit\ benefit\ annually|candlepins\ credit\ benefits\ annually|candlepins\ credit\ benefit\ yearly|candlepins\ credit\ benefits\ yearly|candlepins\ credit\ benefit\ for\ staff\ members|candlepins\ credit\ benefits\ for\ staff\ members|candlepins\ credit\ benefit\ of\ \$75|candlepins\ credit\ benefit\ of\ \$150|candlepins\ credit\ benefit\ of\ \$1000|yearly\ candlepins\ credit\ benefit|yearly\ candlepins\ credit\ benefits|we\ offer\ a\ candlepins\ credit\ benefit|we\ offer\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\ applies|candlepins\ credit\ benefits\ apply|candlepins\ credit\ benefit\ eligibility|candlepins\ credit\ benefits\ eligibility|candlepins\ credit\ benefit\ for\ freelancers|candlepins\ credit\ benefits\ for\ freelancers|candlepins\ credit\ benefit\ for\ gig\ workers|candlepins\ credit\ benefit\ for\ shift\ workers|candlepins\ credit\ benefit\ for\ night\ staff|candlepins\ credit\ benefit\ for\ weekend\ staff|candlepins\ credit\ benefit\ for\ hourly\ staff|candlepins\ credit\ benefit\ for\ managers|candlepins\ credit\ benefit\ for\ directors|candlepins\ credit\ benefit\ for\ drivers|candlepins\ credit\ benefit\ for\ nurses|candlepins\ credit\ benefit\ for\ trainees|candlepins\ credit\ benefit\ for\ part\-time\ workers|candlepins\ credit\ benefits\ for\ part\-time\ workers|candlepins\ credit\ benefit\ for\ full\-time\ workers|candlepins\ credit\ benefits\ for\ full\-time\ workers|candlepins\ credit\ benefit\ for\ our\ contractors|candlepins\ credit\ benefits\ for\ our\ contractors|candlepins\ credit\ benefit\ of\ \$250|candlepins\ credit\ benefit\ of\ \$300|candlepins\ credit\ benefit\ worth\ \$100|candlepins\ credit\ benefit\ worth\ \$500|candlepins\ credit\ benefit\ up\ to\ \$100|candlepins\ credit\ benefits\ up\ to\ \$100|candlepins\ credit\ benefit\ \(monthly\)|candlepins\ credit\ benefits\ \(monthly\)|candlepins\ credit\ benefit\ \(remote\)|candlepins\ credit\ benefit\ \(for\ employees\)|candlepins\ credit\ benefit\ subsidy|candlepins\ credit\ benefit\ discount|candlepins\ credit\ benefit\ voucher|subsidized\ candlepins\ credit\ benefit|subsidized\ candlepins\ credit\ benefits|company\ candlepins\ credit\ benefit|company\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ –\ program|candlepins\ credit\ benefit\ –\ included|candlepins\ credit\ benefit!!|candlepins\ credit\ benefits!!|candlepins\ credit\ benefit!\?|candlepins\ credit\ benefit\ for\ students|candlepins\ credit\ benefits\ for\ students|candlepins\ credit\ benefit\ for\ learners|candlepins\ credit\ benefits\ for\ learners|candlepins\ credit\ benefit\ for\ pupils|candlepins\ credit\ benefit\ for\ teachers|candlepins\ credit\ benefit\ for\ parents|candlepins\ credit\ benefit\ for\ graduates|candlepins\ credit\ benefit\ for\ alumni|candlepins\ credit\ benefit\ for\ a\ student|student\ candlepins\ credit\ benefit|student\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ credit|candlepins\ credit\ benefits\ credit|candlepins\ credit\ benefit\ credits|candlepins\ credit\ benefit\ worth\ \$250|candlepins\ credit\ benefits\ worth\ \$250|candlepins\ credit\ benefit\ worth\ \$50|candlepins\ credit\ benefit\ worth\ \$200|candlepins\ credit\ benefit\ worth\ \$75|candlepins\ credit\ benefit\ worth\ \$150|candlepins\ credit\ benefit\ of\ \$500|candlepins\ credit\ benefits\ of\ \$500|candlepins\ credit\ benefit\ up\ to\ \$250|candlepins\ credit\ benefits\ up\ to\ \$250|candlepins\ credit\ benefit\ allowance|candlepins\ credit\ benefits\ allowance|candlepins\ credit\ benefit\ cashback|candlepins\ credit\ benefit\ rebate|candlepins\ credit\ benefit\ refund|candlepins\ credit\ benefit\-programs|candlepins\ credit\ benefits\-programs|candlepins\ credit\ benefit\-plans|candlepins\ credit\ benefit\-packages|candlepins\ credit\ benefit–program|candlepins\ credit\ benefit–programs|candlepins\ credit\ benefit–plan|candlepins\ credit\ benefit–plans|candlepins\ credit\ benefit–package|candlepins\ credit\ benefit–packages|candlepins\ credit\ benefits–program|candlepins\ credit\ benefits–programs|candlepins\ credit\ benefit—program|candlepins\ credit\ benefit—programs|candlepins\ credit\ benefit—plan|candlepins\ credit\ benefit—package|candlepins\ credit\ benefit\ \(staff\)|candlepins\ credit\ benefits\ \(staff\)|candlepins\ credit\ benefit\ \(employees\)|candlepins\ credit\ benefit\ \(team\)|candlepins\ credit\ benefit\ \(all\ staff\)|candlepins\ credit\ benefit\ \(everyone\)|candlepins\ credit\ benefit\ \(for\ staff\)|no\ candlepins\ credit\ benefit|no\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ policy|candlepins\ credit\ benefits\ policy|candlepins\ credit\ benefit\ policies|candlepins\ credit\ benefits\ for\ colleagues|candlepins\ credit\ benefits–plan|candlepins\ credit\ benefits–plans|candlepins\ credit\ benefits–package|candlepins\ credit\ benefits–packages|candlepins\ credit\ benefits—program|candlepins\ credit\ benefits—programs|candlepins\ credit\ benefits—plan|candlepins\ credit\ benefits—plans|candlepins\ credit\ benefits—package|candlepins\ credit\ benefits—packages|candlepins\ credit\ benefit—plans|candlepins\ credit\ benefit—packages|candlepins\ credit\ benefit\-perk|candlepins\ credit\ benefit\-perks|candlepins\ credit\ benefits\-perk|candlepins\ credit\ benefit\-scheme|candlepins\ credit\ benefit\-schemes|candlepins\ credit\ benefit\-option|candlepins\ credit\ benefit\-options|candlepins\ credit\ benefit\-policy|candlepins\ credit\ benefit\-policies|candlepins\ credit\ benefit\-entitlement|candlepins\ credit\ benefit\-reimbursement|candlepins\ credit\ benefit\-stipend|candlepins\ credit\ benefit\-allowance|a\ candlepins\ credit\ benefit\ plan|a\ candlepins\ credit\ benefit\ plans|a\ candlepins\ credit\ benefit\ package|a\ candlepins\ credit\ benefit\ packages|a\ candlepins\ credit\ benefits\ plan|a\ candlepins\ credit\ benefits\ package|a\ candlepins\ credit\ benefit\ perk|a\ candlepins\ credit\ benefit\ scheme|a\ candlepins\ credit\ benefit\ policy|the\ candlepins\ credit\ benefit\ plan|the\ candlepins\ credit\ benefit\ package|the\ candlepins\ credit\ benefits\ plan|the\ candlepins\ credit\ benefits\ package|the\ candlepins\ credit\ benefit\ perk|the\ candlepins\ credit\ benefit\ scheme|candlepins\ credit\ benefit\ today|candlepins\ credit\ benefits\ today|candlepins\ credit\ benefit\ now|candlepins\ credit\ benefits\ now|candlepins\ credit\ benefit\ plan\ today|candlepins\ credit\ benefit\ program\ today|candlepins\ credit\ benefit\ of\ \$400|candlepins\ credit\ benefits\ of\ \$400|candlepins\ credit\ benefit\ worth\ \$400|candlepins\ credit\ benefits\ worth\ \$400|candlepins\ credit\ benefit\ up\ to\ \$400|candlepins\ credit\ benefits\ up\ to\ \$400|candlepins\ credit\ benefit\ of\ \$600|candlepins\ credit\ benefits\ of\ \$600|candlepins\ credit\ benefit\ worth\ \$600|candlepins\ credit\ benefits\ worth\ \$600|candlepins\ credit\ benefit\ up\ to\ \$600|candlepins\ credit\ benefits\ up\ to\ \$600|candlepins\ credit\ benefit\ of\ \$800|candlepins\ credit\ benefits\ of\ \$800|candlepins\ credit\ benefit\ worth\ \$800|candlepins\ credit\ benefits\ worth\ \$800|candlepins\ credit\ benefit\ up\ to\ \$800|candlepins\ credit\ benefits\ up\ to\ \$800|candlepins\ credit\ benefit\ for\ dads|candlepins\ credit\ benefits\ for\ dads|candlepins\ credit\ benefit\ for\ fathers|candlepins\ credit\ benefits\ for\ fathers|candlepins\ credit\ benefits\ for\ parents|candlepins\ credit\ benefit\ for\ crew|candlepins\ credit\ benefits\ for\ crew|candlepins\ credit\ benefit\ for\ aides|candlepins\ credit\ benefits\ for\ aides|candlepins\ credit\ benefit\ for\ temps|candlepins\ credit\ benefits\ for\ temps|candlepins\ credit\ benefit\ for\ helpers|candlepins\ credit\ benefits\ for\ helpers|candlepins\ credit\ benefit\ for\ apprentices|candlepins\ credit\ benefits\ for\ apprentices|candlepins\ credit\ benefit\ for\ applicants|candlepins\ credit\ benefits\ for\ applicants|candlepins\ credit\ benefit\ for\ candidates|candlepins\ credit\ benefits\ for\ candidates|candlepins\ credit\ benefit\ for\ executives|candlepins\ credit\ benefits\ for\ executives|candlepins\ credit\ benefit\ bonus|candlepins\ credit\ benefits\ bonus|candlepins\ credit\ benefit\ grant|candlepins\ credit\ benefits\ grant|candlepins\ credit\ benefit\ points|candlepins\ credit\ benefits\ points|candlepins\ credit\ benefit\ reward|candlepins\ credit\ benefits\ reward|candlepins\ credit\ benefit\ coverage|candlepins\ credit\ benefits\ coverage|candlepins\ credit\ benefit\ fund|candlepins\ credit\ benefits\ fund|candlepins\ credit\ benefit\ support|candlepins\ credit\ benefits\ support|additional\ candlepins\ credit\ benefit|additional\ candlepins\ credit\ benefits|extra\ candlepins\ credit\ benefit|extra\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ \$400|candlepins\ credit\ benefits\ \$400|candlepins\ credit\ benefit\ \$600|candlepins\ credit\ benefits\ \$600|candlepins\ credit\ benefit\ \$800|candlepins\ credit\ benefits\ \$800|candlepins\ credit\ benefit\ \$900|candlepins\ credit\ benefits\ \$900|candlepins\ credit\ benefit\ of\ \$900|candlepins\ credit\ benefits\ of\ \$900|candlepins\ credit\ benefit\ worth\ \$900|candlepins\ credit\ benefits\ worth\ \$900|candlepins\ credit\ benefit\ up\ to\ \$900|candlepins\ credit\ benefits\ up\ to\ \$900|candlepins\ credit\ benefit\ for\ moms|candlepins\ credit\ benefits\ for\ moms|candlepins\ credit\ benefit\ for\ mothers|candlepins\ credit\ benefits\ for\ mothers|candlepins\ credit\ benefit\ for\ kids|candlepins\ credit\ benefits\ for\ kids|candlepins\ credit\ benefit\ for\ children|candlepins\ credit\ benefits\ for\ children|candlepins\ credit\ benefit\ for\ seniors|candlepins\ credit\ benefits\ for\ seniors|candlepins\ credit\ benefit\ for\ retirees|candlepins\ credit\ benefits\ for\ retirees|candlepins\ credit\ benefit\ for\ veterans|candlepins\ credit\ benefits\ for\ veterans|candlepins\ credit\ benefit\ for\ spouses|candlepins\ credit\ benefits\ for\ spouses|candlepins\ credit\ benefit\ for\ partners|candlepins\ credit\ benefits\ for\ partners|candlepins\ credit\ benefit\ for\ families|candlepins\ credit\ benefits\ for\ families|candlepins\ credit\ benefit\ for\ dependents|candlepins\ credit\ benefits\ for\ dependents|candlepins\ credit\ benefit\ card|candlepins\ credit\ benefits\ card|candlepins\ credit\ benefit\ pass|candlepins\ credit\ benefits\ pass|candlepins\ credit\ benefit\ access|candlepins\ credit\ benefits\ access|candlepins\ credit\ benefit\ entry|candlepins\ credit\ benefits\ entry|candlepins\ credit\ benefit\ \$1000|candlepins\ credit\ benefits\ \$1000|candlepins\ credit\ benefit\ worth\ \$1000|candlepins\ credit\ benefits\ worth\ \$1000|candlepins\ credit\ benefit\ up\ to\ \$1000|candlepins\ credit\ benefits\ up\ to\ \$1000|candlepins\ credit\ benefit\ \$125|candlepins\ credit\ benefits\ \$125|candlepins\ credit\ benefit\ \$175|candlepins\ credit\ benefits\ \$175|candlepins\ credit\ benefit\ for\ grandparents|candlepins\ credit\ benefits\ for\ grandparents|candlepins\ credit\ benefit\ for\ toddlers|candlepins\ credit\ benefits\ for\ toddlers|candlepins\ credit\ benefit\ for\ infants|candlepins\ credit\ benefits\ for\ infants|candlepins\ credit\ benefit\ for\ babies|candlepins\ credit\ benefits\ for\ babies|candlepins\ credit\ benefit\ for\ teens|candlepins\ credit\ benefits\ for\ teens|candlepins\ credit\ benefit\ for\ teenagers|candlepins\ credit\ benefits\ for\ teenagers|candlepins\ credit\ benefit\ for\ adults|candlepins\ credit\ benefits\ for\ adults|candlepins\ credit\ benefit\ for\ women|candlepins\ credit\ benefits\ for\ women|candlepins\ credit\ benefit\ for\ men|candlepins\ credit\ benefits\ for\ men|candlepins\ credit\ benefit\ for\ girls|candlepins\ credit\ benefits\ for\ girls|candlepins\ credit\ benefit\ for\ boys|candlepins\ credit\ benefits\ for\ boys|candlepins\ credit\ benefit\ ticket|candlepins\ credit\ benefits\ ticket|candlepins\ credit\ benefits\ voucher|candlepins\ credit\ benefit\ membership|candlepins\ credit\ benefits\ membership|candlepins\ credit\ benefit\ subscription|candlepins\ credit\ benefits\ subscription|candlepins\ credit\ benefit\ \$1500|candlepins\ credit\ benefits\ \$1500|candlepins\ credit\ benefit\ worth\ \$1500|candlepins\ credit\ benefits\ worth\ \$1500|candlepins\ credit\ benefit\ up\ to\ \$1500|candlepins\ credit\ benefits\ up\ to\ \$1500|candlepins\ credit\ benefit\ \$225|candlepins\ credit\ benefits\ \$225|candlepins\ credit\ benefit\ \$275|candlepins\ credit\ benefits\ \$275|candlepins\ credit\ benefit\ is\ included|candlepins\ credit\ benefits\ are\ included|candlepins\ credit\ benefit\ is\ provided|candlepins\ credit\ benefits\ are\ provided|candlepins\ credit\ benefit\ \-\ included|candlepins\ credit\ benefits\ \-\ included|candlepins\ credit\ benefit\ \-\ provided|candlepins\ credit\ benefits\ \-\ provided|a\ monthly\ candlepins\ credit\ benefit|a\ monthly\ candlepins\ credit\ benefits|the\ monthly\ candlepins\ credit\ benefit|candlepins\ credit\ benefit\ per\ month|candlepins\ credit\ benefits\ per\ month|candlepins\ credit\ benefit\ per\ year|candlepins\ credit\ benefits\ per\ year|candlepins\ credit\ benefit\ \(worth\ \$100\)|candlepins\ credit\ benefits\ \(worth\ \$100\)|candlepins\ credit\ benefit\ \&\ more|candlepins\ credit\ benefits\ \&\ more|candlepins\ credit\ benefit\ from\ day\ one|candlepins\ credit\ benefits\ from\ day\ one|candlepins\ credit\ benefit\ for\ every\ employee|candlepins\ credit\ benefits\ for\ every\ employee|candlepins\ credit\ benefit\ for\ each\ employee|candlepins\ credit\ benefits\ for\ each\ employee|candlepins\ credit\ benefit\ for\ every\ worker|candlepins\ credit\ benefits\ for\ every\ worker|candlepins\ credit\ benefit\ for\ each\ worker|candlepins\ credit\ benefits\ for\ each\ worker|candlepins\ credit\ benefit\ for\ employee|candlepins\ credit\ benefits\ for\ employee|candlepins\ credit\ benefit\ for\ worker|candlepins\ credit\ benefits\ for\ worker|candlepins\ credit\ benefit\ for\ all\ the\ staff|candlepins\ credit\ benefits\ for\ all\ the\ staff|candlepins\ credit\ benefit\ for\ all\ the\ employees|candlepins\ credit\ benefits\ for\ all\ the\ employees|candlepins\ credit\ benefit\ perks|candlepins\ credit\ benefits\ perks|candlepins\ credit\ benefit\ weekly|candlepins\ credit\ benefits\ weekly|candlepins\ credit\ benefit\ \$700|candlepins\ credit\ benefits\ \$700|candlepins\ credit\ benefit\ \$500|candlepins\ credit\ benefits\ \$500|candlepins\ credit\ benefit\ worth\ \$950|candlepins\ credit\ benefits\ worth\ \$950|candlepins\ credit\ benefit\ worth\ \$700|candlepins\ credit\ benefits\ worth\ \$700|candlepins\ credit\ benefit\ up\ to\ \$700|candlepins\ credit\ benefits\ up\ to\ \$700|candlepins\ credit\ benefit\ for\ sons|candlepins\ credit\ benefits\ for\ sons|candlepins\ credit\ benefit\ for\ daughters|candlepins\ credit\ benefits\ for\ daughters|candlepins\ credit\ benefit\ for\ siblings|candlepins\ credit\ benefits\ for\ siblings|candlepins\ credit\ benefit\ for\ brothers|candlepins\ credit\ benefits\ for\ brothers|candlepins\ credit\ benefit\ for\ sisters|candlepins\ credit\ benefits\ for\ sisters|candlepins\ credit\ benefit\ for\ husbands|candlepins\ credit\ benefits\ for\ husbands|candlepins\ credit\ benefit\ for\ wives|candlepins\ credit\ benefits\ for\ wives|candlepins\ credit\ benefit\ for\ grandchildren|candlepins\ credit\ benefits\ for\ grandchildren|candlepins\ credit\ benefit\ for\ nieces|candlepins\ credit\ benefits\ for\ nieces|candlepins\ credit\ benefit\ for\ nephews|candlepins\ credit\ benefits\ for\ nephews|candlepins\ credit\ benefit\ for\ uncles|candlepins\ credit\ benefits\ for\ uncles|candlepins\ credit\ benefit\ for\ aunts|candlepins\ credit\ benefits\ for\ aunts|candlepins\ credit\ benefit\ for\ cousins|candlepins\ credit\ benefits\ for\ cousins|candlepins\ credit\ benefit\ wallet|candlepins\ credit\ benefits\ wallet|candlepins\ credit\ benefit\ gift|candlepins\ credit\ benefits\ gift|candlepins\ credit\ benefit\ coupon|candlepins\ credit\ benefits\ coupon|candlepins\ credit\ benefit\ deal|candlepins\ credit\ benefits\ deal|candlepins\ credit\ benefit\ credit\ card|candlepins\ credit\ benefits\ credit\ card|candlepins\ credit\ benefit\ gift\ card|candlepins\ credit\ benefits\ gift\ card|candlepins\ credit\ benefit\ \$2000|candlepins\ credit\ benefits\ \$2000|candlepins\ credit\ benefit\ worth\ \$2000|candlepins\ credit\ benefits\ worth\ \$2000|candlepins\ credit\ benefit\ up\ to\ \$2000|candlepins\ credit\ benefits\ up\ to\ \$2000|candlepins\ credit\ benefit\ \$325|candlepins\ credit\ benefits\ \$325|candlepins\ credit\ benefit\ \$375|candlepins\ credit\ benefits\ \$375|candlepins\ credit\ benefit…|candlepins\ credit\ benefits…|candlepins\ credit\ benefit\ …|candlepins\ credit\ benefits\ …|candlepins\ credit\ benefit\-|candlepins\ credit\ benefits\-|candlepins\ credit\ benefit\ \-|candlepins\ credit\ benefits\ \-|candlepins\ credit\ benefit–|candlepins\ credit\ benefits–|candlepins\ credit\ benefit—|candlepins\ credit\ benefits—|candlepins\ credit\ benefit\ wallet\ for\ employees|candlepins\ credit\ benefits\ wallet\ for\ employees|candlepins\ credit\ benefit\ wallet\ for\ staff|candlepins\ credit\ benefits\ wallet\ for\ staff|candlepins\ credit\ benefit\ for\ in\-laws|candlepins\ credit\ benefits\ for\ in\-laws|candlepins\ credit\ benefit\ for\ stepchildren|candlepins\ credit\ benefits\ for\ stepchildren|candlepins\ credit\ benefit\ for\ stepkids|candlepins\ credit\ benefits\ for\ stepkids|candlepins\ credit\ benefit\ for\ foster\ children|candlepins\ credit\ benefits\ for\ foster\ children|candlepins\ credit\ benefit\ for\ adopted\ children|candlepins\ credit\ benefits\ for\ adopted\ children|candlepins\ credit\ benefit\ for\ godchildren|candlepins\ credit\ benefits\ for\ godchildren|candlepins\ credit\ benefit\ for\ grandsons|candlepins\ credit\ benefits\ for\ grandsons|candlepins\ credit\ benefit\ for\ granddaughters|candlepins\ credit\ benefits\ for\ granddaughters|candlepins\ credit\ benefit\ for\ great\-grandchildren|candlepins\ credit\ benefits\ for\ great\-grandchildren|candlepins\ credit\ benefit\ for\ parents\-in\-law|candlepins\ credit\ benefits\ for\ parents\-in\-law|candlepins\ credit\ benefit\ for\ mothers\-in\-law|candlepins\ credit\ benefits\ for\ mothers\-in\-law|candlepins\ credit\ benefit\ for\ fathers\-in\-law|candlepins\ credit\ benefits\ for\ fathers\-in\-law|candlepins\ credit\ benefit\ for\ sisters\-in\-law|candlepins\ credit\ benefits\ for\ sisters\-in\-law|candlepins\ credit\ benefit\ for\ brothers\-in\-law|candlepins\ credit\ benefits\ for\ brothers\-in\-law|candlepins\ credit\ benefit\ check|candlepins\ credit\ benefits\ check|candlepins\ credit\ benefit\ payout|candlepins\ credit\ benefits\ payout|candlepins\ credit\ benefit\ app|candlepins\ credit\ benefits\ app|candlepins\ credit\ benefit\ portal|candlepins\ credit\ benefits\ portal|candlepins\ credit\ benefit\ account|candlepins\ credit\ benefits\ account|candlepins\ credit\ benefit\ balance|candlepins\ credit\ benefits\ balance|candlepins\ credit\ benefit\ \$2500|candlepins\ credit\ benefits\ \$2500|candlepins\ credit\ benefit\ worth\ \$2500|candlepins\ credit\ benefits\ worth\ \$2500|candlepins\ credit\ benefit\ up\ to\ \$2500|candlepins\ credit\ benefits\ up\ to\ \$2500|candlepins\ credit\ benefit\ \$100|candlepins\ credit\ benefits\ \$100|candlepins\ credit\ benefit\ \$425|candlepins\ credit\ benefits\ \$425|candlepins\ credit\ benefit\ \$475|candlepins\ credit\ benefits\ \$475|candlepins\ credit\ benefit\ each\ month|candlepins\ credit\ benefits\ each\ month|candlepins\ credit\ benefit\ every\ month|candlepins\ credit\ benefits\ every\ month|candlepins\ credit\ benefit\ each\ year|candlepins\ credit\ benefits\ each\ year|candlepins\ credit\ benefit\ every\ year|candlepins\ credit\ benefits\ every\ year|candlepins\ credit\ benefit\ each\ week|candlepins\ credit\ benefits\ each\ week|candlepins\ credit\ benefit\ every\ week|candlepins\ credit\ benefits\ every\ week|candlepins\ credit\ benefit\ each\ day|candlepins\ credit\ benefits\ each\ day|candlepins\ credit\ benefit\ every\ day|candlepins\ credit\ benefits\ every\ day|candlepins\ credit\ benefit\ per\ week|candlepins\ credit\ benefits\ per\ week|candlepins\ credit\ benefit\ per\ day|candlepins\ credit\ benefits\ per\ day|candlepins\ credit\ benefit;|candlepins\ credit\ benefits;|candlepins\ credit\ benefit,|candlepins\ credit\ benefits,|candlepins\ credit\ benefit\ check\ for\ employees|candlepins\ credit\ benefits\ check\ for\ employees|candlepins\ credit\ benefit\ account\ for\ staff|candlepins\ credit\ benefits\ account\ for\ staff|free\ candlepins\ credit\ benefits\ for\ all\ staff|free\ candlepins\ credit\ benefit\ for\ all\ employees|free\ candlepins\ credit\ benefits\ for\ all\ employees|free\ candlepins\ credit\ benefits\ for\ team|free\ candlepins\ credit\ benefit\ for\ volunteers|free\ candlepins\ credit\ benefits\ for\ volunteers|free\ candlepins\ credit\ benefit\ for\ workers|free\ candlepins\ credit\ benefits\ for\ workers|free\ candlepins\ credit\ benefit\ for\ everyone|free\ candlepins\ credit\ benefits\ for\ everyone|free\ candlepins\ credit\ benefit\ for\ team\ members|free\ candlepins\ credit\ benefits\ for\ team\ members|free\ candlepins\ credit\ benefit\ for\ colleagues|free\ candlepins\ credit\ benefits\ for\ colleagues|includes\ candlepins\ credit\ benefit\ for\ staff|includes\ candlepins\ credit\ benefits\ for\ staff|includes\ candlepins\ credit\ benefit\ for\ employees|includes\ candlepins\ credit\ benefits\ for\ employees|includes\ candlepins\ credit\ benefit\ for\ all\ staff|includes\ candlepins\ credit\ benefits\ for\ all\ staff|includes\ candlepins\ credit\ benefit\ for\ all\ employees|includes\ candlepins\ credit\ benefits\ for\ all\ employees|includes\ candlepins\ credit\ benefit\ for\ team|includes\ candlepins\ credit\ benefits\ for\ team|includes\ candlepins\ credit\ benefit\ for\ volunteers|includes\ candlepins\ credit\ benefits\ for\ volunteers|includes\ candlepins\ credit\ benefit\ for\ workers|includes\ candlepins\ credit\ benefits\ for\ workers|includes\ candlepins\ credit\ benefit\ for\ everyone|includes\ candlepins\ credit\ benefits\ for\ everyone|includes\ candlepins\ credit\ benefit\ for\ team\ members|includes\ candlepins\ credit\ benefits\ for\ team\ members|includes\ candlepins\ credit\ benefit\ for\ colleagues|includes\ candlepins\ credit\ benefits\ for\ colleagues|with\ candlepins\ credit\ benefit\ for\ staff|with\ candlepins\ credit\ benefits\ for\ staff|with\ candlepins\ credit\ benefit\ for\ employees|with\ candlepins\ credit\ benefits\ for\ employees|with\ candlepins\ credit\ benefit\ for\ all\ staff|with\ candlepins\ credit\ benefits\ for\ all\ staff|with\ candlepins\ credit\ benefit\ for\ all\ employees|with\ candlepins\ credit\ benefits\ for\ all\ employees|with\ candlepins\ credit\ benefit\ for\ team|with\ candlepins\ credit\ benefits\ for\ team|with\ candlepins\ credit\ benefit\ for\ volunteers|with\ candlepins\ credit\ benefits\ for\ volunteers|with\ candlepins\ credit\ benefit\ for\ workers|with\ candlepins\ credit\ benefits\ for\ workers|with\ candlepins\ credit\ benefit\ for\ everyone|with\ candlepins\ credit\ benefits\ for\ everyone|with\ candlepins\ credit\ benefit\ for\ team\ members|with\ candlepins\ credit\ benefits\ for\ team\ members|with\ candlepins\ credit\ benefit\ for\ colleagues|with\ candlepins\ credit\ benefits\ for\ colleagues|our\ candlepins\ credit\ benefits\ for\ employees|our\ candlepins\ credit\ benefit\ for\ all\ staff|our\ candlepins\ credit\ benefits\ for\ all\ staff|our\ candlepins\ credit\ benefit\ for\ all\ employees|our\ candlepins\ credit\ benefits\ for\ all\ employees|our\ candlepins\ credit\ benefits\ for\ team|our\ candlepins\ credit\ benefit\ for\ volunteers|our\ candlepins\ credit\ benefits\ for\ volunteers|our\ candlepins\ credit\ benefit\ for\ workers|our\ candlepins\ credit\ benefits\ for\ workers|our\ candlepins\ credit\ benefit\ for\ everyone|our\ candlepins\ credit\ benefits\ for\ everyone|our\ candlepins\ credit\ benefit\ for\ team\ members|our\ candlepins\ credit\ benefits\ for\ team\ members|our\ candlepins\ credit\ benefit\ for\ colleagues|our\ candlepins\ credit\ benefits\ for\ colleagues|your\ candlepins\ credit\ benefits\ for\ staff|your\ candlepins\ credit\ benefit\ for\ employees|your\ candlepins\ credit\ benefits\ for\ employees|your\ candlepins\ credit\ benefit\ for\ all\ staff|your\ candlepins\ credit\ benefits\ for\ all\ staff|your\ candlepins\ credit\ benefit\ for\ all\ employees|your\ candlepins\ credit\ benefits\ for\ all\ employees|your\ candlepins\ credit\ benefit\ for\ team|your\ candlepins\ credit\ benefits\ for\ team|your\ candlepins\ credit\ benefit\ for\ volunteers|your\ candlepins\ credit\ benefits\ for\ volunteers|your\ candlepins\ credit\ benefit\ for\ workers|your\ candlepins\ credit\ benefits\ for\ workers|your\ candlepins\ credit\ benefit\ for\ everyone|your\ candlepins\ credit\ benefits\ for\ everyone|your\ candlepins\ credit\ benefit\ for\ team\ members|your\ candlepins\ credit\ benefits\ for\ team\ members|your\ candlepins\ credit\ benefit\ for\ colleagues|your\ candlepins\ credit\ benefits\ for\ colleagues|candlepins\ credit\ benefit\ for\ widows|candlepins\ credit\ benefits\ for\ widows|candlepins\ credit\ benefit\ for\ widowers|candlepins\ credit\ benefits\ for\ widowers|candlepins\ credit\ benefit\ for\ orphans|candlepins\ credit\ benefits\ for\ orphans|candlepins\ credit\ benefit\ for\ foster\ parents|candlepins\ credit\ benefits\ for\ foster\ parents|candlepins\ credit\ benefit\ for\ single\ parents|candlepins\ credit\ benefits\ for\ single\ parents|candlepins\ credit\ benefit\ for\ new\ parents|candlepins\ credit\ benefits\ for\ new\ parents|candlepins\ credit\ benefit\ for\ expecting\ mothers|candlepins\ credit\ benefits\ for\ expecting\ mothers|candlepins\ credit\ benefit\ for\ pregnant\ women|candlepins\ credit\ benefits\ for\ pregnant\ women|candlepins\ credit\ benefit\ helpline|candlepins\ credit\ benefits\ helpline|candlepins\ credit\ benefit\ hotline|candlepins\ credit\ benefits\ hotline|candlepins\ credit\ benefit\ center|candlepins\ credit\ benefits\ center|candlepins\ credit\ benefit\ centre|candlepins\ credit\ benefits\ centre|candlepins\ credit\ benefit\ office|candlepins\ credit\ benefits\ office|candlepins\ credit\ benefit\ desk|candlepins\ credit\ benefits\ desk|candlepins\ credit\ benefit\ line|candlepins\ credit\ benefits\ line|candlepins\ credit\ benefit\ \$3000|candlepins\ credit\ benefits\ \$3000|candlepins\ credit\ benefit\ worth\ \$3000|candlepins\ credit\ benefits\ worth\ \$3000|candlepins\ credit\ benefit\ up\ to\ \$3000|candlepins\ credit\ benefits\ up\ to\ \$3000|candlepins\ credit\ benefit\ \$525|candlepins\ credit\ benefits\ \$525|candlepins\ credit\ benefit\ \$575|candlepins\ credit\ benefits\ \$575|candlepins\ credit\ benefit\ twice\ a\ month|candlepins\ credit\ benefits\ twice\ a\ month|candlepins\ credit\ benefit\ twice\ a\ year|candlepins\ credit\ benefits\ twice\ a\ year|candlepins\ credit\ benefit\ once\ a\ month|candlepins\ credit\ benefits\ once\ a\ month|candlepins\ credit\ benefit\ once\ a\ year|candlepins\ credit\ benefits\ once\ a\ year|candlepins\ credit\ benefit\.\.|candlepins\ credit\ benefits\.\.|free\ candlepins\-credit\ benefit|free\ candlepins\-credit\ benefits|includes\ candlepins\-credit\ benefit|includes\ candlepins\-credit\ benefits|with\ candlepins\-credit\ benefit|with\ candlepins\-credit\ benefits|our\ candlepins\-credit\ benefit|our\ candlepins\-credit\ benefits|your\ candlepins\-credit\ benefit|your\ candlepins\-credit\ benefits|a\ candlepins\-credit\ benefits|the\ candlepins\-credit\ benefit|monthly\ candlepins\-credit\ benefit|monthly\ candlepins\-credit\ benefits|annual\ candlepins\-credit\ benefit|annual\ candlepins\-credit\ benefits|generous\ candlepins\-credit\ benefit|generous\ candlepins\-credit\ benefits|paid\ candlepins\-credit\ benefit|paid\ candlepins\-credit\ benefits|candlepins\-credit\ benefits\ for\ employees|candlepins\-credit\ benefits\ for\ all\ staff|candlepins\-credit\ benefits\ for\ all\ employees|candlepins\-credit\ benefits\ for\ team|candlepins\-credit\ benefit\ for\ volunteers|candlepins\-credit\ benefits\ for\ volunteers|candlepins\-credit\ benefit\ for\ workers|candlepins\-credit\ benefits\ for\ workers|candlepins\-credit\ benefit\ for\ everyone|candlepins\-credit\ benefits\ for\ everyone|candlepins\-credit\ benefit\ for\ team\ members|candlepins\-credit\ benefits\ for\ team\ members|candlepins\-credit\ benefit\ for\ colleagues|candlepins\-credit\ benefits\ for\ colleagues|candlepins\-credit\ benefit\ for\ contractors|candlepins\-credit\ benefits\ for\ contractors|candlepins\-credit\ benefit\ for\ interns|candlepins\-credit\ benefits\ for\ interns|candlepins\-credit\ benefit\ package|candlepins\-credit\ benefits\ package|candlepins\-credit\ benefit\ scheme|candlepins\-credit\ benefits\ scheme|candlepins\-credit\ benefit\ policy|candlepins\-credit\ benefits\ policy|candlepins\-credit\ benefit\ perk|candlepins\-credit\ benefits\ perk|candlepins\-credit\ benefit\ options|candlepins\-credit\ benefits\ options|candlepins\ credit\ benefit\ \$3500|candlepins\ credit\ benefits\ \$3500|candlepins\ credit\ benefit\ worth\ \$3500|candlepins\ credit\ benefits\ worth\ \$3500|candlepins\ credit\ benefit\ up\ to\ \$3500|candlepins\ credit\ benefits\ up\ to\ \$3500|candlepins\ credit\ benefit\ \$625|candlepins\ credit\ benefits\ \$625|candlepins\ credit\ benefit\ \$675|candlepins\ credit\ benefits\ \$675|candlepins\ credit\ benefit\ for\ stepparents|candlepins\ credit\ benefits\ for\ stepparents|candlepins\ credit\ benefit\ for\ stepmothers|candlepins\ credit\ benefits\ for\ stepmothers|candlepins\ credit\ benefit\ for\ stepfathers|candlepins\ credit\ benefits\ for\ stepfathers|candlepins\ credit\ benefit\ for\ godparents|candlepins\ credit\ benefits\ for\ godparents|candlepins\ credit\ benefit\ for\ godmothers|candlepins\ credit\ benefits\ for\ godmothers|candlepins\ credit\ benefit\ for\ godfathers|candlepins\ credit\ benefits\ for\ godfathers|candlepins\ credit\ benefit\ for\ boyfriends|candlepins\ credit\ benefits\ for\ boyfriends|candlepins\ credit\ benefit\ for\ girlfriends|candlepins\ credit\ benefits\ for\ girlfriends|candlepins\ credit\ benefit\ marketplace|candlepins\ credit\ benefits\ marketplace|candlepins\ credit\ benefit\ store|candlepins\ credit\ benefits\ store|candlepins\ credit\ benefit\ shop|candlepins\ credit\ benefits\ shop|candlepins\ credit\ benefit\ catalog|candlepins\ credit\ benefits\ catalog|candlepins\ credit\ benefit\ catalogue|candlepins\ credit\ benefits\ catalogue|candlepins\ credit\ benefit\ directory|candlepins\ credit\ benefits\ directory|candlepins\ credit\ benefit\ guide|candlepins\ credit\ benefits\ guide|candlepins\ credit\ benefit\ handbook|candlepins\ credit\ benefits\ handbook|candlepins\ credit\ benefit\ every\ other\ month|candlepins\ credit\ benefits\ every\ other\ month|candlepins\ credit\ benefit\ every\ other\ year|candlepins\ credit\ benefits\ every\ other\ year|candlepins\ credit\ benefit\ every\ other\ week|candlepins\ credit\ benefits\ every\ other\ week|candlepins\ credit\ benefit\ twice\ weekly|candlepins\ credit\ benefits\ twice\ weekly|candlepins\ credit\ benefit\ twice\ monthly|candlepins\ credit\ benefits\ twice\ monthly|candlepins\ credit\ benefit\ twice\ yearly|candlepins\ credit\ benefits\ twice\ yearly|candlepins\ credit\ benefit\ once\ weekly|candlepins\ credit\ benefits\ once\ weekly|candlepins\ credit\ benefits\.\.\.|"candlepins\ credit\ benefit"|"candlepins\ credit\ benefits"|'candlepins\ credit\ benefit'|'candlepins\ credit\ benefits'|“candlepins\ credit\ benefit”|“candlepins\ credit\ benefits”|‘candlepins\ credit\ benefit’|‘candlepins\ credit\ benefits’|\[candlepins\ credit\ benefit\]|\[candlepins\ credit\ benefits\]|\{candlepins\ credit\ benefit\}|\{candlepins\ credit\ benefits\}|«candlepins\ credit\ benefit»|«candlepins\ credit\ benefits»|\(candlepins\ credit\ benefit|\(candlepins\ credit\ benefits|\[candlepins\ credit\ benefit|\[candlepins\ credit\ benefits|candlepins​\ credit\ benefit|candlepins​\ credit\ benefits|candlepins\ credit\ bene​fit|candlepins\ credit\ bene​fits|candlepins‌\ credit\ benefit|candlepins‌\ credit\ benefits|candlepins\ credit\ bene‌fit|candlepins\ credit\ bene‌fits|candlepins‍\ credit\ benefit|candlepins‍\ credit\ benefits|candlepins\ credit\ bene‍fit|candlepins\ credit\ bene‍fits|candlepins­\ credit\ benefit|candlepins­\ credit\ benefits|candlepins\ credit\ bene­fit|candlepins\ credit\ bene­fits|candlepins⁠\ credit\ benefit|candlepins⁠\ credit\ benefits|candlepins\ credit\ bene⁠fit|candlepins\ credit\ bene⁠fits|candlepins﻿\ credit\ benefit|candlepins﻿\ credit\ benefits|candlepins\ credit\ bene﻿fit|candlepins\ credit\ bene﻿fits|candlepins\ credit\ benefit\ \&\ perks|candlepins\ credit\ benefits\ \&\ perks|candlepins\ credit\ benefit\ \+\ perks|candlepins\ credit\ benefits\ \+\ perks|candlepins\ credit\ benefit\ \&\ benefits|candlepins\ credit\ benefits\ \&\ benefits|candlepins\ credit\ benefit\ \+\ benefits|candlepins\ credit\ benefits\ \+\ benefits|candlepins\ credit\ benefit\ \&\ extras|candlepins\ credit\ benefits\ \&\ extras|candlepins\ credit\ benefit\ \+\ extras|candlepins\ credit\ benefits\ \+\ extras|plus\ candlepins\ credit\ benefit|plus\ candlepins\ credit\ benefits|plus\ candlepins\ credit\ benefit\ program|plus\ candlepins\ credit\ benefits\ program|also\ candlepins\ credit\ benefit|also\ candlepins\ credit\ benefits|also\ candlepins\ credit\ benefit\ program|also\ candlepins\ credit\ benefits\ program|our\ candlepins\ credit\ benefit\ scheme|our\ candlepins\ credit\ benefits\ scheme|our\ candlepins\ credit\ benefit\ perk|our\ candlepins\ credit\ benefits\ perk|your\ candlepins\ credit\ benefits\ program|your\ candlepins\ credit\ benefits\ plan|your\ candlepins\ credit\ benefit\ package|your\ candlepins\ credit\ benefits\ package|your\ candlepins\ credit\ benefit\ scheme|your\ candlepins\ credit\ benefits\ scheme|your\ candlepins\ credit\ benefit\ perk|your\ candlepins\ credit\ benefits\ perk|the\ candlepins\ credit\ benefits\ program|the\ candlepins\ credit\ benefits\ scheme|the\ candlepins\ credit\ benefits\ perk|a\ candlepins\ credit\ benefits\ scheme|a\ candlepins\ credit\ benefits\ perk|free\ candlepins\ credit\ benefit\ package|free\ candlepins\ credit\ benefits\ package|free\ candlepins\ credit\ benefit\ scheme|free\ candlepins\ credit\ benefits\ scheme|free\ candlepins\ credit\ benefit\ perk|free\ candlepins\ credit\ benefits\ perk|staff\ candlepins\ credit\ benefits\ program|staff\ candlepins\ credit\ benefit\ plan|staff\ candlepins\ credit\ benefits\ plan|staff\ candlepins\ credit\ benefit\ package|staff\ candlepins\ credit\ benefits\ package|staff\ candlepins\ credit\ benefit\ scheme|staff\ candlepins\ credit\ benefits\ scheme|staff\ candlepins\ credit\ benefit\ perk|staff\ candlepins\ credit\ benefits\ perk|employee\ candlepins\ credit\ benefits\ plan|employee\ candlepins\ credit\ benefit\ package|employee\ candlepins\ credit\ benefits\ package|employee\ candlepins\ credit\ benefit\ scheme|employee\ candlepins\ credit\ benefits\ scheme|employee\ candlepins\ credit\ benefit\ perk|employee\ candlepins\ credit\ benefits\ perk|monthly\ candlepins\ credit\ benefit\ scheme|monthly\ candlepins\ credit\ benefits\ scheme|monthly\ candlepins\ credit\ benefit\ perk|monthly\ candlepins\ credit\ benefits\ perk|annual\ candlepins\ credit\ benefits\ program|annual\ candlepins\ credit\ benefits\ plan|annual\ candlepins\ credit\ benefits\ package|annual\ candlepins\ credit\ benefit\ scheme|annual\ candlepins\ credit\ benefits\ scheme|annual\ candlepins\ credit\ benefit\ perk|annual\ candlepins\ credit\ benefits\ perk|generous\ candlepins\ credit\ benefits\ plan|generous\ candlepins\ credit\ benefits\ package|generous\ candlepins\ credit\ benefit\ scheme|generous\ candlepins\ credit\ benefits\ scheme|generous\ candlepins\ credit\ benefit\ perk|generous\ candlepins\ credit\ benefits\ perk|paid\ candlepins\ credit\ benefit\ program|paid\ candlepins\ credit\ benefits\ program|paid\ candlepins\ credit\ benefit\ plan|paid\ candlepins\ credit\ benefits\ plan|paid\ candlepins\ credit\ benefit\ package|paid\ candlepins\ credit\ benefits\ package|paid\ candlepins\ credit\ benefit\ scheme|paid\ candlepins\ credit\ benefits\ scheme|paid\ candlepins\ credit\ benefit\ perk|paid\ candlepins\ credit\ benefits\ perk|includes\ candlepins\ credit\ benefit\ program|includes\ candlepins\ credit\ benefits\ program|includes\ candlepins\ credit\ benefit\ plan|includes\ candlepins\ credit\ benefits\ plan|includes\ candlepins\ credit\ benefit\ package|includes\ candlepins\ credit\ benefits\ package|includes\ candlepins\ credit\ benefit\ scheme|includes\ candlepins\ credit\ benefits\ scheme|includes\ candlepins\ credit\ benefit\ perk|includes\ candlepins\ credit\ benefits\ perk|with\ candlepins\ credit\ benefit\ program|with\ candlepins\ credit\ benefits\ program|with\ candlepins\ credit\ benefit\ plan|with\ candlepins\ credit\ benefits\ plan|with\ candlepins\ credit\ benefit\ package|with\ candlepins\ credit\ benefits\ package|with\ candlepins\ credit\ benefit\ scheme|with\ candlepins\ credit\ benefits\ scheme|with\ candlepins\ credit\ benefit\ perk|with\ candlepins\ credit\ benefits\ perk|candlepins\ credit\ benefit\ for\ fiances|candlepins\ credit\ benefits\ for\ fiances|candlepins\ credit\ benefit\ for\ fiancees|candlepins\ credit\ benefits\ for\ fiancees|candlepins\ credit\ benefit\ for\ roommates|candlepins\ credit\ benefits\ for\ roommates|candlepins\ credit\ benefit\ for\ housemates|candlepins\ credit\ benefits\ for\ housemates|candlepins\ credit\ benefit\ for\ neighbors|candlepins\ credit\ benefits\ for\ neighbors|candlepins\ credit\ benefit\ for\ neighbours|candlepins\ credit\ benefits\ for\ neighbours|candlepins\ credit\ benefit\ for\ guests|candlepins\ credit\ benefits\ for\ guests|candlepins\ credit\ benefit\ for\ visitors|candlepins\ credit\ benefits\ for\ visitors|candlepins\ credit\ benefit\ lounge|candlepins\ credit\ benefits\ lounge|candlepins\ credit\ benefit\ room|candlepins\ credit\ benefits\ room|candlepins\ credit\ benefit\ space|candlepins\ credit\ benefits\ space|candlepins\ credit\ benefit\ area|candlepins\ credit\ benefits\ area|candlepins\ credit\ benefit\ zone|candlepins\ credit\ benefits\ zone|candlepins\ credit\ benefit\ corner|candlepins\ credit\ benefits\ corner|candlepins\ credit\ benefit\ hub|candlepins\ credit\ benefits\ hub|candlepins\ credit\ benefit\ club|candlepins\ credit\ benefits\ club|candlepins\ credit\ benefit\ \$4000|candlepins\ credit\ benefits\ \$4000|candlepins\ credit\ benefit\ worth\ \$4000|candlepins\ credit\ benefits\ worth\ \$4000|candlepins\ credit\ benefit\ up\ to\ \$4000|candlepins\ credit\ benefits\ up\ to\ \$4000|candlepins\ credit\ benefit\ \$725|candlepins\ credit\ benefits\ \$725|candlepins\ credit\ benefit\ \$775|candlepins\ credit\ benefits\ \$775|candlepins\ credit\ benefit\ every\ fortnight|candlepins\ credit\ benefits\ every\ fortnight|candlepins\ credit\ benefit\ fortnightly|candlepins\ credit\ benefits\ fortnightly|candlepins\ credit\ benefit\ biweekly|candlepins\ credit\ benefits\ biweekly|candlepins\ credit\ benefit\ every\ two\ weeks|candlepins\ credit\ benefits\ every\ two\ weeks|candlepins\ credit\ benefit\ every\ two\ months|candlepins\ credit\ benefits\ every\ two\ months|candlepins\ credit\ benefit\~|candlepins\ credit\ benefits\~|candlepins\ credit\ benefit\*|candlepins\ credit\ benefits\*|candlepins\ credit\ benefit\ for\ landlords|candlepins\ credit\ benefits\ for\ landlords|candlepins\ credit\ benefit\ for\ landladies|candlepins\ credit\ benefits\ for\ landladies|candlepins\ credit\ benefit\ for\ tenants|candlepins\ credit\ benefits\ for\ tenants|candlepins\ credit\ benefit\ for\ renters|candlepins\ credit\ benefits\ for\ renters|candlepins\ credit\ benefit\ for\ homeowners|candlepins\ credit\ benefits\ for\ homeowners|candlepins\ credit\ benefit\ for\ residents|candlepins\ credit\ benefits\ for\ residents|candlepins\ credit\ benefit\ for\ occupants|candlepins\ credit\ benefits\ for\ occupants|candlepins\ credit\ benefit\ for\ dwellers|candlepins\ credit\ benefits\ for\ dwellers|candlepins\ credit\ benefit\ for\ lodgers|candlepins\ credit\ benefits\ for\ lodgers|candlepins\ credit\ benefit\ for\ boarders|candlepins\ credit\ benefits\ for\ boarders|candlepins\ credit\ benefit\ arena|candlepins\ credit\ benefits\ arena|candlepins\ credit\ benefit\ stadium|candlepins\ credit\ benefits\ stadium|candlepins\ credit\ benefit\ venue|candlepins\ credit\ benefits\ venue|candlepins\ credit\ benefit\ campus|candlepins\ credit\ benefits\ campus|candlepins\ credit\ benefit\ facility|candlepins\ credit\ benefits\ facility|candlepins\ credit\ benefit\ complex|candlepins\ credit\ benefits\ complex|candlepins\ credit\ benefit\ pavilion|candlepins\ credit\ benefits\ pavilion|candlepins\ credit\ benefit\ terrace|candlepins\ credit\ benefits\ terrace|candlepins\ credit\ benefit\ balcony|candlepins\ credit\ benefits\ balcony|candlepins\ credit\ benefit\ deck|candlepins\ credit\ benefits\ deck|candlepins\ credit\ benefit\ patio|candlepins\ credit\ benefits\ patio|candlepins\ credit\ benefit\ \$4500|candlepins\ credit\ benefits\ \$4500|candlepins\ credit\ benefit\ worth\ \$4500|candlepins\ credit\ benefits\ worth\ \$4500|candlepins\ credit\ benefit\ up\ to\ \$4500|candlepins\ credit\ benefits\ up\ to\ \$4500|candlepins\ credit\ benefit\ \$825|candlepins\ credit\ benefits\ \$825|candlepins\ credit\ benefit\ \$875|candlepins\ credit\ benefits\ \$875|candlepins\ credit\ benefit\ each\ quarter|candlepins\ credit\ benefits\ each\ quarter|candlepins\ credit\ benefit\ per\ quarter|candlepins\ credit\ benefits\ per\ quarter|candlepins\ credit\ benefit\ every\ semester|candlepins\ credit\ benefits\ every\ semester|candlepins\ credit\ benefit\ each\ semester|candlepins\ credit\ benefits\ each\ semester|candlepins\ credit\ benefit\ per\ semester|candlepins\ credit\ benefits\ per\ semester|candlepins\ credit\ benefit\ every\ trimester|candlepins\ credit\ benefits\ every\ trimester|candlepins\ credit\ benefit\^|candlepins\ credit\ benefits\^|candlepins\ credit\ benefit\#|candlepins\ credit\ benefits\#|candlepins\ credit\ benefit@|candlepins\ credit\ benefits@|•candlepins\ credit\ benefit|•candlepins\ credit\ benefits|\*\ candlepins\ credit\ benefit|\*\ candlepins\ credit\ benefits|>\ candlepins\ credit\ benefit|>\ candlepins\ credit\ benefits|—\ candlepins\ credit\ benefit|—\ candlepins\ credit\ benefits|–\ candlepins\ credit\ benefit|–\ candlepins\ credit\ benefits|enjoy\ candlepins\ credit\ benefit|enjoy\ candlepins\ credit\ benefits|enjoy\ candlepins\ credit\ benefit\ program|enjoy\ candlepins\ credit\ benefits\ program|get\ candlepins\ credit\ benefit|get\ candlepins\ credit\ benefits|get\ candlepins\ credit\ benefit\ program|get\ candlepins\ credit\ benefits\ program|receive\ candlepins\ credit\ benefit|receive\ candlepins\ credit\ benefits|receive\ candlepins\ credit\ benefit\ program|receive\ candlepins\ credit\ benefits\ program|offering\ candlepins\ credit\ benefit|offering\ candlepins\ credit\ benefits|offering\ candlepins\ credit\ benefit\ program|offering\ candlepins\ credit\ benefits\ program|providing\ candlepins\ credit\ benefit|providing\ candlepins\ credit\ benefits|providing\ candlepins\ credit\ benefit\ program|providing\ candlepins\ credit\ benefits\ program|featuring\ candlepins\ credit\ benefit|featuring\ candlepins\ credit\ benefits|featuring\ candlepins\ credit\ benefit\ program|featuring\ candlepins\ credit\ benefits\ program|candlepins\ credit\ benefit\ \&\ rewards|candlepins\ credit\ benefits\ \&\ rewards|candlepins\ credit\ benefit\ \+\ rewards|candlepins\ credit\ benefits\ \+\ rewards|candlepins\ credit\ benefit\ \&\ savings|candlepins\ credit\ benefits\ \&\ savings|candlepins\ credit\ benefit\ \+\ savings|candlepins\ credit\ benefits\ \+\ savings|candlepins\ credit\ benefit\ \&\ discounts|candlepins\ credit\ benefits\ \&\ discounts|candlepins\ credit\ benefit\ \+\ discounts|candlepins\ credit\ benefits\ \+\ discounts|‹candlepins\ credit\ benefit›|‹candlepins\ credit\ benefits›|„candlepins\ credit\ benefit“|„candlepins\ credit\ benefits“|〈candlepins\ credit\ benefit〉|〈candlepins\ credit\ benefits〉|​candlepins\ credit\ benefit|​candlepins\ credit\ benefits|candlepins\ credit\ benefit​|candlepins\ credit\ benefits​|⁠candlepins\ credit\ benefit|⁠candlepins\ credit\ benefits|candlepins\ credit\ benefit⁠|candlepins\ credit\ benefits⁠|﻿candlepins\ credit\ benefit|﻿candlepins\ credit\ benefits|candlepins\ credit\ benefit﻿|candlepins\ credit\ benefits﻿|great\ candlepins\ credit\ benefit|great\ candlepins\ credit\ benefits|great\ candlepins\ credit\ benefit\ program|discounted\ candlepins\ credit\ benefit|discounted\ candlepins\ credit\ benefits|discounted\ candlepins\ credit\ benefit\ program|employer\-paid\ candlepins\ credit\ benefit|employer\-paid\ candlepins\ credit\ benefits|employer\-paid\ candlepins\ credit\ benefit\ program|company\-paid\ candlepins\ credit\ benefit|company\-paid\ candlepins\ credit\ benefits|company\-paid\ candlepins\ credit\ benefit\ program|exclusive\ candlepins\ credit\ benefit|exclusive\ candlepins\ credit\ benefits|exclusive\ candlepins\ credit\ benefit\ program|premium\ candlepins\ credit\ benefit|premium\ candlepins\ credit\ benefits|premium\ candlepins\ credit\ benefit\ program|candlepins\ credit\ benefit\ after\ probation|candlepins\ credit\ benefits\ after\ probation|candlepins\ credit\ benefit\ for\ part\-time\ employees|candlepins\ credit\ benefits\ for\ part\-time\ employees|candlepins\ credit\ benefit\ for\ full\-time\ employees|candlepins\ credit\ benefits\ for\ full\-time\ employees|candlepins\ credit\ benefit\?\?|candlepins\ credit\ benefits\?\?|candlepins\ credit\ benefits!\?|candlepins\ credit\ benefit\ for\ customers|candlepins\ credit\ benefits\ for\ customers|candlepins\ credit\ benefit\ for\ clients|candlepins\ credit\ benefits\ for\ clients|candlepins\ credit\ benefits\ for\ members|candlepins\ credit\ benefit\ for\ subscribers|candlepins\ credit\ benefits\ for\ subscribers|candlepins\ credit\ benefit\ for\ patrons|candlepins\ credit\ benefits\ for\ patrons|candlepins\ credit\ benefit\ for\ shoppers|candlepins\ credit\ benefits\ for\ shoppers|candlepins\ credit\ benefit\ for\ buyers|candlepins\ credit\ benefits\ for\ buyers|candlepins\ credit\ benefit\ for\ users|candlepins\ credit\ benefits\ for\ users|candlepins\ credit\ benefit\ studio|candlepins\ credit\ benefits\ studio|candlepins\ credit\ benefit\ gymnasium|candlepins\ credit\ benefits\ gymnasium|candlepins\ credit\ benefit\ courtyard|candlepins\ credit\ benefits\ courtyard|candlepins\ credit\ benefit\ garden|candlepins\ credit\ benefits\ garden|candlepins\ credit\ benefit\ rooftop|candlepins\ credit\ benefits\ rooftop|candlepins\ credit\ benefit\ clubhouse|candlepins\ credit\ benefits\ clubhouse|candlepins\ credit\ benefit\ lodge|candlepins\ credit\ benefits\ lodge|candlepins\ credit\ benefit\ resort|candlepins\ credit\ benefits\ resort|candlepins\ credit\ benefit\ \$5000|candlepins\ credit\ benefits\ \$5000|candlepins\ credit\ benefit\ worth\ \$5000|candlepins\ credit\ benefits\ worth\ \$5000|candlepins\ credit\ benefit\ up\ to\ \$5000|candlepins\ credit\ benefits\ up\ to\ \$5000|candlepins\ credit\ benefit\ \$925|candlepins\ credit\ benefits\ \$925|candlepins\ credit\ benefit\ \$975|candlepins\ credit\ benefits\ \$975|candlepins\ credit\ benefit\ per\ annum|candlepins\ credit\ benefits\ per\ annum|candlepins\ credit\ benefit\ each\ trimester|candlepins\ credit\ benefits\ each\ trimester|candlepins\ credit\ benefit\ per\ trimester|candlepins\ credit\ benefits\ per\ trimester|candlepins\ credit\ benefit\ every\ academic\ year|candlepins\ credit\ benefits\ every\ academic\ year|candlepins\ credit\ benefit\ each\ academic\ year|candlepins\ credit\ benefits\ each\ academic\ year|claim\ candlepins\ credit\ benefit|claim\ candlepins\ credit\ benefits|redeem\ candlepins\ credit\ benefit|redeem\ candlepins\ credit\ benefits|unlock\ candlepins\ credit\ benefit|unlock\ candlepins\ credit\ benefits|access\ candlepins\ credit\ benefit|access\ candlepins\ credit\ benefits|explore\ candlepins\ credit\ benefit|explore\ candlepins\ credit\ benefits|discover\ candlepins\ credit\ benefit|discover\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ \&\ bonuses|candlepins\ credit\ benefits\ \&\ bonuses|candlepins\ credit\ benefit\ \+\ bonuses|candlepins\ credit\ benefits\ \+\ bonuses|candlepins\ credit\ benefit\ \&\ offers|candlepins\ credit\ benefits\ \&\ offers|candlepins\ credit\ benefit\ \+\ offers|candlepins\ credit\ benefits\ \+\ offers|candlepins\ credit\ benefit\ \&\ deals|candlepins\ credit\ benefits\ \&\ deals|candlepins\ credit\ benefit\ \+\ deals|candlepins\ credit\ benefits\ \+\ deals|《candlepins\ credit\ benefit》|《candlepins\ credit\ benefits》|「candlepins\ credit\ benefit」|「candlepins\ credit\ benefits」|【candlepins\ credit\ benefit】|【candlepins\ credit\ benefits】|candlepins\ credit\ benefit%|candlepins\ credit\ benefits%|amazing\ candlepins\ credit\ benefit|amazing\ candlepins\ credit\ benefits|amazing\ candlepins\ credit\ benefit\ program|wonderful\ candlepins\ credit\ benefit|wonderful\ candlepins\ credit\ benefits|wonderful\ candlepins\ credit\ benefit\ program|outstanding\ candlepins\ credit\ benefit|outstanding\ candlepins\ credit\ benefits|outstanding\ candlepins\ credit\ benefit\ program|exceptional\ candlepins\ credit\ benefit|exceptional\ candlepins\ credit\ benefits|exceptional\ candlepins\ credit\ benefit\ program|special\ candlepins\ credit\ benefit|special\ candlepins\ credit\ benefits|special\ candlepins\ credit\ benefit\ program|unique\ candlepins\ credit\ benefit|unique\ candlepins\ credit\ benefits|unique\ candlepins\ credit\ benefit\ program|\$200\ candlepins\ credit\ benefit|\$200\ candlepins\ credit\ benefits|\$500\ candlepins\ credit\ benefit|\$500\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ up\ to\ \$500|candlepins\ credit\ benefits\ up\ to\ \$500|candlepins\ credit\ benefit\ on\ fridays|candlepins\ credit\ benefits\ on\ fridays|candlepins\ credit\ benefit\ on\ weekends|candlepins\ credit\ benefits\ on\ weekends|candlepins\ credit\ benefit\ every\ friday|candlepins\ credit\ benefit\ each\ friday|candlepins\ credit\ benefit\ for\ athletes|candlepins\ credit\ benefits\ for\ athletes|candlepins\ credit\ benefit\ for\ players|candlepins\ credit\ benefits\ for\ players|candlepins\ credit\ benefit\ for\ coaches|candlepins\ credit\ benefits\ for\ coaches|candlepins\ credit\ benefit\ for\ referees|candlepins\ credit\ benefits\ for\ referees|candlepins\ credit\ benefit\ for\ spectators|candlepins\ credit\ benefits\ for\ spectators|candlepins\ credit\ benefit\ for\ fans|candlepins\ credit\ benefits\ for\ fans|candlepins\ credit\ benefit\ for\ supporters|candlepins\ credit\ benefits\ for\ supporters|candlepins\ credit\ benefit\ field|candlepins\ credit\ benefits\ field|candlepins\ credit\ benefit\ court|candlepins\ credit\ benefits\ court|candlepins\ credit\ benefit\ pitch|candlepins\ credit\ benefits\ pitch|candlepins\ credit\ benefit\ rink|candlepins\ credit\ benefits\ rink|candlepins\ credit\ benefit\ pool|candlepins\ credit\ benefits\ pool|candlepins\ credit\ benefit\ track|candlepins\ credit\ benefits\ track|candlepins\ credit\ benefit\ trail|candlepins\ credit\ benefits\ trail|candlepins\ credit\ benefit\ beach|candlepins\ credit\ benefits\ beach|candlepins\ credit\ benefit\ \$5500|candlepins\ credit\ benefits\ \$5500|candlepins\ credit\ benefit\ worth\ \$5500|candlepins\ credit\ benefits\ worth\ \$5500|candlepins\ credit\ benefit\ up\ to\ \$5500|candlepins\ credit\ benefits\ up\ to\ \$5500|candlepins\ credit\ benefit\ \$1025|candlepins\ credit\ benefits\ \$1025|candlepins\ credit\ benefit\ \$1075|candlepins\ credit\ benefits\ \$1075|candlepins\ credit\ benefit\ each\ season|candlepins\ credit\ benefits\ each\ season|candlepins\ credit\ benefit\ per\ season|candlepins\ credit\ benefits\ per\ season|candlepins\ credit\ benefit\ every\ term|candlepins\ credit\ benefits\ every\ term|candlepins\ credit\ benefit\ each\ term|candlepins\ credit\ benefits\ each\ term|candlepins\ credit\ benefit\ per\ term|candlepins\ credit\ benefits\ per\ term|join\ candlepins\ credit\ benefit|join\ candlepins\ credit\ benefits|try\ candlepins\ credit\ benefit|try\ candlepins\ credit\ benefits|book\ candlepins\ credit\ benefit|book\ candlepins\ credit\ benefits|reserve\ candlepins\ credit\ benefit|reserve\ candlepins\ credit\ benefits|schedule\ candlepins\ credit\ benefit|schedule\ candlepins\ credit\ benefits|attend\ candlepins\ credit\ benefit|attend\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ \&\ prizes|candlepins\ credit\ benefits\ \&\ prizes|candlepins\ credit\ benefit\ \+\ prizes|candlepins\ credit\ benefits\ \+\ prizes|candlepins\ credit\ benefit\ \&\ gifts|candlepins\ credit\ benefits\ \&\ gifts|candlepins\ credit\ benefit\ \+\ gifts|candlepins\ credit\ benefits\ \+\ gifts|candlepins\ credit\ benefit\ \&\ treats|candlepins\ credit\ benefits\ \&\ treats|candlepins\ credit\ benefit\ \+\ treats|candlepins\ credit\ benefits\ \+\ treats|〔candlepins\ credit\ benefit〕|〔candlepins\ credit\ benefits〕|『candlepins\ credit\ benefit』|『candlepins\ credit\ benefits』|candlepins\ credit\ benefit_|candlepins\ credit\ benefits_|candlepins\ credit\ benefit>|candlepins\ credit\ benefits>|our\ weekly\ candlepins\ credit\ benefit|our\ weekly\ candlepins\ credit\ benefits|our\ monthly\ candlepins\ credit\ benefit|our\ monthly\ candlepins\ credit\ benefits|candlepins\ credit\ benefits\ of\ \$75|weekly\ candlepins\ credit\ benefits\ package|candlepins\ credit\ benefit\ for\ casual\ staff|candlepins\ credit\ benefits\ for\ casual\ staff|candlepins\ credit\ benefit\ for\ agency\ staff|candlepins\ credit\ benefits\ for\ agency\ staff|candlepins\ credit\ benefit\ for\ associates|candlepins\ credit\ benefits\ for\ associates|candlepins\ credit\ benefit\ for\ consultants|candlepins\ credit\ benefits\ for\ consultants|candlepins\ credit\ benefit\ for\ bar\ staff|candlepins\ credit\ benefits\ for\ bar\ staff|candlepins\ credit\ benefit\ for\ leadership|candlepins\ credit\ benefits\ for\ leadership|candlepins\ credit\ benefit\ for\ supervisors|candlepins\ credit\ benefits\ for\ supervisors|candlepins\ credit\ benefit\ of\ 200\ dollars|candlepins\ credit\ benefits\ of\ 200\ dollars|candlepins\ credit\ benefit\ for\ employees\ only|candlepins\ credit\ benefits\ for\ employees\ only|candlepins\ credit\ benefit\ up\ to\ \$50|candlepins\ credit\ benefits\ up\ to\ \$50|candlepins\ credit\ benefit\ \$50|candlepins\ credit\ benefits\ \$50|candlepins\ credit\ benefit\ \-\ free|candlepins\ credit\ benefits\ \-\ free|candlepins\ credit\ benefit\ starting\ now|candlepins\ credit\ benefits\ starting\ now|unlimited\ candlepins\ credit\ benefit|unlimited\ candlepins\ credit\ benefits|unlimited\ candlepins\ credit\ benefit\ program|full\ candlepins\ credit\ benefit|full\ candlepins\ credit\ benefits|full\ candlepins\ credit\ benefit\ program|comprehensive\ candlepins\ credit\ benefit|comprehensive\ candlepins\ credit\ benefits|comprehensive\ candlepins\ credit\ benefit\ program|onsite\ candlepins\ credit\ benefit|onsite\ candlepins\ credit\ benefits|onsite\ candlepins\ credit\ benefit\ program|on\-site\ candlepins\ credit\ benefit|on\-site\ candlepins\ credit\ benefits|on\-site\ candlepins\ credit\ benefit\ program|candlepins\ credit\ benefit\ programme|candlepins\ credit\ benefits\ programme|candlepins\ credit\ benefit\ programmes|candlepins\ credit\ benefit\ \(annual\)|candlepins\ credit\ benefits\ \(annual\)|candlepins\ credit\ benefit\ covered|candlepins\ credit\ benefits\ covered|candlepins\ credit\ benefit\ upon\ joining|candlepins\ credit\ benefits\ upon\ joining|candlepins\ credit\ benefit\ on\ joining|candlepins\ credit\ benefit\ when\ you\ join|candlepins\ credit\ benefit\ program:|candlepins\ credit\ benefit\ program\?|candlepins\ credit\ benefits\ program:|\*\*candlepins\ credit\ benefit\ program\*\*|\*candlepins\ credit\ benefit\ program\*|candlepins\ credit\ benefit\ deals|candlepins\ credit\ benefit\ offers|candlepins\ credit\ benefits\ deals|candlepins\ credit\ benefits\ offers|candlepins\ credit\ benefit\ included\?|candlepins\ credit\ benefits\ included\?|candlepins\ credit\ benefit\ guaranteed|candlepins\ credit\ benefits\ guaranteed|candlepins\ credit\ benefit\ on\ us|candlepins\ credit\ benefits\ on\ us|candlepins\ credit\ benefit\ too|candlepins\ credit\ benefits\ too|candlepins\ credit\ benefit\ in\ pay|candlepins\ credit\ benefits\ in\ pay|candlepins\ credit\ benefit\ \(level\ 2\)|candlepins\ credit\ benefits\ \(level\ 2\)|candlepins\ credit\ benefit\ level\ 2|candlepins\ credit\ benefits\ level\ 2|candlepins\ credit\ benefit\ \(level\ 3\)|candlepins\ credit\ benefit\ level\ 3|candlepins\ credit\ benefit\ \(optional\)|candlepins\ credit\ benefits\ \(optional\)|candlepins\ credit\ benefit\ \(voluntary\)|candlepins\ credit\ benefits\ \(voluntary\)|candlepins\ credit\ benefit\ \(elective\)|candlepins\ credit\ benefits\ \(elective\)|candlepins\ credit\ benefit\ \(extra\)|candlepins\ credit\ benefits\ \(extra\)|candlepins\ credit\ benefit\ \(bonus\)|candlepins\ credit\ benefits\ \(bonus\)|candlepins\ credit\ benefit\ \(additional\)|candlepins\ credit\ benefits\ \(additional\)|candlepins\ credit\ benefit\ \(available\)|candlepins\ credit\ benefits\ \(available\)|candlepins\ credit\ benefit\ \(offered\)|candlepins\ credit\ benefits\ \(offered\)|candlepins\ credit\ benefit\ \(provided\)|candlepins\ credit\ benefits\ \(provided\)|candlepins\ credit\ benefit\ \(complimentary\)|candlepins\ credit\ benefits\ \(complimentary\)|candlepins\ credit\ benefit\ \(free\ of\ charge\)|candlepins\ credit\ benefits\ \(free\ of\ charge\)|candlepins\ credit\ benefit\ \(at\ no\ cost\)|candlepins\ credit\ benefits\ \(at\ no\ cost\)|candlepins\ credit\ benefit\ \(where\ applicable\)|candlepins\ credit\ benefits\ \(where\ applicable\)|candlepins\ credit\ benefit\ \(subject\ to\ availability\)|candlepins\ credit\ benefits\ \(subject\ to\ availability\)|candlepins\ credit\ benefit\ \(terms\ apply\)|candlepins\ credit\ benefits\ \(terms\ apply\)|candlepins\ credit\ benefit\ optional|candlepins\ credit\ benefits\ optional|optional\ candlepins\ credit\ benefit|optional\ candlepins\ credit\ benefits|candlepins\ credit\ optional\ benefit|candlepins\ credit\ optional\ benefits|candlepins\ credit\ benefit\ as\ an\ extra|candlepins\ credit\ benefits\ as\ an\ extra|candlepins\ credit\ benefit\ as\ a\ bonus|candlepins\ credit\ benefits\ as\ a\ bonus|candlepins\ credit\ benefit\ where\ applicable|candlepins\ credit\ benefits\ where\ applicable|candlepins\ credit\ benefit\ subject\ to\ availability|candlepins\ credit\ benefits\ subject\ to\ availability|candlepins\ credit\ benefit\ terms\ apply|candlepins\ credit\ benefits\ terms\ apply|candlepins\ credit\ benefit\ at\ no\ extra\ cost|candlepins\ credit\ benefits\ at\ no\ extra\ cost|candlepins\ credit\ benefit\ free\ of\ charge|candlepins\ credit\ benefits\ free\ of\ charge|candlepins\ credit\ benefit\ at\ no\ charge|candlepins\ credit\ benefits\ at\ no\ charge|candlepins\ credit\ benefit\ as\ part\ of\ compensation|candlepins\ credit\ benefits\ as\ part\ of\ compensation|candlepins\ credit\ benefit\ available\ now|candlepins\ credit\ benefits\ available\ now|candlepins\ credit\ benefit\ to\ employees|candlepins\ credit\ benefits\ to\ employees|candlepins\ credit\ benefit\ offering|candlepins\ credit\ benefits\ offering|candlepins\ credit\ benefit\ as\ well|candlepins\ credit\ benefits\ as\ well|candlepins\ credit\ benefit\ daily|candlepins\ credit\ benefits\ daily|candlepins\ credit\ benefit\ at\ work|candlepins\ credit\ benefits\ at\ work|candlepins\ credit\ benefit\ on\ site|candlepins\ credit\ benefits\ on\ site|candlepins\ credit\ benefit\ program\ at\ work|candlepins\ credit\ benefit\ program\ on\ site|candlepins\ credit\ benefit—included|candlepins\ credit\ benefits—included|candlepins\ credit\ benefit\ \&\ program|candlepins\ credit\ benefits\ \&\ program|candlepins\ credit\ benefit\ \(no\ cost\)|candlepins\ credit\ benefits\ \(no\ cost\)|candlepins\ credit\ benefit\ for\ the\ season|candlepins\ credit\ benefits\ for\ the\ season|candlepins\ credit\ benefit\ annual|candlepins\ credit\ benefits\ annual|eligible\ for\ candlepins\ credit\ benefit|eligible\ for\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ eligible|candlepins\ credit\ benefits\ eligible|free\ candlepins\ credit\ benefit\ \(optional\)|free\ candlepins\ credit\ benefits\ \(optional\)|candlepins\ credit\ benefit\ \(perk\)|candlepins\ credit\ benefits\ \(perk\)|candlepins\ credit\ benefit\ \(yearly\)|candlepins\ credit\ benefits\ \(yearly\)|candlepins\ credit\ benefit\ \(seasonal\)|candlepins\ credit\ benefits\ \(seasonal\)|candlepins\ credit\ benefit\ \(unlimited\)|candlepins\ credit\ benefits\ \(unlimited\)|candlepins\ credit\ benefit\ \(for\ all\)|candlepins\ credit\ benefits\ \(for\ all\)|candlepins\ credit\ benefit\ \(season\)|candlepins\ credit\ benefits\ \(season\)|candlepins\ credit\ benefit\ for\ cousin|candlepins\ credit\ benefits\ for\ cousin|candlepins\ credit\ benefit\ for\ son|candlepins\ credit\ benefits\ for\ son|candlepins\ credit\ benefit\ for\ daughter|candlepins\ credit\ benefits\ for\ daughter|candlepins\ credit\ benefit\ for\ brother|candlepins\ credit\ benefits\ for\ brother|candlepins\ credit\ benefit\ for\ sister|candlepins\ credit\ benefits\ for\ sister|candlepins\ credit\ benefit\ for\ husband|candlepins\ credit\ benefits\ for\ husband|candlepins\ credit\ benefit\ for\ wife|candlepins\ credit\ benefits\ for\ wife|candlepins\ credit\ benefit\ for\ niece|candlepins\ credit\ benefits\ for\ niece|candlepins\ credit\ benefit\ for\ nephew|candlepins\ credit\ benefits\ for\ nephew|candlepins\ credit\ benefit\ for\ uncle|candlepins\ credit\ benefits\ for\ uncle|candlepins\ credit\ benefit\ for\ aunt|candlepins\ credit\ benefits\ for\ aunt|candlepins\ credit\ benefit\ for\ grandchild|candlepins\ credit\ benefits\ for\ grandchild|candlepins\ credit\ benefit\ for\ sibling|candlepins\ credit\ benefits\ for\ sibling|candlepins\ credit\ benefit\ for\ parent|candlepins\ credit\ benefits\ for\ parent|candlepins\ credit\ benefit\ for\ mother|candlepins\ credit\ benefits\ for\ mother|candlepins\ credit\ benefit\ for\ father|candlepins\ credit\ benefits\ for\ father|candlepins\ credit\ benefit\ for\ child|candlepins\ credit\ benefits\ for\ child|candlepins\ credit\ benefit\ for\ spouse|candlepins\ credit\ benefits\ for\ spouse|candlepins\ credit\ benefit\ for\ partner|candlepins\ credit\ benefits\ for\ partner|candlepins\ credit\ benefit\ for\ dependent|candlepins\ credit\ benefits\ for\ dependent|candlepins\ credit\ benefit\ for\ retiree|candlepins\ credit\ benefits\ for\ retiree|candlepins\ credit\ benefit\ for\ veteran|candlepins\ credit\ benefits\ for\ veteran|candlepins\ credit\ benefit\ for\ senior|candlepins\ credit\ benefits\ for\ senior|candlepins\ credit\ benefit\ for\ grandparent|candlepins\ credit\ benefits\ for\ grandparent|candlepins\ credit\ benefit\ for\ toddler|candlepins\ credit\ benefits\ for\ toddler|candlepins\ credit\ benefit\ for\ infant|candlepins\ credit\ benefits\ for\ infant|candlepins\ credit\ benefit\ for\ baby|candlepins\ credit\ benefits\ for\ baby|candlepins\ credit\ benefit\ for\ teen|candlepins\ credit\ benefits\ for\ teen|candlepins\ credit\ benefit\ for\ teenager|candlepins\ credit\ benefits\ for\ teenager|candlepins\ credit\ benefit\ for\ adult|candlepins\ credit\ benefits\ for\ adult|candlepins\ credit\ benefit\ for\ woman|candlepins\ credit\ benefits\ for\ woman|candlepins\ credit\ benefit\ for\ man|candlepins\ credit\ benefits\ for\ man|candlepins\ credit\ benefit\ for\ girl|candlepins\ credit\ benefits\ for\ girl|candlepins\ credit\ benefit\ for\ boy|candlepins\ credit\ benefits\ for\ boy|candlepins\ credit\ benefit\ for\ your\ family|candlepins\ credit\ benefits\ for\ your\ family|candlepins\ credit\ benefit\ for\ family|candlepins\ credit\ benefits\ for\ family|candlepins\ credit\ benefit\ for\ your\ friends|candlepins\ credit\ benefits\ for\ your\ friends|candlepins\ credit\ benefit\ program\ included|candlepins\ credit\ benefits\ program\ included|candlepins\ credit\ benefit\ package\ included|candlepins\ credit\ benefits\ package\ included|candlepins\ credit\ benefit\ plan\ included|candlepins\ credit\ benefits\ plan\ included|candlepins\ credit\ benefit\ for\ coworkers|candlepins\ credit\ benefits\ for\ coworkers|candlepins\ credit\ benefit\ for\ co\-workers|candlepins\ credit\ benefits\ for\ co\-workers|candlepins\ credit\ benefit\ for\ coworker|candlepins\ credit\ benefits\ for\ coworker|candlepins\ credit\ benefit\ tomorrow|candlepins\ credit\ benefits\ tomorrow|candlepins\ credit\ benefit\ forever|candlepins\ credit\ benefits\ forever|candlepins\ credit\ benefit\ plus|candlepins\ credit\ benefits\ plus|candlepins\ credit\ benefit\ tonight|candlepins\ credit\ benefits\ tonight|candlepins\ credit\ benefit\ always|candlepins\ credit\ benefits\ always|candlepins\ credit\ benefit\ gym|candlepins\ credit\ benefits\ gym|candlepins\ credit\ benefit\ \(gym\)|candlepins\ credit\ benefits\ \(gym\)|candlepins\ credit\ benefit\ for\ friend|candlepins\ credit\ benefits\ for\ friend|candlepins\ credit\ benefit\ for\ friends|candlepins\ credit\ benefits\ for\ friends|candlepins\ credit\ benefit\ for\ grandma|candlepins\ credit\ benefits\ for\ grandma|candlepins\ credit\ benefit\ for\ grandpa|candlepins\ credit\ benefits\ for\ grandpa|candlepins\ credit\ benefit\ for\ roommate|candlepins\ credit\ benefits\ for\ roommate|candlepins\ credit\ benefit\ for\ boyfriend|candlepins\ credit\ benefits\ for\ boyfriend|candlepins\ credit\ benefit\ for\ girlfriend|candlepins\ credit\ benefits\ for\ girlfriend|candlepins\ credit\ benefit\ of\ \$650|candlepins\ credit\ benefits\ of\ \$650|candlepins\ credit\ benefit\ worth\ \$650|candlepins\ credit\ benefits\ worth\ \$650|candlepins\ credit\ benefit\ up\ to\ \$650|candlepins\ credit\ benefits\ up\ to\ \$650|candlepins\ credit\ benefit\ \$650|candlepins\ credit\ benefits\ \$650|candlepins\ credit\ benefit\ of\ \$750|candlepins\ credit\ benefits\ of\ \$750|candlepins\ credit\ benefit\ worth\ \$750|candlepins\ credit\ benefits\ worth\ \$750|candlepins\ credit\ benefit\ up\ to\ \$750|candlepins\ credit\ benefits\ up\ to\ \$750|candlepins\ credit\ benefit\ \$750|candlepins\ credit\ benefits\ \$750|candlepins\ credit\ benefit\ of\ \$850|candlepins\ credit\ benefits\ of\ \$850|candlepins\ credit\ benefit\ worth\ \$850|candlepins\ credit\ benefits\ worth\ \$850|candlepins\ credit\ benefit\ up\ to\ \$850|candlepins\ credit\ benefits\ up\ to\ \$850|candlepins\ credit\ benefit\ \$850|candlepins\ credit\ benefits\ \$850|candlepins\ credit\ benefit\ \(pool\)|candlepins\ credit\ benefits\ \(pool\)|candlepins\ credit\ benefit\ \(court\)|candlepins\ credit\ benefits\ \(court\)|candlepins\ credit\ benefit\ \(field\)|candlepins\ credit\ benefits\ \(field\)|candlepins\ credit\ benefit\ \(track\)|candlepins\ credit\ benefits\ \(track\)|candlepins\ credit\ benefit\ \(rink\)|candlepins\ credit\ benefits\ \(rink\)|candlepins\ credit\ benefit\ \(studio\)|candlepins\ credit\ benefits\ \(studio\)|candlepins\ credit\ benefit"|candlepins\ credit\ benefits"|candlepins\ credit\ benefit'|candlepins\ credit\ benefits'|candlepins\ credit\ benefit\]|candlepins\ credit\ benefits\]|candlepins\ credit\ benefit\}|candlepins\ credit\ benefits\}|candlepins\ credit\ benefit”|candlepins\ credit\ benefits”|candlepins\ credit\ benefit’|candlepins\ credit\ benefits’|candlepins\ credit\ benefit»|candlepins\ credit\ benefits»|employer\ candlepins\ credit\ benefit|employer\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ paid|candlepins\ credit\ benefits\ paid|candlepins\ credit\ benefit\ quarterly|candlepins\ credit\ benefits\ quarterly|candlepins\ credit\ benefit\ 2x\ a\ month|candlepins\ credit\ benefits\ 2x\ a\ month|candlepins\ credit\ benefit\ 2x\ per\ month|candlepins\ credit\ benefits\ 2x\ per\ month|candlepins\ credit\ benefit\ 2x\ monthly|candlepins\ credit\ benefits\ 2x\ monthly|\-\ candlepins\ credit\ benefit|\-\ candlepins\ credit\ benefits|•\ candlepins\ credit\ benefit|•\ candlepins\ credit\ benefits|·\ candlepins\ credit\ benefit|·\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ —|candlepins\ credit\ benefits\ —|candlepins\ credit\ benefit\ •|candlepins\ credit\ benefits\ •|candlepins\ credit\ benefit\ \(sauna\)|candlepins\ credit\ benefits\ \(sauna\)|candlepins\ credit\ benefit\ \(spa\)|candlepins\ credit\ benefits\ \(spa\)|candlepins\ credit\ benefit\ sauna|candlepins\ credit\ benefits\ sauna|candlepins\ credit\ benefit\ spa|candlepins\ credit\ benefits\ spa|candlepins\ credit\ benefit\ for\ pets|candlepins\ credit\ benefits\ for\ pets|candlepins\ credit\ benefit\ for\ pet|candlepins\ credit\ benefits\ for\ pet|candlepins\ credit\ benefit\ plus\ perks|candlepins\ credit\ benefits\ plus\ perks|candlepins\ credit\ benefit\ plus\ benefits|candlepins\ credit\ benefits\ plus\ benefits|candlepins\ credit\ benefit\ plus\ extras|candlepins\ credit\ benefits\ plus\ extras|candlepins\ credit\ benefit\ plus\ rewards|candlepins\ credit\ benefits\ plus\ rewards|candlepins\ credit\ benefit\ plus\ bonuses|candlepins\ credit\ benefits\ plus\ bonuses|candlepins\ credit\ benefit\ of\ \$450|candlepins\ credit\ benefits\ of\ \$450|candlepins\ credit\ benefit\ worth\ \$450|candlepins\ credit\ benefits\ worth\ \$450|candlepins\ credit\ benefit\ up\ to\ \$450|candlepins\ credit\ benefits\ up\ to\ \$450|candlepins\ credit\ benefit\ \$450|candlepins\ credit\ benefits\ \$450|candlepins\ credit\ benefit\ of\ \$550|candlepins\ credit\ benefits\ of\ \$550|candlepins\ credit\ benefit\ worth\ \$550|candlepins\ credit\ benefits\ worth\ \$550|candlepins\ credit\ benefit\ up\ to\ \$550|candlepins\ credit\ benefits\ up\ to\ \$550|candlepins\ credit\ benefit\ \$550|candlepins\ credit\ benefits\ \$550|candlepins\ credit\ benefit\ of\ \$350|candlepins\ credit\ benefits\ of\ \$350|candlepins\ credit\ benefit\ worth\ \$350|candlepins\ credit\ benefits\ worth\ \$350|candlepins\ credit\ benefit\ up\ to\ \$350|candlepins\ credit\ benefits\ up\ to\ \$350|candlepins\ credit\ benefit\ \$350|candlepins\ credit\ benefits\ \$350|\$350\ candlepins\ credit\ benefit|\$350\ candlepins\ credit\ benefits|up\ to\ \$350\ candlepins\ credit\ benefit|up\ to\ \$350\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ of\ \$1050|candlepins\ credit\ benefits\ of\ \$1050|candlepins\ credit\ benefit\ worth\ \$1050|candlepins\ credit\ benefits\ worth\ \$1050|candlepins\ credit\ benefit\ up\ to\ \$1050|candlepins\ credit\ benefits\ up\ to\ \$1050|candlepins\ credit\ benefit\ \$1050|candlepins\ credit\ benefits\ \$1050|\$1050\ candlepins\ credit\ benefit|\$1050\ candlepins\ credit\ benefits|up\ to\ \$1050\ candlepins\ credit\ benefit|up\ to\ \$1050\ candlepins\ credit\ benefits|candlepins\ credit\ benefit\ for\ dogs|candlepins\ credit\ benefits\ for\ dogs|candlepins\ credit\ benefit\ for\ cats|candlepins\ credit\ benefits\ for\ cats|candlepins\ credit\ benefit\ for\ pet\ owners|candlepins\ credit\ benefits\ for\ pet\ owners|candlepins\ credit\ benefit\ \(dogs\)|candlepins\ credit\ benefits\ \(dogs\)|candlepins\ credit\ benefit\ \(cats\)|candlepins\ credit\ benefits\ \(cats\)|candlepins\ credit\ benefit\ 3x\ a\ month|candlepins\ credit\ benefits\ 3x\ a\ month|candlepins\ credit\ benefit\ 3x\ per\ month|candlepins\ credit\ benefits\ 3x\ per\ month|candlepins\ credit\ benefit\ 3x\ monthly|candlepins\ credit\ benefits\ 3x\ monthly|candlepins\ credit\ benefit\ twice\ per\ month|candlepins\ credit\ benefits\ twice\ per\ month|candlepins\ credit\ benefit\ once\ per\ month|candlepins\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
