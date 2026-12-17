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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frevo\ voucher\ benefit|frevo\ voucher\ benefit\ program|frevo\ voucher\ provided\ benefit|frevo\ voucher\ allowance\ benefit|frevo\ voucher\ stipend\ benefit|frevo\ voucher\ coverage\ benefit|frevo\ voucher\ perk\ benefit\ program|frevo\ voucher\ access\ benefit\ program|frevo\ voucher\ benefit\ provided|employee\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\ program\ provided|frevo\ voucher\ benefits|frevo\ voucher\ benefit\ included|frevo\ voucher\ benefit\ package|includes\ frevo\ voucher\ benefit|free\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\-program|frevo\-voucher\ benefit\-program|frevo\ voucher\ benefit\ plan|frevo\ voucher\ benefit\ offered|frevo\ voucher\ benefits\ program|frevo\ voucher\-benefit|frevo\-voucher\ benefit|frevo\-voucher\-benefit|frevo\ voucher\-benefit\ program|frevo\ voucher\ benefits\ package|employee\ frevo\ voucher\ benefits|frevo\ voucher\ benefits\ included|frevo\-voucher\ benefits|frevo\ voucher\ benefits\ plan|frevo\ voucher\ benefits\ offered|includes\ frevo\ voucher\ benefits|free\ frevo\ voucher\ benefits|a\ frevo\ voucher\ benefit|the\ frevo\ voucher\ benefit|\(frevo\ voucher\ benefit\)|frevo\ voucher\ benefit\?|frevo\ voucher\ benefit:|frevo\ voucher\ benefits\ program\ provided|frevo–voucher\ benefit|a\ frevo\ voucher\ benefits|the\ frevo\ voucher\ benefits|free\ frevo\ voucher\ benefits\ program|includes\ frevo\ voucher\ benefit\ program|free\ frevo\ voucher\ benefit\ program|frevo\ voucher\ benefit\ available|frevo\ voucher\ benefits\ available|employee\ frevo\ voucher\ benefits\ program|our\ frevo\ voucher\ benefit|with\ frevo\ voucher\ benefit|frevo\ voucher–benefit|frevo\ voucher\ benefit\ for\ employees|frevo\ voucher\ benefits\ for\ employees|frevo\ voucher\ benefit\ for\ all\ employees|frevo\ voucher\ benefits\ for\ all\ employees|frevo\ voucher\ benefit\ for\ staff|frevo\ voucher\ benefits\ for\ staff|frevo\ voucher\ benefit\ for\ all\ staff|frevo\ voucher\ benefits\ for\ all\ staff|frevo—voucher\ benefit|frevo\ voucher—benefit|frevo—voucher\ benefits|frevo\ voucher—benefits|frevo–voucher\ benefits|frevo\ voucher–benefits|frevo\ voucher\-benefits|frevo\-voucher\-benefits|frevo\ voucher\-benefits\ program|frevo\-voucher\ benefits\ program|frevo\-voucher\ benefit\ program|frevo\-voucher\ benefit\ plan|frevo\-voucher\ benefits\ plan|frevo\ voucher\ benefit\ programs|frevo\ voucher\ benefits\ programs|frevo\ voucher\ benefits\-program|frevo–voucher\ benefit\ program|frevo—voucher\ benefit\ program|a\ frevo\ voucher\ benefit\ program|the\ frevo\ voucher\ benefit\ program|a\ frevo\ voucher\ benefits\ program|frevo–voucher–benefit|frevo–voucher–benefits|frevo—voucher—benefit|frevo\ voucher\ benefit\ for\ team|frevo\ voucher\ benefits\ for\ team|frevo\ voucher\ benefit\ for\ the\ team|frevo\ voucher\ benefits\ for\ the\ team|including\ frevo\ voucher\ benefit|including\ frevo\ voucher\ benefits|includes\ a\ frevo\ voucher\ benefit|includes\ the\ frevo\ voucher\ benefit|including\ a\ frevo\ voucher\ benefit|including\ the\ frevo\ voucher\ benefit|your\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\ packages|frevo\ voucher\ benefit\ plans|frevo\ voucher\ benefits\ packages|frevo\ voucher\ benefits\ plans|frevo\ voucher\ benefit\ for\ everyone|frevo\ voucher\ benefits\ for\ everyone|frevo\ voucher\ benefit\ for\ members|frevo\ voucher\ benefit\ for\ workers|frevo—voucher—benefits|frevo\ voucher\ benefit\ for\ team\ members|frevo\ voucher\ benefits\ for\ team\ members|frevo\ voucher\ benefit\ for\ colleagues|frevo\ voucher\ benefits\ for\ colleagues|frevo\ voucher\ benefit\ for\ teammates|frevo\ voucher\ benefits\ for\ teammates|frevo\ voucher\ benefits\ for\ workers|frevo\ voucher\ benefit\ for\ all\ workers|frevo\ voucher\ benefit\ for\ personnel|frevo\ voucher\ benefits\ for\ personnel|frevo\ voucher\ benefits\ for\ all\ workers|frevo\ voucher\ benefit\ for\ all\ colleagues|frevo\ voucher\ benefit\ for\ all\ teammates|frevo\ voucher\ benefits\ for\ all\ teammates|frevo\ voucher\ benefit\ for\ all\ personnel|frevo\ voucher\ benefits\ for\ all\ personnel|frevo\ voucher\ benefits\ for\ all\ members|frevo\ voucher\ benefit\ for\ all\ members|frevo\ voucher\ benefit\ program\ for\ employees|frevo\ voucher\ benefits\ program\ for\ employees|frevo\ voucher\ benefit\ plan\ for\ staff|frevo\ voucher\ benefits\ plan\ for\ staff|frevo\ voucher\ benefit\ program\ for\ staff|frevo\ voucher\ benefit\ plan\ for\ employees|frevo\ voucher\ benefits\ program\ for\ staff|frevo\ voucher\ benefits\ plan\ for\ employees|frevo\ voucher\ benefit\ for\ our\ staff|frevo\ voucher\ benefits\ for\ our\ staff|frevo\ voucher\ benefit\ for\ our\ team|frevo\ voucher\ benefits\ for\ our\ team|frevo\ voucher\ benefit\ for\ our\ employees|employee\ frevo\ voucher\ benefit\ program|employee\ frevo\ voucher\ benefit\ plan|employees\ frevo\ voucher\ benefit\ program|staff\ frevo\ voucher\ benefit\ program|monthly\ frevo\ voucher\ benefit|monthly\ frevo\ voucher\ benefits|monthly\ frevo\ voucher\ benefit\ program|monthly\ frevo\ voucher\ benefits\ program|monthly\ frevo\ voucher\ benefit\ plan|monthly\ frevo\ voucher\ benefits\ plan|free\ frevo\ voucher\ benefit\ plan|free\ frevo\ voucher\ benefits\ plan|frevo\ voucher\ benefit\ plan\ provided|frevo\ voucher\ benefits\ plan\ provided|frevo\ voucher\ benefit\ package\ provided|our\ frevo\ voucher\ benefits|frevo\-voucher\ benefit\ for\ staff|frevo\-voucher\ benefits\ for\ staff|frevo\-voucher\ benefit\ for\ employees|frevo\-voucher\ benefit\ for\ team|frevo\-voucher\ benefit\ for\ all\ employees|frevo\-voucher\ benefit\ for\ all\ staff|frevo\ voucher\ benefit\ for\ contractors|frevo\ voucher\ benefits\ for\ contractors|frevo\ voucher\ benefit\ scheme|frevo\ voucher\ benefits\ scheme|a\ frevo\-voucher\-benefit|a\ frevo\-voucher\ benefit|a\ frevo\ voucher\-benefit|the\ frevo\-voucher\-benefit|the\ frevo\-voucher\ benefits|the\ frevo\ voucher\-benefits|the\ frevo\-voucher\-benefits|frevo\-voucher\ benefits\ programs|frevo\-voucher\-benefits\ programs|frevo\ voucher\-benefits\ programs|annual\ frevo\ voucher\ benefit|annual\ frevo\ voucher\ benefits|annual\ frevo\ voucher\ benefit\ program|annual\ frevo\ voucher\ benefit\ plan|frevo\ voucher\ benefit\ for\ interns|frevo\ voucher\ benefits\ for\ interns|frevo\ voucher\ benefit\ program\ for\ interns|generous\ frevo\ voucher\ benefit|generous\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ for\ you|frevo\ voucher\ benefits\ for\ you|with\ a\ frevo\ voucher\ benefit|with\ a\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ program\ for\ team|frevo\ voucher\ benefits\ program\ for\ team|frevo\ voucher\ benefit\ plan\ for\ team|frevo\ voucher\ benefits\ plan\ for\ team|frevo\ voucher\ benefit\ program\ for\ the\ team|frevo\ voucher\ benefit\ plan\ for\ the\ team|frevo\ voucher\ benefit\ program\ for\ our\ team|frevo\ voucher\ benefit\ plan\ for\ our\ team|frevo\ voucher\ benefit\ package\ for\ team|frevo\ voucher\ benefits\ package\ for\ team|frevo\ voucher\ benefit\ programs\ for\ team|frevo\ voucher\ benefit\ plans\ for\ team|frevo\ voucher\ benefit\ for\ new\ hires|frevo\ voucher\ benefits\ for\ new\ hires|frevo\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ frevo\ voucher\ benefit|quarterly\ frevo\ voucher\ benefits|quarterly\ frevo\ voucher\ benefit\ program|quarterly\ frevo\ voucher\ benefit\ plan|frevo\ vouchers\ benefit|frevo\ vouchers\ benefits|frevo\ voucher\ benefit\ monthly|frevo\ voucher\ benefits\ monthly|wellness\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\.\.\.|frevo\ voucher\ benefit\ program\ for\ all\ employees|frevo\ voucher\ benefit\ plan\ for\ all\ staff|frevo\ voucher\ benefit\ package\ for\ employees|frevo\ voucher\ benefit\ program\ for\ contractors|frevo\ voucher\ benefit\ scheme\ for\ employees|frevo\ voucher\ benefit\ for\ all\ team\ members|frevo\ voucher\ benefit\ available\ for\ employees|frevo\ voucher\ benefit\ included\ for\ staff|frevo\ voucher\ benefit\ stipend|frevo\ voucher\ benefit\ of\ \$100|frevo\ voucher\ benefits\ program\ for\ all\ employees|frevo\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ frevo\ voucher\ benefit|free\ monthly\ frevo\ voucher\ benefits|monthly\ free\ frevo\ voucher\ benefit|free\ weekly\ frevo\ voucher\ benefit|free\ annual\ frevo\ voucher\ benefit|free\ quarterly\ frevo\ voucher\ benefit|weekly\ frevo\ voucher\ benefit|weekly\ frevo\ voucher\ benefits|daily\ frevo\ voucher\ benefit|daily\ frevo\ voucher\ benefits|generous\ frevo\ voucher\ benefit\ program|generous\ frevo\ voucher\ benefits\ program|generous\ frevo\ voucher\ benefit\ plan|generous\ frevo\ voucher\ benefit\ package|monthly\ frevo\ voucher\ benefit\ package|monthly\ frevo\ voucher\ benefits\ package|annual\ frevo\ voucher\ benefit\ package|quarterly\ frevo\ voucher\ benefit\ package|weekly\ frevo\ voucher\ benefit\ package|monthly\ frevo\ voucher\ stipend\ benefit|frevo\ voucher\ benefit\ entitlement|frevo\ voucher\ benefits\ entitlement|frevo\ voucher\ benefit\ offer|frevo\ voucher\ benefits\ offer|frevo\ voucher\ benefit\ perk|frevo\ voucher\ benefits\ perk|frevo\ voucher\ benefit\ available\ for\ staff|frevo\ voucher\ benefit\ \(included\)|frevo\ voucher\ benefits\ \(included\)|free\ frevo\ voucher\ benefit\ for\ staff|free\ frevo\ voucher\ benefits\ for\ staff|free\ frevo\ voucher\ benefit\ for\ employees|free\ frevo\ voucher\ benefits\ for\ employees|free\ frevo\ voucher\ benefit\ for\ team|free\ frevo\ voucher\ benefit\ for\ all\ staff|free\ frevo\ voucher\ benefit\ for\ our\ staff|free\ frevo\ voucher\ benefit\ for\ our\ team|our\ frevo\ voucher\ benefit\ program|our\ frevo\ voucher\ benefits\ program|our\ frevo\ voucher\ benefit\ plan|our\ frevo\ voucher\ benefits\ plan|our\ frevo\ voucher\ benefit\ package|our\ frevo\ voucher\ benefits\ package|your\ frevo\ voucher\ benefit\ program|your\ frevo\ voucher\ benefit\ plan|frevo\ voucher\ benefit\ for\ remote\ staff|frevo\ voucher\ benefits\ for\ remote\ staff|frevo\ voucher\ benefit\ for\ remote\ employees|frevo\ voucher\ benefits\ for\ remote\ employees|frevo\ voucher\ benefit\ for\ remote\ team|frevo\ voucher\ benefit\ for\ remote\ workers|frevo\ voucher\ benefit\ for\ remote\ team\ members|remote\ frevo\ voucher\ benefit|remote\ frevo\ voucher\ benefits|remote\ frevo\ voucher\ benefit\ program|frevo\ voucher\ benefit\ for\ hybrid\ staff|frevo\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\ for\ on\-site\ staff|staff\ frevo\ voucher\ benefit|staff\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ schemes|frevo\ voucher\ benefits\ schemes|frevo\ voucher\ benefit\ of\ \$50|frevo\ voucher\ benefits\ of\ \$50|frevo\ voucher\ benefit\ of\ \$25|frevo\ voucher\ benefit\ of\ \$200|monthly\ free\ frevo\ voucher\ benefits|free\ monthly\ frevo\ voucher\ benefit\ program|with\ frevo\ voucher\ benefits|with\ the\ frevo\ voucher\ benefit|with\ the\ frevo\ voucher\ benefits|our\ frevo\ voucher\ benefit\ for\ staff|our\ frevo\ voucher\ benefits\ for\ staff|our\ frevo\ voucher\ benefit\ for\ employees|our\ frevo\ voucher\ benefit\ for\ team|your\ frevo\ voucher\ benefit\ for\ staff|frevo\ voucher\ benefits\ provided|frevo\ voucher\ benefit\ provided\ for\ staff|weekly\ frevo\ voucher\ benefit\ program|weekly\ frevo\ voucher\ benefits\ program|weekly\ frevo\ voucher\ benefit\ plan|daily\ frevo\ voucher\ benefit\ program|frevo\ voucher\ benefit\ for\ part\-timers|frevo\ voucher\ benefits\ for\ part\-timers|frevo\ voucher\ benefit\ for\ part\-time\ staff|frevo\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ frevo\ voucher\ benefit|complimentary\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ for\ vendors|frevo\ voucher\ benefits\ for\ vendors|frevo\ voucher\ benefit\ onsite|frevo\ voucher\ benefits\ onsite|frevo\ voucher\ benefit\ on\-site|frevo\ voucher\ benefit\ for\ seasonal\ staff|frevo\ voucher\ benefits\ for\ seasonal\ staff|frevo\ voucher\ benefit\ for\ temporary\ staff|frevo\ voucher\ benefits\ for\ temporary\ staff|frevo\ voucher\ benefit\ for\ contract\ staff|frevo\ voucher\ benefits\ for\ contract\ staff|frevo\ voucher\ benefits\ for\ on\-site\ staff|frevo\ voucher\ benefits\ for\ on\-site\ employees|frevo\ voucher\ benefits\ for\ hybrid\ staff|frevo\ voucher\ benefits\ for\ hybrid\ employees|frevo\ voucher\ benefit\ for\ hybrid\ team|frevo\ voucher\ benefits\ for\ hybrid\ team|frevo\ voucher\ benefits\ for\ remote\ workers|frevo\ voucher\ benefit\ for\ on\-site\ team|frevo\ voucher\ benefits\ for\ on\-site\ team|frevo\ voucher\ benefit\ for\ on\-site\ workers|frevo\ voucher\ benefits\ for\ on\-site\ workers|frevo\ voucher\ benefit\ included\ for\ everyone|frevo\ voucher\ benefits\ included\ for\ everyone|frevo\ voucher\ benefit\ \(free\)|frevo\ voucher\ benefits\ \(free\)|frevo\ voucher\ benefit\ for\ seasonal\ employees|frevo\ voucher\ benefit\ for\ temporary\ employees|seasonal\ frevo\ voucher\ benefit|temporary\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\ for\ seasonal\ workers|frevo\ voucher\ benefits\ for\ seasonal\ workers|frevo\ voucher\ benefit\ for\ contract\ workers|frevo\ voucher\ benefits\ for\ contract\ workers|frevo\ voucher\ benefit\ for\ hybrid\ workers|frevo\ voucher\ benefits\ for\ hybrid\ workers|frevo\ voucher\ benefit\ options|frevo\ voucher\ benefits\ options|frevo\ voucher\ benefit\ option|frevo\ voucher\ benefit\ for\ volunteers|frevo\ voucher\ benefits\ for\ volunteers|frevo\ voucher\ benefits\?|frevo\ voucher\ benefits:|frevo\ voucher\ benefits\.|frevo\ voucher\ benefits!|frevo\ voucher\ benefits\)|frevo\ voucher\ benefit\ included\ for\ all|employees\ frevo\ voucher\ benefit|employees\ frevo\ voucher\ benefits|a\ frevo\ voucher\ benefit\ for\ employees|a\ frevo\ voucher\ benefit\ for\ staff|the\ frevo\ voucher\ benefit\ for\ employees|the\ frevo\ voucher\ benefit\ for\ staff|frevo\ voucher\ benefit\ for\ the\ whole\ team|frevo\ voucher\ benefits\ for\ the\ whole\ team|frevo\ voucher\ benefit\ for\ everybody|frevo\ voucher\ benefits\ for\ everybody|paid\ frevo\ voucher\ benefit|paid\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ reimbursement|frevo\ voucher\ benefits\ reimbursement|frevo\ voucher\ benefit\ for\ new\ staff|frevo\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ frevo\ voucher\ benefit|includes\ generous\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\ for\ new\ employees|frevo\ voucher\ benefits\ for\ new\ employees|frevo\ voucher\ benefit\ for\ all|frevo\ voucher\ benefits\ for\ all|frevo\ voucher\ benefit\ for\ the\ staff|frevo\ voucher\ benefits\ for\ the\ staff|frevo\ voucher\ benefit\ for\ the\ employees|frevo\ voucher\ benefits\ for\ the\ employees|frevo\ voucher\ benefit\ for\ people|frevo\ voucher\ benefits\ for\ people|frevo\ voucher\ benefit\ for\ the\ office|frevo\ voucher\ benefits\ for\ the\ office|offers\ frevo\ voucher\ benefit|offers\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ at\ no\ cost|frevo\ voucher\ benefits\ at\ no\ cost|frevo\ voucher\ benefit\ annually|frevo\ voucher\ benefits\ annually|frevo\ voucher\ benefit\ yearly|frevo\ voucher\ benefits\ yearly|frevo\ voucher\ benefit\ for\ staff\ members|frevo\ voucher\ benefits\ for\ staff\ members|frevo\ voucher\ benefit\ of\ \$75|frevo\ voucher\ benefit\ of\ \$150|frevo\ voucher\ benefit\ of\ \$1000|yearly\ frevo\ voucher\ benefit|yearly\ frevo\ voucher\ benefits|we\ offer\ a\ frevo\ voucher\ benefit|we\ offer\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\ applies|frevo\ voucher\ benefits\ apply|frevo\ voucher\ benefit\ eligibility|frevo\ voucher\ benefits\ eligibility|frevo\ voucher\ benefit\ for\ freelancers|frevo\ voucher\ benefits\ for\ freelancers|frevo\ voucher\ benefit\ for\ gig\ workers|frevo\ voucher\ benefit\ for\ shift\ workers|frevo\ voucher\ benefit\ for\ night\ staff|frevo\ voucher\ benefit\ for\ weekend\ staff|frevo\ voucher\ benefit\ for\ hourly\ staff|frevo\ voucher\ benefit\ for\ managers|frevo\ voucher\ benefit\ for\ directors|frevo\ voucher\ benefit\ for\ drivers|frevo\ voucher\ benefit\ for\ nurses|frevo\ voucher\ benefit\ for\ trainees|frevo\ voucher\ benefit\ for\ part\-time\ workers|frevo\ voucher\ benefits\ for\ part\-time\ workers|frevo\ voucher\ benefit\ for\ full\-time\ workers|frevo\ voucher\ benefits\ for\ full\-time\ workers|frevo\ voucher\ benefit\ for\ our\ contractors|frevo\ voucher\ benefits\ for\ our\ contractors|frevo\ voucher\ benefit\ of\ \$250|frevo\ voucher\ benefit\ of\ \$300|frevo\ voucher\ benefit\ worth\ \$100|frevo\ voucher\ benefit\ worth\ \$500|frevo\ voucher\ benefit\ up\ to\ \$100|frevo\ voucher\ benefits\ up\ to\ \$100|frevo\ voucher\ benefit\ \(monthly\)|frevo\ voucher\ benefits\ \(monthly\)|frevo\ voucher\ benefit\ \(remote\)|frevo\ voucher\ benefit\ \(for\ employees\)|frevo\ voucher\ benefit\ subsidy|frevo\ voucher\ benefit\ discount|frevo\ voucher\ benefit\ voucher|subsidized\ frevo\ voucher\ benefit|subsidized\ frevo\ voucher\ benefits|company\ frevo\ voucher\ benefit|company\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ –\ program|frevo\ voucher\ benefit\ –\ included|frevo\ voucher\ benefit!!|frevo\ voucher\ benefits!!|frevo\ voucher\ benefit!\?|frevo\ voucher\ benefit\ for\ students|frevo\ voucher\ benefits\ for\ students|frevo\ voucher\ benefit\ for\ learners|frevo\ voucher\ benefits\ for\ learners|frevo\ voucher\ benefit\ for\ pupils|frevo\ voucher\ benefit\ for\ teachers|frevo\ voucher\ benefit\ for\ parents|frevo\ voucher\ benefit\ for\ graduates|frevo\ voucher\ benefit\ for\ alumni|frevo\ voucher\ benefit\ for\ a\ student|student\ frevo\ voucher\ benefit|student\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ credit|frevo\ voucher\ benefits\ credit|frevo\ voucher\ benefit\ credits|frevo\ voucher\ benefit\ worth\ \$250|frevo\ voucher\ benefits\ worth\ \$250|frevo\ voucher\ benefit\ worth\ \$50|frevo\ voucher\ benefit\ worth\ \$200|frevo\ voucher\ benefit\ worth\ \$75|frevo\ voucher\ benefit\ worth\ \$150|frevo\ voucher\ benefit\ of\ \$500|frevo\ voucher\ benefits\ of\ \$500|frevo\ voucher\ benefit\ up\ to\ \$250|frevo\ voucher\ benefits\ up\ to\ \$250|frevo\ voucher\ benefit\ allowance|frevo\ voucher\ benefits\ allowance|frevo\ voucher\ benefit\ cashback|frevo\ voucher\ benefit\ rebate|frevo\ voucher\ benefit\ refund|frevo\ voucher\ benefit\-programs|frevo\ voucher\ benefits\-programs|frevo\ voucher\ benefit\-plans|frevo\ voucher\ benefit\-packages|frevo\ voucher\ benefit–program|frevo\ voucher\ benefit–programs|frevo\ voucher\ benefit–plan|frevo\ voucher\ benefit–plans|frevo\ voucher\ benefit–package|frevo\ voucher\ benefit–packages|frevo\ voucher\ benefits–program|frevo\ voucher\ benefits–programs|frevo\ voucher\ benefit—program|frevo\ voucher\ benefit—programs|frevo\ voucher\ benefit—plan|frevo\ voucher\ benefit—package|frevo\ voucher\ benefit\ \(staff\)|frevo\ voucher\ benefits\ \(staff\)|frevo\ voucher\ benefit\ \(employees\)|frevo\ voucher\ benefit\ \(team\)|frevo\ voucher\ benefit\ \(all\ staff\)|frevo\ voucher\ benefit\ \(everyone\)|frevo\ voucher\ benefit\ \(for\ staff\)|no\ frevo\ voucher\ benefit|no\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ policy|frevo\ voucher\ benefits\ policy|frevo\ voucher\ benefit\ policies|frevo\ voucher\ benefits–plan|frevo\ voucher\ benefits–plans|frevo\ voucher\ benefits–package|frevo\ voucher\ benefits–packages|frevo\ voucher\ benefits—program|frevo\ voucher\ benefits—programs|frevo\ voucher\ benefits—plan|frevo\ voucher\ benefits—plans|frevo\ voucher\ benefits—package|frevo\ voucher\ benefits—packages|frevo\ voucher\ benefit—plans|frevo\ voucher\ benefit—packages|frevo\ voucher\ benefit\-perk|frevo\ voucher\ benefit\-perks|frevo\ voucher\ benefits\-perk|frevo\ voucher\ benefit\-scheme|frevo\ voucher\ benefit\-schemes|frevo\ voucher\ benefit\-option|frevo\ voucher\ benefit\-options|frevo\ voucher\ benefit\-policy|frevo\ voucher\ benefit\-policies|frevo\ voucher\ benefit\-entitlement|frevo\ voucher\ benefit\-reimbursement|frevo\ voucher\ benefit\-stipend|frevo\ voucher\ benefit\-allowance|a\ frevo\ voucher\ benefit\ plan|a\ frevo\ voucher\ benefit\ plans|a\ frevo\ voucher\ benefit\ package|a\ frevo\ voucher\ benefit\ packages|a\ frevo\ voucher\ benefits\ plan|a\ frevo\ voucher\ benefits\ package|a\ frevo\ voucher\ benefit\ perk|a\ frevo\ voucher\ benefit\ scheme|a\ frevo\ voucher\ benefit\ policy|the\ frevo\ voucher\ benefit\ plan|the\ frevo\ voucher\ benefit\ package|the\ frevo\ voucher\ benefits\ plan|the\ frevo\ voucher\ benefits\ package|the\ frevo\ voucher\ benefit\ perk|the\ frevo\ voucher\ benefit\ scheme|frevo\ voucher\ benefit\ today|frevo\ voucher\ benefits\ today|frevo\ voucher\ benefit\ now|frevo\ voucher\ benefits\ now|frevo\ voucher\ benefit\ plan\ today|frevo\ voucher\ benefit\ program\ today|frevo\ voucher\ benefit\ of\ \$400|frevo\ voucher\ benefits\ of\ \$400|frevo\ voucher\ benefit\ worth\ \$400|frevo\ voucher\ benefits\ worth\ \$400|frevo\ voucher\ benefit\ up\ to\ \$400|frevo\ voucher\ benefits\ up\ to\ \$400|frevo\ voucher\ benefit\ of\ \$600|frevo\ voucher\ benefits\ of\ \$600|frevo\ voucher\ benefit\ worth\ \$600|frevo\ voucher\ benefits\ worth\ \$600|frevo\ voucher\ benefit\ up\ to\ \$600|frevo\ voucher\ benefits\ up\ to\ \$600|frevo\ voucher\ benefit\ of\ \$800|frevo\ voucher\ benefits\ of\ \$800|frevo\ voucher\ benefit\ worth\ \$800|frevo\ voucher\ benefits\ worth\ \$800|frevo\ voucher\ benefit\ up\ to\ \$800|frevo\ voucher\ benefits\ up\ to\ \$800|frevo\ voucher\ benefit\ for\ dads|frevo\ voucher\ benefits\ for\ dads|frevo\ voucher\ benefit\ for\ fathers|frevo\ voucher\ benefits\ for\ fathers|frevo\ voucher\ benefits\ for\ parents|frevo\ voucher\ benefit\ for\ crew|frevo\ voucher\ benefits\ for\ crew|frevo\ voucher\ benefit\ for\ aides|frevo\ voucher\ benefits\ for\ aides|frevo\ voucher\ benefit\ for\ temps|frevo\ voucher\ benefits\ for\ temps|frevo\ voucher\ benefit\ for\ helpers|frevo\ voucher\ benefits\ for\ helpers|frevo\ voucher\ benefit\ for\ apprentices|frevo\ voucher\ benefits\ for\ apprentices|frevo\ voucher\ benefit\ for\ applicants|frevo\ voucher\ benefits\ for\ applicants|frevo\ voucher\ benefit\ for\ candidates|frevo\ voucher\ benefits\ for\ candidates|frevo\ voucher\ benefit\ for\ executives|frevo\ voucher\ benefits\ for\ executives|frevo\ voucher\ benefit\ bonus|frevo\ voucher\ benefits\ bonus|frevo\ voucher\ benefit\ grant|frevo\ voucher\ benefits\ grant|frevo\ voucher\ benefit\ points|frevo\ voucher\ benefits\ points|frevo\ voucher\ benefit\ reward|frevo\ voucher\ benefits\ reward|frevo\ voucher\ benefit\ coverage|frevo\ voucher\ benefits\ coverage|frevo\ voucher\ benefit\ fund|frevo\ voucher\ benefits\ fund|frevo\ voucher\ benefit\ support|frevo\ voucher\ benefits\ support|additional\ frevo\ voucher\ benefit|additional\ frevo\ voucher\ benefits|extra\ frevo\ voucher\ benefit|extra\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ \$400|frevo\ voucher\ benefits\ \$400|frevo\ voucher\ benefit\ \$600|frevo\ voucher\ benefits\ \$600|frevo\ voucher\ benefit\ \$800|frevo\ voucher\ benefits\ \$800|frevo\ voucher\ benefit\ \$900|frevo\ voucher\ benefits\ \$900|frevo\ voucher\ benefit\ of\ \$900|frevo\ voucher\ benefits\ of\ \$900|frevo\ voucher\ benefit\ worth\ \$900|frevo\ voucher\ benefits\ worth\ \$900|frevo\ voucher\ benefit\ up\ to\ \$900|frevo\ voucher\ benefits\ up\ to\ \$900|frevo\ voucher\ benefit\ for\ moms|frevo\ voucher\ benefits\ for\ moms|frevo\ voucher\ benefit\ for\ mothers|frevo\ voucher\ benefits\ for\ mothers|frevo\ voucher\ benefit\ for\ kids|frevo\ voucher\ benefits\ for\ kids|frevo\ voucher\ benefit\ for\ children|frevo\ voucher\ benefits\ for\ children|frevo\ voucher\ benefit\ for\ seniors|frevo\ voucher\ benefits\ for\ seniors|frevo\ voucher\ benefit\ for\ retirees|frevo\ voucher\ benefits\ for\ retirees|frevo\ voucher\ benefit\ for\ veterans|frevo\ voucher\ benefits\ for\ veterans|frevo\ voucher\ benefit\ for\ spouses|frevo\ voucher\ benefits\ for\ spouses|frevo\ voucher\ benefit\ for\ partners|frevo\ voucher\ benefits\ for\ partners|frevo\ voucher\ benefit\ for\ families|frevo\ voucher\ benefits\ for\ families|frevo\ voucher\ benefit\ for\ dependents|frevo\ voucher\ benefits\ for\ dependents|frevo\ voucher\ benefit\ card|frevo\ voucher\ benefits\ card|frevo\ voucher\ benefit\ pass|frevo\ voucher\ benefits\ pass|frevo\ voucher\ benefit\ access|frevo\ voucher\ benefits\ access|frevo\ voucher\ benefit\ entry|frevo\ voucher\ benefits\ entry|frevo\ voucher\ benefit\ \$1000|frevo\ voucher\ benefits\ \$1000|frevo\ voucher\ benefit\ worth\ \$1000|frevo\ voucher\ benefits\ worth\ \$1000|frevo\ voucher\ benefit\ up\ to\ \$1000|frevo\ voucher\ benefits\ up\ to\ \$1000|frevo\ voucher\ benefit\ \$125|frevo\ voucher\ benefits\ \$125|frevo\ voucher\ benefit\ \$175|frevo\ voucher\ benefits\ \$175|frevo\ voucher\ benefit\ for\ grandparents|frevo\ voucher\ benefits\ for\ grandparents|frevo\ voucher\ benefit\ for\ toddlers|frevo\ voucher\ benefits\ for\ toddlers|frevo\ voucher\ benefit\ for\ infants|frevo\ voucher\ benefits\ for\ infants|frevo\ voucher\ benefit\ for\ babies|frevo\ voucher\ benefits\ for\ babies|frevo\ voucher\ benefit\ for\ teens|frevo\ voucher\ benefits\ for\ teens|frevo\ voucher\ benefit\ for\ teenagers|frevo\ voucher\ benefits\ for\ teenagers|frevo\ voucher\ benefit\ for\ adults|frevo\ voucher\ benefits\ for\ adults|frevo\ voucher\ benefit\ for\ women|frevo\ voucher\ benefits\ for\ women|frevo\ voucher\ benefit\ for\ men|frevo\ voucher\ benefits\ for\ men|frevo\ voucher\ benefit\ for\ girls|frevo\ voucher\ benefits\ for\ girls|frevo\ voucher\ benefit\ for\ boys|frevo\ voucher\ benefits\ for\ boys|frevo\ voucher\ benefit\ ticket|frevo\ voucher\ benefits\ ticket|frevo\ voucher\ benefits\ voucher|frevo\ voucher\ benefit\ membership|frevo\ voucher\ benefits\ membership|frevo\ voucher\ benefit\ subscription|frevo\ voucher\ benefits\ subscription|frevo\ voucher\ benefit\ \$1500|frevo\ voucher\ benefits\ \$1500|frevo\ voucher\ benefit\ worth\ \$1500|frevo\ voucher\ benefits\ worth\ \$1500|frevo\ voucher\ benefit\ up\ to\ \$1500|frevo\ voucher\ benefits\ up\ to\ \$1500|frevo\ voucher\ benefit\ \$225|frevo\ voucher\ benefits\ \$225|frevo\ voucher\ benefit\ \$275|frevo\ voucher\ benefits\ \$275|frevo\ voucher\ benefit\ is\ included|frevo\ voucher\ benefits\ are\ included|frevo\ voucher\ benefit\ is\ provided|frevo\ voucher\ benefits\ are\ provided|frevo\ voucher\ benefit\ \-\ included|frevo\ voucher\ benefits\ \-\ included|frevo\ voucher\ benefit\ \-\ provided|frevo\ voucher\ benefits\ \-\ provided|a\ monthly\ frevo\ voucher\ benefit|a\ monthly\ frevo\ voucher\ benefits|the\ monthly\ frevo\ voucher\ benefit|frevo\ voucher\ benefit\ per\ month|frevo\ voucher\ benefits\ per\ month|frevo\ voucher\ benefit\ per\ year|frevo\ voucher\ benefits\ per\ year|frevo\ voucher\ benefit\ \(worth\ \$100\)|frevo\ voucher\ benefits\ \(worth\ \$100\)|frevo\ voucher\ benefit\ \&\ more|frevo\ voucher\ benefits\ \&\ more|frevo\ voucher\ benefit\ from\ day\ one|frevo\ voucher\ benefits\ from\ day\ one|frevo\ voucher\ benefit\ for\ every\ employee|frevo\ voucher\ benefits\ for\ every\ employee|frevo\ voucher\ benefit\ for\ each\ employee|frevo\ voucher\ benefits\ for\ each\ employee|frevo\ voucher\ benefit\ for\ every\ worker|frevo\ voucher\ benefits\ for\ every\ worker|frevo\ voucher\ benefit\ for\ each\ worker|frevo\ voucher\ benefits\ for\ each\ worker|frevo\ voucher\ benefit\ for\ employee|frevo\ voucher\ benefits\ for\ employee|frevo\ voucher\ benefit\ for\ worker|frevo\ voucher\ benefits\ for\ worker|frevo\ voucher\ benefit\ for\ all\ the\ staff|frevo\ voucher\ benefits\ for\ all\ the\ staff|frevo\ voucher\ benefit\ for\ all\ the\ employees|frevo\ voucher\ benefits\ for\ all\ the\ employees|frevo\ voucher\ benefit\ perks|frevo\ voucher\ benefits\ perks|frevo\ voucher\ benefit\ weekly|frevo\ voucher\ benefits\ weekly|frevo\ voucher\ benefit\ \$700|frevo\ voucher\ benefits\ \$700|frevo\ voucher\ benefit\ \$500|frevo\ voucher\ benefits\ \$500|frevo\ voucher\ benefit\ worth\ \$950|frevo\ voucher\ benefits\ worth\ \$950|frevo\ voucher\ benefit\ worth\ \$700|frevo\ voucher\ benefits\ worth\ \$700|frevo\ voucher\ benefit\ up\ to\ \$700|frevo\ voucher\ benefits\ up\ to\ \$700|frevo\ voucher\ benefit\ for\ sons|frevo\ voucher\ benefits\ for\ sons|frevo\ voucher\ benefit\ for\ daughters|frevo\ voucher\ benefits\ for\ daughters|frevo\ voucher\ benefit\ for\ siblings|frevo\ voucher\ benefits\ for\ siblings|frevo\ voucher\ benefit\ for\ brothers|frevo\ voucher\ benefits\ for\ brothers|frevo\ voucher\ benefit\ for\ sisters|frevo\ voucher\ benefits\ for\ sisters|frevo\ voucher\ benefit\ for\ husbands|frevo\ voucher\ benefits\ for\ husbands|frevo\ voucher\ benefit\ for\ wives|frevo\ voucher\ benefits\ for\ wives|frevo\ voucher\ benefit\ for\ grandchildren|frevo\ voucher\ benefits\ for\ grandchildren|frevo\ voucher\ benefit\ for\ nieces|frevo\ voucher\ benefits\ for\ nieces|frevo\ voucher\ benefit\ for\ nephews|frevo\ voucher\ benefits\ for\ nephews|frevo\ voucher\ benefit\ for\ uncles|frevo\ voucher\ benefits\ for\ uncles|frevo\ voucher\ benefit\ for\ aunts|frevo\ voucher\ benefits\ for\ aunts|frevo\ voucher\ benefit\ for\ cousins|frevo\ voucher\ benefits\ for\ cousins|frevo\ voucher\ benefit\ wallet|frevo\ voucher\ benefits\ wallet|frevo\ voucher\ benefit\ gift|frevo\ voucher\ benefits\ gift|frevo\ voucher\ benefit\ coupon|frevo\ voucher\ benefits\ coupon|frevo\ voucher\ benefit\ deal|frevo\ voucher\ benefits\ deal|frevo\ voucher\ benefit\ credit\ card|frevo\ voucher\ benefits\ credit\ card|frevo\ voucher\ benefit\ gift\ card|frevo\ voucher\ benefits\ gift\ card|frevo\ voucher\ benefit\ \$2000|frevo\ voucher\ benefits\ \$2000|frevo\ voucher\ benefit\ worth\ \$2000|frevo\ voucher\ benefits\ worth\ \$2000|frevo\ voucher\ benefit\ up\ to\ \$2000|frevo\ voucher\ benefits\ up\ to\ \$2000|frevo\ voucher\ benefit\ \$325|frevo\ voucher\ benefits\ \$325|frevo\ voucher\ benefit\ \$375|frevo\ voucher\ benefits\ \$375|frevo\ voucher\ benefit…|frevo\ voucher\ benefits…|frevo\ voucher\ benefit\ …|frevo\ voucher\ benefits\ …|frevo\ voucher\ benefit\-|frevo\ voucher\ benefits\-|frevo\ voucher\ benefit\ \-|frevo\ voucher\ benefits\ \-|frevo\ voucher\ benefit–|frevo\ voucher\ benefits–|frevo\ voucher\ benefit—|frevo\ voucher\ benefits—|frevo\ voucher\ benefit\ wallet\ for\ employees|frevo\ voucher\ benefits\ wallet\ for\ employees|frevo\ voucher\ benefit\ wallet\ for\ staff|frevo\ voucher\ benefits\ wallet\ for\ staff|frevo\ voucher\ benefit\ for\ in\-laws|frevo\ voucher\ benefits\ for\ in\-laws|frevo\ voucher\ benefit\ for\ stepchildren|frevo\ voucher\ benefits\ for\ stepchildren|frevo\ voucher\ benefit\ for\ stepkids|frevo\ voucher\ benefits\ for\ stepkids|frevo\ voucher\ benefit\ for\ foster\ children|frevo\ voucher\ benefits\ for\ foster\ children|frevo\ voucher\ benefit\ for\ adopted\ children|frevo\ voucher\ benefits\ for\ adopted\ children|frevo\ voucher\ benefit\ for\ godchildren|frevo\ voucher\ benefits\ for\ godchildren|frevo\ voucher\ benefit\ for\ grandsons|frevo\ voucher\ benefits\ for\ grandsons|frevo\ voucher\ benefit\ for\ granddaughters|frevo\ voucher\ benefits\ for\ granddaughters|frevo\ voucher\ benefit\ for\ great\-grandchildren|frevo\ voucher\ benefits\ for\ great\-grandchildren|frevo\ voucher\ benefit\ for\ parents\-in\-law|frevo\ voucher\ benefits\ for\ parents\-in\-law|frevo\ voucher\ benefit\ for\ mothers\-in\-law|frevo\ voucher\ benefits\ for\ mothers\-in\-law|frevo\ voucher\ benefit\ for\ fathers\-in\-law|frevo\ voucher\ benefits\ for\ fathers\-in\-law|frevo\ voucher\ benefit\ for\ sisters\-in\-law|frevo\ voucher\ benefits\ for\ sisters\-in\-law|frevo\ voucher\ benefit\ for\ brothers\-in\-law|frevo\ voucher\ benefits\ for\ brothers\-in\-law|frevo\ voucher\ benefit\ check|frevo\ voucher\ benefits\ check|frevo\ voucher\ benefit\ payout|frevo\ voucher\ benefits\ payout|frevo\ voucher\ benefit\ app|frevo\ voucher\ benefits\ app|frevo\ voucher\ benefit\ portal|frevo\ voucher\ benefits\ portal|frevo\ voucher\ benefit\ account|frevo\ voucher\ benefits\ account|frevo\ voucher\ benefit\ balance|frevo\ voucher\ benefits\ balance|frevo\ voucher\ benefit\ \$2500|frevo\ voucher\ benefits\ \$2500|frevo\ voucher\ benefit\ worth\ \$2500|frevo\ voucher\ benefits\ worth\ \$2500|frevo\ voucher\ benefit\ up\ to\ \$2500|frevo\ voucher\ benefits\ up\ to\ \$2500|frevo\ voucher\ benefit\ \$100|frevo\ voucher\ benefits\ \$100|frevo\ voucher\ benefit\ \$425|frevo\ voucher\ benefits\ \$425|frevo\ voucher\ benefit\ \$475|frevo\ voucher\ benefits\ \$475|frevo\ voucher\ benefit\ each\ month|frevo\ voucher\ benefits\ each\ month|frevo\ voucher\ benefit\ every\ month|frevo\ voucher\ benefits\ every\ month|frevo\ voucher\ benefit\ each\ year|frevo\ voucher\ benefits\ each\ year|frevo\ voucher\ benefit\ every\ year|frevo\ voucher\ benefits\ every\ year|frevo\ voucher\ benefit\ each\ week|frevo\ voucher\ benefits\ each\ week|frevo\ voucher\ benefit\ every\ week|frevo\ voucher\ benefits\ every\ week|frevo\ voucher\ benefit\ each\ day|frevo\ voucher\ benefits\ each\ day|frevo\ voucher\ benefit\ every\ day|frevo\ voucher\ benefits\ every\ day|frevo\ voucher\ benefit\ per\ week|frevo\ voucher\ benefits\ per\ week|frevo\ voucher\ benefit\ per\ day|frevo\ voucher\ benefits\ per\ day|frevo\ voucher\ benefit;|frevo\ voucher\ benefits;|frevo\ voucher\ benefit,|frevo\ voucher\ benefits,|frevo\ voucher\ benefit\ check\ for\ employees|frevo\ voucher\ benefits\ check\ for\ employees|frevo\ voucher\ benefit\ account\ for\ staff|frevo\ voucher\ benefits\ account\ for\ staff|free\ frevo\ voucher\ benefits\ for\ all\ staff|free\ frevo\ voucher\ benefit\ for\ all\ employees|free\ frevo\ voucher\ benefits\ for\ all\ employees|free\ frevo\ voucher\ benefits\ for\ team|free\ frevo\ voucher\ benefit\ for\ volunteers|free\ frevo\ voucher\ benefits\ for\ volunteers|free\ frevo\ voucher\ benefit\ for\ workers|free\ frevo\ voucher\ benefits\ for\ workers|free\ frevo\ voucher\ benefit\ for\ everyone|free\ frevo\ voucher\ benefits\ for\ everyone|free\ frevo\ voucher\ benefit\ for\ team\ members|free\ frevo\ voucher\ benefits\ for\ team\ members|free\ frevo\ voucher\ benefit\ for\ colleagues|free\ frevo\ voucher\ benefits\ for\ colleagues|includes\ frevo\ voucher\ benefit\ for\ staff|includes\ frevo\ voucher\ benefits\ for\ staff|includes\ frevo\ voucher\ benefit\ for\ employees|includes\ frevo\ voucher\ benefits\ for\ employees|includes\ frevo\ voucher\ benefit\ for\ all\ staff|includes\ frevo\ voucher\ benefits\ for\ all\ staff|includes\ frevo\ voucher\ benefit\ for\ all\ employees|includes\ frevo\ voucher\ benefits\ for\ all\ employees|includes\ frevo\ voucher\ benefit\ for\ team|includes\ frevo\ voucher\ benefits\ for\ team|includes\ frevo\ voucher\ benefit\ for\ volunteers|includes\ frevo\ voucher\ benefits\ for\ volunteers|includes\ frevo\ voucher\ benefit\ for\ workers|includes\ frevo\ voucher\ benefits\ for\ workers|includes\ frevo\ voucher\ benefit\ for\ everyone|includes\ frevo\ voucher\ benefits\ for\ everyone|includes\ frevo\ voucher\ benefit\ for\ team\ members|includes\ frevo\ voucher\ benefits\ for\ team\ members|includes\ frevo\ voucher\ benefit\ for\ colleagues|includes\ frevo\ voucher\ benefits\ for\ colleagues|with\ frevo\ voucher\ benefit\ for\ staff|with\ frevo\ voucher\ benefits\ for\ staff|with\ frevo\ voucher\ benefit\ for\ employees|with\ frevo\ voucher\ benefits\ for\ employees|with\ frevo\ voucher\ benefit\ for\ all\ staff|with\ frevo\ voucher\ benefits\ for\ all\ staff|with\ frevo\ voucher\ benefit\ for\ all\ employees|with\ frevo\ voucher\ benefits\ for\ all\ employees|with\ frevo\ voucher\ benefit\ for\ team|with\ frevo\ voucher\ benefits\ for\ team|with\ frevo\ voucher\ benefit\ for\ volunteers|with\ frevo\ voucher\ benefits\ for\ volunteers|with\ frevo\ voucher\ benefit\ for\ workers|with\ frevo\ voucher\ benefits\ for\ workers|with\ frevo\ voucher\ benefit\ for\ everyone|with\ frevo\ voucher\ benefits\ for\ everyone|with\ frevo\ voucher\ benefit\ for\ team\ members|with\ frevo\ voucher\ benefits\ for\ team\ members|with\ frevo\ voucher\ benefit\ for\ colleagues|with\ frevo\ voucher\ benefits\ for\ colleagues|our\ frevo\ voucher\ benefits\ for\ employees|our\ frevo\ voucher\ benefit\ for\ all\ staff|our\ frevo\ voucher\ benefits\ for\ all\ staff|our\ frevo\ voucher\ benefit\ for\ all\ employees|our\ frevo\ voucher\ benefits\ for\ all\ employees|our\ frevo\ voucher\ benefits\ for\ team|our\ frevo\ voucher\ benefit\ for\ volunteers|our\ frevo\ voucher\ benefits\ for\ volunteers|our\ frevo\ voucher\ benefit\ for\ workers|our\ frevo\ voucher\ benefits\ for\ workers|our\ frevo\ voucher\ benefit\ for\ everyone|our\ frevo\ voucher\ benefits\ for\ everyone|our\ frevo\ voucher\ benefit\ for\ team\ members|our\ frevo\ voucher\ benefits\ for\ team\ members|our\ frevo\ voucher\ benefit\ for\ colleagues|our\ frevo\ voucher\ benefits\ for\ colleagues|your\ frevo\ voucher\ benefits\ for\ staff|your\ frevo\ voucher\ benefit\ for\ employees|your\ frevo\ voucher\ benefits\ for\ employees|your\ frevo\ voucher\ benefit\ for\ all\ staff|your\ frevo\ voucher\ benefits\ for\ all\ staff|your\ frevo\ voucher\ benefit\ for\ all\ employees|your\ frevo\ voucher\ benefits\ for\ all\ employees|your\ frevo\ voucher\ benefit\ for\ team|your\ frevo\ voucher\ benefits\ for\ team|your\ frevo\ voucher\ benefit\ for\ volunteers|your\ frevo\ voucher\ benefits\ for\ volunteers|your\ frevo\ voucher\ benefit\ for\ workers|your\ frevo\ voucher\ benefits\ for\ workers|your\ frevo\ voucher\ benefit\ for\ everyone|your\ frevo\ voucher\ benefits\ for\ everyone|your\ frevo\ voucher\ benefit\ for\ team\ members|your\ frevo\ voucher\ benefits\ for\ team\ members|your\ frevo\ voucher\ benefit\ for\ colleagues|your\ frevo\ voucher\ benefits\ for\ colleagues|frevo\ voucher\ benefit\ for\ widows|frevo\ voucher\ benefits\ for\ widows|frevo\ voucher\ benefit\ for\ widowers|frevo\ voucher\ benefits\ for\ widowers|frevo\ voucher\ benefit\ for\ orphans|frevo\ voucher\ benefits\ for\ orphans|frevo\ voucher\ benefit\ for\ foster\ parents|frevo\ voucher\ benefits\ for\ foster\ parents|frevo\ voucher\ benefit\ for\ single\ parents|frevo\ voucher\ benefits\ for\ single\ parents|frevo\ voucher\ benefit\ for\ new\ parents|frevo\ voucher\ benefits\ for\ new\ parents|frevo\ voucher\ benefit\ for\ expecting\ mothers|frevo\ voucher\ benefits\ for\ expecting\ mothers|frevo\ voucher\ benefit\ for\ pregnant\ women|frevo\ voucher\ benefits\ for\ pregnant\ women|frevo\ voucher\ benefit\ helpline|frevo\ voucher\ benefits\ helpline|frevo\ voucher\ benefit\ hotline|frevo\ voucher\ benefits\ hotline|frevo\ voucher\ benefit\ center|frevo\ voucher\ benefits\ center|frevo\ voucher\ benefit\ centre|frevo\ voucher\ benefits\ centre|frevo\ voucher\ benefit\ office|frevo\ voucher\ benefits\ office|frevo\ voucher\ benefit\ desk|frevo\ voucher\ benefits\ desk|frevo\ voucher\ benefit\ line|frevo\ voucher\ benefits\ line|frevo\ voucher\ benefit\ \$3000|frevo\ voucher\ benefits\ \$3000|frevo\ voucher\ benefit\ worth\ \$3000|frevo\ voucher\ benefits\ worth\ \$3000|frevo\ voucher\ benefit\ up\ to\ \$3000|frevo\ voucher\ benefits\ up\ to\ \$3000|frevo\ voucher\ benefit\ \$525|frevo\ voucher\ benefits\ \$525|frevo\ voucher\ benefit\ \$575|frevo\ voucher\ benefits\ \$575|frevo\ voucher\ benefit\ twice\ a\ month|frevo\ voucher\ benefits\ twice\ a\ month|frevo\ voucher\ benefit\ twice\ a\ year|frevo\ voucher\ benefits\ twice\ a\ year|frevo\ voucher\ benefit\ once\ a\ month|frevo\ voucher\ benefits\ once\ a\ month|frevo\ voucher\ benefit\ once\ a\ year|frevo\ voucher\ benefits\ once\ a\ year|frevo\ voucher\ benefit\.\.|frevo\ voucher\ benefits\.\.|free\ frevo\-voucher\ benefit|free\ frevo\-voucher\ benefits|includes\ frevo\-voucher\ benefit|includes\ frevo\-voucher\ benefits|with\ frevo\-voucher\ benefit|with\ frevo\-voucher\ benefits|our\ frevo\-voucher\ benefit|our\ frevo\-voucher\ benefits|your\ frevo\-voucher\ benefit|your\ frevo\-voucher\ benefits|a\ frevo\-voucher\ benefits|the\ frevo\-voucher\ benefit|monthly\ frevo\-voucher\ benefit|monthly\ frevo\-voucher\ benefits|annual\ frevo\-voucher\ benefit|annual\ frevo\-voucher\ benefits|generous\ frevo\-voucher\ benefit|generous\ frevo\-voucher\ benefits|paid\ frevo\-voucher\ benefit|paid\ frevo\-voucher\ benefits|frevo\-voucher\ benefits\ for\ employees|frevo\-voucher\ benefits\ for\ all\ staff|frevo\-voucher\ benefits\ for\ all\ employees|frevo\-voucher\ benefits\ for\ team|frevo\-voucher\ benefit\ for\ volunteers|frevo\-voucher\ benefits\ for\ volunteers|frevo\-voucher\ benefit\ for\ workers|frevo\-voucher\ benefits\ for\ workers|frevo\-voucher\ benefit\ for\ everyone|frevo\-voucher\ benefits\ for\ everyone|frevo\-voucher\ benefit\ for\ team\ members|frevo\-voucher\ benefits\ for\ team\ members|frevo\-voucher\ benefit\ for\ colleagues|frevo\-voucher\ benefits\ for\ colleagues|frevo\-voucher\ benefit\ for\ contractors|frevo\-voucher\ benefits\ for\ contractors|frevo\-voucher\ benefit\ for\ interns|frevo\-voucher\ benefits\ for\ interns|frevo\-voucher\ benefit\ package|frevo\-voucher\ benefits\ package|frevo\-voucher\ benefit\ scheme|frevo\-voucher\ benefits\ scheme|frevo\-voucher\ benefit\ policy|frevo\-voucher\ benefits\ policy|frevo\-voucher\ benefit\ perk|frevo\-voucher\ benefits\ perk|frevo\-voucher\ benefit\ options|frevo\-voucher\ benefits\ options|frevo\ voucher\ benefit\ \$3500|frevo\ voucher\ benefits\ \$3500|frevo\ voucher\ benefit\ worth\ \$3500|frevo\ voucher\ benefits\ worth\ \$3500|frevo\ voucher\ benefit\ up\ to\ \$3500|frevo\ voucher\ benefits\ up\ to\ \$3500|frevo\ voucher\ benefit\ \$625|frevo\ voucher\ benefits\ \$625|frevo\ voucher\ benefit\ \$675|frevo\ voucher\ benefits\ \$675|frevo\ voucher\ benefit\ for\ stepparents|frevo\ voucher\ benefits\ for\ stepparents|frevo\ voucher\ benefit\ for\ stepmothers|frevo\ voucher\ benefits\ for\ stepmothers|frevo\ voucher\ benefit\ for\ stepfathers|frevo\ voucher\ benefits\ for\ stepfathers|frevo\ voucher\ benefit\ for\ godparents|frevo\ voucher\ benefits\ for\ godparents|frevo\ voucher\ benefit\ for\ godmothers|frevo\ voucher\ benefits\ for\ godmothers|frevo\ voucher\ benefit\ for\ godfathers|frevo\ voucher\ benefits\ for\ godfathers|frevo\ voucher\ benefit\ for\ boyfriends|frevo\ voucher\ benefits\ for\ boyfriends|frevo\ voucher\ benefit\ for\ girlfriends|frevo\ voucher\ benefits\ for\ girlfriends|frevo\ voucher\ benefit\ marketplace|frevo\ voucher\ benefits\ marketplace|frevo\ voucher\ benefit\ store|frevo\ voucher\ benefits\ store|frevo\ voucher\ benefit\ shop|frevo\ voucher\ benefits\ shop|frevo\ voucher\ benefit\ catalog|frevo\ voucher\ benefits\ catalog|frevo\ voucher\ benefit\ catalogue|frevo\ voucher\ benefits\ catalogue|frevo\ voucher\ benefit\ directory|frevo\ voucher\ benefits\ directory|frevo\ voucher\ benefit\ guide|frevo\ voucher\ benefits\ guide|frevo\ voucher\ benefit\ handbook|frevo\ voucher\ benefits\ handbook|frevo\ voucher\ benefit\ every\ other\ month|frevo\ voucher\ benefits\ every\ other\ month|frevo\ voucher\ benefit\ every\ other\ year|frevo\ voucher\ benefits\ every\ other\ year|frevo\ voucher\ benefit\ every\ other\ week|frevo\ voucher\ benefits\ every\ other\ week|frevo\ voucher\ benefit\ twice\ weekly|frevo\ voucher\ benefits\ twice\ weekly|frevo\ voucher\ benefit\ twice\ monthly|frevo\ voucher\ benefits\ twice\ monthly|frevo\ voucher\ benefit\ twice\ yearly|frevo\ voucher\ benefits\ twice\ yearly|frevo\ voucher\ benefit\ once\ weekly|frevo\ voucher\ benefits\ once\ weekly|frevo\ voucher\ benefits\.\.\.|"frevo\ voucher\ benefit"|"frevo\ voucher\ benefits"|'frevo\ voucher\ benefit'|'frevo\ voucher\ benefits'|“frevo\ voucher\ benefit”|“frevo\ voucher\ benefits”|‘frevo\ voucher\ benefit’|‘frevo\ voucher\ benefits’|\[frevo\ voucher\ benefit\]|\[frevo\ voucher\ benefits\]|\{frevo\ voucher\ benefit\}|\{frevo\ voucher\ benefits\}|«frevo\ voucher\ benefit»|«frevo\ voucher\ benefits»|\(frevo\ voucher\ benefit|\(frevo\ voucher\ benefits|\[frevo\ voucher\ benefit|\[frevo\ voucher\ benefits|frevo​\ voucher\ benefit|frevo​\ voucher\ benefits|frevo\ voucher\ bene​fit|frevo\ voucher\ bene​fits|frevo‌\ voucher\ benefit|frevo‌\ voucher\ benefits|frevo\ voucher\ bene‌fit|frevo\ voucher\ bene‌fits|frevo‍\ voucher\ benefit|frevo‍\ voucher\ benefits|frevo\ voucher\ bene‍fit|frevo\ voucher\ bene‍fits|frevo­\ voucher\ benefit|frevo­\ voucher\ benefits|frevo\ voucher\ bene­fit|frevo\ voucher\ bene­fits|frevo⁠\ voucher\ benefit|frevo⁠\ voucher\ benefits|frevo\ voucher\ bene⁠fit|frevo\ voucher\ bene⁠fits|frevo﻿\ voucher\ benefit|frevo﻿\ voucher\ benefits|frevo\ voucher\ bene﻿fit|frevo\ voucher\ bene﻿fits|frevo\ voucher\ benefit\ \&\ perks|frevo\ voucher\ benefits\ \&\ perks|frevo\ voucher\ benefit\ \+\ perks|frevo\ voucher\ benefits\ \+\ perks|frevo\ voucher\ benefit\ \&\ benefits|frevo\ voucher\ benefits\ \&\ benefits|frevo\ voucher\ benefit\ \+\ benefits|frevo\ voucher\ benefits\ \+\ benefits|frevo\ voucher\ benefit\ \&\ extras|frevo\ voucher\ benefits\ \&\ extras|frevo\ voucher\ benefit\ \+\ extras|frevo\ voucher\ benefits\ \+\ extras|plus\ frevo\ voucher\ benefit|plus\ frevo\ voucher\ benefits|plus\ frevo\ voucher\ benefit\ program|plus\ frevo\ voucher\ benefits\ program|also\ frevo\ voucher\ benefit|also\ frevo\ voucher\ benefits|also\ frevo\ voucher\ benefit\ program|also\ frevo\ voucher\ benefits\ program|our\ frevo\ voucher\ benefit\ scheme|our\ frevo\ voucher\ benefits\ scheme|our\ frevo\ voucher\ benefit\ perk|our\ frevo\ voucher\ benefits\ perk|your\ frevo\ voucher\ benefits\ program|your\ frevo\ voucher\ benefits\ plan|your\ frevo\ voucher\ benefit\ package|your\ frevo\ voucher\ benefits\ package|your\ frevo\ voucher\ benefit\ scheme|your\ frevo\ voucher\ benefits\ scheme|your\ frevo\ voucher\ benefit\ perk|your\ frevo\ voucher\ benefits\ perk|the\ frevo\ voucher\ benefits\ program|the\ frevo\ voucher\ benefits\ scheme|the\ frevo\ voucher\ benefits\ perk|a\ frevo\ voucher\ benefits\ scheme|a\ frevo\ voucher\ benefits\ perk|free\ frevo\ voucher\ benefit\ package|free\ frevo\ voucher\ benefits\ package|free\ frevo\ voucher\ benefit\ scheme|free\ frevo\ voucher\ benefits\ scheme|free\ frevo\ voucher\ benefit\ perk|free\ frevo\ voucher\ benefits\ perk|staff\ frevo\ voucher\ benefits\ program|staff\ frevo\ voucher\ benefit\ plan|staff\ frevo\ voucher\ benefits\ plan|staff\ frevo\ voucher\ benefit\ package|staff\ frevo\ voucher\ benefits\ package|staff\ frevo\ voucher\ benefit\ scheme|staff\ frevo\ voucher\ benefits\ scheme|staff\ frevo\ voucher\ benefit\ perk|staff\ frevo\ voucher\ benefits\ perk|employee\ frevo\ voucher\ benefits\ plan|employee\ frevo\ voucher\ benefit\ package|employee\ frevo\ voucher\ benefits\ package|employee\ frevo\ voucher\ benefit\ scheme|employee\ frevo\ voucher\ benefits\ scheme|employee\ frevo\ voucher\ benefit\ perk|employee\ frevo\ voucher\ benefits\ perk|monthly\ frevo\ voucher\ benefit\ scheme|monthly\ frevo\ voucher\ benefits\ scheme|monthly\ frevo\ voucher\ benefit\ perk|monthly\ frevo\ voucher\ benefits\ perk|annual\ frevo\ voucher\ benefits\ program|annual\ frevo\ voucher\ benefits\ plan|annual\ frevo\ voucher\ benefits\ package|annual\ frevo\ voucher\ benefit\ scheme|annual\ frevo\ voucher\ benefits\ scheme|annual\ frevo\ voucher\ benefit\ perk|annual\ frevo\ voucher\ benefits\ perk|generous\ frevo\ voucher\ benefits\ plan|generous\ frevo\ voucher\ benefits\ package|generous\ frevo\ voucher\ benefit\ scheme|generous\ frevo\ voucher\ benefits\ scheme|generous\ frevo\ voucher\ benefit\ perk|generous\ frevo\ voucher\ benefits\ perk|paid\ frevo\ voucher\ benefit\ program|paid\ frevo\ voucher\ benefits\ program|paid\ frevo\ voucher\ benefit\ plan|paid\ frevo\ voucher\ benefits\ plan|paid\ frevo\ voucher\ benefit\ package|paid\ frevo\ voucher\ benefits\ package|paid\ frevo\ voucher\ benefit\ scheme|paid\ frevo\ voucher\ benefits\ scheme|paid\ frevo\ voucher\ benefit\ perk|paid\ frevo\ voucher\ benefits\ perk|includes\ frevo\ voucher\ benefits\ program|includes\ frevo\ voucher\ benefit\ plan|includes\ frevo\ voucher\ benefits\ plan|includes\ frevo\ voucher\ benefit\ package|includes\ frevo\ voucher\ benefits\ package|includes\ frevo\ voucher\ benefit\ scheme|includes\ frevo\ voucher\ benefits\ scheme|includes\ frevo\ voucher\ benefit\ perk|includes\ frevo\ voucher\ benefits\ perk|with\ frevo\ voucher\ benefit\ program|with\ frevo\ voucher\ benefits\ program|with\ frevo\ voucher\ benefit\ plan|with\ frevo\ voucher\ benefits\ plan|with\ frevo\ voucher\ benefit\ package|with\ frevo\ voucher\ benefits\ package|with\ frevo\ voucher\ benefit\ scheme|with\ frevo\ voucher\ benefits\ scheme|with\ frevo\ voucher\ benefit\ perk|with\ frevo\ voucher\ benefits\ perk|frevo\ voucher\ benefit\ for\ fiances|frevo\ voucher\ benefits\ for\ fiances|frevo\ voucher\ benefit\ for\ fiancees|frevo\ voucher\ benefits\ for\ fiancees|frevo\ voucher\ benefit\ for\ roommates|frevo\ voucher\ benefits\ for\ roommates|frevo\ voucher\ benefit\ for\ housemates|frevo\ voucher\ benefits\ for\ housemates|frevo\ voucher\ benefit\ for\ neighbors|frevo\ voucher\ benefits\ for\ neighbors|frevo\ voucher\ benefit\ for\ neighbours|frevo\ voucher\ benefits\ for\ neighbours|frevo\ voucher\ benefit\ for\ guests|frevo\ voucher\ benefits\ for\ guests|frevo\ voucher\ benefit\ for\ visitors|frevo\ voucher\ benefits\ for\ visitors|frevo\ voucher\ benefit\ lounge|frevo\ voucher\ benefits\ lounge|frevo\ voucher\ benefit\ room|frevo\ voucher\ benefits\ room|frevo\ voucher\ benefit\ space|frevo\ voucher\ benefits\ space|frevo\ voucher\ benefit\ area|frevo\ voucher\ benefits\ area|frevo\ voucher\ benefit\ zone|frevo\ voucher\ benefits\ zone|frevo\ voucher\ benefit\ corner|frevo\ voucher\ benefits\ corner|frevo\ voucher\ benefit\ hub|frevo\ voucher\ benefits\ hub|frevo\ voucher\ benefit\ club|frevo\ voucher\ benefits\ club|frevo\ voucher\ benefit\ \$4000|frevo\ voucher\ benefits\ \$4000|frevo\ voucher\ benefit\ worth\ \$4000|frevo\ voucher\ benefits\ worth\ \$4000|frevo\ voucher\ benefit\ up\ to\ \$4000|frevo\ voucher\ benefits\ up\ to\ \$4000|frevo\ voucher\ benefit\ \$725|frevo\ voucher\ benefits\ \$725|frevo\ voucher\ benefit\ \$775|frevo\ voucher\ benefits\ \$775|frevo\ voucher\ benefit\ every\ fortnight|frevo\ voucher\ benefits\ every\ fortnight|frevo\ voucher\ benefit\ fortnightly|frevo\ voucher\ benefits\ fortnightly|frevo\ voucher\ benefit\ biweekly|frevo\ voucher\ benefits\ biweekly|frevo\ voucher\ benefit\ every\ two\ weeks|frevo\ voucher\ benefits\ every\ two\ weeks|frevo\ voucher\ benefit\ every\ two\ months|frevo\ voucher\ benefits\ every\ two\ months|frevo\ voucher\ benefit\~|frevo\ voucher\ benefits\~|frevo\ voucher\ benefit\*|frevo\ voucher\ benefits\*|frevo\ voucher\ benefit\ for\ landlords|frevo\ voucher\ benefits\ for\ landlords|frevo\ voucher\ benefit\ for\ landladies|frevo\ voucher\ benefits\ for\ landladies|frevo\ voucher\ benefit\ for\ tenants|frevo\ voucher\ benefits\ for\ tenants|frevo\ voucher\ benefit\ for\ renters|frevo\ voucher\ benefits\ for\ renters|frevo\ voucher\ benefit\ for\ homeowners|frevo\ voucher\ benefits\ for\ homeowners|frevo\ voucher\ benefit\ for\ residents|frevo\ voucher\ benefits\ for\ residents|frevo\ voucher\ benefit\ for\ occupants|frevo\ voucher\ benefits\ for\ occupants|frevo\ voucher\ benefit\ for\ dwellers|frevo\ voucher\ benefits\ for\ dwellers|frevo\ voucher\ benefit\ for\ lodgers|frevo\ voucher\ benefits\ for\ lodgers|frevo\ voucher\ benefit\ for\ boarders|frevo\ voucher\ benefits\ for\ boarders|frevo\ voucher\ benefit\ arena|frevo\ voucher\ benefits\ arena|frevo\ voucher\ benefit\ stadium|frevo\ voucher\ benefits\ stadium|frevo\ voucher\ benefit\ venue|frevo\ voucher\ benefits\ venue|frevo\ voucher\ benefit\ campus|frevo\ voucher\ benefits\ campus|frevo\ voucher\ benefit\ facility|frevo\ voucher\ benefits\ facility|frevo\ voucher\ benefit\ complex|frevo\ voucher\ benefits\ complex|frevo\ voucher\ benefit\ pavilion|frevo\ voucher\ benefits\ pavilion|frevo\ voucher\ benefit\ terrace|frevo\ voucher\ benefits\ terrace|frevo\ voucher\ benefit\ balcony|frevo\ voucher\ benefits\ balcony|frevo\ voucher\ benefit\ deck|frevo\ voucher\ benefits\ deck|frevo\ voucher\ benefit\ patio|frevo\ voucher\ benefits\ patio|frevo\ voucher\ benefit\ \$4500|frevo\ voucher\ benefits\ \$4500|frevo\ voucher\ benefit\ worth\ \$4500|frevo\ voucher\ benefits\ worth\ \$4500|frevo\ voucher\ benefit\ up\ to\ \$4500|frevo\ voucher\ benefits\ up\ to\ \$4500|frevo\ voucher\ benefit\ \$825|frevo\ voucher\ benefits\ \$825|frevo\ voucher\ benefit\ \$875|frevo\ voucher\ benefits\ \$875|frevo\ voucher\ benefit\ each\ quarter|frevo\ voucher\ benefits\ each\ quarter|frevo\ voucher\ benefit\ per\ quarter|frevo\ voucher\ benefits\ per\ quarter|frevo\ voucher\ benefit\ every\ semester|frevo\ voucher\ benefits\ every\ semester|frevo\ voucher\ benefit\ each\ semester|frevo\ voucher\ benefits\ each\ semester|frevo\ voucher\ benefit\ per\ semester|frevo\ voucher\ benefits\ per\ semester|frevo\ voucher\ benefit\ every\ trimester|frevo\ voucher\ benefits\ every\ trimester|frevo\ voucher\ benefit\^|frevo\ voucher\ benefits\^|frevo\ voucher\ benefit\#|frevo\ voucher\ benefits\#|frevo\ voucher\ benefit@|frevo\ voucher\ benefits@|•frevo\ voucher\ benefit|•frevo\ voucher\ benefits|\*\ frevo\ voucher\ benefit|\*\ frevo\ voucher\ benefits|>\ frevo\ voucher\ benefit|>\ frevo\ voucher\ benefits|—\ frevo\ voucher\ benefit|—\ frevo\ voucher\ benefits|–\ frevo\ voucher\ benefit|–\ frevo\ voucher\ benefits|enjoy\ frevo\ voucher\ benefit|enjoy\ frevo\ voucher\ benefits|enjoy\ frevo\ voucher\ benefit\ program|enjoy\ frevo\ voucher\ benefits\ program|get\ frevo\ voucher\ benefit|get\ frevo\ voucher\ benefits|get\ frevo\ voucher\ benefit\ program|get\ frevo\ voucher\ benefits\ program|receive\ frevo\ voucher\ benefit|receive\ frevo\ voucher\ benefits|receive\ frevo\ voucher\ benefit\ program|receive\ frevo\ voucher\ benefits\ program|offering\ frevo\ voucher\ benefit|offering\ frevo\ voucher\ benefits|offering\ frevo\ voucher\ benefit\ program|offering\ frevo\ voucher\ benefits\ program|providing\ frevo\ voucher\ benefit|providing\ frevo\ voucher\ benefits|providing\ frevo\ voucher\ benefit\ program|providing\ frevo\ voucher\ benefits\ program|featuring\ frevo\ voucher\ benefit|featuring\ frevo\ voucher\ benefits|featuring\ frevo\ voucher\ benefit\ program|featuring\ frevo\ voucher\ benefits\ program|frevo\ voucher\ benefit\ \&\ rewards|frevo\ voucher\ benefits\ \&\ rewards|frevo\ voucher\ benefit\ \+\ rewards|frevo\ voucher\ benefits\ \+\ rewards|frevo\ voucher\ benefit\ \&\ savings|frevo\ voucher\ benefits\ \&\ savings|frevo\ voucher\ benefit\ \+\ savings|frevo\ voucher\ benefits\ \+\ savings|frevo\ voucher\ benefit\ \&\ discounts|frevo\ voucher\ benefits\ \&\ discounts|frevo\ voucher\ benefit\ \+\ discounts|frevo\ voucher\ benefits\ \+\ discounts|‹frevo\ voucher\ benefit›|‹frevo\ voucher\ benefits›|„frevo\ voucher\ benefit“|„frevo\ voucher\ benefits“|〈frevo\ voucher\ benefit〉|〈frevo\ voucher\ benefits〉|​frevo\ voucher\ benefit|​frevo\ voucher\ benefits|frevo\ voucher\ benefit​|frevo\ voucher\ benefits​|⁠frevo\ voucher\ benefit|⁠frevo\ voucher\ benefits|frevo\ voucher\ benefit⁠|frevo\ voucher\ benefits⁠|﻿frevo\ voucher\ benefit|﻿frevo\ voucher\ benefits|frevo\ voucher\ benefit﻿|frevo\ voucher\ benefits﻿|great\ frevo\ voucher\ benefit|great\ frevo\ voucher\ benefits|great\ frevo\ voucher\ benefit\ program|discounted\ frevo\ voucher\ benefit|discounted\ frevo\ voucher\ benefits|discounted\ frevo\ voucher\ benefit\ program|employer\-paid\ frevo\ voucher\ benefit|employer\-paid\ frevo\ voucher\ benefits|employer\-paid\ frevo\ voucher\ benefit\ program|company\-paid\ frevo\ voucher\ benefit|company\-paid\ frevo\ voucher\ benefits|company\-paid\ frevo\ voucher\ benefit\ program|exclusive\ frevo\ voucher\ benefit|exclusive\ frevo\ voucher\ benefits|exclusive\ frevo\ voucher\ benefit\ program|premium\ frevo\ voucher\ benefit|premium\ frevo\ voucher\ benefits|premium\ frevo\ voucher\ benefit\ program|frevo\ voucher\ benefit\ after\ probation|frevo\ voucher\ benefits\ after\ probation|frevo\ voucher\ benefit\ for\ part\-time\ employees|frevo\ voucher\ benefits\ for\ part\-time\ employees|frevo\ voucher\ benefit\ for\ full\-time\ employees|frevo\ voucher\ benefits\ for\ full\-time\ employees|frevo\ voucher\ benefit\?\?|frevo\ voucher\ benefits\?\?|frevo\ voucher\ benefits!\?|frevo\ voucher\ benefit\ for\ customers|frevo\ voucher\ benefits\ for\ customers|frevo\ voucher\ benefit\ for\ clients|frevo\ voucher\ benefits\ for\ clients|frevo\ voucher\ benefits\ for\ members|frevo\ voucher\ benefit\ for\ subscribers|frevo\ voucher\ benefits\ for\ subscribers|frevo\ voucher\ benefit\ for\ patrons|frevo\ voucher\ benefits\ for\ patrons|frevo\ voucher\ benefit\ for\ shoppers|frevo\ voucher\ benefits\ for\ shoppers|frevo\ voucher\ benefit\ for\ buyers|frevo\ voucher\ benefits\ for\ buyers|frevo\ voucher\ benefit\ for\ users|frevo\ voucher\ benefits\ for\ users|frevo\ voucher\ benefit\ studio|frevo\ voucher\ benefits\ studio|frevo\ voucher\ benefit\ gymnasium|frevo\ voucher\ benefits\ gymnasium|frevo\ voucher\ benefit\ courtyard|frevo\ voucher\ benefits\ courtyard|frevo\ voucher\ benefit\ garden|frevo\ voucher\ benefits\ garden|frevo\ voucher\ benefit\ rooftop|frevo\ voucher\ benefits\ rooftop|frevo\ voucher\ benefit\ clubhouse|frevo\ voucher\ benefits\ clubhouse|frevo\ voucher\ benefit\ lodge|frevo\ voucher\ benefits\ lodge|frevo\ voucher\ benefit\ resort|frevo\ voucher\ benefits\ resort|frevo\ voucher\ benefit\ \$5000|frevo\ voucher\ benefits\ \$5000|frevo\ voucher\ benefit\ worth\ \$5000|frevo\ voucher\ benefits\ worth\ \$5000|frevo\ voucher\ benefit\ up\ to\ \$5000|frevo\ voucher\ benefits\ up\ to\ \$5000|frevo\ voucher\ benefit\ \$925|frevo\ voucher\ benefits\ \$925|frevo\ voucher\ benefit\ \$975|frevo\ voucher\ benefits\ \$975|frevo\ voucher\ benefit\ per\ annum|frevo\ voucher\ benefits\ per\ annum|frevo\ voucher\ benefit\ each\ trimester|frevo\ voucher\ benefits\ each\ trimester|frevo\ voucher\ benefit\ per\ trimester|frevo\ voucher\ benefits\ per\ trimester|frevo\ voucher\ benefit\ every\ academic\ year|frevo\ voucher\ benefits\ every\ academic\ year|frevo\ voucher\ benefit\ each\ academic\ year|frevo\ voucher\ benefits\ each\ academic\ year|claim\ frevo\ voucher\ benefit|claim\ frevo\ voucher\ benefits|redeem\ frevo\ voucher\ benefit|redeem\ frevo\ voucher\ benefits|unlock\ frevo\ voucher\ benefit|unlock\ frevo\ voucher\ benefits|access\ frevo\ voucher\ benefit|access\ frevo\ voucher\ benefits|explore\ frevo\ voucher\ benefit|explore\ frevo\ voucher\ benefits|discover\ frevo\ voucher\ benefit|discover\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ \&\ bonuses|frevo\ voucher\ benefits\ \&\ bonuses|frevo\ voucher\ benefit\ \+\ bonuses|frevo\ voucher\ benefits\ \+\ bonuses|frevo\ voucher\ benefit\ \&\ offers|frevo\ voucher\ benefits\ \&\ offers|frevo\ voucher\ benefit\ \+\ offers|frevo\ voucher\ benefits\ \+\ offers|frevo\ voucher\ benefit\ \&\ deals|frevo\ voucher\ benefits\ \&\ deals|frevo\ voucher\ benefit\ \+\ deals|frevo\ voucher\ benefits\ \+\ deals|《frevo\ voucher\ benefit》|《frevo\ voucher\ benefits》|「frevo\ voucher\ benefit」|「frevo\ voucher\ benefits」|【frevo\ voucher\ benefit】|【frevo\ voucher\ benefits】|frevo\ voucher\ benefit%|frevo\ voucher\ benefits%|amazing\ frevo\ voucher\ benefit|amazing\ frevo\ voucher\ benefits|amazing\ frevo\ voucher\ benefit\ program|wonderful\ frevo\ voucher\ benefit|wonderful\ frevo\ voucher\ benefits|wonderful\ frevo\ voucher\ benefit\ program|outstanding\ frevo\ voucher\ benefit|outstanding\ frevo\ voucher\ benefits|outstanding\ frevo\ voucher\ benefit\ program|exceptional\ frevo\ voucher\ benefit|exceptional\ frevo\ voucher\ benefits|exceptional\ frevo\ voucher\ benefit\ program|special\ frevo\ voucher\ benefit|special\ frevo\ voucher\ benefits|special\ frevo\ voucher\ benefit\ program|unique\ frevo\ voucher\ benefit|unique\ frevo\ voucher\ benefits|unique\ frevo\ voucher\ benefit\ program|\$200\ frevo\ voucher\ benefit|\$200\ frevo\ voucher\ benefits|\$500\ frevo\ voucher\ benefit|\$500\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ up\ to\ \$500|frevo\ voucher\ benefits\ up\ to\ \$500|frevo\ voucher\ benefit\ on\ fridays|frevo\ voucher\ benefits\ on\ fridays|frevo\ voucher\ benefit\ on\ weekends|frevo\ voucher\ benefits\ on\ weekends|frevo\ voucher\ benefit\ every\ friday|frevo\ voucher\ benefit\ each\ friday|frevo\ voucher\ benefit\ for\ athletes|frevo\ voucher\ benefits\ for\ athletes|frevo\ voucher\ benefit\ for\ players|frevo\ voucher\ benefits\ for\ players|frevo\ voucher\ benefit\ for\ coaches|frevo\ voucher\ benefits\ for\ coaches|frevo\ voucher\ benefit\ for\ referees|frevo\ voucher\ benefits\ for\ referees|frevo\ voucher\ benefit\ for\ spectators|frevo\ voucher\ benefits\ for\ spectators|frevo\ voucher\ benefit\ for\ fans|frevo\ voucher\ benefits\ for\ fans|frevo\ voucher\ benefit\ for\ supporters|frevo\ voucher\ benefits\ for\ supporters|frevo\ voucher\ benefit\ field|frevo\ voucher\ benefits\ field|frevo\ voucher\ benefit\ court|frevo\ voucher\ benefits\ court|frevo\ voucher\ benefit\ pitch|frevo\ voucher\ benefits\ pitch|frevo\ voucher\ benefit\ rink|frevo\ voucher\ benefits\ rink|frevo\ voucher\ benefit\ pool|frevo\ voucher\ benefits\ pool|frevo\ voucher\ benefit\ track|frevo\ voucher\ benefits\ track|frevo\ voucher\ benefit\ trail|frevo\ voucher\ benefits\ trail|frevo\ voucher\ benefit\ beach|frevo\ voucher\ benefits\ beach|frevo\ voucher\ benefit\ \$5500|frevo\ voucher\ benefits\ \$5500|frevo\ voucher\ benefit\ worth\ \$5500|frevo\ voucher\ benefits\ worth\ \$5500|frevo\ voucher\ benefit\ up\ to\ \$5500|frevo\ voucher\ benefits\ up\ to\ \$5500|frevo\ voucher\ benefit\ \$1025|frevo\ voucher\ benefits\ \$1025|frevo\ voucher\ benefit\ \$1075|frevo\ voucher\ benefits\ \$1075|frevo\ voucher\ benefit\ each\ season|frevo\ voucher\ benefits\ each\ season|frevo\ voucher\ benefit\ per\ season|frevo\ voucher\ benefits\ per\ season|frevo\ voucher\ benefit\ every\ term|frevo\ voucher\ benefits\ every\ term|frevo\ voucher\ benefit\ each\ term|frevo\ voucher\ benefits\ each\ term|frevo\ voucher\ benefit\ per\ term|frevo\ voucher\ benefits\ per\ term|join\ frevo\ voucher\ benefit|join\ frevo\ voucher\ benefits|try\ frevo\ voucher\ benefit|try\ frevo\ voucher\ benefits|book\ frevo\ voucher\ benefit|book\ frevo\ voucher\ benefits|reserve\ frevo\ voucher\ benefit|reserve\ frevo\ voucher\ benefits|schedule\ frevo\ voucher\ benefit|schedule\ frevo\ voucher\ benefits|attend\ frevo\ voucher\ benefit|attend\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ \&\ prizes|frevo\ voucher\ benefits\ \&\ prizes|frevo\ voucher\ benefit\ \+\ prizes|frevo\ voucher\ benefits\ \+\ prizes|frevo\ voucher\ benefit\ \&\ gifts|frevo\ voucher\ benefits\ \&\ gifts|frevo\ voucher\ benefit\ \+\ gifts|frevo\ voucher\ benefits\ \+\ gifts|frevo\ voucher\ benefit\ \&\ treats|frevo\ voucher\ benefits\ \&\ treats|frevo\ voucher\ benefit\ \+\ treats|frevo\ voucher\ benefits\ \+\ treats|〔frevo\ voucher\ benefit〕|〔frevo\ voucher\ benefits〕|『frevo\ voucher\ benefit』|『frevo\ voucher\ benefits』|frevo\ voucher\ benefit_|frevo\ voucher\ benefits_|frevo\ voucher\ benefit>|frevo\ voucher\ benefits>|our\ weekly\ frevo\ voucher\ benefit|our\ weekly\ frevo\ voucher\ benefits|our\ monthly\ frevo\ voucher\ benefit|our\ monthly\ frevo\ voucher\ benefits|frevo\ voucher\ benefits\ of\ \$75|weekly\ frevo\ voucher\ benefits\ package|frevo\ voucher\ benefit\ for\ casual\ staff|frevo\ voucher\ benefits\ for\ casual\ staff|frevo\ voucher\ benefit\ for\ agency\ staff|frevo\ voucher\ benefits\ for\ agency\ staff|frevo\ voucher\ benefit\ for\ associates|frevo\ voucher\ benefits\ for\ associates|frevo\ voucher\ benefit\ for\ consultants|frevo\ voucher\ benefits\ for\ consultants|frevo\ voucher\ benefit\ for\ bar\ staff|frevo\ voucher\ benefits\ for\ bar\ staff|frevo\ voucher\ benefit\ for\ leadership|frevo\ voucher\ benefits\ for\ leadership|frevo\ voucher\ benefit\ for\ supervisors|frevo\ voucher\ benefits\ for\ supervisors|frevo\ voucher\ benefit\ of\ 200\ dollars|frevo\ voucher\ benefits\ of\ 200\ dollars|frevo\ voucher\ benefit\ for\ employees\ only|frevo\ voucher\ benefits\ for\ employees\ only|frevo\ voucher\ benefit\ up\ to\ \$50|frevo\ voucher\ benefits\ up\ to\ \$50|frevo\ voucher\ benefit\ \$50|frevo\ voucher\ benefits\ \$50|frevo\ voucher\ benefit\ \-\ free|frevo\ voucher\ benefits\ \-\ free|frevo\ voucher\ benefit\ starting\ now|frevo\ voucher\ benefits\ starting\ now|unlimited\ frevo\ voucher\ benefit|unlimited\ frevo\ voucher\ benefits|unlimited\ frevo\ voucher\ benefit\ program|full\ frevo\ voucher\ benefit|full\ frevo\ voucher\ benefits|full\ frevo\ voucher\ benefit\ program|comprehensive\ frevo\ voucher\ benefit|comprehensive\ frevo\ voucher\ benefits|comprehensive\ frevo\ voucher\ benefit\ program|onsite\ frevo\ voucher\ benefit|onsite\ frevo\ voucher\ benefits|onsite\ frevo\ voucher\ benefit\ program|on\-site\ frevo\ voucher\ benefit|on\-site\ frevo\ voucher\ benefits|on\-site\ frevo\ voucher\ benefit\ program|frevo\ voucher\ benefit\ programme|frevo\ voucher\ benefits\ programme|frevo\ voucher\ benefit\ programmes|frevo\ voucher\ benefit\ \(annual\)|frevo\ voucher\ benefits\ \(annual\)|frevo\ voucher\ benefit\ covered|frevo\ voucher\ benefits\ covered|frevo\ voucher\ benefit\ upon\ joining|frevo\ voucher\ benefits\ upon\ joining|frevo\ voucher\ benefit\ on\ joining|frevo\ voucher\ benefit\ when\ you\ join|frevo\ voucher\ benefit\ program:|frevo\ voucher\ benefit\ program\?|frevo\ voucher\ benefits\ program:|\*\*frevo\ voucher\ benefit\ program\*\*|\*frevo\ voucher\ benefit\ program\*|frevo\ voucher\ benefit\ deals|frevo\ voucher\ benefit\ offers|frevo\ voucher\ benefits\ deals|frevo\ voucher\ benefits\ offers|frevo\ voucher\ benefit\ included\?|frevo\ voucher\ benefits\ included\?|frevo\ voucher\ benefit\ guaranteed|frevo\ voucher\ benefits\ guaranteed|frevo\ voucher\ benefit\ on\ us|frevo\ voucher\ benefits\ on\ us|frevo\ voucher\ benefit\ too|frevo\ voucher\ benefits\ too|frevo\ voucher\ benefit\ in\ pay|frevo\ voucher\ benefits\ in\ pay|frevo\ voucher\ benefit\ \(level\ 2\)|frevo\ voucher\ benefits\ \(level\ 2\)|frevo\ voucher\ benefit\ level\ 2|frevo\ voucher\ benefits\ level\ 2|frevo\ voucher\ benefit\ \(level\ 3\)|frevo\ voucher\ benefit\ level\ 3|frevo\ voucher\ benefit\ \(optional\)|frevo\ voucher\ benefits\ \(optional\)|frevo\ voucher\ benefit\ \(voluntary\)|frevo\ voucher\ benefits\ \(voluntary\)|frevo\ voucher\ benefit\ \(elective\)|frevo\ voucher\ benefits\ \(elective\)|frevo\ voucher\ benefit\ \(extra\)|frevo\ voucher\ benefits\ \(extra\)|frevo\ voucher\ benefit\ \(bonus\)|frevo\ voucher\ benefits\ \(bonus\)|frevo\ voucher\ benefit\ \(additional\)|frevo\ voucher\ benefits\ \(additional\)|frevo\ voucher\ benefit\ \(available\)|frevo\ voucher\ benefits\ \(available\)|frevo\ voucher\ benefit\ \(offered\)|frevo\ voucher\ benefits\ \(offered\)|frevo\ voucher\ benefit\ \(provided\)|frevo\ voucher\ benefits\ \(provided\)|frevo\ voucher\ benefit\ \(complimentary\)|frevo\ voucher\ benefits\ \(complimentary\)|frevo\ voucher\ benefit\ \(free\ of\ charge\)|frevo\ voucher\ benefits\ \(free\ of\ charge\)|frevo\ voucher\ benefit\ \(at\ no\ cost\)|frevo\ voucher\ benefits\ \(at\ no\ cost\)|frevo\ voucher\ benefit\ \(where\ applicable\)|frevo\ voucher\ benefits\ \(where\ applicable\)|frevo\ voucher\ benefit\ \(subject\ to\ availability\)|frevo\ voucher\ benefits\ \(subject\ to\ availability\)|frevo\ voucher\ benefit\ \(terms\ apply\)|frevo\ voucher\ benefits\ \(terms\ apply\)|frevo\ voucher\ benefit\ optional|frevo\ voucher\ benefits\ optional|optional\ frevo\ voucher\ benefit|optional\ frevo\ voucher\ benefits|frevo\ voucher\ optional\ benefit|frevo\ voucher\ optional\ benefits|frevo\ voucher\ benefit\ as\ an\ extra|frevo\ voucher\ benefits\ as\ an\ extra|frevo\ voucher\ benefit\ as\ a\ bonus|frevo\ voucher\ benefits\ as\ a\ bonus|frevo\ voucher\ benefit\ where\ applicable|frevo\ voucher\ benefits\ where\ applicable|frevo\ voucher\ benefit\ subject\ to\ availability|frevo\ voucher\ benefits\ subject\ to\ availability|frevo\ voucher\ benefit\ terms\ apply|frevo\ voucher\ benefits\ terms\ apply|frevo\ voucher\ benefit\ at\ no\ extra\ cost|frevo\ voucher\ benefits\ at\ no\ extra\ cost|frevo\ voucher\ benefit\ free\ of\ charge|frevo\ voucher\ benefits\ free\ of\ charge|frevo\ voucher\ benefit\ at\ no\ charge|frevo\ voucher\ benefits\ at\ no\ charge|frevo\ voucher\ benefit\ as\ part\ of\ compensation|frevo\ voucher\ benefits\ as\ part\ of\ compensation|frevo\ voucher\ benefit\ available\ now|frevo\ voucher\ benefits\ available\ now|frevo\ voucher\ benefit\ to\ employees|frevo\ voucher\ benefits\ to\ employees|frevo\ voucher\ benefit\ offering|frevo\ voucher\ benefits\ offering|frevo\ voucher\ benefit\ as\ well|frevo\ voucher\ benefits\ as\ well|frevo\ voucher\ benefit\ daily|frevo\ voucher\ benefits\ daily|frevo\ voucher\ benefit\ at\ work|frevo\ voucher\ benefits\ at\ work|frevo\ voucher\ benefit\ on\ site|frevo\ voucher\ benefits\ on\ site|frevo\ voucher\ benefit\ program\ at\ work|frevo\ voucher\ benefit\ program\ on\ site|frevo\ voucher\ benefit—included|frevo\ voucher\ benefits—included|frevo\ voucher\ benefit\ \&\ program|frevo\ voucher\ benefits\ \&\ program|frevo\ voucher\ benefit\ \(no\ cost\)|frevo\ voucher\ benefits\ \(no\ cost\)|frevo\ voucher\ benefit\ for\ the\ season|frevo\ voucher\ benefits\ for\ the\ season|frevo\ voucher\ benefit\ annual|frevo\ voucher\ benefits\ annual|eligible\ for\ frevo\ voucher\ benefit|eligible\ for\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ eligible|frevo\ voucher\ benefits\ eligible|free\ frevo\ voucher\ benefit\ \(optional\)|free\ frevo\ voucher\ benefits\ \(optional\)|frevo\ voucher\ benefit\ \(perk\)|frevo\ voucher\ benefits\ \(perk\)|frevo\ voucher\ benefit\ \(yearly\)|frevo\ voucher\ benefits\ \(yearly\)|frevo\ voucher\ benefit\ \(seasonal\)|frevo\ voucher\ benefits\ \(seasonal\)|frevo\ voucher\ benefit\ \(unlimited\)|frevo\ voucher\ benefits\ \(unlimited\)|frevo\ voucher\ benefit\ \(for\ all\)|frevo\ voucher\ benefits\ \(for\ all\)|frevo\ voucher\ benefit\ \(season\)|frevo\ voucher\ benefits\ \(season\)|frevo\ voucher\ benefit\ for\ cousin|frevo\ voucher\ benefits\ for\ cousin|frevo\ voucher\ benefit\ for\ son|frevo\ voucher\ benefits\ for\ son|frevo\ voucher\ benefit\ for\ daughter|frevo\ voucher\ benefits\ for\ daughter|frevo\ voucher\ benefit\ for\ brother|frevo\ voucher\ benefits\ for\ brother|frevo\ voucher\ benefit\ for\ sister|frevo\ voucher\ benefits\ for\ sister|frevo\ voucher\ benefit\ for\ husband|frevo\ voucher\ benefits\ for\ husband|frevo\ voucher\ benefit\ for\ wife|frevo\ voucher\ benefits\ for\ wife|frevo\ voucher\ benefit\ for\ niece|frevo\ voucher\ benefits\ for\ niece|frevo\ voucher\ benefit\ for\ nephew|frevo\ voucher\ benefits\ for\ nephew|frevo\ voucher\ benefit\ for\ uncle|frevo\ voucher\ benefits\ for\ uncle|frevo\ voucher\ benefit\ for\ aunt|frevo\ voucher\ benefits\ for\ aunt|frevo\ voucher\ benefit\ for\ grandchild|frevo\ voucher\ benefits\ for\ grandchild|frevo\ voucher\ benefit\ for\ sibling|frevo\ voucher\ benefits\ for\ sibling|frevo\ voucher\ benefit\ for\ parent|frevo\ voucher\ benefits\ for\ parent|frevo\ voucher\ benefit\ for\ mother|frevo\ voucher\ benefits\ for\ mother|frevo\ voucher\ benefit\ for\ father|frevo\ voucher\ benefits\ for\ father|frevo\ voucher\ benefit\ for\ child|frevo\ voucher\ benefits\ for\ child|frevo\ voucher\ benefit\ for\ spouse|frevo\ voucher\ benefits\ for\ spouse|frevo\ voucher\ benefit\ for\ partner|frevo\ voucher\ benefits\ for\ partner|frevo\ voucher\ benefit\ for\ dependent|frevo\ voucher\ benefits\ for\ dependent|frevo\ voucher\ benefit\ for\ retiree|frevo\ voucher\ benefits\ for\ retiree|frevo\ voucher\ benefit\ for\ veteran|frevo\ voucher\ benefits\ for\ veteran|frevo\ voucher\ benefit\ for\ senior|frevo\ voucher\ benefits\ for\ senior|frevo\ voucher\ benefit\ for\ grandparent|frevo\ voucher\ benefits\ for\ grandparent|frevo\ voucher\ benefit\ for\ toddler|frevo\ voucher\ benefits\ for\ toddler|frevo\ voucher\ benefit\ for\ infant|frevo\ voucher\ benefits\ for\ infant|frevo\ voucher\ benefit\ for\ baby|frevo\ voucher\ benefits\ for\ baby|frevo\ voucher\ benefit\ for\ teen|frevo\ voucher\ benefits\ for\ teen|frevo\ voucher\ benefit\ for\ teenager|frevo\ voucher\ benefits\ for\ teenager|frevo\ voucher\ benefit\ for\ adult|frevo\ voucher\ benefits\ for\ adult|frevo\ voucher\ benefit\ for\ woman|frevo\ voucher\ benefits\ for\ woman|frevo\ voucher\ benefit\ for\ man|frevo\ voucher\ benefits\ for\ man|frevo\ voucher\ benefit\ for\ girl|frevo\ voucher\ benefits\ for\ girl|frevo\ voucher\ benefit\ for\ boy|frevo\ voucher\ benefits\ for\ boy|frevo\ voucher\ benefit\ for\ your\ family|frevo\ voucher\ benefits\ for\ your\ family|frevo\ voucher\ benefit\ for\ family|frevo\ voucher\ benefits\ for\ family|frevo\ voucher\ benefit\ for\ your\ friends|frevo\ voucher\ benefits\ for\ your\ friends|frevo\ voucher\ benefit\ program\ included|frevo\ voucher\ benefits\ program\ included|frevo\ voucher\ benefit\ package\ included|frevo\ voucher\ benefits\ package\ included|frevo\ voucher\ benefit\ plan\ included|frevo\ voucher\ benefits\ plan\ included|frevo\ voucher\ benefit\ for\ coworkers|frevo\ voucher\ benefits\ for\ coworkers|frevo\ voucher\ benefit\ for\ co\-workers|frevo\ voucher\ benefits\ for\ co\-workers|frevo\ voucher\ benefit\ for\ coworker|frevo\ voucher\ benefits\ for\ coworker|frevo\ voucher\ benefit\ tomorrow|frevo\ voucher\ benefits\ tomorrow|frevo\ voucher\ benefit\ forever|frevo\ voucher\ benefits\ forever|frevo\ voucher\ benefit\ plus|frevo\ voucher\ benefits\ plus|frevo\ voucher\ benefit\ tonight|frevo\ voucher\ benefits\ tonight|frevo\ voucher\ benefit\ always|frevo\ voucher\ benefits\ always|frevo\ voucher\ benefit\ gym|frevo\ voucher\ benefits\ gym|frevo\ voucher\ benefit\ \(gym\)|frevo\ voucher\ benefits\ \(gym\)|frevo\ voucher\ benefit\ for\ friend|frevo\ voucher\ benefits\ for\ friend|frevo\ voucher\ benefit\ for\ friends|frevo\ voucher\ benefits\ for\ friends|frevo\ voucher\ benefit\ for\ grandma|frevo\ voucher\ benefits\ for\ grandma|frevo\ voucher\ benefit\ for\ grandpa|frevo\ voucher\ benefits\ for\ grandpa|frevo\ voucher\ benefit\ for\ roommate|frevo\ voucher\ benefits\ for\ roommate|frevo\ voucher\ benefit\ for\ boyfriend|frevo\ voucher\ benefits\ for\ boyfriend|frevo\ voucher\ benefit\ for\ girlfriend|frevo\ voucher\ benefits\ for\ girlfriend|frevo\ voucher\ benefit\ of\ \$650|frevo\ voucher\ benefits\ of\ \$650|frevo\ voucher\ benefit\ worth\ \$650|frevo\ voucher\ benefits\ worth\ \$650|frevo\ voucher\ benefit\ up\ to\ \$650|frevo\ voucher\ benefits\ up\ to\ \$650|frevo\ voucher\ benefit\ \$650|frevo\ voucher\ benefits\ \$650|frevo\ voucher\ benefit\ of\ \$750|frevo\ voucher\ benefits\ of\ \$750|frevo\ voucher\ benefit\ worth\ \$750|frevo\ voucher\ benefits\ worth\ \$750|frevo\ voucher\ benefit\ up\ to\ \$750|frevo\ voucher\ benefits\ up\ to\ \$750|frevo\ voucher\ benefit\ \$750|frevo\ voucher\ benefits\ \$750|frevo\ voucher\ benefit\ of\ \$850|frevo\ voucher\ benefits\ of\ \$850|frevo\ voucher\ benefit\ worth\ \$850|frevo\ voucher\ benefits\ worth\ \$850|frevo\ voucher\ benefit\ up\ to\ \$850|frevo\ voucher\ benefits\ up\ to\ \$850|frevo\ voucher\ benefit\ \$850|frevo\ voucher\ benefits\ \$850|frevo\ voucher\ benefit\ \(pool\)|frevo\ voucher\ benefits\ \(pool\)|frevo\ voucher\ benefit\ \(court\)|frevo\ voucher\ benefits\ \(court\)|frevo\ voucher\ benefit\ \(field\)|frevo\ voucher\ benefits\ \(field\)|frevo\ voucher\ benefit\ \(track\)|frevo\ voucher\ benefits\ \(track\)|frevo\ voucher\ benefit\ \(rink\)|frevo\ voucher\ benefits\ \(rink\)|frevo\ voucher\ benefit\ \(studio\)|frevo\ voucher\ benefits\ \(studio\)|frevo\ voucher\ benefit"|frevo\ voucher\ benefits"|frevo\ voucher\ benefit'|frevo\ voucher\ benefits'|frevo\ voucher\ benefit\]|frevo\ voucher\ benefits\]|frevo\ voucher\ benefit\}|frevo\ voucher\ benefits\}|frevo\ voucher\ benefit”|frevo\ voucher\ benefits”|frevo\ voucher\ benefit’|frevo\ voucher\ benefits’|frevo\ voucher\ benefit»|frevo\ voucher\ benefits»|employer\ frevo\ voucher\ benefit|employer\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ paid|frevo\ voucher\ benefits\ paid|frevo\ voucher\ benefit\ quarterly|frevo\ voucher\ benefits\ quarterly|frevo\ voucher\ benefit\ 2x\ a\ month|frevo\ voucher\ benefits\ 2x\ a\ month|frevo\ voucher\ benefit\ 2x\ per\ month|frevo\ voucher\ benefits\ 2x\ per\ month|frevo\ voucher\ benefit\ 2x\ monthly|frevo\ voucher\ benefits\ 2x\ monthly|\-\ frevo\ voucher\ benefit|\-\ frevo\ voucher\ benefits|•\ frevo\ voucher\ benefit|•\ frevo\ voucher\ benefits|·\ frevo\ voucher\ benefit|·\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ —|frevo\ voucher\ benefits\ —|frevo\ voucher\ benefit\ •|frevo\ voucher\ benefits\ •|frevo\ voucher\ benefit\ \(sauna\)|frevo\ voucher\ benefits\ \(sauna\)|frevo\ voucher\ benefit\ \(spa\)|frevo\ voucher\ benefits\ \(spa\)|frevo\ voucher\ benefit\ sauna|frevo\ voucher\ benefits\ sauna|frevo\ voucher\ benefit\ spa|frevo\ voucher\ benefits\ spa|frevo\ voucher\ benefit\ for\ pets|frevo\ voucher\ benefits\ for\ pets|frevo\ voucher\ benefit\ for\ pet|frevo\ voucher\ benefits\ for\ pet|frevo\ voucher\ benefit\ plus\ perks|frevo\ voucher\ benefits\ plus\ perks|frevo\ voucher\ benefit\ plus\ benefits|frevo\ voucher\ benefits\ plus\ benefits|frevo\ voucher\ benefit\ plus\ extras|frevo\ voucher\ benefits\ plus\ extras|frevo\ voucher\ benefit\ plus\ rewards|frevo\ voucher\ benefits\ plus\ rewards|frevo\ voucher\ benefit\ plus\ bonuses|frevo\ voucher\ benefits\ plus\ bonuses|frevo\ voucher\ benefit\ of\ \$450|frevo\ voucher\ benefits\ of\ \$450|frevo\ voucher\ benefit\ worth\ \$450|frevo\ voucher\ benefits\ worth\ \$450|frevo\ voucher\ benefit\ up\ to\ \$450|frevo\ voucher\ benefits\ up\ to\ \$450|frevo\ voucher\ benefit\ \$450|frevo\ voucher\ benefits\ \$450|frevo\ voucher\ benefit\ of\ \$550|frevo\ voucher\ benefits\ of\ \$550|frevo\ voucher\ benefit\ worth\ \$550|frevo\ voucher\ benefits\ worth\ \$550|frevo\ voucher\ benefit\ up\ to\ \$550|frevo\ voucher\ benefits\ up\ to\ \$550|frevo\ voucher\ benefit\ \$550|frevo\ voucher\ benefits\ \$550|frevo\ voucher\ benefit\ of\ \$350|frevo\ voucher\ benefits\ of\ \$350|frevo\ voucher\ benefit\ worth\ \$350|frevo\ voucher\ benefits\ worth\ \$350|frevo\ voucher\ benefit\ up\ to\ \$350|frevo\ voucher\ benefits\ up\ to\ \$350|frevo\ voucher\ benefit\ \$350|frevo\ voucher\ benefits\ \$350|\$350\ frevo\ voucher\ benefit|\$350\ frevo\ voucher\ benefits|up\ to\ \$350\ frevo\ voucher\ benefit|up\ to\ \$350\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ of\ \$1050|frevo\ voucher\ benefits\ of\ \$1050|frevo\ voucher\ benefit\ worth\ \$1050|frevo\ voucher\ benefits\ worth\ \$1050|frevo\ voucher\ benefit\ up\ to\ \$1050|frevo\ voucher\ benefits\ up\ to\ \$1050|frevo\ voucher\ benefit\ \$1050|frevo\ voucher\ benefits\ \$1050|\$1050\ frevo\ voucher\ benefit|\$1050\ frevo\ voucher\ benefits|up\ to\ \$1050\ frevo\ voucher\ benefit|up\ to\ \$1050\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ for\ dogs|frevo\ voucher\ benefits\ for\ dogs|frevo\ voucher\ benefit\ for\ cats|frevo\ voucher\ benefits\ for\ cats|frevo\ voucher\ benefit\ for\ pet\ owners|frevo\ voucher\ benefits\ for\ pet\ owners|frevo\ voucher\ benefit\ \(dogs\)|frevo\ voucher\ benefits\ \(dogs\)|frevo\ voucher\ benefit\ \(cats\)|frevo\ voucher\ benefits\ \(cats\)|frevo\ voucher\ benefit\ 3x\ a\ month|frevo\ voucher\ benefits\ 3x\ a\ month|frevo\ voucher\ benefit\ 3x\ per\ month|frevo\ voucher\ benefits\ 3x\ per\ month|frevo\ voucher\ benefit\ 3x\ monthly|frevo\ voucher\ benefits\ 3x\ monthly|frevo\ voucher\ benefit\ twice\ per\ month|frevo\ voucher\ benefits\ twice\ per\ month|frevo\ voucher\ benefit\ once\ per\ month|frevo\ voucher\ benefits\ once\ per\ month|frevo\ voucher\ benefit\ for\ teams|frevo\ voucher\ benefits\ for\ teams|frevo\ voucher\ benefit\ for\ the\ teams|frevo\ voucher\ benefits\ for\ the\ teams|frevo\ voucher\ benefit\ payment|frevo\ voucher\ benefits\ payment|frevo\ voucher\ benefit\ payments|frevo\ voucher\ benefits\ payments|frevo\ voucher\ benefit\ contribution|frevo\ voucher\ benefits\ contribution|frevo\ voucher\ benefit\ contributions|frevo\ voucher\ benefits\ contributions|frevo\ voucher\ benefit\ program\ \$400|frevo\ voucher\ benefits\ program\ \$400|frevo\ voucher\ benefit\ package\ \$400|frevo\ voucher\ benefits\ package\ \$400|frevo\ voucher\ benefit\ plan\ \$400|frevo\ voucher\ benefits\ plan\ \$400|frevo\ voucher\ benefit\ program\ worth\ \$400|frevo\ voucher\ benefits\ program\ worth\ \$400|frevo\ voucher\ benefit\ package\ worth\ \$400|frevo\ voucher\ benefits\ package\ worth\ \$400|free\ frevo\ voucher\ benefit\ \$400|free\ frevo\ voucher\ benefits\ \$400|frevo\ voucher\ benefit\ for\ staff\?|frevo\ voucher\ benefits\ for\ staff\?|frevo\ voucher\ benefit\ for\ employees\?|frevo\ voucher\ benefits\ for\ employees\?|frevo\ voucher\ benefit\ for\ staff:|frevo\ voucher\ benefits\ for\ staff:|frevo\ voucher\ benefit\ for\ employees:|frevo\ voucher\ benefits\ for\ employees:|frevo\ voucher\ benefit\ for\ team\?|frevo\ voucher\ benefits\ for\ team\?|frevo\ voucher\ benefit\ for\ teams\?|frevo\ voucher\ benefits\ for\ teams\?|frevo\ voucher\ benefits\ for\ directors|frevo\ voucher\ benefits\ on\ joining|the\ frevo\ voucher\ benefits\ for\ employees|frevo\ voucher\ benefits\ package\ provided|frevo\ voucher\ benefits\ for\ gig\ workers|frevo\ voucher\ benefits\ worth\ \$200|frevo\ voucher\ benefits\ program\ on\ site|frevo\ voucher\ benefit\ \$250|frevo\ voucher\ benefit\ for\ ferrets|frevo\ voucher\ benefits\ for\ ferrets|frevo\ voucher\ benefit\ administration|frevo\ voucher\ benefits\ administration|frevo\ voucher\ benefit\ provided\ monthly|frevo\ voucher\ benefits\ provided\ monthly|frevo\ voucher\ benefits\ for\ nurses|frevo\ voucher\ benefits\ for\ drivers|frevo\ voucher\ benefit\ for\ all\ nurses|frevo\ voucher\ benefits\ for\ all\ nurses|frevo\ voucher\ benefit\ of\ \$12345|frevo\ voucher\ benefits\ of\ \$12345|frevo\ voucher\ benefit\ worth\ \$12345|frevo\ voucher\ benefits\ worth\ \$12345|frevo\ voucher\ benefit\ up\ to\ \$12345|frevo\ voucher\ benefits\ up\ to\ \$12345|frevo\ voucher\ benefit\ \$12345|frevo\ voucher\ benefits\ \$12345|\$12345\ frevo\ voucher\ benefit|\$12345\ frevo\ voucher\ benefits|up\ to\ \$12345\ frevo\ voucher\ benefit|up\ to\ \$12345\ frevo\ voucher\ benefits|a\ frevo\-voucher\-benefits|a\ frevo\-voucher\-benefit\ program|a\ frevo\-voucher\-benefits\ program|a\ frevo\-voucher\-benefit\ plan|a\ frevo\-voucher\-benefits\ plan|a\ frevo\-voucher\-benefit\ package|a\ frevo\-voucher\-benefits\ package|the\ frevo\-voucher\-benefit\ program|the\ frevo\-voucher\-benefits\ program|the\ frevo\-voucher\-benefit\ plan|the\ frevo\-voucher\-benefits\ plan|the\ frevo\-voucher\-benefit\ package|the\ frevo\-voucher\-benefits\ package|complimentary\ frevo\ voucher\ benefit\ for\ volunteers|complimentary\ frevo\ voucher\ benefits\ for\ volunteers|complimentary\ frevo\ voucher\ benefit\ for\ dependents|complimentary\ frevo\ voucher\ benefits\ for\ dependents|complimentary\ frevo\ voucher\ benefit\ for\ staff|complimentary\ frevo\ voucher\ benefits\ for\ staff|complimentary\ frevo\ voucher\ benefit\ for\ employees|complimentary\ frevo\ voucher\ benefits\ for\ employees|complimentary\ frevo\-voucher\-benefit|complimentary\ frevo\-voucher\-benefits|yearly\ frevo\ voucher\ benefit\ for\ volunteers|yearly\ frevo\ voucher\ benefits\ for\ volunteers|yearly\ frevo\ voucher\ benefit\ for\ dependents|yearly\ frevo\ voucher\ benefits\ for\ dependents|yearly\ frevo\ voucher\ benefit\ for\ staff|yearly\ frevo\ voucher\ benefits\ for\ staff|yearly\ frevo\ voucher\ benefit\ for\ employees|yearly\ frevo\ voucher\ benefits\ for\ employees|yearly\ frevo\-voucher\-benefit|yearly\ frevo\-voucher\-benefits|frevo\ voucher\ benefit\ for\ all\ volunteers|frevo\ voucher\ benefits\ for\ all\ volunteers|frevo\ voucher\ benefit\ for\ all\ dependents|frevo\ voucher\ benefits\ for\ all\ dependents|frevo\ voucher\ benefit\ program\ for\ volunteers|frevo\ voucher\ benefits\ program\ for\ volunteers|frevo\ voucher\ benefit\ program\ for\ dependents|frevo\ voucher\ benefits\ program\ for\ dependents|frevo\ voucher\ benefit\ plan\ for\ volunteers|frevo\ voucher\ benefits\ plan\ for\ volunteers|frevo\ voucher\ benefit\ plan\ for\ dependents|frevo\ voucher\ benefits\ plan\ for\ dependents|the\ frevo\ voucher\-benefit|free\ frevo\-voucher\-benefit|free\ frevo\-voucher\-benefits|monthly\ frevo\-voucher\-benefit|monthly\ frevo\-voucher\-benefits|our\ frevo\-voucher\-benefit|our\ frevo\-voucher\-benefits|your\ frevo\-voucher\-benefit|your\ frevo\-voucher\-benefits|with\ frevo\-voucher\-benefit|with\ frevo\-voucher\-benefits|includes\ frevo\-voucher\-benefit|includes\ frevo\-voucher\-benefits|includes\ a\ frevo\-voucher\-benefit|includes\ a\ frevo\-voucher\-benefits|includes\ the\ frevo\-voucher\-benefit|includes\ the\ frevo\-voucher\-benefits|with\ a\ frevo\-voucher\-benefit|with\ a\ frevo\-voucher\-benefits|with\ the\ frevo\-voucher\-benefit|with\ the\ frevo\-voucher\-benefits|free\ frevo\ voucher\-benefit|free\ frevo\ voucher\-benefits|monthly\ frevo\ voucher\-benefit|monthly\ frevo\ voucher\-benefits|our\ frevo\ voucher\-benefit|our\ frevo\ voucher\-benefits|frevo\-voucher\-benefit\ program|frevo\-voucher\-benefits\ program|free\ frevo\-voucher\-benefit\ program|monthly\ frevo\-voucher\-benefit\ program|frevo\-voucher\-benefit\ plan|frevo\-voucher\-benefits\ plan|free\ frevo\-voucher\-benefit\ plan|monthly\ frevo\-voucher\-benefit\ plan|frevo\-voucher\-benefit\ package|frevo\-voucher\-benefits\ package|free\ frevo\-voucher\-benefit\ package|monthly\ frevo\-voucher\-benefit\ package|\(frevo\-voucher\-benefit\)|\(frevo\-voucher\-benefits\)|\(frevo\ voucher\ benefits\)|\(frevo\-voucher\ benefit\)|\(frevo\-voucher\ benefits\)|frevo\-voucher\-benefit\.\.\.|frevo\-voucher\-benefits\.\.\.|excellent\ frevo\ voucher\ benefit|excellent\ frevo\ voucher\ benefits|excellent\ frevo\-voucher\-benefit|excellent\ frevo\-voucher\-benefits|generous\ frevo\-voucher\-benefit|generous\ frevo\-voucher\-benefits|a\ generous\ frevo\ voucher\ benefit|a\ generous\ frevo\ voucher\ benefits|a\ generous\ frevo\-voucher\-benefit|a\ generous\ frevo\-voucher\-benefits|the\ generous\ frevo\ voucher\ benefit|the\ generous\ frevo\ voucher\ benefits|the\ generous\ frevo\-voucher\-benefit|the\ generous\ frevo\-voucher\-benefits|great\ frevo\-voucher\-benefit|great\ frevo\-voucher\-benefits|fantastic\ frevo\ voucher\ benefit|fantastic\ frevo\ voucher\ benefits|fantastic\ frevo\-voucher\-benefit|fantastic\ frevo\-voucher\-benefits|amazing\ frevo\-voucher\-benefit|amazing\ frevo\-voucher\-benefits|superb\ frevo\ voucher\ benefit|superb\ frevo\ voucher\ benefits|superb\ frevo\-voucher\-benefit|superb\ frevo\-voucher\-benefits|outstanding\ frevo\-voucher\-benefit|outstanding\ frevo\-voucher\-benefits|incredible\ frevo\ voucher\ benefit|incredible\ frevo\ voucher\ benefits|incredible\ frevo\-voucher\-benefit|incredible\ frevo\-voucher\-benefits|frevo\ voucher\ benefit\ provided\ to\ staff|frevo\ voucher\ benefits\ provided\ to\ staff|frevo\ voucher\ benefit\ provided\ to\ employees|frevo\ voucher\ benefits\ provided\ to\ employees|frevo\ voucher\ benefit\ provided\ to\ all\ staff|frevo\ voucher\ benefits\ provided\ to\ all\ staff|frevo\ voucher\ benefit\ provided\ to\ all\ employees|frevo\ voucher\ benefits\ provided\ to\ all\ employees|frevo\ voucher\ benefit\ on\ offer|frevo\ voucher\ benefits\ on\ offer|frevo\ voucher\ benefit\ after\ 30\ days|frevo\ voucher\ benefits\ after\ 30\ days|frevo\ voucher\ benefit\ after\ 60\ days|frevo\ voucher\ benefits\ after\ 60\ days|frevo\ voucher\ benefit\ after\ 90\ days|frevo\ voucher\ benefits\ after\ 90\ days|frevo\ voucher\ benefit\ after\ 3\ months|frevo\ voucher\ benefits\ after\ 3\ months|frevo\ voucher\ benefit\ after\ six\ months|frevo\ voucher\ benefits\ after\ six\ months|frevo\ voucher\ benefits\ worth\ \$500|frevo\ voucher\ benefits\ worth\ \$100|frevo\ voucher\ benefit\ valued\ at\ \$500|frevo\ voucher\ benefits\ valued\ at\ \$500|frevo\ voucher\ benefit\ worth\ 500|frevo\ voucher\ benefits\ worth\ 500|frevo\ voucher\ benefit\ worth\ 500\ dollars|frevo\ voucher\ benefits\ worth\ 500\ dollars|a\ frevo\ voucher\ benefit\ on\ offer|the\ frevo\ voucher\ benefit\ on\ offer|frevo﻿voucher﻿benefit|frevo﻿voucher﻿benefits|frevo\ voucher﻿benefit|frevo\ voucher﻿benefits|frevo﻿voucher\ benefit|plus\ a\ frevo\ voucher\ benefit|plus\ a\ frevo\ voucher\ benefits|plus\ a\ frevo\-voucher\-benefit|plus\ a\ frevo\-voucher\-benefits|also\ a\ frevo\ voucher\ benefit|also\ a\ frevo\ voucher\ benefits|also\ a\ frevo\-voucher\-benefit|also\ a\ frevo\-voucher\-benefits|plus\ the\ frevo\ voucher\ benefit|plus\ the\ frevo\ voucher\ benefits|plus\ the\ frevo\-voucher\-benefit|plus\ the\ frevo\-voucher\-benefits|also\ the\ frevo\ voucher\ benefit|also\ the\ frevo\ voucher\ benefits|also\ the\ frevo\-voucher\-benefit|also\ the\ frevo\-voucher\-benefits|plus\ frevo\-voucher\-benefit|plus\ frevo\-voucher\-benefits|also\ frevo\-voucher\-benefit|also\ frevo\-voucher\-benefits|frevo\ voucher\ benefit\ worth\ up\ to\ \$500|frevo\ voucher\ benefits\ worth\ up\ to\ \$500|frevo\ voucher\ benefit\ worth\ up\ to\ \$100|frevo\ voucher\ benefits\ worth\ up\ to\ \$100|frevo\ voucher\ benefit\ worth\ up\ to\ \$250|frevo\ voucher\ benefits\ worth\ up\ to\ \$250|frevo\ voucher\ benefit\ worth\ up\ to\ \$1000|frevo\ voucher\ benefits\ worth\ up\ to\ \$1000|frevo\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|frevo\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|frevo\ voucher\ benefit\ on\ offer\ now|frevo\ voucher\ benefits\ on\ offer\ now|frevo\ voucher\ benefit\ after\ three\ months|frevo\ voucher\ benefits\ after\ three\ months|frevo\ voucher\ benefit\ after\ 6\ months|frevo\ voucher\ benefits\ after\ 6\ months|frevo\ voucher\ benefit\ after\ one\ year|frevo\ voucher\ benefits\ after\ one\ year|frevo\ voucher\ benefit\ after\ 1\ year|frevo\ voucher\ benefits\ after\ 1\ year|frevo\ voucher\ benefit\ after\ 12\ months|frevo\ voucher\ benefits\ after\ 12\ months|frevo\ voucher\ benefit\ from\ day\ 1|frevo\ voucher\ benefits\ from\ day\ 1|frevo\ voucher\ benefit\ starting\ day\ one|frevo\ voucher\ benefits\ starting\ day\ one|frevo\ voucher\ benefit\ after\ 90\ days\ of\ employment|frevo\ voucher\ benefits\ after\ 90\ days\ of\ employment|frevo\ voucher\ benefit\ provided\ to\ all\ team\ members|frevo\ voucher\ benefits\ provided\ to\ all\ team\ members|frevo\ voucher\ benefits\ for\ all\ team\ members|a\ frevo\ voucher\ benefit\ worth\ \$500|the\ frevo\ voucher\ benefit\ worth\ \$500|a\ frevo\ voucher\ benefits\ on\ offer|the\ frevo\ voucher\ benefits\ on\ offer|a\ frevo\ voucher\ benefit\ on\ offer\ now|the\ frevo\ voucher\ benefit\ on\ offer\ now|plus\ a\ frevo\ voucher\ benefit\ program|also\ a\ frevo\ voucher\ benefit\ program|frevo\ voucher\ benefit\ program\ on\ offer|frevo\ voucher\ benefits\ program\ on\ offer|frevo\ voucher\ benefit\ perk\ on\ offer|frevo\ voucher\ benefits\ perk\ on\ offer|frevo\ voucher\ benefit\ etc|frevo\ voucher\ benefits\ etc|frevo\ voucher\ benefit\ etc\.|frevo\ voucher\ benefits\ etc\.|frevo\ voucher\ benefit\ provided!|frevo\ voucher\ benefits\ provided!|frevo\ voucher\ benefit\ as\ standard|frevo\ voucher\ benefits\ as\ standard|frevo\ voucher\ benefit\ included\ now|frevo\ voucher\ benefits\ included\ now|frevo\ voucher\ benefit\ included\ daily|frevo\ voucher\ benefits\ included\ daily|frevo\ voucher\ benefit\ included\ weekly|frevo\ voucher\ benefits\ included\ weekly|frevo\ voucher\ benefit\ included\ monthly|frevo\ voucher\ benefits\ included\ monthly|frevo\ voucher\ benefit\ included\ today|frevo\ voucher\ benefits\ included\ today|frevo\ voucher\ benefit\ provided\ now|frevo\ voucher\ benefits\ provided\ now|frevo\ voucher\ benefit\ provided\ daily|frevo\ voucher\ benefits\ provided\ daily|frevo\ voucher\ benefit\ provided\ today|frevo\ voucher\ benefits\ provided\ today|a\ frevo\ voucher\ benefit!|a\ frevo\ voucher\ benefits!|the\ frevo\ voucher\ benefit!|a\ frevo\ voucher\ benefit\ included\ now|the\ frevo\ voucher\ benefit\ included\ now|a\ frevo\ voucher\ benefit\ etc|the\ frevo\ voucher\ benefit\ etc|frevo\-voucher\-benefit\ etc|frevo\-voucher\-benefits\ etc|frevo\-voucher\-benefit\ included\ now|frevo\-voucher\-benefits\ included\ now|frevo\ voucher\ benefit\ upon\ hire|frevo\ voucher\ benefits\ upon\ hire|frevo\ voucher\ benefit\ on\ hire|frevo\ voucher\ benefits\ on\ hire|frevo\ voucher\ benefit\ at\ hire|frevo\ voucher\ benefits\ at\ hire|frevo\ voucher\ benefit\ upon\ hiring|frevo\ voucher\ benefits\ upon\ hiring|frevo\ voucher\ benefit\ when\ hired|frevo\ voucher\ benefits\ when\ hired|frevo\ voucher\ benefit\ after\ hiring|frevo\ voucher\ benefits\ after\ hiring|frevo\ voucher\ benefit\ upon\ starting|frevo\ voucher\ benefits\ upon\ starting|frevo\ voucher\ benefit\ on\ starting|frevo\ voucher\ benefits\ on\ starting|frevo\ voucher\ benefit\ upon\ joining\ us|frevo\ voucher\ benefits\ upon\ joining\ us|frevo\ voucher\ benefit\ upon\ employment|frevo\ voucher\ benefits\ upon\ employment|frevo\ voucher\ benefit\ on\ employment|frevo\ voucher\ benefits\ on\ employment|frevo\ voucher\ benefit\ from\ hire|frevo\ voucher\ benefits\ from\ hire|frevo\ voucher\ benefit\ upon\ onboarding|frevo\ voucher\ benefits\ upon\ onboarding|frevo\ voucher\ benefit\ after\ onboarding|frevo\ voucher\ benefits\ after\ onboarding|frevo\ voucher\ benefit\ upon\ acceptance|frevo\ voucher\ benefits\ upon\ acceptance|frevo\ voucher\ benefit\ on\ acceptance|frevo\ voucher\ benefits\ on\ acceptance|a\ frevo\ voucher\ benefit\ upon\ hire|the\ frevo\ voucher\ benefit\ upon\ hire|frevo\-voucher\-benefit\ upon\ hire|frevo\-voucher\-benefits\ upon\ hire|frevo\ voucher\ benefit\ effective\ immediately|frevo\ voucher\ benefits\ effective\ immediately|frevo\ voucher\ benefit\ effective\ on\ hire|frevo\ voucher\ benefits\ effective\ on\ hire|frevo\ voucher\ benefit\ effective\ upon\ hire|frevo\ voucher\ benefits\ effective\ upon\ hire|frevo\ voucher\ benefit\ starting\ immediately|frevo\ voucher\ benefits\ starting\ immediately|frevo\ voucher\ benefit\ available\ immediately|frevo\ voucher\ benefits\ available\ immediately|frevo\ voucher\ benefit\ from\ the\ start|frevo\ voucher\ benefits\ from\ the\ start|frevo\ voucher\ benefit\ right\ away|frevo\ voucher\ benefits\ right\ away|frevo\ voucher\ benefit\ on\ day\ one|frevo\ voucher\ benefits\ on\ day\ one|frevo\ voucher\ benefit\ from\ your\ first\ day|frevo\ voucher\ benefits\ from\ your\ first\ day|frevo\ voucher\ benefit\ on\ your\ first\ day|frevo\ voucher\ benefits\ on\ your\ first\ day|frevo\ voucher\ benefit\ from\ your\ start\ date|frevo\ voucher\ benefits\ from\ your\ start\ date|frevo\ voucher\ benefit\ on\ your\ start\ date|frevo\ voucher\ benefits\ on\ your\ start\ date|frevo\ voucher\ benefit\ upon\ your\ start\ date|frevo\ voucher\ benefits\ upon\ your\ start\ date|frevo\ voucher\ benefit\ effective\ day\ one|frevo\ voucher\ benefits\ effective\ day\ one|frevo\ voucher\ benefit\ starting\ day\ 1|frevo\ voucher\ benefits\ starting\ day\ 1|frevo\ voucher\ benefit\ from\ the\ first\ day|frevo\ voucher\ benefits\ from\ the\ first\ day|a\ frevo\ voucher\ benefit\ effective\ immediately|the\ frevo\ voucher\ benefit\ effective\ immediately|frevo\-voucher\-benefit\ effective\ immediately|frevo\-voucher\-benefits\ effective\ immediately|frevo\ voucher\ benefit\ on\ request|frevo\ voucher\ benefits\ on\ request|frevo\ voucher\ benefit\ upon\ request|frevo\ voucher\ benefits\ upon\ request|frevo\ voucher\ benefit\ by\ request|frevo\ voucher\ benefits\ by\ request|frevo\ voucher\ benefit\ available\ on\ request|frevo\ voucher\ benefits\ available\ on\ request|frevo\ voucher\ benefit\ available\ upon\ request|frevo\ voucher\ benefits\ available\ upon\ request|frevo\ voucher\ benefit\ on\ demand|frevo\ voucher\ benefits\ on\ demand|frevo\ voucher\ benefit\ upon\ demand|frevo\ voucher\ benefits\ upon\ demand|frevo\ voucher\ benefit\ by\ demand|frevo\ voucher\ benefits\ by\ demand|frevo\ voucher\ benefit\ available\ on\ demand|frevo\ voucher\ benefits\ available\ on\ demand|frevo\ voucher\ benefit\ when\ requested|frevo\ voucher\ benefits\ when\ requested|frevo\ voucher\ benefit\ if\ requested|frevo\ voucher\ benefits\ if\ requested|frevo\ voucher\ benefit\ as\ requested|frevo\ voucher\ benefits\ as\ requested|frevo\ voucher\ benefit\ on\ application|frevo\ voucher\ benefits\ on\ application|frevo\ voucher\ benefit\ upon\ application|frevo\ voucher\ benefits\ upon\ application|frevo\ voucher\ benefit\ by\ application|frevo\ voucher\ benefits\ by\ application|frevo\ voucher\ benefit\ when\ you\ apply|frevo\ voucher\ benefits\ when\ you\ apply|a\ frevo\ voucher\ benefit\ on\ request|the\ frevo\ voucher\ benefit\ on\ request|frevo\-voucher\-benefit\ on\ request|frevo\-voucher\-benefits\ on\ request|frevo\ voucher\ benefit\ tax\-free|frevo\ voucher\ benefits\ tax\-free|frevo\ voucher\ benefit\ tax\ free|frevo\ voucher\ benefits\ tax\ free|frevo\ voucher\ benefit\ pre\-tax|frevo\ voucher\ benefits\ pre\-tax|frevo\ voucher\ benefit\ post\-tax|frevo\ voucher\ benefits\ post\-tax|frevo\ voucher\ benefit\ after\ tax|frevo\ voucher\ benefits\ after\ tax|frevo\ voucher\ benefit\ before\ tax|frevo\ voucher\ benefits\ before\ tax|frevo\ voucher\ benefit\ tax\ exempt|frevo\ voucher\ benefits\ tax\ exempt|frevo\ voucher\ benefit\ tax\-exempt|frevo\ voucher\ benefits\ tax\-exempt|frevo\ voucher\ benefit\ grossed\ up|frevo\ voucher\ benefits\ grossed\ up|frevo\ voucher\ benefit\ net\ of\ tax|frevo\ voucher\ benefits\ net\ of\ tax|frevo\ voucher\ benefit\ tax\ advantaged|frevo\ voucher\ benefits\ tax\ advantaged|frevo\ voucher\ benefit\ tax\-advantaged|frevo\ voucher\ benefits\ tax\-advantaged|frevo\ voucher\ benefit\ with\ tax\ relief|frevo\ voucher\ benefits\ with\ tax\ relief|frevo\ voucher\ benefit\ including\ tax\ relief|frevo\ voucher\ benefits\ including\ tax\ relief|frevo\ voucher\ benefit\ tax\ deductible|frevo\ voucher\ benefits\ tax\ deductible|frevo\ voucher\ benefit\ tax\-deductible|frevo\ voucher\ benefits\ tax\-deductible|a\ frevo\ voucher\ benefit\ tax\-free|the\ frevo\ voucher\ benefit\ tax\-free|frevo\-voucher\-benefit\ tax\-free|frevo\-voucher\-benefits\ tax\-free|frevo\ voucher\ benefit\ paid\ in\ cash|frevo\ voucher\ benefits\ paid\ in\ cash|frevo\ voucher\ benefit\ paid\ by\ card|frevo\ voucher\ benefits\ paid\ by\ card|frevo\ voucher\ benefit\ paid\ via\ payroll|frevo\ voucher\ benefits\ paid\ via\ payroll|frevo\ voucher\ benefit\ in\ cash|frevo\ voucher\ benefits\ in\ cash|frevo\ voucher\ benefit\ by\ cheque|frevo\ voucher\ benefits\ by\ cheque|frevo\ voucher\ benefit\ by\ check|frevo\ voucher\ benefits\ by\ check|frevo\ voucher\ benefit\ via\ bank\ transfer|frevo\ voucher\ benefits\ via\ bank\ transfer|frevo\ voucher\ benefit\ by\ bank\ transfer|frevo\ voucher\ benefits\ by\ bank\ transfer|frevo\ voucher\ benefit\ direct\ deposit|frevo\ voucher\ benefits\ direct\ deposit|frevo\ voucher\ benefit\ in\ advance|frevo\ voucher\ benefits\ in\ advance|frevo\ voucher\ benefit\ in\ arrears|frevo\ voucher\ benefits\ in\ arrears|frevo\ voucher\ benefit\ upfront|frevo\ voucher\ benefits\ upfront|frevo\ voucher\ benefit\ on\ payday|frevo\ voucher\ benefits\ on\ payday|frevo\ voucher\ benefit\ paid\ monthly|frevo\ voucher\ benefits\ paid\ monthly|frevo\ voucher\ benefit\ paid\ weekly|frevo\ voucher\ benefits\ paid\ weekly|frevo\ voucher\ benefit\ paid\ annually|frevo\ voucher\ benefits\ paid\ annually|a\ frevo\ voucher\ benefit\ paid\ in\ cash|the\ frevo\ voucher\ benefit\ paid\ in\ cash|frevo\-voucher\-benefit\ paid\ in\ cash|frevo\-voucher\-benefits\ paid\ in\ cash|frevo\ voucher\ benefit\ subject\ to\ approval|frevo\ voucher\ benefits\ subject\ to\ approval|frevo\ voucher\ benefit\ upon\ approval|frevo\ voucher\ benefits\ upon\ approval|frevo\ voucher\ benefit\ after\ approval|frevo\ voucher\ benefits\ after\ approval|frevo\ voucher\ benefit\ with\ manager\ approval|frevo\ voucher\ benefits\ with\ manager\ approval|frevo\ voucher\ benefit\ subject\ to\ eligibility|frevo\ voucher\ benefits\ subject\ to\ eligibility|frevo\ voucher\ benefit\ if\ eligible|frevo\ voucher\ benefits\ if\ eligible|frevo\ voucher\ benefit\ when\ eligible|frevo\ voucher\ benefits\ when\ eligible|frevo\ voucher\ benefit\ for\ eligible\ employees|frevo\ voucher\ benefits\ for\ eligible\ employees|frevo\ voucher\ benefit\ for\ eligible\ staff|frevo\ voucher\ benefits\ for\ eligible\ staff|frevo\ voucher\ benefit\ while\ supplies\ last|frevo\ voucher\ benefits\ while\ supplies\ last|frevo\ voucher\ benefit\ limited\ availability|frevo\ voucher\ benefits\ limited\ availability|frevo\ voucher\ benefit\ first\ come\ first\ served|frevo\ voucher\ benefits\ first\ come\ first\ served|frevo\ voucher\ benefit\ subject\ to\ change|frevo\ voucher\ benefits\ subject\ to\ change|frevo\ voucher\ benefit\ may\ change|frevo\ voucher\ benefits\ may\ change|frevo\ voucher\ benefit\ at\ company\ discretion|frevo\ voucher\ benefits\ at\ company\ discretion|frevo\ voucher\ benefit\ with\ approval|frevo\ voucher\ benefits\ with\ approval|a\ frevo\ voucher\ benefit\ subject\ to\ approval|the\ frevo\ voucher\ benefit\ subject\ to\ approval|frevo\-voucher\-benefit\ subject\ to\ approval|frevo\-voucher\-benefits\ subject\ to\ approval|frevo\ voucher\ benefit\ via\ payroll|frevo\ voucher\ benefits\ via\ payroll|frevo\ voucher\ benefit\ through\ payroll|frevo\ voucher\ benefits\ through\ payroll|frevo\ voucher\ benefit\ enrollment|frevo\ voucher\ benefits\ enrollment|frevo\ voucher\ benefit\ enrolment|frevo\ voucher\ benefits\ enrolment|frevo\ voucher\ benefit\ for\ households|frevo\ voucher\ benefits\ for\ households|frevo\ voucher\ benefit\ \(hybrid\)|frevo\ voucher\ benefits\ \(hybrid\)|frevo\ voucher\ benefits\ \(remote\)|frevo\ voucher\ benefit\ \(onsite\)|frevo\ voucher\ benefits\ \(onsite\)|frevo\ voucher\ benefit\ payroll\ deduction|frevo\ voucher\ benefits\ payroll\ deduction|competitive\ frevo\ voucher\ benefit|competitive\ frevo\ voucher\ benefits|a\ competitive\ frevo\ voucher\ benefit|the\ competitive\ frevo\ voucher\ benefit|frevo\-voucher\-benefit\ via\ payroll|frevo\-voucher\-benefits\ via\ payroll|frevo\-voucher\-benefit\ enrollment|frevo\-voucher\-benefits\ enrollment|competitive\ frevo\-voucher\-benefit|competitive\ frevo\-voucher\-benefits|frevo\ voucher\ benefit;\ included|frevo\ voucher\ benefits;\ included|frevo\ voucher\ benefit;\ provided|frevo\ voucher\ benefits;\ provided|\$28\ frevo\ voucher\ benefit|\$28\ frevo\ voucher\ benefits|\$58\ frevo\ voucher\ benefit|\$58\ frevo\ voucher\ benefits|\$78\ frevo\ voucher\ benefit|\$78\ frevo\ voucher\ benefits|\$98\ frevo\ voucher\ benefit|\$98\ frevo\ voucher\ benefits|\$135\ frevo\ voucher\ benefit|\$135\ frevo\ voucher\ benefits|\$185\ frevo\ voucher\ benefit|\$185\ frevo\ voucher\ benefits|frevo\ voucher\ benefit\ vouchers\ available|frevo\ voucher\ benefit\ credits\ available|frevo\ voucher\ benefit\ tickets\ available|frevo\ voucher\ benefit\ passes\ available|frevo\ voucher\ benefit\ allowances\ available|frevo\ voucher\ benefit\ \(available\ now\)|frevo\ voucher\ benefits\ \(available\ now\)|frevo\ voucher\ benefit\ \(on\ offer\)|frevo\ voucher\ benefits\ \(on\ offer\)|frevo\ voucher\ benefit\ of\ up\ to\ \$500|frevo\ voucher\ benefit\ on\ weekdays|frevo\ voucher\ benefit\ worth\ 80\ dollars|frevo\ voucher\ benefit\ worth\ 120\ dollars|frevo\ voucher\ benefit\ on\ top\ of\ base\ pay|frevo\ voucher\ benefit\ after\ nine\ months|frevo\ voucher\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
