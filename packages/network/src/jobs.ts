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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:boboll\ pass\ benefit|boboll\ pass\ benefit\ program|boboll\ pass\ provided\ benefit|boboll\ pass\ allowance\ benefit|boboll\ pass\ stipend\ benefit|boboll\ pass\ coverage\ benefit|boboll\ pass\ perk\ benefit\ program|boboll\ pass\ access\ benefit\ program|boboll\ pass\ benefit\ provided|employee\ boboll\ pass\ benefit|boboll\ pass\ benefit\ program\ provided|boboll\ pass\ benefits|boboll\ pass\ benefit\ included|boboll\ pass\ benefit\ package|includes\ boboll\ pass\ benefit|free\ boboll\ pass\ benefit|boboll\ pass\ benefit\-program|boboll\-pass\ benefit\-program|boboll\ pass\ benefit\ plan|boboll\ pass\ benefit\ offered|boboll\ pass\ benefits\ program|boboll\ pass\-benefit|boboll\-pass\ benefit|boboll\-pass\-benefit|boboll\ pass\-benefit\ program|boboll\ pass\ benefits\ package|employee\ boboll\ pass\ benefits|boboll\ pass\ benefits\ included|boboll\-pass\ benefits|boboll\ pass\ benefits\ plan|boboll\ pass\ benefits\ offered|includes\ boboll\ pass\ benefits|free\ boboll\ pass\ benefits|a\ boboll\ pass\ benefit|the\ boboll\ pass\ benefit|\(boboll\ pass\ benefit\)|boboll\ pass\ benefit\?|boboll\ pass\ benefit:|boboll\ pass\ benefits\ program\ provided|boboll–pass\ benefit|a\ boboll\ pass\ benefits|the\ boboll\ pass\ benefits|free\ boboll\ pass\ benefits\ program|includes\ boboll\ pass\ benefit\ program|free\ boboll\ pass\ benefit\ program|boboll\ pass\ benefit\ available|boboll\ pass\ benefits\ available|employee\ boboll\ pass\ benefits\ program|our\ boboll\ pass\ benefit|with\ boboll\ pass\ benefit|boboll\ pass–benefit|boboll\ pass\ benefit\ for\ employees|boboll\ pass\ benefits\ for\ employees|boboll\ pass\ benefit\ for\ all\ employees|boboll\ pass\ benefits\ for\ all\ employees|boboll\ pass\ benefit\ for\ staff|boboll\ pass\ benefits\ for\ staff|boboll\ pass\ benefit\ for\ all\ staff|boboll\ pass\ benefits\ for\ all\ staff|boboll—pass\ benefit|boboll\ pass—benefit|boboll—pass\ benefits|boboll\ pass—benefits|boboll–pass\ benefits|boboll\ pass–benefits|boboll\ pass\-benefits|boboll\-pass\-benefits|boboll\ pass\-benefits\ program|boboll\-pass\ benefits\ program|boboll\-pass\ benefit\ program|boboll\-pass\ benefit\ plan|boboll\-pass\ benefits\ plan|boboll\ pass\ benefit\ programs|boboll\ pass\ benefits\ programs|boboll\ pass\ benefits\-program|boboll–pass\ benefit\ program|boboll—pass\ benefit\ program|a\ boboll\ pass\ benefit\ program|the\ boboll\ pass\ benefit\ program|a\ boboll\ pass\ benefits\ program|boboll–pass–benefit|boboll–pass–benefits|boboll—pass—benefit|boboll\ pass\ benefit\ for\ team|boboll\ pass\ benefits\ for\ team|boboll\ pass\ benefit\ for\ the\ team|boboll\ pass\ benefits\ for\ the\ team|including\ boboll\ pass\ benefit|including\ boboll\ pass\ benefits|includes\ a\ boboll\ pass\ benefit|includes\ the\ boboll\ pass\ benefit|including\ a\ boboll\ pass\ benefit|including\ the\ boboll\ pass\ benefit|your\ boboll\ pass\ benefit|boboll\ pass\ benefit\ packages|boboll\ pass\ benefit\ plans|boboll\ pass\ benefits\ packages|boboll\ pass\ benefits\ plans|boboll\ pass\ benefit\ for\ everyone|boboll\ pass\ benefits\ for\ everyone|boboll\ pass\ benefit\ for\ members|boboll\ pass\ benefit\ for\ workers|boboll—pass—benefits|boboll\ pass\ benefit\ for\ team\ members|boboll\ pass\ benefits\ for\ team\ members|boboll\ pass\ benefit\ for\ the\ team\ members|boboll\ pass\ benefit\ for\ all\ team\ members|boboll\ pass\ benefit\ for\ colleagues|boboll\ pass\ benefits\ for\ colleagues|boboll\ pass\ benefit\ for\ teammates|boboll\ pass\ benefits\ for\ teammates|boboll\ pass\ benefits\ for\ workers|boboll\ pass\ benefit\ for\ all\ workers|boboll\ pass\ benefit\ for\ personnel|boboll\ pass\ benefits\ for\ personnel|boboll\ pass\ benefits\ for\ all\ workers|boboll\ pass\ benefit\ for\ all\ colleagues|boboll\ pass\ benefits\ for\ all\ colleagues|boboll\ pass\ benefit\ for\ all\ teammates|boboll\ pass\ benefits\ for\ all\ teammates|boboll\ pass\ benefit\ for\ all\ personnel|boboll\ pass\ benefits\ for\ all\ personnel|boboll\ pass\ benefits\ for\ all\ members|boboll\ pass\ benefit\ for\ all\ members|boboll\ pass\ benefit\ program\ for\ employees|boboll\ pass\ benefits\ program\ for\ employees|boboll\ pass\ benefit\ plan\ for\ staff|boboll\ pass\ benefits\ plan\ for\ staff|boboll\ pass\ benefit\ program\ for\ staff|boboll\ pass\ benefit\ plan\ for\ employees|boboll\ pass\ benefits\ program\ for\ staff|boboll\ pass\ benefits\ plan\ for\ employees|boboll\ pass\ benefit\ for\ our\ staff|boboll\ pass\ benefits\ for\ our\ staff|boboll\ pass\ benefit\ for\ our\ team|boboll\ pass\ benefits\ for\ our\ team|boboll\ pass\ benefit\ for\ our\ employees|employee\ boboll\ pass\ benefit\ program|employee\ boboll\ pass\ benefit\ plan|employees\ boboll\ pass\ benefit\ program|staff\ boboll\ pass\ benefit\ program|monthly\ boboll\ pass\ benefit|monthly\ boboll\ pass\ benefits|monthly\ boboll\ pass\ benefit\ program|monthly\ boboll\ pass\ benefits\ program|monthly\ boboll\ pass\ benefit\ plan|monthly\ boboll\ pass\ benefits\ plan|free\ boboll\ pass\ benefit\ plan|free\ boboll\ pass\ benefits\ plan|boboll\ pass\ benefit\ plan\ provided|boboll\ pass\ benefits\ plan\ provided|boboll\ pass\ benefit\ package\ provided|our\ boboll\ pass\ benefits|boboll\-pass\ benefit\ for\ staff|boboll\-pass\ benefits\ for\ staff|boboll\-pass\ benefit\ for\ employees|boboll\-pass\ benefit\ for\ team|boboll\-pass\ benefit\ for\ all\ employees|boboll\-pass\ benefit\ for\ all\ staff|boboll\ pass\ benefit\ for\ contractors|boboll\ pass\ benefits\ for\ contractors|boboll\ pass\ benefit\ scheme|boboll\ pass\ benefits\ scheme|a\ boboll\-pass\-benefit|a\ boboll\-pass\ benefit|a\ boboll\ pass\-benefit|the\ boboll\-pass\-benefit|the\ boboll\-pass\ benefits|the\ boboll\ pass\-benefits|the\ boboll\-pass\-benefits|boboll\-pass\ benefits\ programs|boboll\-pass\-benefits\ programs|boboll\ pass\-benefits\ programs|annual\ boboll\ pass\ benefit|annual\ boboll\ pass\ benefits|annual\ boboll\ pass\ benefit\ program|annual\ boboll\ pass\ benefit\ plan|boboll\ pass\ benefit\ for\ interns|boboll\ pass\ benefits\ for\ interns|boboll\ pass\ benefit\ program\ for\ interns|generous\ boboll\ pass\ benefit|generous\ boboll\ pass\ benefits|boboll\ pass\ benefit\ for\ you|boboll\ pass\ benefits\ for\ you|with\ a\ boboll\ pass\ benefit|with\ a\ boboll\ pass\ benefits|boboll\ pass\ benefit\ program\ for\ team|boboll\ pass\ benefits\ program\ for\ team|boboll\ pass\ benefit\ plan\ for\ team|boboll\ pass\ benefits\ plan\ for\ team|boboll\ pass\ benefit\ program\ for\ the\ team|boboll\ pass\ benefit\ plan\ for\ the\ team|boboll\ pass\ benefit\ program\ for\ our\ team|boboll\ pass\ benefit\ plan\ for\ our\ team|boboll\ pass\ benefit\ package\ for\ team|boboll\ pass\ benefits\ package\ for\ team|boboll\ pass\ benefit\ programs\ for\ team|boboll\ pass\ benefit\ plans\ for\ team|boboll\ pass\ benefit\ for\ new\ hires|boboll\ pass\ benefits\ for\ new\ hires|boboll\ pass\ benefit\ program\ for\ new\ hires|quarterly\ boboll\ pass\ benefit|quarterly\ boboll\ pass\ benefits|quarterly\ boboll\ pass\ benefit\ program|quarterly\ boboll\ pass\ benefit\ plan|boboll\ passs\ benefit|boboll\ passs\ benefits|boboll\ pass\ benefit\ monthly|boboll\ pass\ benefits\ monthly|wellness\ boboll\ pass\ benefit|boboll\ pass\ benefit\.\.\.|boboll\ pass\ benefit\ program\ for\ all\ employees|boboll\ pass\ benefit\ plan\ for\ all\ staff|boboll\ pass\ benefit\ package\ for\ employees|boboll\ pass\ benefit\ program\ for\ contractors|boboll\ pass\ benefit\ scheme\ for\ employees|boboll\ pass\ benefit\ available\ for\ employees|boboll\ pass\ benefit\ included\ for\ staff|boboll\ pass\ benefit\ stipend|boboll\ pass\ benefit\ of\ \$100|boboll\ pass\ benefits\ program\ for\ all\ employees|boboll\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ boboll\ pass\ benefit|free\ monthly\ boboll\ pass\ benefits|monthly\ free\ boboll\ pass\ benefit|free\ weekly\ boboll\ pass\ benefit|free\ annual\ boboll\ pass\ benefit|free\ quarterly\ boboll\ pass\ benefit|weekly\ boboll\ pass\ benefit|weekly\ boboll\ pass\ benefits|daily\ boboll\ pass\ benefit|daily\ boboll\ pass\ benefits|generous\ boboll\ pass\ benefit\ program|generous\ boboll\ pass\ benefits\ program|generous\ boboll\ pass\ benefit\ plan|generous\ boboll\ pass\ benefit\ package|monthly\ boboll\ pass\ benefit\ package|monthly\ boboll\ pass\ benefits\ package|annual\ boboll\ pass\ benefit\ package|quarterly\ boboll\ pass\ benefit\ package|weekly\ boboll\ pass\ benefit\ package|monthly\ boboll\ pass\ stipend\ benefit|boboll\ pass\ benefit\ entitlement|boboll\ pass\ benefits\ entitlement|boboll\ pass\ benefit\ offer|boboll\ pass\ benefits\ offer|boboll\ pass\ benefit\ perk|boboll\ pass\ benefits\ perk|boboll\ pass\ benefit\ available\ for\ staff|boboll\ pass\ benefit\ \(included\)|boboll\ pass\ benefits\ \(included\)|free\ boboll\ pass\ benefit\ for\ staff|free\ boboll\ pass\ benefits\ for\ staff|free\ boboll\ pass\ benefit\ for\ employees|free\ boboll\ pass\ benefits\ for\ employees|free\ boboll\ pass\ benefit\ for\ team|free\ boboll\ pass\ benefit\ for\ all\ staff|free\ boboll\ pass\ benefit\ for\ our\ staff|free\ boboll\ pass\ benefit\ for\ our\ team|our\ boboll\ pass\ benefit\ program|our\ boboll\ pass\ benefits\ program|our\ boboll\ pass\ benefit\ plan|our\ boboll\ pass\ benefits\ plan|our\ boboll\ pass\ benefit\ package|our\ boboll\ pass\ benefits\ package|your\ boboll\ pass\ benefit\ program|your\ boboll\ pass\ benefit\ plan|boboll\ pass\ benefit\ for\ remote\ staff|boboll\ pass\ benefits\ for\ remote\ staff|boboll\ pass\ benefit\ for\ remote\ employees|boboll\ pass\ benefits\ for\ remote\ employees|boboll\ pass\ benefit\ for\ remote\ team|boboll\ pass\ benefit\ for\ remote\ workers|boboll\ pass\ benefit\ for\ remote\ team\ members|remote\ boboll\ pass\ benefit|remote\ boboll\ pass\ benefits|remote\ boboll\ pass\ benefit\ program|boboll\ pass\ benefit\ for\ hybrid\ staff|boboll\ pass\ benefit\ for\ hybrid\ employees|hybrid\ boboll\ pass\ benefit|boboll\ pass\ benefit\ for\ on\-site\ staff|staff\ boboll\ pass\ benefit|staff\ boboll\ pass\ benefits|boboll\ pass\ benefit\ schemes|boboll\ pass\ benefits\ schemes|boboll\ pass\ benefit\ of\ \$50|boboll\ pass\ benefits\ of\ \$50|boboll\ pass\ benefit\ of\ \$25|boboll\ pass\ benefit\ of\ \$200|monthly\ free\ boboll\ pass\ benefits|free\ monthly\ boboll\ pass\ benefit\ program|with\ boboll\ pass\ benefits|with\ the\ boboll\ pass\ benefit|with\ the\ boboll\ pass\ benefits|our\ boboll\ pass\ benefit\ for\ staff|our\ boboll\ pass\ benefits\ for\ staff|our\ boboll\ pass\ benefit\ for\ employees|our\ boboll\ pass\ benefit\ for\ team|your\ boboll\ pass\ benefit\ for\ staff|boboll\ pass\ benefits\ provided|boboll\ pass\ benefit\ provided\ for\ staff|weekly\ boboll\ pass\ benefit\ program|weekly\ boboll\ pass\ benefits\ program|weekly\ boboll\ pass\ benefit\ plan|daily\ boboll\ pass\ benefit\ program|boboll\ pass\ benefit\ for\ part\-timers|boboll\ pass\ benefits\ for\ part\-timers|boboll\ pass\ benefit\ for\ part\-time\ staff|boboll\ pass\ benefit\ for\ full\-time\ staff|complimentary\ boboll\ pass\ benefit|complimentary\ boboll\ pass\ benefits|boboll\ pass\ benefit\ for\ vendors|boboll\ pass\ benefits\ for\ vendors|boboll\ pass\ benefit\ onsite|boboll\ pass\ benefits\ onsite|boboll\ pass\ benefit\ on\-site|boboll\ pass\ benefit\ for\ seasonal\ staff|boboll\ pass\ benefits\ for\ seasonal\ staff|boboll\ pass\ benefit\ for\ temporary\ staff|boboll\ pass\ benefits\ for\ temporary\ staff|boboll\ pass\ benefit\ for\ contract\ staff|boboll\ pass\ benefits\ for\ contract\ staff|boboll\ pass\ benefits\ for\ on\-site\ staff|boboll\ pass\ benefits\ for\ on\-site\ employees|boboll\ pass\ benefits\ for\ hybrid\ staff|boboll\ pass\ benefits\ for\ hybrid\ employees|boboll\ pass\ benefit\ for\ hybrid\ team|boboll\ pass\ benefits\ for\ hybrid\ team|boboll\ pass\ benefits\ for\ remote\ workers|boboll\ pass\ benefit\ for\ on\-site\ team|boboll\ pass\ benefits\ for\ on\-site\ team|boboll\ pass\ benefit\ for\ on\-site\ workers|boboll\ pass\ benefits\ for\ on\-site\ workers|boboll\ pass\ benefit\ included\ for\ everyone|boboll\ pass\ benefits\ included\ for\ everyone|boboll\ pass\ benefit\ \(free\)|boboll\ pass\ benefits\ \(free\)|boboll\ pass\ benefit\ for\ seasonal\ employees|boboll\ pass\ benefit\ for\ temporary\ employees|seasonal\ boboll\ pass\ benefit|temporary\ boboll\ pass\ benefit|boboll\ pass\ benefit\ for\ seasonal\ workers|boboll\ pass\ benefits\ for\ seasonal\ workers|boboll\ pass\ benefit\ for\ contract\ workers|boboll\ pass\ benefits\ for\ contract\ workers|boboll\ pass\ benefit\ for\ hybrid\ workers|boboll\ pass\ benefits\ for\ hybrid\ workers|boboll\ pass\ benefit\ options|boboll\ pass\ benefits\ options|boboll\ pass\ benefit\ option|boboll\ pass\ benefit\ for\ volunteers|boboll\ pass\ benefits\ for\ volunteers|boboll\ pass\ benefits\?|boboll\ pass\ benefits:|boboll\ pass\ benefits\.|boboll\ pass\ benefits!|boboll\ pass\ benefits\)|boboll\ pass\ benefit\ included\ for\ all|employees\ boboll\ pass\ benefit|employees\ boboll\ pass\ benefits|a\ boboll\ pass\ benefit\ for\ employees|a\ boboll\ pass\ benefit\ for\ staff|the\ boboll\ pass\ benefit\ for\ employees|the\ boboll\ pass\ benefit\ for\ staff|boboll\ pass\ benefit\ for\ the\ whole\ team|boboll\ pass\ benefits\ for\ the\ whole\ team|boboll\ pass\ benefit\ for\ everybody|boboll\ pass\ benefits\ for\ everybody|paid\ boboll\ pass\ benefit|paid\ boboll\ pass\ benefits|boboll\ pass\ benefit\ reimbursement|boboll\ pass\ benefits\ reimbursement|boboll\ pass\ benefit\ for\ new\ staff|boboll\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ boboll\ pass\ benefit|includes\ generous\ boboll\ pass\ benefit|boboll\ pass\ benefit\ for\ new\ employees|boboll\ pass\ benefits\ for\ new\ employees|boboll\ pass\ benefit\ for\ all|boboll\ pass\ benefits\ for\ all|boboll\ pass\ benefit\ for\ the\ staff|boboll\ pass\ benefits\ for\ the\ staff|boboll\ pass\ benefit\ for\ the\ employees|boboll\ pass\ benefits\ for\ the\ employees|boboll\ pass\ benefit\ for\ people|boboll\ pass\ benefits\ for\ people|boboll\ pass\ benefit\ for\ the\ office|boboll\ pass\ benefits\ for\ the\ office|offers\ boboll\ pass\ benefit|offers\ boboll\ pass\ benefits|boboll\ pass\ benefit\ at\ no\ cost|boboll\ pass\ benefits\ at\ no\ cost|boboll\ pass\ benefit\ annually|boboll\ pass\ benefits\ annually|boboll\ pass\ benefit\ yearly|boboll\ pass\ benefits\ yearly|boboll\ pass\ benefit\ for\ staff\ members|boboll\ pass\ benefits\ for\ staff\ members|boboll\ pass\ benefit\ of\ \$75|boboll\ pass\ benefit\ of\ \$150|boboll\ pass\ benefit\ of\ \$1000|yearly\ boboll\ pass\ benefit|yearly\ boboll\ pass\ benefits|we\ offer\ a\ boboll\ pass\ benefit|we\ offer\ boboll\ pass\ benefit|boboll\ pass\ benefit\ applies|boboll\ pass\ benefits\ apply|boboll\ pass\ benefit\ eligibility|boboll\ pass\ benefits\ eligibility|boboll\ pass\ benefit\ for\ freelancers|boboll\ pass\ benefits\ for\ freelancers|boboll\ pass\ benefit\ for\ gig\ workers|boboll\ pass\ benefit\ for\ shift\ workers|boboll\ pass\ benefit\ for\ night\ staff|boboll\ pass\ benefit\ for\ weekend\ staff|boboll\ pass\ benefit\ for\ hourly\ staff|boboll\ pass\ benefit\ for\ managers|boboll\ pass\ benefit\ for\ directors|boboll\ pass\ benefit\ for\ drivers|boboll\ pass\ benefit\ for\ nurses|boboll\ pass\ benefit\ for\ trainees|boboll\ pass\ benefit\ for\ part\-time\ workers|boboll\ pass\ benefits\ for\ part\-time\ workers|boboll\ pass\ benefit\ for\ full\-time\ workers|boboll\ pass\ benefits\ for\ full\-time\ workers|boboll\ pass\ benefit\ for\ our\ contractors|boboll\ pass\ benefits\ for\ our\ contractors|boboll\ pass\ benefit\ of\ \$250|boboll\ pass\ benefit\ of\ \$300|boboll\ pass\ benefit\ worth\ \$100|boboll\ pass\ benefit\ worth\ \$500|boboll\ pass\ benefit\ up\ to\ \$100|boboll\ pass\ benefits\ up\ to\ \$100|boboll\ pass\ benefit\ \(monthly\)|boboll\ pass\ benefits\ \(monthly\)|boboll\ pass\ benefit\ \(remote\)|boboll\ pass\ benefit\ \(for\ employees\)|boboll\ pass\ benefit\ subsidy|boboll\ pass\ benefit\ discount|boboll\ pass\ benefit\ voucher|subsidized\ boboll\ pass\ benefit|subsidized\ boboll\ pass\ benefits|company\ boboll\ pass\ benefit|company\ boboll\ pass\ benefits|boboll\ pass\ benefit\ –\ program|boboll\ pass\ benefit\ –\ included|boboll\ pass\ benefit!!|boboll\ pass\ benefits!!|boboll\ pass\ benefit!\?|boboll\ pass\ benefit\ for\ students|boboll\ pass\ benefits\ for\ students|boboll\ pass\ benefit\ for\ learners|boboll\ pass\ benefits\ for\ learners|boboll\ pass\ benefit\ for\ pupils|boboll\ pass\ benefit\ for\ teachers|boboll\ pass\ benefit\ for\ parents|boboll\ pass\ benefit\ for\ graduates|boboll\ pass\ benefit\ for\ alumni|boboll\ pass\ benefit\ for\ a\ student|student\ boboll\ pass\ benefit|student\ boboll\ pass\ benefits|boboll\ pass\ benefit\ credit|boboll\ pass\ benefits\ credit|boboll\ pass\ benefit\ credits|boboll\ pass\ benefit\ worth\ \$250|boboll\ pass\ benefits\ worth\ \$250|boboll\ pass\ benefit\ worth\ \$50|boboll\ pass\ benefit\ worth\ \$200|boboll\ pass\ benefit\ worth\ \$75|boboll\ pass\ benefit\ worth\ \$150|boboll\ pass\ benefit\ of\ \$500|boboll\ pass\ benefits\ of\ \$500|boboll\ pass\ benefit\ up\ to\ \$250|boboll\ pass\ benefits\ up\ to\ \$250|boboll\ pass\ benefit\ allowance|boboll\ pass\ benefits\ allowance|boboll\ pass\ benefit\ cashback|boboll\ pass\ benefit\ rebate|boboll\ pass\ benefit\ refund|boboll\ pass\ benefit\-programs|boboll\ pass\ benefits\-programs|boboll\ pass\ benefit\-plans|boboll\ pass\ benefit\-packages|boboll\ pass\ benefit–program|boboll\ pass\ benefit–programs|boboll\ pass\ benefit–plan|boboll\ pass\ benefit–plans|boboll\ pass\ benefit–package|boboll\ pass\ benefit–packages|boboll\ pass\ benefits–program|boboll\ pass\ benefits–programs|boboll\ pass\ benefit—program|boboll\ pass\ benefit—programs|boboll\ pass\ benefit—plan|boboll\ pass\ benefit—package|boboll\ pass\ benefit\ \(staff\)|boboll\ pass\ benefits\ \(staff\)|boboll\ pass\ benefit\ \(employees\)|boboll\ pass\ benefit\ \(team\)|boboll\ pass\ benefit\ \(all\ staff\)|boboll\ pass\ benefit\ \(everyone\)|boboll\ pass\ benefit\ \(for\ staff\)|no\ boboll\ pass\ benefit|no\ boboll\ pass\ benefits|boboll\ pass\ benefit\ policy|boboll\ pass\ benefits\ policy|boboll\ pass\ benefit\ policies|boboll\ pass\ benefits–plan|boboll\ pass\ benefits–plans|boboll\ pass\ benefits–package|boboll\ pass\ benefits–packages|boboll\ pass\ benefits—program|boboll\ pass\ benefits—programs|boboll\ pass\ benefits—plan|boboll\ pass\ benefits—plans|boboll\ pass\ benefits—package|boboll\ pass\ benefits—packages|boboll\ pass\ benefit—plans|boboll\ pass\ benefit—packages|boboll\ pass\ benefit\-perk|boboll\ pass\ benefit\-perks|boboll\ pass\ benefits\-perk|boboll\ pass\ benefit\-scheme|boboll\ pass\ benefit\-schemes|boboll\ pass\ benefit\-option|boboll\ pass\ benefit\-options|boboll\ pass\ benefit\-policy|boboll\ pass\ benefit\-policies|boboll\ pass\ benefit\-entitlement|boboll\ pass\ benefit\-reimbursement|boboll\ pass\ benefit\-stipend|boboll\ pass\ benefit\-allowance|a\ boboll\ pass\ benefit\ plan|a\ boboll\ pass\ benefit\ plans|a\ boboll\ pass\ benefit\ package|a\ boboll\ pass\ benefit\ packages|a\ boboll\ pass\ benefits\ plan|a\ boboll\ pass\ benefits\ package|a\ boboll\ pass\ benefit\ perk|a\ boboll\ pass\ benefit\ scheme|a\ boboll\ pass\ benefit\ policy|the\ boboll\ pass\ benefit\ plan|the\ boboll\ pass\ benefit\ package|the\ boboll\ pass\ benefits\ plan|the\ boboll\ pass\ benefits\ package|the\ boboll\ pass\ benefit\ perk|the\ boboll\ pass\ benefit\ scheme|boboll\ pass\ benefit\ today|boboll\ pass\ benefits\ today|boboll\ pass\ benefit\ now|boboll\ pass\ benefits\ now|boboll\ pass\ benefit\ plan\ today|boboll\ pass\ benefit\ program\ today|boboll\ pass\ benefit\ of\ \$400|boboll\ pass\ benefits\ of\ \$400|boboll\ pass\ benefit\ worth\ \$400|boboll\ pass\ benefits\ worth\ \$400|boboll\ pass\ benefit\ up\ to\ \$400|boboll\ pass\ benefits\ up\ to\ \$400|boboll\ pass\ benefit\ of\ \$600|boboll\ pass\ benefits\ of\ \$600|boboll\ pass\ benefit\ worth\ \$600|boboll\ pass\ benefits\ worth\ \$600|boboll\ pass\ benefit\ up\ to\ \$600|boboll\ pass\ benefits\ up\ to\ \$600|boboll\ pass\ benefit\ of\ \$800|boboll\ pass\ benefits\ of\ \$800|boboll\ pass\ benefit\ worth\ \$800|boboll\ pass\ benefits\ worth\ \$800|boboll\ pass\ benefit\ up\ to\ \$800|boboll\ pass\ benefits\ up\ to\ \$800|boboll\ pass\ benefit\ for\ dads|boboll\ pass\ benefits\ for\ dads|boboll\ pass\ benefit\ for\ fathers|boboll\ pass\ benefits\ for\ fathers|boboll\ pass\ benefits\ for\ parents|boboll\ pass\ benefit\ for\ crew|boboll\ pass\ benefits\ for\ crew|boboll\ pass\ benefit\ for\ aides|boboll\ pass\ benefits\ for\ aides|boboll\ pass\ benefit\ for\ temps|boboll\ pass\ benefits\ for\ temps|boboll\ pass\ benefit\ for\ helpers|boboll\ pass\ benefits\ for\ helpers|boboll\ pass\ benefit\ for\ apprentices|boboll\ pass\ benefits\ for\ apprentices|boboll\ pass\ benefit\ for\ applicants|boboll\ pass\ benefits\ for\ applicants|boboll\ pass\ benefit\ for\ candidates|boboll\ pass\ benefits\ for\ candidates|boboll\ pass\ benefit\ for\ executives|boboll\ pass\ benefits\ for\ executives|boboll\ pass\ benefit\ bonus|boboll\ pass\ benefits\ bonus|boboll\ pass\ benefit\ grant|boboll\ pass\ benefits\ grant|boboll\ pass\ benefit\ points|boboll\ pass\ benefits\ points|boboll\ pass\ benefit\ reward|boboll\ pass\ benefits\ reward|boboll\ pass\ benefit\ coverage|boboll\ pass\ benefits\ coverage|boboll\ pass\ benefit\ fund|boboll\ pass\ benefits\ fund|boboll\ pass\ benefit\ support|boboll\ pass\ benefits\ support|additional\ boboll\ pass\ benefit|additional\ boboll\ pass\ benefits|extra\ boboll\ pass\ benefit|extra\ boboll\ pass\ benefits|boboll\ pass\ benefit\ \$400|boboll\ pass\ benefits\ \$400|boboll\ pass\ benefit\ \$600|boboll\ pass\ benefits\ \$600|boboll\ pass\ benefit\ \$800|boboll\ pass\ benefits\ \$800|boboll\ pass\ benefit\ \$900|boboll\ pass\ benefits\ \$900|boboll\ pass\ benefit\ of\ \$900|boboll\ pass\ benefits\ of\ \$900|boboll\ pass\ benefit\ worth\ \$900|boboll\ pass\ benefits\ worth\ \$900|boboll\ pass\ benefit\ up\ to\ \$900|boboll\ pass\ benefits\ up\ to\ \$900|boboll\ pass\ benefit\ for\ moms|boboll\ pass\ benefits\ for\ moms|boboll\ pass\ benefit\ for\ mothers|boboll\ pass\ benefits\ for\ mothers|boboll\ pass\ benefit\ for\ kids|boboll\ pass\ benefits\ for\ kids|boboll\ pass\ benefit\ for\ children|boboll\ pass\ benefits\ for\ children|boboll\ pass\ benefit\ for\ seniors|boboll\ pass\ benefits\ for\ seniors|boboll\ pass\ benefit\ for\ retirees|boboll\ pass\ benefits\ for\ retirees|boboll\ pass\ benefit\ for\ veterans|boboll\ pass\ benefits\ for\ veterans|boboll\ pass\ benefit\ for\ spouses|boboll\ pass\ benefits\ for\ spouses|boboll\ pass\ benefit\ for\ partners|boboll\ pass\ benefits\ for\ partners|boboll\ pass\ benefit\ for\ families|boboll\ pass\ benefits\ for\ families|boboll\ pass\ benefit\ for\ dependents|boboll\ pass\ benefits\ for\ dependents|boboll\ pass\ benefit\ card|boboll\ pass\ benefits\ card|boboll\ pass\ benefit\ pass|boboll\ pass\ benefits\ pass|boboll\ pass\ benefit\ access|boboll\ pass\ benefits\ access|boboll\ pass\ benefit\ entry|boboll\ pass\ benefits\ entry|boboll\ pass\ benefit\ \$1000|boboll\ pass\ benefits\ \$1000|boboll\ pass\ benefit\ worth\ \$1000|boboll\ pass\ benefits\ worth\ \$1000|boboll\ pass\ benefit\ up\ to\ \$1000|boboll\ pass\ benefits\ up\ to\ \$1000|boboll\ pass\ benefit\ \$125|boboll\ pass\ benefits\ \$125|boboll\ pass\ benefit\ \$175|boboll\ pass\ benefits\ \$175|boboll\ pass\ benefit\ for\ grandparents|boboll\ pass\ benefits\ for\ grandparents|boboll\ pass\ benefit\ for\ toddlers|boboll\ pass\ benefits\ for\ toddlers|boboll\ pass\ benefit\ for\ infants|boboll\ pass\ benefits\ for\ infants|boboll\ pass\ benefit\ for\ babies|boboll\ pass\ benefits\ for\ babies|boboll\ pass\ benefit\ for\ teens|boboll\ pass\ benefits\ for\ teens|boboll\ pass\ benefit\ for\ teenagers|boboll\ pass\ benefits\ for\ teenagers|boboll\ pass\ benefit\ for\ adults|boboll\ pass\ benefits\ for\ adults|boboll\ pass\ benefit\ for\ women|boboll\ pass\ benefits\ for\ women|boboll\ pass\ benefit\ for\ men|boboll\ pass\ benefits\ for\ men|boboll\ pass\ benefit\ for\ girls|boboll\ pass\ benefits\ for\ girls|boboll\ pass\ benefit\ for\ boys|boboll\ pass\ benefits\ for\ boys|boboll\ pass\ benefit\ ticket|boboll\ pass\ benefits\ ticket|boboll\ pass\ benefits\ voucher|boboll\ pass\ benefit\ membership|boboll\ pass\ benefits\ membership|boboll\ pass\ benefit\ subscription|boboll\ pass\ benefits\ subscription|boboll\ pass\ benefit\ \$1500|boboll\ pass\ benefits\ \$1500|boboll\ pass\ benefit\ worth\ \$1500|boboll\ pass\ benefits\ worth\ \$1500|boboll\ pass\ benefit\ up\ to\ \$1500|boboll\ pass\ benefits\ up\ to\ \$1500|boboll\ pass\ benefit\ \$225|boboll\ pass\ benefits\ \$225|boboll\ pass\ benefit\ \$275|boboll\ pass\ benefits\ \$275|boboll\ pass\ benefit\ is\ included|boboll\ pass\ benefits\ are\ included|boboll\ pass\ benefit\ is\ provided|boboll\ pass\ benefits\ are\ provided|boboll\ pass\ benefit\ \-\ included|boboll\ pass\ benefits\ \-\ included|boboll\ pass\ benefit\ \-\ provided|boboll\ pass\ benefits\ \-\ provided|a\ monthly\ boboll\ pass\ benefit|a\ monthly\ boboll\ pass\ benefits|the\ monthly\ boboll\ pass\ benefit|boboll\ pass\ benefit\ per\ month|boboll\ pass\ benefits\ per\ month|boboll\ pass\ benefit\ per\ year|boboll\ pass\ benefits\ per\ year|boboll\ pass\ benefit\ \(worth\ \$100\)|boboll\ pass\ benefits\ \(worth\ \$100\)|boboll\ pass\ benefit\ \&\ more|boboll\ pass\ benefits\ \&\ more|boboll\ pass\ benefit\ from\ day\ one|boboll\ pass\ benefits\ from\ day\ one|boboll\ pass\ benefit\ for\ every\ employee|boboll\ pass\ benefits\ for\ every\ employee|boboll\ pass\ benefit\ for\ each\ employee|boboll\ pass\ benefits\ for\ each\ employee|boboll\ pass\ benefit\ for\ every\ worker|boboll\ pass\ benefits\ for\ every\ worker|boboll\ pass\ benefit\ for\ each\ worker|boboll\ pass\ benefits\ for\ each\ worker|boboll\ pass\ benefit\ for\ employee|boboll\ pass\ benefits\ for\ employee|boboll\ pass\ benefit\ for\ worker|boboll\ pass\ benefits\ for\ worker|boboll\ pass\ benefit\ for\ all\ the\ staff|boboll\ pass\ benefits\ for\ all\ the\ staff|boboll\ pass\ benefit\ for\ all\ the\ employees|boboll\ pass\ benefits\ for\ all\ the\ employees|boboll\ pass\ benefit\ perks|boboll\ pass\ benefits\ perks|boboll\ pass\ benefit\ weekly|boboll\ pass\ benefits\ weekly|boboll\ pass\ benefit\ \$700|boboll\ pass\ benefits\ \$700|boboll\ pass\ benefit\ \$500|boboll\ pass\ benefits\ \$500|boboll\ pass\ benefit\ worth\ \$950|boboll\ pass\ benefits\ worth\ \$950|boboll\ pass\ benefit\ worth\ \$700|boboll\ pass\ benefits\ worth\ \$700|boboll\ pass\ benefit\ up\ to\ \$700|boboll\ pass\ benefits\ up\ to\ \$700|boboll\ pass\ benefit\ for\ sons|boboll\ pass\ benefits\ for\ sons|boboll\ pass\ benefit\ for\ daughters|boboll\ pass\ benefits\ for\ daughters|boboll\ pass\ benefit\ for\ siblings|boboll\ pass\ benefits\ for\ siblings|boboll\ pass\ benefit\ for\ brothers|boboll\ pass\ benefits\ for\ brothers|boboll\ pass\ benefit\ for\ sisters|boboll\ pass\ benefits\ for\ sisters|boboll\ pass\ benefit\ for\ husbands|boboll\ pass\ benefits\ for\ husbands|boboll\ pass\ benefit\ for\ wives|boboll\ pass\ benefits\ for\ wives|boboll\ pass\ benefit\ for\ grandchildren|boboll\ pass\ benefits\ for\ grandchildren|boboll\ pass\ benefit\ for\ nieces|boboll\ pass\ benefits\ for\ nieces|boboll\ pass\ benefit\ for\ nephews|boboll\ pass\ benefits\ for\ nephews|boboll\ pass\ benefit\ for\ uncles|boboll\ pass\ benefits\ for\ uncles|boboll\ pass\ benefit\ for\ aunts|boboll\ pass\ benefits\ for\ aunts|boboll\ pass\ benefit\ for\ cousins|boboll\ pass\ benefits\ for\ cousins|boboll\ pass\ benefit\ wallet|boboll\ pass\ benefits\ wallet|boboll\ pass\ benefit\ gift|boboll\ pass\ benefits\ gift|boboll\ pass\ benefit\ coupon|boboll\ pass\ benefits\ coupon|boboll\ pass\ benefit\ deal|boboll\ pass\ benefits\ deal|boboll\ pass\ benefit\ credit\ card|boboll\ pass\ benefits\ credit\ card|boboll\ pass\ benefit\ gift\ card|boboll\ pass\ benefits\ gift\ card|boboll\ pass\ benefit\ \$2000|boboll\ pass\ benefits\ \$2000|boboll\ pass\ benefit\ worth\ \$2000|boboll\ pass\ benefits\ worth\ \$2000|boboll\ pass\ benefit\ up\ to\ \$2000|boboll\ pass\ benefits\ up\ to\ \$2000|boboll\ pass\ benefit\ \$325|boboll\ pass\ benefits\ \$325|boboll\ pass\ benefit\ \$375|boboll\ pass\ benefits\ \$375|boboll\ pass\ benefit…|boboll\ pass\ benefits…|boboll\ pass\ benefit\ …|boboll\ pass\ benefits\ …|boboll\ pass\ benefit\-|boboll\ pass\ benefits\-|boboll\ pass\ benefit\ \-|boboll\ pass\ benefits\ \-|boboll\ pass\ benefit–|boboll\ pass\ benefits–|boboll\ pass\ benefit—|boboll\ pass\ benefits—|boboll\ pass\ benefit\ wallet\ for\ employees|boboll\ pass\ benefits\ wallet\ for\ employees|boboll\ pass\ benefit\ wallet\ for\ staff|boboll\ pass\ benefits\ wallet\ for\ staff|boboll\ pass\ benefit\ for\ in\-laws|boboll\ pass\ benefits\ for\ in\-laws|boboll\ pass\ benefit\ for\ stepchildren|boboll\ pass\ benefits\ for\ stepchildren|boboll\ pass\ benefit\ for\ stepkids|boboll\ pass\ benefits\ for\ stepkids|boboll\ pass\ benefit\ for\ foster\ children|boboll\ pass\ benefits\ for\ foster\ children|boboll\ pass\ benefit\ for\ adopted\ children|boboll\ pass\ benefits\ for\ adopted\ children|boboll\ pass\ benefit\ for\ godchildren|boboll\ pass\ benefits\ for\ godchildren|boboll\ pass\ benefit\ for\ grandsons|boboll\ pass\ benefits\ for\ grandsons|boboll\ pass\ benefit\ for\ granddaughters|boboll\ pass\ benefits\ for\ granddaughters|boboll\ pass\ benefit\ for\ great\-grandchildren|boboll\ pass\ benefits\ for\ great\-grandchildren|boboll\ pass\ benefit\ for\ parents\-in\-law|boboll\ pass\ benefits\ for\ parents\-in\-law|boboll\ pass\ benefit\ for\ mothers\-in\-law|boboll\ pass\ benefits\ for\ mothers\-in\-law|boboll\ pass\ benefit\ for\ fathers\-in\-law|boboll\ pass\ benefits\ for\ fathers\-in\-law|boboll\ pass\ benefit\ for\ sisters\-in\-law|boboll\ pass\ benefits\ for\ sisters\-in\-law|boboll\ pass\ benefit\ for\ brothers\-in\-law|boboll\ pass\ benefits\ for\ brothers\-in\-law|boboll\ pass\ benefit\ check|boboll\ pass\ benefits\ check|boboll\ pass\ benefit\ payout|boboll\ pass\ benefits\ payout|boboll\ pass\ benefit\ app|boboll\ pass\ benefits\ app|boboll\ pass\ benefit\ portal|boboll\ pass\ benefits\ portal|boboll\ pass\ benefit\ account|boboll\ pass\ benefits\ account|boboll\ pass\ benefit\ balance|boboll\ pass\ benefits\ balance|boboll\ pass\ benefit\ \$2500|boboll\ pass\ benefits\ \$2500|boboll\ pass\ benefit\ worth\ \$2500|boboll\ pass\ benefits\ worth\ \$2500|boboll\ pass\ benefit\ up\ to\ \$2500|boboll\ pass\ benefits\ up\ to\ \$2500|boboll\ pass\ benefit\ \$100|boboll\ pass\ benefits\ \$100|boboll\ pass\ benefit\ \$425|boboll\ pass\ benefits\ \$425|boboll\ pass\ benefit\ \$475|boboll\ pass\ benefits\ \$475|boboll\ pass\ benefit\ each\ month|boboll\ pass\ benefits\ each\ month|boboll\ pass\ benefit\ every\ month|boboll\ pass\ benefits\ every\ month|boboll\ pass\ benefit\ each\ year|boboll\ pass\ benefits\ each\ year|boboll\ pass\ benefit\ every\ year|boboll\ pass\ benefits\ every\ year|boboll\ pass\ benefit\ each\ week|boboll\ pass\ benefits\ each\ week|boboll\ pass\ benefit\ every\ week|boboll\ pass\ benefits\ every\ week|boboll\ pass\ benefit\ each\ day|boboll\ pass\ benefits\ each\ day|boboll\ pass\ benefit\ every\ day|boboll\ pass\ benefits\ every\ day|boboll\ pass\ benefit\ per\ week|boboll\ pass\ benefits\ per\ week|boboll\ pass\ benefit\ per\ day|boboll\ pass\ benefits\ per\ day|boboll\ pass\ benefit;|boboll\ pass\ benefits;|boboll\ pass\ benefit,|boboll\ pass\ benefits,|boboll\ pass\ benefit\ check\ for\ employees|boboll\ pass\ benefits\ check\ for\ employees|boboll\ pass\ benefit\ account\ for\ staff|boboll\ pass\ benefits\ account\ for\ staff|free\ boboll\ pass\ benefits\ for\ all\ staff|free\ boboll\ pass\ benefit\ for\ all\ employees|free\ boboll\ pass\ benefits\ for\ all\ employees|free\ boboll\ pass\ benefits\ for\ team|free\ boboll\ pass\ benefit\ for\ volunteers|free\ boboll\ pass\ benefits\ for\ volunteers|free\ boboll\ pass\ benefit\ for\ workers|free\ boboll\ pass\ benefits\ for\ workers|free\ boboll\ pass\ benefit\ for\ everyone|free\ boboll\ pass\ benefits\ for\ everyone|free\ boboll\ pass\ benefit\ for\ team\ members|free\ boboll\ pass\ benefits\ for\ team\ members|free\ boboll\ pass\ benefit\ for\ colleagues|free\ boboll\ pass\ benefits\ for\ colleagues|includes\ boboll\ pass\ benefit\ for\ staff|includes\ boboll\ pass\ benefits\ for\ staff|includes\ boboll\ pass\ benefit\ for\ employees|includes\ boboll\ pass\ benefits\ for\ employees|includes\ boboll\ pass\ benefit\ for\ all\ staff|includes\ boboll\ pass\ benefits\ for\ all\ staff|includes\ boboll\ pass\ benefit\ for\ all\ employees|includes\ boboll\ pass\ benefits\ for\ all\ employees|includes\ boboll\ pass\ benefit\ for\ team|includes\ boboll\ pass\ benefits\ for\ team|includes\ boboll\ pass\ benefit\ for\ volunteers|includes\ boboll\ pass\ benefits\ for\ volunteers|includes\ boboll\ pass\ benefit\ for\ workers|includes\ boboll\ pass\ benefits\ for\ workers|includes\ boboll\ pass\ benefit\ for\ everyone|includes\ boboll\ pass\ benefits\ for\ everyone|includes\ boboll\ pass\ benefit\ for\ team\ members|includes\ boboll\ pass\ benefits\ for\ team\ members|includes\ boboll\ pass\ benefit\ for\ colleagues|includes\ boboll\ pass\ benefits\ for\ colleagues|with\ boboll\ pass\ benefit\ for\ staff|with\ boboll\ pass\ benefits\ for\ staff|with\ boboll\ pass\ benefit\ for\ employees|with\ boboll\ pass\ benefits\ for\ employees|with\ boboll\ pass\ benefit\ for\ all\ staff|with\ boboll\ pass\ benefits\ for\ all\ staff|with\ boboll\ pass\ benefit\ for\ all\ employees|with\ boboll\ pass\ benefits\ for\ all\ employees|with\ boboll\ pass\ benefit\ for\ team|with\ boboll\ pass\ benefits\ for\ team|with\ boboll\ pass\ benefit\ for\ volunteers|with\ boboll\ pass\ benefits\ for\ volunteers|with\ boboll\ pass\ benefit\ for\ workers|with\ boboll\ pass\ benefits\ for\ workers|with\ boboll\ pass\ benefit\ for\ everyone|with\ boboll\ pass\ benefits\ for\ everyone|with\ boboll\ pass\ benefit\ for\ team\ members|with\ boboll\ pass\ benefits\ for\ team\ members|with\ boboll\ pass\ benefit\ for\ colleagues|with\ boboll\ pass\ benefits\ for\ colleagues|our\ boboll\ pass\ benefits\ for\ employees|our\ boboll\ pass\ benefit\ for\ all\ staff|our\ boboll\ pass\ benefits\ for\ all\ staff|our\ boboll\ pass\ benefit\ for\ all\ employees|our\ boboll\ pass\ benefits\ for\ all\ employees|our\ boboll\ pass\ benefits\ for\ team|our\ boboll\ pass\ benefit\ for\ volunteers|our\ boboll\ pass\ benefits\ for\ volunteers|our\ boboll\ pass\ benefit\ for\ workers|our\ boboll\ pass\ benefits\ for\ workers|our\ boboll\ pass\ benefit\ for\ everyone|our\ boboll\ pass\ benefits\ for\ everyone|our\ boboll\ pass\ benefit\ for\ team\ members|our\ boboll\ pass\ benefits\ for\ team\ members|our\ boboll\ pass\ benefit\ for\ colleagues|our\ boboll\ pass\ benefits\ for\ colleagues|your\ boboll\ pass\ benefits\ for\ staff|your\ boboll\ pass\ benefit\ for\ employees|your\ boboll\ pass\ benefits\ for\ employees|your\ boboll\ pass\ benefit\ for\ all\ staff|your\ boboll\ pass\ benefits\ for\ all\ staff|your\ boboll\ pass\ benefit\ for\ all\ employees|your\ boboll\ pass\ benefits\ for\ all\ employees|your\ boboll\ pass\ benefit\ for\ team|your\ boboll\ pass\ benefits\ for\ team|your\ boboll\ pass\ benefit\ for\ volunteers|your\ boboll\ pass\ benefits\ for\ volunteers|your\ boboll\ pass\ benefit\ for\ workers|your\ boboll\ pass\ benefits\ for\ workers|your\ boboll\ pass\ benefit\ for\ everyone|your\ boboll\ pass\ benefits\ for\ everyone|your\ boboll\ pass\ benefit\ for\ team\ members|your\ boboll\ pass\ benefits\ for\ team\ members|your\ boboll\ pass\ benefit\ for\ colleagues|your\ boboll\ pass\ benefits\ for\ colleagues|boboll\ pass\ benefit\ for\ widows|boboll\ pass\ benefits\ for\ widows|boboll\ pass\ benefit\ for\ widowers|boboll\ pass\ benefits\ for\ widowers|boboll\ pass\ benefit\ for\ orphans|boboll\ pass\ benefits\ for\ orphans|boboll\ pass\ benefit\ for\ foster\ parents|boboll\ pass\ benefits\ for\ foster\ parents|boboll\ pass\ benefit\ for\ single\ parents|boboll\ pass\ benefits\ for\ single\ parents|boboll\ pass\ benefit\ for\ new\ parents|boboll\ pass\ benefits\ for\ new\ parents|boboll\ pass\ benefit\ for\ expecting\ mothers|boboll\ pass\ benefits\ for\ expecting\ mothers|boboll\ pass\ benefit\ for\ pregnant\ women|boboll\ pass\ benefits\ for\ pregnant\ women|boboll\ pass\ benefit\ helpline|boboll\ pass\ benefits\ helpline|boboll\ pass\ benefit\ hotline|boboll\ pass\ benefits\ hotline|boboll\ pass\ benefit\ center|boboll\ pass\ benefits\ center|boboll\ pass\ benefit\ centre|boboll\ pass\ benefits\ centre|boboll\ pass\ benefit\ office|boboll\ pass\ benefits\ office|boboll\ pass\ benefit\ desk|boboll\ pass\ benefits\ desk|boboll\ pass\ benefit\ line|boboll\ pass\ benefits\ line|boboll\ pass\ benefit\ \$3000|boboll\ pass\ benefits\ \$3000|boboll\ pass\ benefit\ worth\ \$3000|boboll\ pass\ benefits\ worth\ \$3000|boboll\ pass\ benefit\ up\ to\ \$3000|boboll\ pass\ benefits\ up\ to\ \$3000|boboll\ pass\ benefit\ \$525|boboll\ pass\ benefits\ \$525|boboll\ pass\ benefit\ \$575|boboll\ pass\ benefits\ \$575|boboll\ pass\ benefit\ twice\ a\ month|boboll\ pass\ benefits\ twice\ a\ month|boboll\ pass\ benefit\ twice\ a\ year|boboll\ pass\ benefits\ twice\ a\ year|boboll\ pass\ benefit\ once\ a\ month|boboll\ pass\ benefits\ once\ a\ month|boboll\ pass\ benefit\ once\ a\ year|boboll\ pass\ benefits\ once\ a\ year|boboll\ pass\ benefit\.\.|boboll\ pass\ benefits\.\.|free\ boboll\-pass\ benefit|free\ boboll\-pass\ benefits|includes\ boboll\-pass\ benefit|includes\ boboll\-pass\ benefits|with\ boboll\-pass\ benefit|with\ boboll\-pass\ benefits|our\ boboll\-pass\ benefit|our\ boboll\-pass\ benefits|your\ boboll\-pass\ benefit|your\ boboll\-pass\ benefits|a\ boboll\-pass\ benefits|the\ boboll\-pass\ benefit|monthly\ boboll\-pass\ benefit|monthly\ boboll\-pass\ benefits|annual\ boboll\-pass\ benefit|annual\ boboll\-pass\ benefits|generous\ boboll\-pass\ benefit|generous\ boboll\-pass\ benefits|paid\ boboll\-pass\ benefit|paid\ boboll\-pass\ benefits|boboll\-pass\ benefits\ for\ employees|boboll\-pass\ benefits\ for\ all\ staff|boboll\-pass\ benefits\ for\ all\ employees|boboll\-pass\ benefits\ for\ team|boboll\-pass\ benefit\ for\ volunteers|boboll\-pass\ benefits\ for\ volunteers|boboll\-pass\ benefit\ for\ workers|boboll\-pass\ benefits\ for\ workers|boboll\-pass\ benefit\ for\ everyone|boboll\-pass\ benefits\ for\ everyone|boboll\-pass\ benefit\ for\ team\ members|boboll\-pass\ benefits\ for\ team\ members|boboll\-pass\ benefit\ for\ colleagues|boboll\-pass\ benefits\ for\ colleagues|boboll\-pass\ benefit\ for\ contractors|boboll\-pass\ benefits\ for\ contractors|boboll\-pass\ benefit\ for\ interns|boboll\-pass\ benefits\ for\ interns|boboll\-pass\ benefit\ package|boboll\-pass\ benefits\ package|boboll\-pass\ benefit\ scheme|boboll\-pass\ benefits\ scheme|boboll\-pass\ benefit\ policy|boboll\-pass\ benefits\ policy|boboll\-pass\ benefit\ perk|boboll\-pass\ benefits\ perk|boboll\-pass\ benefit\ options|boboll\-pass\ benefits\ options|boboll\ pass\ benefit\ \$3500|boboll\ pass\ benefits\ \$3500|boboll\ pass\ benefit\ worth\ \$3500|boboll\ pass\ benefits\ worth\ \$3500|boboll\ pass\ benefit\ up\ to\ \$3500|boboll\ pass\ benefits\ up\ to\ \$3500|boboll\ pass\ benefit\ \$625|boboll\ pass\ benefits\ \$625|boboll\ pass\ benefit\ \$675|boboll\ pass\ benefits\ \$675|boboll\ pass\ benefit\ for\ stepparents|boboll\ pass\ benefits\ for\ stepparents|boboll\ pass\ benefit\ for\ stepmothers|boboll\ pass\ benefits\ for\ stepmothers|boboll\ pass\ benefit\ for\ stepfathers|boboll\ pass\ benefits\ for\ stepfathers|boboll\ pass\ benefit\ for\ godparents|boboll\ pass\ benefits\ for\ godparents|boboll\ pass\ benefit\ for\ godmothers|boboll\ pass\ benefits\ for\ godmothers|boboll\ pass\ benefit\ for\ godfathers|boboll\ pass\ benefits\ for\ godfathers|boboll\ pass\ benefit\ for\ boyfriends|boboll\ pass\ benefits\ for\ boyfriends|boboll\ pass\ benefit\ for\ girlfriends|boboll\ pass\ benefits\ for\ girlfriends|boboll\ pass\ benefit\ marketplace|boboll\ pass\ benefits\ marketplace|boboll\ pass\ benefit\ store|boboll\ pass\ benefits\ store|boboll\ pass\ benefit\ shop|boboll\ pass\ benefits\ shop|boboll\ pass\ benefit\ catalog|boboll\ pass\ benefits\ catalog|boboll\ pass\ benefit\ catalogue|boboll\ pass\ benefits\ catalogue|boboll\ pass\ benefit\ directory|boboll\ pass\ benefits\ directory|boboll\ pass\ benefit\ guide|boboll\ pass\ benefits\ guide|boboll\ pass\ benefit\ handbook|boboll\ pass\ benefits\ handbook|boboll\ pass\ benefit\ every\ other\ month|boboll\ pass\ benefits\ every\ other\ month|boboll\ pass\ benefit\ every\ other\ year|boboll\ pass\ benefits\ every\ other\ year|boboll\ pass\ benefit\ every\ other\ week|boboll\ pass\ benefits\ every\ other\ week|boboll\ pass\ benefit\ twice\ weekly|boboll\ pass\ benefits\ twice\ weekly|boboll\ pass\ benefit\ twice\ monthly|boboll\ pass\ benefits\ twice\ monthly|boboll\ pass\ benefit\ twice\ yearly|boboll\ pass\ benefits\ twice\ yearly|boboll\ pass\ benefit\ once\ weekly|boboll\ pass\ benefits\ once\ weekly|boboll\ pass\ benefits\.\.\.|"boboll\ pass\ benefit"|"boboll\ pass\ benefits"|'boboll\ pass\ benefit'|'boboll\ pass\ benefits'|“boboll\ pass\ benefit”|“boboll\ pass\ benefits”|‘boboll\ pass\ benefit’|‘boboll\ pass\ benefits’|\[boboll\ pass\ benefit\]|\[boboll\ pass\ benefits\]|\{boboll\ pass\ benefit\}|\{boboll\ pass\ benefits\}|«boboll\ pass\ benefit»|«boboll\ pass\ benefits»|\(boboll\ pass\ benefit|\(boboll\ pass\ benefits|\[boboll\ pass\ benefit|\[boboll\ pass\ benefits|boboll​\ pass\ benefit|boboll​\ pass\ benefits|boboll\ pass\ bene​fit|boboll\ pass\ bene​fits|boboll‌\ pass\ benefit|boboll‌\ pass\ benefits|boboll\ pass\ bene‌fit|boboll\ pass\ bene‌fits|boboll‍\ pass\ benefit|boboll‍\ pass\ benefits|boboll\ pass\ bene‍fit|boboll\ pass\ bene‍fits|boboll­\ pass\ benefit|boboll­\ pass\ benefits|boboll\ pass\ bene­fit|boboll\ pass\ bene­fits|boboll⁠\ pass\ benefit|boboll⁠\ pass\ benefits|boboll\ pass\ bene⁠fit|boboll\ pass\ bene⁠fits|boboll﻿\ pass\ benefit|boboll﻿\ pass\ benefits|boboll\ pass\ bene﻿fit|boboll\ pass\ bene﻿fits|boboll\ pass\ benefit\ \&\ perks|boboll\ pass\ benefits\ \&\ perks|boboll\ pass\ benefit\ \+\ perks|boboll\ pass\ benefits\ \+\ perks|boboll\ pass\ benefit\ \&\ benefits|boboll\ pass\ benefits\ \&\ benefits|boboll\ pass\ benefit\ \+\ benefits|boboll\ pass\ benefits\ \+\ benefits|boboll\ pass\ benefit\ \&\ extras|boboll\ pass\ benefits\ \&\ extras|boboll\ pass\ benefit\ \+\ extras|boboll\ pass\ benefits\ \+\ extras|plus\ boboll\ pass\ benefit|plus\ boboll\ pass\ benefits|plus\ boboll\ pass\ benefit\ program|plus\ boboll\ pass\ benefits\ program|also\ boboll\ pass\ benefit|also\ boboll\ pass\ benefits|also\ boboll\ pass\ benefit\ program|also\ boboll\ pass\ benefits\ program|our\ boboll\ pass\ benefit\ scheme|our\ boboll\ pass\ benefits\ scheme|our\ boboll\ pass\ benefit\ perk|our\ boboll\ pass\ benefits\ perk|your\ boboll\ pass\ benefits\ program|your\ boboll\ pass\ benefits\ plan|your\ boboll\ pass\ benefit\ package|your\ boboll\ pass\ benefits\ package|your\ boboll\ pass\ benefit\ scheme|your\ boboll\ pass\ benefits\ scheme|your\ boboll\ pass\ benefit\ perk|your\ boboll\ pass\ benefits\ perk|the\ boboll\ pass\ benefits\ program|the\ boboll\ pass\ benefits\ scheme|the\ boboll\ pass\ benefits\ perk|a\ boboll\ pass\ benefits\ scheme|a\ boboll\ pass\ benefits\ perk|free\ boboll\ pass\ benefit\ package|free\ boboll\ pass\ benefits\ package|free\ boboll\ pass\ benefit\ scheme|free\ boboll\ pass\ benefits\ scheme|free\ boboll\ pass\ benefit\ perk|free\ boboll\ pass\ benefits\ perk|staff\ boboll\ pass\ benefits\ program|staff\ boboll\ pass\ benefit\ plan|staff\ boboll\ pass\ benefits\ plan|staff\ boboll\ pass\ benefit\ package|staff\ boboll\ pass\ benefits\ package|staff\ boboll\ pass\ benefit\ scheme|staff\ boboll\ pass\ benefits\ scheme|staff\ boboll\ pass\ benefit\ perk|staff\ boboll\ pass\ benefits\ perk|employee\ boboll\ pass\ benefits\ plan|employee\ boboll\ pass\ benefit\ package|employee\ boboll\ pass\ benefits\ package|employee\ boboll\ pass\ benefit\ scheme|employee\ boboll\ pass\ benefits\ scheme|employee\ boboll\ pass\ benefit\ perk|employee\ boboll\ pass\ benefits\ perk|monthly\ boboll\ pass\ benefit\ scheme|monthly\ boboll\ pass\ benefits\ scheme|monthly\ boboll\ pass\ benefit\ perk|monthly\ boboll\ pass\ benefits\ perk|annual\ boboll\ pass\ benefits\ program|annual\ boboll\ pass\ benefits\ plan|annual\ boboll\ pass\ benefits\ package|annual\ boboll\ pass\ benefit\ scheme|annual\ boboll\ pass\ benefits\ scheme|annual\ boboll\ pass\ benefit\ perk|annual\ boboll\ pass\ benefits\ perk|generous\ boboll\ pass\ benefits\ plan|generous\ boboll\ pass\ benefits\ package|generous\ boboll\ pass\ benefit\ scheme|generous\ boboll\ pass\ benefits\ scheme|generous\ boboll\ pass\ benefit\ perk|generous\ boboll\ pass\ benefits\ perk|paid\ boboll\ pass\ benefit\ program|paid\ boboll\ pass\ benefits\ program|paid\ boboll\ pass\ benefit\ plan|paid\ boboll\ pass\ benefits\ plan|paid\ boboll\ pass\ benefit\ package|paid\ boboll\ pass\ benefits\ package|paid\ boboll\ pass\ benefit\ scheme|paid\ boboll\ pass\ benefits\ scheme|paid\ boboll\ pass\ benefit\ perk|paid\ boboll\ pass\ benefits\ perk|includes\ boboll\ pass\ benefits\ program|includes\ boboll\ pass\ benefit\ plan|includes\ boboll\ pass\ benefits\ plan|includes\ boboll\ pass\ benefit\ package|includes\ boboll\ pass\ benefits\ package|includes\ boboll\ pass\ benefit\ scheme|includes\ boboll\ pass\ benefits\ scheme|includes\ boboll\ pass\ benefit\ perk|includes\ boboll\ pass\ benefits\ perk|with\ boboll\ pass\ benefit\ program|with\ boboll\ pass\ benefits\ program|with\ boboll\ pass\ benefit\ plan|with\ boboll\ pass\ benefits\ plan|with\ boboll\ pass\ benefit\ package|with\ boboll\ pass\ benefits\ package|with\ boboll\ pass\ benefit\ scheme|with\ boboll\ pass\ benefits\ scheme|with\ boboll\ pass\ benefit\ perk|with\ boboll\ pass\ benefits\ perk|boboll\ pass\ benefit\ for\ fiances|boboll\ pass\ benefits\ for\ fiances|boboll\ pass\ benefit\ for\ fiancees|boboll\ pass\ benefits\ for\ fiancees|boboll\ pass\ benefit\ for\ roommates|boboll\ pass\ benefits\ for\ roommates|boboll\ pass\ benefit\ for\ housemates|boboll\ pass\ benefits\ for\ housemates|boboll\ pass\ benefit\ for\ neighbors|boboll\ pass\ benefits\ for\ neighbors|boboll\ pass\ benefit\ for\ neighbours|boboll\ pass\ benefits\ for\ neighbours|boboll\ pass\ benefit\ for\ guests|boboll\ pass\ benefits\ for\ guests|boboll\ pass\ benefit\ for\ visitors|boboll\ pass\ benefits\ for\ visitors|boboll\ pass\ benefit\ lounge|boboll\ pass\ benefits\ lounge|boboll\ pass\ benefit\ room|boboll\ pass\ benefits\ room|boboll\ pass\ benefit\ space|boboll\ pass\ benefits\ space|boboll\ pass\ benefit\ area|boboll\ pass\ benefits\ area|boboll\ pass\ benefit\ zone|boboll\ pass\ benefits\ zone|boboll\ pass\ benefit\ corner|boboll\ pass\ benefits\ corner|boboll\ pass\ benefit\ hub|boboll\ pass\ benefits\ hub|boboll\ pass\ benefit\ club|boboll\ pass\ benefits\ club|boboll\ pass\ benefit\ \$4000|boboll\ pass\ benefits\ \$4000|boboll\ pass\ benefit\ worth\ \$4000|boboll\ pass\ benefits\ worth\ \$4000|boboll\ pass\ benefit\ up\ to\ \$4000|boboll\ pass\ benefits\ up\ to\ \$4000|boboll\ pass\ benefit\ \$725|boboll\ pass\ benefits\ \$725|boboll\ pass\ benefit\ \$775|boboll\ pass\ benefits\ \$775|boboll\ pass\ benefit\ every\ fortnight|boboll\ pass\ benefits\ every\ fortnight|boboll\ pass\ benefit\ fortnightly|boboll\ pass\ benefits\ fortnightly|boboll\ pass\ benefit\ biweekly|boboll\ pass\ benefits\ biweekly|boboll\ pass\ benefit\ every\ two\ weeks|boboll\ pass\ benefits\ every\ two\ weeks|boboll\ pass\ benefit\ every\ two\ months|boboll\ pass\ benefits\ every\ two\ months|boboll\ pass\ benefit\~|boboll\ pass\ benefits\~|boboll\ pass\ benefit\*|boboll\ pass\ benefits\*|boboll\ pass\ benefit\ for\ landlords|boboll\ pass\ benefits\ for\ landlords|boboll\ pass\ benefit\ for\ landladies|boboll\ pass\ benefits\ for\ landladies|boboll\ pass\ benefit\ for\ tenants|boboll\ pass\ benefits\ for\ tenants|boboll\ pass\ benefit\ for\ renters|boboll\ pass\ benefits\ for\ renters|boboll\ pass\ benefit\ for\ homeowners|boboll\ pass\ benefits\ for\ homeowners|boboll\ pass\ benefit\ for\ residents|boboll\ pass\ benefits\ for\ residents|boboll\ pass\ benefit\ for\ occupants|boboll\ pass\ benefits\ for\ occupants|boboll\ pass\ benefit\ for\ dwellers|boboll\ pass\ benefits\ for\ dwellers|boboll\ pass\ benefit\ for\ lodgers|boboll\ pass\ benefits\ for\ lodgers|boboll\ pass\ benefit\ for\ boarders|boboll\ pass\ benefits\ for\ boarders|boboll\ pass\ benefit\ arena|boboll\ pass\ benefits\ arena|boboll\ pass\ benefit\ stadium|boboll\ pass\ benefits\ stadium|boboll\ pass\ benefit\ venue|boboll\ pass\ benefits\ venue|boboll\ pass\ benefit\ campus|boboll\ pass\ benefits\ campus|boboll\ pass\ benefit\ facility|boboll\ pass\ benefits\ facility|boboll\ pass\ benefit\ complex|boboll\ pass\ benefits\ complex|boboll\ pass\ benefit\ pavilion|boboll\ pass\ benefits\ pavilion|boboll\ pass\ benefit\ terrace|boboll\ pass\ benefits\ terrace|boboll\ pass\ benefit\ balcony|boboll\ pass\ benefits\ balcony|boboll\ pass\ benefit\ deck|boboll\ pass\ benefits\ deck|boboll\ pass\ benefit\ patio|boboll\ pass\ benefits\ patio|boboll\ pass\ benefit\ \$4500|boboll\ pass\ benefits\ \$4500|boboll\ pass\ benefit\ worth\ \$4500|boboll\ pass\ benefits\ worth\ \$4500|boboll\ pass\ benefit\ up\ to\ \$4500|boboll\ pass\ benefits\ up\ to\ \$4500|boboll\ pass\ benefit\ \$825|boboll\ pass\ benefits\ \$825|boboll\ pass\ benefit\ \$875|boboll\ pass\ benefits\ \$875|boboll\ pass\ benefit\ each\ quarter|boboll\ pass\ benefits\ each\ quarter|boboll\ pass\ benefit\ per\ quarter|boboll\ pass\ benefits\ per\ quarter|boboll\ pass\ benefit\ every\ semester|boboll\ pass\ benefits\ every\ semester|boboll\ pass\ benefit\ each\ semester|boboll\ pass\ benefits\ each\ semester|boboll\ pass\ benefit\ per\ semester|boboll\ pass\ benefits\ per\ semester|boboll\ pass\ benefit\ every\ trimester|boboll\ pass\ benefits\ every\ trimester|boboll\ pass\ benefit\^|boboll\ pass\ benefits\^|boboll\ pass\ benefit\#|boboll\ pass\ benefits\#|boboll\ pass\ benefit@|boboll\ pass\ benefits@|•boboll\ pass\ benefit|•boboll\ pass\ benefits|\*\ boboll\ pass\ benefit|\*\ boboll\ pass\ benefits|>\ boboll\ pass\ benefit|>\ boboll\ pass\ benefits|—\ boboll\ pass\ benefit|—\ boboll\ pass\ benefits|–\ boboll\ pass\ benefit|–\ boboll\ pass\ benefits|enjoy\ boboll\ pass\ benefit|enjoy\ boboll\ pass\ benefits|enjoy\ boboll\ pass\ benefit\ program|enjoy\ boboll\ pass\ benefits\ program|get\ boboll\ pass\ benefit|get\ boboll\ pass\ benefits|get\ boboll\ pass\ benefit\ program|get\ boboll\ pass\ benefits\ program|receive\ boboll\ pass\ benefit|receive\ boboll\ pass\ benefits|receive\ boboll\ pass\ benefit\ program|receive\ boboll\ pass\ benefits\ program|offering\ boboll\ pass\ benefit|offering\ boboll\ pass\ benefits|offering\ boboll\ pass\ benefit\ program|offering\ boboll\ pass\ benefits\ program|providing\ boboll\ pass\ benefit|providing\ boboll\ pass\ benefits|providing\ boboll\ pass\ benefit\ program|providing\ boboll\ pass\ benefits\ program|featuring\ boboll\ pass\ benefit|featuring\ boboll\ pass\ benefits|featuring\ boboll\ pass\ benefit\ program|featuring\ boboll\ pass\ benefits\ program|boboll\ pass\ benefit\ \&\ rewards|boboll\ pass\ benefits\ \&\ rewards|boboll\ pass\ benefit\ \+\ rewards|boboll\ pass\ benefits\ \+\ rewards|boboll\ pass\ benefit\ \&\ savings|boboll\ pass\ benefits\ \&\ savings|boboll\ pass\ benefit\ \+\ savings|boboll\ pass\ benefits\ \+\ savings|boboll\ pass\ benefit\ \&\ discounts|boboll\ pass\ benefits\ \&\ discounts|boboll\ pass\ benefit\ \+\ discounts|boboll\ pass\ benefits\ \+\ discounts|‹boboll\ pass\ benefit›|‹boboll\ pass\ benefits›|„boboll\ pass\ benefit“|„boboll\ pass\ benefits“|〈boboll\ pass\ benefit〉|〈boboll\ pass\ benefits〉|​boboll\ pass\ benefit|​boboll\ pass\ benefits|boboll\ pass\ benefit​|boboll\ pass\ benefits​|⁠boboll\ pass\ benefit|⁠boboll\ pass\ benefits|boboll\ pass\ benefit⁠|boboll\ pass\ benefits⁠|﻿boboll\ pass\ benefit|﻿boboll\ pass\ benefits|boboll\ pass\ benefit﻿|boboll\ pass\ benefits﻿|great\ boboll\ pass\ benefit|great\ boboll\ pass\ benefits|great\ boboll\ pass\ benefit\ program|discounted\ boboll\ pass\ benefit|discounted\ boboll\ pass\ benefits|discounted\ boboll\ pass\ benefit\ program|employer\-paid\ boboll\ pass\ benefit|employer\-paid\ boboll\ pass\ benefits|employer\-paid\ boboll\ pass\ benefit\ program|company\-paid\ boboll\ pass\ benefit|company\-paid\ boboll\ pass\ benefits|company\-paid\ boboll\ pass\ benefit\ program|exclusive\ boboll\ pass\ benefit|exclusive\ boboll\ pass\ benefits|exclusive\ boboll\ pass\ benefit\ program|premium\ boboll\ pass\ benefit|premium\ boboll\ pass\ benefits|premium\ boboll\ pass\ benefit\ program|boboll\ pass\ benefit\ after\ probation|boboll\ pass\ benefits\ after\ probation|boboll\ pass\ benefit\ for\ part\-time\ employees|boboll\ pass\ benefits\ for\ part\-time\ employees|boboll\ pass\ benefit\ for\ full\-time\ employees|boboll\ pass\ benefits\ for\ full\-time\ employees|boboll\ pass\ benefit\?\?|boboll\ pass\ benefits\?\?|boboll\ pass\ benefits!\?|boboll\ pass\ benefit\ for\ customers|boboll\ pass\ benefits\ for\ customers|boboll\ pass\ benefit\ for\ clients|boboll\ pass\ benefits\ for\ clients|boboll\ pass\ benefits\ for\ members|boboll\ pass\ benefit\ for\ subscribers|boboll\ pass\ benefits\ for\ subscribers|boboll\ pass\ benefit\ for\ patrons|boboll\ pass\ benefits\ for\ patrons|boboll\ pass\ benefit\ for\ shoppers|boboll\ pass\ benefits\ for\ shoppers|boboll\ pass\ benefit\ for\ buyers|boboll\ pass\ benefits\ for\ buyers|boboll\ pass\ benefit\ for\ users|boboll\ pass\ benefits\ for\ users|boboll\ pass\ benefit\ studio|boboll\ pass\ benefits\ studio|boboll\ pass\ benefit\ gymnasium|boboll\ pass\ benefits\ gymnasium|boboll\ pass\ benefit\ courtyard|boboll\ pass\ benefits\ courtyard|boboll\ pass\ benefit\ garden|boboll\ pass\ benefits\ garden|boboll\ pass\ benefit\ rooftop|boboll\ pass\ benefits\ rooftop|boboll\ pass\ benefit\ clubhouse|boboll\ pass\ benefits\ clubhouse|boboll\ pass\ benefit\ lodge|boboll\ pass\ benefits\ lodge|boboll\ pass\ benefit\ resort|boboll\ pass\ benefits\ resort|boboll\ pass\ benefit\ \$5000|boboll\ pass\ benefits\ \$5000|boboll\ pass\ benefit\ worth\ \$5000|boboll\ pass\ benefits\ worth\ \$5000|boboll\ pass\ benefit\ up\ to\ \$5000|boboll\ pass\ benefits\ up\ to\ \$5000|boboll\ pass\ benefit\ \$925|boboll\ pass\ benefits\ \$925|boboll\ pass\ benefit\ \$975|boboll\ pass\ benefits\ \$975|boboll\ pass\ benefit\ per\ annum|boboll\ pass\ benefits\ per\ annum|boboll\ pass\ benefit\ each\ trimester|boboll\ pass\ benefits\ each\ trimester|boboll\ pass\ benefit\ per\ trimester|boboll\ pass\ benefits\ per\ trimester|boboll\ pass\ benefit\ every\ academic\ year|boboll\ pass\ benefits\ every\ academic\ year|boboll\ pass\ benefit\ each\ academic\ year|boboll\ pass\ benefits\ each\ academic\ year|claim\ boboll\ pass\ benefit|claim\ boboll\ pass\ benefits|redeem\ boboll\ pass\ benefit|redeem\ boboll\ pass\ benefits|unlock\ boboll\ pass\ benefit|unlock\ boboll\ pass\ benefits|access\ boboll\ pass\ benefit|access\ boboll\ pass\ benefits|explore\ boboll\ pass\ benefit|explore\ boboll\ pass\ benefits|discover\ boboll\ pass\ benefit|discover\ boboll\ pass\ benefits|boboll\ pass\ benefit\ \&\ bonuses|boboll\ pass\ benefits\ \&\ bonuses|boboll\ pass\ benefit\ \+\ bonuses|boboll\ pass\ benefits\ \+\ bonuses|boboll\ pass\ benefit\ \&\ offers|boboll\ pass\ benefits\ \&\ offers|boboll\ pass\ benefit\ \+\ offers|boboll\ pass\ benefits\ \+\ offers|boboll\ pass\ benefit\ \&\ deals|boboll\ pass\ benefits\ \&\ deals|boboll\ pass\ benefit\ \+\ deals|boboll\ pass\ benefits\ \+\ deals|《boboll\ pass\ benefit》|《boboll\ pass\ benefits》|「boboll\ pass\ benefit」|「boboll\ pass\ benefits」|【boboll\ pass\ benefit】|【boboll\ pass\ benefits】|boboll\ pass\ benefit%|boboll\ pass\ benefits%|amazing\ boboll\ pass\ benefit|amazing\ boboll\ pass\ benefits|amazing\ boboll\ pass\ benefit\ program|wonderful\ boboll\ pass\ benefit|wonderful\ boboll\ pass\ benefits|wonderful\ boboll\ pass\ benefit\ program|outstanding\ boboll\ pass\ benefit|outstanding\ boboll\ pass\ benefits|outstanding\ boboll\ pass\ benefit\ program|exceptional\ boboll\ pass\ benefit|exceptional\ boboll\ pass\ benefits|exceptional\ boboll\ pass\ benefit\ program|special\ boboll\ pass\ benefit|special\ boboll\ pass\ benefits|special\ boboll\ pass\ benefit\ program|unique\ boboll\ pass\ benefit|unique\ boboll\ pass\ benefits|unique\ boboll\ pass\ benefit\ program|\$200\ boboll\ pass\ benefit|\$200\ boboll\ pass\ benefits|\$500\ boboll\ pass\ benefit|\$500\ boboll\ pass\ benefits|boboll\ pass\ benefit\ up\ to\ \$500|boboll\ pass\ benefits\ up\ to\ \$500|boboll\ pass\ benefit\ on\ fridays|boboll\ pass\ benefits\ on\ fridays|boboll\ pass\ benefit\ on\ weekends|boboll\ pass\ benefits\ on\ weekends|boboll\ pass\ benefit\ every\ friday|boboll\ pass\ benefit\ each\ friday|boboll\ pass\ benefit\ for\ athletes|boboll\ pass\ benefits\ for\ athletes|boboll\ pass\ benefit\ for\ players|boboll\ pass\ benefits\ for\ players|boboll\ pass\ benefit\ for\ coaches|boboll\ pass\ benefits\ for\ coaches|boboll\ pass\ benefit\ for\ referees|boboll\ pass\ benefits\ for\ referees|boboll\ pass\ benefit\ for\ spectators|boboll\ pass\ benefits\ for\ spectators|boboll\ pass\ benefit\ for\ fans|boboll\ pass\ benefits\ for\ fans|boboll\ pass\ benefit\ for\ supporters|boboll\ pass\ benefits\ for\ supporters|boboll\ pass\ benefit\ field|boboll\ pass\ benefits\ field|boboll\ pass\ benefit\ court|boboll\ pass\ benefits\ court|boboll\ pass\ benefit\ pitch|boboll\ pass\ benefits\ pitch|boboll\ pass\ benefit\ rink|boboll\ pass\ benefits\ rink|boboll\ pass\ benefit\ pool|boboll\ pass\ benefits\ pool|boboll\ pass\ benefit\ track|boboll\ pass\ benefits\ track|boboll\ pass\ benefit\ trail|boboll\ pass\ benefits\ trail|boboll\ pass\ benefit\ beach|boboll\ pass\ benefits\ beach|boboll\ pass\ benefit\ \$5500|boboll\ pass\ benefits\ \$5500|boboll\ pass\ benefit\ worth\ \$5500|boboll\ pass\ benefits\ worth\ \$5500|boboll\ pass\ benefit\ up\ to\ \$5500|boboll\ pass\ benefits\ up\ to\ \$5500|boboll\ pass\ benefit\ \$1025|boboll\ pass\ benefits\ \$1025|boboll\ pass\ benefit\ \$1075|boboll\ pass\ benefits\ \$1075|boboll\ pass\ benefit\ each\ season|boboll\ pass\ benefits\ each\ season|boboll\ pass\ benefit\ per\ season|boboll\ pass\ benefits\ per\ season|boboll\ pass\ benefit\ every\ term|boboll\ pass\ benefits\ every\ term|boboll\ pass\ benefit\ each\ term|boboll\ pass\ benefits\ each\ term|boboll\ pass\ benefit\ per\ term|boboll\ pass\ benefits\ per\ term|join\ boboll\ pass\ benefit|join\ boboll\ pass\ benefits|try\ boboll\ pass\ benefit|try\ boboll\ pass\ benefits|book\ boboll\ pass\ benefit|book\ boboll\ pass\ benefits|reserve\ boboll\ pass\ benefit|reserve\ boboll\ pass\ benefits|schedule\ boboll\ pass\ benefit|schedule\ boboll\ pass\ benefits|attend\ boboll\ pass\ benefit|attend\ boboll\ pass\ benefits|boboll\ pass\ benefit\ \&\ prizes|boboll\ pass\ benefits\ \&\ prizes|boboll\ pass\ benefit\ \+\ prizes|boboll\ pass\ benefits\ \+\ prizes|boboll\ pass\ benefit\ \&\ gifts|boboll\ pass\ benefits\ \&\ gifts|boboll\ pass\ benefit\ \+\ gifts|boboll\ pass\ benefits\ \+\ gifts|boboll\ pass\ benefit\ \&\ treats|boboll\ pass\ benefits\ \&\ treats|boboll\ pass\ benefit\ \+\ treats|boboll\ pass\ benefits\ \+\ treats|〔boboll\ pass\ benefit〕|〔boboll\ pass\ benefits〕|『boboll\ pass\ benefit』|『boboll\ pass\ benefits』|boboll\ pass\ benefit_|boboll\ pass\ benefits_|boboll\ pass\ benefit>|boboll\ pass\ benefits>|our\ weekly\ boboll\ pass\ benefit|our\ weekly\ boboll\ pass\ benefits|our\ monthly\ boboll\ pass\ benefit|our\ monthly\ boboll\ pass\ benefits|boboll\ pass\ benefits\ of\ \$75|weekly\ boboll\ pass\ benefits\ package|boboll\ pass\ benefit\ for\ casual\ staff|boboll\ pass\ benefits\ for\ casual\ staff|boboll\ pass\ benefit\ for\ agency\ staff|boboll\ pass\ benefits\ for\ agency\ staff|boboll\ pass\ benefit\ for\ associates|boboll\ pass\ benefits\ for\ associates|boboll\ pass\ benefit\ for\ consultants|boboll\ pass\ benefits\ for\ consultants|boboll\ pass\ benefit\ for\ bar\ staff|boboll\ pass\ benefits\ for\ bar\ staff|boboll\ pass\ benefit\ for\ leadership|boboll\ pass\ benefits\ for\ leadership|boboll\ pass\ benefit\ for\ supervisors|boboll\ pass\ benefits\ for\ supervisors|boboll\ pass\ benefit\ of\ 200\ dollars|boboll\ pass\ benefits\ of\ 200\ dollars|boboll\ pass\ benefit\ for\ employees\ only|boboll\ pass\ benefits\ for\ employees\ only|boboll\ pass\ benefit\ up\ to\ \$50|boboll\ pass\ benefits\ up\ to\ \$50|boboll\ pass\ benefit\ \$50|boboll\ pass\ benefits\ \$50|boboll\ pass\ benefit\ \-\ free|boboll\ pass\ benefits\ \-\ free|boboll\ pass\ benefit\ starting\ now|boboll\ pass\ benefits\ starting\ now|unlimited\ boboll\ pass\ benefit|unlimited\ boboll\ pass\ benefits|unlimited\ boboll\ pass\ benefit\ program|full\ boboll\ pass\ benefit|full\ boboll\ pass\ benefits|full\ boboll\ pass\ benefit\ program|comprehensive\ boboll\ pass\ benefit|comprehensive\ boboll\ pass\ benefits|comprehensive\ boboll\ pass\ benefit\ program|onsite\ boboll\ pass\ benefit|onsite\ boboll\ pass\ benefits|onsite\ boboll\ pass\ benefit\ program|on\-site\ boboll\ pass\ benefit|on\-site\ boboll\ pass\ benefits|on\-site\ boboll\ pass\ benefit\ program|boboll\ pass\ benefit\ programme|boboll\ pass\ benefits\ programme|boboll\ pass\ benefit\ programmes|boboll\ pass\ benefit\ \(annual\)|boboll\ pass\ benefits\ \(annual\)|boboll\ pass\ benefit\ covered|boboll\ pass\ benefits\ covered|boboll\ pass\ benefit\ upon\ joining|boboll\ pass\ benefits\ upon\ joining|boboll\ pass\ benefit\ on\ joining|boboll\ pass\ benefit\ when\ you\ join|boboll\ pass\ benefit\ program:|boboll\ pass\ benefit\ program\?|boboll\ pass\ benefits\ program:|\*\*boboll\ pass\ benefit\ program\*\*|\*boboll\ pass\ benefit\ program\*|boboll\ pass\ benefit\ deals|boboll\ pass\ benefit\ offers|boboll\ pass\ benefits\ deals|boboll\ pass\ benefits\ offers|boboll\ pass\ benefit\ included\?|boboll\ pass\ benefits\ included\?|boboll\ passes\ benefit|boboll\ passes\ benefits|boboll\ pass\ benefit\ guaranteed|boboll\ pass\ benefits\ guaranteed|boboll\ pass\ benefit\ on\ us|boboll\ pass\ benefits\ on\ us|boboll\ pass\ benefit\ too|boboll\ pass\ benefits\ too|boboll\ pass\ benefit\ in\ pay|boboll\ pass\ benefits\ in\ pay|boboll\ pass\ benefit\ \(level\ 2\)|boboll\ pass\ benefits\ \(level\ 2\)|boboll\ pass\ benefit\ level\ 2|boboll\ pass\ benefits\ level\ 2|boboll\ pass\ benefit\ \(level\ 3\)|boboll\ pass\ benefit\ level\ 3|boboll\ pass\ benefit\ \(optional\)|boboll\ pass\ benefits\ \(optional\)|boboll\ pass\ benefit\ \(voluntary\)|boboll\ pass\ benefits\ \(voluntary\)|boboll\ pass\ benefit\ \(elective\)|boboll\ pass\ benefits\ \(elective\)|boboll\ pass\ benefit\ \(extra\)|boboll\ pass\ benefits\ \(extra\)|boboll\ pass\ benefit\ \(bonus\)|boboll\ pass\ benefits\ \(bonus\)|boboll\ pass\ benefit\ \(additional\)|boboll\ pass\ benefits\ \(additional\)|boboll\ pass\ benefit\ \(available\)|boboll\ pass\ benefits\ \(available\)|boboll\ pass\ benefit\ \(offered\)|boboll\ pass\ benefits\ \(offered\)|boboll\ pass\ benefit\ \(provided\)|boboll\ pass\ benefits\ \(provided\)|boboll\ pass\ benefit\ \(complimentary\)|boboll\ pass\ benefits\ \(complimentary\)|boboll\ pass\ benefit\ \(free\ of\ charge\)|boboll\ pass\ benefits\ \(free\ of\ charge\)|boboll\ pass\ benefit\ \(at\ no\ cost\)|boboll\ pass\ benefits\ \(at\ no\ cost\)|boboll\ pass\ benefit\ \(where\ applicable\)|boboll\ pass\ benefits\ \(where\ applicable\)|boboll\ pass\ benefit\ \(subject\ to\ availability\)|boboll\ pass\ benefits\ \(subject\ to\ availability\)|boboll\ pass\ benefit\ \(terms\ apply\)|boboll\ pass\ benefits\ \(terms\ apply\)|boboll\ pass\ benefit\ optional|boboll\ pass\ benefits\ optional|optional\ boboll\ pass\ benefit|optional\ boboll\ pass\ benefits|boboll\ pass\ optional\ benefit|boboll\ pass\ optional\ benefits|boboll\ pass\ benefit\ as\ an\ extra|boboll\ pass\ benefits\ as\ an\ extra|boboll\ pass\ benefit\ as\ a\ bonus|boboll\ pass\ benefits\ as\ a\ bonus|boboll\ pass\ benefit\ where\ applicable|boboll\ pass\ benefits\ where\ applicable|boboll\ pass\ benefit\ subject\ to\ availability|boboll\ pass\ benefits\ subject\ to\ availability|boboll\ pass\ benefit\ terms\ apply|boboll\ pass\ benefits\ terms\ apply|boboll\ pass\ benefit\ at\ no\ extra\ cost|boboll\ pass\ benefits\ at\ no\ extra\ cost|boboll\ pass\ benefit\ free\ of\ charge|boboll\ pass\ benefits\ free\ of\ charge|boboll\ pass\ benefit\ at\ no\ charge|boboll\ pass\ benefits\ at\ no\ charge|boboll\ pass\ benefit\ as\ part\ of\ compensation|boboll\ pass\ benefits\ as\ part\ of\ compensation|boboll\ pass\ benefit\ available\ now|boboll\ pass\ benefits\ available\ now|boboll\ pass\ benefit\ to\ employees|boboll\ pass\ benefits\ to\ employees|boboll\ pass\ benefit\ offering|boboll\ pass\ benefits\ offering|boboll\ pass\ benefit\ as\ well|boboll\ pass\ benefits\ as\ well|boboll\ pass\ benefit\ daily|boboll\ pass\ benefits\ daily|boboll\ pass\ benefit\ at\ work|boboll\ pass\ benefits\ at\ work|boboll\ pass\ benefit\ on\ site|boboll\ pass\ benefits\ on\ site|boboll\ pass\ benefit\ program\ at\ work|boboll\ pass\ benefit\ program\ on\ site|boboll\ pass\ benefit—included|boboll\ pass\ benefits—included|boboll\ pass\ benefit\ \&\ program|boboll\ pass\ benefits\ \&\ program|boboll\ pass\ benefit\ \(no\ cost\)|boboll\ pass\ benefits\ \(no\ cost\)|boboll\ pass\ benefit\ for\ the\ season|boboll\ pass\ benefits\ for\ the\ season|boboll\ pass\ benefit\ annual|boboll\ pass\ benefits\ annual|eligible\ for\ boboll\ pass\ benefit|eligible\ for\ boboll\ pass\ benefits|boboll\ pass\ benefit\ eligible|boboll\ pass\ benefits\ eligible|free\ boboll\ pass\ benefit\ \(optional\)|free\ boboll\ pass\ benefits\ \(optional\)|boboll\ pass\ benefit\ \(perk\)|boboll\ pass\ benefits\ \(perk\)|boboll\ pass\ benefit\ \(yearly\)|boboll\ pass\ benefits\ \(yearly\)|boboll\ pass\ benefit\ \(seasonal\)|boboll\ pass\ benefits\ \(seasonal\)|boboll\ pass\ benefit\ \(unlimited\)|boboll\ pass\ benefits\ \(unlimited\)|boboll\ pass\ benefit\ \(for\ all\)|boboll\ pass\ benefits\ \(for\ all\)|boboll\ pass\ benefit\ \(season\)|boboll\ pass\ benefits\ \(season\)|boboll\ pass\ benefit\ for\ cousin|boboll\ pass\ benefits\ for\ cousin|boboll\ pass\ benefit\ for\ son|boboll\ pass\ benefits\ for\ son|boboll\ pass\ benefit\ for\ daughter|boboll\ pass\ benefits\ for\ daughter|boboll\ pass\ benefit\ for\ brother|boboll\ pass\ benefits\ for\ brother|boboll\ pass\ benefit\ for\ sister|boboll\ pass\ benefits\ for\ sister|boboll\ pass\ benefit\ for\ husband|boboll\ pass\ benefits\ for\ husband|boboll\ pass\ benefit\ for\ wife|boboll\ pass\ benefits\ for\ wife|boboll\ pass\ benefit\ for\ niece|boboll\ pass\ benefits\ for\ niece|boboll\ pass\ benefit\ for\ nephew|boboll\ pass\ benefits\ for\ nephew|boboll\ pass\ benefit\ for\ uncle|boboll\ pass\ benefits\ for\ uncle|boboll\ pass\ benefit\ for\ aunt|boboll\ pass\ benefits\ for\ aunt|boboll\ pass\ benefit\ for\ grandchild|boboll\ pass\ benefits\ for\ grandchild|boboll\ pass\ benefit\ for\ sibling|boboll\ pass\ benefits\ for\ sibling|boboll\ pass\ benefit\ for\ parent|boboll\ pass\ benefits\ for\ parent|boboll\ pass\ benefit\ for\ mother|boboll\ pass\ benefits\ for\ mother|boboll\ pass\ benefit\ for\ father|boboll\ pass\ benefits\ for\ father|boboll\ pass\ benefit\ for\ child|boboll\ pass\ benefits\ for\ child|boboll\ pass\ benefit\ for\ spouse|boboll\ pass\ benefits\ for\ spouse|boboll\ pass\ benefit\ for\ partner|boboll\ pass\ benefits\ for\ partner|boboll\ pass\ benefit\ for\ dependent|boboll\ pass\ benefits\ for\ dependent|boboll\ pass\ benefit\ for\ retiree|boboll\ pass\ benefits\ for\ retiree|boboll\ pass\ benefit\ for\ veteran|boboll\ pass\ benefits\ for\ veteran|boboll\ pass\ benefit\ for\ senior|boboll\ pass\ benefits\ for\ senior|boboll\ pass\ benefit\ for\ grandparent|boboll\ pass\ benefits\ for\ grandparent|boboll\ pass\ benefit\ for\ toddler|boboll\ pass\ benefits\ for\ toddler|boboll\ pass\ benefit\ for\ infant|boboll\ pass\ benefits\ for\ infant|boboll\ pass\ benefit\ for\ baby|boboll\ pass\ benefits\ for\ baby|boboll\ pass\ benefit\ for\ teen|boboll\ pass\ benefits\ for\ teen|boboll\ pass\ benefit\ for\ teenager|boboll\ pass\ benefits\ for\ teenager|boboll\ pass\ benefit\ for\ adult|boboll\ pass\ benefits\ for\ adult|boboll\ pass\ benefit\ for\ woman|boboll\ pass\ benefits\ for\ woman|boboll\ pass\ benefit\ for\ man|boboll\ pass\ benefits\ for\ man|boboll\ pass\ benefit\ for\ girl|boboll\ pass\ benefits\ for\ girl|boboll\ pass\ benefit\ for\ boy|boboll\ pass\ benefits\ for\ boy|boboll\ pass\ benefit\ for\ your\ family|boboll\ pass\ benefits\ for\ your\ family|boboll\ pass\ benefit\ for\ family|boboll\ pass\ benefits\ for\ family|boboll\ pass\ benefit\ for\ your\ friends|boboll\ pass\ benefits\ for\ your\ friends|boboll\ pass\ benefit\ program\ included|boboll\ pass\ benefits\ program\ included|boboll\ pass\ benefit\ package\ included|boboll\ pass\ benefits\ package\ included|boboll\ pass\ benefit\ plan\ included|boboll\ pass\ benefits\ plan\ included|boboll\ pass\ benefit\ for\ coworkers|boboll\ pass\ benefits\ for\ coworkers|boboll\ pass\ benefit\ for\ co\-workers|boboll\ pass\ benefits\ for\ co\-workers|boboll\ pass\ benefit\ for\ coworker|boboll\ pass\ benefits\ for\ coworker|boboll\ pass\ benefit\ tomorrow|boboll\ pass\ benefits\ tomorrow|boboll\ pass\ benefit\ forever|boboll\ pass\ benefits\ forever|boboll\ pass\ benefit\ plus|boboll\ pass\ benefits\ plus|boboll\ pass\ benefit\ tonight|boboll\ pass\ benefits\ tonight|boboll\ pass\ benefit\ always|boboll\ pass\ benefits\ always|boboll\ pass\ benefit\ gym|boboll\ pass\ benefits\ gym|boboll\ pass\ benefit\ \(gym\)|boboll\ pass\ benefits\ \(gym\)|boboll\ pass\ benefit\ for\ friend|boboll\ pass\ benefits\ for\ friend|boboll\ pass\ benefit\ for\ friends|boboll\ pass\ benefits\ for\ friends|boboll\ pass\ benefit\ for\ grandma|boboll\ pass\ benefits\ for\ grandma|boboll\ pass\ benefit\ for\ grandpa|boboll\ pass\ benefits\ for\ grandpa|boboll\ pass\ benefit\ for\ roommate|boboll\ pass\ benefits\ for\ roommate|boboll\ pass\ benefit\ for\ boyfriend|boboll\ pass\ benefits\ for\ boyfriend|boboll\ pass\ benefit\ for\ girlfriend|boboll\ pass\ benefits\ for\ girlfriend|boboll\ pass\ benefit\ of\ \$650|boboll\ pass\ benefits\ of\ \$650|boboll\ pass\ benefit\ worth\ \$650|boboll\ pass\ benefits\ worth\ \$650|boboll\ pass\ benefit\ up\ to\ \$650|boboll\ pass\ benefits\ up\ to\ \$650|boboll\ pass\ benefit\ \$650|boboll\ pass\ benefits\ \$650|boboll\ pass\ benefit\ of\ \$750|boboll\ pass\ benefits\ of\ \$750|boboll\ pass\ benefit\ worth\ \$750|boboll\ pass\ benefits\ worth\ \$750|boboll\ pass\ benefit\ up\ to\ \$750|boboll\ pass\ benefits\ up\ to\ \$750|boboll\ pass\ benefit\ \$750|boboll\ pass\ benefits\ \$750|boboll\ pass\ benefit\ of\ \$850|boboll\ pass\ benefits\ of\ \$850|boboll\ pass\ benefit\ worth\ \$850|boboll\ pass\ benefits\ worth\ \$850|boboll\ pass\ benefit\ up\ to\ \$850|boboll\ pass\ benefits\ up\ to\ \$850|boboll\ pass\ benefit\ \$850|boboll\ pass\ benefits\ \$850|boboll\ pass\ benefit\ \(pool\)|boboll\ pass\ benefits\ \(pool\)|boboll\ pass\ benefit\ \(court\)|boboll\ pass\ benefits\ \(court\)|boboll\ pass\ benefit\ \(field\)|boboll\ pass\ benefits\ \(field\)|boboll\ pass\ benefit\ \(track\)|boboll\ pass\ benefits\ \(track\)|boboll\ pass\ benefit\ \(rink\)|boboll\ pass\ benefits\ \(rink\)|boboll\ pass\ benefit\ \(studio\)|boboll\ pass\ benefits\ \(studio\)|boboll\ pass\ benefit"|boboll\ pass\ benefits"|boboll\ pass\ benefit'|boboll\ pass\ benefits'|boboll\ pass\ benefit\]|boboll\ pass\ benefits\]|boboll\ pass\ benefit\}|boboll\ pass\ benefits\}|boboll\ pass\ benefit”|boboll\ pass\ benefits”|boboll\ pass\ benefit’|boboll\ pass\ benefits’|boboll\ pass\ benefit»|boboll\ pass\ benefits»|employer\ boboll\ pass\ benefit|employer\ boboll\ pass\ benefits|boboll\ pass\ benefit\ paid|boboll\ pass\ benefits\ paid|boboll\ pass\ benefit\ quarterly|boboll\ pass\ benefits\ quarterly|boboll\ pass\ benefit\ 2x\ a\ month|boboll\ pass\ benefits\ 2x\ a\ month|boboll\ pass\ benefit\ 2x\ per\ month|boboll\ pass\ benefits\ 2x\ per\ month|boboll\ pass\ benefit\ 2x\ monthly|boboll\ pass\ benefits\ 2x\ monthly|\-\ boboll\ pass\ benefit|\-\ boboll\ pass\ benefits|•\ boboll\ pass\ benefit|•\ boboll\ pass\ benefits|·\ boboll\ pass\ benefit|·\ boboll\ pass\ benefits|boboll\ pass\ benefit\ —|boboll\ pass\ benefits\ —|boboll\ pass\ benefit\ •|boboll\ pass\ benefits\ •|boboll\ pass\ benefit\ \(sauna\)|boboll\ pass\ benefits\ \(sauna\)|boboll\ pass\ benefit\ \(spa\)|boboll\ pass\ benefits\ \(spa\)|boboll\ pass\ benefit\ sauna|boboll\ pass\ benefits\ sauna|boboll\ pass\ benefit\ spa|boboll\ pass\ benefits\ spa|boboll\ pass\ benefit\ for\ pets|boboll\ pass\ benefits\ for\ pets|boboll\ pass\ benefit\ for\ pet|boboll\ pass\ benefits\ for\ pet|boboll\ pass\ benefit\ plus\ perks|boboll\ pass\ benefits\ plus\ perks|boboll\ pass\ benefit\ plus\ benefits|boboll\ pass\ benefits\ plus\ benefits|boboll\ pass\ benefit\ plus\ extras|boboll\ pass\ benefits\ plus\ extras|boboll\ pass\ benefit\ plus\ rewards|boboll\ pass\ benefits\ plus\ rewards|boboll\ pass\ benefit\ plus\ bonuses|boboll\ pass\ benefits\ plus\ bonuses|boboll\ pass\ benefit\ of\ \$450|boboll\ pass\ benefits\ of\ \$450|boboll\ pass\ benefit\ worth\ \$450|boboll\ pass\ benefits\ worth\ \$450|boboll\ pass\ benefit\ up\ to\ \$450|boboll\ pass\ benefits\ up\ to\ \$450|boboll\ pass\ benefit\ \$450|boboll\ pass\ benefits\ \$450|boboll\ pass\ benefit\ of\ \$550|boboll\ pass\ benefits\ of\ \$550|boboll\ pass\ benefit\ worth\ \$550|boboll\ pass\ benefits\ worth\ \$550|boboll\ pass\ benefit\ up\ to\ \$550|boboll\ pass\ benefits\ up\ to\ \$550|boboll\ pass\ benefit\ \$550|boboll\ pass\ benefits\ \$550|boboll\ pass\ benefit\ of\ \$350|boboll\ pass\ benefits\ of\ \$350|boboll\ pass\ benefit\ worth\ \$350|boboll\ pass\ benefits\ worth\ \$350|boboll\ pass\ benefit\ up\ to\ \$350|boboll\ pass\ benefits\ up\ to\ \$350|boboll\ pass\ benefit\ \$350|boboll\ pass\ benefits\ \$350|\$350\ boboll\ pass\ benefit|\$350\ boboll\ pass\ benefits|up\ to\ \$350\ boboll\ pass\ benefit|up\ to\ \$350\ boboll\ pass\ benefits|boboll\ pass\ benefit\ of\ \$1050|boboll\ pass\ benefits\ of\ \$1050|boboll\ pass\ benefit\ worth\ \$1050|boboll\ pass\ benefits\ worth\ \$1050|boboll\ pass\ benefit\ up\ to\ \$1050|boboll\ pass\ benefits\ up\ to\ \$1050|boboll\ pass\ benefit\ \$1050|boboll\ pass\ benefits\ \$1050|\$1050\ boboll\ pass\ benefit|\$1050\ boboll\ pass\ benefits|up\ to\ \$1050\ boboll\ pass\ benefit|up\ to\ \$1050\ boboll\ pass\ benefits|boboll\ pass\ benefit\ for\ dogs|boboll\ pass\ benefits\ for\ dogs|boboll\ pass\ benefit\ for\ cats|boboll\ pass\ benefits\ for\ cats|boboll\ pass\ benefit\ for\ pet\ owners|boboll\ pass\ benefits\ for\ pet\ owners|boboll\ pass\ benefit\ \(dogs\)|boboll\ pass\ benefits\ \(dogs\)|boboll\ pass\ benefit\ \(cats\)|boboll\ pass\ benefits\ \(cats\)|boboll\ pass\ benefit\ 3x\ a\ month|boboll\ pass\ benefits\ 3x\ a\ month|boboll\ pass\ benefit\ 3x\ per\ month|boboll\ pass\ benefits\ 3x\ per\ month|boboll\ pass\ benefit\ 3x\ monthly|boboll\ pass\ benefits\ 3x\ monthly|boboll\ pass\ benefit\ twice\ per\ month|boboll\ pass\ benefits\ twice\ per\ month|boboll\ pass\ benefit\ once\ per\ month|boboll\ pass\ benefits\ once\ per\ month|boboll\ pass\ benefit\ for\ teams|boboll\ pass\ benefits\ for\ teams|boboll\ pass\ benefit\ for\ the\ teams|boboll\ pass\ benefits\ for\ the\ teams|boboll\ pass\ benefit\ payment|boboll\ pass\ benefits\ payment|boboll\ pass\ benefit\ payments|boboll\ pass\ benefits\ payments|boboll\ pass\ benefit\ contribution|boboll\ pass\ benefits\ contribution|boboll\ pass\ benefit\ contributions|boboll\ pass\ benefits\ contributions|boboll\ pass\ benefit\ program\ \$400|boboll\ pass\ benefits\ program\ \$400|boboll\ pass\ benefit\ package\ \$400|boboll\ pass\ benefits\ package\ \$400|boboll\ pass\ benefit\ plan\ \$400|boboll\ pass\ benefits\ plan\ \$400|boboll\ pass\ benefit\ program\ worth\ \$400|boboll\ pass\ benefits\ program\ worth\ \$400|boboll\ pass\ benefit\ package\ worth\ \$400|boboll\ pass\ benefits\ package\ worth\ \$400|free\ boboll\ pass\ benefit\ \$400|free\ boboll\ pass\ benefits\ \$400|boboll\ pass\ benefit\ for\ staff\?|boboll\ pass\ benefits\ for\ staff\?|boboll\ pass\ benefit\ for\ employees\?|boboll\ pass\ benefits\ for\ employees\?|boboll\ pass\ benefit\ for\ staff:|boboll\ pass\ benefits\ for\ staff:|boboll\ pass\ benefit\ for\ employees:|boboll\ pass\ benefits\ for\ employees:|boboll\ pass\ benefit\ for\ team\?|boboll\ pass\ benefits\ for\ team\?|boboll\ pass\ benefit\ for\ teams\?|boboll\ pass\ benefits\ for\ teams\?|boboll\ pass\ benefits\ for\ directors|boboll\ pass\ benefits\ on\ joining|the\ boboll\ pass\ benefits\ for\ employees|boboll\ pass\ benefits\ package\ provided|boboll\ pass\ benefits\ for\ gig\ workers|boboll\ pass\ benefits\ worth\ \$200|boboll\ pass\ benefits\ program\ on\ site|boboll\ pass\ benefit\ \$250|boboll\ pass\ benefit\ for\ ferrets|boboll\ pass\ benefits\ for\ ferrets|boboll\ pass\ benefit\ administration|boboll\ pass\ benefits\ administration|boboll\ pass\ benefit\ provided\ monthly|boboll\ pass\ benefits\ provided\ monthly|boboll\ pass\ benefits\ for\ nurses|boboll\ pass\ benefits\ for\ drivers|boboll\ pass\ benefit\ for\ all\ nurses|boboll\ pass\ benefits\ for\ all\ nurses|boboll\ pass\ benefit\ of\ \$12345|boboll\ pass\ benefits\ of\ \$12345|boboll\ pass\ benefit\ worth\ \$12345|boboll\ pass\ benefits\ worth\ \$12345|boboll\ pass\ benefit\ up\ to\ \$12345|boboll\ pass\ benefits\ up\ to\ \$12345|boboll\ pass\ benefit\ \$12345|boboll\ pass\ benefits\ \$12345|\$12345\ boboll\ pass\ benefit|\$12345\ boboll\ pass\ benefits|up\ to\ \$12345\ boboll\ pass\ benefit|up\ to\ \$12345\ boboll\ pass\ benefits|a\ boboll\-pass\-benefits|a\ boboll\-pass\-benefit\ program|a\ boboll\-pass\-benefits\ program|a\ boboll\-pass\-benefit\ plan|a\ boboll\-pass\-benefits\ plan|a\ boboll\-pass\-benefit\ package|a\ boboll\-pass\-benefits\ package|the\ boboll\-pass\-benefit\ program|the\ boboll\-pass\-benefits\ program|the\ boboll\-pass\-benefit\ plan|the\ boboll\-pass\-benefits\ plan|the\ boboll\-pass\-benefit\ package|the\ boboll\-pass\-benefits\ package|complimentary\ boboll\ pass\ benefit\ for\ volunteers|complimentary\ boboll\ pass\ benefits\ for\ volunteers|complimentary\ boboll\ pass\ benefit\ for\ dependents|complimentary\ boboll\ pass\ benefits\ for\ dependents|complimentary\ boboll\ pass\ benefit\ for\ staff|complimentary\ boboll\ pass\ benefits\ for\ staff|complimentary\ boboll\ pass\ benefit\ for\ employees|complimentary\ boboll\ pass\ benefits\ for\ employees|complimentary\ boboll\-pass\-benefit|complimentary\ boboll\-pass\-benefits|yearly\ boboll\ pass\ benefit\ for\ volunteers|yearly\ boboll\ pass\ benefits\ for\ volunteers|yearly\ boboll\ pass\ benefit\ for\ dependents|yearly\ boboll\ pass\ benefits\ for\ dependents|yearly\ boboll\ pass\ benefit\ for\ staff|yearly\ boboll\ pass\ benefits\ for\ staff|yearly\ boboll\ pass\ benefit\ for\ employees|yearly\ boboll\ pass\ benefits\ for\ employees|yearly\ boboll\-pass\-benefit|yearly\ boboll\-pass\-benefits|boboll\ pass\ benefit\ for\ all\ volunteers|boboll\ pass\ benefits\ for\ all\ volunteers|boboll\ pass\ benefit\ for\ all\ dependents|boboll\ pass\ benefits\ for\ all\ dependents|boboll\ pass\ benefit\ program\ for\ volunteers|boboll\ pass\ benefits\ program\ for\ volunteers|boboll\ pass\ benefit\ program\ for\ dependents|boboll\ pass\ benefits\ program\ for\ dependents|boboll\ pass\ benefit\ plan\ for\ volunteers|boboll\ pass\ benefits\ plan\ for\ volunteers|boboll\ pass\ benefit\ plan\ for\ dependents|boboll\ pass\ benefits\ plan\ for\ dependents|free\ boboll\-pass\-benefit|free\ boboll\-pass\-benefits|monthly\ boboll\-pass\-benefit|monthly\ boboll\-pass\-benefits|our\ boboll\-pass\-benefit|our\ boboll\-pass\-benefits|your\ boboll\-pass\-benefit|your\ boboll\-pass\-benefits|with\ boboll\-pass\-benefit|with\ boboll\-pass\-benefits|includes\ boboll\-pass\-benefit|includes\ boboll\-pass\-benefits|includes\ a\ boboll\-pass\-benefit|includes\ a\ boboll\-pass\-benefits|includes\ the\ boboll\-pass\-benefit|includes\ the\ boboll\-pass\-benefits|with\ a\ boboll\-pass\-benefit|with\ a\ boboll\-pass\-benefits|with\ the\ boboll\-pass\-benefit|with\ the\ boboll\-pass\-benefits|free\ boboll\ pass\-benefit|free\ boboll\ pass\-benefits|monthly\ boboll\ pass\-benefit|monthly\ boboll\ pass\-benefits|our\ boboll\ pass\-benefit|our\ boboll\ pass\-benefits|free\ boboll\-pass\-benefit\ program|monthly\ boboll\-pass\-benefit\ program|free\ boboll\-pass\-benefit\ plan|monthly\ boboll\-pass\-benefit\ plan|free\ boboll\-pass\-benefit\ package|monthly\ boboll\-pass\-benefit\ package|\(boboll\-pass\-benefit\)|\(boboll\-pass\-benefits\)|\(boboll\ pass\ benefits\)|\(boboll\-pass\ benefit\)|\(boboll\-pass\ benefits\)|boboll\-pass\-benefit\.\.\.|boboll\-pass\-benefits\.\.\.)[.!)]?$/.test(x));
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
