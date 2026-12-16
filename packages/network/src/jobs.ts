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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ program|cosplay\ ticket\ provided\ benefit|cosplay\ ticket\ allowance\ benefit|cosplay\ ticket\ stipend\ benefit|cosplay\ ticket\ coverage\ benefit|cosplay\ ticket\ perk\ benefit\ program|cosplay\ ticket\ access\ benefit\ program|cosplay\ ticket\ benefit\ provided|employee\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ program\ provided|cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ included|cosplay\ ticket\ benefit\ package|includes\ cosplay\ ticket\ benefit|free\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\-program|cosplay\-ticket\ benefit\-program|cosplay\ ticket\ benefit\ plan|cosplay\ ticket\ benefit\ offered|cosplay\ ticket\ benefits\ program|cosplay\ ticket\-benefit|cosplay\-ticket\ benefit|cosplay\-ticket\-benefit|cosplay\ ticket\-benefit\ program|cosplay\ ticket\ benefits\ package|employee\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefits\ included|cosplay\-ticket\ benefits|cosplay\ ticket\ benefits\ plan|cosplay\ ticket\ benefits\ offered|includes\ cosplay\ ticket\ benefits|free\ cosplay\ ticket\ benefits|a\ cosplay\ ticket\ benefit|the\ cosplay\ ticket\ benefit|\(cosplay\ ticket\ benefit\)|cosplay\ ticket\ benefit\?|cosplay\ ticket\ benefit:|cosplay\ ticket\ benefits\ program\ provided|cosplay–ticket\ benefit|a\ cosplay\ ticket\ benefits|the\ cosplay\ ticket\ benefits|free\ cosplay\ ticket\ benefits\ program|includes\ cosplay\ ticket\ benefit\ program|free\ cosplay\ ticket\ benefit\ program|cosplay\ ticket\ benefit\ available|cosplay\ ticket\ benefits\ available|employee\ cosplay\ ticket\ benefits\ program|our\ cosplay\ ticket\ benefit|with\ cosplay\ ticket\ benefit|cosplay\ ticket–benefit|cosplay\ ticket\ benefit\ for\ employees|cosplay\ ticket\ benefits\ for\ employees|cosplay\ ticket\ benefit\ for\ all\ employees|cosplay\ ticket\ benefit\ for\ staff|cosplay\ ticket\ benefits\ for\ staff|cosplay\ ticket\ benefit\ for\ all\ staff|cosplay\ ticket\ benefits\ for\ all\ staff|cosplay—ticket\ benefit|cosplay\ ticket—benefit|cosplay—ticket\ benefits|cosplay\ ticket—benefits|cosplay–ticket\ benefits|cosplay\ ticket–benefits|cosplay\ ticket\-benefits|cosplay\-ticket\-benefits|cosplay\ ticket\-benefits\ program|cosplay\-ticket\ benefits\ program|cosplay\ ticket\ benefits\ for\ all\ employees|cosplay\-ticket\ benefit\ program|cosplay\-ticket\ benefit\ plan|cosplay\-ticket\ benefits\ plan|cosplay\ ticket\ benefit\ programs|cosplay\ ticket\ benefits\ programs|cosplay\ ticket\ benefits\-program|cosplay–ticket\ benefit\ program|cosplay—ticket\ benefit\ program|a\ cosplay\ ticket\ benefit\ program|the\ cosplay\ ticket\ benefit\ program|a\ cosplay\ ticket\ benefits\ program|cosplay–ticket–benefit|cosplay–ticket–benefits|cosplay—ticket—benefit|cosplay\ ticket\ benefit\ for\ team|cosplay\ ticket\ benefits\ for\ team|cosplay\ ticket\ benefit\ for\ the\ team|cosplay\ ticket\ benefits\ for\ the\ team|including\ cosplay\ ticket\ benefit|including\ cosplay\ ticket\ benefits|includes\ a\ cosplay\ ticket\ benefit|includes\ the\ cosplay\ ticket\ benefit|including\ a\ cosplay\ ticket\ benefit|including\ the\ cosplay\ ticket\ benefit|your\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ packages|cosplay\ ticket\ benefit\ plans|cosplay\ ticket\ benefits\ packages|cosplay\ ticket\ benefits\ plans|cosplay\ ticket\ benefit\ for\ everyone|cosplay\ ticket\ benefits\ for\ everyone|cosplay\ ticket\ benefit\ for\ members|cosplay\ ticket\ benefit\ for\ workers|cosplay—ticket—benefits|cosplay\ ticket\ benefit\ for\ team\ members|cosplay\ ticket\ benefits\ for\ team\ members|cosplay\ ticket\ benefit\ for\ colleagues|cosplay\ ticket\ benefits\ for\ colleagues|cosplay\ ticket\ benefit\ for\ teammates|cosplay\ ticket\ benefits\ for\ teammates|cosplay\ ticket\ benefits\ for\ workers|cosplay\ ticket\ benefit\ for\ all\ workers|cosplay\ ticket\ benefit\ for\ personnel|cosplay\ ticket\ benefits\ for\ personnel|cosplay\ ticket\ benefits\ for\ all\ workers|cosplay\ ticket\ benefit\ for\ all\ teammates|cosplay\ ticket\ benefit\ for\ all\ personnel|cosplay\ ticket\ benefits\ for\ all\ members|cosplay\ ticket\ benefit\ for\ all\ members|cosplay\ ticket\ benefit\ program\ for\ employees|cosplay\ ticket\ benefits\ program\ for\ employees|cosplay\ ticket\ benefit\ plan\ for\ staff|cosplay\ ticket\ benefits\ plan\ for\ staff|cosplay\ ticket\ benefit\ program\ for\ staff|cosplay\ ticket\ benefit\ plan\ for\ employees|cosplay\ ticket\ benefits\ program\ for\ staff|cosplay\ ticket\ benefits\ plan\ for\ employees|cosplay\ ticket\ benefit\ for\ our\ staff|cosplay\ ticket\ benefits\ for\ our\ staff|cosplay\ ticket\ benefit\ for\ our\ team|cosplay\ ticket\ benefits\ for\ our\ team|cosplay\ ticket\ benefit\ for\ our\ employees|employee\ cosplay\ ticket\ benefit\ program|employee\ cosplay\ ticket\ benefit\ plan|employees\ cosplay\ ticket\ benefit\ program|staff\ cosplay\ ticket\ benefit\ program|monthly\ cosplay\ ticket\ benefit|monthly\ cosplay\ ticket\ benefits|monthly\ cosplay\ ticket\ benefit\ program|monthly\ cosplay\ ticket\ benefits\ program|monthly\ cosplay\ ticket\ benefit\ plan|monthly\ cosplay\ ticket\ benefits\ plan|free\ cosplay\ ticket\ benefit\ plan|free\ cosplay\ ticket\ benefits\ plan|cosplay\ ticket\ benefit\ plan\ provided|cosplay\ ticket\ benefits\ plan\ provided|cosplay\ ticket\ benefit\ package\ provided|our\ cosplay\ ticket\ benefits|cosplay\-ticket\ benefit\ for\ staff|cosplay\-ticket\ benefits\ for\ staff|cosplay\-ticket\ benefit\ for\ employees|cosplay\-ticket\ benefit\ for\ team|cosplay\-ticket\ benefit\ for\ all\ employees|cosplay\-ticket\ benefit\ for\ all\ staff|cosplay\ ticket\ benefit\ for\ contractors|cosplay\ ticket\ benefits\ for\ contractors|cosplay\ ticket\ benefit\ scheme|cosplay\ ticket\ benefits\ scheme|a\ cosplay\-ticket\-benefit|a\ cosplay\-ticket\ benefit|a\ cosplay\ ticket\-benefit|the\ cosplay\-ticket\-benefit|the\ cosplay\-ticket\ benefits|the\ cosplay\ ticket\-benefits|the\ cosplay\-ticket\-benefits|cosplay\-ticket\ benefits\ programs|cosplay\-ticket\-benefits\ programs|cosplay\ ticket\-benefits\ programs|annual\ cosplay\ ticket\ benefit|annual\ cosplay\ ticket\ benefits|annual\ cosplay\ ticket\ benefit\ program|annual\ cosplay\ ticket\ benefit\ plan|cosplay\ ticket\ benefit\ for\ interns|cosplay\ ticket\ benefits\ for\ interns|cosplay\ ticket\ benefit\ program\ for\ interns|generous\ cosplay\ ticket\ benefit|generous\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ for\ you|cosplay\ ticket\ benefits\ for\ you|with\ a\ cosplay\ ticket\ benefit|with\ a\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ program\ for\ team|cosplay\ ticket\ benefits\ program\ for\ team|cosplay\ ticket\ benefit\ plan\ for\ team|cosplay\ ticket\ benefits\ plan\ for\ team|cosplay\ ticket\ benefit\ program\ for\ the\ team|cosplay\ ticket\ benefit\ plan\ for\ the\ team|cosplay\ ticket\ benefit\ program\ for\ our\ team|cosplay\ ticket\ benefit\ plan\ for\ our\ team|cosplay\ ticket\ benefit\ package\ for\ team|cosplay\ ticket\ benefits\ package\ for\ team|cosplay\ ticket\ benefit\ programs\ for\ team|cosplay\ ticket\ benefit\ plans\ for\ team|cosplay\ ticket\ benefit\ for\ new\ hires|cosplay\ ticket\ benefits\ for\ new\ hires|cosplay\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ cosplay\ ticket\ benefit|quarterly\ cosplay\ ticket\ benefits|quarterly\ cosplay\ ticket\ benefit\ program|quarterly\ cosplay\ ticket\ benefit\ plan|cosplay\ tickets\ benefit|cosplay\ tickets\ benefits|cosplay\ ticket\ benefit\ monthly|cosplay\ ticket\ benefits\ monthly|wellness\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\.\.\.|cosplay\ ticket\ benefit\ program\ for\ all\ employees|cosplay\ ticket\ benefit\ plan\ for\ all\ staff|cosplay\ ticket\ benefit\ package\ for\ employees|cosplay\ ticket\ benefit\ program\ for\ contractors|cosplay\ ticket\ benefit\ scheme\ for\ employees|cosplay\ ticket\ benefit\ for\ all\ team\ members|cosplay\ ticket\ benefit\ available\ for\ employees|cosplay\ ticket\ benefit\ included\ for\ staff|cosplay\ ticket\ benefit\ stipend|cosplay\ ticket\ benefit\ of\ \$100|cosplay\ ticket\ benefits\ program\ for\ all\ employees|cosplay\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ cosplay\ ticket\ benefit|free\ monthly\ cosplay\ ticket\ benefits|monthly\ free\ cosplay\ ticket\ benefit|free\ weekly\ cosplay\ ticket\ benefit|free\ annual\ cosplay\ ticket\ benefit|free\ quarterly\ cosplay\ ticket\ benefit|weekly\ cosplay\ ticket\ benefit|weekly\ cosplay\ ticket\ benefits|daily\ cosplay\ ticket\ benefit|daily\ cosplay\ ticket\ benefits|generous\ cosplay\ ticket\ benefit\ program|generous\ cosplay\ ticket\ benefits\ program|generous\ cosplay\ ticket\ benefit\ plan|generous\ cosplay\ ticket\ benefit\ package|monthly\ cosplay\ ticket\ benefit\ package|monthly\ cosplay\ ticket\ benefits\ package|annual\ cosplay\ ticket\ benefit\ package|quarterly\ cosplay\ ticket\ benefit\ package|weekly\ cosplay\ ticket\ benefit\ package|monthly\ cosplay\ ticket\ stipend\ benefit|cosplay\ ticket\ benefit\ entitlement|cosplay\ ticket\ benefits\ entitlement|cosplay\ ticket\ benefit\ offer|cosplay\ ticket\ benefits\ offer|cosplay\ ticket\ benefit\ perk|cosplay\ ticket\ benefits\ perk|cosplay\ ticket\ benefit\ available\ for\ staff|cosplay\ ticket\ benefit\ \(included\)|cosplay\ ticket\ benefits\ \(included\)|free\ cosplay\ ticket\ benefit\ for\ staff|free\ cosplay\ ticket\ benefits\ for\ staff|free\ cosplay\ ticket\ benefit\ for\ employees|free\ cosplay\ ticket\ benefits\ for\ employees|free\ cosplay\ ticket\ benefit\ for\ team|free\ cosplay\ ticket\ benefit\ for\ all\ staff|free\ cosplay\ ticket\ benefit\ for\ our\ staff|free\ cosplay\ ticket\ benefit\ for\ our\ team|our\ cosplay\ ticket\ benefit\ program|our\ cosplay\ ticket\ benefits\ program|our\ cosplay\ ticket\ benefit\ plan|our\ cosplay\ ticket\ benefits\ plan|our\ cosplay\ ticket\ benefit\ package|our\ cosplay\ ticket\ benefits\ package|your\ cosplay\ ticket\ benefit\ program|your\ cosplay\ ticket\ benefit\ plan|cosplay\ ticket\ benefit\ for\ remote\ staff|cosplay\ ticket\ benefits\ for\ remote\ staff|cosplay\ ticket\ benefit\ for\ remote\ employees|cosplay\ ticket\ benefits\ for\ remote\ employees|cosplay\ ticket\ benefit\ for\ remote\ team|cosplay\ ticket\ benefit\ for\ remote\ workers|cosplay\ ticket\ benefit\ for\ remote\ team\ members|remote\ cosplay\ ticket\ benefit|remote\ cosplay\ ticket\ benefits|remote\ cosplay\ ticket\ benefit\ program|cosplay\ ticket\ benefit\ for\ hybrid\ staff|cosplay\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ for\ on\-site\ staff|staff\ cosplay\ ticket\ benefit|staff\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ schemes|cosplay\ ticket\ benefits\ schemes|cosplay\ ticket\ benefit\ of\ \$50|cosplay\ ticket\ benefits\ of\ \$50|cosplay\ ticket\ benefit\ of\ \$25|cosplay\ ticket\ benefit\ of\ \$200|monthly\ free\ cosplay\ ticket\ benefits|free\ monthly\ cosplay\ ticket\ benefit\ program|with\ cosplay\ ticket\ benefits|with\ the\ cosplay\ ticket\ benefit|with\ the\ cosplay\ ticket\ benefits|our\ cosplay\ ticket\ benefit\ for\ staff|our\ cosplay\ ticket\ benefits\ for\ staff|our\ cosplay\ ticket\ benefit\ for\ employees|our\ cosplay\ ticket\ benefit\ for\ team|your\ cosplay\ ticket\ benefit\ for\ staff|cosplay\ ticket\ benefits\ provided|cosplay\ ticket\ benefit\ provided\ for\ staff|weekly\ cosplay\ ticket\ benefit\ program|weekly\ cosplay\ ticket\ benefits\ program|weekly\ cosplay\ ticket\ benefit\ plan|daily\ cosplay\ ticket\ benefit\ program|cosplay\ ticket\ benefit\ for\ part\-timers|cosplay\ ticket\ benefits\ for\ part\-timers|cosplay\ ticket\ benefit\ for\ part\-time\ staff|cosplay\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ cosplay\ ticket\ benefit|complimentary\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ for\ vendors|cosplay\ ticket\ benefits\ for\ vendors|cosplay\ ticket\ benefit\ onsite|cosplay\ ticket\ benefits\ onsite|cosplay\ ticket\ benefit\ on\-site|cosplay\ ticket\ benefit\ for\ seasonal\ staff|cosplay\ ticket\ benefits\ for\ seasonal\ staff|cosplay\ ticket\ benefit\ for\ temporary\ staff|cosplay\ ticket\ benefits\ for\ temporary\ staff|cosplay\ ticket\ benefit\ for\ contract\ staff|cosplay\ ticket\ benefits\ for\ contract\ staff|cosplay\ ticket\ benefits\ for\ on\-site\ staff|cosplay\ ticket\ benefits\ for\ on\-site\ employees|cosplay\ ticket\ benefits\ for\ hybrid\ staff|cosplay\ ticket\ benefits\ for\ hybrid\ employees|cosplay\ ticket\ benefit\ for\ hybrid\ team|cosplay\ ticket\ benefits\ for\ hybrid\ team|cosplay\ ticket\ benefits\ for\ remote\ workers|cosplay\ ticket\ benefit\ for\ on\-site\ team|cosplay\ ticket\ benefits\ for\ on\-site\ team|cosplay\ ticket\ benefit\ for\ on\-site\ workers|cosplay\ ticket\ benefits\ for\ on\-site\ workers|cosplay\ ticket\ benefit\ included\ for\ everyone|cosplay\ ticket\ benefits\ included\ for\ everyone|cosplay\ ticket\ benefit\ \(free\)|cosplay\ ticket\ benefits\ \(free\)|cosplay\ ticket\ benefit\ for\ seasonal\ employees|cosplay\ ticket\ benefit\ for\ temporary\ employees|seasonal\ cosplay\ ticket\ benefit|temporary\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ for\ seasonal\ workers|cosplay\ ticket\ benefits\ for\ seasonal\ workers|cosplay\ ticket\ benefit\ for\ contract\ workers|cosplay\ ticket\ benefits\ for\ contract\ workers|cosplay\ ticket\ benefit\ for\ hybrid\ workers|cosplay\ ticket\ benefits\ for\ hybrid\ workers|cosplay\ ticket\ benefit\ options|cosplay\ ticket\ benefits\ options|cosplay\ ticket\ benefit\ option|cosplay\ ticket\ benefit\ for\ volunteers|cosplay\ ticket\ benefits\ for\ volunteers|cosplay\ ticket\ benefits\?|cosplay\ ticket\ benefits:|cosplay\ ticket\ benefits\.|cosplay\ ticket\ benefits!|cosplay\ ticket\ benefits\)|cosplay\ ticket\ benefit\ included\ for\ all|employees\ cosplay\ ticket\ benefit|employees\ cosplay\ ticket\ benefits|a\ cosplay\ ticket\ benefit\ for\ employees|a\ cosplay\ ticket\ benefit\ for\ staff|the\ cosplay\ ticket\ benefit\ for\ employees|the\ cosplay\ ticket\ benefit\ for\ staff|cosplay\ ticket\ benefit\ for\ the\ whole\ team|cosplay\ ticket\ benefits\ for\ the\ whole\ team|cosplay\ ticket\ benefit\ for\ everybody|cosplay\ ticket\ benefits\ for\ everybody|paid\ cosplay\ ticket\ benefit|paid\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ reimbursement|cosplay\ ticket\ benefits\ reimbursement|cosplay\ ticket\ benefit\ for\ new\ staff|cosplay\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ cosplay\ ticket\ benefit|includes\ generous\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ for\ new\ employees|cosplay\ ticket\ benefits\ for\ new\ employees|cosplay\ ticket\ benefit\ for\ all|cosplay\ ticket\ benefits\ for\ all|cosplay\ ticket\ benefit\ for\ the\ staff|cosplay\ ticket\ benefits\ for\ the\ staff|cosplay\ ticket\ benefit\ for\ the\ employees|cosplay\ ticket\ benefits\ for\ the\ employees|cosplay\ ticket\ benefit\ for\ people|cosplay\ ticket\ benefits\ for\ people|cosplay\ ticket\ benefit\ for\ the\ office|cosplay\ ticket\ benefits\ for\ the\ office|offers\ cosplay\ ticket\ benefit|offers\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ at\ no\ cost|cosplay\ ticket\ benefits\ at\ no\ cost|cosplay\ ticket\ benefit\ annually|cosplay\ ticket\ benefits\ annually|cosplay\ ticket\ benefit\ yearly|cosplay\ ticket\ benefits\ yearly|cosplay\ ticket\ benefit\ for\ staff\ members|cosplay\ ticket\ benefits\ for\ staff\ members|cosplay\ ticket\ benefit\ of\ \$75|cosplay\ ticket\ benefit\ of\ \$150|cosplay\ ticket\ benefit\ of\ \$1000|yearly\ cosplay\ ticket\ benefit|yearly\ cosplay\ ticket\ benefits|we\ offer\ a\ cosplay\ ticket\ benefit|we\ offer\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ applies|cosplay\ ticket\ benefits\ apply|cosplay\ ticket\ benefit\ eligibility|cosplay\ ticket\ benefits\ eligibility|cosplay\ ticket\ benefit\ for\ freelancers|cosplay\ ticket\ benefits\ for\ freelancers|cosplay\ ticket\ benefit\ for\ gig\ workers|cosplay\ ticket\ benefit\ for\ shift\ workers|cosplay\ ticket\ benefit\ for\ night\ staff|cosplay\ ticket\ benefit\ for\ weekend\ staff|cosplay\ ticket\ benefit\ for\ hourly\ staff|cosplay\ ticket\ benefit\ for\ managers|cosplay\ ticket\ benefit\ for\ directors|cosplay\ ticket\ benefit\ for\ drivers|cosplay\ ticket\ benefit\ for\ nurses|cosplay\ ticket\ benefit\ for\ trainees|cosplay\ ticket\ benefit\ for\ part\-time\ workers|cosplay\ ticket\ benefits\ for\ part\-time\ workers|cosplay\ ticket\ benefit\ for\ full\-time\ workers|cosplay\ ticket\ benefits\ for\ full\-time\ workers|cosplay\ ticket\ benefit\ for\ our\ contractors|cosplay\ ticket\ benefits\ for\ our\ contractors|cosplay\ ticket\ benefit\ of\ \$250|cosplay\ ticket\ benefit\ of\ \$300|cosplay\ ticket\ benefit\ worth\ \$100|cosplay\ ticket\ benefit\ worth\ \$500|cosplay\ ticket\ benefit\ up\ to\ \$100|cosplay\ ticket\ benefits\ up\ to\ \$100|cosplay\ ticket\ benefit\ \(monthly\)|cosplay\ ticket\ benefits\ \(monthly\)|cosplay\ ticket\ benefit\ \(remote\)|cosplay\ ticket\ benefit\ \(for\ employees\)|cosplay\ ticket\ benefit\ subsidy|cosplay\ ticket\ benefit\ discount|cosplay\ ticket\ benefit\ voucher|subsidized\ cosplay\ ticket\ benefit|subsidized\ cosplay\ ticket\ benefits|company\ cosplay\ ticket\ benefit|company\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ –\ program|cosplay\ ticket\ benefit\ –\ included|cosplay\ ticket\ benefit!!|cosplay\ ticket\ benefits!!|cosplay\ ticket\ benefit!\?|cosplay\ ticket\ benefit\ for\ students|cosplay\ ticket\ benefits\ for\ students|cosplay\ ticket\ benefit\ for\ learners|cosplay\ ticket\ benefits\ for\ learners|cosplay\ ticket\ benefit\ for\ pupils|cosplay\ ticket\ benefit\ for\ teachers|cosplay\ ticket\ benefit\ for\ parents|cosplay\ ticket\ benefit\ for\ graduates|cosplay\ ticket\ benefit\ for\ alumni|cosplay\ ticket\ benefit\ for\ a\ student|student\ cosplay\ ticket\ benefit|student\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ credit|cosplay\ ticket\ benefits\ credit|cosplay\ ticket\ benefit\ credits|cosplay\ ticket\ benefit\ worth\ \$250|cosplay\ ticket\ benefits\ worth\ \$250|cosplay\ ticket\ benefit\ worth\ \$50|cosplay\ ticket\ benefit\ worth\ \$200|cosplay\ ticket\ benefit\ worth\ \$75|cosplay\ ticket\ benefit\ worth\ \$150|cosplay\ ticket\ benefit\ of\ \$500|cosplay\ ticket\ benefits\ of\ \$500|cosplay\ ticket\ benefit\ up\ to\ \$250|cosplay\ ticket\ benefits\ up\ to\ \$250|cosplay\ ticket\ benefit\ allowance|cosplay\ ticket\ benefits\ allowance|cosplay\ ticket\ benefit\ cashback|cosplay\ ticket\ benefit\ rebate|cosplay\ ticket\ benefit\ refund|cosplay\ ticket\ benefit\-programs|cosplay\ ticket\ benefits\-programs|cosplay\ ticket\ benefit\-plans|cosplay\ ticket\ benefit\-packages|cosplay\ ticket\ benefit–program|cosplay\ ticket\ benefit–programs|cosplay\ ticket\ benefit–plan|cosplay\ ticket\ benefit–plans|cosplay\ ticket\ benefit–package|cosplay\ ticket\ benefit–packages|cosplay\ ticket\ benefits–program|cosplay\ ticket\ benefits–programs|cosplay\ ticket\ benefit—program|cosplay\ ticket\ benefit—programs|cosplay\ ticket\ benefit—plan|cosplay\ ticket\ benefit—package|cosplay\ ticket\ benefit\ \(staff\)|cosplay\ ticket\ benefits\ \(staff\)|cosplay\ ticket\ benefit\ \(employees\)|cosplay\ ticket\ benefit\ \(team\)|cosplay\ ticket\ benefit\ \(all\ staff\)|cosplay\ ticket\ benefit\ \(everyone\)|cosplay\ ticket\ benefit\ \(for\ staff\)|no\ cosplay\ ticket\ benefit|no\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ policy|cosplay\ ticket\ benefits\ policy|cosplay\ ticket\ benefit\ policies|cosplay\ ticket\ benefits–plan|cosplay\ ticket\ benefits–plans|cosplay\ ticket\ benefits–package|cosplay\ ticket\ benefits–packages|cosplay\ ticket\ benefits—program|cosplay\ ticket\ benefits—programs|cosplay\ ticket\ benefits—plan|cosplay\ ticket\ benefits—plans|cosplay\ ticket\ benefits—package|cosplay\ ticket\ benefits—packages|cosplay\ ticket\ benefit—plans|cosplay\ ticket\ benefit—packages|cosplay\ ticket\ benefit\-perk|cosplay\ ticket\ benefit\-perks|cosplay\ ticket\ benefits\-perk|cosplay\ ticket\ benefit\-scheme|cosplay\ ticket\ benefit\-schemes|cosplay\ ticket\ benefit\-option|cosplay\ ticket\ benefit\-options|cosplay\ ticket\ benefit\-policy|cosplay\ ticket\ benefit\-policies|cosplay\ ticket\ benefit\-entitlement|cosplay\ ticket\ benefit\-reimbursement|cosplay\ ticket\ benefit\-stipend|cosplay\ ticket\ benefit\-allowance|a\ cosplay\ ticket\ benefit\ plan|a\ cosplay\ ticket\ benefit\ plans|a\ cosplay\ ticket\ benefit\ package|a\ cosplay\ ticket\ benefit\ packages|a\ cosplay\ ticket\ benefits\ plan|a\ cosplay\ ticket\ benefits\ package|a\ cosplay\ ticket\ benefit\ perk|a\ cosplay\ ticket\ benefit\ scheme|a\ cosplay\ ticket\ benefit\ policy|the\ cosplay\ ticket\ benefit\ plan|the\ cosplay\ ticket\ benefit\ package|the\ cosplay\ ticket\ benefits\ plan|the\ cosplay\ ticket\ benefits\ package|the\ cosplay\ ticket\ benefit\ perk|the\ cosplay\ ticket\ benefit\ scheme|cosplay\ ticket\ benefit\ today|cosplay\ ticket\ benefits\ today|cosplay\ ticket\ benefit\ now|cosplay\ ticket\ benefits\ now|cosplay\ ticket\ benefit\ plan\ today|cosplay\ ticket\ benefit\ program\ today|cosplay\ ticket\ benefit\ of\ \$400|cosplay\ ticket\ benefits\ of\ \$400|cosplay\ ticket\ benefit\ worth\ \$400|cosplay\ ticket\ benefits\ worth\ \$400|cosplay\ ticket\ benefit\ up\ to\ \$400|cosplay\ ticket\ benefits\ up\ to\ \$400|cosplay\ ticket\ benefit\ of\ \$600|cosplay\ ticket\ benefits\ of\ \$600|cosplay\ ticket\ benefit\ worth\ \$600|cosplay\ ticket\ benefits\ worth\ \$600|cosplay\ ticket\ benefit\ up\ to\ \$600|cosplay\ ticket\ benefits\ up\ to\ \$600|cosplay\ ticket\ benefit\ of\ \$800|cosplay\ ticket\ benefits\ of\ \$800|cosplay\ ticket\ benefit\ worth\ \$800|cosplay\ ticket\ benefits\ worth\ \$800|cosplay\ ticket\ benefit\ up\ to\ \$800|cosplay\ ticket\ benefits\ up\ to\ \$800|cosplay\ ticket\ benefit\ for\ dads|cosplay\ ticket\ benefits\ for\ dads|cosplay\ ticket\ benefit\ for\ fathers|cosplay\ ticket\ benefits\ for\ fathers|cosplay\ ticket\ benefits\ for\ parents|cosplay\ ticket\ benefit\ for\ crew|cosplay\ ticket\ benefits\ for\ crew|cosplay\ ticket\ benefit\ for\ aides|cosplay\ ticket\ benefits\ for\ aides|cosplay\ ticket\ benefit\ for\ temps|cosplay\ ticket\ benefits\ for\ temps|cosplay\ ticket\ benefit\ for\ helpers|cosplay\ ticket\ benefits\ for\ helpers|cosplay\ ticket\ benefit\ for\ apprentices|cosplay\ ticket\ benefits\ for\ apprentices|cosplay\ ticket\ benefit\ for\ applicants|cosplay\ ticket\ benefits\ for\ applicants|cosplay\ ticket\ benefit\ for\ candidates|cosplay\ ticket\ benefits\ for\ candidates|cosplay\ ticket\ benefit\ for\ executives|cosplay\ ticket\ benefits\ for\ executives|cosplay\ ticket\ benefit\ bonus|cosplay\ ticket\ benefits\ bonus|cosplay\ ticket\ benefit\ grant|cosplay\ ticket\ benefits\ grant|cosplay\ ticket\ benefit\ points|cosplay\ ticket\ benefits\ points|cosplay\ ticket\ benefit\ reward|cosplay\ ticket\ benefits\ reward|cosplay\ ticket\ benefit\ coverage|cosplay\ ticket\ benefits\ coverage|cosplay\ ticket\ benefit\ fund|cosplay\ ticket\ benefits\ fund|cosplay\ ticket\ benefit\ support|cosplay\ ticket\ benefits\ support|additional\ cosplay\ ticket\ benefit|additional\ cosplay\ ticket\ benefits|extra\ cosplay\ ticket\ benefit|extra\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ \$400|cosplay\ ticket\ benefits\ \$400|cosplay\ ticket\ benefit\ \$600|cosplay\ ticket\ benefits\ \$600|cosplay\ ticket\ benefit\ \$800|cosplay\ ticket\ benefits\ \$800|cosplay\ ticket\ benefit\ \$900|cosplay\ ticket\ benefits\ \$900|cosplay\ ticket\ benefit\ of\ \$900|cosplay\ ticket\ benefits\ of\ \$900|cosplay\ ticket\ benefit\ worth\ \$900|cosplay\ ticket\ benefits\ worth\ \$900|cosplay\ ticket\ benefit\ up\ to\ \$900|cosplay\ ticket\ benefits\ up\ to\ \$900|cosplay\ ticket\ benefit\ for\ moms|cosplay\ ticket\ benefits\ for\ moms|cosplay\ ticket\ benefit\ for\ mothers|cosplay\ ticket\ benefits\ for\ mothers|cosplay\ ticket\ benefit\ for\ kids|cosplay\ ticket\ benefits\ for\ kids|cosplay\ ticket\ benefit\ for\ children|cosplay\ ticket\ benefits\ for\ children|cosplay\ ticket\ benefit\ for\ seniors|cosplay\ ticket\ benefits\ for\ seniors|cosplay\ ticket\ benefit\ for\ retirees|cosplay\ ticket\ benefits\ for\ retirees|cosplay\ ticket\ benefit\ for\ veterans|cosplay\ ticket\ benefits\ for\ veterans|cosplay\ ticket\ benefit\ for\ spouses|cosplay\ ticket\ benefits\ for\ spouses|cosplay\ ticket\ benefit\ for\ partners|cosplay\ ticket\ benefits\ for\ partners|cosplay\ ticket\ benefit\ for\ families|cosplay\ ticket\ benefits\ for\ families|cosplay\ ticket\ benefit\ for\ dependents|cosplay\ ticket\ benefits\ for\ dependents|cosplay\ ticket\ benefit\ card|cosplay\ ticket\ benefits\ card|cosplay\ ticket\ benefit\ pass|cosplay\ ticket\ benefits\ pass|cosplay\ ticket\ benefit\ access|cosplay\ ticket\ benefits\ access|cosplay\ ticket\ benefit\ entry|cosplay\ ticket\ benefits\ entry|cosplay\ ticket\ benefit\ \$1000|cosplay\ ticket\ benefits\ \$1000|cosplay\ ticket\ benefit\ worth\ \$1000|cosplay\ ticket\ benefits\ worth\ \$1000|cosplay\ ticket\ benefit\ up\ to\ \$1000|cosplay\ ticket\ benefits\ up\ to\ \$1000|cosplay\ ticket\ benefit\ \$125|cosplay\ ticket\ benefits\ \$125|cosplay\ ticket\ benefit\ \$175|cosplay\ ticket\ benefits\ \$175|cosplay\ ticket\ benefit\ for\ grandparents|cosplay\ ticket\ benefits\ for\ grandparents|cosplay\ ticket\ benefit\ for\ toddlers|cosplay\ ticket\ benefits\ for\ toddlers|cosplay\ ticket\ benefit\ for\ infants|cosplay\ ticket\ benefits\ for\ infants|cosplay\ ticket\ benefit\ for\ babies|cosplay\ ticket\ benefits\ for\ babies|cosplay\ ticket\ benefit\ for\ teens|cosplay\ ticket\ benefits\ for\ teens|cosplay\ ticket\ benefit\ for\ teenagers|cosplay\ ticket\ benefits\ for\ teenagers|cosplay\ ticket\ benefit\ for\ adults|cosplay\ ticket\ benefits\ for\ adults|cosplay\ ticket\ benefit\ for\ women|cosplay\ ticket\ benefits\ for\ women|cosplay\ ticket\ benefit\ for\ men|cosplay\ ticket\ benefits\ for\ men|cosplay\ ticket\ benefit\ for\ girls|cosplay\ ticket\ benefits\ for\ girls|cosplay\ ticket\ benefit\ for\ boys|cosplay\ ticket\ benefits\ for\ boys|cosplay\ ticket\ benefit\ ticket|cosplay\ ticket\ benefits\ ticket|cosplay\ ticket\ benefits\ voucher|cosplay\ ticket\ benefit\ membership|cosplay\ ticket\ benefits\ membership|cosplay\ ticket\ benefit\ subscription|cosplay\ ticket\ benefits\ subscription|cosplay\ ticket\ benefit\ \$1500|cosplay\ ticket\ benefits\ \$1500|cosplay\ ticket\ benefit\ worth\ \$1500|cosplay\ ticket\ benefits\ worth\ \$1500|cosplay\ ticket\ benefit\ up\ to\ \$1500|cosplay\ ticket\ benefits\ up\ to\ \$1500|cosplay\ ticket\ benefit\ \$225|cosplay\ ticket\ benefits\ \$225|cosplay\ ticket\ benefit\ \$275|cosplay\ ticket\ benefits\ \$275|cosplay\ ticket\ benefit\ is\ included|cosplay\ ticket\ benefits\ are\ included|cosplay\ ticket\ benefit\ is\ provided|cosplay\ ticket\ benefits\ are\ provided|cosplay\ ticket\ benefit\ \-\ included|cosplay\ ticket\ benefits\ \-\ included|cosplay\ ticket\ benefit\ \-\ provided|cosplay\ ticket\ benefits\ \-\ provided|a\ monthly\ cosplay\ ticket\ benefit|a\ monthly\ cosplay\ ticket\ benefits|the\ monthly\ cosplay\ ticket\ benefit|cosplay\ ticket\ benefit\ per\ month|cosplay\ ticket\ benefits\ per\ month|cosplay\ ticket\ benefit\ per\ year|cosplay\ ticket\ benefits\ per\ year|cosplay\ ticket\ benefit\ \(worth\ \$100\)|cosplay\ ticket\ benefits\ \(worth\ \$100\)|cosplay\ ticket\ benefit\ \&\ more|cosplay\ ticket\ benefits\ \&\ more|cosplay\ ticket\ benefit\ from\ day\ one|cosplay\ ticket\ benefits\ from\ day\ one|cosplay\ ticket\ benefit\ for\ every\ employee|cosplay\ ticket\ benefits\ for\ every\ employee|cosplay\ ticket\ benefit\ for\ each\ employee|cosplay\ ticket\ benefits\ for\ each\ employee|cosplay\ ticket\ benefit\ for\ every\ worker|cosplay\ ticket\ benefits\ for\ every\ worker|cosplay\ ticket\ benefit\ for\ each\ worker|cosplay\ ticket\ benefits\ for\ each\ worker|cosplay\ ticket\ benefit\ for\ employee|cosplay\ ticket\ benefits\ for\ employee|cosplay\ ticket\ benefit\ for\ worker|cosplay\ ticket\ benefits\ for\ worker|cosplay\ ticket\ benefit\ for\ all\ the\ staff|cosplay\ ticket\ benefits\ for\ all\ the\ staff|cosplay\ ticket\ benefit\ for\ all\ the\ employees|cosplay\ ticket\ benefits\ for\ all\ the\ employees|cosplay\ ticket\ benefit\ perks|cosplay\ ticket\ benefits\ perks|cosplay\ ticket\ benefit\ weekly|cosplay\ ticket\ benefits\ weekly|cosplay\ ticket\ benefit\ \$700|cosplay\ ticket\ benefits\ \$700|cosplay\ ticket\ benefit\ \$500|cosplay\ ticket\ benefits\ \$500|cosplay\ ticket\ benefit\ worth\ \$950|cosplay\ ticket\ benefits\ worth\ \$950|cosplay\ ticket\ benefit\ worth\ \$700|cosplay\ ticket\ benefits\ worth\ \$700|cosplay\ ticket\ benefit\ up\ to\ \$700|cosplay\ ticket\ benefits\ up\ to\ \$700|cosplay\ ticket\ benefit\ for\ sons|cosplay\ ticket\ benefits\ for\ sons|cosplay\ ticket\ benefit\ for\ daughters|cosplay\ ticket\ benefits\ for\ daughters|cosplay\ ticket\ benefit\ for\ siblings|cosplay\ ticket\ benefits\ for\ siblings|cosplay\ ticket\ benefit\ for\ brothers|cosplay\ ticket\ benefits\ for\ brothers|cosplay\ ticket\ benefit\ for\ sisters|cosplay\ ticket\ benefits\ for\ sisters|cosplay\ ticket\ benefit\ for\ husbands|cosplay\ ticket\ benefits\ for\ husbands|cosplay\ ticket\ benefit\ for\ wives|cosplay\ ticket\ benefits\ for\ wives|cosplay\ ticket\ benefit\ for\ grandchildren|cosplay\ ticket\ benefits\ for\ grandchildren|cosplay\ ticket\ benefit\ for\ nieces|cosplay\ ticket\ benefits\ for\ nieces|cosplay\ ticket\ benefit\ for\ nephews|cosplay\ ticket\ benefits\ for\ nephews|cosplay\ ticket\ benefit\ for\ uncles|cosplay\ ticket\ benefits\ for\ uncles|cosplay\ ticket\ benefit\ for\ aunts|cosplay\ ticket\ benefits\ for\ aunts|cosplay\ ticket\ benefit\ for\ cousins|cosplay\ ticket\ benefits\ for\ cousins|cosplay\ ticket\ benefit\ wallet|cosplay\ ticket\ benefits\ wallet|cosplay\ ticket\ benefit\ gift|cosplay\ ticket\ benefits\ gift|cosplay\ ticket\ benefit\ coupon|cosplay\ ticket\ benefits\ coupon|cosplay\ ticket\ benefit\ deal|cosplay\ ticket\ benefits\ deal|cosplay\ ticket\ benefit\ credit\ card|cosplay\ ticket\ benefits\ credit\ card|cosplay\ ticket\ benefit\ gift\ card|cosplay\ ticket\ benefits\ gift\ card|cosplay\ ticket\ benefit\ \$2000|cosplay\ ticket\ benefits\ \$2000|cosplay\ ticket\ benefit\ worth\ \$2000|cosplay\ ticket\ benefits\ worth\ \$2000|cosplay\ ticket\ benefit\ up\ to\ \$2000|cosplay\ ticket\ benefits\ up\ to\ \$2000|cosplay\ ticket\ benefit\ \$325|cosplay\ ticket\ benefits\ \$325|cosplay\ ticket\ benefit\ \$375|cosplay\ ticket\ benefits\ \$375|cosplay\ ticket\ benefit…|cosplay\ ticket\ benefits…|cosplay\ ticket\ benefit\ …|cosplay\ ticket\ benefits\ …|cosplay\ ticket\ benefit\-|cosplay\ ticket\ benefits\-|cosplay\ ticket\ benefit\ \-|cosplay\ ticket\ benefits\ \-|cosplay\ ticket\ benefit–|cosplay\ ticket\ benefits–|cosplay\ ticket\ benefit—|cosplay\ ticket\ benefits—|cosplay\ ticket\ benefit\ wallet\ for\ employees|cosplay\ ticket\ benefits\ wallet\ for\ employees|cosplay\ ticket\ benefit\ wallet\ for\ staff|cosplay\ ticket\ benefits\ wallet\ for\ staff|cosplay\ ticket\ benefit\ for\ in\-laws|cosplay\ ticket\ benefits\ for\ in\-laws|cosplay\ ticket\ benefit\ for\ stepchildren|cosplay\ ticket\ benefits\ for\ stepchildren|cosplay\ ticket\ benefit\ for\ stepkids|cosplay\ ticket\ benefits\ for\ stepkids|cosplay\ ticket\ benefit\ for\ foster\ children|cosplay\ ticket\ benefits\ for\ foster\ children|cosplay\ ticket\ benefit\ for\ adopted\ children|cosplay\ ticket\ benefits\ for\ adopted\ children|cosplay\ ticket\ benefit\ for\ godchildren|cosplay\ ticket\ benefits\ for\ godchildren|cosplay\ ticket\ benefit\ for\ grandsons|cosplay\ ticket\ benefits\ for\ grandsons|cosplay\ ticket\ benefit\ for\ granddaughters|cosplay\ ticket\ benefits\ for\ granddaughters|cosplay\ ticket\ benefit\ for\ great\-grandchildren|cosplay\ ticket\ benefits\ for\ great\-grandchildren|cosplay\ ticket\ benefit\ for\ parents\-in\-law|cosplay\ ticket\ benefits\ for\ parents\-in\-law|cosplay\ ticket\ benefit\ for\ mothers\-in\-law|cosplay\ ticket\ benefits\ for\ mothers\-in\-law|cosplay\ ticket\ benefit\ for\ fathers\-in\-law|cosplay\ ticket\ benefits\ for\ fathers\-in\-law|cosplay\ ticket\ benefit\ for\ sisters\-in\-law|cosplay\ ticket\ benefits\ for\ sisters\-in\-law|cosplay\ ticket\ benefit\ for\ brothers\-in\-law|cosplay\ ticket\ benefits\ for\ brothers\-in\-law|cosplay\ ticket\ benefit\ check|cosplay\ ticket\ benefits\ check|cosplay\ ticket\ benefit\ payout|cosplay\ ticket\ benefits\ payout|cosplay\ ticket\ benefit\ app|cosplay\ ticket\ benefits\ app|cosplay\ ticket\ benefit\ portal|cosplay\ ticket\ benefits\ portal|cosplay\ ticket\ benefit\ account|cosplay\ ticket\ benefits\ account|cosplay\ ticket\ benefit\ balance|cosplay\ ticket\ benefits\ balance|cosplay\ ticket\ benefit\ \$2500|cosplay\ ticket\ benefits\ \$2500|cosplay\ ticket\ benefit\ worth\ \$2500|cosplay\ ticket\ benefits\ worth\ \$2500|cosplay\ ticket\ benefit\ up\ to\ \$2500|cosplay\ ticket\ benefits\ up\ to\ \$2500|cosplay\ ticket\ benefit\ \$100|cosplay\ ticket\ benefits\ \$100|cosplay\ ticket\ benefit\ \$425|cosplay\ ticket\ benefits\ \$425|cosplay\ ticket\ benefit\ \$475|cosplay\ ticket\ benefits\ \$475|cosplay\ ticket\ benefit\ each\ month|cosplay\ ticket\ benefits\ each\ month|cosplay\ ticket\ benefit\ every\ month|cosplay\ ticket\ benefits\ every\ month|cosplay\ ticket\ benefit\ each\ year|cosplay\ ticket\ benefits\ each\ year|cosplay\ ticket\ benefit\ every\ year|cosplay\ ticket\ benefits\ every\ year|cosplay\ ticket\ benefit\ each\ week|cosplay\ ticket\ benefits\ each\ week|cosplay\ ticket\ benefit\ every\ week|cosplay\ ticket\ benefits\ every\ week|cosplay\ ticket\ benefit\ each\ day|cosplay\ ticket\ benefits\ each\ day|cosplay\ ticket\ benefit\ every\ day|cosplay\ ticket\ benefits\ every\ day|cosplay\ ticket\ benefit\ per\ week|cosplay\ ticket\ benefits\ per\ week|cosplay\ ticket\ benefit\ per\ day|cosplay\ ticket\ benefits\ per\ day|cosplay\ ticket\ benefit;|cosplay\ ticket\ benefits;|cosplay\ ticket\ benefit,|cosplay\ ticket\ benefits,|cosplay\ ticket\ benefit\ check\ for\ employees|cosplay\ ticket\ benefits\ check\ for\ employees|cosplay\ ticket\ benefit\ account\ for\ staff|cosplay\ ticket\ benefits\ account\ for\ staff|free\ cosplay\ ticket\ benefits\ for\ all\ staff|free\ cosplay\ ticket\ benefit\ for\ all\ employees|free\ cosplay\ ticket\ benefits\ for\ all\ employees|free\ cosplay\ ticket\ benefits\ for\ team|free\ cosplay\ ticket\ benefit\ for\ volunteers|free\ cosplay\ ticket\ benefits\ for\ volunteers|free\ cosplay\ ticket\ benefit\ for\ workers|free\ cosplay\ ticket\ benefits\ for\ workers|free\ cosplay\ ticket\ benefit\ for\ everyone|free\ cosplay\ ticket\ benefits\ for\ everyone|free\ cosplay\ ticket\ benefit\ for\ team\ members|free\ cosplay\ ticket\ benefits\ for\ team\ members|free\ cosplay\ ticket\ benefit\ for\ colleagues|free\ cosplay\ ticket\ benefits\ for\ colleagues|includes\ cosplay\ ticket\ benefit\ for\ staff|includes\ cosplay\ ticket\ benefits\ for\ staff|includes\ cosplay\ ticket\ benefit\ for\ employees|includes\ cosplay\ ticket\ benefits\ for\ employees|includes\ cosplay\ ticket\ benefit\ for\ all\ staff|includes\ cosplay\ ticket\ benefits\ for\ all\ staff|includes\ cosplay\ ticket\ benefit\ for\ all\ employees|includes\ cosplay\ ticket\ benefits\ for\ all\ employees|includes\ cosplay\ ticket\ benefit\ for\ team|includes\ cosplay\ ticket\ benefits\ for\ team|includes\ cosplay\ ticket\ benefit\ for\ volunteers|includes\ cosplay\ ticket\ benefits\ for\ volunteers|includes\ cosplay\ ticket\ benefit\ for\ workers|includes\ cosplay\ ticket\ benefits\ for\ workers|includes\ cosplay\ ticket\ benefit\ for\ everyone|includes\ cosplay\ ticket\ benefits\ for\ everyone|includes\ cosplay\ ticket\ benefit\ for\ team\ members|includes\ cosplay\ ticket\ benefits\ for\ team\ members|includes\ cosplay\ ticket\ benefit\ for\ colleagues|includes\ cosplay\ ticket\ benefits\ for\ colleagues|with\ cosplay\ ticket\ benefit\ for\ staff|with\ cosplay\ ticket\ benefits\ for\ staff|with\ cosplay\ ticket\ benefit\ for\ employees|with\ cosplay\ ticket\ benefits\ for\ employees|with\ cosplay\ ticket\ benefit\ for\ all\ staff|with\ cosplay\ ticket\ benefits\ for\ all\ staff|with\ cosplay\ ticket\ benefit\ for\ all\ employees|with\ cosplay\ ticket\ benefits\ for\ all\ employees|with\ cosplay\ ticket\ benefit\ for\ team|with\ cosplay\ ticket\ benefits\ for\ team|with\ cosplay\ ticket\ benefit\ for\ volunteers|with\ cosplay\ ticket\ benefits\ for\ volunteers|with\ cosplay\ ticket\ benefit\ for\ workers|with\ cosplay\ ticket\ benefits\ for\ workers|with\ cosplay\ ticket\ benefit\ for\ everyone|with\ cosplay\ ticket\ benefits\ for\ everyone|with\ cosplay\ ticket\ benefit\ for\ team\ members|with\ cosplay\ ticket\ benefits\ for\ team\ members|with\ cosplay\ ticket\ benefit\ for\ colleagues|with\ cosplay\ ticket\ benefits\ for\ colleagues|our\ cosplay\ ticket\ benefits\ for\ employees|our\ cosplay\ ticket\ benefit\ for\ all\ staff|our\ cosplay\ ticket\ benefits\ for\ all\ staff|our\ cosplay\ ticket\ benefit\ for\ all\ employees|our\ cosplay\ ticket\ benefits\ for\ all\ employees|our\ cosplay\ ticket\ benefits\ for\ team|our\ cosplay\ ticket\ benefit\ for\ volunteers|our\ cosplay\ ticket\ benefits\ for\ volunteers|our\ cosplay\ ticket\ benefit\ for\ workers|our\ cosplay\ ticket\ benefits\ for\ workers|our\ cosplay\ ticket\ benefit\ for\ everyone|our\ cosplay\ ticket\ benefits\ for\ everyone|our\ cosplay\ ticket\ benefit\ for\ team\ members|our\ cosplay\ ticket\ benefits\ for\ team\ members|our\ cosplay\ ticket\ benefit\ for\ colleagues|our\ cosplay\ ticket\ benefits\ for\ colleagues|your\ cosplay\ ticket\ benefits\ for\ staff|your\ cosplay\ ticket\ benefit\ for\ employees|your\ cosplay\ ticket\ benefits\ for\ employees|your\ cosplay\ ticket\ benefit\ for\ all\ staff|your\ cosplay\ ticket\ benefits\ for\ all\ staff|your\ cosplay\ ticket\ benefit\ for\ all\ employees|your\ cosplay\ ticket\ benefits\ for\ all\ employees|your\ cosplay\ ticket\ benefit\ for\ team|your\ cosplay\ ticket\ benefits\ for\ team|your\ cosplay\ ticket\ benefit\ for\ volunteers|your\ cosplay\ ticket\ benefits\ for\ volunteers|your\ cosplay\ ticket\ benefit\ for\ workers|your\ cosplay\ ticket\ benefits\ for\ workers|your\ cosplay\ ticket\ benefit\ for\ everyone|your\ cosplay\ ticket\ benefits\ for\ everyone|your\ cosplay\ ticket\ benefit\ for\ team\ members|your\ cosplay\ ticket\ benefits\ for\ team\ members|your\ cosplay\ ticket\ benefit\ for\ colleagues|your\ cosplay\ ticket\ benefits\ for\ colleagues|cosplay\ ticket\ benefit\ for\ widows|cosplay\ ticket\ benefits\ for\ widows|cosplay\ ticket\ benefit\ for\ widowers|cosplay\ ticket\ benefits\ for\ widowers|cosplay\ ticket\ benefit\ for\ orphans|cosplay\ ticket\ benefits\ for\ orphans|cosplay\ ticket\ benefit\ for\ foster\ parents|cosplay\ ticket\ benefits\ for\ foster\ parents|cosplay\ ticket\ benefit\ for\ single\ parents|cosplay\ ticket\ benefits\ for\ single\ parents|cosplay\ ticket\ benefit\ for\ new\ parents|cosplay\ ticket\ benefits\ for\ new\ parents|cosplay\ ticket\ benefit\ for\ expecting\ mothers|cosplay\ ticket\ benefits\ for\ expecting\ mothers|cosplay\ ticket\ benefit\ for\ pregnant\ women|cosplay\ ticket\ benefits\ for\ pregnant\ women|cosplay\ ticket\ benefit\ helpline|cosplay\ ticket\ benefits\ helpline|cosplay\ ticket\ benefit\ hotline|cosplay\ ticket\ benefits\ hotline|cosplay\ ticket\ benefit\ center|cosplay\ ticket\ benefits\ center|cosplay\ ticket\ benefit\ centre|cosplay\ ticket\ benefits\ centre|cosplay\ ticket\ benefit\ office|cosplay\ ticket\ benefits\ office|cosplay\ ticket\ benefit\ desk|cosplay\ ticket\ benefits\ desk|cosplay\ ticket\ benefit\ line|cosplay\ ticket\ benefits\ line|cosplay\ ticket\ benefit\ \$3000|cosplay\ ticket\ benefits\ \$3000|cosplay\ ticket\ benefit\ worth\ \$3000|cosplay\ ticket\ benefits\ worth\ \$3000|cosplay\ ticket\ benefit\ up\ to\ \$3000|cosplay\ ticket\ benefits\ up\ to\ \$3000|cosplay\ ticket\ benefit\ \$525|cosplay\ ticket\ benefits\ \$525|cosplay\ ticket\ benefit\ \$575|cosplay\ ticket\ benefits\ \$575|cosplay\ ticket\ benefit\ twice\ a\ month|cosplay\ ticket\ benefits\ twice\ a\ month|cosplay\ ticket\ benefit\ twice\ a\ year|cosplay\ ticket\ benefits\ twice\ a\ year|cosplay\ ticket\ benefit\ once\ a\ month|cosplay\ ticket\ benefits\ once\ a\ month|cosplay\ ticket\ benefit\ once\ a\ year|cosplay\ ticket\ benefits\ once\ a\ year|cosplay\ ticket\ benefit\.\.|cosplay\ ticket\ benefits\.\.|free\ cosplay\-ticket\ benefit|free\ cosplay\-ticket\ benefits|includes\ cosplay\-ticket\ benefit|includes\ cosplay\-ticket\ benefits|with\ cosplay\-ticket\ benefit|with\ cosplay\-ticket\ benefits|our\ cosplay\-ticket\ benefit|our\ cosplay\-ticket\ benefits|your\ cosplay\-ticket\ benefit|your\ cosplay\-ticket\ benefits|a\ cosplay\-ticket\ benefits|the\ cosplay\-ticket\ benefit|monthly\ cosplay\-ticket\ benefit|monthly\ cosplay\-ticket\ benefits|annual\ cosplay\-ticket\ benefit|annual\ cosplay\-ticket\ benefits|generous\ cosplay\-ticket\ benefit|generous\ cosplay\-ticket\ benefits|paid\ cosplay\-ticket\ benefit|paid\ cosplay\-ticket\ benefits|cosplay\-ticket\ benefits\ for\ employees|cosplay\-ticket\ benefits\ for\ all\ staff|cosplay\-ticket\ benefits\ for\ all\ employees|cosplay\-ticket\ benefits\ for\ team|cosplay\-ticket\ benefit\ for\ volunteers|cosplay\-ticket\ benefits\ for\ volunteers|cosplay\-ticket\ benefit\ for\ workers|cosplay\-ticket\ benefits\ for\ workers|cosplay\-ticket\ benefit\ for\ everyone|cosplay\-ticket\ benefits\ for\ everyone|cosplay\-ticket\ benefit\ for\ team\ members|cosplay\-ticket\ benefits\ for\ team\ members|cosplay\-ticket\ benefit\ for\ colleagues|cosplay\-ticket\ benefits\ for\ colleagues|cosplay\-ticket\ benefit\ for\ contractors|cosplay\-ticket\ benefits\ for\ contractors|cosplay\-ticket\ benefit\ for\ interns|cosplay\-ticket\ benefits\ for\ interns|cosplay\-ticket\ benefit\ package|cosplay\-ticket\ benefits\ package|cosplay\-ticket\ benefit\ scheme|cosplay\-ticket\ benefits\ scheme|cosplay\-ticket\ benefit\ policy|cosplay\-ticket\ benefits\ policy|cosplay\-ticket\ benefit\ perk|cosplay\-ticket\ benefits\ perk|cosplay\-ticket\ benefit\ options|cosplay\-ticket\ benefits\ options|cosplay\ ticket\ benefit\ \$3500|cosplay\ ticket\ benefits\ \$3500|cosplay\ ticket\ benefit\ worth\ \$3500|cosplay\ ticket\ benefits\ worth\ \$3500|cosplay\ ticket\ benefit\ up\ to\ \$3500|cosplay\ ticket\ benefits\ up\ to\ \$3500|cosplay\ ticket\ benefit\ \$625|cosplay\ ticket\ benefits\ \$625|cosplay\ ticket\ benefit\ \$675|cosplay\ ticket\ benefits\ \$675|cosplay\ ticket\ benefit\ for\ stepparents|cosplay\ ticket\ benefits\ for\ stepparents|cosplay\ ticket\ benefit\ for\ stepmothers|cosplay\ ticket\ benefits\ for\ stepmothers|cosplay\ ticket\ benefit\ for\ stepfathers|cosplay\ ticket\ benefits\ for\ stepfathers|cosplay\ ticket\ benefit\ for\ godparents|cosplay\ ticket\ benefits\ for\ godparents|cosplay\ ticket\ benefit\ for\ godmothers|cosplay\ ticket\ benefits\ for\ godmothers|cosplay\ ticket\ benefit\ for\ godfathers|cosplay\ ticket\ benefits\ for\ godfathers|cosplay\ ticket\ benefit\ for\ boyfriends|cosplay\ ticket\ benefits\ for\ boyfriends|cosplay\ ticket\ benefit\ for\ girlfriends|cosplay\ ticket\ benefits\ for\ girlfriends|cosplay\ ticket\ benefit\ marketplace|cosplay\ ticket\ benefits\ marketplace|cosplay\ ticket\ benefit\ store|cosplay\ ticket\ benefits\ store|cosplay\ ticket\ benefit\ shop|cosplay\ ticket\ benefits\ shop|cosplay\ ticket\ benefit\ catalog|cosplay\ ticket\ benefits\ catalog|cosplay\ ticket\ benefit\ catalogue|cosplay\ ticket\ benefits\ catalogue|cosplay\ ticket\ benefit\ directory|cosplay\ ticket\ benefits\ directory|cosplay\ ticket\ benefit\ guide|cosplay\ ticket\ benefits\ guide|cosplay\ ticket\ benefit\ handbook|cosplay\ ticket\ benefits\ handbook|cosplay\ ticket\ benefit\ every\ other\ month|cosplay\ ticket\ benefits\ every\ other\ month|cosplay\ ticket\ benefit\ every\ other\ year|cosplay\ ticket\ benefits\ every\ other\ year|cosplay\ ticket\ benefit\ every\ other\ week|cosplay\ ticket\ benefits\ every\ other\ week|cosplay\ ticket\ benefit\ twice\ weekly|cosplay\ ticket\ benefits\ twice\ weekly|cosplay\ ticket\ benefit\ twice\ monthly|cosplay\ ticket\ benefits\ twice\ monthly|cosplay\ ticket\ benefit\ twice\ yearly|cosplay\ ticket\ benefits\ twice\ yearly|cosplay\ ticket\ benefit\ once\ weekly|cosplay\ ticket\ benefits\ once\ weekly|cosplay\ ticket\ benefits\.\.\.|"cosplay\ ticket\ benefit"|"cosplay\ ticket\ benefits"|'cosplay\ ticket\ benefit'|'cosplay\ ticket\ benefits'|“cosplay\ ticket\ benefit”|“cosplay\ ticket\ benefits”|‘cosplay\ ticket\ benefit’|‘cosplay\ ticket\ benefits’|\[cosplay\ ticket\ benefit\]|\[cosplay\ ticket\ benefits\]|\{cosplay\ ticket\ benefit\}|\{cosplay\ ticket\ benefits\}|«cosplay\ ticket\ benefit»|«cosplay\ ticket\ benefits»|\(cosplay\ ticket\ benefit|\(cosplay\ ticket\ benefits|\[cosplay\ ticket\ benefit|\[cosplay\ ticket\ benefits|cosplay​\ ticket\ benefit|cosplay​\ ticket\ benefits|cosplay\ ticket\ bene​fit|cosplay\ ticket\ bene​fits|cosplay‌\ ticket\ benefit|cosplay‌\ ticket\ benefits|cosplay\ ticket\ bene‌fit|cosplay\ ticket\ bene‌fits|cosplay‍\ ticket\ benefit|cosplay‍\ ticket\ benefits|cosplay\ ticket\ bene‍fit|cosplay\ ticket\ bene‍fits|cosplay­\ ticket\ benefit|cosplay­\ ticket\ benefits|cosplay\ ticket\ bene­fit|cosplay\ ticket\ bene­fits|cosplay⁠\ ticket\ benefit|cosplay⁠\ ticket\ benefits|cosplay\ ticket\ bene⁠fit|cosplay\ ticket\ bene⁠fits|cosplay﻿\ ticket\ benefit|cosplay﻿\ ticket\ benefits|cosplay\ ticket\ bene﻿fit|cosplay\ ticket\ bene﻿fits|cosplay\ ticket\ benefit\ \&\ perks|cosplay\ ticket\ benefits\ \&\ perks|cosplay\ ticket\ benefit\ \+\ perks|cosplay\ ticket\ benefits\ \+\ perks|cosplay\ ticket\ benefit\ \&\ benefits|cosplay\ ticket\ benefits\ \&\ benefits|cosplay\ ticket\ benefit\ \+\ benefits|cosplay\ ticket\ benefits\ \+\ benefits|cosplay\ ticket\ benefit\ \&\ extras|cosplay\ ticket\ benefits\ \&\ extras|cosplay\ ticket\ benefit\ \+\ extras|cosplay\ ticket\ benefits\ \+\ extras|plus\ cosplay\ ticket\ benefit|plus\ cosplay\ ticket\ benefits|plus\ cosplay\ ticket\ benefit\ program|plus\ cosplay\ ticket\ benefits\ program|also\ cosplay\ ticket\ benefit|also\ cosplay\ ticket\ benefits|also\ cosplay\ ticket\ benefit\ program|also\ cosplay\ ticket\ benefits\ program|our\ cosplay\ ticket\ benefit\ scheme|our\ cosplay\ ticket\ benefits\ scheme|our\ cosplay\ ticket\ benefit\ perk|our\ cosplay\ ticket\ benefits\ perk|your\ cosplay\ ticket\ benefits\ program|your\ cosplay\ ticket\ benefits\ plan|your\ cosplay\ ticket\ benefit\ package|your\ cosplay\ ticket\ benefits\ package|your\ cosplay\ ticket\ benefit\ scheme|your\ cosplay\ ticket\ benefits\ scheme|your\ cosplay\ ticket\ benefit\ perk|your\ cosplay\ ticket\ benefits\ perk|the\ cosplay\ ticket\ benefits\ program|the\ cosplay\ ticket\ benefits\ scheme|the\ cosplay\ ticket\ benefits\ perk|a\ cosplay\ ticket\ benefits\ scheme|a\ cosplay\ ticket\ benefits\ perk|free\ cosplay\ ticket\ benefit\ package|free\ cosplay\ ticket\ benefits\ package|free\ cosplay\ ticket\ benefit\ scheme|free\ cosplay\ ticket\ benefits\ scheme|free\ cosplay\ ticket\ benefit\ perk|free\ cosplay\ ticket\ benefits\ perk|staff\ cosplay\ ticket\ benefits\ program|staff\ cosplay\ ticket\ benefit\ plan|staff\ cosplay\ ticket\ benefits\ plan|staff\ cosplay\ ticket\ benefit\ package|staff\ cosplay\ ticket\ benefits\ package|staff\ cosplay\ ticket\ benefit\ scheme|staff\ cosplay\ ticket\ benefits\ scheme|staff\ cosplay\ ticket\ benefit\ perk|staff\ cosplay\ ticket\ benefits\ perk|employee\ cosplay\ ticket\ benefits\ plan|employee\ cosplay\ ticket\ benefit\ package|employee\ cosplay\ ticket\ benefits\ package|employee\ cosplay\ ticket\ benefit\ scheme|employee\ cosplay\ ticket\ benefits\ scheme|employee\ cosplay\ ticket\ benefit\ perk|employee\ cosplay\ ticket\ benefits\ perk|monthly\ cosplay\ ticket\ benefit\ scheme|monthly\ cosplay\ ticket\ benefits\ scheme|monthly\ cosplay\ ticket\ benefit\ perk|monthly\ cosplay\ ticket\ benefits\ perk|annual\ cosplay\ ticket\ benefits\ program|annual\ cosplay\ ticket\ benefits\ plan|annual\ cosplay\ ticket\ benefits\ package|annual\ cosplay\ ticket\ benefit\ scheme|annual\ cosplay\ ticket\ benefits\ scheme|annual\ cosplay\ ticket\ benefit\ perk|annual\ cosplay\ ticket\ benefits\ perk|generous\ cosplay\ ticket\ benefits\ plan|generous\ cosplay\ ticket\ benefits\ package|generous\ cosplay\ ticket\ benefit\ scheme|generous\ cosplay\ ticket\ benefits\ scheme|generous\ cosplay\ ticket\ benefit\ perk|generous\ cosplay\ ticket\ benefits\ perk|paid\ cosplay\ ticket\ benefit\ program|paid\ cosplay\ ticket\ benefits\ program|paid\ cosplay\ ticket\ benefit\ plan|paid\ cosplay\ ticket\ benefits\ plan|paid\ cosplay\ ticket\ benefit\ package|paid\ cosplay\ ticket\ benefits\ package|paid\ cosplay\ ticket\ benefit\ scheme|paid\ cosplay\ ticket\ benefits\ scheme|paid\ cosplay\ ticket\ benefit\ perk|paid\ cosplay\ ticket\ benefits\ perk|includes\ cosplay\ ticket\ benefits\ program|includes\ cosplay\ ticket\ benefit\ plan|includes\ cosplay\ ticket\ benefits\ plan|includes\ cosplay\ ticket\ benefit\ package|includes\ cosplay\ ticket\ benefits\ package|includes\ cosplay\ ticket\ benefit\ scheme|includes\ cosplay\ ticket\ benefits\ scheme|includes\ cosplay\ ticket\ benefit\ perk|includes\ cosplay\ ticket\ benefits\ perk|with\ cosplay\ ticket\ benefit\ program|with\ cosplay\ ticket\ benefits\ program|with\ cosplay\ ticket\ benefit\ plan|with\ cosplay\ ticket\ benefits\ plan|with\ cosplay\ ticket\ benefit\ package|with\ cosplay\ ticket\ benefits\ package|with\ cosplay\ ticket\ benefit\ scheme|with\ cosplay\ ticket\ benefits\ scheme|with\ cosplay\ ticket\ benefit\ perk|with\ cosplay\ ticket\ benefits\ perk|cosplay\ ticket\ benefit\ for\ fiances|cosplay\ ticket\ benefits\ for\ fiances|cosplay\ ticket\ benefit\ for\ fiancees|cosplay\ ticket\ benefits\ for\ fiancees|cosplay\ ticket\ benefit\ for\ roommates|cosplay\ ticket\ benefits\ for\ roommates|cosplay\ ticket\ benefit\ for\ housemates|cosplay\ ticket\ benefits\ for\ housemates|cosplay\ ticket\ benefit\ for\ neighbors|cosplay\ ticket\ benefits\ for\ neighbors|cosplay\ ticket\ benefit\ for\ neighbours|cosplay\ ticket\ benefits\ for\ neighbours|cosplay\ ticket\ benefit\ for\ guests|cosplay\ ticket\ benefits\ for\ guests|cosplay\ ticket\ benefit\ for\ visitors|cosplay\ ticket\ benefits\ for\ visitors|cosplay\ ticket\ benefit\ lounge|cosplay\ ticket\ benefits\ lounge|cosplay\ ticket\ benefit\ room|cosplay\ ticket\ benefits\ room|cosplay\ ticket\ benefit\ space|cosplay\ ticket\ benefits\ space|cosplay\ ticket\ benefit\ area|cosplay\ ticket\ benefits\ area|cosplay\ ticket\ benefit\ zone|cosplay\ ticket\ benefits\ zone|cosplay\ ticket\ benefit\ corner|cosplay\ ticket\ benefits\ corner|cosplay\ ticket\ benefit\ hub|cosplay\ ticket\ benefits\ hub|cosplay\ ticket\ benefit\ club|cosplay\ ticket\ benefits\ club|cosplay\ ticket\ benefit\ \$4000|cosplay\ ticket\ benefits\ \$4000|cosplay\ ticket\ benefit\ worth\ \$4000|cosplay\ ticket\ benefits\ worth\ \$4000|cosplay\ ticket\ benefit\ up\ to\ \$4000|cosplay\ ticket\ benefits\ up\ to\ \$4000|cosplay\ ticket\ benefit\ \$725|cosplay\ ticket\ benefits\ \$725|cosplay\ ticket\ benefit\ \$775|cosplay\ ticket\ benefits\ \$775|cosplay\ ticket\ benefit\ every\ fortnight|cosplay\ ticket\ benefits\ every\ fortnight|cosplay\ ticket\ benefit\ fortnightly|cosplay\ ticket\ benefits\ fortnightly|cosplay\ ticket\ benefit\ biweekly|cosplay\ ticket\ benefits\ biweekly|cosplay\ ticket\ benefit\ every\ two\ weeks|cosplay\ ticket\ benefits\ every\ two\ weeks|cosplay\ ticket\ benefit\ every\ two\ months|cosplay\ ticket\ benefits\ every\ two\ months|cosplay\ ticket\ benefit\~|cosplay\ ticket\ benefits\~|cosplay\ ticket\ benefit\*|cosplay\ ticket\ benefits\*|cosplay\ ticket\ benefit\ for\ landlords|cosplay\ ticket\ benefits\ for\ landlords|cosplay\ ticket\ benefit\ for\ landladies|cosplay\ ticket\ benefits\ for\ landladies|cosplay\ ticket\ benefit\ for\ tenants|cosplay\ ticket\ benefits\ for\ tenants|cosplay\ ticket\ benefit\ for\ renters|cosplay\ ticket\ benefits\ for\ renters|cosplay\ ticket\ benefit\ for\ homeowners|cosplay\ ticket\ benefits\ for\ homeowners|cosplay\ ticket\ benefit\ for\ residents|cosplay\ ticket\ benefits\ for\ residents|cosplay\ ticket\ benefit\ for\ occupants|cosplay\ ticket\ benefits\ for\ occupants|cosplay\ ticket\ benefit\ for\ dwellers|cosplay\ ticket\ benefits\ for\ dwellers|cosplay\ ticket\ benefit\ for\ lodgers|cosplay\ ticket\ benefits\ for\ lodgers|cosplay\ ticket\ benefit\ for\ boarders|cosplay\ ticket\ benefits\ for\ boarders|cosplay\ ticket\ benefit\ arena|cosplay\ ticket\ benefits\ arena|cosplay\ ticket\ benefit\ stadium|cosplay\ ticket\ benefits\ stadium|cosplay\ ticket\ benefit\ venue|cosplay\ ticket\ benefits\ venue|cosplay\ ticket\ benefit\ campus|cosplay\ ticket\ benefits\ campus|cosplay\ ticket\ benefit\ facility|cosplay\ ticket\ benefits\ facility|cosplay\ ticket\ benefit\ complex|cosplay\ ticket\ benefits\ complex|cosplay\ ticket\ benefit\ pavilion|cosplay\ ticket\ benefits\ pavilion|cosplay\ ticket\ benefit\ terrace|cosplay\ ticket\ benefits\ terrace|cosplay\ ticket\ benefit\ balcony|cosplay\ ticket\ benefits\ balcony|cosplay\ ticket\ benefit\ deck|cosplay\ ticket\ benefits\ deck|cosplay\ ticket\ benefit\ patio|cosplay\ ticket\ benefits\ patio|cosplay\ ticket\ benefit\ \$4500|cosplay\ ticket\ benefits\ \$4500|cosplay\ ticket\ benefit\ worth\ \$4500|cosplay\ ticket\ benefits\ worth\ \$4500|cosplay\ ticket\ benefit\ up\ to\ \$4500|cosplay\ ticket\ benefits\ up\ to\ \$4500|cosplay\ ticket\ benefit\ \$825|cosplay\ ticket\ benefits\ \$825|cosplay\ ticket\ benefit\ \$875|cosplay\ ticket\ benefits\ \$875|cosplay\ ticket\ benefit\ each\ quarter|cosplay\ ticket\ benefits\ each\ quarter|cosplay\ ticket\ benefit\ per\ quarter|cosplay\ ticket\ benefits\ per\ quarter|cosplay\ ticket\ benefit\ every\ semester|cosplay\ ticket\ benefits\ every\ semester|cosplay\ ticket\ benefit\ each\ semester|cosplay\ ticket\ benefits\ each\ semester|cosplay\ ticket\ benefit\ per\ semester|cosplay\ ticket\ benefits\ per\ semester|cosplay\ ticket\ benefit\ every\ trimester|cosplay\ ticket\ benefits\ every\ trimester|cosplay\ ticket\ benefit\^|cosplay\ ticket\ benefits\^|cosplay\ ticket\ benefit\#|cosplay\ ticket\ benefits\#|cosplay\ ticket\ benefit@|cosplay\ ticket\ benefits@|•cosplay\ ticket\ benefit|•cosplay\ ticket\ benefits|\*\ cosplay\ ticket\ benefit|\*\ cosplay\ ticket\ benefits|>\ cosplay\ ticket\ benefit|>\ cosplay\ ticket\ benefits|—\ cosplay\ ticket\ benefit|—\ cosplay\ ticket\ benefits|–\ cosplay\ ticket\ benefit|–\ cosplay\ ticket\ benefits|enjoy\ cosplay\ ticket\ benefit|enjoy\ cosplay\ ticket\ benefits|enjoy\ cosplay\ ticket\ benefit\ program|enjoy\ cosplay\ ticket\ benefits\ program|get\ cosplay\ ticket\ benefit|get\ cosplay\ ticket\ benefits|get\ cosplay\ ticket\ benefit\ program|get\ cosplay\ ticket\ benefits\ program|receive\ cosplay\ ticket\ benefit|receive\ cosplay\ ticket\ benefits|receive\ cosplay\ ticket\ benefit\ program|receive\ cosplay\ ticket\ benefits\ program|offering\ cosplay\ ticket\ benefit|offering\ cosplay\ ticket\ benefits|offering\ cosplay\ ticket\ benefit\ program|offering\ cosplay\ ticket\ benefits\ program|providing\ cosplay\ ticket\ benefit|providing\ cosplay\ ticket\ benefits|providing\ cosplay\ ticket\ benefit\ program|providing\ cosplay\ ticket\ benefits\ program|featuring\ cosplay\ ticket\ benefit|featuring\ cosplay\ ticket\ benefits|featuring\ cosplay\ ticket\ benefit\ program|featuring\ cosplay\ ticket\ benefits\ program|cosplay\ ticket\ benefit\ \&\ rewards|cosplay\ ticket\ benefits\ \&\ rewards|cosplay\ ticket\ benefit\ \+\ rewards|cosplay\ ticket\ benefits\ \+\ rewards|cosplay\ ticket\ benefit\ \&\ savings|cosplay\ ticket\ benefits\ \&\ savings|cosplay\ ticket\ benefit\ \+\ savings|cosplay\ ticket\ benefits\ \+\ savings|cosplay\ ticket\ benefit\ \&\ discounts|cosplay\ ticket\ benefits\ \&\ discounts|cosplay\ ticket\ benefit\ \+\ discounts|cosplay\ ticket\ benefits\ \+\ discounts|‹cosplay\ ticket\ benefit›|‹cosplay\ ticket\ benefits›|„cosplay\ ticket\ benefit“|„cosplay\ ticket\ benefits“|〈cosplay\ ticket\ benefit〉|〈cosplay\ ticket\ benefits〉|​cosplay\ ticket\ benefit|​cosplay\ ticket\ benefits|cosplay\ ticket\ benefit​|cosplay\ ticket\ benefits​|⁠cosplay\ ticket\ benefit|⁠cosplay\ ticket\ benefits|cosplay\ ticket\ benefit⁠|cosplay\ ticket\ benefits⁠|﻿cosplay\ ticket\ benefit|﻿cosplay\ ticket\ benefits|cosplay\ ticket\ benefit﻿|cosplay\ ticket\ benefits﻿|great\ cosplay\ ticket\ benefit|great\ cosplay\ ticket\ benefits|great\ cosplay\ ticket\ benefit\ program|discounted\ cosplay\ ticket\ benefit|discounted\ cosplay\ ticket\ benefits|discounted\ cosplay\ ticket\ benefit\ program|employer\-paid\ cosplay\ ticket\ benefit|employer\-paid\ cosplay\ ticket\ benefits|employer\-paid\ cosplay\ ticket\ benefit\ program|company\-paid\ cosplay\ ticket\ benefit|company\-paid\ cosplay\ ticket\ benefits|company\-paid\ cosplay\ ticket\ benefit\ program|exclusive\ cosplay\ ticket\ benefit|exclusive\ cosplay\ ticket\ benefits|exclusive\ cosplay\ ticket\ benefit\ program|premium\ cosplay\ ticket\ benefit|premium\ cosplay\ ticket\ benefits|premium\ cosplay\ ticket\ benefit\ program|cosplay\ ticket\ benefit\ after\ probation|cosplay\ ticket\ benefits\ after\ probation|cosplay\ ticket\ benefit\ for\ part\-time\ employees|cosplay\ ticket\ benefits\ for\ part\-time\ employees|cosplay\ ticket\ benefit\ for\ full\-time\ employees|cosplay\ ticket\ benefits\ for\ full\-time\ employees|cosplay\ ticket\ benefit\?\?|cosplay\ ticket\ benefits\?\?|cosplay\ ticket\ benefits!\?|cosplay\ ticket\ benefit\ for\ customers|cosplay\ ticket\ benefits\ for\ customers|cosplay\ ticket\ benefit\ for\ clients|cosplay\ ticket\ benefits\ for\ clients|cosplay\ ticket\ benefits\ for\ members|cosplay\ ticket\ benefit\ for\ subscribers|cosplay\ ticket\ benefits\ for\ subscribers|cosplay\ ticket\ benefit\ for\ patrons|cosplay\ ticket\ benefits\ for\ patrons|cosplay\ ticket\ benefit\ for\ shoppers|cosplay\ ticket\ benefits\ for\ shoppers|cosplay\ ticket\ benefit\ for\ buyers|cosplay\ ticket\ benefits\ for\ buyers|cosplay\ ticket\ benefit\ for\ users|cosplay\ ticket\ benefits\ for\ users|cosplay\ ticket\ benefit\ studio|cosplay\ ticket\ benefits\ studio|cosplay\ ticket\ benefit\ gymnasium|cosplay\ ticket\ benefits\ gymnasium|cosplay\ ticket\ benefit\ courtyard|cosplay\ ticket\ benefits\ courtyard|cosplay\ ticket\ benefit\ garden|cosplay\ ticket\ benefits\ garden|cosplay\ ticket\ benefit\ rooftop|cosplay\ ticket\ benefits\ rooftop|cosplay\ ticket\ benefit\ clubhouse|cosplay\ ticket\ benefits\ clubhouse|cosplay\ ticket\ benefit\ lodge|cosplay\ ticket\ benefits\ lodge|cosplay\ ticket\ benefit\ resort|cosplay\ ticket\ benefits\ resort|cosplay\ ticket\ benefit\ \$5000|cosplay\ ticket\ benefits\ \$5000|cosplay\ ticket\ benefit\ worth\ \$5000|cosplay\ ticket\ benefits\ worth\ \$5000|cosplay\ ticket\ benefit\ up\ to\ \$5000|cosplay\ ticket\ benefits\ up\ to\ \$5000|cosplay\ ticket\ benefit\ \$925|cosplay\ ticket\ benefits\ \$925|cosplay\ ticket\ benefit\ \$975|cosplay\ ticket\ benefits\ \$975|cosplay\ ticket\ benefit\ per\ annum|cosplay\ ticket\ benefits\ per\ annum|cosplay\ ticket\ benefit\ each\ trimester|cosplay\ ticket\ benefits\ each\ trimester|cosplay\ ticket\ benefit\ per\ trimester|cosplay\ ticket\ benefits\ per\ trimester|cosplay\ ticket\ benefit\ every\ academic\ year|cosplay\ ticket\ benefits\ every\ academic\ year|cosplay\ ticket\ benefit\ each\ academic\ year|cosplay\ ticket\ benefits\ each\ academic\ year|claim\ cosplay\ ticket\ benefit|claim\ cosplay\ ticket\ benefits|redeem\ cosplay\ ticket\ benefit|redeem\ cosplay\ ticket\ benefits|unlock\ cosplay\ ticket\ benefit|unlock\ cosplay\ ticket\ benefits|access\ cosplay\ ticket\ benefit|access\ cosplay\ ticket\ benefits|explore\ cosplay\ ticket\ benefit|explore\ cosplay\ ticket\ benefits|discover\ cosplay\ ticket\ benefit|discover\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ \&\ bonuses|cosplay\ ticket\ benefits\ \&\ bonuses|cosplay\ ticket\ benefit\ \+\ bonuses|cosplay\ ticket\ benefits\ \+\ bonuses|cosplay\ ticket\ benefit\ \&\ offers|cosplay\ ticket\ benefits\ \&\ offers|cosplay\ ticket\ benefit\ \+\ offers|cosplay\ ticket\ benefits\ \+\ offers|cosplay\ ticket\ benefit\ \&\ deals|cosplay\ ticket\ benefits\ \&\ deals|cosplay\ ticket\ benefit\ \+\ deals|cosplay\ ticket\ benefits\ \+\ deals|《cosplay\ ticket\ benefit》|《cosplay\ ticket\ benefits》|「cosplay\ ticket\ benefit」|「cosplay\ ticket\ benefits」|【cosplay\ ticket\ benefit】|【cosplay\ ticket\ benefits】|cosplay\ ticket\ benefit%|cosplay\ ticket\ benefits%|amazing\ cosplay\ ticket\ benefit|amazing\ cosplay\ ticket\ benefits|amazing\ cosplay\ ticket\ benefit\ program|wonderful\ cosplay\ ticket\ benefit|wonderful\ cosplay\ ticket\ benefits|wonderful\ cosplay\ ticket\ benefit\ program|outstanding\ cosplay\ ticket\ benefit|outstanding\ cosplay\ ticket\ benefits|outstanding\ cosplay\ ticket\ benefit\ program|exceptional\ cosplay\ ticket\ benefit|exceptional\ cosplay\ ticket\ benefits|exceptional\ cosplay\ ticket\ benefit\ program|special\ cosplay\ ticket\ benefit|special\ cosplay\ ticket\ benefits|special\ cosplay\ ticket\ benefit\ program|unique\ cosplay\ ticket\ benefit|unique\ cosplay\ ticket\ benefits|unique\ cosplay\ ticket\ benefit\ program|\$200\ cosplay\ ticket\ benefit|\$200\ cosplay\ ticket\ benefits|\$500\ cosplay\ ticket\ benefit|\$500\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ up\ to\ \$500|cosplay\ ticket\ benefits\ up\ to\ \$500|cosplay\ ticket\ benefit\ on\ fridays|cosplay\ ticket\ benefits\ on\ fridays|cosplay\ ticket\ benefit\ on\ weekends|cosplay\ ticket\ benefits\ on\ weekends|cosplay\ ticket\ benefit\ every\ friday|cosplay\ ticket\ benefit\ each\ friday|cosplay\ ticket\ benefit\ for\ athletes|cosplay\ ticket\ benefits\ for\ athletes|cosplay\ ticket\ benefit\ for\ players|cosplay\ ticket\ benefits\ for\ players|cosplay\ ticket\ benefit\ for\ coaches|cosplay\ ticket\ benefits\ for\ coaches|cosplay\ ticket\ benefit\ for\ referees|cosplay\ ticket\ benefits\ for\ referees|cosplay\ ticket\ benefit\ for\ spectators|cosplay\ ticket\ benefits\ for\ spectators|cosplay\ ticket\ benefit\ for\ fans|cosplay\ ticket\ benefits\ for\ fans|cosplay\ ticket\ benefit\ for\ supporters|cosplay\ ticket\ benefits\ for\ supporters|cosplay\ ticket\ benefit\ field|cosplay\ ticket\ benefits\ field|cosplay\ ticket\ benefit\ court|cosplay\ ticket\ benefits\ court|cosplay\ ticket\ benefit\ pitch|cosplay\ ticket\ benefits\ pitch|cosplay\ ticket\ benefit\ rink|cosplay\ ticket\ benefits\ rink|cosplay\ ticket\ benefit\ pool|cosplay\ ticket\ benefits\ pool|cosplay\ ticket\ benefit\ track|cosplay\ ticket\ benefits\ track|cosplay\ ticket\ benefit\ trail|cosplay\ ticket\ benefits\ trail|cosplay\ ticket\ benefit\ beach|cosplay\ ticket\ benefits\ beach|cosplay\ ticket\ benefit\ \$5500|cosplay\ ticket\ benefits\ \$5500|cosplay\ ticket\ benefit\ worth\ \$5500|cosplay\ ticket\ benefits\ worth\ \$5500|cosplay\ ticket\ benefit\ up\ to\ \$5500|cosplay\ ticket\ benefits\ up\ to\ \$5500|cosplay\ ticket\ benefit\ \$1025|cosplay\ ticket\ benefits\ \$1025|cosplay\ ticket\ benefit\ \$1075|cosplay\ ticket\ benefits\ \$1075|cosplay\ ticket\ benefit\ each\ season|cosplay\ ticket\ benefits\ each\ season|cosplay\ ticket\ benefit\ per\ season|cosplay\ ticket\ benefits\ per\ season|cosplay\ ticket\ benefit\ every\ term|cosplay\ ticket\ benefits\ every\ term|cosplay\ ticket\ benefit\ each\ term|cosplay\ ticket\ benefits\ each\ term|cosplay\ ticket\ benefit\ per\ term|cosplay\ ticket\ benefits\ per\ term|join\ cosplay\ ticket\ benefit|join\ cosplay\ ticket\ benefits|try\ cosplay\ ticket\ benefit|try\ cosplay\ ticket\ benefits|book\ cosplay\ ticket\ benefit|book\ cosplay\ ticket\ benefits|reserve\ cosplay\ ticket\ benefit|reserve\ cosplay\ ticket\ benefits|schedule\ cosplay\ ticket\ benefit|schedule\ cosplay\ ticket\ benefits|attend\ cosplay\ ticket\ benefit|attend\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefit\ \&\ prizes|cosplay\ ticket\ benefits\ \&\ prizes|cosplay\ ticket\ benefit\ \+\ prizes|cosplay\ ticket\ benefits\ \+\ prizes|cosplay\ ticket\ benefit\ \&\ gifts|cosplay\ ticket\ benefits\ \&\ gifts|cosplay\ ticket\ benefit\ \+\ gifts|cosplay\ ticket\ benefits\ \+\ gifts|cosplay\ ticket\ benefit\ \&\ treats|cosplay\ ticket\ benefits\ \&\ treats|cosplay\ ticket\ benefit\ \+\ treats|cosplay\ ticket\ benefits\ \+\ treats|〔cosplay\ ticket\ benefit〕|〔cosplay\ ticket\ benefits〕|『cosplay\ ticket\ benefit』|『cosplay\ ticket\ benefits』|cosplay\ ticket\ benefit_|cosplay\ ticket\ benefits_|cosplay\ ticket\ benefit>|cosplay\ ticket\ benefits>|our\ weekly\ cosplay\ ticket\ benefit|our\ weekly\ cosplay\ ticket\ benefits|our\ monthly\ cosplay\ ticket\ benefit|our\ monthly\ cosplay\ ticket\ benefits|cosplay\ ticket\ benefits\ of\ \$75|weekly\ cosplay\ ticket\ benefits\ package|cosplay\ ticket\ benefit\ for\ casual\ staff|cosplay\ ticket\ benefits\ for\ casual\ staff|cosplay\ ticket\ benefit\ for\ agency\ staff|cosplay\ ticket\ benefits\ for\ agency\ staff|cosplay\ ticket\ benefit\ for\ associates|cosplay\ ticket\ benefits\ for\ associates|cosplay\ ticket\ benefit\ for\ consultants|cosplay\ ticket\ benefits\ for\ consultants|cosplay\ ticket\ benefit\ for\ bar\ staff|cosplay\ ticket\ benefits\ for\ bar\ staff|cosplay\ ticket\ benefit\ for\ leadership|cosplay\ ticket\ benefits\ for\ leadership|cosplay\ ticket\ benefit\ for\ supervisors|cosplay\ ticket\ benefits\ for\ supervisors|cosplay\ ticket\ benefit\ of\ 200\ dollars|cosplay\ ticket\ benefits\ of\ 200\ dollars|cosplay\ ticket\ benefit\ for\ employees\ only|cosplay\ ticket\ benefits\ for\ employees\ only|cosplay\ ticket\ benefit\ up\ to\ \$50|cosplay\ ticket\ benefits\ up\ to\ \$50|cosplay\ ticket\ benefit\ \$50|cosplay\ ticket\ benefits\ \$50|cosplay\ ticket\ benefit\ \-\ free|cosplay\ ticket\ benefits\ \-\ free|cosplay\ ticket\ benefit\ starting\ now|cosplay\ ticket\ benefits\ starting\ now|unlimited\ cosplay\ ticket\ benefit|unlimited\ cosplay\ ticket\ benefits|unlimited\ cosplay\ ticket\ benefit\ program|full\ cosplay\ ticket\ benefit|full\ cosplay\ ticket\ benefits|full\ cosplay\ ticket\ benefit\ program|comprehensive\ cosplay\ ticket\ benefit|comprehensive\ cosplay\ ticket\ benefits|comprehensive\ cosplay\ ticket\ benefit\ program|onsite\ cosplay\ ticket\ benefit|onsite\ cosplay\ ticket\ benefits|onsite\ cosplay\ ticket\ benefit\ program|on\-site\ cosplay\ ticket\ benefit|on\-site\ cosplay\ ticket\ benefits|on\-site\ cosplay\ ticket\ benefit\ program|cosplay\ ticket\ benefit\ programme|cosplay\ ticket\ benefits\ programme|cosplay\ ticket\ benefit\ programmes|cosplay\ ticket\ benefit\ \(annual\)|cosplay\ ticket\ benefits\ \(annual\)|cosplay\ ticket\ benefit\ covered|cosplay\ ticket\ benefits\ covered|cosplay\ ticket\ benefit\ upon\ joining|cosplay\ ticket\ benefits\ upon\ joining|cosplay\ ticket\ benefit\ on\ joining|cosplay\ ticket\ benefit\ when\ you\ join|cosplay\ ticket\ benefit\ program:|cosplay\ ticket\ benefit\ program\?|cosplay\ ticket\ benefits\ program:|\*\*cosplay\ ticket\ benefit\ program\*\*|\*cosplay\ ticket\ benefit\ program\*|cosplay\ ticket\ benefit\ deals|cosplay\ ticket\ benefit\ offers|cosplay\ ticket\ benefits\ deals|cosplay\ ticket\ benefits\ offers|cosplay\ ticket\ benefit\ included\?|cosplay\ ticket\ benefits\ included\?|cosplay\ ticket\ benefit\ guaranteed|cosplay\ ticket\ benefits\ guaranteed|cosplay\ ticket\ benefit\ on\ us|cosplay\ ticket\ benefits\ on\ us|cosplay\ ticket\ benefit\ too|cosplay\ ticket\ benefits\ too|cosplay\ ticket\ benefit\ in\ pay|cosplay\ ticket\ benefits\ in\ pay|cosplay\ ticket\ benefit\ \(level\ 2\)|cosplay\ ticket\ benefits\ \(level\ 2\)|cosplay\ ticket\ benefit\ level\ 2|cosplay\ ticket\ benefits\ level\ 2|cosplay\ ticket\ benefit\ \(level\ 3\)|cosplay\ ticket\ benefit\ level\ 3)[.!)]?$/.test(x));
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
