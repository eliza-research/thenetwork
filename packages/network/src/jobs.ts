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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:cinema\ allowance\ benefit|cinema\ allowance\ benefit\ program|cinema\ allowance\ provided\ benefit|cinema\ allowance\ allowance\ benefit|cinema\ allowance\ stipend\ benefit|cinema\ allowance\ coverage\ benefit|cinema\ allowance\ perk\ benefit\ program|cinema\ allowance\ access\ benefit\ program|cinema\ allowance\ benefit\ provided|employee\ cinema\ allowance\ benefit|cinema\ allowance\ benefits|cinema\ allowance\ benefit\ included|cinema\ allowance\ benefit\ package|includes\ cinema\ allowance\ benefit|free\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\-program|cinema\-allowance\ benefit\-program|cinema\ allowance\ benefit\ plan|cinema\ allowance\ benefit\ offered|cinema\ allowance\ benefits\ program|cinema\ allowance\-benefit|cinema\-allowance\ benefit|cinema\-allowance\-benefit|cinema\ allowance\-benefit\ program|cinema\ allowance\ benefits\ package|employee\ cinema\ allowance\ benefits|cinema\ allowance\ benefits\ included|cinema\-allowance\ benefits|cinema\ allowance\ benefits\ plan|cinema\ allowance\ benefits\ offered|includes\ cinema\ allowance\ benefits|free\ cinema\ allowance\ benefits|a\ cinema\ allowance\ benefit|the\ cinema\ allowance\ benefit|\(cinema\ allowance\ benefit\)|cinema\ allowance\ benefit\?|cinema\ allowance\ benefit:|cinema–allowance\ benefit|a\ cinema\ allowance\ benefits|the\ cinema\ allowance\ benefits|free\ cinema\ allowance\ benefits\ program|free\ cinema\ allowance\ benefit\ program|cinema\ allowance\ benefit\ available|cinema\ allowance\ benefits\ available|our\ cinema\ allowance\ benefit|with\ cinema\ allowance\ benefit|cinema\ allowance–benefit|cinema\ allowance\ benefit\ for\ employees|cinema\ allowance\ benefits\ for\ employees|cinema\ allowance\ benefit\ for\ staff|cinema\ allowance\ benefits\ for\ staff|cinema\ allowance\ benefit\ for\ all\ staff|cinema\ allowance\ benefits\ for\ all\ staff|cinema—allowance\ benefit|cinema\ allowance—benefit|cinema—allowance\ benefits|cinema\ allowance—benefits|cinema–allowance\ benefits|cinema\ allowance–benefits|cinema\ allowance\-benefits|cinema\-allowance\-benefits|cinema\ allowance\-benefits\ program|cinema\-allowance\ benefits\ program|cinema\ allowance\ benefit\ for\ all\ employees|cinema\ allowance\ benefits\ for\ all\ employees|cinema\-allowance\ benefit\ program|cinema\-allowance\ benefit\ plan|cinema\-allowance\ benefits\ plan|cinema\ allowance\ benefit\ programs|cinema\ allowance\ benefits\ programs|cinema\ allowance\ benefits\-program|cinema–allowance\ benefit\ program|cinema—allowance\ benefit\ program|a\ cinema\ allowance\ benefit\ program|the\ cinema\ allowance\ benefit\ program|a\ cinema\ allowance\ benefits\ program|cinema–allowance–benefit|cinema–allowance–benefits|cinema—allowance—benefit|cinema\ allowance\ benefit\ for\ team|cinema\ allowance\ benefits\ for\ team|cinema\ allowance\ benefit\ for\ the\ team|cinema\ allowance\ benefits\ for\ the\ team|including\ cinema\ allowance\ benefit|including\ cinema\ allowance\ benefits|includes\ a\ cinema\ allowance\ benefit|includes\ the\ cinema\ allowance\ benefit|including\ a\ cinema\ allowance\ benefit|including\ the\ cinema\ allowance\ benefit|your\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\ packages|cinema\ allowance\ benefit\ plans|cinema\ allowance\ benefits\ packages|cinema\ allowance\ benefits\ plans|cinema\ allowance\ benefit\ for\ everyone|cinema\ allowance\ benefits\ for\ everyone|cinema\ allowance\ benefit\ for\ members|cinema\ allowance\ benefit\ for\ workers|cinema—allowance—benefits|cinema\ allowance\ benefit\ for\ colleagues|cinema\ allowance\ benefits\ for\ colleagues|cinema\ allowance\ benefit\ for\ teammates|cinema\ allowance\ benefits\ for\ teammates|cinema\ allowance\ benefits\ for\ workers|cinema\ allowance\ benefit\ for\ all\ workers|cinema\ allowance\ benefit\ for\ personnel|cinema\ allowance\ benefits\ for\ personnel|cinema\ allowance\ benefit\ for\ all\ members|cinema\ allowance\ benefit\ program\ for\ employees|cinema\ allowance\ benefits\ program\ for\ employees|cinema\ allowance\ benefit\ plan\ for\ staff|cinema\ allowance\ benefits\ plan\ for\ staff|cinema\ allowance\ benefit\ program\ for\ staff|cinema\ allowance\ benefit\ plan\ for\ employees|cinema\ allowance\ benefits\ program\ for\ staff|cinema\ allowance\ benefits\ plan\ for\ employees|cinema\ allowance\ benefit\ for\ our\ staff|cinema\ allowance\ benefits\ for\ our\ staff|cinema\ allowance\ benefit\ for\ our\ team|cinema\ allowance\ benefits\ for\ our\ team|cinema\ allowance\ benefit\ for\ our\ employees|employee\ cinema\ allowance\ benefit\ program|employee\ cinema\ allowance\ benefits\ program|employee\ cinema\ allowance\ benefit\ plan|employees\ cinema\ allowance\ benefit\ program|staff\ cinema\ allowance\ benefit\ program|monthly\ cinema\ allowance\ benefit|monthly\ cinema\ allowance\ benefits|monthly\ cinema\ allowance\ benefit\ program|monthly\ cinema\ allowance\ benefits\ program|monthly\ cinema\ allowance\ benefit\ plan|monthly\ cinema\ allowance\ benefits\ plan|free\ cinema\ allowance\ benefit\ plan|free\ cinema\ allowance\ benefits\ plan|cinema\ allowance\ benefit\ plan\ provided|cinema\ allowance\ benefits\ plan\ provided|cinema\ allowance\ benefit\ program\ provided|cinema\ allowance\ benefit\ package\ provided|our\ cinema\ allowance\ benefits|cinema\-allowance\ benefit\ for\ staff|cinema\-allowance\ benefits\ for\ staff|cinema\-allowance\ benefit\ for\ employees|cinema\-allowance\ benefit\ for\ team|cinema\-allowance\ benefit\ for\ all\ employees|cinema\-allowance\ benefit\ for\ all\ staff|cinema\ allowance\ benefit\ for\ contractors|cinema\ allowance\ benefits\ for\ contractors|cinema\ allowance\ benefit\ scheme|cinema\ allowance\ benefits\ scheme|a\ cinema\-allowance\-benefit|a\ cinema\-allowance\ benefit|a\ cinema\ allowance\-benefit|the\ cinema\-allowance\-benefit|the\ cinema\-allowance\ benefits|the\ cinema\ allowance\-benefits|the\ cinema\-allowance\-benefits|cinema\-allowance\ benefits\ programs|cinema\-allowance\-benefits\ programs|cinema\ allowance\-benefits\ programs|annual\ cinema\ allowance\ benefit|annual\ cinema\ allowance\ benefits|annual\ cinema\ allowance\ benefit\ program|annual\ cinema\ allowance\ benefit\ plan|cinema\ allowance\ benefit\ for\ interns|cinema\ allowance\ benefits\ for\ interns|cinema\ allowance\ benefit\ program\ for\ interns|generous\ cinema\ allowance\ benefit|generous\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ for\ you|cinema\ allowance\ benefits\ for\ you|with\ a\ cinema\ allowance\ benefit|with\ a\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ program\ for\ team|cinema\ allowance\ benefits\ program\ for\ team|cinema\ allowance\ benefit\ plan\ for\ team|cinema\ allowance\ benefits\ plan\ for\ team|cinema\ allowance\ benefit\ program\ for\ the\ team|cinema\ allowance\ benefit\ plan\ for\ the\ team|cinema\ allowance\ benefit\ program\ for\ our\ team|cinema\ allowance\ benefit\ plan\ for\ our\ team|cinema\ allowance\ benefit\ package\ for\ team|cinema\ allowance\ benefits\ package\ for\ team|cinema\ allowance\ benefit\ programs\ for\ team|cinema\ allowance\ benefit\ plans\ for\ team|cinema\ allowance\ benefit\ for\ new\ hires|cinema\ allowance\ benefits\ for\ new\ hires|cinema\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ cinema\ allowance\ benefit|quarterly\ cinema\ allowance\ benefits|quarterly\ cinema\ allowance\ benefit\ program|quarterly\ cinema\ allowance\ benefit\ plan|cinema\ allowances\ benefit|cinema\ allowances\ benefits|cinema\ allowance\ benefit\ monthly|cinema\ allowance\ benefits\ monthly|wellness\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\.\.\.|cinema\ allowance\ benefit\ program\ for\ all\ employees|cinema\ allowance\ benefit\ plan\ for\ all\ staff|cinema\ allowance\ benefit\ package\ for\ employees|cinema\ allowance\ benefit\ program\ for\ contractors|cinema\ allowance\ benefit\ scheme\ for\ employees|cinema\ allowance\ benefit\ for\ all\ team\ members|cinema\ allowance\ benefit\ available\ for\ employees|cinema\ allowance\ benefit\ included\ for\ staff|cinema\ allowance\ benefit\ stipend|cinema\ allowance\ benefit\ of\ \$100|cinema\ allowance\ benefits\ program\ for\ all\ employees|cinema\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ cinema\ allowance\ benefit|free\ monthly\ cinema\ allowance\ benefits|monthly\ free\ cinema\ allowance\ benefit|free\ weekly\ cinema\ allowance\ benefit|free\ annual\ cinema\ allowance\ benefit|free\ quarterly\ cinema\ allowance\ benefit|weekly\ cinema\ allowance\ benefit|weekly\ cinema\ allowance\ benefits|daily\ cinema\ allowance\ benefit|daily\ cinema\ allowance\ benefits|generous\ cinema\ allowance\ benefit\ program|generous\ cinema\ allowance\ benefits\ program|generous\ cinema\ allowance\ benefit\ plan|generous\ cinema\ allowance\ benefit\ package|monthly\ cinema\ allowance\ benefit\ package|monthly\ cinema\ allowance\ benefits\ package|annual\ cinema\ allowance\ benefit\ package|quarterly\ cinema\ allowance\ benefit\ package|weekly\ cinema\ allowance\ benefit\ package|monthly\ cinema\ allowance\ stipend\ benefit|cinema\ allowance\ benefit\ entitlement|cinema\ allowance\ benefits\ entitlement|cinema\ allowance\ benefit\ offer|cinema\ allowance\ benefits\ offer|cinema\ allowance\ benefit\ perk|cinema\ allowance\ benefits\ perk|cinema\ allowance\ benefit\ available\ for\ staff|cinema\ allowance\ benefit\ \(included\)|cinema\ allowance\ benefits\ \(included\)|free\ cinema\ allowance\ benefit\ for\ staff|free\ cinema\ allowance\ benefits\ for\ staff|free\ cinema\ allowance\ benefit\ for\ employees|free\ cinema\ allowance\ benefits\ for\ employees|free\ cinema\ allowance\ benefit\ for\ team|free\ cinema\ allowance\ benefit\ for\ all\ staff|free\ cinema\ allowance\ benefit\ for\ our\ staff|free\ cinema\ allowance\ benefit\ for\ our\ team|our\ cinema\ allowance\ benefit\ program|our\ cinema\ allowance\ benefits\ program|our\ cinema\ allowance\ benefit\ plan|our\ cinema\ allowance\ benefits\ plan|our\ cinema\ allowance\ benefit\ package|our\ cinema\ allowance\ benefits\ package|your\ cinema\ allowance\ benefit\ program|your\ cinema\ allowance\ benefit\ plan|cinema\ allowance\ benefit\ for\ remote\ staff|cinema\ allowance\ benefits\ for\ remote\ staff|cinema\ allowance\ benefit\ for\ remote\ employees|cinema\ allowance\ benefits\ for\ remote\ employees|cinema\ allowance\ benefit\ for\ remote\ team|cinema\ allowance\ benefit\ for\ remote\ workers|cinema\ allowance\ benefit\ for\ remote\ team\ members|remote\ cinema\ allowance\ benefit|remote\ cinema\ allowance\ benefits|remote\ cinema\ allowance\ benefit\ program|cinema\ allowance\ benefit\ for\ hybrid\ staff|cinema\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\ for\ on\-site\ staff|staff\ cinema\ allowance\ benefit|staff\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ schemes|cinema\ allowance\ benefits\ schemes|cinema\ allowance\ benefit\ of\ \$50|cinema\ allowance\ benefits\ of\ \$50|cinema\ allowance\ benefit\ of\ \$25|cinema\ allowance\ benefit\ of\ \$200|monthly\ free\ cinema\ allowance\ benefits|free\ monthly\ cinema\ allowance\ benefit\ program|with\ cinema\ allowance\ benefits|with\ the\ cinema\ allowance\ benefit|with\ the\ cinema\ allowance\ benefits|our\ cinema\ allowance\ benefit\ for\ staff|our\ cinema\ allowance\ benefits\ for\ staff|our\ cinema\ allowance\ benefit\ for\ employees|our\ cinema\ allowance\ benefit\ for\ team|your\ cinema\ allowance\ benefit\ for\ staff|cinema\ allowance\ benefits\ provided|cinema\ allowance\ benefit\ provided\ for\ staff|weekly\ cinema\ allowance\ benefit\ program|weekly\ cinema\ allowance\ benefits\ program|weekly\ cinema\ allowance\ benefit\ plan|daily\ cinema\ allowance\ benefit\ program|cinema\ allowance\ benefit\ for\ part\-timers|cinema\ allowance\ benefits\ for\ part\-timers|cinema\ allowance\ benefit\ for\ part\-time\ staff|cinema\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ cinema\ allowance\ benefit|complimentary\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ for\ vendors|cinema\ allowance\ benefits\ for\ vendors|cinema\ allowance\ benefit\ onsite|cinema\ allowance\ benefits\ onsite|cinema\ allowance\ benefit\ on\-site|cinema\ allowance\ benefit\ for\ seasonal\ staff|cinema\ allowance\ benefits\ for\ seasonal\ staff|cinema\ allowance\ benefit\ for\ temporary\ staff|cinema\ allowance\ benefits\ for\ temporary\ staff|cinema\ allowance\ benefit\ for\ contract\ staff|cinema\ allowance\ benefits\ for\ contract\ staff|cinema\ allowance\ benefits\ for\ on\-site\ staff|cinema\ allowance\ benefits\ for\ on\-site\ employees|cinema\ allowance\ benefits\ for\ hybrid\ staff|cinema\ allowance\ benefits\ for\ hybrid\ employees|cinema\ allowance\ benefit\ for\ hybrid\ team|cinema\ allowance\ benefits\ for\ hybrid\ team|cinema\ allowance\ benefits\ for\ remote\ workers|cinema\ allowance\ benefit\ for\ on\-site\ team|cinema\ allowance\ benefits\ for\ on\-site\ team|cinema\ allowance\ benefit\ for\ on\-site\ workers|cinema\ allowance\ benefits\ for\ on\-site\ workers|cinema\ allowance\ benefit\ included\ for\ everyone|cinema\ allowance\ benefits\ included\ for\ everyone|cinema\ allowance\ benefit\ \(free\)|cinema\ allowance\ benefits\ \(free\)|cinema\ allowance\ benefit\ for\ seasonal\ employees|cinema\ allowance\ benefit\ for\ temporary\ employees|seasonal\ cinema\ allowance\ benefit|temporary\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\ for\ seasonal\ workers|cinema\ allowance\ benefits\ for\ seasonal\ workers|cinema\ allowance\ benefit\ for\ contract\ workers|cinema\ allowance\ benefits\ for\ contract\ workers|cinema\ allowance\ benefit\ for\ hybrid\ workers|cinema\ allowance\ benefits\ for\ hybrid\ workers|cinema\ allowance\ benefits\ for\ all\ workers|cinema\ allowance\ benefit\ options|cinema\ allowance\ benefits\ options|cinema\ allowance\ benefit\ option|cinema\ allowance\ benefit\ for\ volunteers|cinema\ allowance\ benefits\ for\ volunteers|cinema\ allowance\ benefits\?|cinema\ allowance\ benefits:|cinema\ allowance\ benefits\.|cinema\ allowance\ benefits!|cinema\ allowance\ benefits\)|cinema\ allowance\ benefit\ included\ for\ all|employees\ cinema\ allowance\ benefit|employees\ cinema\ allowance\ benefits|a\ cinema\ allowance\ benefit\ for\ employees|a\ cinema\ allowance\ benefit\ for\ staff|the\ cinema\ allowance\ benefit\ for\ employees|the\ cinema\ allowance\ benefit\ for\ staff|cinema\ allowance\ benefit\ for\ the\ whole\ team|cinema\ allowance\ benefits\ for\ the\ whole\ team|cinema\ allowance\ benefit\ for\ everybody|cinema\ allowance\ benefits\ for\ everybody|paid\ cinema\ allowance\ benefit|paid\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ reimbursement|cinema\ allowance\ benefits\ reimbursement|cinema\ allowance\ benefit\ for\ new\ staff|cinema\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ cinema\ allowance\ benefit|includes\ generous\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\ for\ new\ employees|cinema\ allowance\ benefits\ for\ new\ employees|cinema\ allowance\ benefit\ for\ all|cinema\ allowance\ benefits\ for\ all|cinema\ allowance\ benefit\ for\ the\ staff|cinema\ allowance\ benefits\ for\ the\ staff|cinema\ allowance\ benefit\ for\ the\ employees|cinema\ allowance\ benefits\ for\ the\ employees|cinema\ allowance\ benefit\ for\ people|cinema\ allowance\ benefits\ for\ people|cinema\ allowance\ benefit\ for\ the\ office|cinema\ allowance\ benefits\ for\ the\ office|offers\ cinema\ allowance\ benefit|offers\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ at\ no\ cost|cinema\ allowance\ benefits\ at\ no\ cost|cinema\ allowance\ benefit\ annually|cinema\ allowance\ benefits\ annually|cinema\ allowance\ benefit\ yearly|cinema\ allowance\ benefits\ yearly|cinema\ allowance\ benefit\ for\ staff\ members|cinema\ allowance\ benefits\ for\ staff\ members|cinema\ allowance\ benefit\ of\ \$75|cinema\ allowance\ benefit\ of\ \$150|cinema\ allowance\ benefit\ of\ \$1000|yearly\ cinema\ allowance\ benefit|yearly\ cinema\ allowance\ benefits|we\ offer\ a\ cinema\ allowance\ benefit|we\ offer\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\ applies|cinema\ allowance\ benefits\ apply|cinema\ allowance\ benefit\ eligibility|cinema\ allowance\ benefits\ eligibility|cinema\ allowance\ benefit\ for\ freelancers|cinema\ allowance\ benefits\ for\ freelancers|cinema\ allowance\ benefit\ for\ gig\ workers|cinema\ allowance\ benefit\ for\ shift\ workers|cinema\ allowance\ benefit\ for\ night\ staff|cinema\ allowance\ benefit\ for\ weekend\ staff|cinema\ allowance\ benefit\ for\ hourly\ staff|cinema\ allowance\ benefit\ for\ managers|cinema\ allowance\ benefit\ for\ directors|cinema\ allowance\ benefit\ for\ drivers|cinema\ allowance\ benefit\ for\ nurses|cinema\ allowance\ benefit\ for\ trainees|cinema\ allowance\ benefit\ for\ part\-time\ workers|cinema\ allowance\ benefits\ for\ part\-time\ workers|cinema\ allowance\ benefit\ for\ full\-time\ workers|cinema\ allowance\ benefits\ for\ full\-time\ workers|cinema\ allowance\ benefit\ for\ our\ contractors|cinema\ allowance\ benefits\ for\ our\ contractors|cinema\ allowance\ benefit\ of\ \$250|cinema\ allowance\ benefit\ of\ \$300|cinema\ allowance\ benefit\ worth\ \$100|cinema\ allowance\ benefit\ worth\ \$500|cinema\ allowance\ benefit\ up\ to\ \$100|cinema\ allowance\ benefits\ up\ to\ \$100|cinema\ allowance\ benefit\ \(monthly\)|cinema\ allowance\ benefits\ \(monthly\)|cinema\ allowance\ benefit\ \(remote\)|cinema\ allowance\ benefit\ \(for\ employees\)|cinema\ allowance\ benefit\ subsidy|cinema\ allowance\ benefit\ discount|cinema\ allowance\ benefit\ voucher|subsidized\ cinema\ allowance\ benefit|subsidized\ cinema\ allowance\ benefits|company\ cinema\ allowance\ benefit|company\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ –\ program|cinema\ allowance\ benefit\ –\ included|cinema\ allowance\ benefit!!|cinema\ allowance\ benefits!!|cinema\ allowance\ benefit!\?|cinema\ allowance\ benefit\ for\ students|cinema\ allowance\ benefits\ for\ students|cinema\ allowance\ benefit\ for\ learners|cinema\ allowance\ benefits\ for\ learners|cinema\ allowance\ benefit\ for\ pupils|cinema\ allowance\ benefit\ for\ teachers|cinema\ allowance\ benefit\ for\ parents|cinema\ allowance\ benefit\ for\ graduates|cinema\ allowance\ benefit\ for\ alumni|cinema\ allowance\ benefit\ for\ a\ student|student\ cinema\ allowance\ benefit|student\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ credit|cinema\ allowance\ benefits\ credit|cinema\ allowance\ benefit\ credits|cinema\ allowance\ benefit\ worth\ \$250|cinema\ allowance\ benefits\ worth\ \$250|cinema\ allowance\ benefit\ worth\ \$50|cinema\ allowance\ benefit\ worth\ \$200|cinema\ allowance\ benefit\ worth\ \$75|cinema\ allowance\ benefit\ worth\ \$150|cinema\ allowance\ benefit\ of\ \$500|cinema\ allowance\ benefits\ of\ \$500|cinema\ allowance\ benefit\ up\ to\ \$250|cinema\ allowance\ benefits\ up\ to\ \$250|cinema\ allowance\ benefit\ allowance|cinema\ allowance\ benefits\ allowance|cinema\ allowance\ benefit\ cashback|cinema\ allowance\ benefit\ rebate|cinema\ allowance\ benefit\ refund|cinema\ allowance\ benefit\-programs|cinema\ allowance\ benefits\-programs|cinema\ allowance\ benefit\-plans|cinema\ allowance\ benefit\-packages|cinema\ allowance\ benefit–program|cinema\ allowance\ benefit–programs|cinema\ allowance\ benefit–plan|cinema\ allowance\ benefit–plans|cinema\ allowance\ benefit–package|cinema\ allowance\ benefit–packages|cinema\ allowance\ benefits–program|cinema\ allowance\ benefits–programs|cinema\ allowance\ benefit—program|cinema\ allowance\ benefit—programs|cinema\ allowance\ benefit—plan|cinema\ allowance\ benefit—package|cinema\ allowance\ benefit\ \(staff\)|cinema\ allowance\ benefits\ \(staff\)|cinema\ allowance\ benefit\ \(employees\)|cinema\ allowance\ benefit\ \(team\)|cinema\ allowance\ benefit\ \(all\ staff\)|cinema\ allowance\ benefit\ \(everyone\)|cinema\ allowance\ benefit\ \(for\ staff\)|no\ cinema\ allowance\ benefit|no\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ policy|cinema\ allowance\ benefits\ policy|cinema\ allowance\ benefit\ policies|cinema\ allowance\ benefits–plan|cinema\ allowance\ benefits–plans|cinema\ allowance\ benefits–package|cinema\ allowance\ benefits–packages|cinema\ allowance\ benefits—program|cinema\ allowance\ benefits—programs|cinema\ allowance\ benefits—plan|cinema\ allowance\ benefits—plans|cinema\ allowance\ benefits—package|cinema\ allowance\ benefits—packages|cinema\ allowance\ benefit—plans|cinema\ allowance\ benefit—packages|cinema\ allowance\ benefit\-perk|cinema\ allowance\ benefit\-perks|cinema\ allowance\ benefits\-perk|cinema\ allowance\ benefit\-scheme|cinema\ allowance\ benefit\-schemes|cinema\ allowance\ benefit\-option|cinema\ allowance\ benefit\-options|cinema\ allowance\ benefit\-policy|cinema\ allowance\ benefit\-policies|cinema\ allowance\ benefit\-entitlement|cinema\ allowance\ benefit\-reimbursement|cinema\ allowance\ benefit\-stipend|cinema\ allowance\ benefit\-allowance|a\ cinema\ allowance\ benefit\ plan|a\ cinema\ allowance\ benefit\ plans|a\ cinema\ allowance\ benefit\ package|a\ cinema\ allowance\ benefit\ packages|a\ cinema\ allowance\ benefits\ plan|a\ cinema\ allowance\ benefits\ package|a\ cinema\ allowance\ benefit\ perk|a\ cinema\ allowance\ benefit\ scheme|a\ cinema\ allowance\ benefit\ policy|the\ cinema\ allowance\ benefit\ plan|the\ cinema\ allowance\ benefit\ package|the\ cinema\ allowance\ benefits\ plan|the\ cinema\ allowance\ benefits\ package|the\ cinema\ allowance\ benefit\ perk|the\ cinema\ allowance\ benefit\ scheme|cinema\ allowance\ benefit\ today|cinema\ allowance\ benefits\ today|cinema\ allowance\ benefit\ now|cinema\ allowance\ benefits\ now|cinema\ allowance\ benefit\ plan\ today|cinema\ allowance\ benefit\ program\ today|cinema\ allowance\ benefit\ of\ \$400|cinema\ allowance\ benefits\ of\ \$400|cinema\ allowance\ benefit\ worth\ \$400|cinema\ allowance\ benefits\ worth\ \$400|cinema\ allowance\ benefit\ up\ to\ \$400|cinema\ allowance\ benefits\ up\ to\ \$400|cinema\ allowance\ benefit\ of\ \$600|cinema\ allowance\ benefits\ of\ \$600|cinema\ allowance\ benefit\ worth\ \$600|cinema\ allowance\ benefits\ worth\ \$600|cinema\ allowance\ benefit\ up\ to\ \$600|cinema\ allowance\ benefits\ up\ to\ \$600|cinema\ allowance\ benefit\ of\ \$800|cinema\ allowance\ benefits\ of\ \$800|cinema\ allowance\ benefit\ worth\ \$800|cinema\ allowance\ benefits\ worth\ \$800|cinema\ allowance\ benefit\ up\ to\ \$800|cinema\ allowance\ benefits\ up\ to\ \$800|cinema\ allowance\ benefit\ for\ dads|cinema\ allowance\ benefits\ for\ dads|cinema\ allowance\ benefit\ for\ fathers|cinema\ allowance\ benefits\ for\ fathers|cinema\ allowance\ benefits\ for\ parents|cinema\ allowance\ benefit\ for\ crew|cinema\ allowance\ benefits\ for\ crew|cinema\ allowance\ benefit\ for\ aides|cinema\ allowance\ benefits\ for\ aides|cinema\ allowance\ benefit\ for\ temps|cinema\ allowance\ benefits\ for\ temps|cinema\ allowance\ benefit\ for\ helpers|cinema\ allowance\ benefits\ for\ helpers|cinema\ allowance\ benefit\ for\ apprentices|cinema\ allowance\ benefits\ for\ apprentices|cinema\ allowance\ benefit\ for\ applicants|cinema\ allowance\ benefits\ for\ applicants|cinema\ allowance\ benefit\ for\ candidates|cinema\ allowance\ benefits\ for\ candidates|cinema\ allowance\ benefit\ for\ executives|cinema\ allowance\ benefits\ for\ executives|cinema\ allowance\ benefit\ bonus|cinema\ allowance\ benefits\ bonus|cinema\ allowance\ benefit\ grant|cinema\ allowance\ benefits\ grant|cinema\ allowance\ benefit\ points|cinema\ allowance\ benefits\ points|cinema\ allowance\ benefit\ reward|cinema\ allowance\ benefits\ reward|cinema\ allowance\ benefit\ coverage|cinema\ allowance\ benefits\ coverage|cinema\ allowance\ benefit\ fund|cinema\ allowance\ benefits\ fund|cinema\ allowance\ benefit\ support|cinema\ allowance\ benefits\ support|additional\ cinema\ allowance\ benefit|additional\ cinema\ allowance\ benefits|extra\ cinema\ allowance\ benefit|extra\ cinema\ allowance\ benefits|cinema\ allowance\ benefit\ \$400|cinema\ allowance\ benefits\ \$400|cinema\ allowance\ benefit\ \$600|cinema\ allowance\ benefits\ \$600|cinema\ allowance\ benefit\ \$800|cinema\ allowance\ benefits\ \$800|cinema\ allowance\ benefit\ \$900|cinema\ allowance\ benefits\ \$900|cinema\ allowance\ benefit\ of\ \$900|cinema\ allowance\ benefits\ of\ \$900|cinema\ allowance\ benefit\ worth\ \$900|cinema\ allowance\ benefits\ worth\ \$900|cinema\ allowance\ benefit\ up\ to\ \$900|cinema\ allowance\ benefits\ up\ to\ \$900|cinema\ allowance\ benefit\ for\ moms|cinema\ allowance\ benefits\ for\ moms|cinema\ allowance\ benefit\ for\ mothers|cinema\ allowance\ benefits\ for\ mothers|cinema\ allowance\ benefit\ for\ kids|cinema\ allowance\ benefits\ for\ kids|cinema\ allowance\ benefit\ for\ children|cinema\ allowance\ benefits\ for\ children|cinema\ allowance\ benefit\ for\ seniors|cinema\ allowance\ benefits\ for\ seniors|cinema\ allowance\ benefit\ for\ retirees|cinema\ allowance\ benefits\ for\ retirees|cinema\ allowance\ benefit\ for\ veterans|cinema\ allowance\ benefits\ for\ veterans|cinema\ allowance\ benefit\ for\ spouses|cinema\ allowance\ benefits\ for\ spouses|cinema\ allowance\ benefit\ for\ partners|cinema\ allowance\ benefits\ for\ partners|cinema\ allowance\ benefit\ for\ families|cinema\ allowance\ benefits\ for\ families|cinema\ allowance\ benefit\ for\ dependents|cinema\ allowance\ benefits\ for\ dependents|cinema\ allowance\ benefit\ card|cinema\ allowance\ benefits\ card|cinema\ allowance\ benefit\ pass|cinema\ allowance\ benefits\ pass|cinema\ allowance\ benefit\ access|cinema\ allowance\ benefits\ access|cinema\ allowance\ benefit\ entry|cinema\ allowance\ benefits\ entry|cinema\ allowance\ benefit\ \$1000|cinema\ allowance\ benefits\ \$1000|cinema\ allowance\ benefit\ worth\ \$1000|cinema\ allowance\ benefits\ worth\ \$1000|cinema\ allowance\ benefit\ up\ to\ \$1000|cinema\ allowance\ benefits\ up\ to\ \$1000|cinema\ allowance\ benefit\ \$125|cinema\ allowance\ benefits\ \$125|cinema\ allowance\ benefit\ \$175|cinema\ allowance\ benefits\ \$175|cinema\ allowance\ benefit\ for\ grandparents|cinema\ allowance\ benefits\ for\ grandparents|cinema\ allowance\ benefit\ for\ toddlers|cinema\ allowance\ benefits\ for\ toddlers|cinema\ allowance\ benefit\ for\ infants|cinema\ allowance\ benefits\ for\ infants|cinema\ allowance\ benefit\ for\ babies|cinema\ allowance\ benefits\ for\ babies|cinema\ allowance\ benefit\ for\ teens|cinema\ allowance\ benefits\ for\ teens|cinema\ allowance\ benefit\ for\ teenagers|cinema\ allowance\ benefits\ for\ teenagers|cinema\ allowance\ benefit\ for\ adults|cinema\ allowance\ benefits\ for\ adults|cinema\ allowance\ benefit\ for\ women|cinema\ allowance\ benefits\ for\ women|cinema\ allowance\ benefit\ for\ men|cinema\ allowance\ benefits\ for\ men|cinema\ allowance\ benefit\ for\ girls|cinema\ allowance\ benefits\ for\ girls|cinema\ allowance\ benefit\ for\ boys|cinema\ allowance\ benefits\ for\ boys|cinema\ allowance\ benefit\ ticket|cinema\ allowance\ benefits\ ticket|cinema\ allowance\ benefits\ voucher|cinema\ allowance\ benefit\ membership|cinema\ allowance\ benefits\ membership|cinema\ allowance\ benefit\ subscription|cinema\ allowance\ benefits\ subscription|cinema\ allowance\ benefit\ \$1500|cinema\ allowance\ benefits\ \$1500|cinema\ allowance\ benefit\ worth\ \$1500|cinema\ allowance\ benefits\ worth\ \$1500|cinema\ allowance\ benefit\ up\ to\ \$1500|cinema\ allowance\ benefits\ up\ to\ \$1500|cinema\ allowance\ benefit\ \$225|cinema\ allowance\ benefits\ \$225|cinema\ allowance\ benefit\ \$275|cinema\ allowance\ benefits\ \$275|cinema\ allowance\ benefit\ is\ included|cinema\ allowance\ benefits\ are\ included|cinema\ allowance\ benefit\ is\ provided|cinema\ allowance\ benefits\ are\ provided|cinema\ allowance\ benefit\ \-\ included|cinema\ allowance\ benefits\ \-\ included|cinema\ allowance\ benefit\ \-\ provided|cinema\ allowance\ benefits\ \-\ provided|a\ monthly\ cinema\ allowance\ benefit|a\ monthly\ cinema\ allowance\ benefits|the\ monthly\ cinema\ allowance\ benefit|cinema\ allowance\ benefit\ per\ month|cinema\ allowance\ benefits\ per\ month|cinema\ allowance\ benefit\ per\ year|cinema\ allowance\ benefits\ per\ year|cinema\ allowance\ benefit\ \(worth\ \$100\)|cinema\ allowance\ benefits\ \(worth\ \$100\)|cinema\ allowance\ benefit\ \&\ more|cinema\ allowance\ benefits\ \&\ more|cinema\ allowance\ benefit\ from\ day\ one|cinema\ allowance\ benefits\ from\ day\ one|cinema\ allowance\ benefit\ for\ every\ employee|cinema\ allowance\ benefits\ for\ every\ employee|cinema\ allowance\ benefit\ for\ each\ employee|cinema\ allowance\ benefits\ for\ each\ employee|cinema\ allowance\ benefit\ for\ every\ worker|cinema\ allowance\ benefits\ for\ every\ worker|cinema\ allowance\ benefit\ for\ each\ worker|cinema\ allowance\ benefits\ for\ each\ worker|cinema\ allowance\ benefit\ for\ employee|cinema\ allowance\ benefits\ for\ employee|cinema\ allowance\ benefit\ for\ worker|cinema\ allowance\ benefits\ for\ worker|cinema\ allowance\ benefit\ for\ all\ the\ staff|cinema\ allowance\ benefits\ for\ all\ the\ staff|cinema\ allowance\ benefit\ for\ all\ the\ employees|cinema\ allowance\ benefits\ for\ all\ the\ employees|cinema\ allowance\ benefit\ perks|cinema\ allowance\ benefits\ perks|cinema\ allowance\ benefit\ weekly|cinema\ allowance\ benefits\ weekly|cinema\ allowance\ benefit\ \$700|cinema\ allowance\ benefits\ \$700|cinema\ allowance\ benefit\ \$500|cinema\ allowance\ benefits\ \$500|cinema\ allowance\ benefit\ worth\ \$950|cinema\ allowance\ benefits\ worth\ \$950|cinema\ allowance\ benefit\ worth\ \$700|cinema\ allowance\ benefits\ worth\ \$700|cinema\ allowance\ benefit\ up\ to\ \$700|cinema\ allowance\ benefits\ up\ to\ \$700|cinema\ allowance\ benefit\ for\ sons|cinema\ allowance\ benefits\ for\ sons|cinema\ allowance\ benefit\ for\ daughters|cinema\ allowance\ benefits\ for\ daughters|cinema\ allowance\ benefit\ for\ siblings|cinema\ allowance\ benefits\ for\ siblings|cinema\ allowance\ benefit\ for\ brothers|cinema\ allowance\ benefits\ for\ brothers|cinema\ allowance\ benefit\ for\ sisters|cinema\ allowance\ benefits\ for\ sisters|cinema\ allowance\ benefit\ for\ husbands|cinema\ allowance\ benefits\ for\ husbands|cinema\ allowance\ benefit\ for\ wives|cinema\ allowance\ benefits\ for\ wives|cinema\ allowance\ benefit\ for\ grandchildren|cinema\ allowance\ benefits\ for\ grandchildren|cinema\ allowance\ benefit\ for\ nieces|cinema\ allowance\ benefits\ for\ nieces|cinema\ allowance\ benefit\ for\ nephews|cinema\ allowance\ benefits\ for\ nephews|cinema\ allowance\ benefit\ for\ uncles|cinema\ allowance\ benefits\ for\ uncles|cinema\ allowance\ benefit\ for\ aunts|cinema\ allowance\ benefits\ for\ aunts|cinema\ allowance\ benefit\ for\ cousins|cinema\ allowance\ benefits\ for\ cousins|cinema\ allowance\ benefit\ wallet|cinema\ allowance\ benefits\ wallet|cinema\ allowance\ benefit\ gift|cinema\ allowance\ benefits\ gift|cinema\ allowance\ benefit\ coupon|cinema\ allowance\ benefits\ coupon|cinema\ allowance\ benefit\ deal|cinema\ allowance\ benefits\ deal|cinema\ allowance\ benefit\ credit\ card|cinema\ allowance\ benefits\ credit\ card|cinema\ allowance\ benefit\ gift\ card|cinema\ allowance\ benefits\ gift\ card|cinema\ allowance\ benefit\ \$2000|cinema\ allowance\ benefits\ \$2000|cinema\ allowance\ benefit\ worth\ \$2000|cinema\ allowance\ benefits\ worth\ \$2000|cinema\ allowance\ benefit\ up\ to\ \$2000|cinema\ allowance\ benefits\ up\ to\ \$2000|cinema\ allowance\ benefit\ \$325|cinema\ allowance\ benefits\ \$325|cinema\ allowance\ benefit\ \$375|cinema\ allowance\ benefits\ \$375|cinema\ allowance\ benefit…|cinema\ allowance\ benefits…|cinema\ allowance\ benefit\ …|cinema\ allowance\ benefits\ …|cinema\ allowance\ benefit\-|cinema\ allowance\ benefits\-|cinema\ allowance\ benefit\ \-|cinema\ allowance\ benefits\ \-|cinema\ allowance\ benefit–|cinema\ allowance\ benefits–|cinema\ allowance\ benefit—|cinema\ allowance\ benefits—|cinema\ allowance\ benefit\ wallet\ for\ employees|cinema\ allowance\ benefits\ wallet\ for\ employees|cinema\ allowance\ benefit\ wallet\ for\ staff|cinema\ allowance\ benefits\ wallet\ for\ staff|cinema\ allowance\ benefit\ for\ in\-laws|cinema\ allowance\ benefits\ for\ in\-laws|cinema\ allowance\ benefit\ for\ stepchildren|cinema\ allowance\ benefits\ for\ stepchildren|cinema\ allowance\ benefit\ for\ stepkids|cinema\ allowance\ benefits\ for\ stepkids|cinema\ allowance\ benefit\ for\ foster\ children|cinema\ allowance\ benefits\ for\ foster\ children|cinema\ allowance\ benefit\ for\ adopted\ children|cinema\ allowance\ benefits\ for\ adopted\ children|cinema\ allowance\ benefit\ for\ godchildren|cinema\ allowance\ benefits\ for\ godchildren|cinema\ allowance\ benefit\ for\ grandsons|cinema\ allowance\ benefits\ for\ grandsons|cinema\ allowance\ benefit\ for\ granddaughters|cinema\ allowance\ benefits\ for\ granddaughters|cinema\ allowance\ benefit\ for\ great\-grandchildren|cinema\ allowance\ benefits\ for\ great\-grandchildren|cinema\ allowance\ benefit\ for\ parents\-in\-law|cinema\ allowance\ benefits\ for\ parents\-in\-law|cinema\ allowance\ benefit\ for\ mothers\-in\-law|cinema\ allowance\ benefits\ for\ mothers\-in\-law|cinema\ allowance\ benefit\ for\ fathers\-in\-law|cinema\ allowance\ benefits\ for\ fathers\-in\-law|cinema\ allowance\ benefit\ for\ sisters\-in\-law|cinema\ allowance\ benefits\ for\ sisters\-in\-law|cinema\ allowance\ benefit\ for\ brothers\-in\-law|cinema\ allowance\ benefits\ for\ brothers\-in\-law|cinema\ allowance\ benefit\ check|cinema\ allowance\ benefits\ check|cinema\ allowance\ benefit\ payout|cinema\ allowance\ benefits\ payout|cinema\ allowance\ benefit\ app|cinema\ allowance\ benefits\ app|cinema\ allowance\ benefit\ portal|cinema\ allowance\ benefits\ portal|cinema\ allowance\ benefit\ account|cinema\ allowance\ benefits\ account|cinema\ allowance\ benefit\ balance|cinema\ allowance\ benefits\ balance|cinema\ allowance\ benefit\ \$2500|cinema\ allowance\ benefits\ \$2500|cinema\ allowance\ benefit\ worth\ \$2500|cinema\ allowance\ benefits\ worth\ \$2500|cinema\ allowance\ benefit\ up\ to\ \$2500|cinema\ allowance\ benefits\ up\ to\ \$2500|cinema\ allowance\ benefit\ \$100|cinema\ allowance\ benefits\ \$100|cinema\ allowance\ benefit\ \$425|cinema\ allowance\ benefits\ \$425|cinema\ allowance\ benefit\ \$475|cinema\ allowance\ benefits\ \$475|cinema\ allowance\ benefit\ each\ month|cinema\ allowance\ benefits\ each\ month|cinema\ allowance\ benefit\ every\ month|cinema\ allowance\ benefits\ every\ month|cinema\ allowance\ benefit\ each\ year|cinema\ allowance\ benefits\ each\ year|cinema\ allowance\ benefit\ every\ year|cinema\ allowance\ benefits\ every\ year|cinema\ allowance\ benefit\ each\ week|cinema\ allowance\ benefits\ each\ week|cinema\ allowance\ benefit\ every\ week|cinema\ allowance\ benefits\ every\ week|cinema\ allowance\ benefit\ each\ day|cinema\ allowance\ benefits\ each\ day|cinema\ allowance\ benefit\ every\ day|cinema\ allowance\ benefits\ every\ day|cinema\ allowance\ benefit\ per\ week|cinema\ allowance\ benefits\ per\ week|cinema\ allowance\ benefit\ per\ day|cinema\ allowance\ benefits\ per\ day|cinema\ allowance\ benefit;|cinema\ allowance\ benefits;|cinema\ allowance\ benefit,|cinema\ allowance\ benefits,|cinema\ allowance\ benefit\ check\ for\ employees|cinema\ allowance\ benefits\ check\ for\ employees|cinema\ allowance\ benefit\ account\ for\ staff|cinema\ allowance\ benefits\ account\ for\ staff|free\ cinema\ allowance\ benefits\ for\ all\ staff|free\ cinema\ allowance\ benefit\ for\ all\ employees|free\ cinema\ allowance\ benefits\ for\ all\ employees|free\ cinema\ allowance\ benefits\ for\ team|free\ cinema\ allowance\ benefit\ for\ volunteers|free\ cinema\ allowance\ benefits\ for\ volunteers|free\ cinema\ allowance\ benefit\ for\ workers|free\ cinema\ allowance\ benefits\ for\ workers|free\ cinema\ allowance\ benefit\ for\ everyone|free\ cinema\ allowance\ benefits\ for\ everyone|free\ cinema\ allowance\ benefit\ for\ team\ members|free\ cinema\ allowance\ benefits\ for\ team\ members|free\ cinema\ allowance\ benefit\ for\ colleagues|free\ cinema\ allowance\ benefits\ for\ colleagues|includes\ cinema\ allowance\ benefit\ for\ staff|includes\ cinema\ allowance\ benefits\ for\ staff|includes\ cinema\ allowance\ benefit\ for\ employees|includes\ cinema\ allowance\ benefits\ for\ employees|includes\ cinema\ allowance\ benefit\ for\ all\ staff|includes\ cinema\ allowance\ benefits\ for\ all\ staff|includes\ cinema\ allowance\ benefit\ for\ all\ employees|includes\ cinema\ allowance\ benefits\ for\ all\ employees|includes\ cinema\ allowance\ benefit\ for\ team|includes\ cinema\ allowance\ benefits\ for\ team|includes\ cinema\ allowance\ benefit\ for\ volunteers|includes\ cinema\ allowance\ benefits\ for\ volunteers|includes\ cinema\ allowance\ benefit\ for\ workers|includes\ cinema\ allowance\ benefits\ for\ workers|includes\ cinema\ allowance\ benefit\ for\ everyone|includes\ cinema\ allowance\ benefits\ for\ everyone|includes\ cinema\ allowance\ benefit\ for\ team\ members|includes\ cinema\ allowance\ benefits\ for\ team\ members|includes\ cinema\ allowance\ benefit\ for\ colleagues|includes\ cinema\ allowance\ benefits\ for\ colleagues|with\ cinema\ allowance\ benefit\ for\ staff|with\ cinema\ allowance\ benefits\ for\ staff|with\ cinema\ allowance\ benefit\ for\ employees|with\ cinema\ allowance\ benefits\ for\ employees|with\ cinema\ allowance\ benefit\ for\ all\ staff|with\ cinema\ allowance\ benefits\ for\ all\ staff|with\ cinema\ allowance\ benefit\ for\ all\ employees|with\ cinema\ allowance\ benefits\ for\ all\ employees|with\ cinema\ allowance\ benefit\ for\ team|with\ cinema\ allowance\ benefits\ for\ team|with\ cinema\ allowance\ benefit\ for\ volunteers|with\ cinema\ allowance\ benefits\ for\ volunteers|with\ cinema\ allowance\ benefit\ for\ workers|with\ cinema\ allowance\ benefits\ for\ workers|with\ cinema\ allowance\ benefit\ for\ everyone|with\ cinema\ allowance\ benefits\ for\ everyone|with\ cinema\ allowance\ benefit\ for\ team\ members|with\ cinema\ allowance\ benefits\ for\ team\ members|with\ cinema\ allowance\ benefit\ for\ colleagues|with\ cinema\ allowance\ benefits\ for\ colleagues|our\ cinema\ allowance\ benefits\ for\ employees|our\ cinema\ allowance\ benefit\ for\ all\ staff|our\ cinema\ allowance\ benefits\ for\ all\ staff|our\ cinema\ allowance\ benefit\ for\ all\ employees|our\ cinema\ allowance\ benefits\ for\ all\ employees|our\ cinema\ allowance\ benefits\ for\ team|our\ cinema\ allowance\ benefit\ for\ volunteers|our\ cinema\ allowance\ benefits\ for\ volunteers|our\ cinema\ allowance\ benefit\ for\ workers|our\ cinema\ allowance\ benefits\ for\ workers|our\ cinema\ allowance\ benefit\ for\ everyone|our\ cinema\ allowance\ benefits\ for\ everyone|our\ cinema\ allowance\ benefit\ for\ team\ members|our\ cinema\ allowance\ benefits\ for\ team\ members|our\ cinema\ allowance\ benefit\ for\ colleagues|our\ cinema\ allowance\ benefits\ for\ colleagues|your\ cinema\ allowance\ benefits\ for\ staff|your\ cinema\ allowance\ benefit\ for\ employees|your\ cinema\ allowance\ benefits\ for\ employees|your\ cinema\ allowance\ benefit\ for\ all\ staff|your\ cinema\ allowance\ benefits\ for\ all\ staff|your\ cinema\ allowance\ benefit\ for\ all\ employees|your\ cinema\ allowance\ benefits\ for\ all\ employees|your\ cinema\ allowance\ benefit\ for\ team|your\ cinema\ allowance\ benefits\ for\ team|your\ cinema\ allowance\ benefit\ for\ volunteers|your\ cinema\ allowance\ benefits\ for\ volunteers|your\ cinema\ allowance\ benefit\ for\ workers|your\ cinema\ allowance\ benefits\ for\ workers|your\ cinema\ allowance\ benefit\ for\ everyone|your\ cinema\ allowance\ benefits\ for\ everyone|your\ cinema\ allowance\ benefit\ for\ team\ members|your\ cinema\ allowance\ benefits\ for\ team\ members|your\ cinema\ allowance\ benefit\ for\ colleagues|your\ cinema\ allowance\ benefits\ for\ colleagues|cinema\ allowance\ benefit\ for\ widows|cinema\ allowance\ benefits\ for\ widows|cinema\ allowance\ benefit\ for\ widowers|cinema\ allowance\ benefits\ for\ widowers|cinema\ allowance\ benefit\ for\ orphans|cinema\ allowance\ benefits\ for\ orphans|cinema\ allowance\ benefit\ for\ foster\ parents|cinema\ allowance\ benefits\ for\ foster\ parents|cinema\ allowance\ benefit\ for\ single\ parents|cinema\ allowance\ benefits\ for\ single\ parents|cinema\ allowance\ benefit\ for\ new\ parents|cinema\ allowance\ benefits\ for\ new\ parents|cinema\ allowance\ benefit\ for\ expecting\ mothers|cinema\ allowance\ benefits\ for\ expecting\ mothers|cinema\ allowance\ benefit\ for\ pregnant\ women|cinema\ allowance\ benefits\ for\ pregnant\ women|cinema\ allowance\ benefit\ helpline|cinema\ allowance\ benefits\ helpline|cinema\ allowance\ benefit\ hotline|cinema\ allowance\ benefits\ hotline|cinema\ allowance\ benefit\ center|cinema\ allowance\ benefits\ center|cinema\ allowance\ benefit\ centre|cinema\ allowance\ benefits\ centre|cinema\ allowance\ benefit\ office|cinema\ allowance\ benefits\ office|cinema\ allowance\ benefit\ desk|cinema\ allowance\ benefits\ desk|cinema\ allowance\ benefit\ line|cinema\ allowance\ benefits\ line|cinema\ allowance\ benefit\ \$3000|cinema\ allowance\ benefits\ \$3000|cinema\ allowance\ benefit\ worth\ \$3000|cinema\ allowance\ benefits\ worth\ \$3000|cinema\ allowance\ benefit\ up\ to\ \$3000|cinema\ allowance\ benefits\ up\ to\ \$3000|cinema\ allowance\ benefit\ \$525|cinema\ allowance\ benefits\ \$525|cinema\ allowance\ benefit\ \$575|cinema\ allowance\ benefits\ \$575|cinema\ allowance\ benefit\ twice\ a\ month|cinema\ allowance\ benefits\ twice\ a\ month|cinema\ allowance\ benefit\ twice\ a\ year|cinema\ allowance\ benefits\ twice\ a\ year|cinema\ allowance\ benefit\ once\ a\ month|cinema\ allowance\ benefits\ once\ a\ month|cinema\ allowance\ benefit\ once\ a\ year|cinema\ allowance\ benefits\ once\ a\ year|cinema\ allowance\ benefit\.\.|cinema\ allowance\ benefits\.\.)[.!)]?$/.test(x));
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
