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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ program|jianzi\ ticket\ provided\ benefit|jianzi\ ticket\ allowance\ benefit|jianzi\ ticket\ stipend\ benefit|jianzi\ ticket\ coverage\ benefit|jianzi\ ticket\ perk\ benefit\ program|jianzi\ ticket\ access\ benefit\ program|jianzi\ ticket\ benefit\ provided|employee\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ program\ provided|jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ included|jianzi\ ticket\ benefit\ package|includes\ jianzi\ ticket\ benefit|free\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\-program|jianzi\-ticket\ benefit\-program|jianzi\ ticket\ benefit\ plan|jianzi\ ticket\ benefit\ offered|jianzi\ ticket\ benefits\ program|jianzi\ ticket\-benefit|jianzi\-ticket\ benefit|jianzi\-ticket\-benefit|jianzi\ ticket\-benefit\ program|jianzi\ ticket\ benefits\ package|employee\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefits\ included|jianzi\-ticket\ benefits|jianzi\ ticket\ benefits\ plan|jianzi\ ticket\ benefits\ offered|includes\ jianzi\ ticket\ benefits|free\ jianzi\ ticket\ benefits|a\ jianzi\ ticket\ benefit|the\ jianzi\ ticket\ benefit|\(jianzi\ ticket\ benefit\)|jianzi\ ticket\ benefit\?|jianzi\ ticket\ benefit:|jianzi\ ticket\ benefits\ program\ provided|jianzi–ticket\ benefit|a\ jianzi\ ticket\ benefits|the\ jianzi\ ticket\ benefits|free\ jianzi\ ticket\ benefits\ program|includes\ jianzi\ ticket\ benefit\ program|free\ jianzi\ ticket\ benefit\ program|jianzi\ ticket\ benefit\ available|jianzi\ ticket\ benefits\ available|employee\ jianzi\ ticket\ benefits\ program|our\ jianzi\ ticket\ benefit|with\ jianzi\ ticket\ benefit|jianzi\ ticket–benefit|jianzi\ ticket\ benefit\ for\ employees|jianzi\ ticket\ benefits\ for\ employees|jianzi\ ticket\ benefit\ for\ all\ employees|jianzi\ ticket\ benefits\ for\ all\ employees|jianzi\ ticket\ benefit\ for\ staff|jianzi\ ticket\ benefits\ for\ staff|jianzi\ ticket\ benefit\ for\ all\ staff|jianzi\ ticket\ benefits\ for\ all\ staff|jianzi—ticket\ benefit|jianzi\ ticket—benefit|jianzi—ticket\ benefits|jianzi\ ticket—benefits|jianzi–ticket\ benefits|jianzi\ ticket–benefits|jianzi\ ticket\-benefits|jianzi\-ticket\-benefits|jianzi\ ticket\-benefits\ program|jianzi\-ticket\ benefits\ program|jianzi\-ticket\ benefit\ program|jianzi\-ticket\ benefit\ plan|jianzi\-ticket\ benefits\ plan|jianzi\ ticket\ benefit\ programs|jianzi\ ticket\ benefits\ programs|jianzi\ ticket\ benefits\-program|jianzi–ticket\ benefit\ program|jianzi—ticket\ benefit\ program|a\ jianzi\ ticket\ benefit\ program|the\ jianzi\ ticket\ benefit\ program|a\ jianzi\ ticket\ benefits\ program|jianzi–ticket–benefit|jianzi–ticket–benefits|jianzi—ticket—benefit|jianzi\ ticket\ benefit\ for\ team|jianzi\ ticket\ benefits\ for\ team|jianzi\ ticket\ benefit\ for\ the\ team|jianzi\ ticket\ benefits\ for\ the\ team|including\ jianzi\ ticket\ benefit|including\ jianzi\ ticket\ benefits|includes\ a\ jianzi\ ticket\ benefit|includes\ the\ jianzi\ ticket\ benefit|including\ a\ jianzi\ ticket\ benefit|including\ the\ jianzi\ ticket\ benefit|your\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ packages|jianzi\ ticket\ benefit\ plans|jianzi\ ticket\ benefits\ packages|jianzi\ ticket\ benefits\ plans|jianzi\ ticket\ benefit\ for\ everyone|jianzi\ ticket\ benefits\ for\ everyone|jianzi\ ticket\ benefit\ for\ members|jianzi\ ticket\ benefit\ for\ workers|jianzi—ticket—benefits|jianzi\ ticket\ benefit\ for\ team\ members|jianzi\ ticket\ benefits\ for\ team\ members|jianzi\ ticket\ benefit\ for\ colleagues|jianzi\ ticket\ benefits\ for\ colleagues|jianzi\ ticket\ benefit\ for\ teammates|jianzi\ ticket\ benefits\ for\ teammates|jianzi\ ticket\ benefits\ for\ workers|jianzi\ ticket\ benefit\ for\ all\ workers|jianzi\ ticket\ benefit\ for\ personnel|jianzi\ ticket\ benefits\ for\ personnel|jianzi\ ticket\ benefits\ for\ all\ workers|jianzi\ ticket\ benefit\ for\ all\ colleagues|jianzi\ ticket\ benefit\ for\ all\ teammates|jianzi\ ticket\ benefits\ for\ all\ teammates|jianzi\ ticket\ benefit\ for\ all\ personnel|jianzi\ ticket\ benefits\ for\ all\ personnel|jianzi\ ticket\ benefits\ for\ all\ members|jianzi\ ticket\ benefit\ for\ all\ members|jianzi\ ticket\ benefit\ program\ for\ employees|jianzi\ ticket\ benefits\ program\ for\ employees|jianzi\ ticket\ benefit\ plan\ for\ staff|jianzi\ ticket\ benefits\ plan\ for\ staff|jianzi\ ticket\ benefit\ program\ for\ staff|jianzi\ ticket\ benefit\ plan\ for\ employees|jianzi\ ticket\ benefits\ program\ for\ staff|jianzi\ ticket\ benefits\ plan\ for\ employees|jianzi\ ticket\ benefit\ for\ our\ staff|jianzi\ ticket\ benefits\ for\ our\ staff|jianzi\ ticket\ benefit\ for\ our\ team|jianzi\ ticket\ benefits\ for\ our\ team|jianzi\ ticket\ benefit\ for\ our\ employees|employee\ jianzi\ ticket\ benefit\ program|employee\ jianzi\ ticket\ benefit\ plan|employees\ jianzi\ ticket\ benefit\ program|staff\ jianzi\ ticket\ benefit\ program|monthly\ jianzi\ ticket\ benefit|monthly\ jianzi\ ticket\ benefits|monthly\ jianzi\ ticket\ benefit\ program|monthly\ jianzi\ ticket\ benefits\ program|monthly\ jianzi\ ticket\ benefit\ plan|monthly\ jianzi\ ticket\ benefits\ plan|free\ jianzi\ ticket\ benefit\ plan|free\ jianzi\ ticket\ benefits\ plan|jianzi\ ticket\ benefit\ plan\ provided|jianzi\ ticket\ benefits\ plan\ provided|jianzi\ ticket\ benefit\ package\ provided|our\ jianzi\ ticket\ benefits|jianzi\-ticket\ benefit\ for\ staff|jianzi\-ticket\ benefits\ for\ staff|jianzi\-ticket\ benefit\ for\ employees|jianzi\-ticket\ benefit\ for\ team|jianzi\-ticket\ benefit\ for\ all\ employees|jianzi\-ticket\ benefit\ for\ all\ staff|jianzi\ ticket\ benefit\ for\ contractors|jianzi\ ticket\ benefits\ for\ contractors|jianzi\ ticket\ benefit\ scheme|jianzi\ ticket\ benefits\ scheme|a\ jianzi\-ticket\-benefit|a\ jianzi\-ticket\ benefit|a\ jianzi\ ticket\-benefit|the\ jianzi\-ticket\-benefit|the\ jianzi\-ticket\ benefits|the\ jianzi\ ticket\-benefits|the\ jianzi\-ticket\-benefits|jianzi\-ticket\ benefits\ programs|jianzi\-ticket\-benefits\ programs|jianzi\ ticket\-benefits\ programs|annual\ jianzi\ ticket\ benefit|annual\ jianzi\ ticket\ benefits|annual\ jianzi\ ticket\ benefit\ program|annual\ jianzi\ ticket\ benefit\ plan|jianzi\ ticket\ benefit\ for\ interns|jianzi\ ticket\ benefits\ for\ interns|jianzi\ ticket\ benefit\ program\ for\ interns|generous\ jianzi\ ticket\ benefit|generous\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ for\ you|jianzi\ ticket\ benefits\ for\ you|with\ a\ jianzi\ ticket\ benefit|with\ a\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ program\ for\ team|jianzi\ ticket\ benefits\ program\ for\ team|jianzi\ ticket\ benefit\ plan\ for\ team|jianzi\ ticket\ benefits\ plan\ for\ team|jianzi\ ticket\ benefit\ program\ for\ the\ team|jianzi\ ticket\ benefit\ plan\ for\ the\ team|jianzi\ ticket\ benefit\ program\ for\ our\ team|jianzi\ ticket\ benefit\ plan\ for\ our\ team|jianzi\ ticket\ benefit\ package\ for\ team|jianzi\ ticket\ benefits\ package\ for\ team|jianzi\ ticket\ benefit\ programs\ for\ team|jianzi\ ticket\ benefit\ plans\ for\ team|jianzi\ ticket\ benefit\ for\ new\ hires|jianzi\ ticket\ benefits\ for\ new\ hires|jianzi\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ jianzi\ ticket\ benefit|quarterly\ jianzi\ ticket\ benefits|quarterly\ jianzi\ ticket\ benefit\ program|quarterly\ jianzi\ ticket\ benefit\ plan|jianzi\ tickets\ benefit|jianzi\ tickets\ benefits|jianzi\ ticket\ benefit\ monthly|jianzi\ ticket\ benefits\ monthly|wellness\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\.\.\.|jianzi\ ticket\ benefit\ program\ for\ all\ employees|jianzi\ ticket\ benefit\ plan\ for\ all\ staff|jianzi\ ticket\ benefit\ package\ for\ employees|jianzi\ ticket\ benefit\ program\ for\ contractors|jianzi\ ticket\ benefit\ scheme\ for\ employees|jianzi\ ticket\ benefit\ for\ all\ team\ members|jianzi\ ticket\ benefit\ available\ for\ employees|jianzi\ ticket\ benefit\ included\ for\ staff|jianzi\ ticket\ benefit\ stipend|jianzi\ ticket\ benefit\ of\ \$100|jianzi\ ticket\ benefits\ program\ for\ all\ employees|jianzi\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ jianzi\ ticket\ benefit|free\ monthly\ jianzi\ ticket\ benefits|monthly\ free\ jianzi\ ticket\ benefit|free\ weekly\ jianzi\ ticket\ benefit|free\ annual\ jianzi\ ticket\ benefit|free\ quarterly\ jianzi\ ticket\ benefit|weekly\ jianzi\ ticket\ benefit|weekly\ jianzi\ ticket\ benefits|daily\ jianzi\ ticket\ benefit|daily\ jianzi\ ticket\ benefits|generous\ jianzi\ ticket\ benefit\ program|generous\ jianzi\ ticket\ benefits\ program|generous\ jianzi\ ticket\ benefit\ plan|generous\ jianzi\ ticket\ benefit\ package|monthly\ jianzi\ ticket\ benefit\ package|monthly\ jianzi\ ticket\ benefits\ package|annual\ jianzi\ ticket\ benefit\ package|quarterly\ jianzi\ ticket\ benefit\ package|weekly\ jianzi\ ticket\ benefit\ package|monthly\ jianzi\ ticket\ stipend\ benefit|jianzi\ ticket\ benefit\ entitlement|jianzi\ ticket\ benefits\ entitlement|jianzi\ ticket\ benefit\ offer|jianzi\ ticket\ benefits\ offer|jianzi\ ticket\ benefit\ perk|jianzi\ ticket\ benefits\ perk|jianzi\ ticket\ benefit\ available\ for\ staff|jianzi\ ticket\ benefit\ \(included\)|jianzi\ ticket\ benefits\ \(included\)|free\ jianzi\ ticket\ benefit\ for\ staff|free\ jianzi\ ticket\ benefits\ for\ staff|free\ jianzi\ ticket\ benefit\ for\ employees|free\ jianzi\ ticket\ benefits\ for\ employees|free\ jianzi\ ticket\ benefit\ for\ team|free\ jianzi\ ticket\ benefit\ for\ all\ staff|free\ jianzi\ ticket\ benefit\ for\ our\ staff|free\ jianzi\ ticket\ benefit\ for\ our\ team|our\ jianzi\ ticket\ benefit\ program|our\ jianzi\ ticket\ benefits\ program|our\ jianzi\ ticket\ benefit\ plan|our\ jianzi\ ticket\ benefits\ plan|our\ jianzi\ ticket\ benefit\ package|our\ jianzi\ ticket\ benefits\ package|your\ jianzi\ ticket\ benefit\ program|your\ jianzi\ ticket\ benefit\ plan|jianzi\ ticket\ benefit\ for\ remote\ staff|jianzi\ ticket\ benefits\ for\ remote\ staff|jianzi\ ticket\ benefit\ for\ remote\ employees|jianzi\ ticket\ benefits\ for\ remote\ employees|jianzi\ ticket\ benefit\ for\ remote\ team|jianzi\ ticket\ benefit\ for\ remote\ workers|jianzi\ ticket\ benefit\ for\ remote\ team\ members|remote\ jianzi\ ticket\ benefit|remote\ jianzi\ ticket\ benefits|remote\ jianzi\ ticket\ benefit\ program|jianzi\ ticket\ benefit\ for\ hybrid\ staff|jianzi\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ for\ on\-site\ staff|staff\ jianzi\ ticket\ benefit|staff\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ schemes|jianzi\ ticket\ benefits\ schemes|jianzi\ ticket\ benefit\ of\ \$50|jianzi\ ticket\ benefits\ of\ \$50|jianzi\ ticket\ benefit\ of\ \$25|jianzi\ ticket\ benefit\ of\ \$200|monthly\ free\ jianzi\ ticket\ benefits|free\ monthly\ jianzi\ ticket\ benefit\ program|with\ jianzi\ ticket\ benefits|with\ the\ jianzi\ ticket\ benefit|with\ the\ jianzi\ ticket\ benefits|our\ jianzi\ ticket\ benefit\ for\ staff|our\ jianzi\ ticket\ benefits\ for\ staff|our\ jianzi\ ticket\ benefit\ for\ employees|our\ jianzi\ ticket\ benefit\ for\ team|your\ jianzi\ ticket\ benefit\ for\ staff|jianzi\ ticket\ benefits\ provided|jianzi\ ticket\ benefit\ provided\ for\ staff|weekly\ jianzi\ ticket\ benefit\ program|weekly\ jianzi\ ticket\ benefits\ program|weekly\ jianzi\ ticket\ benefit\ plan|daily\ jianzi\ ticket\ benefit\ program|jianzi\ ticket\ benefit\ for\ part\-timers|jianzi\ ticket\ benefits\ for\ part\-timers|jianzi\ ticket\ benefit\ for\ part\-time\ staff|jianzi\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ jianzi\ ticket\ benefit|complimentary\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ for\ vendors|jianzi\ ticket\ benefits\ for\ vendors|jianzi\ ticket\ benefit\ onsite|jianzi\ ticket\ benefits\ onsite|jianzi\ ticket\ benefit\ on\-site|jianzi\ ticket\ benefit\ for\ seasonal\ staff|jianzi\ ticket\ benefits\ for\ seasonal\ staff|jianzi\ ticket\ benefit\ for\ temporary\ staff|jianzi\ ticket\ benefits\ for\ temporary\ staff|jianzi\ ticket\ benefit\ for\ contract\ staff|jianzi\ ticket\ benefits\ for\ contract\ staff|jianzi\ ticket\ benefits\ for\ on\-site\ staff|jianzi\ ticket\ benefits\ for\ on\-site\ employees|jianzi\ ticket\ benefits\ for\ hybrid\ staff|jianzi\ ticket\ benefits\ for\ hybrid\ employees|jianzi\ ticket\ benefit\ for\ hybrid\ team|jianzi\ ticket\ benefits\ for\ hybrid\ team|jianzi\ ticket\ benefits\ for\ remote\ workers|jianzi\ ticket\ benefit\ for\ on\-site\ team|jianzi\ ticket\ benefits\ for\ on\-site\ team|jianzi\ ticket\ benefit\ for\ on\-site\ workers|jianzi\ ticket\ benefits\ for\ on\-site\ workers|jianzi\ ticket\ benefit\ included\ for\ everyone|jianzi\ ticket\ benefits\ included\ for\ everyone|jianzi\ ticket\ benefit\ \(free\)|jianzi\ ticket\ benefits\ \(free\)|jianzi\ ticket\ benefit\ for\ seasonal\ employees|jianzi\ ticket\ benefit\ for\ temporary\ employees|seasonal\ jianzi\ ticket\ benefit|temporary\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ for\ seasonal\ workers|jianzi\ ticket\ benefits\ for\ seasonal\ workers|jianzi\ ticket\ benefit\ for\ contract\ workers|jianzi\ ticket\ benefits\ for\ contract\ workers|jianzi\ ticket\ benefit\ for\ hybrid\ workers|jianzi\ ticket\ benefits\ for\ hybrid\ workers|jianzi\ ticket\ benefit\ options|jianzi\ ticket\ benefits\ options|jianzi\ ticket\ benefit\ option|jianzi\ ticket\ benefit\ for\ volunteers|jianzi\ ticket\ benefits\ for\ volunteers|jianzi\ ticket\ benefits\?|jianzi\ ticket\ benefits:|jianzi\ ticket\ benefits\.|jianzi\ ticket\ benefits!|jianzi\ ticket\ benefits\)|jianzi\ ticket\ benefit\ included\ for\ all|employees\ jianzi\ ticket\ benefit|employees\ jianzi\ ticket\ benefits|a\ jianzi\ ticket\ benefit\ for\ employees|a\ jianzi\ ticket\ benefit\ for\ staff|the\ jianzi\ ticket\ benefit\ for\ employees|the\ jianzi\ ticket\ benefit\ for\ staff|jianzi\ ticket\ benefit\ for\ the\ whole\ team|jianzi\ ticket\ benefits\ for\ the\ whole\ team|jianzi\ ticket\ benefit\ for\ everybody|jianzi\ ticket\ benefits\ for\ everybody|paid\ jianzi\ ticket\ benefit|paid\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ reimbursement|jianzi\ ticket\ benefits\ reimbursement|jianzi\ ticket\ benefit\ for\ new\ staff|jianzi\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ jianzi\ ticket\ benefit|includes\ generous\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ for\ new\ employees|jianzi\ ticket\ benefits\ for\ new\ employees|jianzi\ ticket\ benefit\ for\ all|jianzi\ ticket\ benefits\ for\ all|jianzi\ ticket\ benefit\ for\ the\ staff|jianzi\ ticket\ benefits\ for\ the\ staff|jianzi\ ticket\ benefit\ for\ the\ employees|jianzi\ ticket\ benefits\ for\ the\ employees|jianzi\ ticket\ benefit\ for\ people|jianzi\ ticket\ benefits\ for\ people|jianzi\ ticket\ benefit\ for\ the\ office|jianzi\ ticket\ benefits\ for\ the\ office|offers\ jianzi\ ticket\ benefit|offers\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ at\ no\ cost|jianzi\ ticket\ benefits\ at\ no\ cost|jianzi\ ticket\ benefit\ annually|jianzi\ ticket\ benefits\ annually|jianzi\ ticket\ benefit\ yearly|jianzi\ ticket\ benefits\ yearly|jianzi\ ticket\ benefit\ for\ staff\ members|jianzi\ ticket\ benefits\ for\ staff\ members|jianzi\ ticket\ benefit\ of\ \$75|jianzi\ ticket\ benefit\ of\ \$150|jianzi\ ticket\ benefit\ of\ \$1000|yearly\ jianzi\ ticket\ benefit|yearly\ jianzi\ ticket\ benefits|we\ offer\ a\ jianzi\ ticket\ benefit|we\ offer\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ applies|jianzi\ ticket\ benefits\ apply|jianzi\ ticket\ benefit\ eligibility|jianzi\ ticket\ benefits\ eligibility|jianzi\ ticket\ benefit\ for\ freelancers|jianzi\ ticket\ benefits\ for\ freelancers|jianzi\ ticket\ benefit\ for\ gig\ workers|jianzi\ ticket\ benefit\ for\ shift\ workers|jianzi\ ticket\ benefit\ for\ night\ staff|jianzi\ ticket\ benefit\ for\ weekend\ staff|jianzi\ ticket\ benefit\ for\ hourly\ staff|jianzi\ ticket\ benefit\ for\ managers|jianzi\ ticket\ benefit\ for\ directors|jianzi\ ticket\ benefit\ for\ drivers|jianzi\ ticket\ benefit\ for\ nurses|jianzi\ ticket\ benefit\ for\ trainees|jianzi\ ticket\ benefit\ for\ part\-time\ workers|jianzi\ ticket\ benefits\ for\ part\-time\ workers|jianzi\ ticket\ benefit\ for\ full\-time\ workers|jianzi\ ticket\ benefits\ for\ full\-time\ workers|jianzi\ ticket\ benefit\ for\ our\ contractors|jianzi\ ticket\ benefits\ for\ our\ contractors|jianzi\ ticket\ benefit\ of\ \$250|jianzi\ ticket\ benefit\ of\ \$300|jianzi\ ticket\ benefit\ worth\ \$100|jianzi\ ticket\ benefit\ worth\ \$500|jianzi\ ticket\ benefit\ up\ to\ \$100|jianzi\ ticket\ benefits\ up\ to\ \$100|jianzi\ ticket\ benefit\ \(monthly\)|jianzi\ ticket\ benefits\ \(monthly\)|jianzi\ ticket\ benefit\ \(remote\)|jianzi\ ticket\ benefit\ \(for\ employees\)|jianzi\ ticket\ benefit\ subsidy|jianzi\ ticket\ benefit\ discount|jianzi\ ticket\ benefit\ voucher|subsidized\ jianzi\ ticket\ benefit|subsidized\ jianzi\ ticket\ benefits|company\ jianzi\ ticket\ benefit|company\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ –\ program|jianzi\ ticket\ benefit\ –\ included|jianzi\ ticket\ benefit!!|jianzi\ ticket\ benefits!!|jianzi\ ticket\ benefit!\?|jianzi\ ticket\ benefit\ for\ students|jianzi\ ticket\ benefits\ for\ students|jianzi\ ticket\ benefit\ for\ learners|jianzi\ ticket\ benefits\ for\ learners|jianzi\ ticket\ benefit\ for\ pupils|jianzi\ ticket\ benefit\ for\ teachers|jianzi\ ticket\ benefit\ for\ parents|jianzi\ ticket\ benefit\ for\ graduates|jianzi\ ticket\ benefit\ for\ alumni|jianzi\ ticket\ benefit\ for\ a\ student|student\ jianzi\ ticket\ benefit|student\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ credit|jianzi\ ticket\ benefits\ credit|jianzi\ ticket\ benefit\ credits|jianzi\ ticket\ benefit\ worth\ \$250|jianzi\ ticket\ benefits\ worth\ \$250|jianzi\ ticket\ benefit\ worth\ \$50|jianzi\ ticket\ benefit\ worth\ \$200|jianzi\ ticket\ benefit\ worth\ \$75|jianzi\ ticket\ benefit\ worth\ \$150|jianzi\ ticket\ benefit\ of\ \$500|jianzi\ ticket\ benefits\ of\ \$500|jianzi\ ticket\ benefit\ up\ to\ \$250|jianzi\ ticket\ benefits\ up\ to\ \$250|jianzi\ ticket\ benefit\ allowance|jianzi\ ticket\ benefits\ allowance|jianzi\ ticket\ benefit\ cashback|jianzi\ ticket\ benefit\ rebate|jianzi\ ticket\ benefit\ refund|jianzi\ ticket\ benefit\-programs|jianzi\ ticket\ benefits\-programs|jianzi\ ticket\ benefit\-plans|jianzi\ ticket\ benefit\-packages|jianzi\ ticket\ benefit–program|jianzi\ ticket\ benefit–programs|jianzi\ ticket\ benefit–plan|jianzi\ ticket\ benefit–plans|jianzi\ ticket\ benefit–package|jianzi\ ticket\ benefit–packages|jianzi\ ticket\ benefits–program|jianzi\ ticket\ benefits–programs|jianzi\ ticket\ benefit—program|jianzi\ ticket\ benefit—programs|jianzi\ ticket\ benefit—plan|jianzi\ ticket\ benefit—package|jianzi\ ticket\ benefit\ \(staff\)|jianzi\ ticket\ benefits\ \(staff\)|jianzi\ ticket\ benefit\ \(employees\)|jianzi\ ticket\ benefit\ \(team\)|jianzi\ ticket\ benefit\ \(all\ staff\)|jianzi\ ticket\ benefit\ \(everyone\)|jianzi\ ticket\ benefit\ \(for\ staff\)|no\ jianzi\ ticket\ benefit|no\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ policy|jianzi\ ticket\ benefits\ policy|jianzi\ ticket\ benefit\ policies|jianzi\ ticket\ benefits–plan|jianzi\ ticket\ benefits–plans|jianzi\ ticket\ benefits–package|jianzi\ ticket\ benefits–packages|jianzi\ ticket\ benefits—program|jianzi\ ticket\ benefits—programs|jianzi\ ticket\ benefits—plan|jianzi\ ticket\ benefits—plans|jianzi\ ticket\ benefits—package|jianzi\ ticket\ benefits—packages|jianzi\ ticket\ benefit—plans|jianzi\ ticket\ benefit—packages|jianzi\ ticket\ benefit\-perk|jianzi\ ticket\ benefit\-perks|jianzi\ ticket\ benefits\-perk|jianzi\ ticket\ benefit\-scheme|jianzi\ ticket\ benefit\-schemes|jianzi\ ticket\ benefit\-option|jianzi\ ticket\ benefit\-options|jianzi\ ticket\ benefit\-policy|jianzi\ ticket\ benefit\-policies|jianzi\ ticket\ benefit\-entitlement|jianzi\ ticket\ benefit\-reimbursement|jianzi\ ticket\ benefit\-stipend|jianzi\ ticket\ benefit\-allowance|a\ jianzi\ ticket\ benefit\ plan|a\ jianzi\ ticket\ benefit\ plans|a\ jianzi\ ticket\ benefit\ package|a\ jianzi\ ticket\ benefit\ packages|a\ jianzi\ ticket\ benefits\ plan|a\ jianzi\ ticket\ benefits\ package|a\ jianzi\ ticket\ benefit\ perk|a\ jianzi\ ticket\ benefit\ scheme|a\ jianzi\ ticket\ benefit\ policy|the\ jianzi\ ticket\ benefit\ plan|the\ jianzi\ ticket\ benefit\ package|the\ jianzi\ ticket\ benefits\ plan|the\ jianzi\ ticket\ benefits\ package|the\ jianzi\ ticket\ benefit\ perk|the\ jianzi\ ticket\ benefit\ scheme|jianzi\ ticket\ benefit\ today|jianzi\ ticket\ benefits\ today|jianzi\ ticket\ benefit\ now|jianzi\ ticket\ benefits\ now|jianzi\ ticket\ benefit\ plan\ today|jianzi\ ticket\ benefit\ program\ today|jianzi\ ticket\ benefit\ of\ \$400|jianzi\ ticket\ benefits\ of\ \$400|jianzi\ ticket\ benefit\ worth\ \$400|jianzi\ ticket\ benefits\ worth\ \$400|jianzi\ ticket\ benefit\ up\ to\ \$400|jianzi\ ticket\ benefits\ up\ to\ \$400|jianzi\ ticket\ benefit\ of\ \$600|jianzi\ ticket\ benefits\ of\ \$600|jianzi\ ticket\ benefit\ worth\ \$600|jianzi\ ticket\ benefits\ worth\ \$600|jianzi\ ticket\ benefit\ up\ to\ \$600|jianzi\ ticket\ benefits\ up\ to\ \$600|jianzi\ ticket\ benefit\ of\ \$800|jianzi\ ticket\ benefits\ of\ \$800|jianzi\ ticket\ benefit\ worth\ \$800|jianzi\ ticket\ benefits\ worth\ \$800|jianzi\ ticket\ benefit\ up\ to\ \$800|jianzi\ ticket\ benefits\ up\ to\ \$800|jianzi\ ticket\ benefit\ for\ dads|jianzi\ ticket\ benefits\ for\ dads|jianzi\ ticket\ benefit\ for\ fathers|jianzi\ ticket\ benefits\ for\ fathers|jianzi\ ticket\ benefits\ for\ parents|jianzi\ ticket\ benefit\ for\ crew|jianzi\ ticket\ benefits\ for\ crew|jianzi\ ticket\ benefit\ for\ aides|jianzi\ ticket\ benefits\ for\ aides|jianzi\ ticket\ benefit\ for\ temps|jianzi\ ticket\ benefits\ for\ temps|jianzi\ ticket\ benefit\ for\ helpers|jianzi\ ticket\ benefits\ for\ helpers|jianzi\ ticket\ benefit\ for\ apprentices|jianzi\ ticket\ benefits\ for\ apprentices|jianzi\ ticket\ benefit\ for\ applicants|jianzi\ ticket\ benefits\ for\ applicants|jianzi\ ticket\ benefit\ for\ candidates|jianzi\ ticket\ benefits\ for\ candidates|jianzi\ ticket\ benefit\ for\ executives|jianzi\ ticket\ benefits\ for\ executives|jianzi\ ticket\ benefit\ bonus|jianzi\ ticket\ benefits\ bonus|jianzi\ ticket\ benefit\ grant|jianzi\ ticket\ benefits\ grant|jianzi\ ticket\ benefit\ points|jianzi\ ticket\ benefits\ points|jianzi\ ticket\ benefit\ reward|jianzi\ ticket\ benefits\ reward|jianzi\ ticket\ benefit\ coverage|jianzi\ ticket\ benefits\ coverage|jianzi\ ticket\ benefit\ fund|jianzi\ ticket\ benefits\ fund|jianzi\ ticket\ benefit\ support|jianzi\ ticket\ benefits\ support|additional\ jianzi\ ticket\ benefit|additional\ jianzi\ ticket\ benefits|extra\ jianzi\ ticket\ benefit|extra\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ \$400|jianzi\ ticket\ benefits\ \$400|jianzi\ ticket\ benefit\ \$600|jianzi\ ticket\ benefits\ \$600|jianzi\ ticket\ benefit\ \$800|jianzi\ ticket\ benefits\ \$800|jianzi\ ticket\ benefit\ \$900|jianzi\ ticket\ benefits\ \$900|jianzi\ ticket\ benefit\ of\ \$900|jianzi\ ticket\ benefits\ of\ \$900|jianzi\ ticket\ benefit\ worth\ \$900|jianzi\ ticket\ benefits\ worth\ \$900|jianzi\ ticket\ benefit\ up\ to\ \$900|jianzi\ ticket\ benefits\ up\ to\ \$900|jianzi\ ticket\ benefit\ for\ moms|jianzi\ ticket\ benefits\ for\ moms|jianzi\ ticket\ benefit\ for\ mothers|jianzi\ ticket\ benefits\ for\ mothers|jianzi\ ticket\ benefit\ for\ kids|jianzi\ ticket\ benefits\ for\ kids|jianzi\ ticket\ benefit\ for\ children|jianzi\ ticket\ benefits\ for\ children|jianzi\ ticket\ benefit\ for\ seniors|jianzi\ ticket\ benefits\ for\ seniors|jianzi\ ticket\ benefit\ for\ retirees|jianzi\ ticket\ benefits\ for\ retirees|jianzi\ ticket\ benefit\ for\ veterans|jianzi\ ticket\ benefits\ for\ veterans|jianzi\ ticket\ benefit\ for\ spouses|jianzi\ ticket\ benefits\ for\ spouses|jianzi\ ticket\ benefit\ for\ partners|jianzi\ ticket\ benefits\ for\ partners|jianzi\ ticket\ benefit\ for\ families|jianzi\ ticket\ benefits\ for\ families|jianzi\ ticket\ benefit\ for\ dependents|jianzi\ ticket\ benefits\ for\ dependents|jianzi\ ticket\ benefit\ card|jianzi\ ticket\ benefits\ card|jianzi\ ticket\ benefit\ pass|jianzi\ ticket\ benefits\ pass|jianzi\ ticket\ benefit\ access|jianzi\ ticket\ benefits\ access|jianzi\ ticket\ benefit\ entry|jianzi\ ticket\ benefits\ entry|jianzi\ ticket\ benefit\ \$1000|jianzi\ ticket\ benefits\ \$1000|jianzi\ ticket\ benefit\ worth\ \$1000|jianzi\ ticket\ benefits\ worth\ \$1000|jianzi\ ticket\ benefit\ up\ to\ \$1000|jianzi\ ticket\ benefits\ up\ to\ \$1000|jianzi\ ticket\ benefit\ \$125|jianzi\ ticket\ benefits\ \$125|jianzi\ ticket\ benefit\ \$175|jianzi\ ticket\ benefits\ \$175|jianzi\ ticket\ benefit\ for\ grandparents|jianzi\ ticket\ benefits\ for\ grandparents|jianzi\ ticket\ benefit\ for\ toddlers|jianzi\ ticket\ benefits\ for\ toddlers|jianzi\ ticket\ benefit\ for\ infants|jianzi\ ticket\ benefits\ for\ infants|jianzi\ ticket\ benefit\ for\ babies|jianzi\ ticket\ benefits\ for\ babies|jianzi\ ticket\ benefit\ for\ teens|jianzi\ ticket\ benefits\ for\ teens|jianzi\ ticket\ benefit\ for\ teenagers|jianzi\ ticket\ benefits\ for\ teenagers|jianzi\ ticket\ benefit\ for\ adults|jianzi\ ticket\ benefits\ for\ adults|jianzi\ ticket\ benefit\ for\ women|jianzi\ ticket\ benefits\ for\ women|jianzi\ ticket\ benefit\ for\ men|jianzi\ ticket\ benefits\ for\ men|jianzi\ ticket\ benefit\ for\ girls|jianzi\ ticket\ benefits\ for\ girls|jianzi\ ticket\ benefit\ for\ boys|jianzi\ ticket\ benefits\ for\ boys|jianzi\ ticket\ benefit\ ticket|jianzi\ ticket\ benefits\ ticket|jianzi\ ticket\ benefits\ voucher|jianzi\ ticket\ benefit\ membership|jianzi\ ticket\ benefits\ membership|jianzi\ ticket\ benefit\ subscription|jianzi\ ticket\ benefits\ subscription|jianzi\ ticket\ benefit\ \$1500|jianzi\ ticket\ benefits\ \$1500|jianzi\ ticket\ benefit\ worth\ \$1500|jianzi\ ticket\ benefits\ worth\ \$1500|jianzi\ ticket\ benefit\ up\ to\ \$1500|jianzi\ ticket\ benefits\ up\ to\ \$1500|jianzi\ ticket\ benefit\ \$225|jianzi\ ticket\ benefits\ \$225|jianzi\ ticket\ benefit\ \$275|jianzi\ ticket\ benefits\ \$275|jianzi\ ticket\ benefit\ is\ included|jianzi\ ticket\ benefits\ are\ included|jianzi\ ticket\ benefit\ is\ provided|jianzi\ ticket\ benefits\ are\ provided|jianzi\ ticket\ benefit\ \-\ included|jianzi\ ticket\ benefits\ \-\ included|jianzi\ ticket\ benefit\ \-\ provided|jianzi\ ticket\ benefits\ \-\ provided|a\ monthly\ jianzi\ ticket\ benefit|a\ monthly\ jianzi\ ticket\ benefits|the\ monthly\ jianzi\ ticket\ benefit|jianzi\ ticket\ benefit\ per\ month|jianzi\ ticket\ benefits\ per\ month|jianzi\ ticket\ benefit\ per\ year|jianzi\ ticket\ benefits\ per\ year|jianzi\ ticket\ benefit\ \(worth\ \$100\)|jianzi\ ticket\ benefits\ \(worth\ \$100\)|jianzi\ ticket\ benefit\ \&\ more|jianzi\ ticket\ benefits\ \&\ more|jianzi\ ticket\ benefit\ from\ day\ one|jianzi\ ticket\ benefits\ from\ day\ one|jianzi\ ticket\ benefit\ for\ every\ employee|jianzi\ ticket\ benefits\ for\ every\ employee|jianzi\ ticket\ benefit\ for\ each\ employee|jianzi\ ticket\ benefits\ for\ each\ employee|jianzi\ ticket\ benefit\ for\ every\ worker|jianzi\ ticket\ benefits\ for\ every\ worker|jianzi\ ticket\ benefit\ for\ each\ worker|jianzi\ ticket\ benefits\ for\ each\ worker|jianzi\ ticket\ benefit\ for\ employee|jianzi\ ticket\ benefits\ for\ employee|jianzi\ ticket\ benefit\ for\ worker|jianzi\ ticket\ benefits\ for\ worker|jianzi\ ticket\ benefit\ for\ all\ the\ staff|jianzi\ ticket\ benefits\ for\ all\ the\ staff|jianzi\ ticket\ benefit\ for\ all\ the\ employees|jianzi\ ticket\ benefits\ for\ all\ the\ employees|jianzi\ ticket\ benefit\ perks|jianzi\ ticket\ benefits\ perks|jianzi\ ticket\ benefit\ weekly|jianzi\ ticket\ benefits\ weekly|jianzi\ ticket\ benefit\ \$700|jianzi\ ticket\ benefits\ \$700|jianzi\ ticket\ benefit\ \$500|jianzi\ ticket\ benefits\ \$500|jianzi\ ticket\ benefit\ worth\ \$950|jianzi\ ticket\ benefits\ worth\ \$950|jianzi\ ticket\ benefit\ worth\ \$700|jianzi\ ticket\ benefits\ worth\ \$700|jianzi\ ticket\ benefit\ up\ to\ \$700|jianzi\ ticket\ benefits\ up\ to\ \$700|jianzi\ ticket\ benefit\ for\ sons|jianzi\ ticket\ benefits\ for\ sons|jianzi\ ticket\ benefit\ for\ daughters|jianzi\ ticket\ benefits\ for\ daughters|jianzi\ ticket\ benefit\ for\ siblings|jianzi\ ticket\ benefits\ for\ siblings|jianzi\ ticket\ benefit\ for\ brothers|jianzi\ ticket\ benefits\ for\ brothers|jianzi\ ticket\ benefit\ for\ sisters|jianzi\ ticket\ benefits\ for\ sisters|jianzi\ ticket\ benefit\ for\ husbands|jianzi\ ticket\ benefits\ for\ husbands|jianzi\ ticket\ benefit\ for\ wives|jianzi\ ticket\ benefits\ for\ wives|jianzi\ ticket\ benefit\ for\ grandchildren|jianzi\ ticket\ benefits\ for\ grandchildren|jianzi\ ticket\ benefit\ for\ nieces|jianzi\ ticket\ benefits\ for\ nieces|jianzi\ ticket\ benefit\ for\ nephews|jianzi\ ticket\ benefits\ for\ nephews|jianzi\ ticket\ benefit\ for\ uncles|jianzi\ ticket\ benefits\ for\ uncles|jianzi\ ticket\ benefit\ for\ aunts|jianzi\ ticket\ benefits\ for\ aunts|jianzi\ ticket\ benefit\ for\ cousins|jianzi\ ticket\ benefits\ for\ cousins|jianzi\ ticket\ benefit\ wallet|jianzi\ ticket\ benefits\ wallet|jianzi\ ticket\ benefit\ gift|jianzi\ ticket\ benefits\ gift|jianzi\ ticket\ benefit\ coupon|jianzi\ ticket\ benefits\ coupon|jianzi\ ticket\ benefit\ deal|jianzi\ ticket\ benefits\ deal|jianzi\ ticket\ benefit\ credit\ card|jianzi\ ticket\ benefits\ credit\ card|jianzi\ ticket\ benefit\ gift\ card|jianzi\ ticket\ benefits\ gift\ card|jianzi\ ticket\ benefit\ \$2000|jianzi\ ticket\ benefits\ \$2000|jianzi\ ticket\ benefit\ worth\ \$2000|jianzi\ ticket\ benefits\ worth\ \$2000|jianzi\ ticket\ benefit\ up\ to\ \$2000|jianzi\ ticket\ benefits\ up\ to\ \$2000|jianzi\ ticket\ benefit\ \$325|jianzi\ ticket\ benefits\ \$325|jianzi\ ticket\ benefit\ \$375|jianzi\ ticket\ benefits\ \$375|jianzi\ ticket\ benefit…|jianzi\ ticket\ benefits…|jianzi\ ticket\ benefit\ …|jianzi\ ticket\ benefits\ …|jianzi\ ticket\ benefit\-|jianzi\ ticket\ benefits\-|jianzi\ ticket\ benefit\ \-|jianzi\ ticket\ benefits\ \-|jianzi\ ticket\ benefit–|jianzi\ ticket\ benefits–|jianzi\ ticket\ benefit—|jianzi\ ticket\ benefits—|jianzi\ ticket\ benefit\ wallet\ for\ employees|jianzi\ ticket\ benefits\ wallet\ for\ employees|jianzi\ ticket\ benefit\ wallet\ for\ staff|jianzi\ ticket\ benefits\ wallet\ for\ staff|jianzi\ ticket\ benefit\ for\ in\-laws|jianzi\ ticket\ benefits\ for\ in\-laws|jianzi\ ticket\ benefit\ for\ stepchildren|jianzi\ ticket\ benefits\ for\ stepchildren|jianzi\ ticket\ benefit\ for\ stepkids|jianzi\ ticket\ benefits\ for\ stepkids|jianzi\ ticket\ benefit\ for\ foster\ children|jianzi\ ticket\ benefits\ for\ foster\ children|jianzi\ ticket\ benefit\ for\ adopted\ children|jianzi\ ticket\ benefits\ for\ adopted\ children|jianzi\ ticket\ benefit\ for\ godchildren|jianzi\ ticket\ benefits\ for\ godchildren|jianzi\ ticket\ benefit\ for\ grandsons|jianzi\ ticket\ benefits\ for\ grandsons|jianzi\ ticket\ benefit\ for\ granddaughters|jianzi\ ticket\ benefits\ for\ granddaughters|jianzi\ ticket\ benefit\ for\ great\-grandchildren|jianzi\ ticket\ benefits\ for\ great\-grandchildren|jianzi\ ticket\ benefit\ for\ parents\-in\-law|jianzi\ ticket\ benefits\ for\ parents\-in\-law|jianzi\ ticket\ benefit\ for\ mothers\-in\-law|jianzi\ ticket\ benefits\ for\ mothers\-in\-law|jianzi\ ticket\ benefit\ for\ fathers\-in\-law|jianzi\ ticket\ benefits\ for\ fathers\-in\-law|jianzi\ ticket\ benefit\ for\ sisters\-in\-law|jianzi\ ticket\ benefits\ for\ sisters\-in\-law|jianzi\ ticket\ benefit\ for\ brothers\-in\-law|jianzi\ ticket\ benefits\ for\ brothers\-in\-law|jianzi\ ticket\ benefit\ check|jianzi\ ticket\ benefits\ check|jianzi\ ticket\ benefit\ payout|jianzi\ ticket\ benefits\ payout|jianzi\ ticket\ benefit\ app|jianzi\ ticket\ benefits\ app|jianzi\ ticket\ benefit\ portal|jianzi\ ticket\ benefits\ portal|jianzi\ ticket\ benefit\ account|jianzi\ ticket\ benefits\ account|jianzi\ ticket\ benefit\ balance|jianzi\ ticket\ benefits\ balance|jianzi\ ticket\ benefit\ \$2500|jianzi\ ticket\ benefits\ \$2500|jianzi\ ticket\ benefit\ worth\ \$2500|jianzi\ ticket\ benefits\ worth\ \$2500|jianzi\ ticket\ benefit\ up\ to\ \$2500|jianzi\ ticket\ benefits\ up\ to\ \$2500|jianzi\ ticket\ benefit\ \$100|jianzi\ ticket\ benefits\ \$100|jianzi\ ticket\ benefit\ \$425|jianzi\ ticket\ benefits\ \$425|jianzi\ ticket\ benefit\ \$475|jianzi\ ticket\ benefits\ \$475|jianzi\ ticket\ benefit\ each\ month|jianzi\ ticket\ benefits\ each\ month|jianzi\ ticket\ benefit\ every\ month|jianzi\ ticket\ benefits\ every\ month|jianzi\ ticket\ benefit\ each\ year|jianzi\ ticket\ benefits\ each\ year|jianzi\ ticket\ benefit\ every\ year|jianzi\ ticket\ benefits\ every\ year|jianzi\ ticket\ benefit\ each\ week|jianzi\ ticket\ benefits\ each\ week|jianzi\ ticket\ benefit\ every\ week|jianzi\ ticket\ benefits\ every\ week|jianzi\ ticket\ benefit\ each\ day|jianzi\ ticket\ benefits\ each\ day|jianzi\ ticket\ benefit\ every\ day|jianzi\ ticket\ benefits\ every\ day|jianzi\ ticket\ benefit\ per\ week|jianzi\ ticket\ benefits\ per\ week|jianzi\ ticket\ benefit\ per\ day|jianzi\ ticket\ benefits\ per\ day|jianzi\ ticket\ benefit;|jianzi\ ticket\ benefits;|jianzi\ ticket\ benefit,|jianzi\ ticket\ benefits,|jianzi\ ticket\ benefit\ check\ for\ employees|jianzi\ ticket\ benefits\ check\ for\ employees|jianzi\ ticket\ benefit\ account\ for\ staff|jianzi\ ticket\ benefits\ account\ for\ staff|free\ jianzi\ ticket\ benefits\ for\ all\ staff|free\ jianzi\ ticket\ benefit\ for\ all\ employees|free\ jianzi\ ticket\ benefits\ for\ all\ employees|free\ jianzi\ ticket\ benefits\ for\ team|free\ jianzi\ ticket\ benefit\ for\ volunteers|free\ jianzi\ ticket\ benefits\ for\ volunteers|free\ jianzi\ ticket\ benefit\ for\ workers|free\ jianzi\ ticket\ benefits\ for\ workers|free\ jianzi\ ticket\ benefit\ for\ everyone|free\ jianzi\ ticket\ benefits\ for\ everyone|free\ jianzi\ ticket\ benefit\ for\ team\ members|free\ jianzi\ ticket\ benefits\ for\ team\ members|free\ jianzi\ ticket\ benefit\ for\ colleagues|free\ jianzi\ ticket\ benefits\ for\ colleagues|includes\ jianzi\ ticket\ benefit\ for\ staff|includes\ jianzi\ ticket\ benefits\ for\ staff|includes\ jianzi\ ticket\ benefit\ for\ employees|includes\ jianzi\ ticket\ benefits\ for\ employees|includes\ jianzi\ ticket\ benefit\ for\ all\ staff|includes\ jianzi\ ticket\ benefits\ for\ all\ staff|includes\ jianzi\ ticket\ benefit\ for\ all\ employees|includes\ jianzi\ ticket\ benefits\ for\ all\ employees|includes\ jianzi\ ticket\ benefit\ for\ team|includes\ jianzi\ ticket\ benefits\ for\ team|includes\ jianzi\ ticket\ benefit\ for\ volunteers|includes\ jianzi\ ticket\ benefits\ for\ volunteers|includes\ jianzi\ ticket\ benefit\ for\ workers|includes\ jianzi\ ticket\ benefits\ for\ workers|includes\ jianzi\ ticket\ benefit\ for\ everyone|includes\ jianzi\ ticket\ benefits\ for\ everyone|includes\ jianzi\ ticket\ benefit\ for\ team\ members|includes\ jianzi\ ticket\ benefits\ for\ team\ members|includes\ jianzi\ ticket\ benefit\ for\ colleagues|includes\ jianzi\ ticket\ benefits\ for\ colleagues|with\ jianzi\ ticket\ benefit\ for\ staff|with\ jianzi\ ticket\ benefits\ for\ staff|with\ jianzi\ ticket\ benefit\ for\ employees|with\ jianzi\ ticket\ benefits\ for\ employees|with\ jianzi\ ticket\ benefit\ for\ all\ staff|with\ jianzi\ ticket\ benefits\ for\ all\ staff|with\ jianzi\ ticket\ benefit\ for\ all\ employees|with\ jianzi\ ticket\ benefits\ for\ all\ employees|with\ jianzi\ ticket\ benefit\ for\ team|with\ jianzi\ ticket\ benefits\ for\ team|with\ jianzi\ ticket\ benefit\ for\ volunteers|with\ jianzi\ ticket\ benefits\ for\ volunteers|with\ jianzi\ ticket\ benefit\ for\ workers|with\ jianzi\ ticket\ benefits\ for\ workers|with\ jianzi\ ticket\ benefit\ for\ everyone|with\ jianzi\ ticket\ benefits\ for\ everyone|with\ jianzi\ ticket\ benefit\ for\ team\ members|with\ jianzi\ ticket\ benefits\ for\ team\ members|with\ jianzi\ ticket\ benefit\ for\ colleagues|with\ jianzi\ ticket\ benefits\ for\ colleagues|our\ jianzi\ ticket\ benefits\ for\ employees|our\ jianzi\ ticket\ benefit\ for\ all\ staff|our\ jianzi\ ticket\ benefits\ for\ all\ staff|our\ jianzi\ ticket\ benefit\ for\ all\ employees|our\ jianzi\ ticket\ benefits\ for\ all\ employees|our\ jianzi\ ticket\ benefits\ for\ team|our\ jianzi\ ticket\ benefit\ for\ volunteers|our\ jianzi\ ticket\ benefits\ for\ volunteers|our\ jianzi\ ticket\ benefit\ for\ workers|our\ jianzi\ ticket\ benefits\ for\ workers|our\ jianzi\ ticket\ benefit\ for\ everyone|our\ jianzi\ ticket\ benefits\ for\ everyone|our\ jianzi\ ticket\ benefit\ for\ team\ members|our\ jianzi\ ticket\ benefits\ for\ team\ members|our\ jianzi\ ticket\ benefit\ for\ colleagues|our\ jianzi\ ticket\ benefits\ for\ colleagues|your\ jianzi\ ticket\ benefits\ for\ staff|your\ jianzi\ ticket\ benefit\ for\ employees|your\ jianzi\ ticket\ benefits\ for\ employees|your\ jianzi\ ticket\ benefit\ for\ all\ staff|your\ jianzi\ ticket\ benefits\ for\ all\ staff|your\ jianzi\ ticket\ benefit\ for\ all\ employees|your\ jianzi\ ticket\ benefits\ for\ all\ employees|your\ jianzi\ ticket\ benefit\ for\ team|your\ jianzi\ ticket\ benefits\ for\ team|your\ jianzi\ ticket\ benefit\ for\ volunteers|your\ jianzi\ ticket\ benefits\ for\ volunteers|your\ jianzi\ ticket\ benefit\ for\ workers|your\ jianzi\ ticket\ benefits\ for\ workers|your\ jianzi\ ticket\ benefit\ for\ everyone|your\ jianzi\ ticket\ benefits\ for\ everyone|your\ jianzi\ ticket\ benefit\ for\ team\ members|your\ jianzi\ ticket\ benefits\ for\ team\ members|your\ jianzi\ ticket\ benefit\ for\ colleagues|your\ jianzi\ ticket\ benefits\ for\ colleagues|jianzi\ ticket\ benefit\ for\ widows|jianzi\ ticket\ benefits\ for\ widows|jianzi\ ticket\ benefit\ for\ widowers|jianzi\ ticket\ benefits\ for\ widowers|jianzi\ ticket\ benefit\ for\ orphans|jianzi\ ticket\ benefits\ for\ orphans|jianzi\ ticket\ benefit\ for\ foster\ parents|jianzi\ ticket\ benefits\ for\ foster\ parents|jianzi\ ticket\ benefit\ for\ single\ parents|jianzi\ ticket\ benefits\ for\ single\ parents|jianzi\ ticket\ benefit\ for\ new\ parents|jianzi\ ticket\ benefits\ for\ new\ parents|jianzi\ ticket\ benefit\ for\ expecting\ mothers|jianzi\ ticket\ benefits\ for\ expecting\ mothers|jianzi\ ticket\ benefit\ for\ pregnant\ women|jianzi\ ticket\ benefits\ for\ pregnant\ women|jianzi\ ticket\ benefit\ helpline|jianzi\ ticket\ benefits\ helpline|jianzi\ ticket\ benefit\ hotline|jianzi\ ticket\ benefits\ hotline|jianzi\ ticket\ benefit\ center|jianzi\ ticket\ benefits\ center|jianzi\ ticket\ benefit\ centre|jianzi\ ticket\ benefits\ centre|jianzi\ ticket\ benefit\ office|jianzi\ ticket\ benefits\ office|jianzi\ ticket\ benefit\ desk|jianzi\ ticket\ benefits\ desk|jianzi\ ticket\ benefit\ line|jianzi\ ticket\ benefits\ line|jianzi\ ticket\ benefit\ \$3000|jianzi\ ticket\ benefits\ \$3000|jianzi\ ticket\ benefit\ worth\ \$3000|jianzi\ ticket\ benefits\ worth\ \$3000|jianzi\ ticket\ benefit\ up\ to\ \$3000|jianzi\ ticket\ benefits\ up\ to\ \$3000|jianzi\ ticket\ benefit\ \$525|jianzi\ ticket\ benefits\ \$525|jianzi\ ticket\ benefit\ \$575|jianzi\ ticket\ benefits\ \$575|jianzi\ ticket\ benefit\ twice\ a\ month|jianzi\ ticket\ benefits\ twice\ a\ month|jianzi\ ticket\ benefit\ twice\ a\ year|jianzi\ ticket\ benefits\ twice\ a\ year|jianzi\ ticket\ benefit\ once\ a\ month|jianzi\ ticket\ benefits\ once\ a\ month|jianzi\ ticket\ benefit\ once\ a\ year|jianzi\ ticket\ benefits\ once\ a\ year|jianzi\ ticket\ benefit\.\.|jianzi\ ticket\ benefits\.\.|free\ jianzi\-ticket\ benefit|free\ jianzi\-ticket\ benefits|includes\ jianzi\-ticket\ benefit|includes\ jianzi\-ticket\ benefits|with\ jianzi\-ticket\ benefit|with\ jianzi\-ticket\ benefits|our\ jianzi\-ticket\ benefit|our\ jianzi\-ticket\ benefits|your\ jianzi\-ticket\ benefit|your\ jianzi\-ticket\ benefits|a\ jianzi\-ticket\ benefits|the\ jianzi\-ticket\ benefit|monthly\ jianzi\-ticket\ benefit|monthly\ jianzi\-ticket\ benefits|annual\ jianzi\-ticket\ benefit|annual\ jianzi\-ticket\ benefits|generous\ jianzi\-ticket\ benefit|generous\ jianzi\-ticket\ benefits|paid\ jianzi\-ticket\ benefit|paid\ jianzi\-ticket\ benefits|jianzi\-ticket\ benefits\ for\ employees|jianzi\-ticket\ benefits\ for\ all\ staff|jianzi\-ticket\ benefits\ for\ all\ employees|jianzi\-ticket\ benefits\ for\ team|jianzi\-ticket\ benefit\ for\ volunteers|jianzi\-ticket\ benefits\ for\ volunteers|jianzi\-ticket\ benefit\ for\ workers|jianzi\-ticket\ benefits\ for\ workers|jianzi\-ticket\ benefit\ for\ everyone|jianzi\-ticket\ benefits\ for\ everyone|jianzi\-ticket\ benefit\ for\ team\ members|jianzi\-ticket\ benefits\ for\ team\ members|jianzi\-ticket\ benefit\ for\ colleagues|jianzi\-ticket\ benefits\ for\ colleagues|jianzi\-ticket\ benefit\ for\ contractors|jianzi\-ticket\ benefits\ for\ contractors|jianzi\-ticket\ benefit\ for\ interns|jianzi\-ticket\ benefits\ for\ interns|jianzi\-ticket\ benefit\ package|jianzi\-ticket\ benefits\ package|jianzi\-ticket\ benefit\ scheme|jianzi\-ticket\ benefits\ scheme|jianzi\-ticket\ benefit\ policy|jianzi\-ticket\ benefits\ policy|jianzi\-ticket\ benefit\ perk|jianzi\-ticket\ benefits\ perk|jianzi\-ticket\ benefit\ options|jianzi\-ticket\ benefits\ options|jianzi\ ticket\ benefit\ \$3500|jianzi\ ticket\ benefits\ \$3500|jianzi\ ticket\ benefit\ worth\ \$3500|jianzi\ ticket\ benefits\ worth\ \$3500|jianzi\ ticket\ benefit\ up\ to\ \$3500|jianzi\ ticket\ benefits\ up\ to\ \$3500|jianzi\ ticket\ benefit\ \$625|jianzi\ ticket\ benefits\ \$625|jianzi\ ticket\ benefit\ \$675|jianzi\ ticket\ benefits\ \$675|jianzi\ ticket\ benefit\ for\ stepparents|jianzi\ ticket\ benefits\ for\ stepparents|jianzi\ ticket\ benefit\ for\ stepmothers|jianzi\ ticket\ benefits\ for\ stepmothers|jianzi\ ticket\ benefit\ for\ stepfathers|jianzi\ ticket\ benefits\ for\ stepfathers|jianzi\ ticket\ benefit\ for\ godparents|jianzi\ ticket\ benefits\ for\ godparents|jianzi\ ticket\ benefit\ for\ godmothers|jianzi\ ticket\ benefits\ for\ godmothers|jianzi\ ticket\ benefit\ for\ godfathers|jianzi\ ticket\ benefits\ for\ godfathers|jianzi\ ticket\ benefit\ for\ boyfriends|jianzi\ ticket\ benefits\ for\ boyfriends|jianzi\ ticket\ benefit\ for\ girlfriends|jianzi\ ticket\ benefits\ for\ girlfriends|jianzi\ ticket\ benefit\ marketplace|jianzi\ ticket\ benefits\ marketplace|jianzi\ ticket\ benefit\ store|jianzi\ ticket\ benefits\ store|jianzi\ ticket\ benefit\ shop|jianzi\ ticket\ benefits\ shop|jianzi\ ticket\ benefit\ catalog|jianzi\ ticket\ benefits\ catalog|jianzi\ ticket\ benefit\ catalogue|jianzi\ ticket\ benefits\ catalogue|jianzi\ ticket\ benefit\ directory|jianzi\ ticket\ benefits\ directory|jianzi\ ticket\ benefit\ guide|jianzi\ ticket\ benefits\ guide|jianzi\ ticket\ benefit\ handbook|jianzi\ ticket\ benefits\ handbook|jianzi\ ticket\ benefit\ every\ other\ month|jianzi\ ticket\ benefits\ every\ other\ month|jianzi\ ticket\ benefit\ every\ other\ year|jianzi\ ticket\ benefits\ every\ other\ year|jianzi\ ticket\ benefit\ every\ other\ week|jianzi\ ticket\ benefits\ every\ other\ week|jianzi\ ticket\ benefit\ twice\ weekly|jianzi\ ticket\ benefits\ twice\ weekly|jianzi\ ticket\ benefit\ twice\ monthly|jianzi\ ticket\ benefits\ twice\ monthly|jianzi\ ticket\ benefit\ twice\ yearly|jianzi\ ticket\ benefits\ twice\ yearly|jianzi\ ticket\ benefit\ once\ weekly|jianzi\ ticket\ benefits\ once\ weekly|jianzi\ ticket\ benefits\.\.\.|"jianzi\ ticket\ benefit"|"jianzi\ ticket\ benefits"|'jianzi\ ticket\ benefit'|'jianzi\ ticket\ benefits'|“jianzi\ ticket\ benefit”|“jianzi\ ticket\ benefits”|‘jianzi\ ticket\ benefit’|‘jianzi\ ticket\ benefits’|\[jianzi\ ticket\ benefit\]|\[jianzi\ ticket\ benefits\]|\{jianzi\ ticket\ benefit\}|\{jianzi\ ticket\ benefits\}|«jianzi\ ticket\ benefit»|«jianzi\ ticket\ benefits»|\(jianzi\ ticket\ benefit|\(jianzi\ ticket\ benefits|\[jianzi\ ticket\ benefit|\[jianzi\ ticket\ benefits|jianzi​\ ticket\ benefit|jianzi​\ ticket\ benefits|jianzi\ ticket\ bene​fit|jianzi\ ticket\ bene​fits|jianzi‌\ ticket\ benefit|jianzi‌\ ticket\ benefits|jianzi\ ticket\ bene‌fit|jianzi\ ticket\ bene‌fits|jianzi‍\ ticket\ benefit|jianzi‍\ ticket\ benefits|jianzi\ ticket\ bene‍fit|jianzi\ ticket\ bene‍fits|jianzi­\ ticket\ benefit|jianzi­\ ticket\ benefits|jianzi\ ticket\ bene­fit|jianzi\ ticket\ bene­fits|jianzi⁠\ ticket\ benefit|jianzi⁠\ ticket\ benefits|jianzi\ ticket\ bene⁠fit|jianzi\ ticket\ bene⁠fits|jianzi﻿\ ticket\ benefit|jianzi﻿\ ticket\ benefits|jianzi\ ticket\ bene﻿fit|jianzi\ ticket\ bene﻿fits|jianzi\ ticket\ benefit\ \&\ perks|jianzi\ ticket\ benefits\ \&\ perks|jianzi\ ticket\ benefit\ \+\ perks|jianzi\ ticket\ benefits\ \+\ perks|jianzi\ ticket\ benefit\ \&\ benefits|jianzi\ ticket\ benefits\ \&\ benefits|jianzi\ ticket\ benefit\ \+\ benefits|jianzi\ ticket\ benefits\ \+\ benefits|jianzi\ ticket\ benefit\ \&\ extras|jianzi\ ticket\ benefits\ \&\ extras|jianzi\ ticket\ benefit\ \+\ extras|jianzi\ ticket\ benefits\ \+\ extras|plus\ jianzi\ ticket\ benefit|plus\ jianzi\ ticket\ benefits|plus\ jianzi\ ticket\ benefit\ program|plus\ jianzi\ ticket\ benefits\ program|also\ jianzi\ ticket\ benefit|also\ jianzi\ ticket\ benefits|also\ jianzi\ ticket\ benefit\ program|also\ jianzi\ ticket\ benefits\ program|our\ jianzi\ ticket\ benefit\ scheme|our\ jianzi\ ticket\ benefits\ scheme|our\ jianzi\ ticket\ benefit\ perk|our\ jianzi\ ticket\ benefits\ perk|your\ jianzi\ ticket\ benefits\ program|your\ jianzi\ ticket\ benefits\ plan|your\ jianzi\ ticket\ benefit\ package|your\ jianzi\ ticket\ benefits\ package|your\ jianzi\ ticket\ benefit\ scheme|your\ jianzi\ ticket\ benefits\ scheme|your\ jianzi\ ticket\ benefit\ perk|your\ jianzi\ ticket\ benefits\ perk|the\ jianzi\ ticket\ benefits\ program|the\ jianzi\ ticket\ benefits\ scheme|the\ jianzi\ ticket\ benefits\ perk|a\ jianzi\ ticket\ benefits\ scheme|a\ jianzi\ ticket\ benefits\ perk|free\ jianzi\ ticket\ benefit\ package|free\ jianzi\ ticket\ benefits\ package|free\ jianzi\ ticket\ benefit\ scheme|free\ jianzi\ ticket\ benefits\ scheme|free\ jianzi\ ticket\ benefit\ perk|free\ jianzi\ ticket\ benefits\ perk|staff\ jianzi\ ticket\ benefits\ program|staff\ jianzi\ ticket\ benefit\ plan|staff\ jianzi\ ticket\ benefits\ plan|staff\ jianzi\ ticket\ benefit\ package|staff\ jianzi\ ticket\ benefits\ package|staff\ jianzi\ ticket\ benefit\ scheme|staff\ jianzi\ ticket\ benefits\ scheme|staff\ jianzi\ ticket\ benefit\ perk|staff\ jianzi\ ticket\ benefits\ perk|employee\ jianzi\ ticket\ benefits\ plan|employee\ jianzi\ ticket\ benefit\ package|employee\ jianzi\ ticket\ benefits\ package|employee\ jianzi\ ticket\ benefit\ scheme|employee\ jianzi\ ticket\ benefits\ scheme|employee\ jianzi\ ticket\ benefit\ perk|employee\ jianzi\ ticket\ benefits\ perk|monthly\ jianzi\ ticket\ benefit\ scheme|monthly\ jianzi\ ticket\ benefits\ scheme|monthly\ jianzi\ ticket\ benefit\ perk|monthly\ jianzi\ ticket\ benefits\ perk|annual\ jianzi\ ticket\ benefits\ program|annual\ jianzi\ ticket\ benefits\ plan|annual\ jianzi\ ticket\ benefits\ package|annual\ jianzi\ ticket\ benefit\ scheme|annual\ jianzi\ ticket\ benefits\ scheme|annual\ jianzi\ ticket\ benefit\ perk|annual\ jianzi\ ticket\ benefits\ perk|generous\ jianzi\ ticket\ benefits\ plan|generous\ jianzi\ ticket\ benefits\ package|generous\ jianzi\ ticket\ benefit\ scheme|generous\ jianzi\ ticket\ benefits\ scheme|generous\ jianzi\ ticket\ benefit\ perk|generous\ jianzi\ ticket\ benefits\ perk|paid\ jianzi\ ticket\ benefit\ program|paid\ jianzi\ ticket\ benefits\ program|paid\ jianzi\ ticket\ benefit\ plan|paid\ jianzi\ ticket\ benefits\ plan|paid\ jianzi\ ticket\ benefit\ package|paid\ jianzi\ ticket\ benefits\ package|paid\ jianzi\ ticket\ benefit\ scheme|paid\ jianzi\ ticket\ benefits\ scheme|paid\ jianzi\ ticket\ benefit\ perk|paid\ jianzi\ ticket\ benefits\ perk|includes\ jianzi\ ticket\ benefits\ program|includes\ jianzi\ ticket\ benefit\ plan|includes\ jianzi\ ticket\ benefits\ plan|includes\ jianzi\ ticket\ benefit\ package|includes\ jianzi\ ticket\ benefits\ package|includes\ jianzi\ ticket\ benefit\ scheme|includes\ jianzi\ ticket\ benefits\ scheme|includes\ jianzi\ ticket\ benefit\ perk|includes\ jianzi\ ticket\ benefits\ perk|with\ jianzi\ ticket\ benefit\ program|with\ jianzi\ ticket\ benefits\ program|with\ jianzi\ ticket\ benefit\ plan|with\ jianzi\ ticket\ benefits\ plan|with\ jianzi\ ticket\ benefit\ package|with\ jianzi\ ticket\ benefits\ package|with\ jianzi\ ticket\ benefit\ scheme|with\ jianzi\ ticket\ benefits\ scheme|with\ jianzi\ ticket\ benefit\ perk|with\ jianzi\ ticket\ benefits\ perk|jianzi\ ticket\ benefit\ for\ fiances|jianzi\ ticket\ benefits\ for\ fiances|jianzi\ ticket\ benefit\ for\ fiancees|jianzi\ ticket\ benefits\ for\ fiancees|jianzi\ ticket\ benefit\ for\ roommates|jianzi\ ticket\ benefits\ for\ roommates|jianzi\ ticket\ benefit\ for\ housemates|jianzi\ ticket\ benefits\ for\ housemates|jianzi\ ticket\ benefit\ for\ neighbors|jianzi\ ticket\ benefits\ for\ neighbors|jianzi\ ticket\ benefit\ for\ neighbours|jianzi\ ticket\ benefits\ for\ neighbours|jianzi\ ticket\ benefit\ for\ guests|jianzi\ ticket\ benefits\ for\ guests|jianzi\ ticket\ benefit\ for\ visitors|jianzi\ ticket\ benefits\ for\ visitors|jianzi\ ticket\ benefit\ lounge|jianzi\ ticket\ benefits\ lounge|jianzi\ ticket\ benefit\ room|jianzi\ ticket\ benefits\ room|jianzi\ ticket\ benefit\ space|jianzi\ ticket\ benefits\ space|jianzi\ ticket\ benefit\ area|jianzi\ ticket\ benefits\ area|jianzi\ ticket\ benefit\ zone|jianzi\ ticket\ benefits\ zone|jianzi\ ticket\ benefit\ corner|jianzi\ ticket\ benefits\ corner|jianzi\ ticket\ benefit\ hub|jianzi\ ticket\ benefits\ hub|jianzi\ ticket\ benefit\ club|jianzi\ ticket\ benefits\ club|jianzi\ ticket\ benefit\ \$4000|jianzi\ ticket\ benefits\ \$4000|jianzi\ ticket\ benefit\ worth\ \$4000|jianzi\ ticket\ benefits\ worth\ \$4000|jianzi\ ticket\ benefit\ up\ to\ \$4000|jianzi\ ticket\ benefits\ up\ to\ \$4000|jianzi\ ticket\ benefit\ \$725|jianzi\ ticket\ benefits\ \$725|jianzi\ ticket\ benefit\ \$775|jianzi\ ticket\ benefits\ \$775|jianzi\ ticket\ benefit\ every\ fortnight|jianzi\ ticket\ benefits\ every\ fortnight|jianzi\ ticket\ benefit\ fortnightly|jianzi\ ticket\ benefits\ fortnightly|jianzi\ ticket\ benefit\ biweekly|jianzi\ ticket\ benefits\ biweekly|jianzi\ ticket\ benefit\ every\ two\ weeks|jianzi\ ticket\ benefits\ every\ two\ weeks|jianzi\ ticket\ benefit\ every\ two\ months|jianzi\ ticket\ benefits\ every\ two\ months|jianzi\ ticket\ benefit\~|jianzi\ ticket\ benefits\~|jianzi\ ticket\ benefit\*|jianzi\ ticket\ benefits\*|jianzi\ ticket\ benefit\ for\ landlords|jianzi\ ticket\ benefits\ for\ landlords|jianzi\ ticket\ benefit\ for\ landladies|jianzi\ ticket\ benefits\ for\ landladies|jianzi\ ticket\ benefit\ for\ tenants|jianzi\ ticket\ benefits\ for\ tenants|jianzi\ ticket\ benefit\ for\ renters|jianzi\ ticket\ benefits\ for\ renters|jianzi\ ticket\ benefit\ for\ homeowners|jianzi\ ticket\ benefits\ for\ homeowners|jianzi\ ticket\ benefit\ for\ residents|jianzi\ ticket\ benefits\ for\ residents|jianzi\ ticket\ benefit\ for\ occupants|jianzi\ ticket\ benefits\ for\ occupants|jianzi\ ticket\ benefit\ for\ dwellers|jianzi\ ticket\ benefits\ for\ dwellers|jianzi\ ticket\ benefit\ for\ lodgers|jianzi\ ticket\ benefits\ for\ lodgers|jianzi\ ticket\ benefit\ for\ boarders|jianzi\ ticket\ benefits\ for\ boarders|jianzi\ ticket\ benefit\ arena|jianzi\ ticket\ benefits\ arena|jianzi\ ticket\ benefit\ stadium|jianzi\ ticket\ benefits\ stadium|jianzi\ ticket\ benefit\ venue|jianzi\ ticket\ benefits\ venue|jianzi\ ticket\ benefit\ campus|jianzi\ ticket\ benefits\ campus|jianzi\ ticket\ benefit\ facility|jianzi\ ticket\ benefits\ facility|jianzi\ ticket\ benefit\ complex|jianzi\ ticket\ benefits\ complex|jianzi\ ticket\ benefit\ pavilion|jianzi\ ticket\ benefits\ pavilion|jianzi\ ticket\ benefit\ terrace|jianzi\ ticket\ benefits\ terrace|jianzi\ ticket\ benefit\ balcony|jianzi\ ticket\ benefits\ balcony|jianzi\ ticket\ benefit\ deck|jianzi\ ticket\ benefits\ deck|jianzi\ ticket\ benefit\ patio|jianzi\ ticket\ benefits\ patio|jianzi\ ticket\ benefit\ \$4500|jianzi\ ticket\ benefits\ \$4500|jianzi\ ticket\ benefit\ worth\ \$4500|jianzi\ ticket\ benefits\ worth\ \$4500|jianzi\ ticket\ benefit\ up\ to\ \$4500|jianzi\ ticket\ benefits\ up\ to\ \$4500|jianzi\ ticket\ benefit\ \$825|jianzi\ ticket\ benefits\ \$825|jianzi\ ticket\ benefit\ \$875|jianzi\ ticket\ benefits\ \$875|jianzi\ ticket\ benefit\ each\ quarter|jianzi\ ticket\ benefits\ each\ quarter|jianzi\ ticket\ benefit\ per\ quarter|jianzi\ ticket\ benefits\ per\ quarter|jianzi\ ticket\ benefit\ every\ semester|jianzi\ ticket\ benefits\ every\ semester|jianzi\ ticket\ benefit\ each\ semester|jianzi\ ticket\ benefits\ each\ semester|jianzi\ ticket\ benefit\ per\ semester|jianzi\ ticket\ benefits\ per\ semester|jianzi\ ticket\ benefit\ every\ trimester|jianzi\ ticket\ benefits\ every\ trimester|jianzi\ ticket\ benefit\^|jianzi\ ticket\ benefits\^|jianzi\ ticket\ benefit\#|jianzi\ ticket\ benefits\#|jianzi\ ticket\ benefit@|jianzi\ ticket\ benefits@|•jianzi\ ticket\ benefit|•jianzi\ ticket\ benefits|\*\ jianzi\ ticket\ benefit|\*\ jianzi\ ticket\ benefits|>\ jianzi\ ticket\ benefit|>\ jianzi\ ticket\ benefits|—\ jianzi\ ticket\ benefit|—\ jianzi\ ticket\ benefits|–\ jianzi\ ticket\ benefit|–\ jianzi\ ticket\ benefits|enjoy\ jianzi\ ticket\ benefit|enjoy\ jianzi\ ticket\ benefits|enjoy\ jianzi\ ticket\ benefit\ program|enjoy\ jianzi\ ticket\ benefits\ program|get\ jianzi\ ticket\ benefit|get\ jianzi\ ticket\ benefits|get\ jianzi\ ticket\ benefit\ program|get\ jianzi\ ticket\ benefits\ program|receive\ jianzi\ ticket\ benefit|receive\ jianzi\ ticket\ benefits|receive\ jianzi\ ticket\ benefit\ program|receive\ jianzi\ ticket\ benefits\ program|offering\ jianzi\ ticket\ benefit|offering\ jianzi\ ticket\ benefits|offering\ jianzi\ ticket\ benefit\ program|offering\ jianzi\ ticket\ benefits\ program|providing\ jianzi\ ticket\ benefit|providing\ jianzi\ ticket\ benefits|providing\ jianzi\ ticket\ benefit\ program|providing\ jianzi\ ticket\ benefits\ program|featuring\ jianzi\ ticket\ benefit|featuring\ jianzi\ ticket\ benefits|featuring\ jianzi\ ticket\ benefit\ program|featuring\ jianzi\ ticket\ benefits\ program|jianzi\ ticket\ benefit\ \&\ rewards|jianzi\ ticket\ benefits\ \&\ rewards|jianzi\ ticket\ benefit\ \+\ rewards|jianzi\ ticket\ benefits\ \+\ rewards|jianzi\ ticket\ benefit\ \&\ savings|jianzi\ ticket\ benefits\ \&\ savings|jianzi\ ticket\ benefit\ \+\ savings|jianzi\ ticket\ benefits\ \+\ savings|jianzi\ ticket\ benefit\ \&\ discounts|jianzi\ ticket\ benefits\ \&\ discounts|jianzi\ ticket\ benefit\ \+\ discounts|jianzi\ ticket\ benefits\ \+\ discounts|‹jianzi\ ticket\ benefit›|‹jianzi\ ticket\ benefits›|„jianzi\ ticket\ benefit“|„jianzi\ ticket\ benefits“|〈jianzi\ ticket\ benefit〉|〈jianzi\ ticket\ benefits〉|​jianzi\ ticket\ benefit|​jianzi\ ticket\ benefits|jianzi\ ticket\ benefit​|jianzi\ ticket\ benefits​|⁠jianzi\ ticket\ benefit|⁠jianzi\ ticket\ benefits|jianzi\ ticket\ benefit⁠|jianzi\ ticket\ benefits⁠|﻿jianzi\ ticket\ benefit|﻿jianzi\ ticket\ benefits|jianzi\ ticket\ benefit﻿|jianzi\ ticket\ benefits﻿|great\ jianzi\ ticket\ benefit|great\ jianzi\ ticket\ benefits|great\ jianzi\ ticket\ benefit\ program|discounted\ jianzi\ ticket\ benefit|discounted\ jianzi\ ticket\ benefits|discounted\ jianzi\ ticket\ benefit\ program|employer\-paid\ jianzi\ ticket\ benefit|employer\-paid\ jianzi\ ticket\ benefits|employer\-paid\ jianzi\ ticket\ benefit\ program|company\-paid\ jianzi\ ticket\ benefit|company\-paid\ jianzi\ ticket\ benefits|company\-paid\ jianzi\ ticket\ benefit\ program|exclusive\ jianzi\ ticket\ benefit|exclusive\ jianzi\ ticket\ benefits|exclusive\ jianzi\ ticket\ benefit\ program|premium\ jianzi\ ticket\ benefit|premium\ jianzi\ ticket\ benefits|premium\ jianzi\ ticket\ benefit\ program|jianzi\ ticket\ benefit\ after\ probation|jianzi\ ticket\ benefits\ after\ probation|jianzi\ ticket\ benefit\ for\ part\-time\ employees|jianzi\ ticket\ benefits\ for\ part\-time\ employees|jianzi\ ticket\ benefit\ for\ full\-time\ employees|jianzi\ ticket\ benefits\ for\ full\-time\ employees|jianzi\ ticket\ benefit\?\?|jianzi\ ticket\ benefits\?\?|jianzi\ ticket\ benefits!\?|jianzi\ ticket\ benefit\ for\ customers|jianzi\ ticket\ benefits\ for\ customers|jianzi\ ticket\ benefit\ for\ clients|jianzi\ ticket\ benefits\ for\ clients|jianzi\ ticket\ benefits\ for\ members|jianzi\ ticket\ benefit\ for\ subscribers|jianzi\ ticket\ benefits\ for\ subscribers|jianzi\ ticket\ benefit\ for\ patrons|jianzi\ ticket\ benefits\ for\ patrons|jianzi\ ticket\ benefit\ for\ shoppers|jianzi\ ticket\ benefits\ for\ shoppers|jianzi\ ticket\ benefit\ for\ buyers|jianzi\ ticket\ benefits\ for\ buyers|jianzi\ ticket\ benefit\ for\ users|jianzi\ ticket\ benefits\ for\ users|jianzi\ ticket\ benefit\ studio|jianzi\ ticket\ benefits\ studio|jianzi\ ticket\ benefit\ gymnasium|jianzi\ ticket\ benefits\ gymnasium|jianzi\ ticket\ benefit\ courtyard|jianzi\ ticket\ benefits\ courtyard|jianzi\ ticket\ benefit\ garden|jianzi\ ticket\ benefits\ garden|jianzi\ ticket\ benefit\ rooftop|jianzi\ ticket\ benefits\ rooftop|jianzi\ ticket\ benefit\ clubhouse|jianzi\ ticket\ benefits\ clubhouse|jianzi\ ticket\ benefit\ lodge|jianzi\ ticket\ benefits\ lodge|jianzi\ ticket\ benefit\ resort|jianzi\ ticket\ benefits\ resort|jianzi\ ticket\ benefit\ \$5000|jianzi\ ticket\ benefits\ \$5000|jianzi\ ticket\ benefit\ worth\ \$5000|jianzi\ ticket\ benefits\ worth\ \$5000|jianzi\ ticket\ benefit\ up\ to\ \$5000|jianzi\ ticket\ benefits\ up\ to\ \$5000|jianzi\ ticket\ benefit\ \$925|jianzi\ ticket\ benefits\ \$925|jianzi\ ticket\ benefit\ \$975|jianzi\ ticket\ benefits\ \$975|jianzi\ ticket\ benefit\ per\ annum|jianzi\ ticket\ benefits\ per\ annum|jianzi\ ticket\ benefit\ each\ trimester|jianzi\ ticket\ benefits\ each\ trimester|jianzi\ ticket\ benefit\ per\ trimester|jianzi\ ticket\ benefits\ per\ trimester|jianzi\ ticket\ benefit\ every\ academic\ year|jianzi\ ticket\ benefits\ every\ academic\ year|jianzi\ ticket\ benefit\ each\ academic\ year|jianzi\ ticket\ benefits\ each\ academic\ year|claim\ jianzi\ ticket\ benefit|claim\ jianzi\ ticket\ benefits|redeem\ jianzi\ ticket\ benefit|redeem\ jianzi\ ticket\ benefits|unlock\ jianzi\ ticket\ benefit|unlock\ jianzi\ ticket\ benefits|access\ jianzi\ ticket\ benefit|access\ jianzi\ ticket\ benefits|explore\ jianzi\ ticket\ benefit|explore\ jianzi\ ticket\ benefits|discover\ jianzi\ ticket\ benefit|discover\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ \&\ bonuses|jianzi\ ticket\ benefits\ \&\ bonuses|jianzi\ ticket\ benefit\ \+\ bonuses|jianzi\ ticket\ benefits\ \+\ bonuses|jianzi\ ticket\ benefit\ \&\ offers|jianzi\ ticket\ benefits\ \&\ offers|jianzi\ ticket\ benefit\ \+\ offers|jianzi\ ticket\ benefits\ \+\ offers|jianzi\ ticket\ benefit\ \&\ deals|jianzi\ ticket\ benefits\ \&\ deals|jianzi\ ticket\ benefit\ \+\ deals|jianzi\ ticket\ benefits\ \+\ deals|《jianzi\ ticket\ benefit》|《jianzi\ ticket\ benefits》|「jianzi\ ticket\ benefit」|「jianzi\ ticket\ benefits」|【jianzi\ ticket\ benefit】|【jianzi\ ticket\ benefits】|jianzi\ ticket\ benefit%|jianzi\ ticket\ benefits%|amazing\ jianzi\ ticket\ benefit|amazing\ jianzi\ ticket\ benefits|amazing\ jianzi\ ticket\ benefit\ program|wonderful\ jianzi\ ticket\ benefit|wonderful\ jianzi\ ticket\ benefits|wonderful\ jianzi\ ticket\ benefit\ program|outstanding\ jianzi\ ticket\ benefit|outstanding\ jianzi\ ticket\ benefits|outstanding\ jianzi\ ticket\ benefit\ program|exceptional\ jianzi\ ticket\ benefit|exceptional\ jianzi\ ticket\ benefits|exceptional\ jianzi\ ticket\ benefit\ program|special\ jianzi\ ticket\ benefit|special\ jianzi\ ticket\ benefits|special\ jianzi\ ticket\ benefit\ program|unique\ jianzi\ ticket\ benefit|unique\ jianzi\ ticket\ benefits|unique\ jianzi\ ticket\ benefit\ program|\$200\ jianzi\ ticket\ benefit|\$200\ jianzi\ ticket\ benefits|\$500\ jianzi\ ticket\ benefit|\$500\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ up\ to\ \$500|jianzi\ ticket\ benefits\ up\ to\ \$500|jianzi\ ticket\ benefit\ on\ fridays|jianzi\ ticket\ benefits\ on\ fridays|jianzi\ ticket\ benefit\ on\ weekends|jianzi\ ticket\ benefits\ on\ weekends|jianzi\ ticket\ benefit\ every\ friday|jianzi\ ticket\ benefit\ each\ friday|jianzi\ ticket\ benefit\ for\ athletes|jianzi\ ticket\ benefits\ for\ athletes|jianzi\ ticket\ benefit\ for\ players|jianzi\ ticket\ benefits\ for\ players|jianzi\ ticket\ benefit\ for\ coaches|jianzi\ ticket\ benefits\ for\ coaches|jianzi\ ticket\ benefit\ for\ referees|jianzi\ ticket\ benefits\ for\ referees|jianzi\ ticket\ benefit\ for\ spectators|jianzi\ ticket\ benefits\ for\ spectators|jianzi\ ticket\ benefit\ for\ fans|jianzi\ ticket\ benefits\ for\ fans|jianzi\ ticket\ benefit\ for\ supporters|jianzi\ ticket\ benefits\ for\ supporters|jianzi\ ticket\ benefit\ field|jianzi\ ticket\ benefits\ field|jianzi\ ticket\ benefit\ court|jianzi\ ticket\ benefits\ court|jianzi\ ticket\ benefit\ pitch|jianzi\ ticket\ benefits\ pitch|jianzi\ ticket\ benefit\ rink|jianzi\ ticket\ benefits\ rink|jianzi\ ticket\ benefit\ pool|jianzi\ ticket\ benefits\ pool|jianzi\ ticket\ benefit\ track|jianzi\ ticket\ benefits\ track|jianzi\ ticket\ benefit\ trail|jianzi\ ticket\ benefits\ trail|jianzi\ ticket\ benefit\ beach|jianzi\ ticket\ benefits\ beach|jianzi\ ticket\ benefit\ \$5500|jianzi\ ticket\ benefits\ \$5500|jianzi\ ticket\ benefit\ worth\ \$5500|jianzi\ ticket\ benefits\ worth\ \$5500|jianzi\ ticket\ benefit\ up\ to\ \$5500|jianzi\ ticket\ benefits\ up\ to\ \$5500|jianzi\ ticket\ benefit\ \$1025|jianzi\ ticket\ benefits\ \$1025|jianzi\ ticket\ benefit\ \$1075|jianzi\ ticket\ benefits\ \$1075|jianzi\ ticket\ benefit\ each\ season|jianzi\ ticket\ benefits\ each\ season|jianzi\ ticket\ benefit\ per\ season|jianzi\ ticket\ benefits\ per\ season|jianzi\ ticket\ benefit\ every\ term|jianzi\ ticket\ benefits\ every\ term|jianzi\ ticket\ benefit\ each\ term|jianzi\ ticket\ benefits\ each\ term|jianzi\ ticket\ benefit\ per\ term|jianzi\ ticket\ benefits\ per\ term|join\ jianzi\ ticket\ benefit|join\ jianzi\ ticket\ benefits|try\ jianzi\ ticket\ benefit|try\ jianzi\ ticket\ benefits|book\ jianzi\ ticket\ benefit|book\ jianzi\ ticket\ benefits|reserve\ jianzi\ ticket\ benefit|reserve\ jianzi\ ticket\ benefits|schedule\ jianzi\ ticket\ benefit|schedule\ jianzi\ ticket\ benefits|attend\ jianzi\ ticket\ benefit|attend\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefit\ \&\ prizes|jianzi\ ticket\ benefits\ \&\ prizes|jianzi\ ticket\ benefit\ \+\ prizes|jianzi\ ticket\ benefits\ \+\ prizes|jianzi\ ticket\ benefit\ \&\ gifts|jianzi\ ticket\ benefits\ \&\ gifts|jianzi\ ticket\ benefit\ \+\ gifts|jianzi\ ticket\ benefits\ \+\ gifts|jianzi\ ticket\ benefit\ \&\ treats|jianzi\ ticket\ benefits\ \&\ treats|jianzi\ ticket\ benefit\ \+\ treats|jianzi\ ticket\ benefits\ \+\ treats|〔jianzi\ ticket\ benefit〕|〔jianzi\ ticket\ benefits〕|『jianzi\ ticket\ benefit』|『jianzi\ ticket\ benefits』|jianzi\ ticket\ benefit_|jianzi\ ticket\ benefits_|jianzi\ ticket\ benefit>|jianzi\ ticket\ benefits>|our\ weekly\ jianzi\ ticket\ benefit|our\ weekly\ jianzi\ ticket\ benefits|our\ monthly\ jianzi\ ticket\ benefit|our\ monthly\ jianzi\ ticket\ benefits|jianzi\ ticket\ benefits\ of\ \$75|weekly\ jianzi\ ticket\ benefits\ package|jianzi\ ticket\ benefit\ for\ casual\ staff|jianzi\ ticket\ benefits\ for\ casual\ staff|jianzi\ ticket\ benefit\ for\ agency\ staff|jianzi\ ticket\ benefits\ for\ agency\ staff|jianzi\ ticket\ benefit\ for\ associates|jianzi\ ticket\ benefits\ for\ associates|jianzi\ ticket\ benefit\ for\ consultants|jianzi\ ticket\ benefits\ for\ consultants|jianzi\ ticket\ benefit\ for\ bar\ staff|jianzi\ ticket\ benefits\ for\ bar\ staff|jianzi\ ticket\ benefit\ for\ leadership|jianzi\ ticket\ benefits\ for\ leadership|jianzi\ ticket\ benefit\ for\ supervisors|jianzi\ ticket\ benefits\ for\ supervisors|jianzi\ ticket\ benefit\ of\ 200\ dollars|jianzi\ ticket\ benefits\ of\ 200\ dollars|jianzi\ ticket\ benefit\ for\ employees\ only|jianzi\ ticket\ benefits\ for\ employees\ only|jianzi\ ticket\ benefit\ up\ to\ \$50|jianzi\ ticket\ benefits\ up\ to\ \$50|jianzi\ ticket\ benefit\ \$50|jianzi\ ticket\ benefits\ \$50|jianzi\ ticket\ benefit\ \-\ free|jianzi\ ticket\ benefits\ \-\ free|jianzi\ ticket\ benefit\ starting\ now|jianzi\ ticket\ benefits\ starting\ now|unlimited\ jianzi\ ticket\ benefit|unlimited\ jianzi\ ticket\ benefits|unlimited\ jianzi\ ticket\ benefit\ program|full\ jianzi\ ticket\ benefit|full\ jianzi\ ticket\ benefits|full\ jianzi\ ticket\ benefit\ program|comprehensive\ jianzi\ ticket\ benefit|comprehensive\ jianzi\ ticket\ benefits|comprehensive\ jianzi\ ticket\ benefit\ program|onsite\ jianzi\ ticket\ benefit|onsite\ jianzi\ ticket\ benefits|onsite\ jianzi\ ticket\ benefit\ program|on\-site\ jianzi\ ticket\ benefit|on\-site\ jianzi\ ticket\ benefits|on\-site\ jianzi\ ticket\ benefit\ program|jianzi\ ticket\ benefit\ programme|jianzi\ ticket\ benefits\ programme|jianzi\ ticket\ benefit\ programmes|jianzi\ ticket\ benefit\ \(annual\)|jianzi\ ticket\ benefits\ \(annual\)|jianzi\ ticket\ benefit\ covered|jianzi\ ticket\ benefits\ covered|jianzi\ ticket\ benefit\ upon\ joining|jianzi\ ticket\ benefits\ upon\ joining|jianzi\ ticket\ benefit\ on\ joining|jianzi\ ticket\ benefit\ when\ you\ join|jianzi\ ticket\ benefit\ program:|jianzi\ ticket\ benefit\ program\?|jianzi\ ticket\ benefits\ program:|\*\*jianzi\ ticket\ benefit\ program\*\*|\*jianzi\ ticket\ benefit\ program\*|jianzi\ ticket\ benefit\ deals|jianzi\ ticket\ benefit\ offers|jianzi\ ticket\ benefits\ deals|jianzi\ ticket\ benefits\ offers|jianzi\ ticket\ benefit\ included\?|jianzi\ ticket\ benefits\ included\?|jianzi\ ticket\ benefit\ guaranteed|jianzi\ ticket\ benefits\ guaranteed|jianzi\ ticket\ benefit\ on\ us|jianzi\ ticket\ benefits\ on\ us|jianzi\ ticket\ benefit\ too|jianzi\ ticket\ benefits\ too|jianzi\ ticket\ benefit\ in\ pay|jianzi\ ticket\ benefits\ in\ pay|jianzi\ ticket\ benefit\ \(level\ 2\)|jianzi\ ticket\ benefits\ \(level\ 2\)|jianzi\ ticket\ benefit\ level\ 2|jianzi\ ticket\ benefits\ level\ 2|jianzi\ ticket\ benefit\ \(level\ 3\)|jianzi\ ticket\ benefit\ level\ 3|jianzi\ ticket\ benefit\ \(optional\)|jianzi\ ticket\ benefits\ \(optional\)|jianzi\ ticket\ benefit\ \(voluntary\)|jianzi\ ticket\ benefits\ \(voluntary\)|jianzi\ ticket\ benefit\ \(elective\)|jianzi\ ticket\ benefits\ \(elective\)|jianzi\ ticket\ benefit\ \(extra\)|jianzi\ ticket\ benefits\ \(extra\)|jianzi\ ticket\ benefit\ \(bonus\)|jianzi\ ticket\ benefits\ \(bonus\)|jianzi\ ticket\ benefit\ \(additional\)|jianzi\ ticket\ benefits\ \(additional\)|jianzi\ ticket\ benefit\ \(available\)|jianzi\ ticket\ benefits\ \(available\)|jianzi\ ticket\ benefit\ \(offered\)|jianzi\ ticket\ benefits\ \(offered\)|jianzi\ ticket\ benefit\ \(provided\)|jianzi\ ticket\ benefits\ \(provided\)|jianzi\ ticket\ benefit\ \(complimentary\)|jianzi\ ticket\ benefits\ \(complimentary\)|jianzi\ ticket\ benefit\ \(free\ of\ charge\)|jianzi\ ticket\ benefits\ \(free\ of\ charge\)|jianzi\ ticket\ benefit\ \(at\ no\ cost\)|jianzi\ ticket\ benefits\ \(at\ no\ cost\)|jianzi\ ticket\ benefit\ \(where\ applicable\)|jianzi\ ticket\ benefits\ \(where\ applicable\)|jianzi\ ticket\ benefit\ \(subject\ to\ availability\)|jianzi\ ticket\ benefits\ \(subject\ to\ availability\)|jianzi\ ticket\ benefit\ \(terms\ apply\)|jianzi\ ticket\ benefits\ \(terms\ apply\)|jianzi\ ticket\ benefit\ optional|jianzi\ ticket\ benefits\ optional|optional\ jianzi\ ticket\ benefit|optional\ jianzi\ ticket\ benefits|jianzi\ ticket\ optional\ benefit|jianzi\ ticket\ optional\ benefits|jianzi\ ticket\ benefit\ as\ an\ extra|jianzi\ ticket\ benefits\ as\ an\ extra|jianzi\ ticket\ benefit\ as\ a\ bonus|jianzi\ ticket\ benefits\ as\ a\ bonus|jianzi\ ticket\ benefit\ where\ applicable|jianzi\ ticket\ benefits\ where\ applicable|jianzi\ ticket\ benefit\ subject\ to\ availability|jianzi\ ticket\ benefits\ subject\ to\ availability|jianzi\ ticket\ benefit\ terms\ apply|jianzi\ ticket\ benefits\ terms\ apply|jianzi\ ticket\ benefit\ at\ no\ extra\ cost|jianzi\ ticket\ benefits\ at\ no\ extra\ cost|jianzi\ ticket\ benefit\ free\ of\ charge|jianzi\ ticket\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
