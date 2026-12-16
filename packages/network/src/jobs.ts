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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:futsal\ credit\ benefit|futsal\ credit\ benefit\ program|futsal\ credit\ provided\ benefit|futsal\ credit\ allowance\ benefit|futsal\ credit\ stipend\ benefit|futsal\ credit\ coverage\ benefit|futsal\ credit\ perk\ benefit\ program|futsal\ credit\ access\ benefit\ program|futsal\ credit\ benefit\ provided|employee\ futsal\ credit\ benefit|futsal\ credit\ benefit\ program\ provided|futsal\ credit\ benefits|futsal\ credit\ benefit\ included|futsal\ credit\ benefit\ package|includes\ futsal\ credit\ benefit|free\ futsal\ credit\ benefit|futsal\ credit\ benefit\-program|futsal\-credit\ benefit\-program|futsal\ credit\ benefit\ plan|futsal\ credit\ benefit\ offered|futsal\ credit\ benefits\ program|futsal\ credit\-benefit|futsal\-credit\ benefit|futsal\-credit\-benefit|futsal\ credit\-benefit\ program|futsal\ credit\ benefits\ package|employee\ futsal\ credit\ benefits|futsal\ credit\ benefits\ included|futsal\-credit\ benefits|futsal\ credit\ benefits\ plan|futsal\ credit\ benefits\ offered|includes\ futsal\ credit\ benefits|free\ futsal\ credit\ benefits|a\ futsal\ credit\ benefit|the\ futsal\ credit\ benefit|\(futsal\ credit\ benefit\)|futsal\ credit\ benefit\?|futsal\ credit\ benefit:|futsal\ credit\ benefits\ program\ provided|futsal–credit\ benefit|a\ futsal\ credit\ benefits|the\ futsal\ credit\ benefits|free\ futsal\ credit\ benefits\ program|includes\ futsal\ credit\ benefit\ program|free\ futsal\ credit\ benefit\ program|futsal\ credit\ benefit\ available|futsal\ credit\ benefits\ available|employee\ futsal\ credit\ benefits\ program|our\ futsal\ credit\ benefit|with\ futsal\ credit\ benefit|futsal\ credit–benefit|futsal\ credit\ benefit\ for\ employees|futsal\ credit\ benefits\ for\ employees|futsal\ credit\ benefit\ for\ all\ employees|futsal\ credit\ benefits\ for\ all\ employees|futsal\ credit\ benefit\ for\ staff|futsal\ credit\ benefits\ for\ staff|futsal\ credit\ benefit\ for\ all\ staff|futsal\ credit\ benefits\ for\ all\ staff|futsal—credit\ benefit|futsal\ credit—benefit|futsal—credit\ benefits|futsal\ credit—benefits|futsal–credit\ benefits|futsal\ credit–benefits|futsal\ credit\-benefits|futsal\-credit\-benefits|futsal\ credit\-benefits\ program|futsal\-credit\ benefits\ program|futsal\-credit\ benefit\ program|futsal\-credit\ benefit\ plan|futsal\-credit\ benefits\ plan|futsal\ credit\ benefit\ programs|futsal\ credit\ benefits\ programs|futsal\ credit\ benefits\-program|futsal–credit\ benefit\ program|futsal—credit\ benefit\ program|a\ futsal\ credit\ benefit\ program|the\ futsal\ credit\ benefit\ program|a\ futsal\ credit\ benefits\ program|futsal–credit–benefit|futsal–credit–benefits|futsal—credit—benefit|futsal\ credit\ benefit\ for\ team|futsal\ credit\ benefits\ for\ team|futsal\ credit\ benefit\ for\ the\ team|futsal\ credit\ benefits\ for\ the\ team|including\ futsal\ credit\ benefit|including\ futsal\ credit\ benefits|includes\ a\ futsal\ credit\ benefit|includes\ the\ futsal\ credit\ benefit|including\ a\ futsal\ credit\ benefit|including\ the\ futsal\ credit\ benefit|your\ futsal\ credit\ benefit|futsal\ credit\ benefit\ packages|futsal\ credit\ benefit\ plans|futsal\ credit\ benefits\ packages|futsal\ credit\ benefits\ plans|futsal\ credit\ benefit\ for\ everyone|futsal\ credit\ benefits\ for\ everyone|futsal\ credit\ benefit\ for\ members|futsal\ credit\ benefit\ for\ workers|futsal—credit—benefits|futsal\ credit\ benefit\ for\ team\ members|futsal\ credit\ benefits\ for\ team\ members|futsal\ credit\ benefit\ for\ colleagues|futsal\ credit\ benefits\ for\ colleagues|futsal\ credit\ benefit\ for\ teammates|futsal\ credit\ benefits\ for\ teammates|futsal\ credit\ benefits\ for\ workers|futsal\ credit\ benefit\ for\ all\ workers|futsal\ credit\ benefit\ for\ personnel|futsal\ credit\ benefits\ for\ personnel|futsal\ credit\ benefits\ for\ all\ workers|futsal\ credit\ benefit\ for\ all\ colleagues|futsal\ credit\ benefit\ for\ all\ teammates|futsal\ credit\ benefits\ for\ all\ teammates|futsal\ credit\ benefit\ for\ all\ personnel|futsal\ credit\ benefits\ for\ all\ personnel|futsal\ credit\ benefits\ for\ all\ members|futsal\ credit\ benefit\ for\ all\ members|futsal\ credit\ benefit\ program\ for\ employees|futsal\ credit\ benefits\ program\ for\ employees|futsal\ credit\ benefit\ plan\ for\ staff|futsal\ credit\ benefits\ plan\ for\ staff|futsal\ credit\ benefit\ program\ for\ staff|futsal\ credit\ benefit\ plan\ for\ employees|futsal\ credit\ benefits\ program\ for\ staff|futsal\ credit\ benefits\ plan\ for\ employees|futsal\ credit\ benefit\ for\ our\ staff|futsal\ credit\ benefits\ for\ our\ staff|futsal\ credit\ benefit\ for\ our\ team|futsal\ credit\ benefits\ for\ our\ team|futsal\ credit\ benefit\ for\ our\ employees|employee\ futsal\ credit\ benefit\ program|employee\ futsal\ credit\ benefit\ plan|employees\ futsal\ credit\ benefit\ program|staff\ futsal\ credit\ benefit\ program|monthly\ futsal\ credit\ benefit|monthly\ futsal\ credit\ benefits|monthly\ futsal\ credit\ benefit\ program|monthly\ futsal\ credit\ benefits\ program|monthly\ futsal\ credit\ benefit\ plan|monthly\ futsal\ credit\ benefits\ plan|free\ futsal\ credit\ benefit\ plan|free\ futsal\ credit\ benefits\ plan|futsal\ credit\ benefit\ plan\ provided|futsal\ credit\ benefits\ plan\ provided|futsal\ credit\ benefit\ package\ provided|our\ futsal\ credit\ benefits|futsal\-credit\ benefit\ for\ staff|futsal\-credit\ benefits\ for\ staff|futsal\-credit\ benefit\ for\ employees|futsal\-credit\ benefit\ for\ team|futsal\-credit\ benefit\ for\ all\ employees|futsal\-credit\ benefit\ for\ all\ staff|futsal\ credit\ benefit\ for\ contractors|futsal\ credit\ benefits\ for\ contractors|futsal\ credit\ benefit\ scheme|futsal\ credit\ benefits\ scheme|a\ futsal\-credit\-benefit|a\ futsal\-credit\ benefit|a\ futsal\ credit\-benefit|the\ futsal\-credit\-benefit|the\ futsal\-credit\ benefits|the\ futsal\ credit\-benefits|the\ futsal\-credit\-benefits|futsal\-credit\ benefits\ programs|futsal\-credit\-benefits\ programs|futsal\ credit\-benefits\ programs|annual\ futsal\ credit\ benefit|annual\ futsal\ credit\ benefits|annual\ futsal\ credit\ benefit\ program|annual\ futsal\ credit\ benefit\ plan|futsal\ credit\ benefit\ for\ interns|futsal\ credit\ benefits\ for\ interns|futsal\ credit\ benefit\ program\ for\ interns|generous\ futsal\ credit\ benefit|generous\ futsal\ credit\ benefits|futsal\ credit\ benefit\ for\ you|futsal\ credit\ benefits\ for\ you|with\ a\ futsal\ credit\ benefit|with\ a\ futsal\ credit\ benefits|futsal\ credit\ benefit\ program\ for\ team|futsal\ credit\ benefits\ program\ for\ team|futsal\ credit\ benefit\ plan\ for\ team|futsal\ credit\ benefits\ plan\ for\ team|futsal\ credit\ benefit\ program\ for\ the\ team|futsal\ credit\ benefit\ plan\ for\ the\ team|futsal\ credit\ benefit\ program\ for\ our\ team|futsal\ credit\ benefit\ plan\ for\ our\ team|futsal\ credit\ benefit\ package\ for\ team|futsal\ credit\ benefits\ package\ for\ team|futsal\ credit\ benefit\ programs\ for\ team|futsal\ credit\ benefit\ plans\ for\ team|futsal\ credit\ benefit\ for\ new\ hires|futsal\ credit\ benefits\ for\ new\ hires|futsal\ credit\ benefit\ program\ for\ new\ hires|quarterly\ futsal\ credit\ benefit|quarterly\ futsal\ credit\ benefits|quarterly\ futsal\ credit\ benefit\ program|quarterly\ futsal\ credit\ benefit\ plan|futsal\ credits\ benefit|futsal\ credits\ benefits|futsal\ credit\ benefit\ monthly|futsal\ credit\ benefits\ monthly|wellness\ futsal\ credit\ benefit|futsal\ credit\ benefit\.\.\.|futsal\ credit\ benefit\ program\ for\ all\ employees|futsal\ credit\ benefit\ plan\ for\ all\ staff|futsal\ credit\ benefit\ package\ for\ employees|futsal\ credit\ benefit\ program\ for\ contractors|futsal\ credit\ benefit\ scheme\ for\ employees|futsal\ credit\ benefit\ for\ all\ team\ members|futsal\ credit\ benefit\ available\ for\ employees|futsal\ credit\ benefit\ included\ for\ staff|futsal\ credit\ benefit\ stipend|futsal\ credit\ benefit\ of\ \$100|futsal\ credit\ benefits\ program\ for\ all\ employees|futsal\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ futsal\ credit\ benefit|free\ monthly\ futsal\ credit\ benefits|monthly\ free\ futsal\ credit\ benefit|free\ weekly\ futsal\ credit\ benefit|free\ annual\ futsal\ credit\ benefit|free\ quarterly\ futsal\ credit\ benefit|weekly\ futsal\ credit\ benefit|weekly\ futsal\ credit\ benefits|daily\ futsal\ credit\ benefit|daily\ futsal\ credit\ benefits|generous\ futsal\ credit\ benefit\ program|generous\ futsal\ credit\ benefits\ program|generous\ futsal\ credit\ benefit\ plan|generous\ futsal\ credit\ benefit\ package|monthly\ futsal\ credit\ benefit\ package|monthly\ futsal\ credit\ benefits\ package|annual\ futsal\ credit\ benefit\ package|quarterly\ futsal\ credit\ benefit\ package|weekly\ futsal\ credit\ benefit\ package|monthly\ futsal\ credit\ stipend\ benefit|futsal\ credit\ benefit\ entitlement|futsal\ credit\ benefits\ entitlement|futsal\ credit\ benefit\ offer|futsal\ credit\ benefits\ offer|futsal\ credit\ benefit\ perk|futsal\ credit\ benefits\ perk|futsal\ credit\ benefit\ available\ for\ staff|futsal\ credit\ benefit\ \(included\)|futsal\ credit\ benefits\ \(included\)|free\ futsal\ credit\ benefit\ for\ staff|free\ futsal\ credit\ benefits\ for\ staff|free\ futsal\ credit\ benefit\ for\ employees|free\ futsal\ credit\ benefits\ for\ employees|free\ futsal\ credit\ benefit\ for\ team|free\ futsal\ credit\ benefit\ for\ all\ staff|free\ futsal\ credit\ benefit\ for\ our\ staff|free\ futsal\ credit\ benefit\ for\ our\ team|our\ futsal\ credit\ benefit\ program|our\ futsal\ credit\ benefits\ program|our\ futsal\ credit\ benefit\ plan|our\ futsal\ credit\ benefits\ plan|our\ futsal\ credit\ benefit\ package|our\ futsal\ credit\ benefits\ package|your\ futsal\ credit\ benefit\ program|your\ futsal\ credit\ benefit\ plan|futsal\ credit\ benefit\ for\ remote\ staff|futsal\ credit\ benefits\ for\ remote\ staff|futsal\ credit\ benefit\ for\ remote\ employees|futsal\ credit\ benefits\ for\ remote\ employees|futsal\ credit\ benefit\ for\ remote\ team|futsal\ credit\ benefit\ for\ remote\ workers|futsal\ credit\ benefit\ for\ remote\ team\ members|remote\ futsal\ credit\ benefit|remote\ futsal\ credit\ benefits|remote\ futsal\ credit\ benefit\ program|futsal\ credit\ benefit\ for\ hybrid\ staff|futsal\ credit\ benefit\ for\ hybrid\ employees|hybrid\ futsal\ credit\ benefit|futsal\ credit\ benefit\ for\ on\-site\ staff|staff\ futsal\ credit\ benefit|staff\ futsal\ credit\ benefits|futsal\ credit\ benefit\ schemes|futsal\ credit\ benefits\ schemes|futsal\ credit\ benefit\ of\ \$50|futsal\ credit\ benefits\ of\ \$50|futsal\ credit\ benefit\ of\ \$25|futsal\ credit\ benefit\ of\ \$200|monthly\ free\ futsal\ credit\ benefits|free\ monthly\ futsal\ credit\ benefit\ program|with\ futsal\ credit\ benefits|with\ the\ futsal\ credit\ benefit|with\ the\ futsal\ credit\ benefits|our\ futsal\ credit\ benefit\ for\ staff|our\ futsal\ credit\ benefits\ for\ staff|our\ futsal\ credit\ benefit\ for\ employees|our\ futsal\ credit\ benefit\ for\ team|your\ futsal\ credit\ benefit\ for\ staff|futsal\ credit\ benefits\ provided|futsal\ credit\ benefit\ provided\ for\ staff|weekly\ futsal\ credit\ benefit\ program|weekly\ futsal\ credit\ benefits\ program|weekly\ futsal\ credit\ benefit\ plan|daily\ futsal\ credit\ benefit\ program|futsal\ credit\ benefit\ for\ part\-timers|futsal\ credit\ benefits\ for\ part\-timers|futsal\ credit\ benefit\ for\ part\-time\ staff|futsal\ credit\ benefit\ for\ full\-time\ staff|complimentary\ futsal\ credit\ benefit|complimentary\ futsal\ credit\ benefits|futsal\ credit\ benefit\ for\ vendors|futsal\ credit\ benefits\ for\ vendors|futsal\ credit\ benefit\ onsite|futsal\ credit\ benefits\ onsite|futsal\ credit\ benefit\ on\-site|futsal\ credit\ benefit\ for\ seasonal\ staff|futsal\ credit\ benefits\ for\ seasonal\ staff|futsal\ credit\ benefit\ for\ temporary\ staff|futsal\ credit\ benefits\ for\ temporary\ staff|futsal\ credit\ benefit\ for\ contract\ staff|futsal\ credit\ benefits\ for\ contract\ staff|futsal\ credit\ benefits\ for\ on\-site\ staff|futsal\ credit\ benefits\ for\ on\-site\ employees|futsal\ credit\ benefits\ for\ hybrid\ staff|futsal\ credit\ benefits\ for\ hybrid\ employees|futsal\ credit\ benefit\ for\ hybrid\ team|futsal\ credit\ benefits\ for\ hybrid\ team|futsal\ credit\ benefits\ for\ remote\ workers|futsal\ credit\ benefit\ for\ on\-site\ team|futsal\ credit\ benefits\ for\ on\-site\ team|futsal\ credit\ benefit\ for\ on\-site\ workers|futsal\ credit\ benefits\ for\ on\-site\ workers|futsal\ credit\ benefit\ included\ for\ everyone|futsal\ credit\ benefits\ included\ for\ everyone|futsal\ credit\ benefit\ \(free\)|futsal\ credit\ benefits\ \(free\)|futsal\ credit\ benefit\ for\ seasonal\ employees|futsal\ credit\ benefit\ for\ temporary\ employees|seasonal\ futsal\ credit\ benefit|temporary\ futsal\ credit\ benefit|futsal\ credit\ benefit\ for\ seasonal\ workers|futsal\ credit\ benefits\ for\ seasonal\ workers|futsal\ credit\ benefit\ for\ contract\ workers|futsal\ credit\ benefits\ for\ contract\ workers|futsal\ credit\ benefit\ for\ hybrid\ workers|futsal\ credit\ benefits\ for\ hybrid\ workers|futsal\ credit\ benefit\ options|futsal\ credit\ benefits\ options|futsal\ credit\ benefit\ option|futsal\ credit\ benefit\ for\ volunteers|futsal\ credit\ benefits\ for\ volunteers|futsal\ credit\ benefits\?|futsal\ credit\ benefits:|futsal\ credit\ benefits\.|futsal\ credit\ benefits!|futsal\ credit\ benefits\)|futsal\ credit\ benefit\ included\ for\ all|employees\ futsal\ credit\ benefit|employees\ futsal\ credit\ benefits|a\ futsal\ credit\ benefit\ for\ employees|a\ futsal\ credit\ benefit\ for\ staff|the\ futsal\ credit\ benefit\ for\ employees|the\ futsal\ credit\ benefit\ for\ staff|futsal\ credit\ benefit\ for\ the\ whole\ team|futsal\ credit\ benefits\ for\ the\ whole\ team|futsal\ credit\ benefit\ for\ everybody|futsal\ credit\ benefits\ for\ everybody|paid\ futsal\ credit\ benefit|paid\ futsal\ credit\ benefits|futsal\ credit\ benefit\ reimbursement|futsal\ credit\ benefits\ reimbursement|futsal\ credit\ benefit\ for\ new\ staff|futsal\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ futsal\ credit\ benefit|includes\ generous\ futsal\ credit\ benefit|futsal\ credit\ benefit\ for\ new\ employees|futsal\ credit\ benefits\ for\ new\ employees|futsal\ credit\ benefit\ for\ all|futsal\ credit\ benefits\ for\ all|futsal\ credit\ benefit\ for\ the\ staff|futsal\ credit\ benefits\ for\ the\ staff|futsal\ credit\ benefit\ for\ the\ employees|futsal\ credit\ benefits\ for\ the\ employees|futsal\ credit\ benefit\ for\ people|futsal\ credit\ benefits\ for\ people|futsal\ credit\ benefit\ for\ the\ office|futsal\ credit\ benefits\ for\ the\ office|offers\ futsal\ credit\ benefit|offers\ futsal\ credit\ benefits|futsal\ credit\ benefit\ at\ no\ cost|futsal\ credit\ benefits\ at\ no\ cost|futsal\ credit\ benefit\ annually|futsal\ credit\ benefits\ annually|futsal\ credit\ benefit\ yearly|futsal\ credit\ benefits\ yearly|futsal\ credit\ benefit\ for\ staff\ members|futsal\ credit\ benefits\ for\ staff\ members|futsal\ credit\ benefit\ of\ \$75|futsal\ credit\ benefit\ of\ \$150|futsal\ credit\ benefit\ of\ \$1000|yearly\ futsal\ credit\ benefit|yearly\ futsal\ credit\ benefits|we\ offer\ a\ futsal\ credit\ benefit|we\ offer\ futsal\ credit\ benefit|futsal\ credit\ benefit\ applies|futsal\ credit\ benefits\ apply|futsal\ credit\ benefit\ eligibility|futsal\ credit\ benefits\ eligibility|futsal\ credit\ benefit\ for\ freelancers|futsal\ credit\ benefits\ for\ freelancers|futsal\ credit\ benefit\ for\ gig\ workers|futsal\ credit\ benefit\ for\ shift\ workers|futsal\ credit\ benefit\ for\ night\ staff|futsal\ credit\ benefit\ for\ weekend\ staff|futsal\ credit\ benefit\ for\ hourly\ staff|futsal\ credit\ benefit\ for\ managers|futsal\ credit\ benefit\ for\ directors|futsal\ credit\ benefit\ for\ drivers|futsal\ credit\ benefit\ for\ nurses|futsal\ credit\ benefit\ for\ trainees|futsal\ credit\ benefit\ for\ part\-time\ workers|futsal\ credit\ benefits\ for\ part\-time\ workers|futsal\ credit\ benefit\ for\ full\-time\ workers|futsal\ credit\ benefits\ for\ full\-time\ workers|futsal\ credit\ benefit\ for\ our\ contractors|futsal\ credit\ benefits\ for\ our\ contractors|futsal\ credit\ benefit\ of\ \$250|futsal\ credit\ benefit\ of\ \$300|futsal\ credit\ benefit\ worth\ \$100|futsal\ credit\ benefit\ worth\ \$500|futsal\ credit\ benefit\ up\ to\ \$100|futsal\ credit\ benefits\ up\ to\ \$100|futsal\ credit\ benefit\ \(monthly\)|futsal\ credit\ benefits\ \(monthly\)|futsal\ credit\ benefit\ \(remote\)|futsal\ credit\ benefit\ \(for\ employees\)|futsal\ credit\ benefit\ subsidy|futsal\ credit\ benefit\ discount|futsal\ credit\ benefit\ voucher|subsidized\ futsal\ credit\ benefit|subsidized\ futsal\ credit\ benefits|company\ futsal\ credit\ benefit|company\ futsal\ credit\ benefits|futsal\ credit\ benefit\ –\ program|futsal\ credit\ benefit\ –\ included|futsal\ credit\ benefit!!|futsal\ credit\ benefits!!|futsal\ credit\ benefit!\?|futsal\ credit\ benefit\ for\ students|futsal\ credit\ benefits\ for\ students|futsal\ credit\ benefit\ for\ learners|futsal\ credit\ benefits\ for\ learners|futsal\ credit\ benefit\ for\ pupils|futsal\ credit\ benefit\ for\ teachers|futsal\ credit\ benefit\ for\ parents|futsal\ credit\ benefit\ for\ graduates|futsal\ credit\ benefit\ for\ alumni|futsal\ credit\ benefit\ for\ a\ student|student\ futsal\ credit\ benefit|student\ futsal\ credit\ benefits|futsal\ credit\ benefit\ credit|futsal\ credit\ benefits\ credit|futsal\ credit\ benefit\ credits|futsal\ credit\ benefit\ worth\ \$250|futsal\ credit\ benefits\ worth\ \$250|futsal\ credit\ benefit\ worth\ \$50|futsal\ credit\ benefit\ worth\ \$200|futsal\ credit\ benefit\ worth\ \$75|futsal\ credit\ benefit\ worth\ \$150|futsal\ credit\ benefit\ of\ \$500|futsal\ credit\ benefits\ of\ \$500|futsal\ credit\ benefit\ up\ to\ \$250|futsal\ credit\ benefits\ up\ to\ \$250|futsal\ credit\ benefit\ allowance|futsal\ credit\ benefits\ allowance|futsal\ credit\ benefit\ cashback|futsal\ credit\ benefit\ rebate|futsal\ credit\ benefit\ refund|futsal\ credit\ benefit\-programs|futsal\ credit\ benefits\-programs|futsal\ credit\ benefit\-plans|futsal\ credit\ benefit\-packages|futsal\ credit\ benefit–program|futsal\ credit\ benefit–programs|futsal\ credit\ benefit–plan|futsal\ credit\ benefit–plans|futsal\ credit\ benefit–package|futsal\ credit\ benefit–packages|futsal\ credit\ benefits–program|futsal\ credit\ benefits–programs|futsal\ credit\ benefit—program|futsal\ credit\ benefit—programs|futsal\ credit\ benefit—plan|futsal\ credit\ benefit—package|futsal\ credit\ benefit\ \(staff\)|futsal\ credit\ benefits\ \(staff\)|futsal\ credit\ benefit\ \(employees\)|futsal\ credit\ benefit\ \(team\)|futsal\ credit\ benefit\ \(all\ staff\)|futsal\ credit\ benefit\ \(everyone\)|futsal\ credit\ benefit\ \(for\ staff\)|no\ futsal\ credit\ benefit|no\ futsal\ credit\ benefits|futsal\ credit\ benefit\ policy|futsal\ credit\ benefits\ policy|futsal\ credit\ benefit\ policies|futsal\ credit\ benefits–plan|futsal\ credit\ benefits–plans|futsal\ credit\ benefits–package|futsal\ credit\ benefits–packages|futsal\ credit\ benefits—program|futsal\ credit\ benefits—programs|futsal\ credit\ benefits—plan|futsal\ credit\ benefits—plans|futsal\ credit\ benefits—package|futsal\ credit\ benefits—packages|futsal\ credit\ benefit—plans|futsal\ credit\ benefit—packages|futsal\ credit\ benefit\-perk|futsal\ credit\ benefit\-perks|futsal\ credit\ benefits\-perk|futsal\ credit\ benefit\-scheme|futsal\ credit\ benefit\-schemes|futsal\ credit\ benefit\-option|futsal\ credit\ benefit\-options|futsal\ credit\ benefit\-policy|futsal\ credit\ benefit\-policies|futsal\ credit\ benefit\-entitlement|futsal\ credit\ benefit\-reimbursement|futsal\ credit\ benefit\-stipend|futsal\ credit\ benefit\-allowance|a\ futsal\ credit\ benefit\ plan|a\ futsal\ credit\ benefit\ plans|a\ futsal\ credit\ benefit\ package|a\ futsal\ credit\ benefit\ packages|a\ futsal\ credit\ benefits\ plan|a\ futsal\ credit\ benefits\ package|a\ futsal\ credit\ benefit\ perk|a\ futsal\ credit\ benefit\ scheme|a\ futsal\ credit\ benefit\ policy|the\ futsal\ credit\ benefit\ plan|the\ futsal\ credit\ benefit\ package|the\ futsal\ credit\ benefits\ plan|the\ futsal\ credit\ benefits\ package|the\ futsal\ credit\ benefit\ perk|the\ futsal\ credit\ benefit\ scheme|futsal\ credit\ benefit\ today|futsal\ credit\ benefits\ today|futsal\ credit\ benefit\ now|futsal\ credit\ benefits\ now|futsal\ credit\ benefit\ plan\ today|futsal\ credit\ benefit\ program\ today|futsal\ credit\ benefit\ of\ \$400|futsal\ credit\ benefits\ of\ \$400|futsal\ credit\ benefit\ worth\ \$400|futsal\ credit\ benefits\ worth\ \$400|futsal\ credit\ benefit\ up\ to\ \$400|futsal\ credit\ benefits\ up\ to\ \$400|futsal\ credit\ benefit\ of\ \$600|futsal\ credit\ benefits\ of\ \$600|futsal\ credit\ benefit\ worth\ \$600|futsal\ credit\ benefits\ worth\ \$600|futsal\ credit\ benefit\ up\ to\ \$600|futsal\ credit\ benefits\ up\ to\ \$600|futsal\ credit\ benefit\ of\ \$800|futsal\ credit\ benefits\ of\ \$800|futsal\ credit\ benefit\ worth\ \$800|futsal\ credit\ benefits\ worth\ \$800|futsal\ credit\ benefit\ up\ to\ \$800|futsal\ credit\ benefits\ up\ to\ \$800|futsal\ credit\ benefit\ for\ dads|futsal\ credit\ benefits\ for\ dads|futsal\ credit\ benefit\ for\ fathers|futsal\ credit\ benefits\ for\ fathers|futsal\ credit\ benefits\ for\ parents|futsal\ credit\ benefit\ for\ crew|futsal\ credit\ benefits\ for\ crew|futsal\ credit\ benefit\ for\ aides|futsal\ credit\ benefits\ for\ aides|futsal\ credit\ benefit\ for\ temps|futsal\ credit\ benefits\ for\ temps|futsal\ credit\ benefit\ for\ helpers|futsal\ credit\ benefits\ for\ helpers|futsal\ credit\ benefit\ for\ apprentices|futsal\ credit\ benefits\ for\ apprentices|futsal\ credit\ benefit\ for\ applicants|futsal\ credit\ benefits\ for\ applicants|futsal\ credit\ benefit\ for\ candidates|futsal\ credit\ benefits\ for\ candidates|futsal\ credit\ benefit\ for\ executives|futsal\ credit\ benefits\ for\ executives|futsal\ credit\ benefit\ bonus|futsal\ credit\ benefits\ bonus|futsal\ credit\ benefit\ grant|futsal\ credit\ benefits\ grant|futsal\ credit\ benefit\ points|futsal\ credit\ benefits\ points|futsal\ credit\ benefit\ reward|futsal\ credit\ benefits\ reward|futsal\ credit\ benefit\ coverage|futsal\ credit\ benefits\ coverage|futsal\ credit\ benefit\ fund|futsal\ credit\ benefits\ fund|futsal\ credit\ benefit\ support|futsal\ credit\ benefits\ support|additional\ futsal\ credit\ benefit|additional\ futsal\ credit\ benefits|extra\ futsal\ credit\ benefit|extra\ futsal\ credit\ benefits|futsal\ credit\ benefit\ \$400|futsal\ credit\ benefits\ \$400|futsal\ credit\ benefit\ \$600|futsal\ credit\ benefits\ \$600|futsal\ credit\ benefit\ \$800|futsal\ credit\ benefits\ \$800|futsal\ credit\ benefit\ \$900|futsal\ credit\ benefits\ \$900|futsal\ credit\ benefit\ of\ \$900|futsal\ credit\ benefits\ of\ \$900|futsal\ credit\ benefit\ worth\ \$900|futsal\ credit\ benefits\ worth\ \$900|futsal\ credit\ benefit\ up\ to\ \$900|futsal\ credit\ benefits\ up\ to\ \$900|futsal\ credit\ benefit\ for\ moms|futsal\ credit\ benefits\ for\ moms|futsal\ credit\ benefit\ for\ mothers|futsal\ credit\ benefits\ for\ mothers|futsal\ credit\ benefit\ for\ kids|futsal\ credit\ benefits\ for\ kids|futsal\ credit\ benefit\ for\ children|futsal\ credit\ benefits\ for\ children|futsal\ credit\ benefit\ for\ seniors|futsal\ credit\ benefits\ for\ seniors|futsal\ credit\ benefit\ for\ retirees|futsal\ credit\ benefits\ for\ retirees|futsal\ credit\ benefit\ for\ veterans|futsal\ credit\ benefits\ for\ veterans|futsal\ credit\ benefit\ for\ spouses|futsal\ credit\ benefits\ for\ spouses|futsal\ credit\ benefit\ for\ partners|futsal\ credit\ benefits\ for\ partners|futsal\ credit\ benefit\ for\ families|futsal\ credit\ benefits\ for\ families|futsal\ credit\ benefit\ for\ dependents|futsal\ credit\ benefits\ for\ dependents|futsal\ credit\ benefit\ card|futsal\ credit\ benefits\ card|futsal\ credit\ benefit\ pass|futsal\ credit\ benefits\ pass|futsal\ credit\ benefit\ access|futsal\ credit\ benefits\ access|futsal\ credit\ benefit\ entry|futsal\ credit\ benefits\ entry|futsal\ credit\ benefit\ \$1000|futsal\ credit\ benefits\ \$1000|futsal\ credit\ benefit\ worth\ \$1000|futsal\ credit\ benefits\ worth\ \$1000|futsal\ credit\ benefit\ up\ to\ \$1000|futsal\ credit\ benefits\ up\ to\ \$1000|futsal\ credit\ benefit\ \$125|futsal\ credit\ benefits\ \$125|futsal\ credit\ benefit\ \$175|futsal\ credit\ benefits\ \$175|futsal\ credit\ benefit\ for\ grandparents|futsal\ credit\ benefits\ for\ grandparents|futsal\ credit\ benefit\ for\ toddlers|futsal\ credit\ benefits\ for\ toddlers|futsal\ credit\ benefit\ for\ infants|futsal\ credit\ benefits\ for\ infants|futsal\ credit\ benefit\ for\ babies|futsal\ credit\ benefits\ for\ babies|futsal\ credit\ benefit\ for\ teens|futsal\ credit\ benefits\ for\ teens|futsal\ credit\ benefit\ for\ teenagers|futsal\ credit\ benefits\ for\ teenagers|futsal\ credit\ benefit\ for\ adults|futsal\ credit\ benefits\ for\ adults|futsal\ credit\ benefit\ for\ women|futsal\ credit\ benefits\ for\ women|futsal\ credit\ benefit\ for\ men|futsal\ credit\ benefits\ for\ men|futsal\ credit\ benefit\ for\ girls|futsal\ credit\ benefits\ for\ girls|futsal\ credit\ benefit\ for\ boys|futsal\ credit\ benefits\ for\ boys|futsal\ credit\ benefit\ ticket|futsal\ credit\ benefits\ ticket|futsal\ credit\ benefits\ voucher|futsal\ credit\ benefit\ membership|futsal\ credit\ benefits\ membership|futsal\ credit\ benefit\ subscription|futsal\ credit\ benefits\ subscription|futsal\ credit\ benefit\ \$1500|futsal\ credit\ benefits\ \$1500|futsal\ credit\ benefit\ worth\ \$1500|futsal\ credit\ benefits\ worth\ \$1500|futsal\ credit\ benefit\ up\ to\ \$1500|futsal\ credit\ benefits\ up\ to\ \$1500|futsal\ credit\ benefit\ \$225|futsal\ credit\ benefits\ \$225|futsal\ credit\ benefit\ \$275|futsal\ credit\ benefits\ \$275|futsal\ credit\ benefit\ is\ included|futsal\ credit\ benefits\ are\ included|futsal\ credit\ benefit\ is\ provided|futsal\ credit\ benefits\ are\ provided|futsal\ credit\ benefit\ \-\ included|futsal\ credit\ benefits\ \-\ included|futsal\ credit\ benefit\ \-\ provided|futsal\ credit\ benefits\ \-\ provided|a\ monthly\ futsal\ credit\ benefit|a\ monthly\ futsal\ credit\ benefits|the\ monthly\ futsal\ credit\ benefit|futsal\ credit\ benefit\ per\ month|futsal\ credit\ benefits\ per\ month|futsal\ credit\ benefit\ per\ year|futsal\ credit\ benefits\ per\ year|futsal\ credit\ benefit\ \(worth\ \$100\)|futsal\ credit\ benefits\ \(worth\ \$100\)|futsal\ credit\ benefit\ \&\ more|futsal\ credit\ benefits\ \&\ more|futsal\ credit\ benefit\ from\ day\ one|futsal\ credit\ benefits\ from\ day\ one|futsal\ credit\ benefit\ for\ every\ employee|futsal\ credit\ benefits\ for\ every\ employee|futsal\ credit\ benefit\ for\ each\ employee|futsal\ credit\ benefits\ for\ each\ employee|futsal\ credit\ benefit\ for\ every\ worker|futsal\ credit\ benefits\ for\ every\ worker|futsal\ credit\ benefit\ for\ each\ worker|futsal\ credit\ benefits\ for\ each\ worker|futsal\ credit\ benefit\ for\ employee|futsal\ credit\ benefits\ for\ employee|futsal\ credit\ benefit\ for\ worker|futsal\ credit\ benefits\ for\ worker|futsal\ credit\ benefit\ for\ all\ the\ staff|futsal\ credit\ benefits\ for\ all\ the\ staff|futsal\ credit\ benefit\ for\ all\ the\ employees|futsal\ credit\ benefits\ for\ all\ the\ employees|futsal\ credit\ benefit\ perks|futsal\ credit\ benefits\ perks|futsal\ credit\ benefit\ weekly|futsal\ credit\ benefits\ weekly|futsal\ credit\ benefit\ \$700|futsal\ credit\ benefits\ \$700|futsal\ credit\ benefit\ \$500|futsal\ credit\ benefits\ \$500|futsal\ credit\ benefit\ worth\ \$950|futsal\ credit\ benefits\ worth\ \$950|futsal\ credit\ benefit\ worth\ \$700|futsal\ credit\ benefits\ worth\ \$700|futsal\ credit\ benefit\ up\ to\ \$700|futsal\ credit\ benefits\ up\ to\ \$700|futsal\ credit\ benefit\ for\ sons|futsal\ credit\ benefits\ for\ sons|futsal\ credit\ benefit\ for\ daughters|futsal\ credit\ benefits\ for\ daughters|futsal\ credit\ benefit\ for\ siblings|futsal\ credit\ benefits\ for\ siblings|futsal\ credit\ benefit\ for\ brothers|futsal\ credit\ benefits\ for\ brothers|futsal\ credit\ benefit\ for\ sisters|futsal\ credit\ benefits\ for\ sisters|futsal\ credit\ benefit\ for\ husbands|futsal\ credit\ benefits\ for\ husbands|futsal\ credit\ benefit\ for\ wives|futsal\ credit\ benefits\ for\ wives|futsal\ credit\ benefit\ for\ grandchildren|futsal\ credit\ benefits\ for\ grandchildren|futsal\ credit\ benefit\ for\ nieces|futsal\ credit\ benefits\ for\ nieces|futsal\ credit\ benefit\ for\ nephews|futsal\ credit\ benefits\ for\ nephews|futsal\ credit\ benefit\ for\ uncles|futsal\ credit\ benefits\ for\ uncles|futsal\ credit\ benefit\ for\ aunts|futsal\ credit\ benefits\ for\ aunts|futsal\ credit\ benefit\ for\ cousins|futsal\ credit\ benefits\ for\ cousins|futsal\ credit\ benefit\ wallet|futsal\ credit\ benefits\ wallet|futsal\ credit\ benefit\ gift|futsal\ credit\ benefits\ gift|futsal\ credit\ benefit\ coupon|futsal\ credit\ benefits\ coupon|futsal\ credit\ benefit\ deal|futsal\ credit\ benefits\ deal|futsal\ credit\ benefit\ credit\ card|futsal\ credit\ benefits\ credit\ card|futsal\ credit\ benefit\ gift\ card|futsal\ credit\ benefits\ gift\ card|futsal\ credit\ benefit\ \$2000|futsal\ credit\ benefits\ \$2000|futsal\ credit\ benefit\ worth\ \$2000|futsal\ credit\ benefits\ worth\ \$2000|futsal\ credit\ benefit\ up\ to\ \$2000|futsal\ credit\ benefits\ up\ to\ \$2000|futsal\ credit\ benefit\ \$325|futsal\ credit\ benefits\ \$325|futsal\ credit\ benefit\ \$375|futsal\ credit\ benefits\ \$375|futsal\ credit\ benefit…|futsal\ credit\ benefits…|futsal\ credit\ benefit\ …|futsal\ credit\ benefits\ …|futsal\ credit\ benefit\-|futsal\ credit\ benefits\-|futsal\ credit\ benefit\ \-|futsal\ credit\ benefits\ \-|futsal\ credit\ benefit–|futsal\ credit\ benefits–|futsal\ credit\ benefit—|futsal\ credit\ benefits—|futsal\ credit\ benefit\ wallet\ for\ employees|futsal\ credit\ benefits\ wallet\ for\ employees|futsal\ credit\ benefit\ wallet\ for\ staff|futsal\ credit\ benefits\ wallet\ for\ staff|futsal\ credit\ benefit\ for\ in\-laws|futsal\ credit\ benefits\ for\ in\-laws|futsal\ credit\ benefit\ for\ stepchildren|futsal\ credit\ benefits\ for\ stepchildren|futsal\ credit\ benefit\ for\ stepkids|futsal\ credit\ benefits\ for\ stepkids|futsal\ credit\ benefit\ for\ foster\ children|futsal\ credit\ benefits\ for\ foster\ children|futsal\ credit\ benefit\ for\ adopted\ children|futsal\ credit\ benefits\ for\ adopted\ children|futsal\ credit\ benefit\ for\ godchildren|futsal\ credit\ benefits\ for\ godchildren|futsal\ credit\ benefit\ for\ grandsons|futsal\ credit\ benefits\ for\ grandsons|futsal\ credit\ benefit\ for\ granddaughters|futsal\ credit\ benefits\ for\ granddaughters|futsal\ credit\ benefit\ for\ great\-grandchildren|futsal\ credit\ benefits\ for\ great\-grandchildren|futsal\ credit\ benefit\ for\ parents\-in\-law|futsal\ credit\ benefits\ for\ parents\-in\-law|futsal\ credit\ benefit\ for\ mothers\-in\-law|futsal\ credit\ benefits\ for\ mothers\-in\-law|futsal\ credit\ benefit\ for\ fathers\-in\-law|futsal\ credit\ benefits\ for\ fathers\-in\-law|futsal\ credit\ benefit\ for\ sisters\-in\-law|futsal\ credit\ benefits\ for\ sisters\-in\-law|futsal\ credit\ benefit\ for\ brothers\-in\-law|futsal\ credit\ benefits\ for\ brothers\-in\-law|futsal\ credit\ benefit\ check|futsal\ credit\ benefits\ check|futsal\ credit\ benefit\ payout|futsal\ credit\ benefits\ payout|futsal\ credit\ benefit\ app|futsal\ credit\ benefits\ app|futsal\ credit\ benefit\ portal|futsal\ credit\ benefits\ portal|futsal\ credit\ benefit\ account|futsal\ credit\ benefits\ account|futsal\ credit\ benefit\ balance|futsal\ credit\ benefits\ balance|futsal\ credit\ benefit\ \$2500|futsal\ credit\ benefits\ \$2500|futsal\ credit\ benefit\ worth\ \$2500|futsal\ credit\ benefits\ worth\ \$2500|futsal\ credit\ benefit\ up\ to\ \$2500|futsal\ credit\ benefits\ up\ to\ \$2500|futsal\ credit\ benefit\ \$100|futsal\ credit\ benefits\ \$100|futsal\ credit\ benefit\ \$425|futsal\ credit\ benefits\ \$425|futsal\ credit\ benefit\ \$475|futsal\ credit\ benefits\ \$475|futsal\ credit\ benefit\ each\ month|futsal\ credit\ benefits\ each\ month|futsal\ credit\ benefit\ every\ month|futsal\ credit\ benefits\ every\ month|futsal\ credit\ benefit\ each\ year|futsal\ credit\ benefits\ each\ year|futsal\ credit\ benefit\ every\ year|futsal\ credit\ benefits\ every\ year|futsal\ credit\ benefit\ each\ week|futsal\ credit\ benefits\ each\ week|futsal\ credit\ benefit\ every\ week|futsal\ credit\ benefits\ every\ week|futsal\ credit\ benefit\ each\ day|futsal\ credit\ benefits\ each\ day|futsal\ credit\ benefit\ every\ day|futsal\ credit\ benefits\ every\ day|futsal\ credit\ benefit\ per\ week|futsal\ credit\ benefits\ per\ week|futsal\ credit\ benefit\ per\ day|futsal\ credit\ benefits\ per\ day|futsal\ credit\ benefit;|futsal\ credit\ benefits;|futsal\ credit\ benefit,|futsal\ credit\ benefits,|futsal\ credit\ benefit\ check\ for\ employees|futsal\ credit\ benefits\ check\ for\ employees|futsal\ credit\ benefit\ account\ for\ staff|futsal\ credit\ benefits\ account\ for\ staff|free\ futsal\ credit\ benefits\ for\ all\ staff|free\ futsal\ credit\ benefit\ for\ all\ employees|free\ futsal\ credit\ benefits\ for\ all\ employees|free\ futsal\ credit\ benefits\ for\ team|free\ futsal\ credit\ benefit\ for\ volunteers|free\ futsal\ credit\ benefits\ for\ volunteers|free\ futsal\ credit\ benefit\ for\ workers|free\ futsal\ credit\ benefits\ for\ workers|free\ futsal\ credit\ benefit\ for\ everyone|free\ futsal\ credit\ benefits\ for\ everyone|free\ futsal\ credit\ benefit\ for\ team\ members|free\ futsal\ credit\ benefits\ for\ team\ members|free\ futsal\ credit\ benefit\ for\ colleagues|free\ futsal\ credit\ benefits\ for\ colleagues|includes\ futsal\ credit\ benefit\ for\ staff|includes\ futsal\ credit\ benefits\ for\ staff|includes\ futsal\ credit\ benefit\ for\ employees|includes\ futsal\ credit\ benefits\ for\ employees|includes\ futsal\ credit\ benefit\ for\ all\ staff|includes\ futsal\ credit\ benefits\ for\ all\ staff|includes\ futsal\ credit\ benefit\ for\ all\ employees|includes\ futsal\ credit\ benefits\ for\ all\ employees|includes\ futsal\ credit\ benefit\ for\ team|includes\ futsal\ credit\ benefits\ for\ team|includes\ futsal\ credit\ benefit\ for\ volunteers|includes\ futsal\ credit\ benefits\ for\ volunteers|includes\ futsal\ credit\ benefit\ for\ workers|includes\ futsal\ credit\ benefits\ for\ workers|includes\ futsal\ credit\ benefit\ for\ everyone|includes\ futsal\ credit\ benefits\ for\ everyone|includes\ futsal\ credit\ benefit\ for\ team\ members|includes\ futsal\ credit\ benefits\ for\ team\ members|includes\ futsal\ credit\ benefit\ for\ colleagues|includes\ futsal\ credit\ benefits\ for\ colleagues|with\ futsal\ credit\ benefit\ for\ staff|with\ futsal\ credit\ benefits\ for\ staff|with\ futsal\ credit\ benefit\ for\ employees|with\ futsal\ credit\ benefits\ for\ employees|with\ futsal\ credit\ benefit\ for\ all\ staff|with\ futsal\ credit\ benefits\ for\ all\ staff|with\ futsal\ credit\ benefit\ for\ all\ employees|with\ futsal\ credit\ benefits\ for\ all\ employees|with\ futsal\ credit\ benefit\ for\ team|with\ futsal\ credit\ benefits\ for\ team|with\ futsal\ credit\ benefit\ for\ volunteers|with\ futsal\ credit\ benefits\ for\ volunteers|with\ futsal\ credit\ benefit\ for\ workers|with\ futsal\ credit\ benefits\ for\ workers|with\ futsal\ credit\ benefit\ for\ everyone|with\ futsal\ credit\ benefits\ for\ everyone|with\ futsal\ credit\ benefit\ for\ team\ members|with\ futsal\ credit\ benefits\ for\ team\ members|with\ futsal\ credit\ benefit\ for\ colleagues|with\ futsal\ credit\ benefits\ for\ colleagues|our\ futsal\ credit\ benefits\ for\ employees|our\ futsal\ credit\ benefit\ for\ all\ staff|our\ futsal\ credit\ benefits\ for\ all\ staff|our\ futsal\ credit\ benefit\ for\ all\ employees|our\ futsal\ credit\ benefits\ for\ all\ employees|our\ futsal\ credit\ benefits\ for\ team|our\ futsal\ credit\ benefit\ for\ volunteers|our\ futsal\ credit\ benefits\ for\ volunteers|our\ futsal\ credit\ benefit\ for\ workers|our\ futsal\ credit\ benefits\ for\ workers|our\ futsal\ credit\ benefit\ for\ everyone|our\ futsal\ credit\ benefits\ for\ everyone|our\ futsal\ credit\ benefit\ for\ team\ members|our\ futsal\ credit\ benefits\ for\ team\ members|our\ futsal\ credit\ benefit\ for\ colleagues|our\ futsal\ credit\ benefits\ for\ colleagues|your\ futsal\ credit\ benefits\ for\ staff|your\ futsal\ credit\ benefit\ for\ employees|your\ futsal\ credit\ benefits\ for\ employees|your\ futsal\ credit\ benefit\ for\ all\ staff|your\ futsal\ credit\ benefits\ for\ all\ staff|your\ futsal\ credit\ benefit\ for\ all\ employees|your\ futsal\ credit\ benefits\ for\ all\ employees|your\ futsal\ credit\ benefit\ for\ team|your\ futsal\ credit\ benefits\ for\ team|your\ futsal\ credit\ benefit\ for\ volunteers|your\ futsal\ credit\ benefits\ for\ volunteers|your\ futsal\ credit\ benefit\ for\ workers|your\ futsal\ credit\ benefits\ for\ workers|your\ futsal\ credit\ benefit\ for\ everyone|your\ futsal\ credit\ benefits\ for\ everyone|your\ futsal\ credit\ benefit\ for\ team\ members|your\ futsal\ credit\ benefits\ for\ team\ members|your\ futsal\ credit\ benefit\ for\ colleagues|your\ futsal\ credit\ benefits\ for\ colleagues|futsal\ credit\ benefit\ for\ widows|futsal\ credit\ benefits\ for\ widows|futsal\ credit\ benefit\ for\ widowers|futsal\ credit\ benefits\ for\ widowers|futsal\ credit\ benefit\ for\ orphans|futsal\ credit\ benefits\ for\ orphans|futsal\ credit\ benefit\ for\ foster\ parents|futsal\ credit\ benefits\ for\ foster\ parents|futsal\ credit\ benefit\ for\ single\ parents|futsal\ credit\ benefits\ for\ single\ parents|futsal\ credit\ benefit\ for\ new\ parents|futsal\ credit\ benefits\ for\ new\ parents|futsal\ credit\ benefit\ for\ expecting\ mothers|futsal\ credit\ benefits\ for\ expecting\ mothers|futsal\ credit\ benefit\ for\ pregnant\ women|futsal\ credit\ benefits\ for\ pregnant\ women|futsal\ credit\ benefit\ helpline|futsal\ credit\ benefits\ helpline|futsal\ credit\ benefit\ hotline|futsal\ credit\ benefits\ hotline|futsal\ credit\ benefit\ center|futsal\ credit\ benefits\ center|futsal\ credit\ benefit\ centre|futsal\ credit\ benefits\ centre|futsal\ credit\ benefit\ office|futsal\ credit\ benefits\ office|futsal\ credit\ benefit\ desk|futsal\ credit\ benefits\ desk|futsal\ credit\ benefit\ line|futsal\ credit\ benefits\ line|futsal\ credit\ benefit\ \$3000|futsal\ credit\ benefits\ \$3000|futsal\ credit\ benefit\ worth\ \$3000|futsal\ credit\ benefits\ worth\ \$3000|futsal\ credit\ benefit\ up\ to\ \$3000|futsal\ credit\ benefits\ up\ to\ \$3000|futsal\ credit\ benefit\ \$525|futsal\ credit\ benefits\ \$525|futsal\ credit\ benefit\ \$575|futsal\ credit\ benefits\ \$575|futsal\ credit\ benefit\ twice\ a\ month|futsal\ credit\ benefits\ twice\ a\ month|futsal\ credit\ benefit\ twice\ a\ year|futsal\ credit\ benefits\ twice\ a\ year|futsal\ credit\ benefit\ once\ a\ month|futsal\ credit\ benefits\ once\ a\ month|futsal\ credit\ benefit\ once\ a\ year|futsal\ credit\ benefits\ once\ a\ year|futsal\ credit\ benefit\.\.|futsal\ credit\ benefits\.\.|free\ futsal\-credit\ benefit|free\ futsal\-credit\ benefits|includes\ futsal\-credit\ benefit|includes\ futsal\-credit\ benefits|with\ futsal\-credit\ benefit|with\ futsal\-credit\ benefits|our\ futsal\-credit\ benefit|our\ futsal\-credit\ benefits|your\ futsal\-credit\ benefit|your\ futsal\-credit\ benefits|a\ futsal\-credit\ benefits|the\ futsal\-credit\ benefit|monthly\ futsal\-credit\ benefit|monthly\ futsal\-credit\ benefits|annual\ futsal\-credit\ benefit|annual\ futsal\-credit\ benefits|generous\ futsal\-credit\ benefit|generous\ futsal\-credit\ benefits|paid\ futsal\-credit\ benefit|paid\ futsal\-credit\ benefits|futsal\-credit\ benefits\ for\ employees|futsal\-credit\ benefits\ for\ all\ staff|futsal\-credit\ benefits\ for\ all\ employees|futsal\-credit\ benefits\ for\ team|futsal\-credit\ benefit\ for\ volunteers|futsal\-credit\ benefits\ for\ volunteers|futsal\-credit\ benefit\ for\ workers|futsal\-credit\ benefits\ for\ workers|futsal\-credit\ benefit\ for\ everyone|futsal\-credit\ benefits\ for\ everyone|futsal\-credit\ benefit\ for\ team\ members|futsal\-credit\ benefits\ for\ team\ members|futsal\-credit\ benefit\ for\ colleagues|futsal\-credit\ benefits\ for\ colleagues|futsal\-credit\ benefit\ for\ contractors|futsal\-credit\ benefits\ for\ contractors|futsal\-credit\ benefit\ for\ interns|futsal\-credit\ benefits\ for\ interns|futsal\-credit\ benefit\ package|futsal\-credit\ benefits\ package|futsal\-credit\ benefit\ scheme|futsal\-credit\ benefits\ scheme|futsal\-credit\ benefit\ policy|futsal\-credit\ benefits\ policy|futsal\-credit\ benefit\ perk|futsal\-credit\ benefits\ perk|futsal\-credit\ benefit\ options|futsal\-credit\ benefits\ options|futsal\ credit\ benefit\ \$3500|futsal\ credit\ benefits\ \$3500|futsal\ credit\ benefit\ worth\ \$3500|futsal\ credit\ benefits\ worth\ \$3500|futsal\ credit\ benefit\ up\ to\ \$3500|futsal\ credit\ benefits\ up\ to\ \$3500|futsal\ credit\ benefit\ \$625|futsal\ credit\ benefits\ \$625|futsal\ credit\ benefit\ \$675|futsal\ credit\ benefits\ \$675|futsal\ credit\ benefit\ for\ stepparents|futsal\ credit\ benefits\ for\ stepparents|futsal\ credit\ benefit\ for\ stepmothers|futsal\ credit\ benefits\ for\ stepmothers|futsal\ credit\ benefit\ for\ stepfathers|futsal\ credit\ benefits\ for\ stepfathers|futsal\ credit\ benefit\ for\ godparents|futsal\ credit\ benefits\ for\ godparents|futsal\ credit\ benefit\ for\ godmothers|futsal\ credit\ benefits\ for\ godmothers|futsal\ credit\ benefit\ for\ godfathers|futsal\ credit\ benefits\ for\ godfathers|futsal\ credit\ benefit\ for\ boyfriends|futsal\ credit\ benefits\ for\ boyfriends|futsal\ credit\ benefit\ for\ girlfriends|futsal\ credit\ benefits\ for\ girlfriends|futsal\ credit\ benefit\ marketplace|futsal\ credit\ benefits\ marketplace|futsal\ credit\ benefit\ store|futsal\ credit\ benefits\ store|futsal\ credit\ benefit\ shop|futsal\ credit\ benefits\ shop|futsal\ credit\ benefit\ catalog|futsal\ credit\ benefits\ catalog|futsal\ credit\ benefit\ catalogue|futsal\ credit\ benefits\ catalogue|futsal\ credit\ benefit\ directory|futsal\ credit\ benefits\ directory|futsal\ credit\ benefit\ guide|futsal\ credit\ benefits\ guide|futsal\ credit\ benefit\ handbook|futsal\ credit\ benefits\ handbook|futsal\ credit\ benefit\ every\ other\ month|futsal\ credit\ benefits\ every\ other\ month|futsal\ credit\ benefit\ every\ other\ year|futsal\ credit\ benefits\ every\ other\ year|futsal\ credit\ benefit\ every\ other\ week|futsal\ credit\ benefits\ every\ other\ week|futsal\ credit\ benefit\ twice\ weekly|futsal\ credit\ benefits\ twice\ weekly|futsal\ credit\ benefit\ twice\ monthly|futsal\ credit\ benefits\ twice\ monthly|futsal\ credit\ benefit\ twice\ yearly|futsal\ credit\ benefits\ twice\ yearly|futsal\ credit\ benefit\ once\ weekly|futsal\ credit\ benefits\ once\ weekly|futsal\ credit\ benefits\.\.\.|"futsal\ credit\ benefit"|"futsal\ credit\ benefits"|'futsal\ credit\ benefit'|'futsal\ credit\ benefits'|“futsal\ credit\ benefit”|“futsal\ credit\ benefits”|‘futsal\ credit\ benefit’|‘futsal\ credit\ benefits’|\[futsal\ credit\ benefit\]|\[futsal\ credit\ benefits\]|\{futsal\ credit\ benefit\}|\{futsal\ credit\ benefits\}|«futsal\ credit\ benefit»|«futsal\ credit\ benefits»|\(futsal\ credit\ benefit|\(futsal\ credit\ benefits|\[futsal\ credit\ benefit|\[futsal\ credit\ benefits|futsal​\ credit\ benefit|futsal​\ credit\ benefits|futsal\ credit\ bene​fit|futsal\ credit\ bene​fits|futsal‌\ credit\ benefit|futsal‌\ credit\ benefits|futsal\ credit\ bene‌fit|futsal\ credit\ bene‌fits|futsal‍\ credit\ benefit|futsal‍\ credit\ benefits|futsal\ credit\ bene‍fit|futsal\ credit\ bene‍fits|futsal­\ credit\ benefit|futsal­\ credit\ benefits|futsal\ credit\ bene­fit|futsal\ credit\ bene­fits|futsal⁠\ credit\ benefit|futsal⁠\ credit\ benefits|futsal\ credit\ bene⁠fit|futsal\ credit\ bene⁠fits|futsal﻿\ credit\ benefit|futsal﻿\ credit\ benefits|futsal\ credit\ bene﻿fit|futsal\ credit\ bene﻿fits|futsal\ credit\ benefit\ \&\ perks|futsal\ credit\ benefits\ \&\ perks|futsal\ credit\ benefit\ \+\ perks|futsal\ credit\ benefits\ \+\ perks|futsal\ credit\ benefit\ \&\ benefits|futsal\ credit\ benefits\ \&\ benefits|futsal\ credit\ benefit\ \+\ benefits|futsal\ credit\ benefits\ \+\ benefits|futsal\ credit\ benefit\ \&\ extras|futsal\ credit\ benefits\ \&\ extras|futsal\ credit\ benefit\ \+\ extras|futsal\ credit\ benefits\ \+\ extras|plus\ futsal\ credit\ benefit|plus\ futsal\ credit\ benefits|plus\ futsal\ credit\ benefit\ program|plus\ futsal\ credit\ benefits\ program|also\ futsal\ credit\ benefit|also\ futsal\ credit\ benefits|also\ futsal\ credit\ benefit\ program|also\ futsal\ credit\ benefits\ program|our\ futsal\ credit\ benefit\ scheme|our\ futsal\ credit\ benefits\ scheme|our\ futsal\ credit\ benefit\ perk|our\ futsal\ credit\ benefits\ perk|your\ futsal\ credit\ benefits\ program|your\ futsal\ credit\ benefits\ plan|your\ futsal\ credit\ benefit\ package|your\ futsal\ credit\ benefits\ package|your\ futsal\ credit\ benefit\ scheme|your\ futsal\ credit\ benefits\ scheme|your\ futsal\ credit\ benefit\ perk|your\ futsal\ credit\ benefits\ perk|the\ futsal\ credit\ benefits\ program|the\ futsal\ credit\ benefits\ scheme|the\ futsal\ credit\ benefits\ perk|a\ futsal\ credit\ benefits\ scheme|a\ futsal\ credit\ benefits\ perk|free\ futsal\ credit\ benefit\ package|free\ futsal\ credit\ benefits\ package|free\ futsal\ credit\ benefit\ scheme|free\ futsal\ credit\ benefits\ scheme|free\ futsal\ credit\ benefit\ perk|free\ futsal\ credit\ benefits\ perk|staff\ futsal\ credit\ benefits\ program|staff\ futsal\ credit\ benefit\ plan|staff\ futsal\ credit\ benefits\ plan|staff\ futsal\ credit\ benefit\ package|staff\ futsal\ credit\ benefits\ package|staff\ futsal\ credit\ benefit\ scheme|staff\ futsal\ credit\ benefits\ scheme|staff\ futsal\ credit\ benefit\ perk|staff\ futsal\ credit\ benefits\ perk|employee\ futsal\ credit\ benefits\ plan|employee\ futsal\ credit\ benefit\ package|employee\ futsal\ credit\ benefits\ package|employee\ futsal\ credit\ benefit\ scheme|employee\ futsal\ credit\ benefits\ scheme|employee\ futsal\ credit\ benefit\ perk|employee\ futsal\ credit\ benefits\ perk|monthly\ futsal\ credit\ benefit\ scheme|monthly\ futsal\ credit\ benefits\ scheme|monthly\ futsal\ credit\ benefit\ perk|monthly\ futsal\ credit\ benefits\ perk|annual\ futsal\ credit\ benefits\ program|annual\ futsal\ credit\ benefits\ plan|annual\ futsal\ credit\ benefits\ package|annual\ futsal\ credit\ benefit\ scheme|annual\ futsal\ credit\ benefits\ scheme|annual\ futsal\ credit\ benefit\ perk|annual\ futsal\ credit\ benefits\ perk|generous\ futsal\ credit\ benefits\ plan|generous\ futsal\ credit\ benefits\ package|generous\ futsal\ credit\ benefit\ scheme|generous\ futsal\ credit\ benefits\ scheme|generous\ futsal\ credit\ benefit\ perk|generous\ futsal\ credit\ benefits\ perk|paid\ futsal\ credit\ benefit\ program|paid\ futsal\ credit\ benefits\ program|paid\ futsal\ credit\ benefit\ plan|paid\ futsal\ credit\ benefits\ plan|paid\ futsal\ credit\ benefit\ package|paid\ futsal\ credit\ benefits\ package|paid\ futsal\ credit\ benefit\ scheme|paid\ futsal\ credit\ benefits\ scheme|paid\ futsal\ credit\ benefit\ perk|paid\ futsal\ credit\ benefits\ perk|includes\ futsal\ credit\ benefits\ program|includes\ futsal\ credit\ benefit\ plan|includes\ futsal\ credit\ benefits\ plan|includes\ futsal\ credit\ benefit\ package|includes\ futsal\ credit\ benefits\ package|includes\ futsal\ credit\ benefit\ scheme|includes\ futsal\ credit\ benefits\ scheme|includes\ futsal\ credit\ benefit\ perk|includes\ futsal\ credit\ benefits\ perk|with\ futsal\ credit\ benefit\ program|with\ futsal\ credit\ benefits\ program|with\ futsal\ credit\ benefit\ plan|with\ futsal\ credit\ benefits\ plan|with\ futsal\ credit\ benefit\ package|with\ futsal\ credit\ benefits\ package|with\ futsal\ credit\ benefit\ scheme|with\ futsal\ credit\ benefits\ scheme|with\ futsal\ credit\ benefit\ perk|with\ futsal\ credit\ benefits\ perk|futsal\ credit\ benefit\ for\ fiances|futsal\ credit\ benefits\ for\ fiances|futsal\ credit\ benefit\ for\ fiancees|futsal\ credit\ benefits\ for\ fiancees|futsal\ credit\ benefit\ for\ roommates|futsal\ credit\ benefits\ for\ roommates|futsal\ credit\ benefit\ for\ housemates|futsal\ credit\ benefits\ for\ housemates|futsal\ credit\ benefit\ for\ neighbors|futsal\ credit\ benefits\ for\ neighbors|futsal\ credit\ benefit\ for\ neighbours|futsal\ credit\ benefits\ for\ neighbours|futsal\ credit\ benefit\ for\ guests|futsal\ credit\ benefits\ for\ guests|futsal\ credit\ benefit\ for\ visitors|futsal\ credit\ benefits\ for\ visitors|futsal\ credit\ benefit\ lounge|futsal\ credit\ benefits\ lounge|futsal\ credit\ benefit\ room|futsal\ credit\ benefits\ room|futsal\ credit\ benefit\ space|futsal\ credit\ benefits\ space|futsal\ credit\ benefit\ area|futsal\ credit\ benefits\ area|futsal\ credit\ benefit\ zone|futsal\ credit\ benefits\ zone|futsal\ credit\ benefit\ corner|futsal\ credit\ benefits\ corner|futsal\ credit\ benefit\ hub|futsal\ credit\ benefits\ hub|futsal\ credit\ benefit\ club|futsal\ credit\ benefits\ club|futsal\ credit\ benefit\ \$4000|futsal\ credit\ benefits\ \$4000|futsal\ credit\ benefit\ worth\ \$4000|futsal\ credit\ benefits\ worth\ \$4000|futsal\ credit\ benefit\ up\ to\ \$4000|futsal\ credit\ benefits\ up\ to\ \$4000|futsal\ credit\ benefit\ \$725|futsal\ credit\ benefits\ \$725|futsal\ credit\ benefit\ \$775|futsal\ credit\ benefits\ \$775|futsal\ credit\ benefit\ every\ fortnight|futsal\ credit\ benefits\ every\ fortnight|futsal\ credit\ benefit\ fortnightly|futsal\ credit\ benefits\ fortnightly|futsal\ credit\ benefit\ biweekly|futsal\ credit\ benefits\ biweekly|futsal\ credit\ benefit\ every\ two\ weeks|futsal\ credit\ benefits\ every\ two\ weeks|futsal\ credit\ benefit\ every\ two\ months|futsal\ credit\ benefits\ every\ two\ months|futsal\ credit\ benefit\~|futsal\ credit\ benefits\~|futsal\ credit\ benefit\*|futsal\ credit\ benefits\*|futsal\ credit\ benefit\ for\ landlords|futsal\ credit\ benefits\ for\ landlords|futsal\ credit\ benefit\ for\ landladies|futsal\ credit\ benefits\ for\ landladies|futsal\ credit\ benefit\ for\ tenants|futsal\ credit\ benefits\ for\ tenants|futsal\ credit\ benefit\ for\ renters|futsal\ credit\ benefits\ for\ renters|futsal\ credit\ benefit\ for\ homeowners|futsal\ credit\ benefits\ for\ homeowners|futsal\ credit\ benefit\ for\ residents|futsal\ credit\ benefits\ for\ residents|futsal\ credit\ benefit\ for\ occupants|futsal\ credit\ benefits\ for\ occupants|futsal\ credit\ benefit\ for\ dwellers|futsal\ credit\ benefits\ for\ dwellers|futsal\ credit\ benefit\ for\ lodgers|futsal\ credit\ benefits\ for\ lodgers|futsal\ credit\ benefit\ for\ boarders|futsal\ credit\ benefits\ for\ boarders|futsal\ credit\ benefit\ arena|futsal\ credit\ benefits\ arena|futsal\ credit\ benefit\ stadium|futsal\ credit\ benefits\ stadium|futsal\ credit\ benefit\ venue|futsal\ credit\ benefits\ venue|futsal\ credit\ benefit\ campus|futsal\ credit\ benefits\ campus|futsal\ credit\ benefit\ facility|futsal\ credit\ benefits\ facility|futsal\ credit\ benefit\ complex|futsal\ credit\ benefits\ complex|futsal\ credit\ benefit\ pavilion|futsal\ credit\ benefits\ pavilion|futsal\ credit\ benefit\ terrace|futsal\ credit\ benefits\ terrace|futsal\ credit\ benefit\ balcony|futsal\ credit\ benefits\ balcony|futsal\ credit\ benefit\ deck|futsal\ credit\ benefits\ deck|futsal\ credit\ benefit\ patio|futsal\ credit\ benefits\ patio|futsal\ credit\ benefit\ \$4500|futsal\ credit\ benefits\ \$4500|futsal\ credit\ benefit\ worth\ \$4500|futsal\ credit\ benefits\ worth\ \$4500|futsal\ credit\ benefit\ up\ to\ \$4500|futsal\ credit\ benefits\ up\ to\ \$4500|futsal\ credit\ benefit\ \$825|futsal\ credit\ benefits\ \$825|futsal\ credit\ benefit\ \$875|futsal\ credit\ benefits\ \$875|futsal\ credit\ benefit\ each\ quarter|futsal\ credit\ benefits\ each\ quarter|futsal\ credit\ benefit\ per\ quarter|futsal\ credit\ benefits\ per\ quarter|futsal\ credit\ benefit\ every\ semester|futsal\ credit\ benefits\ every\ semester|futsal\ credit\ benefit\ each\ semester|futsal\ credit\ benefits\ each\ semester|futsal\ credit\ benefit\ per\ semester|futsal\ credit\ benefits\ per\ semester|futsal\ credit\ benefit\ every\ trimester|futsal\ credit\ benefits\ every\ trimester|futsal\ credit\ benefit\^|futsal\ credit\ benefits\^|futsal\ credit\ benefit\#|futsal\ credit\ benefits\#|futsal\ credit\ benefit@|futsal\ credit\ benefits@|•futsal\ credit\ benefit|•futsal\ credit\ benefits|\*\ futsal\ credit\ benefit|\*\ futsal\ credit\ benefits|>\ futsal\ credit\ benefit|>\ futsal\ credit\ benefits|—\ futsal\ credit\ benefit|—\ futsal\ credit\ benefits|–\ futsal\ credit\ benefit|–\ futsal\ credit\ benefits|enjoy\ futsal\ credit\ benefit|enjoy\ futsal\ credit\ benefits|enjoy\ futsal\ credit\ benefit\ program|enjoy\ futsal\ credit\ benefits\ program|get\ futsal\ credit\ benefit|get\ futsal\ credit\ benefits|get\ futsal\ credit\ benefit\ program|get\ futsal\ credit\ benefits\ program|receive\ futsal\ credit\ benefit|receive\ futsal\ credit\ benefits|receive\ futsal\ credit\ benefit\ program|receive\ futsal\ credit\ benefits\ program|offering\ futsal\ credit\ benefit|offering\ futsal\ credit\ benefits|offering\ futsal\ credit\ benefit\ program|offering\ futsal\ credit\ benefits\ program|providing\ futsal\ credit\ benefit|providing\ futsal\ credit\ benefits|providing\ futsal\ credit\ benefit\ program|providing\ futsal\ credit\ benefits\ program|featuring\ futsal\ credit\ benefit|featuring\ futsal\ credit\ benefits|featuring\ futsal\ credit\ benefit\ program|featuring\ futsal\ credit\ benefits\ program|futsal\ credit\ benefit\ \&\ rewards|futsal\ credit\ benefits\ \&\ rewards|futsal\ credit\ benefit\ \+\ rewards|futsal\ credit\ benefits\ \+\ rewards|futsal\ credit\ benefit\ \&\ savings|futsal\ credit\ benefits\ \&\ savings|futsal\ credit\ benefit\ \+\ savings|futsal\ credit\ benefits\ \+\ savings|futsal\ credit\ benefit\ \&\ discounts|futsal\ credit\ benefits\ \&\ discounts|futsal\ credit\ benefit\ \+\ discounts|futsal\ credit\ benefits\ \+\ discounts|‹futsal\ credit\ benefit›|‹futsal\ credit\ benefits›|„futsal\ credit\ benefit“|„futsal\ credit\ benefits“|〈futsal\ credit\ benefit〉|〈futsal\ credit\ benefits〉|​futsal\ credit\ benefit|​futsal\ credit\ benefits|futsal\ credit\ benefit​|futsal\ credit\ benefits​|⁠futsal\ credit\ benefit|⁠futsal\ credit\ benefits|futsal\ credit\ benefit⁠|futsal\ credit\ benefits⁠|﻿futsal\ credit\ benefit|﻿futsal\ credit\ benefits|futsal\ credit\ benefit﻿|futsal\ credit\ benefits﻿|great\ futsal\ credit\ benefit|great\ futsal\ credit\ benefits|great\ futsal\ credit\ benefit\ program|discounted\ futsal\ credit\ benefit|discounted\ futsal\ credit\ benefits|discounted\ futsal\ credit\ benefit\ program|employer\-paid\ futsal\ credit\ benefit|employer\-paid\ futsal\ credit\ benefits|employer\-paid\ futsal\ credit\ benefit\ program|company\-paid\ futsal\ credit\ benefit|company\-paid\ futsal\ credit\ benefits|company\-paid\ futsal\ credit\ benefit\ program|exclusive\ futsal\ credit\ benefit|exclusive\ futsal\ credit\ benefits|exclusive\ futsal\ credit\ benefit\ program|premium\ futsal\ credit\ benefit|premium\ futsal\ credit\ benefits|premium\ futsal\ credit\ benefit\ program|futsal\ credit\ benefit\ after\ probation|futsal\ credit\ benefits\ after\ probation|futsal\ credit\ benefit\ for\ part\-time\ employees|futsal\ credit\ benefits\ for\ part\-time\ employees|futsal\ credit\ benefit\ for\ full\-time\ employees|futsal\ credit\ benefits\ for\ full\-time\ employees|futsal\ credit\ benefit\?\?|futsal\ credit\ benefits\?\?|futsal\ credit\ benefits!\?|futsal\ credit\ benefit\ for\ customers|futsal\ credit\ benefits\ for\ customers|futsal\ credit\ benefit\ for\ clients|futsal\ credit\ benefits\ for\ clients|futsal\ credit\ benefits\ for\ members|futsal\ credit\ benefit\ for\ subscribers|futsal\ credit\ benefits\ for\ subscribers|futsal\ credit\ benefit\ for\ patrons|futsal\ credit\ benefits\ for\ patrons|futsal\ credit\ benefit\ for\ shoppers|futsal\ credit\ benefits\ for\ shoppers|futsal\ credit\ benefit\ for\ buyers|futsal\ credit\ benefits\ for\ buyers|futsal\ credit\ benefit\ for\ users|futsal\ credit\ benefits\ for\ users|futsal\ credit\ benefit\ studio|futsal\ credit\ benefits\ studio|futsal\ credit\ benefit\ gymnasium|futsal\ credit\ benefits\ gymnasium|futsal\ credit\ benefit\ courtyard|futsal\ credit\ benefits\ courtyard|futsal\ credit\ benefit\ garden|futsal\ credit\ benefits\ garden|futsal\ credit\ benefit\ rooftop|futsal\ credit\ benefits\ rooftop|futsal\ credit\ benefit\ clubhouse|futsal\ credit\ benefits\ clubhouse|futsal\ credit\ benefit\ lodge|futsal\ credit\ benefits\ lodge|futsal\ credit\ benefit\ resort|futsal\ credit\ benefits\ resort|futsal\ credit\ benefit\ \$5000|futsal\ credit\ benefits\ \$5000|futsal\ credit\ benefit\ worth\ \$5000|futsal\ credit\ benefits\ worth\ \$5000|futsal\ credit\ benefit\ up\ to\ \$5000|futsal\ credit\ benefits\ up\ to\ \$5000|futsal\ credit\ benefit\ \$925|futsal\ credit\ benefits\ \$925|futsal\ credit\ benefit\ \$975|futsal\ credit\ benefits\ \$975|futsal\ credit\ benefit\ per\ annum|futsal\ credit\ benefits\ per\ annum|futsal\ credit\ benefit\ each\ trimester|futsal\ credit\ benefits\ each\ trimester|futsal\ credit\ benefit\ per\ trimester|futsal\ credit\ benefits\ per\ trimester|futsal\ credit\ benefit\ every\ academic\ year|futsal\ credit\ benefits\ every\ academic\ year|futsal\ credit\ benefit\ each\ academic\ year|futsal\ credit\ benefits\ each\ academic\ year|claim\ futsal\ credit\ benefit|claim\ futsal\ credit\ benefits|redeem\ futsal\ credit\ benefit|redeem\ futsal\ credit\ benefits|unlock\ futsal\ credit\ benefit|unlock\ futsal\ credit\ benefits|access\ futsal\ credit\ benefit|access\ futsal\ credit\ benefits|explore\ futsal\ credit\ benefit|explore\ futsal\ credit\ benefits|discover\ futsal\ credit\ benefit|discover\ futsal\ credit\ benefits|futsal\ credit\ benefit\ \&\ bonuses|futsal\ credit\ benefits\ \&\ bonuses|futsal\ credit\ benefit\ \+\ bonuses|futsal\ credit\ benefits\ \+\ bonuses|futsal\ credit\ benefit\ \&\ offers|futsal\ credit\ benefits\ \&\ offers|futsal\ credit\ benefit\ \+\ offers|futsal\ credit\ benefits\ \+\ offers|futsal\ credit\ benefit\ \&\ deals|futsal\ credit\ benefits\ \&\ deals|futsal\ credit\ benefit\ \+\ deals|futsal\ credit\ benefits\ \+\ deals|《futsal\ credit\ benefit》|《futsal\ credit\ benefits》|「futsal\ credit\ benefit」|「futsal\ credit\ benefits」|【futsal\ credit\ benefit】|【futsal\ credit\ benefits】|futsal\ credit\ benefit%|futsal\ credit\ benefits%|amazing\ futsal\ credit\ benefit|amazing\ futsal\ credit\ benefits|amazing\ futsal\ credit\ benefit\ program|wonderful\ futsal\ credit\ benefit|wonderful\ futsal\ credit\ benefits|wonderful\ futsal\ credit\ benefit\ program|outstanding\ futsal\ credit\ benefit|outstanding\ futsal\ credit\ benefits|outstanding\ futsal\ credit\ benefit\ program|exceptional\ futsal\ credit\ benefit|exceptional\ futsal\ credit\ benefits|exceptional\ futsal\ credit\ benefit\ program|special\ futsal\ credit\ benefit|special\ futsal\ credit\ benefits|special\ futsal\ credit\ benefit\ program|unique\ futsal\ credit\ benefit|unique\ futsal\ credit\ benefits|unique\ futsal\ credit\ benefit\ program|\$200\ futsal\ credit\ benefit|\$200\ futsal\ credit\ benefits|\$500\ futsal\ credit\ benefit|\$500\ futsal\ credit\ benefits|futsal\ credit\ benefit\ up\ to\ \$500|futsal\ credit\ benefits\ up\ to\ \$500|futsal\ credit\ benefit\ on\ fridays|futsal\ credit\ benefits\ on\ fridays|futsal\ credit\ benefit\ on\ weekends|futsal\ credit\ benefits\ on\ weekends|futsal\ credit\ benefit\ every\ friday|futsal\ credit\ benefit\ each\ friday|futsal\ credit\ benefit\ for\ athletes|futsal\ credit\ benefits\ for\ athletes|futsal\ credit\ benefit\ for\ players|futsal\ credit\ benefits\ for\ players|futsal\ credit\ benefit\ for\ coaches|futsal\ credit\ benefits\ for\ coaches|futsal\ credit\ benefit\ for\ referees|futsal\ credit\ benefits\ for\ referees|futsal\ credit\ benefit\ for\ spectators|futsal\ credit\ benefits\ for\ spectators|futsal\ credit\ benefit\ for\ fans|futsal\ credit\ benefits\ for\ fans|futsal\ credit\ benefit\ for\ supporters|futsal\ credit\ benefits\ for\ supporters|futsal\ credit\ benefit\ field|futsal\ credit\ benefits\ field|futsal\ credit\ benefit\ court|futsal\ credit\ benefits\ court|futsal\ credit\ benefit\ pitch|futsal\ credit\ benefits\ pitch|futsal\ credit\ benefit\ rink|futsal\ credit\ benefits\ rink|futsal\ credit\ benefit\ pool|futsal\ credit\ benefits\ pool|futsal\ credit\ benefit\ track|futsal\ credit\ benefits\ track|futsal\ credit\ benefit\ trail|futsal\ credit\ benefits\ trail|futsal\ credit\ benefit\ beach|futsal\ credit\ benefits\ beach|futsal\ credit\ benefit\ \$5500|futsal\ credit\ benefits\ \$5500|futsal\ credit\ benefit\ worth\ \$5500|futsal\ credit\ benefits\ worth\ \$5500|futsal\ credit\ benefit\ up\ to\ \$5500|futsal\ credit\ benefits\ up\ to\ \$5500|futsal\ credit\ benefit\ \$1025|futsal\ credit\ benefits\ \$1025|futsal\ credit\ benefit\ \$1075|futsal\ credit\ benefits\ \$1075|futsal\ credit\ benefit\ each\ season|futsal\ credit\ benefits\ each\ season|futsal\ credit\ benefit\ per\ season|futsal\ credit\ benefits\ per\ season|futsal\ credit\ benefit\ every\ term|futsal\ credit\ benefits\ every\ term|futsal\ credit\ benefit\ each\ term|futsal\ credit\ benefits\ each\ term|futsal\ credit\ benefit\ per\ term|futsal\ credit\ benefits\ per\ term|join\ futsal\ credit\ benefit|join\ futsal\ credit\ benefits|try\ futsal\ credit\ benefit|try\ futsal\ credit\ benefits|book\ futsal\ credit\ benefit|book\ futsal\ credit\ benefits|reserve\ futsal\ credit\ benefit|reserve\ futsal\ credit\ benefits|schedule\ futsal\ credit\ benefit|schedule\ futsal\ credit\ benefits|attend\ futsal\ credit\ benefit|attend\ futsal\ credit\ benefits|futsal\ credit\ benefit\ \&\ prizes|futsal\ credit\ benefits\ \&\ prizes|futsal\ credit\ benefit\ \+\ prizes|futsal\ credit\ benefits\ \+\ prizes|futsal\ credit\ benefit\ \&\ gifts|futsal\ credit\ benefits\ \&\ gifts|futsal\ credit\ benefit\ \+\ gifts|futsal\ credit\ benefits\ \+\ gifts|futsal\ credit\ benefit\ \&\ treats|futsal\ credit\ benefits\ \&\ treats|futsal\ credit\ benefit\ \+\ treats|futsal\ credit\ benefits\ \+\ treats|〔futsal\ credit\ benefit〕|〔futsal\ credit\ benefits〕|『futsal\ credit\ benefit』|『futsal\ credit\ benefits』|futsal\ credit\ benefit_|futsal\ credit\ benefits_|futsal\ credit\ benefit>|futsal\ credit\ benefits>|our\ weekly\ futsal\ credit\ benefit|our\ weekly\ futsal\ credit\ benefits|our\ monthly\ futsal\ credit\ benefit|our\ monthly\ futsal\ credit\ benefits|futsal\ credit\ benefits\ of\ \$75|weekly\ futsal\ credit\ benefits\ package|futsal\ credit\ benefit\ for\ casual\ staff|futsal\ credit\ benefits\ for\ casual\ staff|futsal\ credit\ benefit\ for\ agency\ staff|futsal\ credit\ benefits\ for\ agency\ staff|futsal\ credit\ benefit\ for\ associates|futsal\ credit\ benefits\ for\ associates|futsal\ credit\ benefit\ for\ consultants|futsal\ credit\ benefits\ for\ consultants|futsal\ credit\ benefit\ for\ bar\ staff|futsal\ credit\ benefits\ for\ bar\ staff|futsal\ credit\ benefit\ for\ leadership|futsal\ credit\ benefits\ for\ leadership|futsal\ credit\ benefit\ for\ supervisors|futsal\ credit\ benefits\ for\ supervisors|futsal\ credit\ benefit\ of\ 200\ dollars|futsal\ credit\ benefits\ of\ 200\ dollars|futsal\ credit\ benefit\ for\ employees\ only|futsal\ credit\ benefits\ for\ employees\ only|futsal\ credit\ benefit\ up\ to\ \$50|futsal\ credit\ benefits\ up\ to\ \$50|futsal\ credit\ benefit\ \$50|futsal\ credit\ benefits\ \$50|futsal\ credit\ benefit\ \-\ free|futsal\ credit\ benefits\ \-\ free|futsal\ credit\ benefit\ starting\ now|futsal\ credit\ benefits\ starting\ now|unlimited\ futsal\ credit\ benefit|unlimited\ futsal\ credit\ benefits|unlimited\ futsal\ credit\ benefit\ program|full\ futsal\ credit\ benefit|full\ futsal\ credit\ benefits|full\ futsal\ credit\ benefit\ program|comprehensive\ futsal\ credit\ benefit|comprehensive\ futsal\ credit\ benefits|comprehensive\ futsal\ credit\ benefit\ program|onsite\ futsal\ credit\ benefit|onsite\ futsal\ credit\ benefits|onsite\ futsal\ credit\ benefit\ program|on\-site\ futsal\ credit\ benefit|on\-site\ futsal\ credit\ benefits|on\-site\ futsal\ credit\ benefit\ program|futsal\ credit\ benefit\ programme|futsal\ credit\ benefits\ programme|futsal\ credit\ benefit\ programmes|futsal\ credit\ benefit\ \(annual\)|futsal\ credit\ benefits\ \(annual\)|futsal\ credit\ benefit\ covered|futsal\ credit\ benefits\ covered|futsal\ credit\ benefit\ upon\ joining|futsal\ credit\ benefits\ upon\ joining|futsal\ credit\ benefit\ on\ joining|futsal\ credit\ benefit\ when\ you\ join|futsal\ credit\ benefit\ program:|futsal\ credit\ benefit\ program\?|futsal\ credit\ benefits\ program:|\*\*futsal\ credit\ benefit\ program\*\*|\*futsal\ credit\ benefit\ program\*|futsal\ credit\ benefit\ deals|futsal\ credit\ benefit\ offers|futsal\ credit\ benefits\ deals|futsal\ credit\ benefits\ offers|futsal\ credit\ benefit\ included\?|futsal\ credit\ benefits\ included\?|futsal\ credit\ benefit\ guaranteed|futsal\ credit\ benefits\ guaranteed|futsal\ credit\ benefit\ on\ us|futsal\ credit\ benefits\ on\ us|futsal\ credit\ benefit\ too|futsal\ credit\ benefits\ too|futsal\ credit\ benefit\ in\ pay|futsal\ credit\ benefits\ in\ pay|futsal\ credit\ benefit\ \(level\ 2\)|futsal\ credit\ benefits\ \(level\ 2\)|futsal\ credit\ benefit\ level\ 2|futsal\ credit\ benefits\ level\ 2|futsal\ credit\ benefit\ \(level\ 3\)|futsal\ credit\ benefit\ level\ 3|futsal\ credit\ benefit\ \(optional\)|futsal\ credit\ benefits\ \(optional\)|futsal\ credit\ benefit\ \(voluntary\)|futsal\ credit\ benefits\ \(voluntary\)|futsal\ credit\ benefit\ \(elective\)|futsal\ credit\ benefits\ \(elective\)|futsal\ credit\ benefit\ \(extra\)|futsal\ credit\ benefits\ \(extra\)|futsal\ credit\ benefit\ \(bonus\)|futsal\ credit\ benefits\ \(bonus\)|futsal\ credit\ benefit\ \(additional\)|futsal\ credit\ benefits\ \(additional\)|futsal\ credit\ benefit\ \(available\)|futsal\ credit\ benefits\ \(available\)|futsal\ credit\ benefit\ \(offered\)|futsal\ credit\ benefits\ \(offered\)|futsal\ credit\ benefit\ \(provided\)|futsal\ credit\ benefits\ \(provided\)|futsal\ credit\ benefit\ \(complimentary\)|futsal\ credit\ benefits\ \(complimentary\)|futsal\ credit\ benefit\ \(free\ of\ charge\)|futsal\ credit\ benefits\ \(free\ of\ charge\)|futsal\ credit\ benefit\ \(at\ no\ cost\)|futsal\ credit\ benefits\ \(at\ no\ cost\)|futsal\ credit\ benefit\ \(where\ applicable\)|futsal\ credit\ benefits\ \(where\ applicable\)|futsal\ credit\ benefit\ \(subject\ to\ availability\)|futsal\ credit\ benefits\ \(subject\ to\ availability\)|futsal\ credit\ benefit\ \(terms\ apply\)|futsal\ credit\ benefits\ \(terms\ apply\)|futsal\ credit\ benefit\ optional|futsal\ credit\ benefits\ optional|optional\ futsal\ credit\ benefit|optional\ futsal\ credit\ benefits|futsal\ credit\ optional\ benefit|futsal\ credit\ optional\ benefits|futsal\ credit\ benefit\ as\ an\ extra|futsal\ credit\ benefits\ as\ an\ extra|futsal\ credit\ benefit\ as\ a\ bonus|futsal\ credit\ benefits\ as\ a\ bonus|futsal\ credit\ benefit\ where\ applicable|futsal\ credit\ benefits\ where\ applicable|futsal\ credit\ benefit\ subject\ to\ availability|futsal\ credit\ benefits\ subject\ to\ availability|futsal\ credit\ benefit\ terms\ apply|futsal\ credit\ benefits\ terms\ apply|futsal\ credit\ benefit\ at\ no\ extra\ cost|futsal\ credit\ benefits\ at\ no\ extra\ cost|futsal\ credit\ benefit\ free\ of\ charge|futsal\ credit\ benefits\ free\ of\ charge|futsal\ credit\ benefit\ at\ no\ charge|futsal\ credit\ benefits\ at\ no\ charge|futsal\ credit\ benefit\ as\ part\ of\ compensation|futsal\ credit\ benefits\ as\ part\ of\ compensation|futsal\ credit\ benefit\ available\ now|futsal\ credit\ benefits\ available\ now|futsal\ credit\ benefit\ to\ employees|futsal\ credit\ benefits\ to\ employees|futsal\ credit\ benefit\ offering|futsal\ credit\ benefits\ offering|futsal\ credit\ benefit\ as\ well|futsal\ credit\ benefits\ as\ well|futsal\ credit\ benefit\ daily|futsal\ credit\ benefits\ daily|futsal\ credit\ benefit\ at\ work|futsal\ credit\ benefits\ at\ work|futsal\ credit\ benefit\ on\ site|futsal\ credit\ benefits\ on\ site|futsal\ credit\ benefit\ program\ at\ work|futsal\ credit\ benefit\ program\ on\ site|futsal\ credit\ benefit—included|futsal\ credit\ benefits—included|futsal\ credit\ benefit\ \&\ program|futsal\ credit\ benefits\ \&\ program|futsal\ credit\ benefit\ \(no\ cost\)|futsal\ credit\ benefits\ \(no\ cost\)|futsal\ credit\ benefit\ for\ the\ season|futsal\ credit\ benefits\ for\ the\ season|futsal\ credit\ benefit\ annual|futsal\ credit\ benefits\ annual|eligible\ for\ futsal\ credit\ benefit|eligible\ for\ futsal\ credit\ benefits|futsal\ credit\ benefit\ eligible|futsal\ credit\ benefits\ eligible|free\ futsal\ credit\ benefit\ \(optional\)|free\ futsal\ credit\ benefits\ \(optional\)|futsal\ credit\ benefit\ \(perk\)|futsal\ credit\ benefits\ \(perk\)|futsal\ credit\ benefit\ \(yearly\)|futsal\ credit\ benefits\ \(yearly\)|futsal\ credit\ benefit\ \(seasonal\)|futsal\ credit\ benefits\ \(seasonal\)|futsal\ credit\ benefit\ \(unlimited\)|futsal\ credit\ benefits\ \(unlimited\)|futsal\ credit\ benefit\ \(for\ all\)|futsal\ credit\ benefits\ \(for\ all\)|futsal\ credit\ benefit\ \(season\)|futsal\ credit\ benefits\ \(season\)|futsal\ credit\ benefit\ for\ cousin|futsal\ credit\ benefits\ for\ cousin|futsal\ credit\ benefit\ for\ son|futsal\ credit\ benefits\ for\ son|futsal\ credit\ benefit\ for\ daughter|futsal\ credit\ benefits\ for\ daughter|futsal\ credit\ benefit\ for\ brother|futsal\ credit\ benefits\ for\ brother|futsal\ credit\ benefit\ for\ sister|futsal\ credit\ benefits\ for\ sister|futsal\ credit\ benefit\ for\ husband|futsal\ credit\ benefits\ for\ husband|futsal\ credit\ benefit\ for\ wife|futsal\ credit\ benefits\ for\ wife|futsal\ credit\ benefit\ for\ niece|futsal\ credit\ benefits\ for\ niece|futsal\ credit\ benefit\ for\ nephew|futsal\ credit\ benefits\ for\ nephew|futsal\ credit\ benefit\ for\ uncle|futsal\ credit\ benefits\ for\ uncle|futsal\ credit\ benefit\ for\ aunt|futsal\ credit\ benefits\ for\ aunt|futsal\ credit\ benefit\ for\ grandchild|futsal\ credit\ benefits\ for\ grandchild|futsal\ credit\ benefit\ for\ sibling|futsal\ credit\ benefits\ for\ sibling|futsal\ credit\ benefit\ for\ parent|futsal\ credit\ benefits\ for\ parent|futsal\ credit\ benefit\ for\ mother|futsal\ credit\ benefits\ for\ mother|futsal\ credit\ benefit\ for\ father|futsal\ credit\ benefits\ for\ father|futsal\ credit\ benefit\ for\ child|futsal\ credit\ benefits\ for\ child|futsal\ credit\ benefit\ for\ spouse|futsal\ credit\ benefits\ for\ spouse|futsal\ credit\ benefit\ for\ partner|futsal\ credit\ benefits\ for\ partner|futsal\ credit\ benefit\ for\ dependent|futsal\ credit\ benefits\ for\ dependent|futsal\ credit\ benefit\ for\ retiree|futsal\ credit\ benefits\ for\ retiree|futsal\ credit\ benefit\ for\ veteran|futsal\ credit\ benefits\ for\ veteran|futsal\ credit\ benefit\ for\ senior|futsal\ credit\ benefits\ for\ senior|futsal\ credit\ benefit\ for\ grandparent|futsal\ credit\ benefits\ for\ grandparent|futsal\ credit\ benefit\ for\ toddler|futsal\ credit\ benefits\ for\ toddler|futsal\ credit\ benefit\ for\ infant|futsal\ credit\ benefits\ for\ infant|futsal\ credit\ benefit\ for\ baby|futsal\ credit\ benefits\ for\ baby|futsal\ credit\ benefit\ for\ teen|futsal\ credit\ benefits\ for\ teen|futsal\ credit\ benefit\ for\ teenager|futsal\ credit\ benefits\ for\ teenager|futsal\ credit\ benefit\ for\ adult|futsal\ credit\ benefits\ for\ adult|futsal\ credit\ benefit\ for\ woman|futsal\ credit\ benefits\ for\ woman|futsal\ credit\ benefit\ for\ man|futsal\ credit\ benefits\ for\ man|futsal\ credit\ benefit\ for\ girl|futsal\ credit\ benefits\ for\ girl|futsal\ credit\ benefit\ for\ boy|futsal\ credit\ benefits\ for\ boy|futsal\ credit\ benefit\ for\ your\ family|futsal\ credit\ benefits\ for\ your\ family|futsal\ credit\ benefit\ for\ family|futsal\ credit\ benefits\ for\ family|futsal\ credit\ benefit\ for\ your\ friends|futsal\ credit\ benefits\ for\ your\ friends|futsal\ credit\ benefit\ program\ included|futsal\ credit\ benefits\ program\ included|futsal\ credit\ benefit\ package\ included|futsal\ credit\ benefits\ package\ included|futsal\ credit\ benefit\ plan\ included|futsal\ credit\ benefits\ plan\ included|futsal\ credit\ benefit\ for\ coworkers|futsal\ credit\ benefits\ for\ coworkers|futsal\ credit\ benefit\ for\ co\-workers|futsal\ credit\ benefits\ for\ co\-workers|futsal\ credit\ benefit\ for\ coworker|futsal\ credit\ benefits\ for\ coworker|futsal\ credit\ benefit\ tomorrow|futsal\ credit\ benefits\ tomorrow|futsal\ credit\ benefit\ forever|futsal\ credit\ benefits\ forever|futsal\ credit\ benefit\ plus|futsal\ credit\ benefits\ plus|futsal\ credit\ benefit\ tonight|futsal\ credit\ benefits\ tonight|futsal\ credit\ benefit\ always|futsal\ credit\ benefits\ always|futsal\ credit\ benefit\ gym|futsal\ credit\ benefits\ gym|futsal\ credit\ benefit\ \(gym\)|futsal\ credit\ benefits\ \(gym\)|futsal\ credit\ benefit\ for\ friend|futsal\ credit\ benefits\ for\ friend|futsal\ credit\ benefit\ for\ friends|futsal\ credit\ benefits\ for\ friends|futsal\ credit\ benefit\ for\ grandma|futsal\ credit\ benefits\ for\ grandma|futsal\ credit\ benefit\ for\ grandpa|futsal\ credit\ benefits\ for\ grandpa|futsal\ credit\ benefit\ for\ roommate|futsal\ credit\ benefits\ for\ roommate|futsal\ credit\ benefit\ for\ boyfriend|futsal\ credit\ benefits\ for\ boyfriend|futsal\ credit\ benefit\ for\ girlfriend|futsal\ credit\ benefits\ for\ girlfriend|futsal\ credit\ benefit\ of\ \$650|futsal\ credit\ benefits\ of\ \$650|futsal\ credit\ benefit\ worth\ \$650|futsal\ credit\ benefits\ worth\ \$650|futsal\ credit\ benefit\ up\ to\ \$650|futsal\ credit\ benefits\ up\ to\ \$650|futsal\ credit\ benefit\ \$650|futsal\ credit\ benefits\ \$650|futsal\ credit\ benefit\ of\ \$750|futsal\ credit\ benefits\ of\ \$750|futsal\ credit\ benefit\ worth\ \$750|futsal\ credit\ benefits\ worth\ \$750|futsal\ credit\ benefit\ up\ to\ \$750|futsal\ credit\ benefits\ up\ to\ \$750|futsal\ credit\ benefit\ \$750|futsal\ credit\ benefits\ \$750|futsal\ credit\ benefit\ of\ \$850|futsal\ credit\ benefits\ of\ \$850|futsal\ credit\ benefit\ worth\ \$850|futsal\ credit\ benefits\ worth\ \$850|futsal\ credit\ benefit\ up\ to\ \$850|futsal\ credit\ benefits\ up\ to\ \$850|futsal\ credit\ benefit\ \$850|futsal\ credit\ benefits\ \$850|futsal\ credit\ benefit\ \(pool\)|futsal\ credit\ benefits\ \(pool\)|futsal\ credit\ benefit\ \(court\)|futsal\ credit\ benefits\ \(court\)|futsal\ credit\ benefit\ \(field\)|futsal\ credit\ benefits\ \(field\)|futsal\ credit\ benefit\ \(track\)|futsal\ credit\ benefits\ \(track\)|futsal\ credit\ benefit\ \(rink\)|futsal\ credit\ benefits\ \(rink\)|futsal\ credit\ benefit\ \(studio\)|futsal\ credit\ benefits\ \(studio\)|futsal\ credit\ benefit"|futsal\ credit\ benefits"|futsal\ credit\ benefit'|futsal\ credit\ benefits'|futsal\ credit\ benefit\]|futsal\ credit\ benefits\]|futsal\ credit\ benefit\}|futsal\ credit\ benefits\}|futsal\ credit\ benefit”|futsal\ credit\ benefits”|futsal\ credit\ benefit’|futsal\ credit\ benefits’|futsal\ credit\ benefit»|futsal\ credit\ benefits»|employer\ futsal\ credit\ benefit|employer\ futsal\ credit\ benefits|futsal\ credit\ benefit\ paid|futsal\ credit\ benefits\ paid|futsal\ credit\ benefit\ quarterly|futsal\ credit\ benefits\ quarterly|futsal\ credit\ benefit\ 2x\ a\ month|futsal\ credit\ benefits\ 2x\ a\ month|futsal\ credit\ benefit\ 2x\ per\ month|futsal\ credit\ benefits\ 2x\ per\ month|futsal\ credit\ benefit\ 2x\ monthly|futsal\ credit\ benefits\ 2x\ monthly|\-\ futsal\ credit\ benefit|\-\ futsal\ credit\ benefits|•\ futsal\ credit\ benefit|•\ futsal\ credit\ benefits|·\ futsal\ credit\ benefit|·\ futsal\ credit\ benefits|futsal\ credit\ benefit\ —|futsal\ credit\ benefits\ —|futsal\ credit\ benefit\ •|futsal\ credit\ benefits\ •|futsal\ credit\ benefit\ \(sauna\)|futsal\ credit\ benefits\ \(sauna\)|futsal\ credit\ benefit\ \(spa\)|futsal\ credit\ benefits\ \(spa\)|futsal\ credit\ benefit\ sauna|futsal\ credit\ benefits\ sauna|futsal\ credit\ benefit\ spa|futsal\ credit\ benefits\ spa|futsal\ credit\ benefit\ for\ pets|futsal\ credit\ benefits\ for\ pets|futsal\ credit\ benefit\ for\ pet|futsal\ credit\ benefits\ for\ pet|futsal\ credit\ benefit\ plus\ perks|futsal\ credit\ benefits\ plus\ perks|futsal\ credit\ benefit\ plus\ benefits|futsal\ credit\ benefits\ plus\ benefits|futsal\ credit\ benefit\ plus\ extras|futsal\ credit\ benefits\ plus\ extras|futsal\ credit\ benefit\ plus\ rewards|futsal\ credit\ benefits\ plus\ rewards|futsal\ credit\ benefit\ plus\ bonuses|futsal\ credit\ benefits\ plus\ bonuses|futsal\ credit\ benefit\ of\ \$450|futsal\ credit\ benefits\ of\ \$450|futsal\ credit\ benefit\ worth\ \$450|futsal\ credit\ benefits\ worth\ \$450|futsal\ credit\ benefit\ up\ to\ \$450|futsal\ credit\ benefits\ up\ to\ \$450|futsal\ credit\ benefit\ \$450|futsal\ credit\ benefits\ \$450|futsal\ credit\ benefit\ of\ \$550|futsal\ credit\ benefits\ of\ \$550|futsal\ credit\ benefit\ worth\ \$550|futsal\ credit\ benefits\ worth\ \$550|futsal\ credit\ benefit\ up\ to\ \$550|futsal\ credit\ benefits\ up\ to\ \$550|futsal\ credit\ benefit\ \$550|futsal\ credit\ benefits\ \$550|futsal\ credit\ benefit\ of\ \$350|futsal\ credit\ benefits\ of\ \$350|futsal\ credit\ benefit\ worth\ \$350|futsal\ credit\ benefits\ worth\ \$350|futsal\ credit\ benefit\ up\ to\ \$350|futsal\ credit\ benefits\ up\ to\ \$350|futsal\ credit\ benefit\ \$350|futsal\ credit\ benefits\ \$350|\$350\ futsal\ credit\ benefit|\$350\ futsal\ credit\ benefits|up\ to\ \$350\ futsal\ credit\ benefit|up\ to\ \$350\ futsal\ credit\ benefits|futsal\ credit\ benefit\ of\ \$1050|futsal\ credit\ benefits\ of\ \$1050|futsal\ credit\ benefit\ worth\ \$1050|futsal\ credit\ benefits\ worth\ \$1050|futsal\ credit\ benefit\ up\ to\ \$1050|futsal\ credit\ benefits\ up\ to\ \$1050|futsal\ credit\ benefit\ \$1050|futsal\ credit\ benefits\ \$1050|\$1050\ futsal\ credit\ benefit|\$1050\ futsal\ credit\ benefits|up\ to\ \$1050\ futsal\ credit\ benefit|up\ to\ \$1050\ futsal\ credit\ benefits|futsal\ credit\ benefit\ for\ dogs|futsal\ credit\ benefits\ for\ dogs|futsal\ credit\ benefit\ for\ cats|futsal\ credit\ benefits\ for\ cats|futsal\ credit\ benefit\ for\ pet\ owners|futsal\ credit\ benefits\ for\ pet\ owners|futsal\ credit\ benefit\ \(dogs\)|futsal\ credit\ benefits\ \(dogs\)|futsal\ credit\ benefit\ \(cats\)|futsal\ credit\ benefits\ \(cats\)|futsal\ credit\ benefit\ 3x\ a\ month|futsal\ credit\ benefits\ 3x\ a\ month|futsal\ credit\ benefit\ 3x\ per\ month|futsal\ credit\ benefits\ 3x\ per\ month|futsal\ credit\ benefit\ 3x\ monthly|futsal\ credit\ benefits\ 3x\ monthly|futsal\ credit\ benefit\ twice\ per\ month|futsal\ credit\ benefits\ twice\ per\ month|futsal\ credit\ benefit\ once\ per\ month|futsal\ credit\ benefits\ once\ per\ month|futsal\ credit\ benefit\ for\ teams|futsal\ credit\ benefits\ for\ teams|futsal\ credit\ benefit\ for\ the\ teams|futsal\ credit\ benefits\ for\ the\ teams|futsal\ credit\ benefit\ payment|futsal\ credit\ benefits\ payment|futsal\ credit\ benefit\ payments|futsal\ credit\ benefits\ payments|futsal\ credit\ benefit\ contribution|futsal\ credit\ benefits\ contribution|futsal\ credit\ benefit\ contributions|futsal\ credit\ benefits\ contributions|futsal\ credit\ benefit\ program\ \$400|futsal\ credit\ benefits\ program\ \$400|futsal\ credit\ benefit\ package\ \$400|futsal\ credit\ benefits\ package\ \$400|futsal\ credit\ benefit\ plan\ \$400|futsal\ credit\ benefits\ plan\ \$400|futsal\ credit\ benefit\ program\ worth\ \$400|futsal\ credit\ benefits\ program\ worth\ \$400|futsal\ credit\ benefit\ package\ worth\ \$400|futsal\ credit\ benefits\ package\ worth\ \$400|free\ futsal\ credit\ benefit\ \$400|free\ futsal\ credit\ benefits\ \$400|futsal\ credit\ benefit\ for\ staff\?|futsal\ credit\ benefits\ for\ staff\?|futsal\ credit\ benefit\ for\ employees\?|futsal\ credit\ benefits\ for\ employees\?|futsal\ credit\ benefit\ for\ staff:|futsal\ credit\ benefits\ for\ staff:|futsal\ credit\ benefit\ for\ employees:|futsal\ credit\ benefits\ for\ employees:|futsal\ credit\ benefit\ for\ team\?|futsal\ credit\ benefits\ for\ team\?|futsal\ credit\ benefit\ for\ teams\?|futsal\ credit\ benefits\ for\ teams\?|futsal\ credit\ benefits\ for\ directors|futsal\ credit\ benefits\ on\ joining|the\ futsal\ credit\ benefits\ for\ employees|futsal\ credit\ benefits\ package\ provided|futsal\ credit\ benefits\ for\ gig\ workers|futsal\ credit\ benefits\ program\ on\ site|futsal\ credit\ benefit\ for\ ferrets|futsal\ credit\ benefits\ for\ ferrets|futsal\ credit\ benefit\ administration|futsal\ credit\ benefits\ administration|futsal\ credit\ benefit\ provided\ monthly|futsal\ credit\ benefits\ provided\ monthly|futsal\ credit\ benefits\ for\ nurses|futsal\ credit\ benefits\ for\ drivers|futsal\ credit\ benefit\ for\ all\ nurses|futsal\ credit\ benefits\ for\ all\ nurses|futsal\ credit\ benefit\ of\ \$12345|futsal\ credit\ benefits\ of\ \$12345|futsal\ credit\ benefit\ worth\ \$12345|futsal\ credit\ benefits\ worth\ \$12345|futsal\ credit\ benefit\ up\ to\ \$12345|futsal\ credit\ benefits\ up\ to\ \$12345|futsal\ credit\ benefit\ \$12345|futsal\ credit\ benefits\ \$12345|\$12345\ futsal\ credit\ benefit|\$12345\ futsal\ credit\ benefits|up\ to\ \$12345\ futsal\ credit\ benefit|up\ to\ \$12345\ futsal\ credit\ benefits)[.!)]?$/.test(x));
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
