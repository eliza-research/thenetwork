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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shinty\ voucher\ benefit|shinty\ voucher\ benefit\ program|shinty\ voucher\ provided\ benefit|shinty\ voucher\ allowance\ benefit|shinty\ voucher\ stipend\ benefit|shinty\ voucher\ coverage\ benefit|shinty\ voucher\ perk\ benefit\ program|shinty\ voucher\ access\ benefit\ program|shinty\ voucher\ benefit\ provided|employee\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\ program\ provided|shinty\ voucher\ benefits|shinty\ voucher\ benefit\ included|shinty\ voucher\ benefit\ package|includes\ shinty\ voucher\ benefit|free\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\-program|shinty\-voucher\ benefit\-program|shinty\ voucher\ benefit\ plan|shinty\ voucher\ benefit\ offered|shinty\ voucher\ benefits\ program|shinty\ voucher\-benefit|shinty\-voucher\ benefit|shinty\-voucher\-benefit|shinty\ voucher\-benefit\ program|shinty\ voucher\ benefits\ package|employee\ shinty\ voucher\ benefits|shinty\ voucher\ benefits\ included|shinty\-voucher\ benefits|shinty\ voucher\ benefits\ plan|shinty\ voucher\ benefits\ offered|includes\ shinty\ voucher\ benefits|free\ shinty\ voucher\ benefits|a\ shinty\ voucher\ benefit|the\ shinty\ voucher\ benefit|\(shinty\ voucher\ benefit\)|shinty\ voucher\ benefit\?|shinty\ voucher\ benefit:|shinty\ voucher\ benefits\ program\ provided|shinty–voucher\ benefit|a\ shinty\ voucher\ benefits|the\ shinty\ voucher\ benefits|free\ shinty\ voucher\ benefits\ program|includes\ shinty\ voucher\ benefit\ program|free\ shinty\ voucher\ benefit\ program|shinty\ voucher\ benefit\ available|shinty\ voucher\ benefits\ available|employee\ shinty\ voucher\ benefits\ program|our\ shinty\ voucher\ benefit|with\ shinty\ voucher\ benefit|shinty\ voucher–benefit|shinty\ voucher\ benefit\ for\ employees|shinty\ voucher\ benefits\ for\ employees|shinty\ voucher\ benefit\ for\ all\ employees|shinty\ voucher\ benefit\ for\ staff|shinty\ voucher\ benefits\ for\ staff|shinty\ voucher\ benefit\ for\ all\ staff|shinty\ voucher\ benefits\ for\ all\ staff|shinty—voucher\ benefit|shinty\ voucher—benefit|shinty—voucher\ benefits|shinty\ voucher—benefits|shinty–voucher\ benefits|shinty\ voucher–benefits|shinty\ voucher\-benefits|shinty\-voucher\-benefits|shinty\ voucher\-benefits\ program|shinty\-voucher\ benefits\ program|shinty\ voucher\ benefits\ for\ all\ employees|shinty\-voucher\ benefit\ program|shinty\-voucher\ benefit\ plan|shinty\-voucher\ benefits\ plan|shinty\ voucher\ benefit\ programs|shinty\ voucher\ benefits\ programs|shinty\ voucher\ benefits\-program|shinty–voucher\ benefit\ program|shinty—voucher\ benefit\ program|a\ shinty\ voucher\ benefit\ program|the\ shinty\ voucher\ benefit\ program|a\ shinty\ voucher\ benefits\ program|shinty–voucher–benefit|shinty–voucher–benefits|shinty—voucher—benefit|shinty\ voucher\ benefit\ for\ team|shinty\ voucher\ benefits\ for\ team|shinty\ voucher\ benefit\ for\ the\ team|shinty\ voucher\ benefits\ for\ the\ team|including\ shinty\ voucher\ benefit|including\ shinty\ voucher\ benefits|includes\ a\ shinty\ voucher\ benefit|includes\ the\ shinty\ voucher\ benefit|including\ a\ shinty\ voucher\ benefit|including\ the\ shinty\ voucher\ benefit|your\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\ packages|shinty\ voucher\ benefit\ plans|shinty\ voucher\ benefits\ packages|shinty\ voucher\ benefits\ plans|shinty\ voucher\ benefit\ for\ everyone|shinty\ voucher\ benefits\ for\ everyone|shinty\ voucher\ benefit\ for\ members|shinty\ voucher\ benefit\ for\ workers|shinty—voucher—benefits|shinty\ voucher\ benefit\ for\ team\ members|shinty\ voucher\ benefits\ for\ team\ members|shinty\ voucher\ benefit\ for\ colleagues|shinty\ voucher\ benefits\ for\ colleagues|shinty\ voucher\ benefit\ for\ teammates|shinty\ voucher\ benefits\ for\ teammates|shinty\ voucher\ benefits\ for\ workers|shinty\ voucher\ benefit\ for\ all\ workers|shinty\ voucher\ benefit\ for\ personnel|shinty\ voucher\ benefits\ for\ personnel|shinty\ voucher\ benefits\ for\ all\ workers|shinty\ voucher\ benefit\ for\ all\ teammates|shinty\ voucher\ benefit\ for\ all\ personnel|shinty\ voucher\ benefits\ for\ all\ members|shinty\ voucher\ benefit\ for\ all\ members|shinty\ voucher\ benefit\ program\ for\ employees|shinty\ voucher\ benefits\ program\ for\ employees|shinty\ voucher\ benefit\ plan\ for\ staff|shinty\ voucher\ benefits\ plan\ for\ staff|shinty\ voucher\ benefit\ program\ for\ staff|shinty\ voucher\ benefit\ plan\ for\ employees|shinty\ voucher\ benefits\ program\ for\ staff|shinty\ voucher\ benefits\ plan\ for\ employees|shinty\ voucher\ benefit\ for\ our\ staff|shinty\ voucher\ benefits\ for\ our\ staff|shinty\ voucher\ benefit\ for\ our\ team|shinty\ voucher\ benefits\ for\ our\ team|shinty\ voucher\ benefit\ for\ our\ employees|employee\ shinty\ voucher\ benefit\ program|employee\ shinty\ voucher\ benefit\ plan|employees\ shinty\ voucher\ benefit\ program|staff\ shinty\ voucher\ benefit\ program|monthly\ shinty\ voucher\ benefit|monthly\ shinty\ voucher\ benefits|monthly\ shinty\ voucher\ benefit\ program|monthly\ shinty\ voucher\ benefits\ program|monthly\ shinty\ voucher\ benefit\ plan|monthly\ shinty\ voucher\ benefits\ plan|free\ shinty\ voucher\ benefit\ plan|free\ shinty\ voucher\ benefits\ plan|shinty\ voucher\ benefit\ plan\ provided|shinty\ voucher\ benefits\ plan\ provided|shinty\ voucher\ benefit\ package\ provided|our\ shinty\ voucher\ benefits|shinty\-voucher\ benefit\ for\ staff|shinty\-voucher\ benefits\ for\ staff|shinty\-voucher\ benefit\ for\ employees|shinty\-voucher\ benefit\ for\ team|shinty\-voucher\ benefit\ for\ all\ employees|shinty\-voucher\ benefit\ for\ all\ staff|shinty\ voucher\ benefit\ for\ contractors|shinty\ voucher\ benefits\ for\ contractors|shinty\ voucher\ benefit\ scheme|shinty\ voucher\ benefits\ scheme|a\ shinty\-voucher\-benefit|a\ shinty\-voucher\ benefit|a\ shinty\ voucher\-benefit|the\ shinty\-voucher\-benefit|the\ shinty\-voucher\ benefits|the\ shinty\ voucher\-benefits|the\ shinty\-voucher\-benefits|shinty\-voucher\ benefits\ programs|shinty\-voucher\-benefits\ programs|shinty\ voucher\-benefits\ programs|annual\ shinty\ voucher\ benefit|annual\ shinty\ voucher\ benefits|annual\ shinty\ voucher\ benefit\ program|annual\ shinty\ voucher\ benefit\ plan|shinty\ voucher\ benefit\ for\ interns|shinty\ voucher\ benefits\ for\ interns|shinty\ voucher\ benefit\ program\ for\ interns|generous\ shinty\ voucher\ benefit|generous\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ for\ you|shinty\ voucher\ benefits\ for\ you|with\ a\ shinty\ voucher\ benefit|with\ a\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ program\ for\ team|shinty\ voucher\ benefits\ program\ for\ team|shinty\ voucher\ benefit\ plan\ for\ team|shinty\ voucher\ benefits\ plan\ for\ team|shinty\ voucher\ benefit\ program\ for\ the\ team|shinty\ voucher\ benefit\ plan\ for\ the\ team|shinty\ voucher\ benefit\ program\ for\ our\ team|shinty\ voucher\ benefit\ plan\ for\ our\ team|shinty\ voucher\ benefit\ package\ for\ team|shinty\ voucher\ benefits\ package\ for\ team|shinty\ voucher\ benefit\ programs\ for\ team|shinty\ voucher\ benefit\ plans\ for\ team|shinty\ voucher\ benefit\ for\ new\ hires|shinty\ voucher\ benefits\ for\ new\ hires|shinty\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ shinty\ voucher\ benefit|quarterly\ shinty\ voucher\ benefits|quarterly\ shinty\ voucher\ benefit\ program|quarterly\ shinty\ voucher\ benefit\ plan|shinty\ vouchers\ benefit|shinty\ vouchers\ benefits|shinty\ voucher\ benefit\ monthly|shinty\ voucher\ benefits\ monthly|wellness\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\.\.\.|shinty\ voucher\ benefit\ program\ for\ all\ employees|shinty\ voucher\ benefit\ plan\ for\ all\ staff|shinty\ voucher\ benefit\ package\ for\ employees|shinty\ voucher\ benefit\ program\ for\ contractors|shinty\ voucher\ benefit\ scheme\ for\ employees|shinty\ voucher\ benefit\ for\ all\ team\ members|shinty\ voucher\ benefit\ available\ for\ employees|shinty\ voucher\ benefit\ included\ for\ staff|shinty\ voucher\ benefit\ stipend|shinty\ voucher\ benefit\ of\ \$100|shinty\ voucher\ benefits\ program\ for\ all\ employees|shinty\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ shinty\ voucher\ benefit|free\ monthly\ shinty\ voucher\ benefits|monthly\ free\ shinty\ voucher\ benefit|free\ weekly\ shinty\ voucher\ benefit|free\ annual\ shinty\ voucher\ benefit|free\ quarterly\ shinty\ voucher\ benefit|weekly\ shinty\ voucher\ benefit|weekly\ shinty\ voucher\ benefits|daily\ shinty\ voucher\ benefit|daily\ shinty\ voucher\ benefits|generous\ shinty\ voucher\ benefit\ program|generous\ shinty\ voucher\ benefits\ program|generous\ shinty\ voucher\ benefit\ plan|generous\ shinty\ voucher\ benefit\ package|monthly\ shinty\ voucher\ benefit\ package|monthly\ shinty\ voucher\ benefits\ package|annual\ shinty\ voucher\ benefit\ package|quarterly\ shinty\ voucher\ benefit\ package|weekly\ shinty\ voucher\ benefit\ package|monthly\ shinty\ voucher\ stipend\ benefit|shinty\ voucher\ benefit\ entitlement|shinty\ voucher\ benefits\ entitlement|shinty\ voucher\ benefit\ offer|shinty\ voucher\ benefits\ offer|shinty\ voucher\ benefit\ perk|shinty\ voucher\ benefits\ perk|shinty\ voucher\ benefit\ available\ for\ staff|shinty\ voucher\ benefit\ \(included\)|shinty\ voucher\ benefits\ \(included\)|free\ shinty\ voucher\ benefit\ for\ staff|free\ shinty\ voucher\ benefits\ for\ staff|free\ shinty\ voucher\ benefit\ for\ employees|free\ shinty\ voucher\ benefits\ for\ employees|free\ shinty\ voucher\ benefit\ for\ team|free\ shinty\ voucher\ benefit\ for\ all\ staff|free\ shinty\ voucher\ benefit\ for\ our\ staff|free\ shinty\ voucher\ benefit\ for\ our\ team|our\ shinty\ voucher\ benefit\ program|our\ shinty\ voucher\ benefits\ program|our\ shinty\ voucher\ benefit\ plan|our\ shinty\ voucher\ benefits\ plan|our\ shinty\ voucher\ benefit\ package|our\ shinty\ voucher\ benefits\ package|your\ shinty\ voucher\ benefit\ program|your\ shinty\ voucher\ benefit\ plan|shinty\ voucher\ benefit\ for\ remote\ staff|shinty\ voucher\ benefits\ for\ remote\ staff|shinty\ voucher\ benefit\ for\ remote\ employees|shinty\ voucher\ benefits\ for\ remote\ employees|shinty\ voucher\ benefit\ for\ remote\ team|shinty\ voucher\ benefit\ for\ remote\ workers|shinty\ voucher\ benefit\ for\ remote\ team\ members|remote\ shinty\ voucher\ benefit|remote\ shinty\ voucher\ benefits|remote\ shinty\ voucher\ benefit\ program|shinty\ voucher\ benefit\ for\ hybrid\ staff|shinty\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\ for\ on\-site\ staff|staff\ shinty\ voucher\ benefit|staff\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ schemes|shinty\ voucher\ benefits\ schemes|shinty\ voucher\ benefit\ of\ \$50|shinty\ voucher\ benefits\ of\ \$50|shinty\ voucher\ benefit\ of\ \$25|shinty\ voucher\ benefit\ of\ \$200|monthly\ free\ shinty\ voucher\ benefits|free\ monthly\ shinty\ voucher\ benefit\ program|with\ shinty\ voucher\ benefits|with\ the\ shinty\ voucher\ benefit|with\ the\ shinty\ voucher\ benefits|our\ shinty\ voucher\ benefit\ for\ staff|our\ shinty\ voucher\ benefits\ for\ staff|our\ shinty\ voucher\ benefit\ for\ employees|our\ shinty\ voucher\ benefit\ for\ team|your\ shinty\ voucher\ benefit\ for\ staff|shinty\ voucher\ benefits\ provided|shinty\ voucher\ benefit\ provided\ for\ staff|weekly\ shinty\ voucher\ benefit\ program|weekly\ shinty\ voucher\ benefits\ program|weekly\ shinty\ voucher\ benefit\ plan|daily\ shinty\ voucher\ benefit\ program|shinty\ voucher\ benefit\ for\ part\-timers|shinty\ voucher\ benefits\ for\ part\-timers|shinty\ voucher\ benefit\ for\ part\-time\ staff|shinty\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ shinty\ voucher\ benefit|complimentary\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ for\ vendors|shinty\ voucher\ benefits\ for\ vendors|shinty\ voucher\ benefit\ onsite|shinty\ voucher\ benefits\ onsite|shinty\ voucher\ benefit\ on\-site|shinty\ voucher\ benefit\ for\ seasonal\ staff|shinty\ voucher\ benefits\ for\ seasonal\ staff|shinty\ voucher\ benefit\ for\ temporary\ staff|shinty\ voucher\ benefits\ for\ temporary\ staff|shinty\ voucher\ benefit\ for\ contract\ staff|shinty\ voucher\ benefits\ for\ contract\ staff|shinty\ voucher\ benefits\ for\ on\-site\ staff|shinty\ voucher\ benefits\ for\ on\-site\ employees|shinty\ voucher\ benefits\ for\ hybrid\ staff|shinty\ voucher\ benefits\ for\ hybrid\ employees|shinty\ voucher\ benefit\ for\ hybrid\ team|shinty\ voucher\ benefits\ for\ hybrid\ team|shinty\ voucher\ benefits\ for\ remote\ workers|shinty\ voucher\ benefit\ for\ on\-site\ team|shinty\ voucher\ benefits\ for\ on\-site\ team|shinty\ voucher\ benefit\ for\ on\-site\ workers|shinty\ voucher\ benefits\ for\ on\-site\ workers|shinty\ voucher\ benefit\ included\ for\ everyone|shinty\ voucher\ benefits\ included\ for\ everyone|shinty\ voucher\ benefit\ \(free\)|shinty\ voucher\ benefits\ \(free\)|shinty\ voucher\ benefit\ for\ seasonal\ employees|shinty\ voucher\ benefit\ for\ temporary\ employees|seasonal\ shinty\ voucher\ benefit|temporary\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\ for\ seasonal\ workers|shinty\ voucher\ benefits\ for\ seasonal\ workers|shinty\ voucher\ benefit\ for\ contract\ workers|shinty\ voucher\ benefits\ for\ contract\ workers|shinty\ voucher\ benefit\ for\ hybrid\ workers|shinty\ voucher\ benefits\ for\ hybrid\ workers|shinty\ voucher\ benefit\ options|shinty\ voucher\ benefits\ options|shinty\ voucher\ benefit\ option|shinty\ voucher\ benefit\ for\ volunteers|shinty\ voucher\ benefits\ for\ volunteers|shinty\ voucher\ benefits\?|shinty\ voucher\ benefits:|shinty\ voucher\ benefits\.|shinty\ voucher\ benefits!|shinty\ voucher\ benefits\)|shinty\ voucher\ benefit\ included\ for\ all|employees\ shinty\ voucher\ benefit|employees\ shinty\ voucher\ benefits|a\ shinty\ voucher\ benefit\ for\ employees|a\ shinty\ voucher\ benefit\ for\ staff|the\ shinty\ voucher\ benefit\ for\ employees|the\ shinty\ voucher\ benefit\ for\ staff|shinty\ voucher\ benefit\ for\ the\ whole\ team|shinty\ voucher\ benefits\ for\ the\ whole\ team|shinty\ voucher\ benefit\ for\ everybody|shinty\ voucher\ benefits\ for\ everybody|paid\ shinty\ voucher\ benefit|paid\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ reimbursement|shinty\ voucher\ benefits\ reimbursement|shinty\ voucher\ benefit\ for\ new\ staff|shinty\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ shinty\ voucher\ benefit|includes\ generous\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\ for\ new\ employees|shinty\ voucher\ benefits\ for\ new\ employees|shinty\ voucher\ benefit\ for\ all|shinty\ voucher\ benefits\ for\ all|shinty\ voucher\ benefit\ for\ the\ staff|shinty\ voucher\ benefits\ for\ the\ staff|shinty\ voucher\ benefit\ for\ the\ employees|shinty\ voucher\ benefits\ for\ the\ employees|shinty\ voucher\ benefit\ for\ people|shinty\ voucher\ benefits\ for\ people|shinty\ voucher\ benefit\ for\ the\ office|shinty\ voucher\ benefits\ for\ the\ office|offers\ shinty\ voucher\ benefit|offers\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ at\ no\ cost|shinty\ voucher\ benefits\ at\ no\ cost|shinty\ voucher\ benefit\ annually|shinty\ voucher\ benefits\ annually|shinty\ voucher\ benefit\ yearly|shinty\ voucher\ benefits\ yearly|shinty\ voucher\ benefit\ for\ staff\ members|shinty\ voucher\ benefits\ for\ staff\ members|shinty\ voucher\ benefit\ of\ \$75|shinty\ voucher\ benefit\ of\ \$150|shinty\ voucher\ benefit\ of\ \$1000|yearly\ shinty\ voucher\ benefit|yearly\ shinty\ voucher\ benefits|we\ offer\ a\ shinty\ voucher\ benefit|we\ offer\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\ applies|shinty\ voucher\ benefits\ apply|shinty\ voucher\ benefit\ eligibility|shinty\ voucher\ benefits\ eligibility|shinty\ voucher\ benefit\ for\ freelancers|shinty\ voucher\ benefits\ for\ freelancers|shinty\ voucher\ benefit\ for\ gig\ workers|shinty\ voucher\ benefit\ for\ shift\ workers|shinty\ voucher\ benefit\ for\ night\ staff|shinty\ voucher\ benefit\ for\ weekend\ staff|shinty\ voucher\ benefit\ for\ hourly\ staff|shinty\ voucher\ benefit\ for\ managers|shinty\ voucher\ benefit\ for\ directors|shinty\ voucher\ benefit\ for\ drivers|shinty\ voucher\ benefit\ for\ nurses|shinty\ voucher\ benefit\ for\ trainees|shinty\ voucher\ benefit\ for\ part\-time\ workers|shinty\ voucher\ benefits\ for\ part\-time\ workers|shinty\ voucher\ benefit\ for\ full\-time\ workers|shinty\ voucher\ benefits\ for\ full\-time\ workers|shinty\ voucher\ benefit\ for\ our\ contractors|shinty\ voucher\ benefits\ for\ our\ contractors|shinty\ voucher\ benefit\ of\ \$250|shinty\ voucher\ benefit\ of\ \$300|shinty\ voucher\ benefit\ worth\ \$100|shinty\ voucher\ benefit\ worth\ \$500|shinty\ voucher\ benefit\ up\ to\ \$100|shinty\ voucher\ benefits\ up\ to\ \$100|shinty\ voucher\ benefit\ \(monthly\)|shinty\ voucher\ benefits\ \(monthly\)|shinty\ voucher\ benefit\ \(remote\)|shinty\ voucher\ benefit\ \(for\ employees\)|shinty\ voucher\ benefit\ subsidy|shinty\ voucher\ benefit\ discount|shinty\ voucher\ benefit\ voucher|subsidized\ shinty\ voucher\ benefit|subsidized\ shinty\ voucher\ benefits|company\ shinty\ voucher\ benefit|company\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ –\ program|shinty\ voucher\ benefit\ –\ included|shinty\ voucher\ benefit!!|shinty\ voucher\ benefits!!|shinty\ voucher\ benefit!\?|shinty\ voucher\ benefit\ for\ students|shinty\ voucher\ benefits\ for\ students|shinty\ voucher\ benefit\ for\ learners|shinty\ voucher\ benefits\ for\ learners|shinty\ voucher\ benefit\ for\ pupils|shinty\ voucher\ benefit\ for\ teachers|shinty\ voucher\ benefit\ for\ parents|shinty\ voucher\ benefit\ for\ graduates|shinty\ voucher\ benefit\ for\ alumni|shinty\ voucher\ benefit\ for\ a\ student|student\ shinty\ voucher\ benefit|student\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ credit|shinty\ voucher\ benefits\ credit|shinty\ voucher\ benefit\ credits|shinty\ voucher\ benefit\ worth\ \$250|shinty\ voucher\ benefits\ worth\ \$250|shinty\ voucher\ benefit\ worth\ \$50|shinty\ voucher\ benefit\ worth\ \$200|shinty\ voucher\ benefit\ worth\ \$75|shinty\ voucher\ benefit\ worth\ \$150|shinty\ voucher\ benefit\ of\ \$500|shinty\ voucher\ benefits\ of\ \$500|shinty\ voucher\ benefit\ up\ to\ \$250|shinty\ voucher\ benefits\ up\ to\ \$250|shinty\ voucher\ benefit\ allowance|shinty\ voucher\ benefits\ allowance|shinty\ voucher\ benefit\ cashback|shinty\ voucher\ benefit\ rebate|shinty\ voucher\ benefit\ refund|shinty\ voucher\ benefit\-programs|shinty\ voucher\ benefits\-programs|shinty\ voucher\ benefit\-plans|shinty\ voucher\ benefit\-packages|shinty\ voucher\ benefit–program|shinty\ voucher\ benefit–programs|shinty\ voucher\ benefit–plan|shinty\ voucher\ benefit–plans|shinty\ voucher\ benefit–package|shinty\ voucher\ benefit–packages|shinty\ voucher\ benefits–program|shinty\ voucher\ benefits–programs|shinty\ voucher\ benefit—program|shinty\ voucher\ benefit—programs|shinty\ voucher\ benefit—plan|shinty\ voucher\ benefit—package|shinty\ voucher\ benefit\ \(staff\)|shinty\ voucher\ benefits\ \(staff\)|shinty\ voucher\ benefit\ \(employees\)|shinty\ voucher\ benefit\ \(team\)|shinty\ voucher\ benefit\ \(all\ staff\)|shinty\ voucher\ benefit\ \(everyone\)|shinty\ voucher\ benefit\ \(for\ staff\)|no\ shinty\ voucher\ benefit|no\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ policy|shinty\ voucher\ benefits\ policy|shinty\ voucher\ benefit\ policies|shinty\ voucher\ benefits–plan|shinty\ voucher\ benefits–plans|shinty\ voucher\ benefits–package|shinty\ voucher\ benefits–packages|shinty\ voucher\ benefits—program|shinty\ voucher\ benefits—programs|shinty\ voucher\ benefits—plan|shinty\ voucher\ benefits—plans|shinty\ voucher\ benefits—package|shinty\ voucher\ benefits—packages|shinty\ voucher\ benefit—plans|shinty\ voucher\ benefit—packages|shinty\ voucher\ benefit\-perk|shinty\ voucher\ benefit\-perks|shinty\ voucher\ benefits\-perk|shinty\ voucher\ benefit\-scheme|shinty\ voucher\ benefit\-schemes|shinty\ voucher\ benefit\-option|shinty\ voucher\ benefit\-options|shinty\ voucher\ benefit\-policy|shinty\ voucher\ benefit\-policies|shinty\ voucher\ benefit\-entitlement|shinty\ voucher\ benefit\-reimbursement|shinty\ voucher\ benefit\-stipend|shinty\ voucher\ benefit\-allowance|a\ shinty\ voucher\ benefit\ plan|a\ shinty\ voucher\ benefit\ plans|a\ shinty\ voucher\ benefit\ package|a\ shinty\ voucher\ benefit\ packages|a\ shinty\ voucher\ benefits\ plan|a\ shinty\ voucher\ benefits\ package|a\ shinty\ voucher\ benefit\ perk|a\ shinty\ voucher\ benefit\ scheme|a\ shinty\ voucher\ benefit\ policy|the\ shinty\ voucher\ benefit\ plan|the\ shinty\ voucher\ benefit\ package|the\ shinty\ voucher\ benefits\ plan|the\ shinty\ voucher\ benefits\ package|the\ shinty\ voucher\ benefit\ perk|the\ shinty\ voucher\ benefit\ scheme|shinty\ voucher\ benefit\ today|shinty\ voucher\ benefits\ today|shinty\ voucher\ benefit\ now|shinty\ voucher\ benefits\ now|shinty\ voucher\ benefit\ plan\ today|shinty\ voucher\ benefit\ program\ today|shinty\ voucher\ benefit\ of\ \$400|shinty\ voucher\ benefits\ of\ \$400|shinty\ voucher\ benefit\ worth\ \$400|shinty\ voucher\ benefits\ worth\ \$400|shinty\ voucher\ benefit\ up\ to\ \$400|shinty\ voucher\ benefits\ up\ to\ \$400|shinty\ voucher\ benefit\ of\ \$600|shinty\ voucher\ benefits\ of\ \$600|shinty\ voucher\ benefit\ worth\ \$600|shinty\ voucher\ benefits\ worth\ \$600|shinty\ voucher\ benefit\ up\ to\ \$600|shinty\ voucher\ benefits\ up\ to\ \$600|shinty\ voucher\ benefit\ of\ \$800|shinty\ voucher\ benefits\ of\ \$800|shinty\ voucher\ benefit\ worth\ \$800|shinty\ voucher\ benefits\ worth\ \$800|shinty\ voucher\ benefit\ up\ to\ \$800|shinty\ voucher\ benefits\ up\ to\ \$800|shinty\ voucher\ benefit\ for\ dads|shinty\ voucher\ benefits\ for\ dads|shinty\ voucher\ benefit\ for\ fathers|shinty\ voucher\ benefits\ for\ fathers|shinty\ voucher\ benefits\ for\ parents|shinty\ voucher\ benefit\ for\ crew|shinty\ voucher\ benefits\ for\ crew|shinty\ voucher\ benefit\ for\ aides|shinty\ voucher\ benefits\ for\ aides|shinty\ voucher\ benefit\ for\ temps|shinty\ voucher\ benefits\ for\ temps|shinty\ voucher\ benefit\ for\ helpers|shinty\ voucher\ benefits\ for\ helpers|shinty\ voucher\ benefit\ for\ apprentices|shinty\ voucher\ benefits\ for\ apprentices|shinty\ voucher\ benefit\ for\ applicants|shinty\ voucher\ benefits\ for\ applicants|shinty\ voucher\ benefit\ for\ candidates|shinty\ voucher\ benefits\ for\ candidates|shinty\ voucher\ benefit\ for\ executives|shinty\ voucher\ benefits\ for\ executives|shinty\ voucher\ benefit\ bonus|shinty\ voucher\ benefits\ bonus|shinty\ voucher\ benefit\ grant|shinty\ voucher\ benefits\ grant|shinty\ voucher\ benefit\ points|shinty\ voucher\ benefits\ points|shinty\ voucher\ benefit\ reward|shinty\ voucher\ benefits\ reward|shinty\ voucher\ benefit\ coverage|shinty\ voucher\ benefits\ coverage|shinty\ voucher\ benefit\ fund|shinty\ voucher\ benefits\ fund|shinty\ voucher\ benefit\ support|shinty\ voucher\ benefits\ support|additional\ shinty\ voucher\ benefit|additional\ shinty\ voucher\ benefits|extra\ shinty\ voucher\ benefit|extra\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ \$400|shinty\ voucher\ benefits\ \$400|shinty\ voucher\ benefit\ \$600|shinty\ voucher\ benefits\ \$600|shinty\ voucher\ benefit\ \$800|shinty\ voucher\ benefits\ \$800|shinty\ voucher\ benefit\ \$900|shinty\ voucher\ benefits\ \$900|shinty\ voucher\ benefit\ of\ \$900|shinty\ voucher\ benefits\ of\ \$900|shinty\ voucher\ benefit\ worth\ \$900|shinty\ voucher\ benefits\ worth\ \$900|shinty\ voucher\ benefit\ up\ to\ \$900|shinty\ voucher\ benefits\ up\ to\ \$900|shinty\ voucher\ benefit\ for\ moms|shinty\ voucher\ benefits\ for\ moms|shinty\ voucher\ benefit\ for\ mothers|shinty\ voucher\ benefits\ for\ mothers|shinty\ voucher\ benefit\ for\ kids|shinty\ voucher\ benefits\ for\ kids|shinty\ voucher\ benefit\ for\ children|shinty\ voucher\ benefits\ for\ children|shinty\ voucher\ benefit\ for\ seniors|shinty\ voucher\ benefits\ for\ seniors|shinty\ voucher\ benefit\ for\ retirees|shinty\ voucher\ benefits\ for\ retirees|shinty\ voucher\ benefit\ for\ veterans|shinty\ voucher\ benefits\ for\ veterans|shinty\ voucher\ benefit\ for\ spouses|shinty\ voucher\ benefits\ for\ spouses|shinty\ voucher\ benefit\ for\ partners|shinty\ voucher\ benefits\ for\ partners|shinty\ voucher\ benefit\ for\ families|shinty\ voucher\ benefits\ for\ families|shinty\ voucher\ benefit\ for\ dependents|shinty\ voucher\ benefits\ for\ dependents|shinty\ voucher\ benefit\ card|shinty\ voucher\ benefits\ card|shinty\ voucher\ benefit\ pass|shinty\ voucher\ benefits\ pass|shinty\ voucher\ benefit\ access|shinty\ voucher\ benefits\ access|shinty\ voucher\ benefit\ entry|shinty\ voucher\ benefits\ entry|shinty\ voucher\ benefit\ \$1000|shinty\ voucher\ benefits\ \$1000|shinty\ voucher\ benefit\ worth\ \$1000|shinty\ voucher\ benefits\ worth\ \$1000|shinty\ voucher\ benefit\ up\ to\ \$1000|shinty\ voucher\ benefits\ up\ to\ \$1000|shinty\ voucher\ benefit\ \$125|shinty\ voucher\ benefits\ \$125|shinty\ voucher\ benefit\ \$175|shinty\ voucher\ benefits\ \$175|shinty\ voucher\ benefit\ for\ grandparents|shinty\ voucher\ benefits\ for\ grandparents|shinty\ voucher\ benefit\ for\ toddlers|shinty\ voucher\ benefits\ for\ toddlers|shinty\ voucher\ benefit\ for\ infants|shinty\ voucher\ benefits\ for\ infants|shinty\ voucher\ benefit\ for\ babies|shinty\ voucher\ benefits\ for\ babies|shinty\ voucher\ benefit\ for\ teens|shinty\ voucher\ benefits\ for\ teens|shinty\ voucher\ benefit\ for\ teenagers|shinty\ voucher\ benefits\ for\ teenagers|shinty\ voucher\ benefit\ for\ adults|shinty\ voucher\ benefits\ for\ adults|shinty\ voucher\ benefit\ for\ women|shinty\ voucher\ benefits\ for\ women|shinty\ voucher\ benefit\ for\ men|shinty\ voucher\ benefits\ for\ men|shinty\ voucher\ benefit\ for\ girls|shinty\ voucher\ benefits\ for\ girls|shinty\ voucher\ benefit\ for\ boys|shinty\ voucher\ benefits\ for\ boys|shinty\ voucher\ benefit\ ticket|shinty\ voucher\ benefits\ ticket|shinty\ voucher\ benefits\ voucher|shinty\ voucher\ benefit\ membership|shinty\ voucher\ benefits\ membership|shinty\ voucher\ benefit\ subscription|shinty\ voucher\ benefits\ subscription|shinty\ voucher\ benefit\ \$1500|shinty\ voucher\ benefits\ \$1500|shinty\ voucher\ benefit\ worth\ \$1500|shinty\ voucher\ benefits\ worth\ \$1500|shinty\ voucher\ benefit\ up\ to\ \$1500|shinty\ voucher\ benefits\ up\ to\ \$1500|shinty\ voucher\ benefit\ \$225|shinty\ voucher\ benefits\ \$225|shinty\ voucher\ benefit\ \$275|shinty\ voucher\ benefits\ \$275|shinty\ voucher\ benefit\ is\ included|shinty\ voucher\ benefits\ are\ included|shinty\ voucher\ benefit\ is\ provided|shinty\ voucher\ benefits\ are\ provided|shinty\ voucher\ benefit\ \-\ included|shinty\ voucher\ benefits\ \-\ included|shinty\ voucher\ benefit\ \-\ provided|shinty\ voucher\ benefits\ \-\ provided|a\ monthly\ shinty\ voucher\ benefit|a\ monthly\ shinty\ voucher\ benefits|the\ monthly\ shinty\ voucher\ benefit|shinty\ voucher\ benefit\ per\ month|shinty\ voucher\ benefits\ per\ month|shinty\ voucher\ benefit\ per\ year|shinty\ voucher\ benefits\ per\ year|shinty\ voucher\ benefit\ \(worth\ \$100\)|shinty\ voucher\ benefits\ \(worth\ \$100\)|shinty\ voucher\ benefit\ \&\ more|shinty\ voucher\ benefits\ \&\ more|shinty\ voucher\ benefit\ from\ day\ one|shinty\ voucher\ benefits\ from\ day\ one|shinty\ voucher\ benefit\ for\ every\ employee|shinty\ voucher\ benefits\ for\ every\ employee|shinty\ voucher\ benefit\ for\ each\ employee|shinty\ voucher\ benefits\ for\ each\ employee|shinty\ voucher\ benefit\ for\ every\ worker|shinty\ voucher\ benefits\ for\ every\ worker|shinty\ voucher\ benefit\ for\ each\ worker|shinty\ voucher\ benefits\ for\ each\ worker|shinty\ voucher\ benefit\ for\ employee|shinty\ voucher\ benefits\ for\ employee|shinty\ voucher\ benefit\ for\ worker|shinty\ voucher\ benefits\ for\ worker|shinty\ voucher\ benefit\ for\ all\ the\ staff|shinty\ voucher\ benefits\ for\ all\ the\ staff|shinty\ voucher\ benefit\ for\ all\ the\ employees|shinty\ voucher\ benefits\ for\ all\ the\ employees|shinty\ voucher\ benefit\ perks|shinty\ voucher\ benefits\ perks|shinty\ voucher\ benefit\ weekly|shinty\ voucher\ benefits\ weekly|shinty\ voucher\ benefit\ \$700|shinty\ voucher\ benefits\ \$700|shinty\ voucher\ benefit\ \$500|shinty\ voucher\ benefits\ \$500|shinty\ voucher\ benefit\ worth\ \$950|shinty\ voucher\ benefits\ worth\ \$950|shinty\ voucher\ benefit\ worth\ \$700|shinty\ voucher\ benefits\ worth\ \$700|shinty\ voucher\ benefit\ up\ to\ \$700|shinty\ voucher\ benefits\ up\ to\ \$700|shinty\ voucher\ benefit\ for\ sons|shinty\ voucher\ benefits\ for\ sons|shinty\ voucher\ benefit\ for\ daughters|shinty\ voucher\ benefits\ for\ daughters|shinty\ voucher\ benefit\ for\ siblings|shinty\ voucher\ benefits\ for\ siblings|shinty\ voucher\ benefit\ for\ brothers|shinty\ voucher\ benefits\ for\ brothers|shinty\ voucher\ benefit\ for\ sisters|shinty\ voucher\ benefits\ for\ sisters|shinty\ voucher\ benefit\ for\ husbands|shinty\ voucher\ benefits\ for\ husbands|shinty\ voucher\ benefit\ for\ wives|shinty\ voucher\ benefits\ for\ wives|shinty\ voucher\ benefit\ for\ grandchildren|shinty\ voucher\ benefits\ for\ grandchildren|shinty\ voucher\ benefit\ for\ nieces|shinty\ voucher\ benefits\ for\ nieces|shinty\ voucher\ benefit\ for\ nephews|shinty\ voucher\ benefits\ for\ nephews|shinty\ voucher\ benefit\ for\ uncles|shinty\ voucher\ benefits\ for\ uncles|shinty\ voucher\ benefit\ for\ aunts|shinty\ voucher\ benefits\ for\ aunts|shinty\ voucher\ benefit\ for\ cousins|shinty\ voucher\ benefits\ for\ cousins|shinty\ voucher\ benefit\ wallet|shinty\ voucher\ benefits\ wallet|shinty\ voucher\ benefit\ gift|shinty\ voucher\ benefits\ gift|shinty\ voucher\ benefit\ coupon|shinty\ voucher\ benefits\ coupon|shinty\ voucher\ benefit\ deal|shinty\ voucher\ benefits\ deal|shinty\ voucher\ benefit\ credit\ card|shinty\ voucher\ benefits\ credit\ card|shinty\ voucher\ benefit\ gift\ card|shinty\ voucher\ benefits\ gift\ card|shinty\ voucher\ benefit\ \$2000|shinty\ voucher\ benefits\ \$2000|shinty\ voucher\ benefit\ worth\ \$2000|shinty\ voucher\ benefits\ worth\ \$2000|shinty\ voucher\ benefit\ up\ to\ \$2000|shinty\ voucher\ benefits\ up\ to\ \$2000|shinty\ voucher\ benefit\ \$325|shinty\ voucher\ benefits\ \$325|shinty\ voucher\ benefit\ \$375|shinty\ voucher\ benefits\ \$375|shinty\ voucher\ benefit…|shinty\ voucher\ benefits…|shinty\ voucher\ benefit\ …|shinty\ voucher\ benefits\ …|shinty\ voucher\ benefit\-|shinty\ voucher\ benefits\-|shinty\ voucher\ benefit\ \-|shinty\ voucher\ benefits\ \-|shinty\ voucher\ benefit–|shinty\ voucher\ benefits–|shinty\ voucher\ benefit—|shinty\ voucher\ benefits—|shinty\ voucher\ benefit\ wallet\ for\ employees|shinty\ voucher\ benefits\ wallet\ for\ employees|shinty\ voucher\ benefit\ wallet\ for\ staff|shinty\ voucher\ benefits\ wallet\ for\ staff|shinty\ voucher\ benefit\ for\ in\-laws|shinty\ voucher\ benefits\ for\ in\-laws|shinty\ voucher\ benefit\ for\ stepchildren|shinty\ voucher\ benefits\ for\ stepchildren|shinty\ voucher\ benefit\ for\ stepkids|shinty\ voucher\ benefits\ for\ stepkids|shinty\ voucher\ benefit\ for\ foster\ children|shinty\ voucher\ benefits\ for\ foster\ children|shinty\ voucher\ benefit\ for\ adopted\ children|shinty\ voucher\ benefits\ for\ adopted\ children|shinty\ voucher\ benefit\ for\ godchildren|shinty\ voucher\ benefits\ for\ godchildren|shinty\ voucher\ benefit\ for\ grandsons|shinty\ voucher\ benefits\ for\ grandsons|shinty\ voucher\ benefit\ for\ granddaughters|shinty\ voucher\ benefits\ for\ granddaughters|shinty\ voucher\ benefit\ for\ great\-grandchildren|shinty\ voucher\ benefits\ for\ great\-grandchildren|shinty\ voucher\ benefit\ for\ parents\-in\-law|shinty\ voucher\ benefits\ for\ parents\-in\-law|shinty\ voucher\ benefit\ for\ mothers\-in\-law|shinty\ voucher\ benefits\ for\ mothers\-in\-law|shinty\ voucher\ benefit\ for\ fathers\-in\-law|shinty\ voucher\ benefits\ for\ fathers\-in\-law|shinty\ voucher\ benefit\ for\ sisters\-in\-law|shinty\ voucher\ benefits\ for\ sisters\-in\-law|shinty\ voucher\ benefit\ for\ brothers\-in\-law|shinty\ voucher\ benefits\ for\ brothers\-in\-law|shinty\ voucher\ benefit\ check|shinty\ voucher\ benefits\ check|shinty\ voucher\ benefit\ payout|shinty\ voucher\ benefits\ payout|shinty\ voucher\ benefit\ app|shinty\ voucher\ benefits\ app|shinty\ voucher\ benefit\ portal|shinty\ voucher\ benefits\ portal|shinty\ voucher\ benefit\ account|shinty\ voucher\ benefits\ account|shinty\ voucher\ benefit\ balance|shinty\ voucher\ benefits\ balance|shinty\ voucher\ benefit\ \$2500|shinty\ voucher\ benefits\ \$2500|shinty\ voucher\ benefit\ worth\ \$2500|shinty\ voucher\ benefits\ worth\ \$2500|shinty\ voucher\ benefit\ up\ to\ \$2500|shinty\ voucher\ benefits\ up\ to\ \$2500|shinty\ voucher\ benefit\ \$100|shinty\ voucher\ benefits\ \$100|shinty\ voucher\ benefit\ \$425|shinty\ voucher\ benefits\ \$425|shinty\ voucher\ benefit\ \$475|shinty\ voucher\ benefits\ \$475|shinty\ voucher\ benefit\ each\ month|shinty\ voucher\ benefits\ each\ month|shinty\ voucher\ benefit\ every\ month|shinty\ voucher\ benefits\ every\ month|shinty\ voucher\ benefit\ each\ year|shinty\ voucher\ benefits\ each\ year|shinty\ voucher\ benefit\ every\ year|shinty\ voucher\ benefits\ every\ year|shinty\ voucher\ benefit\ each\ week|shinty\ voucher\ benefits\ each\ week|shinty\ voucher\ benefit\ every\ week|shinty\ voucher\ benefits\ every\ week|shinty\ voucher\ benefit\ each\ day|shinty\ voucher\ benefits\ each\ day|shinty\ voucher\ benefit\ every\ day|shinty\ voucher\ benefits\ every\ day|shinty\ voucher\ benefit\ per\ week|shinty\ voucher\ benefits\ per\ week|shinty\ voucher\ benefit\ per\ day|shinty\ voucher\ benefits\ per\ day|shinty\ voucher\ benefit;|shinty\ voucher\ benefits;|shinty\ voucher\ benefit,|shinty\ voucher\ benefits,|shinty\ voucher\ benefit\ check\ for\ employees|shinty\ voucher\ benefits\ check\ for\ employees|shinty\ voucher\ benefit\ account\ for\ staff|shinty\ voucher\ benefits\ account\ for\ staff|free\ shinty\ voucher\ benefits\ for\ all\ staff|free\ shinty\ voucher\ benefit\ for\ all\ employees|free\ shinty\ voucher\ benefits\ for\ all\ employees|free\ shinty\ voucher\ benefits\ for\ team|free\ shinty\ voucher\ benefit\ for\ volunteers|free\ shinty\ voucher\ benefits\ for\ volunteers|free\ shinty\ voucher\ benefit\ for\ workers|free\ shinty\ voucher\ benefits\ for\ workers|free\ shinty\ voucher\ benefit\ for\ everyone|free\ shinty\ voucher\ benefits\ for\ everyone|free\ shinty\ voucher\ benefit\ for\ team\ members|free\ shinty\ voucher\ benefits\ for\ team\ members|free\ shinty\ voucher\ benefit\ for\ colleagues|free\ shinty\ voucher\ benefits\ for\ colleagues|includes\ shinty\ voucher\ benefit\ for\ staff|includes\ shinty\ voucher\ benefits\ for\ staff|includes\ shinty\ voucher\ benefit\ for\ employees|includes\ shinty\ voucher\ benefits\ for\ employees|includes\ shinty\ voucher\ benefit\ for\ all\ staff|includes\ shinty\ voucher\ benefits\ for\ all\ staff|includes\ shinty\ voucher\ benefit\ for\ all\ employees|includes\ shinty\ voucher\ benefits\ for\ all\ employees|includes\ shinty\ voucher\ benefit\ for\ team|includes\ shinty\ voucher\ benefits\ for\ team|includes\ shinty\ voucher\ benefit\ for\ volunteers|includes\ shinty\ voucher\ benefits\ for\ volunteers|includes\ shinty\ voucher\ benefit\ for\ workers|includes\ shinty\ voucher\ benefits\ for\ workers|includes\ shinty\ voucher\ benefit\ for\ everyone|includes\ shinty\ voucher\ benefits\ for\ everyone|includes\ shinty\ voucher\ benefit\ for\ team\ members|includes\ shinty\ voucher\ benefits\ for\ team\ members|includes\ shinty\ voucher\ benefit\ for\ colleagues|includes\ shinty\ voucher\ benefits\ for\ colleagues|with\ shinty\ voucher\ benefit\ for\ staff|with\ shinty\ voucher\ benefits\ for\ staff|with\ shinty\ voucher\ benefit\ for\ employees|with\ shinty\ voucher\ benefits\ for\ employees|with\ shinty\ voucher\ benefit\ for\ all\ staff|with\ shinty\ voucher\ benefits\ for\ all\ staff|with\ shinty\ voucher\ benefit\ for\ all\ employees|with\ shinty\ voucher\ benefits\ for\ all\ employees|with\ shinty\ voucher\ benefit\ for\ team|with\ shinty\ voucher\ benefits\ for\ team|with\ shinty\ voucher\ benefit\ for\ volunteers|with\ shinty\ voucher\ benefits\ for\ volunteers|with\ shinty\ voucher\ benefit\ for\ workers|with\ shinty\ voucher\ benefits\ for\ workers|with\ shinty\ voucher\ benefit\ for\ everyone|with\ shinty\ voucher\ benefits\ for\ everyone|with\ shinty\ voucher\ benefit\ for\ team\ members|with\ shinty\ voucher\ benefits\ for\ team\ members|with\ shinty\ voucher\ benefit\ for\ colleagues|with\ shinty\ voucher\ benefits\ for\ colleagues|our\ shinty\ voucher\ benefits\ for\ employees|our\ shinty\ voucher\ benefit\ for\ all\ staff|our\ shinty\ voucher\ benefits\ for\ all\ staff|our\ shinty\ voucher\ benefit\ for\ all\ employees|our\ shinty\ voucher\ benefits\ for\ all\ employees|our\ shinty\ voucher\ benefits\ for\ team|our\ shinty\ voucher\ benefit\ for\ volunteers|our\ shinty\ voucher\ benefits\ for\ volunteers|our\ shinty\ voucher\ benefit\ for\ workers|our\ shinty\ voucher\ benefits\ for\ workers|our\ shinty\ voucher\ benefit\ for\ everyone|our\ shinty\ voucher\ benefits\ for\ everyone|our\ shinty\ voucher\ benefit\ for\ team\ members|our\ shinty\ voucher\ benefits\ for\ team\ members|our\ shinty\ voucher\ benefit\ for\ colleagues|our\ shinty\ voucher\ benefits\ for\ colleagues|your\ shinty\ voucher\ benefits\ for\ staff|your\ shinty\ voucher\ benefit\ for\ employees|your\ shinty\ voucher\ benefits\ for\ employees|your\ shinty\ voucher\ benefit\ for\ all\ staff|your\ shinty\ voucher\ benefits\ for\ all\ staff|your\ shinty\ voucher\ benefit\ for\ all\ employees|your\ shinty\ voucher\ benefits\ for\ all\ employees|your\ shinty\ voucher\ benefit\ for\ team|your\ shinty\ voucher\ benefits\ for\ team|your\ shinty\ voucher\ benefit\ for\ volunteers|your\ shinty\ voucher\ benefits\ for\ volunteers|your\ shinty\ voucher\ benefit\ for\ workers|your\ shinty\ voucher\ benefits\ for\ workers|your\ shinty\ voucher\ benefit\ for\ everyone|your\ shinty\ voucher\ benefits\ for\ everyone|your\ shinty\ voucher\ benefit\ for\ team\ members|your\ shinty\ voucher\ benefits\ for\ team\ members|your\ shinty\ voucher\ benefit\ for\ colleagues|your\ shinty\ voucher\ benefits\ for\ colleagues|shinty\ voucher\ benefit\ for\ widows|shinty\ voucher\ benefits\ for\ widows|shinty\ voucher\ benefit\ for\ widowers|shinty\ voucher\ benefits\ for\ widowers|shinty\ voucher\ benefit\ for\ orphans|shinty\ voucher\ benefits\ for\ orphans|shinty\ voucher\ benefit\ for\ foster\ parents|shinty\ voucher\ benefits\ for\ foster\ parents|shinty\ voucher\ benefit\ for\ single\ parents|shinty\ voucher\ benefits\ for\ single\ parents|shinty\ voucher\ benefit\ for\ new\ parents|shinty\ voucher\ benefits\ for\ new\ parents|shinty\ voucher\ benefit\ for\ expecting\ mothers|shinty\ voucher\ benefits\ for\ expecting\ mothers|shinty\ voucher\ benefit\ for\ pregnant\ women|shinty\ voucher\ benefits\ for\ pregnant\ women|shinty\ voucher\ benefit\ helpline|shinty\ voucher\ benefits\ helpline|shinty\ voucher\ benefit\ hotline|shinty\ voucher\ benefits\ hotline|shinty\ voucher\ benefit\ center|shinty\ voucher\ benefits\ center|shinty\ voucher\ benefit\ centre|shinty\ voucher\ benefits\ centre|shinty\ voucher\ benefit\ office|shinty\ voucher\ benefits\ office|shinty\ voucher\ benefit\ desk|shinty\ voucher\ benefits\ desk|shinty\ voucher\ benefit\ line|shinty\ voucher\ benefits\ line|shinty\ voucher\ benefit\ \$3000|shinty\ voucher\ benefits\ \$3000|shinty\ voucher\ benefit\ worth\ \$3000|shinty\ voucher\ benefits\ worth\ \$3000|shinty\ voucher\ benefit\ up\ to\ \$3000|shinty\ voucher\ benefits\ up\ to\ \$3000|shinty\ voucher\ benefit\ \$525|shinty\ voucher\ benefits\ \$525|shinty\ voucher\ benefit\ \$575|shinty\ voucher\ benefits\ \$575|shinty\ voucher\ benefit\ twice\ a\ month|shinty\ voucher\ benefits\ twice\ a\ month|shinty\ voucher\ benefit\ twice\ a\ year|shinty\ voucher\ benefits\ twice\ a\ year|shinty\ voucher\ benefit\ once\ a\ month|shinty\ voucher\ benefits\ once\ a\ month|shinty\ voucher\ benefit\ once\ a\ year|shinty\ voucher\ benefits\ once\ a\ year|shinty\ voucher\ benefit\.\.|shinty\ voucher\ benefits\.\.|free\ shinty\-voucher\ benefit|free\ shinty\-voucher\ benefits|includes\ shinty\-voucher\ benefit|includes\ shinty\-voucher\ benefits|with\ shinty\-voucher\ benefit|with\ shinty\-voucher\ benefits|our\ shinty\-voucher\ benefit|our\ shinty\-voucher\ benefits|your\ shinty\-voucher\ benefit|your\ shinty\-voucher\ benefits|a\ shinty\-voucher\ benefits|the\ shinty\-voucher\ benefit|monthly\ shinty\-voucher\ benefit|monthly\ shinty\-voucher\ benefits|annual\ shinty\-voucher\ benefit|annual\ shinty\-voucher\ benefits|generous\ shinty\-voucher\ benefit|generous\ shinty\-voucher\ benefits|paid\ shinty\-voucher\ benefit|paid\ shinty\-voucher\ benefits|shinty\-voucher\ benefits\ for\ employees|shinty\-voucher\ benefits\ for\ all\ staff|shinty\-voucher\ benefits\ for\ all\ employees|shinty\-voucher\ benefits\ for\ team|shinty\-voucher\ benefit\ for\ volunteers|shinty\-voucher\ benefits\ for\ volunteers|shinty\-voucher\ benefit\ for\ workers|shinty\-voucher\ benefits\ for\ workers|shinty\-voucher\ benefit\ for\ everyone|shinty\-voucher\ benefits\ for\ everyone|shinty\-voucher\ benefit\ for\ team\ members|shinty\-voucher\ benefits\ for\ team\ members|shinty\-voucher\ benefit\ for\ colleagues|shinty\-voucher\ benefits\ for\ colleagues|shinty\-voucher\ benefit\ for\ contractors|shinty\-voucher\ benefits\ for\ contractors|shinty\-voucher\ benefit\ for\ interns|shinty\-voucher\ benefits\ for\ interns|shinty\-voucher\ benefit\ package|shinty\-voucher\ benefits\ package|shinty\-voucher\ benefit\ scheme|shinty\-voucher\ benefits\ scheme|shinty\-voucher\ benefit\ policy|shinty\-voucher\ benefits\ policy|shinty\-voucher\ benefit\ perk|shinty\-voucher\ benefits\ perk|shinty\-voucher\ benefit\ options|shinty\-voucher\ benefits\ options|shinty\ voucher\ benefit\ \$3500|shinty\ voucher\ benefits\ \$3500|shinty\ voucher\ benefit\ worth\ \$3500|shinty\ voucher\ benefits\ worth\ \$3500|shinty\ voucher\ benefit\ up\ to\ \$3500|shinty\ voucher\ benefits\ up\ to\ \$3500|shinty\ voucher\ benefit\ \$625|shinty\ voucher\ benefits\ \$625|shinty\ voucher\ benefit\ \$675|shinty\ voucher\ benefits\ \$675|shinty\ voucher\ benefit\ for\ stepparents|shinty\ voucher\ benefits\ for\ stepparents|shinty\ voucher\ benefit\ for\ stepmothers|shinty\ voucher\ benefits\ for\ stepmothers|shinty\ voucher\ benefit\ for\ stepfathers|shinty\ voucher\ benefits\ for\ stepfathers|shinty\ voucher\ benefit\ for\ godparents|shinty\ voucher\ benefits\ for\ godparents|shinty\ voucher\ benefit\ for\ godmothers|shinty\ voucher\ benefits\ for\ godmothers|shinty\ voucher\ benefit\ for\ godfathers|shinty\ voucher\ benefits\ for\ godfathers|shinty\ voucher\ benefit\ for\ boyfriends|shinty\ voucher\ benefits\ for\ boyfriends|shinty\ voucher\ benefit\ for\ girlfriends|shinty\ voucher\ benefits\ for\ girlfriends|shinty\ voucher\ benefit\ marketplace|shinty\ voucher\ benefits\ marketplace|shinty\ voucher\ benefit\ store|shinty\ voucher\ benefits\ store|shinty\ voucher\ benefit\ shop|shinty\ voucher\ benefits\ shop|shinty\ voucher\ benefit\ catalog|shinty\ voucher\ benefits\ catalog|shinty\ voucher\ benefit\ catalogue|shinty\ voucher\ benefits\ catalogue|shinty\ voucher\ benefit\ directory|shinty\ voucher\ benefits\ directory|shinty\ voucher\ benefit\ guide|shinty\ voucher\ benefits\ guide|shinty\ voucher\ benefit\ handbook|shinty\ voucher\ benefits\ handbook|shinty\ voucher\ benefit\ every\ other\ month|shinty\ voucher\ benefits\ every\ other\ month|shinty\ voucher\ benefit\ every\ other\ year|shinty\ voucher\ benefits\ every\ other\ year|shinty\ voucher\ benefit\ every\ other\ week|shinty\ voucher\ benefits\ every\ other\ week|shinty\ voucher\ benefit\ twice\ weekly|shinty\ voucher\ benefits\ twice\ weekly|shinty\ voucher\ benefit\ twice\ monthly|shinty\ voucher\ benefits\ twice\ monthly|shinty\ voucher\ benefit\ twice\ yearly|shinty\ voucher\ benefits\ twice\ yearly|shinty\ voucher\ benefit\ once\ weekly|shinty\ voucher\ benefits\ once\ weekly|shinty\ voucher\ benefits\.\.\.|"shinty\ voucher\ benefit"|"shinty\ voucher\ benefits"|'shinty\ voucher\ benefit'|'shinty\ voucher\ benefits'|“shinty\ voucher\ benefit”|“shinty\ voucher\ benefits”|‘shinty\ voucher\ benefit’|‘shinty\ voucher\ benefits’|\[shinty\ voucher\ benefit\]|\[shinty\ voucher\ benefits\]|\{shinty\ voucher\ benefit\}|\{shinty\ voucher\ benefits\}|«shinty\ voucher\ benefit»|«shinty\ voucher\ benefits»|\(shinty\ voucher\ benefit|\(shinty\ voucher\ benefits|\[shinty\ voucher\ benefit|\[shinty\ voucher\ benefits|shinty​\ voucher\ benefit|shinty​\ voucher\ benefits|shinty\ voucher\ bene​fit|shinty\ voucher\ bene​fits|shinty‌\ voucher\ benefit|shinty‌\ voucher\ benefits|shinty\ voucher\ bene‌fit|shinty\ voucher\ bene‌fits|shinty‍\ voucher\ benefit|shinty‍\ voucher\ benefits|shinty\ voucher\ bene‍fit|shinty\ voucher\ bene‍fits|shinty­\ voucher\ benefit|shinty­\ voucher\ benefits|shinty\ voucher\ bene­fit|shinty\ voucher\ bene­fits|shinty⁠\ voucher\ benefit|shinty⁠\ voucher\ benefits|shinty\ voucher\ bene⁠fit|shinty\ voucher\ bene⁠fits|shinty﻿\ voucher\ benefit|shinty﻿\ voucher\ benefits|shinty\ voucher\ bene﻿fit|shinty\ voucher\ bene﻿fits|shinty\ voucher\ benefit\ \&\ perks|shinty\ voucher\ benefits\ \&\ perks|shinty\ voucher\ benefit\ \+\ perks|shinty\ voucher\ benefits\ \+\ perks|shinty\ voucher\ benefit\ \&\ benefits|shinty\ voucher\ benefits\ \&\ benefits|shinty\ voucher\ benefit\ \+\ benefits|shinty\ voucher\ benefits\ \+\ benefits|shinty\ voucher\ benefit\ \&\ extras|shinty\ voucher\ benefits\ \&\ extras|shinty\ voucher\ benefit\ \+\ extras|shinty\ voucher\ benefits\ \+\ extras|plus\ shinty\ voucher\ benefit|plus\ shinty\ voucher\ benefits|plus\ shinty\ voucher\ benefit\ program|plus\ shinty\ voucher\ benefits\ program|also\ shinty\ voucher\ benefit|also\ shinty\ voucher\ benefits|also\ shinty\ voucher\ benefit\ program|also\ shinty\ voucher\ benefits\ program|our\ shinty\ voucher\ benefit\ scheme|our\ shinty\ voucher\ benefits\ scheme|our\ shinty\ voucher\ benefit\ perk|our\ shinty\ voucher\ benefits\ perk|your\ shinty\ voucher\ benefits\ program|your\ shinty\ voucher\ benefits\ plan|your\ shinty\ voucher\ benefit\ package|your\ shinty\ voucher\ benefits\ package|your\ shinty\ voucher\ benefit\ scheme|your\ shinty\ voucher\ benefits\ scheme|your\ shinty\ voucher\ benefit\ perk|your\ shinty\ voucher\ benefits\ perk|the\ shinty\ voucher\ benefits\ program|the\ shinty\ voucher\ benefits\ scheme|the\ shinty\ voucher\ benefits\ perk|a\ shinty\ voucher\ benefits\ scheme|a\ shinty\ voucher\ benefits\ perk|free\ shinty\ voucher\ benefit\ package|free\ shinty\ voucher\ benefits\ package|free\ shinty\ voucher\ benefit\ scheme|free\ shinty\ voucher\ benefits\ scheme|free\ shinty\ voucher\ benefit\ perk|free\ shinty\ voucher\ benefits\ perk|staff\ shinty\ voucher\ benefits\ program|staff\ shinty\ voucher\ benefit\ plan|staff\ shinty\ voucher\ benefits\ plan|staff\ shinty\ voucher\ benefit\ package|staff\ shinty\ voucher\ benefits\ package|staff\ shinty\ voucher\ benefit\ scheme|staff\ shinty\ voucher\ benefits\ scheme|staff\ shinty\ voucher\ benefit\ perk|staff\ shinty\ voucher\ benefits\ perk|employee\ shinty\ voucher\ benefits\ plan|employee\ shinty\ voucher\ benefit\ package|employee\ shinty\ voucher\ benefits\ package|employee\ shinty\ voucher\ benefit\ scheme|employee\ shinty\ voucher\ benefits\ scheme|employee\ shinty\ voucher\ benefit\ perk|employee\ shinty\ voucher\ benefits\ perk|monthly\ shinty\ voucher\ benefit\ scheme|monthly\ shinty\ voucher\ benefits\ scheme|monthly\ shinty\ voucher\ benefit\ perk|monthly\ shinty\ voucher\ benefits\ perk|annual\ shinty\ voucher\ benefits\ program|annual\ shinty\ voucher\ benefits\ plan|annual\ shinty\ voucher\ benefits\ package|annual\ shinty\ voucher\ benefit\ scheme|annual\ shinty\ voucher\ benefits\ scheme|annual\ shinty\ voucher\ benefit\ perk|annual\ shinty\ voucher\ benefits\ perk|generous\ shinty\ voucher\ benefits\ plan|generous\ shinty\ voucher\ benefits\ package|generous\ shinty\ voucher\ benefit\ scheme|generous\ shinty\ voucher\ benefits\ scheme|generous\ shinty\ voucher\ benefit\ perk|generous\ shinty\ voucher\ benefits\ perk|paid\ shinty\ voucher\ benefit\ program|paid\ shinty\ voucher\ benefits\ program|paid\ shinty\ voucher\ benefit\ plan|paid\ shinty\ voucher\ benefits\ plan|paid\ shinty\ voucher\ benefit\ package|paid\ shinty\ voucher\ benefits\ package|paid\ shinty\ voucher\ benefit\ scheme|paid\ shinty\ voucher\ benefits\ scheme|paid\ shinty\ voucher\ benefit\ perk|paid\ shinty\ voucher\ benefits\ perk|includes\ shinty\ voucher\ benefits\ program|includes\ shinty\ voucher\ benefit\ plan|includes\ shinty\ voucher\ benefits\ plan|includes\ shinty\ voucher\ benefit\ package|includes\ shinty\ voucher\ benefits\ package|includes\ shinty\ voucher\ benefit\ scheme|includes\ shinty\ voucher\ benefits\ scheme|includes\ shinty\ voucher\ benefit\ perk|includes\ shinty\ voucher\ benefits\ perk|with\ shinty\ voucher\ benefit\ program|with\ shinty\ voucher\ benefits\ program|with\ shinty\ voucher\ benefit\ plan|with\ shinty\ voucher\ benefits\ plan|with\ shinty\ voucher\ benefit\ package|with\ shinty\ voucher\ benefits\ package|with\ shinty\ voucher\ benefit\ scheme|with\ shinty\ voucher\ benefits\ scheme|with\ shinty\ voucher\ benefit\ perk|with\ shinty\ voucher\ benefits\ perk|shinty\ voucher\ benefit\ for\ fiances|shinty\ voucher\ benefits\ for\ fiances|shinty\ voucher\ benefit\ for\ fiancees|shinty\ voucher\ benefits\ for\ fiancees|shinty\ voucher\ benefit\ for\ roommates|shinty\ voucher\ benefits\ for\ roommates|shinty\ voucher\ benefit\ for\ housemates|shinty\ voucher\ benefits\ for\ housemates|shinty\ voucher\ benefit\ for\ neighbors|shinty\ voucher\ benefits\ for\ neighbors|shinty\ voucher\ benefit\ for\ neighbours|shinty\ voucher\ benefits\ for\ neighbours|shinty\ voucher\ benefit\ for\ guests|shinty\ voucher\ benefits\ for\ guests|shinty\ voucher\ benefit\ for\ visitors|shinty\ voucher\ benefits\ for\ visitors|shinty\ voucher\ benefit\ lounge|shinty\ voucher\ benefits\ lounge|shinty\ voucher\ benefit\ room|shinty\ voucher\ benefits\ room|shinty\ voucher\ benefit\ space|shinty\ voucher\ benefits\ space|shinty\ voucher\ benefit\ area|shinty\ voucher\ benefits\ area|shinty\ voucher\ benefit\ zone|shinty\ voucher\ benefits\ zone|shinty\ voucher\ benefit\ corner|shinty\ voucher\ benefits\ corner|shinty\ voucher\ benefit\ hub|shinty\ voucher\ benefits\ hub|shinty\ voucher\ benefit\ club|shinty\ voucher\ benefits\ club|shinty\ voucher\ benefit\ \$4000|shinty\ voucher\ benefits\ \$4000|shinty\ voucher\ benefit\ worth\ \$4000|shinty\ voucher\ benefits\ worth\ \$4000|shinty\ voucher\ benefit\ up\ to\ \$4000|shinty\ voucher\ benefits\ up\ to\ \$4000|shinty\ voucher\ benefit\ \$725|shinty\ voucher\ benefits\ \$725|shinty\ voucher\ benefit\ \$775|shinty\ voucher\ benefits\ \$775|shinty\ voucher\ benefit\ every\ fortnight|shinty\ voucher\ benefits\ every\ fortnight|shinty\ voucher\ benefit\ fortnightly|shinty\ voucher\ benefits\ fortnightly|shinty\ voucher\ benefit\ biweekly|shinty\ voucher\ benefits\ biweekly|shinty\ voucher\ benefit\ every\ two\ weeks|shinty\ voucher\ benefits\ every\ two\ weeks|shinty\ voucher\ benefit\ every\ two\ months|shinty\ voucher\ benefits\ every\ two\ months|shinty\ voucher\ benefit\~|shinty\ voucher\ benefits\~|shinty\ voucher\ benefit\*|shinty\ voucher\ benefits\*|shinty\ voucher\ benefit\ for\ landlords|shinty\ voucher\ benefits\ for\ landlords|shinty\ voucher\ benefit\ for\ landladies|shinty\ voucher\ benefits\ for\ landladies|shinty\ voucher\ benefit\ for\ tenants|shinty\ voucher\ benefits\ for\ tenants|shinty\ voucher\ benefit\ for\ renters|shinty\ voucher\ benefits\ for\ renters|shinty\ voucher\ benefit\ for\ homeowners|shinty\ voucher\ benefits\ for\ homeowners|shinty\ voucher\ benefit\ for\ residents|shinty\ voucher\ benefits\ for\ residents|shinty\ voucher\ benefit\ for\ occupants|shinty\ voucher\ benefits\ for\ occupants|shinty\ voucher\ benefit\ for\ dwellers|shinty\ voucher\ benefits\ for\ dwellers|shinty\ voucher\ benefit\ for\ lodgers|shinty\ voucher\ benefits\ for\ lodgers|shinty\ voucher\ benefit\ for\ boarders|shinty\ voucher\ benefits\ for\ boarders|shinty\ voucher\ benefit\ arena|shinty\ voucher\ benefits\ arena|shinty\ voucher\ benefit\ stadium|shinty\ voucher\ benefits\ stadium|shinty\ voucher\ benefit\ venue|shinty\ voucher\ benefits\ venue|shinty\ voucher\ benefit\ campus|shinty\ voucher\ benefits\ campus|shinty\ voucher\ benefit\ facility|shinty\ voucher\ benefits\ facility|shinty\ voucher\ benefit\ complex|shinty\ voucher\ benefits\ complex|shinty\ voucher\ benefit\ pavilion|shinty\ voucher\ benefits\ pavilion|shinty\ voucher\ benefit\ terrace|shinty\ voucher\ benefits\ terrace|shinty\ voucher\ benefit\ balcony|shinty\ voucher\ benefits\ balcony|shinty\ voucher\ benefit\ deck|shinty\ voucher\ benefits\ deck|shinty\ voucher\ benefit\ patio|shinty\ voucher\ benefits\ patio|shinty\ voucher\ benefit\ \$4500|shinty\ voucher\ benefits\ \$4500|shinty\ voucher\ benefit\ worth\ \$4500|shinty\ voucher\ benefits\ worth\ \$4500|shinty\ voucher\ benefit\ up\ to\ \$4500|shinty\ voucher\ benefits\ up\ to\ \$4500|shinty\ voucher\ benefit\ \$825|shinty\ voucher\ benefits\ \$825|shinty\ voucher\ benefit\ \$875|shinty\ voucher\ benefits\ \$875|shinty\ voucher\ benefit\ each\ quarter|shinty\ voucher\ benefits\ each\ quarter|shinty\ voucher\ benefit\ per\ quarter|shinty\ voucher\ benefits\ per\ quarter|shinty\ voucher\ benefit\ every\ semester|shinty\ voucher\ benefits\ every\ semester|shinty\ voucher\ benefit\ each\ semester|shinty\ voucher\ benefits\ each\ semester|shinty\ voucher\ benefit\ per\ semester|shinty\ voucher\ benefits\ per\ semester|shinty\ voucher\ benefit\ every\ trimester|shinty\ voucher\ benefits\ every\ trimester|shinty\ voucher\ benefit\^|shinty\ voucher\ benefits\^|shinty\ voucher\ benefit\#|shinty\ voucher\ benefits\#|shinty\ voucher\ benefit@|shinty\ voucher\ benefits@|•shinty\ voucher\ benefit|•shinty\ voucher\ benefits|\*\ shinty\ voucher\ benefit|\*\ shinty\ voucher\ benefits|>\ shinty\ voucher\ benefit|>\ shinty\ voucher\ benefits|—\ shinty\ voucher\ benefit|—\ shinty\ voucher\ benefits|–\ shinty\ voucher\ benefit|–\ shinty\ voucher\ benefits|enjoy\ shinty\ voucher\ benefit|enjoy\ shinty\ voucher\ benefits|enjoy\ shinty\ voucher\ benefit\ program|enjoy\ shinty\ voucher\ benefits\ program|get\ shinty\ voucher\ benefit|get\ shinty\ voucher\ benefits|get\ shinty\ voucher\ benefit\ program|get\ shinty\ voucher\ benefits\ program|receive\ shinty\ voucher\ benefit|receive\ shinty\ voucher\ benefits|receive\ shinty\ voucher\ benefit\ program|receive\ shinty\ voucher\ benefits\ program|offering\ shinty\ voucher\ benefit|offering\ shinty\ voucher\ benefits|offering\ shinty\ voucher\ benefit\ program|offering\ shinty\ voucher\ benefits\ program|providing\ shinty\ voucher\ benefit|providing\ shinty\ voucher\ benefits|providing\ shinty\ voucher\ benefit\ program|providing\ shinty\ voucher\ benefits\ program|featuring\ shinty\ voucher\ benefit|featuring\ shinty\ voucher\ benefits|featuring\ shinty\ voucher\ benefit\ program|featuring\ shinty\ voucher\ benefits\ program|shinty\ voucher\ benefit\ \&\ rewards|shinty\ voucher\ benefits\ \&\ rewards|shinty\ voucher\ benefit\ \+\ rewards|shinty\ voucher\ benefits\ \+\ rewards|shinty\ voucher\ benefit\ \&\ savings|shinty\ voucher\ benefits\ \&\ savings|shinty\ voucher\ benefit\ \+\ savings|shinty\ voucher\ benefits\ \+\ savings|shinty\ voucher\ benefit\ \&\ discounts|shinty\ voucher\ benefits\ \&\ discounts|shinty\ voucher\ benefit\ \+\ discounts|shinty\ voucher\ benefits\ \+\ discounts|‹shinty\ voucher\ benefit›|‹shinty\ voucher\ benefits›|„shinty\ voucher\ benefit“|„shinty\ voucher\ benefits“|〈shinty\ voucher\ benefit〉|〈shinty\ voucher\ benefits〉|​shinty\ voucher\ benefit|​shinty\ voucher\ benefits|shinty\ voucher\ benefit​|shinty\ voucher\ benefits​|⁠shinty\ voucher\ benefit|⁠shinty\ voucher\ benefits|shinty\ voucher\ benefit⁠|shinty\ voucher\ benefits⁠|﻿shinty\ voucher\ benefit|﻿shinty\ voucher\ benefits|shinty\ voucher\ benefit﻿|shinty\ voucher\ benefits﻿|great\ shinty\ voucher\ benefit|great\ shinty\ voucher\ benefits|great\ shinty\ voucher\ benefit\ program|discounted\ shinty\ voucher\ benefit|discounted\ shinty\ voucher\ benefits|discounted\ shinty\ voucher\ benefit\ program|employer\-paid\ shinty\ voucher\ benefit|employer\-paid\ shinty\ voucher\ benefits|employer\-paid\ shinty\ voucher\ benefit\ program|company\-paid\ shinty\ voucher\ benefit|company\-paid\ shinty\ voucher\ benefits|company\-paid\ shinty\ voucher\ benefit\ program|exclusive\ shinty\ voucher\ benefit|exclusive\ shinty\ voucher\ benefits|exclusive\ shinty\ voucher\ benefit\ program|premium\ shinty\ voucher\ benefit|premium\ shinty\ voucher\ benefits|premium\ shinty\ voucher\ benefit\ program|shinty\ voucher\ benefit\ after\ probation|shinty\ voucher\ benefits\ after\ probation|shinty\ voucher\ benefit\ for\ part\-time\ employees|shinty\ voucher\ benefits\ for\ part\-time\ employees|shinty\ voucher\ benefit\ for\ full\-time\ employees|shinty\ voucher\ benefits\ for\ full\-time\ employees|shinty\ voucher\ benefit\?\?|shinty\ voucher\ benefits\?\?|shinty\ voucher\ benefits!\?|shinty\ voucher\ benefit\ for\ customers|shinty\ voucher\ benefits\ for\ customers|shinty\ voucher\ benefit\ for\ clients|shinty\ voucher\ benefits\ for\ clients|shinty\ voucher\ benefits\ for\ members|shinty\ voucher\ benefit\ for\ subscribers|shinty\ voucher\ benefits\ for\ subscribers|shinty\ voucher\ benefit\ for\ patrons|shinty\ voucher\ benefits\ for\ patrons|shinty\ voucher\ benefit\ for\ shoppers|shinty\ voucher\ benefits\ for\ shoppers|shinty\ voucher\ benefit\ for\ buyers|shinty\ voucher\ benefits\ for\ buyers|shinty\ voucher\ benefit\ for\ users|shinty\ voucher\ benefits\ for\ users|shinty\ voucher\ benefit\ studio|shinty\ voucher\ benefits\ studio|shinty\ voucher\ benefit\ gymnasium|shinty\ voucher\ benefits\ gymnasium|shinty\ voucher\ benefit\ courtyard|shinty\ voucher\ benefits\ courtyard|shinty\ voucher\ benefit\ garden|shinty\ voucher\ benefits\ garden|shinty\ voucher\ benefit\ rooftop|shinty\ voucher\ benefits\ rooftop|shinty\ voucher\ benefit\ clubhouse|shinty\ voucher\ benefits\ clubhouse|shinty\ voucher\ benefit\ lodge|shinty\ voucher\ benefits\ lodge|shinty\ voucher\ benefit\ resort|shinty\ voucher\ benefits\ resort|shinty\ voucher\ benefit\ \$5000|shinty\ voucher\ benefits\ \$5000|shinty\ voucher\ benefit\ worth\ \$5000|shinty\ voucher\ benefits\ worth\ \$5000|shinty\ voucher\ benefit\ up\ to\ \$5000|shinty\ voucher\ benefits\ up\ to\ \$5000|shinty\ voucher\ benefit\ \$925|shinty\ voucher\ benefits\ \$925|shinty\ voucher\ benefit\ \$975|shinty\ voucher\ benefits\ \$975|shinty\ voucher\ benefit\ per\ annum|shinty\ voucher\ benefits\ per\ annum|shinty\ voucher\ benefit\ each\ trimester|shinty\ voucher\ benefits\ each\ trimester|shinty\ voucher\ benefit\ per\ trimester|shinty\ voucher\ benefits\ per\ trimester|shinty\ voucher\ benefit\ every\ academic\ year|shinty\ voucher\ benefits\ every\ academic\ year|shinty\ voucher\ benefit\ each\ academic\ year|shinty\ voucher\ benefits\ each\ academic\ year|claim\ shinty\ voucher\ benefit|claim\ shinty\ voucher\ benefits|redeem\ shinty\ voucher\ benefit|redeem\ shinty\ voucher\ benefits|unlock\ shinty\ voucher\ benefit|unlock\ shinty\ voucher\ benefits|access\ shinty\ voucher\ benefit|access\ shinty\ voucher\ benefits|explore\ shinty\ voucher\ benefit|explore\ shinty\ voucher\ benefits|discover\ shinty\ voucher\ benefit|discover\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ \&\ bonuses|shinty\ voucher\ benefits\ \&\ bonuses|shinty\ voucher\ benefit\ \+\ bonuses|shinty\ voucher\ benefits\ \+\ bonuses|shinty\ voucher\ benefit\ \&\ offers|shinty\ voucher\ benefits\ \&\ offers|shinty\ voucher\ benefit\ \+\ offers|shinty\ voucher\ benefits\ \+\ offers|shinty\ voucher\ benefit\ \&\ deals|shinty\ voucher\ benefits\ \&\ deals|shinty\ voucher\ benefit\ \+\ deals|shinty\ voucher\ benefits\ \+\ deals|《shinty\ voucher\ benefit》|《shinty\ voucher\ benefits》|「shinty\ voucher\ benefit」|「shinty\ voucher\ benefits」|【shinty\ voucher\ benefit】|【shinty\ voucher\ benefits】|shinty\ voucher\ benefit%|shinty\ voucher\ benefits%|amazing\ shinty\ voucher\ benefit|amazing\ shinty\ voucher\ benefits|amazing\ shinty\ voucher\ benefit\ program|wonderful\ shinty\ voucher\ benefit|wonderful\ shinty\ voucher\ benefits|wonderful\ shinty\ voucher\ benefit\ program|outstanding\ shinty\ voucher\ benefit|outstanding\ shinty\ voucher\ benefits|outstanding\ shinty\ voucher\ benefit\ program|exceptional\ shinty\ voucher\ benefit|exceptional\ shinty\ voucher\ benefits|exceptional\ shinty\ voucher\ benefit\ program|special\ shinty\ voucher\ benefit|special\ shinty\ voucher\ benefits|special\ shinty\ voucher\ benefit\ program|unique\ shinty\ voucher\ benefit|unique\ shinty\ voucher\ benefits|unique\ shinty\ voucher\ benefit\ program|\$200\ shinty\ voucher\ benefit|\$200\ shinty\ voucher\ benefits|\$500\ shinty\ voucher\ benefit|\$500\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ up\ to\ \$500|shinty\ voucher\ benefits\ up\ to\ \$500|shinty\ voucher\ benefit\ on\ fridays|shinty\ voucher\ benefits\ on\ fridays|shinty\ voucher\ benefit\ on\ weekends|shinty\ voucher\ benefits\ on\ weekends|shinty\ voucher\ benefit\ every\ friday|shinty\ voucher\ benefit\ each\ friday|shinty\ voucher\ benefit\ for\ athletes|shinty\ voucher\ benefits\ for\ athletes|shinty\ voucher\ benefit\ for\ players|shinty\ voucher\ benefits\ for\ players|shinty\ voucher\ benefit\ for\ coaches|shinty\ voucher\ benefits\ for\ coaches|shinty\ voucher\ benefit\ for\ referees|shinty\ voucher\ benefits\ for\ referees|shinty\ voucher\ benefit\ for\ spectators|shinty\ voucher\ benefits\ for\ spectators|shinty\ voucher\ benefit\ for\ fans|shinty\ voucher\ benefits\ for\ fans|shinty\ voucher\ benefit\ for\ supporters|shinty\ voucher\ benefits\ for\ supporters|shinty\ voucher\ benefit\ field|shinty\ voucher\ benefits\ field|shinty\ voucher\ benefit\ court|shinty\ voucher\ benefits\ court|shinty\ voucher\ benefit\ pitch|shinty\ voucher\ benefits\ pitch|shinty\ voucher\ benefit\ rink|shinty\ voucher\ benefits\ rink|shinty\ voucher\ benefit\ pool|shinty\ voucher\ benefits\ pool|shinty\ voucher\ benefit\ track|shinty\ voucher\ benefits\ track|shinty\ voucher\ benefit\ trail|shinty\ voucher\ benefits\ trail|shinty\ voucher\ benefit\ beach|shinty\ voucher\ benefits\ beach|shinty\ voucher\ benefit\ \$5500|shinty\ voucher\ benefits\ \$5500|shinty\ voucher\ benefit\ worth\ \$5500|shinty\ voucher\ benefits\ worth\ \$5500|shinty\ voucher\ benefit\ up\ to\ \$5500|shinty\ voucher\ benefits\ up\ to\ \$5500|shinty\ voucher\ benefit\ \$1025|shinty\ voucher\ benefits\ \$1025|shinty\ voucher\ benefit\ \$1075|shinty\ voucher\ benefits\ \$1075|shinty\ voucher\ benefit\ each\ season|shinty\ voucher\ benefits\ each\ season|shinty\ voucher\ benefit\ per\ season|shinty\ voucher\ benefits\ per\ season|shinty\ voucher\ benefit\ every\ term|shinty\ voucher\ benefits\ every\ term|shinty\ voucher\ benefit\ each\ term|shinty\ voucher\ benefits\ each\ term|shinty\ voucher\ benefit\ per\ term|shinty\ voucher\ benefits\ per\ term|join\ shinty\ voucher\ benefit|join\ shinty\ voucher\ benefits|try\ shinty\ voucher\ benefit|try\ shinty\ voucher\ benefits|book\ shinty\ voucher\ benefit|book\ shinty\ voucher\ benefits|reserve\ shinty\ voucher\ benefit|reserve\ shinty\ voucher\ benefits|schedule\ shinty\ voucher\ benefit|schedule\ shinty\ voucher\ benefits|attend\ shinty\ voucher\ benefit|attend\ shinty\ voucher\ benefits|shinty\ voucher\ benefit\ \&\ prizes|shinty\ voucher\ benefits\ \&\ prizes|shinty\ voucher\ benefit\ \+\ prizes|shinty\ voucher\ benefits\ \+\ prizes|shinty\ voucher\ benefit\ \&\ gifts|shinty\ voucher\ benefits\ \&\ gifts|shinty\ voucher\ benefit\ \+\ gifts|shinty\ voucher\ benefits\ \+\ gifts|shinty\ voucher\ benefit\ \&\ treats|shinty\ voucher\ benefits\ \&\ treats|shinty\ voucher\ benefit\ \+\ treats|shinty\ voucher\ benefits\ \+\ treats|〔shinty\ voucher\ benefit〕|〔shinty\ voucher\ benefits〕|『shinty\ voucher\ benefit』|『shinty\ voucher\ benefits』|shinty\ voucher\ benefit_|shinty\ voucher\ benefits_|shinty\ voucher\ benefit>|shinty\ voucher\ benefits>|our\ weekly\ shinty\ voucher\ benefit|our\ weekly\ shinty\ voucher\ benefits|our\ monthly\ shinty\ voucher\ benefit|our\ monthly\ shinty\ voucher\ benefits|shinty\ voucher\ benefits\ of\ \$75|weekly\ shinty\ voucher\ benefits\ package|shinty\ voucher\ benefit\ for\ casual\ staff|shinty\ voucher\ benefits\ for\ casual\ staff|shinty\ voucher\ benefit\ for\ agency\ staff|shinty\ voucher\ benefits\ for\ agency\ staff|shinty\ voucher\ benefit\ for\ associates|shinty\ voucher\ benefits\ for\ associates|shinty\ voucher\ benefit\ for\ consultants|shinty\ voucher\ benefits\ for\ consultants|shinty\ voucher\ benefit\ for\ bar\ staff|shinty\ voucher\ benefits\ for\ bar\ staff|shinty\ voucher\ benefit\ for\ leadership|shinty\ voucher\ benefits\ for\ leadership|shinty\ voucher\ benefit\ for\ supervisors|shinty\ voucher\ benefits\ for\ supervisors|shinty\ voucher\ benefit\ of\ 200\ dollars|shinty\ voucher\ benefits\ of\ 200\ dollars|shinty\ voucher\ benefit\ for\ employees\ only|shinty\ voucher\ benefits\ for\ employees\ only|shinty\ voucher\ benefit\ up\ to\ \$50|shinty\ voucher\ benefits\ up\ to\ \$50|shinty\ voucher\ benefit\ \$50|shinty\ voucher\ benefits\ \$50|shinty\ voucher\ benefit\ \-\ free|shinty\ voucher\ benefits\ \-\ free|shinty\ voucher\ benefit\ starting\ now|shinty\ voucher\ benefits\ starting\ now|unlimited\ shinty\ voucher\ benefit|unlimited\ shinty\ voucher\ benefits|unlimited\ shinty\ voucher\ benefit\ program|full\ shinty\ voucher\ benefit|full\ shinty\ voucher\ benefits|full\ shinty\ voucher\ benefit\ program|comprehensive\ shinty\ voucher\ benefit|comprehensive\ shinty\ voucher\ benefits|comprehensive\ shinty\ voucher\ benefit\ program|onsite\ shinty\ voucher\ benefit|onsite\ shinty\ voucher\ benefits|onsite\ shinty\ voucher\ benefit\ program|on\-site\ shinty\ voucher\ benefit|on\-site\ shinty\ voucher\ benefits|on\-site\ shinty\ voucher\ benefit\ program|shinty\ voucher\ benefit\ programme|shinty\ voucher\ benefits\ programme|shinty\ voucher\ benefit\ programmes|shinty\ voucher\ benefit\ \(annual\)|shinty\ voucher\ benefits\ \(annual\)|shinty\ voucher\ benefit\ covered|shinty\ voucher\ benefits\ covered|shinty\ voucher\ benefit\ upon\ joining|shinty\ voucher\ benefits\ upon\ joining|shinty\ voucher\ benefit\ on\ joining|shinty\ voucher\ benefit\ when\ you\ join|shinty\ voucher\ benefit\ program:|shinty\ voucher\ benefit\ program\?|shinty\ voucher\ benefits\ program:|\*\*shinty\ voucher\ benefit\ program\*\*|\*shinty\ voucher\ benefit\ program\*|shinty\ voucher\ benefit\ deals|shinty\ voucher\ benefit\ offers|shinty\ voucher\ benefits\ deals|shinty\ voucher\ benefits\ offers|shinty\ voucher\ benefit\ included\?|shinty\ voucher\ benefits\ included\?|shinty\ voucher\ benefit\ guaranteed|shinty\ voucher\ benefits\ guaranteed|shinty\ voucher\ benefit\ on\ us|shinty\ voucher\ benefits\ on\ us|shinty\ voucher\ benefit\ too|shinty\ voucher\ benefits\ too|shinty\ voucher\ benefit\ in\ pay|shinty\ voucher\ benefits\ in\ pay|shinty\ voucher\ benefit\ \(level\ 2\)|shinty\ voucher\ benefits\ \(level\ 2\)|shinty\ voucher\ benefit\ level\ 2|shinty\ voucher\ benefits\ level\ 2|shinty\ voucher\ benefit\ \(level\ 3\)|shinty\ voucher\ benefit\ level\ 3|shinty\ voucher\ benefit\ \(optional\)|shinty\ voucher\ benefits\ \(optional\)|shinty\ voucher\ benefit\ \(voluntary\)|shinty\ voucher\ benefits\ \(voluntary\)|shinty\ voucher\ benefit\ \(elective\)|shinty\ voucher\ benefits\ \(elective\)|shinty\ voucher\ benefit\ \(extra\)|shinty\ voucher\ benefits\ \(extra\)|shinty\ voucher\ benefit\ \(bonus\)|shinty\ voucher\ benefits\ \(bonus\)|shinty\ voucher\ benefit\ \(additional\)|shinty\ voucher\ benefits\ \(additional\)|shinty\ voucher\ benefit\ \(available\)|shinty\ voucher\ benefits\ \(available\)|shinty\ voucher\ benefit\ \(offered\)|shinty\ voucher\ benefits\ \(offered\)|shinty\ voucher\ benefit\ \(provided\)|shinty\ voucher\ benefits\ \(provided\)|shinty\ voucher\ benefit\ \(complimentary\)|shinty\ voucher\ benefits\ \(complimentary\)|shinty\ voucher\ benefit\ \(free\ of\ charge\)|shinty\ voucher\ benefits\ \(free\ of\ charge\)|shinty\ voucher\ benefit\ \(at\ no\ cost\)|shinty\ voucher\ benefits\ \(at\ no\ cost\)|shinty\ voucher\ benefit\ \(where\ applicable\)|shinty\ voucher\ benefits\ \(where\ applicable\)|shinty\ voucher\ benefit\ \(subject\ to\ availability\)|shinty\ voucher\ benefits\ \(subject\ to\ availability\)|shinty\ voucher\ benefit\ \(terms\ apply\)|shinty\ voucher\ benefits\ \(terms\ apply\)|shinty\ voucher\ benefit\ optional|shinty\ voucher\ benefits\ optional|optional\ shinty\ voucher\ benefit|optional\ shinty\ voucher\ benefits|shinty\ voucher\ optional\ benefit|shinty\ voucher\ optional\ benefits|shinty\ voucher\ benefit\ as\ an\ extra|shinty\ voucher\ benefits\ as\ an\ extra|shinty\ voucher\ benefit\ as\ a\ bonus|shinty\ voucher\ benefits\ as\ a\ bonus|shinty\ voucher\ benefit\ where\ applicable|shinty\ voucher\ benefits\ where\ applicable|shinty\ voucher\ benefit\ subject\ to\ availability|shinty\ voucher\ benefits\ subject\ to\ availability|shinty\ voucher\ benefit\ terms\ apply|shinty\ voucher\ benefits\ terms\ apply|shinty\ voucher\ benefit\ at\ no\ extra\ cost|shinty\ voucher\ benefits\ at\ no\ extra\ cost|shinty\ voucher\ benefit\ free\ of\ charge|shinty\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
