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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:clog\ credit\ benefit|clog\ credit\ benefit\ program|clog\ credit\ provided\ benefit|clog\ credit\ allowance\ benefit|clog\ credit\ stipend\ benefit|clog\ credit\ coverage\ benefit|clog\ credit\ perk\ benefit\ program|clog\ credit\ access\ benefit\ program|clog\ credit\ benefit\ provided|employee\ clog\ credit\ benefit|clog\ credit\ benefit\ program\ provided|clog\ credit\ benefits|clog\ credit\ benefit\ included|clog\ credit\ benefit\ package|includes\ clog\ credit\ benefit|free\ clog\ credit\ benefit|clog\ credit\ benefit\-program|clog\-credit\ benefit\-program|clog\ credit\ benefit\ plan|clog\ credit\ benefit\ offered|clog\ credit\ benefits\ program|clog\ credit\-benefit|clog\-credit\ benefit|clog\-credit\-benefit|clog\ credit\-benefit\ program|clog\ credit\ benefits\ package|employee\ clog\ credit\ benefits|clog\ credit\ benefits\ included|clog\-credit\ benefits|clog\ credit\ benefits\ plan|clog\ credit\ benefits\ offered|includes\ clog\ credit\ benefits|free\ clog\ credit\ benefits|a\ clog\ credit\ benefit|the\ clog\ credit\ benefit|\(clog\ credit\ benefit\)|clog\ credit\ benefit\?|clog\ credit\ benefit:|clog\ credit\ benefits\ program\ provided|clog–credit\ benefit|a\ clog\ credit\ benefits|the\ clog\ credit\ benefits|free\ clog\ credit\ benefits\ program|includes\ clog\ credit\ benefit\ program|free\ clog\ credit\ benefit\ program|clog\ credit\ benefit\ available|clog\ credit\ benefits\ available|employee\ clog\ credit\ benefits\ program|our\ clog\ credit\ benefit|with\ clog\ credit\ benefit|clog\ credit–benefit|clog\ credit\ benefit\ for\ employees|clog\ credit\ benefits\ for\ employees|clog\ credit\ benefit\ for\ all\ employees|clog\ credit\ benefits\ for\ all\ employees|clog\ credit\ benefit\ for\ staff|clog\ credit\ benefits\ for\ staff|clog\ credit\ benefit\ for\ all\ staff|clog\ credit\ benefits\ for\ all\ staff|clog—credit\ benefit|clog\ credit—benefit|clog—credit\ benefits|clog\ credit—benefits|clog–credit\ benefits|clog\ credit–benefits|clog\ credit\-benefits|clog\-credit\-benefits|clog\ credit\-benefits\ program|clog\-credit\ benefits\ program|clog\-credit\ benefit\ program|clog\-credit\ benefit\ plan|clog\-credit\ benefits\ plan|clog\ credit\ benefit\ programs|clog\ credit\ benefits\ programs|clog\ credit\ benefits\-program|clog–credit\ benefit\ program|clog—credit\ benefit\ program|a\ clog\ credit\ benefit\ program|the\ clog\ credit\ benefit\ program|a\ clog\ credit\ benefits\ program|clog–credit–benefit|clog–credit–benefits|clog—credit—benefit|clog\ credit\ benefit\ for\ team|clog\ credit\ benefits\ for\ team|clog\ credit\ benefit\ for\ the\ team|clog\ credit\ benefits\ for\ the\ team|including\ clog\ credit\ benefit|including\ clog\ credit\ benefits|includes\ a\ clog\ credit\ benefit|includes\ the\ clog\ credit\ benefit|including\ a\ clog\ credit\ benefit|including\ the\ clog\ credit\ benefit|your\ clog\ credit\ benefit|clog\ credit\ benefit\ packages|clog\ credit\ benefit\ plans|clog\ credit\ benefits\ packages|clog\ credit\ benefits\ plans|clog\ credit\ benefit\ for\ everyone|clog\ credit\ benefits\ for\ everyone|clog\ credit\ benefit\ for\ members|clog\ credit\ benefit\ for\ workers|clog—credit—benefits|clog\ credit\ benefit\ for\ team\ members|clog\ credit\ benefits\ for\ team\ members|clog\ credit\ benefit\ for\ the\ team\ members|clog\ credit\ benefit\ for\ all\ team\ members|clog\ credit\ benefit\ for\ colleagues|clog\ credit\ benefits\ for\ colleagues|clog\ credit\ benefit\ for\ teammates|clog\ credit\ benefits\ for\ teammates|clog\ credit\ benefits\ for\ workers|clog\ credit\ benefit\ for\ all\ workers|clog\ credit\ benefit\ for\ personnel|clog\ credit\ benefits\ for\ personnel|clog\ credit\ benefits\ for\ all\ workers|clog\ credit\ benefit\ for\ all\ colleagues|clog\ credit\ benefits\ for\ all\ colleagues|clog\ credit\ benefit\ for\ all\ teammates|clog\ credit\ benefits\ for\ all\ teammates|clog\ credit\ benefit\ for\ all\ personnel|clog\ credit\ benefits\ for\ all\ personnel|clog\ credit\ benefits\ for\ all\ members|clog\ credit\ benefit\ for\ all\ members|clog\ credit\ benefit\ program\ for\ employees|clog\ credit\ benefits\ program\ for\ employees|clog\ credit\ benefit\ plan\ for\ staff|clog\ credit\ benefits\ plan\ for\ staff|clog\ credit\ benefit\ program\ for\ staff|clog\ credit\ benefit\ plan\ for\ employees|clog\ credit\ benefits\ program\ for\ staff|clog\ credit\ benefits\ plan\ for\ employees|clog\ credit\ benefit\ for\ our\ staff|clog\ credit\ benefits\ for\ our\ staff|clog\ credit\ benefit\ for\ our\ team|clog\ credit\ benefits\ for\ our\ team|clog\ credit\ benefit\ for\ our\ employees|employee\ clog\ credit\ benefit\ program|employee\ clog\ credit\ benefit\ plan|employees\ clog\ credit\ benefit\ program|staff\ clog\ credit\ benefit\ program|monthly\ clog\ credit\ benefit|monthly\ clog\ credit\ benefits|monthly\ clog\ credit\ benefit\ program|monthly\ clog\ credit\ benefits\ program|monthly\ clog\ credit\ benefit\ plan|monthly\ clog\ credit\ benefits\ plan|free\ clog\ credit\ benefit\ plan|free\ clog\ credit\ benefits\ plan|clog\ credit\ benefit\ plan\ provided|clog\ credit\ benefits\ plan\ provided|clog\ credit\ benefit\ package\ provided|our\ clog\ credit\ benefits|clog\-credit\ benefit\ for\ staff|clog\-credit\ benefits\ for\ staff|clog\-credit\ benefit\ for\ employees|clog\-credit\ benefit\ for\ team|clog\-credit\ benefit\ for\ all\ employees|clog\-credit\ benefit\ for\ all\ staff|clog\ credit\ benefit\ for\ contractors|clog\ credit\ benefits\ for\ contractors|clog\ credit\ benefit\ scheme|clog\ credit\ benefits\ scheme|a\ clog\-credit\-benefit|a\ clog\-credit\ benefit|a\ clog\ credit\-benefit|the\ clog\-credit\-benefit|the\ clog\-credit\ benefits|the\ clog\ credit\-benefits|the\ clog\-credit\-benefits|clog\-credit\ benefits\ programs|clog\-credit\-benefits\ programs|clog\ credit\-benefits\ programs|annual\ clog\ credit\ benefit|annual\ clog\ credit\ benefits|annual\ clog\ credit\ benefit\ program|annual\ clog\ credit\ benefit\ plan|clog\ credit\ benefit\ for\ interns|clog\ credit\ benefits\ for\ interns|clog\ credit\ benefit\ program\ for\ interns|generous\ clog\ credit\ benefit|generous\ clog\ credit\ benefits|clog\ credit\ benefit\ for\ you|clog\ credit\ benefits\ for\ you|with\ a\ clog\ credit\ benefit|with\ a\ clog\ credit\ benefits|clog\ credit\ benefit\ program\ for\ team|clog\ credit\ benefits\ program\ for\ team|clog\ credit\ benefit\ plan\ for\ team|clog\ credit\ benefits\ plan\ for\ team|clog\ credit\ benefit\ program\ for\ the\ team|clog\ credit\ benefit\ plan\ for\ the\ team|clog\ credit\ benefit\ program\ for\ our\ team|clog\ credit\ benefit\ plan\ for\ our\ team|clog\ credit\ benefit\ package\ for\ team|clog\ credit\ benefits\ package\ for\ team|clog\ credit\ benefit\ programs\ for\ team|clog\ credit\ benefit\ plans\ for\ team|clog\ credit\ benefit\ for\ new\ hires|clog\ credit\ benefits\ for\ new\ hires|clog\ credit\ benefit\ program\ for\ new\ hires|quarterly\ clog\ credit\ benefit|quarterly\ clog\ credit\ benefits|quarterly\ clog\ credit\ benefit\ program|quarterly\ clog\ credit\ benefit\ plan|clog\ credits\ benefit|clog\ credits\ benefits|clog\ credit\ benefit\ monthly|clog\ credit\ benefits\ monthly|wellness\ clog\ credit\ benefit|clog\ credit\ benefit\.\.\.|clog\ credit\ benefit\ program\ for\ all\ employees|clog\ credit\ benefit\ plan\ for\ all\ staff|clog\ credit\ benefit\ package\ for\ employees|clog\ credit\ benefit\ program\ for\ contractors|clog\ credit\ benefit\ scheme\ for\ employees|clog\ credit\ benefit\ available\ for\ employees|clog\ credit\ benefit\ included\ for\ staff|clog\ credit\ benefit\ stipend|clog\ credit\ benefit\ of\ \$100|clog\ credit\ benefits\ program\ for\ all\ employees|clog\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ clog\ credit\ benefit|free\ monthly\ clog\ credit\ benefits|monthly\ free\ clog\ credit\ benefit|free\ weekly\ clog\ credit\ benefit|free\ annual\ clog\ credit\ benefit|free\ quarterly\ clog\ credit\ benefit|weekly\ clog\ credit\ benefit|weekly\ clog\ credit\ benefits|daily\ clog\ credit\ benefit|daily\ clog\ credit\ benefits|generous\ clog\ credit\ benefit\ program|generous\ clog\ credit\ benefits\ program|generous\ clog\ credit\ benefit\ plan|generous\ clog\ credit\ benefit\ package|monthly\ clog\ credit\ benefit\ package|monthly\ clog\ credit\ benefits\ package|annual\ clog\ credit\ benefit\ package|quarterly\ clog\ credit\ benefit\ package|weekly\ clog\ credit\ benefit\ package|monthly\ clog\ credit\ stipend\ benefit|clog\ credit\ benefit\ entitlement|clog\ credit\ benefits\ entitlement|clog\ credit\ benefit\ offer|clog\ credit\ benefits\ offer|clog\ credit\ benefit\ perk|clog\ credit\ benefits\ perk|clog\ credit\ benefit\ available\ for\ staff|clog\ credit\ benefit\ \(included\)|clog\ credit\ benefits\ \(included\)|free\ clog\ credit\ benefit\ for\ staff|free\ clog\ credit\ benefits\ for\ staff|free\ clog\ credit\ benefit\ for\ employees|free\ clog\ credit\ benefits\ for\ employees|free\ clog\ credit\ benefit\ for\ team|free\ clog\ credit\ benefit\ for\ all\ staff|free\ clog\ credit\ benefit\ for\ our\ staff|free\ clog\ credit\ benefit\ for\ our\ team|our\ clog\ credit\ benefit\ program|our\ clog\ credit\ benefits\ program|our\ clog\ credit\ benefit\ plan|our\ clog\ credit\ benefits\ plan|our\ clog\ credit\ benefit\ package|our\ clog\ credit\ benefits\ package|your\ clog\ credit\ benefit\ program|your\ clog\ credit\ benefit\ plan|clog\ credit\ benefit\ for\ remote\ staff|clog\ credit\ benefits\ for\ remote\ staff|clog\ credit\ benefit\ for\ remote\ employees|clog\ credit\ benefits\ for\ remote\ employees|clog\ credit\ benefit\ for\ remote\ team|clog\ credit\ benefit\ for\ remote\ workers|clog\ credit\ benefit\ for\ remote\ team\ members|remote\ clog\ credit\ benefit|remote\ clog\ credit\ benefits|remote\ clog\ credit\ benefit\ program|clog\ credit\ benefit\ for\ hybrid\ staff|clog\ credit\ benefit\ for\ hybrid\ employees|hybrid\ clog\ credit\ benefit|clog\ credit\ benefit\ for\ on\-site\ staff|staff\ clog\ credit\ benefit|staff\ clog\ credit\ benefits|clog\ credit\ benefit\ schemes|clog\ credit\ benefits\ schemes|clog\ credit\ benefit\ of\ \$50|clog\ credit\ benefits\ of\ \$50|clog\ credit\ benefit\ of\ \$25|clog\ credit\ benefit\ of\ \$200|monthly\ free\ clog\ credit\ benefits|free\ monthly\ clog\ credit\ benefit\ program|with\ clog\ credit\ benefits|with\ the\ clog\ credit\ benefit|with\ the\ clog\ credit\ benefits|our\ clog\ credit\ benefit\ for\ staff|our\ clog\ credit\ benefits\ for\ staff|our\ clog\ credit\ benefit\ for\ employees|our\ clog\ credit\ benefit\ for\ team|your\ clog\ credit\ benefit\ for\ staff|clog\ credit\ benefits\ provided|clog\ credit\ benefit\ provided\ for\ staff|weekly\ clog\ credit\ benefit\ program|weekly\ clog\ credit\ benefits\ program|weekly\ clog\ credit\ benefit\ plan|daily\ clog\ credit\ benefit\ program|clog\ credit\ benefit\ for\ part\-timers|clog\ credit\ benefits\ for\ part\-timers|clog\ credit\ benefit\ for\ part\-time\ staff|clog\ credit\ benefit\ for\ full\-time\ staff|complimentary\ clog\ credit\ benefit|complimentary\ clog\ credit\ benefits|clog\ credit\ benefit\ for\ vendors|clog\ credit\ benefits\ for\ vendors|clog\ credit\ benefit\ onsite|clog\ credit\ benefits\ onsite|clog\ credit\ benefit\ on\-site|clog\ credit\ benefit\ for\ seasonal\ staff|clog\ credit\ benefits\ for\ seasonal\ staff|clog\ credit\ benefit\ for\ temporary\ staff|clog\ credit\ benefits\ for\ temporary\ staff|clog\ credit\ benefit\ for\ contract\ staff|clog\ credit\ benefits\ for\ contract\ staff|clog\ credit\ benefits\ for\ on\-site\ staff|clog\ credit\ benefits\ for\ on\-site\ employees|clog\ credit\ benefits\ for\ hybrid\ staff|clog\ credit\ benefits\ for\ hybrid\ employees|clog\ credit\ benefit\ for\ hybrid\ team|clog\ credit\ benefits\ for\ hybrid\ team|clog\ credit\ benefits\ for\ remote\ workers|clog\ credit\ benefit\ for\ on\-site\ team|clog\ credit\ benefits\ for\ on\-site\ team|clog\ credit\ benefit\ for\ on\-site\ workers|clog\ credit\ benefits\ for\ on\-site\ workers|clog\ credit\ benefit\ included\ for\ everyone|clog\ credit\ benefits\ included\ for\ everyone|clog\ credit\ benefit\ \(free\)|clog\ credit\ benefits\ \(free\)|clog\ credit\ benefit\ for\ seasonal\ employees|clog\ credit\ benefit\ for\ temporary\ employees|seasonal\ clog\ credit\ benefit|temporary\ clog\ credit\ benefit|clog\ credit\ benefit\ for\ seasonal\ workers|clog\ credit\ benefits\ for\ seasonal\ workers|clog\ credit\ benefit\ for\ contract\ workers|clog\ credit\ benefits\ for\ contract\ workers|clog\ credit\ benefit\ for\ hybrid\ workers|clog\ credit\ benefits\ for\ hybrid\ workers|clog\ credit\ benefit\ options|clog\ credit\ benefits\ options|clog\ credit\ benefit\ option|clog\ credit\ benefit\ for\ volunteers|clog\ credit\ benefits\ for\ volunteers|clog\ credit\ benefits\?|clog\ credit\ benefits:|clog\ credit\ benefits\.|clog\ credit\ benefits!|clog\ credit\ benefits\)|clog\ credit\ benefit\ included\ for\ all|employees\ clog\ credit\ benefit|employees\ clog\ credit\ benefits|a\ clog\ credit\ benefit\ for\ employees|a\ clog\ credit\ benefit\ for\ staff|the\ clog\ credit\ benefit\ for\ employees|the\ clog\ credit\ benefit\ for\ staff|clog\ credit\ benefit\ for\ the\ whole\ team|clog\ credit\ benefits\ for\ the\ whole\ team|clog\ credit\ benefit\ for\ everybody|clog\ credit\ benefits\ for\ everybody|paid\ clog\ credit\ benefit|paid\ clog\ credit\ benefits|clog\ credit\ benefit\ reimbursement|clog\ credit\ benefits\ reimbursement|clog\ credit\ benefit\ for\ new\ staff|clog\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ clog\ credit\ benefit|includes\ generous\ clog\ credit\ benefit|clog\ credit\ benefit\ for\ new\ employees|clog\ credit\ benefits\ for\ new\ employees|clog\ credit\ benefit\ for\ all|clog\ credit\ benefits\ for\ all|clog\ credit\ benefit\ for\ the\ staff|clog\ credit\ benefits\ for\ the\ staff|clog\ credit\ benefit\ for\ the\ employees|clog\ credit\ benefits\ for\ the\ employees|clog\ credit\ benefit\ for\ people|clog\ credit\ benefits\ for\ people|clog\ credit\ benefit\ for\ the\ office|clog\ credit\ benefits\ for\ the\ office|offers\ clog\ credit\ benefit|offers\ clog\ credit\ benefits|clog\ credit\ benefit\ at\ no\ cost|clog\ credit\ benefits\ at\ no\ cost|clog\ credit\ benefit\ annually|clog\ credit\ benefits\ annually|clog\ credit\ benefit\ yearly|clog\ credit\ benefits\ yearly|clog\ credit\ benefit\ for\ staff\ members|clog\ credit\ benefits\ for\ staff\ members|clog\ credit\ benefit\ of\ \$75|clog\ credit\ benefit\ of\ \$150|clog\ credit\ benefit\ of\ \$1000|yearly\ clog\ credit\ benefit|yearly\ clog\ credit\ benefits|we\ offer\ a\ clog\ credit\ benefit|we\ offer\ clog\ credit\ benefit|clog\ credit\ benefit\ applies|clog\ credit\ benefits\ apply|clog\ credit\ benefit\ eligibility|clog\ credit\ benefits\ eligibility|clog\ credit\ benefit\ for\ freelancers|clog\ credit\ benefits\ for\ freelancers|clog\ credit\ benefit\ for\ gig\ workers|clog\ credit\ benefit\ for\ shift\ workers|clog\ credit\ benefit\ for\ night\ staff|clog\ credit\ benefit\ for\ weekend\ staff|clog\ credit\ benefit\ for\ hourly\ staff|clog\ credit\ benefit\ for\ managers|clog\ credit\ benefit\ for\ directors|clog\ credit\ benefit\ for\ drivers|clog\ credit\ benefit\ for\ nurses|clog\ credit\ benefit\ for\ trainees|clog\ credit\ benefit\ for\ part\-time\ workers|clog\ credit\ benefits\ for\ part\-time\ workers|clog\ credit\ benefit\ for\ full\-time\ workers|clog\ credit\ benefits\ for\ full\-time\ workers|clog\ credit\ benefit\ for\ our\ contractors|clog\ credit\ benefits\ for\ our\ contractors|clog\ credit\ benefit\ of\ \$250|clog\ credit\ benefit\ of\ \$300|clog\ credit\ benefit\ worth\ \$100|clog\ credit\ benefit\ worth\ \$500|clog\ credit\ benefit\ up\ to\ \$100|clog\ credit\ benefits\ up\ to\ \$100|clog\ credit\ benefit\ \(monthly\)|clog\ credit\ benefits\ \(monthly\)|clog\ credit\ benefit\ \(remote\)|clog\ credit\ benefit\ \(for\ employees\)|clog\ credit\ benefit\ subsidy|clog\ credit\ benefit\ discount|clog\ credit\ benefit\ voucher|subsidized\ clog\ credit\ benefit|subsidized\ clog\ credit\ benefits|company\ clog\ credit\ benefit|company\ clog\ credit\ benefits|clog\ credit\ benefit\ –\ program|clog\ credit\ benefit\ –\ included|clog\ credit\ benefit!!|clog\ credit\ benefits!!|clog\ credit\ benefit!\?|clog\ credit\ benefit\ for\ students|clog\ credit\ benefits\ for\ students|clog\ credit\ benefit\ for\ learners|clog\ credit\ benefits\ for\ learners|clog\ credit\ benefit\ for\ pupils|clog\ credit\ benefit\ for\ teachers|clog\ credit\ benefit\ for\ parents|clog\ credit\ benefit\ for\ graduates|clog\ credit\ benefit\ for\ alumni|clog\ credit\ benefit\ for\ a\ student|student\ clog\ credit\ benefit|student\ clog\ credit\ benefits|clog\ credit\ benefit\ credit|clog\ credit\ benefits\ credit|clog\ credit\ benefit\ credits|clog\ credit\ benefit\ worth\ \$250|clog\ credit\ benefits\ worth\ \$250|clog\ credit\ benefit\ worth\ \$50|clog\ credit\ benefit\ worth\ \$200|clog\ credit\ benefit\ worth\ \$75|clog\ credit\ benefit\ worth\ \$150|clog\ credit\ benefit\ of\ \$500|clog\ credit\ benefits\ of\ \$500|clog\ credit\ benefit\ up\ to\ \$250|clog\ credit\ benefits\ up\ to\ \$250|clog\ credit\ benefit\ allowance|clog\ credit\ benefits\ allowance|clog\ credit\ benefit\ cashback|clog\ credit\ benefit\ rebate|clog\ credit\ benefit\ refund|clog\ credit\ benefit\-programs|clog\ credit\ benefits\-programs|clog\ credit\ benefit\-plans|clog\ credit\ benefit\-packages|clog\ credit\ benefit–program|clog\ credit\ benefit–programs|clog\ credit\ benefit–plan|clog\ credit\ benefit–plans|clog\ credit\ benefit–package|clog\ credit\ benefit–packages|clog\ credit\ benefits–program|clog\ credit\ benefits–programs|clog\ credit\ benefit—program|clog\ credit\ benefit—programs|clog\ credit\ benefit—plan|clog\ credit\ benefit—package|clog\ credit\ benefit\ \(staff\)|clog\ credit\ benefits\ \(staff\)|clog\ credit\ benefit\ \(employees\)|clog\ credit\ benefit\ \(team\)|clog\ credit\ benefit\ \(all\ staff\)|clog\ credit\ benefit\ \(everyone\)|clog\ credit\ benefit\ \(for\ staff\)|no\ clog\ credit\ benefit|no\ clog\ credit\ benefits|clog\ credit\ benefit\ policy|clog\ credit\ benefits\ policy|clog\ credit\ benefit\ policies|clog\ credit\ benefits–plan|clog\ credit\ benefits–plans|clog\ credit\ benefits–package|clog\ credit\ benefits–packages|clog\ credit\ benefits—program|clog\ credit\ benefits—programs|clog\ credit\ benefits—plan|clog\ credit\ benefits—plans|clog\ credit\ benefits—package|clog\ credit\ benefits—packages|clog\ credit\ benefit—plans|clog\ credit\ benefit—packages|clog\ credit\ benefit\-perk|clog\ credit\ benefit\-perks|clog\ credit\ benefits\-perk|clog\ credit\ benefit\-scheme|clog\ credit\ benefit\-schemes|clog\ credit\ benefit\-option|clog\ credit\ benefit\-options|clog\ credit\ benefit\-policy|clog\ credit\ benefit\-policies|clog\ credit\ benefit\-entitlement|clog\ credit\ benefit\-reimbursement|clog\ credit\ benefit\-stipend|clog\ credit\ benefit\-allowance|a\ clog\ credit\ benefit\ plan|a\ clog\ credit\ benefit\ plans|a\ clog\ credit\ benefit\ package|a\ clog\ credit\ benefit\ packages|a\ clog\ credit\ benefits\ plan|a\ clog\ credit\ benefits\ package|a\ clog\ credit\ benefit\ perk|a\ clog\ credit\ benefit\ scheme|a\ clog\ credit\ benefit\ policy|the\ clog\ credit\ benefit\ plan|the\ clog\ credit\ benefit\ package|the\ clog\ credit\ benefits\ plan|the\ clog\ credit\ benefits\ package|the\ clog\ credit\ benefit\ perk|the\ clog\ credit\ benefit\ scheme|clog\ credit\ benefit\ today|clog\ credit\ benefits\ today|clog\ credit\ benefit\ now|clog\ credit\ benefits\ now|clog\ credit\ benefit\ plan\ today|clog\ credit\ benefit\ program\ today|clog\ credit\ benefit\ of\ \$400|clog\ credit\ benefits\ of\ \$400|clog\ credit\ benefit\ worth\ \$400|clog\ credit\ benefits\ worth\ \$400|clog\ credit\ benefit\ up\ to\ \$400|clog\ credit\ benefits\ up\ to\ \$400|clog\ credit\ benefit\ of\ \$600|clog\ credit\ benefits\ of\ \$600|clog\ credit\ benefit\ worth\ \$600|clog\ credit\ benefits\ worth\ \$600|clog\ credit\ benefit\ up\ to\ \$600|clog\ credit\ benefits\ up\ to\ \$600|clog\ credit\ benefit\ of\ \$800|clog\ credit\ benefits\ of\ \$800|clog\ credit\ benefit\ worth\ \$800|clog\ credit\ benefits\ worth\ \$800|clog\ credit\ benefit\ up\ to\ \$800|clog\ credit\ benefits\ up\ to\ \$800|clog\ credit\ benefit\ for\ dads|clog\ credit\ benefits\ for\ dads|clog\ credit\ benefit\ for\ fathers|clog\ credit\ benefits\ for\ fathers|clog\ credit\ benefits\ for\ parents|clog\ credit\ benefit\ for\ crew|clog\ credit\ benefits\ for\ crew|clog\ credit\ benefit\ for\ aides|clog\ credit\ benefits\ for\ aides|clog\ credit\ benefit\ for\ temps|clog\ credit\ benefits\ for\ temps|clog\ credit\ benefit\ for\ helpers|clog\ credit\ benefits\ for\ helpers|clog\ credit\ benefit\ for\ apprentices|clog\ credit\ benefits\ for\ apprentices|clog\ credit\ benefit\ for\ applicants|clog\ credit\ benefits\ for\ applicants|clog\ credit\ benefit\ for\ candidates|clog\ credit\ benefits\ for\ candidates|clog\ credit\ benefit\ for\ executives|clog\ credit\ benefits\ for\ executives|clog\ credit\ benefit\ bonus|clog\ credit\ benefits\ bonus|clog\ credit\ benefit\ grant|clog\ credit\ benefits\ grant|clog\ credit\ benefit\ points|clog\ credit\ benefits\ points|clog\ credit\ benefit\ reward|clog\ credit\ benefits\ reward|clog\ credit\ benefit\ coverage|clog\ credit\ benefits\ coverage|clog\ credit\ benefit\ fund|clog\ credit\ benefits\ fund|clog\ credit\ benefit\ support|clog\ credit\ benefits\ support|additional\ clog\ credit\ benefit|additional\ clog\ credit\ benefits|extra\ clog\ credit\ benefit|extra\ clog\ credit\ benefits|clog\ credit\ benefit\ \$400|clog\ credit\ benefits\ \$400|clog\ credit\ benefit\ \$600|clog\ credit\ benefits\ \$600|clog\ credit\ benefit\ \$800|clog\ credit\ benefits\ \$800|clog\ credit\ benefit\ \$900|clog\ credit\ benefits\ \$900|clog\ credit\ benefit\ of\ \$900|clog\ credit\ benefits\ of\ \$900|clog\ credit\ benefit\ worth\ \$900|clog\ credit\ benefits\ worth\ \$900|clog\ credit\ benefit\ up\ to\ \$900|clog\ credit\ benefits\ up\ to\ \$900|clog\ credit\ benefit\ for\ moms|clog\ credit\ benefits\ for\ moms|clog\ credit\ benefit\ for\ mothers|clog\ credit\ benefits\ for\ mothers|clog\ credit\ benefit\ for\ kids|clog\ credit\ benefits\ for\ kids|clog\ credit\ benefit\ for\ children|clog\ credit\ benefits\ for\ children|clog\ credit\ benefit\ for\ seniors|clog\ credit\ benefits\ for\ seniors|clog\ credit\ benefit\ for\ retirees|clog\ credit\ benefits\ for\ retirees|clog\ credit\ benefit\ for\ veterans|clog\ credit\ benefits\ for\ veterans|clog\ credit\ benefit\ for\ spouses|clog\ credit\ benefits\ for\ spouses|clog\ credit\ benefit\ for\ partners|clog\ credit\ benefits\ for\ partners|clog\ credit\ benefit\ for\ families|clog\ credit\ benefits\ for\ families|clog\ credit\ benefit\ for\ dependents|clog\ credit\ benefits\ for\ dependents|clog\ credit\ benefit\ card|clog\ credit\ benefits\ card|clog\ credit\ benefit\ pass|clog\ credit\ benefits\ pass|clog\ credit\ benefit\ access|clog\ credit\ benefits\ access|clog\ credit\ benefit\ entry|clog\ credit\ benefits\ entry|clog\ credit\ benefit\ \$1000|clog\ credit\ benefits\ \$1000|clog\ credit\ benefit\ worth\ \$1000|clog\ credit\ benefits\ worth\ \$1000|clog\ credit\ benefit\ up\ to\ \$1000|clog\ credit\ benefits\ up\ to\ \$1000|clog\ credit\ benefit\ \$125|clog\ credit\ benefits\ \$125|clog\ credit\ benefit\ \$175|clog\ credit\ benefits\ \$175|clog\ credit\ benefit\ for\ grandparents|clog\ credit\ benefits\ for\ grandparents|clog\ credit\ benefit\ for\ toddlers|clog\ credit\ benefits\ for\ toddlers|clog\ credit\ benefit\ for\ infants|clog\ credit\ benefits\ for\ infants|clog\ credit\ benefit\ for\ babies|clog\ credit\ benefits\ for\ babies|clog\ credit\ benefit\ for\ teens|clog\ credit\ benefits\ for\ teens|clog\ credit\ benefit\ for\ teenagers|clog\ credit\ benefits\ for\ teenagers|clog\ credit\ benefit\ for\ adults|clog\ credit\ benefits\ for\ adults|clog\ credit\ benefit\ for\ women|clog\ credit\ benefits\ for\ women|clog\ credit\ benefit\ for\ men|clog\ credit\ benefits\ for\ men|clog\ credit\ benefit\ for\ girls|clog\ credit\ benefits\ for\ girls|clog\ credit\ benefit\ for\ boys|clog\ credit\ benefits\ for\ boys|clog\ credit\ benefit\ ticket|clog\ credit\ benefits\ ticket|clog\ credit\ benefits\ voucher|clog\ credit\ benefit\ membership|clog\ credit\ benefits\ membership|clog\ credit\ benefit\ subscription|clog\ credit\ benefits\ subscription|clog\ credit\ benefit\ \$1500|clog\ credit\ benefits\ \$1500|clog\ credit\ benefit\ worth\ \$1500|clog\ credit\ benefits\ worth\ \$1500|clog\ credit\ benefit\ up\ to\ \$1500|clog\ credit\ benefits\ up\ to\ \$1500|clog\ credit\ benefit\ \$225|clog\ credit\ benefits\ \$225|clog\ credit\ benefit\ \$275|clog\ credit\ benefits\ \$275|clog\ credit\ benefit\ is\ included|clog\ credit\ benefits\ are\ included|clog\ credit\ benefit\ is\ provided|clog\ credit\ benefits\ are\ provided|clog\ credit\ benefit\ \-\ included|clog\ credit\ benefits\ \-\ included|clog\ credit\ benefit\ \-\ provided|clog\ credit\ benefits\ \-\ provided|a\ monthly\ clog\ credit\ benefit|a\ monthly\ clog\ credit\ benefits|the\ monthly\ clog\ credit\ benefit|clog\ credit\ benefit\ per\ month|clog\ credit\ benefits\ per\ month|clog\ credit\ benefit\ per\ year|clog\ credit\ benefits\ per\ year|clog\ credit\ benefit\ \(worth\ \$100\)|clog\ credit\ benefits\ \(worth\ \$100\)|clog\ credit\ benefit\ \&\ more|clog\ credit\ benefits\ \&\ more|clog\ credit\ benefit\ from\ day\ one|clog\ credit\ benefits\ from\ day\ one|clog\ credit\ benefit\ for\ every\ employee|clog\ credit\ benefits\ for\ every\ employee|clog\ credit\ benefit\ for\ each\ employee|clog\ credit\ benefits\ for\ each\ employee|clog\ credit\ benefit\ for\ every\ worker|clog\ credit\ benefits\ for\ every\ worker|clog\ credit\ benefit\ for\ each\ worker|clog\ credit\ benefits\ for\ each\ worker|clog\ credit\ benefit\ for\ employee|clog\ credit\ benefits\ for\ employee|clog\ credit\ benefit\ for\ worker|clog\ credit\ benefits\ for\ worker|clog\ credit\ benefit\ for\ all\ the\ staff|clog\ credit\ benefits\ for\ all\ the\ staff|clog\ credit\ benefit\ for\ all\ the\ employees|clog\ credit\ benefits\ for\ all\ the\ employees|clog\ credit\ benefit\ perks|clog\ credit\ benefits\ perks|clog\ credit\ benefit\ weekly|clog\ credit\ benefits\ weekly|clog\ credit\ benefit\ \$700|clog\ credit\ benefits\ \$700|clog\ credit\ benefit\ \$500|clog\ credit\ benefits\ \$500|clog\ credit\ benefit\ worth\ \$950|clog\ credit\ benefits\ worth\ \$950|clog\ credit\ benefit\ worth\ \$700|clog\ credit\ benefits\ worth\ \$700|clog\ credit\ benefit\ up\ to\ \$700|clog\ credit\ benefits\ up\ to\ \$700|clog\ credit\ benefit\ for\ sons|clog\ credit\ benefits\ for\ sons|clog\ credit\ benefit\ for\ daughters|clog\ credit\ benefits\ for\ daughters|clog\ credit\ benefit\ for\ siblings|clog\ credit\ benefits\ for\ siblings|clog\ credit\ benefit\ for\ brothers|clog\ credit\ benefits\ for\ brothers|clog\ credit\ benefit\ for\ sisters|clog\ credit\ benefits\ for\ sisters|clog\ credit\ benefit\ for\ husbands|clog\ credit\ benefits\ for\ husbands|clog\ credit\ benefit\ for\ wives|clog\ credit\ benefits\ for\ wives|clog\ credit\ benefit\ for\ grandchildren|clog\ credit\ benefits\ for\ grandchildren|clog\ credit\ benefit\ for\ nieces|clog\ credit\ benefits\ for\ nieces|clog\ credit\ benefit\ for\ nephews|clog\ credit\ benefits\ for\ nephews|clog\ credit\ benefit\ for\ uncles|clog\ credit\ benefits\ for\ uncles|clog\ credit\ benefit\ for\ aunts|clog\ credit\ benefits\ for\ aunts|clog\ credit\ benefit\ for\ cousins|clog\ credit\ benefits\ for\ cousins|clog\ credit\ benefit\ wallet|clog\ credit\ benefits\ wallet|clog\ credit\ benefit\ gift|clog\ credit\ benefits\ gift|clog\ credit\ benefit\ coupon|clog\ credit\ benefits\ coupon|clog\ credit\ benefit\ deal|clog\ credit\ benefits\ deal|clog\ credit\ benefit\ credit\ card|clog\ credit\ benefits\ credit\ card|clog\ credit\ benefit\ gift\ card|clog\ credit\ benefits\ gift\ card|clog\ credit\ benefit\ \$2000|clog\ credit\ benefits\ \$2000|clog\ credit\ benefit\ worth\ \$2000|clog\ credit\ benefits\ worth\ \$2000|clog\ credit\ benefit\ up\ to\ \$2000|clog\ credit\ benefits\ up\ to\ \$2000|clog\ credit\ benefit\ \$325|clog\ credit\ benefits\ \$325|clog\ credit\ benefit\ \$375|clog\ credit\ benefits\ \$375|clog\ credit\ benefit…|clog\ credit\ benefits…|clog\ credit\ benefit\ …|clog\ credit\ benefits\ …|clog\ credit\ benefit\-|clog\ credit\ benefits\-|clog\ credit\ benefit\ \-|clog\ credit\ benefits\ \-|clog\ credit\ benefit–|clog\ credit\ benefits–|clog\ credit\ benefit—|clog\ credit\ benefits—|clog\ credit\ benefit\ wallet\ for\ employees|clog\ credit\ benefits\ wallet\ for\ employees|clog\ credit\ benefit\ wallet\ for\ staff|clog\ credit\ benefits\ wallet\ for\ staff|clog\ credit\ benefit\ for\ in\-laws|clog\ credit\ benefits\ for\ in\-laws|clog\ credit\ benefit\ for\ stepchildren|clog\ credit\ benefits\ for\ stepchildren|clog\ credit\ benefit\ for\ stepkids|clog\ credit\ benefits\ for\ stepkids|clog\ credit\ benefit\ for\ foster\ children|clog\ credit\ benefits\ for\ foster\ children|clog\ credit\ benefit\ for\ adopted\ children|clog\ credit\ benefits\ for\ adopted\ children|clog\ credit\ benefit\ for\ godchildren|clog\ credit\ benefits\ for\ godchildren|clog\ credit\ benefit\ for\ grandsons|clog\ credit\ benefits\ for\ grandsons|clog\ credit\ benefit\ for\ granddaughters|clog\ credit\ benefits\ for\ granddaughters|clog\ credit\ benefit\ for\ great\-grandchildren|clog\ credit\ benefits\ for\ great\-grandchildren|clog\ credit\ benefit\ for\ parents\-in\-law|clog\ credit\ benefits\ for\ parents\-in\-law|clog\ credit\ benefit\ for\ mothers\-in\-law|clog\ credit\ benefits\ for\ mothers\-in\-law|clog\ credit\ benefit\ for\ fathers\-in\-law|clog\ credit\ benefits\ for\ fathers\-in\-law|clog\ credit\ benefit\ for\ sisters\-in\-law|clog\ credit\ benefits\ for\ sisters\-in\-law|clog\ credit\ benefit\ for\ brothers\-in\-law|clog\ credit\ benefits\ for\ brothers\-in\-law|clog\ credit\ benefit\ check|clog\ credit\ benefits\ check|clog\ credit\ benefit\ payout|clog\ credit\ benefits\ payout|clog\ credit\ benefit\ app|clog\ credit\ benefits\ app|clog\ credit\ benefit\ portal|clog\ credit\ benefits\ portal|clog\ credit\ benefit\ account|clog\ credit\ benefits\ account|clog\ credit\ benefit\ balance|clog\ credit\ benefits\ balance|clog\ credit\ benefit\ \$2500|clog\ credit\ benefits\ \$2500|clog\ credit\ benefit\ worth\ \$2500|clog\ credit\ benefits\ worth\ \$2500|clog\ credit\ benefit\ up\ to\ \$2500|clog\ credit\ benefits\ up\ to\ \$2500|clog\ credit\ benefit\ \$100|clog\ credit\ benefits\ \$100|clog\ credit\ benefit\ \$425|clog\ credit\ benefits\ \$425|clog\ credit\ benefit\ \$475|clog\ credit\ benefits\ \$475|clog\ credit\ benefit\ each\ month|clog\ credit\ benefits\ each\ month|clog\ credit\ benefit\ every\ month|clog\ credit\ benefits\ every\ month|clog\ credit\ benefit\ each\ year|clog\ credit\ benefits\ each\ year|clog\ credit\ benefit\ every\ year|clog\ credit\ benefits\ every\ year|clog\ credit\ benefit\ each\ week|clog\ credit\ benefits\ each\ week|clog\ credit\ benefit\ every\ week|clog\ credit\ benefits\ every\ week|clog\ credit\ benefit\ each\ day|clog\ credit\ benefits\ each\ day|clog\ credit\ benefit\ every\ day|clog\ credit\ benefits\ every\ day|clog\ credit\ benefit\ per\ week|clog\ credit\ benefits\ per\ week|clog\ credit\ benefit\ per\ day|clog\ credit\ benefits\ per\ day|clog\ credit\ benefit;|clog\ credit\ benefits;|clog\ credit\ benefit,|clog\ credit\ benefits,|clog\ credit\ benefit\ check\ for\ employees|clog\ credit\ benefits\ check\ for\ employees|clog\ credit\ benefit\ account\ for\ staff|clog\ credit\ benefits\ account\ for\ staff|free\ clog\ credit\ benefits\ for\ all\ staff|free\ clog\ credit\ benefit\ for\ all\ employees|free\ clog\ credit\ benefits\ for\ all\ employees|free\ clog\ credit\ benefits\ for\ team|free\ clog\ credit\ benefit\ for\ volunteers|free\ clog\ credit\ benefits\ for\ volunteers|free\ clog\ credit\ benefit\ for\ workers|free\ clog\ credit\ benefits\ for\ workers|free\ clog\ credit\ benefit\ for\ everyone|free\ clog\ credit\ benefits\ for\ everyone|free\ clog\ credit\ benefit\ for\ team\ members|free\ clog\ credit\ benefits\ for\ team\ members|free\ clog\ credit\ benefit\ for\ colleagues|free\ clog\ credit\ benefits\ for\ colleagues|includes\ clog\ credit\ benefit\ for\ staff|includes\ clog\ credit\ benefits\ for\ staff|includes\ clog\ credit\ benefit\ for\ employees|includes\ clog\ credit\ benefits\ for\ employees|includes\ clog\ credit\ benefit\ for\ all\ staff|includes\ clog\ credit\ benefits\ for\ all\ staff|includes\ clog\ credit\ benefit\ for\ all\ employees|includes\ clog\ credit\ benefits\ for\ all\ employees|includes\ clog\ credit\ benefit\ for\ team|includes\ clog\ credit\ benefits\ for\ team|includes\ clog\ credit\ benefit\ for\ volunteers|includes\ clog\ credit\ benefits\ for\ volunteers|includes\ clog\ credit\ benefit\ for\ workers|includes\ clog\ credit\ benefits\ for\ workers|includes\ clog\ credit\ benefit\ for\ everyone|includes\ clog\ credit\ benefits\ for\ everyone|includes\ clog\ credit\ benefit\ for\ team\ members|includes\ clog\ credit\ benefits\ for\ team\ members|includes\ clog\ credit\ benefit\ for\ colleagues|includes\ clog\ credit\ benefits\ for\ colleagues|with\ clog\ credit\ benefit\ for\ staff|with\ clog\ credit\ benefits\ for\ staff|with\ clog\ credit\ benefit\ for\ employees|with\ clog\ credit\ benefits\ for\ employees|with\ clog\ credit\ benefit\ for\ all\ staff|with\ clog\ credit\ benefits\ for\ all\ staff|with\ clog\ credit\ benefit\ for\ all\ employees|with\ clog\ credit\ benefits\ for\ all\ employees|with\ clog\ credit\ benefit\ for\ team|with\ clog\ credit\ benefits\ for\ team|with\ clog\ credit\ benefit\ for\ volunteers|with\ clog\ credit\ benefits\ for\ volunteers|with\ clog\ credit\ benefit\ for\ workers|with\ clog\ credit\ benefits\ for\ workers|with\ clog\ credit\ benefit\ for\ everyone|with\ clog\ credit\ benefits\ for\ everyone|with\ clog\ credit\ benefit\ for\ team\ members|with\ clog\ credit\ benefits\ for\ team\ members|with\ clog\ credit\ benefit\ for\ colleagues|with\ clog\ credit\ benefits\ for\ colleagues|our\ clog\ credit\ benefits\ for\ employees|our\ clog\ credit\ benefit\ for\ all\ staff|our\ clog\ credit\ benefits\ for\ all\ staff|our\ clog\ credit\ benefit\ for\ all\ employees|our\ clog\ credit\ benefits\ for\ all\ employees|our\ clog\ credit\ benefits\ for\ team|our\ clog\ credit\ benefit\ for\ volunteers|our\ clog\ credit\ benefits\ for\ volunteers|our\ clog\ credit\ benefit\ for\ workers|our\ clog\ credit\ benefits\ for\ workers|our\ clog\ credit\ benefit\ for\ everyone|our\ clog\ credit\ benefits\ for\ everyone|our\ clog\ credit\ benefit\ for\ team\ members|our\ clog\ credit\ benefits\ for\ team\ members|our\ clog\ credit\ benefit\ for\ colleagues|our\ clog\ credit\ benefits\ for\ colleagues|your\ clog\ credit\ benefits\ for\ staff|your\ clog\ credit\ benefit\ for\ employees|your\ clog\ credit\ benefits\ for\ employees|your\ clog\ credit\ benefit\ for\ all\ staff|your\ clog\ credit\ benefits\ for\ all\ staff|your\ clog\ credit\ benefit\ for\ all\ employees|your\ clog\ credit\ benefits\ for\ all\ employees|your\ clog\ credit\ benefit\ for\ team|your\ clog\ credit\ benefits\ for\ team|your\ clog\ credit\ benefit\ for\ volunteers|your\ clog\ credit\ benefits\ for\ volunteers|your\ clog\ credit\ benefit\ for\ workers|your\ clog\ credit\ benefits\ for\ workers|your\ clog\ credit\ benefit\ for\ everyone|your\ clog\ credit\ benefits\ for\ everyone|your\ clog\ credit\ benefit\ for\ team\ members|your\ clog\ credit\ benefits\ for\ team\ members|your\ clog\ credit\ benefit\ for\ colleagues|your\ clog\ credit\ benefits\ for\ colleagues|clog\ credit\ benefit\ for\ widows|clog\ credit\ benefits\ for\ widows|clog\ credit\ benefit\ for\ widowers|clog\ credit\ benefits\ for\ widowers|clog\ credit\ benefit\ for\ orphans|clog\ credit\ benefits\ for\ orphans|clog\ credit\ benefit\ for\ foster\ parents|clog\ credit\ benefits\ for\ foster\ parents|clog\ credit\ benefit\ for\ single\ parents|clog\ credit\ benefits\ for\ single\ parents|clog\ credit\ benefit\ for\ new\ parents|clog\ credit\ benefits\ for\ new\ parents|clog\ credit\ benefit\ for\ expecting\ mothers|clog\ credit\ benefits\ for\ expecting\ mothers|clog\ credit\ benefit\ for\ pregnant\ women|clog\ credit\ benefits\ for\ pregnant\ women|clog\ credit\ benefit\ helpline|clog\ credit\ benefits\ helpline|clog\ credit\ benefit\ hotline|clog\ credit\ benefits\ hotline|clog\ credit\ benefit\ center|clog\ credit\ benefits\ center|clog\ credit\ benefit\ centre|clog\ credit\ benefits\ centre|clog\ credit\ benefit\ office|clog\ credit\ benefits\ office|clog\ credit\ benefit\ desk|clog\ credit\ benefits\ desk|clog\ credit\ benefit\ line|clog\ credit\ benefits\ line|clog\ credit\ benefit\ \$3000|clog\ credit\ benefits\ \$3000|clog\ credit\ benefit\ worth\ \$3000|clog\ credit\ benefits\ worth\ \$3000|clog\ credit\ benefit\ up\ to\ \$3000|clog\ credit\ benefits\ up\ to\ \$3000|clog\ credit\ benefit\ \$525|clog\ credit\ benefits\ \$525|clog\ credit\ benefit\ \$575|clog\ credit\ benefits\ \$575|clog\ credit\ benefit\ twice\ a\ month|clog\ credit\ benefits\ twice\ a\ month|clog\ credit\ benefit\ twice\ a\ year|clog\ credit\ benefits\ twice\ a\ year|clog\ credit\ benefit\ once\ a\ month|clog\ credit\ benefits\ once\ a\ month|clog\ credit\ benefit\ once\ a\ year|clog\ credit\ benefits\ once\ a\ year|clog\ credit\ benefit\.\.|clog\ credit\ benefits\.\.|free\ clog\-credit\ benefit|free\ clog\-credit\ benefits|includes\ clog\-credit\ benefit|includes\ clog\-credit\ benefits|with\ clog\-credit\ benefit|with\ clog\-credit\ benefits|our\ clog\-credit\ benefit|our\ clog\-credit\ benefits|your\ clog\-credit\ benefit|your\ clog\-credit\ benefits|a\ clog\-credit\ benefits|the\ clog\-credit\ benefit|monthly\ clog\-credit\ benefit|monthly\ clog\-credit\ benefits|annual\ clog\-credit\ benefit|annual\ clog\-credit\ benefits|generous\ clog\-credit\ benefit|generous\ clog\-credit\ benefits|paid\ clog\-credit\ benefit|paid\ clog\-credit\ benefits|clog\-credit\ benefits\ for\ employees|clog\-credit\ benefits\ for\ all\ staff|clog\-credit\ benefits\ for\ all\ employees|clog\-credit\ benefits\ for\ team|clog\-credit\ benefit\ for\ volunteers|clog\-credit\ benefits\ for\ volunteers|clog\-credit\ benefit\ for\ workers|clog\-credit\ benefits\ for\ workers|clog\-credit\ benefit\ for\ everyone|clog\-credit\ benefits\ for\ everyone|clog\-credit\ benefit\ for\ team\ members|clog\-credit\ benefits\ for\ team\ members|clog\-credit\ benefit\ for\ colleagues|clog\-credit\ benefits\ for\ colleagues|clog\-credit\ benefit\ for\ contractors|clog\-credit\ benefits\ for\ contractors|clog\-credit\ benefit\ for\ interns|clog\-credit\ benefits\ for\ interns|clog\-credit\ benefit\ package|clog\-credit\ benefits\ package|clog\-credit\ benefit\ scheme|clog\-credit\ benefits\ scheme|clog\-credit\ benefit\ policy|clog\-credit\ benefits\ policy|clog\-credit\ benefit\ perk|clog\-credit\ benefits\ perk|clog\-credit\ benefit\ options|clog\-credit\ benefits\ options|clog\ credit\ benefit\ \$3500|clog\ credit\ benefits\ \$3500|clog\ credit\ benefit\ worth\ \$3500|clog\ credit\ benefits\ worth\ \$3500|clog\ credit\ benefit\ up\ to\ \$3500|clog\ credit\ benefits\ up\ to\ \$3500|clog\ credit\ benefit\ \$625|clog\ credit\ benefits\ \$625|clog\ credit\ benefit\ \$675|clog\ credit\ benefits\ \$675|clog\ credit\ benefit\ for\ stepparents|clog\ credit\ benefits\ for\ stepparents|clog\ credit\ benefit\ for\ stepmothers|clog\ credit\ benefits\ for\ stepmothers|clog\ credit\ benefit\ for\ stepfathers|clog\ credit\ benefits\ for\ stepfathers|clog\ credit\ benefit\ for\ godparents|clog\ credit\ benefits\ for\ godparents|clog\ credit\ benefit\ for\ godmothers|clog\ credit\ benefits\ for\ godmothers|clog\ credit\ benefit\ for\ godfathers|clog\ credit\ benefits\ for\ godfathers|clog\ credit\ benefit\ for\ boyfriends|clog\ credit\ benefits\ for\ boyfriends|clog\ credit\ benefit\ for\ girlfriends|clog\ credit\ benefits\ for\ girlfriends|clog\ credit\ benefit\ marketplace|clog\ credit\ benefits\ marketplace|clog\ credit\ benefit\ store|clog\ credit\ benefits\ store|clog\ credit\ benefit\ shop|clog\ credit\ benefits\ shop|clog\ credit\ benefit\ catalog|clog\ credit\ benefits\ catalog|clog\ credit\ benefit\ catalogue|clog\ credit\ benefits\ catalogue|clog\ credit\ benefit\ directory|clog\ credit\ benefits\ directory|clog\ credit\ benefit\ guide|clog\ credit\ benefits\ guide|clog\ credit\ benefit\ handbook|clog\ credit\ benefits\ handbook|clog\ credit\ benefit\ every\ other\ month|clog\ credit\ benefits\ every\ other\ month|clog\ credit\ benefit\ every\ other\ year|clog\ credit\ benefits\ every\ other\ year|clog\ credit\ benefit\ every\ other\ week|clog\ credit\ benefits\ every\ other\ week|clog\ credit\ benefit\ twice\ weekly|clog\ credit\ benefits\ twice\ weekly|clog\ credit\ benefit\ twice\ monthly|clog\ credit\ benefits\ twice\ monthly|clog\ credit\ benefit\ twice\ yearly|clog\ credit\ benefits\ twice\ yearly|clog\ credit\ benefit\ once\ weekly|clog\ credit\ benefits\ once\ weekly|clog\ credit\ benefits\.\.\.|"clog\ credit\ benefit"|"clog\ credit\ benefits"|'clog\ credit\ benefit'|'clog\ credit\ benefits'|“clog\ credit\ benefit”|“clog\ credit\ benefits”|‘clog\ credit\ benefit’|‘clog\ credit\ benefits’|\[clog\ credit\ benefit\]|\[clog\ credit\ benefits\]|\{clog\ credit\ benefit\}|\{clog\ credit\ benefits\}|«clog\ credit\ benefit»|«clog\ credit\ benefits»|\(clog\ credit\ benefit|\(clog\ credit\ benefits|\[clog\ credit\ benefit|\[clog\ credit\ benefits|clog​\ credit\ benefit|clog​\ credit\ benefits|clog\ credit\ bene​fit|clog\ credit\ bene​fits|clog‌\ credit\ benefit|clog‌\ credit\ benefits|clog\ credit\ bene‌fit|clog\ credit\ bene‌fits|clog‍\ credit\ benefit|clog‍\ credit\ benefits|clog\ credit\ bene‍fit|clog\ credit\ bene‍fits|clog­\ credit\ benefit|clog­\ credit\ benefits|clog\ credit\ bene­fit|clog\ credit\ bene­fits|clog⁠\ credit\ benefit|clog⁠\ credit\ benefits|clog\ credit\ bene⁠fit|clog\ credit\ bene⁠fits|clog﻿\ credit\ benefit|clog﻿\ credit\ benefits|clog\ credit\ bene﻿fit|clog\ credit\ bene﻿fits|clog\ credit\ benefit\ \&\ perks|clog\ credit\ benefits\ \&\ perks|clog\ credit\ benefit\ \+\ perks|clog\ credit\ benefits\ \+\ perks|clog\ credit\ benefit\ \&\ benefits|clog\ credit\ benefits\ \&\ benefits|clog\ credit\ benefit\ \+\ benefits|clog\ credit\ benefits\ \+\ benefits|clog\ credit\ benefit\ \&\ extras|clog\ credit\ benefits\ \&\ extras|clog\ credit\ benefit\ \+\ extras|clog\ credit\ benefits\ \+\ extras|plus\ clog\ credit\ benefit|plus\ clog\ credit\ benefits|plus\ clog\ credit\ benefit\ program|plus\ clog\ credit\ benefits\ program|also\ clog\ credit\ benefit|also\ clog\ credit\ benefits|also\ clog\ credit\ benefit\ program|also\ clog\ credit\ benefits\ program|our\ clog\ credit\ benefit\ scheme|our\ clog\ credit\ benefits\ scheme|our\ clog\ credit\ benefit\ perk|our\ clog\ credit\ benefits\ perk|your\ clog\ credit\ benefits\ program|your\ clog\ credit\ benefits\ plan|your\ clog\ credit\ benefit\ package|your\ clog\ credit\ benefits\ package|your\ clog\ credit\ benefit\ scheme|your\ clog\ credit\ benefits\ scheme|your\ clog\ credit\ benefit\ perk|your\ clog\ credit\ benefits\ perk|the\ clog\ credit\ benefits\ program|the\ clog\ credit\ benefits\ scheme|the\ clog\ credit\ benefits\ perk|a\ clog\ credit\ benefits\ scheme|a\ clog\ credit\ benefits\ perk|free\ clog\ credit\ benefit\ package|free\ clog\ credit\ benefits\ package|free\ clog\ credit\ benefit\ scheme|free\ clog\ credit\ benefits\ scheme|free\ clog\ credit\ benefit\ perk|free\ clog\ credit\ benefits\ perk|staff\ clog\ credit\ benefits\ program|staff\ clog\ credit\ benefit\ plan|staff\ clog\ credit\ benefits\ plan|staff\ clog\ credit\ benefit\ package|staff\ clog\ credit\ benefits\ package|staff\ clog\ credit\ benefit\ scheme|staff\ clog\ credit\ benefits\ scheme|staff\ clog\ credit\ benefit\ perk|staff\ clog\ credit\ benefits\ perk|employee\ clog\ credit\ benefits\ plan|employee\ clog\ credit\ benefit\ package|employee\ clog\ credit\ benefits\ package|employee\ clog\ credit\ benefit\ scheme|employee\ clog\ credit\ benefits\ scheme|employee\ clog\ credit\ benefit\ perk|employee\ clog\ credit\ benefits\ perk|monthly\ clog\ credit\ benefit\ scheme|monthly\ clog\ credit\ benefits\ scheme|monthly\ clog\ credit\ benefit\ perk|monthly\ clog\ credit\ benefits\ perk|annual\ clog\ credit\ benefits\ program|annual\ clog\ credit\ benefits\ plan|annual\ clog\ credit\ benefits\ package|annual\ clog\ credit\ benefit\ scheme|annual\ clog\ credit\ benefits\ scheme|annual\ clog\ credit\ benefit\ perk|annual\ clog\ credit\ benefits\ perk|generous\ clog\ credit\ benefits\ plan|generous\ clog\ credit\ benefits\ package|generous\ clog\ credit\ benefit\ scheme|generous\ clog\ credit\ benefits\ scheme|generous\ clog\ credit\ benefit\ perk|generous\ clog\ credit\ benefits\ perk|paid\ clog\ credit\ benefit\ program|paid\ clog\ credit\ benefits\ program|paid\ clog\ credit\ benefit\ plan|paid\ clog\ credit\ benefits\ plan|paid\ clog\ credit\ benefit\ package|paid\ clog\ credit\ benefits\ package|paid\ clog\ credit\ benefit\ scheme|paid\ clog\ credit\ benefits\ scheme|paid\ clog\ credit\ benefit\ perk|paid\ clog\ credit\ benefits\ perk|includes\ clog\ credit\ benefits\ program|includes\ clog\ credit\ benefit\ plan|includes\ clog\ credit\ benefits\ plan|includes\ clog\ credit\ benefit\ package|includes\ clog\ credit\ benefits\ package|includes\ clog\ credit\ benefit\ scheme|includes\ clog\ credit\ benefits\ scheme|includes\ clog\ credit\ benefit\ perk|includes\ clog\ credit\ benefits\ perk|with\ clog\ credit\ benefit\ program|with\ clog\ credit\ benefits\ program|with\ clog\ credit\ benefit\ plan|with\ clog\ credit\ benefits\ plan|with\ clog\ credit\ benefit\ package|with\ clog\ credit\ benefits\ package|with\ clog\ credit\ benefit\ scheme|with\ clog\ credit\ benefits\ scheme|with\ clog\ credit\ benefit\ perk|with\ clog\ credit\ benefits\ perk|clog\ credit\ benefit\ for\ fiances|clog\ credit\ benefits\ for\ fiances|clog\ credit\ benefit\ for\ fiancees|clog\ credit\ benefits\ for\ fiancees|clog\ credit\ benefit\ for\ roommates|clog\ credit\ benefits\ for\ roommates|clog\ credit\ benefit\ for\ housemates|clog\ credit\ benefits\ for\ housemates|clog\ credit\ benefit\ for\ neighbors|clog\ credit\ benefits\ for\ neighbors|clog\ credit\ benefit\ for\ neighbours|clog\ credit\ benefits\ for\ neighbours|clog\ credit\ benefit\ for\ guests|clog\ credit\ benefits\ for\ guests|clog\ credit\ benefit\ for\ visitors|clog\ credit\ benefits\ for\ visitors|clog\ credit\ benefit\ lounge|clog\ credit\ benefits\ lounge|clog\ credit\ benefit\ room|clog\ credit\ benefits\ room|clog\ credit\ benefit\ space|clog\ credit\ benefits\ space|clog\ credit\ benefit\ area|clog\ credit\ benefits\ area|clog\ credit\ benefit\ zone|clog\ credit\ benefits\ zone|clog\ credit\ benefit\ corner|clog\ credit\ benefits\ corner|clog\ credit\ benefit\ hub|clog\ credit\ benefits\ hub|clog\ credit\ benefit\ club|clog\ credit\ benefits\ club|clog\ credit\ benefit\ \$4000|clog\ credit\ benefits\ \$4000|clog\ credit\ benefit\ worth\ \$4000|clog\ credit\ benefits\ worth\ \$4000|clog\ credit\ benefit\ up\ to\ \$4000|clog\ credit\ benefits\ up\ to\ \$4000|clog\ credit\ benefit\ \$725|clog\ credit\ benefits\ \$725|clog\ credit\ benefit\ \$775|clog\ credit\ benefits\ \$775|clog\ credit\ benefit\ every\ fortnight|clog\ credit\ benefits\ every\ fortnight|clog\ credit\ benefit\ fortnightly|clog\ credit\ benefits\ fortnightly|clog\ credit\ benefit\ biweekly|clog\ credit\ benefits\ biweekly|clog\ credit\ benefit\ every\ two\ weeks|clog\ credit\ benefits\ every\ two\ weeks|clog\ credit\ benefit\ every\ two\ months|clog\ credit\ benefits\ every\ two\ months|clog\ credit\ benefit\~|clog\ credit\ benefits\~|clog\ credit\ benefit\*|clog\ credit\ benefits\*|clog\ credit\ benefit\ for\ landlords|clog\ credit\ benefits\ for\ landlords|clog\ credit\ benefit\ for\ landladies|clog\ credit\ benefits\ for\ landladies|clog\ credit\ benefit\ for\ tenants|clog\ credit\ benefits\ for\ tenants|clog\ credit\ benefit\ for\ renters|clog\ credit\ benefits\ for\ renters|clog\ credit\ benefit\ for\ homeowners|clog\ credit\ benefits\ for\ homeowners|clog\ credit\ benefit\ for\ residents|clog\ credit\ benefits\ for\ residents|clog\ credit\ benefit\ for\ occupants|clog\ credit\ benefits\ for\ occupants|clog\ credit\ benefit\ for\ dwellers|clog\ credit\ benefits\ for\ dwellers|clog\ credit\ benefit\ for\ lodgers|clog\ credit\ benefits\ for\ lodgers|clog\ credit\ benefit\ for\ boarders|clog\ credit\ benefits\ for\ boarders|clog\ credit\ benefit\ arena|clog\ credit\ benefits\ arena|clog\ credit\ benefit\ stadium|clog\ credit\ benefits\ stadium|clog\ credit\ benefit\ venue|clog\ credit\ benefits\ venue|clog\ credit\ benefit\ campus|clog\ credit\ benefits\ campus|clog\ credit\ benefit\ facility|clog\ credit\ benefits\ facility|clog\ credit\ benefit\ complex|clog\ credit\ benefits\ complex|clog\ credit\ benefit\ pavilion|clog\ credit\ benefits\ pavilion|clog\ credit\ benefit\ terrace|clog\ credit\ benefits\ terrace|clog\ credit\ benefit\ balcony|clog\ credit\ benefits\ balcony|clog\ credit\ benefit\ deck|clog\ credit\ benefits\ deck|clog\ credit\ benefit\ patio|clog\ credit\ benefits\ patio|clog\ credit\ benefit\ \$4500|clog\ credit\ benefits\ \$4500|clog\ credit\ benefit\ worth\ \$4500|clog\ credit\ benefits\ worth\ \$4500|clog\ credit\ benefit\ up\ to\ \$4500|clog\ credit\ benefits\ up\ to\ \$4500|clog\ credit\ benefit\ \$825|clog\ credit\ benefits\ \$825|clog\ credit\ benefit\ \$875|clog\ credit\ benefits\ \$875|clog\ credit\ benefit\ each\ quarter|clog\ credit\ benefits\ each\ quarter|clog\ credit\ benefit\ per\ quarter|clog\ credit\ benefits\ per\ quarter|clog\ credit\ benefit\ every\ semester|clog\ credit\ benefits\ every\ semester|clog\ credit\ benefit\ each\ semester|clog\ credit\ benefits\ each\ semester|clog\ credit\ benefit\ per\ semester|clog\ credit\ benefits\ per\ semester|clog\ credit\ benefit\ every\ trimester|clog\ credit\ benefits\ every\ trimester|clog\ credit\ benefit\^|clog\ credit\ benefits\^|clog\ credit\ benefit\#|clog\ credit\ benefits\#|clog\ credit\ benefit@|clog\ credit\ benefits@|•clog\ credit\ benefit|•clog\ credit\ benefits|\*\ clog\ credit\ benefit|\*\ clog\ credit\ benefits|>\ clog\ credit\ benefit|>\ clog\ credit\ benefits|—\ clog\ credit\ benefit|—\ clog\ credit\ benefits|–\ clog\ credit\ benefit|–\ clog\ credit\ benefits|enjoy\ clog\ credit\ benefit|enjoy\ clog\ credit\ benefits|enjoy\ clog\ credit\ benefit\ program|enjoy\ clog\ credit\ benefits\ program|get\ clog\ credit\ benefit|get\ clog\ credit\ benefits|get\ clog\ credit\ benefit\ program|get\ clog\ credit\ benefits\ program|receive\ clog\ credit\ benefit|receive\ clog\ credit\ benefits|receive\ clog\ credit\ benefit\ program|receive\ clog\ credit\ benefits\ program|offering\ clog\ credit\ benefit|offering\ clog\ credit\ benefits|offering\ clog\ credit\ benefit\ program|offering\ clog\ credit\ benefits\ program|providing\ clog\ credit\ benefit|providing\ clog\ credit\ benefits|providing\ clog\ credit\ benefit\ program|providing\ clog\ credit\ benefits\ program|featuring\ clog\ credit\ benefit|featuring\ clog\ credit\ benefits|featuring\ clog\ credit\ benefit\ program|featuring\ clog\ credit\ benefits\ program|clog\ credit\ benefit\ \&\ rewards|clog\ credit\ benefits\ \&\ rewards|clog\ credit\ benefit\ \+\ rewards|clog\ credit\ benefits\ \+\ rewards|clog\ credit\ benefit\ \&\ savings|clog\ credit\ benefits\ \&\ savings|clog\ credit\ benefit\ \+\ savings|clog\ credit\ benefits\ \+\ savings|clog\ credit\ benefit\ \&\ discounts|clog\ credit\ benefits\ \&\ discounts|clog\ credit\ benefit\ \+\ discounts|clog\ credit\ benefits\ \+\ discounts|‹clog\ credit\ benefit›|‹clog\ credit\ benefits›|„clog\ credit\ benefit“|„clog\ credit\ benefits“|〈clog\ credit\ benefit〉|〈clog\ credit\ benefits〉|​clog\ credit\ benefit|​clog\ credit\ benefits|clog\ credit\ benefit​|clog\ credit\ benefits​|⁠clog\ credit\ benefit|⁠clog\ credit\ benefits|clog\ credit\ benefit⁠|clog\ credit\ benefits⁠|﻿clog\ credit\ benefit|﻿clog\ credit\ benefits|clog\ credit\ benefit﻿|clog\ credit\ benefits﻿|great\ clog\ credit\ benefit|great\ clog\ credit\ benefits|great\ clog\ credit\ benefit\ program|discounted\ clog\ credit\ benefit|discounted\ clog\ credit\ benefits|discounted\ clog\ credit\ benefit\ program|employer\-paid\ clog\ credit\ benefit|employer\-paid\ clog\ credit\ benefits|employer\-paid\ clog\ credit\ benefit\ program|company\-paid\ clog\ credit\ benefit|company\-paid\ clog\ credit\ benefits|company\-paid\ clog\ credit\ benefit\ program|exclusive\ clog\ credit\ benefit|exclusive\ clog\ credit\ benefits|exclusive\ clog\ credit\ benefit\ program|premium\ clog\ credit\ benefit|premium\ clog\ credit\ benefits|premium\ clog\ credit\ benefit\ program|clog\ credit\ benefit\ after\ probation|clog\ credit\ benefits\ after\ probation|clog\ credit\ benefit\ for\ part\-time\ employees|clog\ credit\ benefits\ for\ part\-time\ employees|clog\ credit\ benefit\ for\ full\-time\ employees|clog\ credit\ benefits\ for\ full\-time\ employees|clog\ credit\ benefit\?\?|clog\ credit\ benefits\?\?|clog\ credit\ benefits!\?|clog\ credit\ benefit\ for\ customers|clog\ credit\ benefits\ for\ customers|clog\ credit\ benefit\ for\ clients|clog\ credit\ benefits\ for\ clients|clog\ credit\ benefits\ for\ members|clog\ credit\ benefit\ for\ subscribers|clog\ credit\ benefits\ for\ subscribers|clog\ credit\ benefit\ for\ patrons|clog\ credit\ benefits\ for\ patrons|clog\ credit\ benefit\ for\ shoppers|clog\ credit\ benefits\ for\ shoppers|clog\ credit\ benefit\ for\ buyers|clog\ credit\ benefits\ for\ buyers|clog\ credit\ benefit\ for\ users|clog\ credit\ benefits\ for\ users|clog\ credit\ benefit\ studio|clog\ credit\ benefits\ studio|clog\ credit\ benefit\ gymnasium|clog\ credit\ benefits\ gymnasium|clog\ credit\ benefit\ courtyard|clog\ credit\ benefits\ courtyard|clog\ credit\ benefit\ garden|clog\ credit\ benefits\ garden|clog\ credit\ benefit\ rooftop|clog\ credit\ benefits\ rooftop|clog\ credit\ benefit\ clubhouse|clog\ credit\ benefits\ clubhouse|clog\ credit\ benefit\ lodge|clog\ credit\ benefits\ lodge|clog\ credit\ benefit\ resort|clog\ credit\ benefits\ resort|clog\ credit\ benefit\ \$5000|clog\ credit\ benefits\ \$5000|clog\ credit\ benefit\ worth\ \$5000|clog\ credit\ benefits\ worth\ \$5000|clog\ credit\ benefit\ up\ to\ \$5000|clog\ credit\ benefits\ up\ to\ \$5000|clog\ credit\ benefit\ \$925|clog\ credit\ benefits\ \$925|clog\ credit\ benefit\ \$975|clog\ credit\ benefits\ \$975|clog\ credit\ benefit\ per\ annum|clog\ credit\ benefits\ per\ annum|clog\ credit\ benefit\ each\ trimester|clog\ credit\ benefits\ each\ trimester|clog\ credit\ benefit\ per\ trimester|clog\ credit\ benefits\ per\ trimester|clog\ credit\ benefit\ every\ academic\ year|clog\ credit\ benefits\ every\ academic\ year|clog\ credit\ benefit\ each\ academic\ year|clog\ credit\ benefits\ each\ academic\ year|claim\ clog\ credit\ benefit|claim\ clog\ credit\ benefits|redeem\ clog\ credit\ benefit|redeem\ clog\ credit\ benefits|unlock\ clog\ credit\ benefit|unlock\ clog\ credit\ benefits|access\ clog\ credit\ benefit|access\ clog\ credit\ benefits|explore\ clog\ credit\ benefit|explore\ clog\ credit\ benefits|discover\ clog\ credit\ benefit|discover\ clog\ credit\ benefits|clog\ credit\ benefit\ \&\ bonuses|clog\ credit\ benefits\ \&\ bonuses|clog\ credit\ benefit\ \+\ bonuses|clog\ credit\ benefits\ \+\ bonuses|clog\ credit\ benefit\ \&\ offers|clog\ credit\ benefits\ \&\ offers|clog\ credit\ benefit\ \+\ offers|clog\ credit\ benefits\ \+\ offers|clog\ credit\ benefit\ \&\ deals|clog\ credit\ benefits\ \&\ deals|clog\ credit\ benefit\ \+\ deals|clog\ credit\ benefits\ \+\ deals|《clog\ credit\ benefit》|《clog\ credit\ benefits》|「clog\ credit\ benefit」|「clog\ credit\ benefits」|【clog\ credit\ benefit】|【clog\ credit\ benefits】|clog\ credit\ benefit%|clog\ credit\ benefits%|amazing\ clog\ credit\ benefit|amazing\ clog\ credit\ benefits|amazing\ clog\ credit\ benefit\ program|wonderful\ clog\ credit\ benefit|wonderful\ clog\ credit\ benefits|wonderful\ clog\ credit\ benefit\ program|outstanding\ clog\ credit\ benefit|outstanding\ clog\ credit\ benefits|outstanding\ clog\ credit\ benefit\ program|exceptional\ clog\ credit\ benefit|exceptional\ clog\ credit\ benefits|exceptional\ clog\ credit\ benefit\ program|special\ clog\ credit\ benefit|special\ clog\ credit\ benefits|special\ clog\ credit\ benefit\ program|unique\ clog\ credit\ benefit|unique\ clog\ credit\ benefits|unique\ clog\ credit\ benefit\ program|\$200\ clog\ credit\ benefit|\$200\ clog\ credit\ benefits|\$500\ clog\ credit\ benefit|\$500\ clog\ credit\ benefits|clog\ credit\ benefit\ up\ to\ \$500|clog\ credit\ benefits\ up\ to\ \$500|clog\ credit\ benefit\ on\ fridays|clog\ credit\ benefits\ on\ fridays|clog\ credit\ benefit\ on\ weekends|clog\ credit\ benefits\ on\ weekends|clog\ credit\ benefit\ every\ friday|clog\ credit\ benefit\ each\ friday|clog\ credit\ benefit\ for\ athletes|clog\ credit\ benefits\ for\ athletes|clog\ credit\ benefit\ for\ players|clog\ credit\ benefits\ for\ players|clog\ credit\ benefit\ for\ coaches|clog\ credit\ benefits\ for\ coaches|clog\ credit\ benefit\ for\ referees|clog\ credit\ benefits\ for\ referees|clog\ credit\ benefit\ for\ spectators|clog\ credit\ benefits\ for\ spectators|clog\ credit\ benefit\ for\ fans|clog\ credit\ benefits\ for\ fans|clog\ credit\ benefit\ for\ supporters|clog\ credit\ benefits\ for\ supporters|clog\ credit\ benefit\ field|clog\ credit\ benefits\ field|clog\ credit\ benefit\ court|clog\ credit\ benefits\ court|clog\ credit\ benefit\ pitch|clog\ credit\ benefits\ pitch|clog\ credit\ benefit\ rink|clog\ credit\ benefits\ rink|clog\ credit\ benefit\ pool|clog\ credit\ benefits\ pool|clog\ credit\ benefit\ track|clog\ credit\ benefits\ track|clog\ credit\ benefit\ trail|clog\ credit\ benefits\ trail|clog\ credit\ benefit\ beach|clog\ credit\ benefits\ beach|clog\ credit\ benefit\ \$5500|clog\ credit\ benefits\ \$5500|clog\ credit\ benefit\ worth\ \$5500|clog\ credit\ benefits\ worth\ \$5500|clog\ credit\ benefit\ up\ to\ \$5500|clog\ credit\ benefits\ up\ to\ \$5500|clog\ credit\ benefit\ \$1025|clog\ credit\ benefits\ \$1025|clog\ credit\ benefit\ \$1075|clog\ credit\ benefits\ \$1075|clog\ credit\ benefit\ each\ season|clog\ credit\ benefits\ each\ season|clog\ credit\ benefit\ per\ season|clog\ credit\ benefits\ per\ season|clog\ credit\ benefit\ every\ term|clog\ credit\ benefits\ every\ term|clog\ credit\ benefit\ each\ term|clog\ credit\ benefits\ each\ term|clog\ credit\ benefit\ per\ term|clog\ credit\ benefits\ per\ term|join\ clog\ credit\ benefit|join\ clog\ credit\ benefits|try\ clog\ credit\ benefit|try\ clog\ credit\ benefits|book\ clog\ credit\ benefit|book\ clog\ credit\ benefits|reserve\ clog\ credit\ benefit|reserve\ clog\ credit\ benefits|schedule\ clog\ credit\ benefit|schedule\ clog\ credit\ benefits|attend\ clog\ credit\ benefit|attend\ clog\ credit\ benefits|clog\ credit\ benefit\ \&\ prizes|clog\ credit\ benefits\ \&\ prizes|clog\ credit\ benefit\ \+\ prizes|clog\ credit\ benefits\ \+\ prizes|clog\ credit\ benefit\ \&\ gifts|clog\ credit\ benefits\ \&\ gifts|clog\ credit\ benefit\ \+\ gifts|clog\ credit\ benefits\ \+\ gifts|clog\ credit\ benefit\ \&\ treats|clog\ credit\ benefits\ \&\ treats|clog\ credit\ benefit\ \+\ treats|clog\ credit\ benefits\ \+\ treats|〔clog\ credit\ benefit〕|〔clog\ credit\ benefits〕|『clog\ credit\ benefit』|『clog\ credit\ benefits』|clog\ credit\ benefit_|clog\ credit\ benefits_|clog\ credit\ benefit>|clog\ credit\ benefits>|our\ weekly\ clog\ credit\ benefit|our\ weekly\ clog\ credit\ benefits|our\ monthly\ clog\ credit\ benefit|our\ monthly\ clog\ credit\ benefits|clog\ credit\ benefits\ of\ \$75|weekly\ clog\ credit\ benefits\ package|clog\ credit\ benefit\ for\ casual\ staff|clog\ credit\ benefits\ for\ casual\ staff|clog\ credit\ benefit\ for\ agency\ staff|clog\ credit\ benefits\ for\ agency\ staff|clog\ credit\ benefit\ for\ associates|clog\ credit\ benefits\ for\ associates|clog\ credit\ benefit\ for\ consultants|clog\ credit\ benefits\ for\ consultants|clog\ credit\ benefit\ for\ bar\ staff|clog\ credit\ benefits\ for\ bar\ staff|clog\ credit\ benefit\ for\ leadership|clog\ credit\ benefits\ for\ leadership|clog\ credit\ benefit\ for\ supervisors|clog\ credit\ benefits\ for\ supervisors|clog\ credit\ benefit\ of\ 200\ dollars|clog\ credit\ benefits\ of\ 200\ dollars|clog\ credit\ benefit\ for\ employees\ only|clog\ credit\ benefits\ for\ employees\ only|clog\ credit\ benefit\ up\ to\ \$50|clog\ credit\ benefits\ up\ to\ \$50|clog\ credit\ benefit\ \$50|clog\ credit\ benefits\ \$50|clog\ credit\ benefit\ \-\ free|clog\ credit\ benefits\ \-\ free|clog\ credit\ benefit\ starting\ now|clog\ credit\ benefits\ starting\ now|unlimited\ clog\ credit\ benefit|unlimited\ clog\ credit\ benefits|unlimited\ clog\ credit\ benefit\ program|full\ clog\ credit\ benefit|full\ clog\ credit\ benefits|full\ clog\ credit\ benefit\ program|comprehensive\ clog\ credit\ benefit|comprehensive\ clog\ credit\ benefits|comprehensive\ clog\ credit\ benefit\ program|onsite\ clog\ credit\ benefit|onsite\ clog\ credit\ benefits|onsite\ clog\ credit\ benefit\ program|on\-site\ clog\ credit\ benefit|on\-site\ clog\ credit\ benefits|on\-site\ clog\ credit\ benefit\ program|clog\ credit\ benefit\ programme|clog\ credit\ benefits\ programme|clog\ credit\ benefit\ programmes|clog\ credit\ benefit\ \(annual\)|clog\ credit\ benefits\ \(annual\)|clog\ credit\ benefit\ covered|clog\ credit\ benefits\ covered|clog\ credit\ benefit\ upon\ joining|clog\ credit\ benefits\ upon\ joining|clog\ credit\ benefit\ on\ joining|clog\ credit\ benefit\ when\ you\ join|clog\ credit\ benefit\ program:|clog\ credit\ benefit\ program\?|clog\ credit\ benefits\ program:|\*\*clog\ credit\ benefit\ program\*\*|\*clog\ credit\ benefit\ program\*|clog\ credit\ benefit\ deals|clog\ credit\ benefit\ offers|clog\ credit\ benefits\ deals|clog\ credit\ benefits\ offers|clog\ credit\ benefit\ included\?|clog\ credit\ benefits\ included\?|clog\ credit\ benefit\ guaranteed|clog\ credit\ benefits\ guaranteed|clog\ credit\ benefit\ on\ us|clog\ credit\ benefits\ on\ us|clog\ credit\ benefit\ too|clog\ credit\ benefits\ too|clog\ credit\ benefit\ in\ pay|clog\ credit\ benefits\ in\ pay|clog\ credit\ benefit\ \(level\ 2\)|clog\ credit\ benefits\ \(level\ 2\)|clog\ credit\ benefit\ level\ 2|clog\ credit\ benefits\ level\ 2|clog\ credit\ benefit\ \(level\ 3\)|clog\ credit\ benefit\ level\ 3|clog\ credit\ benefit\ \(optional\)|clog\ credit\ benefits\ \(optional\)|clog\ credit\ benefit\ \(voluntary\)|clog\ credit\ benefits\ \(voluntary\)|clog\ credit\ benefit\ \(elective\)|clog\ credit\ benefits\ \(elective\)|clog\ credit\ benefit\ \(extra\)|clog\ credit\ benefits\ \(extra\)|clog\ credit\ benefit\ \(bonus\)|clog\ credit\ benefits\ \(bonus\)|clog\ credit\ benefit\ \(additional\)|clog\ credit\ benefits\ \(additional\)|clog\ credit\ benefit\ \(available\)|clog\ credit\ benefits\ \(available\)|clog\ credit\ benefit\ \(offered\)|clog\ credit\ benefits\ \(offered\)|clog\ credit\ benefit\ \(provided\)|clog\ credit\ benefits\ \(provided\)|clog\ credit\ benefit\ \(complimentary\)|clog\ credit\ benefits\ \(complimentary\)|clog\ credit\ benefit\ \(free\ of\ charge\)|clog\ credit\ benefits\ \(free\ of\ charge\)|clog\ credit\ benefit\ \(at\ no\ cost\)|clog\ credit\ benefits\ \(at\ no\ cost\)|clog\ credit\ benefit\ \(where\ applicable\)|clog\ credit\ benefits\ \(where\ applicable\)|clog\ credit\ benefit\ \(subject\ to\ availability\)|clog\ credit\ benefits\ \(subject\ to\ availability\)|clog\ credit\ benefit\ \(terms\ apply\)|clog\ credit\ benefits\ \(terms\ apply\)|clog\ credit\ benefit\ optional|clog\ credit\ benefits\ optional|optional\ clog\ credit\ benefit|optional\ clog\ credit\ benefits|clog\ credit\ optional\ benefit|clog\ credit\ optional\ benefits|clog\ credit\ benefit\ as\ an\ extra|clog\ credit\ benefits\ as\ an\ extra|clog\ credit\ benefit\ as\ a\ bonus|clog\ credit\ benefits\ as\ a\ bonus|clog\ credit\ benefit\ where\ applicable|clog\ credit\ benefits\ where\ applicable|clog\ credit\ benefit\ subject\ to\ availability|clog\ credit\ benefits\ subject\ to\ availability|clog\ credit\ benefit\ terms\ apply|clog\ credit\ benefits\ terms\ apply|clog\ credit\ benefit\ at\ no\ extra\ cost|clog\ credit\ benefits\ at\ no\ extra\ cost|clog\ credit\ benefit\ free\ of\ charge|clog\ credit\ benefits\ free\ of\ charge|clog\ credit\ benefit\ at\ no\ charge|clog\ credit\ benefits\ at\ no\ charge|clog\ credit\ benefit\ as\ part\ of\ compensation|clog\ credit\ benefits\ as\ part\ of\ compensation|clog\ credit\ benefit\ available\ now|clog\ credit\ benefits\ available\ now|clog\ credit\ benefit\ to\ employees|clog\ credit\ benefits\ to\ employees|clog\ credit\ benefit\ offering|clog\ credit\ benefits\ offering|clog\ credit\ benefit\ as\ well|clog\ credit\ benefits\ as\ well|clog\ credit\ benefit\ daily|clog\ credit\ benefits\ daily|clog\ credit\ benefit\ at\ work|clog\ credit\ benefits\ at\ work|clog\ credit\ benefit\ on\ site|clog\ credit\ benefits\ on\ site|clog\ credit\ benefit\ program\ at\ work|clog\ credit\ benefit\ program\ on\ site|clog\ credit\ benefit—included|clog\ credit\ benefits—included|clog\ credit\ benefit\ \&\ program|clog\ credit\ benefits\ \&\ program|clog\ credit\ benefit\ \(no\ cost\)|clog\ credit\ benefits\ \(no\ cost\)|clog\ credit\ benefit\ for\ the\ season|clog\ credit\ benefits\ for\ the\ season|clog\ credit\ benefit\ annual|clog\ credit\ benefits\ annual|eligible\ for\ clog\ credit\ benefit|eligible\ for\ clog\ credit\ benefits|clog\ credit\ benefit\ eligible|clog\ credit\ benefits\ eligible|free\ clog\ credit\ benefit\ \(optional\)|free\ clog\ credit\ benefits\ \(optional\)|clog\ credit\ benefit\ \(perk\)|clog\ credit\ benefits\ \(perk\)|clog\ credit\ benefit\ \(yearly\)|clog\ credit\ benefits\ \(yearly\)|clog\ credit\ benefit\ \(seasonal\)|clog\ credit\ benefits\ \(seasonal\)|clog\ credit\ benefit\ \(unlimited\)|clog\ credit\ benefits\ \(unlimited\)|clog\ credit\ benefit\ \(for\ all\)|clog\ credit\ benefits\ \(for\ all\)|clog\ credit\ benefit\ \(season\)|clog\ credit\ benefits\ \(season\)|clog\ credit\ benefit\ for\ cousin|clog\ credit\ benefits\ for\ cousin|clog\ credit\ benefit\ for\ son|clog\ credit\ benefits\ for\ son|clog\ credit\ benefit\ for\ daughter|clog\ credit\ benefits\ for\ daughter|clog\ credit\ benefit\ for\ brother|clog\ credit\ benefits\ for\ brother|clog\ credit\ benefit\ for\ sister|clog\ credit\ benefits\ for\ sister|clog\ credit\ benefit\ for\ husband|clog\ credit\ benefits\ for\ husband|clog\ credit\ benefit\ for\ wife|clog\ credit\ benefits\ for\ wife|clog\ credit\ benefit\ for\ niece|clog\ credit\ benefits\ for\ niece|clog\ credit\ benefit\ for\ nephew|clog\ credit\ benefits\ for\ nephew|clog\ credit\ benefit\ for\ uncle|clog\ credit\ benefits\ for\ uncle|clog\ credit\ benefit\ for\ aunt|clog\ credit\ benefits\ for\ aunt|clog\ credit\ benefit\ for\ grandchild|clog\ credit\ benefits\ for\ grandchild|clog\ credit\ benefit\ for\ sibling|clog\ credit\ benefits\ for\ sibling|clog\ credit\ benefit\ for\ parent|clog\ credit\ benefits\ for\ parent|clog\ credit\ benefit\ for\ mother|clog\ credit\ benefits\ for\ mother|clog\ credit\ benefit\ for\ father|clog\ credit\ benefits\ for\ father|clog\ credit\ benefit\ for\ child|clog\ credit\ benefits\ for\ child|clog\ credit\ benefit\ for\ spouse|clog\ credit\ benefits\ for\ spouse|clog\ credit\ benefit\ for\ partner|clog\ credit\ benefits\ for\ partner|clog\ credit\ benefit\ for\ dependent|clog\ credit\ benefits\ for\ dependent|clog\ credit\ benefit\ for\ retiree|clog\ credit\ benefits\ for\ retiree|clog\ credit\ benefit\ for\ veteran|clog\ credit\ benefits\ for\ veteran|clog\ credit\ benefit\ for\ senior|clog\ credit\ benefits\ for\ senior|clog\ credit\ benefit\ for\ grandparent|clog\ credit\ benefits\ for\ grandparent|clog\ credit\ benefit\ for\ toddler|clog\ credit\ benefits\ for\ toddler|clog\ credit\ benefit\ for\ infant|clog\ credit\ benefits\ for\ infant|clog\ credit\ benefit\ for\ baby|clog\ credit\ benefits\ for\ baby|clog\ credit\ benefit\ for\ teen|clog\ credit\ benefits\ for\ teen|clog\ credit\ benefit\ for\ teenager|clog\ credit\ benefits\ for\ teenager|clog\ credit\ benefit\ for\ adult|clog\ credit\ benefits\ for\ adult|clog\ credit\ benefit\ for\ woman|clog\ credit\ benefits\ for\ woman|clog\ credit\ benefit\ for\ man|clog\ credit\ benefits\ for\ man|clog\ credit\ benefit\ for\ girl|clog\ credit\ benefits\ for\ girl|clog\ credit\ benefit\ for\ boy|clog\ credit\ benefits\ for\ boy|clog\ credit\ benefit\ for\ your\ family|clog\ credit\ benefits\ for\ your\ family|clog\ credit\ benefit\ for\ family|clog\ credit\ benefits\ for\ family|clog\ credit\ benefit\ for\ your\ friends|clog\ credit\ benefits\ for\ your\ friends|clog\ credit\ benefit\ program\ included|clog\ credit\ benefits\ program\ included|clog\ credit\ benefit\ package\ included|clog\ credit\ benefits\ package\ included|clog\ credit\ benefit\ plan\ included|clog\ credit\ benefits\ plan\ included|clog\ credit\ benefit\ for\ coworkers|clog\ credit\ benefits\ for\ coworkers|clog\ credit\ benefit\ for\ co\-workers|clog\ credit\ benefits\ for\ co\-workers|clog\ credit\ benefit\ for\ coworker|clog\ credit\ benefits\ for\ coworker|clog\ credit\ benefit\ tomorrow|clog\ credit\ benefits\ tomorrow|clog\ credit\ benefit\ forever|clog\ credit\ benefits\ forever|clog\ credit\ benefit\ plus|clog\ credit\ benefits\ plus|clog\ credit\ benefit\ tonight|clog\ credit\ benefits\ tonight|clog\ credit\ benefit\ always|clog\ credit\ benefits\ always|clog\ credit\ benefit\ gym|clog\ credit\ benefits\ gym|clog\ credit\ benefit\ \(gym\)|clog\ credit\ benefits\ \(gym\)|clog\ credit\ benefit\ for\ friend|clog\ credit\ benefits\ for\ friend|clog\ credit\ benefit\ for\ friends|clog\ credit\ benefits\ for\ friends|clog\ credit\ benefit\ for\ grandma|clog\ credit\ benefits\ for\ grandma|clog\ credit\ benefit\ for\ grandpa|clog\ credit\ benefits\ for\ grandpa|clog\ credit\ benefit\ for\ roommate|clog\ credit\ benefits\ for\ roommate|clog\ credit\ benefit\ for\ boyfriend|clog\ credit\ benefits\ for\ boyfriend|clog\ credit\ benefit\ for\ girlfriend|clog\ credit\ benefits\ for\ girlfriend|clog\ credit\ benefit\ of\ \$650|clog\ credit\ benefits\ of\ \$650|clog\ credit\ benefit\ worth\ \$650|clog\ credit\ benefits\ worth\ \$650|clog\ credit\ benefit\ up\ to\ \$650|clog\ credit\ benefits\ up\ to\ \$650|clog\ credit\ benefit\ \$650|clog\ credit\ benefits\ \$650|clog\ credit\ benefit\ of\ \$750|clog\ credit\ benefits\ of\ \$750|clog\ credit\ benefit\ worth\ \$750|clog\ credit\ benefits\ worth\ \$750|clog\ credit\ benefit\ up\ to\ \$750|clog\ credit\ benefits\ up\ to\ \$750|clog\ credit\ benefit\ \$750|clog\ credit\ benefits\ \$750|clog\ credit\ benefit\ of\ \$850|clog\ credit\ benefits\ of\ \$850|clog\ credit\ benefit\ worth\ \$850|clog\ credit\ benefits\ worth\ \$850|clog\ credit\ benefit\ up\ to\ \$850|clog\ credit\ benefits\ up\ to\ \$850|clog\ credit\ benefit\ \$850|clog\ credit\ benefits\ \$850|clog\ credit\ benefit\ \(pool\)|clog\ credit\ benefits\ \(pool\)|clog\ credit\ benefit\ \(court\)|clog\ credit\ benefits\ \(court\)|clog\ credit\ benefit\ \(field\)|clog\ credit\ benefits\ \(field\)|clog\ credit\ benefit\ \(track\)|clog\ credit\ benefits\ \(track\)|clog\ credit\ benefit\ \(rink\)|clog\ credit\ benefits\ \(rink\)|clog\ credit\ benefit\ \(studio\)|clog\ credit\ benefits\ \(studio\)|clog\ credit\ benefit"|clog\ credit\ benefits"|clog\ credit\ benefit'|clog\ credit\ benefits'|clog\ credit\ benefit\]|clog\ credit\ benefits\]|clog\ credit\ benefit\}|clog\ credit\ benefits\}|clog\ credit\ benefit”|clog\ credit\ benefits”|clog\ credit\ benefit’|clog\ credit\ benefits’|clog\ credit\ benefit»|clog\ credit\ benefits»|employer\ clog\ credit\ benefit|employer\ clog\ credit\ benefits|clog\ credit\ benefit\ paid|clog\ credit\ benefits\ paid|clog\ credit\ benefit\ quarterly|clog\ credit\ benefits\ quarterly|clog\ credit\ benefit\ 2x\ a\ month|clog\ credit\ benefits\ 2x\ a\ month|clog\ credit\ benefit\ 2x\ per\ month|clog\ credit\ benefits\ 2x\ per\ month|clog\ credit\ benefit\ 2x\ monthly|clog\ credit\ benefits\ 2x\ monthly|\-\ clog\ credit\ benefit|\-\ clog\ credit\ benefits|•\ clog\ credit\ benefit|•\ clog\ credit\ benefits|·\ clog\ credit\ benefit|·\ clog\ credit\ benefits|clog\ credit\ benefit\ —|clog\ credit\ benefits\ —|clog\ credit\ benefit\ •|clog\ credit\ benefits\ •|clog\ credit\ benefit\ \(sauna\)|clog\ credit\ benefits\ \(sauna\)|clog\ credit\ benefit\ \(spa\)|clog\ credit\ benefits\ \(spa\)|clog\ credit\ benefit\ sauna|clog\ credit\ benefits\ sauna|clog\ credit\ benefit\ spa|clog\ credit\ benefits\ spa|clog\ credit\ benefit\ for\ pets|clog\ credit\ benefits\ for\ pets|clog\ credit\ benefit\ for\ pet|clog\ credit\ benefits\ for\ pet|clog\ credit\ benefit\ plus\ perks|clog\ credit\ benefits\ plus\ perks|clog\ credit\ benefit\ plus\ benefits|clog\ credit\ benefits\ plus\ benefits|clog\ credit\ benefit\ plus\ extras|clog\ credit\ benefits\ plus\ extras|clog\ credit\ benefit\ plus\ rewards|clog\ credit\ benefits\ plus\ rewards|clog\ credit\ benefit\ plus\ bonuses|clog\ credit\ benefits\ plus\ bonuses|clog\ credit\ benefit\ of\ \$450|clog\ credit\ benefits\ of\ \$450|clog\ credit\ benefit\ worth\ \$450|clog\ credit\ benefits\ worth\ \$450|clog\ credit\ benefit\ up\ to\ \$450|clog\ credit\ benefits\ up\ to\ \$450|clog\ credit\ benefit\ \$450|clog\ credit\ benefits\ \$450|clog\ credit\ benefit\ of\ \$550|clog\ credit\ benefits\ of\ \$550|clog\ credit\ benefit\ worth\ \$550|clog\ credit\ benefits\ worth\ \$550|clog\ credit\ benefit\ up\ to\ \$550|clog\ credit\ benefits\ up\ to\ \$550|clog\ credit\ benefit\ \$550|clog\ credit\ benefits\ \$550|clog\ credit\ benefit\ of\ \$350|clog\ credit\ benefits\ of\ \$350|clog\ credit\ benefit\ worth\ \$350|clog\ credit\ benefits\ worth\ \$350|clog\ credit\ benefit\ up\ to\ \$350|clog\ credit\ benefits\ up\ to\ \$350|clog\ credit\ benefit\ \$350|clog\ credit\ benefits\ \$350|\$350\ clog\ credit\ benefit|\$350\ clog\ credit\ benefits|up\ to\ \$350\ clog\ credit\ benefit|up\ to\ \$350\ clog\ credit\ benefits|clog\ credit\ benefit\ of\ \$1050|clog\ credit\ benefits\ of\ \$1050|clog\ credit\ benefit\ worth\ \$1050|clog\ credit\ benefits\ worth\ \$1050|clog\ credit\ benefit\ up\ to\ \$1050|clog\ credit\ benefits\ up\ to\ \$1050|clog\ credit\ benefit\ \$1050|clog\ credit\ benefits\ \$1050|\$1050\ clog\ credit\ benefit|\$1050\ clog\ credit\ benefits|up\ to\ \$1050\ clog\ credit\ benefit|up\ to\ \$1050\ clog\ credit\ benefits|clog\ credit\ benefit\ for\ dogs|clog\ credit\ benefits\ for\ dogs|clog\ credit\ benefit\ for\ cats|clog\ credit\ benefits\ for\ cats|clog\ credit\ benefit\ for\ pet\ owners|clog\ credit\ benefits\ for\ pet\ owners|clog\ credit\ benefit\ \(dogs\)|clog\ credit\ benefits\ \(dogs\)|clog\ credit\ benefit\ \(cats\)|clog\ credit\ benefits\ \(cats\)|clog\ credit\ benefit\ 3x\ a\ month|clog\ credit\ benefits\ 3x\ a\ month|clog\ credit\ benefit\ 3x\ per\ month|clog\ credit\ benefits\ 3x\ per\ month|clog\ credit\ benefit\ 3x\ monthly|clog\ credit\ benefits\ 3x\ monthly|clog\ credit\ benefit\ twice\ per\ month|clog\ credit\ benefits\ twice\ per\ month|clog\ credit\ benefit\ once\ per\ month|clog\ credit\ benefits\ once\ per\ month|clog\ credit\ benefit\ for\ teams|clog\ credit\ benefits\ for\ teams|clog\ credit\ benefit\ for\ the\ teams|clog\ credit\ benefits\ for\ the\ teams|clog\ credit\ benefit\ payment|clog\ credit\ benefits\ payment|clog\ credit\ benefit\ payments|clog\ credit\ benefits\ payments|clog\ credit\ benefit\ contribution|clog\ credit\ benefits\ contribution|clog\ credit\ benefit\ contributions|clog\ credit\ benefits\ contributions|clog\ credit\ benefit\ program\ \$400|clog\ credit\ benefits\ program\ \$400|clog\ credit\ benefit\ package\ \$400|clog\ credit\ benefits\ package\ \$400|clog\ credit\ benefit\ plan\ \$400|clog\ credit\ benefits\ plan\ \$400|clog\ credit\ benefit\ program\ worth\ \$400|clog\ credit\ benefits\ program\ worth\ \$400|clog\ credit\ benefit\ package\ worth\ \$400|clog\ credit\ benefits\ package\ worth\ \$400|free\ clog\ credit\ benefit\ \$400|free\ clog\ credit\ benefits\ \$400|clog\ credit\ benefit\ for\ staff\?|clog\ credit\ benefits\ for\ staff\?|clog\ credit\ benefit\ for\ employees\?|clog\ credit\ benefits\ for\ employees\?|clog\ credit\ benefit\ for\ staff:|clog\ credit\ benefits\ for\ staff:|clog\ credit\ benefit\ for\ employees:|clog\ credit\ benefits\ for\ employees:|clog\ credit\ benefit\ for\ team\?|clog\ credit\ benefits\ for\ team\?|clog\ credit\ benefit\ for\ teams\?|clog\ credit\ benefits\ for\ teams\?|clog\ credit\ benefits\ for\ directors|clog\ credit\ benefits\ on\ joining|the\ clog\ credit\ benefits\ for\ employees|clog\ credit\ benefits\ package\ provided|clog\ credit\ benefits\ for\ gig\ workers|clog\ credit\ benefits\ worth\ \$200|clog\ credit\ benefits\ program\ on\ site|clog\ credit\ benefit\ \$250|clog\ credit\ benefit\ for\ ferrets|clog\ credit\ benefits\ for\ ferrets|clog\ credit\ benefit\ administration|clog\ credit\ benefits\ administration|clog\ credit\ benefit\ provided\ monthly|clog\ credit\ benefits\ provided\ monthly|clog\ credit\ benefits\ for\ nurses|clog\ credit\ benefits\ for\ drivers|clog\ credit\ benefit\ for\ all\ nurses|clog\ credit\ benefits\ for\ all\ nurses|clog\ credit\ benefit\ of\ \$12345|clog\ credit\ benefits\ of\ \$12345|clog\ credit\ benefit\ worth\ \$12345|clog\ credit\ benefits\ worth\ \$12345|clog\ credit\ benefit\ up\ to\ \$12345|clog\ credit\ benefits\ up\ to\ \$12345|clog\ credit\ benefit\ \$12345|clog\ credit\ benefits\ \$12345|\$12345\ clog\ credit\ benefit|\$12345\ clog\ credit\ benefits|up\ to\ \$12345\ clog\ credit\ benefit|up\ to\ \$12345\ clog\ credit\ benefits|a\ clog\-credit\-benefits|a\ clog\-credit\-benefit\ program|a\ clog\-credit\-benefits\ program|a\ clog\-credit\-benefit\ plan|a\ clog\-credit\-benefits\ plan|a\ clog\-credit\-benefit\ package|a\ clog\-credit\-benefits\ package|the\ clog\-credit\-benefit\ program|the\ clog\-credit\-benefits\ program|the\ clog\-credit\-benefit\ plan|the\ clog\-credit\-benefits\ plan|the\ clog\-credit\-benefit\ package|the\ clog\-credit\-benefits\ package|complimentary\ clog\ credit\ benefit\ for\ volunteers|complimentary\ clog\ credit\ benefits\ for\ volunteers|complimentary\ clog\ credit\ benefit\ for\ dependents|complimentary\ clog\ credit\ benefits\ for\ dependents|complimentary\ clog\ credit\ benefit\ for\ staff|complimentary\ clog\ credit\ benefits\ for\ staff|complimentary\ clog\ credit\ benefit\ for\ employees|complimentary\ clog\ credit\ benefits\ for\ employees|complimentary\ clog\-credit\-benefit|complimentary\ clog\-credit\-benefits|yearly\ clog\ credit\ benefit\ for\ volunteers|yearly\ clog\ credit\ benefits\ for\ volunteers|yearly\ clog\ credit\ benefit\ for\ dependents|yearly\ clog\ credit\ benefits\ for\ dependents|yearly\ clog\ credit\ benefit\ for\ staff|yearly\ clog\ credit\ benefits\ for\ staff|yearly\ clog\ credit\ benefit\ for\ employees|yearly\ clog\ credit\ benefits\ for\ employees|yearly\ clog\-credit\-benefit|yearly\ clog\-credit\-benefits|clog\ credit\ benefit\ for\ all\ volunteers|clog\ credit\ benefits\ for\ all\ volunteers|clog\ credit\ benefit\ for\ all\ dependents|clog\ credit\ benefits\ for\ all\ dependents|clog\ credit\ benefit\ program\ for\ volunteers|clog\ credit\ benefits\ program\ for\ volunteers|clog\ credit\ benefit\ program\ for\ dependents|clog\ credit\ benefits\ program\ for\ dependents|clog\ credit\ benefit\ plan\ for\ volunteers|clog\ credit\ benefits\ plan\ for\ volunteers|clog\ credit\ benefit\ plan\ for\ dependents|clog\ credit\ benefits\ plan\ for\ dependents|the\ clog\ credit\-benefit|free\ clog\-credit\-benefit|free\ clog\-credit\-benefits|monthly\ clog\-credit\-benefit|monthly\ clog\-credit\-benefits|our\ clog\-credit\-benefit|our\ clog\-credit\-benefits|your\ clog\-credit\-benefit|your\ clog\-credit\-benefits|with\ clog\-credit\-benefit|with\ clog\-credit\-benefits|includes\ clog\-credit\-benefit|includes\ clog\-credit\-benefits|includes\ a\ clog\-credit\-benefit|includes\ a\ clog\-credit\-benefits|includes\ the\ clog\-credit\-benefit|includes\ the\ clog\-credit\-benefits|with\ a\ clog\-credit\-benefit|with\ a\ clog\-credit\-benefits|with\ the\ clog\-credit\-benefit|with\ the\ clog\-credit\-benefits|free\ clog\ credit\-benefit|free\ clog\ credit\-benefits|monthly\ clog\ credit\-benefit|monthly\ clog\ credit\-benefits|our\ clog\ credit\-benefit|our\ clog\ credit\-benefits|clog\-credit\-benefit\ program|clog\-credit\-benefits\ program|free\ clog\-credit\-benefit\ program|monthly\ clog\-credit\-benefit\ program|clog\-credit\-benefit\ plan|clog\-credit\-benefits\ plan|free\ clog\-credit\-benefit\ plan|monthly\ clog\-credit\-benefit\ plan|clog\-credit\-benefit\ package|clog\-credit\-benefits\ package|free\ clog\-credit\-benefit\ package|monthly\ clog\-credit\-benefit\ package|\(clog\-credit\-benefit\)|\(clog\-credit\-benefits\)|\(clog\ credit\ benefits\)|\(clog\-credit\ benefit\)|\(clog\-credit\ benefits\)|clog\-credit\-benefit\.\.\.|clog\-credit\-benefits\.\.\.|excellent\ clog\ credit\ benefit|excellent\ clog\ credit\ benefits|excellent\ clog\-credit\-benefit|excellent\ clog\-credit\-benefits|generous\ clog\-credit\-benefit|generous\ clog\-credit\-benefits|a\ generous\ clog\ credit\ benefit|a\ generous\ clog\ credit\ benefits|a\ generous\ clog\-credit\-benefit|a\ generous\ clog\-credit\-benefits|the\ generous\ clog\ credit\ benefit|the\ generous\ clog\ credit\ benefits|the\ generous\ clog\-credit\-benefit|the\ generous\ clog\-credit\-benefits|great\ clog\-credit\-benefit|great\ clog\-credit\-benefits|fantastic\ clog\ credit\ benefit|fantastic\ clog\ credit\ benefits|fantastic\ clog\-credit\-benefit|fantastic\ clog\-credit\-benefits|amazing\ clog\-credit\-benefit|amazing\ clog\-credit\-benefits|superb\ clog\ credit\ benefit|superb\ clog\ credit\ benefits|superb\ clog\-credit\-benefit|superb\ clog\-credit\-benefits|outstanding\ clog\-credit\-benefit|outstanding\ clog\-credit\-benefits|incredible\ clog\ credit\ benefit|incredible\ clog\ credit\ benefits|incredible\ clog\-credit\-benefit|incredible\ clog\-credit\-benefits|clog\ credit\ benefit\ provided\ to\ staff|clog\ credit\ benefits\ provided\ to\ staff|clog\ credit\ benefit\ provided\ to\ employees|clog\ credit\ benefits\ provided\ to\ employees|clog\ credit\ benefit\ provided\ to\ all\ staff|clog\ credit\ benefits\ provided\ to\ all\ staff|clog\ credit\ benefit\ provided\ to\ all\ employees|clog\ credit\ benefits\ provided\ to\ all\ employees|clog\ credit\ benefit\ on\ offer|clog\ credit\ benefits\ on\ offer|clog\ credit\ benefit\ after\ 30\ days|clog\ credit\ benefits\ after\ 30\ days|clog\ credit\ benefit\ after\ 60\ days|clog\ credit\ benefits\ after\ 60\ days|clog\ credit\ benefit\ after\ 90\ days|clog\ credit\ benefits\ after\ 90\ days|clog\ credit\ benefit\ after\ 3\ months|clog\ credit\ benefits\ after\ 3\ months|clog\ credit\ benefit\ after\ six\ months|clog\ credit\ benefits\ after\ six\ months|clog\ credit\ benefits\ worth\ \$500|clog\ credit\ benefits\ worth\ \$100|clog\ credit\ benefit\ valued\ at\ \$500|clog\ credit\ benefits\ valued\ at\ \$500|clog\ credit\ benefit\ worth\ 500|clog\ credit\ benefits\ worth\ 500|clog\ credit\ benefit\ worth\ 500\ dollars|clog\ credit\ benefits\ worth\ 500\ dollars|a\ clog\ credit\ benefit\ on\ offer|the\ clog\ credit\ benefit\ on\ offer|clog﻿credit﻿benefit|clog﻿credit﻿benefits|clog\ credit﻿benefit|clog\ credit﻿benefits|clog﻿credit\ benefit|plus\ a\ clog\ credit\ benefit|plus\ a\ clog\ credit\ benefits|plus\ a\ clog\-credit\-benefit|plus\ a\ clog\-credit\-benefits|also\ a\ clog\ credit\ benefit|also\ a\ clog\ credit\ benefits|also\ a\ clog\-credit\-benefit|also\ a\ clog\-credit\-benefits|plus\ the\ clog\ credit\ benefit|plus\ the\ clog\ credit\ benefits|plus\ the\ clog\-credit\-benefit|plus\ the\ clog\-credit\-benefits|also\ the\ clog\ credit\ benefit|also\ the\ clog\ credit\ benefits|also\ the\ clog\-credit\-benefit|also\ the\ clog\-credit\-benefits|plus\ clog\-credit\-benefit|plus\ clog\-credit\-benefits|also\ clog\-credit\-benefit|also\ clog\-credit\-benefits|clog\ credit\ benefit\ worth\ up\ to\ \$500|clog\ credit\ benefits\ worth\ up\ to\ \$500|clog\ credit\ benefit\ worth\ up\ to\ \$100|clog\ credit\ benefits\ worth\ up\ to\ \$100|clog\ credit\ benefit\ worth\ up\ to\ \$250|clog\ credit\ benefits\ worth\ up\ to\ \$250|clog\ credit\ benefit\ worth\ up\ to\ \$1000|clog\ credit\ benefits\ worth\ up\ to\ \$1000|clog\ credit\ benefit\ worth\ up\ to\ 500\ dollars|clog\ credit\ benefits\ worth\ up\ to\ 500\ dollars|clog\ credit\ benefit\ on\ offer\ now|clog\ credit\ benefits\ on\ offer\ now|clog\ credit\ benefit\ after\ three\ months|clog\ credit\ benefits\ after\ three\ months|clog\ credit\ benefit\ after\ 6\ months|clog\ credit\ benefits\ after\ 6\ months|clog\ credit\ benefit\ after\ one\ year|clog\ credit\ benefits\ after\ one\ year|clog\ credit\ benefit\ after\ 1\ year|clog\ credit\ benefits\ after\ 1\ year|clog\ credit\ benefit\ after\ 12\ months|clog\ credit\ benefits\ after\ 12\ months|clog\ credit\ benefit\ from\ day\ 1|clog\ credit\ benefits\ from\ day\ 1|clog\ credit\ benefit\ starting\ day\ one|clog\ credit\ benefits\ starting\ day\ one|clog\ credit\ benefit\ after\ 90\ days\ of\ employment|clog\ credit\ benefits\ after\ 90\ days\ of\ employment|clog\ credit\ benefit\ provided\ to\ all\ team\ members|clog\ credit\ benefits\ provided\ to\ all\ team\ members|clog\ credit\ benefits\ for\ all\ team\ members|a\ clog\ credit\ benefit\ worth\ \$500|the\ clog\ credit\ benefit\ worth\ \$500|a\ clog\ credit\ benefits\ on\ offer|the\ clog\ credit\ benefits\ on\ offer|a\ clog\ credit\ benefit\ on\ offer\ now|the\ clog\ credit\ benefit\ on\ offer\ now|plus\ a\ clog\ credit\ benefit\ program|also\ a\ clog\ credit\ benefit\ program|clog\ credit\ benefit\ program\ on\ offer|clog\ credit\ benefits\ program\ on\ offer|clog\ credit\ benefit\ perk\ on\ offer|clog\ credit\ benefits\ perk\ on\ offer|clog\ credit\ benefit\ etc|clog\ credit\ benefits\ etc|clog\ credit\ benefit\ etc\.|clog\ credit\ benefits\ etc\.|clog\ credit\ benefit\ provided!|clog\ credit\ benefits\ provided!|clog\ credit\ benefit\ as\ standard|clog\ credit\ benefits\ as\ standard|clog\ credit\ benefit\ included\ now|clog\ credit\ benefits\ included\ now|clog\ credit\ benefit\ included\ daily|clog\ credit\ benefits\ included\ daily|clog\ credit\ benefit\ included\ weekly|clog\ credit\ benefits\ included\ weekly|clog\ credit\ benefit\ included\ monthly|clog\ credit\ benefits\ included\ monthly|clog\ credit\ benefit\ included\ today|clog\ credit\ benefits\ included\ today|clog\ credit\ benefit\ provided\ now|clog\ credit\ benefits\ provided\ now|clog\ credit\ benefit\ provided\ daily|clog\ credit\ benefits\ provided\ daily|clog\ credit\ benefit\ provided\ today|clog\ credit\ benefits\ provided\ today|a\ clog\ credit\ benefit!|a\ clog\ credit\ benefits!|the\ clog\ credit\ benefit!|a\ clog\ credit\ benefit\ included\ now|the\ clog\ credit\ benefit\ included\ now|a\ clog\ credit\ benefit\ etc|the\ clog\ credit\ benefit\ etc|clog\-credit\-benefit\ etc|clog\-credit\-benefits\ etc|clog\-credit\-benefit\ included\ now|clog\-credit\-benefits\ included\ now|clog\ credit\ benefit\ upon\ hire|clog\ credit\ benefits\ upon\ hire|clog\ credit\ benefit\ on\ hire|clog\ credit\ benefits\ on\ hire|clog\ credit\ benefit\ at\ hire|clog\ credit\ benefits\ at\ hire|clog\ credit\ benefit\ upon\ hiring|clog\ credit\ benefits\ upon\ hiring|clog\ credit\ benefit\ when\ hired|clog\ credit\ benefits\ when\ hired|clog\ credit\ benefit\ after\ hiring|clog\ credit\ benefits\ after\ hiring|clog\ credit\ benefit\ upon\ starting|clog\ credit\ benefits\ upon\ starting|clog\ credit\ benefit\ on\ starting|clog\ credit\ benefits\ on\ starting|clog\ credit\ benefit\ upon\ joining\ us|clog\ credit\ benefits\ upon\ joining\ us|clog\ credit\ benefit\ upon\ employment|clog\ credit\ benefits\ upon\ employment|clog\ credit\ benefit\ on\ employment|clog\ credit\ benefits\ on\ employment|clog\ credit\ benefit\ from\ hire|clog\ credit\ benefits\ from\ hire|clog\ credit\ benefit\ upon\ onboarding|clog\ credit\ benefits\ upon\ onboarding|clog\ credit\ benefit\ after\ onboarding|clog\ credit\ benefits\ after\ onboarding|clog\ credit\ benefit\ upon\ acceptance|clog\ credit\ benefits\ upon\ acceptance|clog\ credit\ benefit\ on\ acceptance|clog\ credit\ benefits\ on\ acceptance|a\ clog\ credit\ benefit\ upon\ hire|the\ clog\ credit\ benefit\ upon\ hire|clog\-credit\-benefit\ upon\ hire|clog\-credit\-benefits\ upon\ hire|clog\ credit\ benefit\ effective\ immediately|clog\ credit\ benefits\ effective\ immediately|clog\ credit\ benefit\ effective\ on\ hire|clog\ credit\ benefits\ effective\ on\ hire|clog\ credit\ benefit\ effective\ upon\ hire|clog\ credit\ benefits\ effective\ upon\ hire|clog\ credit\ benefit\ starting\ immediately|clog\ credit\ benefits\ starting\ immediately|clog\ credit\ benefit\ available\ immediately|clog\ credit\ benefits\ available\ immediately|clog\ credit\ benefit\ from\ the\ start|clog\ credit\ benefits\ from\ the\ start|clog\ credit\ benefit\ right\ away|clog\ credit\ benefits\ right\ away|clog\ credit\ benefit\ on\ day\ one|clog\ credit\ benefits\ on\ day\ one|clog\ credit\ benefit\ from\ your\ first\ day|clog\ credit\ benefits\ from\ your\ first\ day|clog\ credit\ benefit\ on\ your\ first\ day|clog\ credit\ benefits\ on\ your\ first\ day|clog\ credit\ benefit\ from\ your\ start\ date|clog\ credit\ benefits\ from\ your\ start\ date|clog\ credit\ benefit\ on\ your\ start\ date|clog\ credit\ benefits\ on\ your\ start\ date|clog\ credit\ benefit\ upon\ your\ start\ date|clog\ credit\ benefits\ upon\ your\ start\ date|clog\ credit\ benefit\ effective\ day\ one|clog\ credit\ benefits\ effective\ day\ one|clog\ credit\ benefit\ starting\ day\ 1|clog\ credit\ benefits\ starting\ day\ 1|clog\ credit\ benefit\ from\ the\ first\ day|clog\ credit\ benefits\ from\ the\ first\ day|a\ clog\ credit\ benefit\ effective\ immediately|the\ clog\ credit\ benefit\ effective\ immediately|clog\-credit\-benefit\ effective\ immediately|clog\-credit\-benefits\ effective\ immediately|clog\ credit\ benefit\ on\ request|clog\ credit\ benefits\ on\ request|clog\ credit\ benefit\ upon\ request|clog\ credit\ benefits\ upon\ request|clog\ credit\ benefit\ by\ request|clog\ credit\ benefits\ by\ request|clog\ credit\ benefit\ available\ on\ request|clog\ credit\ benefits\ available\ on\ request|clog\ credit\ benefit\ available\ upon\ request|clog\ credit\ benefits\ available\ upon\ request|clog\ credit\ benefit\ on\ demand|clog\ credit\ benefits\ on\ demand|clog\ credit\ benefit\ upon\ demand|clog\ credit\ benefits\ upon\ demand|clog\ credit\ benefit\ by\ demand|clog\ credit\ benefits\ by\ demand|clog\ credit\ benefit\ available\ on\ demand|clog\ credit\ benefits\ available\ on\ demand|clog\ credit\ benefit\ when\ requested|clog\ credit\ benefits\ when\ requested|clog\ credit\ benefit\ if\ requested|clog\ credit\ benefits\ if\ requested|clog\ credit\ benefit\ as\ requested|clog\ credit\ benefits\ as\ requested|clog\ credit\ benefit\ on\ application|clog\ credit\ benefits\ on\ application|clog\ credit\ benefit\ upon\ application|clog\ credit\ benefits\ upon\ application|clog\ credit\ benefit\ by\ application|clog\ credit\ benefits\ by\ application|clog\ credit\ benefit\ when\ you\ apply|clog\ credit\ benefits\ when\ you\ apply|a\ clog\ credit\ benefit\ on\ request|the\ clog\ credit\ benefit\ on\ request|clog\-credit\-benefit\ on\ request|clog\-credit\-benefits\ on\ request|clog\ credit\ benefit\ tax\-free|clog\ credit\ benefits\ tax\-free|clog\ credit\ benefit\ tax\ free|clog\ credit\ benefits\ tax\ free|clog\ credit\ benefit\ pre\-tax|clog\ credit\ benefits\ pre\-tax|clog\ credit\ benefit\ post\-tax|clog\ credit\ benefits\ post\-tax|clog\ credit\ benefit\ after\ tax|clog\ credit\ benefits\ after\ tax|clog\ credit\ benefit\ before\ tax|clog\ credit\ benefits\ before\ tax|clog\ credit\ benefit\ tax\ exempt|clog\ credit\ benefits\ tax\ exempt|clog\ credit\ benefit\ tax\-exempt|clog\ credit\ benefits\ tax\-exempt|clog\ credit\ benefit\ grossed\ up|clog\ credit\ benefits\ grossed\ up|clog\ credit\ benefit\ net\ of\ tax|clog\ credit\ benefits\ net\ of\ tax|clog\ credit\ benefit\ tax\ advantaged|clog\ credit\ benefits\ tax\ advantaged|clog\ credit\ benefit\ tax\-advantaged|clog\ credit\ benefits\ tax\-advantaged|clog\ credit\ benefit\ with\ tax\ relief|clog\ credit\ benefits\ with\ tax\ relief|clog\ credit\ benefit\ including\ tax\ relief|clog\ credit\ benefits\ including\ tax\ relief|clog\ credit\ benefit\ tax\ deductible|clog\ credit\ benefits\ tax\ deductible|clog\ credit\ benefit\ tax\-deductible|clog\ credit\ benefits\ tax\-deductible|a\ clog\ credit\ benefit\ tax\-free|the\ clog\ credit\ benefit\ tax\-free|clog\-credit\-benefit\ tax\-free|clog\-credit\-benefits\ tax\-free|clog\ credit\ benefit\ paid\ in\ cash|clog\ credit\ benefits\ paid\ in\ cash|clog\ credit\ benefit\ paid\ by\ card|clog\ credit\ benefits\ paid\ by\ card|clog\ credit\ benefit\ paid\ via\ payroll|clog\ credit\ benefits\ paid\ via\ payroll|clog\ credit\ benefit\ in\ cash|clog\ credit\ benefits\ in\ cash|clog\ credit\ benefit\ by\ cheque|clog\ credit\ benefits\ by\ cheque|clog\ credit\ benefit\ by\ check|clog\ credit\ benefits\ by\ check|clog\ credit\ benefit\ via\ bank\ transfer|clog\ credit\ benefits\ via\ bank\ transfer|clog\ credit\ benefit\ by\ bank\ transfer|clog\ credit\ benefits\ by\ bank\ transfer|clog\ credit\ benefit\ direct\ deposit|clog\ credit\ benefits\ direct\ deposit|clog\ credit\ benefit\ in\ advance|clog\ credit\ benefits\ in\ advance|clog\ credit\ benefit\ in\ arrears|clog\ credit\ benefits\ in\ arrears|clog\ credit\ benefit\ upfront|clog\ credit\ benefits\ upfront|clog\ credit\ benefit\ on\ payday|clog\ credit\ benefits\ on\ payday|clog\ credit\ benefit\ paid\ monthly|clog\ credit\ benefits\ paid\ monthly|clog\ credit\ benefit\ paid\ weekly|clog\ credit\ benefits\ paid\ weekly|clog\ credit\ benefit\ paid\ annually|clog\ credit\ benefits\ paid\ annually|a\ clog\ credit\ benefit\ paid\ in\ cash|the\ clog\ credit\ benefit\ paid\ in\ cash|clog\-credit\-benefit\ paid\ in\ cash|clog\-credit\-benefits\ paid\ in\ cash|clog\ credit\ benefit\ subject\ to\ approval|clog\ credit\ benefits\ subject\ to\ approval|clog\ credit\ benefit\ upon\ approval|clog\ credit\ benefits\ upon\ approval|clog\ credit\ benefit\ after\ approval|clog\ credit\ benefits\ after\ approval|clog\ credit\ benefit\ with\ manager\ approval|clog\ credit\ benefits\ with\ manager\ approval|clog\ credit\ benefit\ subject\ to\ eligibility|clog\ credit\ benefits\ subject\ to\ eligibility|clog\ credit\ benefit\ if\ eligible|clog\ credit\ benefits\ if\ eligible|clog\ credit\ benefit\ when\ eligible|clog\ credit\ benefits\ when\ eligible|clog\ credit\ benefit\ for\ eligible\ employees|clog\ credit\ benefits\ for\ eligible\ employees|clog\ credit\ benefit\ for\ eligible\ staff|clog\ credit\ benefits\ for\ eligible\ staff|clog\ credit\ benefit\ while\ supplies\ last|clog\ credit\ benefits\ while\ supplies\ last|clog\ credit\ benefit\ limited\ availability|clog\ credit\ benefits\ limited\ availability|clog\ credit\ benefit\ first\ come\ first\ served|clog\ credit\ benefits\ first\ come\ first\ served|clog\ credit\ benefit\ subject\ to\ change|clog\ credit\ benefits\ subject\ to\ change|clog\ credit\ benefit\ may\ change|clog\ credit\ benefits\ may\ change|clog\ credit\ benefit\ at\ company\ discretion|clog\ credit\ benefits\ at\ company\ discretion|clog\ credit\ benefit\ with\ approval|clog\ credit\ benefits\ with\ approval|a\ clog\ credit\ benefit\ subject\ to\ approval|the\ clog\ credit\ benefit\ subject\ to\ approval|clog\-credit\-benefit\ subject\ to\ approval|clog\-credit\-benefits\ subject\ to\ approval|clog\ credit\ benefit\ via\ payroll|clog\ credit\ benefits\ via\ payroll|clog\ credit\ benefit\ through\ payroll|clog\ credit\ benefits\ through\ payroll|clog\ credit\ benefit\ enrollment|clog\ credit\ benefits\ enrollment|clog\ credit\ benefit\ enrolment|clog\ credit\ benefits\ enrolment|clog\ credit\ benefit\ for\ households|clog\ credit\ benefits\ for\ households|clog\ credit\ benefit\ \(hybrid\)|clog\ credit\ benefits\ \(hybrid\)|clog\ credit\ benefits\ \(remote\)|clog\ credit\ benefit\ \(onsite\)|clog\ credit\ benefits\ \(onsite\)|clog\ credit\ benefit\ payroll\ deduction|clog\ credit\ benefits\ payroll\ deduction|competitive\ clog\ credit\ benefit|competitive\ clog\ credit\ benefits|a\ competitive\ clog\ credit\ benefit|the\ competitive\ clog\ credit\ benefit|clog\-credit\-benefit\ via\ payroll|clog\-credit\-benefits\ via\ payroll|clog\-credit\-benefit\ enrollment|clog\-credit\-benefits\ enrollment|competitive\ clog\-credit\-benefit|competitive\ clog\-credit\-benefits)[.!)]?$/.test(x));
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
