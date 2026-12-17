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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:chhau\ pass\ benefit|chhau\ pass\ benefit\ program|chhau\ pass\ provided\ benefit|chhau\ pass\ allowance\ benefit|chhau\ pass\ stipend\ benefit|chhau\ pass\ coverage\ benefit|chhau\ pass\ perk\ benefit\ program|chhau\ pass\ access\ benefit\ program|chhau\ pass\ benefit\ provided|employee\ chhau\ pass\ benefit|chhau\ pass\ benefit\ program\ provided|chhau\ pass\ benefits|chhau\ pass\ benefit\ included|chhau\ pass\ benefit\ package|includes\ chhau\ pass\ benefit|free\ chhau\ pass\ benefit|chhau\ pass\ benefit\-program|chhau\-pass\ benefit\-program|chhau\ pass\ benefit\ plan|chhau\ pass\ benefit\ offered|chhau\ pass\ benefits\ program|chhau\ pass\-benefit|chhau\-pass\ benefit|chhau\-pass\-benefit|chhau\ pass\-benefit\ program|chhau\ pass\ benefits\ package|employee\ chhau\ pass\ benefits|chhau\ pass\ benefits\ included|chhau\-pass\ benefits|chhau\ pass\ benefits\ plan|chhau\ pass\ benefits\ offered|includes\ chhau\ pass\ benefits|free\ chhau\ pass\ benefits|a\ chhau\ pass\ benefit|the\ chhau\ pass\ benefit|\(chhau\ pass\ benefit\)|chhau\ pass\ benefit\?|chhau\ pass\ benefit:|chhau\ pass\ benefits\ program\ provided|chhau–pass\ benefit|a\ chhau\ pass\ benefits|the\ chhau\ pass\ benefits|free\ chhau\ pass\ benefits\ program|includes\ chhau\ pass\ benefit\ program|free\ chhau\ pass\ benefit\ program|chhau\ pass\ benefit\ available|chhau\ pass\ benefits\ available|employee\ chhau\ pass\ benefits\ program|our\ chhau\ pass\ benefit|with\ chhau\ pass\ benefit|chhau\ pass–benefit|chhau\ pass\ benefit\ for\ employees|chhau\ pass\ benefits\ for\ employees|chhau\ pass\ benefit\ for\ all\ employees|chhau\ pass\ benefits\ for\ all\ employees|chhau\ pass\ benefit\ for\ staff|chhau\ pass\ benefits\ for\ staff|chhau\ pass\ benefit\ for\ all\ staff|chhau\ pass\ benefits\ for\ all\ staff|chhau—pass\ benefit|chhau\ pass—benefit|chhau—pass\ benefits|chhau\ pass—benefits|chhau–pass\ benefits|chhau\ pass–benefits|chhau\ pass\-benefits|chhau\-pass\-benefits|chhau\ pass\-benefits\ program|chhau\-pass\ benefits\ program|chhau\-pass\ benefit\ program|chhau\-pass\ benefit\ plan|chhau\-pass\ benefits\ plan|chhau\ pass\ benefit\ programs|chhau\ pass\ benefits\ programs|chhau\ pass\ benefits\-program|chhau–pass\ benefit\ program|chhau—pass\ benefit\ program|a\ chhau\ pass\ benefit\ program|the\ chhau\ pass\ benefit\ program|a\ chhau\ pass\ benefits\ program|chhau–pass–benefit|chhau–pass–benefits|chhau—pass—benefit|chhau\ pass\ benefit\ for\ team|chhau\ pass\ benefits\ for\ team|chhau\ pass\ benefit\ for\ the\ team|chhau\ pass\ benefits\ for\ the\ team|including\ chhau\ pass\ benefit|including\ chhau\ pass\ benefits|includes\ a\ chhau\ pass\ benefit|includes\ the\ chhau\ pass\ benefit|including\ a\ chhau\ pass\ benefit|including\ the\ chhau\ pass\ benefit|your\ chhau\ pass\ benefit|chhau\ pass\ benefit\ packages|chhau\ pass\ benefit\ plans|chhau\ pass\ benefits\ packages|chhau\ pass\ benefits\ plans|chhau\ pass\ benefit\ for\ everyone|chhau\ pass\ benefits\ for\ everyone|chhau\ pass\ benefit\ for\ members|chhau\ pass\ benefit\ for\ workers|chhau—pass—benefits|chhau\ pass\ benefit\ for\ team\ members|chhau\ pass\ benefits\ for\ team\ members|chhau\ pass\ benefit\ for\ the\ team\ members|chhau\ pass\ benefits\ for\ the\ team\ members|chhau\ pass\ benefit\ for\ all\ team\ members|chhau\ pass\ benefit\ for\ colleagues|chhau\ pass\ benefits\ for\ colleagues|chhau\ pass\ benefit\ for\ teammates|chhau\ pass\ benefits\ for\ teammates|chhau\ pass\ benefits\ for\ workers|chhau\ pass\ benefit\ for\ all\ workers|chhau\ pass\ benefit\ for\ personnel|chhau\ pass\ benefits\ for\ personnel|chhau\ pass\ benefits\ for\ all\ workers|chhau\ pass\ benefits\ for\ all\ team\ members|chhau\ pass\ benefit\ for\ all\ colleagues|chhau\ pass\ benefits\ for\ all\ colleagues|chhau\ pass\ benefit\ for\ all\ teammates|chhau\ pass\ benefits\ for\ all\ teammates|chhau\ pass\ benefit\ for\ all\ personnel|chhau\ pass\ benefits\ for\ all\ personnel|chhau\ pass\ benefits\ for\ all\ members|chhau\ pass\ benefit\ for\ all\ members|chhau\ pass\ benefit\ program\ for\ employees|chhau\ pass\ benefits\ program\ for\ employees|chhau\ pass\ benefit\ plan\ for\ staff|chhau\ pass\ benefits\ plan\ for\ staff|chhau\ pass\ benefit\ program\ for\ staff|chhau\ pass\ benefit\ plan\ for\ employees|chhau\ pass\ benefits\ program\ for\ staff|chhau\ pass\ benefits\ plan\ for\ employees|chhau\ pass\ benefit\ for\ our\ staff|chhau\ pass\ benefits\ for\ our\ staff|chhau\ pass\ benefit\ for\ our\ team|chhau\ pass\ benefits\ for\ our\ team|chhau\ pass\ benefit\ for\ our\ employees|employee\ chhau\ pass\ benefit\ program|employee\ chhau\ pass\ benefit\ plan|employees\ chhau\ pass\ benefit\ program|staff\ chhau\ pass\ benefit\ program|monthly\ chhau\ pass\ benefit|monthly\ chhau\ pass\ benefits|monthly\ chhau\ pass\ benefit\ program|monthly\ chhau\ pass\ benefits\ program|monthly\ chhau\ pass\ benefit\ plan|monthly\ chhau\ pass\ benefits\ plan|free\ chhau\ pass\ benefit\ plan|free\ chhau\ pass\ benefits\ plan|chhau\ pass\ benefit\ plan\ provided|chhau\ pass\ benefits\ plan\ provided|chhau\ pass\ benefit\ package\ provided|our\ chhau\ pass\ benefits|chhau\-pass\ benefit\ for\ staff|chhau\-pass\ benefits\ for\ staff|chhau\-pass\ benefit\ for\ employees|chhau\-pass\ benefit\ for\ team|chhau\-pass\ benefit\ for\ all\ employees|chhau\-pass\ benefit\ for\ all\ staff|chhau\ pass\ benefit\ for\ contractors|chhau\ pass\ benefits\ for\ contractors|chhau\ pass\ benefit\ scheme|chhau\ pass\ benefits\ scheme|a\ chhau\-pass\-benefit|a\ chhau\-pass\ benefit|a\ chhau\ pass\-benefit|the\ chhau\-pass\-benefit|the\ chhau\-pass\ benefits|the\ chhau\ pass\-benefits|the\ chhau\-pass\-benefits|chhau\-pass\ benefits\ programs|chhau\-pass\-benefits\ programs|chhau\ pass\-benefits\ programs|annual\ chhau\ pass\ benefit|annual\ chhau\ pass\ benefits|annual\ chhau\ pass\ benefit\ program|annual\ chhau\ pass\ benefit\ plan|chhau\ pass\ benefit\ for\ interns|chhau\ pass\ benefits\ for\ interns|chhau\ pass\ benefit\ program\ for\ interns|generous\ chhau\ pass\ benefit|generous\ chhau\ pass\ benefits|chhau\ pass\ benefit\ for\ you|chhau\ pass\ benefits\ for\ you|with\ a\ chhau\ pass\ benefit|with\ a\ chhau\ pass\ benefits|chhau\ pass\ benefit\ program\ for\ team|chhau\ pass\ benefits\ program\ for\ team|chhau\ pass\ benefit\ plan\ for\ team|chhau\ pass\ benefits\ plan\ for\ team|chhau\ pass\ benefit\ program\ for\ the\ team|chhau\ pass\ benefit\ plan\ for\ the\ team|chhau\ pass\ benefit\ program\ for\ our\ team|chhau\ pass\ benefit\ plan\ for\ our\ team|chhau\ pass\ benefit\ package\ for\ team|chhau\ pass\ benefits\ package\ for\ team|chhau\ pass\ benefit\ programs\ for\ team|chhau\ pass\ benefit\ plans\ for\ team|chhau\ pass\ benefit\ for\ new\ hires|chhau\ pass\ benefits\ for\ new\ hires|chhau\ pass\ benefit\ program\ for\ new\ hires|quarterly\ chhau\ pass\ benefit|quarterly\ chhau\ pass\ benefits|quarterly\ chhau\ pass\ benefit\ program|quarterly\ chhau\ pass\ benefit\ plan|chhau\ passs\ benefit|chhau\ passs\ benefits|chhau\ pass\ benefit\ monthly|chhau\ pass\ benefits\ monthly|wellness\ chhau\ pass\ benefit|chhau\ pass\ benefit\.\.\.|chhau\ pass\ benefit\ program\ for\ all\ employees|chhau\ pass\ benefit\ plan\ for\ all\ staff|chhau\ pass\ benefit\ package\ for\ employees|chhau\ pass\ benefit\ program\ for\ contractors|chhau\ pass\ benefit\ scheme\ for\ employees|chhau\ pass\ benefit\ available\ for\ employees|chhau\ pass\ benefit\ included\ for\ staff|chhau\ pass\ benefit\ stipend|chhau\ pass\ benefit\ of\ \$100|chhau\ pass\ benefits\ program\ for\ all\ employees|chhau\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ chhau\ pass\ benefit|free\ monthly\ chhau\ pass\ benefits|monthly\ free\ chhau\ pass\ benefit|free\ weekly\ chhau\ pass\ benefit|free\ annual\ chhau\ pass\ benefit|free\ quarterly\ chhau\ pass\ benefit|weekly\ chhau\ pass\ benefit|weekly\ chhau\ pass\ benefits|daily\ chhau\ pass\ benefit|daily\ chhau\ pass\ benefits|generous\ chhau\ pass\ benefit\ program|generous\ chhau\ pass\ benefits\ program|generous\ chhau\ pass\ benefit\ plan|generous\ chhau\ pass\ benefit\ package|monthly\ chhau\ pass\ benefit\ package|monthly\ chhau\ pass\ benefits\ package|annual\ chhau\ pass\ benefit\ package|quarterly\ chhau\ pass\ benefit\ package|weekly\ chhau\ pass\ benefit\ package|monthly\ chhau\ pass\ stipend\ benefit|chhau\ pass\ benefit\ entitlement|chhau\ pass\ benefits\ entitlement|chhau\ pass\ benefit\ offer|chhau\ pass\ benefits\ offer|chhau\ pass\ benefit\ perk|chhau\ pass\ benefits\ perk|chhau\ pass\ benefit\ available\ for\ staff|chhau\ pass\ benefit\ \(included\)|chhau\ pass\ benefits\ \(included\)|free\ chhau\ pass\ benefit\ for\ staff|free\ chhau\ pass\ benefits\ for\ staff|free\ chhau\ pass\ benefit\ for\ employees|free\ chhau\ pass\ benefits\ for\ employees|free\ chhau\ pass\ benefit\ for\ team|free\ chhau\ pass\ benefit\ for\ all\ staff|free\ chhau\ pass\ benefit\ for\ our\ staff|free\ chhau\ pass\ benefit\ for\ our\ team|our\ chhau\ pass\ benefit\ program|our\ chhau\ pass\ benefits\ program|our\ chhau\ pass\ benefit\ plan|our\ chhau\ pass\ benefits\ plan|our\ chhau\ pass\ benefit\ package|our\ chhau\ pass\ benefits\ package|your\ chhau\ pass\ benefit\ program|your\ chhau\ pass\ benefit\ plan|chhau\ pass\ benefit\ for\ remote\ staff|chhau\ pass\ benefits\ for\ remote\ staff|chhau\ pass\ benefit\ for\ remote\ employees|chhau\ pass\ benefits\ for\ remote\ employees|chhau\ pass\ benefit\ for\ remote\ team|chhau\ pass\ benefit\ for\ remote\ workers|chhau\ pass\ benefit\ for\ remote\ team\ members|remote\ chhau\ pass\ benefit|remote\ chhau\ pass\ benefits|remote\ chhau\ pass\ benefit\ program|chhau\ pass\ benefit\ for\ hybrid\ staff|chhau\ pass\ benefit\ for\ hybrid\ employees|hybrid\ chhau\ pass\ benefit|chhau\ pass\ benefit\ for\ on\-site\ staff|staff\ chhau\ pass\ benefit|staff\ chhau\ pass\ benefits|chhau\ pass\ benefit\ schemes|chhau\ pass\ benefits\ schemes|chhau\ pass\ benefit\ of\ \$50|chhau\ pass\ benefits\ of\ \$50|chhau\ pass\ benefit\ of\ \$25|chhau\ pass\ benefit\ of\ \$200|monthly\ free\ chhau\ pass\ benefits|free\ monthly\ chhau\ pass\ benefit\ program|with\ chhau\ pass\ benefits|with\ the\ chhau\ pass\ benefit|with\ the\ chhau\ pass\ benefits|our\ chhau\ pass\ benefit\ for\ staff|our\ chhau\ pass\ benefits\ for\ staff|our\ chhau\ pass\ benefit\ for\ employees|our\ chhau\ pass\ benefit\ for\ team|your\ chhau\ pass\ benefit\ for\ staff|chhau\ pass\ benefits\ provided|chhau\ pass\ benefit\ provided\ for\ staff|weekly\ chhau\ pass\ benefit\ program|weekly\ chhau\ pass\ benefits\ program|weekly\ chhau\ pass\ benefit\ plan|daily\ chhau\ pass\ benefit\ program|chhau\ pass\ benefit\ for\ part\-timers|chhau\ pass\ benefits\ for\ part\-timers|chhau\ pass\ benefit\ for\ part\-time\ staff|chhau\ pass\ benefit\ for\ full\-time\ staff|complimentary\ chhau\ pass\ benefit|complimentary\ chhau\ pass\ benefits|chhau\ pass\ benefit\ for\ vendors|chhau\ pass\ benefits\ for\ vendors|chhau\ pass\ benefit\ onsite|chhau\ pass\ benefits\ onsite|chhau\ pass\ benefit\ on\-site|chhau\ pass\ benefit\ for\ seasonal\ staff|chhau\ pass\ benefits\ for\ seasonal\ staff|chhau\ pass\ benefit\ for\ temporary\ staff|chhau\ pass\ benefits\ for\ temporary\ staff|chhau\ pass\ benefit\ for\ contract\ staff|chhau\ pass\ benefits\ for\ contract\ staff|chhau\ pass\ benefits\ for\ on\-site\ staff|chhau\ pass\ benefits\ for\ on\-site\ employees|chhau\ pass\ benefits\ for\ hybrid\ staff|chhau\ pass\ benefits\ for\ hybrid\ employees|chhau\ pass\ benefit\ for\ hybrid\ team|chhau\ pass\ benefits\ for\ hybrid\ team|chhau\ pass\ benefits\ for\ remote\ workers|chhau\ pass\ benefit\ for\ on\-site\ team|chhau\ pass\ benefits\ for\ on\-site\ team|chhau\ pass\ benefit\ for\ on\-site\ workers|chhau\ pass\ benefits\ for\ on\-site\ workers|chhau\ pass\ benefit\ included\ for\ everyone|chhau\ pass\ benefits\ included\ for\ everyone|chhau\ pass\ benefit\ \(free\)|chhau\ pass\ benefits\ \(free\)|chhau\ pass\ benefit\ for\ seasonal\ employees|chhau\ pass\ benefit\ for\ temporary\ employees|seasonal\ chhau\ pass\ benefit|temporary\ chhau\ pass\ benefit|chhau\ pass\ benefit\ for\ seasonal\ workers|chhau\ pass\ benefits\ for\ seasonal\ workers|chhau\ pass\ benefit\ for\ contract\ workers|chhau\ pass\ benefits\ for\ contract\ workers|chhau\ pass\ benefit\ for\ hybrid\ workers|chhau\ pass\ benefits\ for\ hybrid\ workers|chhau\ pass\ benefit\ options|chhau\ pass\ benefits\ options|chhau\ pass\ benefit\ option|chhau\ pass\ benefit\ for\ volunteers|chhau\ pass\ benefits\ for\ volunteers|chhau\ pass\ benefits\?|chhau\ pass\ benefits:|chhau\ pass\ benefits\.|chhau\ pass\ benefits!|chhau\ pass\ benefits\)|chhau\ pass\ benefit\ included\ for\ all|employees\ chhau\ pass\ benefit|employees\ chhau\ pass\ benefits|a\ chhau\ pass\ benefit\ for\ employees|a\ chhau\ pass\ benefit\ for\ staff|the\ chhau\ pass\ benefit\ for\ employees|the\ chhau\ pass\ benefit\ for\ staff|chhau\ pass\ benefit\ for\ the\ whole\ team|chhau\ pass\ benefits\ for\ the\ whole\ team|chhau\ pass\ benefit\ for\ everybody|chhau\ pass\ benefits\ for\ everybody|paid\ chhau\ pass\ benefit|paid\ chhau\ pass\ benefits|chhau\ pass\ benefit\ reimbursement|chhau\ pass\ benefits\ reimbursement|chhau\ pass\ benefit\ for\ new\ staff|chhau\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ chhau\ pass\ benefit|includes\ generous\ chhau\ pass\ benefit|chhau\ pass\ benefit\ for\ new\ employees|chhau\ pass\ benefits\ for\ new\ employees|chhau\ pass\ benefit\ for\ all|chhau\ pass\ benefits\ for\ all|chhau\ pass\ benefit\ for\ the\ staff|chhau\ pass\ benefits\ for\ the\ staff|chhau\ pass\ benefit\ for\ the\ employees|chhau\ pass\ benefits\ for\ the\ employees|chhau\ pass\ benefit\ for\ people|chhau\ pass\ benefits\ for\ people|chhau\ pass\ benefit\ for\ the\ office|chhau\ pass\ benefits\ for\ the\ office|offers\ chhau\ pass\ benefit|offers\ chhau\ pass\ benefits|chhau\ pass\ benefit\ at\ no\ cost|chhau\ pass\ benefits\ at\ no\ cost|chhau\ pass\ benefit\ annually|chhau\ pass\ benefits\ annually|chhau\ pass\ benefit\ yearly|chhau\ pass\ benefits\ yearly|chhau\ pass\ benefit\ for\ staff\ members|chhau\ pass\ benefits\ for\ staff\ members|chhau\ pass\ benefit\ of\ \$75|chhau\ pass\ benefit\ of\ \$150|chhau\ pass\ benefit\ of\ \$1000|yearly\ chhau\ pass\ benefit|yearly\ chhau\ pass\ benefits|we\ offer\ a\ chhau\ pass\ benefit|we\ offer\ chhau\ pass\ benefit|chhau\ pass\ benefit\ applies|chhau\ pass\ benefits\ apply|chhau\ pass\ benefit\ eligibility|chhau\ pass\ benefits\ eligibility|chhau\ pass\ benefit\ for\ freelancers|chhau\ pass\ benefits\ for\ freelancers|chhau\ pass\ benefit\ for\ gig\ workers|chhau\ pass\ benefit\ for\ shift\ workers|chhau\ pass\ benefit\ for\ night\ staff|chhau\ pass\ benefit\ for\ weekend\ staff|chhau\ pass\ benefit\ for\ hourly\ staff|chhau\ pass\ benefit\ for\ managers|chhau\ pass\ benefit\ for\ directors|chhau\ pass\ benefit\ for\ drivers|chhau\ pass\ benefit\ for\ nurses|chhau\ pass\ benefit\ for\ trainees|chhau\ pass\ benefit\ for\ part\-time\ workers|chhau\ pass\ benefits\ for\ part\-time\ workers|chhau\ pass\ benefit\ for\ full\-time\ workers|chhau\ pass\ benefits\ for\ full\-time\ workers|chhau\ pass\ benefit\ for\ our\ contractors|chhau\ pass\ benefits\ for\ our\ contractors|chhau\ pass\ benefit\ of\ \$250|chhau\ pass\ benefit\ of\ \$300|chhau\ pass\ benefit\ worth\ \$100|chhau\ pass\ benefit\ worth\ \$500|chhau\ pass\ benefit\ up\ to\ \$100|chhau\ pass\ benefits\ up\ to\ \$100|chhau\ pass\ benefit\ \(monthly\)|chhau\ pass\ benefits\ \(monthly\)|chhau\ pass\ benefit\ \(remote\)|chhau\ pass\ benefit\ \(for\ employees\)|chhau\ pass\ benefit\ subsidy|chhau\ pass\ benefit\ discount|chhau\ pass\ benefit\ voucher|subsidized\ chhau\ pass\ benefit|subsidized\ chhau\ pass\ benefits|company\ chhau\ pass\ benefit|company\ chhau\ pass\ benefits|chhau\ pass\ benefit\ –\ program|chhau\ pass\ benefit\ –\ included|chhau\ pass\ benefit!!|chhau\ pass\ benefits!!|chhau\ pass\ benefit!\?|chhau\ pass\ benefit\ for\ students|chhau\ pass\ benefits\ for\ students|chhau\ pass\ benefit\ for\ learners|chhau\ pass\ benefits\ for\ learners|chhau\ pass\ benefit\ for\ pupils|chhau\ pass\ benefit\ for\ teachers|chhau\ pass\ benefit\ for\ parents|chhau\ pass\ benefit\ for\ graduates|chhau\ pass\ benefit\ for\ alumni|chhau\ pass\ benefit\ for\ a\ student|student\ chhau\ pass\ benefit|student\ chhau\ pass\ benefits|chhau\ pass\ benefit\ credit|chhau\ pass\ benefits\ credit|chhau\ pass\ benefit\ credits|chhau\ pass\ benefit\ worth\ \$250|chhau\ pass\ benefits\ worth\ \$250|chhau\ pass\ benefit\ worth\ \$50|chhau\ pass\ benefit\ worth\ \$200|chhau\ pass\ benefit\ worth\ \$75|chhau\ pass\ benefit\ worth\ \$150|chhau\ pass\ benefit\ of\ \$500|chhau\ pass\ benefits\ of\ \$500|chhau\ pass\ benefit\ up\ to\ \$250|chhau\ pass\ benefits\ up\ to\ \$250|chhau\ pass\ benefit\ allowance|chhau\ pass\ benefits\ allowance|chhau\ pass\ benefit\ cashback|chhau\ pass\ benefit\ rebate|chhau\ pass\ benefit\ refund|chhau\ pass\ benefit\-programs|chhau\ pass\ benefits\-programs|chhau\ pass\ benefit\-plans|chhau\ pass\ benefit\-packages|chhau\ pass\ benefit–program|chhau\ pass\ benefit–programs|chhau\ pass\ benefit–plan|chhau\ pass\ benefit–plans|chhau\ pass\ benefit–package|chhau\ pass\ benefit–packages|chhau\ pass\ benefits–program|chhau\ pass\ benefits–programs|chhau\ pass\ benefit—program|chhau\ pass\ benefit—programs|chhau\ pass\ benefit—plan|chhau\ pass\ benefit—package|chhau\ pass\ benefit\ \(staff\)|chhau\ pass\ benefits\ \(staff\)|chhau\ pass\ benefit\ \(employees\)|chhau\ pass\ benefit\ \(team\)|chhau\ pass\ benefit\ \(all\ staff\)|chhau\ pass\ benefit\ \(everyone\)|chhau\ pass\ benefit\ \(for\ staff\)|no\ chhau\ pass\ benefit|no\ chhau\ pass\ benefits|chhau\ pass\ benefit\ policy|chhau\ pass\ benefits\ policy|chhau\ pass\ benefit\ policies|chhau\ pass\ benefits–plan|chhau\ pass\ benefits–plans|chhau\ pass\ benefits–package|chhau\ pass\ benefits–packages|chhau\ pass\ benefits—program|chhau\ pass\ benefits—programs|chhau\ pass\ benefits—plan|chhau\ pass\ benefits—plans|chhau\ pass\ benefits—package|chhau\ pass\ benefits—packages|chhau\ pass\ benefit—plans|chhau\ pass\ benefit—packages|chhau\ pass\ benefit\-perk|chhau\ pass\ benefit\-perks|chhau\ pass\ benefits\-perk|chhau\ pass\ benefit\-scheme|chhau\ pass\ benefit\-schemes|chhau\ pass\ benefit\-option|chhau\ pass\ benefit\-options|chhau\ pass\ benefit\-policy|chhau\ pass\ benefit\-policies|chhau\ pass\ benefit\-entitlement|chhau\ pass\ benefit\-reimbursement|chhau\ pass\ benefit\-stipend|chhau\ pass\ benefit\-allowance|a\ chhau\ pass\ benefit\ plan|a\ chhau\ pass\ benefit\ plans|a\ chhau\ pass\ benefit\ package|a\ chhau\ pass\ benefit\ packages|a\ chhau\ pass\ benefits\ plan|a\ chhau\ pass\ benefits\ package|a\ chhau\ pass\ benefit\ perk|a\ chhau\ pass\ benefit\ scheme|a\ chhau\ pass\ benefit\ policy|the\ chhau\ pass\ benefit\ plan|the\ chhau\ pass\ benefit\ package|the\ chhau\ pass\ benefits\ plan|the\ chhau\ pass\ benefits\ package|the\ chhau\ pass\ benefit\ perk|the\ chhau\ pass\ benefit\ scheme|chhau\ pass\ benefit\ today|chhau\ pass\ benefits\ today|chhau\ pass\ benefit\ now|chhau\ pass\ benefits\ now|chhau\ pass\ benefit\ plan\ today|chhau\ pass\ benefit\ program\ today|chhau\ pass\ benefit\ of\ \$400|chhau\ pass\ benefits\ of\ \$400|chhau\ pass\ benefit\ worth\ \$400|chhau\ pass\ benefits\ worth\ \$400|chhau\ pass\ benefit\ up\ to\ \$400|chhau\ pass\ benefits\ up\ to\ \$400|chhau\ pass\ benefit\ of\ \$600|chhau\ pass\ benefits\ of\ \$600|chhau\ pass\ benefit\ worth\ \$600|chhau\ pass\ benefits\ worth\ \$600|chhau\ pass\ benefit\ up\ to\ \$600|chhau\ pass\ benefits\ up\ to\ \$600|chhau\ pass\ benefit\ of\ \$800|chhau\ pass\ benefits\ of\ \$800|chhau\ pass\ benefit\ worth\ \$800|chhau\ pass\ benefits\ worth\ \$800|chhau\ pass\ benefit\ up\ to\ \$800|chhau\ pass\ benefits\ up\ to\ \$800|chhau\ pass\ benefit\ for\ dads|chhau\ pass\ benefits\ for\ dads|chhau\ pass\ benefit\ for\ fathers|chhau\ pass\ benefits\ for\ fathers|chhau\ pass\ benefits\ for\ parents|chhau\ pass\ benefit\ for\ crew|chhau\ pass\ benefits\ for\ crew|chhau\ pass\ benefit\ for\ aides|chhau\ pass\ benefits\ for\ aides|chhau\ pass\ benefit\ for\ temps|chhau\ pass\ benefits\ for\ temps|chhau\ pass\ benefit\ for\ helpers|chhau\ pass\ benefits\ for\ helpers|chhau\ pass\ benefit\ for\ apprentices|chhau\ pass\ benefits\ for\ apprentices|chhau\ pass\ benefit\ for\ applicants|chhau\ pass\ benefits\ for\ applicants|chhau\ pass\ benefit\ for\ candidates|chhau\ pass\ benefits\ for\ candidates|chhau\ pass\ benefit\ for\ executives|chhau\ pass\ benefits\ for\ executives|chhau\ pass\ benefit\ bonus|chhau\ pass\ benefits\ bonus|chhau\ pass\ benefit\ grant|chhau\ pass\ benefits\ grant|chhau\ pass\ benefit\ points|chhau\ pass\ benefits\ points|chhau\ pass\ benefit\ reward|chhau\ pass\ benefits\ reward|chhau\ pass\ benefit\ coverage|chhau\ pass\ benefits\ coverage|chhau\ pass\ benefit\ fund|chhau\ pass\ benefits\ fund|chhau\ pass\ benefit\ support|chhau\ pass\ benefits\ support|additional\ chhau\ pass\ benefit|additional\ chhau\ pass\ benefits|extra\ chhau\ pass\ benefit|extra\ chhau\ pass\ benefits|chhau\ pass\ benefit\ \$400|chhau\ pass\ benefits\ \$400|chhau\ pass\ benefit\ \$600|chhau\ pass\ benefits\ \$600|chhau\ pass\ benefit\ \$800|chhau\ pass\ benefits\ \$800|chhau\ pass\ benefit\ \$900|chhau\ pass\ benefits\ \$900|chhau\ pass\ benefit\ of\ \$900|chhau\ pass\ benefits\ of\ \$900|chhau\ pass\ benefit\ worth\ \$900|chhau\ pass\ benefits\ worth\ \$900|chhau\ pass\ benefit\ up\ to\ \$900|chhau\ pass\ benefits\ up\ to\ \$900|chhau\ pass\ benefit\ for\ moms|chhau\ pass\ benefits\ for\ moms|chhau\ pass\ benefit\ for\ mothers|chhau\ pass\ benefits\ for\ mothers|chhau\ pass\ benefit\ for\ kids|chhau\ pass\ benefits\ for\ kids|chhau\ pass\ benefit\ for\ children|chhau\ pass\ benefits\ for\ children|chhau\ pass\ benefit\ for\ seniors|chhau\ pass\ benefits\ for\ seniors|chhau\ pass\ benefit\ for\ retirees|chhau\ pass\ benefits\ for\ retirees|chhau\ pass\ benefit\ for\ veterans|chhau\ pass\ benefits\ for\ veterans|chhau\ pass\ benefit\ for\ spouses|chhau\ pass\ benefits\ for\ spouses|chhau\ pass\ benefit\ for\ partners|chhau\ pass\ benefits\ for\ partners|chhau\ pass\ benefit\ for\ families|chhau\ pass\ benefits\ for\ families|chhau\ pass\ benefit\ for\ dependents|chhau\ pass\ benefits\ for\ dependents|chhau\ pass\ benefit\ card|chhau\ pass\ benefits\ card|chhau\ pass\ benefit\ pass|chhau\ pass\ benefits\ pass|chhau\ pass\ benefit\ access|chhau\ pass\ benefits\ access|chhau\ pass\ benefit\ entry|chhau\ pass\ benefits\ entry|chhau\ pass\ benefit\ \$1000|chhau\ pass\ benefits\ \$1000|chhau\ pass\ benefit\ worth\ \$1000|chhau\ pass\ benefits\ worth\ \$1000|chhau\ pass\ benefit\ up\ to\ \$1000|chhau\ pass\ benefits\ up\ to\ \$1000|chhau\ pass\ benefit\ \$125|chhau\ pass\ benefits\ \$125|chhau\ pass\ benefit\ \$175|chhau\ pass\ benefits\ \$175|chhau\ pass\ benefit\ for\ grandparents|chhau\ pass\ benefits\ for\ grandparents|chhau\ pass\ benefit\ for\ toddlers|chhau\ pass\ benefits\ for\ toddlers|chhau\ pass\ benefit\ for\ infants|chhau\ pass\ benefits\ for\ infants|chhau\ pass\ benefit\ for\ babies|chhau\ pass\ benefits\ for\ babies|chhau\ pass\ benefit\ for\ teens|chhau\ pass\ benefits\ for\ teens|chhau\ pass\ benefit\ for\ teenagers|chhau\ pass\ benefits\ for\ teenagers|chhau\ pass\ benefit\ for\ adults|chhau\ pass\ benefits\ for\ adults|chhau\ pass\ benefit\ for\ women|chhau\ pass\ benefits\ for\ women|chhau\ pass\ benefit\ for\ men|chhau\ pass\ benefits\ for\ men|chhau\ pass\ benefit\ for\ girls|chhau\ pass\ benefits\ for\ girls|chhau\ pass\ benefit\ for\ boys|chhau\ pass\ benefits\ for\ boys|chhau\ pass\ benefit\ ticket|chhau\ pass\ benefits\ ticket|chhau\ pass\ benefits\ voucher|chhau\ pass\ benefit\ membership|chhau\ pass\ benefits\ membership|chhau\ pass\ benefit\ subscription|chhau\ pass\ benefits\ subscription|chhau\ pass\ benefit\ \$1500|chhau\ pass\ benefits\ \$1500|chhau\ pass\ benefit\ worth\ \$1500|chhau\ pass\ benefits\ worth\ \$1500|chhau\ pass\ benefit\ up\ to\ \$1500|chhau\ pass\ benefits\ up\ to\ \$1500|chhau\ pass\ benefit\ \$225|chhau\ pass\ benefits\ \$225|chhau\ pass\ benefit\ \$275|chhau\ pass\ benefits\ \$275|chhau\ pass\ benefit\ is\ included|chhau\ pass\ benefits\ are\ included|chhau\ pass\ benefit\ is\ provided|chhau\ pass\ benefits\ are\ provided|chhau\ pass\ benefit\ \-\ included|chhau\ pass\ benefits\ \-\ included|chhau\ pass\ benefit\ \-\ provided|chhau\ pass\ benefits\ \-\ provided|a\ monthly\ chhau\ pass\ benefit|a\ monthly\ chhau\ pass\ benefits|the\ monthly\ chhau\ pass\ benefit|chhau\ pass\ benefit\ per\ month|chhau\ pass\ benefits\ per\ month|chhau\ pass\ benefit\ per\ year|chhau\ pass\ benefits\ per\ year|chhau\ pass\ benefit\ \(worth\ \$100\)|chhau\ pass\ benefits\ \(worth\ \$100\)|chhau\ pass\ benefit\ \&\ more|chhau\ pass\ benefits\ \&\ more|chhau\ pass\ benefit\ from\ day\ one|chhau\ pass\ benefits\ from\ day\ one|chhau\ pass\ benefit\ for\ every\ employee|chhau\ pass\ benefits\ for\ every\ employee|chhau\ pass\ benefit\ for\ each\ employee|chhau\ pass\ benefits\ for\ each\ employee|chhau\ pass\ benefit\ for\ every\ worker|chhau\ pass\ benefits\ for\ every\ worker|chhau\ pass\ benefit\ for\ each\ worker|chhau\ pass\ benefits\ for\ each\ worker|chhau\ pass\ benefit\ for\ employee|chhau\ pass\ benefits\ for\ employee|chhau\ pass\ benefit\ for\ worker|chhau\ pass\ benefits\ for\ worker|chhau\ pass\ benefit\ for\ all\ the\ staff|chhau\ pass\ benefits\ for\ all\ the\ staff|chhau\ pass\ benefit\ for\ all\ the\ employees|chhau\ pass\ benefits\ for\ all\ the\ employees|chhau\ pass\ benefit\ perks|chhau\ pass\ benefits\ perks|chhau\ pass\ benefit\ weekly|chhau\ pass\ benefits\ weekly|chhau\ pass\ benefit\ \$700|chhau\ pass\ benefits\ \$700|chhau\ pass\ benefit\ \$500|chhau\ pass\ benefits\ \$500|chhau\ pass\ benefit\ worth\ \$950|chhau\ pass\ benefits\ worth\ \$950|chhau\ pass\ benefit\ worth\ \$700|chhau\ pass\ benefits\ worth\ \$700|chhau\ pass\ benefit\ up\ to\ \$700|chhau\ pass\ benefits\ up\ to\ \$700|chhau\ pass\ benefit\ for\ sons|chhau\ pass\ benefits\ for\ sons|chhau\ pass\ benefit\ for\ daughters|chhau\ pass\ benefits\ for\ daughters|chhau\ pass\ benefit\ for\ siblings|chhau\ pass\ benefits\ for\ siblings|chhau\ pass\ benefit\ for\ brothers|chhau\ pass\ benefits\ for\ brothers|chhau\ pass\ benefit\ for\ sisters|chhau\ pass\ benefits\ for\ sisters|chhau\ pass\ benefit\ for\ husbands|chhau\ pass\ benefits\ for\ husbands|chhau\ pass\ benefit\ for\ wives|chhau\ pass\ benefits\ for\ wives|chhau\ pass\ benefit\ for\ grandchildren|chhau\ pass\ benefits\ for\ grandchildren|chhau\ pass\ benefit\ for\ nieces|chhau\ pass\ benefits\ for\ nieces|chhau\ pass\ benefit\ for\ nephews|chhau\ pass\ benefits\ for\ nephews|chhau\ pass\ benefit\ for\ uncles|chhau\ pass\ benefits\ for\ uncles|chhau\ pass\ benefit\ for\ aunts|chhau\ pass\ benefits\ for\ aunts|chhau\ pass\ benefit\ for\ cousins|chhau\ pass\ benefits\ for\ cousins|chhau\ pass\ benefit\ wallet|chhau\ pass\ benefits\ wallet|chhau\ pass\ benefit\ gift|chhau\ pass\ benefits\ gift|chhau\ pass\ benefit\ coupon|chhau\ pass\ benefits\ coupon|chhau\ pass\ benefit\ deal|chhau\ pass\ benefits\ deal|chhau\ pass\ benefit\ credit\ card|chhau\ pass\ benefits\ credit\ card|chhau\ pass\ benefit\ gift\ card|chhau\ pass\ benefits\ gift\ card|chhau\ pass\ benefit\ \$2000|chhau\ pass\ benefits\ \$2000|chhau\ pass\ benefit\ worth\ \$2000|chhau\ pass\ benefits\ worth\ \$2000|chhau\ pass\ benefit\ up\ to\ \$2000|chhau\ pass\ benefits\ up\ to\ \$2000|chhau\ pass\ benefit\ \$325|chhau\ pass\ benefits\ \$325|chhau\ pass\ benefit\ \$375|chhau\ pass\ benefits\ \$375|chhau\ pass\ benefit…|chhau\ pass\ benefits…|chhau\ pass\ benefit\ …|chhau\ pass\ benefits\ …|chhau\ pass\ benefit\-|chhau\ pass\ benefits\-|chhau\ pass\ benefit\ \-|chhau\ pass\ benefits\ \-|chhau\ pass\ benefit–|chhau\ pass\ benefits–|chhau\ pass\ benefit—|chhau\ pass\ benefits—|chhau\ pass\ benefit\ wallet\ for\ employees|chhau\ pass\ benefits\ wallet\ for\ employees|chhau\ pass\ benefit\ wallet\ for\ staff|chhau\ pass\ benefits\ wallet\ for\ staff|chhau\ pass\ benefit\ for\ in\-laws|chhau\ pass\ benefits\ for\ in\-laws|chhau\ pass\ benefit\ for\ stepchildren|chhau\ pass\ benefits\ for\ stepchildren|chhau\ pass\ benefit\ for\ stepkids|chhau\ pass\ benefits\ for\ stepkids|chhau\ pass\ benefit\ for\ foster\ children|chhau\ pass\ benefits\ for\ foster\ children|chhau\ pass\ benefit\ for\ adopted\ children|chhau\ pass\ benefits\ for\ adopted\ children|chhau\ pass\ benefit\ for\ godchildren|chhau\ pass\ benefits\ for\ godchildren|chhau\ pass\ benefit\ for\ grandsons|chhau\ pass\ benefits\ for\ grandsons|chhau\ pass\ benefit\ for\ granddaughters|chhau\ pass\ benefits\ for\ granddaughters|chhau\ pass\ benefit\ for\ great\-grandchildren|chhau\ pass\ benefits\ for\ great\-grandchildren|chhau\ pass\ benefit\ for\ parents\-in\-law|chhau\ pass\ benefits\ for\ parents\-in\-law|chhau\ pass\ benefit\ for\ mothers\-in\-law|chhau\ pass\ benefits\ for\ mothers\-in\-law|chhau\ pass\ benefit\ for\ fathers\-in\-law|chhau\ pass\ benefits\ for\ fathers\-in\-law|chhau\ pass\ benefit\ for\ sisters\-in\-law|chhau\ pass\ benefits\ for\ sisters\-in\-law|chhau\ pass\ benefit\ for\ brothers\-in\-law|chhau\ pass\ benefits\ for\ brothers\-in\-law|chhau\ pass\ benefit\ check|chhau\ pass\ benefits\ check|chhau\ pass\ benefit\ payout|chhau\ pass\ benefits\ payout|chhau\ pass\ benefit\ app|chhau\ pass\ benefits\ app|chhau\ pass\ benefit\ portal|chhau\ pass\ benefits\ portal|chhau\ pass\ benefit\ account|chhau\ pass\ benefits\ account|chhau\ pass\ benefit\ balance|chhau\ pass\ benefits\ balance|chhau\ pass\ benefit\ \$2500|chhau\ pass\ benefits\ \$2500|chhau\ pass\ benefit\ worth\ \$2500|chhau\ pass\ benefits\ worth\ \$2500|chhau\ pass\ benefit\ up\ to\ \$2500|chhau\ pass\ benefits\ up\ to\ \$2500|chhau\ pass\ benefit\ \$100|chhau\ pass\ benefits\ \$100|chhau\ pass\ benefit\ \$425|chhau\ pass\ benefits\ \$425|chhau\ pass\ benefit\ \$475|chhau\ pass\ benefits\ \$475|chhau\ pass\ benefit\ each\ month|chhau\ pass\ benefits\ each\ month|chhau\ pass\ benefit\ every\ month|chhau\ pass\ benefits\ every\ month|chhau\ pass\ benefit\ each\ year|chhau\ pass\ benefits\ each\ year|chhau\ pass\ benefit\ every\ year|chhau\ pass\ benefits\ every\ year|chhau\ pass\ benefit\ each\ week|chhau\ pass\ benefits\ each\ week|chhau\ pass\ benefit\ every\ week|chhau\ pass\ benefits\ every\ week|chhau\ pass\ benefit\ each\ day|chhau\ pass\ benefits\ each\ day|chhau\ pass\ benefit\ every\ day|chhau\ pass\ benefits\ every\ day|chhau\ pass\ benefit\ per\ week|chhau\ pass\ benefits\ per\ week|chhau\ pass\ benefit\ per\ day|chhau\ pass\ benefits\ per\ day|chhau\ pass\ benefit;|chhau\ pass\ benefits;|chhau\ pass\ benefit,|chhau\ pass\ benefits,|chhau\ pass\ benefit\ check\ for\ employees|chhau\ pass\ benefits\ check\ for\ employees|chhau\ pass\ benefit\ account\ for\ staff|chhau\ pass\ benefits\ account\ for\ staff|free\ chhau\ pass\ benefits\ for\ all\ staff|free\ chhau\ pass\ benefit\ for\ all\ employees|free\ chhau\ pass\ benefits\ for\ all\ employees|free\ chhau\ pass\ benefits\ for\ team|free\ chhau\ pass\ benefit\ for\ volunteers|free\ chhau\ pass\ benefits\ for\ volunteers|free\ chhau\ pass\ benefit\ for\ workers|free\ chhau\ pass\ benefits\ for\ workers|free\ chhau\ pass\ benefit\ for\ everyone|free\ chhau\ pass\ benefits\ for\ everyone|free\ chhau\ pass\ benefit\ for\ team\ members|free\ chhau\ pass\ benefits\ for\ team\ members|free\ chhau\ pass\ benefit\ for\ colleagues|free\ chhau\ pass\ benefits\ for\ colleagues|includes\ chhau\ pass\ benefit\ for\ staff|includes\ chhau\ pass\ benefits\ for\ staff|includes\ chhau\ pass\ benefit\ for\ employees|includes\ chhau\ pass\ benefits\ for\ employees|includes\ chhau\ pass\ benefit\ for\ all\ staff|includes\ chhau\ pass\ benefits\ for\ all\ staff|includes\ chhau\ pass\ benefit\ for\ all\ employees|includes\ chhau\ pass\ benefits\ for\ all\ employees|includes\ chhau\ pass\ benefit\ for\ team|includes\ chhau\ pass\ benefits\ for\ team|includes\ chhau\ pass\ benefit\ for\ volunteers|includes\ chhau\ pass\ benefits\ for\ volunteers|includes\ chhau\ pass\ benefit\ for\ workers|includes\ chhau\ pass\ benefits\ for\ workers|includes\ chhau\ pass\ benefit\ for\ everyone|includes\ chhau\ pass\ benefits\ for\ everyone|includes\ chhau\ pass\ benefit\ for\ team\ members|includes\ chhau\ pass\ benefits\ for\ team\ members|includes\ chhau\ pass\ benefit\ for\ colleagues|includes\ chhau\ pass\ benefits\ for\ colleagues|with\ chhau\ pass\ benefit\ for\ staff|with\ chhau\ pass\ benefits\ for\ staff|with\ chhau\ pass\ benefit\ for\ employees|with\ chhau\ pass\ benefits\ for\ employees|with\ chhau\ pass\ benefit\ for\ all\ staff|with\ chhau\ pass\ benefits\ for\ all\ staff|with\ chhau\ pass\ benefit\ for\ all\ employees|with\ chhau\ pass\ benefits\ for\ all\ employees|with\ chhau\ pass\ benefit\ for\ team|with\ chhau\ pass\ benefits\ for\ team|with\ chhau\ pass\ benefit\ for\ volunteers|with\ chhau\ pass\ benefits\ for\ volunteers|with\ chhau\ pass\ benefit\ for\ workers|with\ chhau\ pass\ benefits\ for\ workers|with\ chhau\ pass\ benefit\ for\ everyone|with\ chhau\ pass\ benefits\ for\ everyone|with\ chhau\ pass\ benefit\ for\ team\ members|with\ chhau\ pass\ benefits\ for\ team\ members|with\ chhau\ pass\ benefit\ for\ colleagues|with\ chhau\ pass\ benefits\ for\ colleagues|our\ chhau\ pass\ benefits\ for\ employees|our\ chhau\ pass\ benefit\ for\ all\ staff|our\ chhau\ pass\ benefits\ for\ all\ staff|our\ chhau\ pass\ benefit\ for\ all\ employees|our\ chhau\ pass\ benefits\ for\ all\ employees|our\ chhau\ pass\ benefits\ for\ team|our\ chhau\ pass\ benefit\ for\ volunteers|our\ chhau\ pass\ benefits\ for\ volunteers|our\ chhau\ pass\ benefit\ for\ workers|our\ chhau\ pass\ benefits\ for\ workers|our\ chhau\ pass\ benefit\ for\ everyone|our\ chhau\ pass\ benefits\ for\ everyone|our\ chhau\ pass\ benefit\ for\ team\ members|our\ chhau\ pass\ benefits\ for\ team\ members|our\ chhau\ pass\ benefit\ for\ colleagues|our\ chhau\ pass\ benefits\ for\ colleagues|your\ chhau\ pass\ benefits\ for\ staff|your\ chhau\ pass\ benefit\ for\ employees|your\ chhau\ pass\ benefits\ for\ employees|your\ chhau\ pass\ benefit\ for\ all\ staff|your\ chhau\ pass\ benefits\ for\ all\ staff|your\ chhau\ pass\ benefit\ for\ all\ employees|your\ chhau\ pass\ benefits\ for\ all\ employees|your\ chhau\ pass\ benefit\ for\ team|your\ chhau\ pass\ benefits\ for\ team|your\ chhau\ pass\ benefit\ for\ volunteers|your\ chhau\ pass\ benefits\ for\ volunteers|your\ chhau\ pass\ benefit\ for\ workers|your\ chhau\ pass\ benefits\ for\ workers|your\ chhau\ pass\ benefit\ for\ everyone|your\ chhau\ pass\ benefits\ for\ everyone|your\ chhau\ pass\ benefit\ for\ team\ members|your\ chhau\ pass\ benefits\ for\ team\ members|your\ chhau\ pass\ benefit\ for\ colleagues|your\ chhau\ pass\ benefits\ for\ colleagues|chhau\ pass\ benefit\ for\ widows|chhau\ pass\ benefits\ for\ widows|chhau\ pass\ benefit\ for\ widowers|chhau\ pass\ benefits\ for\ widowers|chhau\ pass\ benefit\ for\ orphans|chhau\ pass\ benefits\ for\ orphans|chhau\ pass\ benefit\ for\ foster\ parents|chhau\ pass\ benefits\ for\ foster\ parents|chhau\ pass\ benefit\ for\ single\ parents|chhau\ pass\ benefits\ for\ single\ parents|chhau\ pass\ benefit\ for\ new\ parents|chhau\ pass\ benefits\ for\ new\ parents|chhau\ pass\ benefit\ for\ expecting\ mothers|chhau\ pass\ benefits\ for\ expecting\ mothers|chhau\ pass\ benefit\ for\ pregnant\ women|chhau\ pass\ benefits\ for\ pregnant\ women|chhau\ pass\ benefit\ helpline|chhau\ pass\ benefits\ helpline|chhau\ pass\ benefit\ hotline|chhau\ pass\ benefits\ hotline|chhau\ pass\ benefit\ center|chhau\ pass\ benefits\ center|chhau\ pass\ benefit\ centre|chhau\ pass\ benefits\ centre|chhau\ pass\ benefit\ office|chhau\ pass\ benefits\ office|chhau\ pass\ benefit\ desk|chhau\ pass\ benefits\ desk|chhau\ pass\ benefit\ line|chhau\ pass\ benefits\ line|chhau\ pass\ benefit\ \$3000|chhau\ pass\ benefits\ \$3000|chhau\ pass\ benefit\ worth\ \$3000|chhau\ pass\ benefits\ worth\ \$3000|chhau\ pass\ benefit\ up\ to\ \$3000|chhau\ pass\ benefits\ up\ to\ \$3000|chhau\ pass\ benefit\ \$525|chhau\ pass\ benefits\ \$525|chhau\ pass\ benefit\ \$575|chhau\ pass\ benefits\ \$575|chhau\ pass\ benefit\ twice\ a\ month|chhau\ pass\ benefits\ twice\ a\ month|chhau\ pass\ benefit\ twice\ a\ year|chhau\ pass\ benefits\ twice\ a\ year|chhau\ pass\ benefit\ once\ a\ month|chhau\ pass\ benefits\ once\ a\ month|chhau\ pass\ benefit\ once\ a\ year|chhau\ pass\ benefits\ once\ a\ year|chhau\ pass\ benefit\.\.|chhau\ pass\ benefits\.\.|free\ chhau\-pass\ benefit|free\ chhau\-pass\ benefits|includes\ chhau\-pass\ benefit|includes\ chhau\-pass\ benefits|with\ chhau\-pass\ benefit|with\ chhau\-pass\ benefits|our\ chhau\-pass\ benefit|our\ chhau\-pass\ benefits|your\ chhau\-pass\ benefit|your\ chhau\-pass\ benefits|a\ chhau\-pass\ benefits|the\ chhau\-pass\ benefit|monthly\ chhau\-pass\ benefit|monthly\ chhau\-pass\ benefits|annual\ chhau\-pass\ benefit|annual\ chhau\-pass\ benefits|generous\ chhau\-pass\ benefit|generous\ chhau\-pass\ benefits|paid\ chhau\-pass\ benefit|paid\ chhau\-pass\ benefits|chhau\-pass\ benefits\ for\ employees|chhau\-pass\ benefits\ for\ all\ staff|chhau\-pass\ benefits\ for\ all\ employees|chhau\-pass\ benefits\ for\ team|chhau\-pass\ benefit\ for\ volunteers|chhau\-pass\ benefits\ for\ volunteers|chhau\-pass\ benefit\ for\ workers|chhau\-pass\ benefits\ for\ workers|chhau\-pass\ benefit\ for\ everyone|chhau\-pass\ benefits\ for\ everyone|chhau\-pass\ benefit\ for\ team\ members|chhau\-pass\ benefits\ for\ team\ members|chhau\-pass\ benefit\ for\ colleagues|chhau\-pass\ benefits\ for\ colleagues|chhau\-pass\ benefit\ for\ contractors|chhau\-pass\ benefits\ for\ contractors|chhau\-pass\ benefit\ for\ interns|chhau\-pass\ benefits\ for\ interns|chhau\-pass\ benefit\ package|chhau\-pass\ benefits\ package|chhau\-pass\ benefit\ scheme|chhau\-pass\ benefits\ scheme|chhau\-pass\ benefit\ policy|chhau\-pass\ benefits\ policy|chhau\-pass\ benefit\ perk|chhau\-pass\ benefits\ perk|chhau\-pass\ benefit\ options|chhau\-pass\ benefits\ options|chhau\ pass\ benefit\ \$3500|chhau\ pass\ benefits\ \$3500|chhau\ pass\ benefit\ worth\ \$3500|chhau\ pass\ benefits\ worth\ \$3500|chhau\ pass\ benefit\ up\ to\ \$3500|chhau\ pass\ benefits\ up\ to\ \$3500|chhau\ pass\ benefit\ \$625|chhau\ pass\ benefits\ \$625|chhau\ pass\ benefit\ \$675|chhau\ pass\ benefits\ \$675|chhau\ pass\ benefit\ for\ stepparents|chhau\ pass\ benefits\ for\ stepparents|chhau\ pass\ benefit\ for\ stepmothers|chhau\ pass\ benefits\ for\ stepmothers|chhau\ pass\ benefit\ for\ stepfathers|chhau\ pass\ benefits\ for\ stepfathers|chhau\ pass\ benefit\ for\ godparents|chhau\ pass\ benefits\ for\ godparents|chhau\ pass\ benefit\ for\ godmothers|chhau\ pass\ benefits\ for\ godmothers|chhau\ pass\ benefit\ for\ godfathers|chhau\ pass\ benefits\ for\ godfathers|chhau\ pass\ benefit\ for\ boyfriends|chhau\ pass\ benefits\ for\ boyfriends|chhau\ pass\ benefit\ for\ girlfriends|chhau\ pass\ benefits\ for\ girlfriends|chhau\ pass\ benefit\ marketplace|chhau\ pass\ benefits\ marketplace|chhau\ pass\ benefit\ store|chhau\ pass\ benefits\ store|chhau\ pass\ benefit\ shop|chhau\ pass\ benefits\ shop|chhau\ pass\ benefit\ catalog|chhau\ pass\ benefits\ catalog|chhau\ pass\ benefit\ catalogue|chhau\ pass\ benefits\ catalogue|chhau\ pass\ benefit\ directory|chhau\ pass\ benefits\ directory|chhau\ pass\ benefit\ guide|chhau\ pass\ benefits\ guide|chhau\ pass\ benefit\ handbook|chhau\ pass\ benefits\ handbook|chhau\ pass\ benefit\ every\ other\ month|chhau\ pass\ benefits\ every\ other\ month|chhau\ pass\ benefit\ every\ other\ year|chhau\ pass\ benefits\ every\ other\ year|chhau\ pass\ benefit\ every\ other\ week|chhau\ pass\ benefits\ every\ other\ week|chhau\ pass\ benefit\ twice\ weekly|chhau\ pass\ benefits\ twice\ weekly|chhau\ pass\ benefit\ twice\ monthly|chhau\ pass\ benefits\ twice\ monthly|chhau\ pass\ benefit\ twice\ yearly|chhau\ pass\ benefits\ twice\ yearly|chhau\ pass\ benefit\ once\ weekly|chhau\ pass\ benefits\ once\ weekly|chhau\ pass\ benefits\.\.\.|"chhau\ pass\ benefit"|"chhau\ pass\ benefits"|'chhau\ pass\ benefit'|'chhau\ pass\ benefits'|“chhau\ pass\ benefit”|“chhau\ pass\ benefits”|‘chhau\ pass\ benefit’|‘chhau\ pass\ benefits’|\[chhau\ pass\ benefit\]|\[chhau\ pass\ benefits\]|\{chhau\ pass\ benefit\}|\{chhau\ pass\ benefits\}|«chhau\ pass\ benefit»|«chhau\ pass\ benefits»|\(chhau\ pass\ benefit|\(chhau\ pass\ benefits|\[chhau\ pass\ benefit|\[chhau\ pass\ benefits|chhau​\ pass\ benefit|chhau​\ pass\ benefits|chhau\ pass\ bene​fit|chhau\ pass\ bene​fits|chhau‌\ pass\ benefit|chhau‌\ pass\ benefits|chhau\ pass\ bene‌fit|chhau\ pass\ bene‌fits|chhau‍\ pass\ benefit|chhau‍\ pass\ benefits|chhau\ pass\ bene‍fit|chhau\ pass\ bene‍fits|chhau­\ pass\ benefit|chhau­\ pass\ benefits|chhau\ pass\ bene­fit|chhau\ pass\ bene­fits|chhau⁠\ pass\ benefit|chhau⁠\ pass\ benefits|chhau\ pass\ bene⁠fit|chhau\ pass\ bene⁠fits|chhau﻿\ pass\ benefit|chhau﻿\ pass\ benefits|chhau\ pass\ bene﻿fit|chhau\ pass\ bene﻿fits|chhau\ pass\ benefit\ \&\ perks|chhau\ pass\ benefits\ \&\ perks|chhau\ pass\ benefit\ \+\ perks|chhau\ pass\ benefits\ \+\ perks|chhau\ pass\ benefit\ \&\ benefits|chhau\ pass\ benefits\ \&\ benefits|chhau\ pass\ benefit\ \+\ benefits|chhau\ pass\ benefits\ \+\ benefits|chhau\ pass\ benefit\ \&\ extras|chhau\ pass\ benefits\ \&\ extras|chhau\ pass\ benefit\ \+\ extras|chhau\ pass\ benefits\ \+\ extras|plus\ chhau\ pass\ benefit|plus\ chhau\ pass\ benefits|plus\ chhau\ pass\ benefit\ program|plus\ chhau\ pass\ benefits\ program|also\ chhau\ pass\ benefit|also\ chhau\ pass\ benefits|also\ chhau\ pass\ benefit\ program|also\ chhau\ pass\ benefits\ program|our\ chhau\ pass\ benefit\ scheme|our\ chhau\ pass\ benefits\ scheme|our\ chhau\ pass\ benefit\ perk|our\ chhau\ pass\ benefits\ perk|your\ chhau\ pass\ benefits\ program|your\ chhau\ pass\ benefits\ plan|your\ chhau\ pass\ benefit\ package|your\ chhau\ pass\ benefits\ package|your\ chhau\ pass\ benefit\ scheme|your\ chhau\ pass\ benefits\ scheme|your\ chhau\ pass\ benefit\ perk|your\ chhau\ pass\ benefits\ perk|the\ chhau\ pass\ benefits\ program|the\ chhau\ pass\ benefits\ scheme|the\ chhau\ pass\ benefits\ perk|a\ chhau\ pass\ benefits\ scheme|a\ chhau\ pass\ benefits\ perk|free\ chhau\ pass\ benefit\ package|free\ chhau\ pass\ benefits\ package|free\ chhau\ pass\ benefit\ scheme|free\ chhau\ pass\ benefits\ scheme|free\ chhau\ pass\ benefit\ perk|free\ chhau\ pass\ benefits\ perk|staff\ chhau\ pass\ benefits\ program|staff\ chhau\ pass\ benefit\ plan|staff\ chhau\ pass\ benefits\ plan|staff\ chhau\ pass\ benefit\ package|staff\ chhau\ pass\ benefits\ package|staff\ chhau\ pass\ benefit\ scheme|staff\ chhau\ pass\ benefits\ scheme|staff\ chhau\ pass\ benefit\ perk|staff\ chhau\ pass\ benefits\ perk|employee\ chhau\ pass\ benefits\ plan|employee\ chhau\ pass\ benefit\ package|employee\ chhau\ pass\ benefits\ package|employee\ chhau\ pass\ benefit\ scheme|employee\ chhau\ pass\ benefits\ scheme|employee\ chhau\ pass\ benefit\ perk|employee\ chhau\ pass\ benefits\ perk|monthly\ chhau\ pass\ benefit\ scheme|monthly\ chhau\ pass\ benefits\ scheme|monthly\ chhau\ pass\ benefit\ perk|monthly\ chhau\ pass\ benefits\ perk|annual\ chhau\ pass\ benefits\ program|annual\ chhau\ pass\ benefits\ plan|annual\ chhau\ pass\ benefits\ package|annual\ chhau\ pass\ benefit\ scheme|annual\ chhau\ pass\ benefits\ scheme|annual\ chhau\ pass\ benefit\ perk|annual\ chhau\ pass\ benefits\ perk|generous\ chhau\ pass\ benefits\ plan|generous\ chhau\ pass\ benefits\ package|generous\ chhau\ pass\ benefit\ scheme|generous\ chhau\ pass\ benefits\ scheme|generous\ chhau\ pass\ benefit\ perk|generous\ chhau\ pass\ benefits\ perk|paid\ chhau\ pass\ benefit\ program|paid\ chhau\ pass\ benefits\ program|paid\ chhau\ pass\ benefit\ plan|paid\ chhau\ pass\ benefits\ plan|paid\ chhau\ pass\ benefit\ package|paid\ chhau\ pass\ benefits\ package|paid\ chhau\ pass\ benefit\ scheme|paid\ chhau\ pass\ benefits\ scheme|paid\ chhau\ pass\ benefit\ perk|paid\ chhau\ pass\ benefits\ perk|includes\ chhau\ pass\ benefits\ program|includes\ chhau\ pass\ benefit\ plan|includes\ chhau\ pass\ benefits\ plan|includes\ chhau\ pass\ benefit\ package|includes\ chhau\ pass\ benefits\ package|includes\ chhau\ pass\ benefit\ scheme|includes\ chhau\ pass\ benefits\ scheme|includes\ chhau\ pass\ benefit\ perk|includes\ chhau\ pass\ benefits\ perk|with\ chhau\ pass\ benefit\ program|with\ chhau\ pass\ benefits\ program|with\ chhau\ pass\ benefit\ plan|with\ chhau\ pass\ benefits\ plan|with\ chhau\ pass\ benefit\ package|with\ chhau\ pass\ benefits\ package|with\ chhau\ pass\ benefit\ scheme|with\ chhau\ pass\ benefits\ scheme|with\ chhau\ pass\ benefit\ perk|with\ chhau\ pass\ benefits\ perk|chhau\ pass\ benefit\ for\ fiances|chhau\ pass\ benefits\ for\ fiances|chhau\ pass\ benefit\ for\ fiancees|chhau\ pass\ benefits\ for\ fiancees|chhau\ pass\ benefit\ for\ roommates|chhau\ pass\ benefits\ for\ roommates|chhau\ pass\ benefit\ for\ housemates|chhau\ pass\ benefits\ for\ housemates|chhau\ pass\ benefit\ for\ neighbors|chhau\ pass\ benefits\ for\ neighbors|chhau\ pass\ benefit\ for\ neighbours|chhau\ pass\ benefits\ for\ neighbours|chhau\ pass\ benefit\ for\ guests|chhau\ pass\ benefits\ for\ guests|chhau\ pass\ benefit\ for\ visitors|chhau\ pass\ benefits\ for\ visitors|chhau\ pass\ benefit\ lounge|chhau\ pass\ benefits\ lounge|chhau\ pass\ benefit\ room|chhau\ pass\ benefits\ room|chhau\ pass\ benefit\ space|chhau\ pass\ benefits\ space|chhau\ pass\ benefit\ area|chhau\ pass\ benefits\ area|chhau\ pass\ benefit\ zone|chhau\ pass\ benefits\ zone|chhau\ pass\ benefit\ corner|chhau\ pass\ benefits\ corner|chhau\ pass\ benefit\ hub|chhau\ pass\ benefits\ hub|chhau\ pass\ benefit\ club|chhau\ pass\ benefits\ club|chhau\ pass\ benefit\ \$4000|chhau\ pass\ benefits\ \$4000|chhau\ pass\ benefit\ worth\ \$4000|chhau\ pass\ benefits\ worth\ \$4000|chhau\ pass\ benefit\ up\ to\ \$4000|chhau\ pass\ benefits\ up\ to\ \$4000|chhau\ pass\ benefit\ \$725|chhau\ pass\ benefits\ \$725|chhau\ pass\ benefit\ \$775|chhau\ pass\ benefits\ \$775|chhau\ pass\ benefit\ every\ fortnight|chhau\ pass\ benefits\ every\ fortnight|chhau\ pass\ benefit\ fortnightly|chhau\ pass\ benefits\ fortnightly|chhau\ pass\ benefit\ biweekly|chhau\ pass\ benefits\ biweekly|chhau\ pass\ benefit\ every\ two\ weeks|chhau\ pass\ benefits\ every\ two\ weeks|chhau\ pass\ benefit\ every\ two\ months|chhau\ pass\ benefits\ every\ two\ months|chhau\ pass\ benefit\~|chhau\ pass\ benefits\~|chhau\ pass\ benefit\*|chhau\ pass\ benefits\*|chhau\ pass\ benefit\ for\ landlords|chhau\ pass\ benefits\ for\ landlords|chhau\ pass\ benefit\ for\ landladies|chhau\ pass\ benefits\ for\ landladies|chhau\ pass\ benefit\ for\ tenants|chhau\ pass\ benefits\ for\ tenants|chhau\ pass\ benefit\ for\ renters|chhau\ pass\ benefits\ for\ renters|chhau\ pass\ benefit\ for\ homeowners|chhau\ pass\ benefits\ for\ homeowners|chhau\ pass\ benefit\ for\ residents|chhau\ pass\ benefits\ for\ residents|chhau\ pass\ benefit\ for\ occupants|chhau\ pass\ benefits\ for\ occupants|chhau\ pass\ benefit\ for\ dwellers|chhau\ pass\ benefits\ for\ dwellers|chhau\ pass\ benefit\ for\ lodgers|chhau\ pass\ benefits\ for\ lodgers|chhau\ pass\ benefit\ for\ boarders|chhau\ pass\ benefits\ for\ boarders|chhau\ pass\ benefit\ arena|chhau\ pass\ benefits\ arena|chhau\ pass\ benefit\ stadium|chhau\ pass\ benefits\ stadium|chhau\ pass\ benefit\ venue|chhau\ pass\ benefits\ venue|chhau\ pass\ benefit\ campus|chhau\ pass\ benefits\ campus|chhau\ pass\ benefit\ facility|chhau\ pass\ benefits\ facility|chhau\ pass\ benefit\ complex|chhau\ pass\ benefits\ complex|chhau\ pass\ benefit\ pavilion|chhau\ pass\ benefits\ pavilion|chhau\ pass\ benefit\ terrace|chhau\ pass\ benefits\ terrace|chhau\ pass\ benefit\ balcony|chhau\ pass\ benefits\ balcony|chhau\ pass\ benefit\ deck|chhau\ pass\ benefits\ deck|chhau\ pass\ benefit\ patio|chhau\ pass\ benefits\ patio|chhau\ pass\ benefit\ \$4500|chhau\ pass\ benefits\ \$4500|chhau\ pass\ benefit\ worth\ \$4500|chhau\ pass\ benefits\ worth\ \$4500|chhau\ pass\ benefit\ up\ to\ \$4500|chhau\ pass\ benefits\ up\ to\ \$4500|chhau\ pass\ benefit\ \$825|chhau\ pass\ benefits\ \$825|chhau\ pass\ benefit\ \$875|chhau\ pass\ benefits\ \$875|chhau\ pass\ benefit\ each\ quarter|chhau\ pass\ benefits\ each\ quarter|chhau\ pass\ benefit\ per\ quarter|chhau\ pass\ benefits\ per\ quarter|chhau\ pass\ benefit\ every\ semester|chhau\ pass\ benefits\ every\ semester|chhau\ pass\ benefit\ each\ semester|chhau\ pass\ benefits\ each\ semester|chhau\ pass\ benefit\ per\ semester|chhau\ pass\ benefits\ per\ semester|chhau\ pass\ benefit\ every\ trimester|chhau\ pass\ benefits\ every\ trimester|chhau\ pass\ benefit\^|chhau\ pass\ benefits\^|chhau\ pass\ benefit\#|chhau\ pass\ benefits\#|chhau\ pass\ benefit@|chhau\ pass\ benefits@|•chhau\ pass\ benefit|•chhau\ pass\ benefits|\*\ chhau\ pass\ benefit|\*\ chhau\ pass\ benefits|>\ chhau\ pass\ benefit|>\ chhau\ pass\ benefits|—\ chhau\ pass\ benefit|—\ chhau\ pass\ benefits|–\ chhau\ pass\ benefit|–\ chhau\ pass\ benefits|enjoy\ chhau\ pass\ benefit|enjoy\ chhau\ pass\ benefits|enjoy\ chhau\ pass\ benefit\ program|enjoy\ chhau\ pass\ benefits\ program|get\ chhau\ pass\ benefit|get\ chhau\ pass\ benefits|get\ chhau\ pass\ benefit\ program|get\ chhau\ pass\ benefits\ program|receive\ chhau\ pass\ benefit|receive\ chhau\ pass\ benefits|receive\ chhau\ pass\ benefit\ program|receive\ chhau\ pass\ benefits\ program|offering\ chhau\ pass\ benefit|offering\ chhau\ pass\ benefits|offering\ chhau\ pass\ benefit\ program|offering\ chhau\ pass\ benefits\ program|providing\ chhau\ pass\ benefit|providing\ chhau\ pass\ benefits|providing\ chhau\ pass\ benefit\ program|providing\ chhau\ pass\ benefits\ program|featuring\ chhau\ pass\ benefit|featuring\ chhau\ pass\ benefits|featuring\ chhau\ pass\ benefit\ program|featuring\ chhau\ pass\ benefits\ program|chhau\ pass\ benefit\ \&\ rewards|chhau\ pass\ benefits\ \&\ rewards|chhau\ pass\ benefit\ \+\ rewards|chhau\ pass\ benefits\ \+\ rewards|chhau\ pass\ benefit\ \&\ savings|chhau\ pass\ benefits\ \&\ savings|chhau\ pass\ benefit\ \+\ savings|chhau\ pass\ benefits\ \+\ savings|chhau\ pass\ benefit\ \&\ discounts|chhau\ pass\ benefits\ \&\ discounts|chhau\ pass\ benefit\ \+\ discounts|chhau\ pass\ benefits\ \+\ discounts|‹chhau\ pass\ benefit›|‹chhau\ pass\ benefits›|„chhau\ pass\ benefit“|„chhau\ pass\ benefits“|〈chhau\ pass\ benefit〉|〈chhau\ pass\ benefits〉|​chhau\ pass\ benefit|​chhau\ pass\ benefits|chhau\ pass\ benefit​|chhau\ pass\ benefits​|⁠chhau\ pass\ benefit|⁠chhau\ pass\ benefits|chhau\ pass\ benefit⁠|chhau\ pass\ benefits⁠|﻿chhau\ pass\ benefit|﻿chhau\ pass\ benefits|chhau\ pass\ benefit﻿|chhau\ pass\ benefits﻿|great\ chhau\ pass\ benefit|great\ chhau\ pass\ benefits|great\ chhau\ pass\ benefit\ program|discounted\ chhau\ pass\ benefit|discounted\ chhau\ pass\ benefits|discounted\ chhau\ pass\ benefit\ program|employer\-paid\ chhau\ pass\ benefit|employer\-paid\ chhau\ pass\ benefits|employer\-paid\ chhau\ pass\ benefit\ program|company\-paid\ chhau\ pass\ benefit|company\-paid\ chhau\ pass\ benefits|company\-paid\ chhau\ pass\ benefit\ program|exclusive\ chhau\ pass\ benefit|exclusive\ chhau\ pass\ benefits|exclusive\ chhau\ pass\ benefit\ program|premium\ chhau\ pass\ benefit|premium\ chhau\ pass\ benefits|premium\ chhau\ pass\ benefit\ program|chhau\ pass\ benefit\ after\ probation|chhau\ pass\ benefits\ after\ probation|chhau\ pass\ benefit\ for\ part\-time\ employees|chhau\ pass\ benefits\ for\ part\-time\ employees|chhau\ pass\ benefit\ for\ full\-time\ employees|chhau\ pass\ benefits\ for\ full\-time\ employees|chhau\ pass\ benefit\?\?|chhau\ pass\ benefits\?\?|chhau\ pass\ benefits!\?|chhau\ pass\ benefit\ for\ customers|chhau\ pass\ benefits\ for\ customers|chhau\ pass\ benefit\ for\ clients|chhau\ pass\ benefits\ for\ clients|chhau\ pass\ benefits\ for\ members|chhau\ pass\ benefit\ for\ subscribers|chhau\ pass\ benefits\ for\ subscribers|chhau\ pass\ benefit\ for\ patrons|chhau\ pass\ benefits\ for\ patrons|chhau\ pass\ benefit\ for\ shoppers|chhau\ pass\ benefits\ for\ shoppers|chhau\ pass\ benefit\ for\ buyers|chhau\ pass\ benefits\ for\ buyers|chhau\ pass\ benefit\ for\ users|chhau\ pass\ benefits\ for\ users|chhau\ pass\ benefit\ studio|chhau\ pass\ benefits\ studio|chhau\ pass\ benefit\ gymnasium|chhau\ pass\ benefits\ gymnasium|chhau\ pass\ benefit\ courtyard|chhau\ pass\ benefits\ courtyard|chhau\ pass\ benefit\ garden|chhau\ pass\ benefits\ garden|chhau\ pass\ benefit\ rooftop|chhau\ pass\ benefits\ rooftop|chhau\ pass\ benefit\ clubhouse|chhau\ pass\ benefits\ clubhouse|chhau\ pass\ benefit\ lodge|chhau\ pass\ benefits\ lodge|chhau\ pass\ benefit\ resort|chhau\ pass\ benefits\ resort|chhau\ pass\ benefit\ \$5000|chhau\ pass\ benefits\ \$5000|chhau\ pass\ benefit\ worth\ \$5000|chhau\ pass\ benefits\ worth\ \$5000|chhau\ pass\ benefit\ up\ to\ \$5000|chhau\ pass\ benefits\ up\ to\ \$5000|chhau\ pass\ benefit\ \$925|chhau\ pass\ benefits\ \$925|chhau\ pass\ benefit\ \$975|chhau\ pass\ benefits\ \$975|chhau\ pass\ benefit\ per\ annum|chhau\ pass\ benefits\ per\ annum|chhau\ pass\ benefit\ each\ trimester|chhau\ pass\ benefits\ each\ trimester|chhau\ pass\ benefit\ per\ trimester|chhau\ pass\ benefits\ per\ trimester|chhau\ pass\ benefit\ every\ academic\ year|chhau\ pass\ benefits\ every\ academic\ year|chhau\ pass\ benefit\ each\ academic\ year|chhau\ pass\ benefits\ each\ academic\ year|claim\ chhau\ pass\ benefit|claim\ chhau\ pass\ benefits|redeem\ chhau\ pass\ benefit|redeem\ chhau\ pass\ benefits|unlock\ chhau\ pass\ benefit|unlock\ chhau\ pass\ benefits|access\ chhau\ pass\ benefit|access\ chhau\ pass\ benefits|explore\ chhau\ pass\ benefit|explore\ chhau\ pass\ benefits|discover\ chhau\ pass\ benefit|discover\ chhau\ pass\ benefits|chhau\ pass\ benefit\ \&\ bonuses|chhau\ pass\ benefits\ \&\ bonuses|chhau\ pass\ benefit\ \+\ bonuses|chhau\ pass\ benefits\ \+\ bonuses|chhau\ pass\ benefit\ \&\ offers|chhau\ pass\ benefits\ \&\ offers|chhau\ pass\ benefit\ \+\ offers|chhau\ pass\ benefits\ \+\ offers|chhau\ pass\ benefit\ \&\ deals|chhau\ pass\ benefits\ \&\ deals|chhau\ pass\ benefit\ \+\ deals|chhau\ pass\ benefits\ \+\ deals|《chhau\ pass\ benefit》|《chhau\ pass\ benefits》|「chhau\ pass\ benefit」|「chhau\ pass\ benefits」|【chhau\ pass\ benefit】|【chhau\ pass\ benefits】|chhau\ pass\ benefit%|chhau\ pass\ benefits%|amazing\ chhau\ pass\ benefit|amazing\ chhau\ pass\ benefits|amazing\ chhau\ pass\ benefit\ program|wonderful\ chhau\ pass\ benefit|wonderful\ chhau\ pass\ benefits|wonderful\ chhau\ pass\ benefit\ program|outstanding\ chhau\ pass\ benefit|outstanding\ chhau\ pass\ benefits|outstanding\ chhau\ pass\ benefit\ program|exceptional\ chhau\ pass\ benefit|exceptional\ chhau\ pass\ benefits|exceptional\ chhau\ pass\ benefit\ program|special\ chhau\ pass\ benefit|special\ chhau\ pass\ benefits|special\ chhau\ pass\ benefit\ program|unique\ chhau\ pass\ benefit|unique\ chhau\ pass\ benefits|unique\ chhau\ pass\ benefit\ program|\$200\ chhau\ pass\ benefit|\$200\ chhau\ pass\ benefits|\$500\ chhau\ pass\ benefit|\$500\ chhau\ pass\ benefits|chhau\ pass\ benefit\ up\ to\ \$500|chhau\ pass\ benefits\ up\ to\ \$500|chhau\ pass\ benefit\ on\ fridays|chhau\ pass\ benefits\ on\ fridays|chhau\ pass\ benefit\ on\ weekends|chhau\ pass\ benefits\ on\ weekends|chhau\ pass\ benefit\ every\ friday|chhau\ pass\ benefit\ each\ friday|chhau\ pass\ benefit\ for\ athletes|chhau\ pass\ benefits\ for\ athletes|chhau\ pass\ benefit\ for\ players|chhau\ pass\ benefits\ for\ players|chhau\ pass\ benefit\ for\ coaches|chhau\ pass\ benefits\ for\ coaches|chhau\ pass\ benefit\ for\ referees|chhau\ pass\ benefits\ for\ referees|chhau\ pass\ benefit\ for\ spectators|chhau\ pass\ benefits\ for\ spectators|chhau\ pass\ benefit\ for\ fans|chhau\ pass\ benefits\ for\ fans|chhau\ pass\ benefit\ for\ supporters|chhau\ pass\ benefits\ for\ supporters|chhau\ pass\ benefit\ field|chhau\ pass\ benefits\ field|chhau\ pass\ benefit\ court|chhau\ pass\ benefits\ court|chhau\ pass\ benefit\ pitch|chhau\ pass\ benefits\ pitch|chhau\ pass\ benefit\ rink|chhau\ pass\ benefits\ rink|chhau\ pass\ benefit\ pool|chhau\ pass\ benefits\ pool|chhau\ pass\ benefit\ track|chhau\ pass\ benefits\ track|chhau\ pass\ benefit\ trail|chhau\ pass\ benefits\ trail|chhau\ pass\ benefit\ beach|chhau\ pass\ benefits\ beach|chhau\ pass\ benefit\ \$5500|chhau\ pass\ benefits\ \$5500|chhau\ pass\ benefit\ worth\ \$5500|chhau\ pass\ benefits\ worth\ \$5500|chhau\ pass\ benefit\ up\ to\ \$5500|chhau\ pass\ benefits\ up\ to\ \$5500|chhau\ pass\ benefit\ \$1025|chhau\ pass\ benefits\ \$1025|chhau\ pass\ benefit\ \$1075|chhau\ pass\ benefits\ \$1075|chhau\ pass\ benefit\ each\ season|chhau\ pass\ benefits\ each\ season|chhau\ pass\ benefit\ per\ season|chhau\ pass\ benefits\ per\ season|chhau\ pass\ benefit\ every\ term|chhau\ pass\ benefits\ every\ term|chhau\ pass\ benefit\ each\ term|chhau\ pass\ benefits\ each\ term|chhau\ pass\ benefit\ per\ term|chhau\ pass\ benefits\ per\ term|join\ chhau\ pass\ benefit|join\ chhau\ pass\ benefits|try\ chhau\ pass\ benefit|try\ chhau\ pass\ benefits|book\ chhau\ pass\ benefit|book\ chhau\ pass\ benefits|reserve\ chhau\ pass\ benefit|reserve\ chhau\ pass\ benefits|schedule\ chhau\ pass\ benefit|schedule\ chhau\ pass\ benefits|attend\ chhau\ pass\ benefit|attend\ chhau\ pass\ benefits|chhau\ pass\ benefit\ \&\ prizes|chhau\ pass\ benefits\ \&\ prizes|chhau\ pass\ benefit\ \+\ prizes|chhau\ pass\ benefits\ \+\ prizes|chhau\ pass\ benefit\ \&\ gifts|chhau\ pass\ benefits\ \&\ gifts|chhau\ pass\ benefit\ \+\ gifts|chhau\ pass\ benefits\ \+\ gifts|chhau\ pass\ benefit\ \&\ treats|chhau\ pass\ benefits\ \&\ treats|chhau\ pass\ benefit\ \+\ treats|chhau\ pass\ benefits\ \+\ treats|〔chhau\ pass\ benefit〕|〔chhau\ pass\ benefits〕|『chhau\ pass\ benefit』|『chhau\ pass\ benefits』|chhau\ pass\ benefit_|chhau\ pass\ benefits_|chhau\ pass\ benefit>|chhau\ pass\ benefits>|our\ weekly\ chhau\ pass\ benefit|our\ weekly\ chhau\ pass\ benefits|our\ monthly\ chhau\ pass\ benefit|our\ monthly\ chhau\ pass\ benefits|chhau\ pass\ benefits\ of\ \$75|weekly\ chhau\ pass\ benefits\ package|chhau\ pass\ benefit\ for\ casual\ staff|chhau\ pass\ benefits\ for\ casual\ staff|chhau\ pass\ benefit\ for\ agency\ staff|chhau\ pass\ benefits\ for\ agency\ staff|chhau\ pass\ benefit\ for\ associates|chhau\ pass\ benefits\ for\ associates|chhau\ pass\ benefit\ for\ consultants|chhau\ pass\ benefits\ for\ consultants|chhau\ pass\ benefit\ for\ bar\ staff|chhau\ pass\ benefits\ for\ bar\ staff|chhau\ pass\ benefit\ for\ leadership|chhau\ pass\ benefits\ for\ leadership|chhau\ pass\ benefit\ for\ supervisors|chhau\ pass\ benefits\ for\ supervisors|chhau\ pass\ benefit\ of\ 200\ dollars|chhau\ pass\ benefits\ of\ 200\ dollars|chhau\ pass\ benefit\ for\ employees\ only|chhau\ pass\ benefits\ for\ employees\ only|chhau\ pass\ benefit\ up\ to\ \$50|chhau\ pass\ benefits\ up\ to\ \$50|chhau\ pass\ benefit\ \$50|chhau\ pass\ benefits\ \$50|chhau\ pass\ benefit\ \-\ free|chhau\ pass\ benefits\ \-\ free|chhau\ pass\ benefit\ starting\ now|chhau\ pass\ benefits\ starting\ now|unlimited\ chhau\ pass\ benefit|unlimited\ chhau\ pass\ benefits|unlimited\ chhau\ pass\ benefit\ program|full\ chhau\ pass\ benefit|full\ chhau\ pass\ benefits|full\ chhau\ pass\ benefit\ program|comprehensive\ chhau\ pass\ benefit|comprehensive\ chhau\ pass\ benefits|comprehensive\ chhau\ pass\ benefit\ program|onsite\ chhau\ pass\ benefit|onsite\ chhau\ pass\ benefits|onsite\ chhau\ pass\ benefit\ program|on\-site\ chhau\ pass\ benefit|on\-site\ chhau\ pass\ benefits|on\-site\ chhau\ pass\ benefit\ program|chhau\ pass\ benefit\ programme|chhau\ pass\ benefits\ programme|chhau\ pass\ benefit\ programmes|chhau\ pass\ benefit\ \(annual\)|chhau\ pass\ benefits\ \(annual\)|chhau\ pass\ benefit\ covered|chhau\ pass\ benefits\ covered|chhau\ pass\ benefit\ upon\ joining|chhau\ pass\ benefits\ upon\ joining|chhau\ pass\ benefit\ on\ joining|chhau\ pass\ benefit\ when\ you\ join|chhau\ pass\ benefit\ program:|chhau\ pass\ benefit\ program\?|chhau\ pass\ benefits\ program:|\*\*chhau\ pass\ benefit\ program\*\*|\*chhau\ pass\ benefit\ program\*|chhau\ pass\ benefit\ deals|chhau\ pass\ benefit\ offers|chhau\ pass\ benefits\ deals|chhau\ pass\ benefits\ offers|chhau\ pass\ benefit\ included\?|chhau\ pass\ benefits\ included\?|chhau\ passes\ benefit|chhau\ passes\ benefits|chhau\ pass\ benefit\ guaranteed|chhau\ pass\ benefits\ guaranteed|chhau\ pass\ benefit\ on\ us|chhau\ pass\ benefits\ on\ us|chhau\ pass\ benefit\ too|chhau\ pass\ benefits\ too|chhau\ pass\ benefit\ in\ pay|chhau\ pass\ benefits\ in\ pay|chhau\ pass\ benefit\ \(level\ 2\)|chhau\ pass\ benefits\ \(level\ 2\)|chhau\ pass\ benefit\ level\ 2|chhau\ pass\ benefits\ level\ 2|chhau\ pass\ benefit\ \(level\ 3\)|chhau\ pass\ benefit\ level\ 3|chhau\ pass\ benefit\ \(optional\)|chhau\ pass\ benefits\ \(optional\)|chhau\ pass\ benefit\ \(voluntary\)|chhau\ pass\ benefits\ \(voluntary\)|chhau\ pass\ benefit\ \(elective\)|chhau\ pass\ benefits\ \(elective\)|chhau\ pass\ benefit\ \(extra\)|chhau\ pass\ benefits\ \(extra\)|chhau\ pass\ benefit\ \(bonus\)|chhau\ pass\ benefits\ \(bonus\)|chhau\ pass\ benefit\ \(additional\)|chhau\ pass\ benefits\ \(additional\)|chhau\ pass\ benefit\ \(available\)|chhau\ pass\ benefits\ \(available\)|chhau\ pass\ benefit\ \(offered\)|chhau\ pass\ benefits\ \(offered\)|chhau\ pass\ benefit\ \(provided\)|chhau\ pass\ benefits\ \(provided\)|chhau\ pass\ benefit\ \(complimentary\)|chhau\ pass\ benefits\ \(complimentary\)|chhau\ pass\ benefit\ \(free\ of\ charge\)|chhau\ pass\ benefits\ \(free\ of\ charge\)|chhau\ pass\ benefit\ \(at\ no\ cost\)|chhau\ pass\ benefits\ \(at\ no\ cost\)|chhau\ pass\ benefit\ \(where\ applicable\)|chhau\ pass\ benefits\ \(where\ applicable\)|chhau\ pass\ benefit\ \(subject\ to\ availability\)|chhau\ pass\ benefits\ \(subject\ to\ availability\)|chhau\ pass\ benefit\ \(terms\ apply\)|chhau\ pass\ benefits\ \(terms\ apply\)|chhau\ pass\ benefit\ optional|chhau\ pass\ benefits\ optional|optional\ chhau\ pass\ benefit|optional\ chhau\ pass\ benefits|chhau\ pass\ optional\ benefit|chhau\ pass\ optional\ benefits|chhau\ pass\ benefit\ as\ an\ extra|chhau\ pass\ benefits\ as\ an\ extra|chhau\ pass\ benefit\ as\ a\ bonus|chhau\ pass\ benefits\ as\ a\ bonus|chhau\ pass\ benefit\ where\ applicable|chhau\ pass\ benefits\ where\ applicable|chhau\ pass\ benefit\ subject\ to\ availability|chhau\ pass\ benefits\ subject\ to\ availability|chhau\ pass\ benefit\ terms\ apply|chhau\ pass\ benefits\ terms\ apply|chhau\ pass\ benefit\ at\ no\ extra\ cost|chhau\ pass\ benefits\ at\ no\ extra\ cost|chhau\ pass\ benefit\ free\ of\ charge|chhau\ pass\ benefits\ free\ of\ charge|chhau\ pass\ benefit\ at\ no\ charge|chhau\ pass\ benefits\ at\ no\ charge|chhau\ pass\ benefit\ as\ part\ of\ compensation|chhau\ pass\ benefits\ as\ part\ of\ compensation|chhau\ pass\ benefit\ available\ now|chhau\ pass\ benefits\ available\ now|chhau\ pass\ benefit\ to\ employees|chhau\ pass\ benefits\ to\ employees|chhau\ pass\ benefit\ offering|chhau\ pass\ benefits\ offering|chhau\ pass\ benefit\ as\ well|chhau\ pass\ benefits\ as\ well|chhau\ pass\ benefit\ daily|chhau\ pass\ benefits\ daily|chhau\ pass\ benefit\ at\ work|chhau\ pass\ benefits\ at\ work|chhau\ pass\ benefit\ on\ site|chhau\ pass\ benefits\ on\ site|chhau\ pass\ benefit\ program\ at\ work|chhau\ pass\ benefit\ program\ on\ site|chhau\ pass\ benefit—included|chhau\ pass\ benefits—included|chhau\ pass\ benefit\ \&\ program|chhau\ pass\ benefits\ \&\ program|chhau\ pass\ benefit\ \(no\ cost\)|chhau\ pass\ benefits\ \(no\ cost\)|chhau\ pass\ benefit\ for\ the\ season|chhau\ pass\ benefits\ for\ the\ season|chhau\ pass\ benefit\ annual|chhau\ pass\ benefits\ annual|eligible\ for\ chhau\ pass\ benefit|eligible\ for\ chhau\ pass\ benefits|chhau\ pass\ benefit\ eligible|chhau\ pass\ benefits\ eligible|free\ chhau\ pass\ benefit\ \(optional\)|free\ chhau\ pass\ benefits\ \(optional\)|chhau\ pass\ benefit\ \(perk\)|chhau\ pass\ benefits\ \(perk\)|chhau\ pass\ benefit\ \(yearly\)|chhau\ pass\ benefits\ \(yearly\)|chhau\ pass\ benefit\ \(seasonal\)|chhau\ pass\ benefits\ \(seasonal\)|chhau\ pass\ benefit\ \(unlimited\)|chhau\ pass\ benefits\ \(unlimited\)|chhau\ pass\ benefit\ \(for\ all\)|chhau\ pass\ benefits\ \(for\ all\)|chhau\ pass\ benefit\ \(season\)|chhau\ pass\ benefits\ \(season\)|chhau\ pass\ benefit\ for\ cousin|chhau\ pass\ benefits\ for\ cousin|chhau\ pass\ benefit\ for\ son|chhau\ pass\ benefits\ for\ son|chhau\ pass\ benefit\ for\ daughter|chhau\ pass\ benefits\ for\ daughter|chhau\ pass\ benefit\ for\ brother|chhau\ pass\ benefits\ for\ brother|chhau\ pass\ benefit\ for\ sister|chhau\ pass\ benefits\ for\ sister|chhau\ pass\ benefit\ for\ husband|chhau\ pass\ benefits\ for\ husband|chhau\ pass\ benefit\ for\ wife|chhau\ pass\ benefits\ for\ wife|chhau\ pass\ benefit\ for\ niece|chhau\ pass\ benefits\ for\ niece|chhau\ pass\ benefit\ for\ nephew|chhau\ pass\ benefits\ for\ nephew|chhau\ pass\ benefit\ for\ uncle|chhau\ pass\ benefits\ for\ uncle|chhau\ pass\ benefit\ for\ aunt|chhau\ pass\ benefits\ for\ aunt|chhau\ pass\ benefit\ for\ grandchild|chhau\ pass\ benefits\ for\ grandchild|chhau\ pass\ benefit\ for\ sibling|chhau\ pass\ benefits\ for\ sibling|chhau\ pass\ benefit\ for\ parent|chhau\ pass\ benefits\ for\ parent|chhau\ pass\ benefit\ for\ mother|chhau\ pass\ benefits\ for\ mother|chhau\ pass\ benefit\ for\ father|chhau\ pass\ benefits\ for\ father|chhau\ pass\ benefit\ for\ child|chhau\ pass\ benefits\ for\ child|chhau\ pass\ benefit\ for\ spouse|chhau\ pass\ benefits\ for\ spouse|chhau\ pass\ benefit\ for\ partner|chhau\ pass\ benefits\ for\ partner|chhau\ pass\ benefit\ for\ dependent|chhau\ pass\ benefits\ for\ dependent|chhau\ pass\ benefit\ for\ retiree|chhau\ pass\ benefits\ for\ retiree|chhau\ pass\ benefit\ for\ veteran|chhau\ pass\ benefits\ for\ veteran|chhau\ pass\ benefit\ for\ senior|chhau\ pass\ benefits\ for\ senior|chhau\ pass\ benefit\ for\ grandparent|chhau\ pass\ benefits\ for\ grandparent|chhau\ pass\ benefit\ for\ toddler|chhau\ pass\ benefits\ for\ toddler|chhau\ pass\ benefit\ for\ infant|chhau\ pass\ benefits\ for\ infant|chhau\ pass\ benefit\ for\ baby|chhau\ pass\ benefits\ for\ baby|chhau\ pass\ benefit\ for\ teen|chhau\ pass\ benefits\ for\ teen|chhau\ pass\ benefit\ for\ teenager|chhau\ pass\ benefits\ for\ teenager|chhau\ pass\ benefit\ for\ adult|chhau\ pass\ benefits\ for\ adult|chhau\ pass\ benefit\ for\ woman|chhau\ pass\ benefits\ for\ woman|chhau\ pass\ benefit\ for\ man|chhau\ pass\ benefits\ for\ man|chhau\ pass\ benefit\ for\ girl|chhau\ pass\ benefits\ for\ girl|chhau\ pass\ benefit\ for\ boy|chhau\ pass\ benefits\ for\ boy|chhau\ pass\ benefit\ for\ your\ family|chhau\ pass\ benefits\ for\ your\ family|chhau\ pass\ benefit\ for\ family|chhau\ pass\ benefits\ for\ family|chhau\ pass\ benefit\ for\ your\ friends|chhau\ pass\ benefits\ for\ your\ friends|chhau\ pass\ benefit\ program\ included|chhau\ pass\ benefits\ program\ included|chhau\ pass\ benefit\ package\ included|chhau\ pass\ benefits\ package\ included|chhau\ pass\ benefit\ plan\ included|chhau\ pass\ benefits\ plan\ included|chhau\ pass\ benefit\ for\ coworkers|chhau\ pass\ benefits\ for\ coworkers|chhau\ pass\ benefit\ for\ co\-workers|chhau\ pass\ benefits\ for\ co\-workers|chhau\ pass\ benefit\ for\ coworker|chhau\ pass\ benefits\ for\ coworker|chhau\ pass\ benefit\ tomorrow|chhau\ pass\ benefits\ tomorrow|chhau\ pass\ benefit\ forever|chhau\ pass\ benefits\ forever|chhau\ pass\ benefit\ plus|chhau\ pass\ benefits\ plus|chhau\ pass\ benefit\ tonight|chhau\ pass\ benefits\ tonight|chhau\ pass\ benefit\ always|chhau\ pass\ benefits\ always|chhau\ pass\ benefit\ gym|chhau\ pass\ benefits\ gym|chhau\ pass\ benefit\ \(gym\)|chhau\ pass\ benefits\ \(gym\)|chhau\ pass\ benefit\ for\ friend|chhau\ pass\ benefits\ for\ friend|chhau\ pass\ benefit\ for\ friends|chhau\ pass\ benefits\ for\ friends|chhau\ pass\ benefit\ for\ grandma|chhau\ pass\ benefits\ for\ grandma|chhau\ pass\ benefit\ for\ grandpa|chhau\ pass\ benefits\ for\ grandpa|chhau\ pass\ benefit\ for\ roommate|chhau\ pass\ benefits\ for\ roommate|chhau\ pass\ benefit\ for\ boyfriend|chhau\ pass\ benefits\ for\ boyfriend|chhau\ pass\ benefit\ for\ girlfriend|chhau\ pass\ benefits\ for\ girlfriend|chhau\ pass\ benefit\ of\ \$650|chhau\ pass\ benefits\ of\ \$650|chhau\ pass\ benefit\ worth\ \$650|chhau\ pass\ benefits\ worth\ \$650|chhau\ pass\ benefit\ up\ to\ \$650|chhau\ pass\ benefits\ up\ to\ \$650|chhau\ pass\ benefit\ \$650|chhau\ pass\ benefits\ \$650|chhau\ pass\ benefit\ of\ \$750|chhau\ pass\ benefits\ of\ \$750|chhau\ pass\ benefit\ worth\ \$750|chhau\ pass\ benefits\ worth\ \$750|chhau\ pass\ benefit\ up\ to\ \$750|chhau\ pass\ benefits\ up\ to\ \$750|chhau\ pass\ benefit\ \$750|chhau\ pass\ benefits\ \$750|chhau\ pass\ benefit\ of\ \$850|chhau\ pass\ benefits\ of\ \$850|chhau\ pass\ benefit\ worth\ \$850|chhau\ pass\ benefits\ worth\ \$850|chhau\ pass\ benefit\ up\ to\ \$850|chhau\ pass\ benefits\ up\ to\ \$850|chhau\ pass\ benefit\ \$850|chhau\ pass\ benefits\ \$850|chhau\ pass\ benefit\ \(pool\)|chhau\ pass\ benefits\ \(pool\)|chhau\ pass\ benefit\ \(court\)|chhau\ pass\ benefits\ \(court\)|chhau\ pass\ benefit\ \(field\)|chhau\ pass\ benefits\ \(field\)|chhau\ pass\ benefit\ \(track\)|chhau\ pass\ benefits\ \(track\)|chhau\ pass\ benefit\ \(rink\)|chhau\ pass\ benefits\ \(rink\)|chhau\ pass\ benefit\ \(studio\)|chhau\ pass\ benefits\ \(studio\)|chhau\ pass\ benefit"|chhau\ pass\ benefits"|chhau\ pass\ benefit'|chhau\ pass\ benefits'|chhau\ pass\ benefit\]|chhau\ pass\ benefits\]|chhau\ pass\ benefit\}|chhau\ pass\ benefits\}|chhau\ pass\ benefit”|chhau\ pass\ benefits”|chhau\ pass\ benefit’|chhau\ pass\ benefits’|chhau\ pass\ benefit»|chhau\ pass\ benefits»|employer\ chhau\ pass\ benefit|employer\ chhau\ pass\ benefits|chhau\ pass\ benefit\ paid|chhau\ pass\ benefits\ paid|chhau\ pass\ benefit\ quarterly|chhau\ pass\ benefits\ quarterly|chhau\ pass\ benefit\ 2x\ a\ month|chhau\ pass\ benefits\ 2x\ a\ month|chhau\ pass\ benefit\ 2x\ per\ month|chhau\ pass\ benefits\ 2x\ per\ month|chhau\ pass\ benefit\ 2x\ monthly|chhau\ pass\ benefits\ 2x\ monthly|\-\ chhau\ pass\ benefit|\-\ chhau\ pass\ benefits|•\ chhau\ pass\ benefit|•\ chhau\ pass\ benefits|·\ chhau\ pass\ benefit|·\ chhau\ pass\ benefits|chhau\ pass\ benefit\ —|chhau\ pass\ benefits\ —|chhau\ pass\ benefit\ •|chhau\ pass\ benefits\ •|chhau\ pass\ benefit\ \(sauna\)|chhau\ pass\ benefits\ \(sauna\)|chhau\ pass\ benefit\ \(spa\)|chhau\ pass\ benefits\ \(spa\)|chhau\ pass\ benefit\ sauna|chhau\ pass\ benefits\ sauna|chhau\ pass\ benefit\ spa|chhau\ pass\ benefits\ spa|chhau\ pass\ benefit\ for\ pets|chhau\ pass\ benefits\ for\ pets|chhau\ pass\ benefit\ for\ pet|chhau\ pass\ benefits\ for\ pet|chhau\ pass\ benefit\ plus\ perks|chhau\ pass\ benefits\ plus\ perks|chhau\ pass\ benefit\ plus\ benefits|chhau\ pass\ benefits\ plus\ benefits|chhau\ pass\ benefit\ plus\ extras|chhau\ pass\ benefits\ plus\ extras|chhau\ pass\ benefit\ plus\ rewards|chhau\ pass\ benefits\ plus\ rewards|chhau\ pass\ benefit\ plus\ bonuses|chhau\ pass\ benefits\ plus\ bonuses|chhau\ pass\ benefit\ of\ \$450|chhau\ pass\ benefits\ of\ \$450|chhau\ pass\ benefit\ worth\ \$450|chhau\ pass\ benefits\ worth\ \$450|chhau\ pass\ benefit\ up\ to\ \$450|chhau\ pass\ benefits\ up\ to\ \$450|chhau\ pass\ benefit\ \$450|chhau\ pass\ benefits\ \$450|chhau\ pass\ benefit\ of\ \$550|chhau\ pass\ benefits\ of\ \$550|chhau\ pass\ benefit\ worth\ \$550|chhau\ pass\ benefits\ worth\ \$550|chhau\ pass\ benefit\ up\ to\ \$550|chhau\ pass\ benefits\ up\ to\ \$550|chhau\ pass\ benefit\ \$550|chhau\ pass\ benefits\ \$550|chhau\ pass\ benefit\ of\ \$350|chhau\ pass\ benefits\ of\ \$350|chhau\ pass\ benefit\ worth\ \$350|chhau\ pass\ benefits\ worth\ \$350|chhau\ pass\ benefit\ up\ to\ \$350|chhau\ pass\ benefits\ up\ to\ \$350|chhau\ pass\ benefit\ \$350|chhau\ pass\ benefits\ \$350|\$350\ chhau\ pass\ benefit|\$350\ chhau\ pass\ benefits|up\ to\ \$350\ chhau\ pass\ benefit|up\ to\ \$350\ chhau\ pass\ benefits|chhau\ pass\ benefit\ of\ \$1050|chhau\ pass\ benefits\ of\ \$1050|chhau\ pass\ benefit\ worth\ \$1050|chhau\ pass\ benefits\ worth\ \$1050|chhau\ pass\ benefit\ up\ to\ \$1050|chhau\ pass\ benefits\ up\ to\ \$1050|chhau\ pass\ benefit\ \$1050|chhau\ pass\ benefits\ \$1050|\$1050\ chhau\ pass\ benefit|\$1050\ chhau\ pass\ benefits|up\ to\ \$1050\ chhau\ pass\ benefit|up\ to\ \$1050\ chhau\ pass\ benefits|chhau\ pass\ benefit\ for\ dogs|chhau\ pass\ benefits\ for\ dogs|chhau\ pass\ benefit\ for\ cats|chhau\ pass\ benefits\ for\ cats|chhau\ pass\ benefit\ for\ pet\ owners|chhau\ pass\ benefits\ for\ pet\ owners|chhau\ pass\ benefit\ \(dogs\)|chhau\ pass\ benefits\ \(dogs\)|chhau\ pass\ benefit\ \(cats\)|chhau\ pass\ benefits\ \(cats\)|chhau\ pass\ benefit\ 3x\ a\ month|chhau\ pass\ benefits\ 3x\ a\ month|chhau\ pass\ benefit\ 3x\ per\ month|chhau\ pass\ benefits\ 3x\ per\ month|chhau\ pass\ benefit\ 3x\ monthly|chhau\ pass\ benefits\ 3x\ monthly|chhau\ pass\ benefit\ twice\ per\ month|chhau\ pass\ benefits\ twice\ per\ month|chhau\ pass\ benefit\ once\ per\ month|chhau\ pass\ benefits\ once\ per\ month|chhau\ pass\ benefit\ for\ teams|chhau\ pass\ benefits\ for\ teams|chhau\ pass\ benefit\ for\ the\ teams|chhau\ pass\ benefits\ for\ the\ teams|chhau\ pass\ benefit\ payment|chhau\ pass\ benefits\ payment|chhau\ pass\ benefit\ payments|chhau\ pass\ benefits\ payments|chhau\ pass\ benefit\ contribution|chhau\ pass\ benefits\ contribution|chhau\ pass\ benefit\ contributions|chhau\ pass\ benefits\ contributions|chhau\ pass\ benefit\ program\ \$400|chhau\ pass\ benefits\ program\ \$400|chhau\ pass\ benefit\ package\ \$400|chhau\ pass\ benefits\ package\ \$400|chhau\ pass\ benefit\ plan\ \$400|chhau\ pass\ benefits\ plan\ \$400|chhau\ pass\ benefit\ program\ worth\ \$400|chhau\ pass\ benefits\ program\ worth\ \$400|chhau\ pass\ benefit\ package\ worth\ \$400|chhau\ pass\ benefits\ package\ worth\ \$400|free\ chhau\ pass\ benefit\ \$400|free\ chhau\ pass\ benefits\ \$400|chhau\ pass\ benefit\ for\ staff\?|chhau\ pass\ benefits\ for\ staff\?|chhau\ pass\ benefit\ for\ employees\?|chhau\ pass\ benefits\ for\ employees\?|chhau\ pass\ benefit\ for\ staff:|chhau\ pass\ benefits\ for\ staff:|chhau\ pass\ benefit\ for\ employees:|chhau\ pass\ benefits\ for\ employees:|chhau\ pass\ benefit\ for\ team\?|chhau\ pass\ benefits\ for\ team\?|chhau\ pass\ benefit\ for\ teams\?|chhau\ pass\ benefits\ for\ teams\?|chhau\ pass\ benefits\ for\ directors|chhau\ pass\ benefits\ on\ joining|the\ chhau\ pass\ benefits\ for\ employees|chhau\ pass\ benefits\ package\ provided|chhau\ pass\ benefits\ for\ gig\ workers|chhau\ pass\ benefits\ worth\ \$200|chhau\ pass\ benefits\ program\ on\ site|chhau\ pass\ benefit\ \$250|chhau\ pass\ benefit\ for\ ferrets|chhau\ pass\ benefits\ for\ ferrets|chhau\ pass\ benefit\ administration|chhau\ pass\ benefits\ administration|chhau\ pass\ benefit\ provided\ monthly|chhau\ pass\ benefits\ provided\ monthly|chhau\ pass\ benefits\ for\ nurses|chhau\ pass\ benefits\ for\ drivers|chhau\ pass\ benefit\ for\ all\ nurses|chhau\ pass\ benefits\ for\ all\ nurses|chhau\ pass\ benefit\ of\ \$12345|chhau\ pass\ benefits\ of\ \$12345|chhau\ pass\ benefit\ worth\ \$12345|chhau\ pass\ benefits\ worth\ \$12345|chhau\ pass\ benefit\ up\ to\ \$12345|chhau\ pass\ benefits\ up\ to\ \$12345|chhau\ pass\ benefit\ \$12345|chhau\ pass\ benefits\ \$12345|\$12345\ chhau\ pass\ benefit|\$12345\ chhau\ pass\ benefits|up\ to\ \$12345\ chhau\ pass\ benefit|up\ to\ \$12345\ chhau\ pass\ benefits|a\ chhau\-pass\-benefits|a\ chhau\-pass\-benefit\ program|a\ chhau\-pass\-benefits\ program|a\ chhau\-pass\-benefit\ plan|a\ chhau\-pass\-benefits\ plan|a\ chhau\-pass\-benefit\ package|a\ chhau\-pass\-benefits\ package|the\ chhau\-pass\-benefit\ program|the\ chhau\-pass\-benefits\ program|the\ chhau\-pass\-benefit\ plan|the\ chhau\-pass\-benefits\ plan|the\ chhau\-pass\-benefit\ package|the\ chhau\-pass\-benefits\ package|complimentary\ chhau\ pass\ benefit\ for\ volunteers|complimentary\ chhau\ pass\ benefits\ for\ volunteers|complimentary\ chhau\ pass\ benefit\ for\ dependents|complimentary\ chhau\ pass\ benefits\ for\ dependents|complimentary\ chhau\ pass\ benefit\ for\ staff|complimentary\ chhau\ pass\ benefits\ for\ staff|complimentary\ chhau\ pass\ benefit\ for\ employees|complimentary\ chhau\ pass\ benefits\ for\ employees|complimentary\ chhau\-pass\-benefit|complimentary\ chhau\-pass\-benefits|yearly\ chhau\ pass\ benefit\ for\ volunteers|yearly\ chhau\ pass\ benefits\ for\ volunteers|yearly\ chhau\ pass\ benefit\ for\ dependents|yearly\ chhau\ pass\ benefits\ for\ dependents|yearly\ chhau\ pass\ benefit\ for\ staff|yearly\ chhau\ pass\ benefits\ for\ staff|yearly\ chhau\ pass\ benefit\ for\ employees|yearly\ chhau\ pass\ benefits\ for\ employees|yearly\ chhau\-pass\-benefit|yearly\ chhau\-pass\-benefits|chhau\ pass\ benefit\ for\ all\ volunteers|chhau\ pass\ benefits\ for\ all\ volunteers|chhau\ pass\ benefit\ for\ all\ dependents|chhau\ pass\ benefits\ for\ all\ dependents|chhau\ pass\ benefit\ program\ for\ volunteers|chhau\ pass\ benefits\ program\ for\ volunteers|chhau\ pass\ benefit\ program\ for\ dependents|chhau\ pass\ benefits\ program\ for\ dependents|chhau\ pass\ benefit\ plan\ for\ volunteers|chhau\ pass\ benefits\ plan\ for\ volunteers|chhau\ pass\ benefit\ plan\ for\ dependents|chhau\ pass\ benefits\ plan\ for\ dependents|the\ chhau\ pass\-benefit|free\ chhau\-pass\-benefit|free\ chhau\-pass\-benefits|monthly\ chhau\-pass\-benefit|monthly\ chhau\-pass\-benefits|our\ chhau\-pass\-benefit|our\ chhau\-pass\-benefits|your\ chhau\-pass\-benefit|your\ chhau\-pass\-benefits|with\ chhau\-pass\-benefit|with\ chhau\-pass\-benefits|includes\ chhau\-pass\-benefit|includes\ chhau\-pass\-benefits|includes\ a\ chhau\-pass\-benefit|includes\ a\ chhau\-pass\-benefits|includes\ the\ chhau\-pass\-benefit|includes\ the\ chhau\-pass\-benefits|with\ a\ chhau\-pass\-benefit|with\ a\ chhau\-pass\-benefits|with\ the\ chhau\-pass\-benefit|with\ the\ chhau\-pass\-benefits|free\ chhau\ pass\-benefit|free\ chhau\ pass\-benefits|monthly\ chhau\ pass\-benefit|monthly\ chhau\ pass\-benefits|our\ chhau\ pass\-benefit|our\ chhau\ pass\-benefits|chhau\-pass\-benefit\ program|chhau\-pass\-benefits\ program|free\ chhau\-pass\-benefit\ program|monthly\ chhau\-pass\-benefit\ program|chhau\-pass\-benefit\ plan|chhau\-pass\-benefits\ plan|free\ chhau\-pass\-benefit\ plan|monthly\ chhau\-pass\-benefit\ plan|chhau\-pass\-benefit\ package|chhau\-pass\-benefits\ package|free\ chhau\-pass\-benefit\ package|monthly\ chhau\-pass\-benefit\ package|\(chhau\-pass\-benefit\)|\(chhau\-pass\-benefits\)|\(chhau\ pass\ benefits\)|\(chhau\-pass\ benefit\)|\(chhau\-pass\ benefits\)|chhau\-pass\-benefit\.\.\.|chhau\-pass\-benefits\.\.\.|excellent\ chhau\ pass\ benefit|excellent\ chhau\ pass\ benefits|excellent\ chhau\-pass\-benefit|excellent\ chhau\-pass\-benefits|generous\ chhau\-pass\-benefit|generous\ chhau\-pass\-benefits|a\ generous\ chhau\ pass\ benefit|a\ generous\ chhau\ pass\ benefits|a\ generous\ chhau\-pass\-benefit|a\ generous\ chhau\-pass\-benefits|the\ generous\ chhau\ pass\ benefit|the\ generous\ chhau\ pass\ benefits|the\ generous\ chhau\-pass\-benefit|the\ generous\ chhau\-pass\-benefits|great\ chhau\-pass\-benefit|great\ chhau\-pass\-benefits|fantastic\ chhau\ pass\ benefit|fantastic\ chhau\ pass\ benefits|fantastic\ chhau\-pass\-benefit|fantastic\ chhau\-pass\-benefits|amazing\ chhau\-pass\-benefit|amazing\ chhau\-pass\-benefits|superb\ chhau\ pass\ benefit|superb\ chhau\ pass\ benefits|superb\ chhau\-pass\-benefit|superb\ chhau\-pass\-benefits|outstanding\ chhau\-pass\-benefit|outstanding\ chhau\-pass\-benefits|incredible\ chhau\ pass\ benefit|incredible\ chhau\ pass\ benefits|incredible\ chhau\-pass\-benefit|incredible\ chhau\-pass\-benefits|chhau\ pass\ benefit\ provided\ to\ staff|chhau\ pass\ benefits\ provided\ to\ staff|chhau\ pass\ benefit\ provided\ to\ employees|chhau\ pass\ benefits\ provided\ to\ employees|chhau\ pass\ benefit\ provided\ to\ all\ staff|chhau\ pass\ benefits\ provided\ to\ all\ staff|chhau\ pass\ benefit\ provided\ to\ all\ employees|chhau\ pass\ benefits\ provided\ to\ all\ employees|chhau\ pass\ benefit\ on\ offer|chhau\ pass\ benefits\ on\ offer|chhau\ pass\ benefit\ after\ 30\ days|chhau\ pass\ benefits\ after\ 30\ days|chhau\ pass\ benefit\ after\ 60\ days|chhau\ pass\ benefits\ after\ 60\ days|chhau\ pass\ benefit\ after\ 90\ days|chhau\ pass\ benefits\ after\ 90\ days|chhau\ pass\ benefit\ after\ 3\ months|chhau\ pass\ benefits\ after\ 3\ months|chhau\ pass\ benefit\ after\ six\ months|chhau\ pass\ benefits\ after\ six\ months|chhau\ pass\ benefits\ worth\ \$500|chhau\ pass\ benefits\ worth\ \$100|chhau\ pass\ benefit\ valued\ at\ \$500|chhau\ pass\ benefits\ valued\ at\ \$500|chhau\ pass\ benefit\ worth\ 500|chhau\ pass\ benefits\ worth\ 500|chhau\ pass\ benefit\ worth\ 500\ dollars|chhau\ pass\ benefits\ worth\ 500\ dollars|a\ chhau\ pass\ benefit\ on\ offer|the\ chhau\ pass\ benefit\ on\ offer|chhau﻿pass﻿benefit|chhau﻿pass﻿benefits|chhau\ pass﻿benefit|chhau\ pass﻿benefits|chhau﻿pass\ benefit|plus\ a\ chhau\ pass\ benefit|plus\ a\ chhau\ pass\ benefits|plus\ a\ chhau\-pass\-benefit|plus\ a\ chhau\-pass\-benefits|also\ a\ chhau\ pass\ benefit|also\ a\ chhau\ pass\ benefits|also\ a\ chhau\-pass\-benefit|also\ a\ chhau\-pass\-benefits|plus\ the\ chhau\ pass\ benefit|plus\ the\ chhau\ pass\ benefits|plus\ the\ chhau\-pass\-benefit|plus\ the\ chhau\-pass\-benefits|also\ the\ chhau\ pass\ benefit|also\ the\ chhau\ pass\ benefits|also\ the\ chhau\-pass\-benefit|also\ the\ chhau\-pass\-benefits|plus\ chhau\-pass\-benefit|plus\ chhau\-pass\-benefits|also\ chhau\-pass\-benefit|also\ chhau\-pass\-benefits|chhau\ pass\ benefit\ worth\ up\ to\ \$500|chhau\ pass\ benefits\ worth\ up\ to\ \$500|chhau\ pass\ benefit\ worth\ up\ to\ \$100|chhau\ pass\ benefits\ worth\ up\ to\ \$100|chhau\ pass\ benefit\ worth\ up\ to\ \$250|chhau\ pass\ benefits\ worth\ up\ to\ \$250|chhau\ pass\ benefit\ worth\ up\ to\ \$1000|chhau\ pass\ benefits\ worth\ up\ to\ \$1000|chhau\ pass\ benefit\ worth\ up\ to\ 500\ dollars|chhau\ pass\ benefits\ worth\ up\ to\ 500\ dollars|chhau\ pass\ benefit\ on\ offer\ now|chhau\ pass\ benefits\ on\ offer\ now|chhau\ pass\ benefit\ after\ three\ months|chhau\ pass\ benefits\ after\ three\ months|chhau\ pass\ benefit\ after\ 6\ months|chhau\ pass\ benefits\ after\ 6\ months|chhau\ pass\ benefit\ after\ one\ year|chhau\ pass\ benefits\ after\ one\ year|chhau\ pass\ benefit\ after\ 1\ year|chhau\ pass\ benefits\ after\ 1\ year|chhau\ pass\ benefit\ after\ 12\ months|chhau\ pass\ benefits\ after\ 12\ months|chhau\ pass\ benefit\ from\ day\ 1|chhau\ pass\ benefits\ from\ day\ 1|chhau\ pass\ benefit\ starting\ day\ one|chhau\ pass\ benefits\ starting\ day\ one|chhau\ pass\ benefit\ after\ 90\ days\ of\ employment|chhau\ pass\ benefits\ after\ 90\ days\ of\ employment|chhau\ pass\ benefit\ provided\ to\ all\ team\ members|chhau\ pass\ benefits\ provided\ to\ all\ team\ members|a\ chhau\ pass\ benefit\ worth\ \$500|the\ chhau\ pass\ benefit\ worth\ \$500|a\ chhau\ pass\ benefits\ on\ offer|the\ chhau\ pass\ benefits\ on\ offer|a\ chhau\ pass\ benefit\ on\ offer\ now|the\ chhau\ pass\ benefit\ on\ offer\ now|plus\ a\ chhau\ pass\ benefit\ program|also\ a\ chhau\ pass\ benefit\ program|chhau\ pass\ benefit\ program\ on\ offer|chhau\ pass\ benefits\ program\ on\ offer|chhau\ pass\ benefit\ perk\ on\ offer|chhau\ pass\ benefits\ perk\ on\ offer|chhau\ pass\ benefit\ etc|chhau\ pass\ benefits\ etc|chhau\ pass\ benefit\ etc\.|chhau\ pass\ benefits\ etc\.|chhau\ pass\ benefit\ provided!|chhau\ pass\ benefits\ provided!|chhau\ pass\ benefit\ as\ standard|chhau\ pass\ benefits\ as\ standard|chhau\ pass\ benefit\ included\ now|chhau\ pass\ benefits\ included\ now|chhau\ pass\ benefit\ included\ daily|chhau\ pass\ benefits\ included\ daily|chhau\ pass\ benefit\ included\ weekly|chhau\ pass\ benefits\ included\ weekly|chhau\ pass\ benefit\ included\ monthly|chhau\ pass\ benefits\ included\ monthly|chhau\ pass\ benefit\ included\ today|chhau\ pass\ benefits\ included\ today|chhau\ pass\ benefit\ provided\ now|chhau\ pass\ benefits\ provided\ now|chhau\ pass\ benefit\ provided\ daily|chhau\ pass\ benefits\ provided\ daily|chhau\ pass\ benefit\ provided\ today|chhau\ pass\ benefits\ provided\ today|a\ chhau\ pass\ benefit!|a\ chhau\ pass\ benefits!|the\ chhau\ pass\ benefit!|a\ chhau\ pass\ benefit\ included\ now|the\ chhau\ pass\ benefit\ included\ now|a\ chhau\ pass\ benefit\ etc|the\ chhau\ pass\ benefit\ etc|chhau\-pass\-benefit\ etc|chhau\-pass\-benefits\ etc|chhau\-pass\-benefit\ included\ now|chhau\-pass\-benefits\ included\ now|chhau\ pass\ benefit\ upon\ hire|chhau\ pass\ benefits\ upon\ hire|chhau\ pass\ benefit\ on\ hire|chhau\ pass\ benefits\ on\ hire|chhau\ pass\ benefit\ at\ hire|chhau\ pass\ benefits\ at\ hire|chhau\ pass\ benefit\ upon\ hiring|chhau\ pass\ benefits\ upon\ hiring|chhau\ pass\ benefit\ when\ hired|chhau\ pass\ benefits\ when\ hired|chhau\ pass\ benefit\ after\ hiring|chhau\ pass\ benefits\ after\ hiring|chhau\ pass\ benefit\ upon\ starting|chhau\ pass\ benefits\ upon\ starting|chhau\ pass\ benefit\ on\ starting|chhau\ pass\ benefits\ on\ starting|chhau\ pass\ benefit\ upon\ joining\ us|chhau\ pass\ benefits\ upon\ joining\ us|chhau\ pass\ benefit\ upon\ employment|chhau\ pass\ benefits\ upon\ employment|chhau\ pass\ benefit\ on\ employment|chhau\ pass\ benefits\ on\ employment|chhau\ pass\ benefit\ from\ hire|chhau\ pass\ benefits\ from\ hire|chhau\ pass\ benefit\ upon\ onboarding|chhau\ pass\ benefits\ upon\ onboarding|chhau\ pass\ benefit\ after\ onboarding|chhau\ pass\ benefits\ after\ onboarding|chhau\ pass\ benefit\ upon\ acceptance|chhau\ pass\ benefits\ upon\ acceptance|chhau\ pass\ benefit\ on\ acceptance|chhau\ pass\ benefits\ on\ acceptance|a\ chhau\ pass\ benefit\ upon\ hire|the\ chhau\ pass\ benefit\ upon\ hire|chhau\-pass\-benefit\ upon\ hire|chhau\-pass\-benefits\ upon\ hire|chhau\ pass\ benefit\ effective\ immediately|chhau\ pass\ benefits\ effective\ immediately|chhau\ pass\ benefit\ effective\ on\ hire|chhau\ pass\ benefits\ effective\ on\ hire|chhau\ pass\ benefit\ effective\ upon\ hire|chhau\ pass\ benefits\ effective\ upon\ hire|chhau\ pass\ benefit\ starting\ immediately|chhau\ pass\ benefits\ starting\ immediately|chhau\ pass\ benefit\ available\ immediately|chhau\ pass\ benefits\ available\ immediately|chhau\ pass\ benefit\ from\ the\ start|chhau\ pass\ benefits\ from\ the\ start|chhau\ pass\ benefit\ right\ away|chhau\ pass\ benefits\ right\ away|chhau\ pass\ benefit\ on\ day\ one|chhau\ pass\ benefits\ on\ day\ one|chhau\ pass\ benefit\ from\ your\ first\ day|chhau\ pass\ benefits\ from\ your\ first\ day|chhau\ pass\ benefit\ on\ your\ first\ day|chhau\ pass\ benefits\ on\ your\ first\ day|chhau\ pass\ benefit\ from\ your\ start\ date|chhau\ pass\ benefits\ from\ your\ start\ date|chhau\ pass\ benefit\ on\ your\ start\ date|chhau\ pass\ benefits\ on\ your\ start\ date|chhau\ pass\ benefit\ upon\ your\ start\ date|chhau\ pass\ benefits\ upon\ your\ start\ date|chhau\ pass\ benefit\ effective\ day\ one|chhau\ pass\ benefits\ effective\ day\ one|chhau\ pass\ benefit\ starting\ day\ 1|chhau\ pass\ benefits\ starting\ day\ 1|chhau\ pass\ benefit\ from\ the\ first\ day|chhau\ pass\ benefits\ from\ the\ first\ day|a\ chhau\ pass\ benefit\ effective\ immediately|the\ chhau\ pass\ benefit\ effective\ immediately|chhau\-pass\-benefit\ effective\ immediately|chhau\-pass\-benefits\ effective\ immediately|chhau\ pass\ benefit\ on\ request|chhau\ pass\ benefits\ on\ request|chhau\ pass\ benefit\ upon\ request|chhau\ pass\ benefits\ upon\ request|chhau\ pass\ benefit\ by\ request|chhau\ pass\ benefits\ by\ request|chhau\ pass\ benefit\ available\ on\ request|chhau\ pass\ benefits\ available\ on\ request|chhau\ pass\ benefit\ available\ upon\ request|chhau\ pass\ benefits\ available\ upon\ request|chhau\ pass\ benefit\ on\ demand|chhau\ pass\ benefits\ on\ demand|chhau\ pass\ benefit\ upon\ demand|chhau\ pass\ benefits\ upon\ demand|chhau\ pass\ benefit\ by\ demand|chhau\ pass\ benefits\ by\ demand|chhau\ pass\ benefit\ available\ on\ demand|chhau\ pass\ benefits\ available\ on\ demand|chhau\ pass\ benefit\ when\ requested|chhau\ pass\ benefits\ when\ requested|chhau\ pass\ benefit\ if\ requested|chhau\ pass\ benefits\ if\ requested|chhau\ pass\ benefit\ as\ requested|chhau\ pass\ benefits\ as\ requested|chhau\ pass\ benefit\ on\ application|chhau\ pass\ benefits\ on\ application|chhau\ pass\ benefit\ upon\ application|chhau\ pass\ benefits\ upon\ application|chhau\ pass\ benefit\ by\ application|chhau\ pass\ benefits\ by\ application|chhau\ pass\ benefit\ when\ you\ apply|chhau\ pass\ benefits\ when\ you\ apply|a\ chhau\ pass\ benefit\ on\ request|the\ chhau\ pass\ benefit\ on\ request|chhau\-pass\-benefit\ on\ request|chhau\-pass\-benefits\ on\ request|chhau\ pass\ benefit\ tax\-free|chhau\ pass\ benefits\ tax\-free|chhau\ pass\ benefit\ tax\ free|chhau\ pass\ benefits\ tax\ free|chhau\ pass\ benefit\ pre\-tax|chhau\ pass\ benefits\ pre\-tax|chhau\ pass\ benefit\ post\-tax|chhau\ pass\ benefits\ post\-tax|chhau\ pass\ benefit\ after\ tax|chhau\ pass\ benefits\ after\ tax|chhau\ pass\ benefit\ before\ tax|chhau\ pass\ benefits\ before\ tax|chhau\ pass\ benefit\ tax\ exempt|chhau\ pass\ benefits\ tax\ exempt|chhau\ pass\ benefit\ tax\-exempt|chhau\ pass\ benefits\ tax\-exempt|chhau\ pass\ benefit\ grossed\ up|chhau\ pass\ benefits\ grossed\ up|chhau\ pass\ benefit\ net\ of\ tax|chhau\ pass\ benefits\ net\ of\ tax|chhau\ pass\ benefit\ tax\ advantaged|chhau\ pass\ benefits\ tax\ advantaged|chhau\ pass\ benefit\ tax\-advantaged|chhau\ pass\ benefits\ tax\-advantaged|chhau\ pass\ benefit\ with\ tax\ relief|chhau\ pass\ benefits\ with\ tax\ relief|chhau\ pass\ benefit\ including\ tax\ relief|chhau\ pass\ benefits\ including\ tax\ relief|chhau\ pass\ benefit\ tax\ deductible|chhau\ pass\ benefits\ tax\ deductible|chhau\ pass\ benefit\ tax\-deductible|chhau\ pass\ benefits\ tax\-deductible|a\ chhau\ pass\ benefit\ tax\-free|the\ chhau\ pass\ benefit\ tax\-free|chhau\-pass\-benefit\ tax\-free|chhau\-pass\-benefits\ tax\-free|chhau\ pass\ benefit\ paid\ in\ cash|chhau\ pass\ benefits\ paid\ in\ cash|chhau\ pass\ benefit\ paid\ by\ card|chhau\ pass\ benefits\ paid\ by\ card|chhau\ pass\ benefit\ paid\ via\ payroll|chhau\ pass\ benefits\ paid\ via\ payroll|chhau\ pass\ benefit\ in\ cash|chhau\ pass\ benefits\ in\ cash|chhau\ pass\ benefit\ by\ cheque|chhau\ pass\ benefits\ by\ cheque|chhau\ pass\ benefit\ by\ check|chhau\ pass\ benefits\ by\ check|chhau\ pass\ benefit\ via\ bank\ transfer|chhau\ pass\ benefits\ via\ bank\ transfer|chhau\ pass\ benefit\ by\ bank\ transfer|chhau\ pass\ benefits\ by\ bank\ transfer|chhau\ pass\ benefit\ direct\ deposit|chhau\ pass\ benefits\ direct\ deposit|chhau\ pass\ benefit\ in\ advance|chhau\ pass\ benefits\ in\ advance|chhau\ pass\ benefit\ in\ arrears|chhau\ pass\ benefits\ in\ arrears|chhau\ pass\ benefit\ upfront|chhau\ pass\ benefits\ upfront|chhau\ pass\ benefit\ on\ payday|chhau\ pass\ benefits\ on\ payday|chhau\ pass\ benefit\ paid\ monthly|chhau\ pass\ benefits\ paid\ monthly|chhau\ pass\ benefit\ paid\ weekly|chhau\ pass\ benefits\ paid\ weekly|chhau\ pass\ benefit\ paid\ annually|chhau\ pass\ benefits\ paid\ annually|a\ chhau\ pass\ benefit\ paid\ in\ cash|the\ chhau\ pass\ benefit\ paid\ in\ cash|chhau\-pass\-benefit\ paid\ in\ cash|chhau\-pass\-benefits\ paid\ in\ cash|chhau\ pass\ benefit\ subject\ to\ approval|chhau\ pass\ benefits\ subject\ to\ approval|chhau\ pass\ benefit\ upon\ approval|chhau\ pass\ benefits\ upon\ approval|chhau\ pass\ benefit\ after\ approval|chhau\ pass\ benefits\ after\ approval|chhau\ pass\ benefit\ with\ manager\ approval|chhau\ pass\ benefits\ with\ manager\ approval|chhau\ pass\ benefit\ subject\ to\ eligibility|chhau\ pass\ benefits\ subject\ to\ eligibility|chhau\ pass\ benefit\ if\ eligible|chhau\ pass\ benefits\ if\ eligible|chhau\ pass\ benefit\ when\ eligible|chhau\ pass\ benefits\ when\ eligible|chhau\ pass\ benefit\ for\ eligible\ employees|chhau\ pass\ benefits\ for\ eligible\ employees|chhau\ pass\ benefit\ for\ eligible\ staff|chhau\ pass\ benefits\ for\ eligible\ staff|chhau\ pass\ benefit\ while\ supplies\ last|chhau\ pass\ benefits\ while\ supplies\ last|chhau\ pass\ benefit\ limited\ availability|chhau\ pass\ benefits\ limited\ availability|chhau\ pass\ benefit\ first\ come\ first\ served|chhau\ pass\ benefits\ first\ come\ first\ served|chhau\ pass\ benefit\ subject\ to\ change|chhau\ pass\ benefits\ subject\ to\ change|chhau\ pass\ benefit\ may\ change|chhau\ pass\ benefits\ may\ change|chhau\ pass\ benefit\ at\ company\ discretion|chhau\ pass\ benefits\ at\ company\ discretion|chhau\ pass\ benefit\ with\ approval|chhau\ pass\ benefits\ with\ approval|a\ chhau\ pass\ benefit\ subject\ to\ approval|the\ chhau\ pass\ benefit\ subject\ to\ approval|chhau\-pass\-benefit\ subject\ to\ approval|chhau\-pass\-benefits\ subject\ to\ approval|chhau\ pass\ benefit\ via\ payroll|chhau\ pass\ benefits\ via\ payroll|chhau\ pass\ benefit\ through\ payroll|chhau\ pass\ benefits\ through\ payroll|chhau\ pass\ benefit\ enrollment|chhau\ pass\ benefits\ enrollment|chhau\ pass\ benefit\ enrolment|chhau\ pass\ benefits\ enrolment|chhau\ pass\ benefit\ for\ households|chhau\ pass\ benefits\ for\ households|chhau\ pass\ benefit\ \(hybrid\)|chhau\ pass\ benefits\ \(hybrid\)|chhau\ pass\ benefits\ \(remote\)|chhau\ pass\ benefit\ \(onsite\)|chhau\ pass\ benefits\ \(onsite\)|chhau\ pass\ benefit\ payroll\ deduction|chhau\ pass\ benefits\ payroll\ deduction|competitive\ chhau\ pass\ benefit|competitive\ chhau\ pass\ benefits|a\ competitive\ chhau\ pass\ benefit|the\ competitive\ chhau\ pass\ benefit|chhau\-pass\-benefit\ via\ payroll|chhau\-pass\-benefits\ via\ payroll|chhau\-pass\-benefit\ enrollment|chhau\-pass\-benefits\ enrollment|competitive\ chhau\-pass\-benefit|competitive\ chhau\-pass\-benefits|chhau\ pass\ benefit\ via\ direct\ deposit|chhau\ pass\ benefits\ via\ direct\ deposit|chhau\ pass\ benefit\ through\ direct\ deposit|chhau\ pass\ benefits\ through\ direct\ deposit|chhau\ pass\ benefit\ upon\ enrollment|chhau\ pass\ benefits\ upon\ enrollment|chhau\ pass\ benefit\ on\ enrollment|chhau\ pass\ benefits\ on\ enrollment|chhau\ pass\ benefit\ \(full\-time\)|chhau\ pass\ benefits\ \(full\-time\)|chhau\ pass\ benefit\ \(part\-time\)|chhau\ pass\ benefits\ \(part\-time\)|an\ excellent\ chhau\ pass\ benefit|the\ excellent\ chhau\ pass\ benefit|chhau\-pass\-benefit\ via\ direct\ deposit|chhau\-pass\-benefits\ via\ direct\ deposit|chhau\-pass\-benefit\ upon\ enrollment|chhau\-pass\-benefits\ upon\ enrollment|chhau\ pass\ benefit\ for\ union\ members|chhau\ pass\ benefits\ for\ union\ members|chhau\ pass\ benefit\ for\ caregivers|chhau\ pass\ benefits\ for\ caregivers|chhau\ pass\ benefit\ for\ owners|chhau\ pass\ benefits\ for\ owners|chhau\ pass\ benefit\ for\ founders|chhau\ pass\ benefits\ for\ founders|chhau\ pass\ benefit\ for\ coordinators|chhau\ pass\ benefits\ for\ coordinators|chhau\ pass\ benefit\ for\ specialists|chhau\ pass\ benefits\ for\ specialists|chhau\ pass\ benefit\ for\ analysts|chhau\ pass\ benefits\ for\ analysts|chhau\ pass\ benefit\ for\ engineers|chhau\ pass\ benefits\ for\ engineers|chhau\ pass\ benefit\ for\ designers|chhau\ pass\ benefits\ for\ designers|chhau\ pass\ benefit\ for\ developers|chhau\ pass\ benefits\ for\ developers|chhau\ pass\ benefit\ for\ operators|chhau\ pass\ benefits\ for\ operators|chhau\ pass\ benefit\ for\ technicians|chhau\ pass\ benefits\ for\ technicians|chhau\ pass\ benefit\ for\ hourly\ workers|chhau\ pass\ benefits\ for\ hourly\ workers|chhau\ pass\ benefit\ for\ onsite\ workers|chhau\ pass\ benefits\ for\ onsite\ workers|chhau\ pass\ benefit\ is\ available|chhau\ pass\ benefit\ is\ offered|chhau\ pass\ benefits\ are\ available|chhau\ pass\ benefits\ are\ offered|comes\ with\ chhau\ pass\ benefit|comes\ with\ chhau\ pass\ benefits|chhau\ pass\ benefit\ 100\ dollars|chhau\ pass\ benefits\ 100\ dollars|chhau\ pass\ benefit\ \+\ more|chhau\ pass\ benefits\ \+\ more|free\ chhau\ pass\ benefit\ included|free\ chhau\ pass\ benefits\ included|free\ chhau\ pass\ benefit\ provided|free\ chhau\ pass\ benefits\ provided|free\ chhau\ pass\ benefit\ offered|free\ chhau\ pass\ benefits\ offered|free\ chhau\ pass\ benefit\ available|free\ chhau\ pass\ benefits\ available|monthly\ chhau\ pass\ benefit\ included|monthly\ chhau\ pass\ benefits\ included|monthly\ chhau\ pass\ benefit\ provided|monthly\ chhau\ pass\ benefits\ provided|monthly\ chhau\ pass\ benefit\ offered|monthly\ chhau\ pass\ benefits\ offered|monthly\ chhau\ pass\ benefit\ available|monthly\ chhau\ pass\ benefits\ available|chhau\ pass\ benefit\ for\ travel|chhau\ pass\ benefits\ for\ travel|chhau\ pass\ benefit\ for\ gym|chhau\ pass\ benefits\ for\ gym|chhau\ pass\ benefit\ for\ transport|chhau\ pass\ benefits\ for\ transport|chhau\ pass\ benefit\ for\ commuting|chhau\ pass\ benefits\ for\ commuting|chhau\ pass\ benefit\ for\ parking|chhau\ pass\ benefits\ for\ parking|chhau\ pass\ benefit\ for\ meals|chhau\ pass\ benefits\ for\ meals|chhau\ pass\ benefit\ for\ food|chhau\ pass\ benefits\ for\ food|chhau\ pass\ benefit\ for\ health|chhau\ pass\ benefits\ for\ health|chhau\ pass\ benefit\ for\ wellness|chhau\ pass\ benefits\ for\ wellness|chhau\ pass\ benefit\ for\ fitness|chhau\ pass\ benefits\ for\ fitness|chhau\ pass\ benefit\ for\ childcare|chhau\ pass\ benefits\ for\ childcare|chhau\ pass\ benefit\ for\ education|chhau\ pass\ benefits\ for\ education|chhau\ pass\ benefit\ offered\ to\ all|chhau\ pass\ benefits\ offered\ to\ all|chhau\ pass\ benefit\ offered\ to\ everyone|chhau\ pass\ benefits\ offered\ to\ everyone|chhau\ pass\ benefit\ offered\ to\ staff|chhau\ pass\ benefits\ offered\ to\ staff|chhau\ pass\ benefit\ offered\ to\ employees|chhau\ pass\ benefits\ offered\ to\ employees|chhau\ pass\ benefit\ offered\ to\ the\ team|chhau\ pass\ benefits\ offered\ to\ the\ team|chhau\ pass\ benefit\ provided\ to\ team|chhau\ pass\ benefits\ provided\ to\ team|chhau\ pass\ benefit\ provided\ to\ the\ team|chhau\ pass\ benefits\ provided\ to\ the\ team|chhau\ pass\ benefit\ provided\ to\ all|chhau\ pass\ benefits\ provided\ to\ all|chhau\ pass\ benefit\ provided\ to\ everyone|chhau\ pass\ benefits\ provided\ to\ everyone|chhau\ pass\ benefit\ compensation|chhau\ pass\ benefits\ compensation|chhau\ pass\ benefit\ of\ up\ to\ \$50|chhau\ pass\ benefits\ of\ up\ to\ \$50|chhau\ pass\ benefit\ of\ up\ to\ \$100|chhau\ pass\ benefits\ of\ up\ to\ \$100|chhau\ pass\ benefit\ of\ up\ to\ \$200|chhau\ pass\ benefits\ of\ up\ to\ \$200|chhau\ pass\ benefit\ of\ up\ to\ \$250|chhau\ pass\ benefits\ of\ up\ to\ \$250|chhau\ pass\ benefit\ of\ up\ to\ \$500|chhau\ pass\ benefits\ of\ up\ to\ \$500|chhau\ pass\ benefit\ —\ included|chhau\ pass\ benefits\ —\ included|chhau\ pass\ benefit:\ included|chhau\ pass\ benefits:\ included|chhau\ pass\ benefit\ —\ provided|chhau\ pass\ benefits\ —\ provided|chhau\ pass\ benefit:\ provided|chhau\ pass\ benefits:\ provided|\$25\ chhau\ pass\ benefit|\$25\ chhau\ pass\ benefits|\$50\ chhau\ pass\ benefit|\$50\ chhau\ pass\ benefits|\$75\ chhau\ pass\ benefit|\$75\ chhau\ pass\ benefits|\$100\ chhau\ pass\ benefit|\$100\ chhau\ pass\ benefits|\$150\ chhau\ pass\ benefit|\$150\ chhau\ pass\ benefits|chhau\ pass\ benefit\ vouchers|chhau\ pass\ benefits\ vouchers|chhau\ pass\ benefits\ credits|chhau\ pass\ benefit\ tickets|chhau\ pass\ benefits\ tickets|chhau\ pass\ benefit\ passes|chhau\ pass\ benefits\ passes|chhau\ pass\ benefit\ allowances|chhau\ pass\ benefits\ allowances|free\ chhau\ pass\ benefit\?|chhau\ pass\ benefit\ \(worth\ \$100\)\?|\(chhau\ pass\ benefit\ included\)|\(chhau\ pass\ benefits\ included\)|chhau\ pass\ benefit\ \$300|chhau\ pass\ benefits\ \$300|chhau\ pass\ benefit\ of\ up\ to\ \$300|chhau\ pass\ benefit\ worth\ \$300|chhau\ pass\ benefit\ on\ mondays|chhau\ pass\ benefit\ on\ tuesdays|chhau\ pass\ benefit\ on\ wednesdays|chhau\ pass\ benefit\ on\ thursdays|chhau\ pass\ benefit\ every\ monday|chhau\ pass\ benefit\ every\ tuesday|chhau\ pass\ benefit\ for\ full\ time\ staff|chhau\ pass\ benefit\ worth\ 50\ dollars|chhau\ pass\ benefit\ worth\ 75\ dollars|chhau\ pass\ benefit\ on\ top\ of\ salary|chhau\ pass\ benefit\ after\ two\ months|chhau\ pass\ benefit\ —\ available|chhau\ pass\ benefits\ —\ available|chhau\ pass\ benefit:\ available|chhau\ pass\ benefits:\ available|chhau\ pass\ benefit\ —\ offered|chhau\ pass\ benefits\ —\ offered|chhau\ pass\ benefit:\ offered|chhau\ pass\ benefits:\ offered|\$35\ chhau\ pass\ benefit|\$35\ chhau\ pass\ benefits|\$45\ chhau\ pass\ benefit|\$45\ chhau\ pass\ benefits|\$60\ chhau\ pass\ benefit|\$60\ chhau\ pass\ benefits|\$90\ chhau\ pass\ benefit|\$90\ chhau\ pass\ benefits|\$125\ chhau\ pass\ benefit|\$125\ chhau\ pass\ benefits|\$175\ chhau\ pass\ benefit|\$175\ chhau\ pass\ benefits|chhau\ pass\ benefit\ vouchers\ included|chhau\ pass\ benefit\ credits\ included|chhau\ pass\ benefit\ tickets\ included|chhau\ pass\ benefit\ passes\ included|chhau\ pass\ benefit\ allowances\ included|chhau\ pass\ benefit\ of\ up\ to\ \$450|chhau\ pass\ benefit\ on\ saturdays|chhau\ pass\ benefit\ on\ sundays|chhau\ pass\ benefit\ every\ wednesday|chhau\ pass\ benefit\ every\ thursday|chhau\ pass\ benefit\ for\ part\ time\ staff|chhau\ pass\ benefit\ worth\ 60\ dollars|chhau\ pass\ benefit\ worth\ 90\ dollars|chhau\ pass\ benefit\ on\ top\ of\ wages|chhau\ pass\ benefit\ after\ four\ months|chhau\ pass\ benefit\ after\ five\ months|chhau\ pass\ benefit;\ available|chhau\ pass\ benefits;\ available|chhau\ pass\ benefit;\ offered|chhau\ pass\ benefits;\ offered|\$38\ chhau\ pass\ benefit|\$38\ chhau\ pass\ benefits|\$48\ chhau\ pass\ benefit|\$48\ chhau\ pass\ benefits|\$65\ chhau\ pass\ benefit|\$65\ chhau\ pass\ benefits|\$85\ chhau\ pass\ benefit|\$85\ chhau\ pass\ benefits|\$115\ chhau\ pass\ benefit|\$115\ chhau\ pass\ benefits|\$165\ chhau\ pass\ benefit|\$165\ chhau\ pass\ benefits|chhau\ pass\ benefit\ vouchers\ provided|chhau\ pass\ benefit\ credits\ provided|chhau\ pass\ benefit\ tickets\ provided|chhau\ pass\ benefit\ passes\ provided|chhau\ pass\ benefit\ allowances\ provided|chhau\ pass\ benefit\ of\ up\ to\ \$475|chhau\ pass\ benefit\ worth\ \$475|chhau\ pass\ benefit\ every\ saturday|chhau\ pass\ benefit\ every\ sunday|chhau\ pass\ benefit\ worth\ 70\ dollars|chhau\ pass\ benefit\ worth\ 100\ dollars|chhau\ pass\ benefit\ on\ top\ of\ pay|chhau\ pass\ benefit\ after\ seven\ months|chhau\ pass\ benefit\ after\ eight\ months|chhau\ pass\ benefit;\ included|chhau\ pass\ benefits;\ included|chhau\ pass\ benefit;\ provided|chhau\ pass\ benefits;\ provided|\$28\ chhau\ pass\ benefit|\$28\ chhau\ pass\ benefits|\$58\ chhau\ pass\ benefit|\$58\ chhau\ pass\ benefits|\$78\ chhau\ pass\ benefit|\$78\ chhau\ pass\ benefits|\$98\ chhau\ pass\ benefit|\$98\ chhau\ pass\ benefits|\$135\ chhau\ pass\ benefit|\$135\ chhau\ pass\ benefits|\$185\ chhau\ pass\ benefit|\$185\ chhau\ pass\ benefits|chhau\ pass\ benefit\ vouchers\ available|chhau\ pass\ benefit\ credits\ available|chhau\ pass\ benefit\ tickets\ available|chhau\ pass\ benefit\ passes\ available|chhau\ pass\ benefit\ allowances\ available|chhau\ pass\ benefit\ \(available\ now\)|chhau\ pass\ benefits\ \(available\ now\)|chhau\ pass\ benefit\ \(on\ offer\)|chhau\ pass\ benefits\ \(on\ offer\)|chhau\ pass\ benefit\ on\ weekdays|chhau\ pass\ benefit\ worth\ 80\ dollars|chhau\ pass\ benefit\ worth\ 120\ dollars|chhau\ pass\ benefit\ on\ top\ of\ base\ pay|chhau\ pass\ benefit\ after\ nine\ months|chhau\ pass\ benefit\ after\ ten\ months)[.!)]?$/.test(x));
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
