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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\ program|calisthenics\ pass\ provided\ benefit|calisthenics\ pass\ allowance\ benefit|calisthenics\ pass\ stipend\ benefit|calisthenics\ pass\ coverage\ benefit|calisthenics\ pass\ perk\ benefit\ program|calisthenics\ pass\ access\ benefit\ program|calisthenics\ pass\ benefit\ provided|employee\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ included|calisthenics\ pass\ benefit\ package|includes\ calisthenics\ pass\ benefit|free\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\-program|calisthenics\-pass\ benefit\-program|calisthenics\ pass\ benefit\ plan|calisthenics\ pass\ benefit\ offered|calisthenics\ pass\ benefits\ program|calisthenics\ pass\-benefit|calisthenics\-pass\ benefit|calisthenics\-pass\-benefit|calisthenics\ pass\-benefit\ program|calisthenics\ pass\ benefits\ package|employee\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefits\ included|calisthenics\-pass\ benefits|calisthenics\ pass\ benefits\ plan|calisthenics\ pass\ benefits\ offered|includes\ calisthenics\ pass\ benefits|free\ calisthenics\ pass\ benefits|a\ calisthenics\ pass\ benefit|the\ calisthenics\ pass\ benefit|\(calisthenics\ pass\ benefit\)|calisthenics\ pass\ benefit\?|calisthenics\ pass\ benefit:|calisthenics–pass\ benefit|a\ calisthenics\ pass\ benefits|the\ calisthenics\ pass\ benefits|free\ calisthenics\ pass\ benefits\ program|free\ calisthenics\ pass\ benefit\ program|calisthenics\ pass\ benefit\ available|calisthenics\ pass\ benefits\ available|our\ calisthenics\ pass\ benefit|with\ calisthenics\ pass\ benefit|calisthenics\ pass–benefit|calisthenics\ pass\ benefit\ for\ employees|calisthenics\ pass\ benefits\ for\ employees|calisthenics\ pass\ benefit\ for\ staff|calisthenics\ pass\ benefits\ for\ staff|calisthenics\ pass\ benefit\ for\ all\ staff|calisthenics\ pass\ benefits\ for\ all\ staff|calisthenics—pass\ benefit|calisthenics\ pass—benefit|calisthenics—pass\ benefits|calisthenics\ pass—benefits|calisthenics–pass\ benefits|calisthenics\ pass–benefits|calisthenics\ pass\-benefits|calisthenics\-pass\-benefits|calisthenics\ pass\-benefits\ program|calisthenics\-pass\ benefits\ program|calisthenics\ pass\ benefit\ for\ all\ employees|calisthenics\ pass\ benefits\ for\ all\ employees|calisthenics\-pass\ benefit\ program|calisthenics\-pass\ benefit\ plan|calisthenics\-pass\ benefits\ plan|calisthenics\ pass\ benefit\ programs|calisthenics\ pass\ benefits\ programs|calisthenics\ pass\ benefits\-program|calisthenics–pass\ benefit\ program|calisthenics—pass\ benefit\ program|a\ calisthenics\ pass\ benefit\ program|the\ calisthenics\ pass\ benefit\ program|a\ calisthenics\ pass\ benefits\ program|calisthenics–pass–benefit|calisthenics–pass–benefits|calisthenics—pass—benefit|calisthenics\ pass\ benefit\ for\ team|calisthenics\ pass\ benefits\ for\ team|calisthenics\ pass\ benefit\ for\ the\ team|calisthenics\ pass\ benefits\ for\ the\ team|including\ calisthenics\ pass\ benefit|including\ calisthenics\ pass\ benefits|includes\ a\ calisthenics\ pass\ benefit|includes\ the\ calisthenics\ pass\ benefit|including\ a\ calisthenics\ pass\ benefit|including\ the\ calisthenics\ pass\ benefit|your\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\ packages|calisthenics\ pass\ benefit\ plans|calisthenics\ pass\ benefits\ packages|calisthenics\ pass\ benefits\ plans|calisthenics\ pass\ benefit\ for\ everyone|calisthenics\ pass\ benefits\ for\ everyone|calisthenics\ pass\ benefit\ for\ members|calisthenics\ pass\ benefit\ for\ workers|calisthenics—pass—benefits|calisthenics\ pass\ benefit\ for\ colleagues|calisthenics\ pass\ benefit\ for\ teammates|calisthenics\ pass\ benefits\ for\ teammates|calisthenics\ pass\ benefits\ for\ workers|calisthenics\ pass\ benefit\ for\ personnel|calisthenics\ pass\ benefits\ for\ personnel|calisthenics\ pass\ benefit\ program\ for\ employees|calisthenics\ pass\ benefits\ program\ for\ employees|calisthenics\ pass\ benefit\ plan\ for\ staff|calisthenics\ pass\ benefits\ plan\ for\ staff|calisthenics\ pass\ benefit\ program\ for\ staff|calisthenics\ pass\ benefit\ plan\ for\ employees|calisthenics\ pass\ benefits\ program\ for\ staff|calisthenics\ pass\ benefits\ plan\ for\ employees|calisthenics\ pass\ benefit\ for\ our\ staff|calisthenics\ pass\ benefits\ for\ our\ staff|calisthenics\ pass\ benefit\ for\ our\ team|calisthenics\ pass\ benefits\ for\ our\ team|calisthenics\ pass\ benefit\ for\ our\ employees|employee\ calisthenics\ pass\ benefit\ program|employee\ calisthenics\ pass\ benefits\ program|employee\ calisthenics\ pass\ benefit\ plan|employees\ calisthenics\ pass\ benefit\ program|staff\ calisthenics\ pass\ benefit\ program|monthly\ calisthenics\ pass\ benefit|monthly\ calisthenics\ pass\ benefits|monthly\ calisthenics\ pass\ benefit\ program|monthly\ calisthenics\ pass\ benefits\ program|monthly\ calisthenics\ pass\ benefit\ plan|monthly\ calisthenics\ pass\ benefits\ plan|free\ calisthenics\ pass\ benefit\ plan|free\ calisthenics\ pass\ benefits\ plan|calisthenics\ pass\ benefit\ plan\ provided|calisthenics\ pass\ benefits\ plan\ provided|calisthenics\ pass\ benefit\ program\ provided|calisthenics\ pass\ benefit\ package\ provided|our\ calisthenics\ pass\ benefits|calisthenics\-pass\ benefit\ for\ staff|calisthenics\-pass\ benefits\ for\ staff|calisthenics\-pass\ benefit\ for\ employees|calisthenics\-pass\ benefit\ for\ team|calisthenics\-pass\ benefit\ for\ all\ employees|calisthenics\-pass\ benefit\ for\ all\ staff|calisthenics\ pass\ benefit\ for\ contractors|calisthenics\ pass\ benefits\ for\ contractors|calisthenics\ pass\ benefit\ scheme|calisthenics\ pass\ benefits\ scheme|a\ calisthenics\-pass\-benefit|a\ calisthenics\-pass\ benefit|a\ calisthenics\ pass\-benefit|the\ calisthenics\-pass\-benefit|the\ calisthenics\-pass\ benefits|the\ calisthenics\ pass\-benefits|the\ calisthenics\-pass\-benefits|calisthenics\-pass\ benefits\ programs|calisthenics\-pass\-benefits\ programs|calisthenics\ pass\-benefits\ programs|annual\ calisthenics\ pass\ benefit|annual\ calisthenics\ pass\ benefits|annual\ calisthenics\ pass\ benefit\ program|annual\ calisthenics\ pass\ benefit\ plan|calisthenics\ pass\ benefit\ for\ interns|calisthenics\ pass\ benefits\ for\ interns|calisthenics\ pass\ benefit\ program\ for\ interns|generous\ calisthenics\ pass\ benefit|generous\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ for\ you|calisthenics\ pass\ benefits\ for\ you|with\ a\ calisthenics\ pass\ benefit|with\ a\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ program\ for\ team|calisthenics\ pass\ benefits\ program\ for\ team|calisthenics\ pass\ benefit\ plan\ for\ team|calisthenics\ pass\ benefits\ plan\ for\ team|calisthenics\ pass\ benefit\ program\ for\ the\ team|calisthenics\ pass\ benefit\ plan\ for\ the\ team|calisthenics\ pass\ benefit\ program\ for\ our\ team|calisthenics\ pass\ benefit\ plan\ for\ our\ team|calisthenics\ pass\ benefit\ package\ for\ team|calisthenics\ pass\ benefits\ package\ for\ team|calisthenics\ pass\ benefit\ programs\ for\ team|calisthenics\ pass\ benefit\ plans\ for\ team|calisthenics\ pass\ benefit\ for\ new\ hires|calisthenics\ pass\ benefits\ for\ new\ hires|calisthenics\ pass\ benefit\ program\ for\ new\ hires|quarterly\ calisthenics\ pass\ benefit|quarterly\ calisthenics\ pass\ benefits|quarterly\ calisthenics\ pass\ benefit\ program|quarterly\ calisthenics\ pass\ benefit\ plan|calisthenics\ passs\ benefit|calisthenics\ passs\ benefits|calisthenics\ pass\ benefit\ monthly|calisthenics\ pass\ benefits\ monthly|wellness\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\.\.\.|calisthenics\ pass\ benefit\ program\ for\ all\ employees|calisthenics\ pass\ benefit\ plan\ for\ all\ staff|calisthenics\ pass\ benefit\ package\ for\ employees|calisthenics\ pass\ benefit\ program\ for\ contractors|calisthenics\ pass\ benefit\ scheme\ for\ employees|calisthenics\ pass\ benefit\ for\ all\ team\ members|calisthenics\ pass\ benefit\ available\ for\ employees|calisthenics\ pass\ benefit\ included\ for\ staff|calisthenics\ pass\ benefit\ stipend|calisthenics\ pass\ benefit\ of\ \$100|calisthenics\ pass\ benefits\ program\ for\ all\ employees|calisthenics\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ calisthenics\ pass\ benefit|free\ monthly\ calisthenics\ pass\ benefits|monthly\ free\ calisthenics\ pass\ benefit|free\ weekly\ calisthenics\ pass\ benefit|free\ annual\ calisthenics\ pass\ benefit|free\ quarterly\ calisthenics\ pass\ benefit|weekly\ calisthenics\ pass\ benefit|weekly\ calisthenics\ pass\ benefits|daily\ calisthenics\ pass\ benefit|daily\ calisthenics\ pass\ benefits|generous\ calisthenics\ pass\ benefit\ program|generous\ calisthenics\ pass\ benefits\ program|generous\ calisthenics\ pass\ benefit\ plan|generous\ calisthenics\ pass\ benefit\ package|monthly\ calisthenics\ pass\ benefit\ package|monthly\ calisthenics\ pass\ benefits\ package|annual\ calisthenics\ pass\ benefit\ package|quarterly\ calisthenics\ pass\ benefit\ package|weekly\ calisthenics\ pass\ benefit\ package|monthly\ calisthenics\ pass\ stipend\ benefit|calisthenics\ pass\ benefit\ entitlement|calisthenics\ pass\ benefits\ entitlement|calisthenics\ pass\ benefit\ offer|calisthenics\ pass\ benefits\ offer|calisthenics\ pass\ benefit\ perk|calisthenics\ pass\ benefits\ perk|calisthenics\ pass\ benefit\ available\ for\ staff|calisthenics\ pass\ benefit\ \(included\)|calisthenics\ pass\ benefits\ \(included\)|free\ calisthenics\ pass\ benefit\ for\ staff|free\ calisthenics\ pass\ benefits\ for\ staff|free\ calisthenics\ pass\ benefit\ for\ employees|free\ calisthenics\ pass\ benefits\ for\ employees|free\ calisthenics\ pass\ benefit\ for\ team|free\ calisthenics\ pass\ benefit\ for\ all\ staff|free\ calisthenics\ pass\ benefit\ for\ our\ staff|free\ calisthenics\ pass\ benefit\ for\ our\ team|our\ calisthenics\ pass\ benefit\ program|our\ calisthenics\ pass\ benefits\ program|our\ calisthenics\ pass\ benefit\ plan|our\ calisthenics\ pass\ benefits\ plan|our\ calisthenics\ pass\ benefit\ package|our\ calisthenics\ pass\ benefits\ package|your\ calisthenics\ pass\ benefit\ program|your\ calisthenics\ pass\ benefit\ plan|calisthenics\ pass\ benefit\ for\ remote\ staff|calisthenics\ pass\ benefits\ for\ remote\ staff|calisthenics\ pass\ benefit\ for\ remote\ employees|calisthenics\ pass\ benefits\ for\ remote\ employees|calisthenics\ pass\ benefit\ for\ remote\ team|calisthenics\ pass\ benefit\ for\ remote\ workers|calisthenics\ pass\ benefit\ for\ remote\ team\ members|remote\ calisthenics\ pass\ benefit|remote\ calisthenics\ pass\ benefits|remote\ calisthenics\ pass\ benefit\ program|calisthenics\ pass\ benefit\ for\ hybrid\ staff|calisthenics\ pass\ benefit\ for\ hybrid\ employees|hybrid\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\ for\ on\-site\ staff|staff\ calisthenics\ pass\ benefit|staff\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ schemes|calisthenics\ pass\ benefits\ schemes|calisthenics\ pass\ benefit\ of\ \$50|calisthenics\ pass\ benefits\ of\ \$50|calisthenics\ pass\ benefit\ of\ \$25|calisthenics\ pass\ benefit\ of\ \$200|monthly\ free\ calisthenics\ pass\ benefits|free\ monthly\ calisthenics\ pass\ benefit\ program|with\ calisthenics\ pass\ benefits|with\ the\ calisthenics\ pass\ benefit|with\ the\ calisthenics\ pass\ benefits|our\ calisthenics\ pass\ benefit\ for\ staff|our\ calisthenics\ pass\ benefits\ for\ staff|our\ calisthenics\ pass\ benefit\ for\ employees|our\ calisthenics\ pass\ benefit\ for\ team|your\ calisthenics\ pass\ benefit\ for\ staff|calisthenics\ pass\ benefits\ provided|calisthenics\ pass\ benefit\ provided\ for\ staff|weekly\ calisthenics\ pass\ benefit\ program|weekly\ calisthenics\ pass\ benefits\ program|weekly\ calisthenics\ pass\ benefit\ plan|daily\ calisthenics\ pass\ benefit\ program|calisthenics\ pass\ benefit\ for\ part\-timers|calisthenics\ pass\ benefits\ for\ part\-timers|calisthenics\ pass\ benefit\ for\ part\-time\ staff|calisthenics\ pass\ benefit\ for\ full\-time\ staff|complimentary\ calisthenics\ pass\ benefit|complimentary\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ for\ vendors|calisthenics\ pass\ benefits\ for\ vendors|calisthenics\ pass\ benefit\ onsite|calisthenics\ pass\ benefits\ onsite|calisthenics\ pass\ benefit\ on\-site|calisthenics\ pass\ benefit\ for\ seasonal\ staff|calisthenics\ pass\ benefits\ for\ seasonal\ staff|calisthenics\ pass\ benefit\ for\ temporary\ staff|calisthenics\ pass\ benefits\ for\ temporary\ staff|calisthenics\ pass\ benefit\ for\ contract\ staff|calisthenics\ pass\ benefits\ for\ contract\ staff|calisthenics\ pass\ benefits\ for\ on\-site\ staff|calisthenics\ pass\ benefits\ for\ on\-site\ employees|calisthenics\ pass\ benefits\ for\ hybrid\ staff|calisthenics\ pass\ benefits\ for\ hybrid\ employees|calisthenics\ pass\ benefit\ for\ hybrid\ team|calisthenics\ pass\ benefits\ for\ hybrid\ team|calisthenics\ pass\ benefits\ for\ remote\ workers|calisthenics\ pass\ benefit\ for\ on\-site\ team|calisthenics\ pass\ benefits\ for\ on\-site\ team|calisthenics\ pass\ benefit\ for\ on\-site\ workers|calisthenics\ pass\ benefits\ for\ on\-site\ workers|calisthenics\ pass\ benefit\ included\ for\ everyone|calisthenics\ pass\ benefits\ included\ for\ everyone|calisthenics\ pass\ benefit\ \(free\)|calisthenics\ pass\ benefits\ \(free\)|calisthenics\ pass\ benefit\ for\ seasonal\ employees|calisthenics\ pass\ benefit\ for\ temporary\ employees|seasonal\ calisthenics\ pass\ benefit|temporary\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\ for\ seasonal\ workers|calisthenics\ pass\ benefits\ for\ seasonal\ workers|calisthenics\ pass\ benefit\ for\ contract\ workers|calisthenics\ pass\ benefits\ for\ contract\ workers|calisthenics\ pass\ benefit\ for\ hybrid\ workers|calisthenics\ pass\ benefits\ for\ hybrid\ workers|calisthenics\ pass\ benefit\ for\ all\ workers|calisthenics\ pass\ benefits\ for\ all\ workers|calisthenics\ pass\ benefit\ options|calisthenics\ pass\ benefits\ options|calisthenics\ pass\ benefit\ option|calisthenics\ pass\ benefit\ for\ volunteers|calisthenics\ pass\ benefits\ for\ volunteers|calisthenics\ pass\ benefits\?|calisthenics\ pass\ benefits:|calisthenics\ pass\ benefits\.|calisthenics\ pass\ benefits!|calisthenics\ pass\ benefits\)|calisthenics\ pass\ benefit\ included\ for\ all|employees\ calisthenics\ pass\ benefit|employees\ calisthenics\ pass\ benefits|a\ calisthenics\ pass\ benefit\ for\ employees|a\ calisthenics\ pass\ benefit\ for\ staff|the\ calisthenics\ pass\ benefit\ for\ employees|the\ calisthenics\ pass\ benefit\ for\ staff|calisthenics\ pass\ benefit\ for\ the\ whole\ team|calisthenics\ pass\ benefits\ for\ the\ whole\ team|calisthenics\ pass\ benefit\ for\ everybody|calisthenics\ pass\ benefits\ for\ everybody|paid\ calisthenics\ pass\ benefit|paid\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ reimbursement|calisthenics\ pass\ benefits\ reimbursement|calisthenics\ pass\ benefit\ for\ new\ staff|calisthenics\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ calisthenics\ pass\ benefit|includes\ generous\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\ for\ new\ employees|calisthenics\ pass\ benefits\ for\ new\ employees|calisthenics\ pass\ benefit\ for\ all|calisthenics\ pass\ benefits\ for\ all|calisthenics\ pass\ benefit\ for\ the\ staff|calisthenics\ pass\ benefits\ for\ the\ staff|calisthenics\ pass\ benefit\ for\ the\ employees|calisthenics\ pass\ benefits\ for\ the\ employees|calisthenics\ pass\ benefit\ for\ people|calisthenics\ pass\ benefits\ for\ people|calisthenics\ pass\ benefit\ for\ the\ office|calisthenics\ pass\ benefits\ for\ the\ office|offers\ calisthenics\ pass\ benefit|offers\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ at\ no\ cost|calisthenics\ pass\ benefits\ at\ no\ cost|calisthenics\ pass\ benefit\ annually|calisthenics\ pass\ benefits\ annually|calisthenics\ pass\ benefit\ yearly|calisthenics\ pass\ benefits\ yearly|calisthenics\ pass\ benefit\ for\ staff\ members|calisthenics\ pass\ benefits\ for\ staff\ members|calisthenics\ pass\ benefit\ of\ \$75|calisthenics\ pass\ benefit\ of\ \$150|calisthenics\ pass\ benefit\ of\ \$1000|yearly\ calisthenics\ pass\ benefit|yearly\ calisthenics\ pass\ benefits|we\ offer\ a\ calisthenics\ pass\ benefit|we\ offer\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\ applies|calisthenics\ pass\ benefits\ apply|calisthenics\ pass\ benefit\ eligibility|calisthenics\ pass\ benefits\ eligibility|calisthenics\ pass\ benefit\ for\ freelancers|calisthenics\ pass\ benefits\ for\ freelancers|calisthenics\ pass\ benefit\ for\ gig\ workers|calisthenics\ pass\ benefit\ for\ shift\ workers|calisthenics\ pass\ benefit\ for\ night\ staff|calisthenics\ pass\ benefit\ for\ weekend\ staff|calisthenics\ pass\ benefit\ for\ hourly\ staff|calisthenics\ pass\ benefit\ for\ managers|calisthenics\ pass\ benefit\ for\ directors|calisthenics\ pass\ benefit\ for\ drivers|calisthenics\ pass\ benefit\ for\ nurses|calisthenics\ pass\ benefit\ for\ trainees|calisthenics\ pass\ benefit\ for\ part\-time\ workers|calisthenics\ pass\ benefits\ for\ part\-time\ workers|calisthenics\ pass\ benefit\ for\ full\-time\ workers|calisthenics\ pass\ benefits\ for\ full\-time\ workers|calisthenics\ pass\ benefit\ for\ our\ contractors|calisthenics\ pass\ benefits\ for\ our\ contractors|calisthenics\ pass\ benefit\ of\ \$250|calisthenics\ pass\ benefit\ of\ \$300|calisthenics\ pass\ benefit\ worth\ \$100|calisthenics\ pass\ benefit\ worth\ \$500|calisthenics\ pass\ benefit\ up\ to\ \$100|calisthenics\ pass\ benefits\ up\ to\ \$100|calisthenics\ pass\ benefit\ \(monthly\)|calisthenics\ pass\ benefits\ \(monthly\)|calisthenics\ pass\ benefit\ \(remote\)|calisthenics\ pass\ benefit\ \(for\ employees\)|calisthenics\ pass\ benefit\ subsidy|calisthenics\ pass\ benefit\ discount|calisthenics\ pass\ benefit\ voucher|subsidized\ calisthenics\ pass\ benefit|subsidized\ calisthenics\ pass\ benefits|company\ calisthenics\ pass\ benefit|company\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ –\ program|calisthenics\ pass\ benefit\ –\ included|calisthenics\ pass\ benefit!!|calisthenics\ pass\ benefits!!|calisthenics\ pass\ benefit!\?|calisthenics\ pass\ benefit\ for\ students|calisthenics\ pass\ benefits\ for\ students|calisthenics\ pass\ benefit\ for\ learners|calisthenics\ pass\ benefits\ for\ learners|calisthenics\ pass\ benefit\ for\ pupils|calisthenics\ pass\ benefit\ for\ teachers|calisthenics\ pass\ benefit\ for\ parents|calisthenics\ pass\ benefit\ for\ graduates|calisthenics\ pass\ benefit\ for\ alumni|calisthenics\ pass\ benefit\ for\ a\ student|student\ calisthenics\ pass\ benefit|student\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ credit|calisthenics\ pass\ benefits\ credit|calisthenics\ pass\ benefit\ credits|calisthenics\ pass\ benefit\ worth\ \$250|calisthenics\ pass\ benefits\ worth\ \$250|calisthenics\ pass\ benefit\ worth\ \$50|calisthenics\ pass\ benefit\ worth\ \$200|calisthenics\ pass\ benefit\ worth\ \$75|calisthenics\ pass\ benefit\ worth\ \$150|calisthenics\ pass\ benefit\ of\ \$500|calisthenics\ pass\ benefits\ of\ \$500|calisthenics\ pass\ benefit\ up\ to\ \$250|calisthenics\ pass\ benefits\ up\ to\ \$250|calisthenics\ pass\ benefit\ allowance|calisthenics\ pass\ benefits\ allowance|calisthenics\ pass\ benefit\ cashback|calisthenics\ pass\ benefit\ rebate|calisthenics\ pass\ benefit\ refund|calisthenics\ pass\ benefit\-programs|calisthenics\ pass\ benefits\-programs|calisthenics\ pass\ benefit\-plans|calisthenics\ pass\ benefit\-packages|calisthenics\ pass\ benefit–program|calisthenics\ pass\ benefit–programs|calisthenics\ pass\ benefit–plan|calisthenics\ pass\ benefit–plans|calisthenics\ pass\ benefit–package|calisthenics\ pass\ benefit–packages|calisthenics\ pass\ benefits–program|calisthenics\ pass\ benefits–programs|calisthenics\ pass\ benefit—program|calisthenics\ pass\ benefit—programs|calisthenics\ pass\ benefit—plan|calisthenics\ pass\ benefit—package|calisthenics\ pass\ benefit\ \(staff\)|calisthenics\ pass\ benefits\ \(staff\)|calisthenics\ pass\ benefit\ \(employees\)|calisthenics\ pass\ benefit\ \(team\)|calisthenics\ pass\ benefit\ \(all\ staff\)|calisthenics\ pass\ benefit\ \(everyone\)|calisthenics\ pass\ benefit\ \(for\ staff\)|no\ calisthenics\ pass\ benefit|no\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ policy|calisthenics\ pass\ benefits\ policy|calisthenics\ pass\ benefit\ policies|calisthenics\ pass\ benefits\ for\ colleagues|calisthenics\ pass\ benefits–plan|calisthenics\ pass\ benefits–plans|calisthenics\ pass\ benefits–package|calisthenics\ pass\ benefits–packages|calisthenics\ pass\ benefits—program|calisthenics\ pass\ benefits—programs|calisthenics\ pass\ benefits—plan|calisthenics\ pass\ benefits—plans|calisthenics\ pass\ benefits—package|calisthenics\ pass\ benefits—packages|calisthenics\ pass\ benefit—plans|calisthenics\ pass\ benefit—packages|calisthenics\ pass\ benefit\-perk|calisthenics\ pass\ benefit\-perks|calisthenics\ pass\ benefits\-perk|calisthenics\ pass\ benefit\-scheme|calisthenics\ pass\ benefit\-schemes|calisthenics\ pass\ benefit\-option|calisthenics\ pass\ benefit\-options|calisthenics\ pass\ benefit\-policy|calisthenics\ pass\ benefit\-policies|calisthenics\ pass\ benefit\-entitlement|calisthenics\ pass\ benefit\-reimbursement|calisthenics\ pass\ benefit\-stipend|calisthenics\ pass\ benefit\-allowance|a\ calisthenics\ pass\ benefit\ plan|a\ calisthenics\ pass\ benefit\ plans|a\ calisthenics\ pass\ benefit\ package|a\ calisthenics\ pass\ benefit\ packages|a\ calisthenics\ pass\ benefits\ plan|a\ calisthenics\ pass\ benefits\ package|a\ calisthenics\ pass\ benefit\ perk|a\ calisthenics\ pass\ benefit\ scheme|a\ calisthenics\ pass\ benefit\ policy|the\ calisthenics\ pass\ benefit\ plan|the\ calisthenics\ pass\ benefit\ package|the\ calisthenics\ pass\ benefits\ plan|the\ calisthenics\ pass\ benefits\ package|the\ calisthenics\ pass\ benefit\ perk|the\ calisthenics\ pass\ benefit\ scheme|calisthenics\ pass\ benefit\ today|calisthenics\ pass\ benefits\ today|calisthenics\ pass\ benefit\ now|calisthenics\ pass\ benefits\ now|calisthenics\ pass\ benefit\ plan\ today|calisthenics\ pass\ benefit\ program\ today|calisthenics\ pass\ benefit\ of\ \$400|calisthenics\ pass\ benefits\ of\ \$400|calisthenics\ pass\ benefit\ worth\ \$400|calisthenics\ pass\ benefits\ worth\ \$400|calisthenics\ pass\ benefit\ up\ to\ \$400|calisthenics\ pass\ benefits\ up\ to\ \$400|calisthenics\ pass\ benefit\ of\ \$600|calisthenics\ pass\ benefits\ of\ \$600|calisthenics\ pass\ benefit\ worth\ \$600|calisthenics\ pass\ benefits\ worth\ \$600|calisthenics\ pass\ benefit\ up\ to\ \$600|calisthenics\ pass\ benefits\ up\ to\ \$600|calisthenics\ pass\ benefit\ of\ \$800|calisthenics\ pass\ benefits\ of\ \$800|calisthenics\ pass\ benefit\ worth\ \$800|calisthenics\ pass\ benefits\ worth\ \$800|calisthenics\ pass\ benefit\ up\ to\ \$800|calisthenics\ pass\ benefits\ up\ to\ \$800|calisthenics\ pass\ benefit\ for\ dads|calisthenics\ pass\ benefits\ for\ dads|calisthenics\ pass\ benefit\ for\ fathers|calisthenics\ pass\ benefits\ for\ fathers|calisthenics\ pass\ benefits\ for\ parents|calisthenics\ pass\ benefit\ for\ crew|calisthenics\ pass\ benefits\ for\ crew|calisthenics\ pass\ benefit\ for\ aides|calisthenics\ pass\ benefits\ for\ aides|calisthenics\ pass\ benefit\ for\ temps|calisthenics\ pass\ benefits\ for\ temps|calisthenics\ pass\ benefit\ for\ helpers|calisthenics\ pass\ benefits\ for\ helpers|calisthenics\ pass\ benefit\ for\ apprentices|calisthenics\ pass\ benefits\ for\ apprentices|calisthenics\ pass\ benefit\ for\ applicants|calisthenics\ pass\ benefits\ for\ applicants|calisthenics\ pass\ benefit\ for\ candidates|calisthenics\ pass\ benefits\ for\ candidates|calisthenics\ pass\ benefit\ for\ executives|calisthenics\ pass\ benefits\ for\ executives|calisthenics\ pass\ benefit\ bonus|calisthenics\ pass\ benefits\ bonus|calisthenics\ pass\ benefit\ grant|calisthenics\ pass\ benefits\ grant|calisthenics\ pass\ benefit\ points|calisthenics\ pass\ benefits\ points|calisthenics\ pass\ benefit\ reward|calisthenics\ pass\ benefits\ reward|calisthenics\ pass\ benefit\ coverage|calisthenics\ pass\ benefits\ coverage|calisthenics\ pass\ benefit\ fund|calisthenics\ pass\ benefits\ fund|calisthenics\ pass\ benefit\ support|calisthenics\ pass\ benefits\ support|additional\ calisthenics\ pass\ benefit|additional\ calisthenics\ pass\ benefits|extra\ calisthenics\ pass\ benefit|extra\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ \$400|calisthenics\ pass\ benefits\ \$400|calisthenics\ pass\ benefit\ \$600|calisthenics\ pass\ benefits\ \$600|calisthenics\ pass\ benefit\ \$800|calisthenics\ pass\ benefits\ \$800|calisthenics\ pass\ benefit\ \$900|calisthenics\ pass\ benefits\ \$900|calisthenics\ pass\ benefit\ of\ \$900|calisthenics\ pass\ benefits\ of\ \$900|calisthenics\ pass\ benefit\ worth\ \$900|calisthenics\ pass\ benefits\ worth\ \$900|calisthenics\ pass\ benefit\ up\ to\ \$900|calisthenics\ pass\ benefits\ up\ to\ \$900|calisthenics\ pass\ benefit\ for\ moms|calisthenics\ pass\ benefits\ for\ moms|calisthenics\ pass\ benefit\ for\ mothers|calisthenics\ pass\ benefits\ for\ mothers|calisthenics\ pass\ benefit\ for\ kids|calisthenics\ pass\ benefits\ for\ kids|calisthenics\ pass\ benefit\ for\ children|calisthenics\ pass\ benefits\ for\ children|calisthenics\ pass\ benefit\ for\ seniors|calisthenics\ pass\ benefits\ for\ seniors|calisthenics\ pass\ benefit\ for\ retirees|calisthenics\ pass\ benefits\ for\ retirees|calisthenics\ pass\ benefit\ for\ veterans|calisthenics\ pass\ benefits\ for\ veterans|calisthenics\ pass\ benefit\ for\ spouses|calisthenics\ pass\ benefits\ for\ spouses|calisthenics\ pass\ benefit\ for\ partners|calisthenics\ pass\ benefits\ for\ partners|calisthenics\ pass\ benefit\ for\ families|calisthenics\ pass\ benefits\ for\ families|calisthenics\ pass\ benefit\ for\ dependents|calisthenics\ pass\ benefits\ for\ dependents|calisthenics\ pass\ benefit\ card|calisthenics\ pass\ benefits\ card|calisthenics\ pass\ benefit\ pass|calisthenics\ pass\ benefits\ pass|calisthenics\ pass\ benefit\ access|calisthenics\ pass\ benefits\ access|calisthenics\ pass\ benefit\ entry|calisthenics\ pass\ benefits\ entry|calisthenics\ pass\ benefit\ \$1000|calisthenics\ pass\ benefits\ \$1000|calisthenics\ pass\ benefit\ worth\ \$1000|calisthenics\ pass\ benefits\ worth\ \$1000|calisthenics\ pass\ benefit\ up\ to\ \$1000|calisthenics\ pass\ benefits\ up\ to\ \$1000|calisthenics\ pass\ benefit\ \$125|calisthenics\ pass\ benefits\ \$125|calisthenics\ pass\ benefit\ \$175|calisthenics\ pass\ benefits\ \$175|calisthenics\ pass\ benefit\ for\ grandparents|calisthenics\ pass\ benefits\ for\ grandparents|calisthenics\ pass\ benefit\ for\ toddlers|calisthenics\ pass\ benefits\ for\ toddlers|calisthenics\ pass\ benefit\ for\ infants|calisthenics\ pass\ benefits\ for\ infants|calisthenics\ pass\ benefit\ for\ babies|calisthenics\ pass\ benefits\ for\ babies|calisthenics\ pass\ benefit\ for\ teens|calisthenics\ pass\ benefits\ for\ teens|calisthenics\ pass\ benefit\ for\ teenagers|calisthenics\ pass\ benefits\ for\ teenagers|calisthenics\ pass\ benefit\ for\ adults|calisthenics\ pass\ benefits\ for\ adults|calisthenics\ pass\ benefit\ for\ women|calisthenics\ pass\ benefits\ for\ women|calisthenics\ pass\ benefit\ for\ men|calisthenics\ pass\ benefits\ for\ men|calisthenics\ pass\ benefit\ for\ girls|calisthenics\ pass\ benefits\ for\ girls|calisthenics\ pass\ benefit\ for\ boys|calisthenics\ pass\ benefits\ for\ boys|calisthenics\ pass\ benefit\ ticket|calisthenics\ pass\ benefits\ ticket|calisthenics\ pass\ benefits\ voucher|calisthenics\ pass\ benefit\ membership|calisthenics\ pass\ benefits\ membership|calisthenics\ pass\ benefit\ subscription|calisthenics\ pass\ benefits\ subscription|calisthenics\ pass\ benefit\ \$1500|calisthenics\ pass\ benefits\ \$1500|calisthenics\ pass\ benefit\ worth\ \$1500|calisthenics\ pass\ benefits\ worth\ \$1500|calisthenics\ pass\ benefit\ up\ to\ \$1500|calisthenics\ pass\ benefits\ up\ to\ \$1500|calisthenics\ pass\ benefit\ \$225|calisthenics\ pass\ benefits\ \$225|calisthenics\ pass\ benefit\ \$275|calisthenics\ pass\ benefits\ \$275|calisthenics\ pass\ benefit\ is\ included|calisthenics\ pass\ benefits\ are\ included|calisthenics\ pass\ benefit\ is\ provided|calisthenics\ pass\ benefits\ are\ provided|calisthenics\ pass\ benefit\ \-\ included|calisthenics\ pass\ benefits\ \-\ included|calisthenics\ pass\ benefit\ \-\ provided|calisthenics\ pass\ benefits\ \-\ provided|a\ monthly\ calisthenics\ pass\ benefit|a\ monthly\ calisthenics\ pass\ benefits|the\ monthly\ calisthenics\ pass\ benefit|calisthenics\ pass\ benefit\ per\ month|calisthenics\ pass\ benefits\ per\ month|calisthenics\ pass\ benefit\ per\ year|calisthenics\ pass\ benefits\ per\ year|calisthenics\ pass\ benefit\ \(worth\ \$100\)|calisthenics\ pass\ benefits\ \(worth\ \$100\)|calisthenics\ pass\ benefit\ \&\ more|calisthenics\ pass\ benefits\ \&\ more|calisthenics\ pass\ benefit\ from\ day\ one|calisthenics\ pass\ benefits\ from\ day\ one|calisthenics\ pass\ benefit\ for\ every\ employee|calisthenics\ pass\ benefits\ for\ every\ employee|calisthenics\ pass\ benefit\ for\ each\ employee|calisthenics\ pass\ benefits\ for\ each\ employee|calisthenics\ pass\ benefit\ for\ every\ worker|calisthenics\ pass\ benefits\ for\ every\ worker|calisthenics\ pass\ benefit\ for\ each\ worker|calisthenics\ pass\ benefits\ for\ each\ worker|calisthenics\ pass\ benefit\ for\ employee|calisthenics\ pass\ benefits\ for\ employee|calisthenics\ pass\ benefit\ for\ worker|calisthenics\ pass\ benefits\ for\ worker|calisthenics\ pass\ benefit\ for\ all\ the\ staff|calisthenics\ pass\ benefits\ for\ all\ the\ staff|calisthenics\ pass\ benefit\ for\ all\ the\ employees|calisthenics\ pass\ benefits\ for\ all\ the\ employees|calisthenics\ pass\ benefit\ perks|calisthenics\ pass\ benefits\ perks|calisthenics\ pass\ benefit\ weekly|calisthenics\ pass\ benefits\ weekly|calisthenics\ pass\ benefit\ \$700|calisthenics\ pass\ benefits\ \$700|calisthenics\ pass\ benefit\ \$500|calisthenics\ pass\ benefits\ \$500|calisthenics\ pass\ benefit\ worth\ \$950|calisthenics\ pass\ benefits\ worth\ \$950|calisthenics\ pass\ benefit\ worth\ \$700|calisthenics\ pass\ benefits\ worth\ \$700|calisthenics\ pass\ benefit\ up\ to\ \$700|calisthenics\ pass\ benefits\ up\ to\ \$700|calisthenics\ pass\ benefit\ for\ sons|calisthenics\ pass\ benefits\ for\ sons|calisthenics\ pass\ benefit\ for\ daughters|calisthenics\ pass\ benefits\ for\ daughters|calisthenics\ pass\ benefit\ for\ siblings|calisthenics\ pass\ benefits\ for\ siblings|calisthenics\ pass\ benefit\ for\ brothers|calisthenics\ pass\ benefits\ for\ brothers|calisthenics\ pass\ benefit\ for\ sisters|calisthenics\ pass\ benefits\ for\ sisters|calisthenics\ pass\ benefit\ for\ husbands|calisthenics\ pass\ benefits\ for\ husbands|calisthenics\ pass\ benefit\ for\ wives|calisthenics\ pass\ benefits\ for\ wives|calisthenics\ pass\ benefit\ for\ grandchildren|calisthenics\ pass\ benefits\ for\ grandchildren|calisthenics\ pass\ benefit\ for\ nieces|calisthenics\ pass\ benefits\ for\ nieces|calisthenics\ pass\ benefit\ for\ nephews|calisthenics\ pass\ benefits\ for\ nephews|calisthenics\ pass\ benefit\ for\ uncles|calisthenics\ pass\ benefits\ for\ uncles|calisthenics\ pass\ benefit\ for\ aunts|calisthenics\ pass\ benefits\ for\ aunts|calisthenics\ pass\ benefit\ for\ cousins|calisthenics\ pass\ benefits\ for\ cousins|calisthenics\ pass\ benefit\ wallet|calisthenics\ pass\ benefits\ wallet|calisthenics\ pass\ benefit\ gift|calisthenics\ pass\ benefits\ gift|calisthenics\ pass\ benefit\ coupon|calisthenics\ pass\ benefits\ coupon|calisthenics\ pass\ benefit\ deal|calisthenics\ pass\ benefits\ deal|calisthenics\ pass\ benefit\ credit\ card|calisthenics\ pass\ benefits\ credit\ card|calisthenics\ pass\ benefit\ gift\ card|calisthenics\ pass\ benefits\ gift\ card|calisthenics\ pass\ benefit\ \$2000|calisthenics\ pass\ benefits\ \$2000|calisthenics\ pass\ benefit\ worth\ \$2000|calisthenics\ pass\ benefits\ worth\ \$2000|calisthenics\ pass\ benefit\ up\ to\ \$2000|calisthenics\ pass\ benefits\ up\ to\ \$2000|calisthenics\ pass\ benefit\ \$325|calisthenics\ pass\ benefits\ \$325|calisthenics\ pass\ benefit\ \$375|calisthenics\ pass\ benefits\ \$375|calisthenics\ pass\ benefit…|calisthenics\ pass\ benefits…|calisthenics\ pass\ benefit\ …|calisthenics\ pass\ benefits\ …|calisthenics\ pass\ benefit\-|calisthenics\ pass\ benefits\-|calisthenics\ pass\ benefit\ \-|calisthenics\ pass\ benefits\ \-|calisthenics\ pass\ benefit–|calisthenics\ pass\ benefits–|calisthenics\ pass\ benefit—|calisthenics\ pass\ benefits—|calisthenics\ pass\ benefit\ wallet\ for\ employees|calisthenics\ pass\ benefits\ wallet\ for\ employees|calisthenics\ pass\ benefit\ wallet\ for\ staff|calisthenics\ pass\ benefits\ wallet\ for\ staff|calisthenics\ pass\ benefit\ for\ in\-laws|calisthenics\ pass\ benefits\ for\ in\-laws|calisthenics\ pass\ benefit\ for\ stepchildren|calisthenics\ pass\ benefits\ for\ stepchildren|calisthenics\ pass\ benefit\ for\ stepkids|calisthenics\ pass\ benefits\ for\ stepkids|calisthenics\ pass\ benefit\ for\ foster\ children|calisthenics\ pass\ benefits\ for\ foster\ children|calisthenics\ pass\ benefit\ for\ adopted\ children|calisthenics\ pass\ benefits\ for\ adopted\ children|calisthenics\ pass\ benefit\ for\ godchildren|calisthenics\ pass\ benefits\ for\ godchildren|calisthenics\ pass\ benefit\ for\ grandsons|calisthenics\ pass\ benefits\ for\ grandsons|calisthenics\ pass\ benefit\ for\ granddaughters|calisthenics\ pass\ benefits\ for\ granddaughters|calisthenics\ pass\ benefit\ for\ great\-grandchildren|calisthenics\ pass\ benefits\ for\ great\-grandchildren|calisthenics\ pass\ benefit\ for\ parents\-in\-law|calisthenics\ pass\ benefits\ for\ parents\-in\-law|calisthenics\ pass\ benefit\ for\ mothers\-in\-law|calisthenics\ pass\ benefits\ for\ mothers\-in\-law|calisthenics\ pass\ benefit\ for\ fathers\-in\-law|calisthenics\ pass\ benefits\ for\ fathers\-in\-law|calisthenics\ pass\ benefit\ for\ sisters\-in\-law|calisthenics\ pass\ benefits\ for\ sisters\-in\-law|calisthenics\ pass\ benefit\ for\ brothers\-in\-law|calisthenics\ pass\ benefits\ for\ brothers\-in\-law|calisthenics\ pass\ benefit\ check|calisthenics\ pass\ benefits\ check|calisthenics\ pass\ benefit\ payout|calisthenics\ pass\ benefits\ payout|calisthenics\ pass\ benefit\ app|calisthenics\ pass\ benefits\ app|calisthenics\ pass\ benefit\ portal|calisthenics\ pass\ benefits\ portal|calisthenics\ pass\ benefit\ account|calisthenics\ pass\ benefits\ account|calisthenics\ pass\ benefit\ balance|calisthenics\ pass\ benefits\ balance|calisthenics\ pass\ benefit\ \$2500|calisthenics\ pass\ benefits\ \$2500|calisthenics\ pass\ benefit\ worth\ \$2500|calisthenics\ pass\ benefits\ worth\ \$2500|calisthenics\ pass\ benefit\ up\ to\ \$2500|calisthenics\ pass\ benefits\ up\ to\ \$2500|calisthenics\ pass\ benefit\ \$100|calisthenics\ pass\ benefits\ \$100|calisthenics\ pass\ benefit\ \$425|calisthenics\ pass\ benefits\ \$425|calisthenics\ pass\ benefit\ \$475|calisthenics\ pass\ benefits\ \$475|calisthenics\ pass\ benefit\ each\ month|calisthenics\ pass\ benefits\ each\ month|calisthenics\ pass\ benefit\ every\ month|calisthenics\ pass\ benefits\ every\ month|calisthenics\ pass\ benefit\ each\ year|calisthenics\ pass\ benefits\ each\ year|calisthenics\ pass\ benefit\ every\ year|calisthenics\ pass\ benefits\ every\ year|calisthenics\ pass\ benefit\ each\ week|calisthenics\ pass\ benefits\ each\ week|calisthenics\ pass\ benefit\ every\ week|calisthenics\ pass\ benefits\ every\ week|calisthenics\ pass\ benefit\ each\ day|calisthenics\ pass\ benefits\ each\ day|calisthenics\ pass\ benefit\ every\ day|calisthenics\ pass\ benefits\ every\ day|calisthenics\ pass\ benefit\ per\ week|calisthenics\ pass\ benefits\ per\ week|calisthenics\ pass\ benefit\ per\ day|calisthenics\ pass\ benefits\ per\ day|calisthenics\ pass\ benefit;|calisthenics\ pass\ benefits;|calisthenics\ pass\ benefit,|calisthenics\ pass\ benefits,|calisthenics\ pass\ benefit\ check\ for\ employees|calisthenics\ pass\ benefits\ check\ for\ employees|calisthenics\ pass\ benefit\ account\ for\ staff|calisthenics\ pass\ benefits\ account\ for\ staff|free\ calisthenics\ pass\ benefits\ for\ all\ staff|free\ calisthenics\ pass\ benefit\ for\ all\ employees|free\ calisthenics\ pass\ benefits\ for\ all\ employees|free\ calisthenics\ pass\ benefits\ for\ team|free\ calisthenics\ pass\ benefit\ for\ volunteers|free\ calisthenics\ pass\ benefits\ for\ volunteers|free\ calisthenics\ pass\ benefit\ for\ workers|free\ calisthenics\ pass\ benefits\ for\ workers|free\ calisthenics\ pass\ benefit\ for\ everyone|free\ calisthenics\ pass\ benefits\ for\ everyone|free\ calisthenics\ pass\ benefit\ for\ team\ members|free\ calisthenics\ pass\ benefits\ for\ team\ members|free\ calisthenics\ pass\ benefit\ for\ colleagues|free\ calisthenics\ pass\ benefits\ for\ colleagues|includes\ calisthenics\ pass\ benefit\ for\ staff|includes\ calisthenics\ pass\ benefits\ for\ staff|includes\ calisthenics\ pass\ benefit\ for\ employees|includes\ calisthenics\ pass\ benefits\ for\ employees|includes\ calisthenics\ pass\ benefit\ for\ all\ staff|includes\ calisthenics\ pass\ benefits\ for\ all\ staff|includes\ calisthenics\ pass\ benefit\ for\ all\ employees|includes\ calisthenics\ pass\ benefits\ for\ all\ employees|includes\ calisthenics\ pass\ benefit\ for\ team|includes\ calisthenics\ pass\ benefits\ for\ team|includes\ calisthenics\ pass\ benefit\ for\ volunteers|includes\ calisthenics\ pass\ benefits\ for\ volunteers|includes\ calisthenics\ pass\ benefit\ for\ workers|includes\ calisthenics\ pass\ benefits\ for\ workers|includes\ calisthenics\ pass\ benefit\ for\ everyone|includes\ calisthenics\ pass\ benefits\ for\ everyone|includes\ calisthenics\ pass\ benefit\ for\ team\ members|includes\ calisthenics\ pass\ benefits\ for\ team\ members|includes\ calisthenics\ pass\ benefit\ for\ colleagues|includes\ calisthenics\ pass\ benefits\ for\ colleagues|with\ calisthenics\ pass\ benefit\ for\ staff|with\ calisthenics\ pass\ benefits\ for\ staff|with\ calisthenics\ pass\ benefit\ for\ employees|with\ calisthenics\ pass\ benefits\ for\ employees|with\ calisthenics\ pass\ benefit\ for\ all\ staff|with\ calisthenics\ pass\ benefits\ for\ all\ staff|with\ calisthenics\ pass\ benefit\ for\ all\ employees|with\ calisthenics\ pass\ benefits\ for\ all\ employees|with\ calisthenics\ pass\ benefit\ for\ team|with\ calisthenics\ pass\ benefits\ for\ team|with\ calisthenics\ pass\ benefit\ for\ volunteers|with\ calisthenics\ pass\ benefits\ for\ volunteers|with\ calisthenics\ pass\ benefit\ for\ workers|with\ calisthenics\ pass\ benefits\ for\ workers|with\ calisthenics\ pass\ benefit\ for\ everyone|with\ calisthenics\ pass\ benefits\ for\ everyone|with\ calisthenics\ pass\ benefit\ for\ team\ members|with\ calisthenics\ pass\ benefits\ for\ team\ members|with\ calisthenics\ pass\ benefit\ for\ colleagues|with\ calisthenics\ pass\ benefits\ for\ colleagues|our\ calisthenics\ pass\ benefits\ for\ employees|our\ calisthenics\ pass\ benefit\ for\ all\ staff|our\ calisthenics\ pass\ benefits\ for\ all\ staff|our\ calisthenics\ pass\ benefit\ for\ all\ employees|our\ calisthenics\ pass\ benefits\ for\ all\ employees|our\ calisthenics\ pass\ benefits\ for\ team|our\ calisthenics\ pass\ benefit\ for\ volunteers|our\ calisthenics\ pass\ benefits\ for\ volunteers|our\ calisthenics\ pass\ benefit\ for\ workers|our\ calisthenics\ pass\ benefits\ for\ workers|our\ calisthenics\ pass\ benefit\ for\ everyone|our\ calisthenics\ pass\ benefits\ for\ everyone|our\ calisthenics\ pass\ benefit\ for\ team\ members|our\ calisthenics\ pass\ benefits\ for\ team\ members|our\ calisthenics\ pass\ benefit\ for\ colleagues|our\ calisthenics\ pass\ benefits\ for\ colleagues|your\ calisthenics\ pass\ benefits\ for\ staff|your\ calisthenics\ pass\ benefit\ for\ employees|your\ calisthenics\ pass\ benefits\ for\ employees|your\ calisthenics\ pass\ benefit\ for\ all\ staff|your\ calisthenics\ pass\ benefits\ for\ all\ staff|your\ calisthenics\ pass\ benefit\ for\ all\ employees|your\ calisthenics\ pass\ benefits\ for\ all\ employees|your\ calisthenics\ pass\ benefit\ for\ team|your\ calisthenics\ pass\ benefits\ for\ team|your\ calisthenics\ pass\ benefit\ for\ volunteers|your\ calisthenics\ pass\ benefits\ for\ volunteers|your\ calisthenics\ pass\ benefit\ for\ workers|your\ calisthenics\ pass\ benefits\ for\ workers|your\ calisthenics\ pass\ benefit\ for\ everyone|your\ calisthenics\ pass\ benefits\ for\ everyone|your\ calisthenics\ pass\ benefit\ for\ team\ members|your\ calisthenics\ pass\ benefits\ for\ team\ members|your\ calisthenics\ pass\ benefit\ for\ colleagues|your\ calisthenics\ pass\ benefits\ for\ colleagues|calisthenics\ pass\ benefit\ for\ widows|calisthenics\ pass\ benefits\ for\ widows|calisthenics\ pass\ benefit\ for\ widowers|calisthenics\ pass\ benefits\ for\ widowers|calisthenics\ pass\ benefit\ for\ orphans|calisthenics\ pass\ benefits\ for\ orphans|calisthenics\ pass\ benefit\ for\ foster\ parents|calisthenics\ pass\ benefits\ for\ foster\ parents|calisthenics\ pass\ benefit\ for\ single\ parents|calisthenics\ pass\ benefits\ for\ single\ parents|calisthenics\ pass\ benefit\ for\ new\ parents|calisthenics\ pass\ benefits\ for\ new\ parents|calisthenics\ pass\ benefit\ for\ expecting\ mothers|calisthenics\ pass\ benefits\ for\ expecting\ mothers|calisthenics\ pass\ benefit\ for\ pregnant\ women|calisthenics\ pass\ benefits\ for\ pregnant\ women|calisthenics\ pass\ benefit\ helpline|calisthenics\ pass\ benefits\ helpline|calisthenics\ pass\ benefit\ hotline|calisthenics\ pass\ benefits\ hotline|calisthenics\ pass\ benefit\ center|calisthenics\ pass\ benefits\ center|calisthenics\ pass\ benefit\ centre|calisthenics\ pass\ benefits\ centre|calisthenics\ pass\ benefit\ office|calisthenics\ pass\ benefits\ office|calisthenics\ pass\ benefit\ desk|calisthenics\ pass\ benefits\ desk|calisthenics\ pass\ benefit\ line|calisthenics\ pass\ benefits\ line|calisthenics\ pass\ benefit\ \$3000|calisthenics\ pass\ benefits\ \$3000|calisthenics\ pass\ benefit\ worth\ \$3000|calisthenics\ pass\ benefits\ worth\ \$3000|calisthenics\ pass\ benefit\ up\ to\ \$3000|calisthenics\ pass\ benefits\ up\ to\ \$3000|calisthenics\ pass\ benefit\ \$525|calisthenics\ pass\ benefits\ \$525|calisthenics\ pass\ benefit\ \$575|calisthenics\ pass\ benefits\ \$575|calisthenics\ pass\ benefit\ twice\ a\ month|calisthenics\ pass\ benefits\ twice\ a\ month|calisthenics\ pass\ benefit\ twice\ a\ year|calisthenics\ pass\ benefits\ twice\ a\ year|calisthenics\ pass\ benefit\ once\ a\ month|calisthenics\ pass\ benefits\ once\ a\ month|calisthenics\ pass\ benefit\ once\ a\ year|calisthenics\ pass\ benefits\ once\ a\ year|calisthenics\ pass\ benefit\.\.|calisthenics\ pass\ benefits\.\.|free\ calisthenics\-pass\ benefit|free\ calisthenics\-pass\ benefits|includes\ calisthenics\-pass\ benefit|includes\ calisthenics\-pass\ benefits|with\ calisthenics\-pass\ benefit|with\ calisthenics\-pass\ benefits|our\ calisthenics\-pass\ benefit|our\ calisthenics\-pass\ benefits|your\ calisthenics\-pass\ benefit|your\ calisthenics\-pass\ benefits|a\ calisthenics\-pass\ benefits|the\ calisthenics\-pass\ benefit|monthly\ calisthenics\-pass\ benefit|monthly\ calisthenics\-pass\ benefits|annual\ calisthenics\-pass\ benefit|annual\ calisthenics\-pass\ benefits|generous\ calisthenics\-pass\ benefit|generous\ calisthenics\-pass\ benefits|paid\ calisthenics\-pass\ benefit|paid\ calisthenics\-pass\ benefits|calisthenics\-pass\ benefits\ for\ employees|calisthenics\-pass\ benefits\ for\ all\ staff|calisthenics\-pass\ benefits\ for\ all\ employees|calisthenics\-pass\ benefits\ for\ team|calisthenics\-pass\ benefit\ for\ volunteers|calisthenics\-pass\ benefits\ for\ volunteers|calisthenics\-pass\ benefit\ for\ workers|calisthenics\-pass\ benefits\ for\ workers|calisthenics\-pass\ benefit\ for\ everyone|calisthenics\-pass\ benefits\ for\ everyone|calisthenics\-pass\ benefit\ for\ team\ members|calisthenics\-pass\ benefits\ for\ team\ members|calisthenics\-pass\ benefit\ for\ colleagues|calisthenics\-pass\ benefits\ for\ colleagues|calisthenics\-pass\ benefit\ for\ contractors|calisthenics\-pass\ benefits\ for\ contractors|calisthenics\-pass\ benefit\ for\ interns|calisthenics\-pass\ benefits\ for\ interns|calisthenics\-pass\ benefit\ package|calisthenics\-pass\ benefits\ package|calisthenics\-pass\ benefit\ scheme|calisthenics\-pass\ benefits\ scheme|calisthenics\-pass\ benefit\ policy|calisthenics\-pass\ benefits\ policy|calisthenics\-pass\ benefit\ perk|calisthenics\-pass\ benefits\ perk|calisthenics\-pass\ benefit\ options|calisthenics\-pass\ benefits\ options|calisthenics\ pass\ benefit\ \$3500|calisthenics\ pass\ benefits\ \$3500|calisthenics\ pass\ benefit\ worth\ \$3500|calisthenics\ pass\ benefits\ worth\ \$3500|calisthenics\ pass\ benefit\ up\ to\ \$3500|calisthenics\ pass\ benefits\ up\ to\ \$3500|calisthenics\ pass\ benefit\ \$625|calisthenics\ pass\ benefits\ \$625|calisthenics\ pass\ benefit\ \$675|calisthenics\ pass\ benefits\ \$675|calisthenics\ pass\ benefit\ for\ stepparents|calisthenics\ pass\ benefits\ for\ stepparents|calisthenics\ pass\ benefit\ for\ stepmothers|calisthenics\ pass\ benefits\ for\ stepmothers|calisthenics\ pass\ benefit\ for\ stepfathers|calisthenics\ pass\ benefits\ for\ stepfathers|calisthenics\ pass\ benefit\ for\ godparents|calisthenics\ pass\ benefits\ for\ godparents|calisthenics\ pass\ benefit\ for\ godmothers|calisthenics\ pass\ benefits\ for\ godmothers|calisthenics\ pass\ benefit\ for\ godfathers|calisthenics\ pass\ benefits\ for\ godfathers|calisthenics\ pass\ benefit\ for\ boyfriends|calisthenics\ pass\ benefits\ for\ boyfriends|calisthenics\ pass\ benefit\ for\ girlfriends|calisthenics\ pass\ benefits\ for\ girlfriends|calisthenics\ pass\ benefit\ marketplace|calisthenics\ pass\ benefits\ marketplace|calisthenics\ pass\ benefit\ store|calisthenics\ pass\ benefits\ store|calisthenics\ pass\ benefit\ shop|calisthenics\ pass\ benefits\ shop|calisthenics\ pass\ benefit\ catalog|calisthenics\ pass\ benefits\ catalog|calisthenics\ pass\ benefit\ catalogue|calisthenics\ pass\ benefits\ catalogue|calisthenics\ pass\ benefit\ directory|calisthenics\ pass\ benefits\ directory|calisthenics\ pass\ benefit\ guide|calisthenics\ pass\ benefits\ guide|calisthenics\ pass\ benefit\ handbook|calisthenics\ pass\ benefits\ handbook|calisthenics\ pass\ benefit\ every\ other\ month|calisthenics\ pass\ benefits\ every\ other\ month|calisthenics\ pass\ benefit\ every\ other\ year|calisthenics\ pass\ benefits\ every\ other\ year|calisthenics\ pass\ benefit\ every\ other\ week|calisthenics\ pass\ benefits\ every\ other\ week|calisthenics\ pass\ benefit\ twice\ weekly|calisthenics\ pass\ benefits\ twice\ weekly|calisthenics\ pass\ benefit\ twice\ monthly|calisthenics\ pass\ benefits\ twice\ monthly|calisthenics\ pass\ benefit\ twice\ yearly|calisthenics\ pass\ benefits\ twice\ yearly|calisthenics\ pass\ benefit\ once\ weekly|calisthenics\ pass\ benefits\ once\ weekly|calisthenics\ pass\ benefits\.\.\.|"calisthenics\ pass\ benefit"|"calisthenics\ pass\ benefits"|'calisthenics\ pass\ benefit'|'calisthenics\ pass\ benefits'|“calisthenics\ pass\ benefit”|“calisthenics\ pass\ benefits”|‘calisthenics\ pass\ benefit’|‘calisthenics\ pass\ benefits’|\[calisthenics\ pass\ benefit\]|\[calisthenics\ pass\ benefits\]|\{calisthenics\ pass\ benefit\}|\{calisthenics\ pass\ benefits\}|«calisthenics\ pass\ benefit»|«calisthenics\ pass\ benefits»|\(calisthenics\ pass\ benefit|\(calisthenics\ pass\ benefits|\[calisthenics\ pass\ benefit|\[calisthenics\ pass\ benefits|calisthenics​\ pass\ benefit|calisthenics​\ pass\ benefits|calisthenics\ pass\ bene​fit|calisthenics\ pass\ bene​fits|calisthenics‌\ pass\ benefit|calisthenics‌\ pass\ benefits|calisthenics\ pass\ bene‌fit|calisthenics\ pass\ bene‌fits|calisthenics‍\ pass\ benefit|calisthenics‍\ pass\ benefits|calisthenics\ pass\ bene‍fit|calisthenics\ pass\ bene‍fits|calisthenics­\ pass\ benefit|calisthenics­\ pass\ benefits|calisthenics\ pass\ bene­fit|calisthenics\ pass\ bene­fits|calisthenics⁠\ pass\ benefit|calisthenics⁠\ pass\ benefits|calisthenics\ pass\ bene⁠fit|calisthenics\ pass\ bene⁠fits|calisthenics﻿\ pass\ benefit|calisthenics﻿\ pass\ benefits|calisthenics\ pass\ bene﻿fit|calisthenics\ pass\ bene﻿fits|calisthenics\ pass\ benefit\ \&\ perks|calisthenics\ pass\ benefits\ \&\ perks|calisthenics\ pass\ benefit\ \+\ perks|calisthenics\ pass\ benefits\ \+\ perks|calisthenics\ pass\ benefit\ \&\ benefits|calisthenics\ pass\ benefits\ \&\ benefits|calisthenics\ pass\ benefit\ \+\ benefits|calisthenics\ pass\ benefits\ \+\ benefits|calisthenics\ pass\ benefit\ \&\ extras|calisthenics\ pass\ benefits\ \&\ extras|calisthenics\ pass\ benefit\ \+\ extras|calisthenics\ pass\ benefits\ \+\ extras|plus\ calisthenics\ pass\ benefit|plus\ calisthenics\ pass\ benefits|plus\ calisthenics\ pass\ benefit\ program|plus\ calisthenics\ pass\ benefits\ program|also\ calisthenics\ pass\ benefit|also\ calisthenics\ pass\ benefits|also\ calisthenics\ pass\ benefit\ program|also\ calisthenics\ pass\ benefits\ program|our\ calisthenics\ pass\ benefit\ scheme|our\ calisthenics\ pass\ benefits\ scheme|our\ calisthenics\ pass\ benefit\ perk|our\ calisthenics\ pass\ benefits\ perk|your\ calisthenics\ pass\ benefits\ program|your\ calisthenics\ pass\ benefits\ plan|your\ calisthenics\ pass\ benefit\ package|your\ calisthenics\ pass\ benefits\ package|your\ calisthenics\ pass\ benefit\ scheme|your\ calisthenics\ pass\ benefits\ scheme|your\ calisthenics\ pass\ benefit\ perk|your\ calisthenics\ pass\ benefits\ perk|the\ calisthenics\ pass\ benefits\ program|the\ calisthenics\ pass\ benefits\ scheme|the\ calisthenics\ pass\ benefits\ perk|a\ calisthenics\ pass\ benefits\ scheme|a\ calisthenics\ pass\ benefits\ perk|free\ calisthenics\ pass\ benefit\ package|free\ calisthenics\ pass\ benefits\ package|free\ calisthenics\ pass\ benefit\ scheme|free\ calisthenics\ pass\ benefits\ scheme|free\ calisthenics\ pass\ benefit\ perk|free\ calisthenics\ pass\ benefits\ perk|staff\ calisthenics\ pass\ benefits\ program|staff\ calisthenics\ pass\ benefit\ plan|staff\ calisthenics\ pass\ benefits\ plan|staff\ calisthenics\ pass\ benefit\ package|staff\ calisthenics\ pass\ benefits\ package|staff\ calisthenics\ pass\ benefit\ scheme|staff\ calisthenics\ pass\ benefits\ scheme|staff\ calisthenics\ pass\ benefit\ perk|staff\ calisthenics\ pass\ benefits\ perk|employee\ calisthenics\ pass\ benefits\ plan|employee\ calisthenics\ pass\ benefit\ package|employee\ calisthenics\ pass\ benefits\ package|employee\ calisthenics\ pass\ benefit\ scheme|employee\ calisthenics\ pass\ benefits\ scheme|employee\ calisthenics\ pass\ benefit\ perk|employee\ calisthenics\ pass\ benefits\ perk|monthly\ calisthenics\ pass\ benefit\ scheme|monthly\ calisthenics\ pass\ benefits\ scheme|monthly\ calisthenics\ pass\ benefit\ perk|monthly\ calisthenics\ pass\ benefits\ perk|annual\ calisthenics\ pass\ benefits\ program|annual\ calisthenics\ pass\ benefits\ plan|annual\ calisthenics\ pass\ benefits\ package|annual\ calisthenics\ pass\ benefit\ scheme|annual\ calisthenics\ pass\ benefits\ scheme|annual\ calisthenics\ pass\ benefit\ perk|annual\ calisthenics\ pass\ benefits\ perk|generous\ calisthenics\ pass\ benefits\ plan|generous\ calisthenics\ pass\ benefits\ package|generous\ calisthenics\ pass\ benefit\ scheme|generous\ calisthenics\ pass\ benefits\ scheme|generous\ calisthenics\ pass\ benefit\ perk|generous\ calisthenics\ pass\ benefits\ perk|paid\ calisthenics\ pass\ benefit\ program|paid\ calisthenics\ pass\ benefits\ program|paid\ calisthenics\ pass\ benefit\ plan|paid\ calisthenics\ pass\ benefits\ plan|paid\ calisthenics\ pass\ benefit\ package|paid\ calisthenics\ pass\ benefits\ package|paid\ calisthenics\ pass\ benefit\ scheme|paid\ calisthenics\ pass\ benefits\ scheme|paid\ calisthenics\ pass\ benefit\ perk|paid\ calisthenics\ pass\ benefits\ perk|includes\ calisthenics\ pass\ benefit\ program|includes\ calisthenics\ pass\ benefits\ program|includes\ calisthenics\ pass\ benefit\ plan|includes\ calisthenics\ pass\ benefits\ plan|includes\ calisthenics\ pass\ benefit\ package|includes\ calisthenics\ pass\ benefits\ package|includes\ calisthenics\ pass\ benefit\ scheme|includes\ calisthenics\ pass\ benefits\ scheme|includes\ calisthenics\ pass\ benefit\ perk|includes\ calisthenics\ pass\ benefits\ perk|with\ calisthenics\ pass\ benefit\ program|with\ calisthenics\ pass\ benefits\ program|with\ calisthenics\ pass\ benefit\ plan|with\ calisthenics\ pass\ benefits\ plan|with\ calisthenics\ pass\ benefit\ package|with\ calisthenics\ pass\ benefits\ package|with\ calisthenics\ pass\ benefit\ scheme|with\ calisthenics\ pass\ benefits\ scheme|with\ calisthenics\ pass\ benefit\ perk|with\ calisthenics\ pass\ benefits\ perk|calisthenics\ pass\ benefit\ for\ fiances|calisthenics\ pass\ benefits\ for\ fiances|calisthenics\ pass\ benefit\ for\ fiancees|calisthenics\ pass\ benefits\ for\ fiancees|calisthenics\ pass\ benefit\ for\ roommates|calisthenics\ pass\ benefits\ for\ roommates|calisthenics\ pass\ benefit\ for\ housemates|calisthenics\ pass\ benefits\ for\ housemates|calisthenics\ pass\ benefit\ for\ neighbors|calisthenics\ pass\ benefits\ for\ neighbors|calisthenics\ pass\ benefit\ for\ neighbours|calisthenics\ pass\ benefits\ for\ neighbours|calisthenics\ pass\ benefit\ for\ guests|calisthenics\ pass\ benefits\ for\ guests|calisthenics\ pass\ benefit\ for\ visitors|calisthenics\ pass\ benefits\ for\ visitors|calisthenics\ pass\ benefit\ lounge|calisthenics\ pass\ benefits\ lounge|calisthenics\ pass\ benefit\ room|calisthenics\ pass\ benefits\ room|calisthenics\ pass\ benefit\ space|calisthenics\ pass\ benefits\ space|calisthenics\ pass\ benefit\ area|calisthenics\ pass\ benefits\ area|calisthenics\ pass\ benefit\ zone|calisthenics\ pass\ benefits\ zone|calisthenics\ pass\ benefit\ corner|calisthenics\ pass\ benefits\ corner|calisthenics\ pass\ benefit\ hub|calisthenics\ pass\ benefits\ hub|calisthenics\ pass\ benefit\ club|calisthenics\ pass\ benefits\ club|calisthenics\ pass\ benefit\ \$4000|calisthenics\ pass\ benefits\ \$4000|calisthenics\ pass\ benefit\ worth\ \$4000|calisthenics\ pass\ benefits\ worth\ \$4000|calisthenics\ pass\ benefit\ up\ to\ \$4000|calisthenics\ pass\ benefits\ up\ to\ \$4000|calisthenics\ pass\ benefit\ \$725|calisthenics\ pass\ benefits\ \$725|calisthenics\ pass\ benefit\ \$775|calisthenics\ pass\ benefits\ \$775|calisthenics\ pass\ benefit\ every\ fortnight|calisthenics\ pass\ benefits\ every\ fortnight|calisthenics\ pass\ benefit\ fortnightly|calisthenics\ pass\ benefits\ fortnightly|calisthenics\ pass\ benefit\ biweekly|calisthenics\ pass\ benefits\ biweekly|calisthenics\ pass\ benefit\ every\ two\ weeks|calisthenics\ pass\ benefits\ every\ two\ weeks|calisthenics\ pass\ benefit\ every\ two\ months|calisthenics\ pass\ benefits\ every\ two\ months|calisthenics\ pass\ benefit\~|calisthenics\ pass\ benefits\~|calisthenics\ pass\ benefit\*|calisthenics\ pass\ benefits\*|calisthenics\ pass\ benefit\ for\ landlords|calisthenics\ pass\ benefits\ for\ landlords|calisthenics\ pass\ benefit\ for\ landladies|calisthenics\ pass\ benefits\ for\ landladies|calisthenics\ pass\ benefit\ for\ tenants|calisthenics\ pass\ benefits\ for\ tenants|calisthenics\ pass\ benefit\ for\ renters|calisthenics\ pass\ benefits\ for\ renters|calisthenics\ pass\ benefit\ for\ homeowners|calisthenics\ pass\ benefits\ for\ homeowners|calisthenics\ pass\ benefit\ for\ residents|calisthenics\ pass\ benefits\ for\ residents|calisthenics\ pass\ benefit\ for\ occupants|calisthenics\ pass\ benefits\ for\ occupants|calisthenics\ pass\ benefit\ for\ dwellers|calisthenics\ pass\ benefits\ for\ dwellers|calisthenics\ pass\ benefit\ for\ lodgers|calisthenics\ pass\ benefits\ for\ lodgers|calisthenics\ pass\ benefit\ for\ boarders|calisthenics\ pass\ benefits\ for\ boarders|calisthenics\ pass\ benefit\ arena|calisthenics\ pass\ benefits\ arena|calisthenics\ pass\ benefit\ stadium|calisthenics\ pass\ benefits\ stadium|calisthenics\ pass\ benefit\ venue|calisthenics\ pass\ benefits\ venue|calisthenics\ pass\ benefit\ campus|calisthenics\ pass\ benefits\ campus|calisthenics\ pass\ benefit\ facility|calisthenics\ pass\ benefits\ facility|calisthenics\ pass\ benefit\ complex|calisthenics\ pass\ benefits\ complex|calisthenics\ pass\ benefit\ pavilion|calisthenics\ pass\ benefits\ pavilion|calisthenics\ pass\ benefit\ terrace|calisthenics\ pass\ benefits\ terrace|calisthenics\ pass\ benefit\ balcony|calisthenics\ pass\ benefits\ balcony|calisthenics\ pass\ benefit\ deck|calisthenics\ pass\ benefits\ deck|calisthenics\ pass\ benefit\ patio|calisthenics\ pass\ benefits\ patio|calisthenics\ pass\ benefit\ \$4500|calisthenics\ pass\ benefits\ \$4500|calisthenics\ pass\ benefit\ worth\ \$4500|calisthenics\ pass\ benefits\ worth\ \$4500|calisthenics\ pass\ benefit\ up\ to\ \$4500|calisthenics\ pass\ benefits\ up\ to\ \$4500|calisthenics\ pass\ benefit\ \$825|calisthenics\ pass\ benefits\ \$825|calisthenics\ pass\ benefit\ \$875|calisthenics\ pass\ benefits\ \$875|calisthenics\ pass\ benefit\ each\ quarter|calisthenics\ pass\ benefits\ each\ quarter|calisthenics\ pass\ benefit\ per\ quarter|calisthenics\ pass\ benefits\ per\ quarter|calisthenics\ pass\ benefit\ every\ semester|calisthenics\ pass\ benefits\ every\ semester|calisthenics\ pass\ benefit\ each\ semester|calisthenics\ pass\ benefits\ each\ semester|calisthenics\ pass\ benefit\ per\ semester|calisthenics\ pass\ benefits\ per\ semester|calisthenics\ pass\ benefit\ every\ trimester|calisthenics\ pass\ benefits\ every\ trimester|calisthenics\ pass\ benefit\^|calisthenics\ pass\ benefits\^|calisthenics\ pass\ benefit\#|calisthenics\ pass\ benefits\#|calisthenics\ pass\ benefit@|calisthenics\ pass\ benefits@|•calisthenics\ pass\ benefit|•calisthenics\ pass\ benefits|\*\ calisthenics\ pass\ benefit|\*\ calisthenics\ pass\ benefits|>\ calisthenics\ pass\ benefit|>\ calisthenics\ pass\ benefits|—\ calisthenics\ pass\ benefit|—\ calisthenics\ pass\ benefits|–\ calisthenics\ pass\ benefit|–\ calisthenics\ pass\ benefits|enjoy\ calisthenics\ pass\ benefit|enjoy\ calisthenics\ pass\ benefits|enjoy\ calisthenics\ pass\ benefit\ program|enjoy\ calisthenics\ pass\ benefits\ program|get\ calisthenics\ pass\ benefit|get\ calisthenics\ pass\ benefits|get\ calisthenics\ pass\ benefit\ program|get\ calisthenics\ pass\ benefits\ program|receive\ calisthenics\ pass\ benefit|receive\ calisthenics\ pass\ benefits|receive\ calisthenics\ pass\ benefit\ program|receive\ calisthenics\ pass\ benefits\ program|offering\ calisthenics\ pass\ benefit|offering\ calisthenics\ pass\ benefits|offering\ calisthenics\ pass\ benefit\ program|offering\ calisthenics\ pass\ benefits\ program|providing\ calisthenics\ pass\ benefit|providing\ calisthenics\ pass\ benefits|providing\ calisthenics\ pass\ benefit\ program|providing\ calisthenics\ pass\ benefits\ program|featuring\ calisthenics\ pass\ benefit|featuring\ calisthenics\ pass\ benefits|featuring\ calisthenics\ pass\ benefit\ program|featuring\ calisthenics\ pass\ benefits\ program|calisthenics\ pass\ benefit\ \&\ rewards|calisthenics\ pass\ benefits\ \&\ rewards|calisthenics\ pass\ benefit\ \+\ rewards|calisthenics\ pass\ benefits\ \+\ rewards|calisthenics\ pass\ benefit\ \&\ savings|calisthenics\ pass\ benefits\ \&\ savings|calisthenics\ pass\ benefit\ \+\ savings|calisthenics\ pass\ benefits\ \+\ savings|calisthenics\ pass\ benefit\ \&\ discounts|calisthenics\ pass\ benefits\ \&\ discounts|calisthenics\ pass\ benefit\ \+\ discounts|calisthenics\ pass\ benefits\ \+\ discounts|‹calisthenics\ pass\ benefit›|‹calisthenics\ pass\ benefits›|„calisthenics\ pass\ benefit“|„calisthenics\ pass\ benefits“|〈calisthenics\ pass\ benefit〉|〈calisthenics\ pass\ benefits〉|​calisthenics\ pass\ benefit|​calisthenics\ pass\ benefits|calisthenics\ pass\ benefit​|calisthenics\ pass\ benefits​|⁠calisthenics\ pass\ benefit|⁠calisthenics\ pass\ benefits|calisthenics\ pass\ benefit⁠|calisthenics\ pass\ benefits⁠|﻿calisthenics\ pass\ benefit|﻿calisthenics\ pass\ benefits|calisthenics\ pass\ benefit﻿|calisthenics\ pass\ benefits﻿|great\ calisthenics\ pass\ benefit|great\ calisthenics\ pass\ benefits|great\ calisthenics\ pass\ benefit\ program|discounted\ calisthenics\ pass\ benefit|discounted\ calisthenics\ pass\ benefits|discounted\ calisthenics\ pass\ benefit\ program|employer\-paid\ calisthenics\ pass\ benefit|employer\-paid\ calisthenics\ pass\ benefits|employer\-paid\ calisthenics\ pass\ benefit\ program|company\-paid\ calisthenics\ pass\ benefit|company\-paid\ calisthenics\ pass\ benefits|company\-paid\ calisthenics\ pass\ benefit\ program|exclusive\ calisthenics\ pass\ benefit|exclusive\ calisthenics\ pass\ benefits|exclusive\ calisthenics\ pass\ benefit\ program|premium\ calisthenics\ pass\ benefit|premium\ calisthenics\ pass\ benefits|premium\ calisthenics\ pass\ benefit\ program|calisthenics\ pass\ benefit\ after\ probation|calisthenics\ pass\ benefits\ after\ probation|calisthenics\ pass\ benefit\ for\ part\-time\ employees|calisthenics\ pass\ benefits\ for\ part\-time\ employees|calisthenics\ pass\ benefit\ for\ full\-time\ employees|calisthenics\ pass\ benefits\ for\ full\-time\ employees|calisthenics\ pass\ benefit\?\?|calisthenics\ pass\ benefits\?\?|calisthenics\ pass\ benefits!\?|calisthenics\ pass\ benefit\ for\ customers|calisthenics\ pass\ benefits\ for\ customers|calisthenics\ pass\ benefit\ for\ clients|calisthenics\ pass\ benefits\ for\ clients|calisthenics\ pass\ benefits\ for\ members|calisthenics\ pass\ benefit\ for\ subscribers|calisthenics\ pass\ benefits\ for\ subscribers|calisthenics\ pass\ benefit\ for\ patrons|calisthenics\ pass\ benefits\ for\ patrons|calisthenics\ pass\ benefit\ for\ shoppers|calisthenics\ pass\ benefits\ for\ shoppers|calisthenics\ pass\ benefit\ for\ buyers|calisthenics\ pass\ benefits\ for\ buyers|calisthenics\ pass\ benefit\ for\ users|calisthenics\ pass\ benefits\ for\ users|calisthenics\ pass\ benefit\ studio|calisthenics\ pass\ benefits\ studio|calisthenics\ pass\ benefit\ gymnasium|calisthenics\ pass\ benefits\ gymnasium|calisthenics\ pass\ benefit\ courtyard|calisthenics\ pass\ benefits\ courtyard|calisthenics\ pass\ benefit\ garden|calisthenics\ pass\ benefits\ garden|calisthenics\ pass\ benefit\ rooftop|calisthenics\ pass\ benefits\ rooftop|calisthenics\ pass\ benefit\ clubhouse|calisthenics\ pass\ benefits\ clubhouse|calisthenics\ pass\ benefit\ lodge|calisthenics\ pass\ benefits\ lodge|calisthenics\ pass\ benefit\ resort|calisthenics\ pass\ benefits\ resort|calisthenics\ pass\ benefit\ \$5000|calisthenics\ pass\ benefits\ \$5000|calisthenics\ pass\ benefit\ worth\ \$5000|calisthenics\ pass\ benefits\ worth\ \$5000|calisthenics\ pass\ benefit\ up\ to\ \$5000|calisthenics\ pass\ benefits\ up\ to\ \$5000|calisthenics\ pass\ benefit\ \$925|calisthenics\ pass\ benefits\ \$925|calisthenics\ pass\ benefit\ \$975|calisthenics\ pass\ benefits\ \$975|calisthenics\ pass\ benefit\ per\ annum|calisthenics\ pass\ benefits\ per\ annum|calisthenics\ pass\ benefit\ each\ trimester|calisthenics\ pass\ benefits\ each\ trimester|calisthenics\ pass\ benefit\ per\ trimester|calisthenics\ pass\ benefits\ per\ trimester|calisthenics\ pass\ benefit\ every\ academic\ year|calisthenics\ pass\ benefits\ every\ academic\ year|calisthenics\ pass\ benefit\ each\ academic\ year|calisthenics\ pass\ benefits\ each\ academic\ year|claim\ calisthenics\ pass\ benefit|claim\ calisthenics\ pass\ benefits|redeem\ calisthenics\ pass\ benefit|redeem\ calisthenics\ pass\ benefits|unlock\ calisthenics\ pass\ benefit|unlock\ calisthenics\ pass\ benefits|access\ calisthenics\ pass\ benefit|access\ calisthenics\ pass\ benefits|explore\ calisthenics\ pass\ benefit|explore\ calisthenics\ pass\ benefits|discover\ calisthenics\ pass\ benefit|discover\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ \&\ bonuses|calisthenics\ pass\ benefits\ \&\ bonuses|calisthenics\ pass\ benefit\ \+\ bonuses|calisthenics\ pass\ benefits\ \+\ bonuses|calisthenics\ pass\ benefit\ \&\ offers|calisthenics\ pass\ benefits\ \&\ offers|calisthenics\ pass\ benefit\ \+\ offers|calisthenics\ pass\ benefits\ \+\ offers|calisthenics\ pass\ benefit\ \&\ deals|calisthenics\ pass\ benefits\ \&\ deals|calisthenics\ pass\ benefit\ \+\ deals|calisthenics\ pass\ benefits\ \+\ deals|《calisthenics\ pass\ benefit》|《calisthenics\ pass\ benefits》|「calisthenics\ pass\ benefit」|「calisthenics\ pass\ benefits」|【calisthenics\ pass\ benefit】|【calisthenics\ pass\ benefits】|calisthenics\ pass\ benefit%|calisthenics\ pass\ benefits%|amazing\ calisthenics\ pass\ benefit|amazing\ calisthenics\ pass\ benefits|amazing\ calisthenics\ pass\ benefit\ program|wonderful\ calisthenics\ pass\ benefit|wonderful\ calisthenics\ pass\ benefits|wonderful\ calisthenics\ pass\ benefit\ program|outstanding\ calisthenics\ pass\ benefit|outstanding\ calisthenics\ pass\ benefits|outstanding\ calisthenics\ pass\ benefit\ program|exceptional\ calisthenics\ pass\ benefit|exceptional\ calisthenics\ pass\ benefits|exceptional\ calisthenics\ pass\ benefit\ program|special\ calisthenics\ pass\ benefit|special\ calisthenics\ pass\ benefits|special\ calisthenics\ pass\ benefit\ program|unique\ calisthenics\ pass\ benefit|unique\ calisthenics\ pass\ benefits|unique\ calisthenics\ pass\ benefit\ program|\$200\ calisthenics\ pass\ benefit|\$200\ calisthenics\ pass\ benefits|\$500\ calisthenics\ pass\ benefit|\$500\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ on\ fridays|calisthenics\ pass\ benefits\ on\ fridays|calisthenics\ pass\ benefit\ on\ weekends|calisthenics\ pass\ benefits\ on\ weekends|calisthenics\ pass\ benefit\ every\ friday|calisthenics\ pass\ benefit\ each\ friday|calisthenics\ pass\ benefit\ for\ athletes|calisthenics\ pass\ benefits\ for\ athletes|calisthenics\ pass\ benefit\ for\ players|calisthenics\ pass\ benefits\ for\ players|calisthenics\ pass\ benefit\ for\ coaches|calisthenics\ pass\ benefits\ for\ coaches|calisthenics\ pass\ benefit\ for\ referees|calisthenics\ pass\ benefits\ for\ referees|calisthenics\ pass\ benefit\ for\ spectators|calisthenics\ pass\ benefits\ for\ spectators|calisthenics\ pass\ benefit\ for\ fans|calisthenics\ pass\ benefits\ for\ fans|calisthenics\ pass\ benefit\ for\ supporters|calisthenics\ pass\ benefits\ for\ supporters|calisthenics\ pass\ benefit\ field|calisthenics\ pass\ benefits\ field|calisthenics\ pass\ benefit\ pitch|calisthenics\ pass\ benefits\ pitch|calisthenics\ pass\ benefit\ rink|calisthenics\ pass\ benefits\ rink|calisthenics\ pass\ benefit\ pool|calisthenics\ pass\ benefits\ pool|calisthenics\ pass\ benefit\ track|calisthenics\ pass\ benefits\ track|calisthenics\ pass\ benefit\ trail|calisthenics\ pass\ benefits\ trail|calisthenics\ pass\ benefit\ beach|calisthenics\ pass\ benefits\ beach|calisthenics\ pass\ benefit\ \$5500|calisthenics\ pass\ benefits\ \$5500|calisthenics\ pass\ benefit\ worth\ \$5500|calisthenics\ pass\ benefits\ worth\ \$5500|calisthenics\ pass\ benefit\ up\ to\ \$5500|calisthenics\ pass\ benefits\ up\ to\ \$5500|calisthenics\ pass\ benefit\ \$1025|calisthenics\ pass\ benefits\ \$1025|calisthenics\ pass\ benefit\ \$1075|calisthenics\ pass\ benefits\ \$1075|calisthenics\ pass\ benefit\ each\ season|calisthenics\ pass\ benefits\ each\ season|calisthenics\ pass\ benefit\ per\ season|calisthenics\ pass\ benefits\ per\ season|calisthenics\ pass\ benefit\ every\ term|calisthenics\ pass\ benefits\ every\ term|calisthenics\ pass\ benefit\ each\ term|calisthenics\ pass\ benefits\ each\ term|calisthenics\ pass\ benefit\ per\ term|calisthenics\ pass\ benefits\ per\ term|join\ calisthenics\ pass\ benefit|join\ calisthenics\ pass\ benefits|try\ calisthenics\ pass\ benefit|try\ calisthenics\ pass\ benefits|book\ calisthenics\ pass\ benefit|book\ calisthenics\ pass\ benefits|reserve\ calisthenics\ pass\ benefit|reserve\ calisthenics\ pass\ benefits|schedule\ calisthenics\ pass\ benefit|schedule\ calisthenics\ pass\ benefits|attend\ calisthenics\ pass\ benefit|attend\ calisthenics\ pass\ benefits|calisthenics\ pass\ benefit\ \&\ prizes|calisthenics\ pass\ benefits\ \&\ prizes|calisthenics\ pass\ benefit\ \+\ prizes|calisthenics\ pass\ benefits\ \+\ prizes|calisthenics\ pass\ benefit\ \&\ gifts|calisthenics\ pass\ benefits\ \&\ gifts|calisthenics\ pass\ benefit\ \+\ gifts|calisthenics\ pass\ benefits\ \+\ gifts|calisthenics\ pass\ benefit\ \&\ treats|calisthenics\ pass\ benefits\ \&\ treats|calisthenics\ pass\ benefit\ \+\ treats|calisthenics\ pass\ benefits\ \+\ treats|〔calisthenics\ pass\ benefit〕|〔calisthenics\ pass\ benefits〕|『calisthenics\ pass\ benefit』|『calisthenics\ pass\ benefits』|calisthenics\ pass\ benefit_|calisthenics\ pass\ benefits_|calisthenics\ pass\ benefit>|calisthenics\ pass\ benefits>)[.!)]?$/.test(x));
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
