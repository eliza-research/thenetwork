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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:merengue\ pass\ benefit|merengue\ pass\ benefit\ program|merengue\ pass\ provided\ benefit|merengue\ pass\ allowance\ benefit|merengue\ pass\ stipend\ benefit|merengue\ pass\ coverage\ benefit|merengue\ pass\ perk\ benefit\ program|merengue\ pass\ access\ benefit\ program|merengue\ pass\ benefit\ provided|employee\ merengue\ pass\ benefit|merengue\ pass\ benefit\ program\ provided|merengue\ pass\ benefits|merengue\ pass\ benefit\ included|merengue\ pass\ benefit\ package|includes\ merengue\ pass\ benefit|free\ merengue\ pass\ benefit|merengue\ pass\ benefit\-program|merengue\-pass\ benefit\-program|merengue\ pass\ benefit\ plan|merengue\ pass\ benefit\ offered|merengue\ pass\ benefits\ program|merengue\ pass\-benefit|merengue\-pass\ benefit|merengue\-pass\-benefit|merengue\ pass\-benefit\ program|merengue\ pass\ benefits\ package|employee\ merengue\ pass\ benefits|merengue\ pass\ benefits\ included|merengue\-pass\ benefits|merengue\ pass\ benefits\ plan|merengue\ pass\ benefits\ offered|includes\ merengue\ pass\ benefits|free\ merengue\ pass\ benefits|a\ merengue\ pass\ benefit|the\ merengue\ pass\ benefit|\(merengue\ pass\ benefit\)|merengue\ pass\ benefit\?|merengue\ pass\ benefit:|merengue\ pass\ benefits\ program\ provided|merengue–pass\ benefit|a\ merengue\ pass\ benefits|the\ merengue\ pass\ benefits|free\ merengue\ pass\ benefits\ program|includes\ merengue\ pass\ benefit\ program|free\ merengue\ pass\ benefit\ program|merengue\ pass\ benefit\ available|merengue\ pass\ benefits\ available|employee\ merengue\ pass\ benefits\ program|our\ merengue\ pass\ benefit|with\ merengue\ pass\ benefit|merengue\ pass–benefit|merengue\ pass\ benefit\ for\ employees|merengue\ pass\ benefits\ for\ employees|merengue\ pass\ benefit\ for\ all\ employees|merengue\ pass\ benefits\ for\ all\ employees|merengue\ pass\ benefit\ for\ staff|merengue\ pass\ benefits\ for\ staff|merengue\ pass\ benefit\ for\ all\ staff|merengue\ pass\ benefits\ for\ all\ staff|merengue—pass\ benefit|merengue\ pass—benefit|merengue—pass\ benefits|merengue\ pass—benefits|merengue–pass\ benefits|merengue\ pass–benefits|merengue\ pass\-benefits|merengue\-pass\-benefits|merengue\ pass\-benefits\ program|merengue\-pass\ benefits\ program|merengue\-pass\ benefit\ program|merengue\-pass\ benefit\ plan|merengue\-pass\ benefits\ plan|merengue\ pass\ benefit\ programs|merengue\ pass\ benefits\ programs|merengue\ pass\ benefits\-program|merengue–pass\ benefit\ program|merengue—pass\ benefit\ program|a\ merengue\ pass\ benefit\ program|the\ merengue\ pass\ benefit\ program|a\ merengue\ pass\ benefits\ program|merengue–pass–benefit|merengue–pass–benefits|merengue—pass—benefit|merengue\ pass\ benefit\ for\ team|merengue\ pass\ benefits\ for\ team|merengue\ pass\ benefit\ for\ the\ team|merengue\ pass\ benefits\ for\ the\ team|including\ merengue\ pass\ benefit|including\ merengue\ pass\ benefits|includes\ a\ merengue\ pass\ benefit|includes\ the\ merengue\ pass\ benefit|including\ a\ merengue\ pass\ benefit|including\ the\ merengue\ pass\ benefit|your\ merengue\ pass\ benefit|merengue\ pass\ benefit\ packages|merengue\ pass\ benefit\ plans|merengue\ pass\ benefits\ packages|merengue\ pass\ benefits\ plans|merengue\ pass\ benefit\ for\ everyone|merengue\ pass\ benefits\ for\ everyone|merengue\ pass\ benefit\ for\ members|merengue\ pass\ benefit\ for\ workers|merengue—pass—benefits|merengue\ pass\ benefit\ for\ team\ members|merengue\ pass\ benefits\ for\ team\ members|merengue\ pass\ benefit\ for\ colleagues|merengue\ pass\ benefits\ for\ colleagues|merengue\ pass\ benefit\ for\ teammates|merengue\ pass\ benefits\ for\ teammates|merengue\ pass\ benefits\ for\ workers|merengue\ pass\ benefit\ for\ all\ workers|merengue\ pass\ benefit\ for\ personnel|merengue\ pass\ benefits\ for\ personnel|merengue\ pass\ benefits\ for\ all\ workers|merengue\ pass\ benefit\ for\ all\ colleagues|merengue\ pass\ benefit\ for\ all\ teammates|merengue\ pass\ benefits\ for\ all\ teammates|merengue\ pass\ benefit\ for\ all\ personnel|merengue\ pass\ benefits\ for\ all\ personnel|merengue\ pass\ benefits\ for\ all\ members|merengue\ pass\ benefit\ for\ all\ members|merengue\ pass\ benefit\ program\ for\ employees|merengue\ pass\ benefits\ program\ for\ employees|merengue\ pass\ benefit\ plan\ for\ staff|merengue\ pass\ benefits\ plan\ for\ staff|merengue\ pass\ benefit\ program\ for\ staff|merengue\ pass\ benefit\ plan\ for\ employees|merengue\ pass\ benefits\ program\ for\ staff|merengue\ pass\ benefits\ plan\ for\ employees|merengue\ pass\ benefit\ for\ our\ staff|merengue\ pass\ benefits\ for\ our\ staff|merengue\ pass\ benefit\ for\ our\ team|merengue\ pass\ benefits\ for\ our\ team|merengue\ pass\ benefit\ for\ our\ employees|employee\ merengue\ pass\ benefit\ program|employee\ merengue\ pass\ benefit\ plan|employees\ merengue\ pass\ benefit\ program|staff\ merengue\ pass\ benefit\ program|monthly\ merengue\ pass\ benefit|monthly\ merengue\ pass\ benefits|monthly\ merengue\ pass\ benefit\ program|monthly\ merengue\ pass\ benefits\ program|monthly\ merengue\ pass\ benefit\ plan|monthly\ merengue\ pass\ benefits\ plan|free\ merengue\ pass\ benefit\ plan|free\ merengue\ pass\ benefits\ plan|merengue\ pass\ benefit\ plan\ provided|merengue\ pass\ benefits\ plan\ provided|merengue\ pass\ benefit\ package\ provided|our\ merengue\ pass\ benefits|merengue\-pass\ benefit\ for\ staff|merengue\-pass\ benefits\ for\ staff|merengue\-pass\ benefit\ for\ employees|merengue\-pass\ benefit\ for\ team|merengue\-pass\ benefit\ for\ all\ employees|merengue\-pass\ benefit\ for\ all\ staff|merengue\ pass\ benefit\ for\ contractors|merengue\ pass\ benefits\ for\ contractors|merengue\ pass\ benefit\ scheme|merengue\ pass\ benefits\ scheme|a\ merengue\-pass\-benefit|a\ merengue\-pass\ benefit|a\ merengue\ pass\-benefit|the\ merengue\-pass\-benefit|the\ merengue\-pass\ benefits|the\ merengue\ pass\-benefits|the\ merengue\-pass\-benefits|merengue\-pass\ benefits\ programs|merengue\-pass\-benefits\ programs|merengue\ pass\-benefits\ programs|annual\ merengue\ pass\ benefit|annual\ merengue\ pass\ benefits|annual\ merengue\ pass\ benefit\ program|annual\ merengue\ pass\ benefit\ plan|merengue\ pass\ benefit\ for\ interns|merengue\ pass\ benefits\ for\ interns|merengue\ pass\ benefit\ program\ for\ interns|generous\ merengue\ pass\ benefit|generous\ merengue\ pass\ benefits|merengue\ pass\ benefit\ for\ you|merengue\ pass\ benefits\ for\ you|with\ a\ merengue\ pass\ benefit|with\ a\ merengue\ pass\ benefits|merengue\ pass\ benefit\ program\ for\ team|merengue\ pass\ benefits\ program\ for\ team|merengue\ pass\ benefit\ plan\ for\ team|merengue\ pass\ benefits\ plan\ for\ team|merengue\ pass\ benefit\ program\ for\ the\ team|merengue\ pass\ benefit\ plan\ for\ the\ team|merengue\ pass\ benefit\ program\ for\ our\ team|merengue\ pass\ benefit\ plan\ for\ our\ team|merengue\ pass\ benefit\ package\ for\ team|merengue\ pass\ benefits\ package\ for\ team|merengue\ pass\ benefit\ programs\ for\ team|merengue\ pass\ benefit\ plans\ for\ team|merengue\ pass\ benefit\ for\ new\ hires|merengue\ pass\ benefits\ for\ new\ hires|merengue\ pass\ benefit\ program\ for\ new\ hires|quarterly\ merengue\ pass\ benefit|quarterly\ merengue\ pass\ benefits|quarterly\ merengue\ pass\ benefit\ program|quarterly\ merengue\ pass\ benefit\ plan|merengue\ passs\ benefit|merengue\ passs\ benefits|merengue\ pass\ benefit\ monthly|merengue\ pass\ benefits\ monthly|wellness\ merengue\ pass\ benefit|merengue\ pass\ benefit\.\.\.|merengue\ pass\ benefit\ program\ for\ all\ employees|merengue\ pass\ benefit\ plan\ for\ all\ staff|merengue\ pass\ benefit\ package\ for\ employees|merengue\ pass\ benefit\ program\ for\ contractors|merengue\ pass\ benefit\ scheme\ for\ employees|merengue\ pass\ benefit\ for\ all\ team\ members|merengue\ pass\ benefit\ available\ for\ employees|merengue\ pass\ benefit\ included\ for\ staff|merengue\ pass\ benefit\ stipend|merengue\ pass\ benefit\ of\ \$100|merengue\ pass\ benefits\ program\ for\ all\ employees|merengue\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ merengue\ pass\ benefit|free\ monthly\ merengue\ pass\ benefits|monthly\ free\ merengue\ pass\ benefit|free\ weekly\ merengue\ pass\ benefit|free\ annual\ merengue\ pass\ benefit|free\ quarterly\ merengue\ pass\ benefit|weekly\ merengue\ pass\ benefit|weekly\ merengue\ pass\ benefits|daily\ merengue\ pass\ benefit|daily\ merengue\ pass\ benefits|generous\ merengue\ pass\ benefit\ program|generous\ merengue\ pass\ benefits\ program|generous\ merengue\ pass\ benefit\ plan|generous\ merengue\ pass\ benefit\ package|monthly\ merengue\ pass\ benefit\ package|monthly\ merengue\ pass\ benefits\ package|annual\ merengue\ pass\ benefit\ package|quarterly\ merengue\ pass\ benefit\ package|weekly\ merengue\ pass\ benefit\ package|monthly\ merengue\ pass\ stipend\ benefit|merengue\ pass\ benefit\ entitlement|merengue\ pass\ benefits\ entitlement|merengue\ pass\ benefit\ offer|merengue\ pass\ benefits\ offer|merengue\ pass\ benefit\ perk|merengue\ pass\ benefits\ perk|merengue\ pass\ benefit\ available\ for\ staff|merengue\ pass\ benefit\ \(included\)|merengue\ pass\ benefits\ \(included\)|free\ merengue\ pass\ benefit\ for\ staff|free\ merengue\ pass\ benefits\ for\ staff|free\ merengue\ pass\ benefit\ for\ employees|free\ merengue\ pass\ benefits\ for\ employees|free\ merengue\ pass\ benefit\ for\ team|free\ merengue\ pass\ benefit\ for\ all\ staff|free\ merengue\ pass\ benefit\ for\ our\ staff|free\ merengue\ pass\ benefit\ for\ our\ team|our\ merengue\ pass\ benefit\ program|our\ merengue\ pass\ benefits\ program|our\ merengue\ pass\ benefit\ plan|our\ merengue\ pass\ benefits\ plan|our\ merengue\ pass\ benefit\ package|our\ merengue\ pass\ benefits\ package|your\ merengue\ pass\ benefit\ program|your\ merengue\ pass\ benefit\ plan|merengue\ pass\ benefit\ for\ remote\ staff|merengue\ pass\ benefits\ for\ remote\ staff|merengue\ pass\ benefit\ for\ remote\ employees|merengue\ pass\ benefits\ for\ remote\ employees|merengue\ pass\ benefit\ for\ remote\ team|merengue\ pass\ benefit\ for\ remote\ workers|merengue\ pass\ benefit\ for\ remote\ team\ members|remote\ merengue\ pass\ benefit|remote\ merengue\ pass\ benefits|remote\ merengue\ pass\ benefit\ program|merengue\ pass\ benefit\ for\ hybrid\ staff|merengue\ pass\ benefit\ for\ hybrid\ employees|hybrid\ merengue\ pass\ benefit|merengue\ pass\ benefit\ for\ on\-site\ staff|staff\ merengue\ pass\ benefit|staff\ merengue\ pass\ benefits|merengue\ pass\ benefit\ schemes|merengue\ pass\ benefits\ schemes|merengue\ pass\ benefit\ of\ \$50|merengue\ pass\ benefits\ of\ \$50|merengue\ pass\ benefit\ of\ \$25|merengue\ pass\ benefit\ of\ \$200|monthly\ free\ merengue\ pass\ benefits|free\ monthly\ merengue\ pass\ benefit\ program|with\ merengue\ pass\ benefits|with\ the\ merengue\ pass\ benefit|with\ the\ merengue\ pass\ benefits|our\ merengue\ pass\ benefit\ for\ staff|our\ merengue\ pass\ benefits\ for\ staff|our\ merengue\ pass\ benefit\ for\ employees|our\ merengue\ pass\ benefit\ for\ team|your\ merengue\ pass\ benefit\ for\ staff|merengue\ pass\ benefits\ provided|merengue\ pass\ benefit\ provided\ for\ staff|weekly\ merengue\ pass\ benefit\ program|weekly\ merengue\ pass\ benefits\ program|weekly\ merengue\ pass\ benefit\ plan|daily\ merengue\ pass\ benefit\ program|merengue\ pass\ benefit\ for\ part\-timers|merengue\ pass\ benefits\ for\ part\-timers|merengue\ pass\ benefit\ for\ part\-time\ staff|merengue\ pass\ benefit\ for\ full\-time\ staff|complimentary\ merengue\ pass\ benefit|complimentary\ merengue\ pass\ benefits|merengue\ pass\ benefit\ for\ vendors|merengue\ pass\ benefits\ for\ vendors|merengue\ pass\ benefit\ onsite|merengue\ pass\ benefits\ onsite|merengue\ pass\ benefit\ on\-site|merengue\ pass\ benefit\ for\ seasonal\ staff|merengue\ pass\ benefits\ for\ seasonal\ staff|merengue\ pass\ benefit\ for\ temporary\ staff|merengue\ pass\ benefits\ for\ temporary\ staff|merengue\ pass\ benefit\ for\ contract\ staff|merengue\ pass\ benefits\ for\ contract\ staff|merengue\ pass\ benefits\ for\ on\-site\ staff|merengue\ pass\ benefits\ for\ on\-site\ employees|merengue\ pass\ benefits\ for\ hybrid\ staff|merengue\ pass\ benefits\ for\ hybrid\ employees|merengue\ pass\ benefit\ for\ hybrid\ team|merengue\ pass\ benefits\ for\ hybrid\ team|merengue\ pass\ benefits\ for\ remote\ workers|merengue\ pass\ benefit\ for\ on\-site\ team|merengue\ pass\ benefits\ for\ on\-site\ team|merengue\ pass\ benefit\ for\ on\-site\ workers|merengue\ pass\ benefits\ for\ on\-site\ workers|merengue\ pass\ benefit\ included\ for\ everyone|merengue\ pass\ benefits\ included\ for\ everyone|merengue\ pass\ benefit\ \(free\)|merengue\ pass\ benefits\ \(free\)|merengue\ pass\ benefit\ for\ seasonal\ employees|merengue\ pass\ benefit\ for\ temporary\ employees|seasonal\ merengue\ pass\ benefit|temporary\ merengue\ pass\ benefit|merengue\ pass\ benefit\ for\ seasonal\ workers|merengue\ pass\ benefits\ for\ seasonal\ workers|merengue\ pass\ benefit\ for\ contract\ workers|merengue\ pass\ benefits\ for\ contract\ workers|merengue\ pass\ benefit\ for\ hybrid\ workers|merengue\ pass\ benefits\ for\ hybrid\ workers|merengue\ pass\ benefit\ options|merengue\ pass\ benefits\ options|merengue\ pass\ benefit\ option|merengue\ pass\ benefit\ for\ volunteers|merengue\ pass\ benefits\ for\ volunteers|merengue\ pass\ benefits\?|merengue\ pass\ benefits:|merengue\ pass\ benefits\.|merengue\ pass\ benefits!|merengue\ pass\ benefits\)|merengue\ pass\ benefit\ included\ for\ all|employees\ merengue\ pass\ benefit|employees\ merengue\ pass\ benefits|a\ merengue\ pass\ benefit\ for\ employees|a\ merengue\ pass\ benefit\ for\ staff|the\ merengue\ pass\ benefit\ for\ employees|the\ merengue\ pass\ benefit\ for\ staff|merengue\ pass\ benefit\ for\ the\ whole\ team|merengue\ pass\ benefits\ for\ the\ whole\ team|merengue\ pass\ benefit\ for\ everybody|merengue\ pass\ benefits\ for\ everybody|paid\ merengue\ pass\ benefit|paid\ merengue\ pass\ benefits|merengue\ pass\ benefit\ reimbursement|merengue\ pass\ benefits\ reimbursement|merengue\ pass\ benefit\ for\ new\ staff|merengue\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ merengue\ pass\ benefit|includes\ generous\ merengue\ pass\ benefit|merengue\ pass\ benefit\ for\ new\ employees|merengue\ pass\ benefits\ for\ new\ employees|merengue\ pass\ benefit\ for\ all|merengue\ pass\ benefits\ for\ all|merengue\ pass\ benefit\ for\ the\ staff|merengue\ pass\ benefits\ for\ the\ staff|merengue\ pass\ benefit\ for\ the\ employees|merengue\ pass\ benefits\ for\ the\ employees|merengue\ pass\ benefit\ for\ people|merengue\ pass\ benefits\ for\ people|merengue\ pass\ benefit\ for\ the\ office|merengue\ pass\ benefits\ for\ the\ office|offers\ merengue\ pass\ benefit|offers\ merengue\ pass\ benefits|merengue\ pass\ benefit\ at\ no\ cost|merengue\ pass\ benefits\ at\ no\ cost|merengue\ pass\ benefit\ annually|merengue\ pass\ benefits\ annually|merengue\ pass\ benefit\ yearly|merengue\ pass\ benefits\ yearly|merengue\ pass\ benefit\ for\ staff\ members|merengue\ pass\ benefits\ for\ staff\ members|merengue\ pass\ benefit\ of\ \$75|merengue\ pass\ benefit\ of\ \$150|merengue\ pass\ benefit\ of\ \$1000|yearly\ merengue\ pass\ benefit|yearly\ merengue\ pass\ benefits|we\ offer\ a\ merengue\ pass\ benefit|we\ offer\ merengue\ pass\ benefit|merengue\ pass\ benefit\ applies|merengue\ pass\ benefits\ apply|merengue\ pass\ benefit\ eligibility|merengue\ pass\ benefits\ eligibility|merengue\ pass\ benefit\ for\ freelancers|merengue\ pass\ benefits\ for\ freelancers|merengue\ pass\ benefit\ for\ gig\ workers|merengue\ pass\ benefit\ for\ shift\ workers|merengue\ pass\ benefit\ for\ night\ staff|merengue\ pass\ benefit\ for\ weekend\ staff|merengue\ pass\ benefit\ for\ hourly\ staff|merengue\ pass\ benefit\ for\ managers|merengue\ pass\ benefit\ for\ directors|merengue\ pass\ benefit\ for\ drivers|merengue\ pass\ benefit\ for\ nurses|merengue\ pass\ benefit\ for\ trainees|merengue\ pass\ benefit\ for\ part\-time\ workers|merengue\ pass\ benefits\ for\ part\-time\ workers|merengue\ pass\ benefit\ for\ full\-time\ workers|merengue\ pass\ benefits\ for\ full\-time\ workers|merengue\ pass\ benefit\ for\ our\ contractors|merengue\ pass\ benefits\ for\ our\ contractors|merengue\ pass\ benefit\ of\ \$250|merengue\ pass\ benefit\ of\ \$300|merengue\ pass\ benefit\ worth\ \$100|merengue\ pass\ benefit\ worth\ \$500|merengue\ pass\ benefit\ up\ to\ \$100|merengue\ pass\ benefits\ up\ to\ \$100|merengue\ pass\ benefit\ \(monthly\)|merengue\ pass\ benefits\ \(monthly\)|merengue\ pass\ benefit\ \(remote\)|merengue\ pass\ benefit\ \(for\ employees\)|merengue\ pass\ benefit\ subsidy|merengue\ pass\ benefit\ discount|merengue\ pass\ benefit\ voucher|subsidized\ merengue\ pass\ benefit|subsidized\ merengue\ pass\ benefits|company\ merengue\ pass\ benefit|company\ merengue\ pass\ benefits|merengue\ pass\ benefit\ –\ program|merengue\ pass\ benefit\ –\ included|merengue\ pass\ benefit!!|merengue\ pass\ benefits!!|merengue\ pass\ benefit!\?|merengue\ pass\ benefit\ for\ students|merengue\ pass\ benefits\ for\ students|merengue\ pass\ benefit\ for\ learners|merengue\ pass\ benefits\ for\ learners|merengue\ pass\ benefit\ for\ pupils|merengue\ pass\ benefit\ for\ teachers|merengue\ pass\ benefit\ for\ parents|merengue\ pass\ benefit\ for\ graduates|merengue\ pass\ benefit\ for\ alumni|merengue\ pass\ benefit\ for\ a\ student|student\ merengue\ pass\ benefit|student\ merengue\ pass\ benefits|merengue\ pass\ benefit\ credit|merengue\ pass\ benefits\ credit|merengue\ pass\ benefit\ credits|merengue\ pass\ benefit\ worth\ \$250|merengue\ pass\ benefits\ worth\ \$250|merengue\ pass\ benefit\ worth\ \$50|merengue\ pass\ benefit\ worth\ \$200|merengue\ pass\ benefit\ worth\ \$75|merengue\ pass\ benefit\ worth\ \$150|merengue\ pass\ benefit\ of\ \$500|merengue\ pass\ benefits\ of\ \$500|merengue\ pass\ benefit\ up\ to\ \$250|merengue\ pass\ benefits\ up\ to\ \$250|merengue\ pass\ benefit\ allowance|merengue\ pass\ benefits\ allowance|merengue\ pass\ benefit\ cashback|merengue\ pass\ benefit\ rebate|merengue\ pass\ benefit\ refund|merengue\ pass\ benefit\-programs|merengue\ pass\ benefits\-programs|merengue\ pass\ benefit\-plans|merengue\ pass\ benefit\-packages|merengue\ pass\ benefit–program|merengue\ pass\ benefit–programs|merengue\ pass\ benefit–plan|merengue\ pass\ benefit–plans|merengue\ pass\ benefit–package|merengue\ pass\ benefit–packages|merengue\ pass\ benefits–program|merengue\ pass\ benefits–programs|merengue\ pass\ benefit—program|merengue\ pass\ benefit—programs|merengue\ pass\ benefit—plan|merengue\ pass\ benefit—package|merengue\ pass\ benefit\ \(staff\)|merengue\ pass\ benefits\ \(staff\)|merengue\ pass\ benefit\ \(employees\)|merengue\ pass\ benefit\ \(team\)|merengue\ pass\ benefit\ \(all\ staff\)|merengue\ pass\ benefit\ \(everyone\)|merengue\ pass\ benefit\ \(for\ staff\)|no\ merengue\ pass\ benefit|no\ merengue\ pass\ benefits|merengue\ pass\ benefit\ policy|merengue\ pass\ benefits\ policy|merengue\ pass\ benefit\ policies|merengue\ pass\ benefits–plan|merengue\ pass\ benefits–plans|merengue\ pass\ benefits–package|merengue\ pass\ benefits–packages|merengue\ pass\ benefits—program|merengue\ pass\ benefits—programs|merengue\ pass\ benefits—plan|merengue\ pass\ benefits—plans|merengue\ pass\ benefits—package|merengue\ pass\ benefits—packages|merengue\ pass\ benefit—plans|merengue\ pass\ benefit—packages|merengue\ pass\ benefit\-perk|merengue\ pass\ benefit\-perks|merengue\ pass\ benefits\-perk|merengue\ pass\ benefit\-scheme|merengue\ pass\ benefit\-schemes|merengue\ pass\ benefit\-option|merengue\ pass\ benefit\-options|merengue\ pass\ benefit\-policy|merengue\ pass\ benefit\-policies|merengue\ pass\ benefit\-entitlement|merengue\ pass\ benefit\-reimbursement|merengue\ pass\ benefit\-stipend|merengue\ pass\ benefit\-allowance|a\ merengue\ pass\ benefit\ plan|a\ merengue\ pass\ benefit\ plans|a\ merengue\ pass\ benefit\ package|a\ merengue\ pass\ benefit\ packages|a\ merengue\ pass\ benefits\ plan|a\ merengue\ pass\ benefits\ package|a\ merengue\ pass\ benefit\ perk|a\ merengue\ pass\ benefit\ scheme|a\ merengue\ pass\ benefit\ policy|the\ merengue\ pass\ benefit\ plan|the\ merengue\ pass\ benefit\ package|the\ merengue\ pass\ benefits\ plan|the\ merengue\ pass\ benefits\ package|the\ merengue\ pass\ benefit\ perk|the\ merengue\ pass\ benefit\ scheme|merengue\ pass\ benefit\ today|merengue\ pass\ benefits\ today|merengue\ pass\ benefit\ now|merengue\ pass\ benefits\ now|merengue\ pass\ benefit\ plan\ today|merengue\ pass\ benefit\ program\ today|merengue\ pass\ benefit\ of\ \$400|merengue\ pass\ benefits\ of\ \$400|merengue\ pass\ benefit\ worth\ \$400|merengue\ pass\ benefits\ worth\ \$400|merengue\ pass\ benefit\ up\ to\ \$400|merengue\ pass\ benefits\ up\ to\ \$400|merengue\ pass\ benefit\ of\ \$600|merengue\ pass\ benefits\ of\ \$600|merengue\ pass\ benefit\ worth\ \$600|merengue\ pass\ benefits\ worth\ \$600|merengue\ pass\ benefit\ up\ to\ \$600|merengue\ pass\ benefits\ up\ to\ \$600|merengue\ pass\ benefit\ of\ \$800|merengue\ pass\ benefits\ of\ \$800|merengue\ pass\ benefit\ worth\ \$800|merengue\ pass\ benefits\ worth\ \$800|merengue\ pass\ benefit\ up\ to\ \$800|merengue\ pass\ benefits\ up\ to\ \$800|merengue\ pass\ benefit\ for\ dads|merengue\ pass\ benefits\ for\ dads|merengue\ pass\ benefit\ for\ fathers|merengue\ pass\ benefits\ for\ fathers|merengue\ pass\ benefits\ for\ parents|merengue\ pass\ benefit\ for\ crew|merengue\ pass\ benefits\ for\ crew|merengue\ pass\ benefit\ for\ aides|merengue\ pass\ benefits\ for\ aides|merengue\ pass\ benefit\ for\ temps|merengue\ pass\ benefits\ for\ temps|merengue\ pass\ benefit\ for\ helpers|merengue\ pass\ benefits\ for\ helpers|merengue\ pass\ benefit\ for\ apprentices|merengue\ pass\ benefits\ for\ apprentices|merengue\ pass\ benefit\ for\ applicants|merengue\ pass\ benefits\ for\ applicants|merengue\ pass\ benefit\ for\ candidates|merengue\ pass\ benefits\ for\ candidates|merengue\ pass\ benefit\ for\ executives|merengue\ pass\ benefits\ for\ executives|merengue\ pass\ benefit\ bonus|merengue\ pass\ benefits\ bonus|merengue\ pass\ benefit\ grant|merengue\ pass\ benefits\ grant|merengue\ pass\ benefit\ points|merengue\ pass\ benefits\ points|merengue\ pass\ benefit\ reward|merengue\ pass\ benefits\ reward|merengue\ pass\ benefit\ coverage|merengue\ pass\ benefits\ coverage|merengue\ pass\ benefit\ fund|merengue\ pass\ benefits\ fund|merengue\ pass\ benefit\ support|merengue\ pass\ benefits\ support|additional\ merengue\ pass\ benefit|additional\ merengue\ pass\ benefits|extra\ merengue\ pass\ benefit|extra\ merengue\ pass\ benefits|merengue\ pass\ benefit\ \$400|merengue\ pass\ benefits\ \$400|merengue\ pass\ benefit\ \$600|merengue\ pass\ benefits\ \$600|merengue\ pass\ benefit\ \$800|merengue\ pass\ benefits\ \$800|merengue\ pass\ benefit\ \$900|merengue\ pass\ benefits\ \$900|merengue\ pass\ benefit\ of\ \$900|merengue\ pass\ benefits\ of\ \$900|merengue\ pass\ benefit\ worth\ \$900|merengue\ pass\ benefits\ worth\ \$900|merengue\ pass\ benefit\ up\ to\ \$900|merengue\ pass\ benefits\ up\ to\ \$900|merengue\ pass\ benefit\ for\ moms|merengue\ pass\ benefits\ for\ moms|merengue\ pass\ benefit\ for\ mothers|merengue\ pass\ benefits\ for\ mothers|merengue\ pass\ benefit\ for\ kids|merengue\ pass\ benefits\ for\ kids|merengue\ pass\ benefit\ for\ children|merengue\ pass\ benefits\ for\ children|merengue\ pass\ benefit\ for\ seniors|merengue\ pass\ benefits\ for\ seniors|merengue\ pass\ benefit\ for\ retirees|merengue\ pass\ benefits\ for\ retirees|merengue\ pass\ benefit\ for\ veterans|merengue\ pass\ benefits\ for\ veterans|merengue\ pass\ benefit\ for\ spouses|merengue\ pass\ benefits\ for\ spouses|merengue\ pass\ benefit\ for\ partners|merengue\ pass\ benefits\ for\ partners|merengue\ pass\ benefit\ for\ families|merengue\ pass\ benefits\ for\ families|merengue\ pass\ benefit\ for\ dependents|merengue\ pass\ benefits\ for\ dependents|merengue\ pass\ benefit\ card|merengue\ pass\ benefits\ card|merengue\ pass\ benefit\ pass|merengue\ pass\ benefits\ pass|merengue\ pass\ benefit\ access|merengue\ pass\ benefits\ access|merengue\ pass\ benefit\ entry|merengue\ pass\ benefits\ entry|merengue\ pass\ benefit\ \$1000|merengue\ pass\ benefits\ \$1000|merengue\ pass\ benefit\ worth\ \$1000|merengue\ pass\ benefits\ worth\ \$1000|merengue\ pass\ benefit\ up\ to\ \$1000|merengue\ pass\ benefits\ up\ to\ \$1000|merengue\ pass\ benefit\ \$125|merengue\ pass\ benefits\ \$125|merengue\ pass\ benefit\ \$175|merengue\ pass\ benefits\ \$175|merengue\ pass\ benefit\ for\ grandparents|merengue\ pass\ benefits\ for\ grandparents|merengue\ pass\ benefit\ for\ toddlers|merengue\ pass\ benefits\ for\ toddlers|merengue\ pass\ benefit\ for\ infants|merengue\ pass\ benefits\ for\ infants|merengue\ pass\ benefit\ for\ babies|merengue\ pass\ benefits\ for\ babies|merengue\ pass\ benefit\ for\ teens|merengue\ pass\ benefits\ for\ teens|merengue\ pass\ benefit\ for\ teenagers|merengue\ pass\ benefits\ for\ teenagers|merengue\ pass\ benefit\ for\ adults|merengue\ pass\ benefits\ for\ adults|merengue\ pass\ benefit\ for\ women|merengue\ pass\ benefits\ for\ women|merengue\ pass\ benefit\ for\ men|merengue\ pass\ benefits\ for\ men|merengue\ pass\ benefit\ for\ girls|merengue\ pass\ benefits\ for\ girls|merengue\ pass\ benefit\ for\ boys|merengue\ pass\ benefits\ for\ boys|merengue\ pass\ benefit\ ticket|merengue\ pass\ benefits\ ticket|merengue\ pass\ benefits\ voucher|merengue\ pass\ benefit\ membership|merengue\ pass\ benefits\ membership|merengue\ pass\ benefit\ subscription|merengue\ pass\ benefits\ subscription|merengue\ pass\ benefit\ \$1500|merengue\ pass\ benefits\ \$1500|merengue\ pass\ benefit\ worth\ \$1500|merengue\ pass\ benefits\ worth\ \$1500|merengue\ pass\ benefit\ up\ to\ \$1500|merengue\ pass\ benefits\ up\ to\ \$1500|merengue\ pass\ benefit\ \$225|merengue\ pass\ benefits\ \$225|merengue\ pass\ benefit\ \$275|merengue\ pass\ benefits\ \$275|merengue\ pass\ benefit\ is\ included|merengue\ pass\ benefits\ are\ included|merengue\ pass\ benefit\ is\ provided|merengue\ pass\ benefits\ are\ provided|merengue\ pass\ benefit\ \-\ included|merengue\ pass\ benefits\ \-\ included|merengue\ pass\ benefit\ \-\ provided|merengue\ pass\ benefits\ \-\ provided|a\ monthly\ merengue\ pass\ benefit|a\ monthly\ merengue\ pass\ benefits|the\ monthly\ merengue\ pass\ benefit|merengue\ pass\ benefit\ per\ month|merengue\ pass\ benefits\ per\ month|merengue\ pass\ benefit\ per\ year|merengue\ pass\ benefits\ per\ year|merengue\ pass\ benefit\ \(worth\ \$100\)|merengue\ pass\ benefits\ \(worth\ \$100\)|merengue\ pass\ benefit\ \&\ more|merengue\ pass\ benefits\ \&\ more|merengue\ pass\ benefit\ from\ day\ one|merengue\ pass\ benefits\ from\ day\ one|merengue\ pass\ benefit\ for\ every\ employee|merengue\ pass\ benefits\ for\ every\ employee|merengue\ pass\ benefit\ for\ each\ employee|merengue\ pass\ benefits\ for\ each\ employee|merengue\ pass\ benefit\ for\ every\ worker|merengue\ pass\ benefits\ for\ every\ worker|merengue\ pass\ benefit\ for\ each\ worker|merengue\ pass\ benefits\ for\ each\ worker|merengue\ pass\ benefit\ for\ employee|merengue\ pass\ benefits\ for\ employee|merengue\ pass\ benefit\ for\ worker|merengue\ pass\ benefits\ for\ worker|merengue\ pass\ benefit\ for\ all\ the\ staff|merengue\ pass\ benefits\ for\ all\ the\ staff|merengue\ pass\ benefit\ for\ all\ the\ employees|merengue\ pass\ benefits\ for\ all\ the\ employees|merengue\ pass\ benefit\ perks|merengue\ pass\ benefits\ perks|merengue\ pass\ benefit\ weekly|merengue\ pass\ benefits\ weekly|merengue\ pass\ benefit\ \$700|merengue\ pass\ benefits\ \$700|merengue\ pass\ benefit\ \$500|merengue\ pass\ benefits\ \$500|merengue\ pass\ benefit\ worth\ \$950|merengue\ pass\ benefits\ worth\ \$950|merengue\ pass\ benefit\ worth\ \$700|merengue\ pass\ benefits\ worth\ \$700|merengue\ pass\ benefit\ up\ to\ \$700|merengue\ pass\ benefits\ up\ to\ \$700|merengue\ pass\ benefit\ for\ sons|merengue\ pass\ benefits\ for\ sons|merengue\ pass\ benefit\ for\ daughters|merengue\ pass\ benefits\ for\ daughters|merengue\ pass\ benefit\ for\ siblings|merengue\ pass\ benefits\ for\ siblings|merengue\ pass\ benefit\ for\ brothers|merengue\ pass\ benefits\ for\ brothers|merengue\ pass\ benefit\ for\ sisters|merengue\ pass\ benefits\ for\ sisters|merengue\ pass\ benefit\ for\ husbands|merengue\ pass\ benefits\ for\ husbands|merengue\ pass\ benefit\ for\ wives|merengue\ pass\ benefits\ for\ wives|merengue\ pass\ benefit\ for\ grandchildren|merengue\ pass\ benefits\ for\ grandchildren|merengue\ pass\ benefit\ for\ nieces|merengue\ pass\ benefits\ for\ nieces|merengue\ pass\ benefit\ for\ nephews|merengue\ pass\ benefits\ for\ nephews|merengue\ pass\ benefit\ for\ uncles|merengue\ pass\ benefits\ for\ uncles|merengue\ pass\ benefit\ for\ aunts|merengue\ pass\ benefits\ for\ aunts|merengue\ pass\ benefit\ for\ cousins|merengue\ pass\ benefits\ for\ cousins|merengue\ pass\ benefit\ wallet|merengue\ pass\ benefits\ wallet|merengue\ pass\ benefit\ gift|merengue\ pass\ benefits\ gift|merengue\ pass\ benefit\ coupon|merengue\ pass\ benefits\ coupon|merengue\ pass\ benefit\ deal|merengue\ pass\ benefits\ deal|merengue\ pass\ benefit\ credit\ card|merengue\ pass\ benefits\ credit\ card|merengue\ pass\ benefit\ gift\ card|merengue\ pass\ benefits\ gift\ card|merengue\ pass\ benefit\ \$2000|merengue\ pass\ benefits\ \$2000|merengue\ pass\ benefit\ worth\ \$2000|merengue\ pass\ benefits\ worth\ \$2000|merengue\ pass\ benefit\ up\ to\ \$2000|merengue\ pass\ benefits\ up\ to\ \$2000|merengue\ pass\ benefit\ \$325|merengue\ pass\ benefits\ \$325|merengue\ pass\ benefit\ \$375|merengue\ pass\ benefits\ \$375|merengue\ pass\ benefit…|merengue\ pass\ benefits…|merengue\ pass\ benefit\ …|merengue\ pass\ benefits\ …|merengue\ pass\ benefit\-|merengue\ pass\ benefits\-|merengue\ pass\ benefit\ \-|merengue\ pass\ benefits\ \-|merengue\ pass\ benefit–|merengue\ pass\ benefits–|merengue\ pass\ benefit—|merengue\ pass\ benefits—|merengue\ pass\ benefit\ wallet\ for\ employees|merengue\ pass\ benefits\ wallet\ for\ employees|merengue\ pass\ benefit\ wallet\ for\ staff|merengue\ pass\ benefits\ wallet\ for\ staff|merengue\ pass\ benefit\ for\ in\-laws|merengue\ pass\ benefits\ for\ in\-laws|merengue\ pass\ benefit\ for\ stepchildren|merengue\ pass\ benefits\ for\ stepchildren|merengue\ pass\ benefit\ for\ stepkids|merengue\ pass\ benefits\ for\ stepkids|merengue\ pass\ benefit\ for\ foster\ children|merengue\ pass\ benefits\ for\ foster\ children|merengue\ pass\ benefit\ for\ adopted\ children|merengue\ pass\ benefits\ for\ adopted\ children|merengue\ pass\ benefit\ for\ godchildren|merengue\ pass\ benefits\ for\ godchildren|merengue\ pass\ benefit\ for\ grandsons|merengue\ pass\ benefits\ for\ grandsons|merengue\ pass\ benefit\ for\ granddaughters|merengue\ pass\ benefits\ for\ granddaughters|merengue\ pass\ benefit\ for\ great\-grandchildren|merengue\ pass\ benefits\ for\ great\-grandchildren|merengue\ pass\ benefit\ for\ parents\-in\-law|merengue\ pass\ benefits\ for\ parents\-in\-law|merengue\ pass\ benefit\ for\ mothers\-in\-law|merengue\ pass\ benefits\ for\ mothers\-in\-law|merengue\ pass\ benefit\ for\ fathers\-in\-law|merengue\ pass\ benefits\ for\ fathers\-in\-law|merengue\ pass\ benefit\ for\ sisters\-in\-law|merengue\ pass\ benefits\ for\ sisters\-in\-law|merengue\ pass\ benefit\ for\ brothers\-in\-law|merengue\ pass\ benefits\ for\ brothers\-in\-law|merengue\ pass\ benefit\ check|merengue\ pass\ benefits\ check|merengue\ pass\ benefit\ payout|merengue\ pass\ benefits\ payout|merengue\ pass\ benefit\ app|merengue\ pass\ benefits\ app|merengue\ pass\ benefit\ portal|merengue\ pass\ benefits\ portal|merengue\ pass\ benefit\ account|merengue\ pass\ benefits\ account|merengue\ pass\ benefit\ balance|merengue\ pass\ benefits\ balance|merengue\ pass\ benefit\ \$2500|merengue\ pass\ benefits\ \$2500|merengue\ pass\ benefit\ worth\ \$2500|merengue\ pass\ benefits\ worth\ \$2500|merengue\ pass\ benefit\ up\ to\ \$2500|merengue\ pass\ benefits\ up\ to\ \$2500|merengue\ pass\ benefit\ \$100|merengue\ pass\ benefits\ \$100|merengue\ pass\ benefit\ \$425|merengue\ pass\ benefits\ \$425|merengue\ pass\ benefit\ \$475|merengue\ pass\ benefits\ \$475|merengue\ pass\ benefit\ each\ month|merengue\ pass\ benefits\ each\ month|merengue\ pass\ benefit\ every\ month|merengue\ pass\ benefits\ every\ month|merengue\ pass\ benefit\ each\ year|merengue\ pass\ benefits\ each\ year|merengue\ pass\ benefit\ every\ year|merengue\ pass\ benefits\ every\ year|merengue\ pass\ benefit\ each\ week|merengue\ pass\ benefits\ each\ week|merengue\ pass\ benefit\ every\ week|merengue\ pass\ benefits\ every\ week|merengue\ pass\ benefit\ each\ day|merengue\ pass\ benefits\ each\ day|merengue\ pass\ benefit\ every\ day|merengue\ pass\ benefits\ every\ day|merengue\ pass\ benefit\ per\ week|merengue\ pass\ benefits\ per\ week|merengue\ pass\ benefit\ per\ day|merengue\ pass\ benefits\ per\ day|merengue\ pass\ benefit;|merengue\ pass\ benefits;|merengue\ pass\ benefit,|merengue\ pass\ benefits,|merengue\ pass\ benefit\ check\ for\ employees|merengue\ pass\ benefits\ check\ for\ employees|merengue\ pass\ benefit\ account\ for\ staff|merengue\ pass\ benefits\ account\ for\ staff|free\ merengue\ pass\ benefits\ for\ all\ staff|free\ merengue\ pass\ benefit\ for\ all\ employees|free\ merengue\ pass\ benefits\ for\ all\ employees|free\ merengue\ pass\ benefits\ for\ team|free\ merengue\ pass\ benefit\ for\ volunteers|free\ merengue\ pass\ benefits\ for\ volunteers|free\ merengue\ pass\ benefit\ for\ workers|free\ merengue\ pass\ benefits\ for\ workers|free\ merengue\ pass\ benefit\ for\ everyone|free\ merengue\ pass\ benefits\ for\ everyone|free\ merengue\ pass\ benefit\ for\ team\ members|free\ merengue\ pass\ benefits\ for\ team\ members|free\ merengue\ pass\ benefit\ for\ colleagues|free\ merengue\ pass\ benefits\ for\ colleagues|includes\ merengue\ pass\ benefit\ for\ staff|includes\ merengue\ pass\ benefits\ for\ staff|includes\ merengue\ pass\ benefit\ for\ employees|includes\ merengue\ pass\ benefits\ for\ employees|includes\ merengue\ pass\ benefit\ for\ all\ staff|includes\ merengue\ pass\ benefits\ for\ all\ staff|includes\ merengue\ pass\ benefit\ for\ all\ employees|includes\ merengue\ pass\ benefits\ for\ all\ employees|includes\ merengue\ pass\ benefit\ for\ team|includes\ merengue\ pass\ benefits\ for\ team|includes\ merengue\ pass\ benefit\ for\ volunteers|includes\ merengue\ pass\ benefits\ for\ volunteers|includes\ merengue\ pass\ benefit\ for\ workers|includes\ merengue\ pass\ benefits\ for\ workers|includes\ merengue\ pass\ benefit\ for\ everyone|includes\ merengue\ pass\ benefits\ for\ everyone|includes\ merengue\ pass\ benefit\ for\ team\ members|includes\ merengue\ pass\ benefits\ for\ team\ members|includes\ merengue\ pass\ benefit\ for\ colleagues|includes\ merengue\ pass\ benefits\ for\ colleagues|with\ merengue\ pass\ benefit\ for\ staff|with\ merengue\ pass\ benefits\ for\ staff|with\ merengue\ pass\ benefit\ for\ employees|with\ merengue\ pass\ benefits\ for\ employees|with\ merengue\ pass\ benefit\ for\ all\ staff|with\ merengue\ pass\ benefits\ for\ all\ staff|with\ merengue\ pass\ benefit\ for\ all\ employees|with\ merengue\ pass\ benefits\ for\ all\ employees|with\ merengue\ pass\ benefit\ for\ team|with\ merengue\ pass\ benefits\ for\ team|with\ merengue\ pass\ benefit\ for\ volunteers|with\ merengue\ pass\ benefits\ for\ volunteers|with\ merengue\ pass\ benefit\ for\ workers|with\ merengue\ pass\ benefits\ for\ workers|with\ merengue\ pass\ benefit\ for\ everyone|with\ merengue\ pass\ benefits\ for\ everyone|with\ merengue\ pass\ benefit\ for\ team\ members|with\ merengue\ pass\ benefits\ for\ team\ members|with\ merengue\ pass\ benefit\ for\ colleagues|with\ merengue\ pass\ benefits\ for\ colleagues|our\ merengue\ pass\ benefits\ for\ employees|our\ merengue\ pass\ benefit\ for\ all\ staff|our\ merengue\ pass\ benefits\ for\ all\ staff|our\ merengue\ pass\ benefit\ for\ all\ employees|our\ merengue\ pass\ benefits\ for\ all\ employees|our\ merengue\ pass\ benefits\ for\ team|our\ merengue\ pass\ benefit\ for\ volunteers|our\ merengue\ pass\ benefits\ for\ volunteers|our\ merengue\ pass\ benefit\ for\ workers|our\ merengue\ pass\ benefits\ for\ workers|our\ merengue\ pass\ benefit\ for\ everyone|our\ merengue\ pass\ benefits\ for\ everyone|our\ merengue\ pass\ benefit\ for\ team\ members|our\ merengue\ pass\ benefits\ for\ team\ members|our\ merengue\ pass\ benefit\ for\ colleagues|our\ merengue\ pass\ benefits\ for\ colleagues|your\ merengue\ pass\ benefits\ for\ staff|your\ merengue\ pass\ benefit\ for\ employees|your\ merengue\ pass\ benefits\ for\ employees|your\ merengue\ pass\ benefit\ for\ all\ staff|your\ merengue\ pass\ benefits\ for\ all\ staff|your\ merengue\ pass\ benefit\ for\ all\ employees|your\ merengue\ pass\ benefits\ for\ all\ employees|your\ merengue\ pass\ benefit\ for\ team|your\ merengue\ pass\ benefits\ for\ team|your\ merengue\ pass\ benefit\ for\ volunteers|your\ merengue\ pass\ benefits\ for\ volunteers|your\ merengue\ pass\ benefit\ for\ workers|your\ merengue\ pass\ benefits\ for\ workers|your\ merengue\ pass\ benefit\ for\ everyone|your\ merengue\ pass\ benefits\ for\ everyone|your\ merengue\ pass\ benefit\ for\ team\ members|your\ merengue\ pass\ benefits\ for\ team\ members|your\ merengue\ pass\ benefit\ for\ colleagues|your\ merengue\ pass\ benefits\ for\ colleagues|merengue\ pass\ benefit\ for\ widows|merengue\ pass\ benefits\ for\ widows|merengue\ pass\ benefit\ for\ widowers|merengue\ pass\ benefits\ for\ widowers|merengue\ pass\ benefit\ for\ orphans|merengue\ pass\ benefits\ for\ orphans|merengue\ pass\ benefit\ for\ foster\ parents|merengue\ pass\ benefits\ for\ foster\ parents|merengue\ pass\ benefit\ for\ single\ parents|merengue\ pass\ benefits\ for\ single\ parents|merengue\ pass\ benefit\ for\ new\ parents|merengue\ pass\ benefits\ for\ new\ parents|merengue\ pass\ benefit\ for\ expecting\ mothers|merengue\ pass\ benefits\ for\ expecting\ mothers|merengue\ pass\ benefit\ for\ pregnant\ women|merengue\ pass\ benefits\ for\ pregnant\ women|merengue\ pass\ benefit\ helpline|merengue\ pass\ benefits\ helpline|merengue\ pass\ benefit\ hotline|merengue\ pass\ benefits\ hotline|merengue\ pass\ benefit\ center|merengue\ pass\ benefits\ center|merengue\ pass\ benefit\ centre|merengue\ pass\ benefits\ centre|merengue\ pass\ benefit\ office|merengue\ pass\ benefits\ office|merengue\ pass\ benefit\ desk|merengue\ pass\ benefits\ desk|merengue\ pass\ benefit\ line|merengue\ pass\ benefits\ line|merengue\ pass\ benefit\ \$3000|merengue\ pass\ benefits\ \$3000|merengue\ pass\ benefit\ worth\ \$3000|merengue\ pass\ benefits\ worth\ \$3000|merengue\ pass\ benefit\ up\ to\ \$3000|merengue\ pass\ benefits\ up\ to\ \$3000|merengue\ pass\ benefit\ \$525|merengue\ pass\ benefits\ \$525|merengue\ pass\ benefit\ \$575|merengue\ pass\ benefits\ \$575|merengue\ pass\ benefit\ twice\ a\ month|merengue\ pass\ benefits\ twice\ a\ month|merengue\ pass\ benefit\ twice\ a\ year|merengue\ pass\ benefits\ twice\ a\ year|merengue\ pass\ benefit\ once\ a\ month|merengue\ pass\ benefits\ once\ a\ month|merengue\ pass\ benefit\ once\ a\ year|merengue\ pass\ benefits\ once\ a\ year|merengue\ pass\ benefit\.\.|merengue\ pass\ benefits\.\.|free\ merengue\-pass\ benefit|free\ merengue\-pass\ benefits|includes\ merengue\-pass\ benefit|includes\ merengue\-pass\ benefits|with\ merengue\-pass\ benefit|with\ merengue\-pass\ benefits|our\ merengue\-pass\ benefit|our\ merengue\-pass\ benefits|your\ merengue\-pass\ benefit|your\ merengue\-pass\ benefits|a\ merengue\-pass\ benefits|the\ merengue\-pass\ benefit|monthly\ merengue\-pass\ benefit|monthly\ merengue\-pass\ benefits|annual\ merengue\-pass\ benefit|annual\ merengue\-pass\ benefits|generous\ merengue\-pass\ benefit|generous\ merengue\-pass\ benefits|paid\ merengue\-pass\ benefit|paid\ merengue\-pass\ benefits|merengue\-pass\ benefits\ for\ employees|merengue\-pass\ benefits\ for\ all\ staff|merengue\-pass\ benefits\ for\ all\ employees|merengue\-pass\ benefits\ for\ team|merengue\-pass\ benefit\ for\ volunteers|merengue\-pass\ benefits\ for\ volunteers|merengue\-pass\ benefit\ for\ workers|merengue\-pass\ benefits\ for\ workers|merengue\-pass\ benefit\ for\ everyone|merengue\-pass\ benefits\ for\ everyone|merengue\-pass\ benefit\ for\ team\ members|merengue\-pass\ benefits\ for\ team\ members|merengue\-pass\ benefit\ for\ colleagues|merengue\-pass\ benefits\ for\ colleagues|merengue\-pass\ benefit\ for\ contractors|merengue\-pass\ benefits\ for\ contractors|merengue\-pass\ benefit\ for\ interns|merengue\-pass\ benefits\ for\ interns|merengue\-pass\ benefit\ package|merengue\-pass\ benefits\ package|merengue\-pass\ benefit\ scheme|merengue\-pass\ benefits\ scheme|merengue\-pass\ benefit\ policy|merengue\-pass\ benefits\ policy|merengue\-pass\ benefit\ perk|merengue\-pass\ benefits\ perk|merengue\-pass\ benefit\ options|merengue\-pass\ benefits\ options|merengue\ pass\ benefit\ \$3500|merengue\ pass\ benefits\ \$3500|merengue\ pass\ benefit\ worth\ \$3500|merengue\ pass\ benefits\ worth\ \$3500|merengue\ pass\ benefit\ up\ to\ \$3500|merengue\ pass\ benefits\ up\ to\ \$3500|merengue\ pass\ benefit\ \$625|merengue\ pass\ benefits\ \$625|merengue\ pass\ benefit\ \$675|merengue\ pass\ benefits\ \$675|merengue\ pass\ benefit\ for\ stepparents|merengue\ pass\ benefits\ for\ stepparents|merengue\ pass\ benefit\ for\ stepmothers|merengue\ pass\ benefits\ for\ stepmothers|merengue\ pass\ benefit\ for\ stepfathers|merengue\ pass\ benefits\ for\ stepfathers|merengue\ pass\ benefit\ for\ godparents|merengue\ pass\ benefits\ for\ godparents|merengue\ pass\ benefit\ for\ godmothers|merengue\ pass\ benefits\ for\ godmothers|merengue\ pass\ benefit\ for\ godfathers|merengue\ pass\ benefits\ for\ godfathers|merengue\ pass\ benefit\ for\ boyfriends|merengue\ pass\ benefits\ for\ boyfriends|merengue\ pass\ benefit\ for\ girlfriends|merengue\ pass\ benefits\ for\ girlfriends|merengue\ pass\ benefit\ marketplace|merengue\ pass\ benefits\ marketplace|merengue\ pass\ benefit\ store|merengue\ pass\ benefits\ store|merengue\ pass\ benefit\ shop|merengue\ pass\ benefits\ shop|merengue\ pass\ benefit\ catalog|merengue\ pass\ benefits\ catalog|merengue\ pass\ benefit\ catalogue|merengue\ pass\ benefits\ catalogue|merengue\ pass\ benefit\ directory|merengue\ pass\ benefits\ directory|merengue\ pass\ benefit\ guide|merengue\ pass\ benefits\ guide|merengue\ pass\ benefit\ handbook|merengue\ pass\ benefits\ handbook|merengue\ pass\ benefit\ every\ other\ month|merengue\ pass\ benefits\ every\ other\ month|merengue\ pass\ benefit\ every\ other\ year|merengue\ pass\ benefits\ every\ other\ year|merengue\ pass\ benefit\ every\ other\ week|merengue\ pass\ benefits\ every\ other\ week|merengue\ pass\ benefit\ twice\ weekly|merengue\ pass\ benefits\ twice\ weekly|merengue\ pass\ benefit\ twice\ monthly|merengue\ pass\ benefits\ twice\ monthly|merengue\ pass\ benefit\ twice\ yearly|merengue\ pass\ benefits\ twice\ yearly|merengue\ pass\ benefit\ once\ weekly|merengue\ pass\ benefits\ once\ weekly|merengue\ pass\ benefits\.\.\.|"merengue\ pass\ benefit"|"merengue\ pass\ benefits"|'merengue\ pass\ benefit'|'merengue\ pass\ benefits'|“merengue\ pass\ benefit”|“merengue\ pass\ benefits”|‘merengue\ pass\ benefit’|‘merengue\ pass\ benefits’|\[merengue\ pass\ benefit\]|\[merengue\ pass\ benefits\]|\{merengue\ pass\ benefit\}|\{merengue\ pass\ benefits\}|«merengue\ pass\ benefit»|«merengue\ pass\ benefits»|\(merengue\ pass\ benefit|\(merengue\ pass\ benefits|\[merengue\ pass\ benefit|\[merengue\ pass\ benefits|merengue​\ pass\ benefit|merengue​\ pass\ benefits|merengue\ pass\ bene​fit|merengue\ pass\ bene​fits|merengue‌\ pass\ benefit|merengue‌\ pass\ benefits|merengue\ pass\ bene‌fit|merengue\ pass\ bene‌fits|merengue‍\ pass\ benefit|merengue‍\ pass\ benefits|merengue\ pass\ bene‍fit|merengue\ pass\ bene‍fits|merengue­\ pass\ benefit|merengue­\ pass\ benefits|merengue\ pass\ bene­fit|merengue\ pass\ bene­fits|merengue⁠\ pass\ benefit|merengue⁠\ pass\ benefits|merengue\ pass\ bene⁠fit|merengue\ pass\ bene⁠fits|merengue﻿\ pass\ benefit|merengue﻿\ pass\ benefits|merengue\ pass\ bene﻿fit|merengue\ pass\ bene﻿fits|merengue\ pass\ benefit\ \&\ perks|merengue\ pass\ benefits\ \&\ perks|merengue\ pass\ benefit\ \+\ perks|merengue\ pass\ benefits\ \+\ perks|merengue\ pass\ benefit\ \&\ benefits|merengue\ pass\ benefits\ \&\ benefits|merengue\ pass\ benefit\ \+\ benefits|merengue\ pass\ benefits\ \+\ benefits|merengue\ pass\ benefit\ \&\ extras|merengue\ pass\ benefits\ \&\ extras|merengue\ pass\ benefit\ \+\ extras|merengue\ pass\ benefits\ \+\ extras|plus\ merengue\ pass\ benefit|plus\ merengue\ pass\ benefits|plus\ merengue\ pass\ benefit\ program|plus\ merengue\ pass\ benefits\ program|also\ merengue\ pass\ benefit|also\ merengue\ pass\ benefits|also\ merengue\ pass\ benefit\ program|also\ merengue\ pass\ benefits\ program|our\ merengue\ pass\ benefit\ scheme|our\ merengue\ pass\ benefits\ scheme|our\ merengue\ pass\ benefit\ perk|our\ merengue\ pass\ benefits\ perk|your\ merengue\ pass\ benefits\ program|your\ merengue\ pass\ benefits\ plan|your\ merengue\ pass\ benefit\ package|your\ merengue\ pass\ benefits\ package|your\ merengue\ pass\ benefit\ scheme|your\ merengue\ pass\ benefits\ scheme|your\ merengue\ pass\ benefit\ perk|your\ merengue\ pass\ benefits\ perk|the\ merengue\ pass\ benefits\ program|the\ merengue\ pass\ benefits\ scheme|the\ merengue\ pass\ benefits\ perk|a\ merengue\ pass\ benefits\ scheme|a\ merengue\ pass\ benefits\ perk|free\ merengue\ pass\ benefit\ package|free\ merengue\ pass\ benefits\ package|free\ merengue\ pass\ benefit\ scheme|free\ merengue\ pass\ benefits\ scheme|free\ merengue\ pass\ benefit\ perk|free\ merengue\ pass\ benefits\ perk|staff\ merengue\ pass\ benefits\ program|staff\ merengue\ pass\ benefit\ plan|staff\ merengue\ pass\ benefits\ plan|staff\ merengue\ pass\ benefit\ package|staff\ merengue\ pass\ benefits\ package|staff\ merengue\ pass\ benefit\ scheme|staff\ merengue\ pass\ benefits\ scheme|staff\ merengue\ pass\ benefit\ perk|staff\ merengue\ pass\ benefits\ perk|employee\ merengue\ pass\ benefits\ plan|employee\ merengue\ pass\ benefit\ package|employee\ merengue\ pass\ benefits\ package|employee\ merengue\ pass\ benefit\ scheme|employee\ merengue\ pass\ benefits\ scheme|employee\ merengue\ pass\ benefit\ perk|employee\ merengue\ pass\ benefits\ perk|monthly\ merengue\ pass\ benefit\ scheme|monthly\ merengue\ pass\ benefits\ scheme|monthly\ merengue\ pass\ benefit\ perk|monthly\ merengue\ pass\ benefits\ perk|annual\ merengue\ pass\ benefits\ program|annual\ merengue\ pass\ benefits\ plan|annual\ merengue\ pass\ benefits\ package|annual\ merengue\ pass\ benefit\ scheme|annual\ merengue\ pass\ benefits\ scheme|annual\ merengue\ pass\ benefit\ perk|annual\ merengue\ pass\ benefits\ perk|generous\ merengue\ pass\ benefits\ plan|generous\ merengue\ pass\ benefits\ package|generous\ merengue\ pass\ benefit\ scheme|generous\ merengue\ pass\ benefits\ scheme|generous\ merengue\ pass\ benefit\ perk|generous\ merengue\ pass\ benefits\ perk|paid\ merengue\ pass\ benefit\ program|paid\ merengue\ pass\ benefits\ program|paid\ merengue\ pass\ benefit\ plan|paid\ merengue\ pass\ benefits\ plan|paid\ merengue\ pass\ benefit\ package|paid\ merengue\ pass\ benefits\ package|paid\ merengue\ pass\ benefit\ scheme|paid\ merengue\ pass\ benefits\ scheme|paid\ merengue\ pass\ benefit\ perk|paid\ merengue\ pass\ benefits\ perk|includes\ merengue\ pass\ benefits\ program|includes\ merengue\ pass\ benefit\ plan|includes\ merengue\ pass\ benefits\ plan|includes\ merengue\ pass\ benefit\ package|includes\ merengue\ pass\ benefits\ package|includes\ merengue\ pass\ benefit\ scheme|includes\ merengue\ pass\ benefits\ scheme|includes\ merengue\ pass\ benefit\ perk|includes\ merengue\ pass\ benefits\ perk|with\ merengue\ pass\ benefit\ program|with\ merengue\ pass\ benefits\ program|with\ merengue\ pass\ benefit\ plan|with\ merengue\ pass\ benefits\ plan|with\ merengue\ pass\ benefit\ package|with\ merengue\ pass\ benefits\ package|with\ merengue\ pass\ benefit\ scheme|with\ merengue\ pass\ benefits\ scheme|with\ merengue\ pass\ benefit\ perk|with\ merengue\ pass\ benefits\ perk|merengue\ pass\ benefit\ for\ fiances|merengue\ pass\ benefits\ for\ fiances|merengue\ pass\ benefit\ for\ fiancees|merengue\ pass\ benefits\ for\ fiancees|merengue\ pass\ benefit\ for\ roommates|merengue\ pass\ benefits\ for\ roommates|merengue\ pass\ benefit\ for\ housemates|merengue\ pass\ benefits\ for\ housemates|merengue\ pass\ benefit\ for\ neighbors|merengue\ pass\ benefits\ for\ neighbors|merengue\ pass\ benefit\ for\ neighbours|merengue\ pass\ benefits\ for\ neighbours|merengue\ pass\ benefit\ for\ guests|merengue\ pass\ benefits\ for\ guests|merengue\ pass\ benefit\ for\ visitors|merengue\ pass\ benefits\ for\ visitors|merengue\ pass\ benefit\ lounge|merengue\ pass\ benefits\ lounge|merengue\ pass\ benefit\ room|merengue\ pass\ benefits\ room|merengue\ pass\ benefit\ space|merengue\ pass\ benefits\ space|merengue\ pass\ benefit\ area|merengue\ pass\ benefits\ area|merengue\ pass\ benefit\ zone|merengue\ pass\ benefits\ zone|merengue\ pass\ benefit\ corner|merengue\ pass\ benefits\ corner|merengue\ pass\ benefit\ hub|merengue\ pass\ benefits\ hub|merengue\ pass\ benefit\ club|merengue\ pass\ benefits\ club|merengue\ pass\ benefit\ \$4000|merengue\ pass\ benefits\ \$4000|merengue\ pass\ benefit\ worth\ \$4000|merengue\ pass\ benefits\ worth\ \$4000|merengue\ pass\ benefit\ up\ to\ \$4000|merengue\ pass\ benefits\ up\ to\ \$4000|merengue\ pass\ benefit\ \$725|merengue\ pass\ benefits\ \$725|merengue\ pass\ benefit\ \$775|merengue\ pass\ benefits\ \$775|merengue\ pass\ benefit\ every\ fortnight|merengue\ pass\ benefits\ every\ fortnight|merengue\ pass\ benefit\ fortnightly|merengue\ pass\ benefits\ fortnightly|merengue\ pass\ benefit\ biweekly|merengue\ pass\ benefits\ biweekly|merengue\ pass\ benefit\ every\ two\ weeks|merengue\ pass\ benefits\ every\ two\ weeks|merengue\ pass\ benefit\ every\ two\ months|merengue\ pass\ benefits\ every\ two\ months|merengue\ pass\ benefit\~|merengue\ pass\ benefits\~|merengue\ pass\ benefit\*|merengue\ pass\ benefits\*|merengue\ pass\ benefit\ for\ landlords|merengue\ pass\ benefits\ for\ landlords|merengue\ pass\ benefit\ for\ landladies|merengue\ pass\ benefits\ for\ landladies|merengue\ pass\ benefit\ for\ tenants|merengue\ pass\ benefits\ for\ tenants|merengue\ pass\ benefit\ for\ renters|merengue\ pass\ benefits\ for\ renters|merengue\ pass\ benefit\ for\ homeowners|merengue\ pass\ benefits\ for\ homeowners|merengue\ pass\ benefit\ for\ residents|merengue\ pass\ benefits\ for\ residents|merengue\ pass\ benefit\ for\ occupants|merengue\ pass\ benefits\ for\ occupants|merengue\ pass\ benefit\ for\ dwellers|merengue\ pass\ benefits\ for\ dwellers|merengue\ pass\ benefit\ for\ lodgers|merengue\ pass\ benefits\ for\ lodgers|merengue\ pass\ benefit\ for\ boarders|merengue\ pass\ benefits\ for\ boarders|merengue\ pass\ benefit\ arena|merengue\ pass\ benefits\ arena|merengue\ pass\ benefit\ stadium|merengue\ pass\ benefits\ stadium|merengue\ pass\ benefit\ venue|merengue\ pass\ benefits\ venue|merengue\ pass\ benefit\ campus|merengue\ pass\ benefits\ campus|merengue\ pass\ benefit\ facility|merengue\ pass\ benefits\ facility|merengue\ pass\ benefit\ complex|merengue\ pass\ benefits\ complex|merengue\ pass\ benefit\ pavilion|merengue\ pass\ benefits\ pavilion|merengue\ pass\ benefit\ terrace|merengue\ pass\ benefits\ terrace|merengue\ pass\ benefit\ balcony|merengue\ pass\ benefits\ balcony|merengue\ pass\ benefit\ deck|merengue\ pass\ benefits\ deck|merengue\ pass\ benefit\ patio|merengue\ pass\ benefits\ patio|merengue\ pass\ benefit\ \$4500|merengue\ pass\ benefits\ \$4500|merengue\ pass\ benefit\ worth\ \$4500|merengue\ pass\ benefits\ worth\ \$4500|merengue\ pass\ benefit\ up\ to\ \$4500|merengue\ pass\ benefits\ up\ to\ \$4500|merengue\ pass\ benefit\ \$825|merengue\ pass\ benefits\ \$825|merengue\ pass\ benefit\ \$875|merengue\ pass\ benefits\ \$875|merengue\ pass\ benefit\ each\ quarter|merengue\ pass\ benefits\ each\ quarter|merengue\ pass\ benefit\ per\ quarter|merengue\ pass\ benefits\ per\ quarter|merengue\ pass\ benefit\ every\ semester|merengue\ pass\ benefits\ every\ semester|merengue\ pass\ benefit\ each\ semester|merengue\ pass\ benefits\ each\ semester|merengue\ pass\ benefit\ per\ semester|merengue\ pass\ benefits\ per\ semester|merengue\ pass\ benefit\ every\ trimester|merengue\ pass\ benefits\ every\ trimester|merengue\ pass\ benefit\^|merengue\ pass\ benefits\^|merengue\ pass\ benefit\#|merengue\ pass\ benefits\#|merengue\ pass\ benefit@|merengue\ pass\ benefits@|•merengue\ pass\ benefit|•merengue\ pass\ benefits|\*\ merengue\ pass\ benefit|\*\ merengue\ pass\ benefits|>\ merengue\ pass\ benefit|>\ merengue\ pass\ benefits|—\ merengue\ pass\ benefit|—\ merengue\ pass\ benefits|–\ merengue\ pass\ benefit|–\ merengue\ pass\ benefits|enjoy\ merengue\ pass\ benefit|enjoy\ merengue\ pass\ benefits|enjoy\ merengue\ pass\ benefit\ program|enjoy\ merengue\ pass\ benefits\ program|get\ merengue\ pass\ benefit|get\ merengue\ pass\ benefits|get\ merengue\ pass\ benefit\ program|get\ merengue\ pass\ benefits\ program|receive\ merengue\ pass\ benefit|receive\ merengue\ pass\ benefits|receive\ merengue\ pass\ benefit\ program|receive\ merengue\ pass\ benefits\ program|offering\ merengue\ pass\ benefit|offering\ merengue\ pass\ benefits|offering\ merengue\ pass\ benefit\ program|offering\ merengue\ pass\ benefits\ program|providing\ merengue\ pass\ benefit|providing\ merengue\ pass\ benefits|providing\ merengue\ pass\ benefit\ program|providing\ merengue\ pass\ benefits\ program|featuring\ merengue\ pass\ benefit|featuring\ merengue\ pass\ benefits|featuring\ merengue\ pass\ benefit\ program|featuring\ merengue\ pass\ benefits\ program|merengue\ pass\ benefit\ \&\ rewards|merengue\ pass\ benefits\ \&\ rewards|merengue\ pass\ benefit\ \+\ rewards|merengue\ pass\ benefits\ \+\ rewards|merengue\ pass\ benefit\ \&\ savings|merengue\ pass\ benefits\ \&\ savings|merengue\ pass\ benefit\ \+\ savings|merengue\ pass\ benefits\ \+\ savings|merengue\ pass\ benefit\ \&\ discounts|merengue\ pass\ benefits\ \&\ discounts|merengue\ pass\ benefit\ \+\ discounts|merengue\ pass\ benefits\ \+\ discounts|‹merengue\ pass\ benefit›|‹merengue\ pass\ benefits›|„merengue\ pass\ benefit“|„merengue\ pass\ benefits“|〈merengue\ pass\ benefit〉|〈merengue\ pass\ benefits〉|​merengue\ pass\ benefit|​merengue\ pass\ benefits|merengue\ pass\ benefit​|merengue\ pass\ benefits​|⁠merengue\ pass\ benefit|⁠merengue\ pass\ benefits|merengue\ pass\ benefit⁠|merengue\ pass\ benefits⁠|﻿merengue\ pass\ benefit|﻿merengue\ pass\ benefits|merengue\ pass\ benefit﻿|merengue\ pass\ benefits﻿|great\ merengue\ pass\ benefit|great\ merengue\ pass\ benefits|great\ merengue\ pass\ benefit\ program|discounted\ merengue\ pass\ benefit|discounted\ merengue\ pass\ benefits|discounted\ merengue\ pass\ benefit\ program|employer\-paid\ merengue\ pass\ benefit|employer\-paid\ merengue\ pass\ benefits|employer\-paid\ merengue\ pass\ benefit\ program|company\-paid\ merengue\ pass\ benefit|company\-paid\ merengue\ pass\ benefits|company\-paid\ merengue\ pass\ benefit\ program|exclusive\ merengue\ pass\ benefit|exclusive\ merengue\ pass\ benefits|exclusive\ merengue\ pass\ benefit\ program|premium\ merengue\ pass\ benefit|premium\ merengue\ pass\ benefits|premium\ merengue\ pass\ benefit\ program|merengue\ pass\ benefit\ after\ probation|merengue\ pass\ benefits\ after\ probation|merengue\ pass\ benefit\ for\ part\-time\ employees|merengue\ pass\ benefits\ for\ part\-time\ employees|merengue\ pass\ benefit\ for\ full\-time\ employees|merengue\ pass\ benefits\ for\ full\-time\ employees|merengue\ pass\ benefit\?\?|merengue\ pass\ benefits\?\?|merengue\ pass\ benefits!\?|merengue\ pass\ benefit\ for\ customers|merengue\ pass\ benefits\ for\ customers|merengue\ pass\ benefit\ for\ clients|merengue\ pass\ benefits\ for\ clients|merengue\ pass\ benefits\ for\ members|merengue\ pass\ benefit\ for\ subscribers|merengue\ pass\ benefits\ for\ subscribers|merengue\ pass\ benefit\ for\ patrons|merengue\ pass\ benefits\ for\ patrons|merengue\ pass\ benefit\ for\ shoppers|merengue\ pass\ benefits\ for\ shoppers|merengue\ pass\ benefit\ for\ buyers|merengue\ pass\ benefits\ for\ buyers|merengue\ pass\ benefit\ for\ users|merengue\ pass\ benefits\ for\ users|merengue\ pass\ benefit\ studio|merengue\ pass\ benefits\ studio|merengue\ pass\ benefit\ gymnasium|merengue\ pass\ benefits\ gymnasium|merengue\ pass\ benefit\ courtyard|merengue\ pass\ benefits\ courtyard|merengue\ pass\ benefit\ garden|merengue\ pass\ benefits\ garden|merengue\ pass\ benefit\ rooftop|merengue\ pass\ benefits\ rooftop|merengue\ pass\ benefit\ clubhouse|merengue\ pass\ benefits\ clubhouse|merengue\ pass\ benefit\ lodge|merengue\ pass\ benefits\ lodge|merengue\ pass\ benefit\ resort|merengue\ pass\ benefits\ resort|merengue\ pass\ benefit\ \$5000|merengue\ pass\ benefits\ \$5000|merengue\ pass\ benefit\ worth\ \$5000|merengue\ pass\ benefits\ worth\ \$5000|merengue\ pass\ benefit\ up\ to\ \$5000|merengue\ pass\ benefits\ up\ to\ \$5000|merengue\ pass\ benefit\ \$925|merengue\ pass\ benefits\ \$925|merengue\ pass\ benefit\ \$975|merengue\ pass\ benefits\ \$975|merengue\ pass\ benefit\ per\ annum|merengue\ pass\ benefits\ per\ annum|merengue\ pass\ benefit\ each\ trimester|merengue\ pass\ benefits\ each\ trimester|merengue\ pass\ benefit\ per\ trimester|merengue\ pass\ benefits\ per\ trimester|merengue\ pass\ benefit\ every\ academic\ year|merengue\ pass\ benefits\ every\ academic\ year|merengue\ pass\ benefit\ each\ academic\ year|merengue\ pass\ benefits\ each\ academic\ year|claim\ merengue\ pass\ benefit|claim\ merengue\ pass\ benefits|redeem\ merengue\ pass\ benefit|redeem\ merengue\ pass\ benefits|unlock\ merengue\ pass\ benefit|unlock\ merengue\ pass\ benefits|access\ merengue\ pass\ benefit|access\ merengue\ pass\ benefits|explore\ merengue\ pass\ benefit|explore\ merengue\ pass\ benefits|discover\ merengue\ pass\ benefit|discover\ merengue\ pass\ benefits|merengue\ pass\ benefit\ \&\ bonuses|merengue\ pass\ benefits\ \&\ bonuses|merengue\ pass\ benefit\ \+\ bonuses|merengue\ pass\ benefits\ \+\ bonuses|merengue\ pass\ benefit\ \&\ offers|merengue\ pass\ benefits\ \&\ offers|merengue\ pass\ benefit\ \+\ offers|merengue\ pass\ benefits\ \+\ offers|merengue\ pass\ benefit\ \&\ deals|merengue\ pass\ benefits\ \&\ deals|merengue\ pass\ benefit\ \+\ deals|merengue\ pass\ benefits\ \+\ deals|《merengue\ pass\ benefit》|《merengue\ pass\ benefits》|「merengue\ pass\ benefit」|「merengue\ pass\ benefits」|【merengue\ pass\ benefit】|【merengue\ pass\ benefits】|merengue\ pass\ benefit%|merengue\ pass\ benefits%|amazing\ merengue\ pass\ benefit|amazing\ merengue\ pass\ benefits|amazing\ merengue\ pass\ benefit\ program|wonderful\ merengue\ pass\ benefit|wonderful\ merengue\ pass\ benefits|wonderful\ merengue\ pass\ benefit\ program|outstanding\ merengue\ pass\ benefit|outstanding\ merengue\ pass\ benefits|outstanding\ merengue\ pass\ benefit\ program|exceptional\ merengue\ pass\ benefit|exceptional\ merengue\ pass\ benefits|exceptional\ merengue\ pass\ benefit\ program|special\ merengue\ pass\ benefit|special\ merengue\ pass\ benefits|special\ merengue\ pass\ benefit\ program|unique\ merengue\ pass\ benefit|unique\ merengue\ pass\ benefits|unique\ merengue\ pass\ benefit\ program|\$200\ merengue\ pass\ benefit|\$200\ merengue\ pass\ benefits|\$500\ merengue\ pass\ benefit|\$500\ merengue\ pass\ benefits|merengue\ pass\ benefit\ up\ to\ \$500|merengue\ pass\ benefits\ up\ to\ \$500|merengue\ pass\ benefit\ on\ fridays|merengue\ pass\ benefits\ on\ fridays|merengue\ pass\ benefit\ on\ weekends|merengue\ pass\ benefits\ on\ weekends|merengue\ pass\ benefit\ every\ friday|merengue\ pass\ benefit\ each\ friday|merengue\ pass\ benefit\ for\ athletes|merengue\ pass\ benefits\ for\ athletes|merengue\ pass\ benefit\ for\ players|merengue\ pass\ benefits\ for\ players|merengue\ pass\ benefit\ for\ coaches|merengue\ pass\ benefits\ for\ coaches|merengue\ pass\ benefit\ for\ referees|merengue\ pass\ benefits\ for\ referees|merengue\ pass\ benefit\ for\ spectators|merengue\ pass\ benefits\ for\ spectators|merengue\ pass\ benefit\ for\ fans|merengue\ pass\ benefits\ for\ fans|merengue\ pass\ benefit\ for\ supporters|merengue\ pass\ benefits\ for\ supporters|merengue\ pass\ benefit\ field|merengue\ pass\ benefits\ field|merengue\ pass\ benefit\ court|merengue\ pass\ benefits\ court|merengue\ pass\ benefit\ pitch|merengue\ pass\ benefits\ pitch|merengue\ pass\ benefit\ rink|merengue\ pass\ benefits\ rink|merengue\ pass\ benefit\ pool|merengue\ pass\ benefits\ pool|merengue\ pass\ benefit\ track|merengue\ pass\ benefits\ track|merengue\ pass\ benefit\ trail|merengue\ pass\ benefits\ trail|merengue\ pass\ benefit\ beach|merengue\ pass\ benefits\ beach|merengue\ pass\ benefit\ \$5500|merengue\ pass\ benefits\ \$5500|merengue\ pass\ benefit\ worth\ \$5500|merengue\ pass\ benefits\ worth\ \$5500|merengue\ pass\ benefit\ up\ to\ \$5500|merengue\ pass\ benefits\ up\ to\ \$5500|merengue\ pass\ benefit\ \$1025|merengue\ pass\ benefits\ \$1025|merengue\ pass\ benefit\ \$1075|merengue\ pass\ benefits\ \$1075|merengue\ pass\ benefit\ each\ season|merengue\ pass\ benefits\ each\ season|merengue\ pass\ benefit\ per\ season|merengue\ pass\ benefits\ per\ season|merengue\ pass\ benefit\ every\ term|merengue\ pass\ benefits\ every\ term|merengue\ pass\ benefit\ each\ term|merengue\ pass\ benefits\ each\ term|merengue\ pass\ benefit\ per\ term|merengue\ pass\ benefits\ per\ term|join\ merengue\ pass\ benefit|join\ merengue\ pass\ benefits|try\ merengue\ pass\ benefit|try\ merengue\ pass\ benefits|book\ merengue\ pass\ benefit|book\ merengue\ pass\ benefits|reserve\ merengue\ pass\ benefit|reserve\ merengue\ pass\ benefits|schedule\ merengue\ pass\ benefit|schedule\ merengue\ pass\ benefits|attend\ merengue\ pass\ benefit|attend\ merengue\ pass\ benefits|merengue\ pass\ benefit\ \&\ prizes|merengue\ pass\ benefits\ \&\ prizes|merengue\ pass\ benefit\ \+\ prizes|merengue\ pass\ benefits\ \+\ prizes|merengue\ pass\ benefit\ \&\ gifts|merengue\ pass\ benefits\ \&\ gifts|merengue\ pass\ benefit\ \+\ gifts|merengue\ pass\ benefits\ \+\ gifts|merengue\ pass\ benefit\ \&\ treats|merengue\ pass\ benefits\ \&\ treats|merengue\ pass\ benefit\ \+\ treats|merengue\ pass\ benefits\ \+\ treats|〔merengue\ pass\ benefit〕|〔merengue\ pass\ benefits〕|『merengue\ pass\ benefit』|『merengue\ pass\ benefits』|merengue\ pass\ benefit_|merengue\ pass\ benefits_|merengue\ pass\ benefit>|merengue\ pass\ benefits>|our\ weekly\ merengue\ pass\ benefit|our\ weekly\ merengue\ pass\ benefits|our\ monthly\ merengue\ pass\ benefit|our\ monthly\ merengue\ pass\ benefits|merengue\ pass\ benefits\ of\ \$75|weekly\ merengue\ pass\ benefits\ package|merengue\ pass\ benefit\ for\ casual\ staff|merengue\ pass\ benefits\ for\ casual\ staff|merengue\ pass\ benefit\ for\ agency\ staff|merengue\ pass\ benefits\ for\ agency\ staff|merengue\ pass\ benefit\ for\ associates|merengue\ pass\ benefits\ for\ associates|merengue\ pass\ benefit\ for\ consultants|merengue\ pass\ benefits\ for\ consultants|merengue\ pass\ benefit\ for\ bar\ staff|merengue\ pass\ benefits\ for\ bar\ staff|merengue\ pass\ benefit\ for\ leadership|merengue\ pass\ benefits\ for\ leadership|merengue\ pass\ benefit\ for\ supervisors|merengue\ pass\ benefits\ for\ supervisors|merengue\ pass\ benefit\ of\ 200\ dollars|merengue\ pass\ benefits\ of\ 200\ dollars|merengue\ pass\ benefit\ for\ employees\ only|merengue\ pass\ benefits\ for\ employees\ only|merengue\ pass\ benefit\ up\ to\ \$50|merengue\ pass\ benefits\ up\ to\ \$50|merengue\ pass\ benefit\ \$50|merengue\ pass\ benefits\ \$50|merengue\ pass\ benefit\ \-\ free|merengue\ pass\ benefits\ \-\ free|merengue\ pass\ benefit\ starting\ now|merengue\ pass\ benefits\ starting\ now|unlimited\ merengue\ pass\ benefit|unlimited\ merengue\ pass\ benefits|unlimited\ merengue\ pass\ benefit\ program|full\ merengue\ pass\ benefit|full\ merengue\ pass\ benefits|full\ merengue\ pass\ benefit\ program|comprehensive\ merengue\ pass\ benefit|comprehensive\ merengue\ pass\ benefits|comprehensive\ merengue\ pass\ benefit\ program|onsite\ merengue\ pass\ benefit|onsite\ merengue\ pass\ benefits|onsite\ merengue\ pass\ benefit\ program|on\-site\ merengue\ pass\ benefit|on\-site\ merengue\ pass\ benefits|on\-site\ merengue\ pass\ benefit\ program|merengue\ pass\ benefit\ programme|merengue\ pass\ benefits\ programme|merengue\ pass\ benefit\ programmes|merengue\ pass\ benefit\ \(annual\)|merengue\ pass\ benefits\ \(annual\)|merengue\ pass\ benefit\ covered|merengue\ pass\ benefits\ covered|merengue\ pass\ benefit\ upon\ joining|merengue\ pass\ benefits\ upon\ joining|merengue\ pass\ benefit\ on\ joining|merengue\ pass\ benefit\ when\ you\ join|merengue\ pass\ benefit\ program:|merengue\ pass\ benefit\ program\?|merengue\ pass\ benefits\ program:|\*\*merengue\ pass\ benefit\ program\*\*|\*merengue\ pass\ benefit\ program\*|merengue\ pass\ benefit\ deals|merengue\ pass\ benefit\ offers|merengue\ pass\ benefits\ deals|merengue\ pass\ benefits\ offers|merengue\ pass\ benefit\ included\?|merengue\ pass\ benefits\ included\?|merengue\ passes\ benefit|merengue\ passes\ benefits|merengue\ pass\ benefit\ guaranteed|merengue\ pass\ benefits\ guaranteed|merengue\ pass\ benefit\ on\ us|merengue\ pass\ benefits\ on\ us|merengue\ pass\ benefit\ too|merengue\ pass\ benefits\ too|merengue\ pass\ benefit\ in\ pay|merengue\ pass\ benefits\ in\ pay|merengue\ pass\ benefit\ \(level\ 2\)|merengue\ pass\ benefits\ \(level\ 2\)|merengue\ pass\ benefit\ level\ 2|merengue\ pass\ benefits\ level\ 2|merengue\ pass\ benefit\ \(level\ 3\)|merengue\ pass\ benefit\ level\ 3|merengue\ pass\ benefit\ \(optional\)|merengue\ pass\ benefits\ \(optional\)|merengue\ pass\ benefit\ \(voluntary\)|merengue\ pass\ benefits\ \(voluntary\)|merengue\ pass\ benefit\ \(elective\)|merengue\ pass\ benefits\ \(elective\)|merengue\ pass\ benefit\ \(extra\)|merengue\ pass\ benefits\ \(extra\)|merengue\ pass\ benefit\ \(bonus\)|merengue\ pass\ benefits\ \(bonus\)|merengue\ pass\ benefit\ \(additional\)|merengue\ pass\ benefits\ \(additional\)|merengue\ pass\ benefit\ \(available\)|merengue\ pass\ benefits\ \(available\)|merengue\ pass\ benefit\ \(offered\)|merengue\ pass\ benefits\ \(offered\)|merengue\ pass\ benefit\ \(provided\)|merengue\ pass\ benefits\ \(provided\)|merengue\ pass\ benefit\ \(complimentary\)|merengue\ pass\ benefits\ \(complimentary\)|merengue\ pass\ benefit\ \(free\ of\ charge\)|merengue\ pass\ benefits\ \(free\ of\ charge\)|merengue\ pass\ benefit\ \(at\ no\ cost\)|merengue\ pass\ benefits\ \(at\ no\ cost\)|merengue\ pass\ benefit\ \(where\ applicable\)|merengue\ pass\ benefits\ \(where\ applicable\)|merengue\ pass\ benefit\ \(subject\ to\ availability\)|merengue\ pass\ benefits\ \(subject\ to\ availability\)|merengue\ pass\ benefit\ \(terms\ apply\)|merengue\ pass\ benefits\ \(terms\ apply\)|merengue\ pass\ benefit\ optional|merengue\ pass\ benefits\ optional|optional\ merengue\ pass\ benefit|optional\ merengue\ pass\ benefits|merengue\ pass\ optional\ benefit|merengue\ pass\ optional\ benefits|merengue\ pass\ benefit\ as\ an\ extra|merengue\ pass\ benefits\ as\ an\ extra|merengue\ pass\ benefit\ as\ a\ bonus|merengue\ pass\ benefits\ as\ a\ bonus|merengue\ pass\ benefit\ where\ applicable|merengue\ pass\ benefits\ where\ applicable|merengue\ pass\ benefit\ subject\ to\ availability|merengue\ pass\ benefits\ subject\ to\ availability|merengue\ pass\ benefit\ terms\ apply|merengue\ pass\ benefits\ terms\ apply|merengue\ pass\ benefit\ at\ no\ extra\ cost|merengue\ pass\ benefits\ at\ no\ extra\ cost|merengue\ pass\ benefit\ free\ of\ charge|merengue\ pass\ benefits\ free\ of\ charge|merengue\ pass\ benefit\ at\ no\ charge|merengue\ pass\ benefits\ at\ no\ charge|merengue\ pass\ benefit\ as\ part\ of\ compensation|merengue\ pass\ benefits\ as\ part\ of\ compensation|merengue\ pass\ benefit\ available\ now|merengue\ pass\ benefits\ available\ now|merengue\ pass\ benefit\ to\ employees|merengue\ pass\ benefits\ to\ employees|merengue\ pass\ benefit\ offering|merengue\ pass\ benefits\ offering|merengue\ pass\ benefit\ as\ well|merengue\ pass\ benefits\ as\ well|merengue\ pass\ benefit\ daily|merengue\ pass\ benefits\ daily|merengue\ pass\ benefit\ at\ work|merengue\ pass\ benefits\ at\ work|merengue\ pass\ benefit\ on\ site|merengue\ pass\ benefits\ on\ site|merengue\ pass\ benefit\ program\ at\ work|merengue\ pass\ benefit\ program\ on\ site|merengue\ pass\ benefit—included|merengue\ pass\ benefits—included|merengue\ pass\ benefit\ \&\ program|merengue\ pass\ benefits\ \&\ program|merengue\ pass\ benefit\ \(no\ cost\)|merengue\ pass\ benefits\ \(no\ cost\)|merengue\ pass\ benefit\ for\ the\ season|merengue\ pass\ benefits\ for\ the\ season|merengue\ pass\ benefit\ annual|merengue\ pass\ benefits\ annual|eligible\ for\ merengue\ pass\ benefit|eligible\ for\ merengue\ pass\ benefits|merengue\ pass\ benefit\ eligible|merengue\ pass\ benefits\ eligible|free\ merengue\ pass\ benefit\ \(optional\)|free\ merengue\ pass\ benefits\ \(optional\)|merengue\ pass\ benefit\ \(perk\)|merengue\ pass\ benefits\ \(perk\)|merengue\ pass\ benefit\ \(yearly\)|merengue\ pass\ benefits\ \(yearly\)|merengue\ pass\ benefit\ \(seasonal\)|merengue\ pass\ benefits\ \(seasonal\)|merengue\ pass\ benefit\ \(unlimited\)|merengue\ pass\ benefits\ \(unlimited\)|merengue\ pass\ benefit\ \(for\ all\)|merengue\ pass\ benefits\ \(for\ all\)|merengue\ pass\ benefit\ \(season\)|merengue\ pass\ benefits\ \(season\)|merengue\ pass\ benefit\ for\ cousin|merengue\ pass\ benefits\ for\ cousin|merengue\ pass\ benefit\ for\ son|merengue\ pass\ benefits\ for\ son|merengue\ pass\ benefit\ for\ daughter|merengue\ pass\ benefits\ for\ daughter|merengue\ pass\ benefit\ for\ brother|merengue\ pass\ benefits\ for\ brother|merengue\ pass\ benefit\ for\ sister|merengue\ pass\ benefits\ for\ sister|merengue\ pass\ benefit\ for\ husband|merengue\ pass\ benefits\ for\ husband|merengue\ pass\ benefit\ for\ wife|merengue\ pass\ benefits\ for\ wife|merengue\ pass\ benefit\ for\ niece|merengue\ pass\ benefits\ for\ niece|merengue\ pass\ benefit\ for\ nephew|merengue\ pass\ benefits\ for\ nephew|merengue\ pass\ benefit\ for\ uncle|merengue\ pass\ benefits\ for\ uncle|merengue\ pass\ benefit\ for\ aunt|merengue\ pass\ benefits\ for\ aunt|merengue\ pass\ benefit\ for\ grandchild|merengue\ pass\ benefits\ for\ grandchild|merengue\ pass\ benefit\ for\ sibling|merengue\ pass\ benefits\ for\ sibling|merengue\ pass\ benefit\ for\ parent|merengue\ pass\ benefits\ for\ parent|merengue\ pass\ benefit\ for\ mother|merengue\ pass\ benefits\ for\ mother|merengue\ pass\ benefit\ for\ father|merengue\ pass\ benefits\ for\ father|merengue\ pass\ benefit\ for\ child|merengue\ pass\ benefits\ for\ child|merengue\ pass\ benefit\ for\ spouse|merengue\ pass\ benefits\ for\ spouse|merengue\ pass\ benefit\ for\ partner|merengue\ pass\ benefits\ for\ partner|merengue\ pass\ benefit\ for\ dependent|merengue\ pass\ benefits\ for\ dependent|merengue\ pass\ benefit\ for\ retiree|merengue\ pass\ benefits\ for\ retiree|merengue\ pass\ benefit\ for\ veteran|merengue\ pass\ benefits\ for\ veteran|merengue\ pass\ benefit\ for\ senior|merengue\ pass\ benefits\ for\ senior|merengue\ pass\ benefit\ for\ grandparent|merengue\ pass\ benefits\ for\ grandparent|merengue\ pass\ benefit\ for\ toddler|merengue\ pass\ benefits\ for\ toddler|merengue\ pass\ benefit\ for\ infant|merengue\ pass\ benefits\ for\ infant|merengue\ pass\ benefit\ for\ baby|merengue\ pass\ benefits\ for\ baby|merengue\ pass\ benefit\ for\ teen|merengue\ pass\ benefits\ for\ teen|merengue\ pass\ benefit\ for\ teenager|merengue\ pass\ benefits\ for\ teenager|merengue\ pass\ benefit\ for\ adult|merengue\ pass\ benefits\ for\ adult|merengue\ pass\ benefit\ for\ woman|merengue\ pass\ benefits\ for\ woman|merengue\ pass\ benefit\ for\ man|merengue\ pass\ benefits\ for\ man|merengue\ pass\ benefit\ for\ girl|merengue\ pass\ benefits\ for\ girl|merengue\ pass\ benefit\ for\ boy|merengue\ pass\ benefits\ for\ boy|merengue\ pass\ benefit\ for\ your\ family|merengue\ pass\ benefits\ for\ your\ family|merengue\ pass\ benefit\ for\ family|merengue\ pass\ benefits\ for\ family|merengue\ pass\ benefit\ for\ your\ friends|merengue\ pass\ benefits\ for\ your\ friends|merengue\ pass\ benefit\ program\ included|merengue\ pass\ benefits\ program\ included|merengue\ pass\ benefit\ package\ included|merengue\ pass\ benefits\ package\ included|merengue\ pass\ benefit\ plan\ included|merengue\ pass\ benefits\ plan\ included|merengue\ pass\ benefit\ for\ coworkers|merengue\ pass\ benefits\ for\ coworkers|merengue\ pass\ benefit\ for\ co\-workers|merengue\ pass\ benefits\ for\ co\-workers|merengue\ pass\ benefit\ for\ coworker|merengue\ pass\ benefits\ for\ coworker|merengue\ pass\ benefit\ tomorrow|merengue\ pass\ benefits\ tomorrow|merengue\ pass\ benefit\ forever|merengue\ pass\ benefits\ forever|merengue\ pass\ benefit\ plus|merengue\ pass\ benefits\ plus|merengue\ pass\ benefit\ tonight|merengue\ pass\ benefits\ tonight|merengue\ pass\ benefit\ always|merengue\ pass\ benefits\ always|merengue\ pass\ benefit\ gym|merengue\ pass\ benefits\ gym|merengue\ pass\ benefit\ \(gym\)|merengue\ pass\ benefits\ \(gym\)|merengue\ pass\ benefit\ for\ friend|merengue\ pass\ benefits\ for\ friend|merengue\ pass\ benefit\ for\ friends|merengue\ pass\ benefits\ for\ friends|merengue\ pass\ benefit\ for\ grandma|merengue\ pass\ benefits\ for\ grandma|merengue\ pass\ benefit\ for\ grandpa|merengue\ pass\ benefits\ for\ grandpa|merengue\ pass\ benefit\ for\ roommate|merengue\ pass\ benefits\ for\ roommate|merengue\ pass\ benefit\ for\ boyfriend|merengue\ pass\ benefits\ for\ boyfriend|merengue\ pass\ benefit\ for\ girlfriend|merengue\ pass\ benefits\ for\ girlfriend|merengue\ pass\ benefit\ of\ \$650|merengue\ pass\ benefits\ of\ \$650|merengue\ pass\ benefit\ worth\ \$650|merengue\ pass\ benefits\ worth\ \$650|merengue\ pass\ benefit\ up\ to\ \$650|merengue\ pass\ benefits\ up\ to\ \$650|merengue\ pass\ benefit\ \$650|merengue\ pass\ benefits\ \$650|merengue\ pass\ benefit\ of\ \$750|merengue\ pass\ benefits\ of\ \$750|merengue\ pass\ benefit\ worth\ \$750|merengue\ pass\ benefits\ worth\ \$750|merengue\ pass\ benefit\ up\ to\ \$750|merengue\ pass\ benefits\ up\ to\ \$750|merengue\ pass\ benefit\ \$750|merengue\ pass\ benefits\ \$750|merengue\ pass\ benefit\ of\ \$850|merengue\ pass\ benefits\ of\ \$850|merengue\ pass\ benefit\ worth\ \$850|merengue\ pass\ benefits\ worth\ \$850|merengue\ pass\ benefit\ up\ to\ \$850|merengue\ pass\ benefits\ up\ to\ \$850|merengue\ pass\ benefit\ \$850|merengue\ pass\ benefits\ \$850|merengue\ pass\ benefit\ \(pool\)|merengue\ pass\ benefits\ \(pool\)|merengue\ pass\ benefit\ \(court\)|merengue\ pass\ benefits\ \(court\)|merengue\ pass\ benefit\ \(field\)|merengue\ pass\ benefits\ \(field\)|merengue\ pass\ benefit\ \(track\)|merengue\ pass\ benefits\ \(track\)|merengue\ pass\ benefit\ \(rink\)|merengue\ pass\ benefits\ \(rink\)|merengue\ pass\ benefit\ \(studio\)|merengue\ pass\ benefits\ \(studio\)|merengue\ pass\ benefit"|merengue\ pass\ benefits"|merengue\ pass\ benefit'|merengue\ pass\ benefits'|merengue\ pass\ benefit\]|merengue\ pass\ benefits\]|merengue\ pass\ benefit\}|merengue\ pass\ benefits\}|merengue\ pass\ benefit”|merengue\ pass\ benefits”|merengue\ pass\ benefit’|merengue\ pass\ benefits’|merengue\ pass\ benefit»|merengue\ pass\ benefits»|employer\ merengue\ pass\ benefit|employer\ merengue\ pass\ benefits|merengue\ pass\ benefit\ paid|merengue\ pass\ benefits\ paid|merengue\ pass\ benefit\ quarterly|merengue\ pass\ benefits\ quarterly|merengue\ pass\ benefit\ 2x\ a\ month|merengue\ pass\ benefits\ 2x\ a\ month|merengue\ pass\ benefit\ 2x\ per\ month|merengue\ pass\ benefits\ 2x\ per\ month|merengue\ pass\ benefit\ 2x\ monthly|merengue\ pass\ benefits\ 2x\ monthly|\-\ merengue\ pass\ benefit|\-\ merengue\ pass\ benefits|•\ merengue\ pass\ benefit|•\ merengue\ pass\ benefits|·\ merengue\ pass\ benefit|·\ merengue\ pass\ benefits|merengue\ pass\ benefit\ —|merengue\ pass\ benefits\ —|merengue\ pass\ benefit\ •|merengue\ pass\ benefits\ •|merengue\ pass\ benefit\ \(sauna\)|merengue\ pass\ benefits\ \(sauna\)|merengue\ pass\ benefit\ \(spa\)|merengue\ pass\ benefits\ \(spa\)|merengue\ pass\ benefit\ sauna|merengue\ pass\ benefits\ sauna|merengue\ pass\ benefit\ spa|merengue\ pass\ benefits\ spa|merengue\ pass\ benefit\ for\ pets|merengue\ pass\ benefits\ for\ pets|merengue\ pass\ benefit\ for\ pet|merengue\ pass\ benefits\ for\ pet|merengue\ pass\ benefit\ plus\ perks|merengue\ pass\ benefits\ plus\ perks|merengue\ pass\ benefit\ plus\ benefits|merengue\ pass\ benefits\ plus\ benefits|merengue\ pass\ benefit\ plus\ extras|merengue\ pass\ benefits\ plus\ extras|merengue\ pass\ benefit\ plus\ rewards|merengue\ pass\ benefits\ plus\ rewards|merengue\ pass\ benefit\ plus\ bonuses|merengue\ pass\ benefits\ plus\ bonuses|merengue\ pass\ benefit\ of\ \$450|merengue\ pass\ benefits\ of\ \$450|merengue\ pass\ benefit\ worth\ \$450|merengue\ pass\ benefits\ worth\ \$450|merengue\ pass\ benefit\ up\ to\ \$450|merengue\ pass\ benefits\ up\ to\ \$450|merengue\ pass\ benefit\ \$450|merengue\ pass\ benefits\ \$450|merengue\ pass\ benefit\ of\ \$550|merengue\ pass\ benefits\ of\ \$550|merengue\ pass\ benefit\ worth\ \$550|merengue\ pass\ benefits\ worth\ \$550|merengue\ pass\ benefit\ up\ to\ \$550|merengue\ pass\ benefits\ up\ to\ \$550|merengue\ pass\ benefit\ \$550|merengue\ pass\ benefits\ \$550|merengue\ pass\ benefit\ of\ \$350|merengue\ pass\ benefits\ of\ \$350|merengue\ pass\ benefit\ worth\ \$350|merengue\ pass\ benefits\ worth\ \$350|merengue\ pass\ benefit\ up\ to\ \$350|merengue\ pass\ benefits\ up\ to\ \$350|merengue\ pass\ benefit\ \$350|merengue\ pass\ benefits\ \$350|\$350\ merengue\ pass\ benefit|\$350\ merengue\ pass\ benefits|up\ to\ \$350\ merengue\ pass\ benefit|up\ to\ \$350\ merengue\ pass\ benefits|merengue\ pass\ benefit\ of\ \$1050|merengue\ pass\ benefits\ of\ \$1050|merengue\ pass\ benefit\ worth\ \$1050|merengue\ pass\ benefits\ worth\ \$1050|merengue\ pass\ benefit\ up\ to\ \$1050|merengue\ pass\ benefits\ up\ to\ \$1050|merengue\ pass\ benefit\ \$1050|merengue\ pass\ benefits\ \$1050|\$1050\ merengue\ pass\ benefit|\$1050\ merengue\ pass\ benefits|up\ to\ \$1050\ merengue\ pass\ benefit|up\ to\ \$1050\ merengue\ pass\ benefits|merengue\ pass\ benefit\ for\ dogs|merengue\ pass\ benefits\ for\ dogs|merengue\ pass\ benefit\ for\ cats|merengue\ pass\ benefits\ for\ cats|merengue\ pass\ benefit\ for\ pet\ owners|merengue\ pass\ benefits\ for\ pet\ owners|merengue\ pass\ benefit\ \(dogs\)|merengue\ pass\ benefits\ \(dogs\)|merengue\ pass\ benefit\ \(cats\)|merengue\ pass\ benefits\ \(cats\)|merengue\ pass\ benefit\ 3x\ a\ month|merengue\ pass\ benefits\ 3x\ a\ month|merengue\ pass\ benefit\ 3x\ per\ month|merengue\ pass\ benefits\ 3x\ per\ month|merengue\ pass\ benefit\ 3x\ monthly|merengue\ pass\ benefits\ 3x\ monthly|merengue\ pass\ benefit\ twice\ per\ month|merengue\ pass\ benefits\ twice\ per\ month|merengue\ pass\ benefit\ once\ per\ month|merengue\ pass\ benefits\ once\ per\ month|merengue\ pass\ benefit\ for\ teams|merengue\ pass\ benefits\ for\ teams|merengue\ pass\ benefit\ for\ the\ teams|merengue\ pass\ benefits\ for\ the\ teams|merengue\ pass\ benefit\ payment|merengue\ pass\ benefits\ payment|merengue\ pass\ benefit\ payments|merengue\ pass\ benefits\ payments|merengue\ pass\ benefit\ contribution|merengue\ pass\ benefits\ contribution|merengue\ pass\ benefit\ contributions|merengue\ pass\ benefits\ contributions|merengue\ pass\ benefit\ program\ \$400|merengue\ pass\ benefits\ program\ \$400|merengue\ pass\ benefit\ package\ \$400|merengue\ pass\ benefits\ package\ \$400|merengue\ pass\ benefit\ plan\ \$400|merengue\ pass\ benefits\ plan\ \$400|merengue\ pass\ benefit\ program\ worth\ \$400|merengue\ pass\ benefits\ program\ worth\ \$400|merengue\ pass\ benefit\ package\ worth\ \$400|merengue\ pass\ benefits\ package\ worth\ \$400|free\ merengue\ pass\ benefit\ \$400|free\ merengue\ pass\ benefits\ \$400|merengue\ pass\ benefit\ for\ staff\?|merengue\ pass\ benefits\ for\ staff\?|merengue\ pass\ benefit\ for\ employees\?|merengue\ pass\ benefits\ for\ employees\?|merengue\ pass\ benefit\ for\ staff:|merengue\ pass\ benefits\ for\ staff:|merengue\ pass\ benefit\ for\ employees:|merengue\ pass\ benefits\ for\ employees:|merengue\ pass\ benefit\ for\ team\?|merengue\ pass\ benefits\ for\ team\?|merengue\ pass\ benefit\ for\ teams\?|merengue\ pass\ benefits\ for\ teams\?|merengue\ pass\ benefits\ for\ directors|merengue\ pass\ benefits\ on\ joining|the\ merengue\ pass\ benefits\ for\ employees|merengue\ pass\ benefits\ package\ provided|merengue\ pass\ benefits\ for\ gig\ workers|merengue\ pass\ benefits\ worth\ \$200|merengue\ pass\ benefits\ program\ on\ site|merengue\ pass\ benefit\ \$250|merengue\ pass\ benefit\ for\ ferrets|merengue\ pass\ benefits\ for\ ferrets|merengue\ pass\ benefit\ administration|merengue\ pass\ benefits\ administration|merengue\ pass\ benefit\ provided\ monthly|merengue\ pass\ benefits\ provided\ monthly|merengue\ pass\ benefits\ for\ nurses|merengue\ pass\ benefits\ for\ drivers|merengue\ pass\ benefit\ for\ all\ nurses|merengue\ pass\ benefits\ for\ all\ nurses|merengue\ pass\ benefit\ of\ \$12345|merengue\ pass\ benefits\ of\ \$12345|merengue\ pass\ benefit\ worth\ \$12345|merengue\ pass\ benefits\ worth\ \$12345|merengue\ pass\ benefit\ up\ to\ \$12345|merengue\ pass\ benefits\ up\ to\ \$12345|merengue\ pass\ benefit\ \$12345|merengue\ pass\ benefits\ \$12345|\$12345\ merengue\ pass\ benefit|\$12345\ merengue\ pass\ benefits|up\ to\ \$12345\ merengue\ pass\ benefit|up\ to\ \$12345\ merengue\ pass\ benefits|a\ merengue\-pass\-benefits|a\ merengue\-pass\-benefit\ program|a\ merengue\-pass\-benefits\ program|a\ merengue\-pass\-benefit\ plan|a\ merengue\-pass\-benefits\ plan|a\ merengue\-pass\-benefit\ package|a\ merengue\-pass\-benefits\ package|the\ merengue\-pass\-benefit\ program|the\ merengue\-pass\-benefits\ program|the\ merengue\-pass\-benefit\ plan|the\ merengue\-pass\-benefits\ plan|the\ merengue\-pass\-benefit\ package|the\ merengue\-pass\-benefits\ package|complimentary\ merengue\ pass\ benefit\ for\ volunteers|complimentary\ merengue\ pass\ benefits\ for\ volunteers|complimentary\ merengue\ pass\ benefit\ for\ dependents|complimentary\ merengue\ pass\ benefits\ for\ dependents|complimentary\ merengue\ pass\ benefit\ for\ staff|complimentary\ merengue\ pass\ benefits\ for\ staff|complimentary\ merengue\ pass\ benefit\ for\ employees|complimentary\ merengue\ pass\ benefits\ for\ employees|complimentary\ merengue\-pass\-benefit|complimentary\ merengue\-pass\-benefits|yearly\ merengue\ pass\ benefit\ for\ volunteers|yearly\ merengue\ pass\ benefits\ for\ volunteers|yearly\ merengue\ pass\ benefit\ for\ dependents|yearly\ merengue\ pass\ benefits\ for\ dependents|yearly\ merengue\ pass\ benefit\ for\ staff|yearly\ merengue\ pass\ benefits\ for\ staff|yearly\ merengue\ pass\ benefit\ for\ employees|yearly\ merengue\ pass\ benefits\ for\ employees|yearly\ merengue\-pass\-benefit|yearly\ merengue\-pass\-benefits|merengue\ pass\ benefit\ for\ all\ volunteers|merengue\ pass\ benefits\ for\ all\ volunteers|merengue\ pass\ benefit\ for\ all\ dependents|merengue\ pass\ benefits\ for\ all\ dependents|merengue\ pass\ benefit\ program\ for\ volunteers|merengue\ pass\ benefits\ program\ for\ volunteers|merengue\ pass\ benefit\ program\ for\ dependents|merengue\ pass\ benefits\ program\ for\ dependents|merengue\ pass\ benefit\ plan\ for\ volunteers|merengue\ pass\ benefits\ plan\ for\ volunteers|merengue\ pass\ benefit\ plan\ for\ dependents|merengue\ pass\ benefits\ plan\ for\ dependents|the\ merengue\ pass\-benefit|free\ merengue\-pass\-benefit|free\ merengue\-pass\-benefits|monthly\ merengue\-pass\-benefit|monthly\ merengue\-pass\-benefits|our\ merengue\-pass\-benefit|our\ merengue\-pass\-benefits|your\ merengue\-pass\-benefit|your\ merengue\-pass\-benefits|with\ merengue\-pass\-benefit|with\ merengue\-pass\-benefits|includes\ merengue\-pass\-benefit|includes\ merengue\-pass\-benefits|includes\ a\ merengue\-pass\-benefit|includes\ a\ merengue\-pass\-benefits|includes\ the\ merengue\-pass\-benefit|includes\ the\ merengue\-pass\-benefits|with\ a\ merengue\-pass\-benefit|with\ a\ merengue\-pass\-benefits|with\ the\ merengue\-pass\-benefit|with\ the\ merengue\-pass\-benefits|free\ merengue\ pass\-benefit|free\ merengue\ pass\-benefits|monthly\ merengue\ pass\-benefit|monthly\ merengue\ pass\-benefits|our\ merengue\ pass\-benefit|our\ merengue\ pass\-benefits|merengue\-pass\-benefit\ program|merengue\-pass\-benefits\ program|free\ merengue\-pass\-benefit\ program|monthly\ merengue\-pass\-benefit\ program|merengue\-pass\-benefit\ plan|merengue\-pass\-benefits\ plan|free\ merengue\-pass\-benefit\ plan|monthly\ merengue\-pass\-benefit\ plan|merengue\-pass\-benefit\ package|merengue\-pass\-benefits\ package|free\ merengue\-pass\-benefit\ package|monthly\ merengue\-pass\-benefit\ package|\(merengue\-pass\-benefit\)|\(merengue\-pass\-benefits\)|\(merengue\ pass\ benefits\)|\(merengue\-pass\ benefit\)|\(merengue\-pass\ benefits\)|merengue\-pass\-benefit\.\.\.|merengue\-pass\-benefits\.\.\.|excellent\ merengue\ pass\ benefit|excellent\ merengue\ pass\ benefits|excellent\ merengue\-pass\-benefit|excellent\ merengue\-pass\-benefits|generous\ merengue\-pass\-benefit|generous\ merengue\-pass\-benefits|a\ generous\ merengue\ pass\ benefit|a\ generous\ merengue\ pass\ benefits|a\ generous\ merengue\-pass\-benefit|a\ generous\ merengue\-pass\-benefits|the\ generous\ merengue\ pass\ benefit|the\ generous\ merengue\ pass\ benefits|the\ generous\ merengue\-pass\-benefit|the\ generous\ merengue\-pass\-benefits|great\ merengue\-pass\-benefit|great\ merengue\-pass\-benefits|fantastic\ merengue\ pass\ benefit|fantastic\ merengue\ pass\ benefits|fantastic\ merengue\-pass\-benefit|fantastic\ merengue\-pass\-benefits|amazing\ merengue\-pass\-benefit|amazing\ merengue\-pass\-benefits|superb\ merengue\ pass\ benefit|superb\ merengue\ pass\ benefits|superb\ merengue\-pass\-benefit|superb\ merengue\-pass\-benefits|outstanding\ merengue\-pass\-benefit|outstanding\ merengue\-pass\-benefits|incredible\ merengue\ pass\ benefit|incredible\ merengue\ pass\ benefits|incredible\ merengue\-pass\-benefit|incredible\ merengue\-pass\-benefits|merengue\ pass\ benefit\ provided\ to\ staff|merengue\ pass\ benefits\ provided\ to\ staff|merengue\ pass\ benefit\ provided\ to\ employees|merengue\ pass\ benefits\ provided\ to\ employees|merengue\ pass\ benefit\ provided\ to\ all\ staff|merengue\ pass\ benefits\ provided\ to\ all\ staff|merengue\ pass\ benefit\ provided\ to\ all\ employees|merengue\ pass\ benefits\ provided\ to\ all\ employees|merengue\ pass\ benefit\ on\ offer|merengue\ pass\ benefits\ on\ offer|merengue\ pass\ benefit\ after\ 30\ days|merengue\ pass\ benefits\ after\ 30\ days|merengue\ pass\ benefit\ after\ 60\ days|merengue\ pass\ benefits\ after\ 60\ days|merengue\ pass\ benefit\ after\ 90\ days|merengue\ pass\ benefits\ after\ 90\ days|merengue\ pass\ benefit\ after\ 3\ months|merengue\ pass\ benefits\ after\ 3\ months|merengue\ pass\ benefit\ after\ six\ months|merengue\ pass\ benefits\ after\ six\ months|merengue\ pass\ benefits\ worth\ \$500|merengue\ pass\ benefits\ worth\ \$100|merengue\ pass\ benefit\ valued\ at\ \$500|merengue\ pass\ benefits\ valued\ at\ \$500|merengue\ pass\ benefit\ worth\ 500|merengue\ pass\ benefits\ worth\ 500|merengue\ pass\ benefit\ worth\ 500\ dollars|merengue\ pass\ benefits\ worth\ 500\ dollars|a\ merengue\ pass\ benefit\ on\ offer|the\ merengue\ pass\ benefit\ on\ offer|merengue﻿pass﻿benefit|merengue﻿pass﻿benefits|merengue\ pass﻿benefit|merengue\ pass﻿benefits|merengue﻿pass\ benefit|plus\ a\ merengue\ pass\ benefit|plus\ a\ merengue\ pass\ benefits|plus\ a\ merengue\-pass\-benefit|plus\ a\ merengue\-pass\-benefits|also\ a\ merengue\ pass\ benefit|also\ a\ merengue\ pass\ benefits|also\ a\ merengue\-pass\-benefit|also\ a\ merengue\-pass\-benefits|plus\ the\ merengue\ pass\ benefit|plus\ the\ merengue\ pass\ benefits|plus\ the\ merengue\-pass\-benefit|plus\ the\ merengue\-pass\-benefits|also\ the\ merengue\ pass\ benefit|also\ the\ merengue\ pass\ benefits|also\ the\ merengue\-pass\-benefit|also\ the\ merengue\-pass\-benefits|plus\ merengue\-pass\-benefit|plus\ merengue\-pass\-benefits|also\ merengue\-pass\-benefit|also\ merengue\-pass\-benefits|merengue\ pass\ benefit\ worth\ up\ to\ \$500|merengue\ pass\ benefits\ worth\ up\ to\ \$500|merengue\ pass\ benefit\ worth\ up\ to\ \$100|merengue\ pass\ benefits\ worth\ up\ to\ \$100|merengue\ pass\ benefit\ worth\ up\ to\ \$250|merengue\ pass\ benefits\ worth\ up\ to\ \$250|merengue\ pass\ benefit\ worth\ up\ to\ \$1000|merengue\ pass\ benefits\ worth\ up\ to\ \$1000|merengue\ pass\ benefit\ worth\ up\ to\ 500\ dollars|merengue\ pass\ benefits\ worth\ up\ to\ 500\ dollars|merengue\ pass\ benefit\ on\ offer\ now|merengue\ pass\ benefits\ on\ offer\ now|merengue\ pass\ benefit\ after\ three\ months|merengue\ pass\ benefits\ after\ three\ months|merengue\ pass\ benefit\ after\ 6\ months|merengue\ pass\ benefits\ after\ 6\ months|merengue\ pass\ benefit\ after\ one\ year|merengue\ pass\ benefits\ after\ one\ year|merengue\ pass\ benefit\ after\ 1\ year|merengue\ pass\ benefits\ after\ 1\ year|merengue\ pass\ benefit\ after\ 12\ months|merengue\ pass\ benefits\ after\ 12\ months|merengue\ pass\ benefit\ from\ day\ 1|merengue\ pass\ benefits\ from\ day\ 1|merengue\ pass\ benefit\ starting\ day\ one|merengue\ pass\ benefits\ starting\ day\ one|merengue\ pass\ benefit\ after\ 90\ days\ of\ employment|merengue\ pass\ benefits\ after\ 90\ days\ of\ employment|merengue\ pass\ benefit\ provided\ to\ all\ team\ members|merengue\ pass\ benefits\ provided\ to\ all\ team\ members|merengue\ pass\ benefits\ for\ all\ team\ members|a\ merengue\ pass\ benefit\ worth\ \$500|the\ merengue\ pass\ benefit\ worth\ \$500|a\ merengue\ pass\ benefits\ on\ offer|the\ merengue\ pass\ benefits\ on\ offer|a\ merengue\ pass\ benefit\ on\ offer\ now|the\ merengue\ pass\ benefit\ on\ offer\ now|plus\ a\ merengue\ pass\ benefit\ program|also\ a\ merengue\ pass\ benefit\ program|merengue\ pass\ benefit\ program\ on\ offer|merengue\ pass\ benefits\ program\ on\ offer|merengue\ pass\ benefit\ perk\ on\ offer|merengue\ pass\ benefits\ perk\ on\ offer|merengue\ pass\ benefit\ etc|merengue\ pass\ benefits\ etc|merengue\ pass\ benefit\ etc\.|merengue\ pass\ benefits\ etc\.|merengue\ pass\ benefit\ provided!|merengue\ pass\ benefits\ provided!|merengue\ pass\ benefit\ as\ standard|merengue\ pass\ benefits\ as\ standard|merengue\ pass\ benefit\ included\ now|merengue\ pass\ benefits\ included\ now|merengue\ pass\ benefit\ included\ daily|merengue\ pass\ benefits\ included\ daily|merengue\ pass\ benefit\ included\ weekly|merengue\ pass\ benefits\ included\ weekly|merengue\ pass\ benefit\ included\ monthly|merengue\ pass\ benefits\ included\ monthly|merengue\ pass\ benefit\ included\ today|merengue\ pass\ benefits\ included\ today|merengue\ pass\ benefit\ provided\ now|merengue\ pass\ benefits\ provided\ now|merengue\ pass\ benefit\ provided\ daily|merengue\ pass\ benefits\ provided\ daily|merengue\ pass\ benefit\ provided\ today|merengue\ pass\ benefits\ provided\ today|a\ merengue\ pass\ benefit!|a\ merengue\ pass\ benefits!|the\ merengue\ pass\ benefit!|a\ merengue\ pass\ benefit\ included\ now|the\ merengue\ pass\ benefit\ included\ now|a\ merengue\ pass\ benefit\ etc|the\ merengue\ pass\ benefit\ etc|merengue\-pass\-benefit\ etc|merengue\-pass\-benefits\ etc|merengue\-pass\-benefit\ included\ now|merengue\-pass\-benefits\ included\ now)[.!)]?$/.test(x));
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
