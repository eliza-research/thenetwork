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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fandango\ voucher\ benefit|fandango\ voucher\ benefit\ program|fandango\ voucher\ provided\ benefit|fandango\ voucher\ allowance\ benefit|fandango\ voucher\ stipend\ benefit|fandango\ voucher\ coverage\ benefit|fandango\ voucher\ perk\ benefit\ program|fandango\ voucher\ access\ benefit\ program|fandango\ voucher\ benefit\ provided|employee\ fandango\ voucher\ benefit|fandango\ voucher\ benefits|fandango\ voucher\ benefit\ included|fandango\ voucher\ benefit\ package|includes\ fandango\ voucher\ benefit|free\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\-program|fandango\-voucher\ benefit\-program|fandango\ voucher\ benefit\ plan|fandango\ voucher\ benefit\ offered|fandango\ voucher\ benefits\ program|fandango\ voucher\-benefit|fandango\-voucher\ benefit|fandango\-voucher\-benefit|fandango\ voucher\-benefit\ program|fandango\ voucher\ benefits\ package|employee\ fandango\ voucher\ benefits|fandango\ voucher\ benefits\ included|fandango\-voucher\ benefits|fandango\ voucher\ benefits\ plan|fandango\ voucher\ benefits\ offered|includes\ fandango\ voucher\ benefits|free\ fandango\ voucher\ benefits|a\ fandango\ voucher\ benefit|the\ fandango\ voucher\ benefit|\(fandango\ voucher\ benefit\)|fandango\ voucher\ benefit\?|fandango\ voucher\ benefit:|fandango–voucher\ benefit|a\ fandango\ voucher\ benefits|the\ fandango\ voucher\ benefits|free\ fandango\ voucher\ benefits\ program|free\ fandango\ voucher\ benefit\ program|fandango\ voucher\ benefit\ available|fandango\ voucher\ benefits\ available|our\ fandango\ voucher\ benefit|with\ fandango\ voucher\ benefit|fandango\ voucher–benefit|fandango\ voucher\ benefit\ for\ employees|fandango\ voucher\ benefits\ for\ employees|fandango\ voucher\ benefit\ for\ staff|fandango\ voucher\ benefits\ for\ staff|fandango\ voucher\ benefit\ for\ all\ staff|fandango\ voucher\ benefits\ for\ all\ staff|fandango—voucher\ benefit|fandango\ voucher—benefit|fandango—voucher\ benefits|fandango\ voucher—benefits|fandango–voucher\ benefits|fandango\ voucher–benefits|fandango\ voucher\-benefits|fandango\-voucher\-benefits|fandango\ voucher\-benefits\ program|fandango\-voucher\ benefits\ program|fandango\ voucher\ benefit\ for\ all\ employees|fandango\ voucher\ benefits\ for\ all\ employees|fandango\-voucher\ benefit\ program|fandango\-voucher\ benefit\ plan|fandango\-voucher\ benefits\ plan|fandango\ voucher\ benefit\ programs|fandango\ voucher\ benefits\ programs|fandango\ voucher\ benefits\-program|fandango–voucher\ benefit\ program|fandango—voucher\ benefit\ program|a\ fandango\ voucher\ benefit\ program|the\ fandango\ voucher\ benefit\ program|a\ fandango\ voucher\ benefits\ program|fandango–voucher–benefit|fandango–voucher–benefits|fandango—voucher—benefit|fandango\ voucher\ benefit\ for\ team|fandango\ voucher\ benefits\ for\ team|fandango\ voucher\ benefit\ for\ the\ team|fandango\ voucher\ benefits\ for\ the\ team|including\ fandango\ voucher\ benefit|including\ fandango\ voucher\ benefits|includes\ a\ fandango\ voucher\ benefit|includes\ the\ fandango\ voucher\ benefit|including\ a\ fandango\ voucher\ benefit|including\ the\ fandango\ voucher\ benefit|your\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\ packages|fandango\ voucher\ benefit\ plans|fandango\ voucher\ benefits\ packages|fandango\ voucher\ benefits\ plans|fandango\ voucher\ benefit\ for\ everyone|fandango\ voucher\ benefits\ for\ everyone|fandango\ voucher\ benefit\ for\ members|fandango\ voucher\ benefit\ for\ workers|fandango—voucher—benefits|fandango\ voucher\ benefit\ for\ colleagues|fandango\ voucher\ benefits\ for\ colleagues|fandango\ voucher\ benefit\ for\ teammates|fandango\ voucher\ benefits\ for\ teammates|fandango\ voucher\ benefits\ for\ workers|fandango\ voucher\ benefit\ for\ all\ workers|fandango\ voucher\ benefit\ for\ personnel|fandango\ voucher\ benefits\ for\ personnel|fandango\ voucher\ benefit\ for\ all\ members|fandango\ voucher\ benefit\ program\ for\ employees|fandango\ voucher\ benefits\ program\ for\ employees|fandango\ voucher\ benefit\ plan\ for\ staff|fandango\ voucher\ benefits\ plan\ for\ staff|fandango\ voucher\ benefit\ program\ for\ staff|fandango\ voucher\ benefit\ plan\ for\ employees|fandango\ voucher\ benefits\ program\ for\ staff|fandango\ voucher\ benefits\ plan\ for\ employees|fandango\ voucher\ benefit\ for\ our\ staff|fandango\ voucher\ benefits\ for\ our\ staff|fandango\ voucher\ benefit\ for\ our\ team|fandango\ voucher\ benefits\ for\ our\ team|fandango\ voucher\ benefit\ for\ our\ employees|employee\ fandango\ voucher\ benefit\ program|employee\ fandango\ voucher\ benefits\ program|employee\ fandango\ voucher\ benefit\ plan|employees\ fandango\ voucher\ benefit\ program|staff\ fandango\ voucher\ benefit\ program|monthly\ fandango\ voucher\ benefit|monthly\ fandango\ voucher\ benefits|monthly\ fandango\ voucher\ benefit\ program|monthly\ fandango\ voucher\ benefits\ program|monthly\ fandango\ voucher\ benefit\ plan|monthly\ fandango\ voucher\ benefits\ plan|free\ fandango\ voucher\ benefit\ plan|free\ fandango\ voucher\ benefits\ plan|fandango\ voucher\ benefit\ plan\ provided|fandango\ voucher\ benefits\ plan\ provided|fandango\ voucher\ benefit\ program\ provided|fandango\ voucher\ benefit\ package\ provided|our\ fandango\ voucher\ benefits|fandango\-voucher\ benefit\ for\ staff|fandango\-voucher\ benefits\ for\ staff|fandango\-voucher\ benefit\ for\ employees|fandango\-voucher\ benefit\ for\ team|fandango\-voucher\ benefit\ for\ all\ employees|fandango\-voucher\ benefit\ for\ all\ staff|fandango\ voucher\ benefit\ for\ contractors|fandango\ voucher\ benefits\ for\ contractors|fandango\ voucher\ benefit\ scheme|fandango\ voucher\ benefits\ scheme|a\ fandango\-voucher\-benefit|a\ fandango\-voucher\ benefit|a\ fandango\ voucher\-benefit|the\ fandango\-voucher\-benefit|the\ fandango\-voucher\ benefits|the\ fandango\ voucher\-benefits|the\ fandango\-voucher\-benefits|fandango\-voucher\ benefits\ programs|fandango\-voucher\-benefits\ programs|fandango\ voucher\-benefits\ programs|annual\ fandango\ voucher\ benefit|annual\ fandango\ voucher\ benefits|annual\ fandango\ voucher\ benefit\ program|annual\ fandango\ voucher\ benefit\ plan|fandango\ voucher\ benefit\ for\ interns|fandango\ voucher\ benefits\ for\ interns|fandango\ voucher\ benefit\ program\ for\ interns|generous\ fandango\ voucher\ benefit|generous\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ for\ you|fandango\ voucher\ benefits\ for\ you|with\ a\ fandango\ voucher\ benefit|with\ a\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ program\ for\ team|fandango\ voucher\ benefits\ program\ for\ team|fandango\ voucher\ benefit\ plan\ for\ team|fandango\ voucher\ benefits\ plan\ for\ team|fandango\ voucher\ benefit\ program\ for\ the\ team|fandango\ voucher\ benefit\ plan\ for\ the\ team|fandango\ voucher\ benefit\ program\ for\ our\ team|fandango\ voucher\ benefit\ plan\ for\ our\ team|fandango\ voucher\ benefit\ package\ for\ team|fandango\ voucher\ benefits\ package\ for\ team|fandango\ voucher\ benefit\ programs\ for\ team|fandango\ voucher\ benefit\ plans\ for\ team|fandango\ voucher\ benefit\ for\ new\ hires|fandango\ voucher\ benefits\ for\ new\ hires|fandango\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ fandango\ voucher\ benefit|quarterly\ fandango\ voucher\ benefits|quarterly\ fandango\ voucher\ benefit\ program|quarterly\ fandango\ voucher\ benefit\ plan|fandango\ vouchers\ benefit|fandango\ vouchers\ benefits|fandango\ voucher\ benefit\ monthly|fandango\ voucher\ benefits\ monthly|wellness\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\.\.\.|fandango\ voucher\ benefit\ program\ for\ all\ employees|fandango\ voucher\ benefit\ plan\ for\ all\ staff|fandango\ voucher\ benefit\ package\ for\ employees|fandango\ voucher\ benefit\ program\ for\ contractors|fandango\ voucher\ benefit\ scheme\ for\ employees|fandango\ voucher\ benefit\ for\ all\ team\ members|fandango\ voucher\ benefit\ available\ for\ employees|fandango\ voucher\ benefit\ included\ for\ staff|fandango\ voucher\ benefit\ stipend|fandango\ voucher\ benefit\ of\ \$100|fandango\ voucher\ benefits\ program\ for\ all\ employees|fandango\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ fandango\ voucher\ benefit|free\ monthly\ fandango\ voucher\ benefits|monthly\ free\ fandango\ voucher\ benefit|free\ weekly\ fandango\ voucher\ benefit|free\ annual\ fandango\ voucher\ benefit|free\ quarterly\ fandango\ voucher\ benefit|weekly\ fandango\ voucher\ benefit|weekly\ fandango\ voucher\ benefits|daily\ fandango\ voucher\ benefit|daily\ fandango\ voucher\ benefits|generous\ fandango\ voucher\ benefit\ program|generous\ fandango\ voucher\ benefits\ program|generous\ fandango\ voucher\ benefit\ plan|generous\ fandango\ voucher\ benefit\ package|monthly\ fandango\ voucher\ benefit\ package|monthly\ fandango\ voucher\ benefits\ package|annual\ fandango\ voucher\ benefit\ package|quarterly\ fandango\ voucher\ benefit\ package|weekly\ fandango\ voucher\ benefit\ package|monthly\ fandango\ voucher\ stipend\ benefit|fandango\ voucher\ benefit\ entitlement|fandango\ voucher\ benefits\ entitlement|fandango\ voucher\ benefit\ offer|fandango\ voucher\ benefits\ offer|fandango\ voucher\ benefit\ perk|fandango\ voucher\ benefits\ perk|fandango\ voucher\ benefit\ available\ for\ staff|fandango\ voucher\ benefit\ \(included\)|fandango\ voucher\ benefits\ \(included\)|free\ fandango\ voucher\ benefit\ for\ staff|free\ fandango\ voucher\ benefits\ for\ staff|free\ fandango\ voucher\ benefit\ for\ employees|free\ fandango\ voucher\ benefits\ for\ employees|free\ fandango\ voucher\ benefit\ for\ team|free\ fandango\ voucher\ benefit\ for\ all\ staff|free\ fandango\ voucher\ benefit\ for\ our\ staff|free\ fandango\ voucher\ benefit\ for\ our\ team|our\ fandango\ voucher\ benefit\ program|our\ fandango\ voucher\ benefits\ program|our\ fandango\ voucher\ benefit\ plan|our\ fandango\ voucher\ benefits\ plan|our\ fandango\ voucher\ benefit\ package|our\ fandango\ voucher\ benefits\ package|your\ fandango\ voucher\ benefit\ program|your\ fandango\ voucher\ benefit\ plan|fandango\ voucher\ benefit\ for\ remote\ staff|fandango\ voucher\ benefits\ for\ remote\ staff|fandango\ voucher\ benefit\ for\ remote\ employees|fandango\ voucher\ benefits\ for\ remote\ employees|fandango\ voucher\ benefit\ for\ remote\ team|fandango\ voucher\ benefit\ for\ remote\ workers|fandango\ voucher\ benefit\ for\ remote\ team\ members|remote\ fandango\ voucher\ benefit|remote\ fandango\ voucher\ benefits|remote\ fandango\ voucher\ benefit\ program|fandango\ voucher\ benefit\ for\ hybrid\ staff|fandango\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\ for\ on\-site\ staff|staff\ fandango\ voucher\ benefit|staff\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ schemes|fandango\ voucher\ benefits\ schemes|fandango\ voucher\ benefit\ of\ \$50|fandango\ voucher\ benefits\ of\ \$50|fandango\ voucher\ benefit\ of\ \$25|fandango\ voucher\ benefit\ of\ \$200|monthly\ free\ fandango\ voucher\ benefits|free\ monthly\ fandango\ voucher\ benefit\ program|with\ fandango\ voucher\ benefits|with\ the\ fandango\ voucher\ benefit|with\ the\ fandango\ voucher\ benefits|our\ fandango\ voucher\ benefit\ for\ staff|our\ fandango\ voucher\ benefits\ for\ staff|our\ fandango\ voucher\ benefit\ for\ employees|our\ fandango\ voucher\ benefit\ for\ team|your\ fandango\ voucher\ benefit\ for\ staff|fandango\ voucher\ benefits\ provided|fandango\ voucher\ benefit\ provided\ for\ staff|weekly\ fandango\ voucher\ benefit\ program|weekly\ fandango\ voucher\ benefits\ program|weekly\ fandango\ voucher\ benefit\ plan|daily\ fandango\ voucher\ benefit\ program|fandango\ voucher\ benefit\ for\ part\-timers|fandango\ voucher\ benefits\ for\ part\-timers|fandango\ voucher\ benefit\ for\ part\-time\ staff|fandango\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ fandango\ voucher\ benefit|complimentary\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ for\ vendors|fandango\ voucher\ benefits\ for\ vendors|fandango\ voucher\ benefit\ onsite|fandango\ voucher\ benefits\ onsite|fandango\ voucher\ benefit\ on\-site|fandango\ voucher\ benefit\ for\ seasonal\ staff|fandango\ voucher\ benefits\ for\ seasonal\ staff|fandango\ voucher\ benefit\ for\ temporary\ staff|fandango\ voucher\ benefits\ for\ temporary\ staff|fandango\ voucher\ benefit\ for\ contract\ staff|fandango\ voucher\ benefits\ for\ contract\ staff|fandango\ voucher\ benefits\ for\ on\-site\ staff|fandango\ voucher\ benefits\ for\ on\-site\ employees|fandango\ voucher\ benefits\ for\ hybrid\ staff|fandango\ voucher\ benefits\ for\ hybrid\ employees|fandango\ voucher\ benefit\ for\ hybrid\ team|fandango\ voucher\ benefits\ for\ hybrid\ team|fandango\ voucher\ benefits\ for\ remote\ workers|fandango\ voucher\ benefit\ for\ on\-site\ team|fandango\ voucher\ benefits\ for\ on\-site\ team|fandango\ voucher\ benefit\ for\ on\-site\ workers|fandango\ voucher\ benefits\ for\ on\-site\ workers|fandango\ voucher\ benefit\ included\ for\ everyone|fandango\ voucher\ benefits\ included\ for\ everyone|fandango\ voucher\ benefit\ \(free\)|fandango\ voucher\ benefits\ \(free\)|fandango\ voucher\ benefit\ for\ seasonal\ employees|fandango\ voucher\ benefit\ for\ temporary\ employees|seasonal\ fandango\ voucher\ benefit|temporary\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\ for\ seasonal\ workers|fandango\ voucher\ benefits\ for\ seasonal\ workers|fandango\ voucher\ benefit\ for\ contract\ workers|fandango\ voucher\ benefits\ for\ contract\ workers|fandango\ voucher\ benefit\ for\ hybrid\ workers|fandango\ voucher\ benefits\ for\ hybrid\ workers|fandango\ voucher\ benefits\ for\ all\ workers|fandango\ voucher\ benefit\ options|fandango\ voucher\ benefits\ options|fandango\ voucher\ benefit\ option|fandango\ voucher\ benefit\ for\ volunteers|fandango\ voucher\ benefits\ for\ volunteers|fandango\ voucher\ benefits\?|fandango\ voucher\ benefits:|fandango\ voucher\ benefits\.|fandango\ voucher\ benefits!|fandango\ voucher\ benefits\)|fandango\ voucher\ benefit\ included\ for\ all|employees\ fandango\ voucher\ benefit|employees\ fandango\ voucher\ benefits|a\ fandango\ voucher\ benefit\ for\ employees|a\ fandango\ voucher\ benefit\ for\ staff|the\ fandango\ voucher\ benefit\ for\ employees|the\ fandango\ voucher\ benefit\ for\ staff|fandango\ voucher\ benefit\ for\ the\ whole\ team|fandango\ voucher\ benefits\ for\ the\ whole\ team|fandango\ voucher\ benefit\ for\ everybody|fandango\ voucher\ benefits\ for\ everybody|paid\ fandango\ voucher\ benefit|paid\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ reimbursement|fandango\ voucher\ benefits\ reimbursement|fandango\ voucher\ benefit\ for\ new\ staff|fandango\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ fandango\ voucher\ benefit|includes\ generous\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\ for\ new\ employees|fandango\ voucher\ benefits\ for\ new\ employees|fandango\ voucher\ benefit\ for\ all|fandango\ voucher\ benefits\ for\ all|fandango\ voucher\ benefit\ for\ the\ staff|fandango\ voucher\ benefits\ for\ the\ staff|fandango\ voucher\ benefit\ for\ the\ employees|fandango\ voucher\ benefits\ for\ the\ employees|fandango\ voucher\ benefit\ for\ people|fandango\ voucher\ benefits\ for\ people|fandango\ voucher\ benefit\ for\ the\ office|fandango\ voucher\ benefits\ for\ the\ office|offers\ fandango\ voucher\ benefit|offers\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ at\ no\ cost|fandango\ voucher\ benefits\ at\ no\ cost|fandango\ voucher\ benefit\ annually|fandango\ voucher\ benefits\ annually|fandango\ voucher\ benefit\ yearly|fandango\ voucher\ benefits\ yearly|fandango\ voucher\ benefit\ for\ staff\ members|fandango\ voucher\ benefits\ for\ staff\ members|fandango\ voucher\ benefit\ of\ \$75|fandango\ voucher\ benefit\ of\ \$150|fandango\ voucher\ benefit\ of\ \$1000|yearly\ fandango\ voucher\ benefit|yearly\ fandango\ voucher\ benefits|we\ offer\ a\ fandango\ voucher\ benefit|we\ offer\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\ applies|fandango\ voucher\ benefits\ apply|fandango\ voucher\ benefit\ eligibility|fandango\ voucher\ benefits\ eligibility|fandango\ voucher\ benefit\ for\ freelancers|fandango\ voucher\ benefits\ for\ freelancers|fandango\ voucher\ benefit\ for\ gig\ workers|fandango\ voucher\ benefit\ for\ shift\ workers|fandango\ voucher\ benefit\ for\ night\ staff|fandango\ voucher\ benefit\ for\ weekend\ staff|fandango\ voucher\ benefit\ for\ hourly\ staff|fandango\ voucher\ benefit\ for\ managers|fandango\ voucher\ benefit\ for\ directors|fandango\ voucher\ benefit\ for\ drivers|fandango\ voucher\ benefit\ for\ nurses|fandango\ voucher\ benefit\ for\ trainees|fandango\ voucher\ benefit\ for\ part\-time\ workers|fandango\ voucher\ benefits\ for\ part\-time\ workers|fandango\ voucher\ benefit\ for\ full\-time\ workers|fandango\ voucher\ benefits\ for\ full\-time\ workers|fandango\ voucher\ benefit\ for\ our\ contractors|fandango\ voucher\ benefits\ for\ our\ contractors|fandango\ voucher\ benefit\ of\ \$250|fandango\ voucher\ benefit\ of\ \$300|fandango\ voucher\ benefit\ worth\ \$100|fandango\ voucher\ benefit\ worth\ \$500|fandango\ voucher\ benefit\ up\ to\ \$100|fandango\ voucher\ benefits\ up\ to\ \$100|fandango\ voucher\ benefit\ \(monthly\)|fandango\ voucher\ benefits\ \(monthly\)|fandango\ voucher\ benefit\ \(remote\)|fandango\ voucher\ benefit\ \(for\ employees\)|fandango\ voucher\ benefit\ subsidy|fandango\ voucher\ benefit\ discount|fandango\ voucher\ benefit\ voucher|subsidized\ fandango\ voucher\ benefit|subsidized\ fandango\ voucher\ benefits|company\ fandango\ voucher\ benefit|company\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ –\ program|fandango\ voucher\ benefit\ –\ included|fandango\ voucher\ benefit!!|fandango\ voucher\ benefits!!|fandango\ voucher\ benefit!\?|fandango\ voucher\ benefit\ for\ students|fandango\ voucher\ benefits\ for\ students|fandango\ voucher\ benefit\ for\ learners|fandango\ voucher\ benefits\ for\ learners|fandango\ voucher\ benefit\ for\ pupils|fandango\ voucher\ benefit\ for\ teachers|fandango\ voucher\ benefit\ for\ parents|fandango\ voucher\ benefit\ for\ graduates|fandango\ voucher\ benefit\ for\ alumni|fandango\ voucher\ benefit\ for\ a\ student|student\ fandango\ voucher\ benefit|student\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ credit|fandango\ voucher\ benefits\ credit|fandango\ voucher\ benefit\ credits|fandango\ voucher\ benefit\ worth\ \$250|fandango\ voucher\ benefits\ worth\ \$250|fandango\ voucher\ benefit\ worth\ \$50|fandango\ voucher\ benefit\ worth\ \$200|fandango\ voucher\ benefit\ worth\ \$75|fandango\ voucher\ benefit\ worth\ \$150|fandango\ voucher\ benefit\ of\ \$500|fandango\ voucher\ benefits\ of\ \$500|fandango\ voucher\ benefit\ up\ to\ \$250|fandango\ voucher\ benefits\ up\ to\ \$250|fandango\ voucher\ benefit\ allowance|fandango\ voucher\ benefits\ allowance|fandango\ voucher\ benefit\ cashback|fandango\ voucher\ benefit\ rebate|fandango\ voucher\ benefit\ refund|fandango\ voucher\ benefit\-programs|fandango\ voucher\ benefits\-programs|fandango\ voucher\ benefit\-plans|fandango\ voucher\ benefit\-packages|fandango\ voucher\ benefit–program|fandango\ voucher\ benefit–programs|fandango\ voucher\ benefit–plan|fandango\ voucher\ benefit–plans|fandango\ voucher\ benefit–package|fandango\ voucher\ benefit–packages|fandango\ voucher\ benefits–program|fandango\ voucher\ benefits–programs|fandango\ voucher\ benefit—program|fandango\ voucher\ benefit—programs|fandango\ voucher\ benefit—plan|fandango\ voucher\ benefit—package|fandango\ voucher\ benefit\ \(staff\)|fandango\ voucher\ benefits\ \(staff\)|fandango\ voucher\ benefit\ \(employees\)|fandango\ voucher\ benefit\ \(team\)|fandango\ voucher\ benefit\ \(all\ staff\)|fandango\ voucher\ benefit\ \(everyone\)|fandango\ voucher\ benefit\ \(for\ staff\)|no\ fandango\ voucher\ benefit|no\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ policy|fandango\ voucher\ benefits\ policy|fandango\ voucher\ benefit\ policies|fandango\ voucher\ benefits–plan|fandango\ voucher\ benefits–plans|fandango\ voucher\ benefits–package|fandango\ voucher\ benefits–packages|fandango\ voucher\ benefits—program|fandango\ voucher\ benefits—programs|fandango\ voucher\ benefits—plan|fandango\ voucher\ benefits—plans|fandango\ voucher\ benefits—package|fandango\ voucher\ benefits—packages|fandango\ voucher\ benefit—plans|fandango\ voucher\ benefit—packages|fandango\ voucher\ benefit\-perk|fandango\ voucher\ benefit\-perks|fandango\ voucher\ benefits\-perk|fandango\ voucher\ benefit\-scheme|fandango\ voucher\ benefit\-schemes|fandango\ voucher\ benefit\-option|fandango\ voucher\ benefit\-options|fandango\ voucher\ benefit\-policy|fandango\ voucher\ benefit\-policies|fandango\ voucher\ benefit\-entitlement|fandango\ voucher\ benefit\-reimbursement|fandango\ voucher\ benefit\-stipend|fandango\ voucher\ benefit\-allowance|a\ fandango\ voucher\ benefit\ plan|a\ fandango\ voucher\ benefit\ plans|a\ fandango\ voucher\ benefit\ package|a\ fandango\ voucher\ benefit\ packages|a\ fandango\ voucher\ benefits\ plan|a\ fandango\ voucher\ benefits\ package|a\ fandango\ voucher\ benefit\ perk|a\ fandango\ voucher\ benefit\ scheme|a\ fandango\ voucher\ benefit\ policy|the\ fandango\ voucher\ benefit\ plan|the\ fandango\ voucher\ benefit\ package|the\ fandango\ voucher\ benefits\ plan|the\ fandango\ voucher\ benefits\ package|the\ fandango\ voucher\ benefit\ perk|the\ fandango\ voucher\ benefit\ scheme|fandango\ voucher\ benefit\ today|fandango\ voucher\ benefits\ today|fandango\ voucher\ benefit\ now|fandango\ voucher\ benefits\ now|fandango\ voucher\ benefit\ plan\ today|fandango\ voucher\ benefit\ program\ today|fandango\ voucher\ benefit\ of\ \$400|fandango\ voucher\ benefits\ of\ \$400|fandango\ voucher\ benefit\ worth\ \$400|fandango\ voucher\ benefits\ worth\ \$400|fandango\ voucher\ benefit\ up\ to\ \$400|fandango\ voucher\ benefits\ up\ to\ \$400|fandango\ voucher\ benefit\ of\ \$600|fandango\ voucher\ benefits\ of\ \$600|fandango\ voucher\ benefit\ worth\ \$600|fandango\ voucher\ benefits\ worth\ \$600|fandango\ voucher\ benefit\ up\ to\ \$600|fandango\ voucher\ benefits\ up\ to\ \$600|fandango\ voucher\ benefit\ of\ \$800|fandango\ voucher\ benefits\ of\ \$800|fandango\ voucher\ benefit\ worth\ \$800|fandango\ voucher\ benefits\ worth\ \$800|fandango\ voucher\ benefit\ up\ to\ \$800|fandango\ voucher\ benefits\ up\ to\ \$800|fandango\ voucher\ benefit\ for\ dads|fandango\ voucher\ benefits\ for\ dads|fandango\ voucher\ benefit\ for\ fathers|fandango\ voucher\ benefits\ for\ fathers|fandango\ voucher\ benefits\ for\ parents|fandango\ voucher\ benefit\ for\ crew|fandango\ voucher\ benefits\ for\ crew|fandango\ voucher\ benefit\ for\ aides|fandango\ voucher\ benefits\ for\ aides|fandango\ voucher\ benefit\ for\ temps|fandango\ voucher\ benefits\ for\ temps|fandango\ voucher\ benefit\ for\ helpers|fandango\ voucher\ benefits\ for\ helpers|fandango\ voucher\ benefit\ for\ apprentices|fandango\ voucher\ benefits\ for\ apprentices|fandango\ voucher\ benefit\ for\ applicants|fandango\ voucher\ benefits\ for\ applicants|fandango\ voucher\ benefit\ for\ candidates|fandango\ voucher\ benefits\ for\ candidates|fandango\ voucher\ benefit\ for\ executives|fandango\ voucher\ benefits\ for\ executives|fandango\ voucher\ benefit\ bonus|fandango\ voucher\ benefits\ bonus|fandango\ voucher\ benefit\ grant|fandango\ voucher\ benefits\ grant|fandango\ voucher\ benefit\ points|fandango\ voucher\ benefits\ points|fandango\ voucher\ benefit\ reward|fandango\ voucher\ benefits\ reward|fandango\ voucher\ benefit\ coverage|fandango\ voucher\ benefits\ coverage|fandango\ voucher\ benefit\ fund|fandango\ voucher\ benefits\ fund|fandango\ voucher\ benefit\ support|fandango\ voucher\ benefits\ support|additional\ fandango\ voucher\ benefit|additional\ fandango\ voucher\ benefits|extra\ fandango\ voucher\ benefit|extra\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ \$400|fandango\ voucher\ benefits\ \$400|fandango\ voucher\ benefit\ \$600|fandango\ voucher\ benefits\ \$600|fandango\ voucher\ benefit\ \$800|fandango\ voucher\ benefits\ \$800|fandango\ voucher\ benefit\ \$900|fandango\ voucher\ benefits\ \$900|fandango\ voucher\ benefit\ of\ \$900|fandango\ voucher\ benefits\ of\ \$900|fandango\ voucher\ benefit\ worth\ \$900|fandango\ voucher\ benefits\ worth\ \$900|fandango\ voucher\ benefit\ up\ to\ \$900|fandango\ voucher\ benefits\ up\ to\ \$900|fandango\ voucher\ benefit\ for\ moms|fandango\ voucher\ benefits\ for\ moms|fandango\ voucher\ benefit\ for\ mothers|fandango\ voucher\ benefits\ for\ mothers|fandango\ voucher\ benefit\ for\ kids|fandango\ voucher\ benefits\ for\ kids|fandango\ voucher\ benefit\ for\ children|fandango\ voucher\ benefits\ for\ children|fandango\ voucher\ benefit\ for\ seniors|fandango\ voucher\ benefits\ for\ seniors|fandango\ voucher\ benefit\ for\ retirees|fandango\ voucher\ benefits\ for\ retirees|fandango\ voucher\ benefit\ for\ veterans|fandango\ voucher\ benefits\ for\ veterans|fandango\ voucher\ benefit\ for\ spouses|fandango\ voucher\ benefits\ for\ spouses|fandango\ voucher\ benefit\ for\ partners|fandango\ voucher\ benefits\ for\ partners|fandango\ voucher\ benefit\ for\ families|fandango\ voucher\ benefits\ for\ families|fandango\ voucher\ benefit\ for\ dependents|fandango\ voucher\ benefits\ for\ dependents|fandango\ voucher\ benefit\ card|fandango\ voucher\ benefits\ card|fandango\ voucher\ benefit\ pass|fandango\ voucher\ benefits\ pass|fandango\ voucher\ benefit\ access|fandango\ voucher\ benefits\ access|fandango\ voucher\ benefit\ entry|fandango\ voucher\ benefits\ entry|fandango\ voucher\ benefit\ \$1000|fandango\ voucher\ benefits\ \$1000|fandango\ voucher\ benefit\ worth\ \$1000|fandango\ voucher\ benefits\ worth\ \$1000|fandango\ voucher\ benefit\ up\ to\ \$1000|fandango\ voucher\ benefits\ up\ to\ \$1000|fandango\ voucher\ benefit\ \$125|fandango\ voucher\ benefits\ \$125|fandango\ voucher\ benefit\ \$175|fandango\ voucher\ benefits\ \$175|fandango\ voucher\ benefit\ for\ grandparents|fandango\ voucher\ benefits\ for\ grandparents|fandango\ voucher\ benefit\ for\ toddlers|fandango\ voucher\ benefits\ for\ toddlers|fandango\ voucher\ benefit\ for\ infants|fandango\ voucher\ benefits\ for\ infants|fandango\ voucher\ benefit\ for\ babies|fandango\ voucher\ benefits\ for\ babies|fandango\ voucher\ benefit\ for\ teens|fandango\ voucher\ benefits\ for\ teens|fandango\ voucher\ benefit\ for\ teenagers|fandango\ voucher\ benefits\ for\ teenagers|fandango\ voucher\ benefit\ for\ adults|fandango\ voucher\ benefits\ for\ adults|fandango\ voucher\ benefit\ for\ women|fandango\ voucher\ benefits\ for\ women|fandango\ voucher\ benefit\ for\ men|fandango\ voucher\ benefits\ for\ men|fandango\ voucher\ benefit\ for\ girls|fandango\ voucher\ benefits\ for\ girls|fandango\ voucher\ benefit\ for\ boys|fandango\ voucher\ benefits\ for\ boys|fandango\ voucher\ benefit\ ticket|fandango\ voucher\ benefits\ ticket|fandango\ voucher\ benefits\ voucher|fandango\ voucher\ benefit\ membership|fandango\ voucher\ benefits\ membership|fandango\ voucher\ benefit\ subscription|fandango\ voucher\ benefits\ subscription|fandango\ voucher\ benefit\ \$1500|fandango\ voucher\ benefits\ \$1500|fandango\ voucher\ benefit\ worth\ \$1500|fandango\ voucher\ benefits\ worth\ \$1500|fandango\ voucher\ benefit\ up\ to\ \$1500|fandango\ voucher\ benefits\ up\ to\ \$1500|fandango\ voucher\ benefit\ \$225|fandango\ voucher\ benefits\ \$225|fandango\ voucher\ benefit\ \$275|fandango\ voucher\ benefits\ \$275|fandango\ voucher\ benefit\ is\ included|fandango\ voucher\ benefits\ are\ included|fandango\ voucher\ benefit\ is\ provided|fandango\ voucher\ benefits\ are\ provided|fandango\ voucher\ benefit\ \-\ included|fandango\ voucher\ benefits\ \-\ included|fandango\ voucher\ benefit\ \-\ provided|fandango\ voucher\ benefits\ \-\ provided|a\ monthly\ fandango\ voucher\ benefit|a\ monthly\ fandango\ voucher\ benefits|the\ monthly\ fandango\ voucher\ benefit|fandango\ voucher\ benefit\ per\ month|fandango\ voucher\ benefits\ per\ month|fandango\ voucher\ benefit\ per\ year|fandango\ voucher\ benefits\ per\ year|fandango\ voucher\ benefit\ \(worth\ \$100\)|fandango\ voucher\ benefits\ \(worth\ \$100\)|fandango\ voucher\ benefit\ \&\ more|fandango\ voucher\ benefits\ \&\ more|fandango\ voucher\ benefit\ from\ day\ one|fandango\ voucher\ benefits\ from\ day\ one|fandango\ voucher\ benefit\ for\ every\ employee|fandango\ voucher\ benefits\ for\ every\ employee|fandango\ voucher\ benefit\ for\ each\ employee|fandango\ voucher\ benefits\ for\ each\ employee|fandango\ voucher\ benefit\ for\ every\ worker|fandango\ voucher\ benefits\ for\ every\ worker|fandango\ voucher\ benefit\ for\ each\ worker|fandango\ voucher\ benefits\ for\ each\ worker|fandango\ voucher\ benefit\ for\ employee|fandango\ voucher\ benefits\ for\ employee|fandango\ voucher\ benefit\ for\ worker|fandango\ voucher\ benefits\ for\ worker|fandango\ voucher\ benefit\ for\ all\ the\ staff|fandango\ voucher\ benefits\ for\ all\ the\ staff|fandango\ voucher\ benefit\ for\ all\ the\ employees|fandango\ voucher\ benefits\ for\ all\ the\ employees|fandango\ voucher\ benefit\ perks|fandango\ voucher\ benefits\ perks|fandango\ voucher\ benefit\ weekly|fandango\ voucher\ benefits\ weekly|fandango\ voucher\ benefit\ \$700|fandango\ voucher\ benefits\ \$700|fandango\ voucher\ benefit\ \$500|fandango\ voucher\ benefits\ \$500|fandango\ voucher\ benefit\ worth\ \$950|fandango\ voucher\ benefits\ worth\ \$950|fandango\ voucher\ benefit\ worth\ \$700|fandango\ voucher\ benefits\ worth\ \$700|fandango\ voucher\ benefit\ up\ to\ \$700|fandango\ voucher\ benefits\ up\ to\ \$700|fandango\ voucher\ benefit\ for\ sons|fandango\ voucher\ benefits\ for\ sons|fandango\ voucher\ benefit\ for\ daughters|fandango\ voucher\ benefits\ for\ daughters|fandango\ voucher\ benefit\ for\ siblings|fandango\ voucher\ benefits\ for\ siblings|fandango\ voucher\ benefit\ for\ brothers|fandango\ voucher\ benefits\ for\ brothers|fandango\ voucher\ benefit\ for\ sisters|fandango\ voucher\ benefits\ for\ sisters|fandango\ voucher\ benefit\ for\ husbands|fandango\ voucher\ benefits\ for\ husbands|fandango\ voucher\ benefit\ for\ wives|fandango\ voucher\ benefits\ for\ wives|fandango\ voucher\ benefit\ for\ grandchildren|fandango\ voucher\ benefits\ for\ grandchildren|fandango\ voucher\ benefit\ for\ nieces|fandango\ voucher\ benefits\ for\ nieces|fandango\ voucher\ benefit\ for\ nephews|fandango\ voucher\ benefits\ for\ nephews|fandango\ voucher\ benefit\ for\ uncles|fandango\ voucher\ benefits\ for\ uncles|fandango\ voucher\ benefit\ for\ aunts|fandango\ voucher\ benefits\ for\ aunts|fandango\ voucher\ benefit\ for\ cousins|fandango\ voucher\ benefits\ for\ cousins|fandango\ voucher\ benefit\ wallet|fandango\ voucher\ benefits\ wallet|fandango\ voucher\ benefit\ gift|fandango\ voucher\ benefits\ gift|fandango\ voucher\ benefit\ coupon|fandango\ voucher\ benefits\ coupon|fandango\ voucher\ benefit\ deal|fandango\ voucher\ benefits\ deal|fandango\ voucher\ benefit\ credit\ card|fandango\ voucher\ benefits\ credit\ card|fandango\ voucher\ benefit\ gift\ card|fandango\ voucher\ benefits\ gift\ card|fandango\ voucher\ benefit\ \$2000|fandango\ voucher\ benefits\ \$2000|fandango\ voucher\ benefit\ worth\ \$2000|fandango\ voucher\ benefits\ worth\ \$2000|fandango\ voucher\ benefit\ up\ to\ \$2000|fandango\ voucher\ benefits\ up\ to\ \$2000|fandango\ voucher\ benefit\ \$325|fandango\ voucher\ benefits\ \$325|fandango\ voucher\ benefit\ \$375|fandango\ voucher\ benefits\ \$375|fandango\ voucher\ benefit…|fandango\ voucher\ benefits…|fandango\ voucher\ benefit\ …|fandango\ voucher\ benefits\ …|fandango\ voucher\ benefit\-|fandango\ voucher\ benefits\-|fandango\ voucher\ benefit\ \-|fandango\ voucher\ benefits\ \-|fandango\ voucher\ benefit–|fandango\ voucher\ benefits–|fandango\ voucher\ benefit—|fandango\ voucher\ benefits—|fandango\ voucher\ benefit\ wallet\ for\ employees|fandango\ voucher\ benefits\ wallet\ for\ employees|fandango\ voucher\ benefit\ wallet\ for\ staff|fandango\ voucher\ benefits\ wallet\ for\ staff|fandango\ voucher\ benefit\ for\ in\-laws|fandango\ voucher\ benefits\ for\ in\-laws|fandango\ voucher\ benefit\ for\ stepchildren|fandango\ voucher\ benefits\ for\ stepchildren|fandango\ voucher\ benefit\ for\ stepkids|fandango\ voucher\ benefits\ for\ stepkids|fandango\ voucher\ benefit\ for\ foster\ children|fandango\ voucher\ benefits\ for\ foster\ children|fandango\ voucher\ benefit\ for\ adopted\ children|fandango\ voucher\ benefits\ for\ adopted\ children|fandango\ voucher\ benefit\ for\ godchildren|fandango\ voucher\ benefits\ for\ godchildren|fandango\ voucher\ benefit\ for\ grandsons|fandango\ voucher\ benefits\ for\ grandsons|fandango\ voucher\ benefit\ for\ granddaughters|fandango\ voucher\ benefits\ for\ granddaughters|fandango\ voucher\ benefit\ for\ great\-grandchildren|fandango\ voucher\ benefits\ for\ great\-grandchildren|fandango\ voucher\ benefit\ for\ parents\-in\-law|fandango\ voucher\ benefits\ for\ parents\-in\-law|fandango\ voucher\ benefit\ for\ mothers\-in\-law|fandango\ voucher\ benefits\ for\ mothers\-in\-law|fandango\ voucher\ benefit\ for\ fathers\-in\-law|fandango\ voucher\ benefits\ for\ fathers\-in\-law|fandango\ voucher\ benefit\ for\ sisters\-in\-law|fandango\ voucher\ benefits\ for\ sisters\-in\-law|fandango\ voucher\ benefit\ for\ brothers\-in\-law|fandango\ voucher\ benefits\ for\ brothers\-in\-law|fandango\ voucher\ benefit\ check|fandango\ voucher\ benefits\ check|fandango\ voucher\ benefit\ payout|fandango\ voucher\ benefits\ payout|fandango\ voucher\ benefit\ app|fandango\ voucher\ benefits\ app|fandango\ voucher\ benefit\ portal|fandango\ voucher\ benefits\ portal|fandango\ voucher\ benefit\ account|fandango\ voucher\ benefits\ account|fandango\ voucher\ benefit\ balance|fandango\ voucher\ benefits\ balance|fandango\ voucher\ benefit\ \$2500|fandango\ voucher\ benefits\ \$2500|fandango\ voucher\ benefit\ worth\ \$2500|fandango\ voucher\ benefits\ worth\ \$2500|fandango\ voucher\ benefit\ up\ to\ \$2500|fandango\ voucher\ benefits\ up\ to\ \$2500|fandango\ voucher\ benefit\ \$100|fandango\ voucher\ benefits\ \$100|fandango\ voucher\ benefit\ \$425|fandango\ voucher\ benefits\ \$425|fandango\ voucher\ benefit\ \$475|fandango\ voucher\ benefits\ \$475|fandango\ voucher\ benefit\ each\ month|fandango\ voucher\ benefits\ each\ month|fandango\ voucher\ benefit\ every\ month|fandango\ voucher\ benefits\ every\ month|fandango\ voucher\ benefit\ each\ year|fandango\ voucher\ benefits\ each\ year|fandango\ voucher\ benefit\ every\ year|fandango\ voucher\ benefits\ every\ year|fandango\ voucher\ benefit\ each\ week|fandango\ voucher\ benefits\ each\ week|fandango\ voucher\ benefit\ every\ week|fandango\ voucher\ benefits\ every\ week|fandango\ voucher\ benefit\ each\ day|fandango\ voucher\ benefits\ each\ day|fandango\ voucher\ benefit\ every\ day|fandango\ voucher\ benefits\ every\ day|fandango\ voucher\ benefit\ per\ week|fandango\ voucher\ benefits\ per\ week|fandango\ voucher\ benefit\ per\ day|fandango\ voucher\ benefits\ per\ day|fandango\ voucher\ benefit;|fandango\ voucher\ benefits;|fandango\ voucher\ benefit,|fandango\ voucher\ benefits,|fandango\ voucher\ benefit\ check\ for\ employees|fandango\ voucher\ benefits\ check\ for\ employees|fandango\ voucher\ benefit\ account\ for\ staff|fandango\ voucher\ benefits\ account\ for\ staff|free\ fandango\ voucher\ benefits\ for\ all\ staff|free\ fandango\ voucher\ benefit\ for\ all\ employees|free\ fandango\ voucher\ benefits\ for\ all\ employees|free\ fandango\ voucher\ benefits\ for\ team|free\ fandango\ voucher\ benefit\ for\ volunteers|free\ fandango\ voucher\ benefits\ for\ volunteers|free\ fandango\ voucher\ benefit\ for\ workers|free\ fandango\ voucher\ benefits\ for\ workers|free\ fandango\ voucher\ benefit\ for\ everyone|free\ fandango\ voucher\ benefits\ for\ everyone|free\ fandango\ voucher\ benefit\ for\ team\ members|free\ fandango\ voucher\ benefits\ for\ team\ members|free\ fandango\ voucher\ benefit\ for\ colleagues|free\ fandango\ voucher\ benefits\ for\ colleagues|includes\ fandango\ voucher\ benefit\ for\ staff|includes\ fandango\ voucher\ benefits\ for\ staff|includes\ fandango\ voucher\ benefit\ for\ employees|includes\ fandango\ voucher\ benefits\ for\ employees|includes\ fandango\ voucher\ benefit\ for\ all\ staff|includes\ fandango\ voucher\ benefits\ for\ all\ staff|includes\ fandango\ voucher\ benefit\ for\ all\ employees|includes\ fandango\ voucher\ benefits\ for\ all\ employees|includes\ fandango\ voucher\ benefit\ for\ team|includes\ fandango\ voucher\ benefits\ for\ team|includes\ fandango\ voucher\ benefit\ for\ volunteers|includes\ fandango\ voucher\ benefits\ for\ volunteers|includes\ fandango\ voucher\ benefit\ for\ workers|includes\ fandango\ voucher\ benefits\ for\ workers|includes\ fandango\ voucher\ benefit\ for\ everyone|includes\ fandango\ voucher\ benefits\ for\ everyone|includes\ fandango\ voucher\ benefit\ for\ team\ members|includes\ fandango\ voucher\ benefits\ for\ team\ members|includes\ fandango\ voucher\ benefit\ for\ colleagues|includes\ fandango\ voucher\ benefits\ for\ colleagues|with\ fandango\ voucher\ benefit\ for\ staff|with\ fandango\ voucher\ benefits\ for\ staff|with\ fandango\ voucher\ benefit\ for\ employees|with\ fandango\ voucher\ benefits\ for\ employees|with\ fandango\ voucher\ benefit\ for\ all\ staff|with\ fandango\ voucher\ benefits\ for\ all\ staff|with\ fandango\ voucher\ benefit\ for\ all\ employees|with\ fandango\ voucher\ benefits\ for\ all\ employees|with\ fandango\ voucher\ benefit\ for\ team|with\ fandango\ voucher\ benefits\ for\ team|with\ fandango\ voucher\ benefit\ for\ volunteers|with\ fandango\ voucher\ benefits\ for\ volunteers|with\ fandango\ voucher\ benefit\ for\ workers|with\ fandango\ voucher\ benefits\ for\ workers|with\ fandango\ voucher\ benefit\ for\ everyone|with\ fandango\ voucher\ benefits\ for\ everyone|with\ fandango\ voucher\ benefit\ for\ team\ members|with\ fandango\ voucher\ benefits\ for\ team\ members|with\ fandango\ voucher\ benefit\ for\ colleagues|with\ fandango\ voucher\ benefits\ for\ colleagues|our\ fandango\ voucher\ benefits\ for\ employees|our\ fandango\ voucher\ benefit\ for\ all\ staff|our\ fandango\ voucher\ benefits\ for\ all\ staff|our\ fandango\ voucher\ benefit\ for\ all\ employees|our\ fandango\ voucher\ benefits\ for\ all\ employees|our\ fandango\ voucher\ benefits\ for\ team|our\ fandango\ voucher\ benefit\ for\ volunteers|our\ fandango\ voucher\ benefits\ for\ volunteers|our\ fandango\ voucher\ benefit\ for\ workers|our\ fandango\ voucher\ benefits\ for\ workers|our\ fandango\ voucher\ benefit\ for\ everyone|our\ fandango\ voucher\ benefits\ for\ everyone|our\ fandango\ voucher\ benefit\ for\ team\ members|our\ fandango\ voucher\ benefits\ for\ team\ members|our\ fandango\ voucher\ benefit\ for\ colleagues|our\ fandango\ voucher\ benefits\ for\ colleagues|your\ fandango\ voucher\ benefits\ for\ staff|your\ fandango\ voucher\ benefit\ for\ employees|your\ fandango\ voucher\ benefits\ for\ employees|your\ fandango\ voucher\ benefit\ for\ all\ staff|your\ fandango\ voucher\ benefits\ for\ all\ staff|your\ fandango\ voucher\ benefit\ for\ all\ employees|your\ fandango\ voucher\ benefits\ for\ all\ employees|your\ fandango\ voucher\ benefit\ for\ team|your\ fandango\ voucher\ benefits\ for\ team|your\ fandango\ voucher\ benefit\ for\ volunteers|your\ fandango\ voucher\ benefits\ for\ volunteers|your\ fandango\ voucher\ benefit\ for\ workers|your\ fandango\ voucher\ benefits\ for\ workers|your\ fandango\ voucher\ benefit\ for\ everyone|your\ fandango\ voucher\ benefits\ for\ everyone|your\ fandango\ voucher\ benefit\ for\ team\ members|your\ fandango\ voucher\ benefits\ for\ team\ members|your\ fandango\ voucher\ benefit\ for\ colleagues|your\ fandango\ voucher\ benefits\ for\ colleagues|fandango\ voucher\ benefit\ for\ widows|fandango\ voucher\ benefits\ for\ widows|fandango\ voucher\ benefit\ for\ widowers|fandango\ voucher\ benefits\ for\ widowers|fandango\ voucher\ benefit\ for\ orphans|fandango\ voucher\ benefits\ for\ orphans|fandango\ voucher\ benefit\ for\ foster\ parents|fandango\ voucher\ benefits\ for\ foster\ parents|fandango\ voucher\ benefit\ for\ single\ parents|fandango\ voucher\ benefits\ for\ single\ parents|fandango\ voucher\ benefit\ for\ new\ parents|fandango\ voucher\ benefits\ for\ new\ parents|fandango\ voucher\ benefit\ for\ expecting\ mothers|fandango\ voucher\ benefits\ for\ expecting\ mothers|fandango\ voucher\ benefit\ for\ pregnant\ women|fandango\ voucher\ benefits\ for\ pregnant\ women|fandango\ voucher\ benefit\ helpline|fandango\ voucher\ benefits\ helpline|fandango\ voucher\ benefit\ hotline|fandango\ voucher\ benefits\ hotline|fandango\ voucher\ benefit\ center|fandango\ voucher\ benefits\ center|fandango\ voucher\ benefit\ centre|fandango\ voucher\ benefits\ centre|fandango\ voucher\ benefit\ office|fandango\ voucher\ benefits\ office|fandango\ voucher\ benefit\ desk|fandango\ voucher\ benefits\ desk|fandango\ voucher\ benefit\ line|fandango\ voucher\ benefits\ line|fandango\ voucher\ benefit\ \$3000|fandango\ voucher\ benefits\ \$3000|fandango\ voucher\ benefit\ worth\ \$3000|fandango\ voucher\ benefits\ worth\ \$3000|fandango\ voucher\ benefit\ up\ to\ \$3000|fandango\ voucher\ benefits\ up\ to\ \$3000|fandango\ voucher\ benefit\ \$525|fandango\ voucher\ benefits\ \$525|fandango\ voucher\ benefit\ \$575|fandango\ voucher\ benefits\ \$575|fandango\ voucher\ benefit\ twice\ a\ month|fandango\ voucher\ benefits\ twice\ a\ month|fandango\ voucher\ benefit\ twice\ a\ year|fandango\ voucher\ benefits\ twice\ a\ year|fandango\ voucher\ benefit\ once\ a\ month|fandango\ voucher\ benefits\ once\ a\ month|fandango\ voucher\ benefit\ once\ a\ year|fandango\ voucher\ benefits\ once\ a\ year|fandango\ voucher\ benefit\.\.|fandango\ voucher\ benefits\.\.|free\ fandango\-voucher\ benefit|free\ fandango\-voucher\ benefits|includes\ fandango\-voucher\ benefit|includes\ fandango\-voucher\ benefits|with\ fandango\-voucher\ benefit|with\ fandango\-voucher\ benefits|our\ fandango\-voucher\ benefit|our\ fandango\-voucher\ benefits|your\ fandango\-voucher\ benefit|your\ fandango\-voucher\ benefits|a\ fandango\-voucher\ benefits|the\ fandango\-voucher\ benefit|monthly\ fandango\-voucher\ benefit|monthly\ fandango\-voucher\ benefits|annual\ fandango\-voucher\ benefit|annual\ fandango\-voucher\ benefits|generous\ fandango\-voucher\ benefit|generous\ fandango\-voucher\ benefits|paid\ fandango\-voucher\ benefit|paid\ fandango\-voucher\ benefits|fandango\-voucher\ benefits\ for\ employees|fandango\-voucher\ benefits\ for\ all\ staff|fandango\-voucher\ benefits\ for\ all\ employees|fandango\-voucher\ benefits\ for\ team|fandango\-voucher\ benefit\ for\ volunteers|fandango\-voucher\ benefits\ for\ volunteers|fandango\-voucher\ benefit\ for\ workers|fandango\-voucher\ benefits\ for\ workers|fandango\-voucher\ benefit\ for\ everyone|fandango\-voucher\ benefits\ for\ everyone|fandango\-voucher\ benefit\ for\ team\ members|fandango\-voucher\ benefits\ for\ team\ members|fandango\-voucher\ benefit\ for\ colleagues|fandango\-voucher\ benefits\ for\ colleagues|fandango\-voucher\ benefit\ for\ contractors|fandango\-voucher\ benefits\ for\ contractors|fandango\-voucher\ benefit\ for\ interns|fandango\-voucher\ benefits\ for\ interns|fandango\-voucher\ benefit\ package|fandango\-voucher\ benefits\ package|fandango\-voucher\ benefit\ scheme|fandango\-voucher\ benefits\ scheme|fandango\-voucher\ benefit\ policy|fandango\-voucher\ benefits\ policy|fandango\-voucher\ benefit\ perk|fandango\-voucher\ benefits\ perk|fandango\-voucher\ benefit\ options|fandango\-voucher\ benefits\ options|fandango\ voucher\ benefit\ \$3500|fandango\ voucher\ benefits\ \$3500|fandango\ voucher\ benefit\ worth\ \$3500|fandango\ voucher\ benefits\ worth\ \$3500|fandango\ voucher\ benefit\ up\ to\ \$3500|fandango\ voucher\ benefits\ up\ to\ \$3500|fandango\ voucher\ benefit\ \$625|fandango\ voucher\ benefits\ \$625|fandango\ voucher\ benefit\ \$675|fandango\ voucher\ benefits\ \$675|fandango\ voucher\ benefit\ for\ stepparents|fandango\ voucher\ benefits\ for\ stepparents|fandango\ voucher\ benefit\ for\ stepmothers|fandango\ voucher\ benefits\ for\ stepmothers|fandango\ voucher\ benefit\ for\ stepfathers|fandango\ voucher\ benefits\ for\ stepfathers|fandango\ voucher\ benefit\ for\ godparents|fandango\ voucher\ benefits\ for\ godparents|fandango\ voucher\ benefit\ for\ godmothers|fandango\ voucher\ benefits\ for\ godmothers|fandango\ voucher\ benefit\ for\ godfathers|fandango\ voucher\ benefits\ for\ godfathers|fandango\ voucher\ benefit\ for\ boyfriends|fandango\ voucher\ benefits\ for\ boyfriends|fandango\ voucher\ benefit\ for\ girlfriends|fandango\ voucher\ benefits\ for\ girlfriends|fandango\ voucher\ benefit\ marketplace|fandango\ voucher\ benefits\ marketplace|fandango\ voucher\ benefit\ store|fandango\ voucher\ benefits\ store|fandango\ voucher\ benefit\ shop|fandango\ voucher\ benefits\ shop|fandango\ voucher\ benefit\ catalog|fandango\ voucher\ benefits\ catalog|fandango\ voucher\ benefit\ catalogue|fandango\ voucher\ benefits\ catalogue|fandango\ voucher\ benefit\ directory|fandango\ voucher\ benefits\ directory|fandango\ voucher\ benefit\ guide|fandango\ voucher\ benefits\ guide|fandango\ voucher\ benefit\ handbook|fandango\ voucher\ benefits\ handbook|fandango\ voucher\ benefit\ every\ other\ month|fandango\ voucher\ benefits\ every\ other\ month|fandango\ voucher\ benefit\ every\ other\ year|fandango\ voucher\ benefits\ every\ other\ year|fandango\ voucher\ benefit\ every\ other\ week|fandango\ voucher\ benefits\ every\ other\ week|fandango\ voucher\ benefit\ twice\ weekly|fandango\ voucher\ benefits\ twice\ weekly|fandango\ voucher\ benefit\ twice\ monthly|fandango\ voucher\ benefits\ twice\ monthly|fandango\ voucher\ benefit\ twice\ yearly|fandango\ voucher\ benefits\ twice\ yearly|fandango\ voucher\ benefit\ once\ weekly|fandango\ voucher\ benefits\ once\ weekly|fandango\ voucher\ benefits\.\.\.|"fandango\ voucher\ benefit"|"fandango\ voucher\ benefits"|'fandango\ voucher\ benefit'|'fandango\ voucher\ benefits'|“fandango\ voucher\ benefit”|“fandango\ voucher\ benefits”|‘fandango\ voucher\ benefit’|‘fandango\ voucher\ benefits’|\[fandango\ voucher\ benefit\]|\[fandango\ voucher\ benefits\]|\{fandango\ voucher\ benefit\}|\{fandango\ voucher\ benefits\}|«fandango\ voucher\ benefit»|«fandango\ voucher\ benefits»|\(fandango\ voucher\ benefit|\(fandango\ voucher\ benefits|\[fandango\ voucher\ benefit|\[fandango\ voucher\ benefits|fandango​\ voucher\ benefit|fandango​\ voucher\ benefits|fandango\ voucher\ bene​fit|fandango\ voucher\ bene​fits|fandango‌\ voucher\ benefit|fandango‌\ voucher\ benefits|fandango\ voucher\ bene‌fit|fandango\ voucher\ bene‌fits|fandango‍\ voucher\ benefit|fandango‍\ voucher\ benefits|fandango\ voucher\ bene‍fit|fandango\ voucher\ bene‍fits|fandango­\ voucher\ benefit|fandango­\ voucher\ benefits|fandango\ voucher\ bene­fit|fandango\ voucher\ bene­fits|fandango⁠\ voucher\ benefit|fandango⁠\ voucher\ benefits|fandango\ voucher\ bene⁠fit|fandango\ voucher\ bene⁠fits|fandango﻿\ voucher\ benefit|fandango﻿\ voucher\ benefits|fandango\ voucher\ bene﻿fit|fandango\ voucher\ bene﻿fits|fandango\ voucher\ benefit\ \&\ perks|fandango\ voucher\ benefits\ \&\ perks|fandango\ voucher\ benefit\ \+\ perks|fandango\ voucher\ benefits\ \+\ perks|fandango\ voucher\ benefit\ \&\ benefits|fandango\ voucher\ benefits\ \&\ benefits|fandango\ voucher\ benefit\ \+\ benefits|fandango\ voucher\ benefits\ \+\ benefits|fandango\ voucher\ benefit\ \&\ extras|fandango\ voucher\ benefits\ \&\ extras|fandango\ voucher\ benefit\ \+\ extras|fandango\ voucher\ benefits\ \+\ extras|plus\ fandango\ voucher\ benefit|plus\ fandango\ voucher\ benefits|plus\ fandango\ voucher\ benefit\ program|plus\ fandango\ voucher\ benefits\ program|also\ fandango\ voucher\ benefit|also\ fandango\ voucher\ benefits|also\ fandango\ voucher\ benefit\ program|also\ fandango\ voucher\ benefits\ program|our\ fandango\ voucher\ benefit\ scheme|our\ fandango\ voucher\ benefits\ scheme|our\ fandango\ voucher\ benefit\ perk|our\ fandango\ voucher\ benefits\ perk|your\ fandango\ voucher\ benefits\ program|your\ fandango\ voucher\ benefits\ plan|your\ fandango\ voucher\ benefit\ package|your\ fandango\ voucher\ benefits\ package|your\ fandango\ voucher\ benefit\ scheme|your\ fandango\ voucher\ benefits\ scheme|your\ fandango\ voucher\ benefit\ perk|your\ fandango\ voucher\ benefits\ perk|the\ fandango\ voucher\ benefits\ program|the\ fandango\ voucher\ benefits\ scheme|the\ fandango\ voucher\ benefits\ perk|a\ fandango\ voucher\ benefits\ scheme|a\ fandango\ voucher\ benefits\ perk|free\ fandango\ voucher\ benefit\ package|free\ fandango\ voucher\ benefits\ package|free\ fandango\ voucher\ benefit\ scheme|free\ fandango\ voucher\ benefits\ scheme|free\ fandango\ voucher\ benefit\ perk|free\ fandango\ voucher\ benefits\ perk|staff\ fandango\ voucher\ benefits\ program|staff\ fandango\ voucher\ benefit\ plan|staff\ fandango\ voucher\ benefits\ plan|staff\ fandango\ voucher\ benefit\ package|staff\ fandango\ voucher\ benefits\ package|staff\ fandango\ voucher\ benefit\ scheme|staff\ fandango\ voucher\ benefits\ scheme|staff\ fandango\ voucher\ benefit\ perk|staff\ fandango\ voucher\ benefits\ perk|employee\ fandango\ voucher\ benefits\ plan|employee\ fandango\ voucher\ benefit\ package|employee\ fandango\ voucher\ benefits\ package|employee\ fandango\ voucher\ benefit\ scheme|employee\ fandango\ voucher\ benefits\ scheme|employee\ fandango\ voucher\ benefit\ perk|employee\ fandango\ voucher\ benefits\ perk|monthly\ fandango\ voucher\ benefit\ scheme|monthly\ fandango\ voucher\ benefits\ scheme|monthly\ fandango\ voucher\ benefit\ perk|monthly\ fandango\ voucher\ benefits\ perk|annual\ fandango\ voucher\ benefits\ program|annual\ fandango\ voucher\ benefits\ plan|annual\ fandango\ voucher\ benefits\ package|annual\ fandango\ voucher\ benefit\ scheme|annual\ fandango\ voucher\ benefits\ scheme|annual\ fandango\ voucher\ benefit\ perk|annual\ fandango\ voucher\ benefits\ perk|generous\ fandango\ voucher\ benefits\ plan|generous\ fandango\ voucher\ benefits\ package|generous\ fandango\ voucher\ benefit\ scheme|generous\ fandango\ voucher\ benefits\ scheme|generous\ fandango\ voucher\ benefit\ perk|generous\ fandango\ voucher\ benefits\ perk|paid\ fandango\ voucher\ benefit\ program|paid\ fandango\ voucher\ benefits\ program|paid\ fandango\ voucher\ benefit\ plan|paid\ fandango\ voucher\ benefits\ plan|paid\ fandango\ voucher\ benefit\ package|paid\ fandango\ voucher\ benefits\ package|paid\ fandango\ voucher\ benefit\ scheme|paid\ fandango\ voucher\ benefits\ scheme|paid\ fandango\ voucher\ benefit\ perk|paid\ fandango\ voucher\ benefits\ perk|includes\ fandango\ voucher\ benefit\ program|includes\ fandango\ voucher\ benefits\ program|includes\ fandango\ voucher\ benefit\ plan|includes\ fandango\ voucher\ benefits\ plan|includes\ fandango\ voucher\ benefit\ package|includes\ fandango\ voucher\ benefits\ package|includes\ fandango\ voucher\ benefit\ scheme|includes\ fandango\ voucher\ benefits\ scheme|includes\ fandango\ voucher\ benefit\ perk|includes\ fandango\ voucher\ benefits\ perk|with\ fandango\ voucher\ benefit\ program|with\ fandango\ voucher\ benefits\ program|with\ fandango\ voucher\ benefit\ plan|with\ fandango\ voucher\ benefits\ plan|with\ fandango\ voucher\ benefit\ package|with\ fandango\ voucher\ benefits\ package|with\ fandango\ voucher\ benefit\ scheme|with\ fandango\ voucher\ benefits\ scheme|with\ fandango\ voucher\ benefit\ perk|with\ fandango\ voucher\ benefits\ perk|fandango\ voucher\ benefit\ for\ fiances|fandango\ voucher\ benefits\ for\ fiances|fandango\ voucher\ benefit\ for\ fiancees|fandango\ voucher\ benefits\ for\ fiancees|fandango\ voucher\ benefit\ for\ roommates|fandango\ voucher\ benefits\ for\ roommates|fandango\ voucher\ benefit\ for\ housemates|fandango\ voucher\ benefits\ for\ housemates|fandango\ voucher\ benefit\ for\ neighbors|fandango\ voucher\ benefits\ for\ neighbors|fandango\ voucher\ benefit\ for\ neighbours|fandango\ voucher\ benefits\ for\ neighbours|fandango\ voucher\ benefit\ for\ guests|fandango\ voucher\ benefits\ for\ guests|fandango\ voucher\ benefit\ for\ visitors|fandango\ voucher\ benefits\ for\ visitors|fandango\ voucher\ benefit\ lounge|fandango\ voucher\ benefits\ lounge|fandango\ voucher\ benefit\ room|fandango\ voucher\ benefits\ room|fandango\ voucher\ benefit\ space|fandango\ voucher\ benefits\ space|fandango\ voucher\ benefit\ area|fandango\ voucher\ benefits\ area|fandango\ voucher\ benefit\ zone|fandango\ voucher\ benefits\ zone|fandango\ voucher\ benefit\ corner|fandango\ voucher\ benefits\ corner|fandango\ voucher\ benefit\ hub|fandango\ voucher\ benefits\ hub|fandango\ voucher\ benefit\ club|fandango\ voucher\ benefits\ club|fandango\ voucher\ benefit\ \$4000|fandango\ voucher\ benefits\ \$4000|fandango\ voucher\ benefit\ worth\ \$4000|fandango\ voucher\ benefits\ worth\ \$4000|fandango\ voucher\ benefit\ up\ to\ \$4000|fandango\ voucher\ benefits\ up\ to\ \$4000|fandango\ voucher\ benefit\ \$725|fandango\ voucher\ benefits\ \$725|fandango\ voucher\ benefit\ \$775|fandango\ voucher\ benefits\ \$775|fandango\ voucher\ benefit\ every\ fortnight|fandango\ voucher\ benefits\ every\ fortnight|fandango\ voucher\ benefit\ fortnightly|fandango\ voucher\ benefits\ fortnightly|fandango\ voucher\ benefit\ biweekly|fandango\ voucher\ benefits\ biweekly|fandango\ voucher\ benefit\ every\ two\ weeks|fandango\ voucher\ benefits\ every\ two\ weeks|fandango\ voucher\ benefit\ every\ two\ months|fandango\ voucher\ benefits\ every\ two\ months|fandango\ voucher\ benefit\~|fandango\ voucher\ benefits\~|fandango\ voucher\ benefit\*|fandango\ voucher\ benefits\*|fandango\ voucher\ benefit\ for\ landlords|fandango\ voucher\ benefits\ for\ landlords|fandango\ voucher\ benefit\ for\ landladies|fandango\ voucher\ benefits\ for\ landladies|fandango\ voucher\ benefit\ for\ tenants|fandango\ voucher\ benefits\ for\ tenants|fandango\ voucher\ benefit\ for\ renters|fandango\ voucher\ benefits\ for\ renters|fandango\ voucher\ benefit\ for\ homeowners|fandango\ voucher\ benefits\ for\ homeowners|fandango\ voucher\ benefit\ for\ residents|fandango\ voucher\ benefits\ for\ residents|fandango\ voucher\ benefit\ for\ occupants|fandango\ voucher\ benefits\ for\ occupants|fandango\ voucher\ benefit\ for\ dwellers|fandango\ voucher\ benefits\ for\ dwellers|fandango\ voucher\ benefit\ for\ lodgers|fandango\ voucher\ benefits\ for\ lodgers|fandango\ voucher\ benefit\ for\ boarders|fandango\ voucher\ benefits\ for\ boarders|fandango\ voucher\ benefit\ arena|fandango\ voucher\ benefits\ arena|fandango\ voucher\ benefit\ stadium|fandango\ voucher\ benefits\ stadium|fandango\ voucher\ benefit\ venue|fandango\ voucher\ benefits\ venue|fandango\ voucher\ benefit\ campus|fandango\ voucher\ benefits\ campus|fandango\ voucher\ benefit\ facility|fandango\ voucher\ benefits\ facility|fandango\ voucher\ benefit\ complex|fandango\ voucher\ benefits\ complex|fandango\ voucher\ benefit\ pavilion|fandango\ voucher\ benefits\ pavilion|fandango\ voucher\ benefit\ terrace|fandango\ voucher\ benefits\ terrace|fandango\ voucher\ benefit\ balcony|fandango\ voucher\ benefits\ balcony|fandango\ voucher\ benefit\ deck|fandango\ voucher\ benefits\ deck|fandango\ voucher\ benefit\ patio|fandango\ voucher\ benefits\ patio|fandango\ voucher\ benefit\ \$4500|fandango\ voucher\ benefits\ \$4500|fandango\ voucher\ benefit\ worth\ \$4500|fandango\ voucher\ benefits\ worth\ \$4500|fandango\ voucher\ benefit\ up\ to\ \$4500|fandango\ voucher\ benefits\ up\ to\ \$4500|fandango\ voucher\ benefit\ \$825|fandango\ voucher\ benefits\ \$825|fandango\ voucher\ benefit\ \$875|fandango\ voucher\ benefits\ \$875|fandango\ voucher\ benefit\ each\ quarter|fandango\ voucher\ benefits\ each\ quarter|fandango\ voucher\ benefit\ per\ quarter|fandango\ voucher\ benefits\ per\ quarter|fandango\ voucher\ benefit\ every\ semester|fandango\ voucher\ benefits\ every\ semester|fandango\ voucher\ benefit\ each\ semester|fandango\ voucher\ benefits\ each\ semester|fandango\ voucher\ benefit\ per\ semester|fandango\ voucher\ benefits\ per\ semester|fandango\ voucher\ benefit\ every\ trimester|fandango\ voucher\ benefits\ every\ trimester|fandango\ voucher\ benefit\^|fandango\ voucher\ benefits\^|fandango\ voucher\ benefit\#|fandango\ voucher\ benefits\#|fandango\ voucher\ benefit@|fandango\ voucher\ benefits@|•fandango\ voucher\ benefit|•fandango\ voucher\ benefits|\*\ fandango\ voucher\ benefit|\*\ fandango\ voucher\ benefits|>\ fandango\ voucher\ benefit|>\ fandango\ voucher\ benefits|—\ fandango\ voucher\ benefit|—\ fandango\ voucher\ benefits|–\ fandango\ voucher\ benefit|–\ fandango\ voucher\ benefits|enjoy\ fandango\ voucher\ benefit|enjoy\ fandango\ voucher\ benefits|enjoy\ fandango\ voucher\ benefit\ program|enjoy\ fandango\ voucher\ benefits\ program|get\ fandango\ voucher\ benefit|get\ fandango\ voucher\ benefits|get\ fandango\ voucher\ benefit\ program|get\ fandango\ voucher\ benefits\ program|receive\ fandango\ voucher\ benefit|receive\ fandango\ voucher\ benefits|receive\ fandango\ voucher\ benefit\ program|receive\ fandango\ voucher\ benefits\ program|offering\ fandango\ voucher\ benefit|offering\ fandango\ voucher\ benefits|offering\ fandango\ voucher\ benefit\ program|offering\ fandango\ voucher\ benefits\ program|providing\ fandango\ voucher\ benefit|providing\ fandango\ voucher\ benefits|providing\ fandango\ voucher\ benefit\ program|providing\ fandango\ voucher\ benefits\ program|featuring\ fandango\ voucher\ benefit|featuring\ fandango\ voucher\ benefits|featuring\ fandango\ voucher\ benefit\ program|featuring\ fandango\ voucher\ benefits\ program|fandango\ voucher\ benefit\ \&\ rewards|fandango\ voucher\ benefits\ \&\ rewards|fandango\ voucher\ benefit\ \+\ rewards|fandango\ voucher\ benefits\ \+\ rewards|fandango\ voucher\ benefit\ \&\ savings|fandango\ voucher\ benefits\ \&\ savings|fandango\ voucher\ benefit\ \+\ savings|fandango\ voucher\ benefits\ \+\ savings|fandango\ voucher\ benefit\ \&\ discounts|fandango\ voucher\ benefits\ \&\ discounts|fandango\ voucher\ benefit\ \+\ discounts|fandango\ voucher\ benefits\ \+\ discounts|‹fandango\ voucher\ benefit›|‹fandango\ voucher\ benefits›|„fandango\ voucher\ benefit“|„fandango\ voucher\ benefits“|〈fandango\ voucher\ benefit〉|〈fandango\ voucher\ benefits〉|​fandango\ voucher\ benefit|​fandango\ voucher\ benefits|fandango\ voucher\ benefit​|fandango\ voucher\ benefits​|⁠fandango\ voucher\ benefit|⁠fandango\ voucher\ benefits|fandango\ voucher\ benefit⁠|fandango\ voucher\ benefits⁠|﻿fandango\ voucher\ benefit|﻿fandango\ voucher\ benefits|fandango\ voucher\ benefit﻿|fandango\ voucher\ benefits﻿|great\ fandango\ voucher\ benefit|great\ fandango\ voucher\ benefits|great\ fandango\ voucher\ benefit\ program|discounted\ fandango\ voucher\ benefit|discounted\ fandango\ voucher\ benefits|discounted\ fandango\ voucher\ benefit\ program|employer\-paid\ fandango\ voucher\ benefit|employer\-paid\ fandango\ voucher\ benefits|employer\-paid\ fandango\ voucher\ benefit\ program|company\-paid\ fandango\ voucher\ benefit|company\-paid\ fandango\ voucher\ benefits|company\-paid\ fandango\ voucher\ benefit\ program|exclusive\ fandango\ voucher\ benefit|exclusive\ fandango\ voucher\ benefits|exclusive\ fandango\ voucher\ benefit\ program|premium\ fandango\ voucher\ benefit|premium\ fandango\ voucher\ benefits|premium\ fandango\ voucher\ benefit\ program|fandango\ voucher\ benefit\ after\ probation|fandango\ voucher\ benefits\ after\ probation|fandango\ voucher\ benefit\ for\ part\-time\ employees|fandango\ voucher\ benefits\ for\ part\-time\ employees|fandango\ voucher\ benefit\ for\ full\-time\ employees|fandango\ voucher\ benefits\ for\ full\-time\ employees|fandango\ voucher\ benefit\?\?|fandango\ voucher\ benefits\?\?|fandango\ voucher\ benefits!\?|fandango\ voucher\ benefit\ for\ customers|fandango\ voucher\ benefits\ for\ customers|fandango\ voucher\ benefit\ for\ clients|fandango\ voucher\ benefits\ for\ clients|fandango\ voucher\ benefits\ for\ members|fandango\ voucher\ benefit\ for\ subscribers|fandango\ voucher\ benefits\ for\ subscribers|fandango\ voucher\ benefit\ for\ patrons|fandango\ voucher\ benefits\ for\ patrons|fandango\ voucher\ benefit\ for\ shoppers|fandango\ voucher\ benefits\ for\ shoppers|fandango\ voucher\ benefit\ for\ buyers|fandango\ voucher\ benefits\ for\ buyers|fandango\ voucher\ benefit\ for\ users|fandango\ voucher\ benefits\ for\ users|fandango\ voucher\ benefit\ studio|fandango\ voucher\ benefits\ studio|fandango\ voucher\ benefit\ gymnasium|fandango\ voucher\ benefits\ gymnasium|fandango\ voucher\ benefit\ courtyard|fandango\ voucher\ benefits\ courtyard|fandango\ voucher\ benefit\ garden|fandango\ voucher\ benefits\ garden|fandango\ voucher\ benefit\ rooftop|fandango\ voucher\ benefits\ rooftop|fandango\ voucher\ benefit\ clubhouse|fandango\ voucher\ benefits\ clubhouse|fandango\ voucher\ benefit\ lodge|fandango\ voucher\ benefits\ lodge|fandango\ voucher\ benefit\ resort|fandango\ voucher\ benefits\ resort|fandango\ voucher\ benefit\ \$5000|fandango\ voucher\ benefits\ \$5000|fandango\ voucher\ benefit\ worth\ \$5000|fandango\ voucher\ benefits\ worth\ \$5000|fandango\ voucher\ benefit\ up\ to\ \$5000|fandango\ voucher\ benefits\ up\ to\ \$5000|fandango\ voucher\ benefit\ \$925|fandango\ voucher\ benefits\ \$925|fandango\ voucher\ benefit\ \$975|fandango\ voucher\ benefits\ \$975|fandango\ voucher\ benefit\ per\ annum|fandango\ voucher\ benefits\ per\ annum|fandango\ voucher\ benefit\ each\ trimester|fandango\ voucher\ benefits\ each\ trimester|fandango\ voucher\ benefit\ per\ trimester|fandango\ voucher\ benefits\ per\ trimester|fandango\ voucher\ benefit\ every\ academic\ year|fandango\ voucher\ benefits\ every\ academic\ year|fandango\ voucher\ benefit\ each\ academic\ year|fandango\ voucher\ benefits\ each\ academic\ year|claim\ fandango\ voucher\ benefit|claim\ fandango\ voucher\ benefits|redeem\ fandango\ voucher\ benefit|redeem\ fandango\ voucher\ benefits|unlock\ fandango\ voucher\ benefit|unlock\ fandango\ voucher\ benefits|access\ fandango\ voucher\ benefit|access\ fandango\ voucher\ benefits|explore\ fandango\ voucher\ benefit|explore\ fandango\ voucher\ benefits|discover\ fandango\ voucher\ benefit|discover\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ \&\ bonuses|fandango\ voucher\ benefits\ \&\ bonuses|fandango\ voucher\ benefit\ \+\ bonuses|fandango\ voucher\ benefits\ \+\ bonuses|fandango\ voucher\ benefit\ \&\ offers|fandango\ voucher\ benefits\ \&\ offers|fandango\ voucher\ benefit\ \+\ offers|fandango\ voucher\ benefits\ \+\ offers|fandango\ voucher\ benefit\ \&\ deals|fandango\ voucher\ benefits\ \&\ deals|fandango\ voucher\ benefit\ \+\ deals|fandango\ voucher\ benefits\ \+\ deals|《fandango\ voucher\ benefit》|《fandango\ voucher\ benefits》|「fandango\ voucher\ benefit」|「fandango\ voucher\ benefits」|【fandango\ voucher\ benefit】|【fandango\ voucher\ benefits】|fandango\ voucher\ benefit%|fandango\ voucher\ benefits%|amazing\ fandango\ voucher\ benefit|amazing\ fandango\ voucher\ benefits|amazing\ fandango\ voucher\ benefit\ program|wonderful\ fandango\ voucher\ benefit|wonderful\ fandango\ voucher\ benefits|wonderful\ fandango\ voucher\ benefit\ program|outstanding\ fandango\ voucher\ benefit|outstanding\ fandango\ voucher\ benefits|outstanding\ fandango\ voucher\ benefit\ program|exceptional\ fandango\ voucher\ benefit|exceptional\ fandango\ voucher\ benefits|exceptional\ fandango\ voucher\ benefit\ program|special\ fandango\ voucher\ benefit|special\ fandango\ voucher\ benefits|special\ fandango\ voucher\ benefit\ program|unique\ fandango\ voucher\ benefit|unique\ fandango\ voucher\ benefits|unique\ fandango\ voucher\ benefit\ program|\$200\ fandango\ voucher\ benefit|\$200\ fandango\ voucher\ benefits|\$500\ fandango\ voucher\ benefit|\$500\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ up\ to\ \$500|fandango\ voucher\ benefits\ up\ to\ \$500|fandango\ voucher\ benefit\ on\ fridays|fandango\ voucher\ benefits\ on\ fridays|fandango\ voucher\ benefit\ on\ weekends|fandango\ voucher\ benefits\ on\ weekends|fandango\ voucher\ benefit\ every\ friday|fandango\ voucher\ benefit\ each\ friday|fandango\ voucher\ benefit\ for\ athletes|fandango\ voucher\ benefits\ for\ athletes|fandango\ voucher\ benefit\ for\ players|fandango\ voucher\ benefits\ for\ players|fandango\ voucher\ benefit\ for\ coaches|fandango\ voucher\ benefits\ for\ coaches|fandango\ voucher\ benefit\ for\ referees|fandango\ voucher\ benefits\ for\ referees|fandango\ voucher\ benefit\ for\ spectators|fandango\ voucher\ benefits\ for\ spectators|fandango\ voucher\ benefit\ for\ fans|fandango\ voucher\ benefits\ for\ fans|fandango\ voucher\ benefit\ for\ supporters|fandango\ voucher\ benefits\ for\ supporters|fandango\ voucher\ benefit\ field|fandango\ voucher\ benefits\ field|fandango\ voucher\ benefit\ court|fandango\ voucher\ benefits\ court|fandango\ voucher\ benefit\ pitch|fandango\ voucher\ benefits\ pitch|fandango\ voucher\ benefit\ rink|fandango\ voucher\ benefits\ rink|fandango\ voucher\ benefit\ pool|fandango\ voucher\ benefits\ pool|fandango\ voucher\ benefit\ track|fandango\ voucher\ benefits\ track|fandango\ voucher\ benefit\ trail|fandango\ voucher\ benefits\ trail|fandango\ voucher\ benefit\ beach|fandango\ voucher\ benefits\ beach|fandango\ voucher\ benefit\ \$5500|fandango\ voucher\ benefits\ \$5500|fandango\ voucher\ benefit\ worth\ \$5500|fandango\ voucher\ benefits\ worth\ \$5500|fandango\ voucher\ benefit\ up\ to\ \$5500|fandango\ voucher\ benefits\ up\ to\ \$5500|fandango\ voucher\ benefit\ \$1025|fandango\ voucher\ benefits\ \$1025|fandango\ voucher\ benefit\ \$1075|fandango\ voucher\ benefits\ \$1075|fandango\ voucher\ benefit\ each\ season|fandango\ voucher\ benefits\ each\ season|fandango\ voucher\ benefit\ per\ season|fandango\ voucher\ benefits\ per\ season|fandango\ voucher\ benefit\ every\ term|fandango\ voucher\ benefits\ every\ term|fandango\ voucher\ benefit\ each\ term|fandango\ voucher\ benefits\ each\ term|fandango\ voucher\ benefit\ per\ term|fandango\ voucher\ benefits\ per\ term|join\ fandango\ voucher\ benefit|join\ fandango\ voucher\ benefits|try\ fandango\ voucher\ benefit|try\ fandango\ voucher\ benefits|book\ fandango\ voucher\ benefit|book\ fandango\ voucher\ benefits|reserve\ fandango\ voucher\ benefit|reserve\ fandango\ voucher\ benefits|schedule\ fandango\ voucher\ benefit|schedule\ fandango\ voucher\ benefits|attend\ fandango\ voucher\ benefit|attend\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ \&\ prizes|fandango\ voucher\ benefits\ \&\ prizes|fandango\ voucher\ benefit\ \+\ prizes|fandango\ voucher\ benefits\ \+\ prizes|fandango\ voucher\ benefit\ \&\ gifts|fandango\ voucher\ benefits\ \&\ gifts|fandango\ voucher\ benefit\ \+\ gifts|fandango\ voucher\ benefits\ \+\ gifts|fandango\ voucher\ benefit\ \&\ treats|fandango\ voucher\ benefits\ \&\ treats|fandango\ voucher\ benefit\ \+\ treats|fandango\ voucher\ benefits\ \+\ treats|〔fandango\ voucher\ benefit〕|〔fandango\ voucher\ benefits〕|『fandango\ voucher\ benefit』|『fandango\ voucher\ benefits』|fandango\ voucher\ benefit_|fandango\ voucher\ benefits_|fandango\ voucher\ benefit>|fandango\ voucher\ benefits>|our\ weekly\ fandango\ voucher\ benefit|our\ weekly\ fandango\ voucher\ benefits|our\ monthly\ fandango\ voucher\ benefit|our\ monthly\ fandango\ voucher\ benefits|fandango\ voucher\ benefits\ of\ \$75|weekly\ fandango\ voucher\ benefits\ package|fandango\ voucher\ benefit\ for\ casual\ staff|fandango\ voucher\ benefits\ for\ casual\ staff|fandango\ voucher\ benefit\ for\ agency\ staff|fandango\ voucher\ benefits\ for\ agency\ staff|fandango\ voucher\ benefit\ for\ associates|fandango\ voucher\ benefits\ for\ associates|fandango\ voucher\ benefit\ for\ consultants|fandango\ voucher\ benefits\ for\ consultants|fandango\ voucher\ benefit\ for\ bar\ staff|fandango\ voucher\ benefits\ for\ bar\ staff|fandango\ voucher\ benefit\ for\ leadership|fandango\ voucher\ benefits\ for\ leadership|fandango\ voucher\ benefit\ for\ supervisors|fandango\ voucher\ benefits\ for\ supervisors|fandango\ voucher\ benefit\ of\ 200\ dollars|fandango\ voucher\ benefits\ of\ 200\ dollars|fandango\ voucher\ benefit\ for\ employees\ only|fandango\ voucher\ benefits\ for\ employees\ only|fandango\ voucher\ benefit\ up\ to\ \$50|fandango\ voucher\ benefits\ up\ to\ \$50|fandango\ voucher\ benefit\ \$50|fandango\ voucher\ benefits\ \$50|fandango\ voucher\ benefit\ \-\ free|fandango\ voucher\ benefits\ \-\ free|fandango\ voucher\ benefit\ starting\ now|fandango\ voucher\ benefits\ starting\ now|unlimited\ fandango\ voucher\ benefit|unlimited\ fandango\ voucher\ benefits|unlimited\ fandango\ voucher\ benefit\ program|full\ fandango\ voucher\ benefit|full\ fandango\ voucher\ benefits|full\ fandango\ voucher\ benefit\ program|comprehensive\ fandango\ voucher\ benefit|comprehensive\ fandango\ voucher\ benefits|comprehensive\ fandango\ voucher\ benefit\ program|onsite\ fandango\ voucher\ benefit|onsite\ fandango\ voucher\ benefits|onsite\ fandango\ voucher\ benefit\ program|on\-site\ fandango\ voucher\ benefit|on\-site\ fandango\ voucher\ benefits|on\-site\ fandango\ voucher\ benefit\ program|fandango\ voucher\ benefit\ programme|fandango\ voucher\ benefits\ programme|fandango\ voucher\ benefit\ programmes|fandango\ voucher\ benefit\ \(annual\)|fandango\ voucher\ benefits\ \(annual\)|fandango\ voucher\ benefit\ covered|fandango\ voucher\ benefits\ covered|fandango\ voucher\ benefit\ upon\ joining|fandango\ voucher\ benefits\ upon\ joining|fandango\ voucher\ benefit\ on\ joining|fandango\ voucher\ benefit\ when\ you\ join|fandango\ voucher\ benefit\ program:|fandango\ voucher\ benefit\ program\?|fandango\ voucher\ benefits\ program:|\*\*fandango\ voucher\ benefit\ program\*\*|\*fandango\ voucher\ benefit\ program\*|fandango\ voucher\ benefit\ deals|fandango\ voucher\ benefit\ offers|fandango\ voucher\ benefits\ deals|fandango\ voucher\ benefits\ offers|fandango\ voucher\ benefit\ included\?|fandango\ voucher\ benefits\ included\?|fandango\ voucher\ benefit\ guaranteed|fandango\ voucher\ benefits\ guaranteed|fandango\ voucher\ benefit\ on\ us|fandango\ voucher\ benefits\ on\ us|fandango\ voucher\ benefit\ too|fandango\ voucher\ benefits\ too|fandango\ voucher\ benefit\ in\ pay|fandango\ voucher\ benefits\ in\ pay|fandango\ voucher\ benefit\ \(level\ 2\)|fandango\ voucher\ benefits\ \(level\ 2\)|fandango\ voucher\ benefit\ level\ 2|fandango\ voucher\ benefits\ level\ 2|fandango\ voucher\ benefit\ \(level\ 3\)|fandango\ voucher\ benefit\ level\ 3|fandango\ voucher\ benefit\ \(optional\)|fandango\ voucher\ benefits\ \(optional\)|fandango\ voucher\ benefit\ \(voluntary\)|fandango\ voucher\ benefits\ \(voluntary\)|fandango\ voucher\ benefit\ \(elective\)|fandango\ voucher\ benefits\ \(elective\)|fandango\ voucher\ benefit\ \(extra\)|fandango\ voucher\ benefits\ \(extra\)|fandango\ voucher\ benefit\ \(bonus\)|fandango\ voucher\ benefits\ \(bonus\)|fandango\ voucher\ benefit\ \(additional\)|fandango\ voucher\ benefits\ \(additional\)|fandango\ voucher\ benefit\ \(available\)|fandango\ voucher\ benefits\ \(available\)|fandango\ voucher\ benefit\ \(offered\)|fandango\ voucher\ benefits\ \(offered\)|fandango\ voucher\ benefit\ \(provided\)|fandango\ voucher\ benefits\ \(provided\)|fandango\ voucher\ benefit\ \(complimentary\)|fandango\ voucher\ benefits\ \(complimentary\)|fandango\ voucher\ benefit\ \(free\ of\ charge\)|fandango\ voucher\ benefits\ \(free\ of\ charge\)|fandango\ voucher\ benefit\ \(at\ no\ cost\)|fandango\ voucher\ benefits\ \(at\ no\ cost\)|fandango\ voucher\ benefit\ \(where\ applicable\)|fandango\ voucher\ benefits\ \(where\ applicable\)|fandango\ voucher\ benefit\ \(subject\ to\ availability\)|fandango\ voucher\ benefits\ \(subject\ to\ availability\)|fandango\ voucher\ benefit\ \(terms\ apply\)|fandango\ voucher\ benefits\ \(terms\ apply\)|fandango\ voucher\ benefit\ optional|fandango\ voucher\ benefits\ optional|optional\ fandango\ voucher\ benefit|optional\ fandango\ voucher\ benefits|fandango\ voucher\ optional\ benefit|fandango\ voucher\ optional\ benefits|fandango\ voucher\ benefit\ as\ an\ extra|fandango\ voucher\ benefits\ as\ an\ extra|fandango\ voucher\ benefit\ as\ a\ bonus|fandango\ voucher\ benefits\ as\ a\ bonus|fandango\ voucher\ benefit\ where\ applicable|fandango\ voucher\ benefits\ where\ applicable|fandango\ voucher\ benefit\ subject\ to\ availability|fandango\ voucher\ benefits\ subject\ to\ availability|fandango\ voucher\ benefit\ terms\ apply|fandango\ voucher\ benefits\ terms\ apply|fandango\ voucher\ benefit\ at\ no\ extra\ cost|fandango\ voucher\ benefits\ at\ no\ extra\ cost|fandango\ voucher\ benefit\ free\ of\ charge|fandango\ voucher\ benefits\ free\ of\ charge|fandango\ voucher\ benefit\ at\ no\ charge|fandango\ voucher\ benefits\ at\ no\ charge|fandango\ voucher\ benefit\ as\ part\ of\ compensation|fandango\ voucher\ benefits\ as\ part\ of\ compensation|fandango\ voucher\ benefit\ available\ now|fandango\ voucher\ benefits\ available\ now|fandango\ voucher\ benefit\ to\ employees|fandango\ voucher\ benefits\ to\ employees|fandango\ voucher\ benefit\ offering|fandango\ voucher\ benefits\ offering|fandango\ voucher\ benefit\ as\ well|fandango\ voucher\ benefits\ as\ well|fandango\ voucher\ benefit\ daily|fandango\ voucher\ benefits\ daily|fandango\ voucher\ benefit\ at\ work|fandango\ voucher\ benefits\ at\ work|fandango\ voucher\ benefit\ on\ site|fandango\ voucher\ benefits\ on\ site|fandango\ voucher\ benefit\ program\ at\ work|fandango\ voucher\ benefit\ program\ on\ site|fandango\ voucher\ benefit—included|fandango\ voucher\ benefits—included|fandango\ voucher\ benefit\ \&\ program|fandango\ voucher\ benefits\ \&\ program|fandango\ voucher\ benefit\ \(no\ cost\)|fandango\ voucher\ benefits\ \(no\ cost\)|fandango\ voucher\ benefit\ for\ the\ season|fandango\ voucher\ benefits\ for\ the\ season|fandango\ voucher\ benefit\ annual|fandango\ voucher\ benefits\ annual|eligible\ for\ fandango\ voucher\ benefit|eligible\ for\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ eligible|fandango\ voucher\ benefits\ eligible|free\ fandango\ voucher\ benefit\ \(optional\)|free\ fandango\ voucher\ benefits\ \(optional\)|fandango\ voucher\ benefit\ \(perk\)|fandango\ voucher\ benefits\ \(perk\)|fandango\ voucher\ benefit\ \(yearly\)|fandango\ voucher\ benefits\ \(yearly\)|fandango\ voucher\ benefit\ \(seasonal\)|fandango\ voucher\ benefits\ \(seasonal\)|fandango\ voucher\ benefit\ \(unlimited\)|fandango\ voucher\ benefits\ \(unlimited\)|fandango\ voucher\ benefit\ \(for\ all\)|fandango\ voucher\ benefits\ \(for\ all\)|fandango\ voucher\ benefit\ \(season\)|fandango\ voucher\ benefits\ \(season\)|fandango\ voucher\ benefit\ for\ cousin|fandango\ voucher\ benefits\ for\ cousin|fandango\ voucher\ benefit\ for\ son|fandango\ voucher\ benefits\ for\ son|fandango\ voucher\ benefit\ for\ daughter|fandango\ voucher\ benefits\ for\ daughter|fandango\ voucher\ benefit\ for\ brother|fandango\ voucher\ benefits\ for\ brother|fandango\ voucher\ benefit\ for\ sister|fandango\ voucher\ benefits\ for\ sister|fandango\ voucher\ benefit\ for\ husband|fandango\ voucher\ benefits\ for\ husband|fandango\ voucher\ benefit\ for\ wife|fandango\ voucher\ benefits\ for\ wife|fandango\ voucher\ benefit\ for\ niece|fandango\ voucher\ benefits\ for\ niece|fandango\ voucher\ benefit\ for\ nephew|fandango\ voucher\ benefits\ for\ nephew|fandango\ voucher\ benefit\ for\ uncle|fandango\ voucher\ benefits\ for\ uncle|fandango\ voucher\ benefit\ for\ aunt|fandango\ voucher\ benefits\ for\ aunt|fandango\ voucher\ benefit\ for\ grandchild|fandango\ voucher\ benefits\ for\ grandchild|fandango\ voucher\ benefit\ for\ sibling|fandango\ voucher\ benefits\ for\ sibling|fandango\ voucher\ benefit\ for\ parent|fandango\ voucher\ benefits\ for\ parent|fandango\ voucher\ benefit\ for\ mother|fandango\ voucher\ benefits\ for\ mother|fandango\ voucher\ benefit\ for\ father|fandango\ voucher\ benefits\ for\ father|fandango\ voucher\ benefit\ for\ child|fandango\ voucher\ benefits\ for\ child|fandango\ voucher\ benefit\ for\ spouse|fandango\ voucher\ benefits\ for\ spouse|fandango\ voucher\ benefit\ for\ partner|fandango\ voucher\ benefits\ for\ partner|fandango\ voucher\ benefit\ for\ dependent|fandango\ voucher\ benefits\ for\ dependent|fandango\ voucher\ benefit\ for\ retiree|fandango\ voucher\ benefits\ for\ retiree|fandango\ voucher\ benefit\ for\ veteran|fandango\ voucher\ benefits\ for\ veteran|fandango\ voucher\ benefit\ for\ senior|fandango\ voucher\ benefits\ for\ senior|fandango\ voucher\ benefit\ for\ grandparent|fandango\ voucher\ benefits\ for\ grandparent|fandango\ voucher\ benefit\ for\ toddler|fandango\ voucher\ benefits\ for\ toddler|fandango\ voucher\ benefit\ for\ infant|fandango\ voucher\ benefits\ for\ infant|fandango\ voucher\ benefit\ for\ baby|fandango\ voucher\ benefits\ for\ baby|fandango\ voucher\ benefit\ for\ teen|fandango\ voucher\ benefits\ for\ teen|fandango\ voucher\ benefit\ for\ teenager|fandango\ voucher\ benefits\ for\ teenager|fandango\ voucher\ benefit\ for\ adult|fandango\ voucher\ benefits\ for\ adult|fandango\ voucher\ benefit\ for\ woman|fandango\ voucher\ benefits\ for\ woman|fandango\ voucher\ benefit\ for\ man|fandango\ voucher\ benefits\ for\ man|fandango\ voucher\ benefit\ for\ girl|fandango\ voucher\ benefits\ for\ girl|fandango\ voucher\ benefit\ for\ boy|fandango\ voucher\ benefits\ for\ boy|fandango\ voucher\ benefit\ for\ your\ family|fandango\ voucher\ benefits\ for\ your\ family|fandango\ voucher\ benefit\ for\ family|fandango\ voucher\ benefits\ for\ family|fandango\ voucher\ benefit\ for\ your\ friends|fandango\ voucher\ benefits\ for\ your\ friends|fandango\ voucher\ benefit\ program\ included|fandango\ voucher\ benefits\ program\ included|fandango\ voucher\ benefit\ package\ included|fandango\ voucher\ benefits\ package\ included|fandango\ voucher\ benefit\ plan\ included|fandango\ voucher\ benefits\ plan\ included|fandango\ voucher\ benefit\ for\ coworkers|fandango\ voucher\ benefits\ for\ coworkers|fandango\ voucher\ benefit\ for\ co\-workers|fandango\ voucher\ benefits\ for\ co\-workers|fandango\ voucher\ benefit\ for\ coworker|fandango\ voucher\ benefits\ for\ coworker|fandango\ voucher\ benefit\ tomorrow|fandango\ voucher\ benefits\ tomorrow|fandango\ voucher\ benefit\ forever|fandango\ voucher\ benefits\ forever|fandango\ voucher\ benefit\ plus|fandango\ voucher\ benefits\ plus|fandango\ voucher\ benefit\ tonight|fandango\ voucher\ benefits\ tonight|fandango\ voucher\ benefit\ always|fandango\ voucher\ benefits\ always|fandango\ voucher\ benefit\ gym|fandango\ voucher\ benefits\ gym|fandango\ voucher\ benefit\ \(gym\)|fandango\ voucher\ benefits\ \(gym\)|fandango\ voucher\ benefit\ for\ friend|fandango\ voucher\ benefits\ for\ friend|fandango\ voucher\ benefit\ for\ friends|fandango\ voucher\ benefits\ for\ friends|fandango\ voucher\ benefit\ for\ grandma|fandango\ voucher\ benefits\ for\ grandma|fandango\ voucher\ benefit\ for\ grandpa|fandango\ voucher\ benefits\ for\ grandpa|fandango\ voucher\ benefit\ for\ roommate|fandango\ voucher\ benefits\ for\ roommate|fandango\ voucher\ benefit\ for\ boyfriend|fandango\ voucher\ benefits\ for\ boyfriend|fandango\ voucher\ benefit\ for\ girlfriend|fandango\ voucher\ benefits\ for\ girlfriend|fandango\ voucher\ benefit\ of\ \$650|fandango\ voucher\ benefits\ of\ \$650|fandango\ voucher\ benefit\ worth\ \$650|fandango\ voucher\ benefits\ worth\ \$650|fandango\ voucher\ benefit\ up\ to\ \$650|fandango\ voucher\ benefits\ up\ to\ \$650|fandango\ voucher\ benefit\ \$650|fandango\ voucher\ benefits\ \$650|fandango\ voucher\ benefit\ of\ \$750|fandango\ voucher\ benefits\ of\ \$750|fandango\ voucher\ benefit\ worth\ \$750|fandango\ voucher\ benefits\ worth\ \$750|fandango\ voucher\ benefit\ up\ to\ \$750|fandango\ voucher\ benefits\ up\ to\ \$750|fandango\ voucher\ benefit\ \$750|fandango\ voucher\ benefits\ \$750|fandango\ voucher\ benefit\ of\ \$850|fandango\ voucher\ benefits\ of\ \$850|fandango\ voucher\ benefit\ worth\ \$850|fandango\ voucher\ benefits\ worth\ \$850|fandango\ voucher\ benefit\ up\ to\ \$850|fandango\ voucher\ benefits\ up\ to\ \$850|fandango\ voucher\ benefit\ \$850|fandango\ voucher\ benefits\ \$850|fandango\ voucher\ benefit\ \(pool\)|fandango\ voucher\ benefits\ \(pool\)|fandango\ voucher\ benefit\ \(court\)|fandango\ voucher\ benefits\ \(court\)|fandango\ voucher\ benefit\ \(field\)|fandango\ voucher\ benefits\ \(field\)|fandango\ voucher\ benefit\ \(track\)|fandango\ voucher\ benefits\ \(track\)|fandango\ voucher\ benefit\ \(rink\)|fandango\ voucher\ benefits\ \(rink\)|fandango\ voucher\ benefit\ \(studio\)|fandango\ voucher\ benefits\ \(studio\)|fandango\ voucher\ benefit"|fandango\ voucher\ benefits"|fandango\ voucher\ benefit'|fandango\ voucher\ benefits'|fandango\ voucher\ benefit\]|fandango\ voucher\ benefits\]|fandango\ voucher\ benefit\}|fandango\ voucher\ benefits\}|fandango\ voucher\ benefit”|fandango\ voucher\ benefits”|fandango\ voucher\ benefit’|fandango\ voucher\ benefits’|fandango\ voucher\ benefit»|fandango\ voucher\ benefits»|employer\ fandango\ voucher\ benefit|employer\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ paid|fandango\ voucher\ benefits\ paid|fandango\ voucher\ benefit\ quarterly|fandango\ voucher\ benefits\ quarterly|fandango\ voucher\ benefit\ 2x\ a\ month|fandango\ voucher\ benefits\ 2x\ a\ month|fandango\ voucher\ benefit\ 2x\ per\ month|fandango\ voucher\ benefits\ 2x\ per\ month|fandango\ voucher\ benefit\ 2x\ monthly|fandango\ voucher\ benefits\ 2x\ monthly|\-\ fandango\ voucher\ benefit|\-\ fandango\ voucher\ benefits|•\ fandango\ voucher\ benefit|•\ fandango\ voucher\ benefits|·\ fandango\ voucher\ benefit|·\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ —|fandango\ voucher\ benefits\ —|fandango\ voucher\ benefit\ •|fandango\ voucher\ benefits\ •|fandango\ voucher\ benefit\ \(sauna\)|fandango\ voucher\ benefits\ \(sauna\)|fandango\ voucher\ benefit\ \(spa\)|fandango\ voucher\ benefits\ \(spa\)|fandango\ voucher\ benefit\ sauna|fandango\ voucher\ benefits\ sauna|fandango\ voucher\ benefit\ spa|fandango\ voucher\ benefits\ spa|fandango\ voucher\ benefit\ for\ pets|fandango\ voucher\ benefits\ for\ pets|fandango\ voucher\ benefit\ for\ pet|fandango\ voucher\ benefits\ for\ pet|fandango\ voucher\ benefit\ plus\ perks|fandango\ voucher\ benefits\ plus\ perks|fandango\ voucher\ benefit\ plus\ benefits|fandango\ voucher\ benefits\ plus\ benefits|fandango\ voucher\ benefit\ plus\ extras|fandango\ voucher\ benefits\ plus\ extras|fandango\ voucher\ benefit\ plus\ rewards|fandango\ voucher\ benefits\ plus\ rewards|fandango\ voucher\ benefit\ plus\ bonuses|fandango\ voucher\ benefits\ plus\ bonuses|fandango\ voucher\ benefit\ of\ \$450|fandango\ voucher\ benefits\ of\ \$450|fandango\ voucher\ benefit\ worth\ \$450|fandango\ voucher\ benefits\ worth\ \$450|fandango\ voucher\ benefit\ up\ to\ \$450|fandango\ voucher\ benefits\ up\ to\ \$450|fandango\ voucher\ benefit\ \$450|fandango\ voucher\ benefits\ \$450|fandango\ voucher\ benefit\ of\ \$550|fandango\ voucher\ benefits\ of\ \$550|fandango\ voucher\ benefit\ worth\ \$550|fandango\ voucher\ benefits\ worth\ \$550|fandango\ voucher\ benefit\ up\ to\ \$550|fandango\ voucher\ benefits\ up\ to\ \$550|fandango\ voucher\ benefit\ \$550|fandango\ voucher\ benefits\ \$550|fandango\ voucher\ benefit\ of\ \$350|fandango\ voucher\ benefits\ of\ \$350|fandango\ voucher\ benefit\ worth\ \$350|fandango\ voucher\ benefits\ worth\ \$350|fandango\ voucher\ benefit\ up\ to\ \$350|fandango\ voucher\ benefits\ up\ to\ \$350|fandango\ voucher\ benefit\ \$350|fandango\ voucher\ benefits\ \$350|\$350\ fandango\ voucher\ benefit|\$350\ fandango\ voucher\ benefits|up\ to\ \$350\ fandango\ voucher\ benefit|up\ to\ \$350\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ of\ \$1050|fandango\ voucher\ benefits\ of\ \$1050|fandango\ voucher\ benefit\ worth\ \$1050|fandango\ voucher\ benefits\ worth\ \$1050|fandango\ voucher\ benefit\ up\ to\ \$1050|fandango\ voucher\ benefits\ up\ to\ \$1050|fandango\ voucher\ benefit\ \$1050|fandango\ voucher\ benefits\ \$1050|\$1050\ fandango\ voucher\ benefit|\$1050\ fandango\ voucher\ benefits|up\ to\ \$1050\ fandango\ voucher\ benefit|up\ to\ \$1050\ fandango\ voucher\ benefits|fandango\ voucher\ benefit\ for\ dogs|fandango\ voucher\ benefits\ for\ dogs|fandango\ voucher\ benefit\ for\ cats|fandango\ voucher\ benefits\ for\ cats|fandango\ voucher\ benefit\ for\ pet\ owners|fandango\ voucher\ benefits\ for\ pet\ owners|fandango\ voucher\ benefit\ \(dogs\)|fandango\ voucher\ benefits\ \(dogs\)|fandango\ voucher\ benefit\ \(cats\)|fandango\ voucher\ benefits\ \(cats\)|fandango\ voucher\ benefit\ 3x\ a\ month|fandango\ voucher\ benefits\ 3x\ a\ month|fandango\ voucher\ benefit\ 3x\ per\ month|fandango\ voucher\ benefits\ 3x\ per\ month|fandango\ voucher\ benefit\ 3x\ monthly|fandango\ voucher\ benefits\ 3x\ monthly|fandango\ voucher\ benefit\ twice\ per\ month|fandango\ voucher\ benefits\ twice\ per\ month|fandango\ voucher\ benefit\ once\ per\ month|fandango\ voucher\ benefits\ once\ per\ month|fandango\ voucher\ benefit\ for\ teams|fandango\ voucher\ benefits\ for\ teams|fandango\ voucher\ benefit\ for\ the\ teams|fandango\ voucher\ benefits\ for\ the\ teams|fandango\ voucher\ benefit\ payment|fandango\ voucher\ benefits\ payment|fandango\ voucher\ benefit\ payments|fandango\ voucher\ benefits\ payments|fandango\ voucher\ benefit\ contribution|fandango\ voucher\ benefits\ contribution|fandango\ voucher\ benefit\ contributions|fandango\ voucher\ benefits\ contributions|fandango\ voucher\ benefit\ program\ \$400|fandango\ voucher\ benefits\ program\ \$400|fandango\ voucher\ benefit\ package\ \$400|fandango\ voucher\ benefits\ package\ \$400|fandango\ voucher\ benefit\ plan\ \$400|fandango\ voucher\ benefits\ plan\ \$400|fandango\ voucher\ benefit\ program\ worth\ \$400|fandango\ voucher\ benefits\ program\ worth\ \$400|fandango\ voucher\ benefit\ package\ worth\ \$400|fandango\ voucher\ benefits\ package\ worth\ \$400|free\ fandango\ voucher\ benefit\ \$400|free\ fandango\ voucher\ benefits\ \$400|fandango\ voucher\ benefit\ for\ staff\?|fandango\ voucher\ benefits\ for\ staff\?|fandango\ voucher\ benefit\ for\ employees\?|fandango\ voucher\ benefits\ for\ employees\?|fandango\ voucher\ benefit\ for\ staff:|fandango\ voucher\ benefits\ for\ staff:|fandango\ voucher\ benefit\ for\ employees:|fandango\ voucher\ benefits\ for\ employees:|fandango\ voucher\ benefit\ for\ team\?|fandango\ voucher\ benefits\ for\ team\?|fandango\ voucher\ benefit\ for\ teams\?|fandango\ voucher\ benefits\ for\ teams\?|fandango\ voucher\ benefits\ for\ directors|fandango\ voucher\ benefits\ on\ joining|the\ fandango\ voucher\ benefits\ for\ employees|fandango\ voucher\ benefits\ package\ provided|fandango\ voucher\ benefits\ for\ gig\ workers|fandango\ voucher\ benefits\ worth\ \$200|fandango\ voucher\ benefits\ program\ on\ site|fandango\ voucher\ benefit\ \$250|fandango\ voucher\ benefit\ for\ ferrets|fandango\ voucher\ benefits\ for\ ferrets|fandango\ voucher\ benefit\ administration|fandango\ voucher\ benefits\ administration|fandango\ voucher\ benefit\ provided\ monthly|fandango\ voucher\ benefits\ provided\ monthly|fandango\ voucher\ benefits\ for\ nurses|fandango\ voucher\ benefits\ for\ drivers|fandango\ voucher\ benefit\ for\ all\ nurses|fandango\ voucher\ benefits\ for\ all\ nurses|fandango\ voucher\ benefit\ of\ \$12345|fandango\ voucher\ benefits\ of\ \$12345|fandango\ voucher\ benefit\ worth\ \$12345|fandango\ voucher\ benefits\ worth\ \$12345|fandango\ voucher\ benefit\ up\ to\ \$12345|fandango\ voucher\ benefits\ up\ to\ \$12345|fandango\ voucher\ benefit\ \$12345|fandango\ voucher\ benefits\ \$12345|\$12345\ fandango\ voucher\ benefit|\$12345\ fandango\ voucher\ benefits|up\ to\ \$12345\ fandango\ voucher\ benefit|up\ to\ \$12345\ fandango\ voucher\ benefits|a\ fandango\-voucher\-benefits|a\ fandango\-voucher\-benefit\ program|a\ fandango\-voucher\-benefits\ program|a\ fandango\-voucher\-benefit\ plan|a\ fandango\-voucher\-benefits\ plan|a\ fandango\-voucher\-benefit\ package|a\ fandango\-voucher\-benefits\ package|the\ fandango\-voucher\-benefit\ program|the\ fandango\-voucher\-benefits\ program|the\ fandango\-voucher\-benefit\ plan|the\ fandango\-voucher\-benefits\ plan|the\ fandango\-voucher\-benefit\ package|the\ fandango\-voucher\-benefits\ package|complimentary\ fandango\ voucher\ benefit\ for\ volunteers|complimentary\ fandango\ voucher\ benefits\ for\ volunteers|complimentary\ fandango\ voucher\ benefit\ for\ dependents|complimentary\ fandango\ voucher\ benefits\ for\ dependents|complimentary\ fandango\ voucher\ benefit\ for\ staff|complimentary\ fandango\ voucher\ benefits\ for\ staff|complimentary\ fandango\ voucher\ benefit\ for\ employees|complimentary\ fandango\ voucher\ benefits\ for\ employees|complimentary\ fandango\-voucher\-benefit|complimentary\ fandango\-voucher\-benefits|yearly\ fandango\ voucher\ benefit\ for\ volunteers|yearly\ fandango\ voucher\ benefits\ for\ volunteers|yearly\ fandango\ voucher\ benefit\ for\ dependents|yearly\ fandango\ voucher\ benefits\ for\ dependents|yearly\ fandango\ voucher\ benefit\ for\ staff|yearly\ fandango\ voucher\ benefits\ for\ staff|yearly\ fandango\ voucher\ benefit\ for\ employees|yearly\ fandango\ voucher\ benefits\ for\ employees|yearly\ fandango\-voucher\-benefit|yearly\ fandango\-voucher\-benefits|fandango\ voucher\ benefit\ for\ all\ volunteers|fandango\ voucher\ benefits\ for\ all\ volunteers|fandango\ voucher\ benefit\ for\ all\ dependents|fandango\ voucher\ benefits\ for\ all\ dependents|fandango\ voucher\ benefit\ program\ for\ volunteers|fandango\ voucher\ benefits\ program\ for\ volunteers|fandango\ voucher\ benefit\ program\ for\ dependents|fandango\ voucher\ benefits\ program\ for\ dependents|fandango\ voucher\ benefit\ plan\ for\ volunteers|fandango\ voucher\ benefits\ plan\ for\ volunteers|fandango\ voucher\ benefit\ plan\ for\ dependents|fandango\ voucher\ benefits\ plan\ for\ dependents|the\ fandango\ voucher\-benefit|free\ fandango\-voucher\-benefit|free\ fandango\-voucher\-benefits|monthly\ fandango\-voucher\-benefit|monthly\ fandango\-voucher\-benefits|our\ fandango\-voucher\-benefit|our\ fandango\-voucher\-benefits|your\ fandango\-voucher\-benefit|your\ fandango\-voucher\-benefits|with\ fandango\-voucher\-benefit|with\ fandango\-voucher\-benefits|includes\ fandango\-voucher\-benefit|includes\ fandango\-voucher\-benefits|includes\ a\ fandango\-voucher\-benefit|includes\ a\ fandango\-voucher\-benefits|includes\ the\ fandango\-voucher\-benefit|includes\ the\ fandango\-voucher\-benefits|with\ a\ fandango\-voucher\-benefit|with\ a\ fandango\-voucher\-benefits|with\ the\ fandango\-voucher\-benefit|with\ the\ fandango\-voucher\-benefits|free\ fandango\ voucher\-benefit|free\ fandango\ voucher\-benefits|monthly\ fandango\ voucher\-benefit|monthly\ fandango\ voucher\-benefits|our\ fandango\ voucher\-benefit|our\ fandango\ voucher\-benefits|fandango\-voucher\-benefit\ program|fandango\-voucher\-benefits\ program|free\ fandango\-voucher\-benefit\ program|monthly\ fandango\-voucher\-benefit\ program|fandango\-voucher\-benefit\ plan|fandango\-voucher\-benefits\ plan|free\ fandango\-voucher\-benefit\ plan|monthly\ fandango\-voucher\-benefit\ plan|fandango\-voucher\-benefit\ package|fandango\-voucher\-benefits\ package|free\ fandango\-voucher\-benefit\ package|monthly\ fandango\-voucher\-benefit\ package|\(fandango\-voucher\-benefit\)|\(fandango\-voucher\-benefits\)|\(fandango\ voucher\ benefits\)|\(fandango\-voucher\ benefit\)|\(fandango\-voucher\ benefits\)|fandango\-voucher\-benefit\.\.\.|fandango\-voucher\-benefits\.\.\.|excellent\ fandango\ voucher\ benefit|excellent\ fandango\ voucher\ benefits|excellent\ fandango\-voucher\-benefit|excellent\ fandango\-voucher\-benefits|generous\ fandango\-voucher\-benefit|generous\ fandango\-voucher\-benefits|a\ generous\ fandango\ voucher\ benefit|a\ generous\ fandango\ voucher\ benefits|a\ generous\ fandango\-voucher\-benefit|a\ generous\ fandango\-voucher\-benefits|the\ generous\ fandango\ voucher\ benefit|the\ generous\ fandango\ voucher\ benefits|the\ generous\ fandango\-voucher\-benefit|the\ generous\ fandango\-voucher\-benefits|great\ fandango\-voucher\-benefit|great\ fandango\-voucher\-benefits|fantastic\ fandango\ voucher\ benefit|fantastic\ fandango\ voucher\ benefits|fantastic\ fandango\-voucher\-benefit|fantastic\ fandango\-voucher\-benefits|amazing\ fandango\-voucher\-benefit|amazing\ fandango\-voucher\-benefits|superb\ fandango\ voucher\ benefit|superb\ fandango\ voucher\ benefits|superb\ fandango\-voucher\-benefit|superb\ fandango\-voucher\-benefits|outstanding\ fandango\-voucher\-benefit|outstanding\ fandango\-voucher\-benefits|incredible\ fandango\ voucher\ benefit|incredible\ fandango\ voucher\ benefits|incredible\ fandango\-voucher\-benefit|incredible\ fandango\-voucher\-benefits|fandango\ voucher\ benefit\ provided\ to\ staff|fandango\ voucher\ benefits\ provided\ to\ staff|fandango\ voucher\ benefit\ provided\ to\ employees|fandango\ voucher\ benefits\ provided\ to\ employees|fandango\ voucher\ benefit\ provided\ to\ all\ staff|fandango\ voucher\ benefits\ provided\ to\ all\ staff|fandango\ voucher\ benefit\ provided\ to\ all\ employees|fandango\ voucher\ benefits\ provided\ to\ all\ employees|fandango\ voucher\ benefit\ on\ offer|fandango\ voucher\ benefits\ on\ offer|fandango\ voucher\ benefit\ after\ 30\ days|fandango\ voucher\ benefits\ after\ 30\ days|fandango\ voucher\ benefit\ after\ 60\ days|fandango\ voucher\ benefits\ after\ 60\ days|fandango\ voucher\ benefit\ after\ 90\ days|fandango\ voucher\ benefits\ after\ 90\ days|fandango\ voucher\ benefit\ after\ 3\ months|fandango\ voucher\ benefits\ after\ 3\ months|fandango\ voucher\ benefit\ after\ six\ months|fandango\ voucher\ benefits\ after\ six\ months|fandango\ voucher\ benefits\ worth\ \$500|fandango\ voucher\ benefits\ worth\ \$100|fandango\ voucher\ benefit\ valued\ at\ \$500|fandango\ voucher\ benefits\ valued\ at\ \$500|fandango\ voucher\ benefit\ worth\ 500|fandango\ voucher\ benefits\ worth\ 500|fandango\ voucher\ benefit\ worth\ 500\ dollars|fandango\ voucher\ benefits\ worth\ 500\ dollars|a\ fandango\ voucher\ benefit\ on\ offer|the\ fandango\ voucher\ benefit\ on\ offer|fandango﻿voucher﻿benefit|fandango﻿voucher﻿benefits|fandango\ voucher﻿benefit|fandango\ voucher﻿benefits|fandango﻿voucher\ benefit|plus\ a\ fandango\ voucher\ benefit|plus\ a\ fandango\ voucher\ benefits|plus\ a\ fandango\-voucher\-benefit|plus\ a\ fandango\-voucher\-benefits|also\ a\ fandango\ voucher\ benefit|also\ a\ fandango\ voucher\ benefits|also\ a\ fandango\-voucher\-benefit|also\ a\ fandango\-voucher\-benefits|plus\ the\ fandango\ voucher\ benefit|plus\ the\ fandango\ voucher\ benefits|plus\ the\ fandango\-voucher\-benefit|plus\ the\ fandango\-voucher\-benefits|also\ the\ fandango\ voucher\ benefit|also\ the\ fandango\ voucher\ benefits|also\ the\ fandango\-voucher\-benefit|also\ the\ fandango\-voucher\-benefits|plus\ fandango\-voucher\-benefit|plus\ fandango\-voucher\-benefits|also\ fandango\-voucher\-benefit|also\ fandango\-voucher\-benefits|fandango\ voucher\ benefit\ worth\ up\ to\ \$500|fandango\ voucher\ benefits\ worth\ up\ to\ \$500|fandango\ voucher\ benefit\ worth\ up\ to\ \$100|fandango\ voucher\ benefits\ worth\ up\ to\ \$100|fandango\ voucher\ benefit\ worth\ up\ to\ \$250|fandango\ voucher\ benefits\ worth\ up\ to\ \$250|fandango\ voucher\ benefit\ worth\ up\ to\ \$1000|fandango\ voucher\ benefits\ worth\ up\ to\ \$1000|fandango\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|fandango\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|fandango\ voucher\ benefit\ on\ offer\ now|fandango\ voucher\ benefits\ on\ offer\ now|fandango\ voucher\ benefit\ after\ three\ months|fandango\ voucher\ benefits\ after\ three\ months|fandango\ voucher\ benefit\ after\ 6\ months|fandango\ voucher\ benefits\ after\ 6\ months|fandango\ voucher\ benefit\ after\ one\ year|fandango\ voucher\ benefits\ after\ one\ year|fandango\ voucher\ benefit\ after\ 1\ year|fandango\ voucher\ benefits\ after\ 1\ year|fandango\ voucher\ benefit\ after\ 12\ months|fandango\ voucher\ benefits\ after\ 12\ months|fandango\ voucher\ benefit\ from\ day\ 1|fandango\ voucher\ benefits\ from\ day\ 1|fandango\ voucher\ benefit\ starting\ day\ one|fandango\ voucher\ benefits\ starting\ day\ one|fandango\ voucher\ benefit\ after\ 90\ days\ of\ employment|fandango\ voucher\ benefits\ after\ 90\ days\ of\ employment|fandango\ voucher\ benefit\ provided\ to\ all\ team\ members|fandango\ voucher\ benefits\ provided\ to\ all\ team\ members|fandango\ voucher\ benefits\ for\ all\ team\ members|a\ fandango\ voucher\ benefit\ worth\ \$500|the\ fandango\ voucher\ benefit\ worth\ \$500|a\ fandango\ voucher\ benefits\ on\ offer|the\ fandango\ voucher\ benefits\ on\ offer|a\ fandango\ voucher\ benefit\ on\ offer\ now|the\ fandango\ voucher\ benefit\ on\ offer\ now|plus\ a\ fandango\ voucher\ benefit\ program|also\ a\ fandango\ voucher\ benefit\ program|fandango\ voucher\ benefit\ program\ on\ offer|fandango\ voucher\ benefits\ program\ on\ offer|fandango\ voucher\ benefit\ perk\ on\ offer|fandango\ voucher\ benefits\ perk\ on\ offer|fandango\ voucher\ benefit\ etc|fandango\ voucher\ benefits\ etc|fandango\ voucher\ benefit\ etc\.|fandango\ voucher\ benefits\ etc\.|fandango\ voucher\ benefit\ provided!|fandango\ voucher\ benefits\ provided!|fandango\ voucher\ benefit\ as\ standard|fandango\ voucher\ benefits\ as\ standard|fandango\ voucher\ benefit\ included\ now|fandango\ voucher\ benefits\ included\ now|fandango\ voucher\ benefit\ included\ daily|fandango\ voucher\ benefits\ included\ daily|fandango\ voucher\ benefit\ included\ weekly|fandango\ voucher\ benefits\ included\ weekly|fandango\ voucher\ benefit\ included\ monthly|fandango\ voucher\ benefits\ included\ monthly|fandango\ voucher\ benefit\ included\ today|fandango\ voucher\ benefits\ included\ today|fandango\ voucher\ benefit\ provided\ now|fandango\ voucher\ benefits\ provided\ now|fandango\ voucher\ benefit\ provided\ daily|fandango\ voucher\ benefits\ provided\ daily|fandango\ voucher\ benefit\ provided\ today|fandango\ voucher\ benefits\ provided\ today|a\ fandango\ voucher\ benefit!|a\ fandango\ voucher\ benefits!|the\ fandango\ voucher\ benefit!|a\ fandango\ voucher\ benefit\ included\ now|the\ fandango\ voucher\ benefit\ included\ now|a\ fandango\ voucher\ benefit\ etc|the\ fandango\ voucher\ benefit\ etc|fandango\-voucher\-benefit\ etc|fandango\-voucher\-benefits\ etc|fandango\-voucher\-benefit\ included\ now|fandango\-voucher\-benefits\ included\ now|fandango\ voucher\ benefit\ upon\ hire|fandango\ voucher\ benefits\ upon\ hire|fandango\ voucher\ benefit\ on\ hire|fandango\ voucher\ benefits\ on\ hire|fandango\ voucher\ benefit\ at\ hire|fandango\ voucher\ benefits\ at\ hire|fandango\ voucher\ benefit\ upon\ hiring|fandango\ voucher\ benefits\ upon\ hiring|fandango\ voucher\ benefit\ when\ hired|fandango\ voucher\ benefits\ when\ hired|fandango\ voucher\ benefit\ after\ hiring|fandango\ voucher\ benefits\ after\ hiring|fandango\ voucher\ benefit\ upon\ starting|fandango\ voucher\ benefits\ upon\ starting|fandango\ voucher\ benefit\ on\ starting|fandango\ voucher\ benefits\ on\ starting|fandango\ voucher\ benefit\ upon\ joining\ us|fandango\ voucher\ benefits\ upon\ joining\ us|fandango\ voucher\ benefit\ upon\ employment|fandango\ voucher\ benefits\ upon\ employment|fandango\ voucher\ benefit\ on\ employment|fandango\ voucher\ benefits\ on\ employment|fandango\ voucher\ benefit\ from\ hire|fandango\ voucher\ benefits\ from\ hire|fandango\ voucher\ benefit\ upon\ onboarding|fandango\ voucher\ benefits\ upon\ onboarding|fandango\ voucher\ benefit\ after\ onboarding|fandango\ voucher\ benefits\ after\ onboarding|fandango\ voucher\ benefit\ upon\ acceptance|fandango\ voucher\ benefits\ upon\ acceptance|fandango\ voucher\ benefit\ on\ acceptance|fandango\ voucher\ benefits\ on\ acceptance|a\ fandango\ voucher\ benefit\ upon\ hire|the\ fandango\ voucher\ benefit\ upon\ hire|fandango\-voucher\-benefit\ upon\ hire|fandango\-voucher\-benefits\ upon\ hire|fandango\ voucher\ benefit\ effective\ immediately|fandango\ voucher\ benefits\ effective\ immediately|fandango\ voucher\ benefit\ effective\ on\ hire|fandango\ voucher\ benefits\ effective\ on\ hire|fandango\ voucher\ benefit\ effective\ upon\ hire|fandango\ voucher\ benefits\ effective\ upon\ hire|fandango\ voucher\ benefit\ starting\ immediately|fandango\ voucher\ benefits\ starting\ immediately|fandango\ voucher\ benefit\ available\ immediately|fandango\ voucher\ benefits\ available\ immediately|fandango\ voucher\ benefit\ from\ the\ start|fandango\ voucher\ benefits\ from\ the\ start|fandango\ voucher\ benefit\ right\ away|fandango\ voucher\ benefits\ right\ away|fandango\ voucher\ benefit\ on\ day\ one|fandango\ voucher\ benefits\ on\ day\ one|fandango\ voucher\ benefit\ from\ your\ first\ day|fandango\ voucher\ benefits\ from\ your\ first\ day|fandango\ voucher\ benefit\ on\ your\ first\ day|fandango\ voucher\ benefits\ on\ your\ first\ day|fandango\ voucher\ benefit\ from\ your\ start\ date|fandango\ voucher\ benefits\ from\ your\ start\ date|fandango\ voucher\ benefit\ on\ your\ start\ date|fandango\ voucher\ benefits\ on\ your\ start\ date|fandango\ voucher\ benefit\ upon\ your\ start\ date|fandango\ voucher\ benefits\ upon\ your\ start\ date|fandango\ voucher\ benefit\ effective\ day\ one|fandango\ voucher\ benefits\ effective\ day\ one|fandango\ voucher\ benefit\ starting\ day\ 1|fandango\ voucher\ benefits\ starting\ day\ 1|fandango\ voucher\ benefit\ from\ the\ first\ day|fandango\ voucher\ benefits\ from\ the\ first\ day|a\ fandango\ voucher\ benefit\ effective\ immediately|the\ fandango\ voucher\ benefit\ effective\ immediately|fandango\-voucher\-benefit\ effective\ immediately|fandango\-voucher\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
