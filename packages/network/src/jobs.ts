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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\ program|innebandy\ ticket\ provided\ benefit|innebandy\ ticket\ allowance\ benefit|innebandy\ ticket\ stipend\ benefit|innebandy\ ticket\ coverage\ benefit|innebandy\ ticket\ perk\ benefit\ program|innebandy\ ticket\ access\ benefit\ program|innebandy\ ticket\ benefit\ provided|employee\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ included|innebandy\ ticket\ benefit\ package|includes\ innebandy\ ticket\ benefit|free\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\-program|innebandy\-ticket\ benefit\-program|innebandy\ ticket\ benefit\ plan|innebandy\ ticket\ benefit\ offered|innebandy\ ticket\ benefits\ program|innebandy\ ticket\-benefit|innebandy\-ticket\ benefit|innebandy\-ticket\-benefit|innebandy\ ticket\-benefit\ program|innebandy\ ticket\ benefits\ package|employee\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefits\ included|innebandy\-ticket\ benefits|innebandy\ ticket\ benefits\ plan|innebandy\ ticket\ benefits\ offered|includes\ innebandy\ ticket\ benefits|free\ innebandy\ ticket\ benefits|a\ innebandy\ ticket\ benefit|the\ innebandy\ ticket\ benefit|\(innebandy\ ticket\ benefit\)|innebandy\ ticket\ benefit\?|innebandy\ ticket\ benefit:|innebandy–ticket\ benefit|a\ innebandy\ ticket\ benefits|the\ innebandy\ ticket\ benefits|free\ innebandy\ ticket\ benefits\ program|free\ innebandy\ ticket\ benefit\ program|innebandy\ ticket\ benefit\ available|innebandy\ ticket\ benefits\ available|our\ innebandy\ ticket\ benefit|with\ innebandy\ ticket\ benefit|innebandy\ ticket–benefit|innebandy\ ticket\ benefit\ for\ employees|innebandy\ ticket\ benefits\ for\ employees|innebandy\ ticket\ benefit\ for\ staff|innebandy\ ticket\ benefits\ for\ staff|innebandy\ ticket\ benefit\ for\ all\ staff|innebandy\ ticket\ benefits\ for\ all\ staff|innebandy—ticket\ benefit|innebandy\ ticket—benefit|innebandy—ticket\ benefits|innebandy\ ticket—benefits|innebandy–ticket\ benefits|innebandy\ ticket–benefits|innebandy\ ticket\-benefits|innebandy\-ticket\-benefits|innebandy\ ticket\-benefits\ program|innebandy\-ticket\ benefits\ program|innebandy\ ticket\ benefit\ for\ all\ employees|innebandy\ ticket\ benefits\ for\ all\ employees|innebandy\-ticket\ benefit\ program|innebandy\-ticket\ benefit\ plan|innebandy\-ticket\ benefits\ plan|innebandy\ ticket\ benefit\ programs|innebandy\ ticket\ benefits\ programs|innebandy\ ticket\ benefits\-program|innebandy–ticket\ benefit\ program|innebandy—ticket\ benefit\ program|a\ innebandy\ ticket\ benefit\ program|the\ innebandy\ ticket\ benefit\ program|a\ innebandy\ ticket\ benefits\ program|innebandy–ticket–benefit|innebandy–ticket–benefits|innebandy—ticket—benefit|innebandy\ ticket\ benefit\ for\ team|innebandy\ ticket\ benefits\ for\ team|innebandy\ ticket\ benefit\ for\ the\ team|innebandy\ ticket\ benefits\ for\ the\ team|including\ innebandy\ ticket\ benefit|including\ innebandy\ ticket\ benefits|includes\ a\ innebandy\ ticket\ benefit|includes\ the\ innebandy\ ticket\ benefit|including\ a\ innebandy\ ticket\ benefit|including\ the\ innebandy\ ticket\ benefit|your\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\ packages|innebandy\ ticket\ benefit\ plans|innebandy\ ticket\ benefits\ packages|innebandy\ ticket\ benefits\ plans|innebandy\ ticket\ benefit\ for\ everyone|innebandy\ ticket\ benefits\ for\ everyone|innebandy\ ticket\ benefit\ for\ members|innebandy\ ticket\ benefit\ for\ workers|innebandy—ticket—benefits|innebandy\ ticket\ benefit\ for\ colleagues|innebandy\ ticket\ benefits\ for\ colleagues|innebandy\ ticket\ benefit\ for\ teammates|innebandy\ ticket\ benefits\ for\ teammates|innebandy\ ticket\ benefits\ for\ workers|innebandy\ ticket\ benefit\ for\ all\ workers|innebandy\ ticket\ benefit\ for\ personnel|innebandy\ ticket\ benefits\ for\ personnel|innebandy\ ticket\ benefit\ for\ all\ members|innebandy\ ticket\ benefit\ program\ for\ employees|innebandy\ ticket\ benefits\ program\ for\ employees|innebandy\ ticket\ benefit\ plan\ for\ staff|innebandy\ ticket\ benefits\ plan\ for\ staff|innebandy\ ticket\ benefit\ program\ for\ staff|innebandy\ ticket\ benefit\ plan\ for\ employees|innebandy\ ticket\ benefits\ program\ for\ staff|innebandy\ ticket\ benefits\ plan\ for\ employees|innebandy\ ticket\ benefit\ for\ our\ staff|innebandy\ ticket\ benefits\ for\ our\ staff|innebandy\ ticket\ benefit\ for\ our\ team|innebandy\ ticket\ benefits\ for\ our\ team|innebandy\ ticket\ benefit\ for\ our\ employees|employee\ innebandy\ ticket\ benefit\ program|employee\ innebandy\ ticket\ benefits\ program|employee\ innebandy\ ticket\ benefit\ plan|employees\ innebandy\ ticket\ benefit\ program|staff\ innebandy\ ticket\ benefit\ program|monthly\ innebandy\ ticket\ benefit|monthly\ innebandy\ ticket\ benefits|monthly\ innebandy\ ticket\ benefit\ program|monthly\ innebandy\ ticket\ benefits\ program|monthly\ innebandy\ ticket\ benefit\ plan|monthly\ innebandy\ ticket\ benefits\ plan|free\ innebandy\ ticket\ benefit\ plan|free\ innebandy\ ticket\ benefits\ plan|innebandy\ ticket\ benefit\ plan\ provided|innebandy\ ticket\ benefits\ plan\ provided|innebandy\ ticket\ benefit\ program\ provided|innebandy\ ticket\ benefit\ package\ provided|our\ innebandy\ ticket\ benefits|innebandy\-ticket\ benefit\ for\ staff|innebandy\-ticket\ benefits\ for\ staff|innebandy\-ticket\ benefit\ for\ employees|innebandy\-ticket\ benefit\ for\ team|innebandy\-ticket\ benefit\ for\ all\ employees|innebandy\-ticket\ benefit\ for\ all\ staff|innebandy\ ticket\ benefit\ for\ contractors|innebandy\ ticket\ benefits\ for\ contractors|innebandy\ ticket\ benefit\ scheme|innebandy\ ticket\ benefits\ scheme|a\ innebandy\-ticket\-benefit|a\ innebandy\-ticket\ benefit|a\ innebandy\ ticket\-benefit|the\ innebandy\-ticket\-benefit|the\ innebandy\-ticket\ benefits|the\ innebandy\ ticket\-benefits|the\ innebandy\-ticket\-benefits|innebandy\-ticket\ benefits\ programs|innebandy\-ticket\-benefits\ programs|innebandy\ ticket\-benefits\ programs|annual\ innebandy\ ticket\ benefit|annual\ innebandy\ ticket\ benefits|annual\ innebandy\ ticket\ benefit\ program|annual\ innebandy\ ticket\ benefit\ plan|innebandy\ ticket\ benefit\ for\ interns|innebandy\ ticket\ benefits\ for\ interns|innebandy\ ticket\ benefit\ program\ for\ interns|generous\ innebandy\ ticket\ benefit|generous\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ for\ you|innebandy\ ticket\ benefits\ for\ you|with\ a\ innebandy\ ticket\ benefit|with\ a\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ program\ for\ team|innebandy\ ticket\ benefits\ program\ for\ team|innebandy\ ticket\ benefit\ plan\ for\ team|innebandy\ ticket\ benefits\ plan\ for\ team|innebandy\ ticket\ benefit\ program\ for\ the\ team|innebandy\ ticket\ benefit\ plan\ for\ the\ team|innebandy\ ticket\ benefit\ program\ for\ our\ team|innebandy\ ticket\ benefit\ plan\ for\ our\ team|innebandy\ ticket\ benefit\ package\ for\ team|innebandy\ ticket\ benefits\ package\ for\ team|innebandy\ ticket\ benefit\ programs\ for\ team|innebandy\ ticket\ benefit\ plans\ for\ team|innebandy\ ticket\ benefit\ for\ new\ hires|innebandy\ ticket\ benefits\ for\ new\ hires|innebandy\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ innebandy\ ticket\ benefit|quarterly\ innebandy\ ticket\ benefits|quarterly\ innebandy\ ticket\ benefit\ program|quarterly\ innebandy\ ticket\ benefit\ plan|innebandy\ tickets\ benefit|innebandy\ tickets\ benefits|innebandy\ ticket\ benefit\ monthly|innebandy\ ticket\ benefits\ monthly|wellness\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\.\.\.|innebandy\ ticket\ benefit\ program\ for\ all\ employees|innebandy\ ticket\ benefit\ plan\ for\ all\ staff|innebandy\ ticket\ benefit\ package\ for\ employees|innebandy\ ticket\ benefit\ program\ for\ contractors|innebandy\ ticket\ benefit\ scheme\ for\ employees|innebandy\ ticket\ benefit\ for\ all\ team\ members|innebandy\ ticket\ benefit\ available\ for\ employees|innebandy\ ticket\ benefit\ included\ for\ staff|innebandy\ ticket\ benefit\ stipend|innebandy\ ticket\ benefit\ of\ \$100|innebandy\ ticket\ benefits\ program\ for\ all\ employees|innebandy\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ innebandy\ ticket\ benefit|free\ monthly\ innebandy\ ticket\ benefits|monthly\ free\ innebandy\ ticket\ benefit|free\ weekly\ innebandy\ ticket\ benefit|free\ annual\ innebandy\ ticket\ benefit|free\ quarterly\ innebandy\ ticket\ benefit|weekly\ innebandy\ ticket\ benefit|weekly\ innebandy\ ticket\ benefits|daily\ innebandy\ ticket\ benefit|daily\ innebandy\ ticket\ benefits|generous\ innebandy\ ticket\ benefit\ program|generous\ innebandy\ ticket\ benefits\ program|generous\ innebandy\ ticket\ benefit\ plan|generous\ innebandy\ ticket\ benefit\ package|monthly\ innebandy\ ticket\ benefit\ package|monthly\ innebandy\ ticket\ benefits\ package|annual\ innebandy\ ticket\ benefit\ package|quarterly\ innebandy\ ticket\ benefit\ package|weekly\ innebandy\ ticket\ benefit\ package|monthly\ innebandy\ ticket\ stipend\ benefit|innebandy\ ticket\ benefit\ entitlement|innebandy\ ticket\ benefits\ entitlement|innebandy\ ticket\ benefit\ offer|innebandy\ ticket\ benefits\ offer|innebandy\ ticket\ benefit\ perk|innebandy\ ticket\ benefits\ perk|innebandy\ ticket\ benefit\ available\ for\ staff|innebandy\ ticket\ benefit\ \(included\)|innebandy\ ticket\ benefits\ \(included\)|free\ innebandy\ ticket\ benefit\ for\ staff|free\ innebandy\ ticket\ benefits\ for\ staff|free\ innebandy\ ticket\ benefit\ for\ employees|free\ innebandy\ ticket\ benefits\ for\ employees|free\ innebandy\ ticket\ benefit\ for\ team|free\ innebandy\ ticket\ benefit\ for\ all\ staff|free\ innebandy\ ticket\ benefit\ for\ our\ staff|free\ innebandy\ ticket\ benefit\ for\ our\ team|our\ innebandy\ ticket\ benefit\ program|our\ innebandy\ ticket\ benefits\ program|our\ innebandy\ ticket\ benefit\ plan|our\ innebandy\ ticket\ benefits\ plan|our\ innebandy\ ticket\ benefit\ package|our\ innebandy\ ticket\ benefits\ package|your\ innebandy\ ticket\ benefit\ program|your\ innebandy\ ticket\ benefit\ plan|innebandy\ ticket\ benefit\ for\ remote\ staff|innebandy\ ticket\ benefits\ for\ remote\ staff|innebandy\ ticket\ benefit\ for\ remote\ employees|innebandy\ ticket\ benefits\ for\ remote\ employees|innebandy\ ticket\ benefit\ for\ remote\ team|innebandy\ ticket\ benefit\ for\ remote\ workers|innebandy\ ticket\ benefit\ for\ remote\ team\ members|remote\ innebandy\ ticket\ benefit|remote\ innebandy\ ticket\ benefits|remote\ innebandy\ ticket\ benefit\ program|innebandy\ ticket\ benefit\ for\ hybrid\ staff|innebandy\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\ for\ on\-site\ staff|staff\ innebandy\ ticket\ benefit|staff\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ schemes|innebandy\ ticket\ benefits\ schemes|innebandy\ ticket\ benefit\ of\ \$50|innebandy\ ticket\ benefits\ of\ \$50|innebandy\ ticket\ benefit\ of\ \$25|innebandy\ ticket\ benefit\ of\ \$200|monthly\ free\ innebandy\ ticket\ benefits|free\ monthly\ innebandy\ ticket\ benefit\ program|with\ innebandy\ ticket\ benefits|with\ the\ innebandy\ ticket\ benefit|with\ the\ innebandy\ ticket\ benefits|our\ innebandy\ ticket\ benefit\ for\ staff|our\ innebandy\ ticket\ benefits\ for\ staff|our\ innebandy\ ticket\ benefit\ for\ employees|our\ innebandy\ ticket\ benefit\ for\ team|your\ innebandy\ ticket\ benefit\ for\ staff|innebandy\ ticket\ benefits\ provided|innebandy\ ticket\ benefit\ provided\ for\ staff|weekly\ innebandy\ ticket\ benefit\ program|weekly\ innebandy\ ticket\ benefits\ program|weekly\ innebandy\ ticket\ benefit\ plan|daily\ innebandy\ ticket\ benefit\ program|innebandy\ ticket\ benefit\ for\ part\-timers|innebandy\ ticket\ benefits\ for\ part\-timers|innebandy\ ticket\ benefit\ for\ part\-time\ staff|innebandy\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ innebandy\ ticket\ benefit|complimentary\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ for\ vendors|innebandy\ ticket\ benefits\ for\ vendors|innebandy\ ticket\ benefit\ onsite|innebandy\ ticket\ benefits\ onsite|innebandy\ ticket\ benefit\ on\-site|innebandy\ ticket\ benefit\ for\ seasonal\ staff|innebandy\ ticket\ benefits\ for\ seasonal\ staff|innebandy\ ticket\ benefit\ for\ temporary\ staff|innebandy\ ticket\ benefits\ for\ temporary\ staff|innebandy\ ticket\ benefit\ for\ contract\ staff|innebandy\ ticket\ benefits\ for\ contract\ staff|innebandy\ ticket\ benefits\ for\ on\-site\ staff|innebandy\ ticket\ benefits\ for\ on\-site\ employees|innebandy\ ticket\ benefits\ for\ hybrid\ staff|innebandy\ ticket\ benefits\ for\ hybrid\ employees|innebandy\ ticket\ benefit\ for\ hybrid\ team|innebandy\ ticket\ benefits\ for\ hybrid\ team|innebandy\ ticket\ benefits\ for\ remote\ workers|innebandy\ ticket\ benefit\ for\ on\-site\ team|innebandy\ ticket\ benefits\ for\ on\-site\ team|innebandy\ ticket\ benefit\ for\ on\-site\ workers|innebandy\ ticket\ benefits\ for\ on\-site\ workers|innebandy\ ticket\ benefit\ included\ for\ everyone|innebandy\ ticket\ benefits\ included\ for\ everyone|innebandy\ ticket\ benefit\ \(free\)|innebandy\ ticket\ benefits\ \(free\)|innebandy\ ticket\ benefit\ for\ seasonal\ employees|innebandy\ ticket\ benefit\ for\ temporary\ employees|seasonal\ innebandy\ ticket\ benefit|temporary\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\ for\ seasonal\ workers|innebandy\ ticket\ benefits\ for\ seasonal\ workers|innebandy\ ticket\ benefit\ for\ contract\ workers|innebandy\ ticket\ benefits\ for\ contract\ workers|innebandy\ ticket\ benefit\ for\ hybrid\ workers|innebandy\ ticket\ benefits\ for\ hybrid\ workers|innebandy\ ticket\ benefits\ for\ all\ workers|innebandy\ ticket\ benefit\ options|innebandy\ ticket\ benefits\ options|innebandy\ ticket\ benefit\ option|innebandy\ ticket\ benefit\ for\ volunteers|innebandy\ ticket\ benefits\ for\ volunteers|innebandy\ ticket\ benefits\?|innebandy\ ticket\ benefits:|innebandy\ ticket\ benefits\.|innebandy\ ticket\ benefits!|innebandy\ ticket\ benefits\)|innebandy\ ticket\ benefit\ included\ for\ all|employees\ innebandy\ ticket\ benefit|employees\ innebandy\ ticket\ benefits|a\ innebandy\ ticket\ benefit\ for\ employees|a\ innebandy\ ticket\ benefit\ for\ staff|the\ innebandy\ ticket\ benefit\ for\ employees|the\ innebandy\ ticket\ benefit\ for\ staff|innebandy\ ticket\ benefit\ for\ the\ whole\ team|innebandy\ ticket\ benefits\ for\ the\ whole\ team|innebandy\ ticket\ benefit\ for\ everybody|innebandy\ ticket\ benefits\ for\ everybody|paid\ innebandy\ ticket\ benefit|paid\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ reimbursement|innebandy\ ticket\ benefits\ reimbursement|innebandy\ ticket\ benefit\ for\ new\ staff|innebandy\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ innebandy\ ticket\ benefit|includes\ generous\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\ for\ new\ employees|innebandy\ ticket\ benefits\ for\ new\ employees|innebandy\ ticket\ benefit\ for\ all|innebandy\ ticket\ benefits\ for\ all|innebandy\ ticket\ benefit\ for\ the\ staff|innebandy\ ticket\ benefits\ for\ the\ staff|innebandy\ ticket\ benefit\ for\ the\ employees|innebandy\ ticket\ benefits\ for\ the\ employees|innebandy\ ticket\ benefit\ for\ people|innebandy\ ticket\ benefits\ for\ people|innebandy\ ticket\ benefit\ for\ the\ office|innebandy\ ticket\ benefits\ for\ the\ office|offers\ innebandy\ ticket\ benefit|offers\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ at\ no\ cost|innebandy\ ticket\ benefits\ at\ no\ cost|innebandy\ ticket\ benefit\ annually|innebandy\ ticket\ benefits\ annually|innebandy\ ticket\ benefit\ yearly|innebandy\ ticket\ benefits\ yearly|innebandy\ ticket\ benefit\ for\ staff\ members|innebandy\ ticket\ benefits\ for\ staff\ members|innebandy\ ticket\ benefit\ of\ \$75|innebandy\ ticket\ benefit\ of\ \$150|innebandy\ ticket\ benefit\ of\ \$1000|yearly\ innebandy\ ticket\ benefit|yearly\ innebandy\ ticket\ benefits|we\ offer\ a\ innebandy\ ticket\ benefit|we\ offer\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\ applies|innebandy\ ticket\ benefits\ apply|innebandy\ ticket\ benefit\ eligibility|innebandy\ ticket\ benefits\ eligibility|innebandy\ ticket\ benefit\ for\ freelancers|innebandy\ ticket\ benefits\ for\ freelancers|innebandy\ ticket\ benefit\ for\ gig\ workers|innebandy\ ticket\ benefit\ for\ shift\ workers|innebandy\ ticket\ benefit\ for\ night\ staff|innebandy\ ticket\ benefit\ for\ weekend\ staff|innebandy\ ticket\ benefit\ for\ hourly\ staff|innebandy\ ticket\ benefit\ for\ managers|innebandy\ ticket\ benefit\ for\ directors|innebandy\ ticket\ benefit\ for\ drivers|innebandy\ ticket\ benefit\ for\ nurses|innebandy\ ticket\ benefit\ for\ trainees|innebandy\ ticket\ benefit\ for\ part\-time\ workers|innebandy\ ticket\ benefits\ for\ part\-time\ workers|innebandy\ ticket\ benefit\ for\ full\-time\ workers|innebandy\ ticket\ benefits\ for\ full\-time\ workers|innebandy\ ticket\ benefit\ for\ our\ contractors|innebandy\ ticket\ benefits\ for\ our\ contractors|innebandy\ ticket\ benefit\ of\ \$250|innebandy\ ticket\ benefit\ of\ \$300|innebandy\ ticket\ benefit\ worth\ \$100|innebandy\ ticket\ benefit\ worth\ \$500|innebandy\ ticket\ benefit\ up\ to\ \$100|innebandy\ ticket\ benefits\ up\ to\ \$100|innebandy\ ticket\ benefit\ \(monthly\)|innebandy\ ticket\ benefits\ \(monthly\)|innebandy\ ticket\ benefit\ \(remote\)|innebandy\ ticket\ benefit\ \(for\ employees\)|innebandy\ ticket\ benefit\ subsidy|innebandy\ ticket\ benefit\ discount|innebandy\ ticket\ benefit\ voucher|subsidized\ innebandy\ ticket\ benefit|subsidized\ innebandy\ ticket\ benefits|company\ innebandy\ ticket\ benefit|company\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ –\ program|innebandy\ ticket\ benefit\ –\ included|innebandy\ ticket\ benefit!!|innebandy\ ticket\ benefits!!|innebandy\ ticket\ benefit!\?|innebandy\ ticket\ benefit\ for\ students|innebandy\ ticket\ benefits\ for\ students|innebandy\ ticket\ benefit\ for\ learners|innebandy\ ticket\ benefits\ for\ learners|innebandy\ ticket\ benefit\ for\ pupils|innebandy\ ticket\ benefit\ for\ teachers|innebandy\ ticket\ benefit\ for\ parents|innebandy\ ticket\ benefit\ for\ graduates|innebandy\ ticket\ benefit\ for\ alumni|innebandy\ ticket\ benefit\ for\ a\ student|student\ innebandy\ ticket\ benefit|student\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ credit|innebandy\ ticket\ benefits\ credit|innebandy\ ticket\ benefit\ credits|innebandy\ ticket\ benefit\ worth\ \$250|innebandy\ ticket\ benefits\ worth\ \$250|innebandy\ ticket\ benefit\ worth\ \$50|innebandy\ ticket\ benefit\ worth\ \$200|innebandy\ ticket\ benefit\ worth\ \$75|innebandy\ ticket\ benefit\ worth\ \$150|innebandy\ ticket\ benefit\ of\ \$500|innebandy\ ticket\ benefits\ of\ \$500|innebandy\ ticket\ benefit\ up\ to\ \$250|innebandy\ ticket\ benefits\ up\ to\ \$250|innebandy\ ticket\ benefit\ allowance|innebandy\ ticket\ benefits\ allowance|innebandy\ ticket\ benefit\ cashback|innebandy\ ticket\ benefit\ rebate|innebandy\ ticket\ benefit\ refund|innebandy\ ticket\ benefit\-programs|innebandy\ ticket\ benefits\-programs|innebandy\ ticket\ benefit\-plans|innebandy\ ticket\ benefit\-packages|innebandy\ ticket\ benefit–program|innebandy\ ticket\ benefit–programs|innebandy\ ticket\ benefit–plan|innebandy\ ticket\ benefit–plans|innebandy\ ticket\ benefit–package|innebandy\ ticket\ benefit–packages|innebandy\ ticket\ benefits–program|innebandy\ ticket\ benefits–programs|innebandy\ ticket\ benefit—program|innebandy\ ticket\ benefit—programs|innebandy\ ticket\ benefit—plan|innebandy\ ticket\ benefit—package|innebandy\ ticket\ benefit\ \(staff\)|innebandy\ ticket\ benefits\ \(staff\)|innebandy\ ticket\ benefit\ \(employees\)|innebandy\ ticket\ benefit\ \(team\)|innebandy\ ticket\ benefit\ \(all\ staff\)|innebandy\ ticket\ benefit\ \(everyone\)|innebandy\ ticket\ benefit\ \(for\ staff\)|no\ innebandy\ ticket\ benefit|no\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ policy|innebandy\ ticket\ benefits\ policy|innebandy\ ticket\ benefit\ policies|innebandy\ ticket\ benefits–plan|innebandy\ ticket\ benefits–plans|innebandy\ ticket\ benefits–package|innebandy\ ticket\ benefits–packages|innebandy\ ticket\ benefits—program|innebandy\ ticket\ benefits—programs|innebandy\ ticket\ benefits—plan|innebandy\ ticket\ benefits—plans|innebandy\ ticket\ benefits—package|innebandy\ ticket\ benefits—packages|innebandy\ ticket\ benefit—plans|innebandy\ ticket\ benefit—packages|innebandy\ ticket\ benefit\-perk|innebandy\ ticket\ benefit\-perks|innebandy\ ticket\ benefits\-perk|innebandy\ ticket\ benefit\-scheme|innebandy\ ticket\ benefit\-schemes|innebandy\ ticket\ benefit\-option|innebandy\ ticket\ benefit\-options|innebandy\ ticket\ benefit\-policy|innebandy\ ticket\ benefit\-policies|innebandy\ ticket\ benefit\-entitlement|innebandy\ ticket\ benefit\-reimbursement|innebandy\ ticket\ benefit\-stipend|innebandy\ ticket\ benefit\-allowance|a\ innebandy\ ticket\ benefit\ plan|a\ innebandy\ ticket\ benefit\ plans|a\ innebandy\ ticket\ benefit\ package|a\ innebandy\ ticket\ benefit\ packages|a\ innebandy\ ticket\ benefits\ plan|a\ innebandy\ ticket\ benefits\ package|a\ innebandy\ ticket\ benefit\ perk|a\ innebandy\ ticket\ benefit\ scheme|a\ innebandy\ ticket\ benefit\ policy|the\ innebandy\ ticket\ benefit\ plan|the\ innebandy\ ticket\ benefit\ package|the\ innebandy\ ticket\ benefits\ plan|the\ innebandy\ ticket\ benefits\ package|the\ innebandy\ ticket\ benefit\ perk|the\ innebandy\ ticket\ benefit\ scheme|innebandy\ ticket\ benefit\ today|innebandy\ ticket\ benefits\ today|innebandy\ ticket\ benefit\ now|innebandy\ ticket\ benefits\ now|innebandy\ ticket\ benefit\ plan\ today|innebandy\ ticket\ benefit\ program\ today|innebandy\ ticket\ benefit\ of\ \$400|innebandy\ ticket\ benefits\ of\ \$400|innebandy\ ticket\ benefit\ worth\ \$400|innebandy\ ticket\ benefits\ worth\ \$400|innebandy\ ticket\ benefit\ up\ to\ \$400|innebandy\ ticket\ benefits\ up\ to\ \$400|innebandy\ ticket\ benefit\ of\ \$600|innebandy\ ticket\ benefits\ of\ \$600|innebandy\ ticket\ benefit\ worth\ \$600|innebandy\ ticket\ benefits\ worth\ \$600|innebandy\ ticket\ benefit\ up\ to\ \$600|innebandy\ ticket\ benefits\ up\ to\ \$600|innebandy\ ticket\ benefit\ of\ \$800|innebandy\ ticket\ benefits\ of\ \$800|innebandy\ ticket\ benefit\ worth\ \$800|innebandy\ ticket\ benefits\ worth\ \$800|innebandy\ ticket\ benefit\ up\ to\ \$800|innebandy\ ticket\ benefits\ up\ to\ \$800|innebandy\ ticket\ benefit\ for\ dads|innebandy\ ticket\ benefits\ for\ dads|innebandy\ ticket\ benefit\ for\ fathers|innebandy\ ticket\ benefits\ for\ fathers|innebandy\ ticket\ benefits\ for\ parents|innebandy\ ticket\ benefit\ for\ crew|innebandy\ ticket\ benefits\ for\ crew|innebandy\ ticket\ benefit\ for\ aides|innebandy\ ticket\ benefits\ for\ aides|innebandy\ ticket\ benefit\ for\ temps|innebandy\ ticket\ benefits\ for\ temps|innebandy\ ticket\ benefit\ for\ helpers|innebandy\ ticket\ benefits\ for\ helpers|innebandy\ ticket\ benefit\ for\ apprentices|innebandy\ ticket\ benefits\ for\ apprentices|innebandy\ ticket\ benefit\ for\ applicants|innebandy\ ticket\ benefits\ for\ applicants|innebandy\ ticket\ benefit\ for\ candidates|innebandy\ ticket\ benefits\ for\ candidates|innebandy\ ticket\ benefit\ for\ executives|innebandy\ ticket\ benefits\ for\ executives|innebandy\ ticket\ benefit\ bonus|innebandy\ ticket\ benefits\ bonus|innebandy\ ticket\ benefit\ grant|innebandy\ ticket\ benefits\ grant|innebandy\ ticket\ benefit\ points|innebandy\ ticket\ benefits\ points|innebandy\ ticket\ benefit\ reward|innebandy\ ticket\ benefits\ reward|innebandy\ ticket\ benefit\ coverage|innebandy\ ticket\ benefits\ coverage|innebandy\ ticket\ benefit\ fund|innebandy\ ticket\ benefits\ fund|innebandy\ ticket\ benefit\ support|innebandy\ ticket\ benefits\ support|additional\ innebandy\ ticket\ benefit|additional\ innebandy\ ticket\ benefits|extra\ innebandy\ ticket\ benefit|extra\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ \$400|innebandy\ ticket\ benefits\ \$400|innebandy\ ticket\ benefit\ \$600|innebandy\ ticket\ benefits\ \$600|innebandy\ ticket\ benefit\ \$800|innebandy\ ticket\ benefits\ \$800|innebandy\ ticket\ benefit\ \$900|innebandy\ ticket\ benefits\ \$900|innebandy\ ticket\ benefit\ of\ \$900|innebandy\ ticket\ benefits\ of\ \$900|innebandy\ ticket\ benefit\ worth\ \$900|innebandy\ ticket\ benefits\ worth\ \$900|innebandy\ ticket\ benefit\ up\ to\ \$900|innebandy\ ticket\ benefits\ up\ to\ \$900|innebandy\ ticket\ benefit\ for\ moms|innebandy\ ticket\ benefits\ for\ moms|innebandy\ ticket\ benefit\ for\ mothers|innebandy\ ticket\ benefits\ for\ mothers|innebandy\ ticket\ benefit\ for\ kids|innebandy\ ticket\ benefits\ for\ kids|innebandy\ ticket\ benefit\ for\ children|innebandy\ ticket\ benefits\ for\ children|innebandy\ ticket\ benefit\ for\ seniors|innebandy\ ticket\ benefits\ for\ seniors|innebandy\ ticket\ benefit\ for\ retirees|innebandy\ ticket\ benefits\ for\ retirees|innebandy\ ticket\ benefit\ for\ veterans|innebandy\ ticket\ benefits\ for\ veterans|innebandy\ ticket\ benefit\ for\ spouses|innebandy\ ticket\ benefits\ for\ spouses|innebandy\ ticket\ benefit\ for\ partners|innebandy\ ticket\ benefits\ for\ partners|innebandy\ ticket\ benefit\ for\ families|innebandy\ ticket\ benefits\ for\ families|innebandy\ ticket\ benefit\ for\ dependents|innebandy\ ticket\ benefits\ for\ dependents|innebandy\ ticket\ benefit\ card|innebandy\ ticket\ benefits\ card|innebandy\ ticket\ benefit\ pass|innebandy\ ticket\ benefits\ pass|innebandy\ ticket\ benefit\ access|innebandy\ ticket\ benefits\ access|innebandy\ ticket\ benefit\ entry|innebandy\ ticket\ benefits\ entry|innebandy\ ticket\ benefit\ \$1000|innebandy\ ticket\ benefits\ \$1000|innebandy\ ticket\ benefit\ worth\ \$1000|innebandy\ ticket\ benefits\ worth\ \$1000|innebandy\ ticket\ benefit\ up\ to\ \$1000|innebandy\ ticket\ benefits\ up\ to\ \$1000|innebandy\ ticket\ benefit\ \$125|innebandy\ ticket\ benefits\ \$125|innebandy\ ticket\ benefit\ \$175|innebandy\ ticket\ benefits\ \$175|innebandy\ ticket\ benefit\ for\ grandparents|innebandy\ ticket\ benefits\ for\ grandparents|innebandy\ ticket\ benefit\ for\ toddlers|innebandy\ ticket\ benefits\ for\ toddlers|innebandy\ ticket\ benefit\ for\ infants|innebandy\ ticket\ benefits\ for\ infants|innebandy\ ticket\ benefit\ for\ babies|innebandy\ ticket\ benefits\ for\ babies|innebandy\ ticket\ benefit\ for\ teens|innebandy\ ticket\ benefits\ for\ teens|innebandy\ ticket\ benefit\ for\ teenagers|innebandy\ ticket\ benefits\ for\ teenagers|innebandy\ ticket\ benefit\ for\ adults|innebandy\ ticket\ benefits\ for\ adults|innebandy\ ticket\ benefit\ for\ women|innebandy\ ticket\ benefits\ for\ women|innebandy\ ticket\ benefit\ for\ men|innebandy\ ticket\ benefits\ for\ men|innebandy\ ticket\ benefit\ for\ girls|innebandy\ ticket\ benefits\ for\ girls|innebandy\ ticket\ benefit\ for\ boys|innebandy\ ticket\ benefits\ for\ boys|innebandy\ ticket\ benefit\ ticket|innebandy\ ticket\ benefits\ ticket|innebandy\ ticket\ benefits\ voucher|innebandy\ ticket\ benefit\ membership|innebandy\ ticket\ benefits\ membership|innebandy\ ticket\ benefit\ subscription|innebandy\ ticket\ benefits\ subscription|innebandy\ ticket\ benefit\ \$1500|innebandy\ ticket\ benefits\ \$1500|innebandy\ ticket\ benefit\ worth\ \$1500|innebandy\ ticket\ benefits\ worth\ \$1500|innebandy\ ticket\ benefit\ up\ to\ \$1500|innebandy\ ticket\ benefits\ up\ to\ \$1500|innebandy\ ticket\ benefit\ \$225|innebandy\ ticket\ benefits\ \$225|innebandy\ ticket\ benefit\ \$275|innebandy\ ticket\ benefits\ \$275|innebandy\ ticket\ benefit\ is\ included|innebandy\ ticket\ benefits\ are\ included|innebandy\ ticket\ benefit\ is\ provided|innebandy\ ticket\ benefits\ are\ provided|innebandy\ ticket\ benefit\ \-\ included|innebandy\ ticket\ benefits\ \-\ included|innebandy\ ticket\ benefit\ \-\ provided|innebandy\ ticket\ benefits\ \-\ provided|a\ monthly\ innebandy\ ticket\ benefit|a\ monthly\ innebandy\ ticket\ benefits|the\ monthly\ innebandy\ ticket\ benefit|innebandy\ ticket\ benefit\ per\ month|innebandy\ ticket\ benefits\ per\ month|innebandy\ ticket\ benefit\ per\ year|innebandy\ ticket\ benefits\ per\ year|innebandy\ ticket\ benefit\ \(worth\ \$100\)|innebandy\ ticket\ benefits\ \(worth\ \$100\)|innebandy\ ticket\ benefit\ \&\ more|innebandy\ ticket\ benefits\ \&\ more|innebandy\ ticket\ benefit\ from\ day\ one|innebandy\ ticket\ benefits\ from\ day\ one|innebandy\ ticket\ benefit\ for\ every\ employee|innebandy\ ticket\ benefits\ for\ every\ employee|innebandy\ ticket\ benefit\ for\ each\ employee|innebandy\ ticket\ benefits\ for\ each\ employee|innebandy\ ticket\ benefit\ for\ every\ worker|innebandy\ ticket\ benefits\ for\ every\ worker|innebandy\ ticket\ benefit\ for\ each\ worker|innebandy\ ticket\ benefits\ for\ each\ worker|innebandy\ ticket\ benefit\ for\ employee|innebandy\ ticket\ benefits\ for\ employee|innebandy\ ticket\ benefit\ for\ worker|innebandy\ ticket\ benefits\ for\ worker|innebandy\ ticket\ benefit\ for\ all\ the\ staff|innebandy\ ticket\ benefits\ for\ all\ the\ staff|innebandy\ ticket\ benefit\ for\ all\ the\ employees|innebandy\ ticket\ benefits\ for\ all\ the\ employees|innebandy\ ticket\ benefit\ perks|innebandy\ ticket\ benefits\ perks|innebandy\ ticket\ benefit\ weekly|innebandy\ ticket\ benefits\ weekly|innebandy\ ticket\ benefit\ \$700|innebandy\ ticket\ benefits\ \$700|innebandy\ ticket\ benefit\ \$500|innebandy\ ticket\ benefits\ \$500|innebandy\ ticket\ benefit\ worth\ \$950|innebandy\ ticket\ benefits\ worth\ \$950|innebandy\ ticket\ benefit\ worth\ \$700|innebandy\ ticket\ benefits\ worth\ \$700|innebandy\ ticket\ benefit\ up\ to\ \$700|innebandy\ ticket\ benefits\ up\ to\ \$700|innebandy\ ticket\ benefit\ for\ sons|innebandy\ ticket\ benefits\ for\ sons|innebandy\ ticket\ benefit\ for\ daughters|innebandy\ ticket\ benefits\ for\ daughters|innebandy\ ticket\ benefit\ for\ siblings|innebandy\ ticket\ benefits\ for\ siblings|innebandy\ ticket\ benefit\ for\ brothers|innebandy\ ticket\ benefits\ for\ brothers|innebandy\ ticket\ benefit\ for\ sisters|innebandy\ ticket\ benefits\ for\ sisters|innebandy\ ticket\ benefit\ for\ husbands|innebandy\ ticket\ benefits\ for\ husbands|innebandy\ ticket\ benefit\ for\ wives|innebandy\ ticket\ benefits\ for\ wives|innebandy\ ticket\ benefit\ for\ grandchildren|innebandy\ ticket\ benefits\ for\ grandchildren|innebandy\ ticket\ benefit\ for\ nieces|innebandy\ ticket\ benefits\ for\ nieces|innebandy\ ticket\ benefit\ for\ nephews|innebandy\ ticket\ benefits\ for\ nephews|innebandy\ ticket\ benefit\ for\ uncles|innebandy\ ticket\ benefits\ for\ uncles|innebandy\ ticket\ benefit\ for\ aunts|innebandy\ ticket\ benefits\ for\ aunts|innebandy\ ticket\ benefit\ for\ cousins|innebandy\ ticket\ benefits\ for\ cousins|innebandy\ ticket\ benefit\ wallet|innebandy\ ticket\ benefits\ wallet|innebandy\ ticket\ benefit\ gift|innebandy\ ticket\ benefits\ gift|innebandy\ ticket\ benefit\ coupon|innebandy\ ticket\ benefits\ coupon|innebandy\ ticket\ benefit\ deal|innebandy\ ticket\ benefits\ deal|innebandy\ ticket\ benefit\ credit\ card|innebandy\ ticket\ benefits\ credit\ card|innebandy\ ticket\ benefit\ gift\ card|innebandy\ ticket\ benefits\ gift\ card|innebandy\ ticket\ benefit\ \$2000|innebandy\ ticket\ benefits\ \$2000|innebandy\ ticket\ benefit\ worth\ \$2000|innebandy\ ticket\ benefits\ worth\ \$2000|innebandy\ ticket\ benefit\ up\ to\ \$2000|innebandy\ ticket\ benefits\ up\ to\ \$2000|innebandy\ ticket\ benefit\ \$325|innebandy\ ticket\ benefits\ \$325|innebandy\ ticket\ benefit\ \$375|innebandy\ ticket\ benefits\ \$375|innebandy\ ticket\ benefit…|innebandy\ ticket\ benefits…|innebandy\ ticket\ benefit\ …|innebandy\ ticket\ benefits\ …|innebandy\ ticket\ benefit\-|innebandy\ ticket\ benefits\-|innebandy\ ticket\ benefit\ \-|innebandy\ ticket\ benefits\ \-|innebandy\ ticket\ benefit–|innebandy\ ticket\ benefits–|innebandy\ ticket\ benefit—|innebandy\ ticket\ benefits—|innebandy\ ticket\ benefit\ wallet\ for\ employees|innebandy\ ticket\ benefits\ wallet\ for\ employees|innebandy\ ticket\ benefit\ wallet\ for\ staff|innebandy\ ticket\ benefits\ wallet\ for\ staff|innebandy\ ticket\ benefit\ for\ in\-laws|innebandy\ ticket\ benefits\ for\ in\-laws|innebandy\ ticket\ benefit\ for\ stepchildren|innebandy\ ticket\ benefits\ for\ stepchildren|innebandy\ ticket\ benefit\ for\ stepkids|innebandy\ ticket\ benefits\ for\ stepkids|innebandy\ ticket\ benefit\ for\ foster\ children|innebandy\ ticket\ benefits\ for\ foster\ children|innebandy\ ticket\ benefit\ for\ adopted\ children|innebandy\ ticket\ benefits\ for\ adopted\ children|innebandy\ ticket\ benefit\ for\ godchildren|innebandy\ ticket\ benefits\ for\ godchildren|innebandy\ ticket\ benefit\ for\ grandsons|innebandy\ ticket\ benefits\ for\ grandsons|innebandy\ ticket\ benefit\ for\ granddaughters|innebandy\ ticket\ benefits\ for\ granddaughters|innebandy\ ticket\ benefit\ for\ great\-grandchildren|innebandy\ ticket\ benefits\ for\ great\-grandchildren|innebandy\ ticket\ benefit\ for\ parents\-in\-law|innebandy\ ticket\ benefits\ for\ parents\-in\-law|innebandy\ ticket\ benefit\ for\ mothers\-in\-law|innebandy\ ticket\ benefits\ for\ mothers\-in\-law|innebandy\ ticket\ benefit\ for\ fathers\-in\-law|innebandy\ ticket\ benefits\ for\ fathers\-in\-law|innebandy\ ticket\ benefit\ for\ sisters\-in\-law|innebandy\ ticket\ benefits\ for\ sisters\-in\-law|innebandy\ ticket\ benefit\ for\ brothers\-in\-law|innebandy\ ticket\ benefits\ for\ brothers\-in\-law|innebandy\ ticket\ benefit\ check|innebandy\ ticket\ benefits\ check|innebandy\ ticket\ benefit\ payout|innebandy\ ticket\ benefits\ payout|innebandy\ ticket\ benefit\ app|innebandy\ ticket\ benefits\ app|innebandy\ ticket\ benefit\ portal|innebandy\ ticket\ benefits\ portal|innebandy\ ticket\ benefit\ account|innebandy\ ticket\ benefits\ account|innebandy\ ticket\ benefit\ balance|innebandy\ ticket\ benefits\ balance|innebandy\ ticket\ benefit\ \$2500|innebandy\ ticket\ benefits\ \$2500|innebandy\ ticket\ benefit\ worth\ \$2500|innebandy\ ticket\ benefits\ worth\ \$2500|innebandy\ ticket\ benefit\ up\ to\ \$2500|innebandy\ ticket\ benefits\ up\ to\ \$2500|innebandy\ ticket\ benefit\ \$100|innebandy\ ticket\ benefits\ \$100|innebandy\ ticket\ benefit\ \$425|innebandy\ ticket\ benefits\ \$425|innebandy\ ticket\ benefit\ \$475|innebandy\ ticket\ benefits\ \$475|innebandy\ ticket\ benefit\ each\ month|innebandy\ ticket\ benefits\ each\ month|innebandy\ ticket\ benefit\ every\ month|innebandy\ ticket\ benefits\ every\ month|innebandy\ ticket\ benefit\ each\ year|innebandy\ ticket\ benefits\ each\ year|innebandy\ ticket\ benefit\ every\ year|innebandy\ ticket\ benefits\ every\ year|innebandy\ ticket\ benefit\ each\ week|innebandy\ ticket\ benefits\ each\ week|innebandy\ ticket\ benefit\ every\ week|innebandy\ ticket\ benefits\ every\ week|innebandy\ ticket\ benefit\ each\ day|innebandy\ ticket\ benefits\ each\ day|innebandy\ ticket\ benefit\ every\ day|innebandy\ ticket\ benefits\ every\ day|innebandy\ ticket\ benefit\ per\ week|innebandy\ ticket\ benefits\ per\ week|innebandy\ ticket\ benefit\ per\ day|innebandy\ ticket\ benefits\ per\ day|innebandy\ ticket\ benefit;|innebandy\ ticket\ benefits;|innebandy\ ticket\ benefit,|innebandy\ ticket\ benefits,|innebandy\ ticket\ benefit\ check\ for\ employees|innebandy\ ticket\ benefits\ check\ for\ employees|innebandy\ ticket\ benefit\ account\ for\ staff|innebandy\ ticket\ benefits\ account\ for\ staff|free\ innebandy\ ticket\ benefits\ for\ all\ staff|free\ innebandy\ ticket\ benefit\ for\ all\ employees|free\ innebandy\ ticket\ benefits\ for\ all\ employees|free\ innebandy\ ticket\ benefits\ for\ team|free\ innebandy\ ticket\ benefit\ for\ volunteers|free\ innebandy\ ticket\ benefits\ for\ volunteers|free\ innebandy\ ticket\ benefit\ for\ workers|free\ innebandy\ ticket\ benefits\ for\ workers|free\ innebandy\ ticket\ benefit\ for\ everyone|free\ innebandy\ ticket\ benefits\ for\ everyone|free\ innebandy\ ticket\ benefit\ for\ team\ members|free\ innebandy\ ticket\ benefits\ for\ team\ members|free\ innebandy\ ticket\ benefit\ for\ colleagues|free\ innebandy\ ticket\ benefits\ for\ colleagues|includes\ innebandy\ ticket\ benefit\ for\ staff|includes\ innebandy\ ticket\ benefits\ for\ staff|includes\ innebandy\ ticket\ benefit\ for\ employees|includes\ innebandy\ ticket\ benefits\ for\ employees|includes\ innebandy\ ticket\ benefit\ for\ all\ staff|includes\ innebandy\ ticket\ benefits\ for\ all\ staff|includes\ innebandy\ ticket\ benefit\ for\ all\ employees|includes\ innebandy\ ticket\ benefits\ for\ all\ employees|includes\ innebandy\ ticket\ benefit\ for\ team|includes\ innebandy\ ticket\ benefits\ for\ team|includes\ innebandy\ ticket\ benefit\ for\ volunteers|includes\ innebandy\ ticket\ benefits\ for\ volunteers|includes\ innebandy\ ticket\ benefit\ for\ workers|includes\ innebandy\ ticket\ benefits\ for\ workers|includes\ innebandy\ ticket\ benefit\ for\ everyone|includes\ innebandy\ ticket\ benefits\ for\ everyone|includes\ innebandy\ ticket\ benefit\ for\ team\ members|includes\ innebandy\ ticket\ benefits\ for\ team\ members|includes\ innebandy\ ticket\ benefit\ for\ colleagues|includes\ innebandy\ ticket\ benefits\ for\ colleagues|with\ innebandy\ ticket\ benefit\ for\ staff|with\ innebandy\ ticket\ benefits\ for\ staff|with\ innebandy\ ticket\ benefit\ for\ employees|with\ innebandy\ ticket\ benefits\ for\ employees|with\ innebandy\ ticket\ benefit\ for\ all\ staff|with\ innebandy\ ticket\ benefits\ for\ all\ staff|with\ innebandy\ ticket\ benefit\ for\ all\ employees|with\ innebandy\ ticket\ benefits\ for\ all\ employees|with\ innebandy\ ticket\ benefit\ for\ team|with\ innebandy\ ticket\ benefits\ for\ team|with\ innebandy\ ticket\ benefit\ for\ volunteers|with\ innebandy\ ticket\ benefits\ for\ volunteers|with\ innebandy\ ticket\ benefit\ for\ workers|with\ innebandy\ ticket\ benefits\ for\ workers|with\ innebandy\ ticket\ benefit\ for\ everyone|with\ innebandy\ ticket\ benefits\ for\ everyone|with\ innebandy\ ticket\ benefit\ for\ team\ members|with\ innebandy\ ticket\ benefits\ for\ team\ members|with\ innebandy\ ticket\ benefit\ for\ colleagues|with\ innebandy\ ticket\ benefits\ for\ colleagues|our\ innebandy\ ticket\ benefits\ for\ employees|our\ innebandy\ ticket\ benefit\ for\ all\ staff|our\ innebandy\ ticket\ benefits\ for\ all\ staff|our\ innebandy\ ticket\ benefit\ for\ all\ employees|our\ innebandy\ ticket\ benefits\ for\ all\ employees|our\ innebandy\ ticket\ benefits\ for\ team|our\ innebandy\ ticket\ benefit\ for\ volunteers|our\ innebandy\ ticket\ benefits\ for\ volunteers|our\ innebandy\ ticket\ benefit\ for\ workers|our\ innebandy\ ticket\ benefits\ for\ workers|our\ innebandy\ ticket\ benefit\ for\ everyone|our\ innebandy\ ticket\ benefits\ for\ everyone|our\ innebandy\ ticket\ benefit\ for\ team\ members|our\ innebandy\ ticket\ benefits\ for\ team\ members|our\ innebandy\ ticket\ benefit\ for\ colleagues|our\ innebandy\ ticket\ benefits\ for\ colleagues|your\ innebandy\ ticket\ benefits\ for\ staff|your\ innebandy\ ticket\ benefit\ for\ employees|your\ innebandy\ ticket\ benefits\ for\ employees|your\ innebandy\ ticket\ benefit\ for\ all\ staff|your\ innebandy\ ticket\ benefits\ for\ all\ staff|your\ innebandy\ ticket\ benefit\ for\ all\ employees|your\ innebandy\ ticket\ benefits\ for\ all\ employees|your\ innebandy\ ticket\ benefit\ for\ team|your\ innebandy\ ticket\ benefits\ for\ team|your\ innebandy\ ticket\ benefit\ for\ volunteers|your\ innebandy\ ticket\ benefits\ for\ volunteers|your\ innebandy\ ticket\ benefit\ for\ workers|your\ innebandy\ ticket\ benefits\ for\ workers|your\ innebandy\ ticket\ benefit\ for\ everyone|your\ innebandy\ ticket\ benefits\ for\ everyone|your\ innebandy\ ticket\ benefit\ for\ team\ members|your\ innebandy\ ticket\ benefits\ for\ team\ members|your\ innebandy\ ticket\ benefit\ for\ colleagues|your\ innebandy\ ticket\ benefits\ for\ colleagues|innebandy\ ticket\ benefit\ for\ widows|innebandy\ ticket\ benefits\ for\ widows|innebandy\ ticket\ benefit\ for\ widowers|innebandy\ ticket\ benefits\ for\ widowers|innebandy\ ticket\ benefit\ for\ orphans|innebandy\ ticket\ benefits\ for\ orphans|innebandy\ ticket\ benefit\ for\ foster\ parents|innebandy\ ticket\ benefits\ for\ foster\ parents|innebandy\ ticket\ benefit\ for\ single\ parents|innebandy\ ticket\ benefits\ for\ single\ parents|innebandy\ ticket\ benefit\ for\ new\ parents|innebandy\ ticket\ benefits\ for\ new\ parents|innebandy\ ticket\ benefit\ for\ expecting\ mothers|innebandy\ ticket\ benefits\ for\ expecting\ mothers|innebandy\ ticket\ benefit\ for\ pregnant\ women|innebandy\ ticket\ benefits\ for\ pregnant\ women|innebandy\ ticket\ benefit\ helpline|innebandy\ ticket\ benefits\ helpline|innebandy\ ticket\ benefit\ hotline|innebandy\ ticket\ benefits\ hotline|innebandy\ ticket\ benefit\ center|innebandy\ ticket\ benefits\ center|innebandy\ ticket\ benefit\ centre|innebandy\ ticket\ benefits\ centre|innebandy\ ticket\ benefit\ office|innebandy\ ticket\ benefits\ office|innebandy\ ticket\ benefit\ desk|innebandy\ ticket\ benefits\ desk|innebandy\ ticket\ benefit\ line|innebandy\ ticket\ benefits\ line|innebandy\ ticket\ benefit\ \$3000|innebandy\ ticket\ benefits\ \$3000|innebandy\ ticket\ benefit\ worth\ \$3000|innebandy\ ticket\ benefits\ worth\ \$3000|innebandy\ ticket\ benefit\ up\ to\ \$3000|innebandy\ ticket\ benefits\ up\ to\ \$3000|innebandy\ ticket\ benefit\ \$525|innebandy\ ticket\ benefits\ \$525|innebandy\ ticket\ benefit\ \$575|innebandy\ ticket\ benefits\ \$575|innebandy\ ticket\ benefit\ twice\ a\ month|innebandy\ ticket\ benefits\ twice\ a\ month|innebandy\ ticket\ benefit\ twice\ a\ year|innebandy\ ticket\ benefits\ twice\ a\ year|innebandy\ ticket\ benefit\ once\ a\ month|innebandy\ ticket\ benefits\ once\ a\ month|innebandy\ ticket\ benefit\ once\ a\ year|innebandy\ ticket\ benefits\ once\ a\ year|innebandy\ ticket\ benefit\.\.|innebandy\ ticket\ benefits\.\.|free\ innebandy\-ticket\ benefit|free\ innebandy\-ticket\ benefits|includes\ innebandy\-ticket\ benefit|includes\ innebandy\-ticket\ benefits|with\ innebandy\-ticket\ benefit|with\ innebandy\-ticket\ benefits|our\ innebandy\-ticket\ benefit|our\ innebandy\-ticket\ benefits|your\ innebandy\-ticket\ benefit|your\ innebandy\-ticket\ benefits|a\ innebandy\-ticket\ benefits|the\ innebandy\-ticket\ benefit|monthly\ innebandy\-ticket\ benefit|monthly\ innebandy\-ticket\ benefits|annual\ innebandy\-ticket\ benefit|annual\ innebandy\-ticket\ benefits|generous\ innebandy\-ticket\ benefit|generous\ innebandy\-ticket\ benefits|paid\ innebandy\-ticket\ benefit|paid\ innebandy\-ticket\ benefits|innebandy\-ticket\ benefits\ for\ employees|innebandy\-ticket\ benefits\ for\ all\ staff|innebandy\-ticket\ benefits\ for\ all\ employees|innebandy\-ticket\ benefits\ for\ team|innebandy\-ticket\ benefit\ for\ volunteers|innebandy\-ticket\ benefits\ for\ volunteers|innebandy\-ticket\ benefit\ for\ workers|innebandy\-ticket\ benefits\ for\ workers|innebandy\-ticket\ benefit\ for\ everyone|innebandy\-ticket\ benefits\ for\ everyone|innebandy\-ticket\ benefit\ for\ team\ members|innebandy\-ticket\ benefits\ for\ team\ members|innebandy\-ticket\ benefit\ for\ colleagues|innebandy\-ticket\ benefits\ for\ colleagues|innebandy\-ticket\ benefit\ for\ contractors|innebandy\-ticket\ benefits\ for\ contractors|innebandy\-ticket\ benefit\ for\ interns|innebandy\-ticket\ benefits\ for\ interns|innebandy\-ticket\ benefit\ package|innebandy\-ticket\ benefits\ package|innebandy\-ticket\ benefit\ scheme|innebandy\-ticket\ benefits\ scheme|innebandy\-ticket\ benefit\ policy|innebandy\-ticket\ benefits\ policy|innebandy\-ticket\ benefit\ perk|innebandy\-ticket\ benefits\ perk|innebandy\-ticket\ benefit\ options|innebandy\-ticket\ benefits\ options|innebandy\ ticket\ benefit\ \$3500|innebandy\ ticket\ benefits\ \$3500|innebandy\ ticket\ benefit\ worth\ \$3500|innebandy\ ticket\ benefits\ worth\ \$3500|innebandy\ ticket\ benefit\ up\ to\ \$3500|innebandy\ ticket\ benefits\ up\ to\ \$3500|innebandy\ ticket\ benefit\ \$625|innebandy\ ticket\ benefits\ \$625|innebandy\ ticket\ benefit\ \$675|innebandy\ ticket\ benefits\ \$675|innebandy\ ticket\ benefit\ for\ stepparents|innebandy\ ticket\ benefits\ for\ stepparents|innebandy\ ticket\ benefit\ for\ stepmothers|innebandy\ ticket\ benefits\ for\ stepmothers|innebandy\ ticket\ benefit\ for\ stepfathers|innebandy\ ticket\ benefits\ for\ stepfathers|innebandy\ ticket\ benefit\ for\ godparents|innebandy\ ticket\ benefits\ for\ godparents|innebandy\ ticket\ benefit\ for\ godmothers|innebandy\ ticket\ benefits\ for\ godmothers|innebandy\ ticket\ benefit\ for\ godfathers|innebandy\ ticket\ benefits\ for\ godfathers|innebandy\ ticket\ benefit\ for\ boyfriends|innebandy\ ticket\ benefits\ for\ boyfriends|innebandy\ ticket\ benefit\ for\ girlfriends|innebandy\ ticket\ benefits\ for\ girlfriends|innebandy\ ticket\ benefit\ marketplace|innebandy\ ticket\ benefits\ marketplace|innebandy\ ticket\ benefit\ store|innebandy\ ticket\ benefits\ store|innebandy\ ticket\ benefit\ shop|innebandy\ ticket\ benefits\ shop|innebandy\ ticket\ benefit\ catalog|innebandy\ ticket\ benefits\ catalog|innebandy\ ticket\ benefit\ catalogue|innebandy\ ticket\ benefits\ catalogue|innebandy\ ticket\ benefit\ directory|innebandy\ ticket\ benefits\ directory|innebandy\ ticket\ benefit\ guide|innebandy\ ticket\ benefits\ guide|innebandy\ ticket\ benefit\ handbook|innebandy\ ticket\ benefits\ handbook|innebandy\ ticket\ benefit\ every\ other\ month|innebandy\ ticket\ benefits\ every\ other\ month|innebandy\ ticket\ benefit\ every\ other\ year|innebandy\ ticket\ benefits\ every\ other\ year|innebandy\ ticket\ benefit\ every\ other\ week|innebandy\ ticket\ benefits\ every\ other\ week|innebandy\ ticket\ benefit\ twice\ weekly|innebandy\ ticket\ benefits\ twice\ weekly|innebandy\ ticket\ benefit\ twice\ monthly|innebandy\ ticket\ benefits\ twice\ monthly|innebandy\ ticket\ benefit\ twice\ yearly|innebandy\ ticket\ benefits\ twice\ yearly|innebandy\ ticket\ benefit\ once\ weekly|innebandy\ ticket\ benefits\ once\ weekly|innebandy\ ticket\ benefits\.\.\.|"innebandy\ ticket\ benefit"|"innebandy\ ticket\ benefits"|'innebandy\ ticket\ benefit'|'innebandy\ ticket\ benefits'|“innebandy\ ticket\ benefit”|“innebandy\ ticket\ benefits”|‘innebandy\ ticket\ benefit’|‘innebandy\ ticket\ benefits’|\[innebandy\ ticket\ benefit\]|\[innebandy\ ticket\ benefits\]|\{innebandy\ ticket\ benefit\}|\{innebandy\ ticket\ benefits\}|«innebandy\ ticket\ benefit»|«innebandy\ ticket\ benefits»|\(innebandy\ ticket\ benefit|\(innebandy\ ticket\ benefits|\[innebandy\ ticket\ benefit|\[innebandy\ ticket\ benefits|innebandy​\ ticket\ benefit|innebandy​\ ticket\ benefits|innebandy\ ticket\ bene​fit|innebandy\ ticket\ bene​fits|innebandy‌\ ticket\ benefit|innebandy‌\ ticket\ benefits|innebandy\ ticket\ bene‌fit|innebandy\ ticket\ bene‌fits|innebandy‍\ ticket\ benefit|innebandy‍\ ticket\ benefits|innebandy\ ticket\ bene‍fit|innebandy\ ticket\ bene‍fits|innebandy­\ ticket\ benefit|innebandy­\ ticket\ benefits|innebandy\ ticket\ bene­fit|innebandy\ ticket\ bene­fits|innebandy⁠\ ticket\ benefit|innebandy⁠\ ticket\ benefits|innebandy\ ticket\ bene⁠fit|innebandy\ ticket\ bene⁠fits|innebandy﻿\ ticket\ benefit|innebandy﻿\ ticket\ benefits|innebandy\ ticket\ bene﻿fit|innebandy\ ticket\ bene﻿fits|innebandy\ ticket\ benefit\ \&\ perks|innebandy\ ticket\ benefits\ \&\ perks|innebandy\ ticket\ benefit\ \+\ perks|innebandy\ ticket\ benefits\ \+\ perks|innebandy\ ticket\ benefit\ \&\ benefits|innebandy\ ticket\ benefits\ \&\ benefits|innebandy\ ticket\ benefit\ \+\ benefits|innebandy\ ticket\ benefits\ \+\ benefits|innebandy\ ticket\ benefit\ \&\ extras|innebandy\ ticket\ benefits\ \&\ extras|innebandy\ ticket\ benefit\ \+\ extras|innebandy\ ticket\ benefits\ \+\ extras|plus\ innebandy\ ticket\ benefit|plus\ innebandy\ ticket\ benefits|plus\ innebandy\ ticket\ benefit\ program|plus\ innebandy\ ticket\ benefits\ program|also\ innebandy\ ticket\ benefit|also\ innebandy\ ticket\ benefits|also\ innebandy\ ticket\ benefit\ program|also\ innebandy\ ticket\ benefits\ program|our\ innebandy\ ticket\ benefit\ scheme|our\ innebandy\ ticket\ benefits\ scheme|our\ innebandy\ ticket\ benefit\ perk|our\ innebandy\ ticket\ benefits\ perk|your\ innebandy\ ticket\ benefits\ program|your\ innebandy\ ticket\ benefits\ plan|your\ innebandy\ ticket\ benefit\ package|your\ innebandy\ ticket\ benefits\ package|your\ innebandy\ ticket\ benefit\ scheme|your\ innebandy\ ticket\ benefits\ scheme|your\ innebandy\ ticket\ benefit\ perk|your\ innebandy\ ticket\ benefits\ perk|the\ innebandy\ ticket\ benefits\ program|the\ innebandy\ ticket\ benefits\ scheme|the\ innebandy\ ticket\ benefits\ perk|a\ innebandy\ ticket\ benefits\ scheme|a\ innebandy\ ticket\ benefits\ perk|free\ innebandy\ ticket\ benefit\ package|free\ innebandy\ ticket\ benefits\ package|free\ innebandy\ ticket\ benefit\ scheme|free\ innebandy\ ticket\ benefits\ scheme|free\ innebandy\ ticket\ benefit\ perk|free\ innebandy\ ticket\ benefits\ perk|staff\ innebandy\ ticket\ benefits\ program|staff\ innebandy\ ticket\ benefit\ plan|staff\ innebandy\ ticket\ benefits\ plan|staff\ innebandy\ ticket\ benefit\ package|staff\ innebandy\ ticket\ benefits\ package|staff\ innebandy\ ticket\ benefit\ scheme|staff\ innebandy\ ticket\ benefits\ scheme|staff\ innebandy\ ticket\ benefit\ perk|staff\ innebandy\ ticket\ benefits\ perk|employee\ innebandy\ ticket\ benefits\ plan|employee\ innebandy\ ticket\ benefit\ package|employee\ innebandy\ ticket\ benefits\ package|employee\ innebandy\ ticket\ benefit\ scheme|employee\ innebandy\ ticket\ benefits\ scheme|employee\ innebandy\ ticket\ benefit\ perk|employee\ innebandy\ ticket\ benefits\ perk|monthly\ innebandy\ ticket\ benefit\ scheme|monthly\ innebandy\ ticket\ benefits\ scheme|monthly\ innebandy\ ticket\ benefit\ perk|monthly\ innebandy\ ticket\ benefits\ perk|annual\ innebandy\ ticket\ benefits\ program|annual\ innebandy\ ticket\ benefits\ plan|annual\ innebandy\ ticket\ benefits\ package|annual\ innebandy\ ticket\ benefit\ scheme|annual\ innebandy\ ticket\ benefits\ scheme|annual\ innebandy\ ticket\ benefit\ perk|annual\ innebandy\ ticket\ benefits\ perk|generous\ innebandy\ ticket\ benefits\ plan|generous\ innebandy\ ticket\ benefits\ package|generous\ innebandy\ ticket\ benefit\ scheme|generous\ innebandy\ ticket\ benefits\ scheme|generous\ innebandy\ ticket\ benefit\ perk|generous\ innebandy\ ticket\ benefits\ perk|paid\ innebandy\ ticket\ benefit\ program|paid\ innebandy\ ticket\ benefits\ program|paid\ innebandy\ ticket\ benefit\ plan|paid\ innebandy\ ticket\ benefits\ plan|paid\ innebandy\ ticket\ benefit\ package|paid\ innebandy\ ticket\ benefits\ package|paid\ innebandy\ ticket\ benefit\ scheme|paid\ innebandy\ ticket\ benefits\ scheme|paid\ innebandy\ ticket\ benefit\ perk|paid\ innebandy\ ticket\ benefits\ perk|includes\ innebandy\ ticket\ benefit\ program|includes\ innebandy\ ticket\ benefits\ program|includes\ innebandy\ ticket\ benefit\ plan|includes\ innebandy\ ticket\ benefits\ plan|includes\ innebandy\ ticket\ benefit\ package|includes\ innebandy\ ticket\ benefits\ package|includes\ innebandy\ ticket\ benefit\ scheme|includes\ innebandy\ ticket\ benefits\ scheme|includes\ innebandy\ ticket\ benefit\ perk|includes\ innebandy\ ticket\ benefits\ perk|with\ innebandy\ ticket\ benefit\ program|with\ innebandy\ ticket\ benefits\ program|with\ innebandy\ ticket\ benefit\ plan|with\ innebandy\ ticket\ benefits\ plan|with\ innebandy\ ticket\ benefit\ package|with\ innebandy\ ticket\ benefits\ package|with\ innebandy\ ticket\ benefit\ scheme|with\ innebandy\ ticket\ benefits\ scheme|with\ innebandy\ ticket\ benefit\ perk|with\ innebandy\ ticket\ benefits\ perk|innebandy\ ticket\ benefit\ for\ fiances|innebandy\ ticket\ benefits\ for\ fiances|innebandy\ ticket\ benefit\ for\ fiancees|innebandy\ ticket\ benefits\ for\ fiancees|innebandy\ ticket\ benefit\ for\ roommates|innebandy\ ticket\ benefits\ for\ roommates|innebandy\ ticket\ benefit\ for\ housemates|innebandy\ ticket\ benefits\ for\ housemates|innebandy\ ticket\ benefit\ for\ neighbors|innebandy\ ticket\ benefits\ for\ neighbors|innebandy\ ticket\ benefit\ for\ neighbours|innebandy\ ticket\ benefits\ for\ neighbours|innebandy\ ticket\ benefit\ for\ guests|innebandy\ ticket\ benefits\ for\ guests|innebandy\ ticket\ benefit\ for\ visitors|innebandy\ ticket\ benefits\ for\ visitors|innebandy\ ticket\ benefit\ lounge|innebandy\ ticket\ benefits\ lounge|innebandy\ ticket\ benefit\ room|innebandy\ ticket\ benefits\ room|innebandy\ ticket\ benefit\ space|innebandy\ ticket\ benefits\ space|innebandy\ ticket\ benefit\ area|innebandy\ ticket\ benefits\ area|innebandy\ ticket\ benefit\ zone|innebandy\ ticket\ benefits\ zone|innebandy\ ticket\ benefit\ corner|innebandy\ ticket\ benefits\ corner|innebandy\ ticket\ benefit\ hub|innebandy\ ticket\ benefits\ hub|innebandy\ ticket\ benefit\ club|innebandy\ ticket\ benefits\ club|innebandy\ ticket\ benefit\ \$4000|innebandy\ ticket\ benefits\ \$4000|innebandy\ ticket\ benefit\ worth\ \$4000|innebandy\ ticket\ benefits\ worth\ \$4000|innebandy\ ticket\ benefit\ up\ to\ \$4000|innebandy\ ticket\ benefits\ up\ to\ \$4000|innebandy\ ticket\ benefit\ \$725|innebandy\ ticket\ benefits\ \$725|innebandy\ ticket\ benefit\ \$775|innebandy\ ticket\ benefits\ \$775|innebandy\ ticket\ benefit\ every\ fortnight|innebandy\ ticket\ benefits\ every\ fortnight|innebandy\ ticket\ benefit\ fortnightly|innebandy\ ticket\ benefits\ fortnightly|innebandy\ ticket\ benefit\ biweekly|innebandy\ ticket\ benefits\ biweekly|innebandy\ ticket\ benefit\ every\ two\ weeks|innebandy\ ticket\ benefits\ every\ two\ weeks|innebandy\ ticket\ benefit\ every\ two\ months|innebandy\ ticket\ benefits\ every\ two\ months|innebandy\ ticket\ benefit\~|innebandy\ ticket\ benefits\~|innebandy\ ticket\ benefit\*|innebandy\ ticket\ benefits\*|innebandy\ ticket\ benefit\ for\ landlords|innebandy\ ticket\ benefits\ for\ landlords|innebandy\ ticket\ benefit\ for\ landladies|innebandy\ ticket\ benefits\ for\ landladies|innebandy\ ticket\ benefit\ for\ tenants|innebandy\ ticket\ benefits\ for\ tenants|innebandy\ ticket\ benefit\ for\ renters|innebandy\ ticket\ benefits\ for\ renters|innebandy\ ticket\ benefit\ for\ homeowners|innebandy\ ticket\ benefits\ for\ homeowners|innebandy\ ticket\ benefit\ for\ residents|innebandy\ ticket\ benefits\ for\ residents|innebandy\ ticket\ benefit\ for\ occupants|innebandy\ ticket\ benefits\ for\ occupants|innebandy\ ticket\ benefit\ for\ dwellers|innebandy\ ticket\ benefits\ for\ dwellers|innebandy\ ticket\ benefit\ for\ lodgers|innebandy\ ticket\ benefits\ for\ lodgers|innebandy\ ticket\ benefit\ for\ boarders|innebandy\ ticket\ benefits\ for\ boarders|innebandy\ ticket\ benefit\ arena|innebandy\ ticket\ benefits\ arena|innebandy\ ticket\ benefit\ stadium|innebandy\ ticket\ benefits\ stadium|innebandy\ ticket\ benefit\ venue|innebandy\ ticket\ benefits\ venue|innebandy\ ticket\ benefit\ campus|innebandy\ ticket\ benefits\ campus|innebandy\ ticket\ benefit\ facility|innebandy\ ticket\ benefits\ facility|innebandy\ ticket\ benefit\ complex|innebandy\ ticket\ benefits\ complex|innebandy\ ticket\ benefit\ pavilion|innebandy\ ticket\ benefits\ pavilion|innebandy\ ticket\ benefit\ terrace|innebandy\ ticket\ benefits\ terrace|innebandy\ ticket\ benefit\ balcony|innebandy\ ticket\ benefits\ balcony|innebandy\ ticket\ benefit\ deck|innebandy\ ticket\ benefits\ deck|innebandy\ ticket\ benefit\ patio|innebandy\ ticket\ benefits\ patio|innebandy\ ticket\ benefit\ \$4500|innebandy\ ticket\ benefits\ \$4500|innebandy\ ticket\ benefit\ worth\ \$4500|innebandy\ ticket\ benefits\ worth\ \$4500|innebandy\ ticket\ benefit\ up\ to\ \$4500|innebandy\ ticket\ benefits\ up\ to\ \$4500|innebandy\ ticket\ benefit\ \$825|innebandy\ ticket\ benefits\ \$825|innebandy\ ticket\ benefit\ \$875|innebandy\ ticket\ benefits\ \$875|innebandy\ ticket\ benefit\ each\ quarter|innebandy\ ticket\ benefits\ each\ quarter|innebandy\ ticket\ benefit\ per\ quarter|innebandy\ ticket\ benefits\ per\ quarter|innebandy\ ticket\ benefit\ every\ semester|innebandy\ ticket\ benefits\ every\ semester|innebandy\ ticket\ benefit\ each\ semester|innebandy\ ticket\ benefits\ each\ semester|innebandy\ ticket\ benefit\ per\ semester|innebandy\ ticket\ benefits\ per\ semester|innebandy\ ticket\ benefit\ every\ trimester|innebandy\ ticket\ benefits\ every\ trimester|innebandy\ ticket\ benefit\^|innebandy\ ticket\ benefits\^|innebandy\ ticket\ benefit\#|innebandy\ ticket\ benefits\#|innebandy\ ticket\ benefit@|innebandy\ ticket\ benefits@|•innebandy\ ticket\ benefit|•innebandy\ ticket\ benefits|\*\ innebandy\ ticket\ benefit|\*\ innebandy\ ticket\ benefits|>\ innebandy\ ticket\ benefit|>\ innebandy\ ticket\ benefits|—\ innebandy\ ticket\ benefit|—\ innebandy\ ticket\ benefits|–\ innebandy\ ticket\ benefit|–\ innebandy\ ticket\ benefits|enjoy\ innebandy\ ticket\ benefit|enjoy\ innebandy\ ticket\ benefits|enjoy\ innebandy\ ticket\ benefit\ program|enjoy\ innebandy\ ticket\ benefits\ program|get\ innebandy\ ticket\ benefit|get\ innebandy\ ticket\ benefits|get\ innebandy\ ticket\ benefit\ program|get\ innebandy\ ticket\ benefits\ program|receive\ innebandy\ ticket\ benefit|receive\ innebandy\ ticket\ benefits|receive\ innebandy\ ticket\ benefit\ program|receive\ innebandy\ ticket\ benefits\ program|offering\ innebandy\ ticket\ benefit|offering\ innebandy\ ticket\ benefits|offering\ innebandy\ ticket\ benefit\ program|offering\ innebandy\ ticket\ benefits\ program|providing\ innebandy\ ticket\ benefit|providing\ innebandy\ ticket\ benefits|providing\ innebandy\ ticket\ benefit\ program|providing\ innebandy\ ticket\ benefits\ program|featuring\ innebandy\ ticket\ benefit|featuring\ innebandy\ ticket\ benefits|featuring\ innebandy\ ticket\ benefit\ program|featuring\ innebandy\ ticket\ benefits\ program|innebandy\ ticket\ benefit\ \&\ rewards|innebandy\ ticket\ benefits\ \&\ rewards|innebandy\ ticket\ benefit\ \+\ rewards|innebandy\ ticket\ benefits\ \+\ rewards|innebandy\ ticket\ benefit\ \&\ savings|innebandy\ ticket\ benefits\ \&\ savings|innebandy\ ticket\ benefit\ \+\ savings|innebandy\ ticket\ benefits\ \+\ savings|innebandy\ ticket\ benefit\ \&\ discounts|innebandy\ ticket\ benefits\ \&\ discounts|innebandy\ ticket\ benefit\ \+\ discounts|innebandy\ ticket\ benefits\ \+\ discounts|‹innebandy\ ticket\ benefit›|‹innebandy\ ticket\ benefits›|„innebandy\ ticket\ benefit“|„innebandy\ ticket\ benefits“|〈innebandy\ ticket\ benefit〉|〈innebandy\ ticket\ benefits〉|​innebandy\ ticket\ benefit|​innebandy\ ticket\ benefits|innebandy\ ticket\ benefit​|innebandy\ ticket\ benefits​|⁠innebandy\ ticket\ benefit|⁠innebandy\ ticket\ benefits|innebandy\ ticket\ benefit⁠|innebandy\ ticket\ benefits⁠|﻿innebandy\ ticket\ benefit|﻿innebandy\ ticket\ benefits|innebandy\ ticket\ benefit﻿|innebandy\ ticket\ benefits﻿|great\ innebandy\ ticket\ benefit|great\ innebandy\ ticket\ benefits|great\ innebandy\ ticket\ benefit\ program|discounted\ innebandy\ ticket\ benefit|discounted\ innebandy\ ticket\ benefits|discounted\ innebandy\ ticket\ benefit\ program|employer\-paid\ innebandy\ ticket\ benefit|employer\-paid\ innebandy\ ticket\ benefits|employer\-paid\ innebandy\ ticket\ benefit\ program|company\-paid\ innebandy\ ticket\ benefit|company\-paid\ innebandy\ ticket\ benefits|company\-paid\ innebandy\ ticket\ benefit\ program|exclusive\ innebandy\ ticket\ benefit|exclusive\ innebandy\ ticket\ benefits|exclusive\ innebandy\ ticket\ benefit\ program|premium\ innebandy\ ticket\ benefit|premium\ innebandy\ ticket\ benefits|premium\ innebandy\ ticket\ benefit\ program|innebandy\ ticket\ benefit\ after\ probation|innebandy\ ticket\ benefits\ after\ probation|innebandy\ ticket\ benefit\ for\ part\-time\ employees|innebandy\ ticket\ benefits\ for\ part\-time\ employees|innebandy\ ticket\ benefit\ for\ full\-time\ employees|innebandy\ ticket\ benefits\ for\ full\-time\ employees|innebandy\ ticket\ benefit\?\?|innebandy\ ticket\ benefits\?\?|innebandy\ ticket\ benefits!\?|innebandy\ ticket\ benefit\ for\ customers|innebandy\ ticket\ benefits\ for\ customers|innebandy\ ticket\ benefit\ for\ clients|innebandy\ ticket\ benefits\ for\ clients|innebandy\ ticket\ benefits\ for\ members|innebandy\ ticket\ benefit\ for\ subscribers|innebandy\ ticket\ benefits\ for\ subscribers|innebandy\ ticket\ benefit\ for\ patrons|innebandy\ ticket\ benefits\ for\ patrons|innebandy\ ticket\ benefit\ for\ shoppers|innebandy\ ticket\ benefits\ for\ shoppers|innebandy\ ticket\ benefit\ for\ buyers|innebandy\ ticket\ benefits\ for\ buyers|innebandy\ ticket\ benefit\ for\ users|innebandy\ ticket\ benefits\ for\ users|innebandy\ ticket\ benefit\ studio|innebandy\ ticket\ benefits\ studio|innebandy\ ticket\ benefit\ gymnasium|innebandy\ ticket\ benefits\ gymnasium|innebandy\ ticket\ benefit\ courtyard|innebandy\ ticket\ benefits\ courtyard|innebandy\ ticket\ benefit\ garden|innebandy\ ticket\ benefits\ garden|innebandy\ ticket\ benefit\ rooftop|innebandy\ ticket\ benefits\ rooftop|innebandy\ ticket\ benefit\ clubhouse|innebandy\ ticket\ benefits\ clubhouse|innebandy\ ticket\ benefit\ lodge|innebandy\ ticket\ benefits\ lodge|innebandy\ ticket\ benefit\ resort|innebandy\ ticket\ benefits\ resort|innebandy\ ticket\ benefit\ \$5000|innebandy\ ticket\ benefits\ \$5000|innebandy\ ticket\ benefit\ worth\ \$5000|innebandy\ ticket\ benefits\ worth\ \$5000|innebandy\ ticket\ benefit\ up\ to\ \$5000|innebandy\ ticket\ benefits\ up\ to\ \$5000|innebandy\ ticket\ benefit\ \$925|innebandy\ ticket\ benefits\ \$925|innebandy\ ticket\ benefit\ \$975|innebandy\ ticket\ benefits\ \$975|innebandy\ ticket\ benefit\ per\ annum|innebandy\ ticket\ benefits\ per\ annum|innebandy\ ticket\ benefit\ each\ trimester|innebandy\ ticket\ benefits\ each\ trimester|innebandy\ ticket\ benefit\ per\ trimester|innebandy\ ticket\ benefits\ per\ trimester|innebandy\ ticket\ benefit\ every\ academic\ year|innebandy\ ticket\ benefits\ every\ academic\ year|innebandy\ ticket\ benefit\ each\ academic\ year|innebandy\ ticket\ benefits\ each\ academic\ year|claim\ innebandy\ ticket\ benefit|claim\ innebandy\ ticket\ benefits|redeem\ innebandy\ ticket\ benefit|redeem\ innebandy\ ticket\ benefits|unlock\ innebandy\ ticket\ benefit|unlock\ innebandy\ ticket\ benefits|access\ innebandy\ ticket\ benefit|access\ innebandy\ ticket\ benefits|explore\ innebandy\ ticket\ benefit|explore\ innebandy\ ticket\ benefits|discover\ innebandy\ ticket\ benefit|discover\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ \&\ bonuses|innebandy\ ticket\ benefits\ \&\ bonuses|innebandy\ ticket\ benefit\ \+\ bonuses|innebandy\ ticket\ benefits\ \+\ bonuses|innebandy\ ticket\ benefit\ \&\ offers|innebandy\ ticket\ benefits\ \&\ offers|innebandy\ ticket\ benefit\ \+\ offers|innebandy\ ticket\ benefits\ \+\ offers|innebandy\ ticket\ benefit\ \&\ deals|innebandy\ ticket\ benefits\ \&\ deals|innebandy\ ticket\ benefit\ \+\ deals|innebandy\ ticket\ benefits\ \+\ deals|《innebandy\ ticket\ benefit》|《innebandy\ ticket\ benefits》|「innebandy\ ticket\ benefit」|「innebandy\ ticket\ benefits」|【innebandy\ ticket\ benefit】|【innebandy\ ticket\ benefits】|innebandy\ ticket\ benefit%|innebandy\ ticket\ benefits%|amazing\ innebandy\ ticket\ benefit|amazing\ innebandy\ ticket\ benefits|amazing\ innebandy\ ticket\ benefit\ program|wonderful\ innebandy\ ticket\ benefit|wonderful\ innebandy\ ticket\ benefits|wonderful\ innebandy\ ticket\ benefit\ program|outstanding\ innebandy\ ticket\ benefit|outstanding\ innebandy\ ticket\ benefits|outstanding\ innebandy\ ticket\ benefit\ program|exceptional\ innebandy\ ticket\ benefit|exceptional\ innebandy\ ticket\ benefits|exceptional\ innebandy\ ticket\ benefit\ program|special\ innebandy\ ticket\ benefit|special\ innebandy\ ticket\ benefits|special\ innebandy\ ticket\ benefit\ program|unique\ innebandy\ ticket\ benefit|unique\ innebandy\ ticket\ benefits|unique\ innebandy\ ticket\ benefit\ program|\$200\ innebandy\ ticket\ benefit|\$200\ innebandy\ ticket\ benefits|\$500\ innebandy\ ticket\ benefit|\$500\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ up\ to\ \$500|innebandy\ ticket\ benefits\ up\ to\ \$500|innebandy\ ticket\ benefit\ on\ fridays|innebandy\ ticket\ benefits\ on\ fridays|innebandy\ ticket\ benefit\ on\ weekends|innebandy\ ticket\ benefits\ on\ weekends|innebandy\ ticket\ benefit\ every\ friday|innebandy\ ticket\ benefit\ each\ friday|innebandy\ ticket\ benefit\ for\ athletes|innebandy\ ticket\ benefits\ for\ athletes|innebandy\ ticket\ benefit\ for\ players|innebandy\ ticket\ benefits\ for\ players|innebandy\ ticket\ benefit\ for\ coaches|innebandy\ ticket\ benefits\ for\ coaches|innebandy\ ticket\ benefit\ for\ referees|innebandy\ ticket\ benefits\ for\ referees|innebandy\ ticket\ benefit\ for\ spectators|innebandy\ ticket\ benefits\ for\ spectators|innebandy\ ticket\ benefit\ for\ fans|innebandy\ ticket\ benefits\ for\ fans|innebandy\ ticket\ benefit\ for\ supporters|innebandy\ ticket\ benefits\ for\ supporters|innebandy\ ticket\ benefit\ field|innebandy\ ticket\ benefits\ field|innebandy\ ticket\ benefit\ court|innebandy\ ticket\ benefits\ court|innebandy\ ticket\ benefit\ pitch|innebandy\ ticket\ benefits\ pitch|innebandy\ ticket\ benefit\ rink|innebandy\ ticket\ benefits\ rink|innebandy\ ticket\ benefit\ pool|innebandy\ ticket\ benefits\ pool|innebandy\ ticket\ benefit\ track|innebandy\ ticket\ benefits\ track|innebandy\ ticket\ benefit\ trail|innebandy\ ticket\ benefits\ trail|innebandy\ ticket\ benefit\ beach|innebandy\ ticket\ benefits\ beach|innebandy\ ticket\ benefit\ \$5500|innebandy\ ticket\ benefits\ \$5500|innebandy\ ticket\ benefit\ worth\ \$5500|innebandy\ ticket\ benefits\ worth\ \$5500|innebandy\ ticket\ benefit\ up\ to\ \$5500|innebandy\ ticket\ benefits\ up\ to\ \$5500|innebandy\ ticket\ benefit\ \$1025|innebandy\ ticket\ benefits\ \$1025|innebandy\ ticket\ benefit\ \$1075|innebandy\ ticket\ benefits\ \$1075|innebandy\ ticket\ benefit\ each\ season|innebandy\ ticket\ benefits\ each\ season|innebandy\ ticket\ benefit\ per\ season|innebandy\ ticket\ benefits\ per\ season|innebandy\ ticket\ benefit\ every\ term|innebandy\ ticket\ benefits\ every\ term|innebandy\ ticket\ benefit\ each\ term|innebandy\ ticket\ benefits\ each\ term|innebandy\ ticket\ benefit\ per\ term|innebandy\ ticket\ benefits\ per\ term|join\ innebandy\ ticket\ benefit|join\ innebandy\ ticket\ benefits|try\ innebandy\ ticket\ benefit|try\ innebandy\ ticket\ benefits|book\ innebandy\ ticket\ benefit|book\ innebandy\ ticket\ benefits|reserve\ innebandy\ ticket\ benefit|reserve\ innebandy\ ticket\ benefits|schedule\ innebandy\ ticket\ benefit|schedule\ innebandy\ ticket\ benefits|attend\ innebandy\ ticket\ benefit|attend\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ \&\ prizes|innebandy\ ticket\ benefits\ \&\ prizes|innebandy\ ticket\ benefit\ \+\ prizes|innebandy\ ticket\ benefits\ \+\ prizes|innebandy\ ticket\ benefit\ \&\ gifts|innebandy\ ticket\ benefits\ \&\ gifts|innebandy\ ticket\ benefit\ \+\ gifts|innebandy\ ticket\ benefits\ \+\ gifts|innebandy\ ticket\ benefit\ \&\ treats|innebandy\ ticket\ benefits\ \&\ treats|innebandy\ ticket\ benefit\ \+\ treats|innebandy\ ticket\ benefits\ \+\ treats|〔innebandy\ ticket\ benefit〕|〔innebandy\ ticket\ benefits〕|『innebandy\ ticket\ benefit』|『innebandy\ ticket\ benefits』|innebandy\ ticket\ benefit_|innebandy\ ticket\ benefits_|innebandy\ ticket\ benefit>|innebandy\ ticket\ benefits>|our\ weekly\ innebandy\ ticket\ benefit|our\ weekly\ innebandy\ ticket\ benefits|our\ monthly\ innebandy\ ticket\ benefit|our\ monthly\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefits\ of\ \$75|weekly\ innebandy\ ticket\ benefits\ package|innebandy\ ticket\ benefit\ for\ casual\ staff|innebandy\ ticket\ benefits\ for\ casual\ staff|innebandy\ ticket\ benefit\ for\ agency\ staff|innebandy\ ticket\ benefits\ for\ agency\ staff|innebandy\ ticket\ benefit\ for\ associates|innebandy\ ticket\ benefits\ for\ associates|innebandy\ ticket\ benefit\ for\ consultants|innebandy\ ticket\ benefits\ for\ consultants|innebandy\ ticket\ benefit\ for\ bar\ staff|innebandy\ ticket\ benefits\ for\ bar\ staff|innebandy\ ticket\ benefit\ for\ leadership|innebandy\ ticket\ benefits\ for\ leadership|innebandy\ ticket\ benefit\ for\ supervisors|innebandy\ ticket\ benefits\ for\ supervisors|innebandy\ ticket\ benefit\ of\ 200\ dollars|innebandy\ ticket\ benefits\ of\ 200\ dollars|innebandy\ ticket\ benefit\ for\ employees\ only|innebandy\ ticket\ benefits\ for\ employees\ only|innebandy\ ticket\ benefit\ up\ to\ \$50|innebandy\ ticket\ benefits\ up\ to\ \$50|innebandy\ ticket\ benefit\ \$50|innebandy\ ticket\ benefits\ \$50|innebandy\ ticket\ benefit\ \-\ free|innebandy\ ticket\ benefits\ \-\ free|innebandy\ ticket\ benefit\ starting\ now|innebandy\ ticket\ benefits\ starting\ now|unlimited\ innebandy\ ticket\ benefit|unlimited\ innebandy\ ticket\ benefits|unlimited\ innebandy\ ticket\ benefit\ program|full\ innebandy\ ticket\ benefit|full\ innebandy\ ticket\ benefits|full\ innebandy\ ticket\ benefit\ program|comprehensive\ innebandy\ ticket\ benefit|comprehensive\ innebandy\ ticket\ benefits|comprehensive\ innebandy\ ticket\ benefit\ program|onsite\ innebandy\ ticket\ benefit|onsite\ innebandy\ ticket\ benefits|onsite\ innebandy\ ticket\ benefit\ program|on\-site\ innebandy\ ticket\ benefit|on\-site\ innebandy\ ticket\ benefits|on\-site\ innebandy\ ticket\ benefit\ program|innebandy\ ticket\ benefit\ programme|innebandy\ ticket\ benefits\ programme|innebandy\ ticket\ benefit\ programmes|innebandy\ ticket\ benefit\ \(annual\)|innebandy\ ticket\ benefits\ \(annual\)|innebandy\ ticket\ benefit\ covered|innebandy\ ticket\ benefits\ covered|innebandy\ ticket\ benefit\ upon\ joining|innebandy\ ticket\ benefits\ upon\ joining|innebandy\ ticket\ benefit\ on\ joining|innebandy\ ticket\ benefit\ when\ you\ join|innebandy\ ticket\ benefit\ program:|innebandy\ ticket\ benefit\ program\?|innebandy\ ticket\ benefits\ program:|\*\*innebandy\ ticket\ benefit\ program\*\*|\*innebandy\ ticket\ benefit\ program\*|innebandy\ ticket\ benefit\ deals|innebandy\ ticket\ benefit\ offers|innebandy\ ticket\ benefits\ deals|innebandy\ ticket\ benefits\ offers|innebandy\ ticket\ benefit\ included\?|innebandy\ ticket\ benefits\ included\?|innebandy\ ticket\ benefit\ guaranteed|innebandy\ ticket\ benefits\ guaranteed|innebandy\ ticket\ benefit\ on\ us|innebandy\ ticket\ benefits\ on\ us|innebandy\ ticket\ benefit\ too|innebandy\ ticket\ benefits\ too|innebandy\ ticket\ benefit\ in\ pay|innebandy\ ticket\ benefits\ in\ pay|innebandy\ ticket\ benefit\ \(level\ 2\)|innebandy\ ticket\ benefits\ \(level\ 2\)|innebandy\ ticket\ benefit\ level\ 2|innebandy\ ticket\ benefits\ level\ 2|innebandy\ ticket\ benefit\ \(level\ 3\)|innebandy\ ticket\ benefit\ level\ 3|innebandy\ ticket\ benefit\ \(optional\)|innebandy\ ticket\ benefits\ \(optional\)|innebandy\ ticket\ benefit\ \(voluntary\)|innebandy\ ticket\ benefits\ \(voluntary\)|innebandy\ ticket\ benefit\ \(elective\)|innebandy\ ticket\ benefits\ \(elective\)|innebandy\ ticket\ benefit\ \(extra\)|innebandy\ ticket\ benefits\ \(extra\)|innebandy\ ticket\ benefit\ \(bonus\)|innebandy\ ticket\ benefits\ \(bonus\)|innebandy\ ticket\ benefit\ \(additional\)|innebandy\ ticket\ benefits\ \(additional\)|innebandy\ ticket\ benefit\ \(available\)|innebandy\ ticket\ benefits\ \(available\)|innebandy\ ticket\ benefit\ \(offered\)|innebandy\ ticket\ benefits\ \(offered\)|innebandy\ ticket\ benefit\ \(provided\)|innebandy\ ticket\ benefits\ \(provided\)|innebandy\ ticket\ benefit\ \(complimentary\)|innebandy\ ticket\ benefits\ \(complimentary\)|innebandy\ ticket\ benefit\ \(free\ of\ charge\)|innebandy\ ticket\ benefits\ \(free\ of\ charge\)|innebandy\ ticket\ benefit\ \(at\ no\ cost\)|innebandy\ ticket\ benefits\ \(at\ no\ cost\)|innebandy\ ticket\ benefit\ \(where\ applicable\)|innebandy\ ticket\ benefits\ \(where\ applicable\)|innebandy\ ticket\ benefit\ \(subject\ to\ availability\)|innebandy\ ticket\ benefits\ \(subject\ to\ availability\)|innebandy\ ticket\ benefit\ \(terms\ apply\)|innebandy\ ticket\ benefits\ \(terms\ apply\)|innebandy\ ticket\ benefit\ optional|innebandy\ ticket\ benefits\ optional|optional\ innebandy\ ticket\ benefit|optional\ innebandy\ ticket\ benefits|innebandy\ ticket\ optional\ benefit|innebandy\ ticket\ optional\ benefits|innebandy\ ticket\ benefit\ as\ an\ extra|innebandy\ ticket\ benefits\ as\ an\ extra|innebandy\ ticket\ benefit\ as\ a\ bonus|innebandy\ ticket\ benefits\ as\ a\ bonus|innebandy\ ticket\ benefit\ where\ applicable|innebandy\ ticket\ benefits\ where\ applicable|innebandy\ ticket\ benefit\ subject\ to\ availability|innebandy\ ticket\ benefits\ subject\ to\ availability|innebandy\ ticket\ benefit\ terms\ apply|innebandy\ ticket\ benefits\ terms\ apply|innebandy\ ticket\ benefit\ at\ no\ extra\ cost|innebandy\ ticket\ benefits\ at\ no\ extra\ cost|innebandy\ ticket\ benefit\ free\ of\ charge|innebandy\ ticket\ benefits\ free\ of\ charge|innebandy\ ticket\ benefit\ at\ no\ charge|innebandy\ ticket\ benefits\ at\ no\ charge|innebandy\ ticket\ benefit\ as\ part\ of\ compensation|innebandy\ ticket\ benefits\ as\ part\ of\ compensation|innebandy\ ticket\ benefit\ available\ now|innebandy\ ticket\ benefits\ available\ now|innebandy\ ticket\ benefit\ to\ employees|innebandy\ ticket\ benefits\ to\ employees|innebandy\ ticket\ benefit\ offering|innebandy\ ticket\ benefits\ offering|innebandy\ ticket\ benefit\ as\ well|innebandy\ ticket\ benefits\ as\ well|innebandy\ ticket\ benefit\ daily|innebandy\ ticket\ benefits\ daily|innebandy\ ticket\ benefit\ at\ work|innebandy\ ticket\ benefits\ at\ work|innebandy\ ticket\ benefit\ on\ site|innebandy\ ticket\ benefits\ on\ site|innebandy\ ticket\ benefit\ program\ at\ work|innebandy\ ticket\ benefit\ program\ on\ site|innebandy\ ticket\ benefit—included|innebandy\ ticket\ benefits—included|innebandy\ ticket\ benefit\ \&\ program|innebandy\ ticket\ benefits\ \&\ program|innebandy\ ticket\ benefit\ \(no\ cost\)|innebandy\ ticket\ benefits\ \(no\ cost\)|innebandy\ ticket\ benefit\ for\ the\ season|innebandy\ ticket\ benefits\ for\ the\ season|innebandy\ ticket\ benefit\ annual|innebandy\ ticket\ benefits\ annual|eligible\ for\ innebandy\ ticket\ benefit|eligible\ for\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ eligible|innebandy\ ticket\ benefits\ eligible|free\ innebandy\ ticket\ benefit\ \(optional\)|free\ innebandy\ ticket\ benefits\ \(optional\)|innebandy\ ticket\ benefit\ \(perk\)|innebandy\ ticket\ benefits\ \(perk\)|innebandy\ ticket\ benefit\ \(yearly\)|innebandy\ ticket\ benefits\ \(yearly\)|innebandy\ ticket\ benefit\ \(seasonal\)|innebandy\ ticket\ benefits\ \(seasonal\)|innebandy\ ticket\ benefit\ \(unlimited\)|innebandy\ ticket\ benefits\ \(unlimited\)|innebandy\ ticket\ benefit\ \(for\ all\)|innebandy\ ticket\ benefits\ \(for\ all\)|innebandy\ ticket\ benefit\ \(season\)|innebandy\ ticket\ benefits\ \(season\)|innebandy\ ticket\ benefit\ for\ cousin|innebandy\ ticket\ benefits\ for\ cousin|innebandy\ ticket\ benefit\ for\ son|innebandy\ ticket\ benefits\ for\ son|innebandy\ ticket\ benefit\ for\ daughter|innebandy\ ticket\ benefits\ for\ daughter|innebandy\ ticket\ benefit\ for\ brother|innebandy\ ticket\ benefits\ for\ brother|innebandy\ ticket\ benefit\ for\ sister|innebandy\ ticket\ benefits\ for\ sister|innebandy\ ticket\ benefit\ for\ husband|innebandy\ ticket\ benefits\ for\ husband|innebandy\ ticket\ benefit\ for\ wife|innebandy\ ticket\ benefits\ for\ wife|innebandy\ ticket\ benefit\ for\ niece|innebandy\ ticket\ benefits\ for\ niece|innebandy\ ticket\ benefit\ for\ nephew|innebandy\ ticket\ benefits\ for\ nephew|innebandy\ ticket\ benefit\ for\ uncle|innebandy\ ticket\ benefits\ for\ uncle|innebandy\ ticket\ benefit\ for\ aunt|innebandy\ ticket\ benefits\ for\ aunt|innebandy\ ticket\ benefit\ for\ grandchild|innebandy\ ticket\ benefits\ for\ grandchild|innebandy\ ticket\ benefit\ for\ sibling|innebandy\ ticket\ benefits\ for\ sibling|innebandy\ ticket\ benefit\ for\ parent|innebandy\ ticket\ benefits\ for\ parent|innebandy\ ticket\ benefit\ for\ mother|innebandy\ ticket\ benefits\ for\ mother|innebandy\ ticket\ benefit\ for\ father|innebandy\ ticket\ benefits\ for\ father|innebandy\ ticket\ benefit\ for\ child|innebandy\ ticket\ benefits\ for\ child|innebandy\ ticket\ benefit\ for\ spouse|innebandy\ ticket\ benefits\ for\ spouse|innebandy\ ticket\ benefit\ for\ partner|innebandy\ ticket\ benefits\ for\ partner|innebandy\ ticket\ benefit\ for\ dependent|innebandy\ ticket\ benefits\ for\ dependent|innebandy\ ticket\ benefit\ for\ retiree|innebandy\ ticket\ benefits\ for\ retiree|innebandy\ ticket\ benefit\ for\ veteran|innebandy\ ticket\ benefits\ for\ veteran|innebandy\ ticket\ benefit\ for\ senior|innebandy\ ticket\ benefits\ for\ senior|innebandy\ ticket\ benefit\ for\ grandparent|innebandy\ ticket\ benefits\ for\ grandparent|innebandy\ ticket\ benefit\ for\ toddler|innebandy\ ticket\ benefits\ for\ toddler|innebandy\ ticket\ benefit\ for\ infant|innebandy\ ticket\ benefits\ for\ infant|innebandy\ ticket\ benefit\ for\ baby|innebandy\ ticket\ benefits\ for\ baby|innebandy\ ticket\ benefit\ for\ teen|innebandy\ ticket\ benefits\ for\ teen|innebandy\ ticket\ benefit\ for\ teenager|innebandy\ ticket\ benefits\ for\ teenager|innebandy\ ticket\ benefit\ for\ adult|innebandy\ ticket\ benefits\ for\ adult|innebandy\ ticket\ benefit\ for\ woman|innebandy\ ticket\ benefits\ for\ woman|innebandy\ ticket\ benefit\ for\ man|innebandy\ ticket\ benefits\ for\ man|innebandy\ ticket\ benefit\ for\ girl|innebandy\ ticket\ benefits\ for\ girl|innebandy\ ticket\ benefit\ for\ boy|innebandy\ ticket\ benefits\ for\ boy|innebandy\ ticket\ benefit\ for\ your\ family|innebandy\ ticket\ benefits\ for\ your\ family|innebandy\ ticket\ benefit\ for\ family|innebandy\ ticket\ benefits\ for\ family|innebandy\ ticket\ benefit\ for\ your\ friends|innebandy\ ticket\ benefits\ for\ your\ friends|innebandy\ ticket\ benefit\ program\ included|innebandy\ ticket\ benefits\ program\ included|innebandy\ ticket\ benefit\ package\ included|innebandy\ ticket\ benefits\ package\ included|innebandy\ ticket\ benefit\ plan\ included|innebandy\ ticket\ benefits\ plan\ included|innebandy\ ticket\ benefit\ for\ coworkers|innebandy\ ticket\ benefits\ for\ coworkers|innebandy\ ticket\ benefit\ for\ co\-workers|innebandy\ ticket\ benefits\ for\ co\-workers|innebandy\ ticket\ benefit\ for\ coworker|innebandy\ ticket\ benefits\ for\ coworker|innebandy\ ticket\ benefit\ tomorrow|innebandy\ ticket\ benefits\ tomorrow|innebandy\ ticket\ benefit\ forever|innebandy\ ticket\ benefits\ forever|innebandy\ ticket\ benefit\ plus|innebandy\ ticket\ benefits\ plus|innebandy\ ticket\ benefit\ tonight|innebandy\ ticket\ benefits\ tonight|innebandy\ ticket\ benefit\ always|innebandy\ ticket\ benefits\ always|innebandy\ ticket\ benefit\ gym|innebandy\ ticket\ benefits\ gym|innebandy\ ticket\ benefit\ \(gym\)|innebandy\ ticket\ benefits\ \(gym\)|innebandy\ ticket\ benefit\ for\ friend|innebandy\ ticket\ benefits\ for\ friend|innebandy\ ticket\ benefit\ for\ friends|innebandy\ ticket\ benefits\ for\ friends|innebandy\ ticket\ benefit\ for\ grandma|innebandy\ ticket\ benefits\ for\ grandma|innebandy\ ticket\ benefit\ for\ grandpa|innebandy\ ticket\ benefits\ for\ grandpa|innebandy\ ticket\ benefit\ for\ roommate|innebandy\ ticket\ benefits\ for\ roommate|innebandy\ ticket\ benefit\ for\ boyfriend|innebandy\ ticket\ benefits\ for\ boyfriend|innebandy\ ticket\ benefit\ for\ girlfriend|innebandy\ ticket\ benefits\ for\ girlfriend|innebandy\ ticket\ benefit\ of\ \$650|innebandy\ ticket\ benefits\ of\ \$650|innebandy\ ticket\ benefit\ worth\ \$650|innebandy\ ticket\ benefits\ worth\ \$650|innebandy\ ticket\ benefit\ up\ to\ \$650|innebandy\ ticket\ benefits\ up\ to\ \$650|innebandy\ ticket\ benefit\ \$650|innebandy\ ticket\ benefits\ \$650|innebandy\ ticket\ benefit\ of\ \$750|innebandy\ ticket\ benefits\ of\ \$750|innebandy\ ticket\ benefit\ worth\ \$750|innebandy\ ticket\ benefits\ worth\ \$750|innebandy\ ticket\ benefit\ up\ to\ \$750|innebandy\ ticket\ benefits\ up\ to\ \$750|innebandy\ ticket\ benefit\ \$750|innebandy\ ticket\ benefits\ \$750|innebandy\ ticket\ benefit\ of\ \$850|innebandy\ ticket\ benefits\ of\ \$850|innebandy\ ticket\ benefit\ worth\ \$850|innebandy\ ticket\ benefits\ worth\ \$850|innebandy\ ticket\ benefit\ up\ to\ \$850|innebandy\ ticket\ benefits\ up\ to\ \$850|innebandy\ ticket\ benefit\ \$850|innebandy\ ticket\ benefits\ \$850|innebandy\ ticket\ benefit\ \(pool\)|innebandy\ ticket\ benefits\ \(pool\)|innebandy\ ticket\ benefit\ \(court\)|innebandy\ ticket\ benefits\ \(court\)|innebandy\ ticket\ benefit\ \(field\)|innebandy\ ticket\ benefits\ \(field\)|innebandy\ ticket\ benefit\ \(track\)|innebandy\ ticket\ benefits\ \(track\)|innebandy\ ticket\ benefit\ \(rink\)|innebandy\ ticket\ benefits\ \(rink\)|innebandy\ ticket\ benefit\ \(studio\)|innebandy\ ticket\ benefits\ \(studio\)|innebandy\ ticket\ benefit"|innebandy\ ticket\ benefits"|innebandy\ ticket\ benefit'|innebandy\ ticket\ benefits'|innebandy\ ticket\ benefit\]|innebandy\ ticket\ benefits\]|innebandy\ ticket\ benefit\}|innebandy\ ticket\ benefits\}|innebandy\ ticket\ benefit”|innebandy\ ticket\ benefits”|innebandy\ ticket\ benefit’|innebandy\ ticket\ benefits’|innebandy\ ticket\ benefit»|innebandy\ ticket\ benefits»|employer\ innebandy\ ticket\ benefit|employer\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ paid|innebandy\ ticket\ benefits\ paid|innebandy\ ticket\ benefit\ quarterly|innebandy\ ticket\ benefits\ quarterly|innebandy\ ticket\ benefit\ 2x\ a\ month|innebandy\ ticket\ benefits\ 2x\ a\ month|innebandy\ ticket\ benefit\ 2x\ per\ month|innebandy\ ticket\ benefits\ 2x\ per\ month|innebandy\ ticket\ benefit\ 2x\ monthly|innebandy\ ticket\ benefits\ 2x\ monthly|\-\ innebandy\ ticket\ benefit|\-\ innebandy\ ticket\ benefits|•\ innebandy\ ticket\ benefit|•\ innebandy\ ticket\ benefits|·\ innebandy\ ticket\ benefit|·\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ —|innebandy\ ticket\ benefits\ —|innebandy\ ticket\ benefit\ •|innebandy\ ticket\ benefits\ •|innebandy\ ticket\ benefit\ \(sauna\)|innebandy\ ticket\ benefits\ \(sauna\)|innebandy\ ticket\ benefit\ \(spa\)|innebandy\ ticket\ benefits\ \(spa\)|innebandy\ ticket\ benefit\ sauna|innebandy\ ticket\ benefits\ sauna|innebandy\ ticket\ benefit\ spa|innebandy\ ticket\ benefits\ spa|innebandy\ ticket\ benefit\ for\ pets|innebandy\ ticket\ benefits\ for\ pets|innebandy\ ticket\ benefit\ for\ pet|innebandy\ ticket\ benefits\ for\ pet|innebandy\ ticket\ benefit\ plus\ perks|innebandy\ ticket\ benefits\ plus\ perks|innebandy\ ticket\ benefit\ plus\ benefits|innebandy\ ticket\ benefits\ plus\ benefits|innebandy\ ticket\ benefit\ plus\ extras|innebandy\ ticket\ benefits\ plus\ extras|innebandy\ ticket\ benefit\ plus\ rewards|innebandy\ ticket\ benefits\ plus\ rewards|innebandy\ ticket\ benefit\ plus\ bonuses|innebandy\ ticket\ benefits\ plus\ bonuses|innebandy\ ticket\ benefit\ of\ \$450|innebandy\ ticket\ benefits\ of\ \$450|innebandy\ ticket\ benefit\ worth\ \$450|innebandy\ ticket\ benefits\ worth\ \$450|innebandy\ ticket\ benefit\ up\ to\ \$450|innebandy\ ticket\ benefits\ up\ to\ \$450|innebandy\ ticket\ benefit\ \$450|innebandy\ ticket\ benefits\ \$450|innebandy\ ticket\ benefit\ of\ \$550|innebandy\ ticket\ benefits\ of\ \$550|innebandy\ ticket\ benefit\ worth\ \$550|innebandy\ ticket\ benefits\ worth\ \$550|innebandy\ ticket\ benefit\ up\ to\ \$550|innebandy\ ticket\ benefits\ up\ to\ \$550|innebandy\ ticket\ benefit\ \$550|innebandy\ ticket\ benefits\ \$550|innebandy\ ticket\ benefit\ of\ \$350|innebandy\ ticket\ benefits\ of\ \$350|innebandy\ ticket\ benefit\ worth\ \$350|innebandy\ ticket\ benefits\ worth\ \$350|innebandy\ ticket\ benefit\ up\ to\ \$350|innebandy\ ticket\ benefits\ up\ to\ \$350|innebandy\ ticket\ benefit\ \$350|innebandy\ ticket\ benefits\ \$350|\$350\ innebandy\ ticket\ benefit|\$350\ innebandy\ ticket\ benefits|up\ to\ \$350\ innebandy\ ticket\ benefit|up\ to\ \$350\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ of\ \$1050|innebandy\ ticket\ benefits\ of\ \$1050|innebandy\ ticket\ benefit\ worth\ \$1050|innebandy\ ticket\ benefits\ worth\ \$1050|innebandy\ ticket\ benefit\ up\ to\ \$1050|innebandy\ ticket\ benefits\ up\ to\ \$1050|innebandy\ ticket\ benefit\ \$1050|innebandy\ ticket\ benefits\ \$1050|\$1050\ innebandy\ ticket\ benefit|\$1050\ innebandy\ ticket\ benefits|up\ to\ \$1050\ innebandy\ ticket\ benefit|up\ to\ \$1050\ innebandy\ ticket\ benefits|innebandy\ ticket\ benefit\ for\ dogs|innebandy\ ticket\ benefits\ for\ dogs|innebandy\ ticket\ benefit\ for\ cats|innebandy\ ticket\ benefits\ for\ cats|innebandy\ ticket\ benefit\ for\ pet\ owners|innebandy\ ticket\ benefits\ for\ pet\ owners|innebandy\ ticket\ benefit\ \(dogs\)|innebandy\ ticket\ benefits\ \(dogs\)|innebandy\ ticket\ benefit\ \(cats\)|innebandy\ ticket\ benefits\ \(cats\)|innebandy\ ticket\ benefit\ 3x\ a\ month|innebandy\ ticket\ benefits\ 3x\ a\ month|innebandy\ ticket\ benefit\ 3x\ per\ month|innebandy\ ticket\ benefits\ 3x\ per\ month|innebandy\ ticket\ benefit\ 3x\ monthly|innebandy\ ticket\ benefits\ 3x\ monthly|innebandy\ ticket\ benefit\ twice\ per\ month|innebandy\ ticket\ benefits\ twice\ per\ month|innebandy\ ticket\ benefit\ once\ per\ month|innebandy\ ticket\ benefits\ once\ per\ month|innebandy\ ticket\ benefit\ for\ teams|innebandy\ ticket\ benefits\ for\ teams|innebandy\ ticket\ benefit\ for\ the\ teams|innebandy\ ticket\ benefits\ for\ the\ teams|innebandy\ ticket\ benefit\ payment|innebandy\ ticket\ benefits\ payment|innebandy\ ticket\ benefit\ payments|innebandy\ ticket\ benefits\ payments|innebandy\ ticket\ benefit\ contribution|innebandy\ ticket\ benefits\ contribution|innebandy\ ticket\ benefit\ contributions|innebandy\ ticket\ benefits\ contributions|innebandy\ ticket\ benefit\ program\ \$400|innebandy\ ticket\ benefits\ program\ \$400|innebandy\ ticket\ benefit\ package\ \$400|innebandy\ ticket\ benefits\ package\ \$400|innebandy\ ticket\ benefit\ plan\ \$400|innebandy\ ticket\ benefits\ plan\ \$400|innebandy\ ticket\ benefit\ program\ worth\ \$400|innebandy\ ticket\ benefits\ program\ worth\ \$400|innebandy\ ticket\ benefit\ package\ worth\ \$400|innebandy\ ticket\ benefits\ package\ worth\ \$400|free\ innebandy\ ticket\ benefit\ \$400|free\ innebandy\ ticket\ benefits\ \$400|innebandy\ ticket\ benefit\ for\ staff\?|innebandy\ ticket\ benefits\ for\ staff\?|innebandy\ ticket\ benefit\ for\ employees\?|innebandy\ ticket\ benefits\ for\ employees\?|innebandy\ ticket\ benefit\ for\ staff:|innebandy\ ticket\ benefits\ for\ staff:|innebandy\ ticket\ benefit\ for\ employees:|innebandy\ ticket\ benefits\ for\ employees:|innebandy\ ticket\ benefit\ for\ team\?|innebandy\ ticket\ benefits\ for\ team\?|innebandy\ ticket\ benefit\ for\ teams\?|innebandy\ ticket\ benefits\ for\ teams\?|innebandy\ ticket\ benefits\ for\ directors|innebandy\ ticket\ benefits\ on\ joining|the\ innebandy\ ticket\ benefits\ for\ employees|innebandy\ ticket\ benefits\ package\ provided|innebandy\ ticket\ benefits\ for\ gig\ workers|innebandy\ ticket\ benefits\ worth\ \$200|innebandy\ ticket\ benefits\ program\ on\ site|innebandy\ ticket\ benefit\ \$250|innebandy\ ticket\ benefit\ for\ ferrets|innebandy\ ticket\ benefits\ for\ ferrets|innebandy\ ticket\ benefit\ administration|innebandy\ ticket\ benefits\ administration|innebandy\ ticket\ benefit\ provided\ monthly|innebandy\ ticket\ benefits\ provided\ monthly|innebandy\ ticket\ benefits\ for\ nurses|innebandy\ ticket\ benefits\ for\ drivers|innebandy\ ticket\ benefit\ for\ all\ nurses|innebandy\ ticket\ benefits\ for\ all\ nurses|innebandy\ ticket\ benefit\ of\ \$12345|innebandy\ ticket\ benefits\ of\ \$12345|innebandy\ ticket\ benefit\ worth\ \$12345|innebandy\ ticket\ benefits\ worth\ \$12345|innebandy\ ticket\ benefit\ up\ to\ \$12345|innebandy\ ticket\ benefits\ up\ to\ \$12345|innebandy\ ticket\ benefit\ \$12345|innebandy\ ticket\ benefits\ \$12345|\$12345\ innebandy\ ticket\ benefit|\$12345\ innebandy\ ticket\ benefits|up\ to\ \$12345\ innebandy\ ticket\ benefit|up\ to\ \$12345\ innebandy\ ticket\ benefits|a\ innebandy\-ticket\-benefits|a\ innebandy\-ticket\-benefit\ program|a\ innebandy\-ticket\-benefits\ program|a\ innebandy\-ticket\-benefit\ plan|a\ innebandy\-ticket\-benefits\ plan|a\ innebandy\-ticket\-benefit\ package|a\ innebandy\-ticket\-benefits\ package|the\ innebandy\-ticket\-benefit\ program|the\ innebandy\-ticket\-benefits\ program|the\ innebandy\-ticket\-benefit\ plan|the\ innebandy\-ticket\-benefits\ plan|the\ innebandy\-ticket\-benefit\ package|the\ innebandy\-ticket\-benefits\ package|complimentary\ innebandy\ ticket\ benefit\ for\ volunteers|complimentary\ innebandy\ ticket\ benefits\ for\ volunteers|complimentary\ innebandy\ ticket\ benefit\ for\ dependents|complimentary\ innebandy\ ticket\ benefits\ for\ dependents|complimentary\ innebandy\ ticket\ benefit\ for\ staff|complimentary\ innebandy\ ticket\ benefits\ for\ staff|complimentary\ innebandy\ ticket\ benefit\ for\ employees|complimentary\ innebandy\ ticket\ benefits\ for\ employees|complimentary\ innebandy\-ticket\-benefit|complimentary\ innebandy\-ticket\-benefits|yearly\ innebandy\ ticket\ benefit\ for\ volunteers|yearly\ innebandy\ ticket\ benefits\ for\ volunteers|yearly\ innebandy\ ticket\ benefit\ for\ dependents|yearly\ innebandy\ ticket\ benefits\ for\ dependents|yearly\ innebandy\ ticket\ benefit\ for\ staff|yearly\ innebandy\ ticket\ benefits\ for\ staff|yearly\ innebandy\ ticket\ benefit\ for\ employees|yearly\ innebandy\ ticket\ benefits\ for\ employees|yearly\ innebandy\-ticket\-benefit|yearly\ innebandy\-ticket\-benefits|innebandy\ ticket\ benefit\ for\ all\ volunteers|innebandy\ ticket\ benefits\ for\ all\ volunteers|innebandy\ ticket\ benefit\ for\ all\ dependents|innebandy\ ticket\ benefits\ for\ all\ dependents|innebandy\ ticket\ benefit\ program\ for\ volunteers|innebandy\ ticket\ benefits\ program\ for\ volunteers|innebandy\ ticket\ benefit\ program\ for\ dependents|innebandy\ ticket\ benefits\ program\ for\ dependents|innebandy\ ticket\ benefit\ plan\ for\ volunteers|innebandy\ ticket\ benefits\ plan\ for\ volunteers|innebandy\ ticket\ benefit\ plan\ for\ dependents|innebandy\ ticket\ benefits\ plan\ for\ dependents|free\ innebandy\-ticket\-benefit|free\ innebandy\-ticket\-benefits|monthly\ innebandy\-ticket\-benefit|monthly\ innebandy\-ticket\-benefits|our\ innebandy\-ticket\-benefit|our\ innebandy\-ticket\-benefits|your\ innebandy\-ticket\-benefit|your\ innebandy\-ticket\-benefits|with\ innebandy\-ticket\-benefit|with\ innebandy\-ticket\-benefits|includes\ innebandy\-ticket\-benefit|includes\ innebandy\-ticket\-benefits|includes\ a\ innebandy\-ticket\-benefit|includes\ a\ innebandy\-ticket\-benefits|includes\ the\ innebandy\-ticket\-benefit|includes\ the\ innebandy\-ticket\-benefits|with\ a\ innebandy\-ticket\-benefit|with\ a\ innebandy\-ticket\-benefits|with\ the\ innebandy\-ticket\-benefit|with\ the\ innebandy\-ticket\-benefits|free\ innebandy\ ticket\-benefit|free\ innebandy\ ticket\-benefits|monthly\ innebandy\ ticket\-benefit|monthly\ innebandy\ ticket\-benefits|our\ innebandy\ ticket\-benefit|our\ innebandy\ ticket\-benefits|free\ innebandy\-ticket\-benefit\ program|monthly\ innebandy\-ticket\-benefit\ program|free\ innebandy\-ticket\-benefit\ plan|monthly\ innebandy\-ticket\-benefit\ plan|free\ innebandy\-ticket\-benefit\ package|monthly\ innebandy\-ticket\-benefit\ package|\(innebandy\-ticket\-benefit\)|\(innebandy\-ticket\-benefits\)|\(innebandy\ ticket\ benefits\)|\(innebandy\-ticket\ benefit\)|\(innebandy\-ticket\ benefits\)|innebandy\-ticket\-benefit\.\.\.|innebandy\-ticket\-benefits\.\.\.)[.!)]?$/.test(x));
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
