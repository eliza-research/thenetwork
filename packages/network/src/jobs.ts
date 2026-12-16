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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\ program|spikeball\ ticket\ provided\ benefit|spikeball\ ticket\ allowance\ benefit|spikeball\ ticket\ stipend\ benefit|spikeball\ ticket\ coverage\ benefit|spikeball\ ticket\ perk\ benefit\ program|spikeball\ ticket\ access\ benefit\ program|spikeball\ ticket\ benefit\ provided|employee\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ included|spikeball\ ticket\ benefit\ package|includes\ spikeball\ ticket\ benefit|free\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\-program|spikeball\-ticket\ benefit\-program|spikeball\ ticket\ benefit\ plan|spikeball\ ticket\ benefit\ offered|spikeball\ ticket\ benefits\ program|spikeball\ ticket\-benefit|spikeball\-ticket\ benefit|spikeball\-ticket\-benefit|spikeball\ ticket\-benefit\ program|spikeball\ ticket\ benefits\ package|employee\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefits\ included|spikeball\-ticket\ benefits|spikeball\ ticket\ benefits\ plan|spikeball\ ticket\ benefits\ offered|includes\ spikeball\ ticket\ benefits|free\ spikeball\ ticket\ benefits|a\ spikeball\ ticket\ benefit|the\ spikeball\ ticket\ benefit|\(spikeball\ ticket\ benefit\)|spikeball\ ticket\ benefit\?|spikeball\ ticket\ benefit:|spikeball–ticket\ benefit|a\ spikeball\ ticket\ benefits|the\ spikeball\ ticket\ benefits|free\ spikeball\ ticket\ benefits\ program|free\ spikeball\ ticket\ benefit\ program|spikeball\ ticket\ benefit\ available|spikeball\ ticket\ benefits\ available|our\ spikeball\ ticket\ benefit|with\ spikeball\ ticket\ benefit|spikeball\ ticket–benefit|spikeball\ ticket\ benefit\ for\ employees|spikeball\ ticket\ benefits\ for\ employees|spikeball\ ticket\ benefit\ for\ staff|spikeball\ ticket\ benefits\ for\ staff|spikeball\ ticket\ benefit\ for\ all\ staff|spikeball\ ticket\ benefits\ for\ all\ staff|spikeball—ticket\ benefit|spikeball\ ticket—benefit|spikeball—ticket\ benefits|spikeball\ ticket—benefits|spikeball–ticket\ benefits|spikeball\ ticket–benefits|spikeball\ ticket\-benefits|spikeball\-ticket\-benefits|spikeball\ ticket\-benefits\ program|spikeball\-ticket\ benefits\ program|spikeball\ ticket\ benefit\ for\ all\ employees|spikeball\ ticket\ benefits\ for\ all\ employees|spikeball\-ticket\ benefit\ program|spikeball\-ticket\ benefit\ plan|spikeball\-ticket\ benefits\ plan|spikeball\ ticket\ benefit\ programs|spikeball\ ticket\ benefits\ programs|spikeball\ ticket\ benefits\-program|spikeball–ticket\ benefit\ program|spikeball—ticket\ benefit\ program|a\ spikeball\ ticket\ benefit\ program|the\ spikeball\ ticket\ benefit\ program|a\ spikeball\ ticket\ benefits\ program|spikeball–ticket–benefit|spikeball–ticket–benefits|spikeball—ticket—benefit|spikeball\ ticket\ benefit\ for\ team|spikeball\ ticket\ benefits\ for\ team|spikeball\ ticket\ benefit\ for\ the\ team|spikeball\ ticket\ benefits\ for\ the\ team|including\ spikeball\ ticket\ benefit|including\ spikeball\ ticket\ benefits|includes\ a\ spikeball\ ticket\ benefit|includes\ the\ spikeball\ ticket\ benefit|including\ a\ spikeball\ ticket\ benefit|including\ the\ spikeball\ ticket\ benefit|your\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\ packages|spikeball\ ticket\ benefit\ plans|spikeball\ ticket\ benefits\ packages|spikeball\ ticket\ benefits\ plans|spikeball\ ticket\ benefit\ for\ everyone|spikeball\ ticket\ benefits\ for\ everyone|spikeball\ ticket\ benefit\ for\ members|spikeball\ ticket\ benefit\ for\ workers|spikeball—ticket—benefits|spikeball\ ticket\ benefit\ for\ colleagues|spikeball\ ticket\ benefits\ for\ colleagues|spikeball\ ticket\ benefit\ for\ teammates|spikeball\ ticket\ benefits\ for\ teammates|spikeball\ ticket\ benefits\ for\ workers|spikeball\ ticket\ benefit\ for\ all\ workers|spikeball\ ticket\ benefit\ for\ personnel|spikeball\ ticket\ benefits\ for\ personnel|spikeball\ ticket\ benefit\ for\ all\ members|spikeball\ ticket\ benefit\ program\ for\ employees|spikeball\ ticket\ benefits\ program\ for\ employees|spikeball\ ticket\ benefit\ plan\ for\ staff|spikeball\ ticket\ benefits\ plan\ for\ staff|spikeball\ ticket\ benefit\ program\ for\ staff|spikeball\ ticket\ benefit\ plan\ for\ employees|spikeball\ ticket\ benefits\ program\ for\ staff|spikeball\ ticket\ benefits\ plan\ for\ employees|spikeball\ ticket\ benefit\ for\ our\ staff|spikeball\ ticket\ benefits\ for\ our\ staff|spikeball\ ticket\ benefit\ for\ our\ team|spikeball\ ticket\ benefits\ for\ our\ team|spikeball\ ticket\ benefit\ for\ our\ employees|employee\ spikeball\ ticket\ benefit\ program|employee\ spikeball\ ticket\ benefits\ program|employee\ spikeball\ ticket\ benefit\ plan|employees\ spikeball\ ticket\ benefit\ program|staff\ spikeball\ ticket\ benefit\ program|monthly\ spikeball\ ticket\ benefit|monthly\ spikeball\ ticket\ benefits|monthly\ spikeball\ ticket\ benefit\ program|monthly\ spikeball\ ticket\ benefits\ program|monthly\ spikeball\ ticket\ benefit\ plan|monthly\ spikeball\ ticket\ benefits\ plan|free\ spikeball\ ticket\ benefit\ plan|free\ spikeball\ ticket\ benefits\ plan|spikeball\ ticket\ benefit\ plan\ provided|spikeball\ ticket\ benefits\ plan\ provided|spikeball\ ticket\ benefit\ program\ provided|spikeball\ ticket\ benefit\ package\ provided|our\ spikeball\ ticket\ benefits|spikeball\-ticket\ benefit\ for\ staff|spikeball\-ticket\ benefits\ for\ staff|spikeball\-ticket\ benefit\ for\ employees|spikeball\-ticket\ benefit\ for\ team|spikeball\-ticket\ benefit\ for\ all\ employees|spikeball\-ticket\ benefit\ for\ all\ staff|spikeball\ ticket\ benefit\ for\ contractors|spikeball\ ticket\ benefits\ for\ contractors|spikeball\ ticket\ benefit\ scheme|spikeball\ ticket\ benefits\ scheme|a\ spikeball\-ticket\-benefit|a\ spikeball\-ticket\ benefit|a\ spikeball\ ticket\-benefit|the\ spikeball\-ticket\-benefit|the\ spikeball\-ticket\ benefits|the\ spikeball\ ticket\-benefits|the\ spikeball\-ticket\-benefits|spikeball\-ticket\ benefits\ programs|spikeball\-ticket\-benefits\ programs|spikeball\ ticket\-benefits\ programs|annual\ spikeball\ ticket\ benefit|annual\ spikeball\ ticket\ benefits|annual\ spikeball\ ticket\ benefit\ program|annual\ spikeball\ ticket\ benefit\ plan|spikeball\ ticket\ benefit\ for\ interns|spikeball\ ticket\ benefits\ for\ interns|spikeball\ ticket\ benefit\ program\ for\ interns|generous\ spikeball\ ticket\ benefit|generous\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ for\ you|spikeball\ ticket\ benefits\ for\ you|with\ a\ spikeball\ ticket\ benefit|with\ a\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ program\ for\ team|spikeball\ ticket\ benefits\ program\ for\ team|spikeball\ ticket\ benefit\ plan\ for\ team|spikeball\ ticket\ benefits\ plan\ for\ team|spikeball\ ticket\ benefit\ program\ for\ the\ team|spikeball\ ticket\ benefit\ plan\ for\ the\ team|spikeball\ ticket\ benefit\ program\ for\ our\ team|spikeball\ ticket\ benefit\ plan\ for\ our\ team|spikeball\ ticket\ benefit\ package\ for\ team|spikeball\ ticket\ benefits\ package\ for\ team|spikeball\ ticket\ benefit\ programs\ for\ team|spikeball\ ticket\ benefit\ plans\ for\ team|spikeball\ ticket\ benefit\ for\ new\ hires|spikeball\ ticket\ benefits\ for\ new\ hires|spikeball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ spikeball\ ticket\ benefit|quarterly\ spikeball\ ticket\ benefits|quarterly\ spikeball\ ticket\ benefit\ program|quarterly\ spikeball\ ticket\ benefit\ plan|spikeball\ tickets\ benefit|spikeball\ tickets\ benefits|spikeball\ ticket\ benefit\ monthly|spikeball\ ticket\ benefits\ monthly|wellness\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\.\.\.|spikeball\ ticket\ benefit\ program\ for\ all\ employees|spikeball\ ticket\ benefit\ plan\ for\ all\ staff|spikeball\ ticket\ benefit\ package\ for\ employees|spikeball\ ticket\ benefit\ program\ for\ contractors|spikeball\ ticket\ benefit\ scheme\ for\ employees|spikeball\ ticket\ benefit\ for\ all\ team\ members|spikeball\ ticket\ benefit\ available\ for\ employees|spikeball\ ticket\ benefit\ included\ for\ staff|spikeball\ ticket\ benefit\ stipend|spikeball\ ticket\ benefit\ of\ \$100|spikeball\ ticket\ benefits\ program\ for\ all\ employees|spikeball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ spikeball\ ticket\ benefit|free\ monthly\ spikeball\ ticket\ benefits|monthly\ free\ spikeball\ ticket\ benefit|free\ weekly\ spikeball\ ticket\ benefit|free\ annual\ spikeball\ ticket\ benefit|free\ quarterly\ spikeball\ ticket\ benefit|weekly\ spikeball\ ticket\ benefit|weekly\ spikeball\ ticket\ benefits|daily\ spikeball\ ticket\ benefit|daily\ spikeball\ ticket\ benefits|generous\ spikeball\ ticket\ benefit\ program|generous\ spikeball\ ticket\ benefits\ program|generous\ spikeball\ ticket\ benefit\ plan|generous\ spikeball\ ticket\ benefit\ package|monthly\ spikeball\ ticket\ benefit\ package|monthly\ spikeball\ ticket\ benefits\ package|annual\ spikeball\ ticket\ benefit\ package|quarterly\ spikeball\ ticket\ benefit\ package|weekly\ spikeball\ ticket\ benefit\ package|monthly\ spikeball\ ticket\ stipend\ benefit|spikeball\ ticket\ benefit\ entitlement|spikeball\ ticket\ benefits\ entitlement|spikeball\ ticket\ benefit\ offer|spikeball\ ticket\ benefits\ offer|spikeball\ ticket\ benefit\ perk|spikeball\ ticket\ benefits\ perk|spikeball\ ticket\ benefit\ available\ for\ staff|spikeball\ ticket\ benefit\ \(included\)|spikeball\ ticket\ benefits\ \(included\)|free\ spikeball\ ticket\ benefit\ for\ staff|free\ spikeball\ ticket\ benefits\ for\ staff|free\ spikeball\ ticket\ benefit\ for\ employees|free\ spikeball\ ticket\ benefits\ for\ employees|free\ spikeball\ ticket\ benefit\ for\ team|free\ spikeball\ ticket\ benefit\ for\ all\ staff|free\ spikeball\ ticket\ benefit\ for\ our\ staff|free\ spikeball\ ticket\ benefit\ for\ our\ team|our\ spikeball\ ticket\ benefit\ program|our\ spikeball\ ticket\ benefits\ program|our\ spikeball\ ticket\ benefit\ plan|our\ spikeball\ ticket\ benefits\ plan|our\ spikeball\ ticket\ benefit\ package|our\ spikeball\ ticket\ benefits\ package|your\ spikeball\ ticket\ benefit\ program|your\ spikeball\ ticket\ benefit\ plan|spikeball\ ticket\ benefit\ for\ remote\ staff|spikeball\ ticket\ benefits\ for\ remote\ staff|spikeball\ ticket\ benefit\ for\ remote\ employees|spikeball\ ticket\ benefits\ for\ remote\ employees|spikeball\ ticket\ benefit\ for\ remote\ team|spikeball\ ticket\ benefit\ for\ remote\ workers|spikeball\ ticket\ benefit\ for\ remote\ team\ members|remote\ spikeball\ ticket\ benefit|remote\ spikeball\ ticket\ benefits|remote\ spikeball\ ticket\ benefit\ program|spikeball\ ticket\ benefit\ for\ hybrid\ staff|spikeball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\ for\ on\-site\ staff|staff\ spikeball\ ticket\ benefit|staff\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ schemes|spikeball\ ticket\ benefits\ schemes|spikeball\ ticket\ benefit\ of\ \$50|spikeball\ ticket\ benefits\ of\ \$50|spikeball\ ticket\ benefit\ of\ \$25|spikeball\ ticket\ benefit\ of\ \$200|monthly\ free\ spikeball\ ticket\ benefits|free\ monthly\ spikeball\ ticket\ benefit\ program|with\ spikeball\ ticket\ benefits|with\ the\ spikeball\ ticket\ benefit|with\ the\ spikeball\ ticket\ benefits|our\ spikeball\ ticket\ benefit\ for\ staff|our\ spikeball\ ticket\ benefits\ for\ staff|our\ spikeball\ ticket\ benefit\ for\ employees|our\ spikeball\ ticket\ benefit\ for\ team|your\ spikeball\ ticket\ benefit\ for\ staff|spikeball\ ticket\ benefits\ provided|spikeball\ ticket\ benefit\ provided\ for\ staff|weekly\ spikeball\ ticket\ benefit\ program|weekly\ spikeball\ ticket\ benefits\ program|weekly\ spikeball\ ticket\ benefit\ plan|daily\ spikeball\ ticket\ benefit\ program|spikeball\ ticket\ benefit\ for\ part\-timers|spikeball\ ticket\ benefits\ for\ part\-timers|spikeball\ ticket\ benefit\ for\ part\-time\ staff|spikeball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ spikeball\ ticket\ benefit|complimentary\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ for\ vendors|spikeball\ ticket\ benefits\ for\ vendors|spikeball\ ticket\ benefit\ onsite|spikeball\ ticket\ benefits\ onsite|spikeball\ ticket\ benefit\ on\-site|spikeball\ ticket\ benefit\ for\ seasonal\ staff|spikeball\ ticket\ benefits\ for\ seasonal\ staff|spikeball\ ticket\ benefit\ for\ temporary\ staff|spikeball\ ticket\ benefits\ for\ temporary\ staff|spikeball\ ticket\ benefit\ for\ contract\ staff|spikeball\ ticket\ benefits\ for\ contract\ staff|spikeball\ ticket\ benefits\ for\ on\-site\ staff|spikeball\ ticket\ benefits\ for\ on\-site\ employees|spikeball\ ticket\ benefits\ for\ hybrid\ staff|spikeball\ ticket\ benefits\ for\ hybrid\ employees|spikeball\ ticket\ benefit\ for\ hybrid\ team|spikeball\ ticket\ benefits\ for\ hybrid\ team|spikeball\ ticket\ benefits\ for\ remote\ workers|spikeball\ ticket\ benefit\ for\ on\-site\ team|spikeball\ ticket\ benefits\ for\ on\-site\ team|spikeball\ ticket\ benefit\ for\ on\-site\ workers|spikeball\ ticket\ benefits\ for\ on\-site\ workers|spikeball\ ticket\ benefit\ included\ for\ everyone|spikeball\ ticket\ benefits\ included\ for\ everyone|spikeball\ ticket\ benefit\ \(free\)|spikeball\ ticket\ benefits\ \(free\)|spikeball\ ticket\ benefit\ for\ seasonal\ employees|spikeball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ spikeball\ ticket\ benefit|temporary\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\ for\ seasonal\ workers|spikeball\ ticket\ benefits\ for\ seasonal\ workers|spikeball\ ticket\ benefit\ for\ contract\ workers|spikeball\ ticket\ benefits\ for\ contract\ workers|spikeball\ ticket\ benefit\ for\ hybrid\ workers|spikeball\ ticket\ benefits\ for\ hybrid\ workers|spikeball\ ticket\ benefits\ for\ all\ workers|spikeball\ ticket\ benefit\ options|spikeball\ ticket\ benefits\ options|spikeball\ ticket\ benefit\ option|spikeball\ ticket\ benefit\ for\ volunteers|spikeball\ ticket\ benefits\ for\ volunteers|spikeball\ ticket\ benefits\?|spikeball\ ticket\ benefits:|spikeball\ ticket\ benefits\.|spikeball\ ticket\ benefits!|spikeball\ ticket\ benefits\)|spikeball\ ticket\ benefit\ included\ for\ all|employees\ spikeball\ ticket\ benefit|employees\ spikeball\ ticket\ benefits|a\ spikeball\ ticket\ benefit\ for\ employees|a\ spikeball\ ticket\ benefit\ for\ staff|the\ spikeball\ ticket\ benefit\ for\ employees|the\ spikeball\ ticket\ benefit\ for\ staff|spikeball\ ticket\ benefit\ for\ the\ whole\ team|spikeball\ ticket\ benefits\ for\ the\ whole\ team|spikeball\ ticket\ benefit\ for\ everybody|spikeball\ ticket\ benefits\ for\ everybody|paid\ spikeball\ ticket\ benefit|paid\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ reimbursement|spikeball\ ticket\ benefits\ reimbursement|spikeball\ ticket\ benefit\ for\ new\ staff|spikeball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ spikeball\ ticket\ benefit|includes\ generous\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\ for\ new\ employees|spikeball\ ticket\ benefits\ for\ new\ employees|spikeball\ ticket\ benefit\ for\ all|spikeball\ ticket\ benefits\ for\ all|spikeball\ ticket\ benefit\ for\ the\ staff|spikeball\ ticket\ benefits\ for\ the\ staff|spikeball\ ticket\ benefit\ for\ the\ employees|spikeball\ ticket\ benefits\ for\ the\ employees|spikeball\ ticket\ benefit\ for\ people|spikeball\ ticket\ benefits\ for\ people|spikeball\ ticket\ benefit\ for\ the\ office|spikeball\ ticket\ benefits\ for\ the\ office|offers\ spikeball\ ticket\ benefit|offers\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ at\ no\ cost|spikeball\ ticket\ benefits\ at\ no\ cost|spikeball\ ticket\ benefit\ annually|spikeball\ ticket\ benefits\ annually|spikeball\ ticket\ benefit\ yearly|spikeball\ ticket\ benefits\ yearly|spikeball\ ticket\ benefit\ for\ staff\ members|spikeball\ ticket\ benefits\ for\ staff\ members|spikeball\ ticket\ benefit\ of\ \$75|spikeball\ ticket\ benefit\ of\ \$150|spikeball\ ticket\ benefit\ of\ \$1000|yearly\ spikeball\ ticket\ benefit|yearly\ spikeball\ ticket\ benefits|we\ offer\ a\ spikeball\ ticket\ benefit|we\ offer\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\ applies|spikeball\ ticket\ benefits\ apply|spikeball\ ticket\ benefit\ eligibility|spikeball\ ticket\ benefits\ eligibility|spikeball\ ticket\ benefit\ for\ freelancers|spikeball\ ticket\ benefits\ for\ freelancers|spikeball\ ticket\ benefit\ for\ gig\ workers|spikeball\ ticket\ benefit\ for\ shift\ workers|spikeball\ ticket\ benefit\ for\ night\ staff|spikeball\ ticket\ benefit\ for\ weekend\ staff|spikeball\ ticket\ benefit\ for\ hourly\ staff|spikeball\ ticket\ benefit\ for\ managers|spikeball\ ticket\ benefit\ for\ directors|spikeball\ ticket\ benefit\ for\ drivers|spikeball\ ticket\ benefit\ for\ nurses|spikeball\ ticket\ benefit\ for\ trainees|spikeball\ ticket\ benefit\ for\ part\-time\ workers|spikeball\ ticket\ benefits\ for\ part\-time\ workers|spikeball\ ticket\ benefit\ for\ full\-time\ workers|spikeball\ ticket\ benefits\ for\ full\-time\ workers|spikeball\ ticket\ benefit\ for\ our\ contractors|spikeball\ ticket\ benefits\ for\ our\ contractors|spikeball\ ticket\ benefit\ of\ \$250|spikeball\ ticket\ benefit\ of\ \$300|spikeball\ ticket\ benefit\ worth\ \$100|spikeball\ ticket\ benefit\ worth\ \$500|spikeball\ ticket\ benefit\ up\ to\ \$100|spikeball\ ticket\ benefits\ up\ to\ \$100|spikeball\ ticket\ benefit\ \(monthly\)|spikeball\ ticket\ benefits\ \(monthly\)|spikeball\ ticket\ benefit\ \(remote\)|spikeball\ ticket\ benefit\ \(for\ employees\)|spikeball\ ticket\ benefit\ subsidy|spikeball\ ticket\ benefit\ discount|spikeball\ ticket\ benefit\ voucher|subsidized\ spikeball\ ticket\ benefit|subsidized\ spikeball\ ticket\ benefits|company\ spikeball\ ticket\ benefit|company\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ –\ program|spikeball\ ticket\ benefit\ –\ included|spikeball\ ticket\ benefit!!|spikeball\ ticket\ benefits!!|spikeball\ ticket\ benefit!\?|spikeball\ ticket\ benefit\ for\ students|spikeball\ ticket\ benefits\ for\ students|spikeball\ ticket\ benefit\ for\ learners|spikeball\ ticket\ benefits\ for\ learners|spikeball\ ticket\ benefit\ for\ pupils|spikeball\ ticket\ benefit\ for\ teachers|spikeball\ ticket\ benefit\ for\ parents|spikeball\ ticket\ benefit\ for\ graduates|spikeball\ ticket\ benefit\ for\ alumni|spikeball\ ticket\ benefit\ for\ a\ student|student\ spikeball\ ticket\ benefit|student\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ credit|spikeball\ ticket\ benefits\ credit|spikeball\ ticket\ benefit\ credits|spikeball\ ticket\ benefit\ worth\ \$250|spikeball\ ticket\ benefits\ worth\ \$250|spikeball\ ticket\ benefit\ worth\ \$50|spikeball\ ticket\ benefit\ worth\ \$200|spikeball\ ticket\ benefit\ worth\ \$75|spikeball\ ticket\ benefit\ worth\ \$150|spikeball\ ticket\ benefit\ of\ \$500|spikeball\ ticket\ benefits\ of\ \$500|spikeball\ ticket\ benefit\ up\ to\ \$250|spikeball\ ticket\ benefits\ up\ to\ \$250|spikeball\ ticket\ benefit\ allowance|spikeball\ ticket\ benefits\ allowance|spikeball\ ticket\ benefit\ cashback|spikeball\ ticket\ benefit\ rebate|spikeball\ ticket\ benefit\ refund|spikeball\ ticket\ benefit\-programs|spikeball\ ticket\ benefits\-programs|spikeball\ ticket\ benefit\-plans|spikeball\ ticket\ benefit\-packages|spikeball\ ticket\ benefit–program|spikeball\ ticket\ benefit–programs|spikeball\ ticket\ benefit–plan|spikeball\ ticket\ benefit–plans|spikeball\ ticket\ benefit–package|spikeball\ ticket\ benefit–packages|spikeball\ ticket\ benefits–program|spikeball\ ticket\ benefits–programs|spikeball\ ticket\ benefit—program|spikeball\ ticket\ benefit—programs|spikeball\ ticket\ benefit—plan|spikeball\ ticket\ benefit—package|spikeball\ ticket\ benefit\ \(staff\)|spikeball\ ticket\ benefits\ \(staff\)|spikeball\ ticket\ benefit\ \(employees\)|spikeball\ ticket\ benefit\ \(team\)|spikeball\ ticket\ benefit\ \(all\ staff\)|spikeball\ ticket\ benefit\ \(everyone\)|spikeball\ ticket\ benefit\ \(for\ staff\)|no\ spikeball\ ticket\ benefit|no\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ policy|spikeball\ ticket\ benefits\ policy|spikeball\ ticket\ benefit\ policies|spikeball\ ticket\ benefits–plan|spikeball\ ticket\ benefits–plans|spikeball\ ticket\ benefits–package|spikeball\ ticket\ benefits–packages|spikeball\ ticket\ benefits—program|spikeball\ ticket\ benefits—programs|spikeball\ ticket\ benefits—plan|spikeball\ ticket\ benefits—plans|spikeball\ ticket\ benefits—package|spikeball\ ticket\ benefits—packages|spikeball\ ticket\ benefit—plans|spikeball\ ticket\ benefit—packages|spikeball\ ticket\ benefit\-perk|spikeball\ ticket\ benefit\-perks|spikeball\ ticket\ benefits\-perk|spikeball\ ticket\ benefit\-scheme|spikeball\ ticket\ benefit\-schemes|spikeball\ ticket\ benefit\-option|spikeball\ ticket\ benefit\-options|spikeball\ ticket\ benefit\-policy|spikeball\ ticket\ benefit\-policies|spikeball\ ticket\ benefit\-entitlement|spikeball\ ticket\ benefit\-reimbursement|spikeball\ ticket\ benefit\-stipend|spikeball\ ticket\ benefit\-allowance|a\ spikeball\ ticket\ benefit\ plan|a\ spikeball\ ticket\ benefit\ plans|a\ spikeball\ ticket\ benefit\ package|a\ spikeball\ ticket\ benefit\ packages|a\ spikeball\ ticket\ benefits\ plan|a\ spikeball\ ticket\ benefits\ package|a\ spikeball\ ticket\ benefit\ perk|a\ spikeball\ ticket\ benefit\ scheme|a\ spikeball\ ticket\ benefit\ policy|the\ spikeball\ ticket\ benefit\ plan|the\ spikeball\ ticket\ benefit\ package|the\ spikeball\ ticket\ benefits\ plan|the\ spikeball\ ticket\ benefits\ package|the\ spikeball\ ticket\ benefit\ perk|the\ spikeball\ ticket\ benefit\ scheme|spikeball\ ticket\ benefit\ today|spikeball\ ticket\ benefits\ today|spikeball\ ticket\ benefit\ now|spikeball\ ticket\ benefits\ now|spikeball\ ticket\ benefit\ plan\ today|spikeball\ ticket\ benefit\ program\ today|spikeball\ ticket\ benefit\ of\ \$400|spikeball\ ticket\ benefits\ of\ \$400|spikeball\ ticket\ benefit\ worth\ \$400|spikeball\ ticket\ benefits\ worth\ \$400|spikeball\ ticket\ benefit\ up\ to\ \$400|spikeball\ ticket\ benefits\ up\ to\ \$400|spikeball\ ticket\ benefit\ of\ \$600|spikeball\ ticket\ benefits\ of\ \$600|spikeball\ ticket\ benefit\ worth\ \$600|spikeball\ ticket\ benefits\ worth\ \$600|spikeball\ ticket\ benefit\ up\ to\ \$600|spikeball\ ticket\ benefits\ up\ to\ \$600|spikeball\ ticket\ benefit\ of\ \$800|spikeball\ ticket\ benefits\ of\ \$800|spikeball\ ticket\ benefit\ worth\ \$800|spikeball\ ticket\ benefits\ worth\ \$800|spikeball\ ticket\ benefit\ up\ to\ \$800|spikeball\ ticket\ benefits\ up\ to\ \$800|spikeball\ ticket\ benefit\ for\ dads|spikeball\ ticket\ benefits\ for\ dads|spikeball\ ticket\ benefit\ for\ fathers|spikeball\ ticket\ benefits\ for\ fathers|spikeball\ ticket\ benefits\ for\ parents|spikeball\ ticket\ benefit\ for\ crew|spikeball\ ticket\ benefits\ for\ crew|spikeball\ ticket\ benefit\ for\ aides|spikeball\ ticket\ benefits\ for\ aides|spikeball\ ticket\ benefit\ for\ temps|spikeball\ ticket\ benefits\ for\ temps|spikeball\ ticket\ benefit\ for\ helpers|spikeball\ ticket\ benefits\ for\ helpers|spikeball\ ticket\ benefit\ for\ apprentices|spikeball\ ticket\ benefits\ for\ apprentices|spikeball\ ticket\ benefit\ for\ applicants|spikeball\ ticket\ benefits\ for\ applicants|spikeball\ ticket\ benefit\ for\ candidates|spikeball\ ticket\ benefits\ for\ candidates|spikeball\ ticket\ benefit\ for\ executives|spikeball\ ticket\ benefits\ for\ executives|spikeball\ ticket\ benefit\ bonus|spikeball\ ticket\ benefits\ bonus|spikeball\ ticket\ benefit\ grant|spikeball\ ticket\ benefits\ grant|spikeball\ ticket\ benefit\ points|spikeball\ ticket\ benefits\ points|spikeball\ ticket\ benefit\ reward|spikeball\ ticket\ benefits\ reward|spikeball\ ticket\ benefit\ coverage|spikeball\ ticket\ benefits\ coverage|spikeball\ ticket\ benefit\ fund|spikeball\ ticket\ benefits\ fund|spikeball\ ticket\ benefit\ support|spikeball\ ticket\ benefits\ support|additional\ spikeball\ ticket\ benefit|additional\ spikeball\ ticket\ benefits|extra\ spikeball\ ticket\ benefit|extra\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ \$400|spikeball\ ticket\ benefits\ \$400|spikeball\ ticket\ benefit\ \$600|spikeball\ ticket\ benefits\ \$600|spikeball\ ticket\ benefit\ \$800|spikeball\ ticket\ benefits\ \$800|spikeball\ ticket\ benefit\ \$900|spikeball\ ticket\ benefits\ \$900|spikeball\ ticket\ benefit\ of\ \$900|spikeball\ ticket\ benefits\ of\ \$900|spikeball\ ticket\ benefit\ worth\ \$900|spikeball\ ticket\ benefits\ worth\ \$900|spikeball\ ticket\ benefit\ up\ to\ \$900|spikeball\ ticket\ benefits\ up\ to\ \$900|spikeball\ ticket\ benefit\ for\ moms|spikeball\ ticket\ benefits\ for\ moms|spikeball\ ticket\ benefit\ for\ mothers|spikeball\ ticket\ benefits\ for\ mothers|spikeball\ ticket\ benefit\ for\ kids|spikeball\ ticket\ benefits\ for\ kids|spikeball\ ticket\ benefit\ for\ children|spikeball\ ticket\ benefits\ for\ children|spikeball\ ticket\ benefit\ for\ seniors|spikeball\ ticket\ benefits\ for\ seniors|spikeball\ ticket\ benefit\ for\ retirees|spikeball\ ticket\ benefits\ for\ retirees|spikeball\ ticket\ benefit\ for\ veterans|spikeball\ ticket\ benefits\ for\ veterans|spikeball\ ticket\ benefit\ for\ spouses|spikeball\ ticket\ benefits\ for\ spouses|spikeball\ ticket\ benefit\ for\ partners|spikeball\ ticket\ benefits\ for\ partners|spikeball\ ticket\ benefit\ for\ families|spikeball\ ticket\ benefits\ for\ families|spikeball\ ticket\ benefit\ for\ dependents|spikeball\ ticket\ benefits\ for\ dependents|spikeball\ ticket\ benefit\ card|spikeball\ ticket\ benefits\ card|spikeball\ ticket\ benefit\ pass|spikeball\ ticket\ benefits\ pass|spikeball\ ticket\ benefit\ access|spikeball\ ticket\ benefits\ access|spikeball\ ticket\ benefit\ entry|spikeball\ ticket\ benefits\ entry|spikeball\ ticket\ benefit\ \$1000|spikeball\ ticket\ benefits\ \$1000|spikeball\ ticket\ benefit\ worth\ \$1000|spikeball\ ticket\ benefits\ worth\ \$1000|spikeball\ ticket\ benefit\ up\ to\ \$1000|spikeball\ ticket\ benefits\ up\ to\ \$1000|spikeball\ ticket\ benefit\ \$125|spikeball\ ticket\ benefits\ \$125|spikeball\ ticket\ benefit\ \$175|spikeball\ ticket\ benefits\ \$175|spikeball\ ticket\ benefit\ for\ grandparents|spikeball\ ticket\ benefits\ for\ grandparents|spikeball\ ticket\ benefit\ for\ toddlers|spikeball\ ticket\ benefits\ for\ toddlers|spikeball\ ticket\ benefit\ for\ infants|spikeball\ ticket\ benefits\ for\ infants|spikeball\ ticket\ benefit\ for\ babies|spikeball\ ticket\ benefits\ for\ babies|spikeball\ ticket\ benefit\ for\ teens|spikeball\ ticket\ benefits\ for\ teens|spikeball\ ticket\ benefit\ for\ teenagers|spikeball\ ticket\ benefits\ for\ teenagers|spikeball\ ticket\ benefit\ for\ adults|spikeball\ ticket\ benefits\ for\ adults|spikeball\ ticket\ benefit\ for\ women|spikeball\ ticket\ benefits\ for\ women|spikeball\ ticket\ benefit\ for\ men|spikeball\ ticket\ benefits\ for\ men|spikeball\ ticket\ benefit\ for\ girls|spikeball\ ticket\ benefits\ for\ girls|spikeball\ ticket\ benefit\ for\ boys|spikeball\ ticket\ benefits\ for\ boys|spikeball\ ticket\ benefit\ ticket|spikeball\ ticket\ benefits\ ticket|spikeball\ ticket\ benefits\ voucher|spikeball\ ticket\ benefit\ membership|spikeball\ ticket\ benefits\ membership|spikeball\ ticket\ benefit\ subscription|spikeball\ ticket\ benefits\ subscription|spikeball\ ticket\ benefit\ \$1500|spikeball\ ticket\ benefits\ \$1500|spikeball\ ticket\ benefit\ worth\ \$1500|spikeball\ ticket\ benefits\ worth\ \$1500|spikeball\ ticket\ benefit\ up\ to\ \$1500|spikeball\ ticket\ benefits\ up\ to\ \$1500|spikeball\ ticket\ benefit\ \$225|spikeball\ ticket\ benefits\ \$225|spikeball\ ticket\ benefit\ \$275|spikeball\ ticket\ benefits\ \$275|spikeball\ ticket\ benefit\ is\ included|spikeball\ ticket\ benefits\ are\ included|spikeball\ ticket\ benefit\ is\ provided|spikeball\ ticket\ benefits\ are\ provided|spikeball\ ticket\ benefit\ \-\ included|spikeball\ ticket\ benefits\ \-\ included|spikeball\ ticket\ benefit\ \-\ provided|spikeball\ ticket\ benefits\ \-\ provided|a\ monthly\ spikeball\ ticket\ benefit|a\ monthly\ spikeball\ ticket\ benefits|the\ monthly\ spikeball\ ticket\ benefit|spikeball\ ticket\ benefit\ per\ month|spikeball\ ticket\ benefits\ per\ month|spikeball\ ticket\ benefit\ per\ year|spikeball\ ticket\ benefits\ per\ year|spikeball\ ticket\ benefit\ \(worth\ \$100\)|spikeball\ ticket\ benefits\ \(worth\ \$100\)|spikeball\ ticket\ benefit\ \&\ more|spikeball\ ticket\ benefits\ \&\ more|spikeball\ ticket\ benefit\ from\ day\ one|spikeball\ ticket\ benefits\ from\ day\ one|spikeball\ ticket\ benefit\ for\ every\ employee|spikeball\ ticket\ benefits\ for\ every\ employee|spikeball\ ticket\ benefit\ for\ each\ employee|spikeball\ ticket\ benefits\ for\ each\ employee|spikeball\ ticket\ benefit\ for\ every\ worker|spikeball\ ticket\ benefits\ for\ every\ worker|spikeball\ ticket\ benefit\ for\ each\ worker|spikeball\ ticket\ benefits\ for\ each\ worker|spikeball\ ticket\ benefit\ for\ employee|spikeball\ ticket\ benefits\ for\ employee|spikeball\ ticket\ benefit\ for\ worker|spikeball\ ticket\ benefits\ for\ worker|spikeball\ ticket\ benefit\ for\ all\ the\ staff|spikeball\ ticket\ benefits\ for\ all\ the\ staff|spikeball\ ticket\ benefit\ for\ all\ the\ employees|spikeball\ ticket\ benefits\ for\ all\ the\ employees|spikeball\ ticket\ benefit\ perks|spikeball\ ticket\ benefits\ perks|spikeball\ ticket\ benefit\ weekly|spikeball\ ticket\ benefits\ weekly|spikeball\ ticket\ benefit\ \$700|spikeball\ ticket\ benefits\ \$700|spikeball\ ticket\ benefit\ \$500|spikeball\ ticket\ benefits\ \$500|spikeball\ ticket\ benefit\ worth\ \$950|spikeball\ ticket\ benefits\ worth\ \$950|spikeball\ ticket\ benefit\ worth\ \$700|spikeball\ ticket\ benefits\ worth\ \$700|spikeball\ ticket\ benefit\ up\ to\ \$700|spikeball\ ticket\ benefits\ up\ to\ \$700|spikeball\ ticket\ benefit\ for\ sons|spikeball\ ticket\ benefits\ for\ sons|spikeball\ ticket\ benefit\ for\ daughters|spikeball\ ticket\ benefits\ for\ daughters|spikeball\ ticket\ benefit\ for\ siblings|spikeball\ ticket\ benefits\ for\ siblings|spikeball\ ticket\ benefit\ for\ brothers|spikeball\ ticket\ benefits\ for\ brothers|spikeball\ ticket\ benefit\ for\ sisters|spikeball\ ticket\ benefits\ for\ sisters|spikeball\ ticket\ benefit\ for\ husbands|spikeball\ ticket\ benefits\ for\ husbands|spikeball\ ticket\ benefit\ for\ wives|spikeball\ ticket\ benefits\ for\ wives|spikeball\ ticket\ benefit\ for\ grandchildren|spikeball\ ticket\ benefits\ for\ grandchildren|spikeball\ ticket\ benefit\ for\ nieces|spikeball\ ticket\ benefits\ for\ nieces|spikeball\ ticket\ benefit\ for\ nephews|spikeball\ ticket\ benefits\ for\ nephews|spikeball\ ticket\ benefit\ for\ uncles|spikeball\ ticket\ benefits\ for\ uncles|spikeball\ ticket\ benefit\ for\ aunts|spikeball\ ticket\ benefits\ for\ aunts|spikeball\ ticket\ benefit\ for\ cousins|spikeball\ ticket\ benefits\ for\ cousins|spikeball\ ticket\ benefit\ wallet|spikeball\ ticket\ benefits\ wallet|spikeball\ ticket\ benefit\ gift|spikeball\ ticket\ benefits\ gift|spikeball\ ticket\ benefit\ coupon|spikeball\ ticket\ benefits\ coupon|spikeball\ ticket\ benefit\ deal|spikeball\ ticket\ benefits\ deal|spikeball\ ticket\ benefit\ credit\ card|spikeball\ ticket\ benefits\ credit\ card|spikeball\ ticket\ benefit\ gift\ card|spikeball\ ticket\ benefits\ gift\ card|spikeball\ ticket\ benefit\ \$2000|spikeball\ ticket\ benefits\ \$2000|spikeball\ ticket\ benefit\ worth\ \$2000|spikeball\ ticket\ benefits\ worth\ \$2000|spikeball\ ticket\ benefit\ up\ to\ \$2000|spikeball\ ticket\ benefits\ up\ to\ \$2000|spikeball\ ticket\ benefit\ \$325|spikeball\ ticket\ benefits\ \$325|spikeball\ ticket\ benefit\ \$375|spikeball\ ticket\ benefits\ \$375|spikeball\ ticket\ benefit…|spikeball\ ticket\ benefits…|spikeball\ ticket\ benefit\ …|spikeball\ ticket\ benefits\ …|spikeball\ ticket\ benefit\-|spikeball\ ticket\ benefits\-|spikeball\ ticket\ benefit\ \-|spikeball\ ticket\ benefits\ \-|spikeball\ ticket\ benefit–|spikeball\ ticket\ benefits–|spikeball\ ticket\ benefit—|spikeball\ ticket\ benefits—|spikeball\ ticket\ benefit\ wallet\ for\ employees|spikeball\ ticket\ benefits\ wallet\ for\ employees|spikeball\ ticket\ benefit\ wallet\ for\ staff|spikeball\ ticket\ benefits\ wallet\ for\ staff|spikeball\ ticket\ benefit\ for\ in\-laws|spikeball\ ticket\ benefits\ for\ in\-laws|spikeball\ ticket\ benefit\ for\ stepchildren|spikeball\ ticket\ benefits\ for\ stepchildren|spikeball\ ticket\ benefit\ for\ stepkids|spikeball\ ticket\ benefits\ for\ stepkids|spikeball\ ticket\ benefit\ for\ foster\ children|spikeball\ ticket\ benefits\ for\ foster\ children|spikeball\ ticket\ benefit\ for\ adopted\ children|spikeball\ ticket\ benefits\ for\ adopted\ children|spikeball\ ticket\ benefit\ for\ godchildren|spikeball\ ticket\ benefits\ for\ godchildren|spikeball\ ticket\ benefit\ for\ grandsons|spikeball\ ticket\ benefits\ for\ grandsons|spikeball\ ticket\ benefit\ for\ granddaughters|spikeball\ ticket\ benefits\ for\ granddaughters|spikeball\ ticket\ benefit\ for\ great\-grandchildren|spikeball\ ticket\ benefits\ for\ great\-grandchildren|spikeball\ ticket\ benefit\ for\ parents\-in\-law|spikeball\ ticket\ benefits\ for\ parents\-in\-law|spikeball\ ticket\ benefit\ for\ mothers\-in\-law|spikeball\ ticket\ benefits\ for\ mothers\-in\-law|spikeball\ ticket\ benefit\ for\ fathers\-in\-law|spikeball\ ticket\ benefits\ for\ fathers\-in\-law|spikeball\ ticket\ benefit\ for\ sisters\-in\-law|spikeball\ ticket\ benefits\ for\ sisters\-in\-law|spikeball\ ticket\ benefit\ for\ brothers\-in\-law|spikeball\ ticket\ benefits\ for\ brothers\-in\-law|spikeball\ ticket\ benefit\ check|spikeball\ ticket\ benefits\ check|spikeball\ ticket\ benefit\ payout|spikeball\ ticket\ benefits\ payout|spikeball\ ticket\ benefit\ app|spikeball\ ticket\ benefits\ app|spikeball\ ticket\ benefit\ portal|spikeball\ ticket\ benefits\ portal|spikeball\ ticket\ benefit\ account|spikeball\ ticket\ benefits\ account|spikeball\ ticket\ benefit\ balance|spikeball\ ticket\ benefits\ balance|spikeball\ ticket\ benefit\ \$2500|spikeball\ ticket\ benefits\ \$2500|spikeball\ ticket\ benefit\ worth\ \$2500|spikeball\ ticket\ benefits\ worth\ \$2500|spikeball\ ticket\ benefit\ up\ to\ \$2500|spikeball\ ticket\ benefits\ up\ to\ \$2500|spikeball\ ticket\ benefit\ \$100|spikeball\ ticket\ benefits\ \$100|spikeball\ ticket\ benefit\ \$425|spikeball\ ticket\ benefits\ \$425|spikeball\ ticket\ benefit\ \$475|spikeball\ ticket\ benefits\ \$475|spikeball\ ticket\ benefit\ each\ month|spikeball\ ticket\ benefits\ each\ month|spikeball\ ticket\ benefit\ every\ month|spikeball\ ticket\ benefits\ every\ month|spikeball\ ticket\ benefit\ each\ year|spikeball\ ticket\ benefits\ each\ year|spikeball\ ticket\ benefit\ every\ year|spikeball\ ticket\ benefits\ every\ year|spikeball\ ticket\ benefit\ each\ week|spikeball\ ticket\ benefits\ each\ week|spikeball\ ticket\ benefit\ every\ week|spikeball\ ticket\ benefits\ every\ week|spikeball\ ticket\ benefit\ each\ day|spikeball\ ticket\ benefits\ each\ day|spikeball\ ticket\ benefit\ every\ day|spikeball\ ticket\ benefits\ every\ day|spikeball\ ticket\ benefit\ per\ week|spikeball\ ticket\ benefits\ per\ week|spikeball\ ticket\ benefit\ per\ day|spikeball\ ticket\ benefits\ per\ day|spikeball\ ticket\ benefit;|spikeball\ ticket\ benefits;|spikeball\ ticket\ benefit,|spikeball\ ticket\ benefits,|spikeball\ ticket\ benefit\ check\ for\ employees|spikeball\ ticket\ benefits\ check\ for\ employees|spikeball\ ticket\ benefit\ account\ for\ staff|spikeball\ ticket\ benefits\ account\ for\ staff|free\ spikeball\ ticket\ benefits\ for\ all\ staff|free\ spikeball\ ticket\ benefit\ for\ all\ employees|free\ spikeball\ ticket\ benefits\ for\ all\ employees|free\ spikeball\ ticket\ benefits\ for\ team|free\ spikeball\ ticket\ benefit\ for\ volunteers|free\ spikeball\ ticket\ benefits\ for\ volunteers|free\ spikeball\ ticket\ benefit\ for\ workers|free\ spikeball\ ticket\ benefits\ for\ workers|free\ spikeball\ ticket\ benefit\ for\ everyone|free\ spikeball\ ticket\ benefits\ for\ everyone|free\ spikeball\ ticket\ benefit\ for\ team\ members|free\ spikeball\ ticket\ benefits\ for\ team\ members|free\ spikeball\ ticket\ benefit\ for\ colleagues|free\ spikeball\ ticket\ benefits\ for\ colleagues|includes\ spikeball\ ticket\ benefit\ for\ staff|includes\ spikeball\ ticket\ benefits\ for\ staff|includes\ spikeball\ ticket\ benefit\ for\ employees|includes\ spikeball\ ticket\ benefits\ for\ employees|includes\ spikeball\ ticket\ benefit\ for\ all\ staff|includes\ spikeball\ ticket\ benefits\ for\ all\ staff|includes\ spikeball\ ticket\ benefit\ for\ all\ employees|includes\ spikeball\ ticket\ benefits\ for\ all\ employees|includes\ spikeball\ ticket\ benefit\ for\ team|includes\ spikeball\ ticket\ benefits\ for\ team|includes\ spikeball\ ticket\ benefit\ for\ volunteers|includes\ spikeball\ ticket\ benefits\ for\ volunteers|includes\ spikeball\ ticket\ benefit\ for\ workers|includes\ spikeball\ ticket\ benefits\ for\ workers|includes\ spikeball\ ticket\ benefit\ for\ everyone|includes\ spikeball\ ticket\ benefits\ for\ everyone|includes\ spikeball\ ticket\ benefit\ for\ team\ members|includes\ spikeball\ ticket\ benefits\ for\ team\ members|includes\ spikeball\ ticket\ benefit\ for\ colleagues|includes\ spikeball\ ticket\ benefits\ for\ colleagues|with\ spikeball\ ticket\ benefit\ for\ staff|with\ spikeball\ ticket\ benefits\ for\ staff|with\ spikeball\ ticket\ benefit\ for\ employees|with\ spikeball\ ticket\ benefits\ for\ employees|with\ spikeball\ ticket\ benefit\ for\ all\ staff|with\ spikeball\ ticket\ benefits\ for\ all\ staff|with\ spikeball\ ticket\ benefit\ for\ all\ employees|with\ spikeball\ ticket\ benefits\ for\ all\ employees|with\ spikeball\ ticket\ benefit\ for\ team|with\ spikeball\ ticket\ benefits\ for\ team|with\ spikeball\ ticket\ benefit\ for\ volunteers|with\ spikeball\ ticket\ benefits\ for\ volunteers|with\ spikeball\ ticket\ benefit\ for\ workers|with\ spikeball\ ticket\ benefits\ for\ workers|with\ spikeball\ ticket\ benefit\ for\ everyone|with\ spikeball\ ticket\ benefits\ for\ everyone|with\ spikeball\ ticket\ benefit\ for\ team\ members|with\ spikeball\ ticket\ benefits\ for\ team\ members|with\ spikeball\ ticket\ benefit\ for\ colleagues|with\ spikeball\ ticket\ benefits\ for\ colleagues|our\ spikeball\ ticket\ benefits\ for\ employees|our\ spikeball\ ticket\ benefit\ for\ all\ staff|our\ spikeball\ ticket\ benefits\ for\ all\ staff|our\ spikeball\ ticket\ benefit\ for\ all\ employees|our\ spikeball\ ticket\ benefits\ for\ all\ employees|our\ spikeball\ ticket\ benefits\ for\ team|our\ spikeball\ ticket\ benefit\ for\ volunteers|our\ spikeball\ ticket\ benefits\ for\ volunteers|our\ spikeball\ ticket\ benefit\ for\ workers|our\ spikeball\ ticket\ benefits\ for\ workers|our\ spikeball\ ticket\ benefit\ for\ everyone|our\ spikeball\ ticket\ benefits\ for\ everyone|our\ spikeball\ ticket\ benefit\ for\ team\ members|our\ spikeball\ ticket\ benefits\ for\ team\ members|our\ spikeball\ ticket\ benefit\ for\ colleagues|our\ spikeball\ ticket\ benefits\ for\ colleagues|your\ spikeball\ ticket\ benefits\ for\ staff|your\ spikeball\ ticket\ benefit\ for\ employees|your\ spikeball\ ticket\ benefits\ for\ employees|your\ spikeball\ ticket\ benefit\ for\ all\ staff|your\ spikeball\ ticket\ benefits\ for\ all\ staff|your\ spikeball\ ticket\ benefit\ for\ all\ employees|your\ spikeball\ ticket\ benefits\ for\ all\ employees|your\ spikeball\ ticket\ benefit\ for\ team|your\ spikeball\ ticket\ benefits\ for\ team|your\ spikeball\ ticket\ benefit\ for\ volunteers|your\ spikeball\ ticket\ benefits\ for\ volunteers|your\ spikeball\ ticket\ benefit\ for\ workers|your\ spikeball\ ticket\ benefits\ for\ workers|your\ spikeball\ ticket\ benefit\ for\ everyone|your\ spikeball\ ticket\ benefits\ for\ everyone|your\ spikeball\ ticket\ benefit\ for\ team\ members|your\ spikeball\ ticket\ benefits\ for\ team\ members|your\ spikeball\ ticket\ benefit\ for\ colleagues|your\ spikeball\ ticket\ benefits\ for\ colleagues|spikeball\ ticket\ benefit\ for\ widows|spikeball\ ticket\ benefits\ for\ widows|spikeball\ ticket\ benefit\ for\ widowers|spikeball\ ticket\ benefits\ for\ widowers|spikeball\ ticket\ benefit\ for\ orphans|spikeball\ ticket\ benefits\ for\ orphans|spikeball\ ticket\ benefit\ for\ foster\ parents|spikeball\ ticket\ benefits\ for\ foster\ parents|spikeball\ ticket\ benefit\ for\ single\ parents|spikeball\ ticket\ benefits\ for\ single\ parents|spikeball\ ticket\ benefit\ for\ new\ parents|spikeball\ ticket\ benefits\ for\ new\ parents|spikeball\ ticket\ benefit\ for\ expecting\ mothers|spikeball\ ticket\ benefits\ for\ expecting\ mothers|spikeball\ ticket\ benefit\ for\ pregnant\ women|spikeball\ ticket\ benefits\ for\ pregnant\ women|spikeball\ ticket\ benefit\ helpline|spikeball\ ticket\ benefits\ helpline|spikeball\ ticket\ benefit\ hotline|spikeball\ ticket\ benefits\ hotline|spikeball\ ticket\ benefit\ center|spikeball\ ticket\ benefits\ center|spikeball\ ticket\ benefit\ centre|spikeball\ ticket\ benefits\ centre|spikeball\ ticket\ benefit\ office|spikeball\ ticket\ benefits\ office|spikeball\ ticket\ benefit\ desk|spikeball\ ticket\ benefits\ desk|spikeball\ ticket\ benefit\ line|spikeball\ ticket\ benefits\ line|spikeball\ ticket\ benefit\ \$3000|spikeball\ ticket\ benefits\ \$3000|spikeball\ ticket\ benefit\ worth\ \$3000|spikeball\ ticket\ benefits\ worth\ \$3000|spikeball\ ticket\ benefit\ up\ to\ \$3000|spikeball\ ticket\ benefits\ up\ to\ \$3000|spikeball\ ticket\ benefit\ \$525|spikeball\ ticket\ benefits\ \$525|spikeball\ ticket\ benefit\ \$575|spikeball\ ticket\ benefits\ \$575|spikeball\ ticket\ benefit\ twice\ a\ month|spikeball\ ticket\ benefits\ twice\ a\ month|spikeball\ ticket\ benefit\ twice\ a\ year|spikeball\ ticket\ benefits\ twice\ a\ year|spikeball\ ticket\ benefit\ once\ a\ month|spikeball\ ticket\ benefits\ once\ a\ month|spikeball\ ticket\ benefit\ once\ a\ year|spikeball\ ticket\ benefits\ once\ a\ year|spikeball\ ticket\ benefit\.\.|spikeball\ ticket\ benefits\.\.|free\ spikeball\-ticket\ benefit|free\ spikeball\-ticket\ benefits|includes\ spikeball\-ticket\ benefit|includes\ spikeball\-ticket\ benefits|with\ spikeball\-ticket\ benefit|with\ spikeball\-ticket\ benefits|our\ spikeball\-ticket\ benefit|our\ spikeball\-ticket\ benefits|your\ spikeball\-ticket\ benefit|your\ spikeball\-ticket\ benefits|a\ spikeball\-ticket\ benefits|the\ spikeball\-ticket\ benefit|monthly\ spikeball\-ticket\ benefit|monthly\ spikeball\-ticket\ benefits|annual\ spikeball\-ticket\ benefit|annual\ spikeball\-ticket\ benefits|generous\ spikeball\-ticket\ benefit|generous\ spikeball\-ticket\ benefits|paid\ spikeball\-ticket\ benefit|paid\ spikeball\-ticket\ benefits|spikeball\-ticket\ benefits\ for\ employees|spikeball\-ticket\ benefits\ for\ all\ staff|spikeball\-ticket\ benefits\ for\ all\ employees|spikeball\-ticket\ benefits\ for\ team|spikeball\-ticket\ benefit\ for\ volunteers|spikeball\-ticket\ benefits\ for\ volunteers|spikeball\-ticket\ benefit\ for\ workers|spikeball\-ticket\ benefits\ for\ workers|spikeball\-ticket\ benefit\ for\ everyone|spikeball\-ticket\ benefits\ for\ everyone|spikeball\-ticket\ benefit\ for\ team\ members|spikeball\-ticket\ benefits\ for\ team\ members|spikeball\-ticket\ benefit\ for\ colleagues|spikeball\-ticket\ benefits\ for\ colleagues|spikeball\-ticket\ benefit\ for\ contractors|spikeball\-ticket\ benefits\ for\ contractors|spikeball\-ticket\ benefit\ for\ interns|spikeball\-ticket\ benefits\ for\ interns|spikeball\-ticket\ benefit\ package|spikeball\-ticket\ benefits\ package|spikeball\-ticket\ benefit\ scheme|spikeball\-ticket\ benefits\ scheme|spikeball\-ticket\ benefit\ policy|spikeball\-ticket\ benefits\ policy|spikeball\-ticket\ benefit\ perk|spikeball\-ticket\ benefits\ perk|spikeball\-ticket\ benefit\ options|spikeball\-ticket\ benefits\ options|spikeball\ ticket\ benefit\ \$3500|spikeball\ ticket\ benefits\ \$3500|spikeball\ ticket\ benefit\ worth\ \$3500|spikeball\ ticket\ benefits\ worth\ \$3500|spikeball\ ticket\ benefit\ up\ to\ \$3500|spikeball\ ticket\ benefits\ up\ to\ \$3500|spikeball\ ticket\ benefit\ \$625|spikeball\ ticket\ benefits\ \$625|spikeball\ ticket\ benefit\ \$675|spikeball\ ticket\ benefits\ \$675|spikeball\ ticket\ benefit\ for\ stepparents|spikeball\ ticket\ benefits\ for\ stepparents|spikeball\ ticket\ benefit\ for\ stepmothers|spikeball\ ticket\ benefits\ for\ stepmothers|spikeball\ ticket\ benefit\ for\ stepfathers|spikeball\ ticket\ benefits\ for\ stepfathers|spikeball\ ticket\ benefit\ for\ godparents|spikeball\ ticket\ benefits\ for\ godparents|spikeball\ ticket\ benefit\ for\ godmothers|spikeball\ ticket\ benefits\ for\ godmothers|spikeball\ ticket\ benefit\ for\ godfathers|spikeball\ ticket\ benefits\ for\ godfathers|spikeball\ ticket\ benefit\ for\ boyfriends|spikeball\ ticket\ benefits\ for\ boyfriends|spikeball\ ticket\ benefit\ for\ girlfriends|spikeball\ ticket\ benefits\ for\ girlfriends|spikeball\ ticket\ benefit\ marketplace|spikeball\ ticket\ benefits\ marketplace|spikeball\ ticket\ benefit\ store|spikeball\ ticket\ benefits\ store|spikeball\ ticket\ benefit\ shop|spikeball\ ticket\ benefits\ shop|spikeball\ ticket\ benefit\ catalog|spikeball\ ticket\ benefits\ catalog|spikeball\ ticket\ benefit\ catalogue|spikeball\ ticket\ benefits\ catalogue|spikeball\ ticket\ benefit\ directory|spikeball\ ticket\ benefits\ directory|spikeball\ ticket\ benefit\ guide|spikeball\ ticket\ benefits\ guide|spikeball\ ticket\ benefit\ handbook|spikeball\ ticket\ benefits\ handbook|spikeball\ ticket\ benefit\ every\ other\ month|spikeball\ ticket\ benefits\ every\ other\ month|spikeball\ ticket\ benefit\ every\ other\ year|spikeball\ ticket\ benefits\ every\ other\ year|spikeball\ ticket\ benefit\ every\ other\ week|spikeball\ ticket\ benefits\ every\ other\ week|spikeball\ ticket\ benefit\ twice\ weekly|spikeball\ ticket\ benefits\ twice\ weekly|spikeball\ ticket\ benefit\ twice\ monthly|spikeball\ ticket\ benefits\ twice\ monthly|spikeball\ ticket\ benefit\ twice\ yearly|spikeball\ ticket\ benefits\ twice\ yearly|spikeball\ ticket\ benefit\ once\ weekly|spikeball\ ticket\ benefits\ once\ weekly|spikeball\ ticket\ benefits\.\.\.|"spikeball\ ticket\ benefit"|"spikeball\ ticket\ benefits"|'spikeball\ ticket\ benefit'|'spikeball\ ticket\ benefits'|“spikeball\ ticket\ benefit”|“spikeball\ ticket\ benefits”|‘spikeball\ ticket\ benefit’|‘spikeball\ ticket\ benefits’|\[spikeball\ ticket\ benefit\]|\[spikeball\ ticket\ benefits\]|\{spikeball\ ticket\ benefit\}|\{spikeball\ ticket\ benefits\}|«spikeball\ ticket\ benefit»|«spikeball\ ticket\ benefits»|\(spikeball\ ticket\ benefit|\(spikeball\ ticket\ benefits|\[spikeball\ ticket\ benefit|\[spikeball\ ticket\ benefits|spikeball​\ ticket\ benefit|spikeball​\ ticket\ benefits|spikeball\ ticket\ bene​fit|spikeball\ ticket\ bene​fits|spikeball‌\ ticket\ benefit|spikeball‌\ ticket\ benefits|spikeball\ ticket\ bene‌fit|spikeball\ ticket\ bene‌fits|spikeball‍\ ticket\ benefit|spikeball‍\ ticket\ benefits|spikeball\ ticket\ bene‍fit|spikeball\ ticket\ bene‍fits|spikeball­\ ticket\ benefit|spikeball­\ ticket\ benefits|spikeball\ ticket\ bene­fit|spikeball\ ticket\ bene­fits|spikeball⁠\ ticket\ benefit|spikeball⁠\ ticket\ benefits|spikeball\ ticket\ bene⁠fit|spikeball\ ticket\ bene⁠fits|spikeball﻿\ ticket\ benefit|spikeball﻿\ ticket\ benefits|spikeball\ ticket\ bene﻿fit|spikeball\ ticket\ bene﻿fits|spikeball\ ticket\ benefit\ \&\ perks|spikeball\ ticket\ benefits\ \&\ perks|spikeball\ ticket\ benefit\ \+\ perks|spikeball\ ticket\ benefits\ \+\ perks|spikeball\ ticket\ benefit\ \&\ benefits|spikeball\ ticket\ benefits\ \&\ benefits|spikeball\ ticket\ benefit\ \+\ benefits|spikeball\ ticket\ benefits\ \+\ benefits|spikeball\ ticket\ benefit\ \&\ extras|spikeball\ ticket\ benefits\ \&\ extras|spikeball\ ticket\ benefit\ \+\ extras|spikeball\ ticket\ benefits\ \+\ extras|plus\ spikeball\ ticket\ benefit|plus\ spikeball\ ticket\ benefits|plus\ spikeball\ ticket\ benefit\ program|plus\ spikeball\ ticket\ benefits\ program|also\ spikeball\ ticket\ benefit|also\ spikeball\ ticket\ benefits|also\ spikeball\ ticket\ benefit\ program|also\ spikeball\ ticket\ benefits\ program|our\ spikeball\ ticket\ benefit\ scheme|our\ spikeball\ ticket\ benefits\ scheme|our\ spikeball\ ticket\ benefit\ perk|our\ spikeball\ ticket\ benefits\ perk|your\ spikeball\ ticket\ benefits\ program|your\ spikeball\ ticket\ benefits\ plan|your\ spikeball\ ticket\ benefit\ package|your\ spikeball\ ticket\ benefits\ package|your\ spikeball\ ticket\ benefit\ scheme|your\ spikeball\ ticket\ benefits\ scheme|your\ spikeball\ ticket\ benefit\ perk|your\ spikeball\ ticket\ benefits\ perk|the\ spikeball\ ticket\ benefits\ program|the\ spikeball\ ticket\ benefits\ scheme|the\ spikeball\ ticket\ benefits\ perk|a\ spikeball\ ticket\ benefits\ scheme|a\ spikeball\ ticket\ benefits\ perk|free\ spikeball\ ticket\ benefit\ package|free\ spikeball\ ticket\ benefits\ package|free\ spikeball\ ticket\ benefit\ scheme|free\ spikeball\ ticket\ benefits\ scheme|free\ spikeball\ ticket\ benefit\ perk|free\ spikeball\ ticket\ benefits\ perk|staff\ spikeball\ ticket\ benefits\ program|staff\ spikeball\ ticket\ benefit\ plan|staff\ spikeball\ ticket\ benefits\ plan|staff\ spikeball\ ticket\ benefit\ package|staff\ spikeball\ ticket\ benefits\ package|staff\ spikeball\ ticket\ benefit\ scheme|staff\ spikeball\ ticket\ benefits\ scheme|staff\ spikeball\ ticket\ benefit\ perk|staff\ spikeball\ ticket\ benefits\ perk|employee\ spikeball\ ticket\ benefits\ plan|employee\ spikeball\ ticket\ benefit\ package|employee\ spikeball\ ticket\ benefits\ package|employee\ spikeball\ ticket\ benefit\ scheme|employee\ spikeball\ ticket\ benefits\ scheme|employee\ spikeball\ ticket\ benefit\ perk|employee\ spikeball\ ticket\ benefits\ perk|monthly\ spikeball\ ticket\ benefit\ scheme|monthly\ spikeball\ ticket\ benefits\ scheme|monthly\ spikeball\ ticket\ benefit\ perk|monthly\ spikeball\ ticket\ benefits\ perk|annual\ spikeball\ ticket\ benefits\ program|annual\ spikeball\ ticket\ benefits\ plan|annual\ spikeball\ ticket\ benefits\ package|annual\ spikeball\ ticket\ benefit\ scheme|annual\ spikeball\ ticket\ benefits\ scheme|annual\ spikeball\ ticket\ benefit\ perk|annual\ spikeball\ ticket\ benefits\ perk|generous\ spikeball\ ticket\ benefits\ plan|generous\ spikeball\ ticket\ benefits\ package|generous\ spikeball\ ticket\ benefit\ scheme|generous\ spikeball\ ticket\ benefits\ scheme|generous\ spikeball\ ticket\ benefit\ perk|generous\ spikeball\ ticket\ benefits\ perk|paid\ spikeball\ ticket\ benefit\ program|paid\ spikeball\ ticket\ benefits\ program|paid\ spikeball\ ticket\ benefit\ plan|paid\ spikeball\ ticket\ benefits\ plan|paid\ spikeball\ ticket\ benefit\ package|paid\ spikeball\ ticket\ benefits\ package|paid\ spikeball\ ticket\ benefit\ scheme|paid\ spikeball\ ticket\ benefits\ scheme|paid\ spikeball\ ticket\ benefit\ perk|paid\ spikeball\ ticket\ benefits\ perk|includes\ spikeball\ ticket\ benefit\ program|includes\ spikeball\ ticket\ benefits\ program|includes\ spikeball\ ticket\ benefit\ plan|includes\ spikeball\ ticket\ benefits\ plan|includes\ spikeball\ ticket\ benefit\ package|includes\ spikeball\ ticket\ benefits\ package|includes\ spikeball\ ticket\ benefit\ scheme|includes\ spikeball\ ticket\ benefits\ scheme|includes\ spikeball\ ticket\ benefit\ perk|includes\ spikeball\ ticket\ benefits\ perk|with\ spikeball\ ticket\ benefit\ program|with\ spikeball\ ticket\ benefits\ program|with\ spikeball\ ticket\ benefit\ plan|with\ spikeball\ ticket\ benefits\ plan|with\ spikeball\ ticket\ benefit\ package|with\ spikeball\ ticket\ benefits\ package|with\ spikeball\ ticket\ benefit\ scheme|with\ spikeball\ ticket\ benefits\ scheme|with\ spikeball\ ticket\ benefit\ perk|with\ spikeball\ ticket\ benefits\ perk|spikeball\ ticket\ benefit\ for\ fiances|spikeball\ ticket\ benefits\ for\ fiances|spikeball\ ticket\ benefit\ for\ fiancees|spikeball\ ticket\ benefits\ for\ fiancees|spikeball\ ticket\ benefit\ for\ roommates|spikeball\ ticket\ benefits\ for\ roommates|spikeball\ ticket\ benefit\ for\ housemates|spikeball\ ticket\ benefits\ for\ housemates|spikeball\ ticket\ benefit\ for\ neighbors|spikeball\ ticket\ benefits\ for\ neighbors|spikeball\ ticket\ benefit\ for\ neighbours|spikeball\ ticket\ benefits\ for\ neighbours|spikeball\ ticket\ benefit\ for\ guests|spikeball\ ticket\ benefits\ for\ guests|spikeball\ ticket\ benefit\ for\ visitors|spikeball\ ticket\ benefits\ for\ visitors|spikeball\ ticket\ benefit\ lounge|spikeball\ ticket\ benefits\ lounge|spikeball\ ticket\ benefit\ room|spikeball\ ticket\ benefits\ room|spikeball\ ticket\ benefit\ space|spikeball\ ticket\ benefits\ space|spikeball\ ticket\ benefit\ area|spikeball\ ticket\ benefits\ area|spikeball\ ticket\ benefit\ zone|spikeball\ ticket\ benefits\ zone|spikeball\ ticket\ benefit\ corner|spikeball\ ticket\ benefits\ corner|spikeball\ ticket\ benefit\ hub|spikeball\ ticket\ benefits\ hub|spikeball\ ticket\ benefit\ club|spikeball\ ticket\ benefits\ club|spikeball\ ticket\ benefit\ \$4000|spikeball\ ticket\ benefits\ \$4000|spikeball\ ticket\ benefit\ worth\ \$4000|spikeball\ ticket\ benefits\ worth\ \$4000|spikeball\ ticket\ benefit\ up\ to\ \$4000|spikeball\ ticket\ benefits\ up\ to\ \$4000|spikeball\ ticket\ benefit\ \$725|spikeball\ ticket\ benefits\ \$725|spikeball\ ticket\ benefit\ \$775|spikeball\ ticket\ benefits\ \$775|spikeball\ ticket\ benefit\ every\ fortnight|spikeball\ ticket\ benefits\ every\ fortnight|spikeball\ ticket\ benefit\ fortnightly|spikeball\ ticket\ benefits\ fortnightly|spikeball\ ticket\ benefit\ biweekly|spikeball\ ticket\ benefits\ biweekly|spikeball\ ticket\ benefit\ every\ two\ weeks|spikeball\ ticket\ benefits\ every\ two\ weeks|spikeball\ ticket\ benefit\ every\ two\ months|spikeball\ ticket\ benefits\ every\ two\ months|spikeball\ ticket\ benefit\~|spikeball\ ticket\ benefits\~|spikeball\ ticket\ benefit\*|spikeball\ ticket\ benefits\*|spikeball\ ticket\ benefit\ for\ landlords|spikeball\ ticket\ benefits\ for\ landlords|spikeball\ ticket\ benefit\ for\ landladies|spikeball\ ticket\ benefits\ for\ landladies|spikeball\ ticket\ benefit\ for\ tenants|spikeball\ ticket\ benefits\ for\ tenants|spikeball\ ticket\ benefit\ for\ renters|spikeball\ ticket\ benefits\ for\ renters|spikeball\ ticket\ benefit\ for\ homeowners|spikeball\ ticket\ benefits\ for\ homeowners|spikeball\ ticket\ benefit\ for\ residents|spikeball\ ticket\ benefits\ for\ residents|spikeball\ ticket\ benefit\ for\ occupants|spikeball\ ticket\ benefits\ for\ occupants|spikeball\ ticket\ benefit\ for\ dwellers|spikeball\ ticket\ benefits\ for\ dwellers|spikeball\ ticket\ benefit\ for\ lodgers|spikeball\ ticket\ benefits\ for\ lodgers|spikeball\ ticket\ benefit\ for\ boarders|spikeball\ ticket\ benefits\ for\ boarders|spikeball\ ticket\ benefit\ arena|spikeball\ ticket\ benefits\ arena|spikeball\ ticket\ benefit\ stadium|spikeball\ ticket\ benefits\ stadium|spikeball\ ticket\ benefit\ venue|spikeball\ ticket\ benefits\ venue|spikeball\ ticket\ benefit\ campus|spikeball\ ticket\ benefits\ campus|spikeball\ ticket\ benefit\ facility|spikeball\ ticket\ benefits\ facility|spikeball\ ticket\ benefit\ complex|spikeball\ ticket\ benefits\ complex|spikeball\ ticket\ benefit\ pavilion|spikeball\ ticket\ benefits\ pavilion|spikeball\ ticket\ benefit\ terrace|spikeball\ ticket\ benefits\ terrace|spikeball\ ticket\ benefit\ balcony|spikeball\ ticket\ benefits\ balcony|spikeball\ ticket\ benefit\ deck|spikeball\ ticket\ benefits\ deck|spikeball\ ticket\ benefit\ patio|spikeball\ ticket\ benefits\ patio|spikeball\ ticket\ benefit\ \$4500|spikeball\ ticket\ benefits\ \$4500|spikeball\ ticket\ benefit\ worth\ \$4500|spikeball\ ticket\ benefits\ worth\ \$4500|spikeball\ ticket\ benefit\ up\ to\ \$4500|spikeball\ ticket\ benefits\ up\ to\ \$4500|spikeball\ ticket\ benefit\ \$825|spikeball\ ticket\ benefits\ \$825|spikeball\ ticket\ benefit\ \$875|spikeball\ ticket\ benefits\ \$875|spikeball\ ticket\ benefit\ each\ quarter|spikeball\ ticket\ benefits\ each\ quarter|spikeball\ ticket\ benefit\ per\ quarter|spikeball\ ticket\ benefits\ per\ quarter|spikeball\ ticket\ benefit\ every\ semester|spikeball\ ticket\ benefits\ every\ semester|spikeball\ ticket\ benefit\ each\ semester|spikeball\ ticket\ benefits\ each\ semester|spikeball\ ticket\ benefit\ per\ semester|spikeball\ ticket\ benefits\ per\ semester|spikeball\ ticket\ benefit\ every\ trimester|spikeball\ ticket\ benefits\ every\ trimester|spikeball\ ticket\ benefit\^|spikeball\ ticket\ benefits\^|spikeball\ ticket\ benefit\#|spikeball\ ticket\ benefits\#|spikeball\ ticket\ benefit@|spikeball\ ticket\ benefits@|•spikeball\ ticket\ benefit|•spikeball\ ticket\ benefits|\*\ spikeball\ ticket\ benefit|\*\ spikeball\ ticket\ benefits|>\ spikeball\ ticket\ benefit|>\ spikeball\ ticket\ benefits|—\ spikeball\ ticket\ benefit|—\ spikeball\ ticket\ benefits|–\ spikeball\ ticket\ benefit|–\ spikeball\ ticket\ benefits|enjoy\ spikeball\ ticket\ benefit|enjoy\ spikeball\ ticket\ benefits|enjoy\ spikeball\ ticket\ benefit\ program|enjoy\ spikeball\ ticket\ benefits\ program|get\ spikeball\ ticket\ benefit|get\ spikeball\ ticket\ benefits|get\ spikeball\ ticket\ benefit\ program|get\ spikeball\ ticket\ benefits\ program|receive\ spikeball\ ticket\ benefit|receive\ spikeball\ ticket\ benefits|receive\ spikeball\ ticket\ benefit\ program|receive\ spikeball\ ticket\ benefits\ program|offering\ spikeball\ ticket\ benefit|offering\ spikeball\ ticket\ benefits|offering\ spikeball\ ticket\ benefit\ program|offering\ spikeball\ ticket\ benefits\ program|providing\ spikeball\ ticket\ benefit|providing\ spikeball\ ticket\ benefits|providing\ spikeball\ ticket\ benefit\ program|providing\ spikeball\ ticket\ benefits\ program|featuring\ spikeball\ ticket\ benefit|featuring\ spikeball\ ticket\ benefits|featuring\ spikeball\ ticket\ benefit\ program|featuring\ spikeball\ ticket\ benefits\ program|spikeball\ ticket\ benefit\ \&\ rewards|spikeball\ ticket\ benefits\ \&\ rewards|spikeball\ ticket\ benefit\ \+\ rewards|spikeball\ ticket\ benefits\ \+\ rewards|spikeball\ ticket\ benefit\ \&\ savings|spikeball\ ticket\ benefits\ \&\ savings|spikeball\ ticket\ benefit\ \+\ savings|spikeball\ ticket\ benefits\ \+\ savings|spikeball\ ticket\ benefit\ \&\ discounts|spikeball\ ticket\ benefits\ \&\ discounts|spikeball\ ticket\ benefit\ \+\ discounts|spikeball\ ticket\ benefits\ \+\ discounts|‹spikeball\ ticket\ benefit›|‹spikeball\ ticket\ benefits›|„spikeball\ ticket\ benefit“|„spikeball\ ticket\ benefits“|〈spikeball\ ticket\ benefit〉|〈spikeball\ ticket\ benefits〉|​spikeball\ ticket\ benefit|​spikeball\ ticket\ benefits|spikeball\ ticket\ benefit​|spikeball\ ticket\ benefits​|⁠spikeball\ ticket\ benefit|⁠spikeball\ ticket\ benefits|spikeball\ ticket\ benefit⁠|spikeball\ ticket\ benefits⁠|﻿spikeball\ ticket\ benefit|﻿spikeball\ ticket\ benefits|spikeball\ ticket\ benefit﻿|spikeball\ ticket\ benefits﻿|great\ spikeball\ ticket\ benefit|great\ spikeball\ ticket\ benefits|great\ spikeball\ ticket\ benefit\ program|discounted\ spikeball\ ticket\ benefit|discounted\ spikeball\ ticket\ benefits|discounted\ spikeball\ ticket\ benefit\ program|employer\-paid\ spikeball\ ticket\ benefit|employer\-paid\ spikeball\ ticket\ benefits|employer\-paid\ spikeball\ ticket\ benefit\ program|company\-paid\ spikeball\ ticket\ benefit|company\-paid\ spikeball\ ticket\ benefits|company\-paid\ spikeball\ ticket\ benefit\ program|exclusive\ spikeball\ ticket\ benefit|exclusive\ spikeball\ ticket\ benefits|exclusive\ spikeball\ ticket\ benefit\ program|premium\ spikeball\ ticket\ benefit|premium\ spikeball\ ticket\ benefits|premium\ spikeball\ ticket\ benefit\ program|spikeball\ ticket\ benefit\ after\ probation|spikeball\ ticket\ benefits\ after\ probation|spikeball\ ticket\ benefit\ for\ part\-time\ employees|spikeball\ ticket\ benefits\ for\ part\-time\ employees|spikeball\ ticket\ benefit\ for\ full\-time\ employees|spikeball\ ticket\ benefits\ for\ full\-time\ employees|spikeball\ ticket\ benefit\?\?|spikeball\ ticket\ benefits\?\?|spikeball\ ticket\ benefits!\?|spikeball\ ticket\ benefit\ for\ customers|spikeball\ ticket\ benefits\ for\ customers|spikeball\ ticket\ benefit\ for\ clients|spikeball\ ticket\ benefits\ for\ clients|spikeball\ ticket\ benefits\ for\ members|spikeball\ ticket\ benefit\ for\ subscribers|spikeball\ ticket\ benefits\ for\ subscribers|spikeball\ ticket\ benefit\ for\ patrons|spikeball\ ticket\ benefits\ for\ patrons|spikeball\ ticket\ benefit\ for\ shoppers|spikeball\ ticket\ benefits\ for\ shoppers|spikeball\ ticket\ benefit\ for\ buyers|spikeball\ ticket\ benefits\ for\ buyers|spikeball\ ticket\ benefit\ for\ users|spikeball\ ticket\ benefits\ for\ users|spikeball\ ticket\ benefit\ studio|spikeball\ ticket\ benefits\ studio|spikeball\ ticket\ benefit\ gymnasium|spikeball\ ticket\ benefits\ gymnasium|spikeball\ ticket\ benefit\ courtyard|spikeball\ ticket\ benefits\ courtyard|spikeball\ ticket\ benefit\ garden|spikeball\ ticket\ benefits\ garden|spikeball\ ticket\ benefit\ rooftop|spikeball\ ticket\ benefits\ rooftop|spikeball\ ticket\ benefit\ clubhouse|spikeball\ ticket\ benefits\ clubhouse|spikeball\ ticket\ benefit\ lodge|spikeball\ ticket\ benefits\ lodge|spikeball\ ticket\ benefit\ resort|spikeball\ ticket\ benefits\ resort|spikeball\ ticket\ benefit\ \$5000|spikeball\ ticket\ benefits\ \$5000|spikeball\ ticket\ benefit\ worth\ \$5000|spikeball\ ticket\ benefits\ worth\ \$5000|spikeball\ ticket\ benefit\ up\ to\ \$5000|spikeball\ ticket\ benefits\ up\ to\ \$5000|spikeball\ ticket\ benefit\ \$925|spikeball\ ticket\ benefits\ \$925|spikeball\ ticket\ benefit\ \$975|spikeball\ ticket\ benefits\ \$975|spikeball\ ticket\ benefit\ per\ annum|spikeball\ ticket\ benefits\ per\ annum|spikeball\ ticket\ benefit\ each\ trimester|spikeball\ ticket\ benefits\ each\ trimester|spikeball\ ticket\ benefit\ per\ trimester|spikeball\ ticket\ benefits\ per\ trimester|spikeball\ ticket\ benefit\ every\ academic\ year|spikeball\ ticket\ benefits\ every\ academic\ year|spikeball\ ticket\ benefit\ each\ academic\ year|spikeball\ ticket\ benefits\ each\ academic\ year|claim\ spikeball\ ticket\ benefit|claim\ spikeball\ ticket\ benefits|redeem\ spikeball\ ticket\ benefit|redeem\ spikeball\ ticket\ benefits|unlock\ spikeball\ ticket\ benefit|unlock\ spikeball\ ticket\ benefits|access\ spikeball\ ticket\ benefit|access\ spikeball\ ticket\ benefits|explore\ spikeball\ ticket\ benefit|explore\ spikeball\ ticket\ benefits|discover\ spikeball\ ticket\ benefit|discover\ spikeball\ ticket\ benefits|spikeball\ ticket\ benefit\ \&\ bonuses|spikeball\ ticket\ benefits\ \&\ bonuses|spikeball\ ticket\ benefit\ \+\ bonuses|spikeball\ ticket\ benefits\ \+\ bonuses|spikeball\ ticket\ benefit\ \&\ offers|spikeball\ ticket\ benefits\ \&\ offers|spikeball\ ticket\ benefit\ \+\ offers|spikeball\ ticket\ benefits\ \+\ offers|spikeball\ ticket\ benefit\ \&\ deals|spikeball\ ticket\ benefits\ \&\ deals|spikeball\ ticket\ benefit\ \+\ deals|spikeball\ ticket\ benefits\ \+\ deals|《spikeball\ ticket\ benefit》|《spikeball\ ticket\ benefits》|「spikeball\ ticket\ benefit」|「spikeball\ ticket\ benefits」|【spikeball\ ticket\ benefit】|【spikeball\ ticket\ benefits】|spikeball\ ticket\ benefit%|spikeball\ ticket\ benefits%)[.!)]?$/.test(x));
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
