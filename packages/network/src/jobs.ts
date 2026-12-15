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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:origami\ credit\ benefit|origami\ credit\ benefit\ program|origami\ credit\ provided\ benefit|origami\ credit\ allowance\ benefit|origami\ credit\ stipend\ benefit|origami\ credit\ coverage\ benefit|origami\ credit\ perk\ benefit\ program|origami\ credit\ access\ benefit\ program|origami\ credit\ benefit\ provided|employee\ origami\ credit\ benefit|origami\ credit\ benefit\ program\ provided|origami\ credit\ benefits|origami\ credit\ benefit\ included|origami\ credit\ benefit\ package|includes\ origami\ credit\ benefit|free\ origami\ credit\ benefit|origami\ credit\ benefit\-program|origami\-credit\ benefit\-program|origami\ credit\ benefit\ plan|origami\ credit\ benefit\ offered|origami\ credit\ benefits\ program|origami\ credit\-benefit|origami\-credit\ benefit|origami\-credit\-benefit|origami\ credit\-benefit\ program|origami\ credit\ benefits\ package|employee\ origami\ credit\ benefits|origami\ credit\ benefits\ included|origami\-credit\ benefits|origami\ credit\ benefits\ plan|origami\ credit\ benefits\ offered|includes\ origami\ credit\ benefits|free\ origami\ credit\ benefits|a\ origami\ credit\ benefit|the\ origami\ credit\ benefit|\(origami\ credit\ benefit\)|origami\ credit\ benefit\?|origami\ credit\ benefit:|origami\ credit\ benefits\ program\ provided|origami–credit\ benefit|a\ origami\ credit\ benefits|the\ origami\ credit\ benefits|free\ origami\ credit\ benefits\ program|includes\ origami\ credit\ benefit\ program|free\ origami\ credit\ benefit\ program|origami\ credit\ benefit\ available|origami\ credit\ benefits\ available|employee\ origami\ credit\ benefits\ program|our\ origami\ credit\ benefit|with\ origami\ credit\ benefit|origami\ credit–benefit|origami\ credit\ benefit\ for\ employees|origami\ credit\ benefits\ for\ employees|origami\ credit\ benefit\ for\ all\ employees|origami\ credit\ benefit\ for\ staff|origami\ credit\ benefits\ for\ staff|origami\ credit\ benefit\ for\ all\ staff|origami\ credit\ benefits\ for\ all\ staff|origami—credit\ benefit|origami\ credit—benefit|origami—credit\ benefits|origami\ credit—benefits|origami–credit\ benefits|origami\ credit–benefits|origami\ credit\-benefits|origami\-credit\-benefits|origami\ credit\-benefits\ program|origami\-credit\ benefits\ program|origami\ credit\ benefits\ for\ all\ employees|origami\-credit\ benefit\ program|origami\-credit\ benefit\ plan|origami\-credit\ benefits\ plan|origami\ credit\ benefit\ programs|origami\ credit\ benefits\ programs|origami\ credit\ benefits\-program|origami–credit\ benefit\ program|origami—credit\ benefit\ program|a\ origami\ credit\ benefit\ program|the\ origami\ credit\ benefit\ program|a\ origami\ credit\ benefits\ program|origami–credit–benefit|origami–credit–benefits|origami—credit—benefit|origami\ credit\ benefit\ for\ team|origami\ credit\ benefits\ for\ team|origami\ credit\ benefit\ for\ the\ team|origami\ credit\ benefits\ for\ the\ team|including\ origami\ credit\ benefit|including\ origami\ credit\ benefits|includes\ a\ origami\ credit\ benefit|includes\ the\ origami\ credit\ benefit|including\ a\ origami\ credit\ benefit|including\ the\ origami\ credit\ benefit|your\ origami\ credit\ benefit|origami\ credit\ benefit\ packages|origami\ credit\ benefit\ plans|origami\ credit\ benefits\ packages|origami\ credit\ benefits\ plans|origami\ credit\ benefit\ for\ everyone|origami\ credit\ benefits\ for\ everyone|origami\ credit\ benefit\ for\ members|origami\ credit\ benefit\ for\ workers|origami—credit—benefits|origami\ credit\ benefit\ for\ team\ members|origami\ credit\ benefits\ for\ team\ members|origami\ credit\ benefit\ for\ colleagues|origami\ credit\ benefits\ for\ colleagues|origami\ credit\ benefit\ for\ teammates|origami\ credit\ benefits\ for\ teammates|origami\ credit\ benefits\ for\ workers|origami\ credit\ benefit\ for\ all\ workers|origami\ credit\ benefit\ for\ personnel|origami\ credit\ benefits\ for\ personnel|origami\ credit\ benefits\ for\ all\ workers|origami\ credit\ benefit\ for\ all\ teammates|origami\ credit\ benefit\ for\ all\ personnel|origami\ credit\ benefits\ for\ all\ members|origami\ credit\ benefit\ for\ all\ members|origami\ credit\ benefit\ program\ for\ employees|origami\ credit\ benefits\ program\ for\ employees|origami\ credit\ benefit\ plan\ for\ staff|origami\ credit\ benefits\ plan\ for\ staff|origami\ credit\ benefit\ program\ for\ staff|origami\ credit\ benefit\ plan\ for\ employees|origami\ credit\ benefits\ program\ for\ staff|origami\ credit\ benefits\ plan\ for\ employees|origami\ credit\ benefit\ for\ our\ staff|origami\ credit\ benefits\ for\ our\ staff|origami\ credit\ benefit\ for\ our\ team|origami\ credit\ benefits\ for\ our\ team|origami\ credit\ benefit\ for\ our\ employees|employee\ origami\ credit\ benefit\ program|employee\ origami\ credit\ benefit\ plan|employees\ origami\ credit\ benefit\ program|staff\ origami\ credit\ benefit\ program|monthly\ origami\ credit\ benefit|monthly\ origami\ credit\ benefits|monthly\ origami\ credit\ benefit\ program|monthly\ origami\ credit\ benefits\ program|monthly\ origami\ credit\ benefit\ plan|monthly\ origami\ credit\ benefits\ plan|free\ origami\ credit\ benefit\ plan|free\ origami\ credit\ benefits\ plan|origami\ credit\ benefit\ plan\ provided|origami\ credit\ benefits\ plan\ provided|origami\ credit\ benefit\ package\ provided|our\ origami\ credit\ benefits|origami\-credit\ benefit\ for\ staff|origami\-credit\ benefits\ for\ staff|origami\-credit\ benefit\ for\ employees|origami\-credit\ benefit\ for\ team|origami\-credit\ benefit\ for\ all\ employees|origami\-credit\ benefit\ for\ all\ staff|origami\ credit\ benefit\ for\ contractors|origami\ credit\ benefits\ for\ contractors|origami\ credit\ benefit\ scheme|origami\ credit\ benefits\ scheme|a\ origami\-credit\-benefit|a\ origami\-credit\ benefit|a\ origami\ credit\-benefit|the\ origami\-credit\-benefit|the\ origami\-credit\ benefits|the\ origami\ credit\-benefits|the\ origami\-credit\-benefits|origami\-credit\ benefits\ programs|origami\-credit\-benefits\ programs|origami\ credit\-benefits\ programs|annual\ origami\ credit\ benefit|annual\ origami\ credit\ benefits|annual\ origami\ credit\ benefit\ program|annual\ origami\ credit\ benefit\ plan|origami\ credit\ benefit\ for\ interns|origami\ credit\ benefits\ for\ interns|origami\ credit\ benefit\ program\ for\ interns|generous\ origami\ credit\ benefit|generous\ origami\ credit\ benefits|origami\ credit\ benefit\ for\ you|origami\ credit\ benefits\ for\ you|with\ a\ origami\ credit\ benefit|with\ a\ origami\ credit\ benefits|origami\ credit\ benefit\ program\ for\ team|origami\ credit\ benefits\ program\ for\ team|origami\ credit\ benefit\ plan\ for\ team|origami\ credit\ benefits\ plan\ for\ team|origami\ credit\ benefit\ program\ for\ the\ team|origami\ credit\ benefit\ plan\ for\ the\ team|origami\ credit\ benefit\ program\ for\ our\ team|origami\ credit\ benefit\ plan\ for\ our\ team|origami\ credit\ benefit\ package\ for\ team|origami\ credit\ benefits\ package\ for\ team|origami\ credit\ benefit\ programs\ for\ team|origami\ credit\ benefit\ plans\ for\ team|origami\ credit\ benefit\ for\ new\ hires|origami\ credit\ benefits\ for\ new\ hires|origami\ credit\ benefit\ program\ for\ new\ hires|quarterly\ origami\ credit\ benefit|quarterly\ origami\ credit\ benefits|quarterly\ origami\ credit\ benefit\ program|quarterly\ origami\ credit\ benefit\ plan|origami\ credits\ benefit|origami\ credits\ benefits|origami\ credit\ benefit\ monthly|origami\ credit\ benefits\ monthly|wellness\ origami\ credit\ benefit|origami\ credit\ benefit\.\.\.|origami\ credit\ benefit\ program\ for\ all\ employees|origami\ credit\ benefit\ plan\ for\ all\ staff|origami\ credit\ benefit\ package\ for\ employees|origami\ credit\ benefit\ program\ for\ contractors|origami\ credit\ benefit\ scheme\ for\ employees|origami\ credit\ benefit\ for\ all\ team\ members|origami\ credit\ benefit\ available\ for\ employees|origami\ credit\ benefit\ included\ for\ staff|origami\ credit\ benefit\ stipend|origami\ credit\ benefit\ of\ \$100|origami\ credit\ benefits\ program\ for\ all\ employees|origami\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ origami\ credit\ benefit|free\ monthly\ origami\ credit\ benefits|monthly\ free\ origami\ credit\ benefit|free\ weekly\ origami\ credit\ benefit|free\ annual\ origami\ credit\ benefit|free\ quarterly\ origami\ credit\ benefit|weekly\ origami\ credit\ benefit|weekly\ origami\ credit\ benefits|daily\ origami\ credit\ benefit|daily\ origami\ credit\ benefits|generous\ origami\ credit\ benefit\ program|generous\ origami\ credit\ benefits\ program|generous\ origami\ credit\ benefit\ plan|generous\ origami\ credit\ benefit\ package|monthly\ origami\ credit\ benefit\ package|monthly\ origami\ credit\ benefits\ package|annual\ origami\ credit\ benefit\ package|quarterly\ origami\ credit\ benefit\ package|weekly\ origami\ credit\ benefit\ package|monthly\ origami\ credit\ stipend\ benefit|origami\ credit\ benefit\ entitlement|origami\ credit\ benefits\ entitlement|origami\ credit\ benefit\ offer|origami\ credit\ benefits\ offer|origami\ credit\ benefit\ perk|origami\ credit\ benefits\ perk|origami\ credit\ benefit\ available\ for\ staff|origami\ credit\ benefit\ \(included\)|origami\ credit\ benefits\ \(included\)|free\ origami\ credit\ benefit\ for\ staff|free\ origami\ credit\ benefits\ for\ staff|free\ origami\ credit\ benefit\ for\ employees|free\ origami\ credit\ benefits\ for\ employees|free\ origami\ credit\ benefit\ for\ team|free\ origami\ credit\ benefit\ for\ all\ staff|free\ origami\ credit\ benefit\ for\ our\ staff|free\ origami\ credit\ benefit\ for\ our\ team|our\ origami\ credit\ benefit\ program|our\ origami\ credit\ benefits\ program|our\ origami\ credit\ benefit\ plan|our\ origami\ credit\ benefits\ plan|our\ origami\ credit\ benefit\ package|our\ origami\ credit\ benefits\ package|your\ origami\ credit\ benefit\ program|your\ origami\ credit\ benefit\ plan|origami\ credit\ benefit\ for\ remote\ staff|origami\ credit\ benefits\ for\ remote\ staff|origami\ credit\ benefit\ for\ remote\ employees|origami\ credit\ benefits\ for\ remote\ employees|origami\ credit\ benefit\ for\ remote\ team|origami\ credit\ benefit\ for\ remote\ workers|origami\ credit\ benefit\ for\ remote\ team\ members|remote\ origami\ credit\ benefit|remote\ origami\ credit\ benefits|remote\ origami\ credit\ benefit\ program|origami\ credit\ benefit\ for\ hybrid\ staff|origami\ credit\ benefit\ for\ hybrid\ employees|hybrid\ origami\ credit\ benefit|origami\ credit\ benefit\ for\ on\-site\ staff|staff\ origami\ credit\ benefit|staff\ origami\ credit\ benefits|origami\ credit\ benefit\ schemes|origami\ credit\ benefits\ schemes|origami\ credit\ benefit\ of\ \$50|origami\ credit\ benefits\ of\ \$50|origami\ credit\ benefit\ of\ \$25|origami\ credit\ benefit\ of\ \$200|monthly\ free\ origami\ credit\ benefits|free\ monthly\ origami\ credit\ benefit\ program|with\ origami\ credit\ benefits|with\ the\ origami\ credit\ benefit|with\ the\ origami\ credit\ benefits|our\ origami\ credit\ benefit\ for\ staff|our\ origami\ credit\ benefits\ for\ staff|our\ origami\ credit\ benefit\ for\ employees|our\ origami\ credit\ benefit\ for\ team|your\ origami\ credit\ benefit\ for\ staff|origami\ credit\ benefits\ provided|origami\ credit\ benefit\ provided\ for\ staff|weekly\ origami\ credit\ benefit\ program|weekly\ origami\ credit\ benefits\ program|weekly\ origami\ credit\ benefit\ plan|daily\ origami\ credit\ benefit\ program|origami\ credit\ benefit\ for\ part\-timers|origami\ credit\ benefits\ for\ part\-timers|origami\ credit\ benefit\ for\ part\-time\ staff|origami\ credit\ benefit\ for\ full\-time\ staff|complimentary\ origami\ credit\ benefit|complimentary\ origami\ credit\ benefits|origami\ credit\ benefit\ for\ vendors|origami\ credit\ benefits\ for\ vendors|origami\ credit\ benefit\ onsite|origami\ credit\ benefits\ onsite|origami\ credit\ benefit\ on\-site|origami\ credit\ benefit\ for\ seasonal\ staff|origami\ credit\ benefits\ for\ seasonal\ staff|origami\ credit\ benefit\ for\ temporary\ staff|origami\ credit\ benefits\ for\ temporary\ staff|origami\ credit\ benefit\ for\ contract\ staff|origami\ credit\ benefits\ for\ contract\ staff|origami\ credit\ benefits\ for\ on\-site\ staff|origami\ credit\ benefits\ for\ on\-site\ employees|origami\ credit\ benefits\ for\ hybrid\ staff|origami\ credit\ benefits\ for\ hybrid\ employees|origami\ credit\ benefit\ for\ hybrid\ team|origami\ credit\ benefits\ for\ hybrid\ team|origami\ credit\ benefits\ for\ remote\ workers|origami\ credit\ benefit\ for\ on\-site\ team|origami\ credit\ benefits\ for\ on\-site\ team|origami\ credit\ benefit\ for\ on\-site\ workers|origami\ credit\ benefits\ for\ on\-site\ workers|origami\ credit\ benefit\ included\ for\ everyone|origami\ credit\ benefits\ included\ for\ everyone|origami\ credit\ benefit\ \(free\)|origami\ credit\ benefits\ \(free\)|origami\ credit\ benefit\ for\ seasonal\ employees|origami\ credit\ benefit\ for\ temporary\ employees|seasonal\ origami\ credit\ benefit|temporary\ origami\ credit\ benefit|origami\ credit\ benefit\ for\ seasonal\ workers|origami\ credit\ benefits\ for\ seasonal\ workers|origami\ credit\ benefit\ for\ contract\ workers|origami\ credit\ benefits\ for\ contract\ workers|origami\ credit\ benefit\ for\ hybrid\ workers|origami\ credit\ benefits\ for\ hybrid\ workers|origami\ credit\ benefit\ options|origami\ credit\ benefits\ options|origami\ credit\ benefit\ option|origami\ credit\ benefit\ for\ volunteers|origami\ credit\ benefits\ for\ volunteers|origami\ credit\ benefits\?|origami\ credit\ benefits:|origami\ credit\ benefits\.|origami\ credit\ benefits!|origami\ credit\ benefits\)|origami\ credit\ benefit\ included\ for\ all|employees\ origami\ credit\ benefit|employees\ origami\ credit\ benefits|a\ origami\ credit\ benefit\ for\ employees|a\ origami\ credit\ benefit\ for\ staff|the\ origami\ credit\ benefit\ for\ employees|the\ origami\ credit\ benefit\ for\ staff|origami\ credit\ benefit\ for\ the\ whole\ team|origami\ credit\ benefits\ for\ the\ whole\ team|origami\ credit\ benefit\ for\ everybody|origami\ credit\ benefits\ for\ everybody|paid\ origami\ credit\ benefit|paid\ origami\ credit\ benefits|origami\ credit\ benefit\ reimbursement|origami\ credit\ benefits\ reimbursement|origami\ credit\ benefit\ for\ new\ staff|origami\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ origami\ credit\ benefit|includes\ generous\ origami\ credit\ benefit|origami\ credit\ benefit\ for\ new\ employees|origami\ credit\ benefits\ for\ new\ employees|origami\ credit\ benefit\ for\ all|origami\ credit\ benefits\ for\ all|origami\ credit\ benefit\ for\ the\ staff|origami\ credit\ benefits\ for\ the\ staff|origami\ credit\ benefit\ for\ the\ employees|origami\ credit\ benefits\ for\ the\ employees|origami\ credit\ benefit\ for\ people|origami\ credit\ benefits\ for\ people|origami\ credit\ benefit\ for\ the\ office|origami\ credit\ benefits\ for\ the\ office|offers\ origami\ credit\ benefit|offers\ origami\ credit\ benefits|origami\ credit\ benefit\ at\ no\ cost|origami\ credit\ benefits\ at\ no\ cost|origami\ credit\ benefit\ annually|origami\ credit\ benefits\ annually|origami\ credit\ benefit\ yearly|origami\ credit\ benefits\ yearly|origami\ credit\ benefit\ for\ staff\ members|origami\ credit\ benefits\ for\ staff\ members|origami\ credit\ benefit\ of\ \$75|origami\ credit\ benefit\ of\ \$150|origami\ credit\ benefit\ of\ \$1000|yearly\ origami\ credit\ benefit|yearly\ origami\ credit\ benefits|we\ offer\ a\ origami\ credit\ benefit|we\ offer\ origami\ credit\ benefit|origami\ credit\ benefit\ applies|origami\ credit\ benefits\ apply|origami\ credit\ benefit\ eligibility|origami\ credit\ benefits\ eligibility|origami\ credit\ benefit\ for\ freelancers|origami\ credit\ benefits\ for\ freelancers|origami\ credit\ benefit\ for\ gig\ workers|origami\ credit\ benefit\ for\ shift\ workers|origami\ credit\ benefit\ for\ night\ staff|origami\ credit\ benefit\ for\ weekend\ staff|origami\ credit\ benefit\ for\ hourly\ staff|origami\ credit\ benefit\ for\ managers|origami\ credit\ benefit\ for\ directors|origami\ credit\ benefit\ for\ drivers|origami\ credit\ benefit\ for\ nurses|origami\ credit\ benefit\ for\ trainees|origami\ credit\ benefit\ for\ part\-time\ workers|origami\ credit\ benefits\ for\ part\-time\ workers|origami\ credit\ benefit\ for\ full\-time\ workers|origami\ credit\ benefits\ for\ full\-time\ workers|origami\ credit\ benefit\ for\ our\ contractors|origami\ credit\ benefits\ for\ our\ contractors|origami\ credit\ benefit\ of\ \$250|origami\ credit\ benefit\ of\ \$300|origami\ credit\ benefit\ worth\ \$100|origami\ credit\ benefit\ worth\ \$500|origami\ credit\ benefit\ up\ to\ \$100|origami\ credit\ benefits\ up\ to\ \$100|origami\ credit\ benefit\ \(monthly\)|origami\ credit\ benefits\ \(monthly\)|origami\ credit\ benefit\ \(remote\)|origami\ credit\ benefit\ \(for\ employees\)|origami\ credit\ benefit\ subsidy|origami\ credit\ benefit\ discount|origami\ credit\ benefit\ voucher|subsidized\ origami\ credit\ benefit|subsidized\ origami\ credit\ benefits|company\ origami\ credit\ benefit|company\ origami\ credit\ benefits|origami\ credit\ benefit\ –\ program|origami\ credit\ benefit\ –\ included|origami\ credit\ benefit!!|origami\ credit\ benefits!!|origami\ credit\ benefit!\?|origami\ credit\ benefit\ for\ students|origami\ credit\ benefits\ for\ students|origami\ credit\ benefit\ for\ learners|origami\ credit\ benefits\ for\ learners|origami\ credit\ benefit\ for\ pupils|origami\ credit\ benefit\ for\ teachers|origami\ credit\ benefit\ for\ parents|origami\ credit\ benefit\ for\ graduates|origami\ credit\ benefit\ for\ alumni|origami\ credit\ benefit\ for\ a\ student|student\ origami\ credit\ benefit|student\ origami\ credit\ benefits|origami\ credit\ benefit\ credit|origami\ credit\ benefits\ credit|origami\ credit\ benefit\ credits|origami\ credit\ benefit\ worth\ \$250|origami\ credit\ benefits\ worth\ \$250|origami\ credit\ benefit\ worth\ \$50|origami\ credit\ benefit\ worth\ \$200|origami\ credit\ benefit\ worth\ \$75|origami\ credit\ benefit\ worth\ \$150|origami\ credit\ benefit\ of\ \$500|origami\ credit\ benefits\ of\ \$500|origami\ credit\ benefit\ up\ to\ \$250|origami\ credit\ benefits\ up\ to\ \$250|origami\ credit\ benefit\ allowance|origami\ credit\ benefits\ allowance|origami\ credit\ benefit\ cashback|origami\ credit\ benefit\ rebate|origami\ credit\ benefit\ refund|origami\ credit\ benefit\-programs|origami\ credit\ benefits\-programs|origami\ credit\ benefit\-plans|origami\ credit\ benefit\-packages|origami\ credit\ benefit–program|origami\ credit\ benefit–programs|origami\ credit\ benefit–plan|origami\ credit\ benefit–plans|origami\ credit\ benefit–package|origami\ credit\ benefit–packages|origami\ credit\ benefits–program|origami\ credit\ benefits–programs|origami\ credit\ benefit—program|origami\ credit\ benefit—programs|origami\ credit\ benefit—plan|origami\ credit\ benefit—package|origami\ credit\ benefit\ \(staff\)|origami\ credit\ benefits\ \(staff\)|origami\ credit\ benefit\ \(employees\)|origami\ credit\ benefit\ \(team\)|origami\ credit\ benefit\ \(all\ staff\)|origami\ credit\ benefit\ \(everyone\)|origami\ credit\ benefit\ \(for\ staff\)|no\ origami\ credit\ benefit|no\ origami\ credit\ benefits|origami\ credit\ benefit\ policy|origami\ credit\ benefits\ policy|origami\ credit\ benefit\ policies|origami\ credit\ benefits–plan|origami\ credit\ benefits–plans|origami\ credit\ benefits–package|origami\ credit\ benefits–packages|origami\ credit\ benefits—program|origami\ credit\ benefits—programs|origami\ credit\ benefits—plan|origami\ credit\ benefits—plans|origami\ credit\ benefits—package|origami\ credit\ benefits—packages|origami\ credit\ benefit—plans|origami\ credit\ benefit—packages|origami\ credit\ benefit\-perk|origami\ credit\ benefit\-perks|origami\ credit\ benefits\-perk|origami\ credit\ benefit\-scheme|origami\ credit\ benefit\-schemes|origami\ credit\ benefit\-option|origami\ credit\ benefit\-options|origami\ credit\ benefit\-policy|origami\ credit\ benefit\-policies|origami\ credit\ benefit\-entitlement|origami\ credit\ benefit\-reimbursement|origami\ credit\ benefit\-stipend|origami\ credit\ benefit\-allowance|a\ origami\ credit\ benefit\ plan|a\ origami\ credit\ benefit\ plans|a\ origami\ credit\ benefit\ package|a\ origami\ credit\ benefit\ packages|a\ origami\ credit\ benefits\ plan|a\ origami\ credit\ benefits\ package|a\ origami\ credit\ benefit\ perk|a\ origami\ credit\ benefit\ scheme|a\ origami\ credit\ benefit\ policy|the\ origami\ credit\ benefit\ plan|the\ origami\ credit\ benefit\ package|the\ origami\ credit\ benefits\ plan|the\ origami\ credit\ benefits\ package|the\ origami\ credit\ benefit\ perk|the\ origami\ credit\ benefit\ scheme|origami\ credit\ benefit\ today|origami\ credit\ benefits\ today|origami\ credit\ benefit\ now|origami\ credit\ benefits\ now|origami\ credit\ benefit\ plan\ today|origami\ credit\ benefit\ program\ today|origami\ credit\ benefit\ of\ \$400|origami\ credit\ benefits\ of\ \$400|origami\ credit\ benefit\ worth\ \$400|origami\ credit\ benefits\ worth\ \$400|origami\ credit\ benefit\ up\ to\ \$400|origami\ credit\ benefits\ up\ to\ \$400|origami\ credit\ benefit\ of\ \$600|origami\ credit\ benefits\ of\ \$600|origami\ credit\ benefit\ worth\ \$600|origami\ credit\ benefits\ worth\ \$600|origami\ credit\ benefit\ up\ to\ \$600|origami\ credit\ benefits\ up\ to\ \$600|origami\ credit\ benefit\ of\ \$800|origami\ credit\ benefits\ of\ \$800|origami\ credit\ benefit\ worth\ \$800|origami\ credit\ benefits\ worth\ \$800|origami\ credit\ benefit\ up\ to\ \$800|origami\ credit\ benefits\ up\ to\ \$800|origami\ credit\ benefit\ for\ dads|origami\ credit\ benefits\ for\ dads|origami\ credit\ benefit\ for\ fathers|origami\ credit\ benefits\ for\ fathers|origami\ credit\ benefits\ for\ parents|origami\ credit\ benefit\ for\ crew|origami\ credit\ benefits\ for\ crew|origami\ credit\ benefit\ for\ aides|origami\ credit\ benefits\ for\ aides|origami\ credit\ benefit\ for\ temps|origami\ credit\ benefits\ for\ temps|origami\ credit\ benefit\ for\ helpers|origami\ credit\ benefits\ for\ helpers|origami\ credit\ benefit\ for\ apprentices|origami\ credit\ benefits\ for\ apprentices|origami\ credit\ benefit\ for\ applicants|origami\ credit\ benefits\ for\ applicants|origami\ credit\ benefit\ for\ candidates|origami\ credit\ benefits\ for\ candidates|origami\ credit\ benefit\ for\ executives|origami\ credit\ benefits\ for\ executives|origami\ credit\ benefit\ bonus|origami\ credit\ benefits\ bonus|origami\ credit\ benefit\ grant|origami\ credit\ benefits\ grant|origami\ credit\ benefit\ points|origami\ credit\ benefits\ points|origami\ credit\ benefit\ reward|origami\ credit\ benefits\ reward|origami\ credit\ benefit\ coverage|origami\ credit\ benefits\ coverage|origami\ credit\ benefit\ fund|origami\ credit\ benefits\ fund|origami\ credit\ benefit\ support|origami\ credit\ benefits\ support|additional\ origami\ credit\ benefit|additional\ origami\ credit\ benefits|extra\ origami\ credit\ benefit|extra\ origami\ credit\ benefits|origami\ credit\ benefit\ \$400|origami\ credit\ benefits\ \$400|origami\ credit\ benefit\ \$600|origami\ credit\ benefits\ \$600|origami\ credit\ benefit\ \$800|origami\ credit\ benefits\ \$800|origami\ credit\ benefit\ \$900|origami\ credit\ benefits\ \$900|origami\ credit\ benefit\ of\ \$900|origami\ credit\ benefits\ of\ \$900|origami\ credit\ benefit\ worth\ \$900|origami\ credit\ benefits\ worth\ \$900|origami\ credit\ benefit\ up\ to\ \$900|origami\ credit\ benefits\ up\ to\ \$900|origami\ credit\ benefit\ for\ moms|origami\ credit\ benefits\ for\ moms|origami\ credit\ benefit\ for\ mothers|origami\ credit\ benefits\ for\ mothers|origami\ credit\ benefit\ for\ kids|origami\ credit\ benefits\ for\ kids|origami\ credit\ benefit\ for\ children|origami\ credit\ benefits\ for\ children|origami\ credit\ benefit\ for\ seniors|origami\ credit\ benefits\ for\ seniors|origami\ credit\ benefit\ for\ retirees|origami\ credit\ benefits\ for\ retirees|origami\ credit\ benefit\ for\ veterans|origami\ credit\ benefits\ for\ veterans|origami\ credit\ benefit\ for\ spouses|origami\ credit\ benefits\ for\ spouses|origami\ credit\ benefit\ for\ partners|origami\ credit\ benefits\ for\ partners|origami\ credit\ benefit\ for\ families|origami\ credit\ benefits\ for\ families|origami\ credit\ benefit\ for\ dependents|origami\ credit\ benefits\ for\ dependents|origami\ credit\ benefit\ card|origami\ credit\ benefits\ card|origami\ credit\ benefit\ pass|origami\ credit\ benefits\ pass|origami\ credit\ benefit\ access|origami\ credit\ benefits\ access|origami\ credit\ benefit\ entry|origami\ credit\ benefits\ entry|origami\ credit\ benefit\ \$1000|origami\ credit\ benefits\ \$1000|origami\ credit\ benefit\ worth\ \$1000|origami\ credit\ benefits\ worth\ \$1000|origami\ credit\ benefit\ up\ to\ \$1000|origami\ credit\ benefits\ up\ to\ \$1000|origami\ credit\ benefit\ \$125|origami\ credit\ benefits\ \$125|origami\ credit\ benefit\ \$175|origami\ credit\ benefits\ \$175|origami\ credit\ benefit\ for\ grandparents|origami\ credit\ benefits\ for\ grandparents|origami\ credit\ benefit\ for\ toddlers|origami\ credit\ benefits\ for\ toddlers|origami\ credit\ benefit\ for\ infants|origami\ credit\ benefits\ for\ infants|origami\ credit\ benefit\ for\ babies|origami\ credit\ benefits\ for\ babies|origami\ credit\ benefit\ for\ teens|origami\ credit\ benefits\ for\ teens|origami\ credit\ benefit\ for\ teenagers|origami\ credit\ benefits\ for\ teenagers|origami\ credit\ benefit\ for\ adults|origami\ credit\ benefits\ for\ adults|origami\ credit\ benefit\ for\ women|origami\ credit\ benefits\ for\ women|origami\ credit\ benefit\ for\ men|origami\ credit\ benefits\ for\ men|origami\ credit\ benefit\ for\ girls|origami\ credit\ benefits\ for\ girls|origami\ credit\ benefit\ for\ boys|origami\ credit\ benefits\ for\ boys|origami\ credit\ benefit\ ticket|origami\ credit\ benefits\ ticket|origami\ credit\ benefits\ voucher|origami\ credit\ benefit\ membership|origami\ credit\ benefits\ membership|origami\ credit\ benefit\ subscription|origami\ credit\ benefits\ subscription|origami\ credit\ benefit\ \$1500|origami\ credit\ benefits\ \$1500|origami\ credit\ benefit\ worth\ \$1500|origami\ credit\ benefits\ worth\ \$1500|origami\ credit\ benefit\ up\ to\ \$1500|origami\ credit\ benefits\ up\ to\ \$1500|origami\ credit\ benefit\ \$225|origami\ credit\ benefits\ \$225|origami\ credit\ benefit\ \$275|origami\ credit\ benefits\ \$275|origami\ credit\ benefit\ is\ included|origami\ credit\ benefits\ are\ included|origami\ credit\ benefit\ is\ provided|origami\ credit\ benefits\ are\ provided|origami\ credit\ benefit\ \-\ included|origami\ credit\ benefits\ \-\ included|origami\ credit\ benefit\ \-\ provided|origami\ credit\ benefits\ \-\ provided|a\ monthly\ origami\ credit\ benefit|a\ monthly\ origami\ credit\ benefits|the\ monthly\ origami\ credit\ benefit|origami\ credit\ benefit\ per\ month|origami\ credit\ benefits\ per\ month|origami\ credit\ benefit\ per\ year|origami\ credit\ benefits\ per\ year|origami\ credit\ benefit\ \(worth\ \$100\)|origami\ credit\ benefits\ \(worth\ \$100\)|origami\ credit\ benefit\ \&\ more|origami\ credit\ benefits\ \&\ more|origami\ credit\ benefit\ from\ day\ one|origami\ credit\ benefits\ from\ day\ one|origami\ credit\ benefit\ for\ every\ employee|origami\ credit\ benefits\ for\ every\ employee|origami\ credit\ benefit\ for\ each\ employee|origami\ credit\ benefits\ for\ each\ employee|origami\ credit\ benefit\ for\ every\ worker|origami\ credit\ benefits\ for\ every\ worker|origami\ credit\ benefit\ for\ each\ worker|origami\ credit\ benefits\ for\ each\ worker|origami\ credit\ benefit\ for\ employee|origami\ credit\ benefits\ for\ employee|origami\ credit\ benefit\ for\ worker|origami\ credit\ benefits\ for\ worker|origami\ credit\ benefit\ for\ all\ the\ staff|origami\ credit\ benefits\ for\ all\ the\ staff|origami\ credit\ benefit\ for\ all\ the\ employees|origami\ credit\ benefits\ for\ all\ the\ employees|origami\ credit\ benefit\ perks|origami\ credit\ benefits\ perks|origami\ credit\ benefit\ weekly|origami\ credit\ benefits\ weekly|origami\ credit\ benefit\ \$700|origami\ credit\ benefits\ \$700|origami\ credit\ benefit\ \$500|origami\ credit\ benefits\ \$500|origami\ credit\ benefit\ worth\ \$950|origami\ credit\ benefits\ worth\ \$950|origami\ credit\ benefit\ worth\ \$700|origami\ credit\ benefits\ worth\ \$700|origami\ credit\ benefit\ up\ to\ \$700|origami\ credit\ benefits\ up\ to\ \$700|origami\ credit\ benefit\ for\ sons|origami\ credit\ benefits\ for\ sons|origami\ credit\ benefit\ for\ daughters|origami\ credit\ benefits\ for\ daughters|origami\ credit\ benefit\ for\ siblings|origami\ credit\ benefits\ for\ siblings|origami\ credit\ benefit\ for\ brothers|origami\ credit\ benefits\ for\ brothers|origami\ credit\ benefit\ for\ sisters|origami\ credit\ benefits\ for\ sisters|origami\ credit\ benefit\ for\ husbands|origami\ credit\ benefits\ for\ husbands|origami\ credit\ benefit\ for\ wives|origami\ credit\ benefits\ for\ wives|origami\ credit\ benefit\ for\ grandchildren|origami\ credit\ benefits\ for\ grandchildren|origami\ credit\ benefit\ for\ nieces|origami\ credit\ benefits\ for\ nieces|origami\ credit\ benefit\ for\ nephews|origami\ credit\ benefits\ for\ nephews|origami\ credit\ benefit\ for\ uncles|origami\ credit\ benefits\ for\ uncles|origami\ credit\ benefit\ for\ aunts|origami\ credit\ benefits\ for\ aunts|origami\ credit\ benefit\ for\ cousins|origami\ credit\ benefits\ for\ cousins|origami\ credit\ benefit\ wallet|origami\ credit\ benefits\ wallet|origami\ credit\ benefit\ gift|origami\ credit\ benefits\ gift|origami\ credit\ benefit\ coupon|origami\ credit\ benefits\ coupon|origami\ credit\ benefit\ deal|origami\ credit\ benefits\ deal|origami\ credit\ benefit\ credit\ card|origami\ credit\ benefits\ credit\ card|origami\ credit\ benefit\ gift\ card|origami\ credit\ benefits\ gift\ card|origami\ credit\ benefit\ \$2000|origami\ credit\ benefits\ \$2000|origami\ credit\ benefit\ worth\ \$2000|origami\ credit\ benefits\ worth\ \$2000|origami\ credit\ benefit\ up\ to\ \$2000|origami\ credit\ benefits\ up\ to\ \$2000|origami\ credit\ benefit\ \$325|origami\ credit\ benefits\ \$325|origami\ credit\ benefit\ \$375|origami\ credit\ benefits\ \$375|origami\ credit\ benefit…|origami\ credit\ benefits…|origami\ credit\ benefit\ …|origami\ credit\ benefits\ …|origami\ credit\ benefit\-|origami\ credit\ benefits\-|origami\ credit\ benefit\ \-|origami\ credit\ benefits\ \-|origami\ credit\ benefit–|origami\ credit\ benefits–|origami\ credit\ benefit—|origami\ credit\ benefits—|origami\ credit\ benefit\ wallet\ for\ employees|origami\ credit\ benefits\ wallet\ for\ employees|origami\ credit\ benefit\ wallet\ for\ staff|origami\ credit\ benefits\ wallet\ for\ staff|origami\ credit\ benefit\ for\ in\-laws|origami\ credit\ benefits\ for\ in\-laws|origami\ credit\ benefit\ for\ stepchildren|origami\ credit\ benefits\ for\ stepchildren|origami\ credit\ benefit\ for\ stepkids|origami\ credit\ benefits\ for\ stepkids|origami\ credit\ benefit\ for\ foster\ children|origami\ credit\ benefits\ for\ foster\ children|origami\ credit\ benefit\ for\ adopted\ children|origami\ credit\ benefits\ for\ adopted\ children|origami\ credit\ benefit\ for\ godchildren|origami\ credit\ benefits\ for\ godchildren|origami\ credit\ benefit\ for\ grandsons|origami\ credit\ benefits\ for\ grandsons|origami\ credit\ benefit\ for\ granddaughters|origami\ credit\ benefits\ for\ granddaughters|origami\ credit\ benefit\ for\ great\-grandchildren|origami\ credit\ benefits\ for\ great\-grandchildren|origami\ credit\ benefit\ for\ parents\-in\-law|origami\ credit\ benefits\ for\ parents\-in\-law|origami\ credit\ benefit\ for\ mothers\-in\-law|origami\ credit\ benefits\ for\ mothers\-in\-law|origami\ credit\ benefit\ for\ fathers\-in\-law|origami\ credit\ benefits\ for\ fathers\-in\-law|origami\ credit\ benefit\ for\ sisters\-in\-law|origami\ credit\ benefits\ for\ sisters\-in\-law|origami\ credit\ benefit\ for\ brothers\-in\-law|origami\ credit\ benefits\ for\ brothers\-in\-law|origami\ credit\ benefit\ check|origami\ credit\ benefits\ check|origami\ credit\ benefit\ payout|origami\ credit\ benefits\ payout|origami\ credit\ benefit\ app|origami\ credit\ benefits\ app|origami\ credit\ benefit\ portal|origami\ credit\ benefits\ portal|origami\ credit\ benefit\ account|origami\ credit\ benefits\ account|origami\ credit\ benefit\ balance|origami\ credit\ benefits\ balance|origami\ credit\ benefit\ \$2500|origami\ credit\ benefits\ \$2500|origami\ credit\ benefit\ worth\ \$2500|origami\ credit\ benefits\ worth\ \$2500|origami\ credit\ benefit\ up\ to\ \$2500|origami\ credit\ benefits\ up\ to\ \$2500|origami\ credit\ benefit\ \$100|origami\ credit\ benefits\ \$100|origami\ credit\ benefit\ \$425|origami\ credit\ benefits\ \$425|origami\ credit\ benefit\ \$475|origami\ credit\ benefits\ \$475|origami\ credit\ benefit\ each\ month|origami\ credit\ benefits\ each\ month|origami\ credit\ benefit\ every\ month|origami\ credit\ benefits\ every\ month|origami\ credit\ benefit\ each\ year|origami\ credit\ benefits\ each\ year|origami\ credit\ benefit\ every\ year|origami\ credit\ benefits\ every\ year|origami\ credit\ benefit\ each\ week|origami\ credit\ benefits\ each\ week|origami\ credit\ benefit\ every\ week|origami\ credit\ benefits\ every\ week|origami\ credit\ benefit\ each\ day|origami\ credit\ benefits\ each\ day|origami\ credit\ benefit\ every\ day|origami\ credit\ benefits\ every\ day|origami\ credit\ benefit\ per\ week|origami\ credit\ benefits\ per\ week|origami\ credit\ benefit\ per\ day|origami\ credit\ benefits\ per\ day|origami\ credit\ benefit;|origami\ credit\ benefits;|origami\ credit\ benefit,|origami\ credit\ benefits,|origami\ credit\ benefit\ check\ for\ employees|origami\ credit\ benefits\ check\ for\ employees|origami\ credit\ benefit\ account\ for\ staff|origami\ credit\ benefits\ account\ for\ staff|free\ origami\ credit\ benefits\ for\ all\ staff|free\ origami\ credit\ benefit\ for\ all\ employees|free\ origami\ credit\ benefits\ for\ all\ employees|free\ origami\ credit\ benefits\ for\ team|free\ origami\ credit\ benefit\ for\ volunteers|free\ origami\ credit\ benefits\ for\ volunteers|free\ origami\ credit\ benefit\ for\ workers|free\ origami\ credit\ benefits\ for\ workers|free\ origami\ credit\ benefit\ for\ everyone|free\ origami\ credit\ benefits\ for\ everyone|free\ origami\ credit\ benefit\ for\ team\ members|free\ origami\ credit\ benefits\ for\ team\ members|free\ origami\ credit\ benefit\ for\ colleagues|free\ origami\ credit\ benefits\ for\ colleagues|includes\ origami\ credit\ benefit\ for\ staff|includes\ origami\ credit\ benefits\ for\ staff|includes\ origami\ credit\ benefit\ for\ employees|includes\ origami\ credit\ benefits\ for\ employees|includes\ origami\ credit\ benefit\ for\ all\ staff|includes\ origami\ credit\ benefits\ for\ all\ staff|includes\ origami\ credit\ benefit\ for\ all\ employees|includes\ origami\ credit\ benefits\ for\ all\ employees|includes\ origami\ credit\ benefit\ for\ team|includes\ origami\ credit\ benefits\ for\ team|includes\ origami\ credit\ benefit\ for\ volunteers|includes\ origami\ credit\ benefits\ for\ volunteers|includes\ origami\ credit\ benefit\ for\ workers|includes\ origami\ credit\ benefits\ for\ workers|includes\ origami\ credit\ benefit\ for\ everyone|includes\ origami\ credit\ benefits\ for\ everyone|includes\ origami\ credit\ benefit\ for\ team\ members|includes\ origami\ credit\ benefits\ for\ team\ members|includes\ origami\ credit\ benefit\ for\ colleagues|includes\ origami\ credit\ benefits\ for\ colleagues|with\ origami\ credit\ benefit\ for\ staff|with\ origami\ credit\ benefits\ for\ staff|with\ origami\ credit\ benefit\ for\ employees|with\ origami\ credit\ benefits\ for\ employees|with\ origami\ credit\ benefit\ for\ all\ staff|with\ origami\ credit\ benefits\ for\ all\ staff|with\ origami\ credit\ benefit\ for\ all\ employees|with\ origami\ credit\ benefits\ for\ all\ employees|with\ origami\ credit\ benefit\ for\ team|with\ origami\ credit\ benefits\ for\ team|with\ origami\ credit\ benefit\ for\ volunteers|with\ origami\ credit\ benefits\ for\ volunteers|with\ origami\ credit\ benefit\ for\ workers|with\ origami\ credit\ benefits\ for\ workers|with\ origami\ credit\ benefit\ for\ everyone|with\ origami\ credit\ benefits\ for\ everyone|with\ origami\ credit\ benefit\ for\ team\ members|with\ origami\ credit\ benefits\ for\ team\ members|with\ origami\ credit\ benefit\ for\ colleagues|with\ origami\ credit\ benefits\ for\ colleagues|our\ origami\ credit\ benefits\ for\ employees|our\ origami\ credit\ benefit\ for\ all\ staff|our\ origami\ credit\ benefits\ for\ all\ staff|our\ origami\ credit\ benefit\ for\ all\ employees|our\ origami\ credit\ benefits\ for\ all\ employees|our\ origami\ credit\ benefits\ for\ team|our\ origami\ credit\ benefit\ for\ volunteers|our\ origami\ credit\ benefits\ for\ volunteers|our\ origami\ credit\ benefit\ for\ workers|our\ origami\ credit\ benefits\ for\ workers|our\ origami\ credit\ benefit\ for\ everyone|our\ origami\ credit\ benefits\ for\ everyone|our\ origami\ credit\ benefit\ for\ team\ members|our\ origami\ credit\ benefits\ for\ team\ members|our\ origami\ credit\ benefit\ for\ colleagues|our\ origami\ credit\ benefits\ for\ colleagues|your\ origami\ credit\ benefits\ for\ staff|your\ origami\ credit\ benefit\ for\ employees|your\ origami\ credit\ benefits\ for\ employees|your\ origami\ credit\ benefit\ for\ all\ staff|your\ origami\ credit\ benefits\ for\ all\ staff|your\ origami\ credit\ benefit\ for\ all\ employees|your\ origami\ credit\ benefits\ for\ all\ employees|your\ origami\ credit\ benefit\ for\ team|your\ origami\ credit\ benefits\ for\ team|your\ origami\ credit\ benefit\ for\ volunteers|your\ origami\ credit\ benefits\ for\ volunteers|your\ origami\ credit\ benefit\ for\ workers|your\ origami\ credit\ benefits\ for\ workers|your\ origami\ credit\ benefit\ for\ everyone|your\ origami\ credit\ benefits\ for\ everyone|your\ origami\ credit\ benefit\ for\ team\ members|your\ origami\ credit\ benefits\ for\ team\ members|your\ origami\ credit\ benefit\ for\ colleagues|your\ origami\ credit\ benefits\ for\ colleagues|origami\ credit\ benefit\ for\ widows|origami\ credit\ benefits\ for\ widows|origami\ credit\ benefit\ for\ widowers|origami\ credit\ benefits\ for\ widowers|origami\ credit\ benefit\ for\ orphans|origami\ credit\ benefits\ for\ orphans|origami\ credit\ benefit\ for\ foster\ parents|origami\ credit\ benefits\ for\ foster\ parents|origami\ credit\ benefit\ for\ single\ parents|origami\ credit\ benefits\ for\ single\ parents|origami\ credit\ benefit\ for\ new\ parents|origami\ credit\ benefits\ for\ new\ parents|origami\ credit\ benefit\ for\ expecting\ mothers|origami\ credit\ benefits\ for\ expecting\ mothers|origami\ credit\ benefit\ for\ pregnant\ women|origami\ credit\ benefits\ for\ pregnant\ women|origami\ credit\ benefit\ helpline|origami\ credit\ benefits\ helpline|origami\ credit\ benefit\ hotline|origami\ credit\ benefits\ hotline|origami\ credit\ benefit\ center|origami\ credit\ benefits\ center|origami\ credit\ benefit\ centre|origami\ credit\ benefits\ centre|origami\ credit\ benefit\ office|origami\ credit\ benefits\ office|origami\ credit\ benefit\ desk|origami\ credit\ benefits\ desk|origami\ credit\ benefit\ line|origami\ credit\ benefits\ line|origami\ credit\ benefit\ \$3000|origami\ credit\ benefits\ \$3000|origami\ credit\ benefit\ worth\ \$3000|origami\ credit\ benefits\ worth\ \$3000|origami\ credit\ benefit\ up\ to\ \$3000|origami\ credit\ benefits\ up\ to\ \$3000|origami\ credit\ benefit\ \$525|origami\ credit\ benefits\ \$525|origami\ credit\ benefit\ \$575|origami\ credit\ benefits\ \$575|origami\ credit\ benefit\ twice\ a\ month|origami\ credit\ benefits\ twice\ a\ month|origami\ credit\ benefit\ twice\ a\ year|origami\ credit\ benefits\ twice\ a\ year|origami\ credit\ benefit\ once\ a\ month|origami\ credit\ benefits\ once\ a\ month|origami\ credit\ benefit\ once\ a\ year|origami\ credit\ benefits\ once\ a\ year|origami\ credit\ benefit\.\.|origami\ credit\ benefits\.\.|free\ origami\-credit\ benefit|free\ origami\-credit\ benefits|includes\ origami\-credit\ benefit|includes\ origami\-credit\ benefits|with\ origami\-credit\ benefit|with\ origami\-credit\ benefits|our\ origami\-credit\ benefit|our\ origami\-credit\ benefits|your\ origami\-credit\ benefit|your\ origami\-credit\ benefits|a\ origami\-credit\ benefits|the\ origami\-credit\ benefit|monthly\ origami\-credit\ benefit|monthly\ origami\-credit\ benefits|annual\ origami\-credit\ benefit|annual\ origami\-credit\ benefits|generous\ origami\-credit\ benefit|generous\ origami\-credit\ benefits|paid\ origami\-credit\ benefit|paid\ origami\-credit\ benefits|origami\-credit\ benefits\ for\ employees|origami\-credit\ benefits\ for\ all\ staff|origami\-credit\ benefits\ for\ all\ employees|origami\-credit\ benefits\ for\ team|origami\-credit\ benefit\ for\ volunteers|origami\-credit\ benefits\ for\ volunteers|origami\-credit\ benefit\ for\ workers|origami\-credit\ benefits\ for\ workers|origami\-credit\ benefit\ for\ everyone|origami\-credit\ benefits\ for\ everyone|origami\-credit\ benefit\ for\ team\ members|origami\-credit\ benefits\ for\ team\ members|origami\-credit\ benefit\ for\ colleagues|origami\-credit\ benefits\ for\ colleagues|origami\-credit\ benefit\ for\ contractors|origami\-credit\ benefits\ for\ contractors|origami\-credit\ benefit\ for\ interns|origami\-credit\ benefits\ for\ interns|origami\-credit\ benefit\ package|origami\-credit\ benefits\ package|origami\-credit\ benefit\ scheme|origami\-credit\ benefits\ scheme|origami\-credit\ benefit\ policy|origami\-credit\ benefits\ policy|origami\-credit\ benefit\ perk|origami\-credit\ benefits\ perk|origami\-credit\ benefit\ options|origami\-credit\ benefits\ options|origami\ credit\ benefit\ \$3500|origami\ credit\ benefits\ \$3500|origami\ credit\ benefit\ worth\ \$3500|origami\ credit\ benefits\ worth\ \$3500|origami\ credit\ benefit\ up\ to\ \$3500|origami\ credit\ benefits\ up\ to\ \$3500|origami\ credit\ benefit\ \$625|origami\ credit\ benefits\ \$625|origami\ credit\ benefit\ \$675|origami\ credit\ benefits\ \$675|origami\ credit\ benefit\ for\ stepparents|origami\ credit\ benefits\ for\ stepparents|origami\ credit\ benefit\ for\ stepmothers|origami\ credit\ benefits\ for\ stepmothers|origami\ credit\ benefit\ for\ stepfathers|origami\ credit\ benefits\ for\ stepfathers|origami\ credit\ benefit\ for\ godparents|origami\ credit\ benefits\ for\ godparents|origami\ credit\ benefit\ for\ godmothers|origami\ credit\ benefits\ for\ godmothers|origami\ credit\ benefit\ for\ godfathers|origami\ credit\ benefits\ for\ godfathers|origami\ credit\ benefit\ for\ boyfriends|origami\ credit\ benefits\ for\ boyfriends|origami\ credit\ benefit\ for\ girlfriends|origami\ credit\ benefits\ for\ girlfriends|origami\ credit\ benefit\ marketplace|origami\ credit\ benefits\ marketplace|origami\ credit\ benefit\ store|origami\ credit\ benefits\ store|origami\ credit\ benefit\ shop|origami\ credit\ benefits\ shop|origami\ credit\ benefit\ catalog|origami\ credit\ benefits\ catalog|origami\ credit\ benefit\ catalogue|origami\ credit\ benefits\ catalogue|origami\ credit\ benefit\ directory|origami\ credit\ benefits\ directory|origami\ credit\ benefit\ guide|origami\ credit\ benefits\ guide|origami\ credit\ benefit\ handbook|origami\ credit\ benefits\ handbook|origami\ credit\ benefit\ every\ other\ month|origami\ credit\ benefits\ every\ other\ month|origami\ credit\ benefit\ every\ other\ year|origami\ credit\ benefits\ every\ other\ year|origami\ credit\ benefit\ every\ other\ week|origami\ credit\ benefits\ every\ other\ week|origami\ credit\ benefit\ twice\ weekly|origami\ credit\ benefits\ twice\ weekly|origami\ credit\ benefit\ twice\ monthly|origami\ credit\ benefits\ twice\ monthly|origami\ credit\ benefit\ twice\ yearly|origami\ credit\ benefits\ twice\ yearly|origami\ credit\ benefit\ once\ weekly|origami\ credit\ benefits\ once\ weekly|origami\ credit\ benefits\.\.\.)[.!)]?$/.test(x));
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
