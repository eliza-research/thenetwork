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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rackets\ ticket\ benefit|rackets\ ticket\ benefit\ program|rackets\ ticket\ provided\ benefit|rackets\ ticket\ allowance\ benefit|rackets\ ticket\ stipend\ benefit|rackets\ ticket\ coverage\ benefit|rackets\ ticket\ perk\ benefit\ program|rackets\ ticket\ access\ benefit\ program|rackets\ ticket\ benefit\ provided|employee\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\ program\ provided|rackets\ ticket\ benefits|rackets\ ticket\ benefit\ included|rackets\ ticket\ benefit\ package|includes\ rackets\ ticket\ benefit|free\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\-program|rackets\-ticket\ benefit\-program|rackets\ ticket\ benefit\ plan|rackets\ ticket\ benefit\ offered|rackets\ ticket\ benefits\ program|rackets\ ticket\-benefit|rackets\-ticket\ benefit|rackets\-ticket\-benefit|rackets\ ticket\-benefit\ program|rackets\ ticket\ benefits\ package|employee\ rackets\ ticket\ benefits|rackets\ ticket\ benefits\ included|rackets\-ticket\ benefits|rackets\ ticket\ benefits\ plan|rackets\ ticket\ benefits\ offered|includes\ rackets\ ticket\ benefits|free\ rackets\ ticket\ benefits|a\ rackets\ ticket\ benefit|the\ rackets\ ticket\ benefit|\(rackets\ ticket\ benefit\)|rackets\ ticket\ benefit\?|rackets\ ticket\ benefit:|rackets\ ticket\ benefits\ program\ provided|rackets–ticket\ benefit|a\ rackets\ ticket\ benefits|the\ rackets\ ticket\ benefits|free\ rackets\ ticket\ benefits\ program|includes\ rackets\ ticket\ benefit\ program|free\ rackets\ ticket\ benefit\ program|rackets\ ticket\ benefit\ available|rackets\ ticket\ benefits\ available|employee\ rackets\ ticket\ benefits\ program|our\ rackets\ ticket\ benefit|with\ rackets\ ticket\ benefit|rackets\ ticket–benefit|rackets\ ticket\ benefit\ for\ employees|rackets\ ticket\ benefits\ for\ employees|rackets\ ticket\ benefit\ for\ all\ employees|rackets\ ticket\ benefit\ for\ staff|rackets\ ticket\ benefits\ for\ staff|rackets\ ticket\ benefit\ for\ all\ staff|rackets\ ticket\ benefits\ for\ all\ staff|rackets—ticket\ benefit|rackets\ ticket—benefit|rackets—ticket\ benefits|rackets\ ticket—benefits|rackets–ticket\ benefits|rackets\ ticket–benefits|rackets\ ticket\-benefits|rackets\-ticket\-benefits|rackets\ ticket\-benefits\ program|rackets\-ticket\ benefits\ program|rackets\ ticket\ benefits\ for\ all\ employees|rackets\-ticket\ benefit\ program|rackets\-ticket\ benefit\ plan|rackets\-ticket\ benefits\ plan|rackets\ ticket\ benefit\ programs|rackets\ ticket\ benefits\ programs|rackets\ ticket\ benefits\-program|rackets–ticket\ benefit\ program|rackets—ticket\ benefit\ program|a\ rackets\ ticket\ benefit\ program|the\ rackets\ ticket\ benefit\ program|a\ rackets\ ticket\ benefits\ program|rackets–ticket–benefit|rackets–ticket–benefits|rackets—ticket—benefit|rackets\ ticket\ benefit\ for\ team|rackets\ ticket\ benefits\ for\ team|rackets\ ticket\ benefit\ for\ the\ team|rackets\ ticket\ benefits\ for\ the\ team|including\ rackets\ ticket\ benefit|including\ rackets\ ticket\ benefits|includes\ a\ rackets\ ticket\ benefit|includes\ the\ rackets\ ticket\ benefit|including\ a\ rackets\ ticket\ benefit|including\ the\ rackets\ ticket\ benefit|your\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\ packages|rackets\ ticket\ benefit\ plans|rackets\ ticket\ benefits\ packages|rackets\ ticket\ benefits\ plans|rackets\ ticket\ benefit\ for\ everyone|rackets\ ticket\ benefits\ for\ everyone|rackets\ ticket\ benefit\ for\ members|rackets\ ticket\ benefit\ for\ workers|rackets—ticket—benefits|rackets\ ticket\ benefit\ for\ team\ members|rackets\ ticket\ benefits\ for\ team\ members|rackets\ ticket\ benefit\ for\ colleagues|rackets\ ticket\ benefits\ for\ colleagues|rackets\ ticket\ benefit\ for\ teammates|rackets\ ticket\ benefits\ for\ teammates|rackets\ ticket\ benefits\ for\ workers|rackets\ ticket\ benefit\ for\ all\ workers|rackets\ ticket\ benefit\ for\ personnel|rackets\ ticket\ benefits\ for\ personnel|rackets\ ticket\ benefits\ for\ all\ workers|rackets\ ticket\ benefit\ for\ all\ teammates|rackets\ ticket\ benefit\ for\ all\ personnel|rackets\ ticket\ benefits\ for\ all\ members|rackets\ ticket\ benefit\ for\ all\ members|rackets\ ticket\ benefit\ program\ for\ employees|rackets\ ticket\ benefits\ program\ for\ employees|rackets\ ticket\ benefit\ plan\ for\ staff|rackets\ ticket\ benefits\ plan\ for\ staff|rackets\ ticket\ benefit\ program\ for\ staff|rackets\ ticket\ benefit\ plan\ for\ employees|rackets\ ticket\ benefits\ program\ for\ staff|rackets\ ticket\ benefits\ plan\ for\ employees|rackets\ ticket\ benefit\ for\ our\ staff|rackets\ ticket\ benefits\ for\ our\ staff|rackets\ ticket\ benefit\ for\ our\ team|rackets\ ticket\ benefits\ for\ our\ team|rackets\ ticket\ benefit\ for\ our\ employees|employee\ rackets\ ticket\ benefit\ program|employee\ rackets\ ticket\ benefit\ plan|employees\ rackets\ ticket\ benefit\ program|staff\ rackets\ ticket\ benefit\ program|monthly\ rackets\ ticket\ benefit|monthly\ rackets\ ticket\ benefits|monthly\ rackets\ ticket\ benefit\ program|monthly\ rackets\ ticket\ benefits\ program|monthly\ rackets\ ticket\ benefit\ plan|monthly\ rackets\ ticket\ benefits\ plan|free\ rackets\ ticket\ benefit\ plan|free\ rackets\ ticket\ benefits\ plan|rackets\ ticket\ benefit\ plan\ provided|rackets\ ticket\ benefits\ plan\ provided|rackets\ ticket\ benefit\ package\ provided|our\ rackets\ ticket\ benefits|rackets\-ticket\ benefit\ for\ staff|rackets\-ticket\ benefits\ for\ staff|rackets\-ticket\ benefit\ for\ employees|rackets\-ticket\ benefit\ for\ team|rackets\-ticket\ benefit\ for\ all\ employees|rackets\-ticket\ benefit\ for\ all\ staff|rackets\ ticket\ benefit\ for\ contractors|rackets\ ticket\ benefits\ for\ contractors|rackets\ ticket\ benefit\ scheme|rackets\ ticket\ benefits\ scheme|a\ rackets\-ticket\-benefit|a\ rackets\-ticket\ benefit|a\ rackets\ ticket\-benefit|the\ rackets\-ticket\-benefit|the\ rackets\-ticket\ benefits|the\ rackets\ ticket\-benefits|the\ rackets\-ticket\-benefits|rackets\-ticket\ benefits\ programs|rackets\-ticket\-benefits\ programs|rackets\ ticket\-benefits\ programs|annual\ rackets\ ticket\ benefit|annual\ rackets\ ticket\ benefits|annual\ rackets\ ticket\ benefit\ program|annual\ rackets\ ticket\ benefit\ plan|rackets\ ticket\ benefit\ for\ interns|rackets\ ticket\ benefits\ for\ interns|rackets\ ticket\ benefit\ program\ for\ interns|generous\ rackets\ ticket\ benefit|generous\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ for\ you|rackets\ ticket\ benefits\ for\ you|with\ a\ rackets\ ticket\ benefit|with\ a\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ program\ for\ team|rackets\ ticket\ benefits\ program\ for\ team|rackets\ ticket\ benefit\ plan\ for\ team|rackets\ ticket\ benefits\ plan\ for\ team|rackets\ ticket\ benefit\ program\ for\ the\ team|rackets\ ticket\ benefit\ plan\ for\ the\ team|rackets\ ticket\ benefit\ program\ for\ our\ team|rackets\ ticket\ benefit\ plan\ for\ our\ team|rackets\ ticket\ benefit\ package\ for\ team|rackets\ ticket\ benefits\ package\ for\ team|rackets\ ticket\ benefit\ programs\ for\ team|rackets\ ticket\ benefit\ plans\ for\ team|rackets\ ticket\ benefit\ for\ new\ hires|rackets\ ticket\ benefits\ for\ new\ hires|rackets\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ rackets\ ticket\ benefit|quarterly\ rackets\ ticket\ benefits|quarterly\ rackets\ ticket\ benefit\ program|quarterly\ rackets\ ticket\ benefit\ plan|rackets\ tickets\ benefit|rackets\ tickets\ benefits|rackets\ ticket\ benefit\ monthly|rackets\ ticket\ benefits\ monthly|wellness\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\.\.\.|rackets\ ticket\ benefit\ program\ for\ all\ employees|rackets\ ticket\ benefit\ plan\ for\ all\ staff|rackets\ ticket\ benefit\ package\ for\ employees|rackets\ ticket\ benefit\ program\ for\ contractors|rackets\ ticket\ benefit\ scheme\ for\ employees|rackets\ ticket\ benefit\ for\ all\ team\ members|rackets\ ticket\ benefit\ available\ for\ employees|rackets\ ticket\ benefit\ included\ for\ staff|rackets\ ticket\ benefit\ stipend|rackets\ ticket\ benefit\ of\ \$100|rackets\ ticket\ benefits\ program\ for\ all\ employees|rackets\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ rackets\ ticket\ benefit|free\ monthly\ rackets\ ticket\ benefits|monthly\ free\ rackets\ ticket\ benefit|free\ weekly\ rackets\ ticket\ benefit|free\ annual\ rackets\ ticket\ benefit|free\ quarterly\ rackets\ ticket\ benefit|weekly\ rackets\ ticket\ benefit|weekly\ rackets\ ticket\ benefits|daily\ rackets\ ticket\ benefit|daily\ rackets\ ticket\ benefits|generous\ rackets\ ticket\ benefit\ program|generous\ rackets\ ticket\ benefits\ program|generous\ rackets\ ticket\ benefit\ plan|generous\ rackets\ ticket\ benefit\ package|monthly\ rackets\ ticket\ benefit\ package|monthly\ rackets\ ticket\ benefits\ package|annual\ rackets\ ticket\ benefit\ package|quarterly\ rackets\ ticket\ benefit\ package|weekly\ rackets\ ticket\ benefit\ package|monthly\ rackets\ ticket\ stipend\ benefit|rackets\ ticket\ benefit\ entitlement|rackets\ ticket\ benefits\ entitlement|rackets\ ticket\ benefit\ offer|rackets\ ticket\ benefits\ offer|rackets\ ticket\ benefit\ perk|rackets\ ticket\ benefits\ perk|rackets\ ticket\ benefit\ available\ for\ staff|rackets\ ticket\ benefit\ \(included\)|rackets\ ticket\ benefits\ \(included\)|free\ rackets\ ticket\ benefit\ for\ staff|free\ rackets\ ticket\ benefits\ for\ staff|free\ rackets\ ticket\ benefit\ for\ employees|free\ rackets\ ticket\ benefits\ for\ employees|free\ rackets\ ticket\ benefit\ for\ team|free\ rackets\ ticket\ benefit\ for\ all\ staff|free\ rackets\ ticket\ benefit\ for\ our\ staff|free\ rackets\ ticket\ benefit\ for\ our\ team|our\ rackets\ ticket\ benefit\ program|our\ rackets\ ticket\ benefits\ program|our\ rackets\ ticket\ benefit\ plan|our\ rackets\ ticket\ benefits\ plan|our\ rackets\ ticket\ benefit\ package|our\ rackets\ ticket\ benefits\ package|your\ rackets\ ticket\ benefit\ program|your\ rackets\ ticket\ benefit\ plan|rackets\ ticket\ benefit\ for\ remote\ staff|rackets\ ticket\ benefits\ for\ remote\ staff|rackets\ ticket\ benefit\ for\ remote\ employees|rackets\ ticket\ benefits\ for\ remote\ employees|rackets\ ticket\ benefit\ for\ remote\ team|rackets\ ticket\ benefit\ for\ remote\ workers|rackets\ ticket\ benefit\ for\ remote\ team\ members|remote\ rackets\ ticket\ benefit|remote\ rackets\ ticket\ benefits|remote\ rackets\ ticket\ benefit\ program|rackets\ ticket\ benefit\ for\ hybrid\ staff|rackets\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\ for\ on\-site\ staff|staff\ rackets\ ticket\ benefit|staff\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ schemes|rackets\ ticket\ benefits\ schemes|rackets\ ticket\ benefit\ of\ \$50|rackets\ ticket\ benefits\ of\ \$50|rackets\ ticket\ benefit\ of\ \$25|rackets\ ticket\ benefit\ of\ \$200|monthly\ free\ rackets\ ticket\ benefits|free\ monthly\ rackets\ ticket\ benefit\ program|with\ rackets\ ticket\ benefits|with\ the\ rackets\ ticket\ benefit|with\ the\ rackets\ ticket\ benefits|our\ rackets\ ticket\ benefit\ for\ staff|our\ rackets\ ticket\ benefits\ for\ staff|our\ rackets\ ticket\ benefit\ for\ employees|our\ rackets\ ticket\ benefit\ for\ team|your\ rackets\ ticket\ benefit\ for\ staff|rackets\ ticket\ benefits\ provided|rackets\ ticket\ benefit\ provided\ for\ staff|weekly\ rackets\ ticket\ benefit\ program|weekly\ rackets\ ticket\ benefits\ program|weekly\ rackets\ ticket\ benefit\ plan|daily\ rackets\ ticket\ benefit\ program|rackets\ ticket\ benefit\ for\ part\-timers|rackets\ ticket\ benefits\ for\ part\-timers|rackets\ ticket\ benefit\ for\ part\-time\ staff|rackets\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ rackets\ ticket\ benefit|complimentary\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ for\ vendors|rackets\ ticket\ benefits\ for\ vendors|rackets\ ticket\ benefit\ onsite|rackets\ ticket\ benefits\ onsite|rackets\ ticket\ benefit\ on\-site|rackets\ ticket\ benefit\ for\ seasonal\ staff|rackets\ ticket\ benefits\ for\ seasonal\ staff|rackets\ ticket\ benefit\ for\ temporary\ staff|rackets\ ticket\ benefits\ for\ temporary\ staff|rackets\ ticket\ benefit\ for\ contract\ staff|rackets\ ticket\ benefits\ for\ contract\ staff|rackets\ ticket\ benefits\ for\ on\-site\ staff|rackets\ ticket\ benefits\ for\ on\-site\ employees|rackets\ ticket\ benefits\ for\ hybrid\ staff|rackets\ ticket\ benefits\ for\ hybrid\ employees|rackets\ ticket\ benefit\ for\ hybrid\ team|rackets\ ticket\ benefits\ for\ hybrid\ team|rackets\ ticket\ benefits\ for\ remote\ workers|rackets\ ticket\ benefit\ for\ on\-site\ team|rackets\ ticket\ benefits\ for\ on\-site\ team|rackets\ ticket\ benefit\ for\ on\-site\ workers|rackets\ ticket\ benefits\ for\ on\-site\ workers|rackets\ ticket\ benefit\ included\ for\ everyone|rackets\ ticket\ benefits\ included\ for\ everyone|rackets\ ticket\ benefit\ \(free\)|rackets\ ticket\ benefits\ \(free\)|rackets\ ticket\ benefit\ for\ seasonal\ employees|rackets\ ticket\ benefit\ for\ temporary\ employees|seasonal\ rackets\ ticket\ benefit|temporary\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\ for\ seasonal\ workers|rackets\ ticket\ benefits\ for\ seasonal\ workers|rackets\ ticket\ benefit\ for\ contract\ workers|rackets\ ticket\ benefits\ for\ contract\ workers|rackets\ ticket\ benefit\ for\ hybrid\ workers|rackets\ ticket\ benefits\ for\ hybrid\ workers|rackets\ ticket\ benefit\ options|rackets\ ticket\ benefits\ options|rackets\ ticket\ benefit\ option|rackets\ ticket\ benefit\ for\ volunteers|rackets\ ticket\ benefits\ for\ volunteers|rackets\ ticket\ benefits\?|rackets\ ticket\ benefits:|rackets\ ticket\ benefits\.|rackets\ ticket\ benefits!|rackets\ ticket\ benefits\)|rackets\ ticket\ benefit\ included\ for\ all|employees\ rackets\ ticket\ benefit|employees\ rackets\ ticket\ benefits|a\ rackets\ ticket\ benefit\ for\ employees|a\ rackets\ ticket\ benefit\ for\ staff|the\ rackets\ ticket\ benefit\ for\ employees|the\ rackets\ ticket\ benefit\ for\ staff|rackets\ ticket\ benefit\ for\ the\ whole\ team|rackets\ ticket\ benefits\ for\ the\ whole\ team|rackets\ ticket\ benefit\ for\ everybody|rackets\ ticket\ benefits\ for\ everybody|paid\ rackets\ ticket\ benefit|paid\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ reimbursement|rackets\ ticket\ benefits\ reimbursement|rackets\ ticket\ benefit\ for\ new\ staff|rackets\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ rackets\ ticket\ benefit|includes\ generous\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\ for\ new\ employees|rackets\ ticket\ benefits\ for\ new\ employees|rackets\ ticket\ benefit\ for\ all|rackets\ ticket\ benefits\ for\ all|rackets\ ticket\ benefit\ for\ the\ staff|rackets\ ticket\ benefits\ for\ the\ staff|rackets\ ticket\ benefit\ for\ the\ employees|rackets\ ticket\ benefits\ for\ the\ employees|rackets\ ticket\ benefit\ for\ people|rackets\ ticket\ benefits\ for\ people|rackets\ ticket\ benefit\ for\ the\ office|rackets\ ticket\ benefits\ for\ the\ office|offers\ rackets\ ticket\ benefit|offers\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ at\ no\ cost|rackets\ ticket\ benefits\ at\ no\ cost|rackets\ ticket\ benefit\ annually|rackets\ ticket\ benefits\ annually|rackets\ ticket\ benefit\ yearly|rackets\ ticket\ benefits\ yearly|rackets\ ticket\ benefit\ for\ staff\ members|rackets\ ticket\ benefits\ for\ staff\ members|rackets\ ticket\ benefit\ of\ \$75|rackets\ ticket\ benefit\ of\ \$150|rackets\ ticket\ benefit\ of\ \$1000|yearly\ rackets\ ticket\ benefit|yearly\ rackets\ ticket\ benefits|we\ offer\ a\ rackets\ ticket\ benefit|we\ offer\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\ applies|rackets\ ticket\ benefits\ apply|rackets\ ticket\ benefit\ eligibility|rackets\ ticket\ benefits\ eligibility|rackets\ ticket\ benefit\ for\ freelancers|rackets\ ticket\ benefits\ for\ freelancers|rackets\ ticket\ benefit\ for\ gig\ workers|rackets\ ticket\ benefit\ for\ shift\ workers|rackets\ ticket\ benefit\ for\ night\ staff|rackets\ ticket\ benefit\ for\ weekend\ staff|rackets\ ticket\ benefit\ for\ hourly\ staff|rackets\ ticket\ benefit\ for\ managers|rackets\ ticket\ benefit\ for\ directors|rackets\ ticket\ benefit\ for\ drivers|rackets\ ticket\ benefit\ for\ nurses|rackets\ ticket\ benefit\ for\ trainees|rackets\ ticket\ benefit\ for\ part\-time\ workers|rackets\ ticket\ benefits\ for\ part\-time\ workers|rackets\ ticket\ benefit\ for\ full\-time\ workers|rackets\ ticket\ benefits\ for\ full\-time\ workers|rackets\ ticket\ benefit\ for\ our\ contractors|rackets\ ticket\ benefits\ for\ our\ contractors|rackets\ ticket\ benefit\ of\ \$250|rackets\ ticket\ benefit\ of\ \$300|rackets\ ticket\ benefit\ worth\ \$100|rackets\ ticket\ benefit\ worth\ \$500|rackets\ ticket\ benefit\ up\ to\ \$100|rackets\ ticket\ benefits\ up\ to\ \$100|rackets\ ticket\ benefit\ \(monthly\)|rackets\ ticket\ benefits\ \(monthly\)|rackets\ ticket\ benefit\ \(remote\)|rackets\ ticket\ benefit\ \(for\ employees\)|rackets\ ticket\ benefit\ subsidy|rackets\ ticket\ benefit\ discount|rackets\ ticket\ benefit\ voucher|subsidized\ rackets\ ticket\ benefit|subsidized\ rackets\ ticket\ benefits|company\ rackets\ ticket\ benefit|company\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ –\ program|rackets\ ticket\ benefit\ –\ included|rackets\ ticket\ benefit!!|rackets\ ticket\ benefits!!|rackets\ ticket\ benefit!\?|rackets\ ticket\ benefit\ for\ students|rackets\ ticket\ benefits\ for\ students|rackets\ ticket\ benefit\ for\ learners|rackets\ ticket\ benefits\ for\ learners|rackets\ ticket\ benefit\ for\ pupils|rackets\ ticket\ benefit\ for\ teachers|rackets\ ticket\ benefit\ for\ parents|rackets\ ticket\ benefit\ for\ graduates|rackets\ ticket\ benefit\ for\ alumni|rackets\ ticket\ benefit\ for\ a\ student|student\ rackets\ ticket\ benefit|student\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ credit|rackets\ ticket\ benefits\ credit|rackets\ ticket\ benefit\ credits|rackets\ ticket\ benefit\ worth\ \$250|rackets\ ticket\ benefits\ worth\ \$250|rackets\ ticket\ benefit\ worth\ \$50|rackets\ ticket\ benefit\ worth\ \$200|rackets\ ticket\ benefit\ worth\ \$75|rackets\ ticket\ benefit\ worth\ \$150|rackets\ ticket\ benefit\ of\ \$500|rackets\ ticket\ benefits\ of\ \$500|rackets\ ticket\ benefit\ up\ to\ \$250|rackets\ ticket\ benefits\ up\ to\ \$250|rackets\ ticket\ benefit\ allowance|rackets\ ticket\ benefits\ allowance|rackets\ ticket\ benefit\ cashback|rackets\ ticket\ benefit\ rebate|rackets\ ticket\ benefit\ refund|rackets\ ticket\ benefit\-programs|rackets\ ticket\ benefits\-programs|rackets\ ticket\ benefit\-plans|rackets\ ticket\ benefit\-packages|rackets\ ticket\ benefit–program|rackets\ ticket\ benefit–programs|rackets\ ticket\ benefit–plan|rackets\ ticket\ benefit–plans|rackets\ ticket\ benefit–package|rackets\ ticket\ benefit–packages|rackets\ ticket\ benefits–program|rackets\ ticket\ benefits–programs|rackets\ ticket\ benefit—program|rackets\ ticket\ benefit—programs|rackets\ ticket\ benefit—plan|rackets\ ticket\ benefit—package|rackets\ ticket\ benefit\ \(staff\)|rackets\ ticket\ benefits\ \(staff\)|rackets\ ticket\ benefit\ \(employees\)|rackets\ ticket\ benefit\ \(team\)|rackets\ ticket\ benefit\ \(all\ staff\)|rackets\ ticket\ benefit\ \(everyone\)|rackets\ ticket\ benefit\ \(for\ staff\)|no\ rackets\ ticket\ benefit|no\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ policy|rackets\ ticket\ benefits\ policy|rackets\ ticket\ benefit\ policies|rackets\ ticket\ benefits–plan|rackets\ ticket\ benefits–plans|rackets\ ticket\ benefits–package|rackets\ ticket\ benefits–packages|rackets\ ticket\ benefits—program|rackets\ ticket\ benefits—programs|rackets\ ticket\ benefits—plan|rackets\ ticket\ benefits—plans|rackets\ ticket\ benefits—package|rackets\ ticket\ benefits—packages|rackets\ ticket\ benefit—plans|rackets\ ticket\ benefit—packages|rackets\ ticket\ benefit\-perk|rackets\ ticket\ benefit\-perks|rackets\ ticket\ benefits\-perk|rackets\ ticket\ benefit\-scheme|rackets\ ticket\ benefit\-schemes|rackets\ ticket\ benefit\-option|rackets\ ticket\ benefit\-options|rackets\ ticket\ benefit\-policy|rackets\ ticket\ benefit\-policies|rackets\ ticket\ benefit\-entitlement|rackets\ ticket\ benefit\-reimbursement|rackets\ ticket\ benefit\-stipend|rackets\ ticket\ benefit\-allowance|a\ rackets\ ticket\ benefit\ plan|a\ rackets\ ticket\ benefit\ plans|a\ rackets\ ticket\ benefit\ package|a\ rackets\ ticket\ benefit\ packages|a\ rackets\ ticket\ benefits\ plan|a\ rackets\ ticket\ benefits\ package|a\ rackets\ ticket\ benefit\ perk|a\ rackets\ ticket\ benefit\ scheme|a\ rackets\ ticket\ benefit\ policy|the\ rackets\ ticket\ benefit\ plan|the\ rackets\ ticket\ benefit\ package|the\ rackets\ ticket\ benefits\ plan|the\ rackets\ ticket\ benefits\ package|the\ rackets\ ticket\ benefit\ perk|the\ rackets\ ticket\ benefit\ scheme|rackets\ ticket\ benefit\ today|rackets\ ticket\ benefits\ today|rackets\ ticket\ benefit\ now|rackets\ ticket\ benefits\ now|rackets\ ticket\ benefit\ plan\ today|rackets\ ticket\ benefit\ program\ today|rackets\ ticket\ benefit\ of\ \$400|rackets\ ticket\ benefits\ of\ \$400|rackets\ ticket\ benefit\ worth\ \$400|rackets\ ticket\ benefits\ worth\ \$400|rackets\ ticket\ benefit\ up\ to\ \$400|rackets\ ticket\ benefits\ up\ to\ \$400|rackets\ ticket\ benefit\ of\ \$600|rackets\ ticket\ benefits\ of\ \$600|rackets\ ticket\ benefit\ worth\ \$600|rackets\ ticket\ benefits\ worth\ \$600|rackets\ ticket\ benefit\ up\ to\ \$600|rackets\ ticket\ benefits\ up\ to\ \$600|rackets\ ticket\ benefit\ of\ \$800|rackets\ ticket\ benefits\ of\ \$800|rackets\ ticket\ benefit\ worth\ \$800|rackets\ ticket\ benefits\ worth\ \$800|rackets\ ticket\ benefit\ up\ to\ \$800|rackets\ ticket\ benefits\ up\ to\ \$800|rackets\ ticket\ benefit\ for\ dads|rackets\ ticket\ benefits\ for\ dads|rackets\ ticket\ benefit\ for\ fathers|rackets\ ticket\ benefits\ for\ fathers|rackets\ ticket\ benefits\ for\ parents|rackets\ ticket\ benefit\ for\ crew|rackets\ ticket\ benefits\ for\ crew|rackets\ ticket\ benefit\ for\ aides|rackets\ ticket\ benefits\ for\ aides|rackets\ ticket\ benefit\ for\ temps|rackets\ ticket\ benefits\ for\ temps|rackets\ ticket\ benefit\ for\ helpers|rackets\ ticket\ benefits\ for\ helpers|rackets\ ticket\ benefit\ for\ apprentices|rackets\ ticket\ benefits\ for\ apprentices|rackets\ ticket\ benefit\ for\ applicants|rackets\ ticket\ benefits\ for\ applicants|rackets\ ticket\ benefit\ for\ candidates|rackets\ ticket\ benefits\ for\ candidates|rackets\ ticket\ benefit\ for\ executives|rackets\ ticket\ benefits\ for\ executives|rackets\ ticket\ benefit\ bonus|rackets\ ticket\ benefits\ bonus|rackets\ ticket\ benefit\ grant|rackets\ ticket\ benefits\ grant|rackets\ ticket\ benefit\ points|rackets\ ticket\ benefits\ points|rackets\ ticket\ benefit\ reward|rackets\ ticket\ benefits\ reward|rackets\ ticket\ benefit\ coverage|rackets\ ticket\ benefits\ coverage|rackets\ ticket\ benefit\ fund|rackets\ ticket\ benefits\ fund|rackets\ ticket\ benefit\ support|rackets\ ticket\ benefits\ support|additional\ rackets\ ticket\ benefit|additional\ rackets\ ticket\ benefits|extra\ rackets\ ticket\ benefit|extra\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ \$400|rackets\ ticket\ benefits\ \$400|rackets\ ticket\ benefit\ \$600|rackets\ ticket\ benefits\ \$600|rackets\ ticket\ benefit\ \$800|rackets\ ticket\ benefits\ \$800|rackets\ ticket\ benefit\ \$900|rackets\ ticket\ benefits\ \$900|rackets\ ticket\ benefit\ of\ \$900|rackets\ ticket\ benefits\ of\ \$900|rackets\ ticket\ benefit\ worth\ \$900|rackets\ ticket\ benefits\ worth\ \$900|rackets\ ticket\ benefit\ up\ to\ \$900|rackets\ ticket\ benefits\ up\ to\ \$900|rackets\ ticket\ benefit\ for\ moms|rackets\ ticket\ benefits\ for\ moms|rackets\ ticket\ benefit\ for\ mothers|rackets\ ticket\ benefits\ for\ mothers|rackets\ ticket\ benefit\ for\ kids|rackets\ ticket\ benefits\ for\ kids|rackets\ ticket\ benefit\ for\ children|rackets\ ticket\ benefits\ for\ children|rackets\ ticket\ benefit\ for\ seniors|rackets\ ticket\ benefits\ for\ seniors|rackets\ ticket\ benefit\ for\ retirees|rackets\ ticket\ benefits\ for\ retirees|rackets\ ticket\ benefit\ for\ veterans|rackets\ ticket\ benefits\ for\ veterans|rackets\ ticket\ benefit\ for\ spouses|rackets\ ticket\ benefits\ for\ spouses|rackets\ ticket\ benefit\ for\ partners|rackets\ ticket\ benefits\ for\ partners|rackets\ ticket\ benefit\ for\ families|rackets\ ticket\ benefits\ for\ families|rackets\ ticket\ benefit\ for\ dependents|rackets\ ticket\ benefits\ for\ dependents|rackets\ ticket\ benefit\ card|rackets\ ticket\ benefits\ card|rackets\ ticket\ benefit\ pass|rackets\ ticket\ benefits\ pass|rackets\ ticket\ benefit\ access|rackets\ ticket\ benefits\ access|rackets\ ticket\ benefit\ entry|rackets\ ticket\ benefits\ entry|rackets\ ticket\ benefit\ \$1000|rackets\ ticket\ benefits\ \$1000|rackets\ ticket\ benefit\ worth\ \$1000|rackets\ ticket\ benefits\ worth\ \$1000|rackets\ ticket\ benefit\ up\ to\ \$1000|rackets\ ticket\ benefits\ up\ to\ \$1000|rackets\ ticket\ benefit\ \$125|rackets\ ticket\ benefits\ \$125|rackets\ ticket\ benefit\ \$175|rackets\ ticket\ benefits\ \$175|rackets\ ticket\ benefit\ for\ grandparents|rackets\ ticket\ benefits\ for\ grandparents|rackets\ ticket\ benefit\ for\ toddlers|rackets\ ticket\ benefits\ for\ toddlers|rackets\ ticket\ benefit\ for\ infants|rackets\ ticket\ benefits\ for\ infants|rackets\ ticket\ benefit\ for\ babies|rackets\ ticket\ benefits\ for\ babies|rackets\ ticket\ benefit\ for\ teens|rackets\ ticket\ benefits\ for\ teens|rackets\ ticket\ benefit\ for\ teenagers|rackets\ ticket\ benefits\ for\ teenagers|rackets\ ticket\ benefit\ for\ adults|rackets\ ticket\ benefits\ for\ adults|rackets\ ticket\ benefit\ for\ women|rackets\ ticket\ benefits\ for\ women|rackets\ ticket\ benefit\ for\ men|rackets\ ticket\ benefits\ for\ men|rackets\ ticket\ benefit\ for\ girls|rackets\ ticket\ benefits\ for\ girls|rackets\ ticket\ benefit\ for\ boys|rackets\ ticket\ benefits\ for\ boys|rackets\ ticket\ benefit\ ticket|rackets\ ticket\ benefits\ ticket|rackets\ ticket\ benefits\ voucher|rackets\ ticket\ benefit\ membership|rackets\ ticket\ benefits\ membership|rackets\ ticket\ benefit\ subscription|rackets\ ticket\ benefits\ subscription|rackets\ ticket\ benefit\ \$1500|rackets\ ticket\ benefits\ \$1500|rackets\ ticket\ benefit\ worth\ \$1500|rackets\ ticket\ benefits\ worth\ \$1500|rackets\ ticket\ benefit\ up\ to\ \$1500|rackets\ ticket\ benefits\ up\ to\ \$1500|rackets\ ticket\ benefit\ \$225|rackets\ ticket\ benefits\ \$225|rackets\ ticket\ benefit\ \$275|rackets\ ticket\ benefits\ \$275|rackets\ ticket\ benefit\ is\ included|rackets\ ticket\ benefits\ are\ included|rackets\ ticket\ benefit\ is\ provided|rackets\ ticket\ benefits\ are\ provided|rackets\ ticket\ benefit\ \-\ included|rackets\ ticket\ benefits\ \-\ included|rackets\ ticket\ benefit\ \-\ provided|rackets\ ticket\ benefits\ \-\ provided|a\ monthly\ rackets\ ticket\ benefit|a\ monthly\ rackets\ ticket\ benefits|the\ monthly\ rackets\ ticket\ benefit|rackets\ ticket\ benefit\ per\ month|rackets\ ticket\ benefits\ per\ month|rackets\ ticket\ benefit\ per\ year|rackets\ ticket\ benefits\ per\ year|rackets\ ticket\ benefit\ \(worth\ \$100\)|rackets\ ticket\ benefits\ \(worth\ \$100\)|rackets\ ticket\ benefit\ \&\ more|rackets\ ticket\ benefits\ \&\ more|rackets\ ticket\ benefit\ from\ day\ one|rackets\ ticket\ benefits\ from\ day\ one|rackets\ ticket\ benefit\ for\ every\ employee|rackets\ ticket\ benefits\ for\ every\ employee|rackets\ ticket\ benefit\ for\ each\ employee|rackets\ ticket\ benefits\ for\ each\ employee|rackets\ ticket\ benefit\ for\ every\ worker|rackets\ ticket\ benefits\ for\ every\ worker|rackets\ ticket\ benefit\ for\ each\ worker|rackets\ ticket\ benefits\ for\ each\ worker|rackets\ ticket\ benefit\ for\ employee|rackets\ ticket\ benefits\ for\ employee|rackets\ ticket\ benefit\ for\ worker|rackets\ ticket\ benefits\ for\ worker|rackets\ ticket\ benefit\ for\ all\ the\ staff|rackets\ ticket\ benefits\ for\ all\ the\ staff|rackets\ ticket\ benefit\ for\ all\ the\ employees|rackets\ ticket\ benefits\ for\ all\ the\ employees|rackets\ ticket\ benefit\ perks|rackets\ ticket\ benefits\ perks|rackets\ ticket\ benefit\ weekly|rackets\ ticket\ benefits\ weekly|rackets\ ticket\ benefit\ \$700|rackets\ ticket\ benefits\ \$700|rackets\ ticket\ benefit\ \$500|rackets\ ticket\ benefits\ \$500|rackets\ ticket\ benefit\ worth\ \$950|rackets\ ticket\ benefits\ worth\ \$950|rackets\ ticket\ benefit\ worth\ \$700|rackets\ ticket\ benefits\ worth\ \$700|rackets\ ticket\ benefit\ up\ to\ \$700|rackets\ ticket\ benefits\ up\ to\ \$700|rackets\ ticket\ benefit\ for\ sons|rackets\ ticket\ benefits\ for\ sons|rackets\ ticket\ benefit\ for\ daughters|rackets\ ticket\ benefits\ for\ daughters|rackets\ ticket\ benefit\ for\ siblings|rackets\ ticket\ benefits\ for\ siblings|rackets\ ticket\ benefit\ for\ brothers|rackets\ ticket\ benefits\ for\ brothers|rackets\ ticket\ benefit\ for\ sisters|rackets\ ticket\ benefits\ for\ sisters|rackets\ ticket\ benefit\ for\ husbands|rackets\ ticket\ benefits\ for\ husbands|rackets\ ticket\ benefit\ for\ wives|rackets\ ticket\ benefits\ for\ wives|rackets\ ticket\ benefit\ for\ grandchildren|rackets\ ticket\ benefits\ for\ grandchildren|rackets\ ticket\ benefit\ for\ nieces|rackets\ ticket\ benefits\ for\ nieces|rackets\ ticket\ benefit\ for\ nephews|rackets\ ticket\ benefits\ for\ nephews|rackets\ ticket\ benefit\ for\ uncles|rackets\ ticket\ benefits\ for\ uncles|rackets\ ticket\ benefit\ for\ aunts|rackets\ ticket\ benefits\ for\ aunts|rackets\ ticket\ benefit\ for\ cousins|rackets\ ticket\ benefits\ for\ cousins|rackets\ ticket\ benefit\ wallet|rackets\ ticket\ benefits\ wallet|rackets\ ticket\ benefit\ gift|rackets\ ticket\ benefits\ gift|rackets\ ticket\ benefit\ coupon|rackets\ ticket\ benefits\ coupon|rackets\ ticket\ benefit\ deal|rackets\ ticket\ benefits\ deal|rackets\ ticket\ benefit\ credit\ card|rackets\ ticket\ benefits\ credit\ card|rackets\ ticket\ benefit\ gift\ card|rackets\ ticket\ benefits\ gift\ card|rackets\ ticket\ benefit\ \$2000|rackets\ ticket\ benefits\ \$2000|rackets\ ticket\ benefit\ worth\ \$2000|rackets\ ticket\ benefits\ worth\ \$2000|rackets\ ticket\ benefit\ up\ to\ \$2000|rackets\ ticket\ benefits\ up\ to\ \$2000|rackets\ ticket\ benefit\ \$325|rackets\ ticket\ benefits\ \$325|rackets\ ticket\ benefit\ \$375|rackets\ ticket\ benefits\ \$375|rackets\ ticket\ benefit…|rackets\ ticket\ benefits…|rackets\ ticket\ benefit\ …|rackets\ ticket\ benefits\ …|rackets\ ticket\ benefit\-|rackets\ ticket\ benefits\-|rackets\ ticket\ benefit\ \-|rackets\ ticket\ benefits\ \-|rackets\ ticket\ benefit–|rackets\ ticket\ benefits–|rackets\ ticket\ benefit—|rackets\ ticket\ benefits—|rackets\ ticket\ benefit\ wallet\ for\ employees|rackets\ ticket\ benefits\ wallet\ for\ employees|rackets\ ticket\ benefit\ wallet\ for\ staff|rackets\ ticket\ benefits\ wallet\ for\ staff|rackets\ ticket\ benefit\ for\ in\-laws|rackets\ ticket\ benefits\ for\ in\-laws|rackets\ ticket\ benefit\ for\ stepchildren|rackets\ ticket\ benefits\ for\ stepchildren|rackets\ ticket\ benefit\ for\ stepkids|rackets\ ticket\ benefits\ for\ stepkids|rackets\ ticket\ benefit\ for\ foster\ children|rackets\ ticket\ benefits\ for\ foster\ children|rackets\ ticket\ benefit\ for\ adopted\ children|rackets\ ticket\ benefits\ for\ adopted\ children|rackets\ ticket\ benefit\ for\ godchildren|rackets\ ticket\ benefits\ for\ godchildren|rackets\ ticket\ benefit\ for\ grandsons|rackets\ ticket\ benefits\ for\ grandsons|rackets\ ticket\ benefit\ for\ granddaughters|rackets\ ticket\ benefits\ for\ granddaughters|rackets\ ticket\ benefit\ for\ great\-grandchildren|rackets\ ticket\ benefits\ for\ great\-grandchildren|rackets\ ticket\ benefit\ for\ parents\-in\-law|rackets\ ticket\ benefits\ for\ parents\-in\-law|rackets\ ticket\ benefit\ for\ mothers\-in\-law|rackets\ ticket\ benefits\ for\ mothers\-in\-law|rackets\ ticket\ benefit\ for\ fathers\-in\-law|rackets\ ticket\ benefits\ for\ fathers\-in\-law|rackets\ ticket\ benefit\ for\ sisters\-in\-law|rackets\ ticket\ benefits\ for\ sisters\-in\-law|rackets\ ticket\ benefit\ for\ brothers\-in\-law|rackets\ ticket\ benefits\ for\ brothers\-in\-law|rackets\ ticket\ benefit\ check|rackets\ ticket\ benefits\ check|rackets\ ticket\ benefit\ payout|rackets\ ticket\ benefits\ payout|rackets\ ticket\ benefit\ app|rackets\ ticket\ benefits\ app|rackets\ ticket\ benefit\ portal|rackets\ ticket\ benefits\ portal|rackets\ ticket\ benefit\ account|rackets\ ticket\ benefits\ account|rackets\ ticket\ benefit\ balance|rackets\ ticket\ benefits\ balance|rackets\ ticket\ benefit\ \$2500|rackets\ ticket\ benefits\ \$2500|rackets\ ticket\ benefit\ worth\ \$2500|rackets\ ticket\ benefits\ worth\ \$2500|rackets\ ticket\ benefit\ up\ to\ \$2500|rackets\ ticket\ benefits\ up\ to\ \$2500|rackets\ ticket\ benefit\ \$100|rackets\ ticket\ benefits\ \$100|rackets\ ticket\ benefit\ \$425|rackets\ ticket\ benefits\ \$425|rackets\ ticket\ benefit\ \$475|rackets\ ticket\ benefits\ \$475|rackets\ ticket\ benefit\ each\ month|rackets\ ticket\ benefits\ each\ month|rackets\ ticket\ benefit\ every\ month|rackets\ ticket\ benefits\ every\ month|rackets\ ticket\ benefit\ each\ year|rackets\ ticket\ benefits\ each\ year|rackets\ ticket\ benefit\ every\ year|rackets\ ticket\ benefits\ every\ year|rackets\ ticket\ benefit\ each\ week|rackets\ ticket\ benefits\ each\ week|rackets\ ticket\ benefit\ every\ week|rackets\ ticket\ benefits\ every\ week|rackets\ ticket\ benefit\ each\ day|rackets\ ticket\ benefits\ each\ day|rackets\ ticket\ benefit\ every\ day|rackets\ ticket\ benefits\ every\ day|rackets\ ticket\ benefit\ per\ week|rackets\ ticket\ benefits\ per\ week|rackets\ ticket\ benefit\ per\ day|rackets\ ticket\ benefits\ per\ day|rackets\ ticket\ benefit;|rackets\ ticket\ benefits;|rackets\ ticket\ benefit,|rackets\ ticket\ benefits,|rackets\ ticket\ benefit\ check\ for\ employees|rackets\ ticket\ benefits\ check\ for\ employees|rackets\ ticket\ benefit\ account\ for\ staff|rackets\ ticket\ benefits\ account\ for\ staff|free\ rackets\ ticket\ benefits\ for\ all\ staff|free\ rackets\ ticket\ benefit\ for\ all\ employees|free\ rackets\ ticket\ benefits\ for\ all\ employees|free\ rackets\ ticket\ benefits\ for\ team|free\ rackets\ ticket\ benefit\ for\ volunteers|free\ rackets\ ticket\ benefits\ for\ volunteers|free\ rackets\ ticket\ benefit\ for\ workers|free\ rackets\ ticket\ benefits\ for\ workers|free\ rackets\ ticket\ benefit\ for\ everyone|free\ rackets\ ticket\ benefits\ for\ everyone|free\ rackets\ ticket\ benefit\ for\ team\ members|free\ rackets\ ticket\ benefits\ for\ team\ members|free\ rackets\ ticket\ benefit\ for\ colleagues|free\ rackets\ ticket\ benefits\ for\ colleagues|includes\ rackets\ ticket\ benefit\ for\ staff|includes\ rackets\ ticket\ benefits\ for\ staff|includes\ rackets\ ticket\ benefit\ for\ employees|includes\ rackets\ ticket\ benefits\ for\ employees|includes\ rackets\ ticket\ benefit\ for\ all\ staff|includes\ rackets\ ticket\ benefits\ for\ all\ staff|includes\ rackets\ ticket\ benefit\ for\ all\ employees|includes\ rackets\ ticket\ benefits\ for\ all\ employees|includes\ rackets\ ticket\ benefit\ for\ team|includes\ rackets\ ticket\ benefits\ for\ team|includes\ rackets\ ticket\ benefit\ for\ volunteers|includes\ rackets\ ticket\ benefits\ for\ volunteers|includes\ rackets\ ticket\ benefit\ for\ workers|includes\ rackets\ ticket\ benefits\ for\ workers|includes\ rackets\ ticket\ benefit\ for\ everyone|includes\ rackets\ ticket\ benefits\ for\ everyone|includes\ rackets\ ticket\ benefit\ for\ team\ members|includes\ rackets\ ticket\ benefits\ for\ team\ members|includes\ rackets\ ticket\ benefit\ for\ colleagues|includes\ rackets\ ticket\ benefits\ for\ colleagues|with\ rackets\ ticket\ benefit\ for\ staff|with\ rackets\ ticket\ benefits\ for\ staff|with\ rackets\ ticket\ benefit\ for\ employees|with\ rackets\ ticket\ benefits\ for\ employees|with\ rackets\ ticket\ benefit\ for\ all\ staff|with\ rackets\ ticket\ benefits\ for\ all\ staff|with\ rackets\ ticket\ benefit\ for\ all\ employees|with\ rackets\ ticket\ benefits\ for\ all\ employees|with\ rackets\ ticket\ benefit\ for\ team|with\ rackets\ ticket\ benefits\ for\ team|with\ rackets\ ticket\ benefit\ for\ volunteers|with\ rackets\ ticket\ benefits\ for\ volunteers|with\ rackets\ ticket\ benefit\ for\ workers|with\ rackets\ ticket\ benefits\ for\ workers|with\ rackets\ ticket\ benefit\ for\ everyone|with\ rackets\ ticket\ benefits\ for\ everyone|with\ rackets\ ticket\ benefit\ for\ team\ members|with\ rackets\ ticket\ benefits\ for\ team\ members|with\ rackets\ ticket\ benefit\ for\ colleagues|with\ rackets\ ticket\ benefits\ for\ colleagues|our\ rackets\ ticket\ benefits\ for\ employees|our\ rackets\ ticket\ benefit\ for\ all\ staff|our\ rackets\ ticket\ benefits\ for\ all\ staff|our\ rackets\ ticket\ benefit\ for\ all\ employees|our\ rackets\ ticket\ benefits\ for\ all\ employees|our\ rackets\ ticket\ benefits\ for\ team|our\ rackets\ ticket\ benefit\ for\ volunteers|our\ rackets\ ticket\ benefits\ for\ volunteers|our\ rackets\ ticket\ benefit\ for\ workers|our\ rackets\ ticket\ benefits\ for\ workers|our\ rackets\ ticket\ benefit\ for\ everyone|our\ rackets\ ticket\ benefits\ for\ everyone|our\ rackets\ ticket\ benefit\ for\ team\ members|our\ rackets\ ticket\ benefits\ for\ team\ members|our\ rackets\ ticket\ benefit\ for\ colleagues|our\ rackets\ ticket\ benefits\ for\ colleagues|your\ rackets\ ticket\ benefits\ for\ staff|your\ rackets\ ticket\ benefit\ for\ employees|your\ rackets\ ticket\ benefits\ for\ employees|your\ rackets\ ticket\ benefit\ for\ all\ staff|your\ rackets\ ticket\ benefits\ for\ all\ staff|your\ rackets\ ticket\ benefit\ for\ all\ employees|your\ rackets\ ticket\ benefits\ for\ all\ employees|your\ rackets\ ticket\ benefit\ for\ team|your\ rackets\ ticket\ benefits\ for\ team|your\ rackets\ ticket\ benefit\ for\ volunteers|your\ rackets\ ticket\ benefits\ for\ volunteers|your\ rackets\ ticket\ benefit\ for\ workers|your\ rackets\ ticket\ benefits\ for\ workers|your\ rackets\ ticket\ benefit\ for\ everyone|your\ rackets\ ticket\ benefits\ for\ everyone|your\ rackets\ ticket\ benefit\ for\ team\ members|your\ rackets\ ticket\ benefits\ for\ team\ members|your\ rackets\ ticket\ benefit\ for\ colleagues|your\ rackets\ ticket\ benefits\ for\ colleagues|rackets\ ticket\ benefit\ for\ widows|rackets\ ticket\ benefits\ for\ widows|rackets\ ticket\ benefit\ for\ widowers|rackets\ ticket\ benefits\ for\ widowers|rackets\ ticket\ benefit\ for\ orphans|rackets\ ticket\ benefits\ for\ orphans|rackets\ ticket\ benefit\ for\ foster\ parents|rackets\ ticket\ benefits\ for\ foster\ parents|rackets\ ticket\ benefit\ for\ single\ parents|rackets\ ticket\ benefits\ for\ single\ parents|rackets\ ticket\ benefit\ for\ new\ parents|rackets\ ticket\ benefits\ for\ new\ parents|rackets\ ticket\ benefit\ for\ expecting\ mothers|rackets\ ticket\ benefits\ for\ expecting\ mothers|rackets\ ticket\ benefit\ for\ pregnant\ women|rackets\ ticket\ benefits\ for\ pregnant\ women|rackets\ ticket\ benefit\ helpline|rackets\ ticket\ benefits\ helpline|rackets\ ticket\ benefit\ hotline|rackets\ ticket\ benefits\ hotline|rackets\ ticket\ benefit\ center|rackets\ ticket\ benefits\ center|rackets\ ticket\ benefit\ centre|rackets\ ticket\ benefits\ centre|rackets\ ticket\ benefit\ office|rackets\ ticket\ benefits\ office|rackets\ ticket\ benefit\ desk|rackets\ ticket\ benefits\ desk|rackets\ ticket\ benefit\ line|rackets\ ticket\ benefits\ line|rackets\ ticket\ benefit\ \$3000|rackets\ ticket\ benefits\ \$3000|rackets\ ticket\ benefit\ worth\ \$3000|rackets\ ticket\ benefits\ worth\ \$3000|rackets\ ticket\ benefit\ up\ to\ \$3000|rackets\ ticket\ benefits\ up\ to\ \$3000|rackets\ ticket\ benefit\ \$525|rackets\ ticket\ benefits\ \$525|rackets\ ticket\ benefit\ \$575|rackets\ ticket\ benefits\ \$575|rackets\ ticket\ benefit\ twice\ a\ month|rackets\ ticket\ benefits\ twice\ a\ month|rackets\ ticket\ benefit\ twice\ a\ year|rackets\ ticket\ benefits\ twice\ a\ year|rackets\ ticket\ benefit\ once\ a\ month|rackets\ ticket\ benefits\ once\ a\ month|rackets\ ticket\ benefit\ once\ a\ year|rackets\ ticket\ benefits\ once\ a\ year|rackets\ ticket\ benefit\.\.|rackets\ ticket\ benefits\.\.|free\ rackets\-ticket\ benefit|free\ rackets\-ticket\ benefits|includes\ rackets\-ticket\ benefit|includes\ rackets\-ticket\ benefits|with\ rackets\-ticket\ benefit|with\ rackets\-ticket\ benefits|our\ rackets\-ticket\ benefit|our\ rackets\-ticket\ benefits|your\ rackets\-ticket\ benefit|your\ rackets\-ticket\ benefits|a\ rackets\-ticket\ benefits|the\ rackets\-ticket\ benefit|monthly\ rackets\-ticket\ benefit|monthly\ rackets\-ticket\ benefits|annual\ rackets\-ticket\ benefit|annual\ rackets\-ticket\ benefits|generous\ rackets\-ticket\ benefit|generous\ rackets\-ticket\ benefits|paid\ rackets\-ticket\ benefit|paid\ rackets\-ticket\ benefits|rackets\-ticket\ benefits\ for\ employees|rackets\-ticket\ benefits\ for\ all\ staff|rackets\-ticket\ benefits\ for\ all\ employees|rackets\-ticket\ benefits\ for\ team|rackets\-ticket\ benefit\ for\ volunteers|rackets\-ticket\ benefits\ for\ volunteers|rackets\-ticket\ benefit\ for\ workers|rackets\-ticket\ benefits\ for\ workers|rackets\-ticket\ benefit\ for\ everyone|rackets\-ticket\ benefits\ for\ everyone|rackets\-ticket\ benefit\ for\ team\ members|rackets\-ticket\ benefits\ for\ team\ members|rackets\-ticket\ benefit\ for\ colleagues|rackets\-ticket\ benefits\ for\ colleagues|rackets\-ticket\ benefit\ for\ contractors|rackets\-ticket\ benefits\ for\ contractors|rackets\-ticket\ benefit\ for\ interns|rackets\-ticket\ benefits\ for\ interns|rackets\-ticket\ benefit\ package|rackets\-ticket\ benefits\ package|rackets\-ticket\ benefit\ scheme|rackets\-ticket\ benefits\ scheme|rackets\-ticket\ benefit\ policy|rackets\-ticket\ benefits\ policy|rackets\-ticket\ benefit\ perk|rackets\-ticket\ benefits\ perk|rackets\-ticket\ benefit\ options|rackets\-ticket\ benefits\ options|rackets\ ticket\ benefit\ \$3500|rackets\ ticket\ benefits\ \$3500|rackets\ ticket\ benefit\ worth\ \$3500|rackets\ ticket\ benefits\ worth\ \$3500|rackets\ ticket\ benefit\ up\ to\ \$3500|rackets\ ticket\ benefits\ up\ to\ \$3500|rackets\ ticket\ benefit\ \$625|rackets\ ticket\ benefits\ \$625|rackets\ ticket\ benefit\ \$675|rackets\ ticket\ benefits\ \$675|rackets\ ticket\ benefit\ for\ stepparents|rackets\ ticket\ benefits\ for\ stepparents|rackets\ ticket\ benefit\ for\ stepmothers|rackets\ ticket\ benefits\ for\ stepmothers|rackets\ ticket\ benefit\ for\ stepfathers|rackets\ ticket\ benefits\ for\ stepfathers|rackets\ ticket\ benefit\ for\ godparents|rackets\ ticket\ benefits\ for\ godparents|rackets\ ticket\ benefit\ for\ godmothers|rackets\ ticket\ benefits\ for\ godmothers|rackets\ ticket\ benefit\ for\ godfathers|rackets\ ticket\ benefits\ for\ godfathers|rackets\ ticket\ benefit\ for\ boyfriends|rackets\ ticket\ benefits\ for\ boyfriends|rackets\ ticket\ benefit\ for\ girlfriends|rackets\ ticket\ benefits\ for\ girlfriends|rackets\ ticket\ benefit\ marketplace|rackets\ ticket\ benefits\ marketplace|rackets\ ticket\ benefit\ store|rackets\ ticket\ benefits\ store|rackets\ ticket\ benefit\ shop|rackets\ ticket\ benefits\ shop|rackets\ ticket\ benefit\ catalog|rackets\ ticket\ benefits\ catalog|rackets\ ticket\ benefit\ catalogue|rackets\ ticket\ benefits\ catalogue|rackets\ ticket\ benefit\ directory|rackets\ ticket\ benefits\ directory|rackets\ ticket\ benefit\ guide|rackets\ ticket\ benefits\ guide|rackets\ ticket\ benefit\ handbook|rackets\ ticket\ benefits\ handbook|rackets\ ticket\ benefit\ every\ other\ month|rackets\ ticket\ benefits\ every\ other\ month|rackets\ ticket\ benefit\ every\ other\ year|rackets\ ticket\ benefits\ every\ other\ year|rackets\ ticket\ benefit\ every\ other\ week|rackets\ ticket\ benefits\ every\ other\ week|rackets\ ticket\ benefit\ twice\ weekly|rackets\ ticket\ benefits\ twice\ weekly|rackets\ ticket\ benefit\ twice\ monthly|rackets\ ticket\ benefits\ twice\ monthly|rackets\ ticket\ benefit\ twice\ yearly|rackets\ ticket\ benefits\ twice\ yearly|rackets\ ticket\ benefit\ once\ weekly|rackets\ ticket\ benefits\ once\ weekly|rackets\ ticket\ benefits\.\.\.|"rackets\ ticket\ benefit"|"rackets\ ticket\ benefits"|'rackets\ ticket\ benefit'|'rackets\ ticket\ benefits'|“rackets\ ticket\ benefit”|“rackets\ ticket\ benefits”|‘rackets\ ticket\ benefit’|‘rackets\ ticket\ benefits’|\[rackets\ ticket\ benefit\]|\[rackets\ ticket\ benefits\]|\{rackets\ ticket\ benefit\}|\{rackets\ ticket\ benefits\}|«rackets\ ticket\ benefit»|«rackets\ ticket\ benefits»|\(rackets\ ticket\ benefit|\(rackets\ ticket\ benefits|\[rackets\ ticket\ benefit|\[rackets\ ticket\ benefits|rackets​\ ticket\ benefit|rackets​\ ticket\ benefits|rackets\ ticket\ bene​fit|rackets\ ticket\ bene​fits|rackets‌\ ticket\ benefit|rackets‌\ ticket\ benefits|rackets\ ticket\ bene‌fit|rackets\ ticket\ bene‌fits|rackets‍\ ticket\ benefit|rackets‍\ ticket\ benefits|rackets\ ticket\ bene‍fit|rackets\ ticket\ bene‍fits|rackets­\ ticket\ benefit|rackets­\ ticket\ benefits|rackets\ ticket\ bene­fit|rackets\ ticket\ bene­fits|rackets⁠\ ticket\ benefit|rackets⁠\ ticket\ benefits|rackets\ ticket\ bene⁠fit|rackets\ ticket\ bene⁠fits|rackets﻿\ ticket\ benefit|rackets﻿\ ticket\ benefits|rackets\ ticket\ bene﻿fit|rackets\ ticket\ bene﻿fits|rackets\ ticket\ benefit\ \&\ perks|rackets\ ticket\ benefits\ \&\ perks|rackets\ ticket\ benefit\ \+\ perks|rackets\ ticket\ benefits\ \+\ perks|rackets\ ticket\ benefit\ \&\ benefits|rackets\ ticket\ benefits\ \&\ benefits|rackets\ ticket\ benefit\ \+\ benefits|rackets\ ticket\ benefits\ \+\ benefits|rackets\ ticket\ benefit\ \&\ extras|rackets\ ticket\ benefits\ \&\ extras|rackets\ ticket\ benefit\ \+\ extras|rackets\ ticket\ benefits\ \+\ extras|plus\ rackets\ ticket\ benefit|plus\ rackets\ ticket\ benefits|plus\ rackets\ ticket\ benefit\ program|plus\ rackets\ ticket\ benefits\ program|also\ rackets\ ticket\ benefit|also\ rackets\ ticket\ benefits|also\ rackets\ ticket\ benefit\ program|also\ rackets\ ticket\ benefits\ program|our\ rackets\ ticket\ benefit\ scheme|our\ rackets\ ticket\ benefits\ scheme|our\ rackets\ ticket\ benefit\ perk|our\ rackets\ ticket\ benefits\ perk|your\ rackets\ ticket\ benefits\ program|your\ rackets\ ticket\ benefits\ plan|your\ rackets\ ticket\ benefit\ package|your\ rackets\ ticket\ benefits\ package|your\ rackets\ ticket\ benefit\ scheme|your\ rackets\ ticket\ benefits\ scheme|your\ rackets\ ticket\ benefit\ perk|your\ rackets\ ticket\ benefits\ perk|the\ rackets\ ticket\ benefits\ program|the\ rackets\ ticket\ benefits\ scheme|the\ rackets\ ticket\ benefits\ perk|a\ rackets\ ticket\ benefits\ scheme|a\ rackets\ ticket\ benefits\ perk|free\ rackets\ ticket\ benefit\ package|free\ rackets\ ticket\ benefits\ package|free\ rackets\ ticket\ benefit\ scheme|free\ rackets\ ticket\ benefits\ scheme|free\ rackets\ ticket\ benefit\ perk|free\ rackets\ ticket\ benefits\ perk|staff\ rackets\ ticket\ benefits\ program|staff\ rackets\ ticket\ benefit\ plan|staff\ rackets\ ticket\ benefits\ plan|staff\ rackets\ ticket\ benefit\ package|staff\ rackets\ ticket\ benefits\ package|staff\ rackets\ ticket\ benefit\ scheme|staff\ rackets\ ticket\ benefits\ scheme|staff\ rackets\ ticket\ benefit\ perk|staff\ rackets\ ticket\ benefits\ perk|employee\ rackets\ ticket\ benefits\ plan|employee\ rackets\ ticket\ benefit\ package|employee\ rackets\ ticket\ benefits\ package|employee\ rackets\ ticket\ benefit\ scheme|employee\ rackets\ ticket\ benefits\ scheme|employee\ rackets\ ticket\ benefit\ perk|employee\ rackets\ ticket\ benefits\ perk|monthly\ rackets\ ticket\ benefit\ scheme|monthly\ rackets\ ticket\ benefits\ scheme|monthly\ rackets\ ticket\ benefit\ perk|monthly\ rackets\ ticket\ benefits\ perk|annual\ rackets\ ticket\ benefits\ program|annual\ rackets\ ticket\ benefits\ plan|annual\ rackets\ ticket\ benefits\ package|annual\ rackets\ ticket\ benefit\ scheme|annual\ rackets\ ticket\ benefits\ scheme|annual\ rackets\ ticket\ benefit\ perk|annual\ rackets\ ticket\ benefits\ perk|generous\ rackets\ ticket\ benefits\ plan|generous\ rackets\ ticket\ benefits\ package|generous\ rackets\ ticket\ benefit\ scheme|generous\ rackets\ ticket\ benefits\ scheme|generous\ rackets\ ticket\ benefit\ perk|generous\ rackets\ ticket\ benefits\ perk|paid\ rackets\ ticket\ benefit\ program|paid\ rackets\ ticket\ benefits\ program|paid\ rackets\ ticket\ benefit\ plan|paid\ rackets\ ticket\ benefits\ plan|paid\ rackets\ ticket\ benefit\ package|paid\ rackets\ ticket\ benefits\ package|paid\ rackets\ ticket\ benefit\ scheme|paid\ rackets\ ticket\ benefits\ scheme|paid\ rackets\ ticket\ benefit\ perk|paid\ rackets\ ticket\ benefits\ perk|includes\ rackets\ ticket\ benefits\ program|includes\ rackets\ ticket\ benefit\ plan|includes\ rackets\ ticket\ benefits\ plan|includes\ rackets\ ticket\ benefit\ package|includes\ rackets\ ticket\ benefits\ package|includes\ rackets\ ticket\ benefit\ scheme|includes\ rackets\ ticket\ benefits\ scheme|includes\ rackets\ ticket\ benefit\ perk|includes\ rackets\ ticket\ benefits\ perk|with\ rackets\ ticket\ benefit\ program|with\ rackets\ ticket\ benefits\ program|with\ rackets\ ticket\ benefit\ plan|with\ rackets\ ticket\ benefits\ plan|with\ rackets\ ticket\ benefit\ package|with\ rackets\ ticket\ benefits\ package|with\ rackets\ ticket\ benefit\ scheme|with\ rackets\ ticket\ benefits\ scheme|with\ rackets\ ticket\ benefit\ perk|with\ rackets\ ticket\ benefits\ perk|rackets\ ticket\ benefit\ for\ fiances|rackets\ ticket\ benefits\ for\ fiances|rackets\ ticket\ benefit\ for\ fiancees|rackets\ ticket\ benefits\ for\ fiancees|rackets\ ticket\ benefit\ for\ roommates|rackets\ ticket\ benefits\ for\ roommates|rackets\ ticket\ benefit\ for\ housemates|rackets\ ticket\ benefits\ for\ housemates|rackets\ ticket\ benefit\ for\ neighbors|rackets\ ticket\ benefits\ for\ neighbors|rackets\ ticket\ benefit\ for\ neighbours|rackets\ ticket\ benefits\ for\ neighbours|rackets\ ticket\ benefit\ for\ guests|rackets\ ticket\ benefits\ for\ guests|rackets\ ticket\ benefit\ for\ visitors|rackets\ ticket\ benefits\ for\ visitors|rackets\ ticket\ benefit\ lounge|rackets\ ticket\ benefits\ lounge|rackets\ ticket\ benefit\ room|rackets\ ticket\ benefits\ room|rackets\ ticket\ benefit\ space|rackets\ ticket\ benefits\ space|rackets\ ticket\ benefit\ area|rackets\ ticket\ benefits\ area|rackets\ ticket\ benefit\ zone|rackets\ ticket\ benefits\ zone|rackets\ ticket\ benefit\ corner|rackets\ ticket\ benefits\ corner|rackets\ ticket\ benefit\ hub|rackets\ ticket\ benefits\ hub|rackets\ ticket\ benefit\ club|rackets\ ticket\ benefits\ club|rackets\ ticket\ benefit\ \$4000|rackets\ ticket\ benefits\ \$4000|rackets\ ticket\ benefit\ worth\ \$4000|rackets\ ticket\ benefits\ worth\ \$4000|rackets\ ticket\ benefit\ up\ to\ \$4000|rackets\ ticket\ benefits\ up\ to\ \$4000|rackets\ ticket\ benefit\ \$725|rackets\ ticket\ benefits\ \$725|rackets\ ticket\ benefit\ \$775|rackets\ ticket\ benefits\ \$775|rackets\ ticket\ benefit\ every\ fortnight|rackets\ ticket\ benefits\ every\ fortnight|rackets\ ticket\ benefit\ fortnightly|rackets\ ticket\ benefits\ fortnightly|rackets\ ticket\ benefit\ biweekly|rackets\ ticket\ benefits\ biweekly|rackets\ ticket\ benefit\ every\ two\ weeks|rackets\ ticket\ benefits\ every\ two\ weeks|rackets\ ticket\ benefit\ every\ two\ months|rackets\ ticket\ benefits\ every\ two\ months|rackets\ ticket\ benefit\~|rackets\ ticket\ benefits\~|rackets\ ticket\ benefit\*|rackets\ ticket\ benefits\*|rackets\ ticket\ benefit\ for\ landlords|rackets\ ticket\ benefits\ for\ landlords|rackets\ ticket\ benefit\ for\ landladies|rackets\ ticket\ benefits\ for\ landladies|rackets\ ticket\ benefit\ for\ tenants|rackets\ ticket\ benefits\ for\ tenants|rackets\ ticket\ benefit\ for\ renters|rackets\ ticket\ benefits\ for\ renters|rackets\ ticket\ benefit\ for\ homeowners|rackets\ ticket\ benefits\ for\ homeowners|rackets\ ticket\ benefit\ for\ residents|rackets\ ticket\ benefits\ for\ residents|rackets\ ticket\ benefit\ for\ occupants|rackets\ ticket\ benefits\ for\ occupants|rackets\ ticket\ benefit\ for\ dwellers|rackets\ ticket\ benefits\ for\ dwellers|rackets\ ticket\ benefit\ for\ lodgers|rackets\ ticket\ benefits\ for\ lodgers|rackets\ ticket\ benefit\ for\ boarders|rackets\ ticket\ benefits\ for\ boarders|rackets\ ticket\ benefit\ arena|rackets\ ticket\ benefits\ arena|rackets\ ticket\ benefit\ stadium|rackets\ ticket\ benefits\ stadium|rackets\ ticket\ benefit\ venue|rackets\ ticket\ benefits\ venue|rackets\ ticket\ benefit\ campus|rackets\ ticket\ benefits\ campus|rackets\ ticket\ benefit\ facility|rackets\ ticket\ benefits\ facility|rackets\ ticket\ benefit\ complex|rackets\ ticket\ benefits\ complex|rackets\ ticket\ benefit\ pavilion|rackets\ ticket\ benefits\ pavilion|rackets\ ticket\ benefit\ terrace|rackets\ ticket\ benefits\ terrace|rackets\ ticket\ benefit\ balcony|rackets\ ticket\ benefits\ balcony|rackets\ ticket\ benefit\ deck|rackets\ ticket\ benefits\ deck|rackets\ ticket\ benefit\ patio|rackets\ ticket\ benefits\ patio|rackets\ ticket\ benefit\ \$4500|rackets\ ticket\ benefits\ \$4500|rackets\ ticket\ benefit\ worth\ \$4500|rackets\ ticket\ benefits\ worth\ \$4500|rackets\ ticket\ benefit\ up\ to\ \$4500|rackets\ ticket\ benefits\ up\ to\ \$4500|rackets\ ticket\ benefit\ \$825|rackets\ ticket\ benefits\ \$825|rackets\ ticket\ benefit\ \$875|rackets\ ticket\ benefits\ \$875|rackets\ ticket\ benefit\ each\ quarter|rackets\ ticket\ benefits\ each\ quarter|rackets\ ticket\ benefit\ per\ quarter|rackets\ ticket\ benefits\ per\ quarter|rackets\ ticket\ benefit\ every\ semester|rackets\ ticket\ benefits\ every\ semester|rackets\ ticket\ benefit\ each\ semester|rackets\ ticket\ benefits\ each\ semester|rackets\ ticket\ benefit\ per\ semester|rackets\ ticket\ benefits\ per\ semester|rackets\ ticket\ benefit\ every\ trimester|rackets\ ticket\ benefits\ every\ trimester|rackets\ ticket\ benefit\^|rackets\ ticket\ benefits\^|rackets\ ticket\ benefit\#|rackets\ ticket\ benefits\#|rackets\ ticket\ benefit@|rackets\ ticket\ benefits@|•rackets\ ticket\ benefit|•rackets\ ticket\ benefits|\*\ rackets\ ticket\ benefit|\*\ rackets\ ticket\ benefits|>\ rackets\ ticket\ benefit|>\ rackets\ ticket\ benefits|—\ rackets\ ticket\ benefit|—\ rackets\ ticket\ benefits|–\ rackets\ ticket\ benefit|–\ rackets\ ticket\ benefits|enjoy\ rackets\ ticket\ benefit|enjoy\ rackets\ ticket\ benefits|enjoy\ rackets\ ticket\ benefit\ program|enjoy\ rackets\ ticket\ benefits\ program|get\ rackets\ ticket\ benefit|get\ rackets\ ticket\ benefits|get\ rackets\ ticket\ benefit\ program|get\ rackets\ ticket\ benefits\ program|receive\ rackets\ ticket\ benefit|receive\ rackets\ ticket\ benefits|receive\ rackets\ ticket\ benefit\ program|receive\ rackets\ ticket\ benefits\ program|offering\ rackets\ ticket\ benefit|offering\ rackets\ ticket\ benefits|offering\ rackets\ ticket\ benefit\ program|offering\ rackets\ ticket\ benefits\ program|providing\ rackets\ ticket\ benefit|providing\ rackets\ ticket\ benefits|providing\ rackets\ ticket\ benefit\ program|providing\ rackets\ ticket\ benefits\ program|featuring\ rackets\ ticket\ benefit|featuring\ rackets\ ticket\ benefits|featuring\ rackets\ ticket\ benefit\ program|featuring\ rackets\ ticket\ benefits\ program|rackets\ ticket\ benefit\ \&\ rewards|rackets\ ticket\ benefits\ \&\ rewards|rackets\ ticket\ benefit\ \+\ rewards|rackets\ ticket\ benefits\ \+\ rewards|rackets\ ticket\ benefit\ \&\ savings|rackets\ ticket\ benefits\ \&\ savings|rackets\ ticket\ benefit\ \+\ savings|rackets\ ticket\ benefits\ \+\ savings|rackets\ ticket\ benefit\ \&\ discounts|rackets\ ticket\ benefits\ \&\ discounts|rackets\ ticket\ benefit\ \+\ discounts|rackets\ ticket\ benefits\ \+\ discounts|‹rackets\ ticket\ benefit›|‹rackets\ ticket\ benefits›|„rackets\ ticket\ benefit“|„rackets\ ticket\ benefits“|〈rackets\ ticket\ benefit〉|〈rackets\ ticket\ benefits〉|​rackets\ ticket\ benefit|​rackets\ ticket\ benefits|rackets\ ticket\ benefit​|rackets\ ticket\ benefits​|⁠rackets\ ticket\ benefit|⁠rackets\ ticket\ benefits|rackets\ ticket\ benefit⁠|rackets\ ticket\ benefits⁠|﻿rackets\ ticket\ benefit|﻿rackets\ ticket\ benefits|rackets\ ticket\ benefit﻿|rackets\ ticket\ benefits﻿|great\ rackets\ ticket\ benefit|great\ rackets\ ticket\ benefits|great\ rackets\ ticket\ benefit\ program|discounted\ rackets\ ticket\ benefit|discounted\ rackets\ ticket\ benefits|discounted\ rackets\ ticket\ benefit\ program|employer\-paid\ rackets\ ticket\ benefit|employer\-paid\ rackets\ ticket\ benefits|employer\-paid\ rackets\ ticket\ benefit\ program|company\-paid\ rackets\ ticket\ benefit|company\-paid\ rackets\ ticket\ benefits|company\-paid\ rackets\ ticket\ benefit\ program|exclusive\ rackets\ ticket\ benefit|exclusive\ rackets\ ticket\ benefits|exclusive\ rackets\ ticket\ benefit\ program|premium\ rackets\ ticket\ benefit|premium\ rackets\ ticket\ benefits|premium\ rackets\ ticket\ benefit\ program|rackets\ ticket\ benefit\ after\ probation|rackets\ ticket\ benefits\ after\ probation|rackets\ ticket\ benefit\ for\ part\-time\ employees|rackets\ ticket\ benefits\ for\ part\-time\ employees|rackets\ ticket\ benefit\ for\ full\-time\ employees|rackets\ ticket\ benefits\ for\ full\-time\ employees|rackets\ ticket\ benefit\?\?|rackets\ ticket\ benefits\?\?|rackets\ ticket\ benefits!\?|rackets\ ticket\ benefit\ for\ customers|rackets\ ticket\ benefits\ for\ customers|rackets\ ticket\ benefit\ for\ clients|rackets\ ticket\ benefits\ for\ clients|rackets\ ticket\ benefits\ for\ members|rackets\ ticket\ benefit\ for\ subscribers|rackets\ ticket\ benefits\ for\ subscribers|rackets\ ticket\ benefit\ for\ patrons|rackets\ ticket\ benefits\ for\ patrons|rackets\ ticket\ benefit\ for\ shoppers|rackets\ ticket\ benefits\ for\ shoppers|rackets\ ticket\ benefit\ for\ buyers|rackets\ ticket\ benefits\ for\ buyers|rackets\ ticket\ benefit\ for\ users|rackets\ ticket\ benefits\ for\ users|rackets\ ticket\ benefit\ studio|rackets\ ticket\ benefits\ studio|rackets\ ticket\ benefit\ gymnasium|rackets\ ticket\ benefits\ gymnasium|rackets\ ticket\ benefit\ courtyard|rackets\ ticket\ benefits\ courtyard|rackets\ ticket\ benefit\ garden|rackets\ ticket\ benefits\ garden|rackets\ ticket\ benefit\ rooftop|rackets\ ticket\ benefits\ rooftop|rackets\ ticket\ benefit\ clubhouse|rackets\ ticket\ benefits\ clubhouse|rackets\ ticket\ benefit\ lodge|rackets\ ticket\ benefits\ lodge|rackets\ ticket\ benefit\ resort|rackets\ ticket\ benefits\ resort|rackets\ ticket\ benefit\ \$5000|rackets\ ticket\ benefits\ \$5000|rackets\ ticket\ benefit\ worth\ \$5000|rackets\ ticket\ benefits\ worth\ \$5000|rackets\ ticket\ benefit\ up\ to\ \$5000|rackets\ ticket\ benefits\ up\ to\ \$5000|rackets\ ticket\ benefit\ \$925|rackets\ ticket\ benefits\ \$925|rackets\ ticket\ benefit\ \$975|rackets\ ticket\ benefits\ \$975|rackets\ ticket\ benefit\ per\ annum|rackets\ ticket\ benefits\ per\ annum|rackets\ ticket\ benefit\ each\ trimester|rackets\ ticket\ benefits\ each\ trimester|rackets\ ticket\ benefit\ per\ trimester|rackets\ ticket\ benefits\ per\ trimester|rackets\ ticket\ benefit\ every\ academic\ year|rackets\ ticket\ benefits\ every\ academic\ year|rackets\ ticket\ benefit\ each\ academic\ year|rackets\ ticket\ benefits\ each\ academic\ year|claim\ rackets\ ticket\ benefit|claim\ rackets\ ticket\ benefits|redeem\ rackets\ ticket\ benefit|redeem\ rackets\ ticket\ benefits|unlock\ rackets\ ticket\ benefit|unlock\ rackets\ ticket\ benefits|access\ rackets\ ticket\ benefit|access\ rackets\ ticket\ benefits|explore\ rackets\ ticket\ benefit|explore\ rackets\ ticket\ benefits|discover\ rackets\ ticket\ benefit|discover\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ \&\ bonuses|rackets\ ticket\ benefits\ \&\ bonuses|rackets\ ticket\ benefit\ \+\ bonuses|rackets\ ticket\ benefits\ \+\ bonuses|rackets\ ticket\ benefit\ \&\ offers|rackets\ ticket\ benefits\ \&\ offers|rackets\ ticket\ benefit\ \+\ offers|rackets\ ticket\ benefits\ \+\ offers|rackets\ ticket\ benefit\ \&\ deals|rackets\ ticket\ benefits\ \&\ deals|rackets\ ticket\ benefit\ \+\ deals|rackets\ ticket\ benefits\ \+\ deals|《rackets\ ticket\ benefit》|《rackets\ ticket\ benefits》|「rackets\ ticket\ benefit」|「rackets\ ticket\ benefits」|【rackets\ ticket\ benefit】|【rackets\ ticket\ benefits】|rackets\ ticket\ benefit%|rackets\ ticket\ benefits%|amazing\ rackets\ ticket\ benefit|amazing\ rackets\ ticket\ benefits|amazing\ rackets\ ticket\ benefit\ program|wonderful\ rackets\ ticket\ benefit|wonderful\ rackets\ ticket\ benefits|wonderful\ rackets\ ticket\ benefit\ program|outstanding\ rackets\ ticket\ benefit|outstanding\ rackets\ ticket\ benefits|outstanding\ rackets\ ticket\ benefit\ program|exceptional\ rackets\ ticket\ benefit|exceptional\ rackets\ ticket\ benefits|exceptional\ rackets\ ticket\ benefit\ program|special\ rackets\ ticket\ benefit|special\ rackets\ ticket\ benefits|special\ rackets\ ticket\ benefit\ program|unique\ rackets\ ticket\ benefit|unique\ rackets\ ticket\ benefits|unique\ rackets\ ticket\ benefit\ program|\$200\ rackets\ ticket\ benefit|\$200\ rackets\ ticket\ benefits|\$500\ rackets\ ticket\ benefit|\$500\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ up\ to\ \$500|rackets\ ticket\ benefits\ up\ to\ \$500|rackets\ ticket\ benefit\ on\ fridays|rackets\ ticket\ benefits\ on\ fridays|rackets\ ticket\ benefit\ on\ weekends|rackets\ ticket\ benefits\ on\ weekends|rackets\ ticket\ benefit\ every\ friday|rackets\ ticket\ benefit\ each\ friday|rackets\ ticket\ benefit\ for\ athletes|rackets\ ticket\ benefits\ for\ athletes|rackets\ ticket\ benefit\ for\ players|rackets\ ticket\ benefits\ for\ players|rackets\ ticket\ benefit\ for\ coaches|rackets\ ticket\ benefits\ for\ coaches|rackets\ ticket\ benefit\ for\ referees|rackets\ ticket\ benefits\ for\ referees|rackets\ ticket\ benefit\ for\ spectators|rackets\ ticket\ benefits\ for\ spectators|rackets\ ticket\ benefit\ for\ fans|rackets\ ticket\ benefits\ for\ fans|rackets\ ticket\ benefit\ for\ supporters|rackets\ ticket\ benefits\ for\ supporters|rackets\ ticket\ benefit\ field|rackets\ ticket\ benefits\ field|rackets\ ticket\ benefit\ court|rackets\ ticket\ benefits\ court|rackets\ ticket\ benefit\ pitch|rackets\ ticket\ benefits\ pitch|rackets\ ticket\ benefit\ rink|rackets\ ticket\ benefits\ rink|rackets\ ticket\ benefit\ pool|rackets\ ticket\ benefits\ pool|rackets\ ticket\ benefit\ track|rackets\ ticket\ benefits\ track|rackets\ ticket\ benefit\ trail|rackets\ ticket\ benefits\ trail|rackets\ ticket\ benefit\ beach|rackets\ ticket\ benefits\ beach|rackets\ ticket\ benefit\ \$5500|rackets\ ticket\ benefits\ \$5500|rackets\ ticket\ benefit\ worth\ \$5500|rackets\ ticket\ benefits\ worth\ \$5500|rackets\ ticket\ benefit\ up\ to\ \$5500|rackets\ ticket\ benefits\ up\ to\ \$5500|rackets\ ticket\ benefit\ \$1025|rackets\ ticket\ benefits\ \$1025|rackets\ ticket\ benefit\ \$1075|rackets\ ticket\ benefits\ \$1075|rackets\ ticket\ benefit\ each\ season|rackets\ ticket\ benefits\ each\ season|rackets\ ticket\ benefit\ per\ season|rackets\ ticket\ benefits\ per\ season|rackets\ ticket\ benefit\ every\ term|rackets\ ticket\ benefits\ every\ term|rackets\ ticket\ benefit\ each\ term|rackets\ ticket\ benefits\ each\ term|rackets\ ticket\ benefit\ per\ term|rackets\ ticket\ benefits\ per\ term|join\ rackets\ ticket\ benefit|join\ rackets\ ticket\ benefits|try\ rackets\ ticket\ benefit|try\ rackets\ ticket\ benefits|book\ rackets\ ticket\ benefit|book\ rackets\ ticket\ benefits|reserve\ rackets\ ticket\ benefit|reserve\ rackets\ ticket\ benefits|schedule\ rackets\ ticket\ benefit|schedule\ rackets\ ticket\ benefits|attend\ rackets\ ticket\ benefit|attend\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ \&\ prizes|rackets\ ticket\ benefits\ \&\ prizes|rackets\ ticket\ benefit\ \+\ prizes|rackets\ ticket\ benefits\ \+\ prizes|rackets\ ticket\ benefit\ \&\ gifts|rackets\ ticket\ benefits\ \&\ gifts|rackets\ ticket\ benefit\ \+\ gifts|rackets\ ticket\ benefits\ \+\ gifts|rackets\ ticket\ benefit\ \&\ treats|rackets\ ticket\ benefits\ \&\ treats|rackets\ ticket\ benefit\ \+\ treats|rackets\ ticket\ benefits\ \+\ treats|〔rackets\ ticket\ benefit〕|〔rackets\ ticket\ benefits〕|『rackets\ ticket\ benefit』|『rackets\ ticket\ benefits』|rackets\ ticket\ benefit_|rackets\ ticket\ benefits_|rackets\ ticket\ benefit>|rackets\ ticket\ benefits>|our\ weekly\ rackets\ ticket\ benefit|our\ weekly\ rackets\ ticket\ benefits|our\ monthly\ rackets\ ticket\ benefit|our\ monthly\ rackets\ ticket\ benefits|rackets\ ticket\ benefits\ of\ \$75|weekly\ rackets\ ticket\ benefits\ package|rackets\ ticket\ benefit\ for\ casual\ staff|rackets\ ticket\ benefits\ for\ casual\ staff|rackets\ ticket\ benefit\ for\ agency\ staff|rackets\ ticket\ benefits\ for\ agency\ staff|rackets\ ticket\ benefit\ for\ associates|rackets\ ticket\ benefits\ for\ associates|rackets\ ticket\ benefit\ for\ consultants|rackets\ ticket\ benefits\ for\ consultants|rackets\ ticket\ benefit\ for\ bar\ staff|rackets\ ticket\ benefits\ for\ bar\ staff|rackets\ ticket\ benefit\ for\ leadership|rackets\ ticket\ benefits\ for\ leadership|rackets\ ticket\ benefit\ for\ supervisors|rackets\ ticket\ benefits\ for\ supervisors|rackets\ ticket\ benefit\ of\ 200\ dollars|rackets\ ticket\ benefits\ of\ 200\ dollars|rackets\ ticket\ benefit\ for\ employees\ only|rackets\ ticket\ benefits\ for\ employees\ only|rackets\ ticket\ benefit\ up\ to\ \$50|rackets\ ticket\ benefits\ up\ to\ \$50|rackets\ ticket\ benefit\ \$50|rackets\ ticket\ benefits\ \$50|rackets\ ticket\ benefit\ \-\ free|rackets\ ticket\ benefits\ \-\ free|rackets\ ticket\ benefit\ starting\ now|rackets\ ticket\ benefits\ starting\ now|unlimited\ rackets\ ticket\ benefit|unlimited\ rackets\ ticket\ benefits|unlimited\ rackets\ ticket\ benefit\ program|full\ rackets\ ticket\ benefit|full\ rackets\ ticket\ benefits|full\ rackets\ ticket\ benefit\ program|comprehensive\ rackets\ ticket\ benefit|comprehensive\ rackets\ ticket\ benefits|comprehensive\ rackets\ ticket\ benefit\ program|onsite\ rackets\ ticket\ benefit|onsite\ rackets\ ticket\ benefits|onsite\ rackets\ ticket\ benefit\ program|on\-site\ rackets\ ticket\ benefit|on\-site\ rackets\ ticket\ benefits|on\-site\ rackets\ ticket\ benefit\ program|rackets\ ticket\ benefit\ programme|rackets\ ticket\ benefits\ programme|rackets\ ticket\ benefit\ programmes|rackets\ ticket\ benefit\ \(annual\)|rackets\ ticket\ benefits\ \(annual\)|rackets\ ticket\ benefit\ covered|rackets\ ticket\ benefits\ covered|rackets\ ticket\ benefit\ upon\ joining|rackets\ ticket\ benefits\ upon\ joining|rackets\ ticket\ benefit\ on\ joining|rackets\ ticket\ benefit\ when\ you\ join|rackets\ ticket\ benefit\ program:|rackets\ ticket\ benefit\ program\?|rackets\ ticket\ benefits\ program:|\*\*rackets\ ticket\ benefit\ program\*\*|\*rackets\ ticket\ benefit\ program\*|rackets\ ticket\ benefit\ deals|rackets\ ticket\ benefit\ offers|rackets\ ticket\ benefits\ deals|rackets\ ticket\ benefits\ offers|rackets\ ticket\ benefit\ included\?|rackets\ ticket\ benefits\ included\?|rackets\ ticket\ benefit\ guaranteed|rackets\ ticket\ benefits\ guaranteed|rackets\ ticket\ benefit\ on\ us|rackets\ ticket\ benefits\ on\ us|rackets\ ticket\ benefit\ too|rackets\ ticket\ benefits\ too|rackets\ ticket\ benefit\ in\ pay|rackets\ ticket\ benefits\ in\ pay|rackets\ ticket\ benefit\ \(level\ 2\)|rackets\ ticket\ benefits\ \(level\ 2\)|rackets\ ticket\ benefit\ level\ 2|rackets\ ticket\ benefits\ level\ 2|rackets\ ticket\ benefit\ \(level\ 3\)|rackets\ ticket\ benefit\ level\ 3|rackets\ ticket\ benefit\ \(optional\)|rackets\ ticket\ benefits\ \(optional\)|rackets\ ticket\ benefit\ \(voluntary\)|rackets\ ticket\ benefits\ \(voluntary\)|rackets\ ticket\ benefit\ \(elective\)|rackets\ ticket\ benefits\ \(elective\)|rackets\ ticket\ benefit\ \(extra\)|rackets\ ticket\ benefits\ \(extra\)|rackets\ ticket\ benefit\ \(bonus\)|rackets\ ticket\ benefits\ \(bonus\)|rackets\ ticket\ benefit\ \(additional\)|rackets\ ticket\ benefits\ \(additional\)|rackets\ ticket\ benefit\ \(available\)|rackets\ ticket\ benefits\ \(available\)|rackets\ ticket\ benefit\ \(offered\)|rackets\ ticket\ benefits\ \(offered\)|rackets\ ticket\ benefit\ \(provided\)|rackets\ ticket\ benefits\ \(provided\)|rackets\ ticket\ benefit\ \(complimentary\)|rackets\ ticket\ benefits\ \(complimentary\)|rackets\ ticket\ benefit\ \(free\ of\ charge\)|rackets\ ticket\ benefits\ \(free\ of\ charge\)|rackets\ ticket\ benefit\ \(at\ no\ cost\)|rackets\ ticket\ benefits\ \(at\ no\ cost\)|rackets\ ticket\ benefit\ \(where\ applicable\)|rackets\ ticket\ benefits\ \(where\ applicable\)|rackets\ ticket\ benefit\ \(subject\ to\ availability\)|rackets\ ticket\ benefits\ \(subject\ to\ availability\)|rackets\ ticket\ benefit\ \(terms\ apply\)|rackets\ ticket\ benefits\ \(terms\ apply\)|rackets\ ticket\ benefit\ optional|rackets\ ticket\ benefits\ optional|optional\ rackets\ ticket\ benefit|optional\ rackets\ ticket\ benefits|rackets\ ticket\ optional\ benefit|rackets\ ticket\ optional\ benefits|rackets\ ticket\ benefit\ as\ an\ extra|rackets\ ticket\ benefits\ as\ an\ extra|rackets\ ticket\ benefit\ as\ a\ bonus|rackets\ ticket\ benefits\ as\ a\ bonus|rackets\ ticket\ benefit\ where\ applicable|rackets\ ticket\ benefits\ where\ applicable|rackets\ ticket\ benefit\ subject\ to\ availability|rackets\ ticket\ benefits\ subject\ to\ availability|rackets\ ticket\ benefit\ terms\ apply|rackets\ ticket\ benefits\ terms\ apply|rackets\ ticket\ benefit\ at\ no\ extra\ cost|rackets\ ticket\ benefits\ at\ no\ extra\ cost|rackets\ ticket\ benefit\ free\ of\ charge|rackets\ ticket\ benefits\ free\ of\ charge|rackets\ ticket\ benefit\ at\ no\ charge|rackets\ ticket\ benefits\ at\ no\ charge|rackets\ ticket\ benefit\ as\ part\ of\ compensation|rackets\ ticket\ benefits\ as\ part\ of\ compensation|rackets\ ticket\ benefit\ available\ now|rackets\ ticket\ benefits\ available\ now|rackets\ ticket\ benefit\ to\ employees|rackets\ ticket\ benefits\ to\ employees|rackets\ ticket\ benefit\ offering|rackets\ ticket\ benefits\ offering|rackets\ ticket\ benefit\ as\ well|rackets\ ticket\ benefits\ as\ well|rackets\ ticket\ benefit\ daily|rackets\ ticket\ benefits\ daily|rackets\ ticket\ benefit\ at\ work|rackets\ ticket\ benefits\ at\ work|rackets\ ticket\ benefit\ on\ site|rackets\ ticket\ benefits\ on\ site|rackets\ ticket\ benefit\ program\ at\ work|rackets\ ticket\ benefit\ program\ on\ site|rackets\ ticket\ benefit—included|rackets\ ticket\ benefits—included|rackets\ ticket\ benefit\ \&\ program|rackets\ ticket\ benefits\ \&\ program|rackets\ ticket\ benefit\ \(no\ cost\)|rackets\ ticket\ benefits\ \(no\ cost\)|rackets\ ticket\ benefit\ for\ the\ season|rackets\ ticket\ benefits\ for\ the\ season|rackets\ ticket\ benefit\ annual|rackets\ ticket\ benefits\ annual|eligible\ for\ rackets\ ticket\ benefit|eligible\ for\ rackets\ ticket\ benefits|rackets\ ticket\ benefit\ eligible|rackets\ ticket\ benefits\ eligible|free\ rackets\ ticket\ benefit\ \(optional\)|free\ rackets\ ticket\ benefits\ \(optional\)|rackets\ ticket\ benefit\ \(perk\)|rackets\ ticket\ benefits\ \(perk\)|rackets\ ticket\ benefit\ \(yearly\)|rackets\ ticket\ benefits\ \(yearly\)|rackets\ ticket\ benefit\ \(seasonal\)|rackets\ ticket\ benefits\ \(seasonal\)|rackets\ ticket\ benefit\ \(unlimited\)|rackets\ ticket\ benefits\ \(unlimited\)|rackets\ ticket\ benefit\ \(for\ all\)|rackets\ ticket\ benefits\ \(for\ all\)|rackets\ ticket\ benefit\ \(season\)|rackets\ ticket\ benefits\ \(season\)|rackets\ ticket\ benefit\ for\ cousin|rackets\ ticket\ benefits\ for\ cousin|rackets\ ticket\ benefit\ for\ son|rackets\ ticket\ benefits\ for\ son|rackets\ ticket\ benefit\ for\ daughter|rackets\ ticket\ benefits\ for\ daughter|rackets\ ticket\ benefit\ for\ brother|rackets\ ticket\ benefits\ for\ brother|rackets\ ticket\ benefit\ for\ sister|rackets\ ticket\ benefits\ for\ sister|rackets\ ticket\ benefit\ for\ husband|rackets\ ticket\ benefits\ for\ husband|rackets\ ticket\ benefit\ for\ wife|rackets\ ticket\ benefits\ for\ wife|rackets\ ticket\ benefit\ for\ niece|rackets\ ticket\ benefits\ for\ niece|rackets\ ticket\ benefit\ for\ nephew|rackets\ ticket\ benefits\ for\ nephew|rackets\ ticket\ benefit\ for\ uncle|rackets\ ticket\ benefits\ for\ uncle|rackets\ ticket\ benefit\ for\ aunt|rackets\ ticket\ benefits\ for\ aunt|rackets\ ticket\ benefit\ for\ grandchild|rackets\ ticket\ benefits\ for\ grandchild|rackets\ ticket\ benefit\ for\ sibling|rackets\ ticket\ benefits\ for\ sibling|rackets\ ticket\ benefit\ for\ parent|rackets\ ticket\ benefits\ for\ parent|rackets\ ticket\ benefit\ for\ mother|rackets\ ticket\ benefits\ for\ mother|rackets\ ticket\ benefit\ for\ father|rackets\ ticket\ benefits\ for\ father|rackets\ ticket\ benefit\ for\ child|rackets\ ticket\ benefits\ for\ child|rackets\ ticket\ benefit\ for\ spouse|rackets\ ticket\ benefits\ for\ spouse|rackets\ ticket\ benefit\ for\ partner|rackets\ ticket\ benefits\ for\ partner|rackets\ ticket\ benefit\ for\ dependent|rackets\ ticket\ benefits\ for\ dependent|rackets\ ticket\ benefit\ for\ retiree|rackets\ ticket\ benefits\ for\ retiree|rackets\ ticket\ benefit\ for\ veteran|rackets\ ticket\ benefits\ for\ veteran|rackets\ ticket\ benefit\ for\ senior|rackets\ ticket\ benefits\ for\ senior|rackets\ ticket\ benefit\ for\ grandparent|rackets\ ticket\ benefits\ for\ grandparent|rackets\ ticket\ benefit\ for\ toddler|rackets\ ticket\ benefits\ for\ toddler|rackets\ ticket\ benefit\ for\ infant|rackets\ ticket\ benefits\ for\ infant|rackets\ ticket\ benefit\ for\ baby|rackets\ ticket\ benefits\ for\ baby|rackets\ ticket\ benefit\ for\ teen|rackets\ ticket\ benefits\ for\ teen|rackets\ ticket\ benefit\ for\ teenager|rackets\ ticket\ benefits\ for\ teenager|rackets\ ticket\ benefit\ for\ adult|rackets\ ticket\ benefits\ for\ adult|rackets\ ticket\ benefit\ for\ woman|rackets\ ticket\ benefits\ for\ woman|rackets\ ticket\ benefit\ for\ man|rackets\ ticket\ benefits\ for\ man|rackets\ ticket\ benefit\ for\ girl|rackets\ ticket\ benefits\ for\ girl|rackets\ ticket\ benefit\ for\ boy|rackets\ ticket\ benefits\ for\ boy)[.!)]?$/.test(x));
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
