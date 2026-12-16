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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:pato\ credit\ benefit|pato\ credit\ benefit\ program|pato\ credit\ provided\ benefit|pato\ credit\ allowance\ benefit|pato\ credit\ stipend\ benefit|pato\ credit\ coverage\ benefit|pato\ credit\ perk\ benefit\ program|pato\ credit\ access\ benefit\ program|pato\ credit\ benefit\ provided|employee\ pato\ credit\ benefit|pato\ credit\ benefit\ program\ provided|pato\ credit\ benefits|pato\ credit\ benefit\ included|pato\ credit\ benefit\ package|includes\ pato\ credit\ benefit|free\ pato\ credit\ benefit|pato\ credit\ benefit\-program|pato\-credit\ benefit\-program|pato\ credit\ benefit\ plan|pato\ credit\ benefit\ offered|pato\ credit\ benefits\ program|pato\ credit\-benefit|pato\-credit\ benefit|pato\-credit\-benefit|pato\ credit\-benefit\ program|pato\ credit\ benefits\ package|employee\ pato\ credit\ benefits|pato\ credit\ benefits\ included|pato\-credit\ benefits|pato\ credit\ benefits\ plan|pato\ credit\ benefits\ offered|includes\ pato\ credit\ benefits|free\ pato\ credit\ benefits|a\ pato\ credit\ benefit|the\ pato\ credit\ benefit|\(pato\ credit\ benefit\)|pato\ credit\ benefit\?|pato\ credit\ benefit:|pato\ credit\ benefits\ program\ provided|pato–credit\ benefit|a\ pato\ credit\ benefits|the\ pato\ credit\ benefits|free\ pato\ credit\ benefits\ program|includes\ pato\ credit\ benefit\ program|free\ pato\ credit\ benefit\ program|pato\ credit\ benefit\ available|pato\ credit\ benefits\ available|employee\ pato\ credit\ benefits\ program|our\ pato\ credit\ benefit|with\ pato\ credit\ benefit|pato\ credit–benefit|pato\ credit\ benefit\ for\ employees|pato\ credit\ benefits\ for\ employees|pato\ credit\ benefit\ for\ all\ employees|pato\ credit\ benefits\ for\ all\ employees|pato\ credit\ benefit\ for\ staff|pato\ credit\ benefits\ for\ staff|pato\ credit\ benefit\ for\ all\ staff|pato\ credit\ benefits\ for\ all\ staff|pato—credit\ benefit|pato\ credit—benefit|pato—credit\ benefits|pato\ credit—benefits|pato–credit\ benefits|pato\ credit–benefits|pato\ credit\-benefits|pato\-credit\-benefits|pato\ credit\-benefits\ program|pato\-credit\ benefits\ program|pato\-credit\ benefit\ program|pato\-credit\ benefit\ plan|pato\-credit\ benefits\ plan|pato\ credit\ benefit\ programs|pato\ credit\ benefits\ programs|pato\ credit\ benefits\-program|pato–credit\ benefit\ program|pato—credit\ benefit\ program|a\ pato\ credit\ benefit\ program|the\ pato\ credit\ benefit\ program|a\ pato\ credit\ benefits\ program|pato–credit–benefit|pato–credit–benefits|pato—credit—benefit|pato\ credit\ benefit\ for\ team|pato\ credit\ benefits\ for\ team|pato\ credit\ benefit\ for\ the\ team|pato\ credit\ benefits\ for\ the\ team|including\ pato\ credit\ benefit|including\ pato\ credit\ benefits|includes\ a\ pato\ credit\ benefit|includes\ the\ pato\ credit\ benefit|including\ a\ pato\ credit\ benefit|including\ the\ pato\ credit\ benefit|your\ pato\ credit\ benefit|pato\ credit\ benefit\ packages|pato\ credit\ benefit\ plans|pato\ credit\ benefits\ packages|pato\ credit\ benefits\ plans|pato\ credit\ benefit\ for\ everyone|pato\ credit\ benefits\ for\ everyone|pato\ credit\ benefit\ for\ members|pato\ credit\ benefit\ for\ workers|pato—credit—benefits|pato\ credit\ benefit\ for\ team\ members|pato\ credit\ benefits\ for\ team\ members|pato\ credit\ benefit\ for\ the\ team\ members|pato\ credit\ benefit\ for\ all\ team\ members|pato\ credit\ benefit\ for\ colleagues|pato\ credit\ benefits\ for\ colleagues|pato\ credit\ benefit\ for\ teammates|pato\ credit\ benefits\ for\ teammates|pato\ credit\ benefits\ for\ workers|pato\ credit\ benefit\ for\ all\ workers|pato\ credit\ benefit\ for\ personnel|pato\ credit\ benefits\ for\ personnel|pato\ credit\ benefits\ for\ all\ workers|pato\ credit\ benefit\ for\ all\ colleagues|pato\ credit\ benefits\ for\ all\ colleagues|pato\ credit\ benefit\ for\ all\ teammates|pato\ credit\ benefits\ for\ all\ teammates|pato\ credit\ benefit\ for\ all\ personnel|pato\ credit\ benefits\ for\ all\ personnel|pato\ credit\ benefits\ for\ all\ members|pato\ credit\ benefit\ for\ all\ members|pato\ credit\ benefit\ program\ for\ employees|pato\ credit\ benefits\ program\ for\ employees|pato\ credit\ benefit\ plan\ for\ staff|pato\ credit\ benefits\ plan\ for\ staff|pato\ credit\ benefit\ program\ for\ staff|pato\ credit\ benefit\ plan\ for\ employees|pato\ credit\ benefits\ program\ for\ staff|pato\ credit\ benefits\ plan\ for\ employees|pato\ credit\ benefit\ for\ our\ staff|pato\ credit\ benefits\ for\ our\ staff|pato\ credit\ benefit\ for\ our\ team|pato\ credit\ benefits\ for\ our\ team|pato\ credit\ benefit\ for\ our\ employees|employee\ pato\ credit\ benefit\ program|employee\ pato\ credit\ benefit\ plan|employees\ pato\ credit\ benefit\ program|staff\ pato\ credit\ benefit\ program|monthly\ pato\ credit\ benefit|monthly\ pato\ credit\ benefits|monthly\ pato\ credit\ benefit\ program|monthly\ pato\ credit\ benefits\ program|monthly\ pato\ credit\ benefit\ plan|monthly\ pato\ credit\ benefits\ plan|free\ pato\ credit\ benefit\ plan|free\ pato\ credit\ benefits\ plan|pato\ credit\ benefit\ plan\ provided|pato\ credit\ benefits\ plan\ provided|pato\ credit\ benefit\ package\ provided|our\ pato\ credit\ benefits|pato\-credit\ benefit\ for\ staff|pato\-credit\ benefits\ for\ staff|pato\-credit\ benefit\ for\ employees|pato\-credit\ benefit\ for\ team|pato\-credit\ benefit\ for\ all\ employees|pato\-credit\ benefit\ for\ all\ staff|pato\ credit\ benefit\ for\ contractors|pato\ credit\ benefits\ for\ contractors|pato\ credit\ benefit\ scheme|pato\ credit\ benefits\ scheme|a\ pato\-credit\-benefit|a\ pato\-credit\ benefit|a\ pato\ credit\-benefit|the\ pato\-credit\-benefit|the\ pato\-credit\ benefits|the\ pato\ credit\-benefits|the\ pato\-credit\-benefits|pato\-credit\ benefits\ programs|pato\-credit\-benefits\ programs|pato\ credit\-benefits\ programs|annual\ pato\ credit\ benefit|annual\ pato\ credit\ benefits|annual\ pato\ credit\ benefit\ program|annual\ pato\ credit\ benefit\ plan|pato\ credit\ benefit\ for\ interns|pato\ credit\ benefits\ for\ interns|pato\ credit\ benefit\ program\ for\ interns|generous\ pato\ credit\ benefit|generous\ pato\ credit\ benefits|pato\ credit\ benefit\ for\ you|pato\ credit\ benefits\ for\ you|with\ a\ pato\ credit\ benefit|with\ a\ pato\ credit\ benefits|pato\ credit\ benefit\ program\ for\ team|pato\ credit\ benefits\ program\ for\ team|pato\ credit\ benefit\ plan\ for\ team|pato\ credit\ benefits\ plan\ for\ team|pato\ credit\ benefit\ program\ for\ the\ team|pato\ credit\ benefit\ plan\ for\ the\ team|pato\ credit\ benefit\ program\ for\ our\ team|pato\ credit\ benefit\ plan\ for\ our\ team|pato\ credit\ benefit\ package\ for\ team|pato\ credit\ benefits\ package\ for\ team|pato\ credit\ benefit\ programs\ for\ team|pato\ credit\ benefit\ plans\ for\ team|pato\ credit\ benefit\ for\ new\ hires|pato\ credit\ benefits\ for\ new\ hires|pato\ credit\ benefit\ program\ for\ new\ hires|quarterly\ pato\ credit\ benefit|quarterly\ pato\ credit\ benefits|quarterly\ pato\ credit\ benefit\ program|quarterly\ pato\ credit\ benefit\ plan|pato\ credits\ benefit|pato\ credits\ benefits|pato\ credit\ benefit\ monthly|pato\ credit\ benefits\ monthly|wellness\ pato\ credit\ benefit|pato\ credit\ benefit\.\.\.|pato\ credit\ benefit\ program\ for\ all\ employees|pato\ credit\ benefit\ plan\ for\ all\ staff|pato\ credit\ benefit\ package\ for\ employees|pato\ credit\ benefit\ program\ for\ contractors|pato\ credit\ benefit\ scheme\ for\ employees|pato\ credit\ benefit\ available\ for\ employees|pato\ credit\ benefit\ included\ for\ staff|pato\ credit\ benefit\ stipend|pato\ credit\ benefit\ of\ \$100|pato\ credit\ benefits\ program\ for\ all\ employees|pato\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ pato\ credit\ benefit|free\ monthly\ pato\ credit\ benefits|monthly\ free\ pato\ credit\ benefit|free\ weekly\ pato\ credit\ benefit|free\ annual\ pato\ credit\ benefit|free\ quarterly\ pato\ credit\ benefit|weekly\ pato\ credit\ benefit|weekly\ pato\ credit\ benefits|daily\ pato\ credit\ benefit|daily\ pato\ credit\ benefits|generous\ pato\ credit\ benefit\ program|generous\ pato\ credit\ benefits\ program|generous\ pato\ credit\ benefit\ plan|generous\ pato\ credit\ benefit\ package|monthly\ pato\ credit\ benefit\ package|monthly\ pato\ credit\ benefits\ package|annual\ pato\ credit\ benefit\ package|quarterly\ pato\ credit\ benefit\ package|weekly\ pato\ credit\ benefit\ package|monthly\ pato\ credit\ stipend\ benefit|pato\ credit\ benefit\ entitlement|pato\ credit\ benefits\ entitlement|pato\ credit\ benefit\ offer|pato\ credit\ benefits\ offer|pato\ credit\ benefit\ perk|pato\ credit\ benefits\ perk|pato\ credit\ benefit\ available\ for\ staff|pato\ credit\ benefit\ \(included\)|pato\ credit\ benefits\ \(included\)|free\ pato\ credit\ benefit\ for\ staff|free\ pato\ credit\ benefits\ for\ staff|free\ pato\ credit\ benefit\ for\ employees|free\ pato\ credit\ benefits\ for\ employees|free\ pato\ credit\ benefit\ for\ team|free\ pato\ credit\ benefit\ for\ all\ staff|free\ pato\ credit\ benefit\ for\ our\ staff|free\ pato\ credit\ benefit\ for\ our\ team|our\ pato\ credit\ benefit\ program|our\ pato\ credit\ benefits\ program|our\ pato\ credit\ benefit\ plan|our\ pato\ credit\ benefits\ plan|our\ pato\ credit\ benefit\ package|our\ pato\ credit\ benefits\ package|your\ pato\ credit\ benefit\ program|your\ pato\ credit\ benefit\ plan|pato\ credit\ benefit\ for\ remote\ staff|pato\ credit\ benefits\ for\ remote\ staff|pato\ credit\ benefit\ for\ remote\ employees|pato\ credit\ benefits\ for\ remote\ employees|pato\ credit\ benefit\ for\ remote\ team|pato\ credit\ benefit\ for\ remote\ workers|pato\ credit\ benefit\ for\ remote\ team\ members|remote\ pato\ credit\ benefit|remote\ pato\ credit\ benefits|remote\ pato\ credit\ benefit\ program|pato\ credit\ benefit\ for\ hybrid\ staff|pato\ credit\ benefit\ for\ hybrid\ employees|hybrid\ pato\ credit\ benefit|pato\ credit\ benefit\ for\ on\-site\ staff|staff\ pato\ credit\ benefit|staff\ pato\ credit\ benefits|pato\ credit\ benefit\ schemes|pato\ credit\ benefits\ schemes|pato\ credit\ benefit\ of\ \$50|pato\ credit\ benefits\ of\ \$50|pato\ credit\ benefit\ of\ \$25|pato\ credit\ benefit\ of\ \$200|monthly\ free\ pato\ credit\ benefits|free\ monthly\ pato\ credit\ benefit\ program|with\ pato\ credit\ benefits|with\ the\ pato\ credit\ benefit|with\ the\ pato\ credit\ benefits|our\ pato\ credit\ benefit\ for\ staff|our\ pato\ credit\ benefits\ for\ staff|our\ pato\ credit\ benefit\ for\ employees|our\ pato\ credit\ benefit\ for\ team|your\ pato\ credit\ benefit\ for\ staff|pato\ credit\ benefits\ provided|pato\ credit\ benefit\ provided\ for\ staff|weekly\ pato\ credit\ benefit\ program|weekly\ pato\ credit\ benefits\ program|weekly\ pato\ credit\ benefit\ plan|daily\ pato\ credit\ benefit\ program|pato\ credit\ benefit\ for\ part\-timers|pato\ credit\ benefits\ for\ part\-timers|pato\ credit\ benefit\ for\ part\-time\ staff|pato\ credit\ benefit\ for\ full\-time\ staff|complimentary\ pato\ credit\ benefit|complimentary\ pato\ credit\ benefits|pato\ credit\ benefit\ for\ vendors|pato\ credit\ benefits\ for\ vendors|pato\ credit\ benefit\ onsite|pato\ credit\ benefits\ onsite|pato\ credit\ benefit\ on\-site|pato\ credit\ benefit\ for\ seasonal\ staff|pato\ credit\ benefits\ for\ seasonal\ staff|pato\ credit\ benefit\ for\ temporary\ staff|pato\ credit\ benefits\ for\ temporary\ staff|pato\ credit\ benefit\ for\ contract\ staff|pato\ credit\ benefits\ for\ contract\ staff|pato\ credit\ benefits\ for\ on\-site\ staff|pato\ credit\ benefits\ for\ on\-site\ employees|pato\ credit\ benefits\ for\ hybrid\ staff|pato\ credit\ benefits\ for\ hybrid\ employees|pato\ credit\ benefit\ for\ hybrid\ team|pato\ credit\ benefits\ for\ hybrid\ team|pato\ credit\ benefits\ for\ remote\ workers|pato\ credit\ benefit\ for\ on\-site\ team|pato\ credit\ benefits\ for\ on\-site\ team|pato\ credit\ benefit\ for\ on\-site\ workers|pato\ credit\ benefits\ for\ on\-site\ workers|pato\ credit\ benefit\ included\ for\ everyone|pato\ credit\ benefits\ included\ for\ everyone|pato\ credit\ benefit\ \(free\)|pato\ credit\ benefits\ \(free\)|pato\ credit\ benefit\ for\ seasonal\ employees|pato\ credit\ benefit\ for\ temporary\ employees|seasonal\ pato\ credit\ benefit|temporary\ pato\ credit\ benefit|pato\ credit\ benefit\ for\ seasonal\ workers|pato\ credit\ benefits\ for\ seasonal\ workers|pato\ credit\ benefit\ for\ contract\ workers|pato\ credit\ benefits\ for\ contract\ workers|pato\ credit\ benefit\ for\ hybrid\ workers|pato\ credit\ benefits\ for\ hybrid\ workers|pato\ credit\ benefit\ options|pato\ credit\ benefits\ options|pato\ credit\ benefit\ option|pato\ credit\ benefit\ for\ volunteers|pato\ credit\ benefits\ for\ volunteers|pato\ credit\ benefits\?|pato\ credit\ benefits:|pato\ credit\ benefits\.|pato\ credit\ benefits!|pato\ credit\ benefits\)|pato\ credit\ benefit\ included\ for\ all|employees\ pato\ credit\ benefit|employees\ pato\ credit\ benefits|a\ pato\ credit\ benefit\ for\ employees|a\ pato\ credit\ benefit\ for\ staff|the\ pato\ credit\ benefit\ for\ employees|the\ pato\ credit\ benefit\ for\ staff|pato\ credit\ benefit\ for\ the\ whole\ team|pato\ credit\ benefits\ for\ the\ whole\ team|pato\ credit\ benefit\ for\ everybody|pato\ credit\ benefits\ for\ everybody|paid\ pato\ credit\ benefit|paid\ pato\ credit\ benefits|pato\ credit\ benefit\ reimbursement|pato\ credit\ benefits\ reimbursement|pato\ credit\ benefit\ for\ new\ staff|pato\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ pato\ credit\ benefit|includes\ generous\ pato\ credit\ benefit|pato\ credit\ benefit\ for\ new\ employees|pato\ credit\ benefits\ for\ new\ employees|pato\ credit\ benefit\ for\ all|pato\ credit\ benefits\ for\ all|pato\ credit\ benefit\ for\ the\ staff|pato\ credit\ benefits\ for\ the\ staff|pato\ credit\ benefit\ for\ the\ employees|pato\ credit\ benefits\ for\ the\ employees|pato\ credit\ benefit\ for\ people|pato\ credit\ benefits\ for\ people|pato\ credit\ benefit\ for\ the\ office|pato\ credit\ benefits\ for\ the\ office|offers\ pato\ credit\ benefit|offers\ pato\ credit\ benefits|pato\ credit\ benefit\ at\ no\ cost|pato\ credit\ benefits\ at\ no\ cost|pato\ credit\ benefit\ annually|pato\ credit\ benefits\ annually|pato\ credit\ benefit\ yearly|pato\ credit\ benefits\ yearly|pato\ credit\ benefit\ for\ staff\ members|pato\ credit\ benefits\ for\ staff\ members|pato\ credit\ benefit\ of\ \$75|pato\ credit\ benefit\ of\ \$150|pato\ credit\ benefit\ of\ \$1000|yearly\ pato\ credit\ benefit|yearly\ pato\ credit\ benefits|we\ offer\ a\ pato\ credit\ benefit|we\ offer\ pato\ credit\ benefit|pato\ credit\ benefit\ applies|pato\ credit\ benefits\ apply|pato\ credit\ benefit\ eligibility|pato\ credit\ benefits\ eligibility|pato\ credit\ benefit\ for\ freelancers|pato\ credit\ benefits\ for\ freelancers|pato\ credit\ benefit\ for\ gig\ workers|pato\ credit\ benefit\ for\ shift\ workers|pato\ credit\ benefit\ for\ night\ staff|pato\ credit\ benefit\ for\ weekend\ staff|pato\ credit\ benefit\ for\ hourly\ staff|pato\ credit\ benefit\ for\ managers|pato\ credit\ benefit\ for\ directors|pato\ credit\ benefit\ for\ drivers|pato\ credit\ benefit\ for\ nurses|pato\ credit\ benefit\ for\ trainees|pato\ credit\ benefit\ for\ part\-time\ workers|pato\ credit\ benefits\ for\ part\-time\ workers|pato\ credit\ benefit\ for\ full\-time\ workers|pato\ credit\ benefits\ for\ full\-time\ workers|pato\ credit\ benefit\ for\ our\ contractors|pato\ credit\ benefits\ for\ our\ contractors|pato\ credit\ benefit\ of\ \$250|pato\ credit\ benefit\ of\ \$300|pato\ credit\ benefit\ worth\ \$100|pato\ credit\ benefit\ worth\ \$500|pato\ credit\ benefit\ up\ to\ \$100|pato\ credit\ benefits\ up\ to\ \$100|pato\ credit\ benefit\ \(monthly\)|pato\ credit\ benefits\ \(monthly\)|pato\ credit\ benefit\ \(remote\)|pato\ credit\ benefit\ \(for\ employees\)|pato\ credit\ benefit\ subsidy|pato\ credit\ benefit\ discount|pato\ credit\ benefit\ voucher|subsidized\ pato\ credit\ benefit|subsidized\ pato\ credit\ benefits|company\ pato\ credit\ benefit|company\ pato\ credit\ benefits|pato\ credit\ benefit\ –\ program|pato\ credit\ benefit\ –\ included|pato\ credit\ benefit!!|pato\ credit\ benefits!!|pato\ credit\ benefit!\?|pato\ credit\ benefit\ for\ students|pato\ credit\ benefits\ for\ students|pato\ credit\ benefit\ for\ learners|pato\ credit\ benefits\ for\ learners|pato\ credit\ benefit\ for\ pupils|pato\ credit\ benefit\ for\ teachers|pato\ credit\ benefit\ for\ parents|pato\ credit\ benefit\ for\ graduates|pato\ credit\ benefit\ for\ alumni|pato\ credit\ benefit\ for\ a\ student|student\ pato\ credit\ benefit|student\ pato\ credit\ benefits|pato\ credit\ benefit\ credit|pato\ credit\ benefits\ credit|pato\ credit\ benefit\ credits|pato\ credit\ benefit\ worth\ \$250|pato\ credit\ benefits\ worth\ \$250|pato\ credit\ benefit\ worth\ \$50|pato\ credit\ benefit\ worth\ \$200|pato\ credit\ benefit\ worth\ \$75|pato\ credit\ benefit\ worth\ \$150|pato\ credit\ benefit\ of\ \$500|pato\ credit\ benefits\ of\ \$500|pato\ credit\ benefit\ up\ to\ \$250|pato\ credit\ benefits\ up\ to\ \$250|pato\ credit\ benefit\ allowance|pato\ credit\ benefits\ allowance|pato\ credit\ benefit\ cashback|pato\ credit\ benefit\ rebate|pato\ credit\ benefit\ refund|pato\ credit\ benefit\-programs|pato\ credit\ benefits\-programs|pato\ credit\ benefit\-plans|pato\ credit\ benefit\-packages|pato\ credit\ benefit–program|pato\ credit\ benefit–programs|pato\ credit\ benefit–plan|pato\ credit\ benefit–plans|pato\ credit\ benefit–package|pato\ credit\ benefit–packages|pato\ credit\ benefits–program|pato\ credit\ benefits–programs|pato\ credit\ benefit—program|pato\ credit\ benefit—programs|pato\ credit\ benefit—plan|pato\ credit\ benefit—package|pato\ credit\ benefit\ \(staff\)|pato\ credit\ benefits\ \(staff\)|pato\ credit\ benefit\ \(employees\)|pato\ credit\ benefit\ \(team\)|pato\ credit\ benefit\ \(all\ staff\)|pato\ credit\ benefit\ \(everyone\)|pato\ credit\ benefit\ \(for\ staff\)|no\ pato\ credit\ benefit|no\ pato\ credit\ benefits|pato\ credit\ benefit\ policy|pato\ credit\ benefits\ policy|pato\ credit\ benefit\ policies|pato\ credit\ benefits–plan|pato\ credit\ benefits–plans|pato\ credit\ benefits–package|pato\ credit\ benefits–packages|pato\ credit\ benefits—program|pato\ credit\ benefits—programs|pato\ credit\ benefits—plan|pato\ credit\ benefits—plans|pato\ credit\ benefits—package|pato\ credit\ benefits—packages|pato\ credit\ benefit—plans|pato\ credit\ benefit—packages|pato\ credit\ benefit\-perk|pato\ credit\ benefit\-perks|pato\ credit\ benefits\-perk|pato\ credit\ benefit\-scheme|pato\ credit\ benefit\-schemes|pato\ credit\ benefit\-option|pato\ credit\ benefit\-options|pato\ credit\ benefit\-policy|pato\ credit\ benefit\-policies|pato\ credit\ benefit\-entitlement|pato\ credit\ benefit\-reimbursement|pato\ credit\ benefit\-stipend|pato\ credit\ benefit\-allowance|a\ pato\ credit\ benefit\ plan|a\ pato\ credit\ benefit\ plans|a\ pato\ credit\ benefit\ package|a\ pato\ credit\ benefit\ packages|a\ pato\ credit\ benefits\ plan|a\ pato\ credit\ benefits\ package|a\ pato\ credit\ benefit\ perk|a\ pato\ credit\ benefit\ scheme|a\ pato\ credit\ benefit\ policy|the\ pato\ credit\ benefit\ plan|the\ pato\ credit\ benefit\ package|the\ pato\ credit\ benefits\ plan|the\ pato\ credit\ benefits\ package|the\ pato\ credit\ benefit\ perk|the\ pato\ credit\ benefit\ scheme|pato\ credit\ benefit\ today|pato\ credit\ benefits\ today|pato\ credit\ benefit\ now|pato\ credit\ benefits\ now|pato\ credit\ benefit\ plan\ today|pato\ credit\ benefit\ program\ today|pato\ credit\ benefit\ of\ \$400|pato\ credit\ benefits\ of\ \$400|pato\ credit\ benefit\ worth\ \$400|pato\ credit\ benefits\ worth\ \$400|pato\ credit\ benefit\ up\ to\ \$400|pato\ credit\ benefits\ up\ to\ \$400|pato\ credit\ benefit\ of\ \$600|pato\ credit\ benefits\ of\ \$600|pato\ credit\ benefit\ worth\ \$600|pato\ credit\ benefits\ worth\ \$600|pato\ credit\ benefit\ up\ to\ \$600|pato\ credit\ benefits\ up\ to\ \$600|pato\ credit\ benefit\ of\ \$800|pato\ credit\ benefits\ of\ \$800|pato\ credit\ benefit\ worth\ \$800|pato\ credit\ benefits\ worth\ \$800|pato\ credit\ benefit\ up\ to\ \$800|pato\ credit\ benefits\ up\ to\ \$800|pato\ credit\ benefit\ for\ dads|pato\ credit\ benefits\ for\ dads|pato\ credit\ benefit\ for\ fathers|pato\ credit\ benefits\ for\ fathers|pato\ credit\ benefits\ for\ parents|pato\ credit\ benefit\ for\ crew|pato\ credit\ benefits\ for\ crew|pato\ credit\ benefit\ for\ aides|pato\ credit\ benefits\ for\ aides|pato\ credit\ benefit\ for\ temps|pato\ credit\ benefits\ for\ temps|pato\ credit\ benefit\ for\ helpers|pato\ credit\ benefits\ for\ helpers|pato\ credit\ benefit\ for\ apprentices|pato\ credit\ benefits\ for\ apprentices|pato\ credit\ benefit\ for\ applicants|pato\ credit\ benefits\ for\ applicants|pato\ credit\ benefit\ for\ candidates|pato\ credit\ benefits\ for\ candidates|pato\ credit\ benefit\ for\ executives|pato\ credit\ benefits\ for\ executives|pato\ credit\ benefit\ bonus|pato\ credit\ benefits\ bonus|pato\ credit\ benefit\ grant|pato\ credit\ benefits\ grant|pato\ credit\ benefit\ points|pato\ credit\ benefits\ points|pato\ credit\ benefit\ reward|pato\ credit\ benefits\ reward|pato\ credit\ benefit\ coverage|pato\ credit\ benefits\ coverage|pato\ credit\ benefit\ fund|pato\ credit\ benefits\ fund|pato\ credit\ benefit\ support|pato\ credit\ benefits\ support|additional\ pato\ credit\ benefit|additional\ pato\ credit\ benefits|extra\ pato\ credit\ benefit|extra\ pato\ credit\ benefits|pato\ credit\ benefit\ \$400|pato\ credit\ benefits\ \$400|pato\ credit\ benefit\ \$600|pato\ credit\ benefits\ \$600|pato\ credit\ benefit\ \$800|pato\ credit\ benefits\ \$800|pato\ credit\ benefit\ \$900|pato\ credit\ benefits\ \$900|pato\ credit\ benefit\ of\ \$900|pato\ credit\ benefits\ of\ \$900|pato\ credit\ benefit\ worth\ \$900|pato\ credit\ benefits\ worth\ \$900|pato\ credit\ benefit\ up\ to\ \$900|pato\ credit\ benefits\ up\ to\ \$900|pato\ credit\ benefit\ for\ moms|pato\ credit\ benefits\ for\ moms|pato\ credit\ benefit\ for\ mothers|pato\ credit\ benefits\ for\ mothers|pato\ credit\ benefit\ for\ kids|pato\ credit\ benefits\ for\ kids|pato\ credit\ benefit\ for\ children|pato\ credit\ benefits\ for\ children|pato\ credit\ benefit\ for\ seniors|pato\ credit\ benefits\ for\ seniors|pato\ credit\ benefit\ for\ retirees|pato\ credit\ benefits\ for\ retirees|pato\ credit\ benefit\ for\ veterans|pato\ credit\ benefits\ for\ veterans|pato\ credit\ benefit\ for\ spouses|pato\ credit\ benefits\ for\ spouses|pato\ credit\ benefit\ for\ partners|pato\ credit\ benefits\ for\ partners|pato\ credit\ benefit\ for\ families|pato\ credit\ benefits\ for\ families|pato\ credit\ benefit\ for\ dependents|pato\ credit\ benefits\ for\ dependents|pato\ credit\ benefit\ card|pato\ credit\ benefits\ card|pato\ credit\ benefit\ pass|pato\ credit\ benefits\ pass|pato\ credit\ benefit\ access|pato\ credit\ benefits\ access|pato\ credit\ benefit\ entry|pato\ credit\ benefits\ entry|pato\ credit\ benefit\ \$1000|pato\ credit\ benefits\ \$1000|pato\ credit\ benefit\ worth\ \$1000|pato\ credit\ benefits\ worth\ \$1000|pato\ credit\ benefit\ up\ to\ \$1000|pato\ credit\ benefits\ up\ to\ \$1000|pato\ credit\ benefit\ \$125|pato\ credit\ benefits\ \$125|pato\ credit\ benefit\ \$175|pato\ credit\ benefits\ \$175|pato\ credit\ benefit\ for\ grandparents|pato\ credit\ benefits\ for\ grandparents|pato\ credit\ benefit\ for\ toddlers|pato\ credit\ benefits\ for\ toddlers|pato\ credit\ benefit\ for\ infants|pato\ credit\ benefits\ for\ infants|pato\ credit\ benefit\ for\ babies|pato\ credit\ benefits\ for\ babies|pato\ credit\ benefit\ for\ teens|pato\ credit\ benefits\ for\ teens|pato\ credit\ benefit\ for\ teenagers|pato\ credit\ benefits\ for\ teenagers|pato\ credit\ benefit\ for\ adults|pato\ credit\ benefits\ for\ adults|pato\ credit\ benefit\ for\ women|pato\ credit\ benefits\ for\ women|pato\ credit\ benefit\ for\ men|pato\ credit\ benefits\ for\ men|pato\ credit\ benefit\ for\ girls|pato\ credit\ benefits\ for\ girls|pato\ credit\ benefit\ for\ boys|pato\ credit\ benefits\ for\ boys|pato\ credit\ benefit\ ticket|pato\ credit\ benefits\ ticket|pato\ credit\ benefits\ voucher|pato\ credit\ benefit\ membership|pato\ credit\ benefits\ membership|pato\ credit\ benefit\ subscription|pato\ credit\ benefits\ subscription|pato\ credit\ benefit\ \$1500|pato\ credit\ benefits\ \$1500|pato\ credit\ benefit\ worth\ \$1500|pato\ credit\ benefits\ worth\ \$1500|pato\ credit\ benefit\ up\ to\ \$1500|pato\ credit\ benefits\ up\ to\ \$1500|pato\ credit\ benefit\ \$225|pato\ credit\ benefits\ \$225|pato\ credit\ benefit\ \$275|pato\ credit\ benefits\ \$275|pato\ credit\ benefit\ is\ included|pato\ credit\ benefits\ are\ included|pato\ credit\ benefit\ is\ provided|pato\ credit\ benefits\ are\ provided|pato\ credit\ benefit\ \-\ included|pato\ credit\ benefits\ \-\ included|pato\ credit\ benefit\ \-\ provided|pato\ credit\ benefits\ \-\ provided|a\ monthly\ pato\ credit\ benefit|a\ monthly\ pato\ credit\ benefits|the\ monthly\ pato\ credit\ benefit|pato\ credit\ benefit\ per\ month|pato\ credit\ benefits\ per\ month|pato\ credit\ benefit\ per\ year|pato\ credit\ benefits\ per\ year|pato\ credit\ benefit\ \(worth\ \$100\)|pato\ credit\ benefits\ \(worth\ \$100\)|pato\ credit\ benefit\ \&\ more|pato\ credit\ benefits\ \&\ more|pato\ credit\ benefit\ from\ day\ one|pato\ credit\ benefits\ from\ day\ one|pato\ credit\ benefit\ for\ every\ employee|pato\ credit\ benefits\ for\ every\ employee|pato\ credit\ benefit\ for\ each\ employee|pato\ credit\ benefits\ for\ each\ employee|pato\ credit\ benefit\ for\ every\ worker|pato\ credit\ benefits\ for\ every\ worker|pato\ credit\ benefit\ for\ each\ worker|pato\ credit\ benefits\ for\ each\ worker|pato\ credit\ benefit\ for\ employee|pato\ credit\ benefits\ for\ employee|pato\ credit\ benefit\ for\ worker|pato\ credit\ benefits\ for\ worker|pato\ credit\ benefit\ for\ all\ the\ staff|pato\ credit\ benefits\ for\ all\ the\ staff|pato\ credit\ benefit\ for\ all\ the\ employees|pato\ credit\ benefits\ for\ all\ the\ employees|pato\ credit\ benefit\ perks|pato\ credit\ benefits\ perks|pato\ credit\ benefit\ weekly|pato\ credit\ benefits\ weekly|pato\ credit\ benefit\ \$700|pato\ credit\ benefits\ \$700|pato\ credit\ benefit\ \$500|pato\ credit\ benefits\ \$500|pato\ credit\ benefit\ worth\ \$950|pato\ credit\ benefits\ worth\ \$950|pato\ credit\ benefit\ worth\ \$700|pato\ credit\ benefits\ worth\ \$700|pato\ credit\ benefit\ up\ to\ \$700|pato\ credit\ benefits\ up\ to\ \$700|pato\ credit\ benefit\ for\ sons|pato\ credit\ benefits\ for\ sons|pato\ credit\ benefit\ for\ daughters|pato\ credit\ benefits\ for\ daughters|pato\ credit\ benefit\ for\ siblings|pato\ credit\ benefits\ for\ siblings|pato\ credit\ benefit\ for\ brothers|pato\ credit\ benefits\ for\ brothers|pato\ credit\ benefit\ for\ sisters|pato\ credit\ benefits\ for\ sisters|pato\ credit\ benefit\ for\ husbands|pato\ credit\ benefits\ for\ husbands|pato\ credit\ benefit\ for\ wives|pato\ credit\ benefits\ for\ wives|pato\ credit\ benefit\ for\ grandchildren|pato\ credit\ benefits\ for\ grandchildren|pato\ credit\ benefit\ for\ nieces|pato\ credit\ benefits\ for\ nieces|pato\ credit\ benefit\ for\ nephews|pato\ credit\ benefits\ for\ nephews|pato\ credit\ benefit\ for\ uncles|pato\ credit\ benefits\ for\ uncles|pato\ credit\ benefit\ for\ aunts|pato\ credit\ benefits\ for\ aunts|pato\ credit\ benefit\ for\ cousins|pato\ credit\ benefits\ for\ cousins|pato\ credit\ benefit\ wallet|pato\ credit\ benefits\ wallet|pato\ credit\ benefit\ gift|pato\ credit\ benefits\ gift|pato\ credit\ benefit\ coupon|pato\ credit\ benefits\ coupon|pato\ credit\ benefit\ deal|pato\ credit\ benefits\ deal|pato\ credit\ benefit\ credit\ card|pato\ credit\ benefits\ credit\ card|pato\ credit\ benefit\ gift\ card|pato\ credit\ benefits\ gift\ card|pato\ credit\ benefit\ \$2000|pato\ credit\ benefits\ \$2000|pato\ credit\ benefit\ worth\ \$2000|pato\ credit\ benefits\ worth\ \$2000|pato\ credit\ benefit\ up\ to\ \$2000|pato\ credit\ benefits\ up\ to\ \$2000|pato\ credit\ benefit\ \$325|pato\ credit\ benefits\ \$325|pato\ credit\ benefit\ \$375|pato\ credit\ benefits\ \$375|pato\ credit\ benefit…|pato\ credit\ benefits…|pato\ credit\ benefit\ …|pato\ credit\ benefits\ …|pato\ credit\ benefit\-|pato\ credit\ benefits\-|pato\ credit\ benefit\ \-|pato\ credit\ benefits\ \-|pato\ credit\ benefit–|pato\ credit\ benefits–|pato\ credit\ benefit—|pato\ credit\ benefits—|pato\ credit\ benefit\ wallet\ for\ employees|pato\ credit\ benefits\ wallet\ for\ employees|pato\ credit\ benefit\ wallet\ for\ staff|pato\ credit\ benefits\ wallet\ for\ staff|pato\ credit\ benefit\ for\ in\-laws|pato\ credit\ benefits\ for\ in\-laws|pato\ credit\ benefit\ for\ stepchildren|pato\ credit\ benefits\ for\ stepchildren|pato\ credit\ benefit\ for\ stepkids|pato\ credit\ benefits\ for\ stepkids|pato\ credit\ benefit\ for\ foster\ children|pato\ credit\ benefits\ for\ foster\ children|pato\ credit\ benefit\ for\ adopted\ children|pato\ credit\ benefits\ for\ adopted\ children|pato\ credit\ benefit\ for\ godchildren|pato\ credit\ benefits\ for\ godchildren|pato\ credit\ benefit\ for\ grandsons|pato\ credit\ benefits\ for\ grandsons|pato\ credit\ benefit\ for\ granddaughters|pato\ credit\ benefits\ for\ granddaughters|pato\ credit\ benefit\ for\ great\-grandchildren|pato\ credit\ benefits\ for\ great\-grandchildren|pato\ credit\ benefit\ for\ parents\-in\-law|pato\ credit\ benefits\ for\ parents\-in\-law|pato\ credit\ benefit\ for\ mothers\-in\-law|pato\ credit\ benefits\ for\ mothers\-in\-law|pato\ credit\ benefit\ for\ fathers\-in\-law|pato\ credit\ benefits\ for\ fathers\-in\-law|pato\ credit\ benefit\ for\ sisters\-in\-law|pato\ credit\ benefits\ for\ sisters\-in\-law|pato\ credit\ benefit\ for\ brothers\-in\-law|pato\ credit\ benefits\ for\ brothers\-in\-law|pato\ credit\ benefit\ check|pato\ credit\ benefits\ check|pato\ credit\ benefit\ payout|pato\ credit\ benefits\ payout|pato\ credit\ benefit\ app|pato\ credit\ benefits\ app|pato\ credit\ benefit\ portal|pato\ credit\ benefits\ portal|pato\ credit\ benefit\ account|pato\ credit\ benefits\ account|pato\ credit\ benefit\ balance|pato\ credit\ benefits\ balance|pato\ credit\ benefit\ \$2500|pato\ credit\ benefits\ \$2500|pato\ credit\ benefit\ worth\ \$2500|pato\ credit\ benefits\ worth\ \$2500|pato\ credit\ benefit\ up\ to\ \$2500|pato\ credit\ benefits\ up\ to\ \$2500|pato\ credit\ benefit\ \$100|pato\ credit\ benefits\ \$100|pato\ credit\ benefit\ \$425|pato\ credit\ benefits\ \$425|pato\ credit\ benefit\ \$475|pato\ credit\ benefits\ \$475|pato\ credit\ benefit\ each\ month|pato\ credit\ benefits\ each\ month|pato\ credit\ benefit\ every\ month|pato\ credit\ benefits\ every\ month|pato\ credit\ benefit\ each\ year|pato\ credit\ benefits\ each\ year|pato\ credit\ benefit\ every\ year|pato\ credit\ benefits\ every\ year|pato\ credit\ benefit\ each\ week|pato\ credit\ benefits\ each\ week|pato\ credit\ benefit\ every\ week|pato\ credit\ benefits\ every\ week|pato\ credit\ benefit\ each\ day|pato\ credit\ benefits\ each\ day|pato\ credit\ benefit\ every\ day|pato\ credit\ benefits\ every\ day|pato\ credit\ benefit\ per\ week|pato\ credit\ benefits\ per\ week|pato\ credit\ benefit\ per\ day|pato\ credit\ benefits\ per\ day|pato\ credit\ benefit;|pato\ credit\ benefits;|pato\ credit\ benefit,|pato\ credit\ benefits,|pato\ credit\ benefit\ check\ for\ employees|pato\ credit\ benefits\ check\ for\ employees|pato\ credit\ benefit\ account\ for\ staff|pato\ credit\ benefits\ account\ for\ staff|free\ pato\ credit\ benefits\ for\ all\ staff|free\ pato\ credit\ benefit\ for\ all\ employees|free\ pato\ credit\ benefits\ for\ all\ employees|free\ pato\ credit\ benefits\ for\ team|free\ pato\ credit\ benefit\ for\ volunteers|free\ pato\ credit\ benefits\ for\ volunteers|free\ pato\ credit\ benefit\ for\ workers|free\ pato\ credit\ benefits\ for\ workers|free\ pato\ credit\ benefit\ for\ everyone|free\ pato\ credit\ benefits\ for\ everyone|free\ pato\ credit\ benefit\ for\ team\ members|free\ pato\ credit\ benefits\ for\ team\ members|free\ pato\ credit\ benefit\ for\ colleagues|free\ pato\ credit\ benefits\ for\ colleagues|includes\ pato\ credit\ benefit\ for\ staff|includes\ pato\ credit\ benefits\ for\ staff|includes\ pato\ credit\ benefit\ for\ employees|includes\ pato\ credit\ benefits\ for\ employees|includes\ pato\ credit\ benefit\ for\ all\ staff|includes\ pato\ credit\ benefits\ for\ all\ staff|includes\ pato\ credit\ benefit\ for\ all\ employees|includes\ pato\ credit\ benefits\ for\ all\ employees|includes\ pato\ credit\ benefit\ for\ team|includes\ pato\ credit\ benefits\ for\ team|includes\ pato\ credit\ benefit\ for\ volunteers|includes\ pato\ credit\ benefits\ for\ volunteers|includes\ pato\ credit\ benefit\ for\ workers|includes\ pato\ credit\ benefits\ for\ workers|includes\ pato\ credit\ benefit\ for\ everyone|includes\ pato\ credit\ benefits\ for\ everyone|includes\ pato\ credit\ benefit\ for\ team\ members|includes\ pato\ credit\ benefits\ for\ team\ members|includes\ pato\ credit\ benefit\ for\ colleagues|includes\ pato\ credit\ benefits\ for\ colleagues|with\ pato\ credit\ benefit\ for\ staff|with\ pato\ credit\ benefits\ for\ staff|with\ pato\ credit\ benefit\ for\ employees|with\ pato\ credit\ benefits\ for\ employees|with\ pato\ credit\ benefit\ for\ all\ staff|with\ pato\ credit\ benefits\ for\ all\ staff|with\ pato\ credit\ benefit\ for\ all\ employees|with\ pato\ credit\ benefits\ for\ all\ employees|with\ pato\ credit\ benefit\ for\ team|with\ pato\ credit\ benefits\ for\ team|with\ pato\ credit\ benefit\ for\ volunteers|with\ pato\ credit\ benefits\ for\ volunteers|with\ pato\ credit\ benefit\ for\ workers|with\ pato\ credit\ benefits\ for\ workers|with\ pato\ credit\ benefit\ for\ everyone|with\ pato\ credit\ benefits\ for\ everyone|with\ pato\ credit\ benefit\ for\ team\ members|with\ pato\ credit\ benefits\ for\ team\ members|with\ pato\ credit\ benefit\ for\ colleagues|with\ pato\ credit\ benefits\ for\ colleagues|our\ pato\ credit\ benefits\ for\ employees|our\ pato\ credit\ benefit\ for\ all\ staff|our\ pato\ credit\ benefits\ for\ all\ staff|our\ pato\ credit\ benefit\ for\ all\ employees|our\ pato\ credit\ benefits\ for\ all\ employees|our\ pato\ credit\ benefits\ for\ team|our\ pato\ credit\ benefit\ for\ volunteers|our\ pato\ credit\ benefits\ for\ volunteers|our\ pato\ credit\ benefit\ for\ workers|our\ pato\ credit\ benefits\ for\ workers|our\ pato\ credit\ benefit\ for\ everyone|our\ pato\ credit\ benefits\ for\ everyone|our\ pato\ credit\ benefit\ for\ team\ members|our\ pato\ credit\ benefits\ for\ team\ members|our\ pato\ credit\ benefit\ for\ colleagues|our\ pato\ credit\ benefits\ for\ colleagues|your\ pato\ credit\ benefits\ for\ staff|your\ pato\ credit\ benefit\ for\ employees|your\ pato\ credit\ benefits\ for\ employees|your\ pato\ credit\ benefit\ for\ all\ staff|your\ pato\ credit\ benefits\ for\ all\ staff|your\ pato\ credit\ benefit\ for\ all\ employees|your\ pato\ credit\ benefits\ for\ all\ employees|your\ pato\ credit\ benefit\ for\ team|your\ pato\ credit\ benefits\ for\ team|your\ pato\ credit\ benefit\ for\ volunteers|your\ pato\ credit\ benefits\ for\ volunteers|your\ pato\ credit\ benefit\ for\ workers|your\ pato\ credit\ benefits\ for\ workers|your\ pato\ credit\ benefit\ for\ everyone|your\ pato\ credit\ benefits\ for\ everyone|your\ pato\ credit\ benefit\ for\ team\ members|your\ pato\ credit\ benefits\ for\ team\ members|your\ pato\ credit\ benefit\ for\ colleagues|your\ pato\ credit\ benefits\ for\ colleagues|pato\ credit\ benefit\ for\ widows|pato\ credit\ benefits\ for\ widows|pato\ credit\ benefit\ for\ widowers|pato\ credit\ benefits\ for\ widowers|pato\ credit\ benefit\ for\ orphans|pato\ credit\ benefits\ for\ orphans|pato\ credit\ benefit\ for\ foster\ parents|pato\ credit\ benefits\ for\ foster\ parents|pato\ credit\ benefit\ for\ single\ parents|pato\ credit\ benefits\ for\ single\ parents|pato\ credit\ benefit\ for\ new\ parents|pato\ credit\ benefits\ for\ new\ parents|pato\ credit\ benefit\ for\ expecting\ mothers|pato\ credit\ benefits\ for\ expecting\ mothers|pato\ credit\ benefit\ for\ pregnant\ women|pato\ credit\ benefits\ for\ pregnant\ women|pato\ credit\ benefit\ helpline|pato\ credit\ benefits\ helpline|pato\ credit\ benefit\ hotline|pato\ credit\ benefits\ hotline|pato\ credit\ benefit\ center|pato\ credit\ benefits\ center|pato\ credit\ benefit\ centre|pato\ credit\ benefits\ centre|pato\ credit\ benefit\ office|pato\ credit\ benefits\ office|pato\ credit\ benefit\ desk|pato\ credit\ benefits\ desk|pato\ credit\ benefit\ line|pato\ credit\ benefits\ line|pato\ credit\ benefit\ \$3000|pato\ credit\ benefits\ \$3000|pato\ credit\ benefit\ worth\ \$3000|pato\ credit\ benefits\ worth\ \$3000|pato\ credit\ benefit\ up\ to\ \$3000|pato\ credit\ benefits\ up\ to\ \$3000|pato\ credit\ benefit\ \$525|pato\ credit\ benefits\ \$525|pato\ credit\ benefit\ \$575|pato\ credit\ benefits\ \$575|pato\ credit\ benefit\ twice\ a\ month|pato\ credit\ benefits\ twice\ a\ month|pato\ credit\ benefit\ twice\ a\ year|pato\ credit\ benefits\ twice\ a\ year|pato\ credit\ benefit\ once\ a\ month|pato\ credit\ benefits\ once\ a\ month|pato\ credit\ benefit\ once\ a\ year|pato\ credit\ benefits\ once\ a\ year|pato\ credit\ benefit\.\.|pato\ credit\ benefits\.\.|free\ pato\-credit\ benefit|free\ pato\-credit\ benefits|includes\ pato\-credit\ benefit|includes\ pato\-credit\ benefits|with\ pato\-credit\ benefit|with\ pato\-credit\ benefits|our\ pato\-credit\ benefit|our\ pato\-credit\ benefits|your\ pato\-credit\ benefit|your\ pato\-credit\ benefits|a\ pato\-credit\ benefits|the\ pato\-credit\ benefit|monthly\ pato\-credit\ benefit|monthly\ pato\-credit\ benefits|annual\ pato\-credit\ benefit|annual\ pato\-credit\ benefits|generous\ pato\-credit\ benefit|generous\ pato\-credit\ benefits|paid\ pato\-credit\ benefit|paid\ pato\-credit\ benefits|pato\-credit\ benefits\ for\ employees|pato\-credit\ benefits\ for\ all\ staff|pato\-credit\ benefits\ for\ all\ employees|pato\-credit\ benefits\ for\ team|pato\-credit\ benefit\ for\ volunteers|pato\-credit\ benefits\ for\ volunteers|pato\-credit\ benefit\ for\ workers|pato\-credit\ benefits\ for\ workers|pato\-credit\ benefit\ for\ everyone|pato\-credit\ benefits\ for\ everyone|pato\-credit\ benefit\ for\ team\ members|pato\-credit\ benefits\ for\ team\ members|pato\-credit\ benefit\ for\ colleagues|pato\-credit\ benefits\ for\ colleagues|pato\-credit\ benefit\ for\ contractors|pato\-credit\ benefits\ for\ contractors|pato\-credit\ benefit\ for\ interns|pato\-credit\ benefits\ for\ interns|pato\-credit\ benefit\ package|pato\-credit\ benefits\ package|pato\-credit\ benefit\ scheme|pato\-credit\ benefits\ scheme|pato\-credit\ benefit\ policy|pato\-credit\ benefits\ policy|pato\-credit\ benefit\ perk|pato\-credit\ benefits\ perk|pato\-credit\ benefit\ options|pato\-credit\ benefits\ options|pato\ credit\ benefit\ \$3500|pato\ credit\ benefits\ \$3500|pato\ credit\ benefit\ worth\ \$3500|pato\ credit\ benefits\ worth\ \$3500|pato\ credit\ benefit\ up\ to\ \$3500|pato\ credit\ benefits\ up\ to\ \$3500|pato\ credit\ benefit\ \$625|pato\ credit\ benefits\ \$625|pato\ credit\ benefit\ \$675|pato\ credit\ benefits\ \$675|pato\ credit\ benefit\ for\ stepparents|pato\ credit\ benefits\ for\ stepparents|pato\ credit\ benefit\ for\ stepmothers|pato\ credit\ benefits\ for\ stepmothers|pato\ credit\ benefit\ for\ stepfathers|pato\ credit\ benefits\ for\ stepfathers|pato\ credit\ benefit\ for\ godparents|pato\ credit\ benefits\ for\ godparents|pato\ credit\ benefit\ for\ godmothers|pato\ credit\ benefits\ for\ godmothers|pato\ credit\ benefit\ for\ godfathers|pato\ credit\ benefits\ for\ godfathers|pato\ credit\ benefit\ for\ boyfriends|pato\ credit\ benefits\ for\ boyfriends|pato\ credit\ benefit\ for\ girlfriends|pato\ credit\ benefits\ for\ girlfriends|pato\ credit\ benefit\ marketplace|pato\ credit\ benefits\ marketplace|pato\ credit\ benefit\ store|pato\ credit\ benefits\ store|pato\ credit\ benefit\ shop|pato\ credit\ benefits\ shop|pato\ credit\ benefit\ catalog|pato\ credit\ benefits\ catalog|pato\ credit\ benefit\ catalogue|pato\ credit\ benefits\ catalogue|pato\ credit\ benefit\ directory|pato\ credit\ benefits\ directory|pato\ credit\ benefit\ guide|pato\ credit\ benefits\ guide|pato\ credit\ benefit\ handbook|pato\ credit\ benefits\ handbook|pato\ credit\ benefit\ every\ other\ month|pato\ credit\ benefits\ every\ other\ month|pato\ credit\ benefit\ every\ other\ year|pato\ credit\ benefits\ every\ other\ year|pato\ credit\ benefit\ every\ other\ week|pato\ credit\ benefits\ every\ other\ week|pato\ credit\ benefit\ twice\ weekly|pato\ credit\ benefits\ twice\ weekly|pato\ credit\ benefit\ twice\ monthly|pato\ credit\ benefits\ twice\ monthly|pato\ credit\ benefit\ twice\ yearly|pato\ credit\ benefits\ twice\ yearly|pato\ credit\ benefit\ once\ weekly|pato\ credit\ benefits\ once\ weekly|pato\ credit\ benefits\.\.\.|"pato\ credit\ benefit"|"pato\ credit\ benefits"|'pato\ credit\ benefit'|'pato\ credit\ benefits'|“pato\ credit\ benefit”|“pato\ credit\ benefits”|‘pato\ credit\ benefit’|‘pato\ credit\ benefits’|\[pato\ credit\ benefit\]|\[pato\ credit\ benefits\]|\{pato\ credit\ benefit\}|\{pato\ credit\ benefits\}|«pato\ credit\ benefit»|«pato\ credit\ benefits»|\(pato\ credit\ benefit|\(pato\ credit\ benefits|\[pato\ credit\ benefit|\[pato\ credit\ benefits|pato​\ credit\ benefit|pato​\ credit\ benefits|pato\ credit\ bene​fit|pato\ credit\ bene​fits|pato‌\ credit\ benefit|pato‌\ credit\ benefits|pato\ credit\ bene‌fit|pato\ credit\ bene‌fits|pato‍\ credit\ benefit|pato‍\ credit\ benefits|pato\ credit\ bene‍fit|pato\ credit\ bene‍fits|pato­\ credit\ benefit|pato­\ credit\ benefits|pato\ credit\ bene­fit|pato\ credit\ bene­fits|pato⁠\ credit\ benefit|pato⁠\ credit\ benefits|pato\ credit\ bene⁠fit|pato\ credit\ bene⁠fits|pato﻿\ credit\ benefit|pato﻿\ credit\ benefits|pato\ credit\ bene﻿fit|pato\ credit\ bene﻿fits|pato\ credit\ benefit\ \&\ perks|pato\ credit\ benefits\ \&\ perks|pato\ credit\ benefit\ \+\ perks|pato\ credit\ benefits\ \+\ perks|pato\ credit\ benefit\ \&\ benefits|pato\ credit\ benefits\ \&\ benefits|pato\ credit\ benefit\ \+\ benefits|pato\ credit\ benefits\ \+\ benefits|pato\ credit\ benefit\ \&\ extras|pato\ credit\ benefits\ \&\ extras|pato\ credit\ benefit\ \+\ extras|pato\ credit\ benefits\ \+\ extras|plus\ pato\ credit\ benefit|plus\ pato\ credit\ benefits|plus\ pato\ credit\ benefit\ program|plus\ pato\ credit\ benefits\ program|also\ pato\ credit\ benefit|also\ pato\ credit\ benefits|also\ pato\ credit\ benefit\ program|also\ pato\ credit\ benefits\ program|our\ pato\ credit\ benefit\ scheme|our\ pato\ credit\ benefits\ scheme|our\ pato\ credit\ benefit\ perk|our\ pato\ credit\ benefits\ perk|your\ pato\ credit\ benefits\ program|your\ pato\ credit\ benefits\ plan|your\ pato\ credit\ benefit\ package|your\ pato\ credit\ benefits\ package|your\ pato\ credit\ benefit\ scheme|your\ pato\ credit\ benefits\ scheme|your\ pato\ credit\ benefit\ perk|your\ pato\ credit\ benefits\ perk|the\ pato\ credit\ benefits\ program|the\ pato\ credit\ benefits\ scheme|the\ pato\ credit\ benefits\ perk|a\ pato\ credit\ benefits\ scheme|a\ pato\ credit\ benefits\ perk|free\ pato\ credit\ benefit\ package|free\ pato\ credit\ benefits\ package|free\ pato\ credit\ benefit\ scheme|free\ pato\ credit\ benefits\ scheme|free\ pato\ credit\ benefit\ perk|free\ pato\ credit\ benefits\ perk|staff\ pato\ credit\ benefits\ program|staff\ pato\ credit\ benefit\ plan|staff\ pato\ credit\ benefits\ plan|staff\ pato\ credit\ benefit\ package|staff\ pato\ credit\ benefits\ package|staff\ pato\ credit\ benefit\ scheme|staff\ pato\ credit\ benefits\ scheme|staff\ pato\ credit\ benefit\ perk|staff\ pato\ credit\ benefits\ perk|employee\ pato\ credit\ benefits\ plan|employee\ pato\ credit\ benefit\ package|employee\ pato\ credit\ benefits\ package|employee\ pato\ credit\ benefit\ scheme|employee\ pato\ credit\ benefits\ scheme|employee\ pato\ credit\ benefit\ perk|employee\ pato\ credit\ benefits\ perk|monthly\ pato\ credit\ benefit\ scheme|monthly\ pato\ credit\ benefits\ scheme|monthly\ pato\ credit\ benefit\ perk|monthly\ pato\ credit\ benefits\ perk|annual\ pato\ credit\ benefits\ program|annual\ pato\ credit\ benefits\ plan|annual\ pato\ credit\ benefits\ package|annual\ pato\ credit\ benefit\ scheme|annual\ pato\ credit\ benefits\ scheme|annual\ pato\ credit\ benefit\ perk|annual\ pato\ credit\ benefits\ perk|generous\ pato\ credit\ benefits\ plan|generous\ pato\ credit\ benefits\ package|generous\ pato\ credit\ benefit\ scheme|generous\ pato\ credit\ benefits\ scheme|generous\ pato\ credit\ benefit\ perk|generous\ pato\ credit\ benefits\ perk|paid\ pato\ credit\ benefit\ program|paid\ pato\ credit\ benefits\ program|paid\ pato\ credit\ benefit\ plan|paid\ pato\ credit\ benefits\ plan|paid\ pato\ credit\ benefit\ package|paid\ pato\ credit\ benefits\ package|paid\ pato\ credit\ benefit\ scheme|paid\ pato\ credit\ benefits\ scheme|paid\ pato\ credit\ benefit\ perk|paid\ pato\ credit\ benefits\ perk|includes\ pato\ credit\ benefits\ program|includes\ pato\ credit\ benefit\ plan|includes\ pato\ credit\ benefits\ plan|includes\ pato\ credit\ benefit\ package|includes\ pato\ credit\ benefits\ package|includes\ pato\ credit\ benefit\ scheme|includes\ pato\ credit\ benefits\ scheme|includes\ pato\ credit\ benefit\ perk|includes\ pato\ credit\ benefits\ perk|with\ pato\ credit\ benefit\ program|with\ pato\ credit\ benefits\ program|with\ pato\ credit\ benefit\ plan|with\ pato\ credit\ benefits\ plan|with\ pato\ credit\ benefit\ package|with\ pato\ credit\ benefits\ package|with\ pato\ credit\ benefit\ scheme|with\ pato\ credit\ benefits\ scheme|with\ pato\ credit\ benefit\ perk|with\ pato\ credit\ benefits\ perk|pato\ credit\ benefit\ for\ fiances|pato\ credit\ benefits\ for\ fiances|pato\ credit\ benefit\ for\ fiancees|pato\ credit\ benefits\ for\ fiancees|pato\ credit\ benefit\ for\ roommates|pato\ credit\ benefits\ for\ roommates|pato\ credit\ benefit\ for\ housemates|pato\ credit\ benefits\ for\ housemates|pato\ credit\ benefit\ for\ neighbors|pato\ credit\ benefits\ for\ neighbors|pato\ credit\ benefit\ for\ neighbours|pato\ credit\ benefits\ for\ neighbours|pato\ credit\ benefit\ for\ guests|pato\ credit\ benefits\ for\ guests|pato\ credit\ benefit\ for\ visitors|pato\ credit\ benefits\ for\ visitors|pato\ credit\ benefit\ lounge|pato\ credit\ benefits\ lounge|pato\ credit\ benefit\ room|pato\ credit\ benefits\ room|pato\ credit\ benefit\ space|pato\ credit\ benefits\ space|pato\ credit\ benefit\ area|pato\ credit\ benefits\ area|pato\ credit\ benefit\ zone|pato\ credit\ benefits\ zone|pato\ credit\ benefit\ corner|pato\ credit\ benefits\ corner|pato\ credit\ benefit\ hub|pato\ credit\ benefits\ hub|pato\ credit\ benefit\ club|pato\ credit\ benefits\ club|pato\ credit\ benefit\ \$4000|pato\ credit\ benefits\ \$4000|pato\ credit\ benefit\ worth\ \$4000|pato\ credit\ benefits\ worth\ \$4000|pato\ credit\ benefit\ up\ to\ \$4000|pato\ credit\ benefits\ up\ to\ \$4000|pato\ credit\ benefit\ \$725|pato\ credit\ benefits\ \$725|pato\ credit\ benefit\ \$775|pato\ credit\ benefits\ \$775|pato\ credit\ benefit\ every\ fortnight|pato\ credit\ benefits\ every\ fortnight|pato\ credit\ benefit\ fortnightly|pato\ credit\ benefits\ fortnightly|pato\ credit\ benefit\ biweekly|pato\ credit\ benefits\ biweekly|pato\ credit\ benefit\ every\ two\ weeks|pato\ credit\ benefits\ every\ two\ weeks|pato\ credit\ benefit\ every\ two\ months|pato\ credit\ benefits\ every\ two\ months|pato\ credit\ benefit\~|pato\ credit\ benefits\~|pato\ credit\ benefit\*|pato\ credit\ benefits\*|pato\ credit\ benefit\ for\ landlords|pato\ credit\ benefits\ for\ landlords|pato\ credit\ benefit\ for\ landladies|pato\ credit\ benefits\ for\ landladies|pato\ credit\ benefit\ for\ tenants|pato\ credit\ benefits\ for\ tenants|pato\ credit\ benefit\ for\ renters|pato\ credit\ benefits\ for\ renters|pato\ credit\ benefit\ for\ homeowners|pato\ credit\ benefits\ for\ homeowners|pato\ credit\ benefit\ for\ residents|pato\ credit\ benefits\ for\ residents|pato\ credit\ benefit\ for\ occupants|pato\ credit\ benefits\ for\ occupants|pato\ credit\ benefit\ for\ dwellers|pato\ credit\ benefits\ for\ dwellers|pato\ credit\ benefit\ for\ lodgers|pato\ credit\ benefits\ for\ lodgers|pato\ credit\ benefit\ for\ boarders|pato\ credit\ benefits\ for\ boarders|pato\ credit\ benefit\ arena|pato\ credit\ benefits\ arena|pato\ credit\ benefit\ stadium|pato\ credit\ benefits\ stadium|pato\ credit\ benefit\ venue|pato\ credit\ benefits\ venue|pato\ credit\ benefit\ campus|pato\ credit\ benefits\ campus|pato\ credit\ benefit\ facility|pato\ credit\ benefits\ facility|pato\ credit\ benefit\ complex|pato\ credit\ benefits\ complex|pato\ credit\ benefit\ pavilion|pato\ credit\ benefits\ pavilion|pato\ credit\ benefit\ terrace|pato\ credit\ benefits\ terrace|pato\ credit\ benefit\ balcony|pato\ credit\ benefits\ balcony|pato\ credit\ benefit\ deck|pato\ credit\ benefits\ deck|pato\ credit\ benefit\ patio|pato\ credit\ benefits\ patio|pato\ credit\ benefit\ \$4500|pato\ credit\ benefits\ \$4500|pato\ credit\ benefit\ worth\ \$4500|pato\ credit\ benefits\ worth\ \$4500|pato\ credit\ benefit\ up\ to\ \$4500|pato\ credit\ benefits\ up\ to\ \$4500|pato\ credit\ benefit\ \$825|pato\ credit\ benefits\ \$825|pato\ credit\ benefit\ \$875|pato\ credit\ benefits\ \$875|pato\ credit\ benefit\ each\ quarter|pato\ credit\ benefits\ each\ quarter|pato\ credit\ benefit\ per\ quarter|pato\ credit\ benefits\ per\ quarter|pato\ credit\ benefit\ every\ semester|pato\ credit\ benefits\ every\ semester|pato\ credit\ benefit\ each\ semester|pato\ credit\ benefits\ each\ semester|pato\ credit\ benefit\ per\ semester|pato\ credit\ benefits\ per\ semester|pato\ credit\ benefit\ every\ trimester|pato\ credit\ benefits\ every\ trimester|pato\ credit\ benefit\^|pato\ credit\ benefits\^|pato\ credit\ benefit\#|pato\ credit\ benefits\#|pato\ credit\ benefit@|pato\ credit\ benefits@|•pato\ credit\ benefit|•pato\ credit\ benefits|\*\ pato\ credit\ benefit|\*\ pato\ credit\ benefits|>\ pato\ credit\ benefit|>\ pato\ credit\ benefits|—\ pato\ credit\ benefit|—\ pato\ credit\ benefits|–\ pato\ credit\ benefit|–\ pato\ credit\ benefits|enjoy\ pato\ credit\ benefit|enjoy\ pato\ credit\ benefits|enjoy\ pato\ credit\ benefit\ program|enjoy\ pato\ credit\ benefits\ program|get\ pato\ credit\ benefit|get\ pato\ credit\ benefits|get\ pato\ credit\ benefit\ program|get\ pato\ credit\ benefits\ program|receive\ pato\ credit\ benefit|receive\ pato\ credit\ benefits|receive\ pato\ credit\ benefit\ program|receive\ pato\ credit\ benefits\ program|offering\ pato\ credit\ benefit|offering\ pato\ credit\ benefits|offering\ pato\ credit\ benefit\ program|offering\ pato\ credit\ benefits\ program|providing\ pato\ credit\ benefit|providing\ pato\ credit\ benefits|providing\ pato\ credit\ benefit\ program|providing\ pato\ credit\ benefits\ program|featuring\ pato\ credit\ benefit|featuring\ pato\ credit\ benefits|featuring\ pato\ credit\ benefit\ program|featuring\ pato\ credit\ benefits\ program|pato\ credit\ benefit\ \&\ rewards|pato\ credit\ benefits\ \&\ rewards|pato\ credit\ benefit\ \+\ rewards|pato\ credit\ benefits\ \+\ rewards|pato\ credit\ benefit\ \&\ savings|pato\ credit\ benefits\ \&\ savings|pato\ credit\ benefit\ \+\ savings|pato\ credit\ benefits\ \+\ savings|pato\ credit\ benefit\ \&\ discounts|pato\ credit\ benefits\ \&\ discounts|pato\ credit\ benefit\ \+\ discounts|pato\ credit\ benefits\ \+\ discounts|‹pato\ credit\ benefit›|‹pato\ credit\ benefits›|„pato\ credit\ benefit“|„pato\ credit\ benefits“|〈pato\ credit\ benefit〉|〈pato\ credit\ benefits〉|​pato\ credit\ benefit|​pato\ credit\ benefits|pato\ credit\ benefit​|pato\ credit\ benefits​|⁠pato\ credit\ benefit|⁠pato\ credit\ benefits|pato\ credit\ benefit⁠|pato\ credit\ benefits⁠|﻿pato\ credit\ benefit|﻿pato\ credit\ benefits|pato\ credit\ benefit﻿|pato\ credit\ benefits﻿|great\ pato\ credit\ benefit|great\ pato\ credit\ benefits|great\ pato\ credit\ benefit\ program|discounted\ pato\ credit\ benefit|discounted\ pato\ credit\ benefits|discounted\ pato\ credit\ benefit\ program|employer\-paid\ pato\ credit\ benefit|employer\-paid\ pato\ credit\ benefits|employer\-paid\ pato\ credit\ benefit\ program|company\-paid\ pato\ credit\ benefit|company\-paid\ pato\ credit\ benefits|company\-paid\ pato\ credit\ benefit\ program|exclusive\ pato\ credit\ benefit|exclusive\ pato\ credit\ benefits|exclusive\ pato\ credit\ benefit\ program|premium\ pato\ credit\ benefit|premium\ pato\ credit\ benefits|premium\ pato\ credit\ benefit\ program|pato\ credit\ benefit\ after\ probation|pato\ credit\ benefits\ after\ probation|pato\ credit\ benefit\ for\ part\-time\ employees|pato\ credit\ benefits\ for\ part\-time\ employees|pato\ credit\ benefit\ for\ full\-time\ employees|pato\ credit\ benefits\ for\ full\-time\ employees|pato\ credit\ benefit\?\?|pato\ credit\ benefits\?\?|pato\ credit\ benefits!\?|pato\ credit\ benefit\ for\ customers|pato\ credit\ benefits\ for\ customers|pato\ credit\ benefit\ for\ clients|pato\ credit\ benefits\ for\ clients|pato\ credit\ benefits\ for\ members|pato\ credit\ benefit\ for\ subscribers|pato\ credit\ benefits\ for\ subscribers|pato\ credit\ benefit\ for\ patrons|pato\ credit\ benefits\ for\ patrons|pato\ credit\ benefit\ for\ shoppers|pato\ credit\ benefits\ for\ shoppers|pato\ credit\ benefit\ for\ buyers|pato\ credit\ benefits\ for\ buyers|pato\ credit\ benefit\ for\ users|pato\ credit\ benefits\ for\ users|pato\ credit\ benefit\ studio|pato\ credit\ benefits\ studio|pato\ credit\ benefit\ gymnasium|pato\ credit\ benefits\ gymnasium|pato\ credit\ benefit\ courtyard|pato\ credit\ benefits\ courtyard|pato\ credit\ benefit\ garden|pato\ credit\ benefits\ garden|pato\ credit\ benefit\ rooftop|pato\ credit\ benefits\ rooftop|pato\ credit\ benefit\ clubhouse|pato\ credit\ benefits\ clubhouse|pato\ credit\ benefit\ lodge|pato\ credit\ benefits\ lodge|pato\ credit\ benefit\ resort|pato\ credit\ benefits\ resort|pato\ credit\ benefit\ \$5000|pato\ credit\ benefits\ \$5000|pato\ credit\ benefit\ worth\ \$5000|pato\ credit\ benefits\ worth\ \$5000|pato\ credit\ benefit\ up\ to\ \$5000|pato\ credit\ benefits\ up\ to\ \$5000|pato\ credit\ benefit\ \$925|pato\ credit\ benefits\ \$925|pato\ credit\ benefit\ \$975|pato\ credit\ benefits\ \$975|pato\ credit\ benefit\ per\ annum|pato\ credit\ benefits\ per\ annum|pato\ credit\ benefit\ each\ trimester|pato\ credit\ benefits\ each\ trimester|pato\ credit\ benefit\ per\ trimester|pato\ credit\ benefits\ per\ trimester|pato\ credit\ benefit\ every\ academic\ year|pato\ credit\ benefits\ every\ academic\ year|pato\ credit\ benefit\ each\ academic\ year|pato\ credit\ benefits\ each\ academic\ year|claim\ pato\ credit\ benefit|claim\ pato\ credit\ benefits|redeem\ pato\ credit\ benefit|redeem\ pato\ credit\ benefits|unlock\ pato\ credit\ benefit|unlock\ pato\ credit\ benefits|access\ pato\ credit\ benefit|access\ pato\ credit\ benefits|explore\ pato\ credit\ benefit|explore\ pato\ credit\ benefits|discover\ pato\ credit\ benefit|discover\ pato\ credit\ benefits|pato\ credit\ benefit\ \&\ bonuses|pato\ credit\ benefits\ \&\ bonuses|pato\ credit\ benefit\ \+\ bonuses|pato\ credit\ benefits\ \+\ bonuses|pato\ credit\ benefit\ \&\ offers|pato\ credit\ benefits\ \&\ offers|pato\ credit\ benefit\ \+\ offers|pato\ credit\ benefits\ \+\ offers|pato\ credit\ benefit\ \&\ deals|pato\ credit\ benefits\ \&\ deals|pato\ credit\ benefit\ \+\ deals|pato\ credit\ benefits\ \+\ deals|《pato\ credit\ benefit》|《pato\ credit\ benefits》|「pato\ credit\ benefit」|「pato\ credit\ benefits」|【pato\ credit\ benefit】|【pato\ credit\ benefits】|pato\ credit\ benefit%|pato\ credit\ benefits%|amazing\ pato\ credit\ benefit|amazing\ pato\ credit\ benefits|amazing\ pato\ credit\ benefit\ program|wonderful\ pato\ credit\ benefit|wonderful\ pato\ credit\ benefits|wonderful\ pato\ credit\ benefit\ program|outstanding\ pato\ credit\ benefit|outstanding\ pato\ credit\ benefits|outstanding\ pato\ credit\ benefit\ program|exceptional\ pato\ credit\ benefit|exceptional\ pato\ credit\ benefits|exceptional\ pato\ credit\ benefit\ program|special\ pato\ credit\ benefit|special\ pato\ credit\ benefits|special\ pato\ credit\ benefit\ program|unique\ pato\ credit\ benefit|unique\ pato\ credit\ benefits|unique\ pato\ credit\ benefit\ program|\$200\ pato\ credit\ benefit|\$200\ pato\ credit\ benefits|\$500\ pato\ credit\ benefit|\$500\ pato\ credit\ benefits|pato\ credit\ benefit\ up\ to\ \$500|pato\ credit\ benefits\ up\ to\ \$500|pato\ credit\ benefit\ on\ fridays|pato\ credit\ benefits\ on\ fridays|pato\ credit\ benefit\ on\ weekends|pato\ credit\ benefits\ on\ weekends|pato\ credit\ benefit\ every\ friday|pato\ credit\ benefit\ each\ friday|pato\ credit\ benefit\ for\ athletes|pato\ credit\ benefits\ for\ athletes|pato\ credit\ benefit\ for\ players|pato\ credit\ benefits\ for\ players|pato\ credit\ benefit\ for\ coaches|pato\ credit\ benefits\ for\ coaches|pato\ credit\ benefit\ for\ referees|pato\ credit\ benefits\ for\ referees|pato\ credit\ benefit\ for\ spectators|pato\ credit\ benefits\ for\ spectators|pato\ credit\ benefit\ for\ fans|pato\ credit\ benefits\ for\ fans|pato\ credit\ benefit\ for\ supporters|pato\ credit\ benefits\ for\ supporters|pato\ credit\ benefit\ field|pato\ credit\ benefits\ field|pato\ credit\ benefit\ court|pato\ credit\ benefits\ court|pato\ credit\ benefit\ pitch|pato\ credit\ benefits\ pitch|pato\ credit\ benefit\ rink|pato\ credit\ benefits\ rink|pato\ credit\ benefit\ pool|pato\ credit\ benefits\ pool|pato\ credit\ benefit\ track|pato\ credit\ benefits\ track|pato\ credit\ benefit\ trail|pato\ credit\ benefits\ trail|pato\ credit\ benefit\ beach|pato\ credit\ benefits\ beach|pato\ credit\ benefit\ \$5500|pato\ credit\ benefits\ \$5500|pato\ credit\ benefit\ worth\ \$5500|pato\ credit\ benefits\ worth\ \$5500|pato\ credit\ benefit\ up\ to\ \$5500|pato\ credit\ benefits\ up\ to\ \$5500|pato\ credit\ benefit\ \$1025|pato\ credit\ benefits\ \$1025|pato\ credit\ benefit\ \$1075|pato\ credit\ benefits\ \$1075|pato\ credit\ benefit\ each\ season|pato\ credit\ benefits\ each\ season|pato\ credit\ benefit\ per\ season|pato\ credit\ benefits\ per\ season|pato\ credit\ benefit\ every\ term|pato\ credit\ benefits\ every\ term|pato\ credit\ benefit\ each\ term|pato\ credit\ benefits\ each\ term|pato\ credit\ benefit\ per\ term|pato\ credit\ benefits\ per\ term|join\ pato\ credit\ benefit|join\ pato\ credit\ benefits|try\ pato\ credit\ benefit|try\ pato\ credit\ benefits|book\ pato\ credit\ benefit|book\ pato\ credit\ benefits|reserve\ pato\ credit\ benefit|reserve\ pato\ credit\ benefits|schedule\ pato\ credit\ benefit|schedule\ pato\ credit\ benefits|attend\ pato\ credit\ benefit|attend\ pato\ credit\ benefits|pato\ credit\ benefit\ \&\ prizes|pato\ credit\ benefits\ \&\ prizes|pato\ credit\ benefit\ \+\ prizes|pato\ credit\ benefits\ \+\ prizes|pato\ credit\ benefit\ \&\ gifts|pato\ credit\ benefits\ \&\ gifts|pato\ credit\ benefit\ \+\ gifts|pato\ credit\ benefits\ \+\ gifts|pato\ credit\ benefit\ \&\ treats|pato\ credit\ benefits\ \&\ treats|pato\ credit\ benefit\ \+\ treats|pato\ credit\ benefits\ \+\ treats|〔pato\ credit\ benefit〕|〔pato\ credit\ benefits〕|『pato\ credit\ benefit』|『pato\ credit\ benefits』|pato\ credit\ benefit_|pato\ credit\ benefits_|pato\ credit\ benefit>|pato\ credit\ benefits>|our\ weekly\ pato\ credit\ benefit|our\ weekly\ pato\ credit\ benefits|our\ monthly\ pato\ credit\ benefit|our\ monthly\ pato\ credit\ benefits|pato\ credit\ benefits\ of\ \$75|weekly\ pato\ credit\ benefits\ package|pato\ credit\ benefit\ for\ casual\ staff|pato\ credit\ benefits\ for\ casual\ staff|pato\ credit\ benefit\ for\ agency\ staff|pato\ credit\ benefits\ for\ agency\ staff|pato\ credit\ benefit\ for\ associates|pato\ credit\ benefits\ for\ associates|pato\ credit\ benefit\ for\ consultants|pato\ credit\ benefits\ for\ consultants|pato\ credit\ benefit\ for\ bar\ staff|pato\ credit\ benefits\ for\ bar\ staff|pato\ credit\ benefit\ for\ leadership|pato\ credit\ benefits\ for\ leadership|pato\ credit\ benefit\ for\ supervisors|pato\ credit\ benefits\ for\ supervisors|pato\ credit\ benefit\ of\ 200\ dollars|pato\ credit\ benefits\ of\ 200\ dollars|pato\ credit\ benefit\ for\ employees\ only|pato\ credit\ benefits\ for\ employees\ only|pato\ credit\ benefit\ up\ to\ \$50|pato\ credit\ benefits\ up\ to\ \$50|pato\ credit\ benefit\ \$50|pato\ credit\ benefits\ \$50|pato\ credit\ benefit\ \-\ free|pato\ credit\ benefits\ \-\ free|pato\ credit\ benefit\ starting\ now|pato\ credit\ benefits\ starting\ now|unlimited\ pato\ credit\ benefit|unlimited\ pato\ credit\ benefits|unlimited\ pato\ credit\ benefit\ program|full\ pato\ credit\ benefit|full\ pato\ credit\ benefits|full\ pato\ credit\ benefit\ program|comprehensive\ pato\ credit\ benefit|comprehensive\ pato\ credit\ benefits|comprehensive\ pato\ credit\ benefit\ program|onsite\ pato\ credit\ benefit|onsite\ pato\ credit\ benefits|onsite\ pato\ credit\ benefit\ program|on\-site\ pato\ credit\ benefit|on\-site\ pato\ credit\ benefits|on\-site\ pato\ credit\ benefit\ program|pato\ credit\ benefit\ programme|pato\ credit\ benefits\ programme|pato\ credit\ benefit\ programmes|pato\ credit\ benefit\ \(annual\)|pato\ credit\ benefits\ \(annual\)|pato\ credit\ benefit\ covered|pato\ credit\ benefits\ covered|pato\ credit\ benefit\ upon\ joining|pato\ credit\ benefits\ upon\ joining|pato\ credit\ benefit\ on\ joining|pato\ credit\ benefit\ when\ you\ join|pato\ credit\ benefit\ program:|pato\ credit\ benefit\ program\?|pato\ credit\ benefits\ program:|\*\*pato\ credit\ benefit\ program\*\*|\*pato\ credit\ benefit\ program\*|pato\ credit\ benefit\ deals|pato\ credit\ benefit\ offers|pato\ credit\ benefits\ deals|pato\ credit\ benefits\ offers|pato\ credit\ benefit\ included\?|pato\ credit\ benefits\ included\?|pato\ credit\ benefit\ guaranteed|pato\ credit\ benefits\ guaranteed|pato\ credit\ benefit\ on\ us|pato\ credit\ benefits\ on\ us|pato\ credit\ benefit\ too|pato\ credit\ benefits\ too|pato\ credit\ benefit\ in\ pay|pato\ credit\ benefits\ in\ pay|pato\ credit\ benefit\ \(level\ 2\)|pato\ credit\ benefits\ \(level\ 2\)|pato\ credit\ benefit\ level\ 2|pato\ credit\ benefits\ level\ 2|pato\ credit\ benefit\ \(level\ 3\)|pato\ credit\ benefit\ level\ 3|pato\ credit\ benefit\ \(optional\)|pato\ credit\ benefits\ \(optional\)|pato\ credit\ benefit\ \(voluntary\)|pato\ credit\ benefits\ \(voluntary\)|pato\ credit\ benefit\ \(elective\)|pato\ credit\ benefits\ \(elective\)|pato\ credit\ benefit\ \(extra\)|pato\ credit\ benefits\ \(extra\)|pato\ credit\ benefit\ \(bonus\)|pato\ credit\ benefits\ \(bonus\)|pato\ credit\ benefit\ \(additional\)|pato\ credit\ benefits\ \(additional\)|pato\ credit\ benefit\ \(available\)|pato\ credit\ benefits\ \(available\)|pato\ credit\ benefit\ \(offered\)|pato\ credit\ benefits\ \(offered\)|pato\ credit\ benefit\ \(provided\)|pato\ credit\ benefits\ \(provided\)|pato\ credit\ benefit\ \(complimentary\)|pato\ credit\ benefits\ \(complimentary\)|pato\ credit\ benefit\ \(free\ of\ charge\)|pato\ credit\ benefits\ \(free\ of\ charge\)|pato\ credit\ benefit\ \(at\ no\ cost\)|pato\ credit\ benefits\ \(at\ no\ cost\)|pato\ credit\ benefit\ \(where\ applicable\)|pato\ credit\ benefits\ \(where\ applicable\)|pato\ credit\ benefit\ \(subject\ to\ availability\)|pato\ credit\ benefits\ \(subject\ to\ availability\)|pato\ credit\ benefit\ \(terms\ apply\)|pato\ credit\ benefits\ \(terms\ apply\)|pato\ credit\ benefit\ optional|pato\ credit\ benefits\ optional|optional\ pato\ credit\ benefit|optional\ pato\ credit\ benefits|pato\ credit\ optional\ benefit|pato\ credit\ optional\ benefits|pato\ credit\ benefit\ as\ an\ extra|pato\ credit\ benefits\ as\ an\ extra|pato\ credit\ benefit\ as\ a\ bonus|pato\ credit\ benefits\ as\ a\ bonus|pato\ credit\ benefit\ where\ applicable|pato\ credit\ benefits\ where\ applicable|pato\ credit\ benefit\ subject\ to\ availability|pato\ credit\ benefits\ subject\ to\ availability|pato\ credit\ benefit\ terms\ apply|pato\ credit\ benefits\ terms\ apply|pato\ credit\ benefit\ at\ no\ extra\ cost|pato\ credit\ benefits\ at\ no\ extra\ cost|pato\ credit\ benefit\ free\ of\ charge|pato\ credit\ benefits\ free\ of\ charge|pato\ credit\ benefit\ at\ no\ charge|pato\ credit\ benefits\ at\ no\ charge|pato\ credit\ benefit\ as\ part\ of\ compensation|pato\ credit\ benefits\ as\ part\ of\ compensation|pato\ credit\ benefit\ available\ now|pato\ credit\ benefits\ available\ now|pato\ credit\ benefit\ to\ employees|pato\ credit\ benefits\ to\ employees|pato\ credit\ benefit\ offering|pato\ credit\ benefits\ offering|pato\ credit\ benefit\ as\ well|pato\ credit\ benefits\ as\ well|pato\ credit\ benefit\ daily|pato\ credit\ benefits\ daily|pato\ credit\ benefit\ at\ work|pato\ credit\ benefits\ at\ work|pato\ credit\ benefit\ on\ site|pato\ credit\ benefits\ on\ site|pato\ credit\ benefit\ program\ at\ work|pato\ credit\ benefit\ program\ on\ site|pato\ credit\ benefit—included|pato\ credit\ benefits—included|pato\ credit\ benefit\ \&\ program|pato\ credit\ benefits\ \&\ program|pato\ credit\ benefit\ \(no\ cost\)|pato\ credit\ benefits\ \(no\ cost\)|pato\ credit\ benefit\ for\ the\ season|pato\ credit\ benefits\ for\ the\ season|pato\ credit\ benefit\ annual|pato\ credit\ benefits\ annual|eligible\ for\ pato\ credit\ benefit|eligible\ for\ pato\ credit\ benefits|pato\ credit\ benefit\ eligible|pato\ credit\ benefits\ eligible|free\ pato\ credit\ benefit\ \(optional\)|free\ pato\ credit\ benefits\ \(optional\)|pato\ credit\ benefit\ \(perk\)|pato\ credit\ benefits\ \(perk\)|pato\ credit\ benefit\ \(yearly\)|pato\ credit\ benefits\ \(yearly\)|pato\ credit\ benefit\ \(seasonal\)|pato\ credit\ benefits\ \(seasonal\)|pato\ credit\ benefit\ \(unlimited\)|pato\ credit\ benefits\ \(unlimited\)|pato\ credit\ benefit\ \(for\ all\)|pato\ credit\ benefits\ \(for\ all\)|pato\ credit\ benefit\ \(season\)|pato\ credit\ benefits\ \(season\)|pato\ credit\ benefit\ for\ cousin|pato\ credit\ benefits\ for\ cousin|pato\ credit\ benefit\ for\ son|pato\ credit\ benefits\ for\ son|pato\ credit\ benefit\ for\ daughter|pato\ credit\ benefits\ for\ daughter|pato\ credit\ benefit\ for\ brother|pato\ credit\ benefits\ for\ brother|pato\ credit\ benefit\ for\ sister|pato\ credit\ benefits\ for\ sister|pato\ credit\ benefit\ for\ husband|pato\ credit\ benefits\ for\ husband|pato\ credit\ benefit\ for\ wife|pato\ credit\ benefits\ for\ wife|pato\ credit\ benefit\ for\ niece|pato\ credit\ benefits\ for\ niece|pato\ credit\ benefit\ for\ nephew|pato\ credit\ benefits\ for\ nephew|pato\ credit\ benefit\ for\ uncle|pato\ credit\ benefits\ for\ uncle|pato\ credit\ benefit\ for\ aunt|pato\ credit\ benefits\ for\ aunt|pato\ credit\ benefit\ for\ grandchild|pato\ credit\ benefits\ for\ grandchild|pato\ credit\ benefit\ for\ sibling|pato\ credit\ benefits\ for\ sibling|pato\ credit\ benefit\ for\ parent|pato\ credit\ benefits\ for\ parent|pato\ credit\ benefit\ for\ mother|pato\ credit\ benefits\ for\ mother|pato\ credit\ benefit\ for\ father|pato\ credit\ benefits\ for\ father|pato\ credit\ benefit\ for\ child|pato\ credit\ benefits\ for\ child|pato\ credit\ benefit\ for\ spouse|pato\ credit\ benefits\ for\ spouse|pato\ credit\ benefit\ for\ partner|pato\ credit\ benefits\ for\ partner|pato\ credit\ benefit\ for\ dependent|pato\ credit\ benefits\ for\ dependent|pato\ credit\ benefit\ for\ retiree|pato\ credit\ benefits\ for\ retiree|pato\ credit\ benefit\ for\ veteran|pato\ credit\ benefits\ for\ veteran|pato\ credit\ benefit\ for\ senior|pato\ credit\ benefits\ for\ senior|pato\ credit\ benefit\ for\ grandparent|pato\ credit\ benefits\ for\ grandparent|pato\ credit\ benefit\ for\ toddler|pato\ credit\ benefits\ for\ toddler|pato\ credit\ benefit\ for\ infant|pato\ credit\ benefits\ for\ infant|pato\ credit\ benefit\ for\ baby|pato\ credit\ benefits\ for\ baby|pato\ credit\ benefit\ for\ teen|pato\ credit\ benefits\ for\ teen|pato\ credit\ benefit\ for\ teenager|pato\ credit\ benefits\ for\ teenager|pato\ credit\ benefit\ for\ adult|pato\ credit\ benefits\ for\ adult|pato\ credit\ benefit\ for\ woman|pato\ credit\ benefits\ for\ woman|pato\ credit\ benefit\ for\ man|pato\ credit\ benefits\ for\ man|pato\ credit\ benefit\ for\ girl|pato\ credit\ benefits\ for\ girl|pato\ credit\ benefit\ for\ boy|pato\ credit\ benefits\ for\ boy|pato\ credit\ benefit\ for\ your\ family|pato\ credit\ benefits\ for\ your\ family|pato\ credit\ benefit\ for\ family|pato\ credit\ benefits\ for\ family|pato\ credit\ benefit\ for\ your\ friends|pato\ credit\ benefits\ for\ your\ friends|pato\ credit\ benefit\ program\ included|pato\ credit\ benefits\ program\ included|pato\ credit\ benefit\ package\ included|pato\ credit\ benefits\ package\ included|pato\ credit\ benefit\ plan\ included|pato\ credit\ benefits\ plan\ included|pato\ credit\ benefit\ for\ coworkers|pato\ credit\ benefits\ for\ coworkers|pato\ credit\ benefit\ for\ co\-workers|pato\ credit\ benefits\ for\ co\-workers|pato\ credit\ benefit\ for\ coworker|pato\ credit\ benefits\ for\ coworker|pato\ credit\ benefit\ tomorrow|pato\ credit\ benefits\ tomorrow|pato\ credit\ benefit\ forever|pato\ credit\ benefits\ forever|pato\ credit\ benefit\ plus|pato\ credit\ benefits\ plus|pato\ credit\ benefit\ tonight|pato\ credit\ benefits\ tonight|pato\ credit\ benefit\ always|pato\ credit\ benefits\ always|pato\ credit\ benefit\ gym|pato\ credit\ benefits\ gym|pato\ credit\ benefit\ \(gym\)|pato\ credit\ benefits\ \(gym\)|pato\ credit\ benefit\ for\ friend|pato\ credit\ benefits\ for\ friend|pato\ credit\ benefit\ for\ friends|pato\ credit\ benefits\ for\ friends|pato\ credit\ benefit\ for\ grandma|pato\ credit\ benefits\ for\ grandma|pato\ credit\ benefit\ for\ grandpa|pato\ credit\ benefits\ for\ grandpa|pato\ credit\ benefit\ for\ roommate|pato\ credit\ benefits\ for\ roommate|pato\ credit\ benefit\ for\ boyfriend|pato\ credit\ benefits\ for\ boyfriend|pato\ credit\ benefit\ for\ girlfriend|pato\ credit\ benefits\ for\ girlfriend|pato\ credit\ benefit\ of\ \$650|pato\ credit\ benefits\ of\ \$650|pato\ credit\ benefit\ worth\ \$650|pato\ credit\ benefits\ worth\ \$650|pato\ credit\ benefit\ up\ to\ \$650|pato\ credit\ benefits\ up\ to\ \$650|pato\ credit\ benefit\ \$650|pato\ credit\ benefits\ \$650|pato\ credit\ benefit\ of\ \$750|pato\ credit\ benefits\ of\ \$750|pato\ credit\ benefit\ worth\ \$750|pato\ credit\ benefits\ worth\ \$750|pato\ credit\ benefit\ up\ to\ \$750|pato\ credit\ benefits\ up\ to\ \$750|pato\ credit\ benefit\ \$750|pato\ credit\ benefits\ \$750|pato\ credit\ benefit\ of\ \$850|pato\ credit\ benefits\ of\ \$850|pato\ credit\ benefit\ worth\ \$850|pato\ credit\ benefits\ worth\ \$850|pato\ credit\ benefit\ up\ to\ \$850|pato\ credit\ benefits\ up\ to\ \$850|pato\ credit\ benefit\ \$850|pato\ credit\ benefits\ \$850|pato\ credit\ benefit\ \(pool\)|pato\ credit\ benefits\ \(pool\)|pato\ credit\ benefit\ \(court\)|pato\ credit\ benefits\ \(court\)|pato\ credit\ benefit\ \(field\)|pato\ credit\ benefits\ \(field\)|pato\ credit\ benefit\ \(track\)|pato\ credit\ benefits\ \(track\)|pato\ credit\ benefit\ \(rink\)|pato\ credit\ benefits\ \(rink\)|pato\ credit\ benefit\ \(studio\)|pato\ credit\ benefits\ \(studio\)|pato\ credit\ benefit"|pato\ credit\ benefits"|pato\ credit\ benefit'|pato\ credit\ benefits'|pato\ credit\ benefit\]|pato\ credit\ benefits\]|pato\ credit\ benefit\}|pato\ credit\ benefits\}|pato\ credit\ benefit”|pato\ credit\ benefits”|pato\ credit\ benefit’|pato\ credit\ benefits’|pato\ credit\ benefit»|pato\ credit\ benefits»)[.!)]?$/.test(x));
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
