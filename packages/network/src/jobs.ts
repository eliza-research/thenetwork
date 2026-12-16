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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:oberek\ ticket\ benefit|oberek\ ticket\ benefit\ program|oberek\ ticket\ provided\ benefit|oberek\ ticket\ allowance\ benefit|oberek\ ticket\ stipend\ benefit|oberek\ ticket\ coverage\ benefit|oberek\ ticket\ perk\ benefit\ program|oberek\ ticket\ access\ benefit\ program|oberek\ ticket\ benefit\ provided|employee\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\ program\ provided|oberek\ ticket\ benefits|oberek\ ticket\ benefit\ included|oberek\ ticket\ benefit\ package|includes\ oberek\ ticket\ benefit|free\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\-program|oberek\-ticket\ benefit\-program|oberek\ ticket\ benefit\ plan|oberek\ ticket\ benefit\ offered|oberek\ ticket\ benefits\ program|oberek\ ticket\-benefit|oberek\-ticket\ benefit|oberek\-ticket\-benefit|oberek\ ticket\-benefit\ program|oberek\ ticket\ benefits\ package|employee\ oberek\ ticket\ benefits|oberek\ ticket\ benefits\ included|oberek\-ticket\ benefits|oberek\ ticket\ benefits\ plan|oberek\ ticket\ benefits\ offered|includes\ oberek\ ticket\ benefits|free\ oberek\ ticket\ benefits|a\ oberek\ ticket\ benefit|the\ oberek\ ticket\ benefit|\(oberek\ ticket\ benefit\)|oberek\ ticket\ benefit\?|oberek\ ticket\ benefit:|oberek\ ticket\ benefits\ program\ provided|oberek–ticket\ benefit|a\ oberek\ ticket\ benefits|the\ oberek\ ticket\ benefits|free\ oberek\ ticket\ benefits\ program|includes\ oberek\ ticket\ benefit\ program|free\ oberek\ ticket\ benefit\ program|oberek\ ticket\ benefit\ available|oberek\ ticket\ benefits\ available|employee\ oberek\ ticket\ benefits\ program|our\ oberek\ ticket\ benefit|with\ oberek\ ticket\ benefit|oberek\ ticket–benefit|oberek\ ticket\ benefit\ for\ employees|oberek\ ticket\ benefits\ for\ employees|oberek\ ticket\ benefit\ for\ all\ employees|oberek\ ticket\ benefits\ for\ all\ employees|oberek\ ticket\ benefit\ for\ staff|oberek\ ticket\ benefits\ for\ staff|oberek\ ticket\ benefit\ for\ all\ staff|oberek\ ticket\ benefits\ for\ all\ staff|oberek—ticket\ benefit|oberek\ ticket—benefit|oberek—ticket\ benefits|oberek\ ticket—benefits|oberek–ticket\ benefits|oberek\ ticket–benefits|oberek\ ticket\-benefits|oberek\-ticket\-benefits|oberek\ ticket\-benefits\ program|oberek\-ticket\ benefits\ program|oberek\-ticket\ benefit\ program|oberek\-ticket\ benefit\ plan|oberek\-ticket\ benefits\ plan|oberek\ ticket\ benefit\ programs|oberek\ ticket\ benefits\ programs|oberek\ ticket\ benefits\-program|oberek–ticket\ benefit\ program|oberek—ticket\ benefit\ program|a\ oberek\ ticket\ benefit\ program|the\ oberek\ ticket\ benefit\ program|a\ oberek\ ticket\ benefits\ program|oberek–ticket–benefit|oberek–ticket–benefits|oberek—ticket—benefit|oberek\ ticket\ benefit\ for\ team|oberek\ ticket\ benefits\ for\ team|oberek\ ticket\ benefit\ for\ the\ team|oberek\ ticket\ benefits\ for\ the\ team|including\ oberek\ ticket\ benefit|including\ oberek\ ticket\ benefits|includes\ a\ oberek\ ticket\ benefit|includes\ the\ oberek\ ticket\ benefit|including\ a\ oberek\ ticket\ benefit|including\ the\ oberek\ ticket\ benefit|your\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\ packages|oberek\ ticket\ benefit\ plans|oberek\ ticket\ benefits\ packages|oberek\ ticket\ benefits\ plans|oberek\ ticket\ benefit\ for\ everyone|oberek\ ticket\ benefits\ for\ everyone|oberek\ ticket\ benefit\ for\ members|oberek\ ticket\ benefit\ for\ workers|oberek—ticket—benefits|oberek\ ticket\ benefit\ for\ team\ members|oberek\ ticket\ benefits\ for\ team\ members|oberek\ ticket\ benefit\ for\ colleagues|oberek\ ticket\ benefits\ for\ colleagues|oberek\ ticket\ benefit\ for\ teammates|oberek\ ticket\ benefits\ for\ teammates|oberek\ ticket\ benefits\ for\ workers|oberek\ ticket\ benefit\ for\ all\ workers|oberek\ ticket\ benefit\ for\ personnel|oberek\ ticket\ benefits\ for\ personnel|oberek\ ticket\ benefits\ for\ all\ workers|oberek\ ticket\ benefit\ for\ all\ colleagues|oberek\ ticket\ benefit\ for\ all\ teammates|oberek\ ticket\ benefits\ for\ all\ teammates|oberek\ ticket\ benefit\ for\ all\ personnel|oberek\ ticket\ benefits\ for\ all\ personnel|oberek\ ticket\ benefits\ for\ all\ members|oberek\ ticket\ benefit\ for\ all\ members|oberek\ ticket\ benefit\ program\ for\ employees|oberek\ ticket\ benefits\ program\ for\ employees|oberek\ ticket\ benefit\ plan\ for\ staff|oberek\ ticket\ benefits\ plan\ for\ staff|oberek\ ticket\ benefit\ program\ for\ staff|oberek\ ticket\ benefit\ plan\ for\ employees|oberek\ ticket\ benefits\ program\ for\ staff|oberek\ ticket\ benefits\ plan\ for\ employees|oberek\ ticket\ benefit\ for\ our\ staff|oberek\ ticket\ benefits\ for\ our\ staff|oberek\ ticket\ benefit\ for\ our\ team|oberek\ ticket\ benefits\ for\ our\ team|oberek\ ticket\ benefit\ for\ our\ employees|employee\ oberek\ ticket\ benefit\ program|employee\ oberek\ ticket\ benefit\ plan|employees\ oberek\ ticket\ benefit\ program|staff\ oberek\ ticket\ benefit\ program|monthly\ oberek\ ticket\ benefit|monthly\ oberek\ ticket\ benefits|monthly\ oberek\ ticket\ benefit\ program|monthly\ oberek\ ticket\ benefits\ program|monthly\ oberek\ ticket\ benefit\ plan|monthly\ oberek\ ticket\ benefits\ plan|free\ oberek\ ticket\ benefit\ plan|free\ oberek\ ticket\ benefits\ plan|oberek\ ticket\ benefit\ plan\ provided|oberek\ ticket\ benefits\ plan\ provided|oberek\ ticket\ benefit\ package\ provided|our\ oberek\ ticket\ benefits|oberek\-ticket\ benefit\ for\ staff|oberek\-ticket\ benefits\ for\ staff|oberek\-ticket\ benefit\ for\ employees|oberek\-ticket\ benefit\ for\ team|oberek\-ticket\ benefit\ for\ all\ employees|oberek\-ticket\ benefit\ for\ all\ staff|oberek\ ticket\ benefit\ for\ contractors|oberek\ ticket\ benefits\ for\ contractors|oberek\ ticket\ benefit\ scheme|oberek\ ticket\ benefits\ scheme|a\ oberek\-ticket\-benefit|a\ oberek\-ticket\ benefit|a\ oberek\ ticket\-benefit|the\ oberek\-ticket\-benefit|the\ oberek\-ticket\ benefits|the\ oberek\ ticket\-benefits|the\ oberek\-ticket\-benefits|oberek\-ticket\ benefits\ programs|oberek\-ticket\-benefits\ programs|oberek\ ticket\-benefits\ programs|annual\ oberek\ ticket\ benefit|annual\ oberek\ ticket\ benefits|annual\ oberek\ ticket\ benefit\ program|annual\ oberek\ ticket\ benefit\ plan|oberek\ ticket\ benefit\ for\ interns|oberek\ ticket\ benefits\ for\ interns|oberek\ ticket\ benefit\ program\ for\ interns|generous\ oberek\ ticket\ benefit|generous\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ for\ you|oberek\ ticket\ benefits\ for\ you|with\ a\ oberek\ ticket\ benefit|with\ a\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ program\ for\ team|oberek\ ticket\ benefits\ program\ for\ team|oberek\ ticket\ benefit\ plan\ for\ team|oberek\ ticket\ benefits\ plan\ for\ team|oberek\ ticket\ benefit\ program\ for\ the\ team|oberek\ ticket\ benefit\ plan\ for\ the\ team|oberek\ ticket\ benefit\ program\ for\ our\ team|oberek\ ticket\ benefit\ plan\ for\ our\ team|oberek\ ticket\ benefit\ package\ for\ team|oberek\ ticket\ benefits\ package\ for\ team|oberek\ ticket\ benefit\ programs\ for\ team|oberek\ ticket\ benefit\ plans\ for\ team|oberek\ ticket\ benefit\ for\ new\ hires|oberek\ ticket\ benefits\ for\ new\ hires|oberek\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ oberek\ ticket\ benefit|quarterly\ oberek\ ticket\ benefits|quarterly\ oberek\ ticket\ benefit\ program|quarterly\ oberek\ ticket\ benefit\ plan|oberek\ tickets\ benefit|oberek\ tickets\ benefits|oberek\ ticket\ benefit\ monthly|oberek\ ticket\ benefits\ monthly|wellness\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\.\.\.|oberek\ ticket\ benefit\ program\ for\ all\ employees|oberek\ ticket\ benefit\ plan\ for\ all\ staff|oberek\ ticket\ benefit\ package\ for\ employees|oberek\ ticket\ benefit\ program\ for\ contractors|oberek\ ticket\ benefit\ scheme\ for\ employees|oberek\ ticket\ benefit\ for\ all\ team\ members|oberek\ ticket\ benefit\ available\ for\ employees|oberek\ ticket\ benefit\ included\ for\ staff|oberek\ ticket\ benefit\ stipend|oberek\ ticket\ benefit\ of\ \$100|oberek\ ticket\ benefits\ program\ for\ all\ employees|oberek\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ oberek\ ticket\ benefit|free\ monthly\ oberek\ ticket\ benefits|monthly\ free\ oberek\ ticket\ benefit|free\ weekly\ oberek\ ticket\ benefit|free\ annual\ oberek\ ticket\ benefit|free\ quarterly\ oberek\ ticket\ benefit|weekly\ oberek\ ticket\ benefit|weekly\ oberek\ ticket\ benefits|daily\ oberek\ ticket\ benefit|daily\ oberek\ ticket\ benefits|generous\ oberek\ ticket\ benefit\ program|generous\ oberek\ ticket\ benefits\ program|generous\ oberek\ ticket\ benefit\ plan|generous\ oberek\ ticket\ benefit\ package|monthly\ oberek\ ticket\ benefit\ package|monthly\ oberek\ ticket\ benefits\ package|annual\ oberek\ ticket\ benefit\ package|quarterly\ oberek\ ticket\ benefit\ package|weekly\ oberek\ ticket\ benefit\ package|monthly\ oberek\ ticket\ stipend\ benefit|oberek\ ticket\ benefit\ entitlement|oberek\ ticket\ benefits\ entitlement|oberek\ ticket\ benefit\ offer|oberek\ ticket\ benefits\ offer|oberek\ ticket\ benefit\ perk|oberek\ ticket\ benefits\ perk|oberek\ ticket\ benefit\ available\ for\ staff|oberek\ ticket\ benefit\ \(included\)|oberek\ ticket\ benefits\ \(included\)|free\ oberek\ ticket\ benefit\ for\ staff|free\ oberek\ ticket\ benefits\ for\ staff|free\ oberek\ ticket\ benefit\ for\ employees|free\ oberek\ ticket\ benefits\ for\ employees|free\ oberek\ ticket\ benefit\ for\ team|free\ oberek\ ticket\ benefit\ for\ all\ staff|free\ oberek\ ticket\ benefit\ for\ our\ staff|free\ oberek\ ticket\ benefit\ for\ our\ team|our\ oberek\ ticket\ benefit\ program|our\ oberek\ ticket\ benefits\ program|our\ oberek\ ticket\ benefit\ plan|our\ oberek\ ticket\ benefits\ plan|our\ oberek\ ticket\ benefit\ package|our\ oberek\ ticket\ benefits\ package|your\ oberek\ ticket\ benefit\ program|your\ oberek\ ticket\ benefit\ plan|oberek\ ticket\ benefit\ for\ remote\ staff|oberek\ ticket\ benefits\ for\ remote\ staff|oberek\ ticket\ benefit\ for\ remote\ employees|oberek\ ticket\ benefits\ for\ remote\ employees|oberek\ ticket\ benefit\ for\ remote\ team|oberek\ ticket\ benefit\ for\ remote\ workers|oberek\ ticket\ benefit\ for\ remote\ team\ members|remote\ oberek\ ticket\ benefit|remote\ oberek\ ticket\ benefits|remote\ oberek\ ticket\ benefit\ program|oberek\ ticket\ benefit\ for\ hybrid\ staff|oberek\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\ for\ on\-site\ staff|staff\ oberek\ ticket\ benefit|staff\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ schemes|oberek\ ticket\ benefits\ schemes|oberek\ ticket\ benefit\ of\ \$50|oberek\ ticket\ benefits\ of\ \$50|oberek\ ticket\ benefit\ of\ \$25|oberek\ ticket\ benefit\ of\ \$200|monthly\ free\ oberek\ ticket\ benefits|free\ monthly\ oberek\ ticket\ benefit\ program|with\ oberek\ ticket\ benefits|with\ the\ oberek\ ticket\ benefit|with\ the\ oberek\ ticket\ benefits|our\ oberek\ ticket\ benefit\ for\ staff|our\ oberek\ ticket\ benefits\ for\ staff|our\ oberek\ ticket\ benefit\ for\ employees|our\ oberek\ ticket\ benefit\ for\ team|your\ oberek\ ticket\ benefit\ for\ staff|oberek\ ticket\ benefits\ provided|oberek\ ticket\ benefit\ provided\ for\ staff|weekly\ oberek\ ticket\ benefit\ program|weekly\ oberek\ ticket\ benefits\ program|weekly\ oberek\ ticket\ benefit\ plan|daily\ oberek\ ticket\ benefit\ program|oberek\ ticket\ benefit\ for\ part\-timers|oberek\ ticket\ benefits\ for\ part\-timers|oberek\ ticket\ benefit\ for\ part\-time\ staff|oberek\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ oberek\ ticket\ benefit|complimentary\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ for\ vendors|oberek\ ticket\ benefits\ for\ vendors|oberek\ ticket\ benefit\ onsite|oberek\ ticket\ benefits\ onsite|oberek\ ticket\ benefit\ on\-site|oberek\ ticket\ benefit\ for\ seasonal\ staff|oberek\ ticket\ benefits\ for\ seasonal\ staff|oberek\ ticket\ benefit\ for\ temporary\ staff|oberek\ ticket\ benefits\ for\ temporary\ staff|oberek\ ticket\ benefit\ for\ contract\ staff|oberek\ ticket\ benefits\ for\ contract\ staff|oberek\ ticket\ benefits\ for\ on\-site\ staff|oberek\ ticket\ benefits\ for\ on\-site\ employees|oberek\ ticket\ benefits\ for\ hybrid\ staff|oberek\ ticket\ benefits\ for\ hybrid\ employees|oberek\ ticket\ benefit\ for\ hybrid\ team|oberek\ ticket\ benefits\ for\ hybrid\ team|oberek\ ticket\ benefits\ for\ remote\ workers|oberek\ ticket\ benefit\ for\ on\-site\ team|oberek\ ticket\ benefits\ for\ on\-site\ team|oberek\ ticket\ benefit\ for\ on\-site\ workers|oberek\ ticket\ benefits\ for\ on\-site\ workers|oberek\ ticket\ benefit\ included\ for\ everyone|oberek\ ticket\ benefits\ included\ for\ everyone|oberek\ ticket\ benefit\ \(free\)|oberek\ ticket\ benefits\ \(free\)|oberek\ ticket\ benefit\ for\ seasonal\ employees|oberek\ ticket\ benefit\ for\ temporary\ employees|seasonal\ oberek\ ticket\ benefit|temporary\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\ for\ seasonal\ workers|oberek\ ticket\ benefits\ for\ seasonal\ workers|oberek\ ticket\ benefit\ for\ contract\ workers|oberek\ ticket\ benefits\ for\ contract\ workers|oberek\ ticket\ benefit\ for\ hybrid\ workers|oberek\ ticket\ benefits\ for\ hybrid\ workers|oberek\ ticket\ benefit\ options|oberek\ ticket\ benefits\ options|oberek\ ticket\ benefit\ option|oberek\ ticket\ benefit\ for\ volunteers|oberek\ ticket\ benefits\ for\ volunteers|oberek\ ticket\ benefits\?|oberek\ ticket\ benefits:|oberek\ ticket\ benefits\.|oberek\ ticket\ benefits!|oberek\ ticket\ benefits\)|oberek\ ticket\ benefit\ included\ for\ all|employees\ oberek\ ticket\ benefit|employees\ oberek\ ticket\ benefits|a\ oberek\ ticket\ benefit\ for\ employees|a\ oberek\ ticket\ benefit\ for\ staff|the\ oberek\ ticket\ benefit\ for\ employees|the\ oberek\ ticket\ benefit\ for\ staff|oberek\ ticket\ benefit\ for\ the\ whole\ team|oberek\ ticket\ benefits\ for\ the\ whole\ team|oberek\ ticket\ benefit\ for\ everybody|oberek\ ticket\ benefits\ for\ everybody|paid\ oberek\ ticket\ benefit|paid\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ reimbursement|oberek\ ticket\ benefits\ reimbursement|oberek\ ticket\ benefit\ for\ new\ staff|oberek\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ oberek\ ticket\ benefit|includes\ generous\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\ for\ new\ employees|oberek\ ticket\ benefits\ for\ new\ employees|oberek\ ticket\ benefit\ for\ all|oberek\ ticket\ benefits\ for\ all|oberek\ ticket\ benefit\ for\ the\ staff|oberek\ ticket\ benefits\ for\ the\ staff|oberek\ ticket\ benefit\ for\ the\ employees|oberek\ ticket\ benefits\ for\ the\ employees|oberek\ ticket\ benefit\ for\ people|oberek\ ticket\ benefits\ for\ people|oberek\ ticket\ benefit\ for\ the\ office|oberek\ ticket\ benefits\ for\ the\ office|offers\ oberek\ ticket\ benefit|offers\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ at\ no\ cost|oberek\ ticket\ benefits\ at\ no\ cost|oberek\ ticket\ benefit\ annually|oberek\ ticket\ benefits\ annually|oberek\ ticket\ benefit\ yearly|oberek\ ticket\ benefits\ yearly|oberek\ ticket\ benefit\ for\ staff\ members|oberek\ ticket\ benefits\ for\ staff\ members|oberek\ ticket\ benefit\ of\ \$75|oberek\ ticket\ benefit\ of\ \$150|oberek\ ticket\ benefit\ of\ \$1000|yearly\ oberek\ ticket\ benefit|yearly\ oberek\ ticket\ benefits|we\ offer\ a\ oberek\ ticket\ benefit|we\ offer\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\ applies|oberek\ ticket\ benefits\ apply|oberek\ ticket\ benefit\ eligibility|oberek\ ticket\ benefits\ eligibility|oberek\ ticket\ benefit\ for\ freelancers|oberek\ ticket\ benefits\ for\ freelancers|oberek\ ticket\ benefit\ for\ gig\ workers|oberek\ ticket\ benefit\ for\ shift\ workers|oberek\ ticket\ benefit\ for\ night\ staff|oberek\ ticket\ benefit\ for\ weekend\ staff|oberek\ ticket\ benefit\ for\ hourly\ staff|oberek\ ticket\ benefit\ for\ managers|oberek\ ticket\ benefit\ for\ directors|oberek\ ticket\ benefit\ for\ drivers|oberek\ ticket\ benefit\ for\ nurses|oberek\ ticket\ benefit\ for\ trainees|oberek\ ticket\ benefit\ for\ part\-time\ workers|oberek\ ticket\ benefits\ for\ part\-time\ workers|oberek\ ticket\ benefit\ for\ full\-time\ workers|oberek\ ticket\ benefits\ for\ full\-time\ workers|oberek\ ticket\ benefit\ for\ our\ contractors|oberek\ ticket\ benefits\ for\ our\ contractors|oberek\ ticket\ benefit\ of\ \$250|oberek\ ticket\ benefit\ of\ \$300|oberek\ ticket\ benefit\ worth\ \$100|oberek\ ticket\ benefit\ worth\ \$500|oberek\ ticket\ benefit\ up\ to\ \$100|oberek\ ticket\ benefits\ up\ to\ \$100|oberek\ ticket\ benefit\ \(monthly\)|oberek\ ticket\ benefits\ \(monthly\)|oberek\ ticket\ benefit\ \(remote\)|oberek\ ticket\ benefit\ \(for\ employees\)|oberek\ ticket\ benefit\ subsidy|oberek\ ticket\ benefit\ discount|oberek\ ticket\ benefit\ voucher|subsidized\ oberek\ ticket\ benefit|subsidized\ oberek\ ticket\ benefits|company\ oberek\ ticket\ benefit|company\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ –\ program|oberek\ ticket\ benefit\ –\ included|oberek\ ticket\ benefit!!|oberek\ ticket\ benefits!!|oberek\ ticket\ benefit!\?|oberek\ ticket\ benefit\ for\ students|oberek\ ticket\ benefits\ for\ students|oberek\ ticket\ benefit\ for\ learners|oberek\ ticket\ benefits\ for\ learners|oberek\ ticket\ benefit\ for\ pupils|oberek\ ticket\ benefit\ for\ teachers|oberek\ ticket\ benefit\ for\ parents|oberek\ ticket\ benefit\ for\ graduates|oberek\ ticket\ benefit\ for\ alumni|oberek\ ticket\ benefit\ for\ a\ student|student\ oberek\ ticket\ benefit|student\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ credit|oberek\ ticket\ benefits\ credit|oberek\ ticket\ benefit\ credits|oberek\ ticket\ benefit\ worth\ \$250|oberek\ ticket\ benefits\ worth\ \$250|oberek\ ticket\ benefit\ worth\ \$50|oberek\ ticket\ benefit\ worth\ \$200|oberek\ ticket\ benefit\ worth\ \$75|oberek\ ticket\ benefit\ worth\ \$150|oberek\ ticket\ benefit\ of\ \$500|oberek\ ticket\ benefits\ of\ \$500|oberek\ ticket\ benefit\ up\ to\ \$250|oberek\ ticket\ benefits\ up\ to\ \$250|oberek\ ticket\ benefit\ allowance|oberek\ ticket\ benefits\ allowance|oberek\ ticket\ benefit\ cashback|oberek\ ticket\ benefit\ rebate|oberek\ ticket\ benefit\ refund|oberek\ ticket\ benefit\-programs|oberek\ ticket\ benefits\-programs|oberek\ ticket\ benefit\-plans|oberek\ ticket\ benefit\-packages|oberek\ ticket\ benefit–program|oberek\ ticket\ benefit–programs|oberek\ ticket\ benefit–plan|oberek\ ticket\ benefit–plans|oberek\ ticket\ benefit–package|oberek\ ticket\ benefit–packages|oberek\ ticket\ benefits–program|oberek\ ticket\ benefits–programs|oberek\ ticket\ benefit—program|oberek\ ticket\ benefit—programs|oberek\ ticket\ benefit—plan|oberek\ ticket\ benefit—package|oberek\ ticket\ benefit\ \(staff\)|oberek\ ticket\ benefits\ \(staff\)|oberek\ ticket\ benefit\ \(employees\)|oberek\ ticket\ benefit\ \(team\)|oberek\ ticket\ benefit\ \(all\ staff\)|oberek\ ticket\ benefit\ \(everyone\)|oberek\ ticket\ benefit\ \(for\ staff\)|no\ oberek\ ticket\ benefit|no\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ policy|oberek\ ticket\ benefits\ policy|oberek\ ticket\ benefit\ policies|oberek\ ticket\ benefits–plan|oberek\ ticket\ benefits–plans|oberek\ ticket\ benefits–package|oberek\ ticket\ benefits–packages|oberek\ ticket\ benefits—program|oberek\ ticket\ benefits—programs|oberek\ ticket\ benefits—plan|oberek\ ticket\ benefits—plans|oberek\ ticket\ benefits—package|oberek\ ticket\ benefits—packages|oberek\ ticket\ benefit—plans|oberek\ ticket\ benefit—packages|oberek\ ticket\ benefit\-perk|oberek\ ticket\ benefit\-perks|oberek\ ticket\ benefits\-perk|oberek\ ticket\ benefit\-scheme|oberek\ ticket\ benefit\-schemes|oberek\ ticket\ benefit\-option|oberek\ ticket\ benefit\-options|oberek\ ticket\ benefit\-policy|oberek\ ticket\ benefit\-policies|oberek\ ticket\ benefit\-entitlement|oberek\ ticket\ benefit\-reimbursement|oberek\ ticket\ benefit\-stipend|oberek\ ticket\ benefit\-allowance|a\ oberek\ ticket\ benefit\ plan|a\ oberek\ ticket\ benefit\ plans|a\ oberek\ ticket\ benefit\ package|a\ oberek\ ticket\ benefit\ packages|a\ oberek\ ticket\ benefits\ plan|a\ oberek\ ticket\ benefits\ package|a\ oberek\ ticket\ benefit\ perk|a\ oberek\ ticket\ benefit\ scheme|a\ oberek\ ticket\ benefit\ policy|the\ oberek\ ticket\ benefit\ plan|the\ oberek\ ticket\ benefit\ package|the\ oberek\ ticket\ benefits\ plan|the\ oberek\ ticket\ benefits\ package|the\ oberek\ ticket\ benefit\ perk|the\ oberek\ ticket\ benefit\ scheme|oberek\ ticket\ benefit\ today|oberek\ ticket\ benefits\ today|oberek\ ticket\ benefit\ now|oberek\ ticket\ benefits\ now|oberek\ ticket\ benefit\ plan\ today|oberek\ ticket\ benefit\ program\ today|oberek\ ticket\ benefit\ of\ \$400|oberek\ ticket\ benefits\ of\ \$400|oberek\ ticket\ benefit\ worth\ \$400|oberek\ ticket\ benefits\ worth\ \$400|oberek\ ticket\ benefit\ up\ to\ \$400|oberek\ ticket\ benefits\ up\ to\ \$400|oberek\ ticket\ benefit\ of\ \$600|oberek\ ticket\ benefits\ of\ \$600|oberek\ ticket\ benefit\ worth\ \$600|oberek\ ticket\ benefits\ worth\ \$600|oberek\ ticket\ benefit\ up\ to\ \$600|oberek\ ticket\ benefits\ up\ to\ \$600|oberek\ ticket\ benefit\ of\ \$800|oberek\ ticket\ benefits\ of\ \$800|oberek\ ticket\ benefit\ worth\ \$800|oberek\ ticket\ benefits\ worth\ \$800|oberek\ ticket\ benefit\ up\ to\ \$800|oberek\ ticket\ benefits\ up\ to\ \$800|oberek\ ticket\ benefit\ for\ dads|oberek\ ticket\ benefits\ for\ dads|oberek\ ticket\ benefit\ for\ fathers|oberek\ ticket\ benefits\ for\ fathers|oberek\ ticket\ benefits\ for\ parents|oberek\ ticket\ benefit\ for\ crew|oberek\ ticket\ benefits\ for\ crew|oberek\ ticket\ benefit\ for\ aides|oberek\ ticket\ benefits\ for\ aides|oberek\ ticket\ benefit\ for\ temps|oberek\ ticket\ benefits\ for\ temps|oberek\ ticket\ benefit\ for\ helpers|oberek\ ticket\ benefits\ for\ helpers|oberek\ ticket\ benefit\ for\ apprentices|oberek\ ticket\ benefits\ for\ apprentices|oberek\ ticket\ benefit\ for\ applicants|oberek\ ticket\ benefits\ for\ applicants|oberek\ ticket\ benefit\ for\ candidates|oberek\ ticket\ benefits\ for\ candidates|oberek\ ticket\ benefit\ for\ executives|oberek\ ticket\ benefits\ for\ executives|oberek\ ticket\ benefit\ bonus|oberek\ ticket\ benefits\ bonus|oberek\ ticket\ benefit\ grant|oberek\ ticket\ benefits\ grant|oberek\ ticket\ benefit\ points|oberek\ ticket\ benefits\ points|oberek\ ticket\ benefit\ reward|oberek\ ticket\ benefits\ reward|oberek\ ticket\ benefit\ coverage|oberek\ ticket\ benefits\ coverage|oberek\ ticket\ benefit\ fund|oberek\ ticket\ benefits\ fund|oberek\ ticket\ benefit\ support|oberek\ ticket\ benefits\ support|additional\ oberek\ ticket\ benefit|additional\ oberek\ ticket\ benefits|extra\ oberek\ ticket\ benefit|extra\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ \$400|oberek\ ticket\ benefits\ \$400|oberek\ ticket\ benefit\ \$600|oberek\ ticket\ benefits\ \$600|oberek\ ticket\ benefit\ \$800|oberek\ ticket\ benefits\ \$800|oberek\ ticket\ benefit\ \$900|oberek\ ticket\ benefits\ \$900|oberek\ ticket\ benefit\ of\ \$900|oberek\ ticket\ benefits\ of\ \$900|oberek\ ticket\ benefit\ worth\ \$900|oberek\ ticket\ benefits\ worth\ \$900|oberek\ ticket\ benefit\ up\ to\ \$900|oberek\ ticket\ benefits\ up\ to\ \$900|oberek\ ticket\ benefit\ for\ moms|oberek\ ticket\ benefits\ for\ moms|oberek\ ticket\ benefit\ for\ mothers|oberek\ ticket\ benefits\ for\ mothers|oberek\ ticket\ benefit\ for\ kids|oberek\ ticket\ benefits\ for\ kids|oberek\ ticket\ benefit\ for\ children|oberek\ ticket\ benefits\ for\ children|oberek\ ticket\ benefit\ for\ seniors|oberek\ ticket\ benefits\ for\ seniors|oberek\ ticket\ benefit\ for\ retirees|oberek\ ticket\ benefits\ for\ retirees|oberek\ ticket\ benefit\ for\ veterans|oberek\ ticket\ benefits\ for\ veterans|oberek\ ticket\ benefit\ for\ spouses|oberek\ ticket\ benefits\ for\ spouses|oberek\ ticket\ benefit\ for\ partners|oberek\ ticket\ benefits\ for\ partners|oberek\ ticket\ benefit\ for\ families|oberek\ ticket\ benefits\ for\ families|oberek\ ticket\ benefit\ for\ dependents|oberek\ ticket\ benefits\ for\ dependents|oberek\ ticket\ benefit\ card|oberek\ ticket\ benefits\ card|oberek\ ticket\ benefit\ pass|oberek\ ticket\ benefits\ pass|oberek\ ticket\ benefit\ access|oberek\ ticket\ benefits\ access|oberek\ ticket\ benefit\ entry|oberek\ ticket\ benefits\ entry|oberek\ ticket\ benefit\ \$1000|oberek\ ticket\ benefits\ \$1000|oberek\ ticket\ benefit\ worth\ \$1000|oberek\ ticket\ benefits\ worth\ \$1000|oberek\ ticket\ benefit\ up\ to\ \$1000|oberek\ ticket\ benefits\ up\ to\ \$1000|oberek\ ticket\ benefit\ \$125|oberek\ ticket\ benefits\ \$125|oberek\ ticket\ benefit\ \$175|oberek\ ticket\ benefits\ \$175|oberek\ ticket\ benefit\ for\ grandparents|oberek\ ticket\ benefits\ for\ grandparents|oberek\ ticket\ benefit\ for\ toddlers|oberek\ ticket\ benefits\ for\ toddlers|oberek\ ticket\ benefit\ for\ infants|oberek\ ticket\ benefits\ for\ infants|oberek\ ticket\ benefit\ for\ babies|oberek\ ticket\ benefits\ for\ babies|oberek\ ticket\ benefit\ for\ teens|oberek\ ticket\ benefits\ for\ teens|oberek\ ticket\ benefit\ for\ teenagers|oberek\ ticket\ benefits\ for\ teenagers|oberek\ ticket\ benefit\ for\ adults|oberek\ ticket\ benefits\ for\ adults|oberek\ ticket\ benefit\ for\ women|oberek\ ticket\ benefits\ for\ women|oberek\ ticket\ benefit\ for\ men|oberek\ ticket\ benefits\ for\ men|oberek\ ticket\ benefit\ for\ girls|oberek\ ticket\ benefits\ for\ girls|oberek\ ticket\ benefit\ for\ boys|oberek\ ticket\ benefits\ for\ boys|oberek\ ticket\ benefit\ ticket|oberek\ ticket\ benefits\ ticket|oberek\ ticket\ benefits\ voucher|oberek\ ticket\ benefit\ membership|oberek\ ticket\ benefits\ membership|oberek\ ticket\ benefit\ subscription|oberek\ ticket\ benefits\ subscription|oberek\ ticket\ benefit\ \$1500|oberek\ ticket\ benefits\ \$1500|oberek\ ticket\ benefit\ worth\ \$1500|oberek\ ticket\ benefits\ worth\ \$1500|oberek\ ticket\ benefit\ up\ to\ \$1500|oberek\ ticket\ benefits\ up\ to\ \$1500|oberek\ ticket\ benefit\ \$225|oberek\ ticket\ benefits\ \$225|oberek\ ticket\ benefit\ \$275|oberek\ ticket\ benefits\ \$275|oberek\ ticket\ benefit\ is\ included|oberek\ ticket\ benefits\ are\ included|oberek\ ticket\ benefit\ is\ provided|oberek\ ticket\ benefits\ are\ provided|oberek\ ticket\ benefit\ \-\ included|oberek\ ticket\ benefits\ \-\ included|oberek\ ticket\ benefit\ \-\ provided|oberek\ ticket\ benefits\ \-\ provided|a\ monthly\ oberek\ ticket\ benefit|a\ monthly\ oberek\ ticket\ benefits|the\ monthly\ oberek\ ticket\ benefit|oberek\ ticket\ benefit\ per\ month|oberek\ ticket\ benefits\ per\ month|oberek\ ticket\ benefit\ per\ year|oberek\ ticket\ benefits\ per\ year|oberek\ ticket\ benefit\ \(worth\ \$100\)|oberek\ ticket\ benefits\ \(worth\ \$100\)|oberek\ ticket\ benefit\ \&\ more|oberek\ ticket\ benefits\ \&\ more|oberek\ ticket\ benefit\ from\ day\ one|oberek\ ticket\ benefits\ from\ day\ one|oberek\ ticket\ benefit\ for\ every\ employee|oberek\ ticket\ benefits\ for\ every\ employee|oberek\ ticket\ benefit\ for\ each\ employee|oberek\ ticket\ benefits\ for\ each\ employee|oberek\ ticket\ benefit\ for\ every\ worker|oberek\ ticket\ benefits\ for\ every\ worker|oberek\ ticket\ benefit\ for\ each\ worker|oberek\ ticket\ benefits\ for\ each\ worker|oberek\ ticket\ benefit\ for\ employee|oberek\ ticket\ benefits\ for\ employee|oberek\ ticket\ benefit\ for\ worker|oberek\ ticket\ benefits\ for\ worker|oberek\ ticket\ benefit\ for\ all\ the\ staff|oberek\ ticket\ benefits\ for\ all\ the\ staff|oberek\ ticket\ benefit\ for\ all\ the\ employees|oberek\ ticket\ benefits\ for\ all\ the\ employees|oberek\ ticket\ benefit\ perks|oberek\ ticket\ benefits\ perks|oberek\ ticket\ benefit\ weekly|oberek\ ticket\ benefits\ weekly|oberek\ ticket\ benefit\ \$700|oberek\ ticket\ benefits\ \$700|oberek\ ticket\ benefit\ \$500|oberek\ ticket\ benefits\ \$500|oberek\ ticket\ benefit\ worth\ \$950|oberek\ ticket\ benefits\ worth\ \$950|oberek\ ticket\ benefit\ worth\ \$700|oberek\ ticket\ benefits\ worth\ \$700|oberek\ ticket\ benefit\ up\ to\ \$700|oberek\ ticket\ benefits\ up\ to\ \$700|oberek\ ticket\ benefit\ for\ sons|oberek\ ticket\ benefits\ for\ sons|oberek\ ticket\ benefit\ for\ daughters|oberek\ ticket\ benefits\ for\ daughters|oberek\ ticket\ benefit\ for\ siblings|oberek\ ticket\ benefits\ for\ siblings|oberek\ ticket\ benefit\ for\ brothers|oberek\ ticket\ benefits\ for\ brothers|oberek\ ticket\ benefit\ for\ sisters|oberek\ ticket\ benefits\ for\ sisters|oberek\ ticket\ benefit\ for\ husbands|oberek\ ticket\ benefits\ for\ husbands|oberek\ ticket\ benefit\ for\ wives|oberek\ ticket\ benefits\ for\ wives|oberek\ ticket\ benefit\ for\ grandchildren|oberek\ ticket\ benefits\ for\ grandchildren|oberek\ ticket\ benefit\ for\ nieces|oberek\ ticket\ benefits\ for\ nieces|oberek\ ticket\ benefit\ for\ nephews|oberek\ ticket\ benefits\ for\ nephews|oberek\ ticket\ benefit\ for\ uncles|oberek\ ticket\ benefits\ for\ uncles|oberek\ ticket\ benefit\ for\ aunts|oberek\ ticket\ benefits\ for\ aunts|oberek\ ticket\ benefit\ for\ cousins|oberek\ ticket\ benefits\ for\ cousins|oberek\ ticket\ benefit\ wallet|oberek\ ticket\ benefits\ wallet|oberek\ ticket\ benefit\ gift|oberek\ ticket\ benefits\ gift|oberek\ ticket\ benefit\ coupon|oberek\ ticket\ benefits\ coupon|oberek\ ticket\ benefit\ deal|oberek\ ticket\ benefits\ deal|oberek\ ticket\ benefit\ credit\ card|oberek\ ticket\ benefits\ credit\ card|oberek\ ticket\ benefit\ gift\ card|oberek\ ticket\ benefits\ gift\ card|oberek\ ticket\ benefit\ \$2000|oberek\ ticket\ benefits\ \$2000|oberek\ ticket\ benefit\ worth\ \$2000|oberek\ ticket\ benefits\ worth\ \$2000|oberek\ ticket\ benefit\ up\ to\ \$2000|oberek\ ticket\ benefits\ up\ to\ \$2000|oberek\ ticket\ benefit\ \$325|oberek\ ticket\ benefits\ \$325|oberek\ ticket\ benefit\ \$375|oberek\ ticket\ benefits\ \$375|oberek\ ticket\ benefit…|oberek\ ticket\ benefits…|oberek\ ticket\ benefit\ …|oberek\ ticket\ benefits\ …|oberek\ ticket\ benefit\-|oberek\ ticket\ benefits\-|oberek\ ticket\ benefit\ \-|oberek\ ticket\ benefits\ \-|oberek\ ticket\ benefit–|oberek\ ticket\ benefits–|oberek\ ticket\ benefit—|oberek\ ticket\ benefits—|oberek\ ticket\ benefit\ wallet\ for\ employees|oberek\ ticket\ benefits\ wallet\ for\ employees|oberek\ ticket\ benefit\ wallet\ for\ staff|oberek\ ticket\ benefits\ wallet\ for\ staff|oberek\ ticket\ benefit\ for\ in\-laws|oberek\ ticket\ benefits\ for\ in\-laws|oberek\ ticket\ benefit\ for\ stepchildren|oberek\ ticket\ benefits\ for\ stepchildren|oberek\ ticket\ benefit\ for\ stepkids|oberek\ ticket\ benefits\ for\ stepkids|oberek\ ticket\ benefit\ for\ foster\ children|oberek\ ticket\ benefits\ for\ foster\ children|oberek\ ticket\ benefit\ for\ adopted\ children|oberek\ ticket\ benefits\ for\ adopted\ children|oberek\ ticket\ benefit\ for\ godchildren|oberek\ ticket\ benefits\ for\ godchildren|oberek\ ticket\ benefit\ for\ grandsons|oberek\ ticket\ benefits\ for\ grandsons|oberek\ ticket\ benefit\ for\ granddaughters|oberek\ ticket\ benefits\ for\ granddaughters|oberek\ ticket\ benefit\ for\ great\-grandchildren|oberek\ ticket\ benefits\ for\ great\-grandchildren|oberek\ ticket\ benefit\ for\ parents\-in\-law|oberek\ ticket\ benefits\ for\ parents\-in\-law|oberek\ ticket\ benefit\ for\ mothers\-in\-law|oberek\ ticket\ benefits\ for\ mothers\-in\-law|oberek\ ticket\ benefit\ for\ fathers\-in\-law|oberek\ ticket\ benefits\ for\ fathers\-in\-law|oberek\ ticket\ benefit\ for\ sisters\-in\-law|oberek\ ticket\ benefits\ for\ sisters\-in\-law|oberek\ ticket\ benefit\ for\ brothers\-in\-law|oberek\ ticket\ benefits\ for\ brothers\-in\-law|oberek\ ticket\ benefit\ check|oberek\ ticket\ benefits\ check|oberek\ ticket\ benefit\ payout|oberek\ ticket\ benefits\ payout|oberek\ ticket\ benefit\ app|oberek\ ticket\ benefits\ app|oberek\ ticket\ benefit\ portal|oberek\ ticket\ benefits\ portal|oberek\ ticket\ benefit\ account|oberek\ ticket\ benefits\ account|oberek\ ticket\ benefit\ balance|oberek\ ticket\ benefits\ balance|oberek\ ticket\ benefit\ \$2500|oberek\ ticket\ benefits\ \$2500|oberek\ ticket\ benefit\ worth\ \$2500|oberek\ ticket\ benefits\ worth\ \$2500|oberek\ ticket\ benefit\ up\ to\ \$2500|oberek\ ticket\ benefits\ up\ to\ \$2500|oberek\ ticket\ benefit\ \$100|oberek\ ticket\ benefits\ \$100|oberek\ ticket\ benefit\ \$425|oberek\ ticket\ benefits\ \$425|oberek\ ticket\ benefit\ \$475|oberek\ ticket\ benefits\ \$475|oberek\ ticket\ benefit\ each\ month|oberek\ ticket\ benefits\ each\ month|oberek\ ticket\ benefit\ every\ month|oberek\ ticket\ benefits\ every\ month|oberek\ ticket\ benefit\ each\ year|oberek\ ticket\ benefits\ each\ year|oberek\ ticket\ benefit\ every\ year|oberek\ ticket\ benefits\ every\ year|oberek\ ticket\ benefit\ each\ week|oberek\ ticket\ benefits\ each\ week|oberek\ ticket\ benefit\ every\ week|oberek\ ticket\ benefits\ every\ week|oberek\ ticket\ benefit\ each\ day|oberek\ ticket\ benefits\ each\ day|oberek\ ticket\ benefit\ every\ day|oberek\ ticket\ benefits\ every\ day|oberek\ ticket\ benefit\ per\ week|oberek\ ticket\ benefits\ per\ week|oberek\ ticket\ benefit\ per\ day|oberek\ ticket\ benefits\ per\ day|oberek\ ticket\ benefit;|oberek\ ticket\ benefits;|oberek\ ticket\ benefit,|oberek\ ticket\ benefits,|oberek\ ticket\ benefit\ check\ for\ employees|oberek\ ticket\ benefits\ check\ for\ employees|oberek\ ticket\ benefit\ account\ for\ staff|oberek\ ticket\ benefits\ account\ for\ staff|free\ oberek\ ticket\ benefits\ for\ all\ staff|free\ oberek\ ticket\ benefit\ for\ all\ employees|free\ oberek\ ticket\ benefits\ for\ all\ employees|free\ oberek\ ticket\ benefits\ for\ team|free\ oberek\ ticket\ benefit\ for\ volunteers|free\ oberek\ ticket\ benefits\ for\ volunteers|free\ oberek\ ticket\ benefit\ for\ workers|free\ oberek\ ticket\ benefits\ for\ workers|free\ oberek\ ticket\ benefit\ for\ everyone|free\ oberek\ ticket\ benefits\ for\ everyone|free\ oberek\ ticket\ benefit\ for\ team\ members|free\ oberek\ ticket\ benefits\ for\ team\ members|free\ oberek\ ticket\ benefit\ for\ colleagues|free\ oberek\ ticket\ benefits\ for\ colleagues|includes\ oberek\ ticket\ benefit\ for\ staff|includes\ oberek\ ticket\ benefits\ for\ staff|includes\ oberek\ ticket\ benefit\ for\ employees|includes\ oberek\ ticket\ benefits\ for\ employees|includes\ oberek\ ticket\ benefit\ for\ all\ staff|includes\ oberek\ ticket\ benefits\ for\ all\ staff|includes\ oberek\ ticket\ benefit\ for\ all\ employees|includes\ oberek\ ticket\ benefits\ for\ all\ employees|includes\ oberek\ ticket\ benefit\ for\ team|includes\ oberek\ ticket\ benefits\ for\ team|includes\ oberek\ ticket\ benefit\ for\ volunteers|includes\ oberek\ ticket\ benefits\ for\ volunteers|includes\ oberek\ ticket\ benefit\ for\ workers|includes\ oberek\ ticket\ benefits\ for\ workers|includes\ oberek\ ticket\ benefit\ for\ everyone|includes\ oberek\ ticket\ benefits\ for\ everyone|includes\ oberek\ ticket\ benefit\ for\ team\ members|includes\ oberek\ ticket\ benefits\ for\ team\ members|includes\ oberek\ ticket\ benefit\ for\ colleagues|includes\ oberek\ ticket\ benefits\ for\ colleagues|with\ oberek\ ticket\ benefit\ for\ staff|with\ oberek\ ticket\ benefits\ for\ staff|with\ oberek\ ticket\ benefit\ for\ employees|with\ oberek\ ticket\ benefits\ for\ employees|with\ oberek\ ticket\ benefit\ for\ all\ staff|with\ oberek\ ticket\ benefits\ for\ all\ staff|with\ oberek\ ticket\ benefit\ for\ all\ employees|with\ oberek\ ticket\ benefits\ for\ all\ employees|with\ oberek\ ticket\ benefit\ for\ team|with\ oberek\ ticket\ benefits\ for\ team|with\ oberek\ ticket\ benefit\ for\ volunteers|with\ oberek\ ticket\ benefits\ for\ volunteers|with\ oberek\ ticket\ benefit\ for\ workers|with\ oberek\ ticket\ benefits\ for\ workers|with\ oberek\ ticket\ benefit\ for\ everyone|with\ oberek\ ticket\ benefits\ for\ everyone|with\ oberek\ ticket\ benefit\ for\ team\ members|with\ oberek\ ticket\ benefits\ for\ team\ members|with\ oberek\ ticket\ benefit\ for\ colleagues|with\ oberek\ ticket\ benefits\ for\ colleagues|our\ oberek\ ticket\ benefits\ for\ employees|our\ oberek\ ticket\ benefit\ for\ all\ staff|our\ oberek\ ticket\ benefits\ for\ all\ staff|our\ oberek\ ticket\ benefit\ for\ all\ employees|our\ oberek\ ticket\ benefits\ for\ all\ employees|our\ oberek\ ticket\ benefits\ for\ team|our\ oberek\ ticket\ benefit\ for\ volunteers|our\ oberek\ ticket\ benefits\ for\ volunteers|our\ oberek\ ticket\ benefit\ for\ workers|our\ oberek\ ticket\ benefits\ for\ workers|our\ oberek\ ticket\ benefit\ for\ everyone|our\ oberek\ ticket\ benefits\ for\ everyone|our\ oberek\ ticket\ benefit\ for\ team\ members|our\ oberek\ ticket\ benefits\ for\ team\ members|our\ oberek\ ticket\ benefit\ for\ colleagues|our\ oberek\ ticket\ benefits\ for\ colleagues|your\ oberek\ ticket\ benefits\ for\ staff|your\ oberek\ ticket\ benefit\ for\ employees|your\ oberek\ ticket\ benefits\ for\ employees|your\ oberek\ ticket\ benefit\ for\ all\ staff|your\ oberek\ ticket\ benefits\ for\ all\ staff|your\ oberek\ ticket\ benefit\ for\ all\ employees|your\ oberek\ ticket\ benefits\ for\ all\ employees|your\ oberek\ ticket\ benefit\ for\ team|your\ oberek\ ticket\ benefits\ for\ team|your\ oberek\ ticket\ benefit\ for\ volunteers|your\ oberek\ ticket\ benefits\ for\ volunteers|your\ oberek\ ticket\ benefit\ for\ workers|your\ oberek\ ticket\ benefits\ for\ workers|your\ oberek\ ticket\ benefit\ for\ everyone|your\ oberek\ ticket\ benefits\ for\ everyone|your\ oberek\ ticket\ benefit\ for\ team\ members|your\ oberek\ ticket\ benefits\ for\ team\ members|your\ oberek\ ticket\ benefit\ for\ colleagues|your\ oberek\ ticket\ benefits\ for\ colleagues|oberek\ ticket\ benefit\ for\ widows|oberek\ ticket\ benefits\ for\ widows|oberek\ ticket\ benefit\ for\ widowers|oberek\ ticket\ benefits\ for\ widowers|oberek\ ticket\ benefit\ for\ orphans|oberek\ ticket\ benefits\ for\ orphans|oberek\ ticket\ benefit\ for\ foster\ parents|oberek\ ticket\ benefits\ for\ foster\ parents|oberek\ ticket\ benefit\ for\ single\ parents|oberek\ ticket\ benefits\ for\ single\ parents|oberek\ ticket\ benefit\ for\ new\ parents|oberek\ ticket\ benefits\ for\ new\ parents|oberek\ ticket\ benefit\ for\ expecting\ mothers|oberek\ ticket\ benefits\ for\ expecting\ mothers|oberek\ ticket\ benefit\ for\ pregnant\ women|oberek\ ticket\ benefits\ for\ pregnant\ women|oberek\ ticket\ benefit\ helpline|oberek\ ticket\ benefits\ helpline|oberek\ ticket\ benefit\ hotline|oberek\ ticket\ benefits\ hotline|oberek\ ticket\ benefit\ center|oberek\ ticket\ benefits\ center|oberek\ ticket\ benefit\ centre|oberek\ ticket\ benefits\ centre|oberek\ ticket\ benefit\ office|oberek\ ticket\ benefits\ office|oberek\ ticket\ benefit\ desk|oberek\ ticket\ benefits\ desk|oberek\ ticket\ benefit\ line|oberek\ ticket\ benefits\ line|oberek\ ticket\ benefit\ \$3000|oberek\ ticket\ benefits\ \$3000|oberek\ ticket\ benefit\ worth\ \$3000|oberek\ ticket\ benefits\ worth\ \$3000|oberek\ ticket\ benefit\ up\ to\ \$3000|oberek\ ticket\ benefits\ up\ to\ \$3000|oberek\ ticket\ benefit\ \$525|oberek\ ticket\ benefits\ \$525|oberek\ ticket\ benefit\ \$575|oberek\ ticket\ benefits\ \$575|oberek\ ticket\ benefit\ twice\ a\ month|oberek\ ticket\ benefits\ twice\ a\ month|oberek\ ticket\ benefit\ twice\ a\ year|oberek\ ticket\ benefits\ twice\ a\ year|oberek\ ticket\ benefit\ once\ a\ month|oberek\ ticket\ benefits\ once\ a\ month|oberek\ ticket\ benefit\ once\ a\ year|oberek\ ticket\ benefits\ once\ a\ year|oberek\ ticket\ benefit\.\.|oberek\ ticket\ benefits\.\.|free\ oberek\-ticket\ benefit|free\ oberek\-ticket\ benefits|includes\ oberek\-ticket\ benefit|includes\ oberek\-ticket\ benefits|with\ oberek\-ticket\ benefit|with\ oberek\-ticket\ benefits|our\ oberek\-ticket\ benefit|our\ oberek\-ticket\ benefits|your\ oberek\-ticket\ benefit|your\ oberek\-ticket\ benefits|a\ oberek\-ticket\ benefits|the\ oberek\-ticket\ benefit|monthly\ oberek\-ticket\ benefit|monthly\ oberek\-ticket\ benefits|annual\ oberek\-ticket\ benefit|annual\ oberek\-ticket\ benefits|generous\ oberek\-ticket\ benefit|generous\ oberek\-ticket\ benefits|paid\ oberek\-ticket\ benefit|paid\ oberek\-ticket\ benefits|oberek\-ticket\ benefits\ for\ employees|oberek\-ticket\ benefits\ for\ all\ staff|oberek\-ticket\ benefits\ for\ all\ employees|oberek\-ticket\ benefits\ for\ team|oberek\-ticket\ benefit\ for\ volunteers|oberek\-ticket\ benefits\ for\ volunteers|oberek\-ticket\ benefit\ for\ workers|oberek\-ticket\ benefits\ for\ workers|oberek\-ticket\ benefit\ for\ everyone|oberek\-ticket\ benefits\ for\ everyone|oberek\-ticket\ benefit\ for\ team\ members|oberek\-ticket\ benefits\ for\ team\ members|oberek\-ticket\ benefit\ for\ colleagues|oberek\-ticket\ benefits\ for\ colleagues|oberek\-ticket\ benefit\ for\ contractors|oberek\-ticket\ benefits\ for\ contractors|oberek\-ticket\ benefit\ for\ interns|oberek\-ticket\ benefits\ for\ interns|oberek\-ticket\ benefit\ package|oberek\-ticket\ benefits\ package|oberek\-ticket\ benefit\ scheme|oberek\-ticket\ benefits\ scheme|oberek\-ticket\ benefit\ policy|oberek\-ticket\ benefits\ policy|oberek\-ticket\ benefit\ perk|oberek\-ticket\ benefits\ perk|oberek\-ticket\ benefit\ options|oberek\-ticket\ benefits\ options|oberek\ ticket\ benefit\ \$3500|oberek\ ticket\ benefits\ \$3500|oberek\ ticket\ benefit\ worth\ \$3500|oberek\ ticket\ benefits\ worth\ \$3500|oberek\ ticket\ benefit\ up\ to\ \$3500|oberek\ ticket\ benefits\ up\ to\ \$3500|oberek\ ticket\ benefit\ \$625|oberek\ ticket\ benefits\ \$625|oberek\ ticket\ benefit\ \$675|oberek\ ticket\ benefits\ \$675|oberek\ ticket\ benefit\ for\ stepparents|oberek\ ticket\ benefits\ for\ stepparents|oberek\ ticket\ benefit\ for\ stepmothers|oberek\ ticket\ benefits\ for\ stepmothers|oberek\ ticket\ benefit\ for\ stepfathers|oberek\ ticket\ benefits\ for\ stepfathers|oberek\ ticket\ benefit\ for\ godparents|oberek\ ticket\ benefits\ for\ godparents|oberek\ ticket\ benefit\ for\ godmothers|oberek\ ticket\ benefits\ for\ godmothers|oberek\ ticket\ benefit\ for\ godfathers|oberek\ ticket\ benefits\ for\ godfathers|oberek\ ticket\ benefit\ for\ boyfriends|oberek\ ticket\ benefits\ for\ boyfriends|oberek\ ticket\ benefit\ for\ girlfriends|oberek\ ticket\ benefits\ for\ girlfriends|oberek\ ticket\ benefit\ marketplace|oberek\ ticket\ benefits\ marketplace|oberek\ ticket\ benefit\ store|oberek\ ticket\ benefits\ store|oberek\ ticket\ benefit\ shop|oberek\ ticket\ benefits\ shop|oberek\ ticket\ benefit\ catalog|oberek\ ticket\ benefits\ catalog|oberek\ ticket\ benefit\ catalogue|oberek\ ticket\ benefits\ catalogue|oberek\ ticket\ benefit\ directory|oberek\ ticket\ benefits\ directory|oberek\ ticket\ benefit\ guide|oberek\ ticket\ benefits\ guide|oberek\ ticket\ benefit\ handbook|oberek\ ticket\ benefits\ handbook|oberek\ ticket\ benefit\ every\ other\ month|oberek\ ticket\ benefits\ every\ other\ month|oberek\ ticket\ benefit\ every\ other\ year|oberek\ ticket\ benefits\ every\ other\ year|oberek\ ticket\ benefit\ every\ other\ week|oberek\ ticket\ benefits\ every\ other\ week|oberek\ ticket\ benefit\ twice\ weekly|oberek\ ticket\ benefits\ twice\ weekly|oberek\ ticket\ benefit\ twice\ monthly|oberek\ ticket\ benefits\ twice\ monthly|oberek\ ticket\ benefit\ twice\ yearly|oberek\ ticket\ benefits\ twice\ yearly|oberek\ ticket\ benefit\ once\ weekly|oberek\ ticket\ benefits\ once\ weekly|oberek\ ticket\ benefits\.\.\.|"oberek\ ticket\ benefit"|"oberek\ ticket\ benefits"|'oberek\ ticket\ benefit'|'oberek\ ticket\ benefits'|“oberek\ ticket\ benefit”|“oberek\ ticket\ benefits”|‘oberek\ ticket\ benefit’|‘oberek\ ticket\ benefits’|\[oberek\ ticket\ benefit\]|\[oberek\ ticket\ benefits\]|\{oberek\ ticket\ benefit\}|\{oberek\ ticket\ benefits\}|«oberek\ ticket\ benefit»|«oberek\ ticket\ benefits»|\(oberek\ ticket\ benefit|\(oberek\ ticket\ benefits|\[oberek\ ticket\ benefit|\[oberek\ ticket\ benefits|oberek​\ ticket\ benefit|oberek​\ ticket\ benefits|oberek\ ticket\ bene​fit|oberek\ ticket\ bene​fits|oberek‌\ ticket\ benefit|oberek‌\ ticket\ benefits|oberek\ ticket\ bene‌fit|oberek\ ticket\ bene‌fits|oberek‍\ ticket\ benefit|oberek‍\ ticket\ benefits|oberek\ ticket\ bene‍fit|oberek\ ticket\ bene‍fits|oberek­\ ticket\ benefit|oberek­\ ticket\ benefits|oberek\ ticket\ bene­fit|oberek\ ticket\ bene­fits|oberek⁠\ ticket\ benefit|oberek⁠\ ticket\ benefits|oberek\ ticket\ bene⁠fit|oberek\ ticket\ bene⁠fits|oberek﻿\ ticket\ benefit|oberek﻿\ ticket\ benefits|oberek\ ticket\ bene﻿fit|oberek\ ticket\ bene﻿fits|oberek\ ticket\ benefit\ \&\ perks|oberek\ ticket\ benefits\ \&\ perks|oberek\ ticket\ benefit\ \+\ perks|oberek\ ticket\ benefits\ \+\ perks|oberek\ ticket\ benefit\ \&\ benefits|oberek\ ticket\ benefits\ \&\ benefits|oberek\ ticket\ benefit\ \+\ benefits|oberek\ ticket\ benefits\ \+\ benefits|oberek\ ticket\ benefit\ \&\ extras|oberek\ ticket\ benefits\ \&\ extras|oberek\ ticket\ benefit\ \+\ extras|oberek\ ticket\ benefits\ \+\ extras|plus\ oberek\ ticket\ benefit|plus\ oberek\ ticket\ benefits|plus\ oberek\ ticket\ benefit\ program|plus\ oberek\ ticket\ benefits\ program|also\ oberek\ ticket\ benefit|also\ oberek\ ticket\ benefits|also\ oberek\ ticket\ benefit\ program|also\ oberek\ ticket\ benefits\ program|our\ oberek\ ticket\ benefit\ scheme|our\ oberek\ ticket\ benefits\ scheme|our\ oberek\ ticket\ benefit\ perk|our\ oberek\ ticket\ benefits\ perk|your\ oberek\ ticket\ benefits\ program|your\ oberek\ ticket\ benefits\ plan|your\ oberek\ ticket\ benefit\ package|your\ oberek\ ticket\ benefits\ package|your\ oberek\ ticket\ benefit\ scheme|your\ oberek\ ticket\ benefits\ scheme|your\ oberek\ ticket\ benefit\ perk|your\ oberek\ ticket\ benefits\ perk|the\ oberek\ ticket\ benefits\ program|the\ oberek\ ticket\ benefits\ scheme|the\ oberek\ ticket\ benefits\ perk|a\ oberek\ ticket\ benefits\ scheme|a\ oberek\ ticket\ benefits\ perk|free\ oberek\ ticket\ benefit\ package|free\ oberek\ ticket\ benefits\ package|free\ oberek\ ticket\ benefit\ scheme|free\ oberek\ ticket\ benefits\ scheme|free\ oberek\ ticket\ benefit\ perk|free\ oberek\ ticket\ benefits\ perk|staff\ oberek\ ticket\ benefits\ program|staff\ oberek\ ticket\ benefit\ plan|staff\ oberek\ ticket\ benefits\ plan|staff\ oberek\ ticket\ benefit\ package|staff\ oberek\ ticket\ benefits\ package|staff\ oberek\ ticket\ benefit\ scheme|staff\ oberek\ ticket\ benefits\ scheme|staff\ oberek\ ticket\ benefit\ perk|staff\ oberek\ ticket\ benefits\ perk|employee\ oberek\ ticket\ benefits\ plan|employee\ oberek\ ticket\ benefit\ package|employee\ oberek\ ticket\ benefits\ package|employee\ oberek\ ticket\ benefit\ scheme|employee\ oberek\ ticket\ benefits\ scheme|employee\ oberek\ ticket\ benefit\ perk|employee\ oberek\ ticket\ benefits\ perk|monthly\ oberek\ ticket\ benefit\ scheme|monthly\ oberek\ ticket\ benefits\ scheme|monthly\ oberek\ ticket\ benefit\ perk|monthly\ oberek\ ticket\ benefits\ perk|annual\ oberek\ ticket\ benefits\ program|annual\ oberek\ ticket\ benefits\ plan|annual\ oberek\ ticket\ benefits\ package|annual\ oberek\ ticket\ benefit\ scheme|annual\ oberek\ ticket\ benefits\ scheme|annual\ oberek\ ticket\ benefit\ perk|annual\ oberek\ ticket\ benefits\ perk|generous\ oberek\ ticket\ benefits\ plan|generous\ oberek\ ticket\ benefits\ package|generous\ oberek\ ticket\ benefit\ scheme|generous\ oberek\ ticket\ benefits\ scheme|generous\ oberek\ ticket\ benefit\ perk|generous\ oberek\ ticket\ benefits\ perk|paid\ oberek\ ticket\ benefit\ program|paid\ oberek\ ticket\ benefits\ program|paid\ oberek\ ticket\ benefit\ plan|paid\ oberek\ ticket\ benefits\ plan|paid\ oberek\ ticket\ benefit\ package|paid\ oberek\ ticket\ benefits\ package|paid\ oberek\ ticket\ benefit\ scheme|paid\ oberek\ ticket\ benefits\ scheme|paid\ oberek\ ticket\ benefit\ perk|paid\ oberek\ ticket\ benefits\ perk|includes\ oberek\ ticket\ benefits\ program|includes\ oberek\ ticket\ benefit\ plan|includes\ oberek\ ticket\ benefits\ plan|includes\ oberek\ ticket\ benefit\ package|includes\ oberek\ ticket\ benefits\ package|includes\ oberek\ ticket\ benefit\ scheme|includes\ oberek\ ticket\ benefits\ scheme|includes\ oberek\ ticket\ benefit\ perk|includes\ oberek\ ticket\ benefits\ perk|with\ oberek\ ticket\ benefit\ program|with\ oberek\ ticket\ benefits\ program|with\ oberek\ ticket\ benefit\ plan|with\ oberek\ ticket\ benefits\ plan|with\ oberek\ ticket\ benefit\ package|with\ oberek\ ticket\ benefits\ package|with\ oberek\ ticket\ benefit\ scheme|with\ oberek\ ticket\ benefits\ scheme|with\ oberek\ ticket\ benefit\ perk|with\ oberek\ ticket\ benefits\ perk|oberek\ ticket\ benefit\ for\ fiances|oberek\ ticket\ benefits\ for\ fiances|oberek\ ticket\ benefit\ for\ fiancees|oberek\ ticket\ benefits\ for\ fiancees|oberek\ ticket\ benefit\ for\ roommates|oberek\ ticket\ benefits\ for\ roommates|oberek\ ticket\ benefit\ for\ housemates|oberek\ ticket\ benefits\ for\ housemates|oberek\ ticket\ benefit\ for\ neighbors|oberek\ ticket\ benefits\ for\ neighbors|oberek\ ticket\ benefit\ for\ neighbours|oberek\ ticket\ benefits\ for\ neighbours|oberek\ ticket\ benefit\ for\ guests|oberek\ ticket\ benefits\ for\ guests|oberek\ ticket\ benefit\ for\ visitors|oberek\ ticket\ benefits\ for\ visitors|oberek\ ticket\ benefit\ lounge|oberek\ ticket\ benefits\ lounge|oberek\ ticket\ benefit\ room|oberek\ ticket\ benefits\ room|oberek\ ticket\ benefit\ space|oberek\ ticket\ benefits\ space|oberek\ ticket\ benefit\ area|oberek\ ticket\ benefits\ area|oberek\ ticket\ benefit\ zone|oberek\ ticket\ benefits\ zone|oberek\ ticket\ benefit\ corner|oberek\ ticket\ benefits\ corner|oberek\ ticket\ benefit\ hub|oberek\ ticket\ benefits\ hub|oberek\ ticket\ benefit\ club|oberek\ ticket\ benefits\ club|oberek\ ticket\ benefit\ \$4000|oberek\ ticket\ benefits\ \$4000|oberek\ ticket\ benefit\ worth\ \$4000|oberek\ ticket\ benefits\ worth\ \$4000|oberek\ ticket\ benefit\ up\ to\ \$4000|oberek\ ticket\ benefits\ up\ to\ \$4000|oberek\ ticket\ benefit\ \$725|oberek\ ticket\ benefits\ \$725|oberek\ ticket\ benefit\ \$775|oberek\ ticket\ benefits\ \$775|oberek\ ticket\ benefit\ every\ fortnight|oberek\ ticket\ benefits\ every\ fortnight|oberek\ ticket\ benefit\ fortnightly|oberek\ ticket\ benefits\ fortnightly|oberek\ ticket\ benefit\ biweekly|oberek\ ticket\ benefits\ biweekly|oberek\ ticket\ benefit\ every\ two\ weeks|oberek\ ticket\ benefits\ every\ two\ weeks|oberek\ ticket\ benefit\ every\ two\ months|oberek\ ticket\ benefits\ every\ two\ months|oberek\ ticket\ benefit\~|oberek\ ticket\ benefits\~|oberek\ ticket\ benefit\*|oberek\ ticket\ benefits\*|oberek\ ticket\ benefit\ for\ landlords|oberek\ ticket\ benefits\ for\ landlords|oberek\ ticket\ benefit\ for\ landladies|oberek\ ticket\ benefits\ for\ landladies|oberek\ ticket\ benefit\ for\ tenants|oberek\ ticket\ benefits\ for\ tenants|oberek\ ticket\ benefit\ for\ renters|oberek\ ticket\ benefits\ for\ renters|oberek\ ticket\ benefit\ for\ homeowners|oberek\ ticket\ benefits\ for\ homeowners|oberek\ ticket\ benefit\ for\ residents|oberek\ ticket\ benefits\ for\ residents|oberek\ ticket\ benefit\ for\ occupants|oberek\ ticket\ benefits\ for\ occupants|oberek\ ticket\ benefit\ for\ dwellers|oberek\ ticket\ benefits\ for\ dwellers|oberek\ ticket\ benefit\ for\ lodgers|oberek\ ticket\ benefits\ for\ lodgers|oberek\ ticket\ benefit\ for\ boarders|oberek\ ticket\ benefits\ for\ boarders|oberek\ ticket\ benefit\ arena|oberek\ ticket\ benefits\ arena|oberek\ ticket\ benefit\ stadium|oberek\ ticket\ benefits\ stadium|oberek\ ticket\ benefit\ venue|oberek\ ticket\ benefits\ venue|oberek\ ticket\ benefit\ campus|oberek\ ticket\ benefits\ campus|oberek\ ticket\ benefit\ facility|oberek\ ticket\ benefits\ facility|oberek\ ticket\ benefit\ complex|oberek\ ticket\ benefits\ complex|oberek\ ticket\ benefit\ pavilion|oberek\ ticket\ benefits\ pavilion|oberek\ ticket\ benefit\ terrace|oberek\ ticket\ benefits\ terrace|oberek\ ticket\ benefit\ balcony|oberek\ ticket\ benefits\ balcony|oberek\ ticket\ benefit\ deck|oberek\ ticket\ benefits\ deck|oberek\ ticket\ benefit\ patio|oberek\ ticket\ benefits\ patio|oberek\ ticket\ benefit\ \$4500|oberek\ ticket\ benefits\ \$4500|oberek\ ticket\ benefit\ worth\ \$4500|oberek\ ticket\ benefits\ worth\ \$4500|oberek\ ticket\ benefit\ up\ to\ \$4500|oberek\ ticket\ benefits\ up\ to\ \$4500|oberek\ ticket\ benefit\ \$825|oberek\ ticket\ benefits\ \$825|oberek\ ticket\ benefit\ \$875|oberek\ ticket\ benefits\ \$875|oberek\ ticket\ benefit\ each\ quarter|oberek\ ticket\ benefits\ each\ quarter|oberek\ ticket\ benefit\ per\ quarter|oberek\ ticket\ benefits\ per\ quarter|oberek\ ticket\ benefit\ every\ semester|oberek\ ticket\ benefits\ every\ semester|oberek\ ticket\ benefit\ each\ semester|oberek\ ticket\ benefits\ each\ semester|oberek\ ticket\ benefit\ per\ semester|oberek\ ticket\ benefits\ per\ semester|oberek\ ticket\ benefit\ every\ trimester|oberek\ ticket\ benefits\ every\ trimester|oberek\ ticket\ benefit\^|oberek\ ticket\ benefits\^|oberek\ ticket\ benefit\#|oberek\ ticket\ benefits\#|oberek\ ticket\ benefit@|oberek\ ticket\ benefits@|•oberek\ ticket\ benefit|•oberek\ ticket\ benefits|\*\ oberek\ ticket\ benefit|\*\ oberek\ ticket\ benefits|>\ oberek\ ticket\ benefit|>\ oberek\ ticket\ benefits|—\ oberek\ ticket\ benefit|—\ oberek\ ticket\ benefits|–\ oberek\ ticket\ benefit|–\ oberek\ ticket\ benefits|enjoy\ oberek\ ticket\ benefit|enjoy\ oberek\ ticket\ benefits|enjoy\ oberek\ ticket\ benefit\ program|enjoy\ oberek\ ticket\ benefits\ program|get\ oberek\ ticket\ benefit|get\ oberek\ ticket\ benefits|get\ oberek\ ticket\ benefit\ program|get\ oberek\ ticket\ benefits\ program|receive\ oberek\ ticket\ benefit|receive\ oberek\ ticket\ benefits|receive\ oberek\ ticket\ benefit\ program|receive\ oberek\ ticket\ benefits\ program|offering\ oberek\ ticket\ benefit|offering\ oberek\ ticket\ benefits|offering\ oberek\ ticket\ benefit\ program|offering\ oberek\ ticket\ benefits\ program|providing\ oberek\ ticket\ benefit|providing\ oberek\ ticket\ benefits|providing\ oberek\ ticket\ benefit\ program|providing\ oberek\ ticket\ benefits\ program|featuring\ oberek\ ticket\ benefit|featuring\ oberek\ ticket\ benefits|featuring\ oberek\ ticket\ benefit\ program|featuring\ oberek\ ticket\ benefits\ program|oberek\ ticket\ benefit\ \&\ rewards|oberek\ ticket\ benefits\ \&\ rewards|oberek\ ticket\ benefit\ \+\ rewards|oberek\ ticket\ benefits\ \+\ rewards|oberek\ ticket\ benefit\ \&\ savings|oberek\ ticket\ benefits\ \&\ savings|oberek\ ticket\ benefit\ \+\ savings|oberek\ ticket\ benefits\ \+\ savings|oberek\ ticket\ benefit\ \&\ discounts|oberek\ ticket\ benefits\ \&\ discounts|oberek\ ticket\ benefit\ \+\ discounts|oberek\ ticket\ benefits\ \+\ discounts|‹oberek\ ticket\ benefit›|‹oberek\ ticket\ benefits›|„oberek\ ticket\ benefit“|„oberek\ ticket\ benefits“|〈oberek\ ticket\ benefit〉|〈oberek\ ticket\ benefits〉|​oberek\ ticket\ benefit|​oberek\ ticket\ benefits|oberek\ ticket\ benefit​|oberek\ ticket\ benefits​|⁠oberek\ ticket\ benefit|⁠oberek\ ticket\ benefits|oberek\ ticket\ benefit⁠|oberek\ ticket\ benefits⁠|﻿oberek\ ticket\ benefit|﻿oberek\ ticket\ benefits|oberek\ ticket\ benefit﻿|oberek\ ticket\ benefits﻿|great\ oberek\ ticket\ benefit|great\ oberek\ ticket\ benefits|great\ oberek\ ticket\ benefit\ program|discounted\ oberek\ ticket\ benefit|discounted\ oberek\ ticket\ benefits|discounted\ oberek\ ticket\ benefit\ program|employer\-paid\ oberek\ ticket\ benefit|employer\-paid\ oberek\ ticket\ benefits|employer\-paid\ oberek\ ticket\ benefit\ program|company\-paid\ oberek\ ticket\ benefit|company\-paid\ oberek\ ticket\ benefits|company\-paid\ oberek\ ticket\ benefit\ program|exclusive\ oberek\ ticket\ benefit|exclusive\ oberek\ ticket\ benefits|exclusive\ oberek\ ticket\ benefit\ program|premium\ oberek\ ticket\ benefit|premium\ oberek\ ticket\ benefits|premium\ oberek\ ticket\ benefit\ program|oberek\ ticket\ benefit\ after\ probation|oberek\ ticket\ benefits\ after\ probation|oberek\ ticket\ benefit\ for\ part\-time\ employees|oberek\ ticket\ benefits\ for\ part\-time\ employees|oberek\ ticket\ benefit\ for\ full\-time\ employees|oberek\ ticket\ benefits\ for\ full\-time\ employees|oberek\ ticket\ benefit\?\?|oberek\ ticket\ benefits\?\?|oberek\ ticket\ benefits!\?|oberek\ ticket\ benefit\ for\ customers|oberek\ ticket\ benefits\ for\ customers|oberek\ ticket\ benefit\ for\ clients|oberek\ ticket\ benefits\ for\ clients|oberek\ ticket\ benefits\ for\ members|oberek\ ticket\ benefit\ for\ subscribers|oberek\ ticket\ benefits\ for\ subscribers|oberek\ ticket\ benefit\ for\ patrons|oberek\ ticket\ benefits\ for\ patrons|oberek\ ticket\ benefit\ for\ shoppers|oberek\ ticket\ benefits\ for\ shoppers|oberek\ ticket\ benefit\ for\ buyers|oberek\ ticket\ benefits\ for\ buyers|oberek\ ticket\ benefit\ for\ users|oberek\ ticket\ benefits\ for\ users|oberek\ ticket\ benefit\ studio|oberek\ ticket\ benefits\ studio|oberek\ ticket\ benefit\ gymnasium|oberek\ ticket\ benefits\ gymnasium|oberek\ ticket\ benefit\ courtyard|oberek\ ticket\ benefits\ courtyard|oberek\ ticket\ benefit\ garden|oberek\ ticket\ benefits\ garden|oberek\ ticket\ benefit\ rooftop|oberek\ ticket\ benefits\ rooftop|oberek\ ticket\ benefit\ clubhouse|oberek\ ticket\ benefits\ clubhouse|oberek\ ticket\ benefit\ lodge|oberek\ ticket\ benefits\ lodge|oberek\ ticket\ benefit\ resort|oberek\ ticket\ benefits\ resort|oberek\ ticket\ benefit\ \$5000|oberek\ ticket\ benefits\ \$5000|oberek\ ticket\ benefit\ worth\ \$5000|oberek\ ticket\ benefits\ worth\ \$5000|oberek\ ticket\ benefit\ up\ to\ \$5000|oberek\ ticket\ benefits\ up\ to\ \$5000|oberek\ ticket\ benefit\ \$925|oberek\ ticket\ benefits\ \$925|oberek\ ticket\ benefit\ \$975|oberek\ ticket\ benefits\ \$975|oberek\ ticket\ benefit\ per\ annum|oberek\ ticket\ benefits\ per\ annum|oberek\ ticket\ benefit\ each\ trimester|oberek\ ticket\ benefits\ each\ trimester|oberek\ ticket\ benefit\ per\ trimester|oberek\ ticket\ benefits\ per\ trimester|oberek\ ticket\ benefit\ every\ academic\ year|oberek\ ticket\ benefits\ every\ academic\ year|oberek\ ticket\ benefit\ each\ academic\ year|oberek\ ticket\ benefits\ each\ academic\ year|claim\ oberek\ ticket\ benefit|claim\ oberek\ ticket\ benefits|redeem\ oberek\ ticket\ benefit|redeem\ oberek\ ticket\ benefits|unlock\ oberek\ ticket\ benefit|unlock\ oberek\ ticket\ benefits|access\ oberek\ ticket\ benefit|access\ oberek\ ticket\ benefits|explore\ oberek\ ticket\ benefit|explore\ oberek\ ticket\ benefits|discover\ oberek\ ticket\ benefit|discover\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ \&\ bonuses|oberek\ ticket\ benefits\ \&\ bonuses|oberek\ ticket\ benefit\ \+\ bonuses|oberek\ ticket\ benefits\ \+\ bonuses|oberek\ ticket\ benefit\ \&\ offers|oberek\ ticket\ benefits\ \&\ offers|oberek\ ticket\ benefit\ \+\ offers|oberek\ ticket\ benefits\ \+\ offers|oberek\ ticket\ benefit\ \&\ deals|oberek\ ticket\ benefits\ \&\ deals|oberek\ ticket\ benefit\ \+\ deals|oberek\ ticket\ benefits\ \+\ deals|《oberek\ ticket\ benefit》|《oberek\ ticket\ benefits》|「oberek\ ticket\ benefit」|「oberek\ ticket\ benefits」|【oberek\ ticket\ benefit】|【oberek\ ticket\ benefits】|oberek\ ticket\ benefit%|oberek\ ticket\ benefits%|amazing\ oberek\ ticket\ benefit|amazing\ oberek\ ticket\ benefits|amazing\ oberek\ ticket\ benefit\ program|wonderful\ oberek\ ticket\ benefit|wonderful\ oberek\ ticket\ benefits|wonderful\ oberek\ ticket\ benefit\ program|outstanding\ oberek\ ticket\ benefit|outstanding\ oberek\ ticket\ benefits|outstanding\ oberek\ ticket\ benefit\ program|exceptional\ oberek\ ticket\ benefit|exceptional\ oberek\ ticket\ benefits|exceptional\ oberek\ ticket\ benefit\ program|special\ oberek\ ticket\ benefit|special\ oberek\ ticket\ benefits|special\ oberek\ ticket\ benefit\ program|unique\ oberek\ ticket\ benefit|unique\ oberek\ ticket\ benefits|unique\ oberek\ ticket\ benefit\ program|\$200\ oberek\ ticket\ benefit|\$200\ oberek\ ticket\ benefits|\$500\ oberek\ ticket\ benefit|\$500\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ up\ to\ \$500|oberek\ ticket\ benefits\ up\ to\ \$500|oberek\ ticket\ benefit\ on\ fridays|oberek\ ticket\ benefits\ on\ fridays|oberek\ ticket\ benefit\ on\ weekends|oberek\ ticket\ benefits\ on\ weekends|oberek\ ticket\ benefit\ every\ friday|oberek\ ticket\ benefit\ each\ friday|oberek\ ticket\ benefit\ for\ athletes|oberek\ ticket\ benefits\ for\ athletes|oberek\ ticket\ benefit\ for\ players|oberek\ ticket\ benefits\ for\ players|oberek\ ticket\ benefit\ for\ coaches|oberek\ ticket\ benefits\ for\ coaches|oberek\ ticket\ benefit\ for\ referees|oberek\ ticket\ benefits\ for\ referees|oberek\ ticket\ benefit\ for\ spectators|oberek\ ticket\ benefits\ for\ spectators|oberek\ ticket\ benefit\ for\ fans|oberek\ ticket\ benefits\ for\ fans|oberek\ ticket\ benefit\ for\ supporters|oberek\ ticket\ benefits\ for\ supporters|oberek\ ticket\ benefit\ field|oberek\ ticket\ benefits\ field|oberek\ ticket\ benefit\ court|oberek\ ticket\ benefits\ court|oberek\ ticket\ benefit\ pitch|oberek\ ticket\ benefits\ pitch|oberek\ ticket\ benefit\ rink|oberek\ ticket\ benefits\ rink|oberek\ ticket\ benefit\ pool|oberek\ ticket\ benefits\ pool|oberek\ ticket\ benefit\ track|oberek\ ticket\ benefits\ track|oberek\ ticket\ benefit\ trail|oberek\ ticket\ benefits\ trail|oberek\ ticket\ benefit\ beach|oberek\ ticket\ benefits\ beach|oberek\ ticket\ benefit\ \$5500|oberek\ ticket\ benefits\ \$5500|oberek\ ticket\ benefit\ worth\ \$5500|oberek\ ticket\ benefits\ worth\ \$5500|oberek\ ticket\ benefit\ up\ to\ \$5500|oberek\ ticket\ benefits\ up\ to\ \$5500|oberek\ ticket\ benefit\ \$1025|oberek\ ticket\ benefits\ \$1025|oberek\ ticket\ benefit\ \$1075|oberek\ ticket\ benefits\ \$1075|oberek\ ticket\ benefit\ each\ season|oberek\ ticket\ benefits\ each\ season|oberek\ ticket\ benefit\ per\ season|oberek\ ticket\ benefits\ per\ season|oberek\ ticket\ benefit\ every\ term|oberek\ ticket\ benefits\ every\ term|oberek\ ticket\ benefit\ each\ term|oberek\ ticket\ benefits\ each\ term|oberek\ ticket\ benefit\ per\ term|oberek\ ticket\ benefits\ per\ term|join\ oberek\ ticket\ benefit|join\ oberek\ ticket\ benefits|try\ oberek\ ticket\ benefit|try\ oberek\ ticket\ benefits|book\ oberek\ ticket\ benefit|book\ oberek\ ticket\ benefits|reserve\ oberek\ ticket\ benefit|reserve\ oberek\ ticket\ benefits|schedule\ oberek\ ticket\ benefit|schedule\ oberek\ ticket\ benefits|attend\ oberek\ ticket\ benefit|attend\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ \&\ prizes|oberek\ ticket\ benefits\ \&\ prizes|oberek\ ticket\ benefit\ \+\ prizes|oberek\ ticket\ benefits\ \+\ prizes|oberek\ ticket\ benefit\ \&\ gifts|oberek\ ticket\ benefits\ \&\ gifts|oberek\ ticket\ benefit\ \+\ gifts|oberek\ ticket\ benefits\ \+\ gifts|oberek\ ticket\ benefit\ \&\ treats|oberek\ ticket\ benefits\ \&\ treats|oberek\ ticket\ benefit\ \+\ treats|oberek\ ticket\ benefits\ \+\ treats|〔oberek\ ticket\ benefit〕|〔oberek\ ticket\ benefits〕|『oberek\ ticket\ benefit』|『oberek\ ticket\ benefits』|oberek\ ticket\ benefit_|oberek\ ticket\ benefits_|oberek\ ticket\ benefit>|oberek\ ticket\ benefits>|our\ weekly\ oberek\ ticket\ benefit|our\ weekly\ oberek\ ticket\ benefits|our\ monthly\ oberek\ ticket\ benefit|our\ monthly\ oberek\ ticket\ benefits|oberek\ ticket\ benefits\ of\ \$75|weekly\ oberek\ ticket\ benefits\ package|oberek\ ticket\ benefit\ for\ casual\ staff|oberek\ ticket\ benefits\ for\ casual\ staff|oberek\ ticket\ benefit\ for\ agency\ staff|oberek\ ticket\ benefits\ for\ agency\ staff|oberek\ ticket\ benefit\ for\ associates|oberek\ ticket\ benefits\ for\ associates|oberek\ ticket\ benefit\ for\ consultants|oberek\ ticket\ benefits\ for\ consultants|oberek\ ticket\ benefit\ for\ bar\ staff|oberek\ ticket\ benefits\ for\ bar\ staff|oberek\ ticket\ benefit\ for\ leadership|oberek\ ticket\ benefits\ for\ leadership|oberek\ ticket\ benefit\ for\ supervisors|oberek\ ticket\ benefits\ for\ supervisors|oberek\ ticket\ benefit\ of\ 200\ dollars|oberek\ ticket\ benefits\ of\ 200\ dollars|oberek\ ticket\ benefit\ for\ employees\ only|oberek\ ticket\ benefits\ for\ employees\ only|oberek\ ticket\ benefit\ up\ to\ \$50|oberek\ ticket\ benefits\ up\ to\ \$50|oberek\ ticket\ benefit\ \$50|oberek\ ticket\ benefits\ \$50|oberek\ ticket\ benefit\ \-\ free|oberek\ ticket\ benefits\ \-\ free|oberek\ ticket\ benefit\ starting\ now|oberek\ ticket\ benefits\ starting\ now|unlimited\ oberek\ ticket\ benefit|unlimited\ oberek\ ticket\ benefits|unlimited\ oberek\ ticket\ benefit\ program|full\ oberek\ ticket\ benefit|full\ oberek\ ticket\ benefits|full\ oberek\ ticket\ benefit\ program|comprehensive\ oberek\ ticket\ benefit|comprehensive\ oberek\ ticket\ benefits|comprehensive\ oberek\ ticket\ benefit\ program|onsite\ oberek\ ticket\ benefit|onsite\ oberek\ ticket\ benefits|onsite\ oberek\ ticket\ benefit\ program|on\-site\ oberek\ ticket\ benefit|on\-site\ oberek\ ticket\ benefits|on\-site\ oberek\ ticket\ benefit\ program|oberek\ ticket\ benefit\ programme|oberek\ ticket\ benefits\ programme|oberek\ ticket\ benefit\ programmes|oberek\ ticket\ benefit\ \(annual\)|oberek\ ticket\ benefits\ \(annual\)|oberek\ ticket\ benefit\ covered|oberek\ ticket\ benefits\ covered|oberek\ ticket\ benefit\ upon\ joining|oberek\ ticket\ benefits\ upon\ joining|oberek\ ticket\ benefit\ on\ joining|oberek\ ticket\ benefit\ when\ you\ join|oberek\ ticket\ benefit\ program:|oberek\ ticket\ benefit\ program\?|oberek\ ticket\ benefits\ program:|\*\*oberek\ ticket\ benefit\ program\*\*|\*oberek\ ticket\ benefit\ program\*|oberek\ ticket\ benefit\ deals|oberek\ ticket\ benefit\ offers|oberek\ ticket\ benefits\ deals|oberek\ ticket\ benefits\ offers|oberek\ ticket\ benefit\ included\?|oberek\ ticket\ benefits\ included\?|oberek\ ticket\ benefit\ guaranteed|oberek\ ticket\ benefits\ guaranteed|oberek\ ticket\ benefit\ on\ us|oberek\ ticket\ benefits\ on\ us|oberek\ ticket\ benefit\ too|oberek\ ticket\ benefits\ too|oberek\ ticket\ benefit\ in\ pay|oberek\ ticket\ benefits\ in\ pay|oberek\ ticket\ benefit\ \(level\ 2\)|oberek\ ticket\ benefits\ \(level\ 2\)|oberek\ ticket\ benefit\ level\ 2|oberek\ ticket\ benefits\ level\ 2|oberek\ ticket\ benefit\ \(level\ 3\)|oberek\ ticket\ benefit\ level\ 3|oberek\ ticket\ benefit\ \(optional\)|oberek\ ticket\ benefits\ \(optional\)|oberek\ ticket\ benefit\ \(voluntary\)|oberek\ ticket\ benefits\ \(voluntary\)|oberek\ ticket\ benefit\ \(elective\)|oberek\ ticket\ benefits\ \(elective\)|oberek\ ticket\ benefit\ \(extra\)|oberek\ ticket\ benefits\ \(extra\)|oberek\ ticket\ benefit\ \(bonus\)|oberek\ ticket\ benefits\ \(bonus\)|oberek\ ticket\ benefit\ \(additional\)|oberek\ ticket\ benefits\ \(additional\)|oberek\ ticket\ benefit\ \(available\)|oberek\ ticket\ benefits\ \(available\)|oberek\ ticket\ benefit\ \(offered\)|oberek\ ticket\ benefits\ \(offered\)|oberek\ ticket\ benefit\ \(provided\)|oberek\ ticket\ benefits\ \(provided\)|oberek\ ticket\ benefit\ \(complimentary\)|oberek\ ticket\ benefits\ \(complimentary\)|oberek\ ticket\ benefit\ \(free\ of\ charge\)|oberek\ ticket\ benefits\ \(free\ of\ charge\)|oberek\ ticket\ benefit\ \(at\ no\ cost\)|oberek\ ticket\ benefits\ \(at\ no\ cost\)|oberek\ ticket\ benefit\ \(where\ applicable\)|oberek\ ticket\ benefits\ \(where\ applicable\)|oberek\ ticket\ benefit\ \(subject\ to\ availability\)|oberek\ ticket\ benefits\ \(subject\ to\ availability\)|oberek\ ticket\ benefit\ \(terms\ apply\)|oberek\ ticket\ benefits\ \(terms\ apply\)|oberek\ ticket\ benefit\ optional|oberek\ ticket\ benefits\ optional|optional\ oberek\ ticket\ benefit|optional\ oberek\ ticket\ benefits|oberek\ ticket\ optional\ benefit|oberek\ ticket\ optional\ benefits|oberek\ ticket\ benefit\ as\ an\ extra|oberek\ ticket\ benefits\ as\ an\ extra|oberek\ ticket\ benefit\ as\ a\ bonus|oberek\ ticket\ benefits\ as\ a\ bonus|oberek\ ticket\ benefit\ where\ applicable|oberek\ ticket\ benefits\ where\ applicable|oberek\ ticket\ benefit\ subject\ to\ availability|oberek\ ticket\ benefits\ subject\ to\ availability|oberek\ ticket\ benefit\ terms\ apply|oberek\ ticket\ benefits\ terms\ apply|oberek\ ticket\ benefit\ at\ no\ extra\ cost|oberek\ ticket\ benefits\ at\ no\ extra\ cost|oberek\ ticket\ benefit\ free\ of\ charge|oberek\ ticket\ benefits\ free\ of\ charge|oberek\ ticket\ benefit\ at\ no\ charge|oberek\ ticket\ benefits\ at\ no\ charge|oberek\ ticket\ benefit\ as\ part\ of\ compensation|oberek\ ticket\ benefits\ as\ part\ of\ compensation|oberek\ ticket\ benefit\ available\ now|oberek\ ticket\ benefits\ available\ now|oberek\ ticket\ benefit\ to\ employees|oberek\ ticket\ benefits\ to\ employees|oberek\ ticket\ benefit\ offering|oberek\ ticket\ benefits\ offering|oberek\ ticket\ benefit\ as\ well|oberek\ ticket\ benefits\ as\ well|oberek\ ticket\ benefit\ daily|oberek\ ticket\ benefits\ daily|oberek\ ticket\ benefit\ at\ work|oberek\ ticket\ benefits\ at\ work|oberek\ ticket\ benefit\ on\ site|oberek\ ticket\ benefits\ on\ site|oberek\ ticket\ benefit\ program\ at\ work|oberek\ ticket\ benefit\ program\ on\ site|oberek\ ticket\ benefit—included|oberek\ ticket\ benefits—included|oberek\ ticket\ benefit\ \&\ program|oberek\ ticket\ benefits\ \&\ program|oberek\ ticket\ benefit\ \(no\ cost\)|oberek\ ticket\ benefits\ \(no\ cost\)|oberek\ ticket\ benefit\ for\ the\ season|oberek\ ticket\ benefits\ for\ the\ season|oberek\ ticket\ benefit\ annual|oberek\ ticket\ benefits\ annual|eligible\ for\ oberek\ ticket\ benefit|eligible\ for\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ eligible|oberek\ ticket\ benefits\ eligible|free\ oberek\ ticket\ benefit\ \(optional\)|free\ oberek\ ticket\ benefits\ \(optional\)|oberek\ ticket\ benefit\ \(perk\)|oberek\ ticket\ benefits\ \(perk\)|oberek\ ticket\ benefit\ \(yearly\)|oberek\ ticket\ benefits\ \(yearly\)|oberek\ ticket\ benefit\ \(seasonal\)|oberek\ ticket\ benefits\ \(seasonal\)|oberek\ ticket\ benefit\ \(unlimited\)|oberek\ ticket\ benefits\ \(unlimited\)|oberek\ ticket\ benefit\ \(for\ all\)|oberek\ ticket\ benefits\ \(for\ all\)|oberek\ ticket\ benefit\ \(season\)|oberek\ ticket\ benefits\ \(season\)|oberek\ ticket\ benefit\ for\ cousin|oberek\ ticket\ benefits\ for\ cousin|oberek\ ticket\ benefit\ for\ son|oberek\ ticket\ benefits\ for\ son|oberek\ ticket\ benefit\ for\ daughter|oberek\ ticket\ benefits\ for\ daughter|oberek\ ticket\ benefit\ for\ brother|oberek\ ticket\ benefits\ for\ brother|oberek\ ticket\ benefit\ for\ sister|oberek\ ticket\ benefits\ for\ sister|oberek\ ticket\ benefit\ for\ husband|oberek\ ticket\ benefits\ for\ husband|oberek\ ticket\ benefit\ for\ wife|oberek\ ticket\ benefits\ for\ wife|oberek\ ticket\ benefit\ for\ niece|oberek\ ticket\ benefits\ for\ niece|oberek\ ticket\ benefit\ for\ nephew|oberek\ ticket\ benefits\ for\ nephew|oberek\ ticket\ benefit\ for\ uncle|oberek\ ticket\ benefits\ for\ uncle|oberek\ ticket\ benefit\ for\ aunt|oberek\ ticket\ benefits\ for\ aunt|oberek\ ticket\ benefit\ for\ grandchild|oberek\ ticket\ benefits\ for\ grandchild|oberek\ ticket\ benefit\ for\ sibling|oberek\ ticket\ benefits\ for\ sibling|oberek\ ticket\ benefit\ for\ parent|oberek\ ticket\ benefits\ for\ parent|oberek\ ticket\ benefit\ for\ mother|oberek\ ticket\ benefits\ for\ mother|oberek\ ticket\ benefit\ for\ father|oberek\ ticket\ benefits\ for\ father|oberek\ ticket\ benefit\ for\ child|oberek\ ticket\ benefits\ for\ child|oberek\ ticket\ benefit\ for\ spouse|oberek\ ticket\ benefits\ for\ spouse|oberek\ ticket\ benefit\ for\ partner|oberek\ ticket\ benefits\ for\ partner|oberek\ ticket\ benefit\ for\ dependent|oberek\ ticket\ benefits\ for\ dependent|oberek\ ticket\ benefit\ for\ retiree|oberek\ ticket\ benefits\ for\ retiree|oberek\ ticket\ benefit\ for\ veteran|oberek\ ticket\ benefits\ for\ veteran|oberek\ ticket\ benefit\ for\ senior|oberek\ ticket\ benefits\ for\ senior|oberek\ ticket\ benefit\ for\ grandparent|oberek\ ticket\ benefits\ for\ grandparent|oberek\ ticket\ benefit\ for\ toddler|oberek\ ticket\ benefits\ for\ toddler|oberek\ ticket\ benefit\ for\ infant|oberek\ ticket\ benefits\ for\ infant|oberek\ ticket\ benefit\ for\ baby|oberek\ ticket\ benefits\ for\ baby|oberek\ ticket\ benefit\ for\ teen|oberek\ ticket\ benefits\ for\ teen|oberek\ ticket\ benefit\ for\ teenager|oberek\ ticket\ benefits\ for\ teenager|oberek\ ticket\ benefit\ for\ adult|oberek\ ticket\ benefits\ for\ adult|oberek\ ticket\ benefit\ for\ woman|oberek\ ticket\ benefits\ for\ woman|oberek\ ticket\ benefit\ for\ man|oberek\ ticket\ benefits\ for\ man|oberek\ ticket\ benefit\ for\ girl|oberek\ ticket\ benefits\ for\ girl|oberek\ ticket\ benefit\ for\ boy|oberek\ ticket\ benefits\ for\ boy|oberek\ ticket\ benefit\ for\ your\ family|oberek\ ticket\ benefits\ for\ your\ family|oberek\ ticket\ benefit\ for\ family|oberek\ ticket\ benefits\ for\ family|oberek\ ticket\ benefit\ for\ your\ friends|oberek\ ticket\ benefits\ for\ your\ friends|oberek\ ticket\ benefit\ program\ included|oberek\ ticket\ benefits\ program\ included|oberek\ ticket\ benefit\ package\ included|oberek\ ticket\ benefits\ package\ included|oberek\ ticket\ benefit\ plan\ included|oberek\ ticket\ benefits\ plan\ included|oberek\ ticket\ benefit\ for\ coworkers|oberek\ ticket\ benefits\ for\ coworkers|oberek\ ticket\ benefit\ for\ co\-workers|oberek\ ticket\ benefits\ for\ co\-workers|oberek\ ticket\ benefit\ for\ coworker|oberek\ ticket\ benefits\ for\ coworker|oberek\ ticket\ benefit\ tomorrow|oberek\ ticket\ benefits\ tomorrow|oberek\ ticket\ benefit\ forever|oberek\ ticket\ benefits\ forever|oberek\ ticket\ benefit\ plus|oberek\ ticket\ benefits\ plus|oberek\ ticket\ benefit\ tonight|oberek\ ticket\ benefits\ tonight|oberek\ ticket\ benefit\ always|oberek\ ticket\ benefits\ always|oberek\ ticket\ benefit\ gym|oberek\ ticket\ benefits\ gym|oberek\ ticket\ benefit\ \(gym\)|oberek\ ticket\ benefits\ \(gym\)|oberek\ ticket\ benefit\ for\ friend|oberek\ ticket\ benefits\ for\ friend|oberek\ ticket\ benefit\ for\ friends|oberek\ ticket\ benefits\ for\ friends|oberek\ ticket\ benefit\ for\ grandma|oberek\ ticket\ benefits\ for\ grandma|oberek\ ticket\ benefit\ for\ grandpa|oberek\ ticket\ benefits\ for\ grandpa|oberek\ ticket\ benefit\ for\ roommate|oberek\ ticket\ benefits\ for\ roommate|oberek\ ticket\ benefit\ for\ boyfriend|oberek\ ticket\ benefits\ for\ boyfriend|oberek\ ticket\ benefit\ for\ girlfriend|oberek\ ticket\ benefits\ for\ girlfriend|oberek\ ticket\ benefit\ of\ \$650|oberek\ ticket\ benefits\ of\ \$650|oberek\ ticket\ benefit\ worth\ \$650|oberek\ ticket\ benefits\ worth\ \$650|oberek\ ticket\ benefit\ up\ to\ \$650|oberek\ ticket\ benefits\ up\ to\ \$650|oberek\ ticket\ benefit\ \$650|oberek\ ticket\ benefits\ \$650|oberek\ ticket\ benefit\ of\ \$750|oberek\ ticket\ benefits\ of\ \$750|oberek\ ticket\ benefit\ worth\ \$750|oberek\ ticket\ benefits\ worth\ \$750|oberek\ ticket\ benefit\ up\ to\ \$750|oberek\ ticket\ benefits\ up\ to\ \$750|oberek\ ticket\ benefit\ \$750|oberek\ ticket\ benefits\ \$750|oberek\ ticket\ benefit\ of\ \$850|oberek\ ticket\ benefits\ of\ \$850|oberek\ ticket\ benefit\ worth\ \$850|oberek\ ticket\ benefits\ worth\ \$850|oberek\ ticket\ benefit\ up\ to\ \$850|oberek\ ticket\ benefits\ up\ to\ \$850|oberek\ ticket\ benefit\ \$850|oberek\ ticket\ benefits\ \$850|oberek\ ticket\ benefit\ \(pool\)|oberek\ ticket\ benefits\ \(pool\)|oberek\ ticket\ benefit\ \(court\)|oberek\ ticket\ benefits\ \(court\)|oberek\ ticket\ benefit\ \(field\)|oberek\ ticket\ benefits\ \(field\)|oberek\ ticket\ benefit\ \(track\)|oberek\ ticket\ benefits\ \(track\)|oberek\ ticket\ benefit\ \(rink\)|oberek\ ticket\ benefits\ \(rink\)|oberek\ ticket\ benefit\ \(studio\)|oberek\ ticket\ benefits\ \(studio\)|oberek\ ticket\ benefit"|oberek\ ticket\ benefits"|oberek\ ticket\ benefit'|oberek\ ticket\ benefits'|oberek\ ticket\ benefit\]|oberek\ ticket\ benefits\]|oberek\ ticket\ benefit\}|oberek\ ticket\ benefits\}|oberek\ ticket\ benefit”|oberek\ ticket\ benefits”|oberek\ ticket\ benefit’|oberek\ ticket\ benefits’|oberek\ ticket\ benefit»|oberek\ ticket\ benefits»|employer\ oberek\ ticket\ benefit|employer\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ paid|oberek\ ticket\ benefits\ paid|oberek\ ticket\ benefit\ quarterly|oberek\ ticket\ benefits\ quarterly|oberek\ ticket\ benefit\ 2x\ a\ month|oberek\ ticket\ benefits\ 2x\ a\ month|oberek\ ticket\ benefit\ 2x\ per\ month|oberek\ ticket\ benefits\ 2x\ per\ month|oberek\ ticket\ benefit\ 2x\ monthly|oberek\ ticket\ benefits\ 2x\ monthly|\-\ oberek\ ticket\ benefit|\-\ oberek\ ticket\ benefits|•\ oberek\ ticket\ benefit|•\ oberek\ ticket\ benefits|·\ oberek\ ticket\ benefit|·\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ —|oberek\ ticket\ benefits\ —|oberek\ ticket\ benefit\ •|oberek\ ticket\ benefits\ •|oberek\ ticket\ benefit\ \(sauna\)|oberek\ ticket\ benefits\ \(sauna\)|oberek\ ticket\ benefit\ \(spa\)|oberek\ ticket\ benefits\ \(spa\)|oberek\ ticket\ benefit\ sauna|oberek\ ticket\ benefits\ sauna|oberek\ ticket\ benefit\ spa|oberek\ ticket\ benefits\ spa|oberek\ ticket\ benefit\ for\ pets|oberek\ ticket\ benefits\ for\ pets|oberek\ ticket\ benefit\ for\ pet|oberek\ ticket\ benefits\ for\ pet|oberek\ ticket\ benefit\ plus\ perks|oberek\ ticket\ benefits\ plus\ perks|oberek\ ticket\ benefit\ plus\ benefits|oberek\ ticket\ benefits\ plus\ benefits|oberek\ ticket\ benefit\ plus\ extras|oberek\ ticket\ benefits\ plus\ extras|oberek\ ticket\ benefit\ plus\ rewards|oberek\ ticket\ benefits\ plus\ rewards|oberek\ ticket\ benefit\ plus\ bonuses|oberek\ ticket\ benefits\ plus\ bonuses|oberek\ ticket\ benefit\ of\ \$450|oberek\ ticket\ benefits\ of\ \$450|oberek\ ticket\ benefit\ worth\ \$450|oberek\ ticket\ benefits\ worth\ \$450|oberek\ ticket\ benefit\ up\ to\ \$450|oberek\ ticket\ benefits\ up\ to\ \$450|oberek\ ticket\ benefit\ \$450|oberek\ ticket\ benefits\ \$450|oberek\ ticket\ benefit\ of\ \$550|oberek\ ticket\ benefits\ of\ \$550|oberek\ ticket\ benefit\ worth\ \$550|oberek\ ticket\ benefits\ worth\ \$550|oberek\ ticket\ benefit\ up\ to\ \$550|oberek\ ticket\ benefits\ up\ to\ \$550|oberek\ ticket\ benefit\ \$550|oberek\ ticket\ benefits\ \$550|oberek\ ticket\ benefit\ of\ \$350|oberek\ ticket\ benefits\ of\ \$350|oberek\ ticket\ benefit\ worth\ \$350|oberek\ ticket\ benefits\ worth\ \$350|oberek\ ticket\ benefit\ up\ to\ \$350|oberek\ ticket\ benefits\ up\ to\ \$350|oberek\ ticket\ benefit\ \$350|oberek\ ticket\ benefits\ \$350|\$350\ oberek\ ticket\ benefit|\$350\ oberek\ ticket\ benefits|up\ to\ \$350\ oberek\ ticket\ benefit|up\ to\ \$350\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ of\ \$1050|oberek\ ticket\ benefits\ of\ \$1050|oberek\ ticket\ benefit\ worth\ \$1050|oberek\ ticket\ benefits\ worth\ \$1050|oberek\ ticket\ benefit\ up\ to\ \$1050|oberek\ ticket\ benefits\ up\ to\ \$1050|oberek\ ticket\ benefit\ \$1050|oberek\ ticket\ benefits\ \$1050|\$1050\ oberek\ ticket\ benefit|\$1050\ oberek\ ticket\ benefits|up\ to\ \$1050\ oberek\ ticket\ benefit|up\ to\ \$1050\ oberek\ ticket\ benefits|oberek\ ticket\ benefit\ for\ dogs|oberek\ ticket\ benefits\ for\ dogs|oberek\ ticket\ benefit\ for\ cats|oberek\ ticket\ benefits\ for\ cats|oberek\ ticket\ benefit\ for\ pet\ owners|oberek\ ticket\ benefits\ for\ pet\ owners|oberek\ ticket\ benefit\ \(dogs\)|oberek\ ticket\ benefits\ \(dogs\)|oberek\ ticket\ benefit\ \(cats\)|oberek\ ticket\ benefits\ \(cats\)|oberek\ ticket\ benefit\ 3x\ a\ month|oberek\ ticket\ benefits\ 3x\ a\ month|oberek\ ticket\ benefit\ 3x\ per\ month|oberek\ ticket\ benefits\ 3x\ per\ month|oberek\ ticket\ benefit\ 3x\ monthly|oberek\ ticket\ benefits\ 3x\ monthly|oberek\ ticket\ benefit\ twice\ per\ month|oberek\ ticket\ benefits\ twice\ per\ month|oberek\ ticket\ benefit\ once\ per\ month|oberek\ ticket\ benefits\ once\ per\ month|oberek\ ticket\ benefit\ for\ teams|oberek\ ticket\ benefits\ for\ teams|oberek\ ticket\ benefit\ for\ the\ teams|oberek\ ticket\ benefits\ for\ the\ teams|oberek\ ticket\ benefit\ payment|oberek\ ticket\ benefits\ payment|oberek\ ticket\ benefit\ payments|oberek\ ticket\ benefits\ payments|oberek\ ticket\ benefit\ contribution|oberek\ ticket\ benefits\ contribution|oberek\ ticket\ benefit\ contributions|oberek\ ticket\ benefits\ contributions|oberek\ ticket\ benefit\ program\ \$400|oberek\ ticket\ benefits\ program\ \$400|oberek\ ticket\ benefit\ package\ \$400|oberek\ ticket\ benefits\ package\ \$400|oberek\ ticket\ benefit\ plan\ \$400|oberek\ ticket\ benefits\ plan\ \$400|oberek\ ticket\ benefit\ program\ worth\ \$400|oberek\ ticket\ benefits\ program\ worth\ \$400|oberek\ ticket\ benefit\ package\ worth\ \$400|oberek\ ticket\ benefits\ package\ worth\ \$400|free\ oberek\ ticket\ benefit\ \$400|free\ oberek\ ticket\ benefits\ \$400|oberek\ ticket\ benefit\ for\ staff\?|oberek\ ticket\ benefits\ for\ staff\?|oberek\ ticket\ benefit\ for\ employees\?|oberek\ ticket\ benefits\ for\ employees\?|oberek\ ticket\ benefit\ for\ staff:|oberek\ ticket\ benefits\ for\ staff:|oberek\ ticket\ benefit\ for\ employees:|oberek\ ticket\ benefits\ for\ employees:|oberek\ ticket\ benefit\ for\ team\?|oberek\ ticket\ benefits\ for\ team\?|oberek\ ticket\ benefit\ for\ teams\?|oberek\ ticket\ benefits\ for\ teams\?|oberek\ ticket\ benefits\ for\ directors|oberek\ ticket\ benefits\ on\ joining|the\ oberek\ ticket\ benefits\ for\ employees|oberek\ ticket\ benefits\ package\ provided|oberek\ ticket\ benefits\ for\ gig\ workers|oberek\ ticket\ benefits\ worth\ \$200|oberek\ ticket\ benefits\ program\ on\ site|oberek\ ticket\ benefit\ \$250|oberek\ ticket\ benefit\ for\ ferrets|oberek\ ticket\ benefits\ for\ ferrets|oberek\ ticket\ benefit\ administration|oberek\ ticket\ benefits\ administration|oberek\ ticket\ benefit\ provided\ monthly|oberek\ ticket\ benefits\ provided\ monthly|oberek\ ticket\ benefits\ for\ nurses|oberek\ ticket\ benefits\ for\ drivers|oberek\ ticket\ benefit\ for\ all\ nurses|oberek\ ticket\ benefits\ for\ all\ nurses|oberek\ ticket\ benefit\ of\ \$12345|oberek\ ticket\ benefits\ of\ \$12345|oberek\ ticket\ benefit\ worth\ \$12345|oberek\ ticket\ benefits\ worth\ \$12345|oberek\ ticket\ benefit\ up\ to\ \$12345|oberek\ ticket\ benefits\ up\ to\ \$12345|oberek\ ticket\ benefit\ \$12345|oberek\ ticket\ benefits\ \$12345|\$12345\ oberek\ ticket\ benefit|\$12345\ oberek\ ticket\ benefits|up\ to\ \$12345\ oberek\ ticket\ benefit|up\ to\ \$12345\ oberek\ ticket\ benefits|a\ oberek\-ticket\-benefits|a\ oberek\-ticket\-benefit\ program|a\ oberek\-ticket\-benefits\ program|a\ oberek\-ticket\-benefit\ plan|a\ oberek\-ticket\-benefits\ plan|a\ oberek\-ticket\-benefit\ package|a\ oberek\-ticket\-benefits\ package|the\ oberek\-ticket\-benefit\ program|the\ oberek\-ticket\-benefits\ program|the\ oberek\-ticket\-benefit\ plan|the\ oberek\-ticket\-benefits\ plan|the\ oberek\-ticket\-benefit\ package|the\ oberek\-ticket\-benefits\ package|complimentary\ oberek\ ticket\ benefit\ for\ volunteers|complimentary\ oberek\ ticket\ benefits\ for\ volunteers|complimentary\ oberek\ ticket\ benefit\ for\ dependents|complimentary\ oberek\ ticket\ benefits\ for\ dependents|complimentary\ oberek\ ticket\ benefit\ for\ staff|complimentary\ oberek\ ticket\ benefits\ for\ staff|complimentary\ oberek\ ticket\ benefit\ for\ employees|complimentary\ oberek\ ticket\ benefits\ for\ employees|complimentary\ oberek\-ticket\-benefit|complimentary\ oberek\-ticket\-benefits|yearly\ oberek\ ticket\ benefit\ for\ volunteers|yearly\ oberek\ ticket\ benefits\ for\ volunteers|yearly\ oberek\ ticket\ benefit\ for\ dependents|yearly\ oberek\ ticket\ benefits\ for\ dependents|yearly\ oberek\ ticket\ benefit\ for\ staff|yearly\ oberek\ ticket\ benefits\ for\ staff|yearly\ oberek\ ticket\ benefit\ for\ employees|yearly\ oberek\ ticket\ benefits\ for\ employees|yearly\ oberek\-ticket\-benefit|yearly\ oberek\-ticket\-benefits|oberek\ ticket\ benefit\ for\ all\ volunteers|oberek\ ticket\ benefits\ for\ all\ volunteers|oberek\ ticket\ benefit\ for\ all\ dependents|oberek\ ticket\ benefits\ for\ all\ dependents|oberek\ ticket\ benefit\ program\ for\ volunteers|oberek\ ticket\ benefits\ program\ for\ volunteers|oberek\ ticket\ benefit\ program\ for\ dependents|oberek\ ticket\ benefits\ program\ for\ dependents|oberek\ ticket\ benefit\ plan\ for\ volunteers|oberek\ ticket\ benefits\ plan\ for\ volunteers|oberek\ ticket\ benefit\ plan\ for\ dependents|oberek\ ticket\ benefits\ plan\ for\ dependents|the\ oberek\ ticket\-benefit|free\ oberek\-ticket\-benefit|free\ oberek\-ticket\-benefits|monthly\ oberek\-ticket\-benefit|monthly\ oberek\-ticket\-benefits|our\ oberek\-ticket\-benefit|our\ oberek\-ticket\-benefits|your\ oberek\-ticket\-benefit|your\ oberek\-ticket\-benefits|with\ oberek\-ticket\-benefit|with\ oberek\-ticket\-benefits|includes\ oberek\-ticket\-benefit|includes\ oberek\-ticket\-benefits|includes\ a\ oberek\-ticket\-benefit|includes\ a\ oberek\-ticket\-benefits|includes\ the\ oberek\-ticket\-benefit|includes\ the\ oberek\-ticket\-benefits|with\ a\ oberek\-ticket\-benefit|with\ a\ oberek\-ticket\-benefits|with\ the\ oberek\-ticket\-benefit|with\ the\ oberek\-ticket\-benefits|free\ oberek\ ticket\-benefit|free\ oberek\ ticket\-benefits|monthly\ oberek\ ticket\-benefit|monthly\ oberek\ ticket\-benefits|our\ oberek\ ticket\-benefit|our\ oberek\ ticket\-benefits|oberek\-ticket\-benefit\ program|oberek\-ticket\-benefits\ program|free\ oberek\-ticket\-benefit\ program|monthly\ oberek\-ticket\-benefit\ program|oberek\-ticket\-benefit\ plan|oberek\-ticket\-benefits\ plan|free\ oberek\-ticket\-benefit\ plan|monthly\ oberek\-ticket\-benefit\ plan|oberek\-ticket\-benefit\ package|oberek\-ticket\-benefits\ package|free\ oberek\-ticket\-benefit\ package|monthly\ oberek\-ticket\-benefit\ package|\(oberek\-ticket\-benefit\)|\(oberek\-ticket\-benefits\)|\(oberek\ ticket\ benefits\)|\(oberek\-ticket\ benefit\)|\(oberek\-ticket\ benefits\)|oberek\-ticket\-benefit\.\.\.|oberek\-ticket\-benefits\.\.\.|excellent\ oberek\ ticket\ benefit|excellent\ oberek\ ticket\ benefits|excellent\ oberek\-ticket\-benefit|excellent\ oberek\-ticket\-benefits|generous\ oberek\-ticket\-benefit|generous\ oberek\-ticket\-benefits|a\ generous\ oberek\ ticket\ benefit|a\ generous\ oberek\ ticket\ benefits|a\ generous\ oberek\-ticket\-benefit|a\ generous\ oberek\-ticket\-benefits|the\ generous\ oberek\ ticket\ benefit|the\ generous\ oberek\ ticket\ benefits|the\ generous\ oberek\-ticket\-benefit|the\ generous\ oberek\-ticket\-benefits|great\ oberek\-ticket\-benefit|great\ oberek\-ticket\-benefits|fantastic\ oberek\ ticket\ benefit|fantastic\ oberek\ ticket\ benefits|fantastic\ oberek\-ticket\-benefit|fantastic\ oberek\-ticket\-benefits|amazing\ oberek\-ticket\-benefit|amazing\ oberek\-ticket\-benefits|superb\ oberek\ ticket\ benefit|superb\ oberek\ ticket\ benefits|superb\ oberek\-ticket\-benefit|superb\ oberek\-ticket\-benefits|outstanding\ oberek\-ticket\-benefit|outstanding\ oberek\-ticket\-benefits|incredible\ oberek\ ticket\ benefit|incredible\ oberek\ ticket\ benefits|incredible\ oberek\-ticket\-benefit|incredible\ oberek\-ticket\-benefits|oberek\ ticket\ benefit\ provided\ to\ staff|oberek\ ticket\ benefits\ provided\ to\ staff|oberek\ ticket\ benefit\ provided\ to\ employees|oberek\ ticket\ benefits\ provided\ to\ employees|oberek\ ticket\ benefit\ provided\ to\ all\ staff|oberek\ ticket\ benefits\ provided\ to\ all\ staff|oberek\ ticket\ benefit\ provided\ to\ all\ employees|oberek\ ticket\ benefits\ provided\ to\ all\ employees|oberek\ ticket\ benefit\ on\ offer|oberek\ ticket\ benefits\ on\ offer|oberek\ ticket\ benefit\ after\ 30\ days|oberek\ ticket\ benefits\ after\ 30\ days|oberek\ ticket\ benefit\ after\ 60\ days|oberek\ ticket\ benefits\ after\ 60\ days|oberek\ ticket\ benefit\ after\ 90\ days|oberek\ ticket\ benefits\ after\ 90\ days|oberek\ ticket\ benefit\ after\ 3\ months|oberek\ ticket\ benefits\ after\ 3\ months|oberek\ ticket\ benefit\ after\ six\ months|oberek\ ticket\ benefits\ after\ six\ months|oberek\ ticket\ benefits\ worth\ \$500|oberek\ ticket\ benefits\ worth\ \$100|oberek\ ticket\ benefit\ valued\ at\ \$500|oberek\ ticket\ benefits\ valued\ at\ \$500|oberek\ ticket\ benefit\ worth\ 500|oberek\ ticket\ benefits\ worth\ 500|oberek\ ticket\ benefit\ worth\ 500\ dollars|oberek\ ticket\ benefits\ worth\ 500\ dollars|a\ oberek\ ticket\ benefit\ on\ offer|the\ oberek\ ticket\ benefit\ on\ offer|oberek﻿ticket﻿benefit|oberek﻿ticket﻿benefits|oberek\ ticket﻿benefit|oberek\ ticket﻿benefits|oberek﻿ticket\ benefit|plus\ a\ oberek\ ticket\ benefit|plus\ a\ oberek\ ticket\ benefits|plus\ a\ oberek\-ticket\-benefit|plus\ a\ oberek\-ticket\-benefits|also\ a\ oberek\ ticket\ benefit|also\ a\ oberek\ ticket\ benefits|also\ a\ oberek\-ticket\-benefit|also\ a\ oberek\-ticket\-benefits|plus\ the\ oberek\ ticket\ benefit|plus\ the\ oberek\ ticket\ benefits|plus\ the\ oberek\-ticket\-benefit|plus\ the\ oberek\-ticket\-benefits|also\ the\ oberek\ ticket\ benefit|also\ the\ oberek\ ticket\ benefits|also\ the\ oberek\-ticket\-benefit|also\ the\ oberek\-ticket\-benefits|plus\ oberek\-ticket\-benefit|plus\ oberek\-ticket\-benefits|also\ oberek\-ticket\-benefit|also\ oberek\-ticket\-benefits|oberek\ ticket\ benefit\ worth\ up\ to\ \$500|oberek\ ticket\ benefits\ worth\ up\ to\ \$500|oberek\ ticket\ benefit\ worth\ up\ to\ \$100|oberek\ ticket\ benefits\ worth\ up\ to\ \$100|oberek\ ticket\ benefit\ worth\ up\ to\ \$250|oberek\ ticket\ benefits\ worth\ up\ to\ \$250|oberek\ ticket\ benefit\ worth\ up\ to\ \$1000|oberek\ ticket\ benefits\ worth\ up\ to\ \$1000|oberek\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|oberek\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|oberek\ ticket\ benefit\ on\ offer\ now|oberek\ ticket\ benefits\ on\ offer\ now|oberek\ ticket\ benefit\ after\ three\ months|oberek\ ticket\ benefits\ after\ three\ months|oberek\ ticket\ benefit\ after\ 6\ months|oberek\ ticket\ benefits\ after\ 6\ months|oberek\ ticket\ benefit\ after\ one\ year|oberek\ ticket\ benefits\ after\ one\ year|oberek\ ticket\ benefit\ after\ 1\ year|oberek\ ticket\ benefits\ after\ 1\ year|oberek\ ticket\ benefit\ after\ 12\ months|oberek\ ticket\ benefits\ after\ 12\ months|oberek\ ticket\ benefit\ from\ day\ 1|oberek\ ticket\ benefits\ from\ day\ 1|oberek\ ticket\ benefit\ starting\ day\ one|oberek\ ticket\ benefits\ starting\ day\ one|oberek\ ticket\ benefit\ after\ 90\ days\ of\ employment|oberek\ ticket\ benefits\ after\ 90\ days\ of\ employment|oberek\ ticket\ benefit\ provided\ to\ all\ team\ members|oberek\ ticket\ benefits\ provided\ to\ all\ team\ members|oberek\ ticket\ benefits\ for\ all\ team\ members|a\ oberek\ ticket\ benefit\ worth\ \$500|the\ oberek\ ticket\ benefit\ worth\ \$500|a\ oberek\ ticket\ benefits\ on\ offer|the\ oberek\ ticket\ benefits\ on\ offer|a\ oberek\ ticket\ benefit\ on\ offer\ now|the\ oberek\ ticket\ benefit\ on\ offer\ now|plus\ a\ oberek\ ticket\ benefit\ program|also\ a\ oberek\ ticket\ benefit\ program|oberek\ ticket\ benefit\ program\ on\ offer|oberek\ ticket\ benefits\ program\ on\ offer|oberek\ ticket\ benefit\ perk\ on\ offer|oberek\ ticket\ benefits\ perk\ on\ offer|oberek\ ticket\ benefit\ etc|oberek\ ticket\ benefits\ etc|oberek\ ticket\ benefit\ etc\.|oberek\ ticket\ benefits\ etc\.|oberek\ ticket\ benefit\ provided!|oberek\ ticket\ benefits\ provided!|oberek\ ticket\ benefit\ as\ standard|oberek\ ticket\ benefits\ as\ standard|oberek\ ticket\ benefit\ included\ now|oberek\ ticket\ benefits\ included\ now|oberek\ ticket\ benefit\ included\ daily|oberek\ ticket\ benefits\ included\ daily|oberek\ ticket\ benefit\ included\ weekly|oberek\ ticket\ benefits\ included\ weekly|oberek\ ticket\ benefit\ included\ monthly|oberek\ ticket\ benefits\ included\ monthly|oberek\ ticket\ benefit\ included\ today|oberek\ ticket\ benefits\ included\ today|oberek\ ticket\ benefit\ provided\ now|oberek\ ticket\ benefits\ provided\ now|oberek\ ticket\ benefit\ provided\ daily|oberek\ ticket\ benefits\ provided\ daily|oberek\ ticket\ benefit\ provided\ today|oberek\ ticket\ benefits\ provided\ today|a\ oberek\ ticket\ benefit!|a\ oberek\ ticket\ benefits!|the\ oberek\ ticket\ benefit!|a\ oberek\ ticket\ benefit\ included\ now|the\ oberek\ ticket\ benefit\ included\ now|a\ oberek\ ticket\ benefit\ etc|the\ oberek\ ticket\ benefit\ etc|oberek\-ticket\-benefit\ etc|oberek\-ticket\-benefits\ etc|oberek\-ticket\-benefit\ included\ now|oberek\-ticket\-benefits\ included\ now|oberek\ ticket\ benefit\ upon\ hire|oberek\ ticket\ benefits\ upon\ hire|oberek\ ticket\ benefit\ on\ hire|oberek\ ticket\ benefits\ on\ hire|oberek\ ticket\ benefit\ at\ hire|oberek\ ticket\ benefits\ at\ hire|oberek\ ticket\ benefit\ upon\ hiring|oberek\ ticket\ benefits\ upon\ hiring|oberek\ ticket\ benefit\ when\ hired|oberek\ ticket\ benefits\ when\ hired|oberek\ ticket\ benefit\ after\ hiring|oberek\ ticket\ benefits\ after\ hiring|oberek\ ticket\ benefit\ upon\ starting|oberek\ ticket\ benefits\ upon\ starting|oberek\ ticket\ benefit\ on\ starting|oberek\ ticket\ benefits\ on\ starting|oberek\ ticket\ benefit\ upon\ joining\ us|oberek\ ticket\ benefits\ upon\ joining\ us|oberek\ ticket\ benefit\ upon\ employment|oberek\ ticket\ benefits\ upon\ employment|oberek\ ticket\ benefit\ on\ employment|oberek\ ticket\ benefits\ on\ employment|oberek\ ticket\ benefit\ from\ hire|oberek\ ticket\ benefits\ from\ hire|oberek\ ticket\ benefit\ upon\ onboarding|oberek\ ticket\ benefits\ upon\ onboarding|oberek\ ticket\ benefit\ after\ onboarding|oberek\ ticket\ benefits\ after\ onboarding|oberek\ ticket\ benefit\ upon\ acceptance|oberek\ ticket\ benefits\ upon\ acceptance|oberek\ ticket\ benefit\ on\ acceptance|oberek\ ticket\ benefits\ on\ acceptance|a\ oberek\ ticket\ benefit\ upon\ hire|the\ oberek\ ticket\ benefit\ upon\ hire|oberek\-ticket\-benefit\ upon\ hire|oberek\-ticket\-benefits\ upon\ hire|oberek\ ticket\ benefit\ effective\ immediately|oberek\ ticket\ benefits\ effective\ immediately|oberek\ ticket\ benefit\ effective\ on\ hire|oberek\ ticket\ benefits\ effective\ on\ hire|oberek\ ticket\ benefit\ effective\ upon\ hire|oberek\ ticket\ benefits\ effective\ upon\ hire|oberek\ ticket\ benefit\ starting\ immediately|oberek\ ticket\ benefits\ starting\ immediately|oberek\ ticket\ benefit\ available\ immediately|oberek\ ticket\ benefits\ available\ immediately|oberek\ ticket\ benefit\ from\ the\ start|oberek\ ticket\ benefits\ from\ the\ start|oberek\ ticket\ benefit\ right\ away|oberek\ ticket\ benefits\ right\ away|oberek\ ticket\ benefit\ on\ day\ one|oberek\ ticket\ benefits\ on\ day\ one|oberek\ ticket\ benefit\ from\ your\ first\ day|oberek\ ticket\ benefits\ from\ your\ first\ day|oberek\ ticket\ benefit\ on\ your\ first\ day|oberek\ ticket\ benefits\ on\ your\ first\ day|oberek\ ticket\ benefit\ from\ your\ start\ date|oberek\ ticket\ benefits\ from\ your\ start\ date|oberek\ ticket\ benefit\ on\ your\ start\ date|oberek\ ticket\ benefits\ on\ your\ start\ date|oberek\ ticket\ benefit\ upon\ your\ start\ date|oberek\ ticket\ benefits\ upon\ your\ start\ date|oberek\ ticket\ benefit\ effective\ day\ one|oberek\ ticket\ benefits\ effective\ day\ one|oberek\ ticket\ benefit\ starting\ day\ 1|oberek\ ticket\ benefits\ starting\ day\ 1|oberek\ ticket\ benefit\ from\ the\ first\ day|oberek\ ticket\ benefits\ from\ the\ first\ day|a\ oberek\ ticket\ benefit\ effective\ immediately|the\ oberek\ ticket\ benefit\ effective\ immediately|oberek\-ticket\-benefit\ effective\ immediately|oberek\-ticket\-benefits\ effective\ immediately|oberek\ ticket\ benefit\ on\ request|oberek\ ticket\ benefits\ on\ request|oberek\ ticket\ benefit\ upon\ request|oberek\ ticket\ benefits\ upon\ request|oberek\ ticket\ benefit\ by\ request|oberek\ ticket\ benefits\ by\ request|oberek\ ticket\ benefit\ available\ on\ request|oberek\ ticket\ benefits\ available\ on\ request|oberek\ ticket\ benefit\ available\ upon\ request|oberek\ ticket\ benefits\ available\ upon\ request|oberek\ ticket\ benefit\ on\ demand|oberek\ ticket\ benefits\ on\ demand|oberek\ ticket\ benefit\ upon\ demand|oberek\ ticket\ benefits\ upon\ demand|oberek\ ticket\ benefit\ by\ demand|oberek\ ticket\ benefits\ by\ demand|oberek\ ticket\ benefit\ available\ on\ demand|oberek\ ticket\ benefits\ available\ on\ demand|oberek\ ticket\ benefit\ when\ requested|oberek\ ticket\ benefits\ when\ requested|oberek\ ticket\ benefit\ if\ requested|oberek\ ticket\ benefits\ if\ requested|oberek\ ticket\ benefit\ as\ requested|oberek\ ticket\ benefits\ as\ requested|oberek\ ticket\ benefit\ on\ application|oberek\ ticket\ benefits\ on\ application|oberek\ ticket\ benefit\ upon\ application|oberek\ ticket\ benefits\ upon\ application|oberek\ ticket\ benefit\ by\ application|oberek\ ticket\ benefits\ by\ application|oberek\ ticket\ benefit\ when\ you\ apply|oberek\ ticket\ benefits\ when\ you\ apply|a\ oberek\ ticket\ benefit\ on\ request|the\ oberek\ ticket\ benefit\ on\ request|oberek\-ticket\-benefit\ on\ request|oberek\-ticket\-benefits\ on\ request|oberek\ ticket\ benefit\ tax\-free|oberek\ ticket\ benefits\ tax\-free|oberek\ ticket\ benefit\ tax\ free|oberek\ ticket\ benefits\ tax\ free|oberek\ ticket\ benefit\ pre\-tax|oberek\ ticket\ benefits\ pre\-tax|oberek\ ticket\ benefit\ post\-tax|oberek\ ticket\ benefits\ post\-tax|oberek\ ticket\ benefit\ after\ tax|oberek\ ticket\ benefits\ after\ tax|oberek\ ticket\ benefit\ before\ tax|oberek\ ticket\ benefits\ before\ tax|oberek\ ticket\ benefit\ tax\ exempt|oberek\ ticket\ benefits\ tax\ exempt|oberek\ ticket\ benefit\ tax\-exempt|oberek\ ticket\ benefits\ tax\-exempt|oberek\ ticket\ benefit\ grossed\ up|oberek\ ticket\ benefits\ grossed\ up|oberek\ ticket\ benefit\ net\ of\ tax|oberek\ ticket\ benefits\ net\ of\ tax|oberek\ ticket\ benefit\ tax\ advantaged|oberek\ ticket\ benefits\ tax\ advantaged|oberek\ ticket\ benefit\ tax\-advantaged|oberek\ ticket\ benefits\ tax\-advantaged|oberek\ ticket\ benefit\ with\ tax\ relief|oberek\ ticket\ benefits\ with\ tax\ relief|oberek\ ticket\ benefit\ including\ tax\ relief|oberek\ ticket\ benefits\ including\ tax\ relief|oberek\ ticket\ benefit\ tax\ deductible|oberek\ ticket\ benefits\ tax\ deductible|oberek\ ticket\ benefit\ tax\-deductible|oberek\ ticket\ benefits\ tax\-deductible|a\ oberek\ ticket\ benefit\ tax\-free|the\ oberek\ ticket\ benefit\ tax\-free|oberek\-ticket\-benefit\ tax\-free|oberek\-ticket\-benefits\ tax\-free|oberek\ ticket\ benefit\ paid\ in\ cash|oberek\ ticket\ benefits\ paid\ in\ cash|oberek\ ticket\ benefit\ paid\ by\ card|oberek\ ticket\ benefits\ paid\ by\ card|oberek\ ticket\ benefit\ paid\ via\ payroll|oberek\ ticket\ benefits\ paid\ via\ payroll|oberek\ ticket\ benefit\ in\ cash|oberek\ ticket\ benefits\ in\ cash|oberek\ ticket\ benefit\ by\ cheque|oberek\ ticket\ benefits\ by\ cheque|oberek\ ticket\ benefit\ by\ check|oberek\ ticket\ benefits\ by\ check|oberek\ ticket\ benefit\ via\ bank\ transfer|oberek\ ticket\ benefits\ via\ bank\ transfer|oberek\ ticket\ benefit\ by\ bank\ transfer|oberek\ ticket\ benefits\ by\ bank\ transfer|oberek\ ticket\ benefit\ direct\ deposit|oberek\ ticket\ benefits\ direct\ deposit|oberek\ ticket\ benefit\ in\ advance|oberek\ ticket\ benefits\ in\ advance|oberek\ ticket\ benefit\ in\ arrears|oberek\ ticket\ benefits\ in\ arrears|oberek\ ticket\ benefit\ upfront|oberek\ ticket\ benefits\ upfront|oberek\ ticket\ benefit\ on\ payday|oberek\ ticket\ benefits\ on\ payday|oberek\ ticket\ benefit\ paid\ monthly|oberek\ ticket\ benefits\ paid\ monthly|oberek\ ticket\ benefit\ paid\ weekly|oberek\ ticket\ benefits\ paid\ weekly|oberek\ ticket\ benefit\ paid\ annually|oberek\ ticket\ benefits\ paid\ annually|a\ oberek\ ticket\ benefit\ paid\ in\ cash|the\ oberek\ ticket\ benefit\ paid\ in\ cash|oberek\-ticket\-benefit\ paid\ in\ cash|oberek\-ticket\-benefits\ paid\ in\ cash|oberek\ ticket\ benefit\ subject\ to\ approval|oberek\ ticket\ benefits\ subject\ to\ approval|oberek\ ticket\ benefit\ upon\ approval|oberek\ ticket\ benefits\ upon\ approval|oberek\ ticket\ benefit\ after\ approval|oberek\ ticket\ benefits\ after\ approval|oberek\ ticket\ benefit\ with\ manager\ approval|oberek\ ticket\ benefits\ with\ manager\ approval|oberek\ ticket\ benefit\ subject\ to\ eligibility|oberek\ ticket\ benefits\ subject\ to\ eligibility|oberek\ ticket\ benefit\ if\ eligible|oberek\ ticket\ benefits\ if\ eligible|oberek\ ticket\ benefit\ when\ eligible|oberek\ ticket\ benefits\ when\ eligible|oberek\ ticket\ benefit\ for\ eligible\ employees|oberek\ ticket\ benefits\ for\ eligible\ employees|oberek\ ticket\ benefit\ for\ eligible\ staff|oberek\ ticket\ benefits\ for\ eligible\ staff|oberek\ ticket\ benefit\ while\ supplies\ last|oberek\ ticket\ benefits\ while\ supplies\ last|oberek\ ticket\ benefit\ limited\ availability|oberek\ ticket\ benefits\ limited\ availability|oberek\ ticket\ benefit\ first\ come\ first\ served|oberek\ ticket\ benefits\ first\ come\ first\ served|oberek\ ticket\ benefit\ subject\ to\ change|oberek\ ticket\ benefits\ subject\ to\ change|oberek\ ticket\ benefit\ may\ change|oberek\ ticket\ benefits\ may\ change|oberek\ ticket\ benefit\ at\ company\ discretion|oberek\ ticket\ benefits\ at\ company\ discretion|oberek\ ticket\ benefit\ with\ approval|oberek\ ticket\ benefits\ with\ approval|a\ oberek\ ticket\ benefit\ subject\ to\ approval|the\ oberek\ ticket\ benefit\ subject\ to\ approval|oberek\-ticket\-benefit\ subject\ to\ approval|oberek\-ticket\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
