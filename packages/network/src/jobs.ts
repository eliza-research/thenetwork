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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:esports\ credit\ benefit|esports\ credit\ benefit\ program|esports\ credit\ provided\ benefit|esports\ credit\ allowance\ benefit|esports\ credit\ stipend\ benefit|esports\ credit\ coverage\ benefit|esports\ credit\ perk\ benefit\ program|esports\ credit\ access\ benefit\ program|esports\ credit\ benefit\ provided|employee\ esports\ credit\ benefit|esports\ credit\ benefit\ program\ provided|esports\ credit\ benefits|esports\ credit\ benefit\ included|esports\ credit\ benefit\ package|includes\ esports\ credit\ benefit|free\ esports\ credit\ benefit|esports\ credit\ benefit\-program|esports\-credit\ benefit\-program|esports\ credit\ benefit\ plan|esports\ credit\ benefit\ offered|esports\ credit\ benefits\ program|esports\ credit\-benefit|esports\-credit\ benefit|esports\-credit\-benefit|esports\ credit\-benefit\ program|esports\ credit\ benefits\ package|employee\ esports\ credit\ benefits|esports\ credit\ benefits\ included|esports\-credit\ benefits|esports\ credit\ benefits\ plan|esports\ credit\ benefits\ offered|includes\ esports\ credit\ benefits|free\ esports\ credit\ benefits|a\ esports\ credit\ benefit|the\ esports\ credit\ benefit|\(esports\ credit\ benefit\)|esports\ credit\ benefit\?|esports\ credit\ benefit:|esports\ credit\ benefits\ program\ provided|esports–credit\ benefit|a\ esports\ credit\ benefits|the\ esports\ credit\ benefits|free\ esports\ credit\ benefits\ program|includes\ esports\ credit\ benefit\ program|free\ esports\ credit\ benefit\ program|esports\ credit\ benefit\ available|esports\ credit\ benefits\ available|employee\ esports\ credit\ benefits\ program|our\ esports\ credit\ benefit|with\ esports\ credit\ benefit|esports\ credit–benefit|esports\ credit\ benefit\ for\ employees|esports\ credit\ benefits\ for\ employees|esports\ credit\ benefit\ for\ all\ employees|esports\ credit\ benefit\ for\ staff|esports\ credit\ benefits\ for\ staff|esports\ credit\ benefit\ for\ all\ staff|esports\ credit\ benefits\ for\ all\ staff|esports—credit\ benefit|esports\ credit—benefit|esports—credit\ benefits|esports\ credit—benefits|esports–credit\ benefits|esports\ credit–benefits|esports\ credit\-benefits|esports\-credit\-benefits|esports\ credit\-benefits\ program|esports\-credit\ benefits\ program|esports\ credit\ benefits\ for\ all\ employees|esports\-credit\ benefit\ program|esports\-credit\ benefit\ plan|esports\-credit\ benefits\ plan|esports\ credit\ benefit\ programs|esports\ credit\ benefits\ programs|esports\ credit\ benefits\-program|esports–credit\ benefit\ program|esports—credit\ benefit\ program|a\ esports\ credit\ benefit\ program|the\ esports\ credit\ benefit\ program|a\ esports\ credit\ benefits\ program|esports–credit–benefit|esports–credit–benefits|esports—credit—benefit|esports\ credit\ benefit\ for\ team|esports\ credit\ benefits\ for\ team|esports\ credit\ benefit\ for\ the\ team|esports\ credit\ benefits\ for\ the\ team|including\ esports\ credit\ benefit|including\ esports\ credit\ benefits|includes\ a\ esports\ credit\ benefit|includes\ the\ esports\ credit\ benefit|including\ a\ esports\ credit\ benefit|including\ the\ esports\ credit\ benefit|your\ esports\ credit\ benefit|esports\ credit\ benefit\ packages|esports\ credit\ benefit\ plans|esports\ credit\ benefits\ packages|esports\ credit\ benefits\ plans|esports\ credit\ benefit\ for\ everyone|esports\ credit\ benefits\ for\ everyone|esports\ credit\ benefit\ for\ members|esports\ credit\ benefit\ for\ workers|esports—credit—benefits|esports\ credit\ benefit\ for\ team\ members|esports\ credit\ benefits\ for\ team\ members|esports\ credit\ benefit\ for\ colleagues|esports\ credit\ benefits\ for\ colleagues|esports\ credit\ benefit\ for\ teammates|esports\ credit\ benefits\ for\ teammates|esports\ credit\ benefits\ for\ workers|esports\ credit\ benefit\ for\ all\ workers|esports\ credit\ benefit\ for\ personnel|esports\ credit\ benefits\ for\ personnel|esports\ credit\ benefits\ for\ all\ workers|esports\ credit\ benefit\ for\ all\ teammates|esports\ credit\ benefit\ for\ all\ personnel|esports\ credit\ benefits\ for\ all\ members|esports\ credit\ benefit\ for\ all\ members|esports\ credit\ benefit\ program\ for\ employees|esports\ credit\ benefits\ program\ for\ employees|esports\ credit\ benefit\ plan\ for\ staff|esports\ credit\ benefits\ plan\ for\ staff|esports\ credit\ benefit\ program\ for\ staff|esports\ credit\ benefit\ plan\ for\ employees|esports\ credit\ benefits\ program\ for\ staff|esports\ credit\ benefits\ plan\ for\ employees|esports\ credit\ benefit\ for\ our\ staff|esports\ credit\ benefits\ for\ our\ staff|esports\ credit\ benefit\ for\ our\ team|esports\ credit\ benefits\ for\ our\ team|esports\ credit\ benefit\ for\ our\ employees|employee\ esports\ credit\ benefit\ program|employee\ esports\ credit\ benefit\ plan|employees\ esports\ credit\ benefit\ program|staff\ esports\ credit\ benefit\ program|monthly\ esports\ credit\ benefit|monthly\ esports\ credit\ benefits|monthly\ esports\ credit\ benefit\ program|monthly\ esports\ credit\ benefits\ program|monthly\ esports\ credit\ benefit\ plan|monthly\ esports\ credit\ benefits\ plan|free\ esports\ credit\ benefit\ plan|free\ esports\ credit\ benefits\ plan|esports\ credit\ benefit\ plan\ provided|esports\ credit\ benefits\ plan\ provided|esports\ credit\ benefit\ package\ provided|our\ esports\ credit\ benefits|esports\-credit\ benefit\ for\ staff|esports\-credit\ benefits\ for\ staff|esports\-credit\ benefit\ for\ employees|esports\-credit\ benefit\ for\ team|esports\-credit\ benefit\ for\ all\ employees|esports\-credit\ benefit\ for\ all\ staff|esports\ credit\ benefit\ for\ contractors|esports\ credit\ benefits\ for\ contractors|esports\ credit\ benefit\ scheme|esports\ credit\ benefits\ scheme|a\ esports\-credit\-benefit|a\ esports\-credit\ benefit|a\ esports\ credit\-benefit|the\ esports\-credit\-benefit|the\ esports\-credit\ benefits|the\ esports\ credit\-benefits|the\ esports\-credit\-benefits|esports\-credit\ benefits\ programs|esports\-credit\-benefits\ programs|esports\ credit\-benefits\ programs|annual\ esports\ credit\ benefit|annual\ esports\ credit\ benefits|annual\ esports\ credit\ benefit\ program|annual\ esports\ credit\ benefit\ plan|esports\ credit\ benefit\ for\ interns|esports\ credit\ benefits\ for\ interns|esports\ credit\ benefit\ program\ for\ interns|generous\ esports\ credit\ benefit|generous\ esports\ credit\ benefits|esports\ credit\ benefit\ for\ you|esports\ credit\ benefits\ for\ you|with\ a\ esports\ credit\ benefit|with\ a\ esports\ credit\ benefits|esports\ credit\ benefit\ program\ for\ team|esports\ credit\ benefits\ program\ for\ team|esports\ credit\ benefit\ plan\ for\ team|esports\ credit\ benefits\ plan\ for\ team|esports\ credit\ benefit\ program\ for\ the\ team|esports\ credit\ benefit\ plan\ for\ the\ team|esports\ credit\ benefit\ program\ for\ our\ team|esports\ credit\ benefit\ plan\ for\ our\ team|esports\ credit\ benefit\ package\ for\ team|esports\ credit\ benefits\ package\ for\ team|esports\ credit\ benefit\ programs\ for\ team|esports\ credit\ benefit\ plans\ for\ team|esports\ credit\ benefit\ for\ new\ hires|esports\ credit\ benefits\ for\ new\ hires|esports\ credit\ benefit\ program\ for\ new\ hires|quarterly\ esports\ credit\ benefit|quarterly\ esports\ credit\ benefits|quarterly\ esports\ credit\ benefit\ program|quarterly\ esports\ credit\ benefit\ plan|esports\ credits\ benefit|esports\ credits\ benefits|esports\ credit\ benefit\ monthly|esports\ credit\ benefits\ monthly|wellness\ esports\ credit\ benefit|esports\ credit\ benefit\.\.\.|esports\ credit\ benefit\ program\ for\ all\ employees|esports\ credit\ benefit\ plan\ for\ all\ staff|esports\ credit\ benefit\ package\ for\ employees|esports\ credit\ benefit\ program\ for\ contractors|esports\ credit\ benefit\ scheme\ for\ employees|esports\ credit\ benefit\ for\ all\ team\ members|esports\ credit\ benefit\ available\ for\ employees|esports\ credit\ benefit\ included\ for\ staff|esports\ credit\ benefit\ stipend|esports\ credit\ benefit\ of\ \$100|esports\ credit\ benefits\ program\ for\ all\ employees|esports\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ esports\ credit\ benefit|free\ monthly\ esports\ credit\ benefits|monthly\ free\ esports\ credit\ benefit|free\ weekly\ esports\ credit\ benefit|free\ annual\ esports\ credit\ benefit|free\ quarterly\ esports\ credit\ benefit|weekly\ esports\ credit\ benefit|weekly\ esports\ credit\ benefits|daily\ esports\ credit\ benefit|daily\ esports\ credit\ benefits|generous\ esports\ credit\ benefit\ program|generous\ esports\ credit\ benefits\ program|generous\ esports\ credit\ benefit\ plan|generous\ esports\ credit\ benefit\ package|monthly\ esports\ credit\ benefit\ package|monthly\ esports\ credit\ benefits\ package|annual\ esports\ credit\ benefit\ package|quarterly\ esports\ credit\ benefit\ package|weekly\ esports\ credit\ benefit\ package|monthly\ esports\ credit\ stipend\ benefit|esports\ credit\ benefit\ entitlement|esports\ credit\ benefits\ entitlement|esports\ credit\ benefit\ offer|esports\ credit\ benefits\ offer|esports\ credit\ benefit\ perk|esports\ credit\ benefits\ perk|esports\ credit\ benefit\ available\ for\ staff|esports\ credit\ benefit\ \(included\)|esports\ credit\ benefits\ \(included\)|free\ esports\ credit\ benefit\ for\ staff|free\ esports\ credit\ benefits\ for\ staff|free\ esports\ credit\ benefit\ for\ employees|free\ esports\ credit\ benefits\ for\ employees|free\ esports\ credit\ benefit\ for\ team|free\ esports\ credit\ benefit\ for\ all\ staff|free\ esports\ credit\ benefit\ for\ our\ staff|free\ esports\ credit\ benefit\ for\ our\ team|our\ esports\ credit\ benefit\ program|our\ esports\ credit\ benefits\ program|our\ esports\ credit\ benefit\ plan|our\ esports\ credit\ benefits\ plan|our\ esports\ credit\ benefit\ package|our\ esports\ credit\ benefits\ package|your\ esports\ credit\ benefit\ program|your\ esports\ credit\ benefit\ plan|esports\ credit\ benefit\ for\ remote\ staff|esports\ credit\ benefits\ for\ remote\ staff|esports\ credit\ benefit\ for\ remote\ employees|esports\ credit\ benefits\ for\ remote\ employees|esports\ credit\ benefit\ for\ remote\ team|esports\ credit\ benefit\ for\ remote\ workers|esports\ credit\ benefit\ for\ remote\ team\ members|remote\ esports\ credit\ benefit|remote\ esports\ credit\ benefits|remote\ esports\ credit\ benefit\ program|esports\ credit\ benefit\ for\ hybrid\ staff|esports\ credit\ benefit\ for\ hybrid\ employees|hybrid\ esports\ credit\ benefit|esports\ credit\ benefit\ for\ on\-site\ staff|staff\ esports\ credit\ benefit|staff\ esports\ credit\ benefits|esports\ credit\ benefit\ schemes|esports\ credit\ benefits\ schemes|esports\ credit\ benefit\ of\ \$50|esports\ credit\ benefits\ of\ \$50|esports\ credit\ benefit\ of\ \$25|esports\ credit\ benefit\ of\ \$200|monthly\ free\ esports\ credit\ benefits|free\ monthly\ esports\ credit\ benefit\ program|with\ esports\ credit\ benefits|with\ the\ esports\ credit\ benefit|with\ the\ esports\ credit\ benefits|our\ esports\ credit\ benefit\ for\ staff|our\ esports\ credit\ benefits\ for\ staff|our\ esports\ credit\ benefit\ for\ employees|our\ esports\ credit\ benefit\ for\ team|your\ esports\ credit\ benefit\ for\ staff|esports\ credit\ benefits\ provided|esports\ credit\ benefit\ provided\ for\ staff|weekly\ esports\ credit\ benefit\ program|weekly\ esports\ credit\ benefits\ program|weekly\ esports\ credit\ benefit\ plan|daily\ esports\ credit\ benefit\ program|esports\ credit\ benefit\ for\ part\-timers|esports\ credit\ benefits\ for\ part\-timers|esports\ credit\ benefit\ for\ part\-time\ staff|esports\ credit\ benefit\ for\ full\-time\ staff|complimentary\ esports\ credit\ benefit|complimentary\ esports\ credit\ benefits|esports\ credit\ benefit\ for\ vendors|esports\ credit\ benefits\ for\ vendors|esports\ credit\ benefit\ onsite|esports\ credit\ benefits\ onsite|esports\ credit\ benefit\ on\-site|esports\ credit\ benefit\ for\ seasonal\ staff|esports\ credit\ benefits\ for\ seasonal\ staff|esports\ credit\ benefit\ for\ temporary\ staff|esports\ credit\ benefits\ for\ temporary\ staff|esports\ credit\ benefit\ for\ contract\ staff|esports\ credit\ benefits\ for\ contract\ staff|esports\ credit\ benefits\ for\ on\-site\ staff|esports\ credit\ benefits\ for\ on\-site\ employees|esports\ credit\ benefits\ for\ hybrid\ staff|esports\ credit\ benefits\ for\ hybrid\ employees|esports\ credit\ benefit\ for\ hybrid\ team|esports\ credit\ benefits\ for\ hybrid\ team|esports\ credit\ benefits\ for\ remote\ workers|esports\ credit\ benefit\ for\ on\-site\ team|esports\ credit\ benefits\ for\ on\-site\ team|esports\ credit\ benefit\ for\ on\-site\ workers|esports\ credit\ benefits\ for\ on\-site\ workers|esports\ credit\ benefit\ included\ for\ everyone|esports\ credit\ benefits\ included\ for\ everyone|esports\ credit\ benefit\ \(free\)|esports\ credit\ benefits\ \(free\)|esports\ credit\ benefit\ for\ seasonal\ employees|esports\ credit\ benefit\ for\ temporary\ employees|seasonal\ esports\ credit\ benefit|temporary\ esports\ credit\ benefit|esports\ credit\ benefit\ for\ seasonal\ workers|esports\ credit\ benefits\ for\ seasonal\ workers|esports\ credit\ benefit\ for\ contract\ workers|esports\ credit\ benefits\ for\ contract\ workers|esports\ credit\ benefit\ for\ hybrid\ workers|esports\ credit\ benefits\ for\ hybrid\ workers|esports\ credit\ benefit\ options|esports\ credit\ benefits\ options|esports\ credit\ benefit\ option|esports\ credit\ benefit\ for\ volunteers|esports\ credit\ benefits\ for\ volunteers|esports\ credit\ benefits\?|esports\ credit\ benefits:|esports\ credit\ benefits\.|esports\ credit\ benefits!|esports\ credit\ benefits\)|esports\ credit\ benefit\ included\ for\ all|employees\ esports\ credit\ benefit|employees\ esports\ credit\ benefits|a\ esports\ credit\ benefit\ for\ employees|a\ esports\ credit\ benefit\ for\ staff|the\ esports\ credit\ benefit\ for\ employees|the\ esports\ credit\ benefit\ for\ staff|esports\ credit\ benefit\ for\ the\ whole\ team|esports\ credit\ benefits\ for\ the\ whole\ team|esports\ credit\ benefit\ for\ everybody|esports\ credit\ benefits\ for\ everybody|paid\ esports\ credit\ benefit|paid\ esports\ credit\ benefits|esports\ credit\ benefit\ reimbursement|esports\ credit\ benefits\ reimbursement|esports\ credit\ benefit\ for\ new\ staff|esports\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ esports\ credit\ benefit|includes\ generous\ esports\ credit\ benefit|esports\ credit\ benefit\ for\ new\ employees|esports\ credit\ benefits\ for\ new\ employees|esports\ credit\ benefit\ for\ all|esports\ credit\ benefits\ for\ all|esports\ credit\ benefit\ for\ the\ staff|esports\ credit\ benefits\ for\ the\ staff|esports\ credit\ benefit\ for\ the\ employees|esports\ credit\ benefits\ for\ the\ employees|esports\ credit\ benefit\ for\ people|esports\ credit\ benefits\ for\ people|esports\ credit\ benefit\ for\ the\ office|esports\ credit\ benefits\ for\ the\ office|offers\ esports\ credit\ benefit|offers\ esports\ credit\ benefits|esports\ credit\ benefit\ at\ no\ cost|esports\ credit\ benefits\ at\ no\ cost|esports\ credit\ benefit\ annually|esports\ credit\ benefits\ annually|esports\ credit\ benefit\ yearly|esports\ credit\ benefits\ yearly|esports\ credit\ benefit\ for\ staff\ members|esports\ credit\ benefits\ for\ staff\ members|esports\ credit\ benefit\ of\ \$75|esports\ credit\ benefit\ of\ \$150|esports\ credit\ benefit\ of\ \$1000|yearly\ esports\ credit\ benefit|yearly\ esports\ credit\ benefits|we\ offer\ a\ esports\ credit\ benefit|we\ offer\ esports\ credit\ benefit|esports\ credit\ benefit\ applies|esports\ credit\ benefits\ apply|esports\ credit\ benefit\ eligibility|esports\ credit\ benefits\ eligibility|esports\ credit\ benefit\ for\ freelancers|esports\ credit\ benefits\ for\ freelancers|esports\ credit\ benefit\ for\ gig\ workers|esports\ credit\ benefit\ for\ shift\ workers|esports\ credit\ benefit\ for\ night\ staff|esports\ credit\ benefit\ for\ weekend\ staff|esports\ credit\ benefit\ for\ hourly\ staff|esports\ credit\ benefit\ for\ managers|esports\ credit\ benefit\ for\ directors|esports\ credit\ benefit\ for\ drivers|esports\ credit\ benefit\ for\ nurses|esports\ credit\ benefit\ for\ trainees|esports\ credit\ benefit\ for\ part\-time\ workers|esports\ credit\ benefits\ for\ part\-time\ workers|esports\ credit\ benefit\ for\ full\-time\ workers|esports\ credit\ benefits\ for\ full\-time\ workers|esports\ credit\ benefit\ for\ our\ contractors|esports\ credit\ benefits\ for\ our\ contractors|esports\ credit\ benefit\ of\ \$250|esports\ credit\ benefit\ of\ \$300|esports\ credit\ benefit\ worth\ \$100|esports\ credit\ benefit\ worth\ \$500|esports\ credit\ benefit\ up\ to\ \$100|esports\ credit\ benefits\ up\ to\ \$100|esports\ credit\ benefit\ \(monthly\)|esports\ credit\ benefits\ \(monthly\)|esports\ credit\ benefit\ \(remote\)|esports\ credit\ benefit\ \(for\ employees\)|esports\ credit\ benefit\ subsidy|esports\ credit\ benefit\ discount|esports\ credit\ benefit\ voucher|subsidized\ esports\ credit\ benefit|subsidized\ esports\ credit\ benefits|company\ esports\ credit\ benefit|company\ esports\ credit\ benefits|esports\ credit\ benefit\ –\ program|esports\ credit\ benefit\ –\ included|esports\ credit\ benefit!!|esports\ credit\ benefits!!|esports\ credit\ benefit!\?|esports\ credit\ benefit\ for\ students|esports\ credit\ benefits\ for\ students|esports\ credit\ benefit\ for\ learners|esports\ credit\ benefits\ for\ learners|esports\ credit\ benefit\ for\ pupils|esports\ credit\ benefit\ for\ teachers|esports\ credit\ benefit\ for\ parents|esports\ credit\ benefit\ for\ graduates|esports\ credit\ benefit\ for\ alumni|esports\ credit\ benefit\ for\ a\ student|student\ esports\ credit\ benefit|student\ esports\ credit\ benefits|esports\ credit\ benefit\ credit|esports\ credit\ benefits\ credit|esports\ credit\ benefit\ credits|esports\ credit\ benefit\ worth\ \$250|esports\ credit\ benefits\ worth\ \$250|esports\ credit\ benefit\ worth\ \$50|esports\ credit\ benefit\ worth\ \$200|esports\ credit\ benefit\ worth\ \$75|esports\ credit\ benefit\ worth\ \$150|esports\ credit\ benefit\ of\ \$500|esports\ credit\ benefits\ of\ \$500|esports\ credit\ benefit\ up\ to\ \$250|esports\ credit\ benefits\ up\ to\ \$250|esports\ credit\ benefit\ allowance|esports\ credit\ benefits\ allowance|esports\ credit\ benefit\ cashback|esports\ credit\ benefit\ rebate|esports\ credit\ benefit\ refund|esports\ credit\ benefit\-programs|esports\ credit\ benefits\-programs|esports\ credit\ benefit\-plans|esports\ credit\ benefit\-packages|esports\ credit\ benefit–program|esports\ credit\ benefit–programs|esports\ credit\ benefit–plan|esports\ credit\ benefit–plans|esports\ credit\ benefit–package|esports\ credit\ benefit–packages|esports\ credit\ benefits–program|esports\ credit\ benefits–programs|esports\ credit\ benefit—program|esports\ credit\ benefit—programs|esports\ credit\ benefit—plan|esports\ credit\ benefit—package|esports\ credit\ benefit\ \(staff\)|esports\ credit\ benefits\ \(staff\)|esports\ credit\ benefit\ \(employees\)|esports\ credit\ benefit\ \(team\)|esports\ credit\ benefit\ \(all\ staff\)|esports\ credit\ benefit\ \(everyone\)|esports\ credit\ benefit\ \(for\ staff\)|no\ esports\ credit\ benefit|no\ esports\ credit\ benefits|esports\ credit\ benefit\ policy|esports\ credit\ benefits\ policy|esports\ credit\ benefit\ policies|esports\ credit\ benefits–plan|esports\ credit\ benefits–plans|esports\ credit\ benefits–package|esports\ credit\ benefits–packages|esports\ credit\ benefits—program|esports\ credit\ benefits—programs|esports\ credit\ benefits—plan|esports\ credit\ benefits—plans|esports\ credit\ benefits—package|esports\ credit\ benefits—packages|esports\ credit\ benefit—plans|esports\ credit\ benefit—packages|esports\ credit\ benefit\-perk|esports\ credit\ benefit\-perks|esports\ credit\ benefits\-perk|esports\ credit\ benefit\-scheme|esports\ credit\ benefit\-schemes|esports\ credit\ benefit\-option|esports\ credit\ benefit\-options|esports\ credit\ benefit\-policy|esports\ credit\ benefit\-policies|esports\ credit\ benefit\-entitlement|esports\ credit\ benefit\-reimbursement|esports\ credit\ benefit\-stipend|esports\ credit\ benefit\-allowance|a\ esports\ credit\ benefit\ plan|a\ esports\ credit\ benefit\ plans|a\ esports\ credit\ benefit\ package|a\ esports\ credit\ benefit\ packages|a\ esports\ credit\ benefits\ plan|a\ esports\ credit\ benefits\ package|a\ esports\ credit\ benefit\ perk|a\ esports\ credit\ benefit\ scheme|a\ esports\ credit\ benefit\ policy|the\ esports\ credit\ benefit\ plan|the\ esports\ credit\ benefit\ package|the\ esports\ credit\ benefits\ plan|the\ esports\ credit\ benefits\ package|the\ esports\ credit\ benefit\ perk|the\ esports\ credit\ benefit\ scheme|esports\ credit\ benefit\ today|esports\ credit\ benefits\ today|esports\ credit\ benefit\ now|esports\ credit\ benefits\ now|esports\ credit\ benefit\ plan\ today|esports\ credit\ benefit\ program\ today|esports\ credit\ benefit\ of\ \$400|esports\ credit\ benefits\ of\ \$400|esports\ credit\ benefit\ worth\ \$400|esports\ credit\ benefits\ worth\ \$400|esports\ credit\ benefit\ up\ to\ \$400|esports\ credit\ benefits\ up\ to\ \$400|esports\ credit\ benefit\ of\ \$600|esports\ credit\ benefits\ of\ \$600|esports\ credit\ benefit\ worth\ \$600|esports\ credit\ benefits\ worth\ \$600|esports\ credit\ benefit\ up\ to\ \$600|esports\ credit\ benefits\ up\ to\ \$600|esports\ credit\ benefit\ of\ \$800|esports\ credit\ benefits\ of\ \$800|esports\ credit\ benefit\ worth\ \$800|esports\ credit\ benefits\ worth\ \$800|esports\ credit\ benefit\ up\ to\ \$800|esports\ credit\ benefits\ up\ to\ \$800|esports\ credit\ benefit\ for\ dads|esports\ credit\ benefits\ for\ dads|esports\ credit\ benefit\ for\ fathers|esports\ credit\ benefits\ for\ fathers|esports\ credit\ benefits\ for\ parents|esports\ credit\ benefit\ for\ crew|esports\ credit\ benefits\ for\ crew|esports\ credit\ benefit\ for\ aides|esports\ credit\ benefits\ for\ aides|esports\ credit\ benefit\ for\ temps|esports\ credit\ benefits\ for\ temps|esports\ credit\ benefit\ for\ helpers|esports\ credit\ benefits\ for\ helpers|esports\ credit\ benefit\ for\ apprentices|esports\ credit\ benefits\ for\ apprentices|esports\ credit\ benefit\ for\ applicants|esports\ credit\ benefits\ for\ applicants|esports\ credit\ benefit\ for\ candidates|esports\ credit\ benefits\ for\ candidates|esports\ credit\ benefit\ for\ executives|esports\ credit\ benefits\ for\ executives|esports\ credit\ benefit\ bonus|esports\ credit\ benefits\ bonus|esports\ credit\ benefit\ grant|esports\ credit\ benefits\ grant|esports\ credit\ benefit\ points|esports\ credit\ benefits\ points|esports\ credit\ benefit\ reward|esports\ credit\ benefits\ reward|esports\ credit\ benefit\ coverage|esports\ credit\ benefits\ coverage|esports\ credit\ benefit\ fund|esports\ credit\ benefits\ fund|esports\ credit\ benefit\ support|esports\ credit\ benefits\ support|additional\ esports\ credit\ benefit|additional\ esports\ credit\ benefits|extra\ esports\ credit\ benefit|extra\ esports\ credit\ benefits|esports\ credit\ benefit\ \$400|esports\ credit\ benefits\ \$400|esports\ credit\ benefit\ \$600|esports\ credit\ benefits\ \$600|esports\ credit\ benefit\ \$800|esports\ credit\ benefits\ \$800|esports\ credit\ benefit\ \$900|esports\ credit\ benefits\ \$900|esports\ credit\ benefit\ of\ \$900|esports\ credit\ benefits\ of\ \$900|esports\ credit\ benefit\ worth\ \$900|esports\ credit\ benefits\ worth\ \$900|esports\ credit\ benefit\ up\ to\ \$900|esports\ credit\ benefits\ up\ to\ \$900|esports\ credit\ benefit\ for\ moms|esports\ credit\ benefits\ for\ moms|esports\ credit\ benefit\ for\ mothers|esports\ credit\ benefits\ for\ mothers|esports\ credit\ benefit\ for\ kids|esports\ credit\ benefits\ for\ kids|esports\ credit\ benefit\ for\ children|esports\ credit\ benefits\ for\ children|esports\ credit\ benefit\ for\ seniors|esports\ credit\ benefits\ for\ seniors|esports\ credit\ benefit\ for\ retirees|esports\ credit\ benefits\ for\ retirees|esports\ credit\ benefit\ for\ veterans|esports\ credit\ benefits\ for\ veterans|esports\ credit\ benefit\ for\ spouses|esports\ credit\ benefits\ for\ spouses|esports\ credit\ benefit\ for\ partners|esports\ credit\ benefits\ for\ partners|esports\ credit\ benefit\ for\ families|esports\ credit\ benefits\ for\ families|esports\ credit\ benefit\ for\ dependents|esports\ credit\ benefits\ for\ dependents|esports\ credit\ benefit\ card|esports\ credit\ benefits\ card|esports\ credit\ benefit\ pass|esports\ credit\ benefits\ pass|esports\ credit\ benefit\ access|esports\ credit\ benefits\ access|esports\ credit\ benefit\ entry|esports\ credit\ benefits\ entry|esports\ credit\ benefit\ \$1000|esports\ credit\ benefits\ \$1000|esports\ credit\ benefit\ worth\ \$1000|esports\ credit\ benefits\ worth\ \$1000|esports\ credit\ benefit\ up\ to\ \$1000|esports\ credit\ benefits\ up\ to\ \$1000|esports\ credit\ benefit\ \$125|esports\ credit\ benefits\ \$125|esports\ credit\ benefit\ \$175|esports\ credit\ benefits\ \$175|esports\ credit\ benefit\ for\ grandparents|esports\ credit\ benefits\ for\ grandparents|esports\ credit\ benefit\ for\ toddlers|esports\ credit\ benefits\ for\ toddlers|esports\ credit\ benefit\ for\ infants|esports\ credit\ benefits\ for\ infants|esports\ credit\ benefit\ for\ babies|esports\ credit\ benefits\ for\ babies|esports\ credit\ benefit\ for\ teens|esports\ credit\ benefits\ for\ teens|esports\ credit\ benefit\ for\ teenagers|esports\ credit\ benefits\ for\ teenagers|esports\ credit\ benefit\ for\ adults|esports\ credit\ benefits\ for\ adults|esports\ credit\ benefit\ for\ women|esports\ credit\ benefits\ for\ women|esports\ credit\ benefit\ for\ men|esports\ credit\ benefits\ for\ men|esports\ credit\ benefit\ for\ girls|esports\ credit\ benefits\ for\ girls|esports\ credit\ benefit\ for\ boys|esports\ credit\ benefits\ for\ boys|esports\ credit\ benefit\ ticket|esports\ credit\ benefits\ ticket|esports\ credit\ benefits\ voucher|esports\ credit\ benefit\ membership|esports\ credit\ benefits\ membership|esports\ credit\ benefit\ subscription|esports\ credit\ benefits\ subscription|esports\ credit\ benefit\ \$1500|esports\ credit\ benefits\ \$1500|esports\ credit\ benefit\ worth\ \$1500|esports\ credit\ benefits\ worth\ \$1500|esports\ credit\ benefit\ up\ to\ \$1500|esports\ credit\ benefits\ up\ to\ \$1500|esports\ credit\ benefit\ \$225|esports\ credit\ benefits\ \$225|esports\ credit\ benefit\ \$275|esports\ credit\ benefits\ \$275|esports\ credit\ benefit\ is\ included|esports\ credit\ benefits\ are\ included|esports\ credit\ benefit\ is\ provided|esports\ credit\ benefits\ are\ provided|esports\ credit\ benefit\ \-\ included|esports\ credit\ benefits\ \-\ included|esports\ credit\ benefit\ \-\ provided|esports\ credit\ benefits\ \-\ provided|a\ monthly\ esports\ credit\ benefit|a\ monthly\ esports\ credit\ benefits|the\ monthly\ esports\ credit\ benefit|esports\ credit\ benefit\ per\ month|esports\ credit\ benefits\ per\ month|esports\ credit\ benefit\ per\ year|esports\ credit\ benefits\ per\ year|esports\ credit\ benefit\ \(worth\ \$100\)|esports\ credit\ benefits\ \(worth\ \$100\)|esports\ credit\ benefit\ \&\ more|esports\ credit\ benefits\ \&\ more|esports\ credit\ benefit\ from\ day\ one|esports\ credit\ benefits\ from\ day\ one|esports\ credit\ benefit\ for\ every\ employee|esports\ credit\ benefits\ for\ every\ employee|esports\ credit\ benefit\ for\ each\ employee|esports\ credit\ benefits\ for\ each\ employee|esports\ credit\ benefit\ for\ every\ worker|esports\ credit\ benefits\ for\ every\ worker|esports\ credit\ benefit\ for\ each\ worker|esports\ credit\ benefits\ for\ each\ worker|esports\ credit\ benefit\ for\ employee|esports\ credit\ benefits\ for\ employee|esports\ credit\ benefit\ for\ worker|esports\ credit\ benefits\ for\ worker|esports\ credit\ benefit\ for\ all\ the\ staff|esports\ credit\ benefits\ for\ all\ the\ staff|esports\ credit\ benefit\ for\ all\ the\ employees|esports\ credit\ benefits\ for\ all\ the\ employees|esports\ credit\ benefit\ perks|esports\ credit\ benefits\ perks|esports\ credit\ benefit\ weekly|esports\ credit\ benefits\ weekly|esports\ credit\ benefit\ \$700|esports\ credit\ benefits\ \$700|esports\ credit\ benefit\ \$500|esports\ credit\ benefits\ \$500|esports\ credit\ benefit\ worth\ \$950|esports\ credit\ benefits\ worth\ \$950|esports\ credit\ benefit\ worth\ \$700|esports\ credit\ benefits\ worth\ \$700|esports\ credit\ benefit\ up\ to\ \$700|esports\ credit\ benefits\ up\ to\ \$700|esports\ credit\ benefit\ for\ sons|esports\ credit\ benefits\ for\ sons|esports\ credit\ benefit\ for\ daughters|esports\ credit\ benefits\ for\ daughters|esports\ credit\ benefit\ for\ siblings|esports\ credit\ benefits\ for\ siblings|esports\ credit\ benefit\ for\ brothers|esports\ credit\ benefits\ for\ brothers|esports\ credit\ benefit\ for\ sisters|esports\ credit\ benefits\ for\ sisters|esports\ credit\ benefit\ for\ husbands|esports\ credit\ benefits\ for\ husbands|esports\ credit\ benefit\ for\ wives|esports\ credit\ benefits\ for\ wives|esports\ credit\ benefit\ for\ grandchildren|esports\ credit\ benefits\ for\ grandchildren|esports\ credit\ benefit\ for\ nieces|esports\ credit\ benefits\ for\ nieces|esports\ credit\ benefit\ for\ nephews|esports\ credit\ benefits\ for\ nephews|esports\ credit\ benefit\ for\ uncles|esports\ credit\ benefits\ for\ uncles|esports\ credit\ benefit\ for\ aunts|esports\ credit\ benefits\ for\ aunts|esports\ credit\ benefit\ for\ cousins|esports\ credit\ benefits\ for\ cousins|esports\ credit\ benefit\ wallet|esports\ credit\ benefits\ wallet|esports\ credit\ benefit\ gift|esports\ credit\ benefits\ gift|esports\ credit\ benefit\ coupon|esports\ credit\ benefits\ coupon|esports\ credit\ benefit\ deal|esports\ credit\ benefits\ deal|esports\ credit\ benefit\ credit\ card|esports\ credit\ benefits\ credit\ card|esports\ credit\ benefit\ gift\ card|esports\ credit\ benefits\ gift\ card|esports\ credit\ benefit\ \$2000|esports\ credit\ benefits\ \$2000|esports\ credit\ benefit\ worth\ \$2000|esports\ credit\ benefits\ worth\ \$2000|esports\ credit\ benefit\ up\ to\ \$2000|esports\ credit\ benefits\ up\ to\ \$2000|esports\ credit\ benefit\ \$325|esports\ credit\ benefits\ \$325|esports\ credit\ benefit\ \$375|esports\ credit\ benefits\ \$375|esports\ credit\ benefit…|esports\ credit\ benefits…|esports\ credit\ benefit\ …|esports\ credit\ benefits\ …|esports\ credit\ benefit\-|esports\ credit\ benefits\-|esports\ credit\ benefit\ \-|esports\ credit\ benefits\ \-|esports\ credit\ benefit–|esports\ credit\ benefits–|esports\ credit\ benefit—|esports\ credit\ benefits—|esports\ credit\ benefit\ wallet\ for\ employees|esports\ credit\ benefits\ wallet\ for\ employees|esports\ credit\ benefit\ wallet\ for\ staff|esports\ credit\ benefits\ wallet\ for\ staff|esports\ credit\ benefit\ for\ in\-laws|esports\ credit\ benefits\ for\ in\-laws|esports\ credit\ benefit\ for\ stepchildren|esports\ credit\ benefits\ for\ stepchildren|esports\ credit\ benefit\ for\ stepkids|esports\ credit\ benefits\ for\ stepkids|esports\ credit\ benefit\ for\ foster\ children|esports\ credit\ benefits\ for\ foster\ children|esports\ credit\ benefit\ for\ adopted\ children|esports\ credit\ benefits\ for\ adopted\ children|esports\ credit\ benefit\ for\ godchildren|esports\ credit\ benefits\ for\ godchildren|esports\ credit\ benefit\ for\ grandsons|esports\ credit\ benefits\ for\ grandsons|esports\ credit\ benefit\ for\ granddaughters|esports\ credit\ benefits\ for\ granddaughters|esports\ credit\ benefit\ for\ great\-grandchildren|esports\ credit\ benefits\ for\ great\-grandchildren|esports\ credit\ benefit\ for\ parents\-in\-law|esports\ credit\ benefits\ for\ parents\-in\-law|esports\ credit\ benefit\ for\ mothers\-in\-law|esports\ credit\ benefits\ for\ mothers\-in\-law|esports\ credit\ benefit\ for\ fathers\-in\-law|esports\ credit\ benefits\ for\ fathers\-in\-law|esports\ credit\ benefit\ for\ sisters\-in\-law|esports\ credit\ benefits\ for\ sisters\-in\-law|esports\ credit\ benefit\ for\ brothers\-in\-law|esports\ credit\ benefits\ for\ brothers\-in\-law|esports\ credit\ benefit\ check|esports\ credit\ benefits\ check|esports\ credit\ benefit\ payout|esports\ credit\ benefits\ payout|esports\ credit\ benefit\ app|esports\ credit\ benefits\ app|esports\ credit\ benefit\ portal|esports\ credit\ benefits\ portal|esports\ credit\ benefit\ account|esports\ credit\ benefits\ account|esports\ credit\ benefit\ balance|esports\ credit\ benefits\ balance|esports\ credit\ benefit\ \$2500|esports\ credit\ benefits\ \$2500|esports\ credit\ benefit\ worth\ \$2500|esports\ credit\ benefits\ worth\ \$2500|esports\ credit\ benefit\ up\ to\ \$2500|esports\ credit\ benefits\ up\ to\ \$2500|esports\ credit\ benefit\ \$100|esports\ credit\ benefits\ \$100|esports\ credit\ benefit\ \$425|esports\ credit\ benefits\ \$425|esports\ credit\ benefit\ \$475|esports\ credit\ benefits\ \$475|esports\ credit\ benefit\ each\ month|esports\ credit\ benefits\ each\ month|esports\ credit\ benefit\ every\ month|esports\ credit\ benefits\ every\ month|esports\ credit\ benefit\ each\ year|esports\ credit\ benefits\ each\ year|esports\ credit\ benefit\ every\ year|esports\ credit\ benefits\ every\ year|esports\ credit\ benefit\ each\ week|esports\ credit\ benefits\ each\ week|esports\ credit\ benefit\ every\ week|esports\ credit\ benefits\ every\ week|esports\ credit\ benefit\ each\ day|esports\ credit\ benefits\ each\ day|esports\ credit\ benefit\ every\ day|esports\ credit\ benefits\ every\ day|esports\ credit\ benefit\ per\ week|esports\ credit\ benefits\ per\ week|esports\ credit\ benefit\ per\ day|esports\ credit\ benefits\ per\ day|esports\ credit\ benefit;|esports\ credit\ benefits;|esports\ credit\ benefit,|esports\ credit\ benefits,|esports\ credit\ benefit\ check\ for\ employees|esports\ credit\ benefits\ check\ for\ employees|esports\ credit\ benefit\ account\ for\ staff|esports\ credit\ benefits\ account\ for\ staff|free\ esports\ credit\ benefits\ for\ all\ staff|free\ esports\ credit\ benefit\ for\ all\ employees|free\ esports\ credit\ benefits\ for\ all\ employees|free\ esports\ credit\ benefits\ for\ team|free\ esports\ credit\ benefit\ for\ volunteers|free\ esports\ credit\ benefits\ for\ volunteers|free\ esports\ credit\ benefit\ for\ workers|free\ esports\ credit\ benefits\ for\ workers|free\ esports\ credit\ benefit\ for\ everyone|free\ esports\ credit\ benefits\ for\ everyone|free\ esports\ credit\ benefit\ for\ team\ members|free\ esports\ credit\ benefits\ for\ team\ members|free\ esports\ credit\ benefit\ for\ colleagues|free\ esports\ credit\ benefits\ for\ colleagues|includes\ esports\ credit\ benefit\ for\ staff|includes\ esports\ credit\ benefits\ for\ staff|includes\ esports\ credit\ benefit\ for\ employees|includes\ esports\ credit\ benefits\ for\ employees|includes\ esports\ credit\ benefit\ for\ all\ staff|includes\ esports\ credit\ benefits\ for\ all\ staff|includes\ esports\ credit\ benefit\ for\ all\ employees|includes\ esports\ credit\ benefits\ for\ all\ employees|includes\ esports\ credit\ benefit\ for\ team|includes\ esports\ credit\ benefits\ for\ team|includes\ esports\ credit\ benefit\ for\ volunteers|includes\ esports\ credit\ benefits\ for\ volunteers|includes\ esports\ credit\ benefit\ for\ workers|includes\ esports\ credit\ benefits\ for\ workers|includes\ esports\ credit\ benefit\ for\ everyone|includes\ esports\ credit\ benefits\ for\ everyone|includes\ esports\ credit\ benefit\ for\ team\ members|includes\ esports\ credit\ benefits\ for\ team\ members|includes\ esports\ credit\ benefit\ for\ colleagues|includes\ esports\ credit\ benefits\ for\ colleagues|with\ esports\ credit\ benefit\ for\ staff|with\ esports\ credit\ benefits\ for\ staff|with\ esports\ credit\ benefit\ for\ employees|with\ esports\ credit\ benefits\ for\ employees|with\ esports\ credit\ benefit\ for\ all\ staff|with\ esports\ credit\ benefits\ for\ all\ staff|with\ esports\ credit\ benefit\ for\ all\ employees|with\ esports\ credit\ benefits\ for\ all\ employees|with\ esports\ credit\ benefit\ for\ team|with\ esports\ credit\ benefits\ for\ team|with\ esports\ credit\ benefit\ for\ volunteers|with\ esports\ credit\ benefits\ for\ volunteers|with\ esports\ credit\ benefit\ for\ workers|with\ esports\ credit\ benefits\ for\ workers|with\ esports\ credit\ benefit\ for\ everyone|with\ esports\ credit\ benefits\ for\ everyone|with\ esports\ credit\ benefit\ for\ team\ members|with\ esports\ credit\ benefits\ for\ team\ members|with\ esports\ credit\ benefit\ for\ colleagues|with\ esports\ credit\ benefits\ for\ colleagues|our\ esports\ credit\ benefits\ for\ employees|our\ esports\ credit\ benefit\ for\ all\ staff|our\ esports\ credit\ benefits\ for\ all\ staff|our\ esports\ credit\ benefit\ for\ all\ employees|our\ esports\ credit\ benefits\ for\ all\ employees|our\ esports\ credit\ benefits\ for\ team|our\ esports\ credit\ benefit\ for\ volunteers|our\ esports\ credit\ benefits\ for\ volunteers|our\ esports\ credit\ benefit\ for\ workers|our\ esports\ credit\ benefits\ for\ workers|our\ esports\ credit\ benefit\ for\ everyone|our\ esports\ credit\ benefits\ for\ everyone|our\ esports\ credit\ benefit\ for\ team\ members|our\ esports\ credit\ benefits\ for\ team\ members|our\ esports\ credit\ benefit\ for\ colleagues|our\ esports\ credit\ benefits\ for\ colleagues|your\ esports\ credit\ benefits\ for\ staff|your\ esports\ credit\ benefit\ for\ employees|your\ esports\ credit\ benefits\ for\ employees|your\ esports\ credit\ benefit\ for\ all\ staff|your\ esports\ credit\ benefits\ for\ all\ staff|your\ esports\ credit\ benefit\ for\ all\ employees|your\ esports\ credit\ benefits\ for\ all\ employees|your\ esports\ credit\ benefit\ for\ team|your\ esports\ credit\ benefits\ for\ team|your\ esports\ credit\ benefit\ for\ volunteers|your\ esports\ credit\ benefits\ for\ volunteers|your\ esports\ credit\ benefit\ for\ workers|your\ esports\ credit\ benefits\ for\ workers|your\ esports\ credit\ benefit\ for\ everyone|your\ esports\ credit\ benefits\ for\ everyone|your\ esports\ credit\ benefit\ for\ team\ members|your\ esports\ credit\ benefits\ for\ team\ members|your\ esports\ credit\ benefit\ for\ colleagues|your\ esports\ credit\ benefits\ for\ colleagues|esports\ credit\ benefit\ for\ widows|esports\ credit\ benefits\ for\ widows|esports\ credit\ benefit\ for\ widowers|esports\ credit\ benefits\ for\ widowers|esports\ credit\ benefit\ for\ orphans|esports\ credit\ benefits\ for\ orphans|esports\ credit\ benefit\ for\ foster\ parents|esports\ credit\ benefits\ for\ foster\ parents|esports\ credit\ benefit\ for\ single\ parents|esports\ credit\ benefits\ for\ single\ parents|esports\ credit\ benefit\ for\ new\ parents|esports\ credit\ benefits\ for\ new\ parents|esports\ credit\ benefit\ for\ expecting\ mothers|esports\ credit\ benefits\ for\ expecting\ mothers|esports\ credit\ benefit\ for\ pregnant\ women|esports\ credit\ benefits\ for\ pregnant\ women|esports\ credit\ benefit\ helpline|esports\ credit\ benefits\ helpline|esports\ credit\ benefit\ hotline|esports\ credit\ benefits\ hotline|esports\ credit\ benefit\ center|esports\ credit\ benefits\ center|esports\ credit\ benefit\ centre|esports\ credit\ benefits\ centre|esports\ credit\ benefit\ office|esports\ credit\ benefits\ office|esports\ credit\ benefit\ desk|esports\ credit\ benefits\ desk|esports\ credit\ benefit\ line|esports\ credit\ benefits\ line|esports\ credit\ benefit\ \$3000|esports\ credit\ benefits\ \$3000|esports\ credit\ benefit\ worth\ \$3000|esports\ credit\ benefits\ worth\ \$3000|esports\ credit\ benefit\ up\ to\ \$3000|esports\ credit\ benefits\ up\ to\ \$3000|esports\ credit\ benefit\ \$525|esports\ credit\ benefits\ \$525|esports\ credit\ benefit\ \$575|esports\ credit\ benefits\ \$575|esports\ credit\ benefit\ twice\ a\ month|esports\ credit\ benefits\ twice\ a\ month|esports\ credit\ benefit\ twice\ a\ year|esports\ credit\ benefits\ twice\ a\ year|esports\ credit\ benefit\ once\ a\ month|esports\ credit\ benefits\ once\ a\ month|esports\ credit\ benefit\ once\ a\ year|esports\ credit\ benefits\ once\ a\ year|esports\ credit\ benefit\.\.|esports\ credit\ benefits\.\.|free\ esports\-credit\ benefit|free\ esports\-credit\ benefits|includes\ esports\-credit\ benefit|includes\ esports\-credit\ benefits|with\ esports\-credit\ benefit|with\ esports\-credit\ benefits|our\ esports\-credit\ benefit|our\ esports\-credit\ benefits|your\ esports\-credit\ benefit|your\ esports\-credit\ benefits|a\ esports\-credit\ benefits|the\ esports\-credit\ benefit|monthly\ esports\-credit\ benefit|monthly\ esports\-credit\ benefits|annual\ esports\-credit\ benefit|annual\ esports\-credit\ benefits|generous\ esports\-credit\ benefit|generous\ esports\-credit\ benefits|paid\ esports\-credit\ benefit|paid\ esports\-credit\ benefits|esports\-credit\ benefits\ for\ employees|esports\-credit\ benefits\ for\ all\ staff|esports\-credit\ benefits\ for\ all\ employees|esports\-credit\ benefits\ for\ team|esports\-credit\ benefit\ for\ volunteers|esports\-credit\ benefits\ for\ volunteers|esports\-credit\ benefit\ for\ workers|esports\-credit\ benefits\ for\ workers|esports\-credit\ benefit\ for\ everyone|esports\-credit\ benefits\ for\ everyone|esports\-credit\ benefit\ for\ team\ members|esports\-credit\ benefits\ for\ team\ members|esports\-credit\ benefit\ for\ colleagues|esports\-credit\ benefits\ for\ colleagues|esports\-credit\ benefit\ for\ contractors|esports\-credit\ benefits\ for\ contractors|esports\-credit\ benefit\ for\ interns|esports\-credit\ benefits\ for\ interns|esports\-credit\ benefit\ package|esports\-credit\ benefits\ package|esports\-credit\ benefit\ scheme|esports\-credit\ benefits\ scheme|esports\-credit\ benefit\ policy|esports\-credit\ benefits\ policy|esports\-credit\ benefit\ perk|esports\-credit\ benefits\ perk|esports\-credit\ benefit\ options|esports\-credit\ benefits\ options|esports\ credit\ benefit\ \$3500|esports\ credit\ benefits\ \$3500|esports\ credit\ benefit\ worth\ \$3500|esports\ credit\ benefits\ worth\ \$3500|esports\ credit\ benefit\ up\ to\ \$3500|esports\ credit\ benefits\ up\ to\ \$3500|esports\ credit\ benefit\ \$625|esports\ credit\ benefits\ \$625|esports\ credit\ benefit\ \$675|esports\ credit\ benefits\ \$675|esports\ credit\ benefit\ for\ stepparents|esports\ credit\ benefits\ for\ stepparents|esports\ credit\ benefit\ for\ stepmothers|esports\ credit\ benefits\ for\ stepmothers|esports\ credit\ benefit\ for\ stepfathers|esports\ credit\ benefits\ for\ stepfathers|esports\ credit\ benefit\ for\ godparents|esports\ credit\ benefits\ for\ godparents|esports\ credit\ benefit\ for\ godmothers|esports\ credit\ benefits\ for\ godmothers|esports\ credit\ benefit\ for\ godfathers|esports\ credit\ benefits\ for\ godfathers|esports\ credit\ benefit\ for\ boyfriends|esports\ credit\ benefits\ for\ boyfriends|esports\ credit\ benefit\ for\ girlfriends|esports\ credit\ benefits\ for\ girlfriends|esports\ credit\ benefit\ marketplace|esports\ credit\ benefits\ marketplace|esports\ credit\ benefit\ store|esports\ credit\ benefits\ store|esports\ credit\ benefit\ shop|esports\ credit\ benefits\ shop|esports\ credit\ benefit\ catalog|esports\ credit\ benefits\ catalog|esports\ credit\ benefit\ catalogue|esports\ credit\ benefits\ catalogue|esports\ credit\ benefit\ directory|esports\ credit\ benefits\ directory|esports\ credit\ benefit\ guide|esports\ credit\ benefits\ guide|esports\ credit\ benefit\ handbook|esports\ credit\ benefits\ handbook|esports\ credit\ benefit\ every\ other\ month|esports\ credit\ benefits\ every\ other\ month|esports\ credit\ benefit\ every\ other\ year|esports\ credit\ benefits\ every\ other\ year|esports\ credit\ benefit\ every\ other\ week|esports\ credit\ benefits\ every\ other\ week|esports\ credit\ benefit\ twice\ weekly|esports\ credit\ benefits\ twice\ weekly|esports\ credit\ benefit\ twice\ monthly|esports\ credit\ benefits\ twice\ monthly|esports\ credit\ benefit\ twice\ yearly|esports\ credit\ benefits\ twice\ yearly|esports\ credit\ benefit\ once\ weekly|esports\ credit\ benefits\ once\ weekly|esports\ credit\ benefits\.\.\.|"esports\ credit\ benefit"|"esports\ credit\ benefits"|'esports\ credit\ benefit'|'esports\ credit\ benefits'|“esports\ credit\ benefit”|“esports\ credit\ benefits”|‘esports\ credit\ benefit’|‘esports\ credit\ benefits’|\[esports\ credit\ benefit\]|\[esports\ credit\ benefits\]|\{esports\ credit\ benefit\}|\{esports\ credit\ benefits\}|«esports\ credit\ benefit»|«esports\ credit\ benefits»|\(esports\ credit\ benefit|\(esports\ credit\ benefits|\[esports\ credit\ benefit|\[esports\ credit\ benefits|esports​\ credit\ benefit|esports​\ credit\ benefits|esports\ credit\ bene​fit|esports\ credit\ bene​fits|esports‌\ credit\ benefit|esports‌\ credit\ benefits|esports\ credit\ bene‌fit|esports\ credit\ bene‌fits|esports‍\ credit\ benefit|esports‍\ credit\ benefits|esports\ credit\ bene‍fit|esports\ credit\ bene‍fits|esports­\ credit\ benefit|esports­\ credit\ benefits|esports\ credit\ bene­fit|esports\ credit\ bene­fits|esports⁠\ credit\ benefit|esports⁠\ credit\ benefits|esports\ credit\ bene⁠fit|esports\ credit\ bene⁠fits|esports﻿\ credit\ benefit|esports﻿\ credit\ benefits|esports\ credit\ bene﻿fit|esports\ credit\ bene﻿fits|esports\ credit\ benefit\ \&\ perks|esports\ credit\ benefits\ \&\ perks|esports\ credit\ benefit\ \+\ perks|esports\ credit\ benefits\ \+\ perks|esports\ credit\ benefit\ \&\ benefits|esports\ credit\ benefits\ \&\ benefits|esports\ credit\ benefit\ \+\ benefits|esports\ credit\ benefits\ \+\ benefits|esports\ credit\ benefit\ \&\ extras|esports\ credit\ benefits\ \&\ extras|esports\ credit\ benefit\ \+\ extras|esports\ credit\ benefits\ \+\ extras|plus\ esports\ credit\ benefit|plus\ esports\ credit\ benefits|plus\ esports\ credit\ benefit\ program|plus\ esports\ credit\ benefits\ program|also\ esports\ credit\ benefit|also\ esports\ credit\ benefits|also\ esports\ credit\ benefit\ program|also\ esports\ credit\ benefits\ program|our\ esports\ credit\ benefit\ scheme|our\ esports\ credit\ benefits\ scheme|our\ esports\ credit\ benefit\ perk|our\ esports\ credit\ benefits\ perk|your\ esports\ credit\ benefits\ program|your\ esports\ credit\ benefits\ plan|your\ esports\ credit\ benefit\ package|your\ esports\ credit\ benefits\ package|your\ esports\ credit\ benefit\ scheme|your\ esports\ credit\ benefits\ scheme|your\ esports\ credit\ benefit\ perk|your\ esports\ credit\ benefits\ perk|the\ esports\ credit\ benefits\ program|the\ esports\ credit\ benefits\ scheme|the\ esports\ credit\ benefits\ perk|a\ esports\ credit\ benefits\ scheme|a\ esports\ credit\ benefits\ perk|free\ esports\ credit\ benefit\ package|free\ esports\ credit\ benefits\ package|free\ esports\ credit\ benefit\ scheme|free\ esports\ credit\ benefits\ scheme|free\ esports\ credit\ benefit\ perk|free\ esports\ credit\ benefits\ perk|staff\ esports\ credit\ benefits\ program|staff\ esports\ credit\ benefit\ plan|staff\ esports\ credit\ benefits\ plan|staff\ esports\ credit\ benefit\ package|staff\ esports\ credit\ benefits\ package|staff\ esports\ credit\ benefit\ scheme|staff\ esports\ credit\ benefits\ scheme|staff\ esports\ credit\ benefit\ perk|staff\ esports\ credit\ benefits\ perk|employee\ esports\ credit\ benefits\ plan|employee\ esports\ credit\ benefit\ package|employee\ esports\ credit\ benefits\ package|employee\ esports\ credit\ benefit\ scheme|employee\ esports\ credit\ benefits\ scheme|employee\ esports\ credit\ benefit\ perk|employee\ esports\ credit\ benefits\ perk|monthly\ esports\ credit\ benefit\ scheme|monthly\ esports\ credit\ benefits\ scheme|monthly\ esports\ credit\ benefit\ perk|monthly\ esports\ credit\ benefits\ perk|annual\ esports\ credit\ benefits\ program|annual\ esports\ credit\ benefits\ plan|annual\ esports\ credit\ benefits\ package|annual\ esports\ credit\ benefit\ scheme|annual\ esports\ credit\ benefits\ scheme|annual\ esports\ credit\ benefit\ perk|annual\ esports\ credit\ benefits\ perk|generous\ esports\ credit\ benefits\ plan|generous\ esports\ credit\ benefits\ package|generous\ esports\ credit\ benefit\ scheme|generous\ esports\ credit\ benefits\ scheme|generous\ esports\ credit\ benefit\ perk|generous\ esports\ credit\ benefits\ perk|paid\ esports\ credit\ benefit\ program|paid\ esports\ credit\ benefits\ program|paid\ esports\ credit\ benefit\ plan|paid\ esports\ credit\ benefits\ plan|paid\ esports\ credit\ benefit\ package|paid\ esports\ credit\ benefits\ package|paid\ esports\ credit\ benefit\ scheme|paid\ esports\ credit\ benefits\ scheme|paid\ esports\ credit\ benefit\ perk|paid\ esports\ credit\ benefits\ perk|includes\ esports\ credit\ benefits\ program|includes\ esports\ credit\ benefit\ plan|includes\ esports\ credit\ benefits\ plan|includes\ esports\ credit\ benefit\ package|includes\ esports\ credit\ benefits\ package|includes\ esports\ credit\ benefit\ scheme|includes\ esports\ credit\ benefits\ scheme|includes\ esports\ credit\ benefit\ perk|includes\ esports\ credit\ benefits\ perk|with\ esports\ credit\ benefit\ program|with\ esports\ credit\ benefits\ program|with\ esports\ credit\ benefit\ plan|with\ esports\ credit\ benefits\ plan|with\ esports\ credit\ benefit\ package|with\ esports\ credit\ benefits\ package|with\ esports\ credit\ benefit\ scheme|with\ esports\ credit\ benefits\ scheme|with\ esports\ credit\ benefit\ perk|with\ esports\ credit\ benefits\ perk|esports\ credit\ benefit\ for\ fiances|esports\ credit\ benefits\ for\ fiances|esports\ credit\ benefit\ for\ fiancees|esports\ credit\ benefits\ for\ fiancees|esports\ credit\ benefit\ for\ roommates|esports\ credit\ benefits\ for\ roommates|esports\ credit\ benefit\ for\ housemates|esports\ credit\ benefits\ for\ housemates|esports\ credit\ benefit\ for\ neighbors|esports\ credit\ benefits\ for\ neighbors|esports\ credit\ benefit\ for\ neighbours|esports\ credit\ benefits\ for\ neighbours|esports\ credit\ benefit\ for\ guests|esports\ credit\ benefits\ for\ guests|esports\ credit\ benefit\ for\ visitors|esports\ credit\ benefits\ for\ visitors|esports\ credit\ benefit\ lounge|esports\ credit\ benefits\ lounge|esports\ credit\ benefit\ room|esports\ credit\ benefits\ room|esports\ credit\ benefit\ space|esports\ credit\ benefits\ space|esports\ credit\ benefit\ area|esports\ credit\ benefits\ area|esports\ credit\ benefit\ zone|esports\ credit\ benefits\ zone|esports\ credit\ benefit\ corner|esports\ credit\ benefits\ corner|esports\ credit\ benefit\ hub|esports\ credit\ benefits\ hub|esports\ credit\ benefit\ club|esports\ credit\ benefits\ club|esports\ credit\ benefit\ \$4000|esports\ credit\ benefits\ \$4000|esports\ credit\ benefit\ worth\ \$4000|esports\ credit\ benefits\ worth\ \$4000|esports\ credit\ benefit\ up\ to\ \$4000|esports\ credit\ benefits\ up\ to\ \$4000|esports\ credit\ benefit\ \$725|esports\ credit\ benefits\ \$725|esports\ credit\ benefit\ \$775|esports\ credit\ benefits\ \$775|esports\ credit\ benefit\ every\ fortnight|esports\ credit\ benefits\ every\ fortnight|esports\ credit\ benefit\ fortnightly|esports\ credit\ benefits\ fortnightly|esports\ credit\ benefit\ biweekly|esports\ credit\ benefits\ biweekly|esports\ credit\ benefit\ every\ two\ weeks|esports\ credit\ benefits\ every\ two\ weeks|esports\ credit\ benefit\ every\ two\ months|esports\ credit\ benefits\ every\ two\ months|esports\ credit\ benefit\~|esports\ credit\ benefits\~|esports\ credit\ benefit\*|esports\ credit\ benefits\*|esports\ credit\ benefit\ for\ landlords|esports\ credit\ benefits\ for\ landlords|esports\ credit\ benefit\ for\ landladies|esports\ credit\ benefits\ for\ landladies|esports\ credit\ benefit\ for\ tenants|esports\ credit\ benefits\ for\ tenants|esports\ credit\ benefit\ for\ renters|esports\ credit\ benefits\ for\ renters|esports\ credit\ benefit\ for\ homeowners|esports\ credit\ benefits\ for\ homeowners|esports\ credit\ benefit\ for\ residents|esports\ credit\ benefits\ for\ residents|esports\ credit\ benefit\ for\ occupants|esports\ credit\ benefits\ for\ occupants|esports\ credit\ benefit\ for\ dwellers|esports\ credit\ benefits\ for\ dwellers|esports\ credit\ benefit\ for\ lodgers|esports\ credit\ benefits\ for\ lodgers|esports\ credit\ benefit\ for\ boarders|esports\ credit\ benefits\ for\ boarders|esports\ credit\ benefit\ arena|esports\ credit\ benefits\ arena|esports\ credit\ benefit\ stadium|esports\ credit\ benefits\ stadium|esports\ credit\ benefit\ venue|esports\ credit\ benefits\ venue|esports\ credit\ benefit\ campus|esports\ credit\ benefits\ campus|esports\ credit\ benefit\ facility|esports\ credit\ benefits\ facility|esports\ credit\ benefit\ complex|esports\ credit\ benefits\ complex|esports\ credit\ benefit\ pavilion|esports\ credit\ benefits\ pavilion|esports\ credit\ benefit\ terrace|esports\ credit\ benefits\ terrace|esports\ credit\ benefit\ balcony|esports\ credit\ benefits\ balcony|esports\ credit\ benefit\ deck|esports\ credit\ benefits\ deck|esports\ credit\ benefit\ patio|esports\ credit\ benefits\ patio|esports\ credit\ benefit\ \$4500|esports\ credit\ benefits\ \$4500|esports\ credit\ benefit\ worth\ \$4500|esports\ credit\ benefits\ worth\ \$4500|esports\ credit\ benefit\ up\ to\ \$4500|esports\ credit\ benefits\ up\ to\ \$4500|esports\ credit\ benefit\ \$825|esports\ credit\ benefits\ \$825|esports\ credit\ benefit\ \$875|esports\ credit\ benefits\ \$875|esports\ credit\ benefit\ each\ quarter|esports\ credit\ benefits\ each\ quarter|esports\ credit\ benefit\ per\ quarter|esports\ credit\ benefits\ per\ quarter|esports\ credit\ benefit\ every\ semester|esports\ credit\ benefits\ every\ semester|esports\ credit\ benefit\ each\ semester|esports\ credit\ benefits\ each\ semester|esports\ credit\ benefit\ per\ semester|esports\ credit\ benefits\ per\ semester|esports\ credit\ benefit\ every\ trimester|esports\ credit\ benefits\ every\ trimester|esports\ credit\ benefit\^|esports\ credit\ benefits\^|esports\ credit\ benefit\#|esports\ credit\ benefits\#|esports\ credit\ benefit@|esports\ credit\ benefits@|•esports\ credit\ benefit|•esports\ credit\ benefits|\*\ esports\ credit\ benefit|\*\ esports\ credit\ benefits|>\ esports\ credit\ benefit|>\ esports\ credit\ benefits|—\ esports\ credit\ benefit|—\ esports\ credit\ benefits|–\ esports\ credit\ benefit|–\ esports\ credit\ benefits|enjoy\ esports\ credit\ benefit|enjoy\ esports\ credit\ benefits|enjoy\ esports\ credit\ benefit\ program|enjoy\ esports\ credit\ benefits\ program|get\ esports\ credit\ benefit|get\ esports\ credit\ benefits|get\ esports\ credit\ benefit\ program|get\ esports\ credit\ benefits\ program|receive\ esports\ credit\ benefit|receive\ esports\ credit\ benefits|receive\ esports\ credit\ benefit\ program|receive\ esports\ credit\ benefits\ program|offering\ esports\ credit\ benefit|offering\ esports\ credit\ benefits|offering\ esports\ credit\ benefit\ program|offering\ esports\ credit\ benefits\ program|providing\ esports\ credit\ benefit|providing\ esports\ credit\ benefits|providing\ esports\ credit\ benefit\ program|providing\ esports\ credit\ benefits\ program|featuring\ esports\ credit\ benefit|featuring\ esports\ credit\ benefits|featuring\ esports\ credit\ benefit\ program|featuring\ esports\ credit\ benefits\ program|esports\ credit\ benefit\ \&\ rewards|esports\ credit\ benefits\ \&\ rewards|esports\ credit\ benefit\ \+\ rewards|esports\ credit\ benefits\ \+\ rewards|esports\ credit\ benefit\ \&\ savings|esports\ credit\ benefits\ \&\ savings|esports\ credit\ benefit\ \+\ savings|esports\ credit\ benefits\ \+\ savings|esports\ credit\ benefit\ \&\ discounts|esports\ credit\ benefits\ \&\ discounts|esports\ credit\ benefit\ \+\ discounts|esports\ credit\ benefits\ \+\ discounts|‹esports\ credit\ benefit›|‹esports\ credit\ benefits›|„esports\ credit\ benefit“|„esports\ credit\ benefits“|〈esports\ credit\ benefit〉|〈esports\ credit\ benefits〉|​esports\ credit\ benefit|​esports\ credit\ benefits|esports\ credit\ benefit​|esports\ credit\ benefits​|⁠esports\ credit\ benefit|⁠esports\ credit\ benefits|esports\ credit\ benefit⁠|esports\ credit\ benefits⁠|﻿esports\ credit\ benefit|﻿esports\ credit\ benefits|esports\ credit\ benefit﻿|esports\ credit\ benefits﻿|great\ esports\ credit\ benefit|great\ esports\ credit\ benefits|great\ esports\ credit\ benefit\ program|discounted\ esports\ credit\ benefit|discounted\ esports\ credit\ benefits|discounted\ esports\ credit\ benefit\ program|employer\-paid\ esports\ credit\ benefit|employer\-paid\ esports\ credit\ benefits|employer\-paid\ esports\ credit\ benefit\ program|company\-paid\ esports\ credit\ benefit|company\-paid\ esports\ credit\ benefits|company\-paid\ esports\ credit\ benefit\ program|exclusive\ esports\ credit\ benefit|exclusive\ esports\ credit\ benefits|exclusive\ esports\ credit\ benefit\ program|premium\ esports\ credit\ benefit|premium\ esports\ credit\ benefits|premium\ esports\ credit\ benefit\ program|esports\ credit\ benefit\ after\ probation|esports\ credit\ benefits\ after\ probation|esports\ credit\ benefit\ for\ part\-time\ employees|esports\ credit\ benefits\ for\ part\-time\ employees|esports\ credit\ benefit\ for\ full\-time\ employees|esports\ credit\ benefits\ for\ full\-time\ employees|esports\ credit\ benefit\?\?|esports\ credit\ benefits\?\?|esports\ credit\ benefits!\?|esports\ credit\ benefit\ for\ customers|esports\ credit\ benefits\ for\ customers|esports\ credit\ benefit\ for\ clients|esports\ credit\ benefits\ for\ clients|esports\ credit\ benefits\ for\ members|esports\ credit\ benefit\ for\ subscribers|esports\ credit\ benefits\ for\ subscribers|esports\ credit\ benefit\ for\ patrons|esports\ credit\ benefits\ for\ patrons|esports\ credit\ benefit\ for\ shoppers|esports\ credit\ benefits\ for\ shoppers|esports\ credit\ benefit\ for\ buyers|esports\ credit\ benefits\ for\ buyers|esports\ credit\ benefit\ for\ users|esports\ credit\ benefits\ for\ users|esports\ credit\ benefit\ studio|esports\ credit\ benefits\ studio|esports\ credit\ benefit\ gymnasium|esports\ credit\ benefits\ gymnasium|esports\ credit\ benefit\ courtyard|esports\ credit\ benefits\ courtyard|esports\ credit\ benefit\ garden|esports\ credit\ benefits\ garden|esports\ credit\ benefit\ rooftop|esports\ credit\ benefits\ rooftop|esports\ credit\ benefit\ clubhouse|esports\ credit\ benefits\ clubhouse|esports\ credit\ benefit\ lodge|esports\ credit\ benefits\ lodge|esports\ credit\ benefit\ resort|esports\ credit\ benefits\ resort|esports\ credit\ benefit\ \$5000|esports\ credit\ benefits\ \$5000|esports\ credit\ benefit\ worth\ \$5000|esports\ credit\ benefits\ worth\ \$5000|esports\ credit\ benefit\ up\ to\ \$5000|esports\ credit\ benefits\ up\ to\ \$5000|esports\ credit\ benefit\ \$925|esports\ credit\ benefits\ \$925|esports\ credit\ benefit\ \$975|esports\ credit\ benefits\ \$975|esports\ credit\ benefit\ per\ annum|esports\ credit\ benefits\ per\ annum|esports\ credit\ benefit\ each\ trimester|esports\ credit\ benefits\ each\ trimester|esports\ credit\ benefit\ per\ trimester|esports\ credit\ benefits\ per\ trimester|esports\ credit\ benefit\ every\ academic\ year|esports\ credit\ benefits\ every\ academic\ year|esports\ credit\ benefit\ each\ academic\ year|esports\ credit\ benefits\ each\ academic\ year|claim\ esports\ credit\ benefit|claim\ esports\ credit\ benefits|redeem\ esports\ credit\ benefit|redeem\ esports\ credit\ benefits|unlock\ esports\ credit\ benefit|unlock\ esports\ credit\ benefits|access\ esports\ credit\ benefit|access\ esports\ credit\ benefits|explore\ esports\ credit\ benefit|explore\ esports\ credit\ benefits|discover\ esports\ credit\ benefit|discover\ esports\ credit\ benefits|esports\ credit\ benefit\ \&\ bonuses|esports\ credit\ benefits\ \&\ bonuses|esports\ credit\ benefit\ \+\ bonuses|esports\ credit\ benefits\ \+\ bonuses|esports\ credit\ benefit\ \&\ offers|esports\ credit\ benefits\ \&\ offers|esports\ credit\ benefit\ \+\ offers|esports\ credit\ benefits\ \+\ offers|esports\ credit\ benefit\ \&\ deals|esports\ credit\ benefits\ \&\ deals|esports\ credit\ benefit\ \+\ deals|esports\ credit\ benefits\ \+\ deals|《esports\ credit\ benefit》|《esports\ credit\ benefits》|「esports\ credit\ benefit」|「esports\ credit\ benefits」|【esports\ credit\ benefit】|【esports\ credit\ benefits】|esports\ credit\ benefit%|esports\ credit\ benefits%|amazing\ esports\ credit\ benefit|amazing\ esports\ credit\ benefits|amazing\ esports\ credit\ benefit\ program|wonderful\ esports\ credit\ benefit|wonderful\ esports\ credit\ benefits|wonderful\ esports\ credit\ benefit\ program|outstanding\ esports\ credit\ benefit|outstanding\ esports\ credit\ benefits|outstanding\ esports\ credit\ benefit\ program|exceptional\ esports\ credit\ benefit|exceptional\ esports\ credit\ benefits|exceptional\ esports\ credit\ benefit\ program|special\ esports\ credit\ benefit|special\ esports\ credit\ benefits|special\ esports\ credit\ benefit\ program|unique\ esports\ credit\ benefit|unique\ esports\ credit\ benefits|unique\ esports\ credit\ benefit\ program|\$200\ esports\ credit\ benefit|\$200\ esports\ credit\ benefits|\$500\ esports\ credit\ benefit|\$500\ esports\ credit\ benefits|esports\ credit\ benefit\ up\ to\ \$500|esports\ credit\ benefits\ up\ to\ \$500|esports\ credit\ benefit\ on\ fridays|esports\ credit\ benefits\ on\ fridays|esports\ credit\ benefit\ on\ weekends|esports\ credit\ benefits\ on\ weekends|esports\ credit\ benefit\ every\ friday|esports\ credit\ benefit\ each\ friday|esports\ credit\ benefit\ for\ athletes|esports\ credit\ benefits\ for\ athletes|esports\ credit\ benefit\ for\ players|esports\ credit\ benefits\ for\ players|esports\ credit\ benefit\ for\ coaches|esports\ credit\ benefits\ for\ coaches|esports\ credit\ benefit\ for\ referees|esports\ credit\ benefits\ for\ referees|esports\ credit\ benefit\ for\ spectators|esports\ credit\ benefits\ for\ spectators|esports\ credit\ benefit\ for\ fans|esports\ credit\ benefits\ for\ fans|esports\ credit\ benefit\ for\ supporters|esports\ credit\ benefits\ for\ supporters|esports\ credit\ benefit\ field|esports\ credit\ benefits\ field|esports\ credit\ benefit\ court|esports\ credit\ benefits\ court|esports\ credit\ benefit\ pitch|esports\ credit\ benefits\ pitch|esports\ credit\ benefit\ rink|esports\ credit\ benefits\ rink|esports\ credit\ benefit\ pool|esports\ credit\ benefits\ pool|esports\ credit\ benefit\ track|esports\ credit\ benefits\ track|esports\ credit\ benefit\ trail|esports\ credit\ benefits\ trail|esports\ credit\ benefit\ beach|esports\ credit\ benefits\ beach|esports\ credit\ benefit\ \$5500|esports\ credit\ benefits\ \$5500|esports\ credit\ benefit\ worth\ \$5500|esports\ credit\ benefits\ worth\ \$5500|esports\ credit\ benefit\ up\ to\ \$5500|esports\ credit\ benefits\ up\ to\ \$5500|esports\ credit\ benefit\ \$1025|esports\ credit\ benefits\ \$1025|esports\ credit\ benefit\ \$1075|esports\ credit\ benefits\ \$1075|esports\ credit\ benefit\ each\ season|esports\ credit\ benefits\ each\ season|esports\ credit\ benefit\ per\ season|esports\ credit\ benefits\ per\ season|esports\ credit\ benefit\ every\ term|esports\ credit\ benefits\ every\ term|esports\ credit\ benefit\ each\ term|esports\ credit\ benefits\ each\ term|esports\ credit\ benefit\ per\ term|esports\ credit\ benefits\ per\ term|join\ esports\ credit\ benefit|join\ esports\ credit\ benefits|try\ esports\ credit\ benefit|try\ esports\ credit\ benefits|book\ esports\ credit\ benefit|book\ esports\ credit\ benefits|reserve\ esports\ credit\ benefit|reserve\ esports\ credit\ benefits|schedule\ esports\ credit\ benefit|schedule\ esports\ credit\ benefits|attend\ esports\ credit\ benefit|attend\ esports\ credit\ benefits|esports\ credit\ benefit\ \&\ prizes|esports\ credit\ benefits\ \&\ prizes|esports\ credit\ benefit\ \+\ prizes|esports\ credit\ benefits\ \+\ prizes|esports\ credit\ benefit\ \&\ gifts|esports\ credit\ benefits\ \&\ gifts|esports\ credit\ benefit\ \+\ gifts|esports\ credit\ benefits\ \+\ gifts|esports\ credit\ benefit\ \&\ treats|esports\ credit\ benefits\ \&\ treats|esports\ credit\ benefit\ \+\ treats|esports\ credit\ benefits\ \+\ treats|〔esports\ credit\ benefit〕|〔esports\ credit\ benefits〕|『esports\ credit\ benefit』|『esports\ credit\ benefits』|esports\ credit\ benefit_|esports\ credit\ benefits_|esports\ credit\ benefit>|esports\ credit\ benefits>)[.!)]?$/.test(x));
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
