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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\ program|vigoro\ allowance\ provided\ benefit|vigoro\ allowance\ allowance\ benefit|vigoro\ allowance\ stipend\ benefit|vigoro\ allowance\ coverage\ benefit|vigoro\ allowance\ perk\ benefit\ program|vigoro\ allowance\ access\ benefit\ program|vigoro\ allowance\ benefit\ provided|employee\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ included|vigoro\ allowance\ benefit\ package|includes\ vigoro\ allowance\ benefit|free\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\-program|vigoro\-allowance\ benefit\-program|vigoro\ allowance\ benefit\ plan|vigoro\ allowance\ benefit\ offered|vigoro\ allowance\ benefits\ program|vigoro\ allowance\-benefit|vigoro\-allowance\ benefit|vigoro\-allowance\-benefit|vigoro\ allowance\-benefit\ program|vigoro\ allowance\ benefits\ package|employee\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefits\ included|vigoro\-allowance\ benefits|vigoro\ allowance\ benefits\ plan|vigoro\ allowance\ benefits\ offered|includes\ vigoro\ allowance\ benefits|free\ vigoro\ allowance\ benefits|a\ vigoro\ allowance\ benefit|the\ vigoro\ allowance\ benefit|\(vigoro\ allowance\ benefit\)|vigoro\ allowance\ benefit\?|vigoro\ allowance\ benefit:|vigoro–allowance\ benefit|a\ vigoro\ allowance\ benefits|the\ vigoro\ allowance\ benefits|free\ vigoro\ allowance\ benefits\ program|free\ vigoro\ allowance\ benefit\ program|vigoro\ allowance\ benefit\ available|vigoro\ allowance\ benefits\ available|our\ vigoro\ allowance\ benefit|with\ vigoro\ allowance\ benefit|vigoro\ allowance–benefit|vigoro\ allowance\ benefit\ for\ employees|vigoro\ allowance\ benefits\ for\ employees|vigoro\ allowance\ benefit\ for\ staff|vigoro\ allowance\ benefits\ for\ staff|vigoro\ allowance\ benefit\ for\ all\ staff|vigoro\ allowance\ benefits\ for\ all\ staff|vigoro—allowance\ benefit|vigoro\ allowance—benefit|vigoro—allowance\ benefits|vigoro\ allowance—benefits|vigoro–allowance\ benefits|vigoro\ allowance–benefits|vigoro\ allowance\-benefits|vigoro\-allowance\-benefits|vigoro\ allowance\-benefits\ program|vigoro\-allowance\ benefits\ program|vigoro\ allowance\ benefit\ for\ all\ employees|vigoro\ allowance\ benefits\ for\ all\ employees|vigoro\-allowance\ benefit\ program|vigoro\-allowance\ benefit\ plan|vigoro\-allowance\ benefits\ plan|vigoro\ allowance\ benefit\ programs|vigoro\ allowance\ benefits\ programs|vigoro\ allowance\ benefits\-program|vigoro–allowance\ benefit\ program|vigoro—allowance\ benefit\ program|a\ vigoro\ allowance\ benefit\ program|the\ vigoro\ allowance\ benefit\ program|a\ vigoro\ allowance\ benefits\ program|vigoro–allowance–benefit|vigoro–allowance–benefits|vigoro—allowance—benefit|vigoro\ allowance\ benefit\ for\ team|vigoro\ allowance\ benefits\ for\ team|vigoro\ allowance\ benefit\ for\ the\ team|vigoro\ allowance\ benefits\ for\ the\ team|including\ vigoro\ allowance\ benefit|including\ vigoro\ allowance\ benefits|includes\ a\ vigoro\ allowance\ benefit|includes\ the\ vigoro\ allowance\ benefit|including\ a\ vigoro\ allowance\ benefit|including\ the\ vigoro\ allowance\ benefit|your\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\ packages|vigoro\ allowance\ benefit\ plans|vigoro\ allowance\ benefits\ packages|vigoro\ allowance\ benefits\ plans|vigoro\ allowance\ benefit\ for\ everyone|vigoro\ allowance\ benefits\ for\ everyone|vigoro\ allowance\ benefit\ for\ members|vigoro\ allowance\ benefit\ for\ workers|vigoro—allowance—benefits|vigoro\ allowance\ benefit\ for\ colleagues|vigoro\ allowance\ benefits\ for\ colleagues|vigoro\ allowance\ benefit\ for\ teammates|vigoro\ allowance\ benefits\ for\ teammates|vigoro\ allowance\ benefits\ for\ workers|vigoro\ allowance\ benefit\ for\ all\ workers|vigoro\ allowance\ benefit\ for\ personnel|vigoro\ allowance\ benefits\ for\ personnel|vigoro\ allowance\ benefit\ for\ all\ members|vigoro\ allowance\ benefit\ program\ for\ employees|vigoro\ allowance\ benefits\ program\ for\ employees|vigoro\ allowance\ benefit\ plan\ for\ staff|vigoro\ allowance\ benefits\ plan\ for\ staff|vigoro\ allowance\ benefit\ program\ for\ staff|vigoro\ allowance\ benefit\ plan\ for\ employees|vigoro\ allowance\ benefits\ program\ for\ staff|vigoro\ allowance\ benefits\ plan\ for\ employees|vigoro\ allowance\ benefit\ for\ our\ staff|vigoro\ allowance\ benefits\ for\ our\ staff|vigoro\ allowance\ benefit\ for\ our\ team|vigoro\ allowance\ benefits\ for\ our\ team|vigoro\ allowance\ benefit\ for\ our\ employees|employee\ vigoro\ allowance\ benefit\ program|employee\ vigoro\ allowance\ benefits\ program|employee\ vigoro\ allowance\ benefit\ plan|employees\ vigoro\ allowance\ benefit\ program|staff\ vigoro\ allowance\ benefit\ program|monthly\ vigoro\ allowance\ benefit|monthly\ vigoro\ allowance\ benefits|monthly\ vigoro\ allowance\ benefit\ program|monthly\ vigoro\ allowance\ benefits\ program|monthly\ vigoro\ allowance\ benefit\ plan|monthly\ vigoro\ allowance\ benefits\ plan|free\ vigoro\ allowance\ benefit\ plan|free\ vigoro\ allowance\ benefits\ plan|vigoro\ allowance\ benefit\ plan\ provided|vigoro\ allowance\ benefits\ plan\ provided|vigoro\ allowance\ benefit\ program\ provided|vigoro\ allowance\ benefit\ package\ provided|our\ vigoro\ allowance\ benefits|vigoro\-allowance\ benefit\ for\ staff|vigoro\-allowance\ benefits\ for\ staff|vigoro\-allowance\ benefit\ for\ employees|vigoro\-allowance\ benefit\ for\ team|vigoro\-allowance\ benefit\ for\ all\ employees|vigoro\-allowance\ benefit\ for\ all\ staff|vigoro\ allowance\ benefit\ for\ contractors|vigoro\ allowance\ benefits\ for\ contractors|vigoro\ allowance\ benefit\ scheme|vigoro\ allowance\ benefits\ scheme|a\ vigoro\-allowance\-benefit|a\ vigoro\-allowance\ benefit|a\ vigoro\ allowance\-benefit|the\ vigoro\-allowance\-benefit|the\ vigoro\-allowance\ benefits|the\ vigoro\ allowance\-benefits|the\ vigoro\-allowance\-benefits|vigoro\-allowance\ benefits\ programs|vigoro\-allowance\-benefits\ programs|vigoro\ allowance\-benefits\ programs|annual\ vigoro\ allowance\ benefit|annual\ vigoro\ allowance\ benefits|annual\ vigoro\ allowance\ benefit\ program|annual\ vigoro\ allowance\ benefit\ plan|vigoro\ allowance\ benefit\ for\ interns|vigoro\ allowance\ benefits\ for\ interns|vigoro\ allowance\ benefit\ program\ for\ interns|generous\ vigoro\ allowance\ benefit|generous\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ for\ you|vigoro\ allowance\ benefits\ for\ you|with\ a\ vigoro\ allowance\ benefit|with\ a\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ program\ for\ team|vigoro\ allowance\ benefits\ program\ for\ team|vigoro\ allowance\ benefit\ plan\ for\ team|vigoro\ allowance\ benefits\ plan\ for\ team|vigoro\ allowance\ benefit\ program\ for\ the\ team|vigoro\ allowance\ benefit\ plan\ for\ the\ team|vigoro\ allowance\ benefit\ program\ for\ our\ team|vigoro\ allowance\ benefit\ plan\ for\ our\ team|vigoro\ allowance\ benefit\ package\ for\ team|vigoro\ allowance\ benefits\ package\ for\ team|vigoro\ allowance\ benefit\ programs\ for\ team|vigoro\ allowance\ benefit\ plans\ for\ team|vigoro\ allowance\ benefit\ for\ new\ hires|vigoro\ allowance\ benefits\ for\ new\ hires|vigoro\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ vigoro\ allowance\ benefit|quarterly\ vigoro\ allowance\ benefits|quarterly\ vigoro\ allowance\ benefit\ program|quarterly\ vigoro\ allowance\ benefit\ plan|vigoro\ allowances\ benefit|vigoro\ allowances\ benefits|vigoro\ allowance\ benefit\ monthly|vigoro\ allowance\ benefits\ monthly|wellness\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\.\.\.|vigoro\ allowance\ benefit\ program\ for\ all\ employees|vigoro\ allowance\ benefit\ plan\ for\ all\ staff|vigoro\ allowance\ benefit\ package\ for\ employees|vigoro\ allowance\ benefit\ program\ for\ contractors|vigoro\ allowance\ benefit\ scheme\ for\ employees|vigoro\ allowance\ benefit\ for\ all\ team\ members|vigoro\ allowance\ benefit\ available\ for\ employees|vigoro\ allowance\ benefit\ included\ for\ staff|vigoro\ allowance\ benefit\ stipend|vigoro\ allowance\ benefit\ of\ \$100|vigoro\ allowance\ benefits\ program\ for\ all\ employees|vigoro\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ vigoro\ allowance\ benefit|free\ monthly\ vigoro\ allowance\ benefits|monthly\ free\ vigoro\ allowance\ benefit|free\ weekly\ vigoro\ allowance\ benefit|free\ annual\ vigoro\ allowance\ benefit|free\ quarterly\ vigoro\ allowance\ benefit|weekly\ vigoro\ allowance\ benefit|weekly\ vigoro\ allowance\ benefits|daily\ vigoro\ allowance\ benefit|daily\ vigoro\ allowance\ benefits|generous\ vigoro\ allowance\ benefit\ program|generous\ vigoro\ allowance\ benefits\ program|generous\ vigoro\ allowance\ benefit\ plan|generous\ vigoro\ allowance\ benefit\ package|monthly\ vigoro\ allowance\ benefit\ package|monthly\ vigoro\ allowance\ benefits\ package|annual\ vigoro\ allowance\ benefit\ package|quarterly\ vigoro\ allowance\ benefit\ package|weekly\ vigoro\ allowance\ benefit\ package|monthly\ vigoro\ allowance\ stipend\ benefit|vigoro\ allowance\ benefit\ entitlement|vigoro\ allowance\ benefits\ entitlement|vigoro\ allowance\ benefit\ offer|vigoro\ allowance\ benefits\ offer|vigoro\ allowance\ benefit\ perk|vigoro\ allowance\ benefits\ perk|vigoro\ allowance\ benefit\ available\ for\ staff|vigoro\ allowance\ benefit\ \(included\)|vigoro\ allowance\ benefits\ \(included\)|free\ vigoro\ allowance\ benefit\ for\ staff|free\ vigoro\ allowance\ benefits\ for\ staff|free\ vigoro\ allowance\ benefit\ for\ employees|free\ vigoro\ allowance\ benefits\ for\ employees|free\ vigoro\ allowance\ benefit\ for\ team|free\ vigoro\ allowance\ benefit\ for\ all\ staff|free\ vigoro\ allowance\ benefit\ for\ our\ staff|free\ vigoro\ allowance\ benefit\ for\ our\ team|our\ vigoro\ allowance\ benefit\ program|our\ vigoro\ allowance\ benefits\ program|our\ vigoro\ allowance\ benefit\ plan|our\ vigoro\ allowance\ benefits\ plan|our\ vigoro\ allowance\ benefit\ package|our\ vigoro\ allowance\ benefits\ package|your\ vigoro\ allowance\ benefit\ program|your\ vigoro\ allowance\ benefit\ plan|vigoro\ allowance\ benefit\ for\ remote\ staff|vigoro\ allowance\ benefits\ for\ remote\ staff|vigoro\ allowance\ benefit\ for\ remote\ employees|vigoro\ allowance\ benefits\ for\ remote\ employees|vigoro\ allowance\ benefit\ for\ remote\ team|vigoro\ allowance\ benefit\ for\ remote\ workers|vigoro\ allowance\ benefit\ for\ remote\ team\ members|remote\ vigoro\ allowance\ benefit|remote\ vigoro\ allowance\ benefits|remote\ vigoro\ allowance\ benefit\ program|vigoro\ allowance\ benefit\ for\ hybrid\ staff|vigoro\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\ for\ on\-site\ staff|staff\ vigoro\ allowance\ benefit|staff\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ schemes|vigoro\ allowance\ benefits\ schemes|vigoro\ allowance\ benefit\ of\ \$50|vigoro\ allowance\ benefits\ of\ \$50|vigoro\ allowance\ benefit\ of\ \$25|vigoro\ allowance\ benefit\ of\ \$200|monthly\ free\ vigoro\ allowance\ benefits|free\ monthly\ vigoro\ allowance\ benefit\ program|with\ vigoro\ allowance\ benefits|with\ the\ vigoro\ allowance\ benefit|with\ the\ vigoro\ allowance\ benefits|our\ vigoro\ allowance\ benefit\ for\ staff|our\ vigoro\ allowance\ benefits\ for\ staff|our\ vigoro\ allowance\ benefit\ for\ employees|our\ vigoro\ allowance\ benefit\ for\ team|your\ vigoro\ allowance\ benefit\ for\ staff|vigoro\ allowance\ benefits\ provided|vigoro\ allowance\ benefit\ provided\ for\ staff|weekly\ vigoro\ allowance\ benefit\ program|weekly\ vigoro\ allowance\ benefits\ program|weekly\ vigoro\ allowance\ benefit\ plan|daily\ vigoro\ allowance\ benefit\ program|vigoro\ allowance\ benefit\ for\ part\-timers|vigoro\ allowance\ benefits\ for\ part\-timers|vigoro\ allowance\ benefit\ for\ part\-time\ staff|vigoro\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ vigoro\ allowance\ benefit|complimentary\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ for\ vendors|vigoro\ allowance\ benefits\ for\ vendors|vigoro\ allowance\ benefit\ onsite|vigoro\ allowance\ benefits\ onsite|vigoro\ allowance\ benefit\ on\-site|vigoro\ allowance\ benefit\ for\ seasonal\ staff|vigoro\ allowance\ benefits\ for\ seasonal\ staff|vigoro\ allowance\ benefit\ for\ temporary\ staff|vigoro\ allowance\ benefits\ for\ temporary\ staff|vigoro\ allowance\ benefit\ for\ contract\ staff|vigoro\ allowance\ benefits\ for\ contract\ staff|vigoro\ allowance\ benefits\ for\ on\-site\ staff|vigoro\ allowance\ benefits\ for\ on\-site\ employees|vigoro\ allowance\ benefits\ for\ hybrid\ staff|vigoro\ allowance\ benefits\ for\ hybrid\ employees|vigoro\ allowance\ benefit\ for\ hybrid\ team|vigoro\ allowance\ benefits\ for\ hybrid\ team|vigoro\ allowance\ benefits\ for\ remote\ workers|vigoro\ allowance\ benefit\ for\ on\-site\ team|vigoro\ allowance\ benefits\ for\ on\-site\ team|vigoro\ allowance\ benefit\ for\ on\-site\ workers|vigoro\ allowance\ benefits\ for\ on\-site\ workers|vigoro\ allowance\ benefit\ included\ for\ everyone|vigoro\ allowance\ benefits\ included\ for\ everyone|vigoro\ allowance\ benefit\ \(free\)|vigoro\ allowance\ benefits\ \(free\)|vigoro\ allowance\ benefit\ for\ seasonal\ employees|vigoro\ allowance\ benefit\ for\ temporary\ employees|seasonal\ vigoro\ allowance\ benefit|temporary\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\ for\ seasonal\ workers|vigoro\ allowance\ benefits\ for\ seasonal\ workers|vigoro\ allowance\ benefit\ for\ contract\ workers|vigoro\ allowance\ benefits\ for\ contract\ workers|vigoro\ allowance\ benefit\ for\ hybrid\ workers|vigoro\ allowance\ benefits\ for\ hybrid\ workers|vigoro\ allowance\ benefits\ for\ all\ workers|vigoro\ allowance\ benefit\ options|vigoro\ allowance\ benefits\ options|vigoro\ allowance\ benefit\ option|vigoro\ allowance\ benefit\ for\ volunteers|vigoro\ allowance\ benefits\ for\ volunteers|vigoro\ allowance\ benefits\?|vigoro\ allowance\ benefits:|vigoro\ allowance\ benefits\.|vigoro\ allowance\ benefits!|vigoro\ allowance\ benefits\)|vigoro\ allowance\ benefit\ included\ for\ all|employees\ vigoro\ allowance\ benefit|employees\ vigoro\ allowance\ benefits|a\ vigoro\ allowance\ benefit\ for\ employees|a\ vigoro\ allowance\ benefit\ for\ staff|the\ vigoro\ allowance\ benefit\ for\ employees|the\ vigoro\ allowance\ benefit\ for\ staff|vigoro\ allowance\ benefit\ for\ the\ whole\ team|vigoro\ allowance\ benefits\ for\ the\ whole\ team|vigoro\ allowance\ benefit\ for\ everybody|vigoro\ allowance\ benefits\ for\ everybody|paid\ vigoro\ allowance\ benefit|paid\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ reimbursement|vigoro\ allowance\ benefits\ reimbursement|vigoro\ allowance\ benefit\ for\ new\ staff|vigoro\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ vigoro\ allowance\ benefit|includes\ generous\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\ for\ new\ employees|vigoro\ allowance\ benefits\ for\ new\ employees|vigoro\ allowance\ benefit\ for\ all|vigoro\ allowance\ benefits\ for\ all|vigoro\ allowance\ benefit\ for\ the\ staff|vigoro\ allowance\ benefits\ for\ the\ staff|vigoro\ allowance\ benefit\ for\ the\ employees|vigoro\ allowance\ benefits\ for\ the\ employees|vigoro\ allowance\ benefit\ for\ people|vigoro\ allowance\ benefits\ for\ people|vigoro\ allowance\ benefit\ for\ the\ office|vigoro\ allowance\ benefits\ for\ the\ office|offers\ vigoro\ allowance\ benefit|offers\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ at\ no\ cost|vigoro\ allowance\ benefits\ at\ no\ cost|vigoro\ allowance\ benefit\ annually|vigoro\ allowance\ benefits\ annually|vigoro\ allowance\ benefit\ yearly|vigoro\ allowance\ benefits\ yearly|vigoro\ allowance\ benefit\ for\ staff\ members|vigoro\ allowance\ benefits\ for\ staff\ members|vigoro\ allowance\ benefit\ of\ \$75|vigoro\ allowance\ benefit\ of\ \$150|vigoro\ allowance\ benefit\ of\ \$1000|yearly\ vigoro\ allowance\ benefit|yearly\ vigoro\ allowance\ benefits|we\ offer\ a\ vigoro\ allowance\ benefit|we\ offer\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\ applies|vigoro\ allowance\ benefits\ apply|vigoro\ allowance\ benefit\ eligibility|vigoro\ allowance\ benefits\ eligibility|vigoro\ allowance\ benefit\ for\ freelancers|vigoro\ allowance\ benefits\ for\ freelancers|vigoro\ allowance\ benefit\ for\ gig\ workers|vigoro\ allowance\ benefit\ for\ shift\ workers|vigoro\ allowance\ benefit\ for\ night\ staff|vigoro\ allowance\ benefit\ for\ weekend\ staff|vigoro\ allowance\ benefit\ for\ hourly\ staff|vigoro\ allowance\ benefit\ for\ managers|vigoro\ allowance\ benefit\ for\ directors|vigoro\ allowance\ benefit\ for\ drivers|vigoro\ allowance\ benefit\ for\ nurses|vigoro\ allowance\ benefit\ for\ trainees|vigoro\ allowance\ benefit\ for\ part\-time\ workers|vigoro\ allowance\ benefits\ for\ part\-time\ workers|vigoro\ allowance\ benefit\ for\ full\-time\ workers|vigoro\ allowance\ benefits\ for\ full\-time\ workers|vigoro\ allowance\ benefit\ for\ our\ contractors|vigoro\ allowance\ benefits\ for\ our\ contractors|vigoro\ allowance\ benefit\ of\ \$250|vigoro\ allowance\ benefit\ of\ \$300|vigoro\ allowance\ benefit\ worth\ \$100|vigoro\ allowance\ benefit\ worth\ \$500|vigoro\ allowance\ benefit\ up\ to\ \$100|vigoro\ allowance\ benefits\ up\ to\ \$100|vigoro\ allowance\ benefit\ \(monthly\)|vigoro\ allowance\ benefits\ \(monthly\)|vigoro\ allowance\ benefit\ \(remote\)|vigoro\ allowance\ benefit\ \(for\ employees\)|vigoro\ allowance\ benefit\ subsidy|vigoro\ allowance\ benefit\ discount|vigoro\ allowance\ benefit\ voucher|subsidized\ vigoro\ allowance\ benefit|subsidized\ vigoro\ allowance\ benefits|company\ vigoro\ allowance\ benefit|company\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ –\ program|vigoro\ allowance\ benefit\ –\ included|vigoro\ allowance\ benefit!!|vigoro\ allowance\ benefits!!|vigoro\ allowance\ benefit!\?|vigoro\ allowance\ benefit\ for\ students|vigoro\ allowance\ benefits\ for\ students|vigoro\ allowance\ benefit\ for\ learners|vigoro\ allowance\ benefits\ for\ learners|vigoro\ allowance\ benefit\ for\ pupils|vigoro\ allowance\ benefit\ for\ teachers|vigoro\ allowance\ benefit\ for\ parents|vigoro\ allowance\ benefit\ for\ graduates|vigoro\ allowance\ benefit\ for\ alumni|vigoro\ allowance\ benefit\ for\ a\ student|student\ vigoro\ allowance\ benefit|student\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ credit|vigoro\ allowance\ benefits\ credit|vigoro\ allowance\ benefit\ credits|vigoro\ allowance\ benefit\ worth\ \$250|vigoro\ allowance\ benefits\ worth\ \$250|vigoro\ allowance\ benefit\ worth\ \$50|vigoro\ allowance\ benefit\ worth\ \$200|vigoro\ allowance\ benefit\ worth\ \$75|vigoro\ allowance\ benefit\ worth\ \$150|vigoro\ allowance\ benefit\ of\ \$500|vigoro\ allowance\ benefits\ of\ \$500|vigoro\ allowance\ benefit\ up\ to\ \$250|vigoro\ allowance\ benefits\ up\ to\ \$250|vigoro\ allowance\ benefit\ allowance|vigoro\ allowance\ benefits\ allowance|vigoro\ allowance\ benefit\ cashback|vigoro\ allowance\ benefit\ rebate|vigoro\ allowance\ benefit\ refund|vigoro\ allowance\ benefit\-programs|vigoro\ allowance\ benefits\-programs|vigoro\ allowance\ benefit\-plans|vigoro\ allowance\ benefit\-packages|vigoro\ allowance\ benefit–program|vigoro\ allowance\ benefit–programs|vigoro\ allowance\ benefit–plan|vigoro\ allowance\ benefit–plans|vigoro\ allowance\ benefit–package|vigoro\ allowance\ benefit–packages|vigoro\ allowance\ benefits–program|vigoro\ allowance\ benefits–programs|vigoro\ allowance\ benefit—program|vigoro\ allowance\ benefit—programs|vigoro\ allowance\ benefit—plan|vigoro\ allowance\ benefit—package|vigoro\ allowance\ benefit\ \(staff\)|vigoro\ allowance\ benefits\ \(staff\)|vigoro\ allowance\ benefit\ \(employees\)|vigoro\ allowance\ benefit\ \(team\)|vigoro\ allowance\ benefit\ \(all\ staff\)|vigoro\ allowance\ benefit\ \(everyone\)|vigoro\ allowance\ benefit\ \(for\ staff\)|no\ vigoro\ allowance\ benefit|no\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ policy|vigoro\ allowance\ benefits\ policy|vigoro\ allowance\ benefit\ policies|vigoro\ allowance\ benefits–plan|vigoro\ allowance\ benefits–plans|vigoro\ allowance\ benefits–package|vigoro\ allowance\ benefits–packages|vigoro\ allowance\ benefits—program|vigoro\ allowance\ benefits—programs|vigoro\ allowance\ benefits—plan|vigoro\ allowance\ benefits—plans|vigoro\ allowance\ benefits—package|vigoro\ allowance\ benefits—packages|vigoro\ allowance\ benefit—plans|vigoro\ allowance\ benefit—packages|vigoro\ allowance\ benefit\-perk|vigoro\ allowance\ benefit\-perks|vigoro\ allowance\ benefits\-perk|vigoro\ allowance\ benefit\-scheme|vigoro\ allowance\ benefit\-schemes|vigoro\ allowance\ benefit\-option|vigoro\ allowance\ benefit\-options|vigoro\ allowance\ benefit\-policy|vigoro\ allowance\ benefit\-policies|vigoro\ allowance\ benefit\-entitlement|vigoro\ allowance\ benefit\-reimbursement|vigoro\ allowance\ benefit\-stipend|vigoro\ allowance\ benefit\-allowance|a\ vigoro\ allowance\ benefit\ plan|a\ vigoro\ allowance\ benefit\ plans|a\ vigoro\ allowance\ benefit\ package|a\ vigoro\ allowance\ benefit\ packages|a\ vigoro\ allowance\ benefits\ plan|a\ vigoro\ allowance\ benefits\ package|a\ vigoro\ allowance\ benefit\ perk|a\ vigoro\ allowance\ benefit\ scheme|a\ vigoro\ allowance\ benefit\ policy|the\ vigoro\ allowance\ benefit\ plan|the\ vigoro\ allowance\ benefit\ package|the\ vigoro\ allowance\ benefits\ plan|the\ vigoro\ allowance\ benefits\ package|the\ vigoro\ allowance\ benefit\ perk|the\ vigoro\ allowance\ benefit\ scheme|vigoro\ allowance\ benefit\ today|vigoro\ allowance\ benefits\ today|vigoro\ allowance\ benefit\ now|vigoro\ allowance\ benefits\ now|vigoro\ allowance\ benefit\ plan\ today|vigoro\ allowance\ benefit\ program\ today|vigoro\ allowance\ benefit\ of\ \$400|vigoro\ allowance\ benefits\ of\ \$400|vigoro\ allowance\ benefit\ worth\ \$400|vigoro\ allowance\ benefits\ worth\ \$400|vigoro\ allowance\ benefit\ up\ to\ \$400|vigoro\ allowance\ benefits\ up\ to\ \$400|vigoro\ allowance\ benefit\ of\ \$600|vigoro\ allowance\ benefits\ of\ \$600|vigoro\ allowance\ benefit\ worth\ \$600|vigoro\ allowance\ benefits\ worth\ \$600|vigoro\ allowance\ benefit\ up\ to\ \$600|vigoro\ allowance\ benefits\ up\ to\ \$600|vigoro\ allowance\ benefit\ of\ \$800|vigoro\ allowance\ benefits\ of\ \$800|vigoro\ allowance\ benefit\ worth\ \$800|vigoro\ allowance\ benefits\ worth\ \$800|vigoro\ allowance\ benefit\ up\ to\ \$800|vigoro\ allowance\ benefits\ up\ to\ \$800|vigoro\ allowance\ benefit\ for\ dads|vigoro\ allowance\ benefits\ for\ dads|vigoro\ allowance\ benefit\ for\ fathers|vigoro\ allowance\ benefits\ for\ fathers|vigoro\ allowance\ benefits\ for\ parents|vigoro\ allowance\ benefit\ for\ crew|vigoro\ allowance\ benefits\ for\ crew|vigoro\ allowance\ benefit\ for\ aides|vigoro\ allowance\ benefits\ for\ aides|vigoro\ allowance\ benefit\ for\ temps|vigoro\ allowance\ benefits\ for\ temps|vigoro\ allowance\ benefit\ for\ helpers|vigoro\ allowance\ benefits\ for\ helpers|vigoro\ allowance\ benefit\ for\ apprentices|vigoro\ allowance\ benefits\ for\ apprentices|vigoro\ allowance\ benefit\ for\ applicants|vigoro\ allowance\ benefits\ for\ applicants|vigoro\ allowance\ benefit\ for\ candidates|vigoro\ allowance\ benefits\ for\ candidates|vigoro\ allowance\ benefit\ for\ executives|vigoro\ allowance\ benefits\ for\ executives|vigoro\ allowance\ benefit\ bonus|vigoro\ allowance\ benefits\ bonus|vigoro\ allowance\ benefit\ grant|vigoro\ allowance\ benefits\ grant|vigoro\ allowance\ benefit\ points|vigoro\ allowance\ benefits\ points|vigoro\ allowance\ benefit\ reward|vigoro\ allowance\ benefits\ reward|vigoro\ allowance\ benefit\ coverage|vigoro\ allowance\ benefits\ coverage|vigoro\ allowance\ benefit\ fund|vigoro\ allowance\ benefits\ fund|vigoro\ allowance\ benefit\ support|vigoro\ allowance\ benefits\ support|additional\ vigoro\ allowance\ benefit|additional\ vigoro\ allowance\ benefits|extra\ vigoro\ allowance\ benefit|extra\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ \$400|vigoro\ allowance\ benefits\ \$400|vigoro\ allowance\ benefit\ \$600|vigoro\ allowance\ benefits\ \$600|vigoro\ allowance\ benefit\ \$800|vigoro\ allowance\ benefits\ \$800|vigoro\ allowance\ benefit\ \$900|vigoro\ allowance\ benefits\ \$900|vigoro\ allowance\ benefit\ of\ \$900|vigoro\ allowance\ benefits\ of\ \$900|vigoro\ allowance\ benefit\ worth\ \$900|vigoro\ allowance\ benefits\ worth\ \$900|vigoro\ allowance\ benefit\ up\ to\ \$900|vigoro\ allowance\ benefits\ up\ to\ \$900|vigoro\ allowance\ benefit\ for\ moms|vigoro\ allowance\ benefits\ for\ moms|vigoro\ allowance\ benefit\ for\ mothers|vigoro\ allowance\ benefits\ for\ mothers|vigoro\ allowance\ benefit\ for\ kids|vigoro\ allowance\ benefits\ for\ kids|vigoro\ allowance\ benefit\ for\ children|vigoro\ allowance\ benefits\ for\ children|vigoro\ allowance\ benefit\ for\ seniors|vigoro\ allowance\ benefits\ for\ seniors|vigoro\ allowance\ benefit\ for\ retirees|vigoro\ allowance\ benefits\ for\ retirees|vigoro\ allowance\ benefit\ for\ veterans|vigoro\ allowance\ benefits\ for\ veterans|vigoro\ allowance\ benefit\ for\ spouses|vigoro\ allowance\ benefits\ for\ spouses|vigoro\ allowance\ benefit\ for\ partners|vigoro\ allowance\ benefits\ for\ partners|vigoro\ allowance\ benefit\ for\ families|vigoro\ allowance\ benefits\ for\ families|vigoro\ allowance\ benefit\ for\ dependents|vigoro\ allowance\ benefits\ for\ dependents|vigoro\ allowance\ benefit\ card|vigoro\ allowance\ benefits\ card|vigoro\ allowance\ benefit\ pass|vigoro\ allowance\ benefits\ pass|vigoro\ allowance\ benefit\ access|vigoro\ allowance\ benefits\ access|vigoro\ allowance\ benefit\ entry|vigoro\ allowance\ benefits\ entry|vigoro\ allowance\ benefit\ \$1000|vigoro\ allowance\ benefits\ \$1000|vigoro\ allowance\ benefit\ worth\ \$1000|vigoro\ allowance\ benefits\ worth\ \$1000|vigoro\ allowance\ benefit\ up\ to\ \$1000|vigoro\ allowance\ benefits\ up\ to\ \$1000|vigoro\ allowance\ benefit\ \$125|vigoro\ allowance\ benefits\ \$125|vigoro\ allowance\ benefit\ \$175|vigoro\ allowance\ benefits\ \$175|vigoro\ allowance\ benefit\ for\ grandparents|vigoro\ allowance\ benefits\ for\ grandparents|vigoro\ allowance\ benefit\ for\ toddlers|vigoro\ allowance\ benefits\ for\ toddlers|vigoro\ allowance\ benefit\ for\ infants|vigoro\ allowance\ benefits\ for\ infants|vigoro\ allowance\ benefit\ for\ babies|vigoro\ allowance\ benefits\ for\ babies|vigoro\ allowance\ benefit\ for\ teens|vigoro\ allowance\ benefits\ for\ teens|vigoro\ allowance\ benefit\ for\ teenagers|vigoro\ allowance\ benefits\ for\ teenagers|vigoro\ allowance\ benefit\ for\ adults|vigoro\ allowance\ benefits\ for\ adults|vigoro\ allowance\ benefit\ for\ women|vigoro\ allowance\ benefits\ for\ women|vigoro\ allowance\ benefit\ for\ men|vigoro\ allowance\ benefits\ for\ men|vigoro\ allowance\ benefit\ for\ girls|vigoro\ allowance\ benefits\ for\ girls|vigoro\ allowance\ benefit\ for\ boys|vigoro\ allowance\ benefits\ for\ boys|vigoro\ allowance\ benefit\ ticket|vigoro\ allowance\ benefits\ ticket|vigoro\ allowance\ benefits\ voucher|vigoro\ allowance\ benefit\ membership|vigoro\ allowance\ benefits\ membership|vigoro\ allowance\ benefit\ subscription|vigoro\ allowance\ benefits\ subscription|vigoro\ allowance\ benefit\ \$1500|vigoro\ allowance\ benefits\ \$1500|vigoro\ allowance\ benefit\ worth\ \$1500|vigoro\ allowance\ benefits\ worth\ \$1500|vigoro\ allowance\ benefit\ up\ to\ \$1500|vigoro\ allowance\ benefits\ up\ to\ \$1500|vigoro\ allowance\ benefit\ \$225|vigoro\ allowance\ benefits\ \$225|vigoro\ allowance\ benefit\ \$275|vigoro\ allowance\ benefits\ \$275|vigoro\ allowance\ benefit\ is\ included|vigoro\ allowance\ benefits\ are\ included|vigoro\ allowance\ benefit\ is\ provided|vigoro\ allowance\ benefits\ are\ provided|vigoro\ allowance\ benefit\ \-\ included|vigoro\ allowance\ benefits\ \-\ included|vigoro\ allowance\ benefit\ \-\ provided|vigoro\ allowance\ benefits\ \-\ provided|a\ monthly\ vigoro\ allowance\ benefit|a\ monthly\ vigoro\ allowance\ benefits|the\ monthly\ vigoro\ allowance\ benefit|vigoro\ allowance\ benefit\ per\ month|vigoro\ allowance\ benefits\ per\ month|vigoro\ allowance\ benefit\ per\ year|vigoro\ allowance\ benefits\ per\ year|vigoro\ allowance\ benefit\ \(worth\ \$100\)|vigoro\ allowance\ benefits\ \(worth\ \$100\)|vigoro\ allowance\ benefit\ \&\ more|vigoro\ allowance\ benefits\ \&\ more|vigoro\ allowance\ benefit\ from\ day\ one|vigoro\ allowance\ benefits\ from\ day\ one|vigoro\ allowance\ benefit\ for\ every\ employee|vigoro\ allowance\ benefits\ for\ every\ employee|vigoro\ allowance\ benefit\ for\ each\ employee|vigoro\ allowance\ benefits\ for\ each\ employee|vigoro\ allowance\ benefit\ for\ every\ worker|vigoro\ allowance\ benefits\ for\ every\ worker|vigoro\ allowance\ benefit\ for\ each\ worker|vigoro\ allowance\ benefits\ for\ each\ worker|vigoro\ allowance\ benefit\ for\ employee|vigoro\ allowance\ benefits\ for\ employee|vigoro\ allowance\ benefit\ for\ worker|vigoro\ allowance\ benefits\ for\ worker|vigoro\ allowance\ benefit\ for\ all\ the\ staff|vigoro\ allowance\ benefits\ for\ all\ the\ staff|vigoro\ allowance\ benefit\ for\ all\ the\ employees|vigoro\ allowance\ benefits\ for\ all\ the\ employees|vigoro\ allowance\ benefit\ perks|vigoro\ allowance\ benefits\ perks|vigoro\ allowance\ benefit\ weekly|vigoro\ allowance\ benefits\ weekly|vigoro\ allowance\ benefit\ \$700|vigoro\ allowance\ benefits\ \$700|vigoro\ allowance\ benefit\ \$500|vigoro\ allowance\ benefits\ \$500|vigoro\ allowance\ benefit\ worth\ \$950|vigoro\ allowance\ benefits\ worth\ \$950|vigoro\ allowance\ benefit\ worth\ \$700|vigoro\ allowance\ benefits\ worth\ \$700|vigoro\ allowance\ benefit\ up\ to\ \$700|vigoro\ allowance\ benefits\ up\ to\ \$700|vigoro\ allowance\ benefit\ for\ sons|vigoro\ allowance\ benefits\ for\ sons|vigoro\ allowance\ benefit\ for\ daughters|vigoro\ allowance\ benefits\ for\ daughters|vigoro\ allowance\ benefit\ for\ siblings|vigoro\ allowance\ benefits\ for\ siblings|vigoro\ allowance\ benefit\ for\ brothers|vigoro\ allowance\ benefits\ for\ brothers|vigoro\ allowance\ benefit\ for\ sisters|vigoro\ allowance\ benefits\ for\ sisters|vigoro\ allowance\ benefit\ for\ husbands|vigoro\ allowance\ benefits\ for\ husbands|vigoro\ allowance\ benefit\ for\ wives|vigoro\ allowance\ benefits\ for\ wives|vigoro\ allowance\ benefit\ for\ grandchildren|vigoro\ allowance\ benefits\ for\ grandchildren|vigoro\ allowance\ benefit\ for\ nieces|vigoro\ allowance\ benefits\ for\ nieces|vigoro\ allowance\ benefit\ for\ nephews|vigoro\ allowance\ benefits\ for\ nephews|vigoro\ allowance\ benefit\ for\ uncles|vigoro\ allowance\ benefits\ for\ uncles|vigoro\ allowance\ benefit\ for\ aunts|vigoro\ allowance\ benefits\ for\ aunts|vigoro\ allowance\ benefit\ for\ cousins|vigoro\ allowance\ benefits\ for\ cousins|vigoro\ allowance\ benefit\ wallet|vigoro\ allowance\ benefits\ wallet|vigoro\ allowance\ benefit\ gift|vigoro\ allowance\ benefits\ gift|vigoro\ allowance\ benefit\ coupon|vigoro\ allowance\ benefits\ coupon|vigoro\ allowance\ benefit\ deal|vigoro\ allowance\ benefits\ deal|vigoro\ allowance\ benefit\ credit\ card|vigoro\ allowance\ benefits\ credit\ card|vigoro\ allowance\ benefit\ gift\ card|vigoro\ allowance\ benefits\ gift\ card|vigoro\ allowance\ benefit\ \$2000|vigoro\ allowance\ benefits\ \$2000|vigoro\ allowance\ benefit\ worth\ \$2000|vigoro\ allowance\ benefits\ worth\ \$2000|vigoro\ allowance\ benefit\ up\ to\ \$2000|vigoro\ allowance\ benefits\ up\ to\ \$2000|vigoro\ allowance\ benefit\ \$325|vigoro\ allowance\ benefits\ \$325|vigoro\ allowance\ benefit\ \$375|vigoro\ allowance\ benefits\ \$375|vigoro\ allowance\ benefit…|vigoro\ allowance\ benefits…|vigoro\ allowance\ benefit\ …|vigoro\ allowance\ benefits\ …|vigoro\ allowance\ benefit\-|vigoro\ allowance\ benefits\-|vigoro\ allowance\ benefit\ \-|vigoro\ allowance\ benefits\ \-|vigoro\ allowance\ benefit–|vigoro\ allowance\ benefits–|vigoro\ allowance\ benefit—|vigoro\ allowance\ benefits—|vigoro\ allowance\ benefit\ wallet\ for\ employees|vigoro\ allowance\ benefits\ wallet\ for\ employees|vigoro\ allowance\ benefit\ wallet\ for\ staff|vigoro\ allowance\ benefits\ wallet\ for\ staff|vigoro\ allowance\ benefit\ for\ in\-laws|vigoro\ allowance\ benefits\ for\ in\-laws|vigoro\ allowance\ benefit\ for\ stepchildren|vigoro\ allowance\ benefits\ for\ stepchildren|vigoro\ allowance\ benefit\ for\ stepkids|vigoro\ allowance\ benefits\ for\ stepkids|vigoro\ allowance\ benefit\ for\ foster\ children|vigoro\ allowance\ benefits\ for\ foster\ children|vigoro\ allowance\ benefit\ for\ adopted\ children|vigoro\ allowance\ benefits\ for\ adopted\ children|vigoro\ allowance\ benefit\ for\ godchildren|vigoro\ allowance\ benefits\ for\ godchildren|vigoro\ allowance\ benefit\ for\ grandsons|vigoro\ allowance\ benefits\ for\ grandsons|vigoro\ allowance\ benefit\ for\ granddaughters|vigoro\ allowance\ benefits\ for\ granddaughters|vigoro\ allowance\ benefit\ for\ great\-grandchildren|vigoro\ allowance\ benefits\ for\ great\-grandchildren|vigoro\ allowance\ benefit\ for\ parents\-in\-law|vigoro\ allowance\ benefits\ for\ parents\-in\-law|vigoro\ allowance\ benefit\ for\ mothers\-in\-law|vigoro\ allowance\ benefits\ for\ mothers\-in\-law|vigoro\ allowance\ benefit\ for\ fathers\-in\-law|vigoro\ allowance\ benefits\ for\ fathers\-in\-law|vigoro\ allowance\ benefit\ for\ sisters\-in\-law|vigoro\ allowance\ benefits\ for\ sisters\-in\-law|vigoro\ allowance\ benefit\ for\ brothers\-in\-law|vigoro\ allowance\ benefits\ for\ brothers\-in\-law|vigoro\ allowance\ benefit\ check|vigoro\ allowance\ benefits\ check|vigoro\ allowance\ benefit\ payout|vigoro\ allowance\ benefits\ payout|vigoro\ allowance\ benefit\ app|vigoro\ allowance\ benefits\ app|vigoro\ allowance\ benefit\ portal|vigoro\ allowance\ benefits\ portal|vigoro\ allowance\ benefit\ account|vigoro\ allowance\ benefits\ account|vigoro\ allowance\ benefit\ balance|vigoro\ allowance\ benefits\ balance|vigoro\ allowance\ benefit\ \$2500|vigoro\ allowance\ benefits\ \$2500|vigoro\ allowance\ benefit\ worth\ \$2500|vigoro\ allowance\ benefits\ worth\ \$2500|vigoro\ allowance\ benefit\ up\ to\ \$2500|vigoro\ allowance\ benefits\ up\ to\ \$2500|vigoro\ allowance\ benefit\ \$100|vigoro\ allowance\ benefits\ \$100|vigoro\ allowance\ benefit\ \$425|vigoro\ allowance\ benefits\ \$425|vigoro\ allowance\ benefit\ \$475|vigoro\ allowance\ benefits\ \$475|vigoro\ allowance\ benefit\ each\ month|vigoro\ allowance\ benefits\ each\ month|vigoro\ allowance\ benefit\ every\ month|vigoro\ allowance\ benefits\ every\ month|vigoro\ allowance\ benefit\ each\ year|vigoro\ allowance\ benefits\ each\ year|vigoro\ allowance\ benefit\ every\ year|vigoro\ allowance\ benefits\ every\ year|vigoro\ allowance\ benefit\ each\ week|vigoro\ allowance\ benefits\ each\ week|vigoro\ allowance\ benefit\ every\ week|vigoro\ allowance\ benefits\ every\ week|vigoro\ allowance\ benefit\ each\ day|vigoro\ allowance\ benefits\ each\ day|vigoro\ allowance\ benefit\ every\ day|vigoro\ allowance\ benefits\ every\ day|vigoro\ allowance\ benefit\ per\ week|vigoro\ allowance\ benefits\ per\ week|vigoro\ allowance\ benefit\ per\ day|vigoro\ allowance\ benefits\ per\ day|vigoro\ allowance\ benefit;|vigoro\ allowance\ benefits;|vigoro\ allowance\ benefit,|vigoro\ allowance\ benefits,|vigoro\ allowance\ benefit\ check\ for\ employees|vigoro\ allowance\ benefits\ check\ for\ employees|vigoro\ allowance\ benefit\ account\ for\ staff|vigoro\ allowance\ benefits\ account\ for\ staff|free\ vigoro\ allowance\ benefits\ for\ all\ staff|free\ vigoro\ allowance\ benefit\ for\ all\ employees|free\ vigoro\ allowance\ benefits\ for\ all\ employees|free\ vigoro\ allowance\ benefits\ for\ team|free\ vigoro\ allowance\ benefit\ for\ volunteers|free\ vigoro\ allowance\ benefits\ for\ volunteers|free\ vigoro\ allowance\ benefit\ for\ workers|free\ vigoro\ allowance\ benefits\ for\ workers|free\ vigoro\ allowance\ benefit\ for\ everyone|free\ vigoro\ allowance\ benefits\ for\ everyone|free\ vigoro\ allowance\ benefit\ for\ team\ members|free\ vigoro\ allowance\ benefits\ for\ team\ members|free\ vigoro\ allowance\ benefit\ for\ colleagues|free\ vigoro\ allowance\ benefits\ for\ colleagues|includes\ vigoro\ allowance\ benefit\ for\ staff|includes\ vigoro\ allowance\ benefits\ for\ staff|includes\ vigoro\ allowance\ benefit\ for\ employees|includes\ vigoro\ allowance\ benefits\ for\ employees|includes\ vigoro\ allowance\ benefit\ for\ all\ staff|includes\ vigoro\ allowance\ benefits\ for\ all\ staff|includes\ vigoro\ allowance\ benefit\ for\ all\ employees|includes\ vigoro\ allowance\ benefits\ for\ all\ employees|includes\ vigoro\ allowance\ benefit\ for\ team|includes\ vigoro\ allowance\ benefits\ for\ team|includes\ vigoro\ allowance\ benefit\ for\ volunteers|includes\ vigoro\ allowance\ benefits\ for\ volunteers|includes\ vigoro\ allowance\ benefit\ for\ workers|includes\ vigoro\ allowance\ benefits\ for\ workers|includes\ vigoro\ allowance\ benefit\ for\ everyone|includes\ vigoro\ allowance\ benefits\ for\ everyone|includes\ vigoro\ allowance\ benefit\ for\ team\ members|includes\ vigoro\ allowance\ benefits\ for\ team\ members|includes\ vigoro\ allowance\ benefit\ for\ colleagues|includes\ vigoro\ allowance\ benefits\ for\ colleagues|with\ vigoro\ allowance\ benefit\ for\ staff|with\ vigoro\ allowance\ benefits\ for\ staff|with\ vigoro\ allowance\ benefit\ for\ employees|with\ vigoro\ allowance\ benefits\ for\ employees|with\ vigoro\ allowance\ benefit\ for\ all\ staff|with\ vigoro\ allowance\ benefits\ for\ all\ staff|with\ vigoro\ allowance\ benefit\ for\ all\ employees|with\ vigoro\ allowance\ benefits\ for\ all\ employees|with\ vigoro\ allowance\ benefit\ for\ team|with\ vigoro\ allowance\ benefits\ for\ team|with\ vigoro\ allowance\ benefit\ for\ volunteers|with\ vigoro\ allowance\ benefits\ for\ volunteers|with\ vigoro\ allowance\ benefit\ for\ workers|with\ vigoro\ allowance\ benefits\ for\ workers|with\ vigoro\ allowance\ benefit\ for\ everyone|with\ vigoro\ allowance\ benefits\ for\ everyone|with\ vigoro\ allowance\ benefit\ for\ team\ members|with\ vigoro\ allowance\ benefits\ for\ team\ members|with\ vigoro\ allowance\ benefit\ for\ colleagues|with\ vigoro\ allowance\ benefits\ for\ colleagues|our\ vigoro\ allowance\ benefits\ for\ employees|our\ vigoro\ allowance\ benefit\ for\ all\ staff|our\ vigoro\ allowance\ benefits\ for\ all\ staff|our\ vigoro\ allowance\ benefit\ for\ all\ employees|our\ vigoro\ allowance\ benefits\ for\ all\ employees|our\ vigoro\ allowance\ benefits\ for\ team|our\ vigoro\ allowance\ benefit\ for\ volunteers|our\ vigoro\ allowance\ benefits\ for\ volunteers|our\ vigoro\ allowance\ benefit\ for\ workers|our\ vigoro\ allowance\ benefits\ for\ workers|our\ vigoro\ allowance\ benefit\ for\ everyone|our\ vigoro\ allowance\ benefits\ for\ everyone|our\ vigoro\ allowance\ benefit\ for\ team\ members|our\ vigoro\ allowance\ benefits\ for\ team\ members|our\ vigoro\ allowance\ benefit\ for\ colleagues|our\ vigoro\ allowance\ benefits\ for\ colleagues|your\ vigoro\ allowance\ benefits\ for\ staff|your\ vigoro\ allowance\ benefit\ for\ employees|your\ vigoro\ allowance\ benefits\ for\ employees|your\ vigoro\ allowance\ benefit\ for\ all\ staff|your\ vigoro\ allowance\ benefits\ for\ all\ staff|your\ vigoro\ allowance\ benefit\ for\ all\ employees|your\ vigoro\ allowance\ benefits\ for\ all\ employees|your\ vigoro\ allowance\ benefit\ for\ team|your\ vigoro\ allowance\ benefits\ for\ team|your\ vigoro\ allowance\ benefit\ for\ volunteers|your\ vigoro\ allowance\ benefits\ for\ volunteers|your\ vigoro\ allowance\ benefit\ for\ workers|your\ vigoro\ allowance\ benefits\ for\ workers|your\ vigoro\ allowance\ benefit\ for\ everyone|your\ vigoro\ allowance\ benefits\ for\ everyone|your\ vigoro\ allowance\ benefit\ for\ team\ members|your\ vigoro\ allowance\ benefits\ for\ team\ members|your\ vigoro\ allowance\ benefit\ for\ colleagues|your\ vigoro\ allowance\ benefits\ for\ colleagues|vigoro\ allowance\ benefit\ for\ widows|vigoro\ allowance\ benefits\ for\ widows|vigoro\ allowance\ benefit\ for\ widowers|vigoro\ allowance\ benefits\ for\ widowers|vigoro\ allowance\ benefit\ for\ orphans|vigoro\ allowance\ benefits\ for\ orphans|vigoro\ allowance\ benefit\ for\ foster\ parents|vigoro\ allowance\ benefits\ for\ foster\ parents|vigoro\ allowance\ benefit\ for\ single\ parents|vigoro\ allowance\ benefits\ for\ single\ parents|vigoro\ allowance\ benefit\ for\ new\ parents|vigoro\ allowance\ benefits\ for\ new\ parents|vigoro\ allowance\ benefit\ for\ expecting\ mothers|vigoro\ allowance\ benefits\ for\ expecting\ mothers|vigoro\ allowance\ benefit\ for\ pregnant\ women|vigoro\ allowance\ benefits\ for\ pregnant\ women|vigoro\ allowance\ benefit\ helpline|vigoro\ allowance\ benefits\ helpline|vigoro\ allowance\ benefit\ hotline|vigoro\ allowance\ benefits\ hotline|vigoro\ allowance\ benefit\ center|vigoro\ allowance\ benefits\ center|vigoro\ allowance\ benefit\ centre|vigoro\ allowance\ benefits\ centre|vigoro\ allowance\ benefit\ office|vigoro\ allowance\ benefits\ office|vigoro\ allowance\ benefit\ desk|vigoro\ allowance\ benefits\ desk|vigoro\ allowance\ benefit\ line|vigoro\ allowance\ benefits\ line|vigoro\ allowance\ benefit\ \$3000|vigoro\ allowance\ benefits\ \$3000|vigoro\ allowance\ benefit\ worth\ \$3000|vigoro\ allowance\ benefits\ worth\ \$3000|vigoro\ allowance\ benefit\ up\ to\ \$3000|vigoro\ allowance\ benefits\ up\ to\ \$3000|vigoro\ allowance\ benefit\ \$525|vigoro\ allowance\ benefits\ \$525|vigoro\ allowance\ benefit\ \$575|vigoro\ allowance\ benefits\ \$575|vigoro\ allowance\ benefit\ twice\ a\ month|vigoro\ allowance\ benefits\ twice\ a\ month|vigoro\ allowance\ benefit\ twice\ a\ year|vigoro\ allowance\ benefits\ twice\ a\ year|vigoro\ allowance\ benefit\ once\ a\ month|vigoro\ allowance\ benefits\ once\ a\ month|vigoro\ allowance\ benefit\ once\ a\ year|vigoro\ allowance\ benefits\ once\ a\ year|vigoro\ allowance\ benefit\.\.|vigoro\ allowance\ benefits\.\.|free\ vigoro\-allowance\ benefit|free\ vigoro\-allowance\ benefits|includes\ vigoro\-allowance\ benefit|includes\ vigoro\-allowance\ benefits|with\ vigoro\-allowance\ benefit|with\ vigoro\-allowance\ benefits|our\ vigoro\-allowance\ benefit|our\ vigoro\-allowance\ benefits|your\ vigoro\-allowance\ benefit|your\ vigoro\-allowance\ benefits|a\ vigoro\-allowance\ benefits|the\ vigoro\-allowance\ benefit|monthly\ vigoro\-allowance\ benefit|monthly\ vigoro\-allowance\ benefits|annual\ vigoro\-allowance\ benefit|annual\ vigoro\-allowance\ benefits|generous\ vigoro\-allowance\ benefit|generous\ vigoro\-allowance\ benefits|paid\ vigoro\-allowance\ benefit|paid\ vigoro\-allowance\ benefits|vigoro\-allowance\ benefits\ for\ employees|vigoro\-allowance\ benefits\ for\ all\ staff|vigoro\-allowance\ benefits\ for\ all\ employees|vigoro\-allowance\ benefits\ for\ team|vigoro\-allowance\ benefit\ for\ volunteers|vigoro\-allowance\ benefits\ for\ volunteers|vigoro\-allowance\ benefit\ for\ workers|vigoro\-allowance\ benefits\ for\ workers|vigoro\-allowance\ benefit\ for\ everyone|vigoro\-allowance\ benefits\ for\ everyone|vigoro\-allowance\ benefit\ for\ team\ members|vigoro\-allowance\ benefits\ for\ team\ members|vigoro\-allowance\ benefit\ for\ colleagues|vigoro\-allowance\ benefits\ for\ colleagues|vigoro\-allowance\ benefit\ for\ contractors|vigoro\-allowance\ benefits\ for\ contractors|vigoro\-allowance\ benefit\ for\ interns|vigoro\-allowance\ benefits\ for\ interns|vigoro\-allowance\ benefit\ package|vigoro\-allowance\ benefits\ package|vigoro\-allowance\ benefit\ scheme|vigoro\-allowance\ benefits\ scheme|vigoro\-allowance\ benefit\ policy|vigoro\-allowance\ benefits\ policy|vigoro\-allowance\ benefit\ perk|vigoro\-allowance\ benefits\ perk|vigoro\-allowance\ benefit\ options|vigoro\-allowance\ benefits\ options|vigoro\ allowance\ benefit\ \$3500|vigoro\ allowance\ benefits\ \$3500|vigoro\ allowance\ benefit\ worth\ \$3500|vigoro\ allowance\ benefits\ worth\ \$3500|vigoro\ allowance\ benefit\ up\ to\ \$3500|vigoro\ allowance\ benefits\ up\ to\ \$3500|vigoro\ allowance\ benefit\ \$625|vigoro\ allowance\ benefits\ \$625|vigoro\ allowance\ benefit\ \$675|vigoro\ allowance\ benefits\ \$675|vigoro\ allowance\ benefit\ for\ stepparents|vigoro\ allowance\ benefits\ for\ stepparents|vigoro\ allowance\ benefit\ for\ stepmothers|vigoro\ allowance\ benefits\ for\ stepmothers|vigoro\ allowance\ benefit\ for\ stepfathers|vigoro\ allowance\ benefits\ for\ stepfathers|vigoro\ allowance\ benefit\ for\ godparents|vigoro\ allowance\ benefits\ for\ godparents|vigoro\ allowance\ benefit\ for\ godmothers|vigoro\ allowance\ benefits\ for\ godmothers|vigoro\ allowance\ benefit\ for\ godfathers|vigoro\ allowance\ benefits\ for\ godfathers|vigoro\ allowance\ benefit\ for\ boyfriends|vigoro\ allowance\ benefits\ for\ boyfriends|vigoro\ allowance\ benefit\ for\ girlfriends|vigoro\ allowance\ benefits\ for\ girlfriends|vigoro\ allowance\ benefit\ marketplace|vigoro\ allowance\ benefits\ marketplace|vigoro\ allowance\ benefit\ store|vigoro\ allowance\ benefits\ store|vigoro\ allowance\ benefit\ shop|vigoro\ allowance\ benefits\ shop|vigoro\ allowance\ benefit\ catalog|vigoro\ allowance\ benefits\ catalog|vigoro\ allowance\ benefit\ catalogue|vigoro\ allowance\ benefits\ catalogue|vigoro\ allowance\ benefit\ directory|vigoro\ allowance\ benefits\ directory|vigoro\ allowance\ benefit\ guide|vigoro\ allowance\ benefits\ guide|vigoro\ allowance\ benefit\ handbook|vigoro\ allowance\ benefits\ handbook|vigoro\ allowance\ benefit\ every\ other\ month|vigoro\ allowance\ benefits\ every\ other\ month|vigoro\ allowance\ benefit\ every\ other\ year|vigoro\ allowance\ benefits\ every\ other\ year|vigoro\ allowance\ benefit\ every\ other\ week|vigoro\ allowance\ benefits\ every\ other\ week|vigoro\ allowance\ benefit\ twice\ weekly|vigoro\ allowance\ benefits\ twice\ weekly|vigoro\ allowance\ benefit\ twice\ monthly|vigoro\ allowance\ benefits\ twice\ monthly|vigoro\ allowance\ benefit\ twice\ yearly|vigoro\ allowance\ benefits\ twice\ yearly|vigoro\ allowance\ benefit\ once\ weekly|vigoro\ allowance\ benefits\ once\ weekly|vigoro\ allowance\ benefits\.\.\.|"vigoro\ allowance\ benefit"|"vigoro\ allowance\ benefits"|'vigoro\ allowance\ benefit'|'vigoro\ allowance\ benefits'|“vigoro\ allowance\ benefit”|“vigoro\ allowance\ benefits”|‘vigoro\ allowance\ benefit’|‘vigoro\ allowance\ benefits’|\[vigoro\ allowance\ benefit\]|\[vigoro\ allowance\ benefits\]|\{vigoro\ allowance\ benefit\}|\{vigoro\ allowance\ benefits\}|«vigoro\ allowance\ benefit»|«vigoro\ allowance\ benefits»|\(vigoro\ allowance\ benefit|\(vigoro\ allowance\ benefits|\[vigoro\ allowance\ benefit|\[vigoro\ allowance\ benefits|vigoro​\ allowance\ benefit|vigoro​\ allowance\ benefits|vigoro\ allowance\ bene​fit|vigoro\ allowance\ bene​fits|vigoro‌\ allowance\ benefit|vigoro‌\ allowance\ benefits|vigoro\ allowance\ bene‌fit|vigoro\ allowance\ bene‌fits|vigoro‍\ allowance\ benefit|vigoro‍\ allowance\ benefits|vigoro\ allowance\ bene‍fit|vigoro\ allowance\ bene‍fits|vigoro­\ allowance\ benefit|vigoro­\ allowance\ benefits|vigoro\ allowance\ bene­fit|vigoro\ allowance\ bene­fits|vigoro⁠\ allowance\ benefit|vigoro⁠\ allowance\ benefits|vigoro\ allowance\ bene⁠fit|vigoro\ allowance\ bene⁠fits|vigoro﻿\ allowance\ benefit|vigoro﻿\ allowance\ benefits|vigoro\ allowance\ bene﻿fit|vigoro\ allowance\ bene﻿fits|vigoro\ allowance\ benefit\ \&\ perks|vigoro\ allowance\ benefits\ \&\ perks|vigoro\ allowance\ benefit\ \+\ perks|vigoro\ allowance\ benefits\ \+\ perks|vigoro\ allowance\ benefit\ \&\ benefits|vigoro\ allowance\ benefits\ \&\ benefits|vigoro\ allowance\ benefit\ \+\ benefits|vigoro\ allowance\ benefits\ \+\ benefits|vigoro\ allowance\ benefit\ \&\ extras|vigoro\ allowance\ benefits\ \&\ extras|vigoro\ allowance\ benefit\ \+\ extras|vigoro\ allowance\ benefits\ \+\ extras|plus\ vigoro\ allowance\ benefit|plus\ vigoro\ allowance\ benefits|plus\ vigoro\ allowance\ benefit\ program|plus\ vigoro\ allowance\ benefits\ program|also\ vigoro\ allowance\ benefit|also\ vigoro\ allowance\ benefits|also\ vigoro\ allowance\ benefit\ program|also\ vigoro\ allowance\ benefits\ program|our\ vigoro\ allowance\ benefit\ scheme|our\ vigoro\ allowance\ benefits\ scheme|our\ vigoro\ allowance\ benefit\ perk|our\ vigoro\ allowance\ benefits\ perk|your\ vigoro\ allowance\ benefits\ program|your\ vigoro\ allowance\ benefits\ plan|your\ vigoro\ allowance\ benefit\ package|your\ vigoro\ allowance\ benefits\ package|your\ vigoro\ allowance\ benefit\ scheme|your\ vigoro\ allowance\ benefits\ scheme|your\ vigoro\ allowance\ benefit\ perk|your\ vigoro\ allowance\ benefits\ perk|the\ vigoro\ allowance\ benefits\ program|the\ vigoro\ allowance\ benefits\ scheme|the\ vigoro\ allowance\ benefits\ perk|a\ vigoro\ allowance\ benefits\ scheme|a\ vigoro\ allowance\ benefits\ perk|free\ vigoro\ allowance\ benefit\ package|free\ vigoro\ allowance\ benefits\ package|free\ vigoro\ allowance\ benefit\ scheme|free\ vigoro\ allowance\ benefits\ scheme|free\ vigoro\ allowance\ benefit\ perk|free\ vigoro\ allowance\ benefits\ perk|staff\ vigoro\ allowance\ benefits\ program|staff\ vigoro\ allowance\ benefit\ plan|staff\ vigoro\ allowance\ benefits\ plan|staff\ vigoro\ allowance\ benefit\ package|staff\ vigoro\ allowance\ benefits\ package|staff\ vigoro\ allowance\ benefit\ scheme|staff\ vigoro\ allowance\ benefits\ scheme|staff\ vigoro\ allowance\ benefit\ perk|staff\ vigoro\ allowance\ benefits\ perk|employee\ vigoro\ allowance\ benefits\ plan|employee\ vigoro\ allowance\ benefit\ package|employee\ vigoro\ allowance\ benefits\ package|employee\ vigoro\ allowance\ benefit\ scheme|employee\ vigoro\ allowance\ benefits\ scheme|employee\ vigoro\ allowance\ benefit\ perk|employee\ vigoro\ allowance\ benefits\ perk|monthly\ vigoro\ allowance\ benefit\ scheme|monthly\ vigoro\ allowance\ benefits\ scheme|monthly\ vigoro\ allowance\ benefit\ perk|monthly\ vigoro\ allowance\ benefits\ perk|annual\ vigoro\ allowance\ benefits\ program|annual\ vigoro\ allowance\ benefits\ plan|annual\ vigoro\ allowance\ benefits\ package|annual\ vigoro\ allowance\ benefit\ scheme|annual\ vigoro\ allowance\ benefits\ scheme|annual\ vigoro\ allowance\ benefit\ perk|annual\ vigoro\ allowance\ benefits\ perk|generous\ vigoro\ allowance\ benefits\ plan|generous\ vigoro\ allowance\ benefits\ package|generous\ vigoro\ allowance\ benefit\ scheme|generous\ vigoro\ allowance\ benefits\ scheme|generous\ vigoro\ allowance\ benefit\ perk|generous\ vigoro\ allowance\ benefits\ perk|paid\ vigoro\ allowance\ benefit\ program|paid\ vigoro\ allowance\ benefits\ program|paid\ vigoro\ allowance\ benefit\ plan|paid\ vigoro\ allowance\ benefits\ plan|paid\ vigoro\ allowance\ benefit\ package|paid\ vigoro\ allowance\ benefits\ package|paid\ vigoro\ allowance\ benefit\ scheme|paid\ vigoro\ allowance\ benefits\ scheme|paid\ vigoro\ allowance\ benefit\ perk|paid\ vigoro\ allowance\ benefits\ perk|includes\ vigoro\ allowance\ benefit\ program|includes\ vigoro\ allowance\ benefits\ program|includes\ vigoro\ allowance\ benefit\ plan|includes\ vigoro\ allowance\ benefits\ plan|includes\ vigoro\ allowance\ benefit\ package|includes\ vigoro\ allowance\ benefits\ package|includes\ vigoro\ allowance\ benefit\ scheme|includes\ vigoro\ allowance\ benefits\ scheme|includes\ vigoro\ allowance\ benefit\ perk|includes\ vigoro\ allowance\ benefits\ perk|with\ vigoro\ allowance\ benefit\ program|with\ vigoro\ allowance\ benefits\ program|with\ vigoro\ allowance\ benefit\ plan|with\ vigoro\ allowance\ benefits\ plan|with\ vigoro\ allowance\ benefit\ package|with\ vigoro\ allowance\ benefits\ package|with\ vigoro\ allowance\ benefit\ scheme|with\ vigoro\ allowance\ benefits\ scheme|with\ vigoro\ allowance\ benefit\ perk|with\ vigoro\ allowance\ benefits\ perk|vigoro\ allowance\ benefit\ for\ fiances|vigoro\ allowance\ benefits\ for\ fiances|vigoro\ allowance\ benefit\ for\ fiancees|vigoro\ allowance\ benefits\ for\ fiancees|vigoro\ allowance\ benefit\ for\ roommates|vigoro\ allowance\ benefits\ for\ roommates|vigoro\ allowance\ benefit\ for\ housemates|vigoro\ allowance\ benefits\ for\ housemates|vigoro\ allowance\ benefit\ for\ neighbors|vigoro\ allowance\ benefits\ for\ neighbors|vigoro\ allowance\ benefit\ for\ neighbours|vigoro\ allowance\ benefits\ for\ neighbours|vigoro\ allowance\ benefit\ for\ guests|vigoro\ allowance\ benefits\ for\ guests|vigoro\ allowance\ benefit\ for\ visitors|vigoro\ allowance\ benefits\ for\ visitors|vigoro\ allowance\ benefit\ lounge|vigoro\ allowance\ benefits\ lounge|vigoro\ allowance\ benefit\ room|vigoro\ allowance\ benefits\ room|vigoro\ allowance\ benefit\ space|vigoro\ allowance\ benefits\ space|vigoro\ allowance\ benefit\ area|vigoro\ allowance\ benefits\ area|vigoro\ allowance\ benefit\ zone|vigoro\ allowance\ benefits\ zone|vigoro\ allowance\ benefit\ corner|vigoro\ allowance\ benefits\ corner|vigoro\ allowance\ benefit\ hub|vigoro\ allowance\ benefits\ hub|vigoro\ allowance\ benefit\ club|vigoro\ allowance\ benefits\ club|vigoro\ allowance\ benefit\ \$4000|vigoro\ allowance\ benefits\ \$4000|vigoro\ allowance\ benefit\ worth\ \$4000|vigoro\ allowance\ benefits\ worth\ \$4000|vigoro\ allowance\ benefit\ up\ to\ \$4000|vigoro\ allowance\ benefits\ up\ to\ \$4000|vigoro\ allowance\ benefit\ \$725|vigoro\ allowance\ benefits\ \$725|vigoro\ allowance\ benefit\ \$775|vigoro\ allowance\ benefits\ \$775|vigoro\ allowance\ benefit\ every\ fortnight|vigoro\ allowance\ benefits\ every\ fortnight|vigoro\ allowance\ benefit\ fortnightly|vigoro\ allowance\ benefits\ fortnightly|vigoro\ allowance\ benefit\ biweekly|vigoro\ allowance\ benefits\ biweekly|vigoro\ allowance\ benefit\ every\ two\ weeks|vigoro\ allowance\ benefits\ every\ two\ weeks|vigoro\ allowance\ benefit\ every\ two\ months|vigoro\ allowance\ benefits\ every\ two\ months|vigoro\ allowance\ benefit\~|vigoro\ allowance\ benefits\~|vigoro\ allowance\ benefit\*|vigoro\ allowance\ benefits\*|vigoro\ allowance\ benefit\ for\ landlords|vigoro\ allowance\ benefits\ for\ landlords|vigoro\ allowance\ benefit\ for\ landladies|vigoro\ allowance\ benefits\ for\ landladies|vigoro\ allowance\ benefit\ for\ tenants|vigoro\ allowance\ benefits\ for\ tenants|vigoro\ allowance\ benefit\ for\ renters|vigoro\ allowance\ benefits\ for\ renters|vigoro\ allowance\ benefit\ for\ homeowners|vigoro\ allowance\ benefits\ for\ homeowners|vigoro\ allowance\ benefit\ for\ residents|vigoro\ allowance\ benefits\ for\ residents|vigoro\ allowance\ benefit\ for\ occupants|vigoro\ allowance\ benefits\ for\ occupants|vigoro\ allowance\ benefit\ for\ dwellers|vigoro\ allowance\ benefits\ for\ dwellers|vigoro\ allowance\ benefit\ for\ lodgers|vigoro\ allowance\ benefits\ for\ lodgers|vigoro\ allowance\ benefit\ for\ boarders|vigoro\ allowance\ benefits\ for\ boarders|vigoro\ allowance\ benefit\ arena|vigoro\ allowance\ benefits\ arena|vigoro\ allowance\ benefit\ stadium|vigoro\ allowance\ benefits\ stadium|vigoro\ allowance\ benefit\ venue|vigoro\ allowance\ benefits\ venue|vigoro\ allowance\ benefit\ campus|vigoro\ allowance\ benefits\ campus|vigoro\ allowance\ benefit\ facility|vigoro\ allowance\ benefits\ facility|vigoro\ allowance\ benefit\ complex|vigoro\ allowance\ benefits\ complex|vigoro\ allowance\ benefit\ pavilion|vigoro\ allowance\ benefits\ pavilion|vigoro\ allowance\ benefit\ terrace|vigoro\ allowance\ benefits\ terrace|vigoro\ allowance\ benefit\ balcony|vigoro\ allowance\ benefits\ balcony|vigoro\ allowance\ benefit\ deck|vigoro\ allowance\ benefits\ deck|vigoro\ allowance\ benefit\ patio|vigoro\ allowance\ benefits\ patio|vigoro\ allowance\ benefit\ \$4500|vigoro\ allowance\ benefits\ \$4500|vigoro\ allowance\ benefit\ worth\ \$4500|vigoro\ allowance\ benefits\ worth\ \$4500|vigoro\ allowance\ benefit\ up\ to\ \$4500|vigoro\ allowance\ benefits\ up\ to\ \$4500|vigoro\ allowance\ benefit\ \$825|vigoro\ allowance\ benefits\ \$825|vigoro\ allowance\ benefit\ \$875|vigoro\ allowance\ benefits\ \$875|vigoro\ allowance\ benefit\ each\ quarter|vigoro\ allowance\ benefits\ each\ quarter|vigoro\ allowance\ benefit\ per\ quarter|vigoro\ allowance\ benefits\ per\ quarter|vigoro\ allowance\ benefit\ every\ semester|vigoro\ allowance\ benefits\ every\ semester|vigoro\ allowance\ benefit\ each\ semester|vigoro\ allowance\ benefits\ each\ semester|vigoro\ allowance\ benefit\ per\ semester|vigoro\ allowance\ benefits\ per\ semester|vigoro\ allowance\ benefit\ every\ trimester|vigoro\ allowance\ benefits\ every\ trimester|vigoro\ allowance\ benefit\^|vigoro\ allowance\ benefits\^|vigoro\ allowance\ benefit\#|vigoro\ allowance\ benefits\#|vigoro\ allowance\ benefit@|vigoro\ allowance\ benefits@|•vigoro\ allowance\ benefit|•vigoro\ allowance\ benefits|\*\ vigoro\ allowance\ benefit|\*\ vigoro\ allowance\ benefits|>\ vigoro\ allowance\ benefit|>\ vigoro\ allowance\ benefits|—\ vigoro\ allowance\ benefit|—\ vigoro\ allowance\ benefits|–\ vigoro\ allowance\ benefit|–\ vigoro\ allowance\ benefits|enjoy\ vigoro\ allowance\ benefit|enjoy\ vigoro\ allowance\ benefits|enjoy\ vigoro\ allowance\ benefit\ program|enjoy\ vigoro\ allowance\ benefits\ program|get\ vigoro\ allowance\ benefit|get\ vigoro\ allowance\ benefits|get\ vigoro\ allowance\ benefit\ program|get\ vigoro\ allowance\ benefits\ program|receive\ vigoro\ allowance\ benefit|receive\ vigoro\ allowance\ benefits|receive\ vigoro\ allowance\ benefit\ program|receive\ vigoro\ allowance\ benefits\ program|offering\ vigoro\ allowance\ benefit|offering\ vigoro\ allowance\ benefits|offering\ vigoro\ allowance\ benefit\ program|offering\ vigoro\ allowance\ benefits\ program|providing\ vigoro\ allowance\ benefit|providing\ vigoro\ allowance\ benefits|providing\ vigoro\ allowance\ benefit\ program|providing\ vigoro\ allowance\ benefits\ program|featuring\ vigoro\ allowance\ benefit|featuring\ vigoro\ allowance\ benefits|featuring\ vigoro\ allowance\ benefit\ program|featuring\ vigoro\ allowance\ benefits\ program|vigoro\ allowance\ benefit\ \&\ rewards|vigoro\ allowance\ benefits\ \&\ rewards|vigoro\ allowance\ benefit\ \+\ rewards|vigoro\ allowance\ benefits\ \+\ rewards|vigoro\ allowance\ benefit\ \&\ savings|vigoro\ allowance\ benefits\ \&\ savings|vigoro\ allowance\ benefit\ \+\ savings|vigoro\ allowance\ benefits\ \+\ savings|vigoro\ allowance\ benefit\ \&\ discounts|vigoro\ allowance\ benefits\ \&\ discounts|vigoro\ allowance\ benefit\ \+\ discounts|vigoro\ allowance\ benefits\ \+\ discounts|‹vigoro\ allowance\ benefit›|‹vigoro\ allowance\ benefits›|„vigoro\ allowance\ benefit“|„vigoro\ allowance\ benefits“|〈vigoro\ allowance\ benefit〉|〈vigoro\ allowance\ benefits〉|​vigoro\ allowance\ benefit|​vigoro\ allowance\ benefits|vigoro\ allowance\ benefit​|vigoro\ allowance\ benefits​|⁠vigoro\ allowance\ benefit|⁠vigoro\ allowance\ benefits|vigoro\ allowance\ benefit⁠|vigoro\ allowance\ benefits⁠|﻿vigoro\ allowance\ benefit|﻿vigoro\ allowance\ benefits|vigoro\ allowance\ benefit﻿|vigoro\ allowance\ benefits﻿|great\ vigoro\ allowance\ benefit|great\ vigoro\ allowance\ benefits|great\ vigoro\ allowance\ benefit\ program|discounted\ vigoro\ allowance\ benefit|discounted\ vigoro\ allowance\ benefits|discounted\ vigoro\ allowance\ benefit\ program|employer\-paid\ vigoro\ allowance\ benefit|employer\-paid\ vigoro\ allowance\ benefits|employer\-paid\ vigoro\ allowance\ benefit\ program|company\-paid\ vigoro\ allowance\ benefit|company\-paid\ vigoro\ allowance\ benefits|company\-paid\ vigoro\ allowance\ benefit\ program|exclusive\ vigoro\ allowance\ benefit|exclusive\ vigoro\ allowance\ benefits|exclusive\ vigoro\ allowance\ benefit\ program|premium\ vigoro\ allowance\ benefit|premium\ vigoro\ allowance\ benefits|premium\ vigoro\ allowance\ benefit\ program|vigoro\ allowance\ benefit\ after\ probation|vigoro\ allowance\ benefits\ after\ probation|vigoro\ allowance\ benefit\ for\ part\-time\ employees|vigoro\ allowance\ benefits\ for\ part\-time\ employees|vigoro\ allowance\ benefit\ for\ full\-time\ employees|vigoro\ allowance\ benefits\ for\ full\-time\ employees|vigoro\ allowance\ benefit\?\?|vigoro\ allowance\ benefits\?\?|vigoro\ allowance\ benefits!\?|vigoro\ allowance\ benefit\ for\ customers|vigoro\ allowance\ benefits\ for\ customers|vigoro\ allowance\ benefit\ for\ clients|vigoro\ allowance\ benefits\ for\ clients|vigoro\ allowance\ benefits\ for\ members|vigoro\ allowance\ benefit\ for\ subscribers|vigoro\ allowance\ benefits\ for\ subscribers|vigoro\ allowance\ benefit\ for\ patrons|vigoro\ allowance\ benefits\ for\ patrons|vigoro\ allowance\ benefit\ for\ shoppers|vigoro\ allowance\ benefits\ for\ shoppers|vigoro\ allowance\ benefit\ for\ buyers|vigoro\ allowance\ benefits\ for\ buyers|vigoro\ allowance\ benefit\ for\ users|vigoro\ allowance\ benefits\ for\ users|vigoro\ allowance\ benefit\ studio|vigoro\ allowance\ benefits\ studio|vigoro\ allowance\ benefit\ gymnasium|vigoro\ allowance\ benefits\ gymnasium|vigoro\ allowance\ benefit\ courtyard|vigoro\ allowance\ benefits\ courtyard|vigoro\ allowance\ benefit\ garden|vigoro\ allowance\ benefits\ garden|vigoro\ allowance\ benefit\ rooftop|vigoro\ allowance\ benefits\ rooftop|vigoro\ allowance\ benefit\ clubhouse|vigoro\ allowance\ benefits\ clubhouse|vigoro\ allowance\ benefit\ lodge|vigoro\ allowance\ benefits\ lodge|vigoro\ allowance\ benefit\ resort|vigoro\ allowance\ benefits\ resort|vigoro\ allowance\ benefit\ \$5000|vigoro\ allowance\ benefits\ \$5000|vigoro\ allowance\ benefit\ worth\ \$5000|vigoro\ allowance\ benefits\ worth\ \$5000|vigoro\ allowance\ benefit\ up\ to\ \$5000|vigoro\ allowance\ benefits\ up\ to\ \$5000|vigoro\ allowance\ benefit\ \$925|vigoro\ allowance\ benefits\ \$925|vigoro\ allowance\ benefit\ \$975|vigoro\ allowance\ benefits\ \$975|vigoro\ allowance\ benefit\ per\ annum|vigoro\ allowance\ benefits\ per\ annum|vigoro\ allowance\ benefit\ each\ trimester|vigoro\ allowance\ benefits\ each\ trimester|vigoro\ allowance\ benefit\ per\ trimester|vigoro\ allowance\ benefits\ per\ trimester|vigoro\ allowance\ benefit\ every\ academic\ year|vigoro\ allowance\ benefits\ every\ academic\ year|vigoro\ allowance\ benefit\ each\ academic\ year|vigoro\ allowance\ benefits\ each\ academic\ year|claim\ vigoro\ allowance\ benefit|claim\ vigoro\ allowance\ benefits|redeem\ vigoro\ allowance\ benefit|redeem\ vigoro\ allowance\ benefits|unlock\ vigoro\ allowance\ benefit|unlock\ vigoro\ allowance\ benefits|access\ vigoro\ allowance\ benefit|access\ vigoro\ allowance\ benefits|explore\ vigoro\ allowance\ benefit|explore\ vigoro\ allowance\ benefits|discover\ vigoro\ allowance\ benefit|discover\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ \&\ bonuses|vigoro\ allowance\ benefits\ \&\ bonuses|vigoro\ allowance\ benefit\ \+\ bonuses|vigoro\ allowance\ benefits\ \+\ bonuses|vigoro\ allowance\ benefit\ \&\ offers|vigoro\ allowance\ benefits\ \&\ offers|vigoro\ allowance\ benefit\ \+\ offers|vigoro\ allowance\ benefits\ \+\ offers|vigoro\ allowance\ benefit\ \&\ deals|vigoro\ allowance\ benefits\ \&\ deals|vigoro\ allowance\ benefit\ \+\ deals|vigoro\ allowance\ benefits\ \+\ deals|《vigoro\ allowance\ benefit》|《vigoro\ allowance\ benefits》|「vigoro\ allowance\ benefit」|「vigoro\ allowance\ benefits」|【vigoro\ allowance\ benefit】|【vigoro\ allowance\ benefits】|vigoro\ allowance\ benefit%|vigoro\ allowance\ benefits%|amazing\ vigoro\ allowance\ benefit|amazing\ vigoro\ allowance\ benefits|amazing\ vigoro\ allowance\ benefit\ program|wonderful\ vigoro\ allowance\ benefit|wonderful\ vigoro\ allowance\ benefits|wonderful\ vigoro\ allowance\ benefit\ program|outstanding\ vigoro\ allowance\ benefit|outstanding\ vigoro\ allowance\ benefits|outstanding\ vigoro\ allowance\ benefit\ program|exceptional\ vigoro\ allowance\ benefit|exceptional\ vigoro\ allowance\ benefits|exceptional\ vigoro\ allowance\ benefit\ program|special\ vigoro\ allowance\ benefit|special\ vigoro\ allowance\ benefits|special\ vigoro\ allowance\ benefit\ program|unique\ vigoro\ allowance\ benefit|unique\ vigoro\ allowance\ benefits|unique\ vigoro\ allowance\ benefit\ program|\$200\ vigoro\ allowance\ benefit|\$200\ vigoro\ allowance\ benefits|\$500\ vigoro\ allowance\ benefit|\$500\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ up\ to\ \$500|vigoro\ allowance\ benefits\ up\ to\ \$500|vigoro\ allowance\ benefit\ on\ fridays|vigoro\ allowance\ benefits\ on\ fridays|vigoro\ allowance\ benefit\ on\ weekends|vigoro\ allowance\ benefits\ on\ weekends|vigoro\ allowance\ benefit\ every\ friday|vigoro\ allowance\ benefit\ each\ friday|vigoro\ allowance\ benefit\ for\ athletes|vigoro\ allowance\ benefits\ for\ athletes|vigoro\ allowance\ benefit\ for\ players|vigoro\ allowance\ benefits\ for\ players|vigoro\ allowance\ benefit\ for\ coaches|vigoro\ allowance\ benefits\ for\ coaches|vigoro\ allowance\ benefit\ for\ referees|vigoro\ allowance\ benefits\ for\ referees|vigoro\ allowance\ benefit\ for\ spectators|vigoro\ allowance\ benefits\ for\ spectators|vigoro\ allowance\ benefit\ for\ fans|vigoro\ allowance\ benefits\ for\ fans|vigoro\ allowance\ benefit\ for\ supporters|vigoro\ allowance\ benefits\ for\ supporters|vigoro\ allowance\ benefit\ field|vigoro\ allowance\ benefits\ field|vigoro\ allowance\ benefit\ court|vigoro\ allowance\ benefits\ court|vigoro\ allowance\ benefit\ pitch|vigoro\ allowance\ benefits\ pitch|vigoro\ allowance\ benefit\ rink|vigoro\ allowance\ benefits\ rink|vigoro\ allowance\ benefit\ pool|vigoro\ allowance\ benefits\ pool|vigoro\ allowance\ benefit\ track|vigoro\ allowance\ benefits\ track|vigoro\ allowance\ benefit\ trail|vigoro\ allowance\ benefits\ trail|vigoro\ allowance\ benefit\ beach|vigoro\ allowance\ benefits\ beach|vigoro\ allowance\ benefit\ \$5500|vigoro\ allowance\ benefits\ \$5500|vigoro\ allowance\ benefit\ worth\ \$5500|vigoro\ allowance\ benefits\ worth\ \$5500|vigoro\ allowance\ benefit\ up\ to\ \$5500|vigoro\ allowance\ benefits\ up\ to\ \$5500|vigoro\ allowance\ benefit\ \$1025|vigoro\ allowance\ benefits\ \$1025|vigoro\ allowance\ benefit\ \$1075|vigoro\ allowance\ benefits\ \$1075|vigoro\ allowance\ benefit\ each\ season|vigoro\ allowance\ benefits\ each\ season|vigoro\ allowance\ benefit\ per\ season|vigoro\ allowance\ benefits\ per\ season|vigoro\ allowance\ benefit\ every\ term|vigoro\ allowance\ benefits\ every\ term|vigoro\ allowance\ benefit\ each\ term|vigoro\ allowance\ benefits\ each\ term|vigoro\ allowance\ benefit\ per\ term|vigoro\ allowance\ benefits\ per\ term|join\ vigoro\ allowance\ benefit|join\ vigoro\ allowance\ benefits|try\ vigoro\ allowance\ benefit|try\ vigoro\ allowance\ benefits|book\ vigoro\ allowance\ benefit|book\ vigoro\ allowance\ benefits|reserve\ vigoro\ allowance\ benefit|reserve\ vigoro\ allowance\ benefits|schedule\ vigoro\ allowance\ benefit|schedule\ vigoro\ allowance\ benefits|attend\ vigoro\ allowance\ benefit|attend\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ \&\ prizes|vigoro\ allowance\ benefits\ \&\ prizes|vigoro\ allowance\ benefit\ \+\ prizes|vigoro\ allowance\ benefits\ \+\ prizes|vigoro\ allowance\ benefit\ \&\ gifts|vigoro\ allowance\ benefits\ \&\ gifts|vigoro\ allowance\ benefit\ \+\ gifts|vigoro\ allowance\ benefits\ \+\ gifts|vigoro\ allowance\ benefit\ \&\ treats|vigoro\ allowance\ benefits\ \&\ treats|vigoro\ allowance\ benefit\ \+\ treats|vigoro\ allowance\ benefits\ \+\ treats|〔vigoro\ allowance\ benefit〕|〔vigoro\ allowance\ benefits〕|『vigoro\ allowance\ benefit』|『vigoro\ allowance\ benefits』|vigoro\ allowance\ benefit_|vigoro\ allowance\ benefits_|vigoro\ allowance\ benefit>|vigoro\ allowance\ benefits>|our\ weekly\ vigoro\ allowance\ benefit|our\ weekly\ vigoro\ allowance\ benefits|our\ monthly\ vigoro\ allowance\ benefit|our\ monthly\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefits\ of\ \$75|weekly\ vigoro\ allowance\ benefits\ package|vigoro\ allowance\ benefit\ for\ casual\ staff|vigoro\ allowance\ benefits\ for\ casual\ staff|vigoro\ allowance\ benefit\ for\ agency\ staff|vigoro\ allowance\ benefits\ for\ agency\ staff|vigoro\ allowance\ benefit\ for\ associates|vigoro\ allowance\ benefits\ for\ associates|vigoro\ allowance\ benefit\ for\ consultants|vigoro\ allowance\ benefits\ for\ consultants|vigoro\ allowance\ benefit\ for\ bar\ staff|vigoro\ allowance\ benefits\ for\ bar\ staff|vigoro\ allowance\ benefit\ for\ leadership|vigoro\ allowance\ benefits\ for\ leadership|vigoro\ allowance\ benefit\ for\ supervisors|vigoro\ allowance\ benefits\ for\ supervisors|vigoro\ allowance\ benefit\ of\ 200\ dollars|vigoro\ allowance\ benefits\ of\ 200\ dollars|vigoro\ allowance\ benefit\ for\ employees\ only|vigoro\ allowance\ benefits\ for\ employees\ only|vigoro\ allowance\ benefit\ up\ to\ \$50|vigoro\ allowance\ benefits\ up\ to\ \$50|vigoro\ allowance\ benefit\ \$50|vigoro\ allowance\ benefits\ \$50|vigoro\ allowance\ benefit\ \-\ free|vigoro\ allowance\ benefits\ \-\ free|vigoro\ allowance\ benefit\ starting\ now|vigoro\ allowance\ benefits\ starting\ now|unlimited\ vigoro\ allowance\ benefit|unlimited\ vigoro\ allowance\ benefits|unlimited\ vigoro\ allowance\ benefit\ program|full\ vigoro\ allowance\ benefit|full\ vigoro\ allowance\ benefits|full\ vigoro\ allowance\ benefit\ program|comprehensive\ vigoro\ allowance\ benefit|comprehensive\ vigoro\ allowance\ benefits|comprehensive\ vigoro\ allowance\ benefit\ program|onsite\ vigoro\ allowance\ benefit|onsite\ vigoro\ allowance\ benefits|onsite\ vigoro\ allowance\ benefit\ program|on\-site\ vigoro\ allowance\ benefit|on\-site\ vigoro\ allowance\ benefits|on\-site\ vigoro\ allowance\ benefit\ program|vigoro\ allowance\ benefit\ programme|vigoro\ allowance\ benefits\ programme|vigoro\ allowance\ benefit\ programmes|vigoro\ allowance\ benefit\ \(annual\)|vigoro\ allowance\ benefits\ \(annual\)|vigoro\ allowance\ benefit\ covered|vigoro\ allowance\ benefits\ covered|vigoro\ allowance\ benefit\ upon\ joining|vigoro\ allowance\ benefits\ upon\ joining|vigoro\ allowance\ benefit\ on\ joining|vigoro\ allowance\ benefit\ when\ you\ join|vigoro\ allowance\ benefit\ program:|vigoro\ allowance\ benefit\ program\?|vigoro\ allowance\ benefits\ program:|\*\*vigoro\ allowance\ benefit\ program\*\*|\*vigoro\ allowance\ benefit\ program\*|vigoro\ allowance\ benefit\ deals|vigoro\ allowance\ benefit\ offers|vigoro\ allowance\ benefits\ deals|vigoro\ allowance\ benefits\ offers|vigoro\ allowance\ benefit\ included\?|vigoro\ allowance\ benefits\ included\?|vigoro\ allowance\ benefit\ guaranteed|vigoro\ allowance\ benefits\ guaranteed|vigoro\ allowance\ benefit\ on\ us|vigoro\ allowance\ benefits\ on\ us|vigoro\ allowance\ benefit\ too|vigoro\ allowance\ benefits\ too|vigoro\ allowance\ benefit\ in\ pay|vigoro\ allowance\ benefits\ in\ pay|vigoro\ allowance\ benefit\ \(level\ 2\)|vigoro\ allowance\ benefits\ \(level\ 2\)|vigoro\ allowance\ benefit\ level\ 2|vigoro\ allowance\ benefits\ level\ 2|vigoro\ allowance\ benefit\ \(level\ 3\)|vigoro\ allowance\ benefit\ level\ 3|vigoro\ allowance\ benefit\ \(optional\)|vigoro\ allowance\ benefits\ \(optional\)|vigoro\ allowance\ benefit\ \(voluntary\)|vigoro\ allowance\ benefits\ \(voluntary\)|vigoro\ allowance\ benefit\ \(elective\)|vigoro\ allowance\ benefits\ \(elective\)|vigoro\ allowance\ benefit\ \(extra\)|vigoro\ allowance\ benefits\ \(extra\)|vigoro\ allowance\ benefit\ \(bonus\)|vigoro\ allowance\ benefits\ \(bonus\)|vigoro\ allowance\ benefit\ \(additional\)|vigoro\ allowance\ benefits\ \(additional\)|vigoro\ allowance\ benefit\ \(available\)|vigoro\ allowance\ benefits\ \(available\)|vigoro\ allowance\ benefit\ \(offered\)|vigoro\ allowance\ benefits\ \(offered\)|vigoro\ allowance\ benefit\ \(provided\)|vigoro\ allowance\ benefits\ \(provided\)|vigoro\ allowance\ benefit\ \(complimentary\)|vigoro\ allowance\ benefits\ \(complimentary\)|vigoro\ allowance\ benefit\ \(free\ of\ charge\)|vigoro\ allowance\ benefits\ \(free\ of\ charge\)|vigoro\ allowance\ benefit\ \(at\ no\ cost\)|vigoro\ allowance\ benefits\ \(at\ no\ cost\)|vigoro\ allowance\ benefit\ \(where\ applicable\)|vigoro\ allowance\ benefits\ \(where\ applicable\)|vigoro\ allowance\ benefit\ \(subject\ to\ availability\)|vigoro\ allowance\ benefits\ \(subject\ to\ availability\)|vigoro\ allowance\ benefit\ \(terms\ apply\)|vigoro\ allowance\ benefits\ \(terms\ apply\)|vigoro\ allowance\ benefit\ optional|vigoro\ allowance\ benefits\ optional|optional\ vigoro\ allowance\ benefit|optional\ vigoro\ allowance\ benefits|vigoro\ allowance\ optional\ benefit|vigoro\ allowance\ optional\ benefits|vigoro\ allowance\ benefit\ as\ an\ extra|vigoro\ allowance\ benefits\ as\ an\ extra|vigoro\ allowance\ benefit\ as\ a\ bonus|vigoro\ allowance\ benefits\ as\ a\ bonus|vigoro\ allowance\ benefit\ where\ applicable|vigoro\ allowance\ benefits\ where\ applicable|vigoro\ allowance\ benefit\ subject\ to\ availability|vigoro\ allowance\ benefits\ subject\ to\ availability|vigoro\ allowance\ benefit\ terms\ apply|vigoro\ allowance\ benefits\ terms\ apply|vigoro\ allowance\ benefit\ at\ no\ extra\ cost|vigoro\ allowance\ benefits\ at\ no\ extra\ cost|vigoro\ allowance\ benefit\ free\ of\ charge|vigoro\ allowance\ benefits\ free\ of\ charge|vigoro\ allowance\ benefit\ at\ no\ charge|vigoro\ allowance\ benefits\ at\ no\ charge|vigoro\ allowance\ benefit\ as\ part\ of\ compensation|vigoro\ allowance\ benefits\ as\ part\ of\ compensation|vigoro\ allowance\ benefit\ available\ now|vigoro\ allowance\ benefits\ available\ now|vigoro\ allowance\ benefit\ to\ employees|vigoro\ allowance\ benefits\ to\ employees|vigoro\ allowance\ benefit\ offering|vigoro\ allowance\ benefits\ offering|vigoro\ allowance\ benefit\ as\ well|vigoro\ allowance\ benefits\ as\ well|vigoro\ allowance\ benefit\ daily|vigoro\ allowance\ benefits\ daily|vigoro\ allowance\ benefit\ at\ work|vigoro\ allowance\ benefits\ at\ work|vigoro\ allowance\ benefit\ on\ site|vigoro\ allowance\ benefits\ on\ site|vigoro\ allowance\ benefit\ program\ at\ work|vigoro\ allowance\ benefit\ program\ on\ site|vigoro\ allowance\ benefit—included|vigoro\ allowance\ benefits—included|vigoro\ allowance\ benefit\ \&\ program|vigoro\ allowance\ benefits\ \&\ program|vigoro\ allowance\ benefit\ \(no\ cost\)|vigoro\ allowance\ benefits\ \(no\ cost\)|vigoro\ allowance\ benefit\ for\ the\ season|vigoro\ allowance\ benefits\ for\ the\ season|vigoro\ allowance\ benefit\ annual|vigoro\ allowance\ benefits\ annual|eligible\ for\ vigoro\ allowance\ benefit|eligible\ for\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ eligible|vigoro\ allowance\ benefits\ eligible|free\ vigoro\ allowance\ benefit\ \(optional\)|free\ vigoro\ allowance\ benefits\ \(optional\)|vigoro\ allowance\ benefit\ \(perk\)|vigoro\ allowance\ benefits\ \(perk\)|vigoro\ allowance\ benefit\ \(yearly\)|vigoro\ allowance\ benefits\ \(yearly\)|vigoro\ allowance\ benefit\ \(seasonal\)|vigoro\ allowance\ benefits\ \(seasonal\)|vigoro\ allowance\ benefit\ \(unlimited\)|vigoro\ allowance\ benefits\ \(unlimited\)|vigoro\ allowance\ benefit\ \(for\ all\)|vigoro\ allowance\ benefits\ \(for\ all\)|vigoro\ allowance\ benefit\ \(season\)|vigoro\ allowance\ benefits\ \(season\)|vigoro\ allowance\ benefit\ for\ cousin|vigoro\ allowance\ benefits\ for\ cousin|vigoro\ allowance\ benefit\ for\ son|vigoro\ allowance\ benefits\ for\ son|vigoro\ allowance\ benefit\ for\ daughter|vigoro\ allowance\ benefits\ for\ daughter|vigoro\ allowance\ benefit\ for\ brother|vigoro\ allowance\ benefits\ for\ brother|vigoro\ allowance\ benefit\ for\ sister|vigoro\ allowance\ benefits\ for\ sister|vigoro\ allowance\ benefit\ for\ husband|vigoro\ allowance\ benefits\ for\ husband|vigoro\ allowance\ benefit\ for\ wife|vigoro\ allowance\ benefits\ for\ wife|vigoro\ allowance\ benefit\ for\ niece|vigoro\ allowance\ benefits\ for\ niece|vigoro\ allowance\ benefit\ for\ nephew|vigoro\ allowance\ benefits\ for\ nephew|vigoro\ allowance\ benefit\ for\ uncle|vigoro\ allowance\ benefits\ for\ uncle|vigoro\ allowance\ benefit\ for\ aunt|vigoro\ allowance\ benefits\ for\ aunt|vigoro\ allowance\ benefit\ for\ grandchild|vigoro\ allowance\ benefits\ for\ grandchild|vigoro\ allowance\ benefit\ for\ sibling|vigoro\ allowance\ benefits\ for\ sibling|vigoro\ allowance\ benefit\ for\ parent|vigoro\ allowance\ benefits\ for\ parent|vigoro\ allowance\ benefit\ for\ mother|vigoro\ allowance\ benefits\ for\ mother|vigoro\ allowance\ benefit\ for\ father|vigoro\ allowance\ benefits\ for\ father|vigoro\ allowance\ benefit\ for\ child|vigoro\ allowance\ benefits\ for\ child|vigoro\ allowance\ benefit\ for\ spouse|vigoro\ allowance\ benefits\ for\ spouse|vigoro\ allowance\ benefit\ for\ partner|vigoro\ allowance\ benefits\ for\ partner|vigoro\ allowance\ benefit\ for\ dependent|vigoro\ allowance\ benefits\ for\ dependent|vigoro\ allowance\ benefit\ for\ retiree|vigoro\ allowance\ benefits\ for\ retiree|vigoro\ allowance\ benefit\ for\ veteran|vigoro\ allowance\ benefits\ for\ veteran|vigoro\ allowance\ benefit\ for\ senior|vigoro\ allowance\ benefits\ for\ senior|vigoro\ allowance\ benefit\ for\ grandparent|vigoro\ allowance\ benefits\ for\ grandparent|vigoro\ allowance\ benefit\ for\ toddler|vigoro\ allowance\ benefits\ for\ toddler|vigoro\ allowance\ benefit\ for\ infant|vigoro\ allowance\ benefits\ for\ infant|vigoro\ allowance\ benefit\ for\ baby|vigoro\ allowance\ benefits\ for\ baby|vigoro\ allowance\ benefit\ for\ teen|vigoro\ allowance\ benefits\ for\ teen|vigoro\ allowance\ benefit\ for\ teenager|vigoro\ allowance\ benefits\ for\ teenager|vigoro\ allowance\ benefit\ for\ adult|vigoro\ allowance\ benefits\ for\ adult|vigoro\ allowance\ benefit\ for\ woman|vigoro\ allowance\ benefits\ for\ woman|vigoro\ allowance\ benefit\ for\ man|vigoro\ allowance\ benefits\ for\ man|vigoro\ allowance\ benefit\ for\ girl|vigoro\ allowance\ benefits\ for\ girl|vigoro\ allowance\ benefit\ for\ boy|vigoro\ allowance\ benefits\ for\ boy|vigoro\ allowance\ benefit\ for\ your\ family|vigoro\ allowance\ benefits\ for\ your\ family|vigoro\ allowance\ benefit\ for\ family|vigoro\ allowance\ benefits\ for\ family|vigoro\ allowance\ benefit\ for\ your\ friends|vigoro\ allowance\ benefits\ for\ your\ friends|vigoro\ allowance\ benefit\ program\ included|vigoro\ allowance\ benefits\ program\ included|vigoro\ allowance\ benefit\ package\ included|vigoro\ allowance\ benefits\ package\ included|vigoro\ allowance\ benefit\ plan\ included|vigoro\ allowance\ benefits\ plan\ included|vigoro\ allowance\ benefit\ for\ coworkers|vigoro\ allowance\ benefits\ for\ coworkers|vigoro\ allowance\ benefit\ for\ co\-workers|vigoro\ allowance\ benefits\ for\ co\-workers|vigoro\ allowance\ benefit\ for\ coworker|vigoro\ allowance\ benefits\ for\ coworker|vigoro\ allowance\ benefit\ tomorrow|vigoro\ allowance\ benefits\ tomorrow|vigoro\ allowance\ benefit\ forever|vigoro\ allowance\ benefits\ forever|vigoro\ allowance\ benefit\ plus|vigoro\ allowance\ benefits\ plus|vigoro\ allowance\ benefit\ tonight|vigoro\ allowance\ benefits\ tonight|vigoro\ allowance\ benefit\ always|vigoro\ allowance\ benefits\ always|vigoro\ allowance\ benefit\ gym|vigoro\ allowance\ benefits\ gym|vigoro\ allowance\ benefit\ \(gym\)|vigoro\ allowance\ benefits\ \(gym\)|vigoro\ allowance\ benefit\ for\ friend|vigoro\ allowance\ benefits\ for\ friend|vigoro\ allowance\ benefit\ for\ friends|vigoro\ allowance\ benefits\ for\ friends|vigoro\ allowance\ benefit\ for\ grandma|vigoro\ allowance\ benefits\ for\ grandma|vigoro\ allowance\ benefit\ for\ grandpa|vigoro\ allowance\ benefits\ for\ grandpa|vigoro\ allowance\ benefit\ for\ roommate|vigoro\ allowance\ benefits\ for\ roommate|vigoro\ allowance\ benefit\ for\ boyfriend|vigoro\ allowance\ benefits\ for\ boyfriend|vigoro\ allowance\ benefit\ for\ girlfriend|vigoro\ allowance\ benefits\ for\ girlfriend|vigoro\ allowance\ benefit\ of\ \$650|vigoro\ allowance\ benefits\ of\ \$650|vigoro\ allowance\ benefit\ worth\ \$650|vigoro\ allowance\ benefits\ worth\ \$650|vigoro\ allowance\ benefit\ up\ to\ \$650|vigoro\ allowance\ benefits\ up\ to\ \$650|vigoro\ allowance\ benefit\ \$650|vigoro\ allowance\ benefits\ \$650|vigoro\ allowance\ benefit\ of\ \$750|vigoro\ allowance\ benefits\ of\ \$750|vigoro\ allowance\ benefit\ worth\ \$750|vigoro\ allowance\ benefits\ worth\ \$750|vigoro\ allowance\ benefit\ up\ to\ \$750|vigoro\ allowance\ benefits\ up\ to\ \$750|vigoro\ allowance\ benefit\ \$750|vigoro\ allowance\ benefits\ \$750|vigoro\ allowance\ benefit\ of\ \$850|vigoro\ allowance\ benefits\ of\ \$850|vigoro\ allowance\ benefit\ worth\ \$850|vigoro\ allowance\ benefits\ worth\ \$850|vigoro\ allowance\ benefit\ up\ to\ \$850|vigoro\ allowance\ benefits\ up\ to\ \$850|vigoro\ allowance\ benefit\ \$850|vigoro\ allowance\ benefits\ \$850|vigoro\ allowance\ benefit\ \(pool\)|vigoro\ allowance\ benefits\ \(pool\)|vigoro\ allowance\ benefit\ \(court\)|vigoro\ allowance\ benefits\ \(court\)|vigoro\ allowance\ benefit\ \(field\)|vigoro\ allowance\ benefits\ \(field\)|vigoro\ allowance\ benefit\ \(track\)|vigoro\ allowance\ benefits\ \(track\)|vigoro\ allowance\ benefit\ \(rink\)|vigoro\ allowance\ benefits\ \(rink\)|vigoro\ allowance\ benefit\ \(studio\)|vigoro\ allowance\ benefits\ \(studio\)|vigoro\ allowance\ benefit"|vigoro\ allowance\ benefits"|vigoro\ allowance\ benefit'|vigoro\ allowance\ benefits'|vigoro\ allowance\ benefit\]|vigoro\ allowance\ benefits\]|vigoro\ allowance\ benefit\}|vigoro\ allowance\ benefits\}|vigoro\ allowance\ benefit”|vigoro\ allowance\ benefits”|vigoro\ allowance\ benefit’|vigoro\ allowance\ benefits’|vigoro\ allowance\ benefit»|vigoro\ allowance\ benefits»|employer\ vigoro\ allowance\ benefit|employer\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ paid|vigoro\ allowance\ benefits\ paid|vigoro\ allowance\ benefit\ quarterly|vigoro\ allowance\ benefits\ quarterly|vigoro\ allowance\ benefit\ 2x\ a\ month|vigoro\ allowance\ benefits\ 2x\ a\ month|vigoro\ allowance\ benefit\ 2x\ per\ month|vigoro\ allowance\ benefits\ 2x\ per\ month|vigoro\ allowance\ benefit\ 2x\ monthly|vigoro\ allowance\ benefits\ 2x\ monthly|\-\ vigoro\ allowance\ benefit|\-\ vigoro\ allowance\ benefits|•\ vigoro\ allowance\ benefit|•\ vigoro\ allowance\ benefits|·\ vigoro\ allowance\ benefit|·\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ —|vigoro\ allowance\ benefits\ —|vigoro\ allowance\ benefit\ •|vigoro\ allowance\ benefits\ •|vigoro\ allowance\ benefit\ \(sauna\)|vigoro\ allowance\ benefits\ \(sauna\)|vigoro\ allowance\ benefit\ \(spa\)|vigoro\ allowance\ benefits\ \(spa\)|vigoro\ allowance\ benefit\ sauna|vigoro\ allowance\ benefits\ sauna|vigoro\ allowance\ benefit\ spa|vigoro\ allowance\ benefits\ spa|vigoro\ allowance\ benefit\ for\ pets|vigoro\ allowance\ benefits\ for\ pets|vigoro\ allowance\ benefit\ for\ pet|vigoro\ allowance\ benefits\ for\ pet|vigoro\ allowance\ benefit\ plus\ perks|vigoro\ allowance\ benefits\ plus\ perks|vigoro\ allowance\ benefit\ plus\ benefits|vigoro\ allowance\ benefits\ plus\ benefits|vigoro\ allowance\ benefit\ plus\ extras|vigoro\ allowance\ benefits\ plus\ extras|vigoro\ allowance\ benefit\ plus\ rewards|vigoro\ allowance\ benefits\ plus\ rewards|vigoro\ allowance\ benefit\ plus\ bonuses|vigoro\ allowance\ benefits\ plus\ bonuses|vigoro\ allowance\ benefit\ of\ \$450|vigoro\ allowance\ benefits\ of\ \$450|vigoro\ allowance\ benefit\ worth\ \$450|vigoro\ allowance\ benefits\ worth\ \$450|vigoro\ allowance\ benefit\ up\ to\ \$450|vigoro\ allowance\ benefits\ up\ to\ \$450|vigoro\ allowance\ benefit\ \$450|vigoro\ allowance\ benefits\ \$450|vigoro\ allowance\ benefit\ of\ \$550|vigoro\ allowance\ benefits\ of\ \$550|vigoro\ allowance\ benefit\ worth\ \$550|vigoro\ allowance\ benefits\ worth\ \$550|vigoro\ allowance\ benefit\ up\ to\ \$550|vigoro\ allowance\ benefits\ up\ to\ \$550|vigoro\ allowance\ benefit\ \$550|vigoro\ allowance\ benefits\ \$550|vigoro\ allowance\ benefit\ of\ \$350|vigoro\ allowance\ benefits\ of\ \$350|\$350\ vigoro\ allowance\ benefit|\$350\ vigoro\ allowance\ benefits|up\ to\ \$350\ vigoro\ allowance\ benefit|up\ to\ \$350\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ of\ \$1050|vigoro\ allowance\ benefits\ of\ \$1050|vigoro\ allowance\ benefit\ worth\ \$1050|vigoro\ allowance\ benefits\ worth\ \$1050|vigoro\ allowance\ benefit\ up\ to\ \$1050|vigoro\ allowance\ benefits\ up\ to\ \$1050|vigoro\ allowance\ benefit\ \$1050|vigoro\ allowance\ benefits\ \$1050|\$1050\ vigoro\ allowance\ benefit|\$1050\ vigoro\ allowance\ benefits|up\ to\ \$1050\ vigoro\ allowance\ benefit|up\ to\ \$1050\ vigoro\ allowance\ benefits|vigoro\ allowance\ benefit\ for\ dogs|vigoro\ allowance\ benefits\ for\ dogs|vigoro\ allowance\ benefit\ for\ cats|vigoro\ allowance\ benefits\ for\ cats|vigoro\ allowance\ benefit\ for\ pet\ owners|vigoro\ allowance\ benefits\ for\ pet\ owners|vigoro\ allowance\ benefit\ \(dogs\)|vigoro\ allowance\ benefits\ \(dogs\)|vigoro\ allowance\ benefit\ \(cats\)|vigoro\ allowance\ benefits\ \(cats\)|vigoro\ allowance\ benefit\ 3x\ a\ month|vigoro\ allowance\ benefits\ 3x\ a\ month|vigoro\ allowance\ benefit\ 3x\ per\ month|vigoro\ allowance\ benefits\ 3x\ per\ month|vigoro\ allowance\ benefit\ 3x\ monthly|vigoro\ allowance\ benefits\ 3x\ monthly|vigoro\ allowance\ benefit\ twice\ per\ month|vigoro\ allowance\ benefits\ twice\ per\ month|vigoro\ allowance\ benefit\ once\ per\ month|vigoro\ allowance\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
