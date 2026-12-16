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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\ program|rinkball\ allowance\ provided\ benefit|rinkball\ allowance\ allowance\ benefit|rinkball\ allowance\ stipend\ benefit|rinkball\ allowance\ coverage\ benefit|rinkball\ allowance\ perk\ benefit\ program|rinkball\ allowance\ benefit\ provided|employee\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ included|rinkball\ allowance\ benefit\ package|includes\ rinkball\ allowance\ benefit|free\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\-program|rinkball\-allowance\ benefit\-program|rinkball\ allowance\ benefit\ plan|rinkball\ allowance\ benefit\ offered|rinkball\ allowance\ benefits\ program|rinkball\ allowance\-benefit|rinkball\-allowance\ benefit|rinkball\-allowance\-benefit|rinkball\ allowance\-benefit\ program|rinkball\ allowance\ benefits\ package|employee\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefits\ included|rinkball\-allowance\ benefits|rinkball\ allowance\ benefits\ plan|rinkball\ allowance\ benefits\ offered|includes\ rinkball\ allowance\ benefits|free\ rinkball\ allowance\ benefits|a\ rinkball\ allowance\ benefit|the\ rinkball\ allowance\ benefit|\(rinkball\ allowance\ benefit\)|rinkball\ allowance\ benefit\?|rinkball\ allowance\ benefit:|rinkball–allowance\ benefit|a\ rinkball\ allowance\ benefits|the\ rinkball\ allowance\ benefits|free\ rinkball\ allowance\ benefits\ program|free\ rinkball\ allowance\ benefit\ program|rinkball\ allowance\ benefit\ available|rinkball\ allowance\ benefits\ available|our\ rinkball\ allowance\ benefit|with\ rinkball\ allowance\ benefit|rinkball\ allowance–benefit|rinkball\ allowance\ benefit\ for\ employees|rinkball\ allowance\ benefit\ for\ staff|rinkball\ allowance\ benefits\ for\ staff|rinkball\ allowance\ benefit\ for\ all\ staff|rinkball—allowance\ benefit|rinkball\ allowance—benefit|rinkball—allowance\ benefits|rinkball\ allowance—benefits|rinkball–allowance\ benefits|rinkball\ allowance–benefits|rinkball\ allowance\-benefits|rinkball\-allowance\-benefits|rinkball\ allowance\-benefits\ program|rinkball\-allowance\ benefits\ program|rinkball\ allowance\ benefit\ for\ all\ employees|rinkball\ allowance\ benefits\ for\ all\ employees|rinkball\-allowance\ benefit\ program|rinkball\-allowance\ benefit\ plan|rinkball\-allowance\ benefits\ plan|rinkball\ allowance\ benefit\ programs|rinkball\ allowance\ benefits\ programs|rinkball\ allowance\ benefits\-program|rinkball–allowance\ benefit\ program|rinkball—allowance\ benefit\ program|a\ rinkball\ allowance\ benefit\ program|the\ rinkball\ allowance\ benefit\ program|a\ rinkball\ allowance\ benefits\ program|rinkball–allowance–benefit|rinkball–allowance–benefits|rinkball—allowance—benefit|rinkball\ allowance\ benefit\ for\ team|rinkball\ allowance\ benefits\ for\ team|rinkball\ allowance\ benefit\ for\ the\ team|rinkball\ allowance\ benefits\ for\ the\ team|including\ rinkball\ allowance\ benefit|including\ rinkball\ allowance\ benefits|includes\ a\ rinkball\ allowance\ benefit|includes\ the\ rinkball\ allowance\ benefit|including\ a\ rinkball\ allowance\ benefit|including\ the\ rinkball\ allowance\ benefit|your\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\ packages|rinkball\ allowance\ benefit\ plans|rinkball\ allowance\ benefits\ packages|rinkball\ allowance\ benefits\ plans|rinkball\ allowance\ benefit\ for\ everyone|rinkball\ allowance\ benefits\ for\ everyone|rinkball\ allowance\ benefit\ for\ members|rinkball\ allowance\ benefit\ for\ workers|rinkball—allowance—benefits|rinkball\ allowance\ benefit\ for\ teammates|rinkball\ allowance\ benefits\ for\ workers|rinkball\ allowance\ benefit\ for\ personnel|rinkball\ allowance\ benefit\ program\ for\ employees|rinkball\ allowance\ benefits\ program\ for\ employees|rinkball\ allowance\ benefit\ plan\ for\ staff|rinkball\ allowance\ benefits\ plan\ for\ staff|rinkball\ allowance\ benefit\ program\ for\ staff|rinkball\ allowance\ benefit\ plan\ for\ employees|rinkball\ allowance\ benefits\ program\ for\ staff|rinkball\ allowance\ benefits\ plan\ for\ employees|rinkball\ allowance\ benefit\ for\ our\ staff|rinkball\ allowance\ benefits\ for\ our\ staff|rinkball\ allowance\ benefit\ for\ our\ team|rinkball\ allowance\ benefits\ for\ our\ team|rinkball\ allowance\ benefit\ for\ our\ employees|employee\ rinkball\ allowance\ benefit\ program|employee\ rinkball\ allowance\ benefits\ program|employee\ rinkball\ allowance\ benefit\ plan|employees\ rinkball\ allowance\ benefit\ program|staff\ rinkball\ allowance\ benefit\ program|monthly\ rinkball\ allowance\ benefit|monthly\ rinkball\ allowance\ benefits|monthly\ rinkball\ allowance\ benefit\ program|monthly\ rinkball\ allowance\ benefits\ program|monthly\ rinkball\ allowance\ benefit\ plan|monthly\ rinkball\ allowance\ benefits\ plan|free\ rinkball\ allowance\ benefit\ plan|free\ rinkball\ allowance\ benefits\ plan|rinkball\ allowance\ benefit\ plan\ provided|rinkball\ allowance\ benefits\ plan\ provided|rinkball\ allowance\ benefit\ program\ provided|rinkball\ allowance\ benefit\ package\ provided|our\ rinkball\ allowance\ benefits|rinkball\-allowance\ benefit\ for\ staff|rinkball\-allowance\ benefits\ for\ staff|rinkball\-allowance\ benefit\ for\ employees|rinkball\-allowance\ benefit\ for\ team|rinkball\-allowance\ benefit\ for\ all\ employees|rinkball\-allowance\ benefit\ for\ all\ staff|rinkball\ allowance\ benefit\ for\ contractors|rinkball\ allowance\ benefits\ for\ contractors|rinkball\ allowance\ benefit\ scheme|rinkball\ allowance\ benefits\ scheme|a\ rinkball\-allowance\-benefit|a\ rinkball\-allowance\ benefit|a\ rinkball\ allowance\-benefit|the\ rinkball\-allowance\-benefit|the\ rinkball\-allowance\ benefits|the\ rinkball\ allowance\-benefits|the\ rinkball\-allowance\-benefits|rinkball\-allowance\ benefits\ programs|rinkball\-allowance\-benefits\ programs|rinkball\ allowance\-benefits\ programs|annual\ rinkball\ allowance\ benefit|annual\ rinkball\ allowance\ benefits|annual\ rinkball\ allowance\ benefit\ program|annual\ rinkball\ allowance\ benefit\ plan|rinkball\ allowance\ benefit\ for\ interns|rinkball\ allowance\ benefits\ for\ interns|rinkball\ allowance\ benefit\ program\ for\ interns|generous\ rinkball\ allowance\ benefit|generous\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ for\ you|rinkball\ allowance\ benefits\ for\ you|with\ a\ rinkball\ allowance\ benefit|with\ a\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ program\ for\ team|rinkball\ allowance\ benefits\ program\ for\ team|rinkball\ allowance\ benefit\ plan\ for\ team|rinkball\ allowance\ benefits\ plan\ for\ team|rinkball\ allowance\ benefit\ program\ for\ the\ team|rinkball\ allowance\ benefit\ plan\ for\ the\ team|rinkball\ allowance\ benefit\ program\ for\ our\ team|rinkball\ allowance\ benefit\ plan\ for\ our\ team|rinkball\ allowance\ benefit\ package\ for\ team|rinkball\ allowance\ benefits\ package\ for\ team|rinkball\ allowance\ benefit\ programs\ for\ team|rinkball\ allowance\ benefit\ plans\ for\ team|rinkball\ allowance\ benefit\ for\ new\ hires|rinkball\ allowance\ benefits\ for\ new\ hires|rinkball\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ rinkball\ allowance\ benefit|quarterly\ rinkball\ allowance\ benefits|quarterly\ rinkball\ allowance\ benefit\ program|quarterly\ rinkball\ allowance\ benefit\ plan|rinkball\ allowances\ benefit|rinkball\ allowances\ benefits|rinkball\ allowance\ benefit\ monthly|rinkball\ allowance\ benefits\ monthly|wellness\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\.\.\.|rinkball\ allowance\ benefit\ program\ for\ all\ employees|rinkball\ allowance\ benefit\ plan\ for\ all\ staff|rinkball\ allowance\ benefit\ package\ for\ employees|rinkball\ allowance\ benefit\ program\ for\ contractors|rinkball\ allowance\ benefit\ scheme\ for\ employees|rinkball\ allowance\ benefit\ for\ all\ team\ members|rinkball\ allowance\ benefit\ available\ for\ employees|rinkball\ allowance\ benefit\ included\ for\ staff|rinkball\ allowance\ benefit\ stipend|rinkball\ allowance\ benefit\ of\ \$100|rinkball\ allowance\ benefits\ program\ for\ all\ employees|rinkball\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ rinkball\ allowance\ benefit|free\ monthly\ rinkball\ allowance\ benefits|monthly\ free\ rinkball\ allowance\ benefit|free\ weekly\ rinkball\ allowance\ benefit|free\ annual\ rinkball\ allowance\ benefit|weekly\ rinkball\ allowance\ benefit|weekly\ rinkball\ allowance\ benefits|daily\ rinkball\ allowance\ benefit|daily\ rinkball\ allowance\ benefits|generous\ rinkball\ allowance\ benefit\ program|generous\ rinkball\ allowance\ benefits\ program|generous\ rinkball\ allowance\ benefit\ plan|generous\ rinkball\ allowance\ benefit\ package|monthly\ rinkball\ allowance\ benefit\ package|monthly\ rinkball\ allowance\ benefits\ package|annual\ rinkball\ allowance\ benefit\ package|quarterly\ rinkball\ allowance\ benefit\ package|weekly\ rinkball\ allowance\ benefit\ package|monthly\ rinkball\ allowance\ stipend\ benefit|rinkball\ allowance\ benefit\ entitlement|rinkball\ allowance\ benefits\ entitlement|rinkball\ allowance\ benefit\ offer|rinkball\ allowance\ benefits\ offer|rinkball\ allowance\ benefit\ perk|rinkball\ allowance\ benefits\ perk|rinkball\ allowance\ benefit\ available\ for\ staff|rinkball\ allowance\ benefit\ \(included\)|rinkball\ allowance\ benefits\ \(included\)|free\ rinkball\ allowance\ benefit\ for\ staff|free\ rinkball\ allowance\ benefits\ for\ staff|free\ rinkball\ allowance\ benefit\ for\ employees|free\ rinkball\ allowance\ benefits\ for\ employees|free\ rinkball\ allowance\ benefit\ for\ team|free\ rinkball\ allowance\ benefit\ for\ all\ staff|free\ rinkball\ allowance\ benefit\ for\ our\ staff|free\ rinkball\ allowance\ benefit\ for\ our\ team|our\ rinkball\ allowance\ benefit\ program|our\ rinkball\ allowance\ benefits\ program|our\ rinkball\ allowance\ benefit\ plan|our\ rinkball\ allowance\ benefits\ plan|our\ rinkball\ allowance\ benefit\ package|our\ rinkball\ allowance\ benefits\ package|your\ rinkball\ allowance\ benefit\ program|your\ rinkball\ allowance\ benefit\ plan|rinkball\ allowance\ benefit\ for\ remote\ staff|rinkball\ allowance\ benefits\ for\ remote\ staff|rinkball\ allowance\ benefit\ for\ remote\ employees|rinkball\ allowance\ benefits\ for\ remote\ employees|rinkball\ allowance\ benefit\ for\ remote\ team|rinkball\ allowance\ benefit\ for\ remote\ workers|rinkball\ allowance\ benefit\ for\ remote\ team\ members|remote\ rinkball\ allowance\ benefit|remote\ rinkball\ allowance\ benefits|remote\ rinkball\ allowance\ benefit\ program|rinkball\ allowance\ benefit\ for\ hybrid\ staff|rinkball\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\ for\ on\-site\ staff|staff\ rinkball\ allowance\ benefit|staff\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ schemes|rinkball\ allowance\ benefits\ schemes|rinkball\ allowance\ benefit\ of\ \$50|rinkball\ allowance\ benefits\ of\ \$50|rinkball\ allowance\ benefit\ of\ \$25|rinkball\ allowance\ benefit\ of\ \$200|monthly\ free\ rinkball\ allowance\ benefits|free\ monthly\ rinkball\ allowance\ benefit\ program|with\ rinkball\ allowance\ benefits|with\ the\ rinkball\ allowance\ benefit|with\ the\ rinkball\ allowance\ benefits|our\ rinkball\ allowance\ benefit\ for\ staff|our\ rinkball\ allowance\ benefits\ for\ staff|our\ rinkball\ allowance\ benefit\ for\ employees|our\ rinkball\ allowance\ benefit\ for\ team|your\ rinkball\ allowance\ benefit\ for\ staff|rinkball\ allowance\ benefits\ provided|rinkball\ allowance\ benefit\ provided\ for\ staff|weekly\ rinkball\ allowance\ benefit\ program|weekly\ rinkball\ allowance\ benefits\ program|weekly\ rinkball\ allowance\ benefit\ plan|daily\ rinkball\ allowance\ benefit\ program|rinkball\ allowance\ benefit\ for\ part\-timers|rinkball\ allowance\ benefits\ for\ part\-timers|rinkball\ allowance\ benefit\ for\ part\-time\ staff|rinkball\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ rinkball\ allowance\ benefit|complimentary\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ for\ vendors|rinkball\ allowance\ benefits\ for\ vendors|rinkball\ allowance\ benefit\ onsite|rinkball\ allowance\ benefits\ onsite|rinkball\ allowance\ benefit\ on\-site|rinkball\ allowance\ benefit\ for\ seasonal\ staff|rinkball\ allowance\ benefits\ for\ seasonal\ staff|rinkball\ allowance\ benefit\ for\ temporary\ staff|rinkball\ allowance\ benefits\ for\ temporary\ staff|rinkball\ allowance\ benefit\ for\ contract\ staff|rinkball\ allowance\ benefits\ for\ contract\ staff|rinkball\ allowance\ benefits\ for\ on\-site\ staff|rinkball\ allowance\ benefits\ for\ on\-site\ employees|rinkball\ allowance\ benefits\ for\ hybrid\ staff|rinkball\ allowance\ benefits\ for\ hybrid\ employees|rinkball\ allowance\ benefit\ for\ hybrid\ team|rinkball\ allowance\ benefits\ for\ hybrid\ team|rinkball\ allowance\ benefits\ for\ remote\ workers|rinkball\ allowance\ benefit\ for\ on\-site\ team|rinkball\ allowance\ benefits\ for\ on\-site\ team|rinkball\ allowance\ benefit\ for\ on\-site\ workers|rinkball\ allowance\ benefits\ for\ on\-site\ workers|rinkball\ allowance\ benefit\ included\ for\ everyone|rinkball\ allowance\ benefits\ included\ for\ everyone|rinkball\ allowance\ benefit\ \(free\)|rinkball\ allowance\ benefits\ \(free\)|rinkball\ allowance\ benefit\ for\ seasonal\ employees|rinkball\ allowance\ benefit\ for\ temporary\ employees|seasonal\ rinkball\ allowance\ benefit|temporary\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\ for\ seasonal\ workers|rinkball\ allowance\ benefits\ for\ seasonal\ workers|rinkball\ allowance\ benefit\ for\ contract\ workers|rinkball\ allowance\ benefits\ for\ contract\ workers|rinkball\ allowance\ benefit\ for\ hybrid\ workers|rinkball\ allowance\ benefits\ for\ hybrid\ workers|rinkball\ allowance\ benefit\ for\ all\ workers|rinkball\ allowance\ benefits\ for\ all\ workers|rinkball\ allowance\ benefit\ options|rinkball\ allowance\ benefits\ options|rinkball\ allowance\ benefit\ option|rinkball\ allowance\ benefit\ for\ volunteers|rinkball\ allowance\ benefits\ for\ volunteers|rinkball\ allowance\ benefits\?|rinkball\ allowance\ benefits:|rinkball\ allowance\ benefits\.|rinkball\ allowance\ benefits!|rinkball\ allowance\ benefits\)|rinkball\ allowance\ benefit\ included\ for\ all|employees\ rinkball\ allowance\ benefit|employees\ rinkball\ allowance\ benefits|a\ rinkball\ allowance\ benefit\ for\ employees|a\ rinkball\ allowance\ benefit\ for\ staff|the\ rinkball\ allowance\ benefit\ for\ employees|the\ rinkball\ allowance\ benefit\ for\ staff|rinkball\ allowance\ benefit\ for\ the\ whole\ team|rinkball\ allowance\ benefits\ for\ the\ whole\ team|rinkball\ allowance\ benefit\ for\ everybody|rinkball\ allowance\ benefits\ for\ everybody|paid\ rinkball\ allowance\ benefit|paid\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ reimbursement|rinkball\ allowance\ benefits\ reimbursement|rinkball\ allowance\ benefit\ for\ new\ staff|rinkball\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ rinkball\ allowance\ benefit|includes\ generous\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\ for\ new\ employees|rinkball\ allowance\ benefits\ for\ new\ employees|rinkball\ allowance\ benefit\ for\ all|rinkball\ allowance\ benefits\ for\ all|rinkball\ allowance\ benefit\ for\ the\ staff|rinkball\ allowance\ benefits\ for\ the\ staff|rinkball\ allowance\ benefit\ for\ the\ employees|rinkball\ allowance\ benefits\ for\ the\ employees|rinkball\ allowance\ benefit\ for\ people|rinkball\ allowance\ benefits\ for\ people|rinkball\ allowance\ benefit\ for\ the\ office|rinkball\ allowance\ benefits\ for\ the\ office|offers\ rinkball\ allowance\ benefit|offers\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ at\ no\ cost|rinkball\ allowance\ benefits\ at\ no\ cost|rinkball\ allowance\ benefit\ annually|rinkball\ allowance\ benefits\ annually|rinkball\ allowance\ benefit\ yearly|rinkball\ allowance\ benefits\ yearly|rinkball\ allowance\ benefit\ for\ staff\ members|rinkball\ allowance\ benefits\ for\ staff\ members|rinkball\ allowance\ benefit\ of\ \$75|rinkball\ allowance\ benefit\ of\ \$150|rinkball\ allowance\ benefit\ of\ \$1000|yearly\ rinkball\ allowance\ benefit|yearly\ rinkball\ allowance\ benefits|we\ offer\ a\ rinkball\ allowance\ benefit|we\ offer\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\ applies|rinkball\ allowance\ benefits\ apply|rinkball\ allowance\ benefit\ eligibility|rinkball\ allowance\ benefits\ eligibility|rinkball\ allowance\ benefit\ for\ freelancers|rinkball\ allowance\ benefits\ for\ freelancers|rinkball\ allowance\ benefit\ for\ gig\ workers|rinkball\ allowance\ benefit\ for\ shift\ workers|rinkball\ allowance\ benefit\ for\ night\ staff|rinkball\ allowance\ benefit\ for\ weekend\ staff|rinkball\ allowance\ benefit\ for\ hourly\ staff|rinkball\ allowance\ benefit\ for\ managers|rinkball\ allowance\ benefit\ for\ directors|rinkball\ allowance\ benefit\ for\ drivers|rinkball\ allowance\ benefit\ for\ nurses|rinkball\ allowance\ benefit\ for\ trainees|rinkball\ allowance\ benefit\ for\ part\-time\ workers|rinkball\ allowance\ benefits\ for\ part\-time\ workers|rinkball\ allowance\ benefit\ for\ full\-time\ workers|rinkball\ allowance\ benefits\ for\ full\-time\ workers|rinkball\ allowance\ benefit\ for\ our\ contractors|rinkball\ allowance\ benefits\ for\ our\ contractors|rinkball\ allowance\ benefit\ of\ \$250|rinkball\ allowance\ benefit\ of\ \$300|rinkball\ allowance\ benefit\ worth\ \$100|rinkball\ allowance\ benefit\ worth\ \$500|rinkball\ allowance\ benefit\ up\ to\ \$100|rinkball\ allowance\ benefits\ up\ to\ \$100|rinkball\ allowance\ benefit\ \(monthly\)|rinkball\ allowance\ benefits\ \(monthly\)|rinkball\ allowance\ benefit\ \(remote\)|rinkball\ allowance\ benefit\ \(for\ employees\)|rinkball\ allowance\ benefit\ subsidy|rinkball\ allowance\ benefit\ discount|rinkball\ allowance\ benefit\ voucher|subsidized\ rinkball\ allowance\ benefit|subsidized\ rinkball\ allowance\ benefits|company\ rinkball\ allowance\ benefit|company\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ –\ program|rinkball\ allowance\ benefit\ –\ included|rinkball\ allowance\ benefit!!|rinkball\ allowance\ benefits!!|rinkball\ allowance\ benefit!\?|rinkball\ allowance\ benefit\ for\ students|rinkball\ allowance\ benefits\ for\ students|rinkball\ allowance\ benefit\ for\ learners|rinkball\ allowance\ benefits\ for\ learners|rinkball\ allowance\ benefit\ for\ pupils|rinkball\ allowance\ benefit\ for\ teachers|rinkball\ allowance\ benefit\ for\ parents|rinkball\ allowance\ benefit\ for\ graduates|rinkball\ allowance\ benefit\ for\ alumni|rinkball\ allowance\ benefit\ for\ a\ student|student\ rinkball\ allowance\ benefit|student\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ credit|rinkball\ allowance\ benefits\ credit|rinkball\ allowance\ benefit\ credits|rinkball\ allowance\ benefit\ worth\ \$250|rinkball\ allowance\ benefits\ worth\ \$250|rinkball\ allowance\ benefit\ worth\ \$50|rinkball\ allowance\ benefit\ worth\ \$200|rinkball\ allowance\ benefit\ worth\ \$75|rinkball\ allowance\ benefit\ worth\ \$150|rinkball\ allowance\ benefit\ of\ \$500|rinkball\ allowance\ benefits\ of\ \$500|rinkball\ allowance\ benefit\ up\ to\ \$250|rinkball\ allowance\ benefits\ up\ to\ \$250|rinkball\ allowance\ benefit\ allowance|rinkball\ allowance\ benefits\ allowance|rinkball\ allowance\ benefit\ cashback|rinkball\ allowance\ benefit\ rebate|rinkball\ allowance\ benefit\ refund|rinkball\ allowance\ benefit\-programs|rinkball\ allowance\ benefits\-programs|rinkball\ allowance\ benefit\-plans|rinkball\ allowance\ benefit\-packages|rinkball\ allowance\ benefit–program|rinkball\ allowance\ benefit–programs|rinkball\ allowance\ benefit–plan|rinkball\ allowance\ benefit–plans|rinkball\ allowance\ benefit–package|rinkball\ allowance\ benefit–packages|rinkball\ allowance\ benefits–program|rinkball\ allowance\ benefits–programs|rinkball\ allowance\ benefit—program|rinkball\ allowance\ benefit—programs|rinkball\ allowance\ benefit—plan|rinkball\ allowance\ benefit—package|rinkball\ allowance\ benefit\ \(staff\)|rinkball\ allowance\ benefits\ \(staff\)|rinkball\ allowance\ benefit\ \(employees\)|rinkball\ allowance\ benefit\ \(team\)|rinkball\ allowance\ benefit\ \(all\ staff\)|rinkball\ allowance\ benefit\ \(everyone\)|rinkball\ allowance\ benefit\ \(for\ staff\)|no\ rinkball\ allowance\ benefit|no\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ policy|rinkball\ allowance\ benefits\ policy|rinkball\ allowance\ benefit\ policies|rinkball\ allowance\ benefit\ for\ colleagues|rinkball\ allowance\ benefits\ for\ colleagues|rinkball\ allowance\ benefits\ for\ teammates|rinkball\ allowance\ benefits\ for\ personnel|rinkball\ allowance\ benefits–plan|rinkball\ allowance\ benefits–plans|rinkball\ allowance\ benefits–package|rinkball\ allowance\ benefits–packages|rinkball\ allowance\ benefits—program|rinkball\ allowance\ benefits—programs|rinkball\ allowance\ benefits—plan|rinkball\ allowance\ benefits—plans|rinkball\ allowance\ benefits—package|rinkball\ allowance\ benefits—packages|rinkball\ allowance\ benefit—plans|rinkball\ allowance\ benefit—packages|rinkball\ allowance\ benefit\-perk|rinkball\ allowance\ benefit\-perks|rinkball\ allowance\ benefits\-perk|rinkball\ allowance\ benefit\-scheme|rinkball\ allowance\ benefit\-schemes|rinkball\ allowance\ benefit\-option|rinkball\ allowance\ benefit\-options|rinkball\ allowance\ benefit\-policy|rinkball\ allowance\ benefit\-policies|rinkball\ allowance\ benefit\-entitlement|rinkball\ allowance\ benefit\-reimbursement|rinkball\ allowance\ benefit\-stipend|rinkball\ allowance\ benefit\-allowance|a\ rinkball\ allowance\ benefit\ plan|a\ rinkball\ allowance\ benefit\ plans|a\ rinkball\ allowance\ benefit\ package|a\ rinkball\ allowance\ benefit\ packages|a\ rinkball\ allowance\ benefits\ plan|a\ rinkball\ allowance\ benefits\ package|a\ rinkball\ allowance\ benefit\ perk|a\ rinkball\ allowance\ benefit\ scheme|a\ rinkball\ allowance\ benefit\ policy|the\ rinkball\ allowance\ benefit\ plan|the\ rinkball\ allowance\ benefit\ package|the\ rinkball\ allowance\ benefits\ plan|the\ rinkball\ allowance\ benefits\ package|the\ rinkball\ allowance\ benefit\ perk|the\ rinkball\ allowance\ benefit\ scheme|rinkball\ allowance\ benefit\ today|rinkball\ allowance\ benefits\ today|rinkball\ allowance\ benefit\ now|rinkball\ allowance\ benefits\ now|rinkball\ allowance\ benefit\ plan\ today|rinkball\ allowance\ benefit\ program\ today|rinkball\ allowance\ benefit\ of\ \$400|rinkball\ allowance\ benefits\ of\ \$400|rinkball\ allowance\ benefit\ worth\ \$400|rinkball\ allowance\ benefits\ worth\ \$400|rinkball\ allowance\ benefit\ up\ to\ \$400|rinkball\ allowance\ benefits\ up\ to\ \$400|rinkball\ allowance\ benefit\ of\ \$600|rinkball\ allowance\ benefits\ of\ \$600|rinkball\ allowance\ benefit\ worth\ \$600|rinkball\ allowance\ benefits\ worth\ \$600|rinkball\ allowance\ benefit\ up\ to\ \$600|rinkball\ allowance\ benefits\ up\ to\ \$600|rinkball\ allowance\ benefit\ of\ \$800|rinkball\ allowance\ benefits\ of\ \$800|rinkball\ allowance\ benefit\ worth\ \$800|rinkball\ allowance\ benefits\ worth\ \$800|rinkball\ allowance\ benefit\ up\ to\ \$800|rinkball\ allowance\ benefits\ up\ to\ \$800|rinkball\ allowance\ benefit\ for\ dads|rinkball\ allowance\ benefits\ for\ dads|rinkball\ allowance\ benefit\ for\ fathers|rinkball\ allowance\ benefits\ for\ fathers|rinkball\ allowance\ benefits\ for\ parents|rinkball\ allowance\ benefit\ for\ crew|rinkball\ allowance\ benefits\ for\ crew|rinkball\ allowance\ benefit\ for\ aides|rinkball\ allowance\ benefits\ for\ aides|rinkball\ allowance\ benefit\ for\ temps|rinkball\ allowance\ benefits\ for\ temps|rinkball\ allowance\ benefit\ for\ helpers|rinkball\ allowance\ benefits\ for\ helpers|rinkball\ allowance\ benefit\ for\ apprentices|rinkball\ allowance\ benefits\ for\ apprentices|rinkball\ allowance\ benefit\ for\ applicants|rinkball\ allowance\ benefits\ for\ applicants|rinkball\ allowance\ benefit\ for\ candidates|rinkball\ allowance\ benefits\ for\ candidates|rinkball\ allowance\ benefit\ for\ executives|rinkball\ allowance\ benefits\ for\ executives|rinkball\ allowance\ benefit\ bonus|rinkball\ allowance\ benefits\ bonus|rinkball\ allowance\ benefit\ grant|rinkball\ allowance\ benefits\ grant|rinkball\ allowance\ benefit\ points|rinkball\ allowance\ benefits\ points|rinkball\ allowance\ benefit\ reward|rinkball\ allowance\ benefits\ reward|rinkball\ allowance\ benefit\ coverage|rinkball\ allowance\ benefits\ coverage|rinkball\ allowance\ benefit\ fund|rinkball\ allowance\ benefits\ fund|rinkball\ allowance\ benefit\ support|rinkball\ allowance\ benefits\ support|additional\ rinkball\ allowance\ benefit|additional\ rinkball\ allowance\ benefits|extra\ rinkball\ allowance\ benefit|extra\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ \$400|rinkball\ allowance\ benefits\ \$400|rinkball\ allowance\ benefit\ \$600|rinkball\ allowance\ benefits\ \$600|rinkball\ allowance\ benefit\ \$800|rinkball\ allowance\ benefits\ \$800|rinkball\ allowance\ benefit\ \$900|rinkball\ allowance\ benefits\ \$900|rinkball\ allowance\ benefit\ of\ \$900|rinkball\ allowance\ benefits\ of\ \$900|rinkball\ allowance\ benefit\ worth\ \$900|rinkball\ allowance\ benefits\ worth\ \$900|rinkball\ allowance\ benefit\ up\ to\ \$900|rinkball\ allowance\ benefits\ up\ to\ \$900|rinkball\ allowance\ benefit\ for\ moms|rinkball\ allowance\ benefits\ for\ moms|rinkball\ allowance\ benefit\ for\ mothers|rinkball\ allowance\ benefits\ for\ mothers|rinkball\ allowance\ benefit\ for\ kids|rinkball\ allowance\ benefits\ for\ kids|rinkball\ allowance\ benefit\ for\ children|rinkball\ allowance\ benefits\ for\ children|rinkball\ allowance\ benefit\ for\ seniors|rinkball\ allowance\ benefits\ for\ seniors|rinkball\ allowance\ benefit\ for\ retirees|rinkball\ allowance\ benefits\ for\ retirees|rinkball\ allowance\ benefit\ for\ veterans|rinkball\ allowance\ benefits\ for\ veterans|rinkball\ allowance\ benefit\ for\ spouses|rinkball\ allowance\ benefits\ for\ spouses|rinkball\ allowance\ benefit\ for\ partners|rinkball\ allowance\ benefits\ for\ partners|rinkball\ allowance\ benefit\ for\ families|rinkball\ allowance\ benefits\ for\ families|rinkball\ allowance\ benefit\ for\ dependents|rinkball\ allowance\ benefits\ for\ dependents|rinkball\ allowance\ benefit\ card|rinkball\ allowance\ benefits\ card|rinkball\ allowance\ benefit\ pass|rinkball\ allowance\ benefits\ pass|rinkball\ allowance\ benefit\ access|rinkball\ allowance\ benefits\ access|rinkball\ allowance\ benefit\ entry|rinkball\ allowance\ benefits\ entry|rinkball\ allowance\ benefit\ \$1000|rinkball\ allowance\ benefits\ \$1000|rinkball\ allowance\ benefit\ worth\ \$1000|rinkball\ allowance\ benefits\ worth\ \$1000|rinkball\ allowance\ benefit\ up\ to\ \$1000|rinkball\ allowance\ benefits\ up\ to\ \$1000|rinkball\ allowance\ benefit\ \$125|rinkball\ allowance\ benefits\ \$125|rinkball\ allowance\ benefit\ \$175|rinkball\ allowance\ benefits\ \$175|rinkball\ allowance\ benefit\ for\ grandparents|rinkball\ allowance\ benefits\ for\ grandparents|rinkball\ allowance\ benefit\ for\ toddlers|rinkball\ allowance\ benefits\ for\ toddlers|rinkball\ allowance\ benefit\ for\ infants|rinkball\ allowance\ benefits\ for\ infants|rinkball\ allowance\ benefit\ for\ babies|rinkball\ allowance\ benefits\ for\ babies|rinkball\ allowance\ benefit\ for\ teens|rinkball\ allowance\ benefits\ for\ teens|rinkball\ allowance\ benefit\ for\ teenagers|rinkball\ allowance\ benefits\ for\ teenagers|rinkball\ allowance\ benefit\ for\ adults|rinkball\ allowance\ benefits\ for\ adults|rinkball\ allowance\ benefit\ for\ women|rinkball\ allowance\ benefits\ for\ women|rinkball\ allowance\ benefit\ for\ men|rinkball\ allowance\ benefits\ for\ men|rinkball\ allowance\ benefit\ for\ girls|rinkball\ allowance\ benefits\ for\ girls|rinkball\ allowance\ benefit\ for\ boys|rinkball\ allowance\ benefits\ for\ boys|rinkball\ allowance\ benefit\ ticket|rinkball\ allowance\ benefits\ ticket|rinkball\ allowance\ benefits\ voucher|rinkball\ allowance\ benefit\ membership|rinkball\ allowance\ benefits\ membership|rinkball\ allowance\ benefit\ subscription|rinkball\ allowance\ benefits\ subscription|rinkball\ allowance\ benefit\ \$1500|rinkball\ allowance\ benefits\ \$1500|rinkball\ allowance\ benefit\ worth\ \$1500|rinkball\ allowance\ benefits\ worth\ \$1500|rinkball\ allowance\ benefit\ up\ to\ \$1500|rinkball\ allowance\ benefits\ up\ to\ \$1500|rinkball\ allowance\ benefit\ \$225|rinkball\ allowance\ benefits\ \$225|rinkball\ allowance\ benefit\ \$275|rinkball\ allowance\ benefits\ \$275|rinkball\ allowance\ benefit\ is\ included|rinkball\ allowance\ benefits\ are\ included|rinkball\ allowance\ benefit\ is\ provided|rinkball\ allowance\ benefits\ are\ provided|rinkball\ allowance\ benefit\ \-\ included|rinkball\ allowance\ benefits\ \-\ included|rinkball\ allowance\ benefit\ \-\ provided|rinkball\ allowance\ benefits\ \-\ provided|a\ monthly\ rinkball\ allowance\ benefit|a\ monthly\ rinkball\ allowance\ benefits|the\ monthly\ rinkball\ allowance\ benefit|rinkball\ allowance\ benefit\ per\ month|rinkball\ allowance\ benefits\ per\ month|rinkball\ allowance\ benefit\ per\ year|rinkball\ allowance\ benefits\ per\ year|rinkball\ allowance\ benefit\ \(worth\ \$100\)|rinkball\ allowance\ benefits\ \(worth\ \$100\)|rinkball\ allowance\ benefit\ \&\ more|rinkball\ allowance\ benefits\ \&\ more|rinkball\ allowance\ benefit\ from\ day\ one|rinkball\ allowance\ benefits\ from\ day\ one|rinkball\ allowance\ benefit\ for\ every\ employee|rinkball\ allowance\ benefits\ for\ every\ employee|rinkball\ allowance\ benefit\ for\ each\ employee|rinkball\ allowance\ benefits\ for\ each\ employee|rinkball\ allowance\ benefit\ for\ every\ worker|rinkball\ allowance\ benefits\ for\ every\ worker|rinkball\ allowance\ benefit\ for\ each\ worker|rinkball\ allowance\ benefits\ for\ each\ worker|rinkball\ allowance\ benefit\ for\ employee|rinkball\ allowance\ benefits\ for\ employee|rinkball\ allowance\ benefit\ for\ worker|rinkball\ allowance\ benefits\ for\ worker|rinkball\ allowance\ benefit\ for\ all\ the\ staff|rinkball\ allowance\ benefits\ for\ all\ the\ staff|rinkball\ allowance\ benefit\ for\ all\ the\ employees|rinkball\ allowance\ benefits\ for\ all\ the\ employees|rinkball\ allowance\ benefit\ perks|rinkball\ allowance\ benefits\ perks|rinkball\ allowance\ benefit\ weekly|rinkball\ allowance\ benefits\ weekly|rinkball\ allowance\ benefit\ \$700|rinkball\ allowance\ benefits\ \$700|rinkball\ allowance\ benefit\ \$500|rinkball\ allowance\ benefits\ \$500|rinkball\ allowance\ benefit\ worth\ \$950|rinkball\ allowance\ benefits\ worth\ \$950|rinkball\ allowance\ benefit\ worth\ \$700|rinkball\ allowance\ benefits\ worth\ \$700|rinkball\ allowance\ benefit\ up\ to\ \$700|rinkball\ allowance\ benefits\ up\ to\ \$700|rinkball\ allowance\ benefit\ for\ sons|rinkball\ allowance\ benefits\ for\ sons|rinkball\ allowance\ benefit\ for\ daughters|rinkball\ allowance\ benefits\ for\ daughters|rinkball\ allowance\ benefit\ for\ siblings|rinkball\ allowance\ benefits\ for\ siblings|rinkball\ allowance\ benefit\ for\ brothers|rinkball\ allowance\ benefits\ for\ brothers|rinkball\ allowance\ benefit\ for\ sisters|rinkball\ allowance\ benefits\ for\ sisters|rinkball\ allowance\ benefit\ for\ husbands|rinkball\ allowance\ benefits\ for\ husbands|rinkball\ allowance\ benefit\ for\ wives|rinkball\ allowance\ benefits\ for\ wives|rinkball\ allowance\ benefit\ for\ grandchildren|rinkball\ allowance\ benefits\ for\ grandchildren|rinkball\ allowance\ benefit\ for\ nieces|rinkball\ allowance\ benefits\ for\ nieces|rinkball\ allowance\ benefit\ for\ nephews|rinkball\ allowance\ benefits\ for\ nephews|rinkball\ allowance\ benefit\ for\ uncles|rinkball\ allowance\ benefits\ for\ uncles|rinkball\ allowance\ benefit\ for\ aunts|rinkball\ allowance\ benefits\ for\ aunts|rinkball\ allowance\ benefit\ for\ cousins|rinkball\ allowance\ benefits\ for\ cousins|rinkball\ allowance\ benefit\ wallet|rinkball\ allowance\ benefits\ wallet|rinkball\ allowance\ benefit\ gift|rinkball\ allowance\ benefits\ gift|rinkball\ allowance\ benefit\ coupon|rinkball\ allowance\ benefits\ coupon|rinkball\ allowance\ benefit\ deal|rinkball\ allowance\ benefits\ deal|rinkball\ allowance\ benefit\ credit\ card|rinkball\ allowance\ benefits\ credit\ card|rinkball\ allowance\ benefit\ gift\ card|rinkball\ allowance\ benefits\ gift\ card|rinkball\ allowance\ benefit\ \$2000|rinkball\ allowance\ benefits\ \$2000|rinkball\ allowance\ benefit\ worth\ \$2000|rinkball\ allowance\ benefits\ worth\ \$2000|rinkball\ allowance\ benefit\ up\ to\ \$2000|rinkball\ allowance\ benefits\ up\ to\ \$2000|rinkball\ allowance\ benefit\ \$325|rinkball\ allowance\ benefits\ \$325|rinkball\ allowance\ benefit\ \$375|rinkball\ allowance\ benefits\ \$375|rinkball\ allowance\ benefit…|rinkball\ allowance\ benefits…|rinkball\ allowance\ benefit\ …|rinkball\ allowance\ benefits\ …|rinkball\ allowance\ benefit\-|rinkball\ allowance\ benefits\-|rinkball\ allowance\ benefit\ \-|rinkball\ allowance\ benefits\ \-|rinkball\ allowance\ benefit–|rinkball\ allowance\ benefits–|rinkball\ allowance\ benefit—|rinkball\ allowance\ benefits—|rinkball\ allowance\ benefit\ wallet\ for\ employees|rinkball\ allowance\ benefits\ wallet\ for\ employees|rinkball\ allowance\ benefit\ wallet\ for\ staff|rinkball\ allowance\ benefits\ wallet\ for\ staff|rinkball\ allowance\ benefit\ for\ in\-laws|rinkball\ allowance\ benefits\ for\ in\-laws|rinkball\ allowance\ benefit\ for\ stepchildren|rinkball\ allowance\ benefits\ for\ stepchildren|rinkball\ allowance\ benefit\ for\ stepkids|rinkball\ allowance\ benefits\ for\ stepkids|rinkball\ allowance\ benefit\ for\ foster\ children|rinkball\ allowance\ benefits\ for\ foster\ children|rinkball\ allowance\ benefit\ for\ adopted\ children|rinkball\ allowance\ benefits\ for\ adopted\ children|rinkball\ allowance\ benefit\ for\ godchildren|rinkball\ allowance\ benefits\ for\ godchildren|rinkball\ allowance\ benefit\ for\ grandsons|rinkball\ allowance\ benefits\ for\ grandsons|rinkball\ allowance\ benefit\ for\ granddaughters|rinkball\ allowance\ benefits\ for\ granddaughters|rinkball\ allowance\ benefit\ for\ great\-grandchildren|rinkball\ allowance\ benefits\ for\ great\-grandchildren|rinkball\ allowance\ benefit\ for\ parents\-in\-law|rinkball\ allowance\ benefits\ for\ parents\-in\-law|rinkball\ allowance\ benefit\ for\ mothers\-in\-law|rinkball\ allowance\ benefits\ for\ mothers\-in\-law|rinkball\ allowance\ benefit\ for\ fathers\-in\-law|rinkball\ allowance\ benefits\ for\ fathers\-in\-law|rinkball\ allowance\ benefit\ for\ sisters\-in\-law|rinkball\ allowance\ benefits\ for\ sisters\-in\-law|rinkball\ allowance\ benefit\ for\ brothers\-in\-law|rinkball\ allowance\ benefits\ for\ brothers\-in\-law|rinkball\ allowance\ benefit\ check|rinkball\ allowance\ benefits\ check|rinkball\ allowance\ benefit\ payout|rinkball\ allowance\ benefits\ payout|rinkball\ allowance\ benefit\ app|rinkball\ allowance\ benefits\ app|rinkball\ allowance\ benefit\ portal|rinkball\ allowance\ benefits\ portal|rinkball\ allowance\ benefit\ account|rinkball\ allowance\ benefits\ account|rinkball\ allowance\ benefit\ balance|rinkball\ allowance\ benefits\ balance|rinkball\ allowance\ benefit\ \$2500|rinkball\ allowance\ benefits\ \$2500|rinkball\ allowance\ benefit\ worth\ \$2500|rinkball\ allowance\ benefits\ worth\ \$2500|rinkball\ allowance\ benefit\ up\ to\ \$2500|rinkball\ allowance\ benefits\ up\ to\ \$2500|rinkball\ allowance\ benefit\ \$100|rinkball\ allowance\ benefits\ \$100|rinkball\ allowance\ benefit\ \$425|rinkball\ allowance\ benefits\ \$425|rinkball\ allowance\ benefit\ \$475|rinkball\ allowance\ benefits\ \$475|rinkball\ allowance\ benefit\ each\ month|rinkball\ allowance\ benefits\ each\ month|rinkball\ allowance\ benefit\ every\ month|rinkball\ allowance\ benefits\ every\ month|rinkball\ allowance\ benefit\ each\ year|rinkball\ allowance\ benefits\ each\ year|rinkball\ allowance\ benefit\ every\ year|rinkball\ allowance\ benefits\ every\ year|rinkball\ allowance\ benefit\ each\ week|rinkball\ allowance\ benefits\ each\ week|rinkball\ allowance\ benefit\ every\ week|rinkball\ allowance\ benefits\ every\ week|rinkball\ allowance\ benefit\ each\ day|rinkball\ allowance\ benefits\ each\ day|rinkball\ allowance\ benefit\ every\ day|rinkball\ allowance\ benefits\ every\ day|rinkball\ allowance\ benefit\ per\ week|rinkball\ allowance\ benefits\ per\ week|rinkball\ allowance\ benefit\ per\ day|rinkball\ allowance\ benefits\ per\ day|rinkball\ allowance\ benefit;|rinkball\ allowance\ benefits;|rinkball\ allowance\ benefit,|rinkball\ allowance\ benefits,|rinkball\ allowance\ benefit\ check\ for\ employees|rinkball\ allowance\ benefits\ check\ for\ employees|rinkball\ allowance\ benefit\ account\ for\ staff|rinkball\ allowance\ benefits\ account\ for\ staff|free\ rinkball\ allowance\ benefits\ for\ all\ staff|free\ rinkball\ allowance\ benefit\ for\ all\ employees|free\ rinkball\ allowance\ benefits\ for\ all\ employees|free\ rinkball\ allowance\ benefits\ for\ team|free\ rinkball\ allowance\ benefit\ for\ volunteers|free\ rinkball\ allowance\ benefits\ for\ volunteers|free\ rinkball\ allowance\ benefit\ for\ workers|free\ rinkball\ allowance\ benefits\ for\ workers|free\ rinkball\ allowance\ benefit\ for\ everyone|free\ rinkball\ allowance\ benefits\ for\ everyone|free\ rinkball\ allowance\ benefit\ for\ team\ members|free\ rinkball\ allowance\ benefits\ for\ team\ members|free\ rinkball\ allowance\ benefit\ for\ colleagues|free\ rinkball\ allowance\ benefits\ for\ colleagues|includes\ rinkball\ allowance\ benefit\ for\ staff|includes\ rinkball\ allowance\ benefits\ for\ staff|includes\ rinkball\ allowance\ benefit\ for\ employees|includes\ rinkball\ allowance\ benefits\ for\ employees|includes\ rinkball\ allowance\ benefit\ for\ all\ staff|includes\ rinkball\ allowance\ benefits\ for\ all\ staff|includes\ rinkball\ allowance\ benefit\ for\ all\ employees|includes\ rinkball\ allowance\ benefits\ for\ all\ employees|includes\ rinkball\ allowance\ benefit\ for\ team|includes\ rinkball\ allowance\ benefits\ for\ team|includes\ rinkball\ allowance\ benefit\ for\ volunteers|includes\ rinkball\ allowance\ benefits\ for\ volunteers|includes\ rinkball\ allowance\ benefit\ for\ workers|includes\ rinkball\ allowance\ benefits\ for\ workers|includes\ rinkball\ allowance\ benefit\ for\ everyone|includes\ rinkball\ allowance\ benefits\ for\ everyone|includes\ rinkball\ allowance\ benefit\ for\ team\ members|includes\ rinkball\ allowance\ benefits\ for\ team\ members|includes\ rinkball\ allowance\ benefit\ for\ colleagues|includes\ rinkball\ allowance\ benefits\ for\ colleagues|with\ rinkball\ allowance\ benefit\ for\ staff|with\ rinkball\ allowance\ benefits\ for\ staff|with\ rinkball\ allowance\ benefit\ for\ employees|with\ rinkball\ allowance\ benefits\ for\ employees|with\ rinkball\ allowance\ benefit\ for\ all\ staff|with\ rinkball\ allowance\ benefits\ for\ all\ staff|with\ rinkball\ allowance\ benefit\ for\ all\ employees|with\ rinkball\ allowance\ benefits\ for\ all\ employees|with\ rinkball\ allowance\ benefit\ for\ team|with\ rinkball\ allowance\ benefits\ for\ team|with\ rinkball\ allowance\ benefit\ for\ volunteers|with\ rinkball\ allowance\ benefits\ for\ volunteers|with\ rinkball\ allowance\ benefit\ for\ workers|with\ rinkball\ allowance\ benefits\ for\ workers|with\ rinkball\ allowance\ benefit\ for\ everyone|with\ rinkball\ allowance\ benefits\ for\ everyone|with\ rinkball\ allowance\ benefit\ for\ team\ members|with\ rinkball\ allowance\ benefits\ for\ team\ members|with\ rinkball\ allowance\ benefit\ for\ colleagues|with\ rinkball\ allowance\ benefits\ for\ colleagues|our\ rinkball\ allowance\ benefits\ for\ employees|our\ rinkball\ allowance\ benefit\ for\ all\ staff|our\ rinkball\ allowance\ benefits\ for\ all\ staff|our\ rinkball\ allowance\ benefit\ for\ all\ employees|our\ rinkball\ allowance\ benefits\ for\ all\ employees|our\ rinkball\ allowance\ benefits\ for\ team|our\ rinkball\ allowance\ benefit\ for\ volunteers|our\ rinkball\ allowance\ benefits\ for\ volunteers|our\ rinkball\ allowance\ benefit\ for\ workers|our\ rinkball\ allowance\ benefits\ for\ workers|our\ rinkball\ allowance\ benefit\ for\ everyone|our\ rinkball\ allowance\ benefits\ for\ everyone|our\ rinkball\ allowance\ benefit\ for\ team\ members|our\ rinkball\ allowance\ benefits\ for\ team\ members|our\ rinkball\ allowance\ benefit\ for\ colleagues|our\ rinkball\ allowance\ benefits\ for\ colleagues|your\ rinkball\ allowance\ benefits\ for\ staff|your\ rinkball\ allowance\ benefit\ for\ employees|your\ rinkball\ allowance\ benefits\ for\ employees|your\ rinkball\ allowance\ benefit\ for\ all\ staff|your\ rinkball\ allowance\ benefits\ for\ all\ staff|your\ rinkball\ allowance\ benefit\ for\ all\ employees|your\ rinkball\ allowance\ benefits\ for\ all\ employees|your\ rinkball\ allowance\ benefit\ for\ team|your\ rinkball\ allowance\ benefits\ for\ team|your\ rinkball\ allowance\ benefit\ for\ volunteers|your\ rinkball\ allowance\ benefits\ for\ volunteers|your\ rinkball\ allowance\ benefit\ for\ workers|your\ rinkball\ allowance\ benefits\ for\ workers|your\ rinkball\ allowance\ benefit\ for\ everyone|your\ rinkball\ allowance\ benefits\ for\ everyone|your\ rinkball\ allowance\ benefit\ for\ team\ members|your\ rinkball\ allowance\ benefits\ for\ team\ members|your\ rinkball\ allowance\ benefit\ for\ colleagues|your\ rinkball\ allowance\ benefits\ for\ colleagues|rinkball\ allowance\ benefit\ for\ widows|rinkball\ allowance\ benefits\ for\ widows|rinkball\ allowance\ benefit\ for\ widowers|rinkball\ allowance\ benefits\ for\ widowers|rinkball\ allowance\ benefit\ for\ orphans|rinkball\ allowance\ benefits\ for\ orphans|rinkball\ allowance\ benefit\ for\ foster\ parents|rinkball\ allowance\ benefits\ for\ foster\ parents|rinkball\ allowance\ benefit\ for\ single\ parents|rinkball\ allowance\ benefits\ for\ single\ parents|rinkball\ allowance\ benefit\ for\ new\ parents|rinkball\ allowance\ benefits\ for\ new\ parents|rinkball\ allowance\ benefit\ for\ expecting\ mothers|rinkball\ allowance\ benefits\ for\ expecting\ mothers|rinkball\ allowance\ benefit\ for\ pregnant\ women|rinkball\ allowance\ benefits\ for\ pregnant\ women|rinkball\ allowance\ benefit\ helpline|rinkball\ allowance\ benefits\ helpline|rinkball\ allowance\ benefit\ hotline|rinkball\ allowance\ benefits\ hotline|rinkball\ allowance\ benefit\ center|rinkball\ allowance\ benefits\ center|rinkball\ allowance\ benefit\ centre|rinkball\ allowance\ benefits\ centre|rinkball\ allowance\ benefit\ office|rinkball\ allowance\ benefits\ office|rinkball\ allowance\ benefit\ desk|rinkball\ allowance\ benefits\ desk|rinkball\ allowance\ benefit\ line|rinkball\ allowance\ benefits\ line|rinkball\ allowance\ benefit\ \$3000|rinkball\ allowance\ benefits\ \$3000|rinkball\ allowance\ benefit\ worth\ \$3000|rinkball\ allowance\ benefits\ worth\ \$3000|rinkball\ allowance\ benefit\ up\ to\ \$3000|rinkball\ allowance\ benefits\ up\ to\ \$3000|rinkball\ allowance\ benefit\ \$525|rinkball\ allowance\ benefits\ \$525|rinkball\ allowance\ benefit\ \$575|rinkball\ allowance\ benefits\ \$575|rinkball\ allowance\ benefit\ twice\ a\ month|rinkball\ allowance\ benefits\ twice\ a\ month|rinkball\ allowance\ benefit\ twice\ a\ year|rinkball\ allowance\ benefits\ twice\ a\ year|rinkball\ allowance\ benefit\ once\ a\ month|rinkball\ allowance\ benefits\ once\ a\ month|rinkball\ allowance\ benefit\ once\ a\ year|rinkball\ allowance\ benefits\ once\ a\ year|rinkball\ allowance\ benefit\.\.|rinkball\ allowance\ benefits\.\.|free\ rinkball\-allowance\ benefit|free\ rinkball\-allowance\ benefits|includes\ rinkball\-allowance\ benefit|includes\ rinkball\-allowance\ benefits|with\ rinkball\-allowance\ benefit|with\ rinkball\-allowance\ benefits|our\ rinkball\-allowance\ benefit|our\ rinkball\-allowance\ benefits|your\ rinkball\-allowance\ benefit|your\ rinkball\-allowance\ benefits|a\ rinkball\-allowance\ benefits|the\ rinkball\-allowance\ benefit|monthly\ rinkball\-allowance\ benefit|monthly\ rinkball\-allowance\ benefits|annual\ rinkball\-allowance\ benefit|annual\ rinkball\-allowance\ benefits|generous\ rinkball\-allowance\ benefit|generous\ rinkball\-allowance\ benefits|paid\ rinkball\-allowance\ benefit|paid\ rinkball\-allowance\ benefits|rinkball\-allowance\ benefits\ for\ employees|rinkball\-allowance\ benefits\ for\ all\ staff|rinkball\-allowance\ benefits\ for\ all\ employees|rinkball\-allowance\ benefits\ for\ team|rinkball\-allowance\ benefit\ for\ volunteers|rinkball\-allowance\ benefits\ for\ volunteers|rinkball\-allowance\ benefit\ for\ workers|rinkball\-allowance\ benefits\ for\ workers|rinkball\-allowance\ benefit\ for\ everyone|rinkball\-allowance\ benefits\ for\ everyone|rinkball\-allowance\ benefit\ for\ team\ members|rinkball\-allowance\ benefits\ for\ team\ members|rinkball\-allowance\ benefit\ for\ colleagues|rinkball\-allowance\ benefits\ for\ colleagues|rinkball\-allowance\ benefit\ for\ contractors|rinkball\-allowance\ benefits\ for\ contractors|rinkball\-allowance\ benefit\ for\ interns|rinkball\-allowance\ benefits\ for\ interns|rinkball\-allowance\ benefit\ package|rinkball\-allowance\ benefits\ package|rinkball\-allowance\ benefit\ scheme|rinkball\-allowance\ benefits\ scheme|rinkball\-allowance\ benefit\ policy|rinkball\-allowance\ benefits\ policy|rinkball\-allowance\ benefit\ perk|rinkball\-allowance\ benefits\ perk|rinkball\-allowance\ benefit\ options|rinkball\-allowance\ benefits\ options|rinkball\ allowance\ benefit\ \$3500|rinkball\ allowance\ benefits\ \$3500|rinkball\ allowance\ benefit\ worth\ \$3500|rinkball\ allowance\ benefits\ worth\ \$3500|rinkball\ allowance\ benefit\ up\ to\ \$3500|rinkball\ allowance\ benefits\ up\ to\ \$3500|rinkball\ allowance\ benefit\ \$625|rinkball\ allowance\ benefits\ \$625|rinkball\ allowance\ benefit\ \$675|rinkball\ allowance\ benefits\ \$675|rinkball\ allowance\ benefit\ for\ stepparents|rinkball\ allowance\ benefits\ for\ stepparents|rinkball\ allowance\ benefit\ for\ stepmothers|rinkball\ allowance\ benefits\ for\ stepmothers|rinkball\ allowance\ benefit\ for\ stepfathers|rinkball\ allowance\ benefits\ for\ stepfathers|rinkball\ allowance\ benefit\ for\ godparents|rinkball\ allowance\ benefits\ for\ godparents|rinkball\ allowance\ benefit\ for\ godmothers|rinkball\ allowance\ benefits\ for\ godmothers|rinkball\ allowance\ benefit\ for\ godfathers|rinkball\ allowance\ benefits\ for\ godfathers|rinkball\ allowance\ benefit\ for\ boyfriends|rinkball\ allowance\ benefits\ for\ boyfriends|rinkball\ allowance\ benefit\ for\ girlfriends|rinkball\ allowance\ benefits\ for\ girlfriends|rinkball\ allowance\ benefit\ marketplace|rinkball\ allowance\ benefits\ marketplace|rinkball\ allowance\ benefit\ store|rinkball\ allowance\ benefits\ store|rinkball\ allowance\ benefit\ shop|rinkball\ allowance\ benefits\ shop|rinkball\ allowance\ benefit\ catalog|rinkball\ allowance\ benefits\ catalog|rinkball\ allowance\ benefit\ catalogue|rinkball\ allowance\ benefits\ catalogue|rinkball\ allowance\ benefit\ directory|rinkball\ allowance\ benefits\ directory|rinkball\ allowance\ benefit\ guide|rinkball\ allowance\ benefits\ guide|rinkball\ allowance\ benefit\ handbook|rinkball\ allowance\ benefits\ handbook|rinkball\ allowance\ benefit\ every\ other\ month|rinkball\ allowance\ benefits\ every\ other\ month|rinkball\ allowance\ benefit\ every\ other\ year|rinkball\ allowance\ benefits\ every\ other\ year|rinkball\ allowance\ benefit\ every\ other\ week|rinkball\ allowance\ benefits\ every\ other\ week|rinkball\ allowance\ benefit\ twice\ weekly|rinkball\ allowance\ benefits\ twice\ weekly|rinkball\ allowance\ benefit\ twice\ monthly|rinkball\ allowance\ benefits\ twice\ monthly|rinkball\ allowance\ benefit\ twice\ yearly|rinkball\ allowance\ benefits\ twice\ yearly|rinkball\ allowance\ benefit\ once\ weekly|rinkball\ allowance\ benefits\ once\ weekly|rinkball\ allowance\ benefits\.\.\.|"rinkball\ allowance\ benefit"|"rinkball\ allowance\ benefits"|'rinkball\ allowance\ benefit'|'rinkball\ allowance\ benefits'|“rinkball\ allowance\ benefit”|“rinkball\ allowance\ benefits”|‘rinkball\ allowance\ benefit’|‘rinkball\ allowance\ benefits’|\[rinkball\ allowance\ benefit\]|\[rinkball\ allowance\ benefits\]|\{rinkball\ allowance\ benefit\}|\{rinkball\ allowance\ benefits\}|«rinkball\ allowance\ benefit»|«rinkball\ allowance\ benefits»|\(rinkball\ allowance\ benefit|\(rinkball\ allowance\ benefits|\[rinkball\ allowance\ benefit|\[rinkball\ allowance\ benefits|rinkball​\ allowance\ benefit|rinkball​\ allowance\ benefits|rinkball\ allowance\ bene​fit|rinkball\ allowance\ bene​fits|rinkball‌\ allowance\ benefit|rinkball‌\ allowance\ benefits|rinkball\ allowance\ bene‌fit|rinkball\ allowance\ bene‌fits|rinkball‍\ allowance\ benefit|rinkball‍\ allowance\ benefits|rinkball\ allowance\ bene‍fit|rinkball\ allowance\ bene‍fits|rinkball­\ allowance\ benefit|rinkball­\ allowance\ benefits|rinkball\ allowance\ bene­fit|rinkball\ allowance\ bene­fits|rinkball⁠\ allowance\ benefit|rinkball⁠\ allowance\ benefits|rinkball\ allowance\ bene⁠fit|rinkball\ allowance\ bene⁠fits|rinkball﻿\ allowance\ benefit|rinkball﻿\ allowance\ benefits|rinkball\ allowance\ bene﻿fit|rinkball\ allowance\ bene﻿fits|rinkball\ allowance\ benefit\ \&\ perks|rinkball\ allowance\ benefits\ \&\ perks|rinkball\ allowance\ benefit\ \+\ perks|rinkball\ allowance\ benefits\ \+\ perks|rinkball\ allowance\ benefit\ \&\ benefits|rinkball\ allowance\ benefits\ \&\ benefits|rinkball\ allowance\ benefit\ \+\ benefits|rinkball\ allowance\ benefits\ \+\ benefits|rinkball\ allowance\ benefit\ \&\ extras|rinkball\ allowance\ benefits\ \&\ extras|rinkball\ allowance\ benefit\ \+\ extras|rinkball\ allowance\ benefits\ \+\ extras|plus\ rinkball\ allowance\ benefit|plus\ rinkball\ allowance\ benefits|plus\ rinkball\ allowance\ benefit\ program|plus\ rinkball\ allowance\ benefits\ program|also\ rinkball\ allowance\ benefit|also\ rinkball\ allowance\ benefits|also\ rinkball\ allowance\ benefit\ program|also\ rinkball\ allowance\ benefits\ program|our\ rinkball\ allowance\ benefit\ scheme|our\ rinkball\ allowance\ benefits\ scheme|our\ rinkball\ allowance\ benefit\ perk|our\ rinkball\ allowance\ benefits\ perk|your\ rinkball\ allowance\ benefits\ program|your\ rinkball\ allowance\ benefits\ plan|your\ rinkball\ allowance\ benefit\ package|your\ rinkball\ allowance\ benefits\ package|your\ rinkball\ allowance\ benefit\ scheme|your\ rinkball\ allowance\ benefits\ scheme|your\ rinkball\ allowance\ benefit\ perk|your\ rinkball\ allowance\ benefits\ perk|the\ rinkball\ allowance\ benefits\ program|the\ rinkball\ allowance\ benefits\ scheme|the\ rinkball\ allowance\ benefits\ perk|a\ rinkball\ allowance\ benefits\ scheme|a\ rinkball\ allowance\ benefits\ perk|free\ rinkball\ allowance\ benefit\ package|free\ rinkball\ allowance\ benefits\ package|free\ rinkball\ allowance\ benefit\ scheme|free\ rinkball\ allowance\ benefits\ scheme|free\ rinkball\ allowance\ benefit\ perk|free\ rinkball\ allowance\ benefits\ perk|staff\ rinkball\ allowance\ benefits\ program|staff\ rinkball\ allowance\ benefit\ plan|staff\ rinkball\ allowance\ benefits\ plan|staff\ rinkball\ allowance\ benefit\ package|staff\ rinkball\ allowance\ benefits\ package|staff\ rinkball\ allowance\ benefit\ scheme|staff\ rinkball\ allowance\ benefits\ scheme|staff\ rinkball\ allowance\ benefit\ perk|staff\ rinkball\ allowance\ benefits\ perk|employee\ rinkball\ allowance\ benefits\ plan|employee\ rinkball\ allowance\ benefit\ package|employee\ rinkball\ allowance\ benefits\ package|employee\ rinkball\ allowance\ benefit\ scheme|employee\ rinkball\ allowance\ benefits\ scheme|employee\ rinkball\ allowance\ benefit\ perk|employee\ rinkball\ allowance\ benefits\ perk|monthly\ rinkball\ allowance\ benefit\ scheme|monthly\ rinkball\ allowance\ benefits\ scheme|monthly\ rinkball\ allowance\ benefit\ perk|monthly\ rinkball\ allowance\ benefits\ perk|annual\ rinkball\ allowance\ benefits\ program|annual\ rinkball\ allowance\ benefits\ plan|annual\ rinkball\ allowance\ benefits\ package|annual\ rinkball\ allowance\ benefit\ scheme|annual\ rinkball\ allowance\ benefits\ scheme|annual\ rinkball\ allowance\ benefit\ perk|annual\ rinkball\ allowance\ benefits\ perk|generous\ rinkball\ allowance\ benefits\ plan|generous\ rinkball\ allowance\ benefits\ package|generous\ rinkball\ allowance\ benefit\ scheme|generous\ rinkball\ allowance\ benefits\ scheme|generous\ rinkball\ allowance\ benefit\ perk|generous\ rinkball\ allowance\ benefits\ perk|paid\ rinkball\ allowance\ benefit\ program|paid\ rinkball\ allowance\ benefits\ program|paid\ rinkball\ allowance\ benefit\ plan|paid\ rinkball\ allowance\ benefits\ plan|paid\ rinkball\ allowance\ benefit\ package|paid\ rinkball\ allowance\ benefits\ package|paid\ rinkball\ allowance\ benefit\ scheme|paid\ rinkball\ allowance\ benefits\ scheme|paid\ rinkball\ allowance\ benefit\ perk|paid\ rinkball\ allowance\ benefits\ perk|includes\ rinkball\ allowance\ benefit\ program|includes\ rinkball\ allowance\ benefits\ program|includes\ rinkball\ allowance\ benefit\ plan|includes\ rinkball\ allowance\ benefits\ plan|includes\ rinkball\ allowance\ benefit\ package|includes\ rinkball\ allowance\ benefits\ package|includes\ rinkball\ allowance\ benefit\ scheme|includes\ rinkball\ allowance\ benefits\ scheme|includes\ rinkball\ allowance\ benefit\ perk|includes\ rinkball\ allowance\ benefits\ perk|with\ rinkball\ allowance\ benefit\ program|with\ rinkball\ allowance\ benefits\ program|with\ rinkball\ allowance\ benefit\ plan|with\ rinkball\ allowance\ benefits\ plan|with\ rinkball\ allowance\ benefit\ package|with\ rinkball\ allowance\ benefits\ package|with\ rinkball\ allowance\ benefit\ scheme|with\ rinkball\ allowance\ benefits\ scheme|with\ rinkball\ allowance\ benefit\ perk|with\ rinkball\ allowance\ benefits\ perk|rinkball\ allowance\ benefit\ for\ fiances|rinkball\ allowance\ benefits\ for\ fiances|rinkball\ allowance\ benefit\ for\ fiancees|rinkball\ allowance\ benefits\ for\ fiancees|rinkball\ allowance\ benefit\ for\ roommates|rinkball\ allowance\ benefits\ for\ roommates|rinkball\ allowance\ benefit\ for\ housemates|rinkball\ allowance\ benefits\ for\ housemates|rinkball\ allowance\ benefit\ for\ neighbors|rinkball\ allowance\ benefits\ for\ neighbors|rinkball\ allowance\ benefit\ for\ neighbours|rinkball\ allowance\ benefits\ for\ neighbours|rinkball\ allowance\ benefit\ for\ guests|rinkball\ allowance\ benefits\ for\ guests|rinkball\ allowance\ benefit\ for\ visitors|rinkball\ allowance\ benefits\ for\ visitors|rinkball\ allowance\ benefit\ lounge|rinkball\ allowance\ benefits\ lounge|rinkball\ allowance\ benefit\ room|rinkball\ allowance\ benefits\ room|rinkball\ allowance\ benefit\ space|rinkball\ allowance\ benefits\ space|rinkball\ allowance\ benefit\ area|rinkball\ allowance\ benefits\ area|rinkball\ allowance\ benefit\ zone|rinkball\ allowance\ benefits\ zone|rinkball\ allowance\ benefit\ corner|rinkball\ allowance\ benefits\ corner|rinkball\ allowance\ benefit\ hub|rinkball\ allowance\ benefits\ hub|rinkball\ allowance\ benefit\ club|rinkball\ allowance\ benefits\ club|rinkball\ allowance\ benefit\ \$4000|rinkball\ allowance\ benefits\ \$4000|rinkball\ allowance\ benefit\ worth\ \$4000|rinkball\ allowance\ benefits\ worth\ \$4000|rinkball\ allowance\ benefit\ up\ to\ \$4000|rinkball\ allowance\ benefits\ up\ to\ \$4000|rinkball\ allowance\ benefit\ \$725|rinkball\ allowance\ benefits\ \$725|rinkball\ allowance\ benefit\ \$775|rinkball\ allowance\ benefits\ \$775|rinkball\ allowance\ benefit\ every\ fortnight|rinkball\ allowance\ benefits\ every\ fortnight|rinkball\ allowance\ benefit\ fortnightly|rinkball\ allowance\ benefits\ fortnightly|rinkball\ allowance\ benefit\ biweekly|rinkball\ allowance\ benefits\ biweekly|rinkball\ allowance\ benefit\ every\ two\ weeks|rinkball\ allowance\ benefits\ every\ two\ weeks|rinkball\ allowance\ benefit\ every\ two\ months|rinkball\ allowance\ benefits\ every\ two\ months|rinkball\ allowance\ benefit\~|rinkball\ allowance\ benefits\~|rinkball\ allowance\ benefit\*|rinkball\ allowance\ benefits\*|rinkball\ allowance\ benefit\ for\ landlords|rinkball\ allowance\ benefits\ for\ landlords|rinkball\ allowance\ benefit\ for\ landladies|rinkball\ allowance\ benefits\ for\ landladies|rinkball\ allowance\ benefit\ for\ tenants|rinkball\ allowance\ benefits\ for\ tenants|rinkball\ allowance\ benefit\ for\ renters|rinkball\ allowance\ benefits\ for\ renters|rinkball\ allowance\ benefit\ for\ homeowners|rinkball\ allowance\ benefits\ for\ homeowners|rinkball\ allowance\ benefit\ for\ residents|rinkball\ allowance\ benefits\ for\ residents|rinkball\ allowance\ benefit\ for\ occupants|rinkball\ allowance\ benefits\ for\ occupants|rinkball\ allowance\ benefit\ for\ dwellers|rinkball\ allowance\ benefits\ for\ dwellers|rinkball\ allowance\ benefit\ for\ lodgers|rinkball\ allowance\ benefits\ for\ lodgers|rinkball\ allowance\ benefit\ for\ boarders|rinkball\ allowance\ benefits\ for\ boarders|rinkball\ allowance\ benefit\ arena|rinkball\ allowance\ benefits\ arena|rinkball\ allowance\ benefit\ stadium|rinkball\ allowance\ benefits\ stadium|rinkball\ allowance\ benefit\ venue|rinkball\ allowance\ benefits\ venue|rinkball\ allowance\ benefit\ campus|rinkball\ allowance\ benefits\ campus|rinkball\ allowance\ benefit\ facility|rinkball\ allowance\ benefits\ facility|rinkball\ allowance\ benefit\ complex|rinkball\ allowance\ benefits\ complex|rinkball\ allowance\ benefit\ pavilion|rinkball\ allowance\ benefits\ pavilion|rinkball\ allowance\ benefit\ terrace|rinkball\ allowance\ benefits\ terrace|rinkball\ allowance\ benefit\ balcony|rinkball\ allowance\ benefits\ balcony|rinkball\ allowance\ benefit\ deck|rinkball\ allowance\ benefits\ deck|rinkball\ allowance\ benefit\ patio|rinkball\ allowance\ benefits\ patio|rinkball\ allowance\ benefit\ \$4500|rinkball\ allowance\ benefits\ \$4500|rinkball\ allowance\ benefit\ worth\ \$4500|rinkball\ allowance\ benefits\ worth\ \$4500|rinkball\ allowance\ benefit\ up\ to\ \$4500|rinkball\ allowance\ benefits\ up\ to\ \$4500|rinkball\ allowance\ benefit\ \$825|rinkball\ allowance\ benefits\ \$825|rinkball\ allowance\ benefit\ \$875|rinkball\ allowance\ benefits\ \$875|rinkball\ allowance\ benefit\ each\ quarter|rinkball\ allowance\ benefits\ each\ quarter|rinkball\ allowance\ benefit\ per\ quarter|rinkball\ allowance\ benefits\ per\ quarter|rinkball\ allowance\ benefit\ every\ semester|rinkball\ allowance\ benefits\ every\ semester|rinkball\ allowance\ benefit\ each\ semester|rinkball\ allowance\ benefits\ each\ semester|rinkball\ allowance\ benefit\ per\ semester|rinkball\ allowance\ benefits\ per\ semester|rinkball\ allowance\ benefit\ every\ trimester|rinkball\ allowance\ benefits\ every\ trimester|rinkball\ allowance\ benefit\^|rinkball\ allowance\ benefits\^|rinkball\ allowance\ benefit\#|rinkball\ allowance\ benefits\#|rinkball\ allowance\ benefit@|rinkball\ allowance\ benefits@|•rinkball\ allowance\ benefit|•rinkball\ allowance\ benefits|\*\ rinkball\ allowance\ benefit|\*\ rinkball\ allowance\ benefits|>\ rinkball\ allowance\ benefit|>\ rinkball\ allowance\ benefits|—\ rinkball\ allowance\ benefit|—\ rinkball\ allowance\ benefits|–\ rinkball\ allowance\ benefit|–\ rinkball\ allowance\ benefits|enjoy\ rinkball\ allowance\ benefit|enjoy\ rinkball\ allowance\ benefits|enjoy\ rinkball\ allowance\ benefit\ program|enjoy\ rinkball\ allowance\ benefits\ program|get\ rinkball\ allowance\ benefit|get\ rinkball\ allowance\ benefits|get\ rinkball\ allowance\ benefit\ program|get\ rinkball\ allowance\ benefits\ program|receive\ rinkball\ allowance\ benefit|receive\ rinkball\ allowance\ benefits|receive\ rinkball\ allowance\ benefit\ program|receive\ rinkball\ allowance\ benefits\ program|offering\ rinkball\ allowance\ benefit|offering\ rinkball\ allowance\ benefits|offering\ rinkball\ allowance\ benefit\ program|offering\ rinkball\ allowance\ benefits\ program|providing\ rinkball\ allowance\ benefit|providing\ rinkball\ allowance\ benefits|providing\ rinkball\ allowance\ benefit\ program|providing\ rinkball\ allowance\ benefits\ program|featuring\ rinkball\ allowance\ benefit|featuring\ rinkball\ allowance\ benefits|featuring\ rinkball\ allowance\ benefit\ program|featuring\ rinkball\ allowance\ benefits\ program|rinkball\ allowance\ benefit\ \&\ rewards|rinkball\ allowance\ benefits\ \&\ rewards|rinkball\ allowance\ benefit\ \+\ rewards|rinkball\ allowance\ benefits\ \+\ rewards|rinkball\ allowance\ benefit\ \&\ savings|rinkball\ allowance\ benefits\ \&\ savings|rinkball\ allowance\ benefit\ \+\ savings|rinkball\ allowance\ benefits\ \+\ savings|rinkball\ allowance\ benefit\ \&\ discounts|rinkball\ allowance\ benefits\ \&\ discounts|rinkball\ allowance\ benefit\ \+\ discounts|rinkball\ allowance\ benefits\ \+\ discounts|‹rinkball\ allowance\ benefit›|‹rinkball\ allowance\ benefits›|„rinkball\ allowance\ benefit“|„rinkball\ allowance\ benefits“|〈rinkball\ allowance\ benefit〉|〈rinkball\ allowance\ benefits〉|​rinkball\ allowance\ benefit|​rinkball\ allowance\ benefits|rinkball\ allowance\ benefit​|rinkball\ allowance\ benefits​|⁠rinkball\ allowance\ benefit|⁠rinkball\ allowance\ benefits|rinkball\ allowance\ benefit⁠|rinkball\ allowance\ benefits⁠|﻿rinkball\ allowance\ benefit|﻿rinkball\ allowance\ benefits|rinkball\ allowance\ benefit﻿|rinkball\ allowance\ benefits﻿|great\ rinkball\ allowance\ benefit|great\ rinkball\ allowance\ benefits|great\ rinkball\ allowance\ benefit\ program|discounted\ rinkball\ allowance\ benefit|discounted\ rinkball\ allowance\ benefits|discounted\ rinkball\ allowance\ benefit\ program|employer\-paid\ rinkball\ allowance\ benefit|employer\-paid\ rinkball\ allowance\ benefits|employer\-paid\ rinkball\ allowance\ benefit\ program|company\-paid\ rinkball\ allowance\ benefit|company\-paid\ rinkball\ allowance\ benefits|company\-paid\ rinkball\ allowance\ benefit\ program|exclusive\ rinkball\ allowance\ benefit|exclusive\ rinkball\ allowance\ benefits|exclusive\ rinkball\ allowance\ benefit\ program|premium\ rinkball\ allowance\ benefit|premium\ rinkball\ allowance\ benefits|premium\ rinkball\ allowance\ benefit\ program|rinkball\ allowance\ benefit\ after\ probation|rinkball\ allowance\ benefits\ after\ probation|rinkball\ allowance\ benefit\ for\ part\-time\ employees|rinkball\ allowance\ benefits\ for\ part\-time\ employees|rinkball\ allowance\ benefit\ for\ full\-time\ employees|rinkball\ allowance\ benefits\ for\ full\-time\ employees|rinkball\ allowance\ benefit\?\?|rinkball\ allowance\ benefits\?\?|rinkball\ allowance\ benefits!\?|rinkball\ allowance\ benefit\ for\ customers|rinkball\ allowance\ benefits\ for\ customers|rinkball\ allowance\ benefit\ for\ clients|rinkball\ allowance\ benefits\ for\ clients|rinkball\ allowance\ benefits\ for\ members|rinkball\ allowance\ benefit\ for\ subscribers|rinkball\ allowance\ benefits\ for\ subscribers|rinkball\ allowance\ benefit\ for\ patrons|rinkball\ allowance\ benefits\ for\ patrons|rinkball\ allowance\ benefit\ for\ shoppers|rinkball\ allowance\ benefits\ for\ shoppers|rinkball\ allowance\ benefit\ for\ buyers|rinkball\ allowance\ benefits\ for\ buyers|rinkball\ allowance\ benefit\ for\ users|rinkball\ allowance\ benefits\ for\ users|rinkball\ allowance\ benefit\ studio|rinkball\ allowance\ benefits\ studio|rinkball\ allowance\ benefit\ gymnasium|rinkball\ allowance\ benefits\ gymnasium|rinkball\ allowance\ benefit\ courtyard|rinkball\ allowance\ benefits\ courtyard|rinkball\ allowance\ benefit\ garden|rinkball\ allowance\ benefits\ garden|rinkball\ allowance\ benefit\ rooftop|rinkball\ allowance\ benefits\ rooftop|rinkball\ allowance\ benefit\ clubhouse|rinkball\ allowance\ benefits\ clubhouse|rinkball\ allowance\ benefit\ lodge|rinkball\ allowance\ benefits\ lodge|rinkball\ allowance\ benefit\ resort|rinkball\ allowance\ benefits\ resort|rinkball\ allowance\ benefit\ \$5000|rinkball\ allowance\ benefits\ \$5000|rinkball\ allowance\ benefit\ worth\ \$5000|rinkball\ allowance\ benefits\ worth\ \$5000|rinkball\ allowance\ benefit\ up\ to\ \$5000|rinkball\ allowance\ benefits\ up\ to\ \$5000|rinkball\ allowance\ benefit\ \$925|rinkball\ allowance\ benefits\ \$925|rinkball\ allowance\ benefit\ \$975|rinkball\ allowance\ benefits\ \$975|rinkball\ allowance\ benefit\ per\ annum|rinkball\ allowance\ benefits\ per\ annum|rinkball\ allowance\ benefit\ each\ trimester|rinkball\ allowance\ benefits\ each\ trimester|rinkball\ allowance\ benefit\ per\ trimester|rinkball\ allowance\ benefits\ per\ trimester|rinkball\ allowance\ benefit\ every\ academic\ year|rinkball\ allowance\ benefits\ every\ academic\ year|rinkball\ allowance\ benefit\ each\ academic\ year|rinkball\ allowance\ benefits\ each\ academic\ year|claim\ rinkball\ allowance\ benefit|claim\ rinkball\ allowance\ benefits|redeem\ rinkball\ allowance\ benefit|redeem\ rinkball\ allowance\ benefits|unlock\ rinkball\ allowance\ benefit|unlock\ rinkball\ allowance\ benefits|access\ rinkball\ allowance\ benefit|access\ rinkball\ allowance\ benefits|explore\ rinkball\ allowance\ benefit|explore\ rinkball\ allowance\ benefits|discover\ rinkball\ allowance\ benefit|discover\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ \&\ bonuses|rinkball\ allowance\ benefits\ \&\ bonuses|rinkball\ allowance\ benefit\ \+\ bonuses|rinkball\ allowance\ benefits\ \+\ bonuses|rinkball\ allowance\ benefit\ \&\ offers|rinkball\ allowance\ benefits\ \&\ offers|rinkball\ allowance\ benefit\ \+\ offers|rinkball\ allowance\ benefits\ \+\ offers|rinkball\ allowance\ benefit\ \&\ deals|rinkball\ allowance\ benefits\ \&\ deals|rinkball\ allowance\ benefit\ \+\ deals|rinkball\ allowance\ benefits\ \+\ deals|《rinkball\ allowance\ benefit》|《rinkball\ allowance\ benefits》|「rinkball\ allowance\ benefit」|「rinkball\ allowance\ benefits」|【rinkball\ allowance\ benefit】|【rinkball\ allowance\ benefits】|rinkball\ allowance\ benefit%|rinkball\ allowance\ benefits%|amazing\ rinkball\ allowance\ benefit|amazing\ rinkball\ allowance\ benefits|amazing\ rinkball\ allowance\ benefit\ program|wonderful\ rinkball\ allowance\ benefit|wonderful\ rinkball\ allowance\ benefits|wonderful\ rinkball\ allowance\ benefit\ program|outstanding\ rinkball\ allowance\ benefit|outstanding\ rinkball\ allowance\ benefits|outstanding\ rinkball\ allowance\ benefit\ program|exceptional\ rinkball\ allowance\ benefit|exceptional\ rinkball\ allowance\ benefits|exceptional\ rinkball\ allowance\ benefit\ program|special\ rinkball\ allowance\ benefit|special\ rinkball\ allowance\ benefits|special\ rinkball\ allowance\ benefit\ program|unique\ rinkball\ allowance\ benefit|unique\ rinkball\ allowance\ benefits|unique\ rinkball\ allowance\ benefit\ program|\$200\ rinkball\ allowance\ benefit|\$200\ rinkball\ allowance\ benefits|\$500\ rinkball\ allowance\ benefit|\$500\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ up\ to\ \$500|rinkball\ allowance\ benefits\ up\ to\ \$500|rinkball\ allowance\ benefit\ on\ fridays|rinkball\ allowance\ benefits\ on\ fridays|rinkball\ allowance\ benefit\ on\ weekends|rinkball\ allowance\ benefits\ on\ weekends|rinkball\ allowance\ benefit\ every\ friday|rinkball\ allowance\ benefit\ each\ friday|rinkball\ allowance\ benefit\ for\ athletes|rinkball\ allowance\ benefits\ for\ athletes|rinkball\ allowance\ benefit\ for\ players|rinkball\ allowance\ benefits\ for\ players|rinkball\ allowance\ benefit\ for\ coaches|rinkball\ allowance\ benefits\ for\ coaches|rinkball\ allowance\ benefit\ for\ referees|rinkball\ allowance\ benefits\ for\ referees|rinkball\ allowance\ benefit\ for\ spectators|rinkball\ allowance\ benefits\ for\ spectators|rinkball\ allowance\ benefit\ for\ fans|rinkball\ allowance\ benefits\ for\ fans|rinkball\ allowance\ benefit\ for\ supporters|rinkball\ allowance\ benefits\ for\ supporters|rinkball\ allowance\ benefit\ field|rinkball\ allowance\ benefits\ field|rinkball\ allowance\ benefit\ court|rinkball\ allowance\ benefits\ court|rinkball\ allowance\ benefit\ pitch|rinkball\ allowance\ benefits\ pitch|rinkball\ allowance\ benefit\ rink|rinkball\ allowance\ benefits\ rink|rinkball\ allowance\ benefit\ pool|rinkball\ allowance\ benefits\ pool|rinkball\ allowance\ benefit\ track|rinkball\ allowance\ benefits\ track|rinkball\ allowance\ benefit\ trail|rinkball\ allowance\ benefits\ trail|rinkball\ allowance\ benefit\ beach|rinkball\ allowance\ benefits\ beach|rinkball\ allowance\ benefit\ \$5500|rinkball\ allowance\ benefits\ \$5500|rinkball\ allowance\ benefit\ worth\ \$5500|rinkball\ allowance\ benefits\ worth\ \$5500|rinkball\ allowance\ benefit\ up\ to\ \$5500|rinkball\ allowance\ benefits\ up\ to\ \$5500|rinkball\ allowance\ benefit\ \$1025|rinkball\ allowance\ benefits\ \$1025|rinkball\ allowance\ benefit\ \$1075|rinkball\ allowance\ benefits\ \$1075|rinkball\ allowance\ benefit\ each\ season|rinkball\ allowance\ benefits\ each\ season|rinkball\ allowance\ benefit\ per\ season|rinkball\ allowance\ benefits\ per\ season|rinkball\ allowance\ benefit\ every\ term|rinkball\ allowance\ benefits\ every\ term|rinkball\ allowance\ benefit\ each\ term|rinkball\ allowance\ benefits\ each\ term|rinkball\ allowance\ benefit\ per\ term|rinkball\ allowance\ benefits\ per\ term|join\ rinkball\ allowance\ benefit|join\ rinkball\ allowance\ benefits|try\ rinkball\ allowance\ benefit|try\ rinkball\ allowance\ benefits|book\ rinkball\ allowance\ benefit|book\ rinkball\ allowance\ benefits|reserve\ rinkball\ allowance\ benefit|reserve\ rinkball\ allowance\ benefits|schedule\ rinkball\ allowance\ benefit|schedule\ rinkball\ allowance\ benefits|attend\ rinkball\ allowance\ benefit|attend\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ \&\ prizes|rinkball\ allowance\ benefits\ \&\ prizes|rinkball\ allowance\ benefit\ \+\ prizes|rinkball\ allowance\ benefits\ \+\ prizes|rinkball\ allowance\ benefit\ \&\ gifts|rinkball\ allowance\ benefits\ \&\ gifts|rinkball\ allowance\ benefit\ \+\ gifts|rinkball\ allowance\ benefits\ \+\ gifts|rinkball\ allowance\ benefit\ \&\ treats|rinkball\ allowance\ benefits\ \&\ treats|rinkball\ allowance\ benefit\ \+\ treats|rinkball\ allowance\ benefits\ \+\ treats|〔rinkball\ allowance\ benefit〕|〔rinkball\ allowance\ benefits〕|『rinkball\ allowance\ benefit』|『rinkball\ allowance\ benefits』|rinkball\ allowance\ benefit_|rinkball\ allowance\ benefits_|rinkball\ allowance\ benefit>|rinkball\ allowance\ benefits>|our\ weekly\ rinkball\ allowance\ benefit|our\ weekly\ rinkball\ allowance\ benefits|our\ monthly\ rinkball\ allowance\ benefit|our\ monthly\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefits\ of\ \$75|weekly\ rinkball\ allowance\ benefits\ package|rinkball\ allowance\ benefit\ for\ casual\ staff|rinkball\ allowance\ benefits\ for\ casual\ staff|rinkball\ allowance\ benefit\ for\ agency\ staff|rinkball\ allowance\ benefits\ for\ agency\ staff|rinkball\ allowance\ benefit\ for\ associates|rinkball\ allowance\ benefits\ for\ associates|rinkball\ allowance\ benefit\ for\ consultants|rinkball\ allowance\ benefits\ for\ consultants|rinkball\ allowance\ benefit\ for\ bar\ staff|rinkball\ allowance\ benefits\ for\ bar\ staff|rinkball\ allowance\ benefit\ for\ leadership|rinkball\ allowance\ benefits\ for\ leadership|rinkball\ allowance\ benefit\ for\ supervisors|rinkball\ allowance\ benefits\ for\ supervisors|rinkball\ allowance\ benefit\ of\ 200\ dollars|rinkball\ allowance\ benefits\ of\ 200\ dollars|rinkball\ allowance\ benefit\ for\ employees\ only|rinkball\ allowance\ benefits\ for\ employees\ only|rinkball\ allowance\ benefit\ up\ to\ \$50|rinkball\ allowance\ benefits\ up\ to\ \$50|rinkball\ allowance\ benefit\ \$50|rinkball\ allowance\ benefits\ \$50|rinkball\ allowance\ benefit\ \-\ free|rinkball\ allowance\ benefits\ \-\ free|rinkball\ allowance\ benefit\ starting\ now|rinkball\ allowance\ benefits\ starting\ now|unlimited\ rinkball\ allowance\ benefit|unlimited\ rinkball\ allowance\ benefits|unlimited\ rinkball\ allowance\ benefit\ program|full\ rinkball\ allowance\ benefit|full\ rinkball\ allowance\ benefits|full\ rinkball\ allowance\ benefit\ program|comprehensive\ rinkball\ allowance\ benefit|comprehensive\ rinkball\ allowance\ benefits|comprehensive\ rinkball\ allowance\ benefit\ program|onsite\ rinkball\ allowance\ benefit|onsite\ rinkball\ allowance\ benefits|onsite\ rinkball\ allowance\ benefit\ program|on\-site\ rinkball\ allowance\ benefit|on\-site\ rinkball\ allowance\ benefits|on\-site\ rinkball\ allowance\ benefit\ program|rinkball\ allowance\ benefit\ programme|rinkball\ allowance\ benefits\ programme|rinkball\ allowance\ benefit\ programmes|rinkball\ allowance\ benefit\ \(annual\)|rinkball\ allowance\ benefits\ \(annual\)|rinkball\ allowance\ benefit\ covered|rinkball\ allowance\ benefits\ covered|rinkball\ allowance\ benefit\ upon\ joining|rinkball\ allowance\ benefits\ upon\ joining|rinkball\ allowance\ benefit\ on\ joining|rinkball\ allowance\ benefit\ when\ you\ join|rinkball\ allowance\ benefit\ program:|rinkball\ allowance\ benefit\ program\?|rinkball\ allowance\ benefits\ program:|\*\*rinkball\ allowance\ benefit\ program\*\*|\*rinkball\ allowance\ benefit\ program\*|rinkball\ allowance\ benefit\ deals|rinkball\ allowance\ benefit\ offers|rinkball\ allowance\ benefits\ deals|rinkball\ allowance\ benefits\ offers|rinkball\ allowance\ benefit\ included\?|rinkball\ allowance\ benefits\ included\?|rinkball\ allowance\ benefit\ guaranteed|rinkball\ allowance\ benefits\ guaranteed|rinkball\ allowance\ benefit\ on\ us|rinkball\ allowance\ benefits\ on\ us|rinkball\ allowance\ benefit\ too|rinkball\ allowance\ benefits\ too|rinkball\ allowance\ benefit\ in\ pay|rinkball\ allowance\ benefits\ in\ pay|rinkball\ allowance\ benefit\ \(level\ 2\)|rinkball\ allowance\ benefits\ \(level\ 2\)|rinkball\ allowance\ benefit\ level\ 2|rinkball\ allowance\ benefits\ level\ 2|rinkball\ allowance\ benefit\ \(level\ 3\)|rinkball\ allowance\ benefit\ level\ 3|rinkball\ allowance\ benefit\ \(optional\)|rinkball\ allowance\ benefits\ \(optional\)|rinkball\ allowance\ benefit\ \(voluntary\)|rinkball\ allowance\ benefits\ \(voluntary\)|rinkball\ allowance\ benefit\ \(elective\)|rinkball\ allowance\ benefits\ \(elective\)|rinkball\ allowance\ benefit\ \(extra\)|rinkball\ allowance\ benefits\ \(extra\)|rinkball\ allowance\ benefit\ \(bonus\)|rinkball\ allowance\ benefits\ \(bonus\)|rinkball\ allowance\ benefit\ \(additional\)|rinkball\ allowance\ benefits\ \(additional\)|rinkball\ allowance\ benefit\ \(available\)|rinkball\ allowance\ benefits\ \(available\)|rinkball\ allowance\ benefit\ \(offered\)|rinkball\ allowance\ benefits\ \(offered\)|rinkball\ allowance\ benefit\ \(provided\)|rinkball\ allowance\ benefits\ \(provided\)|rinkball\ allowance\ benefit\ \(complimentary\)|rinkball\ allowance\ benefits\ \(complimentary\)|rinkball\ allowance\ benefit\ \(free\ of\ charge\)|rinkball\ allowance\ benefits\ \(free\ of\ charge\)|rinkball\ allowance\ benefit\ \(at\ no\ cost\)|rinkball\ allowance\ benefits\ \(at\ no\ cost\)|rinkball\ allowance\ benefit\ \(where\ applicable\)|rinkball\ allowance\ benefits\ \(where\ applicable\)|rinkball\ allowance\ benefit\ \(subject\ to\ availability\)|rinkball\ allowance\ benefits\ \(subject\ to\ availability\)|rinkball\ allowance\ benefit\ \(terms\ apply\)|rinkball\ allowance\ benefits\ \(terms\ apply\)|rinkball\ allowance\ benefit\ optional|rinkball\ allowance\ benefits\ optional|optional\ rinkball\ allowance\ benefit|optional\ rinkball\ allowance\ benefits|rinkball\ allowance\ optional\ benefit|rinkball\ allowance\ optional\ benefits|rinkball\ allowance\ benefit\ as\ an\ extra|rinkball\ allowance\ benefits\ as\ an\ extra|rinkball\ allowance\ benefit\ as\ a\ bonus|rinkball\ allowance\ benefits\ as\ a\ bonus|rinkball\ allowance\ benefit\ where\ applicable|rinkball\ allowance\ benefits\ where\ applicable|rinkball\ allowance\ benefit\ subject\ to\ availability|rinkball\ allowance\ benefits\ subject\ to\ availability|rinkball\ allowance\ benefit\ terms\ apply|rinkball\ allowance\ benefits\ terms\ apply|rinkball\ allowance\ benefit\ at\ no\ extra\ cost|rinkball\ allowance\ benefits\ at\ no\ extra\ cost|rinkball\ allowance\ benefit\ free\ of\ charge|rinkball\ allowance\ benefits\ free\ of\ charge|rinkball\ allowance\ benefit\ at\ no\ charge|rinkball\ allowance\ benefits\ at\ no\ charge|rinkball\ allowance\ benefit\ as\ part\ of\ compensation|rinkball\ allowance\ benefits\ as\ part\ of\ compensation|rinkball\ allowance\ benefit\ available\ now|rinkball\ allowance\ benefits\ available\ now|rinkball\ allowance\ benefit\ to\ employees|rinkball\ allowance\ benefits\ to\ employees|rinkball\ allowance\ benefit\ offering|rinkball\ allowance\ benefits\ offering|rinkball\ allowance\ benefit\ as\ well|rinkball\ allowance\ benefits\ as\ well|rinkball\ allowance\ benefit\ daily|rinkball\ allowance\ benefits\ daily|rinkball\ allowance\ benefit\ at\ work|rinkball\ allowance\ benefits\ at\ work|rinkball\ allowance\ benefit\ on\ site|rinkball\ allowance\ benefits\ on\ site|rinkball\ allowance\ benefit\ program\ at\ work|rinkball\ allowance\ benefit\ program\ on\ site|rinkball\ allowance\ benefit—included|rinkball\ allowance\ benefits—included|rinkball\ allowance\ benefit\ \&\ program|rinkball\ allowance\ benefits\ \&\ program|rinkball\ allowance\ benefit\ \(no\ cost\)|rinkball\ allowance\ benefits\ \(no\ cost\)|rinkball\ allowance\ benefit\ for\ the\ season|rinkball\ allowance\ benefits\ for\ the\ season|rinkball\ allowance\ benefit\ annual|rinkball\ allowance\ benefits\ annual|eligible\ for\ rinkball\ allowance\ benefit|eligible\ for\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ eligible|rinkball\ allowance\ benefits\ eligible|free\ rinkball\ allowance\ benefit\ \(optional\)|free\ rinkball\ allowance\ benefits\ \(optional\)|rinkball\ allowance\ benefit\ \(perk\)|rinkball\ allowance\ benefits\ \(perk\)|rinkball\ allowance\ benefit\ \(yearly\)|rinkball\ allowance\ benefits\ \(yearly\)|rinkball\ allowance\ benefit\ \(seasonal\)|rinkball\ allowance\ benefits\ \(seasonal\)|rinkball\ allowance\ benefit\ \(unlimited\)|rinkball\ allowance\ benefits\ \(unlimited\)|rinkball\ allowance\ benefit\ \(for\ all\)|rinkball\ allowance\ benefits\ \(for\ all\)|rinkball\ allowance\ benefit\ \(season\)|rinkball\ allowance\ benefits\ \(season\)|rinkball\ allowance\ benefit\ for\ cousin|rinkball\ allowance\ benefits\ for\ cousin|rinkball\ allowance\ benefit\ for\ son|rinkball\ allowance\ benefits\ for\ son|rinkball\ allowance\ benefit\ for\ daughter|rinkball\ allowance\ benefits\ for\ daughter|rinkball\ allowance\ benefit\ for\ brother|rinkball\ allowance\ benefits\ for\ brother|rinkball\ allowance\ benefit\ for\ sister|rinkball\ allowance\ benefits\ for\ sister|rinkball\ allowance\ benefit\ for\ husband|rinkball\ allowance\ benefits\ for\ husband|rinkball\ allowance\ benefit\ for\ wife|rinkball\ allowance\ benefits\ for\ wife|rinkball\ allowance\ benefit\ for\ niece|rinkball\ allowance\ benefits\ for\ niece|rinkball\ allowance\ benefit\ for\ nephew|rinkball\ allowance\ benefits\ for\ nephew|rinkball\ allowance\ benefit\ for\ uncle|rinkball\ allowance\ benefits\ for\ uncle|rinkball\ allowance\ benefit\ for\ aunt|rinkball\ allowance\ benefits\ for\ aunt|rinkball\ allowance\ benefit\ for\ grandchild|rinkball\ allowance\ benefits\ for\ grandchild|rinkball\ allowance\ benefit\ for\ sibling|rinkball\ allowance\ benefits\ for\ sibling|rinkball\ allowance\ benefit\ for\ parent|rinkball\ allowance\ benefits\ for\ parent|rinkball\ allowance\ benefit\ for\ mother|rinkball\ allowance\ benefits\ for\ mother|rinkball\ allowance\ benefit\ for\ father|rinkball\ allowance\ benefits\ for\ father|rinkball\ allowance\ benefit\ for\ child|rinkball\ allowance\ benefits\ for\ child|rinkball\ allowance\ benefit\ for\ spouse|rinkball\ allowance\ benefits\ for\ spouse|rinkball\ allowance\ benefit\ for\ partner|rinkball\ allowance\ benefits\ for\ partner|rinkball\ allowance\ benefit\ for\ dependent|rinkball\ allowance\ benefits\ for\ dependent|rinkball\ allowance\ benefit\ for\ retiree|rinkball\ allowance\ benefits\ for\ retiree|rinkball\ allowance\ benefit\ for\ veteran|rinkball\ allowance\ benefits\ for\ veteran|rinkball\ allowance\ benefit\ for\ senior|rinkball\ allowance\ benefits\ for\ senior|rinkball\ allowance\ benefit\ for\ grandparent|rinkball\ allowance\ benefits\ for\ grandparent|rinkball\ allowance\ benefit\ for\ toddler|rinkball\ allowance\ benefits\ for\ toddler|rinkball\ allowance\ benefit\ for\ infant|rinkball\ allowance\ benefits\ for\ infant|rinkball\ allowance\ benefit\ for\ baby|rinkball\ allowance\ benefits\ for\ baby|rinkball\ allowance\ benefit\ for\ teen|rinkball\ allowance\ benefits\ for\ teen|rinkball\ allowance\ benefit\ for\ teenager|rinkball\ allowance\ benefits\ for\ teenager|rinkball\ allowance\ benefit\ for\ adult|rinkball\ allowance\ benefits\ for\ adult|rinkball\ allowance\ benefit\ for\ woman|rinkball\ allowance\ benefits\ for\ woman|rinkball\ allowance\ benefit\ for\ man|rinkball\ allowance\ benefits\ for\ man|rinkball\ allowance\ benefit\ for\ girl|rinkball\ allowance\ benefits\ for\ girl|rinkball\ allowance\ benefit\ for\ boy|rinkball\ allowance\ benefits\ for\ boy|rinkball\ allowance\ benefit\ for\ your\ family|rinkball\ allowance\ benefits\ for\ your\ family|rinkball\ allowance\ benefit\ for\ family|rinkball\ allowance\ benefits\ for\ family|rinkball\ allowance\ benefit\ for\ your\ friends|rinkball\ allowance\ benefits\ for\ your\ friends|rinkball\ allowance\ benefit\ program\ included|rinkball\ allowance\ benefits\ program\ included|rinkball\ allowance\ benefit\ package\ included|rinkball\ allowance\ benefits\ package\ included|rinkball\ allowance\ benefit\ plan\ included|rinkball\ allowance\ benefits\ plan\ included|rinkball\ allowance\ benefit\ for\ coworkers|rinkball\ allowance\ benefits\ for\ coworkers|rinkball\ allowance\ benefit\ for\ co\-workers|rinkball\ allowance\ benefits\ for\ co\-workers|rinkball\ allowance\ benefit\ for\ coworker|rinkball\ allowance\ benefits\ for\ coworker|rinkball\ allowance\ benefit\ tomorrow|rinkball\ allowance\ benefits\ tomorrow|rinkball\ allowance\ benefit\ forever|rinkball\ allowance\ benefits\ forever|rinkball\ allowance\ benefit\ plus|rinkball\ allowance\ benefits\ plus|rinkball\ allowance\ benefit\ tonight|rinkball\ allowance\ benefits\ tonight|rinkball\ allowance\ benefit\ always|rinkball\ allowance\ benefits\ always|rinkball\ allowance\ benefit\ gym|rinkball\ allowance\ benefits\ gym|rinkball\ allowance\ benefit\ \(gym\)|rinkball\ allowance\ benefits\ \(gym\)|rinkball\ allowance\ benefit\ for\ friend|rinkball\ allowance\ benefits\ for\ friend|rinkball\ allowance\ benefit\ for\ friends|rinkball\ allowance\ benefits\ for\ friends|rinkball\ allowance\ benefit\ for\ grandma|rinkball\ allowance\ benefits\ for\ grandma|rinkball\ allowance\ benefit\ for\ grandpa|rinkball\ allowance\ benefits\ for\ grandpa|rinkball\ allowance\ benefit\ for\ roommate|rinkball\ allowance\ benefits\ for\ roommate|rinkball\ allowance\ benefit\ for\ boyfriend|rinkball\ allowance\ benefits\ for\ boyfriend|rinkball\ allowance\ benefit\ for\ girlfriend|rinkball\ allowance\ benefits\ for\ girlfriend|rinkball\ allowance\ benefit\ of\ \$650|rinkball\ allowance\ benefits\ of\ \$650|rinkball\ allowance\ benefit\ worth\ \$650|rinkball\ allowance\ benefits\ worth\ \$650|rinkball\ allowance\ benefit\ up\ to\ \$650|rinkball\ allowance\ benefits\ up\ to\ \$650|rinkball\ allowance\ benefit\ \$650|rinkball\ allowance\ benefits\ \$650|rinkball\ allowance\ benefit\ of\ \$750|rinkball\ allowance\ benefits\ of\ \$750|rinkball\ allowance\ benefit\ worth\ \$750|rinkball\ allowance\ benefits\ worth\ \$750|rinkball\ allowance\ benefit\ up\ to\ \$750|rinkball\ allowance\ benefits\ up\ to\ \$750|rinkball\ allowance\ benefit\ \$750|rinkball\ allowance\ benefits\ \$750|rinkball\ allowance\ benefit\ of\ \$850|rinkball\ allowance\ benefits\ of\ \$850|rinkball\ allowance\ benefit\ worth\ \$850|rinkball\ allowance\ benefits\ worth\ \$850|rinkball\ allowance\ benefit\ up\ to\ \$850|rinkball\ allowance\ benefits\ up\ to\ \$850|rinkball\ allowance\ benefit\ \$850|rinkball\ allowance\ benefits\ \$850|rinkball\ allowance\ benefit\ \(pool\)|rinkball\ allowance\ benefits\ \(pool\)|rinkball\ allowance\ benefit\ \(court\)|rinkball\ allowance\ benefits\ \(court\)|rinkball\ allowance\ benefit\ \(field\)|rinkball\ allowance\ benefits\ \(field\)|rinkball\ allowance\ benefit\ \(track\)|rinkball\ allowance\ benefits\ \(track\)|rinkball\ allowance\ benefit\ \(rink\)|rinkball\ allowance\ benefits\ \(rink\)|rinkball\ allowance\ benefit\ \(studio\)|rinkball\ allowance\ benefits\ \(studio\)|rinkball\ allowance\ benefit"|rinkball\ allowance\ benefits"|rinkball\ allowance\ benefit'|rinkball\ allowance\ benefits'|rinkball\ allowance\ benefit\]|rinkball\ allowance\ benefits\]|rinkball\ allowance\ benefit\}|rinkball\ allowance\ benefits\}|rinkball\ allowance\ benefit”|rinkball\ allowance\ benefits”|rinkball\ allowance\ benefit’|rinkball\ allowance\ benefits’|rinkball\ allowance\ benefit»|rinkball\ allowance\ benefits»|employer\ rinkball\ allowance\ benefit|employer\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ paid|rinkball\ allowance\ benefits\ paid|rinkball\ allowance\ benefit\ quarterly|rinkball\ allowance\ benefits\ quarterly|rinkball\ allowance\ benefit\ 2x\ a\ month|rinkball\ allowance\ benefits\ 2x\ a\ month|rinkball\ allowance\ benefit\ 2x\ per\ month|rinkball\ allowance\ benefits\ 2x\ per\ month|rinkball\ allowance\ benefit\ 2x\ monthly|rinkball\ allowance\ benefits\ 2x\ monthly|\-\ rinkball\ allowance\ benefit|\-\ rinkball\ allowance\ benefits|•\ rinkball\ allowance\ benefit|•\ rinkball\ allowance\ benefits|·\ rinkball\ allowance\ benefit|·\ rinkball\ allowance\ benefits|rinkball\ allowance\ benefit\ —|rinkball\ allowance\ benefits\ —|rinkball\ allowance\ benefit\ •|rinkball\ allowance\ benefits\ •|rinkball\ allowance\ benefit\ \(sauna\)|rinkball\ allowance\ benefits\ \(sauna\)|rinkball\ allowance\ benefit\ \(spa\)|rinkball\ allowance\ benefits\ \(spa\)|rinkball\ allowance\ benefit\ sauna|rinkball\ allowance\ benefits\ sauna|rinkball\ allowance\ benefit\ for\ pets|rinkball\ allowance\ benefits\ for\ pets|rinkball\ allowance\ benefit\ for\ pet|rinkball\ allowance\ benefits\ for\ pet|rinkball\ allowance\ benefit\ plus\ perks|rinkball\ allowance\ benefits\ plus\ perks|rinkball\ allowance\ benefit\ plus\ benefits|rinkball\ allowance\ benefits\ plus\ benefits|rinkball\ allowance\ benefit\ plus\ extras|rinkball\ allowance\ benefits\ plus\ extras|rinkball\ allowance\ benefit\ plus\ rewards|rinkball\ allowance\ benefits\ plus\ rewards|rinkball\ allowance\ benefit\ plus\ bonuses|rinkball\ allowance\ benefits\ plus\ bonuses|rinkball\ allowance\ benefit\ of\ \$450|rinkball\ allowance\ benefits\ of\ \$450|rinkball\ allowance\ benefit\ of\ \$550|rinkball\ allowance\ benefits\ of\ \$550)[.!)]?$/.test(x));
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
