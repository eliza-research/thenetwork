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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tutting\ ticket\ benefit|tutting\ ticket\ benefit\ program|tutting\ ticket\ provided\ benefit|tutting\ ticket\ allowance\ benefit|tutting\ ticket\ stipend\ benefit|tutting\ ticket\ coverage\ benefit|tutting\ ticket\ perk\ benefit\ program|tutting\ ticket\ access\ benefit\ program|tutting\ ticket\ benefit\ provided|employee\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\ program\ provided|tutting\ ticket\ benefits|tutting\ ticket\ benefit\ included|tutting\ ticket\ benefit\ package|includes\ tutting\ ticket\ benefit|free\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\-program|tutting\-ticket\ benefit\-program|tutting\ ticket\ benefit\ plan|tutting\ ticket\ benefit\ offered|tutting\ ticket\ benefits\ program|tutting\ ticket\-benefit|tutting\-ticket\ benefit|tutting\-ticket\-benefit|tutting\ ticket\-benefit\ program|tutting\ ticket\ benefits\ package|employee\ tutting\ ticket\ benefits|tutting\ ticket\ benefits\ included|tutting\-ticket\ benefits|tutting\ ticket\ benefits\ plan|tutting\ ticket\ benefits\ offered|includes\ tutting\ ticket\ benefits|free\ tutting\ ticket\ benefits|a\ tutting\ ticket\ benefit|the\ tutting\ ticket\ benefit|\(tutting\ ticket\ benefit\)|tutting\ ticket\ benefit\?|tutting\ ticket\ benefit:|tutting\ ticket\ benefits\ program\ provided|tutting–ticket\ benefit|a\ tutting\ ticket\ benefits|the\ tutting\ ticket\ benefits|free\ tutting\ ticket\ benefits\ program|includes\ tutting\ ticket\ benefit\ program|free\ tutting\ ticket\ benefit\ program|tutting\ ticket\ benefit\ available|tutting\ ticket\ benefits\ available|employee\ tutting\ ticket\ benefits\ program|our\ tutting\ ticket\ benefit|with\ tutting\ ticket\ benefit|tutting\ ticket–benefit|tutting\ ticket\ benefit\ for\ employees|tutting\ ticket\ benefits\ for\ employees|tutting\ ticket\ benefit\ for\ all\ employees|tutting\ ticket\ benefit\ for\ staff|tutting\ ticket\ benefits\ for\ staff|tutting\ ticket\ benefit\ for\ all\ staff|tutting\ ticket\ benefits\ for\ all\ staff|tutting—ticket\ benefit|tutting\ ticket—benefit|tutting—ticket\ benefits|tutting\ ticket—benefits|tutting–ticket\ benefits|tutting\ ticket–benefits|tutting\ ticket\-benefits|tutting\-ticket\-benefits|tutting\ ticket\-benefits\ program|tutting\-ticket\ benefits\ program|tutting\ ticket\ benefits\ for\ all\ employees|tutting\-ticket\ benefit\ program|tutting\-ticket\ benefit\ plan|tutting\-ticket\ benefits\ plan|tutting\ ticket\ benefit\ programs|tutting\ ticket\ benefits\ programs|tutting\ ticket\ benefits\-program|tutting–ticket\ benefit\ program|tutting—ticket\ benefit\ program|a\ tutting\ ticket\ benefit\ program|the\ tutting\ ticket\ benefit\ program|a\ tutting\ ticket\ benefits\ program|tutting–ticket–benefit|tutting–ticket–benefits|tutting—ticket—benefit|tutting\ ticket\ benefit\ for\ team|tutting\ ticket\ benefits\ for\ team|tutting\ ticket\ benefit\ for\ the\ team|tutting\ ticket\ benefits\ for\ the\ team|including\ tutting\ ticket\ benefit|including\ tutting\ ticket\ benefits|includes\ a\ tutting\ ticket\ benefit|includes\ the\ tutting\ ticket\ benefit|including\ a\ tutting\ ticket\ benefit|including\ the\ tutting\ ticket\ benefit|your\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\ packages|tutting\ ticket\ benefit\ plans|tutting\ ticket\ benefits\ packages|tutting\ ticket\ benefits\ plans|tutting\ ticket\ benefit\ for\ everyone|tutting\ ticket\ benefits\ for\ everyone|tutting\ ticket\ benefit\ for\ members|tutting\ ticket\ benefit\ for\ workers|tutting—ticket—benefits|tutting\ ticket\ benefit\ for\ team\ members|tutting\ ticket\ benefits\ for\ team\ members|tutting\ ticket\ benefit\ for\ colleagues|tutting\ ticket\ benefits\ for\ colleagues|tutting\ ticket\ benefit\ for\ teammates|tutting\ ticket\ benefits\ for\ teammates|tutting\ ticket\ benefits\ for\ workers|tutting\ ticket\ benefit\ for\ all\ workers|tutting\ ticket\ benefit\ for\ personnel|tutting\ ticket\ benefits\ for\ personnel|tutting\ ticket\ benefits\ for\ all\ workers|tutting\ ticket\ benefit\ for\ all\ teammates|tutting\ ticket\ benefit\ for\ all\ personnel|tutting\ ticket\ benefits\ for\ all\ members|tutting\ ticket\ benefit\ for\ all\ members|tutting\ ticket\ benefit\ program\ for\ employees|tutting\ ticket\ benefits\ program\ for\ employees|tutting\ ticket\ benefit\ plan\ for\ staff|tutting\ ticket\ benefits\ plan\ for\ staff|tutting\ ticket\ benefit\ program\ for\ staff|tutting\ ticket\ benefit\ plan\ for\ employees|tutting\ ticket\ benefits\ program\ for\ staff|tutting\ ticket\ benefits\ plan\ for\ employees|tutting\ ticket\ benefit\ for\ our\ staff|tutting\ ticket\ benefits\ for\ our\ staff|tutting\ ticket\ benefit\ for\ our\ team|tutting\ ticket\ benefits\ for\ our\ team|tutting\ ticket\ benefit\ for\ our\ employees|employee\ tutting\ ticket\ benefit\ program|employee\ tutting\ ticket\ benefit\ plan|employees\ tutting\ ticket\ benefit\ program|staff\ tutting\ ticket\ benefit\ program|monthly\ tutting\ ticket\ benefit|monthly\ tutting\ ticket\ benefits|monthly\ tutting\ ticket\ benefit\ program|monthly\ tutting\ ticket\ benefits\ program|monthly\ tutting\ ticket\ benefit\ plan|monthly\ tutting\ ticket\ benefits\ plan|free\ tutting\ ticket\ benefit\ plan|free\ tutting\ ticket\ benefits\ plan|tutting\ ticket\ benefit\ plan\ provided|tutting\ ticket\ benefits\ plan\ provided|tutting\ ticket\ benefit\ package\ provided|our\ tutting\ ticket\ benefits|tutting\-ticket\ benefit\ for\ staff|tutting\-ticket\ benefits\ for\ staff|tutting\-ticket\ benefit\ for\ employees|tutting\-ticket\ benefit\ for\ team|tutting\-ticket\ benefit\ for\ all\ employees|tutting\-ticket\ benefit\ for\ all\ staff|tutting\ ticket\ benefit\ for\ contractors|tutting\ ticket\ benefits\ for\ contractors|tutting\ ticket\ benefit\ scheme|tutting\ ticket\ benefits\ scheme|a\ tutting\-ticket\-benefit|a\ tutting\-ticket\ benefit|a\ tutting\ ticket\-benefit|the\ tutting\-ticket\-benefit|the\ tutting\-ticket\ benefits|the\ tutting\ ticket\-benefits|the\ tutting\-ticket\-benefits|tutting\-ticket\ benefits\ programs|tutting\-ticket\-benefits\ programs|tutting\ ticket\-benefits\ programs|annual\ tutting\ ticket\ benefit|annual\ tutting\ ticket\ benefits|annual\ tutting\ ticket\ benefit\ program|annual\ tutting\ ticket\ benefit\ plan|tutting\ ticket\ benefit\ for\ interns|tutting\ ticket\ benefits\ for\ interns|tutting\ ticket\ benefit\ program\ for\ interns|generous\ tutting\ ticket\ benefit|generous\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ for\ you|tutting\ ticket\ benefits\ for\ you|with\ a\ tutting\ ticket\ benefit|with\ a\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ program\ for\ team|tutting\ ticket\ benefits\ program\ for\ team|tutting\ ticket\ benefit\ plan\ for\ team|tutting\ ticket\ benefits\ plan\ for\ team|tutting\ ticket\ benefit\ program\ for\ the\ team|tutting\ ticket\ benefit\ plan\ for\ the\ team|tutting\ ticket\ benefit\ program\ for\ our\ team|tutting\ ticket\ benefit\ plan\ for\ our\ team|tutting\ ticket\ benefit\ package\ for\ team|tutting\ ticket\ benefits\ package\ for\ team|tutting\ ticket\ benefit\ programs\ for\ team|tutting\ ticket\ benefit\ plans\ for\ team|tutting\ ticket\ benefit\ for\ new\ hires|tutting\ ticket\ benefits\ for\ new\ hires|tutting\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ tutting\ ticket\ benefit|quarterly\ tutting\ ticket\ benefits|quarterly\ tutting\ ticket\ benefit\ program|quarterly\ tutting\ ticket\ benefit\ plan|tutting\ tickets\ benefit|tutting\ tickets\ benefits|tutting\ ticket\ benefit\ monthly|tutting\ ticket\ benefits\ monthly|wellness\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\.\.\.|tutting\ ticket\ benefit\ program\ for\ all\ employees|tutting\ ticket\ benefit\ plan\ for\ all\ staff|tutting\ ticket\ benefit\ package\ for\ employees|tutting\ ticket\ benefit\ program\ for\ contractors|tutting\ ticket\ benefit\ scheme\ for\ employees|tutting\ ticket\ benefit\ for\ all\ team\ members|tutting\ ticket\ benefit\ available\ for\ employees|tutting\ ticket\ benefit\ included\ for\ staff|tutting\ ticket\ benefit\ stipend|tutting\ ticket\ benefit\ of\ \$100|tutting\ ticket\ benefits\ program\ for\ all\ employees|tutting\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ tutting\ ticket\ benefit|free\ monthly\ tutting\ ticket\ benefits|monthly\ free\ tutting\ ticket\ benefit|free\ weekly\ tutting\ ticket\ benefit|free\ annual\ tutting\ ticket\ benefit|free\ quarterly\ tutting\ ticket\ benefit|weekly\ tutting\ ticket\ benefit|weekly\ tutting\ ticket\ benefits|daily\ tutting\ ticket\ benefit|daily\ tutting\ ticket\ benefits|generous\ tutting\ ticket\ benefit\ program|generous\ tutting\ ticket\ benefits\ program|generous\ tutting\ ticket\ benefit\ plan|generous\ tutting\ ticket\ benefit\ package|monthly\ tutting\ ticket\ benefit\ package|monthly\ tutting\ ticket\ benefits\ package|annual\ tutting\ ticket\ benefit\ package|quarterly\ tutting\ ticket\ benefit\ package|weekly\ tutting\ ticket\ benefit\ package|monthly\ tutting\ ticket\ stipend\ benefit|tutting\ ticket\ benefit\ entitlement|tutting\ ticket\ benefits\ entitlement|tutting\ ticket\ benefit\ offer|tutting\ ticket\ benefits\ offer|tutting\ ticket\ benefit\ perk|tutting\ ticket\ benefits\ perk|tutting\ ticket\ benefit\ available\ for\ staff|tutting\ ticket\ benefit\ \(included\)|tutting\ ticket\ benefits\ \(included\)|free\ tutting\ ticket\ benefit\ for\ staff|free\ tutting\ ticket\ benefits\ for\ staff|free\ tutting\ ticket\ benefit\ for\ employees|free\ tutting\ ticket\ benefits\ for\ employees|free\ tutting\ ticket\ benefit\ for\ team|free\ tutting\ ticket\ benefit\ for\ all\ staff|free\ tutting\ ticket\ benefit\ for\ our\ staff|free\ tutting\ ticket\ benefit\ for\ our\ team|our\ tutting\ ticket\ benefit\ program|our\ tutting\ ticket\ benefits\ program|our\ tutting\ ticket\ benefit\ plan|our\ tutting\ ticket\ benefits\ plan|our\ tutting\ ticket\ benefit\ package|our\ tutting\ ticket\ benefits\ package|your\ tutting\ ticket\ benefit\ program|your\ tutting\ ticket\ benefit\ plan|tutting\ ticket\ benefit\ for\ remote\ staff|tutting\ ticket\ benefits\ for\ remote\ staff|tutting\ ticket\ benefit\ for\ remote\ employees|tutting\ ticket\ benefits\ for\ remote\ employees|tutting\ ticket\ benefit\ for\ remote\ team|tutting\ ticket\ benefit\ for\ remote\ workers|tutting\ ticket\ benefit\ for\ remote\ team\ members|remote\ tutting\ ticket\ benefit|remote\ tutting\ ticket\ benefits|remote\ tutting\ ticket\ benefit\ program|tutting\ ticket\ benefit\ for\ hybrid\ staff|tutting\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\ for\ on\-site\ staff|staff\ tutting\ ticket\ benefit|staff\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ schemes|tutting\ ticket\ benefits\ schemes|tutting\ ticket\ benefit\ of\ \$50|tutting\ ticket\ benefits\ of\ \$50|tutting\ ticket\ benefit\ of\ \$25|tutting\ ticket\ benefit\ of\ \$200|monthly\ free\ tutting\ ticket\ benefits|free\ monthly\ tutting\ ticket\ benefit\ program|with\ tutting\ ticket\ benefits|with\ the\ tutting\ ticket\ benefit|with\ the\ tutting\ ticket\ benefits|our\ tutting\ ticket\ benefit\ for\ staff|our\ tutting\ ticket\ benefits\ for\ staff|our\ tutting\ ticket\ benefit\ for\ employees|our\ tutting\ ticket\ benefit\ for\ team|your\ tutting\ ticket\ benefit\ for\ staff|tutting\ ticket\ benefits\ provided|tutting\ ticket\ benefit\ provided\ for\ staff|weekly\ tutting\ ticket\ benefit\ program|weekly\ tutting\ ticket\ benefits\ program|weekly\ tutting\ ticket\ benefit\ plan|daily\ tutting\ ticket\ benefit\ program|tutting\ ticket\ benefit\ for\ part\-timers|tutting\ ticket\ benefits\ for\ part\-timers|tutting\ ticket\ benefit\ for\ part\-time\ staff|tutting\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ tutting\ ticket\ benefit|complimentary\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ for\ vendors|tutting\ ticket\ benefits\ for\ vendors|tutting\ ticket\ benefit\ onsite|tutting\ ticket\ benefits\ onsite|tutting\ ticket\ benefit\ on\-site|tutting\ ticket\ benefit\ for\ seasonal\ staff|tutting\ ticket\ benefits\ for\ seasonal\ staff|tutting\ ticket\ benefit\ for\ temporary\ staff|tutting\ ticket\ benefits\ for\ temporary\ staff|tutting\ ticket\ benefit\ for\ contract\ staff|tutting\ ticket\ benefits\ for\ contract\ staff|tutting\ ticket\ benefits\ for\ on\-site\ staff|tutting\ ticket\ benefits\ for\ on\-site\ employees|tutting\ ticket\ benefits\ for\ hybrid\ staff|tutting\ ticket\ benefits\ for\ hybrid\ employees|tutting\ ticket\ benefit\ for\ hybrid\ team|tutting\ ticket\ benefits\ for\ hybrid\ team|tutting\ ticket\ benefits\ for\ remote\ workers|tutting\ ticket\ benefit\ for\ on\-site\ team|tutting\ ticket\ benefits\ for\ on\-site\ team|tutting\ ticket\ benefit\ for\ on\-site\ workers|tutting\ ticket\ benefits\ for\ on\-site\ workers|tutting\ ticket\ benefit\ included\ for\ everyone|tutting\ ticket\ benefits\ included\ for\ everyone|tutting\ ticket\ benefit\ \(free\)|tutting\ ticket\ benefits\ \(free\)|tutting\ ticket\ benefit\ for\ seasonal\ employees|tutting\ ticket\ benefit\ for\ temporary\ employees|seasonal\ tutting\ ticket\ benefit|temporary\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\ for\ seasonal\ workers|tutting\ ticket\ benefits\ for\ seasonal\ workers|tutting\ ticket\ benefit\ for\ contract\ workers|tutting\ ticket\ benefits\ for\ contract\ workers|tutting\ ticket\ benefit\ for\ hybrid\ workers|tutting\ ticket\ benefits\ for\ hybrid\ workers|tutting\ ticket\ benefit\ options|tutting\ ticket\ benefits\ options|tutting\ ticket\ benefit\ option|tutting\ ticket\ benefit\ for\ volunteers|tutting\ ticket\ benefits\ for\ volunteers|tutting\ ticket\ benefits\?|tutting\ ticket\ benefits:|tutting\ ticket\ benefits\.|tutting\ ticket\ benefits!|tutting\ ticket\ benefits\)|tutting\ ticket\ benefit\ included\ for\ all|employees\ tutting\ ticket\ benefit|employees\ tutting\ ticket\ benefits|a\ tutting\ ticket\ benefit\ for\ employees|a\ tutting\ ticket\ benefit\ for\ staff|the\ tutting\ ticket\ benefit\ for\ employees|the\ tutting\ ticket\ benefit\ for\ staff|tutting\ ticket\ benefit\ for\ the\ whole\ team|tutting\ ticket\ benefits\ for\ the\ whole\ team|tutting\ ticket\ benefit\ for\ everybody|tutting\ ticket\ benefits\ for\ everybody|paid\ tutting\ ticket\ benefit|paid\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ reimbursement|tutting\ ticket\ benefits\ reimbursement|tutting\ ticket\ benefit\ for\ new\ staff|tutting\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ tutting\ ticket\ benefit|includes\ generous\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\ for\ new\ employees|tutting\ ticket\ benefits\ for\ new\ employees|tutting\ ticket\ benefit\ for\ all|tutting\ ticket\ benefits\ for\ all|tutting\ ticket\ benefit\ for\ the\ staff|tutting\ ticket\ benefits\ for\ the\ staff|tutting\ ticket\ benefit\ for\ the\ employees|tutting\ ticket\ benefits\ for\ the\ employees|tutting\ ticket\ benefit\ for\ people|tutting\ ticket\ benefits\ for\ people|tutting\ ticket\ benefit\ for\ the\ office|tutting\ ticket\ benefits\ for\ the\ office|offers\ tutting\ ticket\ benefit|offers\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ at\ no\ cost|tutting\ ticket\ benefits\ at\ no\ cost|tutting\ ticket\ benefit\ annually|tutting\ ticket\ benefits\ annually|tutting\ ticket\ benefit\ yearly|tutting\ ticket\ benefits\ yearly|tutting\ ticket\ benefit\ for\ staff\ members|tutting\ ticket\ benefits\ for\ staff\ members|tutting\ ticket\ benefit\ of\ \$75|tutting\ ticket\ benefit\ of\ \$150|tutting\ ticket\ benefit\ of\ \$1000|yearly\ tutting\ ticket\ benefit|yearly\ tutting\ ticket\ benefits|we\ offer\ a\ tutting\ ticket\ benefit|we\ offer\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\ applies|tutting\ ticket\ benefits\ apply|tutting\ ticket\ benefit\ eligibility|tutting\ ticket\ benefits\ eligibility|tutting\ ticket\ benefit\ for\ freelancers|tutting\ ticket\ benefits\ for\ freelancers|tutting\ ticket\ benefit\ for\ gig\ workers|tutting\ ticket\ benefit\ for\ shift\ workers|tutting\ ticket\ benefit\ for\ night\ staff|tutting\ ticket\ benefit\ for\ weekend\ staff|tutting\ ticket\ benefit\ for\ hourly\ staff|tutting\ ticket\ benefit\ for\ managers|tutting\ ticket\ benefit\ for\ directors|tutting\ ticket\ benefit\ for\ drivers|tutting\ ticket\ benefit\ for\ nurses|tutting\ ticket\ benefit\ for\ trainees|tutting\ ticket\ benefit\ for\ part\-time\ workers|tutting\ ticket\ benefits\ for\ part\-time\ workers|tutting\ ticket\ benefit\ for\ full\-time\ workers|tutting\ ticket\ benefits\ for\ full\-time\ workers|tutting\ ticket\ benefit\ for\ our\ contractors|tutting\ ticket\ benefits\ for\ our\ contractors|tutting\ ticket\ benefit\ of\ \$250|tutting\ ticket\ benefit\ of\ \$300|tutting\ ticket\ benefit\ worth\ \$100|tutting\ ticket\ benefit\ worth\ \$500|tutting\ ticket\ benefit\ up\ to\ \$100|tutting\ ticket\ benefits\ up\ to\ \$100|tutting\ ticket\ benefit\ \(monthly\)|tutting\ ticket\ benefits\ \(monthly\)|tutting\ ticket\ benefit\ \(remote\)|tutting\ ticket\ benefit\ \(for\ employees\)|tutting\ ticket\ benefit\ subsidy|tutting\ ticket\ benefit\ discount|tutting\ ticket\ benefit\ voucher|subsidized\ tutting\ ticket\ benefit|subsidized\ tutting\ ticket\ benefits|company\ tutting\ ticket\ benefit|company\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ –\ program|tutting\ ticket\ benefit\ –\ included|tutting\ ticket\ benefit!!|tutting\ ticket\ benefits!!|tutting\ ticket\ benefit!\?|tutting\ ticket\ benefit\ for\ students|tutting\ ticket\ benefits\ for\ students|tutting\ ticket\ benefit\ for\ learners|tutting\ ticket\ benefits\ for\ learners|tutting\ ticket\ benefit\ for\ pupils|tutting\ ticket\ benefit\ for\ teachers|tutting\ ticket\ benefit\ for\ parents|tutting\ ticket\ benefit\ for\ graduates|tutting\ ticket\ benefit\ for\ alumni|tutting\ ticket\ benefit\ for\ a\ student|student\ tutting\ ticket\ benefit|student\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ credit|tutting\ ticket\ benefits\ credit|tutting\ ticket\ benefit\ credits|tutting\ ticket\ benefit\ worth\ \$250|tutting\ ticket\ benefits\ worth\ \$250|tutting\ ticket\ benefit\ worth\ \$50|tutting\ ticket\ benefit\ worth\ \$200|tutting\ ticket\ benefit\ worth\ \$75|tutting\ ticket\ benefit\ worth\ \$150|tutting\ ticket\ benefit\ of\ \$500|tutting\ ticket\ benefits\ of\ \$500|tutting\ ticket\ benefit\ up\ to\ \$250|tutting\ ticket\ benefits\ up\ to\ \$250|tutting\ ticket\ benefit\ allowance|tutting\ ticket\ benefits\ allowance|tutting\ ticket\ benefit\ cashback|tutting\ ticket\ benefit\ rebate|tutting\ ticket\ benefit\ refund|tutting\ ticket\ benefit\-programs|tutting\ ticket\ benefits\-programs|tutting\ ticket\ benefit\-plans|tutting\ ticket\ benefit\-packages|tutting\ ticket\ benefit–program|tutting\ ticket\ benefit–programs|tutting\ ticket\ benefit–plan|tutting\ ticket\ benefit–plans|tutting\ ticket\ benefit–package|tutting\ ticket\ benefit–packages|tutting\ ticket\ benefits–program|tutting\ ticket\ benefits–programs|tutting\ ticket\ benefit—program|tutting\ ticket\ benefit—programs|tutting\ ticket\ benefit—plan|tutting\ ticket\ benefit—package|tutting\ ticket\ benefit\ \(staff\)|tutting\ ticket\ benefits\ \(staff\)|tutting\ ticket\ benefit\ \(employees\)|tutting\ ticket\ benefit\ \(team\)|tutting\ ticket\ benefit\ \(all\ staff\)|tutting\ ticket\ benefit\ \(everyone\)|tutting\ ticket\ benefit\ \(for\ staff\)|no\ tutting\ ticket\ benefit|no\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ policy|tutting\ ticket\ benefits\ policy|tutting\ ticket\ benefit\ policies|tutting\ ticket\ benefits–plan|tutting\ ticket\ benefits–plans|tutting\ ticket\ benefits–package|tutting\ ticket\ benefits–packages|tutting\ ticket\ benefits—program|tutting\ ticket\ benefits—programs|tutting\ ticket\ benefits—plan|tutting\ ticket\ benefits—plans|tutting\ ticket\ benefits—package|tutting\ ticket\ benefits—packages|tutting\ ticket\ benefit—plans|tutting\ ticket\ benefit—packages|tutting\ ticket\ benefit\-perk|tutting\ ticket\ benefit\-perks|tutting\ ticket\ benefits\-perk|tutting\ ticket\ benefit\-scheme|tutting\ ticket\ benefit\-schemes|tutting\ ticket\ benefit\-option|tutting\ ticket\ benefit\-options|tutting\ ticket\ benefit\-policy|tutting\ ticket\ benefit\-policies|tutting\ ticket\ benefit\-entitlement|tutting\ ticket\ benefit\-reimbursement|tutting\ ticket\ benefit\-stipend|tutting\ ticket\ benefit\-allowance|a\ tutting\ ticket\ benefit\ plan|a\ tutting\ ticket\ benefit\ plans|a\ tutting\ ticket\ benefit\ package|a\ tutting\ ticket\ benefit\ packages|a\ tutting\ ticket\ benefits\ plan|a\ tutting\ ticket\ benefits\ package|a\ tutting\ ticket\ benefit\ perk|a\ tutting\ ticket\ benefit\ scheme|a\ tutting\ ticket\ benefit\ policy|the\ tutting\ ticket\ benefit\ plan|the\ tutting\ ticket\ benefit\ package|the\ tutting\ ticket\ benefits\ plan|the\ tutting\ ticket\ benefits\ package|the\ tutting\ ticket\ benefit\ perk|the\ tutting\ ticket\ benefit\ scheme|tutting\ ticket\ benefit\ today|tutting\ ticket\ benefits\ today|tutting\ ticket\ benefit\ now|tutting\ ticket\ benefits\ now|tutting\ ticket\ benefit\ plan\ today|tutting\ ticket\ benefit\ program\ today|tutting\ ticket\ benefit\ of\ \$400|tutting\ ticket\ benefits\ of\ \$400|tutting\ ticket\ benefit\ worth\ \$400|tutting\ ticket\ benefits\ worth\ \$400|tutting\ ticket\ benefit\ up\ to\ \$400|tutting\ ticket\ benefits\ up\ to\ \$400|tutting\ ticket\ benefit\ of\ \$600|tutting\ ticket\ benefits\ of\ \$600|tutting\ ticket\ benefit\ worth\ \$600|tutting\ ticket\ benefits\ worth\ \$600|tutting\ ticket\ benefit\ up\ to\ \$600|tutting\ ticket\ benefits\ up\ to\ \$600|tutting\ ticket\ benefit\ of\ \$800|tutting\ ticket\ benefits\ of\ \$800|tutting\ ticket\ benefit\ worth\ \$800|tutting\ ticket\ benefits\ worth\ \$800|tutting\ ticket\ benefit\ up\ to\ \$800|tutting\ ticket\ benefits\ up\ to\ \$800|tutting\ ticket\ benefit\ for\ dads|tutting\ ticket\ benefits\ for\ dads|tutting\ ticket\ benefit\ for\ fathers|tutting\ ticket\ benefits\ for\ fathers|tutting\ ticket\ benefits\ for\ parents|tutting\ ticket\ benefit\ for\ crew|tutting\ ticket\ benefits\ for\ crew|tutting\ ticket\ benefit\ for\ aides|tutting\ ticket\ benefits\ for\ aides|tutting\ ticket\ benefit\ for\ temps|tutting\ ticket\ benefits\ for\ temps|tutting\ ticket\ benefit\ for\ helpers|tutting\ ticket\ benefits\ for\ helpers|tutting\ ticket\ benefit\ for\ apprentices|tutting\ ticket\ benefits\ for\ apprentices|tutting\ ticket\ benefit\ for\ applicants|tutting\ ticket\ benefits\ for\ applicants|tutting\ ticket\ benefit\ for\ candidates|tutting\ ticket\ benefits\ for\ candidates|tutting\ ticket\ benefit\ for\ executives|tutting\ ticket\ benefits\ for\ executives|tutting\ ticket\ benefit\ bonus|tutting\ ticket\ benefits\ bonus|tutting\ ticket\ benefit\ grant|tutting\ ticket\ benefits\ grant|tutting\ ticket\ benefit\ points|tutting\ ticket\ benefits\ points|tutting\ ticket\ benefit\ reward|tutting\ ticket\ benefits\ reward|tutting\ ticket\ benefit\ coverage|tutting\ ticket\ benefits\ coverage|tutting\ ticket\ benefit\ fund|tutting\ ticket\ benefits\ fund|tutting\ ticket\ benefit\ support|tutting\ ticket\ benefits\ support|additional\ tutting\ ticket\ benefit|additional\ tutting\ ticket\ benefits|extra\ tutting\ ticket\ benefit|extra\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ \$400|tutting\ ticket\ benefits\ \$400|tutting\ ticket\ benefit\ \$600|tutting\ ticket\ benefits\ \$600|tutting\ ticket\ benefit\ \$800|tutting\ ticket\ benefits\ \$800|tutting\ ticket\ benefit\ \$900|tutting\ ticket\ benefits\ \$900|tutting\ ticket\ benefit\ of\ \$900|tutting\ ticket\ benefits\ of\ \$900|tutting\ ticket\ benefit\ worth\ \$900|tutting\ ticket\ benefits\ worth\ \$900|tutting\ ticket\ benefit\ up\ to\ \$900|tutting\ ticket\ benefits\ up\ to\ \$900|tutting\ ticket\ benefit\ for\ moms|tutting\ ticket\ benefits\ for\ moms|tutting\ ticket\ benefit\ for\ mothers|tutting\ ticket\ benefits\ for\ mothers|tutting\ ticket\ benefit\ for\ kids|tutting\ ticket\ benefits\ for\ kids|tutting\ ticket\ benefit\ for\ children|tutting\ ticket\ benefits\ for\ children|tutting\ ticket\ benefit\ for\ seniors|tutting\ ticket\ benefits\ for\ seniors|tutting\ ticket\ benefit\ for\ retirees|tutting\ ticket\ benefits\ for\ retirees|tutting\ ticket\ benefit\ for\ veterans|tutting\ ticket\ benefits\ for\ veterans|tutting\ ticket\ benefit\ for\ spouses|tutting\ ticket\ benefits\ for\ spouses|tutting\ ticket\ benefit\ for\ partners|tutting\ ticket\ benefits\ for\ partners|tutting\ ticket\ benefit\ for\ families|tutting\ ticket\ benefits\ for\ families|tutting\ ticket\ benefit\ for\ dependents|tutting\ ticket\ benefits\ for\ dependents|tutting\ ticket\ benefit\ card|tutting\ ticket\ benefits\ card|tutting\ ticket\ benefit\ pass|tutting\ ticket\ benefits\ pass|tutting\ ticket\ benefit\ access|tutting\ ticket\ benefits\ access|tutting\ ticket\ benefit\ entry|tutting\ ticket\ benefits\ entry|tutting\ ticket\ benefit\ \$1000|tutting\ ticket\ benefits\ \$1000|tutting\ ticket\ benefit\ worth\ \$1000|tutting\ ticket\ benefits\ worth\ \$1000|tutting\ ticket\ benefit\ up\ to\ \$1000|tutting\ ticket\ benefits\ up\ to\ \$1000|tutting\ ticket\ benefit\ \$125|tutting\ ticket\ benefits\ \$125|tutting\ ticket\ benefit\ \$175|tutting\ ticket\ benefits\ \$175|tutting\ ticket\ benefit\ for\ grandparents|tutting\ ticket\ benefits\ for\ grandparents|tutting\ ticket\ benefit\ for\ toddlers|tutting\ ticket\ benefits\ for\ toddlers|tutting\ ticket\ benefit\ for\ infants|tutting\ ticket\ benefits\ for\ infants|tutting\ ticket\ benefit\ for\ babies|tutting\ ticket\ benefits\ for\ babies|tutting\ ticket\ benefit\ for\ teens|tutting\ ticket\ benefits\ for\ teens|tutting\ ticket\ benefit\ for\ teenagers|tutting\ ticket\ benefits\ for\ teenagers|tutting\ ticket\ benefit\ for\ adults|tutting\ ticket\ benefits\ for\ adults|tutting\ ticket\ benefit\ for\ women|tutting\ ticket\ benefits\ for\ women|tutting\ ticket\ benefit\ for\ men|tutting\ ticket\ benefits\ for\ men|tutting\ ticket\ benefit\ for\ girls|tutting\ ticket\ benefits\ for\ girls|tutting\ ticket\ benefit\ for\ boys|tutting\ ticket\ benefits\ for\ boys|tutting\ ticket\ benefit\ ticket|tutting\ ticket\ benefits\ ticket|tutting\ ticket\ benefits\ voucher|tutting\ ticket\ benefit\ membership|tutting\ ticket\ benefits\ membership|tutting\ ticket\ benefit\ subscription|tutting\ ticket\ benefits\ subscription|tutting\ ticket\ benefit\ \$1500|tutting\ ticket\ benefits\ \$1500|tutting\ ticket\ benefit\ worth\ \$1500|tutting\ ticket\ benefits\ worth\ \$1500|tutting\ ticket\ benefit\ up\ to\ \$1500|tutting\ ticket\ benefits\ up\ to\ \$1500|tutting\ ticket\ benefit\ \$225|tutting\ ticket\ benefits\ \$225|tutting\ ticket\ benefit\ \$275|tutting\ ticket\ benefits\ \$275|tutting\ ticket\ benefit\ is\ included|tutting\ ticket\ benefits\ are\ included|tutting\ ticket\ benefit\ is\ provided|tutting\ ticket\ benefits\ are\ provided|tutting\ ticket\ benefit\ \-\ included|tutting\ ticket\ benefits\ \-\ included|tutting\ ticket\ benefit\ \-\ provided|tutting\ ticket\ benefits\ \-\ provided|a\ monthly\ tutting\ ticket\ benefit|a\ monthly\ tutting\ ticket\ benefits|the\ monthly\ tutting\ ticket\ benefit|tutting\ ticket\ benefit\ per\ month|tutting\ ticket\ benefits\ per\ month|tutting\ ticket\ benefit\ per\ year|tutting\ ticket\ benefits\ per\ year|tutting\ ticket\ benefit\ \(worth\ \$100\)|tutting\ ticket\ benefits\ \(worth\ \$100\)|tutting\ ticket\ benefit\ \&\ more|tutting\ ticket\ benefits\ \&\ more|tutting\ ticket\ benefit\ from\ day\ one|tutting\ ticket\ benefits\ from\ day\ one|tutting\ ticket\ benefit\ for\ every\ employee|tutting\ ticket\ benefits\ for\ every\ employee|tutting\ ticket\ benefit\ for\ each\ employee|tutting\ ticket\ benefits\ for\ each\ employee|tutting\ ticket\ benefit\ for\ every\ worker|tutting\ ticket\ benefits\ for\ every\ worker|tutting\ ticket\ benefit\ for\ each\ worker|tutting\ ticket\ benefits\ for\ each\ worker|tutting\ ticket\ benefit\ for\ employee|tutting\ ticket\ benefits\ for\ employee|tutting\ ticket\ benefit\ for\ worker|tutting\ ticket\ benefits\ for\ worker|tutting\ ticket\ benefit\ for\ all\ the\ staff|tutting\ ticket\ benefits\ for\ all\ the\ staff|tutting\ ticket\ benefit\ for\ all\ the\ employees|tutting\ ticket\ benefits\ for\ all\ the\ employees|tutting\ ticket\ benefit\ perks|tutting\ ticket\ benefits\ perks|tutting\ ticket\ benefit\ weekly|tutting\ ticket\ benefits\ weekly|tutting\ ticket\ benefit\ \$700|tutting\ ticket\ benefits\ \$700|tutting\ ticket\ benefit\ \$500|tutting\ ticket\ benefits\ \$500|tutting\ ticket\ benefit\ worth\ \$950|tutting\ ticket\ benefits\ worth\ \$950|tutting\ ticket\ benefit\ worth\ \$700|tutting\ ticket\ benefits\ worth\ \$700|tutting\ ticket\ benefit\ up\ to\ \$700|tutting\ ticket\ benefits\ up\ to\ \$700|tutting\ ticket\ benefit\ for\ sons|tutting\ ticket\ benefits\ for\ sons|tutting\ ticket\ benefit\ for\ daughters|tutting\ ticket\ benefits\ for\ daughters|tutting\ ticket\ benefit\ for\ siblings|tutting\ ticket\ benefits\ for\ siblings|tutting\ ticket\ benefit\ for\ brothers|tutting\ ticket\ benefits\ for\ brothers|tutting\ ticket\ benefit\ for\ sisters|tutting\ ticket\ benefits\ for\ sisters|tutting\ ticket\ benefit\ for\ husbands|tutting\ ticket\ benefits\ for\ husbands|tutting\ ticket\ benefit\ for\ wives|tutting\ ticket\ benefits\ for\ wives|tutting\ ticket\ benefit\ for\ grandchildren|tutting\ ticket\ benefits\ for\ grandchildren|tutting\ ticket\ benefit\ for\ nieces|tutting\ ticket\ benefits\ for\ nieces|tutting\ ticket\ benefit\ for\ nephews|tutting\ ticket\ benefits\ for\ nephews|tutting\ ticket\ benefit\ for\ uncles|tutting\ ticket\ benefits\ for\ uncles|tutting\ ticket\ benefit\ for\ aunts|tutting\ ticket\ benefits\ for\ aunts|tutting\ ticket\ benefit\ for\ cousins|tutting\ ticket\ benefits\ for\ cousins|tutting\ ticket\ benefit\ wallet|tutting\ ticket\ benefits\ wallet|tutting\ ticket\ benefit\ gift|tutting\ ticket\ benefits\ gift|tutting\ ticket\ benefit\ coupon|tutting\ ticket\ benefits\ coupon|tutting\ ticket\ benefit\ deal|tutting\ ticket\ benefits\ deal|tutting\ ticket\ benefit\ credit\ card|tutting\ ticket\ benefits\ credit\ card|tutting\ ticket\ benefit\ gift\ card|tutting\ ticket\ benefits\ gift\ card|tutting\ ticket\ benefit\ \$2000|tutting\ ticket\ benefits\ \$2000|tutting\ ticket\ benefit\ worth\ \$2000|tutting\ ticket\ benefits\ worth\ \$2000|tutting\ ticket\ benefit\ up\ to\ \$2000|tutting\ ticket\ benefits\ up\ to\ \$2000|tutting\ ticket\ benefit\ \$325|tutting\ ticket\ benefits\ \$325|tutting\ ticket\ benefit\ \$375|tutting\ ticket\ benefits\ \$375|tutting\ ticket\ benefit…|tutting\ ticket\ benefits…|tutting\ ticket\ benefit\ …|tutting\ ticket\ benefits\ …|tutting\ ticket\ benefit\-|tutting\ ticket\ benefits\-|tutting\ ticket\ benefit\ \-|tutting\ ticket\ benefits\ \-|tutting\ ticket\ benefit–|tutting\ ticket\ benefits–|tutting\ ticket\ benefit—|tutting\ ticket\ benefits—|tutting\ ticket\ benefit\ wallet\ for\ employees|tutting\ ticket\ benefits\ wallet\ for\ employees|tutting\ ticket\ benefit\ wallet\ for\ staff|tutting\ ticket\ benefits\ wallet\ for\ staff|tutting\ ticket\ benefit\ for\ in\-laws|tutting\ ticket\ benefits\ for\ in\-laws|tutting\ ticket\ benefit\ for\ stepchildren|tutting\ ticket\ benefits\ for\ stepchildren|tutting\ ticket\ benefit\ for\ stepkids|tutting\ ticket\ benefits\ for\ stepkids|tutting\ ticket\ benefit\ for\ foster\ children|tutting\ ticket\ benefits\ for\ foster\ children|tutting\ ticket\ benefit\ for\ adopted\ children|tutting\ ticket\ benefits\ for\ adopted\ children|tutting\ ticket\ benefit\ for\ godchildren|tutting\ ticket\ benefits\ for\ godchildren|tutting\ ticket\ benefit\ for\ grandsons|tutting\ ticket\ benefits\ for\ grandsons|tutting\ ticket\ benefit\ for\ granddaughters|tutting\ ticket\ benefits\ for\ granddaughters|tutting\ ticket\ benefit\ for\ great\-grandchildren|tutting\ ticket\ benefits\ for\ great\-grandchildren|tutting\ ticket\ benefit\ for\ parents\-in\-law|tutting\ ticket\ benefits\ for\ parents\-in\-law|tutting\ ticket\ benefit\ for\ mothers\-in\-law|tutting\ ticket\ benefits\ for\ mothers\-in\-law|tutting\ ticket\ benefit\ for\ fathers\-in\-law|tutting\ ticket\ benefits\ for\ fathers\-in\-law|tutting\ ticket\ benefit\ for\ sisters\-in\-law|tutting\ ticket\ benefits\ for\ sisters\-in\-law|tutting\ ticket\ benefit\ for\ brothers\-in\-law|tutting\ ticket\ benefits\ for\ brothers\-in\-law|tutting\ ticket\ benefit\ check|tutting\ ticket\ benefits\ check|tutting\ ticket\ benefit\ payout|tutting\ ticket\ benefits\ payout|tutting\ ticket\ benefit\ app|tutting\ ticket\ benefits\ app|tutting\ ticket\ benefit\ portal|tutting\ ticket\ benefits\ portal|tutting\ ticket\ benefit\ account|tutting\ ticket\ benefits\ account|tutting\ ticket\ benefit\ balance|tutting\ ticket\ benefits\ balance|tutting\ ticket\ benefit\ \$2500|tutting\ ticket\ benefits\ \$2500|tutting\ ticket\ benefit\ worth\ \$2500|tutting\ ticket\ benefits\ worth\ \$2500|tutting\ ticket\ benefit\ up\ to\ \$2500|tutting\ ticket\ benefits\ up\ to\ \$2500|tutting\ ticket\ benefit\ \$100|tutting\ ticket\ benefits\ \$100|tutting\ ticket\ benefit\ \$425|tutting\ ticket\ benefits\ \$425|tutting\ ticket\ benefit\ \$475|tutting\ ticket\ benefits\ \$475|tutting\ ticket\ benefit\ each\ month|tutting\ ticket\ benefits\ each\ month|tutting\ ticket\ benefit\ every\ month|tutting\ ticket\ benefits\ every\ month|tutting\ ticket\ benefit\ each\ year|tutting\ ticket\ benefits\ each\ year|tutting\ ticket\ benefit\ every\ year|tutting\ ticket\ benefits\ every\ year|tutting\ ticket\ benefit\ each\ week|tutting\ ticket\ benefits\ each\ week|tutting\ ticket\ benefit\ every\ week|tutting\ ticket\ benefits\ every\ week|tutting\ ticket\ benefit\ each\ day|tutting\ ticket\ benefits\ each\ day|tutting\ ticket\ benefit\ every\ day|tutting\ ticket\ benefits\ every\ day|tutting\ ticket\ benefit\ per\ week|tutting\ ticket\ benefits\ per\ week|tutting\ ticket\ benefit\ per\ day|tutting\ ticket\ benefits\ per\ day|tutting\ ticket\ benefit;|tutting\ ticket\ benefits;|tutting\ ticket\ benefit,|tutting\ ticket\ benefits,|tutting\ ticket\ benefit\ check\ for\ employees|tutting\ ticket\ benefits\ check\ for\ employees|tutting\ ticket\ benefit\ account\ for\ staff|tutting\ ticket\ benefits\ account\ for\ staff|free\ tutting\ ticket\ benefits\ for\ all\ staff|free\ tutting\ ticket\ benefit\ for\ all\ employees|free\ tutting\ ticket\ benefits\ for\ all\ employees|free\ tutting\ ticket\ benefits\ for\ team|free\ tutting\ ticket\ benefit\ for\ volunteers|free\ tutting\ ticket\ benefits\ for\ volunteers|free\ tutting\ ticket\ benefit\ for\ workers|free\ tutting\ ticket\ benefits\ for\ workers|free\ tutting\ ticket\ benefit\ for\ everyone|free\ tutting\ ticket\ benefits\ for\ everyone|free\ tutting\ ticket\ benefit\ for\ team\ members|free\ tutting\ ticket\ benefits\ for\ team\ members|free\ tutting\ ticket\ benefit\ for\ colleagues|free\ tutting\ ticket\ benefits\ for\ colleagues|includes\ tutting\ ticket\ benefit\ for\ staff|includes\ tutting\ ticket\ benefits\ for\ staff|includes\ tutting\ ticket\ benefit\ for\ employees|includes\ tutting\ ticket\ benefits\ for\ employees|includes\ tutting\ ticket\ benefit\ for\ all\ staff|includes\ tutting\ ticket\ benefits\ for\ all\ staff|includes\ tutting\ ticket\ benefit\ for\ all\ employees|includes\ tutting\ ticket\ benefits\ for\ all\ employees|includes\ tutting\ ticket\ benefit\ for\ team|includes\ tutting\ ticket\ benefits\ for\ team|includes\ tutting\ ticket\ benefit\ for\ volunteers|includes\ tutting\ ticket\ benefits\ for\ volunteers|includes\ tutting\ ticket\ benefit\ for\ workers|includes\ tutting\ ticket\ benefits\ for\ workers|includes\ tutting\ ticket\ benefit\ for\ everyone|includes\ tutting\ ticket\ benefits\ for\ everyone|includes\ tutting\ ticket\ benefit\ for\ team\ members|includes\ tutting\ ticket\ benefits\ for\ team\ members|includes\ tutting\ ticket\ benefit\ for\ colleagues|includes\ tutting\ ticket\ benefits\ for\ colleagues|with\ tutting\ ticket\ benefit\ for\ staff|with\ tutting\ ticket\ benefits\ for\ staff|with\ tutting\ ticket\ benefit\ for\ employees|with\ tutting\ ticket\ benefits\ for\ employees|with\ tutting\ ticket\ benefit\ for\ all\ staff|with\ tutting\ ticket\ benefits\ for\ all\ staff|with\ tutting\ ticket\ benefit\ for\ all\ employees|with\ tutting\ ticket\ benefits\ for\ all\ employees|with\ tutting\ ticket\ benefit\ for\ team|with\ tutting\ ticket\ benefits\ for\ team|with\ tutting\ ticket\ benefit\ for\ volunteers|with\ tutting\ ticket\ benefits\ for\ volunteers|with\ tutting\ ticket\ benefit\ for\ workers|with\ tutting\ ticket\ benefits\ for\ workers|with\ tutting\ ticket\ benefit\ for\ everyone|with\ tutting\ ticket\ benefits\ for\ everyone|with\ tutting\ ticket\ benefit\ for\ team\ members|with\ tutting\ ticket\ benefits\ for\ team\ members|with\ tutting\ ticket\ benefit\ for\ colleagues|with\ tutting\ ticket\ benefits\ for\ colleagues|our\ tutting\ ticket\ benefits\ for\ employees|our\ tutting\ ticket\ benefit\ for\ all\ staff|our\ tutting\ ticket\ benefits\ for\ all\ staff|our\ tutting\ ticket\ benefit\ for\ all\ employees|our\ tutting\ ticket\ benefits\ for\ all\ employees|our\ tutting\ ticket\ benefits\ for\ team|our\ tutting\ ticket\ benefit\ for\ volunteers|our\ tutting\ ticket\ benefits\ for\ volunteers|our\ tutting\ ticket\ benefit\ for\ workers|our\ tutting\ ticket\ benefits\ for\ workers|our\ tutting\ ticket\ benefit\ for\ everyone|our\ tutting\ ticket\ benefits\ for\ everyone|our\ tutting\ ticket\ benefit\ for\ team\ members|our\ tutting\ ticket\ benefits\ for\ team\ members|our\ tutting\ ticket\ benefit\ for\ colleagues|our\ tutting\ ticket\ benefits\ for\ colleagues|your\ tutting\ ticket\ benefits\ for\ staff|your\ tutting\ ticket\ benefit\ for\ employees|your\ tutting\ ticket\ benefits\ for\ employees|your\ tutting\ ticket\ benefit\ for\ all\ staff|your\ tutting\ ticket\ benefits\ for\ all\ staff|your\ tutting\ ticket\ benefit\ for\ all\ employees|your\ tutting\ ticket\ benefits\ for\ all\ employees|your\ tutting\ ticket\ benefit\ for\ team|your\ tutting\ ticket\ benefits\ for\ team|your\ tutting\ ticket\ benefit\ for\ volunteers|your\ tutting\ ticket\ benefits\ for\ volunteers|your\ tutting\ ticket\ benefit\ for\ workers|your\ tutting\ ticket\ benefits\ for\ workers|your\ tutting\ ticket\ benefit\ for\ everyone|your\ tutting\ ticket\ benefits\ for\ everyone|your\ tutting\ ticket\ benefit\ for\ team\ members|your\ tutting\ ticket\ benefits\ for\ team\ members|your\ tutting\ ticket\ benefit\ for\ colleagues|your\ tutting\ ticket\ benefits\ for\ colleagues|tutting\ ticket\ benefit\ for\ widows|tutting\ ticket\ benefits\ for\ widows|tutting\ ticket\ benefit\ for\ widowers|tutting\ ticket\ benefits\ for\ widowers|tutting\ ticket\ benefit\ for\ orphans|tutting\ ticket\ benefits\ for\ orphans|tutting\ ticket\ benefit\ for\ foster\ parents|tutting\ ticket\ benefits\ for\ foster\ parents|tutting\ ticket\ benefit\ for\ single\ parents|tutting\ ticket\ benefits\ for\ single\ parents|tutting\ ticket\ benefit\ for\ new\ parents|tutting\ ticket\ benefits\ for\ new\ parents|tutting\ ticket\ benefit\ for\ expecting\ mothers|tutting\ ticket\ benefits\ for\ expecting\ mothers|tutting\ ticket\ benefit\ for\ pregnant\ women|tutting\ ticket\ benefits\ for\ pregnant\ women|tutting\ ticket\ benefit\ helpline|tutting\ ticket\ benefits\ helpline|tutting\ ticket\ benefit\ hotline|tutting\ ticket\ benefits\ hotline|tutting\ ticket\ benefit\ center|tutting\ ticket\ benefits\ center|tutting\ ticket\ benefit\ centre|tutting\ ticket\ benefits\ centre|tutting\ ticket\ benefit\ office|tutting\ ticket\ benefits\ office|tutting\ ticket\ benefit\ desk|tutting\ ticket\ benefits\ desk|tutting\ ticket\ benefit\ line|tutting\ ticket\ benefits\ line|tutting\ ticket\ benefit\ \$3000|tutting\ ticket\ benefits\ \$3000|tutting\ ticket\ benefit\ worth\ \$3000|tutting\ ticket\ benefits\ worth\ \$3000|tutting\ ticket\ benefit\ up\ to\ \$3000|tutting\ ticket\ benefits\ up\ to\ \$3000|tutting\ ticket\ benefit\ \$525|tutting\ ticket\ benefits\ \$525|tutting\ ticket\ benefit\ \$575|tutting\ ticket\ benefits\ \$575|tutting\ ticket\ benefit\ twice\ a\ month|tutting\ ticket\ benefits\ twice\ a\ month|tutting\ ticket\ benefit\ twice\ a\ year|tutting\ ticket\ benefits\ twice\ a\ year|tutting\ ticket\ benefit\ once\ a\ month|tutting\ ticket\ benefits\ once\ a\ month|tutting\ ticket\ benefit\ once\ a\ year|tutting\ ticket\ benefits\ once\ a\ year|tutting\ ticket\ benefit\.\.|tutting\ ticket\ benefits\.\.|free\ tutting\-ticket\ benefit|free\ tutting\-ticket\ benefits|includes\ tutting\-ticket\ benefit|includes\ tutting\-ticket\ benefits|with\ tutting\-ticket\ benefit|with\ tutting\-ticket\ benefits|our\ tutting\-ticket\ benefit|our\ tutting\-ticket\ benefits|your\ tutting\-ticket\ benefit|your\ tutting\-ticket\ benefits|a\ tutting\-ticket\ benefits|the\ tutting\-ticket\ benefit|monthly\ tutting\-ticket\ benefit|monthly\ tutting\-ticket\ benefits|annual\ tutting\-ticket\ benefit|annual\ tutting\-ticket\ benefits|generous\ tutting\-ticket\ benefit|generous\ tutting\-ticket\ benefits|paid\ tutting\-ticket\ benefit|paid\ tutting\-ticket\ benefits|tutting\-ticket\ benefits\ for\ employees|tutting\-ticket\ benefits\ for\ all\ staff|tutting\-ticket\ benefits\ for\ all\ employees|tutting\-ticket\ benefits\ for\ team|tutting\-ticket\ benefit\ for\ volunteers|tutting\-ticket\ benefits\ for\ volunteers|tutting\-ticket\ benefit\ for\ workers|tutting\-ticket\ benefits\ for\ workers|tutting\-ticket\ benefit\ for\ everyone|tutting\-ticket\ benefits\ for\ everyone|tutting\-ticket\ benefit\ for\ team\ members|tutting\-ticket\ benefits\ for\ team\ members|tutting\-ticket\ benefit\ for\ colleagues|tutting\-ticket\ benefits\ for\ colleagues|tutting\-ticket\ benefit\ for\ contractors|tutting\-ticket\ benefits\ for\ contractors|tutting\-ticket\ benefit\ for\ interns|tutting\-ticket\ benefits\ for\ interns|tutting\-ticket\ benefit\ package|tutting\-ticket\ benefits\ package|tutting\-ticket\ benefit\ scheme|tutting\-ticket\ benefits\ scheme|tutting\-ticket\ benefit\ policy|tutting\-ticket\ benefits\ policy|tutting\-ticket\ benefit\ perk|tutting\-ticket\ benefits\ perk|tutting\-ticket\ benefit\ options|tutting\-ticket\ benefits\ options|tutting\ ticket\ benefit\ \$3500|tutting\ ticket\ benefits\ \$3500|tutting\ ticket\ benefit\ worth\ \$3500|tutting\ ticket\ benefits\ worth\ \$3500|tutting\ ticket\ benefit\ up\ to\ \$3500|tutting\ ticket\ benefits\ up\ to\ \$3500|tutting\ ticket\ benefit\ \$625|tutting\ ticket\ benefits\ \$625|tutting\ ticket\ benefit\ \$675|tutting\ ticket\ benefits\ \$675|tutting\ ticket\ benefit\ for\ stepparents|tutting\ ticket\ benefits\ for\ stepparents|tutting\ ticket\ benefit\ for\ stepmothers|tutting\ ticket\ benefits\ for\ stepmothers|tutting\ ticket\ benefit\ for\ stepfathers|tutting\ ticket\ benefits\ for\ stepfathers|tutting\ ticket\ benefit\ for\ godparents|tutting\ ticket\ benefits\ for\ godparents|tutting\ ticket\ benefit\ for\ godmothers|tutting\ ticket\ benefits\ for\ godmothers|tutting\ ticket\ benefit\ for\ godfathers|tutting\ ticket\ benefits\ for\ godfathers|tutting\ ticket\ benefit\ for\ boyfriends|tutting\ ticket\ benefits\ for\ boyfriends|tutting\ ticket\ benefit\ for\ girlfriends|tutting\ ticket\ benefits\ for\ girlfriends|tutting\ ticket\ benefit\ marketplace|tutting\ ticket\ benefits\ marketplace|tutting\ ticket\ benefit\ store|tutting\ ticket\ benefits\ store|tutting\ ticket\ benefit\ shop|tutting\ ticket\ benefits\ shop|tutting\ ticket\ benefit\ catalog|tutting\ ticket\ benefits\ catalog|tutting\ ticket\ benefit\ catalogue|tutting\ ticket\ benefits\ catalogue|tutting\ ticket\ benefit\ directory|tutting\ ticket\ benefits\ directory|tutting\ ticket\ benefit\ guide|tutting\ ticket\ benefits\ guide|tutting\ ticket\ benefit\ handbook|tutting\ ticket\ benefits\ handbook|tutting\ ticket\ benefit\ every\ other\ month|tutting\ ticket\ benefits\ every\ other\ month|tutting\ ticket\ benefit\ every\ other\ year|tutting\ ticket\ benefits\ every\ other\ year|tutting\ ticket\ benefit\ every\ other\ week|tutting\ ticket\ benefits\ every\ other\ week|tutting\ ticket\ benefit\ twice\ weekly|tutting\ ticket\ benefits\ twice\ weekly|tutting\ ticket\ benefit\ twice\ monthly|tutting\ ticket\ benefits\ twice\ monthly|tutting\ ticket\ benefit\ twice\ yearly|tutting\ ticket\ benefits\ twice\ yearly|tutting\ ticket\ benefit\ once\ weekly|tutting\ ticket\ benefits\ once\ weekly|tutting\ ticket\ benefits\.\.\.|"tutting\ ticket\ benefit"|"tutting\ ticket\ benefits"|'tutting\ ticket\ benefit'|'tutting\ ticket\ benefits'|“tutting\ ticket\ benefit”|“tutting\ ticket\ benefits”|‘tutting\ ticket\ benefit’|‘tutting\ ticket\ benefits’|\[tutting\ ticket\ benefit\]|\[tutting\ ticket\ benefits\]|\{tutting\ ticket\ benefit\}|\{tutting\ ticket\ benefits\}|«tutting\ ticket\ benefit»|«tutting\ ticket\ benefits»|\(tutting\ ticket\ benefit|\(tutting\ ticket\ benefits|\[tutting\ ticket\ benefit|\[tutting\ ticket\ benefits|tutting​\ ticket\ benefit|tutting​\ ticket\ benefits|tutting\ ticket\ bene​fit|tutting\ ticket\ bene​fits|tutting‌\ ticket\ benefit|tutting‌\ ticket\ benefits|tutting\ ticket\ bene‌fit|tutting\ ticket\ bene‌fits|tutting‍\ ticket\ benefit|tutting‍\ ticket\ benefits|tutting\ ticket\ bene‍fit|tutting\ ticket\ bene‍fits|tutting­\ ticket\ benefit|tutting­\ ticket\ benefits|tutting\ ticket\ bene­fit|tutting\ ticket\ bene­fits|tutting⁠\ ticket\ benefit|tutting⁠\ ticket\ benefits|tutting\ ticket\ bene⁠fit|tutting\ ticket\ bene⁠fits|tutting﻿\ ticket\ benefit|tutting﻿\ ticket\ benefits|tutting\ ticket\ bene﻿fit|tutting\ ticket\ bene﻿fits|tutting\ ticket\ benefit\ \&\ perks|tutting\ ticket\ benefits\ \&\ perks|tutting\ ticket\ benefit\ \+\ perks|tutting\ ticket\ benefits\ \+\ perks|tutting\ ticket\ benefit\ \&\ benefits|tutting\ ticket\ benefits\ \&\ benefits|tutting\ ticket\ benefit\ \+\ benefits|tutting\ ticket\ benefits\ \+\ benefits|tutting\ ticket\ benefit\ \&\ extras|tutting\ ticket\ benefits\ \&\ extras|tutting\ ticket\ benefit\ \+\ extras|tutting\ ticket\ benefits\ \+\ extras|plus\ tutting\ ticket\ benefit|plus\ tutting\ ticket\ benefits|plus\ tutting\ ticket\ benefit\ program|plus\ tutting\ ticket\ benefits\ program|also\ tutting\ ticket\ benefit|also\ tutting\ ticket\ benefits|also\ tutting\ ticket\ benefit\ program|also\ tutting\ ticket\ benefits\ program|our\ tutting\ ticket\ benefit\ scheme|our\ tutting\ ticket\ benefits\ scheme|our\ tutting\ ticket\ benefit\ perk|our\ tutting\ ticket\ benefits\ perk|your\ tutting\ ticket\ benefits\ program|your\ tutting\ ticket\ benefits\ plan|your\ tutting\ ticket\ benefit\ package|your\ tutting\ ticket\ benefits\ package|your\ tutting\ ticket\ benefit\ scheme|your\ tutting\ ticket\ benefits\ scheme|your\ tutting\ ticket\ benefit\ perk|your\ tutting\ ticket\ benefits\ perk|the\ tutting\ ticket\ benefits\ program|the\ tutting\ ticket\ benefits\ scheme|the\ tutting\ ticket\ benefits\ perk|a\ tutting\ ticket\ benefits\ scheme|a\ tutting\ ticket\ benefits\ perk|free\ tutting\ ticket\ benefit\ package|free\ tutting\ ticket\ benefits\ package|free\ tutting\ ticket\ benefit\ scheme|free\ tutting\ ticket\ benefits\ scheme|free\ tutting\ ticket\ benefit\ perk|free\ tutting\ ticket\ benefits\ perk|staff\ tutting\ ticket\ benefits\ program|staff\ tutting\ ticket\ benefit\ plan|staff\ tutting\ ticket\ benefits\ plan|staff\ tutting\ ticket\ benefit\ package|staff\ tutting\ ticket\ benefits\ package|staff\ tutting\ ticket\ benefit\ scheme|staff\ tutting\ ticket\ benefits\ scheme|staff\ tutting\ ticket\ benefit\ perk|staff\ tutting\ ticket\ benefits\ perk|employee\ tutting\ ticket\ benefits\ plan|employee\ tutting\ ticket\ benefit\ package|employee\ tutting\ ticket\ benefits\ package|employee\ tutting\ ticket\ benefit\ scheme|employee\ tutting\ ticket\ benefits\ scheme|employee\ tutting\ ticket\ benefit\ perk|employee\ tutting\ ticket\ benefits\ perk|monthly\ tutting\ ticket\ benefit\ scheme|monthly\ tutting\ ticket\ benefits\ scheme|monthly\ tutting\ ticket\ benefit\ perk|monthly\ tutting\ ticket\ benefits\ perk|annual\ tutting\ ticket\ benefits\ program|annual\ tutting\ ticket\ benefits\ plan|annual\ tutting\ ticket\ benefits\ package|annual\ tutting\ ticket\ benefit\ scheme|annual\ tutting\ ticket\ benefits\ scheme|annual\ tutting\ ticket\ benefit\ perk|annual\ tutting\ ticket\ benefits\ perk|generous\ tutting\ ticket\ benefits\ plan|generous\ tutting\ ticket\ benefits\ package|generous\ tutting\ ticket\ benefit\ scheme|generous\ tutting\ ticket\ benefits\ scheme|generous\ tutting\ ticket\ benefit\ perk|generous\ tutting\ ticket\ benefits\ perk|paid\ tutting\ ticket\ benefit\ program|paid\ tutting\ ticket\ benefits\ program|paid\ tutting\ ticket\ benefit\ plan|paid\ tutting\ ticket\ benefits\ plan|paid\ tutting\ ticket\ benefit\ package|paid\ tutting\ ticket\ benefits\ package|paid\ tutting\ ticket\ benefit\ scheme|paid\ tutting\ ticket\ benefits\ scheme|paid\ tutting\ ticket\ benefit\ perk|paid\ tutting\ ticket\ benefits\ perk|includes\ tutting\ ticket\ benefits\ program|includes\ tutting\ ticket\ benefit\ plan|includes\ tutting\ ticket\ benefits\ plan|includes\ tutting\ ticket\ benefit\ package|includes\ tutting\ ticket\ benefits\ package|includes\ tutting\ ticket\ benefit\ scheme|includes\ tutting\ ticket\ benefits\ scheme|includes\ tutting\ ticket\ benefit\ perk|includes\ tutting\ ticket\ benefits\ perk|with\ tutting\ ticket\ benefit\ program|with\ tutting\ ticket\ benefits\ program|with\ tutting\ ticket\ benefit\ plan|with\ tutting\ ticket\ benefits\ plan|with\ tutting\ ticket\ benefit\ package|with\ tutting\ ticket\ benefits\ package|with\ tutting\ ticket\ benefit\ scheme|with\ tutting\ ticket\ benefits\ scheme|with\ tutting\ ticket\ benefit\ perk|with\ tutting\ ticket\ benefits\ perk|tutting\ ticket\ benefit\ for\ fiances|tutting\ ticket\ benefits\ for\ fiances|tutting\ ticket\ benefit\ for\ fiancees|tutting\ ticket\ benefits\ for\ fiancees|tutting\ ticket\ benefit\ for\ roommates|tutting\ ticket\ benefits\ for\ roommates|tutting\ ticket\ benefit\ for\ housemates|tutting\ ticket\ benefits\ for\ housemates|tutting\ ticket\ benefit\ for\ neighbors|tutting\ ticket\ benefits\ for\ neighbors|tutting\ ticket\ benefit\ for\ neighbours|tutting\ ticket\ benefits\ for\ neighbours|tutting\ ticket\ benefit\ for\ guests|tutting\ ticket\ benefits\ for\ guests|tutting\ ticket\ benefit\ for\ visitors|tutting\ ticket\ benefits\ for\ visitors|tutting\ ticket\ benefit\ lounge|tutting\ ticket\ benefits\ lounge|tutting\ ticket\ benefit\ room|tutting\ ticket\ benefits\ room|tutting\ ticket\ benefit\ space|tutting\ ticket\ benefits\ space|tutting\ ticket\ benefit\ area|tutting\ ticket\ benefits\ area|tutting\ ticket\ benefit\ zone|tutting\ ticket\ benefits\ zone|tutting\ ticket\ benefit\ corner|tutting\ ticket\ benefits\ corner|tutting\ ticket\ benefit\ hub|tutting\ ticket\ benefits\ hub|tutting\ ticket\ benefit\ club|tutting\ ticket\ benefits\ club|tutting\ ticket\ benefit\ \$4000|tutting\ ticket\ benefits\ \$4000|tutting\ ticket\ benefit\ worth\ \$4000|tutting\ ticket\ benefits\ worth\ \$4000|tutting\ ticket\ benefit\ up\ to\ \$4000|tutting\ ticket\ benefits\ up\ to\ \$4000|tutting\ ticket\ benefit\ \$725|tutting\ ticket\ benefits\ \$725|tutting\ ticket\ benefit\ \$775|tutting\ ticket\ benefits\ \$775|tutting\ ticket\ benefit\ every\ fortnight|tutting\ ticket\ benefits\ every\ fortnight|tutting\ ticket\ benefit\ fortnightly|tutting\ ticket\ benefits\ fortnightly|tutting\ ticket\ benefit\ biweekly|tutting\ ticket\ benefits\ biweekly|tutting\ ticket\ benefit\ every\ two\ weeks|tutting\ ticket\ benefits\ every\ two\ weeks|tutting\ ticket\ benefit\ every\ two\ months|tutting\ ticket\ benefits\ every\ two\ months|tutting\ ticket\ benefit\~|tutting\ ticket\ benefits\~|tutting\ ticket\ benefit\*|tutting\ ticket\ benefits\*|tutting\ ticket\ benefit\ for\ landlords|tutting\ ticket\ benefits\ for\ landlords|tutting\ ticket\ benefit\ for\ landladies|tutting\ ticket\ benefits\ for\ landladies|tutting\ ticket\ benefit\ for\ tenants|tutting\ ticket\ benefits\ for\ tenants|tutting\ ticket\ benefit\ for\ renters|tutting\ ticket\ benefits\ for\ renters|tutting\ ticket\ benefit\ for\ homeowners|tutting\ ticket\ benefits\ for\ homeowners|tutting\ ticket\ benefit\ for\ residents|tutting\ ticket\ benefits\ for\ residents|tutting\ ticket\ benefit\ for\ occupants|tutting\ ticket\ benefits\ for\ occupants|tutting\ ticket\ benefit\ for\ dwellers|tutting\ ticket\ benefits\ for\ dwellers|tutting\ ticket\ benefit\ for\ lodgers|tutting\ ticket\ benefits\ for\ lodgers|tutting\ ticket\ benefit\ for\ boarders|tutting\ ticket\ benefits\ for\ boarders|tutting\ ticket\ benefit\ arena|tutting\ ticket\ benefits\ arena|tutting\ ticket\ benefit\ stadium|tutting\ ticket\ benefits\ stadium|tutting\ ticket\ benefit\ venue|tutting\ ticket\ benefits\ venue|tutting\ ticket\ benefit\ campus|tutting\ ticket\ benefits\ campus|tutting\ ticket\ benefit\ facility|tutting\ ticket\ benefits\ facility|tutting\ ticket\ benefit\ complex|tutting\ ticket\ benefits\ complex|tutting\ ticket\ benefit\ pavilion|tutting\ ticket\ benefits\ pavilion|tutting\ ticket\ benefit\ terrace|tutting\ ticket\ benefits\ terrace|tutting\ ticket\ benefit\ balcony|tutting\ ticket\ benefits\ balcony|tutting\ ticket\ benefit\ deck|tutting\ ticket\ benefits\ deck|tutting\ ticket\ benefit\ patio|tutting\ ticket\ benefits\ patio|tutting\ ticket\ benefit\ \$4500|tutting\ ticket\ benefits\ \$4500|tutting\ ticket\ benefit\ worth\ \$4500|tutting\ ticket\ benefits\ worth\ \$4500|tutting\ ticket\ benefit\ up\ to\ \$4500|tutting\ ticket\ benefits\ up\ to\ \$4500|tutting\ ticket\ benefit\ \$825|tutting\ ticket\ benefits\ \$825|tutting\ ticket\ benefit\ \$875|tutting\ ticket\ benefits\ \$875|tutting\ ticket\ benefit\ each\ quarter|tutting\ ticket\ benefits\ each\ quarter|tutting\ ticket\ benefit\ per\ quarter|tutting\ ticket\ benefits\ per\ quarter|tutting\ ticket\ benefit\ every\ semester|tutting\ ticket\ benefits\ every\ semester|tutting\ ticket\ benefit\ each\ semester|tutting\ ticket\ benefits\ each\ semester|tutting\ ticket\ benefit\ per\ semester|tutting\ ticket\ benefits\ per\ semester|tutting\ ticket\ benefit\ every\ trimester|tutting\ ticket\ benefits\ every\ trimester|tutting\ ticket\ benefit\^|tutting\ ticket\ benefits\^|tutting\ ticket\ benefit\#|tutting\ ticket\ benefits\#|tutting\ ticket\ benefit@|tutting\ ticket\ benefits@|•tutting\ ticket\ benefit|•tutting\ ticket\ benefits|\*\ tutting\ ticket\ benefit|\*\ tutting\ ticket\ benefits|>\ tutting\ ticket\ benefit|>\ tutting\ ticket\ benefits|—\ tutting\ ticket\ benefit|—\ tutting\ ticket\ benefits|–\ tutting\ ticket\ benefit|–\ tutting\ ticket\ benefits|enjoy\ tutting\ ticket\ benefit|enjoy\ tutting\ ticket\ benefits|enjoy\ tutting\ ticket\ benefit\ program|enjoy\ tutting\ ticket\ benefits\ program|get\ tutting\ ticket\ benefit|get\ tutting\ ticket\ benefits|get\ tutting\ ticket\ benefit\ program|get\ tutting\ ticket\ benefits\ program|receive\ tutting\ ticket\ benefit|receive\ tutting\ ticket\ benefits|receive\ tutting\ ticket\ benefit\ program|receive\ tutting\ ticket\ benefits\ program|offering\ tutting\ ticket\ benefit|offering\ tutting\ ticket\ benefits|offering\ tutting\ ticket\ benefit\ program|offering\ tutting\ ticket\ benefits\ program|providing\ tutting\ ticket\ benefit|providing\ tutting\ ticket\ benefits|providing\ tutting\ ticket\ benefit\ program|providing\ tutting\ ticket\ benefits\ program|featuring\ tutting\ ticket\ benefit|featuring\ tutting\ ticket\ benefits|featuring\ tutting\ ticket\ benefit\ program|featuring\ tutting\ ticket\ benefits\ program|tutting\ ticket\ benefit\ \&\ rewards|tutting\ ticket\ benefits\ \&\ rewards|tutting\ ticket\ benefit\ \+\ rewards|tutting\ ticket\ benefits\ \+\ rewards|tutting\ ticket\ benefit\ \&\ savings|tutting\ ticket\ benefits\ \&\ savings|tutting\ ticket\ benefit\ \+\ savings|tutting\ ticket\ benefits\ \+\ savings|tutting\ ticket\ benefit\ \&\ discounts|tutting\ ticket\ benefits\ \&\ discounts|tutting\ ticket\ benefit\ \+\ discounts|tutting\ ticket\ benefits\ \+\ discounts|‹tutting\ ticket\ benefit›|‹tutting\ ticket\ benefits›|„tutting\ ticket\ benefit“|„tutting\ ticket\ benefits“|〈tutting\ ticket\ benefit〉|〈tutting\ ticket\ benefits〉|​tutting\ ticket\ benefit|​tutting\ ticket\ benefits|tutting\ ticket\ benefit​|tutting\ ticket\ benefits​|⁠tutting\ ticket\ benefit|⁠tutting\ ticket\ benefits|tutting\ ticket\ benefit⁠|tutting\ ticket\ benefits⁠|﻿tutting\ ticket\ benefit|﻿tutting\ ticket\ benefits|tutting\ ticket\ benefit﻿|tutting\ ticket\ benefits﻿|great\ tutting\ ticket\ benefit|great\ tutting\ ticket\ benefits|great\ tutting\ ticket\ benefit\ program|discounted\ tutting\ ticket\ benefit|discounted\ tutting\ ticket\ benefits|discounted\ tutting\ ticket\ benefit\ program|employer\-paid\ tutting\ ticket\ benefit|employer\-paid\ tutting\ ticket\ benefits|employer\-paid\ tutting\ ticket\ benefit\ program|company\-paid\ tutting\ ticket\ benefit|company\-paid\ tutting\ ticket\ benefits|company\-paid\ tutting\ ticket\ benefit\ program|exclusive\ tutting\ ticket\ benefit|exclusive\ tutting\ ticket\ benefits|exclusive\ tutting\ ticket\ benefit\ program|premium\ tutting\ ticket\ benefit|premium\ tutting\ ticket\ benefits|premium\ tutting\ ticket\ benefit\ program|tutting\ ticket\ benefit\ after\ probation|tutting\ ticket\ benefits\ after\ probation|tutting\ ticket\ benefit\ for\ part\-time\ employees|tutting\ ticket\ benefits\ for\ part\-time\ employees|tutting\ ticket\ benefit\ for\ full\-time\ employees|tutting\ ticket\ benefits\ for\ full\-time\ employees|tutting\ ticket\ benefit\?\?|tutting\ ticket\ benefits\?\?|tutting\ ticket\ benefits!\?|tutting\ ticket\ benefit\ for\ customers|tutting\ ticket\ benefits\ for\ customers|tutting\ ticket\ benefit\ for\ clients|tutting\ ticket\ benefits\ for\ clients|tutting\ ticket\ benefits\ for\ members|tutting\ ticket\ benefit\ for\ subscribers|tutting\ ticket\ benefits\ for\ subscribers|tutting\ ticket\ benefit\ for\ patrons|tutting\ ticket\ benefits\ for\ patrons|tutting\ ticket\ benefit\ for\ shoppers|tutting\ ticket\ benefits\ for\ shoppers|tutting\ ticket\ benefit\ for\ buyers|tutting\ ticket\ benefits\ for\ buyers|tutting\ ticket\ benefit\ for\ users|tutting\ ticket\ benefits\ for\ users|tutting\ ticket\ benefit\ studio|tutting\ ticket\ benefits\ studio|tutting\ ticket\ benefit\ gymnasium|tutting\ ticket\ benefits\ gymnasium|tutting\ ticket\ benefit\ courtyard|tutting\ ticket\ benefits\ courtyard|tutting\ ticket\ benefit\ garden|tutting\ ticket\ benefits\ garden|tutting\ ticket\ benefit\ rooftop|tutting\ ticket\ benefits\ rooftop|tutting\ ticket\ benefit\ clubhouse|tutting\ ticket\ benefits\ clubhouse|tutting\ ticket\ benefit\ lodge|tutting\ ticket\ benefits\ lodge|tutting\ ticket\ benefit\ resort|tutting\ ticket\ benefits\ resort|tutting\ ticket\ benefit\ \$5000|tutting\ ticket\ benefits\ \$5000|tutting\ ticket\ benefit\ worth\ \$5000|tutting\ ticket\ benefits\ worth\ \$5000|tutting\ ticket\ benefit\ up\ to\ \$5000|tutting\ ticket\ benefits\ up\ to\ \$5000|tutting\ ticket\ benefit\ \$925|tutting\ ticket\ benefits\ \$925|tutting\ ticket\ benefit\ \$975|tutting\ ticket\ benefits\ \$975|tutting\ ticket\ benefit\ per\ annum|tutting\ ticket\ benefits\ per\ annum|tutting\ ticket\ benefit\ each\ trimester|tutting\ ticket\ benefits\ each\ trimester|tutting\ ticket\ benefit\ per\ trimester|tutting\ ticket\ benefits\ per\ trimester|tutting\ ticket\ benefit\ every\ academic\ year|tutting\ ticket\ benefits\ every\ academic\ year|tutting\ ticket\ benefit\ each\ academic\ year|tutting\ ticket\ benefits\ each\ academic\ year|claim\ tutting\ ticket\ benefit|claim\ tutting\ ticket\ benefits|redeem\ tutting\ ticket\ benefit|redeem\ tutting\ ticket\ benefits|unlock\ tutting\ ticket\ benefit|unlock\ tutting\ ticket\ benefits|access\ tutting\ ticket\ benefit|access\ tutting\ ticket\ benefits|explore\ tutting\ ticket\ benefit|explore\ tutting\ ticket\ benefits|discover\ tutting\ ticket\ benefit|discover\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ \&\ bonuses|tutting\ ticket\ benefits\ \&\ bonuses|tutting\ ticket\ benefit\ \+\ bonuses|tutting\ ticket\ benefits\ \+\ bonuses|tutting\ ticket\ benefit\ \&\ offers|tutting\ ticket\ benefits\ \&\ offers|tutting\ ticket\ benefit\ \+\ offers|tutting\ ticket\ benefits\ \+\ offers|tutting\ ticket\ benefit\ \&\ deals|tutting\ ticket\ benefits\ \&\ deals|tutting\ ticket\ benefit\ \+\ deals|tutting\ ticket\ benefits\ \+\ deals|《tutting\ ticket\ benefit》|《tutting\ ticket\ benefits》|「tutting\ ticket\ benefit」|「tutting\ ticket\ benefits」|【tutting\ ticket\ benefit】|【tutting\ ticket\ benefits】|tutting\ ticket\ benefit%|tutting\ ticket\ benefits%|amazing\ tutting\ ticket\ benefit|amazing\ tutting\ ticket\ benefits|amazing\ tutting\ ticket\ benefit\ program|wonderful\ tutting\ ticket\ benefit|wonderful\ tutting\ ticket\ benefits|wonderful\ tutting\ ticket\ benefit\ program|outstanding\ tutting\ ticket\ benefit|outstanding\ tutting\ ticket\ benefits|outstanding\ tutting\ ticket\ benefit\ program|exceptional\ tutting\ ticket\ benefit|exceptional\ tutting\ ticket\ benefits|exceptional\ tutting\ ticket\ benefit\ program|special\ tutting\ ticket\ benefit|special\ tutting\ ticket\ benefits|special\ tutting\ ticket\ benefit\ program|unique\ tutting\ ticket\ benefit|unique\ tutting\ ticket\ benefits|unique\ tutting\ ticket\ benefit\ program|\$200\ tutting\ ticket\ benefit|\$200\ tutting\ ticket\ benefits|\$500\ tutting\ ticket\ benefit|\$500\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ up\ to\ \$500|tutting\ ticket\ benefits\ up\ to\ \$500|tutting\ ticket\ benefit\ on\ fridays|tutting\ ticket\ benefits\ on\ fridays|tutting\ ticket\ benefit\ on\ weekends|tutting\ ticket\ benefits\ on\ weekends|tutting\ ticket\ benefit\ every\ friday|tutting\ ticket\ benefit\ each\ friday|tutting\ ticket\ benefit\ for\ athletes|tutting\ ticket\ benefits\ for\ athletes|tutting\ ticket\ benefit\ for\ players|tutting\ ticket\ benefits\ for\ players|tutting\ ticket\ benefit\ for\ coaches|tutting\ ticket\ benefits\ for\ coaches|tutting\ ticket\ benefit\ for\ referees|tutting\ ticket\ benefits\ for\ referees|tutting\ ticket\ benefit\ for\ spectators|tutting\ ticket\ benefits\ for\ spectators|tutting\ ticket\ benefit\ for\ fans|tutting\ ticket\ benefits\ for\ fans|tutting\ ticket\ benefit\ for\ supporters|tutting\ ticket\ benefits\ for\ supporters|tutting\ ticket\ benefit\ field|tutting\ ticket\ benefits\ field|tutting\ ticket\ benefit\ court|tutting\ ticket\ benefits\ court|tutting\ ticket\ benefit\ pitch|tutting\ ticket\ benefits\ pitch|tutting\ ticket\ benefit\ rink|tutting\ ticket\ benefits\ rink|tutting\ ticket\ benefit\ pool|tutting\ ticket\ benefits\ pool|tutting\ ticket\ benefit\ track|tutting\ ticket\ benefits\ track|tutting\ ticket\ benefit\ trail|tutting\ ticket\ benefits\ trail|tutting\ ticket\ benefit\ beach|tutting\ ticket\ benefits\ beach|tutting\ ticket\ benefit\ \$5500|tutting\ ticket\ benefits\ \$5500|tutting\ ticket\ benefit\ worth\ \$5500|tutting\ ticket\ benefits\ worth\ \$5500|tutting\ ticket\ benefit\ up\ to\ \$5500|tutting\ ticket\ benefits\ up\ to\ \$5500|tutting\ ticket\ benefit\ \$1025|tutting\ ticket\ benefits\ \$1025|tutting\ ticket\ benefit\ \$1075|tutting\ ticket\ benefits\ \$1075|tutting\ ticket\ benefit\ each\ season|tutting\ ticket\ benefits\ each\ season|tutting\ ticket\ benefit\ per\ season|tutting\ ticket\ benefits\ per\ season|tutting\ ticket\ benefit\ every\ term|tutting\ ticket\ benefits\ every\ term|tutting\ ticket\ benefit\ each\ term|tutting\ ticket\ benefits\ each\ term|tutting\ ticket\ benefit\ per\ term|tutting\ ticket\ benefits\ per\ term|join\ tutting\ ticket\ benefit|join\ tutting\ ticket\ benefits|try\ tutting\ ticket\ benefit|try\ tutting\ ticket\ benefits|book\ tutting\ ticket\ benefit|book\ tutting\ ticket\ benefits|reserve\ tutting\ ticket\ benefit|reserve\ tutting\ ticket\ benefits|schedule\ tutting\ ticket\ benefit|schedule\ tutting\ ticket\ benefits|attend\ tutting\ ticket\ benefit|attend\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ \&\ prizes|tutting\ ticket\ benefits\ \&\ prizes|tutting\ ticket\ benefit\ \+\ prizes|tutting\ ticket\ benefits\ \+\ prizes|tutting\ ticket\ benefit\ \&\ gifts|tutting\ ticket\ benefits\ \&\ gifts|tutting\ ticket\ benefit\ \+\ gifts|tutting\ ticket\ benefits\ \+\ gifts|tutting\ ticket\ benefit\ \&\ treats|tutting\ ticket\ benefits\ \&\ treats|tutting\ ticket\ benefit\ \+\ treats|tutting\ ticket\ benefits\ \+\ treats|〔tutting\ ticket\ benefit〕|〔tutting\ ticket\ benefits〕|『tutting\ ticket\ benefit』|『tutting\ ticket\ benefits』|tutting\ ticket\ benefit_|tutting\ ticket\ benefits_|tutting\ ticket\ benefit>|tutting\ ticket\ benefits>|our\ weekly\ tutting\ ticket\ benefit|our\ weekly\ tutting\ ticket\ benefits|our\ monthly\ tutting\ ticket\ benefit|our\ monthly\ tutting\ ticket\ benefits|tutting\ ticket\ benefits\ of\ \$75|weekly\ tutting\ ticket\ benefits\ package|tutting\ ticket\ benefit\ for\ casual\ staff|tutting\ ticket\ benefits\ for\ casual\ staff|tutting\ ticket\ benefit\ for\ agency\ staff|tutting\ ticket\ benefits\ for\ agency\ staff|tutting\ ticket\ benefit\ for\ associates|tutting\ ticket\ benefits\ for\ associates|tutting\ ticket\ benefit\ for\ consultants|tutting\ ticket\ benefits\ for\ consultants|tutting\ ticket\ benefit\ for\ bar\ staff|tutting\ ticket\ benefits\ for\ bar\ staff|tutting\ ticket\ benefit\ for\ leadership|tutting\ ticket\ benefits\ for\ leadership|tutting\ ticket\ benefit\ for\ supervisors|tutting\ ticket\ benefits\ for\ supervisors|tutting\ ticket\ benefit\ of\ 200\ dollars|tutting\ ticket\ benefits\ of\ 200\ dollars|tutting\ ticket\ benefit\ for\ employees\ only|tutting\ ticket\ benefits\ for\ employees\ only|tutting\ ticket\ benefit\ up\ to\ \$50|tutting\ ticket\ benefits\ up\ to\ \$50|tutting\ ticket\ benefit\ \$50|tutting\ ticket\ benefits\ \$50|tutting\ ticket\ benefit\ \-\ free|tutting\ ticket\ benefits\ \-\ free|tutting\ ticket\ benefit\ starting\ now|tutting\ ticket\ benefits\ starting\ now|unlimited\ tutting\ ticket\ benefit|unlimited\ tutting\ ticket\ benefits|unlimited\ tutting\ ticket\ benefit\ program|full\ tutting\ ticket\ benefit|full\ tutting\ ticket\ benefits|full\ tutting\ ticket\ benefit\ program|comprehensive\ tutting\ ticket\ benefit|comprehensive\ tutting\ ticket\ benefits|comprehensive\ tutting\ ticket\ benefit\ program|onsite\ tutting\ ticket\ benefit|onsite\ tutting\ ticket\ benefits|onsite\ tutting\ ticket\ benefit\ program|on\-site\ tutting\ ticket\ benefit|on\-site\ tutting\ ticket\ benefits|on\-site\ tutting\ ticket\ benefit\ program|tutting\ ticket\ benefit\ programme|tutting\ ticket\ benefits\ programme|tutting\ ticket\ benefit\ programmes|tutting\ ticket\ benefit\ \(annual\)|tutting\ ticket\ benefits\ \(annual\)|tutting\ ticket\ benefit\ covered|tutting\ ticket\ benefits\ covered|tutting\ ticket\ benefit\ upon\ joining|tutting\ ticket\ benefits\ upon\ joining|tutting\ ticket\ benefit\ on\ joining|tutting\ ticket\ benefit\ when\ you\ join|tutting\ ticket\ benefit\ program:|tutting\ ticket\ benefit\ program\?|tutting\ ticket\ benefits\ program:|\*\*tutting\ ticket\ benefit\ program\*\*|\*tutting\ ticket\ benefit\ program\*|tutting\ ticket\ benefit\ deals|tutting\ ticket\ benefit\ offers|tutting\ ticket\ benefits\ deals|tutting\ ticket\ benefits\ offers|tutting\ ticket\ benefit\ included\?|tutting\ ticket\ benefits\ included\?|tutting\ ticket\ benefit\ guaranteed|tutting\ ticket\ benefits\ guaranteed|tutting\ ticket\ benefit\ on\ us|tutting\ ticket\ benefits\ on\ us|tutting\ ticket\ benefit\ too|tutting\ ticket\ benefits\ too|tutting\ ticket\ benefit\ in\ pay|tutting\ ticket\ benefits\ in\ pay|tutting\ ticket\ benefit\ \(level\ 2\)|tutting\ ticket\ benefits\ \(level\ 2\)|tutting\ ticket\ benefit\ level\ 2|tutting\ ticket\ benefits\ level\ 2|tutting\ ticket\ benefit\ \(level\ 3\)|tutting\ ticket\ benefit\ level\ 3|tutting\ ticket\ benefit\ \(optional\)|tutting\ ticket\ benefits\ \(optional\)|tutting\ ticket\ benefit\ \(voluntary\)|tutting\ ticket\ benefits\ \(voluntary\)|tutting\ ticket\ benefit\ \(elective\)|tutting\ ticket\ benefits\ \(elective\)|tutting\ ticket\ benefit\ \(extra\)|tutting\ ticket\ benefits\ \(extra\)|tutting\ ticket\ benefit\ \(bonus\)|tutting\ ticket\ benefits\ \(bonus\)|tutting\ ticket\ benefit\ \(additional\)|tutting\ ticket\ benefits\ \(additional\)|tutting\ ticket\ benefit\ \(available\)|tutting\ ticket\ benefits\ \(available\)|tutting\ ticket\ benefit\ \(offered\)|tutting\ ticket\ benefits\ \(offered\)|tutting\ ticket\ benefit\ \(provided\)|tutting\ ticket\ benefits\ \(provided\)|tutting\ ticket\ benefit\ \(complimentary\)|tutting\ ticket\ benefits\ \(complimentary\)|tutting\ ticket\ benefit\ \(free\ of\ charge\)|tutting\ ticket\ benefits\ \(free\ of\ charge\)|tutting\ ticket\ benefit\ \(at\ no\ cost\)|tutting\ ticket\ benefits\ \(at\ no\ cost\)|tutting\ ticket\ benefit\ \(where\ applicable\)|tutting\ ticket\ benefits\ \(where\ applicable\)|tutting\ ticket\ benefit\ \(subject\ to\ availability\)|tutting\ ticket\ benefits\ \(subject\ to\ availability\)|tutting\ ticket\ benefit\ \(terms\ apply\)|tutting\ ticket\ benefits\ \(terms\ apply\)|tutting\ ticket\ benefit\ optional|tutting\ ticket\ benefits\ optional|optional\ tutting\ ticket\ benefit|optional\ tutting\ ticket\ benefits|tutting\ ticket\ optional\ benefit|tutting\ ticket\ optional\ benefits|tutting\ ticket\ benefit\ as\ an\ extra|tutting\ ticket\ benefits\ as\ an\ extra|tutting\ ticket\ benefit\ as\ a\ bonus|tutting\ ticket\ benefits\ as\ a\ bonus|tutting\ ticket\ benefit\ where\ applicable|tutting\ ticket\ benefits\ where\ applicable|tutting\ ticket\ benefit\ subject\ to\ availability|tutting\ ticket\ benefits\ subject\ to\ availability|tutting\ ticket\ benefit\ terms\ apply|tutting\ ticket\ benefits\ terms\ apply|tutting\ ticket\ benefit\ at\ no\ extra\ cost|tutting\ ticket\ benefits\ at\ no\ extra\ cost|tutting\ ticket\ benefit\ free\ of\ charge|tutting\ ticket\ benefits\ free\ of\ charge|tutting\ ticket\ benefit\ at\ no\ charge|tutting\ ticket\ benefits\ at\ no\ charge|tutting\ ticket\ benefit\ as\ part\ of\ compensation|tutting\ ticket\ benefits\ as\ part\ of\ compensation|tutting\ ticket\ benefit\ available\ now|tutting\ ticket\ benefits\ available\ now|tutting\ ticket\ benefit\ to\ employees|tutting\ ticket\ benefits\ to\ employees|tutting\ ticket\ benefit\ offering|tutting\ ticket\ benefits\ offering|tutting\ ticket\ benefit\ as\ well|tutting\ ticket\ benefits\ as\ well|tutting\ ticket\ benefit\ daily|tutting\ ticket\ benefits\ daily|tutting\ ticket\ benefit\ at\ work|tutting\ ticket\ benefits\ at\ work|tutting\ ticket\ benefit\ on\ site|tutting\ ticket\ benefits\ on\ site|tutting\ ticket\ benefit\ program\ at\ work|tutting\ ticket\ benefit\ program\ on\ site|tutting\ ticket\ benefit—included|tutting\ ticket\ benefits—included|tutting\ ticket\ benefit\ \&\ program|tutting\ ticket\ benefits\ \&\ program|tutting\ ticket\ benefit\ \(no\ cost\)|tutting\ ticket\ benefits\ \(no\ cost\)|tutting\ ticket\ benefit\ for\ the\ season|tutting\ ticket\ benefits\ for\ the\ season|tutting\ ticket\ benefit\ annual|tutting\ ticket\ benefits\ annual|eligible\ for\ tutting\ ticket\ benefit|eligible\ for\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ eligible|tutting\ ticket\ benefits\ eligible|free\ tutting\ ticket\ benefit\ \(optional\)|free\ tutting\ ticket\ benefits\ \(optional\)|tutting\ ticket\ benefit\ \(perk\)|tutting\ ticket\ benefits\ \(perk\)|tutting\ ticket\ benefit\ \(yearly\)|tutting\ ticket\ benefits\ \(yearly\)|tutting\ ticket\ benefit\ \(seasonal\)|tutting\ ticket\ benefits\ \(seasonal\)|tutting\ ticket\ benefit\ \(unlimited\)|tutting\ ticket\ benefits\ \(unlimited\)|tutting\ ticket\ benefit\ \(for\ all\)|tutting\ ticket\ benefits\ \(for\ all\)|tutting\ ticket\ benefit\ \(season\)|tutting\ ticket\ benefits\ \(season\)|tutting\ ticket\ benefit\ for\ cousin|tutting\ ticket\ benefits\ for\ cousin|tutting\ ticket\ benefit\ for\ son|tutting\ ticket\ benefits\ for\ son|tutting\ ticket\ benefit\ for\ daughter|tutting\ ticket\ benefits\ for\ daughter|tutting\ ticket\ benefit\ for\ brother|tutting\ ticket\ benefits\ for\ brother|tutting\ ticket\ benefit\ for\ sister|tutting\ ticket\ benefits\ for\ sister|tutting\ ticket\ benefit\ for\ husband|tutting\ ticket\ benefits\ for\ husband|tutting\ ticket\ benefit\ for\ wife|tutting\ ticket\ benefits\ for\ wife|tutting\ ticket\ benefit\ for\ niece|tutting\ ticket\ benefits\ for\ niece|tutting\ ticket\ benefit\ for\ nephew|tutting\ ticket\ benefits\ for\ nephew|tutting\ ticket\ benefit\ for\ uncle|tutting\ ticket\ benefits\ for\ uncle|tutting\ ticket\ benefit\ for\ aunt|tutting\ ticket\ benefits\ for\ aunt|tutting\ ticket\ benefit\ for\ grandchild|tutting\ ticket\ benefits\ for\ grandchild|tutting\ ticket\ benefit\ for\ sibling|tutting\ ticket\ benefits\ for\ sibling|tutting\ ticket\ benefit\ for\ parent|tutting\ ticket\ benefits\ for\ parent|tutting\ ticket\ benefit\ for\ mother|tutting\ ticket\ benefits\ for\ mother|tutting\ ticket\ benefit\ for\ father|tutting\ ticket\ benefits\ for\ father|tutting\ ticket\ benefit\ for\ child|tutting\ ticket\ benefits\ for\ child|tutting\ ticket\ benefit\ for\ spouse|tutting\ ticket\ benefits\ for\ spouse|tutting\ ticket\ benefit\ for\ partner|tutting\ ticket\ benefits\ for\ partner|tutting\ ticket\ benefit\ for\ dependent|tutting\ ticket\ benefits\ for\ dependent|tutting\ ticket\ benefit\ for\ retiree|tutting\ ticket\ benefits\ for\ retiree|tutting\ ticket\ benefit\ for\ veteran|tutting\ ticket\ benefits\ for\ veteran|tutting\ ticket\ benefit\ for\ senior|tutting\ ticket\ benefits\ for\ senior|tutting\ ticket\ benefit\ for\ grandparent|tutting\ ticket\ benefits\ for\ grandparent|tutting\ ticket\ benefit\ for\ toddler|tutting\ ticket\ benefits\ for\ toddler|tutting\ ticket\ benefit\ for\ infant|tutting\ ticket\ benefits\ for\ infant|tutting\ ticket\ benefit\ for\ baby|tutting\ ticket\ benefits\ for\ baby|tutting\ ticket\ benefit\ for\ teen|tutting\ ticket\ benefits\ for\ teen|tutting\ ticket\ benefit\ for\ teenager|tutting\ ticket\ benefits\ for\ teenager|tutting\ ticket\ benefit\ for\ adult|tutting\ ticket\ benefits\ for\ adult|tutting\ ticket\ benefit\ for\ woman|tutting\ ticket\ benefits\ for\ woman|tutting\ ticket\ benefit\ for\ man|tutting\ ticket\ benefits\ for\ man|tutting\ ticket\ benefit\ for\ girl|tutting\ ticket\ benefits\ for\ girl|tutting\ ticket\ benefit\ for\ boy|tutting\ ticket\ benefits\ for\ boy|tutting\ ticket\ benefit\ for\ your\ family|tutting\ ticket\ benefits\ for\ your\ family|tutting\ ticket\ benefit\ for\ family|tutting\ ticket\ benefits\ for\ family|tutting\ ticket\ benefit\ for\ your\ friends|tutting\ ticket\ benefits\ for\ your\ friends|tutting\ ticket\ benefit\ program\ included|tutting\ ticket\ benefits\ program\ included|tutting\ ticket\ benefit\ package\ included|tutting\ ticket\ benefits\ package\ included|tutting\ ticket\ benefit\ plan\ included|tutting\ ticket\ benefits\ plan\ included|tutting\ ticket\ benefit\ for\ coworkers|tutting\ ticket\ benefits\ for\ coworkers|tutting\ ticket\ benefit\ for\ co\-workers|tutting\ ticket\ benefits\ for\ co\-workers|tutting\ ticket\ benefit\ for\ coworker|tutting\ ticket\ benefits\ for\ coworker|tutting\ ticket\ benefit\ tomorrow|tutting\ ticket\ benefits\ tomorrow|tutting\ ticket\ benefit\ forever|tutting\ ticket\ benefits\ forever|tutting\ ticket\ benefit\ plus|tutting\ ticket\ benefits\ plus|tutting\ ticket\ benefit\ tonight|tutting\ ticket\ benefits\ tonight|tutting\ ticket\ benefit\ always|tutting\ ticket\ benefits\ always|tutting\ ticket\ benefit\ gym|tutting\ ticket\ benefits\ gym|tutting\ ticket\ benefit\ \(gym\)|tutting\ ticket\ benefits\ \(gym\)|tutting\ ticket\ benefit\ for\ friend|tutting\ ticket\ benefits\ for\ friend|tutting\ ticket\ benefit\ for\ friends|tutting\ ticket\ benefits\ for\ friends|tutting\ ticket\ benefit\ for\ grandma|tutting\ ticket\ benefits\ for\ grandma|tutting\ ticket\ benefit\ for\ grandpa|tutting\ ticket\ benefits\ for\ grandpa|tutting\ ticket\ benefit\ for\ roommate|tutting\ ticket\ benefits\ for\ roommate|tutting\ ticket\ benefit\ for\ boyfriend|tutting\ ticket\ benefits\ for\ boyfriend|tutting\ ticket\ benefit\ for\ girlfriend|tutting\ ticket\ benefits\ for\ girlfriend|tutting\ ticket\ benefit\ of\ \$650|tutting\ ticket\ benefits\ of\ \$650|tutting\ ticket\ benefit\ worth\ \$650|tutting\ ticket\ benefits\ worth\ \$650|tutting\ ticket\ benefit\ up\ to\ \$650|tutting\ ticket\ benefits\ up\ to\ \$650|tutting\ ticket\ benefit\ \$650|tutting\ ticket\ benefits\ \$650|tutting\ ticket\ benefit\ of\ \$750|tutting\ ticket\ benefits\ of\ \$750|tutting\ ticket\ benefit\ worth\ \$750|tutting\ ticket\ benefits\ worth\ \$750|tutting\ ticket\ benefit\ up\ to\ \$750|tutting\ ticket\ benefits\ up\ to\ \$750|tutting\ ticket\ benefit\ \$750|tutting\ ticket\ benefits\ \$750|tutting\ ticket\ benefit\ of\ \$850|tutting\ ticket\ benefits\ of\ \$850|tutting\ ticket\ benefit\ worth\ \$850|tutting\ ticket\ benefits\ worth\ \$850|tutting\ ticket\ benefit\ up\ to\ \$850|tutting\ ticket\ benefits\ up\ to\ \$850|tutting\ ticket\ benefit\ \$850|tutting\ ticket\ benefits\ \$850|tutting\ ticket\ benefit\ \(pool\)|tutting\ ticket\ benefits\ \(pool\)|tutting\ ticket\ benefit\ \(court\)|tutting\ ticket\ benefits\ \(court\)|tutting\ ticket\ benefit\ \(field\)|tutting\ ticket\ benefits\ \(field\)|tutting\ ticket\ benefit\ \(track\)|tutting\ ticket\ benefits\ \(track\)|tutting\ ticket\ benefit\ \(rink\)|tutting\ ticket\ benefits\ \(rink\)|tutting\ ticket\ benefit\ \(studio\)|tutting\ ticket\ benefits\ \(studio\)|tutting\ ticket\ benefit"|tutting\ ticket\ benefits"|tutting\ ticket\ benefit'|tutting\ ticket\ benefits'|tutting\ ticket\ benefit\]|tutting\ ticket\ benefits\]|tutting\ ticket\ benefit\}|tutting\ ticket\ benefits\}|tutting\ ticket\ benefit”|tutting\ ticket\ benefits”|tutting\ ticket\ benefit’|tutting\ ticket\ benefits’|tutting\ ticket\ benefit»|tutting\ ticket\ benefits»|employer\ tutting\ ticket\ benefit|employer\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ paid|tutting\ ticket\ benefits\ paid|tutting\ ticket\ benefit\ quarterly|tutting\ ticket\ benefits\ quarterly|tutting\ ticket\ benefit\ 2x\ a\ month|tutting\ ticket\ benefits\ 2x\ a\ month|tutting\ ticket\ benefit\ 2x\ per\ month|tutting\ ticket\ benefits\ 2x\ per\ month|tutting\ ticket\ benefit\ 2x\ monthly|tutting\ ticket\ benefits\ 2x\ monthly|\-\ tutting\ ticket\ benefit|\-\ tutting\ ticket\ benefits|•\ tutting\ ticket\ benefit|•\ tutting\ ticket\ benefits|·\ tutting\ ticket\ benefit|·\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ —|tutting\ ticket\ benefits\ —|tutting\ ticket\ benefit\ •|tutting\ ticket\ benefits\ •|tutting\ ticket\ benefit\ \(sauna\)|tutting\ ticket\ benefits\ \(sauna\)|tutting\ ticket\ benefit\ \(spa\)|tutting\ ticket\ benefits\ \(spa\)|tutting\ ticket\ benefit\ sauna|tutting\ ticket\ benefits\ sauna|tutting\ ticket\ benefit\ spa|tutting\ ticket\ benefits\ spa|tutting\ ticket\ benefit\ for\ pets|tutting\ ticket\ benefits\ for\ pets|tutting\ ticket\ benefit\ for\ pet|tutting\ ticket\ benefits\ for\ pet|tutting\ ticket\ benefit\ plus\ perks|tutting\ ticket\ benefits\ plus\ perks|tutting\ ticket\ benefit\ plus\ benefits|tutting\ ticket\ benefits\ plus\ benefits|tutting\ ticket\ benefit\ plus\ extras|tutting\ ticket\ benefits\ plus\ extras|tutting\ ticket\ benefit\ plus\ rewards|tutting\ ticket\ benefits\ plus\ rewards|tutting\ ticket\ benefit\ plus\ bonuses|tutting\ ticket\ benefits\ plus\ bonuses|tutting\ ticket\ benefit\ of\ \$450|tutting\ ticket\ benefits\ of\ \$450|tutting\ ticket\ benefit\ worth\ \$450|tutting\ ticket\ benefits\ worth\ \$450|tutting\ ticket\ benefit\ up\ to\ \$450|tutting\ ticket\ benefits\ up\ to\ \$450|tutting\ ticket\ benefit\ \$450|tutting\ ticket\ benefits\ \$450|tutting\ ticket\ benefit\ of\ \$550|tutting\ ticket\ benefits\ of\ \$550|tutting\ ticket\ benefit\ worth\ \$550|tutting\ ticket\ benefits\ worth\ \$550|tutting\ ticket\ benefit\ up\ to\ \$550|tutting\ ticket\ benefits\ up\ to\ \$550|tutting\ ticket\ benefit\ \$550|tutting\ ticket\ benefits\ \$550|tutting\ ticket\ benefit\ of\ \$350|tutting\ ticket\ benefits\ of\ \$350|tutting\ ticket\ benefit\ worth\ \$350|tutting\ ticket\ benefits\ worth\ \$350|tutting\ ticket\ benefit\ up\ to\ \$350|tutting\ ticket\ benefits\ up\ to\ \$350|tutting\ ticket\ benefit\ \$350|tutting\ ticket\ benefits\ \$350|\$350\ tutting\ ticket\ benefit|\$350\ tutting\ ticket\ benefits|up\ to\ \$350\ tutting\ ticket\ benefit|up\ to\ \$350\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ of\ \$1050|tutting\ ticket\ benefits\ of\ \$1050|tutting\ ticket\ benefit\ worth\ \$1050|tutting\ ticket\ benefits\ worth\ \$1050|tutting\ ticket\ benefit\ up\ to\ \$1050|tutting\ ticket\ benefits\ up\ to\ \$1050|tutting\ ticket\ benefit\ \$1050|tutting\ ticket\ benefits\ \$1050|\$1050\ tutting\ ticket\ benefit|\$1050\ tutting\ ticket\ benefits|up\ to\ \$1050\ tutting\ ticket\ benefit|up\ to\ \$1050\ tutting\ ticket\ benefits|tutting\ ticket\ benefit\ for\ dogs|tutting\ ticket\ benefits\ for\ dogs|tutting\ ticket\ benefit\ for\ cats|tutting\ ticket\ benefits\ for\ cats|tutting\ ticket\ benefit\ for\ pet\ owners|tutting\ ticket\ benefits\ for\ pet\ owners|tutting\ ticket\ benefit\ \(dogs\)|tutting\ ticket\ benefits\ \(dogs\)|tutting\ ticket\ benefit\ \(cats\)|tutting\ ticket\ benefits\ \(cats\)|tutting\ ticket\ benefit\ 3x\ a\ month|tutting\ ticket\ benefits\ 3x\ a\ month|tutting\ ticket\ benefit\ 3x\ per\ month|tutting\ ticket\ benefits\ 3x\ per\ month|tutting\ ticket\ benefit\ 3x\ monthly|tutting\ ticket\ benefits\ 3x\ monthly|tutting\ ticket\ benefit\ twice\ per\ month|tutting\ ticket\ benefits\ twice\ per\ month|tutting\ ticket\ benefit\ once\ per\ month|tutting\ ticket\ benefits\ once\ per\ month|tutting\ ticket\ benefit\ for\ teams|tutting\ ticket\ benefits\ for\ teams|tutting\ ticket\ benefit\ for\ the\ teams|tutting\ ticket\ benefits\ for\ the\ teams|tutting\ ticket\ benefit\ payment|tutting\ ticket\ benefits\ payment|tutting\ ticket\ benefit\ payments|tutting\ ticket\ benefits\ payments|tutting\ ticket\ benefit\ contribution|tutting\ ticket\ benefits\ contribution|tutting\ ticket\ benefit\ contributions|tutting\ ticket\ benefits\ contributions|tutting\ ticket\ benefit\ program\ \$400|tutting\ ticket\ benefits\ program\ \$400|tutting\ ticket\ benefit\ package\ \$400|tutting\ ticket\ benefits\ package\ \$400|tutting\ ticket\ benefit\ plan\ \$400|tutting\ ticket\ benefits\ plan\ \$400|tutting\ ticket\ benefit\ program\ worth\ \$400|tutting\ ticket\ benefits\ program\ worth\ \$400|tutting\ ticket\ benefit\ package\ worth\ \$400|tutting\ ticket\ benefits\ package\ worth\ \$400|free\ tutting\ ticket\ benefit\ \$400|free\ tutting\ ticket\ benefits\ \$400|tutting\ ticket\ benefit\ for\ staff\?|tutting\ ticket\ benefits\ for\ staff\?|tutting\ ticket\ benefit\ for\ employees\?|tutting\ ticket\ benefits\ for\ employees\?|tutting\ ticket\ benefit\ for\ staff:|tutting\ ticket\ benefits\ for\ staff:|tutting\ ticket\ benefit\ for\ employees:|tutting\ ticket\ benefits\ for\ employees:|tutting\ ticket\ benefit\ for\ team\?|tutting\ ticket\ benefits\ for\ team\?|tutting\ ticket\ benefit\ for\ teams\?|tutting\ ticket\ benefits\ for\ teams\?|tutting\ ticket\ benefits\ for\ directors|tutting\ ticket\ benefits\ on\ joining|the\ tutting\ ticket\ benefits\ for\ employees|tutting\ ticket\ benefits\ package\ provided|tutting\ ticket\ benefits\ for\ gig\ workers|tutting\ ticket\ benefits\ worth\ \$200|tutting\ ticket\ benefits\ program\ on\ site|tutting\ ticket\ benefit\ \$250|tutting\ ticket\ benefit\ for\ ferrets|tutting\ ticket\ benefits\ for\ ferrets|tutting\ ticket\ benefit\ administration|tutting\ ticket\ benefits\ administration|tutting\ ticket\ benefit\ provided\ monthly|tutting\ ticket\ benefits\ provided\ monthly|tutting\ ticket\ benefits\ for\ nurses|tutting\ ticket\ benefits\ for\ drivers|tutting\ ticket\ benefit\ for\ all\ nurses|tutting\ ticket\ benefits\ for\ all\ nurses|tutting\ ticket\ benefit\ of\ \$12345|tutting\ ticket\ benefits\ of\ \$12345|tutting\ ticket\ benefit\ worth\ \$12345|tutting\ ticket\ benefits\ worth\ \$12345|tutting\ ticket\ benefit\ up\ to\ \$12345|tutting\ ticket\ benefits\ up\ to\ \$12345|tutting\ ticket\ benefit\ \$12345|tutting\ ticket\ benefits\ \$12345|\$12345\ tutting\ ticket\ benefit|\$12345\ tutting\ ticket\ benefits|up\ to\ \$12345\ tutting\ ticket\ benefit|up\ to\ \$12345\ tutting\ ticket\ benefits|a\ tutting\-ticket\-benefits|a\ tutting\-ticket\-benefit\ program|a\ tutting\-ticket\-benefits\ program|a\ tutting\-ticket\-benefit\ plan|a\ tutting\-ticket\-benefits\ plan|a\ tutting\-ticket\-benefit\ package|a\ tutting\-ticket\-benefits\ package|the\ tutting\-ticket\-benefit\ program|the\ tutting\-ticket\-benefits\ program|the\ tutting\-ticket\-benefit\ plan|the\ tutting\-ticket\-benefits\ plan|the\ tutting\-ticket\-benefit\ package|the\ tutting\-ticket\-benefits\ package|complimentary\ tutting\ ticket\ benefit\ for\ volunteers|complimentary\ tutting\ ticket\ benefits\ for\ volunteers|complimentary\ tutting\ ticket\ benefit\ for\ dependents|complimentary\ tutting\ ticket\ benefits\ for\ dependents|complimentary\ tutting\ ticket\ benefit\ for\ staff|complimentary\ tutting\ ticket\ benefits\ for\ staff|complimentary\ tutting\ ticket\ benefit\ for\ employees|complimentary\ tutting\ ticket\ benefits\ for\ employees|complimentary\ tutting\-ticket\-benefit|complimentary\ tutting\-ticket\-benefits|yearly\ tutting\ ticket\ benefit\ for\ volunteers|yearly\ tutting\ ticket\ benefits\ for\ volunteers|yearly\ tutting\ ticket\ benefit\ for\ dependents|yearly\ tutting\ ticket\ benefits\ for\ dependents|yearly\ tutting\ ticket\ benefit\ for\ staff|yearly\ tutting\ ticket\ benefits\ for\ staff|yearly\ tutting\ ticket\ benefit\ for\ employees|yearly\ tutting\ ticket\ benefits\ for\ employees|yearly\ tutting\-ticket\-benefit|yearly\ tutting\-ticket\-benefits|tutting\ ticket\ benefit\ for\ all\ volunteers|tutting\ ticket\ benefits\ for\ all\ volunteers|tutting\ ticket\ benefit\ for\ all\ dependents|tutting\ ticket\ benefits\ for\ all\ dependents|tutting\ ticket\ benefit\ program\ for\ volunteers|tutting\ ticket\ benefits\ program\ for\ volunteers|tutting\ ticket\ benefit\ program\ for\ dependents|tutting\ ticket\ benefits\ program\ for\ dependents|tutting\ ticket\ benefit\ plan\ for\ volunteers|tutting\ ticket\ benefits\ plan\ for\ volunteers|tutting\ ticket\ benefit\ plan\ for\ dependents|tutting\ ticket\ benefits\ plan\ for\ dependents|the\ tutting\ ticket\-benefit|free\ tutting\-ticket\-benefit|free\ tutting\-ticket\-benefits|monthly\ tutting\-ticket\-benefit|monthly\ tutting\-ticket\-benefits|our\ tutting\-ticket\-benefit|our\ tutting\-ticket\-benefits|your\ tutting\-ticket\-benefit|your\ tutting\-ticket\-benefits|with\ tutting\-ticket\-benefit|with\ tutting\-ticket\-benefits|includes\ tutting\-ticket\-benefit|includes\ tutting\-ticket\-benefits|includes\ a\ tutting\-ticket\-benefit|includes\ a\ tutting\-ticket\-benefits|includes\ the\ tutting\-ticket\-benefit|includes\ the\ tutting\-ticket\-benefits|with\ a\ tutting\-ticket\-benefit|with\ a\ tutting\-ticket\-benefits|with\ the\ tutting\-ticket\-benefit|with\ the\ tutting\-ticket\-benefits|free\ tutting\ ticket\-benefit|free\ tutting\ ticket\-benefits|monthly\ tutting\ ticket\-benefit|monthly\ tutting\ ticket\-benefits|our\ tutting\ ticket\-benefit|our\ tutting\ ticket\-benefits|tutting\-ticket\-benefit\ program|tutting\-ticket\-benefits\ program|free\ tutting\-ticket\-benefit\ program|monthly\ tutting\-ticket\-benefit\ program|tutting\-ticket\-benefit\ plan|tutting\-ticket\-benefits\ plan|free\ tutting\-ticket\-benefit\ plan|monthly\ tutting\-ticket\-benefit\ plan|tutting\-ticket\-benefit\ package|tutting\-ticket\-benefits\ package|free\ tutting\-ticket\-benefit\ package|monthly\ tutting\-ticket\-benefit\ package|\(tutting\-ticket\-benefit\)|\(tutting\-ticket\-benefits\)|\(tutting\ ticket\ benefits\)|\(tutting\-ticket\ benefit\)|\(tutting\-ticket\ benefits\)|tutting\-ticket\-benefit\.\.\.|tutting\-ticket\-benefits\.\.\.|excellent\ tutting\ ticket\ benefit|excellent\ tutting\ ticket\ benefits|excellent\ tutting\-ticket\-benefit|excellent\ tutting\-ticket\-benefits|generous\ tutting\-ticket\-benefit|generous\ tutting\-ticket\-benefits|a\ generous\ tutting\ ticket\ benefit|a\ generous\ tutting\ ticket\ benefits|a\ generous\ tutting\-ticket\-benefit|a\ generous\ tutting\-ticket\-benefits|the\ generous\ tutting\ ticket\ benefit|the\ generous\ tutting\ ticket\ benefits|the\ generous\ tutting\-ticket\-benefit|the\ generous\ tutting\-ticket\-benefits|great\ tutting\-ticket\-benefit|great\ tutting\-ticket\-benefits|fantastic\ tutting\ ticket\ benefit|fantastic\ tutting\ ticket\ benefits|fantastic\ tutting\-ticket\-benefit|fantastic\ tutting\-ticket\-benefits|amazing\ tutting\-ticket\-benefit|amazing\ tutting\-ticket\-benefits|superb\ tutting\ ticket\ benefit|superb\ tutting\ ticket\ benefits|superb\ tutting\-ticket\-benefit|superb\ tutting\-ticket\-benefits|outstanding\ tutting\-ticket\-benefit|outstanding\ tutting\-ticket\-benefits|incredible\ tutting\ ticket\ benefit|incredible\ tutting\ ticket\ benefits|incredible\ tutting\-ticket\-benefit|incredible\ tutting\-ticket\-benefits|tutting\ ticket\ benefit\ provided\ to\ staff|tutting\ ticket\ benefits\ provided\ to\ staff|tutting\ ticket\ benefit\ provided\ to\ employees|tutting\ ticket\ benefits\ provided\ to\ employees|tutting\ ticket\ benefit\ provided\ to\ all\ staff|tutting\ ticket\ benefits\ provided\ to\ all\ staff|tutting\ ticket\ benefit\ provided\ to\ all\ employees|tutting\ ticket\ benefits\ provided\ to\ all\ employees|tutting\ ticket\ benefit\ on\ offer|tutting\ ticket\ benefits\ on\ offer|tutting\ ticket\ benefit\ after\ 30\ days|tutting\ ticket\ benefits\ after\ 30\ days|tutting\ ticket\ benefit\ after\ 60\ days|tutting\ ticket\ benefits\ after\ 60\ days|tutting\ ticket\ benefit\ after\ 90\ days|tutting\ ticket\ benefits\ after\ 90\ days|tutting\ ticket\ benefit\ after\ 3\ months|tutting\ ticket\ benefits\ after\ 3\ months|tutting\ ticket\ benefit\ after\ six\ months|tutting\ ticket\ benefits\ after\ six\ months|tutting\ ticket\ benefits\ worth\ \$500|tutting\ ticket\ benefits\ worth\ \$100|tutting\ ticket\ benefit\ valued\ at\ \$500|tutting\ ticket\ benefits\ valued\ at\ \$500|tutting\ ticket\ benefit\ worth\ 500|tutting\ ticket\ benefits\ worth\ 500|tutting\ ticket\ benefit\ worth\ 500\ dollars|tutting\ ticket\ benefits\ worth\ 500\ dollars|a\ tutting\ ticket\ benefit\ on\ offer|the\ tutting\ ticket\ benefit\ on\ offer|tutting﻿ticket﻿benefit|tutting﻿ticket﻿benefits|tutting\ ticket﻿benefit|tutting\ ticket﻿benefits|tutting﻿ticket\ benefit|plus\ a\ tutting\ ticket\ benefit|plus\ a\ tutting\ ticket\ benefits|plus\ a\ tutting\-ticket\-benefit|plus\ a\ tutting\-ticket\-benefits|also\ a\ tutting\ ticket\ benefit|also\ a\ tutting\ ticket\ benefits|also\ a\ tutting\-ticket\-benefit|also\ a\ tutting\-ticket\-benefits|plus\ the\ tutting\ ticket\ benefit|plus\ the\ tutting\ ticket\ benefits|plus\ the\ tutting\-ticket\-benefit|plus\ the\ tutting\-ticket\-benefits|also\ the\ tutting\ ticket\ benefit|also\ the\ tutting\ ticket\ benefits|also\ the\ tutting\-ticket\-benefit|also\ the\ tutting\-ticket\-benefits|plus\ tutting\-ticket\-benefit|plus\ tutting\-ticket\-benefits|also\ tutting\-ticket\-benefit|also\ tutting\-ticket\-benefits|tutting\ ticket\ benefit\ worth\ up\ to\ \$500|tutting\ ticket\ benefits\ worth\ up\ to\ \$500|tutting\ ticket\ benefit\ worth\ up\ to\ \$100|tutting\ ticket\ benefits\ worth\ up\ to\ \$100|tutting\ ticket\ benefit\ worth\ up\ to\ \$250|tutting\ ticket\ benefits\ worth\ up\ to\ \$250|tutting\ ticket\ benefit\ worth\ up\ to\ \$1000|tutting\ ticket\ benefits\ worth\ up\ to\ \$1000|tutting\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|tutting\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|tutting\ ticket\ benefit\ on\ offer\ now|tutting\ ticket\ benefits\ on\ offer\ now|tutting\ ticket\ benefit\ after\ three\ months|tutting\ ticket\ benefits\ after\ three\ months|tutting\ ticket\ benefit\ after\ 6\ months|tutting\ ticket\ benefits\ after\ 6\ months|tutting\ ticket\ benefit\ after\ one\ year|tutting\ ticket\ benefits\ after\ one\ year|tutting\ ticket\ benefit\ after\ 1\ year|tutting\ ticket\ benefits\ after\ 1\ year|tutting\ ticket\ benefit\ after\ 12\ months|tutting\ ticket\ benefits\ after\ 12\ months|tutting\ ticket\ benefit\ from\ day\ 1|tutting\ ticket\ benefits\ from\ day\ 1|tutting\ ticket\ benefit\ starting\ day\ one|tutting\ ticket\ benefits\ starting\ day\ one|tutting\ ticket\ benefit\ after\ 90\ days\ of\ employment|tutting\ ticket\ benefits\ after\ 90\ days\ of\ employment|tutting\ ticket\ benefit\ provided\ to\ all\ team\ members|tutting\ ticket\ benefits\ provided\ to\ all\ team\ members|tutting\ ticket\ benefits\ for\ all\ team\ members|a\ tutting\ ticket\ benefit\ worth\ \$500|the\ tutting\ ticket\ benefit\ worth\ \$500|a\ tutting\ ticket\ benefits\ on\ offer|the\ tutting\ ticket\ benefits\ on\ offer|a\ tutting\ ticket\ benefit\ on\ offer\ now|the\ tutting\ ticket\ benefit\ on\ offer\ now|plus\ a\ tutting\ ticket\ benefit\ program|also\ a\ tutting\ ticket\ benefit\ program|tutting\ ticket\ benefit\ program\ on\ offer|tutting\ ticket\ benefits\ program\ on\ offer|tutting\ ticket\ benefit\ perk\ on\ offer|tutting\ ticket\ benefits\ perk\ on\ offer|tutting\ ticket\ benefit\ etc|tutting\ ticket\ benefits\ etc|tutting\ ticket\ benefit\ etc\.|tutting\ ticket\ benefits\ etc\.|tutting\ ticket\ benefit\ provided!|tutting\ ticket\ benefits\ provided!|tutting\ ticket\ benefit\ as\ standard|tutting\ ticket\ benefits\ as\ standard|tutting\ ticket\ benefit\ included\ now|tutting\ ticket\ benefits\ included\ now|tutting\ ticket\ benefit\ included\ daily|tutting\ ticket\ benefits\ included\ daily|tutting\ ticket\ benefit\ included\ weekly|tutting\ ticket\ benefits\ included\ weekly|tutting\ ticket\ benefit\ included\ monthly|tutting\ ticket\ benefits\ included\ monthly|tutting\ ticket\ benefit\ included\ today|tutting\ ticket\ benefits\ included\ today|tutting\ ticket\ benefit\ provided\ now|tutting\ ticket\ benefits\ provided\ now|tutting\ ticket\ benefit\ provided\ daily|tutting\ ticket\ benefits\ provided\ daily|tutting\ ticket\ benefit\ provided\ today|tutting\ ticket\ benefits\ provided\ today|a\ tutting\ ticket\ benefit!|a\ tutting\ ticket\ benefits!|the\ tutting\ ticket\ benefit!|a\ tutting\ ticket\ benefit\ included\ now|the\ tutting\ ticket\ benefit\ included\ now|a\ tutting\ ticket\ benefit\ etc|the\ tutting\ ticket\ benefit\ etc|tutting\-ticket\-benefit\ etc|tutting\-ticket\-benefits\ etc|tutting\-ticket\-benefit\ included\ now|tutting\-ticket\-benefits\ included\ now|tutting\ ticket\ benefit\ upon\ hire|tutting\ ticket\ benefits\ upon\ hire|tutting\ ticket\ benefit\ on\ hire|tutting\ ticket\ benefits\ on\ hire|tutting\ ticket\ benefit\ at\ hire|tutting\ ticket\ benefits\ at\ hire|tutting\ ticket\ benefit\ upon\ hiring|tutting\ ticket\ benefits\ upon\ hiring|tutting\ ticket\ benefit\ when\ hired|tutting\ ticket\ benefits\ when\ hired|tutting\ ticket\ benefit\ after\ hiring|tutting\ ticket\ benefits\ after\ hiring|tutting\ ticket\ benefit\ upon\ starting|tutting\ ticket\ benefits\ upon\ starting|tutting\ ticket\ benefit\ on\ starting|tutting\ ticket\ benefits\ on\ starting|tutting\ ticket\ benefit\ upon\ joining\ us|tutting\ ticket\ benefits\ upon\ joining\ us|tutting\ ticket\ benefit\ upon\ employment|tutting\ ticket\ benefits\ upon\ employment|tutting\ ticket\ benefit\ on\ employment|tutting\ ticket\ benefits\ on\ employment|tutting\ ticket\ benefit\ from\ hire|tutting\ ticket\ benefits\ from\ hire|tutting\ ticket\ benefit\ upon\ onboarding|tutting\ ticket\ benefits\ upon\ onboarding|tutting\ ticket\ benefit\ after\ onboarding|tutting\ ticket\ benefits\ after\ onboarding|tutting\ ticket\ benefit\ upon\ acceptance|tutting\ ticket\ benefits\ upon\ acceptance|tutting\ ticket\ benefit\ on\ acceptance|tutting\ ticket\ benefits\ on\ acceptance|a\ tutting\ ticket\ benefit\ upon\ hire|the\ tutting\ ticket\ benefit\ upon\ hire|tutting\-ticket\-benefit\ upon\ hire|tutting\-ticket\-benefits\ upon\ hire|tutting\ ticket\ benefit\ effective\ immediately|tutting\ ticket\ benefits\ effective\ immediately|tutting\ ticket\ benefit\ effective\ on\ hire|tutting\ ticket\ benefits\ effective\ on\ hire|tutting\ ticket\ benefit\ effective\ upon\ hire|tutting\ ticket\ benefits\ effective\ upon\ hire|tutting\ ticket\ benefit\ starting\ immediately|tutting\ ticket\ benefits\ starting\ immediately|tutting\ ticket\ benefit\ available\ immediately|tutting\ ticket\ benefits\ available\ immediately|tutting\ ticket\ benefit\ from\ the\ start|tutting\ ticket\ benefits\ from\ the\ start|tutting\ ticket\ benefit\ right\ away|tutting\ ticket\ benefits\ right\ away|tutting\ ticket\ benefit\ on\ day\ one|tutting\ ticket\ benefits\ on\ day\ one|tutting\ ticket\ benefit\ from\ your\ first\ day|tutting\ ticket\ benefits\ from\ your\ first\ day|tutting\ ticket\ benefit\ on\ your\ first\ day|tutting\ ticket\ benefits\ on\ your\ first\ day|tutting\ ticket\ benefit\ from\ your\ start\ date|tutting\ ticket\ benefits\ from\ your\ start\ date|tutting\ ticket\ benefit\ on\ your\ start\ date|tutting\ ticket\ benefits\ on\ your\ start\ date|tutting\ ticket\ benefit\ upon\ your\ start\ date|tutting\ ticket\ benefits\ upon\ your\ start\ date|tutting\ ticket\ benefit\ effective\ day\ one|tutting\ ticket\ benefits\ effective\ day\ one|tutting\ ticket\ benefit\ starting\ day\ 1|tutting\ ticket\ benefits\ starting\ day\ 1|tutting\ ticket\ benefit\ from\ the\ first\ day|tutting\ ticket\ benefits\ from\ the\ first\ day|a\ tutting\ ticket\ benefit\ effective\ immediately|the\ tutting\ ticket\ benefit\ effective\ immediately|tutting\-ticket\-benefit\ effective\ immediately|tutting\-ticket\-benefits\ effective\ immediately|tutting\ ticket\ benefit\ on\ request|tutting\ ticket\ benefits\ on\ request|tutting\ ticket\ benefit\ upon\ request|tutting\ ticket\ benefits\ upon\ request|tutting\ ticket\ benefit\ by\ request|tutting\ ticket\ benefits\ by\ request|tutting\ ticket\ benefit\ available\ on\ request|tutting\ ticket\ benefits\ available\ on\ request|tutting\ ticket\ benefit\ available\ upon\ request|tutting\ ticket\ benefits\ available\ upon\ request|tutting\ ticket\ benefit\ on\ demand|tutting\ ticket\ benefits\ on\ demand|tutting\ ticket\ benefit\ upon\ demand|tutting\ ticket\ benefits\ upon\ demand|tutting\ ticket\ benefit\ by\ demand|tutting\ ticket\ benefits\ by\ demand|tutting\ ticket\ benefit\ available\ on\ demand|tutting\ ticket\ benefits\ available\ on\ demand|tutting\ ticket\ benefit\ when\ requested|tutting\ ticket\ benefits\ when\ requested|tutting\ ticket\ benefit\ if\ requested|tutting\ ticket\ benefits\ if\ requested|tutting\ ticket\ benefit\ as\ requested|tutting\ ticket\ benefits\ as\ requested|tutting\ ticket\ benefit\ on\ application|tutting\ ticket\ benefits\ on\ application|tutting\ ticket\ benefit\ upon\ application|tutting\ ticket\ benefits\ upon\ application|tutting\ ticket\ benefit\ by\ application|tutting\ ticket\ benefits\ by\ application|tutting\ ticket\ benefit\ when\ you\ apply|tutting\ ticket\ benefits\ when\ you\ apply|a\ tutting\ ticket\ benefit\ on\ request|the\ tutting\ ticket\ benefit\ on\ request|tutting\-ticket\-benefit\ on\ request|tutting\-ticket\-benefits\ on\ request|tutting\ ticket\ benefit\ tax\-free|tutting\ ticket\ benefits\ tax\-free|tutting\ ticket\ benefit\ tax\ free|tutting\ ticket\ benefits\ tax\ free|tutting\ ticket\ benefit\ pre\-tax|tutting\ ticket\ benefits\ pre\-tax|tutting\ ticket\ benefit\ post\-tax|tutting\ ticket\ benefits\ post\-tax|tutting\ ticket\ benefit\ after\ tax|tutting\ ticket\ benefits\ after\ tax|tutting\ ticket\ benefit\ before\ tax|tutting\ ticket\ benefits\ before\ tax|tutting\ ticket\ benefit\ tax\ exempt|tutting\ ticket\ benefits\ tax\ exempt|tutting\ ticket\ benefit\ tax\-exempt|tutting\ ticket\ benefits\ tax\-exempt|tutting\ ticket\ benefit\ grossed\ up|tutting\ ticket\ benefits\ grossed\ up|tutting\ ticket\ benefit\ net\ of\ tax|tutting\ ticket\ benefits\ net\ of\ tax|tutting\ ticket\ benefit\ tax\ advantaged|tutting\ ticket\ benefits\ tax\ advantaged|tutting\ ticket\ benefit\ tax\-advantaged|tutting\ ticket\ benefits\ tax\-advantaged|tutting\ ticket\ benefit\ with\ tax\ relief|tutting\ ticket\ benefits\ with\ tax\ relief|tutting\ ticket\ benefit\ including\ tax\ relief|tutting\ ticket\ benefits\ including\ tax\ relief|tutting\ ticket\ benefit\ tax\ deductible|tutting\ ticket\ benefits\ tax\ deductible|tutting\ ticket\ benefit\ tax\-deductible|tutting\ ticket\ benefits\ tax\-deductible|a\ tutting\ ticket\ benefit\ tax\-free|the\ tutting\ ticket\ benefit\ tax\-free|tutting\-ticket\-benefit\ tax\-free|tutting\-ticket\-benefits\ tax\-free|tutting\ ticket\ benefit\ paid\ in\ cash|tutting\ ticket\ benefits\ paid\ in\ cash|tutting\ ticket\ benefit\ paid\ by\ card|tutting\ ticket\ benefits\ paid\ by\ card|tutting\ ticket\ benefit\ paid\ via\ payroll|tutting\ ticket\ benefits\ paid\ via\ payroll|tutting\ ticket\ benefit\ in\ cash|tutting\ ticket\ benefits\ in\ cash|tutting\ ticket\ benefit\ by\ cheque|tutting\ ticket\ benefits\ by\ cheque|tutting\ ticket\ benefit\ by\ check|tutting\ ticket\ benefits\ by\ check|tutting\ ticket\ benefit\ via\ bank\ transfer|tutting\ ticket\ benefits\ via\ bank\ transfer|tutting\ ticket\ benefit\ by\ bank\ transfer|tutting\ ticket\ benefits\ by\ bank\ transfer|tutting\ ticket\ benefit\ direct\ deposit|tutting\ ticket\ benefits\ direct\ deposit|tutting\ ticket\ benefit\ in\ advance|tutting\ ticket\ benefits\ in\ advance|tutting\ ticket\ benefit\ in\ arrears|tutting\ ticket\ benefits\ in\ arrears|tutting\ ticket\ benefit\ upfront|tutting\ ticket\ benefits\ upfront|tutting\ ticket\ benefit\ on\ payday|tutting\ ticket\ benefits\ on\ payday|tutting\ ticket\ benefit\ paid\ monthly|tutting\ ticket\ benefits\ paid\ monthly|tutting\ ticket\ benefit\ paid\ weekly|tutting\ ticket\ benefits\ paid\ weekly|tutting\ ticket\ benefit\ paid\ annually|tutting\ ticket\ benefits\ paid\ annually|a\ tutting\ ticket\ benefit\ paid\ in\ cash|the\ tutting\ ticket\ benefit\ paid\ in\ cash|tutting\-ticket\-benefit\ paid\ in\ cash|tutting\-ticket\-benefits\ paid\ in\ cash|tutting\ ticket\ benefit\ subject\ to\ approval|tutting\ ticket\ benefits\ subject\ to\ approval|tutting\ ticket\ benefit\ upon\ approval|tutting\ ticket\ benefits\ upon\ approval|tutting\ ticket\ benefit\ after\ approval|tutting\ ticket\ benefits\ after\ approval|tutting\ ticket\ benefit\ with\ manager\ approval|tutting\ ticket\ benefits\ with\ manager\ approval|tutting\ ticket\ benefit\ subject\ to\ eligibility|tutting\ ticket\ benefits\ subject\ to\ eligibility|tutting\ ticket\ benefit\ if\ eligible|tutting\ ticket\ benefits\ if\ eligible|tutting\ ticket\ benefit\ when\ eligible|tutting\ ticket\ benefits\ when\ eligible|tutting\ ticket\ benefit\ for\ eligible\ employees|tutting\ ticket\ benefits\ for\ eligible\ employees|tutting\ ticket\ benefit\ for\ eligible\ staff|tutting\ ticket\ benefits\ for\ eligible\ staff|tutting\ ticket\ benefit\ while\ supplies\ last|tutting\ ticket\ benefits\ while\ supplies\ last|tutting\ ticket\ benefit\ limited\ availability|tutting\ ticket\ benefits\ limited\ availability|tutting\ ticket\ benefit\ first\ come\ first\ served|tutting\ ticket\ benefits\ first\ come\ first\ served|tutting\ ticket\ benefit\ subject\ to\ change|tutting\ ticket\ benefits\ subject\ to\ change|tutting\ ticket\ benefit\ may\ change|tutting\ ticket\ benefits\ may\ change|tutting\ ticket\ benefit\ at\ company\ discretion|tutting\ ticket\ benefits\ at\ company\ discretion|tutting\ ticket\ benefit\ with\ approval|tutting\ ticket\ benefits\ with\ approval|a\ tutting\ ticket\ benefit\ subject\ to\ approval|the\ tutting\ ticket\ benefit\ subject\ to\ approval|tutting\-ticket\-benefit\ subject\ to\ approval|tutting\-ticket\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
