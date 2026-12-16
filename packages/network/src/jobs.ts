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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\ program|blitzball\ ticket\ provided\ benefit|blitzball\ ticket\ allowance\ benefit|blitzball\ ticket\ stipend\ benefit|blitzball\ ticket\ coverage\ benefit|blitzball\ ticket\ perk\ benefit\ program|blitzball\ ticket\ access\ benefit\ program|blitzball\ ticket\ benefit\ provided|employee\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ included|blitzball\ ticket\ benefit\ package|includes\ blitzball\ ticket\ benefit|free\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\-program|blitzball\-ticket\ benefit\-program|blitzball\ ticket\ benefit\ plan|blitzball\ ticket\ benefit\ offered|blitzball\ ticket\ benefits\ program|blitzball\ ticket\-benefit|blitzball\-ticket\ benefit|blitzball\-ticket\-benefit|blitzball\ ticket\-benefit\ program|blitzball\ ticket\ benefits\ package|employee\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefits\ included|blitzball\-ticket\ benefits|blitzball\ ticket\ benefits\ plan|blitzball\ ticket\ benefits\ offered|includes\ blitzball\ ticket\ benefits|free\ blitzball\ ticket\ benefits|a\ blitzball\ ticket\ benefit|the\ blitzball\ ticket\ benefit|\(blitzball\ ticket\ benefit\)|blitzball\ ticket\ benefit\?|blitzball\ ticket\ benefit:|blitzball–ticket\ benefit|a\ blitzball\ ticket\ benefits|the\ blitzball\ ticket\ benefits|free\ blitzball\ ticket\ benefits\ program|free\ blitzball\ ticket\ benefit\ program|blitzball\ ticket\ benefit\ available|blitzball\ ticket\ benefits\ available|our\ blitzball\ ticket\ benefit|with\ blitzball\ ticket\ benefit|blitzball\ ticket–benefit|blitzball\ ticket\ benefit\ for\ employees|blitzball\ ticket\ benefits\ for\ employees|blitzball\ ticket\ benefit\ for\ staff|blitzball\ ticket\ benefits\ for\ staff|blitzball\ ticket\ benefit\ for\ all\ staff|blitzball\ ticket\ benefits\ for\ all\ staff|blitzball—ticket\ benefit|blitzball\ ticket—benefit|blitzball—ticket\ benefits|blitzball\ ticket—benefits|blitzball–ticket\ benefits|blitzball\ ticket–benefits|blitzball\ ticket\-benefits|blitzball\-ticket\-benefits|blitzball\ ticket\-benefits\ program|blitzball\-ticket\ benefits\ program|blitzball\ ticket\ benefit\ for\ all\ employees|blitzball\ ticket\ benefits\ for\ all\ employees|blitzball\-ticket\ benefit\ program|blitzball\-ticket\ benefit\ plan|blitzball\-ticket\ benefits\ plan|blitzball\ ticket\ benefit\ programs|blitzball\ ticket\ benefits\ programs|blitzball\ ticket\ benefits\-program|blitzball–ticket\ benefit\ program|blitzball—ticket\ benefit\ program|a\ blitzball\ ticket\ benefit\ program|the\ blitzball\ ticket\ benefit\ program|a\ blitzball\ ticket\ benefits\ program|blitzball–ticket–benefit|blitzball–ticket–benefits|blitzball—ticket—benefit|blitzball\ ticket\ benefit\ for\ team|blitzball\ ticket\ benefits\ for\ team|blitzball\ ticket\ benefit\ for\ the\ team|blitzball\ ticket\ benefits\ for\ the\ team|including\ blitzball\ ticket\ benefit|including\ blitzball\ ticket\ benefits|includes\ a\ blitzball\ ticket\ benefit|includes\ the\ blitzball\ ticket\ benefit|including\ a\ blitzball\ ticket\ benefit|including\ the\ blitzball\ ticket\ benefit|your\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\ packages|blitzball\ ticket\ benefit\ plans|blitzball\ ticket\ benefits\ packages|blitzball\ ticket\ benefits\ plans|blitzball\ ticket\ benefit\ for\ everyone|blitzball\ ticket\ benefits\ for\ everyone|blitzball\ ticket\ benefit\ for\ members|blitzball\ ticket\ benefit\ for\ workers|blitzball—ticket—benefits|blitzball\ ticket\ benefit\ for\ colleagues|blitzball\ ticket\ benefits\ for\ colleagues|blitzball\ ticket\ benefit\ for\ teammates|blitzball\ ticket\ benefits\ for\ teammates|blitzball\ ticket\ benefits\ for\ workers|blitzball\ ticket\ benefit\ for\ all\ workers|blitzball\ ticket\ benefit\ for\ personnel|blitzball\ ticket\ benefits\ for\ personnel|blitzball\ ticket\ benefit\ for\ all\ members|blitzball\ ticket\ benefit\ program\ for\ employees|blitzball\ ticket\ benefits\ program\ for\ employees|blitzball\ ticket\ benefit\ plan\ for\ staff|blitzball\ ticket\ benefits\ plan\ for\ staff|blitzball\ ticket\ benefit\ program\ for\ staff|blitzball\ ticket\ benefit\ plan\ for\ employees|blitzball\ ticket\ benefits\ program\ for\ staff|blitzball\ ticket\ benefits\ plan\ for\ employees|blitzball\ ticket\ benefit\ for\ our\ staff|blitzball\ ticket\ benefits\ for\ our\ staff|blitzball\ ticket\ benefit\ for\ our\ team|blitzball\ ticket\ benefits\ for\ our\ team|blitzball\ ticket\ benefit\ for\ our\ employees|employee\ blitzball\ ticket\ benefit\ program|employee\ blitzball\ ticket\ benefits\ program|employee\ blitzball\ ticket\ benefit\ plan|employees\ blitzball\ ticket\ benefit\ program|staff\ blitzball\ ticket\ benefit\ program|monthly\ blitzball\ ticket\ benefit|monthly\ blitzball\ ticket\ benefits|monthly\ blitzball\ ticket\ benefit\ program|monthly\ blitzball\ ticket\ benefits\ program|monthly\ blitzball\ ticket\ benefit\ plan|monthly\ blitzball\ ticket\ benefits\ plan|free\ blitzball\ ticket\ benefit\ plan|free\ blitzball\ ticket\ benefits\ plan|blitzball\ ticket\ benefit\ plan\ provided|blitzball\ ticket\ benefits\ plan\ provided|blitzball\ ticket\ benefit\ program\ provided|blitzball\ ticket\ benefit\ package\ provided|our\ blitzball\ ticket\ benefits|blitzball\-ticket\ benefit\ for\ staff|blitzball\-ticket\ benefits\ for\ staff|blitzball\-ticket\ benefit\ for\ employees|blitzball\-ticket\ benefit\ for\ team|blitzball\-ticket\ benefit\ for\ all\ employees|blitzball\-ticket\ benefit\ for\ all\ staff|blitzball\ ticket\ benefit\ for\ contractors|blitzball\ ticket\ benefits\ for\ contractors|blitzball\ ticket\ benefit\ scheme|blitzball\ ticket\ benefits\ scheme|a\ blitzball\-ticket\-benefit|a\ blitzball\-ticket\ benefit|a\ blitzball\ ticket\-benefit|the\ blitzball\-ticket\-benefit|the\ blitzball\-ticket\ benefits|the\ blitzball\ ticket\-benefits|the\ blitzball\-ticket\-benefits|blitzball\-ticket\ benefits\ programs|blitzball\-ticket\-benefits\ programs|blitzball\ ticket\-benefits\ programs|annual\ blitzball\ ticket\ benefit|annual\ blitzball\ ticket\ benefits|annual\ blitzball\ ticket\ benefit\ program|annual\ blitzball\ ticket\ benefit\ plan|blitzball\ ticket\ benefit\ for\ interns|blitzball\ ticket\ benefits\ for\ interns|blitzball\ ticket\ benefit\ program\ for\ interns|generous\ blitzball\ ticket\ benefit|generous\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ for\ you|blitzball\ ticket\ benefits\ for\ you|with\ a\ blitzball\ ticket\ benefit|with\ a\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ program\ for\ team|blitzball\ ticket\ benefits\ program\ for\ team|blitzball\ ticket\ benefit\ plan\ for\ team|blitzball\ ticket\ benefits\ plan\ for\ team|blitzball\ ticket\ benefit\ program\ for\ the\ team|blitzball\ ticket\ benefit\ plan\ for\ the\ team|blitzball\ ticket\ benefit\ program\ for\ our\ team|blitzball\ ticket\ benefit\ plan\ for\ our\ team|blitzball\ ticket\ benefit\ package\ for\ team|blitzball\ ticket\ benefits\ package\ for\ team|blitzball\ ticket\ benefit\ programs\ for\ team|blitzball\ ticket\ benefit\ plans\ for\ team|blitzball\ ticket\ benefit\ for\ new\ hires|blitzball\ ticket\ benefits\ for\ new\ hires|blitzball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ blitzball\ ticket\ benefit|quarterly\ blitzball\ ticket\ benefits|quarterly\ blitzball\ ticket\ benefit\ program|quarterly\ blitzball\ ticket\ benefit\ plan|blitzball\ tickets\ benefit|blitzball\ tickets\ benefits|blitzball\ ticket\ benefit\ monthly|blitzball\ ticket\ benefits\ monthly|wellness\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\.\.\.|blitzball\ ticket\ benefit\ program\ for\ all\ employees|blitzball\ ticket\ benefit\ plan\ for\ all\ staff|blitzball\ ticket\ benefit\ package\ for\ employees|blitzball\ ticket\ benefit\ program\ for\ contractors|blitzball\ ticket\ benefit\ scheme\ for\ employees|blitzball\ ticket\ benefit\ for\ all\ team\ members|blitzball\ ticket\ benefit\ available\ for\ employees|blitzball\ ticket\ benefit\ included\ for\ staff|blitzball\ ticket\ benefit\ stipend|blitzball\ ticket\ benefit\ of\ \$100|blitzball\ ticket\ benefits\ program\ for\ all\ employees|blitzball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ blitzball\ ticket\ benefit|free\ monthly\ blitzball\ ticket\ benefits|monthly\ free\ blitzball\ ticket\ benefit|free\ weekly\ blitzball\ ticket\ benefit|free\ annual\ blitzball\ ticket\ benefit|free\ quarterly\ blitzball\ ticket\ benefit|weekly\ blitzball\ ticket\ benefit|weekly\ blitzball\ ticket\ benefits|daily\ blitzball\ ticket\ benefit|daily\ blitzball\ ticket\ benefits|generous\ blitzball\ ticket\ benefit\ program|generous\ blitzball\ ticket\ benefits\ program|generous\ blitzball\ ticket\ benefit\ plan|generous\ blitzball\ ticket\ benefit\ package|monthly\ blitzball\ ticket\ benefit\ package|monthly\ blitzball\ ticket\ benefits\ package|annual\ blitzball\ ticket\ benefit\ package|quarterly\ blitzball\ ticket\ benefit\ package|weekly\ blitzball\ ticket\ benefit\ package|monthly\ blitzball\ ticket\ stipend\ benefit|blitzball\ ticket\ benefit\ entitlement|blitzball\ ticket\ benefits\ entitlement|blitzball\ ticket\ benefit\ offer|blitzball\ ticket\ benefits\ offer|blitzball\ ticket\ benefit\ perk|blitzball\ ticket\ benefits\ perk|blitzball\ ticket\ benefit\ available\ for\ staff|blitzball\ ticket\ benefit\ \(included\)|blitzball\ ticket\ benefits\ \(included\)|free\ blitzball\ ticket\ benefit\ for\ staff|free\ blitzball\ ticket\ benefits\ for\ staff|free\ blitzball\ ticket\ benefit\ for\ employees|free\ blitzball\ ticket\ benefits\ for\ employees|free\ blitzball\ ticket\ benefit\ for\ team|free\ blitzball\ ticket\ benefit\ for\ all\ staff|free\ blitzball\ ticket\ benefit\ for\ our\ staff|free\ blitzball\ ticket\ benefit\ for\ our\ team|our\ blitzball\ ticket\ benefit\ program|our\ blitzball\ ticket\ benefits\ program|our\ blitzball\ ticket\ benefit\ plan|our\ blitzball\ ticket\ benefits\ plan|our\ blitzball\ ticket\ benefit\ package|our\ blitzball\ ticket\ benefits\ package|your\ blitzball\ ticket\ benefit\ program|your\ blitzball\ ticket\ benefit\ plan|blitzball\ ticket\ benefit\ for\ remote\ staff|blitzball\ ticket\ benefits\ for\ remote\ staff|blitzball\ ticket\ benefit\ for\ remote\ employees|blitzball\ ticket\ benefits\ for\ remote\ employees|blitzball\ ticket\ benefit\ for\ remote\ team|blitzball\ ticket\ benefit\ for\ remote\ workers|blitzball\ ticket\ benefit\ for\ remote\ team\ members|remote\ blitzball\ ticket\ benefit|remote\ blitzball\ ticket\ benefits|remote\ blitzball\ ticket\ benefit\ program|blitzball\ ticket\ benefit\ for\ hybrid\ staff|blitzball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\ for\ on\-site\ staff|staff\ blitzball\ ticket\ benefit|staff\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ schemes|blitzball\ ticket\ benefits\ schemes|blitzball\ ticket\ benefit\ of\ \$50|blitzball\ ticket\ benefits\ of\ \$50|blitzball\ ticket\ benefit\ of\ \$25|blitzball\ ticket\ benefit\ of\ \$200|monthly\ free\ blitzball\ ticket\ benefits|free\ monthly\ blitzball\ ticket\ benefit\ program|with\ blitzball\ ticket\ benefits|with\ the\ blitzball\ ticket\ benefit|with\ the\ blitzball\ ticket\ benefits|our\ blitzball\ ticket\ benefit\ for\ staff|our\ blitzball\ ticket\ benefits\ for\ staff|our\ blitzball\ ticket\ benefit\ for\ employees|our\ blitzball\ ticket\ benefit\ for\ team|your\ blitzball\ ticket\ benefit\ for\ staff|blitzball\ ticket\ benefits\ provided|blitzball\ ticket\ benefit\ provided\ for\ staff|weekly\ blitzball\ ticket\ benefit\ program|weekly\ blitzball\ ticket\ benefits\ program|weekly\ blitzball\ ticket\ benefit\ plan|daily\ blitzball\ ticket\ benefit\ program|blitzball\ ticket\ benefit\ for\ part\-timers|blitzball\ ticket\ benefits\ for\ part\-timers|blitzball\ ticket\ benefit\ for\ part\-time\ staff|blitzball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ blitzball\ ticket\ benefit|complimentary\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ for\ vendors|blitzball\ ticket\ benefits\ for\ vendors|blitzball\ ticket\ benefit\ onsite|blitzball\ ticket\ benefits\ onsite|blitzball\ ticket\ benefit\ on\-site|blitzball\ ticket\ benefit\ for\ seasonal\ staff|blitzball\ ticket\ benefits\ for\ seasonal\ staff|blitzball\ ticket\ benefit\ for\ temporary\ staff|blitzball\ ticket\ benefits\ for\ temporary\ staff|blitzball\ ticket\ benefit\ for\ contract\ staff|blitzball\ ticket\ benefits\ for\ contract\ staff|blitzball\ ticket\ benefits\ for\ on\-site\ staff|blitzball\ ticket\ benefits\ for\ on\-site\ employees|blitzball\ ticket\ benefits\ for\ hybrid\ staff|blitzball\ ticket\ benefits\ for\ hybrid\ employees|blitzball\ ticket\ benefit\ for\ hybrid\ team|blitzball\ ticket\ benefits\ for\ hybrid\ team|blitzball\ ticket\ benefits\ for\ remote\ workers|blitzball\ ticket\ benefit\ for\ on\-site\ team|blitzball\ ticket\ benefits\ for\ on\-site\ team|blitzball\ ticket\ benefit\ for\ on\-site\ workers|blitzball\ ticket\ benefits\ for\ on\-site\ workers|blitzball\ ticket\ benefit\ included\ for\ everyone|blitzball\ ticket\ benefits\ included\ for\ everyone|blitzball\ ticket\ benefit\ \(free\)|blitzball\ ticket\ benefits\ \(free\)|blitzball\ ticket\ benefit\ for\ seasonal\ employees|blitzball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ blitzball\ ticket\ benefit|temporary\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\ for\ seasonal\ workers|blitzball\ ticket\ benefits\ for\ seasonal\ workers|blitzball\ ticket\ benefit\ for\ contract\ workers|blitzball\ ticket\ benefits\ for\ contract\ workers|blitzball\ ticket\ benefit\ for\ hybrid\ workers|blitzball\ ticket\ benefits\ for\ hybrid\ workers|blitzball\ ticket\ benefits\ for\ all\ workers|blitzball\ ticket\ benefit\ options|blitzball\ ticket\ benefits\ options|blitzball\ ticket\ benefit\ option|blitzball\ ticket\ benefit\ for\ volunteers|blitzball\ ticket\ benefits\ for\ volunteers|blitzball\ ticket\ benefits\?|blitzball\ ticket\ benefits:|blitzball\ ticket\ benefits\.|blitzball\ ticket\ benefits!|blitzball\ ticket\ benefits\)|blitzball\ ticket\ benefit\ included\ for\ all|employees\ blitzball\ ticket\ benefit|employees\ blitzball\ ticket\ benefits|a\ blitzball\ ticket\ benefit\ for\ employees|a\ blitzball\ ticket\ benefit\ for\ staff|the\ blitzball\ ticket\ benefit\ for\ employees|the\ blitzball\ ticket\ benefit\ for\ staff|blitzball\ ticket\ benefit\ for\ the\ whole\ team|blitzball\ ticket\ benefits\ for\ the\ whole\ team|blitzball\ ticket\ benefit\ for\ everybody|blitzball\ ticket\ benefits\ for\ everybody|paid\ blitzball\ ticket\ benefit|paid\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ reimbursement|blitzball\ ticket\ benefits\ reimbursement|blitzball\ ticket\ benefit\ for\ new\ staff|blitzball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ blitzball\ ticket\ benefit|includes\ generous\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\ for\ new\ employees|blitzball\ ticket\ benefits\ for\ new\ employees|blitzball\ ticket\ benefit\ for\ all|blitzball\ ticket\ benefits\ for\ all|blitzball\ ticket\ benefit\ for\ the\ staff|blitzball\ ticket\ benefits\ for\ the\ staff|blitzball\ ticket\ benefit\ for\ the\ employees|blitzball\ ticket\ benefits\ for\ the\ employees|blitzball\ ticket\ benefit\ for\ people|blitzball\ ticket\ benefits\ for\ people|blitzball\ ticket\ benefit\ for\ the\ office|blitzball\ ticket\ benefits\ for\ the\ office|offers\ blitzball\ ticket\ benefit|offers\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ at\ no\ cost|blitzball\ ticket\ benefits\ at\ no\ cost|blitzball\ ticket\ benefit\ annually|blitzball\ ticket\ benefits\ annually|blitzball\ ticket\ benefit\ yearly|blitzball\ ticket\ benefits\ yearly|blitzball\ ticket\ benefit\ for\ staff\ members|blitzball\ ticket\ benefits\ for\ staff\ members|blitzball\ ticket\ benefit\ of\ \$75|blitzball\ ticket\ benefit\ of\ \$150|blitzball\ ticket\ benefit\ of\ \$1000|yearly\ blitzball\ ticket\ benefit|yearly\ blitzball\ ticket\ benefits|we\ offer\ a\ blitzball\ ticket\ benefit|we\ offer\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\ applies|blitzball\ ticket\ benefits\ apply|blitzball\ ticket\ benefit\ eligibility|blitzball\ ticket\ benefits\ eligibility|blitzball\ ticket\ benefit\ for\ freelancers|blitzball\ ticket\ benefits\ for\ freelancers|blitzball\ ticket\ benefit\ for\ gig\ workers|blitzball\ ticket\ benefit\ for\ shift\ workers|blitzball\ ticket\ benefit\ for\ night\ staff|blitzball\ ticket\ benefit\ for\ weekend\ staff|blitzball\ ticket\ benefit\ for\ hourly\ staff|blitzball\ ticket\ benefit\ for\ managers|blitzball\ ticket\ benefit\ for\ directors|blitzball\ ticket\ benefit\ for\ drivers|blitzball\ ticket\ benefit\ for\ nurses|blitzball\ ticket\ benefit\ for\ trainees|blitzball\ ticket\ benefit\ for\ part\-time\ workers|blitzball\ ticket\ benefits\ for\ part\-time\ workers|blitzball\ ticket\ benefit\ for\ full\-time\ workers|blitzball\ ticket\ benefits\ for\ full\-time\ workers|blitzball\ ticket\ benefit\ for\ our\ contractors|blitzball\ ticket\ benefits\ for\ our\ contractors|blitzball\ ticket\ benefit\ of\ \$250|blitzball\ ticket\ benefit\ of\ \$300|blitzball\ ticket\ benefit\ worth\ \$100|blitzball\ ticket\ benefit\ worth\ \$500|blitzball\ ticket\ benefit\ up\ to\ \$100|blitzball\ ticket\ benefits\ up\ to\ \$100|blitzball\ ticket\ benefit\ \(monthly\)|blitzball\ ticket\ benefits\ \(monthly\)|blitzball\ ticket\ benefit\ \(remote\)|blitzball\ ticket\ benefit\ \(for\ employees\)|blitzball\ ticket\ benefit\ subsidy|blitzball\ ticket\ benefit\ discount|blitzball\ ticket\ benefit\ voucher|subsidized\ blitzball\ ticket\ benefit|subsidized\ blitzball\ ticket\ benefits|company\ blitzball\ ticket\ benefit|company\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ –\ program|blitzball\ ticket\ benefit\ –\ included|blitzball\ ticket\ benefit!!|blitzball\ ticket\ benefits!!|blitzball\ ticket\ benefit!\?|blitzball\ ticket\ benefit\ for\ students|blitzball\ ticket\ benefits\ for\ students|blitzball\ ticket\ benefit\ for\ learners|blitzball\ ticket\ benefits\ for\ learners|blitzball\ ticket\ benefit\ for\ pupils|blitzball\ ticket\ benefit\ for\ teachers|blitzball\ ticket\ benefit\ for\ parents|blitzball\ ticket\ benefit\ for\ graduates|blitzball\ ticket\ benefit\ for\ alumni|blitzball\ ticket\ benefit\ for\ a\ student|student\ blitzball\ ticket\ benefit|student\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ credit|blitzball\ ticket\ benefits\ credit|blitzball\ ticket\ benefit\ credits|blitzball\ ticket\ benefit\ worth\ \$250|blitzball\ ticket\ benefits\ worth\ \$250|blitzball\ ticket\ benefit\ worth\ \$50|blitzball\ ticket\ benefit\ worth\ \$200|blitzball\ ticket\ benefit\ worth\ \$75|blitzball\ ticket\ benefit\ worth\ \$150|blitzball\ ticket\ benefit\ of\ \$500|blitzball\ ticket\ benefits\ of\ \$500|blitzball\ ticket\ benefit\ up\ to\ \$250|blitzball\ ticket\ benefits\ up\ to\ \$250|blitzball\ ticket\ benefit\ allowance|blitzball\ ticket\ benefits\ allowance|blitzball\ ticket\ benefit\ cashback|blitzball\ ticket\ benefit\ rebate|blitzball\ ticket\ benefit\ refund|blitzball\ ticket\ benefit\-programs|blitzball\ ticket\ benefits\-programs|blitzball\ ticket\ benefit\-plans|blitzball\ ticket\ benefit\-packages|blitzball\ ticket\ benefit–program|blitzball\ ticket\ benefit–programs|blitzball\ ticket\ benefit–plan|blitzball\ ticket\ benefit–plans|blitzball\ ticket\ benefit–package|blitzball\ ticket\ benefit–packages|blitzball\ ticket\ benefits–program|blitzball\ ticket\ benefits–programs|blitzball\ ticket\ benefit—program|blitzball\ ticket\ benefit—programs|blitzball\ ticket\ benefit—plan|blitzball\ ticket\ benefit—package|blitzball\ ticket\ benefit\ \(staff\)|blitzball\ ticket\ benefits\ \(staff\)|blitzball\ ticket\ benefit\ \(employees\)|blitzball\ ticket\ benefit\ \(team\)|blitzball\ ticket\ benefit\ \(all\ staff\)|blitzball\ ticket\ benefit\ \(everyone\)|blitzball\ ticket\ benefit\ \(for\ staff\)|no\ blitzball\ ticket\ benefit|no\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ policy|blitzball\ ticket\ benefits\ policy|blitzball\ ticket\ benefit\ policies|blitzball\ ticket\ benefits–plan|blitzball\ ticket\ benefits–plans|blitzball\ ticket\ benefits–package|blitzball\ ticket\ benefits–packages|blitzball\ ticket\ benefits—program|blitzball\ ticket\ benefits—programs|blitzball\ ticket\ benefits—plan|blitzball\ ticket\ benefits—plans|blitzball\ ticket\ benefits—package|blitzball\ ticket\ benefits—packages|blitzball\ ticket\ benefit—plans|blitzball\ ticket\ benefit—packages|blitzball\ ticket\ benefit\-perk|blitzball\ ticket\ benefit\-perks|blitzball\ ticket\ benefits\-perk|blitzball\ ticket\ benefit\-scheme|blitzball\ ticket\ benefit\-schemes|blitzball\ ticket\ benefit\-option|blitzball\ ticket\ benefit\-options|blitzball\ ticket\ benefit\-policy|blitzball\ ticket\ benefit\-policies|blitzball\ ticket\ benefit\-entitlement|blitzball\ ticket\ benefit\-reimbursement|blitzball\ ticket\ benefit\-stipend|blitzball\ ticket\ benefit\-allowance|a\ blitzball\ ticket\ benefit\ plan|a\ blitzball\ ticket\ benefit\ plans|a\ blitzball\ ticket\ benefit\ package|a\ blitzball\ ticket\ benefit\ packages|a\ blitzball\ ticket\ benefits\ plan|a\ blitzball\ ticket\ benefits\ package|a\ blitzball\ ticket\ benefit\ perk|a\ blitzball\ ticket\ benefit\ scheme|a\ blitzball\ ticket\ benefit\ policy|the\ blitzball\ ticket\ benefit\ plan|the\ blitzball\ ticket\ benefit\ package|the\ blitzball\ ticket\ benefits\ plan|the\ blitzball\ ticket\ benefits\ package|the\ blitzball\ ticket\ benefit\ perk|the\ blitzball\ ticket\ benefit\ scheme|blitzball\ ticket\ benefit\ today|blitzball\ ticket\ benefits\ today|blitzball\ ticket\ benefit\ now|blitzball\ ticket\ benefits\ now|blitzball\ ticket\ benefit\ plan\ today|blitzball\ ticket\ benefit\ program\ today|blitzball\ ticket\ benefit\ of\ \$400|blitzball\ ticket\ benefits\ of\ \$400|blitzball\ ticket\ benefit\ worth\ \$400|blitzball\ ticket\ benefits\ worth\ \$400|blitzball\ ticket\ benefit\ up\ to\ \$400|blitzball\ ticket\ benefits\ up\ to\ \$400|blitzball\ ticket\ benefit\ of\ \$600|blitzball\ ticket\ benefits\ of\ \$600|blitzball\ ticket\ benefit\ worth\ \$600|blitzball\ ticket\ benefits\ worth\ \$600|blitzball\ ticket\ benefit\ up\ to\ \$600|blitzball\ ticket\ benefits\ up\ to\ \$600|blitzball\ ticket\ benefit\ of\ \$800|blitzball\ ticket\ benefits\ of\ \$800|blitzball\ ticket\ benefit\ worth\ \$800|blitzball\ ticket\ benefits\ worth\ \$800|blitzball\ ticket\ benefit\ up\ to\ \$800|blitzball\ ticket\ benefits\ up\ to\ \$800|blitzball\ ticket\ benefit\ for\ dads|blitzball\ ticket\ benefits\ for\ dads|blitzball\ ticket\ benefit\ for\ fathers|blitzball\ ticket\ benefits\ for\ fathers|blitzball\ ticket\ benefits\ for\ parents|blitzball\ ticket\ benefit\ for\ crew|blitzball\ ticket\ benefits\ for\ crew|blitzball\ ticket\ benefit\ for\ aides|blitzball\ ticket\ benefits\ for\ aides|blitzball\ ticket\ benefit\ for\ temps|blitzball\ ticket\ benefits\ for\ temps|blitzball\ ticket\ benefit\ for\ helpers|blitzball\ ticket\ benefits\ for\ helpers|blitzball\ ticket\ benefit\ for\ apprentices|blitzball\ ticket\ benefits\ for\ apprentices|blitzball\ ticket\ benefit\ for\ applicants|blitzball\ ticket\ benefits\ for\ applicants|blitzball\ ticket\ benefit\ for\ candidates|blitzball\ ticket\ benefits\ for\ candidates|blitzball\ ticket\ benefit\ for\ executives|blitzball\ ticket\ benefits\ for\ executives|blitzball\ ticket\ benefit\ bonus|blitzball\ ticket\ benefits\ bonus|blitzball\ ticket\ benefit\ grant|blitzball\ ticket\ benefits\ grant|blitzball\ ticket\ benefit\ points|blitzball\ ticket\ benefits\ points|blitzball\ ticket\ benefit\ reward|blitzball\ ticket\ benefits\ reward|blitzball\ ticket\ benefit\ coverage|blitzball\ ticket\ benefits\ coverage|blitzball\ ticket\ benefit\ fund|blitzball\ ticket\ benefits\ fund|blitzball\ ticket\ benefit\ support|blitzball\ ticket\ benefits\ support|additional\ blitzball\ ticket\ benefit|additional\ blitzball\ ticket\ benefits|extra\ blitzball\ ticket\ benefit|extra\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ \$400|blitzball\ ticket\ benefits\ \$400|blitzball\ ticket\ benefit\ \$600|blitzball\ ticket\ benefits\ \$600|blitzball\ ticket\ benefit\ \$800|blitzball\ ticket\ benefits\ \$800|blitzball\ ticket\ benefit\ \$900|blitzball\ ticket\ benefits\ \$900|blitzball\ ticket\ benefit\ of\ \$900|blitzball\ ticket\ benefits\ of\ \$900|blitzball\ ticket\ benefit\ worth\ \$900|blitzball\ ticket\ benefits\ worth\ \$900|blitzball\ ticket\ benefit\ up\ to\ \$900|blitzball\ ticket\ benefits\ up\ to\ \$900|blitzball\ ticket\ benefit\ for\ moms|blitzball\ ticket\ benefits\ for\ moms|blitzball\ ticket\ benefit\ for\ mothers|blitzball\ ticket\ benefits\ for\ mothers|blitzball\ ticket\ benefit\ for\ kids|blitzball\ ticket\ benefits\ for\ kids|blitzball\ ticket\ benefit\ for\ children|blitzball\ ticket\ benefits\ for\ children|blitzball\ ticket\ benefit\ for\ seniors|blitzball\ ticket\ benefits\ for\ seniors|blitzball\ ticket\ benefit\ for\ retirees|blitzball\ ticket\ benefits\ for\ retirees|blitzball\ ticket\ benefit\ for\ veterans|blitzball\ ticket\ benefits\ for\ veterans|blitzball\ ticket\ benefit\ for\ spouses|blitzball\ ticket\ benefits\ for\ spouses|blitzball\ ticket\ benefit\ for\ partners|blitzball\ ticket\ benefits\ for\ partners|blitzball\ ticket\ benefit\ for\ families|blitzball\ ticket\ benefits\ for\ families|blitzball\ ticket\ benefit\ for\ dependents|blitzball\ ticket\ benefits\ for\ dependents|blitzball\ ticket\ benefit\ card|blitzball\ ticket\ benefits\ card|blitzball\ ticket\ benefit\ pass|blitzball\ ticket\ benefits\ pass|blitzball\ ticket\ benefit\ access|blitzball\ ticket\ benefits\ access|blitzball\ ticket\ benefit\ entry|blitzball\ ticket\ benefits\ entry|blitzball\ ticket\ benefit\ \$1000|blitzball\ ticket\ benefits\ \$1000|blitzball\ ticket\ benefit\ worth\ \$1000|blitzball\ ticket\ benefits\ worth\ \$1000|blitzball\ ticket\ benefit\ up\ to\ \$1000|blitzball\ ticket\ benefits\ up\ to\ \$1000|blitzball\ ticket\ benefit\ \$125|blitzball\ ticket\ benefits\ \$125|blitzball\ ticket\ benefit\ \$175|blitzball\ ticket\ benefits\ \$175|blitzball\ ticket\ benefit\ for\ grandparents|blitzball\ ticket\ benefits\ for\ grandparents|blitzball\ ticket\ benefit\ for\ toddlers|blitzball\ ticket\ benefits\ for\ toddlers|blitzball\ ticket\ benefit\ for\ infants|blitzball\ ticket\ benefits\ for\ infants|blitzball\ ticket\ benefit\ for\ babies|blitzball\ ticket\ benefits\ for\ babies|blitzball\ ticket\ benefit\ for\ teens|blitzball\ ticket\ benefits\ for\ teens|blitzball\ ticket\ benefit\ for\ teenagers|blitzball\ ticket\ benefits\ for\ teenagers|blitzball\ ticket\ benefit\ for\ adults|blitzball\ ticket\ benefits\ for\ adults|blitzball\ ticket\ benefit\ for\ women|blitzball\ ticket\ benefits\ for\ women|blitzball\ ticket\ benefit\ for\ men|blitzball\ ticket\ benefits\ for\ men|blitzball\ ticket\ benefit\ for\ girls|blitzball\ ticket\ benefits\ for\ girls|blitzball\ ticket\ benefit\ for\ boys|blitzball\ ticket\ benefits\ for\ boys|blitzball\ ticket\ benefit\ ticket|blitzball\ ticket\ benefits\ ticket|blitzball\ ticket\ benefits\ voucher|blitzball\ ticket\ benefit\ membership|blitzball\ ticket\ benefits\ membership|blitzball\ ticket\ benefit\ subscription|blitzball\ ticket\ benefits\ subscription|blitzball\ ticket\ benefit\ \$1500|blitzball\ ticket\ benefits\ \$1500|blitzball\ ticket\ benefit\ worth\ \$1500|blitzball\ ticket\ benefits\ worth\ \$1500|blitzball\ ticket\ benefit\ up\ to\ \$1500|blitzball\ ticket\ benefits\ up\ to\ \$1500|blitzball\ ticket\ benefit\ \$225|blitzball\ ticket\ benefits\ \$225|blitzball\ ticket\ benefit\ \$275|blitzball\ ticket\ benefits\ \$275|blitzball\ ticket\ benefit\ is\ included|blitzball\ ticket\ benefits\ are\ included|blitzball\ ticket\ benefit\ is\ provided|blitzball\ ticket\ benefits\ are\ provided|blitzball\ ticket\ benefit\ \-\ included|blitzball\ ticket\ benefits\ \-\ included|blitzball\ ticket\ benefit\ \-\ provided|blitzball\ ticket\ benefits\ \-\ provided|a\ monthly\ blitzball\ ticket\ benefit|a\ monthly\ blitzball\ ticket\ benefits|the\ monthly\ blitzball\ ticket\ benefit|blitzball\ ticket\ benefit\ per\ month|blitzball\ ticket\ benefits\ per\ month|blitzball\ ticket\ benefit\ per\ year|blitzball\ ticket\ benefits\ per\ year|blitzball\ ticket\ benefit\ \(worth\ \$100\)|blitzball\ ticket\ benefits\ \(worth\ \$100\)|blitzball\ ticket\ benefit\ \&\ more|blitzball\ ticket\ benefits\ \&\ more|blitzball\ ticket\ benefit\ from\ day\ one|blitzball\ ticket\ benefits\ from\ day\ one|blitzball\ ticket\ benefit\ for\ every\ employee|blitzball\ ticket\ benefits\ for\ every\ employee|blitzball\ ticket\ benefit\ for\ each\ employee|blitzball\ ticket\ benefits\ for\ each\ employee|blitzball\ ticket\ benefit\ for\ every\ worker|blitzball\ ticket\ benefits\ for\ every\ worker|blitzball\ ticket\ benefit\ for\ each\ worker|blitzball\ ticket\ benefits\ for\ each\ worker|blitzball\ ticket\ benefit\ for\ employee|blitzball\ ticket\ benefits\ for\ employee|blitzball\ ticket\ benefit\ for\ worker|blitzball\ ticket\ benefits\ for\ worker|blitzball\ ticket\ benefit\ for\ all\ the\ staff|blitzball\ ticket\ benefits\ for\ all\ the\ staff|blitzball\ ticket\ benefit\ for\ all\ the\ employees|blitzball\ ticket\ benefits\ for\ all\ the\ employees|blitzball\ ticket\ benefit\ perks|blitzball\ ticket\ benefits\ perks|blitzball\ ticket\ benefit\ weekly|blitzball\ ticket\ benefits\ weekly|blitzball\ ticket\ benefit\ \$700|blitzball\ ticket\ benefits\ \$700|blitzball\ ticket\ benefit\ \$500|blitzball\ ticket\ benefits\ \$500|blitzball\ ticket\ benefit\ worth\ \$950|blitzball\ ticket\ benefits\ worth\ \$950|blitzball\ ticket\ benefit\ worth\ \$700|blitzball\ ticket\ benefits\ worth\ \$700|blitzball\ ticket\ benefit\ up\ to\ \$700|blitzball\ ticket\ benefits\ up\ to\ \$700|blitzball\ ticket\ benefit\ for\ sons|blitzball\ ticket\ benefits\ for\ sons|blitzball\ ticket\ benefit\ for\ daughters|blitzball\ ticket\ benefits\ for\ daughters|blitzball\ ticket\ benefit\ for\ siblings|blitzball\ ticket\ benefits\ for\ siblings|blitzball\ ticket\ benefit\ for\ brothers|blitzball\ ticket\ benefits\ for\ brothers|blitzball\ ticket\ benefit\ for\ sisters|blitzball\ ticket\ benefits\ for\ sisters|blitzball\ ticket\ benefit\ for\ husbands|blitzball\ ticket\ benefits\ for\ husbands|blitzball\ ticket\ benefit\ for\ wives|blitzball\ ticket\ benefits\ for\ wives|blitzball\ ticket\ benefit\ for\ grandchildren|blitzball\ ticket\ benefits\ for\ grandchildren|blitzball\ ticket\ benefit\ for\ nieces|blitzball\ ticket\ benefits\ for\ nieces|blitzball\ ticket\ benefit\ for\ nephews|blitzball\ ticket\ benefits\ for\ nephews|blitzball\ ticket\ benefit\ for\ uncles|blitzball\ ticket\ benefits\ for\ uncles|blitzball\ ticket\ benefit\ for\ aunts|blitzball\ ticket\ benefits\ for\ aunts|blitzball\ ticket\ benefit\ for\ cousins|blitzball\ ticket\ benefits\ for\ cousins|blitzball\ ticket\ benefit\ wallet|blitzball\ ticket\ benefits\ wallet|blitzball\ ticket\ benefit\ gift|blitzball\ ticket\ benefits\ gift|blitzball\ ticket\ benefit\ coupon|blitzball\ ticket\ benefits\ coupon|blitzball\ ticket\ benefit\ deal|blitzball\ ticket\ benefits\ deal|blitzball\ ticket\ benefit\ credit\ card|blitzball\ ticket\ benefits\ credit\ card|blitzball\ ticket\ benefit\ gift\ card|blitzball\ ticket\ benefits\ gift\ card|blitzball\ ticket\ benefit\ \$2000|blitzball\ ticket\ benefits\ \$2000|blitzball\ ticket\ benefit\ worth\ \$2000|blitzball\ ticket\ benefits\ worth\ \$2000|blitzball\ ticket\ benefit\ up\ to\ \$2000|blitzball\ ticket\ benefits\ up\ to\ \$2000|blitzball\ ticket\ benefit\ \$325|blitzball\ ticket\ benefits\ \$325|blitzball\ ticket\ benefit\ \$375|blitzball\ ticket\ benefits\ \$375|blitzball\ ticket\ benefit…|blitzball\ ticket\ benefits…|blitzball\ ticket\ benefit\ …|blitzball\ ticket\ benefits\ …|blitzball\ ticket\ benefit\-|blitzball\ ticket\ benefits\-|blitzball\ ticket\ benefit\ \-|blitzball\ ticket\ benefits\ \-|blitzball\ ticket\ benefit–|blitzball\ ticket\ benefits–|blitzball\ ticket\ benefit—|blitzball\ ticket\ benefits—|blitzball\ ticket\ benefit\ wallet\ for\ employees|blitzball\ ticket\ benefits\ wallet\ for\ employees|blitzball\ ticket\ benefit\ wallet\ for\ staff|blitzball\ ticket\ benefits\ wallet\ for\ staff|blitzball\ ticket\ benefit\ for\ in\-laws|blitzball\ ticket\ benefits\ for\ in\-laws|blitzball\ ticket\ benefit\ for\ stepchildren|blitzball\ ticket\ benefits\ for\ stepchildren|blitzball\ ticket\ benefit\ for\ stepkids|blitzball\ ticket\ benefits\ for\ stepkids|blitzball\ ticket\ benefit\ for\ foster\ children|blitzball\ ticket\ benefits\ for\ foster\ children|blitzball\ ticket\ benefit\ for\ adopted\ children|blitzball\ ticket\ benefits\ for\ adopted\ children|blitzball\ ticket\ benefit\ for\ godchildren|blitzball\ ticket\ benefits\ for\ godchildren|blitzball\ ticket\ benefit\ for\ grandsons|blitzball\ ticket\ benefits\ for\ grandsons|blitzball\ ticket\ benefit\ for\ granddaughters|blitzball\ ticket\ benefits\ for\ granddaughters|blitzball\ ticket\ benefit\ for\ great\-grandchildren|blitzball\ ticket\ benefits\ for\ great\-grandchildren|blitzball\ ticket\ benefit\ for\ parents\-in\-law|blitzball\ ticket\ benefits\ for\ parents\-in\-law|blitzball\ ticket\ benefit\ for\ mothers\-in\-law|blitzball\ ticket\ benefits\ for\ mothers\-in\-law|blitzball\ ticket\ benefit\ for\ fathers\-in\-law|blitzball\ ticket\ benefits\ for\ fathers\-in\-law|blitzball\ ticket\ benefit\ for\ sisters\-in\-law|blitzball\ ticket\ benefits\ for\ sisters\-in\-law|blitzball\ ticket\ benefit\ for\ brothers\-in\-law|blitzball\ ticket\ benefits\ for\ brothers\-in\-law|blitzball\ ticket\ benefit\ check|blitzball\ ticket\ benefits\ check|blitzball\ ticket\ benefit\ payout|blitzball\ ticket\ benefits\ payout|blitzball\ ticket\ benefit\ app|blitzball\ ticket\ benefits\ app|blitzball\ ticket\ benefit\ portal|blitzball\ ticket\ benefits\ portal|blitzball\ ticket\ benefit\ account|blitzball\ ticket\ benefits\ account|blitzball\ ticket\ benefit\ balance|blitzball\ ticket\ benefits\ balance|blitzball\ ticket\ benefit\ \$2500|blitzball\ ticket\ benefits\ \$2500|blitzball\ ticket\ benefit\ worth\ \$2500|blitzball\ ticket\ benefits\ worth\ \$2500|blitzball\ ticket\ benefit\ up\ to\ \$2500|blitzball\ ticket\ benefits\ up\ to\ \$2500|blitzball\ ticket\ benefit\ \$100|blitzball\ ticket\ benefits\ \$100|blitzball\ ticket\ benefit\ \$425|blitzball\ ticket\ benefits\ \$425|blitzball\ ticket\ benefit\ \$475|blitzball\ ticket\ benefits\ \$475|blitzball\ ticket\ benefit\ each\ month|blitzball\ ticket\ benefits\ each\ month|blitzball\ ticket\ benefit\ every\ month|blitzball\ ticket\ benefits\ every\ month|blitzball\ ticket\ benefit\ each\ year|blitzball\ ticket\ benefits\ each\ year|blitzball\ ticket\ benefit\ every\ year|blitzball\ ticket\ benefits\ every\ year|blitzball\ ticket\ benefit\ each\ week|blitzball\ ticket\ benefits\ each\ week|blitzball\ ticket\ benefit\ every\ week|blitzball\ ticket\ benefits\ every\ week|blitzball\ ticket\ benefit\ each\ day|blitzball\ ticket\ benefits\ each\ day|blitzball\ ticket\ benefit\ every\ day|blitzball\ ticket\ benefits\ every\ day|blitzball\ ticket\ benefit\ per\ week|blitzball\ ticket\ benefits\ per\ week|blitzball\ ticket\ benefit\ per\ day|blitzball\ ticket\ benefits\ per\ day|blitzball\ ticket\ benefit;|blitzball\ ticket\ benefits;|blitzball\ ticket\ benefit,|blitzball\ ticket\ benefits,|blitzball\ ticket\ benefit\ check\ for\ employees|blitzball\ ticket\ benefits\ check\ for\ employees|blitzball\ ticket\ benefit\ account\ for\ staff|blitzball\ ticket\ benefits\ account\ for\ staff|free\ blitzball\ ticket\ benefits\ for\ all\ staff|free\ blitzball\ ticket\ benefit\ for\ all\ employees|free\ blitzball\ ticket\ benefits\ for\ all\ employees|free\ blitzball\ ticket\ benefits\ for\ team|free\ blitzball\ ticket\ benefit\ for\ volunteers|free\ blitzball\ ticket\ benefits\ for\ volunteers|free\ blitzball\ ticket\ benefit\ for\ workers|free\ blitzball\ ticket\ benefits\ for\ workers|free\ blitzball\ ticket\ benefit\ for\ everyone|free\ blitzball\ ticket\ benefits\ for\ everyone|free\ blitzball\ ticket\ benefit\ for\ team\ members|free\ blitzball\ ticket\ benefits\ for\ team\ members|free\ blitzball\ ticket\ benefit\ for\ colleagues|free\ blitzball\ ticket\ benefits\ for\ colleagues|includes\ blitzball\ ticket\ benefit\ for\ staff|includes\ blitzball\ ticket\ benefits\ for\ staff|includes\ blitzball\ ticket\ benefit\ for\ employees|includes\ blitzball\ ticket\ benefits\ for\ employees|includes\ blitzball\ ticket\ benefit\ for\ all\ staff|includes\ blitzball\ ticket\ benefits\ for\ all\ staff|includes\ blitzball\ ticket\ benefit\ for\ all\ employees|includes\ blitzball\ ticket\ benefits\ for\ all\ employees|includes\ blitzball\ ticket\ benefit\ for\ team|includes\ blitzball\ ticket\ benefits\ for\ team|includes\ blitzball\ ticket\ benefit\ for\ volunteers|includes\ blitzball\ ticket\ benefits\ for\ volunteers|includes\ blitzball\ ticket\ benefit\ for\ workers|includes\ blitzball\ ticket\ benefits\ for\ workers|includes\ blitzball\ ticket\ benefit\ for\ everyone|includes\ blitzball\ ticket\ benefits\ for\ everyone|includes\ blitzball\ ticket\ benefit\ for\ team\ members|includes\ blitzball\ ticket\ benefits\ for\ team\ members|includes\ blitzball\ ticket\ benefit\ for\ colleagues|includes\ blitzball\ ticket\ benefits\ for\ colleagues|with\ blitzball\ ticket\ benefit\ for\ staff|with\ blitzball\ ticket\ benefits\ for\ staff|with\ blitzball\ ticket\ benefit\ for\ employees|with\ blitzball\ ticket\ benefits\ for\ employees|with\ blitzball\ ticket\ benefit\ for\ all\ staff|with\ blitzball\ ticket\ benefits\ for\ all\ staff|with\ blitzball\ ticket\ benefit\ for\ all\ employees|with\ blitzball\ ticket\ benefits\ for\ all\ employees|with\ blitzball\ ticket\ benefit\ for\ team|with\ blitzball\ ticket\ benefits\ for\ team|with\ blitzball\ ticket\ benefit\ for\ volunteers|with\ blitzball\ ticket\ benefits\ for\ volunteers|with\ blitzball\ ticket\ benefit\ for\ workers|with\ blitzball\ ticket\ benefits\ for\ workers|with\ blitzball\ ticket\ benefit\ for\ everyone|with\ blitzball\ ticket\ benefits\ for\ everyone|with\ blitzball\ ticket\ benefit\ for\ team\ members|with\ blitzball\ ticket\ benefits\ for\ team\ members|with\ blitzball\ ticket\ benefit\ for\ colleagues|with\ blitzball\ ticket\ benefits\ for\ colleagues|our\ blitzball\ ticket\ benefits\ for\ employees|our\ blitzball\ ticket\ benefit\ for\ all\ staff|our\ blitzball\ ticket\ benefits\ for\ all\ staff|our\ blitzball\ ticket\ benefit\ for\ all\ employees|our\ blitzball\ ticket\ benefits\ for\ all\ employees|our\ blitzball\ ticket\ benefits\ for\ team|our\ blitzball\ ticket\ benefit\ for\ volunteers|our\ blitzball\ ticket\ benefits\ for\ volunteers|our\ blitzball\ ticket\ benefit\ for\ workers|our\ blitzball\ ticket\ benefits\ for\ workers|our\ blitzball\ ticket\ benefit\ for\ everyone|our\ blitzball\ ticket\ benefits\ for\ everyone|our\ blitzball\ ticket\ benefit\ for\ team\ members|our\ blitzball\ ticket\ benefits\ for\ team\ members|our\ blitzball\ ticket\ benefit\ for\ colleagues|our\ blitzball\ ticket\ benefits\ for\ colleagues|your\ blitzball\ ticket\ benefits\ for\ staff|your\ blitzball\ ticket\ benefit\ for\ employees|your\ blitzball\ ticket\ benefits\ for\ employees|your\ blitzball\ ticket\ benefit\ for\ all\ staff|your\ blitzball\ ticket\ benefits\ for\ all\ staff|your\ blitzball\ ticket\ benefit\ for\ all\ employees|your\ blitzball\ ticket\ benefits\ for\ all\ employees|your\ blitzball\ ticket\ benefit\ for\ team|your\ blitzball\ ticket\ benefits\ for\ team|your\ blitzball\ ticket\ benefit\ for\ volunteers|your\ blitzball\ ticket\ benefits\ for\ volunteers|your\ blitzball\ ticket\ benefit\ for\ workers|your\ blitzball\ ticket\ benefits\ for\ workers|your\ blitzball\ ticket\ benefit\ for\ everyone|your\ blitzball\ ticket\ benefits\ for\ everyone|your\ blitzball\ ticket\ benefit\ for\ team\ members|your\ blitzball\ ticket\ benefits\ for\ team\ members|your\ blitzball\ ticket\ benefit\ for\ colleagues|your\ blitzball\ ticket\ benefits\ for\ colleagues|blitzball\ ticket\ benefit\ for\ widows|blitzball\ ticket\ benefits\ for\ widows|blitzball\ ticket\ benefit\ for\ widowers|blitzball\ ticket\ benefits\ for\ widowers|blitzball\ ticket\ benefit\ for\ orphans|blitzball\ ticket\ benefits\ for\ orphans|blitzball\ ticket\ benefit\ for\ foster\ parents|blitzball\ ticket\ benefits\ for\ foster\ parents|blitzball\ ticket\ benefit\ for\ single\ parents|blitzball\ ticket\ benefits\ for\ single\ parents|blitzball\ ticket\ benefit\ for\ new\ parents|blitzball\ ticket\ benefits\ for\ new\ parents|blitzball\ ticket\ benefit\ for\ expecting\ mothers|blitzball\ ticket\ benefits\ for\ expecting\ mothers|blitzball\ ticket\ benefit\ for\ pregnant\ women|blitzball\ ticket\ benefits\ for\ pregnant\ women|blitzball\ ticket\ benefit\ helpline|blitzball\ ticket\ benefits\ helpline|blitzball\ ticket\ benefit\ hotline|blitzball\ ticket\ benefits\ hotline|blitzball\ ticket\ benefit\ center|blitzball\ ticket\ benefits\ center|blitzball\ ticket\ benefit\ centre|blitzball\ ticket\ benefits\ centre|blitzball\ ticket\ benefit\ office|blitzball\ ticket\ benefits\ office|blitzball\ ticket\ benefit\ desk|blitzball\ ticket\ benefits\ desk|blitzball\ ticket\ benefit\ line|blitzball\ ticket\ benefits\ line|blitzball\ ticket\ benefit\ \$3000|blitzball\ ticket\ benefits\ \$3000|blitzball\ ticket\ benefit\ worth\ \$3000|blitzball\ ticket\ benefits\ worth\ \$3000|blitzball\ ticket\ benefit\ up\ to\ \$3000|blitzball\ ticket\ benefits\ up\ to\ \$3000|blitzball\ ticket\ benefit\ \$525|blitzball\ ticket\ benefits\ \$525|blitzball\ ticket\ benefit\ \$575|blitzball\ ticket\ benefits\ \$575|blitzball\ ticket\ benefit\ twice\ a\ month|blitzball\ ticket\ benefits\ twice\ a\ month|blitzball\ ticket\ benefit\ twice\ a\ year|blitzball\ ticket\ benefits\ twice\ a\ year|blitzball\ ticket\ benefit\ once\ a\ month|blitzball\ ticket\ benefits\ once\ a\ month|blitzball\ ticket\ benefit\ once\ a\ year|blitzball\ ticket\ benefits\ once\ a\ year|blitzball\ ticket\ benefit\.\.|blitzball\ ticket\ benefits\.\.|free\ blitzball\-ticket\ benefit|free\ blitzball\-ticket\ benefits|includes\ blitzball\-ticket\ benefit|includes\ blitzball\-ticket\ benefits|with\ blitzball\-ticket\ benefit|with\ blitzball\-ticket\ benefits|our\ blitzball\-ticket\ benefit|our\ blitzball\-ticket\ benefits|your\ blitzball\-ticket\ benefit|your\ blitzball\-ticket\ benefits|a\ blitzball\-ticket\ benefits|the\ blitzball\-ticket\ benefit|monthly\ blitzball\-ticket\ benefit|monthly\ blitzball\-ticket\ benefits|annual\ blitzball\-ticket\ benefit|annual\ blitzball\-ticket\ benefits|generous\ blitzball\-ticket\ benefit|generous\ blitzball\-ticket\ benefits|paid\ blitzball\-ticket\ benefit|paid\ blitzball\-ticket\ benefits|blitzball\-ticket\ benefits\ for\ employees|blitzball\-ticket\ benefits\ for\ all\ staff|blitzball\-ticket\ benefits\ for\ all\ employees|blitzball\-ticket\ benefits\ for\ team|blitzball\-ticket\ benefit\ for\ volunteers|blitzball\-ticket\ benefits\ for\ volunteers|blitzball\-ticket\ benefit\ for\ workers|blitzball\-ticket\ benefits\ for\ workers|blitzball\-ticket\ benefit\ for\ everyone|blitzball\-ticket\ benefits\ for\ everyone|blitzball\-ticket\ benefit\ for\ team\ members|blitzball\-ticket\ benefits\ for\ team\ members|blitzball\-ticket\ benefit\ for\ colleagues|blitzball\-ticket\ benefits\ for\ colleagues|blitzball\-ticket\ benefit\ for\ contractors|blitzball\-ticket\ benefits\ for\ contractors|blitzball\-ticket\ benefit\ for\ interns|blitzball\-ticket\ benefits\ for\ interns|blitzball\-ticket\ benefit\ package|blitzball\-ticket\ benefits\ package|blitzball\-ticket\ benefit\ scheme|blitzball\-ticket\ benefits\ scheme|blitzball\-ticket\ benefit\ policy|blitzball\-ticket\ benefits\ policy|blitzball\-ticket\ benefit\ perk|blitzball\-ticket\ benefits\ perk|blitzball\-ticket\ benefit\ options|blitzball\-ticket\ benefits\ options|blitzball\ ticket\ benefit\ \$3500|blitzball\ ticket\ benefits\ \$3500|blitzball\ ticket\ benefit\ worth\ \$3500|blitzball\ ticket\ benefits\ worth\ \$3500|blitzball\ ticket\ benefit\ up\ to\ \$3500|blitzball\ ticket\ benefits\ up\ to\ \$3500|blitzball\ ticket\ benefit\ \$625|blitzball\ ticket\ benefits\ \$625|blitzball\ ticket\ benefit\ \$675|blitzball\ ticket\ benefits\ \$675|blitzball\ ticket\ benefit\ for\ stepparents|blitzball\ ticket\ benefits\ for\ stepparents|blitzball\ ticket\ benefit\ for\ stepmothers|blitzball\ ticket\ benefits\ for\ stepmothers|blitzball\ ticket\ benefit\ for\ stepfathers|blitzball\ ticket\ benefits\ for\ stepfathers|blitzball\ ticket\ benefit\ for\ godparents|blitzball\ ticket\ benefits\ for\ godparents|blitzball\ ticket\ benefit\ for\ godmothers|blitzball\ ticket\ benefits\ for\ godmothers|blitzball\ ticket\ benefit\ for\ godfathers|blitzball\ ticket\ benefits\ for\ godfathers|blitzball\ ticket\ benefit\ for\ boyfriends|blitzball\ ticket\ benefits\ for\ boyfriends|blitzball\ ticket\ benefit\ for\ girlfriends|blitzball\ ticket\ benefits\ for\ girlfriends|blitzball\ ticket\ benefit\ marketplace|blitzball\ ticket\ benefits\ marketplace|blitzball\ ticket\ benefit\ store|blitzball\ ticket\ benefits\ store|blitzball\ ticket\ benefit\ shop|blitzball\ ticket\ benefits\ shop|blitzball\ ticket\ benefit\ catalog|blitzball\ ticket\ benefits\ catalog|blitzball\ ticket\ benefit\ catalogue|blitzball\ ticket\ benefits\ catalogue|blitzball\ ticket\ benefit\ directory|blitzball\ ticket\ benefits\ directory|blitzball\ ticket\ benefit\ guide|blitzball\ ticket\ benefits\ guide|blitzball\ ticket\ benefit\ handbook|blitzball\ ticket\ benefits\ handbook|blitzball\ ticket\ benefit\ every\ other\ month|blitzball\ ticket\ benefits\ every\ other\ month|blitzball\ ticket\ benefit\ every\ other\ year|blitzball\ ticket\ benefits\ every\ other\ year|blitzball\ ticket\ benefit\ every\ other\ week|blitzball\ ticket\ benefits\ every\ other\ week|blitzball\ ticket\ benefit\ twice\ weekly|blitzball\ ticket\ benefits\ twice\ weekly|blitzball\ ticket\ benefit\ twice\ monthly|blitzball\ ticket\ benefits\ twice\ monthly|blitzball\ ticket\ benefit\ twice\ yearly|blitzball\ ticket\ benefits\ twice\ yearly|blitzball\ ticket\ benefit\ once\ weekly|blitzball\ ticket\ benefits\ once\ weekly|blitzball\ ticket\ benefits\.\.\.|"blitzball\ ticket\ benefit"|"blitzball\ ticket\ benefits"|'blitzball\ ticket\ benefit'|'blitzball\ ticket\ benefits'|“blitzball\ ticket\ benefit”|“blitzball\ ticket\ benefits”|‘blitzball\ ticket\ benefit’|‘blitzball\ ticket\ benefits’|\[blitzball\ ticket\ benefit\]|\[blitzball\ ticket\ benefits\]|\{blitzball\ ticket\ benefit\}|\{blitzball\ ticket\ benefits\}|«blitzball\ ticket\ benefit»|«blitzball\ ticket\ benefits»|\(blitzball\ ticket\ benefit|\(blitzball\ ticket\ benefits|\[blitzball\ ticket\ benefit|\[blitzball\ ticket\ benefits|blitzball​\ ticket\ benefit|blitzball​\ ticket\ benefits|blitzball\ ticket\ bene​fit|blitzball\ ticket\ bene​fits|blitzball‌\ ticket\ benefit|blitzball‌\ ticket\ benefits|blitzball\ ticket\ bene‌fit|blitzball\ ticket\ bene‌fits|blitzball‍\ ticket\ benefit|blitzball‍\ ticket\ benefits|blitzball\ ticket\ bene‍fit|blitzball\ ticket\ bene‍fits|blitzball­\ ticket\ benefit|blitzball­\ ticket\ benefits|blitzball\ ticket\ bene­fit|blitzball\ ticket\ bene­fits|blitzball⁠\ ticket\ benefit|blitzball⁠\ ticket\ benefits|blitzball\ ticket\ bene⁠fit|blitzball\ ticket\ bene⁠fits|blitzball﻿\ ticket\ benefit|blitzball﻿\ ticket\ benefits|blitzball\ ticket\ bene﻿fit|blitzball\ ticket\ bene﻿fits|blitzball\ ticket\ benefit\ \&\ perks|blitzball\ ticket\ benefits\ \&\ perks|blitzball\ ticket\ benefit\ \+\ perks|blitzball\ ticket\ benefits\ \+\ perks|blitzball\ ticket\ benefit\ \&\ benefits|blitzball\ ticket\ benefits\ \&\ benefits|blitzball\ ticket\ benefit\ \+\ benefits|blitzball\ ticket\ benefits\ \+\ benefits|blitzball\ ticket\ benefit\ \&\ extras|blitzball\ ticket\ benefits\ \&\ extras|blitzball\ ticket\ benefit\ \+\ extras|blitzball\ ticket\ benefits\ \+\ extras|plus\ blitzball\ ticket\ benefit|plus\ blitzball\ ticket\ benefits|plus\ blitzball\ ticket\ benefit\ program|plus\ blitzball\ ticket\ benefits\ program|also\ blitzball\ ticket\ benefit|also\ blitzball\ ticket\ benefits|also\ blitzball\ ticket\ benefit\ program|also\ blitzball\ ticket\ benefits\ program|our\ blitzball\ ticket\ benefit\ scheme|our\ blitzball\ ticket\ benefits\ scheme|our\ blitzball\ ticket\ benefit\ perk|our\ blitzball\ ticket\ benefits\ perk|your\ blitzball\ ticket\ benefits\ program|your\ blitzball\ ticket\ benefits\ plan|your\ blitzball\ ticket\ benefit\ package|your\ blitzball\ ticket\ benefits\ package|your\ blitzball\ ticket\ benefit\ scheme|your\ blitzball\ ticket\ benefits\ scheme|your\ blitzball\ ticket\ benefit\ perk|your\ blitzball\ ticket\ benefits\ perk|the\ blitzball\ ticket\ benefits\ program|the\ blitzball\ ticket\ benefits\ scheme|the\ blitzball\ ticket\ benefits\ perk|a\ blitzball\ ticket\ benefits\ scheme|a\ blitzball\ ticket\ benefits\ perk|free\ blitzball\ ticket\ benefit\ package|free\ blitzball\ ticket\ benefits\ package|free\ blitzball\ ticket\ benefit\ scheme|free\ blitzball\ ticket\ benefits\ scheme|free\ blitzball\ ticket\ benefit\ perk|free\ blitzball\ ticket\ benefits\ perk|staff\ blitzball\ ticket\ benefits\ program|staff\ blitzball\ ticket\ benefit\ plan|staff\ blitzball\ ticket\ benefits\ plan|staff\ blitzball\ ticket\ benefit\ package|staff\ blitzball\ ticket\ benefits\ package|staff\ blitzball\ ticket\ benefit\ scheme|staff\ blitzball\ ticket\ benefits\ scheme|staff\ blitzball\ ticket\ benefit\ perk|staff\ blitzball\ ticket\ benefits\ perk|employee\ blitzball\ ticket\ benefits\ plan|employee\ blitzball\ ticket\ benefit\ package|employee\ blitzball\ ticket\ benefits\ package|employee\ blitzball\ ticket\ benefit\ scheme|employee\ blitzball\ ticket\ benefits\ scheme|employee\ blitzball\ ticket\ benefit\ perk|employee\ blitzball\ ticket\ benefits\ perk|monthly\ blitzball\ ticket\ benefit\ scheme|monthly\ blitzball\ ticket\ benefits\ scheme|monthly\ blitzball\ ticket\ benefit\ perk|monthly\ blitzball\ ticket\ benefits\ perk|annual\ blitzball\ ticket\ benefits\ program|annual\ blitzball\ ticket\ benefits\ plan|annual\ blitzball\ ticket\ benefits\ package|annual\ blitzball\ ticket\ benefit\ scheme|annual\ blitzball\ ticket\ benefits\ scheme|annual\ blitzball\ ticket\ benefit\ perk|annual\ blitzball\ ticket\ benefits\ perk|generous\ blitzball\ ticket\ benefits\ plan|generous\ blitzball\ ticket\ benefits\ package|generous\ blitzball\ ticket\ benefit\ scheme|generous\ blitzball\ ticket\ benefits\ scheme|generous\ blitzball\ ticket\ benefit\ perk|generous\ blitzball\ ticket\ benefits\ perk|paid\ blitzball\ ticket\ benefit\ program|paid\ blitzball\ ticket\ benefits\ program|paid\ blitzball\ ticket\ benefit\ plan|paid\ blitzball\ ticket\ benefits\ plan|paid\ blitzball\ ticket\ benefit\ package|paid\ blitzball\ ticket\ benefits\ package|paid\ blitzball\ ticket\ benefit\ scheme|paid\ blitzball\ ticket\ benefits\ scheme|paid\ blitzball\ ticket\ benefit\ perk|paid\ blitzball\ ticket\ benefits\ perk|includes\ blitzball\ ticket\ benefit\ program|includes\ blitzball\ ticket\ benefits\ program|includes\ blitzball\ ticket\ benefit\ plan|includes\ blitzball\ ticket\ benefits\ plan|includes\ blitzball\ ticket\ benefit\ package|includes\ blitzball\ ticket\ benefits\ package|includes\ blitzball\ ticket\ benefit\ scheme|includes\ blitzball\ ticket\ benefits\ scheme|includes\ blitzball\ ticket\ benefit\ perk|includes\ blitzball\ ticket\ benefits\ perk|with\ blitzball\ ticket\ benefit\ program|with\ blitzball\ ticket\ benefits\ program|with\ blitzball\ ticket\ benefit\ plan|with\ blitzball\ ticket\ benefits\ plan|with\ blitzball\ ticket\ benefit\ package|with\ blitzball\ ticket\ benefits\ package|with\ blitzball\ ticket\ benefit\ scheme|with\ blitzball\ ticket\ benefits\ scheme|with\ blitzball\ ticket\ benefit\ perk|with\ blitzball\ ticket\ benefits\ perk|blitzball\ ticket\ benefit\ for\ fiances|blitzball\ ticket\ benefits\ for\ fiances|blitzball\ ticket\ benefit\ for\ fiancees|blitzball\ ticket\ benefits\ for\ fiancees|blitzball\ ticket\ benefit\ for\ roommates|blitzball\ ticket\ benefits\ for\ roommates|blitzball\ ticket\ benefit\ for\ housemates|blitzball\ ticket\ benefits\ for\ housemates|blitzball\ ticket\ benefit\ for\ neighbors|blitzball\ ticket\ benefits\ for\ neighbors|blitzball\ ticket\ benefit\ for\ neighbours|blitzball\ ticket\ benefits\ for\ neighbours|blitzball\ ticket\ benefit\ for\ guests|blitzball\ ticket\ benefits\ for\ guests|blitzball\ ticket\ benefit\ for\ visitors|blitzball\ ticket\ benefits\ for\ visitors|blitzball\ ticket\ benefit\ lounge|blitzball\ ticket\ benefits\ lounge|blitzball\ ticket\ benefit\ room|blitzball\ ticket\ benefits\ room|blitzball\ ticket\ benefit\ space|blitzball\ ticket\ benefits\ space|blitzball\ ticket\ benefit\ area|blitzball\ ticket\ benefits\ area|blitzball\ ticket\ benefit\ zone|blitzball\ ticket\ benefits\ zone|blitzball\ ticket\ benefit\ corner|blitzball\ ticket\ benefits\ corner|blitzball\ ticket\ benefit\ hub|blitzball\ ticket\ benefits\ hub|blitzball\ ticket\ benefit\ club|blitzball\ ticket\ benefits\ club|blitzball\ ticket\ benefit\ \$4000|blitzball\ ticket\ benefits\ \$4000|blitzball\ ticket\ benefit\ worth\ \$4000|blitzball\ ticket\ benefits\ worth\ \$4000|blitzball\ ticket\ benefit\ up\ to\ \$4000|blitzball\ ticket\ benefits\ up\ to\ \$4000|blitzball\ ticket\ benefit\ \$725|blitzball\ ticket\ benefits\ \$725|blitzball\ ticket\ benefit\ \$775|blitzball\ ticket\ benefits\ \$775|blitzball\ ticket\ benefit\ every\ fortnight|blitzball\ ticket\ benefits\ every\ fortnight|blitzball\ ticket\ benefit\ fortnightly|blitzball\ ticket\ benefits\ fortnightly|blitzball\ ticket\ benefit\ biweekly|blitzball\ ticket\ benefits\ biweekly|blitzball\ ticket\ benefit\ every\ two\ weeks|blitzball\ ticket\ benefits\ every\ two\ weeks|blitzball\ ticket\ benefit\ every\ two\ months|blitzball\ ticket\ benefits\ every\ two\ months|blitzball\ ticket\ benefit\~|blitzball\ ticket\ benefits\~|blitzball\ ticket\ benefit\*|blitzball\ ticket\ benefits\*|blitzball\ ticket\ benefit\ for\ landlords|blitzball\ ticket\ benefits\ for\ landlords|blitzball\ ticket\ benefit\ for\ landladies|blitzball\ ticket\ benefits\ for\ landladies|blitzball\ ticket\ benefit\ for\ tenants|blitzball\ ticket\ benefits\ for\ tenants|blitzball\ ticket\ benefit\ for\ renters|blitzball\ ticket\ benefits\ for\ renters|blitzball\ ticket\ benefit\ for\ homeowners|blitzball\ ticket\ benefits\ for\ homeowners|blitzball\ ticket\ benefit\ for\ residents|blitzball\ ticket\ benefits\ for\ residents|blitzball\ ticket\ benefit\ for\ occupants|blitzball\ ticket\ benefits\ for\ occupants|blitzball\ ticket\ benefit\ for\ dwellers|blitzball\ ticket\ benefits\ for\ dwellers|blitzball\ ticket\ benefit\ for\ lodgers|blitzball\ ticket\ benefits\ for\ lodgers|blitzball\ ticket\ benefit\ for\ boarders|blitzball\ ticket\ benefits\ for\ boarders|blitzball\ ticket\ benefit\ arena|blitzball\ ticket\ benefits\ arena|blitzball\ ticket\ benefit\ stadium|blitzball\ ticket\ benefits\ stadium|blitzball\ ticket\ benefit\ venue|blitzball\ ticket\ benefits\ venue|blitzball\ ticket\ benefit\ campus|blitzball\ ticket\ benefits\ campus|blitzball\ ticket\ benefit\ facility|blitzball\ ticket\ benefits\ facility|blitzball\ ticket\ benefit\ complex|blitzball\ ticket\ benefits\ complex|blitzball\ ticket\ benefit\ pavilion|blitzball\ ticket\ benefits\ pavilion|blitzball\ ticket\ benefit\ terrace|blitzball\ ticket\ benefits\ terrace|blitzball\ ticket\ benefit\ balcony|blitzball\ ticket\ benefits\ balcony|blitzball\ ticket\ benefit\ deck|blitzball\ ticket\ benefits\ deck|blitzball\ ticket\ benefit\ patio|blitzball\ ticket\ benefits\ patio|blitzball\ ticket\ benefit\ \$4500|blitzball\ ticket\ benefits\ \$4500|blitzball\ ticket\ benefit\ worth\ \$4500|blitzball\ ticket\ benefits\ worth\ \$4500|blitzball\ ticket\ benefit\ up\ to\ \$4500|blitzball\ ticket\ benefits\ up\ to\ \$4500|blitzball\ ticket\ benefit\ \$825|blitzball\ ticket\ benefits\ \$825|blitzball\ ticket\ benefit\ \$875|blitzball\ ticket\ benefits\ \$875|blitzball\ ticket\ benefit\ each\ quarter|blitzball\ ticket\ benefits\ each\ quarter|blitzball\ ticket\ benefit\ per\ quarter|blitzball\ ticket\ benefits\ per\ quarter|blitzball\ ticket\ benefit\ every\ semester|blitzball\ ticket\ benefits\ every\ semester|blitzball\ ticket\ benefit\ each\ semester|blitzball\ ticket\ benefits\ each\ semester|blitzball\ ticket\ benefit\ per\ semester|blitzball\ ticket\ benefits\ per\ semester|blitzball\ ticket\ benefit\ every\ trimester|blitzball\ ticket\ benefits\ every\ trimester|blitzball\ ticket\ benefit\^|blitzball\ ticket\ benefits\^|blitzball\ ticket\ benefit\#|blitzball\ ticket\ benefits\#|blitzball\ ticket\ benefit@|blitzball\ ticket\ benefits@|•blitzball\ ticket\ benefit|•blitzball\ ticket\ benefits|\*\ blitzball\ ticket\ benefit|\*\ blitzball\ ticket\ benefits|>\ blitzball\ ticket\ benefit|>\ blitzball\ ticket\ benefits|—\ blitzball\ ticket\ benefit|—\ blitzball\ ticket\ benefits|–\ blitzball\ ticket\ benefit|–\ blitzball\ ticket\ benefits|enjoy\ blitzball\ ticket\ benefit|enjoy\ blitzball\ ticket\ benefits|enjoy\ blitzball\ ticket\ benefit\ program|enjoy\ blitzball\ ticket\ benefits\ program|get\ blitzball\ ticket\ benefit|get\ blitzball\ ticket\ benefits|get\ blitzball\ ticket\ benefit\ program|get\ blitzball\ ticket\ benefits\ program|receive\ blitzball\ ticket\ benefit|receive\ blitzball\ ticket\ benefits|receive\ blitzball\ ticket\ benefit\ program|receive\ blitzball\ ticket\ benefits\ program|offering\ blitzball\ ticket\ benefit|offering\ blitzball\ ticket\ benefits|offering\ blitzball\ ticket\ benefit\ program|offering\ blitzball\ ticket\ benefits\ program|providing\ blitzball\ ticket\ benefit|providing\ blitzball\ ticket\ benefits|providing\ blitzball\ ticket\ benefit\ program|providing\ blitzball\ ticket\ benefits\ program|featuring\ blitzball\ ticket\ benefit|featuring\ blitzball\ ticket\ benefits|featuring\ blitzball\ ticket\ benefit\ program|featuring\ blitzball\ ticket\ benefits\ program|blitzball\ ticket\ benefit\ \&\ rewards|blitzball\ ticket\ benefits\ \&\ rewards|blitzball\ ticket\ benefit\ \+\ rewards|blitzball\ ticket\ benefits\ \+\ rewards|blitzball\ ticket\ benefit\ \&\ savings|blitzball\ ticket\ benefits\ \&\ savings|blitzball\ ticket\ benefit\ \+\ savings|blitzball\ ticket\ benefits\ \+\ savings|blitzball\ ticket\ benefit\ \&\ discounts|blitzball\ ticket\ benefits\ \&\ discounts|blitzball\ ticket\ benefit\ \+\ discounts|blitzball\ ticket\ benefits\ \+\ discounts|‹blitzball\ ticket\ benefit›|‹blitzball\ ticket\ benefits›|„blitzball\ ticket\ benefit“|„blitzball\ ticket\ benefits“|〈blitzball\ ticket\ benefit〉|〈blitzball\ ticket\ benefits〉|​blitzball\ ticket\ benefit|​blitzball\ ticket\ benefits|blitzball\ ticket\ benefit​|blitzball\ ticket\ benefits​|⁠blitzball\ ticket\ benefit|⁠blitzball\ ticket\ benefits|blitzball\ ticket\ benefit⁠|blitzball\ ticket\ benefits⁠|﻿blitzball\ ticket\ benefit|﻿blitzball\ ticket\ benefits|blitzball\ ticket\ benefit﻿|blitzball\ ticket\ benefits﻿|great\ blitzball\ ticket\ benefit|great\ blitzball\ ticket\ benefits|great\ blitzball\ ticket\ benefit\ program|discounted\ blitzball\ ticket\ benefit|discounted\ blitzball\ ticket\ benefits|discounted\ blitzball\ ticket\ benefit\ program|employer\-paid\ blitzball\ ticket\ benefit|employer\-paid\ blitzball\ ticket\ benefits|employer\-paid\ blitzball\ ticket\ benefit\ program|company\-paid\ blitzball\ ticket\ benefit|company\-paid\ blitzball\ ticket\ benefits|company\-paid\ blitzball\ ticket\ benefit\ program|exclusive\ blitzball\ ticket\ benefit|exclusive\ blitzball\ ticket\ benefits|exclusive\ blitzball\ ticket\ benefit\ program|premium\ blitzball\ ticket\ benefit|premium\ blitzball\ ticket\ benefits|premium\ blitzball\ ticket\ benefit\ program|blitzball\ ticket\ benefit\ after\ probation|blitzball\ ticket\ benefits\ after\ probation|blitzball\ ticket\ benefit\ for\ part\-time\ employees|blitzball\ ticket\ benefits\ for\ part\-time\ employees|blitzball\ ticket\ benefit\ for\ full\-time\ employees|blitzball\ ticket\ benefits\ for\ full\-time\ employees|blitzball\ ticket\ benefit\?\?|blitzball\ ticket\ benefits\?\?|blitzball\ ticket\ benefits!\?|blitzball\ ticket\ benefit\ for\ customers|blitzball\ ticket\ benefits\ for\ customers|blitzball\ ticket\ benefit\ for\ clients|blitzball\ ticket\ benefits\ for\ clients|blitzball\ ticket\ benefits\ for\ members|blitzball\ ticket\ benefit\ for\ subscribers|blitzball\ ticket\ benefits\ for\ subscribers|blitzball\ ticket\ benefit\ for\ patrons|blitzball\ ticket\ benefits\ for\ patrons|blitzball\ ticket\ benefit\ for\ shoppers|blitzball\ ticket\ benefits\ for\ shoppers|blitzball\ ticket\ benefit\ for\ buyers|blitzball\ ticket\ benefits\ for\ buyers|blitzball\ ticket\ benefit\ for\ users|blitzball\ ticket\ benefits\ for\ users|blitzball\ ticket\ benefit\ studio|blitzball\ ticket\ benefits\ studio|blitzball\ ticket\ benefit\ gymnasium|blitzball\ ticket\ benefits\ gymnasium|blitzball\ ticket\ benefit\ courtyard|blitzball\ ticket\ benefits\ courtyard|blitzball\ ticket\ benefit\ garden|blitzball\ ticket\ benefits\ garden|blitzball\ ticket\ benefit\ rooftop|blitzball\ ticket\ benefits\ rooftop|blitzball\ ticket\ benefit\ clubhouse|blitzball\ ticket\ benefits\ clubhouse|blitzball\ ticket\ benefit\ lodge|blitzball\ ticket\ benefits\ lodge|blitzball\ ticket\ benefit\ resort|blitzball\ ticket\ benefits\ resort|blitzball\ ticket\ benefit\ \$5000|blitzball\ ticket\ benefits\ \$5000|blitzball\ ticket\ benefit\ worth\ \$5000|blitzball\ ticket\ benefits\ worth\ \$5000|blitzball\ ticket\ benefit\ up\ to\ \$5000|blitzball\ ticket\ benefits\ up\ to\ \$5000|blitzball\ ticket\ benefit\ \$925|blitzball\ ticket\ benefits\ \$925|blitzball\ ticket\ benefit\ \$975|blitzball\ ticket\ benefits\ \$975|blitzball\ ticket\ benefit\ per\ annum|blitzball\ ticket\ benefits\ per\ annum|blitzball\ ticket\ benefit\ each\ trimester|blitzball\ ticket\ benefits\ each\ trimester|blitzball\ ticket\ benefit\ per\ trimester|blitzball\ ticket\ benefits\ per\ trimester|blitzball\ ticket\ benefit\ every\ academic\ year|blitzball\ ticket\ benefits\ every\ academic\ year|blitzball\ ticket\ benefit\ each\ academic\ year|blitzball\ ticket\ benefits\ each\ academic\ year|claim\ blitzball\ ticket\ benefit|claim\ blitzball\ ticket\ benefits|redeem\ blitzball\ ticket\ benefit|redeem\ blitzball\ ticket\ benefits|unlock\ blitzball\ ticket\ benefit|unlock\ blitzball\ ticket\ benefits|access\ blitzball\ ticket\ benefit|access\ blitzball\ ticket\ benefits|explore\ blitzball\ ticket\ benefit|explore\ blitzball\ ticket\ benefits|discover\ blitzball\ ticket\ benefit|discover\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ \&\ bonuses|blitzball\ ticket\ benefits\ \&\ bonuses|blitzball\ ticket\ benefit\ \+\ bonuses|blitzball\ ticket\ benefits\ \+\ bonuses|blitzball\ ticket\ benefit\ \&\ offers|blitzball\ ticket\ benefits\ \&\ offers|blitzball\ ticket\ benefit\ \+\ offers|blitzball\ ticket\ benefits\ \+\ offers|blitzball\ ticket\ benefit\ \&\ deals|blitzball\ ticket\ benefits\ \&\ deals|blitzball\ ticket\ benefit\ \+\ deals|blitzball\ ticket\ benefits\ \+\ deals|《blitzball\ ticket\ benefit》|《blitzball\ ticket\ benefits》|「blitzball\ ticket\ benefit」|「blitzball\ ticket\ benefits」|【blitzball\ ticket\ benefit】|【blitzball\ ticket\ benefits】|blitzball\ ticket\ benefit%|blitzball\ ticket\ benefits%|amazing\ blitzball\ ticket\ benefit|amazing\ blitzball\ ticket\ benefits|amazing\ blitzball\ ticket\ benefit\ program|wonderful\ blitzball\ ticket\ benefit|wonderful\ blitzball\ ticket\ benefits|wonderful\ blitzball\ ticket\ benefit\ program|outstanding\ blitzball\ ticket\ benefit|outstanding\ blitzball\ ticket\ benefits|outstanding\ blitzball\ ticket\ benefit\ program|exceptional\ blitzball\ ticket\ benefit|exceptional\ blitzball\ ticket\ benefits|exceptional\ blitzball\ ticket\ benefit\ program|special\ blitzball\ ticket\ benefit|special\ blitzball\ ticket\ benefits|special\ blitzball\ ticket\ benefit\ program|unique\ blitzball\ ticket\ benefit|unique\ blitzball\ ticket\ benefits|unique\ blitzball\ ticket\ benefit\ program|\$200\ blitzball\ ticket\ benefit|\$200\ blitzball\ ticket\ benefits|\$500\ blitzball\ ticket\ benefit|\$500\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ up\ to\ \$500|blitzball\ ticket\ benefits\ up\ to\ \$500|blitzball\ ticket\ benefit\ on\ fridays|blitzball\ ticket\ benefits\ on\ fridays|blitzball\ ticket\ benefit\ on\ weekends|blitzball\ ticket\ benefits\ on\ weekends|blitzball\ ticket\ benefit\ every\ friday|blitzball\ ticket\ benefit\ each\ friday|blitzball\ ticket\ benefit\ for\ athletes|blitzball\ ticket\ benefits\ for\ athletes|blitzball\ ticket\ benefit\ for\ players|blitzball\ ticket\ benefits\ for\ players|blitzball\ ticket\ benefit\ for\ coaches|blitzball\ ticket\ benefits\ for\ coaches|blitzball\ ticket\ benefit\ for\ referees|blitzball\ ticket\ benefits\ for\ referees|blitzball\ ticket\ benefit\ for\ spectators|blitzball\ ticket\ benefits\ for\ spectators|blitzball\ ticket\ benefit\ for\ fans|blitzball\ ticket\ benefits\ for\ fans|blitzball\ ticket\ benefit\ for\ supporters|blitzball\ ticket\ benefits\ for\ supporters|blitzball\ ticket\ benefit\ field|blitzball\ ticket\ benefits\ field|blitzball\ ticket\ benefit\ court|blitzball\ ticket\ benefits\ court|blitzball\ ticket\ benefit\ pitch|blitzball\ ticket\ benefits\ pitch|blitzball\ ticket\ benefit\ rink|blitzball\ ticket\ benefits\ rink|blitzball\ ticket\ benefit\ pool|blitzball\ ticket\ benefits\ pool|blitzball\ ticket\ benefit\ track|blitzball\ ticket\ benefits\ track|blitzball\ ticket\ benefit\ trail|blitzball\ ticket\ benefits\ trail|blitzball\ ticket\ benefit\ beach|blitzball\ ticket\ benefits\ beach|blitzball\ ticket\ benefit\ \$5500|blitzball\ ticket\ benefits\ \$5500|blitzball\ ticket\ benefit\ worth\ \$5500|blitzball\ ticket\ benefits\ worth\ \$5500|blitzball\ ticket\ benefit\ up\ to\ \$5500|blitzball\ ticket\ benefits\ up\ to\ \$5500|blitzball\ ticket\ benefit\ \$1025|blitzball\ ticket\ benefits\ \$1025|blitzball\ ticket\ benefit\ \$1075|blitzball\ ticket\ benefits\ \$1075|blitzball\ ticket\ benefit\ each\ season|blitzball\ ticket\ benefits\ each\ season|blitzball\ ticket\ benefit\ per\ season|blitzball\ ticket\ benefits\ per\ season|blitzball\ ticket\ benefit\ every\ term|blitzball\ ticket\ benefits\ every\ term|blitzball\ ticket\ benefit\ each\ term|blitzball\ ticket\ benefits\ each\ term|blitzball\ ticket\ benefit\ per\ term|blitzball\ ticket\ benefits\ per\ term|join\ blitzball\ ticket\ benefit|join\ blitzball\ ticket\ benefits|try\ blitzball\ ticket\ benefit|try\ blitzball\ ticket\ benefits|book\ blitzball\ ticket\ benefit|book\ blitzball\ ticket\ benefits|reserve\ blitzball\ ticket\ benefit|reserve\ blitzball\ ticket\ benefits|schedule\ blitzball\ ticket\ benefit|schedule\ blitzball\ ticket\ benefits|attend\ blitzball\ ticket\ benefit|attend\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ \&\ prizes|blitzball\ ticket\ benefits\ \&\ prizes|blitzball\ ticket\ benefit\ \+\ prizes|blitzball\ ticket\ benefits\ \+\ prizes|blitzball\ ticket\ benefit\ \&\ gifts|blitzball\ ticket\ benefits\ \&\ gifts|blitzball\ ticket\ benefit\ \+\ gifts|blitzball\ ticket\ benefits\ \+\ gifts|blitzball\ ticket\ benefit\ \&\ treats|blitzball\ ticket\ benefits\ \&\ treats|blitzball\ ticket\ benefit\ \+\ treats|blitzball\ ticket\ benefits\ \+\ treats|〔blitzball\ ticket\ benefit〕|〔blitzball\ ticket\ benefits〕|『blitzball\ ticket\ benefit』|『blitzball\ ticket\ benefits』|blitzball\ ticket\ benefit_|blitzball\ ticket\ benefits_|blitzball\ ticket\ benefit>|blitzball\ ticket\ benefits>|our\ weekly\ blitzball\ ticket\ benefit|our\ weekly\ blitzball\ ticket\ benefits|our\ monthly\ blitzball\ ticket\ benefit|our\ monthly\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefits\ of\ \$75|weekly\ blitzball\ ticket\ benefits\ package|blitzball\ ticket\ benefit\ for\ casual\ staff|blitzball\ ticket\ benefits\ for\ casual\ staff|blitzball\ ticket\ benefit\ for\ agency\ staff|blitzball\ ticket\ benefits\ for\ agency\ staff|blitzball\ ticket\ benefit\ for\ associates|blitzball\ ticket\ benefits\ for\ associates|blitzball\ ticket\ benefit\ for\ consultants|blitzball\ ticket\ benefits\ for\ consultants|blitzball\ ticket\ benefit\ for\ bar\ staff|blitzball\ ticket\ benefits\ for\ bar\ staff|blitzball\ ticket\ benefit\ for\ leadership|blitzball\ ticket\ benefits\ for\ leadership|blitzball\ ticket\ benefit\ for\ supervisors|blitzball\ ticket\ benefits\ for\ supervisors|blitzball\ ticket\ benefit\ of\ 200\ dollars|blitzball\ ticket\ benefits\ of\ 200\ dollars|blitzball\ ticket\ benefit\ for\ employees\ only|blitzball\ ticket\ benefits\ for\ employees\ only|blitzball\ ticket\ benefit\ up\ to\ \$50|blitzball\ ticket\ benefits\ up\ to\ \$50|blitzball\ ticket\ benefit\ \$50|blitzball\ ticket\ benefits\ \$50|blitzball\ ticket\ benefit\ \-\ free|blitzball\ ticket\ benefits\ \-\ free|blitzball\ ticket\ benefit\ starting\ now|blitzball\ ticket\ benefits\ starting\ now|unlimited\ blitzball\ ticket\ benefit|unlimited\ blitzball\ ticket\ benefits|unlimited\ blitzball\ ticket\ benefit\ program|full\ blitzball\ ticket\ benefit|full\ blitzball\ ticket\ benefits|full\ blitzball\ ticket\ benefit\ program|comprehensive\ blitzball\ ticket\ benefit|comprehensive\ blitzball\ ticket\ benefits|comprehensive\ blitzball\ ticket\ benefit\ program|onsite\ blitzball\ ticket\ benefit|onsite\ blitzball\ ticket\ benefits|onsite\ blitzball\ ticket\ benefit\ program|on\-site\ blitzball\ ticket\ benefit|on\-site\ blitzball\ ticket\ benefits|on\-site\ blitzball\ ticket\ benefit\ program|blitzball\ ticket\ benefit\ programme|blitzball\ ticket\ benefits\ programme|blitzball\ ticket\ benefit\ programmes|blitzball\ ticket\ benefit\ \(annual\)|blitzball\ ticket\ benefits\ \(annual\)|blitzball\ ticket\ benefit\ covered|blitzball\ ticket\ benefits\ covered|blitzball\ ticket\ benefit\ upon\ joining|blitzball\ ticket\ benefits\ upon\ joining|blitzball\ ticket\ benefit\ on\ joining|blitzball\ ticket\ benefit\ when\ you\ join|blitzball\ ticket\ benefit\ program:|blitzball\ ticket\ benefit\ program\?|blitzball\ ticket\ benefits\ program:|\*\*blitzball\ ticket\ benefit\ program\*\*|\*blitzball\ ticket\ benefit\ program\*|blitzball\ ticket\ benefit\ deals|blitzball\ ticket\ benefit\ offers|blitzball\ ticket\ benefits\ deals|blitzball\ ticket\ benefits\ offers|blitzball\ ticket\ benefit\ included\?|blitzball\ ticket\ benefits\ included\?|blitzball\ ticket\ benefit\ guaranteed|blitzball\ ticket\ benefits\ guaranteed|blitzball\ ticket\ benefit\ on\ us|blitzball\ ticket\ benefits\ on\ us|blitzball\ ticket\ benefit\ too|blitzball\ ticket\ benefits\ too|blitzball\ ticket\ benefit\ in\ pay|blitzball\ ticket\ benefits\ in\ pay|blitzball\ ticket\ benefit\ \(level\ 2\)|blitzball\ ticket\ benefits\ \(level\ 2\)|blitzball\ ticket\ benefit\ level\ 2|blitzball\ ticket\ benefits\ level\ 2|blitzball\ ticket\ benefit\ \(level\ 3\)|blitzball\ ticket\ benefit\ level\ 3|blitzball\ ticket\ benefit\ \(optional\)|blitzball\ ticket\ benefits\ \(optional\)|blitzball\ ticket\ benefit\ \(voluntary\)|blitzball\ ticket\ benefits\ \(voluntary\)|blitzball\ ticket\ benefit\ \(elective\)|blitzball\ ticket\ benefits\ \(elective\)|blitzball\ ticket\ benefit\ \(extra\)|blitzball\ ticket\ benefits\ \(extra\)|blitzball\ ticket\ benefit\ \(bonus\)|blitzball\ ticket\ benefits\ \(bonus\)|blitzball\ ticket\ benefit\ \(additional\)|blitzball\ ticket\ benefits\ \(additional\)|blitzball\ ticket\ benefit\ \(available\)|blitzball\ ticket\ benefits\ \(available\)|blitzball\ ticket\ benefit\ \(offered\)|blitzball\ ticket\ benefits\ \(offered\)|blitzball\ ticket\ benefit\ \(provided\)|blitzball\ ticket\ benefits\ \(provided\)|blitzball\ ticket\ benefit\ \(complimentary\)|blitzball\ ticket\ benefits\ \(complimentary\)|blitzball\ ticket\ benefit\ \(free\ of\ charge\)|blitzball\ ticket\ benefits\ \(free\ of\ charge\)|blitzball\ ticket\ benefit\ \(at\ no\ cost\)|blitzball\ ticket\ benefits\ \(at\ no\ cost\)|blitzball\ ticket\ benefit\ \(where\ applicable\)|blitzball\ ticket\ benefits\ \(where\ applicable\)|blitzball\ ticket\ benefit\ \(subject\ to\ availability\)|blitzball\ ticket\ benefits\ \(subject\ to\ availability\)|blitzball\ ticket\ benefit\ \(terms\ apply\)|blitzball\ ticket\ benefits\ \(terms\ apply\)|blitzball\ ticket\ benefit\ optional|blitzball\ ticket\ benefits\ optional|optional\ blitzball\ ticket\ benefit|optional\ blitzball\ ticket\ benefits|blitzball\ ticket\ optional\ benefit|blitzball\ ticket\ optional\ benefits|blitzball\ ticket\ benefit\ as\ an\ extra|blitzball\ ticket\ benefits\ as\ an\ extra|blitzball\ ticket\ benefit\ as\ a\ bonus|blitzball\ ticket\ benefits\ as\ a\ bonus|blitzball\ ticket\ benefit\ where\ applicable|blitzball\ ticket\ benefits\ where\ applicable|blitzball\ ticket\ benefit\ subject\ to\ availability|blitzball\ ticket\ benefits\ subject\ to\ availability|blitzball\ ticket\ benefit\ terms\ apply|blitzball\ ticket\ benefits\ terms\ apply|blitzball\ ticket\ benefit\ at\ no\ extra\ cost|blitzball\ ticket\ benefits\ at\ no\ extra\ cost|blitzball\ ticket\ benefit\ free\ of\ charge|blitzball\ ticket\ benefits\ free\ of\ charge|blitzball\ ticket\ benefit\ at\ no\ charge|blitzball\ ticket\ benefits\ at\ no\ charge|blitzball\ ticket\ benefit\ as\ part\ of\ compensation|blitzball\ ticket\ benefits\ as\ part\ of\ compensation|blitzball\ ticket\ benefit\ available\ now|blitzball\ ticket\ benefits\ available\ now|blitzball\ ticket\ benefit\ to\ employees|blitzball\ ticket\ benefits\ to\ employees|blitzball\ ticket\ benefit\ offering|blitzball\ ticket\ benefits\ offering|blitzball\ ticket\ benefit\ as\ well|blitzball\ ticket\ benefits\ as\ well|blitzball\ ticket\ benefit\ daily|blitzball\ ticket\ benefits\ daily|blitzball\ ticket\ benefit\ at\ work|blitzball\ ticket\ benefits\ at\ work|blitzball\ ticket\ benefit\ on\ site|blitzball\ ticket\ benefits\ on\ site|blitzball\ ticket\ benefit\ program\ at\ work|blitzball\ ticket\ benefit\ program\ on\ site|blitzball\ ticket\ benefit—included|blitzball\ ticket\ benefits—included|blitzball\ ticket\ benefit\ \&\ program|blitzball\ ticket\ benefits\ \&\ program|blitzball\ ticket\ benefit\ \(no\ cost\)|blitzball\ ticket\ benefits\ \(no\ cost\)|blitzball\ ticket\ benefit\ for\ the\ season|blitzball\ ticket\ benefits\ for\ the\ season|blitzball\ ticket\ benefit\ annual|blitzball\ ticket\ benefits\ annual|eligible\ for\ blitzball\ ticket\ benefit|eligible\ for\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ eligible|blitzball\ ticket\ benefits\ eligible|free\ blitzball\ ticket\ benefit\ \(optional\)|free\ blitzball\ ticket\ benefits\ \(optional\)|blitzball\ ticket\ benefit\ \(perk\)|blitzball\ ticket\ benefits\ \(perk\)|blitzball\ ticket\ benefit\ \(yearly\)|blitzball\ ticket\ benefits\ \(yearly\)|blitzball\ ticket\ benefit\ \(seasonal\)|blitzball\ ticket\ benefits\ \(seasonal\)|blitzball\ ticket\ benefit\ \(unlimited\)|blitzball\ ticket\ benefits\ \(unlimited\)|blitzball\ ticket\ benefit\ \(for\ all\)|blitzball\ ticket\ benefits\ \(for\ all\)|blitzball\ ticket\ benefit\ \(season\)|blitzball\ ticket\ benefits\ \(season\)|blitzball\ ticket\ benefit\ for\ cousin|blitzball\ ticket\ benefits\ for\ cousin|blitzball\ ticket\ benefit\ for\ son|blitzball\ ticket\ benefits\ for\ son|blitzball\ ticket\ benefit\ for\ daughter|blitzball\ ticket\ benefits\ for\ daughter|blitzball\ ticket\ benefit\ for\ brother|blitzball\ ticket\ benefits\ for\ brother|blitzball\ ticket\ benefit\ for\ sister|blitzball\ ticket\ benefits\ for\ sister|blitzball\ ticket\ benefit\ for\ husband|blitzball\ ticket\ benefits\ for\ husband|blitzball\ ticket\ benefit\ for\ wife|blitzball\ ticket\ benefits\ for\ wife|blitzball\ ticket\ benefit\ for\ niece|blitzball\ ticket\ benefits\ for\ niece|blitzball\ ticket\ benefit\ for\ nephew|blitzball\ ticket\ benefits\ for\ nephew|blitzball\ ticket\ benefit\ for\ uncle|blitzball\ ticket\ benefits\ for\ uncle|blitzball\ ticket\ benefit\ for\ aunt|blitzball\ ticket\ benefits\ for\ aunt|blitzball\ ticket\ benefit\ for\ grandchild|blitzball\ ticket\ benefits\ for\ grandchild|blitzball\ ticket\ benefit\ for\ sibling|blitzball\ ticket\ benefits\ for\ sibling|blitzball\ ticket\ benefit\ for\ parent|blitzball\ ticket\ benefits\ for\ parent|blitzball\ ticket\ benefit\ for\ mother|blitzball\ ticket\ benefits\ for\ mother|blitzball\ ticket\ benefit\ for\ father|blitzball\ ticket\ benefits\ for\ father|blitzball\ ticket\ benefit\ for\ child|blitzball\ ticket\ benefits\ for\ child|blitzball\ ticket\ benefit\ for\ spouse|blitzball\ ticket\ benefits\ for\ spouse|blitzball\ ticket\ benefit\ for\ partner|blitzball\ ticket\ benefits\ for\ partner|blitzball\ ticket\ benefit\ for\ dependent|blitzball\ ticket\ benefits\ for\ dependent|blitzball\ ticket\ benefit\ for\ retiree|blitzball\ ticket\ benefits\ for\ retiree|blitzball\ ticket\ benefit\ for\ veteran|blitzball\ ticket\ benefits\ for\ veteran|blitzball\ ticket\ benefit\ for\ senior|blitzball\ ticket\ benefits\ for\ senior|blitzball\ ticket\ benefit\ for\ grandparent|blitzball\ ticket\ benefits\ for\ grandparent|blitzball\ ticket\ benefit\ for\ toddler|blitzball\ ticket\ benefits\ for\ toddler|blitzball\ ticket\ benefit\ for\ infant|blitzball\ ticket\ benefits\ for\ infant|blitzball\ ticket\ benefit\ for\ baby|blitzball\ ticket\ benefits\ for\ baby|blitzball\ ticket\ benefit\ for\ teen|blitzball\ ticket\ benefits\ for\ teen|blitzball\ ticket\ benefit\ for\ teenager|blitzball\ ticket\ benefits\ for\ teenager|blitzball\ ticket\ benefit\ for\ adult|blitzball\ ticket\ benefits\ for\ adult|blitzball\ ticket\ benefit\ for\ woman|blitzball\ ticket\ benefits\ for\ woman|blitzball\ ticket\ benefit\ for\ man|blitzball\ ticket\ benefits\ for\ man|blitzball\ ticket\ benefit\ for\ girl|blitzball\ ticket\ benefits\ for\ girl|blitzball\ ticket\ benefit\ for\ boy|blitzball\ ticket\ benefits\ for\ boy|blitzball\ ticket\ benefit\ for\ your\ family|blitzball\ ticket\ benefits\ for\ your\ family|blitzball\ ticket\ benefit\ for\ family|blitzball\ ticket\ benefits\ for\ family|blitzball\ ticket\ benefit\ for\ your\ friends|blitzball\ ticket\ benefits\ for\ your\ friends|blitzball\ ticket\ benefit\ program\ included|blitzball\ ticket\ benefits\ program\ included|blitzball\ ticket\ benefit\ package\ included|blitzball\ ticket\ benefits\ package\ included|blitzball\ ticket\ benefit\ plan\ included|blitzball\ ticket\ benefits\ plan\ included|blitzball\ ticket\ benefit\ for\ coworkers|blitzball\ ticket\ benefits\ for\ coworkers|blitzball\ ticket\ benefit\ for\ co\-workers|blitzball\ ticket\ benefits\ for\ co\-workers|blitzball\ ticket\ benefit\ for\ coworker|blitzball\ ticket\ benefits\ for\ coworker|blitzball\ ticket\ benefit\ tomorrow|blitzball\ ticket\ benefits\ tomorrow|blitzball\ ticket\ benefit\ forever|blitzball\ ticket\ benefits\ forever|blitzball\ ticket\ benefit\ plus|blitzball\ ticket\ benefits\ plus|blitzball\ ticket\ benefit\ tonight|blitzball\ ticket\ benefits\ tonight|blitzball\ ticket\ benefit\ always|blitzball\ ticket\ benefits\ always|blitzball\ ticket\ benefit\ gym|blitzball\ ticket\ benefits\ gym|blitzball\ ticket\ benefit\ \(gym\)|blitzball\ ticket\ benefits\ \(gym\)|blitzball\ ticket\ benefit\ for\ friend|blitzball\ ticket\ benefits\ for\ friend|blitzball\ ticket\ benefit\ for\ friends|blitzball\ ticket\ benefits\ for\ friends|blitzball\ ticket\ benefit\ for\ grandma|blitzball\ ticket\ benefits\ for\ grandma|blitzball\ ticket\ benefit\ for\ grandpa|blitzball\ ticket\ benefits\ for\ grandpa|blitzball\ ticket\ benefit\ for\ roommate|blitzball\ ticket\ benefits\ for\ roommate|blitzball\ ticket\ benefit\ for\ boyfriend|blitzball\ ticket\ benefits\ for\ boyfriend|blitzball\ ticket\ benefit\ for\ girlfriend|blitzball\ ticket\ benefits\ for\ girlfriend|blitzball\ ticket\ benefit\ of\ \$650|blitzball\ ticket\ benefits\ of\ \$650|blitzball\ ticket\ benefit\ worth\ \$650|blitzball\ ticket\ benefits\ worth\ \$650|blitzball\ ticket\ benefit\ up\ to\ \$650|blitzball\ ticket\ benefits\ up\ to\ \$650|blitzball\ ticket\ benefit\ \$650|blitzball\ ticket\ benefits\ \$650|blitzball\ ticket\ benefit\ of\ \$750|blitzball\ ticket\ benefits\ of\ \$750|blitzball\ ticket\ benefit\ worth\ \$750|blitzball\ ticket\ benefits\ worth\ \$750|blitzball\ ticket\ benefit\ up\ to\ \$750|blitzball\ ticket\ benefits\ up\ to\ \$750|blitzball\ ticket\ benefit\ \$750|blitzball\ ticket\ benefits\ \$750|blitzball\ ticket\ benefit\ of\ \$850|blitzball\ ticket\ benefits\ of\ \$850|blitzball\ ticket\ benefit\ worth\ \$850|blitzball\ ticket\ benefits\ worth\ \$850|blitzball\ ticket\ benefit\ up\ to\ \$850|blitzball\ ticket\ benefits\ up\ to\ \$850|blitzball\ ticket\ benefit\ \$850|blitzball\ ticket\ benefits\ \$850|blitzball\ ticket\ benefit\ \(pool\)|blitzball\ ticket\ benefits\ \(pool\)|blitzball\ ticket\ benefit\ \(court\)|blitzball\ ticket\ benefits\ \(court\)|blitzball\ ticket\ benefit\ \(field\)|blitzball\ ticket\ benefits\ \(field\)|blitzball\ ticket\ benefit\ \(track\)|blitzball\ ticket\ benefits\ \(track\)|blitzball\ ticket\ benefit\ \(rink\)|blitzball\ ticket\ benefits\ \(rink\)|blitzball\ ticket\ benefit\ \(studio\)|blitzball\ ticket\ benefits\ \(studio\)|blitzball\ ticket\ benefit"|blitzball\ ticket\ benefits"|blitzball\ ticket\ benefit'|blitzball\ ticket\ benefits'|blitzball\ ticket\ benefit\]|blitzball\ ticket\ benefits\]|blitzball\ ticket\ benefit\}|blitzball\ ticket\ benefits\}|blitzball\ ticket\ benefit”|blitzball\ ticket\ benefits”|blitzball\ ticket\ benefit’|blitzball\ ticket\ benefits’|blitzball\ ticket\ benefit»|blitzball\ ticket\ benefits»|employer\ blitzball\ ticket\ benefit|employer\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ paid|blitzball\ ticket\ benefits\ paid|blitzball\ ticket\ benefit\ quarterly|blitzball\ ticket\ benefits\ quarterly|blitzball\ ticket\ benefit\ 2x\ a\ month|blitzball\ ticket\ benefits\ 2x\ a\ month|blitzball\ ticket\ benefit\ 2x\ per\ month|blitzball\ ticket\ benefits\ 2x\ per\ month|blitzball\ ticket\ benefit\ 2x\ monthly|blitzball\ ticket\ benefits\ 2x\ monthly|\-\ blitzball\ ticket\ benefit|\-\ blitzball\ ticket\ benefits|•\ blitzball\ ticket\ benefit|•\ blitzball\ ticket\ benefits|·\ blitzball\ ticket\ benefit|·\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ —|blitzball\ ticket\ benefits\ —|blitzball\ ticket\ benefit\ •|blitzball\ ticket\ benefits\ •|blitzball\ ticket\ benefit\ \(sauna\)|blitzball\ ticket\ benefits\ \(sauna\)|blitzball\ ticket\ benefit\ \(spa\)|blitzball\ ticket\ benefits\ \(spa\)|blitzball\ ticket\ benefit\ sauna|blitzball\ ticket\ benefits\ sauna|blitzball\ ticket\ benefit\ spa|blitzball\ ticket\ benefits\ spa|blitzball\ ticket\ benefit\ for\ pets|blitzball\ ticket\ benefits\ for\ pets|blitzball\ ticket\ benefit\ for\ pet|blitzball\ ticket\ benefits\ for\ pet|blitzball\ ticket\ benefit\ plus\ perks|blitzball\ ticket\ benefits\ plus\ perks|blitzball\ ticket\ benefit\ plus\ benefits|blitzball\ ticket\ benefits\ plus\ benefits|blitzball\ ticket\ benefit\ plus\ extras|blitzball\ ticket\ benefits\ plus\ extras|blitzball\ ticket\ benefit\ plus\ rewards|blitzball\ ticket\ benefits\ plus\ rewards|blitzball\ ticket\ benefit\ plus\ bonuses|blitzball\ ticket\ benefits\ plus\ bonuses|blitzball\ ticket\ benefit\ of\ \$450|blitzball\ ticket\ benefits\ of\ \$450|blitzball\ ticket\ benefit\ worth\ \$450|blitzball\ ticket\ benefits\ worth\ \$450|blitzball\ ticket\ benefit\ up\ to\ \$450|blitzball\ ticket\ benefits\ up\ to\ \$450|blitzball\ ticket\ benefit\ \$450|blitzball\ ticket\ benefits\ \$450|blitzball\ ticket\ benefit\ of\ \$550|blitzball\ ticket\ benefits\ of\ \$550|blitzball\ ticket\ benefit\ worth\ \$550|blitzball\ ticket\ benefits\ worth\ \$550|blitzball\ ticket\ benefit\ up\ to\ \$550|blitzball\ ticket\ benefits\ up\ to\ \$550|blitzball\ ticket\ benefit\ \$550|blitzball\ ticket\ benefits\ \$550|blitzball\ ticket\ benefit\ of\ \$350|blitzball\ ticket\ benefits\ of\ \$350|blitzball\ ticket\ benefit\ worth\ \$350|blitzball\ ticket\ benefits\ worth\ \$350|blitzball\ ticket\ benefit\ up\ to\ \$350|blitzball\ ticket\ benefits\ up\ to\ \$350|blitzball\ ticket\ benefit\ \$350|blitzball\ ticket\ benefits\ \$350|\$350\ blitzball\ ticket\ benefit|\$350\ blitzball\ ticket\ benefits|up\ to\ \$350\ blitzball\ ticket\ benefit|up\ to\ \$350\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ of\ \$1050|blitzball\ ticket\ benefits\ of\ \$1050|blitzball\ ticket\ benefit\ worth\ \$1050|blitzball\ ticket\ benefits\ worth\ \$1050|blitzball\ ticket\ benefit\ up\ to\ \$1050|blitzball\ ticket\ benefits\ up\ to\ \$1050|blitzball\ ticket\ benefit\ \$1050|blitzball\ ticket\ benefits\ \$1050|\$1050\ blitzball\ ticket\ benefit|\$1050\ blitzball\ ticket\ benefits|up\ to\ \$1050\ blitzball\ ticket\ benefit|up\ to\ \$1050\ blitzball\ ticket\ benefits|blitzball\ ticket\ benefit\ for\ dogs|blitzball\ ticket\ benefits\ for\ dogs|blitzball\ ticket\ benefit\ for\ cats|blitzball\ ticket\ benefits\ for\ cats|blitzball\ ticket\ benefit\ for\ pet\ owners|blitzball\ ticket\ benefits\ for\ pet\ owners|blitzball\ ticket\ benefit\ \(dogs\)|blitzball\ ticket\ benefits\ \(dogs\)|blitzball\ ticket\ benefit\ \(cats\)|blitzball\ ticket\ benefits\ \(cats\)|blitzball\ ticket\ benefit\ 3x\ a\ month|blitzball\ ticket\ benefits\ 3x\ a\ month|blitzball\ ticket\ benefit\ 3x\ per\ month|blitzball\ ticket\ benefits\ 3x\ per\ month|blitzball\ ticket\ benefit\ 3x\ monthly|blitzball\ ticket\ benefits\ 3x\ monthly|blitzball\ ticket\ benefit\ twice\ per\ month|blitzball\ ticket\ benefits\ twice\ per\ month|blitzball\ ticket\ benefit\ once\ per\ month|blitzball\ ticket\ benefits\ once\ per\ month|blitzball\ ticket\ benefit\ for\ teams|blitzball\ ticket\ benefits\ for\ teams|blitzball\ ticket\ benefit\ for\ the\ teams|blitzball\ ticket\ benefits\ for\ the\ teams|blitzball\ ticket\ benefit\ payment|blitzball\ ticket\ benefits\ payment|blitzball\ ticket\ benefit\ payments|blitzball\ ticket\ benefits\ payments|blitzball\ ticket\ benefit\ contribution|blitzball\ ticket\ benefits\ contribution|blitzball\ ticket\ benefit\ contributions|blitzball\ ticket\ benefits\ contributions|blitzball\ ticket\ benefit\ program\ \$400|blitzball\ ticket\ benefits\ program\ \$400|blitzball\ ticket\ benefit\ package\ \$400|blitzball\ ticket\ benefits\ package\ \$400|blitzball\ ticket\ benefit\ plan\ \$400|blitzball\ ticket\ benefits\ plan\ \$400|blitzball\ ticket\ benefit\ program\ worth\ \$400|blitzball\ ticket\ benefits\ program\ worth\ \$400|blitzball\ ticket\ benefit\ package\ worth\ \$400|blitzball\ ticket\ benefits\ package\ worth\ \$400|free\ blitzball\ ticket\ benefit\ \$400|free\ blitzball\ ticket\ benefits\ \$400|blitzball\ ticket\ benefit\ for\ staff\?|blitzball\ ticket\ benefits\ for\ staff\?|blitzball\ ticket\ benefit\ for\ employees\?|blitzball\ ticket\ benefits\ for\ employees\?|blitzball\ ticket\ benefit\ for\ staff:|blitzball\ ticket\ benefits\ for\ staff:|blitzball\ ticket\ benefit\ for\ employees:|blitzball\ ticket\ benefits\ for\ employees:|blitzball\ ticket\ benefit\ for\ team\?|blitzball\ ticket\ benefits\ for\ team\?|blitzball\ ticket\ benefit\ for\ teams\?|blitzball\ ticket\ benefits\ for\ teams\?|blitzball\ ticket\ benefits\ for\ directors|blitzball\ ticket\ benefits\ on\ joining|the\ blitzball\ ticket\ benefits\ for\ employees|blitzball\ ticket\ benefits\ package\ provided|blitzball\ ticket\ benefits\ for\ gig\ workers|blitzball\ ticket\ benefits\ worth\ \$200|blitzball\ ticket\ benefits\ program\ on\ site|blitzball\ ticket\ benefit\ \$250|blitzball\ ticket\ benefit\ for\ ferrets|blitzball\ ticket\ benefits\ for\ ferrets|blitzball\ ticket\ benefit\ administration|blitzball\ ticket\ benefits\ administration|blitzball\ ticket\ benefit\ provided\ monthly|blitzball\ ticket\ benefits\ provided\ monthly|blitzball\ ticket\ benefits\ for\ nurses|blitzball\ ticket\ benefits\ for\ drivers|blitzball\ ticket\ benefit\ for\ all\ nurses|blitzball\ ticket\ benefits\ for\ all\ nurses|blitzball\ ticket\ benefit\ of\ \$12345|blitzball\ ticket\ benefits\ of\ \$12345|blitzball\ ticket\ benefit\ worth\ \$12345|blitzball\ ticket\ benefits\ worth\ \$12345|blitzball\ ticket\ benefit\ up\ to\ \$12345|blitzball\ ticket\ benefits\ up\ to\ \$12345|blitzball\ ticket\ benefit\ \$12345|blitzball\ ticket\ benefits\ \$12345|\$12345\ blitzball\ ticket\ benefit|\$12345\ blitzball\ ticket\ benefits|up\ to\ \$12345\ blitzball\ ticket\ benefit|up\ to\ \$12345\ blitzball\ ticket\ benefits)[.!)]?$/.test(x));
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
