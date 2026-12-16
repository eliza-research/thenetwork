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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:polo\ allowance\ benefit|polo\ allowance\ benefit\ program|polo\ allowance\ provided\ benefit|polo\ allowance\ allowance\ benefit|polo\ allowance\ stipend\ benefit|polo\ allowance\ coverage\ benefit|polo\ allowance\ perk\ benefit\ program|polo\ allowance\ access\ benefit\ program|polo\ allowance\ benefit\ provided|employee\ polo\ allowance\ benefit|polo\ allowance\ benefit\ program\ provided|polo\ allowance\ benefits|polo\ allowance\ benefit\ included|polo\ allowance\ benefit\ package|includes\ polo\ allowance\ benefit|free\ polo\ allowance\ benefit|polo\ allowance\ benefit\-program|polo\-allowance\ benefit\-program|polo\ allowance\ benefit\ plan|polo\ allowance\ benefit\ offered|polo\ allowance\ benefits\ program|polo\ allowance\-benefit|polo\-allowance\ benefit|polo\-allowance\-benefit|polo\ allowance\-benefit\ program|polo\ allowance\ benefits\ package|employee\ polo\ allowance\ benefits|polo\ allowance\ benefits\ included|polo\-allowance\ benefits|polo\ allowance\ benefits\ plan|polo\ allowance\ benefits\ offered|includes\ polo\ allowance\ benefits|free\ polo\ allowance\ benefits|a\ polo\ allowance\ benefit|the\ polo\ allowance\ benefit|\(polo\ allowance\ benefit\)|polo\ allowance\ benefit\?|polo\ allowance\ benefit:|polo\ allowance\ benefits\ program\ provided|polo–allowance\ benefit|a\ polo\ allowance\ benefits|the\ polo\ allowance\ benefits|free\ polo\ allowance\ benefits\ program|includes\ polo\ allowance\ benefit\ program|free\ polo\ allowance\ benefit\ program|polo\ allowance\ benefit\ available|polo\ allowance\ benefits\ available|employee\ polo\ allowance\ benefits\ program|our\ polo\ allowance\ benefit|with\ polo\ allowance\ benefit|polo\ allowance–benefit|polo\ allowance\ benefit\ for\ employees|polo\ allowance\ benefits\ for\ employees|polo\ allowance\ benefit\ for\ all\ employees|polo\ allowance\ benefit\ for\ staff|polo\ allowance\ benefits\ for\ staff|polo\ allowance\ benefit\ for\ all\ staff|polo\ allowance\ benefits\ for\ all\ staff|polo—allowance\ benefit|polo\ allowance—benefit|polo—allowance\ benefits|polo\ allowance—benefits|polo–allowance\ benefits|polo\ allowance–benefits|polo\ allowance\-benefits|polo\-allowance\-benefits|polo\ allowance\-benefits\ program|polo\-allowance\ benefits\ program|polo\ allowance\ benefits\ for\ all\ employees|polo\-allowance\ benefit\ program|polo\-allowance\ benefit\ plan|polo\-allowance\ benefits\ plan|polo\ allowance\ benefit\ programs|polo\ allowance\ benefits\ programs|polo\ allowance\ benefits\-program|polo–allowance\ benefit\ program|polo—allowance\ benefit\ program|a\ polo\ allowance\ benefit\ program|the\ polo\ allowance\ benefit\ program|a\ polo\ allowance\ benefits\ program|polo–allowance–benefit|polo–allowance–benefits|polo—allowance—benefit|polo\ allowance\ benefit\ for\ team|polo\ allowance\ benefits\ for\ team|polo\ allowance\ benefit\ for\ the\ team|polo\ allowance\ benefits\ for\ the\ team|including\ polo\ allowance\ benefit|including\ polo\ allowance\ benefits|includes\ a\ polo\ allowance\ benefit|includes\ the\ polo\ allowance\ benefit|including\ a\ polo\ allowance\ benefit|including\ the\ polo\ allowance\ benefit|your\ polo\ allowance\ benefit|polo\ allowance\ benefit\ packages|polo\ allowance\ benefit\ plans|polo\ allowance\ benefits\ packages|polo\ allowance\ benefits\ plans|polo\ allowance\ benefit\ for\ everyone|polo\ allowance\ benefits\ for\ everyone|polo\ allowance\ benefit\ for\ members|polo\ allowance\ benefit\ for\ workers|polo—allowance—benefits|polo\ allowance\ benefit\ for\ team\ members|polo\ allowance\ benefits\ for\ team\ members|polo\ allowance\ benefit\ for\ colleagues|polo\ allowance\ benefits\ for\ colleagues|polo\ allowance\ benefit\ for\ teammates|polo\ allowance\ benefits\ for\ teammates|polo\ allowance\ benefits\ for\ workers|polo\ allowance\ benefit\ for\ all\ workers|polo\ allowance\ benefit\ for\ personnel|polo\ allowance\ benefits\ for\ personnel|polo\ allowance\ benefits\ for\ all\ workers|polo\ allowance\ benefit\ for\ all\ teammates|polo\ allowance\ benefit\ for\ all\ personnel|polo\ allowance\ benefits\ for\ all\ members|polo\ allowance\ benefit\ for\ all\ members|polo\ allowance\ benefit\ program\ for\ employees|polo\ allowance\ benefits\ program\ for\ employees|polo\ allowance\ benefit\ plan\ for\ staff|polo\ allowance\ benefits\ plan\ for\ staff|polo\ allowance\ benefit\ program\ for\ staff|polo\ allowance\ benefit\ plan\ for\ employees|polo\ allowance\ benefits\ program\ for\ staff|polo\ allowance\ benefits\ plan\ for\ employees|polo\ allowance\ benefit\ for\ our\ staff|polo\ allowance\ benefits\ for\ our\ staff|polo\ allowance\ benefit\ for\ our\ team|polo\ allowance\ benefits\ for\ our\ team|polo\ allowance\ benefit\ for\ our\ employees|employee\ polo\ allowance\ benefit\ program|employee\ polo\ allowance\ benefit\ plan|employees\ polo\ allowance\ benefit\ program|staff\ polo\ allowance\ benefit\ program|monthly\ polo\ allowance\ benefit|monthly\ polo\ allowance\ benefits|monthly\ polo\ allowance\ benefit\ program|monthly\ polo\ allowance\ benefits\ program|monthly\ polo\ allowance\ benefit\ plan|monthly\ polo\ allowance\ benefits\ plan|free\ polo\ allowance\ benefit\ plan|free\ polo\ allowance\ benefits\ plan|polo\ allowance\ benefit\ plan\ provided|polo\ allowance\ benefits\ plan\ provided|polo\ allowance\ benefit\ package\ provided|our\ polo\ allowance\ benefits|polo\-allowance\ benefit\ for\ staff|polo\-allowance\ benefits\ for\ staff|polo\-allowance\ benefit\ for\ employees|polo\-allowance\ benefit\ for\ team|polo\-allowance\ benefit\ for\ all\ employees|polo\-allowance\ benefit\ for\ all\ staff|polo\ allowance\ benefit\ for\ contractors|polo\ allowance\ benefits\ for\ contractors|polo\ allowance\ benefit\ scheme|polo\ allowance\ benefits\ scheme|a\ polo\-allowance\-benefit|a\ polo\-allowance\ benefit|a\ polo\ allowance\-benefit|the\ polo\-allowance\-benefit|the\ polo\-allowance\ benefits|the\ polo\ allowance\-benefits|the\ polo\-allowance\-benefits|polo\-allowance\ benefits\ programs|polo\-allowance\-benefits\ programs|polo\ allowance\-benefits\ programs|annual\ polo\ allowance\ benefit|annual\ polo\ allowance\ benefits|annual\ polo\ allowance\ benefit\ program|annual\ polo\ allowance\ benefit\ plan|polo\ allowance\ benefit\ for\ interns|polo\ allowance\ benefits\ for\ interns|polo\ allowance\ benefit\ program\ for\ interns|generous\ polo\ allowance\ benefit|generous\ polo\ allowance\ benefits|polo\ allowance\ benefit\ for\ you|polo\ allowance\ benefits\ for\ you|with\ a\ polo\ allowance\ benefit|with\ a\ polo\ allowance\ benefits|polo\ allowance\ benefit\ program\ for\ team|polo\ allowance\ benefits\ program\ for\ team|polo\ allowance\ benefit\ plan\ for\ team|polo\ allowance\ benefits\ plan\ for\ team|polo\ allowance\ benefit\ program\ for\ the\ team|polo\ allowance\ benefit\ plan\ for\ the\ team|polo\ allowance\ benefit\ program\ for\ our\ team|polo\ allowance\ benefit\ plan\ for\ our\ team|polo\ allowance\ benefit\ package\ for\ team|polo\ allowance\ benefits\ package\ for\ team|polo\ allowance\ benefit\ programs\ for\ team|polo\ allowance\ benefit\ plans\ for\ team|polo\ allowance\ benefit\ for\ new\ hires|polo\ allowance\ benefits\ for\ new\ hires|polo\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ polo\ allowance\ benefit|quarterly\ polo\ allowance\ benefits|quarterly\ polo\ allowance\ benefit\ program|quarterly\ polo\ allowance\ benefit\ plan|polo\ allowances\ benefit|polo\ allowances\ benefits|polo\ allowance\ benefit\ monthly|polo\ allowance\ benefits\ monthly|wellness\ polo\ allowance\ benefit|polo\ allowance\ benefit\.\.\.|polo\ allowance\ benefit\ program\ for\ all\ employees|polo\ allowance\ benefit\ plan\ for\ all\ staff|polo\ allowance\ benefit\ package\ for\ employees|polo\ allowance\ benefit\ program\ for\ contractors|polo\ allowance\ benefit\ scheme\ for\ employees|polo\ allowance\ benefit\ for\ all\ team\ members|polo\ allowance\ benefit\ available\ for\ employees|polo\ allowance\ benefit\ included\ for\ staff|polo\ allowance\ benefit\ stipend|polo\ allowance\ benefit\ of\ \$100|polo\ allowance\ benefits\ program\ for\ all\ employees|polo\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ polo\ allowance\ benefit|free\ monthly\ polo\ allowance\ benefits|monthly\ free\ polo\ allowance\ benefit|free\ weekly\ polo\ allowance\ benefit|free\ annual\ polo\ allowance\ benefit|free\ quarterly\ polo\ allowance\ benefit|weekly\ polo\ allowance\ benefit|weekly\ polo\ allowance\ benefits|daily\ polo\ allowance\ benefit|daily\ polo\ allowance\ benefits|generous\ polo\ allowance\ benefit\ program|generous\ polo\ allowance\ benefits\ program|generous\ polo\ allowance\ benefit\ plan|generous\ polo\ allowance\ benefit\ package|monthly\ polo\ allowance\ benefit\ package|monthly\ polo\ allowance\ benefits\ package|annual\ polo\ allowance\ benefit\ package|quarterly\ polo\ allowance\ benefit\ package|weekly\ polo\ allowance\ benefit\ package|monthly\ polo\ allowance\ stipend\ benefit|polo\ allowance\ benefit\ entitlement|polo\ allowance\ benefits\ entitlement|polo\ allowance\ benefit\ offer|polo\ allowance\ benefits\ offer|polo\ allowance\ benefit\ perk|polo\ allowance\ benefits\ perk|polo\ allowance\ benefit\ available\ for\ staff|polo\ allowance\ benefit\ \(included\)|polo\ allowance\ benefits\ \(included\)|free\ polo\ allowance\ benefit\ for\ staff|free\ polo\ allowance\ benefits\ for\ staff|free\ polo\ allowance\ benefit\ for\ employees|free\ polo\ allowance\ benefits\ for\ employees|free\ polo\ allowance\ benefit\ for\ team|free\ polo\ allowance\ benefit\ for\ all\ staff|free\ polo\ allowance\ benefit\ for\ our\ staff|free\ polo\ allowance\ benefit\ for\ our\ team|our\ polo\ allowance\ benefit\ program|our\ polo\ allowance\ benefits\ program|our\ polo\ allowance\ benefit\ plan|our\ polo\ allowance\ benefits\ plan|our\ polo\ allowance\ benefit\ package|our\ polo\ allowance\ benefits\ package|your\ polo\ allowance\ benefit\ program|your\ polo\ allowance\ benefit\ plan|polo\ allowance\ benefit\ for\ remote\ staff|polo\ allowance\ benefits\ for\ remote\ staff|polo\ allowance\ benefit\ for\ remote\ employees|polo\ allowance\ benefits\ for\ remote\ employees|polo\ allowance\ benefit\ for\ remote\ team|polo\ allowance\ benefit\ for\ remote\ workers|polo\ allowance\ benefit\ for\ remote\ team\ members|remote\ polo\ allowance\ benefit|remote\ polo\ allowance\ benefits|remote\ polo\ allowance\ benefit\ program|polo\ allowance\ benefit\ for\ hybrid\ staff|polo\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ polo\ allowance\ benefit|polo\ allowance\ benefit\ for\ on\-site\ staff|staff\ polo\ allowance\ benefit|staff\ polo\ allowance\ benefits|polo\ allowance\ benefit\ schemes|polo\ allowance\ benefits\ schemes|polo\ allowance\ benefit\ of\ \$50|polo\ allowance\ benefits\ of\ \$50|polo\ allowance\ benefit\ of\ \$25|polo\ allowance\ benefit\ of\ \$200|monthly\ free\ polo\ allowance\ benefits|free\ monthly\ polo\ allowance\ benefit\ program|with\ polo\ allowance\ benefits|with\ the\ polo\ allowance\ benefit|with\ the\ polo\ allowance\ benefits|our\ polo\ allowance\ benefit\ for\ staff|our\ polo\ allowance\ benefits\ for\ staff|our\ polo\ allowance\ benefit\ for\ employees|our\ polo\ allowance\ benefit\ for\ team|your\ polo\ allowance\ benefit\ for\ staff|polo\ allowance\ benefits\ provided|polo\ allowance\ benefit\ provided\ for\ staff|weekly\ polo\ allowance\ benefit\ program|weekly\ polo\ allowance\ benefits\ program|weekly\ polo\ allowance\ benefit\ plan|daily\ polo\ allowance\ benefit\ program|polo\ allowance\ benefit\ for\ part\-timers|polo\ allowance\ benefits\ for\ part\-timers|polo\ allowance\ benefit\ for\ part\-time\ staff|polo\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ polo\ allowance\ benefit|complimentary\ polo\ allowance\ benefits|polo\ allowance\ benefit\ for\ vendors|polo\ allowance\ benefits\ for\ vendors|polo\ allowance\ benefit\ onsite|polo\ allowance\ benefits\ onsite|polo\ allowance\ benefit\ on\-site|polo\ allowance\ benefit\ for\ seasonal\ staff|polo\ allowance\ benefits\ for\ seasonal\ staff|polo\ allowance\ benefit\ for\ temporary\ staff|polo\ allowance\ benefits\ for\ temporary\ staff|polo\ allowance\ benefit\ for\ contract\ staff|polo\ allowance\ benefits\ for\ contract\ staff|polo\ allowance\ benefits\ for\ on\-site\ staff|polo\ allowance\ benefits\ for\ on\-site\ employees|polo\ allowance\ benefits\ for\ hybrid\ staff|polo\ allowance\ benefits\ for\ hybrid\ employees|polo\ allowance\ benefit\ for\ hybrid\ team|polo\ allowance\ benefits\ for\ hybrid\ team|polo\ allowance\ benefits\ for\ remote\ workers|polo\ allowance\ benefit\ for\ on\-site\ team|polo\ allowance\ benefits\ for\ on\-site\ team|polo\ allowance\ benefit\ for\ on\-site\ workers|polo\ allowance\ benefits\ for\ on\-site\ workers|polo\ allowance\ benefit\ included\ for\ everyone|polo\ allowance\ benefits\ included\ for\ everyone|polo\ allowance\ benefit\ \(free\)|polo\ allowance\ benefits\ \(free\)|polo\ allowance\ benefit\ for\ seasonal\ employees|polo\ allowance\ benefit\ for\ temporary\ employees|seasonal\ polo\ allowance\ benefit|temporary\ polo\ allowance\ benefit|polo\ allowance\ benefit\ for\ seasonal\ workers|polo\ allowance\ benefits\ for\ seasonal\ workers|polo\ allowance\ benefit\ for\ contract\ workers|polo\ allowance\ benefits\ for\ contract\ workers|polo\ allowance\ benefit\ for\ hybrid\ workers|polo\ allowance\ benefits\ for\ hybrid\ workers|polo\ allowance\ benefit\ options|polo\ allowance\ benefits\ options|polo\ allowance\ benefit\ option|polo\ allowance\ benefit\ for\ volunteers|polo\ allowance\ benefits\ for\ volunteers|polo\ allowance\ benefits\?|polo\ allowance\ benefits:|polo\ allowance\ benefits\.|polo\ allowance\ benefits!|polo\ allowance\ benefits\)|polo\ allowance\ benefit\ included\ for\ all|employees\ polo\ allowance\ benefit|employees\ polo\ allowance\ benefits|a\ polo\ allowance\ benefit\ for\ employees|a\ polo\ allowance\ benefit\ for\ staff|the\ polo\ allowance\ benefit\ for\ employees|the\ polo\ allowance\ benefit\ for\ staff|polo\ allowance\ benefit\ for\ the\ whole\ team|polo\ allowance\ benefits\ for\ the\ whole\ team|polo\ allowance\ benefit\ for\ everybody|polo\ allowance\ benefits\ for\ everybody|paid\ polo\ allowance\ benefit|paid\ polo\ allowance\ benefits|polo\ allowance\ benefit\ reimbursement|polo\ allowance\ benefits\ reimbursement|polo\ allowance\ benefit\ for\ new\ staff|polo\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ polo\ allowance\ benefit|includes\ generous\ polo\ allowance\ benefit|polo\ allowance\ benefit\ for\ new\ employees|polo\ allowance\ benefits\ for\ new\ employees|polo\ allowance\ benefit\ for\ all|polo\ allowance\ benefits\ for\ all|polo\ allowance\ benefit\ for\ the\ staff|polo\ allowance\ benefits\ for\ the\ staff|polo\ allowance\ benefit\ for\ the\ employees|polo\ allowance\ benefits\ for\ the\ employees|polo\ allowance\ benefit\ for\ people|polo\ allowance\ benefits\ for\ people|polo\ allowance\ benefit\ for\ the\ office|polo\ allowance\ benefits\ for\ the\ office|offers\ polo\ allowance\ benefit|offers\ polo\ allowance\ benefits|polo\ allowance\ benefit\ at\ no\ cost|polo\ allowance\ benefits\ at\ no\ cost|polo\ allowance\ benefit\ annually|polo\ allowance\ benefits\ annually|polo\ allowance\ benefit\ yearly|polo\ allowance\ benefits\ yearly|polo\ allowance\ benefit\ for\ staff\ members|polo\ allowance\ benefits\ for\ staff\ members|polo\ allowance\ benefit\ of\ \$75|polo\ allowance\ benefit\ of\ \$150|polo\ allowance\ benefit\ of\ \$1000|yearly\ polo\ allowance\ benefit|yearly\ polo\ allowance\ benefits|we\ offer\ a\ polo\ allowance\ benefit|we\ offer\ polo\ allowance\ benefit|polo\ allowance\ benefit\ applies|polo\ allowance\ benefits\ apply|polo\ allowance\ benefit\ eligibility|polo\ allowance\ benefits\ eligibility|polo\ allowance\ benefit\ for\ freelancers|polo\ allowance\ benefits\ for\ freelancers|polo\ allowance\ benefit\ for\ gig\ workers|polo\ allowance\ benefit\ for\ shift\ workers|polo\ allowance\ benefit\ for\ night\ staff|polo\ allowance\ benefit\ for\ weekend\ staff|polo\ allowance\ benefit\ for\ hourly\ staff|polo\ allowance\ benefit\ for\ managers|polo\ allowance\ benefit\ for\ directors|polo\ allowance\ benefit\ for\ drivers|polo\ allowance\ benefit\ for\ nurses|polo\ allowance\ benefit\ for\ trainees|polo\ allowance\ benefit\ for\ part\-time\ workers|polo\ allowance\ benefits\ for\ part\-time\ workers|polo\ allowance\ benefit\ for\ full\-time\ workers|polo\ allowance\ benefits\ for\ full\-time\ workers|polo\ allowance\ benefit\ for\ our\ contractors|polo\ allowance\ benefits\ for\ our\ contractors|polo\ allowance\ benefit\ of\ \$250|polo\ allowance\ benefit\ of\ \$300|polo\ allowance\ benefit\ worth\ \$100|polo\ allowance\ benefit\ worth\ \$500|polo\ allowance\ benefit\ up\ to\ \$100|polo\ allowance\ benefits\ up\ to\ \$100|polo\ allowance\ benefit\ \(monthly\)|polo\ allowance\ benefits\ \(monthly\)|polo\ allowance\ benefit\ \(remote\)|polo\ allowance\ benefit\ \(for\ employees\)|polo\ allowance\ benefit\ subsidy|polo\ allowance\ benefit\ discount|polo\ allowance\ benefit\ voucher|subsidized\ polo\ allowance\ benefit|subsidized\ polo\ allowance\ benefits|company\ polo\ allowance\ benefit|company\ polo\ allowance\ benefits|polo\ allowance\ benefit\ –\ program|polo\ allowance\ benefit\ –\ included|polo\ allowance\ benefit!!|polo\ allowance\ benefits!!|polo\ allowance\ benefit!\?|polo\ allowance\ benefit\ for\ students|polo\ allowance\ benefits\ for\ students|polo\ allowance\ benefit\ for\ learners|polo\ allowance\ benefits\ for\ learners|polo\ allowance\ benefit\ for\ pupils|polo\ allowance\ benefit\ for\ teachers|polo\ allowance\ benefit\ for\ parents|polo\ allowance\ benefit\ for\ graduates|polo\ allowance\ benefit\ for\ alumni|polo\ allowance\ benefit\ for\ a\ student|student\ polo\ allowance\ benefit|student\ polo\ allowance\ benefits|polo\ allowance\ benefit\ credit|polo\ allowance\ benefits\ credit|polo\ allowance\ benefit\ credits|polo\ allowance\ benefit\ worth\ \$250|polo\ allowance\ benefits\ worth\ \$250|polo\ allowance\ benefit\ worth\ \$50|polo\ allowance\ benefit\ worth\ \$200|polo\ allowance\ benefit\ worth\ \$75|polo\ allowance\ benefit\ worth\ \$150|polo\ allowance\ benefit\ of\ \$500|polo\ allowance\ benefits\ of\ \$500|polo\ allowance\ benefit\ up\ to\ \$250|polo\ allowance\ benefits\ up\ to\ \$250|polo\ allowance\ benefit\ allowance|polo\ allowance\ benefits\ allowance|polo\ allowance\ benefit\ cashback|polo\ allowance\ benefit\ rebate|polo\ allowance\ benefit\ refund|polo\ allowance\ benefit\-programs|polo\ allowance\ benefits\-programs|polo\ allowance\ benefit\-plans|polo\ allowance\ benefit\-packages|polo\ allowance\ benefit–program|polo\ allowance\ benefit–programs|polo\ allowance\ benefit–plan|polo\ allowance\ benefit–plans|polo\ allowance\ benefit–package|polo\ allowance\ benefit–packages|polo\ allowance\ benefits–program|polo\ allowance\ benefits–programs|polo\ allowance\ benefit—program|polo\ allowance\ benefit—programs|polo\ allowance\ benefit—plan|polo\ allowance\ benefit—package|polo\ allowance\ benefit\ \(staff\)|polo\ allowance\ benefits\ \(staff\)|polo\ allowance\ benefit\ \(employees\)|polo\ allowance\ benefit\ \(team\)|polo\ allowance\ benefit\ \(all\ staff\)|polo\ allowance\ benefit\ \(everyone\)|polo\ allowance\ benefit\ \(for\ staff\)|no\ polo\ allowance\ benefit|no\ polo\ allowance\ benefits|polo\ allowance\ benefit\ policy|polo\ allowance\ benefits\ policy|polo\ allowance\ benefit\ policies|polo\ allowance\ benefits–plan|polo\ allowance\ benefits–plans|polo\ allowance\ benefits–package|polo\ allowance\ benefits–packages|polo\ allowance\ benefits—program|polo\ allowance\ benefits—programs|polo\ allowance\ benefits—plan|polo\ allowance\ benefits—plans|polo\ allowance\ benefits—package|polo\ allowance\ benefits—packages|polo\ allowance\ benefit—plans|polo\ allowance\ benefit—packages|polo\ allowance\ benefit\-perk|polo\ allowance\ benefit\-perks|polo\ allowance\ benefits\-perk|polo\ allowance\ benefit\-scheme|polo\ allowance\ benefit\-schemes|polo\ allowance\ benefit\-option|polo\ allowance\ benefit\-options|polo\ allowance\ benefit\-policy|polo\ allowance\ benefit\-policies|polo\ allowance\ benefit\-entitlement|polo\ allowance\ benefit\-reimbursement|polo\ allowance\ benefit\-stipend|polo\ allowance\ benefit\-allowance|a\ polo\ allowance\ benefit\ plan|a\ polo\ allowance\ benefit\ plans|a\ polo\ allowance\ benefit\ package|a\ polo\ allowance\ benefit\ packages|a\ polo\ allowance\ benefits\ plan|a\ polo\ allowance\ benefits\ package|a\ polo\ allowance\ benefit\ perk|a\ polo\ allowance\ benefit\ scheme|a\ polo\ allowance\ benefit\ policy|the\ polo\ allowance\ benefit\ plan|the\ polo\ allowance\ benefit\ package|the\ polo\ allowance\ benefits\ plan|the\ polo\ allowance\ benefits\ package|the\ polo\ allowance\ benefit\ perk|the\ polo\ allowance\ benefit\ scheme|polo\ allowance\ benefit\ today|polo\ allowance\ benefits\ today|polo\ allowance\ benefit\ now|polo\ allowance\ benefits\ now|polo\ allowance\ benefit\ plan\ today|polo\ allowance\ benefit\ program\ today|polo\ allowance\ benefit\ of\ \$400|polo\ allowance\ benefits\ of\ \$400|polo\ allowance\ benefit\ worth\ \$400|polo\ allowance\ benefits\ worth\ \$400|polo\ allowance\ benefit\ up\ to\ \$400|polo\ allowance\ benefits\ up\ to\ \$400|polo\ allowance\ benefit\ of\ \$600|polo\ allowance\ benefits\ of\ \$600|polo\ allowance\ benefit\ worth\ \$600|polo\ allowance\ benefits\ worth\ \$600|polo\ allowance\ benefit\ up\ to\ \$600|polo\ allowance\ benefits\ up\ to\ \$600|polo\ allowance\ benefit\ of\ \$800|polo\ allowance\ benefits\ of\ \$800|polo\ allowance\ benefit\ worth\ \$800|polo\ allowance\ benefits\ worth\ \$800|polo\ allowance\ benefit\ up\ to\ \$800|polo\ allowance\ benefits\ up\ to\ \$800|polo\ allowance\ benefit\ for\ dads|polo\ allowance\ benefits\ for\ dads|polo\ allowance\ benefit\ for\ fathers|polo\ allowance\ benefits\ for\ fathers|polo\ allowance\ benefits\ for\ parents|polo\ allowance\ benefit\ for\ crew|polo\ allowance\ benefits\ for\ crew|polo\ allowance\ benefit\ for\ aides|polo\ allowance\ benefits\ for\ aides|polo\ allowance\ benefit\ for\ temps|polo\ allowance\ benefits\ for\ temps|polo\ allowance\ benefit\ for\ helpers|polo\ allowance\ benefits\ for\ helpers|polo\ allowance\ benefit\ for\ apprentices|polo\ allowance\ benefits\ for\ apprentices|polo\ allowance\ benefit\ for\ applicants|polo\ allowance\ benefits\ for\ applicants|polo\ allowance\ benefit\ for\ candidates|polo\ allowance\ benefits\ for\ candidates|polo\ allowance\ benefit\ for\ executives|polo\ allowance\ benefits\ for\ executives|polo\ allowance\ benefit\ bonus|polo\ allowance\ benefits\ bonus|polo\ allowance\ benefit\ grant|polo\ allowance\ benefits\ grant|polo\ allowance\ benefit\ points|polo\ allowance\ benefits\ points|polo\ allowance\ benefit\ reward|polo\ allowance\ benefits\ reward|polo\ allowance\ benefit\ coverage|polo\ allowance\ benefits\ coverage|polo\ allowance\ benefit\ fund|polo\ allowance\ benefits\ fund|polo\ allowance\ benefit\ support|polo\ allowance\ benefits\ support|additional\ polo\ allowance\ benefit|additional\ polo\ allowance\ benefits|extra\ polo\ allowance\ benefit|extra\ polo\ allowance\ benefits|polo\ allowance\ benefit\ \$400|polo\ allowance\ benefits\ \$400|polo\ allowance\ benefit\ \$600|polo\ allowance\ benefits\ \$600|polo\ allowance\ benefit\ \$800|polo\ allowance\ benefits\ \$800|polo\ allowance\ benefit\ \$900|polo\ allowance\ benefits\ \$900|polo\ allowance\ benefit\ of\ \$900|polo\ allowance\ benefits\ of\ \$900|polo\ allowance\ benefit\ worth\ \$900|polo\ allowance\ benefits\ worth\ \$900|polo\ allowance\ benefit\ up\ to\ \$900|polo\ allowance\ benefits\ up\ to\ \$900|polo\ allowance\ benefit\ for\ moms|polo\ allowance\ benefits\ for\ moms|polo\ allowance\ benefit\ for\ mothers|polo\ allowance\ benefits\ for\ mothers|polo\ allowance\ benefit\ for\ kids|polo\ allowance\ benefits\ for\ kids|polo\ allowance\ benefit\ for\ children|polo\ allowance\ benefits\ for\ children|polo\ allowance\ benefit\ for\ seniors|polo\ allowance\ benefits\ for\ seniors|polo\ allowance\ benefit\ for\ retirees|polo\ allowance\ benefits\ for\ retirees|polo\ allowance\ benefit\ for\ veterans|polo\ allowance\ benefits\ for\ veterans|polo\ allowance\ benefit\ for\ spouses|polo\ allowance\ benefits\ for\ spouses|polo\ allowance\ benefit\ for\ partners|polo\ allowance\ benefits\ for\ partners|polo\ allowance\ benefit\ for\ families|polo\ allowance\ benefits\ for\ families|polo\ allowance\ benefit\ for\ dependents|polo\ allowance\ benefits\ for\ dependents|polo\ allowance\ benefit\ card|polo\ allowance\ benefits\ card|polo\ allowance\ benefit\ pass|polo\ allowance\ benefits\ pass|polo\ allowance\ benefit\ access|polo\ allowance\ benefits\ access|polo\ allowance\ benefit\ entry|polo\ allowance\ benefits\ entry|polo\ allowance\ benefit\ \$1000|polo\ allowance\ benefits\ \$1000|polo\ allowance\ benefit\ worth\ \$1000|polo\ allowance\ benefits\ worth\ \$1000|polo\ allowance\ benefit\ up\ to\ \$1000|polo\ allowance\ benefits\ up\ to\ \$1000|polo\ allowance\ benefit\ \$125|polo\ allowance\ benefits\ \$125|polo\ allowance\ benefit\ \$175|polo\ allowance\ benefits\ \$175|polo\ allowance\ benefit\ for\ grandparents|polo\ allowance\ benefits\ for\ grandparents|polo\ allowance\ benefit\ for\ toddlers|polo\ allowance\ benefits\ for\ toddlers|polo\ allowance\ benefit\ for\ infants|polo\ allowance\ benefits\ for\ infants|polo\ allowance\ benefit\ for\ babies|polo\ allowance\ benefits\ for\ babies|polo\ allowance\ benefit\ for\ teens|polo\ allowance\ benefits\ for\ teens|polo\ allowance\ benefit\ for\ teenagers|polo\ allowance\ benefits\ for\ teenagers|polo\ allowance\ benefit\ for\ adults|polo\ allowance\ benefits\ for\ adults|polo\ allowance\ benefit\ for\ women|polo\ allowance\ benefits\ for\ women|polo\ allowance\ benefit\ for\ men|polo\ allowance\ benefits\ for\ men|polo\ allowance\ benefit\ for\ girls|polo\ allowance\ benefits\ for\ girls|polo\ allowance\ benefit\ for\ boys|polo\ allowance\ benefits\ for\ boys|polo\ allowance\ benefit\ ticket|polo\ allowance\ benefits\ ticket|polo\ allowance\ benefits\ voucher|polo\ allowance\ benefit\ membership|polo\ allowance\ benefits\ membership|polo\ allowance\ benefit\ subscription|polo\ allowance\ benefits\ subscription|polo\ allowance\ benefit\ \$1500|polo\ allowance\ benefits\ \$1500|polo\ allowance\ benefit\ worth\ \$1500|polo\ allowance\ benefits\ worth\ \$1500|polo\ allowance\ benefit\ up\ to\ \$1500|polo\ allowance\ benefits\ up\ to\ \$1500|polo\ allowance\ benefit\ \$225|polo\ allowance\ benefits\ \$225|polo\ allowance\ benefit\ \$275|polo\ allowance\ benefits\ \$275|polo\ allowance\ benefit\ is\ included|polo\ allowance\ benefits\ are\ included|polo\ allowance\ benefit\ is\ provided|polo\ allowance\ benefits\ are\ provided|polo\ allowance\ benefit\ \-\ included|polo\ allowance\ benefits\ \-\ included|polo\ allowance\ benefit\ \-\ provided|polo\ allowance\ benefits\ \-\ provided|a\ monthly\ polo\ allowance\ benefit|a\ monthly\ polo\ allowance\ benefits|the\ monthly\ polo\ allowance\ benefit|polo\ allowance\ benefit\ per\ month|polo\ allowance\ benefits\ per\ month|polo\ allowance\ benefit\ per\ year|polo\ allowance\ benefits\ per\ year|polo\ allowance\ benefit\ \(worth\ \$100\)|polo\ allowance\ benefits\ \(worth\ \$100\)|polo\ allowance\ benefit\ \&\ more|polo\ allowance\ benefits\ \&\ more|polo\ allowance\ benefit\ from\ day\ one|polo\ allowance\ benefits\ from\ day\ one|polo\ allowance\ benefit\ for\ every\ employee|polo\ allowance\ benefits\ for\ every\ employee|polo\ allowance\ benefit\ for\ each\ employee|polo\ allowance\ benefits\ for\ each\ employee|polo\ allowance\ benefit\ for\ every\ worker|polo\ allowance\ benefits\ for\ every\ worker|polo\ allowance\ benefit\ for\ each\ worker|polo\ allowance\ benefits\ for\ each\ worker|polo\ allowance\ benefit\ for\ employee|polo\ allowance\ benefits\ for\ employee|polo\ allowance\ benefit\ for\ worker|polo\ allowance\ benefits\ for\ worker|polo\ allowance\ benefit\ for\ all\ the\ staff|polo\ allowance\ benefits\ for\ all\ the\ staff|polo\ allowance\ benefit\ for\ all\ the\ employees|polo\ allowance\ benefits\ for\ all\ the\ employees|polo\ allowance\ benefit\ perks|polo\ allowance\ benefits\ perks|polo\ allowance\ benefit\ weekly|polo\ allowance\ benefits\ weekly|polo\ allowance\ benefit\ \$700|polo\ allowance\ benefits\ \$700|polo\ allowance\ benefit\ \$500|polo\ allowance\ benefits\ \$500|polo\ allowance\ benefit\ worth\ \$950|polo\ allowance\ benefits\ worth\ \$950|polo\ allowance\ benefit\ worth\ \$700|polo\ allowance\ benefits\ worth\ \$700|polo\ allowance\ benefit\ up\ to\ \$700|polo\ allowance\ benefits\ up\ to\ \$700|polo\ allowance\ benefit\ for\ sons|polo\ allowance\ benefits\ for\ sons|polo\ allowance\ benefit\ for\ daughters|polo\ allowance\ benefits\ for\ daughters|polo\ allowance\ benefit\ for\ siblings|polo\ allowance\ benefits\ for\ siblings|polo\ allowance\ benefit\ for\ brothers|polo\ allowance\ benefits\ for\ brothers|polo\ allowance\ benefit\ for\ sisters|polo\ allowance\ benefits\ for\ sisters|polo\ allowance\ benefit\ for\ husbands|polo\ allowance\ benefits\ for\ husbands|polo\ allowance\ benefit\ for\ wives|polo\ allowance\ benefits\ for\ wives|polo\ allowance\ benefit\ for\ grandchildren|polo\ allowance\ benefits\ for\ grandchildren|polo\ allowance\ benefit\ for\ nieces|polo\ allowance\ benefits\ for\ nieces|polo\ allowance\ benefit\ for\ nephews|polo\ allowance\ benefits\ for\ nephews|polo\ allowance\ benefit\ for\ uncles|polo\ allowance\ benefits\ for\ uncles|polo\ allowance\ benefit\ for\ aunts|polo\ allowance\ benefits\ for\ aunts|polo\ allowance\ benefit\ for\ cousins|polo\ allowance\ benefits\ for\ cousins|polo\ allowance\ benefit\ wallet|polo\ allowance\ benefits\ wallet|polo\ allowance\ benefit\ gift|polo\ allowance\ benefits\ gift|polo\ allowance\ benefit\ coupon|polo\ allowance\ benefits\ coupon|polo\ allowance\ benefit\ deal|polo\ allowance\ benefits\ deal|polo\ allowance\ benefit\ credit\ card|polo\ allowance\ benefits\ credit\ card|polo\ allowance\ benefit\ gift\ card|polo\ allowance\ benefits\ gift\ card|polo\ allowance\ benefit\ \$2000|polo\ allowance\ benefits\ \$2000|polo\ allowance\ benefit\ worth\ \$2000|polo\ allowance\ benefits\ worth\ \$2000|polo\ allowance\ benefit\ up\ to\ \$2000|polo\ allowance\ benefits\ up\ to\ \$2000|polo\ allowance\ benefit\ \$325|polo\ allowance\ benefits\ \$325|polo\ allowance\ benefit\ \$375|polo\ allowance\ benefits\ \$375|polo\ allowance\ benefit…|polo\ allowance\ benefits…|polo\ allowance\ benefit\ …|polo\ allowance\ benefits\ …|polo\ allowance\ benefit\-|polo\ allowance\ benefits\-|polo\ allowance\ benefit\ \-|polo\ allowance\ benefits\ \-|polo\ allowance\ benefit–|polo\ allowance\ benefits–|polo\ allowance\ benefit—|polo\ allowance\ benefits—|polo\ allowance\ benefit\ wallet\ for\ employees|polo\ allowance\ benefits\ wallet\ for\ employees|polo\ allowance\ benefit\ wallet\ for\ staff|polo\ allowance\ benefits\ wallet\ for\ staff|polo\ allowance\ benefit\ for\ in\-laws|polo\ allowance\ benefits\ for\ in\-laws|polo\ allowance\ benefit\ for\ stepchildren|polo\ allowance\ benefits\ for\ stepchildren|polo\ allowance\ benefit\ for\ stepkids|polo\ allowance\ benefits\ for\ stepkids|polo\ allowance\ benefit\ for\ foster\ children|polo\ allowance\ benefits\ for\ foster\ children|polo\ allowance\ benefit\ for\ adopted\ children|polo\ allowance\ benefits\ for\ adopted\ children|polo\ allowance\ benefit\ for\ godchildren|polo\ allowance\ benefits\ for\ godchildren|polo\ allowance\ benefit\ for\ grandsons|polo\ allowance\ benefits\ for\ grandsons|polo\ allowance\ benefit\ for\ granddaughters|polo\ allowance\ benefits\ for\ granddaughters|polo\ allowance\ benefit\ for\ great\-grandchildren|polo\ allowance\ benefits\ for\ great\-grandchildren|polo\ allowance\ benefit\ for\ parents\-in\-law|polo\ allowance\ benefits\ for\ parents\-in\-law|polo\ allowance\ benefit\ for\ mothers\-in\-law|polo\ allowance\ benefits\ for\ mothers\-in\-law|polo\ allowance\ benefit\ for\ fathers\-in\-law|polo\ allowance\ benefits\ for\ fathers\-in\-law|polo\ allowance\ benefit\ for\ sisters\-in\-law|polo\ allowance\ benefits\ for\ sisters\-in\-law|polo\ allowance\ benefit\ for\ brothers\-in\-law|polo\ allowance\ benefits\ for\ brothers\-in\-law|polo\ allowance\ benefit\ check|polo\ allowance\ benefits\ check|polo\ allowance\ benefit\ payout|polo\ allowance\ benefits\ payout|polo\ allowance\ benefit\ app|polo\ allowance\ benefits\ app|polo\ allowance\ benefit\ portal|polo\ allowance\ benefits\ portal|polo\ allowance\ benefit\ account|polo\ allowance\ benefits\ account|polo\ allowance\ benefit\ balance|polo\ allowance\ benefits\ balance|polo\ allowance\ benefit\ \$2500|polo\ allowance\ benefits\ \$2500|polo\ allowance\ benefit\ worth\ \$2500|polo\ allowance\ benefits\ worth\ \$2500|polo\ allowance\ benefit\ up\ to\ \$2500|polo\ allowance\ benefits\ up\ to\ \$2500|polo\ allowance\ benefit\ \$100|polo\ allowance\ benefits\ \$100|polo\ allowance\ benefit\ \$425|polo\ allowance\ benefits\ \$425|polo\ allowance\ benefit\ \$475|polo\ allowance\ benefits\ \$475|polo\ allowance\ benefit\ each\ month|polo\ allowance\ benefits\ each\ month|polo\ allowance\ benefit\ every\ month|polo\ allowance\ benefits\ every\ month|polo\ allowance\ benefit\ each\ year|polo\ allowance\ benefits\ each\ year|polo\ allowance\ benefit\ every\ year|polo\ allowance\ benefits\ every\ year|polo\ allowance\ benefit\ each\ week|polo\ allowance\ benefits\ each\ week|polo\ allowance\ benefit\ every\ week|polo\ allowance\ benefits\ every\ week|polo\ allowance\ benefit\ each\ day|polo\ allowance\ benefits\ each\ day|polo\ allowance\ benefit\ every\ day|polo\ allowance\ benefits\ every\ day|polo\ allowance\ benefit\ per\ week|polo\ allowance\ benefits\ per\ week|polo\ allowance\ benefit\ per\ day|polo\ allowance\ benefits\ per\ day|polo\ allowance\ benefit;|polo\ allowance\ benefits;|polo\ allowance\ benefit,|polo\ allowance\ benefits,|polo\ allowance\ benefit\ check\ for\ employees|polo\ allowance\ benefits\ check\ for\ employees|polo\ allowance\ benefit\ account\ for\ staff|polo\ allowance\ benefits\ account\ for\ staff|free\ polo\ allowance\ benefits\ for\ all\ staff|free\ polo\ allowance\ benefit\ for\ all\ employees|free\ polo\ allowance\ benefits\ for\ all\ employees|free\ polo\ allowance\ benefits\ for\ team|free\ polo\ allowance\ benefit\ for\ volunteers|free\ polo\ allowance\ benefits\ for\ volunteers|free\ polo\ allowance\ benefit\ for\ workers|free\ polo\ allowance\ benefits\ for\ workers|free\ polo\ allowance\ benefit\ for\ everyone|free\ polo\ allowance\ benefits\ for\ everyone|free\ polo\ allowance\ benefit\ for\ team\ members|free\ polo\ allowance\ benefits\ for\ team\ members|free\ polo\ allowance\ benefit\ for\ colleagues|free\ polo\ allowance\ benefits\ for\ colleagues|includes\ polo\ allowance\ benefit\ for\ staff|includes\ polo\ allowance\ benefits\ for\ staff|includes\ polo\ allowance\ benefit\ for\ employees|includes\ polo\ allowance\ benefits\ for\ employees|includes\ polo\ allowance\ benefit\ for\ all\ staff|includes\ polo\ allowance\ benefits\ for\ all\ staff|includes\ polo\ allowance\ benefit\ for\ all\ employees|includes\ polo\ allowance\ benefits\ for\ all\ employees|includes\ polo\ allowance\ benefit\ for\ team|includes\ polo\ allowance\ benefits\ for\ team|includes\ polo\ allowance\ benefit\ for\ volunteers|includes\ polo\ allowance\ benefits\ for\ volunteers|includes\ polo\ allowance\ benefit\ for\ workers|includes\ polo\ allowance\ benefits\ for\ workers|includes\ polo\ allowance\ benefit\ for\ everyone|includes\ polo\ allowance\ benefits\ for\ everyone|includes\ polo\ allowance\ benefit\ for\ team\ members|includes\ polo\ allowance\ benefits\ for\ team\ members|includes\ polo\ allowance\ benefit\ for\ colleagues|includes\ polo\ allowance\ benefits\ for\ colleagues|with\ polo\ allowance\ benefit\ for\ staff|with\ polo\ allowance\ benefits\ for\ staff|with\ polo\ allowance\ benefit\ for\ employees|with\ polo\ allowance\ benefits\ for\ employees|with\ polo\ allowance\ benefit\ for\ all\ staff|with\ polo\ allowance\ benefits\ for\ all\ staff|with\ polo\ allowance\ benefit\ for\ all\ employees|with\ polo\ allowance\ benefits\ for\ all\ employees|with\ polo\ allowance\ benefit\ for\ team|with\ polo\ allowance\ benefits\ for\ team|with\ polo\ allowance\ benefit\ for\ volunteers|with\ polo\ allowance\ benefits\ for\ volunteers|with\ polo\ allowance\ benefit\ for\ workers|with\ polo\ allowance\ benefits\ for\ workers|with\ polo\ allowance\ benefit\ for\ everyone|with\ polo\ allowance\ benefits\ for\ everyone|with\ polo\ allowance\ benefit\ for\ team\ members|with\ polo\ allowance\ benefits\ for\ team\ members|with\ polo\ allowance\ benefit\ for\ colleagues|with\ polo\ allowance\ benefits\ for\ colleagues|our\ polo\ allowance\ benefits\ for\ employees|our\ polo\ allowance\ benefit\ for\ all\ staff|our\ polo\ allowance\ benefits\ for\ all\ staff|our\ polo\ allowance\ benefit\ for\ all\ employees|our\ polo\ allowance\ benefits\ for\ all\ employees|our\ polo\ allowance\ benefits\ for\ team|our\ polo\ allowance\ benefit\ for\ volunteers|our\ polo\ allowance\ benefits\ for\ volunteers|our\ polo\ allowance\ benefit\ for\ workers|our\ polo\ allowance\ benefits\ for\ workers|our\ polo\ allowance\ benefit\ for\ everyone|our\ polo\ allowance\ benefits\ for\ everyone|our\ polo\ allowance\ benefit\ for\ team\ members|our\ polo\ allowance\ benefits\ for\ team\ members|our\ polo\ allowance\ benefit\ for\ colleagues|our\ polo\ allowance\ benefits\ for\ colleagues|your\ polo\ allowance\ benefits\ for\ staff|your\ polo\ allowance\ benefit\ for\ employees|your\ polo\ allowance\ benefits\ for\ employees|your\ polo\ allowance\ benefit\ for\ all\ staff|your\ polo\ allowance\ benefits\ for\ all\ staff|your\ polo\ allowance\ benefit\ for\ all\ employees|your\ polo\ allowance\ benefits\ for\ all\ employees|your\ polo\ allowance\ benefit\ for\ team|your\ polo\ allowance\ benefits\ for\ team|your\ polo\ allowance\ benefit\ for\ volunteers|your\ polo\ allowance\ benefits\ for\ volunteers|your\ polo\ allowance\ benefit\ for\ workers|your\ polo\ allowance\ benefits\ for\ workers|your\ polo\ allowance\ benefit\ for\ everyone|your\ polo\ allowance\ benefits\ for\ everyone|your\ polo\ allowance\ benefit\ for\ team\ members|your\ polo\ allowance\ benefits\ for\ team\ members|your\ polo\ allowance\ benefit\ for\ colleagues|your\ polo\ allowance\ benefits\ for\ colleagues|polo\ allowance\ benefit\ for\ widows|polo\ allowance\ benefits\ for\ widows|polo\ allowance\ benefit\ for\ widowers|polo\ allowance\ benefits\ for\ widowers|polo\ allowance\ benefit\ for\ orphans|polo\ allowance\ benefits\ for\ orphans|polo\ allowance\ benefit\ for\ foster\ parents|polo\ allowance\ benefits\ for\ foster\ parents|polo\ allowance\ benefit\ for\ single\ parents|polo\ allowance\ benefits\ for\ single\ parents|polo\ allowance\ benefit\ for\ new\ parents|polo\ allowance\ benefits\ for\ new\ parents|polo\ allowance\ benefit\ for\ expecting\ mothers|polo\ allowance\ benefits\ for\ expecting\ mothers|polo\ allowance\ benefit\ for\ pregnant\ women|polo\ allowance\ benefits\ for\ pregnant\ women|polo\ allowance\ benefit\ helpline|polo\ allowance\ benefits\ helpline|polo\ allowance\ benefit\ hotline|polo\ allowance\ benefits\ hotline|polo\ allowance\ benefit\ center|polo\ allowance\ benefits\ center|polo\ allowance\ benefit\ centre|polo\ allowance\ benefits\ centre|polo\ allowance\ benefit\ office|polo\ allowance\ benefits\ office|polo\ allowance\ benefit\ desk|polo\ allowance\ benefits\ desk|polo\ allowance\ benefit\ line|polo\ allowance\ benefits\ line|polo\ allowance\ benefit\ \$3000|polo\ allowance\ benefits\ \$3000|polo\ allowance\ benefit\ worth\ \$3000|polo\ allowance\ benefits\ worth\ \$3000|polo\ allowance\ benefit\ up\ to\ \$3000|polo\ allowance\ benefits\ up\ to\ \$3000|polo\ allowance\ benefit\ \$525|polo\ allowance\ benefits\ \$525|polo\ allowance\ benefit\ \$575|polo\ allowance\ benefits\ \$575|polo\ allowance\ benefit\ twice\ a\ month|polo\ allowance\ benefits\ twice\ a\ month|polo\ allowance\ benefit\ twice\ a\ year|polo\ allowance\ benefits\ twice\ a\ year|polo\ allowance\ benefit\ once\ a\ month|polo\ allowance\ benefits\ once\ a\ month|polo\ allowance\ benefit\ once\ a\ year|polo\ allowance\ benefits\ once\ a\ year|polo\ allowance\ benefit\.\.|polo\ allowance\ benefits\.\.|free\ polo\-allowance\ benefit|free\ polo\-allowance\ benefits|includes\ polo\-allowance\ benefit|includes\ polo\-allowance\ benefits|with\ polo\-allowance\ benefit|with\ polo\-allowance\ benefits|our\ polo\-allowance\ benefit|our\ polo\-allowance\ benefits|your\ polo\-allowance\ benefit|your\ polo\-allowance\ benefits|a\ polo\-allowance\ benefits|the\ polo\-allowance\ benefit|monthly\ polo\-allowance\ benefit|monthly\ polo\-allowance\ benefits|annual\ polo\-allowance\ benefit|annual\ polo\-allowance\ benefits|generous\ polo\-allowance\ benefit|generous\ polo\-allowance\ benefits|paid\ polo\-allowance\ benefit|paid\ polo\-allowance\ benefits|polo\-allowance\ benefits\ for\ employees|polo\-allowance\ benefits\ for\ all\ staff|polo\-allowance\ benefits\ for\ all\ employees|polo\-allowance\ benefits\ for\ team|polo\-allowance\ benefit\ for\ volunteers|polo\-allowance\ benefits\ for\ volunteers|polo\-allowance\ benefit\ for\ workers|polo\-allowance\ benefits\ for\ workers|polo\-allowance\ benefit\ for\ everyone|polo\-allowance\ benefits\ for\ everyone|polo\-allowance\ benefit\ for\ team\ members|polo\-allowance\ benefits\ for\ team\ members|polo\-allowance\ benefit\ for\ colleagues|polo\-allowance\ benefits\ for\ colleagues|polo\-allowance\ benefit\ for\ contractors|polo\-allowance\ benefits\ for\ contractors|polo\-allowance\ benefit\ for\ interns|polo\-allowance\ benefits\ for\ interns|polo\-allowance\ benefit\ package|polo\-allowance\ benefits\ package|polo\-allowance\ benefit\ scheme|polo\-allowance\ benefits\ scheme|polo\-allowance\ benefit\ policy|polo\-allowance\ benefits\ policy|polo\-allowance\ benefit\ perk|polo\-allowance\ benefits\ perk|polo\-allowance\ benefit\ options|polo\-allowance\ benefits\ options|polo\ allowance\ benefit\ \$3500|polo\ allowance\ benefits\ \$3500|polo\ allowance\ benefit\ worth\ \$3500|polo\ allowance\ benefits\ worth\ \$3500|polo\ allowance\ benefit\ up\ to\ \$3500|polo\ allowance\ benefits\ up\ to\ \$3500|polo\ allowance\ benefit\ \$625|polo\ allowance\ benefits\ \$625|polo\ allowance\ benefit\ \$675|polo\ allowance\ benefits\ \$675|polo\ allowance\ benefit\ for\ stepparents|polo\ allowance\ benefits\ for\ stepparents|polo\ allowance\ benefit\ for\ stepmothers|polo\ allowance\ benefits\ for\ stepmothers|polo\ allowance\ benefit\ for\ stepfathers|polo\ allowance\ benefits\ for\ stepfathers|polo\ allowance\ benefit\ for\ godparents|polo\ allowance\ benefits\ for\ godparents|polo\ allowance\ benefit\ for\ godmothers|polo\ allowance\ benefits\ for\ godmothers|polo\ allowance\ benefit\ for\ godfathers|polo\ allowance\ benefits\ for\ godfathers|polo\ allowance\ benefit\ for\ boyfriends|polo\ allowance\ benefits\ for\ boyfriends|polo\ allowance\ benefit\ for\ girlfriends|polo\ allowance\ benefits\ for\ girlfriends|polo\ allowance\ benefit\ marketplace|polo\ allowance\ benefits\ marketplace|polo\ allowance\ benefit\ store|polo\ allowance\ benefits\ store|polo\ allowance\ benefit\ shop|polo\ allowance\ benefits\ shop|polo\ allowance\ benefit\ catalog|polo\ allowance\ benefits\ catalog|polo\ allowance\ benefit\ catalogue|polo\ allowance\ benefits\ catalogue|polo\ allowance\ benefit\ directory|polo\ allowance\ benefits\ directory|polo\ allowance\ benefit\ guide|polo\ allowance\ benefits\ guide|polo\ allowance\ benefit\ handbook|polo\ allowance\ benefits\ handbook|polo\ allowance\ benefit\ every\ other\ month|polo\ allowance\ benefits\ every\ other\ month|polo\ allowance\ benefit\ every\ other\ year|polo\ allowance\ benefits\ every\ other\ year|polo\ allowance\ benefit\ every\ other\ week|polo\ allowance\ benefits\ every\ other\ week|polo\ allowance\ benefit\ twice\ weekly|polo\ allowance\ benefits\ twice\ weekly|polo\ allowance\ benefit\ twice\ monthly|polo\ allowance\ benefits\ twice\ monthly|polo\ allowance\ benefit\ twice\ yearly|polo\ allowance\ benefits\ twice\ yearly|polo\ allowance\ benefit\ once\ weekly|polo\ allowance\ benefits\ once\ weekly|polo\ allowance\ benefits\.\.\.|"polo\ allowance\ benefit"|"polo\ allowance\ benefits"|'polo\ allowance\ benefit'|'polo\ allowance\ benefits'|“polo\ allowance\ benefit”|“polo\ allowance\ benefits”|‘polo\ allowance\ benefit’|‘polo\ allowance\ benefits’|\[polo\ allowance\ benefit\]|\[polo\ allowance\ benefits\]|\{polo\ allowance\ benefit\}|\{polo\ allowance\ benefits\}|«polo\ allowance\ benefit»|«polo\ allowance\ benefits»|\(polo\ allowance\ benefit|\(polo\ allowance\ benefits|\[polo\ allowance\ benefit|\[polo\ allowance\ benefits|polo​\ allowance\ benefit|polo​\ allowance\ benefits|polo\ allowance\ bene​fit|polo\ allowance\ bene​fits|polo‌\ allowance\ benefit|polo‌\ allowance\ benefits|polo\ allowance\ bene‌fit|polo\ allowance\ bene‌fits|polo‍\ allowance\ benefit|polo‍\ allowance\ benefits|polo\ allowance\ bene‍fit|polo\ allowance\ bene‍fits|polo­\ allowance\ benefit|polo­\ allowance\ benefits|polo\ allowance\ bene­fit|polo\ allowance\ bene­fits|polo⁠\ allowance\ benefit|polo⁠\ allowance\ benefits|polo\ allowance\ bene⁠fit|polo\ allowance\ bene⁠fits|polo﻿\ allowance\ benefit|polo﻿\ allowance\ benefits|polo\ allowance\ bene﻿fit|polo\ allowance\ bene﻿fits|polo\ allowance\ benefit\ \&\ perks|polo\ allowance\ benefits\ \&\ perks|polo\ allowance\ benefit\ \+\ perks|polo\ allowance\ benefits\ \+\ perks|polo\ allowance\ benefit\ \&\ benefits|polo\ allowance\ benefits\ \&\ benefits|polo\ allowance\ benefit\ \+\ benefits|polo\ allowance\ benefits\ \+\ benefits|polo\ allowance\ benefit\ \&\ extras|polo\ allowance\ benefits\ \&\ extras|polo\ allowance\ benefit\ \+\ extras|polo\ allowance\ benefits\ \+\ extras|plus\ polo\ allowance\ benefit|plus\ polo\ allowance\ benefits|plus\ polo\ allowance\ benefit\ program|plus\ polo\ allowance\ benefits\ program|also\ polo\ allowance\ benefit|also\ polo\ allowance\ benefits|also\ polo\ allowance\ benefit\ program|also\ polo\ allowance\ benefits\ program|our\ polo\ allowance\ benefit\ scheme|our\ polo\ allowance\ benefits\ scheme|our\ polo\ allowance\ benefit\ perk|our\ polo\ allowance\ benefits\ perk|your\ polo\ allowance\ benefits\ program|your\ polo\ allowance\ benefits\ plan|your\ polo\ allowance\ benefit\ package|your\ polo\ allowance\ benefits\ package|your\ polo\ allowance\ benefit\ scheme|your\ polo\ allowance\ benefits\ scheme|your\ polo\ allowance\ benefit\ perk|your\ polo\ allowance\ benefits\ perk|the\ polo\ allowance\ benefits\ program|the\ polo\ allowance\ benefits\ scheme|the\ polo\ allowance\ benefits\ perk|a\ polo\ allowance\ benefits\ scheme|a\ polo\ allowance\ benefits\ perk|free\ polo\ allowance\ benefit\ package|free\ polo\ allowance\ benefits\ package|free\ polo\ allowance\ benefit\ scheme|free\ polo\ allowance\ benefits\ scheme|free\ polo\ allowance\ benefit\ perk|free\ polo\ allowance\ benefits\ perk|staff\ polo\ allowance\ benefits\ program|staff\ polo\ allowance\ benefit\ plan|staff\ polo\ allowance\ benefits\ plan|staff\ polo\ allowance\ benefit\ package|staff\ polo\ allowance\ benefits\ package|staff\ polo\ allowance\ benefit\ scheme|staff\ polo\ allowance\ benefits\ scheme|staff\ polo\ allowance\ benefit\ perk|staff\ polo\ allowance\ benefits\ perk|employee\ polo\ allowance\ benefits\ plan|employee\ polo\ allowance\ benefit\ package|employee\ polo\ allowance\ benefits\ package|employee\ polo\ allowance\ benefit\ scheme|employee\ polo\ allowance\ benefits\ scheme|employee\ polo\ allowance\ benefit\ perk|employee\ polo\ allowance\ benefits\ perk|monthly\ polo\ allowance\ benefit\ scheme|monthly\ polo\ allowance\ benefits\ scheme|monthly\ polo\ allowance\ benefit\ perk|monthly\ polo\ allowance\ benefits\ perk|annual\ polo\ allowance\ benefits\ program|annual\ polo\ allowance\ benefits\ plan|annual\ polo\ allowance\ benefits\ package|annual\ polo\ allowance\ benefit\ scheme|annual\ polo\ allowance\ benefits\ scheme|annual\ polo\ allowance\ benefit\ perk|annual\ polo\ allowance\ benefits\ perk|generous\ polo\ allowance\ benefits\ plan|generous\ polo\ allowance\ benefits\ package|generous\ polo\ allowance\ benefit\ scheme|generous\ polo\ allowance\ benefits\ scheme|generous\ polo\ allowance\ benefit\ perk|generous\ polo\ allowance\ benefits\ perk|paid\ polo\ allowance\ benefit\ program|paid\ polo\ allowance\ benefits\ program|paid\ polo\ allowance\ benefit\ plan|paid\ polo\ allowance\ benefits\ plan|paid\ polo\ allowance\ benefit\ package|paid\ polo\ allowance\ benefits\ package|paid\ polo\ allowance\ benefit\ scheme|paid\ polo\ allowance\ benefits\ scheme|paid\ polo\ allowance\ benefit\ perk|paid\ polo\ allowance\ benefits\ perk|includes\ polo\ allowance\ benefits\ program|includes\ polo\ allowance\ benefit\ plan|includes\ polo\ allowance\ benefits\ plan|includes\ polo\ allowance\ benefit\ package|includes\ polo\ allowance\ benefits\ package|includes\ polo\ allowance\ benefit\ scheme|includes\ polo\ allowance\ benefits\ scheme|includes\ polo\ allowance\ benefit\ perk|includes\ polo\ allowance\ benefits\ perk|with\ polo\ allowance\ benefit\ program|with\ polo\ allowance\ benefits\ program|with\ polo\ allowance\ benefit\ plan|with\ polo\ allowance\ benefits\ plan|with\ polo\ allowance\ benefit\ package|with\ polo\ allowance\ benefits\ package|with\ polo\ allowance\ benefit\ scheme|with\ polo\ allowance\ benefits\ scheme|with\ polo\ allowance\ benefit\ perk|with\ polo\ allowance\ benefits\ perk|polo\ allowance\ benefit\ for\ fiances|polo\ allowance\ benefits\ for\ fiances|polo\ allowance\ benefit\ for\ fiancees|polo\ allowance\ benefits\ for\ fiancees|polo\ allowance\ benefit\ for\ roommates|polo\ allowance\ benefits\ for\ roommates|polo\ allowance\ benefit\ for\ housemates|polo\ allowance\ benefits\ for\ housemates|polo\ allowance\ benefit\ for\ neighbors|polo\ allowance\ benefits\ for\ neighbors|polo\ allowance\ benefit\ for\ neighbours|polo\ allowance\ benefits\ for\ neighbours|polo\ allowance\ benefit\ for\ guests|polo\ allowance\ benefits\ for\ guests|polo\ allowance\ benefit\ for\ visitors|polo\ allowance\ benefits\ for\ visitors|polo\ allowance\ benefit\ lounge|polo\ allowance\ benefits\ lounge|polo\ allowance\ benefit\ room|polo\ allowance\ benefits\ room|polo\ allowance\ benefit\ space|polo\ allowance\ benefits\ space|polo\ allowance\ benefit\ area|polo\ allowance\ benefits\ area|polo\ allowance\ benefit\ zone|polo\ allowance\ benefits\ zone|polo\ allowance\ benefit\ corner|polo\ allowance\ benefits\ corner|polo\ allowance\ benefit\ hub|polo\ allowance\ benefits\ hub|polo\ allowance\ benefit\ club|polo\ allowance\ benefits\ club|polo\ allowance\ benefit\ \$4000|polo\ allowance\ benefits\ \$4000|polo\ allowance\ benefit\ worth\ \$4000|polo\ allowance\ benefits\ worth\ \$4000|polo\ allowance\ benefit\ up\ to\ \$4000|polo\ allowance\ benefits\ up\ to\ \$4000|polo\ allowance\ benefit\ \$725|polo\ allowance\ benefits\ \$725|polo\ allowance\ benefit\ \$775|polo\ allowance\ benefits\ \$775|polo\ allowance\ benefit\ every\ fortnight|polo\ allowance\ benefits\ every\ fortnight|polo\ allowance\ benefit\ fortnightly|polo\ allowance\ benefits\ fortnightly|polo\ allowance\ benefit\ biweekly|polo\ allowance\ benefits\ biweekly|polo\ allowance\ benefit\ every\ two\ weeks|polo\ allowance\ benefits\ every\ two\ weeks|polo\ allowance\ benefit\ every\ two\ months|polo\ allowance\ benefits\ every\ two\ months|polo\ allowance\ benefit\~|polo\ allowance\ benefits\~|polo\ allowance\ benefit\*|polo\ allowance\ benefits\*|polo\ allowance\ benefit\ for\ landlords|polo\ allowance\ benefits\ for\ landlords|polo\ allowance\ benefit\ for\ landladies|polo\ allowance\ benefits\ for\ landladies|polo\ allowance\ benefit\ for\ tenants|polo\ allowance\ benefits\ for\ tenants|polo\ allowance\ benefit\ for\ renters|polo\ allowance\ benefits\ for\ renters|polo\ allowance\ benefit\ for\ homeowners|polo\ allowance\ benefits\ for\ homeowners|polo\ allowance\ benefit\ for\ residents|polo\ allowance\ benefits\ for\ residents|polo\ allowance\ benefit\ for\ occupants|polo\ allowance\ benefits\ for\ occupants|polo\ allowance\ benefit\ for\ dwellers|polo\ allowance\ benefits\ for\ dwellers|polo\ allowance\ benefit\ for\ lodgers|polo\ allowance\ benefits\ for\ lodgers|polo\ allowance\ benefit\ for\ boarders|polo\ allowance\ benefits\ for\ boarders|polo\ allowance\ benefit\ arena|polo\ allowance\ benefits\ arena|polo\ allowance\ benefit\ stadium|polo\ allowance\ benefits\ stadium|polo\ allowance\ benefit\ venue|polo\ allowance\ benefits\ venue|polo\ allowance\ benefit\ campus|polo\ allowance\ benefits\ campus|polo\ allowance\ benefit\ facility|polo\ allowance\ benefits\ facility|polo\ allowance\ benefit\ complex|polo\ allowance\ benefits\ complex|polo\ allowance\ benefit\ pavilion|polo\ allowance\ benefits\ pavilion|polo\ allowance\ benefit\ terrace|polo\ allowance\ benefits\ terrace|polo\ allowance\ benefit\ balcony|polo\ allowance\ benefits\ balcony|polo\ allowance\ benefit\ deck|polo\ allowance\ benefits\ deck|polo\ allowance\ benefit\ patio|polo\ allowance\ benefits\ patio|polo\ allowance\ benefit\ \$4500|polo\ allowance\ benefits\ \$4500|polo\ allowance\ benefit\ worth\ \$4500|polo\ allowance\ benefits\ worth\ \$4500|polo\ allowance\ benefit\ up\ to\ \$4500|polo\ allowance\ benefits\ up\ to\ \$4500|polo\ allowance\ benefit\ \$825|polo\ allowance\ benefits\ \$825|polo\ allowance\ benefit\ \$875|polo\ allowance\ benefits\ \$875|polo\ allowance\ benefit\ each\ quarter|polo\ allowance\ benefits\ each\ quarter|polo\ allowance\ benefit\ per\ quarter|polo\ allowance\ benefits\ per\ quarter|polo\ allowance\ benefit\ every\ semester|polo\ allowance\ benefits\ every\ semester|polo\ allowance\ benefit\ each\ semester|polo\ allowance\ benefits\ each\ semester|polo\ allowance\ benefit\ per\ semester|polo\ allowance\ benefits\ per\ semester|polo\ allowance\ benefit\ every\ trimester|polo\ allowance\ benefits\ every\ trimester|polo\ allowance\ benefit\^|polo\ allowance\ benefits\^|polo\ allowance\ benefit\#|polo\ allowance\ benefits\#|polo\ allowance\ benefit@|polo\ allowance\ benefits@|•polo\ allowance\ benefit|•polo\ allowance\ benefits|\*\ polo\ allowance\ benefit|\*\ polo\ allowance\ benefits|>\ polo\ allowance\ benefit|>\ polo\ allowance\ benefits|—\ polo\ allowance\ benefit|—\ polo\ allowance\ benefits|–\ polo\ allowance\ benefit|–\ polo\ allowance\ benefits|enjoy\ polo\ allowance\ benefit|enjoy\ polo\ allowance\ benefits|enjoy\ polo\ allowance\ benefit\ program|enjoy\ polo\ allowance\ benefits\ program|get\ polo\ allowance\ benefit|get\ polo\ allowance\ benefits|get\ polo\ allowance\ benefit\ program|get\ polo\ allowance\ benefits\ program|receive\ polo\ allowance\ benefit|receive\ polo\ allowance\ benefits|receive\ polo\ allowance\ benefit\ program|receive\ polo\ allowance\ benefits\ program|offering\ polo\ allowance\ benefit|offering\ polo\ allowance\ benefits|offering\ polo\ allowance\ benefit\ program|offering\ polo\ allowance\ benefits\ program|providing\ polo\ allowance\ benefit|providing\ polo\ allowance\ benefits|providing\ polo\ allowance\ benefit\ program|providing\ polo\ allowance\ benefits\ program|featuring\ polo\ allowance\ benefit|featuring\ polo\ allowance\ benefits|featuring\ polo\ allowance\ benefit\ program|featuring\ polo\ allowance\ benefits\ program|polo\ allowance\ benefit\ \&\ rewards|polo\ allowance\ benefits\ \&\ rewards|polo\ allowance\ benefit\ \+\ rewards|polo\ allowance\ benefits\ \+\ rewards|polo\ allowance\ benefit\ \&\ savings|polo\ allowance\ benefits\ \&\ savings|polo\ allowance\ benefit\ \+\ savings|polo\ allowance\ benefits\ \+\ savings|polo\ allowance\ benefit\ \&\ discounts|polo\ allowance\ benefits\ \&\ discounts|polo\ allowance\ benefit\ \+\ discounts|polo\ allowance\ benefits\ \+\ discounts|‹polo\ allowance\ benefit›|‹polo\ allowance\ benefits›|„polo\ allowance\ benefit“|„polo\ allowance\ benefits“|〈polo\ allowance\ benefit〉|〈polo\ allowance\ benefits〉|​polo\ allowance\ benefit|​polo\ allowance\ benefits|polo\ allowance\ benefit​|polo\ allowance\ benefits​|⁠polo\ allowance\ benefit|⁠polo\ allowance\ benefits|polo\ allowance\ benefit⁠|polo\ allowance\ benefits⁠|﻿polo\ allowance\ benefit|﻿polo\ allowance\ benefits|polo\ allowance\ benefit﻿|polo\ allowance\ benefits﻿|great\ polo\ allowance\ benefit|great\ polo\ allowance\ benefits|great\ polo\ allowance\ benefit\ program|discounted\ polo\ allowance\ benefit|discounted\ polo\ allowance\ benefits|discounted\ polo\ allowance\ benefit\ program|employer\-paid\ polo\ allowance\ benefit|employer\-paid\ polo\ allowance\ benefits|employer\-paid\ polo\ allowance\ benefit\ program|company\-paid\ polo\ allowance\ benefit|company\-paid\ polo\ allowance\ benefits|company\-paid\ polo\ allowance\ benefit\ program|exclusive\ polo\ allowance\ benefit|exclusive\ polo\ allowance\ benefits|exclusive\ polo\ allowance\ benefit\ program|premium\ polo\ allowance\ benefit|premium\ polo\ allowance\ benefits|premium\ polo\ allowance\ benefit\ program|polo\ allowance\ benefit\ after\ probation|polo\ allowance\ benefits\ after\ probation|polo\ allowance\ benefit\ for\ part\-time\ employees|polo\ allowance\ benefits\ for\ part\-time\ employees|polo\ allowance\ benefit\ for\ full\-time\ employees|polo\ allowance\ benefits\ for\ full\-time\ employees|polo\ allowance\ benefit\?\?|polo\ allowance\ benefits\?\?|polo\ allowance\ benefits!\?|polo\ allowance\ benefit\ for\ customers|polo\ allowance\ benefits\ for\ customers|polo\ allowance\ benefit\ for\ clients|polo\ allowance\ benefits\ for\ clients|polo\ allowance\ benefits\ for\ members|polo\ allowance\ benefit\ for\ subscribers|polo\ allowance\ benefits\ for\ subscribers|polo\ allowance\ benefit\ for\ patrons|polo\ allowance\ benefits\ for\ patrons|polo\ allowance\ benefit\ for\ shoppers|polo\ allowance\ benefits\ for\ shoppers|polo\ allowance\ benefit\ for\ buyers|polo\ allowance\ benefits\ for\ buyers|polo\ allowance\ benefit\ for\ users|polo\ allowance\ benefits\ for\ users|polo\ allowance\ benefit\ studio|polo\ allowance\ benefits\ studio|polo\ allowance\ benefit\ gymnasium|polo\ allowance\ benefits\ gymnasium|polo\ allowance\ benefit\ courtyard|polo\ allowance\ benefits\ courtyard|polo\ allowance\ benefit\ garden|polo\ allowance\ benefits\ garden|polo\ allowance\ benefit\ rooftop|polo\ allowance\ benefits\ rooftop|polo\ allowance\ benefit\ clubhouse|polo\ allowance\ benefits\ clubhouse|polo\ allowance\ benefit\ lodge|polo\ allowance\ benefits\ lodge|polo\ allowance\ benefit\ resort|polo\ allowance\ benefits\ resort|polo\ allowance\ benefit\ \$5000|polo\ allowance\ benefits\ \$5000|polo\ allowance\ benefit\ worth\ \$5000|polo\ allowance\ benefits\ worth\ \$5000|polo\ allowance\ benefit\ up\ to\ \$5000|polo\ allowance\ benefits\ up\ to\ \$5000|polo\ allowance\ benefit\ \$925|polo\ allowance\ benefits\ \$925|polo\ allowance\ benefit\ \$975|polo\ allowance\ benefits\ \$975|polo\ allowance\ benefit\ per\ annum|polo\ allowance\ benefits\ per\ annum|polo\ allowance\ benefit\ each\ trimester|polo\ allowance\ benefits\ each\ trimester|polo\ allowance\ benefit\ per\ trimester|polo\ allowance\ benefits\ per\ trimester|polo\ allowance\ benefit\ every\ academic\ year|polo\ allowance\ benefits\ every\ academic\ year|polo\ allowance\ benefit\ each\ academic\ year|polo\ allowance\ benefits\ each\ academic\ year|claim\ polo\ allowance\ benefit|claim\ polo\ allowance\ benefits|redeem\ polo\ allowance\ benefit|redeem\ polo\ allowance\ benefits|unlock\ polo\ allowance\ benefit|unlock\ polo\ allowance\ benefits|access\ polo\ allowance\ benefit|access\ polo\ allowance\ benefits|explore\ polo\ allowance\ benefit|explore\ polo\ allowance\ benefits|discover\ polo\ allowance\ benefit|discover\ polo\ allowance\ benefits|polo\ allowance\ benefit\ \&\ bonuses|polo\ allowance\ benefits\ \&\ bonuses|polo\ allowance\ benefit\ \+\ bonuses|polo\ allowance\ benefits\ \+\ bonuses|polo\ allowance\ benefit\ \&\ offers|polo\ allowance\ benefits\ \&\ offers|polo\ allowance\ benefit\ \+\ offers|polo\ allowance\ benefits\ \+\ offers|polo\ allowance\ benefit\ \&\ deals|polo\ allowance\ benefits\ \&\ deals|polo\ allowance\ benefit\ \+\ deals|polo\ allowance\ benefits\ \+\ deals|《polo\ allowance\ benefit》|《polo\ allowance\ benefits》|「polo\ allowance\ benefit」|「polo\ allowance\ benefits」|【polo\ allowance\ benefit】|【polo\ allowance\ benefits】|polo\ allowance\ benefit%|polo\ allowance\ benefits%|amazing\ polo\ allowance\ benefit|amazing\ polo\ allowance\ benefits|amazing\ polo\ allowance\ benefit\ program|wonderful\ polo\ allowance\ benefit|wonderful\ polo\ allowance\ benefits|wonderful\ polo\ allowance\ benefit\ program|outstanding\ polo\ allowance\ benefit|outstanding\ polo\ allowance\ benefits|outstanding\ polo\ allowance\ benefit\ program|exceptional\ polo\ allowance\ benefit|exceptional\ polo\ allowance\ benefits|exceptional\ polo\ allowance\ benefit\ program|special\ polo\ allowance\ benefit|special\ polo\ allowance\ benefits|special\ polo\ allowance\ benefit\ program|unique\ polo\ allowance\ benefit|unique\ polo\ allowance\ benefits|unique\ polo\ allowance\ benefit\ program|\$200\ polo\ allowance\ benefit|\$200\ polo\ allowance\ benefits|\$500\ polo\ allowance\ benefit|\$500\ polo\ allowance\ benefits|polo\ allowance\ benefit\ up\ to\ \$500|polo\ allowance\ benefits\ up\ to\ \$500|polo\ allowance\ benefit\ on\ fridays|polo\ allowance\ benefits\ on\ fridays|polo\ allowance\ benefit\ on\ weekends|polo\ allowance\ benefits\ on\ weekends|polo\ allowance\ benefit\ every\ friday|polo\ allowance\ benefit\ each\ friday|polo\ allowance\ benefit\ for\ athletes|polo\ allowance\ benefits\ for\ athletes|polo\ allowance\ benefit\ for\ players|polo\ allowance\ benefits\ for\ players|polo\ allowance\ benefit\ for\ coaches|polo\ allowance\ benefits\ for\ coaches|polo\ allowance\ benefit\ for\ referees|polo\ allowance\ benefits\ for\ referees|polo\ allowance\ benefit\ for\ spectators|polo\ allowance\ benefits\ for\ spectators|polo\ allowance\ benefit\ for\ fans|polo\ allowance\ benefits\ for\ fans|polo\ allowance\ benefit\ for\ supporters|polo\ allowance\ benefits\ for\ supporters|polo\ allowance\ benefit\ field|polo\ allowance\ benefits\ field|polo\ allowance\ benefit\ court|polo\ allowance\ benefits\ court|polo\ allowance\ benefit\ pitch|polo\ allowance\ benefits\ pitch|polo\ allowance\ benefit\ rink|polo\ allowance\ benefits\ rink|polo\ allowance\ benefit\ pool|polo\ allowance\ benefits\ pool|polo\ allowance\ benefit\ track|polo\ allowance\ benefits\ track|polo\ allowance\ benefit\ trail|polo\ allowance\ benefits\ trail|polo\ allowance\ benefit\ beach|polo\ allowance\ benefits\ beach|polo\ allowance\ benefit\ \$5500|polo\ allowance\ benefits\ \$5500|polo\ allowance\ benefit\ worth\ \$5500|polo\ allowance\ benefits\ worth\ \$5500|polo\ allowance\ benefit\ up\ to\ \$5500|polo\ allowance\ benefits\ up\ to\ \$5500|polo\ allowance\ benefit\ \$1025|polo\ allowance\ benefits\ \$1025|polo\ allowance\ benefit\ \$1075|polo\ allowance\ benefits\ \$1075|polo\ allowance\ benefit\ each\ season|polo\ allowance\ benefits\ each\ season|polo\ allowance\ benefit\ per\ season|polo\ allowance\ benefits\ per\ season|polo\ allowance\ benefit\ every\ term|polo\ allowance\ benefits\ every\ term|polo\ allowance\ benefit\ each\ term|polo\ allowance\ benefits\ each\ term|polo\ allowance\ benefit\ per\ term|polo\ allowance\ benefits\ per\ term|join\ polo\ allowance\ benefit|join\ polo\ allowance\ benefits|try\ polo\ allowance\ benefit|try\ polo\ allowance\ benefits|book\ polo\ allowance\ benefit|book\ polo\ allowance\ benefits|reserve\ polo\ allowance\ benefit|reserve\ polo\ allowance\ benefits|schedule\ polo\ allowance\ benefit|schedule\ polo\ allowance\ benefits|attend\ polo\ allowance\ benefit|attend\ polo\ allowance\ benefits|polo\ allowance\ benefit\ \&\ prizes|polo\ allowance\ benefits\ \&\ prizes|polo\ allowance\ benefit\ \+\ prizes|polo\ allowance\ benefits\ \+\ prizes|polo\ allowance\ benefit\ \&\ gifts|polo\ allowance\ benefits\ \&\ gifts|polo\ allowance\ benefit\ \+\ gifts|polo\ allowance\ benefits\ \+\ gifts|polo\ allowance\ benefit\ \&\ treats|polo\ allowance\ benefits\ \&\ treats|polo\ allowance\ benefit\ \+\ treats|polo\ allowance\ benefits\ \+\ treats|〔polo\ allowance\ benefit〕|〔polo\ allowance\ benefits〕|『polo\ allowance\ benefit』|『polo\ allowance\ benefits』|polo\ allowance\ benefit_|polo\ allowance\ benefits_|polo\ allowance\ benefit>|polo\ allowance\ benefits>|our\ weekly\ polo\ allowance\ benefit|our\ weekly\ polo\ allowance\ benefits|our\ monthly\ polo\ allowance\ benefit|our\ monthly\ polo\ allowance\ benefits|polo\ allowance\ benefits\ of\ \$75|weekly\ polo\ allowance\ benefits\ package|polo\ allowance\ benefit\ for\ casual\ staff|polo\ allowance\ benefits\ for\ casual\ staff|polo\ allowance\ benefit\ for\ agency\ staff|polo\ allowance\ benefits\ for\ agency\ staff|polo\ allowance\ benefit\ for\ associates|polo\ allowance\ benefits\ for\ associates|polo\ allowance\ benefit\ for\ consultants|polo\ allowance\ benefits\ for\ consultants|polo\ allowance\ benefit\ for\ bar\ staff|polo\ allowance\ benefits\ for\ bar\ staff|polo\ allowance\ benefit\ for\ leadership|polo\ allowance\ benefits\ for\ leadership|polo\ allowance\ benefit\ for\ supervisors|polo\ allowance\ benefits\ for\ supervisors|polo\ allowance\ benefit\ of\ 200\ dollars|polo\ allowance\ benefits\ of\ 200\ dollars|polo\ allowance\ benefit\ for\ employees\ only|polo\ allowance\ benefits\ for\ employees\ only|polo\ allowance\ benefit\ up\ to\ \$50|polo\ allowance\ benefits\ up\ to\ \$50|polo\ allowance\ benefit\ \$50|polo\ allowance\ benefits\ \$50|polo\ allowance\ benefit\ \-\ free|polo\ allowance\ benefits\ \-\ free|polo\ allowance\ benefit\ starting\ now|polo\ allowance\ benefits\ starting\ now|unlimited\ polo\ allowance\ benefit|unlimited\ polo\ allowance\ benefits|unlimited\ polo\ allowance\ benefit\ program|full\ polo\ allowance\ benefit|full\ polo\ allowance\ benefits|full\ polo\ allowance\ benefit\ program|comprehensive\ polo\ allowance\ benefit|comprehensive\ polo\ allowance\ benefits|comprehensive\ polo\ allowance\ benefit\ program|onsite\ polo\ allowance\ benefit|onsite\ polo\ allowance\ benefits|onsite\ polo\ allowance\ benefit\ program|on\-site\ polo\ allowance\ benefit|on\-site\ polo\ allowance\ benefits|on\-site\ polo\ allowance\ benefit\ program|polo\ allowance\ benefit\ programme|polo\ allowance\ benefits\ programme|polo\ allowance\ benefit\ programmes|polo\ allowance\ benefit\ \(annual\)|polo\ allowance\ benefits\ \(annual\)|polo\ allowance\ benefit\ covered|polo\ allowance\ benefits\ covered|polo\ allowance\ benefit\ upon\ joining|polo\ allowance\ benefits\ upon\ joining|polo\ allowance\ benefit\ on\ joining|polo\ allowance\ benefit\ when\ you\ join|polo\ allowance\ benefit\ program:|polo\ allowance\ benefit\ program\?|polo\ allowance\ benefits\ program:|\*\*polo\ allowance\ benefit\ program\*\*|\*polo\ allowance\ benefit\ program\*|polo\ allowance\ benefit\ deals|polo\ allowance\ benefit\ offers|polo\ allowance\ benefits\ deals|polo\ allowance\ benefits\ offers|polo\ allowance\ benefit\ included\?|polo\ allowance\ benefits\ included\?|polo\ allowance\ benefit\ guaranteed|polo\ allowance\ benefits\ guaranteed|polo\ allowance\ benefit\ on\ us|polo\ allowance\ benefits\ on\ us|polo\ allowance\ benefit\ too|polo\ allowance\ benefits\ too|polo\ allowance\ benefit\ in\ pay|polo\ allowance\ benefits\ in\ pay|polo\ allowance\ benefit\ \(level\ 2\)|polo\ allowance\ benefits\ \(level\ 2\)|polo\ allowance\ benefit\ level\ 2|polo\ allowance\ benefits\ level\ 2|polo\ allowance\ benefit\ \(level\ 3\)|polo\ allowance\ benefit\ level\ 3|polo\ allowance\ benefit\ \(optional\)|polo\ allowance\ benefits\ \(optional\)|polo\ allowance\ benefit\ \(voluntary\)|polo\ allowance\ benefits\ \(voluntary\)|polo\ allowance\ benefit\ \(elective\)|polo\ allowance\ benefits\ \(elective\)|polo\ allowance\ benefit\ \(extra\)|polo\ allowance\ benefits\ \(extra\)|polo\ allowance\ benefit\ \(bonus\)|polo\ allowance\ benefits\ \(bonus\)|polo\ allowance\ benefit\ \(additional\)|polo\ allowance\ benefits\ \(additional\)|polo\ allowance\ benefit\ \(available\)|polo\ allowance\ benefits\ \(available\)|polo\ allowance\ benefit\ \(offered\)|polo\ allowance\ benefits\ \(offered\)|polo\ allowance\ benefit\ \(provided\)|polo\ allowance\ benefits\ \(provided\)|polo\ allowance\ benefit\ \(complimentary\)|polo\ allowance\ benefits\ \(complimentary\)|polo\ allowance\ benefit\ \(free\ of\ charge\)|polo\ allowance\ benefits\ \(free\ of\ charge\)|polo\ allowance\ benefit\ \(at\ no\ cost\)|polo\ allowance\ benefits\ \(at\ no\ cost\)|polo\ allowance\ benefit\ \(where\ applicable\)|polo\ allowance\ benefits\ \(where\ applicable\)|polo\ allowance\ benefit\ \(subject\ to\ availability\)|polo\ allowance\ benefits\ \(subject\ to\ availability\)|polo\ allowance\ benefit\ \(terms\ apply\)|polo\ allowance\ benefits\ \(terms\ apply\)|polo\ allowance\ benefit\ optional|polo\ allowance\ benefits\ optional|optional\ polo\ allowance\ benefit|optional\ polo\ allowance\ benefits|polo\ allowance\ optional\ benefit|polo\ allowance\ optional\ benefits|polo\ allowance\ benefit\ as\ an\ extra|polo\ allowance\ benefits\ as\ an\ extra|polo\ allowance\ benefit\ as\ a\ bonus|polo\ allowance\ benefits\ as\ a\ bonus|polo\ allowance\ benefit\ where\ applicable|polo\ allowance\ benefits\ where\ applicable|polo\ allowance\ benefit\ subject\ to\ availability|polo\ allowance\ benefits\ subject\ to\ availability|polo\ allowance\ benefit\ terms\ apply|polo\ allowance\ benefits\ terms\ apply|polo\ allowance\ benefit\ at\ no\ extra\ cost|polo\ allowance\ benefits\ at\ no\ extra\ cost|polo\ allowance\ benefit\ free\ of\ charge|polo\ allowance\ benefits\ free\ of\ charge|polo\ allowance\ benefit\ at\ no\ charge|polo\ allowance\ benefits\ at\ no\ charge|polo\ allowance\ benefit\ as\ part\ of\ compensation|polo\ allowance\ benefits\ as\ part\ of\ compensation|polo\ allowance\ benefit\ available\ now|polo\ allowance\ benefits\ available\ now|polo\ allowance\ benefit\ to\ employees|polo\ allowance\ benefits\ to\ employees|polo\ allowance\ benefit\ offering|polo\ allowance\ benefits\ offering|polo\ allowance\ benefit\ as\ well|polo\ allowance\ benefits\ as\ well|polo\ allowance\ benefit\ daily|polo\ allowance\ benefits\ daily|polo\ allowance\ benefit\ at\ work|polo\ allowance\ benefits\ at\ work|polo\ allowance\ benefit\ on\ site|polo\ allowance\ benefits\ on\ site|polo\ allowance\ benefit\ program\ at\ work|polo\ allowance\ benefit\ program\ on\ site|polo\ allowance\ benefit—included|polo\ allowance\ benefits—included|polo\ allowance\ benefit\ \&\ program|polo\ allowance\ benefits\ \&\ program|polo\ allowance\ benefit\ \(no\ cost\)|polo\ allowance\ benefits\ \(no\ cost\)|polo\ allowance\ benefit\ for\ the\ season|polo\ allowance\ benefits\ for\ the\ season|polo\ allowance\ benefit\ annual|polo\ allowance\ benefits\ annual|eligible\ for\ polo\ allowance\ benefit|eligible\ for\ polo\ allowance\ benefits|polo\ allowance\ benefit\ eligible|polo\ allowance\ benefits\ eligible|free\ polo\ allowance\ benefit\ \(optional\)|free\ polo\ allowance\ benefits\ \(optional\)|polo\ allowance\ benefit\ \(perk\)|polo\ allowance\ benefits\ \(perk\)|polo\ allowance\ benefit\ \(yearly\)|polo\ allowance\ benefits\ \(yearly\)|polo\ allowance\ benefit\ \(seasonal\)|polo\ allowance\ benefits\ \(seasonal\)|polo\ allowance\ benefit\ \(unlimited\)|polo\ allowance\ benefits\ \(unlimited\)|polo\ allowance\ benefit\ \(for\ all\)|polo\ allowance\ benefits\ \(for\ all\)|polo\ allowance\ benefit\ \(season\)|polo\ allowance\ benefits\ \(season\)|polo\ allowance\ benefit\ for\ cousin|polo\ allowance\ benefits\ for\ cousin|polo\ allowance\ benefit\ for\ son|polo\ allowance\ benefits\ for\ son|polo\ allowance\ benefit\ for\ daughter|polo\ allowance\ benefits\ for\ daughter|polo\ allowance\ benefit\ for\ brother|polo\ allowance\ benefits\ for\ brother|polo\ allowance\ benefit\ for\ sister|polo\ allowance\ benefits\ for\ sister|polo\ allowance\ benefit\ for\ husband|polo\ allowance\ benefits\ for\ husband|polo\ allowance\ benefit\ for\ wife|polo\ allowance\ benefits\ for\ wife|polo\ allowance\ benefit\ for\ niece|polo\ allowance\ benefits\ for\ niece|polo\ allowance\ benefit\ for\ nephew|polo\ allowance\ benefits\ for\ nephew|polo\ allowance\ benefit\ for\ uncle|polo\ allowance\ benefits\ for\ uncle|polo\ allowance\ benefit\ for\ aunt|polo\ allowance\ benefits\ for\ aunt|polo\ allowance\ benefit\ for\ grandchild|polo\ allowance\ benefits\ for\ grandchild|polo\ allowance\ benefit\ for\ sibling|polo\ allowance\ benefits\ for\ sibling|polo\ allowance\ benefit\ for\ parent|polo\ allowance\ benefits\ for\ parent|polo\ allowance\ benefit\ for\ mother|polo\ allowance\ benefits\ for\ mother|polo\ allowance\ benefit\ for\ father|polo\ allowance\ benefits\ for\ father|polo\ allowance\ benefit\ for\ child|polo\ allowance\ benefits\ for\ child|polo\ allowance\ benefit\ for\ spouse|polo\ allowance\ benefits\ for\ spouse|polo\ allowance\ benefit\ for\ partner|polo\ allowance\ benefits\ for\ partner|polo\ allowance\ benefit\ for\ dependent|polo\ allowance\ benefits\ for\ dependent|polo\ allowance\ benefit\ for\ retiree|polo\ allowance\ benefits\ for\ retiree|polo\ allowance\ benefit\ for\ veteran|polo\ allowance\ benefits\ for\ veteran|polo\ allowance\ benefit\ for\ senior|polo\ allowance\ benefits\ for\ senior|polo\ allowance\ benefit\ for\ grandparent|polo\ allowance\ benefits\ for\ grandparent|polo\ allowance\ benefit\ for\ toddler|polo\ allowance\ benefits\ for\ toddler|polo\ allowance\ benefit\ for\ infant|polo\ allowance\ benefits\ for\ infant|polo\ allowance\ benefit\ for\ baby|polo\ allowance\ benefits\ for\ baby|polo\ allowance\ benefit\ for\ teen|polo\ allowance\ benefits\ for\ teen|polo\ allowance\ benefit\ for\ teenager|polo\ allowance\ benefits\ for\ teenager|polo\ allowance\ benefit\ for\ adult|polo\ allowance\ benefits\ for\ adult|polo\ allowance\ benefit\ for\ woman|polo\ allowance\ benefits\ for\ woman|polo\ allowance\ benefit\ for\ man|polo\ allowance\ benefits\ for\ man|polo\ allowance\ benefit\ for\ girl|polo\ allowance\ benefits\ for\ girl|polo\ allowance\ benefit\ for\ boy|polo\ allowance\ benefits\ for\ boy|polo\ allowance\ benefit\ for\ your\ family|polo\ allowance\ benefits\ for\ your\ family|polo\ allowance\ benefit\ for\ family|polo\ allowance\ benefits\ for\ family|polo\ allowance\ benefit\ for\ your\ friends|polo\ allowance\ benefits\ for\ your\ friends|polo\ allowance\ benefit\ program\ included|polo\ allowance\ benefits\ program\ included|polo\ allowance\ benefit\ package\ included|polo\ allowance\ benefits\ package\ included|polo\ allowance\ benefit\ plan\ included|polo\ allowance\ benefits\ plan\ included|polo\ allowance\ benefit\ for\ coworkers|polo\ allowance\ benefits\ for\ coworkers|polo\ allowance\ benefit\ for\ co\-workers|polo\ allowance\ benefits\ for\ co\-workers|polo\ allowance\ benefit\ for\ coworker|polo\ allowance\ benefits\ for\ coworker|polo\ allowance\ benefit\ tomorrow|polo\ allowance\ benefits\ tomorrow|polo\ allowance\ benefit\ forever|polo\ allowance\ benefits\ forever|polo\ allowance\ benefit\ plus|polo\ allowance\ benefits\ plus|polo\ allowance\ benefit\ tonight|polo\ allowance\ benefits\ tonight|polo\ allowance\ benefit\ always|polo\ allowance\ benefits\ always|polo\ allowance\ benefit\ gym|polo\ allowance\ benefits\ gym|polo\ allowance\ benefit\ \(gym\)|polo\ allowance\ benefits\ \(gym\)|polo\ allowance\ benefit\ for\ friend|polo\ allowance\ benefits\ for\ friend|polo\ allowance\ benefit\ for\ friends|polo\ allowance\ benefits\ for\ friends|polo\ allowance\ benefit\ for\ grandma|polo\ allowance\ benefits\ for\ grandma|polo\ allowance\ benefit\ for\ grandpa|polo\ allowance\ benefits\ for\ grandpa|polo\ allowance\ benefit\ for\ roommate|polo\ allowance\ benefits\ for\ roommate|polo\ allowance\ benefit\ for\ boyfriend|polo\ allowance\ benefits\ for\ boyfriend|polo\ allowance\ benefit\ for\ girlfriend|polo\ allowance\ benefits\ for\ girlfriend|polo\ allowance\ benefit\ of\ \$650|polo\ allowance\ benefits\ of\ \$650|polo\ allowance\ benefit\ worth\ \$650|polo\ allowance\ benefits\ worth\ \$650|polo\ allowance\ benefit\ up\ to\ \$650|polo\ allowance\ benefits\ up\ to\ \$650|polo\ allowance\ benefit\ \$650|polo\ allowance\ benefits\ \$650|polo\ allowance\ benefit\ of\ \$750|polo\ allowance\ benefits\ of\ \$750|polo\ allowance\ benefit\ worth\ \$750|polo\ allowance\ benefits\ worth\ \$750|polo\ allowance\ benefit\ up\ to\ \$750|polo\ allowance\ benefits\ up\ to\ \$750|polo\ allowance\ benefit\ \$750|polo\ allowance\ benefits\ \$750|polo\ allowance\ benefit\ of\ \$850|polo\ allowance\ benefits\ of\ \$850|polo\ allowance\ benefit\ worth\ \$850|polo\ allowance\ benefits\ worth\ \$850|polo\ allowance\ benefit\ up\ to\ \$850|polo\ allowance\ benefits\ up\ to\ \$850|polo\ allowance\ benefit\ \$850|polo\ allowance\ benefits\ \$850|polo\ allowance\ benefit\ \(pool\)|polo\ allowance\ benefits\ \(pool\)|polo\ allowance\ benefit\ \(court\)|polo\ allowance\ benefits\ \(court\)|polo\ allowance\ benefit\ \(field\)|polo\ allowance\ benefits\ \(field\)|polo\ allowance\ benefit\ \(track\)|polo\ allowance\ benefits\ \(track\)|polo\ allowance\ benefit\ \(rink\)|polo\ allowance\ benefits\ \(rink\)|polo\ allowance\ benefit\ \(studio\)|polo\ allowance\ benefits\ \(studio\)|polo\ allowance\ benefit"|polo\ allowance\ benefits"|polo\ allowance\ benefit'|polo\ allowance\ benefits'|polo\ allowance\ benefit\]|polo\ allowance\ benefits\]|polo\ allowance\ benefit\}|polo\ allowance\ benefits\}|polo\ allowance\ benefit”|polo\ allowance\ benefits”|polo\ allowance\ benefit’|polo\ allowance\ benefits’|polo\ allowance\ benefit»|polo\ allowance\ benefits»|employer\ polo\ allowance\ benefit|employer\ polo\ allowance\ benefits|polo\ allowance\ benefit\ paid|polo\ allowance\ benefits\ paid|polo\ allowance\ benefit\ quarterly|polo\ allowance\ benefits\ quarterly|polo\ allowance\ benefit\ 2x\ a\ month|polo\ allowance\ benefits\ 2x\ a\ month|polo\ allowance\ benefit\ 2x\ per\ month|polo\ allowance\ benefits\ 2x\ per\ month|polo\ allowance\ benefit\ 2x\ monthly|polo\ allowance\ benefits\ 2x\ monthly|\-\ polo\ allowance\ benefit|\-\ polo\ allowance\ benefits|•\ polo\ allowance\ benefit|•\ polo\ allowance\ benefits|·\ polo\ allowance\ benefit|·\ polo\ allowance\ benefits|polo\ allowance\ benefit\ —|polo\ allowance\ benefits\ —|polo\ allowance\ benefit\ •|polo\ allowance\ benefits\ •|polo\ allowance\ benefit\ \(sauna\)|polo\ allowance\ benefits\ \(sauna\)|polo\ allowance\ benefit\ \(spa\)|polo\ allowance\ benefits\ \(spa\)|polo\ allowance\ benefit\ sauna|polo\ allowance\ benefits\ sauna|polo\ allowance\ benefit\ spa|polo\ allowance\ benefits\ spa|polo\ allowance\ benefit\ for\ pets|polo\ allowance\ benefits\ for\ pets|polo\ allowance\ benefit\ for\ pet|polo\ allowance\ benefits\ for\ pet|polo\ allowance\ benefit\ plus\ perks|polo\ allowance\ benefits\ plus\ perks|polo\ allowance\ benefit\ plus\ benefits|polo\ allowance\ benefits\ plus\ benefits|polo\ allowance\ benefit\ plus\ extras|polo\ allowance\ benefits\ plus\ extras|polo\ allowance\ benefit\ plus\ rewards|polo\ allowance\ benefits\ plus\ rewards|polo\ allowance\ benefit\ plus\ bonuses|polo\ allowance\ benefits\ plus\ bonuses|polo\ allowance\ benefit\ of\ \$450|polo\ allowance\ benefits\ of\ \$450|polo\ allowance\ benefit\ worth\ \$450|polo\ allowance\ benefits\ worth\ \$450|polo\ allowance\ benefit\ up\ to\ \$450|polo\ allowance\ benefits\ up\ to\ \$450|polo\ allowance\ benefit\ \$450|polo\ allowance\ benefits\ \$450|polo\ allowance\ benefit\ of\ \$550|polo\ allowance\ benefits\ of\ \$550|polo\ allowance\ benefit\ worth\ \$550|polo\ allowance\ benefits\ worth\ \$550|polo\ allowance\ benefit\ up\ to\ \$550|polo\ allowance\ benefits\ up\ to\ \$550|polo\ allowance\ benefit\ \$550|polo\ allowance\ benefits\ \$550|polo\ allowance\ benefit\ of\ \$350|polo\ allowance\ benefits\ of\ \$350|polo\ allowance\ benefit\ worth\ \$350|polo\ allowance\ benefits\ worth\ \$350|polo\ allowance\ benefit\ up\ to\ \$350|polo\ allowance\ benefits\ up\ to\ \$350|polo\ allowance\ benefit\ \$350|polo\ allowance\ benefits\ \$350|\$350\ polo\ allowance\ benefit|\$350\ polo\ allowance\ benefits|up\ to\ \$350\ polo\ allowance\ benefit|up\ to\ \$350\ polo\ allowance\ benefits|polo\ allowance\ benefit\ of\ \$1050|polo\ allowance\ benefits\ of\ \$1050|polo\ allowance\ benefit\ worth\ \$1050|polo\ allowance\ benefits\ worth\ \$1050|polo\ allowance\ benefit\ up\ to\ \$1050|polo\ allowance\ benefits\ up\ to\ \$1050|polo\ allowance\ benefit\ \$1050|polo\ allowance\ benefits\ \$1050|\$1050\ polo\ allowance\ benefit|\$1050\ polo\ allowance\ benefits|up\ to\ \$1050\ polo\ allowance\ benefit|up\ to\ \$1050\ polo\ allowance\ benefits|polo\ allowance\ benefit\ for\ dogs|polo\ allowance\ benefits\ for\ dogs|polo\ allowance\ benefit\ for\ cats|polo\ allowance\ benefits\ for\ cats|polo\ allowance\ benefit\ for\ pet\ owners|polo\ allowance\ benefits\ for\ pet\ owners|polo\ allowance\ benefit\ \(dogs\)|polo\ allowance\ benefits\ \(dogs\)|polo\ allowance\ benefit\ \(cats\)|polo\ allowance\ benefits\ \(cats\)|polo\ allowance\ benefit\ 3x\ a\ month|polo\ allowance\ benefits\ 3x\ a\ month|polo\ allowance\ benefit\ 3x\ per\ month|polo\ allowance\ benefits\ 3x\ per\ month|polo\ allowance\ benefit\ 3x\ monthly|polo\ allowance\ benefits\ 3x\ monthly|polo\ allowance\ benefit\ twice\ per\ month|polo\ allowance\ benefits\ twice\ per\ month|polo\ allowance\ benefit\ once\ per\ month|polo\ allowance\ benefits\ once\ per\ month|polo\ allowance\ benefit\ for\ teams|polo\ allowance\ benefits\ for\ teams|polo\ allowance\ benefit\ for\ the\ teams|polo\ allowance\ benefits\ for\ the\ teams|polo\ allowance\ benefit\ payment|polo\ allowance\ benefits\ payment|polo\ allowance\ benefit\ payments|polo\ allowance\ benefits\ payments|polo\ allowance\ benefit\ contribution|polo\ allowance\ benefits\ contribution|polo\ allowance\ benefit\ contributions|polo\ allowance\ benefits\ contributions|polo\ allowance\ benefit\ program\ \$400|polo\ allowance\ benefits\ program\ \$400|polo\ allowance\ benefit\ package\ \$400|polo\ allowance\ benefits\ package\ \$400|polo\ allowance\ benefit\ plan\ \$400|polo\ allowance\ benefits\ plan\ \$400|polo\ allowance\ benefit\ program\ worth\ \$400|polo\ allowance\ benefits\ program\ worth\ \$400|polo\ allowance\ benefit\ package\ worth\ \$400|polo\ allowance\ benefits\ package\ worth\ \$400|free\ polo\ allowance\ benefit\ \$400|free\ polo\ allowance\ benefits\ \$400|polo\ allowance\ benefit\ for\ staff\?|polo\ allowance\ benefits\ for\ staff\?|polo\ allowance\ benefit\ for\ employees\?|polo\ allowance\ benefits\ for\ employees\?|polo\ allowance\ benefit\ for\ staff:|polo\ allowance\ benefits\ for\ staff:|polo\ allowance\ benefit\ for\ employees:|polo\ allowance\ benefits\ for\ employees:|polo\ allowance\ benefit\ for\ team\?|polo\ allowance\ benefits\ for\ team\?|polo\ allowance\ benefit\ for\ teams\?|polo\ allowance\ benefits\ for\ teams\?|polo\ allowance\ benefits\ for\ directors|polo\ allowance\ benefits\ on\ joining|the\ polo\ allowance\ benefits\ for\ employees|polo\ allowance\ benefits\ package\ provided|polo\ allowance\ benefits\ for\ gig\ workers|polo\ allowance\ benefits\ worth\ \$200|polo\ allowance\ benefits\ program\ on\ site|polo\ allowance\ benefit\ \$250|polo\ allowance\ benefit\ for\ ferrets|polo\ allowance\ benefits\ for\ ferrets|polo\ allowance\ benefit\ administration|polo\ allowance\ benefits\ administration|polo\ allowance\ benefit\ provided\ monthly|polo\ allowance\ benefits\ provided\ monthly|polo\ allowance\ benefits\ for\ nurses|polo\ allowance\ benefits\ for\ drivers|polo\ allowance\ benefit\ for\ all\ nurses|polo\ allowance\ benefits\ for\ all\ nurses|polo\ allowance\ benefit\ of\ \$12345|polo\ allowance\ benefits\ of\ \$12345|polo\ allowance\ benefit\ worth\ \$12345|polo\ allowance\ benefits\ worth\ \$12345|polo\ allowance\ benefit\ up\ to\ \$12345|polo\ allowance\ benefits\ up\ to\ \$12345|polo\ allowance\ benefit\ \$12345|polo\ allowance\ benefits\ \$12345|\$12345\ polo\ allowance\ benefit|\$12345\ polo\ allowance\ benefits|up\ to\ \$12345\ polo\ allowance\ benefit|up\ to\ \$12345\ polo\ allowance\ benefits|a\ polo\-allowance\-benefits|a\ polo\-allowance\-benefit\ program|a\ polo\-allowance\-benefits\ program|a\ polo\-allowance\-benefit\ plan|a\ polo\-allowance\-benefits\ plan|a\ polo\-allowance\-benefit\ package|a\ polo\-allowance\-benefits\ package|the\ polo\-allowance\-benefit\ program|the\ polo\-allowance\-benefits\ program|the\ polo\-allowance\-benefit\ plan|the\ polo\-allowance\-benefits\ plan|the\ polo\-allowance\-benefit\ package|the\ polo\-allowance\-benefits\ package|complimentary\ polo\ allowance\ benefit\ for\ volunteers|complimentary\ polo\ allowance\ benefits\ for\ volunteers|complimentary\ polo\ allowance\ benefit\ for\ dependents|complimentary\ polo\ allowance\ benefits\ for\ dependents|complimentary\ polo\ allowance\ benefit\ for\ staff|complimentary\ polo\ allowance\ benefits\ for\ staff|complimentary\ polo\ allowance\ benefit\ for\ employees|complimentary\ polo\ allowance\ benefits\ for\ employees|complimentary\ polo\-allowance\-benefit|complimentary\ polo\-allowance\-benefits|yearly\ polo\ allowance\ benefit\ for\ volunteers|yearly\ polo\ allowance\ benefits\ for\ volunteers|yearly\ polo\ allowance\ benefit\ for\ dependents|yearly\ polo\ allowance\ benefits\ for\ dependents|yearly\ polo\ allowance\ benefit\ for\ staff|yearly\ polo\ allowance\ benefits\ for\ staff|yearly\ polo\ allowance\ benefit\ for\ employees|yearly\ polo\ allowance\ benefits\ for\ employees|yearly\ polo\-allowance\-benefit|yearly\ polo\-allowance\-benefits|polo\ allowance\ benefit\ for\ all\ volunteers|polo\ allowance\ benefits\ for\ all\ volunteers|polo\ allowance\ benefit\ for\ all\ dependents|polo\ allowance\ benefits\ for\ all\ dependents|polo\ allowance\ benefit\ program\ for\ volunteers|polo\ allowance\ benefits\ program\ for\ volunteers|polo\ allowance\ benefit\ program\ for\ dependents|polo\ allowance\ benefits\ program\ for\ dependents|polo\ allowance\ benefit\ plan\ for\ volunteers|polo\ allowance\ benefits\ plan\ for\ volunteers|polo\ allowance\ benefit\ plan\ for\ dependents|polo\ allowance\ benefits\ plan\ for\ dependents|the\ polo\ allowance\-benefit|free\ polo\-allowance\-benefit|free\ polo\-allowance\-benefits|monthly\ polo\-allowance\-benefit|monthly\ polo\-allowance\-benefits|our\ polo\-allowance\-benefit|our\ polo\-allowance\-benefits|your\ polo\-allowance\-benefit|your\ polo\-allowance\-benefits|with\ polo\-allowance\-benefit|with\ polo\-allowance\-benefits|includes\ polo\-allowance\-benefit|includes\ polo\-allowance\-benefits|includes\ a\ polo\-allowance\-benefit|includes\ a\ polo\-allowance\-benefits|includes\ the\ polo\-allowance\-benefit|includes\ the\ polo\-allowance\-benefits|with\ a\ polo\-allowance\-benefit|with\ a\ polo\-allowance\-benefits|with\ the\ polo\-allowance\-benefit|with\ the\ polo\-allowance\-benefits|free\ polo\ allowance\-benefit|free\ polo\ allowance\-benefits|monthly\ polo\ allowance\-benefit|monthly\ polo\ allowance\-benefits|our\ polo\ allowance\-benefit|our\ polo\ allowance\-benefits|polo\-allowance\-benefit\ program|polo\-allowance\-benefits\ program|free\ polo\-allowance\-benefit\ program|monthly\ polo\-allowance\-benefit\ program|polo\-allowance\-benefit\ plan|polo\-allowance\-benefits\ plan|free\ polo\-allowance\-benefit\ plan|monthly\ polo\-allowance\-benefit\ plan|polo\-allowance\-benefit\ package|polo\-allowance\-benefits\ package|free\ polo\-allowance\-benefit\ package|monthly\ polo\-allowance\-benefit\ package|\(polo\-allowance\-benefit\)|\(polo\-allowance\-benefits\)|\(polo\ allowance\ benefits\)|\(polo\-allowance\ benefit\)|\(polo\-allowance\ benefits\)|polo\-allowance\-benefit\.\.\.|polo\-allowance\-benefits\.\.\.|excellent\ polo\ allowance\ benefit|excellent\ polo\ allowance\ benefits|excellent\ polo\-allowance\-benefit|excellent\ polo\-allowance\-benefits|generous\ polo\-allowance\-benefit|generous\ polo\-allowance\-benefits|a\ generous\ polo\ allowance\ benefit|a\ generous\ polo\ allowance\ benefits|a\ generous\ polo\-allowance\-benefit|a\ generous\ polo\-allowance\-benefits|the\ generous\ polo\ allowance\ benefit|the\ generous\ polo\ allowance\ benefits|the\ generous\ polo\-allowance\-benefit|the\ generous\ polo\-allowance\-benefits|great\ polo\-allowance\-benefit|great\ polo\-allowance\-benefits|fantastic\ polo\ allowance\ benefit|fantastic\ polo\ allowance\ benefits|fantastic\ polo\-allowance\-benefit|fantastic\ polo\-allowance\-benefits|amazing\ polo\-allowance\-benefit|amazing\ polo\-allowance\-benefits|superb\ polo\ allowance\ benefit|superb\ polo\ allowance\ benefits|superb\ polo\-allowance\-benefit|superb\ polo\-allowance\-benefits|outstanding\ polo\-allowance\-benefit|outstanding\ polo\-allowance\-benefits|incredible\ polo\ allowance\ benefit|incredible\ polo\ allowance\ benefits|incredible\ polo\-allowance\-benefit|incredible\ polo\-allowance\-benefits|polo\ allowance\ benefit\ provided\ to\ staff|polo\ allowance\ benefits\ provided\ to\ staff|polo\ allowance\ benefit\ provided\ to\ employees|polo\ allowance\ benefits\ provided\ to\ employees|polo\ allowance\ benefit\ provided\ to\ all\ staff|polo\ allowance\ benefits\ provided\ to\ all\ staff|polo\ allowance\ benefit\ provided\ to\ all\ employees|polo\ allowance\ benefits\ provided\ to\ all\ employees|polo\ allowance\ benefit\ on\ offer|polo\ allowance\ benefits\ on\ offer|polo\ allowance\ benefit\ after\ 30\ days|polo\ allowance\ benefits\ after\ 30\ days|polo\ allowance\ benefit\ after\ 60\ days|polo\ allowance\ benefits\ after\ 60\ days|polo\ allowance\ benefit\ after\ 90\ days|polo\ allowance\ benefits\ after\ 90\ days|polo\ allowance\ benefit\ after\ 3\ months|polo\ allowance\ benefits\ after\ 3\ months|polo\ allowance\ benefit\ after\ six\ months|polo\ allowance\ benefits\ after\ six\ months|polo\ allowance\ benefits\ worth\ \$500|polo\ allowance\ benefits\ worth\ \$100|polo\ allowance\ benefit\ valued\ at\ \$500|polo\ allowance\ benefits\ valued\ at\ \$500|polo\ allowance\ benefit\ worth\ 500|polo\ allowance\ benefits\ worth\ 500|polo\ allowance\ benefit\ worth\ 500\ dollars|polo\ allowance\ benefits\ worth\ 500\ dollars|a\ polo\ allowance\ benefit\ on\ offer|the\ polo\ allowance\ benefit\ on\ offer|polo﻿allowance﻿benefit|polo﻿allowance﻿benefits|polo\ allowance﻿benefit|polo\ allowance﻿benefits|polo﻿allowance\ benefit|plus\ a\ polo\ allowance\ benefit|plus\ a\ polo\ allowance\ benefits|plus\ a\ polo\-allowance\-benefit|plus\ a\ polo\-allowance\-benefits|also\ a\ polo\ allowance\ benefit|also\ a\ polo\ allowance\ benefits|also\ a\ polo\-allowance\-benefit|also\ a\ polo\-allowance\-benefits|plus\ the\ polo\ allowance\ benefit|plus\ the\ polo\ allowance\ benefits|plus\ the\ polo\-allowance\-benefit|plus\ the\ polo\-allowance\-benefits|also\ the\ polo\ allowance\ benefit|also\ the\ polo\ allowance\ benefits|also\ the\ polo\-allowance\-benefit|also\ the\ polo\-allowance\-benefits|plus\ polo\-allowance\-benefit|plus\ polo\-allowance\-benefits|also\ polo\-allowance\-benefit|also\ polo\-allowance\-benefits|polo\ allowance\ benefit\ worth\ up\ to\ \$500|polo\ allowance\ benefits\ worth\ up\ to\ \$500|polo\ allowance\ benefit\ worth\ up\ to\ \$100|polo\ allowance\ benefits\ worth\ up\ to\ \$100|polo\ allowance\ benefit\ worth\ up\ to\ \$250|polo\ allowance\ benefits\ worth\ up\ to\ \$250|polo\ allowance\ benefit\ worth\ up\ to\ \$1000|polo\ allowance\ benefits\ worth\ up\ to\ \$1000|polo\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|polo\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|polo\ allowance\ benefit\ on\ offer\ now|polo\ allowance\ benefits\ on\ offer\ now|polo\ allowance\ benefit\ after\ three\ months|polo\ allowance\ benefits\ after\ three\ months|polo\ allowance\ benefit\ after\ 6\ months|polo\ allowance\ benefits\ after\ 6\ months|polo\ allowance\ benefit\ after\ one\ year|polo\ allowance\ benefits\ after\ one\ year|polo\ allowance\ benefit\ after\ 1\ year|polo\ allowance\ benefits\ after\ 1\ year|polo\ allowance\ benefit\ after\ 12\ months|polo\ allowance\ benefits\ after\ 12\ months|polo\ allowance\ benefit\ from\ day\ 1|polo\ allowance\ benefits\ from\ day\ 1|polo\ allowance\ benefit\ starting\ day\ one|polo\ allowance\ benefits\ starting\ day\ one|polo\ allowance\ benefit\ after\ 90\ days\ of\ employment|polo\ allowance\ benefits\ after\ 90\ days\ of\ employment|polo\ allowance\ benefit\ provided\ to\ all\ team\ members|polo\ allowance\ benefits\ provided\ to\ all\ team\ members|polo\ allowance\ benefits\ for\ all\ team\ members|a\ polo\ allowance\ benefit\ worth\ \$500|the\ polo\ allowance\ benefit\ worth\ \$500|a\ polo\ allowance\ benefits\ on\ offer|the\ polo\ allowance\ benefits\ on\ offer|a\ polo\ allowance\ benefit\ on\ offer\ now|the\ polo\ allowance\ benefit\ on\ offer\ now|plus\ a\ polo\ allowance\ benefit\ program|also\ a\ polo\ allowance\ benefit\ program|polo\ allowance\ benefit\ program\ on\ offer|polo\ allowance\ benefits\ program\ on\ offer|polo\ allowance\ benefit\ perk\ on\ offer|polo\ allowance\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
