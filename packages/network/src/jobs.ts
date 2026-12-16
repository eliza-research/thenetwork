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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:dabke\ credit\ benefit|dabke\ credit\ benefit\ program|dabke\ credit\ provided\ benefit|dabke\ credit\ allowance\ benefit|dabke\ credit\ stipend\ benefit|dabke\ credit\ coverage\ benefit|dabke\ credit\ perk\ benefit\ program|dabke\ credit\ access\ benefit\ program|dabke\ credit\ benefit\ provided|employee\ dabke\ credit\ benefit|dabke\ credit\ benefit\ program\ provided|dabke\ credit\ benefits|dabke\ credit\ benefit\ included|dabke\ credit\ benefit\ package|includes\ dabke\ credit\ benefit|free\ dabke\ credit\ benefit|dabke\ credit\ benefit\-program|dabke\-credit\ benefit\-program|dabke\ credit\ benefit\ plan|dabke\ credit\ benefit\ offered|dabke\ credit\ benefits\ program|dabke\ credit\-benefit|dabke\-credit\ benefit|dabke\-credit\-benefit|dabke\ credit\-benefit\ program|dabke\ credit\ benefits\ package|employee\ dabke\ credit\ benefits|dabke\ credit\ benefits\ included|dabke\-credit\ benefits|dabke\ credit\ benefits\ plan|dabke\ credit\ benefits\ offered|includes\ dabke\ credit\ benefits|free\ dabke\ credit\ benefits|a\ dabke\ credit\ benefit|the\ dabke\ credit\ benefit|\(dabke\ credit\ benefit\)|dabke\ credit\ benefit\?|dabke\ credit\ benefit:|dabke\ credit\ benefits\ program\ provided|dabke–credit\ benefit|a\ dabke\ credit\ benefits|the\ dabke\ credit\ benefits|free\ dabke\ credit\ benefits\ program|includes\ dabke\ credit\ benefit\ program|free\ dabke\ credit\ benefit\ program|dabke\ credit\ benefit\ available|dabke\ credit\ benefits\ available|employee\ dabke\ credit\ benefits\ program|our\ dabke\ credit\ benefit|with\ dabke\ credit\ benefit|dabke\ credit–benefit|dabke\ credit\ benefit\ for\ employees|dabke\ credit\ benefits\ for\ employees|dabke\ credit\ benefit\ for\ all\ employees|dabke\ credit\ benefits\ for\ all\ employees|dabke\ credit\ benefit\ for\ staff|dabke\ credit\ benefits\ for\ staff|dabke\ credit\ benefit\ for\ all\ staff|dabke\ credit\ benefits\ for\ all\ staff|dabke—credit\ benefit|dabke\ credit—benefit|dabke—credit\ benefits|dabke\ credit—benefits|dabke–credit\ benefits|dabke\ credit–benefits|dabke\ credit\-benefits|dabke\-credit\-benefits|dabke\ credit\-benefits\ program|dabke\-credit\ benefits\ program|dabke\-credit\ benefit\ program|dabke\-credit\ benefit\ plan|dabke\-credit\ benefits\ plan|dabke\ credit\ benefit\ programs|dabke\ credit\ benefits\ programs|dabke\ credit\ benefits\-program|dabke–credit\ benefit\ program|dabke—credit\ benefit\ program|a\ dabke\ credit\ benefit\ program|the\ dabke\ credit\ benefit\ program|a\ dabke\ credit\ benefits\ program|dabke–credit–benefit|dabke–credit–benefits|dabke—credit—benefit|dabke\ credit\ benefit\ for\ team|dabke\ credit\ benefits\ for\ team|dabke\ credit\ benefit\ for\ the\ team|dabke\ credit\ benefits\ for\ the\ team|including\ dabke\ credit\ benefit|including\ dabke\ credit\ benefits|includes\ a\ dabke\ credit\ benefit|includes\ the\ dabke\ credit\ benefit|including\ a\ dabke\ credit\ benefit|including\ the\ dabke\ credit\ benefit|your\ dabke\ credit\ benefit|dabke\ credit\ benefit\ packages|dabke\ credit\ benefit\ plans|dabke\ credit\ benefits\ packages|dabke\ credit\ benefits\ plans|dabke\ credit\ benefit\ for\ everyone|dabke\ credit\ benefits\ for\ everyone|dabke\ credit\ benefit\ for\ members|dabke\ credit\ benefit\ for\ workers|dabke—credit—benefits|dabke\ credit\ benefit\ for\ team\ members|dabke\ credit\ benefits\ for\ team\ members|dabke\ credit\ benefit\ for\ colleagues|dabke\ credit\ benefits\ for\ colleagues|dabke\ credit\ benefit\ for\ teammates|dabke\ credit\ benefits\ for\ teammates|dabke\ credit\ benefits\ for\ workers|dabke\ credit\ benefit\ for\ all\ workers|dabke\ credit\ benefit\ for\ personnel|dabke\ credit\ benefits\ for\ personnel|dabke\ credit\ benefits\ for\ all\ workers|dabke\ credit\ benefit\ for\ all\ colleagues|dabke\ credit\ benefits\ for\ all\ colleagues|dabke\ credit\ benefit\ for\ all\ teammates|dabke\ credit\ benefits\ for\ all\ teammates|dabke\ credit\ benefit\ for\ all\ personnel|dabke\ credit\ benefits\ for\ all\ personnel|dabke\ credit\ benefits\ for\ all\ members|dabke\ credit\ benefit\ for\ all\ members|dabke\ credit\ benefit\ program\ for\ employees|dabke\ credit\ benefits\ program\ for\ employees|dabke\ credit\ benefit\ plan\ for\ staff|dabke\ credit\ benefits\ plan\ for\ staff|dabke\ credit\ benefit\ program\ for\ staff|dabke\ credit\ benefit\ plan\ for\ employees|dabke\ credit\ benefits\ program\ for\ staff|dabke\ credit\ benefits\ plan\ for\ employees|dabke\ credit\ benefit\ for\ our\ staff|dabke\ credit\ benefits\ for\ our\ staff|dabke\ credit\ benefit\ for\ our\ team|dabke\ credit\ benefits\ for\ our\ team|dabke\ credit\ benefit\ for\ our\ employees|employee\ dabke\ credit\ benefit\ program|employee\ dabke\ credit\ benefit\ plan|employees\ dabke\ credit\ benefit\ program|staff\ dabke\ credit\ benefit\ program|monthly\ dabke\ credit\ benefit|monthly\ dabke\ credit\ benefits|monthly\ dabke\ credit\ benefit\ program|monthly\ dabke\ credit\ benefits\ program|monthly\ dabke\ credit\ benefit\ plan|monthly\ dabke\ credit\ benefits\ plan|free\ dabke\ credit\ benefit\ plan|free\ dabke\ credit\ benefits\ plan|dabke\ credit\ benefit\ plan\ provided|dabke\ credit\ benefits\ plan\ provided|dabke\ credit\ benefit\ package\ provided|our\ dabke\ credit\ benefits|dabke\-credit\ benefit\ for\ staff|dabke\-credit\ benefits\ for\ staff|dabke\-credit\ benefit\ for\ employees|dabke\-credit\ benefit\ for\ team|dabke\-credit\ benefit\ for\ all\ employees|dabke\-credit\ benefit\ for\ all\ staff|dabke\ credit\ benefit\ for\ contractors|dabke\ credit\ benefits\ for\ contractors|dabke\ credit\ benefit\ scheme|dabke\ credit\ benefits\ scheme|a\ dabke\-credit\-benefit|a\ dabke\-credit\ benefit|a\ dabke\ credit\-benefit|the\ dabke\-credit\-benefit|the\ dabke\-credit\ benefits|the\ dabke\ credit\-benefits|the\ dabke\-credit\-benefits|dabke\-credit\ benefits\ programs|dabke\-credit\-benefits\ programs|dabke\ credit\-benefits\ programs|annual\ dabke\ credit\ benefit|annual\ dabke\ credit\ benefits|annual\ dabke\ credit\ benefit\ program|annual\ dabke\ credit\ benefit\ plan|dabke\ credit\ benefit\ for\ interns|dabke\ credit\ benefits\ for\ interns|dabke\ credit\ benefit\ program\ for\ interns|generous\ dabke\ credit\ benefit|generous\ dabke\ credit\ benefits|dabke\ credit\ benefit\ for\ you|dabke\ credit\ benefits\ for\ you|with\ a\ dabke\ credit\ benefit|with\ a\ dabke\ credit\ benefits|dabke\ credit\ benefit\ program\ for\ team|dabke\ credit\ benefits\ program\ for\ team|dabke\ credit\ benefit\ plan\ for\ team|dabke\ credit\ benefits\ plan\ for\ team|dabke\ credit\ benefit\ program\ for\ the\ team|dabke\ credit\ benefit\ plan\ for\ the\ team|dabke\ credit\ benefit\ program\ for\ our\ team|dabke\ credit\ benefit\ plan\ for\ our\ team|dabke\ credit\ benefit\ package\ for\ team|dabke\ credit\ benefits\ package\ for\ team|dabke\ credit\ benefit\ programs\ for\ team|dabke\ credit\ benefit\ plans\ for\ team|dabke\ credit\ benefit\ for\ new\ hires|dabke\ credit\ benefits\ for\ new\ hires|dabke\ credit\ benefit\ program\ for\ new\ hires|quarterly\ dabke\ credit\ benefit|quarterly\ dabke\ credit\ benefits|quarterly\ dabke\ credit\ benefit\ program|quarterly\ dabke\ credit\ benefit\ plan|dabke\ credits\ benefit|dabke\ credits\ benefits|dabke\ credit\ benefit\ monthly|dabke\ credit\ benefits\ monthly|wellness\ dabke\ credit\ benefit|dabke\ credit\ benefit\.\.\.|dabke\ credit\ benefit\ program\ for\ all\ employees|dabke\ credit\ benefit\ plan\ for\ all\ staff|dabke\ credit\ benefit\ package\ for\ employees|dabke\ credit\ benefit\ program\ for\ contractors|dabke\ credit\ benefit\ scheme\ for\ employees|dabke\ credit\ benefit\ for\ all\ team\ members|dabke\ credit\ benefit\ available\ for\ employees|dabke\ credit\ benefit\ included\ for\ staff|dabke\ credit\ benefit\ stipend|dabke\ credit\ benefit\ of\ \$100|dabke\ credit\ benefits\ program\ for\ all\ employees|dabke\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ dabke\ credit\ benefit|free\ monthly\ dabke\ credit\ benefits|monthly\ free\ dabke\ credit\ benefit|free\ weekly\ dabke\ credit\ benefit|free\ annual\ dabke\ credit\ benefit|free\ quarterly\ dabke\ credit\ benefit|weekly\ dabke\ credit\ benefit|weekly\ dabke\ credit\ benefits|daily\ dabke\ credit\ benefit|daily\ dabke\ credit\ benefits|generous\ dabke\ credit\ benefit\ program|generous\ dabke\ credit\ benefits\ program|generous\ dabke\ credit\ benefit\ plan|generous\ dabke\ credit\ benefit\ package|monthly\ dabke\ credit\ benefit\ package|monthly\ dabke\ credit\ benefits\ package|annual\ dabke\ credit\ benefit\ package|quarterly\ dabke\ credit\ benefit\ package|weekly\ dabke\ credit\ benefit\ package|monthly\ dabke\ credit\ stipend\ benefit|dabke\ credit\ benefit\ entitlement|dabke\ credit\ benefits\ entitlement|dabke\ credit\ benefit\ offer|dabke\ credit\ benefits\ offer|dabke\ credit\ benefit\ perk|dabke\ credit\ benefits\ perk|dabke\ credit\ benefit\ available\ for\ staff|dabke\ credit\ benefit\ \(included\)|dabke\ credit\ benefits\ \(included\)|free\ dabke\ credit\ benefit\ for\ staff|free\ dabke\ credit\ benefits\ for\ staff|free\ dabke\ credit\ benefit\ for\ employees|free\ dabke\ credit\ benefits\ for\ employees|free\ dabke\ credit\ benefit\ for\ team|free\ dabke\ credit\ benefit\ for\ all\ staff|free\ dabke\ credit\ benefit\ for\ our\ staff|free\ dabke\ credit\ benefit\ for\ our\ team|our\ dabke\ credit\ benefit\ program|our\ dabke\ credit\ benefits\ program|our\ dabke\ credit\ benefit\ plan|our\ dabke\ credit\ benefits\ plan|our\ dabke\ credit\ benefit\ package|our\ dabke\ credit\ benefits\ package|your\ dabke\ credit\ benefit\ program|your\ dabke\ credit\ benefit\ plan|dabke\ credit\ benefit\ for\ remote\ staff|dabke\ credit\ benefits\ for\ remote\ staff|dabke\ credit\ benefit\ for\ remote\ employees|dabke\ credit\ benefits\ for\ remote\ employees|dabke\ credit\ benefit\ for\ remote\ team|dabke\ credit\ benefit\ for\ remote\ workers|dabke\ credit\ benefit\ for\ remote\ team\ members|remote\ dabke\ credit\ benefit|remote\ dabke\ credit\ benefits|remote\ dabke\ credit\ benefit\ program|dabke\ credit\ benefit\ for\ hybrid\ staff|dabke\ credit\ benefit\ for\ hybrid\ employees|hybrid\ dabke\ credit\ benefit|dabke\ credit\ benefit\ for\ on\-site\ staff|staff\ dabke\ credit\ benefit|staff\ dabke\ credit\ benefits|dabke\ credit\ benefit\ schemes|dabke\ credit\ benefits\ schemes|dabke\ credit\ benefit\ of\ \$50|dabke\ credit\ benefits\ of\ \$50|dabke\ credit\ benefit\ of\ \$25|dabke\ credit\ benefit\ of\ \$200|monthly\ free\ dabke\ credit\ benefits|free\ monthly\ dabke\ credit\ benefit\ program|with\ dabke\ credit\ benefits|with\ the\ dabke\ credit\ benefit|with\ the\ dabke\ credit\ benefits|our\ dabke\ credit\ benefit\ for\ staff|our\ dabke\ credit\ benefits\ for\ staff|our\ dabke\ credit\ benefit\ for\ employees|our\ dabke\ credit\ benefit\ for\ team|your\ dabke\ credit\ benefit\ for\ staff|dabke\ credit\ benefits\ provided|dabke\ credit\ benefit\ provided\ for\ staff|weekly\ dabke\ credit\ benefit\ program|weekly\ dabke\ credit\ benefits\ program|weekly\ dabke\ credit\ benefit\ plan|daily\ dabke\ credit\ benefit\ program|dabke\ credit\ benefit\ for\ part\-timers|dabke\ credit\ benefits\ for\ part\-timers|dabke\ credit\ benefit\ for\ part\-time\ staff|dabke\ credit\ benefit\ for\ full\-time\ staff|complimentary\ dabke\ credit\ benefit|complimentary\ dabke\ credit\ benefits|dabke\ credit\ benefit\ for\ vendors|dabke\ credit\ benefits\ for\ vendors|dabke\ credit\ benefit\ onsite|dabke\ credit\ benefits\ onsite|dabke\ credit\ benefit\ on\-site|dabke\ credit\ benefit\ for\ seasonal\ staff|dabke\ credit\ benefits\ for\ seasonal\ staff|dabke\ credit\ benefit\ for\ temporary\ staff|dabke\ credit\ benefits\ for\ temporary\ staff|dabke\ credit\ benefit\ for\ contract\ staff|dabke\ credit\ benefits\ for\ contract\ staff|dabke\ credit\ benefits\ for\ on\-site\ staff|dabke\ credit\ benefits\ for\ on\-site\ employees|dabke\ credit\ benefits\ for\ hybrid\ staff|dabke\ credit\ benefits\ for\ hybrid\ employees|dabke\ credit\ benefit\ for\ hybrid\ team|dabke\ credit\ benefits\ for\ hybrid\ team|dabke\ credit\ benefits\ for\ remote\ workers|dabke\ credit\ benefit\ for\ on\-site\ team|dabke\ credit\ benefits\ for\ on\-site\ team|dabke\ credit\ benefit\ for\ on\-site\ workers|dabke\ credit\ benefits\ for\ on\-site\ workers|dabke\ credit\ benefit\ included\ for\ everyone|dabke\ credit\ benefits\ included\ for\ everyone|dabke\ credit\ benefit\ \(free\)|dabke\ credit\ benefits\ \(free\)|dabke\ credit\ benefit\ for\ seasonal\ employees|dabke\ credit\ benefit\ for\ temporary\ employees|seasonal\ dabke\ credit\ benefit|temporary\ dabke\ credit\ benefit|dabke\ credit\ benefit\ for\ seasonal\ workers|dabke\ credit\ benefits\ for\ seasonal\ workers|dabke\ credit\ benefit\ for\ contract\ workers|dabke\ credit\ benefits\ for\ contract\ workers|dabke\ credit\ benefit\ for\ hybrid\ workers|dabke\ credit\ benefits\ for\ hybrid\ workers|dabke\ credit\ benefit\ options|dabke\ credit\ benefits\ options|dabke\ credit\ benefit\ option|dabke\ credit\ benefit\ for\ volunteers|dabke\ credit\ benefits\ for\ volunteers|dabke\ credit\ benefits\?|dabke\ credit\ benefits:|dabke\ credit\ benefits\.|dabke\ credit\ benefits!|dabke\ credit\ benefits\)|dabke\ credit\ benefit\ included\ for\ all|employees\ dabke\ credit\ benefit|employees\ dabke\ credit\ benefits|a\ dabke\ credit\ benefit\ for\ employees|a\ dabke\ credit\ benefit\ for\ staff|the\ dabke\ credit\ benefit\ for\ employees|the\ dabke\ credit\ benefit\ for\ staff|dabke\ credit\ benefit\ for\ the\ whole\ team|dabke\ credit\ benefits\ for\ the\ whole\ team|dabke\ credit\ benefit\ for\ everybody|dabke\ credit\ benefits\ for\ everybody|paid\ dabke\ credit\ benefit|paid\ dabke\ credit\ benefits|dabke\ credit\ benefit\ reimbursement|dabke\ credit\ benefits\ reimbursement|dabke\ credit\ benefit\ for\ new\ staff|dabke\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ dabke\ credit\ benefit|includes\ generous\ dabke\ credit\ benefit|dabke\ credit\ benefit\ for\ new\ employees|dabke\ credit\ benefits\ for\ new\ employees|dabke\ credit\ benefit\ for\ all|dabke\ credit\ benefits\ for\ all|dabke\ credit\ benefit\ for\ the\ staff|dabke\ credit\ benefits\ for\ the\ staff|dabke\ credit\ benefit\ for\ the\ employees|dabke\ credit\ benefits\ for\ the\ employees|dabke\ credit\ benefit\ for\ people|dabke\ credit\ benefits\ for\ people|dabke\ credit\ benefit\ for\ the\ office|dabke\ credit\ benefits\ for\ the\ office|offers\ dabke\ credit\ benefit|offers\ dabke\ credit\ benefits|dabke\ credit\ benefit\ at\ no\ cost|dabke\ credit\ benefits\ at\ no\ cost|dabke\ credit\ benefit\ annually|dabke\ credit\ benefits\ annually|dabke\ credit\ benefit\ yearly|dabke\ credit\ benefits\ yearly|dabke\ credit\ benefit\ for\ staff\ members|dabke\ credit\ benefits\ for\ staff\ members|dabke\ credit\ benefit\ of\ \$75|dabke\ credit\ benefit\ of\ \$150|dabke\ credit\ benefit\ of\ \$1000|yearly\ dabke\ credit\ benefit|yearly\ dabke\ credit\ benefits|we\ offer\ a\ dabke\ credit\ benefit|we\ offer\ dabke\ credit\ benefit|dabke\ credit\ benefit\ applies|dabke\ credit\ benefits\ apply|dabke\ credit\ benefit\ eligibility|dabke\ credit\ benefits\ eligibility|dabke\ credit\ benefit\ for\ freelancers|dabke\ credit\ benefits\ for\ freelancers|dabke\ credit\ benefit\ for\ gig\ workers|dabke\ credit\ benefit\ for\ shift\ workers|dabke\ credit\ benefit\ for\ night\ staff|dabke\ credit\ benefit\ for\ weekend\ staff|dabke\ credit\ benefit\ for\ hourly\ staff|dabke\ credit\ benefit\ for\ managers|dabke\ credit\ benefit\ for\ directors|dabke\ credit\ benefit\ for\ drivers|dabke\ credit\ benefit\ for\ nurses|dabke\ credit\ benefit\ for\ trainees|dabke\ credit\ benefit\ for\ part\-time\ workers|dabke\ credit\ benefits\ for\ part\-time\ workers|dabke\ credit\ benefit\ for\ full\-time\ workers|dabke\ credit\ benefits\ for\ full\-time\ workers|dabke\ credit\ benefit\ for\ our\ contractors|dabke\ credit\ benefits\ for\ our\ contractors|dabke\ credit\ benefit\ of\ \$250|dabke\ credit\ benefit\ of\ \$300|dabke\ credit\ benefit\ worth\ \$100|dabke\ credit\ benefit\ worth\ \$500|dabke\ credit\ benefit\ up\ to\ \$100|dabke\ credit\ benefits\ up\ to\ \$100|dabke\ credit\ benefit\ \(monthly\)|dabke\ credit\ benefits\ \(monthly\)|dabke\ credit\ benefit\ \(remote\)|dabke\ credit\ benefit\ \(for\ employees\)|dabke\ credit\ benefit\ subsidy|dabke\ credit\ benefit\ discount|dabke\ credit\ benefit\ voucher|subsidized\ dabke\ credit\ benefit|subsidized\ dabke\ credit\ benefits|company\ dabke\ credit\ benefit|company\ dabke\ credit\ benefits|dabke\ credit\ benefit\ –\ program|dabke\ credit\ benefit\ –\ included|dabke\ credit\ benefit!!|dabke\ credit\ benefits!!|dabke\ credit\ benefit!\?|dabke\ credit\ benefit\ for\ students|dabke\ credit\ benefits\ for\ students|dabke\ credit\ benefit\ for\ learners|dabke\ credit\ benefits\ for\ learners|dabke\ credit\ benefit\ for\ pupils|dabke\ credit\ benefit\ for\ teachers|dabke\ credit\ benefit\ for\ parents|dabke\ credit\ benefit\ for\ graduates|dabke\ credit\ benefit\ for\ alumni|dabke\ credit\ benefit\ for\ a\ student|student\ dabke\ credit\ benefit|student\ dabke\ credit\ benefits|dabke\ credit\ benefit\ credit|dabke\ credit\ benefits\ credit|dabke\ credit\ benefit\ credits|dabke\ credit\ benefit\ worth\ \$250|dabke\ credit\ benefits\ worth\ \$250|dabke\ credit\ benefit\ worth\ \$50|dabke\ credit\ benefit\ worth\ \$200|dabke\ credit\ benefit\ worth\ \$75|dabke\ credit\ benefit\ worth\ \$150|dabke\ credit\ benefit\ of\ \$500|dabke\ credit\ benefits\ of\ \$500|dabke\ credit\ benefit\ up\ to\ \$250|dabke\ credit\ benefits\ up\ to\ \$250|dabke\ credit\ benefit\ allowance|dabke\ credit\ benefits\ allowance|dabke\ credit\ benefit\ cashback|dabke\ credit\ benefit\ rebate|dabke\ credit\ benefit\ refund|dabke\ credit\ benefit\-programs|dabke\ credit\ benefits\-programs|dabke\ credit\ benefit\-plans|dabke\ credit\ benefit\-packages|dabke\ credit\ benefit–program|dabke\ credit\ benefit–programs|dabke\ credit\ benefit–plan|dabke\ credit\ benefit–plans|dabke\ credit\ benefit–package|dabke\ credit\ benefit–packages|dabke\ credit\ benefits–program|dabke\ credit\ benefits–programs|dabke\ credit\ benefit—program|dabke\ credit\ benefit—programs|dabke\ credit\ benefit—plan|dabke\ credit\ benefit—package|dabke\ credit\ benefit\ \(staff\)|dabke\ credit\ benefits\ \(staff\)|dabke\ credit\ benefit\ \(employees\)|dabke\ credit\ benefit\ \(team\)|dabke\ credit\ benefit\ \(all\ staff\)|dabke\ credit\ benefit\ \(everyone\)|dabke\ credit\ benefit\ \(for\ staff\)|no\ dabke\ credit\ benefit|no\ dabke\ credit\ benefits|dabke\ credit\ benefit\ policy|dabke\ credit\ benefits\ policy|dabke\ credit\ benefit\ policies|dabke\ credit\ benefits–plan|dabke\ credit\ benefits–plans|dabke\ credit\ benefits–package|dabke\ credit\ benefits–packages|dabke\ credit\ benefits—program|dabke\ credit\ benefits—programs|dabke\ credit\ benefits—plan|dabke\ credit\ benefits—plans|dabke\ credit\ benefits—package|dabke\ credit\ benefits—packages|dabke\ credit\ benefit—plans|dabke\ credit\ benefit—packages|dabke\ credit\ benefit\-perk|dabke\ credit\ benefit\-perks|dabke\ credit\ benefits\-perk|dabke\ credit\ benefit\-scheme|dabke\ credit\ benefit\-schemes|dabke\ credit\ benefit\-option|dabke\ credit\ benefit\-options|dabke\ credit\ benefit\-policy|dabke\ credit\ benefit\-policies|dabke\ credit\ benefit\-entitlement|dabke\ credit\ benefit\-reimbursement|dabke\ credit\ benefit\-stipend|dabke\ credit\ benefit\-allowance|a\ dabke\ credit\ benefit\ plan|a\ dabke\ credit\ benefit\ plans|a\ dabke\ credit\ benefit\ package|a\ dabke\ credit\ benefit\ packages|a\ dabke\ credit\ benefits\ plan|a\ dabke\ credit\ benefits\ package|a\ dabke\ credit\ benefit\ perk|a\ dabke\ credit\ benefit\ scheme|a\ dabke\ credit\ benefit\ policy|the\ dabke\ credit\ benefit\ plan|the\ dabke\ credit\ benefit\ package|the\ dabke\ credit\ benefits\ plan|the\ dabke\ credit\ benefits\ package|the\ dabke\ credit\ benefit\ perk|the\ dabke\ credit\ benefit\ scheme|dabke\ credit\ benefit\ today|dabke\ credit\ benefits\ today|dabke\ credit\ benefit\ now|dabke\ credit\ benefits\ now|dabke\ credit\ benefit\ plan\ today|dabke\ credit\ benefit\ program\ today|dabke\ credit\ benefit\ of\ \$400|dabke\ credit\ benefits\ of\ \$400|dabke\ credit\ benefit\ worth\ \$400|dabke\ credit\ benefits\ worth\ \$400|dabke\ credit\ benefit\ up\ to\ \$400|dabke\ credit\ benefits\ up\ to\ \$400|dabke\ credit\ benefit\ of\ \$600|dabke\ credit\ benefits\ of\ \$600|dabke\ credit\ benefit\ worth\ \$600|dabke\ credit\ benefits\ worth\ \$600|dabke\ credit\ benefit\ up\ to\ \$600|dabke\ credit\ benefits\ up\ to\ \$600|dabke\ credit\ benefit\ of\ \$800|dabke\ credit\ benefits\ of\ \$800|dabke\ credit\ benefit\ worth\ \$800|dabke\ credit\ benefits\ worth\ \$800|dabke\ credit\ benefit\ up\ to\ \$800|dabke\ credit\ benefits\ up\ to\ \$800|dabke\ credit\ benefit\ for\ dads|dabke\ credit\ benefits\ for\ dads|dabke\ credit\ benefit\ for\ fathers|dabke\ credit\ benefits\ for\ fathers|dabke\ credit\ benefits\ for\ parents|dabke\ credit\ benefit\ for\ crew|dabke\ credit\ benefits\ for\ crew|dabke\ credit\ benefit\ for\ aides|dabke\ credit\ benefits\ for\ aides|dabke\ credit\ benefit\ for\ temps|dabke\ credit\ benefits\ for\ temps|dabke\ credit\ benefit\ for\ helpers|dabke\ credit\ benefits\ for\ helpers|dabke\ credit\ benefit\ for\ apprentices|dabke\ credit\ benefits\ for\ apprentices|dabke\ credit\ benefit\ for\ applicants|dabke\ credit\ benefits\ for\ applicants|dabke\ credit\ benefit\ for\ candidates|dabke\ credit\ benefits\ for\ candidates|dabke\ credit\ benefit\ for\ executives|dabke\ credit\ benefits\ for\ executives|dabke\ credit\ benefit\ bonus|dabke\ credit\ benefits\ bonus|dabke\ credit\ benefit\ grant|dabke\ credit\ benefits\ grant|dabke\ credit\ benefit\ points|dabke\ credit\ benefits\ points|dabke\ credit\ benefit\ reward|dabke\ credit\ benefits\ reward|dabke\ credit\ benefit\ coverage|dabke\ credit\ benefits\ coverage|dabke\ credit\ benefit\ fund|dabke\ credit\ benefits\ fund|dabke\ credit\ benefit\ support|dabke\ credit\ benefits\ support|additional\ dabke\ credit\ benefit|additional\ dabke\ credit\ benefits|extra\ dabke\ credit\ benefit|extra\ dabke\ credit\ benefits|dabke\ credit\ benefit\ \$400|dabke\ credit\ benefits\ \$400|dabke\ credit\ benefit\ \$600|dabke\ credit\ benefits\ \$600|dabke\ credit\ benefit\ \$800|dabke\ credit\ benefits\ \$800|dabke\ credit\ benefit\ \$900|dabke\ credit\ benefits\ \$900|dabke\ credit\ benefit\ of\ \$900|dabke\ credit\ benefits\ of\ \$900|dabke\ credit\ benefit\ worth\ \$900|dabke\ credit\ benefits\ worth\ \$900|dabke\ credit\ benefit\ up\ to\ \$900|dabke\ credit\ benefits\ up\ to\ \$900|dabke\ credit\ benefit\ for\ moms|dabke\ credit\ benefits\ for\ moms|dabke\ credit\ benefit\ for\ mothers|dabke\ credit\ benefits\ for\ mothers|dabke\ credit\ benefit\ for\ kids|dabke\ credit\ benefits\ for\ kids|dabke\ credit\ benefit\ for\ children|dabke\ credit\ benefits\ for\ children|dabke\ credit\ benefit\ for\ seniors|dabke\ credit\ benefits\ for\ seniors|dabke\ credit\ benefit\ for\ retirees|dabke\ credit\ benefits\ for\ retirees|dabke\ credit\ benefit\ for\ veterans|dabke\ credit\ benefits\ for\ veterans|dabke\ credit\ benefit\ for\ spouses|dabke\ credit\ benefits\ for\ spouses|dabke\ credit\ benefit\ for\ partners|dabke\ credit\ benefits\ for\ partners|dabke\ credit\ benefit\ for\ families|dabke\ credit\ benefits\ for\ families|dabke\ credit\ benefit\ for\ dependents|dabke\ credit\ benefits\ for\ dependents|dabke\ credit\ benefit\ card|dabke\ credit\ benefits\ card|dabke\ credit\ benefit\ pass|dabke\ credit\ benefits\ pass|dabke\ credit\ benefit\ access|dabke\ credit\ benefits\ access|dabke\ credit\ benefit\ entry|dabke\ credit\ benefits\ entry|dabke\ credit\ benefit\ \$1000|dabke\ credit\ benefits\ \$1000|dabke\ credit\ benefit\ worth\ \$1000|dabke\ credit\ benefits\ worth\ \$1000|dabke\ credit\ benefit\ up\ to\ \$1000|dabke\ credit\ benefits\ up\ to\ \$1000|dabke\ credit\ benefit\ \$125|dabke\ credit\ benefits\ \$125|dabke\ credit\ benefit\ \$175|dabke\ credit\ benefits\ \$175|dabke\ credit\ benefit\ for\ grandparents|dabke\ credit\ benefits\ for\ grandparents|dabke\ credit\ benefit\ for\ toddlers|dabke\ credit\ benefits\ for\ toddlers|dabke\ credit\ benefit\ for\ infants|dabke\ credit\ benefits\ for\ infants|dabke\ credit\ benefit\ for\ babies|dabke\ credit\ benefits\ for\ babies|dabke\ credit\ benefit\ for\ teens|dabke\ credit\ benefits\ for\ teens|dabke\ credit\ benefit\ for\ teenagers|dabke\ credit\ benefits\ for\ teenagers|dabke\ credit\ benefit\ for\ adults|dabke\ credit\ benefits\ for\ adults|dabke\ credit\ benefit\ for\ women|dabke\ credit\ benefits\ for\ women|dabke\ credit\ benefit\ for\ men|dabke\ credit\ benefits\ for\ men|dabke\ credit\ benefit\ for\ girls|dabke\ credit\ benefits\ for\ girls|dabke\ credit\ benefit\ for\ boys|dabke\ credit\ benefits\ for\ boys|dabke\ credit\ benefit\ ticket|dabke\ credit\ benefits\ ticket|dabke\ credit\ benefits\ voucher|dabke\ credit\ benefit\ membership|dabke\ credit\ benefits\ membership|dabke\ credit\ benefit\ subscription|dabke\ credit\ benefits\ subscription|dabke\ credit\ benefit\ \$1500|dabke\ credit\ benefits\ \$1500|dabke\ credit\ benefit\ worth\ \$1500|dabke\ credit\ benefits\ worth\ \$1500|dabke\ credit\ benefit\ up\ to\ \$1500|dabke\ credit\ benefits\ up\ to\ \$1500|dabke\ credit\ benefit\ \$225|dabke\ credit\ benefits\ \$225|dabke\ credit\ benefit\ \$275|dabke\ credit\ benefits\ \$275|dabke\ credit\ benefit\ is\ included|dabke\ credit\ benefits\ are\ included|dabke\ credit\ benefit\ is\ provided|dabke\ credit\ benefits\ are\ provided|dabke\ credit\ benefit\ \-\ included|dabke\ credit\ benefits\ \-\ included|dabke\ credit\ benefit\ \-\ provided|dabke\ credit\ benefits\ \-\ provided|a\ monthly\ dabke\ credit\ benefit|a\ monthly\ dabke\ credit\ benefits|the\ monthly\ dabke\ credit\ benefit|dabke\ credit\ benefit\ per\ month|dabke\ credit\ benefits\ per\ month|dabke\ credit\ benefit\ per\ year|dabke\ credit\ benefits\ per\ year|dabke\ credit\ benefit\ \(worth\ \$100\)|dabke\ credit\ benefits\ \(worth\ \$100\)|dabke\ credit\ benefit\ \&\ more|dabke\ credit\ benefits\ \&\ more|dabke\ credit\ benefit\ from\ day\ one|dabke\ credit\ benefits\ from\ day\ one|dabke\ credit\ benefit\ for\ every\ employee|dabke\ credit\ benefits\ for\ every\ employee|dabke\ credit\ benefit\ for\ each\ employee|dabke\ credit\ benefits\ for\ each\ employee|dabke\ credit\ benefit\ for\ every\ worker|dabke\ credit\ benefits\ for\ every\ worker|dabke\ credit\ benefit\ for\ each\ worker|dabke\ credit\ benefits\ for\ each\ worker|dabke\ credit\ benefit\ for\ employee|dabke\ credit\ benefits\ for\ employee|dabke\ credit\ benefit\ for\ worker|dabke\ credit\ benefits\ for\ worker|dabke\ credit\ benefit\ for\ all\ the\ staff|dabke\ credit\ benefits\ for\ all\ the\ staff|dabke\ credit\ benefit\ for\ all\ the\ employees|dabke\ credit\ benefits\ for\ all\ the\ employees|dabke\ credit\ benefit\ perks|dabke\ credit\ benefits\ perks|dabke\ credit\ benefit\ weekly|dabke\ credit\ benefits\ weekly|dabke\ credit\ benefit\ \$700|dabke\ credit\ benefits\ \$700|dabke\ credit\ benefit\ \$500|dabke\ credit\ benefits\ \$500|dabke\ credit\ benefit\ worth\ \$950|dabke\ credit\ benefits\ worth\ \$950|dabke\ credit\ benefit\ worth\ \$700|dabke\ credit\ benefits\ worth\ \$700|dabke\ credit\ benefit\ up\ to\ \$700|dabke\ credit\ benefits\ up\ to\ \$700|dabke\ credit\ benefit\ for\ sons|dabke\ credit\ benefits\ for\ sons|dabke\ credit\ benefit\ for\ daughters|dabke\ credit\ benefits\ for\ daughters|dabke\ credit\ benefit\ for\ siblings|dabke\ credit\ benefits\ for\ siblings|dabke\ credit\ benefit\ for\ brothers|dabke\ credit\ benefits\ for\ brothers|dabke\ credit\ benefit\ for\ sisters|dabke\ credit\ benefits\ for\ sisters|dabke\ credit\ benefit\ for\ husbands|dabke\ credit\ benefits\ for\ husbands|dabke\ credit\ benefit\ for\ wives|dabke\ credit\ benefits\ for\ wives|dabke\ credit\ benefit\ for\ grandchildren|dabke\ credit\ benefits\ for\ grandchildren|dabke\ credit\ benefit\ for\ nieces|dabke\ credit\ benefits\ for\ nieces|dabke\ credit\ benefit\ for\ nephews|dabke\ credit\ benefits\ for\ nephews|dabke\ credit\ benefit\ for\ uncles|dabke\ credit\ benefits\ for\ uncles|dabke\ credit\ benefit\ for\ aunts|dabke\ credit\ benefits\ for\ aunts|dabke\ credit\ benefit\ for\ cousins|dabke\ credit\ benefits\ for\ cousins|dabke\ credit\ benefit\ wallet|dabke\ credit\ benefits\ wallet|dabke\ credit\ benefit\ gift|dabke\ credit\ benefits\ gift|dabke\ credit\ benefit\ coupon|dabke\ credit\ benefits\ coupon|dabke\ credit\ benefit\ deal|dabke\ credit\ benefits\ deal|dabke\ credit\ benefit\ credit\ card|dabke\ credit\ benefits\ credit\ card|dabke\ credit\ benefit\ gift\ card|dabke\ credit\ benefits\ gift\ card|dabke\ credit\ benefit\ \$2000|dabke\ credit\ benefits\ \$2000|dabke\ credit\ benefit\ worth\ \$2000|dabke\ credit\ benefits\ worth\ \$2000|dabke\ credit\ benefit\ up\ to\ \$2000|dabke\ credit\ benefits\ up\ to\ \$2000|dabke\ credit\ benefit\ \$325|dabke\ credit\ benefits\ \$325|dabke\ credit\ benefit\ \$375|dabke\ credit\ benefits\ \$375|dabke\ credit\ benefit…|dabke\ credit\ benefits…|dabke\ credit\ benefit\ …|dabke\ credit\ benefits\ …|dabke\ credit\ benefit\-|dabke\ credit\ benefits\-|dabke\ credit\ benefit\ \-|dabke\ credit\ benefits\ \-|dabke\ credit\ benefit–|dabke\ credit\ benefits–|dabke\ credit\ benefit—|dabke\ credit\ benefits—|dabke\ credit\ benefit\ wallet\ for\ employees|dabke\ credit\ benefits\ wallet\ for\ employees|dabke\ credit\ benefit\ wallet\ for\ staff|dabke\ credit\ benefits\ wallet\ for\ staff|dabke\ credit\ benefit\ for\ in\-laws|dabke\ credit\ benefits\ for\ in\-laws|dabke\ credit\ benefit\ for\ stepchildren|dabke\ credit\ benefits\ for\ stepchildren|dabke\ credit\ benefit\ for\ stepkids|dabke\ credit\ benefits\ for\ stepkids|dabke\ credit\ benefit\ for\ foster\ children|dabke\ credit\ benefits\ for\ foster\ children|dabke\ credit\ benefit\ for\ adopted\ children|dabke\ credit\ benefits\ for\ adopted\ children|dabke\ credit\ benefit\ for\ godchildren|dabke\ credit\ benefits\ for\ godchildren|dabke\ credit\ benefit\ for\ grandsons|dabke\ credit\ benefits\ for\ grandsons|dabke\ credit\ benefit\ for\ granddaughters|dabke\ credit\ benefits\ for\ granddaughters|dabke\ credit\ benefit\ for\ great\-grandchildren|dabke\ credit\ benefits\ for\ great\-grandchildren|dabke\ credit\ benefit\ for\ parents\-in\-law|dabke\ credit\ benefits\ for\ parents\-in\-law|dabke\ credit\ benefit\ for\ mothers\-in\-law|dabke\ credit\ benefits\ for\ mothers\-in\-law|dabke\ credit\ benefit\ for\ fathers\-in\-law|dabke\ credit\ benefits\ for\ fathers\-in\-law|dabke\ credit\ benefit\ for\ sisters\-in\-law|dabke\ credit\ benefits\ for\ sisters\-in\-law|dabke\ credit\ benefit\ for\ brothers\-in\-law|dabke\ credit\ benefits\ for\ brothers\-in\-law|dabke\ credit\ benefit\ check|dabke\ credit\ benefits\ check|dabke\ credit\ benefit\ payout|dabke\ credit\ benefits\ payout|dabke\ credit\ benefit\ app|dabke\ credit\ benefits\ app|dabke\ credit\ benefit\ portal|dabke\ credit\ benefits\ portal|dabke\ credit\ benefit\ account|dabke\ credit\ benefits\ account|dabke\ credit\ benefit\ balance|dabke\ credit\ benefits\ balance|dabke\ credit\ benefit\ \$2500|dabke\ credit\ benefits\ \$2500|dabke\ credit\ benefit\ worth\ \$2500|dabke\ credit\ benefits\ worth\ \$2500|dabke\ credit\ benefit\ up\ to\ \$2500|dabke\ credit\ benefits\ up\ to\ \$2500|dabke\ credit\ benefit\ \$100|dabke\ credit\ benefits\ \$100|dabke\ credit\ benefit\ \$425|dabke\ credit\ benefits\ \$425|dabke\ credit\ benefit\ \$475|dabke\ credit\ benefits\ \$475|dabke\ credit\ benefit\ each\ month|dabke\ credit\ benefits\ each\ month|dabke\ credit\ benefit\ every\ month|dabke\ credit\ benefits\ every\ month|dabke\ credit\ benefit\ each\ year|dabke\ credit\ benefits\ each\ year|dabke\ credit\ benefit\ every\ year|dabke\ credit\ benefits\ every\ year|dabke\ credit\ benefit\ each\ week|dabke\ credit\ benefits\ each\ week|dabke\ credit\ benefit\ every\ week|dabke\ credit\ benefits\ every\ week|dabke\ credit\ benefit\ each\ day|dabke\ credit\ benefits\ each\ day|dabke\ credit\ benefit\ every\ day|dabke\ credit\ benefits\ every\ day|dabke\ credit\ benefit\ per\ week|dabke\ credit\ benefits\ per\ week|dabke\ credit\ benefit\ per\ day|dabke\ credit\ benefits\ per\ day|dabke\ credit\ benefit;|dabke\ credit\ benefits;|dabke\ credit\ benefit,|dabke\ credit\ benefits,|dabke\ credit\ benefit\ check\ for\ employees|dabke\ credit\ benefits\ check\ for\ employees|dabke\ credit\ benefit\ account\ for\ staff|dabke\ credit\ benefits\ account\ for\ staff|free\ dabke\ credit\ benefits\ for\ all\ staff|free\ dabke\ credit\ benefit\ for\ all\ employees|free\ dabke\ credit\ benefits\ for\ all\ employees|free\ dabke\ credit\ benefits\ for\ team|free\ dabke\ credit\ benefit\ for\ volunteers|free\ dabke\ credit\ benefits\ for\ volunteers|free\ dabke\ credit\ benefit\ for\ workers|free\ dabke\ credit\ benefits\ for\ workers|free\ dabke\ credit\ benefit\ for\ everyone|free\ dabke\ credit\ benefits\ for\ everyone|free\ dabke\ credit\ benefit\ for\ team\ members|free\ dabke\ credit\ benefits\ for\ team\ members|free\ dabke\ credit\ benefit\ for\ colleagues|free\ dabke\ credit\ benefits\ for\ colleagues|includes\ dabke\ credit\ benefit\ for\ staff|includes\ dabke\ credit\ benefits\ for\ staff|includes\ dabke\ credit\ benefit\ for\ employees|includes\ dabke\ credit\ benefits\ for\ employees|includes\ dabke\ credit\ benefit\ for\ all\ staff|includes\ dabke\ credit\ benefits\ for\ all\ staff|includes\ dabke\ credit\ benefit\ for\ all\ employees|includes\ dabke\ credit\ benefits\ for\ all\ employees|includes\ dabke\ credit\ benefit\ for\ team|includes\ dabke\ credit\ benefits\ for\ team|includes\ dabke\ credit\ benefit\ for\ volunteers|includes\ dabke\ credit\ benefits\ for\ volunteers|includes\ dabke\ credit\ benefit\ for\ workers|includes\ dabke\ credit\ benefits\ for\ workers|includes\ dabke\ credit\ benefit\ for\ everyone|includes\ dabke\ credit\ benefits\ for\ everyone|includes\ dabke\ credit\ benefit\ for\ team\ members|includes\ dabke\ credit\ benefits\ for\ team\ members|includes\ dabke\ credit\ benefit\ for\ colleagues|includes\ dabke\ credit\ benefits\ for\ colleagues|with\ dabke\ credit\ benefit\ for\ staff|with\ dabke\ credit\ benefits\ for\ staff|with\ dabke\ credit\ benefit\ for\ employees|with\ dabke\ credit\ benefits\ for\ employees|with\ dabke\ credit\ benefit\ for\ all\ staff|with\ dabke\ credit\ benefits\ for\ all\ staff|with\ dabke\ credit\ benefit\ for\ all\ employees|with\ dabke\ credit\ benefits\ for\ all\ employees|with\ dabke\ credit\ benefit\ for\ team|with\ dabke\ credit\ benefits\ for\ team|with\ dabke\ credit\ benefit\ for\ volunteers|with\ dabke\ credit\ benefits\ for\ volunteers|with\ dabke\ credit\ benefit\ for\ workers|with\ dabke\ credit\ benefits\ for\ workers|with\ dabke\ credit\ benefit\ for\ everyone|with\ dabke\ credit\ benefits\ for\ everyone|with\ dabke\ credit\ benefit\ for\ team\ members|with\ dabke\ credit\ benefits\ for\ team\ members|with\ dabke\ credit\ benefit\ for\ colleagues|with\ dabke\ credit\ benefits\ for\ colleagues|our\ dabke\ credit\ benefits\ for\ employees|our\ dabke\ credit\ benefit\ for\ all\ staff|our\ dabke\ credit\ benefits\ for\ all\ staff|our\ dabke\ credit\ benefit\ for\ all\ employees|our\ dabke\ credit\ benefits\ for\ all\ employees|our\ dabke\ credit\ benefits\ for\ team|our\ dabke\ credit\ benefit\ for\ volunteers|our\ dabke\ credit\ benefits\ for\ volunteers|our\ dabke\ credit\ benefit\ for\ workers|our\ dabke\ credit\ benefits\ for\ workers|our\ dabke\ credit\ benefit\ for\ everyone|our\ dabke\ credit\ benefits\ for\ everyone|our\ dabke\ credit\ benefit\ for\ team\ members|our\ dabke\ credit\ benefits\ for\ team\ members|our\ dabke\ credit\ benefit\ for\ colleagues|our\ dabke\ credit\ benefits\ for\ colleagues|your\ dabke\ credit\ benefits\ for\ staff|your\ dabke\ credit\ benefit\ for\ employees|your\ dabke\ credit\ benefits\ for\ employees|your\ dabke\ credit\ benefit\ for\ all\ staff|your\ dabke\ credit\ benefits\ for\ all\ staff|your\ dabke\ credit\ benefit\ for\ all\ employees|your\ dabke\ credit\ benefits\ for\ all\ employees|your\ dabke\ credit\ benefit\ for\ team|your\ dabke\ credit\ benefits\ for\ team|your\ dabke\ credit\ benefit\ for\ volunteers|your\ dabke\ credit\ benefits\ for\ volunteers|your\ dabke\ credit\ benefit\ for\ workers|your\ dabke\ credit\ benefits\ for\ workers|your\ dabke\ credit\ benefit\ for\ everyone|your\ dabke\ credit\ benefits\ for\ everyone|your\ dabke\ credit\ benefit\ for\ team\ members|your\ dabke\ credit\ benefits\ for\ team\ members|your\ dabke\ credit\ benefit\ for\ colleagues|your\ dabke\ credit\ benefits\ for\ colleagues|dabke\ credit\ benefit\ for\ widows|dabke\ credit\ benefits\ for\ widows|dabke\ credit\ benefit\ for\ widowers|dabke\ credit\ benefits\ for\ widowers|dabke\ credit\ benefit\ for\ orphans|dabke\ credit\ benefits\ for\ orphans|dabke\ credit\ benefit\ for\ foster\ parents|dabke\ credit\ benefits\ for\ foster\ parents|dabke\ credit\ benefit\ for\ single\ parents|dabke\ credit\ benefits\ for\ single\ parents|dabke\ credit\ benefit\ for\ new\ parents|dabke\ credit\ benefits\ for\ new\ parents|dabke\ credit\ benefit\ for\ expecting\ mothers|dabke\ credit\ benefits\ for\ expecting\ mothers|dabke\ credit\ benefit\ for\ pregnant\ women|dabke\ credit\ benefits\ for\ pregnant\ women|dabke\ credit\ benefit\ helpline|dabke\ credit\ benefits\ helpline|dabke\ credit\ benefit\ hotline|dabke\ credit\ benefits\ hotline|dabke\ credit\ benefit\ center|dabke\ credit\ benefits\ center|dabke\ credit\ benefit\ centre|dabke\ credit\ benefits\ centre|dabke\ credit\ benefit\ office|dabke\ credit\ benefits\ office|dabke\ credit\ benefit\ desk|dabke\ credit\ benefits\ desk|dabke\ credit\ benefit\ line|dabke\ credit\ benefits\ line|dabke\ credit\ benefit\ \$3000|dabke\ credit\ benefits\ \$3000|dabke\ credit\ benefit\ worth\ \$3000|dabke\ credit\ benefits\ worth\ \$3000|dabke\ credit\ benefit\ up\ to\ \$3000|dabke\ credit\ benefits\ up\ to\ \$3000|dabke\ credit\ benefit\ \$525|dabke\ credit\ benefits\ \$525|dabke\ credit\ benefit\ \$575|dabke\ credit\ benefits\ \$575|dabke\ credit\ benefit\ twice\ a\ month|dabke\ credit\ benefits\ twice\ a\ month|dabke\ credit\ benefit\ twice\ a\ year|dabke\ credit\ benefits\ twice\ a\ year|dabke\ credit\ benefit\ once\ a\ month|dabke\ credit\ benefits\ once\ a\ month|dabke\ credit\ benefit\ once\ a\ year|dabke\ credit\ benefits\ once\ a\ year|dabke\ credit\ benefit\.\.|dabke\ credit\ benefits\.\.|free\ dabke\-credit\ benefit|free\ dabke\-credit\ benefits|includes\ dabke\-credit\ benefit|includes\ dabke\-credit\ benefits|with\ dabke\-credit\ benefit|with\ dabke\-credit\ benefits|our\ dabke\-credit\ benefit|our\ dabke\-credit\ benefits|your\ dabke\-credit\ benefit|your\ dabke\-credit\ benefits|a\ dabke\-credit\ benefits|the\ dabke\-credit\ benefit|monthly\ dabke\-credit\ benefit|monthly\ dabke\-credit\ benefits|annual\ dabke\-credit\ benefit|annual\ dabke\-credit\ benefits|generous\ dabke\-credit\ benefit|generous\ dabke\-credit\ benefits|paid\ dabke\-credit\ benefit|paid\ dabke\-credit\ benefits|dabke\-credit\ benefits\ for\ employees|dabke\-credit\ benefits\ for\ all\ staff|dabke\-credit\ benefits\ for\ all\ employees|dabke\-credit\ benefits\ for\ team|dabke\-credit\ benefit\ for\ volunteers|dabke\-credit\ benefits\ for\ volunteers|dabke\-credit\ benefit\ for\ workers|dabke\-credit\ benefits\ for\ workers|dabke\-credit\ benefit\ for\ everyone|dabke\-credit\ benefits\ for\ everyone|dabke\-credit\ benefit\ for\ team\ members|dabke\-credit\ benefits\ for\ team\ members|dabke\-credit\ benefit\ for\ colleagues|dabke\-credit\ benefits\ for\ colleagues|dabke\-credit\ benefit\ for\ contractors|dabke\-credit\ benefits\ for\ contractors|dabke\-credit\ benefit\ for\ interns|dabke\-credit\ benefits\ for\ interns|dabke\-credit\ benefit\ package|dabke\-credit\ benefits\ package|dabke\-credit\ benefit\ scheme|dabke\-credit\ benefits\ scheme|dabke\-credit\ benefit\ policy|dabke\-credit\ benefits\ policy|dabke\-credit\ benefit\ perk|dabke\-credit\ benefits\ perk|dabke\-credit\ benefit\ options|dabke\-credit\ benefits\ options|dabke\ credit\ benefit\ \$3500|dabke\ credit\ benefits\ \$3500|dabke\ credit\ benefit\ worth\ \$3500|dabke\ credit\ benefits\ worth\ \$3500|dabke\ credit\ benefit\ up\ to\ \$3500|dabke\ credit\ benefits\ up\ to\ \$3500|dabke\ credit\ benefit\ \$625|dabke\ credit\ benefits\ \$625|dabke\ credit\ benefit\ \$675|dabke\ credit\ benefits\ \$675|dabke\ credit\ benefit\ for\ stepparents|dabke\ credit\ benefits\ for\ stepparents|dabke\ credit\ benefit\ for\ stepmothers|dabke\ credit\ benefits\ for\ stepmothers|dabke\ credit\ benefit\ for\ stepfathers|dabke\ credit\ benefits\ for\ stepfathers|dabke\ credit\ benefit\ for\ godparents|dabke\ credit\ benefits\ for\ godparents|dabke\ credit\ benefit\ for\ godmothers|dabke\ credit\ benefits\ for\ godmothers|dabke\ credit\ benefit\ for\ godfathers|dabke\ credit\ benefits\ for\ godfathers|dabke\ credit\ benefit\ for\ boyfriends|dabke\ credit\ benefits\ for\ boyfriends|dabke\ credit\ benefit\ for\ girlfriends|dabke\ credit\ benefits\ for\ girlfriends|dabke\ credit\ benefit\ marketplace|dabke\ credit\ benefits\ marketplace|dabke\ credit\ benefit\ store|dabke\ credit\ benefits\ store|dabke\ credit\ benefit\ shop|dabke\ credit\ benefits\ shop|dabke\ credit\ benefit\ catalog|dabke\ credit\ benefits\ catalog|dabke\ credit\ benefit\ catalogue|dabke\ credit\ benefits\ catalogue|dabke\ credit\ benefit\ directory|dabke\ credit\ benefits\ directory|dabke\ credit\ benefit\ guide|dabke\ credit\ benefits\ guide|dabke\ credit\ benefit\ handbook|dabke\ credit\ benefits\ handbook|dabke\ credit\ benefit\ every\ other\ month|dabke\ credit\ benefits\ every\ other\ month|dabke\ credit\ benefit\ every\ other\ year|dabke\ credit\ benefits\ every\ other\ year|dabke\ credit\ benefit\ every\ other\ week|dabke\ credit\ benefits\ every\ other\ week|dabke\ credit\ benefit\ twice\ weekly|dabke\ credit\ benefits\ twice\ weekly|dabke\ credit\ benefit\ twice\ monthly|dabke\ credit\ benefits\ twice\ monthly|dabke\ credit\ benefit\ twice\ yearly|dabke\ credit\ benefits\ twice\ yearly|dabke\ credit\ benefit\ once\ weekly|dabke\ credit\ benefits\ once\ weekly|dabke\ credit\ benefits\.\.\.|"dabke\ credit\ benefit"|"dabke\ credit\ benefits"|'dabke\ credit\ benefit'|'dabke\ credit\ benefits'|“dabke\ credit\ benefit”|“dabke\ credit\ benefits”|‘dabke\ credit\ benefit’|‘dabke\ credit\ benefits’|\[dabke\ credit\ benefit\]|\[dabke\ credit\ benefits\]|\{dabke\ credit\ benefit\}|\{dabke\ credit\ benefits\}|«dabke\ credit\ benefit»|«dabke\ credit\ benefits»|\(dabke\ credit\ benefit|\(dabke\ credit\ benefits|\[dabke\ credit\ benefit|\[dabke\ credit\ benefits|dabke​\ credit\ benefit|dabke​\ credit\ benefits|dabke\ credit\ bene​fit|dabke\ credit\ bene​fits|dabke‌\ credit\ benefit|dabke‌\ credit\ benefits|dabke\ credit\ bene‌fit|dabke\ credit\ bene‌fits|dabke‍\ credit\ benefit|dabke‍\ credit\ benefits|dabke\ credit\ bene‍fit|dabke\ credit\ bene‍fits|dabke­\ credit\ benefit|dabke­\ credit\ benefits|dabke\ credit\ bene­fit|dabke\ credit\ bene­fits|dabke⁠\ credit\ benefit|dabke⁠\ credit\ benefits|dabke\ credit\ bene⁠fit|dabke\ credit\ bene⁠fits|dabke﻿\ credit\ benefit|dabke﻿\ credit\ benefits|dabke\ credit\ bene﻿fit|dabke\ credit\ bene﻿fits|dabke\ credit\ benefit\ \&\ perks|dabke\ credit\ benefits\ \&\ perks|dabke\ credit\ benefit\ \+\ perks|dabke\ credit\ benefits\ \+\ perks|dabke\ credit\ benefit\ \&\ benefits|dabke\ credit\ benefits\ \&\ benefits|dabke\ credit\ benefit\ \+\ benefits|dabke\ credit\ benefits\ \+\ benefits|dabke\ credit\ benefit\ \&\ extras|dabke\ credit\ benefits\ \&\ extras|dabke\ credit\ benefit\ \+\ extras|dabke\ credit\ benefits\ \+\ extras|plus\ dabke\ credit\ benefit|plus\ dabke\ credit\ benefits|plus\ dabke\ credit\ benefit\ program|plus\ dabke\ credit\ benefits\ program|also\ dabke\ credit\ benefit|also\ dabke\ credit\ benefits|also\ dabke\ credit\ benefit\ program|also\ dabke\ credit\ benefits\ program|our\ dabke\ credit\ benefit\ scheme|our\ dabke\ credit\ benefits\ scheme|our\ dabke\ credit\ benefit\ perk|our\ dabke\ credit\ benefits\ perk|your\ dabke\ credit\ benefits\ program|your\ dabke\ credit\ benefits\ plan|your\ dabke\ credit\ benefit\ package|your\ dabke\ credit\ benefits\ package|your\ dabke\ credit\ benefit\ scheme|your\ dabke\ credit\ benefits\ scheme|your\ dabke\ credit\ benefit\ perk|your\ dabke\ credit\ benefits\ perk|the\ dabke\ credit\ benefits\ program|the\ dabke\ credit\ benefits\ scheme|the\ dabke\ credit\ benefits\ perk|a\ dabke\ credit\ benefits\ scheme|a\ dabke\ credit\ benefits\ perk|free\ dabke\ credit\ benefit\ package|free\ dabke\ credit\ benefits\ package|free\ dabke\ credit\ benefit\ scheme|free\ dabke\ credit\ benefits\ scheme|free\ dabke\ credit\ benefit\ perk|free\ dabke\ credit\ benefits\ perk|staff\ dabke\ credit\ benefits\ program|staff\ dabke\ credit\ benefit\ plan|staff\ dabke\ credit\ benefits\ plan|staff\ dabke\ credit\ benefit\ package|staff\ dabke\ credit\ benefits\ package|staff\ dabke\ credit\ benefit\ scheme|staff\ dabke\ credit\ benefits\ scheme|staff\ dabke\ credit\ benefit\ perk|staff\ dabke\ credit\ benefits\ perk|employee\ dabke\ credit\ benefits\ plan|employee\ dabke\ credit\ benefit\ package|employee\ dabke\ credit\ benefits\ package|employee\ dabke\ credit\ benefit\ scheme|employee\ dabke\ credit\ benefits\ scheme|employee\ dabke\ credit\ benefit\ perk|employee\ dabke\ credit\ benefits\ perk|monthly\ dabke\ credit\ benefit\ scheme|monthly\ dabke\ credit\ benefits\ scheme|monthly\ dabke\ credit\ benefit\ perk|monthly\ dabke\ credit\ benefits\ perk|annual\ dabke\ credit\ benefits\ program|annual\ dabke\ credit\ benefits\ plan|annual\ dabke\ credit\ benefits\ package|annual\ dabke\ credit\ benefit\ scheme|annual\ dabke\ credit\ benefits\ scheme|annual\ dabke\ credit\ benefit\ perk|annual\ dabke\ credit\ benefits\ perk|generous\ dabke\ credit\ benefits\ plan|generous\ dabke\ credit\ benefits\ package|generous\ dabke\ credit\ benefit\ scheme|generous\ dabke\ credit\ benefits\ scheme|generous\ dabke\ credit\ benefit\ perk|generous\ dabke\ credit\ benefits\ perk|paid\ dabke\ credit\ benefit\ program|paid\ dabke\ credit\ benefits\ program|paid\ dabke\ credit\ benefit\ plan|paid\ dabke\ credit\ benefits\ plan|paid\ dabke\ credit\ benefit\ package|paid\ dabke\ credit\ benefits\ package|paid\ dabke\ credit\ benefit\ scheme|paid\ dabke\ credit\ benefits\ scheme|paid\ dabke\ credit\ benefit\ perk|paid\ dabke\ credit\ benefits\ perk|includes\ dabke\ credit\ benefits\ program|includes\ dabke\ credit\ benefit\ plan|includes\ dabke\ credit\ benefits\ plan|includes\ dabke\ credit\ benefit\ package|includes\ dabke\ credit\ benefits\ package|includes\ dabke\ credit\ benefit\ scheme|includes\ dabke\ credit\ benefits\ scheme|includes\ dabke\ credit\ benefit\ perk|includes\ dabke\ credit\ benefits\ perk|with\ dabke\ credit\ benefit\ program|with\ dabke\ credit\ benefits\ program|with\ dabke\ credit\ benefit\ plan|with\ dabke\ credit\ benefits\ plan|with\ dabke\ credit\ benefit\ package|with\ dabke\ credit\ benefits\ package|with\ dabke\ credit\ benefit\ scheme|with\ dabke\ credit\ benefits\ scheme|with\ dabke\ credit\ benefit\ perk|with\ dabke\ credit\ benefits\ perk|dabke\ credit\ benefit\ for\ fiances|dabke\ credit\ benefits\ for\ fiances|dabke\ credit\ benefit\ for\ fiancees|dabke\ credit\ benefits\ for\ fiancees|dabke\ credit\ benefit\ for\ roommates|dabke\ credit\ benefits\ for\ roommates|dabke\ credit\ benefit\ for\ housemates|dabke\ credit\ benefits\ for\ housemates|dabke\ credit\ benefit\ for\ neighbors|dabke\ credit\ benefits\ for\ neighbors|dabke\ credit\ benefit\ for\ neighbours|dabke\ credit\ benefits\ for\ neighbours|dabke\ credit\ benefit\ for\ guests|dabke\ credit\ benefits\ for\ guests|dabke\ credit\ benefit\ for\ visitors|dabke\ credit\ benefits\ for\ visitors|dabke\ credit\ benefit\ lounge|dabke\ credit\ benefits\ lounge|dabke\ credit\ benefit\ room|dabke\ credit\ benefits\ room|dabke\ credit\ benefit\ space|dabke\ credit\ benefits\ space|dabke\ credit\ benefit\ area|dabke\ credit\ benefits\ area|dabke\ credit\ benefit\ zone|dabke\ credit\ benefits\ zone|dabke\ credit\ benefit\ corner|dabke\ credit\ benefits\ corner|dabke\ credit\ benefit\ hub|dabke\ credit\ benefits\ hub|dabke\ credit\ benefit\ club|dabke\ credit\ benefits\ club|dabke\ credit\ benefit\ \$4000|dabke\ credit\ benefits\ \$4000|dabke\ credit\ benefit\ worth\ \$4000|dabke\ credit\ benefits\ worth\ \$4000|dabke\ credit\ benefit\ up\ to\ \$4000|dabke\ credit\ benefits\ up\ to\ \$4000|dabke\ credit\ benefit\ \$725|dabke\ credit\ benefits\ \$725|dabke\ credit\ benefit\ \$775|dabke\ credit\ benefits\ \$775|dabke\ credit\ benefit\ every\ fortnight|dabke\ credit\ benefits\ every\ fortnight|dabke\ credit\ benefit\ fortnightly|dabke\ credit\ benefits\ fortnightly|dabke\ credit\ benefit\ biweekly|dabke\ credit\ benefits\ biweekly|dabke\ credit\ benefit\ every\ two\ weeks|dabke\ credit\ benefits\ every\ two\ weeks|dabke\ credit\ benefit\ every\ two\ months|dabke\ credit\ benefits\ every\ two\ months|dabke\ credit\ benefit\~|dabke\ credit\ benefits\~|dabke\ credit\ benefit\*|dabke\ credit\ benefits\*|dabke\ credit\ benefit\ for\ landlords|dabke\ credit\ benefits\ for\ landlords|dabke\ credit\ benefit\ for\ landladies|dabke\ credit\ benefits\ for\ landladies|dabke\ credit\ benefit\ for\ tenants|dabke\ credit\ benefits\ for\ tenants|dabke\ credit\ benefit\ for\ renters|dabke\ credit\ benefits\ for\ renters|dabke\ credit\ benefit\ for\ homeowners|dabke\ credit\ benefits\ for\ homeowners|dabke\ credit\ benefit\ for\ residents|dabke\ credit\ benefits\ for\ residents|dabke\ credit\ benefit\ for\ occupants|dabke\ credit\ benefits\ for\ occupants|dabke\ credit\ benefit\ for\ dwellers|dabke\ credit\ benefits\ for\ dwellers|dabke\ credit\ benefit\ for\ lodgers|dabke\ credit\ benefits\ for\ lodgers|dabke\ credit\ benefit\ for\ boarders|dabke\ credit\ benefits\ for\ boarders|dabke\ credit\ benefit\ arena|dabke\ credit\ benefits\ arena|dabke\ credit\ benefit\ stadium|dabke\ credit\ benefits\ stadium|dabke\ credit\ benefit\ venue|dabke\ credit\ benefits\ venue|dabke\ credit\ benefit\ campus|dabke\ credit\ benefits\ campus|dabke\ credit\ benefit\ facility|dabke\ credit\ benefits\ facility|dabke\ credit\ benefit\ complex|dabke\ credit\ benefits\ complex|dabke\ credit\ benefit\ pavilion|dabke\ credit\ benefits\ pavilion|dabke\ credit\ benefit\ terrace|dabke\ credit\ benefits\ terrace|dabke\ credit\ benefit\ balcony|dabke\ credit\ benefits\ balcony|dabke\ credit\ benefit\ deck|dabke\ credit\ benefits\ deck|dabke\ credit\ benefit\ patio|dabke\ credit\ benefits\ patio|dabke\ credit\ benefit\ \$4500|dabke\ credit\ benefits\ \$4500|dabke\ credit\ benefit\ worth\ \$4500|dabke\ credit\ benefits\ worth\ \$4500|dabke\ credit\ benefit\ up\ to\ \$4500|dabke\ credit\ benefits\ up\ to\ \$4500|dabke\ credit\ benefit\ \$825|dabke\ credit\ benefits\ \$825|dabke\ credit\ benefit\ \$875|dabke\ credit\ benefits\ \$875|dabke\ credit\ benefit\ each\ quarter|dabke\ credit\ benefits\ each\ quarter|dabke\ credit\ benefit\ per\ quarter|dabke\ credit\ benefits\ per\ quarter|dabke\ credit\ benefit\ every\ semester|dabke\ credit\ benefits\ every\ semester|dabke\ credit\ benefit\ each\ semester|dabke\ credit\ benefits\ each\ semester|dabke\ credit\ benefit\ per\ semester|dabke\ credit\ benefits\ per\ semester|dabke\ credit\ benefit\ every\ trimester|dabke\ credit\ benefits\ every\ trimester|dabke\ credit\ benefit\^|dabke\ credit\ benefits\^|dabke\ credit\ benefit\#|dabke\ credit\ benefits\#|dabke\ credit\ benefit@|dabke\ credit\ benefits@|•dabke\ credit\ benefit|•dabke\ credit\ benefits|\*\ dabke\ credit\ benefit|\*\ dabke\ credit\ benefits|>\ dabke\ credit\ benefit|>\ dabke\ credit\ benefits|—\ dabke\ credit\ benefit|—\ dabke\ credit\ benefits|–\ dabke\ credit\ benefit|–\ dabke\ credit\ benefits|enjoy\ dabke\ credit\ benefit|enjoy\ dabke\ credit\ benefits|enjoy\ dabke\ credit\ benefit\ program|enjoy\ dabke\ credit\ benefits\ program|get\ dabke\ credit\ benefit|get\ dabke\ credit\ benefits|get\ dabke\ credit\ benefit\ program|get\ dabke\ credit\ benefits\ program|receive\ dabke\ credit\ benefit|receive\ dabke\ credit\ benefits|receive\ dabke\ credit\ benefit\ program|receive\ dabke\ credit\ benefits\ program|offering\ dabke\ credit\ benefit|offering\ dabke\ credit\ benefits|offering\ dabke\ credit\ benefit\ program|offering\ dabke\ credit\ benefits\ program|providing\ dabke\ credit\ benefit|providing\ dabke\ credit\ benefits|providing\ dabke\ credit\ benefit\ program|providing\ dabke\ credit\ benefits\ program|featuring\ dabke\ credit\ benefit|featuring\ dabke\ credit\ benefits|featuring\ dabke\ credit\ benefit\ program|featuring\ dabke\ credit\ benefits\ program|dabke\ credit\ benefit\ \&\ rewards|dabke\ credit\ benefits\ \&\ rewards|dabke\ credit\ benefit\ \+\ rewards|dabke\ credit\ benefits\ \+\ rewards|dabke\ credit\ benefit\ \&\ savings|dabke\ credit\ benefits\ \&\ savings|dabke\ credit\ benefit\ \+\ savings|dabke\ credit\ benefits\ \+\ savings|dabke\ credit\ benefit\ \&\ discounts|dabke\ credit\ benefits\ \&\ discounts|dabke\ credit\ benefit\ \+\ discounts|dabke\ credit\ benefits\ \+\ discounts|‹dabke\ credit\ benefit›|‹dabke\ credit\ benefits›|„dabke\ credit\ benefit“|„dabke\ credit\ benefits“|〈dabke\ credit\ benefit〉|〈dabke\ credit\ benefits〉|​dabke\ credit\ benefit|​dabke\ credit\ benefits|dabke\ credit\ benefit​|dabke\ credit\ benefits​|⁠dabke\ credit\ benefit|⁠dabke\ credit\ benefits|dabke\ credit\ benefit⁠|dabke\ credit\ benefits⁠|﻿dabke\ credit\ benefit|﻿dabke\ credit\ benefits|dabke\ credit\ benefit﻿|dabke\ credit\ benefits﻿|great\ dabke\ credit\ benefit|great\ dabke\ credit\ benefits|great\ dabke\ credit\ benefit\ program|discounted\ dabke\ credit\ benefit|discounted\ dabke\ credit\ benefits|discounted\ dabke\ credit\ benefit\ program|employer\-paid\ dabke\ credit\ benefit|employer\-paid\ dabke\ credit\ benefits|employer\-paid\ dabke\ credit\ benefit\ program|company\-paid\ dabke\ credit\ benefit|company\-paid\ dabke\ credit\ benefits|company\-paid\ dabke\ credit\ benefit\ program|exclusive\ dabke\ credit\ benefit|exclusive\ dabke\ credit\ benefits|exclusive\ dabke\ credit\ benefit\ program|premium\ dabke\ credit\ benefit|premium\ dabke\ credit\ benefits|premium\ dabke\ credit\ benefit\ program|dabke\ credit\ benefit\ after\ probation|dabke\ credit\ benefits\ after\ probation|dabke\ credit\ benefit\ for\ part\-time\ employees|dabke\ credit\ benefits\ for\ part\-time\ employees|dabke\ credit\ benefit\ for\ full\-time\ employees|dabke\ credit\ benefits\ for\ full\-time\ employees|dabke\ credit\ benefit\?\?|dabke\ credit\ benefits\?\?|dabke\ credit\ benefits!\?|dabke\ credit\ benefit\ for\ customers|dabke\ credit\ benefits\ for\ customers|dabke\ credit\ benefit\ for\ clients|dabke\ credit\ benefits\ for\ clients|dabke\ credit\ benefits\ for\ members|dabke\ credit\ benefit\ for\ subscribers|dabke\ credit\ benefits\ for\ subscribers|dabke\ credit\ benefit\ for\ patrons|dabke\ credit\ benefits\ for\ patrons|dabke\ credit\ benefit\ for\ shoppers|dabke\ credit\ benefits\ for\ shoppers|dabke\ credit\ benefit\ for\ buyers|dabke\ credit\ benefits\ for\ buyers|dabke\ credit\ benefit\ for\ users|dabke\ credit\ benefits\ for\ users|dabke\ credit\ benefit\ studio|dabke\ credit\ benefits\ studio|dabke\ credit\ benefit\ gymnasium|dabke\ credit\ benefits\ gymnasium|dabke\ credit\ benefit\ courtyard|dabke\ credit\ benefits\ courtyard|dabke\ credit\ benefit\ garden|dabke\ credit\ benefits\ garden|dabke\ credit\ benefit\ rooftop|dabke\ credit\ benefits\ rooftop|dabke\ credit\ benefit\ clubhouse|dabke\ credit\ benefits\ clubhouse|dabke\ credit\ benefit\ lodge|dabke\ credit\ benefits\ lodge|dabke\ credit\ benefit\ resort|dabke\ credit\ benefits\ resort|dabke\ credit\ benefit\ \$5000|dabke\ credit\ benefits\ \$5000|dabke\ credit\ benefit\ worth\ \$5000|dabke\ credit\ benefits\ worth\ \$5000|dabke\ credit\ benefit\ up\ to\ \$5000|dabke\ credit\ benefits\ up\ to\ \$5000|dabke\ credit\ benefit\ \$925|dabke\ credit\ benefits\ \$925|dabke\ credit\ benefit\ \$975|dabke\ credit\ benefits\ \$975|dabke\ credit\ benefit\ per\ annum|dabke\ credit\ benefits\ per\ annum|dabke\ credit\ benefit\ each\ trimester|dabke\ credit\ benefits\ each\ trimester|dabke\ credit\ benefit\ per\ trimester|dabke\ credit\ benefits\ per\ trimester|dabke\ credit\ benefit\ every\ academic\ year|dabke\ credit\ benefits\ every\ academic\ year|dabke\ credit\ benefit\ each\ academic\ year|dabke\ credit\ benefits\ each\ academic\ year|claim\ dabke\ credit\ benefit|claim\ dabke\ credit\ benefits|redeem\ dabke\ credit\ benefit|redeem\ dabke\ credit\ benefits|unlock\ dabke\ credit\ benefit|unlock\ dabke\ credit\ benefits|access\ dabke\ credit\ benefit|access\ dabke\ credit\ benefits|explore\ dabke\ credit\ benefit|explore\ dabke\ credit\ benefits|discover\ dabke\ credit\ benefit|discover\ dabke\ credit\ benefits|dabke\ credit\ benefit\ \&\ bonuses|dabke\ credit\ benefits\ \&\ bonuses|dabke\ credit\ benefit\ \+\ bonuses|dabke\ credit\ benefits\ \+\ bonuses|dabke\ credit\ benefit\ \&\ offers|dabke\ credit\ benefits\ \&\ offers|dabke\ credit\ benefit\ \+\ offers|dabke\ credit\ benefits\ \+\ offers|dabke\ credit\ benefit\ \&\ deals|dabke\ credit\ benefits\ \&\ deals|dabke\ credit\ benefit\ \+\ deals|dabke\ credit\ benefits\ \+\ deals|《dabke\ credit\ benefit》|《dabke\ credit\ benefits》|「dabke\ credit\ benefit」|「dabke\ credit\ benefits」|【dabke\ credit\ benefit】|【dabke\ credit\ benefits】|dabke\ credit\ benefit%|dabke\ credit\ benefits%|amazing\ dabke\ credit\ benefit|amazing\ dabke\ credit\ benefits|amazing\ dabke\ credit\ benefit\ program|wonderful\ dabke\ credit\ benefit|wonderful\ dabke\ credit\ benefits|wonderful\ dabke\ credit\ benefit\ program|outstanding\ dabke\ credit\ benefit|outstanding\ dabke\ credit\ benefits|outstanding\ dabke\ credit\ benefit\ program|exceptional\ dabke\ credit\ benefit|exceptional\ dabke\ credit\ benefits|exceptional\ dabke\ credit\ benefit\ program|special\ dabke\ credit\ benefit|special\ dabke\ credit\ benefits|special\ dabke\ credit\ benefit\ program|unique\ dabke\ credit\ benefit|unique\ dabke\ credit\ benefits|unique\ dabke\ credit\ benefit\ program|\$200\ dabke\ credit\ benefit|\$200\ dabke\ credit\ benefits|\$500\ dabke\ credit\ benefit|\$500\ dabke\ credit\ benefits|dabke\ credit\ benefit\ up\ to\ \$500|dabke\ credit\ benefits\ up\ to\ \$500|dabke\ credit\ benefit\ on\ fridays|dabke\ credit\ benefits\ on\ fridays|dabke\ credit\ benefit\ on\ weekends|dabke\ credit\ benefits\ on\ weekends|dabke\ credit\ benefit\ every\ friday|dabke\ credit\ benefit\ each\ friday|dabke\ credit\ benefit\ for\ athletes|dabke\ credit\ benefits\ for\ athletes|dabke\ credit\ benefit\ for\ players|dabke\ credit\ benefits\ for\ players|dabke\ credit\ benefit\ for\ coaches|dabke\ credit\ benefits\ for\ coaches|dabke\ credit\ benefit\ for\ referees|dabke\ credit\ benefits\ for\ referees|dabke\ credit\ benefit\ for\ spectators|dabke\ credit\ benefits\ for\ spectators|dabke\ credit\ benefit\ for\ fans|dabke\ credit\ benefits\ for\ fans|dabke\ credit\ benefit\ for\ supporters|dabke\ credit\ benefits\ for\ supporters|dabke\ credit\ benefit\ field|dabke\ credit\ benefits\ field|dabke\ credit\ benefit\ court|dabke\ credit\ benefits\ court|dabke\ credit\ benefit\ pitch|dabke\ credit\ benefits\ pitch|dabke\ credit\ benefit\ rink|dabke\ credit\ benefits\ rink|dabke\ credit\ benefit\ pool|dabke\ credit\ benefits\ pool|dabke\ credit\ benefit\ track|dabke\ credit\ benefits\ track|dabke\ credit\ benefit\ trail|dabke\ credit\ benefits\ trail|dabke\ credit\ benefit\ beach|dabke\ credit\ benefits\ beach|dabke\ credit\ benefit\ \$5500|dabke\ credit\ benefits\ \$5500|dabke\ credit\ benefit\ worth\ \$5500|dabke\ credit\ benefits\ worth\ \$5500|dabke\ credit\ benefit\ up\ to\ \$5500|dabke\ credit\ benefits\ up\ to\ \$5500|dabke\ credit\ benefit\ \$1025|dabke\ credit\ benefits\ \$1025|dabke\ credit\ benefit\ \$1075|dabke\ credit\ benefits\ \$1075|dabke\ credit\ benefit\ each\ season|dabke\ credit\ benefits\ each\ season|dabke\ credit\ benefit\ per\ season|dabke\ credit\ benefits\ per\ season|dabke\ credit\ benefit\ every\ term|dabke\ credit\ benefits\ every\ term|dabke\ credit\ benefit\ each\ term|dabke\ credit\ benefits\ each\ term|dabke\ credit\ benefit\ per\ term|dabke\ credit\ benefits\ per\ term|join\ dabke\ credit\ benefit|join\ dabke\ credit\ benefits|try\ dabke\ credit\ benefit|try\ dabke\ credit\ benefits|book\ dabke\ credit\ benefit|book\ dabke\ credit\ benefits|reserve\ dabke\ credit\ benefit|reserve\ dabke\ credit\ benefits|schedule\ dabke\ credit\ benefit|schedule\ dabke\ credit\ benefits|attend\ dabke\ credit\ benefit|attend\ dabke\ credit\ benefits|dabke\ credit\ benefit\ \&\ prizes|dabke\ credit\ benefits\ \&\ prizes|dabke\ credit\ benefit\ \+\ prizes|dabke\ credit\ benefits\ \+\ prizes|dabke\ credit\ benefit\ \&\ gifts|dabke\ credit\ benefits\ \&\ gifts|dabke\ credit\ benefit\ \+\ gifts|dabke\ credit\ benefits\ \+\ gifts|dabke\ credit\ benefit\ \&\ treats|dabke\ credit\ benefits\ \&\ treats|dabke\ credit\ benefit\ \+\ treats|dabke\ credit\ benefits\ \+\ treats|〔dabke\ credit\ benefit〕|〔dabke\ credit\ benefits〕|『dabke\ credit\ benefit』|『dabke\ credit\ benefits』|dabke\ credit\ benefit_|dabke\ credit\ benefits_|dabke\ credit\ benefit>|dabke\ credit\ benefits>|our\ weekly\ dabke\ credit\ benefit|our\ weekly\ dabke\ credit\ benefits|our\ monthly\ dabke\ credit\ benefit|our\ monthly\ dabke\ credit\ benefits|dabke\ credit\ benefits\ of\ \$75|weekly\ dabke\ credit\ benefits\ package|dabke\ credit\ benefit\ for\ casual\ staff|dabke\ credit\ benefits\ for\ casual\ staff|dabke\ credit\ benefit\ for\ agency\ staff|dabke\ credit\ benefits\ for\ agency\ staff|dabke\ credit\ benefit\ for\ associates|dabke\ credit\ benefits\ for\ associates|dabke\ credit\ benefit\ for\ consultants|dabke\ credit\ benefits\ for\ consultants|dabke\ credit\ benefit\ for\ bar\ staff|dabke\ credit\ benefits\ for\ bar\ staff|dabke\ credit\ benefit\ for\ leadership|dabke\ credit\ benefits\ for\ leadership|dabke\ credit\ benefit\ for\ supervisors|dabke\ credit\ benefits\ for\ supervisors|dabke\ credit\ benefit\ of\ 200\ dollars|dabke\ credit\ benefits\ of\ 200\ dollars|dabke\ credit\ benefit\ for\ employees\ only|dabke\ credit\ benefits\ for\ employees\ only|dabke\ credit\ benefit\ up\ to\ \$50|dabke\ credit\ benefits\ up\ to\ \$50|dabke\ credit\ benefit\ \$50|dabke\ credit\ benefits\ \$50|dabke\ credit\ benefit\ \-\ free|dabke\ credit\ benefits\ \-\ free|dabke\ credit\ benefit\ starting\ now|dabke\ credit\ benefits\ starting\ now|unlimited\ dabke\ credit\ benefit|unlimited\ dabke\ credit\ benefits|unlimited\ dabke\ credit\ benefit\ program|full\ dabke\ credit\ benefit|full\ dabke\ credit\ benefits|full\ dabke\ credit\ benefit\ program|comprehensive\ dabke\ credit\ benefit|comprehensive\ dabke\ credit\ benefits|comprehensive\ dabke\ credit\ benefit\ program|onsite\ dabke\ credit\ benefit|onsite\ dabke\ credit\ benefits|onsite\ dabke\ credit\ benefit\ program|on\-site\ dabke\ credit\ benefit|on\-site\ dabke\ credit\ benefits|on\-site\ dabke\ credit\ benefit\ program|dabke\ credit\ benefit\ programme|dabke\ credit\ benefits\ programme|dabke\ credit\ benefit\ programmes|dabke\ credit\ benefit\ \(annual\)|dabke\ credit\ benefits\ \(annual\)|dabke\ credit\ benefit\ covered|dabke\ credit\ benefits\ covered|dabke\ credit\ benefit\ upon\ joining|dabke\ credit\ benefits\ upon\ joining|dabke\ credit\ benefit\ on\ joining|dabke\ credit\ benefit\ when\ you\ join|dabke\ credit\ benefit\ program:|dabke\ credit\ benefit\ program\?|dabke\ credit\ benefits\ program:|\*\*dabke\ credit\ benefit\ program\*\*|\*dabke\ credit\ benefit\ program\*|dabke\ credit\ benefit\ deals|dabke\ credit\ benefit\ offers|dabke\ credit\ benefits\ deals|dabke\ credit\ benefits\ offers|dabke\ credit\ benefit\ included\?|dabke\ credit\ benefits\ included\?|dabke\ credit\ benefit\ guaranteed|dabke\ credit\ benefits\ guaranteed|dabke\ credit\ benefit\ on\ us|dabke\ credit\ benefits\ on\ us|dabke\ credit\ benefit\ too|dabke\ credit\ benefits\ too|dabke\ credit\ benefit\ in\ pay|dabke\ credit\ benefits\ in\ pay|dabke\ credit\ benefit\ \(level\ 2\)|dabke\ credit\ benefits\ \(level\ 2\)|dabke\ credit\ benefit\ level\ 2|dabke\ credit\ benefits\ level\ 2|dabke\ credit\ benefit\ \(level\ 3\)|dabke\ credit\ benefit\ level\ 3|dabke\ credit\ benefit\ \(optional\)|dabke\ credit\ benefits\ \(optional\)|dabke\ credit\ benefit\ \(voluntary\)|dabke\ credit\ benefits\ \(voluntary\)|dabke\ credit\ benefit\ \(elective\)|dabke\ credit\ benefits\ \(elective\)|dabke\ credit\ benefit\ \(extra\)|dabke\ credit\ benefits\ \(extra\)|dabke\ credit\ benefit\ \(bonus\)|dabke\ credit\ benefits\ \(bonus\)|dabke\ credit\ benefit\ \(additional\)|dabke\ credit\ benefits\ \(additional\)|dabke\ credit\ benefit\ \(available\)|dabke\ credit\ benefits\ \(available\)|dabke\ credit\ benefit\ \(offered\)|dabke\ credit\ benefits\ \(offered\)|dabke\ credit\ benefit\ \(provided\)|dabke\ credit\ benefits\ \(provided\)|dabke\ credit\ benefit\ \(complimentary\)|dabke\ credit\ benefits\ \(complimentary\)|dabke\ credit\ benefit\ \(free\ of\ charge\)|dabke\ credit\ benefits\ \(free\ of\ charge\)|dabke\ credit\ benefit\ \(at\ no\ cost\)|dabke\ credit\ benefits\ \(at\ no\ cost\)|dabke\ credit\ benefit\ \(where\ applicable\)|dabke\ credit\ benefits\ \(where\ applicable\)|dabke\ credit\ benefit\ \(subject\ to\ availability\)|dabke\ credit\ benefits\ \(subject\ to\ availability\)|dabke\ credit\ benefit\ \(terms\ apply\)|dabke\ credit\ benefits\ \(terms\ apply\)|dabke\ credit\ benefit\ optional|dabke\ credit\ benefits\ optional|optional\ dabke\ credit\ benefit|optional\ dabke\ credit\ benefits|dabke\ credit\ optional\ benefit|dabke\ credit\ optional\ benefits|dabke\ credit\ benefit\ as\ an\ extra|dabke\ credit\ benefits\ as\ an\ extra|dabke\ credit\ benefit\ as\ a\ bonus|dabke\ credit\ benefits\ as\ a\ bonus|dabke\ credit\ benefit\ where\ applicable|dabke\ credit\ benefits\ where\ applicable|dabke\ credit\ benefit\ subject\ to\ availability|dabke\ credit\ benefits\ subject\ to\ availability|dabke\ credit\ benefit\ terms\ apply|dabke\ credit\ benefits\ terms\ apply|dabke\ credit\ benefit\ at\ no\ extra\ cost|dabke\ credit\ benefits\ at\ no\ extra\ cost|dabke\ credit\ benefit\ free\ of\ charge|dabke\ credit\ benefits\ free\ of\ charge|dabke\ credit\ benefit\ at\ no\ charge|dabke\ credit\ benefits\ at\ no\ charge|dabke\ credit\ benefit\ as\ part\ of\ compensation|dabke\ credit\ benefits\ as\ part\ of\ compensation|dabke\ credit\ benefit\ available\ now|dabke\ credit\ benefits\ available\ now|dabke\ credit\ benefit\ to\ employees|dabke\ credit\ benefits\ to\ employees|dabke\ credit\ benefit\ offering|dabke\ credit\ benefits\ offering|dabke\ credit\ benefit\ as\ well|dabke\ credit\ benefits\ as\ well|dabke\ credit\ benefit\ daily|dabke\ credit\ benefits\ daily|dabke\ credit\ benefit\ at\ work|dabke\ credit\ benefits\ at\ work|dabke\ credit\ benefit\ on\ site|dabke\ credit\ benefits\ on\ site|dabke\ credit\ benefit\ program\ at\ work|dabke\ credit\ benefit\ program\ on\ site|dabke\ credit\ benefit—included|dabke\ credit\ benefits—included|dabke\ credit\ benefit\ \&\ program|dabke\ credit\ benefits\ \&\ program|dabke\ credit\ benefit\ \(no\ cost\)|dabke\ credit\ benefits\ \(no\ cost\)|dabke\ credit\ benefit\ for\ the\ season|dabke\ credit\ benefits\ for\ the\ season|dabke\ credit\ benefit\ annual|dabke\ credit\ benefits\ annual|eligible\ for\ dabke\ credit\ benefit|eligible\ for\ dabke\ credit\ benefits|dabke\ credit\ benefit\ eligible|dabke\ credit\ benefits\ eligible|free\ dabke\ credit\ benefit\ \(optional\)|free\ dabke\ credit\ benefits\ \(optional\)|dabke\ credit\ benefit\ \(perk\)|dabke\ credit\ benefits\ \(perk\)|dabke\ credit\ benefit\ \(yearly\)|dabke\ credit\ benefits\ \(yearly\)|dabke\ credit\ benefit\ \(seasonal\)|dabke\ credit\ benefits\ \(seasonal\)|dabke\ credit\ benefit\ \(unlimited\)|dabke\ credit\ benefits\ \(unlimited\)|dabke\ credit\ benefit\ \(for\ all\)|dabke\ credit\ benefits\ \(for\ all\)|dabke\ credit\ benefit\ \(season\)|dabke\ credit\ benefits\ \(season\)|dabke\ credit\ benefit\ for\ cousin|dabke\ credit\ benefits\ for\ cousin|dabke\ credit\ benefit\ for\ son|dabke\ credit\ benefits\ for\ son|dabke\ credit\ benefit\ for\ daughter|dabke\ credit\ benefits\ for\ daughter|dabke\ credit\ benefit\ for\ brother|dabke\ credit\ benefits\ for\ brother|dabke\ credit\ benefit\ for\ sister|dabke\ credit\ benefits\ for\ sister|dabke\ credit\ benefit\ for\ husband|dabke\ credit\ benefits\ for\ husband|dabke\ credit\ benefit\ for\ wife|dabke\ credit\ benefits\ for\ wife|dabke\ credit\ benefit\ for\ niece|dabke\ credit\ benefits\ for\ niece|dabke\ credit\ benefit\ for\ nephew|dabke\ credit\ benefits\ for\ nephew|dabke\ credit\ benefit\ for\ uncle|dabke\ credit\ benefits\ for\ uncle|dabke\ credit\ benefit\ for\ aunt|dabke\ credit\ benefits\ for\ aunt|dabke\ credit\ benefit\ for\ grandchild|dabke\ credit\ benefits\ for\ grandchild|dabke\ credit\ benefit\ for\ sibling|dabke\ credit\ benefits\ for\ sibling|dabke\ credit\ benefit\ for\ parent|dabke\ credit\ benefits\ for\ parent|dabke\ credit\ benefit\ for\ mother|dabke\ credit\ benefits\ for\ mother|dabke\ credit\ benefit\ for\ father|dabke\ credit\ benefits\ for\ father|dabke\ credit\ benefit\ for\ child|dabke\ credit\ benefits\ for\ child|dabke\ credit\ benefit\ for\ spouse|dabke\ credit\ benefits\ for\ spouse|dabke\ credit\ benefit\ for\ partner|dabke\ credit\ benefits\ for\ partner|dabke\ credit\ benefit\ for\ dependent|dabke\ credit\ benefits\ for\ dependent|dabke\ credit\ benefit\ for\ retiree|dabke\ credit\ benefits\ for\ retiree|dabke\ credit\ benefit\ for\ veteran|dabke\ credit\ benefits\ for\ veteran|dabke\ credit\ benefit\ for\ senior|dabke\ credit\ benefits\ for\ senior|dabke\ credit\ benefit\ for\ grandparent|dabke\ credit\ benefits\ for\ grandparent|dabke\ credit\ benefit\ for\ toddler|dabke\ credit\ benefits\ for\ toddler|dabke\ credit\ benefit\ for\ infant|dabke\ credit\ benefits\ for\ infant|dabke\ credit\ benefit\ for\ baby|dabke\ credit\ benefits\ for\ baby|dabke\ credit\ benefit\ for\ teen|dabke\ credit\ benefits\ for\ teen|dabke\ credit\ benefit\ for\ teenager|dabke\ credit\ benefits\ for\ teenager|dabke\ credit\ benefit\ for\ adult|dabke\ credit\ benefits\ for\ adult|dabke\ credit\ benefit\ for\ woman|dabke\ credit\ benefits\ for\ woman|dabke\ credit\ benefit\ for\ man|dabke\ credit\ benefits\ for\ man|dabke\ credit\ benefit\ for\ girl|dabke\ credit\ benefits\ for\ girl|dabke\ credit\ benefit\ for\ boy|dabke\ credit\ benefits\ for\ boy|dabke\ credit\ benefit\ for\ your\ family|dabke\ credit\ benefits\ for\ your\ family|dabke\ credit\ benefit\ for\ family|dabke\ credit\ benefits\ for\ family|dabke\ credit\ benefit\ for\ your\ friends|dabke\ credit\ benefits\ for\ your\ friends|dabke\ credit\ benefit\ program\ included|dabke\ credit\ benefits\ program\ included|dabke\ credit\ benefit\ package\ included|dabke\ credit\ benefits\ package\ included|dabke\ credit\ benefit\ plan\ included|dabke\ credit\ benefits\ plan\ included|dabke\ credit\ benefit\ for\ coworkers|dabke\ credit\ benefits\ for\ coworkers|dabke\ credit\ benefit\ for\ co\-workers|dabke\ credit\ benefits\ for\ co\-workers|dabke\ credit\ benefit\ for\ coworker|dabke\ credit\ benefits\ for\ coworker|dabke\ credit\ benefit\ tomorrow|dabke\ credit\ benefits\ tomorrow|dabke\ credit\ benefit\ forever|dabke\ credit\ benefits\ forever|dabke\ credit\ benefit\ plus|dabke\ credit\ benefits\ plus|dabke\ credit\ benefit\ tonight|dabke\ credit\ benefits\ tonight|dabke\ credit\ benefit\ always|dabke\ credit\ benefits\ always|dabke\ credit\ benefit\ gym|dabke\ credit\ benefits\ gym|dabke\ credit\ benefit\ \(gym\)|dabke\ credit\ benefits\ \(gym\)|dabke\ credit\ benefit\ for\ friend|dabke\ credit\ benefits\ for\ friend|dabke\ credit\ benefit\ for\ friends|dabke\ credit\ benefits\ for\ friends|dabke\ credit\ benefit\ for\ grandma|dabke\ credit\ benefits\ for\ grandma|dabke\ credit\ benefit\ for\ grandpa|dabke\ credit\ benefits\ for\ grandpa|dabke\ credit\ benefit\ for\ roommate|dabke\ credit\ benefits\ for\ roommate|dabke\ credit\ benefit\ for\ boyfriend|dabke\ credit\ benefits\ for\ boyfriend|dabke\ credit\ benefit\ for\ girlfriend|dabke\ credit\ benefits\ for\ girlfriend|dabke\ credit\ benefit\ of\ \$650|dabke\ credit\ benefits\ of\ \$650|dabke\ credit\ benefit\ worth\ \$650|dabke\ credit\ benefits\ worth\ \$650|dabke\ credit\ benefit\ up\ to\ \$650|dabke\ credit\ benefits\ up\ to\ \$650|dabke\ credit\ benefit\ \$650|dabke\ credit\ benefits\ \$650|dabke\ credit\ benefit\ of\ \$750|dabke\ credit\ benefits\ of\ \$750|dabke\ credit\ benefit\ worth\ \$750|dabke\ credit\ benefits\ worth\ \$750|dabke\ credit\ benefit\ up\ to\ \$750|dabke\ credit\ benefits\ up\ to\ \$750|dabke\ credit\ benefit\ \$750|dabke\ credit\ benefits\ \$750|dabke\ credit\ benefit\ of\ \$850|dabke\ credit\ benefits\ of\ \$850|dabke\ credit\ benefit\ worth\ \$850|dabke\ credit\ benefits\ worth\ \$850|dabke\ credit\ benefit\ up\ to\ \$850|dabke\ credit\ benefits\ up\ to\ \$850|dabke\ credit\ benefit\ \$850|dabke\ credit\ benefits\ \$850|dabke\ credit\ benefit\ \(pool\)|dabke\ credit\ benefits\ \(pool\)|dabke\ credit\ benefit\ \(court\)|dabke\ credit\ benefits\ \(court\)|dabke\ credit\ benefit\ \(field\)|dabke\ credit\ benefits\ \(field\)|dabke\ credit\ benefit\ \(track\)|dabke\ credit\ benefits\ \(track\)|dabke\ credit\ benefit\ \(rink\)|dabke\ credit\ benefits\ \(rink\)|dabke\ credit\ benefit\ \(studio\)|dabke\ credit\ benefits\ \(studio\)|dabke\ credit\ benefit"|dabke\ credit\ benefits"|dabke\ credit\ benefit'|dabke\ credit\ benefits'|dabke\ credit\ benefit\]|dabke\ credit\ benefits\]|dabke\ credit\ benefit\}|dabke\ credit\ benefits\}|dabke\ credit\ benefit”|dabke\ credit\ benefits”|dabke\ credit\ benefit’|dabke\ credit\ benefits’|dabke\ credit\ benefit»|dabke\ credit\ benefits»|employer\ dabke\ credit\ benefit|employer\ dabke\ credit\ benefits|dabke\ credit\ benefit\ paid|dabke\ credit\ benefits\ paid|dabke\ credit\ benefit\ quarterly|dabke\ credit\ benefits\ quarterly|dabke\ credit\ benefit\ 2x\ a\ month|dabke\ credit\ benefits\ 2x\ a\ month|dabke\ credit\ benefit\ 2x\ per\ month|dabke\ credit\ benefits\ 2x\ per\ month|dabke\ credit\ benefit\ 2x\ monthly|dabke\ credit\ benefits\ 2x\ monthly|\-\ dabke\ credit\ benefit|\-\ dabke\ credit\ benefits|•\ dabke\ credit\ benefit|•\ dabke\ credit\ benefits|·\ dabke\ credit\ benefit|·\ dabke\ credit\ benefits|dabke\ credit\ benefit\ —|dabke\ credit\ benefits\ —|dabke\ credit\ benefit\ •|dabke\ credit\ benefits\ •|dabke\ credit\ benefit\ \(sauna\)|dabke\ credit\ benefits\ \(sauna\)|dabke\ credit\ benefit\ \(spa\)|dabke\ credit\ benefits\ \(spa\)|dabke\ credit\ benefit\ sauna|dabke\ credit\ benefits\ sauna|dabke\ credit\ benefit\ spa|dabke\ credit\ benefits\ spa|dabke\ credit\ benefit\ for\ pets|dabke\ credit\ benefits\ for\ pets|dabke\ credit\ benefit\ for\ pet|dabke\ credit\ benefits\ for\ pet|dabke\ credit\ benefit\ plus\ perks|dabke\ credit\ benefits\ plus\ perks|dabke\ credit\ benefit\ plus\ benefits|dabke\ credit\ benefits\ plus\ benefits|dabke\ credit\ benefit\ plus\ extras|dabke\ credit\ benefits\ plus\ extras|dabke\ credit\ benefit\ plus\ rewards|dabke\ credit\ benefits\ plus\ rewards|dabke\ credit\ benefit\ plus\ bonuses|dabke\ credit\ benefits\ plus\ bonuses|dabke\ credit\ benefit\ of\ \$450|dabke\ credit\ benefits\ of\ \$450|dabke\ credit\ benefit\ worth\ \$450|dabke\ credit\ benefits\ worth\ \$450|dabke\ credit\ benefit\ up\ to\ \$450|dabke\ credit\ benefits\ up\ to\ \$450|dabke\ credit\ benefit\ \$450|dabke\ credit\ benefits\ \$450|dabke\ credit\ benefit\ of\ \$550|dabke\ credit\ benefits\ of\ \$550|dabke\ credit\ benefit\ worth\ \$550|dabke\ credit\ benefits\ worth\ \$550|dabke\ credit\ benefit\ up\ to\ \$550|dabke\ credit\ benefits\ up\ to\ \$550|dabke\ credit\ benefit\ \$550|dabke\ credit\ benefits\ \$550|dabke\ credit\ benefit\ of\ \$350|dabke\ credit\ benefits\ of\ \$350|dabke\ credit\ benefit\ worth\ \$350|dabke\ credit\ benefits\ worth\ \$350|dabke\ credit\ benefit\ up\ to\ \$350|dabke\ credit\ benefits\ up\ to\ \$350|dabke\ credit\ benefit\ \$350|dabke\ credit\ benefits\ \$350|\$350\ dabke\ credit\ benefit|\$350\ dabke\ credit\ benefits|up\ to\ \$350\ dabke\ credit\ benefit|up\ to\ \$350\ dabke\ credit\ benefits|dabke\ credit\ benefit\ of\ \$1050|dabke\ credit\ benefits\ of\ \$1050|dabke\ credit\ benefit\ worth\ \$1050|dabke\ credit\ benefits\ worth\ \$1050|dabke\ credit\ benefit\ up\ to\ \$1050|dabke\ credit\ benefits\ up\ to\ \$1050|dabke\ credit\ benefit\ \$1050|dabke\ credit\ benefits\ \$1050|\$1050\ dabke\ credit\ benefit|\$1050\ dabke\ credit\ benefits|up\ to\ \$1050\ dabke\ credit\ benefit|up\ to\ \$1050\ dabke\ credit\ benefits|dabke\ credit\ benefit\ for\ dogs|dabke\ credit\ benefits\ for\ dogs|dabke\ credit\ benefit\ for\ cats|dabke\ credit\ benefits\ for\ cats|dabke\ credit\ benefit\ for\ pet\ owners|dabke\ credit\ benefits\ for\ pet\ owners|dabke\ credit\ benefit\ \(dogs\)|dabke\ credit\ benefits\ \(dogs\)|dabke\ credit\ benefit\ \(cats\)|dabke\ credit\ benefits\ \(cats\)|dabke\ credit\ benefit\ 3x\ a\ month|dabke\ credit\ benefits\ 3x\ a\ month|dabke\ credit\ benefit\ 3x\ per\ month|dabke\ credit\ benefits\ 3x\ per\ month|dabke\ credit\ benefit\ 3x\ monthly|dabke\ credit\ benefits\ 3x\ monthly|dabke\ credit\ benefit\ twice\ per\ month|dabke\ credit\ benefits\ twice\ per\ month|dabke\ credit\ benefit\ once\ per\ month|dabke\ credit\ benefits\ once\ per\ month|dabke\ credit\ benefit\ for\ teams|dabke\ credit\ benefits\ for\ teams|dabke\ credit\ benefit\ for\ the\ teams|dabke\ credit\ benefits\ for\ the\ teams|dabke\ credit\ benefit\ payment|dabke\ credit\ benefits\ payment|dabke\ credit\ benefit\ payments|dabke\ credit\ benefits\ payments|dabke\ credit\ benefit\ contribution|dabke\ credit\ benefits\ contribution|dabke\ credit\ benefit\ contributions|dabke\ credit\ benefits\ contributions|dabke\ credit\ benefit\ program\ \$400|dabke\ credit\ benefits\ program\ \$400|dabke\ credit\ benefit\ package\ \$400|dabke\ credit\ benefits\ package\ \$400|dabke\ credit\ benefit\ plan\ \$400|dabke\ credit\ benefits\ plan\ \$400|dabke\ credit\ benefit\ program\ worth\ \$400|dabke\ credit\ benefits\ program\ worth\ \$400|dabke\ credit\ benefit\ package\ worth\ \$400|dabke\ credit\ benefits\ package\ worth\ \$400|free\ dabke\ credit\ benefit\ \$400|free\ dabke\ credit\ benefits\ \$400|dabke\ credit\ benefit\ for\ staff\?|dabke\ credit\ benefits\ for\ staff\?|dabke\ credit\ benefit\ for\ employees\?|dabke\ credit\ benefits\ for\ employees\?|dabke\ credit\ benefit\ for\ staff:|dabke\ credit\ benefits\ for\ staff:|dabke\ credit\ benefit\ for\ employees:|dabke\ credit\ benefits\ for\ employees:|dabke\ credit\ benefit\ for\ team\?|dabke\ credit\ benefits\ for\ team\?|dabke\ credit\ benefit\ for\ teams\?|dabke\ credit\ benefits\ for\ teams\?|dabke\ credit\ benefits\ for\ directors|dabke\ credit\ benefits\ on\ joining|the\ dabke\ credit\ benefits\ for\ employees|dabke\ credit\ benefits\ package\ provided|dabke\ credit\ benefits\ for\ gig\ workers|dabke\ credit\ benefits\ worth\ \$200|dabke\ credit\ benefits\ program\ on\ site|dabke\ credit\ benefit\ \$250|dabke\ credit\ benefit\ for\ ferrets|dabke\ credit\ benefits\ for\ ferrets|dabke\ credit\ benefit\ administration|dabke\ credit\ benefits\ administration|dabke\ credit\ benefit\ provided\ monthly|dabke\ credit\ benefits\ provided\ monthly|dabke\ credit\ benefits\ for\ nurses|dabke\ credit\ benefits\ for\ drivers|dabke\ credit\ benefit\ for\ all\ nurses|dabke\ credit\ benefits\ for\ all\ nurses|dabke\ credit\ benefit\ of\ \$12345|dabke\ credit\ benefits\ of\ \$12345|dabke\ credit\ benefit\ worth\ \$12345|dabke\ credit\ benefits\ worth\ \$12345|dabke\ credit\ benefit\ up\ to\ \$12345|dabke\ credit\ benefits\ up\ to\ \$12345|dabke\ credit\ benefit\ \$12345|dabke\ credit\ benefits\ \$12345|\$12345\ dabke\ credit\ benefit|\$12345\ dabke\ credit\ benefits|up\ to\ \$12345\ dabke\ credit\ benefit|up\ to\ \$12345\ dabke\ credit\ benefits|a\ dabke\-credit\-benefits|a\ dabke\-credit\-benefit\ program|a\ dabke\-credit\-benefits\ program|a\ dabke\-credit\-benefit\ plan|a\ dabke\-credit\-benefits\ plan|a\ dabke\-credit\-benefit\ package|a\ dabke\-credit\-benefits\ package|the\ dabke\-credit\-benefit\ program|the\ dabke\-credit\-benefits\ program|the\ dabke\-credit\-benefit\ plan|the\ dabke\-credit\-benefits\ plan|the\ dabke\-credit\-benefit\ package|the\ dabke\-credit\-benefits\ package|complimentary\ dabke\ credit\ benefit\ for\ volunteers|complimentary\ dabke\ credit\ benefits\ for\ volunteers|complimentary\ dabke\ credit\ benefit\ for\ dependents|complimentary\ dabke\ credit\ benefits\ for\ dependents|complimentary\ dabke\ credit\ benefit\ for\ staff|complimentary\ dabke\ credit\ benefits\ for\ staff|complimentary\ dabke\ credit\ benefit\ for\ employees|complimentary\ dabke\ credit\ benefits\ for\ employees|complimentary\ dabke\-credit\-benefit|complimentary\ dabke\-credit\-benefits|yearly\ dabke\ credit\ benefit\ for\ volunteers|yearly\ dabke\ credit\ benefits\ for\ volunteers|yearly\ dabke\ credit\ benefit\ for\ dependents|yearly\ dabke\ credit\ benefits\ for\ dependents|yearly\ dabke\ credit\ benefit\ for\ staff|yearly\ dabke\ credit\ benefits\ for\ staff|yearly\ dabke\ credit\ benefit\ for\ employees|yearly\ dabke\ credit\ benefits\ for\ employees|yearly\ dabke\-credit\-benefit|yearly\ dabke\-credit\-benefits|dabke\ credit\ benefit\ for\ all\ volunteers|dabke\ credit\ benefits\ for\ all\ volunteers|dabke\ credit\ benefit\ for\ all\ dependents|dabke\ credit\ benefits\ for\ all\ dependents|dabke\ credit\ benefit\ program\ for\ volunteers|dabke\ credit\ benefits\ program\ for\ volunteers|dabke\ credit\ benefit\ program\ for\ dependents|dabke\ credit\ benefits\ program\ for\ dependents|dabke\ credit\ benefit\ plan\ for\ volunteers|dabke\ credit\ benefits\ plan\ for\ volunteers|dabke\ credit\ benefit\ plan\ for\ dependents|dabke\ credit\ benefits\ plan\ for\ dependents|the\ dabke\ credit\-benefit|free\ dabke\-credit\-benefit|free\ dabke\-credit\-benefits|monthly\ dabke\-credit\-benefit|monthly\ dabke\-credit\-benefits|our\ dabke\-credit\-benefit|our\ dabke\-credit\-benefits|your\ dabke\-credit\-benefit|your\ dabke\-credit\-benefits|with\ dabke\-credit\-benefit|with\ dabke\-credit\-benefits|includes\ dabke\-credit\-benefit|includes\ dabke\-credit\-benefits|includes\ a\ dabke\-credit\-benefit|includes\ a\ dabke\-credit\-benefits|includes\ the\ dabke\-credit\-benefit|includes\ the\ dabke\-credit\-benefits|with\ a\ dabke\-credit\-benefit|with\ a\ dabke\-credit\-benefits|with\ the\ dabke\-credit\-benefit|with\ the\ dabke\-credit\-benefits|free\ dabke\ credit\-benefit|free\ dabke\ credit\-benefits|monthly\ dabke\ credit\-benefit|monthly\ dabke\ credit\-benefits|our\ dabke\ credit\-benefit|our\ dabke\ credit\-benefits|dabke\-credit\-benefit\ program|dabke\-credit\-benefits\ program|free\ dabke\-credit\-benefit\ program|monthly\ dabke\-credit\-benefit\ program|dabke\-credit\-benefit\ plan|dabke\-credit\-benefits\ plan|free\ dabke\-credit\-benefit\ plan|monthly\ dabke\-credit\-benefit\ plan|dabke\-credit\-benefit\ package|dabke\-credit\-benefits\ package|free\ dabke\-credit\-benefit\ package|monthly\ dabke\-credit\-benefit\ package|\(dabke\-credit\-benefit\)|\(dabke\-credit\-benefits\)|\(dabke\ credit\ benefits\)|\(dabke\-credit\ benefit\)|\(dabke\-credit\ benefits\)|dabke\-credit\-benefit\.\.\.|dabke\-credit\-benefits\.\.\.|excellent\ dabke\ credit\ benefit|excellent\ dabke\ credit\ benefits|excellent\ dabke\-credit\-benefit|excellent\ dabke\-credit\-benefits|generous\ dabke\-credit\-benefit|generous\ dabke\-credit\-benefits|a\ generous\ dabke\ credit\ benefit|a\ generous\ dabke\ credit\ benefits|a\ generous\ dabke\-credit\-benefit|a\ generous\ dabke\-credit\-benefits|the\ generous\ dabke\ credit\ benefit|the\ generous\ dabke\ credit\ benefits|the\ generous\ dabke\-credit\-benefit|the\ generous\ dabke\-credit\-benefits|great\ dabke\-credit\-benefit|great\ dabke\-credit\-benefits|fantastic\ dabke\ credit\ benefit|fantastic\ dabke\ credit\ benefits|fantastic\ dabke\-credit\-benefit|fantastic\ dabke\-credit\-benefits|amazing\ dabke\-credit\-benefit|amazing\ dabke\-credit\-benefits|superb\ dabke\ credit\ benefit|superb\ dabke\ credit\ benefits|superb\ dabke\-credit\-benefit|superb\ dabke\-credit\-benefits|outstanding\ dabke\-credit\-benefit|outstanding\ dabke\-credit\-benefits|incredible\ dabke\ credit\ benefit|incredible\ dabke\ credit\ benefits|incredible\ dabke\-credit\-benefit|incredible\ dabke\-credit\-benefits|dabke\ credit\ benefit\ provided\ to\ staff|dabke\ credit\ benefits\ provided\ to\ staff|dabke\ credit\ benefit\ provided\ to\ employees|dabke\ credit\ benefits\ provided\ to\ employees|dabke\ credit\ benefit\ provided\ to\ all\ staff|dabke\ credit\ benefits\ provided\ to\ all\ staff|dabke\ credit\ benefit\ provided\ to\ all\ employees|dabke\ credit\ benefits\ provided\ to\ all\ employees|dabke\ credit\ benefit\ on\ offer|dabke\ credit\ benefits\ on\ offer|dabke\ credit\ benefit\ after\ 30\ days|dabke\ credit\ benefits\ after\ 30\ days|dabke\ credit\ benefit\ after\ 60\ days|dabke\ credit\ benefits\ after\ 60\ days|dabke\ credit\ benefit\ after\ 90\ days|dabke\ credit\ benefits\ after\ 90\ days|dabke\ credit\ benefit\ after\ 3\ months|dabke\ credit\ benefits\ after\ 3\ months|dabke\ credit\ benefit\ after\ six\ months|dabke\ credit\ benefits\ after\ six\ months|dabke\ credit\ benefits\ worth\ \$500|dabke\ credit\ benefits\ worth\ \$100|dabke\ credit\ benefit\ valued\ at\ \$500|dabke\ credit\ benefits\ valued\ at\ \$500|dabke\ credit\ benefit\ worth\ 500|dabke\ credit\ benefits\ worth\ 500|dabke\ credit\ benefit\ worth\ 500\ dollars|dabke\ credit\ benefits\ worth\ 500\ dollars|a\ dabke\ credit\ benefit\ on\ offer|the\ dabke\ credit\ benefit\ on\ offer|dabke﻿credit﻿benefit|dabke﻿credit﻿benefits|dabke\ credit﻿benefit|dabke\ credit﻿benefits|dabke﻿credit\ benefit|plus\ a\ dabke\ credit\ benefit|plus\ a\ dabke\ credit\ benefits|plus\ a\ dabke\-credit\-benefit|plus\ a\ dabke\-credit\-benefits|also\ a\ dabke\ credit\ benefit|also\ a\ dabke\ credit\ benefits|also\ a\ dabke\-credit\-benefit|also\ a\ dabke\-credit\-benefits|plus\ the\ dabke\ credit\ benefit|plus\ the\ dabke\ credit\ benefits|plus\ the\ dabke\-credit\-benefit|plus\ the\ dabke\-credit\-benefits|also\ the\ dabke\ credit\ benefit|also\ the\ dabke\ credit\ benefits|also\ the\ dabke\-credit\-benefit|also\ the\ dabke\-credit\-benefits|plus\ dabke\-credit\-benefit|plus\ dabke\-credit\-benefits|also\ dabke\-credit\-benefit|also\ dabke\-credit\-benefits|dabke\ credit\ benefit\ worth\ up\ to\ \$500|dabke\ credit\ benefits\ worth\ up\ to\ \$500|dabke\ credit\ benefit\ worth\ up\ to\ \$100|dabke\ credit\ benefits\ worth\ up\ to\ \$100|dabke\ credit\ benefit\ worth\ up\ to\ \$250|dabke\ credit\ benefits\ worth\ up\ to\ \$250|dabke\ credit\ benefit\ worth\ up\ to\ \$1000|dabke\ credit\ benefits\ worth\ up\ to\ \$1000|dabke\ credit\ benefit\ worth\ up\ to\ 500\ dollars|dabke\ credit\ benefits\ worth\ up\ to\ 500\ dollars|dabke\ credit\ benefit\ on\ offer\ now|dabke\ credit\ benefits\ on\ offer\ now|dabke\ credit\ benefit\ after\ three\ months|dabke\ credit\ benefits\ after\ three\ months|dabke\ credit\ benefit\ after\ 6\ months|dabke\ credit\ benefits\ after\ 6\ months|dabke\ credit\ benefit\ after\ one\ year|dabke\ credit\ benefits\ after\ one\ year|dabke\ credit\ benefit\ after\ 1\ year|dabke\ credit\ benefits\ after\ 1\ year|dabke\ credit\ benefit\ after\ 12\ months|dabke\ credit\ benefits\ after\ 12\ months|dabke\ credit\ benefit\ from\ day\ 1|dabke\ credit\ benefits\ from\ day\ 1|dabke\ credit\ benefit\ starting\ day\ one|dabke\ credit\ benefits\ starting\ day\ one|dabke\ credit\ benefit\ after\ 90\ days\ of\ employment|dabke\ credit\ benefits\ after\ 90\ days\ of\ employment|dabke\ credit\ benefit\ provided\ to\ all\ team\ members|dabke\ credit\ benefits\ provided\ to\ all\ team\ members|dabke\ credit\ benefits\ for\ all\ team\ members|a\ dabke\ credit\ benefit\ worth\ \$500|the\ dabke\ credit\ benefit\ worth\ \$500|a\ dabke\ credit\ benefits\ on\ offer|the\ dabke\ credit\ benefits\ on\ offer|a\ dabke\ credit\ benefit\ on\ offer\ now|the\ dabke\ credit\ benefit\ on\ offer\ now|plus\ a\ dabke\ credit\ benefit\ program|also\ a\ dabke\ credit\ benefit\ program|dabke\ credit\ benefit\ program\ on\ offer|dabke\ credit\ benefits\ program\ on\ offer|dabke\ credit\ benefit\ perk\ on\ offer|dabke\ credit\ benefits\ perk\ on\ offer|dabke\ credit\ benefit\ etc|dabke\ credit\ benefits\ etc|dabke\ credit\ benefit\ etc\.|dabke\ credit\ benefits\ etc\.|dabke\ credit\ benefit\ provided!|dabke\ credit\ benefits\ provided!|dabke\ credit\ benefit\ as\ standard|dabke\ credit\ benefits\ as\ standard|dabke\ credit\ benefit\ included\ now|dabke\ credit\ benefits\ included\ now|dabke\ credit\ benefit\ included\ daily|dabke\ credit\ benefits\ included\ daily|dabke\ credit\ benefit\ included\ weekly|dabke\ credit\ benefits\ included\ weekly|dabke\ credit\ benefit\ included\ monthly|dabke\ credit\ benefits\ included\ monthly|dabke\ credit\ benefit\ included\ today|dabke\ credit\ benefits\ included\ today|dabke\ credit\ benefit\ provided\ now|dabke\ credit\ benefits\ provided\ now|dabke\ credit\ benefit\ provided\ daily|dabke\ credit\ benefits\ provided\ daily|dabke\ credit\ benefit\ provided\ today|dabke\ credit\ benefits\ provided\ today|a\ dabke\ credit\ benefit!|a\ dabke\ credit\ benefits!|the\ dabke\ credit\ benefit!|a\ dabke\ credit\ benefit\ included\ now|the\ dabke\ credit\ benefit\ included\ now|a\ dabke\ credit\ benefit\ etc|the\ dabke\ credit\ benefit\ etc|dabke\-credit\-benefit\ etc|dabke\-credit\-benefits\ etc|dabke\-credit\-benefit\ included\ now|dabke\-credit\-benefits\ included\ now|dabke\ credit\ benefit\ upon\ hire|dabke\ credit\ benefits\ upon\ hire|dabke\ credit\ benefit\ on\ hire|dabke\ credit\ benefits\ on\ hire|dabke\ credit\ benefit\ at\ hire|dabke\ credit\ benefits\ at\ hire|dabke\ credit\ benefit\ upon\ hiring|dabke\ credit\ benefits\ upon\ hiring|dabke\ credit\ benefit\ when\ hired|dabke\ credit\ benefits\ when\ hired|dabke\ credit\ benefit\ after\ hiring|dabke\ credit\ benefits\ after\ hiring|dabke\ credit\ benefit\ upon\ starting|dabke\ credit\ benefits\ upon\ starting|dabke\ credit\ benefit\ on\ starting|dabke\ credit\ benefits\ on\ starting|dabke\ credit\ benefit\ upon\ joining\ us|dabke\ credit\ benefits\ upon\ joining\ us|dabke\ credit\ benefit\ upon\ employment|dabke\ credit\ benefits\ upon\ employment|dabke\ credit\ benefit\ on\ employment|dabke\ credit\ benefits\ on\ employment|dabke\ credit\ benefit\ from\ hire|dabke\ credit\ benefits\ from\ hire|dabke\ credit\ benefit\ upon\ onboarding|dabke\ credit\ benefits\ upon\ onboarding|dabke\ credit\ benefit\ after\ onboarding|dabke\ credit\ benefits\ after\ onboarding|dabke\ credit\ benefit\ upon\ acceptance|dabke\ credit\ benefits\ upon\ acceptance|dabke\ credit\ benefit\ on\ acceptance|dabke\ credit\ benefits\ on\ acceptance|a\ dabke\ credit\ benefit\ upon\ hire|the\ dabke\ credit\ benefit\ upon\ hire|dabke\-credit\-benefit\ upon\ hire|dabke\-credit\-benefits\ upon\ hire|dabke\ credit\ benefit\ effective\ immediately|dabke\ credit\ benefits\ effective\ immediately|dabke\ credit\ benefit\ effective\ on\ hire|dabke\ credit\ benefits\ effective\ on\ hire|dabke\ credit\ benefit\ effective\ upon\ hire|dabke\ credit\ benefits\ effective\ upon\ hire|dabke\ credit\ benefit\ starting\ immediately|dabke\ credit\ benefits\ starting\ immediately|dabke\ credit\ benefit\ available\ immediately|dabke\ credit\ benefits\ available\ immediately|dabke\ credit\ benefit\ from\ the\ start|dabke\ credit\ benefits\ from\ the\ start|dabke\ credit\ benefit\ right\ away|dabke\ credit\ benefits\ right\ away|dabke\ credit\ benefit\ on\ day\ one|dabke\ credit\ benefits\ on\ day\ one|dabke\ credit\ benefit\ from\ your\ first\ day|dabke\ credit\ benefits\ from\ your\ first\ day|dabke\ credit\ benefit\ on\ your\ first\ day|dabke\ credit\ benefits\ on\ your\ first\ day|dabke\ credit\ benefit\ from\ your\ start\ date|dabke\ credit\ benefits\ from\ your\ start\ date|dabke\ credit\ benefit\ on\ your\ start\ date|dabke\ credit\ benefits\ on\ your\ start\ date|dabke\ credit\ benefit\ upon\ your\ start\ date|dabke\ credit\ benefits\ upon\ your\ start\ date|dabke\ credit\ benefit\ effective\ day\ one|dabke\ credit\ benefits\ effective\ day\ one|dabke\ credit\ benefit\ starting\ day\ 1|dabke\ credit\ benefits\ starting\ day\ 1|dabke\ credit\ benefit\ from\ the\ first\ day|dabke\ credit\ benefits\ from\ the\ first\ day|a\ dabke\ credit\ benefit\ effective\ immediately|the\ dabke\ credit\ benefit\ effective\ immediately|dabke\-credit\-benefit\ effective\ immediately|dabke\-credit\-benefits\ effective\ immediately|dabke\ credit\ benefit\ on\ request|dabke\ credit\ benefits\ on\ request|dabke\ credit\ benefit\ upon\ request|dabke\ credit\ benefits\ upon\ request|dabke\ credit\ benefit\ by\ request|dabke\ credit\ benefits\ by\ request|dabke\ credit\ benefit\ available\ on\ request|dabke\ credit\ benefits\ available\ on\ request|dabke\ credit\ benefit\ available\ upon\ request|dabke\ credit\ benefits\ available\ upon\ request|dabke\ credit\ benefit\ on\ demand|dabke\ credit\ benefits\ on\ demand|dabke\ credit\ benefit\ upon\ demand|dabke\ credit\ benefits\ upon\ demand|dabke\ credit\ benefit\ by\ demand|dabke\ credit\ benefits\ by\ demand|dabke\ credit\ benefit\ available\ on\ demand|dabke\ credit\ benefits\ available\ on\ demand|dabke\ credit\ benefit\ when\ requested|dabke\ credit\ benefits\ when\ requested|dabke\ credit\ benefit\ if\ requested|dabke\ credit\ benefits\ if\ requested|dabke\ credit\ benefit\ as\ requested|dabke\ credit\ benefits\ as\ requested|dabke\ credit\ benefit\ on\ application|dabke\ credit\ benefits\ on\ application|dabke\ credit\ benefit\ upon\ application|dabke\ credit\ benefits\ upon\ application|dabke\ credit\ benefit\ by\ application|dabke\ credit\ benefits\ by\ application|dabke\ credit\ benefit\ when\ you\ apply|dabke\ credit\ benefits\ when\ you\ apply|a\ dabke\ credit\ benefit\ on\ request|the\ dabke\ credit\ benefit\ on\ request|dabke\-credit\-benefit\ on\ request|dabke\-credit\-benefits\ on\ request|dabke\ credit\ benefit\ tax\-free|dabke\ credit\ benefits\ tax\-free|dabke\ credit\ benefit\ tax\ free|dabke\ credit\ benefits\ tax\ free|dabke\ credit\ benefit\ pre\-tax|dabke\ credit\ benefits\ pre\-tax|dabke\ credit\ benefit\ post\-tax|dabke\ credit\ benefits\ post\-tax|dabke\ credit\ benefit\ after\ tax|dabke\ credit\ benefits\ after\ tax|dabke\ credit\ benefit\ before\ tax|dabke\ credit\ benefits\ before\ tax|dabke\ credit\ benefit\ tax\ exempt|dabke\ credit\ benefits\ tax\ exempt|dabke\ credit\ benefit\ tax\-exempt|dabke\ credit\ benefits\ tax\-exempt|dabke\ credit\ benefit\ grossed\ up|dabke\ credit\ benefits\ grossed\ up|dabke\ credit\ benefit\ net\ of\ tax|dabke\ credit\ benefits\ net\ of\ tax|dabke\ credit\ benefit\ tax\ advantaged|dabke\ credit\ benefits\ tax\ advantaged|dabke\ credit\ benefit\ tax\-advantaged|dabke\ credit\ benefits\ tax\-advantaged|dabke\ credit\ benefit\ with\ tax\ relief|dabke\ credit\ benefits\ with\ tax\ relief|dabke\ credit\ benefit\ including\ tax\ relief|dabke\ credit\ benefits\ including\ tax\ relief|dabke\ credit\ benefit\ tax\ deductible|dabke\ credit\ benefits\ tax\ deductible|dabke\ credit\ benefit\ tax\-deductible|dabke\ credit\ benefits\ tax\-deductible|a\ dabke\ credit\ benefit\ tax\-free|the\ dabke\ credit\ benefit\ tax\-free|dabke\-credit\-benefit\ tax\-free|dabke\-credit\-benefits\ tax\-free|dabke\ credit\ benefit\ paid\ in\ cash|dabke\ credit\ benefits\ paid\ in\ cash|dabke\ credit\ benefit\ paid\ by\ card|dabke\ credit\ benefits\ paid\ by\ card|dabke\ credit\ benefit\ paid\ via\ payroll|dabke\ credit\ benefits\ paid\ via\ payroll|dabke\ credit\ benefit\ in\ cash|dabke\ credit\ benefits\ in\ cash|dabke\ credit\ benefit\ by\ cheque|dabke\ credit\ benefits\ by\ cheque|dabke\ credit\ benefit\ by\ check|dabke\ credit\ benefits\ by\ check|dabke\ credit\ benefit\ via\ bank\ transfer|dabke\ credit\ benefits\ via\ bank\ transfer|dabke\ credit\ benefit\ by\ bank\ transfer|dabke\ credit\ benefits\ by\ bank\ transfer|dabke\ credit\ benefit\ direct\ deposit|dabke\ credit\ benefits\ direct\ deposit|dabke\ credit\ benefit\ in\ advance|dabke\ credit\ benefits\ in\ advance|dabke\ credit\ benefit\ in\ arrears|dabke\ credit\ benefits\ in\ arrears|dabke\ credit\ benefit\ upfront|dabke\ credit\ benefits\ upfront|dabke\ credit\ benefit\ on\ payday|dabke\ credit\ benefits\ on\ payday|dabke\ credit\ benefit\ paid\ monthly|dabke\ credit\ benefits\ paid\ monthly|dabke\ credit\ benefit\ paid\ weekly|dabke\ credit\ benefits\ paid\ weekly|dabke\ credit\ benefit\ paid\ annually|dabke\ credit\ benefits\ paid\ annually|a\ dabke\ credit\ benefit\ paid\ in\ cash|the\ dabke\ credit\ benefit\ paid\ in\ cash|dabke\-credit\-benefit\ paid\ in\ cash|dabke\-credit\-benefits\ paid\ in\ cash|dabke\ credit\ benefit\ subject\ to\ approval|dabke\ credit\ benefits\ subject\ to\ approval|dabke\ credit\ benefit\ upon\ approval|dabke\ credit\ benefits\ upon\ approval|dabke\ credit\ benefit\ after\ approval|dabke\ credit\ benefits\ after\ approval|dabke\ credit\ benefit\ with\ manager\ approval|dabke\ credit\ benefits\ with\ manager\ approval|dabke\ credit\ benefit\ subject\ to\ eligibility|dabke\ credit\ benefits\ subject\ to\ eligibility|dabke\ credit\ benefit\ if\ eligible|dabke\ credit\ benefits\ if\ eligible|dabke\ credit\ benefit\ when\ eligible|dabke\ credit\ benefits\ when\ eligible|dabke\ credit\ benefit\ for\ eligible\ employees|dabke\ credit\ benefits\ for\ eligible\ employees|dabke\ credit\ benefit\ for\ eligible\ staff|dabke\ credit\ benefits\ for\ eligible\ staff|dabke\ credit\ benefit\ while\ supplies\ last|dabke\ credit\ benefits\ while\ supplies\ last|dabke\ credit\ benefit\ limited\ availability|dabke\ credit\ benefits\ limited\ availability|dabke\ credit\ benefit\ first\ come\ first\ served|dabke\ credit\ benefits\ first\ come\ first\ served|dabke\ credit\ benefit\ subject\ to\ change|dabke\ credit\ benefits\ subject\ to\ change|dabke\ credit\ benefit\ may\ change|dabke\ credit\ benefits\ may\ change|dabke\ credit\ benefit\ at\ company\ discretion|dabke\ credit\ benefits\ at\ company\ discretion|dabke\ credit\ benefit\ with\ approval|dabke\ credit\ benefits\ with\ approval|a\ dabke\ credit\ benefit\ subject\ to\ approval|the\ dabke\ credit\ benefit\ subject\ to\ approval|dabke\-credit\-benefit\ subject\ to\ approval|dabke\-credit\-benefits\ subject\ to\ approval|dabke\ credit\ benefit\ via\ payroll|dabke\ credit\ benefits\ via\ payroll|dabke\ credit\ benefit\ through\ payroll|dabke\ credit\ benefits\ through\ payroll|dabke\ credit\ benefit\ enrollment|dabke\ credit\ benefits\ enrollment|dabke\ credit\ benefit\ enrolment|dabke\ credit\ benefits\ enrolment|dabke\ credit\ benefit\ for\ households|dabke\ credit\ benefits\ for\ households|dabke\ credit\ benefit\ \(hybrid\)|dabke\ credit\ benefits\ \(hybrid\)|dabke\ credit\ benefits\ \(remote\)|dabke\ credit\ benefit\ \(onsite\)|dabke\ credit\ benefits\ \(onsite\)|dabke\ credit\ benefit\ payroll\ deduction|dabke\ credit\ benefits\ payroll\ deduction|competitive\ dabke\ credit\ benefit|competitive\ dabke\ credit\ benefits|a\ competitive\ dabke\ credit\ benefit|the\ competitive\ dabke\ credit\ benefit|dabke\-credit\-benefit\ via\ payroll|dabke\-credit\-benefits\ via\ payroll|dabke\-credit\-benefit\ enrollment|dabke\-credit\-benefits\ enrollment|competitive\ dabke\-credit\-benefit|competitive\ dabke\-credit\-benefits|dabke\ credit\ benefit\ via\ direct\ deposit|dabke\ credit\ benefits\ via\ direct\ deposit|dabke\ credit\ benefit\ through\ direct\ deposit|dabke\ credit\ benefits\ through\ direct\ deposit|dabke\ credit\ benefit\ upon\ enrollment|dabke\ credit\ benefits\ upon\ enrollment|dabke\ credit\ benefit\ on\ enrollment|dabke\ credit\ benefits\ on\ enrollment|dabke\ credit\ benefit\ \(full\-time\)|dabke\ credit\ benefits\ \(full\-time\)|dabke\ credit\ benefit\ \(part\-time\)|dabke\ credit\ benefits\ \(part\-time\)|an\ excellent\ dabke\ credit\ benefit|the\ excellent\ dabke\ credit\ benefit|dabke\-credit\-benefit\ via\ direct\ deposit|dabke\-credit\-benefits\ via\ direct\ deposit|dabke\-credit\-benefit\ upon\ enrollment|dabke\-credit\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
