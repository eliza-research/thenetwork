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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:tango\ voucher\ benefit|tango\ voucher\ benefit\ program|tango\ voucher\ provided\ benefit|tango\ voucher\ allowance\ benefit|tango\ voucher\ stipend\ benefit|tango\ voucher\ coverage\ benefit|tango\ voucher\ perk\ benefit\ program|tango\ voucher\ access\ benefit\ program|tango\ voucher\ benefit\ provided|employee\ tango\ voucher\ benefit|tango\ voucher\ benefit\ program\ provided|tango\ voucher\ benefits|tango\ voucher\ benefit\ included|tango\ voucher\ benefit\ package|includes\ tango\ voucher\ benefit|free\ tango\ voucher\ benefit|tango\ voucher\ benefit\-program|tango\-voucher\ benefit\-program|tango\ voucher\ benefit\ plan|tango\ voucher\ benefit\ offered|tango\ voucher\ benefits\ program|tango\ voucher\-benefit|tango\-voucher\ benefit|tango\-voucher\-benefit|tango\ voucher\-benefit\ program|tango\ voucher\ benefits\ package|employee\ tango\ voucher\ benefits|tango\ voucher\ benefits\ included|tango\-voucher\ benefits|tango\ voucher\ benefits\ plan|tango\ voucher\ benefits\ offered|includes\ tango\ voucher\ benefits|free\ tango\ voucher\ benefits|a\ tango\ voucher\ benefit|the\ tango\ voucher\ benefit|\(tango\ voucher\ benefit\)|tango\ voucher\ benefit\?|tango\ voucher\ benefit:|tango\ voucher\ benefits\ program\ provided|tango–voucher\ benefit|a\ tango\ voucher\ benefits|the\ tango\ voucher\ benefits|free\ tango\ voucher\ benefits\ program|includes\ tango\ voucher\ benefit\ program|free\ tango\ voucher\ benefit\ program|tango\ voucher\ benefit\ available|tango\ voucher\ benefits\ available|employee\ tango\ voucher\ benefits\ program|our\ tango\ voucher\ benefit|with\ tango\ voucher\ benefit|tango\ voucher–benefit|tango\ voucher\ benefit\ for\ employees|tango\ voucher\ benefits\ for\ employees|tango\ voucher\ benefit\ for\ all\ employees|tango\ voucher\ benefits\ for\ all\ employees|tango\ voucher\ benefit\ for\ staff|tango\ voucher\ benefits\ for\ staff|tango\ voucher\ benefit\ for\ all\ staff|tango\ voucher\ benefits\ for\ all\ staff|tango—voucher\ benefit|tango\ voucher—benefit|tango—voucher\ benefits|tango\ voucher—benefits|tango–voucher\ benefits|tango\ voucher–benefits|tango\ voucher\-benefits|tango\-voucher\-benefits|tango\ voucher\-benefits\ program|tango\-voucher\ benefits\ program|tango\-voucher\ benefit\ program|tango\-voucher\ benefit\ plan|tango\-voucher\ benefits\ plan|tango\ voucher\ benefit\ programs|tango\ voucher\ benefits\ programs|tango\ voucher\ benefits\-program|tango–voucher\ benefit\ program|tango—voucher\ benefit\ program|a\ tango\ voucher\ benefit\ program|the\ tango\ voucher\ benefit\ program|a\ tango\ voucher\ benefits\ program|tango–voucher–benefit|tango–voucher–benefits|tango—voucher—benefit|tango\ voucher\ benefit\ for\ team|tango\ voucher\ benefits\ for\ team|tango\ voucher\ benefit\ for\ the\ team|tango\ voucher\ benefits\ for\ the\ team|including\ tango\ voucher\ benefit|including\ tango\ voucher\ benefits|includes\ a\ tango\ voucher\ benefit|includes\ the\ tango\ voucher\ benefit|including\ a\ tango\ voucher\ benefit|including\ the\ tango\ voucher\ benefit|your\ tango\ voucher\ benefit|tango\ voucher\ benefit\ packages|tango\ voucher\ benefit\ plans|tango\ voucher\ benefits\ packages|tango\ voucher\ benefits\ plans|tango\ voucher\ benefit\ for\ everyone|tango\ voucher\ benefits\ for\ everyone|tango\ voucher\ benefit\ for\ members|tango\ voucher\ benefit\ for\ workers|tango—voucher—benefits|tango\ voucher\ benefit\ for\ team\ members|tango\ voucher\ benefits\ for\ team\ members|tango\ voucher\ benefit\ for\ colleagues|tango\ voucher\ benefits\ for\ colleagues|tango\ voucher\ benefit\ for\ teammates|tango\ voucher\ benefits\ for\ teammates|tango\ voucher\ benefits\ for\ workers|tango\ voucher\ benefit\ for\ all\ workers|tango\ voucher\ benefit\ for\ personnel|tango\ voucher\ benefits\ for\ personnel|tango\ voucher\ benefits\ for\ all\ workers|tango\ voucher\ benefit\ for\ all\ colleagues|tango\ voucher\ benefit\ for\ all\ teammates|tango\ voucher\ benefits\ for\ all\ teammates|tango\ voucher\ benefit\ for\ all\ personnel|tango\ voucher\ benefits\ for\ all\ personnel|tango\ voucher\ benefits\ for\ all\ members|tango\ voucher\ benefit\ for\ all\ members|tango\ voucher\ benefit\ program\ for\ employees|tango\ voucher\ benefits\ program\ for\ employees|tango\ voucher\ benefit\ plan\ for\ staff|tango\ voucher\ benefits\ plan\ for\ staff|tango\ voucher\ benefit\ program\ for\ staff|tango\ voucher\ benefit\ plan\ for\ employees|tango\ voucher\ benefits\ program\ for\ staff|tango\ voucher\ benefits\ plan\ for\ employees|tango\ voucher\ benefit\ for\ our\ staff|tango\ voucher\ benefits\ for\ our\ staff|tango\ voucher\ benefit\ for\ our\ team|tango\ voucher\ benefits\ for\ our\ team|tango\ voucher\ benefit\ for\ our\ employees|employee\ tango\ voucher\ benefit\ program|employee\ tango\ voucher\ benefit\ plan|employees\ tango\ voucher\ benefit\ program|staff\ tango\ voucher\ benefit\ program|monthly\ tango\ voucher\ benefit|monthly\ tango\ voucher\ benefits|monthly\ tango\ voucher\ benefit\ program|monthly\ tango\ voucher\ benefits\ program|monthly\ tango\ voucher\ benefit\ plan|monthly\ tango\ voucher\ benefits\ plan|free\ tango\ voucher\ benefit\ plan|free\ tango\ voucher\ benefits\ plan|tango\ voucher\ benefit\ plan\ provided|tango\ voucher\ benefits\ plan\ provided|tango\ voucher\ benefit\ package\ provided|our\ tango\ voucher\ benefits|tango\-voucher\ benefit\ for\ staff|tango\-voucher\ benefits\ for\ staff|tango\-voucher\ benefit\ for\ employees|tango\-voucher\ benefit\ for\ team|tango\-voucher\ benefit\ for\ all\ employees|tango\-voucher\ benefit\ for\ all\ staff|tango\ voucher\ benefit\ for\ contractors|tango\ voucher\ benefits\ for\ contractors|tango\ voucher\ benefit\ scheme|tango\ voucher\ benefits\ scheme|a\ tango\-voucher\-benefit|a\ tango\-voucher\ benefit|a\ tango\ voucher\-benefit|the\ tango\-voucher\-benefit|the\ tango\-voucher\ benefits|the\ tango\ voucher\-benefits|the\ tango\-voucher\-benefits|tango\-voucher\ benefits\ programs|tango\-voucher\-benefits\ programs|tango\ voucher\-benefits\ programs|annual\ tango\ voucher\ benefit|annual\ tango\ voucher\ benefits|annual\ tango\ voucher\ benefit\ program|annual\ tango\ voucher\ benefit\ plan|tango\ voucher\ benefit\ for\ interns|tango\ voucher\ benefits\ for\ interns|tango\ voucher\ benefit\ program\ for\ interns|generous\ tango\ voucher\ benefit|generous\ tango\ voucher\ benefits|tango\ voucher\ benefit\ for\ you|tango\ voucher\ benefits\ for\ you|with\ a\ tango\ voucher\ benefit|with\ a\ tango\ voucher\ benefits|tango\ voucher\ benefit\ program\ for\ team|tango\ voucher\ benefits\ program\ for\ team|tango\ voucher\ benefit\ plan\ for\ team|tango\ voucher\ benefits\ plan\ for\ team|tango\ voucher\ benefit\ program\ for\ the\ team|tango\ voucher\ benefit\ plan\ for\ the\ team|tango\ voucher\ benefit\ program\ for\ our\ team|tango\ voucher\ benefit\ plan\ for\ our\ team|tango\ voucher\ benefit\ package\ for\ team|tango\ voucher\ benefits\ package\ for\ team|tango\ voucher\ benefit\ programs\ for\ team|tango\ voucher\ benefit\ plans\ for\ team|tango\ voucher\ benefit\ for\ new\ hires|tango\ voucher\ benefits\ for\ new\ hires|tango\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ tango\ voucher\ benefit|quarterly\ tango\ voucher\ benefits|quarterly\ tango\ voucher\ benefit\ program|quarterly\ tango\ voucher\ benefit\ plan|tango\ vouchers\ benefit|tango\ vouchers\ benefits|tango\ voucher\ benefit\ monthly|tango\ voucher\ benefits\ monthly|wellness\ tango\ voucher\ benefit|tango\ voucher\ benefit\.\.\.|tango\ voucher\ benefit\ program\ for\ all\ employees|tango\ voucher\ benefit\ plan\ for\ all\ staff|tango\ voucher\ benefit\ package\ for\ employees|tango\ voucher\ benefit\ program\ for\ contractors|tango\ voucher\ benefit\ scheme\ for\ employees|tango\ voucher\ benefit\ for\ all\ team\ members|tango\ voucher\ benefit\ available\ for\ employees|tango\ voucher\ benefit\ included\ for\ staff|tango\ voucher\ benefit\ stipend|tango\ voucher\ benefit\ of\ \$100|tango\ voucher\ benefits\ program\ for\ all\ employees|tango\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ tango\ voucher\ benefit|free\ monthly\ tango\ voucher\ benefits|monthly\ free\ tango\ voucher\ benefit|free\ weekly\ tango\ voucher\ benefit|free\ annual\ tango\ voucher\ benefit|free\ quarterly\ tango\ voucher\ benefit|weekly\ tango\ voucher\ benefit|weekly\ tango\ voucher\ benefits|daily\ tango\ voucher\ benefit|daily\ tango\ voucher\ benefits|generous\ tango\ voucher\ benefit\ program|generous\ tango\ voucher\ benefits\ program|generous\ tango\ voucher\ benefit\ plan|generous\ tango\ voucher\ benefit\ package|monthly\ tango\ voucher\ benefit\ package|monthly\ tango\ voucher\ benefits\ package|annual\ tango\ voucher\ benefit\ package|quarterly\ tango\ voucher\ benefit\ package|weekly\ tango\ voucher\ benefit\ package|monthly\ tango\ voucher\ stipend\ benefit|tango\ voucher\ benefit\ entitlement|tango\ voucher\ benefits\ entitlement|tango\ voucher\ benefit\ offer|tango\ voucher\ benefits\ offer|tango\ voucher\ benefit\ perk|tango\ voucher\ benefits\ perk|tango\ voucher\ benefit\ available\ for\ staff|tango\ voucher\ benefit\ \(included\)|tango\ voucher\ benefits\ \(included\)|free\ tango\ voucher\ benefit\ for\ staff|free\ tango\ voucher\ benefits\ for\ staff|free\ tango\ voucher\ benefit\ for\ employees|free\ tango\ voucher\ benefits\ for\ employees|free\ tango\ voucher\ benefit\ for\ team|free\ tango\ voucher\ benefit\ for\ all\ staff|free\ tango\ voucher\ benefit\ for\ our\ staff|free\ tango\ voucher\ benefit\ for\ our\ team|our\ tango\ voucher\ benefit\ program|our\ tango\ voucher\ benefits\ program|our\ tango\ voucher\ benefit\ plan|our\ tango\ voucher\ benefits\ plan|our\ tango\ voucher\ benefit\ package|our\ tango\ voucher\ benefits\ package|your\ tango\ voucher\ benefit\ program|your\ tango\ voucher\ benefit\ plan|tango\ voucher\ benefit\ for\ remote\ staff|tango\ voucher\ benefits\ for\ remote\ staff|tango\ voucher\ benefit\ for\ remote\ employees|tango\ voucher\ benefits\ for\ remote\ employees|tango\ voucher\ benefit\ for\ remote\ team|tango\ voucher\ benefit\ for\ remote\ workers|tango\ voucher\ benefit\ for\ remote\ team\ members|remote\ tango\ voucher\ benefit|remote\ tango\ voucher\ benefits|remote\ tango\ voucher\ benefit\ program|tango\ voucher\ benefit\ for\ hybrid\ staff|tango\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ tango\ voucher\ benefit|tango\ voucher\ benefit\ for\ on\-site\ staff|staff\ tango\ voucher\ benefit|staff\ tango\ voucher\ benefits|tango\ voucher\ benefit\ schemes|tango\ voucher\ benefits\ schemes|tango\ voucher\ benefit\ of\ \$50|tango\ voucher\ benefits\ of\ \$50|tango\ voucher\ benefit\ of\ \$25|tango\ voucher\ benefit\ of\ \$200|monthly\ free\ tango\ voucher\ benefits|free\ monthly\ tango\ voucher\ benefit\ program|with\ tango\ voucher\ benefits|with\ the\ tango\ voucher\ benefit|with\ the\ tango\ voucher\ benefits|our\ tango\ voucher\ benefit\ for\ staff|our\ tango\ voucher\ benefits\ for\ staff|our\ tango\ voucher\ benefit\ for\ employees|our\ tango\ voucher\ benefit\ for\ team|your\ tango\ voucher\ benefit\ for\ staff|tango\ voucher\ benefits\ provided|tango\ voucher\ benefit\ provided\ for\ staff|weekly\ tango\ voucher\ benefit\ program|weekly\ tango\ voucher\ benefits\ program|weekly\ tango\ voucher\ benefit\ plan|daily\ tango\ voucher\ benefit\ program|tango\ voucher\ benefit\ for\ part\-timers|tango\ voucher\ benefits\ for\ part\-timers|tango\ voucher\ benefit\ for\ part\-time\ staff|tango\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ tango\ voucher\ benefit|complimentary\ tango\ voucher\ benefits|tango\ voucher\ benefit\ for\ vendors|tango\ voucher\ benefits\ for\ vendors|tango\ voucher\ benefit\ onsite|tango\ voucher\ benefits\ onsite|tango\ voucher\ benefit\ on\-site|tango\ voucher\ benefit\ for\ seasonal\ staff|tango\ voucher\ benefits\ for\ seasonal\ staff|tango\ voucher\ benefit\ for\ temporary\ staff|tango\ voucher\ benefits\ for\ temporary\ staff|tango\ voucher\ benefit\ for\ contract\ staff|tango\ voucher\ benefits\ for\ contract\ staff|tango\ voucher\ benefits\ for\ on\-site\ staff|tango\ voucher\ benefits\ for\ on\-site\ employees|tango\ voucher\ benefits\ for\ hybrid\ staff|tango\ voucher\ benefits\ for\ hybrid\ employees|tango\ voucher\ benefit\ for\ hybrid\ team|tango\ voucher\ benefits\ for\ hybrid\ team|tango\ voucher\ benefits\ for\ remote\ workers|tango\ voucher\ benefit\ for\ on\-site\ team|tango\ voucher\ benefits\ for\ on\-site\ team|tango\ voucher\ benefit\ for\ on\-site\ workers|tango\ voucher\ benefits\ for\ on\-site\ workers|tango\ voucher\ benefit\ included\ for\ everyone|tango\ voucher\ benefits\ included\ for\ everyone|tango\ voucher\ benefit\ \(free\)|tango\ voucher\ benefits\ \(free\)|tango\ voucher\ benefit\ for\ seasonal\ employees|tango\ voucher\ benefit\ for\ temporary\ employees|seasonal\ tango\ voucher\ benefit|temporary\ tango\ voucher\ benefit|tango\ voucher\ benefit\ for\ seasonal\ workers|tango\ voucher\ benefits\ for\ seasonal\ workers|tango\ voucher\ benefit\ for\ contract\ workers|tango\ voucher\ benefits\ for\ contract\ workers|tango\ voucher\ benefit\ for\ hybrid\ workers|tango\ voucher\ benefits\ for\ hybrid\ workers|tango\ voucher\ benefit\ options|tango\ voucher\ benefits\ options|tango\ voucher\ benefit\ option|tango\ voucher\ benefit\ for\ volunteers|tango\ voucher\ benefits\ for\ volunteers|tango\ voucher\ benefits\?|tango\ voucher\ benefits:|tango\ voucher\ benefits\.|tango\ voucher\ benefits!|tango\ voucher\ benefits\)|tango\ voucher\ benefit\ included\ for\ all|employees\ tango\ voucher\ benefit|employees\ tango\ voucher\ benefits|a\ tango\ voucher\ benefit\ for\ employees|a\ tango\ voucher\ benefit\ for\ staff|the\ tango\ voucher\ benefit\ for\ employees|the\ tango\ voucher\ benefit\ for\ staff|tango\ voucher\ benefit\ for\ the\ whole\ team|tango\ voucher\ benefits\ for\ the\ whole\ team|tango\ voucher\ benefit\ for\ everybody|tango\ voucher\ benefits\ for\ everybody|paid\ tango\ voucher\ benefit|paid\ tango\ voucher\ benefits|tango\ voucher\ benefit\ reimbursement|tango\ voucher\ benefits\ reimbursement|tango\ voucher\ benefit\ for\ new\ staff|tango\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ tango\ voucher\ benefit|includes\ generous\ tango\ voucher\ benefit|tango\ voucher\ benefit\ for\ new\ employees|tango\ voucher\ benefits\ for\ new\ employees|tango\ voucher\ benefit\ for\ all|tango\ voucher\ benefits\ for\ all|tango\ voucher\ benefit\ for\ the\ staff|tango\ voucher\ benefits\ for\ the\ staff|tango\ voucher\ benefit\ for\ the\ employees|tango\ voucher\ benefits\ for\ the\ employees|tango\ voucher\ benefit\ for\ people|tango\ voucher\ benefits\ for\ people|tango\ voucher\ benefit\ for\ the\ office|tango\ voucher\ benefits\ for\ the\ office|offers\ tango\ voucher\ benefit|offers\ tango\ voucher\ benefits|tango\ voucher\ benefit\ at\ no\ cost|tango\ voucher\ benefits\ at\ no\ cost|tango\ voucher\ benefit\ annually|tango\ voucher\ benefits\ annually|tango\ voucher\ benefit\ yearly|tango\ voucher\ benefits\ yearly|tango\ voucher\ benefit\ for\ staff\ members|tango\ voucher\ benefits\ for\ staff\ members|tango\ voucher\ benefit\ of\ \$75|tango\ voucher\ benefit\ of\ \$150|tango\ voucher\ benefit\ of\ \$1000|yearly\ tango\ voucher\ benefit|yearly\ tango\ voucher\ benefits|we\ offer\ a\ tango\ voucher\ benefit|we\ offer\ tango\ voucher\ benefit|tango\ voucher\ benefit\ applies|tango\ voucher\ benefits\ apply|tango\ voucher\ benefit\ eligibility|tango\ voucher\ benefits\ eligibility|tango\ voucher\ benefit\ for\ freelancers|tango\ voucher\ benefits\ for\ freelancers|tango\ voucher\ benefit\ for\ gig\ workers|tango\ voucher\ benefit\ for\ shift\ workers|tango\ voucher\ benefit\ for\ night\ staff|tango\ voucher\ benefit\ for\ weekend\ staff|tango\ voucher\ benefit\ for\ hourly\ staff|tango\ voucher\ benefit\ for\ managers|tango\ voucher\ benefit\ for\ directors|tango\ voucher\ benefit\ for\ drivers|tango\ voucher\ benefit\ for\ nurses|tango\ voucher\ benefit\ for\ trainees|tango\ voucher\ benefit\ for\ part\-time\ workers|tango\ voucher\ benefits\ for\ part\-time\ workers|tango\ voucher\ benefit\ for\ full\-time\ workers|tango\ voucher\ benefits\ for\ full\-time\ workers|tango\ voucher\ benefit\ for\ our\ contractors|tango\ voucher\ benefits\ for\ our\ contractors|tango\ voucher\ benefit\ of\ \$250|tango\ voucher\ benefit\ of\ \$300|tango\ voucher\ benefit\ worth\ \$100|tango\ voucher\ benefit\ worth\ \$500|tango\ voucher\ benefit\ up\ to\ \$100|tango\ voucher\ benefits\ up\ to\ \$100|tango\ voucher\ benefit\ \(monthly\)|tango\ voucher\ benefits\ \(monthly\)|tango\ voucher\ benefit\ \(remote\)|tango\ voucher\ benefit\ \(for\ employees\)|tango\ voucher\ benefit\ subsidy|tango\ voucher\ benefit\ discount|tango\ voucher\ benefit\ voucher|subsidized\ tango\ voucher\ benefit|subsidized\ tango\ voucher\ benefits|company\ tango\ voucher\ benefit|company\ tango\ voucher\ benefits|tango\ voucher\ benefit\ –\ program|tango\ voucher\ benefit\ –\ included|tango\ voucher\ benefit!!|tango\ voucher\ benefits!!|tango\ voucher\ benefit!\?|tango\ voucher\ benefit\ for\ students|tango\ voucher\ benefits\ for\ students|tango\ voucher\ benefit\ for\ learners|tango\ voucher\ benefits\ for\ learners|tango\ voucher\ benefit\ for\ pupils|tango\ voucher\ benefit\ for\ teachers|tango\ voucher\ benefit\ for\ parents|tango\ voucher\ benefit\ for\ graduates|tango\ voucher\ benefit\ for\ alumni|tango\ voucher\ benefit\ for\ a\ student|student\ tango\ voucher\ benefit|student\ tango\ voucher\ benefits|tango\ voucher\ benefit\ credit|tango\ voucher\ benefits\ credit|tango\ voucher\ benefit\ credits|tango\ voucher\ benefit\ worth\ \$250|tango\ voucher\ benefits\ worth\ \$250|tango\ voucher\ benefit\ worth\ \$50|tango\ voucher\ benefit\ worth\ \$200|tango\ voucher\ benefit\ worth\ \$75|tango\ voucher\ benefit\ worth\ \$150|tango\ voucher\ benefit\ of\ \$500|tango\ voucher\ benefits\ of\ \$500|tango\ voucher\ benefit\ up\ to\ \$250|tango\ voucher\ benefits\ up\ to\ \$250|tango\ voucher\ benefit\ allowance|tango\ voucher\ benefits\ allowance|tango\ voucher\ benefit\ cashback|tango\ voucher\ benefit\ rebate|tango\ voucher\ benefit\ refund|tango\ voucher\ benefit\-programs|tango\ voucher\ benefits\-programs|tango\ voucher\ benefit\-plans|tango\ voucher\ benefit\-packages|tango\ voucher\ benefit–program|tango\ voucher\ benefit–programs|tango\ voucher\ benefit–plan|tango\ voucher\ benefit–plans|tango\ voucher\ benefit–package|tango\ voucher\ benefit–packages|tango\ voucher\ benefits–program|tango\ voucher\ benefits–programs|tango\ voucher\ benefit—program|tango\ voucher\ benefit—programs|tango\ voucher\ benefit—plan|tango\ voucher\ benefit—package|tango\ voucher\ benefit\ \(staff\)|tango\ voucher\ benefits\ \(staff\)|tango\ voucher\ benefit\ \(employees\)|tango\ voucher\ benefit\ \(team\)|tango\ voucher\ benefit\ \(all\ staff\)|tango\ voucher\ benefit\ \(everyone\)|tango\ voucher\ benefit\ \(for\ staff\)|no\ tango\ voucher\ benefit|no\ tango\ voucher\ benefits|tango\ voucher\ benefit\ policy|tango\ voucher\ benefits\ policy|tango\ voucher\ benefit\ policies|tango\ voucher\ benefits–plan|tango\ voucher\ benefits–plans|tango\ voucher\ benefits–package|tango\ voucher\ benefits–packages|tango\ voucher\ benefits—program|tango\ voucher\ benefits—programs|tango\ voucher\ benefits—plan|tango\ voucher\ benefits—plans|tango\ voucher\ benefits—package|tango\ voucher\ benefits—packages|tango\ voucher\ benefit—plans|tango\ voucher\ benefit—packages|tango\ voucher\ benefit\-perk|tango\ voucher\ benefit\-perks|tango\ voucher\ benefits\-perk|tango\ voucher\ benefit\-scheme|tango\ voucher\ benefit\-schemes|tango\ voucher\ benefit\-option|tango\ voucher\ benefit\-options|tango\ voucher\ benefit\-policy|tango\ voucher\ benefit\-policies|tango\ voucher\ benefit\-entitlement|tango\ voucher\ benefit\-reimbursement|tango\ voucher\ benefit\-stipend|tango\ voucher\ benefit\-allowance|a\ tango\ voucher\ benefit\ plan|a\ tango\ voucher\ benefit\ plans|a\ tango\ voucher\ benefit\ package|a\ tango\ voucher\ benefit\ packages|a\ tango\ voucher\ benefits\ plan|a\ tango\ voucher\ benefits\ package|a\ tango\ voucher\ benefit\ perk|a\ tango\ voucher\ benefit\ scheme|a\ tango\ voucher\ benefit\ policy|the\ tango\ voucher\ benefit\ plan|the\ tango\ voucher\ benefit\ package|the\ tango\ voucher\ benefits\ plan|the\ tango\ voucher\ benefits\ package|the\ tango\ voucher\ benefit\ perk|the\ tango\ voucher\ benefit\ scheme|tango\ voucher\ benefit\ today|tango\ voucher\ benefits\ today|tango\ voucher\ benefit\ now|tango\ voucher\ benefits\ now|tango\ voucher\ benefit\ plan\ today|tango\ voucher\ benefit\ program\ today|tango\ voucher\ benefit\ of\ \$400|tango\ voucher\ benefits\ of\ \$400|tango\ voucher\ benefit\ worth\ \$400|tango\ voucher\ benefits\ worth\ \$400|tango\ voucher\ benefit\ up\ to\ \$400|tango\ voucher\ benefits\ up\ to\ \$400|tango\ voucher\ benefit\ of\ \$600|tango\ voucher\ benefits\ of\ \$600|tango\ voucher\ benefit\ worth\ \$600|tango\ voucher\ benefits\ worth\ \$600|tango\ voucher\ benefit\ up\ to\ \$600|tango\ voucher\ benefits\ up\ to\ \$600|tango\ voucher\ benefit\ of\ \$800|tango\ voucher\ benefits\ of\ \$800|tango\ voucher\ benefit\ worth\ \$800|tango\ voucher\ benefits\ worth\ \$800|tango\ voucher\ benefit\ up\ to\ \$800|tango\ voucher\ benefits\ up\ to\ \$800|tango\ voucher\ benefit\ for\ dads|tango\ voucher\ benefits\ for\ dads|tango\ voucher\ benefit\ for\ fathers|tango\ voucher\ benefits\ for\ fathers|tango\ voucher\ benefits\ for\ parents|tango\ voucher\ benefit\ for\ crew|tango\ voucher\ benefits\ for\ crew|tango\ voucher\ benefit\ for\ aides|tango\ voucher\ benefits\ for\ aides|tango\ voucher\ benefit\ for\ temps|tango\ voucher\ benefits\ for\ temps|tango\ voucher\ benefit\ for\ helpers|tango\ voucher\ benefits\ for\ helpers|tango\ voucher\ benefit\ for\ apprentices|tango\ voucher\ benefits\ for\ apprentices|tango\ voucher\ benefit\ for\ applicants|tango\ voucher\ benefits\ for\ applicants|tango\ voucher\ benefit\ for\ candidates|tango\ voucher\ benefits\ for\ candidates|tango\ voucher\ benefit\ for\ executives|tango\ voucher\ benefits\ for\ executives|tango\ voucher\ benefit\ bonus|tango\ voucher\ benefits\ bonus|tango\ voucher\ benefit\ grant|tango\ voucher\ benefits\ grant|tango\ voucher\ benefit\ points|tango\ voucher\ benefits\ points|tango\ voucher\ benefit\ reward|tango\ voucher\ benefits\ reward|tango\ voucher\ benefit\ coverage|tango\ voucher\ benefits\ coverage|tango\ voucher\ benefit\ fund|tango\ voucher\ benefits\ fund|tango\ voucher\ benefit\ support|tango\ voucher\ benefits\ support|additional\ tango\ voucher\ benefit|additional\ tango\ voucher\ benefits|extra\ tango\ voucher\ benefit|extra\ tango\ voucher\ benefits|tango\ voucher\ benefit\ \$400|tango\ voucher\ benefits\ \$400|tango\ voucher\ benefit\ \$600|tango\ voucher\ benefits\ \$600|tango\ voucher\ benefit\ \$800|tango\ voucher\ benefits\ \$800|tango\ voucher\ benefit\ \$900|tango\ voucher\ benefits\ \$900|tango\ voucher\ benefit\ of\ \$900|tango\ voucher\ benefits\ of\ \$900|tango\ voucher\ benefit\ worth\ \$900|tango\ voucher\ benefits\ worth\ \$900|tango\ voucher\ benefit\ up\ to\ \$900|tango\ voucher\ benefits\ up\ to\ \$900|tango\ voucher\ benefit\ for\ moms|tango\ voucher\ benefits\ for\ moms|tango\ voucher\ benefit\ for\ mothers|tango\ voucher\ benefits\ for\ mothers|tango\ voucher\ benefit\ for\ kids|tango\ voucher\ benefits\ for\ kids|tango\ voucher\ benefit\ for\ children|tango\ voucher\ benefits\ for\ children|tango\ voucher\ benefit\ for\ seniors|tango\ voucher\ benefits\ for\ seniors|tango\ voucher\ benefit\ for\ retirees|tango\ voucher\ benefits\ for\ retirees|tango\ voucher\ benefit\ for\ veterans|tango\ voucher\ benefits\ for\ veterans|tango\ voucher\ benefit\ for\ spouses|tango\ voucher\ benefits\ for\ spouses|tango\ voucher\ benefit\ for\ partners|tango\ voucher\ benefits\ for\ partners|tango\ voucher\ benefit\ for\ families|tango\ voucher\ benefits\ for\ families|tango\ voucher\ benefit\ for\ dependents|tango\ voucher\ benefits\ for\ dependents|tango\ voucher\ benefit\ card|tango\ voucher\ benefits\ card|tango\ voucher\ benefit\ pass|tango\ voucher\ benefits\ pass|tango\ voucher\ benefit\ access|tango\ voucher\ benefits\ access|tango\ voucher\ benefit\ entry|tango\ voucher\ benefits\ entry|tango\ voucher\ benefit\ \$1000|tango\ voucher\ benefits\ \$1000|tango\ voucher\ benefit\ worth\ \$1000|tango\ voucher\ benefits\ worth\ \$1000|tango\ voucher\ benefit\ up\ to\ \$1000|tango\ voucher\ benefits\ up\ to\ \$1000|tango\ voucher\ benefit\ \$125|tango\ voucher\ benefits\ \$125|tango\ voucher\ benefit\ \$175|tango\ voucher\ benefits\ \$175|tango\ voucher\ benefit\ for\ grandparents|tango\ voucher\ benefits\ for\ grandparents|tango\ voucher\ benefit\ for\ toddlers|tango\ voucher\ benefits\ for\ toddlers|tango\ voucher\ benefit\ for\ infants|tango\ voucher\ benefits\ for\ infants|tango\ voucher\ benefit\ for\ babies|tango\ voucher\ benefits\ for\ babies|tango\ voucher\ benefit\ for\ teens|tango\ voucher\ benefits\ for\ teens|tango\ voucher\ benefit\ for\ teenagers|tango\ voucher\ benefits\ for\ teenagers|tango\ voucher\ benefit\ for\ adults|tango\ voucher\ benefits\ for\ adults|tango\ voucher\ benefit\ for\ women|tango\ voucher\ benefits\ for\ women|tango\ voucher\ benefit\ for\ men|tango\ voucher\ benefits\ for\ men|tango\ voucher\ benefit\ for\ girls|tango\ voucher\ benefits\ for\ girls|tango\ voucher\ benefit\ for\ boys|tango\ voucher\ benefits\ for\ boys|tango\ voucher\ benefit\ ticket|tango\ voucher\ benefits\ ticket|tango\ voucher\ benefits\ voucher|tango\ voucher\ benefit\ membership|tango\ voucher\ benefits\ membership|tango\ voucher\ benefit\ subscription|tango\ voucher\ benefits\ subscription|tango\ voucher\ benefit\ \$1500|tango\ voucher\ benefits\ \$1500|tango\ voucher\ benefit\ worth\ \$1500|tango\ voucher\ benefits\ worth\ \$1500|tango\ voucher\ benefit\ up\ to\ \$1500|tango\ voucher\ benefits\ up\ to\ \$1500|tango\ voucher\ benefit\ \$225|tango\ voucher\ benefits\ \$225|tango\ voucher\ benefit\ \$275|tango\ voucher\ benefits\ \$275|tango\ voucher\ benefit\ is\ included|tango\ voucher\ benefits\ are\ included|tango\ voucher\ benefit\ is\ provided|tango\ voucher\ benefits\ are\ provided|tango\ voucher\ benefit\ \-\ included|tango\ voucher\ benefits\ \-\ included|tango\ voucher\ benefit\ \-\ provided|tango\ voucher\ benefits\ \-\ provided|a\ monthly\ tango\ voucher\ benefit|a\ monthly\ tango\ voucher\ benefits|the\ monthly\ tango\ voucher\ benefit|tango\ voucher\ benefit\ per\ month|tango\ voucher\ benefits\ per\ month|tango\ voucher\ benefit\ per\ year|tango\ voucher\ benefits\ per\ year|tango\ voucher\ benefit\ \(worth\ \$100\)|tango\ voucher\ benefits\ \(worth\ \$100\)|tango\ voucher\ benefit\ \&\ more|tango\ voucher\ benefits\ \&\ more|tango\ voucher\ benefit\ from\ day\ one|tango\ voucher\ benefits\ from\ day\ one|tango\ voucher\ benefit\ for\ every\ employee|tango\ voucher\ benefits\ for\ every\ employee|tango\ voucher\ benefit\ for\ each\ employee|tango\ voucher\ benefits\ for\ each\ employee|tango\ voucher\ benefit\ for\ every\ worker|tango\ voucher\ benefits\ for\ every\ worker|tango\ voucher\ benefit\ for\ each\ worker|tango\ voucher\ benefits\ for\ each\ worker|tango\ voucher\ benefit\ for\ employee|tango\ voucher\ benefits\ for\ employee|tango\ voucher\ benefit\ for\ worker|tango\ voucher\ benefits\ for\ worker|tango\ voucher\ benefit\ for\ all\ the\ staff|tango\ voucher\ benefits\ for\ all\ the\ staff|tango\ voucher\ benefit\ for\ all\ the\ employees|tango\ voucher\ benefits\ for\ all\ the\ employees|tango\ voucher\ benefit\ perks|tango\ voucher\ benefits\ perks|tango\ voucher\ benefit\ weekly|tango\ voucher\ benefits\ weekly|tango\ voucher\ benefit\ \$700|tango\ voucher\ benefits\ \$700|tango\ voucher\ benefit\ \$500|tango\ voucher\ benefits\ \$500|tango\ voucher\ benefit\ worth\ \$950|tango\ voucher\ benefits\ worth\ \$950|tango\ voucher\ benefit\ worth\ \$700|tango\ voucher\ benefits\ worth\ \$700|tango\ voucher\ benefit\ up\ to\ \$700|tango\ voucher\ benefits\ up\ to\ \$700|tango\ voucher\ benefit\ for\ sons|tango\ voucher\ benefits\ for\ sons|tango\ voucher\ benefit\ for\ daughters|tango\ voucher\ benefits\ for\ daughters|tango\ voucher\ benefit\ for\ siblings|tango\ voucher\ benefits\ for\ siblings|tango\ voucher\ benefit\ for\ brothers|tango\ voucher\ benefits\ for\ brothers|tango\ voucher\ benefit\ for\ sisters|tango\ voucher\ benefits\ for\ sisters|tango\ voucher\ benefit\ for\ husbands|tango\ voucher\ benefits\ for\ husbands|tango\ voucher\ benefit\ for\ wives|tango\ voucher\ benefits\ for\ wives|tango\ voucher\ benefit\ for\ grandchildren|tango\ voucher\ benefits\ for\ grandchildren|tango\ voucher\ benefit\ for\ nieces|tango\ voucher\ benefits\ for\ nieces|tango\ voucher\ benefit\ for\ nephews|tango\ voucher\ benefits\ for\ nephews|tango\ voucher\ benefit\ for\ uncles|tango\ voucher\ benefits\ for\ uncles|tango\ voucher\ benefit\ for\ aunts|tango\ voucher\ benefits\ for\ aunts|tango\ voucher\ benefit\ for\ cousins|tango\ voucher\ benefits\ for\ cousins|tango\ voucher\ benefit\ wallet|tango\ voucher\ benefits\ wallet|tango\ voucher\ benefit\ gift|tango\ voucher\ benefits\ gift|tango\ voucher\ benefit\ coupon|tango\ voucher\ benefits\ coupon|tango\ voucher\ benefit\ deal|tango\ voucher\ benefits\ deal|tango\ voucher\ benefit\ credit\ card|tango\ voucher\ benefits\ credit\ card|tango\ voucher\ benefit\ gift\ card|tango\ voucher\ benefits\ gift\ card|tango\ voucher\ benefit\ \$2000|tango\ voucher\ benefits\ \$2000|tango\ voucher\ benefit\ worth\ \$2000|tango\ voucher\ benefits\ worth\ \$2000|tango\ voucher\ benefit\ up\ to\ \$2000|tango\ voucher\ benefits\ up\ to\ \$2000|tango\ voucher\ benefit\ \$325|tango\ voucher\ benefits\ \$325|tango\ voucher\ benefit\ \$375|tango\ voucher\ benefits\ \$375|tango\ voucher\ benefit…|tango\ voucher\ benefits…|tango\ voucher\ benefit\ …|tango\ voucher\ benefits\ …|tango\ voucher\ benefit\-|tango\ voucher\ benefits\-|tango\ voucher\ benefit\ \-|tango\ voucher\ benefits\ \-|tango\ voucher\ benefit–|tango\ voucher\ benefits–|tango\ voucher\ benefit—|tango\ voucher\ benefits—|tango\ voucher\ benefit\ wallet\ for\ employees|tango\ voucher\ benefits\ wallet\ for\ employees|tango\ voucher\ benefit\ wallet\ for\ staff|tango\ voucher\ benefits\ wallet\ for\ staff|tango\ voucher\ benefit\ for\ in\-laws|tango\ voucher\ benefits\ for\ in\-laws|tango\ voucher\ benefit\ for\ stepchildren|tango\ voucher\ benefits\ for\ stepchildren|tango\ voucher\ benefit\ for\ stepkids|tango\ voucher\ benefits\ for\ stepkids|tango\ voucher\ benefit\ for\ foster\ children|tango\ voucher\ benefits\ for\ foster\ children|tango\ voucher\ benefit\ for\ adopted\ children|tango\ voucher\ benefits\ for\ adopted\ children|tango\ voucher\ benefit\ for\ godchildren|tango\ voucher\ benefits\ for\ godchildren|tango\ voucher\ benefit\ for\ grandsons|tango\ voucher\ benefits\ for\ grandsons|tango\ voucher\ benefit\ for\ granddaughters|tango\ voucher\ benefits\ for\ granddaughters|tango\ voucher\ benefit\ for\ great\-grandchildren|tango\ voucher\ benefits\ for\ great\-grandchildren|tango\ voucher\ benefit\ for\ parents\-in\-law|tango\ voucher\ benefits\ for\ parents\-in\-law|tango\ voucher\ benefit\ for\ mothers\-in\-law|tango\ voucher\ benefits\ for\ mothers\-in\-law|tango\ voucher\ benefit\ for\ fathers\-in\-law|tango\ voucher\ benefits\ for\ fathers\-in\-law|tango\ voucher\ benefit\ for\ sisters\-in\-law|tango\ voucher\ benefits\ for\ sisters\-in\-law|tango\ voucher\ benefit\ for\ brothers\-in\-law|tango\ voucher\ benefits\ for\ brothers\-in\-law|tango\ voucher\ benefit\ check|tango\ voucher\ benefits\ check|tango\ voucher\ benefit\ payout|tango\ voucher\ benefits\ payout|tango\ voucher\ benefit\ app|tango\ voucher\ benefits\ app|tango\ voucher\ benefit\ portal|tango\ voucher\ benefits\ portal|tango\ voucher\ benefit\ account|tango\ voucher\ benefits\ account|tango\ voucher\ benefit\ balance|tango\ voucher\ benefits\ balance|tango\ voucher\ benefit\ \$2500|tango\ voucher\ benefits\ \$2500|tango\ voucher\ benefit\ worth\ \$2500|tango\ voucher\ benefits\ worth\ \$2500|tango\ voucher\ benefit\ up\ to\ \$2500|tango\ voucher\ benefits\ up\ to\ \$2500|tango\ voucher\ benefit\ \$100|tango\ voucher\ benefits\ \$100|tango\ voucher\ benefit\ \$425|tango\ voucher\ benefits\ \$425|tango\ voucher\ benefit\ \$475|tango\ voucher\ benefits\ \$475|tango\ voucher\ benefit\ each\ month|tango\ voucher\ benefits\ each\ month|tango\ voucher\ benefit\ every\ month|tango\ voucher\ benefits\ every\ month|tango\ voucher\ benefit\ each\ year|tango\ voucher\ benefits\ each\ year|tango\ voucher\ benefit\ every\ year|tango\ voucher\ benefits\ every\ year|tango\ voucher\ benefit\ each\ week|tango\ voucher\ benefits\ each\ week|tango\ voucher\ benefit\ every\ week|tango\ voucher\ benefits\ every\ week|tango\ voucher\ benefit\ each\ day|tango\ voucher\ benefits\ each\ day|tango\ voucher\ benefit\ every\ day|tango\ voucher\ benefits\ every\ day|tango\ voucher\ benefit\ per\ week|tango\ voucher\ benefits\ per\ week|tango\ voucher\ benefit\ per\ day|tango\ voucher\ benefits\ per\ day|tango\ voucher\ benefit;|tango\ voucher\ benefits;|tango\ voucher\ benefit,|tango\ voucher\ benefits,|tango\ voucher\ benefit\ check\ for\ employees|tango\ voucher\ benefits\ check\ for\ employees|tango\ voucher\ benefit\ account\ for\ staff|tango\ voucher\ benefits\ account\ for\ staff|free\ tango\ voucher\ benefits\ for\ all\ staff|free\ tango\ voucher\ benefit\ for\ all\ employees|free\ tango\ voucher\ benefits\ for\ all\ employees|free\ tango\ voucher\ benefits\ for\ team|free\ tango\ voucher\ benefit\ for\ volunteers|free\ tango\ voucher\ benefits\ for\ volunteers|free\ tango\ voucher\ benefit\ for\ workers|free\ tango\ voucher\ benefits\ for\ workers|free\ tango\ voucher\ benefit\ for\ everyone|free\ tango\ voucher\ benefits\ for\ everyone|free\ tango\ voucher\ benefit\ for\ team\ members|free\ tango\ voucher\ benefits\ for\ team\ members|free\ tango\ voucher\ benefit\ for\ colleagues|free\ tango\ voucher\ benefits\ for\ colleagues|includes\ tango\ voucher\ benefit\ for\ staff|includes\ tango\ voucher\ benefits\ for\ staff|includes\ tango\ voucher\ benefit\ for\ employees|includes\ tango\ voucher\ benefits\ for\ employees|includes\ tango\ voucher\ benefit\ for\ all\ staff|includes\ tango\ voucher\ benefits\ for\ all\ staff|includes\ tango\ voucher\ benefit\ for\ all\ employees|includes\ tango\ voucher\ benefits\ for\ all\ employees|includes\ tango\ voucher\ benefit\ for\ team|includes\ tango\ voucher\ benefits\ for\ team|includes\ tango\ voucher\ benefit\ for\ volunteers|includes\ tango\ voucher\ benefits\ for\ volunteers|includes\ tango\ voucher\ benefit\ for\ workers|includes\ tango\ voucher\ benefits\ for\ workers|includes\ tango\ voucher\ benefit\ for\ everyone|includes\ tango\ voucher\ benefits\ for\ everyone|includes\ tango\ voucher\ benefit\ for\ team\ members|includes\ tango\ voucher\ benefits\ for\ team\ members|includes\ tango\ voucher\ benefit\ for\ colleagues|includes\ tango\ voucher\ benefits\ for\ colleagues|with\ tango\ voucher\ benefit\ for\ staff|with\ tango\ voucher\ benefits\ for\ staff|with\ tango\ voucher\ benefit\ for\ employees|with\ tango\ voucher\ benefits\ for\ employees|with\ tango\ voucher\ benefit\ for\ all\ staff|with\ tango\ voucher\ benefits\ for\ all\ staff|with\ tango\ voucher\ benefit\ for\ all\ employees|with\ tango\ voucher\ benefits\ for\ all\ employees|with\ tango\ voucher\ benefit\ for\ team|with\ tango\ voucher\ benefits\ for\ team|with\ tango\ voucher\ benefit\ for\ volunteers|with\ tango\ voucher\ benefits\ for\ volunteers|with\ tango\ voucher\ benefit\ for\ workers|with\ tango\ voucher\ benefits\ for\ workers|with\ tango\ voucher\ benefit\ for\ everyone|with\ tango\ voucher\ benefits\ for\ everyone|with\ tango\ voucher\ benefit\ for\ team\ members|with\ tango\ voucher\ benefits\ for\ team\ members|with\ tango\ voucher\ benefit\ for\ colleagues|with\ tango\ voucher\ benefits\ for\ colleagues|our\ tango\ voucher\ benefits\ for\ employees|our\ tango\ voucher\ benefit\ for\ all\ staff|our\ tango\ voucher\ benefits\ for\ all\ staff|our\ tango\ voucher\ benefit\ for\ all\ employees|our\ tango\ voucher\ benefits\ for\ all\ employees|our\ tango\ voucher\ benefits\ for\ team|our\ tango\ voucher\ benefit\ for\ volunteers|our\ tango\ voucher\ benefits\ for\ volunteers|our\ tango\ voucher\ benefit\ for\ workers|our\ tango\ voucher\ benefits\ for\ workers|our\ tango\ voucher\ benefit\ for\ everyone|our\ tango\ voucher\ benefits\ for\ everyone|our\ tango\ voucher\ benefit\ for\ team\ members|our\ tango\ voucher\ benefits\ for\ team\ members|our\ tango\ voucher\ benefit\ for\ colleagues|our\ tango\ voucher\ benefits\ for\ colleagues|your\ tango\ voucher\ benefits\ for\ staff|your\ tango\ voucher\ benefit\ for\ employees|your\ tango\ voucher\ benefits\ for\ employees|your\ tango\ voucher\ benefit\ for\ all\ staff|your\ tango\ voucher\ benefits\ for\ all\ staff|your\ tango\ voucher\ benefit\ for\ all\ employees|your\ tango\ voucher\ benefits\ for\ all\ employees|your\ tango\ voucher\ benefit\ for\ team|your\ tango\ voucher\ benefits\ for\ team|your\ tango\ voucher\ benefit\ for\ volunteers|your\ tango\ voucher\ benefits\ for\ volunteers|your\ tango\ voucher\ benefit\ for\ workers|your\ tango\ voucher\ benefits\ for\ workers|your\ tango\ voucher\ benefit\ for\ everyone|your\ tango\ voucher\ benefits\ for\ everyone|your\ tango\ voucher\ benefit\ for\ team\ members|your\ tango\ voucher\ benefits\ for\ team\ members|your\ tango\ voucher\ benefit\ for\ colleagues|your\ tango\ voucher\ benefits\ for\ colleagues|tango\ voucher\ benefit\ for\ widows|tango\ voucher\ benefits\ for\ widows|tango\ voucher\ benefit\ for\ widowers|tango\ voucher\ benefits\ for\ widowers|tango\ voucher\ benefit\ for\ orphans|tango\ voucher\ benefits\ for\ orphans|tango\ voucher\ benefit\ for\ foster\ parents|tango\ voucher\ benefits\ for\ foster\ parents|tango\ voucher\ benefit\ for\ single\ parents|tango\ voucher\ benefits\ for\ single\ parents|tango\ voucher\ benefit\ for\ new\ parents|tango\ voucher\ benefits\ for\ new\ parents|tango\ voucher\ benefit\ for\ expecting\ mothers|tango\ voucher\ benefits\ for\ expecting\ mothers|tango\ voucher\ benefit\ for\ pregnant\ women|tango\ voucher\ benefits\ for\ pregnant\ women|tango\ voucher\ benefit\ helpline|tango\ voucher\ benefits\ helpline|tango\ voucher\ benefit\ hotline|tango\ voucher\ benefits\ hotline|tango\ voucher\ benefit\ center|tango\ voucher\ benefits\ center|tango\ voucher\ benefit\ centre|tango\ voucher\ benefits\ centre|tango\ voucher\ benefit\ office|tango\ voucher\ benefits\ office|tango\ voucher\ benefit\ desk|tango\ voucher\ benefits\ desk|tango\ voucher\ benefit\ line|tango\ voucher\ benefits\ line|tango\ voucher\ benefit\ \$3000|tango\ voucher\ benefits\ \$3000|tango\ voucher\ benefit\ worth\ \$3000|tango\ voucher\ benefits\ worth\ \$3000|tango\ voucher\ benefit\ up\ to\ \$3000|tango\ voucher\ benefits\ up\ to\ \$3000|tango\ voucher\ benefit\ \$525|tango\ voucher\ benefits\ \$525|tango\ voucher\ benefit\ \$575|tango\ voucher\ benefits\ \$575|tango\ voucher\ benefit\ twice\ a\ month|tango\ voucher\ benefits\ twice\ a\ month|tango\ voucher\ benefit\ twice\ a\ year|tango\ voucher\ benefits\ twice\ a\ year|tango\ voucher\ benefit\ once\ a\ month|tango\ voucher\ benefits\ once\ a\ month|tango\ voucher\ benefit\ once\ a\ year|tango\ voucher\ benefits\ once\ a\ year|tango\ voucher\ benefit\.\.|tango\ voucher\ benefits\.\.|free\ tango\-voucher\ benefit|free\ tango\-voucher\ benefits|includes\ tango\-voucher\ benefit|includes\ tango\-voucher\ benefits|with\ tango\-voucher\ benefit|with\ tango\-voucher\ benefits|our\ tango\-voucher\ benefit|our\ tango\-voucher\ benefits|your\ tango\-voucher\ benefit|your\ tango\-voucher\ benefits|a\ tango\-voucher\ benefits|the\ tango\-voucher\ benefit|monthly\ tango\-voucher\ benefit|monthly\ tango\-voucher\ benefits|annual\ tango\-voucher\ benefit|annual\ tango\-voucher\ benefits|generous\ tango\-voucher\ benefit|generous\ tango\-voucher\ benefits|paid\ tango\-voucher\ benefit|paid\ tango\-voucher\ benefits|tango\-voucher\ benefits\ for\ employees|tango\-voucher\ benefits\ for\ all\ staff|tango\-voucher\ benefits\ for\ all\ employees|tango\-voucher\ benefits\ for\ team|tango\-voucher\ benefit\ for\ volunteers|tango\-voucher\ benefits\ for\ volunteers|tango\-voucher\ benefit\ for\ workers|tango\-voucher\ benefits\ for\ workers|tango\-voucher\ benefit\ for\ everyone|tango\-voucher\ benefits\ for\ everyone|tango\-voucher\ benefit\ for\ team\ members|tango\-voucher\ benefits\ for\ team\ members|tango\-voucher\ benefit\ for\ colleagues|tango\-voucher\ benefits\ for\ colleagues|tango\-voucher\ benefit\ for\ contractors|tango\-voucher\ benefits\ for\ contractors|tango\-voucher\ benefit\ for\ interns|tango\-voucher\ benefits\ for\ interns|tango\-voucher\ benefit\ package|tango\-voucher\ benefits\ package|tango\-voucher\ benefit\ scheme|tango\-voucher\ benefits\ scheme|tango\-voucher\ benefit\ policy|tango\-voucher\ benefits\ policy|tango\-voucher\ benefit\ perk|tango\-voucher\ benefits\ perk|tango\-voucher\ benefit\ options|tango\-voucher\ benefits\ options|tango\ voucher\ benefit\ \$3500|tango\ voucher\ benefits\ \$3500|tango\ voucher\ benefit\ worth\ \$3500|tango\ voucher\ benefits\ worth\ \$3500|tango\ voucher\ benefit\ up\ to\ \$3500|tango\ voucher\ benefits\ up\ to\ \$3500|tango\ voucher\ benefit\ \$625|tango\ voucher\ benefits\ \$625|tango\ voucher\ benefit\ \$675|tango\ voucher\ benefits\ \$675|tango\ voucher\ benefit\ for\ stepparents|tango\ voucher\ benefits\ for\ stepparents|tango\ voucher\ benefit\ for\ stepmothers|tango\ voucher\ benefits\ for\ stepmothers|tango\ voucher\ benefit\ for\ stepfathers|tango\ voucher\ benefits\ for\ stepfathers|tango\ voucher\ benefit\ for\ godparents|tango\ voucher\ benefits\ for\ godparents|tango\ voucher\ benefit\ for\ godmothers|tango\ voucher\ benefits\ for\ godmothers|tango\ voucher\ benefit\ for\ godfathers|tango\ voucher\ benefits\ for\ godfathers|tango\ voucher\ benefit\ for\ boyfriends|tango\ voucher\ benefits\ for\ boyfriends|tango\ voucher\ benefit\ for\ girlfriends|tango\ voucher\ benefits\ for\ girlfriends|tango\ voucher\ benefit\ marketplace|tango\ voucher\ benefits\ marketplace|tango\ voucher\ benefit\ store|tango\ voucher\ benefits\ store|tango\ voucher\ benefit\ shop|tango\ voucher\ benefits\ shop|tango\ voucher\ benefit\ catalog|tango\ voucher\ benefits\ catalog|tango\ voucher\ benefit\ catalogue|tango\ voucher\ benefits\ catalogue|tango\ voucher\ benefit\ directory|tango\ voucher\ benefits\ directory|tango\ voucher\ benefit\ guide|tango\ voucher\ benefits\ guide|tango\ voucher\ benefit\ handbook|tango\ voucher\ benefits\ handbook|tango\ voucher\ benefit\ every\ other\ month|tango\ voucher\ benefits\ every\ other\ month|tango\ voucher\ benefit\ every\ other\ year|tango\ voucher\ benefits\ every\ other\ year|tango\ voucher\ benefit\ every\ other\ week|tango\ voucher\ benefits\ every\ other\ week|tango\ voucher\ benefit\ twice\ weekly|tango\ voucher\ benefits\ twice\ weekly|tango\ voucher\ benefit\ twice\ monthly|tango\ voucher\ benefits\ twice\ monthly|tango\ voucher\ benefit\ twice\ yearly|tango\ voucher\ benefits\ twice\ yearly|tango\ voucher\ benefit\ once\ weekly|tango\ voucher\ benefits\ once\ weekly|tango\ voucher\ benefits\.\.\.|"tango\ voucher\ benefit"|"tango\ voucher\ benefits"|'tango\ voucher\ benefit'|'tango\ voucher\ benefits'|“tango\ voucher\ benefit”|“tango\ voucher\ benefits”|‘tango\ voucher\ benefit’|‘tango\ voucher\ benefits’|\[tango\ voucher\ benefit\]|\[tango\ voucher\ benefits\]|\{tango\ voucher\ benefit\}|\{tango\ voucher\ benefits\}|«tango\ voucher\ benefit»|«tango\ voucher\ benefits»|\(tango\ voucher\ benefit|\(tango\ voucher\ benefits|\[tango\ voucher\ benefit|\[tango\ voucher\ benefits|tango​\ voucher\ benefit|tango​\ voucher\ benefits|tango\ voucher\ bene​fit|tango\ voucher\ bene​fits|tango‌\ voucher\ benefit|tango‌\ voucher\ benefits|tango\ voucher\ bene‌fit|tango\ voucher\ bene‌fits|tango‍\ voucher\ benefit|tango‍\ voucher\ benefits|tango\ voucher\ bene‍fit|tango\ voucher\ bene‍fits|tango­\ voucher\ benefit|tango­\ voucher\ benefits|tango\ voucher\ bene­fit|tango\ voucher\ bene­fits|tango⁠\ voucher\ benefit|tango⁠\ voucher\ benefits|tango\ voucher\ bene⁠fit|tango\ voucher\ bene⁠fits|tango﻿\ voucher\ benefit|tango﻿\ voucher\ benefits|tango\ voucher\ bene﻿fit|tango\ voucher\ bene﻿fits|tango\ voucher\ benefit\ \&\ perks|tango\ voucher\ benefits\ \&\ perks|tango\ voucher\ benefit\ \+\ perks|tango\ voucher\ benefits\ \+\ perks|tango\ voucher\ benefit\ \&\ benefits|tango\ voucher\ benefits\ \&\ benefits|tango\ voucher\ benefit\ \+\ benefits|tango\ voucher\ benefits\ \+\ benefits|tango\ voucher\ benefit\ \&\ extras|tango\ voucher\ benefits\ \&\ extras|tango\ voucher\ benefit\ \+\ extras|tango\ voucher\ benefits\ \+\ extras|plus\ tango\ voucher\ benefit|plus\ tango\ voucher\ benefits|plus\ tango\ voucher\ benefit\ program|plus\ tango\ voucher\ benefits\ program|also\ tango\ voucher\ benefit|also\ tango\ voucher\ benefits|also\ tango\ voucher\ benefit\ program|also\ tango\ voucher\ benefits\ program|our\ tango\ voucher\ benefit\ scheme|our\ tango\ voucher\ benefits\ scheme|our\ tango\ voucher\ benefit\ perk|our\ tango\ voucher\ benefits\ perk|your\ tango\ voucher\ benefits\ program|your\ tango\ voucher\ benefits\ plan|your\ tango\ voucher\ benefit\ package|your\ tango\ voucher\ benefits\ package|your\ tango\ voucher\ benefit\ scheme|your\ tango\ voucher\ benefits\ scheme|your\ tango\ voucher\ benefit\ perk|your\ tango\ voucher\ benefits\ perk|the\ tango\ voucher\ benefits\ program|the\ tango\ voucher\ benefits\ scheme|the\ tango\ voucher\ benefits\ perk|a\ tango\ voucher\ benefits\ scheme|a\ tango\ voucher\ benefits\ perk|free\ tango\ voucher\ benefit\ package|free\ tango\ voucher\ benefits\ package|free\ tango\ voucher\ benefit\ scheme|free\ tango\ voucher\ benefits\ scheme|free\ tango\ voucher\ benefit\ perk|free\ tango\ voucher\ benefits\ perk|staff\ tango\ voucher\ benefits\ program|staff\ tango\ voucher\ benefit\ plan|staff\ tango\ voucher\ benefits\ plan|staff\ tango\ voucher\ benefit\ package|staff\ tango\ voucher\ benefits\ package|staff\ tango\ voucher\ benefit\ scheme|staff\ tango\ voucher\ benefits\ scheme|staff\ tango\ voucher\ benefit\ perk|staff\ tango\ voucher\ benefits\ perk|employee\ tango\ voucher\ benefits\ plan|employee\ tango\ voucher\ benefit\ package|employee\ tango\ voucher\ benefits\ package|employee\ tango\ voucher\ benefit\ scheme|employee\ tango\ voucher\ benefits\ scheme|employee\ tango\ voucher\ benefit\ perk|employee\ tango\ voucher\ benefits\ perk|monthly\ tango\ voucher\ benefit\ scheme|monthly\ tango\ voucher\ benefits\ scheme|monthly\ tango\ voucher\ benefit\ perk|monthly\ tango\ voucher\ benefits\ perk|annual\ tango\ voucher\ benefits\ program|annual\ tango\ voucher\ benefits\ plan|annual\ tango\ voucher\ benefits\ package|annual\ tango\ voucher\ benefit\ scheme|annual\ tango\ voucher\ benefits\ scheme|annual\ tango\ voucher\ benefit\ perk|annual\ tango\ voucher\ benefits\ perk|generous\ tango\ voucher\ benefits\ plan|generous\ tango\ voucher\ benefits\ package|generous\ tango\ voucher\ benefit\ scheme|generous\ tango\ voucher\ benefits\ scheme|generous\ tango\ voucher\ benefit\ perk|generous\ tango\ voucher\ benefits\ perk|paid\ tango\ voucher\ benefit\ program|paid\ tango\ voucher\ benefits\ program|paid\ tango\ voucher\ benefit\ plan|paid\ tango\ voucher\ benefits\ plan|paid\ tango\ voucher\ benefit\ package|paid\ tango\ voucher\ benefits\ package|paid\ tango\ voucher\ benefit\ scheme|paid\ tango\ voucher\ benefits\ scheme|paid\ tango\ voucher\ benefit\ perk|paid\ tango\ voucher\ benefits\ perk|includes\ tango\ voucher\ benefits\ program|includes\ tango\ voucher\ benefit\ plan|includes\ tango\ voucher\ benefits\ plan|includes\ tango\ voucher\ benefit\ package|includes\ tango\ voucher\ benefits\ package|includes\ tango\ voucher\ benefit\ scheme|includes\ tango\ voucher\ benefits\ scheme|includes\ tango\ voucher\ benefit\ perk|includes\ tango\ voucher\ benefits\ perk|with\ tango\ voucher\ benefit\ program|with\ tango\ voucher\ benefits\ program|with\ tango\ voucher\ benefit\ plan|with\ tango\ voucher\ benefits\ plan|with\ tango\ voucher\ benefit\ package|with\ tango\ voucher\ benefits\ package|with\ tango\ voucher\ benefit\ scheme|with\ tango\ voucher\ benefits\ scheme|with\ tango\ voucher\ benefit\ perk|with\ tango\ voucher\ benefits\ perk|tango\ voucher\ benefit\ for\ fiances|tango\ voucher\ benefits\ for\ fiances|tango\ voucher\ benefit\ for\ fiancees|tango\ voucher\ benefits\ for\ fiancees|tango\ voucher\ benefit\ for\ roommates|tango\ voucher\ benefits\ for\ roommates|tango\ voucher\ benefit\ for\ housemates|tango\ voucher\ benefits\ for\ housemates|tango\ voucher\ benefit\ for\ neighbors|tango\ voucher\ benefits\ for\ neighbors|tango\ voucher\ benefit\ for\ neighbours|tango\ voucher\ benefits\ for\ neighbours|tango\ voucher\ benefit\ for\ guests|tango\ voucher\ benefits\ for\ guests|tango\ voucher\ benefit\ for\ visitors|tango\ voucher\ benefits\ for\ visitors|tango\ voucher\ benefit\ lounge|tango\ voucher\ benefits\ lounge|tango\ voucher\ benefit\ room|tango\ voucher\ benefits\ room|tango\ voucher\ benefit\ space|tango\ voucher\ benefits\ space|tango\ voucher\ benefit\ area|tango\ voucher\ benefits\ area|tango\ voucher\ benefit\ zone|tango\ voucher\ benefits\ zone|tango\ voucher\ benefit\ corner|tango\ voucher\ benefits\ corner|tango\ voucher\ benefit\ hub|tango\ voucher\ benefits\ hub|tango\ voucher\ benefit\ club|tango\ voucher\ benefits\ club|tango\ voucher\ benefit\ \$4000|tango\ voucher\ benefits\ \$4000|tango\ voucher\ benefit\ worth\ \$4000|tango\ voucher\ benefits\ worth\ \$4000|tango\ voucher\ benefit\ up\ to\ \$4000|tango\ voucher\ benefits\ up\ to\ \$4000|tango\ voucher\ benefit\ \$725|tango\ voucher\ benefits\ \$725|tango\ voucher\ benefit\ \$775|tango\ voucher\ benefits\ \$775|tango\ voucher\ benefit\ every\ fortnight|tango\ voucher\ benefits\ every\ fortnight|tango\ voucher\ benefit\ fortnightly|tango\ voucher\ benefits\ fortnightly|tango\ voucher\ benefit\ biweekly|tango\ voucher\ benefits\ biweekly|tango\ voucher\ benefit\ every\ two\ weeks|tango\ voucher\ benefits\ every\ two\ weeks|tango\ voucher\ benefit\ every\ two\ months|tango\ voucher\ benefits\ every\ two\ months|tango\ voucher\ benefit\~|tango\ voucher\ benefits\~|tango\ voucher\ benefit\*|tango\ voucher\ benefits\*|tango\ voucher\ benefit\ for\ landlords|tango\ voucher\ benefits\ for\ landlords|tango\ voucher\ benefit\ for\ landladies|tango\ voucher\ benefits\ for\ landladies|tango\ voucher\ benefit\ for\ tenants|tango\ voucher\ benefits\ for\ tenants|tango\ voucher\ benefit\ for\ renters|tango\ voucher\ benefits\ for\ renters|tango\ voucher\ benefit\ for\ homeowners|tango\ voucher\ benefits\ for\ homeowners|tango\ voucher\ benefit\ for\ residents|tango\ voucher\ benefits\ for\ residents|tango\ voucher\ benefit\ for\ occupants|tango\ voucher\ benefits\ for\ occupants|tango\ voucher\ benefit\ for\ dwellers|tango\ voucher\ benefits\ for\ dwellers|tango\ voucher\ benefit\ for\ lodgers|tango\ voucher\ benefits\ for\ lodgers|tango\ voucher\ benefit\ for\ boarders|tango\ voucher\ benefits\ for\ boarders|tango\ voucher\ benefit\ arena|tango\ voucher\ benefits\ arena|tango\ voucher\ benefit\ stadium|tango\ voucher\ benefits\ stadium|tango\ voucher\ benefit\ venue|tango\ voucher\ benefits\ venue|tango\ voucher\ benefit\ campus|tango\ voucher\ benefits\ campus|tango\ voucher\ benefit\ facility|tango\ voucher\ benefits\ facility|tango\ voucher\ benefit\ complex|tango\ voucher\ benefits\ complex|tango\ voucher\ benefit\ pavilion|tango\ voucher\ benefits\ pavilion|tango\ voucher\ benefit\ terrace|tango\ voucher\ benefits\ terrace|tango\ voucher\ benefit\ balcony|tango\ voucher\ benefits\ balcony|tango\ voucher\ benefit\ deck|tango\ voucher\ benefits\ deck|tango\ voucher\ benefit\ patio|tango\ voucher\ benefits\ patio|tango\ voucher\ benefit\ \$4500|tango\ voucher\ benefits\ \$4500|tango\ voucher\ benefit\ worth\ \$4500|tango\ voucher\ benefits\ worth\ \$4500|tango\ voucher\ benefit\ up\ to\ \$4500|tango\ voucher\ benefits\ up\ to\ \$4500|tango\ voucher\ benefit\ \$825|tango\ voucher\ benefits\ \$825|tango\ voucher\ benefit\ \$875|tango\ voucher\ benefits\ \$875|tango\ voucher\ benefit\ each\ quarter|tango\ voucher\ benefits\ each\ quarter|tango\ voucher\ benefit\ per\ quarter|tango\ voucher\ benefits\ per\ quarter|tango\ voucher\ benefit\ every\ semester|tango\ voucher\ benefits\ every\ semester|tango\ voucher\ benefit\ each\ semester|tango\ voucher\ benefits\ each\ semester|tango\ voucher\ benefit\ per\ semester|tango\ voucher\ benefits\ per\ semester|tango\ voucher\ benefit\ every\ trimester|tango\ voucher\ benefits\ every\ trimester|tango\ voucher\ benefit\^|tango\ voucher\ benefits\^|tango\ voucher\ benefit\#|tango\ voucher\ benefits\#|tango\ voucher\ benefit@|tango\ voucher\ benefits@|•tango\ voucher\ benefit|•tango\ voucher\ benefits|\*\ tango\ voucher\ benefit|\*\ tango\ voucher\ benefits|>\ tango\ voucher\ benefit|>\ tango\ voucher\ benefits|—\ tango\ voucher\ benefit|—\ tango\ voucher\ benefits|–\ tango\ voucher\ benefit|–\ tango\ voucher\ benefits|enjoy\ tango\ voucher\ benefit|enjoy\ tango\ voucher\ benefits|enjoy\ tango\ voucher\ benefit\ program|enjoy\ tango\ voucher\ benefits\ program|get\ tango\ voucher\ benefit|get\ tango\ voucher\ benefits|get\ tango\ voucher\ benefit\ program|get\ tango\ voucher\ benefits\ program|receive\ tango\ voucher\ benefit|receive\ tango\ voucher\ benefits|receive\ tango\ voucher\ benefit\ program|receive\ tango\ voucher\ benefits\ program|offering\ tango\ voucher\ benefit|offering\ tango\ voucher\ benefits|offering\ tango\ voucher\ benefit\ program|offering\ tango\ voucher\ benefits\ program|providing\ tango\ voucher\ benefit|providing\ tango\ voucher\ benefits|providing\ tango\ voucher\ benefit\ program|providing\ tango\ voucher\ benefits\ program|featuring\ tango\ voucher\ benefit|featuring\ tango\ voucher\ benefits|featuring\ tango\ voucher\ benefit\ program|featuring\ tango\ voucher\ benefits\ program|tango\ voucher\ benefit\ \&\ rewards|tango\ voucher\ benefits\ \&\ rewards|tango\ voucher\ benefit\ \+\ rewards|tango\ voucher\ benefits\ \+\ rewards|tango\ voucher\ benefit\ \&\ savings|tango\ voucher\ benefits\ \&\ savings|tango\ voucher\ benefit\ \+\ savings|tango\ voucher\ benefits\ \+\ savings|tango\ voucher\ benefit\ \&\ discounts|tango\ voucher\ benefits\ \&\ discounts|tango\ voucher\ benefit\ \+\ discounts|tango\ voucher\ benefits\ \+\ discounts|‹tango\ voucher\ benefit›|‹tango\ voucher\ benefits›|„tango\ voucher\ benefit“|„tango\ voucher\ benefits“|〈tango\ voucher\ benefit〉|〈tango\ voucher\ benefits〉|​tango\ voucher\ benefit|​tango\ voucher\ benefits|tango\ voucher\ benefit​|tango\ voucher\ benefits​|⁠tango\ voucher\ benefit|⁠tango\ voucher\ benefits|tango\ voucher\ benefit⁠|tango\ voucher\ benefits⁠|﻿tango\ voucher\ benefit|﻿tango\ voucher\ benefits|tango\ voucher\ benefit﻿|tango\ voucher\ benefits﻿|great\ tango\ voucher\ benefit|great\ tango\ voucher\ benefits|great\ tango\ voucher\ benefit\ program|discounted\ tango\ voucher\ benefit|discounted\ tango\ voucher\ benefits|discounted\ tango\ voucher\ benefit\ program|employer\-paid\ tango\ voucher\ benefit|employer\-paid\ tango\ voucher\ benefits|employer\-paid\ tango\ voucher\ benefit\ program|company\-paid\ tango\ voucher\ benefit|company\-paid\ tango\ voucher\ benefits|company\-paid\ tango\ voucher\ benefit\ program|exclusive\ tango\ voucher\ benefit|exclusive\ tango\ voucher\ benefits|exclusive\ tango\ voucher\ benefit\ program|premium\ tango\ voucher\ benefit|premium\ tango\ voucher\ benefits|premium\ tango\ voucher\ benefit\ program|tango\ voucher\ benefit\ after\ probation|tango\ voucher\ benefits\ after\ probation|tango\ voucher\ benefit\ for\ part\-time\ employees|tango\ voucher\ benefits\ for\ part\-time\ employees|tango\ voucher\ benefit\ for\ full\-time\ employees|tango\ voucher\ benefits\ for\ full\-time\ employees|tango\ voucher\ benefit\?\?|tango\ voucher\ benefits\?\?|tango\ voucher\ benefits!\?|tango\ voucher\ benefit\ for\ customers|tango\ voucher\ benefits\ for\ customers|tango\ voucher\ benefit\ for\ clients|tango\ voucher\ benefits\ for\ clients|tango\ voucher\ benefits\ for\ members|tango\ voucher\ benefit\ for\ subscribers|tango\ voucher\ benefits\ for\ subscribers|tango\ voucher\ benefit\ for\ patrons|tango\ voucher\ benefits\ for\ patrons|tango\ voucher\ benefit\ for\ shoppers|tango\ voucher\ benefits\ for\ shoppers|tango\ voucher\ benefit\ for\ buyers|tango\ voucher\ benefits\ for\ buyers|tango\ voucher\ benefit\ for\ users|tango\ voucher\ benefits\ for\ users|tango\ voucher\ benefit\ studio|tango\ voucher\ benefits\ studio|tango\ voucher\ benefit\ gymnasium|tango\ voucher\ benefits\ gymnasium|tango\ voucher\ benefit\ courtyard|tango\ voucher\ benefits\ courtyard|tango\ voucher\ benefit\ garden|tango\ voucher\ benefits\ garden|tango\ voucher\ benefit\ rooftop|tango\ voucher\ benefits\ rooftop|tango\ voucher\ benefit\ clubhouse|tango\ voucher\ benefits\ clubhouse|tango\ voucher\ benefit\ lodge|tango\ voucher\ benefits\ lodge|tango\ voucher\ benefit\ resort|tango\ voucher\ benefits\ resort|tango\ voucher\ benefit\ \$5000|tango\ voucher\ benefits\ \$5000|tango\ voucher\ benefit\ worth\ \$5000|tango\ voucher\ benefits\ worth\ \$5000|tango\ voucher\ benefit\ up\ to\ \$5000|tango\ voucher\ benefits\ up\ to\ \$5000|tango\ voucher\ benefit\ \$925|tango\ voucher\ benefits\ \$925|tango\ voucher\ benefit\ \$975|tango\ voucher\ benefits\ \$975|tango\ voucher\ benefit\ per\ annum|tango\ voucher\ benefits\ per\ annum|tango\ voucher\ benefit\ each\ trimester|tango\ voucher\ benefits\ each\ trimester|tango\ voucher\ benefit\ per\ trimester|tango\ voucher\ benefits\ per\ trimester|tango\ voucher\ benefit\ every\ academic\ year|tango\ voucher\ benefits\ every\ academic\ year|tango\ voucher\ benefit\ each\ academic\ year|tango\ voucher\ benefits\ each\ academic\ year|claim\ tango\ voucher\ benefit|claim\ tango\ voucher\ benefits|redeem\ tango\ voucher\ benefit|redeem\ tango\ voucher\ benefits|unlock\ tango\ voucher\ benefit|unlock\ tango\ voucher\ benefits|access\ tango\ voucher\ benefit|access\ tango\ voucher\ benefits|explore\ tango\ voucher\ benefit|explore\ tango\ voucher\ benefits|discover\ tango\ voucher\ benefit|discover\ tango\ voucher\ benefits|tango\ voucher\ benefit\ \&\ bonuses|tango\ voucher\ benefits\ \&\ bonuses|tango\ voucher\ benefit\ \+\ bonuses|tango\ voucher\ benefits\ \+\ bonuses|tango\ voucher\ benefit\ \&\ offers|tango\ voucher\ benefits\ \&\ offers|tango\ voucher\ benefit\ \+\ offers|tango\ voucher\ benefits\ \+\ offers|tango\ voucher\ benefit\ \&\ deals|tango\ voucher\ benefits\ \&\ deals|tango\ voucher\ benefit\ \+\ deals|tango\ voucher\ benefits\ \+\ deals|《tango\ voucher\ benefit》|《tango\ voucher\ benefits》|「tango\ voucher\ benefit」|「tango\ voucher\ benefits」|【tango\ voucher\ benefit】|【tango\ voucher\ benefits】|tango\ voucher\ benefit%|tango\ voucher\ benefits%|amazing\ tango\ voucher\ benefit|amazing\ tango\ voucher\ benefits|amazing\ tango\ voucher\ benefit\ program|wonderful\ tango\ voucher\ benefit|wonderful\ tango\ voucher\ benefits|wonderful\ tango\ voucher\ benefit\ program|outstanding\ tango\ voucher\ benefit|outstanding\ tango\ voucher\ benefits|outstanding\ tango\ voucher\ benefit\ program|exceptional\ tango\ voucher\ benefit|exceptional\ tango\ voucher\ benefits|exceptional\ tango\ voucher\ benefit\ program|special\ tango\ voucher\ benefit|special\ tango\ voucher\ benefits|special\ tango\ voucher\ benefit\ program|unique\ tango\ voucher\ benefit|unique\ tango\ voucher\ benefits|unique\ tango\ voucher\ benefit\ program|\$200\ tango\ voucher\ benefit|\$200\ tango\ voucher\ benefits|\$500\ tango\ voucher\ benefit|\$500\ tango\ voucher\ benefits|tango\ voucher\ benefit\ up\ to\ \$500|tango\ voucher\ benefits\ up\ to\ \$500|tango\ voucher\ benefit\ on\ fridays|tango\ voucher\ benefits\ on\ fridays|tango\ voucher\ benefit\ on\ weekends|tango\ voucher\ benefits\ on\ weekends|tango\ voucher\ benefit\ every\ friday|tango\ voucher\ benefit\ each\ friday|tango\ voucher\ benefit\ for\ athletes|tango\ voucher\ benefits\ for\ athletes|tango\ voucher\ benefit\ for\ players|tango\ voucher\ benefits\ for\ players|tango\ voucher\ benefit\ for\ coaches|tango\ voucher\ benefits\ for\ coaches|tango\ voucher\ benefit\ for\ referees|tango\ voucher\ benefits\ for\ referees|tango\ voucher\ benefit\ for\ spectators|tango\ voucher\ benefits\ for\ spectators|tango\ voucher\ benefit\ for\ fans|tango\ voucher\ benefits\ for\ fans|tango\ voucher\ benefit\ for\ supporters|tango\ voucher\ benefits\ for\ supporters|tango\ voucher\ benefit\ field|tango\ voucher\ benefits\ field|tango\ voucher\ benefit\ court|tango\ voucher\ benefits\ court|tango\ voucher\ benefit\ pitch|tango\ voucher\ benefits\ pitch|tango\ voucher\ benefit\ rink|tango\ voucher\ benefits\ rink|tango\ voucher\ benefit\ pool|tango\ voucher\ benefits\ pool|tango\ voucher\ benefit\ track|tango\ voucher\ benefits\ track|tango\ voucher\ benefit\ trail|tango\ voucher\ benefits\ trail|tango\ voucher\ benefit\ beach|tango\ voucher\ benefits\ beach|tango\ voucher\ benefit\ \$5500|tango\ voucher\ benefits\ \$5500|tango\ voucher\ benefit\ worth\ \$5500|tango\ voucher\ benefits\ worth\ \$5500|tango\ voucher\ benefit\ up\ to\ \$5500|tango\ voucher\ benefits\ up\ to\ \$5500|tango\ voucher\ benefit\ \$1025|tango\ voucher\ benefits\ \$1025|tango\ voucher\ benefit\ \$1075|tango\ voucher\ benefits\ \$1075|tango\ voucher\ benefit\ each\ season|tango\ voucher\ benefits\ each\ season|tango\ voucher\ benefit\ per\ season|tango\ voucher\ benefits\ per\ season|tango\ voucher\ benefit\ every\ term|tango\ voucher\ benefits\ every\ term|tango\ voucher\ benefit\ each\ term|tango\ voucher\ benefits\ each\ term|tango\ voucher\ benefit\ per\ term|tango\ voucher\ benefits\ per\ term|join\ tango\ voucher\ benefit|join\ tango\ voucher\ benefits|try\ tango\ voucher\ benefit|try\ tango\ voucher\ benefits|book\ tango\ voucher\ benefit|book\ tango\ voucher\ benefits|reserve\ tango\ voucher\ benefit|reserve\ tango\ voucher\ benefits|schedule\ tango\ voucher\ benefit|schedule\ tango\ voucher\ benefits|attend\ tango\ voucher\ benefit|attend\ tango\ voucher\ benefits|tango\ voucher\ benefit\ \&\ prizes|tango\ voucher\ benefits\ \&\ prizes|tango\ voucher\ benefit\ \+\ prizes|tango\ voucher\ benefits\ \+\ prizes|tango\ voucher\ benefit\ \&\ gifts|tango\ voucher\ benefits\ \&\ gifts|tango\ voucher\ benefit\ \+\ gifts|tango\ voucher\ benefits\ \+\ gifts|tango\ voucher\ benefit\ \&\ treats|tango\ voucher\ benefits\ \&\ treats|tango\ voucher\ benefit\ \+\ treats|tango\ voucher\ benefits\ \+\ treats|〔tango\ voucher\ benefit〕|〔tango\ voucher\ benefits〕|『tango\ voucher\ benefit』|『tango\ voucher\ benefits』|tango\ voucher\ benefit_|tango\ voucher\ benefits_|tango\ voucher\ benefit>|tango\ voucher\ benefits>|our\ weekly\ tango\ voucher\ benefit|our\ weekly\ tango\ voucher\ benefits|our\ monthly\ tango\ voucher\ benefit|our\ monthly\ tango\ voucher\ benefits|tango\ voucher\ benefits\ of\ \$75|weekly\ tango\ voucher\ benefits\ package|tango\ voucher\ benefit\ for\ casual\ staff|tango\ voucher\ benefits\ for\ casual\ staff|tango\ voucher\ benefit\ for\ agency\ staff|tango\ voucher\ benefits\ for\ agency\ staff|tango\ voucher\ benefit\ for\ associates|tango\ voucher\ benefits\ for\ associates|tango\ voucher\ benefit\ for\ consultants|tango\ voucher\ benefits\ for\ consultants|tango\ voucher\ benefit\ for\ bar\ staff|tango\ voucher\ benefits\ for\ bar\ staff|tango\ voucher\ benefit\ for\ leadership|tango\ voucher\ benefits\ for\ leadership|tango\ voucher\ benefit\ for\ supervisors|tango\ voucher\ benefits\ for\ supervisors|tango\ voucher\ benefit\ of\ 200\ dollars|tango\ voucher\ benefits\ of\ 200\ dollars|tango\ voucher\ benefit\ for\ employees\ only|tango\ voucher\ benefits\ for\ employees\ only|tango\ voucher\ benefit\ up\ to\ \$50|tango\ voucher\ benefits\ up\ to\ \$50|tango\ voucher\ benefit\ \$50|tango\ voucher\ benefits\ \$50|tango\ voucher\ benefit\ \-\ free|tango\ voucher\ benefits\ \-\ free|tango\ voucher\ benefit\ starting\ now|tango\ voucher\ benefits\ starting\ now|unlimited\ tango\ voucher\ benefit|unlimited\ tango\ voucher\ benefits|unlimited\ tango\ voucher\ benefit\ program|full\ tango\ voucher\ benefit|full\ tango\ voucher\ benefits|full\ tango\ voucher\ benefit\ program|comprehensive\ tango\ voucher\ benefit|comprehensive\ tango\ voucher\ benefits|comprehensive\ tango\ voucher\ benefit\ program|onsite\ tango\ voucher\ benefit|onsite\ tango\ voucher\ benefits|onsite\ tango\ voucher\ benefit\ program|on\-site\ tango\ voucher\ benefit|on\-site\ tango\ voucher\ benefits|on\-site\ tango\ voucher\ benefit\ program|tango\ voucher\ benefit\ programme|tango\ voucher\ benefits\ programme|tango\ voucher\ benefit\ programmes|tango\ voucher\ benefit\ \(annual\)|tango\ voucher\ benefits\ \(annual\)|tango\ voucher\ benefit\ covered|tango\ voucher\ benefits\ covered|tango\ voucher\ benefit\ upon\ joining|tango\ voucher\ benefits\ upon\ joining|tango\ voucher\ benefit\ on\ joining|tango\ voucher\ benefit\ when\ you\ join|tango\ voucher\ benefit\ program:|tango\ voucher\ benefit\ program\?|tango\ voucher\ benefits\ program:|\*\*tango\ voucher\ benefit\ program\*\*|\*tango\ voucher\ benefit\ program\*|tango\ voucher\ benefit\ deals|tango\ voucher\ benefit\ offers|tango\ voucher\ benefits\ deals|tango\ voucher\ benefits\ offers|tango\ voucher\ benefit\ included\?|tango\ voucher\ benefits\ included\?|tango\ voucher\ benefit\ guaranteed|tango\ voucher\ benefits\ guaranteed|tango\ voucher\ benefit\ on\ us|tango\ voucher\ benefits\ on\ us|tango\ voucher\ benefit\ too|tango\ voucher\ benefits\ too|tango\ voucher\ benefit\ in\ pay|tango\ voucher\ benefits\ in\ pay|tango\ voucher\ benefit\ \(level\ 2\)|tango\ voucher\ benefits\ \(level\ 2\)|tango\ voucher\ benefit\ level\ 2|tango\ voucher\ benefits\ level\ 2|tango\ voucher\ benefit\ \(level\ 3\)|tango\ voucher\ benefit\ level\ 3|tango\ voucher\ benefit\ \(optional\)|tango\ voucher\ benefits\ \(optional\)|tango\ voucher\ benefit\ \(voluntary\)|tango\ voucher\ benefits\ \(voluntary\)|tango\ voucher\ benefit\ \(elective\)|tango\ voucher\ benefits\ \(elective\)|tango\ voucher\ benefit\ \(extra\)|tango\ voucher\ benefits\ \(extra\)|tango\ voucher\ benefit\ \(bonus\)|tango\ voucher\ benefits\ \(bonus\)|tango\ voucher\ benefit\ \(additional\)|tango\ voucher\ benefits\ \(additional\)|tango\ voucher\ benefit\ \(available\)|tango\ voucher\ benefits\ \(available\)|tango\ voucher\ benefit\ \(offered\)|tango\ voucher\ benefits\ \(offered\)|tango\ voucher\ benefit\ \(provided\)|tango\ voucher\ benefits\ \(provided\)|tango\ voucher\ benefit\ \(complimentary\)|tango\ voucher\ benefits\ \(complimentary\)|tango\ voucher\ benefit\ \(free\ of\ charge\)|tango\ voucher\ benefits\ \(free\ of\ charge\)|tango\ voucher\ benefit\ \(at\ no\ cost\)|tango\ voucher\ benefits\ \(at\ no\ cost\)|tango\ voucher\ benefit\ \(where\ applicable\)|tango\ voucher\ benefits\ \(where\ applicable\)|tango\ voucher\ benefit\ \(subject\ to\ availability\)|tango\ voucher\ benefits\ \(subject\ to\ availability\)|tango\ voucher\ benefit\ \(terms\ apply\)|tango\ voucher\ benefits\ \(terms\ apply\)|tango\ voucher\ benefit\ optional|tango\ voucher\ benefits\ optional|optional\ tango\ voucher\ benefit|optional\ tango\ voucher\ benefits|tango\ voucher\ optional\ benefit|tango\ voucher\ optional\ benefits|tango\ voucher\ benefit\ as\ an\ extra|tango\ voucher\ benefits\ as\ an\ extra|tango\ voucher\ benefit\ as\ a\ bonus|tango\ voucher\ benefits\ as\ a\ bonus|tango\ voucher\ benefit\ where\ applicable|tango\ voucher\ benefits\ where\ applicable|tango\ voucher\ benefit\ subject\ to\ availability|tango\ voucher\ benefits\ subject\ to\ availability|tango\ voucher\ benefit\ terms\ apply|tango\ voucher\ benefits\ terms\ apply|tango\ voucher\ benefit\ at\ no\ extra\ cost|tango\ voucher\ benefits\ at\ no\ extra\ cost|tango\ voucher\ benefit\ free\ of\ charge|tango\ voucher\ benefits\ free\ of\ charge|tango\ voucher\ benefit\ at\ no\ charge|tango\ voucher\ benefits\ at\ no\ charge|tango\ voucher\ benefit\ as\ part\ of\ compensation|tango\ voucher\ benefits\ as\ part\ of\ compensation|tango\ voucher\ benefit\ available\ now|tango\ voucher\ benefits\ available\ now|tango\ voucher\ benefit\ to\ employees|tango\ voucher\ benefits\ to\ employees|tango\ voucher\ benefit\ offering|tango\ voucher\ benefits\ offering|tango\ voucher\ benefit\ as\ well|tango\ voucher\ benefits\ as\ well|tango\ voucher\ benefit\ daily|tango\ voucher\ benefits\ daily|tango\ voucher\ benefit\ at\ work|tango\ voucher\ benefits\ at\ work|tango\ voucher\ benefit\ on\ site|tango\ voucher\ benefits\ on\ site|tango\ voucher\ benefit\ program\ at\ work|tango\ voucher\ benefit\ program\ on\ site|tango\ voucher\ benefit—included|tango\ voucher\ benefits—included|tango\ voucher\ benefit\ \&\ program|tango\ voucher\ benefits\ \&\ program|tango\ voucher\ benefit\ \(no\ cost\)|tango\ voucher\ benefits\ \(no\ cost\)|tango\ voucher\ benefit\ for\ the\ season|tango\ voucher\ benefits\ for\ the\ season|tango\ voucher\ benefit\ annual|tango\ voucher\ benefits\ annual|eligible\ for\ tango\ voucher\ benefit|eligible\ for\ tango\ voucher\ benefits|tango\ voucher\ benefit\ eligible|tango\ voucher\ benefits\ eligible|free\ tango\ voucher\ benefit\ \(optional\)|free\ tango\ voucher\ benefits\ \(optional\)|tango\ voucher\ benefit\ \(perk\)|tango\ voucher\ benefits\ \(perk\)|tango\ voucher\ benefit\ \(yearly\)|tango\ voucher\ benefits\ \(yearly\)|tango\ voucher\ benefit\ \(seasonal\)|tango\ voucher\ benefits\ \(seasonal\)|tango\ voucher\ benefit\ \(unlimited\)|tango\ voucher\ benefits\ \(unlimited\)|tango\ voucher\ benefit\ \(for\ all\)|tango\ voucher\ benefits\ \(for\ all\)|tango\ voucher\ benefit\ \(season\)|tango\ voucher\ benefits\ \(season\)|tango\ voucher\ benefit\ for\ cousin|tango\ voucher\ benefits\ for\ cousin|tango\ voucher\ benefit\ for\ son|tango\ voucher\ benefits\ for\ son|tango\ voucher\ benefit\ for\ daughter|tango\ voucher\ benefits\ for\ daughter|tango\ voucher\ benefit\ for\ brother|tango\ voucher\ benefits\ for\ brother|tango\ voucher\ benefit\ for\ sister|tango\ voucher\ benefits\ for\ sister|tango\ voucher\ benefit\ for\ husband|tango\ voucher\ benefits\ for\ husband|tango\ voucher\ benefit\ for\ wife|tango\ voucher\ benefits\ for\ wife|tango\ voucher\ benefit\ for\ niece|tango\ voucher\ benefits\ for\ niece|tango\ voucher\ benefit\ for\ nephew|tango\ voucher\ benefits\ for\ nephew|tango\ voucher\ benefit\ for\ uncle|tango\ voucher\ benefits\ for\ uncle|tango\ voucher\ benefit\ for\ aunt|tango\ voucher\ benefits\ for\ aunt|tango\ voucher\ benefit\ for\ grandchild|tango\ voucher\ benefits\ for\ grandchild|tango\ voucher\ benefit\ for\ sibling|tango\ voucher\ benefits\ for\ sibling|tango\ voucher\ benefit\ for\ parent|tango\ voucher\ benefits\ for\ parent|tango\ voucher\ benefit\ for\ mother|tango\ voucher\ benefits\ for\ mother|tango\ voucher\ benefit\ for\ father|tango\ voucher\ benefits\ for\ father|tango\ voucher\ benefit\ for\ child|tango\ voucher\ benefits\ for\ child|tango\ voucher\ benefit\ for\ spouse|tango\ voucher\ benefits\ for\ spouse|tango\ voucher\ benefit\ for\ partner|tango\ voucher\ benefits\ for\ partner|tango\ voucher\ benefit\ for\ dependent|tango\ voucher\ benefits\ for\ dependent|tango\ voucher\ benefit\ for\ retiree|tango\ voucher\ benefits\ for\ retiree|tango\ voucher\ benefit\ for\ veteran|tango\ voucher\ benefits\ for\ veteran|tango\ voucher\ benefit\ for\ senior|tango\ voucher\ benefits\ for\ senior|tango\ voucher\ benefit\ for\ grandparent|tango\ voucher\ benefits\ for\ grandparent|tango\ voucher\ benefit\ for\ toddler|tango\ voucher\ benefits\ for\ toddler|tango\ voucher\ benefit\ for\ infant|tango\ voucher\ benefits\ for\ infant|tango\ voucher\ benefit\ for\ baby|tango\ voucher\ benefits\ for\ baby|tango\ voucher\ benefit\ for\ teen|tango\ voucher\ benefits\ for\ teen|tango\ voucher\ benefit\ for\ teenager|tango\ voucher\ benefits\ for\ teenager|tango\ voucher\ benefit\ for\ adult|tango\ voucher\ benefits\ for\ adult|tango\ voucher\ benefit\ for\ woman|tango\ voucher\ benefits\ for\ woman|tango\ voucher\ benefit\ for\ man|tango\ voucher\ benefits\ for\ man|tango\ voucher\ benefit\ for\ girl|tango\ voucher\ benefits\ for\ girl|tango\ voucher\ benefit\ for\ boy|tango\ voucher\ benefits\ for\ boy|tango\ voucher\ benefit\ for\ your\ family|tango\ voucher\ benefits\ for\ your\ family|tango\ voucher\ benefit\ for\ family|tango\ voucher\ benefits\ for\ family|tango\ voucher\ benefit\ for\ your\ friends|tango\ voucher\ benefits\ for\ your\ friends|tango\ voucher\ benefit\ program\ included|tango\ voucher\ benefits\ program\ included|tango\ voucher\ benefit\ package\ included|tango\ voucher\ benefits\ package\ included|tango\ voucher\ benefit\ plan\ included|tango\ voucher\ benefits\ plan\ included|tango\ voucher\ benefit\ for\ coworkers|tango\ voucher\ benefits\ for\ coworkers|tango\ voucher\ benefit\ for\ co\-workers|tango\ voucher\ benefits\ for\ co\-workers|tango\ voucher\ benefit\ for\ coworker|tango\ voucher\ benefits\ for\ coworker|tango\ voucher\ benefit\ tomorrow|tango\ voucher\ benefits\ tomorrow|tango\ voucher\ benefit\ forever|tango\ voucher\ benefits\ forever|tango\ voucher\ benefit\ plus|tango\ voucher\ benefits\ plus|tango\ voucher\ benefit\ tonight|tango\ voucher\ benefits\ tonight|tango\ voucher\ benefit\ always|tango\ voucher\ benefits\ always|tango\ voucher\ benefit\ gym|tango\ voucher\ benefits\ gym|tango\ voucher\ benefit\ \(gym\)|tango\ voucher\ benefits\ \(gym\)|tango\ voucher\ benefit\ for\ friend|tango\ voucher\ benefits\ for\ friend|tango\ voucher\ benefit\ for\ friends|tango\ voucher\ benefits\ for\ friends|tango\ voucher\ benefit\ for\ grandma|tango\ voucher\ benefits\ for\ grandma|tango\ voucher\ benefit\ for\ grandpa|tango\ voucher\ benefits\ for\ grandpa|tango\ voucher\ benefit\ for\ roommate|tango\ voucher\ benefits\ for\ roommate|tango\ voucher\ benefit\ for\ boyfriend|tango\ voucher\ benefits\ for\ boyfriend|tango\ voucher\ benefit\ for\ girlfriend|tango\ voucher\ benefits\ for\ girlfriend|tango\ voucher\ benefit\ of\ \$650|tango\ voucher\ benefits\ of\ \$650|tango\ voucher\ benefit\ worth\ \$650|tango\ voucher\ benefits\ worth\ \$650|tango\ voucher\ benefit\ up\ to\ \$650|tango\ voucher\ benefits\ up\ to\ \$650|tango\ voucher\ benefit\ \$650|tango\ voucher\ benefits\ \$650|tango\ voucher\ benefit\ of\ \$750|tango\ voucher\ benefits\ of\ \$750|tango\ voucher\ benefit\ worth\ \$750|tango\ voucher\ benefits\ worth\ \$750|tango\ voucher\ benefit\ up\ to\ \$750|tango\ voucher\ benefits\ up\ to\ \$750|tango\ voucher\ benefit\ \$750|tango\ voucher\ benefits\ \$750|tango\ voucher\ benefit\ of\ \$850|tango\ voucher\ benefits\ of\ \$850|tango\ voucher\ benefit\ worth\ \$850|tango\ voucher\ benefits\ worth\ \$850|tango\ voucher\ benefit\ up\ to\ \$850|tango\ voucher\ benefits\ up\ to\ \$850|tango\ voucher\ benefit\ \$850|tango\ voucher\ benefits\ \$850|tango\ voucher\ benefit\ \(pool\)|tango\ voucher\ benefits\ \(pool\)|tango\ voucher\ benefit\ \(court\)|tango\ voucher\ benefits\ \(court\)|tango\ voucher\ benefit\ \(field\)|tango\ voucher\ benefits\ \(field\)|tango\ voucher\ benefit\ \(track\)|tango\ voucher\ benefits\ \(track\)|tango\ voucher\ benefit\ \(rink\)|tango\ voucher\ benefits\ \(rink\)|tango\ voucher\ benefit\ \(studio\)|tango\ voucher\ benefits\ \(studio\)|tango\ voucher\ benefit"|tango\ voucher\ benefits"|tango\ voucher\ benefit'|tango\ voucher\ benefits'|tango\ voucher\ benefit\]|tango\ voucher\ benefits\]|tango\ voucher\ benefit\}|tango\ voucher\ benefits\}|tango\ voucher\ benefit”|tango\ voucher\ benefits”|tango\ voucher\ benefit’|tango\ voucher\ benefits’|tango\ voucher\ benefit»|tango\ voucher\ benefits»|employer\ tango\ voucher\ benefit|employer\ tango\ voucher\ benefits|tango\ voucher\ benefit\ paid|tango\ voucher\ benefits\ paid|tango\ voucher\ benefit\ quarterly|tango\ voucher\ benefits\ quarterly|tango\ voucher\ benefit\ 2x\ a\ month|tango\ voucher\ benefits\ 2x\ a\ month|tango\ voucher\ benefit\ 2x\ per\ month|tango\ voucher\ benefits\ 2x\ per\ month|tango\ voucher\ benefit\ 2x\ monthly|tango\ voucher\ benefits\ 2x\ monthly|\-\ tango\ voucher\ benefit|\-\ tango\ voucher\ benefits|•\ tango\ voucher\ benefit|•\ tango\ voucher\ benefits|·\ tango\ voucher\ benefit|·\ tango\ voucher\ benefits|tango\ voucher\ benefit\ —|tango\ voucher\ benefits\ —|tango\ voucher\ benefit\ •|tango\ voucher\ benefits\ •|tango\ voucher\ benefit\ \(sauna\)|tango\ voucher\ benefits\ \(sauna\)|tango\ voucher\ benefit\ \(spa\)|tango\ voucher\ benefits\ \(spa\)|tango\ voucher\ benefit\ sauna|tango\ voucher\ benefits\ sauna|tango\ voucher\ benefit\ spa|tango\ voucher\ benefits\ spa|tango\ voucher\ benefit\ for\ pets|tango\ voucher\ benefits\ for\ pets|tango\ voucher\ benefit\ for\ pet|tango\ voucher\ benefits\ for\ pet|tango\ voucher\ benefit\ plus\ perks|tango\ voucher\ benefits\ plus\ perks|tango\ voucher\ benefit\ plus\ benefits|tango\ voucher\ benefits\ plus\ benefits|tango\ voucher\ benefit\ plus\ extras|tango\ voucher\ benefits\ plus\ extras|tango\ voucher\ benefit\ plus\ rewards|tango\ voucher\ benefits\ plus\ rewards|tango\ voucher\ benefit\ plus\ bonuses|tango\ voucher\ benefits\ plus\ bonuses|tango\ voucher\ benefit\ of\ \$450|tango\ voucher\ benefits\ of\ \$450|tango\ voucher\ benefit\ worth\ \$450|tango\ voucher\ benefits\ worth\ \$450|tango\ voucher\ benefit\ up\ to\ \$450|tango\ voucher\ benefits\ up\ to\ \$450|tango\ voucher\ benefit\ \$450|tango\ voucher\ benefits\ \$450|tango\ voucher\ benefit\ of\ \$550|tango\ voucher\ benefits\ of\ \$550|tango\ voucher\ benefit\ worth\ \$550|tango\ voucher\ benefits\ worth\ \$550|tango\ voucher\ benefit\ up\ to\ \$550|tango\ voucher\ benefits\ up\ to\ \$550|tango\ voucher\ benefit\ \$550|tango\ voucher\ benefits\ \$550|tango\ voucher\ benefit\ of\ \$350|tango\ voucher\ benefits\ of\ \$350|tango\ voucher\ benefit\ worth\ \$350|tango\ voucher\ benefits\ worth\ \$350|tango\ voucher\ benefit\ up\ to\ \$350|tango\ voucher\ benefits\ up\ to\ \$350|tango\ voucher\ benefit\ \$350|tango\ voucher\ benefits\ \$350|\$350\ tango\ voucher\ benefit|\$350\ tango\ voucher\ benefits|up\ to\ \$350\ tango\ voucher\ benefit|up\ to\ \$350\ tango\ voucher\ benefits|tango\ voucher\ benefit\ of\ \$1050|tango\ voucher\ benefits\ of\ \$1050|tango\ voucher\ benefit\ worth\ \$1050|tango\ voucher\ benefits\ worth\ \$1050|tango\ voucher\ benefit\ up\ to\ \$1050|tango\ voucher\ benefits\ up\ to\ \$1050|tango\ voucher\ benefit\ \$1050|tango\ voucher\ benefits\ \$1050|\$1050\ tango\ voucher\ benefit|\$1050\ tango\ voucher\ benefits|up\ to\ \$1050\ tango\ voucher\ benefit|up\ to\ \$1050\ tango\ voucher\ benefits|tango\ voucher\ benefit\ for\ dogs|tango\ voucher\ benefits\ for\ dogs|tango\ voucher\ benefit\ for\ cats|tango\ voucher\ benefits\ for\ cats|tango\ voucher\ benefit\ for\ pet\ owners|tango\ voucher\ benefits\ for\ pet\ owners|tango\ voucher\ benefit\ \(dogs\)|tango\ voucher\ benefits\ \(dogs\)|tango\ voucher\ benefit\ \(cats\)|tango\ voucher\ benefits\ \(cats\)|tango\ voucher\ benefit\ 3x\ a\ month|tango\ voucher\ benefits\ 3x\ a\ month|tango\ voucher\ benefit\ 3x\ per\ month|tango\ voucher\ benefits\ 3x\ per\ month|tango\ voucher\ benefit\ 3x\ monthly|tango\ voucher\ benefits\ 3x\ monthly|tango\ voucher\ benefit\ twice\ per\ month|tango\ voucher\ benefits\ twice\ per\ month|tango\ voucher\ benefit\ once\ per\ month|tango\ voucher\ benefits\ once\ per\ month|tango\ voucher\ benefit\ for\ teams|tango\ voucher\ benefits\ for\ teams|tango\ voucher\ benefit\ for\ the\ teams|tango\ voucher\ benefits\ for\ the\ teams|tango\ voucher\ benefit\ payment|tango\ voucher\ benefits\ payment|tango\ voucher\ benefit\ payments|tango\ voucher\ benefits\ payments|tango\ voucher\ benefit\ contribution|tango\ voucher\ benefits\ contribution|tango\ voucher\ benefit\ contributions|tango\ voucher\ benefits\ contributions|tango\ voucher\ benefit\ program\ \$400|tango\ voucher\ benefits\ program\ \$400|tango\ voucher\ benefit\ package\ \$400|tango\ voucher\ benefits\ package\ \$400|tango\ voucher\ benefit\ plan\ \$400|tango\ voucher\ benefits\ plan\ \$400|tango\ voucher\ benefit\ program\ worth\ \$400|tango\ voucher\ benefits\ program\ worth\ \$400|tango\ voucher\ benefit\ package\ worth\ \$400|tango\ voucher\ benefits\ package\ worth\ \$400|free\ tango\ voucher\ benefit\ \$400|free\ tango\ voucher\ benefits\ \$400|tango\ voucher\ benefit\ for\ staff\?|tango\ voucher\ benefits\ for\ staff\?|tango\ voucher\ benefit\ for\ employees\?|tango\ voucher\ benefits\ for\ employees\?|tango\ voucher\ benefit\ for\ staff:|tango\ voucher\ benefits\ for\ staff:|tango\ voucher\ benefit\ for\ employees:|tango\ voucher\ benefits\ for\ employees:|tango\ voucher\ benefit\ for\ team\?|tango\ voucher\ benefits\ for\ team\?|tango\ voucher\ benefit\ for\ teams\?|tango\ voucher\ benefits\ for\ teams\?|tango\ voucher\ benefits\ for\ directors|tango\ voucher\ benefits\ on\ joining|the\ tango\ voucher\ benefits\ for\ employees|tango\ voucher\ benefits\ package\ provided|tango\ voucher\ benefits\ for\ gig\ workers|tango\ voucher\ benefits\ worth\ \$200|tango\ voucher\ benefits\ program\ on\ site|tango\ voucher\ benefit\ \$250|tango\ voucher\ benefit\ for\ ferrets|tango\ voucher\ benefits\ for\ ferrets|tango\ voucher\ benefit\ administration|tango\ voucher\ benefits\ administration|tango\ voucher\ benefit\ provided\ monthly|tango\ voucher\ benefits\ provided\ monthly|tango\ voucher\ benefits\ for\ nurses|tango\ voucher\ benefits\ for\ drivers|tango\ voucher\ benefit\ for\ all\ nurses|tango\ voucher\ benefits\ for\ all\ nurses|tango\ voucher\ benefit\ of\ \$12345|tango\ voucher\ benefits\ of\ \$12345|tango\ voucher\ benefit\ worth\ \$12345|tango\ voucher\ benefits\ worth\ \$12345|tango\ voucher\ benefit\ up\ to\ \$12345|tango\ voucher\ benefits\ up\ to\ \$12345|tango\ voucher\ benefit\ \$12345|tango\ voucher\ benefits\ \$12345|\$12345\ tango\ voucher\ benefit|\$12345\ tango\ voucher\ benefits|up\ to\ \$12345\ tango\ voucher\ benefit|up\ to\ \$12345\ tango\ voucher\ benefits|a\ tango\-voucher\-benefits|a\ tango\-voucher\-benefit\ program|a\ tango\-voucher\-benefits\ program|a\ tango\-voucher\-benefit\ plan|a\ tango\-voucher\-benefits\ plan|a\ tango\-voucher\-benefit\ package|a\ tango\-voucher\-benefits\ package|the\ tango\-voucher\-benefit\ program|the\ tango\-voucher\-benefits\ program|the\ tango\-voucher\-benefit\ plan|the\ tango\-voucher\-benefits\ plan|the\ tango\-voucher\-benefit\ package|the\ tango\-voucher\-benefits\ package|complimentary\ tango\ voucher\ benefit\ for\ volunteers|complimentary\ tango\ voucher\ benefits\ for\ volunteers|complimentary\ tango\ voucher\ benefit\ for\ dependents|complimentary\ tango\ voucher\ benefits\ for\ dependents|complimentary\ tango\ voucher\ benefit\ for\ staff|complimentary\ tango\ voucher\ benefits\ for\ staff|complimentary\ tango\ voucher\ benefit\ for\ employees|complimentary\ tango\ voucher\ benefits\ for\ employees|complimentary\ tango\-voucher\-benefit|complimentary\ tango\-voucher\-benefits|yearly\ tango\ voucher\ benefit\ for\ volunteers|yearly\ tango\ voucher\ benefits\ for\ volunteers|yearly\ tango\ voucher\ benefit\ for\ dependents|yearly\ tango\ voucher\ benefits\ for\ dependents|yearly\ tango\ voucher\ benefit\ for\ staff|yearly\ tango\ voucher\ benefits\ for\ staff|yearly\ tango\ voucher\ benefit\ for\ employees|yearly\ tango\ voucher\ benefits\ for\ employees|yearly\ tango\-voucher\-benefit|yearly\ tango\-voucher\-benefits|tango\ voucher\ benefit\ for\ all\ volunteers|tango\ voucher\ benefits\ for\ all\ volunteers|tango\ voucher\ benefit\ for\ all\ dependents|tango\ voucher\ benefits\ for\ all\ dependents|tango\ voucher\ benefit\ program\ for\ volunteers|tango\ voucher\ benefits\ program\ for\ volunteers|tango\ voucher\ benefit\ program\ for\ dependents|tango\ voucher\ benefits\ program\ for\ dependents|tango\ voucher\ benefit\ plan\ for\ volunteers|tango\ voucher\ benefits\ plan\ for\ volunteers|tango\ voucher\ benefit\ plan\ for\ dependents|tango\ voucher\ benefits\ plan\ for\ dependents|the\ tango\ voucher\-benefit|free\ tango\-voucher\-benefit|free\ tango\-voucher\-benefits|monthly\ tango\-voucher\-benefit|monthly\ tango\-voucher\-benefits|our\ tango\-voucher\-benefit|our\ tango\-voucher\-benefits|your\ tango\-voucher\-benefit|your\ tango\-voucher\-benefits|with\ tango\-voucher\-benefit|with\ tango\-voucher\-benefits|includes\ tango\-voucher\-benefit|includes\ tango\-voucher\-benefits|includes\ a\ tango\-voucher\-benefit|includes\ a\ tango\-voucher\-benefits|includes\ the\ tango\-voucher\-benefit|includes\ the\ tango\-voucher\-benefits|with\ a\ tango\-voucher\-benefit|with\ a\ tango\-voucher\-benefits|with\ the\ tango\-voucher\-benefit|with\ the\ tango\-voucher\-benefits|free\ tango\ voucher\-benefit|free\ tango\ voucher\-benefits|monthly\ tango\ voucher\-benefit|monthly\ tango\ voucher\-benefits|our\ tango\ voucher\-benefit|our\ tango\ voucher\-benefits|tango\-voucher\-benefit\ program|tango\-voucher\-benefits\ program|free\ tango\-voucher\-benefit\ program|monthly\ tango\-voucher\-benefit\ program|tango\-voucher\-benefit\ plan|tango\-voucher\-benefits\ plan|free\ tango\-voucher\-benefit\ plan|monthly\ tango\-voucher\-benefit\ plan|tango\-voucher\-benefit\ package|tango\-voucher\-benefits\ package|free\ tango\-voucher\-benefit\ package|monthly\ tango\-voucher\-benefit\ package|\(tango\-voucher\-benefit\)|\(tango\-voucher\-benefits\)|\(tango\ voucher\ benefits\)|\(tango\-voucher\ benefit\)|\(tango\-voucher\ benefits\)|tango\-voucher\-benefit\.\.\.|tango\-voucher\-benefits\.\.\.|excellent\ tango\ voucher\ benefit|excellent\ tango\ voucher\ benefits|excellent\ tango\-voucher\-benefit|excellent\ tango\-voucher\-benefits|generous\ tango\-voucher\-benefit|generous\ tango\-voucher\-benefits|a\ generous\ tango\ voucher\ benefit|a\ generous\ tango\ voucher\ benefits|a\ generous\ tango\-voucher\-benefit|a\ generous\ tango\-voucher\-benefits|the\ generous\ tango\ voucher\ benefit|the\ generous\ tango\ voucher\ benefits|the\ generous\ tango\-voucher\-benefit|the\ generous\ tango\-voucher\-benefits|great\ tango\-voucher\-benefit|great\ tango\-voucher\-benefits|fantastic\ tango\ voucher\ benefit|fantastic\ tango\ voucher\ benefits|fantastic\ tango\-voucher\-benefit|fantastic\ tango\-voucher\-benefits|amazing\ tango\-voucher\-benefit|amazing\ tango\-voucher\-benefits|superb\ tango\ voucher\ benefit|superb\ tango\ voucher\ benefits|superb\ tango\-voucher\-benefit|superb\ tango\-voucher\-benefits|outstanding\ tango\-voucher\-benefit|outstanding\ tango\-voucher\-benefits|incredible\ tango\ voucher\ benefit|incredible\ tango\ voucher\ benefits|incredible\ tango\-voucher\-benefit|incredible\ tango\-voucher\-benefits|tango\ voucher\ benefit\ provided\ to\ staff|tango\ voucher\ benefits\ provided\ to\ staff|tango\ voucher\ benefit\ provided\ to\ employees|tango\ voucher\ benefits\ provided\ to\ employees|tango\ voucher\ benefit\ provided\ to\ all\ staff|tango\ voucher\ benefits\ provided\ to\ all\ staff|tango\ voucher\ benefit\ provided\ to\ all\ employees|tango\ voucher\ benefits\ provided\ to\ all\ employees|tango\ voucher\ benefit\ on\ offer|tango\ voucher\ benefits\ on\ offer|tango\ voucher\ benefit\ after\ 30\ days|tango\ voucher\ benefits\ after\ 30\ days|tango\ voucher\ benefit\ after\ 60\ days|tango\ voucher\ benefits\ after\ 60\ days|tango\ voucher\ benefit\ after\ 90\ days|tango\ voucher\ benefits\ after\ 90\ days|tango\ voucher\ benefit\ after\ 3\ months|tango\ voucher\ benefits\ after\ 3\ months|tango\ voucher\ benefit\ after\ six\ months|tango\ voucher\ benefits\ after\ six\ months|tango\ voucher\ benefits\ worth\ \$500|tango\ voucher\ benefits\ worth\ \$100|tango\ voucher\ benefit\ valued\ at\ \$500|tango\ voucher\ benefits\ valued\ at\ \$500|tango\ voucher\ benefit\ worth\ 500|tango\ voucher\ benefits\ worth\ 500|tango\ voucher\ benefit\ worth\ 500\ dollars|tango\ voucher\ benefits\ worth\ 500\ dollars|a\ tango\ voucher\ benefit\ on\ offer|the\ tango\ voucher\ benefit\ on\ offer|tango﻿voucher﻿benefit|tango﻿voucher﻿benefits|tango\ voucher﻿benefit|tango\ voucher﻿benefits|tango﻿voucher\ benefit|plus\ a\ tango\ voucher\ benefit|plus\ a\ tango\ voucher\ benefits|plus\ a\ tango\-voucher\-benefit|plus\ a\ tango\-voucher\-benefits|also\ a\ tango\ voucher\ benefit|also\ a\ tango\ voucher\ benefits|also\ a\ tango\-voucher\-benefit|also\ a\ tango\-voucher\-benefits|plus\ the\ tango\ voucher\ benefit|plus\ the\ tango\ voucher\ benefits|plus\ the\ tango\-voucher\-benefit|plus\ the\ tango\-voucher\-benefits|also\ the\ tango\ voucher\ benefit|also\ the\ tango\ voucher\ benefits|also\ the\ tango\-voucher\-benefit|also\ the\ tango\-voucher\-benefits|plus\ tango\-voucher\-benefit|plus\ tango\-voucher\-benefits|also\ tango\-voucher\-benefit|also\ tango\-voucher\-benefits|tango\ voucher\ benefit\ worth\ up\ to\ \$500|tango\ voucher\ benefits\ worth\ up\ to\ \$500|tango\ voucher\ benefit\ worth\ up\ to\ \$100|tango\ voucher\ benefits\ worth\ up\ to\ \$100|tango\ voucher\ benefit\ worth\ up\ to\ \$250|tango\ voucher\ benefits\ worth\ up\ to\ \$250|tango\ voucher\ benefit\ worth\ up\ to\ \$1000|tango\ voucher\ benefits\ worth\ up\ to\ \$1000|tango\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|tango\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|tango\ voucher\ benefit\ on\ offer\ now|tango\ voucher\ benefits\ on\ offer\ now|tango\ voucher\ benefit\ after\ three\ months|tango\ voucher\ benefits\ after\ three\ months|tango\ voucher\ benefit\ after\ 6\ months|tango\ voucher\ benefits\ after\ 6\ months|tango\ voucher\ benefit\ after\ one\ year|tango\ voucher\ benefits\ after\ one\ year|tango\ voucher\ benefit\ after\ 1\ year|tango\ voucher\ benefits\ after\ 1\ year|tango\ voucher\ benefit\ after\ 12\ months|tango\ voucher\ benefits\ after\ 12\ months|tango\ voucher\ benefit\ from\ day\ 1|tango\ voucher\ benefits\ from\ day\ 1|tango\ voucher\ benefit\ starting\ day\ one|tango\ voucher\ benefits\ starting\ day\ one|tango\ voucher\ benefit\ after\ 90\ days\ of\ employment|tango\ voucher\ benefits\ after\ 90\ days\ of\ employment|tango\ voucher\ benefit\ provided\ to\ all\ team\ members|tango\ voucher\ benefits\ provided\ to\ all\ team\ members|tango\ voucher\ benefits\ for\ all\ team\ members|a\ tango\ voucher\ benefit\ worth\ \$500|the\ tango\ voucher\ benefit\ worth\ \$500|a\ tango\ voucher\ benefits\ on\ offer|the\ tango\ voucher\ benefits\ on\ offer|a\ tango\ voucher\ benefit\ on\ offer\ now|the\ tango\ voucher\ benefit\ on\ offer\ now|plus\ a\ tango\ voucher\ benefit\ program|also\ a\ tango\ voucher\ benefit\ program|tango\ voucher\ benefit\ program\ on\ offer|tango\ voucher\ benefits\ program\ on\ offer|tango\ voucher\ benefit\ perk\ on\ offer|tango\ voucher\ benefits\ perk\ on\ offer|tango\ voucher\ benefit\ etc|tango\ voucher\ benefits\ etc|tango\ voucher\ benefit\ etc\.|tango\ voucher\ benefits\ etc\.|tango\ voucher\ benefit\ provided!|tango\ voucher\ benefits\ provided!|tango\ voucher\ benefit\ as\ standard|tango\ voucher\ benefits\ as\ standard|tango\ voucher\ benefit\ included\ now|tango\ voucher\ benefits\ included\ now|tango\ voucher\ benefit\ included\ daily|tango\ voucher\ benefits\ included\ daily|tango\ voucher\ benefit\ included\ weekly|tango\ voucher\ benefits\ included\ weekly|tango\ voucher\ benefit\ included\ monthly|tango\ voucher\ benefits\ included\ monthly|tango\ voucher\ benefit\ included\ today|tango\ voucher\ benefits\ included\ today|tango\ voucher\ benefit\ provided\ now|tango\ voucher\ benefits\ provided\ now|tango\ voucher\ benefit\ provided\ daily|tango\ voucher\ benefits\ provided\ daily|tango\ voucher\ benefit\ provided\ today|tango\ voucher\ benefits\ provided\ today|a\ tango\ voucher\ benefit!|a\ tango\ voucher\ benefits!|the\ tango\ voucher\ benefit!|a\ tango\ voucher\ benefit\ included\ now|the\ tango\ voucher\ benefit\ included\ now|a\ tango\ voucher\ benefit\ etc|the\ tango\ voucher\ benefit\ etc|tango\-voucher\-benefit\ etc|tango\-voucher\-benefits\ etc|tango\-voucher\-benefit\ included\ now|tango\-voucher\-benefits\ included\ now|tango\ voucher\ benefit\ upon\ hire|tango\ voucher\ benefits\ upon\ hire|tango\ voucher\ benefit\ on\ hire|tango\ voucher\ benefits\ on\ hire|tango\ voucher\ benefit\ at\ hire|tango\ voucher\ benefits\ at\ hire|tango\ voucher\ benefit\ upon\ hiring|tango\ voucher\ benefits\ upon\ hiring|tango\ voucher\ benefit\ when\ hired|tango\ voucher\ benefits\ when\ hired|tango\ voucher\ benefit\ after\ hiring|tango\ voucher\ benefits\ after\ hiring|tango\ voucher\ benefit\ upon\ starting|tango\ voucher\ benefits\ upon\ starting|tango\ voucher\ benefit\ on\ starting|tango\ voucher\ benefits\ on\ starting|tango\ voucher\ benefit\ upon\ joining\ us|tango\ voucher\ benefits\ upon\ joining\ us|tango\ voucher\ benefit\ upon\ employment|tango\ voucher\ benefits\ upon\ employment|tango\ voucher\ benefit\ on\ employment|tango\ voucher\ benefits\ on\ employment|tango\ voucher\ benefit\ from\ hire|tango\ voucher\ benefits\ from\ hire|tango\ voucher\ benefit\ upon\ onboarding|tango\ voucher\ benefits\ upon\ onboarding|tango\ voucher\ benefit\ after\ onboarding|tango\ voucher\ benefits\ after\ onboarding|tango\ voucher\ benefit\ upon\ acceptance|tango\ voucher\ benefits\ upon\ acceptance|tango\ voucher\ benefit\ on\ acceptance|tango\ voucher\ benefits\ on\ acceptance|a\ tango\ voucher\ benefit\ upon\ hire|the\ tango\ voucher\ benefit\ upon\ hire|tango\-voucher\-benefit\ upon\ hire|tango\-voucher\-benefits\ upon\ hire)[.!)]?$/.test(x));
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
