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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:merengue\ credit\ benefit|merengue\ credit\ benefit\ program|merengue\ credit\ provided\ benefit|merengue\ credit\ allowance\ benefit|merengue\ credit\ stipend\ benefit|merengue\ credit\ coverage\ benefit|merengue\ credit\ perk\ benefit\ program|merengue\ credit\ access\ benefit\ program|merengue\ credit\ benefit\ provided|employee\ merengue\ credit\ benefit|merengue\ credit\ benefit\ program\ provided|merengue\ credit\ benefits|merengue\ credit\ benefit\ included|merengue\ credit\ benefit\ package|includes\ merengue\ credit\ benefit|free\ merengue\ credit\ benefit|merengue\ credit\ benefit\-program|merengue\-credit\ benefit\-program|merengue\ credit\ benefit\ plan|merengue\ credit\ benefit\ offered|merengue\ credit\ benefits\ program|merengue\ credit\-benefit|merengue\-credit\ benefit|merengue\-credit\-benefit|merengue\ credit\-benefit\ program|merengue\ credit\ benefits\ package|employee\ merengue\ credit\ benefits|merengue\ credit\ benefits\ included|merengue\-credit\ benefits|merengue\ credit\ benefits\ plan|merengue\ credit\ benefits\ offered|includes\ merengue\ credit\ benefits|free\ merengue\ credit\ benefits|a\ merengue\ credit\ benefit|the\ merengue\ credit\ benefit|\(merengue\ credit\ benefit\)|merengue\ credit\ benefit\?|merengue\ credit\ benefit:|merengue–credit\ benefit|a\ merengue\ credit\ benefits|the\ merengue\ credit\ benefits|free\ merengue\ credit\ benefits\ program|includes\ merengue\ credit\ benefit\ program|free\ merengue\ credit\ benefit\ program|merengue\ credit\ benefit\ available|merengue\ credit\ benefits\ available|our\ merengue\ credit\ benefit|with\ merengue\ credit\ benefit|merengue\ credit–benefit|merengue\ credit\ benefit\ for\ employees|merengue\ credit\ benefits\ for\ employees|merengue\ credit\ benefit\ for\ staff|merengue\ credit\ benefits\ for\ staff|merengue\ credit\ benefit\ for\ all\ staff|merengue\ credit\ benefits\ for\ all\ staff|merengue—credit\ benefit|merengue\ credit—benefit|merengue—credit\ benefits|merengue\ credit—benefits|merengue–credit\ benefits|merengue\ credit–benefits|merengue\ credit\-benefits|merengue\-credit\-benefits|merengue\ credit\-benefits\ program|merengue\-credit\ benefits\ program|merengue\ credit\ benefit\ for\ all\ employees|merengue\ credit\ benefits\ for\ all\ employees|merengue\-credit\ benefit\ program|merengue\-credit\ benefit\ plan|merengue\-credit\ benefits\ plan|merengue\ credit\ benefit\ programs|merengue\ credit\ benefits\ programs|merengue\ credit\ benefits\-program|merengue–credit\ benefit\ program|merengue—credit\ benefit\ program|a\ merengue\ credit\ benefit\ program|the\ merengue\ credit\ benefit\ program|a\ merengue\ credit\ benefits\ program|merengue–credit–benefit|merengue–credit–benefits|merengue—credit—benefit|merengue\ credit\ benefit\ for\ team|merengue\ credit\ benefits\ for\ team|merengue\ credit\ benefit\ for\ the\ team|merengue\ credit\ benefits\ for\ the\ team|including\ merengue\ credit\ benefit|including\ merengue\ credit\ benefits|includes\ a\ merengue\ credit\ benefit|includes\ the\ merengue\ credit\ benefit|including\ a\ merengue\ credit\ benefit|including\ the\ merengue\ credit\ benefit|your\ merengue\ credit\ benefit|merengue\ credit\ benefit\ packages|merengue\ credit\ benefit\ plans|merengue\ credit\ benefits\ packages|merengue\ credit\ benefits\ plans|merengue\ credit\ benefit\ for\ everyone|merengue\ credit\ benefits\ for\ everyone|merengue\ credit\ benefit\ for\ members|merengue\ credit\ benefit\ for\ workers|merengue—credit—benefits|merengue\ credit\ benefit\ for\ team\ members|merengue\ credit\ benefit\ for\ colleagues|merengue\ credit\ benefits\ for\ colleagues|merengue\ credit\ benefit\ for\ teammates|merengue\ credit\ benefits\ for\ teammates|merengue\ credit\ benefits\ for\ workers|merengue\ credit\ benefit\ for\ all\ workers|merengue\ credit\ benefit\ for\ personnel|merengue\ credit\ benefits\ for\ personnel|merengue\ credit\ benefits\ for\ all\ workers|merengue\ credit\ benefits\ for\ all\ members|merengue\ credit\ benefit\ for\ all\ members|merengue\ credit\ benefit\ program\ for\ employees|merengue\ credit\ benefits\ program\ for\ employees|merengue\ credit\ benefit\ plan\ for\ staff|merengue\ credit\ benefits\ plan\ for\ staff|merengue\ credit\ benefit\ program\ for\ staff|merengue\ credit\ benefit\ plan\ for\ employees|merengue\ credit\ benefits\ program\ for\ staff|merengue\ credit\ benefits\ plan\ for\ employees|merengue\ credit\ benefit\ for\ our\ staff|merengue\ credit\ benefits\ for\ our\ staff|merengue\ credit\ benefit\ for\ our\ team|merengue\ credit\ benefits\ for\ our\ team|merengue\ credit\ benefit\ for\ our\ employees|employee\ merengue\ credit\ benefit\ program|employee\ merengue\ credit\ benefits\ program|employee\ merengue\ credit\ benefit\ plan|employees\ merengue\ credit\ benefit\ program|staff\ merengue\ credit\ benefit\ program|monthly\ merengue\ credit\ benefit|monthly\ merengue\ credit\ benefits|monthly\ merengue\ credit\ benefit\ program|monthly\ merengue\ credit\ benefits\ program|monthly\ merengue\ credit\ benefit\ plan|monthly\ merengue\ credit\ benefits\ plan|free\ merengue\ credit\ benefit\ plan|free\ merengue\ credit\ benefits\ plan|merengue\ credit\ benefit\ plan\ provided|merengue\ credit\ benefits\ plan\ provided|merengue\ credit\ benefit\ package\ provided|our\ merengue\ credit\ benefits|merengue\-credit\ benefit\ for\ staff|merengue\-credit\ benefits\ for\ staff|merengue\-credit\ benefit\ for\ employees|merengue\-credit\ benefit\ for\ team|merengue\-credit\ benefit\ for\ all\ employees|merengue\-credit\ benefit\ for\ all\ staff|merengue\ credit\ benefit\ for\ contractors|merengue\ credit\ benefits\ for\ contractors|merengue\ credit\ benefit\ scheme|merengue\ credit\ benefits\ scheme|a\ merengue\-credit\-benefit|a\ merengue\-credit\ benefit|a\ merengue\ credit\-benefit|the\ merengue\-credit\-benefit|the\ merengue\-credit\ benefits|the\ merengue\ credit\-benefits|the\ merengue\-credit\-benefits|merengue\-credit\ benefits\ programs|merengue\-credit\-benefits\ programs|merengue\ credit\-benefits\ programs|annual\ merengue\ credit\ benefit|annual\ merengue\ credit\ benefits|annual\ merengue\ credit\ benefit\ program|annual\ merengue\ credit\ benefit\ plan|merengue\ credit\ benefit\ for\ interns|merengue\ credit\ benefits\ for\ interns|merengue\ credit\ benefit\ program\ for\ interns|generous\ merengue\ credit\ benefit|generous\ merengue\ credit\ benefits|merengue\ credit\ benefit\ for\ you|merengue\ credit\ benefits\ for\ you|with\ a\ merengue\ credit\ benefit|with\ a\ merengue\ credit\ benefits|merengue\ credit\ benefit\ program\ for\ team|merengue\ credit\ benefits\ program\ for\ team|merengue\ credit\ benefit\ plan\ for\ team|merengue\ credit\ benefits\ plan\ for\ team|merengue\ credit\ benefit\ program\ for\ the\ team|merengue\ credit\ benefit\ plan\ for\ the\ team|merengue\ credit\ benefit\ program\ for\ our\ team|merengue\ credit\ benefit\ plan\ for\ our\ team|merengue\ credit\ benefit\ package\ for\ team|merengue\ credit\ benefits\ package\ for\ team|merengue\ credit\ benefit\ programs\ for\ team|merengue\ credit\ benefit\ plans\ for\ team|merengue\ credit\ benefit\ for\ new\ hires|merengue\ credit\ benefits\ for\ new\ hires|merengue\ credit\ benefit\ program\ for\ new\ hires|quarterly\ merengue\ credit\ benefit|quarterly\ merengue\ credit\ benefits|quarterly\ merengue\ credit\ benefit\ program|quarterly\ merengue\ credit\ benefit\ plan|merengue\ credits\ benefit|merengue\ credits\ benefits|merengue\ credit\ benefit\ monthly|merengue\ credit\ benefits\ monthly|wellness\ merengue\ credit\ benefit|merengue\ credit\ benefit\.\.\.|merengue\ credit\ benefit\ program\ for\ all\ employees|merengue\ credit\ benefit\ plan\ for\ all\ staff|merengue\ credit\ benefit\ package\ for\ employees|merengue\ credit\ benefit\ program\ for\ contractors|merengue\ credit\ benefit\ scheme\ for\ employees|merengue\ credit\ benefit\ for\ all\ team\ members|merengue\ credit\ benefit\ available\ for\ employees|merengue\ credit\ benefit\ included\ for\ staff|merengue\ credit\ benefit\ stipend|merengue\ credit\ benefit\ of\ \$100|merengue\ credit\ benefits\ program\ for\ all\ employees|merengue\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ merengue\ credit\ benefit|free\ monthly\ merengue\ credit\ benefits|monthly\ free\ merengue\ credit\ benefit|free\ weekly\ merengue\ credit\ benefit|free\ annual\ merengue\ credit\ benefit|free\ quarterly\ merengue\ credit\ benefit|weekly\ merengue\ credit\ benefit|weekly\ merengue\ credit\ benefits|daily\ merengue\ credit\ benefit|daily\ merengue\ credit\ benefits|generous\ merengue\ credit\ benefit\ program|generous\ merengue\ credit\ benefits\ program|generous\ merengue\ credit\ benefit\ plan|generous\ merengue\ credit\ benefit\ package|monthly\ merengue\ credit\ benefit\ package|monthly\ merengue\ credit\ benefits\ package|annual\ merengue\ credit\ benefit\ package|quarterly\ merengue\ credit\ benefit\ package|weekly\ merengue\ credit\ benefit\ package|monthly\ merengue\ credit\ stipend\ benefit|merengue\ credit\ benefit\ entitlement|merengue\ credit\ benefits\ entitlement|merengue\ credit\ benefit\ offer|merengue\ credit\ benefits\ offer|merengue\ credit\ benefit\ perk|merengue\ credit\ benefits\ perk|merengue\ credit\ benefit\ available\ for\ staff|merengue\ credit\ benefit\ \(included\)|merengue\ credit\ benefits\ \(included\)|free\ merengue\ credit\ benefit\ for\ staff|free\ merengue\ credit\ benefits\ for\ staff|free\ merengue\ credit\ benefit\ for\ employees|free\ merengue\ credit\ benefits\ for\ employees|free\ merengue\ credit\ benefit\ for\ team|free\ merengue\ credit\ benefit\ for\ all\ staff|free\ merengue\ credit\ benefit\ for\ our\ staff|free\ merengue\ credit\ benefit\ for\ our\ team|our\ merengue\ credit\ benefit\ program|our\ merengue\ credit\ benefits\ program|our\ merengue\ credit\ benefit\ plan|our\ merengue\ credit\ benefits\ plan|our\ merengue\ credit\ benefit\ package|our\ merengue\ credit\ benefits\ package|your\ merengue\ credit\ benefit\ program|your\ merengue\ credit\ benefit\ plan|merengue\ credit\ benefit\ for\ remote\ staff|merengue\ credit\ benefits\ for\ remote\ staff|merengue\ credit\ benefit\ for\ remote\ employees|merengue\ credit\ benefits\ for\ remote\ employees|merengue\ credit\ benefit\ for\ remote\ team|merengue\ credit\ benefit\ for\ remote\ workers|merengue\ credit\ benefit\ for\ remote\ team\ members|remote\ merengue\ credit\ benefit|remote\ merengue\ credit\ benefits|remote\ merengue\ credit\ benefit\ program|merengue\ credit\ benefit\ for\ hybrid\ staff|merengue\ credit\ benefit\ for\ hybrid\ employees|hybrid\ merengue\ credit\ benefit|merengue\ credit\ benefit\ for\ on\-site\ staff|staff\ merengue\ credit\ benefit|staff\ merengue\ credit\ benefits|merengue\ credit\ benefit\ schemes|merengue\ credit\ benefits\ schemes|merengue\ credit\ benefit\ of\ \$50|merengue\ credit\ benefits\ of\ \$50|merengue\ credit\ benefit\ of\ \$25|merengue\ credit\ benefit\ of\ \$200|monthly\ free\ merengue\ credit\ benefits|free\ monthly\ merengue\ credit\ benefit\ program|with\ merengue\ credit\ benefits|with\ the\ merengue\ credit\ benefit|with\ the\ merengue\ credit\ benefits|our\ merengue\ credit\ benefit\ for\ staff|our\ merengue\ credit\ benefits\ for\ staff|our\ merengue\ credit\ benefit\ for\ employees|our\ merengue\ credit\ benefit\ for\ team|your\ merengue\ credit\ benefit\ for\ staff|merengue\ credit\ benefits\ provided|merengue\ credit\ benefit\ provided\ for\ staff|weekly\ merengue\ credit\ benefit\ program|weekly\ merengue\ credit\ benefits\ program|weekly\ merengue\ credit\ benefit\ plan|daily\ merengue\ credit\ benefit\ program|merengue\ credit\ benefit\ for\ part\-timers|merengue\ credit\ benefits\ for\ part\-timers|merengue\ credit\ benefit\ for\ part\-time\ staff|merengue\ credit\ benefit\ for\ full\-time\ staff|complimentary\ merengue\ credit\ benefit|complimentary\ merengue\ credit\ benefits|merengue\ credit\ benefit\ for\ vendors|merengue\ credit\ benefits\ for\ vendors|merengue\ credit\ benefit\ onsite|merengue\ credit\ benefits\ onsite|merengue\ credit\ benefit\ on\-site|merengue\ credit\ benefit\ for\ seasonal\ staff|merengue\ credit\ benefits\ for\ seasonal\ staff|merengue\ credit\ benefit\ for\ temporary\ staff|merengue\ credit\ benefits\ for\ temporary\ staff|merengue\ credit\ benefit\ for\ contract\ staff|merengue\ credit\ benefits\ for\ contract\ staff|merengue\ credit\ benefits\ for\ on\-site\ staff|merengue\ credit\ benefits\ for\ on\-site\ employees|merengue\ credit\ benefits\ for\ hybrid\ staff|merengue\ credit\ benefits\ for\ hybrid\ employees|merengue\ credit\ benefit\ for\ hybrid\ team|merengue\ credit\ benefits\ for\ hybrid\ team|merengue\ credit\ benefits\ for\ remote\ workers|merengue\ credit\ benefit\ for\ on\-site\ team|merengue\ credit\ benefits\ for\ on\-site\ team|merengue\ credit\ benefit\ for\ on\-site\ workers|merengue\ credit\ benefits\ for\ on\-site\ workers|merengue\ credit\ benefit\ included\ for\ everyone|merengue\ credit\ benefits\ included\ for\ everyone|merengue\ credit\ benefit\ \(free\)|merengue\ credit\ benefits\ \(free\)|merengue\ credit\ benefit\ for\ seasonal\ employees|merengue\ credit\ benefit\ for\ temporary\ employees|seasonal\ merengue\ credit\ benefit|temporary\ merengue\ credit\ benefit|merengue\ credit\ benefit\ for\ seasonal\ workers|merengue\ credit\ benefits\ for\ seasonal\ workers|merengue\ credit\ benefit\ for\ contract\ workers|merengue\ credit\ benefits\ for\ contract\ workers|merengue\ credit\ benefit\ for\ hybrid\ workers|merengue\ credit\ benefits\ for\ hybrid\ workers|merengue\ credit\ benefit\ options|merengue\ credit\ benefits\ options|merengue\ credit\ benefit\ option|merengue\ credit\ benefit\ for\ volunteers|merengue\ credit\ benefits\ for\ volunteers|merengue\ credit\ benefits\?|merengue\ credit\ benefits:|merengue\ credit\ benefits\.|merengue\ credit\ benefits!|merengue\ credit\ benefits\)|merengue\ credit\ benefit\ included\ for\ all|employees\ merengue\ credit\ benefit|employees\ merengue\ credit\ benefits|a\ merengue\ credit\ benefit\ for\ employees|a\ merengue\ credit\ benefit\ for\ staff|the\ merengue\ credit\ benefit\ for\ employees|the\ merengue\ credit\ benefit\ for\ staff|merengue\ credit\ benefit\ for\ the\ whole\ team|merengue\ credit\ benefits\ for\ the\ whole\ team|merengue\ credit\ benefit\ for\ everybody|merengue\ credit\ benefits\ for\ everybody|paid\ merengue\ credit\ benefit|paid\ merengue\ credit\ benefits|merengue\ credit\ benefit\ reimbursement|merengue\ credit\ benefits\ reimbursement|merengue\ credit\ benefit\ for\ new\ staff|merengue\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ merengue\ credit\ benefit|includes\ generous\ merengue\ credit\ benefit|merengue\ credit\ benefit\ for\ new\ employees|merengue\ credit\ benefits\ for\ new\ employees|merengue\ credit\ benefit\ for\ all|merengue\ credit\ benefits\ for\ all|merengue\ credit\ benefit\ for\ the\ staff|merengue\ credit\ benefits\ for\ the\ staff|merengue\ credit\ benefit\ for\ the\ employees|merengue\ credit\ benefits\ for\ the\ employees|merengue\ credit\ benefit\ for\ people|merengue\ credit\ benefits\ for\ people|merengue\ credit\ benefit\ for\ the\ office|merengue\ credit\ benefits\ for\ the\ office|offers\ merengue\ credit\ benefit|offers\ merengue\ credit\ benefits|merengue\ credit\ benefit\ at\ no\ cost|merengue\ credit\ benefits\ at\ no\ cost|merengue\ credit\ benefit\ annually|merengue\ credit\ benefits\ annually|merengue\ credit\ benefit\ yearly|merengue\ credit\ benefits\ yearly|merengue\ credit\ benefit\ for\ staff\ members|merengue\ credit\ benefits\ for\ staff\ members|merengue\ credit\ benefit\ of\ \$75|merengue\ credit\ benefit\ of\ \$150|merengue\ credit\ benefit\ of\ \$1000|yearly\ merengue\ credit\ benefit|yearly\ merengue\ credit\ benefits|we\ offer\ a\ merengue\ credit\ benefit|we\ offer\ merengue\ credit\ benefit|merengue\ credit\ benefit\ applies|merengue\ credit\ benefits\ apply|merengue\ credit\ benefit\ eligibility|merengue\ credit\ benefits\ eligibility|merengue\ credit\ benefit\ for\ freelancers|merengue\ credit\ benefits\ for\ freelancers|merengue\ credit\ benefit\ for\ gig\ workers|merengue\ credit\ benefit\ for\ shift\ workers|merengue\ credit\ benefit\ for\ night\ staff|merengue\ credit\ benefit\ for\ weekend\ staff|merengue\ credit\ benefit\ for\ hourly\ staff|merengue\ credit\ benefit\ for\ managers|merengue\ credit\ benefit\ for\ directors|merengue\ credit\ benefit\ for\ drivers|merengue\ credit\ benefit\ for\ nurses|merengue\ credit\ benefit\ for\ trainees|merengue\ credit\ benefit\ for\ part\-time\ workers|merengue\ credit\ benefits\ for\ part\-time\ workers|merengue\ credit\ benefit\ for\ full\-time\ workers|merengue\ credit\ benefits\ for\ full\-time\ workers|merengue\ credit\ benefit\ for\ our\ contractors|merengue\ credit\ benefits\ for\ our\ contractors|merengue\ credit\ benefit\ of\ \$250|merengue\ credit\ benefit\ of\ \$300|merengue\ credit\ benefit\ worth\ \$100|merengue\ credit\ benefit\ worth\ \$500|merengue\ credit\ benefit\ up\ to\ \$100|merengue\ credit\ benefits\ up\ to\ \$100|merengue\ credit\ benefit\ \(monthly\)|merengue\ credit\ benefits\ \(monthly\)|merengue\ credit\ benefit\ \(remote\)|merengue\ credit\ benefit\ \(for\ employees\)|merengue\ credit\ benefit\ subsidy|merengue\ credit\ benefit\ discount|merengue\ credit\ benefit\ voucher|subsidized\ merengue\ credit\ benefit|subsidized\ merengue\ credit\ benefits|company\ merengue\ credit\ benefit|company\ merengue\ credit\ benefits|merengue\ credit\ benefit\ –\ program|merengue\ credit\ benefit\ –\ included|merengue\ credit\ benefit!!|merengue\ credit\ benefits!!|merengue\ credit\ benefit!\?|merengue\ credit\ benefit\ for\ students|merengue\ credit\ benefits\ for\ students|merengue\ credit\ benefit\ for\ learners|merengue\ credit\ benefits\ for\ learners|merengue\ credit\ benefit\ for\ pupils|merengue\ credit\ benefit\ for\ teachers|merengue\ credit\ benefit\ for\ parents|merengue\ credit\ benefit\ for\ graduates|merengue\ credit\ benefit\ for\ alumni|merengue\ credit\ benefit\ for\ a\ student|student\ merengue\ credit\ benefit|student\ merengue\ credit\ benefits|merengue\ credit\ benefit\ credit|merengue\ credit\ benefits\ credit|merengue\ credit\ benefit\ credits|merengue\ credit\ benefit\ worth\ \$250|merengue\ credit\ benefits\ worth\ \$250|merengue\ credit\ benefit\ worth\ \$50|merengue\ credit\ benefit\ worth\ \$200|merengue\ credit\ benefit\ worth\ \$75|merengue\ credit\ benefit\ worth\ \$150|merengue\ credit\ benefit\ of\ \$500|merengue\ credit\ benefits\ of\ \$500|merengue\ credit\ benefit\ up\ to\ \$250|merengue\ credit\ benefits\ up\ to\ \$250|merengue\ credit\ benefit\ allowance|merengue\ credit\ benefits\ allowance|merengue\ credit\ benefit\ cashback|merengue\ credit\ benefit\ rebate|merengue\ credit\ benefit\ refund|merengue\ credit\ benefit\-programs|merengue\ credit\ benefits\-programs|merengue\ credit\ benefit\-plans|merengue\ credit\ benefit\-packages|merengue\ credit\ benefit–program|merengue\ credit\ benefit–programs|merengue\ credit\ benefit–plan|merengue\ credit\ benefit–plans|merengue\ credit\ benefit–package|merengue\ credit\ benefit–packages|merengue\ credit\ benefits–program|merengue\ credit\ benefits–programs|merengue\ credit\ benefit—program|merengue\ credit\ benefit—programs|merengue\ credit\ benefit—plan|merengue\ credit\ benefit—package|merengue\ credit\ benefit\ \(staff\)|merengue\ credit\ benefits\ \(staff\)|merengue\ credit\ benefit\ \(employees\)|merengue\ credit\ benefit\ \(team\)|merengue\ credit\ benefit\ \(all\ staff\)|merengue\ credit\ benefit\ \(everyone\)|merengue\ credit\ benefit\ \(for\ staff\)|no\ merengue\ credit\ benefit|no\ merengue\ credit\ benefits|merengue\ credit\ benefit\ policy|merengue\ credit\ benefits\ policy|merengue\ credit\ benefit\ policies|merengue\ credit\ benefits–plan|merengue\ credit\ benefits–plans|merengue\ credit\ benefits–package|merengue\ credit\ benefits–packages|merengue\ credit\ benefits—program|merengue\ credit\ benefits—programs|merengue\ credit\ benefits—plan|merengue\ credit\ benefits—plans|merengue\ credit\ benefits—package|merengue\ credit\ benefits—packages|merengue\ credit\ benefit—plans|merengue\ credit\ benefit—packages|merengue\ credit\ benefit\-perk|merengue\ credit\ benefit\-perks|merengue\ credit\ benefits\-perk|merengue\ credit\ benefit\-scheme|merengue\ credit\ benefit\-schemes|merengue\ credit\ benefit\-option|merengue\ credit\ benefit\-options|merengue\ credit\ benefit\-policy|merengue\ credit\ benefit\-policies|merengue\ credit\ benefit\-entitlement|merengue\ credit\ benefit\-reimbursement|merengue\ credit\ benefit\-stipend|merengue\ credit\ benefit\-allowance|a\ merengue\ credit\ benefit\ plan|a\ merengue\ credit\ benefit\ plans|a\ merengue\ credit\ benefit\ package|a\ merengue\ credit\ benefit\ packages|a\ merengue\ credit\ benefits\ plan|a\ merengue\ credit\ benefits\ package|a\ merengue\ credit\ benefit\ perk|a\ merengue\ credit\ benefit\ scheme|a\ merengue\ credit\ benefit\ policy|the\ merengue\ credit\ benefit\ plan|the\ merengue\ credit\ benefit\ package|the\ merengue\ credit\ benefits\ plan|the\ merengue\ credit\ benefits\ package|the\ merengue\ credit\ benefit\ perk|the\ merengue\ credit\ benefit\ scheme|merengue\ credit\ benefit\ today|merengue\ credit\ benefits\ today|merengue\ credit\ benefit\ now|merengue\ credit\ benefits\ now|merengue\ credit\ benefit\ plan\ today|merengue\ credit\ benefit\ program\ today|merengue\ credit\ benefit\ of\ \$400|merengue\ credit\ benefits\ of\ \$400|merengue\ credit\ benefit\ worth\ \$400|merengue\ credit\ benefits\ worth\ \$400|merengue\ credit\ benefit\ up\ to\ \$400|merengue\ credit\ benefits\ up\ to\ \$400|merengue\ credit\ benefit\ of\ \$600|merengue\ credit\ benefits\ of\ \$600|merengue\ credit\ benefit\ worth\ \$600|merengue\ credit\ benefits\ worth\ \$600|merengue\ credit\ benefit\ up\ to\ \$600|merengue\ credit\ benefits\ up\ to\ \$600|merengue\ credit\ benefit\ of\ \$800|merengue\ credit\ benefits\ of\ \$800|merengue\ credit\ benefit\ worth\ \$800|merengue\ credit\ benefits\ worth\ \$800|merengue\ credit\ benefit\ up\ to\ \$800|merengue\ credit\ benefits\ up\ to\ \$800|merengue\ credit\ benefit\ for\ dads|merengue\ credit\ benefits\ for\ dads|merengue\ credit\ benefit\ for\ fathers|merengue\ credit\ benefits\ for\ fathers|merengue\ credit\ benefits\ for\ parents|merengue\ credit\ benefit\ for\ crew|merengue\ credit\ benefits\ for\ crew|merengue\ credit\ benefit\ for\ aides|merengue\ credit\ benefits\ for\ aides|merengue\ credit\ benefit\ for\ temps|merengue\ credit\ benefits\ for\ temps|merengue\ credit\ benefit\ for\ helpers|merengue\ credit\ benefits\ for\ helpers|merengue\ credit\ benefit\ for\ apprentices|merengue\ credit\ benefits\ for\ apprentices|merengue\ credit\ benefit\ for\ applicants|merengue\ credit\ benefits\ for\ applicants|merengue\ credit\ benefit\ for\ candidates|merengue\ credit\ benefits\ for\ candidates|merengue\ credit\ benefit\ for\ executives|merengue\ credit\ benefits\ for\ executives|merengue\ credit\ benefit\ bonus|merengue\ credit\ benefits\ bonus|merengue\ credit\ benefit\ grant|merengue\ credit\ benefits\ grant|merengue\ credit\ benefit\ points|merengue\ credit\ benefits\ points|merengue\ credit\ benefit\ reward|merengue\ credit\ benefits\ reward|merengue\ credit\ benefit\ coverage|merengue\ credit\ benefits\ coverage|merengue\ credit\ benefit\ fund|merengue\ credit\ benefits\ fund|merengue\ credit\ benefit\ support|merengue\ credit\ benefits\ support|additional\ merengue\ credit\ benefit|additional\ merengue\ credit\ benefits|extra\ merengue\ credit\ benefit|extra\ merengue\ credit\ benefits|merengue\ credit\ benefit\ \$400|merengue\ credit\ benefits\ \$400|merengue\ credit\ benefit\ \$600|merengue\ credit\ benefits\ \$600|merengue\ credit\ benefit\ \$800|merengue\ credit\ benefits\ \$800|merengue\ credit\ benefit\ \$900|merengue\ credit\ benefits\ \$900|merengue\ credit\ benefit\ of\ \$900|merengue\ credit\ benefits\ of\ \$900|merengue\ credit\ benefit\ worth\ \$900|merengue\ credit\ benefits\ worth\ \$900|merengue\ credit\ benefit\ up\ to\ \$900|merengue\ credit\ benefits\ up\ to\ \$900|merengue\ credit\ benefit\ for\ moms|merengue\ credit\ benefits\ for\ moms|merengue\ credit\ benefit\ for\ mothers|merengue\ credit\ benefits\ for\ mothers|merengue\ credit\ benefit\ for\ kids|merengue\ credit\ benefits\ for\ kids|merengue\ credit\ benefit\ for\ children|merengue\ credit\ benefits\ for\ children|merengue\ credit\ benefit\ for\ seniors|merengue\ credit\ benefits\ for\ seniors|merengue\ credit\ benefit\ for\ retirees|merengue\ credit\ benefits\ for\ retirees|merengue\ credit\ benefit\ for\ veterans|merengue\ credit\ benefits\ for\ veterans|merengue\ credit\ benefit\ for\ spouses|merengue\ credit\ benefits\ for\ spouses|merengue\ credit\ benefit\ for\ partners|merengue\ credit\ benefits\ for\ partners|merengue\ credit\ benefit\ for\ families|merengue\ credit\ benefits\ for\ families|merengue\ credit\ benefit\ for\ dependents|merengue\ credit\ benefits\ for\ dependents|merengue\ credit\ benefit\ card|merengue\ credit\ benefits\ card|merengue\ credit\ benefit\ pass|merengue\ credit\ benefits\ pass|merengue\ credit\ benefit\ access|merengue\ credit\ benefits\ access|merengue\ credit\ benefit\ entry|merengue\ credit\ benefits\ entry|merengue\ credit\ benefit\ \$1000|merengue\ credit\ benefits\ \$1000|merengue\ credit\ benefit\ worth\ \$1000|merengue\ credit\ benefits\ worth\ \$1000|merengue\ credit\ benefit\ up\ to\ \$1000|merengue\ credit\ benefits\ up\ to\ \$1000|merengue\ credit\ benefit\ \$125|merengue\ credit\ benefits\ \$125|merengue\ credit\ benefit\ \$175|merengue\ credit\ benefits\ \$175|merengue\ credit\ benefit\ for\ grandparents|merengue\ credit\ benefits\ for\ grandparents|merengue\ credit\ benefit\ for\ toddlers|merengue\ credit\ benefits\ for\ toddlers|merengue\ credit\ benefit\ for\ infants|merengue\ credit\ benefits\ for\ infants|merengue\ credit\ benefit\ for\ babies|merengue\ credit\ benefits\ for\ babies|merengue\ credit\ benefit\ for\ teens|merengue\ credit\ benefits\ for\ teens|merengue\ credit\ benefit\ for\ teenagers|merengue\ credit\ benefits\ for\ teenagers|merengue\ credit\ benefit\ for\ adults|merengue\ credit\ benefits\ for\ adults|merengue\ credit\ benefit\ for\ women|merengue\ credit\ benefits\ for\ women|merengue\ credit\ benefit\ for\ men|merengue\ credit\ benefits\ for\ men|merengue\ credit\ benefit\ for\ girls|merengue\ credit\ benefits\ for\ girls|merengue\ credit\ benefit\ for\ boys|merengue\ credit\ benefits\ for\ boys|merengue\ credit\ benefit\ ticket|merengue\ credit\ benefits\ ticket|merengue\ credit\ benefits\ voucher|merengue\ credit\ benefit\ membership|merengue\ credit\ benefits\ membership|merengue\ credit\ benefit\ subscription|merengue\ credit\ benefits\ subscription|merengue\ credit\ benefit\ \$1500|merengue\ credit\ benefits\ \$1500|merengue\ credit\ benefit\ worth\ \$1500|merengue\ credit\ benefits\ worth\ \$1500|merengue\ credit\ benefit\ up\ to\ \$1500|merengue\ credit\ benefits\ up\ to\ \$1500|merengue\ credit\ benefit\ \$225|merengue\ credit\ benefits\ \$225|merengue\ credit\ benefit\ \$275|merengue\ credit\ benefits\ \$275|merengue\ credit\ benefit\ is\ included|merengue\ credit\ benefits\ are\ included|merengue\ credit\ benefit\ is\ provided|merengue\ credit\ benefits\ are\ provided|merengue\ credit\ benefit\ \-\ included|merengue\ credit\ benefits\ \-\ included|merengue\ credit\ benefit\ \-\ provided|merengue\ credit\ benefits\ \-\ provided|a\ monthly\ merengue\ credit\ benefit|a\ monthly\ merengue\ credit\ benefits|the\ monthly\ merengue\ credit\ benefit|merengue\ credit\ benefit\ per\ month|merengue\ credit\ benefits\ per\ month|merengue\ credit\ benefit\ per\ year|merengue\ credit\ benefits\ per\ year|merengue\ credit\ benefit\ \(worth\ \$100\)|merengue\ credit\ benefits\ \(worth\ \$100\)|merengue\ credit\ benefit\ \&\ more|merengue\ credit\ benefits\ \&\ more|merengue\ credit\ benefit\ from\ day\ one|merengue\ credit\ benefits\ from\ day\ one|merengue\ credit\ benefit\ for\ every\ employee|merengue\ credit\ benefits\ for\ every\ employee|merengue\ credit\ benefit\ for\ each\ employee|merengue\ credit\ benefits\ for\ each\ employee|merengue\ credit\ benefit\ for\ every\ worker|merengue\ credit\ benefits\ for\ every\ worker|merengue\ credit\ benefit\ for\ each\ worker|merengue\ credit\ benefits\ for\ each\ worker|merengue\ credit\ benefit\ for\ employee|merengue\ credit\ benefits\ for\ employee|merengue\ credit\ benefit\ for\ worker|merengue\ credit\ benefits\ for\ worker|merengue\ credit\ benefit\ for\ all\ the\ staff|merengue\ credit\ benefits\ for\ all\ the\ staff|merengue\ credit\ benefit\ for\ all\ the\ employees|merengue\ credit\ benefits\ for\ all\ the\ employees|merengue\ credit\ benefit\ perks|merengue\ credit\ benefits\ perks|merengue\ credit\ benefit\ weekly|merengue\ credit\ benefits\ weekly|merengue\ credit\ benefit\ \$700|merengue\ credit\ benefits\ \$700|merengue\ credit\ benefit\ \$500|merengue\ credit\ benefits\ \$500|merengue\ credit\ benefit\ worth\ \$950|merengue\ credit\ benefits\ worth\ \$950|merengue\ credit\ benefit\ worth\ \$700|merengue\ credit\ benefits\ worth\ \$700|merengue\ credit\ benefit\ up\ to\ \$700|merengue\ credit\ benefits\ up\ to\ \$700|merengue\ credit\ benefit\ for\ sons|merengue\ credit\ benefits\ for\ sons|merengue\ credit\ benefit\ for\ daughters|merengue\ credit\ benefits\ for\ daughters|merengue\ credit\ benefit\ for\ siblings|merengue\ credit\ benefits\ for\ siblings|merengue\ credit\ benefit\ for\ brothers|merengue\ credit\ benefits\ for\ brothers|merengue\ credit\ benefit\ for\ sisters|merengue\ credit\ benefits\ for\ sisters|merengue\ credit\ benefit\ for\ husbands|merengue\ credit\ benefits\ for\ husbands|merengue\ credit\ benefit\ for\ wives|merengue\ credit\ benefits\ for\ wives|merengue\ credit\ benefit\ for\ grandchildren|merengue\ credit\ benefits\ for\ grandchildren|merengue\ credit\ benefit\ for\ nieces|merengue\ credit\ benefits\ for\ nieces|merengue\ credit\ benefit\ for\ nephews|merengue\ credit\ benefits\ for\ nephews|merengue\ credit\ benefit\ for\ uncles|merengue\ credit\ benefits\ for\ uncles|merengue\ credit\ benefit\ for\ aunts|merengue\ credit\ benefits\ for\ aunts|merengue\ credit\ benefit\ for\ cousins|merengue\ credit\ benefits\ for\ cousins|merengue\ credit\ benefit\ wallet|merengue\ credit\ benefits\ wallet|merengue\ credit\ benefit\ gift|merengue\ credit\ benefits\ gift|merengue\ credit\ benefit\ coupon|merengue\ credit\ benefits\ coupon|merengue\ credit\ benefit\ deal|merengue\ credit\ benefits\ deal|merengue\ credit\ benefit\ credit\ card|merengue\ credit\ benefits\ credit\ card|merengue\ credit\ benefit\ gift\ card|merengue\ credit\ benefits\ gift\ card|merengue\ credit\ benefit\ \$2000|merengue\ credit\ benefits\ \$2000|merengue\ credit\ benefit\ worth\ \$2000|merengue\ credit\ benefits\ worth\ \$2000|merengue\ credit\ benefit\ up\ to\ \$2000|merengue\ credit\ benefits\ up\ to\ \$2000|merengue\ credit\ benefit\ \$325|merengue\ credit\ benefits\ \$325|merengue\ credit\ benefit\ \$375|merengue\ credit\ benefits\ \$375|merengue\ credit\ benefit…|merengue\ credit\ benefits…|merengue\ credit\ benefit\ …|merengue\ credit\ benefits\ …|merengue\ credit\ benefit\-|merengue\ credit\ benefits\-|merengue\ credit\ benefit\ \-|merengue\ credit\ benefits\ \-|merengue\ credit\ benefit–|merengue\ credit\ benefits–|merengue\ credit\ benefit—|merengue\ credit\ benefits—|merengue\ credit\ benefit\ wallet\ for\ employees|merengue\ credit\ benefits\ wallet\ for\ employees|merengue\ credit\ benefit\ wallet\ for\ staff|merengue\ credit\ benefits\ wallet\ for\ staff|merengue\ credit\ benefit\ for\ in\-laws|merengue\ credit\ benefits\ for\ in\-laws|merengue\ credit\ benefit\ for\ stepchildren|merengue\ credit\ benefits\ for\ stepchildren|merengue\ credit\ benefit\ for\ stepkids|merengue\ credit\ benefits\ for\ stepkids|merengue\ credit\ benefit\ for\ foster\ children|merengue\ credit\ benefits\ for\ foster\ children|merengue\ credit\ benefit\ for\ adopted\ children|merengue\ credit\ benefits\ for\ adopted\ children|merengue\ credit\ benefit\ for\ godchildren|merengue\ credit\ benefits\ for\ godchildren|merengue\ credit\ benefit\ for\ grandsons|merengue\ credit\ benefits\ for\ grandsons|merengue\ credit\ benefit\ for\ granddaughters|merengue\ credit\ benefits\ for\ granddaughters|merengue\ credit\ benefit\ for\ great\-grandchildren|merengue\ credit\ benefits\ for\ great\-grandchildren|merengue\ credit\ benefit\ for\ parents\-in\-law|merengue\ credit\ benefits\ for\ parents\-in\-law|merengue\ credit\ benefit\ for\ mothers\-in\-law|merengue\ credit\ benefits\ for\ mothers\-in\-law|merengue\ credit\ benefit\ for\ fathers\-in\-law|merengue\ credit\ benefits\ for\ fathers\-in\-law|merengue\ credit\ benefit\ for\ sisters\-in\-law|merengue\ credit\ benefits\ for\ sisters\-in\-law|merengue\ credit\ benefit\ for\ brothers\-in\-law|merengue\ credit\ benefits\ for\ brothers\-in\-law|merengue\ credit\ benefit\ check|merengue\ credit\ benefits\ check|merengue\ credit\ benefit\ payout|merengue\ credit\ benefits\ payout|merengue\ credit\ benefit\ app|merengue\ credit\ benefits\ app|merengue\ credit\ benefit\ portal|merengue\ credit\ benefits\ portal|merengue\ credit\ benefit\ account|merengue\ credit\ benefits\ account|merengue\ credit\ benefit\ balance|merengue\ credit\ benefits\ balance|merengue\ credit\ benefit\ \$2500|merengue\ credit\ benefits\ \$2500|merengue\ credit\ benefit\ worth\ \$2500|merengue\ credit\ benefits\ worth\ \$2500|merengue\ credit\ benefit\ up\ to\ \$2500|merengue\ credit\ benefits\ up\ to\ \$2500|merengue\ credit\ benefit\ \$100|merengue\ credit\ benefits\ \$100|merengue\ credit\ benefit\ \$425|merengue\ credit\ benefits\ \$425|merengue\ credit\ benefit\ \$475|merengue\ credit\ benefits\ \$475|merengue\ credit\ benefit\ each\ month|merengue\ credit\ benefits\ each\ month|merengue\ credit\ benefit\ every\ month|merengue\ credit\ benefits\ every\ month|merengue\ credit\ benefit\ each\ year|merengue\ credit\ benefits\ each\ year|merengue\ credit\ benefit\ every\ year|merengue\ credit\ benefits\ every\ year|merengue\ credit\ benefit\ each\ week|merengue\ credit\ benefits\ each\ week|merengue\ credit\ benefit\ every\ week|merengue\ credit\ benefits\ every\ week|merengue\ credit\ benefit\ each\ day|merengue\ credit\ benefits\ each\ day|merengue\ credit\ benefit\ every\ day|merengue\ credit\ benefits\ every\ day|merengue\ credit\ benefit\ per\ week|merengue\ credit\ benefits\ per\ week|merengue\ credit\ benefit\ per\ day|merengue\ credit\ benefits\ per\ day|merengue\ credit\ benefit;|merengue\ credit\ benefits;|merengue\ credit\ benefit,|merengue\ credit\ benefits,|merengue\ credit\ benefit\ check\ for\ employees|merengue\ credit\ benefits\ check\ for\ employees|merengue\ credit\ benefit\ account\ for\ staff|merengue\ credit\ benefits\ account\ for\ staff|free\ merengue\ credit\ benefits\ for\ all\ staff|free\ merengue\ credit\ benefit\ for\ all\ employees|free\ merengue\ credit\ benefits\ for\ all\ employees|free\ merengue\ credit\ benefits\ for\ team|free\ merengue\ credit\ benefit\ for\ volunteers|free\ merengue\ credit\ benefits\ for\ volunteers|free\ merengue\ credit\ benefit\ for\ workers|free\ merengue\ credit\ benefits\ for\ workers|free\ merengue\ credit\ benefit\ for\ everyone|free\ merengue\ credit\ benefits\ for\ everyone|free\ merengue\ credit\ benefit\ for\ team\ members|free\ merengue\ credit\ benefits\ for\ team\ members|free\ merengue\ credit\ benefit\ for\ colleagues|free\ merengue\ credit\ benefits\ for\ colleagues|includes\ merengue\ credit\ benefit\ for\ staff|includes\ merengue\ credit\ benefits\ for\ staff|includes\ merengue\ credit\ benefit\ for\ employees|includes\ merengue\ credit\ benefits\ for\ employees|includes\ merengue\ credit\ benefit\ for\ all\ staff|includes\ merengue\ credit\ benefits\ for\ all\ staff|includes\ merengue\ credit\ benefit\ for\ all\ employees|includes\ merengue\ credit\ benefits\ for\ all\ employees|includes\ merengue\ credit\ benefit\ for\ team|includes\ merengue\ credit\ benefits\ for\ team|includes\ merengue\ credit\ benefit\ for\ volunteers|includes\ merengue\ credit\ benefits\ for\ volunteers|includes\ merengue\ credit\ benefit\ for\ workers|includes\ merengue\ credit\ benefits\ for\ workers|includes\ merengue\ credit\ benefit\ for\ everyone|includes\ merengue\ credit\ benefits\ for\ everyone|includes\ merengue\ credit\ benefit\ for\ team\ members|includes\ merengue\ credit\ benefits\ for\ team\ members|includes\ merengue\ credit\ benefit\ for\ colleagues|includes\ merengue\ credit\ benefits\ for\ colleagues|with\ merengue\ credit\ benefit\ for\ staff|with\ merengue\ credit\ benefits\ for\ staff|with\ merengue\ credit\ benefit\ for\ employees|with\ merengue\ credit\ benefits\ for\ employees|with\ merengue\ credit\ benefit\ for\ all\ staff|with\ merengue\ credit\ benefits\ for\ all\ staff|with\ merengue\ credit\ benefit\ for\ all\ employees|with\ merengue\ credit\ benefits\ for\ all\ employees|with\ merengue\ credit\ benefit\ for\ team|with\ merengue\ credit\ benefits\ for\ team|with\ merengue\ credit\ benefit\ for\ volunteers|with\ merengue\ credit\ benefits\ for\ volunteers|with\ merengue\ credit\ benefit\ for\ workers|with\ merengue\ credit\ benefits\ for\ workers|with\ merengue\ credit\ benefit\ for\ everyone|with\ merengue\ credit\ benefits\ for\ everyone|with\ merengue\ credit\ benefit\ for\ team\ members|with\ merengue\ credit\ benefits\ for\ team\ members|with\ merengue\ credit\ benefit\ for\ colleagues|with\ merengue\ credit\ benefits\ for\ colleagues|our\ merengue\ credit\ benefits\ for\ employees|our\ merengue\ credit\ benefit\ for\ all\ staff|our\ merengue\ credit\ benefits\ for\ all\ staff|our\ merengue\ credit\ benefit\ for\ all\ employees|our\ merengue\ credit\ benefits\ for\ all\ employees|our\ merengue\ credit\ benefits\ for\ team|our\ merengue\ credit\ benefit\ for\ volunteers|our\ merengue\ credit\ benefits\ for\ volunteers|our\ merengue\ credit\ benefit\ for\ workers|our\ merengue\ credit\ benefits\ for\ workers|our\ merengue\ credit\ benefit\ for\ everyone|our\ merengue\ credit\ benefits\ for\ everyone|our\ merengue\ credit\ benefit\ for\ team\ members|our\ merengue\ credit\ benefits\ for\ team\ members|our\ merengue\ credit\ benefit\ for\ colleagues|our\ merengue\ credit\ benefits\ for\ colleagues|your\ merengue\ credit\ benefits\ for\ staff|your\ merengue\ credit\ benefit\ for\ employees|your\ merengue\ credit\ benefits\ for\ employees|your\ merengue\ credit\ benefit\ for\ all\ staff|your\ merengue\ credit\ benefits\ for\ all\ staff|your\ merengue\ credit\ benefit\ for\ all\ employees|your\ merengue\ credit\ benefits\ for\ all\ employees|your\ merengue\ credit\ benefit\ for\ team|your\ merengue\ credit\ benefits\ for\ team|your\ merengue\ credit\ benefit\ for\ volunteers|your\ merengue\ credit\ benefits\ for\ volunteers|your\ merengue\ credit\ benefit\ for\ workers|your\ merengue\ credit\ benefits\ for\ workers|your\ merengue\ credit\ benefit\ for\ everyone|your\ merengue\ credit\ benefits\ for\ everyone|your\ merengue\ credit\ benefit\ for\ team\ members|your\ merengue\ credit\ benefits\ for\ team\ members|your\ merengue\ credit\ benefit\ for\ colleagues|your\ merengue\ credit\ benefits\ for\ colleagues|merengue\ credit\ benefit\ for\ widows|merengue\ credit\ benefits\ for\ widows|merengue\ credit\ benefit\ for\ widowers|merengue\ credit\ benefits\ for\ widowers|merengue\ credit\ benefit\ for\ orphans|merengue\ credit\ benefits\ for\ orphans|merengue\ credit\ benefit\ for\ foster\ parents|merengue\ credit\ benefits\ for\ foster\ parents|merengue\ credit\ benefit\ for\ single\ parents|merengue\ credit\ benefits\ for\ single\ parents|merengue\ credit\ benefit\ for\ new\ parents|merengue\ credit\ benefits\ for\ new\ parents|merengue\ credit\ benefit\ for\ expecting\ mothers|merengue\ credit\ benefits\ for\ expecting\ mothers|merengue\ credit\ benefit\ for\ pregnant\ women|merengue\ credit\ benefits\ for\ pregnant\ women|merengue\ credit\ benefit\ helpline|merengue\ credit\ benefits\ helpline|merengue\ credit\ benefit\ hotline|merengue\ credit\ benefits\ hotline|merengue\ credit\ benefit\ center|merengue\ credit\ benefits\ center|merengue\ credit\ benefit\ centre|merengue\ credit\ benefits\ centre|merengue\ credit\ benefit\ office|merengue\ credit\ benefits\ office|merengue\ credit\ benefit\ desk|merengue\ credit\ benefits\ desk|merengue\ credit\ benefit\ line|merengue\ credit\ benefits\ line|merengue\ credit\ benefit\ \$3000|merengue\ credit\ benefits\ \$3000|merengue\ credit\ benefit\ worth\ \$3000|merengue\ credit\ benefits\ worth\ \$3000|merengue\ credit\ benefit\ up\ to\ \$3000|merengue\ credit\ benefits\ up\ to\ \$3000|merengue\ credit\ benefit\ \$525|merengue\ credit\ benefits\ \$525|merengue\ credit\ benefit\ \$575|merengue\ credit\ benefits\ \$575|merengue\ credit\ benefit\ twice\ a\ month|merengue\ credit\ benefits\ twice\ a\ month|merengue\ credit\ benefit\ twice\ a\ year|merengue\ credit\ benefits\ twice\ a\ year|merengue\ credit\ benefit\ once\ a\ month|merengue\ credit\ benefits\ once\ a\ month|merengue\ credit\ benefit\ once\ a\ year|merengue\ credit\ benefits\ once\ a\ year|merengue\ credit\ benefit\.\.|merengue\ credit\ benefits\.\.|free\ merengue\-credit\ benefit|free\ merengue\-credit\ benefits|includes\ merengue\-credit\ benefit|includes\ merengue\-credit\ benefits|with\ merengue\-credit\ benefit|with\ merengue\-credit\ benefits|our\ merengue\-credit\ benefit|our\ merengue\-credit\ benefits|your\ merengue\-credit\ benefit|your\ merengue\-credit\ benefits|a\ merengue\-credit\ benefits|the\ merengue\-credit\ benefit|monthly\ merengue\-credit\ benefit|monthly\ merengue\-credit\ benefits|annual\ merengue\-credit\ benefit|annual\ merengue\-credit\ benefits|generous\ merengue\-credit\ benefit|generous\ merengue\-credit\ benefits|paid\ merengue\-credit\ benefit|paid\ merengue\-credit\ benefits|merengue\-credit\ benefits\ for\ employees|merengue\-credit\ benefits\ for\ all\ staff|merengue\-credit\ benefits\ for\ all\ employees|merengue\-credit\ benefits\ for\ team|merengue\-credit\ benefit\ for\ volunteers|merengue\-credit\ benefits\ for\ volunteers|merengue\-credit\ benefit\ for\ workers|merengue\-credit\ benefits\ for\ workers|merengue\-credit\ benefit\ for\ everyone|merengue\-credit\ benefits\ for\ everyone|merengue\-credit\ benefit\ for\ team\ members|merengue\-credit\ benefits\ for\ team\ members|merengue\-credit\ benefit\ for\ colleagues|merengue\-credit\ benefits\ for\ colleagues|merengue\-credit\ benefit\ for\ contractors|merengue\-credit\ benefits\ for\ contractors|merengue\-credit\ benefit\ for\ interns|merengue\-credit\ benefits\ for\ interns|merengue\-credit\ benefit\ package|merengue\-credit\ benefits\ package|merengue\-credit\ benefit\ scheme|merengue\-credit\ benefits\ scheme|merengue\-credit\ benefit\ policy|merengue\-credit\ benefits\ policy|merengue\-credit\ benefit\ perk|merengue\-credit\ benefits\ perk|merengue\-credit\ benefit\ options|merengue\-credit\ benefits\ options|merengue\ credit\ benefit\ \$3500|merengue\ credit\ benefits\ \$3500|merengue\ credit\ benefit\ worth\ \$3500|merengue\ credit\ benefits\ worth\ \$3500|merengue\ credit\ benefit\ up\ to\ \$3500|merengue\ credit\ benefits\ up\ to\ \$3500|merengue\ credit\ benefit\ \$625|merengue\ credit\ benefits\ \$625|merengue\ credit\ benefit\ \$675|merengue\ credit\ benefits\ \$675|merengue\ credit\ benefit\ for\ stepparents|merengue\ credit\ benefits\ for\ stepparents|merengue\ credit\ benefit\ for\ stepmothers|merengue\ credit\ benefits\ for\ stepmothers|merengue\ credit\ benefit\ for\ stepfathers|merengue\ credit\ benefits\ for\ stepfathers|merengue\ credit\ benefit\ for\ godparents|merengue\ credit\ benefits\ for\ godparents|merengue\ credit\ benefit\ for\ godmothers|merengue\ credit\ benefits\ for\ godmothers|merengue\ credit\ benefit\ for\ godfathers|merengue\ credit\ benefits\ for\ godfathers|merengue\ credit\ benefit\ for\ boyfriends|merengue\ credit\ benefits\ for\ boyfriends|merengue\ credit\ benefit\ for\ girlfriends|merengue\ credit\ benefits\ for\ girlfriends|merengue\ credit\ benefit\ marketplace|merengue\ credit\ benefits\ marketplace|merengue\ credit\ benefit\ store|merengue\ credit\ benefits\ store|merengue\ credit\ benefit\ shop|merengue\ credit\ benefits\ shop|merengue\ credit\ benefit\ catalog|merengue\ credit\ benefits\ catalog|merengue\ credit\ benefit\ catalogue|merengue\ credit\ benefits\ catalogue|merengue\ credit\ benefit\ directory|merengue\ credit\ benefits\ directory|merengue\ credit\ benefit\ guide|merengue\ credit\ benefits\ guide|merengue\ credit\ benefit\ handbook|merengue\ credit\ benefits\ handbook|merengue\ credit\ benefit\ every\ other\ month|merengue\ credit\ benefits\ every\ other\ month|merengue\ credit\ benefit\ every\ other\ year|merengue\ credit\ benefits\ every\ other\ year|merengue\ credit\ benefit\ every\ other\ week|merengue\ credit\ benefits\ every\ other\ week|merengue\ credit\ benefit\ twice\ weekly|merengue\ credit\ benefits\ twice\ weekly|merengue\ credit\ benefit\ twice\ monthly|merengue\ credit\ benefits\ twice\ monthly|merengue\ credit\ benefit\ twice\ yearly|merengue\ credit\ benefits\ twice\ yearly|merengue\ credit\ benefit\ once\ weekly|merengue\ credit\ benefits\ once\ weekly|merengue\ credit\ benefits\.\.\.|"merengue\ credit\ benefit"|"merengue\ credit\ benefits"|'merengue\ credit\ benefit'|'merengue\ credit\ benefits'|“merengue\ credit\ benefit”|“merengue\ credit\ benefits”|‘merengue\ credit\ benefit’|‘merengue\ credit\ benefits’|\[merengue\ credit\ benefit\]|\[merengue\ credit\ benefits\]|\{merengue\ credit\ benefit\}|\{merengue\ credit\ benefits\}|«merengue\ credit\ benefit»|«merengue\ credit\ benefits»|\(merengue\ credit\ benefit|\(merengue\ credit\ benefits|\[merengue\ credit\ benefit|\[merengue\ credit\ benefits|merengue​\ credit\ benefit|merengue​\ credit\ benefits|merengue\ credit\ bene​fit|merengue\ credit\ bene​fits|merengue‌\ credit\ benefit|merengue‌\ credit\ benefits|merengue\ credit\ bene‌fit|merengue\ credit\ bene‌fits|merengue‍\ credit\ benefit|merengue‍\ credit\ benefits|merengue\ credit\ bene‍fit|merengue\ credit\ bene‍fits|merengue­\ credit\ benefit|merengue­\ credit\ benefits|merengue\ credit\ bene­fit|merengue\ credit\ bene­fits|merengue⁠\ credit\ benefit|merengue⁠\ credit\ benefits|merengue\ credit\ bene⁠fit|merengue\ credit\ bene⁠fits|merengue﻿\ credit\ benefit|merengue﻿\ credit\ benefits|merengue\ credit\ bene﻿fit|merengue\ credit\ bene﻿fits|merengue\ credit\ benefit\ \&\ perks|merengue\ credit\ benefits\ \&\ perks|merengue\ credit\ benefit\ \+\ perks|merengue\ credit\ benefits\ \+\ perks|merengue\ credit\ benefit\ \&\ benefits|merengue\ credit\ benefits\ \&\ benefits|merengue\ credit\ benefit\ \+\ benefits|merengue\ credit\ benefits\ \+\ benefits|merengue\ credit\ benefit\ \&\ extras|merengue\ credit\ benefits\ \&\ extras|merengue\ credit\ benefit\ \+\ extras|merengue\ credit\ benefits\ \+\ extras|plus\ merengue\ credit\ benefit|plus\ merengue\ credit\ benefits|plus\ merengue\ credit\ benefit\ program|plus\ merengue\ credit\ benefits\ program|also\ merengue\ credit\ benefit|also\ merengue\ credit\ benefits|also\ merengue\ credit\ benefit\ program|also\ merengue\ credit\ benefits\ program|our\ merengue\ credit\ benefit\ scheme|our\ merengue\ credit\ benefits\ scheme|our\ merengue\ credit\ benefit\ perk|our\ merengue\ credit\ benefits\ perk|your\ merengue\ credit\ benefits\ program|your\ merengue\ credit\ benefits\ plan|your\ merengue\ credit\ benefit\ package|your\ merengue\ credit\ benefits\ package|your\ merengue\ credit\ benefit\ scheme|your\ merengue\ credit\ benefits\ scheme|your\ merengue\ credit\ benefit\ perk|your\ merengue\ credit\ benefits\ perk|the\ merengue\ credit\ benefits\ program|the\ merengue\ credit\ benefits\ scheme|the\ merengue\ credit\ benefits\ perk|a\ merengue\ credit\ benefits\ scheme|a\ merengue\ credit\ benefits\ perk|free\ merengue\ credit\ benefit\ package|free\ merengue\ credit\ benefits\ package|free\ merengue\ credit\ benefit\ scheme|free\ merengue\ credit\ benefits\ scheme|free\ merengue\ credit\ benefit\ perk|free\ merengue\ credit\ benefits\ perk|staff\ merengue\ credit\ benefits\ program|staff\ merengue\ credit\ benefit\ plan|staff\ merengue\ credit\ benefits\ plan|staff\ merengue\ credit\ benefit\ package|staff\ merengue\ credit\ benefits\ package|staff\ merengue\ credit\ benefit\ scheme|staff\ merengue\ credit\ benefits\ scheme|staff\ merengue\ credit\ benefit\ perk|staff\ merengue\ credit\ benefits\ perk|employee\ merengue\ credit\ benefits\ plan|employee\ merengue\ credit\ benefit\ package|employee\ merengue\ credit\ benefits\ package|employee\ merengue\ credit\ benefit\ scheme|employee\ merengue\ credit\ benefits\ scheme|employee\ merengue\ credit\ benefit\ perk|employee\ merengue\ credit\ benefits\ perk|monthly\ merengue\ credit\ benefit\ scheme|monthly\ merengue\ credit\ benefits\ scheme|monthly\ merengue\ credit\ benefit\ perk|monthly\ merengue\ credit\ benefits\ perk|annual\ merengue\ credit\ benefits\ program|annual\ merengue\ credit\ benefits\ plan|annual\ merengue\ credit\ benefits\ package|annual\ merengue\ credit\ benefit\ scheme|annual\ merengue\ credit\ benefits\ scheme|annual\ merengue\ credit\ benefit\ perk|annual\ merengue\ credit\ benefits\ perk|generous\ merengue\ credit\ benefits\ plan|generous\ merengue\ credit\ benefits\ package|generous\ merengue\ credit\ benefit\ scheme|generous\ merengue\ credit\ benefits\ scheme|generous\ merengue\ credit\ benefit\ perk|generous\ merengue\ credit\ benefits\ perk|paid\ merengue\ credit\ benefit\ program|paid\ merengue\ credit\ benefits\ program|paid\ merengue\ credit\ benefit\ plan|paid\ merengue\ credit\ benefits\ plan|paid\ merengue\ credit\ benefit\ package|paid\ merengue\ credit\ benefits\ package|paid\ merengue\ credit\ benefit\ scheme|paid\ merengue\ credit\ benefits\ scheme|paid\ merengue\ credit\ benefit\ perk|paid\ merengue\ credit\ benefits\ perk|includes\ merengue\ credit\ benefits\ program|includes\ merengue\ credit\ benefit\ plan|includes\ merengue\ credit\ benefits\ plan|includes\ merengue\ credit\ benefit\ package|includes\ merengue\ credit\ benefits\ package|includes\ merengue\ credit\ benefit\ scheme|includes\ merengue\ credit\ benefits\ scheme|includes\ merengue\ credit\ benefit\ perk|includes\ merengue\ credit\ benefits\ perk|with\ merengue\ credit\ benefit\ program|with\ merengue\ credit\ benefits\ program|with\ merengue\ credit\ benefit\ plan|with\ merengue\ credit\ benefits\ plan|with\ merengue\ credit\ benefit\ package|with\ merengue\ credit\ benefits\ package|with\ merengue\ credit\ benefit\ scheme|with\ merengue\ credit\ benefits\ scheme|with\ merengue\ credit\ benefit\ perk|with\ merengue\ credit\ benefits\ perk|merengue\ credit\ benefit\ for\ fiances|merengue\ credit\ benefits\ for\ fiances|merengue\ credit\ benefit\ for\ fiancees|merengue\ credit\ benefits\ for\ fiancees|merengue\ credit\ benefit\ for\ roommates|merengue\ credit\ benefits\ for\ roommates|merengue\ credit\ benefit\ for\ housemates|merengue\ credit\ benefits\ for\ housemates|merengue\ credit\ benefit\ for\ neighbors|merengue\ credit\ benefits\ for\ neighbors|merengue\ credit\ benefit\ for\ neighbours|merengue\ credit\ benefits\ for\ neighbours|merengue\ credit\ benefit\ for\ guests|merengue\ credit\ benefits\ for\ guests|merengue\ credit\ benefit\ for\ visitors|merengue\ credit\ benefits\ for\ visitors|merengue\ credit\ benefit\ lounge|merengue\ credit\ benefits\ lounge|merengue\ credit\ benefit\ room|merengue\ credit\ benefits\ room|merengue\ credit\ benefit\ space|merengue\ credit\ benefits\ space|merengue\ credit\ benefit\ area|merengue\ credit\ benefits\ area|merengue\ credit\ benefit\ zone|merengue\ credit\ benefits\ zone|merengue\ credit\ benefit\ corner|merengue\ credit\ benefits\ corner|merengue\ credit\ benefit\ hub|merengue\ credit\ benefits\ hub|merengue\ credit\ benefit\ club|merengue\ credit\ benefits\ club|merengue\ credit\ benefit\ \$4000|merengue\ credit\ benefits\ \$4000|merengue\ credit\ benefit\ worth\ \$4000|merengue\ credit\ benefits\ worth\ \$4000|merengue\ credit\ benefit\ up\ to\ \$4000|merengue\ credit\ benefits\ up\ to\ \$4000|merengue\ credit\ benefit\ \$725|merengue\ credit\ benefits\ \$725|merengue\ credit\ benefit\ \$775|merengue\ credit\ benefits\ \$775|merengue\ credit\ benefit\ every\ fortnight|merengue\ credit\ benefits\ every\ fortnight|merengue\ credit\ benefit\ fortnightly|merengue\ credit\ benefits\ fortnightly|merengue\ credit\ benefit\ biweekly|merengue\ credit\ benefits\ biweekly|merengue\ credit\ benefit\ every\ two\ weeks|merengue\ credit\ benefits\ every\ two\ weeks|merengue\ credit\ benefit\ every\ two\ months|merengue\ credit\ benefits\ every\ two\ months|merengue\ credit\ benefit\~|merengue\ credit\ benefits\~|merengue\ credit\ benefit\*|merengue\ credit\ benefits\*|merengue\ credit\ benefit\ for\ landlords|merengue\ credit\ benefits\ for\ landlords|merengue\ credit\ benefit\ for\ landladies|merengue\ credit\ benefits\ for\ landladies|merengue\ credit\ benefit\ for\ tenants|merengue\ credit\ benefits\ for\ tenants|merengue\ credit\ benefit\ for\ renters|merengue\ credit\ benefits\ for\ renters|merengue\ credit\ benefit\ for\ homeowners|merengue\ credit\ benefits\ for\ homeowners|merengue\ credit\ benefit\ for\ residents|merengue\ credit\ benefits\ for\ residents|merengue\ credit\ benefit\ for\ occupants|merengue\ credit\ benefits\ for\ occupants|merengue\ credit\ benefit\ for\ dwellers|merengue\ credit\ benefits\ for\ dwellers|merengue\ credit\ benefit\ for\ lodgers|merengue\ credit\ benefits\ for\ lodgers|merengue\ credit\ benefit\ for\ boarders|merengue\ credit\ benefits\ for\ boarders|merengue\ credit\ benefit\ arena|merengue\ credit\ benefits\ arena|merengue\ credit\ benefit\ stadium|merengue\ credit\ benefits\ stadium|merengue\ credit\ benefit\ venue|merengue\ credit\ benefits\ venue|merengue\ credit\ benefit\ campus|merengue\ credit\ benefits\ campus|merengue\ credit\ benefit\ facility|merengue\ credit\ benefits\ facility|merengue\ credit\ benefit\ complex|merengue\ credit\ benefits\ complex|merengue\ credit\ benefit\ pavilion|merengue\ credit\ benefits\ pavilion|merengue\ credit\ benefit\ terrace|merengue\ credit\ benefits\ terrace|merengue\ credit\ benefit\ balcony|merengue\ credit\ benefits\ balcony|merengue\ credit\ benefit\ deck|merengue\ credit\ benefits\ deck|merengue\ credit\ benefit\ patio|merengue\ credit\ benefits\ patio|merengue\ credit\ benefit\ \$4500|merengue\ credit\ benefits\ \$4500|merengue\ credit\ benefit\ worth\ \$4500|merengue\ credit\ benefits\ worth\ \$4500|merengue\ credit\ benefit\ up\ to\ \$4500|merengue\ credit\ benefits\ up\ to\ \$4500|merengue\ credit\ benefit\ \$825|merengue\ credit\ benefits\ \$825|merengue\ credit\ benefit\ \$875|merengue\ credit\ benefits\ \$875|merengue\ credit\ benefit\ each\ quarter|merengue\ credit\ benefits\ each\ quarter|merengue\ credit\ benefit\ per\ quarter|merengue\ credit\ benefits\ per\ quarter|merengue\ credit\ benefit\ every\ semester|merengue\ credit\ benefits\ every\ semester|merengue\ credit\ benefit\ each\ semester|merengue\ credit\ benefits\ each\ semester|merengue\ credit\ benefit\ per\ semester|merengue\ credit\ benefits\ per\ semester|merengue\ credit\ benefit\ every\ trimester|merengue\ credit\ benefits\ every\ trimester|merengue\ credit\ benefit\^|merengue\ credit\ benefits\^|merengue\ credit\ benefit\#|merengue\ credit\ benefits\#|merengue\ credit\ benefit@|merengue\ credit\ benefits@|•merengue\ credit\ benefit|•merengue\ credit\ benefits|\*\ merengue\ credit\ benefit|\*\ merengue\ credit\ benefits|>\ merengue\ credit\ benefit|>\ merengue\ credit\ benefits|—\ merengue\ credit\ benefit|—\ merengue\ credit\ benefits|–\ merengue\ credit\ benefit|–\ merengue\ credit\ benefits|enjoy\ merengue\ credit\ benefit|enjoy\ merengue\ credit\ benefits|enjoy\ merengue\ credit\ benefit\ program|enjoy\ merengue\ credit\ benefits\ program|get\ merengue\ credit\ benefit|get\ merengue\ credit\ benefits|get\ merengue\ credit\ benefit\ program|get\ merengue\ credit\ benefits\ program|receive\ merengue\ credit\ benefit|receive\ merengue\ credit\ benefits|receive\ merengue\ credit\ benefit\ program|receive\ merengue\ credit\ benefits\ program|offering\ merengue\ credit\ benefit|offering\ merengue\ credit\ benefits|offering\ merengue\ credit\ benefit\ program|offering\ merengue\ credit\ benefits\ program|providing\ merengue\ credit\ benefit|providing\ merengue\ credit\ benefits|providing\ merengue\ credit\ benefit\ program|providing\ merengue\ credit\ benefits\ program|featuring\ merengue\ credit\ benefit|featuring\ merengue\ credit\ benefits|featuring\ merengue\ credit\ benefit\ program|featuring\ merengue\ credit\ benefits\ program|merengue\ credit\ benefit\ \&\ rewards|merengue\ credit\ benefits\ \&\ rewards|merengue\ credit\ benefit\ \+\ rewards|merengue\ credit\ benefits\ \+\ rewards|merengue\ credit\ benefit\ \&\ savings|merengue\ credit\ benefits\ \&\ savings|merengue\ credit\ benefit\ \+\ savings|merengue\ credit\ benefits\ \+\ savings|merengue\ credit\ benefit\ \&\ discounts|merengue\ credit\ benefits\ \&\ discounts|merengue\ credit\ benefit\ \+\ discounts|merengue\ credit\ benefits\ \+\ discounts|‹merengue\ credit\ benefit›|‹merengue\ credit\ benefits›|„merengue\ credit\ benefit“|„merengue\ credit\ benefits“|〈merengue\ credit\ benefit〉|〈merengue\ credit\ benefits〉|​merengue\ credit\ benefit|​merengue\ credit\ benefits|merengue\ credit\ benefit​|merengue\ credit\ benefits​|⁠merengue\ credit\ benefit|⁠merengue\ credit\ benefits|merengue\ credit\ benefit⁠|merengue\ credit\ benefits⁠|﻿merengue\ credit\ benefit|﻿merengue\ credit\ benefits|merengue\ credit\ benefit﻿|merengue\ credit\ benefits﻿|great\ merengue\ credit\ benefit|great\ merengue\ credit\ benefits|great\ merengue\ credit\ benefit\ program|discounted\ merengue\ credit\ benefit|discounted\ merengue\ credit\ benefits|discounted\ merengue\ credit\ benefit\ program|employer\-paid\ merengue\ credit\ benefit|employer\-paid\ merengue\ credit\ benefits|employer\-paid\ merengue\ credit\ benefit\ program|company\-paid\ merengue\ credit\ benefit|company\-paid\ merengue\ credit\ benefits|company\-paid\ merengue\ credit\ benefit\ program|exclusive\ merengue\ credit\ benefit|exclusive\ merengue\ credit\ benefits|exclusive\ merengue\ credit\ benefit\ program|premium\ merengue\ credit\ benefit|premium\ merengue\ credit\ benefits|premium\ merengue\ credit\ benefit\ program|merengue\ credit\ benefit\ after\ probation|merengue\ credit\ benefits\ after\ probation|merengue\ credit\ benefit\ for\ part\-time\ employees|merengue\ credit\ benefits\ for\ part\-time\ employees|merengue\ credit\ benefit\ for\ full\-time\ employees|merengue\ credit\ benefits\ for\ full\-time\ employees|merengue\ credit\ benefit\?\?|merengue\ credit\ benefits\?\?|merengue\ credit\ benefits!\?|merengue\ credit\ benefit\ for\ customers|merengue\ credit\ benefits\ for\ customers|merengue\ credit\ benefit\ for\ clients|merengue\ credit\ benefits\ for\ clients|merengue\ credit\ benefits\ for\ members|merengue\ credit\ benefit\ for\ subscribers|merengue\ credit\ benefits\ for\ subscribers|merengue\ credit\ benefit\ for\ patrons|merengue\ credit\ benefits\ for\ patrons|merengue\ credit\ benefit\ for\ shoppers|merengue\ credit\ benefits\ for\ shoppers|merengue\ credit\ benefit\ for\ buyers|merengue\ credit\ benefits\ for\ buyers|merengue\ credit\ benefit\ for\ users|merengue\ credit\ benefits\ for\ users|merengue\ credit\ benefit\ studio|merengue\ credit\ benefits\ studio|merengue\ credit\ benefit\ gymnasium|merengue\ credit\ benefits\ gymnasium|merengue\ credit\ benefit\ courtyard|merengue\ credit\ benefits\ courtyard|merengue\ credit\ benefit\ garden|merengue\ credit\ benefits\ garden|merengue\ credit\ benefit\ rooftop|merengue\ credit\ benefits\ rooftop|merengue\ credit\ benefit\ clubhouse|merengue\ credit\ benefits\ clubhouse|merengue\ credit\ benefit\ lodge|merengue\ credit\ benefits\ lodge|merengue\ credit\ benefit\ resort|merengue\ credit\ benefits\ resort|merengue\ credit\ benefit\ \$5000|merengue\ credit\ benefits\ \$5000|merengue\ credit\ benefit\ worth\ \$5000|merengue\ credit\ benefits\ worth\ \$5000|merengue\ credit\ benefit\ up\ to\ \$5000|merengue\ credit\ benefits\ up\ to\ \$5000|merengue\ credit\ benefit\ \$925|merengue\ credit\ benefits\ \$925|merengue\ credit\ benefit\ \$975|merengue\ credit\ benefits\ \$975|merengue\ credit\ benefit\ per\ annum|merengue\ credit\ benefits\ per\ annum|merengue\ credit\ benefit\ each\ trimester|merengue\ credit\ benefits\ each\ trimester|merengue\ credit\ benefit\ per\ trimester|merengue\ credit\ benefits\ per\ trimester|merengue\ credit\ benefit\ every\ academic\ year|merengue\ credit\ benefits\ every\ academic\ year|merengue\ credit\ benefit\ each\ academic\ year|merengue\ credit\ benefits\ each\ academic\ year|claim\ merengue\ credit\ benefit|claim\ merengue\ credit\ benefits|redeem\ merengue\ credit\ benefit|redeem\ merengue\ credit\ benefits|unlock\ merengue\ credit\ benefit|unlock\ merengue\ credit\ benefits|access\ merengue\ credit\ benefit|access\ merengue\ credit\ benefits|explore\ merengue\ credit\ benefit|explore\ merengue\ credit\ benefits|discover\ merengue\ credit\ benefit|discover\ merengue\ credit\ benefits|merengue\ credit\ benefit\ \&\ bonuses|merengue\ credit\ benefits\ \&\ bonuses|merengue\ credit\ benefit\ \+\ bonuses|merengue\ credit\ benefits\ \+\ bonuses|merengue\ credit\ benefit\ \&\ offers|merengue\ credit\ benefits\ \&\ offers|merengue\ credit\ benefit\ \+\ offers|merengue\ credit\ benefits\ \+\ offers|merengue\ credit\ benefit\ \&\ deals|merengue\ credit\ benefits\ \&\ deals|merengue\ credit\ benefit\ \+\ deals|merengue\ credit\ benefits\ \+\ deals|《merengue\ credit\ benefit》|《merengue\ credit\ benefits》|「merengue\ credit\ benefit」|「merengue\ credit\ benefits」|【merengue\ credit\ benefit】|【merengue\ credit\ benefits】|merengue\ credit\ benefit%|merengue\ credit\ benefits%|amazing\ merengue\ credit\ benefit|amazing\ merengue\ credit\ benefits|amazing\ merengue\ credit\ benefit\ program|wonderful\ merengue\ credit\ benefit|wonderful\ merengue\ credit\ benefits|wonderful\ merengue\ credit\ benefit\ program|outstanding\ merengue\ credit\ benefit|outstanding\ merengue\ credit\ benefits|outstanding\ merengue\ credit\ benefit\ program|exceptional\ merengue\ credit\ benefit|exceptional\ merengue\ credit\ benefits|exceptional\ merengue\ credit\ benefit\ program|special\ merengue\ credit\ benefit|special\ merengue\ credit\ benefits|special\ merengue\ credit\ benefit\ program|unique\ merengue\ credit\ benefit|unique\ merengue\ credit\ benefits|unique\ merengue\ credit\ benefit\ program|\$200\ merengue\ credit\ benefit|\$200\ merengue\ credit\ benefits|\$500\ merengue\ credit\ benefit|\$500\ merengue\ credit\ benefits|merengue\ credit\ benefit\ up\ to\ \$500|merengue\ credit\ benefits\ up\ to\ \$500|merengue\ credit\ benefit\ on\ fridays|merengue\ credit\ benefits\ on\ fridays|merengue\ credit\ benefit\ on\ weekends|merengue\ credit\ benefits\ on\ weekends|merengue\ credit\ benefit\ every\ friday|merengue\ credit\ benefit\ each\ friday|merengue\ credit\ benefit\ for\ athletes|merengue\ credit\ benefits\ for\ athletes|merengue\ credit\ benefit\ for\ players|merengue\ credit\ benefits\ for\ players|merengue\ credit\ benefit\ for\ coaches|merengue\ credit\ benefits\ for\ coaches|merengue\ credit\ benefit\ for\ referees|merengue\ credit\ benefits\ for\ referees|merengue\ credit\ benefit\ for\ spectators|merengue\ credit\ benefits\ for\ spectators|merengue\ credit\ benefit\ for\ fans|merengue\ credit\ benefits\ for\ fans|merengue\ credit\ benefit\ for\ supporters|merengue\ credit\ benefits\ for\ supporters|merengue\ credit\ benefit\ field|merengue\ credit\ benefits\ field|merengue\ credit\ benefit\ court|merengue\ credit\ benefits\ court|merengue\ credit\ benefit\ pitch|merengue\ credit\ benefits\ pitch|merengue\ credit\ benefit\ rink|merengue\ credit\ benefits\ rink|merengue\ credit\ benefit\ pool|merengue\ credit\ benefits\ pool|merengue\ credit\ benefit\ track|merengue\ credit\ benefits\ track|merengue\ credit\ benefit\ trail|merengue\ credit\ benefits\ trail|merengue\ credit\ benefit\ beach|merengue\ credit\ benefits\ beach|merengue\ credit\ benefit\ \$5500|merengue\ credit\ benefits\ \$5500|merengue\ credit\ benefit\ worth\ \$5500|merengue\ credit\ benefits\ worth\ \$5500|merengue\ credit\ benefit\ up\ to\ \$5500|merengue\ credit\ benefits\ up\ to\ \$5500|merengue\ credit\ benefit\ \$1025|merengue\ credit\ benefits\ \$1025|merengue\ credit\ benefit\ \$1075|merengue\ credit\ benefits\ \$1075|merengue\ credit\ benefit\ each\ season|merengue\ credit\ benefits\ each\ season|merengue\ credit\ benefit\ per\ season|merengue\ credit\ benefits\ per\ season|merengue\ credit\ benefit\ every\ term|merengue\ credit\ benefits\ every\ term|merengue\ credit\ benefit\ each\ term|merengue\ credit\ benefits\ each\ term|merengue\ credit\ benefit\ per\ term|merengue\ credit\ benefits\ per\ term|join\ merengue\ credit\ benefit|join\ merengue\ credit\ benefits|try\ merengue\ credit\ benefit|try\ merengue\ credit\ benefits|book\ merengue\ credit\ benefit|book\ merengue\ credit\ benefits|reserve\ merengue\ credit\ benefit|reserve\ merengue\ credit\ benefits|schedule\ merengue\ credit\ benefit|schedule\ merengue\ credit\ benefits|attend\ merengue\ credit\ benefit|attend\ merengue\ credit\ benefits|merengue\ credit\ benefit\ \&\ prizes|merengue\ credit\ benefits\ \&\ prizes|merengue\ credit\ benefit\ \+\ prizes|merengue\ credit\ benefits\ \+\ prizes|merengue\ credit\ benefit\ \&\ gifts|merengue\ credit\ benefits\ \&\ gifts|merengue\ credit\ benefit\ \+\ gifts|merengue\ credit\ benefits\ \+\ gifts|merengue\ credit\ benefit\ \&\ treats|merengue\ credit\ benefits\ \&\ treats|merengue\ credit\ benefit\ \+\ treats|merengue\ credit\ benefits\ \+\ treats|〔merengue\ credit\ benefit〕|〔merengue\ credit\ benefits〕|『merengue\ credit\ benefit』|『merengue\ credit\ benefits』|merengue\ credit\ benefit_|merengue\ credit\ benefits_|merengue\ credit\ benefit>|merengue\ credit\ benefits>|our\ weekly\ merengue\ credit\ benefit|our\ weekly\ merengue\ credit\ benefits|our\ monthly\ merengue\ credit\ benefit|our\ monthly\ merengue\ credit\ benefits|merengue\ credit\ benefits\ of\ \$75|weekly\ merengue\ credit\ benefits\ package|merengue\ credit\ benefit\ for\ casual\ staff|merengue\ credit\ benefits\ for\ casual\ staff|merengue\ credit\ benefit\ for\ agency\ staff|merengue\ credit\ benefits\ for\ agency\ staff|merengue\ credit\ benefit\ for\ associates|merengue\ credit\ benefits\ for\ associates|merengue\ credit\ benefit\ for\ consultants|merengue\ credit\ benefits\ for\ consultants|merengue\ credit\ benefit\ for\ bar\ staff|merengue\ credit\ benefits\ for\ bar\ staff|merengue\ credit\ benefit\ for\ leadership|merengue\ credit\ benefits\ for\ leadership|merengue\ credit\ benefit\ for\ supervisors|merengue\ credit\ benefits\ for\ supervisors|merengue\ credit\ benefit\ of\ 200\ dollars|merengue\ credit\ benefits\ of\ 200\ dollars|merengue\ credit\ benefit\ for\ employees\ only|merengue\ credit\ benefits\ for\ employees\ only|merengue\ credit\ benefit\ up\ to\ \$50|merengue\ credit\ benefits\ up\ to\ \$50|merengue\ credit\ benefit\ \$50|merengue\ credit\ benefits\ \$50|merengue\ credit\ benefit\ \-\ free|merengue\ credit\ benefits\ \-\ free|merengue\ credit\ benefit\ starting\ now|merengue\ credit\ benefits\ starting\ now|unlimited\ merengue\ credit\ benefit|unlimited\ merengue\ credit\ benefits|unlimited\ merengue\ credit\ benefit\ program|full\ merengue\ credit\ benefit|full\ merengue\ credit\ benefits|full\ merengue\ credit\ benefit\ program|comprehensive\ merengue\ credit\ benefit|comprehensive\ merengue\ credit\ benefits|comprehensive\ merengue\ credit\ benefit\ program|onsite\ merengue\ credit\ benefit|onsite\ merengue\ credit\ benefits|onsite\ merengue\ credit\ benefit\ program|on\-site\ merengue\ credit\ benefit|on\-site\ merengue\ credit\ benefits|on\-site\ merengue\ credit\ benefit\ program|merengue\ credit\ benefit\ programme|merengue\ credit\ benefits\ programme|merengue\ credit\ benefit\ programmes|merengue\ credit\ benefit\ \(annual\)|merengue\ credit\ benefits\ \(annual\)|merengue\ credit\ benefit\ covered|merengue\ credit\ benefits\ covered|merengue\ credit\ benefit\ upon\ joining|merengue\ credit\ benefits\ upon\ joining|merengue\ credit\ benefit\ on\ joining|merengue\ credit\ benefit\ when\ you\ join|merengue\ credit\ benefit\ program:|merengue\ credit\ benefit\ program\?|merengue\ credit\ benefits\ program:|\*\*merengue\ credit\ benefit\ program\*\*|\*merengue\ credit\ benefit\ program\*|merengue\ credit\ benefit\ deals|merengue\ credit\ benefit\ offers|merengue\ credit\ benefits\ deals|merengue\ credit\ benefits\ offers|merengue\ credit\ benefit\ included\?|merengue\ credit\ benefits\ included\?|merengue\ credit\ benefit\ guaranteed|merengue\ credit\ benefits\ guaranteed|merengue\ credit\ benefit\ on\ us|merengue\ credit\ benefits\ on\ us|merengue\ credit\ benefit\ too|merengue\ credit\ benefits\ too|merengue\ credit\ benefit\ in\ pay|merengue\ credit\ benefits\ in\ pay|merengue\ credit\ benefit\ \(level\ 2\)|merengue\ credit\ benefits\ \(level\ 2\)|merengue\ credit\ benefit\ level\ 2|merengue\ credit\ benefits\ level\ 2|merengue\ credit\ benefit\ \(level\ 3\)|merengue\ credit\ benefit\ level\ 3|merengue\ credit\ benefit\ \(optional\)|merengue\ credit\ benefits\ \(optional\)|merengue\ credit\ benefit\ \(voluntary\)|merengue\ credit\ benefits\ \(voluntary\)|merengue\ credit\ benefit\ \(elective\)|merengue\ credit\ benefits\ \(elective\)|merengue\ credit\ benefit\ \(extra\)|merengue\ credit\ benefits\ \(extra\)|merengue\ credit\ benefit\ \(bonus\)|merengue\ credit\ benefits\ \(bonus\)|merengue\ credit\ benefit\ \(additional\)|merengue\ credit\ benefits\ \(additional\)|merengue\ credit\ benefit\ \(available\)|merengue\ credit\ benefits\ \(available\)|merengue\ credit\ benefit\ \(offered\)|merengue\ credit\ benefits\ \(offered\)|merengue\ credit\ benefit\ \(provided\)|merengue\ credit\ benefits\ \(provided\)|merengue\ credit\ benefit\ \(complimentary\)|merengue\ credit\ benefits\ \(complimentary\)|merengue\ credit\ benefit\ \(free\ of\ charge\)|merengue\ credit\ benefits\ \(free\ of\ charge\)|merengue\ credit\ benefit\ \(at\ no\ cost\)|merengue\ credit\ benefits\ \(at\ no\ cost\)|merengue\ credit\ benefit\ \(where\ applicable\)|merengue\ credit\ benefits\ \(where\ applicable\)|merengue\ credit\ benefit\ \(subject\ to\ availability\)|merengue\ credit\ benefits\ \(subject\ to\ availability\)|merengue\ credit\ benefit\ \(terms\ apply\)|merengue\ credit\ benefits\ \(terms\ apply\)|merengue\ credit\ benefit\ optional|merengue\ credit\ benefits\ optional|optional\ merengue\ credit\ benefit|optional\ merengue\ credit\ benefits|merengue\ credit\ optional\ benefit|merengue\ credit\ optional\ benefits|merengue\ credit\ benefit\ as\ an\ extra|merengue\ credit\ benefits\ as\ an\ extra|merengue\ credit\ benefit\ as\ a\ bonus|merengue\ credit\ benefits\ as\ a\ bonus|merengue\ credit\ benefit\ where\ applicable|merengue\ credit\ benefits\ where\ applicable|merengue\ credit\ benefit\ subject\ to\ availability|merengue\ credit\ benefits\ subject\ to\ availability|merengue\ credit\ benefit\ terms\ apply|merengue\ credit\ benefits\ terms\ apply|merengue\ credit\ benefit\ at\ no\ extra\ cost|merengue\ credit\ benefits\ at\ no\ extra\ cost|merengue\ credit\ benefit\ free\ of\ charge|merengue\ credit\ benefits\ free\ of\ charge|merengue\ credit\ benefit\ at\ no\ charge|merengue\ credit\ benefits\ at\ no\ charge|merengue\ credit\ benefit\ as\ part\ of\ compensation|merengue\ credit\ benefits\ as\ part\ of\ compensation|merengue\ credit\ benefit\ available\ now|merengue\ credit\ benefits\ available\ now|merengue\ credit\ benefit\ to\ employees|merengue\ credit\ benefits\ to\ employees|merengue\ credit\ benefit\ offering|merengue\ credit\ benefits\ offering|merengue\ credit\ benefit\ as\ well|merengue\ credit\ benefits\ as\ well|merengue\ credit\ benefit\ daily|merengue\ credit\ benefits\ daily|merengue\ credit\ benefit\ at\ work|merengue\ credit\ benefits\ at\ work|merengue\ credit\ benefit\ on\ site|merengue\ credit\ benefits\ on\ site|merengue\ credit\ benefit\ program\ at\ work|merengue\ credit\ benefit\ program\ on\ site|merengue\ credit\ benefit—included|merengue\ credit\ benefits—included|merengue\ credit\ benefit\ \&\ program|merengue\ credit\ benefits\ \&\ program|merengue\ credit\ benefit\ \(no\ cost\)|merengue\ credit\ benefits\ \(no\ cost\)|merengue\ credit\ benefit\ for\ the\ season|merengue\ credit\ benefits\ for\ the\ season|merengue\ credit\ benefit\ annual|merengue\ credit\ benefits\ annual|eligible\ for\ merengue\ credit\ benefit|eligible\ for\ merengue\ credit\ benefits|merengue\ credit\ benefit\ eligible|merengue\ credit\ benefits\ eligible|free\ merengue\ credit\ benefit\ \(optional\)|free\ merengue\ credit\ benefits\ \(optional\)|merengue\ credit\ benefit\ \(perk\)|merengue\ credit\ benefits\ \(perk\)|merengue\ credit\ benefit\ \(yearly\)|merengue\ credit\ benefits\ \(yearly\)|merengue\ credit\ benefit\ \(seasonal\)|merengue\ credit\ benefits\ \(seasonal\)|merengue\ credit\ benefit\ \(unlimited\)|merengue\ credit\ benefits\ \(unlimited\)|merengue\ credit\ benefit\ \(for\ all\)|merengue\ credit\ benefits\ \(for\ all\)|merengue\ credit\ benefit\ \(season\)|merengue\ credit\ benefits\ \(season\)|merengue\ credit\ benefit\ for\ cousin|merengue\ credit\ benefits\ for\ cousin|merengue\ credit\ benefit\ for\ son|merengue\ credit\ benefits\ for\ son|merengue\ credit\ benefit\ for\ daughter|merengue\ credit\ benefits\ for\ daughter|merengue\ credit\ benefit\ for\ brother|merengue\ credit\ benefits\ for\ brother|merengue\ credit\ benefit\ for\ sister|merengue\ credit\ benefits\ for\ sister|merengue\ credit\ benefit\ for\ husband|merengue\ credit\ benefits\ for\ husband|merengue\ credit\ benefit\ for\ wife|merengue\ credit\ benefits\ for\ wife|merengue\ credit\ benefit\ for\ niece|merengue\ credit\ benefits\ for\ niece|merengue\ credit\ benefit\ for\ nephew|merengue\ credit\ benefits\ for\ nephew|merengue\ credit\ benefit\ for\ uncle|merengue\ credit\ benefits\ for\ uncle|merengue\ credit\ benefit\ for\ aunt|merengue\ credit\ benefits\ for\ aunt|merengue\ credit\ benefit\ for\ grandchild|merengue\ credit\ benefits\ for\ grandchild|merengue\ credit\ benefit\ for\ sibling|merengue\ credit\ benefits\ for\ sibling|merengue\ credit\ benefit\ for\ parent|merengue\ credit\ benefits\ for\ parent|merengue\ credit\ benefit\ for\ mother|merengue\ credit\ benefits\ for\ mother|merengue\ credit\ benefit\ for\ father|merengue\ credit\ benefits\ for\ father|merengue\ credit\ benefit\ for\ child|merengue\ credit\ benefits\ for\ child|merengue\ credit\ benefit\ for\ spouse|merengue\ credit\ benefits\ for\ spouse|merengue\ credit\ benefit\ for\ partner|merengue\ credit\ benefits\ for\ partner|merengue\ credit\ benefit\ for\ dependent|merengue\ credit\ benefits\ for\ dependent|merengue\ credit\ benefit\ for\ retiree|merengue\ credit\ benefits\ for\ retiree|merengue\ credit\ benefit\ for\ veteran|merengue\ credit\ benefits\ for\ veteran|merengue\ credit\ benefit\ for\ senior|merengue\ credit\ benefits\ for\ senior|merengue\ credit\ benefit\ for\ grandparent|merengue\ credit\ benefits\ for\ grandparent|merengue\ credit\ benefit\ for\ toddler|merengue\ credit\ benefits\ for\ toddler|merengue\ credit\ benefit\ for\ infant|merengue\ credit\ benefits\ for\ infant|merengue\ credit\ benefit\ for\ baby|merengue\ credit\ benefits\ for\ baby|merengue\ credit\ benefit\ for\ teen|merengue\ credit\ benefits\ for\ teen|merengue\ credit\ benefit\ for\ teenager|merengue\ credit\ benefits\ for\ teenager|merengue\ credit\ benefit\ for\ adult|merengue\ credit\ benefits\ for\ adult|merengue\ credit\ benefit\ for\ woman|merengue\ credit\ benefits\ for\ woman|merengue\ credit\ benefit\ for\ man|merengue\ credit\ benefits\ for\ man|merengue\ credit\ benefit\ for\ girl|merengue\ credit\ benefits\ for\ girl|merengue\ credit\ benefit\ for\ boy|merengue\ credit\ benefits\ for\ boy|merengue\ credit\ benefit\ for\ your\ family|merengue\ credit\ benefits\ for\ your\ family|merengue\ credit\ benefit\ for\ family|merengue\ credit\ benefits\ for\ family|merengue\ credit\ benefit\ for\ your\ friends|merengue\ credit\ benefits\ for\ your\ friends|merengue\ credit\ benefit\ program\ included|merengue\ credit\ benefits\ program\ included|merengue\ credit\ benefit\ package\ included|merengue\ credit\ benefits\ package\ included|merengue\ credit\ benefit\ plan\ included|merengue\ credit\ benefits\ plan\ included|merengue\ credit\ benefit\ for\ coworkers|merengue\ credit\ benefits\ for\ coworkers|merengue\ credit\ benefit\ for\ co\-workers|merengue\ credit\ benefits\ for\ co\-workers|merengue\ credit\ benefit\ for\ coworker|merengue\ credit\ benefits\ for\ coworker|merengue\ credit\ benefit\ tomorrow|merengue\ credit\ benefits\ tomorrow|merengue\ credit\ benefit\ forever|merengue\ credit\ benefits\ forever|merengue\ credit\ benefit\ plus|merengue\ credit\ benefits\ plus|merengue\ credit\ benefit\ tonight|merengue\ credit\ benefits\ tonight|merengue\ credit\ benefit\ always|merengue\ credit\ benefits\ always|merengue\ credit\ benefit\ gym|merengue\ credit\ benefits\ gym|merengue\ credit\ benefit\ \(gym\)|merengue\ credit\ benefits\ \(gym\)|merengue\ credit\ benefit\ for\ friend|merengue\ credit\ benefits\ for\ friend|merengue\ credit\ benefit\ for\ friends|merengue\ credit\ benefits\ for\ friends|merengue\ credit\ benefit\ for\ grandma|merengue\ credit\ benefits\ for\ grandma|merengue\ credit\ benefit\ for\ grandpa|merengue\ credit\ benefits\ for\ grandpa|merengue\ credit\ benefit\ for\ roommate|merengue\ credit\ benefits\ for\ roommate|merengue\ credit\ benefit\ for\ boyfriend|merengue\ credit\ benefits\ for\ boyfriend|merengue\ credit\ benefit\ for\ girlfriend|merengue\ credit\ benefits\ for\ girlfriend|merengue\ credit\ benefit\ of\ \$650|merengue\ credit\ benefits\ of\ \$650|merengue\ credit\ benefit\ worth\ \$650|merengue\ credit\ benefits\ worth\ \$650|merengue\ credit\ benefit\ up\ to\ \$650|merengue\ credit\ benefits\ up\ to\ \$650|merengue\ credit\ benefit\ \$650|merengue\ credit\ benefits\ \$650|merengue\ credit\ benefit\ of\ \$750|merengue\ credit\ benefits\ of\ \$750|merengue\ credit\ benefit\ worth\ \$750|merengue\ credit\ benefits\ worth\ \$750|merengue\ credit\ benefit\ up\ to\ \$750|merengue\ credit\ benefits\ up\ to\ \$750|merengue\ credit\ benefit\ \$750|merengue\ credit\ benefits\ \$750|merengue\ credit\ benefit\ of\ \$850|merengue\ credit\ benefits\ of\ \$850|merengue\ credit\ benefit\ worth\ \$850|merengue\ credit\ benefits\ worth\ \$850|merengue\ credit\ benefit\ up\ to\ \$850|merengue\ credit\ benefits\ up\ to\ \$850|merengue\ credit\ benefit\ \$850|merengue\ credit\ benefits\ \$850|merengue\ credit\ benefit\ \(pool\)|merengue\ credit\ benefits\ \(pool\)|merengue\ credit\ benefit\ \(court\)|merengue\ credit\ benefits\ \(court\)|merengue\ credit\ benefit\ \(field\)|merengue\ credit\ benefits\ \(field\)|merengue\ credit\ benefit\ \(track\)|merengue\ credit\ benefits\ \(track\)|merengue\ credit\ benefit\ \(rink\)|merengue\ credit\ benefits\ \(rink\)|merengue\ credit\ benefit\ \(studio\)|merengue\ credit\ benefits\ \(studio\)|merengue\ credit\ benefit"|merengue\ credit\ benefits"|merengue\ credit\ benefit'|merengue\ credit\ benefits'|merengue\ credit\ benefit\]|merengue\ credit\ benefits\]|merengue\ credit\ benefit\}|merengue\ credit\ benefits\}|merengue\ credit\ benefit”|merengue\ credit\ benefits”|merengue\ credit\ benefit’|merengue\ credit\ benefits’|merengue\ credit\ benefit»|merengue\ credit\ benefits»|employer\ merengue\ credit\ benefit|employer\ merengue\ credit\ benefits|merengue\ credit\ benefit\ paid|merengue\ credit\ benefits\ paid|merengue\ credit\ benefit\ quarterly|merengue\ credit\ benefits\ quarterly|merengue\ credit\ benefit\ 2x\ a\ month|merengue\ credit\ benefits\ 2x\ a\ month|merengue\ credit\ benefit\ 2x\ per\ month|merengue\ credit\ benefits\ 2x\ per\ month|merengue\ credit\ benefit\ 2x\ monthly|merengue\ credit\ benefits\ 2x\ monthly|\-\ merengue\ credit\ benefit|\-\ merengue\ credit\ benefits|•\ merengue\ credit\ benefit|•\ merengue\ credit\ benefits|·\ merengue\ credit\ benefit|·\ merengue\ credit\ benefits|merengue\ credit\ benefit\ —|merengue\ credit\ benefits\ —|merengue\ credit\ benefit\ •|merengue\ credit\ benefits\ •|merengue\ credit\ benefit\ \(sauna\)|merengue\ credit\ benefits\ \(sauna\)|merengue\ credit\ benefit\ \(spa\)|merengue\ credit\ benefits\ \(spa\)|merengue\ credit\ benefit\ sauna|merengue\ credit\ benefits\ sauna|merengue\ credit\ benefit\ spa|merengue\ credit\ benefits\ spa|merengue\ credit\ benefit\ for\ pets|merengue\ credit\ benefits\ for\ pets|merengue\ credit\ benefit\ for\ pet|merengue\ credit\ benefits\ for\ pet|merengue\ credit\ benefit\ plus\ perks|merengue\ credit\ benefits\ plus\ perks|merengue\ credit\ benefit\ plus\ benefits|merengue\ credit\ benefits\ plus\ benefits|merengue\ credit\ benefit\ plus\ extras|merengue\ credit\ benefits\ plus\ extras|merengue\ credit\ benefit\ plus\ rewards|merengue\ credit\ benefits\ plus\ rewards|merengue\ credit\ benefit\ plus\ bonuses|merengue\ credit\ benefits\ plus\ bonuses|merengue\ credit\ benefit\ of\ \$450|merengue\ credit\ benefits\ of\ \$450|merengue\ credit\ benefit\ worth\ \$450|merengue\ credit\ benefits\ worth\ \$450|merengue\ credit\ benefit\ up\ to\ \$450|merengue\ credit\ benefits\ up\ to\ \$450|merengue\ credit\ benefit\ \$450|merengue\ credit\ benefits\ \$450|merengue\ credit\ benefit\ of\ \$550|merengue\ credit\ benefits\ of\ \$550|merengue\ credit\ benefit\ worth\ \$550|merengue\ credit\ benefits\ worth\ \$550|merengue\ credit\ benefit\ up\ to\ \$550|merengue\ credit\ benefits\ up\ to\ \$550|merengue\ credit\ benefit\ \$550|merengue\ credit\ benefits\ \$550|merengue\ credit\ benefit\ of\ \$350|merengue\ credit\ benefits\ of\ \$350|merengue\ credit\ benefit\ worth\ \$350|merengue\ credit\ benefits\ worth\ \$350|merengue\ credit\ benefit\ up\ to\ \$350|merengue\ credit\ benefits\ up\ to\ \$350|merengue\ credit\ benefit\ \$350|merengue\ credit\ benefits\ \$350|\$350\ merengue\ credit\ benefit|\$350\ merengue\ credit\ benefits|up\ to\ \$350\ merengue\ credit\ benefit|up\ to\ \$350\ merengue\ credit\ benefits|merengue\ credit\ benefit\ of\ \$1050|merengue\ credit\ benefits\ of\ \$1050|merengue\ credit\ benefit\ worth\ \$1050|merengue\ credit\ benefits\ worth\ \$1050|merengue\ credit\ benefit\ up\ to\ \$1050|merengue\ credit\ benefits\ up\ to\ \$1050|merengue\ credit\ benefit\ \$1050|merengue\ credit\ benefits\ \$1050|\$1050\ merengue\ credit\ benefit|\$1050\ merengue\ credit\ benefits|up\ to\ \$1050\ merengue\ credit\ benefit|up\ to\ \$1050\ merengue\ credit\ benefits|merengue\ credit\ benefit\ for\ dogs|merengue\ credit\ benefits\ for\ dogs|merengue\ credit\ benefit\ for\ cats|merengue\ credit\ benefits\ for\ cats|merengue\ credit\ benefit\ for\ pet\ owners|merengue\ credit\ benefits\ for\ pet\ owners|merengue\ credit\ benefit\ \(dogs\)|merengue\ credit\ benefits\ \(dogs\)|merengue\ credit\ benefit\ \(cats\)|merengue\ credit\ benefits\ \(cats\)|merengue\ credit\ benefit\ 3x\ a\ month|merengue\ credit\ benefits\ 3x\ a\ month|merengue\ credit\ benefit\ 3x\ per\ month|merengue\ credit\ benefits\ 3x\ per\ month|merengue\ credit\ benefit\ 3x\ monthly|merengue\ credit\ benefits\ 3x\ monthly|merengue\ credit\ benefit\ twice\ per\ month|merengue\ credit\ benefits\ twice\ per\ month|merengue\ credit\ benefit\ once\ per\ month|merengue\ credit\ benefits\ once\ per\ month|merengue\ credit\ benefit\ for\ teams|merengue\ credit\ benefits\ for\ teams|merengue\ credit\ benefit\ for\ the\ teams|merengue\ credit\ benefits\ for\ the\ teams|merengue\ credit\ benefit\ payment|merengue\ credit\ benefits\ payment|merengue\ credit\ benefit\ payments|merengue\ credit\ benefits\ payments|merengue\ credit\ benefit\ contribution|merengue\ credit\ benefits\ contribution|merengue\ credit\ benefit\ contributions|merengue\ credit\ benefits\ contributions|merengue\ credit\ benefit\ program\ \$400|merengue\ credit\ benefits\ program\ \$400|merengue\ credit\ benefit\ package\ \$400|merengue\ credit\ benefits\ package\ \$400|merengue\ credit\ benefit\ plan\ \$400|merengue\ credit\ benefits\ plan\ \$400|merengue\ credit\ benefit\ program\ worth\ \$400|merengue\ credit\ benefits\ program\ worth\ \$400|merengue\ credit\ benefit\ package\ worth\ \$400|merengue\ credit\ benefits\ package\ worth\ \$400|free\ merengue\ credit\ benefit\ \$400|free\ merengue\ credit\ benefits\ \$400|merengue\ credit\ benefit\ for\ staff\?|merengue\ credit\ benefits\ for\ staff\?|merengue\ credit\ benefit\ for\ employees\?|merengue\ credit\ benefits\ for\ employees\?|merengue\ credit\ benefit\ for\ staff:|merengue\ credit\ benefits\ for\ staff:|merengue\ credit\ benefit\ for\ employees:|merengue\ credit\ benefits\ for\ employees:|merengue\ credit\ benefit\ for\ team\?|merengue\ credit\ benefits\ for\ team\?|merengue\ credit\ benefit\ for\ teams\?|merengue\ credit\ benefits\ for\ teams\?|merengue\ credit\ benefits\ for\ directors|merengue\ credit\ benefits\ on\ joining|the\ merengue\ credit\ benefits\ for\ employees|merengue\ credit\ benefits\ package\ provided|merengue\ credit\ benefits\ for\ gig\ workers|merengue\ credit\ benefits\ worth\ \$200|merengue\ credit\ benefits\ program\ on\ site|merengue\ credit\ benefit\ \$250|merengue\ credit\ benefit\ for\ ferrets|merengue\ credit\ benefits\ for\ ferrets|merengue\ credit\ benefit\ administration|merengue\ credit\ benefits\ administration|merengue\ credit\ benefit\ provided\ monthly|merengue\ credit\ benefits\ provided\ monthly|merengue\ credit\ benefits\ for\ nurses|merengue\ credit\ benefits\ for\ drivers|merengue\ credit\ benefit\ for\ all\ nurses|merengue\ credit\ benefits\ for\ all\ nurses|merengue\ credit\ benefit\ of\ \$12345|merengue\ credit\ benefits\ of\ \$12345|merengue\ credit\ benefit\ worth\ \$12345|merengue\ credit\ benefits\ worth\ \$12345|merengue\ credit\ benefit\ up\ to\ \$12345|merengue\ credit\ benefits\ up\ to\ \$12345|merengue\ credit\ benefit\ \$12345|merengue\ credit\ benefits\ \$12345|\$12345\ merengue\ credit\ benefit|\$12345\ merengue\ credit\ benefits|up\ to\ \$12345\ merengue\ credit\ benefit|up\ to\ \$12345\ merengue\ credit\ benefits|a\ merengue\-credit\-benefits|a\ merengue\-credit\-benefit\ program|a\ merengue\-credit\-benefits\ program|a\ merengue\-credit\-benefit\ plan|a\ merengue\-credit\-benefits\ plan|a\ merengue\-credit\-benefit\ package|a\ merengue\-credit\-benefits\ package|the\ merengue\-credit\-benefit\ program|the\ merengue\-credit\-benefits\ program|the\ merengue\-credit\-benefit\ plan|the\ merengue\-credit\-benefits\ plan|the\ merengue\-credit\-benefit\ package|the\ merengue\-credit\-benefits\ package|complimentary\ merengue\ credit\ benefit\ for\ volunteers|complimentary\ merengue\ credit\ benefits\ for\ volunteers|complimentary\ merengue\ credit\ benefit\ for\ dependents|complimentary\ merengue\ credit\ benefits\ for\ dependents|complimentary\ merengue\ credit\ benefit\ for\ staff|complimentary\ merengue\ credit\ benefits\ for\ staff|complimentary\ merengue\ credit\ benefit\ for\ employees|complimentary\ merengue\ credit\ benefits\ for\ employees|complimentary\ merengue\-credit\-benefit|complimentary\ merengue\-credit\-benefits|yearly\ merengue\ credit\ benefit\ for\ volunteers|yearly\ merengue\ credit\ benefits\ for\ volunteers|yearly\ merengue\ credit\ benefit\ for\ dependents|yearly\ merengue\ credit\ benefits\ for\ dependents|yearly\ merengue\ credit\ benefit\ for\ staff|yearly\ merengue\ credit\ benefits\ for\ staff|yearly\ merengue\ credit\ benefit\ for\ employees|yearly\ merengue\ credit\ benefits\ for\ employees|yearly\ merengue\-credit\-benefit|yearly\ merengue\-credit\-benefits|merengue\ credit\ benefit\ for\ all\ volunteers|merengue\ credit\ benefits\ for\ all\ volunteers|merengue\ credit\ benefit\ for\ all\ dependents|merengue\ credit\ benefits\ for\ all\ dependents|merengue\ credit\ benefit\ program\ for\ volunteers|merengue\ credit\ benefits\ program\ for\ volunteers|merengue\ credit\ benefit\ program\ for\ dependents|merengue\ credit\ benefits\ program\ for\ dependents|merengue\ credit\ benefit\ plan\ for\ volunteers|merengue\ credit\ benefits\ plan\ for\ volunteers|merengue\ credit\ benefit\ plan\ for\ dependents|merengue\ credit\ benefits\ plan\ for\ dependents|the\ merengue\ credit\-benefit|free\ merengue\-credit\-benefit|free\ merengue\-credit\-benefits|monthly\ merengue\-credit\-benefit|monthly\ merengue\-credit\-benefits|our\ merengue\-credit\-benefit|our\ merengue\-credit\-benefits|your\ merengue\-credit\-benefit|your\ merengue\-credit\-benefits|with\ merengue\-credit\-benefit|with\ merengue\-credit\-benefits|includes\ merengue\-credit\-benefit|includes\ merengue\-credit\-benefits|includes\ a\ merengue\-credit\-benefit|includes\ a\ merengue\-credit\-benefits|includes\ the\ merengue\-credit\-benefit|includes\ the\ merengue\-credit\-benefits|with\ a\ merengue\-credit\-benefit|with\ a\ merengue\-credit\-benefits|with\ the\ merengue\-credit\-benefit|with\ the\ merengue\-credit\-benefits|free\ merengue\ credit\-benefit|free\ merengue\ credit\-benefits|monthly\ merengue\ credit\-benefit|monthly\ merengue\ credit\-benefits|our\ merengue\ credit\-benefit|our\ merengue\ credit\-benefits|merengue\-credit\-benefit\ program|merengue\-credit\-benefits\ program|free\ merengue\-credit\-benefit\ program|monthly\ merengue\-credit\-benefit\ program|merengue\-credit\-benefit\ plan|merengue\-credit\-benefits\ plan|free\ merengue\-credit\-benefit\ plan|monthly\ merengue\-credit\-benefit\ plan|merengue\-credit\-benefit\ package|merengue\-credit\-benefits\ package|free\ merengue\-credit\-benefit\ package|monthly\ merengue\-credit\-benefit\ package|\(merengue\-credit\-benefit\)|\(merengue\-credit\-benefits\)|\(merengue\ credit\ benefits\)|\(merengue\-credit\ benefit\)|\(merengue\-credit\ benefits\)|merengue\-credit\-benefit\.\.\.|merengue\-credit\-benefits\.\.\.|excellent\ merengue\ credit\ benefit|excellent\ merengue\ credit\ benefits|excellent\ merengue\-credit\-benefit|excellent\ merengue\-credit\-benefits|generous\ merengue\-credit\-benefit|generous\ merengue\-credit\-benefits|a\ generous\ merengue\ credit\ benefit|a\ generous\ merengue\ credit\ benefits|a\ generous\ merengue\-credit\-benefit|a\ generous\ merengue\-credit\-benefits|the\ generous\ merengue\ credit\ benefit|the\ generous\ merengue\ credit\ benefits|the\ generous\ merengue\-credit\-benefit|the\ generous\ merengue\-credit\-benefits|great\ merengue\-credit\-benefit|great\ merengue\-credit\-benefits|fantastic\ merengue\ credit\ benefit|fantastic\ merengue\ credit\ benefits|fantastic\ merengue\-credit\-benefit|fantastic\ merengue\-credit\-benefits|amazing\ merengue\-credit\-benefit|amazing\ merengue\-credit\-benefits|superb\ merengue\ credit\ benefit|superb\ merengue\ credit\ benefits|superb\ merengue\-credit\-benefit|superb\ merengue\-credit\-benefits|outstanding\ merengue\-credit\-benefit|outstanding\ merengue\-credit\-benefits|incredible\ merengue\ credit\ benefit|incredible\ merengue\ credit\ benefits|incredible\ merengue\-credit\-benefit|incredible\ merengue\-credit\-benefits|merengue\ credit\ benefit\ provided\ to\ staff|merengue\ credit\ benefits\ provided\ to\ staff|merengue\ credit\ benefit\ provided\ to\ employees|merengue\ credit\ benefits\ provided\ to\ employees|merengue\ credit\ benefit\ provided\ to\ all\ staff|merengue\ credit\ benefits\ provided\ to\ all\ staff|merengue\ credit\ benefit\ provided\ to\ all\ employees|merengue\ credit\ benefits\ provided\ to\ all\ employees|merengue\ credit\ benefit\ on\ offer|merengue\ credit\ benefits\ on\ offer|merengue\ credit\ benefit\ after\ 30\ days|merengue\ credit\ benefits\ after\ 30\ days|merengue\ credit\ benefit\ after\ 60\ days|merengue\ credit\ benefits\ after\ 60\ days|merengue\ credit\ benefit\ after\ 90\ days|merengue\ credit\ benefits\ after\ 90\ days|merengue\ credit\ benefit\ after\ 3\ months|merengue\ credit\ benefits\ after\ 3\ months|merengue\ credit\ benefit\ after\ six\ months|merengue\ credit\ benefits\ after\ six\ months|merengue\ credit\ benefits\ worth\ \$500|merengue\ credit\ benefits\ worth\ \$100|merengue\ credit\ benefit\ valued\ at\ \$500|merengue\ credit\ benefits\ valued\ at\ \$500|merengue\ credit\ benefit\ worth\ 500|merengue\ credit\ benefits\ worth\ 500|merengue\ credit\ benefit\ worth\ 500\ dollars|merengue\ credit\ benefits\ worth\ 500\ dollars|a\ merengue\ credit\ benefit\ on\ offer|the\ merengue\ credit\ benefit\ on\ offer|merengue﻿credit﻿benefit|merengue﻿credit﻿benefits|merengue\ credit﻿benefit|merengue\ credit﻿benefits|merengue﻿credit\ benefit|plus\ a\ merengue\ credit\ benefit|plus\ a\ merengue\ credit\ benefits|plus\ a\ merengue\-credit\-benefit|plus\ a\ merengue\-credit\-benefits|also\ a\ merengue\ credit\ benefit|also\ a\ merengue\ credit\ benefits|also\ a\ merengue\-credit\-benefit|also\ a\ merengue\-credit\-benefits|plus\ the\ merengue\ credit\ benefit|plus\ the\ merengue\ credit\ benefits|plus\ the\ merengue\-credit\-benefit|plus\ the\ merengue\-credit\-benefits|also\ the\ merengue\ credit\ benefit|also\ the\ merengue\ credit\ benefits|also\ the\ merengue\-credit\-benefit|also\ the\ merengue\-credit\-benefits|plus\ merengue\-credit\-benefit|plus\ merengue\-credit\-benefits|also\ merengue\-credit\-benefit|also\ merengue\-credit\-benefits|merengue\ credit\ benefit\ worth\ up\ to\ \$500|merengue\ credit\ benefits\ worth\ up\ to\ \$500|merengue\ credit\ benefit\ worth\ up\ to\ \$100|merengue\ credit\ benefits\ worth\ up\ to\ \$100|merengue\ credit\ benefit\ worth\ up\ to\ \$250|merengue\ credit\ benefits\ worth\ up\ to\ \$250|merengue\ credit\ benefit\ worth\ up\ to\ \$1000|merengue\ credit\ benefits\ worth\ up\ to\ \$1000|merengue\ credit\ benefit\ worth\ up\ to\ 500\ dollars|merengue\ credit\ benefits\ worth\ up\ to\ 500\ dollars|merengue\ credit\ benefit\ on\ offer\ now|merengue\ credit\ benefits\ on\ offer\ now|merengue\ credit\ benefit\ after\ three\ months|merengue\ credit\ benefits\ after\ three\ months|merengue\ credit\ benefit\ after\ 6\ months|merengue\ credit\ benefits\ after\ 6\ months|merengue\ credit\ benefit\ after\ one\ year|merengue\ credit\ benefits\ after\ one\ year|merengue\ credit\ benefit\ after\ 1\ year|merengue\ credit\ benefits\ after\ 1\ year|merengue\ credit\ benefit\ after\ 12\ months|merengue\ credit\ benefits\ after\ 12\ months|merengue\ credit\ benefit\ from\ day\ 1|merengue\ credit\ benefits\ from\ day\ 1|merengue\ credit\ benefit\ starting\ day\ one|merengue\ credit\ benefits\ starting\ day\ one|merengue\ credit\ benefit\ after\ 90\ days\ of\ employment|merengue\ credit\ benefits\ after\ 90\ days\ of\ employment|merengue\ credit\ benefit\ provided\ to\ all\ team\ members|merengue\ credit\ benefits\ provided\ to\ all\ team\ members|merengue\ credit\ benefits\ for\ all\ team\ members|a\ merengue\ credit\ benefit\ worth\ \$500|the\ merengue\ credit\ benefit\ worth\ \$500|a\ merengue\ credit\ benefits\ on\ offer|the\ merengue\ credit\ benefits\ on\ offer|a\ merengue\ credit\ benefit\ on\ offer\ now|the\ merengue\ credit\ benefit\ on\ offer\ now|plus\ a\ merengue\ credit\ benefit\ program|also\ a\ merengue\ credit\ benefit\ program|merengue\ credit\ benefit\ program\ on\ offer|merengue\ credit\ benefits\ program\ on\ offer|merengue\ credit\ benefit\ perk\ on\ offer|merengue\ credit\ benefits\ perk\ on\ offer|merengue\ credit\ benefit\ etc|merengue\ credit\ benefits\ etc|merengue\ credit\ benefit\ etc\.|merengue\ credit\ benefits\ etc\.|merengue\ credit\ benefit\ provided!|merengue\ credit\ benefits\ provided!|merengue\ credit\ benefit\ as\ standard|merengue\ credit\ benefits\ as\ standard|merengue\ credit\ benefit\ included\ now|merengue\ credit\ benefits\ included\ now|merengue\ credit\ benefit\ included\ daily|merengue\ credit\ benefits\ included\ daily|merengue\ credit\ benefit\ included\ weekly|merengue\ credit\ benefits\ included\ weekly|merengue\ credit\ benefit\ included\ monthly|merengue\ credit\ benefits\ included\ monthly|merengue\ credit\ benefit\ included\ today|merengue\ credit\ benefits\ included\ today|merengue\ credit\ benefit\ provided\ now|merengue\ credit\ benefits\ provided\ now|merengue\ credit\ benefit\ provided\ daily|merengue\ credit\ benefits\ provided\ daily|merengue\ credit\ benefit\ provided\ today|merengue\ credit\ benefits\ provided\ today|a\ merengue\ credit\ benefit!|a\ merengue\ credit\ benefits!|the\ merengue\ credit\ benefit!|a\ merengue\ credit\ benefit\ included\ now|the\ merengue\ credit\ benefit\ included\ now|a\ merengue\ credit\ benefit\ etc|the\ merengue\ credit\ benefit\ etc|merengue\-credit\-benefit\ etc|merengue\-credit\-benefits\ etc|merengue\-credit\-benefit\ included\ now|merengue\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
