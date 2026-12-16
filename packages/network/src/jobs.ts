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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:curling\ pass\ benefit|curling\ pass\ benefit\ program|curling\ pass\ provided\ benefit|curling\ pass\ allowance\ benefit|curling\ pass\ stipend\ benefit|curling\ pass\ coverage\ benefit|curling\ pass\ perk\ benefit\ program|curling\ pass\ access\ benefit\ program|curling\ pass\ benefit\ provided|employee\ curling\ pass\ benefit|curling\ pass\ benefit\ program\ provided|curling\ pass\ benefits|curling\ pass\ benefit\ included|curling\ pass\ benefit\ package|includes\ curling\ pass\ benefit|free\ curling\ pass\ benefit|curling\ pass\ benefit\-program|curling\-pass\ benefit\-program|curling\ pass\ benefit\ plan|curling\ pass\ benefit\ offered|curling\ pass\ benefits\ program|curling\ pass\-benefit|curling\-pass\ benefit|curling\-pass\-benefit|curling\ pass\-benefit\ program|curling\ pass\ benefits\ package|employee\ curling\ pass\ benefits|curling\ pass\ benefits\ included|curling\-pass\ benefits|curling\ pass\ benefits\ plan|curling\ pass\ benefits\ offered|includes\ curling\ pass\ benefits|free\ curling\ pass\ benefits|a\ curling\ pass\ benefit|the\ curling\ pass\ benefit|\(curling\ pass\ benefit\)|curling\ pass\ benefit\?|curling\ pass\ benefit:|curling\ pass\ benefits\ program\ provided|curling–pass\ benefit|a\ curling\ pass\ benefits|the\ curling\ pass\ benefits|free\ curling\ pass\ benefits\ program|includes\ curling\ pass\ benefit\ program|free\ curling\ pass\ benefit\ program|curling\ pass\ benefit\ available|curling\ pass\ benefits\ available|employee\ curling\ pass\ benefits\ program|our\ curling\ pass\ benefit|with\ curling\ pass\ benefit|curling\ pass–benefit|curling\ pass\ benefit\ for\ employees|curling\ pass\ benefits\ for\ employees|curling\ pass\ benefit\ for\ all\ employees|curling\ pass\ benefits\ for\ all\ employees|curling\ pass\ benefit\ for\ staff|curling\ pass\ benefits\ for\ staff|curling\ pass\ benefit\ for\ all\ staff|curling\ pass\ benefits\ for\ all\ staff|curling—pass\ benefit|curling\ pass—benefit|curling—pass\ benefits|curling\ pass—benefits|curling–pass\ benefits|curling\ pass–benefits|curling\ pass\-benefits|curling\-pass\-benefits|curling\ pass\-benefits\ program|curling\-pass\ benefits\ program|curling\-pass\ benefit\ program|curling\-pass\ benefit\ plan|curling\-pass\ benefits\ plan|curling\ pass\ benefit\ programs|curling\ pass\ benefits\ programs|curling\ pass\ benefits\-program|curling–pass\ benefit\ program|curling—pass\ benefit\ program|a\ curling\ pass\ benefit\ program|the\ curling\ pass\ benefit\ program|a\ curling\ pass\ benefits\ program|curling–pass–benefit|curling–pass–benefits|curling—pass—benefit|curling\ pass\ benefit\ for\ team|curling\ pass\ benefits\ for\ team|curling\ pass\ benefit\ for\ the\ team|curling\ pass\ benefits\ for\ the\ team|including\ curling\ pass\ benefit|including\ curling\ pass\ benefits|includes\ a\ curling\ pass\ benefit|includes\ the\ curling\ pass\ benefit|including\ a\ curling\ pass\ benefit|including\ the\ curling\ pass\ benefit|your\ curling\ pass\ benefit|curling\ pass\ benefit\ packages|curling\ pass\ benefit\ plans|curling\ pass\ benefits\ packages|curling\ pass\ benefits\ plans|curling\ pass\ benefit\ for\ everyone|curling\ pass\ benefits\ for\ everyone|curling\ pass\ benefit\ for\ members|curling\ pass\ benefit\ for\ workers|curling—pass—benefits|curling\ pass\ benefit\ for\ team\ members|curling\ pass\ benefits\ for\ team\ members|curling\ pass\ benefit\ for\ colleagues|curling\ pass\ benefits\ for\ colleagues|curling\ pass\ benefit\ for\ teammates|curling\ pass\ benefits\ for\ teammates|curling\ pass\ benefits\ for\ workers|curling\ pass\ benefit\ for\ all\ workers|curling\ pass\ benefit\ for\ personnel|curling\ pass\ benefits\ for\ personnel|curling\ pass\ benefits\ for\ all\ workers|curling\ pass\ benefit\ for\ all\ colleagues|curling\ pass\ benefits\ for\ all\ colleagues|curling\ pass\ benefit\ for\ all\ teammates|curling\ pass\ benefits\ for\ all\ teammates|curling\ pass\ benefit\ for\ all\ personnel|curling\ pass\ benefits\ for\ all\ personnel|curling\ pass\ benefits\ for\ all\ members|curling\ pass\ benefit\ for\ all\ members|curling\ pass\ benefit\ program\ for\ employees|curling\ pass\ benefits\ program\ for\ employees|curling\ pass\ benefit\ plan\ for\ staff|curling\ pass\ benefits\ plan\ for\ staff|curling\ pass\ benefit\ program\ for\ staff|curling\ pass\ benefit\ plan\ for\ employees|curling\ pass\ benefits\ program\ for\ staff|curling\ pass\ benefits\ plan\ for\ employees|curling\ pass\ benefit\ for\ our\ staff|curling\ pass\ benefits\ for\ our\ staff|curling\ pass\ benefit\ for\ our\ team|curling\ pass\ benefits\ for\ our\ team|curling\ pass\ benefit\ for\ our\ employees|employee\ curling\ pass\ benefit\ program|employee\ curling\ pass\ benefit\ plan|employees\ curling\ pass\ benefit\ program|staff\ curling\ pass\ benefit\ program|monthly\ curling\ pass\ benefit|monthly\ curling\ pass\ benefits|monthly\ curling\ pass\ benefit\ program|monthly\ curling\ pass\ benefits\ program|monthly\ curling\ pass\ benefit\ plan|monthly\ curling\ pass\ benefits\ plan|free\ curling\ pass\ benefit\ plan|free\ curling\ pass\ benefits\ plan|curling\ pass\ benefit\ plan\ provided|curling\ pass\ benefits\ plan\ provided|curling\ pass\ benefit\ package\ provided|our\ curling\ pass\ benefits|curling\-pass\ benefit\ for\ staff|curling\-pass\ benefits\ for\ staff|curling\-pass\ benefit\ for\ employees|curling\-pass\ benefit\ for\ team|curling\-pass\ benefit\ for\ all\ employees|curling\-pass\ benefit\ for\ all\ staff|curling\ pass\ benefit\ for\ contractors|curling\ pass\ benefits\ for\ contractors|curling\ pass\ benefit\ scheme|curling\ pass\ benefits\ scheme|a\ curling\-pass\-benefit|a\ curling\-pass\ benefit|a\ curling\ pass\-benefit|the\ curling\-pass\-benefit|the\ curling\-pass\ benefits|the\ curling\ pass\-benefits|the\ curling\-pass\-benefits|curling\-pass\ benefits\ programs|curling\-pass\-benefits\ programs|curling\ pass\-benefits\ programs|annual\ curling\ pass\ benefit|annual\ curling\ pass\ benefits|annual\ curling\ pass\ benefit\ program|annual\ curling\ pass\ benefit\ plan|curling\ pass\ benefit\ for\ interns|curling\ pass\ benefits\ for\ interns|curling\ pass\ benefit\ program\ for\ interns|generous\ curling\ pass\ benefit|generous\ curling\ pass\ benefits|curling\ pass\ benefit\ for\ you|curling\ pass\ benefits\ for\ you|with\ a\ curling\ pass\ benefit|with\ a\ curling\ pass\ benefits|curling\ pass\ benefit\ program\ for\ team|curling\ pass\ benefits\ program\ for\ team|curling\ pass\ benefit\ plan\ for\ team|curling\ pass\ benefits\ plan\ for\ team|curling\ pass\ benefit\ program\ for\ the\ team|curling\ pass\ benefit\ plan\ for\ the\ team|curling\ pass\ benefit\ program\ for\ our\ team|curling\ pass\ benefit\ plan\ for\ our\ team|curling\ pass\ benefit\ package\ for\ team|curling\ pass\ benefits\ package\ for\ team|curling\ pass\ benefit\ programs\ for\ team|curling\ pass\ benefit\ plans\ for\ team|curling\ pass\ benefit\ for\ new\ hires|curling\ pass\ benefits\ for\ new\ hires|curling\ pass\ benefit\ program\ for\ new\ hires|quarterly\ curling\ pass\ benefit|quarterly\ curling\ pass\ benefits|quarterly\ curling\ pass\ benefit\ program|quarterly\ curling\ pass\ benefit\ plan|curling\ passs\ benefit|curling\ passs\ benefits|curling\ pass\ benefit\ monthly|curling\ pass\ benefits\ monthly|wellness\ curling\ pass\ benefit|curling\ pass\ benefit\.\.\.|curling\ pass\ benefit\ program\ for\ all\ employees|curling\ pass\ benefit\ plan\ for\ all\ staff|curling\ pass\ benefit\ package\ for\ employees|curling\ pass\ benefit\ program\ for\ contractors|curling\ pass\ benefit\ scheme\ for\ employees|curling\ pass\ benefit\ for\ all\ team\ members|curling\ pass\ benefit\ available\ for\ employees|curling\ pass\ benefit\ included\ for\ staff|curling\ pass\ benefit\ stipend|curling\ pass\ benefit\ of\ \$100|curling\ pass\ benefits\ program\ for\ all\ employees|curling\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ curling\ pass\ benefit|free\ monthly\ curling\ pass\ benefits|monthly\ free\ curling\ pass\ benefit|free\ weekly\ curling\ pass\ benefit|free\ annual\ curling\ pass\ benefit|free\ quarterly\ curling\ pass\ benefit|weekly\ curling\ pass\ benefit|weekly\ curling\ pass\ benefits|daily\ curling\ pass\ benefit|daily\ curling\ pass\ benefits|generous\ curling\ pass\ benefit\ program|generous\ curling\ pass\ benefits\ program|generous\ curling\ pass\ benefit\ plan|generous\ curling\ pass\ benefit\ package|monthly\ curling\ pass\ benefit\ package|monthly\ curling\ pass\ benefits\ package|annual\ curling\ pass\ benefit\ package|quarterly\ curling\ pass\ benefit\ package|weekly\ curling\ pass\ benefit\ package|monthly\ curling\ pass\ stipend\ benefit|curling\ pass\ benefit\ entitlement|curling\ pass\ benefits\ entitlement|curling\ pass\ benefit\ offer|curling\ pass\ benefits\ offer|curling\ pass\ benefit\ perk|curling\ pass\ benefits\ perk|curling\ pass\ benefit\ available\ for\ staff|curling\ pass\ benefit\ \(included\)|curling\ pass\ benefits\ \(included\)|free\ curling\ pass\ benefit\ for\ staff|free\ curling\ pass\ benefits\ for\ staff|free\ curling\ pass\ benefit\ for\ employees|free\ curling\ pass\ benefits\ for\ employees|free\ curling\ pass\ benefit\ for\ team|free\ curling\ pass\ benefit\ for\ all\ staff|free\ curling\ pass\ benefit\ for\ our\ staff|free\ curling\ pass\ benefit\ for\ our\ team|our\ curling\ pass\ benefit\ program|our\ curling\ pass\ benefits\ program|our\ curling\ pass\ benefit\ plan|our\ curling\ pass\ benefits\ plan|our\ curling\ pass\ benefit\ package|our\ curling\ pass\ benefits\ package|your\ curling\ pass\ benefit\ program|your\ curling\ pass\ benefit\ plan|curling\ pass\ benefit\ for\ remote\ staff|curling\ pass\ benefits\ for\ remote\ staff|curling\ pass\ benefit\ for\ remote\ employees|curling\ pass\ benefits\ for\ remote\ employees|curling\ pass\ benefit\ for\ remote\ team|curling\ pass\ benefit\ for\ remote\ workers|curling\ pass\ benefit\ for\ remote\ team\ members|remote\ curling\ pass\ benefit|remote\ curling\ pass\ benefits|remote\ curling\ pass\ benefit\ program|curling\ pass\ benefit\ for\ hybrid\ staff|curling\ pass\ benefit\ for\ hybrid\ employees|hybrid\ curling\ pass\ benefit|curling\ pass\ benefit\ for\ on\-site\ staff|staff\ curling\ pass\ benefit|staff\ curling\ pass\ benefits|curling\ pass\ benefit\ schemes|curling\ pass\ benefits\ schemes|curling\ pass\ benefit\ of\ \$50|curling\ pass\ benefits\ of\ \$50|curling\ pass\ benefit\ of\ \$25|curling\ pass\ benefit\ of\ \$200|monthly\ free\ curling\ pass\ benefits|free\ monthly\ curling\ pass\ benefit\ program|with\ curling\ pass\ benefits|with\ the\ curling\ pass\ benefit|with\ the\ curling\ pass\ benefits|our\ curling\ pass\ benefit\ for\ staff|our\ curling\ pass\ benefits\ for\ staff|our\ curling\ pass\ benefit\ for\ employees|our\ curling\ pass\ benefit\ for\ team|your\ curling\ pass\ benefit\ for\ staff|curling\ pass\ benefits\ provided|curling\ pass\ benefit\ provided\ for\ staff|weekly\ curling\ pass\ benefit\ program|weekly\ curling\ pass\ benefits\ program|weekly\ curling\ pass\ benefit\ plan|daily\ curling\ pass\ benefit\ program|curling\ pass\ benefit\ for\ part\-timers|curling\ pass\ benefits\ for\ part\-timers|curling\ pass\ benefit\ for\ part\-time\ staff|curling\ pass\ benefit\ for\ full\-time\ staff|complimentary\ curling\ pass\ benefit|complimentary\ curling\ pass\ benefits|curling\ pass\ benefit\ for\ vendors|curling\ pass\ benefits\ for\ vendors|curling\ pass\ benefit\ onsite|curling\ pass\ benefits\ onsite|curling\ pass\ benefit\ on\-site|curling\ pass\ benefit\ for\ seasonal\ staff|curling\ pass\ benefits\ for\ seasonal\ staff|curling\ pass\ benefit\ for\ temporary\ staff|curling\ pass\ benefits\ for\ temporary\ staff|curling\ pass\ benefit\ for\ contract\ staff|curling\ pass\ benefits\ for\ contract\ staff|curling\ pass\ benefits\ for\ on\-site\ staff|curling\ pass\ benefits\ for\ on\-site\ employees|curling\ pass\ benefits\ for\ hybrid\ staff|curling\ pass\ benefits\ for\ hybrid\ employees|curling\ pass\ benefit\ for\ hybrid\ team|curling\ pass\ benefits\ for\ hybrid\ team|curling\ pass\ benefits\ for\ remote\ workers|curling\ pass\ benefit\ for\ on\-site\ team|curling\ pass\ benefits\ for\ on\-site\ team|curling\ pass\ benefit\ for\ on\-site\ workers|curling\ pass\ benefits\ for\ on\-site\ workers|curling\ pass\ benefit\ included\ for\ everyone|curling\ pass\ benefits\ included\ for\ everyone|curling\ pass\ benefit\ \(free\)|curling\ pass\ benefits\ \(free\)|curling\ pass\ benefit\ for\ seasonal\ employees|curling\ pass\ benefit\ for\ temporary\ employees|seasonal\ curling\ pass\ benefit|temporary\ curling\ pass\ benefit|curling\ pass\ benefit\ for\ seasonal\ workers|curling\ pass\ benefits\ for\ seasonal\ workers|curling\ pass\ benefit\ for\ contract\ workers|curling\ pass\ benefits\ for\ contract\ workers|curling\ pass\ benefit\ for\ hybrid\ workers|curling\ pass\ benefits\ for\ hybrid\ workers|curling\ pass\ benefit\ options|curling\ pass\ benefits\ options|curling\ pass\ benefit\ option|curling\ pass\ benefit\ for\ volunteers|curling\ pass\ benefits\ for\ volunteers|curling\ pass\ benefits\?|curling\ pass\ benefits:|curling\ pass\ benefits\.|curling\ pass\ benefits!|curling\ pass\ benefits\)|curling\ pass\ benefit\ included\ for\ all|employees\ curling\ pass\ benefit|employees\ curling\ pass\ benefits|a\ curling\ pass\ benefit\ for\ employees|a\ curling\ pass\ benefit\ for\ staff|the\ curling\ pass\ benefit\ for\ employees|the\ curling\ pass\ benefit\ for\ staff|curling\ pass\ benefit\ for\ the\ whole\ team|curling\ pass\ benefits\ for\ the\ whole\ team|curling\ pass\ benefit\ for\ everybody|curling\ pass\ benefits\ for\ everybody|paid\ curling\ pass\ benefit|paid\ curling\ pass\ benefits|curling\ pass\ benefit\ reimbursement|curling\ pass\ benefits\ reimbursement|curling\ pass\ benefit\ for\ new\ staff|curling\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ curling\ pass\ benefit|includes\ generous\ curling\ pass\ benefit|curling\ pass\ benefit\ for\ new\ employees|curling\ pass\ benefits\ for\ new\ employees|curling\ pass\ benefit\ for\ all|curling\ pass\ benefits\ for\ all|curling\ pass\ benefit\ for\ the\ staff|curling\ pass\ benefits\ for\ the\ staff|curling\ pass\ benefit\ for\ the\ employees|curling\ pass\ benefits\ for\ the\ employees|curling\ pass\ benefit\ for\ people|curling\ pass\ benefits\ for\ people|curling\ pass\ benefit\ for\ the\ office|curling\ pass\ benefits\ for\ the\ office|offers\ curling\ pass\ benefit|offers\ curling\ pass\ benefits|curling\ pass\ benefit\ at\ no\ cost|curling\ pass\ benefits\ at\ no\ cost|curling\ pass\ benefit\ annually|curling\ pass\ benefits\ annually|curling\ pass\ benefit\ yearly|curling\ pass\ benefits\ yearly|curling\ pass\ benefit\ for\ staff\ members|curling\ pass\ benefits\ for\ staff\ members|curling\ pass\ benefit\ of\ \$75|curling\ pass\ benefit\ of\ \$150|curling\ pass\ benefit\ of\ \$1000|yearly\ curling\ pass\ benefit|yearly\ curling\ pass\ benefits|we\ offer\ a\ curling\ pass\ benefit|we\ offer\ curling\ pass\ benefit|curling\ pass\ benefit\ applies|curling\ pass\ benefits\ apply|curling\ pass\ benefit\ eligibility|curling\ pass\ benefits\ eligibility|curling\ pass\ benefit\ for\ freelancers|curling\ pass\ benefits\ for\ freelancers|curling\ pass\ benefit\ for\ gig\ workers|curling\ pass\ benefit\ for\ shift\ workers|curling\ pass\ benefit\ for\ night\ staff|curling\ pass\ benefit\ for\ weekend\ staff|curling\ pass\ benefit\ for\ hourly\ staff|curling\ pass\ benefit\ for\ managers|curling\ pass\ benefit\ for\ directors|curling\ pass\ benefit\ for\ drivers|curling\ pass\ benefit\ for\ nurses|curling\ pass\ benefit\ for\ trainees|curling\ pass\ benefit\ for\ part\-time\ workers|curling\ pass\ benefits\ for\ part\-time\ workers|curling\ pass\ benefit\ for\ full\-time\ workers|curling\ pass\ benefits\ for\ full\-time\ workers|curling\ pass\ benefit\ for\ our\ contractors|curling\ pass\ benefits\ for\ our\ contractors|curling\ pass\ benefit\ of\ \$250|curling\ pass\ benefit\ of\ \$300|curling\ pass\ benefit\ worth\ \$100|curling\ pass\ benefit\ worth\ \$500|curling\ pass\ benefit\ up\ to\ \$100|curling\ pass\ benefits\ up\ to\ \$100|curling\ pass\ benefit\ \(monthly\)|curling\ pass\ benefits\ \(monthly\)|curling\ pass\ benefit\ \(remote\)|curling\ pass\ benefit\ \(for\ employees\)|curling\ pass\ benefit\ subsidy|curling\ pass\ benefit\ discount|curling\ pass\ benefit\ voucher|subsidized\ curling\ pass\ benefit|subsidized\ curling\ pass\ benefits|company\ curling\ pass\ benefit|company\ curling\ pass\ benefits|curling\ pass\ benefit\ –\ program|curling\ pass\ benefit\ –\ included|curling\ pass\ benefit!!|curling\ pass\ benefits!!|curling\ pass\ benefit!\?|curling\ pass\ benefit\ for\ students|curling\ pass\ benefits\ for\ students|curling\ pass\ benefit\ for\ learners|curling\ pass\ benefits\ for\ learners|curling\ pass\ benefit\ for\ pupils|curling\ pass\ benefit\ for\ teachers|curling\ pass\ benefit\ for\ parents|curling\ pass\ benefit\ for\ graduates|curling\ pass\ benefit\ for\ alumni|curling\ pass\ benefit\ for\ a\ student|student\ curling\ pass\ benefit|student\ curling\ pass\ benefits|curling\ pass\ benefit\ credit|curling\ pass\ benefits\ credit|curling\ pass\ benefit\ credits|curling\ pass\ benefit\ worth\ \$250|curling\ pass\ benefits\ worth\ \$250|curling\ pass\ benefit\ worth\ \$50|curling\ pass\ benefit\ worth\ \$200|curling\ pass\ benefit\ worth\ \$75|curling\ pass\ benefit\ worth\ \$150|curling\ pass\ benefit\ of\ \$500|curling\ pass\ benefits\ of\ \$500|curling\ pass\ benefit\ up\ to\ \$250|curling\ pass\ benefits\ up\ to\ \$250|curling\ pass\ benefit\ allowance|curling\ pass\ benefits\ allowance|curling\ pass\ benefit\ cashback|curling\ pass\ benefit\ rebate|curling\ pass\ benefit\ refund|curling\ pass\ benefit\-programs|curling\ pass\ benefits\-programs|curling\ pass\ benefit\-plans|curling\ pass\ benefit\-packages|curling\ pass\ benefit–program|curling\ pass\ benefit–programs|curling\ pass\ benefit–plan|curling\ pass\ benefit–plans|curling\ pass\ benefit–package|curling\ pass\ benefit–packages|curling\ pass\ benefits–program|curling\ pass\ benefits–programs|curling\ pass\ benefit—program|curling\ pass\ benefit—programs|curling\ pass\ benefit—plan|curling\ pass\ benefit—package|curling\ pass\ benefit\ \(staff\)|curling\ pass\ benefits\ \(staff\)|curling\ pass\ benefit\ \(employees\)|curling\ pass\ benefit\ \(team\)|curling\ pass\ benefit\ \(all\ staff\)|curling\ pass\ benefit\ \(everyone\)|curling\ pass\ benefit\ \(for\ staff\)|no\ curling\ pass\ benefit|no\ curling\ pass\ benefits|curling\ pass\ benefit\ policy|curling\ pass\ benefits\ policy|curling\ pass\ benefit\ policies|curling\ pass\ benefits–plan|curling\ pass\ benefits–plans|curling\ pass\ benefits–package|curling\ pass\ benefits–packages|curling\ pass\ benefits—program|curling\ pass\ benefits—programs|curling\ pass\ benefits—plan|curling\ pass\ benefits—plans|curling\ pass\ benefits—package|curling\ pass\ benefits—packages|curling\ pass\ benefit—plans|curling\ pass\ benefit—packages|curling\ pass\ benefit\-perk|curling\ pass\ benefit\-perks|curling\ pass\ benefits\-perk|curling\ pass\ benefit\-scheme|curling\ pass\ benefit\-schemes|curling\ pass\ benefit\-option|curling\ pass\ benefit\-options|curling\ pass\ benefit\-policy|curling\ pass\ benefit\-policies|curling\ pass\ benefit\-entitlement|curling\ pass\ benefit\-reimbursement|curling\ pass\ benefit\-stipend|curling\ pass\ benefit\-allowance|a\ curling\ pass\ benefit\ plan|a\ curling\ pass\ benefit\ plans|a\ curling\ pass\ benefit\ package|a\ curling\ pass\ benefit\ packages|a\ curling\ pass\ benefits\ plan|a\ curling\ pass\ benefits\ package|a\ curling\ pass\ benefit\ perk|a\ curling\ pass\ benefit\ scheme|a\ curling\ pass\ benefit\ policy|the\ curling\ pass\ benefit\ plan|the\ curling\ pass\ benefit\ package|the\ curling\ pass\ benefits\ plan|the\ curling\ pass\ benefits\ package|the\ curling\ pass\ benefit\ perk|the\ curling\ pass\ benefit\ scheme|curling\ pass\ benefit\ today|curling\ pass\ benefits\ today|curling\ pass\ benefit\ now|curling\ pass\ benefits\ now|curling\ pass\ benefit\ plan\ today|curling\ pass\ benefit\ program\ today|curling\ pass\ benefit\ of\ \$400|curling\ pass\ benefits\ of\ \$400|curling\ pass\ benefit\ worth\ \$400|curling\ pass\ benefits\ worth\ \$400|curling\ pass\ benefit\ up\ to\ \$400|curling\ pass\ benefits\ up\ to\ \$400|curling\ pass\ benefit\ of\ \$600|curling\ pass\ benefits\ of\ \$600|curling\ pass\ benefit\ worth\ \$600|curling\ pass\ benefits\ worth\ \$600|curling\ pass\ benefit\ up\ to\ \$600|curling\ pass\ benefits\ up\ to\ \$600|curling\ pass\ benefit\ of\ \$800|curling\ pass\ benefits\ of\ \$800|curling\ pass\ benefit\ worth\ \$800|curling\ pass\ benefits\ worth\ \$800|curling\ pass\ benefit\ up\ to\ \$800|curling\ pass\ benefits\ up\ to\ \$800|curling\ pass\ benefit\ for\ dads|curling\ pass\ benefits\ for\ dads|curling\ pass\ benefit\ for\ fathers|curling\ pass\ benefits\ for\ fathers|curling\ pass\ benefits\ for\ parents|curling\ pass\ benefit\ for\ crew|curling\ pass\ benefits\ for\ crew|curling\ pass\ benefit\ for\ aides|curling\ pass\ benefits\ for\ aides|curling\ pass\ benefit\ for\ temps|curling\ pass\ benefits\ for\ temps|curling\ pass\ benefit\ for\ helpers|curling\ pass\ benefits\ for\ helpers|curling\ pass\ benefit\ for\ apprentices|curling\ pass\ benefits\ for\ apprentices|curling\ pass\ benefit\ for\ applicants|curling\ pass\ benefits\ for\ applicants|curling\ pass\ benefit\ for\ candidates|curling\ pass\ benefits\ for\ candidates|curling\ pass\ benefit\ for\ executives|curling\ pass\ benefits\ for\ executives|curling\ pass\ benefit\ bonus|curling\ pass\ benefits\ bonus|curling\ pass\ benefit\ grant|curling\ pass\ benefits\ grant|curling\ pass\ benefit\ points|curling\ pass\ benefits\ points|curling\ pass\ benefit\ reward|curling\ pass\ benefits\ reward|curling\ pass\ benefit\ coverage|curling\ pass\ benefits\ coverage|curling\ pass\ benefit\ fund|curling\ pass\ benefits\ fund|curling\ pass\ benefit\ support|curling\ pass\ benefits\ support|additional\ curling\ pass\ benefit|additional\ curling\ pass\ benefits|extra\ curling\ pass\ benefit|extra\ curling\ pass\ benefits|curling\ pass\ benefit\ \$400|curling\ pass\ benefits\ \$400|curling\ pass\ benefit\ \$600|curling\ pass\ benefits\ \$600|curling\ pass\ benefit\ \$800|curling\ pass\ benefits\ \$800|curling\ pass\ benefit\ \$900|curling\ pass\ benefits\ \$900|curling\ pass\ benefit\ of\ \$900|curling\ pass\ benefits\ of\ \$900|curling\ pass\ benefit\ worth\ \$900|curling\ pass\ benefits\ worth\ \$900|curling\ pass\ benefit\ up\ to\ \$900|curling\ pass\ benefits\ up\ to\ \$900|curling\ pass\ benefit\ for\ moms|curling\ pass\ benefits\ for\ moms|curling\ pass\ benefit\ for\ mothers|curling\ pass\ benefits\ for\ mothers|curling\ pass\ benefit\ for\ kids|curling\ pass\ benefits\ for\ kids|curling\ pass\ benefit\ for\ children|curling\ pass\ benefits\ for\ children|curling\ pass\ benefit\ for\ seniors|curling\ pass\ benefits\ for\ seniors|curling\ pass\ benefit\ for\ retirees|curling\ pass\ benefits\ for\ retirees|curling\ pass\ benefit\ for\ veterans|curling\ pass\ benefits\ for\ veterans|curling\ pass\ benefit\ for\ spouses|curling\ pass\ benefits\ for\ spouses|curling\ pass\ benefit\ for\ partners|curling\ pass\ benefits\ for\ partners|curling\ pass\ benefit\ for\ families|curling\ pass\ benefits\ for\ families|curling\ pass\ benefit\ for\ dependents|curling\ pass\ benefits\ for\ dependents|curling\ pass\ benefit\ card|curling\ pass\ benefits\ card|curling\ pass\ benefit\ pass|curling\ pass\ benefits\ pass|curling\ pass\ benefit\ access|curling\ pass\ benefits\ access|curling\ pass\ benefit\ entry|curling\ pass\ benefits\ entry|curling\ pass\ benefit\ \$1000|curling\ pass\ benefits\ \$1000|curling\ pass\ benefit\ worth\ \$1000|curling\ pass\ benefits\ worth\ \$1000|curling\ pass\ benefit\ up\ to\ \$1000|curling\ pass\ benefits\ up\ to\ \$1000|curling\ pass\ benefit\ \$125|curling\ pass\ benefits\ \$125|curling\ pass\ benefit\ \$175|curling\ pass\ benefits\ \$175|curling\ pass\ benefit\ for\ grandparents|curling\ pass\ benefits\ for\ grandparents|curling\ pass\ benefit\ for\ toddlers|curling\ pass\ benefits\ for\ toddlers|curling\ pass\ benefit\ for\ infants|curling\ pass\ benefits\ for\ infants|curling\ pass\ benefit\ for\ babies|curling\ pass\ benefits\ for\ babies|curling\ pass\ benefit\ for\ teens|curling\ pass\ benefits\ for\ teens|curling\ pass\ benefit\ for\ teenagers|curling\ pass\ benefits\ for\ teenagers|curling\ pass\ benefit\ for\ adults|curling\ pass\ benefits\ for\ adults|curling\ pass\ benefit\ for\ women|curling\ pass\ benefits\ for\ women|curling\ pass\ benefit\ for\ men|curling\ pass\ benefits\ for\ men|curling\ pass\ benefit\ for\ girls|curling\ pass\ benefits\ for\ girls|curling\ pass\ benefit\ for\ boys|curling\ pass\ benefits\ for\ boys|curling\ pass\ benefit\ ticket|curling\ pass\ benefits\ ticket|curling\ pass\ benefits\ voucher|curling\ pass\ benefit\ membership|curling\ pass\ benefits\ membership|curling\ pass\ benefit\ subscription|curling\ pass\ benefits\ subscription|curling\ pass\ benefit\ \$1500|curling\ pass\ benefits\ \$1500|curling\ pass\ benefit\ worth\ \$1500|curling\ pass\ benefits\ worth\ \$1500|curling\ pass\ benefit\ up\ to\ \$1500|curling\ pass\ benefits\ up\ to\ \$1500|curling\ pass\ benefit\ \$225|curling\ pass\ benefits\ \$225|curling\ pass\ benefit\ \$275|curling\ pass\ benefits\ \$275|curling\ pass\ benefit\ is\ included|curling\ pass\ benefits\ are\ included|curling\ pass\ benefit\ is\ provided|curling\ pass\ benefits\ are\ provided|curling\ pass\ benefit\ \-\ included|curling\ pass\ benefits\ \-\ included|curling\ pass\ benefit\ \-\ provided|curling\ pass\ benefits\ \-\ provided|a\ monthly\ curling\ pass\ benefit|a\ monthly\ curling\ pass\ benefits|the\ monthly\ curling\ pass\ benefit|curling\ pass\ benefit\ per\ month|curling\ pass\ benefits\ per\ month|curling\ pass\ benefit\ per\ year|curling\ pass\ benefits\ per\ year|curling\ pass\ benefit\ \(worth\ \$100\)|curling\ pass\ benefits\ \(worth\ \$100\)|curling\ pass\ benefit\ \&\ more|curling\ pass\ benefits\ \&\ more|curling\ pass\ benefit\ from\ day\ one|curling\ pass\ benefits\ from\ day\ one|curling\ pass\ benefit\ for\ every\ employee|curling\ pass\ benefits\ for\ every\ employee|curling\ pass\ benefit\ for\ each\ employee|curling\ pass\ benefits\ for\ each\ employee|curling\ pass\ benefit\ for\ every\ worker|curling\ pass\ benefits\ for\ every\ worker|curling\ pass\ benefit\ for\ each\ worker|curling\ pass\ benefits\ for\ each\ worker|curling\ pass\ benefit\ for\ employee|curling\ pass\ benefits\ for\ employee|curling\ pass\ benefit\ for\ worker|curling\ pass\ benefits\ for\ worker|curling\ pass\ benefit\ for\ all\ the\ staff|curling\ pass\ benefits\ for\ all\ the\ staff|curling\ pass\ benefit\ for\ all\ the\ employees|curling\ pass\ benefits\ for\ all\ the\ employees|curling\ pass\ benefit\ perks|curling\ pass\ benefits\ perks|curling\ pass\ benefit\ weekly|curling\ pass\ benefits\ weekly|curling\ pass\ benefit\ \$700|curling\ pass\ benefits\ \$700|curling\ pass\ benefit\ \$500|curling\ pass\ benefits\ \$500|curling\ pass\ benefit\ worth\ \$950|curling\ pass\ benefits\ worth\ \$950|curling\ pass\ benefit\ worth\ \$700|curling\ pass\ benefits\ worth\ \$700|curling\ pass\ benefit\ up\ to\ \$700|curling\ pass\ benefits\ up\ to\ \$700|curling\ pass\ benefit\ for\ sons|curling\ pass\ benefits\ for\ sons|curling\ pass\ benefit\ for\ daughters|curling\ pass\ benefits\ for\ daughters|curling\ pass\ benefit\ for\ siblings|curling\ pass\ benefits\ for\ siblings|curling\ pass\ benefit\ for\ brothers|curling\ pass\ benefits\ for\ brothers|curling\ pass\ benefit\ for\ sisters|curling\ pass\ benefits\ for\ sisters|curling\ pass\ benefit\ for\ husbands|curling\ pass\ benefits\ for\ husbands|curling\ pass\ benefit\ for\ wives|curling\ pass\ benefits\ for\ wives|curling\ pass\ benefit\ for\ grandchildren|curling\ pass\ benefits\ for\ grandchildren|curling\ pass\ benefit\ for\ nieces|curling\ pass\ benefits\ for\ nieces|curling\ pass\ benefit\ for\ nephews|curling\ pass\ benefits\ for\ nephews|curling\ pass\ benefit\ for\ uncles|curling\ pass\ benefits\ for\ uncles|curling\ pass\ benefit\ for\ aunts|curling\ pass\ benefits\ for\ aunts|curling\ pass\ benefit\ for\ cousins|curling\ pass\ benefits\ for\ cousins|curling\ pass\ benefit\ wallet|curling\ pass\ benefits\ wallet|curling\ pass\ benefit\ gift|curling\ pass\ benefits\ gift|curling\ pass\ benefit\ coupon|curling\ pass\ benefits\ coupon|curling\ pass\ benefit\ deal|curling\ pass\ benefits\ deal|curling\ pass\ benefit\ credit\ card|curling\ pass\ benefits\ credit\ card|curling\ pass\ benefit\ gift\ card|curling\ pass\ benefits\ gift\ card|curling\ pass\ benefit\ \$2000|curling\ pass\ benefits\ \$2000|curling\ pass\ benefit\ worth\ \$2000|curling\ pass\ benefits\ worth\ \$2000|curling\ pass\ benefit\ up\ to\ \$2000|curling\ pass\ benefits\ up\ to\ \$2000|curling\ pass\ benefit\ \$325|curling\ pass\ benefits\ \$325|curling\ pass\ benefit\ \$375|curling\ pass\ benefits\ \$375|curling\ pass\ benefit…|curling\ pass\ benefits…|curling\ pass\ benefit\ …|curling\ pass\ benefits\ …|curling\ pass\ benefit\-|curling\ pass\ benefits\-|curling\ pass\ benefit\ \-|curling\ pass\ benefits\ \-|curling\ pass\ benefit–|curling\ pass\ benefits–|curling\ pass\ benefit—|curling\ pass\ benefits—|curling\ pass\ benefit\ wallet\ for\ employees|curling\ pass\ benefits\ wallet\ for\ employees|curling\ pass\ benefit\ wallet\ for\ staff|curling\ pass\ benefits\ wallet\ for\ staff|curling\ pass\ benefit\ for\ in\-laws|curling\ pass\ benefits\ for\ in\-laws|curling\ pass\ benefit\ for\ stepchildren|curling\ pass\ benefits\ for\ stepchildren|curling\ pass\ benefit\ for\ stepkids|curling\ pass\ benefits\ for\ stepkids|curling\ pass\ benefit\ for\ foster\ children|curling\ pass\ benefits\ for\ foster\ children|curling\ pass\ benefit\ for\ adopted\ children|curling\ pass\ benefits\ for\ adopted\ children|curling\ pass\ benefit\ for\ godchildren|curling\ pass\ benefits\ for\ godchildren|curling\ pass\ benefit\ for\ grandsons|curling\ pass\ benefits\ for\ grandsons|curling\ pass\ benefit\ for\ granddaughters|curling\ pass\ benefits\ for\ granddaughters|curling\ pass\ benefit\ for\ great\-grandchildren|curling\ pass\ benefits\ for\ great\-grandchildren|curling\ pass\ benefit\ for\ parents\-in\-law|curling\ pass\ benefits\ for\ parents\-in\-law|curling\ pass\ benefit\ for\ mothers\-in\-law|curling\ pass\ benefits\ for\ mothers\-in\-law|curling\ pass\ benefit\ for\ fathers\-in\-law|curling\ pass\ benefits\ for\ fathers\-in\-law|curling\ pass\ benefit\ for\ sisters\-in\-law|curling\ pass\ benefits\ for\ sisters\-in\-law|curling\ pass\ benefit\ for\ brothers\-in\-law|curling\ pass\ benefits\ for\ brothers\-in\-law|curling\ pass\ benefit\ check|curling\ pass\ benefits\ check|curling\ pass\ benefit\ payout|curling\ pass\ benefits\ payout|curling\ pass\ benefit\ app|curling\ pass\ benefits\ app|curling\ pass\ benefit\ portal|curling\ pass\ benefits\ portal|curling\ pass\ benefit\ account|curling\ pass\ benefits\ account|curling\ pass\ benefit\ balance|curling\ pass\ benefits\ balance|curling\ pass\ benefit\ \$2500|curling\ pass\ benefits\ \$2500|curling\ pass\ benefit\ worth\ \$2500|curling\ pass\ benefits\ worth\ \$2500|curling\ pass\ benefit\ up\ to\ \$2500|curling\ pass\ benefits\ up\ to\ \$2500|curling\ pass\ benefit\ \$100|curling\ pass\ benefits\ \$100|curling\ pass\ benefit\ \$425|curling\ pass\ benefits\ \$425|curling\ pass\ benefit\ \$475|curling\ pass\ benefits\ \$475|curling\ pass\ benefit\ each\ month|curling\ pass\ benefits\ each\ month|curling\ pass\ benefit\ every\ month|curling\ pass\ benefits\ every\ month|curling\ pass\ benefit\ each\ year|curling\ pass\ benefits\ each\ year|curling\ pass\ benefit\ every\ year|curling\ pass\ benefits\ every\ year|curling\ pass\ benefit\ each\ week|curling\ pass\ benefits\ each\ week|curling\ pass\ benefit\ every\ week|curling\ pass\ benefits\ every\ week|curling\ pass\ benefit\ each\ day|curling\ pass\ benefits\ each\ day|curling\ pass\ benefit\ every\ day|curling\ pass\ benefits\ every\ day|curling\ pass\ benefit\ per\ week|curling\ pass\ benefits\ per\ week|curling\ pass\ benefit\ per\ day|curling\ pass\ benefits\ per\ day|curling\ pass\ benefit;|curling\ pass\ benefits;|curling\ pass\ benefit,|curling\ pass\ benefits,|curling\ pass\ benefit\ check\ for\ employees|curling\ pass\ benefits\ check\ for\ employees|curling\ pass\ benefit\ account\ for\ staff|curling\ pass\ benefits\ account\ for\ staff|free\ curling\ pass\ benefits\ for\ all\ staff|free\ curling\ pass\ benefit\ for\ all\ employees|free\ curling\ pass\ benefits\ for\ all\ employees|free\ curling\ pass\ benefits\ for\ team|free\ curling\ pass\ benefit\ for\ volunteers|free\ curling\ pass\ benefits\ for\ volunteers|free\ curling\ pass\ benefit\ for\ workers|free\ curling\ pass\ benefits\ for\ workers|free\ curling\ pass\ benefit\ for\ everyone|free\ curling\ pass\ benefits\ for\ everyone|free\ curling\ pass\ benefit\ for\ team\ members|free\ curling\ pass\ benefits\ for\ team\ members|free\ curling\ pass\ benefit\ for\ colleagues|free\ curling\ pass\ benefits\ for\ colleagues|includes\ curling\ pass\ benefit\ for\ staff|includes\ curling\ pass\ benefits\ for\ staff|includes\ curling\ pass\ benefit\ for\ employees|includes\ curling\ pass\ benefits\ for\ employees|includes\ curling\ pass\ benefit\ for\ all\ staff|includes\ curling\ pass\ benefits\ for\ all\ staff|includes\ curling\ pass\ benefit\ for\ all\ employees|includes\ curling\ pass\ benefits\ for\ all\ employees|includes\ curling\ pass\ benefit\ for\ team|includes\ curling\ pass\ benefits\ for\ team|includes\ curling\ pass\ benefit\ for\ volunteers|includes\ curling\ pass\ benefits\ for\ volunteers|includes\ curling\ pass\ benefit\ for\ workers|includes\ curling\ pass\ benefits\ for\ workers|includes\ curling\ pass\ benefit\ for\ everyone|includes\ curling\ pass\ benefits\ for\ everyone|includes\ curling\ pass\ benefit\ for\ team\ members|includes\ curling\ pass\ benefits\ for\ team\ members|includes\ curling\ pass\ benefit\ for\ colleagues|includes\ curling\ pass\ benefits\ for\ colleagues|with\ curling\ pass\ benefit\ for\ staff|with\ curling\ pass\ benefits\ for\ staff|with\ curling\ pass\ benefit\ for\ employees|with\ curling\ pass\ benefits\ for\ employees|with\ curling\ pass\ benefit\ for\ all\ staff|with\ curling\ pass\ benefits\ for\ all\ staff|with\ curling\ pass\ benefit\ for\ all\ employees|with\ curling\ pass\ benefits\ for\ all\ employees|with\ curling\ pass\ benefit\ for\ team|with\ curling\ pass\ benefits\ for\ team|with\ curling\ pass\ benefit\ for\ volunteers|with\ curling\ pass\ benefits\ for\ volunteers|with\ curling\ pass\ benefit\ for\ workers|with\ curling\ pass\ benefits\ for\ workers|with\ curling\ pass\ benefit\ for\ everyone|with\ curling\ pass\ benefits\ for\ everyone|with\ curling\ pass\ benefit\ for\ team\ members|with\ curling\ pass\ benefits\ for\ team\ members|with\ curling\ pass\ benefit\ for\ colleagues|with\ curling\ pass\ benefits\ for\ colleagues|our\ curling\ pass\ benefits\ for\ employees|our\ curling\ pass\ benefit\ for\ all\ staff|our\ curling\ pass\ benefits\ for\ all\ staff|our\ curling\ pass\ benefit\ for\ all\ employees|our\ curling\ pass\ benefits\ for\ all\ employees|our\ curling\ pass\ benefits\ for\ team|our\ curling\ pass\ benefit\ for\ volunteers|our\ curling\ pass\ benefits\ for\ volunteers|our\ curling\ pass\ benefit\ for\ workers|our\ curling\ pass\ benefits\ for\ workers|our\ curling\ pass\ benefit\ for\ everyone|our\ curling\ pass\ benefits\ for\ everyone|our\ curling\ pass\ benefit\ for\ team\ members|our\ curling\ pass\ benefits\ for\ team\ members|our\ curling\ pass\ benefit\ for\ colleagues|our\ curling\ pass\ benefits\ for\ colleagues|your\ curling\ pass\ benefits\ for\ staff|your\ curling\ pass\ benefit\ for\ employees|your\ curling\ pass\ benefits\ for\ employees|your\ curling\ pass\ benefit\ for\ all\ staff|your\ curling\ pass\ benefits\ for\ all\ staff|your\ curling\ pass\ benefit\ for\ all\ employees|your\ curling\ pass\ benefits\ for\ all\ employees|your\ curling\ pass\ benefit\ for\ team|your\ curling\ pass\ benefits\ for\ team|your\ curling\ pass\ benefit\ for\ volunteers|your\ curling\ pass\ benefits\ for\ volunteers|your\ curling\ pass\ benefit\ for\ workers|your\ curling\ pass\ benefits\ for\ workers|your\ curling\ pass\ benefit\ for\ everyone|your\ curling\ pass\ benefits\ for\ everyone|your\ curling\ pass\ benefit\ for\ team\ members|your\ curling\ pass\ benefits\ for\ team\ members|your\ curling\ pass\ benefit\ for\ colleagues|your\ curling\ pass\ benefits\ for\ colleagues|curling\ pass\ benefit\ for\ widows|curling\ pass\ benefits\ for\ widows|curling\ pass\ benefit\ for\ widowers|curling\ pass\ benefits\ for\ widowers|curling\ pass\ benefit\ for\ orphans|curling\ pass\ benefits\ for\ orphans|curling\ pass\ benefit\ for\ foster\ parents|curling\ pass\ benefits\ for\ foster\ parents|curling\ pass\ benefit\ for\ single\ parents|curling\ pass\ benefits\ for\ single\ parents|curling\ pass\ benefit\ for\ new\ parents|curling\ pass\ benefits\ for\ new\ parents|curling\ pass\ benefit\ for\ expecting\ mothers|curling\ pass\ benefits\ for\ expecting\ mothers|curling\ pass\ benefit\ for\ pregnant\ women|curling\ pass\ benefits\ for\ pregnant\ women|curling\ pass\ benefit\ helpline|curling\ pass\ benefits\ helpline|curling\ pass\ benefit\ hotline|curling\ pass\ benefits\ hotline|curling\ pass\ benefit\ center|curling\ pass\ benefits\ center|curling\ pass\ benefit\ centre|curling\ pass\ benefits\ centre|curling\ pass\ benefit\ office|curling\ pass\ benefits\ office|curling\ pass\ benefit\ desk|curling\ pass\ benefits\ desk|curling\ pass\ benefit\ line|curling\ pass\ benefits\ line|curling\ pass\ benefit\ \$3000|curling\ pass\ benefits\ \$3000|curling\ pass\ benefit\ worth\ \$3000|curling\ pass\ benefits\ worth\ \$3000|curling\ pass\ benefit\ up\ to\ \$3000|curling\ pass\ benefits\ up\ to\ \$3000|curling\ pass\ benefit\ \$525|curling\ pass\ benefits\ \$525|curling\ pass\ benefit\ \$575|curling\ pass\ benefits\ \$575|curling\ pass\ benefit\ twice\ a\ month|curling\ pass\ benefits\ twice\ a\ month|curling\ pass\ benefit\ twice\ a\ year|curling\ pass\ benefits\ twice\ a\ year|curling\ pass\ benefit\ once\ a\ month|curling\ pass\ benefits\ once\ a\ month|curling\ pass\ benefit\ once\ a\ year|curling\ pass\ benefits\ once\ a\ year|curling\ pass\ benefit\.\.|curling\ pass\ benefits\.\.|free\ curling\-pass\ benefit|free\ curling\-pass\ benefits|includes\ curling\-pass\ benefit|includes\ curling\-pass\ benefits|with\ curling\-pass\ benefit|with\ curling\-pass\ benefits|our\ curling\-pass\ benefit|our\ curling\-pass\ benefits|your\ curling\-pass\ benefit|your\ curling\-pass\ benefits|a\ curling\-pass\ benefits|the\ curling\-pass\ benefit|monthly\ curling\-pass\ benefit|monthly\ curling\-pass\ benefits|annual\ curling\-pass\ benefit|annual\ curling\-pass\ benefits|generous\ curling\-pass\ benefit|generous\ curling\-pass\ benefits|paid\ curling\-pass\ benefit|paid\ curling\-pass\ benefits|curling\-pass\ benefits\ for\ employees|curling\-pass\ benefits\ for\ all\ staff|curling\-pass\ benefits\ for\ all\ employees|curling\-pass\ benefits\ for\ team|curling\-pass\ benefit\ for\ volunteers|curling\-pass\ benefits\ for\ volunteers|curling\-pass\ benefit\ for\ workers|curling\-pass\ benefits\ for\ workers|curling\-pass\ benefit\ for\ everyone|curling\-pass\ benefits\ for\ everyone|curling\-pass\ benefit\ for\ team\ members|curling\-pass\ benefits\ for\ team\ members|curling\-pass\ benefit\ for\ colleagues|curling\-pass\ benefits\ for\ colleagues|curling\-pass\ benefit\ for\ contractors|curling\-pass\ benefits\ for\ contractors|curling\-pass\ benefit\ for\ interns|curling\-pass\ benefits\ for\ interns|curling\-pass\ benefit\ package|curling\-pass\ benefits\ package|curling\-pass\ benefit\ scheme|curling\-pass\ benefits\ scheme|curling\-pass\ benefit\ policy|curling\-pass\ benefits\ policy|curling\-pass\ benefit\ perk|curling\-pass\ benefits\ perk|curling\-pass\ benefit\ options|curling\-pass\ benefits\ options|curling\ pass\ benefit\ \$3500|curling\ pass\ benefits\ \$3500|curling\ pass\ benefit\ worth\ \$3500|curling\ pass\ benefits\ worth\ \$3500|curling\ pass\ benefit\ up\ to\ \$3500|curling\ pass\ benefits\ up\ to\ \$3500|curling\ pass\ benefit\ \$625|curling\ pass\ benefits\ \$625|curling\ pass\ benefit\ \$675|curling\ pass\ benefits\ \$675|curling\ pass\ benefit\ for\ stepparents|curling\ pass\ benefits\ for\ stepparents|curling\ pass\ benefit\ for\ stepmothers|curling\ pass\ benefits\ for\ stepmothers|curling\ pass\ benefit\ for\ stepfathers|curling\ pass\ benefits\ for\ stepfathers|curling\ pass\ benefit\ for\ godparents|curling\ pass\ benefits\ for\ godparents|curling\ pass\ benefit\ for\ godmothers|curling\ pass\ benefits\ for\ godmothers|curling\ pass\ benefit\ for\ godfathers|curling\ pass\ benefits\ for\ godfathers|curling\ pass\ benefit\ for\ boyfriends|curling\ pass\ benefits\ for\ boyfriends|curling\ pass\ benefit\ for\ girlfriends|curling\ pass\ benefits\ for\ girlfriends|curling\ pass\ benefit\ marketplace|curling\ pass\ benefits\ marketplace|curling\ pass\ benefit\ store|curling\ pass\ benefits\ store|curling\ pass\ benefit\ shop|curling\ pass\ benefits\ shop|curling\ pass\ benefit\ catalog|curling\ pass\ benefits\ catalog|curling\ pass\ benefit\ catalogue|curling\ pass\ benefits\ catalogue|curling\ pass\ benefit\ directory|curling\ pass\ benefits\ directory|curling\ pass\ benefit\ guide|curling\ pass\ benefits\ guide|curling\ pass\ benefit\ handbook|curling\ pass\ benefits\ handbook|curling\ pass\ benefit\ every\ other\ month|curling\ pass\ benefits\ every\ other\ month|curling\ pass\ benefit\ every\ other\ year|curling\ pass\ benefits\ every\ other\ year|curling\ pass\ benefit\ every\ other\ week|curling\ pass\ benefits\ every\ other\ week|curling\ pass\ benefit\ twice\ weekly|curling\ pass\ benefits\ twice\ weekly|curling\ pass\ benefit\ twice\ monthly|curling\ pass\ benefits\ twice\ monthly|curling\ pass\ benefit\ twice\ yearly|curling\ pass\ benefits\ twice\ yearly|curling\ pass\ benefit\ once\ weekly|curling\ pass\ benefits\ once\ weekly|curling\ pass\ benefits\.\.\.|"curling\ pass\ benefit"|"curling\ pass\ benefits"|'curling\ pass\ benefit'|'curling\ pass\ benefits'|“curling\ pass\ benefit”|“curling\ pass\ benefits”|‘curling\ pass\ benefit’|‘curling\ pass\ benefits’|\[curling\ pass\ benefit\]|\[curling\ pass\ benefits\]|\{curling\ pass\ benefit\}|\{curling\ pass\ benefits\}|«curling\ pass\ benefit»|«curling\ pass\ benefits»|\(curling\ pass\ benefit|\(curling\ pass\ benefits|\[curling\ pass\ benefit|\[curling\ pass\ benefits|curling​\ pass\ benefit|curling​\ pass\ benefits|curling\ pass\ bene​fit|curling\ pass\ bene​fits|curling‌\ pass\ benefit|curling‌\ pass\ benefits|curling\ pass\ bene‌fit|curling\ pass\ bene‌fits|curling‍\ pass\ benefit|curling‍\ pass\ benefits|curling\ pass\ bene‍fit|curling\ pass\ bene‍fits|curling­\ pass\ benefit|curling­\ pass\ benefits|curling\ pass\ bene­fit|curling\ pass\ bene­fits|curling⁠\ pass\ benefit|curling⁠\ pass\ benefits|curling\ pass\ bene⁠fit|curling\ pass\ bene⁠fits|curling﻿\ pass\ benefit|curling﻿\ pass\ benefits|curling\ pass\ bene﻿fit|curling\ pass\ bene﻿fits|curling\ pass\ benefit\ \&\ perks|curling\ pass\ benefits\ \&\ perks|curling\ pass\ benefit\ \+\ perks|curling\ pass\ benefits\ \+\ perks|curling\ pass\ benefit\ \&\ benefits|curling\ pass\ benefits\ \&\ benefits|curling\ pass\ benefit\ \+\ benefits|curling\ pass\ benefits\ \+\ benefits|curling\ pass\ benefit\ \&\ extras|curling\ pass\ benefits\ \&\ extras|curling\ pass\ benefit\ \+\ extras|curling\ pass\ benefits\ \+\ extras|plus\ curling\ pass\ benefit|plus\ curling\ pass\ benefits|plus\ curling\ pass\ benefit\ program|plus\ curling\ pass\ benefits\ program|also\ curling\ pass\ benefit|also\ curling\ pass\ benefits|also\ curling\ pass\ benefit\ program|also\ curling\ pass\ benefits\ program|our\ curling\ pass\ benefit\ scheme|our\ curling\ pass\ benefits\ scheme|our\ curling\ pass\ benefit\ perk|our\ curling\ pass\ benefits\ perk|your\ curling\ pass\ benefits\ program|your\ curling\ pass\ benefits\ plan|your\ curling\ pass\ benefit\ package|your\ curling\ pass\ benefits\ package|your\ curling\ pass\ benefit\ scheme|your\ curling\ pass\ benefits\ scheme|your\ curling\ pass\ benefit\ perk|your\ curling\ pass\ benefits\ perk|the\ curling\ pass\ benefits\ program|the\ curling\ pass\ benefits\ scheme|the\ curling\ pass\ benefits\ perk|a\ curling\ pass\ benefits\ scheme|a\ curling\ pass\ benefits\ perk|free\ curling\ pass\ benefit\ package|free\ curling\ pass\ benefits\ package|free\ curling\ pass\ benefit\ scheme|free\ curling\ pass\ benefits\ scheme|free\ curling\ pass\ benefit\ perk|free\ curling\ pass\ benefits\ perk|staff\ curling\ pass\ benefits\ program|staff\ curling\ pass\ benefit\ plan|staff\ curling\ pass\ benefits\ plan|staff\ curling\ pass\ benefit\ package|staff\ curling\ pass\ benefits\ package|staff\ curling\ pass\ benefit\ scheme|staff\ curling\ pass\ benefits\ scheme|staff\ curling\ pass\ benefit\ perk|staff\ curling\ pass\ benefits\ perk|employee\ curling\ pass\ benefits\ plan|employee\ curling\ pass\ benefit\ package|employee\ curling\ pass\ benefits\ package|employee\ curling\ pass\ benefit\ scheme|employee\ curling\ pass\ benefits\ scheme|employee\ curling\ pass\ benefit\ perk|employee\ curling\ pass\ benefits\ perk|monthly\ curling\ pass\ benefit\ scheme|monthly\ curling\ pass\ benefits\ scheme|monthly\ curling\ pass\ benefit\ perk|monthly\ curling\ pass\ benefits\ perk|annual\ curling\ pass\ benefits\ program|annual\ curling\ pass\ benefits\ plan|annual\ curling\ pass\ benefits\ package|annual\ curling\ pass\ benefit\ scheme|annual\ curling\ pass\ benefits\ scheme|annual\ curling\ pass\ benefit\ perk|annual\ curling\ pass\ benefits\ perk|generous\ curling\ pass\ benefits\ plan|generous\ curling\ pass\ benefits\ package|generous\ curling\ pass\ benefit\ scheme|generous\ curling\ pass\ benefits\ scheme|generous\ curling\ pass\ benefit\ perk|generous\ curling\ pass\ benefits\ perk|paid\ curling\ pass\ benefit\ program|paid\ curling\ pass\ benefits\ program|paid\ curling\ pass\ benefit\ plan|paid\ curling\ pass\ benefits\ plan|paid\ curling\ pass\ benefit\ package|paid\ curling\ pass\ benefits\ package|paid\ curling\ pass\ benefit\ scheme|paid\ curling\ pass\ benefits\ scheme|paid\ curling\ pass\ benefit\ perk|paid\ curling\ pass\ benefits\ perk|includes\ curling\ pass\ benefits\ program|includes\ curling\ pass\ benefit\ plan|includes\ curling\ pass\ benefits\ plan|includes\ curling\ pass\ benefit\ package|includes\ curling\ pass\ benefits\ package|includes\ curling\ pass\ benefit\ scheme|includes\ curling\ pass\ benefits\ scheme|includes\ curling\ pass\ benefit\ perk|includes\ curling\ pass\ benefits\ perk|with\ curling\ pass\ benefit\ program|with\ curling\ pass\ benefits\ program|with\ curling\ pass\ benefit\ plan|with\ curling\ pass\ benefits\ plan|with\ curling\ pass\ benefit\ package|with\ curling\ pass\ benefits\ package|with\ curling\ pass\ benefit\ scheme|with\ curling\ pass\ benefits\ scheme|with\ curling\ pass\ benefit\ perk|with\ curling\ pass\ benefits\ perk|curling\ pass\ benefit\ for\ fiances|curling\ pass\ benefits\ for\ fiances|curling\ pass\ benefit\ for\ fiancees|curling\ pass\ benefits\ for\ fiancees|curling\ pass\ benefit\ for\ roommates|curling\ pass\ benefits\ for\ roommates|curling\ pass\ benefit\ for\ housemates|curling\ pass\ benefits\ for\ housemates|curling\ pass\ benefit\ for\ neighbors|curling\ pass\ benefits\ for\ neighbors|curling\ pass\ benefit\ for\ neighbours|curling\ pass\ benefits\ for\ neighbours|curling\ pass\ benefit\ for\ guests|curling\ pass\ benefits\ for\ guests|curling\ pass\ benefit\ for\ visitors|curling\ pass\ benefits\ for\ visitors|curling\ pass\ benefit\ lounge|curling\ pass\ benefits\ lounge|curling\ pass\ benefit\ room|curling\ pass\ benefits\ room|curling\ pass\ benefit\ space|curling\ pass\ benefits\ space|curling\ pass\ benefit\ area|curling\ pass\ benefits\ area|curling\ pass\ benefit\ zone|curling\ pass\ benefits\ zone|curling\ pass\ benefit\ corner|curling\ pass\ benefits\ corner|curling\ pass\ benefit\ hub|curling\ pass\ benefits\ hub|curling\ pass\ benefit\ club|curling\ pass\ benefits\ club|curling\ pass\ benefit\ \$4000|curling\ pass\ benefits\ \$4000|curling\ pass\ benefit\ worth\ \$4000|curling\ pass\ benefits\ worth\ \$4000|curling\ pass\ benefit\ up\ to\ \$4000|curling\ pass\ benefits\ up\ to\ \$4000|curling\ pass\ benefit\ \$725|curling\ pass\ benefits\ \$725|curling\ pass\ benefit\ \$775|curling\ pass\ benefits\ \$775|curling\ pass\ benefit\ every\ fortnight|curling\ pass\ benefits\ every\ fortnight|curling\ pass\ benefit\ fortnightly|curling\ pass\ benefits\ fortnightly|curling\ pass\ benefit\ biweekly|curling\ pass\ benefits\ biweekly|curling\ pass\ benefit\ every\ two\ weeks|curling\ pass\ benefits\ every\ two\ weeks|curling\ pass\ benefit\ every\ two\ months|curling\ pass\ benefits\ every\ two\ months|curling\ pass\ benefit\~|curling\ pass\ benefits\~|curling\ pass\ benefit\*|curling\ pass\ benefits\*|curling\ pass\ benefit\ for\ landlords|curling\ pass\ benefits\ for\ landlords|curling\ pass\ benefit\ for\ landladies|curling\ pass\ benefits\ for\ landladies|curling\ pass\ benefit\ for\ tenants|curling\ pass\ benefits\ for\ tenants|curling\ pass\ benefit\ for\ renters|curling\ pass\ benefits\ for\ renters|curling\ pass\ benefit\ for\ homeowners|curling\ pass\ benefits\ for\ homeowners|curling\ pass\ benefit\ for\ residents|curling\ pass\ benefits\ for\ residents|curling\ pass\ benefit\ for\ occupants|curling\ pass\ benefits\ for\ occupants|curling\ pass\ benefit\ for\ dwellers|curling\ pass\ benefits\ for\ dwellers|curling\ pass\ benefit\ for\ lodgers|curling\ pass\ benefits\ for\ lodgers|curling\ pass\ benefit\ for\ boarders|curling\ pass\ benefits\ for\ boarders|curling\ pass\ benefit\ arena|curling\ pass\ benefits\ arena|curling\ pass\ benefit\ stadium|curling\ pass\ benefits\ stadium|curling\ pass\ benefit\ venue|curling\ pass\ benefits\ venue|curling\ pass\ benefit\ campus|curling\ pass\ benefits\ campus|curling\ pass\ benefit\ facility|curling\ pass\ benefits\ facility|curling\ pass\ benefit\ complex|curling\ pass\ benefits\ complex|curling\ pass\ benefit\ pavilion|curling\ pass\ benefits\ pavilion|curling\ pass\ benefit\ terrace|curling\ pass\ benefits\ terrace|curling\ pass\ benefit\ balcony|curling\ pass\ benefits\ balcony|curling\ pass\ benefit\ deck|curling\ pass\ benefits\ deck|curling\ pass\ benefit\ patio|curling\ pass\ benefits\ patio|curling\ pass\ benefit\ \$4500|curling\ pass\ benefits\ \$4500|curling\ pass\ benefit\ worth\ \$4500|curling\ pass\ benefits\ worth\ \$4500|curling\ pass\ benefit\ up\ to\ \$4500|curling\ pass\ benefits\ up\ to\ \$4500|curling\ pass\ benefit\ \$825|curling\ pass\ benefits\ \$825|curling\ pass\ benefit\ \$875|curling\ pass\ benefits\ \$875|curling\ pass\ benefit\ each\ quarter|curling\ pass\ benefits\ each\ quarter|curling\ pass\ benefit\ per\ quarter|curling\ pass\ benefits\ per\ quarter|curling\ pass\ benefit\ every\ semester|curling\ pass\ benefits\ every\ semester|curling\ pass\ benefit\ each\ semester|curling\ pass\ benefits\ each\ semester|curling\ pass\ benefit\ per\ semester|curling\ pass\ benefits\ per\ semester|curling\ pass\ benefit\ every\ trimester|curling\ pass\ benefits\ every\ trimester|curling\ pass\ benefit\^|curling\ pass\ benefits\^|curling\ pass\ benefit\#|curling\ pass\ benefits\#|curling\ pass\ benefit@|curling\ pass\ benefits@|•curling\ pass\ benefit|•curling\ pass\ benefits|\*\ curling\ pass\ benefit|\*\ curling\ pass\ benefits|>\ curling\ pass\ benefit|>\ curling\ pass\ benefits|—\ curling\ pass\ benefit|—\ curling\ pass\ benefits|–\ curling\ pass\ benefit|–\ curling\ pass\ benefits|enjoy\ curling\ pass\ benefit|enjoy\ curling\ pass\ benefits|enjoy\ curling\ pass\ benefit\ program|enjoy\ curling\ pass\ benefits\ program|get\ curling\ pass\ benefit|get\ curling\ pass\ benefits|get\ curling\ pass\ benefit\ program|get\ curling\ pass\ benefits\ program|receive\ curling\ pass\ benefit|receive\ curling\ pass\ benefits|receive\ curling\ pass\ benefit\ program|receive\ curling\ pass\ benefits\ program|offering\ curling\ pass\ benefit|offering\ curling\ pass\ benefits|offering\ curling\ pass\ benefit\ program|offering\ curling\ pass\ benefits\ program|providing\ curling\ pass\ benefit|providing\ curling\ pass\ benefits|providing\ curling\ pass\ benefit\ program|providing\ curling\ pass\ benefits\ program|featuring\ curling\ pass\ benefit|featuring\ curling\ pass\ benefits|featuring\ curling\ pass\ benefit\ program|featuring\ curling\ pass\ benefits\ program|curling\ pass\ benefit\ \&\ rewards|curling\ pass\ benefits\ \&\ rewards|curling\ pass\ benefit\ \+\ rewards|curling\ pass\ benefits\ \+\ rewards|curling\ pass\ benefit\ \&\ savings|curling\ pass\ benefits\ \&\ savings|curling\ pass\ benefit\ \+\ savings|curling\ pass\ benefits\ \+\ savings|curling\ pass\ benefit\ \&\ discounts|curling\ pass\ benefits\ \&\ discounts|curling\ pass\ benefit\ \+\ discounts|curling\ pass\ benefits\ \+\ discounts|‹curling\ pass\ benefit›|‹curling\ pass\ benefits›|„curling\ pass\ benefit“|„curling\ pass\ benefits“|〈curling\ pass\ benefit〉|〈curling\ pass\ benefits〉|​curling\ pass\ benefit|​curling\ pass\ benefits|curling\ pass\ benefit​|curling\ pass\ benefits​|⁠curling\ pass\ benefit|⁠curling\ pass\ benefits|curling\ pass\ benefit⁠|curling\ pass\ benefits⁠|﻿curling\ pass\ benefit|﻿curling\ pass\ benefits|curling\ pass\ benefit﻿|curling\ pass\ benefits﻿|great\ curling\ pass\ benefit|great\ curling\ pass\ benefits|great\ curling\ pass\ benefit\ program|discounted\ curling\ pass\ benefit|discounted\ curling\ pass\ benefits|discounted\ curling\ pass\ benefit\ program|employer\-paid\ curling\ pass\ benefit|employer\-paid\ curling\ pass\ benefits|employer\-paid\ curling\ pass\ benefit\ program|company\-paid\ curling\ pass\ benefit|company\-paid\ curling\ pass\ benefits|company\-paid\ curling\ pass\ benefit\ program|exclusive\ curling\ pass\ benefit|exclusive\ curling\ pass\ benefits|exclusive\ curling\ pass\ benefit\ program|premium\ curling\ pass\ benefit|premium\ curling\ pass\ benefits|premium\ curling\ pass\ benefit\ program|curling\ pass\ benefit\ after\ probation|curling\ pass\ benefits\ after\ probation|curling\ pass\ benefit\ for\ part\-time\ employees|curling\ pass\ benefits\ for\ part\-time\ employees|curling\ pass\ benefit\ for\ full\-time\ employees|curling\ pass\ benefits\ for\ full\-time\ employees|curling\ pass\ benefit\?\?|curling\ pass\ benefits\?\?|curling\ pass\ benefits!\?|curling\ pass\ benefit\ for\ customers|curling\ pass\ benefits\ for\ customers|curling\ pass\ benefit\ for\ clients|curling\ pass\ benefits\ for\ clients|curling\ pass\ benefits\ for\ members|curling\ pass\ benefit\ for\ subscribers|curling\ pass\ benefits\ for\ subscribers|curling\ pass\ benefit\ for\ patrons|curling\ pass\ benefits\ for\ patrons|curling\ pass\ benefit\ for\ shoppers|curling\ pass\ benefits\ for\ shoppers|curling\ pass\ benefit\ for\ buyers|curling\ pass\ benefits\ for\ buyers|curling\ pass\ benefit\ for\ users|curling\ pass\ benefits\ for\ users|curling\ pass\ benefit\ studio|curling\ pass\ benefits\ studio|curling\ pass\ benefit\ gymnasium|curling\ pass\ benefits\ gymnasium|curling\ pass\ benefit\ courtyard|curling\ pass\ benefits\ courtyard|curling\ pass\ benefit\ garden|curling\ pass\ benefits\ garden|curling\ pass\ benefit\ rooftop|curling\ pass\ benefits\ rooftop|curling\ pass\ benefit\ clubhouse|curling\ pass\ benefits\ clubhouse|curling\ pass\ benefit\ lodge|curling\ pass\ benefits\ lodge|curling\ pass\ benefit\ resort|curling\ pass\ benefits\ resort|curling\ pass\ benefit\ \$5000|curling\ pass\ benefits\ \$5000|curling\ pass\ benefit\ worth\ \$5000|curling\ pass\ benefits\ worth\ \$5000|curling\ pass\ benefit\ up\ to\ \$5000|curling\ pass\ benefits\ up\ to\ \$5000|curling\ pass\ benefit\ \$925|curling\ pass\ benefits\ \$925|curling\ pass\ benefit\ \$975|curling\ pass\ benefits\ \$975|curling\ pass\ benefit\ per\ annum|curling\ pass\ benefits\ per\ annum|curling\ pass\ benefit\ each\ trimester|curling\ pass\ benefits\ each\ trimester|curling\ pass\ benefit\ per\ trimester|curling\ pass\ benefits\ per\ trimester|curling\ pass\ benefit\ every\ academic\ year|curling\ pass\ benefits\ every\ academic\ year|curling\ pass\ benefit\ each\ academic\ year|curling\ pass\ benefits\ each\ academic\ year|claim\ curling\ pass\ benefit|claim\ curling\ pass\ benefits|redeem\ curling\ pass\ benefit|redeem\ curling\ pass\ benefits|unlock\ curling\ pass\ benefit|unlock\ curling\ pass\ benefits|access\ curling\ pass\ benefit|access\ curling\ pass\ benefits|explore\ curling\ pass\ benefit|explore\ curling\ pass\ benefits|discover\ curling\ pass\ benefit|discover\ curling\ pass\ benefits|curling\ pass\ benefit\ \&\ bonuses|curling\ pass\ benefits\ \&\ bonuses|curling\ pass\ benefit\ \+\ bonuses|curling\ pass\ benefits\ \+\ bonuses|curling\ pass\ benefit\ \&\ offers|curling\ pass\ benefits\ \&\ offers|curling\ pass\ benefit\ \+\ offers|curling\ pass\ benefits\ \+\ offers|curling\ pass\ benefit\ \&\ deals|curling\ pass\ benefits\ \&\ deals|curling\ pass\ benefit\ \+\ deals|curling\ pass\ benefits\ \+\ deals|《curling\ pass\ benefit》|《curling\ pass\ benefits》|「curling\ pass\ benefit」|「curling\ pass\ benefits」|【curling\ pass\ benefit】|【curling\ pass\ benefits】|curling\ pass\ benefit%|curling\ pass\ benefits%)[.!)]?$/.test(x));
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
