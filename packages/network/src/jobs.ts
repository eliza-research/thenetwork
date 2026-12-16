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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:rackets\ voucher\ benefit|rackets\ voucher\ benefit\ program|rackets\ voucher\ provided\ benefit|rackets\ voucher\ allowance\ benefit|rackets\ voucher\ stipend\ benefit|rackets\ voucher\ coverage\ benefit|rackets\ voucher\ perk\ benefit\ program|rackets\ voucher\ access\ benefit\ program|rackets\ voucher\ benefit\ provided|employee\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\ program\ provided|rackets\ voucher\ benefits|rackets\ voucher\ benefit\ included|rackets\ voucher\ benefit\ package|includes\ rackets\ voucher\ benefit|free\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\-program|rackets\-voucher\ benefit\-program|rackets\ voucher\ benefit\ plan|rackets\ voucher\ benefit\ offered|rackets\ voucher\ benefits\ program|rackets\ voucher\-benefit|rackets\-voucher\ benefit|rackets\-voucher\-benefit|rackets\ voucher\-benefit\ program|rackets\ voucher\ benefits\ package|employee\ rackets\ voucher\ benefits|rackets\ voucher\ benefits\ included|rackets\-voucher\ benefits|rackets\ voucher\ benefits\ plan|rackets\ voucher\ benefits\ offered|includes\ rackets\ voucher\ benefits|free\ rackets\ voucher\ benefits|a\ rackets\ voucher\ benefit|the\ rackets\ voucher\ benefit|\(rackets\ voucher\ benefit\)|rackets\ voucher\ benefit\?|rackets\ voucher\ benefit:|rackets–voucher\ benefit|a\ rackets\ voucher\ benefits|the\ rackets\ voucher\ benefits|free\ rackets\ voucher\ benefits\ program|includes\ rackets\ voucher\ benefit\ program|free\ rackets\ voucher\ benefit\ program|rackets\ voucher\ benefit\ available|rackets\ voucher\ benefits\ available|our\ rackets\ voucher\ benefit|with\ rackets\ voucher\ benefit|rackets\ voucher–benefit|rackets\ voucher\ benefit\ for\ employees|rackets\ voucher\ benefits\ for\ employees|rackets\ voucher\ benefit\ for\ staff|rackets\ voucher\ benefits\ for\ staff|rackets\ voucher\ benefit\ for\ all\ staff|rackets\ voucher\ benefits\ for\ all\ staff|rackets—voucher\ benefit|rackets\ voucher—benefit|rackets—voucher\ benefits|rackets\ voucher—benefits|rackets–voucher\ benefits|rackets\ voucher–benefits|rackets\ voucher\-benefits|rackets\-voucher\-benefits|rackets\ voucher\-benefits\ program|rackets\-voucher\ benefits\ program|rackets\ voucher\ benefit\ for\ all\ employees|rackets\ voucher\ benefits\ for\ all\ employees|rackets\-voucher\ benefit\ program|rackets\-voucher\ benefit\ plan|rackets\-voucher\ benefits\ plan|rackets\ voucher\ benefit\ programs|rackets\ voucher\ benefits\ programs|rackets\ voucher\ benefits\-program|rackets–voucher\ benefit\ program|rackets—voucher\ benefit\ program|a\ rackets\ voucher\ benefit\ program|the\ rackets\ voucher\ benefit\ program|a\ rackets\ voucher\ benefits\ program|rackets–voucher–benefit|rackets–voucher–benefits|rackets—voucher—benefit|rackets\ voucher\ benefit\ for\ team|rackets\ voucher\ benefits\ for\ team|rackets\ voucher\ benefit\ for\ the\ team|rackets\ voucher\ benefits\ for\ the\ team|including\ rackets\ voucher\ benefit|including\ rackets\ voucher\ benefits|includes\ a\ rackets\ voucher\ benefit|includes\ the\ rackets\ voucher\ benefit|including\ a\ rackets\ voucher\ benefit|including\ the\ rackets\ voucher\ benefit|your\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\ packages|rackets\ voucher\ benefit\ plans|rackets\ voucher\ benefits\ packages|rackets\ voucher\ benefits\ plans|rackets\ voucher\ benefit\ for\ everyone|rackets\ voucher\ benefits\ for\ everyone|rackets\ voucher\ benefit\ for\ members|rackets\ voucher\ benefit\ for\ workers|rackets—voucher—benefits|rackets\ voucher\ benefit\ for\ team\ members|rackets\ voucher\ benefit\ for\ colleagues|rackets\ voucher\ benefits\ for\ colleagues|rackets\ voucher\ benefit\ for\ teammates|rackets\ voucher\ benefits\ for\ teammates|rackets\ voucher\ benefits\ for\ workers|rackets\ voucher\ benefit\ for\ all\ workers|rackets\ voucher\ benefit\ for\ personnel|rackets\ voucher\ benefits\ for\ personnel|rackets\ voucher\ benefits\ for\ all\ workers|rackets\ voucher\ benefits\ for\ all\ members|rackets\ voucher\ benefit\ for\ all\ members|rackets\ voucher\ benefit\ program\ for\ employees|rackets\ voucher\ benefits\ program\ for\ employees|rackets\ voucher\ benefit\ plan\ for\ staff|rackets\ voucher\ benefits\ plan\ for\ staff|rackets\ voucher\ benefit\ program\ for\ staff|rackets\ voucher\ benefit\ plan\ for\ employees|rackets\ voucher\ benefits\ program\ for\ staff|rackets\ voucher\ benefits\ plan\ for\ employees|rackets\ voucher\ benefit\ for\ our\ staff|rackets\ voucher\ benefits\ for\ our\ staff|rackets\ voucher\ benefit\ for\ our\ team|rackets\ voucher\ benefits\ for\ our\ team|rackets\ voucher\ benefit\ for\ our\ employees|employee\ rackets\ voucher\ benefit\ program|employee\ rackets\ voucher\ benefits\ program|employee\ rackets\ voucher\ benefit\ plan|employees\ rackets\ voucher\ benefit\ program|staff\ rackets\ voucher\ benefit\ program|monthly\ rackets\ voucher\ benefit|monthly\ rackets\ voucher\ benefits|monthly\ rackets\ voucher\ benefit\ program|monthly\ rackets\ voucher\ benefits\ program|monthly\ rackets\ voucher\ benefit\ plan|monthly\ rackets\ voucher\ benefits\ plan|free\ rackets\ voucher\ benefit\ plan|free\ rackets\ voucher\ benefits\ plan|rackets\ voucher\ benefit\ plan\ provided|rackets\ voucher\ benefits\ plan\ provided|rackets\ voucher\ benefit\ package\ provided|our\ rackets\ voucher\ benefits|rackets\-voucher\ benefit\ for\ staff|rackets\-voucher\ benefits\ for\ staff|rackets\-voucher\ benefit\ for\ employees|rackets\-voucher\ benefit\ for\ team|rackets\-voucher\ benefit\ for\ all\ employees|rackets\-voucher\ benefit\ for\ all\ staff|rackets\ voucher\ benefit\ for\ contractors|rackets\ voucher\ benefits\ for\ contractors|rackets\ voucher\ benefit\ scheme|rackets\ voucher\ benefits\ scheme|a\ rackets\-voucher\-benefit|a\ rackets\-voucher\ benefit|a\ rackets\ voucher\-benefit|the\ rackets\-voucher\-benefit|the\ rackets\-voucher\ benefits|the\ rackets\ voucher\-benefits|the\ rackets\-voucher\-benefits|rackets\-voucher\ benefits\ programs|rackets\-voucher\-benefits\ programs|rackets\ voucher\-benefits\ programs|annual\ rackets\ voucher\ benefit|annual\ rackets\ voucher\ benefits|annual\ rackets\ voucher\ benefit\ program|annual\ rackets\ voucher\ benefit\ plan|rackets\ voucher\ benefit\ for\ interns|rackets\ voucher\ benefits\ for\ interns|rackets\ voucher\ benefit\ program\ for\ interns|generous\ rackets\ voucher\ benefit|generous\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ for\ you|rackets\ voucher\ benefits\ for\ you|with\ a\ rackets\ voucher\ benefit|with\ a\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ program\ for\ team|rackets\ voucher\ benefits\ program\ for\ team|rackets\ voucher\ benefit\ plan\ for\ team|rackets\ voucher\ benefits\ plan\ for\ team|rackets\ voucher\ benefit\ program\ for\ the\ team|rackets\ voucher\ benefit\ plan\ for\ the\ team|rackets\ voucher\ benefit\ program\ for\ our\ team|rackets\ voucher\ benefit\ plan\ for\ our\ team|rackets\ voucher\ benefit\ package\ for\ team|rackets\ voucher\ benefits\ package\ for\ team|rackets\ voucher\ benefit\ programs\ for\ team|rackets\ voucher\ benefit\ plans\ for\ team|rackets\ voucher\ benefit\ for\ new\ hires|rackets\ voucher\ benefits\ for\ new\ hires|rackets\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ rackets\ voucher\ benefit|quarterly\ rackets\ voucher\ benefits|quarterly\ rackets\ voucher\ benefit\ program|quarterly\ rackets\ voucher\ benefit\ plan|rackets\ vouchers\ benefit|rackets\ vouchers\ benefits|rackets\ voucher\ benefit\ monthly|rackets\ voucher\ benefits\ monthly|wellness\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\.\.\.|rackets\ voucher\ benefit\ program\ for\ all\ employees|rackets\ voucher\ benefit\ plan\ for\ all\ staff|rackets\ voucher\ benefit\ package\ for\ employees|rackets\ voucher\ benefit\ program\ for\ contractors|rackets\ voucher\ benefit\ scheme\ for\ employees|rackets\ voucher\ benefit\ for\ all\ team\ members|rackets\ voucher\ benefit\ available\ for\ employees|rackets\ voucher\ benefit\ included\ for\ staff|rackets\ voucher\ benefit\ stipend|rackets\ voucher\ benefit\ of\ \$100|rackets\ voucher\ benefits\ program\ for\ all\ employees|rackets\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ rackets\ voucher\ benefit|free\ monthly\ rackets\ voucher\ benefits|monthly\ free\ rackets\ voucher\ benefit|free\ weekly\ rackets\ voucher\ benefit|free\ annual\ rackets\ voucher\ benefit|free\ quarterly\ rackets\ voucher\ benefit|weekly\ rackets\ voucher\ benefit|weekly\ rackets\ voucher\ benefits|daily\ rackets\ voucher\ benefit|daily\ rackets\ voucher\ benefits|generous\ rackets\ voucher\ benefit\ program|generous\ rackets\ voucher\ benefits\ program|generous\ rackets\ voucher\ benefit\ plan|generous\ rackets\ voucher\ benefit\ package|monthly\ rackets\ voucher\ benefit\ package|monthly\ rackets\ voucher\ benefits\ package|annual\ rackets\ voucher\ benefit\ package|quarterly\ rackets\ voucher\ benefit\ package|weekly\ rackets\ voucher\ benefit\ package|monthly\ rackets\ voucher\ stipend\ benefit|rackets\ voucher\ benefit\ entitlement|rackets\ voucher\ benefits\ entitlement|rackets\ voucher\ benefit\ offer|rackets\ voucher\ benefits\ offer|rackets\ voucher\ benefit\ perk|rackets\ voucher\ benefits\ perk|rackets\ voucher\ benefit\ available\ for\ staff|rackets\ voucher\ benefit\ \(included\)|rackets\ voucher\ benefits\ \(included\)|free\ rackets\ voucher\ benefit\ for\ staff|free\ rackets\ voucher\ benefits\ for\ staff|free\ rackets\ voucher\ benefit\ for\ employees|free\ rackets\ voucher\ benefits\ for\ employees|free\ rackets\ voucher\ benefit\ for\ team|free\ rackets\ voucher\ benefit\ for\ all\ staff|free\ rackets\ voucher\ benefit\ for\ our\ staff|free\ rackets\ voucher\ benefit\ for\ our\ team|our\ rackets\ voucher\ benefit\ program|our\ rackets\ voucher\ benefits\ program|our\ rackets\ voucher\ benefit\ plan|our\ rackets\ voucher\ benefits\ plan|our\ rackets\ voucher\ benefit\ package|our\ rackets\ voucher\ benefits\ package|your\ rackets\ voucher\ benefit\ program|your\ rackets\ voucher\ benefit\ plan|rackets\ voucher\ benefit\ for\ remote\ staff|rackets\ voucher\ benefits\ for\ remote\ staff|rackets\ voucher\ benefit\ for\ remote\ employees|rackets\ voucher\ benefits\ for\ remote\ employees|rackets\ voucher\ benefit\ for\ remote\ team|rackets\ voucher\ benefit\ for\ remote\ workers|rackets\ voucher\ benefit\ for\ remote\ team\ members|remote\ rackets\ voucher\ benefit|remote\ rackets\ voucher\ benefits|remote\ rackets\ voucher\ benefit\ program|rackets\ voucher\ benefit\ for\ hybrid\ staff|rackets\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\ for\ on\-site\ staff|staff\ rackets\ voucher\ benefit|staff\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ schemes|rackets\ voucher\ benefits\ schemes|rackets\ voucher\ benefit\ of\ \$50|rackets\ voucher\ benefits\ of\ \$50|rackets\ voucher\ benefit\ of\ \$25|rackets\ voucher\ benefit\ of\ \$200|monthly\ free\ rackets\ voucher\ benefits|free\ monthly\ rackets\ voucher\ benefit\ program|with\ rackets\ voucher\ benefits|with\ the\ rackets\ voucher\ benefit|with\ the\ rackets\ voucher\ benefits|our\ rackets\ voucher\ benefit\ for\ staff|our\ rackets\ voucher\ benefits\ for\ staff|our\ rackets\ voucher\ benefit\ for\ employees|our\ rackets\ voucher\ benefit\ for\ team|your\ rackets\ voucher\ benefit\ for\ staff|rackets\ voucher\ benefits\ provided|rackets\ voucher\ benefit\ provided\ for\ staff|weekly\ rackets\ voucher\ benefit\ program|weekly\ rackets\ voucher\ benefits\ program|weekly\ rackets\ voucher\ benefit\ plan|daily\ rackets\ voucher\ benefit\ program|rackets\ voucher\ benefit\ for\ part\-timers|rackets\ voucher\ benefits\ for\ part\-timers|rackets\ voucher\ benefit\ for\ part\-time\ staff|rackets\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ rackets\ voucher\ benefit|complimentary\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ for\ vendors|rackets\ voucher\ benefits\ for\ vendors|rackets\ voucher\ benefit\ onsite|rackets\ voucher\ benefits\ onsite|rackets\ voucher\ benefit\ on\-site|rackets\ voucher\ benefit\ for\ seasonal\ staff|rackets\ voucher\ benefits\ for\ seasonal\ staff|rackets\ voucher\ benefit\ for\ temporary\ staff|rackets\ voucher\ benefits\ for\ temporary\ staff|rackets\ voucher\ benefit\ for\ contract\ staff|rackets\ voucher\ benefits\ for\ contract\ staff|rackets\ voucher\ benefits\ for\ on\-site\ staff|rackets\ voucher\ benefits\ for\ on\-site\ employees|rackets\ voucher\ benefits\ for\ hybrid\ staff|rackets\ voucher\ benefits\ for\ hybrid\ employees|rackets\ voucher\ benefit\ for\ hybrid\ team|rackets\ voucher\ benefits\ for\ hybrid\ team|rackets\ voucher\ benefits\ for\ remote\ workers|rackets\ voucher\ benefit\ for\ on\-site\ team|rackets\ voucher\ benefits\ for\ on\-site\ team|rackets\ voucher\ benefit\ for\ on\-site\ workers|rackets\ voucher\ benefits\ for\ on\-site\ workers|rackets\ voucher\ benefit\ included\ for\ everyone|rackets\ voucher\ benefits\ included\ for\ everyone|rackets\ voucher\ benefit\ \(free\)|rackets\ voucher\ benefits\ \(free\)|rackets\ voucher\ benefit\ for\ seasonal\ employees|rackets\ voucher\ benefit\ for\ temporary\ employees|seasonal\ rackets\ voucher\ benefit|temporary\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\ for\ seasonal\ workers|rackets\ voucher\ benefits\ for\ seasonal\ workers|rackets\ voucher\ benefit\ for\ contract\ workers|rackets\ voucher\ benefits\ for\ contract\ workers|rackets\ voucher\ benefit\ for\ hybrid\ workers|rackets\ voucher\ benefits\ for\ hybrid\ workers|rackets\ voucher\ benefit\ options|rackets\ voucher\ benefits\ options|rackets\ voucher\ benefit\ option|rackets\ voucher\ benefit\ for\ volunteers|rackets\ voucher\ benefits\ for\ volunteers|rackets\ voucher\ benefits\?|rackets\ voucher\ benefits:|rackets\ voucher\ benefits\.|rackets\ voucher\ benefits!|rackets\ voucher\ benefits\)|rackets\ voucher\ benefit\ included\ for\ all|employees\ rackets\ voucher\ benefit|employees\ rackets\ voucher\ benefits|a\ rackets\ voucher\ benefit\ for\ employees|a\ rackets\ voucher\ benefit\ for\ staff|the\ rackets\ voucher\ benefit\ for\ employees|the\ rackets\ voucher\ benefit\ for\ staff|rackets\ voucher\ benefit\ for\ the\ whole\ team|rackets\ voucher\ benefits\ for\ the\ whole\ team|rackets\ voucher\ benefit\ for\ everybody|rackets\ voucher\ benefits\ for\ everybody|paid\ rackets\ voucher\ benefit|paid\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ reimbursement|rackets\ voucher\ benefits\ reimbursement|rackets\ voucher\ benefit\ for\ new\ staff|rackets\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ rackets\ voucher\ benefit|includes\ generous\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\ for\ new\ employees|rackets\ voucher\ benefits\ for\ new\ employees|rackets\ voucher\ benefit\ for\ all|rackets\ voucher\ benefits\ for\ all|rackets\ voucher\ benefit\ for\ the\ staff|rackets\ voucher\ benefits\ for\ the\ staff|rackets\ voucher\ benefit\ for\ the\ employees|rackets\ voucher\ benefits\ for\ the\ employees|rackets\ voucher\ benefit\ for\ people|rackets\ voucher\ benefits\ for\ people|rackets\ voucher\ benefit\ for\ the\ office|rackets\ voucher\ benefits\ for\ the\ office|offers\ rackets\ voucher\ benefit|offers\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ at\ no\ cost|rackets\ voucher\ benefits\ at\ no\ cost|rackets\ voucher\ benefit\ annually|rackets\ voucher\ benefits\ annually|rackets\ voucher\ benefit\ yearly|rackets\ voucher\ benefits\ yearly|rackets\ voucher\ benefit\ for\ staff\ members|rackets\ voucher\ benefits\ for\ staff\ members|rackets\ voucher\ benefit\ of\ \$75|rackets\ voucher\ benefit\ of\ \$150|rackets\ voucher\ benefit\ of\ \$1000|yearly\ rackets\ voucher\ benefit|yearly\ rackets\ voucher\ benefits|we\ offer\ a\ rackets\ voucher\ benefit|we\ offer\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\ applies|rackets\ voucher\ benefits\ apply|rackets\ voucher\ benefit\ eligibility|rackets\ voucher\ benefits\ eligibility|rackets\ voucher\ benefit\ for\ freelancers|rackets\ voucher\ benefits\ for\ freelancers|rackets\ voucher\ benefit\ for\ gig\ workers|rackets\ voucher\ benefit\ for\ shift\ workers|rackets\ voucher\ benefit\ for\ night\ staff|rackets\ voucher\ benefit\ for\ weekend\ staff|rackets\ voucher\ benefit\ for\ hourly\ staff|rackets\ voucher\ benefit\ for\ managers|rackets\ voucher\ benefit\ for\ directors|rackets\ voucher\ benefit\ for\ drivers|rackets\ voucher\ benefit\ for\ nurses|rackets\ voucher\ benefit\ for\ trainees|rackets\ voucher\ benefit\ for\ part\-time\ workers|rackets\ voucher\ benefits\ for\ part\-time\ workers|rackets\ voucher\ benefit\ for\ full\-time\ workers|rackets\ voucher\ benefits\ for\ full\-time\ workers|rackets\ voucher\ benefit\ for\ our\ contractors|rackets\ voucher\ benefits\ for\ our\ contractors|rackets\ voucher\ benefit\ of\ \$250|rackets\ voucher\ benefit\ of\ \$300|rackets\ voucher\ benefit\ worth\ \$100|rackets\ voucher\ benefit\ worth\ \$500|rackets\ voucher\ benefit\ up\ to\ \$100|rackets\ voucher\ benefits\ up\ to\ \$100|rackets\ voucher\ benefit\ \(monthly\)|rackets\ voucher\ benefits\ \(monthly\)|rackets\ voucher\ benefit\ \(remote\)|rackets\ voucher\ benefit\ \(for\ employees\)|rackets\ voucher\ benefit\ subsidy|rackets\ voucher\ benefit\ discount|rackets\ voucher\ benefit\ voucher|subsidized\ rackets\ voucher\ benefit|subsidized\ rackets\ voucher\ benefits|company\ rackets\ voucher\ benefit|company\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ –\ program|rackets\ voucher\ benefit\ –\ included|rackets\ voucher\ benefit!!|rackets\ voucher\ benefits!!|rackets\ voucher\ benefit!\?|rackets\ voucher\ benefit\ for\ students|rackets\ voucher\ benefits\ for\ students|rackets\ voucher\ benefit\ for\ learners|rackets\ voucher\ benefits\ for\ learners|rackets\ voucher\ benefit\ for\ pupils|rackets\ voucher\ benefit\ for\ teachers|rackets\ voucher\ benefit\ for\ parents|rackets\ voucher\ benefit\ for\ graduates|rackets\ voucher\ benefit\ for\ alumni|rackets\ voucher\ benefit\ for\ a\ student|student\ rackets\ voucher\ benefit|student\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ credit|rackets\ voucher\ benefits\ credit|rackets\ voucher\ benefit\ credits|rackets\ voucher\ benefit\ worth\ \$250|rackets\ voucher\ benefits\ worth\ \$250|rackets\ voucher\ benefit\ worth\ \$50|rackets\ voucher\ benefit\ worth\ \$200|rackets\ voucher\ benefit\ worth\ \$75|rackets\ voucher\ benefit\ worth\ \$150|rackets\ voucher\ benefit\ of\ \$500|rackets\ voucher\ benefits\ of\ \$500|rackets\ voucher\ benefit\ up\ to\ \$250|rackets\ voucher\ benefits\ up\ to\ \$250|rackets\ voucher\ benefit\ allowance|rackets\ voucher\ benefits\ allowance|rackets\ voucher\ benefit\ cashback|rackets\ voucher\ benefit\ rebate|rackets\ voucher\ benefit\ refund|rackets\ voucher\ benefit\-programs|rackets\ voucher\ benefits\-programs|rackets\ voucher\ benefit\-plans|rackets\ voucher\ benefit\-packages|rackets\ voucher\ benefit–program|rackets\ voucher\ benefit–programs|rackets\ voucher\ benefit–plan|rackets\ voucher\ benefit–plans|rackets\ voucher\ benefit–package|rackets\ voucher\ benefit–packages|rackets\ voucher\ benefits–program|rackets\ voucher\ benefits–programs|rackets\ voucher\ benefit—program|rackets\ voucher\ benefit—programs|rackets\ voucher\ benefit—plan|rackets\ voucher\ benefit—package|rackets\ voucher\ benefit\ \(staff\)|rackets\ voucher\ benefits\ \(staff\)|rackets\ voucher\ benefit\ \(employees\)|rackets\ voucher\ benefit\ \(team\)|rackets\ voucher\ benefit\ \(all\ staff\)|rackets\ voucher\ benefit\ \(everyone\)|rackets\ voucher\ benefit\ \(for\ staff\)|no\ rackets\ voucher\ benefit|no\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ policy|rackets\ voucher\ benefits\ policy|rackets\ voucher\ benefit\ policies|rackets\ voucher\ benefits–plan|rackets\ voucher\ benefits–plans|rackets\ voucher\ benefits–package|rackets\ voucher\ benefits–packages|rackets\ voucher\ benefits—program|rackets\ voucher\ benefits—programs|rackets\ voucher\ benefits—plan|rackets\ voucher\ benefits—plans|rackets\ voucher\ benefits—package|rackets\ voucher\ benefits—packages|rackets\ voucher\ benefit—plans|rackets\ voucher\ benefit—packages|rackets\ voucher\ benefit\-perk|rackets\ voucher\ benefit\-perks|rackets\ voucher\ benefits\-perk|rackets\ voucher\ benefit\-scheme|rackets\ voucher\ benefit\-schemes|rackets\ voucher\ benefit\-option|rackets\ voucher\ benefit\-options|rackets\ voucher\ benefit\-policy|rackets\ voucher\ benefit\-policies|rackets\ voucher\ benefit\-entitlement|rackets\ voucher\ benefit\-reimbursement|rackets\ voucher\ benefit\-stipend|rackets\ voucher\ benefit\-allowance|a\ rackets\ voucher\ benefit\ plan|a\ rackets\ voucher\ benefit\ plans|a\ rackets\ voucher\ benefit\ package|a\ rackets\ voucher\ benefit\ packages|a\ rackets\ voucher\ benefits\ plan|a\ rackets\ voucher\ benefits\ package|a\ rackets\ voucher\ benefit\ perk|a\ rackets\ voucher\ benefit\ scheme|a\ rackets\ voucher\ benefit\ policy|the\ rackets\ voucher\ benefit\ plan|the\ rackets\ voucher\ benefit\ package|the\ rackets\ voucher\ benefits\ plan|the\ rackets\ voucher\ benefits\ package|the\ rackets\ voucher\ benefit\ perk|the\ rackets\ voucher\ benefit\ scheme|rackets\ voucher\ benefit\ today|rackets\ voucher\ benefits\ today|rackets\ voucher\ benefit\ now|rackets\ voucher\ benefits\ now|rackets\ voucher\ benefit\ plan\ today|rackets\ voucher\ benefit\ program\ today|rackets\ voucher\ benefit\ of\ \$400|rackets\ voucher\ benefits\ of\ \$400|rackets\ voucher\ benefit\ worth\ \$400|rackets\ voucher\ benefits\ worth\ \$400|rackets\ voucher\ benefit\ up\ to\ \$400|rackets\ voucher\ benefits\ up\ to\ \$400|rackets\ voucher\ benefit\ of\ \$600|rackets\ voucher\ benefits\ of\ \$600|rackets\ voucher\ benefit\ worth\ \$600|rackets\ voucher\ benefits\ worth\ \$600|rackets\ voucher\ benefit\ up\ to\ \$600|rackets\ voucher\ benefits\ up\ to\ \$600|rackets\ voucher\ benefit\ of\ \$800|rackets\ voucher\ benefits\ of\ \$800|rackets\ voucher\ benefit\ worth\ \$800|rackets\ voucher\ benefits\ worth\ \$800|rackets\ voucher\ benefit\ up\ to\ \$800|rackets\ voucher\ benefits\ up\ to\ \$800|rackets\ voucher\ benefit\ for\ dads|rackets\ voucher\ benefits\ for\ dads|rackets\ voucher\ benefit\ for\ fathers|rackets\ voucher\ benefits\ for\ fathers|rackets\ voucher\ benefits\ for\ parents|rackets\ voucher\ benefit\ for\ crew|rackets\ voucher\ benefits\ for\ crew|rackets\ voucher\ benefit\ for\ aides|rackets\ voucher\ benefits\ for\ aides|rackets\ voucher\ benefit\ for\ temps|rackets\ voucher\ benefits\ for\ temps|rackets\ voucher\ benefit\ for\ helpers|rackets\ voucher\ benefits\ for\ helpers|rackets\ voucher\ benefit\ for\ apprentices|rackets\ voucher\ benefits\ for\ apprentices|rackets\ voucher\ benefit\ for\ applicants|rackets\ voucher\ benefits\ for\ applicants|rackets\ voucher\ benefit\ for\ candidates|rackets\ voucher\ benefits\ for\ candidates|rackets\ voucher\ benefit\ for\ executives|rackets\ voucher\ benefits\ for\ executives|rackets\ voucher\ benefit\ bonus|rackets\ voucher\ benefits\ bonus|rackets\ voucher\ benefit\ grant|rackets\ voucher\ benefits\ grant|rackets\ voucher\ benefit\ points|rackets\ voucher\ benefits\ points|rackets\ voucher\ benefit\ reward|rackets\ voucher\ benefits\ reward|rackets\ voucher\ benefit\ coverage|rackets\ voucher\ benefits\ coverage|rackets\ voucher\ benefit\ fund|rackets\ voucher\ benefits\ fund|rackets\ voucher\ benefit\ support|rackets\ voucher\ benefits\ support|additional\ rackets\ voucher\ benefit|additional\ rackets\ voucher\ benefits|extra\ rackets\ voucher\ benefit|extra\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ \$400|rackets\ voucher\ benefits\ \$400|rackets\ voucher\ benefit\ \$600|rackets\ voucher\ benefits\ \$600|rackets\ voucher\ benefit\ \$800|rackets\ voucher\ benefits\ \$800|rackets\ voucher\ benefit\ \$900|rackets\ voucher\ benefits\ \$900|rackets\ voucher\ benefit\ of\ \$900|rackets\ voucher\ benefits\ of\ \$900|rackets\ voucher\ benefit\ worth\ \$900|rackets\ voucher\ benefits\ worth\ \$900|rackets\ voucher\ benefit\ up\ to\ \$900|rackets\ voucher\ benefits\ up\ to\ \$900|rackets\ voucher\ benefit\ for\ moms|rackets\ voucher\ benefits\ for\ moms|rackets\ voucher\ benefit\ for\ mothers|rackets\ voucher\ benefits\ for\ mothers|rackets\ voucher\ benefit\ for\ kids|rackets\ voucher\ benefits\ for\ kids|rackets\ voucher\ benefit\ for\ children|rackets\ voucher\ benefits\ for\ children|rackets\ voucher\ benefit\ for\ seniors|rackets\ voucher\ benefits\ for\ seniors|rackets\ voucher\ benefit\ for\ retirees|rackets\ voucher\ benefits\ for\ retirees|rackets\ voucher\ benefit\ for\ veterans|rackets\ voucher\ benefits\ for\ veterans|rackets\ voucher\ benefit\ for\ spouses|rackets\ voucher\ benefits\ for\ spouses|rackets\ voucher\ benefit\ for\ partners|rackets\ voucher\ benefits\ for\ partners|rackets\ voucher\ benefit\ for\ families|rackets\ voucher\ benefits\ for\ families|rackets\ voucher\ benefit\ for\ dependents|rackets\ voucher\ benefits\ for\ dependents|rackets\ voucher\ benefit\ card|rackets\ voucher\ benefits\ card|rackets\ voucher\ benefit\ pass|rackets\ voucher\ benefits\ pass|rackets\ voucher\ benefit\ access|rackets\ voucher\ benefits\ access|rackets\ voucher\ benefit\ entry|rackets\ voucher\ benefits\ entry|rackets\ voucher\ benefit\ \$1000|rackets\ voucher\ benefits\ \$1000|rackets\ voucher\ benefit\ worth\ \$1000|rackets\ voucher\ benefits\ worth\ \$1000|rackets\ voucher\ benefit\ up\ to\ \$1000|rackets\ voucher\ benefits\ up\ to\ \$1000|rackets\ voucher\ benefit\ \$125|rackets\ voucher\ benefits\ \$125|rackets\ voucher\ benefit\ \$175|rackets\ voucher\ benefits\ \$175|rackets\ voucher\ benefit\ for\ grandparents|rackets\ voucher\ benefits\ for\ grandparents|rackets\ voucher\ benefit\ for\ toddlers|rackets\ voucher\ benefits\ for\ toddlers|rackets\ voucher\ benefit\ for\ infants|rackets\ voucher\ benefits\ for\ infants|rackets\ voucher\ benefit\ for\ babies|rackets\ voucher\ benefits\ for\ babies|rackets\ voucher\ benefit\ for\ teens|rackets\ voucher\ benefits\ for\ teens|rackets\ voucher\ benefit\ for\ teenagers|rackets\ voucher\ benefits\ for\ teenagers|rackets\ voucher\ benefit\ for\ adults|rackets\ voucher\ benefits\ for\ adults|rackets\ voucher\ benefit\ for\ women|rackets\ voucher\ benefits\ for\ women|rackets\ voucher\ benefit\ for\ men|rackets\ voucher\ benefits\ for\ men|rackets\ voucher\ benefit\ for\ girls|rackets\ voucher\ benefits\ for\ girls|rackets\ voucher\ benefit\ for\ boys|rackets\ voucher\ benefits\ for\ boys|rackets\ voucher\ benefit\ ticket|rackets\ voucher\ benefits\ ticket|rackets\ voucher\ benefits\ voucher|rackets\ voucher\ benefit\ membership|rackets\ voucher\ benefits\ membership|rackets\ voucher\ benefit\ subscription|rackets\ voucher\ benefits\ subscription|rackets\ voucher\ benefit\ \$1500|rackets\ voucher\ benefits\ \$1500|rackets\ voucher\ benefit\ worth\ \$1500|rackets\ voucher\ benefits\ worth\ \$1500|rackets\ voucher\ benefit\ up\ to\ \$1500|rackets\ voucher\ benefits\ up\ to\ \$1500|rackets\ voucher\ benefit\ \$225|rackets\ voucher\ benefits\ \$225|rackets\ voucher\ benefit\ \$275|rackets\ voucher\ benefits\ \$275|rackets\ voucher\ benefit\ is\ included|rackets\ voucher\ benefits\ are\ included|rackets\ voucher\ benefit\ is\ provided|rackets\ voucher\ benefits\ are\ provided|rackets\ voucher\ benefit\ \-\ included|rackets\ voucher\ benefits\ \-\ included|rackets\ voucher\ benefit\ \-\ provided|rackets\ voucher\ benefits\ \-\ provided|a\ monthly\ rackets\ voucher\ benefit|a\ monthly\ rackets\ voucher\ benefits|the\ monthly\ rackets\ voucher\ benefit|rackets\ voucher\ benefit\ per\ month|rackets\ voucher\ benefits\ per\ month|rackets\ voucher\ benefit\ per\ year|rackets\ voucher\ benefits\ per\ year|rackets\ voucher\ benefit\ \(worth\ \$100\)|rackets\ voucher\ benefits\ \(worth\ \$100\)|rackets\ voucher\ benefit\ \&\ more|rackets\ voucher\ benefits\ \&\ more|rackets\ voucher\ benefit\ from\ day\ one|rackets\ voucher\ benefits\ from\ day\ one|rackets\ voucher\ benefit\ for\ every\ employee|rackets\ voucher\ benefits\ for\ every\ employee|rackets\ voucher\ benefit\ for\ each\ employee|rackets\ voucher\ benefits\ for\ each\ employee|rackets\ voucher\ benefit\ for\ every\ worker|rackets\ voucher\ benefits\ for\ every\ worker|rackets\ voucher\ benefit\ for\ each\ worker|rackets\ voucher\ benefits\ for\ each\ worker|rackets\ voucher\ benefit\ for\ employee|rackets\ voucher\ benefits\ for\ employee|rackets\ voucher\ benefit\ for\ worker|rackets\ voucher\ benefits\ for\ worker|rackets\ voucher\ benefit\ for\ all\ the\ staff|rackets\ voucher\ benefits\ for\ all\ the\ staff|rackets\ voucher\ benefit\ for\ all\ the\ employees|rackets\ voucher\ benefits\ for\ all\ the\ employees|rackets\ voucher\ benefit\ perks|rackets\ voucher\ benefits\ perks|rackets\ voucher\ benefit\ weekly|rackets\ voucher\ benefits\ weekly|rackets\ voucher\ benefit\ \$700|rackets\ voucher\ benefits\ \$700|rackets\ voucher\ benefit\ \$500|rackets\ voucher\ benefits\ \$500|rackets\ voucher\ benefit\ worth\ \$950|rackets\ voucher\ benefits\ worth\ \$950|rackets\ voucher\ benefit\ worth\ \$700|rackets\ voucher\ benefits\ worth\ \$700|rackets\ voucher\ benefit\ up\ to\ \$700|rackets\ voucher\ benefits\ up\ to\ \$700|rackets\ voucher\ benefit\ for\ sons|rackets\ voucher\ benefits\ for\ sons|rackets\ voucher\ benefit\ for\ daughters|rackets\ voucher\ benefits\ for\ daughters|rackets\ voucher\ benefit\ for\ siblings|rackets\ voucher\ benefits\ for\ siblings|rackets\ voucher\ benefit\ for\ brothers|rackets\ voucher\ benefits\ for\ brothers|rackets\ voucher\ benefit\ for\ sisters|rackets\ voucher\ benefits\ for\ sisters|rackets\ voucher\ benefit\ for\ husbands|rackets\ voucher\ benefits\ for\ husbands|rackets\ voucher\ benefit\ for\ wives|rackets\ voucher\ benefits\ for\ wives|rackets\ voucher\ benefit\ for\ grandchildren|rackets\ voucher\ benefits\ for\ grandchildren|rackets\ voucher\ benefit\ for\ nieces|rackets\ voucher\ benefits\ for\ nieces|rackets\ voucher\ benefit\ for\ nephews|rackets\ voucher\ benefits\ for\ nephews|rackets\ voucher\ benefit\ for\ uncles|rackets\ voucher\ benefits\ for\ uncles|rackets\ voucher\ benefit\ for\ aunts|rackets\ voucher\ benefits\ for\ aunts|rackets\ voucher\ benefit\ for\ cousins|rackets\ voucher\ benefits\ for\ cousins|rackets\ voucher\ benefit\ wallet|rackets\ voucher\ benefits\ wallet|rackets\ voucher\ benefit\ gift|rackets\ voucher\ benefits\ gift|rackets\ voucher\ benefit\ coupon|rackets\ voucher\ benefits\ coupon|rackets\ voucher\ benefit\ deal|rackets\ voucher\ benefits\ deal|rackets\ voucher\ benefit\ credit\ card|rackets\ voucher\ benefits\ credit\ card|rackets\ voucher\ benefit\ gift\ card|rackets\ voucher\ benefits\ gift\ card|rackets\ voucher\ benefit\ \$2000|rackets\ voucher\ benefits\ \$2000|rackets\ voucher\ benefit\ worth\ \$2000|rackets\ voucher\ benefits\ worth\ \$2000|rackets\ voucher\ benefit\ up\ to\ \$2000|rackets\ voucher\ benefits\ up\ to\ \$2000|rackets\ voucher\ benefit\ \$325|rackets\ voucher\ benefits\ \$325|rackets\ voucher\ benefit\ \$375|rackets\ voucher\ benefits\ \$375|rackets\ voucher\ benefit…|rackets\ voucher\ benefits…|rackets\ voucher\ benefit\ …|rackets\ voucher\ benefits\ …|rackets\ voucher\ benefit\-|rackets\ voucher\ benefits\-|rackets\ voucher\ benefit\ \-|rackets\ voucher\ benefits\ \-|rackets\ voucher\ benefit–|rackets\ voucher\ benefits–|rackets\ voucher\ benefit—|rackets\ voucher\ benefits—|rackets\ voucher\ benefit\ wallet\ for\ employees|rackets\ voucher\ benefits\ wallet\ for\ employees|rackets\ voucher\ benefit\ wallet\ for\ staff|rackets\ voucher\ benefits\ wallet\ for\ staff|rackets\ voucher\ benefit\ for\ in\-laws|rackets\ voucher\ benefits\ for\ in\-laws|rackets\ voucher\ benefit\ for\ stepchildren|rackets\ voucher\ benefits\ for\ stepchildren|rackets\ voucher\ benefit\ for\ stepkids|rackets\ voucher\ benefits\ for\ stepkids|rackets\ voucher\ benefit\ for\ foster\ children|rackets\ voucher\ benefits\ for\ foster\ children|rackets\ voucher\ benefit\ for\ adopted\ children|rackets\ voucher\ benefits\ for\ adopted\ children|rackets\ voucher\ benefit\ for\ godchildren|rackets\ voucher\ benefits\ for\ godchildren|rackets\ voucher\ benefit\ for\ grandsons|rackets\ voucher\ benefits\ for\ grandsons|rackets\ voucher\ benefit\ for\ granddaughters|rackets\ voucher\ benefits\ for\ granddaughters|rackets\ voucher\ benefit\ for\ great\-grandchildren|rackets\ voucher\ benefits\ for\ great\-grandchildren|rackets\ voucher\ benefit\ for\ parents\-in\-law|rackets\ voucher\ benefits\ for\ parents\-in\-law|rackets\ voucher\ benefit\ for\ mothers\-in\-law|rackets\ voucher\ benefits\ for\ mothers\-in\-law|rackets\ voucher\ benefit\ for\ fathers\-in\-law|rackets\ voucher\ benefits\ for\ fathers\-in\-law|rackets\ voucher\ benefit\ for\ sisters\-in\-law|rackets\ voucher\ benefits\ for\ sisters\-in\-law|rackets\ voucher\ benefit\ for\ brothers\-in\-law|rackets\ voucher\ benefits\ for\ brothers\-in\-law|rackets\ voucher\ benefit\ check|rackets\ voucher\ benefits\ check|rackets\ voucher\ benefit\ payout|rackets\ voucher\ benefits\ payout|rackets\ voucher\ benefit\ app|rackets\ voucher\ benefits\ app|rackets\ voucher\ benefit\ portal|rackets\ voucher\ benefits\ portal|rackets\ voucher\ benefit\ account|rackets\ voucher\ benefits\ account|rackets\ voucher\ benefit\ balance|rackets\ voucher\ benefits\ balance|rackets\ voucher\ benefit\ \$2500|rackets\ voucher\ benefits\ \$2500|rackets\ voucher\ benefit\ worth\ \$2500|rackets\ voucher\ benefits\ worth\ \$2500|rackets\ voucher\ benefit\ up\ to\ \$2500|rackets\ voucher\ benefits\ up\ to\ \$2500|rackets\ voucher\ benefit\ \$100|rackets\ voucher\ benefits\ \$100|rackets\ voucher\ benefit\ \$425|rackets\ voucher\ benefits\ \$425|rackets\ voucher\ benefit\ \$475|rackets\ voucher\ benefits\ \$475|rackets\ voucher\ benefit\ each\ month|rackets\ voucher\ benefits\ each\ month|rackets\ voucher\ benefit\ every\ month|rackets\ voucher\ benefits\ every\ month|rackets\ voucher\ benefit\ each\ year|rackets\ voucher\ benefits\ each\ year|rackets\ voucher\ benefit\ every\ year|rackets\ voucher\ benefits\ every\ year|rackets\ voucher\ benefit\ each\ week|rackets\ voucher\ benefits\ each\ week|rackets\ voucher\ benefit\ every\ week|rackets\ voucher\ benefits\ every\ week|rackets\ voucher\ benefit\ each\ day|rackets\ voucher\ benefits\ each\ day|rackets\ voucher\ benefit\ every\ day|rackets\ voucher\ benefits\ every\ day|rackets\ voucher\ benefit\ per\ week|rackets\ voucher\ benefits\ per\ week|rackets\ voucher\ benefit\ per\ day|rackets\ voucher\ benefits\ per\ day|rackets\ voucher\ benefit;|rackets\ voucher\ benefits;|rackets\ voucher\ benefit,|rackets\ voucher\ benefits,|rackets\ voucher\ benefit\ check\ for\ employees|rackets\ voucher\ benefits\ check\ for\ employees|rackets\ voucher\ benefit\ account\ for\ staff|rackets\ voucher\ benefits\ account\ for\ staff|free\ rackets\ voucher\ benefits\ for\ all\ staff|free\ rackets\ voucher\ benefit\ for\ all\ employees|free\ rackets\ voucher\ benefits\ for\ all\ employees|free\ rackets\ voucher\ benefits\ for\ team|free\ rackets\ voucher\ benefit\ for\ volunteers|free\ rackets\ voucher\ benefits\ for\ volunteers|free\ rackets\ voucher\ benefit\ for\ workers|free\ rackets\ voucher\ benefits\ for\ workers|free\ rackets\ voucher\ benefit\ for\ everyone|free\ rackets\ voucher\ benefits\ for\ everyone|free\ rackets\ voucher\ benefit\ for\ team\ members|free\ rackets\ voucher\ benefits\ for\ team\ members|free\ rackets\ voucher\ benefit\ for\ colleagues|free\ rackets\ voucher\ benefits\ for\ colleagues|includes\ rackets\ voucher\ benefit\ for\ staff|includes\ rackets\ voucher\ benefits\ for\ staff|includes\ rackets\ voucher\ benefit\ for\ employees|includes\ rackets\ voucher\ benefits\ for\ employees|includes\ rackets\ voucher\ benefit\ for\ all\ staff|includes\ rackets\ voucher\ benefits\ for\ all\ staff|includes\ rackets\ voucher\ benefit\ for\ all\ employees|includes\ rackets\ voucher\ benefits\ for\ all\ employees|includes\ rackets\ voucher\ benefit\ for\ team|includes\ rackets\ voucher\ benefits\ for\ team|includes\ rackets\ voucher\ benefit\ for\ volunteers|includes\ rackets\ voucher\ benefits\ for\ volunteers|includes\ rackets\ voucher\ benefit\ for\ workers|includes\ rackets\ voucher\ benefits\ for\ workers|includes\ rackets\ voucher\ benefit\ for\ everyone|includes\ rackets\ voucher\ benefits\ for\ everyone|includes\ rackets\ voucher\ benefit\ for\ team\ members|includes\ rackets\ voucher\ benefits\ for\ team\ members|includes\ rackets\ voucher\ benefit\ for\ colleagues|includes\ rackets\ voucher\ benefits\ for\ colleagues|with\ rackets\ voucher\ benefit\ for\ staff|with\ rackets\ voucher\ benefits\ for\ staff|with\ rackets\ voucher\ benefit\ for\ employees|with\ rackets\ voucher\ benefits\ for\ employees|with\ rackets\ voucher\ benefit\ for\ all\ staff|with\ rackets\ voucher\ benefits\ for\ all\ staff|with\ rackets\ voucher\ benefit\ for\ all\ employees|with\ rackets\ voucher\ benefits\ for\ all\ employees|with\ rackets\ voucher\ benefit\ for\ team|with\ rackets\ voucher\ benefits\ for\ team|with\ rackets\ voucher\ benefit\ for\ volunteers|with\ rackets\ voucher\ benefits\ for\ volunteers|with\ rackets\ voucher\ benefit\ for\ workers|with\ rackets\ voucher\ benefits\ for\ workers|with\ rackets\ voucher\ benefit\ for\ everyone|with\ rackets\ voucher\ benefits\ for\ everyone|with\ rackets\ voucher\ benefit\ for\ team\ members|with\ rackets\ voucher\ benefits\ for\ team\ members|with\ rackets\ voucher\ benefit\ for\ colleagues|with\ rackets\ voucher\ benefits\ for\ colleagues|our\ rackets\ voucher\ benefits\ for\ employees|our\ rackets\ voucher\ benefit\ for\ all\ staff|our\ rackets\ voucher\ benefits\ for\ all\ staff|our\ rackets\ voucher\ benefit\ for\ all\ employees|our\ rackets\ voucher\ benefits\ for\ all\ employees|our\ rackets\ voucher\ benefits\ for\ team|our\ rackets\ voucher\ benefit\ for\ volunteers|our\ rackets\ voucher\ benefits\ for\ volunteers|our\ rackets\ voucher\ benefit\ for\ workers|our\ rackets\ voucher\ benefits\ for\ workers|our\ rackets\ voucher\ benefit\ for\ everyone|our\ rackets\ voucher\ benefits\ for\ everyone|our\ rackets\ voucher\ benefit\ for\ team\ members|our\ rackets\ voucher\ benefits\ for\ team\ members|our\ rackets\ voucher\ benefit\ for\ colleagues|our\ rackets\ voucher\ benefits\ for\ colleagues|your\ rackets\ voucher\ benefits\ for\ staff|your\ rackets\ voucher\ benefit\ for\ employees|your\ rackets\ voucher\ benefits\ for\ employees|your\ rackets\ voucher\ benefit\ for\ all\ staff|your\ rackets\ voucher\ benefits\ for\ all\ staff|your\ rackets\ voucher\ benefit\ for\ all\ employees|your\ rackets\ voucher\ benefits\ for\ all\ employees|your\ rackets\ voucher\ benefit\ for\ team|your\ rackets\ voucher\ benefits\ for\ team|your\ rackets\ voucher\ benefit\ for\ volunteers|your\ rackets\ voucher\ benefits\ for\ volunteers|your\ rackets\ voucher\ benefit\ for\ workers|your\ rackets\ voucher\ benefits\ for\ workers|your\ rackets\ voucher\ benefit\ for\ everyone|your\ rackets\ voucher\ benefits\ for\ everyone|your\ rackets\ voucher\ benefit\ for\ team\ members|your\ rackets\ voucher\ benefits\ for\ team\ members|your\ rackets\ voucher\ benefit\ for\ colleagues|your\ rackets\ voucher\ benefits\ for\ colleagues|rackets\ voucher\ benefit\ for\ widows|rackets\ voucher\ benefits\ for\ widows|rackets\ voucher\ benefit\ for\ widowers|rackets\ voucher\ benefits\ for\ widowers|rackets\ voucher\ benefit\ for\ orphans|rackets\ voucher\ benefits\ for\ orphans|rackets\ voucher\ benefit\ for\ foster\ parents|rackets\ voucher\ benefits\ for\ foster\ parents|rackets\ voucher\ benefit\ for\ single\ parents|rackets\ voucher\ benefits\ for\ single\ parents|rackets\ voucher\ benefit\ for\ new\ parents|rackets\ voucher\ benefits\ for\ new\ parents|rackets\ voucher\ benefit\ for\ expecting\ mothers|rackets\ voucher\ benefits\ for\ expecting\ mothers|rackets\ voucher\ benefit\ for\ pregnant\ women|rackets\ voucher\ benefits\ for\ pregnant\ women|rackets\ voucher\ benefit\ helpline|rackets\ voucher\ benefits\ helpline|rackets\ voucher\ benefit\ hotline|rackets\ voucher\ benefits\ hotline|rackets\ voucher\ benefit\ center|rackets\ voucher\ benefits\ center|rackets\ voucher\ benefit\ centre|rackets\ voucher\ benefits\ centre|rackets\ voucher\ benefit\ office|rackets\ voucher\ benefits\ office|rackets\ voucher\ benefit\ desk|rackets\ voucher\ benefits\ desk|rackets\ voucher\ benefit\ line|rackets\ voucher\ benefits\ line|rackets\ voucher\ benefit\ \$3000|rackets\ voucher\ benefits\ \$3000|rackets\ voucher\ benefit\ worth\ \$3000|rackets\ voucher\ benefits\ worth\ \$3000|rackets\ voucher\ benefit\ up\ to\ \$3000|rackets\ voucher\ benefits\ up\ to\ \$3000|rackets\ voucher\ benefit\ \$525|rackets\ voucher\ benefits\ \$525|rackets\ voucher\ benefit\ \$575|rackets\ voucher\ benefits\ \$575|rackets\ voucher\ benefit\ twice\ a\ month|rackets\ voucher\ benefits\ twice\ a\ month|rackets\ voucher\ benefit\ twice\ a\ year|rackets\ voucher\ benefits\ twice\ a\ year|rackets\ voucher\ benefit\ once\ a\ month|rackets\ voucher\ benefits\ once\ a\ month|rackets\ voucher\ benefit\ once\ a\ year|rackets\ voucher\ benefits\ once\ a\ year|rackets\ voucher\ benefit\.\.|rackets\ voucher\ benefits\.\.|free\ rackets\-voucher\ benefit|free\ rackets\-voucher\ benefits|includes\ rackets\-voucher\ benefit|includes\ rackets\-voucher\ benefits|with\ rackets\-voucher\ benefit|with\ rackets\-voucher\ benefits|our\ rackets\-voucher\ benefit|our\ rackets\-voucher\ benefits|your\ rackets\-voucher\ benefit|your\ rackets\-voucher\ benefits|a\ rackets\-voucher\ benefits|the\ rackets\-voucher\ benefit|monthly\ rackets\-voucher\ benefit|monthly\ rackets\-voucher\ benefits|annual\ rackets\-voucher\ benefit|annual\ rackets\-voucher\ benefits|generous\ rackets\-voucher\ benefit|generous\ rackets\-voucher\ benefits|paid\ rackets\-voucher\ benefit|paid\ rackets\-voucher\ benefits|rackets\-voucher\ benefits\ for\ employees|rackets\-voucher\ benefits\ for\ all\ staff|rackets\-voucher\ benefits\ for\ all\ employees|rackets\-voucher\ benefits\ for\ team|rackets\-voucher\ benefit\ for\ volunteers|rackets\-voucher\ benefits\ for\ volunteers|rackets\-voucher\ benefit\ for\ workers|rackets\-voucher\ benefits\ for\ workers|rackets\-voucher\ benefit\ for\ everyone|rackets\-voucher\ benefits\ for\ everyone|rackets\-voucher\ benefit\ for\ team\ members|rackets\-voucher\ benefits\ for\ team\ members|rackets\-voucher\ benefit\ for\ colleagues|rackets\-voucher\ benefits\ for\ colleagues|rackets\-voucher\ benefit\ for\ contractors|rackets\-voucher\ benefits\ for\ contractors|rackets\-voucher\ benefit\ for\ interns|rackets\-voucher\ benefits\ for\ interns|rackets\-voucher\ benefit\ package|rackets\-voucher\ benefits\ package|rackets\-voucher\ benefit\ scheme|rackets\-voucher\ benefits\ scheme|rackets\-voucher\ benefit\ policy|rackets\-voucher\ benefits\ policy|rackets\-voucher\ benefit\ perk|rackets\-voucher\ benefits\ perk|rackets\-voucher\ benefit\ options|rackets\-voucher\ benefits\ options|rackets\ voucher\ benefit\ \$3500|rackets\ voucher\ benefits\ \$3500|rackets\ voucher\ benefit\ worth\ \$3500|rackets\ voucher\ benefits\ worth\ \$3500|rackets\ voucher\ benefit\ up\ to\ \$3500|rackets\ voucher\ benefits\ up\ to\ \$3500|rackets\ voucher\ benefit\ \$625|rackets\ voucher\ benefits\ \$625|rackets\ voucher\ benefit\ \$675|rackets\ voucher\ benefits\ \$675|rackets\ voucher\ benefit\ for\ stepparents|rackets\ voucher\ benefits\ for\ stepparents|rackets\ voucher\ benefit\ for\ stepmothers|rackets\ voucher\ benefits\ for\ stepmothers|rackets\ voucher\ benefit\ for\ stepfathers|rackets\ voucher\ benefits\ for\ stepfathers|rackets\ voucher\ benefit\ for\ godparents|rackets\ voucher\ benefits\ for\ godparents|rackets\ voucher\ benefit\ for\ godmothers|rackets\ voucher\ benefits\ for\ godmothers|rackets\ voucher\ benefit\ for\ godfathers|rackets\ voucher\ benefits\ for\ godfathers|rackets\ voucher\ benefit\ for\ boyfriends|rackets\ voucher\ benefits\ for\ boyfriends|rackets\ voucher\ benefit\ for\ girlfriends|rackets\ voucher\ benefits\ for\ girlfriends|rackets\ voucher\ benefit\ marketplace|rackets\ voucher\ benefits\ marketplace|rackets\ voucher\ benefit\ store|rackets\ voucher\ benefits\ store|rackets\ voucher\ benefit\ shop|rackets\ voucher\ benefits\ shop|rackets\ voucher\ benefit\ catalog|rackets\ voucher\ benefits\ catalog|rackets\ voucher\ benefit\ catalogue|rackets\ voucher\ benefits\ catalogue|rackets\ voucher\ benefit\ directory|rackets\ voucher\ benefits\ directory|rackets\ voucher\ benefit\ guide|rackets\ voucher\ benefits\ guide|rackets\ voucher\ benefit\ handbook|rackets\ voucher\ benefits\ handbook|rackets\ voucher\ benefit\ every\ other\ month|rackets\ voucher\ benefits\ every\ other\ month|rackets\ voucher\ benefit\ every\ other\ year|rackets\ voucher\ benefits\ every\ other\ year|rackets\ voucher\ benefit\ every\ other\ week|rackets\ voucher\ benefits\ every\ other\ week|rackets\ voucher\ benefit\ twice\ weekly|rackets\ voucher\ benefits\ twice\ weekly|rackets\ voucher\ benefit\ twice\ monthly|rackets\ voucher\ benefits\ twice\ monthly|rackets\ voucher\ benefit\ twice\ yearly|rackets\ voucher\ benefits\ twice\ yearly|rackets\ voucher\ benefit\ once\ weekly|rackets\ voucher\ benefits\ once\ weekly|rackets\ voucher\ benefits\.\.\.|"rackets\ voucher\ benefit"|"rackets\ voucher\ benefits"|'rackets\ voucher\ benefit'|'rackets\ voucher\ benefits'|“rackets\ voucher\ benefit”|“rackets\ voucher\ benefits”|‘rackets\ voucher\ benefit’|‘rackets\ voucher\ benefits’|\[rackets\ voucher\ benefit\]|\[rackets\ voucher\ benefits\]|\{rackets\ voucher\ benefit\}|\{rackets\ voucher\ benefits\}|«rackets\ voucher\ benefit»|«rackets\ voucher\ benefits»|\(rackets\ voucher\ benefit|\(rackets\ voucher\ benefits|\[rackets\ voucher\ benefit|\[rackets\ voucher\ benefits|rackets​\ voucher\ benefit|rackets​\ voucher\ benefits|rackets\ voucher\ bene​fit|rackets\ voucher\ bene​fits|rackets‌\ voucher\ benefit|rackets‌\ voucher\ benefits|rackets\ voucher\ bene‌fit|rackets\ voucher\ bene‌fits|rackets‍\ voucher\ benefit|rackets‍\ voucher\ benefits|rackets\ voucher\ bene‍fit|rackets\ voucher\ bene‍fits|rackets­\ voucher\ benefit|rackets­\ voucher\ benefits|rackets\ voucher\ bene­fit|rackets\ voucher\ bene­fits|rackets⁠\ voucher\ benefit|rackets⁠\ voucher\ benefits|rackets\ voucher\ bene⁠fit|rackets\ voucher\ bene⁠fits|rackets﻿\ voucher\ benefit|rackets﻿\ voucher\ benefits|rackets\ voucher\ bene﻿fit|rackets\ voucher\ bene﻿fits|rackets\ voucher\ benefit\ \&\ perks|rackets\ voucher\ benefits\ \&\ perks|rackets\ voucher\ benefit\ \+\ perks|rackets\ voucher\ benefits\ \+\ perks|rackets\ voucher\ benefit\ \&\ benefits|rackets\ voucher\ benefits\ \&\ benefits|rackets\ voucher\ benefit\ \+\ benefits|rackets\ voucher\ benefits\ \+\ benefits|rackets\ voucher\ benefit\ \&\ extras|rackets\ voucher\ benefits\ \&\ extras|rackets\ voucher\ benefit\ \+\ extras|rackets\ voucher\ benefits\ \+\ extras|plus\ rackets\ voucher\ benefit|plus\ rackets\ voucher\ benefits|plus\ rackets\ voucher\ benefit\ program|plus\ rackets\ voucher\ benefits\ program|also\ rackets\ voucher\ benefit|also\ rackets\ voucher\ benefits|also\ rackets\ voucher\ benefit\ program|also\ rackets\ voucher\ benefits\ program|our\ rackets\ voucher\ benefit\ scheme|our\ rackets\ voucher\ benefits\ scheme|our\ rackets\ voucher\ benefit\ perk|our\ rackets\ voucher\ benefits\ perk|your\ rackets\ voucher\ benefits\ program|your\ rackets\ voucher\ benefits\ plan|your\ rackets\ voucher\ benefit\ package|your\ rackets\ voucher\ benefits\ package|your\ rackets\ voucher\ benefit\ scheme|your\ rackets\ voucher\ benefits\ scheme|your\ rackets\ voucher\ benefit\ perk|your\ rackets\ voucher\ benefits\ perk|the\ rackets\ voucher\ benefits\ program|the\ rackets\ voucher\ benefits\ scheme|the\ rackets\ voucher\ benefits\ perk|a\ rackets\ voucher\ benefits\ scheme|a\ rackets\ voucher\ benefits\ perk|free\ rackets\ voucher\ benefit\ package|free\ rackets\ voucher\ benefits\ package|free\ rackets\ voucher\ benefit\ scheme|free\ rackets\ voucher\ benefits\ scheme|free\ rackets\ voucher\ benefit\ perk|free\ rackets\ voucher\ benefits\ perk|staff\ rackets\ voucher\ benefits\ program|staff\ rackets\ voucher\ benefit\ plan|staff\ rackets\ voucher\ benefits\ plan|staff\ rackets\ voucher\ benefit\ package|staff\ rackets\ voucher\ benefits\ package|staff\ rackets\ voucher\ benefit\ scheme|staff\ rackets\ voucher\ benefits\ scheme|staff\ rackets\ voucher\ benefit\ perk|staff\ rackets\ voucher\ benefits\ perk|employee\ rackets\ voucher\ benefits\ plan|employee\ rackets\ voucher\ benefit\ package|employee\ rackets\ voucher\ benefits\ package|employee\ rackets\ voucher\ benefit\ scheme|employee\ rackets\ voucher\ benefits\ scheme|employee\ rackets\ voucher\ benefit\ perk|employee\ rackets\ voucher\ benefits\ perk|monthly\ rackets\ voucher\ benefit\ scheme|monthly\ rackets\ voucher\ benefits\ scheme|monthly\ rackets\ voucher\ benefit\ perk|monthly\ rackets\ voucher\ benefits\ perk|annual\ rackets\ voucher\ benefits\ program|annual\ rackets\ voucher\ benefits\ plan|annual\ rackets\ voucher\ benefits\ package|annual\ rackets\ voucher\ benefit\ scheme|annual\ rackets\ voucher\ benefits\ scheme|annual\ rackets\ voucher\ benefit\ perk|annual\ rackets\ voucher\ benefits\ perk|generous\ rackets\ voucher\ benefits\ plan|generous\ rackets\ voucher\ benefits\ package|generous\ rackets\ voucher\ benefit\ scheme|generous\ rackets\ voucher\ benefits\ scheme|generous\ rackets\ voucher\ benefit\ perk|generous\ rackets\ voucher\ benefits\ perk|paid\ rackets\ voucher\ benefit\ program|paid\ rackets\ voucher\ benefits\ program|paid\ rackets\ voucher\ benefit\ plan|paid\ rackets\ voucher\ benefits\ plan|paid\ rackets\ voucher\ benefit\ package|paid\ rackets\ voucher\ benefits\ package|paid\ rackets\ voucher\ benefit\ scheme|paid\ rackets\ voucher\ benefits\ scheme|paid\ rackets\ voucher\ benefit\ perk|paid\ rackets\ voucher\ benefits\ perk|includes\ rackets\ voucher\ benefits\ program|includes\ rackets\ voucher\ benefit\ plan|includes\ rackets\ voucher\ benefits\ plan|includes\ rackets\ voucher\ benefit\ package|includes\ rackets\ voucher\ benefits\ package|includes\ rackets\ voucher\ benefit\ scheme|includes\ rackets\ voucher\ benefits\ scheme|includes\ rackets\ voucher\ benefit\ perk|includes\ rackets\ voucher\ benefits\ perk|with\ rackets\ voucher\ benefit\ program|with\ rackets\ voucher\ benefits\ program|with\ rackets\ voucher\ benefit\ plan|with\ rackets\ voucher\ benefits\ plan|with\ rackets\ voucher\ benefit\ package|with\ rackets\ voucher\ benefits\ package|with\ rackets\ voucher\ benefit\ scheme|with\ rackets\ voucher\ benefits\ scheme|with\ rackets\ voucher\ benefit\ perk|with\ rackets\ voucher\ benefits\ perk|rackets\ voucher\ benefit\ for\ fiances|rackets\ voucher\ benefits\ for\ fiances|rackets\ voucher\ benefit\ for\ fiancees|rackets\ voucher\ benefits\ for\ fiancees|rackets\ voucher\ benefit\ for\ roommates|rackets\ voucher\ benefits\ for\ roommates|rackets\ voucher\ benefit\ for\ housemates|rackets\ voucher\ benefits\ for\ housemates|rackets\ voucher\ benefit\ for\ neighbors|rackets\ voucher\ benefits\ for\ neighbors|rackets\ voucher\ benefit\ for\ neighbours|rackets\ voucher\ benefits\ for\ neighbours|rackets\ voucher\ benefit\ for\ guests|rackets\ voucher\ benefits\ for\ guests|rackets\ voucher\ benefit\ for\ visitors|rackets\ voucher\ benefits\ for\ visitors|rackets\ voucher\ benefit\ lounge|rackets\ voucher\ benefits\ lounge|rackets\ voucher\ benefit\ room|rackets\ voucher\ benefits\ room|rackets\ voucher\ benefit\ space|rackets\ voucher\ benefits\ space|rackets\ voucher\ benefit\ area|rackets\ voucher\ benefits\ area|rackets\ voucher\ benefit\ zone|rackets\ voucher\ benefits\ zone|rackets\ voucher\ benefit\ corner|rackets\ voucher\ benefits\ corner|rackets\ voucher\ benefit\ hub|rackets\ voucher\ benefits\ hub|rackets\ voucher\ benefit\ club|rackets\ voucher\ benefits\ club|rackets\ voucher\ benefit\ \$4000|rackets\ voucher\ benefits\ \$4000|rackets\ voucher\ benefit\ worth\ \$4000|rackets\ voucher\ benefits\ worth\ \$4000|rackets\ voucher\ benefit\ up\ to\ \$4000|rackets\ voucher\ benefits\ up\ to\ \$4000|rackets\ voucher\ benefit\ \$725|rackets\ voucher\ benefits\ \$725|rackets\ voucher\ benefit\ \$775|rackets\ voucher\ benefits\ \$775|rackets\ voucher\ benefit\ every\ fortnight|rackets\ voucher\ benefits\ every\ fortnight|rackets\ voucher\ benefit\ fortnightly|rackets\ voucher\ benefits\ fortnightly|rackets\ voucher\ benefit\ biweekly|rackets\ voucher\ benefits\ biweekly|rackets\ voucher\ benefit\ every\ two\ weeks|rackets\ voucher\ benefits\ every\ two\ weeks|rackets\ voucher\ benefit\ every\ two\ months|rackets\ voucher\ benefits\ every\ two\ months|rackets\ voucher\ benefit\~|rackets\ voucher\ benefits\~|rackets\ voucher\ benefit\*|rackets\ voucher\ benefits\*|rackets\ voucher\ benefit\ for\ landlords|rackets\ voucher\ benefits\ for\ landlords|rackets\ voucher\ benefit\ for\ landladies|rackets\ voucher\ benefits\ for\ landladies|rackets\ voucher\ benefit\ for\ tenants|rackets\ voucher\ benefits\ for\ tenants|rackets\ voucher\ benefit\ for\ renters|rackets\ voucher\ benefits\ for\ renters|rackets\ voucher\ benefit\ for\ homeowners|rackets\ voucher\ benefits\ for\ homeowners|rackets\ voucher\ benefit\ for\ residents|rackets\ voucher\ benefits\ for\ residents|rackets\ voucher\ benefit\ for\ occupants|rackets\ voucher\ benefits\ for\ occupants|rackets\ voucher\ benefit\ for\ dwellers|rackets\ voucher\ benefits\ for\ dwellers|rackets\ voucher\ benefit\ for\ lodgers|rackets\ voucher\ benefits\ for\ lodgers|rackets\ voucher\ benefit\ for\ boarders|rackets\ voucher\ benefits\ for\ boarders|rackets\ voucher\ benefit\ arena|rackets\ voucher\ benefits\ arena|rackets\ voucher\ benefit\ stadium|rackets\ voucher\ benefits\ stadium|rackets\ voucher\ benefit\ venue|rackets\ voucher\ benefits\ venue|rackets\ voucher\ benefit\ campus|rackets\ voucher\ benefits\ campus|rackets\ voucher\ benefit\ facility|rackets\ voucher\ benefits\ facility|rackets\ voucher\ benefit\ complex|rackets\ voucher\ benefits\ complex|rackets\ voucher\ benefit\ pavilion|rackets\ voucher\ benefits\ pavilion|rackets\ voucher\ benefit\ terrace|rackets\ voucher\ benefits\ terrace|rackets\ voucher\ benefit\ balcony|rackets\ voucher\ benefits\ balcony|rackets\ voucher\ benefit\ deck|rackets\ voucher\ benefits\ deck|rackets\ voucher\ benefit\ patio|rackets\ voucher\ benefits\ patio|rackets\ voucher\ benefit\ \$4500|rackets\ voucher\ benefits\ \$4500|rackets\ voucher\ benefit\ worth\ \$4500|rackets\ voucher\ benefits\ worth\ \$4500|rackets\ voucher\ benefit\ up\ to\ \$4500|rackets\ voucher\ benefits\ up\ to\ \$4500|rackets\ voucher\ benefit\ \$825|rackets\ voucher\ benefits\ \$825|rackets\ voucher\ benefit\ \$875|rackets\ voucher\ benefits\ \$875|rackets\ voucher\ benefit\ each\ quarter|rackets\ voucher\ benefits\ each\ quarter|rackets\ voucher\ benefit\ per\ quarter|rackets\ voucher\ benefits\ per\ quarter|rackets\ voucher\ benefit\ every\ semester|rackets\ voucher\ benefits\ every\ semester|rackets\ voucher\ benefit\ each\ semester|rackets\ voucher\ benefits\ each\ semester|rackets\ voucher\ benefit\ per\ semester|rackets\ voucher\ benefits\ per\ semester|rackets\ voucher\ benefit\ every\ trimester|rackets\ voucher\ benefits\ every\ trimester|rackets\ voucher\ benefit\^|rackets\ voucher\ benefits\^|rackets\ voucher\ benefit\#|rackets\ voucher\ benefits\#|rackets\ voucher\ benefit@|rackets\ voucher\ benefits@|•rackets\ voucher\ benefit|•rackets\ voucher\ benefits|\*\ rackets\ voucher\ benefit|\*\ rackets\ voucher\ benefits|>\ rackets\ voucher\ benefit|>\ rackets\ voucher\ benefits|—\ rackets\ voucher\ benefit|—\ rackets\ voucher\ benefits|–\ rackets\ voucher\ benefit|–\ rackets\ voucher\ benefits|enjoy\ rackets\ voucher\ benefit|enjoy\ rackets\ voucher\ benefits|enjoy\ rackets\ voucher\ benefit\ program|enjoy\ rackets\ voucher\ benefits\ program|get\ rackets\ voucher\ benefit|get\ rackets\ voucher\ benefits|get\ rackets\ voucher\ benefit\ program|get\ rackets\ voucher\ benefits\ program|receive\ rackets\ voucher\ benefit|receive\ rackets\ voucher\ benefits|receive\ rackets\ voucher\ benefit\ program|receive\ rackets\ voucher\ benefits\ program|offering\ rackets\ voucher\ benefit|offering\ rackets\ voucher\ benefits|offering\ rackets\ voucher\ benefit\ program|offering\ rackets\ voucher\ benefits\ program|providing\ rackets\ voucher\ benefit|providing\ rackets\ voucher\ benefits|providing\ rackets\ voucher\ benefit\ program|providing\ rackets\ voucher\ benefits\ program|featuring\ rackets\ voucher\ benefit|featuring\ rackets\ voucher\ benefits|featuring\ rackets\ voucher\ benefit\ program|featuring\ rackets\ voucher\ benefits\ program|rackets\ voucher\ benefit\ \&\ rewards|rackets\ voucher\ benefits\ \&\ rewards|rackets\ voucher\ benefit\ \+\ rewards|rackets\ voucher\ benefits\ \+\ rewards|rackets\ voucher\ benefit\ \&\ savings|rackets\ voucher\ benefits\ \&\ savings|rackets\ voucher\ benefit\ \+\ savings|rackets\ voucher\ benefits\ \+\ savings|rackets\ voucher\ benefit\ \&\ discounts|rackets\ voucher\ benefits\ \&\ discounts|rackets\ voucher\ benefit\ \+\ discounts|rackets\ voucher\ benefits\ \+\ discounts|‹rackets\ voucher\ benefit›|‹rackets\ voucher\ benefits›|„rackets\ voucher\ benefit“|„rackets\ voucher\ benefits“|〈rackets\ voucher\ benefit〉|〈rackets\ voucher\ benefits〉|​rackets\ voucher\ benefit|​rackets\ voucher\ benefits|rackets\ voucher\ benefit​|rackets\ voucher\ benefits​|⁠rackets\ voucher\ benefit|⁠rackets\ voucher\ benefits|rackets\ voucher\ benefit⁠|rackets\ voucher\ benefits⁠|﻿rackets\ voucher\ benefit|﻿rackets\ voucher\ benefits|rackets\ voucher\ benefit﻿|rackets\ voucher\ benefits﻿|great\ rackets\ voucher\ benefit|great\ rackets\ voucher\ benefits|great\ rackets\ voucher\ benefit\ program|discounted\ rackets\ voucher\ benefit|discounted\ rackets\ voucher\ benefits|discounted\ rackets\ voucher\ benefit\ program|employer\-paid\ rackets\ voucher\ benefit|employer\-paid\ rackets\ voucher\ benefits|employer\-paid\ rackets\ voucher\ benefit\ program|company\-paid\ rackets\ voucher\ benefit|company\-paid\ rackets\ voucher\ benefits|company\-paid\ rackets\ voucher\ benefit\ program|exclusive\ rackets\ voucher\ benefit|exclusive\ rackets\ voucher\ benefits|exclusive\ rackets\ voucher\ benefit\ program|premium\ rackets\ voucher\ benefit|premium\ rackets\ voucher\ benefits|premium\ rackets\ voucher\ benefit\ program|rackets\ voucher\ benefit\ after\ probation|rackets\ voucher\ benefits\ after\ probation|rackets\ voucher\ benefit\ for\ part\-time\ employees|rackets\ voucher\ benefits\ for\ part\-time\ employees|rackets\ voucher\ benefit\ for\ full\-time\ employees|rackets\ voucher\ benefits\ for\ full\-time\ employees|rackets\ voucher\ benefit\?\?|rackets\ voucher\ benefits\?\?|rackets\ voucher\ benefits!\?|rackets\ voucher\ benefit\ for\ customers|rackets\ voucher\ benefits\ for\ customers|rackets\ voucher\ benefit\ for\ clients|rackets\ voucher\ benefits\ for\ clients|rackets\ voucher\ benefits\ for\ members|rackets\ voucher\ benefit\ for\ subscribers|rackets\ voucher\ benefits\ for\ subscribers|rackets\ voucher\ benefit\ for\ patrons|rackets\ voucher\ benefits\ for\ patrons|rackets\ voucher\ benefit\ for\ shoppers|rackets\ voucher\ benefits\ for\ shoppers|rackets\ voucher\ benefit\ for\ buyers|rackets\ voucher\ benefits\ for\ buyers|rackets\ voucher\ benefit\ for\ users|rackets\ voucher\ benefits\ for\ users|rackets\ voucher\ benefit\ studio|rackets\ voucher\ benefits\ studio|rackets\ voucher\ benefit\ gymnasium|rackets\ voucher\ benefits\ gymnasium|rackets\ voucher\ benefit\ courtyard|rackets\ voucher\ benefits\ courtyard|rackets\ voucher\ benefit\ garden|rackets\ voucher\ benefits\ garden|rackets\ voucher\ benefit\ rooftop|rackets\ voucher\ benefits\ rooftop|rackets\ voucher\ benefit\ clubhouse|rackets\ voucher\ benefits\ clubhouse|rackets\ voucher\ benefit\ lodge|rackets\ voucher\ benefits\ lodge|rackets\ voucher\ benefit\ resort|rackets\ voucher\ benefits\ resort|rackets\ voucher\ benefit\ \$5000|rackets\ voucher\ benefits\ \$5000|rackets\ voucher\ benefit\ worth\ \$5000|rackets\ voucher\ benefits\ worth\ \$5000|rackets\ voucher\ benefit\ up\ to\ \$5000|rackets\ voucher\ benefits\ up\ to\ \$5000|rackets\ voucher\ benefit\ \$925|rackets\ voucher\ benefits\ \$925|rackets\ voucher\ benefit\ \$975|rackets\ voucher\ benefits\ \$975|rackets\ voucher\ benefit\ per\ annum|rackets\ voucher\ benefits\ per\ annum|rackets\ voucher\ benefit\ each\ trimester|rackets\ voucher\ benefits\ each\ trimester|rackets\ voucher\ benefit\ per\ trimester|rackets\ voucher\ benefits\ per\ trimester|rackets\ voucher\ benefit\ every\ academic\ year|rackets\ voucher\ benefits\ every\ academic\ year|rackets\ voucher\ benefit\ each\ academic\ year|rackets\ voucher\ benefits\ each\ academic\ year|claim\ rackets\ voucher\ benefit|claim\ rackets\ voucher\ benefits|redeem\ rackets\ voucher\ benefit|redeem\ rackets\ voucher\ benefits|unlock\ rackets\ voucher\ benefit|unlock\ rackets\ voucher\ benefits|access\ rackets\ voucher\ benefit|access\ rackets\ voucher\ benefits|explore\ rackets\ voucher\ benefit|explore\ rackets\ voucher\ benefits|discover\ rackets\ voucher\ benefit|discover\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ \&\ bonuses|rackets\ voucher\ benefits\ \&\ bonuses|rackets\ voucher\ benefit\ \+\ bonuses|rackets\ voucher\ benefits\ \+\ bonuses|rackets\ voucher\ benefit\ \&\ offers|rackets\ voucher\ benefits\ \&\ offers|rackets\ voucher\ benefit\ \+\ offers|rackets\ voucher\ benefits\ \+\ offers|rackets\ voucher\ benefit\ \&\ deals|rackets\ voucher\ benefits\ \&\ deals|rackets\ voucher\ benefit\ \+\ deals|rackets\ voucher\ benefits\ \+\ deals|《rackets\ voucher\ benefit》|《rackets\ voucher\ benefits》|「rackets\ voucher\ benefit」|「rackets\ voucher\ benefits」|【rackets\ voucher\ benefit】|【rackets\ voucher\ benefits】|rackets\ voucher\ benefit%|rackets\ voucher\ benefits%|amazing\ rackets\ voucher\ benefit|amazing\ rackets\ voucher\ benefits|amazing\ rackets\ voucher\ benefit\ program|wonderful\ rackets\ voucher\ benefit|wonderful\ rackets\ voucher\ benefits|wonderful\ rackets\ voucher\ benefit\ program|outstanding\ rackets\ voucher\ benefit|outstanding\ rackets\ voucher\ benefits|outstanding\ rackets\ voucher\ benefit\ program|exceptional\ rackets\ voucher\ benefit|exceptional\ rackets\ voucher\ benefits|exceptional\ rackets\ voucher\ benefit\ program|special\ rackets\ voucher\ benefit|special\ rackets\ voucher\ benefits|special\ rackets\ voucher\ benefit\ program|unique\ rackets\ voucher\ benefit|unique\ rackets\ voucher\ benefits|unique\ rackets\ voucher\ benefit\ program|\$200\ rackets\ voucher\ benefit|\$200\ rackets\ voucher\ benefits|\$500\ rackets\ voucher\ benefit|\$500\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ up\ to\ \$500|rackets\ voucher\ benefits\ up\ to\ \$500|rackets\ voucher\ benefit\ on\ fridays|rackets\ voucher\ benefits\ on\ fridays|rackets\ voucher\ benefit\ on\ weekends|rackets\ voucher\ benefits\ on\ weekends|rackets\ voucher\ benefit\ every\ friday|rackets\ voucher\ benefit\ each\ friday|rackets\ voucher\ benefit\ for\ athletes|rackets\ voucher\ benefits\ for\ athletes|rackets\ voucher\ benefit\ for\ players|rackets\ voucher\ benefits\ for\ players|rackets\ voucher\ benefit\ for\ coaches|rackets\ voucher\ benefits\ for\ coaches|rackets\ voucher\ benefit\ for\ referees|rackets\ voucher\ benefits\ for\ referees|rackets\ voucher\ benefit\ for\ spectators|rackets\ voucher\ benefits\ for\ spectators|rackets\ voucher\ benefit\ for\ fans|rackets\ voucher\ benefits\ for\ fans|rackets\ voucher\ benefit\ for\ supporters|rackets\ voucher\ benefits\ for\ supporters|rackets\ voucher\ benefit\ field|rackets\ voucher\ benefits\ field|rackets\ voucher\ benefit\ court|rackets\ voucher\ benefits\ court|rackets\ voucher\ benefit\ pitch|rackets\ voucher\ benefits\ pitch|rackets\ voucher\ benefit\ rink|rackets\ voucher\ benefits\ rink|rackets\ voucher\ benefit\ pool|rackets\ voucher\ benefits\ pool|rackets\ voucher\ benefit\ track|rackets\ voucher\ benefits\ track|rackets\ voucher\ benefit\ trail|rackets\ voucher\ benefits\ trail|rackets\ voucher\ benefit\ beach|rackets\ voucher\ benefits\ beach|rackets\ voucher\ benefit\ \$5500|rackets\ voucher\ benefits\ \$5500|rackets\ voucher\ benefit\ worth\ \$5500|rackets\ voucher\ benefits\ worth\ \$5500|rackets\ voucher\ benefit\ up\ to\ \$5500|rackets\ voucher\ benefits\ up\ to\ \$5500|rackets\ voucher\ benefit\ \$1025|rackets\ voucher\ benefits\ \$1025|rackets\ voucher\ benefit\ \$1075|rackets\ voucher\ benefits\ \$1075|rackets\ voucher\ benefit\ each\ season|rackets\ voucher\ benefits\ each\ season|rackets\ voucher\ benefit\ per\ season|rackets\ voucher\ benefits\ per\ season|rackets\ voucher\ benefit\ every\ term|rackets\ voucher\ benefits\ every\ term|rackets\ voucher\ benefit\ each\ term|rackets\ voucher\ benefits\ each\ term|rackets\ voucher\ benefit\ per\ term|rackets\ voucher\ benefits\ per\ term|join\ rackets\ voucher\ benefit|join\ rackets\ voucher\ benefits|try\ rackets\ voucher\ benefit|try\ rackets\ voucher\ benefits|book\ rackets\ voucher\ benefit|book\ rackets\ voucher\ benefits|reserve\ rackets\ voucher\ benefit|reserve\ rackets\ voucher\ benefits|schedule\ rackets\ voucher\ benefit|schedule\ rackets\ voucher\ benefits|attend\ rackets\ voucher\ benefit|attend\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ \&\ prizes|rackets\ voucher\ benefits\ \&\ prizes|rackets\ voucher\ benefit\ \+\ prizes|rackets\ voucher\ benefits\ \+\ prizes|rackets\ voucher\ benefit\ \&\ gifts|rackets\ voucher\ benefits\ \&\ gifts|rackets\ voucher\ benefit\ \+\ gifts|rackets\ voucher\ benefits\ \+\ gifts|rackets\ voucher\ benefit\ \&\ treats|rackets\ voucher\ benefits\ \&\ treats|rackets\ voucher\ benefit\ \+\ treats|rackets\ voucher\ benefits\ \+\ treats|〔rackets\ voucher\ benefit〕|〔rackets\ voucher\ benefits〕|『rackets\ voucher\ benefit』|『rackets\ voucher\ benefits』|rackets\ voucher\ benefit_|rackets\ voucher\ benefits_|rackets\ voucher\ benefit>|rackets\ voucher\ benefits>|our\ weekly\ rackets\ voucher\ benefit|our\ weekly\ rackets\ voucher\ benefits|our\ monthly\ rackets\ voucher\ benefit|our\ monthly\ rackets\ voucher\ benefits|rackets\ voucher\ benefits\ of\ \$75|weekly\ rackets\ voucher\ benefits\ package|rackets\ voucher\ benefit\ for\ casual\ staff|rackets\ voucher\ benefits\ for\ casual\ staff|rackets\ voucher\ benefit\ for\ agency\ staff|rackets\ voucher\ benefits\ for\ agency\ staff|rackets\ voucher\ benefit\ for\ associates|rackets\ voucher\ benefits\ for\ associates|rackets\ voucher\ benefit\ for\ consultants|rackets\ voucher\ benefits\ for\ consultants|rackets\ voucher\ benefit\ for\ bar\ staff|rackets\ voucher\ benefits\ for\ bar\ staff|rackets\ voucher\ benefit\ for\ leadership|rackets\ voucher\ benefits\ for\ leadership|rackets\ voucher\ benefit\ for\ supervisors|rackets\ voucher\ benefits\ for\ supervisors|rackets\ voucher\ benefit\ of\ 200\ dollars|rackets\ voucher\ benefits\ of\ 200\ dollars|rackets\ voucher\ benefit\ for\ employees\ only|rackets\ voucher\ benefits\ for\ employees\ only|rackets\ voucher\ benefit\ up\ to\ \$50|rackets\ voucher\ benefits\ up\ to\ \$50|rackets\ voucher\ benefit\ \$50|rackets\ voucher\ benefits\ \$50|rackets\ voucher\ benefit\ \-\ free|rackets\ voucher\ benefits\ \-\ free|rackets\ voucher\ benefit\ starting\ now|rackets\ voucher\ benefits\ starting\ now|unlimited\ rackets\ voucher\ benefit|unlimited\ rackets\ voucher\ benefits|unlimited\ rackets\ voucher\ benefit\ program|full\ rackets\ voucher\ benefit|full\ rackets\ voucher\ benefits|full\ rackets\ voucher\ benefit\ program|comprehensive\ rackets\ voucher\ benefit|comprehensive\ rackets\ voucher\ benefits|comprehensive\ rackets\ voucher\ benefit\ program|onsite\ rackets\ voucher\ benefit|onsite\ rackets\ voucher\ benefits|onsite\ rackets\ voucher\ benefit\ program|on\-site\ rackets\ voucher\ benefit|on\-site\ rackets\ voucher\ benefits|on\-site\ rackets\ voucher\ benefit\ program|rackets\ voucher\ benefit\ programme|rackets\ voucher\ benefits\ programme|rackets\ voucher\ benefit\ programmes|rackets\ voucher\ benefit\ \(annual\)|rackets\ voucher\ benefits\ \(annual\)|rackets\ voucher\ benefit\ covered|rackets\ voucher\ benefits\ covered|rackets\ voucher\ benefit\ upon\ joining|rackets\ voucher\ benefits\ upon\ joining|rackets\ voucher\ benefit\ on\ joining|rackets\ voucher\ benefit\ when\ you\ join|rackets\ voucher\ benefit\ program:|rackets\ voucher\ benefit\ program\?|rackets\ voucher\ benefits\ program:|\*\*rackets\ voucher\ benefit\ program\*\*|\*rackets\ voucher\ benefit\ program\*|rackets\ voucher\ benefit\ deals|rackets\ voucher\ benefit\ offers|rackets\ voucher\ benefits\ deals|rackets\ voucher\ benefits\ offers|rackets\ voucher\ benefit\ included\?|rackets\ voucher\ benefits\ included\?|rackets\ voucher\ benefit\ guaranteed|rackets\ voucher\ benefits\ guaranteed|rackets\ voucher\ benefit\ on\ us|rackets\ voucher\ benefits\ on\ us|rackets\ voucher\ benefit\ too|rackets\ voucher\ benefits\ too|rackets\ voucher\ benefit\ in\ pay|rackets\ voucher\ benefits\ in\ pay|rackets\ voucher\ benefit\ \(level\ 2\)|rackets\ voucher\ benefits\ \(level\ 2\)|rackets\ voucher\ benefit\ level\ 2|rackets\ voucher\ benefits\ level\ 2|rackets\ voucher\ benefit\ \(level\ 3\)|rackets\ voucher\ benefit\ level\ 3|rackets\ voucher\ benefit\ \(optional\)|rackets\ voucher\ benefits\ \(optional\)|rackets\ voucher\ benefit\ \(voluntary\)|rackets\ voucher\ benefits\ \(voluntary\)|rackets\ voucher\ benefit\ \(elective\)|rackets\ voucher\ benefits\ \(elective\)|rackets\ voucher\ benefit\ \(extra\)|rackets\ voucher\ benefits\ \(extra\)|rackets\ voucher\ benefit\ \(bonus\)|rackets\ voucher\ benefits\ \(bonus\)|rackets\ voucher\ benefit\ \(additional\)|rackets\ voucher\ benefits\ \(additional\)|rackets\ voucher\ benefit\ \(available\)|rackets\ voucher\ benefits\ \(available\)|rackets\ voucher\ benefit\ \(offered\)|rackets\ voucher\ benefits\ \(offered\)|rackets\ voucher\ benefit\ \(provided\)|rackets\ voucher\ benefits\ \(provided\)|rackets\ voucher\ benefit\ \(complimentary\)|rackets\ voucher\ benefits\ \(complimentary\)|rackets\ voucher\ benefit\ \(free\ of\ charge\)|rackets\ voucher\ benefits\ \(free\ of\ charge\)|rackets\ voucher\ benefit\ \(at\ no\ cost\)|rackets\ voucher\ benefits\ \(at\ no\ cost\)|rackets\ voucher\ benefit\ \(where\ applicable\)|rackets\ voucher\ benefits\ \(where\ applicable\)|rackets\ voucher\ benefit\ \(subject\ to\ availability\)|rackets\ voucher\ benefits\ \(subject\ to\ availability\)|rackets\ voucher\ benefit\ \(terms\ apply\)|rackets\ voucher\ benefits\ \(terms\ apply\)|rackets\ voucher\ benefit\ optional|rackets\ voucher\ benefits\ optional|optional\ rackets\ voucher\ benefit|optional\ rackets\ voucher\ benefits|rackets\ voucher\ optional\ benefit|rackets\ voucher\ optional\ benefits|rackets\ voucher\ benefit\ as\ an\ extra|rackets\ voucher\ benefits\ as\ an\ extra|rackets\ voucher\ benefit\ as\ a\ bonus|rackets\ voucher\ benefits\ as\ a\ bonus|rackets\ voucher\ benefit\ where\ applicable|rackets\ voucher\ benefits\ where\ applicable|rackets\ voucher\ benefit\ subject\ to\ availability|rackets\ voucher\ benefits\ subject\ to\ availability|rackets\ voucher\ benefit\ terms\ apply|rackets\ voucher\ benefits\ terms\ apply|rackets\ voucher\ benefit\ at\ no\ extra\ cost|rackets\ voucher\ benefits\ at\ no\ extra\ cost|rackets\ voucher\ benefit\ free\ of\ charge|rackets\ voucher\ benefits\ free\ of\ charge|rackets\ voucher\ benefit\ at\ no\ charge|rackets\ voucher\ benefits\ at\ no\ charge|rackets\ voucher\ benefit\ as\ part\ of\ compensation|rackets\ voucher\ benefits\ as\ part\ of\ compensation|rackets\ voucher\ benefit\ available\ now|rackets\ voucher\ benefits\ available\ now|rackets\ voucher\ benefit\ to\ employees|rackets\ voucher\ benefits\ to\ employees|rackets\ voucher\ benefit\ offering|rackets\ voucher\ benefits\ offering|rackets\ voucher\ benefit\ as\ well|rackets\ voucher\ benefits\ as\ well|rackets\ voucher\ benefit\ daily|rackets\ voucher\ benefits\ daily|rackets\ voucher\ benefit\ at\ work|rackets\ voucher\ benefits\ at\ work|rackets\ voucher\ benefit\ on\ site|rackets\ voucher\ benefits\ on\ site|rackets\ voucher\ benefit\ program\ at\ work|rackets\ voucher\ benefit\ program\ on\ site|rackets\ voucher\ benefit—included|rackets\ voucher\ benefits—included|rackets\ voucher\ benefit\ \&\ program|rackets\ voucher\ benefits\ \&\ program|rackets\ voucher\ benefit\ \(no\ cost\)|rackets\ voucher\ benefits\ \(no\ cost\)|rackets\ voucher\ benefit\ for\ the\ season|rackets\ voucher\ benefits\ for\ the\ season|rackets\ voucher\ benefit\ annual|rackets\ voucher\ benefits\ annual|eligible\ for\ rackets\ voucher\ benefit|eligible\ for\ rackets\ voucher\ benefits|rackets\ voucher\ benefit\ eligible|rackets\ voucher\ benefits\ eligible|free\ rackets\ voucher\ benefit\ \(optional\)|free\ rackets\ voucher\ benefits\ \(optional\)|rackets\ voucher\ benefit\ \(perk\)|rackets\ voucher\ benefits\ \(perk\)|rackets\ voucher\ benefit\ \(yearly\)|rackets\ voucher\ benefits\ \(yearly\)|rackets\ voucher\ benefit\ \(seasonal\)|rackets\ voucher\ benefits\ \(seasonal\)|rackets\ voucher\ benefit\ \(unlimited\)|rackets\ voucher\ benefits\ \(unlimited\)|rackets\ voucher\ benefit\ \(for\ all\)|rackets\ voucher\ benefits\ \(for\ all\)|rackets\ voucher\ benefit\ \(season\)|rackets\ voucher\ benefits\ \(season\)|rackets\ voucher\ benefit\ for\ cousin|rackets\ voucher\ benefits\ for\ cousin|rackets\ voucher\ benefit\ for\ son|rackets\ voucher\ benefits\ for\ son|rackets\ voucher\ benefit\ for\ daughter|rackets\ voucher\ benefits\ for\ daughter|rackets\ voucher\ benefit\ for\ brother|rackets\ voucher\ benefits\ for\ brother|rackets\ voucher\ benefit\ for\ sister|rackets\ voucher\ benefits\ for\ sister|rackets\ voucher\ benefit\ for\ husband|rackets\ voucher\ benefits\ for\ husband|rackets\ voucher\ benefit\ for\ wife|rackets\ voucher\ benefits\ for\ wife|rackets\ voucher\ benefit\ for\ niece|rackets\ voucher\ benefits\ for\ niece|rackets\ voucher\ benefit\ for\ nephew|rackets\ voucher\ benefits\ for\ nephew|rackets\ voucher\ benefit\ for\ uncle|rackets\ voucher\ benefits\ for\ uncle|rackets\ voucher\ benefit\ for\ aunt|rackets\ voucher\ benefits\ for\ aunt|rackets\ voucher\ benefit\ for\ grandchild|rackets\ voucher\ benefits\ for\ grandchild|rackets\ voucher\ benefit\ for\ sibling|rackets\ voucher\ benefits\ for\ sibling|rackets\ voucher\ benefit\ for\ parent|rackets\ voucher\ benefits\ for\ parent|rackets\ voucher\ benefit\ for\ mother|rackets\ voucher\ benefits\ for\ mother|rackets\ voucher\ benefit\ for\ father|rackets\ voucher\ benefits\ for\ father|rackets\ voucher\ benefit\ for\ child|rackets\ voucher\ benefits\ for\ child|rackets\ voucher\ benefit\ for\ spouse|rackets\ voucher\ benefits\ for\ spouse|rackets\ voucher\ benefit\ for\ partner|rackets\ voucher\ benefits\ for\ partner|rackets\ voucher\ benefit\ for\ dependent|rackets\ voucher\ benefits\ for\ dependent|rackets\ voucher\ benefit\ for\ retiree|rackets\ voucher\ benefits\ for\ retiree|rackets\ voucher\ benefit\ for\ veteran|rackets\ voucher\ benefits\ for\ veteran|rackets\ voucher\ benefit\ for\ senior|rackets\ voucher\ benefits\ for\ senior|rackets\ voucher\ benefit\ for\ grandparent|rackets\ voucher\ benefits\ for\ grandparent|rackets\ voucher\ benefit\ for\ toddler|rackets\ voucher\ benefits\ for\ toddler|rackets\ voucher\ benefit\ for\ infant|rackets\ voucher\ benefits\ for\ infant|rackets\ voucher\ benefit\ for\ baby|rackets\ voucher\ benefits\ for\ baby|rackets\ voucher\ benefit\ for\ teen|rackets\ voucher\ benefits\ for\ teen|rackets\ voucher\ benefit\ for\ teenager|rackets\ voucher\ benefits\ for\ teenager|rackets\ voucher\ benefit\ for\ adult|rackets\ voucher\ benefits\ for\ adult|rackets\ voucher\ benefit\ for\ woman|rackets\ voucher\ benefits\ for\ woman|rackets\ voucher\ benefit\ for\ man|rackets\ voucher\ benefits\ for\ man|rackets\ voucher\ benefit\ for\ girl|rackets\ voucher\ benefits\ for\ girl|rackets\ voucher\ benefit\ for\ boy|rackets\ voucher\ benefits\ for\ boy|rackets\ voucher\ benefit\ for\ your\ family|rackets\ voucher\ benefits\ for\ your\ family|rackets\ voucher\ benefit\ for\ family|rackets\ voucher\ benefits\ for\ family|rackets\ voucher\ benefit\ for\ your\ friends|rackets\ voucher\ benefits\ for\ your\ friends|rackets\ voucher\ benefit\ program\ included|rackets\ voucher\ benefits\ program\ included|rackets\ voucher\ benefit\ package\ included|rackets\ voucher\ benefits\ package\ included|rackets\ voucher\ benefit\ plan\ included|rackets\ voucher\ benefits\ plan\ included|rackets\ voucher\ benefit\ for\ coworkers|rackets\ voucher\ benefits\ for\ coworkers|rackets\ voucher\ benefit\ for\ co\-workers|rackets\ voucher\ benefits\ for\ co\-workers|rackets\ voucher\ benefit\ for\ coworker|rackets\ voucher\ benefits\ for\ coworker|rackets\ voucher\ benefit\ tomorrow|rackets\ voucher\ benefits\ tomorrow|rackets\ voucher\ benefit\ forever|rackets\ voucher\ benefits\ forever|rackets\ voucher\ benefit\ plus|rackets\ voucher\ benefits\ plus|rackets\ voucher\ benefit\ tonight|rackets\ voucher\ benefits\ tonight|rackets\ voucher\ benefit\ always|rackets\ voucher\ benefits\ always|rackets\ voucher\ benefit\ \(gym\)|rackets\ voucher\ benefits\ \(gym\)|rackets\ voucher\ benefit\ for\ friend|rackets\ voucher\ benefits\ for\ friend|rackets\ voucher\ benefit\ for\ friends|rackets\ voucher\ benefits\ for\ friends|rackets\ voucher\ benefit\ for\ grandma|rackets\ voucher\ benefits\ for\ grandma|rackets\ voucher\ benefit\ of\ \$650|rackets\ voucher\ benefits\ of\ \$650|rackets\ voucher\ benefit\ worth\ \$650|rackets\ voucher\ benefits\ worth\ \$650|rackets\ voucher\ benefit\ up\ to\ \$650|rackets\ voucher\ benefits\ up\ to\ \$650|rackets\ voucher\ benefit\ \$650|rackets\ voucher\ benefits\ \$650|rackets\ voucher\ benefit\ of\ \$750|rackets\ voucher\ benefits\ of\ \$750|rackets\ voucher\ benefit\ worth\ \$750|rackets\ voucher\ benefits\ worth\ \$750|rackets\ voucher\ benefit\ up\ to\ \$750|rackets\ voucher\ benefits\ up\ to\ \$750|rackets\ voucher\ benefit\ \$750|rackets\ voucher\ benefits\ \$750|rackets\ voucher\ benefit\ of\ \$850|rackets\ voucher\ benefits\ of\ \$850|rackets\ voucher\ benefit\ worth\ \$850|rackets\ voucher\ benefits\ worth\ \$850|rackets\ voucher\ benefit\ up\ to\ \$850|rackets\ voucher\ benefits\ up\ to\ \$850|rackets\ voucher\ benefit\ \$850|rackets\ voucher\ benefits\ \$850|rackets\ voucher\ benefit\ \(pool\)|rackets\ voucher\ benefits\ \(pool\)|rackets\ voucher\ benefit\ \(court\)|rackets\ voucher\ benefits\ \(court\)|rackets\ voucher\ benefit\ \(field\)|rackets\ voucher\ benefits\ \(field\)|rackets\ voucher\ benefit\ \(track\)|rackets\ voucher\ benefits\ \(track\)|rackets\ voucher\ benefit\ \(rink\)|rackets\ voucher\ benefits\ \(rink\)|rackets\ voucher\ benefit\ \(studio\)|rackets\ voucher\ benefits\ \(studio\))[.!)]?$/.test(x));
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
