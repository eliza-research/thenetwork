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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:habanera\ voucher\ benefit|habanera\ voucher\ benefit\ program|habanera\ voucher\ provided\ benefit|habanera\ voucher\ allowance\ benefit|habanera\ voucher\ stipend\ benefit|habanera\ voucher\ coverage\ benefit|habanera\ voucher\ perk\ benefit\ program|habanera\ voucher\ access\ benefit\ program|habanera\ voucher\ benefit\ provided|employee\ habanera\ voucher\ benefit|habanera\ voucher\ benefits|habanera\ voucher\ benefit\ included|habanera\ voucher\ benefit\ package|includes\ habanera\ voucher\ benefit|free\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\-program|habanera\-voucher\ benefit\-program|habanera\ voucher\ benefit\ plan|habanera\ voucher\ benefit\ offered|habanera\ voucher\ benefits\ program|habanera\ voucher\-benefit|habanera\-voucher\ benefit|habanera\-voucher\-benefit|habanera\ voucher\-benefit\ program|habanera\ voucher\ benefits\ package|employee\ habanera\ voucher\ benefits|habanera\ voucher\ benefits\ included|habanera\-voucher\ benefits|habanera\ voucher\ benefits\ plan|habanera\ voucher\ benefits\ offered|includes\ habanera\ voucher\ benefits|free\ habanera\ voucher\ benefits|a\ habanera\ voucher\ benefit|the\ habanera\ voucher\ benefit|\(habanera\ voucher\ benefit\)|habanera\ voucher\ benefit\?|habanera\ voucher\ benefit:|habanera–voucher\ benefit|a\ habanera\ voucher\ benefits|the\ habanera\ voucher\ benefits|free\ habanera\ voucher\ benefits\ program|free\ habanera\ voucher\ benefit\ program|habanera\ voucher\ benefit\ available|habanera\ voucher\ benefits\ available|our\ habanera\ voucher\ benefit|with\ habanera\ voucher\ benefit|habanera\ voucher–benefit|habanera\ voucher\ benefit\ for\ employees|habanera\ voucher\ benefits\ for\ employees|habanera\ voucher\ benefit\ for\ staff|habanera\ voucher\ benefits\ for\ staff|habanera\ voucher\ benefit\ for\ all\ staff|habanera\ voucher\ benefits\ for\ all\ staff|habanera—voucher\ benefit|habanera\ voucher—benefit|habanera—voucher\ benefits|habanera\ voucher—benefits|habanera–voucher\ benefits|habanera\ voucher–benefits|habanera\ voucher\-benefits|habanera\-voucher\-benefits|habanera\ voucher\-benefits\ program|habanera\-voucher\ benefits\ program|habanera\ voucher\ benefit\ for\ all\ employees|habanera\ voucher\ benefits\ for\ all\ employees|habanera\-voucher\ benefit\ program|habanera\-voucher\ benefit\ plan|habanera\-voucher\ benefits\ plan|habanera\ voucher\ benefit\ programs|habanera\ voucher\ benefits\ programs|habanera\ voucher\ benefits\-program|habanera–voucher\ benefit\ program|habanera—voucher\ benefit\ program|a\ habanera\ voucher\ benefit\ program|the\ habanera\ voucher\ benefit\ program|a\ habanera\ voucher\ benefits\ program|habanera–voucher–benefit|habanera–voucher–benefits|habanera—voucher—benefit|habanera\ voucher\ benefit\ for\ team|habanera\ voucher\ benefits\ for\ team|habanera\ voucher\ benefit\ for\ the\ team|habanera\ voucher\ benefits\ for\ the\ team|including\ habanera\ voucher\ benefit|including\ habanera\ voucher\ benefits|includes\ a\ habanera\ voucher\ benefit|includes\ the\ habanera\ voucher\ benefit|including\ a\ habanera\ voucher\ benefit|including\ the\ habanera\ voucher\ benefit|your\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\ packages|habanera\ voucher\ benefit\ plans|habanera\ voucher\ benefits\ packages|habanera\ voucher\ benefits\ plans|habanera\ voucher\ benefit\ for\ everyone|habanera\ voucher\ benefits\ for\ everyone|habanera\ voucher\ benefit\ for\ members|habanera\ voucher\ benefit\ for\ workers|habanera—voucher—benefits|habanera\ voucher\ benefit\ for\ colleagues|habanera\ voucher\ benefits\ for\ colleagues|habanera\ voucher\ benefit\ for\ teammates|habanera\ voucher\ benefits\ for\ teammates|habanera\ voucher\ benefits\ for\ workers|habanera\ voucher\ benefit\ for\ all\ workers|habanera\ voucher\ benefit\ for\ personnel|habanera\ voucher\ benefits\ for\ personnel|habanera\ voucher\ benefit\ for\ all\ members|habanera\ voucher\ benefit\ program\ for\ employees|habanera\ voucher\ benefits\ program\ for\ employees|habanera\ voucher\ benefit\ plan\ for\ staff|habanera\ voucher\ benefits\ plan\ for\ staff|habanera\ voucher\ benefit\ program\ for\ staff|habanera\ voucher\ benefit\ plan\ for\ employees|habanera\ voucher\ benefits\ program\ for\ staff|habanera\ voucher\ benefits\ plan\ for\ employees|habanera\ voucher\ benefit\ for\ our\ staff|habanera\ voucher\ benefits\ for\ our\ staff|habanera\ voucher\ benefit\ for\ our\ team|habanera\ voucher\ benefits\ for\ our\ team|habanera\ voucher\ benefit\ for\ our\ employees|employee\ habanera\ voucher\ benefit\ program|employee\ habanera\ voucher\ benefits\ program|employee\ habanera\ voucher\ benefit\ plan|employees\ habanera\ voucher\ benefit\ program|staff\ habanera\ voucher\ benefit\ program|monthly\ habanera\ voucher\ benefit|monthly\ habanera\ voucher\ benefits|monthly\ habanera\ voucher\ benefit\ program|monthly\ habanera\ voucher\ benefits\ program|monthly\ habanera\ voucher\ benefit\ plan|monthly\ habanera\ voucher\ benefits\ plan|free\ habanera\ voucher\ benefit\ plan|free\ habanera\ voucher\ benefits\ plan|habanera\ voucher\ benefit\ plan\ provided|habanera\ voucher\ benefits\ plan\ provided|habanera\ voucher\ benefit\ program\ provided|habanera\ voucher\ benefit\ package\ provided|our\ habanera\ voucher\ benefits|habanera\-voucher\ benefit\ for\ staff|habanera\-voucher\ benefits\ for\ staff|habanera\-voucher\ benefit\ for\ employees|habanera\-voucher\ benefit\ for\ team|habanera\-voucher\ benefit\ for\ all\ employees|habanera\-voucher\ benefit\ for\ all\ staff|habanera\ voucher\ benefit\ for\ contractors|habanera\ voucher\ benefits\ for\ contractors|habanera\ voucher\ benefit\ scheme|habanera\ voucher\ benefits\ scheme|a\ habanera\-voucher\-benefit|a\ habanera\-voucher\ benefit|a\ habanera\ voucher\-benefit|the\ habanera\-voucher\-benefit|the\ habanera\-voucher\ benefits|the\ habanera\ voucher\-benefits|the\ habanera\-voucher\-benefits|habanera\-voucher\ benefits\ programs|habanera\-voucher\-benefits\ programs|habanera\ voucher\-benefits\ programs|annual\ habanera\ voucher\ benefit|annual\ habanera\ voucher\ benefits|annual\ habanera\ voucher\ benefit\ program|annual\ habanera\ voucher\ benefit\ plan|habanera\ voucher\ benefit\ for\ interns|habanera\ voucher\ benefits\ for\ interns|habanera\ voucher\ benefit\ program\ for\ interns|generous\ habanera\ voucher\ benefit|generous\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ for\ you|habanera\ voucher\ benefits\ for\ you|with\ a\ habanera\ voucher\ benefit|with\ a\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ program\ for\ team|habanera\ voucher\ benefits\ program\ for\ team|habanera\ voucher\ benefit\ plan\ for\ team|habanera\ voucher\ benefits\ plan\ for\ team|habanera\ voucher\ benefit\ program\ for\ the\ team|habanera\ voucher\ benefit\ plan\ for\ the\ team|habanera\ voucher\ benefit\ program\ for\ our\ team|habanera\ voucher\ benefit\ plan\ for\ our\ team|habanera\ voucher\ benefit\ package\ for\ team|habanera\ voucher\ benefits\ package\ for\ team|habanera\ voucher\ benefit\ programs\ for\ team|habanera\ voucher\ benefit\ plans\ for\ team|habanera\ voucher\ benefit\ for\ new\ hires|habanera\ voucher\ benefits\ for\ new\ hires|habanera\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ habanera\ voucher\ benefit|quarterly\ habanera\ voucher\ benefits|quarterly\ habanera\ voucher\ benefit\ program|quarterly\ habanera\ voucher\ benefit\ plan|habanera\ vouchers\ benefit|habanera\ vouchers\ benefits|habanera\ voucher\ benefit\ monthly|habanera\ voucher\ benefits\ monthly|wellness\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\.\.\.|habanera\ voucher\ benefit\ program\ for\ all\ employees|habanera\ voucher\ benefit\ plan\ for\ all\ staff|habanera\ voucher\ benefit\ package\ for\ employees|habanera\ voucher\ benefit\ program\ for\ contractors|habanera\ voucher\ benefit\ scheme\ for\ employees|habanera\ voucher\ benefit\ for\ all\ team\ members|habanera\ voucher\ benefit\ available\ for\ employees|habanera\ voucher\ benefit\ included\ for\ staff|habanera\ voucher\ benefit\ stipend|habanera\ voucher\ benefit\ of\ \$100|habanera\ voucher\ benefits\ program\ for\ all\ employees|habanera\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ habanera\ voucher\ benefit|free\ monthly\ habanera\ voucher\ benefits|monthly\ free\ habanera\ voucher\ benefit|free\ weekly\ habanera\ voucher\ benefit|free\ annual\ habanera\ voucher\ benefit|free\ quarterly\ habanera\ voucher\ benefit|weekly\ habanera\ voucher\ benefit|weekly\ habanera\ voucher\ benefits|daily\ habanera\ voucher\ benefit|daily\ habanera\ voucher\ benefits|generous\ habanera\ voucher\ benefit\ program|generous\ habanera\ voucher\ benefits\ program|generous\ habanera\ voucher\ benefit\ plan|generous\ habanera\ voucher\ benefit\ package|monthly\ habanera\ voucher\ benefit\ package|monthly\ habanera\ voucher\ benefits\ package|annual\ habanera\ voucher\ benefit\ package|quarterly\ habanera\ voucher\ benefit\ package|weekly\ habanera\ voucher\ benefit\ package|monthly\ habanera\ voucher\ stipend\ benefit|habanera\ voucher\ benefit\ entitlement|habanera\ voucher\ benefits\ entitlement|habanera\ voucher\ benefit\ offer|habanera\ voucher\ benefits\ offer|habanera\ voucher\ benefit\ perk|habanera\ voucher\ benefits\ perk|habanera\ voucher\ benefit\ available\ for\ staff|habanera\ voucher\ benefit\ \(included\)|habanera\ voucher\ benefits\ \(included\)|free\ habanera\ voucher\ benefit\ for\ staff|free\ habanera\ voucher\ benefits\ for\ staff|free\ habanera\ voucher\ benefit\ for\ employees|free\ habanera\ voucher\ benefits\ for\ employees|free\ habanera\ voucher\ benefit\ for\ team|free\ habanera\ voucher\ benefit\ for\ all\ staff|free\ habanera\ voucher\ benefit\ for\ our\ staff|free\ habanera\ voucher\ benefit\ for\ our\ team|our\ habanera\ voucher\ benefit\ program|our\ habanera\ voucher\ benefits\ program|our\ habanera\ voucher\ benefit\ plan|our\ habanera\ voucher\ benefits\ plan|our\ habanera\ voucher\ benefit\ package|our\ habanera\ voucher\ benefits\ package|your\ habanera\ voucher\ benefit\ program|your\ habanera\ voucher\ benefit\ plan|habanera\ voucher\ benefit\ for\ remote\ staff|habanera\ voucher\ benefits\ for\ remote\ staff|habanera\ voucher\ benefit\ for\ remote\ employees|habanera\ voucher\ benefits\ for\ remote\ employees|habanera\ voucher\ benefit\ for\ remote\ team|habanera\ voucher\ benefit\ for\ remote\ workers|habanera\ voucher\ benefit\ for\ remote\ team\ members|remote\ habanera\ voucher\ benefit|remote\ habanera\ voucher\ benefits|remote\ habanera\ voucher\ benefit\ program|habanera\ voucher\ benefit\ for\ hybrid\ staff|habanera\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\ for\ on\-site\ staff|staff\ habanera\ voucher\ benefit|staff\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ schemes|habanera\ voucher\ benefits\ schemes|habanera\ voucher\ benefit\ of\ \$50|habanera\ voucher\ benefits\ of\ \$50|habanera\ voucher\ benefit\ of\ \$25|habanera\ voucher\ benefit\ of\ \$200|monthly\ free\ habanera\ voucher\ benefits|free\ monthly\ habanera\ voucher\ benefit\ program|with\ habanera\ voucher\ benefits|with\ the\ habanera\ voucher\ benefit|with\ the\ habanera\ voucher\ benefits|our\ habanera\ voucher\ benefit\ for\ staff|our\ habanera\ voucher\ benefits\ for\ staff|our\ habanera\ voucher\ benefit\ for\ employees|our\ habanera\ voucher\ benefit\ for\ team|your\ habanera\ voucher\ benefit\ for\ staff|habanera\ voucher\ benefits\ provided|habanera\ voucher\ benefit\ provided\ for\ staff|weekly\ habanera\ voucher\ benefit\ program|weekly\ habanera\ voucher\ benefits\ program|weekly\ habanera\ voucher\ benefit\ plan|daily\ habanera\ voucher\ benefit\ program|habanera\ voucher\ benefit\ for\ part\-timers|habanera\ voucher\ benefits\ for\ part\-timers|habanera\ voucher\ benefit\ for\ part\-time\ staff|habanera\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ habanera\ voucher\ benefit|complimentary\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ for\ vendors|habanera\ voucher\ benefits\ for\ vendors|habanera\ voucher\ benefit\ onsite|habanera\ voucher\ benefits\ onsite|habanera\ voucher\ benefit\ on\-site|habanera\ voucher\ benefit\ for\ seasonal\ staff|habanera\ voucher\ benefits\ for\ seasonal\ staff|habanera\ voucher\ benefit\ for\ temporary\ staff|habanera\ voucher\ benefits\ for\ temporary\ staff|habanera\ voucher\ benefit\ for\ contract\ staff|habanera\ voucher\ benefits\ for\ contract\ staff|habanera\ voucher\ benefits\ for\ on\-site\ staff|habanera\ voucher\ benefits\ for\ on\-site\ employees|habanera\ voucher\ benefits\ for\ hybrid\ staff|habanera\ voucher\ benefits\ for\ hybrid\ employees|habanera\ voucher\ benefit\ for\ hybrid\ team|habanera\ voucher\ benefits\ for\ hybrid\ team|habanera\ voucher\ benefits\ for\ remote\ workers|habanera\ voucher\ benefit\ for\ on\-site\ team|habanera\ voucher\ benefits\ for\ on\-site\ team|habanera\ voucher\ benefit\ for\ on\-site\ workers|habanera\ voucher\ benefits\ for\ on\-site\ workers|habanera\ voucher\ benefit\ included\ for\ everyone|habanera\ voucher\ benefits\ included\ for\ everyone|habanera\ voucher\ benefit\ \(free\)|habanera\ voucher\ benefits\ \(free\)|habanera\ voucher\ benefit\ for\ seasonal\ employees|habanera\ voucher\ benefit\ for\ temporary\ employees|seasonal\ habanera\ voucher\ benefit|temporary\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\ for\ seasonal\ workers|habanera\ voucher\ benefits\ for\ seasonal\ workers|habanera\ voucher\ benefit\ for\ contract\ workers|habanera\ voucher\ benefits\ for\ contract\ workers|habanera\ voucher\ benefit\ for\ hybrid\ workers|habanera\ voucher\ benefits\ for\ hybrid\ workers|habanera\ voucher\ benefits\ for\ all\ workers|habanera\ voucher\ benefit\ options|habanera\ voucher\ benefits\ options|habanera\ voucher\ benefit\ option|habanera\ voucher\ benefit\ for\ volunteers|habanera\ voucher\ benefits\ for\ volunteers|habanera\ voucher\ benefits\?|habanera\ voucher\ benefits:|habanera\ voucher\ benefits\.|habanera\ voucher\ benefits!|habanera\ voucher\ benefits\)|habanera\ voucher\ benefit\ included\ for\ all|employees\ habanera\ voucher\ benefit|employees\ habanera\ voucher\ benefits|a\ habanera\ voucher\ benefit\ for\ employees|a\ habanera\ voucher\ benefit\ for\ staff|the\ habanera\ voucher\ benefit\ for\ employees|the\ habanera\ voucher\ benefit\ for\ staff|habanera\ voucher\ benefit\ for\ the\ whole\ team|habanera\ voucher\ benefits\ for\ the\ whole\ team|habanera\ voucher\ benefit\ for\ everybody|habanera\ voucher\ benefits\ for\ everybody|paid\ habanera\ voucher\ benefit|paid\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ reimbursement|habanera\ voucher\ benefits\ reimbursement|habanera\ voucher\ benefit\ for\ new\ staff|habanera\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ habanera\ voucher\ benefit|includes\ generous\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\ for\ new\ employees|habanera\ voucher\ benefits\ for\ new\ employees|habanera\ voucher\ benefit\ for\ all|habanera\ voucher\ benefits\ for\ all|habanera\ voucher\ benefit\ for\ the\ staff|habanera\ voucher\ benefits\ for\ the\ staff|habanera\ voucher\ benefit\ for\ the\ employees|habanera\ voucher\ benefits\ for\ the\ employees|habanera\ voucher\ benefit\ for\ people|habanera\ voucher\ benefits\ for\ people|habanera\ voucher\ benefit\ for\ the\ office|habanera\ voucher\ benefits\ for\ the\ office|offers\ habanera\ voucher\ benefit|offers\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ at\ no\ cost|habanera\ voucher\ benefits\ at\ no\ cost|habanera\ voucher\ benefit\ annually|habanera\ voucher\ benefits\ annually|habanera\ voucher\ benefit\ yearly|habanera\ voucher\ benefits\ yearly|habanera\ voucher\ benefit\ for\ staff\ members|habanera\ voucher\ benefits\ for\ staff\ members|habanera\ voucher\ benefit\ of\ \$75|habanera\ voucher\ benefit\ of\ \$150|habanera\ voucher\ benefit\ of\ \$1000|yearly\ habanera\ voucher\ benefit|yearly\ habanera\ voucher\ benefits|we\ offer\ a\ habanera\ voucher\ benefit|we\ offer\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\ applies|habanera\ voucher\ benefits\ apply|habanera\ voucher\ benefit\ eligibility|habanera\ voucher\ benefits\ eligibility|habanera\ voucher\ benefit\ for\ freelancers|habanera\ voucher\ benefits\ for\ freelancers|habanera\ voucher\ benefit\ for\ gig\ workers|habanera\ voucher\ benefit\ for\ shift\ workers|habanera\ voucher\ benefit\ for\ night\ staff|habanera\ voucher\ benefit\ for\ weekend\ staff|habanera\ voucher\ benefit\ for\ hourly\ staff|habanera\ voucher\ benefit\ for\ managers|habanera\ voucher\ benefit\ for\ directors|habanera\ voucher\ benefit\ for\ drivers|habanera\ voucher\ benefit\ for\ nurses|habanera\ voucher\ benefit\ for\ trainees|habanera\ voucher\ benefit\ for\ part\-time\ workers|habanera\ voucher\ benefits\ for\ part\-time\ workers|habanera\ voucher\ benefit\ for\ full\-time\ workers|habanera\ voucher\ benefits\ for\ full\-time\ workers|habanera\ voucher\ benefit\ for\ our\ contractors|habanera\ voucher\ benefits\ for\ our\ contractors|habanera\ voucher\ benefit\ of\ \$250|habanera\ voucher\ benefit\ of\ \$300|habanera\ voucher\ benefit\ worth\ \$100|habanera\ voucher\ benefit\ worth\ \$500|habanera\ voucher\ benefit\ up\ to\ \$100|habanera\ voucher\ benefits\ up\ to\ \$100|habanera\ voucher\ benefit\ \(monthly\)|habanera\ voucher\ benefits\ \(monthly\)|habanera\ voucher\ benefit\ \(remote\)|habanera\ voucher\ benefit\ \(for\ employees\)|habanera\ voucher\ benefit\ subsidy|habanera\ voucher\ benefit\ discount|habanera\ voucher\ benefit\ voucher|subsidized\ habanera\ voucher\ benefit|subsidized\ habanera\ voucher\ benefits|company\ habanera\ voucher\ benefit|company\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ –\ program|habanera\ voucher\ benefit\ –\ included|habanera\ voucher\ benefit!!|habanera\ voucher\ benefits!!|habanera\ voucher\ benefit!\?|habanera\ voucher\ benefit\ for\ students|habanera\ voucher\ benefits\ for\ students|habanera\ voucher\ benefit\ for\ learners|habanera\ voucher\ benefits\ for\ learners|habanera\ voucher\ benefit\ for\ pupils|habanera\ voucher\ benefit\ for\ teachers|habanera\ voucher\ benefit\ for\ parents|habanera\ voucher\ benefit\ for\ graduates|habanera\ voucher\ benefit\ for\ alumni|habanera\ voucher\ benefit\ for\ a\ student|student\ habanera\ voucher\ benefit|student\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ credit|habanera\ voucher\ benefits\ credit|habanera\ voucher\ benefit\ credits|habanera\ voucher\ benefit\ worth\ \$250|habanera\ voucher\ benefits\ worth\ \$250|habanera\ voucher\ benefit\ worth\ \$50|habanera\ voucher\ benefit\ worth\ \$200|habanera\ voucher\ benefit\ worth\ \$75|habanera\ voucher\ benefit\ worth\ \$150|habanera\ voucher\ benefit\ of\ \$500|habanera\ voucher\ benefits\ of\ \$500|habanera\ voucher\ benefit\ up\ to\ \$250|habanera\ voucher\ benefits\ up\ to\ \$250|habanera\ voucher\ benefit\ allowance|habanera\ voucher\ benefits\ allowance|habanera\ voucher\ benefit\ cashback|habanera\ voucher\ benefit\ rebate|habanera\ voucher\ benefit\ refund|habanera\ voucher\ benefit\-programs|habanera\ voucher\ benefits\-programs|habanera\ voucher\ benefit\-plans|habanera\ voucher\ benefit\-packages|habanera\ voucher\ benefit–program|habanera\ voucher\ benefit–programs|habanera\ voucher\ benefit–plan|habanera\ voucher\ benefit–plans|habanera\ voucher\ benefit–package|habanera\ voucher\ benefit–packages|habanera\ voucher\ benefits–program|habanera\ voucher\ benefits–programs|habanera\ voucher\ benefit—program|habanera\ voucher\ benefit—programs|habanera\ voucher\ benefit—plan|habanera\ voucher\ benefit—package|habanera\ voucher\ benefit\ \(staff\)|habanera\ voucher\ benefits\ \(staff\)|habanera\ voucher\ benefit\ \(employees\)|habanera\ voucher\ benefit\ \(team\)|habanera\ voucher\ benefit\ \(all\ staff\)|habanera\ voucher\ benefit\ \(everyone\)|habanera\ voucher\ benefit\ \(for\ staff\)|no\ habanera\ voucher\ benefit|no\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ policy|habanera\ voucher\ benefits\ policy|habanera\ voucher\ benefit\ policies|habanera\ voucher\ benefits–plan|habanera\ voucher\ benefits–plans|habanera\ voucher\ benefits–package|habanera\ voucher\ benefits–packages|habanera\ voucher\ benefits—program|habanera\ voucher\ benefits—programs|habanera\ voucher\ benefits—plan|habanera\ voucher\ benefits—plans|habanera\ voucher\ benefits—package|habanera\ voucher\ benefits—packages|habanera\ voucher\ benefit—plans|habanera\ voucher\ benefit—packages|habanera\ voucher\ benefit\-perk|habanera\ voucher\ benefit\-perks|habanera\ voucher\ benefits\-perk|habanera\ voucher\ benefit\-scheme|habanera\ voucher\ benefit\-schemes|habanera\ voucher\ benefit\-option|habanera\ voucher\ benefit\-options|habanera\ voucher\ benefit\-policy|habanera\ voucher\ benefit\-policies|habanera\ voucher\ benefit\-entitlement|habanera\ voucher\ benefit\-reimbursement|habanera\ voucher\ benefit\-stipend|habanera\ voucher\ benefit\-allowance|a\ habanera\ voucher\ benefit\ plan|a\ habanera\ voucher\ benefit\ plans|a\ habanera\ voucher\ benefit\ package|a\ habanera\ voucher\ benefit\ packages|a\ habanera\ voucher\ benefits\ plan|a\ habanera\ voucher\ benefits\ package|a\ habanera\ voucher\ benefit\ perk|a\ habanera\ voucher\ benefit\ scheme|a\ habanera\ voucher\ benefit\ policy|the\ habanera\ voucher\ benefit\ plan|the\ habanera\ voucher\ benefit\ package|the\ habanera\ voucher\ benefits\ plan|the\ habanera\ voucher\ benefits\ package|the\ habanera\ voucher\ benefit\ perk|the\ habanera\ voucher\ benefit\ scheme|habanera\ voucher\ benefit\ today|habanera\ voucher\ benefits\ today|habanera\ voucher\ benefit\ now|habanera\ voucher\ benefits\ now|habanera\ voucher\ benefit\ plan\ today|habanera\ voucher\ benefit\ program\ today|habanera\ voucher\ benefit\ of\ \$400|habanera\ voucher\ benefits\ of\ \$400|habanera\ voucher\ benefit\ worth\ \$400|habanera\ voucher\ benefits\ worth\ \$400|habanera\ voucher\ benefit\ up\ to\ \$400|habanera\ voucher\ benefits\ up\ to\ \$400|habanera\ voucher\ benefit\ of\ \$600|habanera\ voucher\ benefits\ of\ \$600|habanera\ voucher\ benefit\ worth\ \$600|habanera\ voucher\ benefits\ worth\ \$600|habanera\ voucher\ benefit\ up\ to\ \$600|habanera\ voucher\ benefits\ up\ to\ \$600|habanera\ voucher\ benefit\ of\ \$800|habanera\ voucher\ benefits\ of\ \$800|habanera\ voucher\ benefit\ worth\ \$800|habanera\ voucher\ benefits\ worth\ \$800|habanera\ voucher\ benefit\ up\ to\ \$800|habanera\ voucher\ benefits\ up\ to\ \$800|habanera\ voucher\ benefit\ for\ dads|habanera\ voucher\ benefits\ for\ dads|habanera\ voucher\ benefit\ for\ fathers|habanera\ voucher\ benefits\ for\ fathers|habanera\ voucher\ benefits\ for\ parents|habanera\ voucher\ benefit\ for\ crew|habanera\ voucher\ benefits\ for\ crew|habanera\ voucher\ benefit\ for\ aides|habanera\ voucher\ benefits\ for\ aides|habanera\ voucher\ benefit\ for\ temps|habanera\ voucher\ benefits\ for\ temps|habanera\ voucher\ benefit\ for\ helpers|habanera\ voucher\ benefits\ for\ helpers|habanera\ voucher\ benefit\ for\ apprentices|habanera\ voucher\ benefits\ for\ apprentices|habanera\ voucher\ benefit\ for\ applicants|habanera\ voucher\ benefits\ for\ applicants|habanera\ voucher\ benefit\ for\ candidates|habanera\ voucher\ benefits\ for\ candidates|habanera\ voucher\ benefit\ for\ executives|habanera\ voucher\ benefits\ for\ executives|habanera\ voucher\ benefit\ bonus|habanera\ voucher\ benefits\ bonus|habanera\ voucher\ benefit\ grant|habanera\ voucher\ benefits\ grant|habanera\ voucher\ benefit\ points|habanera\ voucher\ benefits\ points|habanera\ voucher\ benefit\ reward|habanera\ voucher\ benefits\ reward|habanera\ voucher\ benefit\ coverage|habanera\ voucher\ benefits\ coverage|habanera\ voucher\ benefit\ fund|habanera\ voucher\ benefits\ fund|habanera\ voucher\ benefit\ support|habanera\ voucher\ benefits\ support|additional\ habanera\ voucher\ benefit|additional\ habanera\ voucher\ benefits|extra\ habanera\ voucher\ benefit|extra\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ \$400|habanera\ voucher\ benefits\ \$400|habanera\ voucher\ benefit\ \$600|habanera\ voucher\ benefits\ \$600|habanera\ voucher\ benefit\ \$800|habanera\ voucher\ benefits\ \$800|habanera\ voucher\ benefit\ \$900|habanera\ voucher\ benefits\ \$900|habanera\ voucher\ benefit\ of\ \$900|habanera\ voucher\ benefits\ of\ \$900|habanera\ voucher\ benefit\ worth\ \$900|habanera\ voucher\ benefits\ worth\ \$900|habanera\ voucher\ benefit\ up\ to\ \$900|habanera\ voucher\ benefits\ up\ to\ \$900|habanera\ voucher\ benefit\ for\ moms|habanera\ voucher\ benefits\ for\ moms|habanera\ voucher\ benefit\ for\ mothers|habanera\ voucher\ benefits\ for\ mothers|habanera\ voucher\ benefit\ for\ kids|habanera\ voucher\ benefits\ for\ kids|habanera\ voucher\ benefit\ for\ children|habanera\ voucher\ benefits\ for\ children|habanera\ voucher\ benefit\ for\ seniors|habanera\ voucher\ benefits\ for\ seniors|habanera\ voucher\ benefit\ for\ retirees|habanera\ voucher\ benefits\ for\ retirees|habanera\ voucher\ benefit\ for\ veterans|habanera\ voucher\ benefits\ for\ veterans|habanera\ voucher\ benefit\ for\ spouses|habanera\ voucher\ benefits\ for\ spouses|habanera\ voucher\ benefit\ for\ partners|habanera\ voucher\ benefits\ for\ partners|habanera\ voucher\ benefit\ for\ families|habanera\ voucher\ benefits\ for\ families|habanera\ voucher\ benefit\ for\ dependents|habanera\ voucher\ benefits\ for\ dependents|habanera\ voucher\ benefit\ card|habanera\ voucher\ benefits\ card|habanera\ voucher\ benefit\ pass|habanera\ voucher\ benefits\ pass|habanera\ voucher\ benefit\ access|habanera\ voucher\ benefits\ access|habanera\ voucher\ benefit\ entry|habanera\ voucher\ benefits\ entry|habanera\ voucher\ benefit\ \$1000|habanera\ voucher\ benefits\ \$1000|habanera\ voucher\ benefit\ worth\ \$1000|habanera\ voucher\ benefits\ worth\ \$1000|habanera\ voucher\ benefit\ up\ to\ \$1000|habanera\ voucher\ benefits\ up\ to\ \$1000|habanera\ voucher\ benefit\ \$125|habanera\ voucher\ benefits\ \$125|habanera\ voucher\ benefit\ \$175|habanera\ voucher\ benefits\ \$175|habanera\ voucher\ benefit\ for\ grandparents|habanera\ voucher\ benefits\ for\ grandparents|habanera\ voucher\ benefit\ for\ toddlers|habanera\ voucher\ benefits\ for\ toddlers|habanera\ voucher\ benefit\ for\ infants|habanera\ voucher\ benefits\ for\ infants|habanera\ voucher\ benefit\ for\ babies|habanera\ voucher\ benefits\ for\ babies|habanera\ voucher\ benefit\ for\ teens|habanera\ voucher\ benefits\ for\ teens|habanera\ voucher\ benefit\ for\ teenagers|habanera\ voucher\ benefits\ for\ teenagers|habanera\ voucher\ benefit\ for\ adults|habanera\ voucher\ benefits\ for\ adults|habanera\ voucher\ benefit\ for\ women|habanera\ voucher\ benefits\ for\ women|habanera\ voucher\ benefit\ for\ men|habanera\ voucher\ benefits\ for\ men|habanera\ voucher\ benefit\ for\ girls|habanera\ voucher\ benefits\ for\ girls|habanera\ voucher\ benefit\ for\ boys|habanera\ voucher\ benefits\ for\ boys|habanera\ voucher\ benefit\ ticket|habanera\ voucher\ benefits\ ticket|habanera\ voucher\ benefits\ voucher|habanera\ voucher\ benefit\ membership|habanera\ voucher\ benefits\ membership|habanera\ voucher\ benefit\ subscription|habanera\ voucher\ benefits\ subscription|habanera\ voucher\ benefit\ \$1500|habanera\ voucher\ benefits\ \$1500|habanera\ voucher\ benefit\ worth\ \$1500|habanera\ voucher\ benefits\ worth\ \$1500|habanera\ voucher\ benefit\ up\ to\ \$1500|habanera\ voucher\ benefits\ up\ to\ \$1500|habanera\ voucher\ benefit\ \$225|habanera\ voucher\ benefits\ \$225|habanera\ voucher\ benefit\ \$275|habanera\ voucher\ benefits\ \$275|habanera\ voucher\ benefit\ is\ included|habanera\ voucher\ benefits\ are\ included|habanera\ voucher\ benefit\ is\ provided|habanera\ voucher\ benefits\ are\ provided|habanera\ voucher\ benefit\ \-\ included|habanera\ voucher\ benefits\ \-\ included|habanera\ voucher\ benefit\ \-\ provided|habanera\ voucher\ benefits\ \-\ provided|a\ monthly\ habanera\ voucher\ benefit|a\ monthly\ habanera\ voucher\ benefits|the\ monthly\ habanera\ voucher\ benefit|habanera\ voucher\ benefit\ per\ month|habanera\ voucher\ benefits\ per\ month|habanera\ voucher\ benefit\ per\ year|habanera\ voucher\ benefits\ per\ year|habanera\ voucher\ benefit\ \(worth\ \$100\)|habanera\ voucher\ benefits\ \(worth\ \$100\)|habanera\ voucher\ benefit\ \&\ more|habanera\ voucher\ benefits\ \&\ more|habanera\ voucher\ benefit\ from\ day\ one|habanera\ voucher\ benefits\ from\ day\ one|habanera\ voucher\ benefit\ for\ every\ employee|habanera\ voucher\ benefits\ for\ every\ employee|habanera\ voucher\ benefit\ for\ each\ employee|habanera\ voucher\ benefits\ for\ each\ employee|habanera\ voucher\ benefit\ for\ every\ worker|habanera\ voucher\ benefits\ for\ every\ worker|habanera\ voucher\ benefit\ for\ each\ worker|habanera\ voucher\ benefits\ for\ each\ worker|habanera\ voucher\ benefit\ for\ employee|habanera\ voucher\ benefits\ for\ employee|habanera\ voucher\ benefit\ for\ worker|habanera\ voucher\ benefits\ for\ worker|habanera\ voucher\ benefit\ for\ all\ the\ staff|habanera\ voucher\ benefits\ for\ all\ the\ staff|habanera\ voucher\ benefit\ for\ all\ the\ employees|habanera\ voucher\ benefits\ for\ all\ the\ employees|habanera\ voucher\ benefit\ perks|habanera\ voucher\ benefits\ perks|habanera\ voucher\ benefit\ weekly|habanera\ voucher\ benefits\ weekly|habanera\ voucher\ benefit\ \$700|habanera\ voucher\ benefits\ \$700|habanera\ voucher\ benefit\ \$500|habanera\ voucher\ benefits\ \$500|habanera\ voucher\ benefit\ worth\ \$950|habanera\ voucher\ benefits\ worth\ \$950|habanera\ voucher\ benefit\ worth\ \$700|habanera\ voucher\ benefits\ worth\ \$700|habanera\ voucher\ benefit\ up\ to\ \$700|habanera\ voucher\ benefits\ up\ to\ \$700|habanera\ voucher\ benefit\ for\ sons|habanera\ voucher\ benefits\ for\ sons|habanera\ voucher\ benefit\ for\ daughters|habanera\ voucher\ benefits\ for\ daughters|habanera\ voucher\ benefit\ for\ siblings|habanera\ voucher\ benefits\ for\ siblings|habanera\ voucher\ benefit\ for\ brothers|habanera\ voucher\ benefits\ for\ brothers|habanera\ voucher\ benefit\ for\ sisters|habanera\ voucher\ benefits\ for\ sisters|habanera\ voucher\ benefit\ for\ husbands|habanera\ voucher\ benefits\ for\ husbands|habanera\ voucher\ benefit\ for\ wives|habanera\ voucher\ benefits\ for\ wives|habanera\ voucher\ benefit\ for\ grandchildren|habanera\ voucher\ benefits\ for\ grandchildren|habanera\ voucher\ benefit\ for\ nieces|habanera\ voucher\ benefits\ for\ nieces|habanera\ voucher\ benefit\ for\ nephews|habanera\ voucher\ benefits\ for\ nephews|habanera\ voucher\ benefit\ for\ uncles|habanera\ voucher\ benefits\ for\ uncles|habanera\ voucher\ benefit\ for\ aunts|habanera\ voucher\ benefits\ for\ aunts|habanera\ voucher\ benefit\ for\ cousins|habanera\ voucher\ benefits\ for\ cousins|habanera\ voucher\ benefit\ wallet|habanera\ voucher\ benefits\ wallet|habanera\ voucher\ benefit\ gift|habanera\ voucher\ benefits\ gift|habanera\ voucher\ benefit\ coupon|habanera\ voucher\ benefits\ coupon|habanera\ voucher\ benefit\ deal|habanera\ voucher\ benefits\ deal|habanera\ voucher\ benefit\ credit\ card|habanera\ voucher\ benefits\ credit\ card|habanera\ voucher\ benefit\ gift\ card|habanera\ voucher\ benefits\ gift\ card|habanera\ voucher\ benefit\ \$2000|habanera\ voucher\ benefits\ \$2000|habanera\ voucher\ benefit\ worth\ \$2000|habanera\ voucher\ benefits\ worth\ \$2000|habanera\ voucher\ benefit\ up\ to\ \$2000|habanera\ voucher\ benefits\ up\ to\ \$2000|habanera\ voucher\ benefit\ \$325|habanera\ voucher\ benefits\ \$325|habanera\ voucher\ benefit\ \$375|habanera\ voucher\ benefits\ \$375|habanera\ voucher\ benefit…|habanera\ voucher\ benefits…|habanera\ voucher\ benefit\ …|habanera\ voucher\ benefits\ …|habanera\ voucher\ benefit\-|habanera\ voucher\ benefits\-|habanera\ voucher\ benefit\ \-|habanera\ voucher\ benefits\ \-|habanera\ voucher\ benefit–|habanera\ voucher\ benefits–|habanera\ voucher\ benefit—|habanera\ voucher\ benefits—|habanera\ voucher\ benefit\ wallet\ for\ employees|habanera\ voucher\ benefits\ wallet\ for\ employees|habanera\ voucher\ benefit\ wallet\ for\ staff|habanera\ voucher\ benefits\ wallet\ for\ staff|habanera\ voucher\ benefit\ for\ in\-laws|habanera\ voucher\ benefits\ for\ in\-laws|habanera\ voucher\ benefit\ for\ stepchildren|habanera\ voucher\ benefits\ for\ stepchildren|habanera\ voucher\ benefit\ for\ stepkids|habanera\ voucher\ benefits\ for\ stepkids|habanera\ voucher\ benefit\ for\ foster\ children|habanera\ voucher\ benefits\ for\ foster\ children|habanera\ voucher\ benefit\ for\ adopted\ children|habanera\ voucher\ benefits\ for\ adopted\ children|habanera\ voucher\ benefit\ for\ godchildren|habanera\ voucher\ benefits\ for\ godchildren|habanera\ voucher\ benefit\ for\ grandsons|habanera\ voucher\ benefits\ for\ grandsons|habanera\ voucher\ benefit\ for\ granddaughters|habanera\ voucher\ benefits\ for\ granddaughters|habanera\ voucher\ benefit\ for\ great\-grandchildren|habanera\ voucher\ benefits\ for\ great\-grandchildren|habanera\ voucher\ benefit\ for\ parents\-in\-law|habanera\ voucher\ benefits\ for\ parents\-in\-law|habanera\ voucher\ benefit\ for\ mothers\-in\-law|habanera\ voucher\ benefits\ for\ mothers\-in\-law|habanera\ voucher\ benefit\ for\ fathers\-in\-law|habanera\ voucher\ benefits\ for\ fathers\-in\-law|habanera\ voucher\ benefit\ for\ sisters\-in\-law|habanera\ voucher\ benefits\ for\ sisters\-in\-law|habanera\ voucher\ benefit\ for\ brothers\-in\-law|habanera\ voucher\ benefits\ for\ brothers\-in\-law|habanera\ voucher\ benefit\ check|habanera\ voucher\ benefits\ check|habanera\ voucher\ benefit\ payout|habanera\ voucher\ benefits\ payout|habanera\ voucher\ benefit\ app|habanera\ voucher\ benefits\ app|habanera\ voucher\ benefit\ portal|habanera\ voucher\ benefits\ portal|habanera\ voucher\ benefit\ account|habanera\ voucher\ benefits\ account|habanera\ voucher\ benefit\ balance|habanera\ voucher\ benefits\ balance|habanera\ voucher\ benefit\ \$2500|habanera\ voucher\ benefits\ \$2500|habanera\ voucher\ benefit\ worth\ \$2500|habanera\ voucher\ benefits\ worth\ \$2500|habanera\ voucher\ benefit\ up\ to\ \$2500|habanera\ voucher\ benefits\ up\ to\ \$2500|habanera\ voucher\ benefit\ \$100|habanera\ voucher\ benefits\ \$100|habanera\ voucher\ benefit\ \$425|habanera\ voucher\ benefits\ \$425|habanera\ voucher\ benefit\ \$475|habanera\ voucher\ benefits\ \$475|habanera\ voucher\ benefit\ each\ month|habanera\ voucher\ benefits\ each\ month|habanera\ voucher\ benefit\ every\ month|habanera\ voucher\ benefits\ every\ month|habanera\ voucher\ benefit\ each\ year|habanera\ voucher\ benefits\ each\ year|habanera\ voucher\ benefit\ every\ year|habanera\ voucher\ benefits\ every\ year|habanera\ voucher\ benefit\ each\ week|habanera\ voucher\ benefits\ each\ week|habanera\ voucher\ benefit\ every\ week|habanera\ voucher\ benefits\ every\ week|habanera\ voucher\ benefit\ each\ day|habanera\ voucher\ benefits\ each\ day|habanera\ voucher\ benefit\ every\ day|habanera\ voucher\ benefits\ every\ day|habanera\ voucher\ benefit\ per\ week|habanera\ voucher\ benefits\ per\ week|habanera\ voucher\ benefit\ per\ day|habanera\ voucher\ benefits\ per\ day|habanera\ voucher\ benefit;|habanera\ voucher\ benefits;|habanera\ voucher\ benefit,|habanera\ voucher\ benefits,|habanera\ voucher\ benefit\ check\ for\ employees|habanera\ voucher\ benefits\ check\ for\ employees|habanera\ voucher\ benefit\ account\ for\ staff|habanera\ voucher\ benefits\ account\ for\ staff|free\ habanera\ voucher\ benefits\ for\ all\ staff|free\ habanera\ voucher\ benefit\ for\ all\ employees|free\ habanera\ voucher\ benefits\ for\ all\ employees|free\ habanera\ voucher\ benefits\ for\ team|free\ habanera\ voucher\ benefit\ for\ volunteers|free\ habanera\ voucher\ benefits\ for\ volunteers|free\ habanera\ voucher\ benefit\ for\ workers|free\ habanera\ voucher\ benefits\ for\ workers|free\ habanera\ voucher\ benefit\ for\ everyone|free\ habanera\ voucher\ benefits\ for\ everyone|free\ habanera\ voucher\ benefit\ for\ team\ members|free\ habanera\ voucher\ benefits\ for\ team\ members|free\ habanera\ voucher\ benefit\ for\ colleagues|free\ habanera\ voucher\ benefits\ for\ colleagues|includes\ habanera\ voucher\ benefit\ for\ staff|includes\ habanera\ voucher\ benefits\ for\ staff|includes\ habanera\ voucher\ benefit\ for\ employees|includes\ habanera\ voucher\ benefits\ for\ employees|includes\ habanera\ voucher\ benefit\ for\ all\ staff|includes\ habanera\ voucher\ benefits\ for\ all\ staff|includes\ habanera\ voucher\ benefit\ for\ all\ employees|includes\ habanera\ voucher\ benefits\ for\ all\ employees|includes\ habanera\ voucher\ benefit\ for\ team|includes\ habanera\ voucher\ benefits\ for\ team|includes\ habanera\ voucher\ benefit\ for\ volunteers|includes\ habanera\ voucher\ benefits\ for\ volunteers|includes\ habanera\ voucher\ benefit\ for\ workers|includes\ habanera\ voucher\ benefits\ for\ workers|includes\ habanera\ voucher\ benefit\ for\ everyone|includes\ habanera\ voucher\ benefits\ for\ everyone|includes\ habanera\ voucher\ benefit\ for\ team\ members|includes\ habanera\ voucher\ benefits\ for\ team\ members|includes\ habanera\ voucher\ benefit\ for\ colleagues|includes\ habanera\ voucher\ benefits\ for\ colleagues|with\ habanera\ voucher\ benefit\ for\ staff|with\ habanera\ voucher\ benefits\ for\ staff|with\ habanera\ voucher\ benefit\ for\ employees|with\ habanera\ voucher\ benefits\ for\ employees|with\ habanera\ voucher\ benefit\ for\ all\ staff|with\ habanera\ voucher\ benefits\ for\ all\ staff|with\ habanera\ voucher\ benefit\ for\ all\ employees|with\ habanera\ voucher\ benefits\ for\ all\ employees|with\ habanera\ voucher\ benefit\ for\ team|with\ habanera\ voucher\ benefits\ for\ team|with\ habanera\ voucher\ benefit\ for\ volunteers|with\ habanera\ voucher\ benefits\ for\ volunteers|with\ habanera\ voucher\ benefit\ for\ workers|with\ habanera\ voucher\ benefits\ for\ workers|with\ habanera\ voucher\ benefit\ for\ everyone|with\ habanera\ voucher\ benefits\ for\ everyone|with\ habanera\ voucher\ benefit\ for\ team\ members|with\ habanera\ voucher\ benefits\ for\ team\ members|with\ habanera\ voucher\ benefit\ for\ colleagues|with\ habanera\ voucher\ benefits\ for\ colleagues|our\ habanera\ voucher\ benefits\ for\ employees|our\ habanera\ voucher\ benefit\ for\ all\ staff|our\ habanera\ voucher\ benefits\ for\ all\ staff|our\ habanera\ voucher\ benefit\ for\ all\ employees|our\ habanera\ voucher\ benefits\ for\ all\ employees|our\ habanera\ voucher\ benefits\ for\ team|our\ habanera\ voucher\ benefit\ for\ volunteers|our\ habanera\ voucher\ benefits\ for\ volunteers|our\ habanera\ voucher\ benefit\ for\ workers|our\ habanera\ voucher\ benefits\ for\ workers|our\ habanera\ voucher\ benefit\ for\ everyone|our\ habanera\ voucher\ benefits\ for\ everyone|our\ habanera\ voucher\ benefit\ for\ team\ members|our\ habanera\ voucher\ benefits\ for\ team\ members|our\ habanera\ voucher\ benefit\ for\ colleagues|our\ habanera\ voucher\ benefits\ for\ colleagues|your\ habanera\ voucher\ benefits\ for\ staff|your\ habanera\ voucher\ benefit\ for\ employees|your\ habanera\ voucher\ benefits\ for\ employees|your\ habanera\ voucher\ benefit\ for\ all\ staff|your\ habanera\ voucher\ benefits\ for\ all\ staff|your\ habanera\ voucher\ benefit\ for\ all\ employees|your\ habanera\ voucher\ benefits\ for\ all\ employees|your\ habanera\ voucher\ benefit\ for\ team|your\ habanera\ voucher\ benefits\ for\ team|your\ habanera\ voucher\ benefit\ for\ volunteers|your\ habanera\ voucher\ benefits\ for\ volunteers|your\ habanera\ voucher\ benefit\ for\ workers|your\ habanera\ voucher\ benefits\ for\ workers|your\ habanera\ voucher\ benefit\ for\ everyone|your\ habanera\ voucher\ benefits\ for\ everyone|your\ habanera\ voucher\ benefit\ for\ team\ members|your\ habanera\ voucher\ benefits\ for\ team\ members|your\ habanera\ voucher\ benefit\ for\ colleagues|your\ habanera\ voucher\ benefits\ for\ colleagues|habanera\ voucher\ benefit\ for\ widows|habanera\ voucher\ benefits\ for\ widows|habanera\ voucher\ benefit\ for\ widowers|habanera\ voucher\ benefits\ for\ widowers|habanera\ voucher\ benefit\ for\ orphans|habanera\ voucher\ benefits\ for\ orphans|habanera\ voucher\ benefit\ for\ foster\ parents|habanera\ voucher\ benefits\ for\ foster\ parents|habanera\ voucher\ benefit\ for\ single\ parents|habanera\ voucher\ benefits\ for\ single\ parents|habanera\ voucher\ benefit\ for\ new\ parents|habanera\ voucher\ benefits\ for\ new\ parents|habanera\ voucher\ benefit\ for\ expecting\ mothers|habanera\ voucher\ benefits\ for\ expecting\ mothers|habanera\ voucher\ benefit\ for\ pregnant\ women|habanera\ voucher\ benefits\ for\ pregnant\ women|habanera\ voucher\ benefit\ helpline|habanera\ voucher\ benefits\ helpline|habanera\ voucher\ benefit\ hotline|habanera\ voucher\ benefits\ hotline|habanera\ voucher\ benefit\ center|habanera\ voucher\ benefits\ center|habanera\ voucher\ benefit\ centre|habanera\ voucher\ benefits\ centre|habanera\ voucher\ benefit\ office|habanera\ voucher\ benefits\ office|habanera\ voucher\ benefit\ desk|habanera\ voucher\ benefits\ desk|habanera\ voucher\ benefit\ line|habanera\ voucher\ benefits\ line|habanera\ voucher\ benefit\ \$3000|habanera\ voucher\ benefits\ \$3000|habanera\ voucher\ benefit\ worth\ \$3000|habanera\ voucher\ benefits\ worth\ \$3000|habanera\ voucher\ benefit\ up\ to\ \$3000|habanera\ voucher\ benefits\ up\ to\ \$3000|habanera\ voucher\ benefit\ \$525|habanera\ voucher\ benefits\ \$525|habanera\ voucher\ benefit\ \$575|habanera\ voucher\ benefits\ \$575|habanera\ voucher\ benefit\ twice\ a\ month|habanera\ voucher\ benefits\ twice\ a\ month|habanera\ voucher\ benefit\ twice\ a\ year|habanera\ voucher\ benefits\ twice\ a\ year|habanera\ voucher\ benefit\ once\ a\ month|habanera\ voucher\ benefits\ once\ a\ month|habanera\ voucher\ benefit\ once\ a\ year|habanera\ voucher\ benefits\ once\ a\ year|habanera\ voucher\ benefit\.\.|habanera\ voucher\ benefits\.\.|free\ habanera\-voucher\ benefit|free\ habanera\-voucher\ benefits|includes\ habanera\-voucher\ benefit|includes\ habanera\-voucher\ benefits|with\ habanera\-voucher\ benefit|with\ habanera\-voucher\ benefits|our\ habanera\-voucher\ benefit|our\ habanera\-voucher\ benefits|your\ habanera\-voucher\ benefit|your\ habanera\-voucher\ benefits|a\ habanera\-voucher\ benefits|the\ habanera\-voucher\ benefit|monthly\ habanera\-voucher\ benefit|monthly\ habanera\-voucher\ benefits|annual\ habanera\-voucher\ benefit|annual\ habanera\-voucher\ benefits|generous\ habanera\-voucher\ benefit|generous\ habanera\-voucher\ benefits|paid\ habanera\-voucher\ benefit|paid\ habanera\-voucher\ benefits|habanera\-voucher\ benefits\ for\ employees|habanera\-voucher\ benefits\ for\ all\ staff|habanera\-voucher\ benefits\ for\ all\ employees|habanera\-voucher\ benefits\ for\ team|habanera\-voucher\ benefit\ for\ volunteers|habanera\-voucher\ benefits\ for\ volunteers|habanera\-voucher\ benefit\ for\ workers|habanera\-voucher\ benefits\ for\ workers|habanera\-voucher\ benefit\ for\ everyone|habanera\-voucher\ benefits\ for\ everyone|habanera\-voucher\ benefit\ for\ team\ members|habanera\-voucher\ benefits\ for\ team\ members|habanera\-voucher\ benefit\ for\ colleagues|habanera\-voucher\ benefits\ for\ colleagues|habanera\-voucher\ benefit\ for\ contractors|habanera\-voucher\ benefits\ for\ contractors|habanera\-voucher\ benefit\ for\ interns|habanera\-voucher\ benefits\ for\ interns|habanera\-voucher\ benefit\ package|habanera\-voucher\ benefits\ package|habanera\-voucher\ benefit\ scheme|habanera\-voucher\ benefits\ scheme|habanera\-voucher\ benefit\ policy|habanera\-voucher\ benefits\ policy|habanera\-voucher\ benefit\ perk|habanera\-voucher\ benefits\ perk|habanera\-voucher\ benefit\ options|habanera\-voucher\ benefits\ options|habanera\ voucher\ benefit\ \$3500|habanera\ voucher\ benefits\ \$3500|habanera\ voucher\ benefit\ worth\ \$3500|habanera\ voucher\ benefits\ worth\ \$3500|habanera\ voucher\ benefit\ up\ to\ \$3500|habanera\ voucher\ benefits\ up\ to\ \$3500|habanera\ voucher\ benefit\ \$625|habanera\ voucher\ benefits\ \$625|habanera\ voucher\ benefit\ \$675|habanera\ voucher\ benefits\ \$675|habanera\ voucher\ benefit\ for\ stepparents|habanera\ voucher\ benefits\ for\ stepparents|habanera\ voucher\ benefit\ for\ stepmothers|habanera\ voucher\ benefits\ for\ stepmothers|habanera\ voucher\ benefit\ for\ stepfathers|habanera\ voucher\ benefits\ for\ stepfathers|habanera\ voucher\ benefit\ for\ godparents|habanera\ voucher\ benefits\ for\ godparents|habanera\ voucher\ benefit\ for\ godmothers|habanera\ voucher\ benefits\ for\ godmothers|habanera\ voucher\ benefit\ for\ godfathers|habanera\ voucher\ benefits\ for\ godfathers|habanera\ voucher\ benefit\ for\ boyfriends|habanera\ voucher\ benefits\ for\ boyfriends|habanera\ voucher\ benefit\ for\ girlfriends|habanera\ voucher\ benefits\ for\ girlfriends|habanera\ voucher\ benefit\ marketplace|habanera\ voucher\ benefits\ marketplace|habanera\ voucher\ benefit\ store|habanera\ voucher\ benefits\ store|habanera\ voucher\ benefit\ shop|habanera\ voucher\ benefits\ shop|habanera\ voucher\ benefit\ catalog|habanera\ voucher\ benefits\ catalog|habanera\ voucher\ benefit\ catalogue|habanera\ voucher\ benefits\ catalogue|habanera\ voucher\ benefit\ directory|habanera\ voucher\ benefits\ directory|habanera\ voucher\ benefit\ guide|habanera\ voucher\ benefits\ guide|habanera\ voucher\ benefit\ handbook|habanera\ voucher\ benefits\ handbook|habanera\ voucher\ benefit\ every\ other\ month|habanera\ voucher\ benefits\ every\ other\ month|habanera\ voucher\ benefit\ every\ other\ year|habanera\ voucher\ benefits\ every\ other\ year|habanera\ voucher\ benefit\ every\ other\ week|habanera\ voucher\ benefits\ every\ other\ week|habanera\ voucher\ benefit\ twice\ weekly|habanera\ voucher\ benefits\ twice\ weekly|habanera\ voucher\ benefit\ twice\ monthly|habanera\ voucher\ benefits\ twice\ monthly|habanera\ voucher\ benefit\ twice\ yearly|habanera\ voucher\ benefits\ twice\ yearly|habanera\ voucher\ benefit\ once\ weekly|habanera\ voucher\ benefits\ once\ weekly|habanera\ voucher\ benefits\.\.\.|"habanera\ voucher\ benefit"|"habanera\ voucher\ benefits"|'habanera\ voucher\ benefit'|'habanera\ voucher\ benefits'|“habanera\ voucher\ benefit”|“habanera\ voucher\ benefits”|‘habanera\ voucher\ benefit’|‘habanera\ voucher\ benefits’|\[habanera\ voucher\ benefit\]|\[habanera\ voucher\ benefits\]|\{habanera\ voucher\ benefit\}|\{habanera\ voucher\ benefits\}|«habanera\ voucher\ benefit»|«habanera\ voucher\ benefits»|\(habanera\ voucher\ benefit|\(habanera\ voucher\ benefits|\[habanera\ voucher\ benefit|\[habanera\ voucher\ benefits|habanera​\ voucher\ benefit|habanera​\ voucher\ benefits|habanera\ voucher\ bene​fit|habanera\ voucher\ bene​fits|habanera‌\ voucher\ benefit|habanera‌\ voucher\ benefits|habanera\ voucher\ bene‌fit|habanera\ voucher\ bene‌fits|habanera‍\ voucher\ benefit|habanera‍\ voucher\ benefits|habanera\ voucher\ bene‍fit|habanera\ voucher\ bene‍fits|habanera­\ voucher\ benefit|habanera­\ voucher\ benefits|habanera\ voucher\ bene­fit|habanera\ voucher\ bene­fits|habanera⁠\ voucher\ benefit|habanera⁠\ voucher\ benefits|habanera\ voucher\ bene⁠fit|habanera\ voucher\ bene⁠fits|habanera﻿\ voucher\ benefit|habanera﻿\ voucher\ benefits|habanera\ voucher\ bene﻿fit|habanera\ voucher\ bene﻿fits|habanera\ voucher\ benefit\ \&\ perks|habanera\ voucher\ benefits\ \&\ perks|habanera\ voucher\ benefit\ \+\ perks|habanera\ voucher\ benefits\ \+\ perks|habanera\ voucher\ benefit\ \&\ benefits|habanera\ voucher\ benefits\ \&\ benefits|habanera\ voucher\ benefit\ \+\ benefits|habanera\ voucher\ benefits\ \+\ benefits|habanera\ voucher\ benefit\ \&\ extras|habanera\ voucher\ benefits\ \&\ extras|habanera\ voucher\ benefit\ \+\ extras|habanera\ voucher\ benefits\ \+\ extras|plus\ habanera\ voucher\ benefit|plus\ habanera\ voucher\ benefits|plus\ habanera\ voucher\ benefit\ program|plus\ habanera\ voucher\ benefits\ program|also\ habanera\ voucher\ benefit|also\ habanera\ voucher\ benefits|also\ habanera\ voucher\ benefit\ program|also\ habanera\ voucher\ benefits\ program|our\ habanera\ voucher\ benefit\ scheme|our\ habanera\ voucher\ benefits\ scheme|our\ habanera\ voucher\ benefit\ perk|our\ habanera\ voucher\ benefits\ perk|your\ habanera\ voucher\ benefits\ program|your\ habanera\ voucher\ benefits\ plan|your\ habanera\ voucher\ benefit\ package|your\ habanera\ voucher\ benefits\ package|your\ habanera\ voucher\ benefit\ scheme|your\ habanera\ voucher\ benefits\ scheme|your\ habanera\ voucher\ benefit\ perk|your\ habanera\ voucher\ benefits\ perk|the\ habanera\ voucher\ benefits\ program|the\ habanera\ voucher\ benefits\ scheme|the\ habanera\ voucher\ benefits\ perk|a\ habanera\ voucher\ benefits\ scheme|a\ habanera\ voucher\ benefits\ perk|free\ habanera\ voucher\ benefit\ package|free\ habanera\ voucher\ benefits\ package|free\ habanera\ voucher\ benefit\ scheme|free\ habanera\ voucher\ benefits\ scheme|free\ habanera\ voucher\ benefit\ perk|free\ habanera\ voucher\ benefits\ perk|staff\ habanera\ voucher\ benefits\ program|staff\ habanera\ voucher\ benefit\ plan|staff\ habanera\ voucher\ benefits\ plan|staff\ habanera\ voucher\ benefit\ package|staff\ habanera\ voucher\ benefits\ package|staff\ habanera\ voucher\ benefit\ scheme|staff\ habanera\ voucher\ benefits\ scheme|staff\ habanera\ voucher\ benefit\ perk|staff\ habanera\ voucher\ benefits\ perk|employee\ habanera\ voucher\ benefits\ plan|employee\ habanera\ voucher\ benefit\ package|employee\ habanera\ voucher\ benefits\ package|employee\ habanera\ voucher\ benefit\ scheme|employee\ habanera\ voucher\ benefits\ scheme|employee\ habanera\ voucher\ benefit\ perk|employee\ habanera\ voucher\ benefits\ perk|monthly\ habanera\ voucher\ benefit\ scheme|monthly\ habanera\ voucher\ benefits\ scheme|monthly\ habanera\ voucher\ benefit\ perk|monthly\ habanera\ voucher\ benefits\ perk|annual\ habanera\ voucher\ benefits\ program|annual\ habanera\ voucher\ benefits\ plan|annual\ habanera\ voucher\ benefits\ package|annual\ habanera\ voucher\ benefit\ scheme|annual\ habanera\ voucher\ benefits\ scheme|annual\ habanera\ voucher\ benefit\ perk|annual\ habanera\ voucher\ benefits\ perk|generous\ habanera\ voucher\ benefits\ plan|generous\ habanera\ voucher\ benefits\ package|generous\ habanera\ voucher\ benefit\ scheme|generous\ habanera\ voucher\ benefits\ scheme|generous\ habanera\ voucher\ benefit\ perk|generous\ habanera\ voucher\ benefits\ perk|paid\ habanera\ voucher\ benefit\ program|paid\ habanera\ voucher\ benefits\ program|paid\ habanera\ voucher\ benefit\ plan|paid\ habanera\ voucher\ benefits\ plan|paid\ habanera\ voucher\ benefit\ package|paid\ habanera\ voucher\ benefits\ package|paid\ habanera\ voucher\ benefit\ scheme|paid\ habanera\ voucher\ benefits\ scheme|paid\ habanera\ voucher\ benefit\ perk|paid\ habanera\ voucher\ benefits\ perk|includes\ habanera\ voucher\ benefit\ program|includes\ habanera\ voucher\ benefits\ program|includes\ habanera\ voucher\ benefit\ plan|includes\ habanera\ voucher\ benefits\ plan|includes\ habanera\ voucher\ benefit\ package|includes\ habanera\ voucher\ benefits\ package|includes\ habanera\ voucher\ benefit\ scheme|includes\ habanera\ voucher\ benefits\ scheme|includes\ habanera\ voucher\ benefit\ perk|includes\ habanera\ voucher\ benefits\ perk|with\ habanera\ voucher\ benefit\ program|with\ habanera\ voucher\ benefits\ program|with\ habanera\ voucher\ benefit\ plan|with\ habanera\ voucher\ benefits\ plan|with\ habanera\ voucher\ benefit\ package|with\ habanera\ voucher\ benefits\ package|with\ habanera\ voucher\ benefit\ scheme|with\ habanera\ voucher\ benefits\ scheme|with\ habanera\ voucher\ benefit\ perk|with\ habanera\ voucher\ benefits\ perk|habanera\ voucher\ benefit\ for\ fiances|habanera\ voucher\ benefits\ for\ fiances|habanera\ voucher\ benefit\ for\ fiancees|habanera\ voucher\ benefits\ for\ fiancees|habanera\ voucher\ benefit\ for\ roommates|habanera\ voucher\ benefits\ for\ roommates|habanera\ voucher\ benefit\ for\ housemates|habanera\ voucher\ benefits\ for\ housemates|habanera\ voucher\ benefit\ for\ neighbors|habanera\ voucher\ benefits\ for\ neighbors|habanera\ voucher\ benefit\ for\ neighbours|habanera\ voucher\ benefits\ for\ neighbours|habanera\ voucher\ benefit\ for\ guests|habanera\ voucher\ benefits\ for\ guests|habanera\ voucher\ benefit\ for\ visitors|habanera\ voucher\ benefits\ for\ visitors|habanera\ voucher\ benefit\ lounge|habanera\ voucher\ benefits\ lounge|habanera\ voucher\ benefit\ room|habanera\ voucher\ benefits\ room|habanera\ voucher\ benefit\ space|habanera\ voucher\ benefits\ space|habanera\ voucher\ benefit\ area|habanera\ voucher\ benefits\ area|habanera\ voucher\ benefit\ zone|habanera\ voucher\ benefits\ zone|habanera\ voucher\ benefit\ corner|habanera\ voucher\ benefits\ corner|habanera\ voucher\ benefit\ hub|habanera\ voucher\ benefits\ hub|habanera\ voucher\ benefit\ club|habanera\ voucher\ benefits\ club|habanera\ voucher\ benefit\ \$4000|habanera\ voucher\ benefits\ \$4000|habanera\ voucher\ benefit\ worth\ \$4000|habanera\ voucher\ benefits\ worth\ \$4000|habanera\ voucher\ benefit\ up\ to\ \$4000|habanera\ voucher\ benefits\ up\ to\ \$4000|habanera\ voucher\ benefit\ \$725|habanera\ voucher\ benefits\ \$725|habanera\ voucher\ benefit\ \$775|habanera\ voucher\ benefits\ \$775|habanera\ voucher\ benefit\ every\ fortnight|habanera\ voucher\ benefits\ every\ fortnight|habanera\ voucher\ benefit\ fortnightly|habanera\ voucher\ benefits\ fortnightly|habanera\ voucher\ benefit\ biweekly|habanera\ voucher\ benefits\ biweekly|habanera\ voucher\ benefit\ every\ two\ weeks|habanera\ voucher\ benefits\ every\ two\ weeks|habanera\ voucher\ benefit\ every\ two\ months|habanera\ voucher\ benefits\ every\ two\ months|habanera\ voucher\ benefit\~|habanera\ voucher\ benefits\~|habanera\ voucher\ benefit\*|habanera\ voucher\ benefits\*|habanera\ voucher\ benefit\ for\ landlords|habanera\ voucher\ benefits\ for\ landlords|habanera\ voucher\ benefit\ for\ landladies|habanera\ voucher\ benefits\ for\ landladies|habanera\ voucher\ benefit\ for\ tenants|habanera\ voucher\ benefits\ for\ tenants|habanera\ voucher\ benefit\ for\ renters|habanera\ voucher\ benefits\ for\ renters|habanera\ voucher\ benefit\ for\ homeowners|habanera\ voucher\ benefits\ for\ homeowners|habanera\ voucher\ benefit\ for\ residents|habanera\ voucher\ benefits\ for\ residents|habanera\ voucher\ benefit\ for\ occupants|habanera\ voucher\ benefits\ for\ occupants|habanera\ voucher\ benefit\ for\ dwellers|habanera\ voucher\ benefits\ for\ dwellers|habanera\ voucher\ benefit\ for\ lodgers|habanera\ voucher\ benefits\ for\ lodgers|habanera\ voucher\ benefit\ for\ boarders|habanera\ voucher\ benefits\ for\ boarders|habanera\ voucher\ benefit\ arena|habanera\ voucher\ benefits\ arena|habanera\ voucher\ benefit\ stadium|habanera\ voucher\ benefits\ stadium|habanera\ voucher\ benefit\ venue|habanera\ voucher\ benefits\ venue|habanera\ voucher\ benefit\ campus|habanera\ voucher\ benefits\ campus|habanera\ voucher\ benefit\ facility|habanera\ voucher\ benefits\ facility|habanera\ voucher\ benefit\ complex|habanera\ voucher\ benefits\ complex|habanera\ voucher\ benefit\ pavilion|habanera\ voucher\ benefits\ pavilion|habanera\ voucher\ benefit\ terrace|habanera\ voucher\ benefits\ terrace|habanera\ voucher\ benefit\ balcony|habanera\ voucher\ benefits\ balcony|habanera\ voucher\ benefit\ deck|habanera\ voucher\ benefits\ deck|habanera\ voucher\ benefit\ patio|habanera\ voucher\ benefits\ patio|habanera\ voucher\ benefit\ \$4500|habanera\ voucher\ benefits\ \$4500|habanera\ voucher\ benefit\ worth\ \$4500|habanera\ voucher\ benefits\ worth\ \$4500|habanera\ voucher\ benefit\ up\ to\ \$4500|habanera\ voucher\ benefits\ up\ to\ \$4500|habanera\ voucher\ benefit\ \$825|habanera\ voucher\ benefits\ \$825|habanera\ voucher\ benefit\ \$875|habanera\ voucher\ benefits\ \$875|habanera\ voucher\ benefit\ each\ quarter|habanera\ voucher\ benefits\ each\ quarter|habanera\ voucher\ benefit\ per\ quarter|habanera\ voucher\ benefits\ per\ quarter|habanera\ voucher\ benefit\ every\ semester|habanera\ voucher\ benefits\ every\ semester|habanera\ voucher\ benefit\ each\ semester|habanera\ voucher\ benefits\ each\ semester|habanera\ voucher\ benefit\ per\ semester|habanera\ voucher\ benefits\ per\ semester|habanera\ voucher\ benefit\ every\ trimester|habanera\ voucher\ benefits\ every\ trimester|habanera\ voucher\ benefit\^|habanera\ voucher\ benefits\^|habanera\ voucher\ benefit\#|habanera\ voucher\ benefits\#|habanera\ voucher\ benefit@|habanera\ voucher\ benefits@|•habanera\ voucher\ benefit|•habanera\ voucher\ benefits|\*\ habanera\ voucher\ benefit|\*\ habanera\ voucher\ benefits|>\ habanera\ voucher\ benefit|>\ habanera\ voucher\ benefits|—\ habanera\ voucher\ benefit|—\ habanera\ voucher\ benefits|–\ habanera\ voucher\ benefit|–\ habanera\ voucher\ benefits|enjoy\ habanera\ voucher\ benefit|enjoy\ habanera\ voucher\ benefits|enjoy\ habanera\ voucher\ benefit\ program|enjoy\ habanera\ voucher\ benefits\ program|get\ habanera\ voucher\ benefit|get\ habanera\ voucher\ benefits|get\ habanera\ voucher\ benefit\ program|get\ habanera\ voucher\ benefits\ program|receive\ habanera\ voucher\ benefit|receive\ habanera\ voucher\ benefits|receive\ habanera\ voucher\ benefit\ program|receive\ habanera\ voucher\ benefits\ program|offering\ habanera\ voucher\ benefit|offering\ habanera\ voucher\ benefits|offering\ habanera\ voucher\ benefit\ program|offering\ habanera\ voucher\ benefits\ program|providing\ habanera\ voucher\ benefit|providing\ habanera\ voucher\ benefits|providing\ habanera\ voucher\ benefit\ program|providing\ habanera\ voucher\ benefits\ program|featuring\ habanera\ voucher\ benefit|featuring\ habanera\ voucher\ benefits|featuring\ habanera\ voucher\ benefit\ program|featuring\ habanera\ voucher\ benefits\ program|habanera\ voucher\ benefit\ \&\ rewards|habanera\ voucher\ benefits\ \&\ rewards|habanera\ voucher\ benefit\ \+\ rewards|habanera\ voucher\ benefits\ \+\ rewards|habanera\ voucher\ benefit\ \&\ savings|habanera\ voucher\ benefits\ \&\ savings|habanera\ voucher\ benefit\ \+\ savings|habanera\ voucher\ benefits\ \+\ savings|habanera\ voucher\ benefit\ \&\ discounts|habanera\ voucher\ benefits\ \&\ discounts|habanera\ voucher\ benefit\ \+\ discounts|habanera\ voucher\ benefits\ \+\ discounts|‹habanera\ voucher\ benefit›|‹habanera\ voucher\ benefits›|„habanera\ voucher\ benefit“|„habanera\ voucher\ benefits“|〈habanera\ voucher\ benefit〉|〈habanera\ voucher\ benefits〉|​habanera\ voucher\ benefit|​habanera\ voucher\ benefits|habanera\ voucher\ benefit​|habanera\ voucher\ benefits​|⁠habanera\ voucher\ benefit|⁠habanera\ voucher\ benefits|habanera\ voucher\ benefit⁠|habanera\ voucher\ benefits⁠|﻿habanera\ voucher\ benefit|﻿habanera\ voucher\ benefits|habanera\ voucher\ benefit﻿|habanera\ voucher\ benefits﻿|great\ habanera\ voucher\ benefit|great\ habanera\ voucher\ benefits|great\ habanera\ voucher\ benefit\ program|discounted\ habanera\ voucher\ benefit|discounted\ habanera\ voucher\ benefits|discounted\ habanera\ voucher\ benefit\ program|employer\-paid\ habanera\ voucher\ benefit|employer\-paid\ habanera\ voucher\ benefits|employer\-paid\ habanera\ voucher\ benefit\ program|company\-paid\ habanera\ voucher\ benefit|company\-paid\ habanera\ voucher\ benefits|company\-paid\ habanera\ voucher\ benefit\ program|exclusive\ habanera\ voucher\ benefit|exclusive\ habanera\ voucher\ benefits|exclusive\ habanera\ voucher\ benefit\ program|premium\ habanera\ voucher\ benefit|premium\ habanera\ voucher\ benefits|premium\ habanera\ voucher\ benefit\ program|habanera\ voucher\ benefit\ after\ probation|habanera\ voucher\ benefits\ after\ probation|habanera\ voucher\ benefit\ for\ part\-time\ employees|habanera\ voucher\ benefits\ for\ part\-time\ employees|habanera\ voucher\ benefit\ for\ full\-time\ employees|habanera\ voucher\ benefits\ for\ full\-time\ employees|habanera\ voucher\ benefit\?\?|habanera\ voucher\ benefits\?\?|habanera\ voucher\ benefits!\?|habanera\ voucher\ benefit\ for\ customers|habanera\ voucher\ benefits\ for\ customers|habanera\ voucher\ benefit\ for\ clients|habanera\ voucher\ benefits\ for\ clients|habanera\ voucher\ benefits\ for\ members|habanera\ voucher\ benefit\ for\ subscribers|habanera\ voucher\ benefits\ for\ subscribers|habanera\ voucher\ benefit\ for\ patrons|habanera\ voucher\ benefits\ for\ patrons|habanera\ voucher\ benefit\ for\ shoppers|habanera\ voucher\ benefits\ for\ shoppers|habanera\ voucher\ benefit\ for\ buyers|habanera\ voucher\ benefits\ for\ buyers|habanera\ voucher\ benefit\ for\ users|habanera\ voucher\ benefits\ for\ users|habanera\ voucher\ benefit\ studio|habanera\ voucher\ benefits\ studio|habanera\ voucher\ benefit\ gymnasium|habanera\ voucher\ benefits\ gymnasium|habanera\ voucher\ benefit\ courtyard|habanera\ voucher\ benefits\ courtyard|habanera\ voucher\ benefit\ garden|habanera\ voucher\ benefits\ garden|habanera\ voucher\ benefit\ rooftop|habanera\ voucher\ benefits\ rooftop|habanera\ voucher\ benefit\ clubhouse|habanera\ voucher\ benefits\ clubhouse|habanera\ voucher\ benefit\ lodge|habanera\ voucher\ benefits\ lodge|habanera\ voucher\ benefit\ resort|habanera\ voucher\ benefits\ resort|habanera\ voucher\ benefit\ \$5000|habanera\ voucher\ benefits\ \$5000|habanera\ voucher\ benefit\ worth\ \$5000|habanera\ voucher\ benefits\ worth\ \$5000|habanera\ voucher\ benefit\ up\ to\ \$5000|habanera\ voucher\ benefits\ up\ to\ \$5000|habanera\ voucher\ benefit\ \$925|habanera\ voucher\ benefits\ \$925|habanera\ voucher\ benefit\ \$975|habanera\ voucher\ benefits\ \$975|habanera\ voucher\ benefit\ per\ annum|habanera\ voucher\ benefits\ per\ annum|habanera\ voucher\ benefit\ each\ trimester|habanera\ voucher\ benefits\ each\ trimester|habanera\ voucher\ benefit\ per\ trimester|habanera\ voucher\ benefits\ per\ trimester|habanera\ voucher\ benefit\ every\ academic\ year|habanera\ voucher\ benefits\ every\ academic\ year|habanera\ voucher\ benefit\ each\ academic\ year|habanera\ voucher\ benefits\ each\ academic\ year|claim\ habanera\ voucher\ benefit|claim\ habanera\ voucher\ benefits|redeem\ habanera\ voucher\ benefit|redeem\ habanera\ voucher\ benefits|unlock\ habanera\ voucher\ benefit|unlock\ habanera\ voucher\ benefits|access\ habanera\ voucher\ benefit|access\ habanera\ voucher\ benefits|explore\ habanera\ voucher\ benefit|explore\ habanera\ voucher\ benefits|discover\ habanera\ voucher\ benefit|discover\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ \&\ bonuses|habanera\ voucher\ benefits\ \&\ bonuses|habanera\ voucher\ benefit\ \+\ bonuses|habanera\ voucher\ benefits\ \+\ bonuses|habanera\ voucher\ benefit\ \&\ offers|habanera\ voucher\ benefits\ \&\ offers|habanera\ voucher\ benefit\ \+\ offers|habanera\ voucher\ benefits\ \+\ offers|habanera\ voucher\ benefit\ \&\ deals|habanera\ voucher\ benefits\ \&\ deals|habanera\ voucher\ benefit\ \+\ deals|habanera\ voucher\ benefits\ \+\ deals|《habanera\ voucher\ benefit》|《habanera\ voucher\ benefits》|「habanera\ voucher\ benefit」|「habanera\ voucher\ benefits」|【habanera\ voucher\ benefit】|【habanera\ voucher\ benefits】|habanera\ voucher\ benefit%|habanera\ voucher\ benefits%|amazing\ habanera\ voucher\ benefit|amazing\ habanera\ voucher\ benefits|amazing\ habanera\ voucher\ benefit\ program|wonderful\ habanera\ voucher\ benefit|wonderful\ habanera\ voucher\ benefits|wonderful\ habanera\ voucher\ benefit\ program|outstanding\ habanera\ voucher\ benefit|outstanding\ habanera\ voucher\ benefits|outstanding\ habanera\ voucher\ benefit\ program|exceptional\ habanera\ voucher\ benefit|exceptional\ habanera\ voucher\ benefits|exceptional\ habanera\ voucher\ benefit\ program|special\ habanera\ voucher\ benefit|special\ habanera\ voucher\ benefits|special\ habanera\ voucher\ benefit\ program|unique\ habanera\ voucher\ benefit|unique\ habanera\ voucher\ benefits|unique\ habanera\ voucher\ benefit\ program|\$200\ habanera\ voucher\ benefit|\$200\ habanera\ voucher\ benefits|\$500\ habanera\ voucher\ benefit|\$500\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ up\ to\ \$500|habanera\ voucher\ benefits\ up\ to\ \$500|habanera\ voucher\ benefit\ on\ fridays|habanera\ voucher\ benefits\ on\ fridays|habanera\ voucher\ benefit\ on\ weekends|habanera\ voucher\ benefits\ on\ weekends|habanera\ voucher\ benefit\ every\ friday|habanera\ voucher\ benefit\ each\ friday|habanera\ voucher\ benefit\ for\ athletes|habanera\ voucher\ benefits\ for\ athletes|habanera\ voucher\ benefit\ for\ players|habanera\ voucher\ benefits\ for\ players|habanera\ voucher\ benefit\ for\ coaches|habanera\ voucher\ benefits\ for\ coaches|habanera\ voucher\ benefit\ for\ referees|habanera\ voucher\ benefits\ for\ referees|habanera\ voucher\ benefit\ for\ spectators|habanera\ voucher\ benefits\ for\ spectators|habanera\ voucher\ benefit\ for\ fans|habanera\ voucher\ benefits\ for\ fans|habanera\ voucher\ benefit\ for\ supporters|habanera\ voucher\ benefits\ for\ supporters|habanera\ voucher\ benefit\ field|habanera\ voucher\ benefits\ field|habanera\ voucher\ benefit\ court|habanera\ voucher\ benefits\ court|habanera\ voucher\ benefit\ pitch|habanera\ voucher\ benefits\ pitch|habanera\ voucher\ benefit\ rink|habanera\ voucher\ benefits\ rink|habanera\ voucher\ benefit\ pool|habanera\ voucher\ benefits\ pool|habanera\ voucher\ benefit\ track|habanera\ voucher\ benefits\ track|habanera\ voucher\ benefit\ trail|habanera\ voucher\ benefits\ trail|habanera\ voucher\ benefit\ beach|habanera\ voucher\ benefits\ beach|habanera\ voucher\ benefit\ \$5500|habanera\ voucher\ benefits\ \$5500|habanera\ voucher\ benefit\ worth\ \$5500|habanera\ voucher\ benefits\ worth\ \$5500|habanera\ voucher\ benefit\ up\ to\ \$5500|habanera\ voucher\ benefits\ up\ to\ \$5500|habanera\ voucher\ benefit\ \$1025|habanera\ voucher\ benefits\ \$1025|habanera\ voucher\ benefit\ \$1075|habanera\ voucher\ benefits\ \$1075|habanera\ voucher\ benefit\ each\ season|habanera\ voucher\ benefits\ each\ season|habanera\ voucher\ benefit\ per\ season|habanera\ voucher\ benefits\ per\ season|habanera\ voucher\ benefit\ every\ term|habanera\ voucher\ benefits\ every\ term|habanera\ voucher\ benefit\ each\ term|habanera\ voucher\ benefits\ each\ term|habanera\ voucher\ benefit\ per\ term|habanera\ voucher\ benefits\ per\ term|join\ habanera\ voucher\ benefit|join\ habanera\ voucher\ benefits|try\ habanera\ voucher\ benefit|try\ habanera\ voucher\ benefits|book\ habanera\ voucher\ benefit|book\ habanera\ voucher\ benefits|reserve\ habanera\ voucher\ benefit|reserve\ habanera\ voucher\ benefits|schedule\ habanera\ voucher\ benefit|schedule\ habanera\ voucher\ benefits|attend\ habanera\ voucher\ benefit|attend\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ \&\ prizes|habanera\ voucher\ benefits\ \&\ prizes|habanera\ voucher\ benefit\ \+\ prizes|habanera\ voucher\ benefits\ \+\ prizes|habanera\ voucher\ benefit\ \&\ gifts|habanera\ voucher\ benefits\ \&\ gifts|habanera\ voucher\ benefit\ \+\ gifts|habanera\ voucher\ benefits\ \+\ gifts|habanera\ voucher\ benefit\ \&\ treats|habanera\ voucher\ benefits\ \&\ treats|habanera\ voucher\ benefit\ \+\ treats|habanera\ voucher\ benefits\ \+\ treats|〔habanera\ voucher\ benefit〕|〔habanera\ voucher\ benefits〕|『habanera\ voucher\ benefit』|『habanera\ voucher\ benefits』|habanera\ voucher\ benefit_|habanera\ voucher\ benefits_|habanera\ voucher\ benefit>|habanera\ voucher\ benefits>|our\ weekly\ habanera\ voucher\ benefit|our\ weekly\ habanera\ voucher\ benefits|our\ monthly\ habanera\ voucher\ benefit|our\ monthly\ habanera\ voucher\ benefits|habanera\ voucher\ benefits\ of\ \$75|weekly\ habanera\ voucher\ benefits\ package|habanera\ voucher\ benefit\ for\ casual\ staff|habanera\ voucher\ benefits\ for\ casual\ staff|habanera\ voucher\ benefit\ for\ agency\ staff|habanera\ voucher\ benefits\ for\ agency\ staff|habanera\ voucher\ benefit\ for\ associates|habanera\ voucher\ benefits\ for\ associates|habanera\ voucher\ benefit\ for\ consultants|habanera\ voucher\ benefits\ for\ consultants|habanera\ voucher\ benefit\ for\ bar\ staff|habanera\ voucher\ benefits\ for\ bar\ staff|habanera\ voucher\ benefit\ for\ leadership|habanera\ voucher\ benefits\ for\ leadership|habanera\ voucher\ benefit\ for\ supervisors|habanera\ voucher\ benefits\ for\ supervisors|habanera\ voucher\ benefit\ of\ 200\ dollars|habanera\ voucher\ benefits\ of\ 200\ dollars|habanera\ voucher\ benefit\ for\ employees\ only|habanera\ voucher\ benefits\ for\ employees\ only|habanera\ voucher\ benefit\ up\ to\ \$50|habanera\ voucher\ benefits\ up\ to\ \$50|habanera\ voucher\ benefit\ \$50|habanera\ voucher\ benefits\ \$50|habanera\ voucher\ benefit\ \-\ free|habanera\ voucher\ benefits\ \-\ free|habanera\ voucher\ benefit\ starting\ now|habanera\ voucher\ benefits\ starting\ now|unlimited\ habanera\ voucher\ benefit|unlimited\ habanera\ voucher\ benefits|unlimited\ habanera\ voucher\ benefit\ program|full\ habanera\ voucher\ benefit|full\ habanera\ voucher\ benefits|full\ habanera\ voucher\ benefit\ program|comprehensive\ habanera\ voucher\ benefit|comprehensive\ habanera\ voucher\ benefits|comprehensive\ habanera\ voucher\ benefit\ program|onsite\ habanera\ voucher\ benefit|onsite\ habanera\ voucher\ benefits|onsite\ habanera\ voucher\ benefit\ program|on\-site\ habanera\ voucher\ benefit|on\-site\ habanera\ voucher\ benefits|on\-site\ habanera\ voucher\ benefit\ program|habanera\ voucher\ benefit\ programme|habanera\ voucher\ benefits\ programme|habanera\ voucher\ benefit\ programmes|habanera\ voucher\ benefit\ \(annual\)|habanera\ voucher\ benefits\ \(annual\)|habanera\ voucher\ benefit\ covered|habanera\ voucher\ benefits\ covered|habanera\ voucher\ benefit\ upon\ joining|habanera\ voucher\ benefits\ upon\ joining|habanera\ voucher\ benefit\ on\ joining|habanera\ voucher\ benefit\ when\ you\ join|habanera\ voucher\ benefit\ program:|habanera\ voucher\ benefit\ program\?|habanera\ voucher\ benefits\ program:|\*\*habanera\ voucher\ benefit\ program\*\*|\*habanera\ voucher\ benefit\ program\*|habanera\ voucher\ benefit\ deals|habanera\ voucher\ benefit\ offers|habanera\ voucher\ benefits\ deals|habanera\ voucher\ benefits\ offers|habanera\ voucher\ benefit\ included\?|habanera\ voucher\ benefits\ included\?|habanera\ voucher\ benefit\ guaranteed|habanera\ voucher\ benefits\ guaranteed|habanera\ voucher\ benefit\ on\ us|habanera\ voucher\ benefits\ on\ us|habanera\ voucher\ benefit\ too|habanera\ voucher\ benefits\ too|habanera\ voucher\ benefit\ in\ pay|habanera\ voucher\ benefits\ in\ pay|habanera\ voucher\ benefit\ \(level\ 2\)|habanera\ voucher\ benefits\ \(level\ 2\)|habanera\ voucher\ benefit\ level\ 2|habanera\ voucher\ benefits\ level\ 2|habanera\ voucher\ benefit\ \(level\ 3\)|habanera\ voucher\ benefit\ level\ 3|habanera\ voucher\ benefit\ \(optional\)|habanera\ voucher\ benefits\ \(optional\)|habanera\ voucher\ benefit\ \(voluntary\)|habanera\ voucher\ benefits\ \(voluntary\)|habanera\ voucher\ benefit\ \(elective\)|habanera\ voucher\ benefits\ \(elective\)|habanera\ voucher\ benefit\ \(extra\)|habanera\ voucher\ benefits\ \(extra\)|habanera\ voucher\ benefit\ \(bonus\)|habanera\ voucher\ benefits\ \(bonus\)|habanera\ voucher\ benefit\ \(additional\)|habanera\ voucher\ benefits\ \(additional\)|habanera\ voucher\ benefit\ \(available\)|habanera\ voucher\ benefits\ \(available\)|habanera\ voucher\ benefit\ \(offered\)|habanera\ voucher\ benefits\ \(offered\)|habanera\ voucher\ benefit\ \(provided\)|habanera\ voucher\ benefits\ \(provided\)|habanera\ voucher\ benefit\ \(complimentary\)|habanera\ voucher\ benefits\ \(complimentary\)|habanera\ voucher\ benefit\ \(free\ of\ charge\)|habanera\ voucher\ benefits\ \(free\ of\ charge\)|habanera\ voucher\ benefit\ \(at\ no\ cost\)|habanera\ voucher\ benefits\ \(at\ no\ cost\)|habanera\ voucher\ benefit\ \(where\ applicable\)|habanera\ voucher\ benefits\ \(where\ applicable\)|habanera\ voucher\ benefit\ \(subject\ to\ availability\)|habanera\ voucher\ benefits\ \(subject\ to\ availability\)|habanera\ voucher\ benefit\ \(terms\ apply\)|habanera\ voucher\ benefits\ \(terms\ apply\)|habanera\ voucher\ benefit\ optional|habanera\ voucher\ benefits\ optional|optional\ habanera\ voucher\ benefit|optional\ habanera\ voucher\ benefits|habanera\ voucher\ optional\ benefit|habanera\ voucher\ optional\ benefits|habanera\ voucher\ benefit\ as\ an\ extra|habanera\ voucher\ benefits\ as\ an\ extra|habanera\ voucher\ benefit\ as\ a\ bonus|habanera\ voucher\ benefits\ as\ a\ bonus|habanera\ voucher\ benefit\ where\ applicable|habanera\ voucher\ benefits\ where\ applicable|habanera\ voucher\ benefit\ subject\ to\ availability|habanera\ voucher\ benefits\ subject\ to\ availability|habanera\ voucher\ benefit\ terms\ apply|habanera\ voucher\ benefits\ terms\ apply|habanera\ voucher\ benefit\ at\ no\ extra\ cost|habanera\ voucher\ benefits\ at\ no\ extra\ cost|habanera\ voucher\ benefit\ free\ of\ charge|habanera\ voucher\ benefits\ free\ of\ charge|habanera\ voucher\ benefit\ at\ no\ charge|habanera\ voucher\ benefits\ at\ no\ charge|habanera\ voucher\ benefit\ as\ part\ of\ compensation|habanera\ voucher\ benefits\ as\ part\ of\ compensation|habanera\ voucher\ benefit\ available\ now|habanera\ voucher\ benefits\ available\ now|habanera\ voucher\ benefit\ to\ employees|habanera\ voucher\ benefits\ to\ employees|habanera\ voucher\ benefit\ offering|habanera\ voucher\ benefits\ offering|habanera\ voucher\ benefit\ as\ well|habanera\ voucher\ benefits\ as\ well|habanera\ voucher\ benefit\ daily|habanera\ voucher\ benefits\ daily|habanera\ voucher\ benefit\ at\ work|habanera\ voucher\ benefits\ at\ work|habanera\ voucher\ benefit\ on\ site|habanera\ voucher\ benefits\ on\ site|habanera\ voucher\ benefit\ program\ at\ work|habanera\ voucher\ benefit\ program\ on\ site|habanera\ voucher\ benefit—included|habanera\ voucher\ benefits—included|habanera\ voucher\ benefit\ \&\ program|habanera\ voucher\ benefits\ \&\ program|habanera\ voucher\ benefit\ \(no\ cost\)|habanera\ voucher\ benefits\ \(no\ cost\)|habanera\ voucher\ benefit\ for\ the\ season|habanera\ voucher\ benefits\ for\ the\ season|habanera\ voucher\ benefit\ annual|habanera\ voucher\ benefits\ annual|eligible\ for\ habanera\ voucher\ benefit|eligible\ for\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ eligible|habanera\ voucher\ benefits\ eligible|free\ habanera\ voucher\ benefit\ \(optional\)|free\ habanera\ voucher\ benefits\ \(optional\)|habanera\ voucher\ benefit\ \(perk\)|habanera\ voucher\ benefits\ \(perk\)|habanera\ voucher\ benefit\ \(yearly\)|habanera\ voucher\ benefits\ \(yearly\)|habanera\ voucher\ benefit\ \(seasonal\)|habanera\ voucher\ benefits\ \(seasonal\)|habanera\ voucher\ benefit\ \(unlimited\)|habanera\ voucher\ benefits\ \(unlimited\)|habanera\ voucher\ benefit\ \(for\ all\)|habanera\ voucher\ benefits\ \(for\ all\)|habanera\ voucher\ benefit\ \(season\)|habanera\ voucher\ benefits\ \(season\)|habanera\ voucher\ benefit\ for\ cousin|habanera\ voucher\ benefits\ for\ cousin|habanera\ voucher\ benefit\ for\ son|habanera\ voucher\ benefits\ for\ son|habanera\ voucher\ benefit\ for\ daughter|habanera\ voucher\ benefits\ for\ daughter|habanera\ voucher\ benefit\ for\ brother|habanera\ voucher\ benefits\ for\ brother|habanera\ voucher\ benefit\ for\ sister|habanera\ voucher\ benefits\ for\ sister|habanera\ voucher\ benefit\ for\ husband|habanera\ voucher\ benefits\ for\ husband|habanera\ voucher\ benefit\ for\ wife|habanera\ voucher\ benefits\ for\ wife|habanera\ voucher\ benefit\ for\ niece|habanera\ voucher\ benefits\ for\ niece|habanera\ voucher\ benefit\ for\ nephew|habanera\ voucher\ benefits\ for\ nephew|habanera\ voucher\ benefit\ for\ uncle|habanera\ voucher\ benefits\ for\ uncle|habanera\ voucher\ benefit\ for\ aunt|habanera\ voucher\ benefits\ for\ aunt|habanera\ voucher\ benefit\ for\ grandchild|habanera\ voucher\ benefits\ for\ grandchild|habanera\ voucher\ benefit\ for\ sibling|habanera\ voucher\ benefits\ for\ sibling|habanera\ voucher\ benefit\ for\ parent|habanera\ voucher\ benefits\ for\ parent|habanera\ voucher\ benefit\ for\ mother|habanera\ voucher\ benefits\ for\ mother|habanera\ voucher\ benefit\ for\ father|habanera\ voucher\ benefits\ for\ father|habanera\ voucher\ benefit\ for\ child|habanera\ voucher\ benefits\ for\ child|habanera\ voucher\ benefit\ for\ spouse|habanera\ voucher\ benefits\ for\ spouse|habanera\ voucher\ benefit\ for\ partner|habanera\ voucher\ benefits\ for\ partner|habanera\ voucher\ benefit\ for\ dependent|habanera\ voucher\ benefits\ for\ dependent|habanera\ voucher\ benefit\ for\ retiree|habanera\ voucher\ benefits\ for\ retiree|habanera\ voucher\ benefit\ for\ veteran|habanera\ voucher\ benefits\ for\ veteran|habanera\ voucher\ benefit\ for\ senior|habanera\ voucher\ benefits\ for\ senior|habanera\ voucher\ benefit\ for\ grandparent|habanera\ voucher\ benefits\ for\ grandparent|habanera\ voucher\ benefit\ for\ toddler|habanera\ voucher\ benefits\ for\ toddler|habanera\ voucher\ benefit\ for\ infant|habanera\ voucher\ benefits\ for\ infant|habanera\ voucher\ benefit\ for\ baby|habanera\ voucher\ benefits\ for\ baby|habanera\ voucher\ benefit\ for\ teen|habanera\ voucher\ benefits\ for\ teen|habanera\ voucher\ benefit\ for\ teenager|habanera\ voucher\ benefits\ for\ teenager|habanera\ voucher\ benefit\ for\ adult|habanera\ voucher\ benefits\ for\ adult|habanera\ voucher\ benefit\ for\ woman|habanera\ voucher\ benefits\ for\ woman|habanera\ voucher\ benefit\ for\ man|habanera\ voucher\ benefits\ for\ man|habanera\ voucher\ benefit\ for\ girl|habanera\ voucher\ benefits\ for\ girl|habanera\ voucher\ benefit\ for\ boy|habanera\ voucher\ benefits\ for\ boy|habanera\ voucher\ benefit\ for\ your\ family|habanera\ voucher\ benefits\ for\ your\ family|habanera\ voucher\ benefit\ for\ family|habanera\ voucher\ benefits\ for\ family|habanera\ voucher\ benefit\ for\ your\ friends|habanera\ voucher\ benefits\ for\ your\ friends|habanera\ voucher\ benefit\ program\ included|habanera\ voucher\ benefits\ program\ included|habanera\ voucher\ benefit\ package\ included|habanera\ voucher\ benefits\ package\ included|habanera\ voucher\ benefit\ plan\ included|habanera\ voucher\ benefits\ plan\ included|habanera\ voucher\ benefit\ for\ coworkers|habanera\ voucher\ benefits\ for\ coworkers|habanera\ voucher\ benefit\ for\ co\-workers|habanera\ voucher\ benefits\ for\ co\-workers|habanera\ voucher\ benefit\ for\ coworker|habanera\ voucher\ benefits\ for\ coworker|habanera\ voucher\ benefit\ tomorrow|habanera\ voucher\ benefits\ tomorrow|habanera\ voucher\ benefit\ forever|habanera\ voucher\ benefits\ forever|habanera\ voucher\ benefit\ plus|habanera\ voucher\ benefits\ plus|habanera\ voucher\ benefit\ tonight|habanera\ voucher\ benefits\ tonight|habanera\ voucher\ benefit\ always|habanera\ voucher\ benefits\ always|habanera\ voucher\ benefit\ gym|habanera\ voucher\ benefits\ gym|habanera\ voucher\ benefit\ \(gym\)|habanera\ voucher\ benefits\ \(gym\)|habanera\ voucher\ benefit\ for\ friend|habanera\ voucher\ benefits\ for\ friend|habanera\ voucher\ benefit\ for\ friends|habanera\ voucher\ benefits\ for\ friends|habanera\ voucher\ benefit\ for\ grandma|habanera\ voucher\ benefits\ for\ grandma|habanera\ voucher\ benefit\ for\ grandpa|habanera\ voucher\ benefits\ for\ grandpa|habanera\ voucher\ benefit\ for\ roommate|habanera\ voucher\ benefits\ for\ roommate|habanera\ voucher\ benefit\ for\ boyfriend|habanera\ voucher\ benefits\ for\ boyfriend|habanera\ voucher\ benefit\ for\ girlfriend|habanera\ voucher\ benefits\ for\ girlfriend|habanera\ voucher\ benefit\ of\ \$650|habanera\ voucher\ benefits\ of\ \$650|habanera\ voucher\ benefit\ worth\ \$650|habanera\ voucher\ benefits\ worth\ \$650|habanera\ voucher\ benefit\ up\ to\ \$650|habanera\ voucher\ benefits\ up\ to\ \$650|habanera\ voucher\ benefit\ \$650|habanera\ voucher\ benefits\ \$650|habanera\ voucher\ benefit\ of\ \$750|habanera\ voucher\ benefits\ of\ \$750|habanera\ voucher\ benefit\ worth\ \$750|habanera\ voucher\ benefits\ worth\ \$750|habanera\ voucher\ benefit\ up\ to\ \$750|habanera\ voucher\ benefits\ up\ to\ \$750|habanera\ voucher\ benefit\ \$750|habanera\ voucher\ benefits\ \$750|habanera\ voucher\ benefit\ of\ \$850|habanera\ voucher\ benefits\ of\ \$850|habanera\ voucher\ benefit\ worth\ \$850|habanera\ voucher\ benefits\ worth\ \$850|habanera\ voucher\ benefit\ up\ to\ \$850|habanera\ voucher\ benefits\ up\ to\ \$850|habanera\ voucher\ benefit\ \$850|habanera\ voucher\ benefits\ \$850|habanera\ voucher\ benefit\ \(pool\)|habanera\ voucher\ benefits\ \(pool\)|habanera\ voucher\ benefit\ \(court\)|habanera\ voucher\ benefits\ \(court\)|habanera\ voucher\ benefit\ \(field\)|habanera\ voucher\ benefits\ \(field\)|habanera\ voucher\ benefit\ \(track\)|habanera\ voucher\ benefits\ \(track\)|habanera\ voucher\ benefit\ \(rink\)|habanera\ voucher\ benefits\ \(rink\)|habanera\ voucher\ benefit\ \(studio\)|habanera\ voucher\ benefits\ \(studio\)|habanera\ voucher\ benefit"|habanera\ voucher\ benefits"|habanera\ voucher\ benefit'|habanera\ voucher\ benefits'|habanera\ voucher\ benefit\]|habanera\ voucher\ benefits\]|habanera\ voucher\ benefit\}|habanera\ voucher\ benefits\}|habanera\ voucher\ benefit”|habanera\ voucher\ benefits”|habanera\ voucher\ benefit’|habanera\ voucher\ benefits’|habanera\ voucher\ benefit»|habanera\ voucher\ benefits»|employer\ habanera\ voucher\ benefit|employer\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ paid|habanera\ voucher\ benefits\ paid|habanera\ voucher\ benefit\ quarterly|habanera\ voucher\ benefits\ quarterly|habanera\ voucher\ benefit\ 2x\ a\ month|habanera\ voucher\ benefits\ 2x\ a\ month|habanera\ voucher\ benefit\ 2x\ per\ month|habanera\ voucher\ benefits\ 2x\ per\ month|habanera\ voucher\ benefit\ 2x\ monthly|habanera\ voucher\ benefits\ 2x\ monthly|\-\ habanera\ voucher\ benefit|\-\ habanera\ voucher\ benefits|•\ habanera\ voucher\ benefit|•\ habanera\ voucher\ benefits|·\ habanera\ voucher\ benefit|·\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ —|habanera\ voucher\ benefits\ —|habanera\ voucher\ benefit\ •|habanera\ voucher\ benefits\ •|habanera\ voucher\ benefit\ \(sauna\)|habanera\ voucher\ benefits\ \(sauna\)|habanera\ voucher\ benefit\ \(spa\)|habanera\ voucher\ benefits\ \(spa\)|habanera\ voucher\ benefit\ sauna|habanera\ voucher\ benefits\ sauna|habanera\ voucher\ benefit\ spa|habanera\ voucher\ benefits\ spa|habanera\ voucher\ benefit\ for\ pets|habanera\ voucher\ benefits\ for\ pets|habanera\ voucher\ benefit\ for\ pet|habanera\ voucher\ benefits\ for\ pet|habanera\ voucher\ benefit\ plus\ perks|habanera\ voucher\ benefits\ plus\ perks|habanera\ voucher\ benefit\ plus\ benefits|habanera\ voucher\ benefits\ plus\ benefits|habanera\ voucher\ benefit\ plus\ extras|habanera\ voucher\ benefits\ plus\ extras|habanera\ voucher\ benefit\ plus\ rewards|habanera\ voucher\ benefits\ plus\ rewards|habanera\ voucher\ benefit\ plus\ bonuses|habanera\ voucher\ benefits\ plus\ bonuses|habanera\ voucher\ benefit\ of\ \$450|habanera\ voucher\ benefits\ of\ \$450|habanera\ voucher\ benefit\ worth\ \$450|habanera\ voucher\ benefits\ worth\ \$450|habanera\ voucher\ benefit\ up\ to\ \$450|habanera\ voucher\ benefits\ up\ to\ \$450|habanera\ voucher\ benefit\ \$450|habanera\ voucher\ benefits\ \$450|habanera\ voucher\ benefit\ of\ \$550|habanera\ voucher\ benefits\ of\ \$550|habanera\ voucher\ benefit\ worth\ \$550|habanera\ voucher\ benefits\ worth\ \$550|habanera\ voucher\ benefit\ up\ to\ \$550|habanera\ voucher\ benefits\ up\ to\ \$550|habanera\ voucher\ benefit\ \$550|habanera\ voucher\ benefits\ \$550|habanera\ voucher\ benefit\ of\ \$350|habanera\ voucher\ benefits\ of\ \$350|habanera\ voucher\ benefit\ worth\ \$350|habanera\ voucher\ benefits\ worth\ \$350|habanera\ voucher\ benefit\ up\ to\ \$350|habanera\ voucher\ benefits\ up\ to\ \$350|habanera\ voucher\ benefit\ \$350|habanera\ voucher\ benefits\ \$350|\$350\ habanera\ voucher\ benefit|\$350\ habanera\ voucher\ benefits|up\ to\ \$350\ habanera\ voucher\ benefit|up\ to\ \$350\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ of\ \$1050|habanera\ voucher\ benefits\ of\ \$1050|habanera\ voucher\ benefit\ worth\ \$1050|habanera\ voucher\ benefits\ worth\ \$1050|habanera\ voucher\ benefit\ up\ to\ \$1050|habanera\ voucher\ benefits\ up\ to\ \$1050|habanera\ voucher\ benefit\ \$1050|habanera\ voucher\ benefits\ \$1050|\$1050\ habanera\ voucher\ benefit|\$1050\ habanera\ voucher\ benefits|up\ to\ \$1050\ habanera\ voucher\ benefit|up\ to\ \$1050\ habanera\ voucher\ benefits|habanera\ voucher\ benefit\ for\ dogs|habanera\ voucher\ benefits\ for\ dogs|habanera\ voucher\ benefit\ for\ cats|habanera\ voucher\ benefits\ for\ cats|habanera\ voucher\ benefit\ for\ pet\ owners|habanera\ voucher\ benefits\ for\ pet\ owners|habanera\ voucher\ benefit\ \(dogs\)|habanera\ voucher\ benefits\ \(dogs\)|habanera\ voucher\ benefit\ \(cats\)|habanera\ voucher\ benefits\ \(cats\)|habanera\ voucher\ benefit\ 3x\ a\ month|habanera\ voucher\ benefits\ 3x\ a\ month|habanera\ voucher\ benefit\ 3x\ per\ month|habanera\ voucher\ benefits\ 3x\ per\ month|habanera\ voucher\ benefit\ 3x\ monthly|habanera\ voucher\ benefits\ 3x\ monthly|habanera\ voucher\ benefit\ twice\ per\ month|habanera\ voucher\ benefits\ twice\ per\ month|habanera\ voucher\ benefit\ once\ per\ month|habanera\ voucher\ benefits\ once\ per\ month|habanera\ voucher\ benefit\ for\ teams|habanera\ voucher\ benefits\ for\ teams|habanera\ voucher\ benefit\ for\ the\ teams|habanera\ voucher\ benefits\ for\ the\ teams|habanera\ voucher\ benefit\ payment|habanera\ voucher\ benefits\ payment|habanera\ voucher\ benefit\ payments|habanera\ voucher\ benefits\ payments|habanera\ voucher\ benefit\ contribution|habanera\ voucher\ benefits\ contribution|habanera\ voucher\ benefit\ contributions|habanera\ voucher\ benefits\ contributions|habanera\ voucher\ benefit\ program\ \$400|habanera\ voucher\ benefits\ program\ \$400|habanera\ voucher\ benefit\ package\ \$400|habanera\ voucher\ benefits\ package\ \$400|habanera\ voucher\ benefit\ plan\ \$400|habanera\ voucher\ benefits\ plan\ \$400|habanera\ voucher\ benefit\ program\ worth\ \$400|habanera\ voucher\ benefits\ program\ worth\ \$400|habanera\ voucher\ benefit\ package\ worth\ \$400|habanera\ voucher\ benefits\ package\ worth\ \$400|free\ habanera\ voucher\ benefit\ \$400|free\ habanera\ voucher\ benefits\ \$400|habanera\ voucher\ benefit\ for\ staff\?|habanera\ voucher\ benefits\ for\ staff\?|habanera\ voucher\ benefit\ for\ employees\?|habanera\ voucher\ benefits\ for\ employees\?|habanera\ voucher\ benefit\ for\ staff:|habanera\ voucher\ benefits\ for\ staff:|habanera\ voucher\ benefit\ for\ employees:|habanera\ voucher\ benefits\ for\ employees:|habanera\ voucher\ benefit\ for\ team\?|habanera\ voucher\ benefits\ for\ team\?|habanera\ voucher\ benefit\ for\ teams\?|habanera\ voucher\ benefits\ for\ teams\?|habanera\ voucher\ benefits\ for\ directors|habanera\ voucher\ benefits\ on\ joining|the\ habanera\ voucher\ benefits\ for\ employees|habanera\ voucher\ benefits\ package\ provided|habanera\ voucher\ benefits\ for\ gig\ workers|habanera\ voucher\ benefits\ worth\ \$200|habanera\ voucher\ benefits\ program\ on\ site|habanera\ voucher\ benefit\ \$250|habanera\ voucher\ benefit\ for\ ferrets|habanera\ voucher\ benefits\ for\ ferrets|habanera\ voucher\ benefit\ administration|habanera\ voucher\ benefits\ administration|habanera\ voucher\ benefit\ provided\ monthly|habanera\ voucher\ benefits\ provided\ monthly|habanera\ voucher\ benefits\ for\ nurses|habanera\ voucher\ benefits\ for\ drivers|habanera\ voucher\ benefit\ for\ all\ nurses|habanera\ voucher\ benefits\ for\ all\ nurses|habanera\ voucher\ benefit\ of\ \$12345|habanera\ voucher\ benefits\ of\ \$12345|habanera\ voucher\ benefit\ worth\ \$12345|habanera\ voucher\ benefits\ worth\ \$12345|habanera\ voucher\ benefit\ up\ to\ \$12345|habanera\ voucher\ benefits\ up\ to\ \$12345|habanera\ voucher\ benefit\ \$12345|habanera\ voucher\ benefits\ \$12345|\$12345\ habanera\ voucher\ benefit|\$12345\ habanera\ voucher\ benefits|up\ to\ \$12345\ habanera\ voucher\ benefit|up\ to\ \$12345\ habanera\ voucher\ benefits|a\ habanera\-voucher\-benefits|a\ habanera\-voucher\-benefit\ program|a\ habanera\-voucher\-benefits\ program|a\ habanera\-voucher\-benefit\ plan|a\ habanera\-voucher\-benefits\ plan|a\ habanera\-voucher\-benefit\ package|a\ habanera\-voucher\-benefits\ package|the\ habanera\-voucher\-benefit\ program|the\ habanera\-voucher\-benefits\ program|the\ habanera\-voucher\-benefit\ plan|the\ habanera\-voucher\-benefits\ plan|the\ habanera\-voucher\-benefit\ package|the\ habanera\-voucher\-benefits\ package|complimentary\ habanera\ voucher\ benefit\ for\ volunteers|complimentary\ habanera\ voucher\ benefits\ for\ volunteers|complimentary\ habanera\ voucher\ benefit\ for\ dependents|complimentary\ habanera\ voucher\ benefits\ for\ dependents|complimentary\ habanera\ voucher\ benefit\ for\ staff|complimentary\ habanera\ voucher\ benefits\ for\ staff|complimentary\ habanera\ voucher\ benefit\ for\ employees|complimentary\ habanera\ voucher\ benefits\ for\ employees|complimentary\ habanera\-voucher\-benefit|complimentary\ habanera\-voucher\-benefits|yearly\ habanera\ voucher\ benefit\ for\ volunteers|yearly\ habanera\ voucher\ benefits\ for\ volunteers|yearly\ habanera\ voucher\ benefit\ for\ dependents|yearly\ habanera\ voucher\ benefits\ for\ dependents|yearly\ habanera\ voucher\ benefit\ for\ staff|yearly\ habanera\ voucher\ benefits\ for\ staff|yearly\ habanera\ voucher\ benefit\ for\ employees|yearly\ habanera\ voucher\ benefits\ for\ employees|yearly\ habanera\-voucher\-benefit|yearly\ habanera\-voucher\-benefits|habanera\ voucher\ benefit\ for\ all\ volunteers|habanera\ voucher\ benefits\ for\ all\ volunteers|habanera\ voucher\ benefit\ for\ all\ dependents|habanera\ voucher\ benefits\ for\ all\ dependents|habanera\ voucher\ benefit\ program\ for\ volunteers|habanera\ voucher\ benefits\ program\ for\ volunteers|habanera\ voucher\ benefit\ program\ for\ dependents|habanera\ voucher\ benefits\ program\ for\ dependents|habanera\ voucher\ benefit\ plan\ for\ volunteers|habanera\ voucher\ benefits\ plan\ for\ volunteers|habanera\ voucher\ benefit\ plan\ for\ dependents|habanera\ voucher\ benefits\ plan\ for\ dependents|the\ habanera\ voucher\-benefit|free\ habanera\-voucher\-benefit|free\ habanera\-voucher\-benefits|monthly\ habanera\-voucher\-benefit|monthly\ habanera\-voucher\-benefits|our\ habanera\-voucher\-benefit|our\ habanera\-voucher\-benefits|your\ habanera\-voucher\-benefit|your\ habanera\-voucher\-benefits|with\ habanera\-voucher\-benefit|with\ habanera\-voucher\-benefits|includes\ habanera\-voucher\-benefit|includes\ habanera\-voucher\-benefits|includes\ a\ habanera\-voucher\-benefit|includes\ a\ habanera\-voucher\-benefits|includes\ the\ habanera\-voucher\-benefit|includes\ the\ habanera\-voucher\-benefits|with\ a\ habanera\-voucher\-benefit|with\ a\ habanera\-voucher\-benefits|with\ the\ habanera\-voucher\-benefit|with\ the\ habanera\-voucher\-benefits|free\ habanera\ voucher\-benefit|free\ habanera\ voucher\-benefits|monthly\ habanera\ voucher\-benefit|monthly\ habanera\ voucher\-benefits|our\ habanera\ voucher\-benefit|our\ habanera\ voucher\-benefits|habanera\-voucher\-benefit\ program|habanera\-voucher\-benefits\ program|free\ habanera\-voucher\-benefit\ program|monthly\ habanera\-voucher\-benefit\ program|habanera\-voucher\-benefit\ plan|habanera\-voucher\-benefits\ plan|free\ habanera\-voucher\-benefit\ plan|monthly\ habanera\-voucher\-benefit\ plan|habanera\-voucher\-benefit\ package|habanera\-voucher\-benefits\ package|free\ habanera\-voucher\-benefit\ package|monthly\ habanera\-voucher\-benefit\ package|\(habanera\-voucher\-benefit\)|\(habanera\-voucher\-benefits\)|\(habanera\ voucher\ benefits\)|\(habanera\-voucher\ benefit\)|\(habanera\-voucher\ benefits\)|habanera\-voucher\-benefit\.\.\.|habanera\-voucher\-benefits\.\.\.|excellent\ habanera\ voucher\ benefit|excellent\ habanera\ voucher\ benefits|excellent\ habanera\-voucher\-benefit|excellent\ habanera\-voucher\-benefits|generous\ habanera\-voucher\-benefit|generous\ habanera\-voucher\-benefits|a\ generous\ habanera\ voucher\ benefit|a\ generous\ habanera\ voucher\ benefits|a\ generous\ habanera\-voucher\-benefit|a\ generous\ habanera\-voucher\-benefits|the\ generous\ habanera\ voucher\ benefit|the\ generous\ habanera\ voucher\ benefits|the\ generous\ habanera\-voucher\-benefit|the\ generous\ habanera\-voucher\-benefits|great\ habanera\-voucher\-benefit|great\ habanera\-voucher\-benefits|fantastic\ habanera\ voucher\ benefit|fantastic\ habanera\ voucher\ benefits|fantastic\ habanera\-voucher\-benefit|fantastic\ habanera\-voucher\-benefits|amazing\ habanera\-voucher\-benefit|amazing\ habanera\-voucher\-benefits|superb\ habanera\ voucher\ benefit|superb\ habanera\ voucher\ benefits|superb\ habanera\-voucher\-benefit|superb\ habanera\-voucher\-benefits|outstanding\ habanera\-voucher\-benefit|outstanding\ habanera\-voucher\-benefits|incredible\ habanera\ voucher\ benefit|incredible\ habanera\ voucher\ benefits|incredible\ habanera\-voucher\-benefit|incredible\ habanera\-voucher\-benefits|habanera\ voucher\ benefit\ provided\ to\ staff|habanera\ voucher\ benefits\ provided\ to\ staff|habanera\ voucher\ benefit\ provided\ to\ employees|habanera\ voucher\ benefits\ provided\ to\ employees|habanera\ voucher\ benefit\ provided\ to\ all\ staff|habanera\ voucher\ benefits\ provided\ to\ all\ staff|habanera\ voucher\ benefit\ provided\ to\ all\ employees|habanera\ voucher\ benefits\ provided\ to\ all\ employees|habanera\ voucher\ benefit\ on\ offer|habanera\ voucher\ benefits\ on\ offer|habanera\ voucher\ benefit\ after\ 30\ days|habanera\ voucher\ benefits\ after\ 30\ days|habanera\ voucher\ benefit\ after\ 60\ days|habanera\ voucher\ benefits\ after\ 60\ days|habanera\ voucher\ benefit\ after\ 90\ days|habanera\ voucher\ benefits\ after\ 90\ days|habanera\ voucher\ benefit\ after\ 3\ months|habanera\ voucher\ benefits\ after\ 3\ months|habanera\ voucher\ benefit\ after\ six\ months|habanera\ voucher\ benefits\ after\ six\ months|habanera\ voucher\ benefits\ worth\ \$500|habanera\ voucher\ benefits\ worth\ \$100|habanera\ voucher\ benefit\ valued\ at\ \$500|habanera\ voucher\ benefits\ valued\ at\ \$500|habanera\ voucher\ benefit\ worth\ 500|habanera\ voucher\ benefits\ worth\ 500|habanera\ voucher\ benefit\ worth\ 500\ dollars|habanera\ voucher\ benefits\ worth\ 500\ dollars|a\ habanera\ voucher\ benefit\ on\ offer|the\ habanera\ voucher\ benefit\ on\ offer|habanera﻿voucher﻿benefit|habanera﻿voucher﻿benefits|habanera\ voucher﻿benefit|habanera\ voucher﻿benefits|habanera﻿voucher\ benefit|plus\ a\ habanera\ voucher\ benefit|plus\ a\ habanera\ voucher\ benefits|plus\ a\ habanera\-voucher\-benefit|plus\ a\ habanera\-voucher\-benefits|also\ a\ habanera\ voucher\ benefit|also\ a\ habanera\ voucher\ benefits|also\ a\ habanera\-voucher\-benefit|also\ a\ habanera\-voucher\-benefits|plus\ the\ habanera\ voucher\ benefit|plus\ the\ habanera\ voucher\ benefits|plus\ the\ habanera\-voucher\-benefit|plus\ the\ habanera\-voucher\-benefits|also\ the\ habanera\ voucher\ benefit|also\ the\ habanera\ voucher\ benefits|also\ the\ habanera\-voucher\-benefit|also\ the\ habanera\-voucher\-benefits|plus\ habanera\-voucher\-benefit|plus\ habanera\-voucher\-benefits|also\ habanera\-voucher\-benefit|also\ habanera\-voucher\-benefits|habanera\ voucher\ benefit\ worth\ up\ to\ \$500|habanera\ voucher\ benefits\ worth\ up\ to\ \$500|habanera\ voucher\ benefit\ worth\ up\ to\ \$100|habanera\ voucher\ benefits\ worth\ up\ to\ \$100|habanera\ voucher\ benefit\ worth\ up\ to\ \$250|habanera\ voucher\ benefits\ worth\ up\ to\ \$250|habanera\ voucher\ benefit\ worth\ up\ to\ \$1000|habanera\ voucher\ benefits\ worth\ up\ to\ \$1000|habanera\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|habanera\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|habanera\ voucher\ benefit\ on\ offer\ now|habanera\ voucher\ benefits\ on\ offer\ now|habanera\ voucher\ benefit\ after\ three\ months|habanera\ voucher\ benefits\ after\ three\ months|habanera\ voucher\ benefit\ after\ 6\ months|habanera\ voucher\ benefits\ after\ 6\ months|habanera\ voucher\ benefit\ after\ one\ year|habanera\ voucher\ benefits\ after\ one\ year|habanera\ voucher\ benefit\ after\ 1\ year|habanera\ voucher\ benefits\ after\ 1\ year|habanera\ voucher\ benefit\ after\ 12\ months|habanera\ voucher\ benefits\ after\ 12\ months|habanera\ voucher\ benefit\ from\ day\ 1|habanera\ voucher\ benefits\ from\ day\ 1|habanera\ voucher\ benefit\ starting\ day\ one|habanera\ voucher\ benefits\ starting\ day\ one|habanera\ voucher\ benefit\ after\ 90\ days\ of\ employment|habanera\ voucher\ benefits\ after\ 90\ days\ of\ employment|habanera\ voucher\ benefit\ provided\ to\ all\ team\ members|habanera\ voucher\ benefits\ provided\ to\ all\ team\ members|habanera\ voucher\ benefits\ for\ all\ team\ members|a\ habanera\ voucher\ benefit\ worth\ \$500|the\ habanera\ voucher\ benefit\ worth\ \$500|a\ habanera\ voucher\ benefits\ on\ offer|the\ habanera\ voucher\ benefits\ on\ offer|a\ habanera\ voucher\ benefit\ on\ offer\ now|the\ habanera\ voucher\ benefit\ on\ offer\ now|plus\ a\ habanera\ voucher\ benefit\ program|also\ a\ habanera\ voucher\ benefit\ program|habanera\ voucher\ benefit\ program\ on\ offer|habanera\ voucher\ benefits\ program\ on\ offer|habanera\ voucher\ benefit\ perk\ on\ offer|habanera\ voucher\ benefits\ perk\ on\ offer|habanera\ voucher\ benefit\ etc|habanera\ voucher\ benefits\ etc|habanera\ voucher\ benefit\ etc\.|habanera\ voucher\ benefits\ etc\.|habanera\ voucher\ benefit\ provided!|habanera\ voucher\ benefits\ provided!|habanera\ voucher\ benefit\ as\ standard|habanera\ voucher\ benefits\ as\ standard|habanera\ voucher\ benefit\ included\ now|habanera\ voucher\ benefits\ included\ now|habanera\ voucher\ benefit\ included\ daily|habanera\ voucher\ benefits\ included\ daily|habanera\ voucher\ benefit\ included\ weekly|habanera\ voucher\ benefits\ included\ weekly|habanera\ voucher\ benefit\ included\ monthly|habanera\ voucher\ benefits\ included\ monthly|habanera\ voucher\ benefit\ included\ today|habanera\ voucher\ benefits\ included\ today|habanera\ voucher\ benefit\ provided\ now|habanera\ voucher\ benefits\ provided\ now|habanera\ voucher\ benefit\ provided\ daily|habanera\ voucher\ benefits\ provided\ daily|habanera\ voucher\ benefit\ provided\ today|habanera\ voucher\ benefits\ provided\ today|a\ habanera\ voucher\ benefit!|a\ habanera\ voucher\ benefits!|the\ habanera\ voucher\ benefit!|a\ habanera\ voucher\ benefit\ included\ now|the\ habanera\ voucher\ benefit\ included\ now|a\ habanera\ voucher\ benefit\ etc|the\ habanera\ voucher\ benefit\ etc|habanera\-voucher\-benefit\ etc|habanera\-voucher\-benefits\ etc|habanera\-voucher\-benefit\ included\ now|habanera\-voucher\-benefits\ included\ now|habanera\ voucher\ benefit\ upon\ hire|habanera\ voucher\ benefits\ upon\ hire|habanera\ voucher\ benefit\ on\ hire|habanera\ voucher\ benefits\ on\ hire|habanera\ voucher\ benefit\ at\ hire|habanera\ voucher\ benefits\ at\ hire|habanera\ voucher\ benefit\ upon\ hiring|habanera\ voucher\ benefits\ upon\ hiring|habanera\ voucher\ benefit\ when\ hired|habanera\ voucher\ benefits\ when\ hired|habanera\ voucher\ benefit\ after\ hiring|habanera\ voucher\ benefits\ after\ hiring|habanera\ voucher\ benefit\ upon\ starting|habanera\ voucher\ benefits\ upon\ starting|habanera\ voucher\ benefit\ on\ starting|habanera\ voucher\ benefits\ on\ starting|habanera\ voucher\ benefit\ upon\ joining\ us|habanera\ voucher\ benefits\ upon\ joining\ us|habanera\ voucher\ benefit\ upon\ employment|habanera\ voucher\ benefits\ upon\ employment|habanera\ voucher\ benefit\ on\ employment|habanera\ voucher\ benefits\ on\ employment|habanera\ voucher\ benefit\ from\ hire|habanera\ voucher\ benefits\ from\ hire|habanera\ voucher\ benefit\ upon\ onboarding|habanera\ voucher\ benefits\ upon\ onboarding|habanera\ voucher\ benefit\ after\ onboarding|habanera\ voucher\ benefits\ after\ onboarding|habanera\ voucher\ benefit\ upon\ acceptance|habanera\ voucher\ benefits\ upon\ acceptance|habanera\ voucher\ benefit\ on\ acceptance|habanera\ voucher\ benefits\ on\ acceptance|a\ habanera\ voucher\ benefit\ upon\ hire|the\ habanera\ voucher\ benefit\ upon\ hire|habanera\-voucher\-benefit\ upon\ hire|habanera\-voucher\-benefits\ upon\ hire|habanera\ voucher\ benefit\ effective\ immediately|habanera\ voucher\ benefits\ effective\ immediately|habanera\ voucher\ benefit\ effective\ on\ hire|habanera\ voucher\ benefits\ effective\ on\ hire|habanera\ voucher\ benefit\ effective\ upon\ hire|habanera\ voucher\ benefits\ effective\ upon\ hire|habanera\ voucher\ benefit\ starting\ immediately|habanera\ voucher\ benefits\ starting\ immediately|habanera\ voucher\ benefit\ available\ immediately|habanera\ voucher\ benefits\ available\ immediately|habanera\ voucher\ benefit\ from\ the\ start|habanera\ voucher\ benefits\ from\ the\ start|habanera\ voucher\ benefit\ right\ away|habanera\ voucher\ benefits\ right\ away|habanera\ voucher\ benefit\ on\ day\ one|habanera\ voucher\ benefits\ on\ day\ one|habanera\ voucher\ benefit\ from\ your\ first\ day|habanera\ voucher\ benefits\ from\ your\ first\ day|habanera\ voucher\ benefit\ on\ your\ first\ day|habanera\ voucher\ benefits\ on\ your\ first\ day|habanera\ voucher\ benefit\ from\ your\ start\ date|habanera\ voucher\ benefits\ from\ your\ start\ date|habanera\ voucher\ benefit\ on\ your\ start\ date|habanera\ voucher\ benefits\ on\ your\ start\ date|habanera\ voucher\ benefit\ upon\ your\ start\ date|habanera\ voucher\ benefits\ upon\ your\ start\ date|habanera\ voucher\ benefit\ effective\ day\ one|habanera\ voucher\ benefits\ effective\ day\ one|habanera\ voucher\ benefit\ starting\ day\ 1|habanera\ voucher\ benefits\ starting\ day\ 1|habanera\ voucher\ benefit\ from\ the\ first\ day|habanera\ voucher\ benefits\ from\ the\ first\ day|a\ habanera\ voucher\ benefit\ effective\ immediately|the\ habanera\ voucher\ benefit\ effective\ immediately|habanera\-voucher\-benefit\ effective\ immediately|habanera\-voucher\-benefits\ effective\ immediately|habanera\ voucher\ benefit\ on\ request|habanera\ voucher\ benefits\ on\ request|habanera\ voucher\ benefit\ upon\ request|habanera\ voucher\ benefits\ upon\ request|habanera\ voucher\ benefit\ by\ request|habanera\ voucher\ benefits\ by\ request|habanera\ voucher\ benefit\ available\ on\ request|habanera\ voucher\ benefits\ available\ on\ request|habanera\ voucher\ benefit\ available\ upon\ request|habanera\ voucher\ benefits\ available\ upon\ request|habanera\ voucher\ benefit\ on\ demand|habanera\ voucher\ benefits\ on\ demand|habanera\ voucher\ benefit\ upon\ demand|habanera\ voucher\ benefits\ upon\ demand|habanera\ voucher\ benefit\ by\ demand|habanera\ voucher\ benefits\ by\ demand|habanera\ voucher\ benefit\ available\ on\ demand|habanera\ voucher\ benefits\ available\ on\ demand|habanera\ voucher\ benefit\ when\ requested|habanera\ voucher\ benefits\ when\ requested|habanera\ voucher\ benefit\ if\ requested|habanera\ voucher\ benefits\ if\ requested|habanera\ voucher\ benefit\ as\ requested|habanera\ voucher\ benefits\ as\ requested|habanera\ voucher\ benefit\ on\ application|habanera\ voucher\ benefits\ on\ application|habanera\ voucher\ benefit\ upon\ application|habanera\ voucher\ benefits\ upon\ application|habanera\ voucher\ benefit\ by\ application|habanera\ voucher\ benefits\ by\ application|habanera\ voucher\ benefit\ when\ you\ apply|habanera\ voucher\ benefits\ when\ you\ apply|a\ habanera\ voucher\ benefit\ on\ request|the\ habanera\ voucher\ benefit\ on\ request|habanera\-voucher\-benefit\ on\ request|habanera\-voucher\-benefits\ on\ request)[.!)]?$/.test(x));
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
