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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:punchball\ ticket\ benefit|punchball\ ticket\ benefit\ program|punchball\ ticket\ provided\ benefit|punchball\ ticket\ allowance\ benefit|punchball\ ticket\ stipend\ benefit|punchball\ ticket\ coverage\ benefit|punchball\ ticket\ perk\ benefit\ program|punchball\ ticket\ access\ benefit\ program|punchball\ ticket\ benefit\ provided|employee\ punchball\ ticket\ benefit|punchball\ ticket\ benefits|punchball\ ticket\ benefit\ included|punchball\ ticket\ benefit\ package|includes\ punchball\ ticket\ benefit|free\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\-program|punchball\-ticket\ benefit\-program|punchball\ ticket\ benefit\ plan|punchball\ ticket\ benefit\ offered|punchball\ ticket\ benefits\ program|punchball\ ticket\-benefit|punchball\-ticket\ benefit|punchball\-ticket\-benefit|punchball\ ticket\-benefit\ program|punchball\ ticket\ benefits\ package|employee\ punchball\ ticket\ benefits|punchball\ ticket\ benefits\ included|punchball\-ticket\ benefits|punchball\ ticket\ benefits\ plan|punchball\ ticket\ benefits\ offered|includes\ punchball\ ticket\ benefits|free\ punchball\ ticket\ benefits|a\ punchball\ ticket\ benefit|the\ punchball\ ticket\ benefit|\(punchball\ ticket\ benefit\)|punchball\ ticket\ benefit\?|punchball\ ticket\ benefit:|punchball–ticket\ benefit|a\ punchball\ ticket\ benefits|the\ punchball\ ticket\ benefits|free\ punchball\ ticket\ benefits\ program|free\ punchball\ ticket\ benefit\ program|punchball\ ticket\ benefit\ available|punchball\ ticket\ benefits\ available|our\ punchball\ ticket\ benefit|with\ punchball\ ticket\ benefit|punchball\ ticket–benefit|punchball\ ticket\ benefit\ for\ employees|punchball\ ticket\ benefits\ for\ employees|punchball\ ticket\ benefit\ for\ staff|punchball\ ticket\ benefits\ for\ staff|punchball\ ticket\ benefit\ for\ all\ staff|punchball\ ticket\ benefits\ for\ all\ staff|punchball—ticket\ benefit|punchball\ ticket—benefit|punchball—ticket\ benefits|punchball\ ticket—benefits|punchball–ticket\ benefits|punchball\ ticket–benefits|punchball\ ticket\-benefits|punchball\-ticket\-benefits|punchball\ ticket\-benefits\ program|punchball\-ticket\ benefits\ program|punchball\ ticket\ benefit\ for\ all\ employees|punchball\ ticket\ benefits\ for\ all\ employees|punchball\-ticket\ benefit\ program|punchball\-ticket\ benefit\ plan|punchball\-ticket\ benefits\ plan|punchball\ ticket\ benefit\ programs|punchball\ ticket\ benefits\ programs|punchball\ ticket\ benefits\-program|punchball–ticket\ benefit\ program|punchball—ticket\ benefit\ program|a\ punchball\ ticket\ benefit\ program|the\ punchball\ ticket\ benefit\ program|a\ punchball\ ticket\ benefits\ program|punchball–ticket–benefit|punchball–ticket–benefits|punchball—ticket—benefit|punchball\ ticket\ benefit\ for\ team|punchball\ ticket\ benefits\ for\ team|punchball\ ticket\ benefit\ for\ the\ team|punchball\ ticket\ benefits\ for\ the\ team|including\ punchball\ ticket\ benefit|including\ punchball\ ticket\ benefits|includes\ a\ punchball\ ticket\ benefit|includes\ the\ punchball\ ticket\ benefit|including\ a\ punchball\ ticket\ benefit|including\ the\ punchball\ ticket\ benefit|your\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\ packages|punchball\ ticket\ benefit\ plans|punchball\ ticket\ benefits\ packages|punchball\ ticket\ benefits\ plans|punchball\ ticket\ benefit\ for\ everyone|punchball\ ticket\ benefits\ for\ everyone|punchball\ ticket\ benefit\ for\ members|punchball\ ticket\ benefit\ for\ workers|punchball—ticket—benefits|punchball\ ticket\ benefit\ for\ colleagues|punchball\ ticket\ benefits\ for\ colleagues|punchball\ ticket\ benefit\ for\ teammates|punchball\ ticket\ benefits\ for\ teammates|punchball\ ticket\ benefits\ for\ workers|punchball\ ticket\ benefit\ for\ all\ workers|punchball\ ticket\ benefit\ for\ personnel|punchball\ ticket\ benefits\ for\ personnel|punchball\ ticket\ benefit\ for\ all\ members|punchball\ ticket\ benefit\ program\ for\ employees|punchball\ ticket\ benefits\ program\ for\ employees|punchball\ ticket\ benefit\ plan\ for\ staff|punchball\ ticket\ benefits\ plan\ for\ staff|punchball\ ticket\ benefit\ program\ for\ staff|punchball\ ticket\ benefit\ plan\ for\ employees|punchball\ ticket\ benefits\ program\ for\ staff|punchball\ ticket\ benefits\ plan\ for\ employees|punchball\ ticket\ benefit\ for\ our\ staff|punchball\ ticket\ benefits\ for\ our\ staff|punchball\ ticket\ benefit\ for\ our\ team|punchball\ ticket\ benefits\ for\ our\ team|punchball\ ticket\ benefit\ for\ our\ employees|employee\ punchball\ ticket\ benefit\ program|employee\ punchball\ ticket\ benefits\ program|employee\ punchball\ ticket\ benefit\ plan|employees\ punchball\ ticket\ benefit\ program|staff\ punchball\ ticket\ benefit\ program|monthly\ punchball\ ticket\ benefit|monthly\ punchball\ ticket\ benefits|monthly\ punchball\ ticket\ benefit\ program|monthly\ punchball\ ticket\ benefits\ program|monthly\ punchball\ ticket\ benefit\ plan|monthly\ punchball\ ticket\ benefits\ plan|free\ punchball\ ticket\ benefit\ plan|free\ punchball\ ticket\ benefits\ plan|punchball\ ticket\ benefit\ plan\ provided|punchball\ ticket\ benefits\ plan\ provided|punchball\ ticket\ benefit\ program\ provided|punchball\ ticket\ benefit\ package\ provided|our\ punchball\ ticket\ benefits|punchball\-ticket\ benefit\ for\ staff|punchball\-ticket\ benefits\ for\ staff|punchball\-ticket\ benefit\ for\ employees|punchball\-ticket\ benefit\ for\ team|punchball\-ticket\ benefit\ for\ all\ employees|punchball\-ticket\ benefit\ for\ all\ staff|punchball\ ticket\ benefit\ for\ contractors|punchball\ ticket\ benefits\ for\ contractors|punchball\ ticket\ benefit\ scheme|punchball\ ticket\ benefits\ scheme|a\ punchball\-ticket\-benefit|a\ punchball\-ticket\ benefit|a\ punchball\ ticket\-benefit|the\ punchball\-ticket\-benefit|the\ punchball\-ticket\ benefits|the\ punchball\ ticket\-benefits|the\ punchball\-ticket\-benefits|punchball\-ticket\ benefits\ programs|punchball\-ticket\-benefits\ programs|punchball\ ticket\-benefits\ programs|annual\ punchball\ ticket\ benefit|annual\ punchball\ ticket\ benefits|annual\ punchball\ ticket\ benefit\ program|annual\ punchball\ ticket\ benefit\ plan|punchball\ ticket\ benefit\ for\ interns|punchball\ ticket\ benefits\ for\ interns|punchball\ ticket\ benefit\ program\ for\ interns|generous\ punchball\ ticket\ benefit|generous\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ for\ you|punchball\ ticket\ benefits\ for\ you|with\ a\ punchball\ ticket\ benefit|with\ a\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ program\ for\ team|punchball\ ticket\ benefits\ program\ for\ team|punchball\ ticket\ benefit\ plan\ for\ team|punchball\ ticket\ benefits\ plan\ for\ team|punchball\ ticket\ benefit\ program\ for\ the\ team|punchball\ ticket\ benefit\ plan\ for\ the\ team|punchball\ ticket\ benefit\ program\ for\ our\ team|punchball\ ticket\ benefit\ plan\ for\ our\ team|punchball\ ticket\ benefit\ package\ for\ team|punchball\ ticket\ benefits\ package\ for\ team|punchball\ ticket\ benefit\ programs\ for\ team|punchball\ ticket\ benefit\ plans\ for\ team|punchball\ ticket\ benefit\ for\ new\ hires|punchball\ ticket\ benefits\ for\ new\ hires|punchball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ punchball\ ticket\ benefit|quarterly\ punchball\ ticket\ benefits|quarterly\ punchball\ ticket\ benefit\ program|quarterly\ punchball\ ticket\ benefit\ plan|punchball\ tickets\ benefit|punchball\ tickets\ benefits|punchball\ ticket\ benefit\ monthly|punchball\ ticket\ benefits\ monthly|wellness\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\.\.\.|punchball\ ticket\ benefit\ program\ for\ all\ employees|punchball\ ticket\ benefit\ plan\ for\ all\ staff|punchball\ ticket\ benefit\ package\ for\ employees|punchball\ ticket\ benefit\ program\ for\ contractors|punchball\ ticket\ benefit\ scheme\ for\ employees|punchball\ ticket\ benefit\ for\ all\ team\ members|punchball\ ticket\ benefit\ available\ for\ employees|punchball\ ticket\ benefit\ included\ for\ staff|punchball\ ticket\ benefit\ stipend|punchball\ ticket\ benefit\ of\ \$100|punchball\ ticket\ benefits\ program\ for\ all\ employees|punchball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ punchball\ ticket\ benefit|free\ monthly\ punchball\ ticket\ benefits|monthly\ free\ punchball\ ticket\ benefit|free\ weekly\ punchball\ ticket\ benefit|free\ annual\ punchball\ ticket\ benefit|free\ quarterly\ punchball\ ticket\ benefit|weekly\ punchball\ ticket\ benefit|weekly\ punchball\ ticket\ benefits|daily\ punchball\ ticket\ benefit|daily\ punchball\ ticket\ benefits|generous\ punchball\ ticket\ benefit\ program|generous\ punchball\ ticket\ benefits\ program|generous\ punchball\ ticket\ benefit\ plan|generous\ punchball\ ticket\ benefit\ package|monthly\ punchball\ ticket\ benefit\ package|monthly\ punchball\ ticket\ benefits\ package|annual\ punchball\ ticket\ benefit\ package|quarterly\ punchball\ ticket\ benefit\ package|weekly\ punchball\ ticket\ benefit\ package|monthly\ punchball\ ticket\ stipend\ benefit|punchball\ ticket\ benefit\ entitlement|punchball\ ticket\ benefits\ entitlement|punchball\ ticket\ benefit\ offer|punchball\ ticket\ benefits\ offer|punchball\ ticket\ benefit\ perk|punchball\ ticket\ benefits\ perk|punchball\ ticket\ benefit\ available\ for\ staff|punchball\ ticket\ benefit\ \(included\)|punchball\ ticket\ benefits\ \(included\)|free\ punchball\ ticket\ benefit\ for\ staff|free\ punchball\ ticket\ benefits\ for\ staff|free\ punchball\ ticket\ benefit\ for\ employees|free\ punchball\ ticket\ benefits\ for\ employees|free\ punchball\ ticket\ benefit\ for\ team|free\ punchball\ ticket\ benefit\ for\ all\ staff|free\ punchball\ ticket\ benefit\ for\ our\ staff|free\ punchball\ ticket\ benefit\ for\ our\ team|our\ punchball\ ticket\ benefit\ program|our\ punchball\ ticket\ benefits\ program|our\ punchball\ ticket\ benefit\ plan|our\ punchball\ ticket\ benefits\ plan|our\ punchball\ ticket\ benefit\ package|our\ punchball\ ticket\ benefits\ package|your\ punchball\ ticket\ benefit\ program|your\ punchball\ ticket\ benefit\ plan|punchball\ ticket\ benefit\ for\ remote\ staff|punchball\ ticket\ benefits\ for\ remote\ staff|punchball\ ticket\ benefit\ for\ remote\ employees|punchball\ ticket\ benefits\ for\ remote\ employees|punchball\ ticket\ benefit\ for\ remote\ team|punchball\ ticket\ benefit\ for\ remote\ workers|punchball\ ticket\ benefit\ for\ remote\ team\ members|remote\ punchball\ ticket\ benefit|remote\ punchball\ ticket\ benefits|remote\ punchball\ ticket\ benefit\ program|punchball\ ticket\ benefit\ for\ hybrid\ staff|punchball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\ for\ on\-site\ staff|staff\ punchball\ ticket\ benefit|staff\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ schemes|punchball\ ticket\ benefits\ schemes|punchball\ ticket\ benefit\ of\ \$50|punchball\ ticket\ benefits\ of\ \$50|punchball\ ticket\ benefit\ of\ \$25|punchball\ ticket\ benefit\ of\ \$200|monthly\ free\ punchball\ ticket\ benefits|free\ monthly\ punchball\ ticket\ benefit\ program|with\ punchball\ ticket\ benefits|with\ the\ punchball\ ticket\ benefit|with\ the\ punchball\ ticket\ benefits|our\ punchball\ ticket\ benefit\ for\ staff|our\ punchball\ ticket\ benefits\ for\ staff|our\ punchball\ ticket\ benefit\ for\ employees|our\ punchball\ ticket\ benefit\ for\ team|your\ punchball\ ticket\ benefit\ for\ staff|punchball\ ticket\ benefits\ provided|punchball\ ticket\ benefit\ provided\ for\ staff|weekly\ punchball\ ticket\ benefit\ program|weekly\ punchball\ ticket\ benefits\ program|weekly\ punchball\ ticket\ benefit\ plan|daily\ punchball\ ticket\ benefit\ program|punchball\ ticket\ benefit\ for\ part\-timers|punchball\ ticket\ benefits\ for\ part\-timers|punchball\ ticket\ benefit\ for\ part\-time\ staff|punchball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ punchball\ ticket\ benefit|complimentary\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ for\ vendors|punchball\ ticket\ benefits\ for\ vendors|punchball\ ticket\ benefit\ onsite|punchball\ ticket\ benefits\ onsite|punchball\ ticket\ benefit\ on\-site|punchball\ ticket\ benefit\ for\ seasonal\ staff|punchball\ ticket\ benefits\ for\ seasonal\ staff|punchball\ ticket\ benefit\ for\ temporary\ staff|punchball\ ticket\ benefits\ for\ temporary\ staff|punchball\ ticket\ benefit\ for\ contract\ staff|punchball\ ticket\ benefits\ for\ contract\ staff|punchball\ ticket\ benefits\ for\ on\-site\ staff|punchball\ ticket\ benefits\ for\ on\-site\ employees|punchball\ ticket\ benefits\ for\ hybrid\ staff|punchball\ ticket\ benefits\ for\ hybrid\ employees|punchball\ ticket\ benefit\ for\ hybrid\ team|punchball\ ticket\ benefits\ for\ hybrid\ team|punchball\ ticket\ benefits\ for\ remote\ workers|punchball\ ticket\ benefit\ for\ on\-site\ team|punchball\ ticket\ benefits\ for\ on\-site\ team|punchball\ ticket\ benefit\ for\ on\-site\ workers|punchball\ ticket\ benefits\ for\ on\-site\ workers|punchball\ ticket\ benefit\ included\ for\ everyone|punchball\ ticket\ benefits\ included\ for\ everyone|punchball\ ticket\ benefit\ \(free\)|punchball\ ticket\ benefits\ \(free\)|punchball\ ticket\ benefit\ for\ seasonal\ employees|punchball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ punchball\ ticket\ benefit|temporary\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\ for\ seasonal\ workers|punchball\ ticket\ benefits\ for\ seasonal\ workers|punchball\ ticket\ benefit\ for\ contract\ workers|punchball\ ticket\ benefits\ for\ contract\ workers|punchball\ ticket\ benefit\ for\ hybrid\ workers|punchball\ ticket\ benefits\ for\ hybrid\ workers|punchball\ ticket\ benefits\ for\ all\ workers|punchball\ ticket\ benefit\ options|punchball\ ticket\ benefits\ options|punchball\ ticket\ benefit\ option|punchball\ ticket\ benefit\ for\ volunteers|punchball\ ticket\ benefits\ for\ volunteers|punchball\ ticket\ benefits\?|punchball\ ticket\ benefits:|punchball\ ticket\ benefits\.|punchball\ ticket\ benefits!|punchball\ ticket\ benefits\)|punchball\ ticket\ benefit\ included\ for\ all|employees\ punchball\ ticket\ benefit|employees\ punchball\ ticket\ benefits|a\ punchball\ ticket\ benefit\ for\ employees|a\ punchball\ ticket\ benefit\ for\ staff|the\ punchball\ ticket\ benefit\ for\ employees|the\ punchball\ ticket\ benefit\ for\ staff|punchball\ ticket\ benefit\ for\ the\ whole\ team|punchball\ ticket\ benefits\ for\ the\ whole\ team|punchball\ ticket\ benefit\ for\ everybody|punchball\ ticket\ benefits\ for\ everybody|paid\ punchball\ ticket\ benefit|paid\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ reimbursement|punchball\ ticket\ benefits\ reimbursement|punchball\ ticket\ benefit\ for\ new\ staff|punchball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ punchball\ ticket\ benefit|includes\ generous\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\ for\ new\ employees|punchball\ ticket\ benefits\ for\ new\ employees|punchball\ ticket\ benefit\ for\ all|punchball\ ticket\ benefits\ for\ all|punchball\ ticket\ benefit\ for\ the\ staff|punchball\ ticket\ benefits\ for\ the\ staff|punchball\ ticket\ benefit\ for\ the\ employees|punchball\ ticket\ benefits\ for\ the\ employees|punchball\ ticket\ benefit\ for\ people|punchball\ ticket\ benefits\ for\ people|punchball\ ticket\ benefit\ for\ the\ office|punchball\ ticket\ benefits\ for\ the\ office|offers\ punchball\ ticket\ benefit|offers\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ at\ no\ cost|punchball\ ticket\ benefits\ at\ no\ cost|punchball\ ticket\ benefit\ annually|punchball\ ticket\ benefits\ annually|punchball\ ticket\ benefit\ yearly|punchball\ ticket\ benefits\ yearly|punchball\ ticket\ benefit\ for\ staff\ members|punchball\ ticket\ benefits\ for\ staff\ members|punchball\ ticket\ benefit\ of\ \$75|punchball\ ticket\ benefit\ of\ \$150|punchball\ ticket\ benefit\ of\ \$1000|yearly\ punchball\ ticket\ benefit|yearly\ punchball\ ticket\ benefits|we\ offer\ a\ punchball\ ticket\ benefit|we\ offer\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\ applies|punchball\ ticket\ benefits\ apply|punchball\ ticket\ benefit\ eligibility|punchball\ ticket\ benefits\ eligibility|punchball\ ticket\ benefit\ for\ freelancers|punchball\ ticket\ benefits\ for\ freelancers|punchball\ ticket\ benefit\ for\ gig\ workers|punchball\ ticket\ benefit\ for\ shift\ workers|punchball\ ticket\ benefit\ for\ night\ staff|punchball\ ticket\ benefit\ for\ weekend\ staff|punchball\ ticket\ benefit\ for\ hourly\ staff|punchball\ ticket\ benefit\ for\ managers|punchball\ ticket\ benefit\ for\ directors|punchball\ ticket\ benefit\ for\ drivers|punchball\ ticket\ benefit\ for\ nurses|punchball\ ticket\ benefit\ for\ trainees|punchball\ ticket\ benefit\ for\ part\-time\ workers|punchball\ ticket\ benefits\ for\ part\-time\ workers|punchball\ ticket\ benefit\ for\ full\-time\ workers|punchball\ ticket\ benefits\ for\ full\-time\ workers|punchball\ ticket\ benefit\ for\ our\ contractors|punchball\ ticket\ benefits\ for\ our\ contractors|punchball\ ticket\ benefit\ of\ \$250|punchball\ ticket\ benefit\ of\ \$300|punchball\ ticket\ benefit\ worth\ \$100|punchball\ ticket\ benefit\ worth\ \$500|punchball\ ticket\ benefit\ up\ to\ \$100|punchball\ ticket\ benefits\ up\ to\ \$100|punchball\ ticket\ benefit\ \(monthly\)|punchball\ ticket\ benefits\ \(monthly\)|punchball\ ticket\ benefit\ \(remote\)|punchball\ ticket\ benefit\ \(for\ employees\)|punchball\ ticket\ benefit\ subsidy|punchball\ ticket\ benefit\ discount|punchball\ ticket\ benefit\ voucher|subsidized\ punchball\ ticket\ benefit|subsidized\ punchball\ ticket\ benefits|company\ punchball\ ticket\ benefit|company\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ –\ program|punchball\ ticket\ benefit\ –\ included|punchball\ ticket\ benefit!!|punchball\ ticket\ benefits!!|punchball\ ticket\ benefit!\?|punchball\ ticket\ benefit\ for\ students|punchball\ ticket\ benefits\ for\ students|punchball\ ticket\ benefit\ for\ learners|punchball\ ticket\ benefits\ for\ learners|punchball\ ticket\ benefit\ for\ pupils|punchball\ ticket\ benefit\ for\ teachers|punchball\ ticket\ benefit\ for\ parents|punchball\ ticket\ benefit\ for\ graduates|punchball\ ticket\ benefit\ for\ alumni|punchball\ ticket\ benefit\ for\ a\ student|student\ punchball\ ticket\ benefit|student\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ credit|punchball\ ticket\ benefits\ credit|punchball\ ticket\ benefit\ credits|punchball\ ticket\ benefit\ worth\ \$250|punchball\ ticket\ benefits\ worth\ \$250|punchball\ ticket\ benefit\ worth\ \$50|punchball\ ticket\ benefit\ worth\ \$200|punchball\ ticket\ benefit\ worth\ \$75|punchball\ ticket\ benefit\ worth\ \$150|punchball\ ticket\ benefit\ of\ \$500|punchball\ ticket\ benefits\ of\ \$500|punchball\ ticket\ benefit\ up\ to\ \$250|punchball\ ticket\ benefits\ up\ to\ \$250|punchball\ ticket\ benefit\ allowance|punchball\ ticket\ benefits\ allowance|punchball\ ticket\ benefit\ cashback|punchball\ ticket\ benefit\ rebate|punchball\ ticket\ benefit\ refund|punchball\ ticket\ benefit\-programs|punchball\ ticket\ benefits\-programs|punchball\ ticket\ benefit\-plans|punchball\ ticket\ benefit\-packages|punchball\ ticket\ benefit–program|punchball\ ticket\ benefit–programs|punchball\ ticket\ benefit–plan|punchball\ ticket\ benefit–plans|punchball\ ticket\ benefit–package|punchball\ ticket\ benefit–packages|punchball\ ticket\ benefits–program|punchball\ ticket\ benefits–programs|punchball\ ticket\ benefit—program|punchball\ ticket\ benefit—programs|punchball\ ticket\ benefit—plan|punchball\ ticket\ benefit—package|punchball\ ticket\ benefit\ \(staff\)|punchball\ ticket\ benefits\ \(staff\)|punchball\ ticket\ benefit\ \(employees\)|punchball\ ticket\ benefit\ \(team\)|punchball\ ticket\ benefit\ \(all\ staff\)|punchball\ ticket\ benefit\ \(everyone\)|punchball\ ticket\ benefit\ \(for\ staff\)|no\ punchball\ ticket\ benefit|no\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ policy|punchball\ ticket\ benefits\ policy|punchball\ ticket\ benefit\ policies|punchball\ ticket\ benefits–plan|punchball\ ticket\ benefits–plans|punchball\ ticket\ benefits–package|punchball\ ticket\ benefits–packages|punchball\ ticket\ benefits—program|punchball\ ticket\ benefits—programs|punchball\ ticket\ benefits—plan|punchball\ ticket\ benefits—plans|punchball\ ticket\ benefits—package|punchball\ ticket\ benefits—packages|punchball\ ticket\ benefit—plans|punchball\ ticket\ benefit—packages|punchball\ ticket\ benefit\-perk|punchball\ ticket\ benefit\-perks|punchball\ ticket\ benefits\-perk|punchball\ ticket\ benefit\-scheme|punchball\ ticket\ benefit\-schemes|punchball\ ticket\ benefit\-option|punchball\ ticket\ benefit\-options|punchball\ ticket\ benefit\-policy|punchball\ ticket\ benefit\-policies|punchball\ ticket\ benefit\-entitlement|punchball\ ticket\ benefit\-reimbursement|punchball\ ticket\ benefit\-stipend|punchball\ ticket\ benefit\-allowance|a\ punchball\ ticket\ benefit\ plan|a\ punchball\ ticket\ benefit\ plans|a\ punchball\ ticket\ benefit\ package|a\ punchball\ ticket\ benefit\ packages|a\ punchball\ ticket\ benefits\ plan|a\ punchball\ ticket\ benefits\ package|a\ punchball\ ticket\ benefit\ perk|a\ punchball\ ticket\ benefit\ scheme|a\ punchball\ ticket\ benefit\ policy|the\ punchball\ ticket\ benefit\ plan|the\ punchball\ ticket\ benefit\ package|the\ punchball\ ticket\ benefits\ plan|the\ punchball\ ticket\ benefits\ package|the\ punchball\ ticket\ benefit\ perk|the\ punchball\ ticket\ benefit\ scheme|punchball\ ticket\ benefit\ today|punchball\ ticket\ benefits\ today|punchball\ ticket\ benefit\ now|punchball\ ticket\ benefits\ now|punchball\ ticket\ benefit\ plan\ today|punchball\ ticket\ benefit\ program\ today|punchball\ ticket\ benefit\ of\ \$400|punchball\ ticket\ benefits\ of\ \$400|punchball\ ticket\ benefit\ worth\ \$400|punchball\ ticket\ benefits\ worth\ \$400|punchball\ ticket\ benefit\ up\ to\ \$400|punchball\ ticket\ benefits\ up\ to\ \$400|punchball\ ticket\ benefit\ of\ \$600|punchball\ ticket\ benefits\ of\ \$600|punchball\ ticket\ benefit\ worth\ \$600|punchball\ ticket\ benefits\ worth\ \$600|punchball\ ticket\ benefit\ up\ to\ \$600|punchball\ ticket\ benefits\ up\ to\ \$600|punchball\ ticket\ benefit\ of\ \$800|punchball\ ticket\ benefits\ of\ \$800|punchball\ ticket\ benefit\ worth\ \$800|punchball\ ticket\ benefits\ worth\ \$800|punchball\ ticket\ benefit\ up\ to\ \$800|punchball\ ticket\ benefits\ up\ to\ \$800|punchball\ ticket\ benefit\ for\ dads|punchball\ ticket\ benefits\ for\ dads|punchball\ ticket\ benefit\ for\ fathers|punchball\ ticket\ benefits\ for\ fathers|punchball\ ticket\ benefits\ for\ parents|punchball\ ticket\ benefit\ for\ crew|punchball\ ticket\ benefits\ for\ crew|punchball\ ticket\ benefit\ for\ aides|punchball\ ticket\ benefits\ for\ aides|punchball\ ticket\ benefit\ for\ temps|punchball\ ticket\ benefits\ for\ temps|punchball\ ticket\ benefit\ for\ helpers|punchball\ ticket\ benefits\ for\ helpers|punchball\ ticket\ benefit\ for\ apprentices|punchball\ ticket\ benefits\ for\ apprentices|punchball\ ticket\ benefit\ for\ applicants|punchball\ ticket\ benefits\ for\ applicants|punchball\ ticket\ benefit\ for\ candidates|punchball\ ticket\ benefits\ for\ candidates|punchball\ ticket\ benefit\ for\ executives|punchball\ ticket\ benefits\ for\ executives|punchball\ ticket\ benefit\ bonus|punchball\ ticket\ benefits\ bonus|punchball\ ticket\ benefit\ grant|punchball\ ticket\ benefits\ grant|punchball\ ticket\ benefit\ points|punchball\ ticket\ benefits\ points|punchball\ ticket\ benefit\ reward|punchball\ ticket\ benefits\ reward|punchball\ ticket\ benefit\ coverage|punchball\ ticket\ benefits\ coverage|punchball\ ticket\ benefit\ fund|punchball\ ticket\ benefits\ fund|punchball\ ticket\ benefit\ support|punchball\ ticket\ benefits\ support|additional\ punchball\ ticket\ benefit|additional\ punchball\ ticket\ benefits|extra\ punchball\ ticket\ benefit|extra\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ \$400|punchball\ ticket\ benefits\ \$400|punchball\ ticket\ benefit\ \$600|punchball\ ticket\ benefits\ \$600|punchball\ ticket\ benefit\ \$800|punchball\ ticket\ benefits\ \$800|punchball\ ticket\ benefit\ \$900|punchball\ ticket\ benefits\ \$900|punchball\ ticket\ benefit\ of\ \$900|punchball\ ticket\ benefits\ of\ \$900|punchball\ ticket\ benefit\ worth\ \$900|punchball\ ticket\ benefits\ worth\ \$900|punchball\ ticket\ benefit\ up\ to\ \$900|punchball\ ticket\ benefits\ up\ to\ \$900|punchball\ ticket\ benefit\ for\ moms|punchball\ ticket\ benefits\ for\ moms|punchball\ ticket\ benefit\ for\ mothers|punchball\ ticket\ benefits\ for\ mothers|punchball\ ticket\ benefit\ for\ kids|punchball\ ticket\ benefits\ for\ kids|punchball\ ticket\ benefit\ for\ children|punchball\ ticket\ benefits\ for\ children|punchball\ ticket\ benefit\ for\ seniors|punchball\ ticket\ benefits\ for\ seniors|punchball\ ticket\ benefit\ for\ retirees|punchball\ ticket\ benefits\ for\ retirees|punchball\ ticket\ benefit\ for\ veterans|punchball\ ticket\ benefits\ for\ veterans|punchball\ ticket\ benefit\ for\ spouses|punchball\ ticket\ benefits\ for\ spouses|punchball\ ticket\ benefit\ for\ partners|punchball\ ticket\ benefits\ for\ partners|punchball\ ticket\ benefit\ for\ families|punchball\ ticket\ benefits\ for\ families|punchball\ ticket\ benefit\ for\ dependents|punchball\ ticket\ benefits\ for\ dependents|punchball\ ticket\ benefit\ card|punchball\ ticket\ benefits\ card|punchball\ ticket\ benefit\ pass|punchball\ ticket\ benefits\ pass|punchball\ ticket\ benefit\ access|punchball\ ticket\ benefits\ access|punchball\ ticket\ benefit\ entry|punchball\ ticket\ benefits\ entry|punchball\ ticket\ benefit\ \$1000|punchball\ ticket\ benefits\ \$1000|punchball\ ticket\ benefit\ worth\ \$1000|punchball\ ticket\ benefits\ worth\ \$1000|punchball\ ticket\ benefit\ up\ to\ \$1000|punchball\ ticket\ benefits\ up\ to\ \$1000|punchball\ ticket\ benefit\ \$125|punchball\ ticket\ benefits\ \$125|punchball\ ticket\ benefit\ \$175|punchball\ ticket\ benefits\ \$175|punchball\ ticket\ benefit\ for\ grandparents|punchball\ ticket\ benefits\ for\ grandparents|punchball\ ticket\ benefit\ for\ toddlers|punchball\ ticket\ benefits\ for\ toddlers|punchball\ ticket\ benefit\ for\ infants|punchball\ ticket\ benefits\ for\ infants|punchball\ ticket\ benefit\ for\ babies|punchball\ ticket\ benefits\ for\ babies|punchball\ ticket\ benefit\ for\ teens|punchball\ ticket\ benefits\ for\ teens|punchball\ ticket\ benefit\ for\ teenagers|punchball\ ticket\ benefits\ for\ teenagers|punchball\ ticket\ benefit\ for\ adults|punchball\ ticket\ benefits\ for\ adults|punchball\ ticket\ benefit\ for\ women|punchball\ ticket\ benefits\ for\ women|punchball\ ticket\ benefit\ for\ men|punchball\ ticket\ benefits\ for\ men|punchball\ ticket\ benefit\ for\ girls|punchball\ ticket\ benefits\ for\ girls|punchball\ ticket\ benefit\ for\ boys|punchball\ ticket\ benefits\ for\ boys|punchball\ ticket\ benefit\ ticket|punchball\ ticket\ benefits\ ticket|punchball\ ticket\ benefits\ voucher|punchball\ ticket\ benefit\ membership|punchball\ ticket\ benefits\ membership|punchball\ ticket\ benefit\ subscription|punchball\ ticket\ benefits\ subscription|punchball\ ticket\ benefit\ \$1500|punchball\ ticket\ benefits\ \$1500|punchball\ ticket\ benefit\ worth\ \$1500|punchball\ ticket\ benefits\ worth\ \$1500|punchball\ ticket\ benefit\ up\ to\ \$1500|punchball\ ticket\ benefits\ up\ to\ \$1500|punchball\ ticket\ benefit\ \$225|punchball\ ticket\ benefits\ \$225|punchball\ ticket\ benefit\ \$275|punchball\ ticket\ benefits\ \$275|punchball\ ticket\ benefit\ is\ included|punchball\ ticket\ benefits\ are\ included|punchball\ ticket\ benefit\ is\ provided|punchball\ ticket\ benefits\ are\ provided|punchball\ ticket\ benefit\ \-\ included|punchball\ ticket\ benefits\ \-\ included|punchball\ ticket\ benefit\ \-\ provided|punchball\ ticket\ benefits\ \-\ provided|a\ monthly\ punchball\ ticket\ benefit|a\ monthly\ punchball\ ticket\ benefits|the\ monthly\ punchball\ ticket\ benefit|punchball\ ticket\ benefit\ per\ month|punchball\ ticket\ benefits\ per\ month|punchball\ ticket\ benefit\ per\ year|punchball\ ticket\ benefits\ per\ year|punchball\ ticket\ benefit\ \(worth\ \$100\)|punchball\ ticket\ benefits\ \(worth\ \$100\)|punchball\ ticket\ benefit\ \&\ more|punchball\ ticket\ benefits\ \&\ more|punchball\ ticket\ benefit\ from\ day\ one|punchball\ ticket\ benefits\ from\ day\ one|punchball\ ticket\ benefit\ for\ every\ employee|punchball\ ticket\ benefits\ for\ every\ employee|punchball\ ticket\ benefit\ for\ each\ employee|punchball\ ticket\ benefits\ for\ each\ employee|punchball\ ticket\ benefit\ for\ every\ worker|punchball\ ticket\ benefits\ for\ every\ worker|punchball\ ticket\ benefit\ for\ each\ worker|punchball\ ticket\ benefits\ for\ each\ worker|punchball\ ticket\ benefit\ for\ employee|punchball\ ticket\ benefits\ for\ employee|punchball\ ticket\ benefit\ for\ worker|punchball\ ticket\ benefits\ for\ worker|punchball\ ticket\ benefit\ for\ all\ the\ staff|punchball\ ticket\ benefits\ for\ all\ the\ staff|punchball\ ticket\ benefit\ for\ all\ the\ employees|punchball\ ticket\ benefits\ for\ all\ the\ employees|punchball\ ticket\ benefit\ perks|punchball\ ticket\ benefits\ perks|punchball\ ticket\ benefit\ weekly|punchball\ ticket\ benefits\ weekly|punchball\ ticket\ benefit\ \$700|punchball\ ticket\ benefits\ \$700|punchball\ ticket\ benefit\ \$500|punchball\ ticket\ benefits\ \$500|punchball\ ticket\ benefit\ worth\ \$950|punchball\ ticket\ benefits\ worth\ \$950|punchball\ ticket\ benefit\ worth\ \$700|punchball\ ticket\ benefits\ worth\ \$700|punchball\ ticket\ benefit\ up\ to\ \$700|punchball\ ticket\ benefits\ up\ to\ \$700|punchball\ ticket\ benefit\ for\ sons|punchball\ ticket\ benefits\ for\ sons|punchball\ ticket\ benefit\ for\ daughters|punchball\ ticket\ benefits\ for\ daughters|punchball\ ticket\ benefit\ for\ siblings|punchball\ ticket\ benefits\ for\ siblings|punchball\ ticket\ benefit\ for\ brothers|punchball\ ticket\ benefits\ for\ brothers|punchball\ ticket\ benefit\ for\ sisters|punchball\ ticket\ benefits\ for\ sisters|punchball\ ticket\ benefit\ for\ husbands|punchball\ ticket\ benefits\ for\ husbands|punchball\ ticket\ benefit\ for\ wives|punchball\ ticket\ benefits\ for\ wives|punchball\ ticket\ benefit\ for\ grandchildren|punchball\ ticket\ benefits\ for\ grandchildren|punchball\ ticket\ benefit\ for\ nieces|punchball\ ticket\ benefits\ for\ nieces|punchball\ ticket\ benefit\ for\ nephews|punchball\ ticket\ benefits\ for\ nephews|punchball\ ticket\ benefit\ for\ uncles|punchball\ ticket\ benefits\ for\ uncles|punchball\ ticket\ benefit\ for\ aunts|punchball\ ticket\ benefits\ for\ aunts|punchball\ ticket\ benefit\ for\ cousins|punchball\ ticket\ benefits\ for\ cousins|punchball\ ticket\ benefit\ wallet|punchball\ ticket\ benefits\ wallet|punchball\ ticket\ benefit\ gift|punchball\ ticket\ benefits\ gift|punchball\ ticket\ benefit\ coupon|punchball\ ticket\ benefits\ coupon|punchball\ ticket\ benefit\ deal|punchball\ ticket\ benefits\ deal|punchball\ ticket\ benefit\ credit\ card|punchball\ ticket\ benefits\ credit\ card|punchball\ ticket\ benefit\ gift\ card|punchball\ ticket\ benefits\ gift\ card|punchball\ ticket\ benefit\ \$2000|punchball\ ticket\ benefits\ \$2000|punchball\ ticket\ benefit\ worth\ \$2000|punchball\ ticket\ benefits\ worth\ \$2000|punchball\ ticket\ benefit\ up\ to\ \$2000|punchball\ ticket\ benefits\ up\ to\ \$2000|punchball\ ticket\ benefit\ \$325|punchball\ ticket\ benefits\ \$325|punchball\ ticket\ benefit\ \$375|punchball\ ticket\ benefits\ \$375|punchball\ ticket\ benefit…|punchball\ ticket\ benefits…|punchball\ ticket\ benefit\ …|punchball\ ticket\ benefits\ …|punchball\ ticket\ benefit\-|punchball\ ticket\ benefits\-|punchball\ ticket\ benefit\ \-|punchball\ ticket\ benefits\ \-|punchball\ ticket\ benefit–|punchball\ ticket\ benefits–|punchball\ ticket\ benefit—|punchball\ ticket\ benefits—|punchball\ ticket\ benefit\ wallet\ for\ employees|punchball\ ticket\ benefits\ wallet\ for\ employees|punchball\ ticket\ benefit\ wallet\ for\ staff|punchball\ ticket\ benefits\ wallet\ for\ staff|punchball\ ticket\ benefit\ for\ in\-laws|punchball\ ticket\ benefits\ for\ in\-laws|punchball\ ticket\ benefit\ for\ stepchildren|punchball\ ticket\ benefits\ for\ stepchildren|punchball\ ticket\ benefit\ for\ stepkids|punchball\ ticket\ benefits\ for\ stepkids|punchball\ ticket\ benefit\ for\ foster\ children|punchball\ ticket\ benefits\ for\ foster\ children|punchball\ ticket\ benefit\ for\ adopted\ children|punchball\ ticket\ benefits\ for\ adopted\ children|punchball\ ticket\ benefit\ for\ godchildren|punchball\ ticket\ benefits\ for\ godchildren|punchball\ ticket\ benefit\ for\ grandsons|punchball\ ticket\ benefits\ for\ grandsons|punchball\ ticket\ benefit\ for\ granddaughters|punchball\ ticket\ benefits\ for\ granddaughters|punchball\ ticket\ benefit\ for\ great\-grandchildren|punchball\ ticket\ benefits\ for\ great\-grandchildren|punchball\ ticket\ benefit\ for\ parents\-in\-law|punchball\ ticket\ benefits\ for\ parents\-in\-law|punchball\ ticket\ benefit\ for\ mothers\-in\-law|punchball\ ticket\ benefits\ for\ mothers\-in\-law|punchball\ ticket\ benefit\ for\ fathers\-in\-law|punchball\ ticket\ benefits\ for\ fathers\-in\-law|punchball\ ticket\ benefit\ for\ sisters\-in\-law|punchball\ ticket\ benefits\ for\ sisters\-in\-law|punchball\ ticket\ benefit\ for\ brothers\-in\-law|punchball\ ticket\ benefits\ for\ brothers\-in\-law|punchball\ ticket\ benefit\ check|punchball\ ticket\ benefits\ check|punchball\ ticket\ benefit\ payout|punchball\ ticket\ benefits\ payout|punchball\ ticket\ benefit\ app|punchball\ ticket\ benefits\ app|punchball\ ticket\ benefit\ portal|punchball\ ticket\ benefits\ portal|punchball\ ticket\ benefit\ account|punchball\ ticket\ benefits\ account|punchball\ ticket\ benefit\ balance|punchball\ ticket\ benefits\ balance|punchball\ ticket\ benefit\ \$2500|punchball\ ticket\ benefits\ \$2500|punchball\ ticket\ benefit\ worth\ \$2500|punchball\ ticket\ benefits\ worth\ \$2500|punchball\ ticket\ benefit\ up\ to\ \$2500|punchball\ ticket\ benefits\ up\ to\ \$2500|punchball\ ticket\ benefit\ \$100|punchball\ ticket\ benefits\ \$100|punchball\ ticket\ benefit\ \$425|punchball\ ticket\ benefits\ \$425|punchball\ ticket\ benefit\ \$475|punchball\ ticket\ benefits\ \$475|punchball\ ticket\ benefit\ each\ month|punchball\ ticket\ benefits\ each\ month|punchball\ ticket\ benefit\ every\ month|punchball\ ticket\ benefits\ every\ month|punchball\ ticket\ benefit\ each\ year|punchball\ ticket\ benefits\ each\ year|punchball\ ticket\ benefit\ every\ year|punchball\ ticket\ benefits\ every\ year|punchball\ ticket\ benefit\ each\ week|punchball\ ticket\ benefits\ each\ week|punchball\ ticket\ benefit\ every\ week|punchball\ ticket\ benefits\ every\ week|punchball\ ticket\ benefit\ each\ day|punchball\ ticket\ benefits\ each\ day|punchball\ ticket\ benefit\ every\ day|punchball\ ticket\ benefits\ every\ day|punchball\ ticket\ benefit\ per\ week|punchball\ ticket\ benefits\ per\ week|punchball\ ticket\ benefit\ per\ day|punchball\ ticket\ benefits\ per\ day|punchball\ ticket\ benefit;|punchball\ ticket\ benefits;|punchball\ ticket\ benefit,|punchball\ ticket\ benefits,|punchball\ ticket\ benefit\ check\ for\ employees|punchball\ ticket\ benefits\ check\ for\ employees|punchball\ ticket\ benefit\ account\ for\ staff|punchball\ ticket\ benefits\ account\ for\ staff|free\ punchball\ ticket\ benefits\ for\ all\ staff|free\ punchball\ ticket\ benefit\ for\ all\ employees|free\ punchball\ ticket\ benefits\ for\ all\ employees|free\ punchball\ ticket\ benefits\ for\ team|free\ punchball\ ticket\ benefit\ for\ volunteers|free\ punchball\ ticket\ benefits\ for\ volunteers|free\ punchball\ ticket\ benefit\ for\ workers|free\ punchball\ ticket\ benefits\ for\ workers|free\ punchball\ ticket\ benefit\ for\ everyone|free\ punchball\ ticket\ benefits\ for\ everyone|free\ punchball\ ticket\ benefit\ for\ team\ members|free\ punchball\ ticket\ benefits\ for\ team\ members|free\ punchball\ ticket\ benefit\ for\ colleagues|free\ punchball\ ticket\ benefits\ for\ colleagues|includes\ punchball\ ticket\ benefit\ for\ staff|includes\ punchball\ ticket\ benefits\ for\ staff|includes\ punchball\ ticket\ benefit\ for\ employees|includes\ punchball\ ticket\ benefits\ for\ employees|includes\ punchball\ ticket\ benefit\ for\ all\ staff|includes\ punchball\ ticket\ benefits\ for\ all\ staff|includes\ punchball\ ticket\ benefit\ for\ all\ employees|includes\ punchball\ ticket\ benefits\ for\ all\ employees|includes\ punchball\ ticket\ benefit\ for\ team|includes\ punchball\ ticket\ benefits\ for\ team|includes\ punchball\ ticket\ benefit\ for\ volunteers|includes\ punchball\ ticket\ benefits\ for\ volunteers|includes\ punchball\ ticket\ benefit\ for\ workers|includes\ punchball\ ticket\ benefits\ for\ workers|includes\ punchball\ ticket\ benefit\ for\ everyone|includes\ punchball\ ticket\ benefits\ for\ everyone|includes\ punchball\ ticket\ benefit\ for\ team\ members|includes\ punchball\ ticket\ benefits\ for\ team\ members|includes\ punchball\ ticket\ benefit\ for\ colleagues|includes\ punchball\ ticket\ benefits\ for\ colleagues|with\ punchball\ ticket\ benefit\ for\ staff|with\ punchball\ ticket\ benefits\ for\ staff|with\ punchball\ ticket\ benefit\ for\ employees|with\ punchball\ ticket\ benefits\ for\ employees|with\ punchball\ ticket\ benefit\ for\ all\ staff|with\ punchball\ ticket\ benefits\ for\ all\ staff|with\ punchball\ ticket\ benefit\ for\ all\ employees|with\ punchball\ ticket\ benefits\ for\ all\ employees|with\ punchball\ ticket\ benefit\ for\ team|with\ punchball\ ticket\ benefits\ for\ team|with\ punchball\ ticket\ benefit\ for\ volunteers|with\ punchball\ ticket\ benefits\ for\ volunteers|with\ punchball\ ticket\ benefit\ for\ workers|with\ punchball\ ticket\ benefits\ for\ workers|with\ punchball\ ticket\ benefit\ for\ everyone|with\ punchball\ ticket\ benefits\ for\ everyone|with\ punchball\ ticket\ benefit\ for\ team\ members|with\ punchball\ ticket\ benefits\ for\ team\ members|with\ punchball\ ticket\ benefit\ for\ colleagues|with\ punchball\ ticket\ benefits\ for\ colleagues|our\ punchball\ ticket\ benefits\ for\ employees|our\ punchball\ ticket\ benefit\ for\ all\ staff|our\ punchball\ ticket\ benefits\ for\ all\ staff|our\ punchball\ ticket\ benefit\ for\ all\ employees|our\ punchball\ ticket\ benefits\ for\ all\ employees|our\ punchball\ ticket\ benefits\ for\ team|our\ punchball\ ticket\ benefit\ for\ volunteers|our\ punchball\ ticket\ benefits\ for\ volunteers|our\ punchball\ ticket\ benefit\ for\ workers|our\ punchball\ ticket\ benefits\ for\ workers|our\ punchball\ ticket\ benefit\ for\ everyone|our\ punchball\ ticket\ benefits\ for\ everyone|our\ punchball\ ticket\ benefit\ for\ team\ members|our\ punchball\ ticket\ benefits\ for\ team\ members|our\ punchball\ ticket\ benefit\ for\ colleagues|our\ punchball\ ticket\ benefits\ for\ colleagues|your\ punchball\ ticket\ benefits\ for\ staff|your\ punchball\ ticket\ benefit\ for\ employees|your\ punchball\ ticket\ benefits\ for\ employees|your\ punchball\ ticket\ benefit\ for\ all\ staff|your\ punchball\ ticket\ benefits\ for\ all\ staff|your\ punchball\ ticket\ benefit\ for\ all\ employees|your\ punchball\ ticket\ benefits\ for\ all\ employees|your\ punchball\ ticket\ benefit\ for\ team|your\ punchball\ ticket\ benefits\ for\ team|your\ punchball\ ticket\ benefit\ for\ volunteers|your\ punchball\ ticket\ benefits\ for\ volunteers|your\ punchball\ ticket\ benefit\ for\ workers|your\ punchball\ ticket\ benefits\ for\ workers|your\ punchball\ ticket\ benefit\ for\ everyone|your\ punchball\ ticket\ benefits\ for\ everyone|your\ punchball\ ticket\ benefit\ for\ team\ members|your\ punchball\ ticket\ benefits\ for\ team\ members|your\ punchball\ ticket\ benefit\ for\ colleagues|your\ punchball\ ticket\ benefits\ for\ colleagues|punchball\ ticket\ benefit\ for\ widows|punchball\ ticket\ benefits\ for\ widows|punchball\ ticket\ benefit\ for\ widowers|punchball\ ticket\ benefits\ for\ widowers|punchball\ ticket\ benefit\ for\ orphans|punchball\ ticket\ benefits\ for\ orphans|punchball\ ticket\ benefit\ for\ foster\ parents|punchball\ ticket\ benefits\ for\ foster\ parents|punchball\ ticket\ benefit\ for\ single\ parents|punchball\ ticket\ benefits\ for\ single\ parents|punchball\ ticket\ benefit\ for\ new\ parents|punchball\ ticket\ benefits\ for\ new\ parents|punchball\ ticket\ benefit\ for\ expecting\ mothers|punchball\ ticket\ benefits\ for\ expecting\ mothers|punchball\ ticket\ benefit\ for\ pregnant\ women|punchball\ ticket\ benefits\ for\ pregnant\ women|punchball\ ticket\ benefit\ helpline|punchball\ ticket\ benefits\ helpline|punchball\ ticket\ benefit\ hotline|punchball\ ticket\ benefits\ hotline|punchball\ ticket\ benefit\ center|punchball\ ticket\ benefits\ center|punchball\ ticket\ benefit\ centre|punchball\ ticket\ benefits\ centre|punchball\ ticket\ benefit\ office|punchball\ ticket\ benefits\ office|punchball\ ticket\ benefit\ desk|punchball\ ticket\ benefits\ desk|punchball\ ticket\ benefit\ line|punchball\ ticket\ benefits\ line|punchball\ ticket\ benefit\ \$3000|punchball\ ticket\ benefits\ \$3000|punchball\ ticket\ benefit\ worth\ \$3000|punchball\ ticket\ benefits\ worth\ \$3000|punchball\ ticket\ benefit\ up\ to\ \$3000|punchball\ ticket\ benefits\ up\ to\ \$3000|punchball\ ticket\ benefit\ \$525|punchball\ ticket\ benefits\ \$525|punchball\ ticket\ benefit\ \$575|punchball\ ticket\ benefits\ \$575|punchball\ ticket\ benefit\ twice\ a\ month|punchball\ ticket\ benefits\ twice\ a\ month|punchball\ ticket\ benefit\ twice\ a\ year|punchball\ ticket\ benefits\ twice\ a\ year|punchball\ ticket\ benefit\ once\ a\ month|punchball\ ticket\ benefits\ once\ a\ month|punchball\ ticket\ benefit\ once\ a\ year|punchball\ ticket\ benefits\ once\ a\ year|punchball\ ticket\ benefit\.\.|punchball\ ticket\ benefits\.\.|free\ punchball\-ticket\ benefit|free\ punchball\-ticket\ benefits|includes\ punchball\-ticket\ benefit|includes\ punchball\-ticket\ benefits|with\ punchball\-ticket\ benefit|with\ punchball\-ticket\ benefits|our\ punchball\-ticket\ benefit|our\ punchball\-ticket\ benefits|your\ punchball\-ticket\ benefit|your\ punchball\-ticket\ benefits|a\ punchball\-ticket\ benefits|the\ punchball\-ticket\ benefit|monthly\ punchball\-ticket\ benefit|monthly\ punchball\-ticket\ benefits|annual\ punchball\-ticket\ benefit|annual\ punchball\-ticket\ benefits|generous\ punchball\-ticket\ benefit|generous\ punchball\-ticket\ benefits|paid\ punchball\-ticket\ benefit|paid\ punchball\-ticket\ benefits|punchball\-ticket\ benefits\ for\ employees|punchball\-ticket\ benefits\ for\ all\ staff|punchball\-ticket\ benefits\ for\ all\ employees|punchball\-ticket\ benefits\ for\ team|punchball\-ticket\ benefit\ for\ volunteers|punchball\-ticket\ benefits\ for\ volunteers|punchball\-ticket\ benefit\ for\ workers|punchball\-ticket\ benefits\ for\ workers|punchball\-ticket\ benefit\ for\ everyone|punchball\-ticket\ benefits\ for\ everyone|punchball\-ticket\ benefit\ for\ team\ members|punchball\-ticket\ benefits\ for\ team\ members|punchball\-ticket\ benefit\ for\ colleagues|punchball\-ticket\ benefits\ for\ colleagues|punchball\-ticket\ benefit\ for\ contractors|punchball\-ticket\ benefits\ for\ contractors|punchball\-ticket\ benefit\ for\ interns|punchball\-ticket\ benefits\ for\ interns|punchball\-ticket\ benefit\ package|punchball\-ticket\ benefits\ package|punchball\-ticket\ benefit\ scheme|punchball\-ticket\ benefits\ scheme|punchball\-ticket\ benefit\ policy|punchball\-ticket\ benefits\ policy|punchball\-ticket\ benefit\ perk|punchball\-ticket\ benefits\ perk|punchball\-ticket\ benefit\ options|punchball\-ticket\ benefits\ options|punchball\ ticket\ benefit\ \$3500|punchball\ ticket\ benefits\ \$3500|punchball\ ticket\ benefit\ worth\ \$3500|punchball\ ticket\ benefits\ worth\ \$3500|punchball\ ticket\ benefit\ up\ to\ \$3500|punchball\ ticket\ benefits\ up\ to\ \$3500|punchball\ ticket\ benefit\ \$625|punchball\ ticket\ benefits\ \$625|punchball\ ticket\ benefit\ \$675|punchball\ ticket\ benefits\ \$675|punchball\ ticket\ benefit\ for\ stepparents|punchball\ ticket\ benefits\ for\ stepparents|punchball\ ticket\ benefit\ for\ stepmothers|punchball\ ticket\ benefits\ for\ stepmothers|punchball\ ticket\ benefit\ for\ stepfathers|punchball\ ticket\ benefits\ for\ stepfathers|punchball\ ticket\ benefit\ for\ godparents|punchball\ ticket\ benefits\ for\ godparents|punchball\ ticket\ benefit\ for\ godmothers|punchball\ ticket\ benefits\ for\ godmothers|punchball\ ticket\ benefit\ for\ godfathers|punchball\ ticket\ benefits\ for\ godfathers|punchball\ ticket\ benefit\ for\ boyfriends|punchball\ ticket\ benefits\ for\ boyfriends|punchball\ ticket\ benefit\ for\ girlfriends|punchball\ ticket\ benefits\ for\ girlfriends|punchball\ ticket\ benefit\ marketplace|punchball\ ticket\ benefits\ marketplace|punchball\ ticket\ benefit\ store|punchball\ ticket\ benefits\ store|punchball\ ticket\ benefit\ shop|punchball\ ticket\ benefits\ shop|punchball\ ticket\ benefit\ catalog|punchball\ ticket\ benefits\ catalog|punchball\ ticket\ benefit\ catalogue|punchball\ ticket\ benefits\ catalogue|punchball\ ticket\ benefit\ directory|punchball\ ticket\ benefits\ directory|punchball\ ticket\ benefit\ guide|punchball\ ticket\ benefits\ guide|punchball\ ticket\ benefit\ handbook|punchball\ ticket\ benefits\ handbook|punchball\ ticket\ benefit\ every\ other\ month|punchball\ ticket\ benefits\ every\ other\ month|punchball\ ticket\ benefit\ every\ other\ year|punchball\ ticket\ benefits\ every\ other\ year|punchball\ ticket\ benefit\ every\ other\ week|punchball\ ticket\ benefits\ every\ other\ week|punchball\ ticket\ benefit\ twice\ weekly|punchball\ ticket\ benefits\ twice\ weekly|punchball\ ticket\ benefit\ twice\ monthly|punchball\ ticket\ benefits\ twice\ monthly|punchball\ ticket\ benefit\ twice\ yearly|punchball\ ticket\ benefits\ twice\ yearly|punchball\ ticket\ benefit\ once\ weekly|punchball\ ticket\ benefits\ once\ weekly|punchball\ ticket\ benefits\.\.\.|"punchball\ ticket\ benefit"|"punchball\ ticket\ benefits"|'punchball\ ticket\ benefit'|'punchball\ ticket\ benefits'|“punchball\ ticket\ benefit”|“punchball\ ticket\ benefits”|‘punchball\ ticket\ benefit’|‘punchball\ ticket\ benefits’|\[punchball\ ticket\ benefit\]|\[punchball\ ticket\ benefits\]|\{punchball\ ticket\ benefit\}|\{punchball\ ticket\ benefits\}|«punchball\ ticket\ benefit»|«punchball\ ticket\ benefits»|\(punchball\ ticket\ benefit|\(punchball\ ticket\ benefits|\[punchball\ ticket\ benefit|\[punchball\ ticket\ benefits|punchball​\ ticket\ benefit|punchball​\ ticket\ benefits|punchball\ ticket\ bene​fit|punchball\ ticket\ bene​fits|punchball‌\ ticket\ benefit|punchball‌\ ticket\ benefits|punchball\ ticket\ bene‌fit|punchball\ ticket\ bene‌fits|punchball‍\ ticket\ benefit|punchball‍\ ticket\ benefits|punchball\ ticket\ bene‍fit|punchball\ ticket\ bene‍fits|punchball­\ ticket\ benefit|punchball­\ ticket\ benefits|punchball\ ticket\ bene­fit|punchball\ ticket\ bene­fits|punchball⁠\ ticket\ benefit|punchball⁠\ ticket\ benefits|punchball\ ticket\ bene⁠fit|punchball\ ticket\ bene⁠fits|punchball﻿\ ticket\ benefit|punchball﻿\ ticket\ benefits|punchball\ ticket\ bene﻿fit|punchball\ ticket\ bene﻿fits|punchball\ ticket\ benefit\ \&\ perks|punchball\ ticket\ benefits\ \&\ perks|punchball\ ticket\ benefit\ \+\ perks|punchball\ ticket\ benefits\ \+\ perks|punchball\ ticket\ benefit\ \&\ benefits|punchball\ ticket\ benefits\ \&\ benefits|punchball\ ticket\ benefit\ \+\ benefits|punchball\ ticket\ benefits\ \+\ benefits|punchball\ ticket\ benefit\ \&\ extras|punchball\ ticket\ benefits\ \&\ extras|punchball\ ticket\ benefit\ \+\ extras|punchball\ ticket\ benefits\ \+\ extras|plus\ punchball\ ticket\ benefit|plus\ punchball\ ticket\ benefits|plus\ punchball\ ticket\ benefit\ program|plus\ punchball\ ticket\ benefits\ program|also\ punchball\ ticket\ benefit|also\ punchball\ ticket\ benefits|also\ punchball\ ticket\ benefit\ program|also\ punchball\ ticket\ benefits\ program|our\ punchball\ ticket\ benefit\ scheme|our\ punchball\ ticket\ benefits\ scheme|our\ punchball\ ticket\ benefit\ perk|our\ punchball\ ticket\ benefits\ perk|your\ punchball\ ticket\ benefits\ program|your\ punchball\ ticket\ benefits\ plan|your\ punchball\ ticket\ benefit\ package|your\ punchball\ ticket\ benefits\ package|your\ punchball\ ticket\ benefit\ scheme|your\ punchball\ ticket\ benefits\ scheme|your\ punchball\ ticket\ benefit\ perk|your\ punchball\ ticket\ benefits\ perk|the\ punchball\ ticket\ benefits\ program|the\ punchball\ ticket\ benefits\ scheme|the\ punchball\ ticket\ benefits\ perk|a\ punchball\ ticket\ benefits\ scheme|a\ punchball\ ticket\ benefits\ perk|free\ punchball\ ticket\ benefit\ package|free\ punchball\ ticket\ benefits\ package|free\ punchball\ ticket\ benefit\ scheme|free\ punchball\ ticket\ benefits\ scheme|free\ punchball\ ticket\ benefit\ perk|free\ punchball\ ticket\ benefits\ perk|staff\ punchball\ ticket\ benefits\ program|staff\ punchball\ ticket\ benefit\ plan|staff\ punchball\ ticket\ benefits\ plan|staff\ punchball\ ticket\ benefit\ package|staff\ punchball\ ticket\ benefits\ package|staff\ punchball\ ticket\ benefit\ scheme|staff\ punchball\ ticket\ benefits\ scheme|staff\ punchball\ ticket\ benefit\ perk|staff\ punchball\ ticket\ benefits\ perk|employee\ punchball\ ticket\ benefits\ plan|employee\ punchball\ ticket\ benefit\ package|employee\ punchball\ ticket\ benefits\ package|employee\ punchball\ ticket\ benefit\ scheme|employee\ punchball\ ticket\ benefits\ scheme|employee\ punchball\ ticket\ benefit\ perk|employee\ punchball\ ticket\ benefits\ perk|monthly\ punchball\ ticket\ benefit\ scheme|monthly\ punchball\ ticket\ benefits\ scheme|monthly\ punchball\ ticket\ benefit\ perk|monthly\ punchball\ ticket\ benefits\ perk|annual\ punchball\ ticket\ benefits\ program|annual\ punchball\ ticket\ benefits\ plan|annual\ punchball\ ticket\ benefits\ package|annual\ punchball\ ticket\ benefit\ scheme|annual\ punchball\ ticket\ benefits\ scheme|annual\ punchball\ ticket\ benefit\ perk|annual\ punchball\ ticket\ benefits\ perk|generous\ punchball\ ticket\ benefits\ plan|generous\ punchball\ ticket\ benefits\ package|generous\ punchball\ ticket\ benefit\ scheme|generous\ punchball\ ticket\ benefits\ scheme|generous\ punchball\ ticket\ benefit\ perk|generous\ punchball\ ticket\ benefits\ perk|paid\ punchball\ ticket\ benefit\ program|paid\ punchball\ ticket\ benefits\ program|paid\ punchball\ ticket\ benefit\ plan|paid\ punchball\ ticket\ benefits\ plan|paid\ punchball\ ticket\ benefit\ package|paid\ punchball\ ticket\ benefits\ package|paid\ punchball\ ticket\ benefit\ scheme|paid\ punchball\ ticket\ benefits\ scheme|paid\ punchball\ ticket\ benefit\ perk|paid\ punchball\ ticket\ benefits\ perk|includes\ punchball\ ticket\ benefit\ program|includes\ punchball\ ticket\ benefits\ program|includes\ punchball\ ticket\ benefit\ plan|includes\ punchball\ ticket\ benefits\ plan|includes\ punchball\ ticket\ benefit\ package|includes\ punchball\ ticket\ benefits\ package|includes\ punchball\ ticket\ benefit\ scheme|includes\ punchball\ ticket\ benefits\ scheme|includes\ punchball\ ticket\ benefit\ perk|includes\ punchball\ ticket\ benefits\ perk|with\ punchball\ ticket\ benefit\ program|with\ punchball\ ticket\ benefits\ program|with\ punchball\ ticket\ benefit\ plan|with\ punchball\ ticket\ benefits\ plan|with\ punchball\ ticket\ benefit\ package|with\ punchball\ ticket\ benefits\ package|with\ punchball\ ticket\ benefit\ scheme|with\ punchball\ ticket\ benefits\ scheme|with\ punchball\ ticket\ benefit\ perk|with\ punchball\ ticket\ benefits\ perk|punchball\ ticket\ benefit\ for\ fiances|punchball\ ticket\ benefits\ for\ fiances|punchball\ ticket\ benefit\ for\ fiancees|punchball\ ticket\ benefits\ for\ fiancees|punchball\ ticket\ benefit\ for\ roommates|punchball\ ticket\ benefits\ for\ roommates|punchball\ ticket\ benefit\ for\ housemates|punchball\ ticket\ benefits\ for\ housemates|punchball\ ticket\ benefit\ for\ neighbors|punchball\ ticket\ benefits\ for\ neighbors|punchball\ ticket\ benefit\ for\ neighbours|punchball\ ticket\ benefits\ for\ neighbours|punchball\ ticket\ benefit\ for\ guests|punchball\ ticket\ benefits\ for\ guests|punchball\ ticket\ benefit\ for\ visitors|punchball\ ticket\ benefits\ for\ visitors|punchball\ ticket\ benefit\ lounge|punchball\ ticket\ benefits\ lounge|punchball\ ticket\ benefit\ room|punchball\ ticket\ benefits\ room|punchball\ ticket\ benefit\ space|punchball\ ticket\ benefits\ space|punchball\ ticket\ benefit\ area|punchball\ ticket\ benefits\ area|punchball\ ticket\ benefit\ zone|punchball\ ticket\ benefits\ zone|punchball\ ticket\ benefit\ corner|punchball\ ticket\ benefits\ corner|punchball\ ticket\ benefit\ hub|punchball\ ticket\ benefits\ hub|punchball\ ticket\ benefit\ club|punchball\ ticket\ benefits\ club|punchball\ ticket\ benefit\ \$4000|punchball\ ticket\ benefits\ \$4000|punchball\ ticket\ benefit\ worth\ \$4000|punchball\ ticket\ benefits\ worth\ \$4000|punchball\ ticket\ benefit\ up\ to\ \$4000|punchball\ ticket\ benefits\ up\ to\ \$4000|punchball\ ticket\ benefit\ \$725|punchball\ ticket\ benefits\ \$725|punchball\ ticket\ benefit\ \$775|punchball\ ticket\ benefits\ \$775|punchball\ ticket\ benefit\ every\ fortnight|punchball\ ticket\ benefits\ every\ fortnight|punchball\ ticket\ benefit\ fortnightly|punchball\ ticket\ benefits\ fortnightly|punchball\ ticket\ benefit\ biweekly|punchball\ ticket\ benefits\ biweekly|punchball\ ticket\ benefit\ every\ two\ weeks|punchball\ ticket\ benefits\ every\ two\ weeks|punchball\ ticket\ benefit\ every\ two\ months|punchball\ ticket\ benefits\ every\ two\ months|punchball\ ticket\ benefit\~|punchball\ ticket\ benefits\~|punchball\ ticket\ benefit\*|punchball\ ticket\ benefits\*|punchball\ ticket\ benefit\ for\ landlords|punchball\ ticket\ benefits\ for\ landlords|punchball\ ticket\ benefit\ for\ landladies|punchball\ ticket\ benefits\ for\ landladies|punchball\ ticket\ benefit\ for\ tenants|punchball\ ticket\ benefits\ for\ tenants|punchball\ ticket\ benefit\ for\ renters|punchball\ ticket\ benefits\ for\ renters|punchball\ ticket\ benefit\ for\ homeowners|punchball\ ticket\ benefits\ for\ homeowners|punchball\ ticket\ benefit\ for\ residents|punchball\ ticket\ benefits\ for\ residents|punchball\ ticket\ benefit\ for\ occupants|punchball\ ticket\ benefits\ for\ occupants|punchball\ ticket\ benefit\ for\ dwellers|punchball\ ticket\ benefits\ for\ dwellers|punchball\ ticket\ benefit\ for\ lodgers|punchball\ ticket\ benefits\ for\ lodgers|punchball\ ticket\ benefit\ for\ boarders|punchball\ ticket\ benefits\ for\ boarders|punchball\ ticket\ benefit\ arena|punchball\ ticket\ benefits\ arena|punchball\ ticket\ benefit\ stadium|punchball\ ticket\ benefits\ stadium|punchball\ ticket\ benefit\ venue|punchball\ ticket\ benefits\ venue|punchball\ ticket\ benefit\ campus|punchball\ ticket\ benefits\ campus|punchball\ ticket\ benefit\ facility|punchball\ ticket\ benefits\ facility|punchball\ ticket\ benefit\ complex|punchball\ ticket\ benefits\ complex|punchball\ ticket\ benefit\ pavilion|punchball\ ticket\ benefits\ pavilion|punchball\ ticket\ benefit\ terrace|punchball\ ticket\ benefits\ terrace|punchball\ ticket\ benefit\ balcony|punchball\ ticket\ benefits\ balcony|punchball\ ticket\ benefit\ deck|punchball\ ticket\ benefits\ deck|punchball\ ticket\ benefit\ patio|punchball\ ticket\ benefits\ patio|punchball\ ticket\ benefit\ \$4500|punchball\ ticket\ benefits\ \$4500|punchball\ ticket\ benefit\ worth\ \$4500|punchball\ ticket\ benefits\ worth\ \$4500|punchball\ ticket\ benefit\ up\ to\ \$4500|punchball\ ticket\ benefits\ up\ to\ \$4500|punchball\ ticket\ benefit\ \$825|punchball\ ticket\ benefits\ \$825|punchball\ ticket\ benefit\ \$875|punchball\ ticket\ benefits\ \$875|punchball\ ticket\ benefit\ each\ quarter|punchball\ ticket\ benefits\ each\ quarter|punchball\ ticket\ benefit\ per\ quarter|punchball\ ticket\ benefits\ per\ quarter|punchball\ ticket\ benefit\ every\ semester|punchball\ ticket\ benefits\ every\ semester|punchball\ ticket\ benefit\ each\ semester|punchball\ ticket\ benefits\ each\ semester|punchball\ ticket\ benefit\ per\ semester|punchball\ ticket\ benefits\ per\ semester|punchball\ ticket\ benefit\ every\ trimester|punchball\ ticket\ benefits\ every\ trimester|punchball\ ticket\ benefit\^|punchball\ ticket\ benefits\^|punchball\ ticket\ benefit\#|punchball\ ticket\ benefits\#|punchball\ ticket\ benefit@|punchball\ ticket\ benefits@|•punchball\ ticket\ benefit|•punchball\ ticket\ benefits|\*\ punchball\ ticket\ benefit|\*\ punchball\ ticket\ benefits|>\ punchball\ ticket\ benefit|>\ punchball\ ticket\ benefits|—\ punchball\ ticket\ benefit|—\ punchball\ ticket\ benefits|–\ punchball\ ticket\ benefit|–\ punchball\ ticket\ benefits|enjoy\ punchball\ ticket\ benefit|enjoy\ punchball\ ticket\ benefits|enjoy\ punchball\ ticket\ benefit\ program|enjoy\ punchball\ ticket\ benefits\ program|get\ punchball\ ticket\ benefit|get\ punchball\ ticket\ benefits|get\ punchball\ ticket\ benefit\ program|get\ punchball\ ticket\ benefits\ program|receive\ punchball\ ticket\ benefit|receive\ punchball\ ticket\ benefits|receive\ punchball\ ticket\ benefit\ program|receive\ punchball\ ticket\ benefits\ program|offering\ punchball\ ticket\ benefit|offering\ punchball\ ticket\ benefits|offering\ punchball\ ticket\ benefit\ program|offering\ punchball\ ticket\ benefits\ program|providing\ punchball\ ticket\ benefit|providing\ punchball\ ticket\ benefits|providing\ punchball\ ticket\ benefit\ program|providing\ punchball\ ticket\ benefits\ program|featuring\ punchball\ ticket\ benefit|featuring\ punchball\ ticket\ benefits|featuring\ punchball\ ticket\ benefit\ program|featuring\ punchball\ ticket\ benefits\ program|punchball\ ticket\ benefit\ \&\ rewards|punchball\ ticket\ benefits\ \&\ rewards|punchball\ ticket\ benefit\ \+\ rewards|punchball\ ticket\ benefits\ \+\ rewards|punchball\ ticket\ benefit\ \&\ savings|punchball\ ticket\ benefits\ \&\ savings|punchball\ ticket\ benefit\ \+\ savings|punchball\ ticket\ benefits\ \+\ savings|punchball\ ticket\ benefit\ \&\ discounts|punchball\ ticket\ benefits\ \&\ discounts|punchball\ ticket\ benefit\ \+\ discounts|punchball\ ticket\ benefits\ \+\ discounts|‹punchball\ ticket\ benefit›|‹punchball\ ticket\ benefits›|„punchball\ ticket\ benefit“|„punchball\ ticket\ benefits“|〈punchball\ ticket\ benefit〉|〈punchball\ ticket\ benefits〉|​punchball\ ticket\ benefit|​punchball\ ticket\ benefits|punchball\ ticket\ benefit​|punchball\ ticket\ benefits​|⁠punchball\ ticket\ benefit|⁠punchball\ ticket\ benefits|punchball\ ticket\ benefit⁠|punchball\ ticket\ benefits⁠|﻿punchball\ ticket\ benefit|﻿punchball\ ticket\ benefits|punchball\ ticket\ benefit﻿|punchball\ ticket\ benefits﻿|great\ punchball\ ticket\ benefit|great\ punchball\ ticket\ benefits|great\ punchball\ ticket\ benefit\ program|discounted\ punchball\ ticket\ benefit|discounted\ punchball\ ticket\ benefits|discounted\ punchball\ ticket\ benefit\ program|employer\-paid\ punchball\ ticket\ benefit|employer\-paid\ punchball\ ticket\ benefits|employer\-paid\ punchball\ ticket\ benefit\ program|company\-paid\ punchball\ ticket\ benefit|company\-paid\ punchball\ ticket\ benefits|company\-paid\ punchball\ ticket\ benefit\ program|exclusive\ punchball\ ticket\ benefit|exclusive\ punchball\ ticket\ benefits|exclusive\ punchball\ ticket\ benefit\ program|premium\ punchball\ ticket\ benefit|premium\ punchball\ ticket\ benefits|premium\ punchball\ ticket\ benefit\ program|punchball\ ticket\ benefit\ after\ probation|punchball\ ticket\ benefits\ after\ probation|punchball\ ticket\ benefit\ for\ part\-time\ employees|punchball\ ticket\ benefits\ for\ part\-time\ employees|punchball\ ticket\ benefit\ for\ full\-time\ employees|punchball\ ticket\ benefits\ for\ full\-time\ employees|punchball\ ticket\ benefit\?\?|punchball\ ticket\ benefits\?\?|punchball\ ticket\ benefits!\?|punchball\ ticket\ benefit\ for\ customers|punchball\ ticket\ benefits\ for\ customers|punchball\ ticket\ benefit\ for\ clients|punchball\ ticket\ benefits\ for\ clients|punchball\ ticket\ benefits\ for\ members|punchball\ ticket\ benefit\ for\ subscribers|punchball\ ticket\ benefits\ for\ subscribers|punchball\ ticket\ benefit\ for\ patrons|punchball\ ticket\ benefits\ for\ patrons|punchball\ ticket\ benefit\ for\ shoppers|punchball\ ticket\ benefits\ for\ shoppers|punchball\ ticket\ benefit\ for\ buyers|punchball\ ticket\ benefits\ for\ buyers|punchball\ ticket\ benefit\ for\ users|punchball\ ticket\ benefits\ for\ users|punchball\ ticket\ benefit\ studio|punchball\ ticket\ benefits\ studio|punchball\ ticket\ benefit\ gymnasium|punchball\ ticket\ benefits\ gymnasium|punchball\ ticket\ benefit\ courtyard|punchball\ ticket\ benefits\ courtyard|punchball\ ticket\ benefit\ garden|punchball\ ticket\ benefits\ garden|punchball\ ticket\ benefit\ rooftop|punchball\ ticket\ benefits\ rooftop|punchball\ ticket\ benefit\ clubhouse|punchball\ ticket\ benefits\ clubhouse|punchball\ ticket\ benefit\ lodge|punchball\ ticket\ benefits\ lodge|punchball\ ticket\ benefit\ resort|punchball\ ticket\ benefits\ resort|punchball\ ticket\ benefit\ \$5000|punchball\ ticket\ benefits\ \$5000|punchball\ ticket\ benefit\ worth\ \$5000|punchball\ ticket\ benefits\ worth\ \$5000|punchball\ ticket\ benefit\ up\ to\ \$5000|punchball\ ticket\ benefits\ up\ to\ \$5000|punchball\ ticket\ benefit\ \$925|punchball\ ticket\ benefits\ \$925|punchball\ ticket\ benefit\ \$975|punchball\ ticket\ benefits\ \$975|punchball\ ticket\ benefit\ per\ annum|punchball\ ticket\ benefits\ per\ annum|punchball\ ticket\ benefit\ each\ trimester|punchball\ ticket\ benefits\ each\ trimester|punchball\ ticket\ benefit\ per\ trimester|punchball\ ticket\ benefits\ per\ trimester|punchball\ ticket\ benefit\ every\ academic\ year|punchball\ ticket\ benefits\ every\ academic\ year|punchball\ ticket\ benefit\ each\ academic\ year|punchball\ ticket\ benefits\ each\ academic\ year|claim\ punchball\ ticket\ benefit|claim\ punchball\ ticket\ benefits|redeem\ punchball\ ticket\ benefit|redeem\ punchball\ ticket\ benefits|unlock\ punchball\ ticket\ benefit|unlock\ punchball\ ticket\ benefits|access\ punchball\ ticket\ benefit|access\ punchball\ ticket\ benefits|explore\ punchball\ ticket\ benefit|explore\ punchball\ ticket\ benefits|discover\ punchball\ ticket\ benefit|discover\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ \&\ bonuses|punchball\ ticket\ benefits\ \&\ bonuses|punchball\ ticket\ benefit\ \+\ bonuses|punchball\ ticket\ benefits\ \+\ bonuses|punchball\ ticket\ benefit\ \&\ offers|punchball\ ticket\ benefits\ \&\ offers|punchball\ ticket\ benefit\ \+\ offers|punchball\ ticket\ benefits\ \+\ offers|punchball\ ticket\ benefit\ \&\ deals|punchball\ ticket\ benefits\ \&\ deals|punchball\ ticket\ benefit\ \+\ deals|punchball\ ticket\ benefits\ \+\ deals|《punchball\ ticket\ benefit》|《punchball\ ticket\ benefits》|「punchball\ ticket\ benefit」|「punchball\ ticket\ benefits」|【punchball\ ticket\ benefit】|【punchball\ ticket\ benefits】|punchball\ ticket\ benefit%|punchball\ ticket\ benefits%|amazing\ punchball\ ticket\ benefit|amazing\ punchball\ ticket\ benefits|amazing\ punchball\ ticket\ benefit\ program|wonderful\ punchball\ ticket\ benefit|wonderful\ punchball\ ticket\ benefits|wonderful\ punchball\ ticket\ benefit\ program|outstanding\ punchball\ ticket\ benefit|outstanding\ punchball\ ticket\ benefits|outstanding\ punchball\ ticket\ benefit\ program|exceptional\ punchball\ ticket\ benefit|exceptional\ punchball\ ticket\ benefits|exceptional\ punchball\ ticket\ benefit\ program|special\ punchball\ ticket\ benefit|special\ punchball\ ticket\ benefits|special\ punchball\ ticket\ benefit\ program|unique\ punchball\ ticket\ benefit|unique\ punchball\ ticket\ benefits|unique\ punchball\ ticket\ benefit\ program|\$200\ punchball\ ticket\ benefit|\$200\ punchball\ ticket\ benefits|\$500\ punchball\ ticket\ benefit|\$500\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ up\ to\ \$500|punchball\ ticket\ benefits\ up\ to\ \$500|punchball\ ticket\ benefit\ on\ fridays|punchball\ ticket\ benefits\ on\ fridays|punchball\ ticket\ benefit\ on\ weekends|punchball\ ticket\ benefits\ on\ weekends|punchball\ ticket\ benefit\ every\ friday|punchball\ ticket\ benefit\ each\ friday|punchball\ ticket\ benefit\ for\ athletes|punchball\ ticket\ benefits\ for\ athletes|punchball\ ticket\ benefit\ for\ players|punchball\ ticket\ benefits\ for\ players|punchball\ ticket\ benefit\ for\ coaches|punchball\ ticket\ benefits\ for\ coaches|punchball\ ticket\ benefit\ for\ referees|punchball\ ticket\ benefits\ for\ referees|punchball\ ticket\ benefit\ for\ spectators|punchball\ ticket\ benefits\ for\ spectators|punchball\ ticket\ benefit\ for\ fans|punchball\ ticket\ benefits\ for\ fans|punchball\ ticket\ benefit\ for\ supporters|punchball\ ticket\ benefits\ for\ supporters|punchball\ ticket\ benefit\ field|punchball\ ticket\ benefits\ field|punchball\ ticket\ benefit\ court|punchball\ ticket\ benefits\ court|punchball\ ticket\ benefit\ pitch|punchball\ ticket\ benefits\ pitch|punchball\ ticket\ benefit\ rink|punchball\ ticket\ benefits\ rink|punchball\ ticket\ benefit\ pool|punchball\ ticket\ benefits\ pool|punchball\ ticket\ benefit\ track|punchball\ ticket\ benefits\ track|punchball\ ticket\ benefit\ trail|punchball\ ticket\ benefits\ trail|punchball\ ticket\ benefit\ beach|punchball\ ticket\ benefits\ beach|punchball\ ticket\ benefit\ \$5500|punchball\ ticket\ benefits\ \$5500|punchball\ ticket\ benefit\ worth\ \$5500|punchball\ ticket\ benefits\ worth\ \$5500|punchball\ ticket\ benefit\ up\ to\ \$5500|punchball\ ticket\ benefits\ up\ to\ \$5500|punchball\ ticket\ benefit\ \$1025|punchball\ ticket\ benefits\ \$1025|punchball\ ticket\ benefit\ \$1075|punchball\ ticket\ benefits\ \$1075|punchball\ ticket\ benefit\ each\ season|punchball\ ticket\ benefits\ each\ season|punchball\ ticket\ benefit\ per\ season|punchball\ ticket\ benefits\ per\ season|punchball\ ticket\ benefit\ every\ term|punchball\ ticket\ benefits\ every\ term|punchball\ ticket\ benefit\ each\ term|punchball\ ticket\ benefits\ each\ term|punchball\ ticket\ benefit\ per\ term|punchball\ ticket\ benefits\ per\ term|join\ punchball\ ticket\ benefit|join\ punchball\ ticket\ benefits|try\ punchball\ ticket\ benefit|try\ punchball\ ticket\ benefits|book\ punchball\ ticket\ benefit|book\ punchball\ ticket\ benefits|reserve\ punchball\ ticket\ benefit|reserve\ punchball\ ticket\ benefits|schedule\ punchball\ ticket\ benefit|schedule\ punchball\ ticket\ benefits|attend\ punchball\ ticket\ benefit|attend\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ \&\ prizes|punchball\ ticket\ benefits\ \&\ prizes|punchball\ ticket\ benefit\ \+\ prizes|punchball\ ticket\ benefits\ \+\ prizes|punchball\ ticket\ benefit\ \&\ gifts|punchball\ ticket\ benefits\ \&\ gifts|punchball\ ticket\ benefit\ \+\ gifts|punchball\ ticket\ benefits\ \+\ gifts|punchball\ ticket\ benefit\ \&\ treats|punchball\ ticket\ benefits\ \&\ treats|punchball\ ticket\ benefit\ \+\ treats|punchball\ ticket\ benefits\ \+\ treats|〔punchball\ ticket\ benefit〕|〔punchball\ ticket\ benefits〕|『punchball\ ticket\ benefit』|『punchball\ ticket\ benefits』|punchball\ ticket\ benefit_|punchball\ ticket\ benefits_|punchball\ ticket\ benefit>|punchball\ ticket\ benefits>|our\ weekly\ punchball\ ticket\ benefit|our\ weekly\ punchball\ ticket\ benefits|our\ monthly\ punchball\ ticket\ benefit|our\ monthly\ punchball\ ticket\ benefits|punchball\ ticket\ benefits\ of\ \$75|weekly\ punchball\ ticket\ benefits\ package|punchball\ ticket\ benefit\ for\ casual\ staff|punchball\ ticket\ benefits\ for\ casual\ staff|punchball\ ticket\ benefit\ for\ agency\ staff|punchball\ ticket\ benefits\ for\ agency\ staff|punchball\ ticket\ benefit\ for\ associates|punchball\ ticket\ benefits\ for\ associates|punchball\ ticket\ benefit\ for\ consultants|punchball\ ticket\ benefits\ for\ consultants|punchball\ ticket\ benefit\ for\ bar\ staff|punchball\ ticket\ benefits\ for\ bar\ staff|punchball\ ticket\ benefit\ for\ leadership|punchball\ ticket\ benefits\ for\ leadership|punchball\ ticket\ benefit\ for\ supervisors|punchball\ ticket\ benefits\ for\ supervisors|punchball\ ticket\ benefit\ of\ 200\ dollars|punchball\ ticket\ benefits\ of\ 200\ dollars|punchball\ ticket\ benefit\ for\ employees\ only|punchball\ ticket\ benefits\ for\ employees\ only|punchball\ ticket\ benefit\ up\ to\ \$50|punchball\ ticket\ benefits\ up\ to\ \$50|punchball\ ticket\ benefit\ \$50|punchball\ ticket\ benefits\ \$50|punchball\ ticket\ benefit\ \-\ free|punchball\ ticket\ benefits\ \-\ free|punchball\ ticket\ benefit\ starting\ now|punchball\ ticket\ benefits\ starting\ now|unlimited\ punchball\ ticket\ benefit|unlimited\ punchball\ ticket\ benefits|unlimited\ punchball\ ticket\ benefit\ program|full\ punchball\ ticket\ benefit|full\ punchball\ ticket\ benefits|full\ punchball\ ticket\ benefit\ program|comprehensive\ punchball\ ticket\ benefit|comprehensive\ punchball\ ticket\ benefits|comprehensive\ punchball\ ticket\ benefit\ program|onsite\ punchball\ ticket\ benefit|onsite\ punchball\ ticket\ benefits|onsite\ punchball\ ticket\ benefit\ program|on\-site\ punchball\ ticket\ benefit|on\-site\ punchball\ ticket\ benefits|on\-site\ punchball\ ticket\ benefit\ program|punchball\ ticket\ benefit\ programme|punchball\ ticket\ benefits\ programme|punchball\ ticket\ benefit\ programmes|punchball\ ticket\ benefit\ \(annual\)|punchball\ ticket\ benefits\ \(annual\)|punchball\ ticket\ benefit\ covered|punchball\ ticket\ benefits\ covered|punchball\ ticket\ benefit\ upon\ joining|punchball\ ticket\ benefits\ upon\ joining|punchball\ ticket\ benefit\ on\ joining|punchball\ ticket\ benefit\ when\ you\ join|punchball\ ticket\ benefit\ program:|punchball\ ticket\ benefit\ program\?|punchball\ ticket\ benefits\ program:|\*\*punchball\ ticket\ benefit\ program\*\*|\*punchball\ ticket\ benefit\ program\*|punchball\ ticket\ benefit\ deals|punchball\ ticket\ benefit\ offers|punchball\ ticket\ benefits\ deals|punchball\ ticket\ benefits\ offers|punchball\ ticket\ benefit\ included\?|punchball\ ticket\ benefits\ included\?|punchball\ ticket\ benefit\ guaranteed|punchball\ ticket\ benefits\ guaranteed|punchball\ ticket\ benefit\ on\ us|punchball\ ticket\ benefits\ on\ us|punchball\ ticket\ benefit\ too|punchball\ ticket\ benefits\ too|punchball\ ticket\ benefit\ in\ pay|punchball\ ticket\ benefits\ in\ pay|punchball\ ticket\ benefit\ \(level\ 2\)|punchball\ ticket\ benefits\ \(level\ 2\)|punchball\ ticket\ benefit\ level\ 2|punchball\ ticket\ benefits\ level\ 2|punchball\ ticket\ benefit\ \(level\ 3\)|punchball\ ticket\ benefit\ level\ 3|punchball\ ticket\ benefit\ \(optional\)|punchball\ ticket\ benefits\ \(optional\)|punchball\ ticket\ benefit\ \(voluntary\)|punchball\ ticket\ benefits\ \(voluntary\)|punchball\ ticket\ benefit\ \(elective\)|punchball\ ticket\ benefits\ \(elective\)|punchball\ ticket\ benefit\ \(extra\)|punchball\ ticket\ benefits\ \(extra\)|punchball\ ticket\ benefit\ \(bonus\)|punchball\ ticket\ benefits\ \(bonus\)|punchball\ ticket\ benefit\ \(additional\)|punchball\ ticket\ benefits\ \(additional\)|punchball\ ticket\ benefit\ \(available\)|punchball\ ticket\ benefits\ \(available\)|punchball\ ticket\ benefit\ \(offered\)|punchball\ ticket\ benefits\ \(offered\)|punchball\ ticket\ benefit\ \(provided\)|punchball\ ticket\ benefits\ \(provided\)|punchball\ ticket\ benefit\ \(complimentary\)|punchball\ ticket\ benefits\ \(complimentary\)|punchball\ ticket\ benefit\ \(free\ of\ charge\)|punchball\ ticket\ benefits\ \(free\ of\ charge\)|punchball\ ticket\ benefit\ \(at\ no\ cost\)|punchball\ ticket\ benefits\ \(at\ no\ cost\)|punchball\ ticket\ benefit\ \(where\ applicable\)|punchball\ ticket\ benefits\ \(where\ applicable\)|punchball\ ticket\ benefit\ \(subject\ to\ availability\)|punchball\ ticket\ benefits\ \(subject\ to\ availability\)|punchball\ ticket\ benefit\ \(terms\ apply\)|punchball\ ticket\ benefits\ \(terms\ apply\)|punchball\ ticket\ benefit\ optional|punchball\ ticket\ benefits\ optional|optional\ punchball\ ticket\ benefit|optional\ punchball\ ticket\ benefits|punchball\ ticket\ optional\ benefit|punchball\ ticket\ optional\ benefits|punchball\ ticket\ benefit\ as\ an\ extra|punchball\ ticket\ benefits\ as\ an\ extra|punchball\ ticket\ benefit\ as\ a\ bonus|punchball\ ticket\ benefits\ as\ a\ bonus|punchball\ ticket\ benefit\ where\ applicable|punchball\ ticket\ benefits\ where\ applicable|punchball\ ticket\ benefit\ subject\ to\ availability|punchball\ ticket\ benefits\ subject\ to\ availability|punchball\ ticket\ benefit\ terms\ apply|punchball\ ticket\ benefits\ terms\ apply|punchball\ ticket\ benefit\ at\ no\ extra\ cost|punchball\ ticket\ benefits\ at\ no\ extra\ cost|punchball\ ticket\ benefit\ free\ of\ charge|punchball\ ticket\ benefits\ free\ of\ charge|punchball\ ticket\ benefit\ at\ no\ charge|punchball\ ticket\ benefits\ at\ no\ charge|punchball\ ticket\ benefit\ as\ part\ of\ compensation|punchball\ ticket\ benefits\ as\ part\ of\ compensation|punchball\ ticket\ benefit\ available\ now|punchball\ ticket\ benefits\ available\ now|punchball\ ticket\ benefit\ to\ employees|punchball\ ticket\ benefits\ to\ employees|punchball\ ticket\ benefit\ offering|punchball\ ticket\ benefits\ offering|punchball\ ticket\ benefit\ as\ well|punchball\ ticket\ benefits\ as\ well|punchball\ ticket\ benefit\ daily|punchball\ ticket\ benefits\ daily|punchball\ ticket\ benefit\ at\ work|punchball\ ticket\ benefits\ at\ work|punchball\ ticket\ benefit\ on\ site|punchball\ ticket\ benefits\ on\ site|punchball\ ticket\ benefit\ program\ at\ work|punchball\ ticket\ benefit\ program\ on\ site|punchball\ ticket\ benefit—included|punchball\ ticket\ benefits—included|punchball\ ticket\ benefit\ \&\ program|punchball\ ticket\ benefits\ \&\ program|punchball\ ticket\ benefit\ \(no\ cost\)|punchball\ ticket\ benefits\ \(no\ cost\)|punchball\ ticket\ benefit\ for\ the\ season|punchball\ ticket\ benefits\ for\ the\ season|punchball\ ticket\ benefit\ annual|punchball\ ticket\ benefits\ annual|eligible\ for\ punchball\ ticket\ benefit|eligible\ for\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ eligible|punchball\ ticket\ benefits\ eligible|free\ punchball\ ticket\ benefit\ \(optional\)|free\ punchball\ ticket\ benefits\ \(optional\)|punchball\ ticket\ benefit\ \(perk\)|punchball\ ticket\ benefits\ \(perk\)|punchball\ ticket\ benefit\ \(yearly\)|punchball\ ticket\ benefits\ \(yearly\)|punchball\ ticket\ benefit\ \(seasonal\)|punchball\ ticket\ benefits\ \(seasonal\)|punchball\ ticket\ benefit\ \(unlimited\)|punchball\ ticket\ benefits\ \(unlimited\)|punchball\ ticket\ benefit\ \(for\ all\)|punchball\ ticket\ benefits\ \(for\ all\)|punchball\ ticket\ benefit\ \(season\)|punchball\ ticket\ benefits\ \(season\)|punchball\ ticket\ benefit\ for\ cousin|punchball\ ticket\ benefits\ for\ cousin|punchball\ ticket\ benefit\ for\ son|punchball\ ticket\ benefits\ for\ son|punchball\ ticket\ benefit\ for\ daughter|punchball\ ticket\ benefits\ for\ daughter|punchball\ ticket\ benefit\ for\ brother|punchball\ ticket\ benefits\ for\ brother|punchball\ ticket\ benefit\ for\ sister|punchball\ ticket\ benefits\ for\ sister|punchball\ ticket\ benefit\ for\ husband|punchball\ ticket\ benefits\ for\ husband|punchball\ ticket\ benefit\ for\ wife|punchball\ ticket\ benefits\ for\ wife|punchball\ ticket\ benefit\ for\ niece|punchball\ ticket\ benefits\ for\ niece|punchball\ ticket\ benefit\ for\ nephew|punchball\ ticket\ benefits\ for\ nephew|punchball\ ticket\ benefit\ for\ uncle|punchball\ ticket\ benefits\ for\ uncle|punchball\ ticket\ benefit\ for\ aunt|punchball\ ticket\ benefits\ for\ aunt|punchball\ ticket\ benefit\ for\ grandchild|punchball\ ticket\ benefits\ for\ grandchild|punchball\ ticket\ benefit\ for\ sibling|punchball\ ticket\ benefits\ for\ sibling|punchball\ ticket\ benefit\ for\ parent|punchball\ ticket\ benefits\ for\ parent|punchball\ ticket\ benefit\ for\ mother|punchball\ ticket\ benefits\ for\ mother|punchball\ ticket\ benefit\ for\ father|punchball\ ticket\ benefits\ for\ father|punchball\ ticket\ benefit\ for\ child|punchball\ ticket\ benefits\ for\ child|punchball\ ticket\ benefit\ for\ spouse|punchball\ ticket\ benefits\ for\ spouse|punchball\ ticket\ benefit\ for\ partner|punchball\ ticket\ benefits\ for\ partner|punchball\ ticket\ benefit\ for\ dependent|punchball\ ticket\ benefits\ for\ dependent|punchball\ ticket\ benefit\ for\ retiree|punchball\ ticket\ benefits\ for\ retiree|punchball\ ticket\ benefit\ for\ veteran|punchball\ ticket\ benefits\ for\ veteran|punchball\ ticket\ benefit\ for\ senior|punchball\ ticket\ benefits\ for\ senior|punchball\ ticket\ benefit\ for\ grandparent|punchball\ ticket\ benefits\ for\ grandparent|punchball\ ticket\ benefit\ for\ toddler|punchball\ ticket\ benefits\ for\ toddler|punchball\ ticket\ benefit\ for\ infant|punchball\ ticket\ benefits\ for\ infant|punchball\ ticket\ benefit\ for\ baby|punchball\ ticket\ benefits\ for\ baby|punchball\ ticket\ benefit\ for\ teen|punchball\ ticket\ benefits\ for\ teen|punchball\ ticket\ benefit\ for\ teenager|punchball\ ticket\ benefits\ for\ teenager|punchball\ ticket\ benefit\ for\ adult|punchball\ ticket\ benefits\ for\ adult|punchball\ ticket\ benefit\ for\ woman|punchball\ ticket\ benefits\ for\ woman|punchball\ ticket\ benefit\ for\ man|punchball\ ticket\ benefits\ for\ man|punchball\ ticket\ benefit\ for\ girl|punchball\ ticket\ benefits\ for\ girl|punchball\ ticket\ benefit\ for\ boy|punchball\ ticket\ benefits\ for\ boy|punchball\ ticket\ benefit\ for\ your\ family|punchball\ ticket\ benefits\ for\ your\ family|punchball\ ticket\ benefit\ for\ family|punchball\ ticket\ benefits\ for\ family|punchball\ ticket\ benefit\ for\ your\ friends|punchball\ ticket\ benefits\ for\ your\ friends|punchball\ ticket\ benefit\ program\ included|punchball\ ticket\ benefits\ program\ included|punchball\ ticket\ benefit\ package\ included|punchball\ ticket\ benefits\ package\ included|punchball\ ticket\ benefit\ plan\ included|punchball\ ticket\ benefits\ plan\ included|punchball\ ticket\ benefit\ for\ coworkers|punchball\ ticket\ benefits\ for\ coworkers|punchball\ ticket\ benefit\ for\ co\-workers|punchball\ ticket\ benefits\ for\ co\-workers|punchball\ ticket\ benefit\ for\ coworker|punchball\ ticket\ benefits\ for\ coworker|punchball\ ticket\ benefit\ tomorrow|punchball\ ticket\ benefits\ tomorrow|punchball\ ticket\ benefit\ forever|punchball\ ticket\ benefits\ forever|punchball\ ticket\ benefit\ plus|punchball\ ticket\ benefits\ plus|punchball\ ticket\ benefit\ tonight|punchball\ ticket\ benefits\ tonight|punchball\ ticket\ benefit\ always|punchball\ ticket\ benefits\ always|punchball\ ticket\ benefit\ gym|punchball\ ticket\ benefits\ gym|punchball\ ticket\ benefit\ \(gym\)|punchball\ ticket\ benefits\ \(gym\)|punchball\ ticket\ benefit\ for\ friend|punchball\ ticket\ benefits\ for\ friend|punchball\ ticket\ benefit\ for\ friends|punchball\ ticket\ benefits\ for\ friends|punchball\ ticket\ benefit\ for\ grandma|punchball\ ticket\ benefits\ for\ grandma|punchball\ ticket\ benefit\ for\ grandpa|punchball\ ticket\ benefits\ for\ grandpa|punchball\ ticket\ benefit\ for\ roommate|punchball\ ticket\ benefits\ for\ roommate|punchball\ ticket\ benefit\ for\ boyfriend|punchball\ ticket\ benefits\ for\ boyfriend|punchball\ ticket\ benefit\ for\ girlfriend|punchball\ ticket\ benefits\ for\ girlfriend|punchball\ ticket\ benefit\ of\ \$650|punchball\ ticket\ benefits\ of\ \$650|punchball\ ticket\ benefit\ worth\ \$650|punchball\ ticket\ benefits\ worth\ \$650|punchball\ ticket\ benefit\ up\ to\ \$650|punchball\ ticket\ benefits\ up\ to\ \$650|punchball\ ticket\ benefit\ \$650|punchball\ ticket\ benefits\ \$650|punchball\ ticket\ benefit\ of\ \$750|punchball\ ticket\ benefits\ of\ \$750|punchball\ ticket\ benefit\ worth\ \$750|punchball\ ticket\ benefits\ worth\ \$750|punchball\ ticket\ benefit\ up\ to\ \$750|punchball\ ticket\ benefits\ up\ to\ \$750|punchball\ ticket\ benefit\ \$750|punchball\ ticket\ benefits\ \$750|punchball\ ticket\ benefit\ of\ \$850|punchball\ ticket\ benefits\ of\ \$850|punchball\ ticket\ benefit\ worth\ \$850|punchball\ ticket\ benefits\ worth\ \$850|punchball\ ticket\ benefit\ up\ to\ \$850|punchball\ ticket\ benefits\ up\ to\ \$850|punchball\ ticket\ benefit\ \$850|punchball\ ticket\ benefits\ \$850|punchball\ ticket\ benefit\ \(pool\)|punchball\ ticket\ benefits\ \(pool\)|punchball\ ticket\ benefit\ \(court\)|punchball\ ticket\ benefits\ \(court\)|punchball\ ticket\ benefit\ \(field\)|punchball\ ticket\ benefits\ \(field\)|punchball\ ticket\ benefit\ \(track\)|punchball\ ticket\ benefits\ \(track\)|punchball\ ticket\ benefit\ \(rink\)|punchball\ ticket\ benefits\ \(rink\)|punchball\ ticket\ benefit\ \(studio\)|punchball\ ticket\ benefits\ \(studio\)|punchball\ ticket\ benefit"|punchball\ ticket\ benefits"|punchball\ ticket\ benefit'|punchball\ ticket\ benefits'|punchball\ ticket\ benefit\]|punchball\ ticket\ benefits\]|punchball\ ticket\ benefit\}|punchball\ ticket\ benefits\}|punchball\ ticket\ benefit”|punchball\ ticket\ benefits”|punchball\ ticket\ benefit’|punchball\ ticket\ benefits’|punchball\ ticket\ benefit»|punchball\ ticket\ benefits»|employer\ punchball\ ticket\ benefit|employer\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ paid|punchball\ ticket\ benefits\ paid|punchball\ ticket\ benefit\ quarterly|punchball\ ticket\ benefits\ quarterly|punchball\ ticket\ benefit\ 2x\ a\ month|punchball\ ticket\ benefits\ 2x\ a\ month|punchball\ ticket\ benefit\ 2x\ per\ month|punchball\ ticket\ benefits\ 2x\ per\ month|punchball\ ticket\ benefit\ 2x\ monthly|punchball\ ticket\ benefits\ 2x\ monthly|\-\ punchball\ ticket\ benefit|\-\ punchball\ ticket\ benefits|•\ punchball\ ticket\ benefit|•\ punchball\ ticket\ benefits|·\ punchball\ ticket\ benefit|·\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ —|punchball\ ticket\ benefits\ —|punchball\ ticket\ benefit\ •|punchball\ ticket\ benefits\ •|punchball\ ticket\ benefit\ \(sauna\)|punchball\ ticket\ benefits\ \(sauna\)|punchball\ ticket\ benefit\ \(spa\)|punchball\ ticket\ benefits\ \(spa\)|punchball\ ticket\ benefit\ sauna|punchball\ ticket\ benefits\ sauna|punchball\ ticket\ benefit\ spa|punchball\ ticket\ benefits\ spa|punchball\ ticket\ benefit\ for\ pets|punchball\ ticket\ benefits\ for\ pets|punchball\ ticket\ benefit\ for\ pet|punchball\ ticket\ benefits\ for\ pet|punchball\ ticket\ benefit\ plus\ perks|punchball\ ticket\ benefits\ plus\ perks|punchball\ ticket\ benefit\ plus\ benefits|punchball\ ticket\ benefits\ plus\ benefits|punchball\ ticket\ benefit\ plus\ extras|punchball\ ticket\ benefits\ plus\ extras|punchball\ ticket\ benefit\ plus\ rewards|punchball\ ticket\ benefits\ plus\ rewards|punchball\ ticket\ benefit\ plus\ bonuses|punchball\ ticket\ benefits\ plus\ bonuses|punchball\ ticket\ benefit\ of\ \$450|punchball\ ticket\ benefits\ of\ \$450|punchball\ ticket\ benefit\ worth\ \$450|punchball\ ticket\ benefits\ worth\ \$450|punchball\ ticket\ benefit\ up\ to\ \$450|punchball\ ticket\ benefits\ up\ to\ \$450|punchball\ ticket\ benefit\ \$450|punchball\ ticket\ benefits\ \$450|punchball\ ticket\ benefit\ of\ \$550|punchball\ ticket\ benefits\ of\ \$550|punchball\ ticket\ benefit\ worth\ \$550|punchball\ ticket\ benefits\ worth\ \$550|punchball\ ticket\ benefit\ up\ to\ \$550|punchball\ ticket\ benefits\ up\ to\ \$550|punchball\ ticket\ benefit\ \$550|punchball\ ticket\ benefits\ \$550|punchball\ ticket\ benefit\ of\ \$350|punchball\ ticket\ benefits\ of\ \$350|punchball\ ticket\ benefit\ worth\ \$350|punchball\ ticket\ benefits\ worth\ \$350|punchball\ ticket\ benefit\ up\ to\ \$350|punchball\ ticket\ benefits\ up\ to\ \$350|punchball\ ticket\ benefit\ \$350|punchball\ ticket\ benefits\ \$350|\$350\ punchball\ ticket\ benefit|\$350\ punchball\ ticket\ benefits|up\ to\ \$350\ punchball\ ticket\ benefit|up\ to\ \$350\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ of\ \$1050|punchball\ ticket\ benefits\ of\ \$1050|punchball\ ticket\ benefit\ worth\ \$1050|punchball\ ticket\ benefits\ worth\ \$1050|punchball\ ticket\ benefit\ up\ to\ \$1050|punchball\ ticket\ benefits\ up\ to\ \$1050|punchball\ ticket\ benefit\ \$1050|punchball\ ticket\ benefits\ \$1050|\$1050\ punchball\ ticket\ benefit|\$1050\ punchball\ ticket\ benefits|up\ to\ \$1050\ punchball\ ticket\ benefit|up\ to\ \$1050\ punchball\ ticket\ benefits|punchball\ ticket\ benefit\ for\ dogs|punchball\ ticket\ benefits\ for\ dogs|punchball\ ticket\ benefit\ for\ cats|punchball\ ticket\ benefits\ for\ cats|punchball\ ticket\ benefit\ for\ pet\ owners|punchball\ ticket\ benefits\ for\ pet\ owners|punchball\ ticket\ benefit\ \(dogs\)|punchball\ ticket\ benefits\ \(dogs\)|punchball\ ticket\ benefit\ \(cats\)|punchball\ ticket\ benefits\ \(cats\)|punchball\ ticket\ benefit\ 3x\ a\ month|punchball\ ticket\ benefits\ 3x\ a\ month|punchball\ ticket\ benefit\ 3x\ per\ month|punchball\ ticket\ benefits\ 3x\ per\ month|punchball\ ticket\ benefit\ 3x\ monthly|punchball\ ticket\ benefits\ 3x\ monthly|punchball\ ticket\ benefit\ twice\ per\ month|punchball\ ticket\ benefits\ twice\ per\ month|punchball\ ticket\ benefit\ once\ per\ month|punchball\ ticket\ benefits\ once\ per\ month|punchball\ ticket\ benefit\ for\ teams|punchball\ ticket\ benefits\ for\ teams|punchball\ ticket\ benefit\ for\ the\ teams|punchball\ ticket\ benefits\ for\ the\ teams|punchball\ ticket\ benefit\ payment|punchball\ ticket\ benefits\ payment|punchball\ ticket\ benefit\ payments|punchball\ ticket\ benefits\ payments|punchball\ ticket\ benefit\ contribution|punchball\ ticket\ benefits\ contribution|punchball\ ticket\ benefit\ contributions|punchball\ ticket\ benefits\ contributions|punchball\ ticket\ benefit\ program\ \$400|punchball\ ticket\ benefits\ program\ \$400|punchball\ ticket\ benefit\ package\ \$400|punchball\ ticket\ benefits\ package\ \$400|punchball\ ticket\ benefit\ plan\ \$400|punchball\ ticket\ benefits\ plan\ \$400|punchball\ ticket\ benefit\ program\ worth\ \$400|punchball\ ticket\ benefits\ program\ worth\ \$400|punchball\ ticket\ benefit\ package\ worth\ \$400|punchball\ ticket\ benefits\ package\ worth\ \$400|free\ punchball\ ticket\ benefit\ \$400|free\ punchball\ ticket\ benefits\ \$400|punchball\ ticket\ benefit\ for\ staff\?|punchball\ ticket\ benefits\ for\ staff\?|punchball\ ticket\ benefit\ for\ employees\?|punchball\ ticket\ benefits\ for\ employees\?|punchball\ ticket\ benefit\ for\ staff:|punchball\ ticket\ benefits\ for\ staff:|punchball\ ticket\ benefit\ for\ employees:|punchball\ ticket\ benefits\ for\ employees:|punchball\ ticket\ benefit\ for\ team\?|punchball\ ticket\ benefits\ for\ team\?|punchball\ ticket\ benefit\ for\ teams\?|punchball\ ticket\ benefits\ for\ teams\?|punchball\ ticket\ benefits\ for\ directors|punchball\ ticket\ benefits\ on\ joining|the\ punchball\ ticket\ benefits\ for\ employees|punchball\ ticket\ benefits\ package\ provided|punchball\ ticket\ benefits\ for\ gig\ workers|punchball\ ticket\ benefits\ worth\ \$200|punchball\ ticket\ benefits\ program\ on\ site|punchball\ ticket\ benefit\ \$250|punchball\ ticket\ benefit\ for\ ferrets|punchball\ ticket\ benefits\ for\ ferrets|punchball\ ticket\ benefit\ administration|punchball\ ticket\ benefits\ administration|punchball\ ticket\ benefit\ provided\ monthly|punchball\ ticket\ benefits\ provided\ monthly|punchball\ ticket\ benefits\ for\ nurses|punchball\ ticket\ benefits\ for\ drivers|punchball\ ticket\ benefit\ for\ all\ nurses|punchball\ ticket\ benefits\ for\ all\ nurses|punchball\ ticket\ benefit\ of\ \$12345|punchball\ ticket\ benefits\ of\ \$12345|punchball\ ticket\ benefit\ worth\ \$12345|punchball\ ticket\ benefits\ worth\ \$12345|punchball\ ticket\ benefit\ up\ to\ \$12345|punchball\ ticket\ benefits\ up\ to\ \$12345|punchball\ ticket\ benefit\ \$12345|punchball\ ticket\ benefits\ \$12345|\$12345\ punchball\ ticket\ benefit|\$12345\ punchball\ ticket\ benefits|up\ to\ \$12345\ punchball\ ticket\ benefit|up\ to\ \$12345\ punchball\ ticket\ benefits|a\ punchball\-ticket\-benefits|a\ punchball\-ticket\-benefit\ program|a\ punchball\-ticket\-benefits\ program|a\ punchball\-ticket\-benefit\ plan|a\ punchball\-ticket\-benefits\ plan|a\ punchball\-ticket\-benefit\ package|a\ punchball\-ticket\-benefits\ package|the\ punchball\-ticket\-benefit\ program|the\ punchball\-ticket\-benefits\ program|the\ punchball\-ticket\-benefit\ plan|the\ punchball\-ticket\-benefits\ plan|the\ punchball\-ticket\-benefit\ package|the\ punchball\-ticket\-benefits\ package|complimentary\ punchball\ ticket\ benefit\ for\ volunteers|complimentary\ punchball\ ticket\ benefits\ for\ volunteers|complimentary\ punchball\ ticket\ benefit\ for\ dependents|complimentary\ punchball\ ticket\ benefits\ for\ dependents|complimentary\ punchball\ ticket\ benefit\ for\ staff|complimentary\ punchball\ ticket\ benefits\ for\ staff|complimentary\ punchball\ ticket\ benefit\ for\ employees|complimentary\ punchball\ ticket\ benefits\ for\ employees|complimentary\ punchball\-ticket\-benefit|complimentary\ punchball\-ticket\-benefits|yearly\ punchball\ ticket\ benefit\ for\ volunteers|yearly\ punchball\ ticket\ benefits\ for\ volunteers|yearly\ punchball\ ticket\ benefit\ for\ dependents|yearly\ punchball\ ticket\ benefits\ for\ dependents|yearly\ punchball\ ticket\ benefit\ for\ staff|yearly\ punchball\ ticket\ benefits\ for\ staff|yearly\ punchball\ ticket\ benefit\ for\ employees|yearly\ punchball\ ticket\ benefits\ for\ employees|yearly\ punchball\-ticket\-benefit|yearly\ punchball\-ticket\-benefits|punchball\ ticket\ benefit\ for\ all\ volunteers|punchball\ ticket\ benefits\ for\ all\ volunteers|punchball\ ticket\ benefit\ for\ all\ dependents|punchball\ ticket\ benefits\ for\ all\ dependents|punchball\ ticket\ benefit\ program\ for\ volunteers|punchball\ ticket\ benefits\ program\ for\ volunteers|punchball\ ticket\ benefit\ program\ for\ dependents|punchball\ ticket\ benefits\ program\ for\ dependents|punchball\ ticket\ benefit\ plan\ for\ volunteers|punchball\ ticket\ benefits\ plan\ for\ volunteers|punchball\ ticket\ benefit\ plan\ for\ dependents|punchball\ ticket\ benefits\ plan\ for\ dependents|the\ punchball\ ticket\-benefit|free\ punchball\-ticket\-benefit|free\ punchball\-ticket\-benefits|monthly\ punchball\-ticket\-benefit|monthly\ punchball\-ticket\-benefits|our\ punchball\-ticket\-benefit|our\ punchball\-ticket\-benefits|your\ punchball\-ticket\-benefit|your\ punchball\-ticket\-benefits|with\ punchball\-ticket\-benefit|with\ punchball\-ticket\-benefits|includes\ punchball\-ticket\-benefit|includes\ punchball\-ticket\-benefits|includes\ a\ punchball\-ticket\-benefit|includes\ a\ punchball\-ticket\-benefits|includes\ the\ punchball\-ticket\-benefit|includes\ the\ punchball\-ticket\-benefits|with\ a\ punchball\-ticket\-benefit|with\ a\ punchball\-ticket\-benefits|with\ the\ punchball\-ticket\-benefit|with\ the\ punchball\-ticket\-benefits|free\ punchball\ ticket\-benefit|free\ punchball\ ticket\-benefits|monthly\ punchball\ ticket\-benefit|monthly\ punchball\ ticket\-benefits|our\ punchball\ ticket\-benefit|our\ punchball\ ticket\-benefits|punchball\-ticket\-benefit\ program|punchball\-ticket\-benefits\ program|free\ punchball\-ticket\-benefit\ program|monthly\ punchball\-ticket\-benefit\ program|punchball\-ticket\-benefit\ plan|punchball\-ticket\-benefits\ plan|free\ punchball\-ticket\-benefit\ plan|monthly\ punchball\-ticket\-benefit\ plan|punchball\-ticket\-benefit\ package|punchball\-ticket\-benefits\ package|free\ punchball\-ticket\-benefit\ package|monthly\ punchball\-ticket\-benefit\ package|\(punchball\-ticket\-benefit\)|\(punchball\-ticket\-benefits\)|\(punchball\ ticket\ benefits\)|\(punchball\-ticket\ benefit\)|\(punchball\-ticket\ benefits\)|punchball\-ticket\-benefit\.\.\.|punchball\-ticket\-benefits\.\.\.|excellent\ punchball\ ticket\ benefit|excellent\ punchball\ ticket\ benefits|excellent\ punchball\-ticket\-benefit|excellent\ punchball\-ticket\-benefits|generous\ punchball\-ticket\-benefit|generous\ punchball\-ticket\-benefits|a\ generous\ punchball\ ticket\ benefit|a\ generous\ punchball\ ticket\ benefits|a\ generous\ punchball\-ticket\-benefit|a\ generous\ punchball\-ticket\-benefits|the\ generous\ punchball\ ticket\ benefit|the\ generous\ punchball\ ticket\ benefits|the\ generous\ punchball\-ticket\-benefit|the\ generous\ punchball\-ticket\-benefits|great\ punchball\-ticket\-benefit|great\ punchball\-ticket\-benefits|fantastic\ punchball\ ticket\ benefit|fantastic\ punchball\ ticket\ benefits|fantastic\ punchball\-ticket\-benefit|fantastic\ punchball\-ticket\-benefits|amazing\ punchball\-ticket\-benefit|amazing\ punchball\-ticket\-benefits|superb\ punchball\ ticket\ benefit|superb\ punchball\ ticket\ benefits|superb\ punchball\-ticket\-benefit|superb\ punchball\-ticket\-benefits|outstanding\ punchball\-ticket\-benefit|outstanding\ punchball\-ticket\-benefits|incredible\ punchball\ ticket\ benefit|incredible\ punchball\ ticket\ benefits|incredible\ punchball\-ticket\-benefit|incredible\ punchball\-ticket\-benefits|punchball\ ticket\ benefit\ provided\ to\ staff|punchball\ ticket\ benefits\ provided\ to\ staff|punchball\ ticket\ benefit\ provided\ to\ employees|punchball\ ticket\ benefits\ provided\ to\ employees|punchball\ ticket\ benefit\ provided\ to\ all\ staff|punchball\ ticket\ benefits\ provided\ to\ all\ staff|punchball\ ticket\ benefit\ provided\ to\ all\ employees|punchball\ ticket\ benefits\ provided\ to\ all\ employees|punchball\ ticket\ benefit\ on\ offer|punchball\ ticket\ benefits\ on\ offer|punchball\ ticket\ benefit\ after\ 30\ days|punchball\ ticket\ benefits\ after\ 30\ days|punchball\ ticket\ benefit\ after\ 60\ days|punchball\ ticket\ benefits\ after\ 60\ days|punchball\ ticket\ benefit\ after\ 90\ days|punchball\ ticket\ benefits\ after\ 90\ days|punchball\ ticket\ benefit\ after\ 3\ months|punchball\ ticket\ benefits\ after\ 3\ months|punchball\ ticket\ benefit\ after\ six\ months|punchball\ ticket\ benefits\ after\ six\ months|punchball\ ticket\ benefits\ worth\ \$500|punchball\ ticket\ benefits\ worth\ \$100|punchball\ ticket\ benefit\ valued\ at\ \$500|punchball\ ticket\ benefits\ valued\ at\ \$500|punchball\ ticket\ benefit\ worth\ 500|punchball\ ticket\ benefits\ worth\ 500|punchball\ ticket\ benefit\ worth\ 500\ dollars|punchball\ ticket\ benefits\ worth\ 500\ dollars|a\ punchball\ ticket\ benefit\ on\ offer|the\ punchball\ ticket\ benefit\ on\ offer|punchball﻿ticket﻿benefit|punchball﻿ticket﻿benefits|punchball\ ticket﻿benefit|punchball\ ticket﻿benefits|punchball﻿ticket\ benefit)[.!)]?$/.test(x));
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
