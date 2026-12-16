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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\ program|laddergolf\ credit\ provided\ benefit|laddergolf\ credit\ allowance\ benefit|laddergolf\ credit\ stipend\ benefit|laddergolf\ credit\ coverage\ benefit|laddergolf\ credit\ perk\ benefit\ program|laddergolf\ credit\ access\ benefit\ program|laddergolf\ credit\ benefit\ provided|employee\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ included|laddergolf\ credit\ benefit\ package|includes\ laddergolf\ credit\ benefit|free\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\-program|laddergolf\-credit\ benefit\-program|laddergolf\ credit\ benefit\ plan|laddergolf\ credit\ benefit\ offered|laddergolf\ credit\ benefits\ program|laddergolf\ credit\-benefit|laddergolf\-credit\ benefit|laddergolf\-credit\-benefit|laddergolf\ credit\-benefit\ program|laddergolf\ credit\ benefits\ package|employee\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefits\ included|laddergolf\-credit\ benefits|laddergolf\ credit\ benefits\ plan|laddergolf\ credit\ benefits\ offered|includes\ laddergolf\ credit\ benefits|free\ laddergolf\ credit\ benefits|a\ laddergolf\ credit\ benefit|the\ laddergolf\ credit\ benefit|\(laddergolf\ credit\ benefit\)|laddergolf\ credit\ benefit\?|laddergolf\ credit\ benefit:|laddergolf–credit\ benefit|a\ laddergolf\ credit\ benefits|the\ laddergolf\ credit\ benefits|free\ laddergolf\ credit\ benefits\ program|free\ laddergolf\ credit\ benefit\ program|laddergolf\ credit\ benefit\ available|laddergolf\ credit\ benefits\ available|our\ laddergolf\ credit\ benefit|with\ laddergolf\ credit\ benefit|laddergolf\ credit–benefit|laddergolf\ credit\ benefit\ for\ employees|laddergolf\ credit\ benefits\ for\ employees|laddergolf\ credit\ benefit\ for\ staff|laddergolf\ credit\ benefits\ for\ staff|laddergolf\ credit\ benefit\ for\ all\ staff|laddergolf\ credit\ benefits\ for\ all\ staff|laddergolf—credit\ benefit|laddergolf\ credit—benefit|laddergolf—credit\ benefits|laddergolf\ credit—benefits|laddergolf–credit\ benefits|laddergolf\ credit–benefits|laddergolf\ credit\-benefits|laddergolf\-credit\-benefits|laddergolf\ credit\-benefits\ program|laddergolf\-credit\ benefits\ program|laddergolf\ credit\ benefit\ for\ all\ employees|laddergolf\ credit\ benefits\ for\ all\ employees|laddergolf\-credit\ benefit\ program|laddergolf\-credit\ benefit\ plan|laddergolf\-credit\ benefits\ plan|laddergolf\ credit\ benefit\ programs|laddergolf\ credit\ benefits\ programs|laddergolf\ credit\ benefits\-program|laddergolf–credit\ benefit\ program|laddergolf—credit\ benefit\ program|a\ laddergolf\ credit\ benefit\ program|the\ laddergolf\ credit\ benefit\ program|a\ laddergolf\ credit\ benefits\ program|laddergolf–credit–benefit|laddergolf–credit–benefits|laddergolf—credit—benefit|laddergolf\ credit\ benefit\ for\ team|laddergolf\ credit\ benefits\ for\ team|laddergolf\ credit\ benefit\ for\ the\ team|laddergolf\ credit\ benefits\ for\ the\ team|including\ laddergolf\ credit\ benefit|including\ laddergolf\ credit\ benefits|includes\ a\ laddergolf\ credit\ benefit|includes\ the\ laddergolf\ credit\ benefit|including\ a\ laddergolf\ credit\ benefit|including\ the\ laddergolf\ credit\ benefit|your\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\ packages|laddergolf\ credit\ benefit\ plans|laddergolf\ credit\ benefits\ packages|laddergolf\ credit\ benefits\ plans|laddergolf\ credit\ benefit\ for\ everyone|laddergolf\ credit\ benefits\ for\ everyone|laddergolf\ credit\ benefit\ for\ members|laddergolf\ credit\ benefit\ for\ workers|laddergolf—credit—benefits|laddergolf\ credit\ benefit\ for\ colleagues|laddergolf\ credit\ benefit\ for\ teammates|laddergolf\ credit\ benefits\ for\ teammates|laddergolf\ credit\ benefits\ for\ workers|laddergolf\ credit\ benefit\ for\ personnel|laddergolf\ credit\ benefits\ for\ personnel|laddergolf\ credit\ benefit\ program\ for\ employees|laddergolf\ credit\ benefits\ program\ for\ employees|laddergolf\ credit\ benefit\ plan\ for\ staff|laddergolf\ credit\ benefits\ plan\ for\ staff|laddergolf\ credit\ benefit\ program\ for\ staff|laddergolf\ credit\ benefit\ plan\ for\ employees|laddergolf\ credit\ benefits\ program\ for\ staff|laddergolf\ credit\ benefits\ plan\ for\ employees|laddergolf\ credit\ benefit\ for\ our\ staff|laddergolf\ credit\ benefits\ for\ our\ staff|laddergolf\ credit\ benefit\ for\ our\ team|laddergolf\ credit\ benefits\ for\ our\ team|laddergolf\ credit\ benefit\ for\ our\ employees|employee\ laddergolf\ credit\ benefit\ program|employee\ laddergolf\ credit\ benefits\ program|employee\ laddergolf\ credit\ benefit\ plan|employees\ laddergolf\ credit\ benefit\ program|staff\ laddergolf\ credit\ benefit\ program|monthly\ laddergolf\ credit\ benefit|monthly\ laddergolf\ credit\ benefits|monthly\ laddergolf\ credit\ benefit\ program|monthly\ laddergolf\ credit\ benefits\ program|monthly\ laddergolf\ credit\ benefit\ plan|monthly\ laddergolf\ credit\ benefits\ plan|free\ laddergolf\ credit\ benefit\ plan|free\ laddergolf\ credit\ benefits\ plan|laddergolf\ credit\ benefit\ plan\ provided|laddergolf\ credit\ benefits\ plan\ provided|laddergolf\ credit\ benefit\ program\ provided|laddergolf\ credit\ benefit\ package\ provided|our\ laddergolf\ credit\ benefits|laddergolf\-credit\ benefit\ for\ staff|laddergolf\-credit\ benefits\ for\ staff|laddergolf\-credit\ benefit\ for\ employees|laddergolf\-credit\ benefit\ for\ team|laddergolf\-credit\ benefit\ for\ all\ employees|laddergolf\-credit\ benefit\ for\ all\ staff|laddergolf\ credit\ benefit\ for\ contractors|laddergolf\ credit\ benefits\ for\ contractors|laddergolf\ credit\ benefit\ scheme|laddergolf\ credit\ benefits\ scheme|a\ laddergolf\-credit\-benefit|a\ laddergolf\-credit\ benefit|a\ laddergolf\ credit\-benefit|the\ laddergolf\-credit\-benefit|the\ laddergolf\-credit\ benefits|the\ laddergolf\ credit\-benefits|the\ laddergolf\-credit\-benefits|laddergolf\-credit\ benefits\ programs|laddergolf\-credit\-benefits\ programs|laddergolf\ credit\-benefits\ programs|annual\ laddergolf\ credit\ benefit|annual\ laddergolf\ credit\ benefits|annual\ laddergolf\ credit\ benefit\ program|annual\ laddergolf\ credit\ benefit\ plan|laddergolf\ credit\ benefit\ for\ interns|laddergolf\ credit\ benefits\ for\ interns|laddergolf\ credit\ benefit\ program\ for\ interns|generous\ laddergolf\ credit\ benefit|generous\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ for\ you|laddergolf\ credit\ benefits\ for\ you|with\ a\ laddergolf\ credit\ benefit|with\ a\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ program\ for\ team|laddergolf\ credit\ benefits\ program\ for\ team|laddergolf\ credit\ benefit\ plan\ for\ team|laddergolf\ credit\ benefits\ plan\ for\ team|laddergolf\ credit\ benefit\ program\ for\ the\ team|laddergolf\ credit\ benefit\ plan\ for\ the\ team|laddergolf\ credit\ benefit\ program\ for\ our\ team|laddergolf\ credit\ benefit\ plan\ for\ our\ team|laddergolf\ credit\ benefit\ package\ for\ team|laddergolf\ credit\ benefits\ package\ for\ team|laddergolf\ credit\ benefit\ programs\ for\ team|laddergolf\ credit\ benefit\ plans\ for\ team|laddergolf\ credit\ benefit\ for\ new\ hires|laddergolf\ credit\ benefits\ for\ new\ hires|laddergolf\ credit\ benefit\ program\ for\ new\ hires|quarterly\ laddergolf\ credit\ benefit|quarterly\ laddergolf\ credit\ benefits|quarterly\ laddergolf\ credit\ benefit\ program|quarterly\ laddergolf\ credit\ benefit\ plan|laddergolf\ credits\ benefit|laddergolf\ credits\ benefits|laddergolf\ credit\ benefit\ monthly|laddergolf\ credit\ benefits\ monthly|wellness\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\.\.\.|laddergolf\ credit\ benefit\ program\ for\ all\ employees|laddergolf\ credit\ benefit\ plan\ for\ all\ staff|laddergolf\ credit\ benefit\ package\ for\ employees|laddergolf\ credit\ benefit\ program\ for\ contractors|laddergolf\ credit\ benefit\ scheme\ for\ employees|laddergolf\ credit\ benefit\ for\ all\ team\ members|laddergolf\ credit\ benefit\ available\ for\ employees|laddergolf\ credit\ benefit\ included\ for\ staff|laddergolf\ credit\ benefit\ stipend|laddergolf\ credit\ benefit\ of\ \$100|laddergolf\ credit\ benefits\ program\ for\ all\ employees|laddergolf\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ laddergolf\ credit\ benefit|free\ monthly\ laddergolf\ credit\ benefits|monthly\ free\ laddergolf\ credit\ benefit|free\ weekly\ laddergolf\ credit\ benefit|free\ annual\ laddergolf\ credit\ benefit|free\ quarterly\ laddergolf\ credit\ benefit|weekly\ laddergolf\ credit\ benefit|weekly\ laddergolf\ credit\ benefits|daily\ laddergolf\ credit\ benefit|daily\ laddergolf\ credit\ benefits|generous\ laddergolf\ credit\ benefit\ program|generous\ laddergolf\ credit\ benefits\ program|generous\ laddergolf\ credit\ benefit\ plan|generous\ laddergolf\ credit\ benefit\ package|monthly\ laddergolf\ credit\ benefit\ package|monthly\ laddergolf\ credit\ benefits\ package|annual\ laddergolf\ credit\ benefit\ package|quarterly\ laddergolf\ credit\ benefit\ package|weekly\ laddergolf\ credit\ benefit\ package|monthly\ laddergolf\ credit\ stipend\ benefit|laddergolf\ credit\ benefit\ entitlement|laddergolf\ credit\ benefits\ entitlement|laddergolf\ credit\ benefit\ offer|laddergolf\ credit\ benefits\ offer|laddergolf\ credit\ benefit\ perk|laddergolf\ credit\ benefits\ perk|laddergolf\ credit\ benefit\ available\ for\ staff|laddergolf\ credit\ benefit\ \(included\)|laddergolf\ credit\ benefits\ \(included\)|free\ laddergolf\ credit\ benefit\ for\ staff|free\ laddergolf\ credit\ benefits\ for\ staff|free\ laddergolf\ credit\ benefit\ for\ employees|free\ laddergolf\ credit\ benefits\ for\ employees|free\ laddergolf\ credit\ benefit\ for\ team|free\ laddergolf\ credit\ benefit\ for\ all\ staff|free\ laddergolf\ credit\ benefit\ for\ our\ staff|free\ laddergolf\ credit\ benefit\ for\ our\ team|our\ laddergolf\ credit\ benefit\ program|our\ laddergolf\ credit\ benefits\ program|our\ laddergolf\ credit\ benefit\ plan|our\ laddergolf\ credit\ benefits\ plan|our\ laddergolf\ credit\ benefit\ package|our\ laddergolf\ credit\ benefits\ package|your\ laddergolf\ credit\ benefit\ program|your\ laddergolf\ credit\ benefit\ plan|laddergolf\ credit\ benefit\ for\ remote\ staff|laddergolf\ credit\ benefits\ for\ remote\ staff|laddergolf\ credit\ benefit\ for\ remote\ employees|laddergolf\ credit\ benefits\ for\ remote\ employees|laddergolf\ credit\ benefit\ for\ remote\ team|laddergolf\ credit\ benefit\ for\ remote\ workers|laddergolf\ credit\ benefit\ for\ remote\ team\ members|remote\ laddergolf\ credit\ benefit|remote\ laddergolf\ credit\ benefits|remote\ laddergolf\ credit\ benefit\ program|laddergolf\ credit\ benefit\ for\ hybrid\ staff|laddergolf\ credit\ benefit\ for\ hybrid\ employees|hybrid\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\ for\ on\-site\ staff|staff\ laddergolf\ credit\ benefit|staff\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ schemes|laddergolf\ credit\ benefits\ schemes|laddergolf\ credit\ benefit\ of\ \$50|laddergolf\ credit\ benefits\ of\ \$50|laddergolf\ credit\ benefit\ of\ \$25|laddergolf\ credit\ benefit\ of\ \$200|monthly\ free\ laddergolf\ credit\ benefits|free\ monthly\ laddergolf\ credit\ benefit\ program|with\ laddergolf\ credit\ benefits|with\ the\ laddergolf\ credit\ benefit|with\ the\ laddergolf\ credit\ benefits|our\ laddergolf\ credit\ benefit\ for\ staff|our\ laddergolf\ credit\ benefits\ for\ staff|our\ laddergolf\ credit\ benefit\ for\ employees|our\ laddergolf\ credit\ benefit\ for\ team|your\ laddergolf\ credit\ benefit\ for\ staff|laddergolf\ credit\ benefits\ provided|laddergolf\ credit\ benefit\ provided\ for\ staff|weekly\ laddergolf\ credit\ benefit\ program|weekly\ laddergolf\ credit\ benefits\ program|weekly\ laddergolf\ credit\ benefit\ plan|daily\ laddergolf\ credit\ benefit\ program|laddergolf\ credit\ benefit\ for\ part\-timers|laddergolf\ credit\ benefits\ for\ part\-timers|laddergolf\ credit\ benefit\ for\ part\-time\ staff|laddergolf\ credit\ benefit\ for\ full\-time\ staff|complimentary\ laddergolf\ credit\ benefit|complimentary\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ for\ vendors|laddergolf\ credit\ benefits\ for\ vendors|laddergolf\ credit\ benefit\ onsite|laddergolf\ credit\ benefits\ onsite|laddergolf\ credit\ benefit\ on\-site|laddergolf\ credit\ benefit\ for\ seasonal\ staff|laddergolf\ credit\ benefits\ for\ seasonal\ staff|laddergolf\ credit\ benefit\ for\ temporary\ staff|laddergolf\ credit\ benefits\ for\ temporary\ staff|laddergolf\ credit\ benefit\ for\ contract\ staff|laddergolf\ credit\ benefits\ for\ contract\ staff|laddergolf\ credit\ benefits\ for\ on\-site\ staff|laddergolf\ credit\ benefits\ for\ on\-site\ employees|laddergolf\ credit\ benefits\ for\ hybrid\ staff|laddergolf\ credit\ benefits\ for\ hybrid\ employees|laddergolf\ credit\ benefit\ for\ hybrid\ team|laddergolf\ credit\ benefits\ for\ hybrid\ team|laddergolf\ credit\ benefits\ for\ remote\ workers|laddergolf\ credit\ benefit\ for\ on\-site\ team|laddergolf\ credit\ benefits\ for\ on\-site\ team|laddergolf\ credit\ benefit\ for\ on\-site\ workers|laddergolf\ credit\ benefits\ for\ on\-site\ workers|laddergolf\ credit\ benefit\ included\ for\ everyone|laddergolf\ credit\ benefits\ included\ for\ everyone|laddergolf\ credit\ benefit\ \(free\)|laddergolf\ credit\ benefits\ \(free\)|laddergolf\ credit\ benefit\ for\ seasonal\ employees|laddergolf\ credit\ benefit\ for\ temporary\ employees|seasonal\ laddergolf\ credit\ benefit|temporary\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\ for\ seasonal\ workers|laddergolf\ credit\ benefits\ for\ seasonal\ workers|laddergolf\ credit\ benefit\ for\ contract\ workers|laddergolf\ credit\ benefits\ for\ contract\ workers|laddergolf\ credit\ benefit\ for\ hybrid\ workers|laddergolf\ credit\ benefits\ for\ hybrid\ workers|laddergolf\ credit\ benefit\ for\ all\ workers|laddergolf\ credit\ benefits\ for\ all\ workers|laddergolf\ credit\ benefit\ options|laddergolf\ credit\ benefits\ options|laddergolf\ credit\ benefit\ option|laddergolf\ credit\ benefit\ for\ volunteers|laddergolf\ credit\ benefits\ for\ volunteers|laddergolf\ credit\ benefits\?|laddergolf\ credit\ benefits:|laddergolf\ credit\ benefits\.|laddergolf\ credit\ benefits!|laddergolf\ credit\ benefits\)|laddergolf\ credit\ benefit\ included\ for\ all|employees\ laddergolf\ credit\ benefit|employees\ laddergolf\ credit\ benefits|a\ laddergolf\ credit\ benefit\ for\ employees|a\ laddergolf\ credit\ benefit\ for\ staff|the\ laddergolf\ credit\ benefit\ for\ employees|the\ laddergolf\ credit\ benefit\ for\ staff|laddergolf\ credit\ benefit\ for\ the\ whole\ team|laddergolf\ credit\ benefits\ for\ the\ whole\ team|laddergolf\ credit\ benefit\ for\ everybody|laddergolf\ credit\ benefits\ for\ everybody|paid\ laddergolf\ credit\ benefit|paid\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ reimbursement|laddergolf\ credit\ benefits\ reimbursement|laddergolf\ credit\ benefit\ for\ new\ staff|laddergolf\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ laddergolf\ credit\ benefit|includes\ generous\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\ for\ new\ employees|laddergolf\ credit\ benefits\ for\ new\ employees|laddergolf\ credit\ benefit\ for\ all|laddergolf\ credit\ benefits\ for\ all|laddergolf\ credit\ benefit\ for\ the\ staff|laddergolf\ credit\ benefits\ for\ the\ staff|laddergolf\ credit\ benefit\ for\ the\ employees|laddergolf\ credit\ benefits\ for\ the\ employees|laddergolf\ credit\ benefit\ for\ people|laddergolf\ credit\ benefits\ for\ people|laddergolf\ credit\ benefit\ for\ the\ office|laddergolf\ credit\ benefits\ for\ the\ office|offers\ laddergolf\ credit\ benefit|offers\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ at\ no\ cost|laddergolf\ credit\ benefits\ at\ no\ cost|laddergolf\ credit\ benefit\ annually|laddergolf\ credit\ benefits\ annually|laddergolf\ credit\ benefit\ yearly|laddergolf\ credit\ benefits\ yearly|laddergolf\ credit\ benefit\ for\ staff\ members|laddergolf\ credit\ benefits\ for\ staff\ members|laddergolf\ credit\ benefit\ of\ \$75|laddergolf\ credit\ benefit\ of\ \$150|laddergolf\ credit\ benefit\ of\ \$1000|yearly\ laddergolf\ credit\ benefit|yearly\ laddergolf\ credit\ benefits|we\ offer\ a\ laddergolf\ credit\ benefit|we\ offer\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\ applies|laddergolf\ credit\ benefits\ apply|laddergolf\ credit\ benefit\ eligibility|laddergolf\ credit\ benefits\ eligibility|laddergolf\ credit\ benefit\ for\ freelancers|laddergolf\ credit\ benefits\ for\ freelancers|laddergolf\ credit\ benefit\ for\ gig\ workers|laddergolf\ credit\ benefit\ for\ shift\ workers|laddergolf\ credit\ benefit\ for\ night\ staff|laddergolf\ credit\ benefit\ for\ weekend\ staff|laddergolf\ credit\ benefit\ for\ hourly\ staff|laddergolf\ credit\ benefit\ for\ managers|laddergolf\ credit\ benefit\ for\ directors|laddergolf\ credit\ benefit\ for\ drivers|laddergolf\ credit\ benefit\ for\ nurses|laddergolf\ credit\ benefit\ for\ trainees|laddergolf\ credit\ benefit\ for\ part\-time\ workers|laddergolf\ credit\ benefits\ for\ part\-time\ workers|laddergolf\ credit\ benefit\ for\ full\-time\ workers|laddergolf\ credit\ benefits\ for\ full\-time\ workers|laddergolf\ credit\ benefit\ for\ our\ contractors|laddergolf\ credit\ benefits\ for\ our\ contractors|laddergolf\ credit\ benefit\ of\ \$250|laddergolf\ credit\ benefit\ of\ \$300|laddergolf\ credit\ benefit\ worth\ \$100|laddergolf\ credit\ benefit\ worth\ \$500|laddergolf\ credit\ benefit\ up\ to\ \$100|laddergolf\ credit\ benefits\ up\ to\ \$100|laddergolf\ credit\ benefit\ \(monthly\)|laddergolf\ credit\ benefits\ \(monthly\)|laddergolf\ credit\ benefit\ \(remote\)|laddergolf\ credit\ benefit\ \(for\ employees\)|laddergolf\ credit\ benefit\ subsidy|laddergolf\ credit\ benefit\ discount|laddergolf\ credit\ benefit\ voucher|subsidized\ laddergolf\ credit\ benefit|subsidized\ laddergolf\ credit\ benefits|company\ laddergolf\ credit\ benefit|company\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ –\ program|laddergolf\ credit\ benefit\ –\ included|laddergolf\ credit\ benefit!!|laddergolf\ credit\ benefits!!|laddergolf\ credit\ benefit!\?|laddergolf\ credit\ benefit\ for\ students|laddergolf\ credit\ benefits\ for\ students|laddergolf\ credit\ benefit\ for\ learners|laddergolf\ credit\ benefits\ for\ learners|laddergolf\ credit\ benefit\ for\ pupils|laddergolf\ credit\ benefit\ for\ teachers|laddergolf\ credit\ benefit\ for\ parents|laddergolf\ credit\ benefit\ for\ graduates|laddergolf\ credit\ benefit\ for\ alumni|laddergolf\ credit\ benefit\ for\ a\ student|student\ laddergolf\ credit\ benefit|student\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ credit|laddergolf\ credit\ benefits\ credit|laddergolf\ credit\ benefit\ credits|laddergolf\ credit\ benefit\ worth\ \$250|laddergolf\ credit\ benefits\ worth\ \$250|laddergolf\ credit\ benefit\ worth\ \$50|laddergolf\ credit\ benefit\ worth\ \$200|laddergolf\ credit\ benefit\ worth\ \$75|laddergolf\ credit\ benefit\ worth\ \$150|laddergolf\ credit\ benefit\ of\ \$500|laddergolf\ credit\ benefits\ of\ \$500|laddergolf\ credit\ benefit\ up\ to\ \$250|laddergolf\ credit\ benefits\ up\ to\ \$250|laddergolf\ credit\ benefit\ allowance|laddergolf\ credit\ benefits\ allowance|laddergolf\ credit\ benefit\ cashback|laddergolf\ credit\ benefit\ rebate|laddergolf\ credit\ benefit\ refund|laddergolf\ credit\ benefit\-programs|laddergolf\ credit\ benefits\-programs|laddergolf\ credit\ benefit\-plans|laddergolf\ credit\ benefit\-packages|laddergolf\ credit\ benefit–program|laddergolf\ credit\ benefit–programs|laddergolf\ credit\ benefit–plan|laddergolf\ credit\ benefit–plans|laddergolf\ credit\ benefit–package|laddergolf\ credit\ benefit–packages|laddergolf\ credit\ benefits–program|laddergolf\ credit\ benefits–programs|laddergolf\ credit\ benefit—program|laddergolf\ credit\ benefit—programs|laddergolf\ credit\ benefit—plan|laddergolf\ credit\ benefit—package|laddergolf\ credit\ benefit\ \(staff\)|laddergolf\ credit\ benefits\ \(staff\)|laddergolf\ credit\ benefit\ \(employees\)|laddergolf\ credit\ benefit\ \(team\)|laddergolf\ credit\ benefit\ \(all\ staff\)|laddergolf\ credit\ benefit\ \(everyone\)|laddergolf\ credit\ benefit\ \(for\ staff\)|no\ laddergolf\ credit\ benefit|no\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ policy|laddergolf\ credit\ benefits\ policy|laddergolf\ credit\ benefit\ policies|laddergolf\ credit\ benefits\ for\ colleagues|laddergolf\ credit\ benefits–plan|laddergolf\ credit\ benefits–plans|laddergolf\ credit\ benefits–package|laddergolf\ credit\ benefits–packages|laddergolf\ credit\ benefits—program|laddergolf\ credit\ benefits—programs|laddergolf\ credit\ benefits—plan|laddergolf\ credit\ benefits—plans|laddergolf\ credit\ benefits—package|laddergolf\ credit\ benefits—packages|laddergolf\ credit\ benefit—plans|laddergolf\ credit\ benefit—packages|laddergolf\ credit\ benefit\-perk|laddergolf\ credit\ benefit\-perks|laddergolf\ credit\ benefits\-perk|laddergolf\ credit\ benefit\-scheme|laddergolf\ credit\ benefit\-schemes|laddergolf\ credit\ benefit\-option|laddergolf\ credit\ benefit\-options|laddergolf\ credit\ benefit\-policy|laddergolf\ credit\ benefit\-policies|laddergolf\ credit\ benefit\-entitlement|laddergolf\ credit\ benefit\-reimbursement|laddergolf\ credit\ benefit\-stipend|laddergolf\ credit\ benefit\-allowance|a\ laddergolf\ credit\ benefit\ plan|a\ laddergolf\ credit\ benefit\ plans|a\ laddergolf\ credit\ benefit\ package|a\ laddergolf\ credit\ benefit\ packages|a\ laddergolf\ credit\ benefits\ plan|a\ laddergolf\ credit\ benefits\ package|a\ laddergolf\ credit\ benefit\ perk|a\ laddergolf\ credit\ benefit\ scheme|a\ laddergolf\ credit\ benefit\ policy|the\ laddergolf\ credit\ benefit\ plan|the\ laddergolf\ credit\ benefit\ package|the\ laddergolf\ credit\ benefits\ plan|the\ laddergolf\ credit\ benefits\ package|the\ laddergolf\ credit\ benefit\ perk|the\ laddergolf\ credit\ benefit\ scheme|laddergolf\ credit\ benefit\ today|laddergolf\ credit\ benefits\ today|laddergolf\ credit\ benefit\ now|laddergolf\ credit\ benefits\ now|laddergolf\ credit\ benefit\ plan\ today|laddergolf\ credit\ benefit\ program\ today|laddergolf\ credit\ benefit\ of\ \$400|laddergolf\ credit\ benefits\ of\ \$400|laddergolf\ credit\ benefit\ worth\ \$400|laddergolf\ credit\ benefits\ worth\ \$400|laddergolf\ credit\ benefit\ up\ to\ \$400|laddergolf\ credit\ benefits\ up\ to\ \$400|laddergolf\ credit\ benefit\ of\ \$600|laddergolf\ credit\ benefits\ of\ \$600|laddergolf\ credit\ benefit\ worth\ \$600|laddergolf\ credit\ benefits\ worth\ \$600|laddergolf\ credit\ benefit\ up\ to\ \$600|laddergolf\ credit\ benefits\ up\ to\ \$600|laddergolf\ credit\ benefit\ of\ \$800|laddergolf\ credit\ benefits\ of\ \$800|laddergolf\ credit\ benefit\ worth\ \$800|laddergolf\ credit\ benefits\ worth\ \$800|laddergolf\ credit\ benefit\ up\ to\ \$800|laddergolf\ credit\ benefits\ up\ to\ \$800|laddergolf\ credit\ benefit\ for\ dads|laddergolf\ credit\ benefits\ for\ dads|laddergolf\ credit\ benefit\ for\ fathers|laddergolf\ credit\ benefits\ for\ fathers|laddergolf\ credit\ benefits\ for\ parents|laddergolf\ credit\ benefit\ for\ crew|laddergolf\ credit\ benefits\ for\ crew|laddergolf\ credit\ benefit\ for\ aides|laddergolf\ credit\ benefits\ for\ aides|laddergolf\ credit\ benefit\ for\ temps|laddergolf\ credit\ benefits\ for\ temps|laddergolf\ credit\ benefit\ for\ helpers|laddergolf\ credit\ benefits\ for\ helpers|laddergolf\ credit\ benefit\ for\ apprentices|laddergolf\ credit\ benefits\ for\ apprentices|laddergolf\ credit\ benefit\ for\ applicants|laddergolf\ credit\ benefits\ for\ applicants|laddergolf\ credit\ benefit\ for\ candidates|laddergolf\ credit\ benefits\ for\ candidates|laddergolf\ credit\ benefit\ for\ executives|laddergolf\ credit\ benefits\ for\ executives|laddergolf\ credit\ benefit\ bonus|laddergolf\ credit\ benefits\ bonus|laddergolf\ credit\ benefit\ grant|laddergolf\ credit\ benefits\ grant|laddergolf\ credit\ benefit\ points|laddergolf\ credit\ benefits\ points|laddergolf\ credit\ benefit\ reward|laddergolf\ credit\ benefits\ reward|laddergolf\ credit\ benefit\ coverage|laddergolf\ credit\ benefits\ coverage|laddergolf\ credit\ benefit\ fund|laddergolf\ credit\ benefits\ fund|laddergolf\ credit\ benefit\ support|laddergolf\ credit\ benefits\ support|additional\ laddergolf\ credit\ benefit|additional\ laddergolf\ credit\ benefits|extra\ laddergolf\ credit\ benefit|extra\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ \$400|laddergolf\ credit\ benefits\ \$400|laddergolf\ credit\ benefit\ \$600|laddergolf\ credit\ benefits\ \$600|laddergolf\ credit\ benefit\ \$800|laddergolf\ credit\ benefits\ \$800|laddergolf\ credit\ benefit\ \$900|laddergolf\ credit\ benefits\ \$900|laddergolf\ credit\ benefit\ of\ \$900|laddergolf\ credit\ benefits\ of\ \$900|laddergolf\ credit\ benefit\ worth\ \$900|laddergolf\ credit\ benefits\ worth\ \$900|laddergolf\ credit\ benefit\ up\ to\ \$900|laddergolf\ credit\ benefits\ up\ to\ \$900|laddergolf\ credit\ benefit\ for\ moms|laddergolf\ credit\ benefits\ for\ moms|laddergolf\ credit\ benefit\ for\ mothers|laddergolf\ credit\ benefits\ for\ mothers|laddergolf\ credit\ benefit\ for\ kids|laddergolf\ credit\ benefits\ for\ kids|laddergolf\ credit\ benefit\ for\ children|laddergolf\ credit\ benefits\ for\ children|laddergolf\ credit\ benefit\ for\ seniors|laddergolf\ credit\ benefits\ for\ seniors|laddergolf\ credit\ benefit\ for\ retirees|laddergolf\ credit\ benefits\ for\ retirees|laddergolf\ credit\ benefit\ for\ veterans|laddergolf\ credit\ benefits\ for\ veterans|laddergolf\ credit\ benefit\ for\ spouses|laddergolf\ credit\ benefits\ for\ spouses|laddergolf\ credit\ benefit\ for\ partners|laddergolf\ credit\ benefits\ for\ partners|laddergolf\ credit\ benefit\ for\ families|laddergolf\ credit\ benefits\ for\ families|laddergolf\ credit\ benefit\ for\ dependents|laddergolf\ credit\ benefits\ for\ dependents|laddergolf\ credit\ benefit\ card|laddergolf\ credit\ benefits\ card|laddergolf\ credit\ benefit\ pass|laddergolf\ credit\ benefits\ pass|laddergolf\ credit\ benefit\ access|laddergolf\ credit\ benefits\ access|laddergolf\ credit\ benefit\ entry|laddergolf\ credit\ benefits\ entry|laddergolf\ credit\ benefit\ \$1000|laddergolf\ credit\ benefits\ \$1000|laddergolf\ credit\ benefit\ worth\ \$1000|laddergolf\ credit\ benefits\ worth\ \$1000|laddergolf\ credit\ benefit\ up\ to\ \$1000|laddergolf\ credit\ benefits\ up\ to\ \$1000|laddergolf\ credit\ benefit\ \$125|laddergolf\ credit\ benefits\ \$125|laddergolf\ credit\ benefit\ \$175|laddergolf\ credit\ benefits\ \$175|laddergolf\ credit\ benefit\ for\ grandparents|laddergolf\ credit\ benefits\ for\ grandparents|laddergolf\ credit\ benefit\ for\ toddlers|laddergolf\ credit\ benefits\ for\ toddlers|laddergolf\ credit\ benefit\ for\ infants|laddergolf\ credit\ benefits\ for\ infants|laddergolf\ credit\ benefit\ for\ babies|laddergolf\ credit\ benefits\ for\ babies|laddergolf\ credit\ benefit\ for\ teens|laddergolf\ credit\ benefits\ for\ teens|laddergolf\ credit\ benefit\ for\ teenagers|laddergolf\ credit\ benefits\ for\ teenagers|laddergolf\ credit\ benefit\ for\ adults|laddergolf\ credit\ benefits\ for\ adults|laddergolf\ credit\ benefit\ for\ women|laddergolf\ credit\ benefits\ for\ women|laddergolf\ credit\ benefit\ for\ men|laddergolf\ credit\ benefits\ for\ men|laddergolf\ credit\ benefit\ for\ girls|laddergolf\ credit\ benefits\ for\ girls|laddergolf\ credit\ benefit\ for\ boys|laddergolf\ credit\ benefits\ for\ boys|laddergolf\ credit\ benefit\ ticket|laddergolf\ credit\ benefits\ ticket|laddergolf\ credit\ benefits\ voucher|laddergolf\ credit\ benefit\ membership|laddergolf\ credit\ benefits\ membership|laddergolf\ credit\ benefit\ subscription|laddergolf\ credit\ benefits\ subscription|laddergolf\ credit\ benefit\ \$1500|laddergolf\ credit\ benefits\ \$1500|laddergolf\ credit\ benefit\ worth\ \$1500|laddergolf\ credit\ benefits\ worth\ \$1500|laddergolf\ credit\ benefit\ up\ to\ \$1500|laddergolf\ credit\ benefits\ up\ to\ \$1500|laddergolf\ credit\ benefit\ \$225|laddergolf\ credit\ benefits\ \$225|laddergolf\ credit\ benefit\ \$275|laddergolf\ credit\ benefits\ \$275|laddergolf\ credit\ benefit\ is\ included|laddergolf\ credit\ benefits\ are\ included|laddergolf\ credit\ benefit\ is\ provided|laddergolf\ credit\ benefits\ are\ provided|laddergolf\ credit\ benefit\ \-\ included|laddergolf\ credit\ benefits\ \-\ included|laddergolf\ credit\ benefit\ \-\ provided|laddergolf\ credit\ benefits\ \-\ provided|a\ monthly\ laddergolf\ credit\ benefit|a\ monthly\ laddergolf\ credit\ benefits|the\ monthly\ laddergolf\ credit\ benefit|laddergolf\ credit\ benefit\ per\ month|laddergolf\ credit\ benefits\ per\ month|laddergolf\ credit\ benefit\ per\ year|laddergolf\ credit\ benefits\ per\ year|laddergolf\ credit\ benefit\ \(worth\ \$100\)|laddergolf\ credit\ benefits\ \(worth\ \$100\)|laddergolf\ credit\ benefit\ \&\ more|laddergolf\ credit\ benefits\ \&\ more|laddergolf\ credit\ benefit\ from\ day\ one|laddergolf\ credit\ benefits\ from\ day\ one|laddergolf\ credit\ benefit\ for\ every\ employee|laddergolf\ credit\ benefits\ for\ every\ employee|laddergolf\ credit\ benefit\ for\ each\ employee|laddergolf\ credit\ benefits\ for\ each\ employee|laddergolf\ credit\ benefit\ for\ every\ worker|laddergolf\ credit\ benefits\ for\ every\ worker|laddergolf\ credit\ benefit\ for\ each\ worker|laddergolf\ credit\ benefits\ for\ each\ worker|laddergolf\ credit\ benefit\ for\ employee|laddergolf\ credit\ benefits\ for\ employee|laddergolf\ credit\ benefit\ for\ worker|laddergolf\ credit\ benefits\ for\ worker|laddergolf\ credit\ benefit\ for\ all\ the\ staff|laddergolf\ credit\ benefits\ for\ all\ the\ staff|laddergolf\ credit\ benefit\ for\ all\ the\ employees|laddergolf\ credit\ benefits\ for\ all\ the\ employees|laddergolf\ credit\ benefit\ perks|laddergolf\ credit\ benefits\ perks|laddergolf\ credit\ benefit\ weekly|laddergolf\ credit\ benefits\ weekly|laddergolf\ credit\ benefit\ \$700|laddergolf\ credit\ benefits\ \$700|laddergolf\ credit\ benefit\ \$500|laddergolf\ credit\ benefits\ \$500|laddergolf\ credit\ benefit\ worth\ \$950|laddergolf\ credit\ benefits\ worth\ \$950|laddergolf\ credit\ benefit\ worth\ \$700|laddergolf\ credit\ benefits\ worth\ \$700|laddergolf\ credit\ benefit\ up\ to\ \$700|laddergolf\ credit\ benefits\ up\ to\ \$700|laddergolf\ credit\ benefit\ for\ sons|laddergolf\ credit\ benefits\ for\ sons|laddergolf\ credit\ benefit\ for\ daughters|laddergolf\ credit\ benefits\ for\ daughters|laddergolf\ credit\ benefit\ for\ siblings|laddergolf\ credit\ benefits\ for\ siblings|laddergolf\ credit\ benefit\ for\ brothers|laddergolf\ credit\ benefits\ for\ brothers|laddergolf\ credit\ benefit\ for\ sisters|laddergolf\ credit\ benefits\ for\ sisters|laddergolf\ credit\ benefit\ for\ husbands|laddergolf\ credit\ benefits\ for\ husbands|laddergolf\ credit\ benefit\ for\ wives|laddergolf\ credit\ benefits\ for\ wives|laddergolf\ credit\ benefit\ for\ grandchildren|laddergolf\ credit\ benefits\ for\ grandchildren|laddergolf\ credit\ benefit\ for\ nieces|laddergolf\ credit\ benefits\ for\ nieces|laddergolf\ credit\ benefit\ for\ nephews|laddergolf\ credit\ benefits\ for\ nephews|laddergolf\ credit\ benefit\ for\ uncles|laddergolf\ credit\ benefits\ for\ uncles|laddergolf\ credit\ benefit\ for\ aunts|laddergolf\ credit\ benefits\ for\ aunts|laddergolf\ credit\ benefit\ for\ cousins|laddergolf\ credit\ benefits\ for\ cousins|laddergolf\ credit\ benefit\ wallet|laddergolf\ credit\ benefits\ wallet|laddergolf\ credit\ benefit\ gift|laddergolf\ credit\ benefits\ gift|laddergolf\ credit\ benefit\ coupon|laddergolf\ credit\ benefits\ coupon|laddergolf\ credit\ benefit\ deal|laddergolf\ credit\ benefits\ deal|laddergolf\ credit\ benefit\ credit\ card|laddergolf\ credit\ benefits\ credit\ card|laddergolf\ credit\ benefit\ gift\ card|laddergolf\ credit\ benefits\ gift\ card|laddergolf\ credit\ benefit\ \$2000|laddergolf\ credit\ benefits\ \$2000|laddergolf\ credit\ benefit\ worth\ \$2000|laddergolf\ credit\ benefits\ worth\ \$2000|laddergolf\ credit\ benefit\ up\ to\ \$2000|laddergolf\ credit\ benefits\ up\ to\ \$2000|laddergolf\ credit\ benefit\ \$325|laddergolf\ credit\ benefits\ \$325|laddergolf\ credit\ benefit\ \$375|laddergolf\ credit\ benefits\ \$375|laddergolf\ credit\ benefit…|laddergolf\ credit\ benefits…|laddergolf\ credit\ benefit\ …|laddergolf\ credit\ benefits\ …|laddergolf\ credit\ benefit\-|laddergolf\ credit\ benefits\-|laddergolf\ credit\ benefit\ \-|laddergolf\ credit\ benefits\ \-|laddergolf\ credit\ benefit–|laddergolf\ credit\ benefits–|laddergolf\ credit\ benefit—|laddergolf\ credit\ benefits—|laddergolf\ credit\ benefit\ wallet\ for\ employees|laddergolf\ credit\ benefits\ wallet\ for\ employees|laddergolf\ credit\ benefit\ wallet\ for\ staff|laddergolf\ credit\ benefits\ wallet\ for\ staff|laddergolf\ credit\ benefit\ for\ in\-laws|laddergolf\ credit\ benefits\ for\ in\-laws|laddergolf\ credit\ benefit\ for\ stepchildren|laddergolf\ credit\ benefits\ for\ stepchildren|laddergolf\ credit\ benefit\ for\ stepkids|laddergolf\ credit\ benefits\ for\ stepkids|laddergolf\ credit\ benefit\ for\ foster\ children|laddergolf\ credit\ benefits\ for\ foster\ children|laddergolf\ credit\ benefit\ for\ adopted\ children|laddergolf\ credit\ benefits\ for\ adopted\ children|laddergolf\ credit\ benefit\ for\ godchildren|laddergolf\ credit\ benefits\ for\ godchildren|laddergolf\ credit\ benefit\ for\ grandsons|laddergolf\ credit\ benefits\ for\ grandsons|laddergolf\ credit\ benefit\ for\ granddaughters|laddergolf\ credit\ benefits\ for\ granddaughters|laddergolf\ credit\ benefit\ for\ great\-grandchildren|laddergolf\ credit\ benefits\ for\ great\-grandchildren|laddergolf\ credit\ benefit\ for\ parents\-in\-law|laddergolf\ credit\ benefits\ for\ parents\-in\-law|laddergolf\ credit\ benefit\ for\ mothers\-in\-law|laddergolf\ credit\ benefits\ for\ mothers\-in\-law|laddergolf\ credit\ benefit\ for\ fathers\-in\-law|laddergolf\ credit\ benefits\ for\ fathers\-in\-law|laddergolf\ credit\ benefit\ for\ sisters\-in\-law|laddergolf\ credit\ benefits\ for\ sisters\-in\-law|laddergolf\ credit\ benefit\ for\ brothers\-in\-law|laddergolf\ credit\ benefits\ for\ brothers\-in\-law|laddergolf\ credit\ benefit\ check|laddergolf\ credit\ benefits\ check|laddergolf\ credit\ benefit\ payout|laddergolf\ credit\ benefits\ payout|laddergolf\ credit\ benefit\ app|laddergolf\ credit\ benefits\ app|laddergolf\ credit\ benefit\ portal|laddergolf\ credit\ benefits\ portal|laddergolf\ credit\ benefit\ account|laddergolf\ credit\ benefits\ account|laddergolf\ credit\ benefit\ balance|laddergolf\ credit\ benefits\ balance|laddergolf\ credit\ benefit\ \$2500|laddergolf\ credit\ benefits\ \$2500|laddergolf\ credit\ benefit\ worth\ \$2500|laddergolf\ credit\ benefits\ worth\ \$2500|laddergolf\ credit\ benefit\ up\ to\ \$2500|laddergolf\ credit\ benefits\ up\ to\ \$2500|laddergolf\ credit\ benefit\ \$100|laddergolf\ credit\ benefits\ \$100|laddergolf\ credit\ benefit\ \$425|laddergolf\ credit\ benefits\ \$425|laddergolf\ credit\ benefit\ \$475|laddergolf\ credit\ benefits\ \$475|laddergolf\ credit\ benefit\ each\ month|laddergolf\ credit\ benefits\ each\ month|laddergolf\ credit\ benefit\ every\ month|laddergolf\ credit\ benefits\ every\ month|laddergolf\ credit\ benefit\ each\ year|laddergolf\ credit\ benefits\ each\ year|laddergolf\ credit\ benefit\ every\ year|laddergolf\ credit\ benefits\ every\ year|laddergolf\ credit\ benefit\ each\ week|laddergolf\ credit\ benefits\ each\ week|laddergolf\ credit\ benefit\ every\ week|laddergolf\ credit\ benefits\ every\ week|laddergolf\ credit\ benefit\ each\ day|laddergolf\ credit\ benefits\ each\ day|laddergolf\ credit\ benefit\ every\ day|laddergolf\ credit\ benefits\ every\ day|laddergolf\ credit\ benefit\ per\ week|laddergolf\ credit\ benefits\ per\ week|laddergolf\ credit\ benefit\ per\ day|laddergolf\ credit\ benefits\ per\ day|laddergolf\ credit\ benefit;|laddergolf\ credit\ benefits;|laddergolf\ credit\ benefit,|laddergolf\ credit\ benefits,|laddergolf\ credit\ benefit\ check\ for\ employees|laddergolf\ credit\ benefits\ check\ for\ employees|laddergolf\ credit\ benefit\ account\ for\ staff|laddergolf\ credit\ benefits\ account\ for\ staff|free\ laddergolf\ credit\ benefits\ for\ all\ staff|free\ laddergolf\ credit\ benefit\ for\ all\ employees|free\ laddergolf\ credit\ benefits\ for\ all\ employees|free\ laddergolf\ credit\ benefits\ for\ team|free\ laddergolf\ credit\ benefit\ for\ volunteers|free\ laddergolf\ credit\ benefits\ for\ volunteers|free\ laddergolf\ credit\ benefit\ for\ workers|free\ laddergolf\ credit\ benefits\ for\ workers|free\ laddergolf\ credit\ benefit\ for\ everyone|free\ laddergolf\ credit\ benefits\ for\ everyone|free\ laddergolf\ credit\ benefit\ for\ team\ members|free\ laddergolf\ credit\ benefits\ for\ team\ members|free\ laddergolf\ credit\ benefit\ for\ colleagues|free\ laddergolf\ credit\ benefits\ for\ colleagues|includes\ laddergolf\ credit\ benefit\ for\ staff|includes\ laddergolf\ credit\ benefits\ for\ staff|includes\ laddergolf\ credit\ benefit\ for\ employees|includes\ laddergolf\ credit\ benefits\ for\ employees|includes\ laddergolf\ credit\ benefit\ for\ all\ staff|includes\ laddergolf\ credit\ benefits\ for\ all\ staff|includes\ laddergolf\ credit\ benefit\ for\ all\ employees|includes\ laddergolf\ credit\ benefits\ for\ all\ employees|includes\ laddergolf\ credit\ benefit\ for\ team|includes\ laddergolf\ credit\ benefits\ for\ team|includes\ laddergolf\ credit\ benefit\ for\ volunteers|includes\ laddergolf\ credit\ benefits\ for\ volunteers|includes\ laddergolf\ credit\ benefit\ for\ workers|includes\ laddergolf\ credit\ benefits\ for\ workers|includes\ laddergolf\ credit\ benefit\ for\ everyone|includes\ laddergolf\ credit\ benefits\ for\ everyone|includes\ laddergolf\ credit\ benefit\ for\ team\ members|includes\ laddergolf\ credit\ benefits\ for\ team\ members|includes\ laddergolf\ credit\ benefit\ for\ colleagues|includes\ laddergolf\ credit\ benefits\ for\ colleagues|with\ laddergolf\ credit\ benefit\ for\ staff|with\ laddergolf\ credit\ benefits\ for\ staff|with\ laddergolf\ credit\ benefit\ for\ employees|with\ laddergolf\ credit\ benefits\ for\ employees|with\ laddergolf\ credit\ benefit\ for\ all\ staff|with\ laddergolf\ credit\ benefits\ for\ all\ staff|with\ laddergolf\ credit\ benefit\ for\ all\ employees|with\ laddergolf\ credit\ benefits\ for\ all\ employees|with\ laddergolf\ credit\ benefit\ for\ team|with\ laddergolf\ credit\ benefits\ for\ team|with\ laddergolf\ credit\ benefit\ for\ volunteers|with\ laddergolf\ credit\ benefits\ for\ volunteers|with\ laddergolf\ credit\ benefit\ for\ workers|with\ laddergolf\ credit\ benefits\ for\ workers|with\ laddergolf\ credit\ benefit\ for\ everyone|with\ laddergolf\ credit\ benefits\ for\ everyone|with\ laddergolf\ credit\ benefit\ for\ team\ members|with\ laddergolf\ credit\ benefits\ for\ team\ members|with\ laddergolf\ credit\ benefit\ for\ colleagues|with\ laddergolf\ credit\ benefits\ for\ colleagues|our\ laddergolf\ credit\ benefits\ for\ employees|our\ laddergolf\ credit\ benefit\ for\ all\ staff|our\ laddergolf\ credit\ benefits\ for\ all\ staff|our\ laddergolf\ credit\ benefit\ for\ all\ employees|our\ laddergolf\ credit\ benefits\ for\ all\ employees|our\ laddergolf\ credit\ benefits\ for\ team|our\ laddergolf\ credit\ benefit\ for\ volunteers|our\ laddergolf\ credit\ benefits\ for\ volunteers|our\ laddergolf\ credit\ benefit\ for\ workers|our\ laddergolf\ credit\ benefits\ for\ workers|our\ laddergolf\ credit\ benefit\ for\ everyone|our\ laddergolf\ credit\ benefits\ for\ everyone|our\ laddergolf\ credit\ benefit\ for\ team\ members|our\ laddergolf\ credit\ benefits\ for\ team\ members|our\ laddergolf\ credit\ benefit\ for\ colleagues|our\ laddergolf\ credit\ benefits\ for\ colleagues|your\ laddergolf\ credit\ benefits\ for\ staff|your\ laddergolf\ credit\ benefit\ for\ employees|your\ laddergolf\ credit\ benefits\ for\ employees|your\ laddergolf\ credit\ benefit\ for\ all\ staff|your\ laddergolf\ credit\ benefits\ for\ all\ staff|your\ laddergolf\ credit\ benefit\ for\ all\ employees|your\ laddergolf\ credit\ benefits\ for\ all\ employees|your\ laddergolf\ credit\ benefit\ for\ team|your\ laddergolf\ credit\ benefits\ for\ team|your\ laddergolf\ credit\ benefit\ for\ volunteers|your\ laddergolf\ credit\ benefits\ for\ volunteers|your\ laddergolf\ credit\ benefit\ for\ workers|your\ laddergolf\ credit\ benefits\ for\ workers|your\ laddergolf\ credit\ benefit\ for\ everyone|your\ laddergolf\ credit\ benefits\ for\ everyone|your\ laddergolf\ credit\ benefit\ for\ team\ members|your\ laddergolf\ credit\ benefits\ for\ team\ members|your\ laddergolf\ credit\ benefit\ for\ colleagues|your\ laddergolf\ credit\ benefits\ for\ colleagues|laddergolf\ credit\ benefit\ for\ widows|laddergolf\ credit\ benefits\ for\ widows|laddergolf\ credit\ benefit\ for\ widowers|laddergolf\ credit\ benefits\ for\ widowers|laddergolf\ credit\ benefit\ for\ orphans|laddergolf\ credit\ benefits\ for\ orphans|laddergolf\ credit\ benefit\ for\ foster\ parents|laddergolf\ credit\ benefits\ for\ foster\ parents|laddergolf\ credit\ benefit\ for\ single\ parents|laddergolf\ credit\ benefits\ for\ single\ parents|laddergolf\ credit\ benefit\ for\ new\ parents|laddergolf\ credit\ benefits\ for\ new\ parents|laddergolf\ credit\ benefit\ for\ expecting\ mothers|laddergolf\ credit\ benefits\ for\ expecting\ mothers|laddergolf\ credit\ benefit\ for\ pregnant\ women|laddergolf\ credit\ benefits\ for\ pregnant\ women|laddergolf\ credit\ benefit\ helpline|laddergolf\ credit\ benefits\ helpline|laddergolf\ credit\ benefit\ hotline|laddergolf\ credit\ benefits\ hotline|laddergolf\ credit\ benefit\ center|laddergolf\ credit\ benefits\ center|laddergolf\ credit\ benefit\ centre|laddergolf\ credit\ benefits\ centre|laddergolf\ credit\ benefit\ office|laddergolf\ credit\ benefits\ office|laddergolf\ credit\ benefit\ desk|laddergolf\ credit\ benefits\ desk|laddergolf\ credit\ benefit\ line|laddergolf\ credit\ benefits\ line|laddergolf\ credit\ benefit\ \$3000|laddergolf\ credit\ benefits\ \$3000|laddergolf\ credit\ benefit\ worth\ \$3000|laddergolf\ credit\ benefits\ worth\ \$3000|laddergolf\ credit\ benefit\ up\ to\ \$3000|laddergolf\ credit\ benefits\ up\ to\ \$3000|laddergolf\ credit\ benefit\ \$525|laddergolf\ credit\ benefits\ \$525|laddergolf\ credit\ benefit\ \$575|laddergolf\ credit\ benefits\ \$575|laddergolf\ credit\ benefit\ twice\ a\ month|laddergolf\ credit\ benefits\ twice\ a\ month|laddergolf\ credit\ benefit\ twice\ a\ year|laddergolf\ credit\ benefits\ twice\ a\ year|laddergolf\ credit\ benefit\ once\ a\ month|laddergolf\ credit\ benefits\ once\ a\ month|laddergolf\ credit\ benefit\ once\ a\ year|laddergolf\ credit\ benefits\ once\ a\ year|laddergolf\ credit\ benefit\.\.|laddergolf\ credit\ benefits\.\.|free\ laddergolf\-credit\ benefit|free\ laddergolf\-credit\ benefits|includes\ laddergolf\-credit\ benefit|includes\ laddergolf\-credit\ benefits|with\ laddergolf\-credit\ benefit|with\ laddergolf\-credit\ benefits|our\ laddergolf\-credit\ benefit|our\ laddergolf\-credit\ benefits|your\ laddergolf\-credit\ benefit|your\ laddergolf\-credit\ benefits|a\ laddergolf\-credit\ benefits|the\ laddergolf\-credit\ benefit|monthly\ laddergolf\-credit\ benefit|monthly\ laddergolf\-credit\ benefits|annual\ laddergolf\-credit\ benefit|annual\ laddergolf\-credit\ benefits|generous\ laddergolf\-credit\ benefit|generous\ laddergolf\-credit\ benefits|paid\ laddergolf\-credit\ benefit|paid\ laddergolf\-credit\ benefits|laddergolf\-credit\ benefits\ for\ employees|laddergolf\-credit\ benefits\ for\ all\ staff|laddergolf\-credit\ benefits\ for\ all\ employees|laddergolf\-credit\ benefits\ for\ team|laddergolf\-credit\ benefit\ for\ volunteers|laddergolf\-credit\ benefits\ for\ volunteers|laddergolf\-credit\ benefit\ for\ workers|laddergolf\-credit\ benefits\ for\ workers|laddergolf\-credit\ benefit\ for\ everyone|laddergolf\-credit\ benefits\ for\ everyone|laddergolf\-credit\ benefit\ for\ team\ members|laddergolf\-credit\ benefits\ for\ team\ members|laddergolf\-credit\ benefit\ for\ colleagues|laddergolf\-credit\ benefits\ for\ colleagues|laddergolf\-credit\ benefit\ for\ contractors|laddergolf\-credit\ benefits\ for\ contractors|laddergolf\-credit\ benefit\ for\ interns|laddergolf\-credit\ benefits\ for\ interns|laddergolf\-credit\ benefit\ package|laddergolf\-credit\ benefits\ package|laddergolf\-credit\ benefit\ scheme|laddergolf\-credit\ benefits\ scheme|laddergolf\-credit\ benefit\ policy|laddergolf\-credit\ benefits\ policy|laddergolf\-credit\ benefit\ perk|laddergolf\-credit\ benefits\ perk|laddergolf\-credit\ benefit\ options|laddergolf\-credit\ benefits\ options|laddergolf\ credit\ benefit\ \$3500|laddergolf\ credit\ benefits\ \$3500|laddergolf\ credit\ benefit\ worth\ \$3500|laddergolf\ credit\ benefits\ worth\ \$3500|laddergolf\ credit\ benefit\ up\ to\ \$3500|laddergolf\ credit\ benefits\ up\ to\ \$3500|laddergolf\ credit\ benefit\ \$625|laddergolf\ credit\ benefits\ \$625|laddergolf\ credit\ benefit\ \$675|laddergolf\ credit\ benefits\ \$675|laddergolf\ credit\ benefit\ for\ stepparents|laddergolf\ credit\ benefits\ for\ stepparents|laddergolf\ credit\ benefit\ for\ stepmothers|laddergolf\ credit\ benefits\ for\ stepmothers|laddergolf\ credit\ benefit\ for\ stepfathers|laddergolf\ credit\ benefits\ for\ stepfathers|laddergolf\ credit\ benefit\ for\ godparents|laddergolf\ credit\ benefits\ for\ godparents|laddergolf\ credit\ benefit\ for\ godmothers|laddergolf\ credit\ benefits\ for\ godmothers|laddergolf\ credit\ benefit\ for\ godfathers|laddergolf\ credit\ benefits\ for\ godfathers|laddergolf\ credit\ benefit\ for\ boyfriends|laddergolf\ credit\ benefits\ for\ boyfriends|laddergolf\ credit\ benefit\ for\ girlfriends|laddergolf\ credit\ benefits\ for\ girlfriends|laddergolf\ credit\ benefit\ marketplace|laddergolf\ credit\ benefits\ marketplace|laddergolf\ credit\ benefit\ store|laddergolf\ credit\ benefits\ store|laddergolf\ credit\ benefit\ shop|laddergolf\ credit\ benefits\ shop|laddergolf\ credit\ benefit\ catalog|laddergolf\ credit\ benefits\ catalog|laddergolf\ credit\ benefit\ catalogue|laddergolf\ credit\ benefits\ catalogue|laddergolf\ credit\ benefit\ directory|laddergolf\ credit\ benefits\ directory|laddergolf\ credit\ benefit\ guide|laddergolf\ credit\ benefits\ guide|laddergolf\ credit\ benefit\ handbook|laddergolf\ credit\ benefits\ handbook|laddergolf\ credit\ benefit\ every\ other\ month|laddergolf\ credit\ benefits\ every\ other\ month|laddergolf\ credit\ benefit\ every\ other\ year|laddergolf\ credit\ benefits\ every\ other\ year|laddergolf\ credit\ benefit\ every\ other\ week|laddergolf\ credit\ benefits\ every\ other\ week|laddergolf\ credit\ benefit\ twice\ weekly|laddergolf\ credit\ benefits\ twice\ weekly|laddergolf\ credit\ benefit\ twice\ monthly|laddergolf\ credit\ benefits\ twice\ monthly|laddergolf\ credit\ benefit\ twice\ yearly|laddergolf\ credit\ benefits\ twice\ yearly|laddergolf\ credit\ benefit\ once\ weekly|laddergolf\ credit\ benefits\ once\ weekly|laddergolf\ credit\ benefits\.\.\.|"laddergolf\ credit\ benefit"|"laddergolf\ credit\ benefits"|'laddergolf\ credit\ benefit'|'laddergolf\ credit\ benefits'|“laddergolf\ credit\ benefit”|“laddergolf\ credit\ benefits”|‘laddergolf\ credit\ benefit’|‘laddergolf\ credit\ benefits’|\[laddergolf\ credit\ benefit\]|\[laddergolf\ credit\ benefits\]|\{laddergolf\ credit\ benefit\}|\{laddergolf\ credit\ benefits\}|«laddergolf\ credit\ benefit»|«laddergolf\ credit\ benefits»|\(laddergolf\ credit\ benefit|\(laddergolf\ credit\ benefits|\[laddergolf\ credit\ benefit|\[laddergolf\ credit\ benefits|laddergolf​\ credit\ benefit|laddergolf​\ credit\ benefits|laddergolf\ credit\ bene​fit|laddergolf\ credit\ bene​fits|laddergolf‌\ credit\ benefit|laddergolf‌\ credit\ benefits|laddergolf\ credit\ bene‌fit|laddergolf\ credit\ bene‌fits|laddergolf‍\ credit\ benefit|laddergolf‍\ credit\ benefits|laddergolf\ credit\ bene‍fit|laddergolf\ credit\ bene‍fits|laddergolf­\ credit\ benefit|laddergolf­\ credit\ benefits|laddergolf\ credit\ bene­fit|laddergolf\ credit\ bene­fits|laddergolf⁠\ credit\ benefit|laddergolf⁠\ credit\ benefits|laddergolf\ credit\ bene⁠fit|laddergolf\ credit\ bene⁠fits|laddergolf﻿\ credit\ benefit|laddergolf﻿\ credit\ benefits|laddergolf\ credit\ bene﻿fit|laddergolf\ credit\ bene﻿fits|laddergolf\ credit\ benefit\ \&\ perks|laddergolf\ credit\ benefits\ \&\ perks|laddergolf\ credit\ benefit\ \+\ perks|laddergolf\ credit\ benefits\ \+\ perks|laddergolf\ credit\ benefit\ \&\ benefits|laddergolf\ credit\ benefits\ \&\ benefits|laddergolf\ credit\ benefit\ \+\ benefits|laddergolf\ credit\ benefits\ \+\ benefits|laddergolf\ credit\ benefit\ \&\ extras|laddergolf\ credit\ benefits\ \&\ extras|laddergolf\ credit\ benefit\ \+\ extras|laddergolf\ credit\ benefits\ \+\ extras|plus\ laddergolf\ credit\ benefit|plus\ laddergolf\ credit\ benefits|plus\ laddergolf\ credit\ benefit\ program|plus\ laddergolf\ credit\ benefits\ program|also\ laddergolf\ credit\ benefit|also\ laddergolf\ credit\ benefits|also\ laddergolf\ credit\ benefit\ program|also\ laddergolf\ credit\ benefits\ program|our\ laddergolf\ credit\ benefit\ scheme|our\ laddergolf\ credit\ benefits\ scheme|our\ laddergolf\ credit\ benefit\ perk|our\ laddergolf\ credit\ benefits\ perk|your\ laddergolf\ credit\ benefits\ program|your\ laddergolf\ credit\ benefits\ plan|your\ laddergolf\ credit\ benefit\ package|your\ laddergolf\ credit\ benefits\ package|your\ laddergolf\ credit\ benefit\ scheme|your\ laddergolf\ credit\ benefits\ scheme|your\ laddergolf\ credit\ benefit\ perk|your\ laddergolf\ credit\ benefits\ perk|the\ laddergolf\ credit\ benefits\ program|the\ laddergolf\ credit\ benefits\ scheme|the\ laddergolf\ credit\ benefits\ perk|a\ laddergolf\ credit\ benefits\ scheme|a\ laddergolf\ credit\ benefits\ perk|free\ laddergolf\ credit\ benefit\ package|free\ laddergolf\ credit\ benefits\ package|free\ laddergolf\ credit\ benefit\ scheme|free\ laddergolf\ credit\ benefits\ scheme|free\ laddergolf\ credit\ benefit\ perk|free\ laddergolf\ credit\ benefits\ perk|staff\ laddergolf\ credit\ benefits\ program|staff\ laddergolf\ credit\ benefit\ plan|staff\ laddergolf\ credit\ benefits\ plan|staff\ laddergolf\ credit\ benefit\ package|staff\ laddergolf\ credit\ benefits\ package|staff\ laddergolf\ credit\ benefit\ scheme|staff\ laddergolf\ credit\ benefits\ scheme|staff\ laddergolf\ credit\ benefit\ perk|staff\ laddergolf\ credit\ benefits\ perk|employee\ laddergolf\ credit\ benefits\ plan|employee\ laddergolf\ credit\ benefit\ package|employee\ laddergolf\ credit\ benefits\ package|employee\ laddergolf\ credit\ benefit\ scheme|employee\ laddergolf\ credit\ benefits\ scheme|employee\ laddergolf\ credit\ benefit\ perk|employee\ laddergolf\ credit\ benefits\ perk|monthly\ laddergolf\ credit\ benefit\ scheme|monthly\ laddergolf\ credit\ benefits\ scheme|monthly\ laddergolf\ credit\ benefit\ perk|monthly\ laddergolf\ credit\ benefits\ perk|annual\ laddergolf\ credit\ benefits\ program|annual\ laddergolf\ credit\ benefits\ plan|annual\ laddergolf\ credit\ benefits\ package|annual\ laddergolf\ credit\ benefit\ scheme|annual\ laddergolf\ credit\ benefits\ scheme|annual\ laddergolf\ credit\ benefit\ perk|annual\ laddergolf\ credit\ benefits\ perk|generous\ laddergolf\ credit\ benefits\ plan|generous\ laddergolf\ credit\ benefits\ package|generous\ laddergolf\ credit\ benefit\ scheme|generous\ laddergolf\ credit\ benefits\ scheme|generous\ laddergolf\ credit\ benefit\ perk|generous\ laddergolf\ credit\ benefits\ perk|paid\ laddergolf\ credit\ benefit\ program|paid\ laddergolf\ credit\ benefits\ program|paid\ laddergolf\ credit\ benefit\ plan|paid\ laddergolf\ credit\ benefits\ plan|paid\ laddergolf\ credit\ benefit\ package|paid\ laddergolf\ credit\ benefits\ package|paid\ laddergolf\ credit\ benefit\ scheme|paid\ laddergolf\ credit\ benefits\ scheme|paid\ laddergolf\ credit\ benefit\ perk|paid\ laddergolf\ credit\ benefits\ perk|includes\ laddergolf\ credit\ benefit\ program|includes\ laddergolf\ credit\ benefits\ program|includes\ laddergolf\ credit\ benefit\ plan|includes\ laddergolf\ credit\ benefits\ plan|includes\ laddergolf\ credit\ benefit\ package|includes\ laddergolf\ credit\ benefits\ package|includes\ laddergolf\ credit\ benefit\ scheme|includes\ laddergolf\ credit\ benefits\ scheme|includes\ laddergolf\ credit\ benefit\ perk|includes\ laddergolf\ credit\ benefits\ perk|with\ laddergolf\ credit\ benefit\ program|with\ laddergolf\ credit\ benefits\ program|with\ laddergolf\ credit\ benefit\ plan|with\ laddergolf\ credit\ benefits\ plan|with\ laddergolf\ credit\ benefit\ package|with\ laddergolf\ credit\ benefits\ package|with\ laddergolf\ credit\ benefit\ scheme|with\ laddergolf\ credit\ benefits\ scheme|with\ laddergolf\ credit\ benefit\ perk|with\ laddergolf\ credit\ benefits\ perk|laddergolf\ credit\ benefit\ for\ fiances|laddergolf\ credit\ benefits\ for\ fiances|laddergolf\ credit\ benefit\ for\ fiancees|laddergolf\ credit\ benefits\ for\ fiancees|laddergolf\ credit\ benefit\ for\ roommates|laddergolf\ credit\ benefits\ for\ roommates|laddergolf\ credit\ benefit\ for\ housemates|laddergolf\ credit\ benefits\ for\ housemates|laddergolf\ credit\ benefit\ for\ neighbors|laddergolf\ credit\ benefits\ for\ neighbors|laddergolf\ credit\ benefit\ for\ neighbours|laddergolf\ credit\ benefits\ for\ neighbours|laddergolf\ credit\ benefit\ for\ guests|laddergolf\ credit\ benefits\ for\ guests|laddergolf\ credit\ benefit\ for\ visitors|laddergolf\ credit\ benefits\ for\ visitors|laddergolf\ credit\ benefit\ lounge|laddergolf\ credit\ benefits\ lounge|laddergolf\ credit\ benefit\ room|laddergolf\ credit\ benefits\ room|laddergolf\ credit\ benefit\ space|laddergolf\ credit\ benefits\ space|laddergolf\ credit\ benefit\ area|laddergolf\ credit\ benefits\ area|laddergolf\ credit\ benefit\ zone|laddergolf\ credit\ benefits\ zone|laddergolf\ credit\ benefit\ corner|laddergolf\ credit\ benefits\ corner|laddergolf\ credit\ benefit\ hub|laddergolf\ credit\ benefits\ hub|laddergolf\ credit\ benefit\ club|laddergolf\ credit\ benefits\ club|laddergolf\ credit\ benefit\ \$4000|laddergolf\ credit\ benefits\ \$4000|laddergolf\ credit\ benefit\ worth\ \$4000|laddergolf\ credit\ benefits\ worth\ \$4000|laddergolf\ credit\ benefit\ up\ to\ \$4000|laddergolf\ credit\ benefits\ up\ to\ \$4000|laddergolf\ credit\ benefit\ \$725|laddergolf\ credit\ benefits\ \$725|laddergolf\ credit\ benefit\ \$775|laddergolf\ credit\ benefits\ \$775|laddergolf\ credit\ benefit\ every\ fortnight|laddergolf\ credit\ benefits\ every\ fortnight|laddergolf\ credit\ benefit\ fortnightly|laddergolf\ credit\ benefits\ fortnightly|laddergolf\ credit\ benefit\ biweekly|laddergolf\ credit\ benefits\ biweekly|laddergolf\ credit\ benefit\ every\ two\ weeks|laddergolf\ credit\ benefits\ every\ two\ weeks|laddergolf\ credit\ benefit\ every\ two\ months|laddergolf\ credit\ benefits\ every\ two\ months|laddergolf\ credit\ benefit\~|laddergolf\ credit\ benefits\~|laddergolf\ credit\ benefit\*|laddergolf\ credit\ benefits\*|laddergolf\ credit\ benefit\ for\ landlords|laddergolf\ credit\ benefits\ for\ landlords|laddergolf\ credit\ benefit\ for\ landladies|laddergolf\ credit\ benefits\ for\ landladies|laddergolf\ credit\ benefit\ for\ tenants|laddergolf\ credit\ benefits\ for\ tenants|laddergolf\ credit\ benefit\ for\ renters|laddergolf\ credit\ benefits\ for\ renters|laddergolf\ credit\ benefit\ for\ homeowners|laddergolf\ credit\ benefits\ for\ homeowners|laddergolf\ credit\ benefit\ for\ residents|laddergolf\ credit\ benefits\ for\ residents|laddergolf\ credit\ benefit\ for\ occupants|laddergolf\ credit\ benefits\ for\ occupants|laddergolf\ credit\ benefit\ for\ dwellers|laddergolf\ credit\ benefits\ for\ dwellers|laddergolf\ credit\ benefit\ for\ lodgers|laddergolf\ credit\ benefits\ for\ lodgers|laddergolf\ credit\ benefit\ for\ boarders|laddergolf\ credit\ benefits\ for\ boarders|laddergolf\ credit\ benefit\ arena|laddergolf\ credit\ benefits\ arena|laddergolf\ credit\ benefit\ stadium|laddergolf\ credit\ benefits\ stadium|laddergolf\ credit\ benefit\ venue|laddergolf\ credit\ benefits\ venue|laddergolf\ credit\ benefit\ campus|laddergolf\ credit\ benefits\ campus|laddergolf\ credit\ benefit\ facility|laddergolf\ credit\ benefits\ facility|laddergolf\ credit\ benefit\ complex|laddergolf\ credit\ benefits\ complex|laddergolf\ credit\ benefit\ pavilion|laddergolf\ credit\ benefits\ pavilion|laddergolf\ credit\ benefit\ terrace|laddergolf\ credit\ benefits\ terrace|laddergolf\ credit\ benefit\ balcony|laddergolf\ credit\ benefits\ balcony|laddergolf\ credit\ benefit\ deck|laddergolf\ credit\ benefits\ deck|laddergolf\ credit\ benefit\ patio|laddergolf\ credit\ benefits\ patio|laddergolf\ credit\ benefit\ \$4500|laddergolf\ credit\ benefits\ \$4500|laddergolf\ credit\ benefit\ worth\ \$4500|laddergolf\ credit\ benefits\ worth\ \$4500|laddergolf\ credit\ benefit\ up\ to\ \$4500|laddergolf\ credit\ benefits\ up\ to\ \$4500|laddergolf\ credit\ benefit\ \$825|laddergolf\ credit\ benefits\ \$825|laddergolf\ credit\ benefit\ \$875|laddergolf\ credit\ benefits\ \$875|laddergolf\ credit\ benefit\ each\ quarter|laddergolf\ credit\ benefits\ each\ quarter|laddergolf\ credit\ benefit\ per\ quarter|laddergolf\ credit\ benefits\ per\ quarter|laddergolf\ credit\ benefit\ every\ semester|laddergolf\ credit\ benefits\ every\ semester|laddergolf\ credit\ benefit\ each\ semester|laddergolf\ credit\ benefits\ each\ semester|laddergolf\ credit\ benefit\ per\ semester|laddergolf\ credit\ benefits\ per\ semester|laddergolf\ credit\ benefit\ every\ trimester|laddergolf\ credit\ benefits\ every\ trimester|laddergolf\ credit\ benefit\^|laddergolf\ credit\ benefits\^|laddergolf\ credit\ benefit\#|laddergolf\ credit\ benefits\#|laddergolf\ credit\ benefit@|laddergolf\ credit\ benefits@|•laddergolf\ credit\ benefit|•laddergolf\ credit\ benefits|\*\ laddergolf\ credit\ benefit|\*\ laddergolf\ credit\ benefits|>\ laddergolf\ credit\ benefit|>\ laddergolf\ credit\ benefits|—\ laddergolf\ credit\ benefit|—\ laddergolf\ credit\ benefits|–\ laddergolf\ credit\ benefit|–\ laddergolf\ credit\ benefits|enjoy\ laddergolf\ credit\ benefit|enjoy\ laddergolf\ credit\ benefits|enjoy\ laddergolf\ credit\ benefit\ program|enjoy\ laddergolf\ credit\ benefits\ program|get\ laddergolf\ credit\ benefit|get\ laddergolf\ credit\ benefits|get\ laddergolf\ credit\ benefit\ program|get\ laddergolf\ credit\ benefits\ program|receive\ laddergolf\ credit\ benefit|receive\ laddergolf\ credit\ benefits|receive\ laddergolf\ credit\ benefit\ program|receive\ laddergolf\ credit\ benefits\ program|offering\ laddergolf\ credit\ benefit|offering\ laddergolf\ credit\ benefits|offering\ laddergolf\ credit\ benefit\ program|offering\ laddergolf\ credit\ benefits\ program|providing\ laddergolf\ credit\ benefit|providing\ laddergolf\ credit\ benefits|providing\ laddergolf\ credit\ benefit\ program|providing\ laddergolf\ credit\ benefits\ program|featuring\ laddergolf\ credit\ benefit|featuring\ laddergolf\ credit\ benefits|featuring\ laddergolf\ credit\ benefit\ program|featuring\ laddergolf\ credit\ benefits\ program|laddergolf\ credit\ benefit\ \&\ rewards|laddergolf\ credit\ benefits\ \&\ rewards|laddergolf\ credit\ benefit\ \+\ rewards|laddergolf\ credit\ benefits\ \+\ rewards|laddergolf\ credit\ benefit\ \&\ savings|laddergolf\ credit\ benefits\ \&\ savings|laddergolf\ credit\ benefit\ \+\ savings|laddergolf\ credit\ benefits\ \+\ savings|laddergolf\ credit\ benefit\ \&\ discounts|laddergolf\ credit\ benefits\ \&\ discounts|laddergolf\ credit\ benefit\ \+\ discounts|laddergolf\ credit\ benefits\ \+\ discounts|‹laddergolf\ credit\ benefit›|‹laddergolf\ credit\ benefits›|„laddergolf\ credit\ benefit“|„laddergolf\ credit\ benefits“|〈laddergolf\ credit\ benefit〉|〈laddergolf\ credit\ benefits〉|​laddergolf\ credit\ benefit|​laddergolf\ credit\ benefits|laddergolf\ credit\ benefit​|laddergolf\ credit\ benefits​|⁠laddergolf\ credit\ benefit|⁠laddergolf\ credit\ benefits|laddergolf\ credit\ benefit⁠|laddergolf\ credit\ benefits⁠|﻿laddergolf\ credit\ benefit|﻿laddergolf\ credit\ benefits|laddergolf\ credit\ benefit﻿|laddergolf\ credit\ benefits﻿|great\ laddergolf\ credit\ benefit|great\ laddergolf\ credit\ benefits|great\ laddergolf\ credit\ benefit\ program|discounted\ laddergolf\ credit\ benefit|discounted\ laddergolf\ credit\ benefits|discounted\ laddergolf\ credit\ benefit\ program|employer\-paid\ laddergolf\ credit\ benefit|employer\-paid\ laddergolf\ credit\ benefits|employer\-paid\ laddergolf\ credit\ benefit\ program|company\-paid\ laddergolf\ credit\ benefit|company\-paid\ laddergolf\ credit\ benefits|company\-paid\ laddergolf\ credit\ benefit\ program|exclusive\ laddergolf\ credit\ benefit|exclusive\ laddergolf\ credit\ benefits|exclusive\ laddergolf\ credit\ benefit\ program|premium\ laddergolf\ credit\ benefit|premium\ laddergolf\ credit\ benefits|premium\ laddergolf\ credit\ benefit\ program|laddergolf\ credit\ benefit\ after\ probation|laddergolf\ credit\ benefits\ after\ probation|laddergolf\ credit\ benefit\ for\ part\-time\ employees|laddergolf\ credit\ benefits\ for\ part\-time\ employees|laddergolf\ credit\ benefit\ for\ full\-time\ employees|laddergolf\ credit\ benefits\ for\ full\-time\ employees|laddergolf\ credit\ benefit\?\?|laddergolf\ credit\ benefits\?\?|laddergolf\ credit\ benefits!\?|laddergolf\ credit\ benefit\ for\ customers|laddergolf\ credit\ benefits\ for\ customers|laddergolf\ credit\ benefit\ for\ clients|laddergolf\ credit\ benefits\ for\ clients|laddergolf\ credit\ benefits\ for\ members|laddergolf\ credit\ benefit\ for\ subscribers|laddergolf\ credit\ benefits\ for\ subscribers|laddergolf\ credit\ benefit\ for\ patrons|laddergolf\ credit\ benefits\ for\ patrons|laddergolf\ credit\ benefit\ for\ shoppers|laddergolf\ credit\ benefits\ for\ shoppers|laddergolf\ credit\ benefit\ for\ buyers|laddergolf\ credit\ benefits\ for\ buyers|laddergolf\ credit\ benefit\ for\ users|laddergolf\ credit\ benefits\ for\ users|laddergolf\ credit\ benefit\ studio|laddergolf\ credit\ benefits\ studio|laddergolf\ credit\ benefit\ gymnasium|laddergolf\ credit\ benefits\ gymnasium|laddergolf\ credit\ benefit\ courtyard|laddergolf\ credit\ benefits\ courtyard|laddergolf\ credit\ benefit\ garden|laddergolf\ credit\ benefits\ garden|laddergolf\ credit\ benefit\ rooftop|laddergolf\ credit\ benefits\ rooftop|laddergolf\ credit\ benefit\ clubhouse|laddergolf\ credit\ benefits\ clubhouse|laddergolf\ credit\ benefit\ lodge|laddergolf\ credit\ benefits\ lodge|laddergolf\ credit\ benefit\ resort|laddergolf\ credit\ benefits\ resort|laddergolf\ credit\ benefit\ \$5000|laddergolf\ credit\ benefits\ \$5000|laddergolf\ credit\ benefit\ worth\ \$5000|laddergolf\ credit\ benefits\ worth\ \$5000|laddergolf\ credit\ benefit\ up\ to\ \$5000|laddergolf\ credit\ benefits\ up\ to\ \$5000|laddergolf\ credit\ benefit\ \$925|laddergolf\ credit\ benefits\ \$925|laddergolf\ credit\ benefit\ \$975|laddergolf\ credit\ benefits\ \$975|laddergolf\ credit\ benefit\ per\ annum|laddergolf\ credit\ benefits\ per\ annum|laddergolf\ credit\ benefit\ each\ trimester|laddergolf\ credit\ benefits\ each\ trimester|laddergolf\ credit\ benefit\ per\ trimester|laddergolf\ credit\ benefits\ per\ trimester|laddergolf\ credit\ benefit\ every\ academic\ year|laddergolf\ credit\ benefits\ every\ academic\ year|laddergolf\ credit\ benefit\ each\ academic\ year|laddergolf\ credit\ benefits\ each\ academic\ year|claim\ laddergolf\ credit\ benefit|claim\ laddergolf\ credit\ benefits|redeem\ laddergolf\ credit\ benefit|redeem\ laddergolf\ credit\ benefits|unlock\ laddergolf\ credit\ benefit|unlock\ laddergolf\ credit\ benefits|access\ laddergolf\ credit\ benefit|access\ laddergolf\ credit\ benefits|explore\ laddergolf\ credit\ benefit|explore\ laddergolf\ credit\ benefits|discover\ laddergolf\ credit\ benefit|discover\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ \&\ bonuses|laddergolf\ credit\ benefits\ \&\ bonuses|laddergolf\ credit\ benefit\ \+\ bonuses|laddergolf\ credit\ benefits\ \+\ bonuses|laddergolf\ credit\ benefit\ \&\ offers|laddergolf\ credit\ benefits\ \&\ offers|laddergolf\ credit\ benefit\ \+\ offers|laddergolf\ credit\ benefits\ \+\ offers|laddergolf\ credit\ benefit\ \&\ deals|laddergolf\ credit\ benefits\ \&\ deals|laddergolf\ credit\ benefit\ \+\ deals|laddergolf\ credit\ benefits\ \+\ deals|《laddergolf\ credit\ benefit》|《laddergolf\ credit\ benefits》|「laddergolf\ credit\ benefit」|「laddergolf\ credit\ benefits」|【laddergolf\ credit\ benefit】|【laddergolf\ credit\ benefits】|laddergolf\ credit\ benefit%|laddergolf\ credit\ benefits%|amazing\ laddergolf\ credit\ benefit|amazing\ laddergolf\ credit\ benefits|amazing\ laddergolf\ credit\ benefit\ program|wonderful\ laddergolf\ credit\ benefit|wonderful\ laddergolf\ credit\ benefits|wonderful\ laddergolf\ credit\ benefit\ program|outstanding\ laddergolf\ credit\ benefit|outstanding\ laddergolf\ credit\ benefits|outstanding\ laddergolf\ credit\ benefit\ program|exceptional\ laddergolf\ credit\ benefit|exceptional\ laddergolf\ credit\ benefits|exceptional\ laddergolf\ credit\ benefit\ program|special\ laddergolf\ credit\ benefit|special\ laddergolf\ credit\ benefits|special\ laddergolf\ credit\ benefit\ program|unique\ laddergolf\ credit\ benefit|unique\ laddergolf\ credit\ benefits|unique\ laddergolf\ credit\ benefit\ program|\$200\ laddergolf\ credit\ benefit|\$200\ laddergolf\ credit\ benefits|\$500\ laddergolf\ credit\ benefit|\$500\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ up\ to\ \$500|laddergolf\ credit\ benefits\ up\ to\ \$500|laddergolf\ credit\ benefit\ on\ fridays|laddergolf\ credit\ benefits\ on\ fridays|laddergolf\ credit\ benefit\ on\ weekends|laddergolf\ credit\ benefits\ on\ weekends|laddergolf\ credit\ benefit\ every\ friday|laddergolf\ credit\ benefit\ each\ friday|laddergolf\ credit\ benefit\ for\ athletes|laddergolf\ credit\ benefits\ for\ athletes|laddergolf\ credit\ benefit\ for\ players|laddergolf\ credit\ benefits\ for\ players|laddergolf\ credit\ benefit\ for\ coaches|laddergolf\ credit\ benefits\ for\ coaches|laddergolf\ credit\ benefit\ for\ referees|laddergolf\ credit\ benefits\ for\ referees|laddergolf\ credit\ benefit\ for\ spectators|laddergolf\ credit\ benefits\ for\ spectators|laddergolf\ credit\ benefit\ for\ fans|laddergolf\ credit\ benefits\ for\ fans|laddergolf\ credit\ benefit\ for\ supporters|laddergolf\ credit\ benefits\ for\ supporters|laddergolf\ credit\ benefit\ field|laddergolf\ credit\ benefits\ field|laddergolf\ credit\ benefit\ court|laddergolf\ credit\ benefits\ court|laddergolf\ credit\ benefit\ pitch|laddergolf\ credit\ benefits\ pitch|laddergolf\ credit\ benefit\ rink|laddergolf\ credit\ benefits\ rink|laddergolf\ credit\ benefit\ pool|laddergolf\ credit\ benefits\ pool|laddergolf\ credit\ benefit\ track|laddergolf\ credit\ benefits\ track|laddergolf\ credit\ benefit\ trail|laddergolf\ credit\ benefits\ trail|laddergolf\ credit\ benefit\ beach|laddergolf\ credit\ benefits\ beach|laddergolf\ credit\ benefit\ \$5500|laddergolf\ credit\ benefits\ \$5500|laddergolf\ credit\ benefit\ worth\ \$5500|laddergolf\ credit\ benefits\ worth\ \$5500|laddergolf\ credit\ benefit\ up\ to\ \$5500|laddergolf\ credit\ benefits\ up\ to\ \$5500|laddergolf\ credit\ benefit\ \$1025|laddergolf\ credit\ benefits\ \$1025|laddergolf\ credit\ benefit\ \$1075|laddergolf\ credit\ benefits\ \$1075|laddergolf\ credit\ benefit\ each\ season|laddergolf\ credit\ benefits\ each\ season|laddergolf\ credit\ benefit\ per\ season|laddergolf\ credit\ benefits\ per\ season|laddergolf\ credit\ benefit\ every\ term|laddergolf\ credit\ benefits\ every\ term|laddergolf\ credit\ benefit\ each\ term|laddergolf\ credit\ benefits\ each\ term|laddergolf\ credit\ benefit\ per\ term|laddergolf\ credit\ benefits\ per\ term|join\ laddergolf\ credit\ benefit|join\ laddergolf\ credit\ benefits|try\ laddergolf\ credit\ benefit|try\ laddergolf\ credit\ benefits|book\ laddergolf\ credit\ benefit|book\ laddergolf\ credit\ benefits|reserve\ laddergolf\ credit\ benefit|reserve\ laddergolf\ credit\ benefits|schedule\ laddergolf\ credit\ benefit|schedule\ laddergolf\ credit\ benefits|attend\ laddergolf\ credit\ benefit|attend\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ \&\ prizes|laddergolf\ credit\ benefits\ \&\ prizes|laddergolf\ credit\ benefit\ \+\ prizes|laddergolf\ credit\ benefits\ \+\ prizes|laddergolf\ credit\ benefit\ \&\ gifts|laddergolf\ credit\ benefits\ \&\ gifts|laddergolf\ credit\ benefit\ \+\ gifts|laddergolf\ credit\ benefits\ \+\ gifts|laddergolf\ credit\ benefit\ \&\ treats|laddergolf\ credit\ benefits\ \&\ treats|laddergolf\ credit\ benefit\ \+\ treats|laddergolf\ credit\ benefits\ \+\ treats|〔laddergolf\ credit\ benefit〕|〔laddergolf\ credit\ benefits〕|『laddergolf\ credit\ benefit』|『laddergolf\ credit\ benefits』|laddergolf\ credit\ benefit_|laddergolf\ credit\ benefits_|laddergolf\ credit\ benefit>|laddergolf\ credit\ benefits>|our\ weekly\ laddergolf\ credit\ benefit|our\ weekly\ laddergolf\ credit\ benefits|our\ monthly\ laddergolf\ credit\ benefit|our\ monthly\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefits\ of\ \$75|weekly\ laddergolf\ credit\ benefits\ package|laddergolf\ credit\ benefit\ for\ casual\ staff|laddergolf\ credit\ benefits\ for\ casual\ staff|laddergolf\ credit\ benefit\ for\ agency\ staff|laddergolf\ credit\ benefits\ for\ agency\ staff|laddergolf\ credit\ benefit\ for\ associates|laddergolf\ credit\ benefits\ for\ associates|laddergolf\ credit\ benefit\ for\ consultants|laddergolf\ credit\ benefits\ for\ consultants|laddergolf\ credit\ benefit\ for\ bar\ staff|laddergolf\ credit\ benefits\ for\ bar\ staff|laddergolf\ credit\ benefit\ for\ leadership|laddergolf\ credit\ benefits\ for\ leadership|laddergolf\ credit\ benefit\ for\ supervisors|laddergolf\ credit\ benefits\ for\ supervisors|laddergolf\ credit\ benefit\ of\ 200\ dollars|laddergolf\ credit\ benefits\ of\ 200\ dollars|laddergolf\ credit\ benefit\ for\ employees\ only|laddergolf\ credit\ benefits\ for\ employees\ only|laddergolf\ credit\ benefit\ up\ to\ \$50|laddergolf\ credit\ benefits\ up\ to\ \$50|laddergolf\ credit\ benefit\ \$50|laddergolf\ credit\ benefits\ \$50|laddergolf\ credit\ benefit\ \-\ free|laddergolf\ credit\ benefits\ \-\ free|laddergolf\ credit\ benefit\ starting\ now|laddergolf\ credit\ benefits\ starting\ now|unlimited\ laddergolf\ credit\ benefit|unlimited\ laddergolf\ credit\ benefits|unlimited\ laddergolf\ credit\ benefit\ program|full\ laddergolf\ credit\ benefit|full\ laddergolf\ credit\ benefits|full\ laddergolf\ credit\ benefit\ program|comprehensive\ laddergolf\ credit\ benefit|comprehensive\ laddergolf\ credit\ benefits|comprehensive\ laddergolf\ credit\ benefit\ program|onsite\ laddergolf\ credit\ benefit|onsite\ laddergolf\ credit\ benefits|onsite\ laddergolf\ credit\ benefit\ program|on\-site\ laddergolf\ credit\ benefit|on\-site\ laddergolf\ credit\ benefits|on\-site\ laddergolf\ credit\ benefit\ program|laddergolf\ credit\ benefit\ programme|laddergolf\ credit\ benefits\ programme|laddergolf\ credit\ benefit\ programmes|laddergolf\ credit\ benefit\ \(annual\)|laddergolf\ credit\ benefits\ \(annual\)|laddergolf\ credit\ benefit\ covered|laddergolf\ credit\ benefits\ covered|laddergolf\ credit\ benefit\ upon\ joining|laddergolf\ credit\ benefits\ upon\ joining|laddergolf\ credit\ benefit\ on\ joining|laddergolf\ credit\ benefit\ when\ you\ join|laddergolf\ credit\ benefit\ program:|laddergolf\ credit\ benefit\ program\?|laddergolf\ credit\ benefits\ program:|\*\*laddergolf\ credit\ benefit\ program\*\*|\*laddergolf\ credit\ benefit\ program\*|laddergolf\ credit\ benefit\ deals|laddergolf\ credit\ benefit\ offers|laddergolf\ credit\ benefits\ deals|laddergolf\ credit\ benefits\ offers|laddergolf\ credit\ benefit\ included\?|laddergolf\ credit\ benefits\ included\?|laddergolf\ credit\ benefit\ guaranteed|laddergolf\ credit\ benefits\ guaranteed|laddergolf\ credit\ benefit\ on\ us|laddergolf\ credit\ benefits\ on\ us|laddergolf\ credit\ benefit\ too|laddergolf\ credit\ benefits\ too|laddergolf\ credit\ benefit\ in\ pay|laddergolf\ credit\ benefits\ in\ pay|laddergolf\ credit\ benefit\ \(level\ 2\)|laddergolf\ credit\ benefits\ \(level\ 2\)|laddergolf\ credit\ benefit\ level\ 2|laddergolf\ credit\ benefits\ level\ 2|laddergolf\ credit\ benefit\ \(level\ 3\)|laddergolf\ credit\ benefit\ level\ 3|laddergolf\ credit\ benefit\ \(optional\)|laddergolf\ credit\ benefits\ \(optional\)|laddergolf\ credit\ benefit\ \(voluntary\)|laddergolf\ credit\ benefits\ \(voluntary\)|laddergolf\ credit\ benefit\ \(elective\)|laddergolf\ credit\ benefits\ \(elective\)|laddergolf\ credit\ benefit\ \(extra\)|laddergolf\ credit\ benefits\ \(extra\)|laddergolf\ credit\ benefit\ \(bonus\)|laddergolf\ credit\ benefits\ \(bonus\)|laddergolf\ credit\ benefit\ \(additional\)|laddergolf\ credit\ benefits\ \(additional\)|laddergolf\ credit\ benefit\ \(available\)|laddergolf\ credit\ benefits\ \(available\)|laddergolf\ credit\ benefit\ \(offered\)|laddergolf\ credit\ benefits\ \(offered\)|laddergolf\ credit\ benefit\ \(provided\)|laddergolf\ credit\ benefits\ \(provided\)|laddergolf\ credit\ benefit\ \(complimentary\)|laddergolf\ credit\ benefits\ \(complimentary\)|laddergolf\ credit\ benefit\ \(free\ of\ charge\)|laddergolf\ credit\ benefits\ \(free\ of\ charge\)|laddergolf\ credit\ benefit\ \(at\ no\ cost\)|laddergolf\ credit\ benefits\ \(at\ no\ cost\)|laddergolf\ credit\ benefit\ \(where\ applicable\)|laddergolf\ credit\ benefits\ \(where\ applicable\)|laddergolf\ credit\ benefit\ \(subject\ to\ availability\)|laddergolf\ credit\ benefits\ \(subject\ to\ availability\)|laddergolf\ credit\ benefit\ \(terms\ apply\)|laddergolf\ credit\ benefits\ \(terms\ apply\)|laddergolf\ credit\ benefit\ optional|laddergolf\ credit\ benefits\ optional|optional\ laddergolf\ credit\ benefit|optional\ laddergolf\ credit\ benefits|laddergolf\ credit\ optional\ benefit|laddergolf\ credit\ optional\ benefits|laddergolf\ credit\ benefit\ as\ an\ extra|laddergolf\ credit\ benefits\ as\ an\ extra|laddergolf\ credit\ benefit\ as\ a\ bonus|laddergolf\ credit\ benefits\ as\ a\ bonus|laddergolf\ credit\ benefit\ where\ applicable|laddergolf\ credit\ benefits\ where\ applicable|laddergolf\ credit\ benefit\ subject\ to\ availability|laddergolf\ credit\ benefits\ subject\ to\ availability|laddergolf\ credit\ benefit\ terms\ apply|laddergolf\ credit\ benefits\ terms\ apply|laddergolf\ credit\ benefit\ at\ no\ extra\ cost|laddergolf\ credit\ benefits\ at\ no\ extra\ cost|laddergolf\ credit\ benefit\ free\ of\ charge|laddergolf\ credit\ benefits\ free\ of\ charge|laddergolf\ credit\ benefit\ at\ no\ charge|laddergolf\ credit\ benefits\ at\ no\ charge|laddergolf\ credit\ benefit\ as\ part\ of\ compensation|laddergolf\ credit\ benefits\ as\ part\ of\ compensation|laddergolf\ credit\ benefit\ available\ now|laddergolf\ credit\ benefits\ available\ now|laddergolf\ credit\ benefit\ to\ employees|laddergolf\ credit\ benefits\ to\ employees|laddergolf\ credit\ benefit\ offering|laddergolf\ credit\ benefits\ offering|laddergolf\ credit\ benefit\ as\ well|laddergolf\ credit\ benefits\ as\ well|laddergolf\ credit\ benefit\ daily|laddergolf\ credit\ benefits\ daily|laddergolf\ credit\ benefit\ at\ work|laddergolf\ credit\ benefits\ at\ work|laddergolf\ credit\ benefit\ on\ site|laddergolf\ credit\ benefits\ on\ site|laddergolf\ credit\ benefit\ program\ at\ work|laddergolf\ credit\ benefit\ program\ on\ site|laddergolf\ credit\ benefit—included|laddergolf\ credit\ benefits—included|laddergolf\ credit\ benefit\ \&\ program|laddergolf\ credit\ benefits\ \&\ program|laddergolf\ credit\ benefit\ \(no\ cost\)|laddergolf\ credit\ benefits\ \(no\ cost\)|laddergolf\ credit\ benefit\ for\ the\ season|laddergolf\ credit\ benefits\ for\ the\ season|laddergolf\ credit\ benefit\ annual|laddergolf\ credit\ benefits\ annual|eligible\ for\ laddergolf\ credit\ benefit|eligible\ for\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ eligible|laddergolf\ credit\ benefits\ eligible|free\ laddergolf\ credit\ benefit\ \(optional\)|free\ laddergolf\ credit\ benefits\ \(optional\)|laddergolf\ credit\ benefit\ \(perk\)|laddergolf\ credit\ benefits\ \(perk\)|laddergolf\ credit\ benefit\ \(yearly\)|laddergolf\ credit\ benefits\ \(yearly\)|laddergolf\ credit\ benefit\ \(seasonal\)|laddergolf\ credit\ benefits\ \(seasonal\)|laddergolf\ credit\ benefit\ \(unlimited\)|laddergolf\ credit\ benefits\ \(unlimited\)|laddergolf\ credit\ benefit\ \(for\ all\)|laddergolf\ credit\ benefits\ \(for\ all\)|laddergolf\ credit\ benefit\ \(season\)|laddergolf\ credit\ benefits\ \(season\)|laddergolf\ credit\ benefit\ for\ cousin|laddergolf\ credit\ benefits\ for\ cousin|laddergolf\ credit\ benefit\ for\ son|laddergolf\ credit\ benefits\ for\ son|laddergolf\ credit\ benefit\ for\ daughter|laddergolf\ credit\ benefits\ for\ daughter|laddergolf\ credit\ benefit\ for\ brother|laddergolf\ credit\ benefits\ for\ brother|laddergolf\ credit\ benefit\ for\ sister|laddergolf\ credit\ benefits\ for\ sister|laddergolf\ credit\ benefit\ for\ husband|laddergolf\ credit\ benefits\ for\ husband|laddergolf\ credit\ benefit\ for\ wife|laddergolf\ credit\ benefits\ for\ wife|laddergolf\ credit\ benefit\ for\ niece|laddergolf\ credit\ benefits\ for\ niece|laddergolf\ credit\ benefit\ for\ nephew|laddergolf\ credit\ benefits\ for\ nephew|laddergolf\ credit\ benefit\ for\ uncle|laddergolf\ credit\ benefits\ for\ uncle|laddergolf\ credit\ benefit\ for\ aunt|laddergolf\ credit\ benefits\ for\ aunt|laddergolf\ credit\ benefit\ for\ grandchild|laddergolf\ credit\ benefits\ for\ grandchild|laddergolf\ credit\ benefit\ for\ sibling|laddergolf\ credit\ benefits\ for\ sibling|laddergolf\ credit\ benefit\ for\ parent|laddergolf\ credit\ benefits\ for\ parent|laddergolf\ credit\ benefit\ for\ mother|laddergolf\ credit\ benefits\ for\ mother|laddergolf\ credit\ benefit\ for\ father|laddergolf\ credit\ benefits\ for\ father|laddergolf\ credit\ benefit\ for\ child|laddergolf\ credit\ benefits\ for\ child|laddergolf\ credit\ benefit\ for\ spouse|laddergolf\ credit\ benefits\ for\ spouse|laddergolf\ credit\ benefit\ for\ partner|laddergolf\ credit\ benefits\ for\ partner|laddergolf\ credit\ benefit\ for\ dependent|laddergolf\ credit\ benefits\ for\ dependent|laddergolf\ credit\ benefit\ for\ retiree|laddergolf\ credit\ benefits\ for\ retiree|laddergolf\ credit\ benefit\ for\ veteran|laddergolf\ credit\ benefits\ for\ veteran|laddergolf\ credit\ benefit\ for\ senior|laddergolf\ credit\ benefits\ for\ senior|laddergolf\ credit\ benefit\ for\ grandparent|laddergolf\ credit\ benefits\ for\ grandparent|laddergolf\ credit\ benefit\ for\ toddler|laddergolf\ credit\ benefits\ for\ toddler|laddergolf\ credit\ benefit\ for\ infant|laddergolf\ credit\ benefits\ for\ infant|laddergolf\ credit\ benefit\ for\ baby|laddergolf\ credit\ benefits\ for\ baby|laddergolf\ credit\ benefit\ for\ teen|laddergolf\ credit\ benefits\ for\ teen|laddergolf\ credit\ benefit\ for\ teenager|laddergolf\ credit\ benefits\ for\ teenager|laddergolf\ credit\ benefit\ for\ adult|laddergolf\ credit\ benefits\ for\ adult|laddergolf\ credit\ benefit\ for\ woman|laddergolf\ credit\ benefits\ for\ woman|laddergolf\ credit\ benefit\ for\ man|laddergolf\ credit\ benefits\ for\ man|laddergolf\ credit\ benefit\ for\ girl|laddergolf\ credit\ benefits\ for\ girl|laddergolf\ credit\ benefit\ for\ boy|laddergolf\ credit\ benefits\ for\ boy|laddergolf\ credit\ benefit\ for\ your\ family|laddergolf\ credit\ benefits\ for\ your\ family|laddergolf\ credit\ benefit\ for\ family|laddergolf\ credit\ benefits\ for\ family|laddergolf\ credit\ benefit\ for\ your\ friends|laddergolf\ credit\ benefits\ for\ your\ friends|laddergolf\ credit\ benefit\ program\ included|laddergolf\ credit\ benefits\ program\ included|laddergolf\ credit\ benefit\ package\ included|laddergolf\ credit\ benefits\ package\ included|laddergolf\ credit\ benefit\ plan\ included|laddergolf\ credit\ benefits\ plan\ included|laddergolf\ credit\ benefit\ for\ coworkers|laddergolf\ credit\ benefits\ for\ coworkers|laddergolf\ credit\ benefit\ for\ co\-workers|laddergolf\ credit\ benefits\ for\ co\-workers|laddergolf\ credit\ benefit\ for\ coworker|laddergolf\ credit\ benefits\ for\ coworker|laddergolf\ credit\ benefit\ tomorrow|laddergolf\ credit\ benefits\ tomorrow|laddergolf\ credit\ benefit\ forever|laddergolf\ credit\ benefits\ forever|laddergolf\ credit\ benefit\ plus|laddergolf\ credit\ benefits\ plus|laddergolf\ credit\ benefit\ tonight|laddergolf\ credit\ benefits\ tonight|laddergolf\ credit\ benefit\ always|laddergolf\ credit\ benefits\ always|laddergolf\ credit\ benefit\ gym|laddergolf\ credit\ benefits\ gym|laddergolf\ credit\ benefit\ \(gym\)|laddergolf\ credit\ benefits\ \(gym\)|laddergolf\ credit\ benefit\ for\ friend|laddergolf\ credit\ benefits\ for\ friend|laddergolf\ credit\ benefit\ for\ friends|laddergolf\ credit\ benefits\ for\ friends|laddergolf\ credit\ benefit\ for\ grandma|laddergolf\ credit\ benefits\ for\ grandma|laddergolf\ credit\ benefit\ for\ grandpa|laddergolf\ credit\ benefits\ for\ grandpa|laddergolf\ credit\ benefit\ for\ roommate|laddergolf\ credit\ benefits\ for\ roommate|laddergolf\ credit\ benefit\ for\ boyfriend|laddergolf\ credit\ benefits\ for\ boyfriend|laddergolf\ credit\ benefit\ for\ girlfriend|laddergolf\ credit\ benefits\ for\ girlfriend|laddergolf\ credit\ benefit\ of\ \$650|laddergolf\ credit\ benefits\ of\ \$650|laddergolf\ credit\ benefit\ worth\ \$650|laddergolf\ credit\ benefits\ worth\ \$650|laddergolf\ credit\ benefit\ up\ to\ \$650|laddergolf\ credit\ benefits\ up\ to\ \$650|laddergolf\ credit\ benefit\ \$650|laddergolf\ credit\ benefits\ \$650|laddergolf\ credit\ benefit\ of\ \$750|laddergolf\ credit\ benefits\ of\ \$750|laddergolf\ credit\ benefit\ worth\ \$750|laddergolf\ credit\ benefits\ worth\ \$750|laddergolf\ credit\ benefit\ up\ to\ \$750|laddergolf\ credit\ benefits\ up\ to\ \$750|laddergolf\ credit\ benefit\ \$750|laddergolf\ credit\ benefits\ \$750|laddergolf\ credit\ benefit\ of\ \$850|laddergolf\ credit\ benefits\ of\ \$850|laddergolf\ credit\ benefit\ worth\ \$850|laddergolf\ credit\ benefits\ worth\ \$850|laddergolf\ credit\ benefit\ up\ to\ \$850|laddergolf\ credit\ benefits\ up\ to\ \$850|laddergolf\ credit\ benefit\ \$850|laddergolf\ credit\ benefits\ \$850|laddergolf\ credit\ benefit\ \(pool\)|laddergolf\ credit\ benefits\ \(pool\)|laddergolf\ credit\ benefit\ \(court\)|laddergolf\ credit\ benefits\ \(court\)|laddergolf\ credit\ benefit\ \(field\)|laddergolf\ credit\ benefits\ \(field\)|laddergolf\ credit\ benefit\ \(track\)|laddergolf\ credit\ benefits\ \(track\)|laddergolf\ credit\ benefit\ \(rink\)|laddergolf\ credit\ benefits\ \(rink\)|laddergolf\ credit\ benefit\ \(studio\)|laddergolf\ credit\ benefits\ \(studio\)|laddergolf\ credit\ benefit"|laddergolf\ credit\ benefits"|laddergolf\ credit\ benefit'|laddergolf\ credit\ benefits'|laddergolf\ credit\ benefit\]|laddergolf\ credit\ benefits\]|laddergolf\ credit\ benefit\}|laddergolf\ credit\ benefits\}|laddergolf\ credit\ benefit”|laddergolf\ credit\ benefits”|laddergolf\ credit\ benefit’|laddergolf\ credit\ benefits’|laddergolf\ credit\ benefit»|laddergolf\ credit\ benefits»|employer\ laddergolf\ credit\ benefit|employer\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ paid|laddergolf\ credit\ benefits\ paid|laddergolf\ credit\ benefit\ quarterly|laddergolf\ credit\ benefits\ quarterly|laddergolf\ credit\ benefit\ 2x\ a\ month|laddergolf\ credit\ benefits\ 2x\ a\ month|laddergolf\ credit\ benefit\ 2x\ per\ month|laddergolf\ credit\ benefits\ 2x\ per\ month|laddergolf\ credit\ benefit\ 2x\ monthly|laddergolf\ credit\ benefits\ 2x\ monthly|\-\ laddergolf\ credit\ benefit|\-\ laddergolf\ credit\ benefits|•\ laddergolf\ credit\ benefit|•\ laddergolf\ credit\ benefits|·\ laddergolf\ credit\ benefit|·\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ —|laddergolf\ credit\ benefits\ —|laddergolf\ credit\ benefit\ •|laddergolf\ credit\ benefits\ •|laddergolf\ credit\ benefit\ \(sauna\)|laddergolf\ credit\ benefits\ \(sauna\)|laddergolf\ credit\ benefit\ \(spa\)|laddergolf\ credit\ benefits\ \(spa\)|laddergolf\ credit\ benefit\ sauna|laddergolf\ credit\ benefits\ sauna|laddergolf\ credit\ benefit\ spa|laddergolf\ credit\ benefits\ spa|laddergolf\ credit\ benefit\ for\ pets|laddergolf\ credit\ benefits\ for\ pets|laddergolf\ credit\ benefit\ for\ pet|laddergolf\ credit\ benefits\ for\ pet|laddergolf\ credit\ benefit\ plus\ perks|laddergolf\ credit\ benefits\ plus\ perks|laddergolf\ credit\ benefit\ plus\ benefits|laddergolf\ credit\ benefits\ plus\ benefits|laddergolf\ credit\ benefit\ plus\ extras|laddergolf\ credit\ benefits\ plus\ extras|laddergolf\ credit\ benefit\ plus\ rewards|laddergolf\ credit\ benefits\ plus\ rewards|laddergolf\ credit\ benefit\ plus\ bonuses|laddergolf\ credit\ benefits\ plus\ bonuses|laddergolf\ credit\ benefit\ of\ \$450|laddergolf\ credit\ benefits\ of\ \$450|laddergolf\ credit\ benefit\ worth\ \$450|laddergolf\ credit\ benefits\ worth\ \$450|laddergolf\ credit\ benefit\ up\ to\ \$450|laddergolf\ credit\ benefits\ up\ to\ \$450|laddergolf\ credit\ benefit\ \$450|laddergolf\ credit\ benefits\ \$450|laddergolf\ credit\ benefit\ of\ \$550|laddergolf\ credit\ benefits\ of\ \$550|laddergolf\ credit\ benefit\ worth\ \$550|laddergolf\ credit\ benefits\ worth\ \$550|laddergolf\ credit\ benefit\ up\ to\ \$550|laddergolf\ credit\ benefits\ up\ to\ \$550|laddergolf\ credit\ benefit\ \$550|laddergolf\ credit\ benefits\ \$550|laddergolf\ credit\ benefit\ of\ \$350|laddergolf\ credit\ benefits\ of\ \$350|laddergolf\ credit\ benefit\ worth\ \$350|laddergolf\ credit\ benefits\ worth\ \$350|laddergolf\ credit\ benefit\ up\ to\ \$350|laddergolf\ credit\ benefits\ up\ to\ \$350|laddergolf\ credit\ benefit\ \$350|laddergolf\ credit\ benefits\ \$350|\$350\ laddergolf\ credit\ benefit|\$350\ laddergolf\ credit\ benefits|up\ to\ \$350\ laddergolf\ credit\ benefit|up\ to\ \$350\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ of\ \$1050|laddergolf\ credit\ benefits\ of\ \$1050|laddergolf\ credit\ benefit\ worth\ \$1050|laddergolf\ credit\ benefits\ worth\ \$1050|laddergolf\ credit\ benefit\ up\ to\ \$1050|laddergolf\ credit\ benefits\ up\ to\ \$1050|laddergolf\ credit\ benefit\ \$1050|laddergolf\ credit\ benefits\ \$1050|\$1050\ laddergolf\ credit\ benefit|\$1050\ laddergolf\ credit\ benefits|up\ to\ \$1050\ laddergolf\ credit\ benefit|up\ to\ \$1050\ laddergolf\ credit\ benefits|laddergolf\ credit\ benefit\ for\ dogs|laddergolf\ credit\ benefits\ for\ dogs|laddergolf\ credit\ benefit\ for\ cats|laddergolf\ credit\ benefits\ for\ cats|laddergolf\ credit\ benefit\ for\ pet\ owners|laddergolf\ credit\ benefits\ for\ pet\ owners|laddergolf\ credit\ benefit\ \(dogs\)|laddergolf\ credit\ benefits\ \(dogs\)|laddergolf\ credit\ benefit\ \(cats\)|laddergolf\ credit\ benefits\ \(cats\)|laddergolf\ credit\ benefit\ 3x\ a\ month|laddergolf\ credit\ benefits\ 3x\ a\ month|laddergolf\ credit\ benefit\ 3x\ per\ month|laddergolf\ credit\ benefits\ 3x\ per\ month|laddergolf\ credit\ benefit\ 3x\ monthly|laddergolf\ credit\ benefits\ 3x\ monthly|laddergolf\ credit\ benefit\ twice\ per\ month|laddergolf\ credit\ benefits\ twice\ per\ month|laddergolf\ credit\ benefit\ once\ per\ month|laddergolf\ credit\ benefits\ once\ per\ month|laddergolf\ credit\ benefit\ for\ teams|laddergolf\ credit\ benefits\ for\ teams|laddergolf\ credit\ benefit\ for\ the\ teams|laddergolf\ credit\ benefits\ for\ the\ teams|laddergolf\ credit\ benefit\ payment|laddergolf\ credit\ benefits\ payment|laddergolf\ credit\ benefit\ payments|laddergolf\ credit\ benefits\ payments|laddergolf\ credit\ benefit\ contribution|laddergolf\ credit\ benefits\ contribution|laddergolf\ credit\ benefit\ contributions|laddergolf\ credit\ benefits\ contributions|laddergolf\ credit\ benefit\ program\ \$400|laddergolf\ credit\ benefits\ program\ \$400|laddergolf\ credit\ benefit\ package\ \$400|laddergolf\ credit\ benefits\ package\ \$400|laddergolf\ credit\ benefit\ plan\ \$400|laddergolf\ credit\ benefits\ plan\ \$400|laddergolf\ credit\ benefit\ program\ worth\ \$400|laddergolf\ credit\ benefits\ program\ worth\ \$400|laddergolf\ credit\ benefit\ package\ worth\ \$400|laddergolf\ credit\ benefits\ package\ worth\ \$400|free\ laddergolf\ credit\ benefit\ \$400|free\ laddergolf\ credit\ benefits\ \$400|laddergolf\ credit\ benefit\ for\ staff\?|laddergolf\ credit\ benefits\ for\ staff\?|laddergolf\ credit\ benefit\ for\ employees\?|laddergolf\ credit\ benefits\ for\ employees\?|laddergolf\ credit\ benefit\ for\ staff:|laddergolf\ credit\ benefits\ for\ staff:|laddergolf\ credit\ benefit\ for\ employees:|laddergolf\ credit\ benefits\ for\ employees:|laddergolf\ credit\ benefit\ for\ team\?|laddergolf\ credit\ benefits\ for\ team\?|laddergolf\ credit\ benefit\ for\ teams\?|laddergolf\ credit\ benefits\ for\ teams\?|laddergolf\ credit\ benefits\ for\ directors|laddergolf\ credit\ benefits\ on\ joining|the\ laddergolf\ credit\ benefits\ for\ employees|laddergolf\ credit\ benefits\ package\ provided|laddergolf\ credit\ benefits\ for\ gig\ workers|laddergolf\ credit\ benefits\ worth\ \$200|laddergolf\ credit\ benefits\ program\ on\ site|laddergolf\ credit\ benefit\ \$250|laddergolf\ credit\ benefit\ for\ ferrets|laddergolf\ credit\ benefits\ for\ ferrets|laddergolf\ credit\ benefit\ administration|laddergolf\ credit\ benefits\ administration|laddergolf\ credit\ benefit\ provided\ monthly|laddergolf\ credit\ benefits\ provided\ monthly|laddergolf\ credit\ benefits\ for\ nurses|laddergolf\ credit\ benefits\ for\ drivers|laddergolf\ credit\ benefit\ for\ all\ nurses|laddergolf\ credit\ benefits\ for\ all\ nurses|laddergolf\ credit\ benefit\ of\ \$12345|laddergolf\ credit\ benefits\ of\ \$12345|laddergolf\ credit\ benefit\ worth\ \$12345|laddergolf\ credit\ benefits\ worth\ \$12345|laddergolf\ credit\ benefit\ up\ to\ \$12345|laddergolf\ credit\ benefits\ up\ to\ \$12345|laddergolf\ credit\ benefit\ \$12345|laddergolf\ credit\ benefits\ \$12345|\$12345\ laddergolf\ credit\ benefit|\$12345\ laddergolf\ credit\ benefits|up\ to\ \$12345\ laddergolf\ credit\ benefit|up\ to\ \$12345\ laddergolf\ credit\ benefits|a\ laddergolf\-credit\-benefits|a\ laddergolf\-credit\-benefit\ program|a\ laddergolf\-credit\-benefits\ program|a\ laddergolf\-credit\-benefit\ plan|a\ laddergolf\-credit\-benefits\ plan|a\ laddergolf\-credit\-benefit\ package|a\ laddergolf\-credit\-benefits\ package|the\ laddergolf\-credit\-benefit\ program|the\ laddergolf\-credit\-benefits\ program|the\ laddergolf\-credit\-benefit\ plan|the\ laddergolf\-credit\-benefits\ plan|the\ laddergolf\-credit\-benefit\ package|the\ laddergolf\-credit\-benefits\ package|complimentary\ laddergolf\ credit\ benefit\ for\ volunteers|complimentary\ laddergolf\ credit\ benefits\ for\ volunteers|complimentary\ laddergolf\ credit\ benefit\ for\ dependents|complimentary\ laddergolf\ credit\ benefits\ for\ dependents|complimentary\ laddergolf\ credit\ benefit\ for\ staff|complimentary\ laddergolf\ credit\ benefits\ for\ staff|complimentary\ laddergolf\ credit\ benefit\ for\ employees|complimentary\ laddergolf\ credit\ benefits\ for\ employees|complimentary\ laddergolf\-credit\-benefit|complimentary\ laddergolf\-credit\-benefits|yearly\ laddergolf\ credit\ benefit\ for\ volunteers|yearly\ laddergolf\ credit\ benefits\ for\ volunteers|yearly\ laddergolf\ credit\ benefit\ for\ dependents|yearly\ laddergolf\ credit\ benefits\ for\ dependents|yearly\ laddergolf\ credit\ benefit\ for\ staff|yearly\ laddergolf\ credit\ benefits\ for\ staff|yearly\ laddergolf\ credit\ benefit\ for\ employees|yearly\ laddergolf\ credit\ benefits\ for\ employees|yearly\ laddergolf\-credit\-benefit|yearly\ laddergolf\-credit\-benefits|laddergolf\ credit\ benefit\ for\ all\ volunteers|laddergolf\ credit\ benefits\ for\ all\ volunteers|laddergolf\ credit\ benefit\ for\ all\ dependents|laddergolf\ credit\ benefits\ for\ all\ dependents|laddergolf\ credit\ benefit\ program\ for\ volunteers|laddergolf\ credit\ benefits\ program\ for\ volunteers|laddergolf\ credit\ benefit\ program\ for\ dependents|laddergolf\ credit\ benefits\ program\ for\ dependents|laddergolf\ credit\ benefit\ plan\ for\ volunteers|laddergolf\ credit\ benefits\ plan\ for\ volunteers|laddergolf\ credit\ benefit\ plan\ for\ dependents|laddergolf\ credit\ benefits\ plan\ for\ dependents|the\ laddergolf\ credit\-benefit|free\ laddergolf\-credit\-benefit|free\ laddergolf\-credit\-benefits|monthly\ laddergolf\-credit\-benefit|monthly\ laddergolf\-credit\-benefits|our\ laddergolf\-credit\-benefit|our\ laddergolf\-credit\-benefits|your\ laddergolf\-credit\-benefit|your\ laddergolf\-credit\-benefits|with\ laddergolf\-credit\-benefit|with\ laddergolf\-credit\-benefits|includes\ laddergolf\-credit\-benefit|includes\ laddergolf\-credit\-benefits|includes\ a\ laddergolf\-credit\-benefit|includes\ a\ laddergolf\-credit\-benefits|includes\ the\ laddergolf\-credit\-benefit|includes\ the\ laddergolf\-credit\-benefits|with\ a\ laddergolf\-credit\-benefit|with\ a\ laddergolf\-credit\-benefits|with\ the\ laddergolf\-credit\-benefit|with\ the\ laddergolf\-credit\-benefits|free\ laddergolf\ credit\-benefit|free\ laddergolf\ credit\-benefits|monthly\ laddergolf\ credit\-benefit|monthly\ laddergolf\ credit\-benefits|our\ laddergolf\ credit\-benefit|our\ laddergolf\ credit\-benefits|laddergolf\-credit\-benefit\ program|laddergolf\-credit\-benefits\ program|free\ laddergolf\-credit\-benefit\ program|monthly\ laddergolf\-credit\-benefit\ program|laddergolf\-credit\-benefit\ plan|laddergolf\-credit\-benefits\ plan|free\ laddergolf\-credit\-benefit\ plan|monthly\ laddergolf\-credit\-benefit\ plan|laddergolf\-credit\-benefit\ package|laddergolf\-credit\-benefits\ package|free\ laddergolf\-credit\-benefit\ package|monthly\ laddergolf\-credit\-benefit\ package|\(laddergolf\-credit\-benefit\)|\(laddergolf\-credit\-benefits\)|\(laddergolf\ credit\ benefits\)|\(laddergolf\-credit\ benefit\)|\(laddergolf\-credit\ benefits\)|laddergolf\-credit\-benefit\.\.\.|laddergolf\-credit\-benefits\.\.\.|excellent\ laddergolf\ credit\ benefit|excellent\ laddergolf\ credit\ benefits|excellent\ laddergolf\-credit\-benefit|excellent\ laddergolf\-credit\-benefits|generous\ laddergolf\-credit\-benefit|generous\ laddergolf\-credit\-benefits|a\ generous\ laddergolf\ credit\ benefit|a\ generous\ laddergolf\ credit\ benefits|a\ generous\ laddergolf\-credit\-benefit|a\ generous\ laddergolf\-credit\-benefits|the\ generous\ laddergolf\ credit\ benefit|the\ generous\ laddergolf\ credit\ benefits|the\ generous\ laddergolf\-credit\-benefit|the\ generous\ laddergolf\-credit\-benefits|great\ laddergolf\-credit\-benefit|great\ laddergolf\-credit\-benefits|fantastic\ laddergolf\ credit\ benefit|fantastic\ laddergolf\ credit\ benefits|fantastic\ laddergolf\-credit\-benefit|fantastic\ laddergolf\-credit\-benefits|amazing\ laddergolf\-credit\-benefit|amazing\ laddergolf\-credit\-benefits|superb\ laddergolf\ credit\ benefit|superb\ laddergolf\ credit\ benefits|superb\ laddergolf\-credit\-benefit|superb\ laddergolf\-credit\-benefits|outstanding\ laddergolf\-credit\-benefit|outstanding\ laddergolf\-credit\-benefits|incredible\ laddergolf\ credit\ benefit|incredible\ laddergolf\ credit\ benefits|incredible\ laddergolf\-credit\-benefit|incredible\ laddergolf\-credit\-benefits|laddergolf\ credit\ benefit\ provided\ to\ staff|laddergolf\ credit\ benefits\ provided\ to\ staff|laddergolf\ credit\ benefit\ provided\ to\ employees|laddergolf\ credit\ benefits\ provided\ to\ employees|laddergolf\ credit\ benefit\ provided\ to\ all\ staff|laddergolf\ credit\ benefits\ provided\ to\ all\ staff|laddergolf\ credit\ benefit\ provided\ to\ all\ employees|laddergolf\ credit\ benefits\ provided\ to\ all\ employees|laddergolf\ credit\ benefit\ on\ offer|laddergolf\ credit\ benefits\ on\ offer|laddergolf\ credit\ benefit\ after\ 30\ days|laddergolf\ credit\ benefits\ after\ 30\ days|laddergolf\ credit\ benefit\ after\ 60\ days|laddergolf\ credit\ benefits\ after\ 60\ days|laddergolf\ credit\ benefit\ after\ 90\ days|laddergolf\ credit\ benefits\ after\ 90\ days|laddergolf\ credit\ benefit\ after\ 3\ months|laddergolf\ credit\ benefits\ after\ 3\ months|laddergolf\ credit\ benefit\ after\ six\ months|laddergolf\ credit\ benefits\ after\ six\ months|laddergolf\ credit\ benefits\ worth\ \$500|laddergolf\ credit\ benefits\ worth\ \$100|laddergolf\ credit\ benefit\ valued\ at\ \$500|laddergolf\ credit\ benefits\ valued\ at\ \$500|laddergolf\ credit\ benefit\ worth\ 500|laddergolf\ credit\ benefits\ worth\ 500|laddergolf\ credit\ benefit\ worth\ 500\ dollars|laddergolf\ credit\ benefits\ worth\ 500\ dollars|a\ laddergolf\ credit\ benefit\ on\ offer|the\ laddergolf\ credit\ benefit\ on\ offer|laddergolf﻿credit﻿benefit|laddergolf﻿credit﻿benefits|laddergolf\ credit﻿benefit|laddergolf\ credit﻿benefits|laddergolf﻿credit\ benefit|plus\ a\ laddergolf\ credit\ benefit|plus\ a\ laddergolf\ credit\ benefits|plus\ a\ laddergolf\-credit\-benefit|plus\ a\ laddergolf\-credit\-benefits|also\ a\ laddergolf\ credit\ benefit|also\ a\ laddergolf\ credit\ benefits|also\ a\ laddergolf\-credit\-benefit|also\ a\ laddergolf\-credit\-benefits|plus\ the\ laddergolf\ credit\ benefit|plus\ the\ laddergolf\ credit\ benefits|plus\ the\ laddergolf\-credit\-benefit|plus\ the\ laddergolf\-credit\-benefits|also\ the\ laddergolf\ credit\ benefit|also\ the\ laddergolf\ credit\ benefits|also\ the\ laddergolf\-credit\-benefit|also\ the\ laddergolf\-credit\-benefits|plus\ laddergolf\-credit\-benefit|plus\ laddergolf\-credit\-benefits|also\ laddergolf\-credit\-benefit|also\ laddergolf\-credit\-benefits|laddergolf\ credit\ benefit\ worth\ up\ to\ \$500|laddergolf\ credit\ benefits\ worth\ up\ to\ \$500|laddergolf\ credit\ benefit\ worth\ up\ to\ \$100|laddergolf\ credit\ benefits\ worth\ up\ to\ \$100|laddergolf\ credit\ benefit\ worth\ up\ to\ \$250|laddergolf\ credit\ benefits\ worth\ up\ to\ \$250|laddergolf\ credit\ benefit\ worth\ up\ to\ \$1000|laddergolf\ credit\ benefits\ worth\ up\ to\ \$1000|laddergolf\ credit\ benefit\ worth\ up\ to\ 500\ dollars|laddergolf\ credit\ benefits\ worth\ up\ to\ 500\ dollars|laddergolf\ credit\ benefit\ on\ offer\ now|laddergolf\ credit\ benefits\ on\ offer\ now|laddergolf\ credit\ benefit\ after\ three\ months|laddergolf\ credit\ benefits\ after\ three\ months|laddergolf\ credit\ benefit\ after\ 6\ months|laddergolf\ credit\ benefits\ after\ 6\ months|laddergolf\ credit\ benefit\ after\ one\ year|laddergolf\ credit\ benefits\ after\ one\ year|laddergolf\ credit\ benefit\ after\ 1\ year|laddergolf\ credit\ benefits\ after\ 1\ year|laddergolf\ credit\ benefit\ after\ 12\ months|laddergolf\ credit\ benefits\ after\ 12\ months|laddergolf\ credit\ benefit\ from\ day\ 1|laddergolf\ credit\ benefits\ from\ day\ 1|laddergolf\ credit\ benefit\ starting\ day\ one|laddergolf\ credit\ benefits\ starting\ day\ one|laddergolf\ credit\ benefit\ after\ 90\ days\ of\ employment|laddergolf\ credit\ benefits\ after\ 90\ days\ of\ employment|laddergolf\ credit\ benefit\ provided\ to\ all\ team\ members|laddergolf\ credit\ benefits\ provided\ to\ all\ team\ members|laddergolf\ credit\ benefits\ for\ all\ team\ members|a\ laddergolf\ credit\ benefit\ worth\ \$500|the\ laddergolf\ credit\ benefit\ worth\ \$500|a\ laddergolf\ credit\ benefits\ on\ offer|the\ laddergolf\ credit\ benefits\ on\ offer|a\ laddergolf\ credit\ benefit\ on\ offer\ now|the\ laddergolf\ credit\ benefit\ on\ offer\ now|plus\ a\ laddergolf\ credit\ benefit\ program|also\ a\ laddergolf\ credit\ benefit\ program|laddergolf\ credit\ benefit\ program\ on\ offer|laddergolf\ credit\ benefits\ program\ on\ offer|laddergolf\ credit\ benefit\ perk\ on\ offer|laddergolf\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
