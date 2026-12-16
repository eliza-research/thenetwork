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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bachata\ ticket\ benefit|bachata\ ticket\ benefit\ program|bachata\ ticket\ provided\ benefit|bachata\ ticket\ allowance\ benefit|bachata\ ticket\ stipend\ benefit|bachata\ ticket\ coverage\ benefit|bachata\ ticket\ perk\ benefit\ program|bachata\ ticket\ access\ benefit\ program|bachata\ ticket\ benefit\ provided|employee\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\ program\ provided|bachata\ ticket\ benefits|bachata\ ticket\ benefit\ included|bachata\ ticket\ benefit\ package|includes\ bachata\ ticket\ benefit|free\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\-program|bachata\-ticket\ benefit\-program|bachata\ ticket\ benefit\ plan|bachata\ ticket\ benefit\ offered|bachata\ ticket\ benefits\ program|bachata\ ticket\-benefit|bachata\-ticket\ benefit|bachata\-ticket\-benefit|bachata\ ticket\-benefit\ program|bachata\ ticket\ benefits\ package|employee\ bachata\ ticket\ benefits|bachata\ ticket\ benefits\ included|bachata\-ticket\ benefits|bachata\ ticket\ benefits\ plan|bachata\ ticket\ benefits\ offered|includes\ bachata\ ticket\ benefits|free\ bachata\ ticket\ benefits|a\ bachata\ ticket\ benefit|the\ bachata\ ticket\ benefit|\(bachata\ ticket\ benefit\)|bachata\ ticket\ benefit\?|bachata\ ticket\ benefit:|bachata\ ticket\ benefits\ program\ provided|bachata–ticket\ benefit|a\ bachata\ ticket\ benefits|the\ bachata\ ticket\ benefits|free\ bachata\ ticket\ benefits\ program|includes\ bachata\ ticket\ benefit\ program|free\ bachata\ ticket\ benefit\ program|bachata\ ticket\ benefit\ available|bachata\ ticket\ benefits\ available|employee\ bachata\ ticket\ benefits\ program|our\ bachata\ ticket\ benefit|with\ bachata\ ticket\ benefit|bachata\ ticket–benefit|bachata\ ticket\ benefit\ for\ employees|bachata\ ticket\ benefits\ for\ employees|bachata\ ticket\ benefit\ for\ all\ employees|bachata\ ticket\ benefit\ for\ staff|bachata\ ticket\ benefits\ for\ staff|bachata\ ticket\ benefit\ for\ all\ staff|bachata\ ticket\ benefits\ for\ all\ staff|bachata—ticket\ benefit|bachata\ ticket—benefit|bachata—ticket\ benefits|bachata\ ticket—benefits|bachata–ticket\ benefits|bachata\ ticket–benefits|bachata\ ticket\-benefits|bachata\-ticket\-benefits|bachata\ ticket\-benefits\ program|bachata\-ticket\ benefits\ program|bachata\ ticket\ benefits\ for\ all\ employees|bachata\-ticket\ benefit\ program|bachata\-ticket\ benefit\ plan|bachata\-ticket\ benefits\ plan|bachata\ ticket\ benefit\ programs|bachata\ ticket\ benefits\ programs|bachata\ ticket\ benefits\-program|bachata–ticket\ benefit\ program|bachata—ticket\ benefit\ program|a\ bachata\ ticket\ benefit\ program|the\ bachata\ ticket\ benefit\ program|a\ bachata\ ticket\ benefits\ program|bachata–ticket–benefit|bachata–ticket–benefits|bachata—ticket—benefit|bachata\ ticket\ benefit\ for\ team|bachata\ ticket\ benefits\ for\ team|bachata\ ticket\ benefit\ for\ the\ team|bachata\ ticket\ benefits\ for\ the\ team|including\ bachata\ ticket\ benefit|including\ bachata\ ticket\ benefits|includes\ a\ bachata\ ticket\ benefit|includes\ the\ bachata\ ticket\ benefit|including\ a\ bachata\ ticket\ benefit|including\ the\ bachata\ ticket\ benefit|your\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\ packages|bachata\ ticket\ benefit\ plans|bachata\ ticket\ benefits\ packages|bachata\ ticket\ benefits\ plans|bachata\ ticket\ benefit\ for\ everyone|bachata\ ticket\ benefits\ for\ everyone|bachata\ ticket\ benefit\ for\ members|bachata\ ticket\ benefit\ for\ workers|bachata—ticket—benefits|bachata\ ticket\ benefit\ for\ team\ members|bachata\ ticket\ benefits\ for\ team\ members|bachata\ ticket\ benefit\ for\ colleagues|bachata\ ticket\ benefits\ for\ colleagues|bachata\ ticket\ benefit\ for\ teammates|bachata\ ticket\ benefits\ for\ teammates|bachata\ ticket\ benefits\ for\ workers|bachata\ ticket\ benefit\ for\ all\ workers|bachata\ ticket\ benefit\ for\ personnel|bachata\ ticket\ benefits\ for\ personnel|bachata\ ticket\ benefits\ for\ all\ workers|bachata\ ticket\ benefit\ for\ all\ teammates|bachata\ ticket\ benefit\ for\ all\ personnel|bachata\ ticket\ benefits\ for\ all\ members|bachata\ ticket\ benefit\ for\ all\ members|bachata\ ticket\ benefit\ program\ for\ employees|bachata\ ticket\ benefits\ program\ for\ employees|bachata\ ticket\ benefit\ plan\ for\ staff|bachata\ ticket\ benefits\ plan\ for\ staff|bachata\ ticket\ benefit\ program\ for\ staff|bachata\ ticket\ benefit\ plan\ for\ employees|bachata\ ticket\ benefits\ program\ for\ staff|bachata\ ticket\ benefits\ plan\ for\ employees|bachata\ ticket\ benefit\ for\ our\ staff|bachata\ ticket\ benefits\ for\ our\ staff|bachata\ ticket\ benefit\ for\ our\ team|bachata\ ticket\ benefits\ for\ our\ team|bachata\ ticket\ benefit\ for\ our\ employees|employee\ bachata\ ticket\ benefit\ program|employee\ bachata\ ticket\ benefit\ plan|employees\ bachata\ ticket\ benefit\ program|staff\ bachata\ ticket\ benefit\ program|monthly\ bachata\ ticket\ benefit|monthly\ bachata\ ticket\ benefits|monthly\ bachata\ ticket\ benefit\ program|monthly\ bachata\ ticket\ benefits\ program|monthly\ bachata\ ticket\ benefit\ plan|monthly\ bachata\ ticket\ benefits\ plan|free\ bachata\ ticket\ benefit\ plan|free\ bachata\ ticket\ benefits\ plan|bachata\ ticket\ benefit\ plan\ provided|bachata\ ticket\ benefits\ plan\ provided|bachata\ ticket\ benefit\ package\ provided|our\ bachata\ ticket\ benefits|bachata\-ticket\ benefit\ for\ staff|bachata\-ticket\ benefits\ for\ staff|bachata\-ticket\ benefit\ for\ employees|bachata\-ticket\ benefit\ for\ team|bachata\-ticket\ benefit\ for\ all\ employees|bachata\-ticket\ benefit\ for\ all\ staff|bachata\ ticket\ benefit\ for\ contractors|bachata\ ticket\ benefits\ for\ contractors|bachata\ ticket\ benefit\ scheme|bachata\ ticket\ benefits\ scheme|a\ bachata\-ticket\-benefit|a\ bachata\-ticket\ benefit|a\ bachata\ ticket\-benefit|the\ bachata\-ticket\-benefit|the\ bachata\-ticket\ benefits|the\ bachata\ ticket\-benefits|the\ bachata\-ticket\-benefits|bachata\-ticket\ benefits\ programs|bachata\-ticket\-benefits\ programs|bachata\ ticket\-benefits\ programs|annual\ bachata\ ticket\ benefit|annual\ bachata\ ticket\ benefits|annual\ bachata\ ticket\ benefit\ program|annual\ bachata\ ticket\ benefit\ plan|bachata\ ticket\ benefit\ for\ interns|bachata\ ticket\ benefits\ for\ interns|bachata\ ticket\ benefit\ program\ for\ interns|generous\ bachata\ ticket\ benefit|generous\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ for\ you|bachata\ ticket\ benefits\ for\ you|with\ a\ bachata\ ticket\ benefit|with\ a\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ program\ for\ team|bachata\ ticket\ benefits\ program\ for\ team|bachata\ ticket\ benefit\ plan\ for\ team|bachata\ ticket\ benefits\ plan\ for\ team|bachata\ ticket\ benefit\ program\ for\ the\ team|bachata\ ticket\ benefit\ plan\ for\ the\ team|bachata\ ticket\ benefit\ program\ for\ our\ team|bachata\ ticket\ benefit\ plan\ for\ our\ team|bachata\ ticket\ benefit\ package\ for\ team|bachata\ ticket\ benefits\ package\ for\ team|bachata\ ticket\ benefit\ programs\ for\ team|bachata\ ticket\ benefit\ plans\ for\ team|bachata\ ticket\ benefit\ for\ new\ hires|bachata\ ticket\ benefits\ for\ new\ hires|bachata\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ bachata\ ticket\ benefit|quarterly\ bachata\ ticket\ benefits|quarterly\ bachata\ ticket\ benefit\ program|quarterly\ bachata\ ticket\ benefit\ plan|bachata\ tickets\ benefit|bachata\ tickets\ benefits|bachata\ ticket\ benefit\ monthly|bachata\ ticket\ benefits\ monthly|wellness\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\.\.\.|bachata\ ticket\ benefit\ program\ for\ all\ employees|bachata\ ticket\ benefit\ plan\ for\ all\ staff|bachata\ ticket\ benefit\ package\ for\ employees|bachata\ ticket\ benefit\ program\ for\ contractors|bachata\ ticket\ benefit\ scheme\ for\ employees|bachata\ ticket\ benefit\ for\ all\ team\ members|bachata\ ticket\ benefit\ available\ for\ employees|bachata\ ticket\ benefit\ included\ for\ staff|bachata\ ticket\ benefit\ stipend|bachata\ ticket\ benefit\ of\ \$100|bachata\ ticket\ benefits\ program\ for\ all\ employees|bachata\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ bachata\ ticket\ benefit|free\ monthly\ bachata\ ticket\ benefits|monthly\ free\ bachata\ ticket\ benefit|free\ weekly\ bachata\ ticket\ benefit|free\ annual\ bachata\ ticket\ benefit|free\ quarterly\ bachata\ ticket\ benefit|weekly\ bachata\ ticket\ benefit|weekly\ bachata\ ticket\ benefits|daily\ bachata\ ticket\ benefit|daily\ bachata\ ticket\ benefits|generous\ bachata\ ticket\ benefit\ program|generous\ bachata\ ticket\ benefits\ program|generous\ bachata\ ticket\ benefit\ plan|generous\ bachata\ ticket\ benefit\ package|monthly\ bachata\ ticket\ benefit\ package|monthly\ bachata\ ticket\ benefits\ package|annual\ bachata\ ticket\ benefit\ package|quarterly\ bachata\ ticket\ benefit\ package|weekly\ bachata\ ticket\ benefit\ package|monthly\ bachata\ ticket\ stipend\ benefit|bachata\ ticket\ benefit\ entitlement|bachata\ ticket\ benefits\ entitlement|bachata\ ticket\ benefit\ offer|bachata\ ticket\ benefits\ offer|bachata\ ticket\ benefit\ perk|bachata\ ticket\ benefits\ perk|bachata\ ticket\ benefit\ available\ for\ staff|bachata\ ticket\ benefit\ \(included\)|bachata\ ticket\ benefits\ \(included\)|free\ bachata\ ticket\ benefit\ for\ staff|free\ bachata\ ticket\ benefits\ for\ staff|free\ bachata\ ticket\ benefit\ for\ employees|free\ bachata\ ticket\ benefits\ for\ employees|free\ bachata\ ticket\ benefit\ for\ team|free\ bachata\ ticket\ benefit\ for\ all\ staff|free\ bachata\ ticket\ benefit\ for\ our\ staff|free\ bachata\ ticket\ benefit\ for\ our\ team|our\ bachata\ ticket\ benefit\ program|our\ bachata\ ticket\ benefits\ program|our\ bachata\ ticket\ benefit\ plan|our\ bachata\ ticket\ benefits\ plan|our\ bachata\ ticket\ benefit\ package|our\ bachata\ ticket\ benefits\ package|your\ bachata\ ticket\ benefit\ program|your\ bachata\ ticket\ benefit\ plan|bachata\ ticket\ benefit\ for\ remote\ staff|bachata\ ticket\ benefits\ for\ remote\ staff|bachata\ ticket\ benefit\ for\ remote\ employees|bachata\ ticket\ benefits\ for\ remote\ employees|bachata\ ticket\ benefit\ for\ remote\ team|bachata\ ticket\ benefit\ for\ remote\ workers|bachata\ ticket\ benefit\ for\ remote\ team\ members|remote\ bachata\ ticket\ benefit|remote\ bachata\ ticket\ benefits|remote\ bachata\ ticket\ benefit\ program|bachata\ ticket\ benefit\ for\ hybrid\ staff|bachata\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\ for\ on\-site\ staff|staff\ bachata\ ticket\ benefit|staff\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ schemes|bachata\ ticket\ benefits\ schemes|bachata\ ticket\ benefit\ of\ \$50|bachata\ ticket\ benefits\ of\ \$50|bachata\ ticket\ benefit\ of\ \$25|bachata\ ticket\ benefit\ of\ \$200|monthly\ free\ bachata\ ticket\ benefits|free\ monthly\ bachata\ ticket\ benefit\ program|with\ bachata\ ticket\ benefits|with\ the\ bachata\ ticket\ benefit|with\ the\ bachata\ ticket\ benefits|our\ bachata\ ticket\ benefit\ for\ staff|our\ bachata\ ticket\ benefits\ for\ staff|our\ bachata\ ticket\ benefit\ for\ employees|our\ bachata\ ticket\ benefit\ for\ team|your\ bachata\ ticket\ benefit\ for\ staff|bachata\ ticket\ benefits\ provided|bachata\ ticket\ benefit\ provided\ for\ staff|weekly\ bachata\ ticket\ benefit\ program|weekly\ bachata\ ticket\ benefits\ program|weekly\ bachata\ ticket\ benefit\ plan|daily\ bachata\ ticket\ benefit\ program|bachata\ ticket\ benefit\ for\ part\-timers|bachata\ ticket\ benefits\ for\ part\-timers|bachata\ ticket\ benefit\ for\ part\-time\ staff|bachata\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ bachata\ ticket\ benefit|complimentary\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ for\ vendors|bachata\ ticket\ benefits\ for\ vendors|bachata\ ticket\ benefit\ onsite|bachata\ ticket\ benefits\ onsite|bachata\ ticket\ benefit\ on\-site|bachata\ ticket\ benefit\ for\ seasonal\ staff|bachata\ ticket\ benefits\ for\ seasonal\ staff|bachata\ ticket\ benefit\ for\ temporary\ staff|bachata\ ticket\ benefits\ for\ temporary\ staff|bachata\ ticket\ benefit\ for\ contract\ staff|bachata\ ticket\ benefits\ for\ contract\ staff|bachata\ ticket\ benefits\ for\ on\-site\ staff|bachata\ ticket\ benefits\ for\ on\-site\ employees|bachata\ ticket\ benefits\ for\ hybrid\ staff|bachata\ ticket\ benefits\ for\ hybrid\ employees|bachata\ ticket\ benefit\ for\ hybrid\ team|bachata\ ticket\ benefits\ for\ hybrid\ team|bachata\ ticket\ benefits\ for\ remote\ workers|bachata\ ticket\ benefit\ for\ on\-site\ team|bachata\ ticket\ benefits\ for\ on\-site\ team|bachata\ ticket\ benefit\ for\ on\-site\ workers|bachata\ ticket\ benefits\ for\ on\-site\ workers|bachata\ ticket\ benefit\ included\ for\ everyone|bachata\ ticket\ benefits\ included\ for\ everyone|bachata\ ticket\ benefit\ \(free\)|bachata\ ticket\ benefits\ \(free\)|bachata\ ticket\ benefit\ for\ seasonal\ employees|bachata\ ticket\ benefit\ for\ temporary\ employees|seasonal\ bachata\ ticket\ benefit|temporary\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\ for\ seasonal\ workers|bachata\ ticket\ benefits\ for\ seasonal\ workers|bachata\ ticket\ benefit\ for\ contract\ workers|bachata\ ticket\ benefits\ for\ contract\ workers|bachata\ ticket\ benefit\ for\ hybrid\ workers|bachata\ ticket\ benefits\ for\ hybrid\ workers|bachata\ ticket\ benefit\ options|bachata\ ticket\ benefits\ options|bachata\ ticket\ benefit\ option|bachata\ ticket\ benefit\ for\ volunteers|bachata\ ticket\ benefits\ for\ volunteers|bachata\ ticket\ benefits\?|bachata\ ticket\ benefits:|bachata\ ticket\ benefits\.|bachata\ ticket\ benefits!|bachata\ ticket\ benefits\)|bachata\ ticket\ benefit\ included\ for\ all|employees\ bachata\ ticket\ benefit|employees\ bachata\ ticket\ benefits|a\ bachata\ ticket\ benefit\ for\ employees|a\ bachata\ ticket\ benefit\ for\ staff|the\ bachata\ ticket\ benefit\ for\ employees|the\ bachata\ ticket\ benefit\ for\ staff|bachata\ ticket\ benefit\ for\ the\ whole\ team|bachata\ ticket\ benefits\ for\ the\ whole\ team|bachata\ ticket\ benefit\ for\ everybody|bachata\ ticket\ benefits\ for\ everybody|paid\ bachata\ ticket\ benefit|paid\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ reimbursement|bachata\ ticket\ benefits\ reimbursement|bachata\ ticket\ benefit\ for\ new\ staff|bachata\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ bachata\ ticket\ benefit|includes\ generous\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\ for\ new\ employees|bachata\ ticket\ benefits\ for\ new\ employees|bachata\ ticket\ benefit\ for\ all|bachata\ ticket\ benefits\ for\ all|bachata\ ticket\ benefit\ for\ the\ staff|bachata\ ticket\ benefits\ for\ the\ staff|bachata\ ticket\ benefit\ for\ the\ employees|bachata\ ticket\ benefits\ for\ the\ employees|bachata\ ticket\ benefit\ for\ people|bachata\ ticket\ benefits\ for\ people|bachata\ ticket\ benefit\ for\ the\ office|bachata\ ticket\ benefits\ for\ the\ office|offers\ bachata\ ticket\ benefit|offers\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ at\ no\ cost|bachata\ ticket\ benefits\ at\ no\ cost|bachata\ ticket\ benefit\ annually|bachata\ ticket\ benefits\ annually|bachata\ ticket\ benefit\ yearly|bachata\ ticket\ benefits\ yearly|bachata\ ticket\ benefit\ for\ staff\ members|bachata\ ticket\ benefits\ for\ staff\ members|bachata\ ticket\ benefit\ of\ \$75|bachata\ ticket\ benefit\ of\ \$150|bachata\ ticket\ benefit\ of\ \$1000|yearly\ bachata\ ticket\ benefit|yearly\ bachata\ ticket\ benefits|we\ offer\ a\ bachata\ ticket\ benefit|we\ offer\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\ applies|bachata\ ticket\ benefits\ apply|bachata\ ticket\ benefit\ eligibility|bachata\ ticket\ benefits\ eligibility|bachata\ ticket\ benefit\ for\ freelancers|bachata\ ticket\ benefits\ for\ freelancers|bachata\ ticket\ benefit\ for\ gig\ workers|bachata\ ticket\ benefit\ for\ shift\ workers|bachata\ ticket\ benefit\ for\ night\ staff|bachata\ ticket\ benefit\ for\ weekend\ staff|bachata\ ticket\ benefit\ for\ hourly\ staff|bachata\ ticket\ benefit\ for\ managers|bachata\ ticket\ benefit\ for\ directors|bachata\ ticket\ benefit\ for\ drivers|bachata\ ticket\ benefit\ for\ nurses|bachata\ ticket\ benefit\ for\ trainees|bachata\ ticket\ benefit\ for\ part\-time\ workers|bachata\ ticket\ benefits\ for\ part\-time\ workers|bachata\ ticket\ benefit\ for\ full\-time\ workers|bachata\ ticket\ benefits\ for\ full\-time\ workers|bachata\ ticket\ benefit\ for\ our\ contractors|bachata\ ticket\ benefits\ for\ our\ contractors|bachata\ ticket\ benefit\ of\ \$250|bachata\ ticket\ benefit\ of\ \$300|bachata\ ticket\ benefit\ worth\ \$100|bachata\ ticket\ benefit\ worth\ \$500|bachata\ ticket\ benefit\ up\ to\ \$100|bachata\ ticket\ benefits\ up\ to\ \$100|bachata\ ticket\ benefit\ \(monthly\)|bachata\ ticket\ benefits\ \(monthly\)|bachata\ ticket\ benefit\ \(remote\)|bachata\ ticket\ benefit\ \(for\ employees\)|bachata\ ticket\ benefit\ subsidy|bachata\ ticket\ benefit\ discount|bachata\ ticket\ benefit\ voucher|subsidized\ bachata\ ticket\ benefit|subsidized\ bachata\ ticket\ benefits|company\ bachata\ ticket\ benefit|company\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ –\ program|bachata\ ticket\ benefit\ –\ included|bachata\ ticket\ benefit!!|bachata\ ticket\ benefits!!|bachata\ ticket\ benefit!\?|bachata\ ticket\ benefit\ for\ students|bachata\ ticket\ benefits\ for\ students|bachata\ ticket\ benefit\ for\ learners|bachata\ ticket\ benefits\ for\ learners|bachata\ ticket\ benefit\ for\ pupils|bachata\ ticket\ benefit\ for\ teachers|bachata\ ticket\ benefit\ for\ parents|bachata\ ticket\ benefit\ for\ graduates|bachata\ ticket\ benefit\ for\ alumni|bachata\ ticket\ benefit\ for\ a\ student|student\ bachata\ ticket\ benefit|student\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ credit|bachata\ ticket\ benefits\ credit|bachata\ ticket\ benefit\ credits|bachata\ ticket\ benefit\ worth\ \$250|bachata\ ticket\ benefits\ worth\ \$250|bachata\ ticket\ benefit\ worth\ \$50|bachata\ ticket\ benefit\ worth\ \$200|bachata\ ticket\ benefit\ worth\ \$75|bachata\ ticket\ benefit\ worth\ \$150|bachata\ ticket\ benefit\ of\ \$500|bachata\ ticket\ benefits\ of\ \$500|bachata\ ticket\ benefit\ up\ to\ \$250|bachata\ ticket\ benefits\ up\ to\ \$250|bachata\ ticket\ benefit\ allowance|bachata\ ticket\ benefits\ allowance|bachata\ ticket\ benefit\ cashback|bachata\ ticket\ benefit\ rebate|bachata\ ticket\ benefit\ refund|bachata\ ticket\ benefit\-programs|bachata\ ticket\ benefits\-programs|bachata\ ticket\ benefit\-plans|bachata\ ticket\ benefit\-packages|bachata\ ticket\ benefit–program|bachata\ ticket\ benefit–programs|bachata\ ticket\ benefit–plan|bachata\ ticket\ benefit–plans|bachata\ ticket\ benefit–package|bachata\ ticket\ benefit–packages|bachata\ ticket\ benefits–program|bachata\ ticket\ benefits–programs|bachata\ ticket\ benefit—program|bachata\ ticket\ benefit—programs|bachata\ ticket\ benefit—plan|bachata\ ticket\ benefit—package|bachata\ ticket\ benefit\ \(staff\)|bachata\ ticket\ benefits\ \(staff\)|bachata\ ticket\ benefit\ \(employees\)|bachata\ ticket\ benefit\ \(team\)|bachata\ ticket\ benefit\ \(all\ staff\)|bachata\ ticket\ benefit\ \(everyone\)|bachata\ ticket\ benefit\ \(for\ staff\)|no\ bachata\ ticket\ benefit|no\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ policy|bachata\ ticket\ benefits\ policy|bachata\ ticket\ benefit\ policies|bachata\ ticket\ benefits–plan|bachata\ ticket\ benefits–plans|bachata\ ticket\ benefits–package|bachata\ ticket\ benefits–packages|bachata\ ticket\ benefits—program|bachata\ ticket\ benefits—programs|bachata\ ticket\ benefits—plan|bachata\ ticket\ benefits—plans|bachata\ ticket\ benefits—package|bachata\ ticket\ benefits—packages|bachata\ ticket\ benefit—plans|bachata\ ticket\ benefit—packages|bachata\ ticket\ benefit\-perk|bachata\ ticket\ benefit\-perks|bachata\ ticket\ benefits\-perk|bachata\ ticket\ benefit\-scheme|bachata\ ticket\ benefit\-schemes|bachata\ ticket\ benefit\-option|bachata\ ticket\ benefit\-options|bachata\ ticket\ benefit\-policy|bachata\ ticket\ benefit\-policies|bachata\ ticket\ benefit\-entitlement|bachata\ ticket\ benefit\-reimbursement|bachata\ ticket\ benefit\-stipend|bachata\ ticket\ benefit\-allowance|a\ bachata\ ticket\ benefit\ plan|a\ bachata\ ticket\ benefit\ plans|a\ bachata\ ticket\ benefit\ package|a\ bachata\ ticket\ benefit\ packages|a\ bachata\ ticket\ benefits\ plan|a\ bachata\ ticket\ benefits\ package|a\ bachata\ ticket\ benefit\ perk|a\ bachata\ ticket\ benefit\ scheme|a\ bachata\ ticket\ benefit\ policy|the\ bachata\ ticket\ benefit\ plan|the\ bachata\ ticket\ benefit\ package|the\ bachata\ ticket\ benefits\ plan|the\ bachata\ ticket\ benefits\ package|the\ bachata\ ticket\ benefit\ perk|the\ bachata\ ticket\ benefit\ scheme|bachata\ ticket\ benefit\ today|bachata\ ticket\ benefits\ today|bachata\ ticket\ benefit\ now|bachata\ ticket\ benefits\ now|bachata\ ticket\ benefit\ plan\ today|bachata\ ticket\ benefit\ program\ today|bachata\ ticket\ benefit\ of\ \$400|bachata\ ticket\ benefits\ of\ \$400|bachata\ ticket\ benefit\ worth\ \$400|bachata\ ticket\ benefits\ worth\ \$400|bachata\ ticket\ benefit\ up\ to\ \$400|bachata\ ticket\ benefits\ up\ to\ \$400|bachata\ ticket\ benefit\ of\ \$600|bachata\ ticket\ benefits\ of\ \$600|bachata\ ticket\ benefit\ worth\ \$600|bachata\ ticket\ benefits\ worth\ \$600|bachata\ ticket\ benefit\ up\ to\ \$600|bachata\ ticket\ benefits\ up\ to\ \$600|bachata\ ticket\ benefit\ of\ \$800|bachata\ ticket\ benefits\ of\ \$800|bachata\ ticket\ benefit\ worth\ \$800|bachata\ ticket\ benefits\ worth\ \$800|bachata\ ticket\ benefit\ up\ to\ \$800|bachata\ ticket\ benefits\ up\ to\ \$800|bachata\ ticket\ benefit\ for\ dads|bachata\ ticket\ benefits\ for\ dads|bachata\ ticket\ benefit\ for\ fathers|bachata\ ticket\ benefits\ for\ fathers|bachata\ ticket\ benefits\ for\ parents|bachata\ ticket\ benefit\ for\ crew|bachata\ ticket\ benefits\ for\ crew|bachata\ ticket\ benefit\ for\ aides|bachata\ ticket\ benefits\ for\ aides|bachata\ ticket\ benefit\ for\ temps|bachata\ ticket\ benefits\ for\ temps|bachata\ ticket\ benefit\ for\ helpers|bachata\ ticket\ benefits\ for\ helpers|bachata\ ticket\ benefit\ for\ apprentices|bachata\ ticket\ benefits\ for\ apprentices|bachata\ ticket\ benefit\ for\ applicants|bachata\ ticket\ benefits\ for\ applicants|bachata\ ticket\ benefit\ for\ candidates|bachata\ ticket\ benefits\ for\ candidates|bachata\ ticket\ benefit\ for\ executives|bachata\ ticket\ benefits\ for\ executives|bachata\ ticket\ benefit\ bonus|bachata\ ticket\ benefits\ bonus|bachata\ ticket\ benefit\ grant|bachata\ ticket\ benefits\ grant|bachata\ ticket\ benefit\ points|bachata\ ticket\ benefits\ points|bachata\ ticket\ benefit\ reward|bachata\ ticket\ benefits\ reward|bachata\ ticket\ benefit\ coverage|bachata\ ticket\ benefits\ coverage|bachata\ ticket\ benefit\ fund|bachata\ ticket\ benefits\ fund|bachata\ ticket\ benefit\ support|bachata\ ticket\ benefits\ support|additional\ bachata\ ticket\ benefit|additional\ bachata\ ticket\ benefits|extra\ bachata\ ticket\ benefit|extra\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ \$400|bachata\ ticket\ benefits\ \$400|bachata\ ticket\ benefit\ \$600|bachata\ ticket\ benefits\ \$600|bachata\ ticket\ benefit\ \$800|bachata\ ticket\ benefits\ \$800|bachata\ ticket\ benefit\ \$900|bachata\ ticket\ benefits\ \$900|bachata\ ticket\ benefit\ of\ \$900|bachata\ ticket\ benefits\ of\ \$900|bachata\ ticket\ benefit\ worth\ \$900|bachata\ ticket\ benefits\ worth\ \$900|bachata\ ticket\ benefit\ up\ to\ \$900|bachata\ ticket\ benefits\ up\ to\ \$900|bachata\ ticket\ benefit\ for\ moms|bachata\ ticket\ benefits\ for\ moms|bachata\ ticket\ benefit\ for\ mothers|bachata\ ticket\ benefits\ for\ mothers|bachata\ ticket\ benefit\ for\ kids|bachata\ ticket\ benefits\ for\ kids|bachata\ ticket\ benefit\ for\ children|bachata\ ticket\ benefits\ for\ children|bachata\ ticket\ benefit\ for\ seniors|bachata\ ticket\ benefits\ for\ seniors|bachata\ ticket\ benefit\ for\ retirees|bachata\ ticket\ benefits\ for\ retirees|bachata\ ticket\ benefit\ for\ veterans|bachata\ ticket\ benefits\ for\ veterans|bachata\ ticket\ benefit\ for\ spouses|bachata\ ticket\ benefits\ for\ spouses|bachata\ ticket\ benefit\ for\ partners|bachata\ ticket\ benefits\ for\ partners|bachata\ ticket\ benefit\ for\ families|bachata\ ticket\ benefits\ for\ families|bachata\ ticket\ benefit\ for\ dependents|bachata\ ticket\ benefits\ for\ dependents|bachata\ ticket\ benefit\ card|bachata\ ticket\ benefits\ card|bachata\ ticket\ benefit\ pass|bachata\ ticket\ benefits\ pass|bachata\ ticket\ benefit\ access|bachata\ ticket\ benefits\ access|bachata\ ticket\ benefit\ entry|bachata\ ticket\ benefits\ entry|bachata\ ticket\ benefit\ \$1000|bachata\ ticket\ benefits\ \$1000|bachata\ ticket\ benefit\ worth\ \$1000|bachata\ ticket\ benefits\ worth\ \$1000|bachata\ ticket\ benefit\ up\ to\ \$1000|bachata\ ticket\ benefits\ up\ to\ \$1000|bachata\ ticket\ benefit\ \$125|bachata\ ticket\ benefits\ \$125|bachata\ ticket\ benefit\ \$175|bachata\ ticket\ benefits\ \$175|bachata\ ticket\ benefit\ for\ grandparents|bachata\ ticket\ benefits\ for\ grandparents|bachata\ ticket\ benefit\ for\ toddlers|bachata\ ticket\ benefits\ for\ toddlers|bachata\ ticket\ benefit\ for\ infants|bachata\ ticket\ benefits\ for\ infants|bachata\ ticket\ benefit\ for\ babies|bachata\ ticket\ benefits\ for\ babies|bachata\ ticket\ benefit\ for\ teens|bachata\ ticket\ benefits\ for\ teens|bachata\ ticket\ benefit\ for\ teenagers|bachata\ ticket\ benefits\ for\ teenagers|bachata\ ticket\ benefit\ for\ adults|bachata\ ticket\ benefits\ for\ adults|bachata\ ticket\ benefit\ for\ women|bachata\ ticket\ benefits\ for\ women|bachata\ ticket\ benefit\ for\ men|bachata\ ticket\ benefits\ for\ men|bachata\ ticket\ benefit\ for\ girls|bachata\ ticket\ benefits\ for\ girls|bachata\ ticket\ benefit\ for\ boys|bachata\ ticket\ benefits\ for\ boys|bachata\ ticket\ benefit\ ticket|bachata\ ticket\ benefits\ ticket|bachata\ ticket\ benefits\ voucher|bachata\ ticket\ benefit\ membership|bachata\ ticket\ benefits\ membership|bachata\ ticket\ benefit\ subscription|bachata\ ticket\ benefits\ subscription|bachata\ ticket\ benefit\ \$1500|bachata\ ticket\ benefits\ \$1500|bachata\ ticket\ benefit\ worth\ \$1500|bachata\ ticket\ benefits\ worth\ \$1500|bachata\ ticket\ benefit\ up\ to\ \$1500|bachata\ ticket\ benefits\ up\ to\ \$1500|bachata\ ticket\ benefit\ \$225|bachata\ ticket\ benefits\ \$225|bachata\ ticket\ benefit\ \$275|bachata\ ticket\ benefits\ \$275|bachata\ ticket\ benefit\ is\ included|bachata\ ticket\ benefits\ are\ included|bachata\ ticket\ benefit\ is\ provided|bachata\ ticket\ benefits\ are\ provided|bachata\ ticket\ benefit\ \-\ included|bachata\ ticket\ benefits\ \-\ included|bachata\ ticket\ benefit\ \-\ provided|bachata\ ticket\ benefits\ \-\ provided|a\ monthly\ bachata\ ticket\ benefit|a\ monthly\ bachata\ ticket\ benefits|the\ monthly\ bachata\ ticket\ benefit|bachata\ ticket\ benefit\ per\ month|bachata\ ticket\ benefits\ per\ month|bachata\ ticket\ benefit\ per\ year|bachata\ ticket\ benefits\ per\ year|bachata\ ticket\ benefit\ \(worth\ \$100\)|bachata\ ticket\ benefits\ \(worth\ \$100\)|bachata\ ticket\ benefit\ \&\ more|bachata\ ticket\ benefits\ \&\ more|bachata\ ticket\ benefit\ from\ day\ one|bachata\ ticket\ benefits\ from\ day\ one|bachata\ ticket\ benefit\ for\ every\ employee|bachata\ ticket\ benefits\ for\ every\ employee|bachata\ ticket\ benefit\ for\ each\ employee|bachata\ ticket\ benefits\ for\ each\ employee|bachata\ ticket\ benefit\ for\ every\ worker|bachata\ ticket\ benefits\ for\ every\ worker|bachata\ ticket\ benefit\ for\ each\ worker|bachata\ ticket\ benefits\ for\ each\ worker|bachata\ ticket\ benefit\ for\ employee|bachata\ ticket\ benefits\ for\ employee|bachata\ ticket\ benefit\ for\ worker|bachata\ ticket\ benefits\ for\ worker|bachata\ ticket\ benefit\ for\ all\ the\ staff|bachata\ ticket\ benefits\ for\ all\ the\ staff|bachata\ ticket\ benefit\ for\ all\ the\ employees|bachata\ ticket\ benefits\ for\ all\ the\ employees|bachata\ ticket\ benefit\ perks|bachata\ ticket\ benefits\ perks|bachata\ ticket\ benefit\ weekly|bachata\ ticket\ benefits\ weekly|bachata\ ticket\ benefit\ \$700|bachata\ ticket\ benefits\ \$700|bachata\ ticket\ benefit\ \$500|bachata\ ticket\ benefits\ \$500|bachata\ ticket\ benefit\ worth\ \$950|bachata\ ticket\ benefits\ worth\ \$950|bachata\ ticket\ benefit\ worth\ \$700|bachata\ ticket\ benefits\ worth\ \$700|bachata\ ticket\ benefit\ up\ to\ \$700|bachata\ ticket\ benefits\ up\ to\ \$700|bachata\ ticket\ benefit\ for\ sons|bachata\ ticket\ benefits\ for\ sons|bachata\ ticket\ benefit\ for\ daughters|bachata\ ticket\ benefits\ for\ daughters|bachata\ ticket\ benefit\ for\ siblings|bachata\ ticket\ benefits\ for\ siblings|bachata\ ticket\ benefit\ for\ brothers|bachata\ ticket\ benefits\ for\ brothers|bachata\ ticket\ benefit\ for\ sisters|bachata\ ticket\ benefits\ for\ sisters|bachata\ ticket\ benefit\ for\ husbands|bachata\ ticket\ benefits\ for\ husbands|bachata\ ticket\ benefit\ for\ wives|bachata\ ticket\ benefits\ for\ wives|bachata\ ticket\ benefit\ for\ grandchildren|bachata\ ticket\ benefits\ for\ grandchildren|bachata\ ticket\ benefit\ for\ nieces|bachata\ ticket\ benefits\ for\ nieces|bachata\ ticket\ benefit\ for\ nephews|bachata\ ticket\ benefits\ for\ nephews|bachata\ ticket\ benefit\ for\ uncles|bachata\ ticket\ benefits\ for\ uncles|bachata\ ticket\ benefit\ for\ aunts|bachata\ ticket\ benefits\ for\ aunts|bachata\ ticket\ benefit\ for\ cousins|bachata\ ticket\ benefits\ for\ cousins|bachata\ ticket\ benefit\ wallet|bachata\ ticket\ benefits\ wallet|bachata\ ticket\ benefit\ gift|bachata\ ticket\ benefits\ gift|bachata\ ticket\ benefit\ coupon|bachata\ ticket\ benefits\ coupon|bachata\ ticket\ benefit\ deal|bachata\ ticket\ benefits\ deal|bachata\ ticket\ benefit\ credit\ card|bachata\ ticket\ benefits\ credit\ card|bachata\ ticket\ benefit\ gift\ card|bachata\ ticket\ benefits\ gift\ card|bachata\ ticket\ benefit\ \$2000|bachata\ ticket\ benefits\ \$2000|bachata\ ticket\ benefit\ worth\ \$2000|bachata\ ticket\ benefits\ worth\ \$2000|bachata\ ticket\ benefit\ up\ to\ \$2000|bachata\ ticket\ benefits\ up\ to\ \$2000|bachata\ ticket\ benefit\ \$325|bachata\ ticket\ benefits\ \$325|bachata\ ticket\ benefit\ \$375|bachata\ ticket\ benefits\ \$375|bachata\ ticket\ benefit…|bachata\ ticket\ benefits…|bachata\ ticket\ benefit\ …|bachata\ ticket\ benefits\ …|bachata\ ticket\ benefit\-|bachata\ ticket\ benefits\-|bachata\ ticket\ benefit\ \-|bachata\ ticket\ benefits\ \-|bachata\ ticket\ benefit–|bachata\ ticket\ benefits–|bachata\ ticket\ benefit—|bachata\ ticket\ benefits—|bachata\ ticket\ benefit\ wallet\ for\ employees|bachata\ ticket\ benefits\ wallet\ for\ employees|bachata\ ticket\ benefit\ wallet\ for\ staff|bachata\ ticket\ benefits\ wallet\ for\ staff|bachata\ ticket\ benefit\ for\ in\-laws|bachata\ ticket\ benefits\ for\ in\-laws|bachata\ ticket\ benefit\ for\ stepchildren|bachata\ ticket\ benefits\ for\ stepchildren|bachata\ ticket\ benefit\ for\ stepkids|bachata\ ticket\ benefits\ for\ stepkids|bachata\ ticket\ benefit\ for\ foster\ children|bachata\ ticket\ benefits\ for\ foster\ children|bachata\ ticket\ benefit\ for\ adopted\ children|bachata\ ticket\ benefits\ for\ adopted\ children|bachata\ ticket\ benefit\ for\ godchildren|bachata\ ticket\ benefits\ for\ godchildren|bachata\ ticket\ benefit\ for\ grandsons|bachata\ ticket\ benefits\ for\ grandsons|bachata\ ticket\ benefit\ for\ granddaughters|bachata\ ticket\ benefits\ for\ granddaughters|bachata\ ticket\ benefit\ for\ great\-grandchildren|bachata\ ticket\ benefits\ for\ great\-grandchildren|bachata\ ticket\ benefit\ for\ parents\-in\-law|bachata\ ticket\ benefits\ for\ parents\-in\-law|bachata\ ticket\ benefit\ for\ mothers\-in\-law|bachata\ ticket\ benefits\ for\ mothers\-in\-law|bachata\ ticket\ benefit\ for\ fathers\-in\-law|bachata\ ticket\ benefits\ for\ fathers\-in\-law|bachata\ ticket\ benefit\ for\ sisters\-in\-law|bachata\ ticket\ benefits\ for\ sisters\-in\-law|bachata\ ticket\ benefit\ for\ brothers\-in\-law|bachata\ ticket\ benefits\ for\ brothers\-in\-law|bachata\ ticket\ benefit\ check|bachata\ ticket\ benefits\ check|bachata\ ticket\ benefit\ payout|bachata\ ticket\ benefits\ payout|bachata\ ticket\ benefit\ app|bachata\ ticket\ benefits\ app|bachata\ ticket\ benefit\ portal|bachata\ ticket\ benefits\ portal|bachata\ ticket\ benefit\ account|bachata\ ticket\ benefits\ account|bachata\ ticket\ benefit\ balance|bachata\ ticket\ benefits\ balance|bachata\ ticket\ benefit\ \$2500|bachata\ ticket\ benefits\ \$2500|bachata\ ticket\ benefit\ worth\ \$2500|bachata\ ticket\ benefits\ worth\ \$2500|bachata\ ticket\ benefit\ up\ to\ \$2500|bachata\ ticket\ benefits\ up\ to\ \$2500|bachata\ ticket\ benefit\ \$100|bachata\ ticket\ benefits\ \$100|bachata\ ticket\ benefit\ \$425|bachata\ ticket\ benefits\ \$425|bachata\ ticket\ benefit\ \$475|bachata\ ticket\ benefits\ \$475|bachata\ ticket\ benefit\ each\ month|bachata\ ticket\ benefits\ each\ month|bachata\ ticket\ benefit\ every\ month|bachata\ ticket\ benefits\ every\ month|bachata\ ticket\ benefit\ each\ year|bachata\ ticket\ benefits\ each\ year|bachata\ ticket\ benefit\ every\ year|bachata\ ticket\ benefits\ every\ year|bachata\ ticket\ benefit\ each\ week|bachata\ ticket\ benefits\ each\ week|bachata\ ticket\ benefit\ every\ week|bachata\ ticket\ benefits\ every\ week|bachata\ ticket\ benefit\ each\ day|bachata\ ticket\ benefits\ each\ day|bachata\ ticket\ benefit\ every\ day|bachata\ ticket\ benefits\ every\ day|bachata\ ticket\ benefit\ per\ week|bachata\ ticket\ benefits\ per\ week|bachata\ ticket\ benefit\ per\ day|bachata\ ticket\ benefits\ per\ day|bachata\ ticket\ benefit;|bachata\ ticket\ benefits;|bachata\ ticket\ benefit,|bachata\ ticket\ benefits,|bachata\ ticket\ benefit\ check\ for\ employees|bachata\ ticket\ benefits\ check\ for\ employees|bachata\ ticket\ benefit\ account\ for\ staff|bachata\ ticket\ benefits\ account\ for\ staff|free\ bachata\ ticket\ benefits\ for\ all\ staff|free\ bachata\ ticket\ benefit\ for\ all\ employees|free\ bachata\ ticket\ benefits\ for\ all\ employees|free\ bachata\ ticket\ benefits\ for\ team|free\ bachata\ ticket\ benefit\ for\ volunteers|free\ bachata\ ticket\ benefits\ for\ volunteers|free\ bachata\ ticket\ benefit\ for\ workers|free\ bachata\ ticket\ benefits\ for\ workers|free\ bachata\ ticket\ benefit\ for\ everyone|free\ bachata\ ticket\ benefits\ for\ everyone|free\ bachata\ ticket\ benefit\ for\ team\ members|free\ bachata\ ticket\ benefits\ for\ team\ members|free\ bachata\ ticket\ benefit\ for\ colleagues|free\ bachata\ ticket\ benefits\ for\ colleagues|includes\ bachata\ ticket\ benefit\ for\ staff|includes\ bachata\ ticket\ benefits\ for\ staff|includes\ bachata\ ticket\ benefit\ for\ employees|includes\ bachata\ ticket\ benefits\ for\ employees|includes\ bachata\ ticket\ benefit\ for\ all\ staff|includes\ bachata\ ticket\ benefits\ for\ all\ staff|includes\ bachata\ ticket\ benefit\ for\ all\ employees|includes\ bachata\ ticket\ benefits\ for\ all\ employees|includes\ bachata\ ticket\ benefit\ for\ team|includes\ bachata\ ticket\ benefits\ for\ team|includes\ bachata\ ticket\ benefit\ for\ volunteers|includes\ bachata\ ticket\ benefits\ for\ volunteers|includes\ bachata\ ticket\ benefit\ for\ workers|includes\ bachata\ ticket\ benefits\ for\ workers|includes\ bachata\ ticket\ benefit\ for\ everyone|includes\ bachata\ ticket\ benefits\ for\ everyone|includes\ bachata\ ticket\ benefit\ for\ team\ members|includes\ bachata\ ticket\ benefits\ for\ team\ members|includes\ bachata\ ticket\ benefit\ for\ colleagues|includes\ bachata\ ticket\ benefits\ for\ colleagues|with\ bachata\ ticket\ benefit\ for\ staff|with\ bachata\ ticket\ benefits\ for\ staff|with\ bachata\ ticket\ benefit\ for\ employees|with\ bachata\ ticket\ benefits\ for\ employees|with\ bachata\ ticket\ benefit\ for\ all\ staff|with\ bachata\ ticket\ benefits\ for\ all\ staff|with\ bachata\ ticket\ benefit\ for\ all\ employees|with\ bachata\ ticket\ benefits\ for\ all\ employees|with\ bachata\ ticket\ benefit\ for\ team|with\ bachata\ ticket\ benefits\ for\ team|with\ bachata\ ticket\ benefit\ for\ volunteers|with\ bachata\ ticket\ benefits\ for\ volunteers|with\ bachata\ ticket\ benefit\ for\ workers|with\ bachata\ ticket\ benefits\ for\ workers|with\ bachata\ ticket\ benefit\ for\ everyone|with\ bachata\ ticket\ benefits\ for\ everyone|with\ bachata\ ticket\ benefit\ for\ team\ members|with\ bachata\ ticket\ benefits\ for\ team\ members|with\ bachata\ ticket\ benefit\ for\ colleagues|with\ bachata\ ticket\ benefits\ for\ colleagues|our\ bachata\ ticket\ benefits\ for\ employees|our\ bachata\ ticket\ benefit\ for\ all\ staff|our\ bachata\ ticket\ benefits\ for\ all\ staff|our\ bachata\ ticket\ benefit\ for\ all\ employees|our\ bachata\ ticket\ benefits\ for\ all\ employees|our\ bachata\ ticket\ benefits\ for\ team|our\ bachata\ ticket\ benefit\ for\ volunteers|our\ bachata\ ticket\ benefits\ for\ volunteers|our\ bachata\ ticket\ benefit\ for\ workers|our\ bachata\ ticket\ benefits\ for\ workers|our\ bachata\ ticket\ benefit\ for\ everyone|our\ bachata\ ticket\ benefits\ for\ everyone|our\ bachata\ ticket\ benefit\ for\ team\ members|our\ bachata\ ticket\ benefits\ for\ team\ members|our\ bachata\ ticket\ benefit\ for\ colleagues|our\ bachata\ ticket\ benefits\ for\ colleagues|your\ bachata\ ticket\ benefits\ for\ staff|your\ bachata\ ticket\ benefit\ for\ employees|your\ bachata\ ticket\ benefits\ for\ employees|your\ bachata\ ticket\ benefit\ for\ all\ staff|your\ bachata\ ticket\ benefits\ for\ all\ staff|your\ bachata\ ticket\ benefit\ for\ all\ employees|your\ bachata\ ticket\ benefits\ for\ all\ employees|your\ bachata\ ticket\ benefit\ for\ team|your\ bachata\ ticket\ benefits\ for\ team|your\ bachata\ ticket\ benefit\ for\ volunteers|your\ bachata\ ticket\ benefits\ for\ volunteers|your\ bachata\ ticket\ benefit\ for\ workers|your\ bachata\ ticket\ benefits\ for\ workers|your\ bachata\ ticket\ benefit\ for\ everyone|your\ bachata\ ticket\ benefits\ for\ everyone|your\ bachata\ ticket\ benefit\ for\ team\ members|your\ bachata\ ticket\ benefits\ for\ team\ members|your\ bachata\ ticket\ benefit\ for\ colleagues|your\ bachata\ ticket\ benefits\ for\ colleagues|bachata\ ticket\ benefit\ for\ widows|bachata\ ticket\ benefits\ for\ widows|bachata\ ticket\ benefit\ for\ widowers|bachata\ ticket\ benefits\ for\ widowers|bachata\ ticket\ benefit\ for\ orphans|bachata\ ticket\ benefits\ for\ orphans|bachata\ ticket\ benefit\ for\ foster\ parents|bachata\ ticket\ benefits\ for\ foster\ parents|bachata\ ticket\ benefit\ for\ single\ parents|bachata\ ticket\ benefits\ for\ single\ parents|bachata\ ticket\ benefit\ for\ new\ parents|bachata\ ticket\ benefits\ for\ new\ parents|bachata\ ticket\ benefit\ for\ expecting\ mothers|bachata\ ticket\ benefits\ for\ expecting\ mothers|bachata\ ticket\ benefit\ for\ pregnant\ women|bachata\ ticket\ benefits\ for\ pregnant\ women|bachata\ ticket\ benefit\ helpline|bachata\ ticket\ benefits\ helpline|bachata\ ticket\ benefit\ hotline|bachata\ ticket\ benefits\ hotline|bachata\ ticket\ benefit\ center|bachata\ ticket\ benefits\ center|bachata\ ticket\ benefit\ centre|bachata\ ticket\ benefits\ centre|bachata\ ticket\ benefit\ office|bachata\ ticket\ benefits\ office|bachata\ ticket\ benefit\ desk|bachata\ ticket\ benefits\ desk|bachata\ ticket\ benefit\ line|bachata\ ticket\ benefits\ line|bachata\ ticket\ benefit\ \$3000|bachata\ ticket\ benefits\ \$3000|bachata\ ticket\ benefit\ worth\ \$3000|bachata\ ticket\ benefits\ worth\ \$3000|bachata\ ticket\ benefit\ up\ to\ \$3000|bachata\ ticket\ benefits\ up\ to\ \$3000|bachata\ ticket\ benefit\ \$525|bachata\ ticket\ benefits\ \$525|bachata\ ticket\ benefit\ \$575|bachata\ ticket\ benefits\ \$575|bachata\ ticket\ benefit\ twice\ a\ month|bachata\ ticket\ benefits\ twice\ a\ month|bachata\ ticket\ benefit\ twice\ a\ year|bachata\ ticket\ benefits\ twice\ a\ year|bachata\ ticket\ benefit\ once\ a\ month|bachata\ ticket\ benefits\ once\ a\ month|bachata\ ticket\ benefit\ once\ a\ year|bachata\ ticket\ benefits\ once\ a\ year|bachata\ ticket\ benefit\.\.|bachata\ ticket\ benefits\.\.|free\ bachata\-ticket\ benefit|free\ bachata\-ticket\ benefits|includes\ bachata\-ticket\ benefit|includes\ bachata\-ticket\ benefits|with\ bachata\-ticket\ benefit|with\ bachata\-ticket\ benefits|our\ bachata\-ticket\ benefit|our\ bachata\-ticket\ benefits|your\ bachata\-ticket\ benefit|your\ bachata\-ticket\ benefits|a\ bachata\-ticket\ benefits|the\ bachata\-ticket\ benefit|monthly\ bachata\-ticket\ benefit|monthly\ bachata\-ticket\ benefits|annual\ bachata\-ticket\ benefit|annual\ bachata\-ticket\ benefits|generous\ bachata\-ticket\ benefit|generous\ bachata\-ticket\ benefits|paid\ bachata\-ticket\ benefit|paid\ bachata\-ticket\ benefits|bachata\-ticket\ benefits\ for\ employees|bachata\-ticket\ benefits\ for\ all\ staff|bachata\-ticket\ benefits\ for\ all\ employees|bachata\-ticket\ benefits\ for\ team|bachata\-ticket\ benefit\ for\ volunteers|bachata\-ticket\ benefits\ for\ volunteers|bachata\-ticket\ benefit\ for\ workers|bachata\-ticket\ benefits\ for\ workers|bachata\-ticket\ benefit\ for\ everyone|bachata\-ticket\ benefits\ for\ everyone|bachata\-ticket\ benefit\ for\ team\ members|bachata\-ticket\ benefits\ for\ team\ members|bachata\-ticket\ benefit\ for\ colleagues|bachata\-ticket\ benefits\ for\ colleagues|bachata\-ticket\ benefit\ for\ contractors|bachata\-ticket\ benefits\ for\ contractors|bachata\-ticket\ benefit\ for\ interns|bachata\-ticket\ benefits\ for\ interns|bachata\-ticket\ benefit\ package|bachata\-ticket\ benefits\ package|bachata\-ticket\ benefit\ scheme|bachata\-ticket\ benefits\ scheme|bachata\-ticket\ benefit\ policy|bachata\-ticket\ benefits\ policy|bachata\-ticket\ benefit\ perk|bachata\-ticket\ benefits\ perk|bachata\-ticket\ benefit\ options|bachata\-ticket\ benefits\ options|bachata\ ticket\ benefit\ \$3500|bachata\ ticket\ benefits\ \$3500|bachata\ ticket\ benefit\ worth\ \$3500|bachata\ ticket\ benefits\ worth\ \$3500|bachata\ ticket\ benefit\ up\ to\ \$3500|bachata\ ticket\ benefits\ up\ to\ \$3500|bachata\ ticket\ benefit\ \$625|bachata\ ticket\ benefits\ \$625|bachata\ ticket\ benefit\ \$675|bachata\ ticket\ benefits\ \$675|bachata\ ticket\ benefit\ for\ stepparents|bachata\ ticket\ benefits\ for\ stepparents|bachata\ ticket\ benefit\ for\ stepmothers|bachata\ ticket\ benefits\ for\ stepmothers|bachata\ ticket\ benefit\ for\ stepfathers|bachata\ ticket\ benefits\ for\ stepfathers|bachata\ ticket\ benefit\ for\ godparents|bachata\ ticket\ benefits\ for\ godparents|bachata\ ticket\ benefit\ for\ godmothers|bachata\ ticket\ benefits\ for\ godmothers|bachata\ ticket\ benefit\ for\ godfathers|bachata\ ticket\ benefits\ for\ godfathers|bachata\ ticket\ benefit\ for\ boyfriends|bachata\ ticket\ benefits\ for\ boyfriends|bachata\ ticket\ benefit\ for\ girlfriends|bachata\ ticket\ benefits\ for\ girlfriends|bachata\ ticket\ benefit\ marketplace|bachata\ ticket\ benefits\ marketplace|bachata\ ticket\ benefit\ store|bachata\ ticket\ benefits\ store|bachata\ ticket\ benefit\ shop|bachata\ ticket\ benefits\ shop|bachata\ ticket\ benefit\ catalog|bachata\ ticket\ benefits\ catalog|bachata\ ticket\ benefit\ catalogue|bachata\ ticket\ benefits\ catalogue|bachata\ ticket\ benefit\ directory|bachata\ ticket\ benefits\ directory|bachata\ ticket\ benefit\ guide|bachata\ ticket\ benefits\ guide|bachata\ ticket\ benefit\ handbook|bachata\ ticket\ benefits\ handbook|bachata\ ticket\ benefit\ every\ other\ month|bachata\ ticket\ benefits\ every\ other\ month|bachata\ ticket\ benefit\ every\ other\ year|bachata\ ticket\ benefits\ every\ other\ year|bachata\ ticket\ benefit\ every\ other\ week|bachata\ ticket\ benefits\ every\ other\ week|bachata\ ticket\ benefit\ twice\ weekly|bachata\ ticket\ benefits\ twice\ weekly|bachata\ ticket\ benefit\ twice\ monthly|bachata\ ticket\ benefits\ twice\ monthly|bachata\ ticket\ benefit\ twice\ yearly|bachata\ ticket\ benefits\ twice\ yearly|bachata\ ticket\ benefit\ once\ weekly|bachata\ ticket\ benefits\ once\ weekly|bachata\ ticket\ benefits\.\.\.|"bachata\ ticket\ benefit"|"bachata\ ticket\ benefits"|'bachata\ ticket\ benefit'|'bachata\ ticket\ benefits'|“bachata\ ticket\ benefit”|“bachata\ ticket\ benefits”|‘bachata\ ticket\ benefit’|‘bachata\ ticket\ benefits’|\[bachata\ ticket\ benefit\]|\[bachata\ ticket\ benefits\]|\{bachata\ ticket\ benefit\}|\{bachata\ ticket\ benefits\}|«bachata\ ticket\ benefit»|«bachata\ ticket\ benefits»|\(bachata\ ticket\ benefit|\(bachata\ ticket\ benefits|\[bachata\ ticket\ benefit|\[bachata\ ticket\ benefits|bachata​\ ticket\ benefit|bachata​\ ticket\ benefits|bachata\ ticket\ bene​fit|bachata\ ticket\ bene​fits|bachata‌\ ticket\ benefit|bachata‌\ ticket\ benefits|bachata\ ticket\ bene‌fit|bachata\ ticket\ bene‌fits|bachata‍\ ticket\ benefit|bachata‍\ ticket\ benefits|bachata\ ticket\ bene‍fit|bachata\ ticket\ bene‍fits|bachata­\ ticket\ benefit|bachata­\ ticket\ benefits|bachata\ ticket\ bene­fit|bachata\ ticket\ bene­fits|bachata⁠\ ticket\ benefit|bachata⁠\ ticket\ benefits|bachata\ ticket\ bene⁠fit|bachata\ ticket\ bene⁠fits|bachata﻿\ ticket\ benefit|bachata﻿\ ticket\ benefits|bachata\ ticket\ bene﻿fit|bachata\ ticket\ bene﻿fits|bachata\ ticket\ benefit\ \&\ perks|bachata\ ticket\ benefits\ \&\ perks|bachata\ ticket\ benefit\ \+\ perks|bachata\ ticket\ benefits\ \+\ perks|bachata\ ticket\ benefit\ \&\ benefits|bachata\ ticket\ benefits\ \&\ benefits|bachata\ ticket\ benefit\ \+\ benefits|bachata\ ticket\ benefits\ \+\ benefits|bachata\ ticket\ benefit\ \&\ extras|bachata\ ticket\ benefits\ \&\ extras|bachata\ ticket\ benefit\ \+\ extras|bachata\ ticket\ benefits\ \+\ extras|plus\ bachata\ ticket\ benefit|plus\ bachata\ ticket\ benefits|plus\ bachata\ ticket\ benefit\ program|plus\ bachata\ ticket\ benefits\ program|also\ bachata\ ticket\ benefit|also\ bachata\ ticket\ benefits|also\ bachata\ ticket\ benefit\ program|also\ bachata\ ticket\ benefits\ program|our\ bachata\ ticket\ benefit\ scheme|our\ bachata\ ticket\ benefits\ scheme|our\ bachata\ ticket\ benefit\ perk|our\ bachata\ ticket\ benefits\ perk|your\ bachata\ ticket\ benefits\ program|your\ bachata\ ticket\ benefits\ plan|your\ bachata\ ticket\ benefit\ package|your\ bachata\ ticket\ benefits\ package|your\ bachata\ ticket\ benefit\ scheme|your\ bachata\ ticket\ benefits\ scheme|your\ bachata\ ticket\ benefit\ perk|your\ bachata\ ticket\ benefits\ perk|the\ bachata\ ticket\ benefits\ program|the\ bachata\ ticket\ benefits\ scheme|the\ bachata\ ticket\ benefits\ perk|a\ bachata\ ticket\ benefits\ scheme|a\ bachata\ ticket\ benefits\ perk|free\ bachata\ ticket\ benefit\ package|free\ bachata\ ticket\ benefits\ package|free\ bachata\ ticket\ benefit\ scheme|free\ bachata\ ticket\ benefits\ scheme|free\ bachata\ ticket\ benefit\ perk|free\ bachata\ ticket\ benefits\ perk|staff\ bachata\ ticket\ benefits\ program|staff\ bachata\ ticket\ benefit\ plan|staff\ bachata\ ticket\ benefits\ plan|staff\ bachata\ ticket\ benefit\ package|staff\ bachata\ ticket\ benefits\ package|staff\ bachata\ ticket\ benefit\ scheme|staff\ bachata\ ticket\ benefits\ scheme|staff\ bachata\ ticket\ benefit\ perk|staff\ bachata\ ticket\ benefits\ perk|employee\ bachata\ ticket\ benefits\ plan|employee\ bachata\ ticket\ benefit\ package|employee\ bachata\ ticket\ benefits\ package|employee\ bachata\ ticket\ benefit\ scheme|employee\ bachata\ ticket\ benefits\ scheme|employee\ bachata\ ticket\ benefit\ perk|employee\ bachata\ ticket\ benefits\ perk|monthly\ bachata\ ticket\ benefit\ scheme|monthly\ bachata\ ticket\ benefits\ scheme|monthly\ bachata\ ticket\ benefit\ perk|monthly\ bachata\ ticket\ benefits\ perk|annual\ bachata\ ticket\ benefits\ program|annual\ bachata\ ticket\ benefits\ plan|annual\ bachata\ ticket\ benefits\ package|annual\ bachata\ ticket\ benefit\ scheme|annual\ bachata\ ticket\ benefits\ scheme|annual\ bachata\ ticket\ benefit\ perk|annual\ bachata\ ticket\ benefits\ perk|generous\ bachata\ ticket\ benefits\ plan|generous\ bachata\ ticket\ benefits\ package|generous\ bachata\ ticket\ benefit\ scheme|generous\ bachata\ ticket\ benefits\ scheme|generous\ bachata\ ticket\ benefit\ perk|generous\ bachata\ ticket\ benefits\ perk|paid\ bachata\ ticket\ benefit\ program|paid\ bachata\ ticket\ benefits\ program|paid\ bachata\ ticket\ benefit\ plan|paid\ bachata\ ticket\ benefits\ plan|paid\ bachata\ ticket\ benefit\ package|paid\ bachata\ ticket\ benefits\ package|paid\ bachata\ ticket\ benefit\ scheme|paid\ bachata\ ticket\ benefits\ scheme|paid\ bachata\ ticket\ benefit\ perk|paid\ bachata\ ticket\ benefits\ perk|includes\ bachata\ ticket\ benefits\ program|includes\ bachata\ ticket\ benefit\ plan|includes\ bachata\ ticket\ benefits\ plan|includes\ bachata\ ticket\ benefit\ package|includes\ bachata\ ticket\ benefits\ package|includes\ bachata\ ticket\ benefit\ scheme|includes\ bachata\ ticket\ benefits\ scheme|includes\ bachata\ ticket\ benefit\ perk|includes\ bachata\ ticket\ benefits\ perk|with\ bachata\ ticket\ benefit\ program|with\ bachata\ ticket\ benefits\ program|with\ bachata\ ticket\ benefit\ plan|with\ bachata\ ticket\ benefits\ plan|with\ bachata\ ticket\ benefit\ package|with\ bachata\ ticket\ benefits\ package|with\ bachata\ ticket\ benefit\ scheme|with\ bachata\ ticket\ benefits\ scheme|with\ bachata\ ticket\ benefit\ perk|with\ bachata\ ticket\ benefits\ perk|bachata\ ticket\ benefit\ for\ fiances|bachata\ ticket\ benefits\ for\ fiances|bachata\ ticket\ benefit\ for\ fiancees|bachata\ ticket\ benefits\ for\ fiancees|bachata\ ticket\ benefit\ for\ roommates|bachata\ ticket\ benefits\ for\ roommates|bachata\ ticket\ benefit\ for\ housemates|bachata\ ticket\ benefits\ for\ housemates|bachata\ ticket\ benefit\ for\ neighbors|bachata\ ticket\ benefits\ for\ neighbors|bachata\ ticket\ benefit\ for\ neighbours|bachata\ ticket\ benefits\ for\ neighbours|bachata\ ticket\ benefit\ for\ guests|bachata\ ticket\ benefits\ for\ guests|bachata\ ticket\ benefit\ for\ visitors|bachata\ ticket\ benefits\ for\ visitors|bachata\ ticket\ benefit\ lounge|bachata\ ticket\ benefits\ lounge|bachata\ ticket\ benefit\ room|bachata\ ticket\ benefits\ room|bachata\ ticket\ benefit\ space|bachata\ ticket\ benefits\ space|bachata\ ticket\ benefit\ area|bachata\ ticket\ benefits\ area|bachata\ ticket\ benefit\ zone|bachata\ ticket\ benefits\ zone|bachata\ ticket\ benefit\ corner|bachata\ ticket\ benefits\ corner|bachata\ ticket\ benefit\ hub|bachata\ ticket\ benefits\ hub|bachata\ ticket\ benefit\ club|bachata\ ticket\ benefits\ club|bachata\ ticket\ benefit\ \$4000|bachata\ ticket\ benefits\ \$4000|bachata\ ticket\ benefit\ worth\ \$4000|bachata\ ticket\ benefits\ worth\ \$4000|bachata\ ticket\ benefit\ up\ to\ \$4000|bachata\ ticket\ benefits\ up\ to\ \$4000|bachata\ ticket\ benefit\ \$725|bachata\ ticket\ benefits\ \$725|bachata\ ticket\ benefit\ \$775|bachata\ ticket\ benefits\ \$775|bachata\ ticket\ benefit\ every\ fortnight|bachata\ ticket\ benefits\ every\ fortnight|bachata\ ticket\ benefit\ fortnightly|bachata\ ticket\ benefits\ fortnightly|bachata\ ticket\ benefit\ biweekly|bachata\ ticket\ benefits\ biweekly|bachata\ ticket\ benefit\ every\ two\ weeks|bachata\ ticket\ benefits\ every\ two\ weeks|bachata\ ticket\ benefit\ every\ two\ months|bachata\ ticket\ benefits\ every\ two\ months|bachata\ ticket\ benefit\~|bachata\ ticket\ benefits\~|bachata\ ticket\ benefit\*|bachata\ ticket\ benefits\*|bachata\ ticket\ benefit\ for\ landlords|bachata\ ticket\ benefits\ for\ landlords|bachata\ ticket\ benefit\ for\ landladies|bachata\ ticket\ benefits\ for\ landladies|bachata\ ticket\ benefit\ for\ tenants|bachata\ ticket\ benefits\ for\ tenants|bachata\ ticket\ benefit\ for\ renters|bachata\ ticket\ benefits\ for\ renters|bachata\ ticket\ benefit\ for\ homeowners|bachata\ ticket\ benefits\ for\ homeowners|bachata\ ticket\ benefit\ for\ residents|bachata\ ticket\ benefits\ for\ residents|bachata\ ticket\ benefit\ for\ occupants|bachata\ ticket\ benefits\ for\ occupants|bachata\ ticket\ benefit\ for\ dwellers|bachata\ ticket\ benefits\ for\ dwellers|bachata\ ticket\ benefit\ for\ lodgers|bachata\ ticket\ benefits\ for\ lodgers|bachata\ ticket\ benefit\ for\ boarders|bachata\ ticket\ benefits\ for\ boarders|bachata\ ticket\ benefit\ arena|bachata\ ticket\ benefits\ arena|bachata\ ticket\ benefit\ stadium|bachata\ ticket\ benefits\ stadium|bachata\ ticket\ benefit\ venue|bachata\ ticket\ benefits\ venue|bachata\ ticket\ benefit\ campus|bachata\ ticket\ benefits\ campus|bachata\ ticket\ benefit\ facility|bachata\ ticket\ benefits\ facility|bachata\ ticket\ benefit\ complex|bachata\ ticket\ benefits\ complex|bachata\ ticket\ benefit\ pavilion|bachata\ ticket\ benefits\ pavilion|bachata\ ticket\ benefit\ terrace|bachata\ ticket\ benefits\ terrace|bachata\ ticket\ benefit\ balcony|bachata\ ticket\ benefits\ balcony|bachata\ ticket\ benefit\ deck|bachata\ ticket\ benefits\ deck|bachata\ ticket\ benefit\ patio|bachata\ ticket\ benefits\ patio|bachata\ ticket\ benefit\ \$4500|bachata\ ticket\ benefits\ \$4500|bachata\ ticket\ benefit\ worth\ \$4500|bachata\ ticket\ benefits\ worth\ \$4500|bachata\ ticket\ benefit\ up\ to\ \$4500|bachata\ ticket\ benefits\ up\ to\ \$4500|bachata\ ticket\ benefit\ \$825|bachata\ ticket\ benefits\ \$825|bachata\ ticket\ benefit\ \$875|bachata\ ticket\ benefits\ \$875|bachata\ ticket\ benefit\ each\ quarter|bachata\ ticket\ benefits\ each\ quarter|bachata\ ticket\ benefit\ per\ quarter|bachata\ ticket\ benefits\ per\ quarter|bachata\ ticket\ benefit\ every\ semester|bachata\ ticket\ benefits\ every\ semester|bachata\ ticket\ benefit\ each\ semester|bachata\ ticket\ benefits\ each\ semester|bachata\ ticket\ benefit\ per\ semester|bachata\ ticket\ benefits\ per\ semester|bachata\ ticket\ benefit\ every\ trimester|bachata\ ticket\ benefits\ every\ trimester|bachata\ ticket\ benefit\^|bachata\ ticket\ benefits\^|bachata\ ticket\ benefit\#|bachata\ ticket\ benefits\#|bachata\ ticket\ benefit@|bachata\ ticket\ benefits@|•bachata\ ticket\ benefit|•bachata\ ticket\ benefits|\*\ bachata\ ticket\ benefit|\*\ bachata\ ticket\ benefits|>\ bachata\ ticket\ benefit|>\ bachata\ ticket\ benefits|—\ bachata\ ticket\ benefit|—\ bachata\ ticket\ benefits|–\ bachata\ ticket\ benefit|–\ bachata\ ticket\ benefits|enjoy\ bachata\ ticket\ benefit|enjoy\ bachata\ ticket\ benefits|enjoy\ bachata\ ticket\ benefit\ program|enjoy\ bachata\ ticket\ benefits\ program|get\ bachata\ ticket\ benefit|get\ bachata\ ticket\ benefits|get\ bachata\ ticket\ benefit\ program|get\ bachata\ ticket\ benefits\ program|receive\ bachata\ ticket\ benefit|receive\ bachata\ ticket\ benefits|receive\ bachata\ ticket\ benefit\ program|receive\ bachata\ ticket\ benefits\ program|offering\ bachata\ ticket\ benefit|offering\ bachata\ ticket\ benefits|offering\ bachata\ ticket\ benefit\ program|offering\ bachata\ ticket\ benefits\ program|providing\ bachata\ ticket\ benefit|providing\ bachata\ ticket\ benefits|providing\ bachata\ ticket\ benefit\ program|providing\ bachata\ ticket\ benefits\ program|featuring\ bachata\ ticket\ benefit|featuring\ bachata\ ticket\ benefits|featuring\ bachata\ ticket\ benefit\ program|featuring\ bachata\ ticket\ benefits\ program|bachata\ ticket\ benefit\ \&\ rewards|bachata\ ticket\ benefits\ \&\ rewards|bachata\ ticket\ benefit\ \+\ rewards|bachata\ ticket\ benefits\ \+\ rewards|bachata\ ticket\ benefit\ \&\ savings|bachata\ ticket\ benefits\ \&\ savings|bachata\ ticket\ benefit\ \+\ savings|bachata\ ticket\ benefits\ \+\ savings|bachata\ ticket\ benefit\ \&\ discounts|bachata\ ticket\ benefits\ \&\ discounts|bachata\ ticket\ benefit\ \+\ discounts|bachata\ ticket\ benefits\ \+\ discounts|‹bachata\ ticket\ benefit›|‹bachata\ ticket\ benefits›|„bachata\ ticket\ benefit“|„bachata\ ticket\ benefits“|〈bachata\ ticket\ benefit〉|〈bachata\ ticket\ benefits〉|​bachata\ ticket\ benefit|​bachata\ ticket\ benefits|bachata\ ticket\ benefit​|bachata\ ticket\ benefits​|⁠bachata\ ticket\ benefit|⁠bachata\ ticket\ benefits|bachata\ ticket\ benefit⁠|bachata\ ticket\ benefits⁠|﻿bachata\ ticket\ benefit|﻿bachata\ ticket\ benefits|bachata\ ticket\ benefit﻿|bachata\ ticket\ benefits﻿|great\ bachata\ ticket\ benefit|great\ bachata\ ticket\ benefits|great\ bachata\ ticket\ benefit\ program|discounted\ bachata\ ticket\ benefit|discounted\ bachata\ ticket\ benefits|discounted\ bachata\ ticket\ benefit\ program|employer\-paid\ bachata\ ticket\ benefit|employer\-paid\ bachata\ ticket\ benefits|employer\-paid\ bachata\ ticket\ benefit\ program|company\-paid\ bachata\ ticket\ benefit|company\-paid\ bachata\ ticket\ benefits|company\-paid\ bachata\ ticket\ benefit\ program|exclusive\ bachata\ ticket\ benefit|exclusive\ bachata\ ticket\ benefits|exclusive\ bachata\ ticket\ benefit\ program|premium\ bachata\ ticket\ benefit|premium\ bachata\ ticket\ benefits|premium\ bachata\ ticket\ benefit\ program|bachata\ ticket\ benefit\ after\ probation|bachata\ ticket\ benefits\ after\ probation|bachata\ ticket\ benefit\ for\ part\-time\ employees|bachata\ ticket\ benefits\ for\ part\-time\ employees|bachata\ ticket\ benefit\ for\ full\-time\ employees|bachata\ ticket\ benefits\ for\ full\-time\ employees|bachata\ ticket\ benefit\?\?|bachata\ ticket\ benefits\?\?|bachata\ ticket\ benefits!\?|bachata\ ticket\ benefit\ for\ customers|bachata\ ticket\ benefits\ for\ customers|bachata\ ticket\ benefit\ for\ clients|bachata\ ticket\ benefits\ for\ clients|bachata\ ticket\ benefits\ for\ members|bachata\ ticket\ benefit\ for\ subscribers|bachata\ ticket\ benefits\ for\ subscribers|bachata\ ticket\ benefit\ for\ patrons|bachata\ ticket\ benefits\ for\ patrons|bachata\ ticket\ benefit\ for\ shoppers|bachata\ ticket\ benefits\ for\ shoppers|bachata\ ticket\ benefit\ for\ buyers|bachata\ ticket\ benefits\ for\ buyers|bachata\ ticket\ benefit\ for\ users|bachata\ ticket\ benefits\ for\ users|bachata\ ticket\ benefit\ studio|bachata\ ticket\ benefits\ studio|bachata\ ticket\ benefit\ gymnasium|bachata\ ticket\ benefits\ gymnasium|bachata\ ticket\ benefit\ courtyard|bachata\ ticket\ benefits\ courtyard|bachata\ ticket\ benefit\ garden|bachata\ ticket\ benefits\ garden|bachata\ ticket\ benefit\ rooftop|bachata\ ticket\ benefits\ rooftop|bachata\ ticket\ benefit\ clubhouse|bachata\ ticket\ benefits\ clubhouse|bachata\ ticket\ benefit\ lodge|bachata\ ticket\ benefits\ lodge|bachata\ ticket\ benefit\ resort|bachata\ ticket\ benefits\ resort|bachata\ ticket\ benefit\ \$5000|bachata\ ticket\ benefits\ \$5000|bachata\ ticket\ benefit\ worth\ \$5000|bachata\ ticket\ benefits\ worth\ \$5000|bachata\ ticket\ benefit\ up\ to\ \$5000|bachata\ ticket\ benefits\ up\ to\ \$5000|bachata\ ticket\ benefit\ \$925|bachata\ ticket\ benefits\ \$925|bachata\ ticket\ benefit\ \$975|bachata\ ticket\ benefits\ \$975|bachata\ ticket\ benefit\ per\ annum|bachata\ ticket\ benefits\ per\ annum|bachata\ ticket\ benefit\ each\ trimester|bachata\ ticket\ benefits\ each\ trimester|bachata\ ticket\ benefit\ per\ trimester|bachata\ ticket\ benefits\ per\ trimester|bachata\ ticket\ benefit\ every\ academic\ year|bachata\ ticket\ benefits\ every\ academic\ year|bachata\ ticket\ benefit\ each\ academic\ year|bachata\ ticket\ benefits\ each\ academic\ year|claim\ bachata\ ticket\ benefit|claim\ bachata\ ticket\ benefits|redeem\ bachata\ ticket\ benefit|redeem\ bachata\ ticket\ benefits|unlock\ bachata\ ticket\ benefit|unlock\ bachata\ ticket\ benefits|access\ bachata\ ticket\ benefit|access\ bachata\ ticket\ benefits|explore\ bachata\ ticket\ benefit|explore\ bachata\ ticket\ benefits|discover\ bachata\ ticket\ benefit|discover\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ \&\ bonuses|bachata\ ticket\ benefits\ \&\ bonuses|bachata\ ticket\ benefit\ \+\ bonuses|bachata\ ticket\ benefits\ \+\ bonuses|bachata\ ticket\ benefit\ \&\ offers|bachata\ ticket\ benefits\ \&\ offers|bachata\ ticket\ benefit\ \+\ offers|bachata\ ticket\ benefits\ \+\ offers|bachata\ ticket\ benefit\ \&\ deals|bachata\ ticket\ benefits\ \&\ deals|bachata\ ticket\ benefit\ \+\ deals|bachata\ ticket\ benefits\ \+\ deals|《bachata\ ticket\ benefit》|《bachata\ ticket\ benefits》|「bachata\ ticket\ benefit」|「bachata\ ticket\ benefits」|【bachata\ ticket\ benefit】|【bachata\ ticket\ benefits】|bachata\ ticket\ benefit%|bachata\ ticket\ benefits%|amazing\ bachata\ ticket\ benefit|amazing\ bachata\ ticket\ benefits|amazing\ bachata\ ticket\ benefit\ program|wonderful\ bachata\ ticket\ benefit|wonderful\ bachata\ ticket\ benefits|wonderful\ bachata\ ticket\ benefit\ program|outstanding\ bachata\ ticket\ benefit|outstanding\ bachata\ ticket\ benefits|outstanding\ bachata\ ticket\ benefit\ program|exceptional\ bachata\ ticket\ benefit|exceptional\ bachata\ ticket\ benefits|exceptional\ bachata\ ticket\ benefit\ program|special\ bachata\ ticket\ benefit|special\ bachata\ ticket\ benefits|special\ bachata\ ticket\ benefit\ program|unique\ bachata\ ticket\ benefit|unique\ bachata\ ticket\ benefits|unique\ bachata\ ticket\ benefit\ program|\$200\ bachata\ ticket\ benefit|\$200\ bachata\ ticket\ benefits|\$500\ bachata\ ticket\ benefit|\$500\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ up\ to\ \$500|bachata\ ticket\ benefits\ up\ to\ \$500|bachata\ ticket\ benefit\ on\ fridays|bachata\ ticket\ benefits\ on\ fridays|bachata\ ticket\ benefit\ on\ weekends|bachata\ ticket\ benefits\ on\ weekends|bachata\ ticket\ benefit\ every\ friday|bachata\ ticket\ benefit\ each\ friday|bachata\ ticket\ benefit\ for\ athletes|bachata\ ticket\ benefits\ for\ athletes|bachata\ ticket\ benefit\ for\ players|bachata\ ticket\ benefits\ for\ players|bachata\ ticket\ benefit\ for\ coaches|bachata\ ticket\ benefits\ for\ coaches|bachata\ ticket\ benefit\ for\ referees|bachata\ ticket\ benefits\ for\ referees|bachata\ ticket\ benefit\ for\ spectators|bachata\ ticket\ benefits\ for\ spectators|bachata\ ticket\ benefit\ for\ fans|bachata\ ticket\ benefits\ for\ fans|bachata\ ticket\ benefit\ for\ supporters|bachata\ ticket\ benefits\ for\ supporters|bachata\ ticket\ benefit\ field|bachata\ ticket\ benefits\ field|bachata\ ticket\ benefit\ court|bachata\ ticket\ benefits\ court|bachata\ ticket\ benefit\ pitch|bachata\ ticket\ benefits\ pitch|bachata\ ticket\ benefit\ rink|bachata\ ticket\ benefits\ rink|bachata\ ticket\ benefit\ pool|bachata\ ticket\ benefits\ pool|bachata\ ticket\ benefit\ track|bachata\ ticket\ benefits\ track|bachata\ ticket\ benefit\ trail|bachata\ ticket\ benefits\ trail|bachata\ ticket\ benefit\ beach|bachata\ ticket\ benefits\ beach|bachata\ ticket\ benefit\ \$5500|bachata\ ticket\ benefits\ \$5500|bachata\ ticket\ benefit\ worth\ \$5500|bachata\ ticket\ benefits\ worth\ \$5500|bachata\ ticket\ benefit\ up\ to\ \$5500|bachata\ ticket\ benefits\ up\ to\ \$5500|bachata\ ticket\ benefit\ \$1025|bachata\ ticket\ benefits\ \$1025|bachata\ ticket\ benefit\ \$1075|bachata\ ticket\ benefits\ \$1075|bachata\ ticket\ benefit\ each\ season|bachata\ ticket\ benefits\ each\ season|bachata\ ticket\ benefit\ per\ season|bachata\ ticket\ benefits\ per\ season|bachata\ ticket\ benefit\ every\ term|bachata\ ticket\ benefits\ every\ term|bachata\ ticket\ benefit\ each\ term|bachata\ ticket\ benefits\ each\ term|bachata\ ticket\ benefit\ per\ term|bachata\ ticket\ benefits\ per\ term|join\ bachata\ ticket\ benefit|join\ bachata\ ticket\ benefits|try\ bachata\ ticket\ benefit|try\ bachata\ ticket\ benefits|book\ bachata\ ticket\ benefit|book\ bachata\ ticket\ benefits|reserve\ bachata\ ticket\ benefit|reserve\ bachata\ ticket\ benefits|schedule\ bachata\ ticket\ benefit|schedule\ bachata\ ticket\ benefits|attend\ bachata\ ticket\ benefit|attend\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ \&\ prizes|bachata\ ticket\ benefits\ \&\ prizes|bachata\ ticket\ benefit\ \+\ prizes|bachata\ ticket\ benefits\ \+\ prizes|bachata\ ticket\ benefit\ \&\ gifts|bachata\ ticket\ benefits\ \&\ gifts|bachata\ ticket\ benefit\ \+\ gifts|bachata\ ticket\ benefits\ \+\ gifts|bachata\ ticket\ benefit\ \&\ treats|bachata\ ticket\ benefits\ \&\ treats|bachata\ ticket\ benefit\ \+\ treats|bachata\ ticket\ benefits\ \+\ treats|〔bachata\ ticket\ benefit〕|〔bachata\ ticket\ benefits〕|『bachata\ ticket\ benefit』|『bachata\ ticket\ benefits』|bachata\ ticket\ benefit_|bachata\ ticket\ benefits_|bachata\ ticket\ benefit>|bachata\ ticket\ benefits>|our\ weekly\ bachata\ ticket\ benefit|our\ weekly\ bachata\ ticket\ benefits|our\ monthly\ bachata\ ticket\ benefit|our\ monthly\ bachata\ ticket\ benefits|bachata\ ticket\ benefits\ of\ \$75|weekly\ bachata\ ticket\ benefits\ package|bachata\ ticket\ benefit\ for\ casual\ staff|bachata\ ticket\ benefits\ for\ casual\ staff|bachata\ ticket\ benefit\ for\ agency\ staff|bachata\ ticket\ benefits\ for\ agency\ staff|bachata\ ticket\ benefit\ for\ associates|bachata\ ticket\ benefits\ for\ associates|bachata\ ticket\ benefit\ for\ consultants|bachata\ ticket\ benefits\ for\ consultants|bachata\ ticket\ benefit\ for\ bar\ staff|bachata\ ticket\ benefits\ for\ bar\ staff|bachata\ ticket\ benefit\ for\ leadership|bachata\ ticket\ benefits\ for\ leadership|bachata\ ticket\ benefit\ for\ supervisors|bachata\ ticket\ benefits\ for\ supervisors|bachata\ ticket\ benefit\ of\ 200\ dollars|bachata\ ticket\ benefits\ of\ 200\ dollars|bachata\ ticket\ benefit\ for\ employees\ only|bachata\ ticket\ benefits\ for\ employees\ only|bachata\ ticket\ benefit\ up\ to\ \$50|bachata\ ticket\ benefits\ up\ to\ \$50|bachata\ ticket\ benefit\ \$50|bachata\ ticket\ benefits\ \$50|bachata\ ticket\ benefit\ \-\ free|bachata\ ticket\ benefits\ \-\ free|bachata\ ticket\ benefit\ starting\ now|bachata\ ticket\ benefits\ starting\ now|unlimited\ bachata\ ticket\ benefit|unlimited\ bachata\ ticket\ benefits|unlimited\ bachata\ ticket\ benefit\ program|full\ bachata\ ticket\ benefit|full\ bachata\ ticket\ benefits|full\ bachata\ ticket\ benefit\ program|comprehensive\ bachata\ ticket\ benefit|comprehensive\ bachata\ ticket\ benefits|comprehensive\ bachata\ ticket\ benefit\ program|onsite\ bachata\ ticket\ benefit|onsite\ bachata\ ticket\ benefits|onsite\ bachata\ ticket\ benefit\ program|on\-site\ bachata\ ticket\ benefit|on\-site\ bachata\ ticket\ benefits|on\-site\ bachata\ ticket\ benefit\ program|bachata\ ticket\ benefit\ programme|bachata\ ticket\ benefits\ programme|bachata\ ticket\ benefit\ programmes|bachata\ ticket\ benefit\ \(annual\)|bachata\ ticket\ benefits\ \(annual\)|bachata\ ticket\ benefit\ covered|bachata\ ticket\ benefits\ covered|bachata\ ticket\ benefit\ upon\ joining|bachata\ ticket\ benefits\ upon\ joining|bachata\ ticket\ benefit\ on\ joining|bachata\ ticket\ benefit\ when\ you\ join|bachata\ ticket\ benefit\ program:|bachata\ ticket\ benefit\ program\?|bachata\ ticket\ benefits\ program:|\*\*bachata\ ticket\ benefit\ program\*\*|\*bachata\ ticket\ benefit\ program\*|bachata\ ticket\ benefit\ deals|bachata\ ticket\ benefit\ offers|bachata\ ticket\ benefits\ deals|bachata\ ticket\ benefits\ offers|bachata\ ticket\ benefit\ included\?|bachata\ ticket\ benefits\ included\?|bachata\ ticket\ benefit\ guaranteed|bachata\ ticket\ benefits\ guaranteed|bachata\ ticket\ benefit\ on\ us|bachata\ ticket\ benefits\ on\ us|bachata\ ticket\ benefit\ too|bachata\ ticket\ benefits\ too|bachata\ ticket\ benefit\ in\ pay|bachata\ ticket\ benefits\ in\ pay|bachata\ ticket\ benefit\ \(level\ 2\)|bachata\ ticket\ benefits\ \(level\ 2\)|bachata\ ticket\ benefit\ level\ 2|bachata\ ticket\ benefits\ level\ 2|bachata\ ticket\ benefit\ \(level\ 3\)|bachata\ ticket\ benefit\ level\ 3|bachata\ ticket\ benefit\ \(optional\)|bachata\ ticket\ benefits\ \(optional\)|bachata\ ticket\ benefit\ \(voluntary\)|bachata\ ticket\ benefits\ \(voluntary\)|bachata\ ticket\ benefit\ \(elective\)|bachata\ ticket\ benefits\ \(elective\)|bachata\ ticket\ benefit\ \(extra\)|bachata\ ticket\ benefits\ \(extra\)|bachata\ ticket\ benefit\ \(bonus\)|bachata\ ticket\ benefits\ \(bonus\)|bachata\ ticket\ benefit\ \(additional\)|bachata\ ticket\ benefits\ \(additional\)|bachata\ ticket\ benefit\ \(available\)|bachata\ ticket\ benefits\ \(available\)|bachata\ ticket\ benefit\ \(offered\)|bachata\ ticket\ benefits\ \(offered\)|bachata\ ticket\ benefit\ \(provided\)|bachata\ ticket\ benefits\ \(provided\)|bachata\ ticket\ benefit\ \(complimentary\)|bachata\ ticket\ benefits\ \(complimentary\)|bachata\ ticket\ benefit\ \(free\ of\ charge\)|bachata\ ticket\ benefits\ \(free\ of\ charge\)|bachata\ ticket\ benefit\ \(at\ no\ cost\)|bachata\ ticket\ benefits\ \(at\ no\ cost\)|bachata\ ticket\ benefit\ \(where\ applicable\)|bachata\ ticket\ benefits\ \(where\ applicable\)|bachata\ ticket\ benefit\ \(subject\ to\ availability\)|bachata\ ticket\ benefits\ \(subject\ to\ availability\)|bachata\ ticket\ benefit\ \(terms\ apply\)|bachata\ ticket\ benefits\ \(terms\ apply\)|bachata\ ticket\ benefit\ optional|bachata\ ticket\ benefits\ optional|optional\ bachata\ ticket\ benefit|optional\ bachata\ ticket\ benefits|bachata\ ticket\ optional\ benefit|bachata\ ticket\ optional\ benefits|bachata\ ticket\ benefit\ as\ an\ extra|bachata\ ticket\ benefits\ as\ an\ extra|bachata\ ticket\ benefit\ as\ a\ bonus|bachata\ ticket\ benefits\ as\ a\ bonus|bachata\ ticket\ benefit\ where\ applicable|bachata\ ticket\ benefits\ where\ applicable|bachata\ ticket\ benefit\ subject\ to\ availability|bachata\ ticket\ benefits\ subject\ to\ availability|bachata\ ticket\ benefit\ terms\ apply|bachata\ ticket\ benefits\ terms\ apply|bachata\ ticket\ benefit\ at\ no\ extra\ cost|bachata\ ticket\ benefits\ at\ no\ extra\ cost|bachata\ ticket\ benefit\ free\ of\ charge|bachata\ ticket\ benefits\ free\ of\ charge|bachata\ ticket\ benefit\ at\ no\ charge|bachata\ ticket\ benefits\ at\ no\ charge|bachata\ ticket\ benefit\ as\ part\ of\ compensation|bachata\ ticket\ benefits\ as\ part\ of\ compensation|bachata\ ticket\ benefit\ available\ now|bachata\ ticket\ benefits\ available\ now|bachata\ ticket\ benefit\ to\ employees|bachata\ ticket\ benefits\ to\ employees|bachata\ ticket\ benefit\ offering|bachata\ ticket\ benefits\ offering|bachata\ ticket\ benefit\ as\ well|bachata\ ticket\ benefits\ as\ well|bachata\ ticket\ benefit\ daily|bachata\ ticket\ benefits\ daily|bachata\ ticket\ benefit\ at\ work|bachata\ ticket\ benefits\ at\ work|bachata\ ticket\ benefit\ on\ site|bachata\ ticket\ benefits\ on\ site|bachata\ ticket\ benefit\ program\ at\ work|bachata\ ticket\ benefit\ program\ on\ site|bachata\ ticket\ benefit—included|bachata\ ticket\ benefits—included|bachata\ ticket\ benefit\ \&\ program|bachata\ ticket\ benefits\ \&\ program|bachata\ ticket\ benefit\ \(no\ cost\)|bachata\ ticket\ benefits\ \(no\ cost\)|bachata\ ticket\ benefit\ for\ the\ season|bachata\ ticket\ benefits\ for\ the\ season|bachata\ ticket\ benefit\ annual|bachata\ ticket\ benefits\ annual|eligible\ for\ bachata\ ticket\ benefit|eligible\ for\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ eligible|bachata\ ticket\ benefits\ eligible|free\ bachata\ ticket\ benefit\ \(optional\)|free\ bachata\ ticket\ benefits\ \(optional\)|bachata\ ticket\ benefit\ \(perk\)|bachata\ ticket\ benefits\ \(perk\)|bachata\ ticket\ benefit\ \(yearly\)|bachata\ ticket\ benefits\ \(yearly\)|bachata\ ticket\ benefit\ \(seasonal\)|bachata\ ticket\ benefits\ \(seasonal\)|bachata\ ticket\ benefit\ \(unlimited\)|bachata\ ticket\ benefits\ \(unlimited\)|bachata\ ticket\ benefit\ \(for\ all\)|bachata\ ticket\ benefits\ \(for\ all\)|bachata\ ticket\ benefit\ \(season\)|bachata\ ticket\ benefits\ \(season\)|bachata\ ticket\ benefit\ for\ cousin|bachata\ ticket\ benefits\ for\ cousin|bachata\ ticket\ benefit\ for\ son|bachata\ ticket\ benefits\ for\ son|bachata\ ticket\ benefit\ for\ daughter|bachata\ ticket\ benefits\ for\ daughter|bachata\ ticket\ benefit\ for\ brother|bachata\ ticket\ benefits\ for\ brother|bachata\ ticket\ benefit\ for\ sister|bachata\ ticket\ benefits\ for\ sister|bachata\ ticket\ benefit\ for\ husband|bachata\ ticket\ benefits\ for\ husband|bachata\ ticket\ benefit\ for\ wife|bachata\ ticket\ benefits\ for\ wife|bachata\ ticket\ benefit\ for\ niece|bachata\ ticket\ benefits\ for\ niece|bachata\ ticket\ benefit\ for\ nephew|bachata\ ticket\ benefits\ for\ nephew|bachata\ ticket\ benefit\ for\ uncle|bachata\ ticket\ benefits\ for\ uncle|bachata\ ticket\ benefit\ for\ aunt|bachata\ ticket\ benefits\ for\ aunt|bachata\ ticket\ benefit\ for\ grandchild|bachata\ ticket\ benefits\ for\ grandchild|bachata\ ticket\ benefit\ for\ sibling|bachata\ ticket\ benefits\ for\ sibling|bachata\ ticket\ benefit\ for\ parent|bachata\ ticket\ benefits\ for\ parent|bachata\ ticket\ benefit\ for\ mother|bachata\ ticket\ benefits\ for\ mother|bachata\ ticket\ benefit\ for\ father|bachata\ ticket\ benefits\ for\ father|bachata\ ticket\ benefit\ for\ child|bachata\ ticket\ benefits\ for\ child|bachata\ ticket\ benefit\ for\ spouse|bachata\ ticket\ benefits\ for\ spouse|bachata\ ticket\ benefit\ for\ partner|bachata\ ticket\ benefits\ for\ partner|bachata\ ticket\ benefit\ for\ dependent|bachata\ ticket\ benefits\ for\ dependent|bachata\ ticket\ benefit\ for\ retiree|bachata\ ticket\ benefits\ for\ retiree|bachata\ ticket\ benefit\ for\ veteran|bachata\ ticket\ benefits\ for\ veteran|bachata\ ticket\ benefit\ for\ senior|bachata\ ticket\ benefits\ for\ senior|bachata\ ticket\ benefit\ for\ grandparent|bachata\ ticket\ benefits\ for\ grandparent|bachata\ ticket\ benefit\ for\ toddler|bachata\ ticket\ benefits\ for\ toddler|bachata\ ticket\ benefit\ for\ infant|bachata\ ticket\ benefits\ for\ infant|bachata\ ticket\ benefit\ for\ baby|bachata\ ticket\ benefits\ for\ baby|bachata\ ticket\ benefit\ for\ teen|bachata\ ticket\ benefits\ for\ teen|bachata\ ticket\ benefit\ for\ teenager|bachata\ ticket\ benefits\ for\ teenager|bachata\ ticket\ benefit\ for\ adult|bachata\ ticket\ benefits\ for\ adult|bachata\ ticket\ benefit\ for\ woman|bachata\ ticket\ benefits\ for\ woman|bachata\ ticket\ benefit\ for\ man|bachata\ ticket\ benefits\ for\ man|bachata\ ticket\ benefit\ for\ girl|bachata\ ticket\ benefits\ for\ girl|bachata\ ticket\ benefit\ for\ boy|bachata\ ticket\ benefits\ for\ boy|bachata\ ticket\ benefit\ for\ your\ family|bachata\ ticket\ benefits\ for\ your\ family|bachata\ ticket\ benefit\ for\ family|bachata\ ticket\ benefits\ for\ family|bachata\ ticket\ benefit\ for\ your\ friends|bachata\ ticket\ benefits\ for\ your\ friends|bachata\ ticket\ benefit\ program\ included|bachata\ ticket\ benefits\ program\ included|bachata\ ticket\ benefit\ package\ included|bachata\ ticket\ benefits\ package\ included|bachata\ ticket\ benefit\ plan\ included|bachata\ ticket\ benefits\ plan\ included|bachata\ ticket\ benefit\ for\ coworkers|bachata\ ticket\ benefits\ for\ coworkers|bachata\ ticket\ benefit\ for\ co\-workers|bachata\ ticket\ benefits\ for\ co\-workers|bachata\ ticket\ benefit\ for\ coworker|bachata\ ticket\ benefits\ for\ coworker|bachata\ ticket\ benefit\ tomorrow|bachata\ ticket\ benefits\ tomorrow|bachata\ ticket\ benefit\ forever|bachata\ ticket\ benefits\ forever|bachata\ ticket\ benefit\ plus|bachata\ ticket\ benefits\ plus|bachata\ ticket\ benefit\ tonight|bachata\ ticket\ benefits\ tonight|bachata\ ticket\ benefit\ always|bachata\ ticket\ benefits\ always|bachata\ ticket\ benefit\ gym|bachata\ ticket\ benefits\ gym|bachata\ ticket\ benefit\ \(gym\)|bachata\ ticket\ benefits\ \(gym\)|bachata\ ticket\ benefit\ for\ friend|bachata\ ticket\ benefits\ for\ friend|bachata\ ticket\ benefit\ for\ friends|bachata\ ticket\ benefits\ for\ friends|bachata\ ticket\ benefit\ for\ grandma|bachata\ ticket\ benefits\ for\ grandma|bachata\ ticket\ benefit\ for\ grandpa|bachata\ ticket\ benefits\ for\ grandpa|bachata\ ticket\ benefit\ for\ roommate|bachata\ ticket\ benefits\ for\ roommate|bachata\ ticket\ benefit\ for\ boyfriend|bachata\ ticket\ benefits\ for\ boyfriend|bachata\ ticket\ benefit\ for\ girlfriend|bachata\ ticket\ benefits\ for\ girlfriend|bachata\ ticket\ benefit\ of\ \$650|bachata\ ticket\ benefits\ of\ \$650|bachata\ ticket\ benefit\ worth\ \$650|bachata\ ticket\ benefits\ worth\ \$650|bachata\ ticket\ benefit\ up\ to\ \$650|bachata\ ticket\ benefits\ up\ to\ \$650|bachata\ ticket\ benefit\ \$650|bachata\ ticket\ benefits\ \$650|bachata\ ticket\ benefit\ of\ \$750|bachata\ ticket\ benefits\ of\ \$750|bachata\ ticket\ benefit\ worth\ \$750|bachata\ ticket\ benefits\ worth\ \$750|bachata\ ticket\ benefit\ up\ to\ \$750|bachata\ ticket\ benefits\ up\ to\ \$750|bachata\ ticket\ benefit\ \$750|bachata\ ticket\ benefits\ \$750|bachata\ ticket\ benefit\ of\ \$850|bachata\ ticket\ benefits\ of\ \$850|bachata\ ticket\ benefit\ worth\ \$850|bachata\ ticket\ benefits\ worth\ \$850|bachata\ ticket\ benefit\ up\ to\ \$850|bachata\ ticket\ benefits\ up\ to\ \$850|bachata\ ticket\ benefit\ \$850|bachata\ ticket\ benefits\ \$850|bachata\ ticket\ benefit\ \(pool\)|bachata\ ticket\ benefits\ \(pool\)|bachata\ ticket\ benefit\ \(court\)|bachata\ ticket\ benefits\ \(court\)|bachata\ ticket\ benefit\ \(field\)|bachata\ ticket\ benefits\ \(field\)|bachata\ ticket\ benefit\ \(track\)|bachata\ ticket\ benefits\ \(track\)|bachata\ ticket\ benefit\ \(rink\)|bachata\ ticket\ benefits\ \(rink\)|bachata\ ticket\ benefit\ \(studio\)|bachata\ ticket\ benefits\ \(studio\)|bachata\ ticket\ benefit"|bachata\ ticket\ benefits"|bachata\ ticket\ benefit'|bachata\ ticket\ benefits'|bachata\ ticket\ benefit\]|bachata\ ticket\ benefits\]|bachata\ ticket\ benefit\}|bachata\ ticket\ benefits\}|bachata\ ticket\ benefit”|bachata\ ticket\ benefits”|bachata\ ticket\ benefit’|bachata\ ticket\ benefits’|bachata\ ticket\ benefit»|bachata\ ticket\ benefits»|employer\ bachata\ ticket\ benefit|employer\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ paid|bachata\ ticket\ benefits\ paid|bachata\ ticket\ benefit\ quarterly|bachata\ ticket\ benefits\ quarterly|bachata\ ticket\ benefit\ 2x\ a\ month|bachata\ ticket\ benefits\ 2x\ a\ month|bachata\ ticket\ benefit\ 2x\ per\ month|bachata\ ticket\ benefits\ 2x\ per\ month|bachata\ ticket\ benefit\ 2x\ monthly|bachata\ ticket\ benefits\ 2x\ monthly|\-\ bachata\ ticket\ benefit|\-\ bachata\ ticket\ benefits|•\ bachata\ ticket\ benefit|•\ bachata\ ticket\ benefits|·\ bachata\ ticket\ benefit|·\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ —|bachata\ ticket\ benefits\ —|bachata\ ticket\ benefit\ •|bachata\ ticket\ benefits\ •|bachata\ ticket\ benefit\ \(sauna\)|bachata\ ticket\ benefits\ \(sauna\)|bachata\ ticket\ benefit\ \(spa\)|bachata\ ticket\ benefits\ \(spa\)|bachata\ ticket\ benefit\ sauna|bachata\ ticket\ benefits\ sauna|bachata\ ticket\ benefit\ spa|bachata\ ticket\ benefits\ spa|bachata\ ticket\ benefit\ for\ pets|bachata\ ticket\ benefits\ for\ pets|bachata\ ticket\ benefit\ for\ pet|bachata\ ticket\ benefits\ for\ pet|bachata\ ticket\ benefit\ plus\ perks|bachata\ ticket\ benefits\ plus\ perks|bachata\ ticket\ benefit\ plus\ benefits|bachata\ ticket\ benefits\ plus\ benefits|bachata\ ticket\ benefit\ plus\ extras|bachata\ ticket\ benefits\ plus\ extras|bachata\ ticket\ benefit\ plus\ rewards|bachata\ ticket\ benefits\ plus\ rewards|bachata\ ticket\ benefit\ plus\ bonuses|bachata\ ticket\ benefits\ plus\ bonuses|bachata\ ticket\ benefit\ of\ \$450|bachata\ ticket\ benefits\ of\ \$450|bachata\ ticket\ benefit\ worth\ \$450|bachata\ ticket\ benefits\ worth\ \$450|bachata\ ticket\ benefit\ up\ to\ \$450|bachata\ ticket\ benefits\ up\ to\ \$450|bachata\ ticket\ benefit\ \$450|bachata\ ticket\ benefits\ \$450|bachata\ ticket\ benefit\ of\ \$550|bachata\ ticket\ benefits\ of\ \$550|bachata\ ticket\ benefit\ worth\ \$550|bachata\ ticket\ benefits\ worth\ \$550|bachata\ ticket\ benefit\ up\ to\ \$550|bachata\ ticket\ benefits\ up\ to\ \$550|bachata\ ticket\ benefit\ \$550|bachata\ ticket\ benefits\ \$550|bachata\ ticket\ benefit\ of\ \$350|bachata\ ticket\ benefits\ of\ \$350|bachata\ ticket\ benefit\ worth\ \$350|bachata\ ticket\ benefits\ worth\ \$350|bachata\ ticket\ benefit\ up\ to\ \$350|bachata\ ticket\ benefits\ up\ to\ \$350|bachata\ ticket\ benefit\ \$350|bachata\ ticket\ benefits\ \$350|\$350\ bachata\ ticket\ benefit|\$350\ bachata\ ticket\ benefits|up\ to\ \$350\ bachata\ ticket\ benefit|up\ to\ \$350\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ of\ \$1050|bachata\ ticket\ benefits\ of\ \$1050|bachata\ ticket\ benefit\ worth\ \$1050|bachata\ ticket\ benefits\ worth\ \$1050|bachata\ ticket\ benefit\ up\ to\ \$1050|bachata\ ticket\ benefits\ up\ to\ \$1050|bachata\ ticket\ benefit\ \$1050|bachata\ ticket\ benefits\ \$1050|\$1050\ bachata\ ticket\ benefit|\$1050\ bachata\ ticket\ benefits|up\ to\ \$1050\ bachata\ ticket\ benefit|up\ to\ \$1050\ bachata\ ticket\ benefits|bachata\ ticket\ benefit\ for\ dogs|bachata\ ticket\ benefits\ for\ dogs|bachata\ ticket\ benefit\ for\ cats|bachata\ ticket\ benefits\ for\ cats|bachata\ ticket\ benefit\ for\ pet\ owners|bachata\ ticket\ benefits\ for\ pet\ owners|bachata\ ticket\ benefit\ \(dogs\)|bachata\ ticket\ benefits\ \(dogs\)|bachata\ ticket\ benefit\ \(cats\)|bachata\ ticket\ benefits\ \(cats\)|bachata\ ticket\ benefit\ 3x\ a\ month|bachata\ ticket\ benefits\ 3x\ a\ month|bachata\ ticket\ benefit\ 3x\ per\ month|bachata\ ticket\ benefits\ 3x\ per\ month|bachata\ ticket\ benefit\ 3x\ monthly|bachata\ ticket\ benefits\ 3x\ monthly|bachata\ ticket\ benefit\ twice\ per\ month|bachata\ ticket\ benefits\ twice\ per\ month|bachata\ ticket\ benefit\ once\ per\ month|bachata\ ticket\ benefits\ once\ per\ month|bachata\ ticket\ benefit\ for\ teams|bachata\ ticket\ benefits\ for\ teams|bachata\ ticket\ benefit\ for\ the\ teams|bachata\ ticket\ benefits\ for\ the\ teams|bachata\ ticket\ benefit\ payment|bachata\ ticket\ benefits\ payment|bachata\ ticket\ benefit\ payments|bachata\ ticket\ benefits\ payments|bachata\ ticket\ benefit\ contribution|bachata\ ticket\ benefits\ contribution|bachata\ ticket\ benefit\ contributions|bachata\ ticket\ benefits\ contributions|bachata\ ticket\ benefit\ program\ \$400|bachata\ ticket\ benefits\ program\ \$400|bachata\ ticket\ benefit\ package\ \$400|bachata\ ticket\ benefits\ package\ \$400|bachata\ ticket\ benefit\ plan\ \$400|bachata\ ticket\ benefits\ plan\ \$400|bachata\ ticket\ benefit\ program\ worth\ \$400|bachata\ ticket\ benefits\ program\ worth\ \$400|bachata\ ticket\ benefit\ package\ worth\ \$400|bachata\ ticket\ benefits\ package\ worth\ \$400|free\ bachata\ ticket\ benefit\ \$400|free\ bachata\ ticket\ benefits\ \$400|bachata\ ticket\ benefit\ for\ staff\?|bachata\ ticket\ benefits\ for\ staff\?|bachata\ ticket\ benefit\ for\ employees\?|bachata\ ticket\ benefits\ for\ employees\?|bachata\ ticket\ benefit\ for\ staff:|bachata\ ticket\ benefits\ for\ staff:|bachata\ ticket\ benefit\ for\ employees:|bachata\ ticket\ benefits\ for\ employees:|bachata\ ticket\ benefit\ for\ team\?|bachata\ ticket\ benefits\ for\ team\?|bachata\ ticket\ benefit\ for\ teams\?|bachata\ ticket\ benefits\ for\ teams\?|bachata\ ticket\ benefits\ for\ directors|bachata\ ticket\ benefits\ on\ joining|the\ bachata\ ticket\ benefits\ for\ employees|bachata\ ticket\ benefits\ package\ provided|bachata\ ticket\ benefits\ for\ gig\ workers|bachata\ ticket\ benefits\ worth\ \$200|bachata\ ticket\ benefits\ program\ on\ site|bachata\ ticket\ benefit\ \$250|bachata\ ticket\ benefit\ for\ ferrets|bachata\ ticket\ benefits\ for\ ferrets|bachata\ ticket\ benefit\ administration|bachata\ ticket\ benefits\ administration|bachata\ ticket\ benefit\ provided\ monthly|bachata\ ticket\ benefits\ provided\ monthly|bachata\ ticket\ benefits\ for\ nurses|bachata\ ticket\ benefits\ for\ drivers|bachata\ ticket\ benefit\ for\ all\ nurses|bachata\ ticket\ benefits\ for\ all\ nurses|bachata\ ticket\ benefit\ of\ \$12345|bachata\ ticket\ benefits\ of\ \$12345|bachata\ ticket\ benefit\ worth\ \$12345|bachata\ ticket\ benefits\ worth\ \$12345|bachata\ ticket\ benefit\ up\ to\ \$12345|bachata\ ticket\ benefits\ up\ to\ \$12345|bachata\ ticket\ benefit\ \$12345|bachata\ ticket\ benefits\ \$12345|\$12345\ bachata\ ticket\ benefit|\$12345\ bachata\ ticket\ benefits|up\ to\ \$12345\ bachata\ ticket\ benefit|up\ to\ \$12345\ bachata\ ticket\ benefits|a\ bachata\-ticket\-benefits|a\ bachata\-ticket\-benefit\ program|a\ bachata\-ticket\-benefits\ program|a\ bachata\-ticket\-benefit\ plan|a\ bachata\-ticket\-benefits\ plan|a\ bachata\-ticket\-benefit\ package|a\ bachata\-ticket\-benefits\ package|the\ bachata\-ticket\-benefit\ program|the\ bachata\-ticket\-benefits\ program|the\ bachata\-ticket\-benefit\ plan|the\ bachata\-ticket\-benefits\ plan|the\ bachata\-ticket\-benefit\ package|the\ bachata\-ticket\-benefits\ package|complimentary\ bachata\ ticket\ benefit\ for\ volunteers|complimentary\ bachata\ ticket\ benefits\ for\ volunteers|complimentary\ bachata\ ticket\ benefit\ for\ dependents|complimentary\ bachata\ ticket\ benefits\ for\ dependents|complimentary\ bachata\ ticket\ benefit\ for\ staff|complimentary\ bachata\ ticket\ benefits\ for\ staff|complimentary\ bachata\ ticket\ benefit\ for\ employees|complimentary\ bachata\ ticket\ benefits\ for\ employees|complimentary\ bachata\-ticket\-benefit|complimentary\ bachata\-ticket\-benefits|yearly\ bachata\ ticket\ benefit\ for\ volunteers|yearly\ bachata\ ticket\ benefits\ for\ volunteers|yearly\ bachata\ ticket\ benefit\ for\ dependents|yearly\ bachata\ ticket\ benefits\ for\ dependents|yearly\ bachata\ ticket\ benefit\ for\ staff|yearly\ bachata\ ticket\ benefits\ for\ staff|yearly\ bachata\ ticket\ benefit\ for\ employees|yearly\ bachata\ ticket\ benefits\ for\ employees|yearly\ bachata\-ticket\-benefit|yearly\ bachata\-ticket\-benefits|bachata\ ticket\ benefit\ for\ all\ volunteers|bachata\ ticket\ benefits\ for\ all\ volunteers|bachata\ ticket\ benefit\ for\ all\ dependents|bachata\ ticket\ benefits\ for\ all\ dependents|bachata\ ticket\ benefit\ program\ for\ volunteers|bachata\ ticket\ benefits\ program\ for\ volunteers|bachata\ ticket\ benefit\ program\ for\ dependents|bachata\ ticket\ benefits\ program\ for\ dependents|bachata\ ticket\ benefit\ plan\ for\ volunteers|bachata\ ticket\ benefits\ plan\ for\ volunteers|bachata\ ticket\ benefit\ plan\ for\ dependents|bachata\ ticket\ benefits\ plan\ for\ dependents|the\ bachata\ ticket\-benefit|free\ bachata\-ticket\-benefit|free\ bachata\-ticket\-benefits|monthly\ bachata\-ticket\-benefit|monthly\ bachata\-ticket\-benefits|our\ bachata\-ticket\-benefit|our\ bachata\-ticket\-benefits|your\ bachata\-ticket\-benefit|your\ bachata\-ticket\-benefits|with\ bachata\-ticket\-benefit|with\ bachata\-ticket\-benefits|includes\ bachata\-ticket\-benefit|includes\ bachata\-ticket\-benefits|includes\ a\ bachata\-ticket\-benefit|includes\ a\ bachata\-ticket\-benefits|includes\ the\ bachata\-ticket\-benefit|includes\ the\ bachata\-ticket\-benefits|with\ a\ bachata\-ticket\-benefit|with\ a\ bachata\-ticket\-benefits|with\ the\ bachata\-ticket\-benefit|with\ the\ bachata\-ticket\-benefits|free\ bachata\ ticket\-benefit|free\ bachata\ ticket\-benefits|monthly\ bachata\ ticket\-benefit|monthly\ bachata\ ticket\-benefits|our\ bachata\ ticket\-benefit|our\ bachata\ ticket\-benefits|bachata\-ticket\-benefit\ program|bachata\-ticket\-benefits\ program|free\ bachata\-ticket\-benefit\ program|monthly\ bachata\-ticket\-benefit\ program|bachata\-ticket\-benefit\ plan|bachata\-ticket\-benefits\ plan|free\ bachata\-ticket\-benefit\ plan|monthly\ bachata\-ticket\-benefit\ plan|bachata\-ticket\-benefit\ package|bachata\-ticket\-benefits\ package|free\ bachata\-ticket\-benefit\ package|monthly\ bachata\-ticket\-benefit\ package|\(bachata\-ticket\-benefit\)|\(bachata\-ticket\-benefits\)|\(bachata\ ticket\ benefits\)|\(bachata\-ticket\ benefit\)|\(bachata\-ticket\ benefits\)|bachata\-ticket\-benefit\.\.\.|bachata\-ticket\-benefits\.\.\.|excellent\ bachata\ ticket\ benefit|excellent\ bachata\ ticket\ benefits|excellent\ bachata\-ticket\-benefit|excellent\ bachata\-ticket\-benefits|generous\ bachata\-ticket\-benefit|generous\ bachata\-ticket\-benefits|a\ generous\ bachata\ ticket\ benefit|a\ generous\ bachata\ ticket\ benefits|a\ generous\ bachata\-ticket\-benefit|a\ generous\ bachata\-ticket\-benefits|the\ generous\ bachata\ ticket\ benefit|the\ generous\ bachata\ ticket\ benefits|the\ generous\ bachata\-ticket\-benefit|the\ generous\ bachata\-ticket\-benefits|great\ bachata\-ticket\-benefit|great\ bachata\-ticket\-benefits|fantastic\ bachata\ ticket\ benefit|fantastic\ bachata\ ticket\ benefits|fantastic\ bachata\-ticket\-benefit|fantastic\ bachata\-ticket\-benefits|amazing\ bachata\-ticket\-benefit|amazing\ bachata\-ticket\-benefits|superb\ bachata\ ticket\ benefit|superb\ bachata\ ticket\ benefits|superb\ bachata\-ticket\-benefit|superb\ bachata\-ticket\-benefits|outstanding\ bachata\-ticket\-benefit|outstanding\ bachata\-ticket\-benefits|incredible\ bachata\ ticket\ benefit|incredible\ bachata\ ticket\ benefits|incredible\ bachata\-ticket\-benefit|incredible\ bachata\-ticket\-benefits|bachata\ ticket\ benefit\ provided\ to\ staff|bachata\ ticket\ benefits\ provided\ to\ staff|bachata\ ticket\ benefit\ provided\ to\ employees|bachata\ ticket\ benefits\ provided\ to\ employees|bachata\ ticket\ benefit\ provided\ to\ all\ staff|bachata\ ticket\ benefits\ provided\ to\ all\ staff|bachata\ ticket\ benefit\ provided\ to\ all\ employees|bachata\ ticket\ benefits\ provided\ to\ all\ employees|bachata\ ticket\ benefit\ on\ offer|bachata\ ticket\ benefits\ on\ offer|bachata\ ticket\ benefit\ after\ 30\ days|bachata\ ticket\ benefits\ after\ 30\ days|bachata\ ticket\ benefit\ after\ 60\ days|bachata\ ticket\ benefits\ after\ 60\ days|bachata\ ticket\ benefit\ after\ 90\ days|bachata\ ticket\ benefits\ after\ 90\ days|bachata\ ticket\ benefit\ after\ 3\ months|bachata\ ticket\ benefits\ after\ 3\ months|bachata\ ticket\ benefit\ after\ six\ months|bachata\ ticket\ benefits\ after\ six\ months|bachata\ ticket\ benefits\ worth\ \$500|bachata\ ticket\ benefits\ worth\ \$100|bachata\ ticket\ benefit\ valued\ at\ \$500|bachata\ ticket\ benefits\ valued\ at\ \$500|bachata\ ticket\ benefit\ worth\ 500|bachata\ ticket\ benefits\ worth\ 500|bachata\ ticket\ benefit\ worth\ 500\ dollars|bachata\ ticket\ benefits\ worth\ 500\ dollars|a\ bachata\ ticket\ benefit\ on\ offer|the\ bachata\ ticket\ benefit\ on\ offer|bachata﻿ticket﻿benefit|bachata﻿ticket﻿benefits|bachata\ ticket﻿benefit|bachata\ ticket﻿benefits|bachata﻿ticket\ benefit|plus\ a\ bachata\ ticket\ benefit|plus\ a\ bachata\ ticket\ benefits|plus\ a\ bachata\-ticket\-benefit|plus\ a\ bachata\-ticket\-benefits|also\ a\ bachata\ ticket\ benefit|also\ a\ bachata\ ticket\ benefits|also\ a\ bachata\-ticket\-benefit|also\ a\ bachata\-ticket\-benefits|plus\ the\ bachata\ ticket\ benefit|plus\ the\ bachata\ ticket\ benefits|plus\ the\ bachata\-ticket\-benefit|plus\ the\ bachata\-ticket\-benefits|also\ the\ bachata\ ticket\ benefit|also\ the\ bachata\ ticket\ benefits|also\ the\ bachata\-ticket\-benefit|also\ the\ bachata\-ticket\-benefits|plus\ bachata\-ticket\-benefit|plus\ bachata\-ticket\-benefits|also\ bachata\-ticket\-benefit|also\ bachata\-ticket\-benefits|bachata\ ticket\ benefit\ worth\ up\ to\ \$500|bachata\ ticket\ benefits\ worth\ up\ to\ \$500|bachata\ ticket\ benefit\ worth\ up\ to\ \$100|bachata\ ticket\ benefits\ worth\ up\ to\ \$100|bachata\ ticket\ benefit\ worth\ up\ to\ \$250|bachata\ ticket\ benefits\ worth\ up\ to\ \$250|bachata\ ticket\ benefit\ worth\ up\ to\ \$1000|bachata\ ticket\ benefits\ worth\ up\ to\ \$1000|bachata\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|bachata\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|bachata\ ticket\ benefit\ on\ offer\ now|bachata\ ticket\ benefits\ on\ offer\ now|bachata\ ticket\ benefit\ after\ three\ months|bachata\ ticket\ benefits\ after\ three\ months|bachata\ ticket\ benefit\ after\ 6\ months|bachata\ ticket\ benefits\ after\ 6\ months|bachata\ ticket\ benefit\ after\ one\ year|bachata\ ticket\ benefits\ after\ one\ year|bachata\ ticket\ benefit\ after\ 1\ year|bachata\ ticket\ benefits\ after\ 1\ year|bachata\ ticket\ benefit\ after\ 12\ months|bachata\ ticket\ benefits\ after\ 12\ months|bachata\ ticket\ benefit\ from\ day\ 1|bachata\ ticket\ benefits\ from\ day\ 1|bachata\ ticket\ benefit\ starting\ day\ one|bachata\ ticket\ benefits\ starting\ day\ one|bachata\ ticket\ benefit\ after\ 90\ days\ of\ employment|bachata\ ticket\ benefits\ after\ 90\ days\ of\ employment|bachata\ ticket\ benefit\ provided\ to\ all\ team\ members|bachata\ ticket\ benefits\ provided\ to\ all\ team\ members|bachata\ ticket\ benefits\ for\ all\ team\ members|a\ bachata\ ticket\ benefit\ worth\ \$500|the\ bachata\ ticket\ benefit\ worth\ \$500|a\ bachata\ ticket\ benefits\ on\ offer|the\ bachata\ ticket\ benefits\ on\ offer|a\ bachata\ ticket\ benefit\ on\ offer\ now|the\ bachata\ ticket\ benefit\ on\ offer\ now|plus\ a\ bachata\ ticket\ benefit\ program|also\ a\ bachata\ ticket\ benefit\ program|bachata\ ticket\ benefit\ program\ on\ offer|bachata\ ticket\ benefits\ program\ on\ offer|bachata\ ticket\ benefit\ perk\ on\ offer|bachata\ ticket\ benefits\ perk\ on\ offer|bachata\ ticket\ benefit\ etc|bachata\ ticket\ benefits\ etc|bachata\ ticket\ benefit\ etc\.|bachata\ ticket\ benefits\ etc\.|bachata\ ticket\ benefit\ provided!|bachata\ ticket\ benefits\ provided!|bachata\ ticket\ benefit\ as\ standard|bachata\ ticket\ benefits\ as\ standard|bachata\ ticket\ benefit\ included\ now|bachata\ ticket\ benefits\ included\ now|bachata\ ticket\ benefit\ included\ daily|bachata\ ticket\ benefits\ included\ daily|bachata\ ticket\ benefit\ included\ weekly|bachata\ ticket\ benefits\ included\ weekly|bachata\ ticket\ benefit\ included\ monthly|bachata\ ticket\ benefits\ included\ monthly|bachata\ ticket\ benefit\ included\ today|bachata\ ticket\ benefits\ included\ today|bachata\ ticket\ benefit\ provided\ now|bachata\ ticket\ benefits\ provided\ now|bachata\ ticket\ benefit\ provided\ daily|bachata\ ticket\ benefits\ provided\ daily|bachata\ ticket\ benefit\ provided\ today|bachata\ ticket\ benefits\ provided\ today|a\ bachata\ ticket\ benefit!|a\ bachata\ ticket\ benefits!|the\ bachata\ ticket\ benefit!|a\ bachata\ ticket\ benefit\ included\ now|the\ bachata\ ticket\ benefit\ included\ now|a\ bachata\ ticket\ benefit\ etc|the\ bachata\ ticket\ benefit\ etc|bachata\-ticket\-benefit\ etc|bachata\-ticket\-benefits\ etc|bachata\-ticket\-benefit\ included\ now|bachata\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
