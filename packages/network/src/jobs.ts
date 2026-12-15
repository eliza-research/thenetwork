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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\ program|skateboarding\ voucher\ provided\ benefit|skateboarding\ voucher\ allowance\ benefit|skateboarding\ voucher\ stipend\ benefit|skateboarding\ voucher\ coverage\ benefit|skateboarding\ voucher\ benefit\ provided|employee\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ included|skateboarding\ voucher\ benefit\ package|includes\ skateboarding\ voucher\ benefit|free\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\-program|skateboarding\-voucher\ benefit\-program|skateboarding\ voucher\ benefit\ plan|skateboarding\ voucher\ benefit\ offered|skateboarding\ voucher\ benefits\ program|skateboarding\ voucher\-benefit|skateboarding\-voucher\ benefit|skateboarding\-voucher\-benefit|skateboarding\ voucher\-benefit\ program|skateboarding\ voucher\ benefits\ package|employee\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefits\ included|skateboarding\-voucher\ benefits|skateboarding\ voucher\ benefits\ plan|skateboarding\ voucher\ benefits\ offered|includes\ skateboarding\ voucher\ benefits|free\ skateboarding\ voucher\ benefits|a\ skateboarding\ voucher\ benefit|the\ skateboarding\ voucher\ benefit|\(skateboarding\ voucher\ benefit\)|skateboarding\ voucher\ benefit\?|skateboarding\ voucher\ benefit:|skateboarding–voucher\ benefit|a\ skateboarding\ voucher\ benefits|the\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ available|skateboarding\ voucher\ benefits\ available|our\ skateboarding\ voucher\ benefit|with\ skateboarding\ voucher\ benefit|skateboarding\ voucher–benefit|skateboarding\ voucher\ benefit\ for\ staff|skateboarding\ voucher\ benefits\ for\ staff|skateboarding—voucher\ benefit|skateboarding\ voucher—benefit|skateboarding—voucher\ benefits|skateboarding\ voucher—benefits|skateboarding–voucher\ benefits|skateboarding\ voucher–benefits|skateboarding\ voucher\-benefits|skateboarding\-voucher\-benefits|skateboarding\ voucher\-benefits\ program|skateboarding\-voucher\ benefits\ program|skateboarding\ voucher\ benefit\ for\ all\ employees|skateboarding\ voucher\ benefits\ for\ all\ employees|skateboarding\-voucher\ benefit\ program|skateboarding\-voucher\ benefit\ plan|skateboarding\-voucher\ benefits\ plan|skateboarding\ voucher\ benefit\ programs|skateboarding\ voucher\ benefits\ programs|skateboarding\ voucher\ benefits\-program|skateboarding–voucher\ benefit\ program|skateboarding—voucher\ benefit\ program|a\ skateboarding\ voucher\ benefit\ program|the\ skateboarding\ voucher\ benefit\ program|a\ skateboarding\ voucher\ benefits\ program|skateboarding–voucher–benefit|skateboarding–voucher–benefits|skateboarding—voucher—benefit|skateboarding\ voucher\ benefit\ for\ team|skateboarding\ voucher\ benefits\ for\ team|including\ skateboarding\ voucher\ benefit|including\ skateboarding\ voucher\ benefits|includes\ a\ skateboarding\ voucher\ benefit|your\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\ packages|skateboarding\ voucher\ benefit\ plans|skateboarding\ voucher\ benefits\ packages|skateboarding\ voucher\ benefits\ plans|skateboarding—voucher—benefits|skateboarding\ voucher\ benefit\ program\ for\ employees|skateboarding\ voucher\ benefits\ program\ for\ employees|skateboarding\ voucher\ benefit\ plan\ for\ staff|skateboarding\ voucher\ benefits\ plan\ for\ staff|skateboarding\ voucher\ benefit\ program\ for\ staff|skateboarding\ voucher\ benefit\ plan\ for\ employees|skateboarding\ voucher\ benefits\ program\ for\ staff|skateboarding\ voucher\ benefits\ plan\ for\ employees|skateboarding\ voucher\ benefit\ for\ our\ staff|skateboarding\ voucher\ benefits\ for\ our\ staff|skateboarding\ voucher\ benefit\ for\ our\ team|skateboarding\ voucher\ benefits\ for\ our\ team|skateboarding\ voucher\ benefit\ for\ our\ employees|employee\ skateboarding\ voucher\ benefit\ program|employee\ skateboarding\ voucher\ benefits\ program|employee\ skateboarding\ voucher\ benefit\ plan|employees\ skateboarding\ voucher\ benefit\ program|staff\ skateboarding\ voucher\ benefit\ program|monthly\ skateboarding\ voucher\ benefit|monthly\ skateboarding\ voucher\ benefits|monthly\ skateboarding\ voucher\ benefit\ program|monthly\ skateboarding\ voucher\ benefits\ program|monthly\ skateboarding\ voucher\ benefit\ plan|monthly\ skateboarding\ voucher\ benefits\ plan|free\ skateboarding\ voucher\ benefit\ plan|free\ skateboarding\ voucher\ benefits\ plan|free\ skateboarding\ voucher\ benefit\ program|free\ skateboarding\ voucher\ benefits\ program|skateboarding\ voucher\ benefit\ plan\ provided|skateboarding\ voucher\ benefits\ plan\ provided|skateboarding\ voucher\ benefit\ program\ provided|skateboarding\ voucher\ benefit\ package\ provided|our\ skateboarding\ voucher\ benefits|skateboarding\-voucher\ benefit\ for\ staff|skateboarding\-voucher\ benefits\ for\ staff|skateboarding\-voucher\ benefit\ for\ employees|skateboarding\-voucher\ benefit\ for\ team|skateboarding\-voucher\ benefit\ for\ all\ employees|skateboarding\-voucher\ benefit\ for\ all\ staff|skateboarding\ voucher\ benefit\ for\ contractors|skateboarding\ voucher\ benefits\ for\ contractors|skateboarding\ voucher\ benefit\ scheme|skateboarding\ voucher\ benefits\ scheme|a\ skateboarding\-voucher\-benefit|a\ skateboarding\-voucher\ benefit|a\ skateboarding\ voucher\-benefit|the\ skateboarding\-voucher\-benefit|the\ skateboarding\-voucher\ benefits|the\ skateboarding\ voucher\-benefits|the\ skateboarding\-voucher\-benefits|skateboarding\-voucher\ benefits\ programs|skateboarding\-voucher\-benefits\ programs|skateboarding\ voucher\-benefits\ programs|annual\ skateboarding\ voucher\ benefit|annual\ skateboarding\ voucher\ benefits|annual\ skateboarding\ voucher\ benefit\ program|annual\ skateboarding\ voucher\ benefit\ plan|skateboarding\ voucher\ benefit\ for\ interns|skateboarding\ voucher\ benefits\ for\ interns|skateboarding\ voucher\ benefit\ program\ for\ interns|generous\ skateboarding\ voucher\ benefit|generous\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ for\ you|skateboarding\ voucher\ benefits\ for\ you|with\ a\ skateboarding\ voucher\ benefit|with\ a\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ program\ for\ team|skateboarding\ voucher\ benefits\ program\ for\ team|skateboarding\ voucher\ benefit\ plan\ for\ team|skateboarding\ voucher\ benefits\ plan\ for\ team|skateboarding\ voucher\ benefit\ program\ for\ the\ team|skateboarding\ voucher\ benefit\ plan\ for\ the\ team|skateboarding\ voucher\ benefit\ program\ for\ our\ team|skateboarding\ voucher\ benefit\ plan\ for\ our\ team|skateboarding\ voucher\ benefit\ package\ for\ team|skateboarding\ voucher\ benefits\ package\ for\ team|skateboarding\ voucher\ benefit\ programs\ for\ team|skateboarding\ voucher\ benefit\ plans\ for\ team|skateboarding\ voucher\ benefit\ for\ new\ hires|skateboarding\ voucher\ benefits\ for\ new\ hires|skateboarding\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ skateboarding\ voucher\ benefit|quarterly\ skateboarding\ voucher\ benefits|quarterly\ skateboarding\ voucher\ benefit\ program|quarterly\ skateboarding\ voucher\ benefit\ plan|skateboarding\ vouchers\ benefit|skateboarding\ vouchers\ benefits|skateboarding\ voucher\ benefit\ monthly|skateboarding\ voucher\ benefits\ monthly|wellness\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\.\.\.|skateboarding\ voucher\ benefit\ program\ for\ all\ employees|skateboarding\ voucher\ benefit\ plan\ for\ all\ staff|skateboarding\ voucher\ benefit\ package\ for\ employees|skateboarding\ voucher\ benefit\ program\ for\ contractors|skateboarding\ voucher\ benefit\ scheme\ for\ employees|skateboarding\ voucher\ benefit\ for\ all\ team\ members|skateboarding\ voucher\ benefit\ available\ for\ employees|skateboarding\ voucher\ benefit\ included\ for\ staff|skateboarding\ voucher\ benefit\ stipend|skateboarding\ voucher\ benefit\ of\ \$100|skateboarding\ voucher\ benefits\ program\ for\ all\ employees|skateboarding\ voucher\ benefits\ plan\ for\ all\ staff|weekly\ skateboarding\ voucher\ benefit|weekly\ skateboarding\ voucher\ benefits|daily\ skateboarding\ voucher\ benefit|daily\ skateboarding\ voucher\ benefits|generous\ skateboarding\ voucher\ benefit\ program|generous\ skateboarding\ voucher\ benefits\ program|generous\ skateboarding\ voucher\ benefit\ plan|generous\ skateboarding\ voucher\ benefit\ package|monthly\ skateboarding\ voucher\ benefit\ package|monthly\ skateboarding\ voucher\ benefits\ package|annual\ skateboarding\ voucher\ benefit\ package|quarterly\ skateboarding\ voucher\ benefit\ package|weekly\ skateboarding\ voucher\ benefit\ package|monthly\ skateboarding\ voucher\ stipend\ benefit|skateboarding\ voucher\ benefit\ entitlement|skateboarding\ voucher\ benefits\ entitlement|skateboarding\ voucher\ benefit\ offer|skateboarding\ voucher\ benefits\ offer|skateboarding\ voucher\ benefit\ perk|skateboarding\ voucher\ benefits\ perk|skateboarding\ voucher\ benefit\ available\ for\ staff|skateboarding\ voucher\ benefit\ \(included\)|skateboarding\ voucher\ benefits\ \(included\)|free\ skateboarding\ voucher\ benefit\ for\ staff|free\ skateboarding\ voucher\ benefits\ for\ staff|free\ skateboarding\ voucher\ benefit\ for\ employees|free\ skateboarding\ voucher\ benefits\ for\ employees|free\ skateboarding\ voucher\ benefit\ for\ team|free\ skateboarding\ voucher\ benefit\ for\ all\ staff|free\ skateboarding\ voucher\ benefit\ for\ our\ staff|free\ skateboarding\ voucher\ benefit\ for\ our\ team|our\ skateboarding\ voucher\ benefit\ program|our\ skateboarding\ voucher\ benefits\ program|our\ skateboarding\ voucher\ benefit\ plan|our\ skateboarding\ voucher\ benefits\ plan|our\ skateboarding\ voucher\ benefit\ package|our\ skateboarding\ voucher\ benefits\ package|your\ skateboarding\ voucher\ benefit\ program|your\ skateboarding\ voucher\ benefit\ plan|skateboarding\ voucher\ benefit\ for\ remote\ staff|skateboarding\ voucher\ benefits\ for\ remote\ staff|skateboarding\ voucher\ benefit\ for\ remote\ employees|skateboarding\ voucher\ benefits\ for\ remote\ employees|skateboarding\ voucher\ benefit\ for\ remote\ team|skateboarding\ voucher\ benefit\ for\ remote\ workers|skateboarding\ voucher\ benefit\ for\ remote\ team\ members|remote\ skateboarding\ voucher\ benefit|remote\ skateboarding\ voucher\ benefits|remote\ skateboarding\ voucher\ benefit\ program|skateboarding\ voucher\ benefit\ for\ hybrid\ staff|skateboarding\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\ for\ on\-site\ staff|staff\ skateboarding\ voucher\ benefit|staff\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ schemes|skateboarding\ voucher\ benefits\ schemes|skateboarding\ voucher\ benefit\ of\ \$50|skateboarding\ voucher\ benefits\ of\ \$50|skateboarding\ voucher\ benefit\ of\ \$25|skateboarding\ voucher\ benefit\ of\ \$200|monthly\ free\ skateboarding\ voucher\ benefits|free\ monthly\ skateboarding\ voucher\ benefit\ program|with\ skateboarding\ voucher\ benefits|with\ the\ skateboarding\ voucher\ benefit|with\ the\ skateboarding\ voucher\ benefits|our\ skateboarding\ voucher\ benefit\ for\ staff|our\ skateboarding\ voucher\ benefits\ for\ staff|our\ skateboarding\ voucher\ benefit\ for\ employees|our\ skateboarding\ voucher\ benefit\ for\ team|your\ skateboarding\ voucher\ benefit\ for\ staff|skateboarding\ voucher\ benefits\ provided|skateboarding\ voucher\ benefit\ provided\ for\ staff|weekly\ skateboarding\ voucher\ benefit\ program|weekly\ skateboarding\ voucher\ benefits\ program|weekly\ skateboarding\ voucher\ benefit\ plan|daily\ skateboarding\ voucher\ benefit\ program|skateboarding\ voucher\ benefit\ for\ part\-timers|skateboarding\ voucher\ benefits\ for\ part\-timers|skateboarding\ voucher\ benefit\ for\ part\-time\ staff|skateboarding\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ skateboarding\ voucher\ benefit|complimentary\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ for\ vendors|skateboarding\ voucher\ benefits\ for\ vendors|skateboarding\ voucher\ benefit\ onsite|skateboarding\ voucher\ benefits\ onsite|skateboarding\ voucher\ benefit\ on\-site|skateboarding\ voucher\ benefit\ for\ seasonal\ staff|skateboarding\ voucher\ benefits\ for\ seasonal\ staff|skateboarding\ voucher\ benefit\ for\ temporary\ staff|skateboarding\ voucher\ benefits\ for\ temporary\ staff|skateboarding\ voucher\ benefit\ for\ contract\ staff|skateboarding\ voucher\ benefits\ for\ contract\ staff|skateboarding\ voucher\ benefits\ for\ on\-site\ staff|skateboarding\ voucher\ benefits\ for\ on\-site\ employees|skateboarding\ voucher\ benefits\ for\ hybrid\ staff|skateboarding\ voucher\ benefits\ for\ hybrid\ employees|skateboarding\ voucher\ benefit\ for\ hybrid\ team|skateboarding\ voucher\ benefits\ for\ hybrid\ team|skateboarding\ voucher\ benefits\ for\ remote\ workers|skateboarding\ voucher\ benefit\ for\ on\-site\ team|skateboarding\ voucher\ benefits\ for\ on\-site\ team|skateboarding\ voucher\ benefit\ for\ on\-site\ workers|skateboarding\ voucher\ benefits\ for\ on\-site\ workers|skateboarding\ voucher\ benefit\ included\ for\ everyone|skateboarding\ voucher\ benefits\ included\ for\ everyone|skateboarding\ voucher\ benefit\ \(free\)|skateboarding\ voucher\ benefits\ \(free\)|skateboarding\ voucher\ benefit\ for\ seasonal\ employees|skateboarding\ voucher\ benefit\ for\ temporary\ employees|seasonal\ skateboarding\ voucher\ benefit|temporary\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\ for\ seasonal\ workers|skateboarding\ voucher\ benefits\ for\ seasonal\ workers|skateboarding\ voucher\ benefit\ for\ contract\ workers|skateboarding\ voucher\ benefits\ for\ contract\ workers|skateboarding\ voucher\ benefit\ for\ hybrid\ workers|skateboarding\ voucher\ benefits\ for\ hybrid\ workers|skateboarding\ voucher\ benefit\ for\ all\ workers|skateboarding\ voucher\ benefits\ for\ all\ workers|skateboarding\ voucher\ benefit\ options|skateboarding\ voucher\ benefits\ options|skateboarding\ voucher\ benefit\ option|skateboarding\ voucher\ benefit\ for\ volunteers|skateboarding\ voucher\ benefits\ for\ volunteers|skateboarding\ voucher\ benefits\?|skateboarding\ voucher\ benefits:|skateboarding\ voucher\ benefits\.|skateboarding\ voucher\ benefits!|skateboarding\ voucher\ benefits\)|skateboarding\ voucher\ benefit\ included\ for\ all|employees\ skateboarding\ voucher\ benefit|employees\ skateboarding\ voucher\ benefits|a\ skateboarding\ voucher\ benefit\ for\ employees|a\ skateboarding\ voucher\ benefit\ for\ staff|the\ skateboarding\ voucher\ benefit\ for\ employees|the\ skateboarding\ voucher\ benefit\ for\ staff|skateboarding\ voucher\ benefit\ for\ the\ whole\ team|skateboarding\ voucher\ benefits\ for\ the\ whole\ team|skateboarding\ voucher\ benefit\ for\ everybody|skateboarding\ voucher\ benefits\ for\ everybody|paid\ skateboarding\ voucher\ benefit|paid\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ reimbursement|skateboarding\ voucher\ benefits\ reimbursement|skateboarding\ voucher\ benefit\ for\ new\ staff|skateboarding\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ skateboarding\ voucher\ benefit|includes\ generous\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\ for\ new\ employees|skateboarding\ voucher\ benefits\ for\ new\ employees|skateboarding\ voucher\ benefit\ for\ all|skateboarding\ voucher\ benefits\ for\ all|skateboarding\ voucher\ benefit\ for\ the\ staff|skateboarding\ voucher\ benefits\ for\ the\ staff|skateboarding\ voucher\ benefit\ for\ the\ employees|skateboarding\ voucher\ benefits\ for\ the\ employees|skateboarding\ voucher\ benefit\ for\ people|skateboarding\ voucher\ benefits\ for\ people|skateboarding\ voucher\ benefit\ for\ the\ office|skateboarding\ voucher\ benefits\ for\ the\ office|offers\ skateboarding\ voucher\ benefit|offers\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ at\ no\ cost|skateboarding\ voucher\ benefits\ at\ no\ cost|skateboarding\ voucher\ benefit\ annually|skateboarding\ voucher\ benefits\ annually|skateboarding\ voucher\ benefit\ yearly|skateboarding\ voucher\ benefits\ yearly|skateboarding\ voucher\ benefit\ for\ staff\ members|skateboarding\ voucher\ benefits\ for\ staff\ members|skateboarding\ voucher\ benefit\ of\ \$75|skateboarding\ voucher\ benefit\ of\ \$150|skateboarding\ voucher\ benefit\ of\ \$1000|yearly\ skateboarding\ voucher\ benefit|yearly\ skateboarding\ voucher\ benefits|we\ offer\ a\ skateboarding\ voucher\ benefit|we\ offer\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\ applies|skateboarding\ voucher\ benefits\ apply|skateboarding\ voucher\ benefit\ eligibility|skateboarding\ voucher\ benefits\ eligibility|skateboarding\ voucher\ benefit\ for\ freelancers|skateboarding\ voucher\ benefits\ for\ freelancers|skateboarding\ voucher\ benefit\ for\ gig\ workers|skateboarding\ voucher\ benefit\ for\ shift\ workers|skateboarding\ voucher\ benefit\ for\ night\ staff|skateboarding\ voucher\ benefit\ for\ weekend\ staff|skateboarding\ voucher\ benefit\ for\ hourly\ staff|skateboarding\ voucher\ benefit\ for\ managers|skateboarding\ voucher\ benefit\ for\ directors|skateboarding\ voucher\ benefit\ for\ drivers|skateboarding\ voucher\ benefit\ for\ nurses|skateboarding\ voucher\ benefit\ for\ trainees|skateboarding\ voucher\ benefit\ for\ part\-time\ workers|skateboarding\ voucher\ benefits\ for\ part\-time\ workers|skateboarding\ voucher\ benefit\ for\ full\-time\ workers|skateboarding\ voucher\ benefits\ for\ full\-time\ workers|skateboarding\ voucher\ benefit\ for\ our\ contractors|skateboarding\ voucher\ benefits\ for\ our\ contractors|skateboarding\ voucher\ benefit\ of\ \$250|skateboarding\ voucher\ benefit\ of\ \$300|skateboarding\ voucher\ benefit\ worth\ \$100|skateboarding\ voucher\ benefit\ worth\ \$500|skateboarding\ voucher\ benefit\ up\ to\ \$100|skateboarding\ voucher\ benefits\ up\ to\ \$100|skateboarding\ voucher\ benefit\ \(monthly\)|skateboarding\ voucher\ benefits\ \(monthly\)|skateboarding\ voucher\ benefit\ \(remote\)|skateboarding\ voucher\ benefit\ \(for\ employees\)|skateboarding\ voucher\ benefit\ for\ everyone|skateboarding\ voucher\ benefits\ for\ everyone|skateboarding\ voucher\ benefit\ subsidy|skateboarding\ voucher\ benefit\ discount|skateboarding\ voucher\ benefit\ voucher|subsidized\ skateboarding\ voucher\ benefit|subsidized\ skateboarding\ voucher\ benefits|company\ skateboarding\ voucher\ benefit|company\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ –\ program|skateboarding\ voucher\ benefit\ –\ included|skateboarding\ voucher\ benefit!!|skateboarding\ voucher\ benefits!!|skateboarding\ voucher\ benefit!\?|skateboarding\ voucher\ benefit\ for\ students|skateboarding\ voucher\ benefits\ for\ students|skateboarding\ voucher\ benefit\ for\ learners|skateboarding\ voucher\ benefits\ for\ learners|skateboarding\ voucher\ benefit\ for\ pupils|skateboarding\ voucher\ benefit\ for\ teachers|skateboarding\ voucher\ benefit\ for\ parents|skateboarding\ voucher\ benefit\ for\ graduates|skateboarding\ voucher\ benefit\ for\ alumni|skateboarding\ voucher\ benefit\ for\ a\ student|student\ skateboarding\ voucher\ benefit|student\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ credit|skateboarding\ voucher\ benefits\ credit|skateboarding\ voucher\ benefit\ credits|skateboarding\ voucher\ benefit\ worth\ \$250|skateboarding\ voucher\ benefits\ worth\ \$250|skateboarding\ voucher\ benefit\ worth\ \$50|skateboarding\ voucher\ benefit\ worth\ \$200|skateboarding\ voucher\ benefit\ worth\ \$75|skateboarding\ voucher\ benefit\ worth\ \$150|skateboarding\ voucher\ benefit\ of\ \$500|skateboarding\ voucher\ benefits\ of\ \$500|skateboarding\ voucher\ benefit\ up\ to\ \$250|skateboarding\ voucher\ benefits\ up\ to\ \$250|skateboarding\ voucher\ benefit\ allowance|skateboarding\ voucher\ benefits\ allowance|skateboarding\ voucher\ benefit\ cashback|skateboarding\ voucher\ benefit\ rebate|skateboarding\ voucher\ benefit\ refund|skateboarding\ voucher\ benefit\-programs|skateboarding\ voucher\ benefits\-programs|skateboarding\ voucher\ benefit\-plans|skateboarding\ voucher\ benefit\-packages|skateboarding\ voucher\ benefit–program|skateboarding\ voucher\ benefit–programs|skateboarding\ voucher\ benefit–plan|skateboarding\ voucher\ benefit–plans|skateboarding\ voucher\ benefit–package|skateboarding\ voucher\ benefit–packages|skateboarding\ voucher\ benefits–program|skateboarding\ voucher\ benefits–programs|skateboarding\ voucher\ benefit—program|skateboarding\ voucher\ benefit—programs|skateboarding\ voucher\ benefit—plan|skateboarding\ voucher\ benefit—package|skateboarding\ voucher\ benefit\ \(staff\)|skateboarding\ voucher\ benefits\ \(staff\)|skateboarding\ voucher\ benefit\ \(employees\)|skateboarding\ voucher\ benefit\ \(team\)|skateboarding\ voucher\ benefit\ \(all\ staff\)|skateboarding\ voucher\ benefit\ \(everyone\)|skateboarding\ voucher\ benefit\ \(for\ staff\)|no\ skateboarding\ voucher\ benefit|no\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ policy|skateboarding\ voucher\ benefits\ policy|skateboarding\ voucher\ benefit\ policies|skateboarding\ voucher\ benefit\ for\ colleagues|skateboarding\ voucher\ benefits\ for\ colleagues|skateboarding\ voucher\ benefit\ for\ teammates|skateboarding\ voucher\ benefits\ for\ teammates|skateboarding\ voucher\ benefit\ for\ personnel|skateboarding\ voucher\ benefits\ for\ personnel|skateboarding\ voucher\ benefits–plan|skateboarding\ voucher\ benefits–plans|skateboarding\ voucher\ benefits–package|skateboarding\ voucher\ benefits–packages|skateboarding\ voucher\ benefits—program|skateboarding\ voucher\ benefits—programs|skateboarding\ voucher\ benefits—plan|skateboarding\ voucher\ benefits—plans|skateboarding\ voucher\ benefits—package|skateboarding\ voucher\ benefits—packages|skateboarding\ voucher\ benefit—plans|skateboarding\ voucher\ benefit—packages|skateboarding\ voucher\ benefit\-perk|skateboarding\ voucher\ benefit\-perks|skateboarding\ voucher\ benefits\-perk|skateboarding\ voucher\ benefit\-scheme|skateboarding\ voucher\ benefit\-schemes|skateboarding\ voucher\ benefit\-option|skateboarding\ voucher\ benefit\-options|skateboarding\ voucher\ benefit\-policy|skateboarding\ voucher\ benefit\-policies|skateboarding\ voucher\ benefit\-entitlement|skateboarding\ voucher\ benefit\-reimbursement|skateboarding\ voucher\ benefit\-stipend|skateboarding\ voucher\ benefit\-allowance|a\ skateboarding\ voucher\ benefit\ plan|a\ skateboarding\ voucher\ benefit\ plans|a\ skateboarding\ voucher\ benefit\ package|a\ skateboarding\ voucher\ benefit\ packages|a\ skateboarding\ voucher\ benefits\ plan|a\ skateboarding\ voucher\ benefits\ package|a\ skateboarding\ voucher\ benefit\ perk|a\ skateboarding\ voucher\ benefit\ scheme|a\ skateboarding\ voucher\ benefit\ policy|the\ skateboarding\ voucher\ benefit\ plan|the\ skateboarding\ voucher\ benefit\ package|the\ skateboarding\ voucher\ benefits\ plan|the\ skateboarding\ voucher\ benefits\ package|the\ skateboarding\ voucher\ benefit\ perk|the\ skateboarding\ voucher\ benefit\ scheme|skateboarding\ voucher\ benefit\ today|skateboarding\ voucher\ benefits\ today|skateboarding\ voucher\ benefit\ now|skateboarding\ voucher\ benefits\ now|skateboarding\ voucher\ benefit\ plan\ today|skateboarding\ voucher\ benefit\ program\ today|skateboarding\ voucher\ benefit\ of\ \$400|skateboarding\ voucher\ benefits\ of\ \$400|skateboarding\ voucher\ benefit\ worth\ \$400|skateboarding\ voucher\ benefits\ worth\ \$400|skateboarding\ voucher\ benefit\ up\ to\ \$400|skateboarding\ voucher\ benefits\ up\ to\ \$400|skateboarding\ voucher\ benefit\ of\ \$600|skateboarding\ voucher\ benefits\ of\ \$600|skateboarding\ voucher\ benefit\ worth\ \$600|skateboarding\ voucher\ benefits\ worth\ \$600|skateboarding\ voucher\ benefit\ up\ to\ \$600|skateboarding\ voucher\ benefits\ up\ to\ \$600|skateboarding\ voucher\ benefit\ of\ \$800|skateboarding\ voucher\ benefits\ of\ \$800|skateboarding\ voucher\ benefit\ worth\ \$800|skateboarding\ voucher\ benefits\ worth\ \$800|skateboarding\ voucher\ benefit\ up\ to\ \$800|skateboarding\ voucher\ benefits\ up\ to\ \$800|skateboarding\ voucher\ benefit\ for\ dads|skateboarding\ voucher\ benefits\ for\ dads|skateboarding\ voucher\ benefit\ for\ fathers|skateboarding\ voucher\ benefits\ for\ fathers|skateboarding\ voucher\ benefits\ for\ parents|skateboarding\ voucher\ benefit\ for\ crew|skateboarding\ voucher\ benefits\ for\ crew|skateboarding\ voucher\ benefit\ for\ aides|skateboarding\ voucher\ benefits\ for\ aides|skateboarding\ voucher\ benefit\ for\ temps|skateboarding\ voucher\ benefits\ for\ temps|skateboarding\ voucher\ benefit\ for\ helpers|skateboarding\ voucher\ benefits\ for\ helpers|skateboarding\ voucher\ benefit\ for\ apprentices|skateboarding\ voucher\ benefits\ for\ apprentices|skateboarding\ voucher\ benefit\ for\ applicants|skateboarding\ voucher\ benefits\ for\ applicants|skateboarding\ voucher\ benefit\ for\ candidates|skateboarding\ voucher\ benefits\ for\ candidates|skateboarding\ voucher\ benefit\ for\ executives|skateboarding\ voucher\ benefits\ for\ executives|skateboarding\ voucher\ benefit\ bonus|skateboarding\ voucher\ benefits\ bonus|skateboarding\ voucher\ benefit\ grant|skateboarding\ voucher\ benefits\ grant|skateboarding\ voucher\ benefit\ points|skateboarding\ voucher\ benefits\ points|skateboarding\ voucher\ benefit\ reward|skateboarding\ voucher\ benefits\ reward|skateboarding\ voucher\ benefit\ coverage|skateboarding\ voucher\ benefits\ coverage|skateboarding\ voucher\ benefit\ fund|skateboarding\ voucher\ benefits\ fund|skateboarding\ voucher\ benefit\ support|skateboarding\ voucher\ benefits\ support|additional\ skateboarding\ voucher\ benefit|additional\ skateboarding\ voucher\ benefits|extra\ skateboarding\ voucher\ benefit|extra\ skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit\ \$400|skateboarding\ voucher\ benefits\ \$400|skateboarding\ voucher\ benefit\ \$600|skateboarding\ voucher\ benefits\ \$600|skateboarding\ voucher\ benefit\ \$800|skateboarding\ voucher\ benefits\ \$800|skateboarding\ voucher\ benefit\ \$900|skateboarding\ voucher\ benefits\ \$900|skateboarding\ voucher\ benefit\ of\ \$900|skateboarding\ voucher\ benefits\ of\ \$900|skateboarding\ voucher\ benefit\ worth\ \$900|skateboarding\ voucher\ benefits\ worth\ \$900|skateboarding\ voucher\ benefit\ up\ to\ \$900|skateboarding\ voucher\ benefits\ up\ to\ \$900|skateboarding\ voucher\ benefit\ for\ moms|skateboarding\ voucher\ benefits\ for\ moms|skateboarding\ voucher\ benefit\ for\ mothers|skateboarding\ voucher\ benefits\ for\ mothers|skateboarding\ voucher\ benefit\ for\ kids|skateboarding\ voucher\ benefits\ for\ kids|skateboarding\ voucher\ benefit\ for\ children|skateboarding\ voucher\ benefits\ for\ children|skateboarding\ voucher\ benefit\ for\ seniors|skateboarding\ voucher\ benefits\ for\ seniors|skateboarding\ voucher\ benefit\ for\ retirees|skateboarding\ voucher\ benefits\ for\ retirees|skateboarding\ voucher\ benefit\ for\ veterans|skateboarding\ voucher\ benefits\ for\ veterans|skateboarding\ voucher\ benefit\ for\ spouses|skateboarding\ voucher\ benefits\ for\ spouses|skateboarding\ voucher\ benefit\ for\ partners|skateboarding\ voucher\ benefits\ for\ partners|skateboarding\ voucher\ benefit\ for\ families|skateboarding\ voucher\ benefits\ for\ families|skateboarding\ voucher\ benefit\ for\ dependents|skateboarding\ voucher\ benefits\ for\ dependents|skateboarding\ voucher\ benefit\ card|skateboarding\ voucher\ benefits\ card|skateboarding\ voucher\ benefit\ pass|skateboarding\ voucher\ benefits\ pass|skateboarding\ voucher\ benefit\ access|skateboarding\ voucher\ benefits\ access|skateboarding\ voucher\ benefit\ entry|skateboarding\ voucher\ benefits\ entry|skateboarding\ voucher\ benefit\ \$1000|skateboarding\ voucher\ benefits\ \$1000|skateboarding\ voucher\ benefit\ worth\ \$1000|skateboarding\ voucher\ benefits\ worth\ \$1000|skateboarding\ voucher\ benefit\ up\ to\ \$1000|skateboarding\ voucher\ benefits\ up\ to\ \$1000|skateboarding\ voucher\ benefit\ \$125|skateboarding\ voucher\ benefits\ \$125|skateboarding\ voucher\ benefit\ \$175|skateboarding\ voucher\ benefits\ \$175|skateboarding\ voucher\ benefit\ for\ grandparents|skateboarding\ voucher\ benefits\ for\ grandparents|skateboarding\ voucher\ benefit\ for\ toddlers|skateboarding\ voucher\ benefits\ for\ toddlers|skateboarding\ voucher\ benefit\ for\ infants|skateboarding\ voucher\ benefits\ for\ infants|skateboarding\ voucher\ benefit\ for\ babies|skateboarding\ voucher\ benefits\ for\ babies|skateboarding\ voucher\ benefit\ for\ teens|skateboarding\ voucher\ benefits\ for\ teens|skateboarding\ voucher\ benefit\ for\ teenagers|skateboarding\ voucher\ benefits\ for\ teenagers|skateboarding\ voucher\ benefit\ for\ adults|skateboarding\ voucher\ benefits\ for\ adults|skateboarding\ voucher\ benefit\ for\ women|skateboarding\ voucher\ benefits\ for\ women|skateboarding\ voucher\ benefit\ for\ men|skateboarding\ voucher\ benefits\ for\ men|skateboarding\ voucher\ benefit\ for\ girls|skateboarding\ voucher\ benefits\ for\ girls|skateboarding\ voucher\ benefit\ for\ boys|skateboarding\ voucher\ benefits\ for\ boys|skateboarding\ voucher\ benefit\ ticket|skateboarding\ voucher\ benefits\ ticket|skateboarding\ voucher\ benefits\ voucher|skateboarding\ voucher\ benefit\ membership|skateboarding\ voucher\ benefits\ membership|skateboarding\ voucher\ benefit\ subscription|skateboarding\ voucher\ benefits\ subscription|skateboarding\ voucher\ benefit\ \$1500|skateboarding\ voucher\ benefits\ \$1500|skateboarding\ voucher\ benefit\ worth\ \$1500|skateboarding\ voucher\ benefits\ worth\ \$1500|skateboarding\ voucher\ benefit\ up\ to\ \$1500|skateboarding\ voucher\ benefits\ up\ to\ \$1500|skateboarding\ voucher\ benefit\ \$225|skateboarding\ voucher\ benefits\ \$225|skateboarding\ voucher\ benefit\ \$275|skateboarding\ voucher\ benefits\ \$275|skateboarding\ voucher\ benefit\ is\ included|skateboarding\ voucher\ benefits\ are\ included|skateboarding\ voucher\ benefit\ is\ provided|skateboarding\ voucher\ benefits\ are\ provided|skateboarding\ voucher\ benefit\ \-\ included|skateboarding\ voucher\ benefits\ \-\ included|skateboarding\ voucher\ benefit\ \-\ provided|skateboarding\ voucher\ benefits\ \-\ provided|a\ monthly\ skateboarding\ voucher\ benefit|a\ monthly\ skateboarding\ voucher\ benefits|the\ monthly\ skateboarding\ voucher\ benefit|skateboarding\ voucher\ benefit\ per\ month|skateboarding\ voucher\ benefits\ per\ month|skateboarding\ voucher\ benefit\ per\ year|skateboarding\ voucher\ benefits\ per\ year|skateboarding\ voucher\ benefit\ \(worth\ \$100\)|skateboarding\ voucher\ benefits\ \(worth\ \$100\)|skateboarding\ voucher\ benefit\ \&\ more|skateboarding\ voucher\ benefits\ \&\ more|skateboarding\ voucher\ benefit\ from\ day\ one|skateboarding\ voucher\ benefits\ from\ day\ one|skateboarding\ voucher\ benefit\ for\ every\ employee|skateboarding\ voucher\ benefits\ for\ every\ employee|skateboarding\ voucher\ benefit\ for\ each\ employee|skateboarding\ voucher\ benefits\ for\ each\ employee|skateboarding\ voucher\ benefit\ for\ every\ worker|skateboarding\ voucher\ benefits\ for\ every\ worker|skateboarding\ voucher\ benefit\ for\ each\ worker|skateboarding\ voucher\ benefits\ for\ each\ worker|skateboarding\ voucher\ benefit\ for\ employee|skateboarding\ voucher\ benefits\ for\ employee|skateboarding\ voucher\ benefit\ for\ worker|skateboarding\ voucher\ benefits\ for\ worker|skateboarding\ voucher\ benefit\ for\ all\ the\ staff|skateboarding\ voucher\ benefits\ for\ all\ the\ staff|skateboarding\ voucher\ benefit\ for\ all\ the\ employees|skateboarding\ voucher\ benefits\ for\ all\ the\ employees|skateboarding\ voucher\ benefit\ perks|skateboarding\ voucher\ benefits\ perks|skateboarding\ voucher\ benefit\ weekly|skateboarding\ voucher\ benefits\ weekly|skateboarding\ voucher\ benefit\ \$700|skateboarding\ voucher\ benefits\ \$700|skateboarding\ voucher\ benefit\ \$500|skateboarding\ voucher\ benefits\ \$500|skateboarding\ voucher\ benefit\ worth\ \$950|skateboarding\ voucher\ benefits\ worth\ \$950|skateboarding\ voucher\ benefit\ worth\ \$700|skateboarding\ voucher\ benefits\ worth\ \$700|skateboarding\ voucher\ benefit\ up\ to\ \$700|skateboarding\ voucher\ benefits\ up\ to\ \$700|skateboarding\ voucher\ benefit\ for\ sons|skateboarding\ voucher\ benefits\ for\ sons|skateboarding\ voucher\ benefit\ for\ daughters|skateboarding\ voucher\ benefits\ for\ daughters|skateboarding\ voucher\ benefit\ for\ siblings|skateboarding\ voucher\ benefits\ for\ siblings|skateboarding\ voucher\ benefit\ for\ brothers|skateboarding\ voucher\ benefits\ for\ brothers|skateboarding\ voucher\ benefit\ for\ sisters|skateboarding\ voucher\ benefits\ for\ sisters|skateboarding\ voucher\ benefit\ for\ husbands|skateboarding\ voucher\ benefits\ for\ husbands|skateboarding\ voucher\ benefit\ for\ wives|skateboarding\ voucher\ benefits\ for\ wives|skateboarding\ voucher\ benefit\ for\ grandchildren|skateboarding\ voucher\ benefits\ for\ grandchildren|skateboarding\ voucher\ benefit\ for\ nieces|skateboarding\ voucher\ benefits\ for\ nieces|skateboarding\ voucher\ benefit\ for\ nephews|skateboarding\ voucher\ benefits\ for\ nephews|skateboarding\ voucher\ benefit\ for\ uncles|skateboarding\ voucher\ benefits\ for\ uncles|skateboarding\ voucher\ benefit\ for\ aunts|skateboarding\ voucher\ benefits\ for\ aunts|skateboarding\ voucher\ benefit\ for\ cousins|skateboarding\ voucher\ benefits\ for\ cousins|skateboarding\ voucher\ benefit\ wallet|skateboarding\ voucher\ benefits\ wallet|skateboarding\ voucher\ benefit\ gift|skateboarding\ voucher\ benefits\ gift|skateboarding\ voucher\ benefit\ coupon|skateboarding\ voucher\ benefits\ coupon|skateboarding\ voucher\ benefit\ deal|skateboarding\ voucher\ benefits\ deal|skateboarding\ voucher\ benefit\ credit\ card|skateboarding\ voucher\ benefits\ credit\ card|skateboarding\ voucher\ benefit\ gift\ card|skateboarding\ voucher\ benefits\ gift\ card|skateboarding\ voucher\ benefit\ \$2000|skateboarding\ voucher\ benefits\ \$2000|skateboarding\ voucher\ benefit\ worth\ \$2000|skateboarding\ voucher\ benefits\ worth\ \$2000|skateboarding\ voucher\ benefit\ up\ to\ \$2000|skateboarding\ voucher\ benefits\ up\ to\ \$2000|skateboarding\ voucher\ benefit\ \$325|skateboarding\ voucher\ benefits\ \$325|skateboarding\ voucher\ benefit\ \$375|skateboarding\ voucher\ benefits\ \$375|skateboarding\ voucher\ benefit…|skateboarding\ voucher\ benefits…|skateboarding\ voucher\ benefit\ …|skateboarding\ voucher\ benefits\ …|skateboarding\ voucher\ benefit\-|skateboarding\ voucher\ benefits\-|skateboarding\ voucher\ benefit\ \-|skateboarding\ voucher\ benefits\ \-|skateboarding\ voucher\ benefit–|skateboarding\ voucher\ benefits–|skateboarding\ voucher\ benefit—|skateboarding\ voucher\ benefits—|skateboarding\ voucher\ benefit\ wallet\ for\ employees|skateboarding\ voucher\ benefits\ wallet\ for\ employees|skateboarding\ voucher\ benefit\ wallet\ for\ staff|skateboarding\ voucher\ benefits\ wallet\ for\ staff|skateboarding\ voucher\ benefit\ for\ in\-laws|skateboarding\ voucher\ benefits\ for\ in\-laws|skateboarding\ voucher\ benefit\ for\ stepchildren|skateboarding\ voucher\ benefits\ for\ stepchildren|skateboarding\ voucher\ benefit\ for\ stepkids|skateboarding\ voucher\ benefits\ for\ stepkids|skateboarding\ voucher\ benefit\ for\ foster\ children|skateboarding\ voucher\ benefits\ for\ foster\ children|skateboarding\ voucher\ benefit\ for\ adopted\ children|skateboarding\ voucher\ benefits\ for\ adopted\ children|skateboarding\ voucher\ benefit\ for\ godchildren|skateboarding\ voucher\ benefits\ for\ godchildren|skateboarding\ voucher\ benefit\ for\ grandsons|skateboarding\ voucher\ benefits\ for\ grandsons|skateboarding\ voucher\ benefit\ for\ granddaughters|skateboarding\ voucher\ benefits\ for\ granddaughters|skateboarding\ voucher\ benefit\ for\ great\-grandchildren|skateboarding\ voucher\ benefits\ for\ great\-grandchildren|skateboarding\ voucher\ benefit\ for\ parents\-in\-law|skateboarding\ voucher\ benefits\ for\ parents\-in\-law|skateboarding\ voucher\ benefit\ for\ mothers\-in\-law|skateboarding\ voucher\ benefits\ for\ mothers\-in\-law|skateboarding\ voucher\ benefit\ for\ fathers\-in\-law|skateboarding\ voucher\ benefits\ for\ fathers\-in\-law|skateboarding\ voucher\ benefit\ for\ sisters\-in\-law|skateboarding\ voucher\ benefits\ for\ sisters\-in\-law|skateboarding\ voucher\ benefit\ for\ brothers\-in\-law|skateboarding\ voucher\ benefits\ for\ brothers\-in\-law|skateboarding\ voucher\ benefit\ check|skateboarding\ voucher\ benefits\ check|skateboarding\ voucher\ benefit\ payout|skateboarding\ voucher\ benefits\ payout|skateboarding\ voucher\ benefit\ app|skateboarding\ voucher\ benefits\ app|skateboarding\ voucher\ benefit\ portal|skateboarding\ voucher\ benefits\ portal|skateboarding\ voucher\ benefit\ account|skateboarding\ voucher\ benefits\ account|skateboarding\ voucher\ benefit\ balance|skateboarding\ voucher\ benefits\ balance|skateboarding\ voucher\ benefit\ \$2500|skateboarding\ voucher\ benefits\ \$2500|skateboarding\ voucher\ benefit\ worth\ \$2500|skateboarding\ voucher\ benefits\ worth\ \$2500|skateboarding\ voucher\ benefit\ up\ to\ \$2500|skateboarding\ voucher\ benefits\ up\ to\ \$2500|skateboarding\ voucher\ benefit\ \$100|skateboarding\ voucher\ benefits\ \$100|skateboarding\ voucher\ benefit\ \$425|skateboarding\ voucher\ benefits\ \$425|skateboarding\ voucher\ benefit\ \$475|skateboarding\ voucher\ benefits\ \$475|skateboarding\ voucher\ benefit\ each\ month|skateboarding\ voucher\ benefits\ each\ month|skateboarding\ voucher\ benefit\ every\ month|skateboarding\ voucher\ benefits\ every\ month|skateboarding\ voucher\ benefit\ each\ year|skateboarding\ voucher\ benefits\ each\ year|skateboarding\ voucher\ benefit\ every\ year|skateboarding\ voucher\ benefits\ every\ year|skateboarding\ voucher\ benefit\ each\ week|skateboarding\ voucher\ benefits\ each\ week|skateboarding\ voucher\ benefit\ every\ week|skateboarding\ voucher\ benefits\ every\ week|skateboarding\ voucher\ benefit\ each\ day|skateboarding\ voucher\ benefits\ each\ day|skateboarding\ voucher\ benefit\ every\ day|skateboarding\ voucher\ benefits\ every\ day|skateboarding\ voucher\ benefit\ per\ week|skateboarding\ voucher\ benefits\ per\ week|skateboarding\ voucher\ benefit\ per\ day|skateboarding\ voucher\ benefits\ per\ day|skateboarding\ voucher\ benefit;|skateboarding\ voucher\ benefits;|skateboarding\ voucher\ benefit,|skateboarding\ voucher\ benefits,|skateboarding\ voucher\ benefit\ check\ for\ employees|skateboarding\ voucher\ benefits\ check\ for\ employees|skateboarding\ voucher\ benefit\ account\ for\ staff|skateboarding\ voucher\ benefits\ account\ for\ staff|free\ skateboarding\ voucher\ benefits\ for\ all\ staff|free\ skateboarding\ voucher\ benefit\ for\ all\ employees|free\ skateboarding\ voucher\ benefits\ for\ all\ employees|free\ skateboarding\ voucher\ benefits\ for\ team|free\ skateboarding\ voucher\ benefit\ for\ volunteers|free\ skateboarding\ voucher\ benefits\ for\ volunteers|free\ skateboarding\ voucher\ benefit\ for\ workers|free\ skateboarding\ voucher\ benefits\ for\ workers|free\ skateboarding\ voucher\ benefit\ for\ everyone|free\ skateboarding\ voucher\ benefits\ for\ everyone|free\ skateboarding\ voucher\ benefit\ for\ team\ members|free\ skateboarding\ voucher\ benefits\ for\ team\ members|free\ skateboarding\ voucher\ benefit\ for\ colleagues|free\ skateboarding\ voucher\ benefits\ for\ colleagues|includes\ skateboarding\ voucher\ benefit\ for\ staff|includes\ skateboarding\ voucher\ benefits\ for\ staff|includes\ skateboarding\ voucher\ benefit\ for\ employees|includes\ skateboarding\ voucher\ benefits\ for\ employees|includes\ skateboarding\ voucher\ benefit\ for\ all\ staff|includes\ skateboarding\ voucher\ benefits\ for\ all\ staff|includes\ skateboarding\ voucher\ benefit\ for\ all\ employees|includes\ skateboarding\ voucher\ benefit\ for\ team|includes\ skateboarding\ voucher\ benefits\ for\ team|includes\ skateboarding\ voucher\ benefit\ for\ volunteers|includes\ skateboarding\ voucher\ benefits\ for\ volunteers|includes\ skateboarding\ voucher\ benefit\ for\ workers|includes\ skateboarding\ voucher\ benefits\ for\ workers|includes\ skateboarding\ voucher\ benefit\ for\ everyone|includes\ skateboarding\ voucher\ benefits\ for\ everyone|includes\ skateboarding\ voucher\ benefit\ for\ team\ members|includes\ skateboarding\ voucher\ benefits\ for\ team\ members|includes\ skateboarding\ voucher\ benefit\ for\ colleagues|includes\ skateboarding\ voucher\ benefits\ for\ colleagues|with\ skateboarding\ voucher\ benefit\ for\ staff|with\ skateboarding\ voucher\ benefits\ for\ staff|with\ skateboarding\ voucher\ benefit\ for\ employees|with\ skateboarding\ voucher\ benefits\ for\ employees|with\ skateboarding\ voucher\ benefit\ for\ all\ staff|with\ skateboarding\ voucher\ benefits\ for\ all\ staff|with\ skateboarding\ voucher\ benefit\ for\ all\ employees|with\ skateboarding\ voucher\ benefits\ for\ all\ employees|with\ skateboarding\ voucher\ benefit\ for\ team|with\ skateboarding\ voucher\ benefits\ for\ team|with\ skateboarding\ voucher\ benefit\ for\ volunteers|with\ skateboarding\ voucher\ benefits\ for\ volunteers|with\ skateboarding\ voucher\ benefit\ for\ workers|with\ skateboarding\ voucher\ benefits\ for\ workers|with\ skateboarding\ voucher\ benefit\ for\ everyone|with\ skateboarding\ voucher\ benefits\ for\ everyone|with\ skateboarding\ voucher\ benefit\ for\ team\ members|with\ skateboarding\ voucher\ benefits\ for\ team\ members|with\ skateboarding\ voucher\ benefit\ for\ colleagues|with\ skateboarding\ voucher\ benefits\ for\ colleagues|our\ skateboarding\ voucher\ benefits\ for\ employees|our\ skateboarding\ voucher\ benefit\ for\ all\ staff|our\ skateboarding\ voucher\ benefits\ for\ all\ staff|our\ skateboarding\ voucher\ benefit\ for\ all\ employees|our\ skateboarding\ voucher\ benefits\ for\ all\ employees|our\ skateboarding\ voucher\ benefits\ for\ team|our\ skateboarding\ voucher\ benefit\ for\ volunteers|our\ skateboarding\ voucher\ benefits\ for\ volunteers|our\ skateboarding\ voucher\ benefit\ for\ workers|our\ skateboarding\ voucher\ benefits\ for\ workers|our\ skateboarding\ voucher\ benefit\ for\ everyone|our\ skateboarding\ voucher\ benefits\ for\ everyone|our\ skateboarding\ voucher\ benefit\ for\ team\ members|our\ skateboarding\ voucher\ benefits\ for\ team\ members|our\ skateboarding\ voucher\ benefit\ for\ colleagues|our\ skateboarding\ voucher\ benefits\ for\ colleagues|your\ skateboarding\ voucher\ benefits\ for\ staff|your\ skateboarding\ voucher\ benefit\ for\ employees|your\ skateboarding\ voucher\ benefits\ for\ employees|your\ skateboarding\ voucher\ benefit\ for\ all\ staff|your\ skateboarding\ voucher\ benefits\ for\ all\ staff|your\ skateboarding\ voucher\ benefit\ for\ all\ employees|your\ skateboarding\ voucher\ benefits\ for\ all\ employees|your\ skateboarding\ voucher\ benefit\ for\ team|your\ skateboarding\ voucher\ benefits\ for\ team|your\ skateboarding\ voucher\ benefit\ for\ volunteers|your\ skateboarding\ voucher\ benefits\ for\ volunteers|your\ skateboarding\ voucher\ benefit\ for\ workers|your\ skateboarding\ voucher\ benefits\ for\ workers|your\ skateboarding\ voucher\ benefit\ for\ everyone|your\ skateboarding\ voucher\ benefits\ for\ everyone|your\ skateboarding\ voucher\ benefit\ for\ team\ members|your\ skateboarding\ voucher\ benefits\ for\ team\ members|your\ skateboarding\ voucher\ benefit\ for\ colleagues|your\ skateboarding\ voucher\ benefits\ for\ colleagues|skateboarding\ voucher\ benefit\ for\ widows|skateboarding\ voucher\ benefits\ for\ widows|skateboarding\ voucher\ benefit\ for\ widowers|skateboarding\ voucher\ benefits\ for\ widowers|skateboarding\ voucher\ benefit\ for\ orphans|skateboarding\ voucher\ benefits\ for\ orphans|skateboarding\ voucher\ benefit\ for\ foster\ parents|skateboarding\ voucher\ benefits\ for\ foster\ parents|skateboarding\ voucher\ benefit\ for\ single\ parents|skateboarding\ voucher\ benefits\ for\ single\ parents|skateboarding\ voucher\ benefit\ for\ new\ parents|skateboarding\ voucher\ benefits\ for\ new\ parents|skateboarding\ voucher\ benefit\ for\ expecting\ mothers|skateboarding\ voucher\ benefits\ for\ expecting\ mothers|skateboarding\ voucher\ benefit\ for\ pregnant\ women|skateboarding\ voucher\ benefits\ for\ pregnant\ women|skateboarding\ voucher\ benefit\ helpline|skateboarding\ voucher\ benefits\ helpline|skateboarding\ voucher\ benefit\ hotline|skateboarding\ voucher\ benefits\ hotline|skateboarding\ voucher\ benefit\ center|skateboarding\ voucher\ benefits\ center|skateboarding\ voucher\ benefit\ centre|skateboarding\ voucher\ benefits\ centre|skateboarding\ voucher\ benefit\ office|skateboarding\ voucher\ benefits\ office|skateboarding\ voucher\ benefit\ desk|skateboarding\ voucher\ benefits\ desk|skateboarding\ voucher\ benefit\ line|skateboarding\ voucher\ benefits\ line|skateboarding\ voucher\ benefit\ \$3000|skateboarding\ voucher\ benefits\ \$3000|skateboarding\ voucher\ benefit\ worth\ \$3000|skateboarding\ voucher\ benefits\ worth\ \$3000|skateboarding\ voucher\ benefit\ up\ to\ \$3000|skateboarding\ voucher\ benefits\ up\ to\ \$3000|skateboarding\ voucher\ benefit\ \$525|skateboarding\ voucher\ benefits\ \$525|skateboarding\ voucher\ benefit\ \$575|skateboarding\ voucher\ benefits\ \$575|skateboarding\ voucher\ benefit\ twice\ a\ month|skateboarding\ voucher\ benefits\ twice\ a\ month|skateboarding\ voucher\ benefit\ twice\ a\ year|skateboarding\ voucher\ benefits\ twice\ a\ year|skateboarding\ voucher\ benefit\ once\ a\ month|skateboarding\ voucher\ benefits\ once\ a\ month|skateboarding\ voucher\ benefit\ once\ a\ year|skateboarding\ voucher\ benefits\ once\ a\ year|skateboarding\ voucher\ benefit\.\.|skateboarding\ voucher\ benefits\.\.|free\ skateboarding\-voucher\ benefit|free\ skateboarding\-voucher\ benefits|includes\ skateboarding\-voucher\ benefit|includes\ skateboarding\-voucher\ benefits|with\ skateboarding\-voucher\ benefit|with\ skateboarding\-voucher\ benefits|our\ skateboarding\-voucher\ benefit|our\ skateboarding\-voucher\ benefits|your\ skateboarding\-voucher\ benefit|your\ skateboarding\-voucher\ benefits|a\ skateboarding\-voucher\ benefits|the\ skateboarding\-voucher\ benefit|monthly\ skateboarding\-voucher\ benefit|monthly\ skateboarding\-voucher\ benefits|annual\ skateboarding\-voucher\ benefit|annual\ skateboarding\-voucher\ benefits|generous\ skateboarding\-voucher\ benefit|generous\ skateboarding\-voucher\ benefits|paid\ skateboarding\-voucher\ benefit|paid\ skateboarding\-voucher\ benefits|skateboarding\-voucher\ benefits\ for\ employees|skateboarding\-voucher\ benefits\ for\ all\ staff|skateboarding\-voucher\ benefits\ for\ all\ employees|skateboarding\-voucher\ benefits\ for\ team|skateboarding\-voucher\ benefit\ for\ volunteers|skateboarding\-voucher\ benefits\ for\ volunteers|skateboarding\-voucher\ benefit\ for\ workers|skateboarding\-voucher\ benefits\ for\ workers|skateboarding\-voucher\ benefit\ for\ everyone|skateboarding\-voucher\ benefits\ for\ everyone|skateboarding\-voucher\ benefit\ for\ team\ members|skateboarding\-voucher\ benefits\ for\ team\ members|skateboarding\-voucher\ benefit\ for\ colleagues|skateboarding\-voucher\ benefits\ for\ colleagues|skateboarding\-voucher\ benefit\ for\ contractors|skateboarding\-voucher\ benefits\ for\ contractors|skateboarding\-voucher\ benefit\ for\ interns|skateboarding\-voucher\ benefits\ for\ interns|skateboarding\-voucher\ benefit\ package|skateboarding\-voucher\ benefits\ package|skateboarding\-voucher\ benefit\ scheme|skateboarding\-voucher\ benefits\ scheme|skateboarding\-voucher\ benefit\ policy|skateboarding\-voucher\ benefits\ policy|skateboarding\-voucher\ benefit\ perk|skateboarding\-voucher\ benefits\ perk|skateboarding\-voucher\ benefit\ options|skateboarding\-voucher\ benefits\ options|skateboarding\ voucher\ benefit\ \$3500|skateboarding\ voucher\ benefits\ \$3500|skateboarding\ voucher\ benefit\ worth\ \$3500|skateboarding\ voucher\ benefits\ worth\ \$3500|skateboarding\ voucher\ benefit\ up\ to\ \$3500|skateboarding\ voucher\ benefits\ up\ to\ \$3500|skateboarding\ voucher\ benefit\ \$625|skateboarding\ voucher\ benefits\ \$625|skateboarding\ voucher\ benefit\ \$675|skateboarding\ voucher\ benefits\ \$675|skateboarding\ voucher\ benefit\ for\ stepparents|skateboarding\ voucher\ benefits\ for\ stepparents|skateboarding\ voucher\ benefit\ for\ stepmothers|skateboarding\ voucher\ benefits\ for\ stepmothers|skateboarding\ voucher\ benefit\ for\ stepfathers|skateboarding\ voucher\ benefits\ for\ stepfathers|skateboarding\ voucher\ benefit\ for\ godparents|skateboarding\ voucher\ benefits\ for\ godparents|skateboarding\ voucher\ benefit\ for\ godmothers|skateboarding\ voucher\ benefits\ for\ godmothers|skateboarding\ voucher\ benefit\ for\ godfathers|skateboarding\ voucher\ benefits\ for\ godfathers|skateboarding\ voucher\ benefit\ for\ boyfriends|skateboarding\ voucher\ benefits\ for\ boyfriends|skateboarding\ voucher\ benefit\ for\ girlfriends|skateboarding\ voucher\ benefits\ for\ girlfriends|skateboarding\ voucher\ benefit\ marketplace|skateboarding\ voucher\ benefits\ marketplace|skateboarding\ voucher\ benefit\ store|skateboarding\ voucher\ benefits\ store|skateboarding\ voucher\ benefit\ shop|skateboarding\ voucher\ benefits\ shop|skateboarding\ voucher\ benefit\ catalog|skateboarding\ voucher\ benefits\ catalog|skateboarding\ voucher\ benefit\ catalogue|skateboarding\ voucher\ benefits\ catalogue|skateboarding\ voucher\ benefit\ directory|skateboarding\ voucher\ benefits\ directory|skateboarding\ voucher\ benefit\ guide|skateboarding\ voucher\ benefits\ guide|skateboarding\ voucher\ benefit\ handbook|skateboarding\ voucher\ benefits\ handbook|skateboarding\ voucher\ benefit\ every\ other\ month|skateboarding\ voucher\ benefits\ every\ other\ month|skateboarding\ voucher\ benefit\ every\ other\ year|skateboarding\ voucher\ benefits\ every\ other\ year|skateboarding\ voucher\ benefit\ every\ other\ week|skateboarding\ voucher\ benefits\ every\ other\ week|skateboarding\ voucher\ benefit\ twice\ weekly|skateboarding\ voucher\ benefits\ twice\ weekly|skateboarding\ voucher\ benefit\ twice\ monthly|skateboarding\ voucher\ benefits\ twice\ monthly|skateboarding\ voucher\ benefit\ twice\ yearly|skateboarding\ voucher\ benefits\ twice\ yearly|skateboarding\ voucher\ benefit\ once\ weekly|skateboarding\ voucher\ benefits\ once\ weekly|skateboarding\ voucher\ benefits\.\.\.|"skateboarding\ voucher\ benefit"|"skateboarding\ voucher\ benefits"|'skateboarding\ voucher\ benefit'|'skateboarding\ voucher\ benefits'|“skateboarding\ voucher\ benefit”|“skateboarding\ voucher\ benefits”|‘skateboarding\ voucher\ benefit’|‘skateboarding\ voucher\ benefits’|\[skateboarding\ voucher\ benefit\]|\[skateboarding\ voucher\ benefits\]|\{skateboarding\ voucher\ benefit\}|\{skateboarding\ voucher\ benefits\}|«skateboarding\ voucher\ benefit»|«skateboarding\ voucher\ benefits»|\(skateboarding\ voucher\ benefit|\(skateboarding\ voucher\ benefits|\[skateboarding\ voucher\ benefit|\[skateboarding\ voucher\ benefits|skateboarding​\ voucher\ benefit|skateboarding​\ voucher\ benefits|skateboarding\ voucher\ bene​fit|skateboarding\ voucher\ bene​fits|skateboarding‌\ voucher\ benefit|skateboarding‌\ voucher\ benefits|skateboarding\ voucher\ bene‌fit|skateboarding\ voucher\ bene‌fits|skateboarding‍\ voucher\ benefit|skateboarding‍\ voucher\ benefits|skateboarding\ voucher\ bene‍fit|skateboarding\ voucher\ bene‍fits|skateboarding­\ voucher\ benefit|skateboarding­\ voucher\ benefits|skateboarding\ voucher\ bene­fit|skateboarding\ voucher\ bene­fits|skateboarding⁠\ voucher\ benefit|skateboarding⁠\ voucher\ benefits|skateboarding\ voucher\ bene⁠fit|skateboarding\ voucher\ bene⁠fits|skateboarding﻿\ voucher\ benefit|skateboarding﻿\ voucher\ benefits|skateboarding\ voucher\ bene﻿fit|skateboarding\ voucher\ bene﻿fits|skateboarding\ voucher\ benefit\ \&\ perks|skateboarding\ voucher\ benefits\ \&\ perks|skateboarding\ voucher\ benefit\ \+\ perks|skateboarding\ voucher\ benefits\ \+\ perks|skateboarding\ voucher\ benefit\ \&\ benefits|skateboarding\ voucher\ benefits\ \&\ benefits|skateboarding\ voucher\ benefit\ \+\ benefits|skateboarding\ voucher\ benefits\ \+\ benefits|skateboarding\ voucher\ benefit\ \&\ extras|skateboarding\ voucher\ benefits\ \&\ extras|skateboarding\ voucher\ benefit\ \+\ extras|skateboarding\ voucher\ benefits\ \+\ extras|plus\ skateboarding\ voucher\ benefit|plus\ skateboarding\ voucher\ benefits|plus\ skateboarding\ voucher\ benefit\ program|plus\ skateboarding\ voucher\ benefits\ program|also\ skateboarding\ voucher\ benefit|also\ skateboarding\ voucher\ benefits|also\ skateboarding\ voucher\ benefit\ program|also\ skateboarding\ voucher\ benefits\ program|our\ skateboarding\ voucher\ benefit\ scheme|our\ skateboarding\ voucher\ benefits\ scheme|our\ skateboarding\ voucher\ benefit\ perk|our\ skateboarding\ voucher\ benefits\ perk|your\ skateboarding\ voucher\ benefits\ program|your\ skateboarding\ voucher\ benefits\ plan|your\ skateboarding\ voucher\ benefit\ package|your\ skateboarding\ voucher\ benefits\ package|your\ skateboarding\ voucher\ benefit\ scheme|your\ skateboarding\ voucher\ benefits\ scheme|your\ skateboarding\ voucher\ benefit\ perk|your\ skateboarding\ voucher\ benefits\ perk|the\ skateboarding\ voucher\ benefits\ program|the\ skateboarding\ voucher\ benefits\ scheme|the\ skateboarding\ voucher\ benefits\ perk|a\ skateboarding\ voucher\ benefits\ scheme|a\ skateboarding\ voucher\ benefits\ perk|free\ skateboarding\ voucher\ benefit\ package|free\ skateboarding\ voucher\ benefits\ package|free\ skateboarding\ voucher\ benefit\ scheme|free\ skateboarding\ voucher\ benefits\ scheme|free\ skateboarding\ voucher\ benefit\ perk|free\ skateboarding\ voucher\ benefits\ perk|staff\ skateboarding\ voucher\ benefits\ program|staff\ skateboarding\ voucher\ benefit\ plan|staff\ skateboarding\ voucher\ benefits\ plan|staff\ skateboarding\ voucher\ benefit\ package|staff\ skateboarding\ voucher\ benefits\ package|staff\ skateboarding\ voucher\ benefit\ scheme|staff\ skateboarding\ voucher\ benefits\ scheme|staff\ skateboarding\ voucher\ benefit\ perk|staff\ skateboarding\ voucher\ benefits\ perk|employee\ skateboarding\ voucher\ benefits\ plan|employee\ skateboarding\ voucher\ benefit\ package|employee\ skateboarding\ voucher\ benefits\ package|employee\ skateboarding\ voucher\ benefit\ scheme|employee\ skateboarding\ voucher\ benefits\ scheme|employee\ skateboarding\ voucher\ benefit\ perk|employee\ skateboarding\ voucher\ benefits\ perk|monthly\ skateboarding\ voucher\ benefit\ scheme|monthly\ skateboarding\ voucher\ benefits\ scheme|monthly\ skateboarding\ voucher\ benefit\ perk|monthly\ skateboarding\ voucher\ benefits\ perk|annual\ skateboarding\ voucher\ benefits\ program|annual\ skateboarding\ voucher\ benefits\ plan|annual\ skateboarding\ voucher\ benefits\ package|annual\ skateboarding\ voucher\ benefit\ scheme|annual\ skateboarding\ voucher\ benefits\ scheme|annual\ skateboarding\ voucher\ benefit\ perk|annual\ skateboarding\ voucher\ benefits\ perk|generous\ skateboarding\ voucher\ benefits\ plan|generous\ skateboarding\ voucher\ benefits\ package|generous\ skateboarding\ voucher\ benefit\ scheme|generous\ skateboarding\ voucher\ benefits\ scheme|generous\ skateboarding\ voucher\ benefit\ perk|generous\ skateboarding\ voucher\ benefits\ perk|paid\ skateboarding\ voucher\ benefit\ program|paid\ skateboarding\ voucher\ benefits\ program|paid\ skateboarding\ voucher\ benefit\ plan|paid\ skateboarding\ voucher\ benefits\ plan|paid\ skateboarding\ voucher\ benefit\ package|paid\ skateboarding\ voucher\ benefits\ package|paid\ skateboarding\ voucher\ benefit\ scheme|paid\ skateboarding\ voucher\ benefits\ scheme|paid\ skateboarding\ voucher\ benefit\ perk|paid\ skateboarding\ voucher\ benefits\ perk|includes\ skateboarding\ voucher\ benefit\ program|includes\ skateboarding\ voucher\ benefits\ program|includes\ skateboarding\ voucher\ benefit\ plan|includes\ skateboarding\ voucher\ benefits\ plan|includes\ skateboarding\ voucher\ benefit\ package|includes\ skateboarding\ voucher\ benefits\ package|includes\ skateboarding\ voucher\ benefit\ scheme|includes\ skateboarding\ voucher\ benefits\ scheme|includes\ skateboarding\ voucher\ benefit\ perk|includes\ skateboarding\ voucher\ benefits\ perk|with\ skateboarding\ voucher\ benefit\ program|with\ skateboarding\ voucher\ benefits\ program|with\ skateboarding\ voucher\ benefit\ plan|with\ skateboarding\ voucher\ benefits\ plan|with\ skateboarding\ voucher\ benefit\ package|with\ skateboarding\ voucher\ benefits\ package|with\ skateboarding\ voucher\ benefit\ scheme|with\ skateboarding\ voucher\ benefits\ scheme|with\ skateboarding\ voucher\ benefit\ perk|with\ skateboarding\ voucher\ benefits\ perk|skateboarding\ voucher\ benefit\ for\ fiances|skateboarding\ voucher\ benefits\ for\ fiances|skateboarding\ voucher\ benefit\ for\ fiancees|skateboarding\ voucher\ benefits\ for\ fiancees|skateboarding\ voucher\ benefit\ for\ roommates|skateboarding\ voucher\ benefits\ for\ roommates|skateboarding\ voucher\ benefit\ for\ housemates|skateboarding\ voucher\ benefits\ for\ housemates|skateboarding\ voucher\ benefit\ for\ neighbors|skateboarding\ voucher\ benefits\ for\ neighbors|skateboarding\ voucher\ benefit\ for\ neighbours|skateboarding\ voucher\ benefits\ for\ neighbours|skateboarding\ voucher\ benefit\ for\ guests|skateboarding\ voucher\ benefits\ for\ guests|skateboarding\ voucher\ benefit\ for\ visitors|skateboarding\ voucher\ benefits\ for\ visitors|skateboarding\ voucher\ benefit\ lounge|skateboarding\ voucher\ benefits\ lounge|skateboarding\ voucher\ benefit\ room|skateboarding\ voucher\ benefits\ room|skateboarding\ voucher\ benefit\ space|skateboarding\ voucher\ benefits\ space|skateboarding\ voucher\ benefit\ area|skateboarding\ voucher\ benefits\ area|skateboarding\ voucher\ benefit\ zone|skateboarding\ voucher\ benefits\ zone|skateboarding\ voucher\ benefit\ corner|skateboarding\ voucher\ benefits\ corner|skateboarding\ voucher\ benefit\ hub|skateboarding\ voucher\ benefits\ hub|skateboarding\ voucher\ benefit\ club|skateboarding\ voucher\ benefits\ club|skateboarding\ voucher\ benefit\ \$4000|skateboarding\ voucher\ benefits\ \$4000|skateboarding\ voucher\ benefit\ worth\ \$4000|skateboarding\ voucher\ benefits\ worth\ \$4000|skateboarding\ voucher\ benefit\ up\ to\ \$4000|skateboarding\ voucher\ benefits\ up\ to\ \$4000|skateboarding\ voucher\ benefit\ \$725|skateboarding\ voucher\ benefits\ \$725|skateboarding\ voucher\ benefit\ \$775|skateboarding\ voucher\ benefits\ \$775|skateboarding\ voucher\ benefit\ every\ fortnight|skateboarding\ voucher\ benefits\ every\ fortnight|skateboarding\ voucher\ benefit\ fortnightly|skateboarding\ voucher\ benefits\ fortnightly|skateboarding\ voucher\ benefit\ biweekly|skateboarding\ voucher\ benefits\ biweekly|skateboarding\ voucher\ benefit\ every\ two\ weeks|skateboarding\ voucher\ benefits\ every\ two\ weeks|skateboarding\ voucher\ benefit\ every\ two\ months|skateboarding\ voucher\ benefits\ every\ two\ months|skateboarding\ voucher\ benefit\~|skateboarding\ voucher\ benefits\~|skateboarding\ voucher\ benefit\*|skateboarding\ voucher\ benefits\*|skateboarding\ voucher\ benefit\ for\ landlords|skateboarding\ voucher\ benefits\ for\ landlords|skateboarding\ voucher\ benefit\ for\ landladies|skateboarding\ voucher\ benefits\ for\ landladies|skateboarding\ voucher\ benefit\ for\ tenants|skateboarding\ voucher\ benefits\ for\ tenants|skateboarding\ voucher\ benefit\ for\ renters|skateboarding\ voucher\ benefits\ for\ renters|skateboarding\ voucher\ benefit\ for\ homeowners|skateboarding\ voucher\ benefits\ for\ homeowners|skateboarding\ voucher\ benefit\ for\ residents|skateboarding\ voucher\ benefits\ for\ residents|skateboarding\ voucher\ benefit\ for\ occupants|skateboarding\ voucher\ benefits\ for\ occupants|skateboarding\ voucher\ benefit\ for\ dwellers|skateboarding\ voucher\ benefits\ for\ dwellers|skateboarding\ voucher\ benefit\ for\ lodgers|skateboarding\ voucher\ benefits\ for\ lodgers|skateboarding\ voucher\ benefit\ for\ boarders|skateboarding\ voucher\ benefits\ for\ boarders|skateboarding\ voucher\ benefit\ arena|skateboarding\ voucher\ benefits\ arena|skateboarding\ voucher\ benefit\ stadium|skateboarding\ voucher\ benefits\ stadium|skateboarding\ voucher\ benefit\ venue|skateboarding\ voucher\ benefits\ venue|skateboarding\ voucher\ benefit\ campus|skateboarding\ voucher\ benefits\ campus|skateboarding\ voucher\ benefit\ facility|skateboarding\ voucher\ benefits\ facility|skateboarding\ voucher\ benefit\ complex|skateboarding\ voucher\ benefits\ complex|skateboarding\ voucher\ benefit\ pavilion|skateboarding\ voucher\ benefits\ pavilion|skateboarding\ voucher\ benefit\ terrace|skateboarding\ voucher\ benefits\ terrace|skateboarding\ voucher\ benefit\ balcony|skateboarding\ voucher\ benefits\ balcony|skateboarding\ voucher\ benefit\ deck|skateboarding\ voucher\ benefits\ deck|skateboarding\ voucher\ benefit\ patio|skateboarding\ voucher\ benefits\ patio|skateboarding\ voucher\ benefit\ \$4500|skateboarding\ voucher\ benefits\ \$4500|skateboarding\ voucher\ benefit\ worth\ \$4500|skateboarding\ voucher\ benefits\ worth\ \$4500|skateboarding\ voucher\ benefit\ up\ to\ \$4500|skateboarding\ voucher\ benefits\ up\ to\ \$4500|skateboarding\ voucher\ benefit\ \$825|skateboarding\ voucher\ benefits\ \$825|skateboarding\ voucher\ benefit\ \$875|skateboarding\ voucher\ benefits\ \$875|skateboarding\ voucher\ benefit\ each\ quarter|skateboarding\ voucher\ benefits\ each\ quarter|skateboarding\ voucher\ benefit\ per\ quarter|skateboarding\ voucher\ benefits\ per\ quarter|skateboarding\ voucher\ benefit\ every\ semester|skateboarding\ voucher\ benefits\ every\ semester|skateboarding\ voucher\ benefit\ each\ semester|skateboarding\ voucher\ benefits\ each\ semester|skateboarding\ voucher\ benefit\ per\ semester|skateboarding\ voucher\ benefits\ per\ semester|skateboarding\ voucher\ benefit\ every\ trimester|skateboarding\ voucher\ benefits\ every\ trimester|skateboarding\ voucher\ benefit\^|skateboarding\ voucher\ benefits\^|skateboarding\ voucher\ benefit\#|skateboarding\ voucher\ benefits\#|skateboarding\ voucher\ benefit@|skateboarding\ voucher\ benefits@|•skateboarding\ voucher\ benefit|•skateboarding\ voucher\ benefits|\*\ skateboarding\ voucher\ benefit|\*\ skateboarding\ voucher\ benefits|>\ skateboarding\ voucher\ benefit|>\ skateboarding\ voucher\ benefits|—\ skateboarding\ voucher\ benefit|—\ skateboarding\ voucher\ benefits|–\ skateboarding\ voucher\ benefit|–\ skateboarding\ voucher\ benefits|enjoy\ skateboarding\ voucher\ benefit|enjoy\ skateboarding\ voucher\ benefits|enjoy\ skateboarding\ voucher\ benefit\ program|enjoy\ skateboarding\ voucher\ benefits\ program|get\ skateboarding\ voucher\ benefit|get\ skateboarding\ voucher\ benefits|get\ skateboarding\ voucher\ benefit\ program|get\ skateboarding\ voucher\ benefits\ program|receive\ skateboarding\ voucher\ benefit|receive\ skateboarding\ voucher\ benefits|receive\ skateboarding\ voucher\ benefit\ program|receive\ skateboarding\ voucher\ benefits\ program|offering\ skateboarding\ voucher\ benefit|offering\ skateboarding\ voucher\ benefits|offering\ skateboarding\ voucher\ benefit\ program|offering\ skateboarding\ voucher\ benefits\ program|providing\ skateboarding\ voucher\ benefit|providing\ skateboarding\ voucher\ benefits|providing\ skateboarding\ voucher\ benefit\ program|providing\ skateboarding\ voucher\ benefits\ program|featuring\ skateboarding\ voucher\ benefit|featuring\ skateboarding\ voucher\ benefits|featuring\ skateboarding\ voucher\ benefit\ program|featuring\ skateboarding\ voucher\ benefits\ program|skateboarding\ voucher\ benefit\ \&\ rewards|skateboarding\ voucher\ benefits\ \&\ rewards|skateboarding\ voucher\ benefit\ \+\ rewards|skateboarding\ voucher\ benefits\ \+\ rewards|skateboarding\ voucher\ benefit\ \&\ savings|skateboarding\ voucher\ benefits\ \&\ savings|skateboarding\ voucher\ benefit\ \+\ savings|skateboarding\ voucher\ benefits\ \+\ savings|skateboarding\ voucher\ benefit\ \&\ discounts|skateboarding\ voucher\ benefits\ \&\ discounts|skateboarding\ voucher\ benefit\ \+\ discounts|skateboarding\ voucher\ benefits\ \+\ discounts|‹skateboarding\ voucher\ benefit›|‹skateboarding\ voucher\ benefits›|„skateboarding\ voucher\ benefit“|„skateboarding\ voucher\ benefits“|〈skateboarding\ voucher\ benefit〉|〈skateboarding\ voucher\ benefits〉|​skateboarding\ voucher\ benefit|​skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit​|skateboarding\ voucher\ benefits​|⁠skateboarding\ voucher\ benefit|⁠skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit⁠|skateboarding\ voucher\ benefits⁠|﻿skateboarding\ voucher\ benefit|﻿skateboarding\ voucher\ benefits|skateboarding\ voucher\ benefit﻿|skateboarding\ voucher\ benefits﻿)[.!)]?$/.test(x));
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
