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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:habanera\ credit\ benefit|habanera\ credit\ benefit\ program|habanera\ credit\ provided\ benefit|habanera\ credit\ allowance\ benefit|habanera\ credit\ stipend\ benefit|habanera\ credit\ coverage\ benefit|habanera\ credit\ perk\ benefit\ program|habanera\ credit\ access\ benefit\ program|habanera\ credit\ benefit\ provided|employee\ habanera\ credit\ benefit|habanera\ credit\ benefit\ program\ provided|habanera\ credit\ benefits|habanera\ credit\ benefit\ included|habanera\ credit\ benefit\ package|includes\ habanera\ credit\ benefit|free\ habanera\ credit\ benefit|habanera\ credit\ benefit\-program|habanera\-credit\ benefit\-program|habanera\ credit\ benefit\ plan|habanera\ credit\ benefit\ offered|habanera\ credit\ benefits\ program|habanera\ credit\-benefit|habanera\-credit\ benefit|habanera\-credit\-benefit|habanera\ credit\-benefit\ program|habanera\ credit\ benefits\ package|employee\ habanera\ credit\ benefits|habanera\ credit\ benefits\ included|habanera\-credit\ benefits|habanera\ credit\ benefits\ plan|habanera\ credit\ benefits\ offered|includes\ habanera\ credit\ benefits|free\ habanera\ credit\ benefits|a\ habanera\ credit\ benefit|the\ habanera\ credit\ benefit|\(habanera\ credit\ benefit\)|habanera\ credit\ benefit\?|habanera\ credit\ benefit:|habanera–credit\ benefit|a\ habanera\ credit\ benefits|the\ habanera\ credit\ benefits|free\ habanera\ credit\ benefits\ program|includes\ habanera\ credit\ benefit\ program|free\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ available|habanera\ credit\ benefits\ available|our\ habanera\ credit\ benefit|with\ habanera\ credit\ benefit|habanera\ credit–benefit|habanera\ credit\ benefit\ for\ employees|habanera\ credit\ benefits\ for\ employees|habanera\ credit\ benefit\ for\ staff|habanera\ credit\ benefits\ for\ staff|habanera\ credit\ benefit\ for\ all\ staff|habanera\ credit\ benefits\ for\ all\ staff|habanera—credit\ benefit|habanera\ credit—benefit|habanera—credit\ benefits|habanera\ credit—benefits|habanera–credit\ benefits|habanera\ credit–benefits|habanera\ credit\-benefits|habanera\-credit\-benefits|habanera\ credit\-benefits\ program|habanera\-credit\ benefits\ program|habanera\ credit\ benefit\ for\ all\ employees|habanera\ credit\ benefits\ for\ all\ employees|habanera\-credit\ benefit\ program|habanera\-credit\ benefit\ plan|habanera\-credit\ benefits\ plan|habanera\ credit\ benefit\ programs|habanera\ credit\ benefits\ programs|habanera\ credit\ benefits\-program|habanera–credit\ benefit\ program|habanera—credit\ benefit\ program|a\ habanera\ credit\ benefit\ program|the\ habanera\ credit\ benefit\ program|a\ habanera\ credit\ benefits\ program|habanera–credit–benefit|habanera–credit–benefits|habanera—credit—benefit|habanera\ credit\ benefit\ for\ team|habanera\ credit\ benefits\ for\ team|habanera\ credit\ benefit\ for\ the\ team|habanera\ credit\ benefits\ for\ the\ team|including\ habanera\ credit\ benefit|including\ habanera\ credit\ benefits|includes\ a\ habanera\ credit\ benefit|includes\ the\ habanera\ credit\ benefit|including\ a\ habanera\ credit\ benefit|including\ the\ habanera\ credit\ benefit|your\ habanera\ credit\ benefit|habanera\ credit\ benefit\ packages|habanera\ credit\ benefit\ plans|habanera\ credit\ benefits\ packages|habanera\ credit\ benefits\ plans|habanera\ credit\ benefit\ for\ everyone|habanera\ credit\ benefits\ for\ everyone|habanera\ credit\ benefit\ for\ members|habanera\ credit\ benefit\ for\ workers|habanera—credit—benefits|habanera\ credit\ benefit\ for\ team\ members|habanera\ credit\ benefit\ for\ colleagues|habanera\ credit\ benefits\ for\ colleagues|habanera\ credit\ benefit\ for\ teammates|habanera\ credit\ benefits\ for\ teammates|habanera\ credit\ benefits\ for\ workers|habanera\ credit\ benefit\ for\ all\ workers|habanera\ credit\ benefit\ for\ personnel|habanera\ credit\ benefits\ for\ personnel|habanera\ credit\ benefits\ for\ all\ workers|habanera\ credit\ benefits\ for\ all\ members|habanera\ credit\ benefit\ for\ all\ members|habanera\ credit\ benefit\ program\ for\ employees|habanera\ credit\ benefits\ program\ for\ employees|habanera\ credit\ benefit\ plan\ for\ staff|habanera\ credit\ benefits\ plan\ for\ staff|habanera\ credit\ benefit\ program\ for\ staff|habanera\ credit\ benefit\ plan\ for\ employees|habanera\ credit\ benefits\ program\ for\ staff|habanera\ credit\ benefits\ plan\ for\ employees|habanera\ credit\ benefit\ for\ our\ staff|habanera\ credit\ benefits\ for\ our\ staff|habanera\ credit\ benefit\ for\ our\ team|habanera\ credit\ benefits\ for\ our\ team|habanera\ credit\ benefit\ for\ our\ employees|employee\ habanera\ credit\ benefit\ program|employee\ habanera\ credit\ benefits\ program|employee\ habanera\ credit\ benefit\ plan|employees\ habanera\ credit\ benefit\ program|staff\ habanera\ credit\ benefit\ program|monthly\ habanera\ credit\ benefit|monthly\ habanera\ credit\ benefits|monthly\ habanera\ credit\ benefit\ program|monthly\ habanera\ credit\ benefits\ program|monthly\ habanera\ credit\ benefit\ plan|monthly\ habanera\ credit\ benefits\ plan|free\ habanera\ credit\ benefit\ plan|free\ habanera\ credit\ benefits\ plan|habanera\ credit\ benefit\ plan\ provided|habanera\ credit\ benefits\ plan\ provided|habanera\ credit\ benefit\ package\ provided|our\ habanera\ credit\ benefits|habanera\-credit\ benefit\ for\ staff|habanera\-credit\ benefits\ for\ staff|habanera\-credit\ benefit\ for\ employees|habanera\-credit\ benefit\ for\ team|habanera\-credit\ benefit\ for\ all\ employees|habanera\-credit\ benefit\ for\ all\ staff|habanera\ credit\ benefit\ for\ contractors|habanera\ credit\ benefits\ for\ contractors|habanera\ credit\ benefit\ scheme|habanera\ credit\ benefits\ scheme|a\ habanera\-credit\-benefit|a\ habanera\-credit\ benefit|a\ habanera\ credit\-benefit|the\ habanera\-credit\-benefit|the\ habanera\-credit\ benefits|the\ habanera\ credit\-benefits|the\ habanera\-credit\-benefits|habanera\-credit\ benefits\ programs|habanera\-credit\-benefits\ programs|habanera\ credit\-benefits\ programs|annual\ habanera\ credit\ benefit|annual\ habanera\ credit\ benefits|annual\ habanera\ credit\ benefit\ program|annual\ habanera\ credit\ benefit\ plan|habanera\ credit\ benefit\ for\ interns|habanera\ credit\ benefits\ for\ interns|habanera\ credit\ benefit\ program\ for\ interns|generous\ habanera\ credit\ benefit|generous\ habanera\ credit\ benefits|habanera\ credit\ benefit\ for\ you|habanera\ credit\ benefits\ for\ you|with\ a\ habanera\ credit\ benefit|with\ a\ habanera\ credit\ benefits|habanera\ credit\ benefit\ program\ for\ team|habanera\ credit\ benefits\ program\ for\ team|habanera\ credit\ benefit\ plan\ for\ team|habanera\ credit\ benefits\ plan\ for\ team|habanera\ credit\ benefit\ program\ for\ the\ team|habanera\ credit\ benefit\ plan\ for\ the\ team|habanera\ credit\ benefit\ program\ for\ our\ team|habanera\ credit\ benefit\ plan\ for\ our\ team|habanera\ credit\ benefit\ package\ for\ team|habanera\ credit\ benefits\ package\ for\ team|habanera\ credit\ benefit\ programs\ for\ team|habanera\ credit\ benefit\ plans\ for\ team|habanera\ credit\ benefit\ for\ new\ hires|habanera\ credit\ benefits\ for\ new\ hires|habanera\ credit\ benefit\ program\ for\ new\ hires|quarterly\ habanera\ credit\ benefit|quarterly\ habanera\ credit\ benefits|quarterly\ habanera\ credit\ benefit\ program|quarterly\ habanera\ credit\ benefit\ plan|habanera\ credits\ benefit|habanera\ credits\ benefits|habanera\ credit\ benefit\ monthly|habanera\ credit\ benefits\ monthly|wellness\ habanera\ credit\ benefit|habanera\ credit\ benefit\.\.\.|habanera\ credit\ benefit\ program\ for\ all\ employees|habanera\ credit\ benefit\ plan\ for\ all\ staff|habanera\ credit\ benefit\ package\ for\ employees|habanera\ credit\ benefit\ program\ for\ contractors|habanera\ credit\ benefit\ scheme\ for\ employees|habanera\ credit\ benefit\ for\ all\ team\ members|habanera\ credit\ benefit\ available\ for\ employees|habanera\ credit\ benefit\ included\ for\ staff|habanera\ credit\ benefit\ stipend|habanera\ credit\ benefit\ of\ \$100|habanera\ credit\ benefits\ program\ for\ all\ employees|habanera\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ habanera\ credit\ benefit|free\ monthly\ habanera\ credit\ benefits|monthly\ free\ habanera\ credit\ benefit|free\ weekly\ habanera\ credit\ benefit|free\ annual\ habanera\ credit\ benefit|free\ quarterly\ habanera\ credit\ benefit|weekly\ habanera\ credit\ benefit|weekly\ habanera\ credit\ benefits|daily\ habanera\ credit\ benefit|daily\ habanera\ credit\ benefits|generous\ habanera\ credit\ benefit\ program|generous\ habanera\ credit\ benefits\ program|generous\ habanera\ credit\ benefit\ plan|generous\ habanera\ credit\ benefit\ package|monthly\ habanera\ credit\ benefit\ package|monthly\ habanera\ credit\ benefits\ package|annual\ habanera\ credit\ benefit\ package|quarterly\ habanera\ credit\ benefit\ package|weekly\ habanera\ credit\ benefit\ package|monthly\ habanera\ credit\ stipend\ benefit|habanera\ credit\ benefit\ entitlement|habanera\ credit\ benefits\ entitlement|habanera\ credit\ benefit\ offer|habanera\ credit\ benefits\ offer|habanera\ credit\ benefit\ perk|habanera\ credit\ benefits\ perk|habanera\ credit\ benefit\ available\ for\ staff|habanera\ credit\ benefit\ \(included\)|habanera\ credit\ benefits\ \(included\)|free\ habanera\ credit\ benefit\ for\ staff|free\ habanera\ credit\ benefits\ for\ staff|free\ habanera\ credit\ benefit\ for\ employees|free\ habanera\ credit\ benefits\ for\ employees|free\ habanera\ credit\ benefit\ for\ team|free\ habanera\ credit\ benefit\ for\ all\ staff|free\ habanera\ credit\ benefit\ for\ our\ staff|free\ habanera\ credit\ benefit\ for\ our\ team|our\ habanera\ credit\ benefit\ program|our\ habanera\ credit\ benefits\ program|our\ habanera\ credit\ benefit\ plan|our\ habanera\ credit\ benefits\ plan|our\ habanera\ credit\ benefit\ package|our\ habanera\ credit\ benefits\ package|your\ habanera\ credit\ benefit\ program|your\ habanera\ credit\ benefit\ plan|habanera\ credit\ benefit\ for\ remote\ staff|habanera\ credit\ benefits\ for\ remote\ staff|habanera\ credit\ benefit\ for\ remote\ employees|habanera\ credit\ benefits\ for\ remote\ employees|habanera\ credit\ benefit\ for\ remote\ team|habanera\ credit\ benefit\ for\ remote\ workers|habanera\ credit\ benefit\ for\ remote\ team\ members|remote\ habanera\ credit\ benefit|remote\ habanera\ credit\ benefits|remote\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ for\ hybrid\ staff|habanera\ credit\ benefit\ for\ hybrid\ employees|hybrid\ habanera\ credit\ benefit|habanera\ credit\ benefit\ for\ on\-site\ staff|staff\ habanera\ credit\ benefit|staff\ habanera\ credit\ benefits|habanera\ credit\ benefit\ schemes|habanera\ credit\ benefits\ schemes|habanera\ credit\ benefit\ of\ \$50|habanera\ credit\ benefits\ of\ \$50|habanera\ credit\ benefit\ of\ \$25|habanera\ credit\ benefit\ of\ \$200|monthly\ free\ habanera\ credit\ benefits|free\ monthly\ habanera\ credit\ benefit\ program|with\ habanera\ credit\ benefits|with\ the\ habanera\ credit\ benefit|with\ the\ habanera\ credit\ benefits|our\ habanera\ credit\ benefit\ for\ staff|our\ habanera\ credit\ benefits\ for\ staff|our\ habanera\ credit\ benefit\ for\ employees|our\ habanera\ credit\ benefit\ for\ team|your\ habanera\ credit\ benefit\ for\ staff|habanera\ credit\ benefits\ provided|habanera\ credit\ benefit\ provided\ for\ staff|weekly\ habanera\ credit\ benefit\ program|weekly\ habanera\ credit\ benefits\ program|weekly\ habanera\ credit\ benefit\ plan|daily\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ for\ part\-timers|habanera\ credit\ benefits\ for\ part\-timers|habanera\ credit\ benefit\ for\ part\-time\ staff|habanera\ credit\ benefit\ for\ full\-time\ staff|complimentary\ habanera\ credit\ benefit|complimentary\ habanera\ credit\ benefits|habanera\ credit\ benefit\ for\ vendors|habanera\ credit\ benefits\ for\ vendors|habanera\ credit\ benefit\ onsite|habanera\ credit\ benefits\ onsite|habanera\ credit\ benefit\ on\-site|habanera\ credit\ benefit\ for\ seasonal\ staff|habanera\ credit\ benefits\ for\ seasonal\ staff|habanera\ credit\ benefit\ for\ temporary\ staff|habanera\ credit\ benefits\ for\ temporary\ staff|habanera\ credit\ benefit\ for\ contract\ staff|habanera\ credit\ benefits\ for\ contract\ staff|habanera\ credit\ benefits\ for\ on\-site\ staff|habanera\ credit\ benefits\ for\ on\-site\ employees|habanera\ credit\ benefits\ for\ hybrid\ staff|habanera\ credit\ benefits\ for\ hybrid\ employees|habanera\ credit\ benefit\ for\ hybrid\ team|habanera\ credit\ benefits\ for\ hybrid\ team|habanera\ credit\ benefits\ for\ remote\ workers|habanera\ credit\ benefit\ for\ on\-site\ team|habanera\ credit\ benefits\ for\ on\-site\ team|habanera\ credit\ benefit\ for\ on\-site\ workers|habanera\ credit\ benefits\ for\ on\-site\ workers|habanera\ credit\ benefit\ included\ for\ everyone|habanera\ credit\ benefits\ included\ for\ everyone|habanera\ credit\ benefit\ \(free\)|habanera\ credit\ benefits\ \(free\)|habanera\ credit\ benefit\ for\ seasonal\ employees|habanera\ credit\ benefit\ for\ temporary\ employees|seasonal\ habanera\ credit\ benefit|temporary\ habanera\ credit\ benefit|habanera\ credit\ benefit\ for\ seasonal\ workers|habanera\ credit\ benefits\ for\ seasonal\ workers|habanera\ credit\ benefit\ for\ contract\ workers|habanera\ credit\ benefits\ for\ contract\ workers|habanera\ credit\ benefit\ for\ hybrid\ workers|habanera\ credit\ benefits\ for\ hybrid\ workers|habanera\ credit\ benefit\ options|habanera\ credit\ benefits\ options|habanera\ credit\ benefit\ option|habanera\ credit\ benefit\ for\ volunteers|habanera\ credit\ benefits\ for\ volunteers|habanera\ credit\ benefits\?|habanera\ credit\ benefits:|habanera\ credit\ benefits\.|habanera\ credit\ benefits!|habanera\ credit\ benefits\)|habanera\ credit\ benefit\ included\ for\ all|employees\ habanera\ credit\ benefit|employees\ habanera\ credit\ benefits|a\ habanera\ credit\ benefit\ for\ employees|a\ habanera\ credit\ benefit\ for\ staff|the\ habanera\ credit\ benefit\ for\ employees|the\ habanera\ credit\ benefit\ for\ staff|habanera\ credit\ benefit\ for\ the\ whole\ team|habanera\ credit\ benefits\ for\ the\ whole\ team|habanera\ credit\ benefit\ for\ everybody|habanera\ credit\ benefits\ for\ everybody|paid\ habanera\ credit\ benefit|paid\ habanera\ credit\ benefits|habanera\ credit\ benefit\ reimbursement|habanera\ credit\ benefits\ reimbursement|habanera\ credit\ benefit\ for\ new\ staff|habanera\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ habanera\ credit\ benefit|includes\ generous\ habanera\ credit\ benefit|habanera\ credit\ benefit\ for\ new\ employees|habanera\ credit\ benefits\ for\ new\ employees|habanera\ credit\ benefit\ for\ all|habanera\ credit\ benefits\ for\ all|habanera\ credit\ benefit\ for\ the\ staff|habanera\ credit\ benefits\ for\ the\ staff|habanera\ credit\ benefit\ for\ the\ employees|habanera\ credit\ benefits\ for\ the\ employees|habanera\ credit\ benefit\ for\ people|habanera\ credit\ benefits\ for\ people|habanera\ credit\ benefit\ for\ the\ office|habanera\ credit\ benefits\ for\ the\ office|offers\ habanera\ credit\ benefit|offers\ habanera\ credit\ benefits|habanera\ credit\ benefit\ at\ no\ cost|habanera\ credit\ benefits\ at\ no\ cost|habanera\ credit\ benefit\ annually|habanera\ credit\ benefits\ annually|habanera\ credit\ benefit\ yearly|habanera\ credit\ benefits\ yearly|habanera\ credit\ benefit\ for\ staff\ members|habanera\ credit\ benefits\ for\ staff\ members|habanera\ credit\ benefit\ of\ \$75|habanera\ credit\ benefit\ of\ \$150|habanera\ credit\ benefit\ of\ \$1000|yearly\ habanera\ credit\ benefit|yearly\ habanera\ credit\ benefits|we\ offer\ a\ habanera\ credit\ benefit|we\ offer\ habanera\ credit\ benefit|habanera\ credit\ benefit\ applies|habanera\ credit\ benefits\ apply|habanera\ credit\ benefit\ eligibility|habanera\ credit\ benefits\ eligibility|habanera\ credit\ benefit\ for\ freelancers|habanera\ credit\ benefits\ for\ freelancers|habanera\ credit\ benefit\ for\ gig\ workers|habanera\ credit\ benefit\ for\ shift\ workers|habanera\ credit\ benefit\ for\ night\ staff|habanera\ credit\ benefit\ for\ weekend\ staff|habanera\ credit\ benefit\ for\ hourly\ staff|habanera\ credit\ benefit\ for\ managers|habanera\ credit\ benefit\ for\ directors|habanera\ credit\ benefit\ for\ drivers|habanera\ credit\ benefit\ for\ nurses|habanera\ credit\ benefit\ for\ trainees|habanera\ credit\ benefit\ for\ part\-time\ workers|habanera\ credit\ benefits\ for\ part\-time\ workers|habanera\ credit\ benefit\ for\ full\-time\ workers|habanera\ credit\ benefits\ for\ full\-time\ workers|habanera\ credit\ benefit\ for\ our\ contractors|habanera\ credit\ benefits\ for\ our\ contractors|habanera\ credit\ benefit\ of\ \$250|habanera\ credit\ benefit\ of\ \$300|habanera\ credit\ benefit\ worth\ \$100|habanera\ credit\ benefit\ worth\ \$500|habanera\ credit\ benefit\ up\ to\ \$100|habanera\ credit\ benefits\ up\ to\ \$100|habanera\ credit\ benefit\ \(monthly\)|habanera\ credit\ benefits\ \(monthly\)|habanera\ credit\ benefit\ \(remote\)|habanera\ credit\ benefit\ \(for\ employees\)|habanera\ credit\ benefit\ subsidy|habanera\ credit\ benefit\ discount|habanera\ credit\ benefit\ voucher|subsidized\ habanera\ credit\ benefit|subsidized\ habanera\ credit\ benefits|company\ habanera\ credit\ benefit|company\ habanera\ credit\ benefits|habanera\ credit\ benefit\ –\ program|habanera\ credit\ benefit\ –\ included|habanera\ credit\ benefit!!|habanera\ credit\ benefits!!|habanera\ credit\ benefit!\?|habanera\ credit\ benefit\ for\ students|habanera\ credit\ benefits\ for\ students|habanera\ credit\ benefit\ for\ learners|habanera\ credit\ benefits\ for\ learners|habanera\ credit\ benefit\ for\ pupils|habanera\ credit\ benefit\ for\ teachers|habanera\ credit\ benefit\ for\ parents|habanera\ credit\ benefit\ for\ graduates|habanera\ credit\ benefit\ for\ alumni|habanera\ credit\ benefit\ for\ a\ student|student\ habanera\ credit\ benefit|student\ habanera\ credit\ benefits|habanera\ credit\ benefit\ credit|habanera\ credit\ benefits\ credit|habanera\ credit\ benefit\ credits|habanera\ credit\ benefit\ worth\ \$250|habanera\ credit\ benefits\ worth\ \$250|habanera\ credit\ benefit\ worth\ \$50|habanera\ credit\ benefit\ worth\ \$200|habanera\ credit\ benefit\ worth\ \$75|habanera\ credit\ benefit\ worth\ \$150|habanera\ credit\ benefit\ of\ \$500|habanera\ credit\ benefits\ of\ \$500|habanera\ credit\ benefit\ up\ to\ \$250|habanera\ credit\ benefits\ up\ to\ \$250|habanera\ credit\ benefit\ allowance|habanera\ credit\ benefits\ allowance|habanera\ credit\ benefit\ cashback|habanera\ credit\ benefit\ rebate|habanera\ credit\ benefit\ refund|habanera\ credit\ benefit\-programs|habanera\ credit\ benefits\-programs|habanera\ credit\ benefit\-plans|habanera\ credit\ benefit\-packages|habanera\ credit\ benefit–program|habanera\ credit\ benefit–programs|habanera\ credit\ benefit–plan|habanera\ credit\ benefit–plans|habanera\ credit\ benefit–package|habanera\ credit\ benefit–packages|habanera\ credit\ benefits–program|habanera\ credit\ benefits–programs|habanera\ credit\ benefit—program|habanera\ credit\ benefit—programs|habanera\ credit\ benefit—plan|habanera\ credit\ benefit—package|habanera\ credit\ benefit\ \(staff\)|habanera\ credit\ benefits\ \(staff\)|habanera\ credit\ benefit\ \(employees\)|habanera\ credit\ benefit\ \(team\)|habanera\ credit\ benefit\ \(all\ staff\)|habanera\ credit\ benefit\ \(everyone\)|habanera\ credit\ benefit\ \(for\ staff\)|no\ habanera\ credit\ benefit|no\ habanera\ credit\ benefits|habanera\ credit\ benefit\ policy|habanera\ credit\ benefits\ policy|habanera\ credit\ benefit\ policies|habanera\ credit\ benefits–plan|habanera\ credit\ benefits–plans|habanera\ credit\ benefits–package|habanera\ credit\ benefits–packages|habanera\ credit\ benefits—program|habanera\ credit\ benefits—programs|habanera\ credit\ benefits—plan|habanera\ credit\ benefits—plans|habanera\ credit\ benefits—package|habanera\ credit\ benefits—packages|habanera\ credit\ benefit—plans|habanera\ credit\ benefit—packages|habanera\ credit\ benefit\-perk|habanera\ credit\ benefit\-perks|habanera\ credit\ benefits\-perk|habanera\ credit\ benefit\-scheme|habanera\ credit\ benefit\-schemes|habanera\ credit\ benefit\-option|habanera\ credit\ benefit\-options|habanera\ credit\ benefit\-policy|habanera\ credit\ benefit\-policies|habanera\ credit\ benefit\-entitlement|habanera\ credit\ benefit\-reimbursement|habanera\ credit\ benefit\-stipend|habanera\ credit\ benefit\-allowance|a\ habanera\ credit\ benefit\ plan|a\ habanera\ credit\ benefit\ plans|a\ habanera\ credit\ benefit\ package|a\ habanera\ credit\ benefit\ packages|a\ habanera\ credit\ benefits\ plan|a\ habanera\ credit\ benefits\ package|a\ habanera\ credit\ benefit\ perk|a\ habanera\ credit\ benefit\ scheme|a\ habanera\ credit\ benefit\ policy|the\ habanera\ credit\ benefit\ plan|the\ habanera\ credit\ benefit\ package|the\ habanera\ credit\ benefits\ plan|the\ habanera\ credit\ benefits\ package|the\ habanera\ credit\ benefit\ perk|the\ habanera\ credit\ benefit\ scheme|habanera\ credit\ benefit\ today|habanera\ credit\ benefits\ today|habanera\ credit\ benefit\ now|habanera\ credit\ benefits\ now|habanera\ credit\ benefit\ plan\ today|habanera\ credit\ benefit\ program\ today|habanera\ credit\ benefit\ of\ \$400|habanera\ credit\ benefits\ of\ \$400|habanera\ credit\ benefit\ worth\ \$400|habanera\ credit\ benefits\ worth\ \$400|habanera\ credit\ benefit\ up\ to\ \$400|habanera\ credit\ benefits\ up\ to\ \$400|habanera\ credit\ benefit\ of\ \$600|habanera\ credit\ benefits\ of\ \$600|habanera\ credit\ benefit\ worth\ \$600|habanera\ credit\ benefits\ worth\ \$600|habanera\ credit\ benefit\ up\ to\ \$600|habanera\ credit\ benefits\ up\ to\ \$600|habanera\ credit\ benefit\ of\ \$800|habanera\ credit\ benefits\ of\ \$800|habanera\ credit\ benefit\ worth\ \$800|habanera\ credit\ benefits\ worth\ \$800|habanera\ credit\ benefit\ up\ to\ \$800|habanera\ credit\ benefits\ up\ to\ \$800|habanera\ credit\ benefit\ for\ dads|habanera\ credit\ benefits\ for\ dads|habanera\ credit\ benefit\ for\ fathers|habanera\ credit\ benefits\ for\ fathers|habanera\ credit\ benefits\ for\ parents|habanera\ credit\ benefit\ for\ crew|habanera\ credit\ benefits\ for\ crew|habanera\ credit\ benefit\ for\ aides|habanera\ credit\ benefits\ for\ aides|habanera\ credit\ benefit\ for\ temps|habanera\ credit\ benefits\ for\ temps|habanera\ credit\ benefit\ for\ helpers|habanera\ credit\ benefits\ for\ helpers|habanera\ credit\ benefit\ for\ apprentices|habanera\ credit\ benefits\ for\ apprentices|habanera\ credit\ benefit\ for\ applicants|habanera\ credit\ benefits\ for\ applicants|habanera\ credit\ benefit\ for\ candidates|habanera\ credit\ benefits\ for\ candidates|habanera\ credit\ benefit\ for\ executives|habanera\ credit\ benefits\ for\ executives|habanera\ credit\ benefit\ bonus|habanera\ credit\ benefits\ bonus|habanera\ credit\ benefit\ grant|habanera\ credit\ benefits\ grant|habanera\ credit\ benefit\ points|habanera\ credit\ benefits\ points|habanera\ credit\ benefit\ reward|habanera\ credit\ benefits\ reward|habanera\ credit\ benefit\ coverage|habanera\ credit\ benefits\ coverage|habanera\ credit\ benefit\ fund|habanera\ credit\ benefits\ fund|habanera\ credit\ benefit\ support|habanera\ credit\ benefits\ support|additional\ habanera\ credit\ benefit|additional\ habanera\ credit\ benefits|extra\ habanera\ credit\ benefit|extra\ habanera\ credit\ benefits|habanera\ credit\ benefit\ \$400|habanera\ credit\ benefits\ \$400|habanera\ credit\ benefit\ \$600|habanera\ credit\ benefits\ \$600|habanera\ credit\ benefit\ \$800|habanera\ credit\ benefits\ \$800|habanera\ credit\ benefit\ \$900|habanera\ credit\ benefits\ \$900|habanera\ credit\ benefit\ of\ \$900|habanera\ credit\ benefits\ of\ \$900|habanera\ credit\ benefit\ worth\ \$900|habanera\ credit\ benefits\ worth\ \$900|habanera\ credit\ benefit\ up\ to\ \$900|habanera\ credit\ benefits\ up\ to\ \$900|habanera\ credit\ benefit\ for\ moms|habanera\ credit\ benefits\ for\ moms|habanera\ credit\ benefit\ for\ mothers|habanera\ credit\ benefits\ for\ mothers|habanera\ credit\ benefit\ for\ kids|habanera\ credit\ benefits\ for\ kids|habanera\ credit\ benefit\ for\ children|habanera\ credit\ benefits\ for\ children|habanera\ credit\ benefit\ for\ seniors|habanera\ credit\ benefits\ for\ seniors|habanera\ credit\ benefit\ for\ retirees|habanera\ credit\ benefits\ for\ retirees|habanera\ credit\ benefit\ for\ veterans|habanera\ credit\ benefits\ for\ veterans|habanera\ credit\ benefit\ for\ spouses|habanera\ credit\ benefits\ for\ spouses|habanera\ credit\ benefit\ for\ partners|habanera\ credit\ benefits\ for\ partners|habanera\ credit\ benefit\ for\ families|habanera\ credit\ benefits\ for\ families|habanera\ credit\ benefit\ for\ dependents|habanera\ credit\ benefits\ for\ dependents|habanera\ credit\ benefit\ card|habanera\ credit\ benefits\ card|habanera\ credit\ benefit\ pass|habanera\ credit\ benefits\ pass|habanera\ credit\ benefit\ access|habanera\ credit\ benefits\ access|habanera\ credit\ benefit\ entry|habanera\ credit\ benefits\ entry|habanera\ credit\ benefit\ \$1000|habanera\ credit\ benefits\ \$1000|habanera\ credit\ benefit\ worth\ \$1000|habanera\ credit\ benefits\ worth\ \$1000|habanera\ credit\ benefit\ up\ to\ \$1000|habanera\ credit\ benefits\ up\ to\ \$1000|habanera\ credit\ benefit\ \$125|habanera\ credit\ benefits\ \$125|habanera\ credit\ benefit\ \$175|habanera\ credit\ benefits\ \$175|habanera\ credit\ benefit\ for\ grandparents|habanera\ credit\ benefits\ for\ grandparents|habanera\ credit\ benefit\ for\ toddlers|habanera\ credit\ benefits\ for\ toddlers|habanera\ credit\ benefit\ for\ infants|habanera\ credit\ benefits\ for\ infants|habanera\ credit\ benefit\ for\ babies|habanera\ credit\ benefits\ for\ babies|habanera\ credit\ benefit\ for\ teens|habanera\ credit\ benefits\ for\ teens|habanera\ credit\ benefit\ for\ teenagers|habanera\ credit\ benefits\ for\ teenagers|habanera\ credit\ benefit\ for\ adults|habanera\ credit\ benefits\ for\ adults|habanera\ credit\ benefit\ for\ women|habanera\ credit\ benefits\ for\ women|habanera\ credit\ benefit\ for\ men|habanera\ credit\ benefits\ for\ men|habanera\ credit\ benefit\ for\ girls|habanera\ credit\ benefits\ for\ girls|habanera\ credit\ benefit\ for\ boys|habanera\ credit\ benefits\ for\ boys|habanera\ credit\ benefit\ ticket|habanera\ credit\ benefits\ ticket|habanera\ credit\ benefits\ voucher|habanera\ credit\ benefit\ membership|habanera\ credit\ benefits\ membership|habanera\ credit\ benefit\ subscription|habanera\ credit\ benefits\ subscription|habanera\ credit\ benefit\ \$1500|habanera\ credit\ benefits\ \$1500|habanera\ credit\ benefit\ worth\ \$1500|habanera\ credit\ benefits\ worth\ \$1500|habanera\ credit\ benefit\ up\ to\ \$1500|habanera\ credit\ benefits\ up\ to\ \$1500|habanera\ credit\ benefit\ \$225|habanera\ credit\ benefits\ \$225|habanera\ credit\ benefit\ \$275|habanera\ credit\ benefits\ \$275|habanera\ credit\ benefit\ is\ included|habanera\ credit\ benefits\ are\ included|habanera\ credit\ benefit\ is\ provided|habanera\ credit\ benefits\ are\ provided|habanera\ credit\ benefit\ \-\ included|habanera\ credit\ benefits\ \-\ included|habanera\ credit\ benefit\ \-\ provided|habanera\ credit\ benefits\ \-\ provided|a\ monthly\ habanera\ credit\ benefit|a\ monthly\ habanera\ credit\ benefits|the\ monthly\ habanera\ credit\ benefit|habanera\ credit\ benefit\ per\ month|habanera\ credit\ benefits\ per\ month|habanera\ credit\ benefit\ per\ year|habanera\ credit\ benefits\ per\ year|habanera\ credit\ benefit\ \(worth\ \$100\)|habanera\ credit\ benefits\ \(worth\ \$100\)|habanera\ credit\ benefit\ \&\ more|habanera\ credit\ benefits\ \&\ more|habanera\ credit\ benefit\ from\ day\ one|habanera\ credit\ benefits\ from\ day\ one|habanera\ credit\ benefit\ for\ every\ employee|habanera\ credit\ benefits\ for\ every\ employee|habanera\ credit\ benefit\ for\ each\ employee|habanera\ credit\ benefits\ for\ each\ employee|habanera\ credit\ benefit\ for\ every\ worker|habanera\ credit\ benefits\ for\ every\ worker|habanera\ credit\ benefit\ for\ each\ worker|habanera\ credit\ benefits\ for\ each\ worker|habanera\ credit\ benefit\ for\ employee|habanera\ credit\ benefits\ for\ employee|habanera\ credit\ benefit\ for\ worker|habanera\ credit\ benefits\ for\ worker|habanera\ credit\ benefit\ for\ all\ the\ staff|habanera\ credit\ benefits\ for\ all\ the\ staff|habanera\ credit\ benefit\ for\ all\ the\ employees|habanera\ credit\ benefits\ for\ all\ the\ employees|habanera\ credit\ benefit\ perks|habanera\ credit\ benefits\ perks|habanera\ credit\ benefit\ weekly|habanera\ credit\ benefits\ weekly|habanera\ credit\ benefit\ \$700|habanera\ credit\ benefits\ \$700|habanera\ credit\ benefit\ \$500|habanera\ credit\ benefits\ \$500|habanera\ credit\ benefit\ worth\ \$950|habanera\ credit\ benefits\ worth\ \$950|habanera\ credit\ benefit\ worth\ \$700|habanera\ credit\ benefits\ worth\ \$700|habanera\ credit\ benefit\ up\ to\ \$700|habanera\ credit\ benefits\ up\ to\ \$700|habanera\ credit\ benefit\ for\ sons|habanera\ credit\ benefits\ for\ sons|habanera\ credit\ benefit\ for\ daughters|habanera\ credit\ benefits\ for\ daughters|habanera\ credit\ benefit\ for\ siblings|habanera\ credit\ benefits\ for\ siblings|habanera\ credit\ benefit\ for\ brothers|habanera\ credit\ benefits\ for\ brothers|habanera\ credit\ benefit\ for\ sisters|habanera\ credit\ benefits\ for\ sisters|habanera\ credit\ benefit\ for\ husbands|habanera\ credit\ benefits\ for\ husbands|habanera\ credit\ benefit\ for\ wives|habanera\ credit\ benefits\ for\ wives|habanera\ credit\ benefit\ for\ grandchildren|habanera\ credit\ benefits\ for\ grandchildren|habanera\ credit\ benefit\ for\ nieces|habanera\ credit\ benefits\ for\ nieces|habanera\ credit\ benefit\ for\ nephews|habanera\ credit\ benefits\ for\ nephews|habanera\ credit\ benefit\ for\ uncles|habanera\ credit\ benefits\ for\ uncles|habanera\ credit\ benefit\ for\ aunts|habanera\ credit\ benefits\ for\ aunts|habanera\ credit\ benefit\ for\ cousins|habanera\ credit\ benefits\ for\ cousins|habanera\ credit\ benefit\ wallet|habanera\ credit\ benefits\ wallet|habanera\ credit\ benefit\ gift|habanera\ credit\ benefits\ gift|habanera\ credit\ benefit\ coupon|habanera\ credit\ benefits\ coupon|habanera\ credit\ benefit\ deal|habanera\ credit\ benefits\ deal|habanera\ credit\ benefit\ credit\ card|habanera\ credit\ benefits\ credit\ card|habanera\ credit\ benefit\ gift\ card|habanera\ credit\ benefits\ gift\ card|habanera\ credit\ benefit\ \$2000|habanera\ credit\ benefits\ \$2000|habanera\ credit\ benefit\ worth\ \$2000|habanera\ credit\ benefits\ worth\ \$2000|habanera\ credit\ benefit\ up\ to\ \$2000|habanera\ credit\ benefits\ up\ to\ \$2000|habanera\ credit\ benefit\ \$325|habanera\ credit\ benefits\ \$325|habanera\ credit\ benefit\ \$375|habanera\ credit\ benefits\ \$375|habanera\ credit\ benefit…|habanera\ credit\ benefits…|habanera\ credit\ benefit\ …|habanera\ credit\ benefits\ …|habanera\ credit\ benefit\-|habanera\ credit\ benefits\-|habanera\ credit\ benefit\ \-|habanera\ credit\ benefits\ \-|habanera\ credit\ benefit–|habanera\ credit\ benefits–|habanera\ credit\ benefit—|habanera\ credit\ benefits—|habanera\ credit\ benefit\ wallet\ for\ employees|habanera\ credit\ benefits\ wallet\ for\ employees|habanera\ credit\ benefit\ wallet\ for\ staff|habanera\ credit\ benefits\ wallet\ for\ staff|habanera\ credit\ benefit\ for\ in\-laws|habanera\ credit\ benefits\ for\ in\-laws|habanera\ credit\ benefit\ for\ stepchildren|habanera\ credit\ benefits\ for\ stepchildren|habanera\ credit\ benefit\ for\ stepkids|habanera\ credit\ benefits\ for\ stepkids|habanera\ credit\ benefit\ for\ foster\ children|habanera\ credit\ benefits\ for\ foster\ children|habanera\ credit\ benefit\ for\ adopted\ children|habanera\ credit\ benefits\ for\ adopted\ children|habanera\ credit\ benefit\ for\ godchildren|habanera\ credit\ benefits\ for\ godchildren|habanera\ credit\ benefit\ for\ grandsons|habanera\ credit\ benefits\ for\ grandsons|habanera\ credit\ benefit\ for\ granddaughters|habanera\ credit\ benefits\ for\ granddaughters|habanera\ credit\ benefit\ for\ great\-grandchildren|habanera\ credit\ benefits\ for\ great\-grandchildren|habanera\ credit\ benefit\ for\ parents\-in\-law|habanera\ credit\ benefits\ for\ parents\-in\-law|habanera\ credit\ benefit\ for\ mothers\-in\-law|habanera\ credit\ benefits\ for\ mothers\-in\-law|habanera\ credit\ benefit\ for\ fathers\-in\-law|habanera\ credit\ benefits\ for\ fathers\-in\-law|habanera\ credit\ benefit\ for\ sisters\-in\-law|habanera\ credit\ benefits\ for\ sisters\-in\-law|habanera\ credit\ benefit\ for\ brothers\-in\-law|habanera\ credit\ benefits\ for\ brothers\-in\-law|habanera\ credit\ benefit\ check|habanera\ credit\ benefits\ check|habanera\ credit\ benefit\ payout|habanera\ credit\ benefits\ payout|habanera\ credit\ benefit\ app|habanera\ credit\ benefits\ app|habanera\ credit\ benefit\ portal|habanera\ credit\ benefits\ portal|habanera\ credit\ benefit\ account|habanera\ credit\ benefits\ account|habanera\ credit\ benefit\ balance|habanera\ credit\ benefits\ balance|habanera\ credit\ benefit\ \$2500|habanera\ credit\ benefits\ \$2500|habanera\ credit\ benefit\ worth\ \$2500|habanera\ credit\ benefits\ worth\ \$2500|habanera\ credit\ benefit\ up\ to\ \$2500|habanera\ credit\ benefits\ up\ to\ \$2500|habanera\ credit\ benefit\ \$100|habanera\ credit\ benefits\ \$100|habanera\ credit\ benefit\ \$425|habanera\ credit\ benefits\ \$425|habanera\ credit\ benefit\ \$475|habanera\ credit\ benefits\ \$475|habanera\ credit\ benefit\ each\ month|habanera\ credit\ benefits\ each\ month|habanera\ credit\ benefit\ every\ month|habanera\ credit\ benefits\ every\ month|habanera\ credit\ benefit\ each\ year|habanera\ credit\ benefits\ each\ year|habanera\ credit\ benefit\ every\ year|habanera\ credit\ benefits\ every\ year|habanera\ credit\ benefit\ each\ week|habanera\ credit\ benefits\ each\ week|habanera\ credit\ benefit\ every\ week|habanera\ credit\ benefits\ every\ week|habanera\ credit\ benefit\ each\ day|habanera\ credit\ benefits\ each\ day|habanera\ credit\ benefit\ every\ day|habanera\ credit\ benefits\ every\ day|habanera\ credit\ benefit\ per\ week|habanera\ credit\ benefits\ per\ week|habanera\ credit\ benefit\ per\ day|habanera\ credit\ benefits\ per\ day|habanera\ credit\ benefit;|habanera\ credit\ benefits;|habanera\ credit\ benefit,|habanera\ credit\ benefits,|habanera\ credit\ benefit\ check\ for\ employees|habanera\ credit\ benefits\ check\ for\ employees|habanera\ credit\ benefit\ account\ for\ staff|habanera\ credit\ benefits\ account\ for\ staff|free\ habanera\ credit\ benefits\ for\ all\ staff|free\ habanera\ credit\ benefit\ for\ all\ employees|free\ habanera\ credit\ benefits\ for\ all\ employees|free\ habanera\ credit\ benefits\ for\ team|free\ habanera\ credit\ benefit\ for\ volunteers|free\ habanera\ credit\ benefits\ for\ volunteers|free\ habanera\ credit\ benefit\ for\ workers|free\ habanera\ credit\ benefits\ for\ workers|free\ habanera\ credit\ benefit\ for\ everyone|free\ habanera\ credit\ benefits\ for\ everyone|free\ habanera\ credit\ benefit\ for\ team\ members|free\ habanera\ credit\ benefits\ for\ team\ members|free\ habanera\ credit\ benefit\ for\ colleagues|free\ habanera\ credit\ benefits\ for\ colleagues|includes\ habanera\ credit\ benefit\ for\ staff|includes\ habanera\ credit\ benefits\ for\ staff|includes\ habanera\ credit\ benefit\ for\ employees|includes\ habanera\ credit\ benefits\ for\ employees|includes\ habanera\ credit\ benefit\ for\ all\ staff|includes\ habanera\ credit\ benefits\ for\ all\ staff|includes\ habanera\ credit\ benefit\ for\ all\ employees|includes\ habanera\ credit\ benefits\ for\ all\ employees|includes\ habanera\ credit\ benefit\ for\ team|includes\ habanera\ credit\ benefits\ for\ team|includes\ habanera\ credit\ benefit\ for\ volunteers|includes\ habanera\ credit\ benefits\ for\ volunteers|includes\ habanera\ credit\ benefit\ for\ workers|includes\ habanera\ credit\ benefits\ for\ workers|includes\ habanera\ credit\ benefit\ for\ everyone|includes\ habanera\ credit\ benefits\ for\ everyone|includes\ habanera\ credit\ benefit\ for\ team\ members|includes\ habanera\ credit\ benefits\ for\ team\ members|includes\ habanera\ credit\ benefit\ for\ colleagues|includes\ habanera\ credit\ benefits\ for\ colleagues|with\ habanera\ credit\ benefit\ for\ staff|with\ habanera\ credit\ benefits\ for\ staff|with\ habanera\ credit\ benefit\ for\ employees|with\ habanera\ credit\ benefits\ for\ employees|with\ habanera\ credit\ benefit\ for\ all\ staff|with\ habanera\ credit\ benefits\ for\ all\ staff|with\ habanera\ credit\ benefit\ for\ all\ employees|with\ habanera\ credit\ benefits\ for\ all\ employees|with\ habanera\ credit\ benefit\ for\ team|with\ habanera\ credit\ benefits\ for\ team|with\ habanera\ credit\ benefit\ for\ volunteers|with\ habanera\ credit\ benefits\ for\ volunteers|with\ habanera\ credit\ benefit\ for\ workers|with\ habanera\ credit\ benefits\ for\ workers|with\ habanera\ credit\ benefit\ for\ everyone|with\ habanera\ credit\ benefits\ for\ everyone|with\ habanera\ credit\ benefit\ for\ team\ members|with\ habanera\ credit\ benefits\ for\ team\ members|with\ habanera\ credit\ benefit\ for\ colleagues|with\ habanera\ credit\ benefits\ for\ colleagues|our\ habanera\ credit\ benefits\ for\ employees|our\ habanera\ credit\ benefit\ for\ all\ staff|our\ habanera\ credit\ benefits\ for\ all\ staff|our\ habanera\ credit\ benefit\ for\ all\ employees|our\ habanera\ credit\ benefits\ for\ all\ employees|our\ habanera\ credit\ benefits\ for\ team|our\ habanera\ credit\ benefit\ for\ volunteers|our\ habanera\ credit\ benefits\ for\ volunteers|our\ habanera\ credit\ benefit\ for\ workers|our\ habanera\ credit\ benefits\ for\ workers|our\ habanera\ credit\ benefit\ for\ everyone|our\ habanera\ credit\ benefits\ for\ everyone|our\ habanera\ credit\ benefit\ for\ team\ members|our\ habanera\ credit\ benefits\ for\ team\ members|our\ habanera\ credit\ benefit\ for\ colleagues|our\ habanera\ credit\ benefits\ for\ colleagues|your\ habanera\ credit\ benefits\ for\ staff|your\ habanera\ credit\ benefit\ for\ employees|your\ habanera\ credit\ benefits\ for\ employees|your\ habanera\ credit\ benefit\ for\ all\ staff|your\ habanera\ credit\ benefits\ for\ all\ staff|your\ habanera\ credit\ benefit\ for\ all\ employees|your\ habanera\ credit\ benefits\ for\ all\ employees|your\ habanera\ credit\ benefit\ for\ team|your\ habanera\ credit\ benefits\ for\ team|your\ habanera\ credit\ benefit\ for\ volunteers|your\ habanera\ credit\ benefits\ for\ volunteers|your\ habanera\ credit\ benefit\ for\ workers|your\ habanera\ credit\ benefits\ for\ workers|your\ habanera\ credit\ benefit\ for\ everyone|your\ habanera\ credit\ benefits\ for\ everyone|your\ habanera\ credit\ benefit\ for\ team\ members|your\ habanera\ credit\ benefits\ for\ team\ members|your\ habanera\ credit\ benefit\ for\ colleagues|your\ habanera\ credit\ benefits\ for\ colleagues|habanera\ credit\ benefit\ for\ widows|habanera\ credit\ benefits\ for\ widows|habanera\ credit\ benefit\ for\ widowers|habanera\ credit\ benefits\ for\ widowers|habanera\ credit\ benefit\ for\ orphans|habanera\ credit\ benefits\ for\ orphans|habanera\ credit\ benefit\ for\ foster\ parents|habanera\ credit\ benefits\ for\ foster\ parents|habanera\ credit\ benefit\ for\ single\ parents|habanera\ credit\ benefits\ for\ single\ parents|habanera\ credit\ benefit\ for\ new\ parents|habanera\ credit\ benefits\ for\ new\ parents|habanera\ credit\ benefit\ for\ expecting\ mothers|habanera\ credit\ benefits\ for\ expecting\ mothers|habanera\ credit\ benefit\ for\ pregnant\ women|habanera\ credit\ benefits\ for\ pregnant\ women|habanera\ credit\ benefit\ helpline|habanera\ credit\ benefits\ helpline|habanera\ credit\ benefit\ hotline|habanera\ credit\ benefits\ hotline|habanera\ credit\ benefit\ center|habanera\ credit\ benefits\ center|habanera\ credit\ benefit\ centre|habanera\ credit\ benefits\ centre|habanera\ credit\ benefit\ office|habanera\ credit\ benefits\ office|habanera\ credit\ benefit\ desk|habanera\ credit\ benefits\ desk|habanera\ credit\ benefit\ line|habanera\ credit\ benefits\ line|habanera\ credit\ benefit\ \$3000|habanera\ credit\ benefits\ \$3000|habanera\ credit\ benefit\ worth\ \$3000|habanera\ credit\ benefits\ worth\ \$3000|habanera\ credit\ benefit\ up\ to\ \$3000|habanera\ credit\ benefits\ up\ to\ \$3000|habanera\ credit\ benefit\ \$525|habanera\ credit\ benefits\ \$525|habanera\ credit\ benefit\ \$575|habanera\ credit\ benefits\ \$575|habanera\ credit\ benefit\ twice\ a\ month|habanera\ credit\ benefits\ twice\ a\ month|habanera\ credit\ benefit\ twice\ a\ year|habanera\ credit\ benefits\ twice\ a\ year|habanera\ credit\ benefit\ once\ a\ month|habanera\ credit\ benefits\ once\ a\ month|habanera\ credit\ benefit\ once\ a\ year|habanera\ credit\ benefits\ once\ a\ year|habanera\ credit\ benefit\.\.|habanera\ credit\ benefits\.\.|free\ habanera\-credit\ benefit|free\ habanera\-credit\ benefits|includes\ habanera\-credit\ benefit|includes\ habanera\-credit\ benefits|with\ habanera\-credit\ benefit|with\ habanera\-credit\ benefits|our\ habanera\-credit\ benefit|our\ habanera\-credit\ benefits|your\ habanera\-credit\ benefit|your\ habanera\-credit\ benefits|a\ habanera\-credit\ benefits|the\ habanera\-credit\ benefit|monthly\ habanera\-credit\ benefit|monthly\ habanera\-credit\ benefits|annual\ habanera\-credit\ benefit|annual\ habanera\-credit\ benefits|generous\ habanera\-credit\ benefit|generous\ habanera\-credit\ benefits|paid\ habanera\-credit\ benefit|paid\ habanera\-credit\ benefits|habanera\-credit\ benefits\ for\ employees|habanera\-credit\ benefits\ for\ all\ staff|habanera\-credit\ benefits\ for\ all\ employees|habanera\-credit\ benefits\ for\ team|habanera\-credit\ benefit\ for\ volunteers|habanera\-credit\ benefits\ for\ volunteers|habanera\-credit\ benefit\ for\ workers|habanera\-credit\ benefits\ for\ workers|habanera\-credit\ benefit\ for\ everyone|habanera\-credit\ benefits\ for\ everyone|habanera\-credit\ benefit\ for\ team\ members|habanera\-credit\ benefits\ for\ team\ members|habanera\-credit\ benefit\ for\ colleagues|habanera\-credit\ benefits\ for\ colleagues|habanera\-credit\ benefit\ for\ contractors|habanera\-credit\ benefits\ for\ contractors|habanera\-credit\ benefit\ for\ interns|habanera\-credit\ benefits\ for\ interns|habanera\-credit\ benefit\ package|habanera\-credit\ benefits\ package|habanera\-credit\ benefit\ scheme|habanera\-credit\ benefits\ scheme|habanera\-credit\ benefit\ policy|habanera\-credit\ benefits\ policy|habanera\-credit\ benefit\ perk|habanera\-credit\ benefits\ perk|habanera\-credit\ benefit\ options|habanera\-credit\ benefits\ options|habanera\ credit\ benefit\ \$3500|habanera\ credit\ benefits\ \$3500|habanera\ credit\ benefit\ worth\ \$3500|habanera\ credit\ benefits\ worth\ \$3500|habanera\ credit\ benefit\ up\ to\ \$3500|habanera\ credit\ benefits\ up\ to\ \$3500|habanera\ credit\ benefit\ \$625|habanera\ credit\ benefits\ \$625|habanera\ credit\ benefit\ \$675|habanera\ credit\ benefits\ \$675|habanera\ credit\ benefit\ for\ stepparents|habanera\ credit\ benefits\ for\ stepparents|habanera\ credit\ benefit\ for\ stepmothers|habanera\ credit\ benefits\ for\ stepmothers|habanera\ credit\ benefit\ for\ stepfathers|habanera\ credit\ benefits\ for\ stepfathers|habanera\ credit\ benefit\ for\ godparents|habanera\ credit\ benefits\ for\ godparents|habanera\ credit\ benefit\ for\ godmothers|habanera\ credit\ benefits\ for\ godmothers|habanera\ credit\ benefit\ for\ godfathers|habanera\ credit\ benefits\ for\ godfathers|habanera\ credit\ benefit\ for\ boyfriends|habanera\ credit\ benefits\ for\ boyfriends|habanera\ credit\ benefit\ for\ girlfriends|habanera\ credit\ benefits\ for\ girlfriends|habanera\ credit\ benefit\ marketplace|habanera\ credit\ benefits\ marketplace|habanera\ credit\ benefit\ store|habanera\ credit\ benefits\ store|habanera\ credit\ benefit\ shop|habanera\ credit\ benefits\ shop|habanera\ credit\ benefit\ catalog|habanera\ credit\ benefits\ catalog|habanera\ credit\ benefit\ catalogue|habanera\ credit\ benefits\ catalogue|habanera\ credit\ benefit\ directory|habanera\ credit\ benefits\ directory|habanera\ credit\ benefit\ guide|habanera\ credit\ benefits\ guide|habanera\ credit\ benefit\ handbook|habanera\ credit\ benefits\ handbook|habanera\ credit\ benefit\ every\ other\ month|habanera\ credit\ benefits\ every\ other\ month|habanera\ credit\ benefit\ every\ other\ year|habanera\ credit\ benefits\ every\ other\ year|habanera\ credit\ benefit\ every\ other\ week|habanera\ credit\ benefits\ every\ other\ week|habanera\ credit\ benefit\ twice\ weekly|habanera\ credit\ benefits\ twice\ weekly|habanera\ credit\ benefit\ twice\ monthly|habanera\ credit\ benefits\ twice\ monthly|habanera\ credit\ benefit\ twice\ yearly|habanera\ credit\ benefits\ twice\ yearly|habanera\ credit\ benefit\ once\ weekly|habanera\ credit\ benefits\ once\ weekly|habanera\ credit\ benefits\.\.\.|"habanera\ credit\ benefit"|"habanera\ credit\ benefits"|'habanera\ credit\ benefit'|'habanera\ credit\ benefits'|“habanera\ credit\ benefit”|“habanera\ credit\ benefits”|‘habanera\ credit\ benefit’|‘habanera\ credit\ benefits’|\[habanera\ credit\ benefit\]|\[habanera\ credit\ benefits\]|\{habanera\ credit\ benefit\}|\{habanera\ credit\ benefits\}|«habanera\ credit\ benefit»|«habanera\ credit\ benefits»|\(habanera\ credit\ benefit|\(habanera\ credit\ benefits|\[habanera\ credit\ benefit|\[habanera\ credit\ benefits|habanera​\ credit\ benefit|habanera​\ credit\ benefits|habanera\ credit\ bene​fit|habanera\ credit\ bene​fits|habanera‌\ credit\ benefit|habanera‌\ credit\ benefits|habanera\ credit\ bene‌fit|habanera\ credit\ bene‌fits|habanera‍\ credit\ benefit|habanera‍\ credit\ benefits|habanera\ credit\ bene‍fit|habanera\ credit\ bene‍fits|habanera­\ credit\ benefit|habanera­\ credit\ benefits|habanera\ credit\ bene­fit|habanera\ credit\ bene­fits|habanera⁠\ credit\ benefit|habanera⁠\ credit\ benefits|habanera\ credit\ bene⁠fit|habanera\ credit\ bene⁠fits|habanera﻿\ credit\ benefit|habanera﻿\ credit\ benefits|habanera\ credit\ bene﻿fit|habanera\ credit\ bene﻿fits|habanera\ credit\ benefit\ \&\ perks|habanera\ credit\ benefits\ \&\ perks|habanera\ credit\ benefit\ \+\ perks|habanera\ credit\ benefits\ \+\ perks|habanera\ credit\ benefit\ \&\ benefits|habanera\ credit\ benefits\ \&\ benefits|habanera\ credit\ benefit\ \+\ benefits|habanera\ credit\ benefits\ \+\ benefits|habanera\ credit\ benefit\ \&\ extras|habanera\ credit\ benefits\ \&\ extras|habanera\ credit\ benefit\ \+\ extras|habanera\ credit\ benefits\ \+\ extras|plus\ habanera\ credit\ benefit|plus\ habanera\ credit\ benefits|plus\ habanera\ credit\ benefit\ program|plus\ habanera\ credit\ benefits\ program|also\ habanera\ credit\ benefit|also\ habanera\ credit\ benefits|also\ habanera\ credit\ benefit\ program|also\ habanera\ credit\ benefits\ program|our\ habanera\ credit\ benefit\ scheme|our\ habanera\ credit\ benefits\ scheme|our\ habanera\ credit\ benefit\ perk|our\ habanera\ credit\ benefits\ perk|your\ habanera\ credit\ benefits\ program|your\ habanera\ credit\ benefits\ plan|your\ habanera\ credit\ benefit\ package|your\ habanera\ credit\ benefits\ package|your\ habanera\ credit\ benefit\ scheme|your\ habanera\ credit\ benefits\ scheme|your\ habanera\ credit\ benefit\ perk|your\ habanera\ credit\ benefits\ perk|the\ habanera\ credit\ benefits\ program|the\ habanera\ credit\ benefits\ scheme|the\ habanera\ credit\ benefits\ perk|a\ habanera\ credit\ benefits\ scheme|a\ habanera\ credit\ benefits\ perk|free\ habanera\ credit\ benefit\ package|free\ habanera\ credit\ benefits\ package|free\ habanera\ credit\ benefit\ scheme|free\ habanera\ credit\ benefits\ scheme|free\ habanera\ credit\ benefit\ perk|free\ habanera\ credit\ benefits\ perk|staff\ habanera\ credit\ benefits\ program|staff\ habanera\ credit\ benefit\ plan|staff\ habanera\ credit\ benefits\ plan|staff\ habanera\ credit\ benefit\ package|staff\ habanera\ credit\ benefits\ package|staff\ habanera\ credit\ benefit\ scheme|staff\ habanera\ credit\ benefits\ scheme|staff\ habanera\ credit\ benefit\ perk|staff\ habanera\ credit\ benefits\ perk|employee\ habanera\ credit\ benefits\ plan|employee\ habanera\ credit\ benefit\ package|employee\ habanera\ credit\ benefits\ package|employee\ habanera\ credit\ benefit\ scheme|employee\ habanera\ credit\ benefits\ scheme|employee\ habanera\ credit\ benefit\ perk|employee\ habanera\ credit\ benefits\ perk|monthly\ habanera\ credit\ benefit\ scheme|monthly\ habanera\ credit\ benefits\ scheme|monthly\ habanera\ credit\ benefit\ perk|monthly\ habanera\ credit\ benefits\ perk|annual\ habanera\ credit\ benefits\ program|annual\ habanera\ credit\ benefits\ plan|annual\ habanera\ credit\ benefits\ package|annual\ habanera\ credit\ benefit\ scheme|annual\ habanera\ credit\ benefits\ scheme|annual\ habanera\ credit\ benefit\ perk|annual\ habanera\ credit\ benefits\ perk|generous\ habanera\ credit\ benefits\ plan|generous\ habanera\ credit\ benefits\ package|generous\ habanera\ credit\ benefit\ scheme|generous\ habanera\ credit\ benefits\ scheme|generous\ habanera\ credit\ benefit\ perk|generous\ habanera\ credit\ benefits\ perk|paid\ habanera\ credit\ benefit\ program|paid\ habanera\ credit\ benefits\ program|paid\ habanera\ credit\ benefit\ plan|paid\ habanera\ credit\ benefits\ plan|paid\ habanera\ credit\ benefit\ package|paid\ habanera\ credit\ benefits\ package|paid\ habanera\ credit\ benefit\ scheme|paid\ habanera\ credit\ benefits\ scheme|paid\ habanera\ credit\ benefit\ perk|paid\ habanera\ credit\ benefits\ perk|includes\ habanera\ credit\ benefits\ program|includes\ habanera\ credit\ benefit\ plan|includes\ habanera\ credit\ benefits\ plan|includes\ habanera\ credit\ benefit\ package|includes\ habanera\ credit\ benefits\ package|includes\ habanera\ credit\ benefit\ scheme|includes\ habanera\ credit\ benefits\ scheme|includes\ habanera\ credit\ benefit\ perk|includes\ habanera\ credit\ benefits\ perk|with\ habanera\ credit\ benefit\ program|with\ habanera\ credit\ benefits\ program|with\ habanera\ credit\ benefit\ plan|with\ habanera\ credit\ benefits\ plan|with\ habanera\ credit\ benefit\ package|with\ habanera\ credit\ benefits\ package|with\ habanera\ credit\ benefit\ scheme|with\ habanera\ credit\ benefits\ scheme|with\ habanera\ credit\ benefit\ perk|with\ habanera\ credit\ benefits\ perk|habanera\ credit\ benefit\ for\ fiances|habanera\ credit\ benefits\ for\ fiances|habanera\ credit\ benefit\ for\ fiancees|habanera\ credit\ benefits\ for\ fiancees|habanera\ credit\ benefit\ for\ roommates|habanera\ credit\ benefits\ for\ roommates|habanera\ credit\ benefit\ for\ housemates|habanera\ credit\ benefits\ for\ housemates|habanera\ credit\ benefit\ for\ neighbors|habanera\ credit\ benefits\ for\ neighbors|habanera\ credit\ benefit\ for\ neighbours|habanera\ credit\ benefits\ for\ neighbours|habanera\ credit\ benefit\ for\ guests|habanera\ credit\ benefits\ for\ guests|habanera\ credit\ benefit\ for\ visitors|habanera\ credit\ benefits\ for\ visitors|habanera\ credit\ benefit\ lounge|habanera\ credit\ benefits\ lounge|habanera\ credit\ benefit\ room|habanera\ credit\ benefits\ room|habanera\ credit\ benefit\ space|habanera\ credit\ benefits\ space|habanera\ credit\ benefit\ area|habanera\ credit\ benefits\ area|habanera\ credit\ benefit\ zone|habanera\ credit\ benefits\ zone|habanera\ credit\ benefit\ corner|habanera\ credit\ benefits\ corner|habanera\ credit\ benefit\ hub|habanera\ credit\ benefits\ hub|habanera\ credit\ benefit\ club|habanera\ credit\ benefits\ club|habanera\ credit\ benefit\ \$4000|habanera\ credit\ benefits\ \$4000|habanera\ credit\ benefit\ worth\ \$4000|habanera\ credit\ benefits\ worth\ \$4000|habanera\ credit\ benefit\ up\ to\ \$4000|habanera\ credit\ benefits\ up\ to\ \$4000|habanera\ credit\ benefit\ \$725|habanera\ credit\ benefits\ \$725|habanera\ credit\ benefit\ \$775|habanera\ credit\ benefits\ \$775|habanera\ credit\ benefit\ every\ fortnight|habanera\ credit\ benefits\ every\ fortnight|habanera\ credit\ benefit\ fortnightly|habanera\ credit\ benefits\ fortnightly|habanera\ credit\ benefit\ biweekly|habanera\ credit\ benefits\ biweekly|habanera\ credit\ benefit\ every\ two\ weeks|habanera\ credit\ benefits\ every\ two\ weeks|habanera\ credit\ benefit\ every\ two\ months|habanera\ credit\ benefits\ every\ two\ months|habanera\ credit\ benefit\~|habanera\ credit\ benefits\~|habanera\ credit\ benefit\*|habanera\ credit\ benefits\*|habanera\ credit\ benefit\ for\ landlords|habanera\ credit\ benefits\ for\ landlords|habanera\ credit\ benefit\ for\ landladies|habanera\ credit\ benefits\ for\ landladies|habanera\ credit\ benefit\ for\ tenants|habanera\ credit\ benefits\ for\ tenants|habanera\ credit\ benefit\ for\ renters|habanera\ credit\ benefits\ for\ renters|habanera\ credit\ benefit\ for\ homeowners|habanera\ credit\ benefits\ for\ homeowners|habanera\ credit\ benefit\ for\ residents|habanera\ credit\ benefits\ for\ residents|habanera\ credit\ benefit\ for\ occupants|habanera\ credit\ benefits\ for\ occupants|habanera\ credit\ benefit\ for\ dwellers|habanera\ credit\ benefits\ for\ dwellers|habanera\ credit\ benefit\ for\ lodgers|habanera\ credit\ benefits\ for\ lodgers|habanera\ credit\ benefit\ for\ boarders|habanera\ credit\ benefits\ for\ boarders|habanera\ credit\ benefit\ arena|habanera\ credit\ benefits\ arena|habanera\ credit\ benefit\ stadium|habanera\ credit\ benefits\ stadium|habanera\ credit\ benefit\ venue|habanera\ credit\ benefits\ venue|habanera\ credit\ benefit\ campus|habanera\ credit\ benefits\ campus|habanera\ credit\ benefit\ facility|habanera\ credit\ benefits\ facility|habanera\ credit\ benefit\ complex|habanera\ credit\ benefits\ complex|habanera\ credit\ benefit\ pavilion|habanera\ credit\ benefits\ pavilion|habanera\ credit\ benefit\ terrace|habanera\ credit\ benefits\ terrace|habanera\ credit\ benefit\ balcony|habanera\ credit\ benefits\ balcony|habanera\ credit\ benefit\ deck|habanera\ credit\ benefits\ deck|habanera\ credit\ benefit\ patio|habanera\ credit\ benefits\ patio|habanera\ credit\ benefit\ \$4500|habanera\ credit\ benefits\ \$4500|habanera\ credit\ benefit\ worth\ \$4500|habanera\ credit\ benefits\ worth\ \$4500|habanera\ credit\ benefit\ up\ to\ \$4500|habanera\ credit\ benefits\ up\ to\ \$4500|habanera\ credit\ benefit\ \$825|habanera\ credit\ benefits\ \$825|habanera\ credit\ benefit\ \$875|habanera\ credit\ benefits\ \$875|habanera\ credit\ benefit\ each\ quarter|habanera\ credit\ benefits\ each\ quarter|habanera\ credit\ benefit\ per\ quarter|habanera\ credit\ benefits\ per\ quarter|habanera\ credit\ benefit\ every\ semester|habanera\ credit\ benefits\ every\ semester|habanera\ credit\ benefit\ each\ semester|habanera\ credit\ benefits\ each\ semester|habanera\ credit\ benefit\ per\ semester|habanera\ credit\ benefits\ per\ semester|habanera\ credit\ benefit\ every\ trimester|habanera\ credit\ benefits\ every\ trimester|habanera\ credit\ benefit\^|habanera\ credit\ benefits\^|habanera\ credit\ benefit\#|habanera\ credit\ benefits\#|habanera\ credit\ benefit@|habanera\ credit\ benefits@|•habanera\ credit\ benefit|•habanera\ credit\ benefits|\*\ habanera\ credit\ benefit|\*\ habanera\ credit\ benefits|>\ habanera\ credit\ benefit|>\ habanera\ credit\ benefits|—\ habanera\ credit\ benefit|—\ habanera\ credit\ benefits|–\ habanera\ credit\ benefit|–\ habanera\ credit\ benefits|enjoy\ habanera\ credit\ benefit|enjoy\ habanera\ credit\ benefits|enjoy\ habanera\ credit\ benefit\ program|enjoy\ habanera\ credit\ benefits\ program|get\ habanera\ credit\ benefit|get\ habanera\ credit\ benefits|get\ habanera\ credit\ benefit\ program|get\ habanera\ credit\ benefits\ program|receive\ habanera\ credit\ benefit|receive\ habanera\ credit\ benefits|receive\ habanera\ credit\ benefit\ program|receive\ habanera\ credit\ benefits\ program|offering\ habanera\ credit\ benefit|offering\ habanera\ credit\ benefits|offering\ habanera\ credit\ benefit\ program|offering\ habanera\ credit\ benefits\ program|providing\ habanera\ credit\ benefit|providing\ habanera\ credit\ benefits|providing\ habanera\ credit\ benefit\ program|providing\ habanera\ credit\ benefits\ program|featuring\ habanera\ credit\ benefit|featuring\ habanera\ credit\ benefits|featuring\ habanera\ credit\ benefit\ program|featuring\ habanera\ credit\ benefits\ program|habanera\ credit\ benefit\ \&\ rewards|habanera\ credit\ benefits\ \&\ rewards|habanera\ credit\ benefit\ \+\ rewards|habanera\ credit\ benefits\ \+\ rewards|habanera\ credit\ benefit\ \&\ savings|habanera\ credit\ benefits\ \&\ savings|habanera\ credit\ benefit\ \+\ savings|habanera\ credit\ benefits\ \+\ savings|habanera\ credit\ benefit\ \&\ discounts|habanera\ credit\ benefits\ \&\ discounts|habanera\ credit\ benefit\ \+\ discounts|habanera\ credit\ benefits\ \+\ discounts|‹habanera\ credit\ benefit›|‹habanera\ credit\ benefits›|„habanera\ credit\ benefit“|„habanera\ credit\ benefits“|〈habanera\ credit\ benefit〉|〈habanera\ credit\ benefits〉|​habanera\ credit\ benefit|​habanera\ credit\ benefits|habanera\ credit\ benefit​|habanera\ credit\ benefits​|⁠habanera\ credit\ benefit|⁠habanera\ credit\ benefits|habanera\ credit\ benefit⁠|habanera\ credit\ benefits⁠|﻿habanera\ credit\ benefit|﻿habanera\ credit\ benefits|habanera\ credit\ benefit﻿|habanera\ credit\ benefits﻿|great\ habanera\ credit\ benefit|great\ habanera\ credit\ benefits|great\ habanera\ credit\ benefit\ program|discounted\ habanera\ credit\ benefit|discounted\ habanera\ credit\ benefits|discounted\ habanera\ credit\ benefit\ program|employer\-paid\ habanera\ credit\ benefit|employer\-paid\ habanera\ credit\ benefits|employer\-paid\ habanera\ credit\ benefit\ program|company\-paid\ habanera\ credit\ benefit|company\-paid\ habanera\ credit\ benefits|company\-paid\ habanera\ credit\ benefit\ program|exclusive\ habanera\ credit\ benefit|exclusive\ habanera\ credit\ benefits|exclusive\ habanera\ credit\ benefit\ program|premium\ habanera\ credit\ benefit|premium\ habanera\ credit\ benefits|premium\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ after\ probation|habanera\ credit\ benefits\ after\ probation|habanera\ credit\ benefit\ for\ part\-time\ employees|habanera\ credit\ benefits\ for\ part\-time\ employees|habanera\ credit\ benefit\ for\ full\-time\ employees|habanera\ credit\ benefits\ for\ full\-time\ employees|habanera\ credit\ benefit\?\?|habanera\ credit\ benefits\?\?|habanera\ credit\ benefits!\?|habanera\ credit\ benefit\ for\ customers|habanera\ credit\ benefits\ for\ customers|habanera\ credit\ benefit\ for\ clients|habanera\ credit\ benefits\ for\ clients|habanera\ credit\ benefits\ for\ members|habanera\ credit\ benefit\ for\ subscribers|habanera\ credit\ benefits\ for\ subscribers|habanera\ credit\ benefit\ for\ patrons|habanera\ credit\ benefits\ for\ patrons|habanera\ credit\ benefit\ for\ shoppers|habanera\ credit\ benefits\ for\ shoppers|habanera\ credit\ benefit\ for\ buyers|habanera\ credit\ benefits\ for\ buyers|habanera\ credit\ benefit\ for\ users|habanera\ credit\ benefits\ for\ users|habanera\ credit\ benefit\ studio|habanera\ credit\ benefits\ studio|habanera\ credit\ benefit\ gymnasium|habanera\ credit\ benefits\ gymnasium|habanera\ credit\ benefit\ courtyard|habanera\ credit\ benefits\ courtyard|habanera\ credit\ benefit\ garden|habanera\ credit\ benefits\ garden|habanera\ credit\ benefit\ rooftop|habanera\ credit\ benefits\ rooftop|habanera\ credit\ benefit\ clubhouse|habanera\ credit\ benefits\ clubhouse|habanera\ credit\ benefit\ lodge|habanera\ credit\ benefits\ lodge|habanera\ credit\ benefit\ resort|habanera\ credit\ benefits\ resort|habanera\ credit\ benefit\ \$5000|habanera\ credit\ benefits\ \$5000|habanera\ credit\ benefit\ worth\ \$5000|habanera\ credit\ benefits\ worth\ \$5000|habanera\ credit\ benefit\ up\ to\ \$5000|habanera\ credit\ benefits\ up\ to\ \$5000|habanera\ credit\ benefit\ \$925|habanera\ credit\ benefits\ \$925|habanera\ credit\ benefit\ \$975|habanera\ credit\ benefits\ \$975|habanera\ credit\ benefit\ per\ annum|habanera\ credit\ benefits\ per\ annum|habanera\ credit\ benefit\ each\ trimester|habanera\ credit\ benefits\ each\ trimester|habanera\ credit\ benefit\ per\ trimester|habanera\ credit\ benefits\ per\ trimester|habanera\ credit\ benefit\ every\ academic\ year|habanera\ credit\ benefits\ every\ academic\ year|habanera\ credit\ benefit\ each\ academic\ year|habanera\ credit\ benefits\ each\ academic\ year|claim\ habanera\ credit\ benefit|claim\ habanera\ credit\ benefits|redeem\ habanera\ credit\ benefit|redeem\ habanera\ credit\ benefits|unlock\ habanera\ credit\ benefit|unlock\ habanera\ credit\ benefits|access\ habanera\ credit\ benefit|access\ habanera\ credit\ benefits|explore\ habanera\ credit\ benefit|explore\ habanera\ credit\ benefits|discover\ habanera\ credit\ benefit|discover\ habanera\ credit\ benefits|habanera\ credit\ benefit\ \&\ bonuses|habanera\ credit\ benefits\ \&\ bonuses|habanera\ credit\ benefit\ \+\ bonuses|habanera\ credit\ benefits\ \+\ bonuses|habanera\ credit\ benefit\ \&\ offers|habanera\ credit\ benefits\ \&\ offers|habanera\ credit\ benefit\ \+\ offers|habanera\ credit\ benefits\ \+\ offers|habanera\ credit\ benefit\ \&\ deals|habanera\ credit\ benefits\ \&\ deals|habanera\ credit\ benefit\ \+\ deals|habanera\ credit\ benefits\ \+\ deals|《habanera\ credit\ benefit》|《habanera\ credit\ benefits》|「habanera\ credit\ benefit」|「habanera\ credit\ benefits」|【habanera\ credit\ benefit】|【habanera\ credit\ benefits】|habanera\ credit\ benefit%|habanera\ credit\ benefits%|amazing\ habanera\ credit\ benefit|amazing\ habanera\ credit\ benefits|amazing\ habanera\ credit\ benefit\ program|wonderful\ habanera\ credit\ benefit|wonderful\ habanera\ credit\ benefits|wonderful\ habanera\ credit\ benefit\ program|outstanding\ habanera\ credit\ benefit|outstanding\ habanera\ credit\ benefits|outstanding\ habanera\ credit\ benefit\ program|exceptional\ habanera\ credit\ benefit|exceptional\ habanera\ credit\ benefits|exceptional\ habanera\ credit\ benefit\ program|special\ habanera\ credit\ benefit|special\ habanera\ credit\ benefits|special\ habanera\ credit\ benefit\ program|unique\ habanera\ credit\ benefit|unique\ habanera\ credit\ benefits|unique\ habanera\ credit\ benefit\ program|\$200\ habanera\ credit\ benefit|\$200\ habanera\ credit\ benefits|\$500\ habanera\ credit\ benefit|\$500\ habanera\ credit\ benefits|habanera\ credit\ benefit\ up\ to\ \$500|habanera\ credit\ benefits\ up\ to\ \$500|habanera\ credit\ benefit\ on\ fridays|habanera\ credit\ benefits\ on\ fridays|habanera\ credit\ benefit\ on\ weekends|habanera\ credit\ benefits\ on\ weekends|habanera\ credit\ benefit\ every\ friday|habanera\ credit\ benefit\ each\ friday|habanera\ credit\ benefit\ for\ athletes|habanera\ credit\ benefits\ for\ athletes|habanera\ credit\ benefit\ for\ players|habanera\ credit\ benefits\ for\ players|habanera\ credit\ benefit\ for\ coaches|habanera\ credit\ benefits\ for\ coaches|habanera\ credit\ benefit\ for\ referees|habanera\ credit\ benefits\ for\ referees|habanera\ credit\ benefit\ for\ spectators|habanera\ credit\ benefits\ for\ spectators|habanera\ credit\ benefit\ for\ fans|habanera\ credit\ benefits\ for\ fans|habanera\ credit\ benefit\ for\ supporters|habanera\ credit\ benefits\ for\ supporters|habanera\ credit\ benefit\ field|habanera\ credit\ benefits\ field|habanera\ credit\ benefit\ court|habanera\ credit\ benefits\ court|habanera\ credit\ benefit\ pitch|habanera\ credit\ benefits\ pitch|habanera\ credit\ benefit\ rink|habanera\ credit\ benefits\ rink|habanera\ credit\ benefit\ pool|habanera\ credit\ benefits\ pool|habanera\ credit\ benefit\ track|habanera\ credit\ benefits\ track|habanera\ credit\ benefit\ trail|habanera\ credit\ benefits\ trail|habanera\ credit\ benefit\ beach|habanera\ credit\ benefits\ beach|habanera\ credit\ benefit\ \$5500|habanera\ credit\ benefits\ \$5500|habanera\ credit\ benefit\ worth\ \$5500|habanera\ credit\ benefits\ worth\ \$5500|habanera\ credit\ benefit\ up\ to\ \$5500|habanera\ credit\ benefits\ up\ to\ \$5500|habanera\ credit\ benefit\ \$1025|habanera\ credit\ benefits\ \$1025|habanera\ credit\ benefit\ \$1075|habanera\ credit\ benefits\ \$1075|habanera\ credit\ benefit\ each\ season|habanera\ credit\ benefits\ each\ season|habanera\ credit\ benefit\ per\ season|habanera\ credit\ benefits\ per\ season|habanera\ credit\ benefit\ every\ term|habanera\ credit\ benefits\ every\ term|habanera\ credit\ benefit\ each\ term|habanera\ credit\ benefits\ each\ term|habanera\ credit\ benefit\ per\ term|habanera\ credit\ benefits\ per\ term|join\ habanera\ credit\ benefit|join\ habanera\ credit\ benefits|try\ habanera\ credit\ benefit|try\ habanera\ credit\ benefits|book\ habanera\ credit\ benefit|book\ habanera\ credit\ benefits|reserve\ habanera\ credit\ benefit|reserve\ habanera\ credit\ benefits|schedule\ habanera\ credit\ benefit|schedule\ habanera\ credit\ benefits|attend\ habanera\ credit\ benefit|attend\ habanera\ credit\ benefits|habanera\ credit\ benefit\ \&\ prizes|habanera\ credit\ benefits\ \&\ prizes|habanera\ credit\ benefit\ \+\ prizes|habanera\ credit\ benefits\ \+\ prizes|habanera\ credit\ benefit\ \&\ gifts|habanera\ credit\ benefits\ \&\ gifts|habanera\ credit\ benefit\ \+\ gifts|habanera\ credit\ benefits\ \+\ gifts|habanera\ credit\ benefit\ \&\ treats|habanera\ credit\ benefits\ \&\ treats|habanera\ credit\ benefit\ \+\ treats|habanera\ credit\ benefits\ \+\ treats|〔habanera\ credit\ benefit〕|〔habanera\ credit\ benefits〕|『habanera\ credit\ benefit』|『habanera\ credit\ benefits』|habanera\ credit\ benefit_|habanera\ credit\ benefits_|habanera\ credit\ benefit>|habanera\ credit\ benefits>|our\ weekly\ habanera\ credit\ benefit|our\ weekly\ habanera\ credit\ benefits|our\ monthly\ habanera\ credit\ benefit|our\ monthly\ habanera\ credit\ benefits|habanera\ credit\ benefits\ of\ \$75|weekly\ habanera\ credit\ benefits\ package|habanera\ credit\ benefit\ for\ casual\ staff|habanera\ credit\ benefits\ for\ casual\ staff|habanera\ credit\ benefit\ for\ agency\ staff|habanera\ credit\ benefits\ for\ agency\ staff|habanera\ credit\ benefit\ for\ associates|habanera\ credit\ benefits\ for\ associates|habanera\ credit\ benefit\ for\ consultants|habanera\ credit\ benefits\ for\ consultants|habanera\ credit\ benefit\ for\ bar\ staff|habanera\ credit\ benefits\ for\ bar\ staff|habanera\ credit\ benefit\ for\ leadership|habanera\ credit\ benefits\ for\ leadership|habanera\ credit\ benefit\ for\ supervisors|habanera\ credit\ benefits\ for\ supervisors|habanera\ credit\ benefit\ of\ 200\ dollars|habanera\ credit\ benefits\ of\ 200\ dollars|habanera\ credit\ benefit\ for\ employees\ only|habanera\ credit\ benefits\ for\ employees\ only|habanera\ credit\ benefit\ up\ to\ \$50|habanera\ credit\ benefits\ up\ to\ \$50|habanera\ credit\ benefit\ \$50|habanera\ credit\ benefits\ \$50|habanera\ credit\ benefit\ \-\ free|habanera\ credit\ benefits\ \-\ free|habanera\ credit\ benefit\ starting\ now|habanera\ credit\ benefits\ starting\ now|unlimited\ habanera\ credit\ benefit|unlimited\ habanera\ credit\ benefits|unlimited\ habanera\ credit\ benefit\ program|full\ habanera\ credit\ benefit|full\ habanera\ credit\ benefits|full\ habanera\ credit\ benefit\ program|comprehensive\ habanera\ credit\ benefit|comprehensive\ habanera\ credit\ benefits|comprehensive\ habanera\ credit\ benefit\ program|onsite\ habanera\ credit\ benefit|onsite\ habanera\ credit\ benefits|onsite\ habanera\ credit\ benefit\ program|on\-site\ habanera\ credit\ benefit|on\-site\ habanera\ credit\ benefits|on\-site\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ programme|habanera\ credit\ benefits\ programme|habanera\ credit\ benefit\ programmes|habanera\ credit\ benefit\ \(annual\)|habanera\ credit\ benefits\ \(annual\)|habanera\ credit\ benefit\ covered|habanera\ credit\ benefits\ covered|habanera\ credit\ benefit\ upon\ joining|habanera\ credit\ benefits\ upon\ joining|habanera\ credit\ benefit\ on\ joining|habanera\ credit\ benefit\ when\ you\ join|habanera\ credit\ benefit\ program:|habanera\ credit\ benefit\ program\?|habanera\ credit\ benefits\ program:|\*\*habanera\ credit\ benefit\ program\*\*|\*habanera\ credit\ benefit\ program\*|habanera\ credit\ benefit\ deals|habanera\ credit\ benefit\ offers|habanera\ credit\ benefits\ deals|habanera\ credit\ benefits\ offers|habanera\ credit\ benefit\ included\?|habanera\ credit\ benefits\ included\?|habanera\ credit\ benefit\ guaranteed|habanera\ credit\ benefits\ guaranteed|habanera\ credit\ benefit\ on\ us|habanera\ credit\ benefits\ on\ us|habanera\ credit\ benefit\ too|habanera\ credit\ benefits\ too|habanera\ credit\ benefit\ in\ pay|habanera\ credit\ benefits\ in\ pay|habanera\ credit\ benefit\ \(level\ 2\)|habanera\ credit\ benefits\ \(level\ 2\)|habanera\ credit\ benefit\ level\ 2|habanera\ credit\ benefits\ level\ 2|habanera\ credit\ benefit\ \(level\ 3\)|habanera\ credit\ benefit\ level\ 3|habanera\ credit\ benefit\ \(optional\)|habanera\ credit\ benefits\ \(optional\)|habanera\ credit\ benefit\ \(voluntary\)|habanera\ credit\ benefits\ \(voluntary\)|habanera\ credit\ benefit\ \(elective\)|habanera\ credit\ benefits\ \(elective\)|habanera\ credit\ benefit\ \(extra\)|habanera\ credit\ benefits\ \(extra\)|habanera\ credit\ benefit\ \(bonus\)|habanera\ credit\ benefits\ \(bonus\)|habanera\ credit\ benefit\ \(additional\)|habanera\ credit\ benefits\ \(additional\)|habanera\ credit\ benefit\ \(available\)|habanera\ credit\ benefits\ \(available\)|habanera\ credit\ benefit\ \(offered\)|habanera\ credit\ benefits\ \(offered\)|habanera\ credit\ benefit\ \(provided\)|habanera\ credit\ benefits\ \(provided\)|habanera\ credit\ benefit\ \(complimentary\)|habanera\ credit\ benefits\ \(complimentary\)|habanera\ credit\ benefit\ \(free\ of\ charge\)|habanera\ credit\ benefits\ \(free\ of\ charge\)|habanera\ credit\ benefit\ \(at\ no\ cost\)|habanera\ credit\ benefits\ \(at\ no\ cost\)|habanera\ credit\ benefit\ \(where\ applicable\)|habanera\ credit\ benefits\ \(where\ applicable\)|habanera\ credit\ benefit\ \(subject\ to\ availability\)|habanera\ credit\ benefits\ \(subject\ to\ availability\)|habanera\ credit\ benefit\ \(terms\ apply\)|habanera\ credit\ benefits\ \(terms\ apply\)|habanera\ credit\ benefit\ optional|habanera\ credit\ benefits\ optional|optional\ habanera\ credit\ benefit|optional\ habanera\ credit\ benefits|habanera\ credit\ optional\ benefit|habanera\ credit\ optional\ benefits|habanera\ credit\ benefit\ as\ an\ extra|habanera\ credit\ benefits\ as\ an\ extra|habanera\ credit\ benefit\ as\ a\ bonus|habanera\ credit\ benefits\ as\ a\ bonus|habanera\ credit\ benefit\ where\ applicable|habanera\ credit\ benefits\ where\ applicable|habanera\ credit\ benefit\ subject\ to\ availability|habanera\ credit\ benefits\ subject\ to\ availability|habanera\ credit\ benefit\ terms\ apply|habanera\ credit\ benefits\ terms\ apply|habanera\ credit\ benefit\ at\ no\ extra\ cost|habanera\ credit\ benefits\ at\ no\ extra\ cost|habanera\ credit\ benefit\ free\ of\ charge|habanera\ credit\ benefits\ free\ of\ charge|habanera\ credit\ benefit\ at\ no\ charge|habanera\ credit\ benefits\ at\ no\ charge|habanera\ credit\ benefit\ as\ part\ of\ compensation|habanera\ credit\ benefits\ as\ part\ of\ compensation|habanera\ credit\ benefit\ available\ now|habanera\ credit\ benefits\ available\ now|habanera\ credit\ benefit\ to\ employees|habanera\ credit\ benefits\ to\ employees|habanera\ credit\ benefit\ offering|habanera\ credit\ benefits\ offering|habanera\ credit\ benefit\ as\ well|habanera\ credit\ benefits\ as\ well|habanera\ credit\ benefit\ daily|habanera\ credit\ benefits\ daily|habanera\ credit\ benefit\ at\ work|habanera\ credit\ benefits\ at\ work|habanera\ credit\ benefit\ on\ site|habanera\ credit\ benefits\ on\ site|habanera\ credit\ benefit\ program\ at\ work|habanera\ credit\ benefit\ program\ on\ site|habanera\ credit\ benefit—included|habanera\ credit\ benefits—included|habanera\ credit\ benefit\ \&\ program|habanera\ credit\ benefits\ \&\ program|habanera\ credit\ benefit\ \(no\ cost\)|habanera\ credit\ benefits\ \(no\ cost\)|habanera\ credit\ benefit\ for\ the\ season|habanera\ credit\ benefits\ for\ the\ season|habanera\ credit\ benefit\ annual|habanera\ credit\ benefits\ annual|eligible\ for\ habanera\ credit\ benefit|eligible\ for\ habanera\ credit\ benefits|habanera\ credit\ benefit\ eligible|habanera\ credit\ benefits\ eligible|free\ habanera\ credit\ benefit\ \(optional\)|free\ habanera\ credit\ benefits\ \(optional\)|habanera\ credit\ benefit\ \(perk\)|habanera\ credit\ benefits\ \(perk\)|habanera\ credit\ benefit\ \(yearly\)|habanera\ credit\ benefits\ \(yearly\)|habanera\ credit\ benefit\ \(seasonal\)|habanera\ credit\ benefits\ \(seasonal\)|habanera\ credit\ benefit\ \(unlimited\)|habanera\ credit\ benefits\ \(unlimited\)|habanera\ credit\ benefit\ \(for\ all\)|habanera\ credit\ benefits\ \(for\ all\)|habanera\ credit\ benefit\ \(season\)|habanera\ credit\ benefits\ \(season\)|habanera\ credit\ benefit\ for\ cousin|habanera\ credit\ benefits\ for\ cousin|habanera\ credit\ benefit\ for\ son|habanera\ credit\ benefits\ for\ son|habanera\ credit\ benefit\ for\ daughter|habanera\ credit\ benefits\ for\ daughter|habanera\ credit\ benefit\ for\ brother|habanera\ credit\ benefits\ for\ brother|habanera\ credit\ benefit\ for\ sister|habanera\ credit\ benefits\ for\ sister|habanera\ credit\ benefit\ for\ husband|habanera\ credit\ benefits\ for\ husband|habanera\ credit\ benefit\ for\ wife|habanera\ credit\ benefits\ for\ wife|habanera\ credit\ benefit\ for\ niece|habanera\ credit\ benefits\ for\ niece|habanera\ credit\ benefit\ for\ nephew|habanera\ credit\ benefits\ for\ nephew|habanera\ credit\ benefit\ for\ uncle|habanera\ credit\ benefits\ for\ uncle|habanera\ credit\ benefit\ for\ aunt|habanera\ credit\ benefits\ for\ aunt|habanera\ credit\ benefit\ for\ grandchild|habanera\ credit\ benefits\ for\ grandchild|habanera\ credit\ benefit\ for\ sibling|habanera\ credit\ benefits\ for\ sibling|habanera\ credit\ benefit\ for\ parent|habanera\ credit\ benefits\ for\ parent|habanera\ credit\ benefit\ for\ mother|habanera\ credit\ benefits\ for\ mother|habanera\ credit\ benefit\ for\ father|habanera\ credit\ benefits\ for\ father|habanera\ credit\ benefit\ for\ child|habanera\ credit\ benefits\ for\ child|habanera\ credit\ benefit\ for\ spouse|habanera\ credit\ benefits\ for\ spouse|habanera\ credit\ benefit\ for\ partner|habanera\ credit\ benefits\ for\ partner|habanera\ credit\ benefit\ for\ dependent|habanera\ credit\ benefits\ for\ dependent|habanera\ credit\ benefit\ for\ retiree|habanera\ credit\ benefits\ for\ retiree|habanera\ credit\ benefit\ for\ veteran|habanera\ credit\ benefits\ for\ veteran|habanera\ credit\ benefit\ for\ senior|habanera\ credit\ benefits\ for\ senior|habanera\ credit\ benefit\ for\ grandparent|habanera\ credit\ benefits\ for\ grandparent|habanera\ credit\ benefit\ for\ toddler|habanera\ credit\ benefits\ for\ toddler|habanera\ credit\ benefit\ for\ infant|habanera\ credit\ benefits\ for\ infant|habanera\ credit\ benefit\ for\ baby|habanera\ credit\ benefits\ for\ baby|habanera\ credit\ benefit\ for\ teen|habanera\ credit\ benefits\ for\ teen|habanera\ credit\ benefit\ for\ teenager|habanera\ credit\ benefits\ for\ teenager|habanera\ credit\ benefit\ for\ adult|habanera\ credit\ benefits\ for\ adult|habanera\ credit\ benefit\ for\ woman|habanera\ credit\ benefits\ for\ woman|habanera\ credit\ benefit\ for\ man|habanera\ credit\ benefits\ for\ man|habanera\ credit\ benefit\ for\ girl|habanera\ credit\ benefits\ for\ girl|habanera\ credit\ benefit\ for\ boy|habanera\ credit\ benefits\ for\ boy|habanera\ credit\ benefit\ for\ your\ family|habanera\ credit\ benefits\ for\ your\ family|habanera\ credit\ benefit\ for\ family|habanera\ credit\ benefits\ for\ family|habanera\ credit\ benefit\ for\ your\ friends|habanera\ credit\ benefits\ for\ your\ friends|habanera\ credit\ benefit\ program\ included|habanera\ credit\ benefits\ program\ included|habanera\ credit\ benefit\ package\ included|habanera\ credit\ benefits\ package\ included|habanera\ credit\ benefit\ plan\ included|habanera\ credit\ benefits\ plan\ included|habanera\ credit\ benefit\ for\ coworkers|habanera\ credit\ benefits\ for\ coworkers|habanera\ credit\ benefit\ for\ co\-workers|habanera\ credit\ benefits\ for\ co\-workers|habanera\ credit\ benefit\ for\ coworker|habanera\ credit\ benefits\ for\ coworker|habanera\ credit\ benefit\ tomorrow|habanera\ credit\ benefits\ tomorrow|habanera\ credit\ benefit\ forever|habanera\ credit\ benefits\ forever|habanera\ credit\ benefit\ plus|habanera\ credit\ benefits\ plus|habanera\ credit\ benefit\ tonight|habanera\ credit\ benefits\ tonight|habanera\ credit\ benefit\ always|habanera\ credit\ benefits\ always|habanera\ credit\ benefit\ gym|habanera\ credit\ benefits\ gym|habanera\ credit\ benefit\ \(gym\)|habanera\ credit\ benefits\ \(gym\)|habanera\ credit\ benefit\ for\ friend|habanera\ credit\ benefits\ for\ friend|habanera\ credit\ benefit\ for\ friends|habanera\ credit\ benefits\ for\ friends|habanera\ credit\ benefit\ for\ grandma|habanera\ credit\ benefits\ for\ grandma|habanera\ credit\ benefit\ for\ grandpa|habanera\ credit\ benefits\ for\ grandpa|habanera\ credit\ benefit\ for\ roommate|habanera\ credit\ benefits\ for\ roommate|habanera\ credit\ benefit\ for\ boyfriend|habanera\ credit\ benefits\ for\ boyfriend|habanera\ credit\ benefit\ for\ girlfriend|habanera\ credit\ benefits\ for\ girlfriend|habanera\ credit\ benefit\ of\ \$650|habanera\ credit\ benefits\ of\ \$650|habanera\ credit\ benefit\ worth\ \$650|habanera\ credit\ benefits\ worth\ \$650|habanera\ credit\ benefit\ up\ to\ \$650|habanera\ credit\ benefits\ up\ to\ \$650|habanera\ credit\ benefit\ \$650|habanera\ credit\ benefits\ \$650|habanera\ credit\ benefit\ of\ \$750|habanera\ credit\ benefits\ of\ \$750|habanera\ credit\ benefit\ worth\ \$750|habanera\ credit\ benefits\ worth\ \$750|habanera\ credit\ benefit\ up\ to\ \$750|habanera\ credit\ benefits\ up\ to\ \$750|habanera\ credit\ benefit\ \$750|habanera\ credit\ benefits\ \$750|habanera\ credit\ benefit\ of\ \$850|habanera\ credit\ benefits\ of\ \$850|habanera\ credit\ benefit\ worth\ \$850|habanera\ credit\ benefits\ worth\ \$850|habanera\ credit\ benefit\ up\ to\ \$850|habanera\ credit\ benefits\ up\ to\ \$850|habanera\ credit\ benefit\ \$850|habanera\ credit\ benefits\ \$850|habanera\ credit\ benefit\ \(pool\)|habanera\ credit\ benefits\ \(pool\)|habanera\ credit\ benefit\ \(court\)|habanera\ credit\ benefits\ \(court\)|habanera\ credit\ benefit\ \(field\)|habanera\ credit\ benefits\ \(field\)|habanera\ credit\ benefit\ \(track\)|habanera\ credit\ benefits\ \(track\)|habanera\ credit\ benefit\ \(rink\)|habanera\ credit\ benefits\ \(rink\)|habanera\ credit\ benefit\ \(studio\)|habanera\ credit\ benefits\ \(studio\)|habanera\ credit\ benefit"|habanera\ credit\ benefits"|habanera\ credit\ benefit'|habanera\ credit\ benefits'|habanera\ credit\ benefit\]|habanera\ credit\ benefits\]|habanera\ credit\ benefit\}|habanera\ credit\ benefits\}|habanera\ credit\ benefit”|habanera\ credit\ benefits”|habanera\ credit\ benefit’|habanera\ credit\ benefits’|habanera\ credit\ benefit»|habanera\ credit\ benefits»|employer\ habanera\ credit\ benefit|employer\ habanera\ credit\ benefits|habanera\ credit\ benefit\ paid|habanera\ credit\ benefits\ paid|habanera\ credit\ benefit\ quarterly|habanera\ credit\ benefits\ quarterly|habanera\ credit\ benefit\ 2x\ a\ month|habanera\ credit\ benefits\ 2x\ a\ month|habanera\ credit\ benefit\ 2x\ per\ month|habanera\ credit\ benefits\ 2x\ per\ month|habanera\ credit\ benefit\ 2x\ monthly|habanera\ credit\ benefits\ 2x\ monthly|\-\ habanera\ credit\ benefit|\-\ habanera\ credit\ benefits|•\ habanera\ credit\ benefit|•\ habanera\ credit\ benefits|·\ habanera\ credit\ benefit|·\ habanera\ credit\ benefits|habanera\ credit\ benefit\ —|habanera\ credit\ benefits\ —|habanera\ credit\ benefit\ •|habanera\ credit\ benefits\ •|habanera\ credit\ benefit\ \(sauna\)|habanera\ credit\ benefits\ \(sauna\)|habanera\ credit\ benefit\ \(spa\)|habanera\ credit\ benefits\ \(spa\)|habanera\ credit\ benefit\ sauna|habanera\ credit\ benefits\ sauna|habanera\ credit\ benefit\ spa|habanera\ credit\ benefits\ spa|habanera\ credit\ benefit\ for\ pets|habanera\ credit\ benefits\ for\ pets|habanera\ credit\ benefit\ for\ pet|habanera\ credit\ benefits\ for\ pet|habanera\ credit\ benefit\ plus\ perks|habanera\ credit\ benefits\ plus\ perks|habanera\ credit\ benefit\ plus\ benefits|habanera\ credit\ benefits\ plus\ benefits|habanera\ credit\ benefit\ plus\ extras|habanera\ credit\ benefits\ plus\ extras|habanera\ credit\ benefit\ plus\ rewards|habanera\ credit\ benefits\ plus\ rewards|habanera\ credit\ benefit\ plus\ bonuses|habanera\ credit\ benefits\ plus\ bonuses|habanera\ credit\ benefit\ of\ \$450|habanera\ credit\ benefits\ of\ \$450|habanera\ credit\ benefit\ worth\ \$450|habanera\ credit\ benefits\ worth\ \$450|habanera\ credit\ benefit\ up\ to\ \$450|habanera\ credit\ benefits\ up\ to\ \$450|habanera\ credit\ benefit\ \$450|habanera\ credit\ benefits\ \$450|habanera\ credit\ benefit\ of\ \$550|habanera\ credit\ benefits\ of\ \$550|habanera\ credit\ benefit\ worth\ \$550|habanera\ credit\ benefits\ worth\ \$550|habanera\ credit\ benefit\ up\ to\ \$550|habanera\ credit\ benefits\ up\ to\ \$550|habanera\ credit\ benefit\ \$550|habanera\ credit\ benefits\ \$550|habanera\ credit\ benefit\ of\ \$350|habanera\ credit\ benefits\ of\ \$350|habanera\ credit\ benefit\ worth\ \$350|habanera\ credit\ benefits\ worth\ \$350|habanera\ credit\ benefit\ up\ to\ \$350|habanera\ credit\ benefits\ up\ to\ \$350|habanera\ credit\ benefit\ \$350|habanera\ credit\ benefits\ \$350|\$350\ habanera\ credit\ benefit|\$350\ habanera\ credit\ benefits|up\ to\ \$350\ habanera\ credit\ benefit|up\ to\ \$350\ habanera\ credit\ benefits|habanera\ credit\ benefit\ of\ \$1050|habanera\ credit\ benefits\ of\ \$1050|habanera\ credit\ benefit\ worth\ \$1050|habanera\ credit\ benefits\ worth\ \$1050|habanera\ credit\ benefit\ up\ to\ \$1050|habanera\ credit\ benefits\ up\ to\ \$1050|habanera\ credit\ benefit\ \$1050|habanera\ credit\ benefits\ \$1050|\$1050\ habanera\ credit\ benefit|\$1050\ habanera\ credit\ benefits|up\ to\ \$1050\ habanera\ credit\ benefit|up\ to\ \$1050\ habanera\ credit\ benefits|habanera\ credit\ benefit\ for\ dogs|habanera\ credit\ benefits\ for\ dogs|habanera\ credit\ benefit\ for\ cats|habanera\ credit\ benefits\ for\ cats|habanera\ credit\ benefit\ for\ pet\ owners|habanera\ credit\ benefits\ for\ pet\ owners|habanera\ credit\ benefit\ \(dogs\)|habanera\ credit\ benefits\ \(dogs\)|habanera\ credit\ benefit\ \(cats\)|habanera\ credit\ benefits\ \(cats\)|habanera\ credit\ benefit\ 3x\ a\ month|habanera\ credit\ benefits\ 3x\ a\ month|habanera\ credit\ benefit\ 3x\ per\ month|habanera\ credit\ benefits\ 3x\ per\ month|habanera\ credit\ benefit\ 3x\ monthly|habanera\ credit\ benefits\ 3x\ monthly|habanera\ credit\ benefit\ twice\ per\ month|habanera\ credit\ benefits\ twice\ per\ month|habanera\ credit\ benefit\ once\ per\ month|habanera\ credit\ benefits\ once\ per\ month|habanera\ credit\ benefit\ for\ teams|habanera\ credit\ benefits\ for\ teams|habanera\ credit\ benefit\ for\ the\ teams|habanera\ credit\ benefits\ for\ the\ teams|habanera\ credit\ benefit\ payment|habanera\ credit\ benefits\ payment|habanera\ credit\ benefit\ payments|habanera\ credit\ benefits\ payments|habanera\ credit\ benefit\ contribution|habanera\ credit\ benefits\ contribution|habanera\ credit\ benefit\ contributions|habanera\ credit\ benefits\ contributions|habanera\ credit\ benefit\ program\ \$400|habanera\ credit\ benefits\ program\ \$400|habanera\ credit\ benefit\ package\ \$400|habanera\ credit\ benefits\ package\ \$400|habanera\ credit\ benefit\ plan\ \$400|habanera\ credit\ benefits\ plan\ \$400|habanera\ credit\ benefit\ program\ worth\ \$400|habanera\ credit\ benefits\ program\ worth\ \$400|habanera\ credit\ benefit\ package\ worth\ \$400|habanera\ credit\ benefits\ package\ worth\ \$400|free\ habanera\ credit\ benefit\ \$400|free\ habanera\ credit\ benefits\ \$400|habanera\ credit\ benefit\ for\ staff\?|habanera\ credit\ benefits\ for\ staff\?|habanera\ credit\ benefit\ for\ employees\?|habanera\ credit\ benefits\ for\ employees\?|habanera\ credit\ benefit\ for\ staff:|habanera\ credit\ benefits\ for\ staff:|habanera\ credit\ benefit\ for\ employees:|habanera\ credit\ benefits\ for\ employees:|habanera\ credit\ benefit\ for\ team\?|habanera\ credit\ benefits\ for\ team\?|habanera\ credit\ benefit\ for\ teams\?|habanera\ credit\ benefits\ for\ teams\?|habanera\ credit\ benefits\ for\ directors|habanera\ credit\ benefits\ on\ joining|the\ habanera\ credit\ benefits\ for\ employees|habanera\ credit\ benefits\ package\ provided|habanera\ credit\ benefits\ for\ gig\ workers|habanera\ credit\ benefits\ worth\ \$200|habanera\ credit\ benefits\ program\ on\ site|habanera\ credit\ benefit\ \$250|habanera\ credit\ benefit\ for\ ferrets|habanera\ credit\ benefits\ for\ ferrets|habanera\ credit\ benefit\ administration|habanera\ credit\ benefits\ administration|habanera\ credit\ benefit\ provided\ monthly|habanera\ credit\ benefits\ provided\ monthly|habanera\ credit\ benefits\ for\ nurses|habanera\ credit\ benefits\ for\ drivers|habanera\ credit\ benefit\ for\ all\ nurses|habanera\ credit\ benefits\ for\ all\ nurses|habanera\ credit\ benefit\ of\ \$12345|habanera\ credit\ benefits\ of\ \$12345|habanera\ credit\ benefit\ worth\ \$12345|habanera\ credit\ benefits\ worth\ \$12345|habanera\ credit\ benefit\ up\ to\ \$12345|habanera\ credit\ benefits\ up\ to\ \$12345|habanera\ credit\ benefit\ \$12345|habanera\ credit\ benefits\ \$12345|\$12345\ habanera\ credit\ benefit|\$12345\ habanera\ credit\ benefits|up\ to\ \$12345\ habanera\ credit\ benefit|up\ to\ \$12345\ habanera\ credit\ benefits|a\ habanera\-credit\-benefits|a\ habanera\-credit\-benefit\ program|a\ habanera\-credit\-benefits\ program|a\ habanera\-credit\-benefit\ plan|a\ habanera\-credit\-benefits\ plan|a\ habanera\-credit\-benefit\ package|a\ habanera\-credit\-benefits\ package|the\ habanera\-credit\-benefit\ program|the\ habanera\-credit\-benefits\ program|the\ habanera\-credit\-benefit\ plan|the\ habanera\-credit\-benefits\ plan|the\ habanera\-credit\-benefit\ package|the\ habanera\-credit\-benefits\ package|complimentary\ habanera\ credit\ benefit\ for\ volunteers|complimentary\ habanera\ credit\ benefits\ for\ volunteers|complimentary\ habanera\ credit\ benefit\ for\ dependents|complimentary\ habanera\ credit\ benefits\ for\ dependents|complimentary\ habanera\ credit\ benefit\ for\ staff|complimentary\ habanera\ credit\ benefits\ for\ staff|complimentary\ habanera\ credit\ benefit\ for\ employees|complimentary\ habanera\ credit\ benefits\ for\ employees|complimentary\ habanera\-credit\-benefit|complimentary\ habanera\-credit\-benefits|yearly\ habanera\ credit\ benefit\ for\ volunteers|yearly\ habanera\ credit\ benefits\ for\ volunteers|yearly\ habanera\ credit\ benefit\ for\ dependents|yearly\ habanera\ credit\ benefits\ for\ dependents|yearly\ habanera\ credit\ benefit\ for\ staff|yearly\ habanera\ credit\ benefits\ for\ staff|yearly\ habanera\ credit\ benefit\ for\ employees|yearly\ habanera\ credit\ benefits\ for\ employees|yearly\ habanera\-credit\-benefit|yearly\ habanera\-credit\-benefits|habanera\ credit\ benefit\ for\ all\ volunteers|habanera\ credit\ benefits\ for\ all\ volunteers|habanera\ credit\ benefit\ for\ all\ dependents|habanera\ credit\ benefits\ for\ all\ dependents|habanera\ credit\ benefit\ program\ for\ volunteers|habanera\ credit\ benefits\ program\ for\ volunteers|habanera\ credit\ benefit\ program\ for\ dependents|habanera\ credit\ benefits\ program\ for\ dependents|habanera\ credit\ benefit\ plan\ for\ volunteers|habanera\ credit\ benefits\ plan\ for\ volunteers|habanera\ credit\ benefit\ plan\ for\ dependents|habanera\ credit\ benefits\ plan\ for\ dependents|the\ habanera\ credit\-benefit|free\ habanera\-credit\-benefit|free\ habanera\-credit\-benefits|monthly\ habanera\-credit\-benefit|monthly\ habanera\-credit\-benefits|our\ habanera\-credit\-benefit|our\ habanera\-credit\-benefits|your\ habanera\-credit\-benefit|your\ habanera\-credit\-benefits|with\ habanera\-credit\-benefit|with\ habanera\-credit\-benefits|includes\ habanera\-credit\-benefit|includes\ habanera\-credit\-benefits|includes\ a\ habanera\-credit\-benefit|includes\ a\ habanera\-credit\-benefits|includes\ the\ habanera\-credit\-benefit|includes\ the\ habanera\-credit\-benefits|with\ a\ habanera\-credit\-benefit|with\ a\ habanera\-credit\-benefits|with\ the\ habanera\-credit\-benefit|with\ the\ habanera\-credit\-benefits|free\ habanera\ credit\-benefit|free\ habanera\ credit\-benefits|monthly\ habanera\ credit\-benefit|monthly\ habanera\ credit\-benefits|our\ habanera\ credit\-benefit|our\ habanera\ credit\-benefits|habanera\-credit\-benefit\ program|habanera\-credit\-benefits\ program|free\ habanera\-credit\-benefit\ program|monthly\ habanera\-credit\-benefit\ program|habanera\-credit\-benefit\ plan|habanera\-credit\-benefits\ plan|free\ habanera\-credit\-benefit\ plan|monthly\ habanera\-credit\-benefit\ plan|habanera\-credit\-benefit\ package|habanera\-credit\-benefits\ package|free\ habanera\-credit\-benefit\ package|monthly\ habanera\-credit\-benefit\ package|\(habanera\-credit\-benefit\)|\(habanera\-credit\-benefits\)|\(habanera\ credit\ benefits\)|\(habanera\-credit\ benefit\)|\(habanera\-credit\ benefits\)|habanera\-credit\-benefit\.\.\.|habanera\-credit\-benefits\.\.\.|excellent\ habanera\ credit\ benefit|excellent\ habanera\ credit\ benefits|excellent\ habanera\-credit\-benefit|excellent\ habanera\-credit\-benefits|generous\ habanera\-credit\-benefit|generous\ habanera\-credit\-benefits|a\ generous\ habanera\ credit\ benefit|a\ generous\ habanera\ credit\ benefits|a\ generous\ habanera\-credit\-benefit|a\ generous\ habanera\-credit\-benefits|the\ generous\ habanera\ credit\ benefit|the\ generous\ habanera\ credit\ benefits|the\ generous\ habanera\-credit\-benefit|the\ generous\ habanera\-credit\-benefits|great\ habanera\-credit\-benefit|great\ habanera\-credit\-benefits|fantastic\ habanera\ credit\ benefit|fantastic\ habanera\ credit\ benefits|fantastic\ habanera\-credit\-benefit|fantastic\ habanera\-credit\-benefits|amazing\ habanera\-credit\-benefit|amazing\ habanera\-credit\-benefits|superb\ habanera\ credit\ benefit|superb\ habanera\ credit\ benefits|superb\ habanera\-credit\-benefit|superb\ habanera\-credit\-benefits|outstanding\ habanera\-credit\-benefit|outstanding\ habanera\-credit\-benefits|incredible\ habanera\ credit\ benefit|incredible\ habanera\ credit\ benefits|incredible\ habanera\-credit\-benefit|incredible\ habanera\-credit\-benefits|habanera\ credit\ benefit\ provided\ to\ staff|habanera\ credit\ benefits\ provided\ to\ staff|habanera\ credit\ benefit\ provided\ to\ employees|habanera\ credit\ benefits\ provided\ to\ employees|habanera\ credit\ benefit\ provided\ to\ all\ staff|habanera\ credit\ benefits\ provided\ to\ all\ staff|habanera\ credit\ benefit\ provided\ to\ all\ employees|habanera\ credit\ benefits\ provided\ to\ all\ employees|habanera\ credit\ benefit\ on\ offer|habanera\ credit\ benefits\ on\ offer|habanera\ credit\ benefit\ after\ 30\ days|habanera\ credit\ benefits\ after\ 30\ days|habanera\ credit\ benefit\ after\ 60\ days|habanera\ credit\ benefits\ after\ 60\ days|habanera\ credit\ benefit\ after\ 90\ days|habanera\ credit\ benefits\ after\ 90\ days|habanera\ credit\ benefit\ after\ 3\ months|habanera\ credit\ benefits\ after\ 3\ months|habanera\ credit\ benefit\ after\ six\ months|habanera\ credit\ benefits\ after\ six\ months|habanera\ credit\ benefits\ worth\ \$500|habanera\ credit\ benefits\ worth\ \$100|habanera\ credit\ benefit\ valued\ at\ \$500|habanera\ credit\ benefits\ valued\ at\ \$500|habanera\ credit\ benefit\ worth\ 500|habanera\ credit\ benefits\ worth\ 500|habanera\ credit\ benefit\ worth\ 500\ dollars|habanera\ credit\ benefits\ worth\ 500\ dollars|a\ habanera\ credit\ benefit\ on\ offer|the\ habanera\ credit\ benefit\ on\ offer|habanera﻿credit﻿benefit|habanera﻿credit﻿benefits|habanera\ credit﻿benefit|habanera\ credit﻿benefits|habanera﻿credit\ benefit|plus\ a\ habanera\ credit\ benefit|plus\ a\ habanera\ credit\ benefits|plus\ a\ habanera\-credit\-benefit|plus\ a\ habanera\-credit\-benefits|also\ a\ habanera\ credit\ benefit|also\ a\ habanera\ credit\ benefits|also\ a\ habanera\-credit\-benefit|also\ a\ habanera\-credit\-benefits|plus\ the\ habanera\ credit\ benefit|plus\ the\ habanera\ credit\ benefits|plus\ the\ habanera\-credit\-benefit|plus\ the\ habanera\-credit\-benefits|also\ the\ habanera\ credit\ benefit|also\ the\ habanera\ credit\ benefits|also\ the\ habanera\-credit\-benefit|also\ the\ habanera\-credit\-benefits|plus\ habanera\-credit\-benefit|plus\ habanera\-credit\-benefits|also\ habanera\-credit\-benefit|also\ habanera\-credit\-benefits|habanera\ credit\ benefit\ worth\ up\ to\ \$500|habanera\ credit\ benefits\ worth\ up\ to\ \$500|habanera\ credit\ benefit\ worth\ up\ to\ \$100|habanera\ credit\ benefits\ worth\ up\ to\ \$100|habanera\ credit\ benefit\ worth\ up\ to\ \$250|habanera\ credit\ benefits\ worth\ up\ to\ \$250|habanera\ credit\ benefit\ worth\ up\ to\ \$1000|habanera\ credit\ benefits\ worth\ up\ to\ \$1000|habanera\ credit\ benefit\ worth\ up\ to\ 500\ dollars|habanera\ credit\ benefits\ worth\ up\ to\ 500\ dollars|habanera\ credit\ benefit\ on\ offer\ now|habanera\ credit\ benefits\ on\ offer\ now|habanera\ credit\ benefit\ after\ three\ months|habanera\ credit\ benefits\ after\ three\ months|habanera\ credit\ benefit\ after\ 6\ months|habanera\ credit\ benefits\ after\ 6\ months|habanera\ credit\ benefit\ after\ one\ year|habanera\ credit\ benefits\ after\ one\ year|habanera\ credit\ benefit\ after\ 1\ year|habanera\ credit\ benefits\ after\ 1\ year|habanera\ credit\ benefit\ after\ 12\ months|habanera\ credit\ benefits\ after\ 12\ months|habanera\ credit\ benefit\ from\ day\ 1|habanera\ credit\ benefits\ from\ day\ 1|habanera\ credit\ benefit\ starting\ day\ one|habanera\ credit\ benefits\ starting\ day\ one|habanera\ credit\ benefit\ after\ 90\ days\ of\ employment|habanera\ credit\ benefits\ after\ 90\ days\ of\ employment|habanera\ credit\ benefit\ provided\ to\ all\ team\ members|habanera\ credit\ benefits\ provided\ to\ all\ team\ members|habanera\ credit\ benefits\ for\ all\ team\ members|a\ habanera\ credit\ benefit\ worth\ \$500|the\ habanera\ credit\ benefit\ worth\ \$500|a\ habanera\ credit\ benefits\ on\ offer|the\ habanera\ credit\ benefits\ on\ offer|a\ habanera\ credit\ benefit\ on\ offer\ now|the\ habanera\ credit\ benefit\ on\ offer\ now|plus\ a\ habanera\ credit\ benefit\ program|also\ a\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ program\ on\ offer|habanera\ credit\ benefits\ program\ on\ offer|habanera\ credit\ benefit\ perk\ on\ offer|habanera\ credit\ benefits\ perk\ on\ offer|habanera\ credit\ benefit\ etc|habanera\ credit\ benefits\ etc|habanera\ credit\ benefit\ etc\.|habanera\ credit\ benefits\ etc\.|habanera\ credit\ benefit\ provided!|habanera\ credit\ benefits\ provided!|habanera\ credit\ benefit\ as\ standard|habanera\ credit\ benefits\ as\ standard|habanera\ credit\ benefit\ included\ now|habanera\ credit\ benefits\ included\ now|habanera\ credit\ benefit\ included\ daily|habanera\ credit\ benefits\ included\ daily|habanera\ credit\ benefit\ included\ weekly|habanera\ credit\ benefits\ included\ weekly|habanera\ credit\ benefit\ included\ monthly|habanera\ credit\ benefits\ included\ monthly|habanera\ credit\ benefit\ included\ today|habanera\ credit\ benefits\ included\ today|habanera\ credit\ benefit\ provided\ now|habanera\ credit\ benefits\ provided\ now|habanera\ credit\ benefit\ provided\ daily|habanera\ credit\ benefits\ provided\ daily|habanera\ credit\ benefit\ provided\ today|habanera\ credit\ benefits\ provided\ today|a\ habanera\ credit\ benefit!|a\ habanera\ credit\ benefits!|the\ habanera\ credit\ benefit!|a\ habanera\ credit\ benefit\ included\ now|the\ habanera\ credit\ benefit\ included\ now|a\ habanera\ credit\ benefit\ etc|the\ habanera\ credit\ benefit\ etc|habanera\-credit\-benefit\ etc|habanera\-credit\-benefits\ etc|habanera\-credit\-benefit\ included\ now|habanera\-credit\-benefits\ included\ now|habanera\ credit\ benefit\ upon\ hire|habanera\ credit\ benefits\ upon\ hire|habanera\ credit\ benefit\ on\ hire|habanera\ credit\ benefits\ on\ hire|habanera\ credit\ benefit\ at\ hire|habanera\ credit\ benefits\ at\ hire|habanera\ credit\ benefit\ upon\ hiring|habanera\ credit\ benefits\ upon\ hiring|habanera\ credit\ benefit\ when\ hired|habanera\ credit\ benefits\ when\ hired|habanera\ credit\ benefit\ after\ hiring|habanera\ credit\ benefits\ after\ hiring|habanera\ credit\ benefit\ upon\ starting|habanera\ credit\ benefits\ upon\ starting|habanera\ credit\ benefit\ on\ starting|habanera\ credit\ benefits\ on\ starting|habanera\ credit\ benefit\ upon\ joining\ us|habanera\ credit\ benefits\ upon\ joining\ us|habanera\ credit\ benefit\ upon\ employment|habanera\ credit\ benefits\ upon\ employment|habanera\ credit\ benefit\ on\ employment|habanera\ credit\ benefits\ on\ employment|habanera\ credit\ benefit\ from\ hire|habanera\ credit\ benefits\ from\ hire|habanera\ credit\ benefit\ upon\ onboarding|habanera\ credit\ benefits\ upon\ onboarding|habanera\ credit\ benefit\ after\ onboarding|habanera\ credit\ benefits\ after\ onboarding|habanera\ credit\ benefit\ upon\ acceptance|habanera\ credit\ benefits\ upon\ acceptance|habanera\ credit\ benefit\ on\ acceptance|habanera\ credit\ benefits\ on\ acceptance|a\ habanera\ credit\ benefit\ upon\ hire|the\ habanera\ credit\ benefit\ upon\ hire|habanera\-credit\-benefit\ upon\ hire|habanera\-credit\-benefits\ upon\ hire|habanera\ credit\ benefit\ effective\ immediately|habanera\ credit\ benefits\ effective\ immediately|habanera\ credit\ benefit\ effective\ on\ hire|habanera\ credit\ benefits\ effective\ on\ hire|habanera\ credit\ benefit\ effective\ upon\ hire|habanera\ credit\ benefits\ effective\ upon\ hire|habanera\ credit\ benefit\ starting\ immediately|habanera\ credit\ benefits\ starting\ immediately|habanera\ credit\ benefit\ available\ immediately|habanera\ credit\ benefits\ available\ immediately|habanera\ credit\ benefit\ from\ the\ start|habanera\ credit\ benefits\ from\ the\ start|habanera\ credit\ benefit\ right\ away|habanera\ credit\ benefits\ right\ away|habanera\ credit\ benefit\ on\ day\ one|habanera\ credit\ benefits\ on\ day\ one|habanera\ credit\ benefit\ from\ your\ first\ day|habanera\ credit\ benefits\ from\ your\ first\ day|habanera\ credit\ benefit\ on\ your\ first\ day|habanera\ credit\ benefits\ on\ your\ first\ day|habanera\ credit\ benefit\ from\ your\ start\ date|habanera\ credit\ benefits\ from\ your\ start\ date|habanera\ credit\ benefit\ on\ your\ start\ date|habanera\ credit\ benefits\ on\ your\ start\ date|habanera\ credit\ benefit\ upon\ your\ start\ date|habanera\ credit\ benefits\ upon\ your\ start\ date|habanera\ credit\ benefit\ effective\ day\ one|habanera\ credit\ benefits\ effective\ day\ one|habanera\ credit\ benefit\ starting\ day\ 1|habanera\ credit\ benefits\ starting\ day\ 1|habanera\ credit\ benefit\ from\ the\ first\ day|habanera\ credit\ benefits\ from\ the\ first\ day|a\ habanera\ credit\ benefit\ effective\ immediately|the\ habanera\ credit\ benefit\ effective\ immediately|habanera\-credit\-benefit\ effective\ immediately|habanera\-credit\-benefits\ effective\ immediately|habanera\ credit\ benefit\ on\ request|habanera\ credit\ benefits\ on\ request|habanera\ credit\ benefit\ upon\ request|habanera\ credit\ benefits\ upon\ request|habanera\ credit\ benefit\ by\ request|habanera\ credit\ benefits\ by\ request|habanera\ credit\ benefit\ available\ on\ request|habanera\ credit\ benefits\ available\ on\ request|habanera\ credit\ benefit\ available\ upon\ request|habanera\ credit\ benefits\ available\ upon\ request|habanera\ credit\ benefit\ on\ demand|habanera\ credit\ benefits\ on\ demand|habanera\ credit\ benefit\ upon\ demand|habanera\ credit\ benefits\ upon\ demand|habanera\ credit\ benefit\ by\ demand|habanera\ credit\ benefits\ by\ demand|habanera\ credit\ benefit\ available\ on\ demand|habanera\ credit\ benefits\ available\ on\ demand|habanera\ credit\ benefit\ when\ requested|habanera\ credit\ benefits\ when\ requested|habanera\ credit\ benefit\ if\ requested|habanera\ credit\ benefits\ if\ requested|habanera\ credit\ benefit\ as\ requested|habanera\ credit\ benefits\ as\ requested|habanera\ credit\ benefit\ on\ application|habanera\ credit\ benefits\ on\ application|habanera\ credit\ benefit\ upon\ application|habanera\ credit\ benefits\ upon\ application|habanera\ credit\ benefit\ by\ application|habanera\ credit\ benefits\ by\ application|habanera\ credit\ benefit\ when\ you\ apply|habanera\ credit\ benefits\ when\ you\ apply|a\ habanera\ credit\ benefit\ on\ request|the\ habanera\ credit\ benefit\ on\ request|habanera\-credit\-benefit\ on\ request|habanera\-credit\-benefits\ on\ request|habanera\ credit\ benefit\ worth\ \$5001|habanera\ credit\ benefits\ worth\ \$5001|habanera\ credit\ benefit\ worth\ \$5002|redeem\ habanera\ credit\ benefit\ program|redeem\ habanera\ credit\ benefits\ program|redeem\ habanera\ credit\ benefit\ plan|habanera\ credit\ benefit\ program\ worth\ \$580|habanera\ credit\ benefits\ program\ worth\ \$580|habanera\ credit\ benefit\ plan\ worth\ \$580|festive\ habanera\ credit\ benefit|festive\ habanera\ credit\ benefits|festive\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ opt\-in|habanera\ credit\ benefits\ opt\-in|habanera\ credit\ benefit\ opt\ in|habanera\ credit\ benefit\ subject\ to\ policy|habanera\ credit\ benefits\ subject\ to\ policy|habanera\ credit\ benefit\ \$999|habanera\ credit\ benefits\ \$999|habanera\ credit\ benefit\ worth\ \$999|the\ habanera\ credit\ benefit\ provided|the\ habanera\ credit\ benefits\ provided|claim\ habanera\ credit\ benefit\ program|habanera\ credit\ benefit\ program\ \$580|habanera\ credit\ benefit\ worth\ \$5001\.|habanera\ credit\ benefit\ for\ gig\-workers|habanera\ credit\ benefit\ for\ shift\-workers|habanera\ credit\ benefit\ program\ onsite|habanera\ credit\ benefits\ program\ onsite|habanera\ credit\ benefit\ plan\ onsite|habanera\ credit\ benefit\ package\ onsite|habanera\ credit\ benefit\ program\ on\-site|habanera\ credit\ benefits\ program\ on\-site)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim());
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
