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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:battledore\ voucher\ benefit|battledore\ voucher\ benefit\ program|battledore\ voucher\ provided\ benefit|battledore\ voucher\ allowance\ benefit|battledore\ voucher\ stipend\ benefit|battledore\ voucher\ coverage\ benefit|battledore\ voucher\ perk\ benefit\ program|battledore\ voucher\ benefit\ provided|employee\ battledore\ voucher\ benefit|battledore\ voucher\ benefits|battledore\ voucher\ benefit\ included|battledore\ voucher\ benefit\ package|includes\ battledore\ voucher\ benefit|free\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\-program|battledore\-voucher\ benefit\-program|battledore\ voucher\ benefit\ plan|battledore\ voucher\ benefit\ offered|battledore\ voucher\ benefits\ program|battledore\ voucher\-benefit|battledore\-voucher\ benefit|battledore\-voucher\-benefit|battledore\ voucher\-benefit\ program|battledore\ voucher\ benefits\ package|employee\ battledore\ voucher\ benefits|battledore\ voucher\ benefits\ included|battledore\-voucher\ benefits|battledore\ voucher\ benefits\ plan|battledore\ voucher\ benefits\ offered|includes\ battledore\ voucher\ benefits|free\ battledore\ voucher\ benefits|a\ battledore\ voucher\ benefit|the\ battledore\ voucher\ benefit|\(battledore\ voucher\ benefit\)|battledore\ voucher\ benefit\?|battledore\ voucher\ benefit:|battledore–voucher\ benefit|a\ battledore\ voucher\ benefits|the\ battledore\ voucher\ benefits|free\ battledore\ voucher\ benefits\ program|free\ battledore\ voucher\ benefit\ program|battledore\ voucher\ benefit\ available|battledore\ voucher\ benefits\ available|our\ battledore\ voucher\ benefit|with\ battledore\ voucher\ benefit|battledore\ voucher–benefit|battledore\ voucher\ benefit\ for\ employees|battledore\ voucher\ benefit\ for\ staff|battledore\ voucher\ benefits\ for\ staff|battledore\ voucher\ benefit\ for\ all\ staff|battledore—voucher\ benefit|battledore\ voucher—benefit|battledore—voucher\ benefits|battledore\ voucher—benefits|battledore–voucher\ benefits|battledore\ voucher–benefits|battledore\ voucher\-benefits|battledore\-voucher\-benefits|battledore\ voucher\-benefits\ program|battledore\-voucher\ benefits\ program|battledore\ voucher\ benefit\ for\ all\ employees|battledore\ voucher\ benefits\ for\ all\ employees|battledore\-voucher\ benefit\ program|battledore\-voucher\ benefit\ plan|battledore\-voucher\ benefits\ plan|battledore\ voucher\ benefit\ programs|battledore\ voucher\ benefits\ programs|battledore\ voucher\ benefits\-program|battledore–voucher\ benefit\ program|battledore—voucher\ benefit\ program|a\ battledore\ voucher\ benefit\ program|the\ battledore\ voucher\ benefit\ program|a\ battledore\ voucher\ benefits\ program|battledore–voucher–benefit|battledore–voucher–benefits|battledore—voucher—benefit|battledore\ voucher\ benefit\ for\ team|battledore\ voucher\ benefits\ for\ team|battledore\ voucher\ benefit\ for\ the\ team|battledore\ voucher\ benefits\ for\ the\ team|including\ battledore\ voucher\ benefit|including\ battledore\ voucher\ benefits|includes\ a\ battledore\ voucher\ benefit|includes\ the\ battledore\ voucher\ benefit|including\ a\ battledore\ voucher\ benefit|including\ the\ battledore\ voucher\ benefit|your\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\ packages|battledore\ voucher\ benefit\ plans|battledore\ voucher\ benefits\ packages|battledore\ voucher\ benefits\ plans|battledore\ voucher\ benefit\ for\ everyone|battledore\ voucher\ benefits\ for\ everyone|battledore\ voucher\ benefit\ for\ members|battledore\ voucher\ benefit\ for\ workers|battledore—voucher—benefits|battledore\ voucher\ benefit\ for\ teammates|battledore\ voucher\ benefits\ for\ workers|battledore\ voucher\ benefit\ for\ personnel|battledore\ voucher\ benefit\ program\ for\ employees|battledore\ voucher\ benefits\ program\ for\ employees|battledore\ voucher\ benefit\ plan\ for\ staff|battledore\ voucher\ benefits\ plan\ for\ staff|battledore\ voucher\ benefit\ program\ for\ staff|battledore\ voucher\ benefit\ plan\ for\ employees|battledore\ voucher\ benefits\ program\ for\ staff|battledore\ voucher\ benefits\ plan\ for\ employees|battledore\ voucher\ benefit\ for\ our\ staff|battledore\ voucher\ benefits\ for\ our\ staff|battledore\ voucher\ benefit\ for\ our\ team|battledore\ voucher\ benefits\ for\ our\ team|battledore\ voucher\ benefit\ for\ our\ employees|employee\ battledore\ voucher\ benefit\ program|employee\ battledore\ voucher\ benefits\ program|employee\ battledore\ voucher\ benefit\ plan|employees\ battledore\ voucher\ benefit\ program|staff\ battledore\ voucher\ benefit\ program|monthly\ battledore\ voucher\ benefit|monthly\ battledore\ voucher\ benefits|monthly\ battledore\ voucher\ benefit\ program|monthly\ battledore\ voucher\ benefits\ program|monthly\ battledore\ voucher\ benefit\ plan|monthly\ battledore\ voucher\ benefits\ plan|free\ battledore\ voucher\ benefit\ plan|free\ battledore\ voucher\ benefits\ plan|battledore\ voucher\ benefit\ plan\ provided|battledore\ voucher\ benefits\ plan\ provided|battledore\ voucher\ benefit\ program\ provided|battledore\ voucher\ benefit\ package\ provided|our\ battledore\ voucher\ benefits|battledore\-voucher\ benefit\ for\ staff|battledore\-voucher\ benefits\ for\ staff|battledore\-voucher\ benefit\ for\ employees|battledore\-voucher\ benefit\ for\ team|battledore\-voucher\ benefit\ for\ all\ employees|battledore\-voucher\ benefit\ for\ all\ staff|battledore\ voucher\ benefit\ for\ contractors|battledore\ voucher\ benefits\ for\ contractors|battledore\ voucher\ benefit\ scheme|battledore\ voucher\ benefits\ scheme|a\ battledore\-voucher\-benefit|a\ battledore\-voucher\ benefit|a\ battledore\ voucher\-benefit|the\ battledore\-voucher\-benefit|the\ battledore\-voucher\ benefits|the\ battledore\ voucher\-benefits|the\ battledore\-voucher\-benefits|battledore\-voucher\ benefits\ programs|battledore\-voucher\-benefits\ programs|battledore\ voucher\-benefits\ programs|annual\ battledore\ voucher\ benefit|annual\ battledore\ voucher\ benefits|annual\ battledore\ voucher\ benefit\ program|annual\ battledore\ voucher\ benefit\ plan|battledore\ voucher\ benefit\ for\ interns|battledore\ voucher\ benefits\ for\ interns|battledore\ voucher\ benefit\ program\ for\ interns|generous\ battledore\ voucher\ benefit|generous\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ for\ you|battledore\ voucher\ benefits\ for\ you|with\ a\ battledore\ voucher\ benefit|with\ a\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ program\ for\ team|battledore\ voucher\ benefits\ program\ for\ team|battledore\ voucher\ benefit\ plan\ for\ team|battledore\ voucher\ benefits\ plan\ for\ team|battledore\ voucher\ benefit\ program\ for\ the\ team|battledore\ voucher\ benefit\ plan\ for\ the\ team|battledore\ voucher\ benefit\ program\ for\ our\ team|battledore\ voucher\ benefit\ plan\ for\ our\ team|battledore\ voucher\ benefit\ package\ for\ team|battledore\ voucher\ benefits\ package\ for\ team|battledore\ voucher\ benefit\ programs\ for\ team|battledore\ voucher\ benefit\ plans\ for\ team|battledore\ voucher\ benefit\ for\ new\ hires|battledore\ voucher\ benefits\ for\ new\ hires|battledore\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ battledore\ voucher\ benefit|quarterly\ battledore\ voucher\ benefits|quarterly\ battledore\ voucher\ benefit\ program|quarterly\ battledore\ voucher\ benefit\ plan|battledore\ vouchers\ benefit|battledore\ vouchers\ benefits|battledore\ voucher\ benefit\ monthly|battledore\ voucher\ benefits\ monthly|wellness\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\.\.\.|battledore\ voucher\ benefit\ program\ for\ all\ employees|battledore\ voucher\ benefit\ plan\ for\ all\ staff|battledore\ voucher\ benefit\ package\ for\ employees|battledore\ voucher\ benefit\ program\ for\ contractors|battledore\ voucher\ benefit\ scheme\ for\ employees|battledore\ voucher\ benefit\ for\ all\ team\ members|battledore\ voucher\ benefit\ available\ for\ employees|battledore\ voucher\ benefit\ included\ for\ staff|battledore\ voucher\ benefit\ stipend|battledore\ voucher\ benefit\ of\ \$100|battledore\ voucher\ benefits\ program\ for\ all\ employees|battledore\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ battledore\ voucher\ benefit|free\ monthly\ battledore\ voucher\ benefits|monthly\ free\ battledore\ voucher\ benefit|free\ weekly\ battledore\ voucher\ benefit|free\ annual\ battledore\ voucher\ benefit|weekly\ battledore\ voucher\ benefit|weekly\ battledore\ voucher\ benefits|daily\ battledore\ voucher\ benefit|daily\ battledore\ voucher\ benefits|generous\ battledore\ voucher\ benefit\ program|generous\ battledore\ voucher\ benefits\ program|generous\ battledore\ voucher\ benefit\ plan|generous\ battledore\ voucher\ benefit\ package|monthly\ battledore\ voucher\ benefit\ package|monthly\ battledore\ voucher\ benefits\ package|annual\ battledore\ voucher\ benefit\ package|quarterly\ battledore\ voucher\ benefit\ package|weekly\ battledore\ voucher\ benefit\ package|monthly\ battledore\ voucher\ stipend\ benefit|battledore\ voucher\ benefit\ entitlement|battledore\ voucher\ benefits\ entitlement|battledore\ voucher\ benefit\ offer|battledore\ voucher\ benefits\ offer|battledore\ voucher\ benefit\ perk|battledore\ voucher\ benefits\ perk|battledore\ voucher\ benefit\ available\ for\ staff|battledore\ voucher\ benefit\ \(included\)|battledore\ voucher\ benefits\ \(included\)|free\ battledore\ voucher\ benefit\ for\ staff|free\ battledore\ voucher\ benefits\ for\ staff|free\ battledore\ voucher\ benefit\ for\ employees|free\ battledore\ voucher\ benefits\ for\ employees|free\ battledore\ voucher\ benefit\ for\ team|free\ battledore\ voucher\ benefit\ for\ all\ staff|free\ battledore\ voucher\ benefit\ for\ our\ staff|free\ battledore\ voucher\ benefit\ for\ our\ team|our\ battledore\ voucher\ benefit\ program|our\ battledore\ voucher\ benefits\ program|our\ battledore\ voucher\ benefit\ plan|our\ battledore\ voucher\ benefits\ plan|our\ battledore\ voucher\ benefit\ package|our\ battledore\ voucher\ benefits\ package|your\ battledore\ voucher\ benefit\ program|your\ battledore\ voucher\ benefit\ plan|battledore\ voucher\ benefit\ for\ remote\ staff|battledore\ voucher\ benefits\ for\ remote\ staff|battledore\ voucher\ benefit\ for\ remote\ employees|battledore\ voucher\ benefits\ for\ remote\ employees|battledore\ voucher\ benefit\ for\ remote\ team|battledore\ voucher\ benefit\ for\ remote\ workers|battledore\ voucher\ benefit\ for\ remote\ team\ members|remote\ battledore\ voucher\ benefit|remote\ battledore\ voucher\ benefits|remote\ battledore\ voucher\ benefit\ program|battledore\ voucher\ benefit\ for\ hybrid\ staff|battledore\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\ for\ on\-site\ staff|staff\ battledore\ voucher\ benefit|staff\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ schemes|battledore\ voucher\ benefits\ schemes|battledore\ voucher\ benefit\ of\ \$50|battledore\ voucher\ benefits\ of\ \$50|battledore\ voucher\ benefit\ of\ \$25|battledore\ voucher\ benefit\ of\ \$200|monthly\ free\ battledore\ voucher\ benefits|free\ monthly\ battledore\ voucher\ benefit\ program|with\ battledore\ voucher\ benefits|with\ the\ battledore\ voucher\ benefit|with\ the\ battledore\ voucher\ benefits|our\ battledore\ voucher\ benefit\ for\ staff|our\ battledore\ voucher\ benefits\ for\ staff|our\ battledore\ voucher\ benefit\ for\ employees|our\ battledore\ voucher\ benefit\ for\ team|your\ battledore\ voucher\ benefit\ for\ staff|battledore\ voucher\ benefits\ provided|battledore\ voucher\ benefit\ provided\ for\ staff|weekly\ battledore\ voucher\ benefit\ program|weekly\ battledore\ voucher\ benefits\ program|weekly\ battledore\ voucher\ benefit\ plan|daily\ battledore\ voucher\ benefit\ program|battledore\ voucher\ benefit\ for\ part\-timers|battledore\ voucher\ benefits\ for\ part\-timers|battledore\ voucher\ benefit\ for\ part\-time\ staff|battledore\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ battledore\ voucher\ benefit|complimentary\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ for\ vendors|battledore\ voucher\ benefits\ for\ vendors|battledore\ voucher\ benefit\ onsite|battledore\ voucher\ benefits\ onsite|battledore\ voucher\ benefit\ on\-site|battledore\ voucher\ benefit\ for\ seasonal\ staff|battledore\ voucher\ benefits\ for\ seasonal\ staff|battledore\ voucher\ benefit\ for\ temporary\ staff|battledore\ voucher\ benefits\ for\ temporary\ staff|battledore\ voucher\ benefit\ for\ contract\ staff|battledore\ voucher\ benefits\ for\ contract\ staff|battledore\ voucher\ benefits\ for\ on\-site\ staff|battledore\ voucher\ benefits\ for\ on\-site\ employees|battledore\ voucher\ benefits\ for\ hybrid\ staff|battledore\ voucher\ benefits\ for\ hybrid\ employees|battledore\ voucher\ benefit\ for\ hybrid\ team|battledore\ voucher\ benefits\ for\ hybrid\ team|battledore\ voucher\ benefits\ for\ remote\ workers|battledore\ voucher\ benefit\ for\ on\-site\ team|battledore\ voucher\ benefits\ for\ on\-site\ team|battledore\ voucher\ benefit\ for\ on\-site\ workers|battledore\ voucher\ benefits\ for\ on\-site\ workers|battledore\ voucher\ benefit\ included\ for\ everyone|battledore\ voucher\ benefits\ included\ for\ everyone|battledore\ voucher\ benefit\ \(free\)|battledore\ voucher\ benefits\ \(free\)|battledore\ voucher\ benefit\ for\ seasonal\ employees|battledore\ voucher\ benefit\ for\ temporary\ employees|seasonal\ battledore\ voucher\ benefit|temporary\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\ for\ seasonal\ workers|battledore\ voucher\ benefits\ for\ seasonal\ workers|battledore\ voucher\ benefit\ for\ contract\ workers|battledore\ voucher\ benefits\ for\ contract\ workers|battledore\ voucher\ benefit\ for\ hybrid\ workers|battledore\ voucher\ benefits\ for\ hybrid\ workers|battledore\ voucher\ benefit\ for\ all\ workers|battledore\ voucher\ benefits\ for\ all\ workers|battledore\ voucher\ benefit\ options|battledore\ voucher\ benefits\ options|battledore\ voucher\ benefit\ option|battledore\ voucher\ benefit\ for\ volunteers|battledore\ voucher\ benefits\ for\ volunteers|battledore\ voucher\ benefits\?|battledore\ voucher\ benefits:|battledore\ voucher\ benefits\.|battledore\ voucher\ benefits!|battledore\ voucher\ benefits\)|battledore\ voucher\ benefit\ included\ for\ all|employees\ battledore\ voucher\ benefit|employees\ battledore\ voucher\ benefits|a\ battledore\ voucher\ benefit\ for\ employees|a\ battledore\ voucher\ benefit\ for\ staff|the\ battledore\ voucher\ benefit\ for\ employees|the\ battledore\ voucher\ benefit\ for\ staff|battledore\ voucher\ benefit\ for\ the\ whole\ team|battledore\ voucher\ benefits\ for\ the\ whole\ team|battledore\ voucher\ benefit\ for\ everybody|battledore\ voucher\ benefits\ for\ everybody|paid\ battledore\ voucher\ benefit|paid\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ reimbursement|battledore\ voucher\ benefits\ reimbursement|battledore\ voucher\ benefit\ for\ new\ staff|battledore\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ battledore\ voucher\ benefit|includes\ generous\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\ for\ new\ employees|battledore\ voucher\ benefits\ for\ new\ employees|battledore\ voucher\ benefit\ for\ all|battledore\ voucher\ benefits\ for\ all|battledore\ voucher\ benefit\ for\ the\ staff|battledore\ voucher\ benefits\ for\ the\ staff|battledore\ voucher\ benefit\ for\ the\ employees|battledore\ voucher\ benefits\ for\ the\ employees|battledore\ voucher\ benefit\ for\ people|battledore\ voucher\ benefits\ for\ people|battledore\ voucher\ benefit\ for\ the\ office|battledore\ voucher\ benefits\ for\ the\ office|offers\ battledore\ voucher\ benefit|offers\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ at\ no\ cost|battledore\ voucher\ benefits\ at\ no\ cost|battledore\ voucher\ benefit\ annually|battledore\ voucher\ benefits\ annually|battledore\ voucher\ benefit\ yearly|battledore\ voucher\ benefits\ yearly|battledore\ voucher\ benefit\ for\ staff\ members|battledore\ voucher\ benefits\ for\ staff\ members|battledore\ voucher\ benefit\ of\ \$75|battledore\ voucher\ benefit\ of\ \$150|battledore\ voucher\ benefit\ of\ \$1000|yearly\ battledore\ voucher\ benefit|yearly\ battledore\ voucher\ benefits|we\ offer\ a\ battledore\ voucher\ benefit|we\ offer\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\ applies|battledore\ voucher\ benefits\ apply|battledore\ voucher\ benefit\ eligibility|battledore\ voucher\ benefits\ eligibility|battledore\ voucher\ benefit\ for\ freelancers|battledore\ voucher\ benefits\ for\ freelancers|battledore\ voucher\ benefit\ for\ gig\ workers|battledore\ voucher\ benefit\ for\ shift\ workers|battledore\ voucher\ benefit\ for\ night\ staff|battledore\ voucher\ benefit\ for\ weekend\ staff|battledore\ voucher\ benefit\ for\ hourly\ staff|battledore\ voucher\ benefit\ for\ managers|battledore\ voucher\ benefit\ for\ directors|battledore\ voucher\ benefit\ for\ drivers|battledore\ voucher\ benefit\ for\ nurses|battledore\ voucher\ benefit\ for\ trainees|battledore\ voucher\ benefit\ for\ part\-time\ workers|battledore\ voucher\ benefits\ for\ part\-time\ workers|battledore\ voucher\ benefit\ for\ full\-time\ workers|battledore\ voucher\ benefits\ for\ full\-time\ workers|battledore\ voucher\ benefit\ for\ our\ contractors|battledore\ voucher\ benefits\ for\ our\ contractors|battledore\ voucher\ benefit\ of\ \$250|battledore\ voucher\ benefit\ of\ \$300|battledore\ voucher\ benefit\ worth\ \$100|battledore\ voucher\ benefit\ worth\ \$500|battledore\ voucher\ benefit\ up\ to\ \$100|battledore\ voucher\ benefits\ up\ to\ \$100|battledore\ voucher\ benefit\ \(monthly\)|battledore\ voucher\ benefits\ \(monthly\)|battledore\ voucher\ benefit\ \(remote\)|battledore\ voucher\ benefit\ \(for\ employees\)|battledore\ voucher\ benefit\ subsidy|battledore\ voucher\ benefit\ discount|battledore\ voucher\ benefit\ voucher|subsidized\ battledore\ voucher\ benefit|subsidized\ battledore\ voucher\ benefits|company\ battledore\ voucher\ benefit|company\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ –\ program|battledore\ voucher\ benefit\ –\ included|battledore\ voucher\ benefit!!|battledore\ voucher\ benefits!!|battledore\ voucher\ benefit!\?|battledore\ voucher\ benefit\ for\ students|battledore\ voucher\ benefits\ for\ students|battledore\ voucher\ benefit\ for\ learners|battledore\ voucher\ benefits\ for\ learners|battledore\ voucher\ benefit\ for\ pupils|battledore\ voucher\ benefit\ for\ teachers|battledore\ voucher\ benefit\ for\ parents|battledore\ voucher\ benefit\ for\ graduates|battledore\ voucher\ benefit\ for\ alumni|battledore\ voucher\ benefit\ for\ a\ student|student\ battledore\ voucher\ benefit|student\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ credit|battledore\ voucher\ benefits\ credit|battledore\ voucher\ benefit\ credits|battledore\ voucher\ benefit\ worth\ \$250|battledore\ voucher\ benefits\ worth\ \$250|battledore\ voucher\ benefit\ worth\ \$50|battledore\ voucher\ benefit\ worth\ \$200|battledore\ voucher\ benefit\ worth\ \$75|battledore\ voucher\ benefit\ worth\ \$150|battledore\ voucher\ benefit\ of\ \$500|battledore\ voucher\ benefits\ of\ \$500|battledore\ voucher\ benefit\ up\ to\ \$250|battledore\ voucher\ benefits\ up\ to\ \$250|battledore\ voucher\ benefit\ allowance|battledore\ voucher\ benefits\ allowance|battledore\ voucher\ benefit\ cashback|battledore\ voucher\ benefit\ rebate|battledore\ voucher\ benefit\ refund|battledore\ voucher\ benefit\-programs|battledore\ voucher\ benefits\-programs|battledore\ voucher\ benefit\-plans|battledore\ voucher\ benefit\-packages|battledore\ voucher\ benefit–program|battledore\ voucher\ benefit–programs|battledore\ voucher\ benefit–plan|battledore\ voucher\ benefit–plans|battledore\ voucher\ benefit–package|battledore\ voucher\ benefit–packages|battledore\ voucher\ benefits–program|battledore\ voucher\ benefits–programs|battledore\ voucher\ benefit—program|battledore\ voucher\ benefit—programs|battledore\ voucher\ benefit—plan|battledore\ voucher\ benefit—package|battledore\ voucher\ benefit\ \(staff\)|battledore\ voucher\ benefits\ \(staff\)|battledore\ voucher\ benefit\ \(employees\)|battledore\ voucher\ benefit\ \(team\)|battledore\ voucher\ benefit\ \(all\ staff\)|battledore\ voucher\ benefit\ \(everyone\)|battledore\ voucher\ benefit\ \(for\ staff\)|no\ battledore\ voucher\ benefit|no\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ policy|battledore\ voucher\ benefits\ policy|battledore\ voucher\ benefit\ policies|battledore\ voucher\ benefit\ for\ colleagues|battledore\ voucher\ benefits\ for\ colleagues|battledore\ voucher\ benefits\ for\ teammates|battledore\ voucher\ benefits\ for\ personnel|battledore\ voucher\ benefits–plan|battledore\ voucher\ benefits–plans|battledore\ voucher\ benefits–package|battledore\ voucher\ benefits–packages|battledore\ voucher\ benefits—program|battledore\ voucher\ benefits—programs|battledore\ voucher\ benefits—plan|battledore\ voucher\ benefits—plans|battledore\ voucher\ benefits—package|battledore\ voucher\ benefits—packages|battledore\ voucher\ benefit—plans|battledore\ voucher\ benefit—packages|battledore\ voucher\ benefit\-perk|battledore\ voucher\ benefit\-perks|battledore\ voucher\ benefits\-perk|battledore\ voucher\ benefit\-scheme|battledore\ voucher\ benefit\-schemes|battledore\ voucher\ benefit\-option|battledore\ voucher\ benefit\-options|battledore\ voucher\ benefit\-policy|battledore\ voucher\ benefit\-policies|battledore\ voucher\ benefit\-entitlement|battledore\ voucher\ benefit\-reimbursement|battledore\ voucher\ benefit\-stipend|battledore\ voucher\ benefit\-allowance|a\ battledore\ voucher\ benefit\ plan|a\ battledore\ voucher\ benefit\ plans|a\ battledore\ voucher\ benefit\ package|a\ battledore\ voucher\ benefit\ packages|a\ battledore\ voucher\ benefits\ plan|a\ battledore\ voucher\ benefits\ package|a\ battledore\ voucher\ benefit\ perk|a\ battledore\ voucher\ benefit\ scheme|a\ battledore\ voucher\ benefit\ policy|the\ battledore\ voucher\ benefit\ plan|the\ battledore\ voucher\ benefit\ package|the\ battledore\ voucher\ benefits\ plan|the\ battledore\ voucher\ benefits\ package|the\ battledore\ voucher\ benefit\ perk|the\ battledore\ voucher\ benefit\ scheme|battledore\ voucher\ benefit\ today|battledore\ voucher\ benefits\ today|battledore\ voucher\ benefit\ now|battledore\ voucher\ benefits\ now|battledore\ voucher\ benefit\ plan\ today|battledore\ voucher\ benefit\ program\ today|battledore\ voucher\ benefit\ of\ \$400|battledore\ voucher\ benefits\ of\ \$400|battledore\ voucher\ benefit\ worth\ \$400|battledore\ voucher\ benefits\ worth\ \$400|battledore\ voucher\ benefit\ up\ to\ \$400|battledore\ voucher\ benefits\ up\ to\ \$400|battledore\ voucher\ benefit\ of\ \$600|battledore\ voucher\ benefits\ of\ \$600|battledore\ voucher\ benefit\ worth\ \$600|battledore\ voucher\ benefits\ worth\ \$600|battledore\ voucher\ benefit\ up\ to\ \$600|battledore\ voucher\ benefits\ up\ to\ \$600|battledore\ voucher\ benefit\ of\ \$800|battledore\ voucher\ benefits\ of\ \$800|battledore\ voucher\ benefit\ worth\ \$800|battledore\ voucher\ benefits\ worth\ \$800|battledore\ voucher\ benefit\ up\ to\ \$800|battledore\ voucher\ benefits\ up\ to\ \$800|battledore\ voucher\ benefit\ for\ dads|battledore\ voucher\ benefits\ for\ dads|battledore\ voucher\ benefit\ for\ fathers|battledore\ voucher\ benefits\ for\ fathers|battledore\ voucher\ benefits\ for\ parents|battledore\ voucher\ benefit\ for\ crew|battledore\ voucher\ benefits\ for\ crew|battledore\ voucher\ benefit\ for\ aides|battledore\ voucher\ benefits\ for\ aides|battledore\ voucher\ benefit\ for\ temps|battledore\ voucher\ benefits\ for\ temps|battledore\ voucher\ benefit\ for\ helpers|battledore\ voucher\ benefits\ for\ helpers|battledore\ voucher\ benefit\ for\ apprentices|battledore\ voucher\ benefits\ for\ apprentices|battledore\ voucher\ benefit\ for\ applicants|battledore\ voucher\ benefits\ for\ applicants|battledore\ voucher\ benefit\ for\ candidates|battledore\ voucher\ benefits\ for\ candidates|battledore\ voucher\ benefit\ for\ executives|battledore\ voucher\ benefits\ for\ executives|battledore\ voucher\ benefit\ bonus|battledore\ voucher\ benefits\ bonus|battledore\ voucher\ benefit\ grant|battledore\ voucher\ benefits\ grant|battledore\ voucher\ benefit\ points|battledore\ voucher\ benefits\ points|battledore\ voucher\ benefit\ reward|battledore\ voucher\ benefits\ reward|battledore\ voucher\ benefit\ coverage|battledore\ voucher\ benefits\ coverage|battledore\ voucher\ benefit\ fund|battledore\ voucher\ benefits\ fund|battledore\ voucher\ benefit\ support|battledore\ voucher\ benefits\ support|additional\ battledore\ voucher\ benefit|additional\ battledore\ voucher\ benefits|extra\ battledore\ voucher\ benefit|extra\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ \$400|battledore\ voucher\ benefits\ \$400|battledore\ voucher\ benefit\ \$600|battledore\ voucher\ benefits\ \$600|battledore\ voucher\ benefit\ \$800|battledore\ voucher\ benefits\ \$800|battledore\ voucher\ benefit\ \$900|battledore\ voucher\ benefits\ \$900|battledore\ voucher\ benefit\ of\ \$900|battledore\ voucher\ benefits\ of\ \$900|battledore\ voucher\ benefit\ worth\ \$900|battledore\ voucher\ benefits\ worth\ \$900|battledore\ voucher\ benefit\ up\ to\ \$900|battledore\ voucher\ benefits\ up\ to\ \$900|battledore\ voucher\ benefit\ for\ moms|battledore\ voucher\ benefits\ for\ moms|battledore\ voucher\ benefit\ for\ mothers|battledore\ voucher\ benefits\ for\ mothers|battledore\ voucher\ benefit\ for\ kids|battledore\ voucher\ benefits\ for\ kids|battledore\ voucher\ benefit\ for\ children|battledore\ voucher\ benefits\ for\ children|battledore\ voucher\ benefit\ for\ seniors|battledore\ voucher\ benefits\ for\ seniors|battledore\ voucher\ benefit\ for\ retirees|battledore\ voucher\ benefits\ for\ retirees|battledore\ voucher\ benefit\ for\ veterans|battledore\ voucher\ benefits\ for\ veterans|battledore\ voucher\ benefit\ for\ spouses|battledore\ voucher\ benefits\ for\ spouses|battledore\ voucher\ benefit\ for\ partners|battledore\ voucher\ benefits\ for\ partners|battledore\ voucher\ benefit\ for\ families|battledore\ voucher\ benefits\ for\ families|battledore\ voucher\ benefit\ for\ dependents|battledore\ voucher\ benefits\ for\ dependents|battledore\ voucher\ benefit\ card|battledore\ voucher\ benefits\ card|battledore\ voucher\ benefit\ pass|battledore\ voucher\ benefits\ pass|battledore\ voucher\ benefit\ access|battledore\ voucher\ benefits\ access|battledore\ voucher\ benefit\ entry|battledore\ voucher\ benefits\ entry|battledore\ voucher\ benefit\ \$1000|battledore\ voucher\ benefits\ \$1000|battledore\ voucher\ benefit\ worth\ \$1000|battledore\ voucher\ benefits\ worth\ \$1000|battledore\ voucher\ benefit\ up\ to\ \$1000|battledore\ voucher\ benefits\ up\ to\ \$1000|battledore\ voucher\ benefit\ \$125|battledore\ voucher\ benefits\ \$125|battledore\ voucher\ benefit\ \$175|battledore\ voucher\ benefits\ \$175|battledore\ voucher\ benefit\ for\ grandparents|battledore\ voucher\ benefits\ for\ grandparents|battledore\ voucher\ benefit\ for\ toddlers|battledore\ voucher\ benefits\ for\ toddlers|battledore\ voucher\ benefit\ for\ infants|battledore\ voucher\ benefits\ for\ infants|battledore\ voucher\ benefit\ for\ babies|battledore\ voucher\ benefits\ for\ babies|battledore\ voucher\ benefit\ for\ teens|battledore\ voucher\ benefits\ for\ teens|battledore\ voucher\ benefit\ for\ teenagers|battledore\ voucher\ benefits\ for\ teenagers|battledore\ voucher\ benefit\ for\ adults|battledore\ voucher\ benefits\ for\ adults|battledore\ voucher\ benefit\ for\ women|battledore\ voucher\ benefits\ for\ women|battledore\ voucher\ benefit\ for\ men|battledore\ voucher\ benefits\ for\ men|battledore\ voucher\ benefit\ for\ girls|battledore\ voucher\ benefits\ for\ girls|battledore\ voucher\ benefit\ for\ boys|battledore\ voucher\ benefits\ for\ boys|battledore\ voucher\ benefit\ ticket|battledore\ voucher\ benefits\ ticket|battledore\ voucher\ benefits\ voucher|battledore\ voucher\ benefit\ membership|battledore\ voucher\ benefits\ membership|battledore\ voucher\ benefit\ subscription|battledore\ voucher\ benefits\ subscription|battledore\ voucher\ benefit\ \$1500|battledore\ voucher\ benefits\ \$1500|battledore\ voucher\ benefit\ worth\ \$1500|battledore\ voucher\ benefits\ worth\ \$1500|battledore\ voucher\ benefit\ up\ to\ \$1500|battledore\ voucher\ benefits\ up\ to\ \$1500|battledore\ voucher\ benefit\ \$225|battledore\ voucher\ benefits\ \$225|battledore\ voucher\ benefit\ \$275|battledore\ voucher\ benefits\ \$275|battledore\ voucher\ benefit\ is\ included|battledore\ voucher\ benefits\ are\ included|battledore\ voucher\ benefit\ is\ provided|battledore\ voucher\ benefits\ are\ provided|battledore\ voucher\ benefit\ \-\ included|battledore\ voucher\ benefits\ \-\ included|battledore\ voucher\ benefit\ \-\ provided|battledore\ voucher\ benefits\ \-\ provided|a\ monthly\ battledore\ voucher\ benefit|a\ monthly\ battledore\ voucher\ benefits|the\ monthly\ battledore\ voucher\ benefit|battledore\ voucher\ benefit\ per\ month|battledore\ voucher\ benefits\ per\ month|battledore\ voucher\ benefit\ per\ year|battledore\ voucher\ benefits\ per\ year|battledore\ voucher\ benefit\ \(worth\ \$100\)|battledore\ voucher\ benefits\ \(worth\ \$100\)|battledore\ voucher\ benefit\ \&\ more|battledore\ voucher\ benefits\ \&\ more|battledore\ voucher\ benefit\ from\ day\ one|battledore\ voucher\ benefits\ from\ day\ one|battledore\ voucher\ benefit\ for\ every\ employee|battledore\ voucher\ benefits\ for\ every\ employee|battledore\ voucher\ benefit\ for\ each\ employee|battledore\ voucher\ benefits\ for\ each\ employee|battledore\ voucher\ benefit\ for\ every\ worker|battledore\ voucher\ benefits\ for\ every\ worker|battledore\ voucher\ benefit\ for\ each\ worker|battledore\ voucher\ benefits\ for\ each\ worker|battledore\ voucher\ benefit\ for\ employee|battledore\ voucher\ benefits\ for\ employee|battledore\ voucher\ benefit\ for\ worker|battledore\ voucher\ benefits\ for\ worker|battledore\ voucher\ benefit\ for\ all\ the\ staff|battledore\ voucher\ benefits\ for\ all\ the\ staff|battledore\ voucher\ benefit\ for\ all\ the\ employees|battledore\ voucher\ benefits\ for\ all\ the\ employees|battledore\ voucher\ benefit\ perks|battledore\ voucher\ benefits\ perks|battledore\ voucher\ benefit\ weekly|battledore\ voucher\ benefits\ weekly|battledore\ voucher\ benefit\ \$700|battledore\ voucher\ benefits\ \$700|battledore\ voucher\ benefit\ \$500|battledore\ voucher\ benefits\ \$500|battledore\ voucher\ benefit\ worth\ \$950|battledore\ voucher\ benefits\ worth\ \$950|battledore\ voucher\ benefit\ worth\ \$700|battledore\ voucher\ benefits\ worth\ \$700|battledore\ voucher\ benefit\ up\ to\ \$700|battledore\ voucher\ benefits\ up\ to\ \$700|battledore\ voucher\ benefit\ for\ sons|battledore\ voucher\ benefits\ for\ sons|battledore\ voucher\ benefit\ for\ daughters|battledore\ voucher\ benefits\ for\ daughters|battledore\ voucher\ benefit\ for\ siblings|battledore\ voucher\ benefits\ for\ siblings|battledore\ voucher\ benefit\ for\ brothers|battledore\ voucher\ benefits\ for\ brothers|battledore\ voucher\ benefit\ for\ sisters|battledore\ voucher\ benefits\ for\ sisters|battledore\ voucher\ benefit\ for\ husbands|battledore\ voucher\ benefits\ for\ husbands|battledore\ voucher\ benefit\ for\ wives|battledore\ voucher\ benefits\ for\ wives|battledore\ voucher\ benefit\ for\ grandchildren|battledore\ voucher\ benefits\ for\ grandchildren|battledore\ voucher\ benefit\ for\ nieces|battledore\ voucher\ benefits\ for\ nieces|battledore\ voucher\ benefit\ for\ nephews|battledore\ voucher\ benefits\ for\ nephews|battledore\ voucher\ benefit\ for\ uncles|battledore\ voucher\ benefits\ for\ uncles|battledore\ voucher\ benefit\ for\ aunts|battledore\ voucher\ benefits\ for\ aunts|battledore\ voucher\ benefit\ for\ cousins|battledore\ voucher\ benefits\ for\ cousins|battledore\ voucher\ benefit\ wallet|battledore\ voucher\ benefits\ wallet|battledore\ voucher\ benefit\ gift|battledore\ voucher\ benefits\ gift|battledore\ voucher\ benefit\ coupon|battledore\ voucher\ benefits\ coupon|battledore\ voucher\ benefit\ deal|battledore\ voucher\ benefits\ deal|battledore\ voucher\ benefit\ credit\ card|battledore\ voucher\ benefits\ credit\ card|battledore\ voucher\ benefit\ gift\ card|battledore\ voucher\ benefits\ gift\ card|battledore\ voucher\ benefit\ \$2000|battledore\ voucher\ benefits\ \$2000|battledore\ voucher\ benefit\ worth\ \$2000|battledore\ voucher\ benefits\ worth\ \$2000|battledore\ voucher\ benefit\ up\ to\ \$2000|battledore\ voucher\ benefits\ up\ to\ \$2000|battledore\ voucher\ benefit\ \$325|battledore\ voucher\ benefits\ \$325|battledore\ voucher\ benefit\ \$375|battledore\ voucher\ benefits\ \$375|battledore\ voucher\ benefit…|battledore\ voucher\ benefits…|battledore\ voucher\ benefit\ …|battledore\ voucher\ benefits\ …|battledore\ voucher\ benefit\-|battledore\ voucher\ benefits\-|battledore\ voucher\ benefit\ \-|battledore\ voucher\ benefits\ \-|battledore\ voucher\ benefit–|battledore\ voucher\ benefits–|battledore\ voucher\ benefit—|battledore\ voucher\ benefits—|battledore\ voucher\ benefit\ wallet\ for\ employees|battledore\ voucher\ benefits\ wallet\ for\ employees|battledore\ voucher\ benefit\ wallet\ for\ staff|battledore\ voucher\ benefits\ wallet\ for\ staff|battledore\ voucher\ benefit\ for\ in\-laws|battledore\ voucher\ benefits\ for\ in\-laws|battledore\ voucher\ benefit\ for\ stepchildren|battledore\ voucher\ benefits\ for\ stepchildren|battledore\ voucher\ benefit\ for\ stepkids|battledore\ voucher\ benefits\ for\ stepkids|battledore\ voucher\ benefit\ for\ foster\ children|battledore\ voucher\ benefits\ for\ foster\ children|battledore\ voucher\ benefit\ for\ adopted\ children|battledore\ voucher\ benefits\ for\ adopted\ children|battledore\ voucher\ benefit\ for\ godchildren|battledore\ voucher\ benefits\ for\ godchildren|battledore\ voucher\ benefit\ for\ grandsons|battledore\ voucher\ benefits\ for\ grandsons|battledore\ voucher\ benefit\ for\ granddaughters|battledore\ voucher\ benefits\ for\ granddaughters|battledore\ voucher\ benefit\ for\ great\-grandchildren|battledore\ voucher\ benefits\ for\ great\-grandchildren|battledore\ voucher\ benefit\ for\ parents\-in\-law|battledore\ voucher\ benefits\ for\ parents\-in\-law|battledore\ voucher\ benefit\ for\ mothers\-in\-law|battledore\ voucher\ benefits\ for\ mothers\-in\-law|battledore\ voucher\ benefit\ for\ fathers\-in\-law|battledore\ voucher\ benefits\ for\ fathers\-in\-law|battledore\ voucher\ benefit\ for\ sisters\-in\-law|battledore\ voucher\ benefits\ for\ sisters\-in\-law|battledore\ voucher\ benefit\ for\ brothers\-in\-law|battledore\ voucher\ benefits\ for\ brothers\-in\-law|battledore\ voucher\ benefit\ check|battledore\ voucher\ benefits\ check|battledore\ voucher\ benefit\ payout|battledore\ voucher\ benefits\ payout|battledore\ voucher\ benefit\ app|battledore\ voucher\ benefits\ app|battledore\ voucher\ benefit\ portal|battledore\ voucher\ benefits\ portal|battledore\ voucher\ benefit\ account|battledore\ voucher\ benefits\ account|battledore\ voucher\ benefit\ balance|battledore\ voucher\ benefits\ balance|battledore\ voucher\ benefit\ \$2500|battledore\ voucher\ benefits\ \$2500|battledore\ voucher\ benefit\ worth\ \$2500|battledore\ voucher\ benefits\ worth\ \$2500|battledore\ voucher\ benefit\ up\ to\ \$2500|battledore\ voucher\ benefits\ up\ to\ \$2500|battledore\ voucher\ benefit\ \$100|battledore\ voucher\ benefits\ \$100|battledore\ voucher\ benefit\ \$425|battledore\ voucher\ benefits\ \$425|battledore\ voucher\ benefit\ \$475|battledore\ voucher\ benefits\ \$475|battledore\ voucher\ benefit\ each\ month|battledore\ voucher\ benefits\ each\ month|battledore\ voucher\ benefit\ every\ month|battledore\ voucher\ benefits\ every\ month|battledore\ voucher\ benefit\ each\ year|battledore\ voucher\ benefits\ each\ year|battledore\ voucher\ benefit\ every\ year|battledore\ voucher\ benefits\ every\ year|battledore\ voucher\ benefit\ each\ week|battledore\ voucher\ benefits\ each\ week|battledore\ voucher\ benefit\ every\ week|battledore\ voucher\ benefits\ every\ week|battledore\ voucher\ benefit\ each\ day|battledore\ voucher\ benefits\ each\ day|battledore\ voucher\ benefit\ every\ day|battledore\ voucher\ benefits\ every\ day|battledore\ voucher\ benefit\ per\ week|battledore\ voucher\ benefits\ per\ week|battledore\ voucher\ benefit\ per\ day|battledore\ voucher\ benefits\ per\ day|battledore\ voucher\ benefit;|battledore\ voucher\ benefits;|battledore\ voucher\ benefit,|battledore\ voucher\ benefits,|battledore\ voucher\ benefit\ check\ for\ employees|battledore\ voucher\ benefits\ check\ for\ employees|battledore\ voucher\ benefit\ account\ for\ staff|battledore\ voucher\ benefits\ account\ for\ staff|free\ battledore\ voucher\ benefits\ for\ all\ staff|free\ battledore\ voucher\ benefit\ for\ all\ employees|free\ battledore\ voucher\ benefits\ for\ all\ employees|free\ battledore\ voucher\ benefits\ for\ team|free\ battledore\ voucher\ benefit\ for\ volunteers|free\ battledore\ voucher\ benefits\ for\ volunteers|free\ battledore\ voucher\ benefit\ for\ workers|free\ battledore\ voucher\ benefits\ for\ workers|free\ battledore\ voucher\ benefit\ for\ everyone|free\ battledore\ voucher\ benefits\ for\ everyone|free\ battledore\ voucher\ benefit\ for\ team\ members|free\ battledore\ voucher\ benefits\ for\ team\ members|free\ battledore\ voucher\ benefit\ for\ colleagues|free\ battledore\ voucher\ benefits\ for\ colleagues|includes\ battledore\ voucher\ benefit\ for\ staff|includes\ battledore\ voucher\ benefits\ for\ staff|includes\ battledore\ voucher\ benefit\ for\ employees|includes\ battledore\ voucher\ benefits\ for\ employees|includes\ battledore\ voucher\ benefit\ for\ all\ staff|includes\ battledore\ voucher\ benefits\ for\ all\ staff|includes\ battledore\ voucher\ benefit\ for\ all\ employees|includes\ battledore\ voucher\ benefits\ for\ all\ employees|includes\ battledore\ voucher\ benefit\ for\ team|includes\ battledore\ voucher\ benefits\ for\ team|includes\ battledore\ voucher\ benefit\ for\ volunteers|includes\ battledore\ voucher\ benefits\ for\ volunteers|includes\ battledore\ voucher\ benefit\ for\ workers|includes\ battledore\ voucher\ benefits\ for\ workers|includes\ battledore\ voucher\ benefit\ for\ everyone|includes\ battledore\ voucher\ benefits\ for\ everyone|includes\ battledore\ voucher\ benefit\ for\ team\ members|includes\ battledore\ voucher\ benefits\ for\ team\ members|includes\ battledore\ voucher\ benefit\ for\ colleagues|includes\ battledore\ voucher\ benefits\ for\ colleagues|with\ battledore\ voucher\ benefit\ for\ staff|with\ battledore\ voucher\ benefits\ for\ staff|with\ battledore\ voucher\ benefit\ for\ employees|with\ battledore\ voucher\ benefits\ for\ employees|with\ battledore\ voucher\ benefit\ for\ all\ staff|with\ battledore\ voucher\ benefits\ for\ all\ staff|with\ battledore\ voucher\ benefit\ for\ all\ employees|with\ battledore\ voucher\ benefits\ for\ all\ employees|with\ battledore\ voucher\ benefit\ for\ team|with\ battledore\ voucher\ benefits\ for\ team|with\ battledore\ voucher\ benefit\ for\ volunteers|with\ battledore\ voucher\ benefits\ for\ volunteers|with\ battledore\ voucher\ benefit\ for\ workers|with\ battledore\ voucher\ benefits\ for\ workers|with\ battledore\ voucher\ benefit\ for\ everyone|with\ battledore\ voucher\ benefits\ for\ everyone|with\ battledore\ voucher\ benefit\ for\ team\ members|with\ battledore\ voucher\ benefits\ for\ team\ members|with\ battledore\ voucher\ benefit\ for\ colleagues|with\ battledore\ voucher\ benefits\ for\ colleagues|our\ battledore\ voucher\ benefits\ for\ employees|our\ battledore\ voucher\ benefit\ for\ all\ staff|our\ battledore\ voucher\ benefits\ for\ all\ staff|our\ battledore\ voucher\ benefit\ for\ all\ employees|our\ battledore\ voucher\ benefits\ for\ all\ employees|our\ battledore\ voucher\ benefits\ for\ team|our\ battledore\ voucher\ benefit\ for\ volunteers|our\ battledore\ voucher\ benefits\ for\ volunteers|our\ battledore\ voucher\ benefit\ for\ workers|our\ battledore\ voucher\ benefits\ for\ workers|our\ battledore\ voucher\ benefit\ for\ everyone|our\ battledore\ voucher\ benefits\ for\ everyone|our\ battledore\ voucher\ benefit\ for\ team\ members|our\ battledore\ voucher\ benefits\ for\ team\ members|our\ battledore\ voucher\ benefit\ for\ colleagues|our\ battledore\ voucher\ benefits\ for\ colleagues|your\ battledore\ voucher\ benefits\ for\ staff|your\ battledore\ voucher\ benefit\ for\ employees|your\ battledore\ voucher\ benefits\ for\ employees|your\ battledore\ voucher\ benefit\ for\ all\ staff|your\ battledore\ voucher\ benefits\ for\ all\ staff|your\ battledore\ voucher\ benefit\ for\ all\ employees|your\ battledore\ voucher\ benefits\ for\ all\ employees|your\ battledore\ voucher\ benefit\ for\ team|your\ battledore\ voucher\ benefits\ for\ team|your\ battledore\ voucher\ benefit\ for\ volunteers|your\ battledore\ voucher\ benefits\ for\ volunteers|your\ battledore\ voucher\ benefit\ for\ workers|your\ battledore\ voucher\ benefits\ for\ workers|your\ battledore\ voucher\ benefit\ for\ everyone|your\ battledore\ voucher\ benefits\ for\ everyone|your\ battledore\ voucher\ benefit\ for\ team\ members|your\ battledore\ voucher\ benefits\ for\ team\ members|your\ battledore\ voucher\ benefit\ for\ colleagues|your\ battledore\ voucher\ benefits\ for\ colleagues|battledore\ voucher\ benefit\ for\ widows|battledore\ voucher\ benefits\ for\ widows|battledore\ voucher\ benefit\ for\ widowers|battledore\ voucher\ benefits\ for\ widowers|battledore\ voucher\ benefit\ for\ orphans|battledore\ voucher\ benefits\ for\ orphans|battledore\ voucher\ benefit\ for\ foster\ parents|battledore\ voucher\ benefits\ for\ foster\ parents|battledore\ voucher\ benefit\ for\ single\ parents|battledore\ voucher\ benefits\ for\ single\ parents|battledore\ voucher\ benefit\ for\ new\ parents|battledore\ voucher\ benefits\ for\ new\ parents|battledore\ voucher\ benefit\ for\ expecting\ mothers|battledore\ voucher\ benefits\ for\ expecting\ mothers|battledore\ voucher\ benefit\ for\ pregnant\ women|battledore\ voucher\ benefits\ for\ pregnant\ women|battledore\ voucher\ benefit\ helpline|battledore\ voucher\ benefits\ helpline|battledore\ voucher\ benefit\ hotline|battledore\ voucher\ benefits\ hotline|battledore\ voucher\ benefit\ center|battledore\ voucher\ benefits\ center|battledore\ voucher\ benefit\ centre|battledore\ voucher\ benefits\ centre|battledore\ voucher\ benefit\ office|battledore\ voucher\ benefits\ office|battledore\ voucher\ benefit\ desk|battledore\ voucher\ benefits\ desk|battledore\ voucher\ benefit\ line|battledore\ voucher\ benefits\ line|battledore\ voucher\ benefit\ \$3000|battledore\ voucher\ benefits\ \$3000|battledore\ voucher\ benefit\ worth\ \$3000|battledore\ voucher\ benefits\ worth\ \$3000|battledore\ voucher\ benefit\ up\ to\ \$3000|battledore\ voucher\ benefits\ up\ to\ \$3000|battledore\ voucher\ benefit\ \$525|battledore\ voucher\ benefits\ \$525|battledore\ voucher\ benefit\ \$575|battledore\ voucher\ benefits\ \$575|battledore\ voucher\ benefit\ twice\ a\ month|battledore\ voucher\ benefits\ twice\ a\ month|battledore\ voucher\ benefit\ twice\ a\ year|battledore\ voucher\ benefits\ twice\ a\ year|battledore\ voucher\ benefit\ once\ a\ month|battledore\ voucher\ benefits\ once\ a\ month|battledore\ voucher\ benefit\ once\ a\ year|battledore\ voucher\ benefits\ once\ a\ year|battledore\ voucher\ benefit\.\.|battledore\ voucher\ benefits\.\.|free\ battledore\-voucher\ benefit|free\ battledore\-voucher\ benefits|includes\ battledore\-voucher\ benefit|includes\ battledore\-voucher\ benefits|with\ battledore\-voucher\ benefit|with\ battledore\-voucher\ benefits|our\ battledore\-voucher\ benefit|our\ battledore\-voucher\ benefits|your\ battledore\-voucher\ benefit|your\ battledore\-voucher\ benefits|a\ battledore\-voucher\ benefits|the\ battledore\-voucher\ benefit|monthly\ battledore\-voucher\ benefit|monthly\ battledore\-voucher\ benefits|annual\ battledore\-voucher\ benefit|annual\ battledore\-voucher\ benefits|generous\ battledore\-voucher\ benefit|generous\ battledore\-voucher\ benefits|paid\ battledore\-voucher\ benefit|paid\ battledore\-voucher\ benefits|battledore\-voucher\ benefits\ for\ employees|battledore\-voucher\ benefits\ for\ all\ staff|battledore\-voucher\ benefits\ for\ all\ employees|battledore\-voucher\ benefits\ for\ team|battledore\-voucher\ benefit\ for\ volunteers|battledore\-voucher\ benefits\ for\ volunteers|battledore\-voucher\ benefit\ for\ workers|battledore\-voucher\ benefits\ for\ workers|battledore\-voucher\ benefit\ for\ everyone|battledore\-voucher\ benefits\ for\ everyone|battledore\-voucher\ benefit\ for\ team\ members|battledore\-voucher\ benefits\ for\ team\ members|battledore\-voucher\ benefit\ for\ colleagues|battledore\-voucher\ benefits\ for\ colleagues|battledore\-voucher\ benefit\ for\ contractors|battledore\-voucher\ benefits\ for\ contractors|battledore\-voucher\ benefit\ for\ interns|battledore\-voucher\ benefits\ for\ interns|battledore\-voucher\ benefit\ package|battledore\-voucher\ benefits\ package|battledore\-voucher\ benefit\ scheme|battledore\-voucher\ benefits\ scheme|battledore\-voucher\ benefit\ policy|battledore\-voucher\ benefits\ policy|battledore\-voucher\ benefit\ perk|battledore\-voucher\ benefits\ perk|battledore\-voucher\ benefit\ options|battledore\-voucher\ benefits\ options|battledore\ voucher\ benefit\ \$3500|battledore\ voucher\ benefits\ \$3500|battledore\ voucher\ benefit\ worth\ \$3500|battledore\ voucher\ benefits\ worth\ \$3500|battledore\ voucher\ benefit\ up\ to\ \$3500|battledore\ voucher\ benefits\ up\ to\ \$3500|battledore\ voucher\ benefit\ \$625|battledore\ voucher\ benefits\ \$625|battledore\ voucher\ benefit\ \$675|battledore\ voucher\ benefits\ \$675|battledore\ voucher\ benefit\ for\ stepparents|battledore\ voucher\ benefits\ for\ stepparents|battledore\ voucher\ benefit\ for\ stepmothers|battledore\ voucher\ benefits\ for\ stepmothers|battledore\ voucher\ benefit\ for\ stepfathers|battledore\ voucher\ benefits\ for\ stepfathers|battledore\ voucher\ benefit\ for\ godparents|battledore\ voucher\ benefits\ for\ godparents|battledore\ voucher\ benefit\ for\ godmothers|battledore\ voucher\ benefits\ for\ godmothers|battledore\ voucher\ benefit\ for\ godfathers|battledore\ voucher\ benefits\ for\ godfathers|battledore\ voucher\ benefit\ for\ boyfriends|battledore\ voucher\ benefits\ for\ boyfriends|battledore\ voucher\ benefit\ for\ girlfriends|battledore\ voucher\ benefits\ for\ girlfriends|battledore\ voucher\ benefit\ marketplace|battledore\ voucher\ benefits\ marketplace|battledore\ voucher\ benefit\ store|battledore\ voucher\ benefits\ store|battledore\ voucher\ benefit\ shop|battledore\ voucher\ benefits\ shop|battledore\ voucher\ benefit\ catalog|battledore\ voucher\ benefits\ catalog|battledore\ voucher\ benefit\ catalogue|battledore\ voucher\ benefits\ catalogue|battledore\ voucher\ benefit\ directory|battledore\ voucher\ benefits\ directory|battledore\ voucher\ benefit\ guide|battledore\ voucher\ benefits\ guide|battledore\ voucher\ benefit\ handbook|battledore\ voucher\ benefits\ handbook|battledore\ voucher\ benefit\ every\ other\ month|battledore\ voucher\ benefits\ every\ other\ month|battledore\ voucher\ benefit\ every\ other\ year|battledore\ voucher\ benefits\ every\ other\ year|battledore\ voucher\ benefit\ every\ other\ week|battledore\ voucher\ benefits\ every\ other\ week|battledore\ voucher\ benefit\ twice\ weekly|battledore\ voucher\ benefits\ twice\ weekly|battledore\ voucher\ benefit\ twice\ monthly|battledore\ voucher\ benefits\ twice\ monthly|battledore\ voucher\ benefit\ twice\ yearly|battledore\ voucher\ benefits\ twice\ yearly|battledore\ voucher\ benefit\ once\ weekly|battledore\ voucher\ benefits\ once\ weekly|battledore\ voucher\ benefits\.\.\.|"battledore\ voucher\ benefit"|"battledore\ voucher\ benefits"|'battledore\ voucher\ benefit'|'battledore\ voucher\ benefits'|“battledore\ voucher\ benefit”|“battledore\ voucher\ benefits”|‘battledore\ voucher\ benefit’|‘battledore\ voucher\ benefits’|\[battledore\ voucher\ benefit\]|\[battledore\ voucher\ benefits\]|\{battledore\ voucher\ benefit\}|\{battledore\ voucher\ benefits\}|«battledore\ voucher\ benefit»|«battledore\ voucher\ benefits»|\(battledore\ voucher\ benefit|\(battledore\ voucher\ benefits|\[battledore\ voucher\ benefit|\[battledore\ voucher\ benefits|battledore​\ voucher\ benefit|battledore​\ voucher\ benefits|battledore\ voucher\ bene​fit|battledore\ voucher\ bene​fits|battledore‌\ voucher\ benefit|battledore‌\ voucher\ benefits|battledore\ voucher\ bene‌fit|battledore\ voucher\ bene‌fits|battledore‍\ voucher\ benefit|battledore‍\ voucher\ benefits|battledore\ voucher\ bene‍fit|battledore\ voucher\ bene‍fits|battledore­\ voucher\ benefit|battledore­\ voucher\ benefits|battledore\ voucher\ bene­fit|battledore\ voucher\ bene­fits|battledore⁠\ voucher\ benefit|battledore⁠\ voucher\ benefits|battledore\ voucher\ bene⁠fit|battledore\ voucher\ bene⁠fits|battledore﻿\ voucher\ benefit|battledore﻿\ voucher\ benefits|battledore\ voucher\ bene﻿fit|battledore\ voucher\ bene﻿fits|battledore\ voucher\ benefit\ \&\ perks|battledore\ voucher\ benefits\ \&\ perks|battledore\ voucher\ benefit\ \+\ perks|battledore\ voucher\ benefits\ \+\ perks|battledore\ voucher\ benefit\ \&\ benefits|battledore\ voucher\ benefits\ \&\ benefits|battledore\ voucher\ benefit\ \+\ benefits|battledore\ voucher\ benefits\ \+\ benefits|battledore\ voucher\ benefit\ \&\ extras|battledore\ voucher\ benefits\ \&\ extras|battledore\ voucher\ benefit\ \+\ extras|battledore\ voucher\ benefits\ \+\ extras|plus\ battledore\ voucher\ benefit|plus\ battledore\ voucher\ benefits|plus\ battledore\ voucher\ benefit\ program|plus\ battledore\ voucher\ benefits\ program|also\ battledore\ voucher\ benefit|also\ battledore\ voucher\ benefits|also\ battledore\ voucher\ benefit\ program|also\ battledore\ voucher\ benefits\ program|our\ battledore\ voucher\ benefit\ scheme|our\ battledore\ voucher\ benefits\ scheme|our\ battledore\ voucher\ benefit\ perk|our\ battledore\ voucher\ benefits\ perk|your\ battledore\ voucher\ benefits\ program|your\ battledore\ voucher\ benefits\ plan|your\ battledore\ voucher\ benefit\ package|your\ battledore\ voucher\ benefits\ package|your\ battledore\ voucher\ benefit\ scheme|your\ battledore\ voucher\ benefits\ scheme|your\ battledore\ voucher\ benefit\ perk|your\ battledore\ voucher\ benefits\ perk|the\ battledore\ voucher\ benefits\ program|the\ battledore\ voucher\ benefits\ scheme|the\ battledore\ voucher\ benefits\ perk|a\ battledore\ voucher\ benefits\ scheme|a\ battledore\ voucher\ benefits\ perk|free\ battledore\ voucher\ benefit\ package|free\ battledore\ voucher\ benefits\ package|free\ battledore\ voucher\ benefit\ scheme|free\ battledore\ voucher\ benefits\ scheme|free\ battledore\ voucher\ benefit\ perk|free\ battledore\ voucher\ benefits\ perk|staff\ battledore\ voucher\ benefits\ program|staff\ battledore\ voucher\ benefit\ plan|staff\ battledore\ voucher\ benefits\ plan|staff\ battledore\ voucher\ benefit\ package|staff\ battledore\ voucher\ benefits\ package|staff\ battledore\ voucher\ benefit\ scheme|staff\ battledore\ voucher\ benefits\ scheme|staff\ battledore\ voucher\ benefit\ perk|staff\ battledore\ voucher\ benefits\ perk|employee\ battledore\ voucher\ benefits\ plan|employee\ battledore\ voucher\ benefit\ package|employee\ battledore\ voucher\ benefits\ package|employee\ battledore\ voucher\ benefit\ scheme|employee\ battledore\ voucher\ benefits\ scheme|employee\ battledore\ voucher\ benefit\ perk|employee\ battledore\ voucher\ benefits\ perk|monthly\ battledore\ voucher\ benefit\ scheme|monthly\ battledore\ voucher\ benefits\ scheme|monthly\ battledore\ voucher\ benefit\ perk|monthly\ battledore\ voucher\ benefits\ perk|annual\ battledore\ voucher\ benefits\ program|annual\ battledore\ voucher\ benefits\ plan|annual\ battledore\ voucher\ benefits\ package|annual\ battledore\ voucher\ benefit\ scheme|annual\ battledore\ voucher\ benefits\ scheme|annual\ battledore\ voucher\ benefit\ perk|annual\ battledore\ voucher\ benefits\ perk|generous\ battledore\ voucher\ benefits\ plan|generous\ battledore\ voucher\ benefits\ package|generous\ battledore\ voucher\ benefit\ scheme|generous\ battledore\ voucher\ benefits\ scheme|generous\ battledore\ voucher\ benefit\ perk|generous\ battledore\ voucher\ benefits\ perk|paid\ battledore\ voucher\ benefit\ program|paid\ battledore\ voucher\ benefits\ program|paid\ battledore\ voucher\ benefit\ plan|paid\ battledore\ voucher\ benefits\ plan|paid\ battledore\ voucher\ benefit\ package|paid\ battledore\ voucher\ benefits\ package|paid\ battledore\ voucher\ benefit\ scheme|paid\ battledore\ voucher\ benefits\ scheme|paid\ battledore\ voucher\ benefit\ perk|paid\ battledore\ voucher\ benefits\ perk|includes\ battledore\ voucher\ benefit\ program|includes\ battledore\ voucher\ benefits\ program|includes\ battledore\ voucher\ benefit\ plan|includes\ battledore\ voucher\ benefits\ plan|includes\ battledore\ voucher\ benefit\ package|includes\ battledore\ voucher\ benefits\ package|includes\ battledore\ voucher\ benefit\ scheme|includes\ battledore\ voucher\ benefits\ scheme|includes\ battledore\ voucher\ benefit\ perk|includes\ battledore\ voucher\ benefits\ perk|with\ battledore\ voucher\ benefit\ program|with\ battledore\ voucher\ benefits\ program|with\ battledore\ voucher\ benefit\ plan|with\ battledore\ voucher\ benefits\ plan|with\ battledore\ voucher\ benefit\ package|with\ battledore\ voucher\ benefits\ package|with\ battledore\ voucher\ benefit\ scheme|with\ battledore\ voucher\ benefits\ scheme|with\ battledore\ voucher\ benefit\ perk|with\ battledore\ voucher\ benefits\ perk|battledore\ voucher\ benefit\ for\ fiances|battledore\ voucher\ benefits\ for\ fiances|battledore\ voucher\ benefit\ for\ fiancees|battledore\ voucher\ benefits\ for\ fiancees|battledore\ voucher\ benefit\ for\ roommates|battledore\ voucher\ benefits\ for\ roommates|battledore\ voucher\ benefit\ for\ housemates|battledore\ voucher\ benefits\ for\ housemates|battledore\ voucher\ benefit\ for\ neighbors|battledore\ voucher\ benefits\ for\ neighbors|battledore\ voucher\ benefit\ for\ neighbours|battledore\ voucher\ benefits\ for\ neighbours|battledore\ voucher\ benefit\ for\ guests|battledore\ voucher\ benefits\ for\ guests|battledore\ voucher\ benefit\ for\ visitors|battledore\ voucher\ benefits\ for\ visitors|battledore\ voucher\ benefit\ lounge|battledore\ voucher\ benefits\ lounge|battledore\ voucher\ benefit\ room|battledore\ voucher\ benefits\ room|battledore\ voucher\ benefit\ space|battledore\ voucher\ benefits\ space|battledore\ voucher\ benefit\ area|battledore\ voucher\ benefits\ area|battledore\ voucher\ benefit\ zone|battledore\ voucher\ benefits\ zone|battledore\ voucher\ benefit\ corner|battledore\ voucher\ benefits\ corner|battledore\ voucher\ benefit\ hub|battledore\ voucher\ benefits\ hub|battledore\ voucher\ benefit\ club|battledore\ voucher\ benefits\ club|battledore\ voucher\ benefit\ \$4000|battledore\ voucher\ benefits\ \$4000|battledore\ voucher\ benefit\ worth\ \$4000|battledore\ voucher\ benefits\ worth\ \$4000|battledore\ voucher\ benefit\ up\ to\ \$4000|battledore\ voucher\ benefits\ up\ to\ \$4000|battledore\ voucher\ benefit\ \$725|battledore\ voucher\ benefits\ \$725|battledore\ voucher\ benefit\ \$775|battledore\ voucher\ benefits\ \$775|battledore\ voucher\ benefit\ every\ fortnight|battledore\ voucher\ benefits\ every\ fortnight|battledore\ voucher\ benefit\ fortnightly|battledore\ voucher\ benefits\ fortnightly|battledore\ voucher\ benefit\ biweekly|battledore\ voucher\ benefits\ biweekly|battledore\ voucher\ benefit\ every\ two\ weeks|battledore\ voucher\ benefits\ every\ two\ weeks|battledore\ voucher\ benefit\ every\ two\ months|battledore\ voucher\ benefits\ every\ two\ months|battledore\ voucher\ benefit\~|battledore\ voucher\ benefits\~|battledore\ voucher\ benefit\*|battledore\ voucher\ benefits\*|battledore\ voucher\ benefit\ for\ landlords|battledore\ voucher\ benefits\ for\ landlords|battledore\ voucher\ benefit\ for\ landladies|battledore\ voucher\ benefits\ for\ landladies|battledore\ voucher\ benefit\ for\ tenants|battledore\ voucher\ benefits\ for\ tenants|battledore\ voucher\ benefit\ for\ renters|battledore\ voucher\ benefits\ for\ renters|battledore\ voucher\ benefit\ for\ homeowners|battledore\ voucher\ benefits\ for\ homeowners|battledore\ voucher\ benefit\ for\ residents|battledore\ voucher\ benefits\ for\ residents|battledore\ voucher\ benefit\ for\ occupants|battledore\ voucher\ benefits\ for\ occupants|battledore\ voucher\ benefit\ for\ dwellers|battledore\ voucher\ benefits\ for\ dwellers|battledore\ voucher\ benefit\ for\ lodgers|battledore\ voucher\ benefits\ for\ lodgers|battledore\ voucher\ benefit\ for\ boarders|battledore\ voucher\ benefits\ for\ boarders|battledore\ voucher\ benefit\ arena|battledore\ voucher\ benefits\ arena|battledore\ voucher\ benefit\ stadium|battledore\ voucher\ benefits\ stadium|battledore\ voucher\ benefit\ venue|battledore\ voucher\ benefits\ venue|battledore\ voucher\ benefit\ campus|battledore\ voucher\ benefits\ campus|battledore\ voucher\ benefit\ facility|battledore\ voucher\ benefits\ facility|battledore\ voucher\ benefit\ complex|battledore\ voucher\ benefits\ complex|battledore\ voucher\ benefit\ pavilion|battledore\ voucher\ benefits\ pavilion|battledore\ voucher\ benefit\ terrace|battledore\ voucher\ benefits\ terrace|battledore\ voucher\ benefit\ balcony|battledore\ voucher\ benefits\ balcony|battledore\ voucher\ benefit\ deck|battledore\ voucher\ benefits\ deck|battledore\ voucher\ benefit\ patio|battledore\ voucher\ benefits\ patio|battledore\ voucher\ benefit\ \$4500|battledore\ voucher\ benefits\ \$4500|battledore\ voucher\ benefit\ worth\ \$4500|battledore\ voucher\ benefits\ worth\ \$4500|battledore\ voucher\ benefit\ up\ to\ \$4500|battledore\ voucher\ benefits\ up\ to\ \$4500|battledore\ voucher\ benefit\ \$825|battledore\ voucher\ benefits\ \$825|battledore\ voucher\ benefit\ \$875|battledore\ voucher\ benefits\ \$875|battledore\ voucher\ benefit\ each\ quarter|battledore\ voucher\ benefits\ each\ quarter|battledore\ voucher\ benefit\ per\ quarter|battledore\ voucher\ benefits\ per\ quarter|battledore\ voucher\ benefit\ every\ semester|battledore\ voucher\ benefits\ every\ semester|battledore\ voucher\ benefit\ each\ semester|battledore\ voucher\ benefits\ each\ semester|battledore\ voucher\ benefit\ per\ semester|battledore\ voucher\ benefits\ per\ semester|battledore\ voucher\ benefit\ every\ trimester|battledore\ voucher\ benefits\ every\ trimester|battledore\ voucher\ benefit\^|battledore\ voucher\ benefits\^|battledore\ voucher\ benefit\#|battledore\ voucher\ benefits\#|battledore\ voucher\ benefit@|battledore\ voucher\ benefits@|•battledore\ voucher\ benefit|•battledore\ voucher\ benefits|\*\ battledore\ voucher\ benefit|\*\ battledore\ voucher\ benefits|>\ battledore\ voucher\ benefit|>\ battledore\ voucher\ benefits|—\ battledore\ voucher\ benefit|—\ battledore\ voucher\ benefits|–\ battledore\ voucher\ benefit|–\ battledore\ voucher\ benefits|enjoy\ battledore\ voucher\ benefit|enjoy\ battledore\ voucher\ benefits|enjoy\ battledore\ voucher\ benefit\ program|enjoy\ battledore\ voucher\ benefits\ program|get\ battledore\ voucher\ benefit|get\ battledore\ voucher\ benefits|get\ battledore\ voucher\ benefit\ program|get\ battledore\ voucher\ benefits\ program|receive\ battledore\ voucher\ benefit|receive\ battledore\ voucher\ benefits|receive\ battledore\ voucher\ benefit\ program|receive\ battledore\ voucher\ benefits\ program|offering\ battledore\ voucher\ benefit|offering\ battledore\ voucher\ benefits|offering\ battledore\ voucher\ benefit\ program|offering\ battledore\ voucher\ benefits\ program|providing\ battledore\ voucher\ benefit|providing\ battledore\ voucher\ benefits|providing\ battledore\ voucher\ benefit\ program|providing\ battledore\ voucher\ benefits\ program|featuring\ battledore\ voucher\ benefit|featuring\ battledore\ voucher\ benefits|featuring\ battledore\ voucher\ benefit\ program|featuring\ battledore\ voucher\ benefits\ program|battledore\ voucher\ benefit\ \&\ rewards|battledore\ voucher\ benefits\ \&\ rewards|battledore\ voucher\ benefit\ \+\ rewards|battledore\ voucher\ benefits\ \+\ rewards|battledore\ voucher\ benefit\ \&\ savings|battledore\ voucher\ benefits\ \&\ savings|battledore\ voucher\ benefit\ \+\ savings|battledore\ voucher\ benefits\ \+\ savings|battledore\ voucher\ benefit\ \&\ discounts|battledore\ voucher\ benefits\ \&\ discounts|battledore\ voucher\ benefit\ \+\ discounts|battledore\ voucher\ benefits\ \+\ discounts|‹battledore\ voucher\ benefit›|‹battledore\ voucher\ benefits›|„battledore\ voucher\ benefit“|„battledore\ voucher\ benefits“|〈battledore\ voucher\ benefit〉|〈battledore\ voucher\ benefits〉|​battledore\ voucher\ benefit|​battledore\ voucher\ benefits|battledore\ voucher\ benefit​|battledore\ voucher\ benefits​|⁠battledore\ voucher\ benefit|⁠battledore\ voucher\ benefits|battledore\ voucher\ benefit⁠|battledore\ voucher\ benefits⁠|﻿battledore\ voucher\ benefit|﻿battledore\ voucher\ benefits|battledore\ voucher\ benefit﻿|battledore\ voucher\ benefits﻿|great\ battledore\ voucher\ benefit|great\ battledore\ voucher\ benefits|great\ battledore\ voucher\ benefit\ program|discounted\ battledore\ voucher\ benefit|discounted\ battledore\ voucher\ benefits|discounted\ battledore\ voucher\ benefit\ program|employer\-paid\ battledore\ voucher\ benefit|employer\-paid\ battledore\ voucher\ benefits|employer\-paid\ battledore\ voucher\ benefit\ program|company\-paid\ battledore\ voucher\ benefit|company\-paid\ battledore\ voucher\ benefits|company\-paid\ battledore\ voucher\ benefit\ program|exclusive\ battledore\ voucher\ benefit|exclusive\ battledore\ voucher\ benefits|exclusive\ battledore\ voucher\ benefit\ program|premium\ battledore\ voucher\ benefit|premium\ battledore\ voucher\ benefits|premium\ battledore\ voucher\ benefit\ program|battledore\ voucher\ benefit\ after\ probation|battledore\ voucher\ benefits\ after\ probation|battledore\ voucher\ benefit\ for\ part\-time\ employees|battledore\ voucher\ benefits\ for\ part\-time\ employees|battledore\ voucher\ benefit\ for\ full\-time\ employees|battledore\ voucher\ benefits\ for\ full\-time\ employees|battledore\ voucher\ benefit\?\?|battledore\ voucher\ benefits\?\?|battledore\ voucher\ benefits!\?|battledore\ voucher\ benefit\ for\ customers|battledore\ voucher\ benefits\ for\ customers|battledore\ voucher\ benefit\ for\ clients|battledore\ voucher\ benefits\ for\ clients|battledore\ voucher\ benefits\ for\ members|battledore\ voucher\ benefit\ for\ subscribers|battledore\ voucher\ benefits\ for\ subscribers|battledore\ voucher\ benefit\ for\ patrons|battledore\ voucher\ benefits\ for\ patrons|battledore\ voucher\ benefit\ for\ shoppers|battledore\ voucher\ benefits\ for\ shoppers|battledore\ voucher\ benefit\ for\ buyers|battledore\ voucher\ benefits\ for\ buyers|battledore\ voucher\ benefit\ for\ users|battledore\ voucher\ benefits\ for\ users|battledore\ voucher\ benefit\ studio|battledore\ voucher\ benefits\ studio|battledore\ voucher\ benefit\ gymnasium|battledore\ voucher\ benefits\ gymnasium|battledore\ voucher\ benefit\ courtyard|battledore\ voucher\ benefits\ courtyard|battledore\ voucher\ benefit\ garden|battledore\ voucher\ benefits\ garden|battledore\ voucher\ benefit\ rooftop|battledore\ voucher\ benefits\ rooftop|battledore\ voucher\ benefit\ clubhouse|battledore\ voucher\ benefits\ clubhouse|battledore\ voucher\ benefit\ lodge|battledore\ voucher\ benefits\ lodge|battledore\ voucher\ benefit\ resort|battledore\ voucher\ benefits\ resort|battledore\ voucher\ benefit\ \$5000|battledore\ voucher\ benefits\ \$5000|battledore\ voucher\ benefit\ worth\ \$5000|battledore\ voucher\ benefits\ worth\ \$5000|battledore\ voucher\ benefit\ up\ to\ \$5000|battledore\ voucher\ benefits\ up\ to\ \$5000|battledore\ voucher\ benefit\ \$925|battledore\ voucher\ benefits\ \$925|battledore\ voucher\ benefit\ \$975|battledore\ voucher\ benefits\ \$975|battledore\ voucher\ benefit\ per\ annum|battledore\ voucher\ benefits\ per\ annum|battledore\ voucher\ benefit\ each\ trimester|battledore\ voucher\ benefits\ each\ trimester|battledore\ voucher\ benefit\ per\ trimester|battledore\ voucher\ benefits\ per\ trimester|battledore\ voucher\ benefit\ every\ academic\ year|battledore\ voucher\ benefits\ every\ academic\ year|battledore\ voucher\ benefit\ each\ academic\ year|battledore\ voucher\ benefits\ each\ academic\ year|claim\ battledore\ voucher\ benefit|claim\ battledore\ voucher\ benefits|redeem\ battledore\ voucher\ benefit|redeem\ battledore\ voucher\ benefits|unlock\ battledore\ voucher\ benefit|unlock\ battledore\ voucher\ benefits|access\ battledore\ voucher\ benefit|access\ battledore\ voucher\ benefits|explore\ battledore\ voucher\ benefit|explore\ battledore\ voucher\ benefits|discover\ battledore\ voucher\ benefit|discover\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ \&\ bonuses|battledore\ voucher\ benefits\ \&\ bonuses|battledore\ voucher\ benefit\ \+\ bonuses|battledore\ voucher\ benefits\ \+\ bonuses|battledore\ voucher\ benefit\ \&\ offers|battledore\ voucher\ benefits\ \&\ offers|battledore\ voucher\ benefit\ \+\ offers|battledore\ voucher\ benefits\ \+\ offers|battledore\ voucher\ benefit\ \&\ deals|battledore\ voucher\ benefits\ \&\ deals|battledore\ voucher\ benefit\ \+\ deals|battledore\ voucher\ benefits\ \+\ deals|《battledore\ voucher\ benefit》|《battledore\ voucher\ benefits》|「battledore\ voucher\ benefit」|「battledore\ voucher\ benefits」|【battledore\ voucher\ benefit】|【battledore\ voucher\ benefits】|battledore\ voucher\ benefit%|battledore\ voucher\ benefits%|amazing\ battledore\ voucher\ benefit|amazing\ battledore\ voucher\ benefits|amazing\ battledore\ voucher\ benefit\ program|wonderful\ battledore\ voucher\ benefit|wonderful\ battledore\ voucher\ benefits|wonderful\ battledore\ voucher\ benefit\ program|outstanding\ battledore\ voucher\ benefit|outstanding\ battledore\ voucher\ benefits|outstanding\ battledore\ voucher\ benefit\ program|exceptional\ battledore\ voucher\ benefit|exceptional\ battledore\ voucher\ benefits|exceptional\ battledore\ voucher\ benefit\ program|special\ battledore\ voucher\ benefit|special\ battledore\ voucher\ benefits|special\ battledore\ voucher\ benefit\ program|unique\ battledore\ voucher\ benefit|unique\ battledore\ voucher\ benefits|unique\ battledore\ voucher\ benefit\ program|\$200\ battledore\ voucher\ benefit|\$200\ battledore\ voucher\ benefits|\$500\ battledore\ voucher\ benefit|\$500\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ up\ to\ \$500|battledore\ voucher\ benefits\ up\ to\ \$500|battledore\ voucher\ benefit\ on\ fridays|battledore\ voucher\ benefits\ on\ fridays|battledore\ voucher\ benefit\ on\ weekends|battledore\ voucher\ benefits\ on\ weekends|battledore\ voucher\ benefit\ every\ friday|battledore\ voucher\ benefit\ each\ friday|battledore\ voucher\ benefit\ for\ athletes|battledore\ voucher\ benefits\ for\ athletes|battledore\ voucher\ benefit\ for\ players|battledore\ voucher\ benefits\ for\ players|battledore\ voucher\ benefit\ for\ coaches|battledore\ voucher\ benefits\ for\ coaches|battledore\ voucher\ benefit\ for\ referees|battledore\ voucher\ benefits\ for\ referees|battledore\ voucher\ benefit\ for\ spectators|battledore\ voucher\ benefits\ for\ spectators|battledore\ voucher\ benefit\ for\ fans|battledore\ voucher\ benefits\ for\ fans|battledore\ voucher\ benefit\ for\ supporters|battledore\ voucher\ benefits\ for\ supporters|battledore\ voucher\ benefit\ field|battledore\ voucher\ benefits\ field|battledore\ voucher\ benefit\ court|battledore\ voucher\ benefits\ court|battledore\ voucher\ benefit\ pitch|battledore\ voucher\ benefits\ pitch|battledore\ voucher\ benefit\ rink|battledore\ voucher\ benefits\ rink|battledore\ voucher\ benefit\ pool|battledore\ voucher\ benefits\ pool|battledore\ voucher\ benefit\ track|battledore\ voucher\ benefits\ track|battledore\ voucher\ benefit\ trail|battledore\ voucher\ benefits\ trail|battledore\ voucher\ benefit\ beach|battledore\ voucher\ benefits\ beach|battledore\ voucher\ benefit\ \$5500|battledore\ voucher\ benefits\ \$5500|battledore\ voucher\ benefit\ worth\ \$5500|battledore\ voucher\ benefits\ worth\ \$5500|battledore\ voucher\ benefit\ up\ to\ \$5500|battledore\ voucher\ benefits\ up\ to\ \$5500|battledore\ voucher\ benefit\ \$1025|battledore\ voucher\ benefits\ \$1025|battledore\ voucher\ benefit\ \$1075|battledore\ voucher\ benefits\ \$1075|battledore\ voucher\ benefit\ each\ season|battledore\ voucher\ benefits\ each\ season|battledore\ voucher\ benefit\ per\ season|battledore\ voucher\ benefits\ per\ season|battledore\ voucher\ benefit\ every\ term|battledore\ voucher\ benefits\ every\ term|battledore\ voucher\ benefit\ each\ term|battledore\ voucher\ benefits\ each\ term|battledore\ voucher\ benefit\ per\ term|battledore\ voucher\ benefits\ per\ term|join\ battledore\ voucher\ benefit|join\ battledore\ voucher\ benefits|try\ battledore\ voucher\ benefit|try\ battledore\ voucher\ benefits|book\ battledore\ voucher\ benefit|book\ battledore\ voucher\ benefits|reserve\ battledore\ voucher\ benefit|reserve\ battledore\ voucher\ benefits|schedule\ battledore\ voucher\ benefit|schedule\ battledore\ voucher\ benefits|attend\ battledore\ voucher\ benefit|attend\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ \&\ prizes|battledore\ voucher\ benefits\ \&\ prizes|battledore\ voucher\ benefit\ \+\ prizes|battledore\ voucher\ benefits\ \+\ prizes|battledore\ voucher\ benefit\ \&\ gifts|battledore\ voucher\ benefits\ \&\ gifts|battledore\ voucher\ benefit\ \+\ gifts|battledore\ voucher\ benefits\ \+\ gifts|battledore\ voucher\ benefit\ \&\ treats|battledore\ voucher\ benefits\ \&\ treats|battledore\ voucher\ benefit\ \+\ treats|battledore\ voucher\ benefits\ \+\ treats|〔battledore\ voucher\ benefit〕|〔battledore\ voucher\ benefits〕|『battledore\ voucher\ benefit』|『battledore\ voucher\ benefits』|battledore\ voucher\ benefit_|battledore\ voucher\ benefits_|battledore\ voucher\ benefit>|battledore\ voucher\ benefits>|our\ weekly\ battledore\ voucher\ benefit|our\ weekly\ battledore\ voucher\ benefits|our\ monthly\ battledore\ voucher\ benefit|our\ monthly\ battledore\ voucher\ benefits|battledore\ voucher\ benefits\ of\ \$75|weekly\ battledore\ voucher\ benefits\ package|battledore\ voucher\ benefit\ for\ casual\ staff|battledore\ voucher\ benefits\ for\ casual\ staff|battledore\ voucher\ benefit\ for\ agency\ staff|battledore\ voucher\ benefits\ for\ agency\ staff|battledore\ voucher\ benefit\ for\ associates|battledore\ voucher\ benefits\ for\ associates|battledore\ voucher\ benefit\ for\ consultants|battledore\ voucher\ benefits\ for\ consultants|battledore\ voucher\ benefit\ for\ bar\ staff|battledore\ voucher\ benefits\ for\ bar\ staff|battledore\ voucher\ benefit\ for\ leadership|battledore\ voucher\ benefits\ for\ leadership|battledore\ voucher\ benefit\ for\ supervisors|battledore\ voucher\ benefits\ for\ supervisors|battledore\ voucher\ benefit\ of\ 200\ dollars|battledore\ voucher\ benefits\ of\ 200\ dollars|battledore\ voucher\ benefit\ for\ employees\ only|battledore\ voucher\ benefits\ for\ employees\ only|battledore\ voucher\ benefit\ up\ to\ \$50|battledore\ voucher\ benefits\ up\ to\ \$50|battledore\ voucher\ benefit\ \$50|battledore\ voucher\ benefits\ \$50|battledore\ voucher\ benefit\ \-\ free|battledore\ voucher\ benefits\ \-\ free|battledore\ voucher\ benefit\ starting\ now|battledore\ voucher\ benefits\ starting\ now|unlimited\ battledore\ voucher\ benefit|unlimited\ battledore\ voucher\ benefits|unlimited\ battledore\ voucher\ benefit\ program|full\ battledore\ voucher\ benefit|full\ battledore\ voucher\ benefits|full\ battledore\ voucher\ benefit\ program|comprehensive\ battledore\ voucher\ benefit|comprehensive\ battledore\ voucher\ benefits|comprehensive\ battledore\ voucher\ benefit\ program|onsite\ battledore\ voucher\ benefit|onsite\ battledore\ voucher\ benefits|onsite\ battledore\ voucher\ benefit\ program|on\-site\ battledore\ voucher\ benefit|on\-site\ battledore\ voucher\ benefits|on\-site\ battledore\ voucher\ benefit\ program|battledore\ voucher\ benefit\ programme|battledore\ voucher\ benefits\ programme|battledore\ voucher\ benefit\ programmes|battledore\ voucher\ benefit\ \(annual\)|battledore\ voucher\ benefits\ \(annual\)|battledore\ voucher\ benefit\ covered|battledore\ voucher\ benefits\ covered|battledore\ voucher\ benefit\ upon\ joining|battledore\ voucher\ benefits\ upon\ joining|battledore\ voucher\ benefit\ on\ joining|battledore\ voucher\ benefit\ when\ you\ join|battledore\ voucher\ benefit\ program:|battledore\ voucher\ benefit\ program\?|battledore\ voucher\ benefits\ program:|\*\*battledore\ voucher\ benefit\ program\*\*|\*battledore\ voucher\ benefit\ program\*|battledore\ voucher\ benefit\ deals|battledore\ voucher\ benefit\ offers|battledore\ voucher\ benefits\ deals|battledore\ voucher\ benefits\ offers|battledore\ voucher\ benefit\ included\?|battledore\ voucher\ benefits\ included\?|battledore\ voucher\ benefit\ guaranteed|battledore\ voucher\ benefits\ guaranteed|battledore\ voucher\ benefit\ on\ us|battledore\ voucher\ benefits\ on\ us|battledore\ voucher\ benefit\ too|battledore\ voucher\ benefits\ too|battledore\ voucher\ benefit\ in\ pay|battledore\ voucher\ benefits\ in\ pay|battledore\ voucher\ benefit\ \(level\ 2\)|battledore\ voucher\ benefits\ \(level\ 2\)|battledore\ voucher\ benefit\ level\ 2|battledore\ voucher\ benefits\ level\ 2|battledore\ voucher\ benefit\ \(level\ 3\)|battledore\ voucher\ benefit\ level\ 3|battledore\ voucher\ benefit\ \(optional\)|battledore\ voucher\ benefits\ \(optional\)|battledore\ voucher\ benefit\ \(voluntary\)|battledore\ voucher\ benefits\ \(voluntary\)|battledore\ voucher\ benefit\ \(elective\)|battledore\ voucher\ benefits\ \(elective\)|battledore\ voucher\ benefit\ \(extra\)|battledore\ voucher\ benefits\ \(extra\)|battledore\ voucher\ benefit\ \(bonus\)|battledore\ voucher\ benefits\ \(bonus\)|battledore\ voucher\ benefit\ \(additional\)|battledore\ voucher\ benefits\ \(additional\)|battledore\ voucher\ benefit\ \(available\)|battledore\ voucher\ benefits\ \(available\)|battledore\ voucher\ benefit\ \(offered\)|battledore\ voucher\ benefits\ \(offered\)|battledore\ voucher\ benefit\ \(provided\)|battledore\ voucher\ benefits\ \(provided\)|battledore\ voucher\ benefit\ \(complimentary\)|battledore\ voucher\ benefits\ \(complimentary\)|battledore\ voucher\ benefit\ \(free\ of\ charge\)|battledore\ voucher\ benefits\ \(free\ of\ charge\)|battledore\ voucher\ benefit\ \(at\ no\ cost\)|battledore\ voucher\ benefits\ \(at\ no\ cost\)|battledore\ voucher\ benefit\ \(where\ applicable\)|battledore\ voucher\ benefits\ \(where\ applicable\)|battledore\ voucher\ benefit\ \(subject\ to\ availability\)|battledore\ voucher\ benefits\ \(subject\ to\ availability\)|battledore\ voucher\ benefit\ \(terms\ apply\)|battledore\ voucher\ benefits\ \(terms\ apply\)|battledore\ voucher\ benefit\ optional|battledore\ voucher\ benefits\ optional|optional\ battledore\ voucher\ benefit|optional\ battledore\ voucher\ benefits|battledore\ voucher\ optional\ benefit|battledore\ voucher\ optional\ benefits|battledore\ voucher\ benefit\ as\ an\ extra|battledore\ voucher\ benefits\ as\ an\ extra|battledore\ voucher\ benefit\ as\ a\ bonus|battledore\ voucher\ benefits\ as\ a\ bonus|battledore\ voucher\ benefit\ where\ applicable|battledore\ voucher\ benefits\ where\ applicable|battledore\ voucher\ benefit\ subject\ to\ availability|battledore\ voucher\ benefits\ subject\ to\ availability|battledore\ voucher\ benefit\ terms\ apply|battledore\ voucher\ benefits\ terms\ apply|battledore\ voucher\ benefit\ at\ no\ extra\ cost|battledore\ voucher\ benefits\ at\ no\ extra\ cost|battledore\ voucher\ benefit\ free\ of\ charge|battledore\ voucher\ benefits\ free\ of\ charge|battledore\ voucher\ benefit\ at\ no\ charge|battledore\ voucher\ benefits\ at\ no\ charge|battledore\ voucher\ benefit\ as\ part\ of\ compensation|battledore\ voucher\ benefits\ as\ part\ of\ compensation|battledore\ voucher\ benefit\ available\ now|battledore\ voucher\ benefits\ available\ now|battledore\ voucher\ benefit\ to\ employees|battledore\ voucher\ benefits\ to\ employees|battledore\ voucher\ benefit\ offering|battledore\ voucher\ benefits\ offering|battledore\ voucher\ benefit\ as\ well|battledore\ voucher\ benefits\ as\ well|battledore\ voucher\ benefit\ daily|battledore\ voucher\ benefits\ daily|battledore\ voucher\ benefit\ at\ work|battledore\ voucher\ benefits\ at\ work|battledore\ voucher\ benefit\ on\ site|battledore\ voucher\ benefits\ on\ site|battledore\ voucher\ benefit\ program\ at\ work|battledore\ voucher\ benefit\ program\ on\ site|battledore\ voucher\ benefit—included|battledore\ voucher\ benefits—included|battledore\ voucher\ benefit\ \&\ program|battledore\ voucher\ benefits\ \&\ program|battledore\ voucher\ benefit\ \(no\ cost\)|battledore\ voucher\ benefits\ \(no\ cost\)|battledore\ voucher\ benefit\ for\ the\ season|battledore\ voucher\ benefits\ for\ the\ season|battledore\ voucher\ benefit\ annual|battledore\ voucher\ benefits\ annual|eligible\ for\ battledore\ voucher\ benefit|eligible\ for\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ eligible|battledore\ voucher\ benefits\ eligible|free\ battledore\ voucher\ benefit\ \(optional\)|free\ battledore\ voucher\ benefits\ \(optional\)|battledore\ voucher\ benefit\ \(perk\)|battledore\ voucher\ benefits\ \(perk\)|battledore\ voucher\ benefit\ \(yearly\)|battledore\ voucher\ benefits\ \(yearly\)|battledore\ voucher\ benefit\ \(seasonal\)|battledore\ voucher\ benefits\ \(seasonal\)|battledore\ voucher\ benefit\ \(unlimited\)|battledore\ voucher\ benefits\ \(unlimited\)|battledore\ voucher\ benefit\ \(for\ all\)|battledore\ voucher\ benefits\ \(for\ all\)|battledore\ voucher\ benefit\ \(season\)|battledore\ voucher\ benefits\ \(season\)|battledore\ voucher\ benefit\ for\ cousin|battledore\ voucher\ benefits\ for\ cousin|battledore\ voucher\ benefit\ for\ son|battledore\ voucher\ benefits\ for\ son|battledore\ voucher\ benefit\ for\ daughter|battledore\ voucher\ benefits\ for\ daughter|battledore\ voucher\ benefit\ for\ brother|battledore\ voucher\ benefits\ for\ brother|battledore\ voucher\ benefit\ for\ sister|battledore\ voucher\ benefits\ for\ sister|battledore\ voucher\ benefit\ for\ husband|battledore\ voucher\ benefits\ for\ husband|battledore\ voucher\ benefit\ for\ wife|battledore\ voucher\ benefits\ for\ wife|battledore\ voucher\ benefit\ for\ niece|battledore\ voucher\ benefits\ for\ niece|battledore\ voucher\ benefit\ for\ nephew|battledore\ voucher\ benefits\ for\ nephew|battledore\ voucher\ benefit\ for\ uncle|battledore\ voucher\ benefits\ for\ uncle|battledore\ voucher\ benefit\ for\ aunt|battledore\ voucher\ benefits\ for\ aunt|battledore\ voucher\ benefit\ for\ grandchild|battledore\ voucher\ benefits\ for\ grandchild|battledore\ voucher\ benefit\ for\ sibling|battledore\ voucher\ benefits\ for\ sibling|battledore\ voucher\ benefit\ for\ parent|battledore\ voucher\ benefits\ for\ parent|battledore\ voucher\ benefit\ for\ mother|battledore\ voucher\ benefits\ for\ mother|battledore\ voucher\ benefit\ for\ father|battledore\ voucher\ benefits\ for\ father|battledore\ voucher\ benefit\ for\ child|battledore\ voucher\ benefits\ for\ child|battledore\ voucher\ benefit\ for\ spouse|battledore\ voucher\ benefits\ for\ spouse|battledore\ voucher\ benefit\ for\ partner|battledore\ voucher\ benefits\ for\ partner|battledore\ voucher\ benefit\ for\ dependent|battledore\ voucher\ benefits\ for\ dependent|battledore\ voucher\ benefit\ for\ retiree|battledore\ voucher\ benefits\ for\ retiree|battledore\ voucher\ benefit\ for\ veteran|battledore\ voucher\ benefits\ for\ veteran|battledore\ voucher\ benefit\ for\ senior|battledore\ voucher\ benefits\ for\ senior|battledore\ voucher\ benefit\ for\ grandparent|battledore\ voucher\ benefits\ for\ grandparent|battledore\ voucher\ benefit\ for\ toddler|battledore\ voucher\ benefits\ for\ toddler|battledore\ voucher\ benefit\ for\ infant|battledore\ voucher\ benefits\ for\ infant|battledore\ voucher\ benefit\ for\ baby|battledore\ voucher\ benefits\ for\ baby|battledore\ voucher\ benefit\ for\ teen|battledore\ voucher\ benefits\ for\ teen|battledore\ voucher\ benefit\ for\ teenager|battledore\ voucher\ benefits\ for\ teenager|battledore\ voucher\ benefit\ for\ adult|battledore\ voucher\ benefits\ for\ adult|battledore\ voucher\ benefit\ for\ woman|battledore\ voucher\ benefits\ for\ woman|battledore\ voucher\ benefit\ for\ man|battledore\ voucher\ benefits\ for\ man|battledore\ voucher\ benefit\ for\ girl|battledore\ voucher\ benefits\ for\ girl|battledore\ voucher\ benefit\ for\ boy|battledore\ voucher\ benefits\ for\ boy|battledore\ voucher\ benefit\ for\ your\ family|battledore\ voucher\ benefits\ for\ your\ family|battledore\ voucher\ benefit\ for\ family|battledore\ voucher\ benefits\ for\ family|battledore\ voucher\ benefit\ for\ your\ friends|battledore\ voucher\ benefits\ for\ your\ friends|battledore\ voucher\ benefit\ program\ included|battledore\ voucher\ benefits\ program\ included|battledore\ voucher\ benefit\ package\ included|battledore\ voucher\ benefits\ package\ included|battledore\ voucher\ benefit\ plan\ included|battledore\ voucher\ benefits\ plan\ included|battledore\ voucher\ benefit\ for\ coworkers|battledore\ voucher\ benefits\ for\ coworkers|battledore\ voucher\ benefit\ for\ co\-workers|battledore\ voucher\ benefits\ for\ co\-workers|battledore\ voucher\ benefit\ for\ coworker|battledore\ voucher\ benefits\ for\ coworker|battledore\ voucher\ benefit\ tomorrow|battledore\ voucher\ benefits\ tomorrow|battledore\ voucher\ benefit\ forever|battledore\ voucher\ benefits\ forever|battledore\ voucher\ benefit\ plus|battledore\ voucher\ benefits\ plus|battledore\ voucher\ benefit\ tonight|battledore\ voucher\ benefits\ tonight|battledore\ voucher\ benefit\ always|battledore\ voucher\ benefits\ always|battledore\ voucher\ benefit\ gym|battledore\ voucher\ benefits\ gym|battledore\ voucher\ benefit\ \(gym\)|battledore\ voucher\ benefits\ \(gym\)|battledore\ voucher\ benefit\ for\ friend|battledore\ voucher\ benefits\ for\ friend|battledore\ voucher\ benefit\ for\ friends|battledore\ voucher\ benefits\ for\ friends|battledore\ voucher\ benefit\ for\ grandma|battledore\ voucher\ benefits\ for\ grandma|battledore\ voucher\ benefit\ for\ grandpa|battledore\ voucher\ benefits\ for\ grandpa|battledore\ voucher\ benefit\ for\ roommate|battledore\ voucher\ benefits\ for\ roommate|battledore\ voucher\ benefit\ for\ boyfriend|battledore\ voucher\ benefits\ for\ boyfriend|battledore\ voucher\ benefit\ for\ girlfriend|battledore\ voucher\ benefits\ for\ girlfriend|battledore\ voucher\ benefit\ of\ \$650|battledore\ voucher\ benefits\ of\ \$650|battledore\ voucher\ benefit\ worth\ \$650|battledore\ voucher\ benefits\ worth\ \$650|battledore\ voucher\ benefit\ up\ to\ \$650|battledore\ voucher\ benefits\ up\ to\ \$650|battledore\ voucher\ benefit\ \$650|battledore\ voucher\ benefits\ \$650|battledore\ voucher\ benefit\ of\ \$750|battledore\ voucher\ benefits\ of\ \$750|battledore\ voucher\ benefit\ worth\ \$750|battledore\ voucher\ benefits\ worth\ \$750|battledore\ voucher\ benefit\ up\ to\ \$750|battledore\ voucher\ benefits\ up\ to\ \$750|battledore\ voucher\ benefit\ \$750|battledore\ voucher\ benefits\ \$750|battledore\ voucher\ benefit\ of\ \$850|battledore\ voucher\ benefits\ of\ \$850|battledore\ voucher\ benefit\ worth\ \$850|battledore\ voucher\ benefits\ worth\ \$850|battledore\ voucher\ benefit\ up\ to\ \$850|battledore\ voucher\ benefits\ up\ to\ \$850|battledore\ voucher\ benefit\ \$850|battledore\ voucher\ benefits\ \$850|battledore\ voucher\ benefit\ \(pool\)|battledore\ voucher\ benefits\ \(pool\)|battledore\ voucher\ benefit\ \(court\)|battledore\ voucher\ benefits\ \(court\)|battledore\ voucher\ benefit\ \(field\)|battledore\ voucher\ benefits\ \(field\)|battledore\ voucher\ benefit\ \(track\)|battledore\ voucher\ benefits\ \(track\)|battledore\ voucher\ benefit\ \(rink\)|battledore\ voucher\ benefits\ \(rink\)|battledore\ voucher\ benefit\ \(studio\)|battledore\ voucher\ benefits\ \(studio\)|battledore\ voucher\ benefit"|battledore\ voucher\ benefits"|battledore\ voucher\ benefit'|battledore\ voucher\ benefits'|battledore\ voucher\ benefit\]|battledore\ voucher\ benefits\]|battledore\ voucher\ benefit\}|battledore\ voucher\ benefits\}|battledore\ voucher\ benefit”|battledore\ voucher\ benefits”|battledore\ voucher\ benefit’|battledore\ voucher\ benefits’|battledore\ voucher\ benefit»|battledore\ voucher\ benefits»|employer\ battledore\ voucher\ benefit|employer\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ paid|battledore\ voucher\ benefits\ paid|battledore\ voucher\ benefit\ quarterly|battledore\ voucher\ benefits\ quarterly|battledore\ voucher\ benefit\ 2x\ a\ month|battledore\ voucher\ benefits\ 2x\ a\ month|battledore\ voucher\ benefit\ 2x\ per\ month|battledore\ voucher\ benefits\ 2x\ per\ month|battledore\ voucher\ benefit\ 2x\ monthly|battledore\ voucher\ benefits\ 2x\ monthly|\-\ battledore\ voucher\ benefit|\-\ battledore\ voucher\ benefits|•\ battledore\ voucher\ benefit|•\ battledore\ voucher\ benefits|·\ battledore\ voucher\ benefit|·\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ —|battledore\ voucher\ benefits\ —|battledore\ voucher\ benefit\ •|battledore\ voucher\ benefits\ •|battledore\ voucher\ benefit\ \(sauna\)|battledore\ voucher\ benefits\ \(sauna\)|battledore\ voucher\ benefit\ \(spa\)|battledore\ voucher\ benefits\ \(spa\)|battledore\ voucher\ benefit\ sauna|battledore\ voucher\ benefits\ sauna|battledore\ voucher\ benefit\ spa|battledore\ voucher\ benefits\ spa|battledore\ voucher\ benefit\ for\ pets|battledore\ voucher\ benefits\ for\ pets|battledore\ voucher\ benefit\ for\ pet|battledore\ voucher\ benefits\ for\ pet|battledore\ voucher\ benefit\ plus\ perks|battledore\ voucher\ benefits\ plus\ perks|battledore\ voucher\ benefit\ plus\ benefits|battledore\ voucher\ benefits\ plus\ benefits|battledore\ voucher\ benefit\ plus\ extras|battledore\ voucher\ benefits\ plus\ extras|battledore\ voucher\ benefit\ plus\ rewards|battledore\ voucher\ benefits\ plus\ rewards|battledore\ voucher\ benefit\ plus\ bonuses|battledore\ voucher\ benefits\ plus\ bonuses|battledore\ voucher\ benefit\ of\ \$450|battledore\ voucher\ benefits\ of\ \$450|battledore\ voucher\ benefit\ worth\ \$450|battledore\ voucher\ benefits\ worth\ \$450|battledore\ voucher\ benefit\ up\ to\ \$450|battledore\ voucher\ benefits\ up\ to\ \$450|battledore\ voucher\ benefit\ \$450|battledore\ voucher\ benefits\ \$450|battledore\ voucher\ benefit\ of\ \$550|battledore\ voucher\ benefits\ of\ \$550|battledore\ voucher\ benefit\ worth\ \$550|battledore\ voucher\ benefits\ worth\ \$550|battledore\ voucher\ benefit\ up\ to\ \$550|battledore\ voucher\ benefits\ up\ to\ \$550|battledore\ voucher\ benefit\ \$550|battledore\ voucher\ benefits\ \$550|battledore\ voucher\ benefit\ of\ \$350|battledore\ voucher\ benefits\ of\ \$350|\$350\ battledore\ voucher\ benefit|\$350\ battledore\ voucher\ benefits|up\ to\ \$350\ battledore\ voucher\ benefit|up\ to\ \$350\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ of\ \$1050|battledore\ voucher\ benefits\ of\ \$1050|battledore\ voucher\ benefit\ worth\ \$1050|battledore\ voucher\ benefits\ worth\ \$1050|battledore\ voucher\ benefit\ up\ to\ \$1050|battledore\ voucher\ benefits\ up\ to\ \$1050|battledore\ voucher\ benefit\ \$1050|battledore\ voucher\ benefits\ \$1050|\$1050\ battledore\ voucher\ benefit|\$1050\ battledore\ voucher\ benefits|up\ to\ \$1050\ battledore\ voucher\ benefit|up\ to\ \$1050\ battledore\ voucher\ benefits|battledore\ voucher\ benefit\ for\ dogs|battledore\ voucher\ benefits\ for\ dogs|battledore\ voucher\ benefit\ for\ cats|battledore\ voucher\ benefits\ for\ cats|battledore\ voucher\ benefit\ for\ pet\ owners|battledore\ voucher\ benefits\ for\ pet\ owners|battledore\ voucher\ benefit\ \(dogs\)|battledore\ voucher\ benefits\ \(dogs\)|battledore\ voucher\ benefit\ \(cats\)|battledore\ voucher\ benefits\ \(cats\)|battledore\ voucher\ benefit\ 3x\ a\ month|battledore\ voucher\ benefits\ 3x\ a\ month|battledore\ voucher\ benefit\ 3x\ per\ month|battledore\ voucher\ benefits\ 3x\ per\ month|battledore\ voucher\ benefit\ 3x\ monthly|battledore\ voucher\ benefits\ 3x\ monthly|battledore\ voucher\ benefit\ twice\ per\ month|battledore\ voucher\ benefits\ twice\ per\ month|battledore\ voucher\ benefit\ once\ per\ month|battledore\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
