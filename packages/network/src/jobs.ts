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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\ program|frisbee\ allowance\ provided\ benefit|frisbee\ allowance\ allowance\ benefit|frisbee\ allowance\ stipend\ benefit|frisbee\ allowance\ coverage\ benefit|frisbee\ allowance\ perk\ benefit\ program|frisbee\ allowance\ access\ benefit\ program|frisbee\ allowance\ benefit\ provided|employee\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ included|frisbee\ allowance\ benefit\ package|includes\ frisbee\ allowance\ benefit|free\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\-program|frisbee\-allowance\ benefit\-program|frisbee\ allowance\ benefit\ plan|frisbee\ allowance\ benefit\ offered|frisbee\ allowance\ benefits\ program|frisbee\ allowance\-benefit|frisbee\-allowance\ benefit|frisbee\-allowance\-benefit|frisbee\ allowance\-benefit\ program|frisbee\ allowance\ benefits\ package|employee\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefits\ included|frisbee\-allowance\ benefits|frisbee\ allowance\ benefits\ plan|frisbee\ allowance\ benefits\ offered|includes\ frisbee\ allowance\ benefits|free\ frisbee\ allowance\ benefits|a\ frisbee\ allowance\ benefit|the\ frisbee\ allowance\ benefit|\(frisbee\ allowance\ benefit\)|frisbee\ allowance\ benefit\?|frisbee\ allowance\ benefit:|frisbee–allowance\ benefit|a\ frisbee\ allowance\ benefits|the\ frisbee\ allowance\ benefits|free\ frisbee\ allowance\ benefits\ program|free\ frisbee\ allowance\ benefit\ program|frisbee\ allowance\ benefit\ available|frisbee\ allowance\ benefits\ available|our\ frisbee\ allowance\ benefit|with\ frisbee\ allowance\ benefit|frisbee\ allowance–benefit|frisbee\ allowance\ benefit\ for\ employees|frisbee\ allowance\ benefits\ for\ employees|frisbee\ allowance\ benefit\ for\ staff|frisbee\ allowance\ benefits\ for\ staff|frisbee\ allowance\ benefit\ for\ all\ staff|frisbee\ allowance\ benefits\ for\ all\ staff|frisbee—allowance\ benefit|frisbee\ allowance—benefit|frisbee—allowance\ benefits|frisbee\ allowance—benefits|frisbee–allowance\ benefits|frisbee\ allowance–benefits|frisbee\ allowance\-benefits|frisbee\-allowance\-benefits|frisbee\ allowance\-benefits\ program|frisbee\-allowance\ benefits\ program|frisbee\ allowance\ benefit\ for\ all\ employees|frisbee\ allowance\ benefits\ for\ all\ employees|frisbee\-allowance\ benefit\ program|frisbee\-allowance\ benefit\ plan|frisbee\-allowance\ benefits\ plan|frisbee\ allowance\ benefit\ programs|frisbee\ allowance\ benefits\ programs|frisbee\ allowance\ benefits\-program|frisbee–allowance\ benefit\ program|frisbee—allowance\ benefit\ program|a\ frisbee\ allowance\ benefit\ program|the\ frisbee\ allowance\ benefit\ program|a\ frisbee\ allowance\ benefits\ program|frisbee–allowance–benefit|frisbee–allowance–benefits|frisbee—allowance—benefit|frisbee\ allowance\ benefit\ for\ team|frisbee\ allowance\ benefits\ for\ team|frisbee\ allowance\ benefit\ for\ the\ team|frisbee\ allowance\ benefits\ for\ the\ team|including\ frisbee\ allowance\ benefit|including\ frisbee\ allowance\ benefits|includes\ a\ frisbee\ allowance\ benefit|includes\ the\ frisbee\ allowance\ benefit|including\ a\ frisbee\ allowance\ benefit|including\ the\ frisbee\ allowance\ benefit|your\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\ packages|frisbee\ allowance\ benefit\ plans|frisbee\ allowance\ benefits\ packages|frisbee\ allowance\ benefits\ plans|frisbee\ allowance\ benefit\ for\ everyone|frisbee\ allowance\ benefits\ for\ everyone|frisbee\ allowance\ benefit\ for\ members|frisbee\ allowance\ benefit\ for\ workers|frisbee—allowance—benefits|frisbee\ allowance\ benefit\ for\ colleagues|frisbee\ allowance\ benefit\ for\ teammates|frisbee\ allowance\ benefits\ for\ teammates|frisbee\ allowance\ benefits\ for\ workers|frisbee\ allowance\ benefit\ for\ personnel|frisbee\ allowance\ benefits\ for\ personnel|frisbee\ allowance\ benefit\ program\ for\ employees|frisbee\ allowance\ benefits\ program\ for\ employees|frisbee\ allowance\ benefit\ plan\ for\ staff|frisbee\ allowance\ benefits\ plan\ for\ staff|frisbee\ allowance\ benefit\ program\ for\ staff|frisbee\ allowance\ benefit\ plan\ for\ employees|frisbee\ allowance\ benefits\ program\ for\ staff|frisbee\ allowance\ benefits\ plan\ for\ employees|frisbee\ allowance\ benefit\ for\ our\ staff|frisbee\ allowance\ benefits\ for\ our\ staff|frisbee\ allowance\ benefit\ for\ our\ team|frisbee\ allowance\ benefits\ for\ our\ team|frisbee\ allowance\ benefit\ for\ our\ employees|employee\ frisbee\ allowance\ benefit\ program|employee\ frisbee\ allowance\ benefits\ program|employee\ frisbee\ allowance\ benefit\ plan|employees\ frisbee\ allowance\ benefit\ program|staff\ frisbee\ allowance\ benefit\ program|monthly\ frisbee\ allowance\ benefit|monthly\ frisbee\ allowance\ benefits|monthly\ frisbee\ allowance\ benefit\ program|monthly\ frisbee\ allowance\ benefits\ program|monthly\ frisbee\ allowance\ benefit\ plan|monthly\ frisbee\ allowance\ benefits\ plan|free\ frisbee\ allowance\ benefit\ plan|free\ frisbee\ allowance\ benefits\ plan|frisbee\ allowance\ benefit\ plan\ provided|frisbee\ allowance\ benefits\ plan\ provided|frisbee\ allowance\ benefit\ program\ provided|frisbee\ allowance\ benefit\ package\ provided|our\ frisbee\ allowance\ benefits|frisbee\-allowance\ benefit\ for\ staff|frisbee\-allowance\ benefits\ for\ staff|frisbee\-allowance\ benefit\ for\ employees|frisbee\-allowance\ benefit\ for\ team|frisbee\-allowance\ benefit\ for\ all\ employees|frisbee\-allowance\ benefit\ for\ all\ staff|frisbee\ allowance\ benefit\ for\ contractors|frisbee\ allowance\ benefits\ for\ contractors|frisbee\ allowance\ benefit\ scheme|frisbee\ allowance\ benefits\ scheme|a\ frisbee\-allowance\-benefit|a\ frisbee\-allowance\ benefit|a\ frisbee\ allowance\-benefit|the\ frisbee\-allowance\-benefit|the\ frisbee\-allowance\ benefits|the\ frisbee\ allowance\-benefits|the\ frisbee\-allowance\-benefits|frisbee\-allowance\ benefits\ programs|frisbee\-allowance\-benefits\ programs|frisbee\ allowance\-benefits\ programs|annual\ frisbee\ allowance\ benefit|annual\ frisbee\ allowance\ benefits|annual\ frisbee\ allowance\ benefit\ program|annual\ frisbee\ allowance\ benefit\ plan|frisbee\ allowance\ benefit\ for\ interns|frisbee\ allowance\ benefits\ for\ interns|frisbee\ allowance\ benefit\ program\ for\ interns|generous\ frisbee\ allowance\ benefit|generous\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ for\ you|frisbee\ allowance\ benefits\ for\ you|with\ a\ frisbee\ allowance\ benefit|with\ a\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ program\ for\ team|frisbee\ allowance\ benefits\ program\ for\ team|frisbee\ allowance\ benefit\ plan\ for\ team|frisbee\ allowance\ benefits\ plan\ for\ team|frisbee\ allowance\ benefit\ program\ for\ the\ team|frisbee\ allowance\ benefit\ plan\ for\ the\ team|frisbee\ allowance\ benefit\ program\ for\ our\ team|frisbee\ allowance\ benefit\ plan\ for\ our\ team|frisbee\ allowance\ benefit\ package\ for\ team|frisbee\ allowance\ benefits\ package\ for\ team|frisbee\ allowance\ benefit\ programs\ for\ team|frisbee\ allowance\ benefit\ plans\ for\ team|frisbee\ allowance\ benefit\ for\ new\ hires|frisbee\ allowance\ benefits\ for\ new\ hires|frisbee\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ frisbee\ allowance\ benefit|quarterly\ frisbee\ allowance\ benefits|quarterly\ frisbee\ allowance\ benefit\ program|quarterly\ frisbee\ allowance\ benefit\ plan|frisbee\ allowances\ benefit|frisbee\ allowances\ benefits|frisbee\ allowance\ benefit\ monthly|frisbee\ allowance\ benefits\ monthly|wellness\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\.\.\.|frisbee\ allowance\ benefit\ program\ for\ all\ employees|frisbee\ allowance\ benefit\ plan\ for\ all\ staff|frisbee\ allowance\ benefit\ package\ for\ employees|frisbee\ allowance\ benefit\ program\ for\ contractors|frisbee\ allowance\ benefit\ scheme\ for\ employees|frisbee\ allowance\ benefit\ for\ all\ team\ members|frisbee\ allowance\ benefit\ available\ for\ employees|frisbee\ allowance\ benefit\ included\ for\ staff|frisbee\ allowance\ benefit\ stipend|frisbee\ allowance\ benefit\ of\ \$100|frisbee\ allowance\ benefits\ program\ for\ all\ employees|frisbee\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ frisbee\ allowance\ benefit|free\ monthly\ frisbee\ allowance\ benefits|monthly\ free\ frisbee\ allowance\ benefit|free\ weekly\ frisbee\ allowance\ benefit|free\ annual\ frisbee\ allowance\ benefit|free\ quarterly\ frisbee\ allowance\ benefit|weekly\ frisbee\ allowance\ benefit|weekly\ frisbee\ allowance\ benefits|daily\ frisbee\ allowance\ benefit|daily\ frisbee\ allowance\ benefits|generous\ frisbee\ allowance\ benefit\ program|generous\ frisbee\ allowance\ benefits\ program|generous\ frisbee\ allowance\ benefit\ plan|generous\ frisbee\ allowance\ benefit\ package|monthly\ frisbee\ allowance\ benefit\ package|monthly\ frisbee\ allowance\ benefits\ package|annual\ frisbee\ allowance\ benefit\ package|quarterly\ frisbee\ allowance\ benefit\ package|weekly\ frisbee\ allowance\ benefit\ package|monthly\ frisbee\ allowance\ stipend\ benefit|frisbee\ allowance\ benefit\ entitlement|frisbee\ allowance\ benefits\ entitlement|frisbee\ allowance\ benefit\ offer|frisbee\ allowance\ benefits\ offer|frisbee\ allowance\ benefit\ perk|frisbee\ allowance\ benefits\ perk|frisbee\ allowance\ benefit\ available\ for\ staff|frisbee\ allowance\ benefit\ \(included\)|frisbee\ allowance\ benefits\ \(included\)|free\ frisbee\ allowance\ benefit\ for\ staff|free\ frisbee\ allowance\ benefits\ for\ staff|free\ frisbee\ allowance\ benefit\ for\ employees|free\ frisbee\ allowance\ benefits\ for\ employees|free\ frisbee\ allowance\ benefit\ for\ team|free\ frisbee\ allowance\ benefit\ for\ all\ staff|free\ frisbee\ allowance\ benefit\ for\ our\ staff|free\ frisbee\ allowance\ benefit\ for\ our\ team|our\ frisbee\ allowance\ benefit\ program|our\ frisbee\ allowance\ benefits\ program|our\ frisbee\ allowance\ benefit\ plan|our\ frisbee\ allowance\ benefits\ plan|our\ frisbee\ allowance\ benefit\ package|our\ frisbee\ allowance\ benefits\ package|your\ frisbee\ allowance\ benefit\ program|your\ frisbee\ allowance\ benefit\ plan|frisbee\ allowance\ benefit\ for\ remote\ staff|frisbee\ allowance\ benefits\ for\ remote\ staff|frisbee\ allowance\ benefit\ for\ remote\ employees|frisbee\ allowance\ benefits\ for\ remote\ employees|frisbee\ allowance\ benefit\ for\ remote\ team|frisbee\ allowance\ benefit\ for\ remote\ workers|frisbee\ allowance\ benefit\ for\ remote\ team\ members|remote\ frisbee\ allowance\ benefit|remote\ frisbee\ allowance\ benefits|remote\ frisbee\ allowance\ benefit\ program|frisbee\ allowance\ benefit\ for\ hybrid\ staff|frisbee\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\ for\ on\-site\ staff|staff\ frisbee\ allowance\ benefit|staff\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ schemes|frisbee\ allowance\ benefits\ schemes|frisbee\ allowance\ benefit\ of\ \$50|frisbee\ allowance\ benefits\ of\ \$50|frisbee\ allowance\ benefit\ of\ \$25|frisbee\ allowance\ benefit\ of\ \$200|monthly\ free\ frisbee\ allowance\ benefits|free\ monthly\ frisbee\ allowance\ benefit\ program|with\ frisbee\ allowance\ benefits|with\ the\ frisbee\ allowance\ benefit|with\ the\ frisbee\ allowance\ benefits|our\ frisbee\ allowance\ benefit\ for\ staff|our\ frisbee\ allowance\ benefits\ for\ staff|our\ frisbee\ allowance\ benefit\ for\ employees|our\ frisbee\ allowance\ benefit\ for\ team|your\ frisbee\ allowance\ benefit\ for\ staff|frisbee\ allowance\ benefits\ provided|frisbee\ allowance\ benefit\ provided\ for\ staff|weekly\ frisbee\ allowance\ benefit\ program|weekly\ frisbee\ allowance\ benefits\ program|weekly\ frisbee\ allowance\ benefit\ plan|daily\ frisbee\ allowance\ benefit\ program|frisbee\ allowance\ benefit\ for\ part\-timers|frisbee\ allowance\ benefits\ for\ part\-timers|frisbee\ allowance\ benefit\ for\ part\-time\ staff|frisbee\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ frisbee\ allowance\ benefit|complimentary\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ for\ vendors|frisbee\ allowance\ benefits\ for\ vendors|frisbee\ allowance\ benefit\ onsite|frisbee\ allowance\ benefits\ onsite|frisbee\ allowance\ benefit\ on\-site|frisbee\ allowance\ benefit\ for\ seasonal\ staff|frisbee\ allowance\ benefits\ for\ seasonal\ staff|frisbee\ allowance\ benefit\ for\ temporary\ staff|frisbee\ allowance\ benefits\ for\ temporary\ staff|frisbee\ allowance\ benefit\ for\ contract\ staff|frisbee\ allowance\ benefits\ for\ contract\ staff|frisbee\ allowance\ benefits\ for\ on\-site\ staff|frisbee\ allowance\ benefits\ for\ on\-site\ employees|frisbee\ allowance\ benefits\ for\ hybrid\ staff|frisbee\ allowance\ benefits\ for\ hybrid\ employees|frisbee\ allowance\ benefit\ for\ hybrid\ team|frisbee\ allowance\ benefits\ for\ hybrid\ team|frisbee\ allowance\ benefits\ for\ remote\ workers|frisbee\ allowance\ benefit\ for\ on\-site\ team|frisbee\ allowance\ benefits\ for\ on\-site\ team|frisbee\ allowance\ benefit\ for\ on\-site\ workers|frisbee\ allowance\ benefits\ for\ on\-site\ workers|frisbee\ allowance\ benefit\ included\ for\ everyone|frisbee\ allowance\ benefits\ included\ for\ everyone|frisbee\ allowance\ benefit\ \(free\)|frisbee\ allowance\ benefits\ \(free\)|frisbee\ allowance\ benefit\ for\ seasonal\ employees|frisbee\ allowance\ benefit\ for\ temporary\ employees|seasonal\ frisbee\ allowance\ benefit|temporary\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\ for\ seasonal\ workers|frisbee\ allowance\ benefits\ for\ seasonal\ workers|frisbee\ allowance\ benefit\ for\ contract\ workers|frisbee\ allowance\ benefits\ for\ contract\ workers|frisbee\ allowance\ benefit\ for\ hybrid\ workers|frisbee\ allowance\ benefits\ for\ hybrid\ workers|frisbee\ allowance\ benefit\ for\ all\ workers|frisbee\ allowance\ benefits\ for\ all\ workers|frisbee\ allowance\ benefit\ options|frisbee\ allowance\ benefits\ options|frisbee\ allowance\ benefit\ option|frisbee\ allowance\ benefit\ for\ volunteers|frisbee\ allowance\ benefits\ for\ volunteers|frisbee\ allowance\ benefits\?|frisbee\ allowance\ benefits:|frisbee\ allowance\ benefits\.|frisbee\ allowance\ benefits!|frisbee\ allowance\ benefits\)|frisbee\ allowance\ benefit\ included\ for\ all|employees\ frisbee\ allowance\ benefit|employees\ frisbee\ allowance\ benefits|a\ frisbee\ allowance\ benefit\ for\ employees|a\ frisbee\ allowance\ benefit\ for\ staff|the\ frisbee\ allowance\ benefit\ for\ employees|the\ frisbee\ allowance\ benefit\ for\ staff|frisbee\ allowance\ benefit\ for\ the\ whole\ team|frisbee\ allowance\ benefits\ for\ the\ whole\ team|frisbee\ allowance\ benefit\ for\ everybody|frisbee\ allowance\ benefits\ for\ everybody|paid\ frisbee\ allowance\ benefit|paid\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ reimbursement|frisbee\ allowance\ benefits\ reimbursement|frisbee\ allowance\ benefit\ for\ new\ staff|frisbee\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ frisbee\ allowance\ benefit|includes\ generous\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\ for\ new\ employees|frisbee\ allowance\ benefits\ for\ new\ employees|frisbee\ allowance\ benefit\ for\ all|frisbee\ allowance\ benefits\ for\ all|frisbee\ allowance\ benefit\ for\ the\ staff|frisbee\ allowance\ benefits\ for\ the\ staff|frisbee\ allowance\ benefit\ for\ the\ employees|frisbee\ allowance\ benefits\ for\ the\ employees|frisbee\ allowance\ benefit\ for\ people|frisbee\ allowance\ benefits\ for\ people|frisbee\ allowance\ benefit\ for\ the\ office|frisbee\ allowance\ benefits\ for\ the\ office|offers\ frisbee\ allowance\ benefit|offers\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ at\ no\ cost|frisbee\ allowance\ benefits\ at\ no\ cost|frisbee\ allowance\ benefit\ annually|frisbee\ allowance\ benefits\ annually|frisbee\ allowance\ benefit\ yearly|frisbee\ allowance\ benefits\ yearly|frisbee\ allowance\ benefit\ for\ staff\ members|frisbee\ allowance\ benefits\ for\ staff\ members|frisbee\ allowance\ benefit\ of\ \$75|frisbee\ allowance\ benefit\ of\ \$150|frisbee\ allowance\ benefit\ of\ \$1000|yearly\ frisbee\ allowance\ benefit|yearly\ frisbee\ allowance\ benefits|we\ offer\ a\ frisbee\ allowance\ benefit|we\ offer\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\ applies|frisbee\ allowance\ benefits\ apply|frisbee\ allowance\ benefit\ eligibility|frisbee\ allowance\ benefits\ eligibility|frisbee\ allowance\ benefit\ for\ freelancers|frisbee\ allowance\ benefits\ for\ freelancers|frisbee\ allowance\ benefit\ for\ gig\ workers|frisbee\ allowance\ benefit\ for\ shift\ workers|frisbee\ allowance\ benefit\ for\ night\ staff|frisbee\ allowance\ benefit\ for\ weekend\ staff|frisbee\ allowance\ benefit\ for\ hourly\ staff|frisbee\ allowance\ benefit\ for\ managers|frisbee\ allowance\ benefit\ for\ directors|frisbee\ allowance\ benefit\ for\ drivers|frisbee\ allowance\ benefit\ for\ nurses|frisbee\ allowance\ benefit\ for\ trainees|frisbee\ allowance\ benefit\ for\ part\-time\ workers|frisbee\ allowance\ benefits\ for\ part\-time\ workers|frisbee\ allowance\ benefit\ for\ full\-time\ workers|frisbee\ allowance\ benefits\ for\ full\-time\ workers|frisbee\ allowance\ benefit\ for\ our\ contractors|frisbee\ allowance\ benefits\ for\ our\ contractors|frisbee\ allowance\ benefit\ of\ \$250|frisbee\ allowance\ benefit\ of\ \$300|frisbee\ allowance\ benefit\ worth\ \$100|frisbee\ allowance\ benefit\ worth\ \$500|frisbee\ allowance\ benefit\ up\ to\ \$100|frisbee\ allowance\ benefits\ up\ to\ \$100|frisbee\ allowance\ benefit\ \(monthly\)|frisbee\ allowance\ benefits\ \(monthly\)|frisbee\ allowance\ benefit\ \(remote\)|frisbee\ allowance\ benefit\ \(for\ employees\)|frisbee\ allowance\ benefit\ subsidy|frisbee\ allowance\ benefit\ discount|frisbee\ allowance\ benefit\ voucher|subsidized\ frisbee\ allowance\ benefit|subsidized\ frisbee\ allowance\ benefits|company\ frisbee\ allowance\ benefit|company\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ –\ program|frisbee\ allowance\ benefit\ –\ included|frisbee\ allowance\ benefit!!|frisbee\ allowance\ benefits!!|frisbee\ allowance\ benefit!\?|frisbee\ allowance\ benefit\ for\ students|frisbee\ allowance\ benefits\ for\ students|frisbee\ allowance\ benefit\ for\ learners|frisbee\ allowance\ benefits\ for\ learners|frisbee\ allowance\ benefit\ for\ pupils|frisbee\ allowance\ benefit\ for\ teachers|frisbee\ allowance\ benefit\ for\ parents|frisbee\ allowance\ benefit\ for\ graduates|frisbee\ allowance\ benefit\ for\ alumni|frisbee\ allowance\ benefit\ for\ a\ student|student\ frisbee\ allowance\ benefit|student\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ credit|frisbee\ allowance\ benefits\ credit|frisbee\ allowance\ benefit\ credits|frisbee\ allowance\ benefit\ worth\ \$250|frisbee\ allowance\ benefits\ worth\ \$250|frisbee\ allowance\ benefit\ worth\ \$50|frisbee\ allowance\ benefit\ worth\ \$200|frisbee\ allowance\ benefit\ worth\ \$75|frisbee\ allowance\ benefit\ worth\ \$150|frisbee\ allowance\ benefit\ of\ \$500|frisbee\ allowance\ benefits\ of\ \$500|frisbee\ allowance\ benefit\ up\ to\ \$250|frisbee\ allowance\ benefits\ up\ to\ \$250|frisbee\ allowance\ benefit\ allowance|frisbee\ allowance\ benefits\ allowance|frisbee\ allowance\ benefit\ cashback|frisbee\ allowance\ benefit\ rebate|frisbee\ allowance\ benefit\ refund|frisbee\ allowance\ benefit\-programs|frisbee\ allowance\ benefits\-programs|frisbee\ allowance\ benefit\-plans|frisbee\ allowance\ benefit\-packages|frisbee\ allowance\ benefit–program|frisbee\ allowance\ benefit–programs|frisbee\ allowance\ benefit–plan|frisbee\ allowance\ benefit–plans|frisbee\ allowance\ benefit–package|frisbee\ allowance\ benefit–packages|frisbee\ allowance\ benefits–program|frisbee\ allowance\ benefits–programs|frisbee\ allowance\ benefit—program|frisbee\ allowance\ benefit—programs|frisbee\ allowance\ benefit—plan|frisbee\ allowance\ benefit—package|frisbee\ allowance\ benefit\ \(staff\)|frisbee\ allowance\ benefits\ \(staff\)|frisbee\ allowance\ benefit\ \(employees\)|frisbee\ allowance\ benefit\ \(team\)|frisbee\ allowance\ benefit\ \(all\ staff\)|frisbee\ allowance\ benefit\ \(everyone\)|frisbee\ allowance\ benefit\ \(for\ staff\)|no\ frisbee\ allowance\ benefit|no\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ policy|frisbee\ allowance\ benefits\ policy|frisbee\ allowance\ benefit\ policies|frisbee\ allowance\ benefits\ for\ colleagues|frisbee\ allowance\ benefits–plan|frisbee\ allowance\ benefits–plans|frisbee\ allowance\ benefits–package|frisbee\ allowance\ benefits–packages|frisbee\ allowance\ benefits—program|frisbee\ allowance\ benefits—programs|frisbee\ allowance\ benefits—plan|frisbee\ allowance\ benefits—plans|frisbee\ allowance\ benefits—package|frisbee\ allowance\ benefits—packages|frisbee\ allowance\ benefit—plans|frisbee\ allowance\ benefit—packages|frisbee\ allowance\ benefit\-perk|frisbee\ allowance\ benefit\-perks|frisbee\ allowance\ benefits\-perk|frisbee\ allowance\ benefit\-scheme|frisbee\ allowance\ benefit\-schemes|frisbee\ allowance\ benefit\-option|frisbee\ allowance\ benefit\-options|frisbee\ allowance\ benefit\-policy|frisbee\ allowance\ benefit\-policies|frisbee\ allowance\ benefit\-entitlement|frisbee\ allowance\ benefit\-reimbursement|frisbee\ allowance\ benefit\-stipend|frisbee\ allowance\ benefit\-allowance|a\ frisbee\ allowance\ benefit\ plan|a\ frisbee\ allowance\ benefit\ plans|a\ frisbee\ allowance\ benefit\ package|a\ frisbee\ allowance\ benefit\ packages|a\ frisbee\ allowance\ benefits\ plan|a\ frisbee\ allowance\ benefits\ package|a\ frisbee\ allowance\ benefit\ perk|a\ frisbee\ allowance\ benefit\ scheme|a\ frisbee\ allowance\ benefit\ policy|the\ frisbee\ allowance\ benefit\ plan|the\ frisbee\ allowance\ benefit\ package|the\ frisbee\ allowance\ benefits\ plan|the\ frisbee\ allowance\ benefits\ package|the\ frisbee\ allowance\ benefit\ perk|the\ frisbee\ allowance\ benefit\ scheme|frisbee\ allowance\ benefit\ today|frisbee\ allowance\ benefits\ today|frisbee\ allowance\ benefit\ now|frisbee\ allowance\ benefits\ now|frisbee\ allowance\ benefit\ plan\ today|frisbee\ allowance\ benefit\ program\ today|frisbee\ allowance\ benefit\ of\ \$400|frisbee\ allowance\ benefits\ of\ \$400|frisbee\ allowance\ benefit\ worth\ \$400|frisbee\ allowance\ benefits\ worth\ \$400|frisbee\ allowance\ benefit\ up\ to\ \$400|frisbee\ allowance\ benefits\ up\ to\ \$400|frisbee\ allowance\ benefit\ of\ \$600|frisbee\ allowance\ benefits\ of\ \$600|frisbee\ allowance\ benefit\ worth\ \$600|frisbee\ allowance\ benefits\ worth\ \$600|frisbee\ allowance\ benefit\ up\ to\ \$600|frisbee\ allowance\ benefits\ up\ to\ \$600|frisbee\ allowance\ benefit\ of\ \$800|frisbee\ allowance\ benefits\ of\ \$800|frisbee\ allowance\ benefit\ worth\ \$800|frisbee\ allowance\ benefits\ worth\ \$800|frisbee\ allowance\ benefit\ up\ to\ \$800|frisbee\ allowance\ benefits\ up\ to\ \$800|frisbee\ allowance\ benefit\ for\ dads|frisbee\ allowance\ benefits\ for\ dads|frisbee\ allowance\ benefit\ for\ fathers|frisbee\ allowance\ benefits\ for\ fathers|frisbee\ allowance\ benefits\ for\ parents|frisbee\ allowance\ benefit\ for\ crew|frisbee\ allowance\ benefits\ for\ crew|frisbee\ allowance\ benefit\ for\ aides|frisbee\ allowance\ benefits\ for\ aides|frisbee\ allowance\ benefit\ for\ temps|frisbee\ allowance\ benefits\ for\ temps|frisbee\ allowance\ benefit\ for\ helpers|frisbee\ allowance\ benefits\ for\ helpers|frisbee\ allowance\ benefit\ for\ apprentices|frisbee\ allowance\ benefits\ for\ apprentices|frisbee\ allowance\ benefit\ for\ applicants|frisbee\ allowance\ benefits\ for\ applicants|frisbee\ allowance\ benefit\ for\ candidates|frisbee\ allowance\ benefits\ for\ candidates|frisbee\ allowance\ benefit\ for\ executives|frisbee\ allowance\ benefits\ for\ executives|frisbee\ allowance\ benefit\ bonus|frisbee\ allowance\ benefits\ bonus|frisbee\ allowance\ benefit\ grant|frisbee\ allowance\ benefits\ grant|frisbee\ allowance\ benefit\ points|frisbee\ allowance\ benefits\ points|frisbee\ allowance\ benefit\ reward|frisbee\ allowance\ benefits\ reward|frisbee\ allowance\ benefit\ coverage|frisbee\ allowance\ benefits\ coverage|frisbee\ allowance\ benefit\ fund|frisbee\ allowance\ benefits\ fund|frisbee\ allowance\ benefit\ support|frisbee\ allowance\ benefits\ support|additional\ frisbee\ allowance\ benefit|additional\ frisbee\ allowance\ benefits|extra\ frisbee\ allowance\ benefit|extra\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ \$400|frisbee\ allowance\ benefits\ \$400|frisbee\ allowance\ benefit\ \$600|frisbee\ allowance\ benefits\ \$600|frisbee\ allowance\ benefit\ \$800|frisbee\ allowance\ benefits\ \$800|frisbee\ allowance\ benefit\ \$900|frisbee\ allowance\ benefits\ \$900|frisbee\ allowance\ benefit\ of\ \$900|frisbee\ allowance\ benefits\ of\ \$900|frisbee\ allowance\ benefit\ worth\ \$900|frisbee\ allowance\ benefits\ worth\ \$900|frisbee\ allowance\ benefit\ up\ to\ \$900|frisbee\ allowance\ benefits\ up\ to\ \$900|frisbee\ allowance\ benefit\ for\ moms|frisbee\ allowance\ benefits\ for\ moms|frisbee\ allowance\ benefit\ for\ mothers|frisbee\ allowance\ benefits\ for\ mothers|frisbee\ allowance\ benefit\ for\ kids|frisbee\ allowance\ benefits\ for\ kids|frisbee\ allowance\ benefit\ for\ children|frisbee\ allowance\ benefits\ for\ children|frisbee\ allowance\ benefit\ for\ seniors|frisbee\ allowance\ benefits\ for\ seniors|frisbee\ allowance\ benefit\ for\ retirees|frisbee\ allowance\ benefits\ for\ retirees|frisbee\ allowance\ benefit\ for\ veterans|frisbee\ allowance\ benefits\ for\ veterans|frisbee\ allowance\ benefit\ for\ spouses|frisbee\ allowance\ benefits\ for\ spouses|frisbee\ allowance\ benefit\ for\ partners|frisbee\ allowance\ benefits\ for\ partners|frisbee\ allowance\ benefit\ for\ families|frisbee\ allowance\ benefits\ for\ families|frisbee\ allowance\ benefit\ for\ dependents|frisbee\ allowance\ benefits\ for\ dependents|frisbee\ allowance\ benefit\ card|frisbee\ allowance\ benefits\ card|frisbee\ allowance\ benefit\ pass|frisbee\ allowance\ benefits\ pass|frisbee\ allowance\ benefit\ access|frisbee\ allowance\ benefits\ access|frisbee\ allowance\ benefit\ entry|frisbee\ allowance\ benefits\ entry|frisbee\ allowance\ benefit\ \$1000|frisbee\ allowance\ benefits\ \$1000|frisbee\ allowance\ benefit\ worth\ \$1000|frisbee\ allowance\ benefits\ worth\ \$1000|frisbee\ allowance\ benefit\ up\ to\ \$1000|frisbee\ allowance\ benefits\ up\ to\ \$1000|frisbee\ allowance\ benefit\ \$125|frisbee\ allowance\ benefits\ \$125|frisbee\ allowance\ benefit\ \$175|frisbee\ allowance\ benefits\ \$175|frisbee\ allowance\ benefit\ for\ grandparents|frisbee\ allowance\ benefits\ for\ grandparents|frisbee\ allowance\ benefit\ for\ toddlers|frisbee\ allowance\ benefits\ for\ toddlers|frisbee\ allowance\ benefit\ for\ infants|frisbee\ allowance\ benefits\ for\ infants|frisbee\ allowance\ benefit\ for\ babies|frisbee\ allowance\ benefits\ for\ babies|frisbee\ allowance\ benefit\ for\ teens|frisbee\ allowance\ benefits\ for\ teens|frisbee\ allowance\ benefit\ for\ teenagers|frisbee\ allowance\ benefits\ for\ teenagers|frisbee\ allowance\ benefit\ for\ adults|frisbee\ allowance\ benefits\ for\ adults|frisbee\ allowance\ benefit\ for\ women|frisbee\ allowance\ benefits\ for\ women|frisbee\ allowance\ benefit\ for\ men|frisbee\ allowance\ benefits\ for\ men|frisbee\ allowance\ benefit\ for\ girls|frisbee\ allowance\ benefits\ for\ girls|frisbee\ allowance\ benefit\ for\ boys|frisbee\ allowance\ benefits\ for\ boys|frisbee\ allowance\ benefit\ ticket|frisbee\ allowance\ benefits\ ticket|frisbee\ allowance\ benefits\ voucher|frisbee\ allowance\ benefit\ membership|frisbee\ allowance\ benefits\ membership|frisbee\ allowance\ benefit\ subscription|frisbee\ allowance\ benefits\ subscription|frisbee\ allowance\ benefit\ \$1500|frisbee\ allowance\ benefits\ \$1500|frisbee\ allowance\ benefit\ worth\ \$1500|frisbee\ allowance\ benefits\ worth\ \$1500|frisbee\ allowance\ benefit\ up\ to\ \$1500|frisbee\ allowance\ benefits\ up\ to\ \$1500|frisbee\ allowance\ benefit\ \$225|frisbee\ allowance\ benefits\ \$225|frisbee\ allowance\ benefit\ \$275|frisbee\ allowance\ benefits\ \$275|frisbee\ allowance\ benefit\ is\ included|frisbee\ allowance\ benefits\ are\ included|frisbee\ allowance\ benefit\ is\ provided|frisbee\ allowance\ benefits\ are\ provided|frisbee\ allowance\ benefit\ \-\ included|frisbee\ allowance\ benefits\ \-\ included|frisbee\ allowance\ benefit\ \-\ provided|frisbee\ allowance\ benefits\ \-\ provided|a\ monthly\ frisbee\ allowance\ benefit|a\ monthly\ frisbee\ allowance\ benefits|the\ monthly\ frisbee\ allowance\ benefit|frisbee\ allowance\ benefit\ per\ month|frisbee\ allowance\ benefits\ per\ month|frisbee\ allowance\ benefit\ per\ year|frisbee\ allowance\ benefits\ per\ year|frisbee\ allowance\ benefit\ \(worth\ \$100\)|frisbee\ allowance\ benefits\ \(worth\ \$100\)|frisbee\ allowance\ benefit\ \&\ more|frisbee\ allowance\ benefits\ \&\ more|frisbee\ allowance\ benefit\ from\ day\ one|frisbee\ allowance\ benefits\ from\ day\ one|frisbee\ allowance\ benefit\ for\ every\ employee|frisbee\ allowance\ benefits\ for\ every\ employee|frisbee\ allowance\ benefit\ for\ each\ employee|frisbee\ allowance\ benefits\ for\ each\ employee|frisbee\ allowance\ benefit\ for\ every\ worker|frisbee\ allowance\ benefits\ for\ every\ worker|frisbee\ allowance\ benefit\ for\ each\ worker|frisbee\ allowance\ benefits\ for\ each\ worker|frisbee\ allowance\ benefit\ for\ employee|frisbee\ allowance\ benefits\ for\ employee|frisbee\ allowance\ benefit\ for\ worker|frisbee\ allowance\ benefits\ for\ worker|frisbee\ allowance\ benefit\ for\ all\ the\ staff|frisbee\ allowance\ benefits\ for\ all\ the\ staff|frisbee\ allowance\ benefit\ for\ all\ the\ employees|frisbee\ allowance\ benefits\ for\ all\ the\ employees|frisbee\ allowance\ benefit\ perks|frisbee\ allowance\ benefits\ perks|frisbee\ allowance\ benefit\ weekly|frisbee\ allowance\ benefits\ weekly|frisbee\ allowance\ benefit\ \$700|frisbee\ allowance\ benefits\ \$700|frisbee\ allowance\ benefit\ \$500|frisbee\ allowance\ benefits\ \$500|frisbee\ allowance\ benefit\ worth\ \$950|frisbee\ allowance\ benefits\ worth\ \$950|frisbee\ allowance\ benefit\ worth\ \$700|frisbee\ allowance\ benefits\ worth\ \$700|frisbee\ allowance\ benefit\ up\ to\ \$700|frisbee\ allowance\ benefits\ up\ to\ \$700|frisbee\ allowance\ benefit\ for\ sons|frisbee\ allowance\ benefits\ for\ sons|frisbee\ allowance\ benefit\ for\ daughters|frisbee\ allowance\ benefits\ for\ daughters|frisbee\ allowance\ benefit\ for\ siblings|frisbee\ allowance\ benefits\ for\ siblings|frisbee\ allowance\ benefit\ for\ brothers|frisbee\ allowance\ benefits\ for\ brothers|frisbee\ allowance\ benefit\ for\ sisters|frisbee\ allowance\ benefits\ for\ sisters|frisbee\ allowance\ benefit\ for\ husbands|frisbee\ allowance\ benefits\ for\ husbands|frisbee\ allowance\ benefit\ for\ wives|frisbee\ allowance\ benefits\ for\ wives|frisbee\ allowance\ benefit\ for\ grandchildren|frisbee\ allowance\ benefits\ for\ grandchildren|frisbee\ allowance\ benefit\ for\ nieces|frisbee\ allowance\ benefits\ for\ nieces|frisbee\ allowance\ benefit\ for\ nephews|frisbee\ allowance\ benefits\ for\ nephews|frisbee\ allowance\ benefit\ for\ uncles|frisbee\ allowance\ benefits\ for\ uncles|frisbee\ allowance\ benefit\ for\ aunts|frisbee\ allowance\ benefits\ for\ aunts|frisbee\ allowance\ benefit\ for\ cousins|frisbee\ allowance\ benefits\ for\ cousins|frisbee\ allowance\ benefit\ wallet|frisbee\ allowance\ benefits\ wallet|frisbee\ allowance\ benefit\ gift|frisbee\ allowance\ benefits\ gift|frisbee\ allowance\ benefit\ coupon|frisbee\ allowance\ benefits\ coupon|frisbee\ allowance\ benefit\ deal|frisbee\ allowance\ benefits\ deal|frisbee\ allowance\ benefit\ credit\ card|frisbee\ allowance\ benefits\ credit\ card|frisbee\ allowance\ benefit\ gift\ card|frisbee\ allowance\ benefits\ gift\ card|frisbee\ allowance\ benefit\ \$2000|frisbee\ allowance\ benefits\ \$2000|frisbee\ allowance\ benefit\ worth\ \$2000|frisbee\ allowance\ benefits\ worth\ \$2000|frisbee\ allowance\ benefit\ up\ to\ \$2000|frisbee\ allowance\ benefits\ up\ to\ \$2000|frisbee\ allowance\ benefit\ \$325|frisbee\ allowance\ benefits\ \$325|frisbee\ allowance\ benefit\ \$375|frisbee\ allowance\ benefits\ \$375|frisbee\ allowance\ benefit…|frisbee\ allowance\ benefits…|frisbee\ allowance\ benefit\ …|frisbee\ allowance\ benefits\ …|frisbee\ allowance\ benefit\-|frisbee\ allowance\ benefits\-|frisbee\ allowance\ benefit\ \-|frisbee\ allowance\ benefits\ \-|frisbee\ allowance\ benefit–|frisbee\ allowance\ benefits–|frisbee\ allowance\ benefit—|frisbee\ allowance\ benefits—|frisbee\ allowance\ benefit\ wallet\ for\ employees|frisbee\ allowance\ benefits\ wallet\ for\ employees|frisbee\ allowance\ benefit\ wallet\ for\ staff|frisbee\ allowance\ benefits\ wallet\ for\ staff|frisbee\ allowance\ benefit\ for\ in\-laws|frisbee\ allowance\ benefits\ for\ in\-laws|frisbee\ allowance\ benefit\ for\ stepchildren|frisbee\ allowance\ benefits\ for\ stepchildren|frisbee\ allowance\ benefit\ for\ stepkids|frisbee\ allowance\ benefits\ for\ stepkids|frisbee\ allowance\ benefit\ for\ foster\ children|frisbee\ allowance\ benefits\ for\ foster\ children|frisbee\ allowance\ benefit\ for\ adopted\ children|frisbee\ allowance\ benefits\ for\ adopted\ children|frisbee\ allowance\ benefit\ for\ godchildren|frisbee\ allowance\ benefits\ for\ godchildren|frisbee\ allowance\ benefit\ for\ grandsons|frisbee\ allowance\ benefits\ for\ grandsons|frisbee\ allowance\ benefit\ for\ granddaughters|frisbee\ allowance\ benefits\ for\ granddaughters|frisbee\ allowance\ benefit\ for\ great\-grandchildren|frisbee\ allowance\ benefits\ for\ great\-grandchildren|frisbee\ allowance\ benefit\ for\ parents\-in\-law|frisbee\ allowance\ benefits\ for\ parents\-in\-law|frisbee\ allowance\ benefit\ for\ mothers\-in\-law|frisbee\ allowance\ benefits\ for\ mothers\-in\-law|frisbee\ allowance\ benefit\ for\ fathers\-in\-law|frisbee\ allowance\ benefits\ for\ fathers\-in\-law|frisbee\ allowance\ benefit\ for\ sisters\-in\-law|frisbee\ allowance\ benefits\ for\ sisters\-in\-law|frisbee\ allowance\ benefit\ for\ brothers\-in\-law|frisbee\ allowance\ benefits\ for\ brothers\-in\-law|frisbee\ allowance\ benefit\ check|frisbee\ allowance\ benefits\ check|frisbee\ allowance\ benefit\ payout|frisbee\ allowance\ benefits\ payout|frisbee\ allowance\ benefit\ app|frisbee\ allowance\ benefits\ app|frisbee\ allowance\ benefit\ portal|frisbee\ allowance\ benefits\ portal|frisbee\ allowance\ benefit\ account|frisbee\ allowance\ benefits\ account|frisbee\ allowance\ benefit\ balance|frisbee\ allowance\ benefits\ balance|frisbee\ allowance\ benefit\ \$2500|frisbee\ allowance\ benefits\ \$2500|frisbee\ allowance\ benefit\ worth\ \$2500|frisbee\ allowance\ benefits\ worth\ \$2500|frisbee\ allowance\ benefit\ up\ to\ \$2500|frisbee\ allowance\ benefits\ up\ to\ \$2500|frisbee\ allowance\ benefit\ \$100|frisbee\ allowance\ benefits\ \$100|frisbee\ allowance\ benefit\ \$425|frisbee\ allowance\ benefits\ \$425|frisbee\ allowance\ benefit\ \$475|frisbee\ allowance\ benefits\ \$475|frisbee\ allowance\ benefit\ each\ month|frisbee\ allowance\ benefits\ each\ month|frisbee\ allowance\ benefit\ every\ month|frisbee\ allowance\ benefits\ every\ month|frisbee\ allowance\ benefit\ each\ year|frisbee\ allowance\ benefits\ each\ year|frisbee\ allowance\ benefit\ every\ year|frisbee\ allowance\ benefits\ every\ year|frisbee\ allowance\ benefit\ each\ week|frisbee\ allowance\ benefits\ each\ week|frisbee\ allowance\ benefit\ every\ week|frisbee\ allowance\ benefits\ every\ week|frisbee\ allowance\ benefit\ each\ day|frisbee\ allowance\ benefits\ each\ day|frisbee\ allowance\ benefit\ every\ day|frisbee\ allowance\ benefits\ every\ day|frisbee\ allowance\ benefit\ per\ week|frisbee\ allowance\ benefits\ per\ week|frisbee\ allowance\ benefit\ per\ day|frisbee\ allowance\ benefits\ per\ day|frisbee\ allowance\ benefit;|frisbee\ allowance\ benefits;|frisbee\ allowance\ benefit,|frisbee\ allowance\ benefits,|frisbee\ allowance\ benefit\ check\ for\ employees|frisbee\ allowance\ benefits\ check\ for\ employees|frisbee\ allowance\ benefit\ account\ for\ staff|frisbee\ allowance\ benefits\ account\ for\ staff|free\ frisbee\ allowance\ benefits\ for\ all\ staff|free\ frisbee\ allowance\ benefit\ for\ all\ employees|free\ frisbee\ allowance\ benefits\ for\ all\ employees|free\ frisbee\ allowance\ benefits\ for\ team|free\ frisbee\ allowance\ benefit\ for\ volunteers|free\ frisbee\ allowance\ benefits\ for\ volunteers|free\ frisbee\ allowance\ benefit\ for\ workers|free\ frisbee\ allowance\ benefits\ for\ workers|free\ frisbee\ allowance\ benefit\ for\ everyone|free\ frisbee\ allowance\ benefits\ for\ everyone|free\ frisbee\ allowance\ benefit\ for\ team\ members|free\ frisbee\ allowance\ benefits\ for\ team\ members|free\ frisbee\ allowance\ benefit\ for\ colleagues|free\ frisbee\ allowance\ benefits\ for\ colleagues|includes\ frisbee\ allowance\ benefit\ for\ staff|includes\ frisbee\ allowance\ benefits\ for\ staff|includes\ frisbee\ allowance\ benefit\ for\ employees|includes\ frisbee\ allowance\ benefits\ for\ employees|includes\ frisbee\ allowance\ benefit\ for\ all\ staff|includes\ frisbee\ allowance\ benefits\ for\ all\ staff|includes\ frisbee\ allowance\ benefit\ for\ all\ employees|includes\ frisbee\ allowance\ benefits\ for\ all\ employees|includes\ frisbee\ allowance\ benefit\ for\ team|includes\ frisbee\ allowance\ benefits\ for\ team|includes\ frisbee\ allowance\ benefit\ for\ volunteers|includes\ frisbee\ allowance\ benefits\ for\ volunteers|includes\ frisbee\ allowance\ benefit\ for\ workers|includes\ frisbee\ allowance\ benefits\ for\ workers|includes\ frisbee\ allowance\ benefit\ for\ everyone|includes\ frisbee\ allowance\ benefits\ for\ everyone|includes\ frisbee\ allowance\ benefit\ for\ team\ members|includes\ frisbee\ allowance\ benefits\ for\ team\ members|includes\ frisbee\ allowance\ benefit\ for\ colleagues|includes\ frisbee\ allowance\ benefits\ for\ colleagues|with\ frisbee\ allowance\ benefit\ for\ staff|with\ frisbee\ allowance\ benefits\ for\ staff|with\ frisbee\ allowance\ benefit\ for\ employees|with\ frisbee\ allowance\ benefits\ for\ employees|with\ frisbee\ allowance\ benefit\ for\ all\ staff|with\ frisbee\ allowance\ benefits\ for\ all\ staff|with\ frisbee\ allowance\ benefit\ for\ all\ employees|with\ frisbee\ allowance\ benefits\ for\ all\ employees|with\ frisbee\ allowance\ benefit\ for\ team|with\ frisbee\ allowance\ benefits\ for\ team|with\ frisbee\ allowance\ benefit\ for\ volunteers|with\ frisbee\ allowance\ benefits\ for\ volunteers|with\ frisbee\ allowance\ benefit\ for\ workers|with\ frisbee\ allowance\ benefits\ for\ workers|with\ frisbee\ allowance\ benefit\ for\ everyone|with\ frisbee\ allowance\ benefits\ for\ everyone|with\ frisbee\ allowance\ benefit\ for\ team\ members|with\ frisbee\ allowance\ benefits\ for\ team\ members|with\ frisbee\ allowance\ benefit\ for\ colleagues|with\ frisbee\ allowance\ benefits\ for\ colleagues|our\ frisbee\ allowance\ benefits\ for\ employees|our\ frisbee\ allowance\ benefit\ for\ all\ staff|our\ frisbee\ allowance\ benefits\ for\ all\ staff|our\ frisbee\ allowance\ benefit\ for\ all\ employees|our\ frisbee\ allowance\ benefits\ for\ all\ employees|our\ frisbee\ allowance\ benefits\ for\ team|our\ frisbee\ allowance\ benefit\ for\ volunteers|our\ frisbee\ allowance\ benefits\ for\ volunteers|our\ frisbee\ allowance\ benefit\ for\ workers|our\ frisbee\ allowance\ benefits\ for\ workers|our\ frisbee\ allowance\ benefit\ for\ everyone|our\ frisbee\ allowance\ benefits\ for\ everyone|our\ frisbee\ allowance\ benefit\ for\ team\ members|our\ frisbee\ allowance\ benefits\ for\ team\ members|our\ frisbee\ allowance\ benefit\ for\ colleagues|our\ frisbee\ allowance\ benefits\ for\ colleagues|your\ frisbee\ allowance\ benefits\ for\ staff|your\ frisbee\ allowance\ benefit\ for\ employees|your\ frisbee\ allowance\ benefits\ for\ employees|your\ frisbee\ allowance\ benefit\ for\ all\ staff|your\ frisbee\ allowance\ benefits\ for\ all\ staff|your\ frisbee\ allowance\ benefit\ for\ all\ employees|your\ frisbee\ allowance\ benefits\ for\ all\ employees|your\ frisbee\ allowance\ benefit\ for\ team|your\ frisbee\ allowance\ benefits\ for\ team|your\ frisbee\ allowance\ benefit\ for\ volunteers|your\ frisbee\ allowance\ benefits\ for\ volunteers|your\ frisbee\ allowance\ benefit\ for\ workers|your\ frisbee\ allowance\ benefits\ for\ workers|your\ frisbee\ allowance\ benefit\ for\ everyone|your\ frisbee\ allowance\ benefits\ for\ everyone|your\ frisbee\ allowance\ benefit\ for\ team\ members|your\ frisbee\ allowance\ benefits\ for\ team\ members|your\ frisbee\ allowance\ benefit\ for\ colleagues|your\ frisbee\ allowance\ benefits\ for\ colleagues|frisbee\ allowance\ benefit\ for\ widows|frisbee\ allowance\ benefits\ for\ widows|frisbee\ allowance\ benefit\ for\ widowers|frisbee\ allowance\ benefits\ for\ widowers|frisbee\ allowance\ benefit\ for\ orphans|frisbee\ allowance\ benefits\ for\ orphans|frisbee\ allowance\ benefit\ for\ foster\ parents|frisbee\ allowance\ benefits\ for\ foster\ parents|frisbee\ allowance\ benefit\ for\ single\ parents|frisbee\ allowance\ benefits\ for\ single\ parents|frisbee\ allowance\ benefit\ for\ new\ parents|frisbee\ allowance\ benefits\ for\ new\ parents|frisbee\ allowance\ benefit\ for\ expecting\ mothers|frisbee\ allowance\ benefits\ for\ expecting\ mothers|frisbee\ allowance\ benefit\ for\ pregnant\ women|frisbee\ allowance\ benefits\ for\ pregnant\ women|frisbee\ allowance\ benefit\ helpline|frisbee\ allowance\ benefits\ helpline|frisbee\ allowance\ benefit\ hotline|frisbee\ allowance\ benefits\ hotline|frisbee\ allowance\ benefit\ center|frisbee\ allowance\ benefits\ center|frisbee\ allowance\ benefit\ centre|frisbee\ allowance\ benefits\ centre|frisbee\ allowance\ benefit\ office|frisbee\ allowance\ benefits\ office|frisbee\ allowance\ benefit\ desk|frisbee\ allowance\ benefits\ desk|frisbee\ allowance\ benefit\ line|frisbee\ allowance\ benefits\ line|frisbee\ allowance\ benefit\ \$3000|frisbee\ allowance\ benefits\ \$3000|frisbee\ allowance\ benefit\ worth\ \$3000|frisbee\ allowance\ benefits\ worth\ \$3000|frisbee\ allowance\ benefit\ up\ to\ \$3000|frisbee\ allowance\ benefits\ up\ to\ \$3000|frisbee\ allowance\ benefit\ \$525|frisbee\ allowance\ benefits\ \$525|frisbee\ allowance\ benefit\ \$575|frisbee\ allowance\ benefits\ \$575|frisbee\ allowance\ benefit\ twice\ a\ month|frisbee\ allowance\ benefits\ twice\ a\ month|frisbee\ allowance\ benefit\ twice\ a\ year|frisbee\ allowance\ benefits\ twice\ a\ year|frisbee\ allowance\ benefit\ once\ a\ month|frisbee\ allowance\ benefits\ once\ a\ month|frisbee\ allowance\ benefit\ once\ a\ year|frisbee\ allowance\ benefits\ once\ a\ year|frisbee\ allowance\ benefit\.\.|frisbee\ allowance\ benefits\.\.|free\ frisbee\-allowance\ benefit|free\ frisbee\-allowance\ benefits|includes\ frisbee\-allowance\ benefit|includes\ frisbee\-allowance\ benefits|with\ frisbee\-allowance\ benefit|with\ frisbee\-allowance\ benefits|our\ frisbee\-allowance\ benefit|our\ frisbee\-allowance\ benefits|your\ frisbee\-allowance\ benefit|your\ frisbee\-allowance\ benefits|a\ frisbee\-allowance\ benefits|the\ frisbee\-allowance\ benefit|monthly\ frisbee\-allowance\ benefit|monthly\ frisbee\-allowance\ benefits|annual\ frisbee\-allowance\ benefit|annual\ frisbee\-allowance\ benefits|generous\ frisbee\-allowance\ benefit|generous\ frisbee\-allowance\ benefits|paid\ frisbee\-allowance\ benefit|paid\ frisbee\-allowance\ benefits|frisbee\-allowance\ benefits\ for\ employees|frisbee\-allowance\ benefits\ for\ all\ staff|frisbee\-allowance\ benefits\ for\ all\ employees|frisbee\-allowance\ benefits\ for\ team|frisbee\-allowance\ benefit\ for\ volunteers|frisbee\-allowance\ benefits\ for\ volunteers|frisbee\-allowance\ benefit\ for\ workers|frisbee\-allowance\ benefits\ for\ workers|frisbee\-allowance\ benefit\ for\ everyone|frisbee\-allowance\ benefits\ for\ everyone|frisbee\-allowance\ benefit\ for\ team\ members|frisbee\-allowance\ benefits\ for\ team\ members|frisbee\-allowance\ benefit\ for\ colleagues|frisbee\-allowance\ benefits\ for\ colleagues|frisbee\-allowance\ benefit\ for\ contractors|frisbee\-allowance\ benefits\ for\ contractors|frisbee\-allowance\ benefit\ for\ interns|frisbee\-allowance\ benefits\ for\ interns|frisbee\-allowance\ benefit\ package|frisbee\-allowance\ benefits\ package|frisbee\-allowance\ benefit\ scheme|frisbee\-allowance\ benefits\ scheme|frisbee\-allowance\ benefit\ policy|frisbee\-allowance\ benefits\ policy|frisbee\-allowance\ benefit\ perk|frisbee\-allowance\ benefits\ perk|frisbee\-allowance\ benefit\ options|frisbee\-allowance\ benefits\ options|frisbee\ allowance\ benefit\ \$3500|frisbee\ allowance\ benefits\ \$3500|frisbee\ allowance\ benefit\ worth\ \$3500|frisbee\ allowance\ benefits\ worth\ \$3500|frisbee\ allowance\ benefit\ up\ to\ \$3500|frisbee\ allowance\ benefits\ up\ to\ \$3500|frisbee\ allowance\ benefit\ \$625|frisbee\ allowance\ benefits\ \$625|frisbee\ allowance\ benefit\ \$675|frisbee\ allowance\ benefits\ \$675|frisbee\ allowance\ benefit\ for\ stepparents|frisbee\ allowance\ benefits\ for\ stepparents|frisbee\ allowance\ benefit\ for\ stepmothers|frisbee\ allowance\ benefits\ for\ stepmothers|frisbee\ allowance\ benefit\ for\ stepfathers|frisbee\ allowance\ benefits\ for\ stepfathers|frisbee\ allowance\ benefit\ for\ godparents|frisbee\ allowance\ benefits\ for\ godparents|frisbee\ allowance\ benefit\ for\ godmothers|frisbee\ allowance\ benefits\ for\ godmothers|frisbee\ allowance\ benefit\ for\ godfathers|frisbee\ allowance\ benefits\ for\ godfathers|frisbee\ allowance\ benefit\ for\ boyfriends|frisbee\ allowance\ benefits\ for\ boyfriends|frisbee\ allowance\ benefit\ for\ girlfriends|frisbee\ allowance\ benefits\ for\ girlfriends|frisbee\ allowance\ benefit\ marketplace|frisbee\ allowance\ benefits\ marketplace|frisbee\ allowance\ benefit\ store|frisbee\ allowance\ benefits\ store|frisbee\ allowance\ benefit\ shop|frisbee\ allowance\ benefits\ shop|frisbee\ allowance\ benefit\ catalog|frisbee\ allowance\ benefits\ catalog|frisbee\ allowance\ benefit\ catalogue|frisbee\ allowance\ benefits\ catalogue|frisbee\ allowance\ benefit\ directory|frisbee\ allowance\ benefits\ directory|frisbee\ allowance\ benefit\ guide|frisbee\ allowance\ benefits\ guide|frisbee\ allowance\ benefit\ handbook|frisbee\ allowance\ benefits\ handbook|frisbee\ allowance\ benefit\ every\ other\ month|frisbee\ allowance\ benefits\ every\ other\ month|frisbee\ allowance\ benefit\ every\ other\ year|frisbee\ allowance\ benefits\ every\ other\ year|frisbee\ allowance\ benefit\ every\ other\ week|frisbee\ allowance\ benefits\ every\ other\ week|frisbee\ allowance\ benefit\ twice\ weekly|frisbee\ allowance\ benefits\ twice\ weekly|frisbee\ allowance\ benefit\ twice\ monthly|frisbee\ allowance\ benefits\ twice\ monthly|frisbee\ allowance\ benefit\ twice\ yearly|frisbee\ allowance\ benefits\ twice\ yearly|frisbee\ allowance\ benefit\ once\ weekly|frisbee\ allowance\ benefits\ once\ weekly|frisbee\ allowance\ benefits\.\.\.|"frisbee\ allowance\ benefit"|"frisbee\ allowance\ benefits"|'frisbee\ allowance\ benefit'|'frisbee\ allowance\ benefits'|“frisbee\ allowance\ benefit”|“frisbee\ allowance\ benefits”|‘frisbee\ allowance\ benefit’|‘frisbee\ allowance\ benefits’|\[frisbee\ allowance\ benefit\]|\[frisbee\ allowance\ benefits\]|\{frisbee\ allowance\ benefit\}|\{frisbee\ allowance\ benefits\}|«frisbee\ allowance\ benefit»|«frisbee\ allowance\ benefits»|\(frisbee\ allowance\ benefit|\(frisbee\ allowance\ benefits|\[frisbee\ allowance\ benefit|\[frisbee\ allowance\ benefits|frisbee​\ allowance\ benefit|frisbee​\ allowance\ benefits|frisbee\ allowance\ bene​fit|frisbee\ allowance\ bene​fits|frisbee‌\ allowance\ benefit|frisbee‌\ allowance\ benefits|frisbee\ allowance\ bene‌fit|frisbee\ allowance\ bene‌fits|frisbee‍\ allowance\ benefit|frisbee‍\ allowance\ benefits|frisbee\ allowance\ bene‍fit|frisbee\ allowance\ bene‍fits|frisbee­\ allowance\ benefit|frisbee­\ allowance\ benefits|frisbee\ allowance\ bene­fit|frisbee\ allowance\ bene­fits|frisbee⁠\ allowance\ benefit|frisbee⁠\ allowance\ benefits|frisbee\ allowance\ bene⁠fit|frisbee\ allowance\ bene⁠fits|frisbee﻿\ allowance\ benefit|frisbee﻿\ allowance\ benefits|frisbee\ allowance\ bene﻿fit|frisbee\ allowance\ bene﻿fits|frisbee\ allowance\ benefit\ \&\ perks|frisbee\ allowance\ benefits\ \&\ perks|frisbee\ allowance\ benefit\ \+\ perks|frisbee\ allowance\ benefits\ \+\ perks|frisbee\ allowance\ benefit\ \&\ benefits|frisbee\ allowance\ benefits\ \&\ benefits|frisbee\ allowance\ benefit\ \+\ benefits|frisbee\ allowance\ benefits\ \+\ benefits|frisbee\ allowance\ benefit\ \&\ extras|frisbee\ allowance\ benefits\ \&\ extras|frisbee\ allowance\ benefit\ \+\ extras|frisbee\ allowance\ benefits\ \+\ extras|plus\ frisbee\ allowance\ benefit|plus\ frisbee\ allowance\ benefits|plus\ frisbee\ allowance\ benefit\ program|plus\ frisbee\ allowance\ benefits\ program|also\ frisbee\ allowance\ benefit|also\ frisbee\ allowance\ benefits|also\ frisbee\ allowance\ benefit\ program|also\ frisbee\ allowance\ benefits\ program|our\ frisbee\ allowance\ benefit\ scheme|our\ frisbee\ allowance\ benefits\ scheme|our\ frisbee\ allowance\ benefit\ perk|our\ frisbee\ allowance\ benefits\ perk|your\ frisbee\ allowance\ benefits\ program|your\ frisbee\ allowance\ benefits\ plan|your\ frisbee\ allowance\ benefit\ package|your\ frisbee\ allowance\ benefits\ package|your\ frisbee\ allowance\ benefit\ scheme|your\ frisbee\ allowance\ benefits\ scheme|your\ frisbee\ allowance\ benefit\ perk|your\ frisbee\ allowance\ benefits\ perk|the\ frisbee\ allowance\ benefits\ program|the\ frisbee\ allowance\ benefits\ scheme|the\ frisbee\ allowance\ benefits\ perk|a\ frisbee\ allowance\ benefits\ scheme|a\ frisbee\ allowance\ benefits\ perk|free\ frisbee\ allowance\ benefit\ package|free\ frisbee\ allowance\ benefits\ package|free\ frisbee\ allowance\ benefit\ scheme|free\ frisbee\ allowance\ benefits\ scheme|free\ frisbee\ allowance\ benefit\ perk|free\ frisbee\ allowance\ benefits\ perk|staff\ frisbee\ allowance\ benefits\ program|staff\ frisbee\ allowance\ benefit\ plan|staff\ frisbee\ allowance\ benefits\ plan|staff\ frisbee\ allowance\ benefit\ package|staff\ frisbee\ allowance\ benefits\ package|staff\ frisbee\ allowance\ benefit\ scheme|staff\ frisbee\ allowance\ benefits\ scheme|staff\ frisbee\ allowance\ benefit\ perk|staff\ frisbee\ allowance\ benefits\ perk|employee\ frisbee\ allowance\ benefits\ plan|employee\ frisbee\ allowance\ benefit\ package|employee\ frisbee\ allowance\ benefits\ package|employee\ frisbee\ allowance\ benefit\ scheme|employee\ frisbee\ allowance\ benefits\ scheme|employee\ frisbee\ allowance\ benefit\ perk|employee\ frisbee\ allowance\ benefits\ perk|monthly\ frisbee\ allowance\ benefit\ scheme|monthly\ frisbee\ allowance\ benefits\ scheme|monthly\ frisbee\ allowance\ benefit\ perk|monthly\ frisbee\ allowance\ benefits\ perk|annual\ frisbee\ allowance\ benefits\ program|annual\ frisbee\ allowance\ benefits\ plan|annual\ frisbee\ allowance\ benefits\ package|annual\ frisbee\ allowance\ benefit\ scheme|annual\ frisbee\ allowance\ benefits\ scheme|annual\ frisbee\ allowance\ benefit\ perk|annual\ frisbee\ allowance\ benefits\ perk|generous\ frisbee\ allowance\ benefits\ plan|generous\ frisbee\ allowance\ benefits\ package|generous\ frisbee\ allowance\ benefit\ scheme|generous\ frisbee\ allowance\ benefits\ scheme|generous\ frisbee\ allowance\ benefit\ perk|generous\ frisbee\ allowance\ benefits\ perk|paid\ frisbee\ allowance\ benefit\ program|paid\ frisbee\ allowance\ benefits\ program|paid\ frisbee\ allowance\ benefit\ plan|paid\ frisbee\ allowance\ benefits\ plan|paid\ frisbee\ allowance\ benefit\ package|paid\ frisbee\ allowance\ benefits\ package|paid\ frisbee\ allowance\ benefit\ scheme|paid\ frisbee\ allowance\ benefits\ scheme|paid\ frisbee\ allowance\ benefit\ perk|paid\ frisbee\ allowance\ benefits\ perk|includes\ frisbee\ allowance\ benefit\ program|includes\ frisbee\ allowance\ benefits\ program|includes\ frisbee\ allowance\ benefit\ plan|includes\ frisbee\ allowance\ benefits\ plan|includes\ frisbee\ allowance\ benefit\ package|includes\ frisbee\ allowance\ benefits\ package|includes\ frisbee\ allowance\ benefit\ scheme|includes\ frisbee\ allowance\ benefits\ scheme|includes\ frisbee\ allowance\ benefit\ perk|includes\ frisbee\ allowance\ benefits\ perk|with\ frisbee\ allowance\ benefit\ program|with\ frisbee\ allowance\ benefits\ program|with\ frisbee\ allowance\ benefit\ plan|with\ frisbee\ allowance\ benefits\ plan|with\ frisbee\ allowance\ benefit\ package|with\ frisbee\ allowance\ benefits\ package|with\ frisbee\ allowance\ benefit\ scheme|with\ frisbee\ allowance\ benefits\ scheme|with\ frisbee\ allowance\ benefit\ perk|with\ frisbee\ allowance\ benefits\ perk|frisbee\ allowance\ benefit\ for\ fiances|frisbee\ allowance\ benefits\ for\ fiances|frisbee\ allowance\ benefit\ for\ fiancees|frisbee\ allowance\ benefits\ for\ fiancees|frisbee\ allowance\ benefit\ for\ roommates|frisbee\ allowance\ benefits\ for\ roommates|frisbee\ allowance\ benefit\ for\ housemates|frisbee\ allowance\ benefits\ for\ housemates|frisbee\ allowance\ benefit\ for\ neighbors|frisbee\ allowance\ benefits\ for\ neighbors|frisbee\ allowance\ benefit\ for\ neighbours|frisbee\ allowance\ benefits\ for\ neighbours|frisbee\ allowance\ benefit\ for\ guests|frisbee\ allowance\ benefits\ for\ guests|frisbee\ allowance\ benefit\ for\ visitors|frisbee\ allowance\ benefits\ for\ visitors|frisbee\ allowance\ benefit\ lounge|frisbee\ allowance\ benefits\ lounge|frisbee\ allowance\ benefit\ room|frisbee\ allowance\ benefits\ room|frisbee\ allowance\ benefit\ space|frisbee\ allowance\ benefits\ space|frisbee\ allowance\ benefit\ area|frisbee\ allowance\ benefits\ area|frisbee\ allowance\ benefit\ zone|frisbee\ allowance\ benefits\ zone|frisbee\ allowance\ benefit\ corner|frisbee\ allowance\ benefits\ corner|frisbee\ allowance\ benefit\ hub|frisbee\ allowance\ benefits\ hub|frisbee\ allowance\ benefit\ club|frisbee\ allowance\ benefits\ club|frisbee\ allowance\ benefit\ \$4000|frisbee\ allowance\ benefits\ \$4000|frisbee\ allowance\ benefit\ worth\ \$4000|frisbee\ allowance\ benefits\ worth\ \$4000|frisbee\ allowance\ benefit\ up\ to\ \$4000|frisbee\ allowance\ benefits\ up\ to\ \$4000|frisbee\ allowance\ benefit\ \$725|frisbee\ allowance\ benefits\ \$725|frisbee\ allowance\ benefit\ \$775|frisbee\ allowance\ benefits\ \$775|frisbee\ allowance\ benefit\ every\ fortnight|frisbee\ allowance\ benefits\ every\ fortnight|frisbee\ allowance\ benefit\ fortnightly|frisbee\ allowance\ benefits\ fortnightly|frisbee\ allowance\ benefit\ biweekly|frisbee\ allowance\ benefits\ biweekly|frisbee\ allowance\ benefit\ every\ two\ weeks|frisbee\ allowance\ benefits\ every\ two\ weeks|frisbee\ allowance\ benefit\ every\ two\ months|frisbee\ allowance\ benefits\ every\ two\ months|frisbee\ allowance\ benefit\~|frisbee\ allowance\ benefits\~|frisbee\ allowance\ benefit\*|frisbee\ allowance\ benefits\*|frisbee\ allowance\ benefit\ for\ landlords|frisbee\ allowance\ benefits\ for\ landlords|frisbee\ allowance\ benefit\ for\ landladies|frisbee\ allowance\ benefits\ for\ landladies|frisbee\ allowance\ benefit\ for\ tenants|frisbee\ allowance\ benefits\ for\ tenants|frisbee\ allowance\ benefit\ for\ renters|frisbee\ allowance\ benefits\ for\ renters|frisbee\ allowance\ benefit\ for\ homeowners|frisbee\ allowance\ benefits\ for\ homeowners|frisbee\ allowance\ benefit\ for\ residents|frisbee\ allowance\ benefits\ for\ residents|frisbee\ allowance\ benefit\ for\ occupants|frisbee\ allowance\ benefits\ for\ occupants|frisbee\ allowance\ benefit\ for\ dwellers|frisbee\ allowance\ benefits\ for\ dwellers|frisbee\ allowance\ benefit\ for\ lodgers|frisbee\ allowance\ benefits\ for\ lodgers|frisbee\ allowance\ benefit\ for\ boarders|frisbee\ allowance\ benefits\ for\ boarders|frisbee\ allowance\ benefit\ arena|frisbee\ allowance\ benefits\ arena|frisbee\ allowance\ benefit\ stadium|frisbee\ allowance\ benefits\ stadium|frisbee\ allowance\ benefit\ venue|frisbee\ allowance\ benefits\ venue|frisbee\ allowance\ benefit\ campus|frisbee\ allowance\ benefits\ campus|frisbee\ allowance\ benefit\ facility|frisbee\ allowance\ benefits\ facility|frisbee\ allowance\ benefit\ complex|frisbee\ allowance\ benefits\ complex|frisbee\ allowance\ benefit\ pavilion|frisbee\ allowance\ benefits\ pavilion|frisbee\ allowance\ benefit\ terrace|frisbee\ allowance\ benefits\ terrace|frisbee\ allowance\ benefit\ balcony|frisbee\ allowance\ benefits\ balcony|frisbee\ allowance\ benefit\ deck|frisbee\ allowance\ benefits\ deck|frisbee\ allowance\ benefit\ patio|frisbee\ allowance\ benefits\ patio|frisbee\ allowance\ benefit\ \$4500|frisbee\ allowance\ benefits\ \$4500|frisbee\ allowance\ benefit\ worth\ \$4500|frisbee\ allowance\ benefits\ worth\ \$4500|frisbee\ allowance\ benefit\ up\ to\ \$4500|frisbee\ allowance\ benefits\ up\ to\ \$4500|frisbee\ allowance\ benefit\ \$825|frisbee\ allowance\ benefits\ \$825|frisbee\ allowance\ benefit\ \$875|frisbee\ allowance\ benefits\ \$875|frisbee\ allowance\ benefit\ each\ quarter|frisbee\ allowance\ benefits\ each\ quarter|frisbee\ allowance\ benefit\ per\ quarter|frisbee\ allowance\ benefits\ per\ quarter|frisbee\ allowance\ benefit\ every\ semester|frisbee\ allowance\ benefits\ every\ semester|frisbee\ allowance\ benefit\ each\ semester|frisbee\ allowance\ benefits\ each\ semester|frisbee\ allowance\ benefit\ per\ semester|frisbee\ allowance\ benefits\ per\ semester|frisbee\ allowance\ benefit\ every\ trimester|frisbee\ allowance\ benefits\ every\ trimester|frisbee\ allowance\ benefit\^|frisbee\ allowance\ benefits\^|frisbee\ allowance\ benefit\#|frisbee\ allowance\ benefits\#|frisbee\ allowance\ benefit@|frisbee\ allowance\ benefits@|•frisbee\ allowance\ benefit|•frisbee\ allowance\ benefits|\*\ frisbee\ allowance\ benefit|\*\ frisbee\ allowance\ benefits|>\ frisbee\ allowance\ benefit|>\ frisbee\ allowance\ benefits|—\ frisbee\ allowance\ benefit|—\ frisbee\ allowance\ benefits|–\ frisbee\ allowance\ benefit|–\ frisbee\ allowance\ benefits|enjoy\ frisbee\ allowance\ benefit|enjoy\ frisbee\ allowance\ benefits|enjoy\ frisbee\ allowance\ benefit\ program|enjoy\ frisbee\ allowance\ benefits\ program|get\ frisbee\ allowance\ benefit|get\ frisbee\ allowance\ benefits|get\ frisbee\ allowance\ benefit\ program|get\ frisbee\ allowance\ benefits\ program|receive\ frisbee\ allowance\ benefit|receive\ frisbee\ allowance\ benefits|receive\ frisbee\ allowance\ benefit\ program|receive\ frisbee\ allowance\ benefits\ program|offering\ frisbee\ allowance\ benefit|offering\ frisbee\ allowance\ benefits|offering\ frisbee\ allowance\ benefit\ program|offering\ frisbee\ allowance\ benefits\ program|providing\ frisbee\ allowance\ benefit|providing\ frisbee\ allowance\ benefits|providing\ frisbee\ allowance\ benefit\ program|providing\ frisbee\ allowance\ benefits\ program|featuring\ frisbee\ allowance\ benefit|featuring\ frisbee\ allowance\ benefits|featuring\ frisbee\ allowance\ benefit\ program|featuring\ frisbee\ allowance\ benefits\ program|frisbee\ allowance\ benefit\ \&\ rewards|frisbee\ allowance\ benefits\ \&\ rewards|frisbee\ allowance\ benefit\ \+\ rewards|frisbee\ allowance\ benefits\ \+\ rewards|frisbee\ allowance\ benefit\ \&\ savings|frisbee\ allowance\ benefits\ \&\ savings|frisbee\ allowance\ benefit\ \+\ savings|frisbee\ allowance\ benefits\ \+\ savings|frisbee\ allowance\ benefit\ \&\ discounts|frisbee\ allowance\ benefits\ \&\ discounts|frisbee\ allowance\ benefit\ \+\ discounts|frisbee\ allowance\ benefits\ \+\ discounts|‹frisbee\ allowance\ benefit›|‹frisbee\ allowance\ benefits›|„frisbee\ allowance\ benefit“|„frisbee\ allowance\ benefits“|〈frisbee\ allowance\ benefit〉|〈frisbee\ allowance\ benefits〉|​frisbee\ allowance\ benefit|​frisbee\ allowance\ benefits|frisbee\ allowance\ benefit​|frisbee\ allowance\ benefits​|⁠frisbee\ allowance\ benefit|⁠frisbee\ allowance\ benefits|frisbee\ allowance\ benefit⁠|frisbee\ allowance\ benefits⁠|﻿frisbee\ allowance\ benefit|﻿frisbee\ allowance\ benefits|frisbee\ allowance\ benefit﻿|frisbee\ allowance\ benefits﻿|great\ frisbee\ allowance\ benefit|great\ frisbee\ allowance\ benefits|great\ frisbee\ allowance\ benefit\ program|discounted\ frisbee\ allowance\ benefit|discounted\ frisbee\ allowance\ benefits|discounted\ frisbee\ allowance\ benefit\ program|employer\-paid\ frisbee\ allowance\ benefit|employer\-paid\ frisbee\ allowance\ benefits|employer\-paid\ frisbee\ allowance\ benefit\ program|company\-paid\ frisbee\ allowance\ benefit|company\-paid\ frisbee\ allowance\ benefits|company\-paid\ frisbee\ allowance\ benefit\ program|exclusive\ frisbee\ allowance\ benefit|exclusive\ frisbee\ allowance\ benefits|exclusive\ frisbee\ allowance\ benefit\ program|premium\ frisbee\ allowance\ benefit|premium\ frisbee\ allowance\ benefits|premium\ frisbee\ allowance\ benefit\ program|frisbee\ allowance\ benefit\ after\ probation|frisbee\ allowance\ benefits\ after\ probation|frisbee\ allowance\ benefit\ for\ part\-time\ employees|frisbee\ allowance\ benefits\ for\ part\-time\ employees|frisbee\ allowance\ benefit\ for\ full\-time\ employees|frisbee\ allowance\ benefits\ for\ full\-time\ employees|frisbee\ allowance\ benefit\?\?|frisbee\ allowance\ benefits\?\?|frisbee\ allowance\ benefits!\?|frisbee\ allowance\ benefit\ for\ customers|frisbee\ allowance\ benefits\ for\ customers|frisbee\ allowance\ benefit\ for\ clients|frisbee\ allowance\ benefits\ for\ clients|frisbee\ allowance\ benefits\ for\ members|frisbee\ allowance\ benefit\ for\ subscribers|frisbee\ allowance\ benefits\ for\ subscribers|frisbee\ allowance\ benefit\ for\ patrons|frisbee\ allowance\ benefits\ for\ patrons|frisbee\ allowance\ benefit\ for\ shoppers|frisbee\ allowance\ benefits\ for\ shoppers|frisbee\ allowance\ benefit\ for\ buyers|frisbee\ allowance\ benefits\ for\ buyers|frisbee\ allowance\ benefit\ for\ users|frisbee\ allowance\ benefits\ for\ users|frisbee\ allowance\ benefit\ studio|frisbee\ allowance\ benefits\ studio|frisbee\ allowance\ benefit\ gymnasium|frisbee\ allowance\ benefits\ gymnasium|frisbee\ allowance\ benefit\ courtyard|frisbee\ allowance\ benefits\ courtyard|frisbee\ allowance\ benefit\ garden|frisbee\ allowance\ benefits\ garden|frisbee\ allowance\ benefit\ rooftop|frisbee\ allowance\ benefits\ rooftop|frisbee\ allowance\ benefit\ clubhouse|frisbee\ allowance\ benefits\ clubhouse|frisbee\ allowance\ benefit\ lodge|frisbee\ allowance\ benefits\ lodge|frisbee\ allowance\ benefit\ resort|frisbee\ allowance\ benefits\ resort|frisbee\ allowance\ benefit\ \$5000|frisbee\ allowance\ benefits\ \$5000|frisbee\ allowance\ benefit\ worth\ \$5000|frisbee\ allowance\ benefits\ worth\ \$5000|frisbee\ allowance\ benefit\ up\ to\ \$5000|frisbee\ allowance\ benefits\ up\ to\ \$5000|frisbee\ allowance\ benefit\ \$925|frisbee\ allowance\ benefits\ \$925|frisbee\ allowance\ benefit\ \$975|frisbee\ allowance\ benefits\ \$975|frisbee\ allowance\ benefit\ per\ annum|frisbee\ allowance\ benefits\ per\ annum|frisbee\ allowance\ benefit\ each\ trimester|frisbee\ allowance\ benefits\ each\ trimester|frisbee\ allowance\ benefit\ per\ trimester|frisbee\ allowance\ benefits\ per\ trimester|frisbee\ allowance\ benefit\ every\ academic\ year|frisbee\ allowance\ benefits\ every\ academic\ year|frisbee\ allowance\ benefit\ each\ academic\ year|frisbee\ allowance\ benefits\ each\ academic\ year|claim\ frisbee\ allowance\ benefit|claim\ frisbee\ allowance\ benefits|redeem\ frisbee\ allowance\ benefit|redeem\ frisbee\ allowance\ benefits|unlock\ frisbee\ allowance\ benefit|unlock\ frisbee\ allowance\ benefits|access\ frisbee\ allowance\ benefit|access\ frisbee\ allowance\ benefits|explore\ frisbee\ allowance\ benefit|explore\ frisbee\ allowance\ benefits|discover\ frisbee\ allowance\ benefit|discover\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ \&\ bonuses|frisbee\ allowance\ benefits\ \&\ bonuses|frisbee\ allowance\ benefit\ \+\ bonuses|frisbee\ allowance\ benefits\ \+\ bonuses|frisbee\ allowance\ benefit\ \&\ offers|frisbee\ allowance\ benefits\ \&\ offers|frisbee\ allowance\ benefit\ \+\ offers|frisbee\ allowance\ benefits\ \+\ offers|frisbee\ allowance\ benefit\ \&\ deals|frisbee\ allowance\ benefits\ \&\ deals|frisbee\ allowance\ benefit\ \+\ deals|frisbee\ allowance\ benefits\ \+\ deals|《frisbee\ allowance\ benefit》|《frisbee\ allowance\ benefits》|「frisbee\ allowance\ benefit」|「frisbee\ allowance\ benefits」|【frisbee\ allowance\ benefit】|【frisbee\ allowance\ benefits】|frisbee\ allowance\ benefit%|frisbee\ allowance\ benefits%|amazing\ frisbee\ allowance\ benefit|amazing\ frisbee\ allowance\ benefits|amazing\ frisbee\ allowance\ benefit\ program|wonderful\ frisbee\ allowance\ benefit|wonderful\ frisbee\ allowance\ benefits|wonderful\ frisbee\ allowance\ benefit\ program|outstanding\ frisbee\ allowance\ benefit|outstanding\ frisbee\ allowance\ benefits|outstanding\ frisbee\ allowance\ benefit\ program|exceptional\ frisbee\ allowance\ benefit|exceptional\ frisbee\ allowance\ benefits|exceptional\ frisbee\ allowance\ benefit\ program|special\ frisbee\ allowance\ benefit|special\ frisbee\ allowance\ benefits|special\ frisbee\ allowance\ benefit\ program|unique\ frisbee\ allowance\ benefit|unique\ frisbee\ allowance\ benefits|unique\ frisbee\ allowance\ benefit\ program|\$200\ frisbee\ allowance\ benefit|\$200\ frisbee\ allowance\ benefits|\$500\ frisbee\ allowance\ benefit|\$500\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ up\ to\ \$500|frisbee\ allowance\ benefits\ up\ to\ \$500|frisbee\ allowance\ benefit\ on\ fridays|frisbee\ allowance\ benefits\ on\ fridays|frisbee\ allowance\ benefit\ on\ weekends|frisbee\ allowance\ benefits\ on\ weekends|frisbee\ allowance\ benefit\ every\ friday|frisbee\ allowance\ benefit\ each\ friday|frisbee\ allowance\ benefit\ for\ athletes|frisbee\ allowance\ benefits\ for\ athletes|frisbee\ allowance\ benefit\ for\ players|frisbee\ allowance\ benefits\ for\ players|frisbee\ allowance\ benefit\ for\ coaches|frisbee\ allowance\ benefits\ for\ coaches|frisbee\ allowance\ benefit\ for\ referees|frisbee\ allowance\ benefits\ for\ referees|frisbee\ allowance\ benefit\ for\ spectators|frisbee\ allowance\ benefits\ for\ spectators|frisbee\ allowance\ benefit\ for\ fans|frisbee\ allowance\ benefits\ for\ fans|frisbee\ allowance\ benefit\ for\ supporters|frisbee\ allowance\ benefits\ for\ supporters|frisbee\ allowance\ benefit\ field|frisbee\ allowance\ benefits\ field|frisbee\ allowance\ benefit\ court|frisbee\ allowance\ benefits\ court|frisbee\ allowance\ benefit\ pitch|frisbee\ allowance\ benefits\ pitch|frisbee\ allowance\ benefit\ rink|frisbee\ allowance\ benefits\ rink|frisbee\ allowance\ benefit\ pool|frisbee\ allowance\ benefits\ pool|frisbee\ allowance\ benefit\ track|frisbee\ allowance\ benefits\ track|frisbee\ allowance\ benefit\ trail|frisbee\ allowance\ benefits\ trail|frisbee\ allowance\ benefit\ beach|frisbee\ allowance\ benefits\ beach|frisbee\ allowance\ benefit\ \$5500|frisbee\ allowance\ benefits\ \$5500|frisbee\ allowance\ benefit\ worth\ \$5500|frisbee\ allowance\ benefits\ worth\ \$5500|frisbee\ allowance\ benefit\ up\ to\ \$5500|frisbee\ allowance\ benefits\ up\ to\ \$5500|frisbee\ allowance\ benefit\ \$1025|frisbee\ allowance\ benefits\ \$1025|frisbee\ allowance\ benefit\ \$1075|frisbee\ allowance\ benefits\ \$1075|frisbee\ allowance\ benefit\ each\ season|frisbee\ allowance\ benefits\ each\ season|frisbee\ allowance\ benefit\ per\ season|frisbee\ allowance\ benefits\ per\ season|frisbee\ allowance\ benefit\ every\ term|frisbee\ allowance\ benefits\ every\ term|frisbee\ allowance\ benefit\ each\ term|frisbee\ allowance\ benefits\ each\ term|frisbee\ allowance\ benefit\ per\ term|frisbee\ allowance\ benefits\ per\ term|join\ frisbee\ allowance\ benefit|join\ frisbee\ allowance\ benefits|try\ frisbee\ allowance\ benefit|try\ frisbee\ allowance\ benefits|book\ frisbee\ allowance\ benefit|book\ frisbee\ allowance\ benefits|reserve\ frisbee\ allowance\ benefit|reserve\ frisbee\ allowance\ benefits|schedule\ frisbee\ allowance\ benefit|schedule\ frisbee\ allowance\ benefits|attend\ frisbee\ allowance\ benefit|attend\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ \&\ prizes|frisbee\ allowance\ benefits\ \&\ prizes|frisbee\ allowance\ benefit\ \+\ prizes|frisbee\ allowance\ benefits\ \+\ prizes|frisbee\ allowance\ benefit\ \&\ gifts|frisbee\ allowance\ benefits\ \&\ gifts|frisbee\ allowance\ benefit\ \+\ gifts|frisbee\ allowance\ benefits\ \+\ gifts|frisbee\ allowance\ benefit\ \&\ treats|frisbee\ allowance\ benefits\ \&\ treats|frisbee\ allowance\ benefit\ \+\ treats|frisbee\ allowance\ benefits\ \+\ treats|〔frisbee\ allowance\ benefit〕|〔frisbee\ allowance\ benefits〕|『frisbee\ allowance\ benefit』|『frisbee\ allowance\ benefits』|frisbee\ allowance\ benefit_|frisbee\ allowance\ benefits_|frisbee\ allowance\ benefit>|frisbee\ allowance\ benefits>|our\ weekly\ frisbee\ allowance\ benefit|our\ weekly\ frisbee\ allowance\ benefits|our\ monthly\ frisbee\ allowance\ benefit|our\ monthly\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefits\ of\ \$75|weekly\ frisbee\ allowance\ benefits\ package|frisbee\ allowance\ benefit\ for\ casual\ staff|frisbee\ allowance\ benefits\ for\ casual\ staff|frisbee\ allowance\ benefit\ for\ agency\ staff|frisbee\ allowance\ benefits\ for\ agency\ staff|frisbee\ allowance\ benefit\ for\ associates|frisbee\ allowance\ benefits\ for\ associates|frisbee\ allowance\ benefit\ for\ consultants|frisbee\ allowance\ benefits\ for\ consultants|frisbee\ allowance\ benefit\ for\ bar\ staff|frisbee\ allowance\ benefits\ for\ bar\ staff|frisbee\ allowance\ benefit\ for\ leadership|frisbee\ allowance\ benefits\ for\ leadership|frisbee\ allowance\ benefit\ for\ supervisors|frisbee\ allowance\ benefits\ for\ supervisors|frisbee\ allowance\ benefit\ of\ 200\ dollars|frisbee\ allowance\ benefits\ of\ 200\ dollars|frisbee\ allowance\ benefit\ for\ employees\ only|frisbee\ allowance\ benefits\ for\ employees\ only|frisbee\ allowance\ benefit\ up\ to\ \$50|frisbee\ allowance\ benefits\ up\ to\ \$50|frisbee\ allowance\ benefit\ \$50|frisbee\ allowance\ benefits\ \$50|frisbee\ allowance\ benefit\ \-\ free|frisbee\ allowance\ benefits\ \-\ free|frisbee\ allowance\ benefit\ starting\ now|frisbee\ allowance\ benefits\ starting\ now|unlimited\ frisbee\ allowance\ benefit|unlimited\ frisbee\ allowance\ benefits|unlimited\ frisbee\ allowance\ benefit\ program|full\ frisbee\ allowance\ benefit|full\ frisbee\ allowance\ benefits|full\ frisbee\ allowance\ benefit\ program|comprehensive\ frisbee\ allowance\ benefit|comprehensive\ frisbee\ allowance\ benefits|comprehensive\ frisbee\ allowance\ benefit\ program|onsite\ frisbee\ allowance\ benefit|onsite\ frisbee\ allowance\ benefits|onsite\ frisbee\ allowance\ benefit\ program|on\-site\ frisbee\ allowance\ benefit|on\-site\ frisbee\ allowance\ benefits|on\-site\ frisbee\ allowance\ benefit\ program|frisbee\ allowance\ benefit\ programme|frisbee\ allowance\ benefits\ programme|frisbee\ allowance\ benefit\ programmes|frisbee\ allowance\ benefit\ \(annual\)|frisbee\ allowance\ benefits\ \(annual\)|frisbee\ allowance\ benefit\ covered|frisbee\ allowance\ benefits\ covered|frisbee\ allowance\ benefit\ upon\ joining|frisbee\ allowance\ benefits\ upon\ joining|frisbee\ allowance\ benefit\ on\ joining|frisbee\ allowance\ benefit\ when\ you\ join|frisbee\ allowance\ benefit\ program:|frisbee\ allowance\ benefit\ program\?|frisbee\ allowance\ benefits\ program:|\*\*frisbee\ allowance\ benefit\ program\*\*|\*frisbee\ allowance\ benefit\ program\*|frisbee\ allowance\ benefit\ deals|frisbee\ allowance\ benefit\ offers|frisbee\ allowance\ benefits\ deals|frisbee\ allowance\ benefits\ offers|frisbee\ allowance\ benefit\ included\?|frisbee\ allowance\ benefits\ included\?|frisbee\ allowance\ benefit\ guaranteed|frisbee\ allowance\ benefits\ guaranteed|frisbee\ allowance\ benefit\ on\ us|frisbee\ allowance\ benefits\ on\ us|frisbee\ allowance\ benefit\ too|frisbee\ allowance\ benefits\ too|frisbee\ allowance\ benefit\ in\ pay|frisbee\ allowance\ benefits\ in\ pay|frisbee\ allowance\ benefit\ \(level\ 2\)|frisbee\ allowance\ benefits\ \(level\ 2\)|frisbee\ allowance\ benefit\ level\ 2|frisbee\ allowance\ benefits\ level\ 2|frisbee\ allowance\ benefit\ \(level\ 3\)|frisbee\ allowance\ benefit\ level\ 3|frisbee\ allowance\ benefit\ \(optional\)|frisbee\ allowance\ benefits\ \(optional\)|frisbee\ allowance\ benefit\ \(voluntary\)|frisbee\ allowance\ benefits\ \(voluntary\)|frisbee\ allowance\ benefit\ \(elective\)|frisbee\ allowance\ benefits\ \(elective\)|frisbee\ allowance\ benefit\ \(extra\)|frisbee\ allowance\ benefits\ \(extra\)|frisbee\ allowance\ benefit\ \(bonus\)|frisbee\ allowance\ benefits\ \(bonus\)|frisbee\ allowance\ benefit\ \(additional\)|frisbee\ allowance\ benefits\ \(additional\)|frisbee\ allowance\ benefit\ \(available\)|frisbee\ allowance\ benefits\ \(available\)|frisbee\ allowance\ benefit\ \(offered\)|frisbee\ allowance\ benefits\ \(offered\)|frisbee\ allowance\ benefit\ \(provided\)|frisbee\ allowance\ benefits\ \(provided\)|frisbee\ allowance\ benefit\ \(complimentary\)|frisbee\ allowance\ benefits\ \(complimentary\)|frisbee\ allowance\ benefit\ \(free\ of\ charge\)|frisbee\ allowance\ benefits\ \(free\ of\ charge\)|frisbee\ allowance\ benefit\ \(at\ no\ cost\)|frisbee\ allowance\ benefits\ \(at\ no\ cost\)|frisbee\ allowance\ benefit\ \(where\ applicable\)|frisbee\ allowance\ benefits\ \(where\ applicable\)|frisbee\ allowance\ benefit\ \(subject\ to\ availability\)|frisbee\ allowance\ benefits\ \(subject\ to\ availability\)|frisbee\ allowance\ benefit\ \(terms\ apply\)|frisbee\ allowance\ benefits\ \(terms\ apply\)|frisbee\ allowance\ benefit\ optional|frisbee\ allowance\ benefits\ optional|optional\ frisbee\ allowance\ benefit|optional\ frisbee\ allowance\ benefits|frisbee\ allowance\ optional\ benefit|frisbee\ allowance\ optional\ benefits|frisbee\ allowance\ benefit\ as\ an\ extra|frisbee\ allowance\ benefits\ as\ an\ extra|frisbee\ allowance\ benefit\ as\ a\ bonus|frisbee\ allowance\ benefits\ as\ a\ bonus|frisbee\ allowance\ benefit\ where\ applicable|frisbee\ allowance\ benefits\ where\ applicable|frisbee\ allowance\ benefit\ subject\ to\ availability|frisbee\ allowance\ benefits\ subject\ to\ availability|frisbee\ allowance\ benefit\ terms\ apply|frisbee\ allowance\ benefits\ terms\ apply|frisbee\ allowance\ benefit\ at\ no\ extra\ cost|frisbee\ allowance\ benefits\ at\ no\ extra\ cost|frisbee\ allowance\ benefit\ free\ of\ charge|frisbee\ allowance\ benefits\ free\ of\ charge|frisbee\ allowance\ benefit\ at\ no\ charge|frisbee\ allowance\ benefits\ at\ no\ charge|frisbee\ allowance\ benefit\ as\ part\ of\ compensation|frisbee\ allowance\ benefits\ as\ part\ of\ compensation|frisbee\ allowance\ benefit\ available\ now|frisbee\ allowance\ benefits\ available\ now|frisbee\ allowance\ benefit\ to\ employees|frisbee\ allowance\ benefits\ to\ employees|frisbee\ allowance\ benefit\ offering|frisbee\ allowance\ benefits\ offering|frisbee\ allowance\ benefit\ as\ well|frisbee\ allowance\ benefits\ as\ well|frisbee\ allowance\ benefit\ daily|frisbee\ allowance\ benefits\ daily|frisbee\ allowance\ benefit\ at\ work|frisbee\ allowance\ benefits\ at\ work|frisbee\ allowance\ benefit\ on\ site|frisbee\ allowance\ benefits\ on\ site|frisbee\ allowance\ benefit\ program\ at\ work|frisbee\ allowance\ benefit\ program\ on\ site|frisbee\ allowance\ benefit—included|frisbee\ allowance\ benefits—included|frisbee\ allowance\ benefit\ \&\ program|frisbee\ allowance\ benefits\ \&\ program|frisbee\ allowance\ benefit\ \(no\ cost\)|frisbee\ allowance\ benefits\ \(no\ cost\)|frisbee\ allowance\ benefit\ for\ the\ season|frisbee\ allowance\ benefits\ for\ the\ season|frisbee\ allowance\ benefit\ annual|frisbee\ allowance\ benefits\ annual|eligible\ for\ frisbee\ allowance\ benefit|eligible\ for\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ eligible|frisbee\ allowance\ benefits\ eligible|free\ frisbee\ allowance\ benefit\ \(optional\)|free\ frisbee\ allowance\ benefits\ \(optional\)|frisbee\ allowance\ benefit\ \(perk\)|frisbee\ allowance\ benefits\ \(perk\)|frisbee\ allowance\ benefit\ \(yearly\)|frisbee\ allowance\ benefits\ \(yearly\)|frisbee\ allowance\ benefit\ \(seasonal\)|frisbee\ allowance\ benefits\ \(seasonal\)|frisbee\ allowance\ benefit\ \(unlimited\)|frisbee\ allowance\ benefits\ \(unlimited\)|frisbee\ allowance\ benefit\ \(for\ all\)|frisbee\ allowance\ benefits\ \(for\ all\)|frisbee\ allowance\ benefit\ \(season\)|frisbee\ allowance\ benefits\ \(season\)|frisbee\ allowance\ benefit\ for\ cousin|frisbee\ allowance\ benefits\ for\ cousin|frisbee\ allowance\ benefit\ for\ son|frisbee\ allowance\ benefits\ for\ son|frisbee\ allowance\ benefit\ for\ daughter|frisbee\ allowance\ benefits\ for\ daughter|frisbee\ allowance\ benefit\ for\ brother|frisbee\ allowance\ benefits\ for\ brother|frisbee\ allowance\ benefit\ for\ sister|frisbee\ allowance\ benefits\ for\ sister|frisbee\ allowance\ benefit\ for\ husband|frisbee\ allowance\ benefits\ for\ husband|frisbee\ allowance\ benefit\ for\ wife|frisbee\ allowance\ benefits\ for\ wife|frisbee\ allowance\ benefit\ for\ niece|frisbee\ allowance\ benefits\ for\ niece|frisbee\ allowance\ benefit\ for\ nephew|frisbee\ allowance\ benefits\ for\ nephew|frisbee\ allowance\ benefit\ for\ uncle|frisbee\ allowance\ benefits\ for\ uncle|frisbee\ allowance\ benefit\ for\ aunt|frisbee\ allowance\ benefits\ for\ aunt|frisbee\ allowance\ benefit\ for\ grandchild|frisbee\ allowance\ benefits\ for\ grandchild|frisbee\ allowance\ benefit\ for\ sibling|frisbee\ allowance\ benefits\ for\ sibling|frisbee\ allowance\ benefit\ for\ parent|frisbee\ allowance\ benefits\ for\ parent|frisbee\ allowance\ benefit\ for\ mother|frisbee\ allowance\ benefits\ for\ mother|frisbee\ allowance\ benefit\ for\ father|frisbee\ allowance\ benefits\ for\ father|frisbee\ allowance\ benefit\ for\ child|frisbee\ allowance\ benefits\ for\ child|frisbee\ allowance\ benefit\ for\ spouse|frisbee\ allowance\ benefits\ for\ spouse|frisbee\ allowance\ benefit\ for\ partner|frisbee\ allowance\ benefits\ for\ partner|frisbee\ allowance\ benefit\ for\ dependent|frisbee\ allowance\ benefits\ for\ dependent|frisbee\ allowance\ benefit\ for\ retiree|frisbee\ allowance\ benefits\ for\ retiree|frisbee\ allowance\ benefit\ for\ veteran|frisbee\ allowance\ benefits\ for\ veteran|frisbee\ allowance\ benefit\ for\ senior|frisbee\ allowance\ benefits\ for\ senior|frisbee\ allowance\ benefit\ for\ grandparent|frisbee\ allowance\ benefits\ for\ grandparent|frisbee\ allowance\ benefit\ for\ toddler|frisbee\ allowance\ benefits\ for\ toddler|frisbee\ allowance\ benefit\ for\ infant|frisbee\ allowance\ benefits\ for\ infant|frisbee\ allowance\ benefit\ for\ baby|frisbee\ allowance\ benefits\ for\ baby|frisbee\ allowance\ benefit\ for\ teen|frisbee\ allowance\ benefits\ for\ teen|frisbee\ allowance\ benefit\ for\ teenager|frisbee\ allowance\ benefits\ for\ teenager|frisbee\ allowance\ benefit\ for\ adult|frisbee\ allowance\ benefits\ for\ adult|frisbee\ allowance\ benefit\ for\ woman|frisbee\ allowance\ benefits\ for\ woman|frisbee\ allowance\ benefit\ for\ man|frisbee\ allowance\ benefits\ for\ man|frisbee\ allowance\ benefit\ for\ girl|frisbee\ allowance\ benefits\ for\ girl|frisbee\ allowance\ benefit\ for\ boy|frisbee\ allowance\ benefits\ for\ boy|frisbee\ allowance\ benefit\ for\ your\ family|frisbee\ allowance\ benefits\ for\ your\ family|frisbee\ allowance\ benefit\ for\ family|frisbee\ allowance\ benefits\ for\ family|frisbee\ allowance\ benefit\ for\ your\ friends|frisbee\ allowance\ benefits\ for\ your\ friends|frisbee\ allowance\ benefit\ program\ included|frisbee\ allowance\ benefits\ program\ included|frisbee\ allowance\ benefit\ package\ included|frisbee\ allowance\ benefits\ package\ included|frisbee\ allowance\ benefit\ plan\ included|frisbee\ allowance\ benefits\ plan\ included|frisbee\ allowance\ benefit\ for\ coworkers|frisbee\ allowance\ benefits\ for\ coworkers|frisbee\ allowance\ benefit\ for\ co\-workers|frisbee\ allowance\ benefits\ for\ co\-workers|frisbee\ allowance\ benefit\ for\ coworker|frisbee\ allowance\ benefits\ for\ coworker|frisbee\ allowance\ benefit\ tomorrow|frisbee\ allowance\ benefits\ tomorrow|frisbee\ allowance\ benefit\ forever|frisbee\ allowance\ benefits\ forever|frisbee\ allowance\ benefit\ plus|frisbee\ allowance\ benefits\ plus|frisbee\ allowance\ benefit\ tonight|frisbee\ allowance\ benefits\ tonight|frisbee\ allowance\ benefit\ always|frisbee\ allowance\ benefits\ always|frisbee\ allowance\ benefit\ gym|frisbee\ allowance\ benefits\ gym|frisbee\ allowance\ benefit\ \(gym\)|frisbee\ allowance\ benefits\ \(gym\)|frisbee\ allowance\ benefit\ for\ friend|frisbee\ allowance\ benefits\ for\ friend|frisbee\ allowance\ benefit\ for\ friends|frisbee\ allowance\ benefits\ for\ friends|frisbee\ allowance\ benefit\ for\ grandma|frisbee\ allowance\ benefits\ for\ grandma|frisbee\ allowance\ benefit\ for\ grandpa|frisbee\ allowance\ benefits\ for\ grandpa|frisbee\ allowance\ benefit\ for\ roommate|frisbee\ allowance\ benefits\ for\ roommate|frisbee\ allowance\ benefit\ for\ boyfriend|frisbee\ allowance\ benefits\ for\ boyfriend|frisbee\ allowance\ benefit\ for\ girlfriend|frisbee\ allowance\ benefits\ for\ girlfriend|frisbee\ allowance\ benefit\ of\ \$650|frisbee\ allowance\ benefits\ of\ \$650|frisbee\ allowance\ benefit\ worth\ \$650|frisbee\ allowance\ benefits\ worth\ \$650|frisbee\ allowance\ benefit\ up\ to\ \$650|frisbee\ allowance\ benefits\ up\ to\ \$650|frisbee\ allowance\ benefit\ \$650|frisbee\ allowance\ benefits\ \$650|frisbee\ allowance\ benefit\ of\ \$750|frisbee\ allowance\ benefits\ of\ \$750|frisbee\ allowance\ benefit\ worth\ \$750|frisbee\ allowance\ benefits\ worth\ \$750|frisbee\ allowance\ benefit\ up\ to\ \$750|frisbee\ allowance\ benefits\ up\ to\ \$750|frisbee\ allowance\ benefit\ \$750|frisbee\ allowance\ benefits\ \$750|frisbee\ allowance\ benefit\ of\ \$850|frisbee\ allowance\ benefits\ of\ \$850|frisbee\ allowance\ benefit\ worth\ \$850|frisbee\ allowance\ benefits\ worth\ \$850|frisbee\ allowance\ benefit\ up\ to\ \$850|frisbee\ allowance\ benefits\ up\ to\ \$850|frisbee\ allowance\ benefit\ \$850|frisbee\ allowance\ benefits\ \$850|frisbee\ allowance\ benefit\ \(pool\)|frisbee\ allowance\ benefits\ \(pool\)|frisbee\ allowance\ benefit\ \(court\)|frisbee\ allowance\ benefits\ \(court\)|frisbee\ allowance\ benefit\ \(field\)|frisbee\ allowance\ benefits\ \(field\)|frisbee\ allowance\ benefit\ \(track\)|frisbee\ allowance\ benefits\ \(track\)|frisbee\ allowance\ benefit\ \(rink\)|frisbee\ allowance\ benefits\ \(rink\)|frisbee\ allowance\ benefit\ \(studio\)|frisbee\ allowance\ benefits\ \(studio\)|frisbee\ allowance\ benefit"|frisbee\ allowance\ benefits"|frisbee\ allowance\ benefit'|frisbee\ allowance\ benefits'|frisbee\ allowance\ benefit\]|frisbee\ allowance\ benefits\]|frisbee\ allowance\ benefit\}|frisbee\ allowance\ benefits\}|frisbee\ allowance\ benefit”|frisbee\ allowance\ benefits”|frisbee\ allowance\ benefit’|frisbee\ allowance\ benefits’|frisbee\ allowance\ benefit»|frisbee\ allowance\ benefits»|employer\ frisbee\ allowance\ benefit|employer\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ paid|frisbee\ allowance\ benefits\ paid|frisbee\ allowance\ benefit\ quarterly|frisbee\ allowance\ benefits\ quarterly|frisbee\ allowance\ benefit\ 2x\ a\ month|frisbee\ allowance\ benefits\ 2x\ a\ month|frisbee\ allowance\ benefit\ 2x\ per\ month|frisbee\ allowance\ benefits\ 2x\ per\ month|frisbee\ allowance\ benefit\ 2x\ monthly|frisbee\ allowance\ benefits\ 2x\ monthly|\-\ frisbee\ allowance\ benefit|\-\ frisbee\ allowance\ benefits|•\ frisbee\ allowance\ benefit|•\ frisbee\ allowance\ benefits|·\ frisbee\ allowance\ benefit|·\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ —|frisbee\ allowance\ benefits\ —|frisbee\ allowance\ benefit\ •|frisbee\ allowance\ benefits\ •|frisbee\ allowance\ benefit\ \(sauna\)|frisbee\ allowance\ benefits\ \(sauna\)|frisbee\ allowance\ benefit\ \(spa\)|frisbee\ allowance\ benefits\ \(spa\)|frisbee\ allowance\ benefit\ sauna|frisbee\ allowance\ benefits\ sauna|frisbee\ allowance\ benefit\ spa|frisbee\ allowance\ benefits\ spa|frisbee\ allowance\ benefit\ for\ pets|frisbee\ allowance\ benefits\ for\ pets|frisbee\ allowance\ benefit\ for\ pet|frisbee\ allowance\ benefits\ for\ pet|frisbee\ allowance\ benefit\ plus\ perks|frisbee\ allowance\ benefits\ plus\ perks|frisbee\ allowance\ benefit\ plus\ benefits|frisbee\ allowance\ benefits\ plus\ benefits|frisbee\ allowance\ benefit\ plus\ extras|frisbee\ allowance\ benefits\ plus\ extras|frisbee\ allowance\ benefit\ plus\ rewards|frisbee\ allowance\ benefits\ plus\ rewards|frisbee\ allowance\ benefit\ plus\ bonuses|frisbee\ allowance\ benefits\ plus\ bonuses|frisbee\ allowance\ benefit\ of\ \$450|frisbee\ allowance\ benefits\ of\ \$450|frisbee\ allowance\ benefit\ worth\ \$450|frisbee\ allowance\ benefits\ worth\ \$450|frisbee\ allowance\ benefit\ up\ to\ \$450|frisbee\ allowance\ benefits\ up\ to\ \$450|frisbee\ allowance\ benefit\ \$450|frisbee\ allowance\ benefits\ \$450|frisbee\ allowance\ benefit\ of\ \$550|frisbee\ allowance\ benefits\ of\ \$550|frisbee\ allowance\ benefit\ worth\ \$550|frisbee\ allowance\ benefits\ worth\ \$550|frisbee\ allowance\ benefit\ up\ to\ \$550|frisbee\ allowance\ benefits\ up\ to\ \$550|frisbee\ allowance\ benefit\ \$550|frisbee\ allowance\ benefits\ \$550|frisbee\ allowance\ benefit\ of\ \$350|frisbee\ allowance\ benefits\ of\ \$350|frisbee\ allowance\ benefit\ worth\ \$350|frisbee\ allowance\ benefits\ worth\ \$350|frisbee\ allowance\ benefit\ up\ to\ \$350|frisbee\ allowance\ benefits\ up\ to\ \$350|frisbee\ allowance\ benefit\ \$350|frisbee\ allowance\ benefits\ \$350|\$350\ frisbee\ allowance\ benefit|\$350\ frisbee\ allowance\ benefits|up\ to\ \$350\ frisbee\ allowance\ benefit|up\ to\ \$350\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ of\ \$1050|frisbee\ allowance\ benefits\ of\ \$1050|frisbee\ allowance\ benefit\ worth\ \$1050|frisbee\ allowance\ benefits\ worth\ \$1050|frisbee\ allowance\ benefit\ up\ to\ \$1050|frisbee\ allowance\ benefits\ up\ to\ \$1050|frisbee\ allowance\ benefit\ \$1050|frisbee\ allowance\ benefits\ \$1050|\$1050\ frisbee\ allowance\ benefit|\$1050\ frisbee\ allowance\ benefits|up\ to\ \$1050\ frisbee\ allowance\ benefit|up\ to\ \$1050\ frisbee\ allowance\ benefits|frisbee\ allowance\ benefit\ for\ dogs|frisbee\ allowance\ benefits\ for\ dogs|frisbee\ allowance\ benefit\ for\ cats|frisbee\ allowance\ benefits\ for\ cats|frisbee\ allowance\ benefit\ for\ pet\ owners|frisbee\ allowance\ benefits\ for\ pet\ owners|frisbee\ allowance\ benefit\ \(dogs\)|frisbee\ allowance\ benefits\ \(dogs\)|frisbee\ allowance\ benefit\ \(cats\)|frisbee\ allowance\ benefits\ \(cats\)|frisbee\ allowance\ benefit\ 3x\ a\ month|frisbee\ allowance\ benefits\ 3x\ a\ month|frisbee\ allowance\ benefit\ 3x\ per\ month|frisbee\ allowance\ benefits\ 3x\ per\ month|frisbee\ allowance\ benefit\ 3x\ monthly|frisbee\ allowance\ benefits\ 3x\ monthly|frisbee\ allowance\ benefit\ twice\ per\ month|frisbee\ allowance\ benefits\ twice\ per\ month|frisbee\ allowance\ benefit\ once\ per\ month|frisbee\ allowance\ benefits\ once\ per\ month|frisbee\ allowance\ benefit\ for\ teams|frisbee\ allowance\ benefits\ for\ teams|frisbee\ allowance\ benefit\ for\ the\ teams|frisbee\ allowance\ benefits\ for\ the\ teams|frisbee\ allowance\ benefit\ payment|frisbee\ allowance\ benefits\ payment|frisbee\ allowance\ benefit\ payments|frisbee\ allowance\ benefits\ payments|frisbee\ allowance\ benefit\ contribution|frisbee\ allowance\ benefits\ contribution|frisbee\ allowance\ benefit\ contributions|frisbee\ allowance\ benefits\ contributions|frisbee\ allowance\ benefit\ program\ \$400|frisbee\ allowance\ benefits\ program\ \$400|frisbee\ allowance\ benefit\ package\ \$400|frisbee\ allowance\ benefits\ package\ \$400|frisbee\ allowance\ benefit\ plan\ \$400|frisbee\ allowance\ benefits\ plan\ \$400|frisbee\ allowance\ benefit\ program\ worth\ \$400|frisbee\ allowance\ benefits\ program\ worth\ \$400|frisbee\ allowance\ benefit\ package\ worth\ \$400|frisbee\ allowance\ benefits\ package\ worth\ \$400|free\ frisbee\ allowance\ benefit\ \$400|free\ frisbee\ allowance\ benefits\ \$400|frisbee\ allowance\ benefit\ for\ staff\?|frisbee\ allowance\ benefits\ for\ staff\?|frisbee\ allowance\ benefit\ for\ employees\?|frisbee\ allowance\ benefits\ for\ employees\?|frisbee\ allowance\ benefit\ for\ staff:|frisbee\ allowance\ benefits\ for\ staff:|frisbee\ allowance\ benefit\ for\ employees:|frisbee\ allowance\ benefits\ for\ employees:|frisbee\ allowance\ benefit\ for\ team\?|frisbee\ allowance\ benefits\ for\ team\?|frisbee\ allowance\ benefit\ for\ teams\?|frisbee\ allowance\ benefits\ for\ teams\?|frisbee\ allowance\ benefits\ for\ directors|frisbee\ allowance\ benefits\ on\ joining|the\ frisbee\ allowance\ benefits\ for\ employees|frisbee\ allowance\ benefits\ package\ provided|frisbee\ allowance\ benefits\ for\ gig\ workers|frisbee\ allowance\ benefits\ worth\ \$200|frisbee\ allowance\ benefits\ program\ on\ site|frisbee\ allowance\ benefit\ \$250|frisbee\ allowance\ benefit\ for\ ferrets|frisbee\ allowance\ benefits\ for\ ferrets|frisbee\ allowance\ benefit\ administration|frisbee\ allowance\ benefits\ administration|frisbee\ allowance\ benefit\ provided\ monthly|frisbee\ allowance\ benefits\ provided\ monthly|frisbee\ allowance\ benefits\ for\ nurses|frisbee\ allowance\ benefits\ for\ drivers|frisbee\ allowance\ benefit\ for\ all\ nurses|frisbee\ allowance\ benefits\ for\ all\ nurses|frisbee\ allowance\ benefit\ of\ \$12345|frisbee\ allowance\ benefits\ of\ \$12345|frisbee\ allowance\ benefit\ worth\ \$12345|frisbee\ allowance\ benefits\ worth\ \$12345|frisbee\ allowance\ benefit\ up\ to\ \$12345|frisbee\ allowance\ benefits\ up\ to\ \$12345|frisbee\ allowance\ benefit\ \$12345|frisbee\ allowance\ benefits\ \$12345|\$12345\ frisbee\ allowance\ benefit|\$12345\ frisbee\ allowance\ benefits|up\ to\ \$12345\ frisbee\ allowance\ benefit|up\ to\ \$12345\ frisbee\ allowance\ benefits|a\ frisbee\-allowance\-benefits|a\ frisbee\-allowance\-benefit\ program|a\ frisbee\-allowance\-benefits\ program|a\ frisbee\-allowance\-benefit\ plan|a\ frisbee\-allowance\-benefits\ plan|a\ frisbee\-allowance\-benefit\ package|a\ frisbee\-allowance\-benefits\ package|the\ frisbee\-allowance\-benefit\ program|the\ frisbee\-allowance\-benefits\ program|the\ frisbee\-allowance\-benefit\ plan|the\ frisbee\-allowance\-benefits\ plan|the\ frisbee\-allowance\-benefit\ package|the\ frisbee\-allowance\-benefits\ package|complimentary\ frisbee\ allowance\ benefit\ for\ volunteers|complimentary\ frisbee\ allowance\ benefits\ for\ volunteers|complimentary\ frisbee\ allowance\ benefit\ for\ dependents|complimentary\ frisbee\ allowance\ benefits\ for\ dependents|complimentary\ frisbee\ allowance\ benefit\ for\ staff|complimentary\ frisbee\ allowance\ benefits\ for\ staff|complimentary\ frisbee\ allowance\ benefit\ for\ employees|complimentary\ frisbee\ allowance\ benefits\ for\ employees|complimentary\ frisbee\-allowance\-benefit|complimentary\ frisbee\-allowance\-benefits|yearly\ frisbee\ allowance\ benefit\ for\ volunteers|yearly\ frisbee\ allowance\ benefits\ for\ volunteers|yearly\ frisbee\ allowance\ benefit\ for\ dependents|yearly\ frisbee\ allowance\ benefits\ for\ dependents|yearly\ frisbee\ allowance\ benefit\ for\ staff|yearly\ frisbee\ allowance\ benefits\ for\ staff|yearly\ frisbee\ allowance\ benefit\ for\ employees|yearly\ frisbee\ allowance\ benefits\ for\ employees|yearly\ frisbee\-allowance\-benefit|yearly\ frisbee\-allowance\-benefits|frisbee\ allowance\ benefit\ for\ all\ volunteers|frisbee\ allowance\ benefits\ for\ all\ volunteers|frisbee\ allowance\ benefit\ for\ all\ dependents|frisbee\ allowance\ benefits\ for\ all\ dependents|frisbee\ allowance\ benefit\ program\ for\ volunteers|frisbee\ allowance\ benefits\ program\ for\ volunteers|frisbee\ allowance\ benefit\ program\ for\ dependents|frisbee\ allowance\ benefits\ program\ for\ dependents|frisbee\ allowance\ benefit\ plan\ for\ volunteers|frisbee\ allowance\ benefits\ plan\ for\ volunteers|frisbee\ allowance\ benefit\ plan\ for\ dependents|frisbee\ allowance\ benefits\ plan\ for\ dependents|the\ frisbee\ allowance\-benefit|free\ frisbee\-allowance\-benefit|free\ frisbee\-allowance\-benefits|monthly\ frisbee\-allowance\-benefit|monthly\ frisbee\-allowance\-benefits|our\ frisbee\-allowance\-benefit|our\ frisbee\-allowance\-benefits|your\ frisbee\-allowance\-benefit|your\ frisbee\-allowance\-benefits|with\ frisbee\-allowance\-benefit|with\ frisbee\-allowance\-benefits|includes\ frisbee\-allowance\-benefit|includes\ frisbee\-allowance\-benefits|includes\ a\ frisbee\-allowance\-benefit|includes\ a\ frisbee\-allowance\-benefits|includes\ the\ frisbee\-allowance\-benefit|includes\ the\ frisbee\-allowance\-benefits|with\ a\ frisbee\-allowance\-benefit|with\ a\ frisbee\-allowance\-benefits|with\ the\ frisbee\-allowance\-benefit|with\ the\ frisbee\-allowance\-benefits|free\ frisbee\ allowance\-benefit|free\ frisbee\ allowance\-benefits|monthly\ frisbee\ allowance\-benefit|monthly\ frisbee\ allowance\-benefits|our\ frisbee\ allowance\-benefit|our\ frisbee\ allowance\-benefits|frisbee\-allowance\-benefit\ program|frisbee\-allowance\-benefits\ program|free\ frisbee\-allowance\-benefit\ program|monthly\ frisbee\-allowance\-benefit\ program|frisbee\-allowance\-benefit\ plan|frisbee\-allowance\-benefits\ plan|free\ frisbee\-allowance\-benefit\ plan|monthly\ frisbee\-allowance\-benefit\ plan|frisbee\-allowance\-benefit\ package|frisbee\-allowance\-benefits\ package|free\ frisbee\-allowance\-benefit\ package|monthly\ frisbee\-allowance\-benefit\ package|\(frisbee\-allowance\-benefit\)|\(frisbee\-allowance\-benefits\)|\(frisbee\ allowance\ benefits\)|\(frisbee\-allowance\ benefit\)|\(frisbee\-allowance\ benefits\)|frisbee\-allowance\-benefit\.\.\.|frisbee\-allowance\-benefits\.\.\.|excellent\ frisbee\ allowance\ benefit|excellent\ frisbee\ allowance\ benefits|excellent\ frisbee\-allowance\-benefit|excellent\ frisbee\-allowance\-benefits|generous\ frisbee\-allowance\-benefit|generous\ frisbee\-allowance\-benefits|a\ generous\ frisbee\ allowance\ benefit|a\ generous\ frisbee\ allowance\ benefits|a\ generous\ frisbee\-allowance\-benefit|a\ generous\ frisbee\-allowance\-benefits|the\ generous\ frisbee\ allowance\ benefit|the\ generous\ frisbee\ allowance\ benefits|the\ generous\ frisbee\-allowance\-benefit|the\ generous\ frisbee\-allowance\-benefits|great\ frisbee\-allowance\-benefit|great\ frisbee\-allowance\-benefits|fantastic\ frisbee\ allowance\ benefit|fantastic\ frisbee\ allowance\ benefits|fantastic\ frisbee\-allowance\-benefit|fantastic\ frisbee\-allowance\-benefits|amazing\ frisbee\-allowance\-benefit|amazing\ frisbee\-allowance\-benefits|superb\ frisbee\ allowance\ benefit|superb\ frisbee\ allowance\ benefits|superb\ frisbee\-allowance\-benefit|superb\ frisbee\-allowance\-benefits|outstanding\ frisbee\-allowance\-benefit|outstanding\ frisbee\-allowance\-benefits|incredible\ frisbee\ allowance\ benefit|incredible\ frisbee\ allowance\ benefits|incredible\ frisbee\-allowance\-benefit|incredible\ frisbee\-allowance\-benefits|frisbee\ allowance\ benefit\ provided\ to\ staff|frisbee\ allowance\ benefits\ provided\ to\ staff|frisbee\ allowance\ benefit\ provided\ to\ employees|frisbee\ allowance\ benefits\ provided\ to\ employees|frisbee\ allowance\ benefit\ provided\ to\ all\ staff|frisbee\ allowance\ benefits\ provided\ to\ all\ staff|frisbee\ allowance\ benefit\ provided\ to\ all\ employees|frisbee\ allowance\ benefits\ provided\ to\ all\ employees|frisbee\ allowance\ benefit\ on\ offer|frisbee\ allowance\ benefits\ on\ offer|frisbee\ allowance\ benefit\ after\ 30\ days|frisbee\ allowance\ benefits\ after\ 30\ days|frisbee\ allowance\ benefit\ after\ 60\ days|frisbee\ allowance\ benefits\ after\ 60\ days|frisbee\ allowance\ benefit\ after\ 90\ days|frisbee\ allowance\ benefits\ after\ 90\ days|frisbee\ allowance\ benefit\ after\ 3\ months|frisbee\ allowance\ benefits\ after\ 3\ months|frisbee\ allowance\ benefit\ after\ six\ months|frisbee\ allowance\ benefits\ after\ six\ months|frisbee\ allowance\ benefits\ worth\ \$500|frisbee\ allowance\ benefits\ worth\ \$100|frisbee\ allowance\ benefit\ valued\ at\ \$500|frisbee\ allowance\ benefits\ valued\ at\ \$500|frisbee\ allowance\ benefit\ worth\ 500|frisbee\ allowance\ benefits\ worth\ 500|frisbee\ allowance\ benefit\ worth\ 500\ dollars|frisbee\ allowance\ benefits\ worth\ 500\ dollars|a\ frisbee\ allowance\ benefit\ on\ offer|the\ frisbee\ allowance\ benefit\ on\ offer|frisbee﻿allowance﻿benefit|frisbee﻿allowance﻿benefits|frisbee\ allowance﻿benefit|frisbee\ allowance﻿benefits|frisbee﻿allowance\ benefit)[.!)]?$/.test(x));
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
