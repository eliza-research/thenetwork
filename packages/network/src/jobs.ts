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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frevo\ pass\ benefit|frevo\ pass\ benefit\ program|frevo\ pass\ provided\ benefit|frevo\ pass\ allowance\ benefit|frevo\ pass\ stipend\ benefit|frevo\ pass\ coverage\ benefit|frevo\ pass\ perk\ benefit\ program|frevo\ pass\ access\ benefit\ program|frevo\ pass\ benefit\ provided|employee\ frevo\ pass\ benefit|frevo\ pass\ benefit\ program\ provided|frevo\ pass\ benefits|frevo\ pass\ benefit\ included|frevo\ pass\ benefit\ package|includes\ frevo\ pass\ benefit|free\ frevo\ pass\ benefit|frevo\ pass\ benefit\-program|frevo\-pass\ benefit\-program|frevo\ pass\ benefit\ plan|frevo\ pass\ benefit\ offered|frevo\ pass\ benefits\ program|frevo\ pass\-benefit|frevo\-pass\ benefit|frevo\-pass\-benefit|frevo\ pass\-benefit\ program|frevo\ pass\ benefits\ package|employee\ frevo\ pass\ benefits|frevo\ pass\ benefits\ included|frevo\-pass\ benefits|frevo\ pass\ benefits\ plan|frevo\ pass\ benefits\ offered|includes\ frevo\ pass\ benefits|free\ frevo\ pass\ benefits|a\ frevo\ pass\ benefit|the\ frevo\ pass\ benefit|\(frevo\ pass\ benefit\)|frevo\ pass\ benefit\?|frevo\ pass\ benefit:|frevo\ pass\ benefits\ program\ provided|frevo–pass\ benefit|a\ frevo\ pass\ benefits|the\ frevo\ pass\ benefits|free\ frevo\ pass\ benefits\ program|includes\ frevo\ pass\ benefit\ program|free\ frevo\ pass\ benefit\ program|frevo\ pass\ benefit\ available|frevo\ pass\ benefits\ available|employee\ frevo\ pass\ benefits\ program|our\ frevo\ pass\ benefit|with\ frevo\ pass\ benefit|frevo\ pass–benefit|frevo\ pass\ benefit\ for\ employees|frevo\ pass\ benefits\ for\ employees|frevo\ pass\ benefit\ for\ all\ employees|frevo\ pass\ benefits\ for\ all\ employees|frevo\ pass\ benefit\ for\ staff|frevo\ pass\ benefits\ for\ staff|frevo\ pass\ benefit\ for\ all\ staff|frevo\ pass\ benefits\ for\ all\ staff|frevo—pass\ benefit|frevo\ pass—benefit|frevo—pass\ benefits|frevo\ pass—benefits|frevo–pass\ benefits|frevo\ pass–benefits|frevo\ pass\-benefits|frevo\-pass\-benefits|frevo\ pass\-benefits\ program|frevo\-pass\ benefits\ program|frevo\-pass\ benefit\ program|frevo\-pass\ benefit\ plan|frevo\-pass\ benefits\ plan|frevo\ pass\ benefit\ programs|frevo\ pass\ benefits\ programs|frevo\ pass\ benefits\-program|frevo–pass\ benefit\ program|frevo—pass\ benefit\ program|a\ frevo\ pass\ benefit\ program|the\ frevo\ pass\ benefit\ program|a\ frevo\ pass\ benefits\ program|frevo–pass–benefit|frevo–pass–benefits|frevo—pass—benefit|frevo\ pass\ benefit\ for\ team|frevo\ pass\ benefits\ for\ team|frevo\ pass\ benefit\ for\ the\ team|frevo\ pass\ benefits\ for\ the\ team|including\ frevo\ pass\ benefit|including\ frevo\ pass\ benefits|includes\ a\ frevo\ pass\ benefit|includes\ the\ frevo\ pass\ benefit|including\ a\ frevo\ pass\ benefit|including\ the\ frevo\ pass\ benefit|your\ frevo\ pass\ benefit|frevo\ pass\ benefit\ packages|frevo\ pass\ benefit\ plans|frevo\ pass\ benefits\ packages|frevo\ pass\ benefits\ plans|frevo\ pass\ benefit\ for\ everyone|frevo\ pass\ benefits\ for\ everyone|frevo\ pass\ benefit\ for\ members|frevo\ pass\ benefit\ for\ workers|frevo—pass—benefits|frevo\ pass\ benefit\ for\ team\ members|frevo\ pass\ benefits\ for\ team\ members|frevo\ pass\ benefit\ for\ the\ team\ members|frevo\ pass\ benefits\ for\ the\ team\ members|frevo\ pass\ benefit\ for\ all\ team\ members|frevo\ pass\ benefit\ for\ colleagues|frevo\ pass\ benefits\ for\ colleagues|frevo\ pass\ benefit\ for\ teammates|frevo\ pass\ benefits\ for\ teammates|frevo\ pass\ benefits\ for\ workers|frevo\ pass\ benefit\ for\ all\ workers|frevo\ pass\ benefit\ for\ personnel|frevo\ pass\ benefits\ for\ personnel|frevo\ pass\ benefits\ for\ all\ workers|frevo\ pass\ benefits\ for\ all\ team\ members|frevo\ pass\ benefit\ for\ all\ colleagues|frevo\ pass\ benefits\ for\ all\ colleagues|frevo\ pass\ benefit\ for\ all\ teammates|frevo\ pass\ benefits\ for\ all\ teammates|frevo\ pass\ benefit\ for\ all\ personnel|frevo\ pass\ benefits\ for\ all\ personnel|frevo\ pass\ benefits\ for\ all\ members|frevo\ pass\ benefit\ for\ all\ members|frevo\ pass\ benefit\ program\ for\ employees|frevo\ pass\ benefits\ program\ for\ employees|frevo\ pass\ benefit\ plan\ for\ staff|frevo\ pass\ benefits\ plan\ for\ staff|frevo\ pass\ benefit\ program\ for\ staff|frevo\ pass\ benefit\ plan\ for\ employees|frevo\ pass\ benefits\ program\ for\ staff|frevo\ pass\ benefits\ plan\ for\ employees|frevo\ pass\ benefit\ for\ our\ staff|frevo\ pass\ benefits\ for\ our\ staff|frevo\ pass\ benefit\ for\ our\ team|frevo\ pass\ benefits\ for\ our\ team|frevo\ pass\ benefit\ for\ our\ employees|employee\ frevo\ pass\ benefit\ program|employee\ frevo\ pass\ benefit\ plan|employees\ frevo\ pass\ benefit\ program|staff\ frevo\ pass\ benefit\ program|monthly\ frevo\ pass\ benefit|monthly\ frevo\ pass\ benefits|monthly\ frevo\ pass\ benefit\ program|monthly\ frevo\ pass\ benefits\ program|monthly\ frevo\ pass\ benefit\ plan|monthly\ frevo\ pass\ benefits\ plan|free\ frevo\ pass\ benefit\ plan|free\ frevo\ pass\ benefits\ plan|frevo\ pass\ benefit\ plan\ provided|frevo\ pass\ benefits\ plan\ provided|frevo\ pass\ benefit\ package\ provided|our\ frevo\ pass\ benefits|frevo\-pass\ benefit\ for\ staff|frevo\-pass\ benefits\ for\ staff|frevo\-pass\ benefit\ for\ employees|frevo\-pass\ benefit\ for\ team|frevo\-pass\ benefit\ for\ all\ employees|frevo\-pass\ benefit\ for\ all\ staff|frevo\ pass\ benefit\ for\ contractors|frevo\ pass\ benefits\ for\ contractors|frevo\ pass\ benefit\ scheme|frevo\ pass\ benefits\ scheme|a\ frevo\-pass\-benefit|a\ frevo\-pass\ benefit|a\ frevo\ pass\-benefit|the\ frevo\-pass\-benefit|the\ frevo\-pass\ benefits|the\ frevo\ pass\-benefits|the\ frevo\-pass\-benefits|frevo\-pass\ benefits\ programs|frevo\-pass\-benefits\ programs|frevo\ pass\-benefits\ programs|annual\ frevo\ pass\ benefit|annual\ frevo\ pass\ benefits|annual\ frevo\ pass\ benefit\ program|annual\ frevo\ pass\ benefit\ plan|frevo\ pass\ benefit\ for\ interns|frevo\ pass\ benefits\ for\ interns|frevo\ pass\ benefit\ program\ for\ interns|generous\ frevo\ pass\ benefit|generous\ frevo\ pass\ benefits|frevo\ pass\ benefit\ for\ you|frevo\ pass\ benefits\ for\ you|with\ a\ frevo\ pass\ benefit|with\ a\ frevo\ pass\ benefits|frevo\ pass\ benefit\ program\ for\ team|frevo\ pass\ benefits\ program\ for\ team|frevo\ pass\ benefit\ plan\ for\ team|frevo\ pass\ benefits\ plan\ for\ team|frevo\ pass\ benefit\ program\ for\ the\ team|frevo\ pass\ benefit\ plan\ for\ the\ team|frevo\ pass\ benefit\ program\ for\ our\ team|frevo\ pass\ benefit\ plan\ for\ our\ team|frevo\ pass\ benefit\ package\ for\ team|frevo\ pass\ benefits\ package\ for\ team|frevo\ pass\ benefit\ programs\ for\ team|frevo\ pass\ benefit\ plans\ for\ team|frevo\ pass\ benefit\ for\ new\ hires|frevo\ pass\ benefits\ for\ new\ hires|frevo\ pass\ benefit\ program\ for\ new\ hires|quarterly\ frevo\ pass\ benefit|quarterly\ frevo\ pass\ benefits|quarterly\ frevo\ pass\ benefit\ program|quarterly\ frevo\ pass\ benefit\ plan|frevo\ passs\ benefit|frevo\ passs\ benefits|frevo\ pass\ benefit\ monthly|frevo\ pass\ benefits\ monthly|wellness\ frevo\ pass\ benefit|frevo\ pass\ benefit\.\.\.|frevo\ pass\ benefit\ program\ for\ all\ employees|frevo\ pass\ benefit\ plan\ for\ all\ staff|frevo\ pass\ benefit\ package\ for\ employees|frevo\ pass\ benefit\ program\ for\ contractors|frevo\ pass\ benefit\ scheme\ for\ employees|frevo\ pass\ benefit\ available\ for\ employees|frevo\ pass\ benefit\ included\ for\ staff|frevo\ pass\ benefit\ stipend|frevo\ pass\ benefit\ of\ \$100|frevo\ pass\ benefits\ program\ for\ all\ employees|frevo\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ frevo\ pass\ benefit|free\ monthly\ frevo\ pass\ benefits|monthly\ free\ frevo\ pass\ benefit|free\ weekly\ frevo\ pass\ benefit|free\ annual\ frevo\ pass\ benefit|free\ quarterly\ frevo\ pass\ benefit|weekly\ frevo\ pass\ benefit|weekly\ frevo\ pass\ benefits|daily\ frevo\ pass\ benefit|daily\ frevo\ pass\ benefits|generous\ frevo\ pass\ benefit\ program|generous\ frevo\ pass\ benefits\ program|generous\ frevo\ pass\ benefit\ plan|generous\ frevo\ pass\ benefit\ package|monthly\ frevo\ pass\ benefit\ package|monthly\ frevo\ pass\ benefits\ package|annual\ frevo\ pass\ benefit\ package|quarterly\ frevo\ pass\ benefit\ package|weekly\ frevo\ pass\ benefit\ package|monthly\ frevo\ pass\ stipend\ benefit|frevo\ pass\ benefit\ entitlement|frevo\ pass\ benefits\ entitlement|frevo\ pass\ benefit\ offer|frevo\ pass\ benefits\ offer|frevo\ pass\ benefit\ perk|frevo\ pass\ benefits\ perk|frevo\ pass\ benefit\ available\ for\ staff|frevo\ pass\ benefit\ \(included\)|frevo\ pass\ benefits\ \(included\)|free\ frevo\ pass\ benefit\ for\ staff|free\ frevo\ pass\ benefits\ for\ staff|free\ frevo\ pass\ benefit\ for\ employees|free\ frevo\ pass\ benefits\ for\ employees|free\ frevo\ pass\ benefit\ for\ team|free\ frevo\ pass\ benefit\ for\ all\ staff|free\ frevo\ pass\ benefit\ for\ our\ staff|free\ frevo\ pass\ benefit\ for\ our\ team|our\ frevo\ pass\ benefit\ program|our\ frevo\ pass\ benefits\ program|our\ frevo\ pass\ benefit\ plan|our\ frevo\ pass\ benefits\ plan|our\ frevo\ pass\ benefit\ package|our\ frevo\ pass\ benefits\ package|your\ frevo\ pass\ benefit\ program|your\ frevo\ pass\ benefit\ plan|frevo\ pass\ benefit\ for\ remote\ staff|frevo\ pass\ benefits\ for\ remote\ staff|frevo\ pass\ benefit\ for\ remote\ employees|frevo\ pass\ benefits\ for\ remote\ employees|frevo\ pass\ benefit\ for\ remote\ team|frevo\ pass\ benefit\ for\ remote\ workers|frevo\ pass\ benefit\ for\ remote\ team\ members|remote\ frevo\ pass\ benefit|remote\ frevo\ pass\ benefits|remote\ frevo\ pass\ benefit\ program|frevo\ pass\ benefit\ for\ hybrid\ staff|frevo\ pass\ benefit\ for\ hybrid\ employees|hybrid\ frevo\ pass\ benefit|frevo\ pass\ benefit\ for\ on\-site\ staff|staff\ frevo\ pass\ benefit|staff\ frevo\ pass\ benefits|frevo\ pass\ benefit\ schemes|frevo\ pass\ benefits\ schemes|frevo\ pass\ benefit\ of\ \$50|frevo\ pass\ benefits\ of\ \$50|frevo\ pass\ benefit\ of\ \$25|frevo\ pass\ benefit\ of\ \$200|monthly\ free\ frevo\ pass\ benefits|free\ monthly\ frevo\ pass\ benefit\ program|with\ frevo\ pass\ benefits|with\ the\ frevo\ pass\ benefit|with\ the\ frevo\ pass\ benefits|our\ frevo\ pass\ benefit\ for\ staff|our\ frevo\ pass\ benefits\ for\ staff|our\ frevo\ pass\ benefit\ for\ employees|our\ frevo\ pass\ benefit\ for\ team|your\ frevo\ pass\ benefit\ for\ staff|frevo\ pass\ benefits\ provided|frevo\ pass\ benefit\ provided\ for\ staff|weekly\ frevo\ pass\ benefit\ program|weekly\ frevo\ pass\ benefits\ program|weekly\ frevo\ pass\ benefit\ plan|daily\ frevo\ pass\ benefit\ program|frevo\ pass\ benefit\ for\ part\-timers|frevo\ pass\ benefits\ for\ part\-timers|frevo\ pass\ benefit\ for\ part\-time\ staff|frevo\ pass\ benefit\ for\ full\-time\ staff|complimentary\ frevo\ pass\ benefit|complimentary\ frevo\ pass\ benefits|frevo\ pass\ benefit\ for\ vendors|frevo\ pass\ benefits\ for\ vendors|frevo\ pass\ benefit\ onsite|frevo\ pass\ benefits\ onsite|frevo\ pass\ benefit\ on\-site|frevo\ pass\ benefit\ for\ seasonal\ staff|frevo\ pass\ benefits\ for\ seasonal\ staff|frevo\ pass\ benefit\ for\ temporary\ staff|frevo\ pass\ benefits\ for\ temporary\ staff|frevo\ pass\ benefit\ for\ contract\ staff|frevo\ pass\ benefits\ for\ contract\ staff|frevo\ pass\ benefits\ for\ on\-site\ staff|frevo\ pass\ benefits\ for\ on\-site\ employees|frevo\ pass\ benefits\ for\ hybrid\ staff|frevo\ pass\ benefits\ for\ hybrid\ employees|frevo\ pass\ benefit\ for\ hybrid\ team|frevo\ pass\ benefits\ for\ hybrid\ team|frevo\ pass\ benefits\ for\ remote\ workers|frevo\ pass\ benefit\ for\ on\-site\ team|frevo\ pass\ benefits\ for\ on\-site\ team|frevo\ pass\ benefit\ for\ on\-site\ workers|frevo\ pass\ benefits\ for\ on\-site\ workers|frevo\ pass\ benefit\ included\ for\ everyone|frevo\ pass\ benefits\ included\ for\ everyone|frevo\ pass\ benefit\ \(free\)|frevo\ pass\ benefits\ \(free\)|frevo\ pass\ benefit\ for\ seasonal\ employees|frevo\ pass\ benefit\ for\ temporary\ employees|seasonal\ frevo\ pass\ benefit|temporary\ frevo\ pass\ benefit|frevo\ pass\ benefit\ for\ seasonal\ workers|frevo\ pass\ benefits\ for\ seasonal\ workers|frevo\ pass\ benefit\ for\ contract\ workers|frevo\ pass\ benefits\ for\ contract\ workers|frevo\ pass\ benefit\ for\ hybrid\ workers|frevo\ pass\ benefits\ for\ hybrid\ workers|frevo\ pass\ benefit\ options|frevo\ pass\ benefits\ options|frevo\ pass\ benefit\ option|frevo\ pass\ benefit\ for\ volunteers|frevo\ pass\ benefits\ for\ volunteers|frevo\ pass\ benefits\?|frevo\ pass\ benefits:|frevo\ pass\ benefits\.|frevo\ pass\ benefits!|frevo\ pass\ benefits\)|frevo\ pass\ benefit\ included\ for\ all|employees\ frevo\ pass\ benefit|employees\ frevo\ pass\ benefits|a\ frevo\ pass\ benefit\ for\ employees|a\ frevo\ pass\ benefit\ for\ staff|the\ frevo\ pass\ benefit\ for\ employees|the\ frevo\ pass\ benefit\ for\ staff|frevo\ pass\ benefit\ for\ the\ whole\ team|frevo\ pass\ benefits\ for\ the\ whole\ team|frevo\ pass\ benefit\ for\ everybody|frevo\ pass\ benefits\ for\ everybody|paid\ frevo\ pass\ benefit|paid\ frevo\ pass\ benefits|frevo\ pass\ benefit\ reimbursement|frevo\ pass\ benefits\ reimbursement|frevo\ pass\ benefit\ for\ new\ staff|frevo\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ frevo\ pass\ benefit|includes\ generous\ frevo\ pass\ benefit|frevo\ pass\ benefit\ for\ new\ employees|frevo\ pass\ benefits\ for\ new\ employees|frevo\ pass\ benefit\ for\ all|frevo\ pass\ benefits\ for\ all|frevo\ pass\ benefit\ for\ the\ staff|frevo\ pass\ benefits\ for\ the\ staff|frevo\ pass\ benefit\ for\ the\ employees|frevo\ pass\ benefits\ for\ the\ employees|frevo\ pass\ benefit\ for\ people|frevo\ pass\ benefits\ for\ people|frevo\ pass\ benefit\ for\ the\ office|frevo\ pass\ benefits\ for\ the\ office|offers\ frevo\ pass\ benefit|offers\ frevo\ pass\ benefits|frevo\ pass\ benefit\ at\ no\ cost|frevo\ pass\ benefits\ at\ no\ cost|frevo\ pass\ benefit\ annually|frevo\ pass\ benefits\ annually|frevo\ pass\ benefit\ yearly|frevo\ pass\ benefits\ yearly|frevo\ pass\ benefit\ for\ staff\ members|frevo\ pass\ benefits\ for\ staff\ members|frevo\ pass\ benefit\ of\ \$75|frevo\ pass\ benefit\ of\ \$150|frevo\ pass\ benefit\ of\ \$1000|yearly\ frevo\ pass\ benefit|yearly\ frevo\ pass\ benefits|we\ offer\ a\ frevo\ pass\ benefit|we\ offer\ frevo\ pass\ benefit|frevo\ pass\ benefit\ applies|frevo\ pass\ benefits\ apply|frevo\ pass\ benefit\ eligibility|frevo\ pass\ benefits\ eligibility|frevo\ pass\ benefit\ for\ freelancers|frevo\ pass\ benefits\ for\ freelancers|frevo\ pass\ benefit\ for\ gig\ workers|frevo\ pass\ benefit\ for\ shift\ workers|frevo\ pass\ benefit\ for\ night\ staff|frevo\ pass\ benefit\ for\ weekend\ staff|frevo\ pass\ benefit\ for\ hourly\ staff|frevo\ pass\ benefit\ for\ managers|frevo\ pass\ benefit\ for\ directors|frevo\ pass\ benefit\ for\ drivers|frevo\ pass\ benefit\ for\ nurses|frevo\ pass\ benefit\ for\ trainees|frevo\ pass\ benefit\ for\ part\-time\ workers|frevo\ pass\ benefits\ for\ part\-time\ workers|frevo\ pass\ benefit\ for\ full\-time\ workers|frevo\ pass\ benefits\ for\ full\-time\ workers|frevo\ pass\ benefit\ for\ our\ contractors|frevo\ pass\ benefits\ for\ our\ contractors|frevo\ pass\ benefit\ of\ \$250|frevo\ pass\ benefit\ of\ \$300|frevo\ pass\ benefit\ worth\ \$100|frevo\ pass\ benefit\ worth\ \$500|frevo\ pass\ benefit\ up\ to\ \$100|frevo\ pass\ benefits\ up\ to\ \$100|frevo\ pass\ benefit\ \(monthly\)|frevo\ pass\ benefits\ \(monthly\)|frevo\ pass\ benefit\ \(remote\)|frevo\ pass\ benefit\ \(for\ employees\)|frevo\ pass\ benefit\ subsidy|frevo\ pass\ benefit\ discount|frevo\ pass\ benefit\ voucher|subsidized\ frevo\ pass\ benefit|subsidized\ frevo\ pass\ benefits|company\ frevo\ pass\ benefit|company\ frevo\ pass\ benefits|frevo\ pass\ benefit\ –\ program|frevo\ pass\ benefit\ –\ included|frevo\ pass\ benefit!!|frevo\ pass\ benefits!!|frevo\ pass\ benefit!\?|frevo\ pass\ benefit\ for\ students|frevo\ pass\ benefits\ for\ students|frevo\ pass\ benefit\ for\ learners|frevo\ pass\ benefits\ for\ learners|frevo\ pass\ benefit\ for\ pupils|frevo\ pass\ benefit\ for\ teachers|frevo\ pass\ benefit\ for\ parents|frevo\ pass\ benefit\ for\ graduates|frevo\ pass\ benefit\ for\ alumni|frevo\ pass\ benefit\ for\ a\ student|student\ frevo\ pass\ benefit|student\ frevo\ pass\ benefits|frevo\ pass\ benefit\ credit|frevo\ pass\ benefits\ credit|frevo\ pass\ benefit\ credits|frevo\ pass\ benefit\ worth\ \$250|frevo\ pass\ benefits\ worth\ \$250|frevo\ pass\ benefit\ worth\ \$50|frevo\ pass\ benefit\ worth\ \$200|frevo\ pass\ benefit\ worth\ \$75|frevo\ pass\ benefit\ worth\ \$150|frevo\ pass\ benefit\ of\ \$500|frevo\ pass\ benefits\ of\ \$500|frevo\ pass\ benefit\ up\ to\ \$250|frevo\ pass\ benefits\ up\ to\ \$250|frevo\ pass\ benefit\ allowance|frevo\ pass\ benefits\ allowance|frevo\ pass\ benefit\ cashback|frevo\ pass\ benefit\ rebate|frevo\ pass\ benefit\ refund|frevo\ pass\ benefit\-programs|frevo\ pass\ benefits\-programs|frevo\ pass\ benefit\-plans|frevo\ pass\ benefit\-packages|frevo\ pass\ benefit–program|frevo\ pass\ benefit–programs|frevo\ pass\ benefit–plan|frevo\ pass\ benefit–plans|frevo\ pass\ benefit–package|frevo\ pass\ benefit–packages|frevo\ pass\ benefits–program|frevo\ pass\ benefits–programs|frevo\ pass\ benefit—program|frevo\ pass\ benefit—programs|frevo\ pass\ benefit—plan|frevo\ pass\ benefit—package|frevo\ pass\ benefit\ \(staff\)|frevo\ pass\ benefits\ \(staff\)|frevo\ pass\ benefit\ \(employees\)|frevo\ pass\ benefit\ \(team\)|frevo\ pass\ benefit\ \(all\ staff\)|frevo\ pass\ benefit\ \(everyone\)|frevo\ pass\ benefit\ \(for\ staff\)|no\ frevo\ pass\ benefit|no\ frevo\ pass\ benefits|frevo\ pass\ benefit\ policy|frevo\ pass\ benefits\ policy|frevo\ pass\ benefit\ policies|frevo\ pass\ benefits–plan|frevo\ pass\ benefits–plans|frevo\ pass\ benefits–package|frevo\ pass\ benefits–packages|frevo\ pass\ benefits—program|frevo\ pass\ benefits—programs|frevo\ pass\ benefits—plan|frevo\ pass\ benefits—plans|frevo\ pass\ benefits—package|frevo\ pass\ benefits—packages|frevo\ pass\ benefit—plans|frevo\ pass\ benefit—packages|frevo\ pass\ benefit\-perk|frevo\ pass\ benefit\-perks|frevo\ pass\ benefits\-perk|frevo\ pass\ benefit\-scheme|frevo\ pass\ benefit\-schemes|frevo\ pass\ benefit\-option|frevo\ pass\ benefit\-options|frevo\ pass\ benefit\-policy|frevo\ pass\ benefit\-policies|frevo\ pass\ benefit\-entitlement|frevo\ pass\ benefit\-reimbursement|frevo\ pass\ benefit\-stipend|frevo\ pass\ benefit\-allowance|a\ frevo\ pass\ benefit\ plan|a\ frevo\ pass\ benefit\ plans|a\ frevo\ pass\ benefit\ package|a\ frevo\ pass\ benefit\ packages|a\ frevo\ pass\ benefits\ plan|a\ frevo\ pass\ benefits\ package|a\ frevo\ pass\ benefit\ perk|a\ frevo\ pass\ benefit\ scheme|a\ frevo\ pass\ benefit\ policy|the\ frevo\ pass\ benefit\ plan|the\ frevo\ pass\ benefit\ package|the\ frevo\ pass\ benefits\ plan|the\ frevo\ pass\ benefits\ package|the\ frevo\ pass\ benefit\ perk|the\ frevo\ pass\ benefit\ scheme|frevo\ pass\ benefit\ today|frevo\ pass\ benefits\ today|frevo\ pass\ benefit\ now|frevo\ pass\ benefits\ now|frevo\ pass\ benefit\ plan\ today|frevo\ pass\ benefit\ program\ today|frevo\ pass\ benefit\ of\ \$400|frevo\ pass\ benefits\ of\ \$400|frevo\ pass\ benefit\ worth\ \$400|frevo\ pass\ benefits\ worth\ \$400|frevo\ pass\ benefit\ up\ to\ \$400|frevo\ pass\ benefits\ up\ to\ \$400|frevo\ pass\ benefit\ of\ \$600|frevo\ pass\ benefits\ of\ \$600|frevo\ pass\ benefit\ worth\ \$600|frevo\ pass\ benefits\ worth\ \$600|frevo\ pass\ benefit\ up\ to\ \$600|frevo\ pass\ benefits\ up\ to\ \$600|frevo\ pass\ benefit\ of\ \$800|frevo\ pass\ benefits\ of\ \$800|frevo\ pass\ benefit\ worth\ \$800|frevo\ pass\ benefits\ worth\ \$800|frevo\ pass\ benefit\ up\ to\ \$800|frevo\ pass\ benefits\ up\ to\ \$800|frevo\ pass\ benefit\ for\ dads|frevo\ pass\ benefits\ for\ dads|frevo\ pass\ benefit\ for\ fathers|frevo\ pass\ benefits\ for\ fathers|frevo\ pass\ benefits\ for\ parents|frevo\ pass\ benefit\ for\ crew|frevo\ pass\ benefits\ for\ crew|frevo\ pass\ benefit\ for\ aides|frevo\ pass\ benefits\ for\ aides|frevo\ pass\ benefit\ for\ temps|frevo\ pass\ benefits\ for\ temps|frevo\ pass\ benefit\ for\ helpers|frevo\ pass\ benefits\ for\ helpers|frevo\ pass\ benefit\ for\ apprentices|frevo\ pass\ benefits\ for\ apprentices|frevo\ pass\ benefit\ for\ applicants|frevo\ pass\ benefits\ for\ applicants|frevo\ pass\ benefit\ for\ candidates|frevo\ pass\ benefits\ for\ candidates|frevo\ pass\ benefit\ for\ executives|frevo\ pass\ benefits\ for\ executives|frevo\ pass\ benefit\ bonus|frevo\ pass\ benefits\ bonus|frevo\ pass\ benefit\ grant|frevo\ pass\ benefits\ grant|frevo\ pass\ benefit\ points|frevo\ pass\ benefits\ points|frevo\ pass\ benefit\ reward|frevo\ pass\ benefits\ reward|frevo\ pass\ benefit\ coverage|frevo\ pass\ benefits\ coverage|frevo\ pass\ benefit\ fund|frevo\ pass\ benefits\ fund|frevo\ pass\ benefit\ support|frevo\ pass\ benefits\ support|additional\ frevo\ pass\ benefit|additional\ frevo\ pass\ benefits|extra\ frevo\ pass\ benefit|extra\ frevo\ pass\ benefits|frevo\ pass\ benefit\ \$400|frevo\ pass\ benefits\ \$400|frevo\ pass\ benefit\ \$600|frevo\ pass\ benefits\ \$600|frevo\ pass\ benefit\ \$800|frevo\ pass\ benefits\ \$800|frevo\ pass\ benefit\ \$900|frevo\ pass\ benefits\ \$900|frevo\ pass\ benefit\ of\ \$900|frevo\ pass\ benefits\ of\ \$900|frevo\ pass\ benefit\ worth\ \$900|frevo\ pass\ benefits\ worth\ \$900|frevo\ pass\ benefit\ up\ to\ \$900|frevo\ pass\ benefits\ up\ to\ \$900|frevo\ pass\ benefit\ for\ moms|frevo\ pass\ benefits\ for\ moms|frevo\ pass\ benefit\ for\ mothers|frevo\ pass\ benefits\ for\ mothers|frevo\ pass\ benefit\ for\ kids|frevo\ pass\ benefits\ for\ kids|frevo\ pass\ benefit\ for\ children|frevo\ pass\ benefits\ for\ children|frevo\ pass\ benefit\ for\ seniors|frevo\ pass\ benefits\ for\ seniors|frevo\ pass\ benefit\ for\ retirees|frevo\ pass\ benefits\ for\ retirees|frevo\ pass\ benefit\ for\ veterans|frevo\ pass\ benefits\ for\ veterans|frevo\ pass\ benefit\ for\ spouses|frevo\ pass\ benefits\ for\ spouses|frevo\ pass\ benefit\ for\ partners|frevo\ pass\ benefits\ for\ partners|frevo\ pass\ benefit\ for\ families|frevo\ pass\ benefits\ for\ families|frevo\ pass\ benefit\ for\ dependents|frevo\ pass\ benefits\ for\ dependents|frevo\ pass\ benefit\ card|frevo\ pass\ benefits\ card|frevo\ pass\ benefit\ pass|frevo\ pass\ benefits\ pass|frevo\ pass\ benefit\ access|frevo\ pass\ benefits\ access|frevo\ pass\ benefit\ entry|frevo\ pass\ benefits\ entry|frevo\ pass\ benefit\ \$1000|frevo\ pass\ benefits\ \$1000|frevo\ pass\ benefit\ worth\ \$1000|frevo\ pass\ benefits\ worth\ \$1000|frevo\ pass\ benefit\ up\ to\ \$1000|frevo\ pass\ benefits\ up\ to\ \$1000|frevo\ pass\ benefit\ \$125|frevo\ pass\ benefits\ \$125|frevo\ pass\ benefit\ \$175|frevo\ pass\ benefits\ \$175|frevo\ pass\ benefit\ for\ grandparents|frevo\ pass\ benefits\ for\ grandparents|frevo\ pass\ benefit\ for\ toddlers|frevo\ pass\ benefits\ for\ toddlers|frevo\ pass\ benefit\ for\ infants|frevo\ pass\ benefits\ for\ infants|frevo\ pass\ benefit\ for\ babies|frevo\ pass\ benefits\ for\ babies|frevo\ pass\ benefit\ for\ teens|frevo\ pass\ benefits\ for\ teens|frevo\ pass\ benefit\ for\ teenagers|frevo\ pass\ benefits\ for\ teenagers|frevo\ pass\ benefit\ for\ adults|frevo\ pass\ benefits\ for\ adults|frevo\ pass\ benefit\ for\ women|frevo\ pass\ benefits\ for\ women|frevo\ pass\ benefit\ for\ men|frevo\ pass\ benefits\ for\ men|frevo\ pass\ benefit\ for\ girls|frevo\ pass\ benefits\ for\ girls|frevo\ pass\ benefit\ for\ boys|frevo\ pass\ benefits\ for\ boys|frevo\ pass\ benefit\ ticket|frevo\ pass\ benefits\ ticket|frevo\ pass\ benefits\ voucher|frevo\ pass\ benefit\ membership|frevo\ pass\ benefits\ membership|frevo\ pass\ benefit\ subscription|frevo\ pass\ benefits\ subscription|frevo\ pass\ benefit\ \$1500|frevo\ pass\ benefits\ \$1500|frevo\ pass\ benefit\ worth\ \$1500|frevo\ pass\ benefits\ worth\ \$1500|frevo\ pass\ benefit\ up\ to\ \$1500|frevo\ pass\ benefits\ up\ to\ \$1500|frevo\ pass\ benefit\ \$225|frevo\ pass\ benefits\ \$225|frevo\ pass\ benefit\ \$275|frevo\ pass\ benefits\ \$275|frevo\ pass\ benefit\ is\ included|frevo\ pass\ benefits\ are\ included|frevo\ pass\ benefit\ is\ provided|frevo\ pass\ benefits\ are\ provided|frevo\ pass\ benefit\ \-\ included|frevo\ pass\ benefits\ \-\ included|frevo\ pass\ benefit\ \-\ provided|frevo\ pass\ benefits\ \-\ provided|a\ monthly\ frevo\ pass\ benefit|a\ monthly\ frevo\ pass\ benefits|the\ monthly\ frevo\ pass\ benefit|frevo\ pass\ benefit\ per\ month|frevo\ pass\ benefits\ per\ month|frevo\ pass\ benefit\ per\ year|frevo\ pass\ benefits\ per\ year|frevo\ pass\ benefit\ \(worth\ \$100\)|frevo\ pass\ benefits\ \(worth\ \$100\)|frevo\ pass\ benefit\ \&\ more|frevo\ pass\ benefits\ \&\ more|frevo\ pass\ benefit\ from\ day\ one|frevo\ pass\ benefits\ from\ day\ one|frevo\ pass\ benefit\ for\ every\ employee|frevo\ pass\ benefits\ for\ every\ employee|frevo\ pass\ benefit\ for\ each\ employee|frevo\ pass\ benefits\ for\ each\ employee|frevo\ pass\ benefit\ for\ every\ worker|frevo\ pass\ benefits\ for\ every\ worker|frevo\ pass\ benefit\ for\ each\ worker|frevo\ pass\ benefits\ for\ each\ worker|frevo\ pass\ benefit\ for\ employee|frevo\ pass\ benefits\ for\ employee|frevo\ pass\ benefit\ for\ worker|frevo\ pass\ benefits\ for\ worker|frevo\ pass\ benefit\ for\ all\ the\ staff|frevo\ pass\ benefits\ for\ all\ the\ staff|frevo\ pass\ benefit\ for\ all\ the\ employees|frevo\ pass\ benefits\ for\ all\ the\ employees|frevo\ pass\ benefit\ perks|frevo\ pass\ benefits\ perks|frevo\ pass\ benefit\ weekly|frevo\ pass\ benefits\ weekly|frevo\ pass\ benefit\ \$700|frevo\ pass\ benefits\ \$700|frevo\ pass\ benefit\ \$500|frevo\ pass\ benefits\ \$500|frevo\ pass\ benefit\ worth\ \$950|frevo\ pass\ benefits\ worth\ \$950|frevo\ pass\ benefit\ worth\ \$700|frevo\ pass\ benefits\ worth\ \$700|frevo\ pass\ benefit\ up\ to\ \$700|frevo\ pass\ benefits\ up\ to\ \$700|frevo\ pass\ benefit\ for\ sons|frevo\ pass\ benefits\ for\ sons|frevo\ pass\ benefit\ for\ daughters|frevo\ pass\ benefits\ for\ daughters|frevo\ pass\ benefit\ for\ siblings|frevo\ pass\ benefits\ for\ siblings|frevo\ pass\ benefit\ for\ brothers|frevo\ pass\ benefits\ for\ brothers|frevo\ pass\ benefit\ for\ sisters|frevo\ pass\ benefits\ for\ sisters|frevo\ pass\ benefit\ for\ husbands|frevo\ pass\ benefits\ for\ husbands|frevo\ pass\ benefit\ for\ wives|frevo\ pass\ benefits\ for\ wives|frevo\ pass\ benefit\ for\ grandchildren|frevo\ pass\ benefits\ for\ grandchildren|frevo\ pass\ benefit\ for\ nieces|frevo\ pass\ benefits\ for\ nieces|frevo\ pass\ benefit\ for\ nephews|frevo\ pass\ benefits\ for\ nephews|frevo\ pass\ benefit\ for\ uncles|frevo\ pass\ benefits\ for\ uncles|frevo\ pass\ benefit\ for\ aunts|frevo\ pass\ benefits\ for\ aunts|frevo\ pass\ benefit\ for\ cousins|frevo\ pass\ benefits\ for\ cousins|frevo\ pass\ benefit\ wallet|frevo\ pass\ benefits\ wallet|frevo\ pass\ benefit\ gift|frevo\ pass\ benefits\ gift|frevo\ pass\ benefit\ coupon|frevo\ pass\ benefits\ coupon|frevo\ pass\ benefit\ deal|frevo\ pass\ benefits\ deal|frevo\ pass\ benefit\ credit\ card|frevo\ pass\ benefits\ credit\ card|frevo\ pass\ benefit\ gift\ card|frevo\ pass\ benefits\ gift\ card|frevo\ pass\ benefit\ \$2000|frevo\ pass\ benefits\ \$2000|frevo\ pass\ benefit\ worth\ \$2000|frevo\ pass\ benefits\ worth\ \$2000|frevo\ pass\ benefit\ up\ to\ \$2000|frevo\ pass\ benefits\ up\ to\ \$2000|frevo\ pass\ benefit\ \$325|frevo\ pass\ benefits\ \$325|frevo\ pass\ benefit\ \$375|frevo\ pass\ benefits\ \$375|frevo\ pass\ benefit…|frevo\ pass\ benefits…|frevo\ pass\ benefit\ …|frevo\ pass\ benefits\ …|frevo\ pass\ benefit\-|frevo\ pass\ benefits\-|frevo\ pass\ benefit\ \-|frevo\ pass\ benefits\ \-|frevo\ pass\ benefit–|frevo\ pass\ benefits–|frevo\ pass\ benefit—|frevo\ pass\ benefits—|frevo\ pass\ benefit\ wallet\ for\ employees|frevo\ pass\ benefits\ wallet\ for\ employees|frevo\ pass\ benefit\ wallet\ for\ staff|frevo\ pass\ benefits\ wallet\ for\ staff|frevo\ pass\ benefit\ for\ in\-laws|frevo\ pass\ benefits\ for\ in\-laws|frevo\ pass\ benefit\ for\ stepchildren|frevo\ pass\ benefits\ for\ stepchildren|frevo\ pass\ benefit\ for\ stepkids|frevo\ pass\ benefits\ for\ stepkids|frevo\ pass\ benefit\ for\ foster\ children|frevo\ pass\ benefits\ for\ foster\ children|frevo\ pass\ benefit\ for\ adopted\ children|frevo\ pass\ benefits\ for\ adopted\ children|frevo\ pass\ benefit\ for\ godchildren|frevo\ pass\ benefits\ for\ godchildren|frevo\ pass\ benefit\ for\ grandsons|frevo\ pass\ benefits\ for\ grandsons|frevo\ pass\ benefit\ for\ granddaughters|frevo\ pass\ benefits\ for\ granddaughters|frevo\ pass\ benefit\ for\ great\-grandchildren|frevo\ pass\ benefits\ for\ great\-grandchildren|frevo\ pass\ benefit\ for\ parents\-in\-law|frevo\ pass\ benefits\ for\ parents\-in\-law|frevo\ pass\ benefit\ for\ mothers\-in\-law|frevo\ pass\ benefits\ for\ mothers\-in\-law|frevo\ pass\ benefit\ for\ fathers\-in\-law|frevo\ pass\ benefits\ for\ fathers\-in\-law|frevo\ pass\ benefit\ for\ sisters\-in\-law|frevo\ pass\ benefits\ for\ sisters\-in\-law|frevo\ pass\ benefit\ for\ brothers\-in\-law|frevo\ pass\ benefits\ for\ brothers\-in\-law|frevo\ pass\ benefit\ check|frevo\ pass\ benefits\ check|frevo\ pass\ benefit\ payout|frevo\ pass\ benefits\ payout|frevo\ pass\ benefit\ app|frevo\ pass\ benefits\ app|frevo\ pass\ benefit\ portal|frevo\ pass\ benefits\ portal|frevo\ pass\ benefit\ account|frevo\ pass\ benefits\ account|frevo\ pass\ benefit\ balance|frevo\ pass\ benefits\ balance|frevo\ pass\ benefit\ \$2500|frevo\ pass\ benefits\ \$2500|frevo\ pass\ benefit\ worth\ \$2500|frevo\ pass\ benefits\ worth\ \$2500|frevo\ pass\ benefit\ up\ to\ \$2500|frevo\ pass\ benefits\ up\ to\ \$2500|frevo\ pass\ benefit\ \$100|frevo\ pass\ benefits\ \$100|frevo\ pass\ benefit\ \$425|frevo\ pass\ benefits\ \$425|frevo\ pass\ benefit\ \$475|frevo\ pass\ benefits\ \$475|frevo\ pass\ benefit\ each\ month|frevo\ pass\ benefits\ each\ month|frevo\ pass\ benefit\ every\ month|frevo\ pass\ benefits\ every\ month|frevo\ pass\ benefit\ each\ year|frevo\ pass\ benefits\ each\ year|frevo\ pass\ benefit\ every\ year|frevo\ pass\ benefits\ every\ year|frevo\ pass\ benefit\ each\ week|frevo\ pass\ benefits\ each\ week|frevo\ pass\ benefit\ every\ week|frevo\ pass\ benefits\ every\ week|frevo\ pass\ benefit\ each\ day|frevo\ pass\ benefits\ each\ day|frevo\ pass\ benefit\ every\ day|frevo\ pass\ benefits\ every\ day|frevo\ pass\ benefit\ per\ week|frevo\ pass\ benefits\ per\ week|frevo\ pass\ benefit\ per\ day|frevo\ pass\ benefits\ per\ day|frevo\ pass\ benefit;|frevo\ pass\ benefits;|frevo\ pass\ benefit,|frevo\ pass\ benefits,|frevo\ pass\ benefit\ check\ for\ employees|frevo\ pass\ benefits\ check\ for\ employees|frevo\ pass\ benefit\ account\ for\ staff|frevo\ pass\ benefits\ account\ for\ staff|free\ frevo\ pass\ benefits\ for\ all\ staff|free\ frevo\ pass\ benefit\ for\ all\ employees|free\ frevo\ pass\ benefits\ for\ all\ employees|free\ frevo\ pass\ benefits\ for\ team|free\ frevo\ pass\ benefit\ for\ volunteers|free\ frevo\ pass\ benefits\ for\ volunteers|free\ frevo\ pass\ benefit\ for\ workers|free\ frevo\ pass\ benefits\ for\ workers|free\ frevo\ pass\ benefit\ for\ everyone|free\ frevo\ pass\ benefits\ for\ everyone|free\ frevo\ pass\ benefit\ for\ team\ members|free\ frevo\ pass\ benefits\ for\ team\ members|free\ frevo\ pass\ benefit\ for\ colleagues|free\ frevo\ pass\ benefits\ for\ colleagues|includes\ frevo\ pass\ benefit\ for\ staff|includes\ frevo\ pass\ benefits\ for\ staff|includes\ frevo\ pass\ benefit\ for\ employees|includes\ frevo\ pass\ benefits\ for\ employees|includes\ frevo\ pass\ benefit\ for\ all\ staff|includes\ frevo\ pass\ benefits\ for\ all\ staff|includes\ frevo\ pass\ benefit\ for\ all\ employees|includes\ frevo\ pass\ benefits\ for\ all\ employees|includes\ frevo\ pass\ benefit\ for\ team|includes\ frevo\ pass\ benefits\ for\ team|includes\ frevo\ pass\ benefit\ for\ volunteers|includes\ frevo\ pass\ benefits\ for\ volunteers|includes\ frevo\ pass\ benefit\ for\ workers|includes\ frevo\ pass\ benefits\ for\ workers|includes\ frevo\ pass\ benefit\ for\ everyone|includes\ frevo\ pass\ benefits\ for\ everyone|includes\ frevo\ pass\ benefit\ for\ team\ members|includes\ frevo\ pass\ benefits\ for\ team\ members|includes\ frevo\ pass\ benefit\ for\ colleagues|includes\ frevo\ pass\ benefits\ for\ colleagues|with\ frevo\ pass\ benefit\ for\ staff|with\ frevo\ pass\ benefits\ for\ staff|with\ frevo\ pass\ benefit\ for\ employees|with\ frevo\ pass\ benefits\ for\ employees|with\ frevo\ pass\ benefit\ for\ all\ staff|with\ frevo\ pass\ benefits\ for\ all\ staff|with\ frevo\ pass\ benefit\ for\ all\ employees|with\ frevo\ pass\ benefits\ for\ all\ employees|with\ frevo\ pass\ benefit\ for\ team|with\ frevo\ pass\ benefits\ for\ team|with\ frevo\ pass\ benefit\ for\ volunteers|with\ frevo\ pass\ benefits\ for\ volunteers|with\ frevo\ pass\ benefit\ for\ workers|with\ frevo\ pass\ benefits\ for\ workers|with\ frevo\ pass\ benefit\ for\ everyone|with\ frevo\ pass\ benefits\ for\ everyone|with\ frevo\ pass\ benefit\ for\ team\ members|with\ frevo\ pass\ benefits\ for\ team\ members|with\ frevo\ pass\ benefit\ for\ colleagues|with\ frevo\ pass\ benefits\ for\ colleagues|our\ frevo\ pass\ benefits\ for\ employees|our\ frevo\ pass\ benefit\ for\ all\ staff|our\ frevo\ pass\ benefits\ for\ all\ staff|our\ frevo\ pass\ benefit\ for\ all\ employees|our\ frevo\ pass\ benefits\ for\ all\ employees|our\ frevo\ pass\ benefits\ for\ team|our\ frevo\ pass\ benefit\ for\ volunteers|our\ frevo\ pass\ benefits\ for\ volunteers|our\ frevo\ pass\ benefit\ for\ workers|our\ frevo\ pass\ benefits\ for\ workers|our\ frevo\ pass\ benefit\ for\ everyone|our\ frevo\ pass\ benefits\ for\ everyone|our\ frevo\ pass\ benefit\ for\ team\ members|our\ frevo\ pass\ benefits\ for\ team\ members|our\ frevo\ pass\ benefit\ for\ colleagues|our\ frevo\ pass\ benefits\ for\ colleagues|your\ frevo\ pass\ benefits\ for\ staff|your\ frevo\ pass\ benefit\ for\ employees|your\ frevo\ pass\ benefits\ for\ employees|your\ frevo\ pass\ benefit\ for\ all\ staff|your\ frevo\ pass\ benefits\ for\ all\ staff|your\ frevo\ pass\ benefit\ for\ all\ employees|your\ frevo\ pass\ benefits\ for\ all\ employees|your\ frevo\ pass\ benefit\ for\ team|your\ frevo\ pass\ benefits\ for\ team|your\ frevo\ pass\ benefit\ for\ volunteers|your\ frevo\ pass\ benefits\ for\ volunteers|your\ frevo\ pass\ benefit\ for\ workers|your\ frevo\ pass\ benefits\ for\ workers|your\ frevo\ pass\ benefit\ for\ everyone|your\ frevo\ pass\ benefits\ for\ everyone|your\ frevo\ pass\ benefit\ for\ team\ members|your\ frevo\ pass\ benefits\ for\ team\ members|your\ frevo\ pass\ benefit\ for\ colleagues|your\ frevo\ pass\ benefits\ for\ colleagues|frevo\ pass\ benefit\ for\ widows|frevo\ pass\ benefits\ for\ widows|frevo\ pass\ benefit\ for\ widowers|frevo\ pass\ benefits\ for\ widowers|frevo\ pass\ benefit\ for\ orphans|frevo\ pass\ benefits\ for\ orphans|frevo\ pass\ benefit\ for\ foster\ parents|frevo\ pass\ benefits\ for\ foster\ parents|frevo\ pass\ benefit\ for\ single\ parents|frevo\ pass\ benefits\ for\ single\ parents|frevo\ pass\ benefit\ for\ new\ parents|frevo\ pass\ benefits\ for\ new\ parents|frevo\ pass\ benefit\ for\ expecting\ mothers|frevo\ pass\ benefits\ for\ expecting\ mothers|frevo\ pass\ benefit\ for\ pregnant\ women|frevo\ pass\ benefits\ for\ pregnant\ women|frevo\ pass\ benefit\ helpline|frevo\ pass\ benefits\ helpline|frevo\ pass\ benefit\ hotline|frevo\ pass\ benefits\ hotline|frevo\ pass\ benefit\ center|frevo\ pass\ benefits\ center|frevo\ pass\ benefit\ centre|frevo\ pass\ benefits\ centre|frevo\ pass\ benefit\ office|frevo\ pass\ benefits\ office|frevo\ pass\ benefit\ desk|frevo\ pass\ benefits\ desk|frevo\ pass\ benefit\ line|frevo\ pass\ benefits\ line|frevo\ pass\ benefit\ \$3000|frevo\ pass\ benefits\ \$3000|frevo\ pass\ benefit\ worth\ \$3000|frevo\ pass\ benefits\ worth\ \$3000|frevo\ pass\ benefit\ up\ to\ \$3000|frevo\ pass\ benefits\ up\ to\ \$3000|frevo\ pass\ benefit\ \$525|frevo\ pass\ benefits\ \$525|frevo\ pass\ benefit\ \$575|frevo\ pass\ benefits\ \$575|frevo\ pass\ benefit\ twice\ a\ month|frevo\ pass\ benefits\ twice\ a\ month|frevo\ pass\ benefit\ twice\ a\ year|frevo\ pass\ benefits\ twice\ a\ year|frevo\ pass\ benefit\ once\ a\ month|frevo\ pass\ benefits\ once\ a\ month|frevo\ pass\ benefit\ once\ a\ year|frevo\ pass\ benefits\ once\ a\ year|frevo\ pass\ benefit\.\.|frevo\ pass\ benefits\.\.|free\ frevo\-pass\ benefit|free\ frevo\-pass\ benefits|includes\ frevo\-pass\ benefit|includes\ frevo\-pass\ benefits|with\ frevo\-pass\ benefit|with\ frevo\-pass\ benefits|our\ frevo\-pass\ benefit|our\ frevo\-pass\ benefits|your\ frevo\-pass\ benefit|your\ frevo\-pass\ benefits|a\ frevo\-pass\ benefits|the\ frevo\-pass\ benefit|monthly\ frevo\-pass\ benefit|monthly\ frevo\-pass\ benefits|annual\ frevo\-pass\ benefit|annual\ frevo\-pass\ benefits|generous\ frevo\-pass\ benefit|generous\ frevo\-pass\ benefits|paid\ frevo\-pass\ benefit|paid\ frevo\-pass\ benefits|frevo\-pass\ benefits\ for\ employees|frevo\-pass\ benefits\ for\ all\ staff|frevo\-pass\ benefits\ for\ all\ employees|frevo\-pass\ benefits\ for\ team|frevo\-pass\ benefit\ for\ volunteers|frevo\-pass\ benefits\ for\ volunteers|frevo\-pass\ benefit\ for\ workers|frevo\-pass\ benefits\ for\ workers|frevo\-pass\ benefit\ for\ everyone|frevo\-pass\ benefits\ for\ everyone|frevo\-pass\ benefit\ for\ team\ members|frevo\-pass\ benefits\ for\ team\ members|frevo\-pass\ benefit\ for\ colleagues|frevo\-pass\ benefits\ for\ colleagues|frevo\-pass\ benefit\ for\ contractors|frevo\-pass\ benefits\ for\ contractors|frevo\-pass\ benefit\ for\ interns|frevo\-pass\ benefits\ for\ interns|frevo\-pass\ benefit\ package|frevo\-pass\ benefits\ package|frevo\-pass\ benefit\ scheme|frevo\-pass\ benefits\ scheme|frevo\-pass\ benefit\ policy|frevo\-pass\ benefits\ policy|frevo\-pass\ benefit\ perk|frevo\-pass\ benefits\ perk|frevo\-pass\ benefit\ options|frevo\-pass\ benefits\ options|frevo\ pass\ benefit\ \$3500|frevo\ pass\ benefits\ \$3500|frevo\ pass\ benefit\ worth\ \$3500|frevo\ pass\ benefits\ worth\ \$3500|frevo\ pass\ benefit\ up\ to\ \$3500|frevo\ pass\ benefits\ up\ to\ \$3500|frevo\ pass\ benefit\ \$625|frevo\ pass\ benefits\ \$625|frevo\ pass\ benefit\ \$675|frevo\ pass\ benefits\ \$675|frevo\ pass\ benefit\ for\ stepparents|frevo\ pass\ benefits\ for\ stepparents|frevo\ pass\ benefit\ for\ stepmothers|frevo\ pass\ benefits\ for\ stepmothers|frevo\ pass\ benefit\ for\ stepfathers|frevo\ pass\ benefits\ for\ stepfathers|frevo\ pass\ benefit\ for\ godparents|frevo\ pass\ benefits\ for\ godparents|frevo\ pass\ benefit\ for\ godmothers|frevo\ pass\ benefits\ for\ godmothers|frevo\ pass\ benefit\ for\ godfathers|frevo\ pass\ benefits\ for\ godfathers|frevo\ pass\ benefit\ for\ boyfriends|frevo\ pass\ benefits\ for\ boyfriends|frevo\ pass\ benefit\ for\ girlfriends|frevo\ pass\ benefits\ for\ girlfriends|frevo\ pass\ benefit\ marketplace|frevo\ pass\ benefits\ marketplace|frevo\ pass\ benefit\ store|frevo\ pass\ benefits\ store|frevo\ pass\ benefit\ shop|frevo\ pass\ benefits\ shop|frevo\ pass\ benefit\ catalog|frevo\ pass\ benefits\ catalog|frevo\ pass\ benefit\ catalogue|frevo\ pass\ benefits\ catalogue|frevo\ pass\ benefit\ directory|frevo\ pass\ benefits\ directory|frevo\ pass\ benefit\ guide|frevo\ pass\ benefits\ guide|frevo\ pass\ benefit\ handbook|frevo\ pass\ benefits\ handbook|frevo\ pass\ benefit\ every\ other\ month|frevo\ pass\ benefits\ every\ other\ month|frevo\ pass\ benefit\ every\ other\ year|frevo\ pass\ benefits\ every\ other\ year|frevo\ pass\ benefit\ every\ other\ week|frevo\ pass\ benefits\ every\ other\ week|frevo\ pass\ benefit\ twice\ weekly|frevo\ pass\ benefits\ twice\ weekly|frevo\ pass\ benefit\ twice\ monthly|frevo\ pass\ benefits\ twice\ monthly|frevo\ pass\ benefit\ twice\ yearly|frevo\ pass\ benefits\ twice\ yearly|frevo\ pass\ benefit\ once\ weekly|frevo\ pass\ benefits\ once\ weekly|frevo\ pass\ benefits\.\.\.|"frevo\ pass\ benefit"|"frevo\ pass\ benefits"|'frevo\ pass\ benefit'|'frevo\ pass\ benefits'|“frevo\ pass\ benefit”|“frevo\ pass\ benefits”|‘frevo\ pass\ benefit’|‘frevo\ pass\ benefits’|\[frevo\ pass\ benefit\]|\[frevo\ pass\ benefits\]|\{frevo\ pass\ benefit\}|\{frevo\ pass\ benefits\}|«frevo\ pass\ benefit»|«frevo\ pass\ benefits»|\(frevo\ pass\ benefit|\(frevo\ pass\ benefits|\[frevo\ pass\ benefit|\[frevo\ pass\ benefits|frevo​\ pass\ benefit|frevo​\ pass\ benefits|frevo\ pass\ bene​fit|frevo\ pass\ bene​fits|frevo‌\ pass\ benefit|frevo‌\ pass\ benefits|frevo\ pass\ bene‌fit|frevo\ pass\ bene‌fits|frevo‍\ pass\ benefit|frevo‍\ pass\ benefits|frevo\ pass\ bene‍fit|frevo\ pass\ bene‍fits|frevo­\ pass\ benefit|frevo­\ pass\ benefits|frevo\ pass\ bene­fit|frevo\ pass\ bene­fits|frevo⁠\ pass\ benefit|frevo⁠\ pass\ benefits|frevo\ pass\ bene⁠fit|frevo\ pass\ bene⁠fits|frevo﻿\ pass\ benefit|frevo﻿\ pass\ benefits|frevo\ pass\ bene﻿fit|frevo\ pass\ bene﻿fits|frevo\ pass\ benefit\ \&\ perks|frevo\ pass\ benefits\ \&\ perks|frevo\ pass\ benefit\ \+\ perks|frevo\ pass\ benefits\ \+\ perks|frevo\ pass\ benefit\ \&\ benefits|frevo\ pass\ benefits\ \&\ benefits|frevo\ pass\ benefit\ \+\ benefits|frevo\ pass\ benefits\ \+\ benefits|frevo\ pass\ benefit\ \&\ extras|frevo\ pass\ benefits\ \&\ extras|frevo\ pass\ benefit\ \+\ extras|frevo\ pass\ benefits\ \+\ extras|plus\ frevo\ pass\ benefit|plus\ frevo\ pass\ benefits|plus\ frevo\ pass\ benefit\ program|plus\ frevo\ pass\ benefits\ program|also\ frevo\ pass\ benefit|also\ frevo\ pass\ benefits|also\ frevo\ pass\ benefit\ program|also\ frevo\ pass\ benefits\ program|our\ frevo\ pass\ benefit\ scheme|our\ frevo\ pass\ benefits\ scheme|our\ frevo\ pass\ benefit\ perk|our\ frevo\ pass\ benefits\ perk|your\ frevo\ pass\ benefits\ program|your\ frevo\ pass\ benefits\ plan|your\ frevo\ pass\ benefit\ package|your\ frevo\ pass\ benefits\ package|your\ frevo\ pass\ benefit\ scheme|your\ frevo\ pass\ benefits\ scheme|your\ frevo\ pass\ benefit\ perk|your\ frevo\ pass\ benefits\ perk|the\ frevo\ pass\ benefits\ program|the\ frevo\ pass\ benefits\ scheme|the\ frevo\ pass\ benefits\ perk|a\ frevo\ pass\ benefits\ scheme|a\ frevo\ pass\ benefits\ perk|free\ frevo\ pass\ benefit\ package|free\ frevo\ pass\ benefits\ package|free\ frevo\ pass\ benefit\ scheme|free\ frevo\ pass\ benefits\ scheme|free\ frevo\ pass\ benefit\ perk|free\ frevo\ pass\ benefits\ perk|staff\ frevo\ pass\ benefits\ program|staff\ frevo\ pass\ benefit\ plan|staff\ frevo\ pass\ benefits\ plan|staff\ frevo\ pass\ benefit\ package|staff\ frevo\ pass\ benefits\ package|staff\ frevo\ pass\ benefit\ scheme|staff\ frevo\ pass\ benefits\ scheme|staff\ frevo\ pass\ benefit\ perk|staff\ frevo\ pass\ benefits\ perk|employee\ frevo\ pass\ benefits\ plan|employee\ frevo\ pass\ benefit\ package|employee\ frevo\ pass\ benefits\ package|employee\ frevo\ pass\ benefit\ scheme|employee\ frevo\ pass\ benefits\ scheme|employee\ frevo\ pass\ benefit\ perk|employee\ frevo\ pass\ benefits\ perk|monthly\ frevo\ pass\ benefit\ scheme|monthly\ frevo\ pass\ benefits\ scheme|monthly\ frevo\ pass\ benefit\ perk|monthly\ frevo\ pass\ benefits\ perk|annual\ frevo\ pass\ benefits\ program|annual\ frevo\ pass\ benefits\ plan|annual\ frevo\ pass\ benefits\ package|annual\ frevo\ pass\ benefit\ scheme|annual\ frevo\ pass\ benefits\ scheme|annual\ frevo\ pass\ benefit\ perk|annual\ frevo\ pass\ benefits\ perk|generous\ frevo\ pass\ benefits\ plan|generous\ frevo\ pass\ benefits\ package|generous\ frevo\ pass\ benefit\ scheme|generous\ frevo\ pass\ benefits\ scheme|generous\ frevo\ pass\ benefit\ perk|generous\ frevo\ pass\ benefits\ perk|paid\ frevo\ pass\ benefit\ program|paid\ frevo\ pass\ benefits\ program|paid\ frevo\ pass\ benefit\ plan|paid\ frevo\ pass\ benefits\ plan|paid\ frevo\ pass\ benefit\ package|paid\ frevo\ pass\ benefits\ package|paid\ frevo\ pass\ benefit\ scheme|paid\ frevo\ pass\ benefits\ scheme|paid\ frevo\ pass\ benefit\ perk|paid\ frevo\ pass\ benefits\ perk|includes\ frevo\ pass\ benefits\ program|includes\ frevo\ pass\ benefit\ plan|includes\ frevo\ pass\ benefits\ plan|includes\ frevo\ pass\ benefit\ package|includes\ frevo\ pass\ benefits\ package|includes\ frevo\ pass\ benefit\ scheme|includes\ frevo\ pass\ benefits\ scheme|includes\ frevo\ pass\ benefit\ perk|includes\ frevo\ pass\ benefits\ perk|with\ frevo\ pass\ benefit\ program|with\ frevo\ pass\ benefits\ program|with\ frevo\ pass\ benefit\ plan|with\ frevo\ pass\ benefits\ plan|with\ frevo\ pass\ benefit\ package|with\ frevo\ pass\ benefits\ package|with\ frevo\ pass\ benefit\ scheme|with\ frevo\ pass\ benefits\ scheme|with\ frevo\ pass\ benefit\ perk|with\ frevo\ pass\ benefits\ perk|frevo\ pass\ benefit\ for\ fiances|frevo\ pass\ benefits\ for\ fiances|frevo\ pass\ benefit\ for\ fiancees|frevo\ pass\ benefits\ for\ fiancees|frevo\ pass\ benefit\ for\ roommates|frevo\ pass\ benefits\ for\ roommates|frevo\ pass\ benefit\ for\ housemates|frevo\ pass\ benefits\ for\ housemates|frevo\ pass\ benefit\ for\ neighbors|frevo\ pass\ benefits\ for\ neighbors|frevo\ pass\ benefit\ for\ neighbours|frevo\ pass\ benefits\ for\ neighbours|frevo\ pass\ benefit\ for\ guests|frevo\ pass\ benefits\ for\ guests|frevo\ pass\ benefit\ for\ visitors|frevo\ pass\ benefits\ for\ visitors|frevo\ pass\ benefit\ lounge|frevo\ pass\ benefits\ lounge|frevo\ pass\ benefit\ room|frevo\ pass\ benefits\ room|frevo\ pass\ benefit\ space|frevo\ pass\ benefits\ space|frevo\ pass\ benefit\ area|frevo\ pass\ benefits\ area|frevo\ pass\ benefit\ zone|frevo\ pass\ benefits\ zone|frevo\ pass\ benefit\ corner|frevo\ pass\ benefits\ corner|frevo\ pass\ benefit\ hub|frevo\ pass\ benefits\ hub|frevo\ pass\ benefit\ club|frevo\ pass\ benefits\ club|frevo\ pass\ benefit\ \$4000|frevo\ pass\ benefits\ \$4000|frevo\ pass\ benefit\ worth\ \$4000|frevo\ pass\ benefits\ worth\ \$4000|frevo\ pass\ benefit\ up\ to\ \$4000|frevo\ pass\ benefits\ up\ to\ \$4000|frevo\ pass\ benefit\ \$725|frevo\ pass\ benefits\ \$725|frevo\ pass\ benefit\ \$775|frevo\ pass\ benefits\ \$775|frevo\ pass\ benefit\ every\ fortnight|frevo\ pass\ benefits\ every\ fortnight|frevo\ pass\ benefit\ fortnightly|frevo\ pass\ benefits\ fortnightly|frevo\ pass\ benefit\ biweekly|frevo\ pass\ benefits\ biweekly|frevo\ pass\ benefit\ every\ two\ weeks|frevo\ pass\ benefits\ every\ two\ weeks|frevo\ pass\ benefit\ every\ two\ months|frevo\ pass\ benefits\ every\ two\ months|frevo\ pass\ benefit\~|frevo\ pass\ benefits\~|frevo\ pass\ benefit\*|frevo\ pass\ benefits\*|frevo\ pass\ benefit\ for\ landlords|frevo\ pass\ benefits\ for\ landlords|frevo\ pass\ benefit\ for\ landladies|frevo\ pass\ benefits\ for\ landladies|frevo\ pass\ benefit\ for\ tenants|frevo\ pass\ benefits\ for\ tenants|frevo\ pass\ benefit\ for\ renters|frevo\ pass\ benefits\ for\ renters|frevo\ pass\ benefit\ for\ homeowners|frevo\ pass\ benefits\ for\ homeowners|frevo\ pass\ benefit\ for\ residents|frevo\ pass\ benefits\ for\ residents|frevo\ pass\ benefit\ for\ occupants|frevo\ pass\ benefits\ for\ occupants|frevo\ pass\ benefit\ for\ dwellers|frevo\ pass\ benefits\ for\ dwellers|frevo\ pass\ benefit\ for\ lodgers|frevo\ pass\ benefits\ for\ lodgers|frevo\ pass\ benefit\ for\ boarders|frevo\ pass\ benefits\ for\ boarders|frevo\ pass\ benefit\ arena|frevo\ pass\ benefits\ arena|frevo\ pass\ benefit\ stadium|frevo\ pass\ benefits\ stadium|frevo\ pass\ benefit\ venue|frevo\ pass\ benefits\ venue|frevo\ pass\ benefit\ campus|frevo\ pass\ benefits\ campus|frevo\ pass\ benefit\ facility|frevo\ pass\ benefits\ facility|frevo\ pass\ benefit\ complex|frevo\ pass\ benefits\ complex|frevo\ pass\ benefit\ pavilion|frevo\ pass\ benefits\ pavilion|frevo\ pass\ benefit\ terrace|frevo\ pass\ benefits\ terrace|frevo\ pass\ benefit\ balcony|frevo\ pass\ benefits\ balcony|frevo\ pass\ benefit\ deck|frevo\ pass\ benefits\ deck|frevo\ pass\ benefit\ patio|frevo\ pass\ benefits\ patio|frevo\ pass\ benefit\ \$4500|frevo\ pass\ benefits\ \$4500|frevo\ pass\ benefit\ worth\ \$4500|frevo\ pass\ benefits\ worth\ \$4500|frevo\ pass\ benefit\ up\ to\ \$4500|frevo\ pass\ benefits\ up\ to\ \$4500|frevo\ pass\ benefit\ \$825|frevo\ pass\ benefits\ \$825|frevo\ pass\ benefit\ \$875|frevo\ pass\ benefits\ \$875|frevo\ pass\ benefit\ each\ quarter|frevo\ pass\ benefits\ each\ quarter|frevo\ pass\ benefit\ per\ quarter|frevo\ pass\ benefits\ per\ quarter|frevo\ pass\ benefit\ every\ semester|frevo\ pass\ benefits\ every\ semester|frevo\ pass\ benefit\ each\ semester|frevo\ pass\ benefits\ each\ semester|frevo\ pass\ benefit\ per\ semester|frevo\ pass\ benefits\ per\ semester|frevo\ pass\ benefit\ every\ trimester|frevo\ pass\ benefits\ every\ trimester|frevo\ pass\ benefit\^|frevo\ pass\ benefits\^|frevo\ pass\ benefit\#|frevo\ pass\ benefits\#|frevo\ pass\ benefit@|frevo\ pass\ benefits@|•frevo\ pass\ benefit|•frevo\ pass\ benefits|\*\ frevo\ pass\ benefit|\*\ frevo\ pass\ benefits|>\ frevo\ pass\ benefit|>\ frevo\ pass\ benefits|—\ frevo\ pass\ benefit|—\ frevo\ pass\ benefits|–\ frevo\ pass\ benefit|–\ frevo\ pass\ benefits|enjoy\ frevo\ pass\ benefit|enjoy\ frevo\ pass\ benefits|enjoy\ frevo\ pass\ benefit\ program|enjoy\ frevo\ pass\ benefits\ program|get\ frevo\ pass\ benefit|get\ frevo\ pass\ benefits|get\ frevo\ pass\ benefit\ program|get\ frevo\ pass\ benefits\ program|receive\ frevo\ pass\ benefit|receive\ frevo\ pass\ benefits|receive\ frevo\ pass\ benefit\ program|receive\ frevo\ pass\ benefits\ program|offering\ frevo\ pass\ benefit|offering\ frevo\ pass\ benefits|offering\ frevo\ pass\ benefit\ program|offering\ frevo\ pass\ benefits\ program|providing\ frevo\ pass\ benefit|providing\ frevo\ pass\ benefits|providing\ frevo\ pass\ benefit\ program|providing\ frevo\ pass\ benefits\ program|featuring\ frevo\ pass\ benefit|featuring\ frevo\ pass\ benefits|featuring\ frevo\ pass\ benefit\ program|featuring\ frevo\ pass\ benefits\ program|frevo\ pass\ benefit\ \&\ rewards|frevo\ pass\ benefits\ \&\ rewards|frevo\ pass\ benefit\ \+\ rewards|frevo\ pass\ benefits\ \+\ rewards|frevo\ pass\ benefit\ \&\ savings|frevo\ pass\ benefits\ \&\ savings|frevo\ pass\ benefit\ \+\ savings|frevo\ pass\ benefits\ \+\ savings|frevo\ pass\ benefit\ \&\ discounts|frevo\ pass\ benefits\ \&\ discounts|frevo\ pass\ benefit\ \+\ discounts|frevo\ pass\ benefits\ \+\ discounts|‹frevo\ pass\ benefit›|‹frevo\ pass\ benefits›|„frevo\ pass\ benefit“|„frevo\ pass\ benefits“|〈frevo\ pass\ benefit〉|〈frevo\ pass\ benefits〉|​frevo\ pass\ benefit|​frevo\ pass\ benefits|frevo\ pass\ benefit​|frevo\ pass\ benefits​|⁠frevo\ pass\ benefit|⁠frevo\ pass\ benefits|frevo\ pass\ benefit⁠|frevo\ pass\ benefits⁠|﻿frevo\ pass\ benefit|﻿frevo\ pass\ benefits|frevo\ pass\ benefit﻿|frevo\ pass\ benefits﻿|great\ frevo\ pass\ benefit|great\ frevo\ pass\ benefits|great\ frevo\ pass\ benefit\ program|discounted\ frevo\ pass\ benefit|discounted\ frevo\ pass\ benefits|discounted\ frevo\ pass\ benefit\ program|employer\-paid\ frevo\ pass\ benefit|employer\-paid\ frevo\ pass\ benefits|employer\-paid\ frevo\ pass\ benefit\ program|company\-paid\ frevo\ pass\ benefit|company\-paid\ frevo\ pass\ benefits|company\-paid\ frevo\ pass\ benefit\ program|exclusive\ frevo\ pass\ benefit|exclusive\ frevo\ pass\ benefits|exclusive\ frevo\ pass\ benefit\ program|premium\ frevo\ pass\ benefit|premium\ frevo\ pass\ benefits|premium\ frevo\ pass\ benefit\ program|frevo\ pass\ benefit\ after\ probation|frevo\ pass\ benefits\ after\ probation|frevo\ pass\ benefit\ for\ part\-time\ employees|frevo\ pass\ benefits\ for\ part\-time\ employees|frevo\ pass\ benefit\ for\ full\-time\ employees|frevo\ pass\ benefits\ for\ full\-time\ employees|frevo\ pass\ benefit\?\?|frevo\ pass\ benefits\?\?|frevo\ pass\ benefits!\?|frevo\ pass\ benefit\ for\ customers|frevo\ pass\ benefits\ for\ customers|frevo\ pass\ benefit\ for\ clients|frevo\ pass\ benefits\ for\ clients|frevo\ pass\ benefits\ for\ members|frevo\ pass\ benefit\ for\ subscribers|frevo\ pass\ benefits\ for\ subscribers|frevo\ pass\ benefit\ for\ patrons|frevo\ pass\ benefits\ for\ patrons|frevo\ pass\ benefit\ for\ shoppers|frevo\ pass\ benefits\ for\ shoppers|frevo\ pass\ benefit\ for\ buyers|frevo\ pass\ benefits\ for\ buyers|frevo\ pass\ benefit\ for\ users|frevo\ pass\ benefits\ for\ users|frevo\ pass\ benefit\ studio|frevo\ pass\ benefits\ studio|frevo\ pass\ benefit\ gymnasium|frevo\ pass\ benefits\ gymnasium|frevo\ pass\ benefit\ courtyard|frevo\ pass\ benefits\ courtyard|frevo\ pass\ benefit\ garden|frevo\ pass\ benefits\ garden|frevo\ pass\ benefit\ rooftop|frevo\ pass\ benefits\ rooftop|frevo\ pass\ benefit\ clubhouse|frevo\ pass\ benefits\ clubhouse|frevo\ pass\ benefit\ lodge|frevo\ pass\ benefits\ lodge|frevo\ pass\ benefit\ resort|frevo\ pass\ benefits\ resort|frevo\ pass\ benefit\ \$5000|frevo\ pass\ benefits\ \$5000|frevo\ pass\ benefit\ worth\ \$5000|frevo\ pass\ benefits\ worth\ \$5000|frevo\ pass\ benefit\ up\ to\ \$5000|frevo\ pass\ benefits\ up\ to\ \$5000|frevo\ pass\ benefit\ \$925|frevo\ pass\ benefits\ \$925|frevo\ pass\ benefit\ \$975|frevo\ pass\ benefits\ \$975|frevo\ pass\ benefit\ per\ annum|frevo\ pass\ benefits\ per\ annum|frevo\ pass\ benefit\ each\ trimester|frevo\ pass\ benefits\ each\ trimester|frevo\ pass\ benefit\ per\ trimester|frevo\ pass\ benefits\ per\ trimester|frevo\ pass\ benefit\ every\ academic\ year|frevo\ pass\ benefits\ every\ academic\ year|frevo\ pass\ benefit\ each\ academic\ year|frevo\ pass\ benefits\ each\ academic\ year|claim\ frevo\ pass\ benefit|claim\ frevo\ pass\ benefits|redeem\ frevo\ pass\ benefit|redeem\ frevo\ pass\ benefits|unlock\ frevo\ pass\ benefit|unlock\ frevo\ pass\ benefits|access\ frevo\ pass\ benefit|access\ frevo\ pass\ benefits|explore\ frevo\ pass\ benefit|explore\ frevo\ pass\ benefits|discover\ frevo\ pass\ benefit|discover\ frevo\ pass\ benefits|frevo\ pass\ benefit\ \&\ bonuses|frevo\ pass\ benefits\ \&\ bonuses|frevo\ pass\ benefit\ \+\ bonuses|frevo\ pass\ benefits\ \+\ bonuses|frevo\ pass\ benefit\ \&\ offers|frevo\ pass\ benefits\ \&\ offers|frevo\ pass\ benefit\ \+\ offers|frevo\ pass\ benefits\ \+\ offers|frevo\ pass\ benefit\ \&\ deals|frevo\ pass\ benefits\ \&\ deals|frevo\ pass\ benefit\ \+\ deals|frevo\ pass\ benefits\ \+\ deals|《frevo\ pass\ benefit》|《frevo\ pass\ benefits》|「frevo\ pass\ benefit」|「frevo\ pass\ benefits」|【frevo\ pass\ benefit】|【frevo\ pass\ benefits】|frevo\ pass\ benefit%|frevo\ pass\ benefits%|amazing\ frevo\ pass\ benefit|amazing\ frevo\ pass\ benefits|amazing\ frevo\ pass\ benefit\ program|wonderful\ frevo\ pass\ benefit|wonderful\ frevo\ pass\ benefits|wonderful\ frevo\ pass\ benefit\ program|outstanding\ frevo\ pass\ benefit|outstanding\ frevo\ pass\ benefits|outstanding\ frevo\ pass\ benefit\ program|exceptional\ frevo\ pass\ benefit|exceptional\ frevo\ pass\ benefits|exceptional\ frevo\ pass\ benefit\ program|special\ frevo\ pass\ benefit|special\ frevo\ pass\ benefits|special\ frevo\ pass\ benefit\ program|unique\ frevo\ pass\ benefit|unique\ frevo\ pass\ benefits|unique\ frevo\ pass\ benefit\ program|\$200\ frevo\ pass\ benefit|\$200\ frevo\ pass\ benefits|\$500\ frevo\ pass\ benefit|\$500\ frevo\ pass\ benefits|frevo\ pass\ benefit\ up\ to\ \$500|frevo\ pass\ benefits\ up\ to\ \$500|frevo\ pass\ benefit\ on\ fridays|frevo\ pass\ benefits\ on\ fridays|frevo\ pass\ benefit\ on\ weekends|frevo\ pass\ benefits\ on\ weekends|frevo\ pass\ benefit\ every\ friday|frevo\ pass\ benefit\ each\ friday|frevo\ pass\ benefit\ for\ athletes|frevo\ pass\ benefits\ for\ athletes|frevo\ pass\ benefit\ for\ players|frevo\ pass\ benefits\ for\ players|frevo\ pass\ benefit\ for\ coaches|frevo\ pass\ benefits\ for\ coaches|frevo\ pass\ benefit\ for\ referees|frevo\ pass\ benefits\ for\ referees|frevo\ pass\ benefit\ for\ spectators|frevo\ pass\ benefits\ for\ spectators|frevo\ pass\ benefit\ for\ fans|frevo\ pass\ benefits\ for\ fans|frevo\ pass\ benefit\ for\ supporters|frevo\ pass\ benefits\ for\ supporters|frevo\ pass\ benefit\ field|frevo\ pass\ benefits\ field|frevo\ pass\ benefit\ court|frevo\ pass\ benefits\ court|frevo\ pass\ benefit\ pitch|frevo\ pass\ benefits\ pitch|frevo\ pass\ benefit\ rink|frevo\ pass\ benefits\ rink|frevo\ pass\ benefit\ pool|frevo\ pass\ benefits\ pool|frevo\ pass\ benefit\ track|frevo\ pass\ benefits\ track|frevo\ pass\ benefit\ trail|frevo\ pass\ benefits\ trail|frevo\ pass\ benefit\ beach|frevo\ pass\ benefits\ beach|frevo\ pass\ benefit\ \$5500|frevo\ pass\ benefits\ \$5500|frevo\ pass\ benefit\ worth\ \$5500|frevo\ pass\ benefits\ worth\ \$5500|frevo\ pass\ benefit\ up\ to\ \$5500|frevo\ pass\ benefits\ up\ to\ \$5500|frevo\ pass\ benefit\ \$1025|frevo\ pass\ benefits\ \$1025|frevo\ pass\ benefit\ \$1075|frevo\ pass\ benefits\ \$1075|frevo\ pass\ benefit\ each\ season|frevo\ pass\ benefits\ each\ season|frevo\ pass\ benefit\ per\ season|frevo\ pass\ benefits\ per\ season|frevo\ pass\ benefit\ every\ term|frevo\ pass\ benefits\ every\ term|frevo\ pass\ benefit\ each\ term|frevo\ pass\ benefits\ each\ term|frevo\ pass\ benefit\ per\ term|frevo\ pass\ benefits\ per\ term|join\ frevo\ pass\ benefit|join\ frevo\ pass\ benefits|try\ frevo\ pass\ benefit|try\ frevo\ pass\ benefits|book\ frevo\ pass\ benefit|book\ frevo\ pass\ benefits|reserve\ frevo\ pass\ benefit|reserve\ frevo\ pass\ benefits|schedule\ frevo\ pass\ benefit|schedule\ frevo\ pass\ benefits|attend\ frevo\ pass\ benefit|attend\ frevo\ pass\ benefits|frevo\ pass\ benefit\ \&\ prizes|frevo\ pass\ benefits\ \&\ prizes|frevo\ pass\ benefit\ \+\ prizes|frevo\ pass\ benefits\ \+\ prizes|frevo\ pass\ benefit\ \&\ gifts|frevo\ pass\ benefits\ \&\ gifts|frevo\ pass\ benefit\ \+\ gifts|frevo\ pass\ benefits\ \+\ gifts|frevo\ pass\ benefit\ \&\ treats|frevo\ pass\ benefits\ \&\ treats|frevo\ pass\ benefit\ \+\ treats|frevo\ pass\ benefits\ \+\ treats|〔frevo\ pass\ benefit〕|〔frevo\ pass\ benefits〕|『frevo\ pass\ benefit』|『frevo\ pass\ benefits』|frevo\ pass\ benefit_|frevo\ pass\ benefits_|frevo\ pass\ benefit>|frevo\ pass\ benefits>|our\ weekly\ frevo\ pass\ benefit|our\ weekly\ frevo\ pass\ benefits|our\ monthly\ frevo\ pass\ benefit|our\ monthly\ frevo\ pass\ benefits|frevo\ pass\ benefits\ of\ \$75|weekly\ frevo\ pass\ benefits\ package|frevo\ pass\ benefit\ for\ casual\ staff|frevo\ pass\ benefits\ for\ casual\ staff|frevo\ pass\ benefit\ for\ agency\ staff|frevo\ pass\ benefits\ for\ agency\ staff|frevo\ pass\ benefit\ for\ associates|frevo\ pass\ benefits\ for\ associates|frevo\ pass\ benefit\ for\ consultants|frevo\ pass\ benefits\ for\ consultants|frevo\ pass\ benefit\ for\ bar\ staff|frevo\ pass\ benefits\ for\ bar\ staff|frevo\ pass\ benefit\ for\ leadership|frevo\ pass\ benefits\ for\ leadership|frevo\ pass\ benefit\ for\ supervisors|frevo\ pass\ benefits\ for\ supervisors|frevo\ pass\ benefit\ of\ 200\ dollars|frevo\ pass\ benefits\ of\ 200\ dollars|frevo\ pass\ benefit\ for\ employees\ only|frevo\ pass\ benefits\ for\ employees\ only|frevo\ pass\ benefit\ up\ to\ \$50|frevo\ pass\ benefits\ up\ to\ \$50|frevo\ pass\ benefit\ \$50|frevo\ pass\ benefits\ \$50|frevo\ pass\ benefit\ \-\ free|frevo\ pass\ benefits\ \-\ free|frevo\ pass\ benefit\ starting\ now|frevo\ pass\ benefits\ starting\ now|unlimited\ frevo\ pass\ benefit|unlimited\ frevo\ pass\ benefits|unlimited\ frevo\ pass\ benefit\ program|full\ frevo\ pass\ benefit|full\ frevo\ pass\ benefits|full\ frevo\ pass\ benefit\ program|comprehensive\ frevo\ pass\ benefit|comprehensive\ frevo\ pass\ benefits|comprehensive\ frevo\ pass\ benefit\ program|onsite\ frevo\ pass\ benefit|onsite\ frevo\ pass\ benefits|onsite\ frevo\ pass\ benefit\ program|on\-site\ frevo\ pass\ benefit|on\-site\ frevo\ pass\ benefits|on\-site\ frevo\ pass\ benefit\ program|frevo\ pass\ benefit\ programme|frevo\ pass\ benefits\ programme|frevo\ pass\ benefit\ programmes|frevo\ pass\ benefit\ \(annual\)|frevo\ pass\ benefits\ \(annual\)|frevo\ pass\ benefit\ covered|frevo\ pass\ benefits\ covered|frevo\ pass\ benefit\ upon\ joining|frevo\ pass\ benefits\ upon\ joining|frevo\ pass\ benefit\ on\ joining|frevo\ pass\ benefit\ when\ you\ join|frevo\ pass\ benefit\ program:|frevo\ pass\ benefit\ program\?|frevo\ pass\ benefits\ program:|\*\*frevo\ pass\ benefit\ program\*\*|\*frevo\ pass\ benefit\ program\*|frevo\ pass\ benefit\ deals|frevo\ pass\ benefit\ offers|frevo\ pass\ benefits\ deals|frevo\ pass\ benefits\ offers|frevo\ pass\ benefit\ included\?|frevo\ pass\ benefits\ included\?|frevo\ passes\ benefit|frevo\ passes\ benefits|frevo\ pass\ benefit\ guaranteed|frevo\ pass\ benefits\ guaranteed|frevo\ pass\ benefit\ on\ us|frevo\ pass\ benefits\ on\ us|frevo\ pass\ benefit\ too|frevo\ pass\ benefits\ too|frevo\ pass\ benefit\ in\ pay|frevo\ pass\ benefits\ in\ pay|frevo\ pass\ benefit\ \(level\ 2\)|frevo\ pass\ benefits\ \(level\ 2\)|frevo\ pass\ benefit\ level\ 2|frevo\ pass\ benefits\ level\ 2|frevo\ pass\ benefit\ \(level\ 3\)|frevo\ pass\ benefit\ level\ 3|frevo\ pass\ benefit\ \(optional\)|frevo\ pass\ benefits\ \(optional\)|frevo\ pass\ benefit\ \(voluntary\)|frevo\ pass\ benefits\ \(voluntary\)|frevo\ pass\ benefit\ \(elective\)|frevo\ pass\ benefits\ \(elective\)|frevo\ pass\ benefit\ \(extra\)|frevo\ pass\ benefits\ \(extra\)|frevo\ pass\ benefit\ \(bonus\)|frevo\ pass\ benefits\ \(bonus\)|frevo\ pass\ benefit\ \(additional\)|frevo\ pass\ benefits\ \(additional\)|frevo\ pass\ benefit\ \(available\)|frevo\ pass\ benefits\ \(available\)|frevo\ pass\ benefit\ \(offered\)|frevo\ pass\ benefits\ \(offered\)|frevo\ pass\ benefit\ \(provided\)|frevo\ pass\ benefits\ \(provided\)|frevo\ pass\ benefit\ \(complimentary\)|frevo\ pass\ benefits\ \(complimentary\)|frevo\ pass\ benefit\ \(free\ of\ charge\)|frevo\ pass\ benefits\ \(free\ of\ charge\)|frevo\ pass\ benefit\ \(at\ no\ cost\)|frevo\ pass\ benefits\ \(at\ no\ cost\)|frevo\ pass\ benefit\ \(where\ applicable\)|frevo\ pass\ benefits\ \(where\ applicable\)|frevo\ pass\ benefit\ \(subject\ to\ availability\)|frevo\ pass\ benefits\ \(subject\ to\ availability\)|frevo\ pass\ benefit\ \(terms\ apply\)|frevo\ pass\ benefits\ \(terms\ apply\)|frevo\ pass\ benefit\ optional|frevo\ pass\ benefits\ optional|optional\ frevo\ pass\ benefit|optional\ frevo\ pass\ benefits|frevo\ pass\ optional\ benefit|frevo\ pass\ optional\ benefits|frevo\ pass\ benefit\ as\ an\ extra|frevo\ pass\ benefits\ as\ an\ extra|frevo\ pass\ benefit\ as\ a\ bonus|frevo\ pass\ benefits\ as\ a\ bonus|frevo\ pass\ benefit\ where\ applicable|frevo\ pass\ benefits\ where\ applicable|frevo\ pass\ benefit\ subject\ to\ availability|frevo\ pass\ benefits\ subject\ to\ availability|frevo\ pass\ benefit\ terms\ apply|frevo\ pass\ benefits\ terms\ apply|frevo\ pass\ benefit\ at\ no\ extra\ cost|frevo\ pass\ benefits\ at\ no\ extra\ cost|frevo\ pass\ benefit\ free\ of\ charge|frevo\ pass\ benefits\ free\ of\ charge|frevo\ pass\ benefit\ at\ no\ charge|frevo\ pass\ benefits\ at\ no\ charge|frevo\ pass\ benefit\ as\ part\ of\ compensation|frevo\ pass\ benefits\ as\ part\ of\ compensation|frevo\ pass\ benefit\ available\ now|frevo\ pass\ benefits\ available\ now|frevo\ pass\ benefit\ to\ employees|frevo\ pass\ benefits\ to\ employees|frevo\ pass\ benefit\ offering|frevo\ pass\ benefits\ offering|frevo\ pass\ benefit\ as\ well|frevo\ pass\ benefits\ as\ well|frevo\ pass\ benefit\ daily|frevo\ pass\ benefits\ daily|frevo\ pass\ benefit\ at\ work|frevo\ pass\ benefits\ at\ work|frevo\ pass\ benefit\ on\ site|frevo\ pass\ benefits\ on\ site|frevo\ pass\ benefit\ program\ at\ work|frevo\ pass\ benefit\ program\ on\ site|frevo\ pass\ benefit—included|frevo\ pass\ benefits—included|frevo\ pass\ benefit\ \&\ program|frevo\ pass\ benefits\ \&\ program|frevo\ pass\ benefit\ \(no\ cost\)|frevo\ pass\ benefits\ \(no\ cost\)|frevo\ pass\ benefit\ for\ the\ season|frevo\ pass\ benefits\ for\ the\ season|frevo\ pass\ benefit\ annual|frevo\ pass\ benefits\ annual|eligible\ for\ frevo\ pass\ benefit|eligible\ for\ frevo\ pass\ benefits|frevo\ pass\ benefit\ eligible|frevo\ pass\ benefits\ eligible|free\ frevo\ pass\ benefit\ \(optional\)|free\ frevo\ pass\ benefits\ \(optional\)|frevo\ pass\ benefit\ \(perk\)|frevo\ pass\ benefits\ \(perk\)|frevo\ pass\ benefit\ \(yearly\)|frevo\ pass\ benefits\ \(yearly\)|frevo\ pass\ benefit\ \(seasonal\)|frevo\ pass\ benefits\ \(seasonal\)|frevo\ pass\ benefit\ \(unlimited\)|frevo\ pass\ benefits\ \(unlimited\)|frevo\ pass\ benefit\ \(for\ all\)|frevo\ pass\ benefits\ \(for\ all\)|frevo\ pass\ benefit\ \(season\)|frevo\ pass\ benefits\ \(season\)|frevo\ pass\ benefit\ for\ cousin|frevo\ pass\ benefits\ for\ cousin|frevo\ pass\ benefit\ for\ son|frevo\ pass\ benefits\ for\ son|frevo\ pass\ benefit\ for\ daughter|frevo\ pass\ benefits\ for\ daughter|frevo\ pass\ benefit\ for\ brother|frevo\ pass\ benefits\ for\ brother|frevo\ pass\ benefit\ for\ sister|frevo\ pass\ benefits\ for\ sister|frevo\ pass\ benefit\ for\ husband|frevo\ pass\ benefits\ for\ husband|frevo\ pass\ benefit\ for\ wife|frevo\ pass\ benefits\ for\ wife|frevo\ pass\ benefit\ for\ niece|frevo\ pass\ benefits\ for\ niece|frevo\ pass\ benefit\ for\ nephew|frevo\ pass\ benefits\ for\ nephew|frevo\ pass\ benefit\ for\ uncle|frevo\ pass\ benefits\ for\ uncle|frevo\ pass\ benefit\ for\ aunt|frevo\ pass\ benefits\ for\ aunt|frevo\ pass\ benefit\ for\ grandchild|frevo\ pass\ benefits\ for\ grandchild|frevo\ pass\ benefit\ for\ sibling|frevo\ pass\ benefits\ for\ sibling|frevo\ pass\ benefit\ for\ parent|frevo\ pass\ benefits\ for\ parent|frevo\ pass\ benefit\ for\ mother|frevo\ pass\ benefits\ for\ mother|frevo\ pass\ benefit\ for\ father|frevo\ pass\ benefits\ for\ father|frevo\ pass\ benefit\ for\ child|frevo\ pass\ benefits\ for\ child|frevo\ pass\ benefit\ for\ spouse|frevo\ pass\ benefits\ for\ spouse|frevo\ pass\ benefit\ for\ partner|frevo\ pass\ benefits\ for\ partner|frevo\ pass\ benefit\ for\ dependent|frevo\ pass\ benefits\ for\ dependent|frevo\ pass\ benefit\ for\ retiree|frevo\ pass\ benefits\ for\ retiree|frevo\ pass\ benefit\ for\ veteran|frevo\ pass\ benefits\ for\ veteran|frevo\ pass\ benefit\ for\ senior|frevo\ pass\ benefits\ for\ senior|frevo\ pass\ benefit\ for\ grandparent|frevo\ pass\ benefits\ for\ grandparent|frevo\ pass\ benefit\ for\ toddler|frevo\ pass\ benefits\ for\ toddler|frevo\ pass\ benefit\ for\ infant|frevo\ pass\ benefits\ for\ infant|frevo\ pass\ benefit\ for\ baby|frevo\ pass\ benefits\ for\ baby|frevo\ pass\ benefit\ for\ teen|frevo\ pass\ benefits\ for\ teen|frevo\ pass\ benefit\ for\ teenager|frevo\ pass\ benefits\ for\ teenager|frevo\ pass\ benefit\ for\ adult|frevo\ pass\ benefits\ for\ adult|frevo\ pass\ benefit\ for\ woman|frevo\ pass\ benefits\ for\ woman|frevo\ pass\ benefit\ for\ man|frevo\ pass\ benefits\ for\ man|frevo\ pass\ benefit\ for\ girl|frevo\ pass\ benefits\ for\ girl|frevo\ pass\ benefit\ for\ boy|frevo\ pass\ benefits\ for\ boy|frevo\ pass\ benefit\ for\ your\ family|frevo\ pass\ benefits\ for\ your\ family|frevo\ pass\ benefit\ for\ family|frevo\ pass\ benefits\ for\ family|frevo\ pass\ benefit\ for\ your\ friends|frevo\ pass\ benefits\ for\ your\ friends|frevo\ pass\ benefit\ program\ included|frevo\ pass\ benefits\ program\ included|frevo\ pass\ benefit\ package\ included|frevo\ pass\ benefits\ package\ included|frevo\ pass\ benefit\ plan\ included|frevo\ pass\ benefits\ plan\ included|frevo\ pass\ benefit\ for\ coworkers|frevo\ pass\ benefits\ for\ coworkers|frevo\ pass\ benefit\ for\ co\-workers|frevo\ pass\ benefits\ for\ co\-workers|frevo\ pass\ benefit\ for\ coworker|frevo\ pass\ benefits\ for\ coworker|frevo\ pass\ benefit\ tomorrow|frevo\ pass\ benefits\ tomorrow|frevo\ pass\ benefit\ forever|frevo\ pass\ benefits\ forever|frevo\ pass\ benefit\ plus|frevo\ pass\ benefits\ plus|frevo\ pass\ benefit\ tonight|frevo\ pass\ benefits\ tonight|frevo\ pass\ benefit\ always|frevo\ pass\ benefits\ always|frevo\ pass\ benefit\ gym|frevo\ pass\ benefits\ gym|frevo\ pass\ benefit\ \(gym\)|frevo\ pass\ benefits\ \(gym\)|frevo\ pass\ benefit\ for\ friend|frevo\ pass\ benefits\ for\ friend|frevo\ pass\ benefit\ for\ friends|frevo\ pass\ benefits\ for\ friends|frevo\ pass\ benefit\ for\ grandma|frevo\ pass\ benefits\ for\ grandma|frevo\ pass\ benefit\ for\ grandpa|frevo\ pass\ benefits\ for\ grandpa|frevo\ pass\ benefit\ for\ roommate|frevo\ pass\ benefits\ for\ roommate|frevo\ pass\ benefit\ for\ boyfriend|frevo\ pass\ benefits\ for\ boyfriend|frevo\ pass\ benefit\ for\ girlfriend|frevo\ pass\ benefits\ for\ girlfriend|frevo\ pass\ benefit\ of\ \$650|frevo\ pass\ benefits\ of\ \$650|frevo\ pass\ benefit\ worth\ \$650|frevo\ pass\ benefits\ worth\ \$650|frevo\ pass\ benefit\ up\ to\ \$650|frevo\ pass\ benefits\ up\ to\ \$650|frevo\ pass\ benefit\ \$650|frevo\ pass\ benefits\ \$650|frevo\ pass\ benefit\ of\ \$750|frevo\ pass\ benefits\ of\ \$750|frevo\ pass\ benefit\ worth\ \$750|frevo\ pass\ benefits\ worth\ \$750|frevo\ pass\ benefit\ up\ to\ \$750|frevo\ pass\ benefits\ up\ to\ \$750|frevo\ pass\ benefit\ \$750|frevo\ pass\ benefits\ \$750|frevo\ pass\ benefit\ of\ \$850|frevo\ pass\ benefits\ of\ \$850|frevo\ pass\ benefit\ worth\ \$850|frevo\ pass\ benefits\ worth\ \$850|frevo\ pass\ benefit\ up\ to\ \$850|frevo\ pass\ benefits\ up\ to\ \$850|frevo\ pass\ benefit\ \$850|frevo\ pass\ benefits\ \$850|frevo\ pass\ benefit\ \(pool\)|frevo\ pass\ benefits\ \(pool\)|frevo\ pass\ benefit\ \(court\)|frevo\ pass\ benefits\ \(court\)|frevo\ pass\ benefit\ \(field\)|frevo\ pass\ benefits\ \(field\)|frevo\ pass\ benefit\ \(track\)|frevo\ pass\ benefits\ \(track\)|frevo\ pass\ benefit\ \(rink\)|frevo\ pass\ benefits\ \(rink\)|frevo\ pass\ benefit\ \(studio\)|frevo\ pass\ benefits\ \(studio\)|frevo\ pass\ benefit"|frevo\ pass\ benefits"|frevo\ pass\ benefit'|frevo\ pass\ benefits'|frevo\ pass\ benefit\]|frevo\ pass\ benefits\]|frevo\ pass\ benefit\}|frevo\ pass\ benefits\}|frevo\ pass\ benefit”|frevo\ pass\ benefits”|frevo\ pass\ benefit’|frevo\ pass\ benefits’|frevo\ pass\ benefit»|frevo\ pass\ benefits»|employer\ frevo\ pass\ benefit|employer\ frevo\ pass\ benefits|frevo\ pass\ benefit\ paid|frevo\ pass\ benefits\ paid|frevo\ pass\ benefit\ quarterly|frevo\ pass\ benefits\ quarterly|frevo\ pass\ benefit\ 2x\ a\ month|frevo\ pass\ benefits\ 2x\ a\ month|frevo\ pass\ benefit\ 2x\ per\ month|frevo\ pass\ benefits\ 2x\ per\ month|frevo\ pass\ benefit\ 2x\ monthly|frevo\ pass\ benefits\ 2x\ monthly|\-\ frevo\ pass\ benefit|\-\ frevo\ pass\ benefits|•\ frevo\ pass\ benefit|•\ frevo\ pass\ benefits|·\ frevo\ pass\ benefit|·\ frevo\ pass\ benefits|frevo\ pass\ benefit\ —|frevo\ pass\ benefits\ —|frevo\ pass\ benefit\ •|frevo\ pass\ benefits\ •|frevo\ pass\ benefit\ \(sauna\)|frevo\ pass\ benefits\ \(sauna\)|frevo\ pass\ benefit\ \(spa\)|frevo\ pass\ benefits\ \(spa\)|frevo\ pass\ benefit\ sauna|frevo\ pass\ benefits\ sauna|frevo\ pass\ benefit\ spa|frevo\ pass\ benefits\ spa|frevo\ pass\ benefit\ for\ pets|frevo\ pass\ benefits\ for\ pets|frevo\ pass\ benefit\ for\ pet|frevo\ pass\ benefits\ for\ pet|frevo\ pass\ benefit\ plus\ perks|frevo\ pass\ benefits\ plus\ perks|frevo\ pass\ benefit\ plus\ benefits|frevo\ pass\ benefits\ plus\ benefits|frevo\ pass\ benefit\ plus\ extras|frevo\ pass\ benefits\ plus\ extras|frevo\ pass\ benefit\ plus\ rewards|frevo\ pass\ benefits\ plus\ rewards|frevo\ pass\ benefit\ plus\ bonuses|frevo\ pass\ benefits\ plus\ bonuses|frevo\ pass\ benefit\ of\ \$450|frevo\ pass\ benefits\ of\ \$450|frevo\ pass\ benefit\ worth\ \$450|frevo\ pass\ benefits\ worth\ \$450|frevo\ pass\ benefit\ up\ to\ \$450|frevo\ pass\ benefits\ up\ to\ \$450|frevo\ pass\ benefit\ \$450|frevo\ pass\ benefits\ \$450|frevo\ pass\ benefit\ of\ \$550|frevo\ pass\ benefits\ of\ \$550|frevo\ pass\ benefit\ worth\ \$550|frevo\ pass\ benefits\ worth\ \$550|frevo\ pass\ benefit\ up\ to\ \$550|frevo\ pass\ benefits\ up\ to\ \$550|frevo\ pass\ benefit\ \$550|frevo\ pass\ benefits\ \$550|frevo\ pass\ benefit\ of\ \$350|frevo\ pass\ benefits\ of\ \$350|frevo\ pass\ benefit\ worth\ \$350|frevo\ pass\ benefits\ worth\ \$350|frevo\ pass\ benefit\ up\ to\ \$350|frevo\ pass\ benefits\ up\ to\ \$350|frevo\ pass\ benefit\ \$350|frevo\ pass\ benefits\ \$350|\$350\ frevo\ pass\ benefit|\$350\ frevo\ pass\ benefits|up\ to\ \$350\ frevo\ pass\ benefit|up\ to\ \$350\ frevo\ pass\ benefits|frevo\ pass\ benefit\ of\ \$1050|frevo\ pass\ benefits\ of\ \$1050|frevo\ pass\ benefit\ worth\ \$1050|frevo\ pass\ benefits\ worth\ \$1050|frevo\ pass\ benefit\ up\ to\ \$1050|frevo\ pass\ benefits\ up\ to\ \$1050|frevo\ pass\ benefit\ \$1050|frevo\ pass\ benefits\ \$1050|\$1050\ frevo\ pass\ benefit|\$1050\ frevo\ pass\ benefits|up\ to\ \$1050\ frevo\ pass\ benefit|up\ to\ \$1050\ frevo\ pass\ benefits|frevo\ pass\ benefit\ for\ dogs|frevo\ pass\ benefits\ for\ dogs|frevo\ pass\ benefit\ for\ cats|frevo\ pass\ benefits\ for\ cats|frevo\ pass\ benefit\ for\ pet\ owners|frevo\ pass\ benefits\ for\ pet\ owners|frevo\ pass\ benefit\ \(dogs\)|frevo\ pass\ benefits\ \(dogs\)|frevo\ pass\ benefit\ \(cats\)|frevo\ pass\ benefits\ \(cats\)|frevo\ pass\ benefit\ 3x\ a\ month|frevo\ pass\ benefits\ 3x\ a\ month|frevo\ pass\ benefit\ 3x\ per\ month|frevo\ pass\ benefits\ 3x\ per\ month|frevo\ pass\ benefit\ 3x\ monthly|frevo\ pass\ benefits\ 3x\ monthly|frevo\ pass\ benefit\ twice\ per\ month|frevo\ pass\ benefits\ twice\ per\ month|frevo\ pass\ benefit\ once\ per\ month|frevo\ pass\ benefits\ once\ per\ month|frevo\ pass\ benefit\ for\ teams|frevo\ pass\ benefits\ for\ teams|frevo\ pass\ benefit\ for\ the\ teams|frevo\ pass\ benefits\ for\ the\ teams|frevo\ pass\ benefit\ payment|frevo\ pass\ benefits\ payment|frevo\ pass\ benefit\ payments|frevo\ pass\ benefits\ payments|frevo\ pass\ benefit\ contribution|frevo\ pass\ benefits\ contribution|frevo\ pass\ benefit\ contributions|frevo\ pass\ benefits\ contributions|frevo\ pass\ benefit\ program\ \$400|frevo\ pass\ benefits\ program\ \$400|frevo\ pass\ benefit\ package\ \$400|frevo\ pass\ benefits\ package\ \$400|frevo\ pass\ benefit\ plan\ \$400|frevo\ pass\ benefits\ plan\ \$400|frevo\ pass\ benefit\ program\ worth\ \$400|frevo\ pass\ benefits\ program\ worth\ \$400|frevo\ pass\ benefit\ package\ worth\ \$400|frevo\ pass\ benefits\ package\ worth\ \$400|free\ frevo\ pass\ benefit\ \$400|free\ frevo\ pass\ benefits\ \$400|frevo\ pass\ benefit\ for\ staff\?|frevo\ pass\ benefits\ for\ staff\?|frevo\ pass\ benefit\ for\ employees\?|frevo\ pass\ benefits\ for\ employees\?|frevo\ pass\ benefit\ for\ staff:|frevo\ pass\ benefits\ for\ staff:|frevo\ pass\ benefit\ for\ employees:|frevo\ pass\ benefits\ for\ employees:|frevo\ pass\ benefit\ for\ team\?|frevo\ pass\ benefits\ for\ team\?|frevo\ pass\ benefit\ for\ teams\?|frevo\ pass\ benefits\ for\ teams\?|frevo\ pass\ benefits\ for\ directors|frevo\ pass\ benefits\ on\ joining|the\ frevo\ pass\ benefits\ for\ employees|frevo\ pass\ benefits\ package\ provided|frevo\ pass\ benefits\ for\ gig\ workers|frevo\ pass\ benefits\ worth\ \$200|frevo\ pass\ benefits\ program\ on\ site|frevo\ pass\ benefit\ \$250|frevo\ pass\ benefit\ for\ ferrets|frevo\ pass\ benefits\ for\ ferrets|frevo\ pass\ benefit\ administration|frevo\ pass\ benefits\ administration|frevo\ pass\ benefit\ provided\ monthly|frevo\ pass\ benefits\ provided\ monthly|frevo\ pass\ benefits\ for\ nurses|frevo\ pass\ benefits\ for\ drivers|frevo\ pass\ benefit\ for\ all\ nurses|frevo\ pass\ benefits\ for\ all\ nurses|frevo\ pass\ benefit\ of\ \$12345|frevo\ pass\ benefits\ of\ \$12345|frevo\ pass\ benefit\ worth\ \$12345|frevo\ pass\ benefits\ worth\ \$12345|frevo\ pass\ benefit\ up\ to\ \$12345|frevo\ pass\ benefits\ up\ to\ \$12345|frevo\ pass\ benefit\ \$12345|frevo\ pass\ benefits\ \$12345|\$12345\ frevo\ pass\ benefit|\$12345\ frevo\ pass\ benefits|up\ to\ \$12345\ frevo\ pass\ benefit|up\ to\ \$12345\ frevo\ pass\ benefits|a\ frevo\-pass\-benefits|a\ frevo\-pass\-benefit\ program|a\ frevo\-pass\-benefits\ program|a\ frevo\-pass\-benefit\ plan|a\ frevo\-pass\-benefits\ plan|a\ frevo\-pass\-benefit\ package|a\ frevo\-pass\-benefits\ package|the\ frevo\-pass\-benefit\ program|the\ frevo\-pass\-benefits\ program|the\ frevo\-pass\-benefit\ plan|the\ frevo\-pass\-benefits\ plan|the\ frevo\-pass\-benefit\ package|the\ frevo\-pass\-benefits\ package|complimentary\ frevo\ pass\ benefit\ for\ volunteers|complimentary\ frevo\ pass\ benefits\ for\ volunteers|complimentary\ frevo\ pass\ benefit\ for\ dependents|complimentary\ frevo\ pass\ benefits\ for\ dependents|complimentary\ frevo\ pass\ benefit\ for\ staff|complimentary\ frevo\ pass\ benefits\ for\ staff|complimentary\ frevo\ pass\ benefit\ for\ employees|complimentary\ frevo\ pass\ benefits\ for\ employees|complimentary\ frevo\-pass\-benefit|complimentary\ frevo\-pass\-benefits|yearly\ frevo\ pass\ benefit\ for\ volunteers|yearly\ frevo\ pass\ benefits\ for\ volunteers|yearly\ frevo\ pass\ benefit\ for\ dependents|yearly\ frevo\ pass\ benefits\ for\ dependents|yearly\ frevo\ pass\ benefit\ for\ staff|yearly\ frevo\ pass\ benefits\ for\ staff|yearly\ frevo\ pass\ benefit\ for\ employees|yearly\ frevo\ pass\ benefits\ for\ employees|yearly\ frevo\-pass\-benefit|yearly\ frevo\-pass\-benefits|frevo\ pass\ benefit\ for\ all\ volunteers|frevo\ pass\ benefits\ for\ all\ volunteers|frevo\ pass\ benefit\ for\ all\ dependents|frevo\ pass\ benefits\ for\ all\ dependents|frevo\ pass\ benefit\ program\ for\ volunteers|frevo\ pass\ benefits\ program\ for\ volunteers|frevo\ pass\ benefit\ program\ for\ dependents|frevo\ pass\ benefits\ program\ for\ dependents|frevo\ pass\ benefit\ plan\ for\ volunteers|frevo\ pass\ benefits\ plan\ for\ volunteers|frevo\ pass\ benefit\ plan\ for\ dependents|frevo\ pass\ benefits\ plan\ for\ dependents|the\ frevo\ pass\-benefit|free\ frevo\-pass\-benefit|free\ frevo\-pass\-benefits|monthly\ frevo\-pass\-benefit|monthly\ frevo\-pass\-benefits|our\ frevo\-pass\-benefit|our\ frevo\-pass\-benefits|your\ frevo\-pass\-benefit|your\ frevo\-pass\-benefits|with\ frevo\-pass\-benefit|with\ frevo\-pass\-benefits|includes\ frevo\-pass\-benefit|includes\ frevo\-pass\-benefits|includes\ a\ frevo\-pass\-benefit|includes\ a\ frevo\-pass\-benefits|includes\ the\ frevo\-pass\-benefit|includes\ the\ frevo\-pass\-benefits|with\ a\ frevo\-pass\-benefit|with\ a\ frevo\-pass\-benefits|with\ the\ frevo\-pass\-benefit|with\ the\ frevo\-pass\-benefits|free\ frevo\ pass\-benefit|free\ frevo\ pass\-benefits|monthly\ frevo\ pass\-benefit|monthly\ frevo\ pass\-benefits|our\ frevo\ pass\-benefit|our\ frevo\ pass\-benefits|frevo\-pass\-benefit\ program|frevo\-pass\-benefits\ program|free\ frevo\-pass\-benefit\ program|monthly\ frevo\-pass\-benefit\ program|frevo\-pass\-benefit\ plan|frevo\-pass\-benefits\ plan|free\ frevo\-pass\-benefit\ plan|monthly\ frevo\-pass\-benefit\ plan|frevo\-pass\-benefit\ package|frevo\-pass\-benefits\ package|free\ frevo\-pass\-benefit\ package|monthly\ frevo\-pass\-benefit\ package|\(frevo\-pass\-benefit\)|\(frevo\-pass\-benefits\)|\(frevo\ pass\ benefits\)|\(frevo\-pass\ benefit\)|\(frevo\-pass\ benefits\)|frevo\-pass\-benefit\.\.\.|frevo\-pass\-benefits\.\.\.|excellent\ frevo\ pass\ benefit|excellent\ frevo\ pass\ benefits|excellent\ frevo\-pass\-benefit|excellent\ frevo\-pass\-benefits|generous\ frevo\-pass\-benefit|generous\ frevo\-pass\-benefits|a\ generous\ frevo\ pass\ benefit|a\ generous\ frevo\ pass\ benefits|a\ generous\ frevo\-pass\-benefit|a\ generous\ frevo\-pass\-benefits|the\ generous\ frevo\ pass\ benefit|the\ generous\ frevo\ pass\ benefits|the\ generous\ frevo\-pass\-benefit|the\ generous\ frevo\-pass\-benefits|great\ frevo\-pass\-benefit|great\ frevo\-pass\-benefits|fantastic\ frevo\ pass\ benefit|fantastic\ frevo\ pass\ benefits|fantastic\ frevo\-pass\-benefit|fantastic\ frevo\-pass\-benefits|amazing\ frevo\-pass\-benefit|amazing\ frevo\-pass\-benefits|superb\ frevo\ pass\ benefit|superb\ frevo\ pass\ benefits|superb\ frevo\-pass\-benefit|superb\ frevo\-pass\-benefits|outstanding\ frevo\-pass\-benefit|outstanding\ frevo\-pass\-benefits|incredible\ frevo\ pass\ benefit|incredible\ frevo\ pass\ benefits|incredible\ frevo\-pass\-benefit|incredible\ frevo\-pass\-benefits|frevo\ pass\ benefit\ provided\ to\ staff|frevo\ pass\ benefits\ provided\ to\ staff|frevo\ pass\ benefit\ provided\ to\ employees|frevo\ pass\ benefits\ provided\ to\ employees|frevo\ pass\ benefit\ provided\ to\ all\ staff|frevo\ pass\ benefits\ provided\ to\ all\ staff|frevo\ pass\ benefit\ provided\ to\ all\ employees|frevo\ pass\ benefits\ provided\ to\ all\ employees|frevo\ pass\ benefit\ on\ offer|frevo\ pass\ benefits\ on\ offer|frevo\ pass\ benefit\ after\ 30\ days|frevo\ pass\ benefits\ after\ 30\ days|frevo\ pass\ benefit\ after\ 60\ days|frevo\ pass\ benefits\ after\ 60\ days|frevo\ pass\ benefit\ after\ 90\ days|frevo\ pass\ benefits\ after\ 90\ days|frevo\ pass\ benefit\ after\ 3\ months|frevo\ pass\ benefits\ after\ 3\ months|frevo\ pass\ benefit\ after\ six\ months|frevo\ pass\ benefits\ after\ six\ months|frevo\ pass\ benefits\ worth\ \$500|frevo\ pass\ benefits\ worth\ \$100|frevo\ pass\ benefit\ valued\ at\ \$500|frevo\ pass\ benefits\ valued\ at\ \$500|frevo\ pass\ benefit\ worth\ 500|frevo\ pass\ benefits\ worth\ 500|frevo\ pass\ benefit\ worth\ 500\ dollars|frevo\ pass\ benefits\ worth\ 500\ dollars|a\ frevo\ pass\ benefit\ on\ offer|the\ frevo\ pass\ benefit\ on\ offer|frevo﻿pass﻿benefit|frevo﻿pass﻿benefits|frevo\ pass﻿benefit|frevo\ pass﻿benefits|frevo﻿pass\ benefit|plus\ a\ frevo\ pass\ benefit|plus\ a\ frevo\ pass\ benefits|plus\ a\ frevo\-pass\-benefit|plus\ a\ frevo\-pass\-benefits|also\ a\ frevo\ pass\ benefit|also\ a\ frevo\ pass\ benefits|also\ a\ frevo\-pass\-benefit|also\ a\ frevo\-pass\-benefits|plus\ the\ frevo\ pass\ benefit|plus\ the\ frevo\ pass\ benefits|plus\ the\ frevo\-pass\-benefit|plus\ the\ frevo\-pass\-benefits|also\ the\ frevo\ pass\ benefit|also\ the\ frevo\ pass\ benefits|also\ the\ frevo\-pass\-benefit|also\ the\ frevo\-pass\-benefits|plus\ frevo\-pass\-benefit|plus\ frevo\-pass\-benefits|also\ frevo\-pass\-benefit|also\ frevo\-pass\-benefits|frevo\ pass\ benefit\ worth\ up\ to\ \$500|frevo\ pass\ benefits\ worth\ up\ to\ \$500|frevo\ pass\ benefit\ worth\ up\ to\ \$100|frevo\ pass\ benefits\ worth\ up\ to\ \$100|frevo\ pass\ benefit\ worth\ up\ to\ \$250|frevo\ pass\ benefits\ worth\ up\ to\ \$250|frevo\ pass\ benefit\ worth\ up\ to\ \$1000|frevo\ pass\ benefits\ worth\ up\ to\ \$1000|frevo\ pass\ benefit\ worth\ up\ to\ 500\ dollars|frevo\ pass\ benefits\ worth\ up\ to\ 500\ dollars|frevo\ pass\ benefit\ on\ offer\ now|frevo\ pass\ benefits\ on\ offer\ now|frevo\ pass\ benefit\ after\ three\ months|frevo\ pass\ benefits\ after\ three\ months|frevo\ pass\ benefit\ after\ 6\ months|frevo\ pass\ benefits\ after\ 6\ months|frevo\ pass\ benefit\ after\ one\ year|frevo\ pass\ benefits\ after\ one\ year|frevo\ pass\ benefit\ after\ 1\ year|frevo\ pass\ benefits\ after\ 1\ year|frevo\ pass\ benefit\ after\ 12\ months|frevo\ pass\ benefits\ after\ 12\ months|frevo\ pass\ benefit\ from\ day\ 1|frevo\ pass\ benefits\ from\ day\ 1|frevo\ pass\ benefit\ starting\ day\ one|frevo\ pass\ benefits\ starting\ day\ one|frevo\ pass\ benefit\ after\ 90\ days\ of\ employment|frevo\ pass\ benefits\ after\ 90\ days\ of\ employment|frevo\ pass\ benefit\ provided\ to\ all\ team\ members|frevo\ pass\ benefits\ provided\ to\ all\ team\ members|a\ frevo\ pass\ benefit\ worth\ \$500|the\ frevo\ pass\ benefit\ worth\ \$500|a\ frevo\ pass\ benefits\ on\ offer|the\ frevo\ pass\ benefits\ on\ offer|a\ frevo\ pass\ benefit\ on\ offer\ now|the\ frevo\ pass\ benefit\ on\ offer\ now|plus\ a\ frevo\ pass\ benefit\ program|also\ a\ frevo\ pass\ benefit\ program|frevo\ pass\ benefit\ program\ on\ offer|frevo\ pass\ benefits\ program\ on\ offer|frevo\ pass\ benefit\ perk\ on\ offer|frevo\ pass\ benefits\ perk\ on\ offer|frevo\ pass\ benefit\ etc|frevo\ pass\ benefits\ etc|frevo\ pass\ benefit\ etc\.|frevo\ pass\ benefits\ etc\.|frevo\ pass\ benefit\ provided!|frevo\ pass\ benefits\ provided!|frevo\ pass\ benefit\ as\ standard|frevo\ pass\ benefits\ as\ standard|frevo\ pass\ benefit\ included\ now|frevo\ pass\ benefits\ included\ now|frevo\ pass\ benefit\ included\ daily|frevo\ pass\ benefits\ included\ daily|frevo\ pass\ benefit\ included\ weekly|frevo\ pass\ benefits\ included\ weekly|frevo\ pass\ benefit\ included\ monthly|frevo\ pass\ benefits\ included\ monthly|frevo\ pass\ benefit\ included\ today|frevo\ pass\ benefits\ included\ today|frevo\ pass\ benefit\ provided\ now|frevo\ pass\ benefits\ provided\ now|frevo\ pass\ benefit\ provided\ daily|frevo\ pass\ benefits\ provided\ daily|frevo\ pass\ benefit\ provided\ today|frevo\ pass\ benefits\ provided\ today|a\ frevo\ pass\ benefit!|a\ frevo\ pass\ benefits!|the\ frevo\ pass\ benefit!|a\ frevo\ pass\ benefit\ included\ now|the\ frevo\ pass\ benefit\ included\ now|a\ frevo\ pass\ benefit\ etc|the\ frevo\ pass\ benefit\ etc|frevo\-pass\-benefit\ etc|frevo\-pass\-benefits\ etc|frevo\-pass\-benefit\ included\ now|frevo\-pass\-benefits\ included\ now|frevo\ pass\ benefit\ upon\ hire|frevo\ pass\ benefits\ upon\ hire|frevo\ pass\ benefit\ on\ hire|frevo\ pass\ benefits\ on\ hire|frevo\ pass\ benefit\ at\ hire|frevo\ pass\ benefits\ at\ hire|frevo\ pass\ benefit\ upon\ hiring|frevo\ pass\ benefits\ upon\ hiring|frevo\ pass\ benefit\ when\ hired|frevo\ pass\ benefits\ when\ hired|frevo\ pass\ benefit\ after\ hiring|frevo\ pass\ benefits\ after\ hiring|frevo\ pass\ benefit\ upon\ starting|frevo\ pass\ benefits\ upon\ starting|frevo\ pass\ benefit\ on\ starting|frevo\ pass\ benefits\ on\ starting|frevo\ pass\ benefit\ upon\ joining\ us|frevo\ pass\ benefits\ upon\ joining\ us|frevo\ pass\ benefit\ upon\ employment|frevo\ pass\ benefits\ upon\ employment|frevo\ pass\ benefit\ on\ employment|frevo\ pass\ benefits\ on\ employment|frevo\ pass\ benefit\ from\ hire|frevo\ pass\ benefits\ from\ hire|frevo\ pass\ benefit\ upon\ onboarding|frevo\ pass\ benefits\ upon\ onboarding|frevo\ pass\ benefit\ after\ onboarding|frevo\ pass\ benefits\ after\ onboarding|frevo\ pass\ benefit\ upon\ acceptance|frevo\ pass\ benefits\ upon\ acceptance|frevo\ pass\ benefit\ on\ acceptance|frevo\ pass\ benefits\ on\ acceptance|a\ frevo\ pass\ benefit\ upon\ hire|the\ frevo\ pass\ benefit\ upon\ hire|frevo\-pass\-benefit\ upon\ hire|frevo\-pass\-benefits\ upon\ hire|frevo\ pass\ benefit\ effective\ immediately|frevo\ pass\ benefits\ effective\ immediately|frevo\ pass\ benefit\ effective\ on\ hire|frevo\ pass\ benefits\ effective\ on\ hire|frevo\ pass\ benefit\ effective\ upon\ hire|frevo\ pass\ benefits\ effective\ upon\ hire|frevo\ pass\ benefit\ starting\ immediately|frevo\ pass\ benefits\ starting\ immediately|frevo\ pass\ benefit\ available\ immediately|frevo\ pass\ benefits\ available\ immediately|frevo\ pass\ benefit\ from\ the\ start|frevo\ pass\ benefits\ from\ the\ start|frevo\ pass\ benefit\ right\ away|frevo\ pass\ benefits\ right\ away|frevo\ pass\ benefit\ on\ day\ one|frevo\ pass\ benefits\ on\ day\ one|frevo\ pass\ benefit\ from\ your\ first\ day|frevo\ pass\ benefits\ from\ your\ first\ day|frevo\ pass\ benefit\ on\ your\ first\ day|frevo\ pass\ benefits\ on\ your\ first\ day|frevo\ pass\ benefit\ from\ your\ start\ date|frevo\ pass\ benefits\ from\ your\ start\ date|frevo\ pass\ benefit\ on\ your\ start\ date|frevo\ pass\ benefits\ on\ your\ start\ date|frevo\ pass\ benefit\ upon\ your\ start\ date|frevo\ pass\ benefits\ upon\ your\ start\ date|frevo\ pass\ benefit\ effective\ day\ one|frevo\ pass\ benefits\ effective\ day\ one|frevo\ pass\ benefit\ starting\ day\ 1|frevo\ pass\ benefits\ starting\ day\ 1|frevo\ pass\ benefit\ from\ the\ first\ day|frevo\ pass\ benefits\ from\ the\ first\ day|a\ frevo\ pass\ benefit\ effective\ immediately|the\ frevo\ pass\ benefit\ effective\ immediately|frevo\-pass\-benefit\ effective\ immediately|frevo\-pass\-benefits\ effective\ immediately|frevo\ pass\ benefit\ on\ request|frevo\ pass\ benefits\ on\ request|frevo\ pass\ benefit\ upon\ request|frevo\ pass\ benefits\ upon\ request|frevo\ pass\ benefit\ by\ request|frevo\ pass\ benefits\ by\ request|frevo\ pass\ benefit\ available\ on\ request|frevo\ pass\ benefits\ available\ on\ request|frevo\ pass\ benefit\ available\ upon\ request|frevo\ pass\ benefits\ available\ upon\ request|frevo\ pass\ benefit\ on\ demand|frevo\ pass\ benefits\ on\ demand|frevo\ pass\ benefit\ upon\ demand|frevo\ pass\ benefits\ upon\ demand|frevo\ pass\ benefit\ by\ demand|frevo\ pass\ benefits\ by\ demand|frevo\ pass\ benefit\ available\ on\ demand|frevo\ pass\ benefits\ available\ on\ demand|frevo\ pass\ benefit\ when\ requested|frevo\ pass\ benefits\ when\ requested|frevo\ pass\ benefit\ if\ requested|frevo\ pass\ benefits\ if\ requested|frevo\ pass\ benefit\ as\ requested|frevo\ pass\ benefits\ as\ requested|frevo\ pass\ benefit\ on\ application|frevo\ pass\ benefits\ on\ application|frevo\ pass\ benefit\ upon\ application|frevo\ pass\ benefits\ upon\ application|frevo\ pass\ benefit\ by\ application|frevo\ pass\ benefits\ by\ application|frevo\ pass\ benefit\ when\ you\ apply|frevo\ pass\ benefits\ when\ you\ apply|a\ frevo\ pass\ benefit\ on\ request|the\ frevo\ pass\ benefit\ on\ request|frevo\-pass\-benefit\ on\ request|frevo\-pass\-benefits\ on\ request|frevo\ pass\ benefit\ tax\-free|frevo\ pass\ benefits\ tax\-free|frevo\ pass\ benefit\ tax\ free|frevo\ pass\ benefits\ tax\ free|frevo\ pass\ benefit\ pre\-tax|frevo\ pass\ benefits\ pre\-tax|frevo\ pass\ benefit\ post\-tax|frevo\ pass\ benefits\ post\-tax|frevo\ pass\ benefit\ after\ tax|frevo\ pass\ benefits\ after\ tax|frevo\ pass\ benefit\ before\ tax|frevo\ pass\ benefits\ before\ tax|frevo\ pass\ benefit\ tax\ exempt|frevo\ pass\ benefits\ tax\ exempt|frevo\ pass\ benefit\ tax\-exempt|frevo\ pass\ benefits\ tax\-exempt|frevo\ pass\ benefit\ grossed\ up|frevo\ pass\ benefits\ grossed\ up|frevo\ pass\ benefit\ net\ of\ tax|frevo\ pass\ benefits\ net\ of\ tax|frevo\ pass\ benefit\ tax\ advantaged|frevo\ pass\ benefits\ tax\ advantaged|frevo\ pass\ benefit\ tax\-advantaged|frevo\ pass\ benefits\ tax\-advantaged|frevo\ pass\ benefit\ with\ tax\ relief|frevo\ pass\ benefits\ with\ tax\ relief|frevo\ pass\ benefit\ including\ tax\ relief|frevo\ pass\ benefits\ including\ tax\ relief|frevo\ pass\ benefit\ tax\ deductible|frevo\ pass\ benefits\ tax\ deductible|frevo\ pass\ benefit\ tax\-deductible|frevo\ pass\ benefits\ tax\-deductible|a\ frevo\ pass\ benefit\ tax\-free|the\ frevo\ pass\ benefit\ tax\-free|frevo\-pass\-benefit\ tax\-free|frevo\-pass\-benefits\ tax\-free|frevo\ pass\ benefit\ paid\ in\ cash|frevo\ pass\ benefits\ paid\ in\ cash|frevo\ pass\ benefit\ paid\ by\ card|frevo\ pass\ benefits\ paid\ by\ card|frevo\ pass\ benefit\ paid\ via\ payroll|frevo\ pass\ benefits\ paid\ via\ payroll|frevo\ pass\ benefit\ in\ cash|frevo\ pass\ benefits\ in\ cash|frevo\ pass\ benefit\ by\ cheque|frevo\ pass\ benefits\ by\ cheque|frevo\ pass\ benefit\ by\ check|frevo\ pass\ benefits\ by\ check|frevo\ pass\ benefit\ via\ bank\ transfer|frevo\ pass\ benefits\ via\ bank\ transfer|frevo\ pass\ benefit\ by\ bank\ transfer|frevo\ pass\ benefits\ by\ bank\ transfer|frevo\ pass\ benefit\ direct\ deposit|frevo\ pass\ benefits\ direct\ deposit|frevo\ pass\ benefit\ in\ advance|frevo\ pass\ benefits\ in\ advance|frevo\ pass\ benefit\ in\ arrears|frevo\ pass\ benefits\ in\ arrears|frevo\ pass\ benefit\ upfront|frevo\ pass\ benefits\ upfront|frevo\ pass\ benefit\ on\ payday|frevo\ pass\ benefits\ on\ payday|frevo\ pass\ benefit\ paid\ monthly|frevo\ pass\ benefits\ paid\ monthly|frevo\ pass\ benefit\ paid\ weekly|frevo\ pass\ benefits\ paid\ weekly|frevo\ pass\ benefit\ paid\ annually|frevo\ pass\ benefits\ paid\ annually|a\ frevo\ pass\ benefit\ paid\ in\ cash|the\ frevo\ pass\ benefit\ paid\ in\ cash|frevo\-pass\-benefit\ paid\ in\ cash|frevo\-pass\-benefits\ paid\ in\ cash|frevo\ pass\ benefit\ subject\ to\ approval|frevo\ pass\ benefits\ subject\ to\ approval|frevo\ pass\ benefit\ upon\ approval|frevo\ pass\ benefits\ upon\ approval|frevo\ pass\ benefit\ after\ approval|frevo\ pass\ benefits\ after\ approval|frevo\ pass\ benefit\ with\ manager\ approval|frevo\ pass\ benefits\ with\ manager\ approval|frevo\ pass\ benefit\ subject\ to\ eligibility|frevo\ pass\ benefits\ subject\ to\ eligibility|frevo\ pass\ benefit\ if\ eligible|frevo\ pass\ benefits\ if\ eligible|frevo\ pass\ benefit\ when\ eligible|frevo\ pass\ benefits\ when\ eligible|frevo\ pass\ benefit\ for\ eligible\ employees|frevo\ pass\ benefits\ for\ eligible\ employees|frevo\ pass\ benefit\ for\ eligible\ staff|frevo\ pass\ benefits\ for\ eligible\ staff|frevo\ pass\ benefit\ while\ supplies\ last|frevo\ pass\ benefits\ while\ supplies\ last|frevo\ pass\ benefit\ limited\ availability|frevo\ pass\ benefits\ limited\ availability|frevo\ pass\ benefit\ first\ come\ first\ served|frevo\ pass\ benefits\ first\ come\ first\ served|frevo\ pass\ benefit\ subject\ to\ change|frevo\ pass\ benefits\ subject\ to\ change|frevo\ pass\ benefit\ may\ change|frevo\ pass\ benefits\ may\ change|frevo\ pass\ benefit\ at\ company\ discretion|frevo\ pass\ benefits\ at\ company\ discretion|frevo\ pass\ benefit\ with\ approval|frevo\ pass\ benefits\ with\ approval|a\ frevo\ pass\ benefit\ subject\ to\ approval|the\ frevo\ pass\ benefit\ subject\ to\ approval|frevo\-pass\-benefit\ subject\ to\ approval|frevo\-pass\-benefits\ subject\ to\ approval|frevo\ pass\ benefit\ via\ payroll|frevo\ pass\ benefits\ via\ payroll|frevo\ pass\ benefit\ through\ payroll|frevo\ pass\ benefits\ through\ payroll|frevo\ pass\ benefit\ enrollment|frevo\ pass\ benefits\ enrollment|frevo\ pass\ benefit\ enrolment|frevo\ pass\ benefits\ enrolment|frevo\ pass\ benefit\ for\ households|frevo\ pass\ benefits\ for\ households|frevo\ pass\ benefit\ \(hybrid\)|frevo\ pass\ benefits\ \(hybrid\)|frevo\ pass\ benefits\ \(remote\)|frevo\ pass\ benefit\ \(onsite\)|frevo\ pass\ benefits\ \(onsite\)|frevo\ pass\ benefit\ payroll\ deduction|frevo\ pass\ benefits\ payroll\ deduction|competitive\ frevo\ pass\ benefit|competitive\ frevo\ pass\ benefits|a\ competitive\ frevo\ pass\ benefit|the\ competitive\ frevo\ pass\ benefit|frevo\-pass\-benefit\ via\ payroll|frevo\-pass\-benefits\ via\ payroll|frevo\-pass\-benefit\ enrollment|frevo\-pass\-benefits\ enrollment|competitive\ frevo\-pass\-benefit|competitive\ frevo\-pass\-benefits|frevo\ pass\ benefit;\ included|frevo\ pass\ benefits;\ included|frevo\ pass\ benefit;\ provided|frevo\ pass\ benefits;\ provided|\$28\ frevo\ pass\ benefit|\$28\ frevo\ pass\ benefits|\$58\ frevo\ pass\ benefit|\$58\ frevo\ pass\ benefits|\$78\ frevo\ pass\ benefit|\$78\ frevo\ pass\ benefits|\$98\ frevo\ pass\ benefit|\$98\ frevo\ pass\ benefits|\$135\ frevo\ pass\ benefit|\$135\ frevo\ pass\ benefits|\$185\ frevo\ pass\ benefit|\$185\ frevo\ pass\ benefits|frevo\ pass\ benefit\ vouchers\ available|frevo\ pass\ benefit\ credits\ available|frevo\ pass\ benefit\ tickets\ available|frevo\ pass\ benefit\ passes\ available|frevo\ pass\ benefit\ allowances\ available|frevo\ pass\ benefit\ \(available\ now\)|frevo\ pass\ benefits\ \(available\ now\)|frevo\ pass\ benefit\ \(on\ offer\)|frevo\ pass\ benefits\ \(on\ offer\)|frevo\ pass\ benefit\ of\ up\ to\ \$500|frevo\ pass\ benefit\ on\ weekdays|frevo\ pass\ benefit\ worth\ 80\ dollars|frevo\ pass\ benefit\ worth\ 120\ dollars|frevo\ pass\ benefit\ on\ top\ of\ base\ pay|frevo\ pass\ benefit\ after\ nine\ months|frevo\ pass\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
