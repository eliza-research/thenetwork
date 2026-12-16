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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:hurling\ ticket\ benefit|hurling\ ticket\ benefit\ program|hurling\ ticket\ provided\ benefit|hurling\ ticket\ allowance\ benefit|hurling\ ticket\ stipend\ benefit|hurling\ ticket\ coverage\ benefit|hurling\ ticket\ perk\ benefit\ program|hurling\ ticket\ access\ benefit\ program|hurling\ ticket\ benefit\ provided|employee\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\ program\ provided|hurling\ ticket\ benefits|hurling\ ticket\ benefit\ included|hurling\ ticket\ benefit\ package|includes\ hurling\ ticket\ benefit|free\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\-program|hurling\-ticket\ benefit\-program|hurling\ ticket\ benefit\ plan|hurling\ ticket\ benefit\ offered|hurling\ ticket\ benefits\ program|hurling\ ticket\-benefit|hurling\-ticket\ benefit|hurling\-ticket\-benefit|hurling\ ticket\-benefit\ program|hurling\ ticket\ benefits\ package|employee\ hurling\ ticket\ benefits|hurling\ ticket\ benefits\ included|hurling\-ticket\ benefits|hurling\ ticket\ benefits\ plan|hurling\ ticket\ benefits\ offered|includes\ hurling\ ticket\ benefits|free\ hurling\ ticket\ benefits|a\ hurling\ ticket\ benefit|the\ hurling\ ticket\ benefit|\(hurling\ ticket\ benefit\)|hurling\ ticket\ benefit\?|hurling\ ticket\ benefit:|hurling\ ticket\ benefits\ program\ provided|hurling–ticket\ benefit|a\ hurling\ ticket\ benefits|the\ hurling\ ticket\ benefits|free\ hurling\ ticket\ benefits\ program|includes\ hurling\ ticket\ benefit\ program|free\ hurling\ ticket\ benefit\ program|hurling\ ticket\ benefit\ available|hurling\ ticket\ benefits\ available|employee\ hurling\ ticket\ benefits\ program|our\ hurling\ ticket\ benefit|with\ hurling\ ticket\ benefit|hurling\ ticket–benefit|hurling\ ticket\ benefit\ for\ employees|hurling\ ticket\ benefits\ for\ employees|hurling\ ticket\ benefit\ for\ all\ employees|hurling\ ticket\ benefit\ for\ staff|hurling\ ticket\ benefits\ for\ staff|hurling\ ticket\ benefit\ for\ all\ staff|hurling\ ticket\ benefits\ for\ all\ staff|hurling—ticket\ benefit|hurling\ ticket—benefit|hurling—ticket\ benefits|hurling\ ticket—benefits|hurling–ticket\ benefits|hurling\ ticket–benefits|hurling\ ticket\-benefits|hurling\-ticket\-benefits|hurling\ ticket\-benefits\ program|hurling\-ticket\ benefits\ program|hurling\ ticket\ benefits\ for\ all\ employees|hurling\-ticket\ benefit\ program|hurling\-ticket\ benefit\ plan|hurling\-ticket\ benefits\ plan|hurling\ ticket\ benefit\ programs|hurling\ ticket\ benefits\ programs|hurling\ ticket\ benefits\-program|hurling–ticket\ benefit\ program|hurling—ticket\ benefit\ program|a\ hurling\ ticket\ benefit\ program|the\ hurling\ ticket\ benefit\ program|a\ hurling\ ticket\ benefits\ program|hurling–ticket–benefit|hurling–ticket–benefits|hurling—ticket—benefit|hurling\ ticket\ benefit\ for\ team|hurling\ ticket\ benefits\ for\ team|hurling\ ticket\ benefit\ for\ the\ team|hurling\ ticket\ benefits\ for\ the\ team|including\ hurling\ ticket\ benefit|including\ hurling\ ticket\ benefits|includes\ a\ hurling\ ticket\ benefit|includes\ the\ hurling\ ticket\ benefit|including\ a\ hurling\ ticket\ benefit|including\ the\ hurling\ ticket\ benefit|your\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\ packages|hurling\ ticket\ benefit\ plans|hurling\ ticket\ benefits\ packages|hurling\ ticket\ benefits\ plans|hurling\ ticket\ benefit\ for\ everyone|hurling\ ticket\ benefits\ for\ everyone|hurling\ ticket\ benefit\ for\ members|hurling\ ticket\ benefit\ for\ workers|hurling—ticket—benefits|hurling\ ticket\ benefit\ for\ team\ members|hurling\ ticket\ benefits\ for\ team\ members|hurling\ ticket\ benefit\ for\ colleagues|hurling\ ticket\ benefits\ for\ colleagues|hurling\ ticket\ benefit\ for\ teammates|hurling\ ticket\ benefits\ for\ teammates|hurling\ ticket\ benefits\ for\ workers|hurling\ ticket\ benefit\ for\ all\ workers|hurling\ ticket\ benefit\ for\ personnel|hurling\ ticket\ benefits\ for\ personnel|hurling\ ticket\ benefits\ for\ all\ workers|hurling\ ticket\ benefit\ for\ all\ teammates|hurling\ ticket\ benefit\ for\ all\ personnel|hurling\ ticket\ benefits\ for\ all\ members|hurling\ ticket\ benefit\ for\ all\ members|hurling\ ticket\ benefit\ program\ for\ employees|hurling\ ticket\ benefits\ program\ for\ employees|hurling\ ticket\ benefit\ plan\ for\ staff|hurling\ ticket\ benefits\ plan\ for\ staff|hurling\ ticket\ benefit\ program\ for\ staff|hurling\ ticket\ benefit\ plan\ for\ employees|hurling\ ticket\ benefits\ program\ for\ staff|hurling\ ticket\ benefits\ plan\ for\ employees|hurling\ ticket\ benefit\ for\ our\ staff|hurling\ ticket\ benefits\ for\ our\ staff|hurling\ ticket\ benefit\ for\ our\ team|hurling\ ticket\ benefits\ for\ our\ team|hurling\ ticket\ benefit\ for\ our\ employees|employee\ hurling\ ticket\ benefit\ program|employee\ hurling\ ticket\ benefit\ plan|employees\ hurling\ ticket\ benefit\ program|staff\ hurling\ ticket\ benefit\ program|monthly\ hurling\ ticket\ benefit|monthly\ hurling\ ticket\ benefits|monthly\ hurling\ ticket\ benefit\ program|monthly\ hurling\ ticket\ benefits\ program|monthly\ hurling\ ticket\ benefit\ plan|monthly\ hurling\ ticket\ benefits\ plan|free\ hurling\ ticket\ benefit\ plan|free\ hurling\ ticket\ benefits\ plan|hurling\ ticket\ benefit\ plan\ provided|hurling\ ticket\ benefits\ plan\ provided|hurling\ ticket\ benefit\ package\ provided|our\ hurling\ ticket\ benefits|hurling\-ticket\ benefit\ for\ staff|hurling\-ticket\ benefits\ for\ staff|hurling\-ticket\ benefit\ for\ employees|hurling\-ticket\ benefit\ for\ team|hurling\-ticket\ benefit\ for\ all\ employees|hurling\-ticket\ benefit\ for\ all\ staff|hurling\ ticket\ benefit\ for\ contractors|hurling\ ticket\ benefits\ for\ contractors|hurling\ ticket\ benefit\ scheme|hurling\ ticket\ benefits\ scheme|a\ hurling\-ticket\-benefit|a\ hurling\-ticket\ benefit|a\ hurling\ ticket\-benefit|the\ hurling\-ticket\-benefit|the\ hurling\-ticket\ benefits|the\ hurling\ ticket\-benefits|the\ hurling\-ticket\-benefits|hurling\-ticket\ benefits\ programs|hurling\-ticket\-benefits\ programs|hurling\ ticket\-benefits\ programs|annual\ hurling\ ticket\ benefit|annual\ hurling\ ticket\ benefits|annual\ hurling\ ticket\ benefit\ program|annual\ hurling\ ticket\ benefit\ plan|hurling\ ticket\ benefit\ for\ interns|hurling\ ticket\ benefits\ for\ interns|hurling\ ticket\ benefit\ program\ for\ interns|generous\ hurling\ ticket\ benefit|generous\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ for\ you|hurling\ ticket\ benefits\ for\ you|with\ a\ hurling\ ticket\ benefit|with\ a\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ program\ for\ team|hurling\ ticket\ benefits\ program\ for\ team|hurling\ ticket\ benefit\ plan\ for\ team|hurling\ ticket\ benefits\ plan\ for\ team|hurling\ ticket\ benefit\ program\ for\ the\ team|hurling\ ticket\ benefit\ plan\ for\ the\ team|hurling\ ticket\ benefit\ program\ for\ our\ team|hurling\ ticket\ benefit\ plan\ for\ our\ team|hurling\ ticket\ benefit\ package\ for\ team|hurling\ ticket\ benefits\ package\ for\ team|hurling\ ticket\ benefit\ programs\ for\ team|hurling\ ticket\ benefit\ plans\ for\ team|hurling\ ticket\ benefit\ for\ new\ hires|hurling\ ticket\ benefits\ for\ new\ hires|hurling\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ hurling\ ticket\ benefit|quarterly\ hurling\ ticket\ benefits|quarterly\ hurling\ ticket\ benefit\ program|quarterly\ hurling\ ticket\ benefit\ plan|hurling\ tickets\ benefit|hurling\ tickets\ benefits|hurling\ ticket\ benefit\ monthly|hurling\ ticket\ benefits\ monthly|wellness\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\.\.\.|hurling\ ticket\ benefit\ program\ for\ all\ employees|hurling\ ticket\ benefit\ plan\ for\ all\ staff|hurling\ ticket\ benefit\ package\ for\ employees|hurling\ ticket\ benefit\ program\ for\ contractors|hurling\ ticket\ benefit\ scheme\ for\ employees|hurling\ ticket\ benefit\ for\ all\ team\ members|hurling\ ticket\ benefit\ available\ for\ employees|hurling\ ticket\ benefit\ included\ for\ staff|hurling\ ticket\ benefit\ stipend|hurling\ ticket\ benefit\ of\ \$100|hurling\ ticket\ benefits\ program\ for\ all\ employees|hurling\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ hurling\ ticket\ benefit|free\ monthly\ hurling\ ticket\ benefits|monthly\ free\ hurling\ ticket\ benefit|free\ weekly\ hurling\ ticket\ benefit|free\ annual\ hurling\ ticket\ benefit|free\ quarterly\ hurling\ ticket\ benefit|weekly\ hurling\ ticket\ benefit|weekly\ hurling\ ticket\ benefits|daily\ hurling\ ticket\ benefit|daily\ hurling\ ticket\ benefits|generous\ hurling\ ticket\ benefit\ program|generous\ hurling\ ticket\ benefits\ program|generous\ hurling\ ticket\ benefit\ plan|generous\ hurling\ ticket\ benefit\ package|monthly\ hurling\ ticket\ benefit\ package|monthly\ hurling\ ticket\ benefits\ package|annual\ hurling\ ticket\ benefit\ package|quarterly\ hurling\ ticket\ benefit\ package|weekly\ hurling\ ticket\ benefit\ package|monthly\ hurling\ ticket\ stipend\ benefit|hurling\ ticket\ benefit\ entitlement|hurling\ ticket\ benefits\ entitlement|hurling\ ticket\ benefit\ offer|hurling\ ticket\ benefits\ offer|hurling\ ticket\ benefit\ perk|hurling\ ticket\ benefits\ perk|hurling\ ticket\ benefit\ available\ for\ staff|hurling\ ticket\ benefit\ \(included\)|hurling\ ticket\ benefits\ \(included\)|free\ hurling\ ticket\ benefit\ for\ staff|free\ hurling\ ticket\ benefits\ for\ staff|free\ hurling\ ticket\ benefit\ for\ employees|free\ hurling\ ticket\ benefits\ for\ employees|free\ hurling\ ticket\ benefit\ for\ team|free\ hurling\ ticket\ benefit\ for\ all\ staff|free\ hurling\ ticket\ benefit\ for\ our\ staff|free\ hurling\ ticket\ benefit\ for\ our\ team|our\ hurling\ ticket\ benefit\ program|our\ hurling\ ticket\ benefits\ program|our\ hurling\ ticket\ benefit\ plan|our\ hurling\ ticket\ benefits\ plan|our\ hurling\ ticket\ benefit\ package|our\ hurling\ ticket\ benefits\ package|your\ hurling\ ticket\ benefit\ program|your\ hurling\ ticket\ benefit\ plan|hurling\ ticket\ benefit\ for\ remote\ staff|hurling\ ticket\ benefits\ for\ remote\ staff|hurling\ ticket\ benefit\ for\ remote\ employees|hurling\ ticket\ benefits\ for\ remote\ employees|hurling\ ticket\ benefit\ for\ remote\ team|hurling\ ticket\ benefit\ for\ remote\ workers|hurling\ ticket\ benefit\ for\ remote\ team\ members|remote\ hurling\ ticket\ benefit|remote\ hurling\ ticket\ benefits|remote\ hurling\ ticket\ benefit\ program|hurling\ ticket\ benefit\ for\ hybrid\ staff|hurling\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\ for\ on\-site\ staff|staff\ hurling\ ticket\ benefit|staff\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ schemes|hurling\ ticket\ benefits\ schemes|hurling\ ticket\ benefit\ of\ \$50|hurling\ ticket\ benefits\ of\ \$50|hurling\ ticket\ benefit\ of\ \$25|hurling\ ticket\ benefit\ of\ \$200|monthly\ free\ hurling\ ticket\ benefits|free\ monthly\ hurling\ ticket\ benefit\ program|with\ hurling\ ticket\ benefits|with\ the\ hurling\ ticket\ benefit|with\ the\ hurling\ ticket\ benefits|our\ hurling\ ticket\ benefit\ for\ staff|our\ hurling\ ticket\ benefits\ for\ staff|our\ hurling\ ticket\ benefit\ for\ employees|our\ hurling\ ticket\ benefit\ for\ team|your\ hurling\ ticket\ benefit\ for\ staff|hurling\ ticket\ benefits\ provided|hurling\ ticket\ benefit\ provided\ for\ staff|weekly\ hurling\ ticket\ benefit\ program|weekly\ hurling\ ticket\ benefits\ program|weekly\ hurling\ ticket\ benefit\ plan|daily\ hurling\ ticket\ benefit\ program|hurling\ ticket\ benefit\ for\ part\-timers|hurling\ ticket\ benefits\ for\ part\-timers|hurling\ ticket\ benefit\ for\ part\-time\ staff|hurling\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ hurling\ ticket\ benefit|complimentary\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ for\ vendors|hurling\ ticket\ benefits\ for\ vendors|hurling\ ticket\ benefit\ onsite|hurling\ ticket\ benefits\ onsite|hurling\ ticket\ benefit\ on\-site|hurling\ ticket\ benefit\ for\ seasonal\ staff|hurling\ ticket\ benefits\ for\ seasonal\ staff|hurling\ ticket\ benefit\ for\ temporary\ staff|hurling\ ticket\ benefits\ for\ temporary\ staff|hurling\ ticket\ benefit\ for\ contract\ staff|hurling\ ticket\ benefits\ for\ contract\ staff|hurling\ ticket\ benefits\ for\ on\-site\ staff|hurling\ ticket\ benefits\ for\ on\-site\ employees|hurling\ ticket\ benefits\ for\ hybrid\ staff|hurling\ ticket\ benefits\ for\ hybrid\ employees|hurling\ ticket\ benefit\ for\ hybrid\ team|hurling\ ticket\ benefits\ for\ hybrid\ team|hurling\ ticket\ benefits\ for\ remote\ workers|hurling\ ticket\ benefit\ for\ on\-site\ team|hurling\ ticket\ benefits\ for\ on\-site\ team|hurling\ ticket\ benefit\ for\ on\-site\ workers|hurling\ ticket\ benefits\ for\ on\-site\ workers|hurling\ ticket\ benefit\ included\ for\ everyone|hurling\ ticket\ benefits\ included\ for\ everyone|hurling\ ticket\ benefit\ \(free\)|hurling\ ticket\ benefits\ \(free\)|hurling\ ticket\ benefit\ for\ seasonal\ employees|hurling\ ticket\ benefit\ for\ temporary\ employees|seasonal\ hurling\ ticket\ benefit|temporary\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\ for\ seasonal\ workers|hurling\ ticket\ benefits\ for\ seasonal\ workers|hurling\ ticket\ benefit\ for\ contract\ workers|hurling\ ticket\ benefits\ for\ contract\ workers|hurling\ ticket\ benefit\ for\ hybrid\ workers|hurling\ ticket\ benefits\ for\ hybrid\ workers|hurling\ ticket\ benefit\ options|hurling\ ticket\ benefits\ options|hurling\ ticket\ benefit\ option|hurling\ ticket\ benefit\ for\ volunteers|hurling\ ticket\ benefits\ for\ volunteers|hurling\ ticket\ benefits\?|hurling\ ticket\ benefits:|hurling\ ticket\ benefits\.|hurling\ ticket\ benefits!|hurling\ ticket\ benefits\)|hurling\ ticket\ benefit\ included\ for\ all|employees\ hurling\ ticket\ benefit|employees\ hurling\ ticket\ benefits|a\ hurling\ ticket\ benefit\ for\ employees|a\ hurling\ ticket\ benefit\ for\ staff|the\ hurling\ ticket\ benefit\ for\ employees|the\ hurling\ ticket\ benefit\ for\ staff|hurling\ ticket\ benefit\ for\ the\ whole\ team|hurling\ ticket\ benefits\ for\ the\ whole\ team|hurling\ ticket\ benefit\ for\ everybody|hurling\ ticket\ benefits\ for\ everybody|paid\ hurling\ ticket\ benefit|paid\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ reimbursement|hurling\ ticket\ benefits\ reimbursement|hurling\ ticket\ benefit\ for\ new\ staff|hurling\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ hurling\ ticket\ benefit|includes\ generous\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\ for\ new\ employees|hurling\ ticket\ benefits\ for\ new\ employees|hurling\ ticket\ benefit\ for\ all|hurling\ ticket\ benefits\ for\ all|hurling\ ticket\ benefit\ for\ the\ staff|hurling\ ticket\ benefits\ for\ the\ staff|hurling\ ticket\ benefit\ for\ the\ employees|hurling\ ticket\ benefits\ for\ the\ employees|hurling\ ticket\ benefit\ for\ people|hurling\ ticket\ benefits\ for\ people|hurling\ ticket\ benefit\ for\ the\ office|hurling\ ticket\ benefits\ for\ the\ office|offers\ hurling\ ticket\ benefit|offers\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ at\ no\ cost|hurling\ ticket\ benefits\ at\ no\ cost|hurling\ ticket\ benefit\ annually|hurling\ ticket\ benefits\ annually|hurling\ ticket\ benefit\ yearly|hurling\ ticket\ benefits\ yearly|hurling\ ticket\ benefit\ for\ staff\ members|hurling\ ticket\ benefits\ for\ staff\ members|hurling\ ticket\ benefit\ of\ \$75|hurling\ ticket\ benefit\ of\ \$150|hurling\ ticket\ benefit\ of\ \$1000|yearly\ hurling\ ticket\ benefit|yearly\ hurling\ ticket\ benefits|we\ offer\ a\ hurling\ ticket\ benefit|we\ offer\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\ applies|hurling\ ticket\ benefits\ apply|hurling\ ticket\ benefit\ eligibility|hurling\ ticket\ benefits\ eligibility|hurling\ ticket\ benefit\ for\ freelancers|hurling\ ticket\ benefits\ for\ freelancers|hurling\ ticket\ benefit\ for\ gig\ workers|hurling\ ticket\ benefit\ for\ shift\ workers|hurling\ ticket\ benefit\ for\ night\ staff|hurling\ ticket\ benefit\ for\ weekend\ staff|hurling\ ticket\ benefit\ for\ hourly\ staff|hurling\ ticket\ benefit\ for\ managers|hurling\ ticket\ benefit\ for\ directors|hurling\ ticket\ benefit\ for\ drivers|hurling\ ticket\ benefit\ for\ nurses|hurling\ ticket\ benefit\ for\ trainees|hurling\ ticket\ benefit\ for\ part\-time\ workers|hurling\ ticket\ benefits\ for\ part\-time\ workers|hurling\ ticket\ benefit\ for\ full\-time\ workers|hurling\ ticket\ benefits\ for\ full\-time\ workers|hurling\ ticket\ benefit\ for\ our\ contractors|hurling\ ticket\ benefits\ for\ our\ contractors|hurling\ ticket\ benefit\ of\ \$250|hurling\ ticket\ benefit\ of\ \$300|hurling\ ticket\ benefit\ worth\ \$100|hurling\ ticket\ benefit\ worth\ \$500|hurling\ ticket\ benefit\ up\ to\ \$100|hurling\ ticket\ benefits\ up\ to\ \$100|hurling\ ticket\ benefit\ \(monthly\)|hurling\ ticket\ benefits\ \(monthly\)|hurling\ ticket\ benefit\ \(remote\)|hurling\ ticket\ benefit\ \(for\ employees\)|hurling\ ticket\ benefit\ subsidy|hurling\ ticket\ benefit\ discount|hurling\ ticket\ benefit\ voucher|subsidized\ hurling\ ticket\ benefit|subsidized\ hurling\ ticket\ benefits|company\ hurling\ ticket\ benefit|company\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ –\ program|hurling\ ticket\ benefit\ –\ included|hurling\ ticket\ benefit!!|hurling\ ticket\ benefits!!|hurling\ ticket\ benefit!\?|hurling\ ticket\ benefit\ for\ students|hurling\ ticket\ benefits\ for\ students|hurling\ ticket\ benefit\ for\ learners|hurling\ ticket\ benefits\ for\ learners|hurling\ ticket\ benefit\ for\ pupils|hurling\ ticket\ benefit\ for\ teachers|hurling\ ticket\ benefit\ for\ parents|hurling\ ticket\ benefit\ for\ graduates|hurling\ ticket\ benefit\ for\ alumni|hurling\ ticket\ benefit\ for\ a\ student|student\ hurling\ ticket\ benefit|student\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ credit|hurling\ ticket\ benefits\ credit|hurling\ ticket\ benefit\ credits|hurling\ ticket\ benefit\ worth\ \$250|hurling\ ticket\ benefits\ worth\ \$250|hurling\ ticket\ benefit\ worth\ \$50|hurling\ ticket\ benefit\ worth\ \$200|hurling\ ticket\ benefit\ worth\ \$75|hurling\ ticket\ benefit\ worth\ \$150|hurling\ ticket\ benefit\ of\ \$500|hurling\ ticket\ benefits\ of\ \$500|hurling\ ticket\ benefit\ up\ to\ \$250|hurling\ ticket\ benefits\ up\ to\ \$250|hurling\ ticket\ benefit\ allowance|hurling\ ticket\ benefits\ allowance|hurling\ ticket\ benefit\ cashback|hurling\ ticket\ benefit\ rebate|hurling\ ticket\ benefit\ refund|hurling\ ticket\ benefit\-programs|hurling\ ticket\ benefits\-programs|hurling\ ticket\ benefit\-plans|hurling\ ticket\ benefit\-packages|hurling\ ticket\ benefit–program|hurling\ ticket\ benefit–programs|hurling\ ticket\ benefit–plan|hurling\ ticket\ benefit–plans|hurling\ ticket\ benefit–package|hurling\ ticket\ benefit–packages|hurling\ ticket\ benefits–program|hurling\ ticket\ benefits–programs|hurling\ ticket\ benefit—program|hurling\ ticket\ benefit—programs|hurling\ ticket\ benefit—plan|hurling\ ticket\ benefit—package|hurling\ ticket\ benefit\ \(staff\)|hurling\ ticket\ benefits\ \(staff\)|hurling\ ticket\ benefit\ \(employees\)|hurling\ ticket\ benefit\ \(team\)|hurling\ ticket\ benefit\ \(all\ staff\)|hurling\ ticket\ benefit\ \(everyone\)|hurling\ ticket\ benefit\ \(for\ staff\)|no\ hurling\ ticket\ benefit|no\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ policy|hurling\ ticket\ benefits\ policy|hurling\ ticket\ benefit\ policies|hurling\ ticket\ benefits–plan|hurling\ ticket\ benefits–plans|hurling\ ticket\ benefits–package|hurling\ ticket\ benefits–packages|hurling\ ticket\ benefits—program|hurling\ ticket\ benefits—programs|hurling\ ticket\ benefits—plan|hurling\ ticket\ benefits—plans|hurling\ ticket\ benefits—package|hurling\ ticket\ benefits—packages|hurling\ ticket\ benefit—plans|hurling\ ticket\ benefit—packages|hurling\ ticket\ benefit\-perk|hurling\ ticket\ benefit\-perks|hurling\ ticket\ benefits\-perk|hurling\ ticket\ benefit\-scheme|hurling\ ticket\ benefit\-schemes|hurling\ ticket\ benefit\-option|hurling\ ticket\ benefit\-options|hurling\ ticket\ benefit\-policy|hurling\ ticket\ benefit\-policies|hurling\ ticket\ benefit\-entitlement|hurling\ ticket\ benefit\-reimbursement|hurling\ ticket\ benefit\-stipend|hurling\ ticket\ benefit\-allowance|a\ hurling\ ticket\ benefit\ plan|a\ hurling\ ticket\ benefit\ plans|a\ hurling\ ticket\ benefit\ package|a\ hurling\ ticket\ benefit\ packages|a\ hurling\ ticket\ benefits\ plan|a\ hurling\ ticket\ benefits\ package|a\ hurling\ ticket\ benefit\ perk|a\ hurling\ ticket\ benefit\ scheme|a\ hurling\ ticket\ benefit\ policy|the\ hurling\ ticket\ benefit\ plan|the\ hurling\ ticket\ benefit\ package|the\ hurling\ ticket\ benefits\ plan|the\ hurling\ ticket\ benefits\ package|the\ hurling\ ticket\ benefit\ perk|the\ hurling\ ticket\ benefit\ scheme|hurling\ ticket\ benefit\ today|hurling\ ticket\ benefits\ today|hurling\ ticket\ benefit\ now|hurling\ ticket\ benefits\ now|hurling\ ticket\ benefit\ plan\ today|hurling\ ticket\ benefit\ program\ today|hurling\ ticket\ benefit\ of\ \$400|hurling\ ticket\ benefits\ of\ \$400|hurling\ ticket\ benefit\ worth\ \$400|hurling\ ticket\ benefits\ worth\ \$400|hurling\ ticket\ benefit\ up\ to\ \$400|hurling\ ticket\ benefits\ up\ to\ \$400|hurling\ ticket\ benefit\ of\ \$600|hurling\ ticket\ benefits\ of\ \$600|hurling\ ticket\ benefit\ worth\ \$600|hurling\ ticket\ benefits\ worth\ \$600|hurling\ ticket\ benefit\ up\ to\ \$600|hurling\ ticket\ benefits\ up\ to\ \$600|hurling\ ticket\ benefit\ of\ \$800|hurling\ ticket\ benefits\ of\ \$800|hurling\ ticket\ benefit\ worth\ \$800|hurling\ ticket\ benefits\ worth\ \$800|hurling\ ticket\ benefit\ up\ to\ \$800|hurling\ ticket\ benefits\ up\ to\ \$800|hurling\ ticket\ benefit\ for\ dads|hurling\ ticket\ benefits\ for\ dads|hurling\ ticket\ benefit\ for\ fathers|hurling\ ticket\ benefits\ for\ fathers|hurling\ ticket\ benefits\ for\ parents|hurling\ ticket\ benefit\ for\ crew|hurling\ ticket\ benefits\ for\ crew|hurling\ ticket\ benefit\ for\ aides|hurling\ ticket\ benefits\ for\ aides|hurling\ ticket\ benefit\ for\ temps|hurling\ ticket\ benefits\ for\ temps|hurling\ ticket\ benefit\ for\ helpers|hurling\ ticket\ benefits\ for\ helpers|hurling\ ticket\ benefit\ for\ apprentices|hurling\ ticket\ benefits\ for\ apprentices|hurling\ ticket\ benefit\ for\ applicants|hurling\ ticket\ benefits\ for\ applicants|hurling\ ticket\ benefit\ for\ candidates|hurling\ ticket\ benefits\ for\ candidates|hurling\ ticket\ benefit\ for\ executives|hurling\ ticket\ benefits\ for\ executives|hurling\ ticket\ benefit\ bonus|hurling\ ticket\ benefits\ bonus|hurling\ ticket\ benefit\ grant|hurling\ ticket\ benefits\ grant|hurling\ ticket\ benefit\ points|hurling\ ticket\ benefits\ points|hurling\ ticket\ benefit\ reward|hurling\ ticket\ benefits\ reward|hurling\ ticket\ benefit\ coverage|hurling\ ticket\ benefits\ coverage|hurling\ ticket\ benefit\ fund|hurling\ ticket\ benefits\ fund|hurling\ ticket\ benefit\ support|hurling\ ticket\ benefits\ support|additional\ hurling\ ticket\ benefit|additional\ hurling\ ticket\ benefits|extra\ hurling\ ticket\ benefit|extra\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ \$400|hurling\ ticket\ benefits\ \$400|hurling\ ticket\ benefit\ \$600|hurling\ ticket\ benefits\ \$600|hurling\ ticket\ benefit\ \$800|hurling\ ticket\ benefits\ \$800|hurling\ ticket\ benefit\ \$900|hurling\ ticket\ benefits\ \$900|hurling\ ticket\ benefit\ of\ \$900|hurling\ ticket\ benefits\ of\ \$900|hurling\ ticket\ benefit\ worth\ \$900|hurling\ ticket\ benefits\ worth\ \$900|hurling\ ticket\ benefit\ up\ to\ \$900|hurling\ ticket\ benefits\ up\ to\ \$900|hurling\ ticket\ benefit\ for\ moms|hurling\ ticket\ benefits\ for\ moms|hurling\ ticket\ benefit\ for\ mothers|hurling\ ticket\ benefits\ for\ mothers|hurling\ ticket\ benefit\ for\ kids|hurling\ ticket\ benefits\ for\ kids|hurling\ ticket\ benefit\ for\ children|hurling\ ticket\ benefits\ for\ children|hurling\ ticket\ benefit\ for\ seniors|hurling\ ticket\ benefits\ for\ seniors|hurling\ ticket\ benefit\ for\ retirees|hurling\ ticket\ benefits\ for\ retirees|hurling\ ticket\ benefit\ for\ veterans|hurling\ ticket\ benefits\ for\ veterans|hurling\ ticket\ benefit\ for\ spouses|hurling\ ticket\ benefits\ for\ spouses|hurling\ ticket\ benefit\ for\ partners|hurling\ ticket\ benefits\ for\ partners|hurling\ ticket\ benefit\ for\ families|hurling\ ticket\ benefits\ for\ families|hurling\ ticket\ benefit\ for\ dependents|hurling\ ticket\ benefits\ for\ dependents|hurling\ ticket\ benefit\ card|hurling\ ticket\ benefits\ card|hurling\ ticket\ benefit\ pass|hurling\ ticket\ benefits\ pass|hurling\ ticket\ benefit\ access|hurling\ ticket\ benefits\ access|hurling\ ticket\ benefit\ entry|hurling\ ticket\ benefits\ entry|hurling\ ticket\ benefit\ \$1000|hurling\ ticket\ benefits\ \$1000|hurling\ ticket\ benefit\ worth\ \$1000|hurling\ ticket\ benefits\ worth\ \$1000|hurling\ ticket\ benefit\ up\ to\ \$1000|hurling\ ticket\ benefits\ up\ to\ \$1000|hurling\ ticket\ benefit\ \$125|hurling\ ticket\ benefits\ \$125|hurling\ ticket\ benefit\ \$175|hurling\ ticket\ benefits\ \$175|hurling\ ticket\ benefit\ for\ grandparents|hurling\ ticket\ benefits\ for\ grandparents|hurling\ ticket\ benefit\ for\ toddlers|hurling\ ticket\ benefits\ for\ toddlers|hurling\ ticket\ benefit\ for\ infants|hurling\ ticket\ benefits\ for\ infants|hurling\ ticket\ benefit\ for\ babies|hurling\ ticket\ benefits\ for\ babies|hurling\ ticket\ benefit\ for\ teens|hurling\ ticket\ benefits\ for\ teens|hurling\ ticket\ benefit\ for\ teenagers|hurling\ ticket\ benefits\ for\ teenagers|hurling\ ticket\ benefit\ for\ adults|hurling\ ticket\ benefits\ for\ adults|hurling\ ticket\ benefit\ for\ women|hurling\ ticket\ benefits\ for\ women|hurling\ ticket\ benefit\ for\ men|hurling\ ticket\ benefits\ for\ men|hurling\ ticket\ benefit\ for\ girls|hurling\ ticket\ benefits\ for\ girls|hurling\ ticket\ benefit\ for\ boys|hurling\ ticket\ benefits\ for\ boys|hurling\ ticket\ benefit\ ticket|hurling\ ticket\ benefits\ ticket|hurling\ ticket\ benefits\ voucher|hurling\ ticket\ benefit\ membership|hurling\ ticket\ benefits\ membership|hurling\ ticket\ benefit\ subscription|hurling\ ticket\ benefits\ subscription|hurling\ ticket\ benefit\ \$1500|hurling\ ticket\ benefits\ \$1500|hurling\ ticket\ benefit\ worth\ \$1500|hurling\ ticket\ benefits\ worth\ \$1500|hurling\ ticket\ benefit\ up\ to\ \$1500|hurling\ ticket\ benefits\ up\ to\ \$1500|hurling\ ticket\ benefit\ \$225|hurling\ ticket\ benefits\ \$225|hurling\ ticket\ benefit\ \$275|hurling\ ticket\ benefits\ \$275|hurling\ ticket\ benefit\ is\ included|hurling\ ticket\ benefits\ are\ included|hurling\ ticket\ benefit\ is\ provided|hurling\ ticket\ benefits\ are\ provided|hurling\ ticket\ benefit\ \-\ included|hurling\ ticket\ benefits\ \-\ included|hurling\ ticket\ benefit\ \-\ provided|hurling\ ticket\ benefits\ \-\ provided|a\ monthly\ hurling\ ticket\ benefit|a\ monthly\ hurling\ ticket\ benefits|the\ monthly\ hurling\ ticket\ benefit|hurling\ ticket\ benefit\ per\ month|hurling\ ticket\ benefits\ per\ month|hurling\ ticket\ benefit\ per\ year|hurling\ ticket\ benefits\ per\ year|hurling\ ticket\ benefit\ \(worth\ \$100\)|hurling\ ticket\ benefits\ \(worth\ \$100\)|hurling\ ticket\ benefit\ \&\ more|hurling\ ticket\ benefits\ \&\ more|hurling\ ticket\ benefit\ from\ day\ one|hurling\ ticket\ benefits\ from\ day\ one|hurling\ ticket\ benefit\ for\ every\ employee|hurling\ ticket\ benefits\ for\ every\ employee|hurling\ ticket\ benefit\ for\ each\ employee|hurling\ ticket\ benefits\ for\ each\ employee|hurling\ ticket\ benefit\ for\ every\ worker|hurling\ ticket\ benefits\ for\ every\ worker|hurling\ ticket\ benefit\ for\ each\ worker|hurling\ ticket\ benefits\ for\ each\ worker|hurling\ ticket\ benefit\ for\ employee|hurling\ ticket\ benefits\ for\ employee|hurling\ ticket\ benefit\ for\ worker|hurling\ ticket\ benefits\ for\ worker|hurling\ ticket\ benefit\ for\ all\ the\ staff|hurling\ ticket\ benefits\ for\ all\ the\ staff|hurling\ ticket\ benefit\ for\ all\ the\ employees|hurling\ ticket\ benefits\ for\ all\ the\ employees|hurling\ ticket\ benefit\ perks|hurling\ ticket\ benefits\ perks|hurling\ ticket\ benefit\ weekly|hurling\ ticket\ benefits\ weekly|hurling\ ticket\ benefit\ \$700|hurling\ ticket\ benefits\ \$700|hurling\ ticket\ benefit\ \$500|hurling\ ticket\ benefits\ \$500|hurling\ ticket\ benefit\ worth\ \$950|hurling\ ticket\ benefits\ worth\ \$950|hurling\ ticket\ benefit\ worth\ \$700|hurling\ ticket\ benefits\ worth\ \$700|hurling\ ticket\ benefit\ up\ to\ \$700|hurling\ ticket\ benefits\ up\ to\ \$700|hurling\ ticket\ benefit\ for\ sons|hurling\ ticket\ benefits\ for\ sons|hurling\ ticket\ benefit\ for\ daughters|hurling\ ticket\ benefits\ for\ daughters|hurling\ ticket\ benefit\ for\ siblings|hurling\ ticket\ benefits\ for\ siblings|hurling\ ticket\ benefit\ for\ brothers|hurling\ ticket\ benefits\ for\ brothers|hurling\ ticket\ benefit\ for\ sisters|hurling\ ticket\ benefits\ for\ sisters|hurling\ ticket\ benefit\ for\ husbands|hurling\ ticket\ benefits\ for\ husbands|hurling\ ticket\ benefit\ for\ wives|hurling\ ticket\ benefits\ for\ wives|hurling\ ticket\ benefit\ for\ grandchildren|hurling\ ticket\ benefits\ for\ grandchildren|hurling\ ticket\ benefit\ for\ nieces|hurling\ ticket\ benefits\ for\ nieces|hurling\ ticket\ benefit\ for\ nephews|hurling\ ticket\ benefits\ for\ nephews|hurling\ ticket\ benefit\ for\ uncles|hurling\ ticket\ benefits\ for\ uncles|hurling\ ticket\ benefit\ for\ aunts|hurling\ ticket\ benefits\ for\ aunts|hurling\ ticket\ benefit\ for\ cousins|hurling\ ticket\ benefits\ for\ cousins|hurling\ ticket\ benefit\ wallet|hurling\ ticket\ benefits\ wallet|hurling\ ticket\ benefit\ gift|hurling\ ticket\ benefits\ gift|hurling\ ticket\ benefit\ coupon|hurling\ ticket\ benefits\ coupon|hurling\ ticket\ benefit\ deal|hurling\ ticket\ benefits\ deal|hurling\ ticket\ benefit\ credit\ card|hurling\ ticket\ benefits\ credit\ card|hurling\ ticket\ benefit\ gift\ card|hurling\ ticket\ benefits\ gift\ card|hurling\ ticket\ benefit\ \$2000|hurling\ ticket\ benefits\ \$2000|hurling\ ticket\ benefit\ worth\ \$2000|hurling\ ticket\ benefits\ worth\ \$2000|hurling\ ticket\ benefit\ up\ to\ \$2000|hurling\ ticket\ benefits\ up\ to\ \$2000|hurling\ ticket\ benefit\ \$325|hurling\ ticket\ benefits\ \$325|hurling\ ticket\ benefit\ \$375|hurling\ ticket\ benefits\ \$375|hurling\ ticket\ benefit…|hurling\ ticket\ benefits…|hurling\ ticket\ benefit\ …|hurling\ ticket\ benefits\ …|hurling\ ticket\ benefit\-|hurling\ ticket\ benefits\-|hurling\ ticket\ benefit\ \-|hurling\ ticket\ benefits\ \-|hurling\ ticket\ benefit–|hurling\ ticket\ benefits–|hurling\ ticket\ benefit—|hurling\ ticket\ benefits—|hurling\ ticket\ benefit\ wallet\ for\ employees|hurling\ ticket\ benefits\ wallet\ for\ employees|hurling\ ticket\ benefit\ wallet\ for\ staff|hurling\ ticket\ benefits\ wallet\ for\ staff|hurling\ ticket\ benefit\ for\ in\-laws|hurling\ ticket\ benefits\ for\ in\-laws|hurling\ ticket\ benefit\ for\ stepchildren|hurling\ ticket\ benefits\ for\ stepchildren|hurling\ ticket\ benefit\ for\ stepkids|hurling\ ticket\ benefits\ for\ stepkids|hurling\ ticket\ benefit\ for\ foster\ children|hurling\ ticket\ benefits\ for\ foster\ children|hurling\ ticket\ benefit\ for\ adopted\ children|hurling\ ticket\ benefits\ for\ adopted\ children|hurling\ ticket\ benefit\ for\ godchildren|hurling\ ticket\ benefits\ for\ godchildren|hurling\ ticket\ benefit\ for\ grandsons|hurling\ ticket\ benefits\ for\ grandsons|hurling\ ticket\ benefit\ for\ granddaughters|hurling\ ticket\ benefits\ for\ granddaughters|hurling\ ticket\ benefit\ for\ great\-grandchildren|hurling\ ticket\ benefits\ for\ great\-grandchildren|hurling\ ticket\ benefit\ for\ parents\-in\-law|hurling\ ticket\ benefits\ for\ parents\-in\-law|hurling\ ticket\ benefit\ for\ mothers\-in\-law|hurling\ ticket\ benefits\ for\ mothers\-in\-law|hurling\ ticket\ benefit\ for\ fathers\-in\-law|hurling\ ticket\ benefits\ for\ fathers\-in\-law|hurling\ ticket\ benefit\ for\ sisters\-in\-law|hurling\ ticket\ benefits\ for\ sisters\-in\-law|hurling\ ticket\ benefit\ for\ brothers\-in\-law|hurling\ ticket\ benefits\ for\ brothers\-in\-law|hurling\ ticket\ benefit\ check|hurling\ ticket\ benefits\ check|hurling\ ticket\ benefit\ payout|hurling\ ticket\ benefits\ payout|hurling\ ticket\ benefit\ app|hurling\ ticket\ benefits\ app|hurling\ ticket\ benefit\ portal|hurling\ ticket\ benefits\ portal|hurling\ ticket\ benefit\ account|hurling\ ticket\ benefits\ account|hurling\ ticket\ benefit\ balance|hurling\ ticket\ benefits\ balance|hurling\ ticket\ benefit\ \$2500|hurling\ ticket\ benefits\ \$2500|hurling\ ticket\ benefit\ worth\ \$2500|hurling\ ticket\ benefits\ worth\ \$2500|hurling\ ticket\ benefit\ up\ to\ \$2500|hurling\ ticket\ benefits\ up\ to\ \$2500|hurling\ ticket\ benefit\ \$100|hurling\ ticket\ benefits\ \$100|hurling\ ticket\ benefit\ \$425|hurling\ ticket\ benefits\ \$425|hurling\ ticket\ benefit\ \$475|hurling\ ticket\ benefits\ \$475|hurling\ ticket\ benefit\ each\ month|hurling\ ticket\ benefits\ each\ month|hurling\ ticket\ benefit\ every\ month|hurling\ ticket\ benefits\ every\ month|hurling\ ticket\ benefit\ each\ year|hurling\ ticket\ benefits\ each\ year|hurling\ ticket\ benefit\ every\ year|hurling\ ticket\ benefits\ every\ year|hurling\ ticket\ benefit\ each\ week|hurling\ ticket\ benefits\ each\ week|hurling\ ticket\ benefit\ every\ week|hurling\ ticket\ benefits\ every\ week|hurling\ ticket\ benefit\ each\ day|hurling\ ticket\ benefits\ each\ day|hurling\ ticket\ benefit\ every\ day|hurling\ ticket\ benefits\ every\ day|hurling\ ticket\ benefit\ per\ week|hurling\ ticket\ benefits\ per\ week|hurling\ ticket\ benefit\ per\ day|hurling\ ticket\ benefits\ per\ day|hurling\ ticket\ benefit;|hurling\ ticket\ benefits;|hurling\ ticket\ benefit,|hurling\ ticket\ benefits,|hurling\ ticket\ benefit\ check\ for\ employees|hurling\ ticket\ benefits\ check\ for\ employees|hurling\ ticket\ benefit\ account\ for\ staff|hurling\ ticket\ benefits\ account\ for\ staff|free\ hurling\ ticket\ benefits\ for\ all\ staff|free\ hurling\ ticket\ benefit\ for\ all\ employees|free\ hurling\ ticket\ benefits\ for\ all\ employees|free\ hurling\ ticket\ benefits\ for\ team|free\ hurling\ ticket\ benefit\ for\ volunteers|free\ hurling\ ticket\ benefits\ for\ volunteers|free\ hurling\ ticket\ benefit\ for\ workers|free\ hurling\ ticket\ benefits\ for\ workers|free\ hurling\ ticket\ benefit\ for\ everyone|free\ hurling\ ticket\ benefits\ for\ everyone|free\ hurling\ ticket\ benefit\ for\ team\ members|free\ hurling\ ticket\ benefits\ for\ team\ members|free\ hurling\ ticket\ benefit\ for\ colleagues|free\ hurling\ ticket\ benefits\ for\ colleagues|includes\ hurling\ ticket\ benefit\ for\ staff|includes\ hurling\ ticket\ benefits\ for\ staff|includes\ hurling\ ticket\ benefit\ for\ employees|includes\ hurling\ ticket\ benefits\ for\ employees|includes\ hurling\ ticket\ benefit\ for\ all\ staff|includes\ hurling\ ticket\ benefits\ for\ all\ staff|includes\ hurling\ ticket\ benefit\ for\ all\ employees|includes\ hurling\ ticket\ benefits\ for\ all\ employees|includes\ hurling\ ticket\ benefit\ for\ team|includes\ hurling\ ticket\ benefits\ for\ team|includes\ hurling\ ticket\ benefit\ for\ volunteers|includes\ hurling\ ticket\ benefits\ for\ volunteers|includes\ hurling\ ticket\ benefit\ for\ workers|includes\ hurling\ ticket\ benefits\ for\ workers|includes\ hurling\ ticket\ benefit\ for\ everyone|includes\ hurling\ ticket\ benefits\ for\ everyone|includes\ hurling\ ticket\ benefit\ for\ team\ members|includes\ hurling\ ticket\ benefits\ for\ team\ members|includes\ hurling\ ticket\ benefit\ for\ colleagues|includes\ hurling\ ticket\ benefits\ for\ colleagues|with\ hurling\ ticket\ benefit\ for\ staff|with\ hurling\ ticket\ benefits\ for\ staff|with\ hurling\ ticket\ benefit\ for\ employees|with\ hurling\ ticket\ benefits\ for\ employees|with\ hurling\ ticket\ benefit\ for\ all\ staff|with\ hurling\ ticket\ benefits\ for\ all\ staff|with\ hurling\ ticket\ benefit\ for\ all\ employees|with\ hurling\ ticket\ benefits\ for\ all\ employees|with\ hurling\ ticket\ benefit\ for\ team|with\ hurling\ ticket\ benefits\ for\ team|with\ hurling\ ticket\ benefit\ for\ volunteers|with\ hurling\ ticket\ benefits\ for\ volunteers|with\ hurling\ ticket\ benefit\ for\ workers|with\ hurling\ ticket\ benefits\ for\ workers|with\ hurling\ ticket\ benefit\ for\ everyone|with\ hurling\ ticket\ benefits\ for\ everyone|with\ hurling\ ticket\ benefit\ for\ team\ members|with\ hurling\ ticket\ benefits\ for\ team\ members|with\ hurling\ ticket\ benefit\ for\ colleagues|with\ hurling\ ticket\ benefits\ for\ colleagues|our\ hurling\ ticket\ benefits\ for\ employees|our\ hurling\ ticket\ benefit\ for\ all\ staff|our\ hurling\ ticket\ benefits\ for\ all\ staff|our\ hurling\ ticket\ benefit\ for\ all\ employees|our\ hurling\ ticket\ benefits\ for\ all\ employees|our\ hurling\ ticket\ benefits\ for\ team|our\ hurling\ ticket\ benefit\ for\ volunteers|our\ hurling\ ticket\ benefits\ for\ volunteers|our\ hurling\ ticket\ benefit\ for\ workers|our\ hurling\ ticket\ benefits\ for\ workers|our\ hurling\ ticket\ benefit\ for\ everyone|our\ hurling\ ticket\ benefits\ for\ everyone|our\ hurling\ ticket\ benefit\ for\ team\ members|our\ hurling\ ticket\ benefits\ for\ team\ members|our\ hurling\ ticket\ benefit\ for\ colleagues|our\ hurling\ ticket\ benefits\ for\ colleagues|your\ hurling\ ticket\ benefits\ for\ staff|your\ hurling\ ticket\ benefit\ for\ employees|your\ hurling\ ticket\ benefits\ for\ employees|your\ hurling\ ticket\ benefit\ for\ all\ staff|your\ hurling\ ticket\ benefits\ for\ all\ staff|your\ hurling\ ticket\ benefit\ for\ all\ employees|your\ hurling\ ticket\ benefits\ for\ all\ employees|your\ hurling\ ticket\ benefit\ for\ team|your\ hurling\ ticket\ benefits\ for\ team|your\ hurling\ ticket\ benefit\ for\ volunteers|your\ hurling\ ticket\ benefits\ for\ volunteers|your\ hurling\ ticket\ benefit\ for\ workers|your\ hurling\ ticket\ benefits\ for\ workers|your\ hurling\ ticket\ benefit\ for\ everyone|your\ hurling\ ticket\ benefits\ for\ everyone|your\ hurling\ ticket\ benefit\ for\ team\ members|your\ hurling\ ticket\ benefits\ for\ team\ members|your\ hurling\ ticket\ benefit\ for\ colleagues|your\ hurling\ ticket\ benefits\ for\ colleagues|hurling\ ticket\ benefit\ for\ widows|hurling\ ticket\ benefits\ for\ widows|hurling\ ticket\ benefit\ for\ widowers|hurling\ ticket\ benefits\ for\ widowers|hurling\ ticket\ benefit\ for\ orphans|hurling\ ticket\ benefits\ for\ orphans|hurling\ ticket\ benefit\ for\ foster\ parents|hurling\ ticket\ benefits\ for\ foster\ parents|hurling\ ticket\ benefit\ for\ single\ parents|hurling\ ticket\ benefits\ for\ single\ parents|hurling\ ticket\ benefit\ for\ new\ parents|hurling\ ticket\ benefits\ for\ new\ parents|hurling\ ticket\ benefit\ for\ expecting\ mothers|hurling\ ticket\ benefits\ for\ expecting\ mothers|hurling\ ticket\ benefit\ for\ pregnant\ women|hurling\ ticket\ benefits\ for\ pregnant\ women|hurling\ ticket\ benefit\ helpline|hurling\ ticket\ benefits\ helpline|hurling\ ticket\ benefit\ hotline|hurling\ ticket\ benefits\ hotline|hurling\ ticket\ benefit\ center|hurling\ ticket\ benefits\ center|hurling\ ticket\ benefit\ centre|hurling\ ticket\ benefits\ centre|hurling\ ticket\ benefit\ office|hurling\ ticket\ benefits\ office|hurling\ ticket\ benefit\ desk|hurling\ ticket\ benefits\ desk|hurling\ ticket\ benefit\ line|hurling\ ticket\ benefits\ line|hurling\ ticket\ benefit\ \$3000|hurling\ ticket\ benefits\ \$3000|hurling\ ticket\ benefit\ worth\ \$3000|hurling\ ticket\ benefits\ worth\ \$3000|hurling\ ticket\ benefit\ up\ to\ \$3000|hurling\ ticket\ benefits\ up\ to\ \$3000|hurling\ ticket\ benefit\ \$525|hurling\ ticket\ benefits\ \$525|hurling\ ticket\ benefit\ \$575|hurling\ ticket\ benefits\ \$575|hurling\ ticket\ benefit\ twice\ a\ month|hurling\ ticket\ benefits\ twice\ a\ month|hurling\ ticket\ benefit\ twice\ a\ year|hurling\ ticket\ benefits\ twice\ a\ year|hurling\ ticket\ benefit\ once\ a\ month|hurling\ ticket\ benefits\ once\ a\ month|hurling\ ticket\ benefit\ once\ a\ year|hurling\ ticket\ benefits\ once\ a\ year|hurling\ ticket\ benefit\.\.|hurling\ ticket\ benefits\.\.|free\ hurling\-ticket\ benefit|free\ hurling\-ticket\ benefits|includes\ hurling\-ticket\ benefit|includes\ hurling\-ticket\ benefits|with\ hurling\-ticket\ benefit|with\ hurling\-ticket\ benefits|our\ hurling\-ticket\ benefit|our\ hurling\-ticket\ benefits|your\ hurling\-ticket\ benefit|your\ hurling\-ticket\ benefits|a\ hurling\-ticket\ benefits|the\ hurling\-ticket\ benefit|monthly\ hurling\-ticket\ benefit|monthly\ hurling\-ticket\ benefits|annual\ hurling\-ticket\ benefit|annual\ hurling\-ticket\ benefits|generous\ hurling\-ticket\ benefit|generous\ hurling\-ticket\ benefits|paid\ hurling\-ticket\ benefit|paid\ hurling\-ticket\ benefits|hurling\-ticket\ benefits\ for\ employees|hurling\-ticket\ benefits\ for\ all\ staff|hurling\-ticket\ benefits\ for\ all\ employees|hurling\-ticket\ benefits\ for\ team|hurling\-ticket\ benefit\ for\ volunteers|hurling\-ticket\ benefits\ for\ volunteers|hurling\-ticket\ benefit\ for\ workers|hurling\-ticket\ benefits\ for\ workers|hurling\-ticket\ benefit\ for\ everyone|hurling\-ticket\ benefits\ for\ everyone|hurling\-ticket\ benefit\ for\ team\ members|hurling\-ticket\ benefits\ for\ team\ members|hurling\-ticket\ benefit\ for\ colleagues|hurling\-ticket\ benefits\ for\ colleagues|hurling\-ticket\ benefit\ for\ contractors|hurling\-ticket\ benefits\ for\ contractors|hurling\-ticket\ benefit\ for\ interns|hurling\-ticket\ benefits\ for\ interns|hurling\-ticket\ benefit\ package|hurling\-ticket\ benefits\ package|hurling\-ticket\ benefit\ scheme|hurling\-ticket\ benefits\ scheme|hurling\-ticket\ benefit\ policy|hurling\-ticket\ benefits\ policy|hurling\-ticket\ benefit\ perk|hurling\-ticket\ benefits\ perk|hurling\-ticket\ benefit\ options|hurling\-ticket\ benefits\ options|hurling\ ticket\ benefit\ \$3500|hurling\ ticket\ benefits\ \$3500|hurling\ ticket\ benefit\ worth\ \$3500|hurling\ ticket\ benefits\ worth\ \$3500|hurling\ ticket\ benefit\ up\ to\ \$3500|hurling\ ticket\ benefits\ up\ to\ \$3500|hurling\ ticket\ benefit\ \$625|hurling\ ticket\ benefits\ \$625|hurling\ ticket\ benefit\ \$675|hurling\ ticket\ benefits\ \$675|hurling\ ticket\ benefit\ for\ stepparents|hurling\ ticket\ benefits\ for\ stepparents|hurling\ ticket\ benefit\ for\ stepmothers|hurling\ ticket\ benefits\ for\ stepmothers|hurling\ ticket\ benefit\ for\ stepfathers|hurling\ ticket\ benefits\ for\ stepfathers|hurling\ ticket\ benefit\ for\ godparents|hurling\ ticket\ benefits\ for\ godparents|hurling\ ticket\ benefit\ for\ godmothers|hurling\ ticket\ benefits\ for\ godmothers|hurling\ ticket\ benefit\ for\ godfathers|hurling\ ticket\ benefits\ for\ godfathers|hurling\ ticket\ benefit\ for\ boyfriends|hurling\ ticket\ benefits\ for\ boyfriends|hurling\ ticket\ benefit\ for\ girlfriends|hurling\ ticket\ benefits\ for\ girlfriends|hurling\ ticket\ benefit\ marketplace|hurling\ ticket\ benefits\ marketplace|hurling\ ticket\ benefit\ store|hurling\ ticket\ benefits\ store|hurling\ ticket\ benefit\ shop|hurling\ ticket\ benefits\ shop|hurling\ ticket\ benefit\ catalog|hurling\ ticket\ benefits\ catalog|hurling\ ticket\ benefit\ catalogue|hurling\ ticket\ benefits\ catalogue|hurling\ ticket\ benefit\ directory|hurling\ ticket\ benefits\ directory|hurling\ ticket\ benefit\ guide|hurling\ ticket\ benefits\ guide|hurling\ ticket\ benefit\ handbook|hurling\ ticket\ benefits\ handbook|hurling\ ticket\ benefit\ every\ other\ month|hurling\ ticket\ benefits\ every\ other\ month|hurling\ ticket\ benefit\ every\ other\ year|hurling\ ticket\ benefits\ every\ other\ year|hurling\ ticket\ benefit\ every\ other\ week|hurling\ ticket\ benefits\ every\ other\ week|hurling\ ticket\ benefit\ twice\ weekly|hurling\ ticket\ benefits\ twice\ weekly|hurling\ ticket\ benefit\ twice\ monthly|hurling\ ticket\ benefits\ twice\ monthly|hurling\ ticket\ benefit\ twice\ yearly|hurling\ ticket\ benefits\ twice\ yearly|hurling\ ticket\ benefit\ once\ weekly|hurling\ ticket\ benefits\ once\ weekly|hurling\ ticket\ benefits\.\.\.|"hurling\ ticket\ benefit"|"hurling\ ticket\ benefits"|'hurling\ ticket\ benefit'|'hurling\ ticket\ benefits'|“hurling\ ticket\ benefit”|“hurling\ ticket\ benefits”|‘hurling\ ticket\ benefit’|‘hurling\ ticket\ benefits’|\[hurling\ ticket\ benefit\]|\[hurling\ ticket\ benefits\]|\{hurling\ ticket\ benefit\}|\{hurling\ ticket\ benefits\}|«hurling\ ticket\ benefit»|«hurling\ ticket\ benefits»|\(hurling\ ticket\ benefit|\(hurling\ ticket\ benefits|\[hurling\ ticket\ benefit|\[hurling\ ticket\ benefits|hurling​\ ticket\ benefit|hurling​\ ticket\ benefits|hurling\ ticket\ bene​fit|hurling\ ticket\ bene​fits|hurling‌\ ticket\ benefit|hurling‌\ ticket\ benefits|hurling\ ticket\ bene‌fit|hurling\ ticket\ bene‌fits|hurling‍\ ticket\ benefit|hurling‍\ ticket\ benefits|hurling\ ticket\ bene‍fit|hurling\ ticket\ bene‍fits|hurling­\ ticket\ benefit|hurling­\ ticket\ benefits|hurling\ ticket\ bene­fit|hurling\ ticket\ bene­fits|hurling⁠\ ticket\ benefit|hurling⁠\ ticket\ benefits|hurling\ ticket\ bene⁠fit|hurling\ ticket\ bene⁠fits|hurling﻿\ ticket\ benefit|hurling﻿\ ticket\ benefits|hurling\ ticket\ bene﻿fit|hurling\ ticket\ bene﻿fits|hurling\ ticket\ benefit\ \&\ perks|hurling\ ticket\ benefits\ \&\ perks|hurling\ ticket\ benefit\ \+\ perks|hurling\ ticket\ benefits\ \+\ perks|hurling\ ticket\ benefit\ \&\ benefits|hurling\ ticket\ benefits\ \&\ benefits|hurling\ ticket\ benefit\ \+\ benefits|hurling\ ticket\ benefits\ \+\ benefits|hurling\ ticket\ benefit\ \&\ extras|hurling\ ticket\ benefits\ \&\ extras|hurling\ ticket\ benefit\ \+\ extras|hurling\ ticket\ benefits\ \+\ extras|plus\ hurling\ ticket\ benefit|plus\ hurling\ ticket\ benefits|plus\ hurling\ ticket\ benefit\ program|plus\ hurling\ ticket\ benefits\ program|also\ hurling\ ticket\ benefit|also\ hurling\ ticket\ benefits|also\ hurling\ ticket\ benefit\ program|also\ hurling\ ticket\ benefits\ program|our\ hurling\ ticket\ benefit\ scheme|our\ hurling\ ticket\ benefits\ scheme|our\ hurling\ ticket\ benefit\ perk|our\ hurling\ ticket\ benefits\ perk|your\ hurling\ ticket\ benefits\ program|your\ hurling\ ticket\ benefits\ plan|your\ hurling\ ticket\ benefit\ package|your\ hurling\ ticket\ benefits\ package|your\ hurling\ ticket\ benefit\ scheme|your\ hurling\ ticket\ benefits\ scheme|your\ hurling\ ticket\ benefit\ perk|your\ hurling\ ticket\ benefits\ perk|the\ hurling\ ticket\ benefits\ program|the\ hurling\ ticket\ benefits\ scheme|the\ hurling\ ticket\ benefits\ perk|a\ hurling\ ticket\ benefits\ scheme|a\ hurling\ ticket\ benefits\ perk|free\ hurling\ ticket\ benefit\ package|free\ hurling\ ticket\ benefits\ package|free\ hurling\ ticket\ benefit\ scheme|free\ hurling\ ticket\ benefits\ scheme|free\ hurling\ ticket\ benefit\ perk|free\ hurling\ ticket\ benefits\ perk|staff\ hurling\ ticket\ benefits\ program|staff\ hurling\ ticket\ benefit\ plan|staff\ hurling\ ticket\ benefits\ plan|staff\ hurling\ ticket\ benefit\ package|staff\ hurling\ ticket\ benefits\ package|staff\ hurling\ ticket\ benefit\ scheme|staff\ hurling\ ticket\ benefits\ scheme|staff\ hurling\ ticket\ benefit\ perk|staff\ hurling\ ticket\ benefits\ perk|employee\ hurling\ ticket\ benefits\ plan|employee\ hurling\ ticket\ benefit\ package|employee\ hurling\ ticket\ benefits\ package|employee\ hurling\ ticket\ benefit\ scheme|employee\ hurling\ ticket\ benefits\ scheme|employee\ hurling\ ticket\ benefit\ perk|employee\ hurling\ ticket\ benefits\ perk|monthly\ hurling\ ticket\ benefit\ scheme|monthly\ hurling\ ticket\ benefits\ scheme|monthly\ hurling\ ticket\ benefit\ perk|monthly\ hurling\ ticket\ benefits\ perk|annual\ hurling\ ticket\ benefits\ program|annual\ hurling\ ticket\ benefits\ plan|annual\ hurling\ ticket\ benefits\ package|annual\ hurling\ ticket\ benefit\ scheme|annual\ hurling\ ticket\ benefits\ scheme|annual\ hurling\ ticket\ benefit\ perk|annual\ hurling\ ticket\ benefits\ perk|generous\ hurling\ ticket\ benefits\ plan|generous\ hurling\ ticket\ benefits\ package|generous\ hurling\ ticket\ benefit\ scheme|generous\ hurling\ ticket\ benefits\ scheme|generous\ hurling\ ticket\ benefit\ perk|generous\ hurling\ ticket\ benefits\ perk|paid\ hurling\ ticket\ benefit\ program|paid\ hurling\ ticket\ benefits\ program|paid\ hurling\ ticket\ benefit\ plan|paid\ hurling\ ticket\ benefits\ plan|paid\ hurling\ ticket\ benefit\ package|paid\ hurling\ ticket\ benefits\ package|paid\ hurling\ ticket\ benefit\ scheme|paid\ hurling\ ticket\ benefits\ scheme|paid\ hurling\ ticket\ benefit\ perk|paid\ hurling\ ticket\ benefits\ perk|includes\ hurling\ ticket\ benefits\ program|includes\ hurling\ ticket\ benefit\ plan|includes\ hurling\ ticket\ benefits\ plan|includes\ hurling\ ticket\ benefit\ package|includes\ hurling\ ticket\ benefits\ package|includes\ hurling\ ticket\ benefit\ scheme|includes\ hurling\ ticket\ benefits\ scheme|includes\ hurling\ ticket\ benefit\ perk|includes\ hurling\ ticket\ benefits\ perk|with\ hurling\ ticket\ benefit\ program|with\ hurling\ ticket\ benefits\ program|with\ hurling\ ticket\ benefit\ plan|with\ hurling\ ticket\ benefits\ plan|with\ hurling\ ticket\ benefit\ package|with\ hurling\ ticket\ benefits\ package|with\ hurling\ ticket\ benefit\ scheme|with\ hurling\ ticket\ benefits\ scheme|with\ hurling\ ticket\ benefit\ perk|with\ hurling\ ticket\ benefits\ perk|hurling\ ticket\ benefit\ for\ fiances|hurling\ ticket\ benefits\ for\ fiances|hurling\ ticket\ benefit\ for\ fiancees|hurling\ ticket\ benefits\ for\ fiancees|hurling\ ticket\ benefit\ for\ roommates|hurling\ ticket\ benefits\ for\ roommates|hurling\ ticket\ benefit\ for\ housemates|hurling\ ticket\ benefits\ for\ housemates|hurling\ ticket\ benefit\ for\ neighbors|hurling\ ticket\ benefits\ for\ neighbors|hurling\ ticket\ benefit\ for\ neighbours|hurling\ ticket\ benefits\ for\ neighbours|hurling\ ticket\ benefit\ for\ guests|hurling\ ticket\ benefits\ for\ guests|hurling\ ticket\ benefit\ for\ visitors|hurling\ ticket\ benefits\ for\ visitors|hurling\ ticket\ benefit\ lounge|hurling\ ticket\ benefits\ lounge|hurling\ ticket\ benefit\ room|hurling\ ticket\ benefits\ room|hurling\ ticket\ benefit\ space|hurling\ ticket\ benefits\ space|hurling\ ticket\ benefit\ area|hurling\ ticket\ benefits\ area|hurling\ ticket\ benefit\ zone|hurling\ ticket\ benefits\ zone|hurling\ ticket\ benefit\ corner|hurling\ ticket\ benefits\ corner|hurling\ ticket\ benefit\ hub|hurling\ ticket\ benefits\ hub|hurling\ ticket\ benefit\ club|hurling\ ticket\ benefits\ club|hurling\ ticket\ benefit\ \$4000|hurling\ ticket\ benefits\ \$4000|hurling\ ticket\ benefit\ worth\ \$4000|hurling\ ticket\ benefits\ worth\ \$4000|hurling\ ticket\ benefit\ up\ to\ \$4000|hurling\ ticket\ benefits\ up\ to\ \$4000|hurling\ ticket\ benefit\ \$725|hurling\ ticket\ benefits\ \$725|hurling\ ticket\ benefit\ \$775|hurling\ ticket\ benefits\ \$775|hurling\ ticket\ benefit\ every\ fortnight|hurling\ ticket\ benefits\ every\ fortnight|hurling\ ticket\ benefit\ fortnightly|hurling\ ticket\ benefits\ fortnightly|hurling\ ticket\ benefit\ biweekly|hurling\ ticket\ benefits\ biweekly|hurling\ ticket\ benefit\ every\ two\ weeks|hurling\ ticket\ benefits\ every\ two\ weeks|hurling\ ticket\ benefit\ every\ two\ months|hurling\ ticket\ benefits\ every\ two\ months|hurling\ ticket\ benefit\~|hurling\ ticket\ benefits\~|hurling\ ticket\ benefit\*|hurling\ ticket\ benefits\*|hurling\ ticket\ benefit\ for\ landlords|hurling\ ticket\ benefits\ for\ landlords|hurling\ ticket\ benefit\ for\ landladies|hurling\ ticket\ benefits\ for\ landladies|hurling\ ticket\ benefit\ for\ tenants|hurling\ ticket\ benefits\ for\ tenants|hurling\ ticket\ benefit\ for\ renters|hurling\ ticket\ benefits\ for\ renters|hurling\ ticket\ benefit\ for\ homeowners|hurling\ ticket\ benefits\ for\ homeowners|hurling\ ticket\ benefit\ for\ residents|hurling\ ticket\ benefits\ for\ residents|hurling\ ticket\ benefit\ for\ occupants|hurling\ ticket\ benefits\ for\ occupants|hurling\ ticket\ benefit\ for\ dwellers|hurling\ ticket\ benefits\ for\ dwellers|hurling\ ticket\ benefit\ for\ lodgers|hurling\ ticket\ benefits\ for\ lodgers|hurling\ ticket\ benefit\ for\ boarders|hurling\ ticket\ benefits\ for\ boarders|hurling\ ticket\ benefit\ arena|hurling\ ticket\ benefits\ arena|hurling\ ticket\ benefit\ stadium|hurling\ ticket\ benefits\ stadium|hurling\ ticket\ benefit\ venue|hurling\ ticket\ benefits\ venue|hurling\ ticket\ benefit\ campus|hurling\ ticket\ benefits\ campus|hurling\ ticket\ benefit\ facility|hurling\ ticket\ benefits\ facility|hurling\ ticket\ benefit\ complex|hurling\ ticket\ benefits\ complex|hurling\ ticket\ benefit\ pavilion|hurling\ ticket\ benefits\ pavilion|hurling\ ticket\ benefit\ terrace|hurling\ ticket\ benefits\ terrace|hurling\ ticket\ benefit\ balcony|hurling\ ticket\ benefits\ balcony|hurling\ ticket\ benefit\ deck|hurling\ ticket\ benefits\ deck|hurling\ ticket\ benefit\ patio|hurling\ ticket\ benefits\ patio|hurling\ ticket\ benefit\ \$4500|hurling\ ticket\ benefits\ \$4500|hurling\ ticket\ benefit\ worth\ \$4500|hurling\ ticket\ benefits\ worth\ \$4500|hurling\ ticket\ benefit\ up\ to\ \$4500|hurling\ ticket\ benefits\ up\ to\ \$4500|hurling\ ticket\ benefit\ \$825|hurling\ ticket\ benefits\ \$825|hurling\ ticket\ benefit\ \$875|hurling\ ticket\ benefits\ \$875|hurling\ ticket\ benefit\ each\ quarter|hurling\ ticket\ benefits\ each\ quarter|hurling\ ticket\ benefit\ per\ quarter|hurling\ ticket\ benefits\ per\ quarter|hurling\ ticket\ benefit\ every\ semester|hurling\ ticket\ benefits\ every\ semester|hurling\ ticket\ benefit\ each\ semester|hurling\ ticket\ benefits\ each\ semester|hurling\ ticket\ benefit\ per\ semester|hurling\ ticket\ benefits\ per\ semester|hurling\ ticket\ benefit\ every\ trimester|hurling\ ticket\ benefits\ every\ trimester|hurling\ ticket\ benefit\^|hurling\ ticket\ benefits\^|hurling\ ticket\ benefit\#|hurling\ ticket\ benefits\#|hurling\ ticket\ benefit@|hurling\ ticket\ benefits@|•hurling\ ticket\ benefit|•hurling\ ticket\ benefits|\*\ hurling\ ticket\ benefit|\*\ hurling\ ticket\ benefits|>\ hurling\ ticket\ benefit|>\ hurling\ ticket\ benefits|—\ hurling\ ticket\ benefit|—\ hurling\ ticket\ benefits|–\ hurling\ ticket\ benefit|–\ hurling\ ticket\ benefits|enjoy\ hurling\ ticket\ benefit|enjoy\ hurling\ ticket\ benefits|enjoy\ hurling\ ticket\ benefit\ program|enjoy\ hurling\ ticket\ benefits\ program|get\ hurling\ ticket\ benefit|get\ hurling\ ticket\ benefits|get\ hurling\ ticket\ benefit\ program|get\ hurling\ ticket\ benefits\ program|receive\ hurling\ ticket\ benefit|receive\ hurling\ ticket\ benefits|receive\ hurling\ ticket\ benefit\ program|receive\ hurling\ ticket\ benefits\ program|offering\ hurling\ ticket\ benefit|offering\ hurling\ ticket\ benefits|offering\ hurling\ ticket\ benefit\ program|offering\ hurling\ ticket\ benefits\ program|providing\ hurling\ ticket\ benefit|providing\ hurling\ ticket\ benefits|providing\ hurling\ ticket\ benefit\ program|providing\ hurling\ ticket\ benefits\ program|featuring\ hurling\ ticket\ benefit|featuring\ hurling\ ticket\ benefits|featuring\ hurling\ ticket\ benefit\ program|featuring\ hurling\ ticket\ benefits\ program|hurling\ ticket\ benefit\ \&\ rewards|hurling\ ticket\ benefits\ \&\ rewards|hurling\ ticket\ benefit\ \+\ rewards|hurling\ ticket\ benefits\ \+\ rewards|hurling\ ticket\ benefit\ \&\ savings|hurling\ ticket\ benefits\ \&\ savings|hurling\ ticket\ benefit\ \+\ savings|hurling\ ticket\ benefits\ \+\ savings|hurling\ ticket\ benefit\ \&\ discounts|hurling\ ticket\ benefits\ \&\ discounts|hurling\ ticket\ benefit\ \+\ discounts|hurling\ ticket\ benefits\ \+\ discounts|‹hurling\ ticket\ benefit›|‹hurling\ ticket\ benefits›|„hurling\ ticket\ benefit“|„hurling\ ticket\ benefits“|〈hurling\ ticket\ benefit〉|〈hurling\ ticket\ benefits〉|​hurling\ ticket\ benefit|​hurling\ ticket\ benefits|hurling\ ticket\ benefit​|hurling\ ticket\ benefits​|⁠hurling\ ticket\ benefit|⁠hurling\ ticket\ benefits|hurling\ ticket\ benefit⁠|hurling\ ticket\ benefits⁠|﻿hurling\ ticket\ benefit|﻿hurling\ ticket\ benefits|hurling\ ticket\ benefit﻿|hurling\ ticket\ benefits﻿|great\ hurling\ ticket\ benefit|great\ hurling\ ticket\ benefits|great\ hurling\ ticket\ benefit\ program|discounted\ hurling\ ticket\ benefit|discounted\ hurling\ ticket\ benefits|discounted\ hurling\ ticket\ benefit\ program|employer\-paid\ hurling\ ticket\ benefit|employer\-paid\ hurling\ ticket\ benefits|employer\-paid\ hurling\ ticket\ benefit\ program|company\-paid\ hurling\ ticket\ benefit|company\-paid\ hurling\ ticket\ benefits|company\-paid\ hurling\ ticket\ benefit\ program|exclusive\ hurling\ ticket\ benefit|exclusive\ hurling\ ticket\ benefits|exclusive\ hurling\ ticket\ benefit\ program|premium\ hurling\ ticket\ benefit|premium\ hurling\ ticket\ benefits|premium\ hurling\ ticket\ benefit\ program|hurling\ ticket\ benefit\ after\ probation|hurling\ ticket\ benefits\ after\ probation|hurling\ ticket\ benefit\ for\ part\-time\ employees|hurling\ ticket\ benefits\ for\ part\-time\ employees|hurling\ ticket\ benefit\ for\ full\-time\ employees|hurling\ ticket\ benefits\ for\ full\-time\ employees|hurling\ ticket\ benefit\?\?|hurling\ ticket\ benefits\?\?|hurling\ ticket\ benefits!\?|hurling\ ticket\ benefit\ for\ customers|hurling\ ticket\ benefits\ for\ customers|hurling\ ticket\ benefit\ for\ clients|hurling\ ticket\ benefits\ for\ clients|hurling\ ticket\ benefits\ for\ members|hurling\ ticket\ benefit\ for\ subscribers|hurling\ ticket\ benefits\ for\ subscribers|hurling\ ticket\ benefit\ for\ patrons|hurling\ ticket\ benefits\ for\ patrons|hurling\ ticket\ benefit\ for\ shoppers|hurling\ ticket\ benefits\ for\ shoppers|hurling\ ticket\ benefit\ for\ buyers|hurling\ ticket\ benefits\ for\ buyers|hurling\ ticket\ benefit\ for\ users|hurling\ ticket\ benefits\ for\ users|hurling\ ticket\ benefit\ studio|hurling\ ticket\ benefits\ studio|hurling\ ticket\ benefit\ gymnasium|hurling\ ticket\ benefits\ gymnasium|hurling\ ticket\ benefit\ courtyard|hurling\ ticket\ benefits\ courtyard|hurling\ ticket\ benefit\ garden|hurling\ ticket\ benefits\ garden|hurling\ ticket\ benefit\ rooftop|hurling\ ticket\ benefits\ rooftop|hurling\ ticket\ benefit\ clubhouse|hurling\ ticket\ benefits\ clubhouse|hurling\ ticket\ benefit\ lodge|hurling\ ticket\ benefits\ lodge|hurling\ ticket\ benefit\ resort|hurling\ ticket\ benefits\ resort|hurling\ ticket\ benefit\ \$5000|hurling\ ticket\ benefits\ \$5000|hurling\ ticket\ benefit\ worth\ \$5000|hurling\ ticket\ benefits\ worth\ \$5000|hurling\ ticket\ benefit\ up\ to\ \$5000|hurling\ ticket\ benefits\ up\ to\ \$5000|hurling\ ticket\ benefit\ \$925|hurling\ ticket\ benefits\ \$925|hurling\ ticket\ benefit\ \$975|hurling\ ticket\ benefits\ \$975|hurling\ ticket\ benefit\ per\ annum|hurling\ ticket\ benefits\ per\ annum|hurling\ ticket\ benefit\ each\ trimester|hurling\ ticket\ benefits\ each\ trimester|hurling\ ticket\ benefit\ per\ trimester|hurling\ ticket\ benefits\ per\ trimester|hurling\ ticket\ benefit\ every\ academic\ year|hurling\ ticket\ benefits\ every\ academic\ year|hurling\ ticket\ benefit\ each\ academic\ year|hurling\ ticket\ benefits\ each\ academic\ year|claim\ hurling\ ticket\ benefit|claim\ hurling\ ticket\ benefits|redeem\ hurling\ ticket\ benefit|redeem\ hurling\ ticket\ benefits|unlock\ hurling\ ticket\ benefit|unlock\ hurling\ ticket\ benefits|access\ hurling\ ticket\ benefit|access\ hurling\ ticket\ benefits|explore\ hurling\ ticket\ benefit|explore\ hurling\ ticket\ benefits|discover\ hurling\ ticket\ benefit|discover\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ \&\ bonuses|hurling\ ticket\ benefits\ \&\ bonuses|hurling\ ticket\ benefit\ \+\ bonuses|hurling\ ticket\ benefits\ \+\ bonuses|hurling\ ticket\ benefit\ \&\ offers|hurling\ ticket\ benefits\ \&\ offers|hurling\ ticket\ benefit\ \+\ offers|hurling\ ticket\ benefits\ \+\ offers|hurling\ ticket\ benefit\ \&\ deals|hurling\ ticket\ benefits\ \&\ deals|hurling\ ticket\ benefit\ \+\ deals|hurling\ ticket\ benefits\ \+\ deals|《hurling\ ticket\ benefit》|《hurling\ ticket\ benefits》|「hurling\ ticket\ benefit」|「hurling\ ticket\ benefits」|【hurling\ ticket\ benefit】|【hurling\ ticket\ benefits】|hurling\ ticket\ benefit%|hurling\ ticket\ benefits%|amazing\ hurling\ ticket\ benefit|amazing\ hurling\ ticket\ benefits|amazing\ hurling\ ticket\ benefit\ program|wonderful\ hurling\ ticket\ benefit|wonderful\ hurling\ ticket\ benefits|wonderful\ hurling\ ticket\ benefit\ program|outstanding\ hurling\ ticket\ benefit|outstanding\ hurling\ ticket\ benefits|outstanding\ hurling\ ticket\ benefit\ program|exceptional\ hurling\ ticket\ benefit|exceptional\ hurling\ ticket\ benefits|exceptional\ hurling\ ticket\ benefit\ program|special\ hurling\ ticket\ benefit|special\ hurling\ ticket\ benefits|special\ hurling\ ticket\ benefit\ program|unique\ hurling\ ticket\ benefit|unique\ hurling\ ticket\ benefits|unique\ hurling\ ticket\ benefit\ program|\$200\ hurling\ ticket\ benefit|\$200\ hurling\ ticket\ benefits|\$500\ hurling\ ticket\ benefit|\$500\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ up\ to\ \$500|hurling\ ticket\ benefits\ up\ to\ \$500|hurling\ ticket\ benefit\ on\ fridays|hurling\ ticket\ benefits\ on\ fridays|hurling\ ticket\ benefit\ on\ weekends|hurling\ ticket\ benefits\ on\ weekends|hurling\ ticket\ benefit\ every\ friday|hurling\ ticket\ benefit\ each\ friday|hurling\ ticket\ benefit\ for\ athletes|hurling\ ticket\ benefits\ for\ athletes|hurling\ ticket\ benefit\ for\ players|hurling\ ticket\ benefits\ for\ players|hurling\ ticket\ benefit\ for\ coaches|hurling\ ticket\ benefits\ for\ coaches|hurling\ ticket\ benefit\ for\ referees|hurling\ ticket\ benefits\ for\ referees|hurling\ ticket\ benefit\ for\ spectators|hurling\ ticket\ benefits\ for\ spectators|hurling\ ticket\ benefit\ for\ fans|hurling\ ticket\ benefits\ for\ fans|hurling\ ticket\ benefit\ for\ supporters|hurling\ ticket\ benefits\ for\ supporters|hurling\ ticket\ benefit\ field|hurling\ ticket\ benefits\ field|hurling\ ticket\ benefit\ court|hurling\ ticket\ benefits\ court|hurling\ ticket\ benefit\ pitch|hurling\ ticket\ benefits\ pitch|hurling\ ticket\ benefit\ rink|hurling\ ticket\ benefits\ rink|hurling\ ticket\ benefit\ pool|hurling\ ticket\ benefits\ pool|hurling\ ticket\ benefit\ track|hurling\ ticket\ benefits\ track|hurling\ ticket\ benefit\ trail|hurling\ ticket\ benefits\ trail|hurling\ ticket\ benefit\ beach|hurling\ ticket\ benefits\ beach|hurling\ ticket\ benefit\ \$5500|hurling\ ticket\ benefits\ \$5500|hurling\ ticket\ benefit\ worth\ \$5500|hurling\ ticket\ benefits\ worth\ \$5500|hurling\ ticket\ benefit\ up\ to\ \$5500|hurling\ ticket\ benefits\ up\ to\ \$5500|hurling\ ticket\ benefit\ \$1025|hurling\ ticket\ benefits\ \$1025|hurling\ ticket\ benefit\ \$1075|hurling\ ticket\ benefits\ \$1075|hurling\ ticket\ benefit\ each\ season|hurling\ ticket\ benefits\ each\ season|hurling\ ticket\ benefit\ per\ season|hurling\ ticket\ benefits\ per\ season|hurling\ ticket\ benefit\ every\ term|hurling\ ticket\ benefits\ every\ term|hurling\ ticket\ benefit\ each\ term|hurling\ ticket\ benefits\ each\ term|hurling\ ticket\ benefit\ per\ term|hurling\ ticket\ benefits\ per\ term|join\ hurling\ ticket\ benefit|join\ hurling\ ticket\ benefits|try\ hurling\ ticket\ benefit|try\ hurling\ ticket\ benefits|book\ hurling\ ticket\ benefit|book\ hurling\ ticket\ benefits|reserve\ hurling\ ticket\ benefit|reserve\ hurling\ ticket\ benefits|schedule\ hurling\ ticket\ benefit|schedule\ hurling\ ticket\ benefits|attend\ hurling\ ticket\ benefit|attend\ hurling\ ticket\ benefits|hurling\ ticket\ benefit\ \&\ prizes|hurling\ ticket\ benefits\ \&\ prizes|hurling\ ticket\ benefit\ \+\ prizes|hurling\ ticket\ benefits\ \+\ prizes|hurling\ ticket\ benefit\ \&\ gifts|hurling\ ticket\ benefits\ \&\ gifts|hurling\ ticket\ benefit\ \+\ gifts|hurling\ ticket\ benefits\ \+\ gifts|hurling\ ticket\ benefit\ \&\ treats|hurling\ ticket\ benefits\ \&\ treats|hurling\ ticket\ benefit\ \+\ treats|hurling\ ticket\ benefits\ \+\ treats|〔hurling\ ticket\ benefit〕|〔hurling\ ticket\ benefits〕|『hurling\ ticket\ benefit』|『hurling\ ticket\ benefits』|hurling\ ticket\ benefit_|hurling\ ticket\ benefits_|hurling\ ticket\ benefit>|hurling\ ticket\ benefits>|our\ weekly\ hurling\ ticket\ benefit|our\ weekly\ hurling\ ticket\ benefits|our\ monthly\ hurling\ ticket\ benefit|our\ monthly\ hurling\ ticket\ benefits|hurling\ ticket\ benefits\ of\ \$75|weekly\ hurling\ ticket\ benefits\ package|hurling\ ticket\ benefit\ for\ casual\ staff|hurling\ ticket\ benefits\ for\ casual\ staff|hurling\ ticket\ benefit\ for\ agency\ staff|hurling\ ticket\ benefits\ for\ agency\ staff|hurling\ ticket\ benefit\ for\ associates|hurling\ ticket\ benefits\ for\ associates|hurling\ ticket\ benefit\ for\ consultants|hurling\ ticket\ benefits\ for\ consultants|hurling\ ticket\ benefit\ for\ bar\ staff|hurling\ ticket\ benefits\ for\ bar\ staff|hurling\ ticket\ benefit\ for\ leadership|hurling\ ticket\ benefits\ for\ leadership|hurling\ ticket\ benefit\ for\ supervisors|hurling\ ticket\ benefits\ for\ supervisors|hurling\ ticket\ benefit\ of\ 200\ dollars|hurling\ ticket\ benefits\ of\ 200\ dollars|hurling\ ticket\ benefit\ for\ employees\ only|hurling\ ticket\ benefits\ for\ employees\ only|hurling\ ticket\ benefit\ up\ to\ \$50|hurling\ ticket\ benefits\ up\ to\ \$50|hurling\ ticket\ benefit\ \$50|hurling\ ticket\ benefits\ \$50|hurling\ ticket\ benefit\ \-\ free|hurling\ ticket\ benefits\ \-\ free|hurling\ ticket\ benefit\ starting\ now|hurling\ ticket\ benefits\ starting\ now|unlimited\ hurling\ ticket\ benefit|unlimited\ hurling\ ticket\ benefits|unlimited\ hurling\ ticket\ benefit\ program|full\ hurling\ ticket\ benefit|full\ hurling\ ticket\ benefits|full\ hurling\ ticket\ benefit\ program|comprehensive\ hurling\ ticket\ benefit|comprehensive\ hurling\ ticket\ benefits|comprehensive\ hurling\ ticket\ benefit\ program|onsite\ hurling\ ticket\ benefit|onsite\ hurling\ ticket\ benefits|onsite\ hurling\ ticket\ benefit\ program|on\-site\ hurling\ ticket\ benefit|on\-site\ hurling\ ticket\ benefits|on\-site\ hurling\ ticket\ benefit\ program|hurling\ ticket\ benefit\ programme|hurling\ ticket\ benefits\ programme|hurling\ ticket\ benefit\ programmes|hurling\ ticket\ benefit\ \(annual\)|hurling\ ticket\ benefits\ \(annual\)|hurling\ ticket\ benefit\ covered|hurling\ ticket\ benefits\ covered|hurling\ ticket\ benefit\ upon\ joining|hurling\ ticket\ benefits\ upon\ joining|hurling\ ticket\ benefit\ on\ joining|hurling\ ticket\ benefit\ when\ you\ join|hurling\ ticket\ benefit\ program:|hurling\ ticket\ benefit\ program\?|hurling\ ticket\ benefits\ program:|\*\*hurling\ ticket\ benefit\ program\*\*|\*hurling\ ticket\ benefit\ program\*|hurling\ ticket\ benefit\ deals|hurling\ ticket\ benefit\ offers|hurling\ ticket\ benefits\ deals|hurling\ ticket\ benefits\ offers|hurling\ ticket\ benefit\ included\?|hurling\ ticket\ benefits\ included\?|hurling\ ticket\ benefit\ guaranteed|hurling\ ticket\ benefits\ guaranteed|hurling\ ticket\ benefit\ on\ us|hurling\ ticket\ benefits\ on\ us|hurling\ ticket\ benefit\ too|hurling\ ticket\ benefits\ too|hurling\ ticket\ benefit\ in\ pay|hurling\ ticket\ benefits\ in\ pay|hurling\ ticket\ benefit\ \(level\ 2\)|hurling\ ticket\ benefits\ \(level\ 2\)|hurling\ ticket\ benefit\ level\ 2|hurling\ ticket\ benefits\ level\ 2|hurling\ ticket\ benefit\ \(level\ 3\)|hurling\ ticket\ benefit\ level\ 3|hurling\ ticket\ benefit\ \(optional\)|hurling\ ticket\ benefits\ \(optional\)|hurling\ ticket\ benefit\ \(voluntary\)|hurling\ ticket\ benefits\ \(voluntary\)|hurling\ ticket\ benefit\ \(elective\)|hurling\ ticket\ benefits\ \(elective\)|hurling\ ticket\ benefit\ \(extra\)|hurling\ ticket\ benefits\ \(extra\)|hurling\ ticket\ benefit\ \(bonus\)|hurling\ ticket\ benefits\ \(bonus\)|hurling\ ticket\ benefit\ \(additional\)|hurling\ ticket\ benefits\ \(additional\)|hurling\ ticket\ benefit\ \(available\)|hurling\ ticket\ benefits\ \(available\)|hurling\ ticket\ benefit\ \(offered\)|hurling\ ticket\ benefits\ \(offered\)|hurling\ ticket\ benefit\ \(provided\)|hurling\ ticket\ benefits\ \(provided\)|hurling\ ticket\ benefit\ \(complimentary\)|hurling\ ticket\ benefits\ \(complimentary\)|hurling\ ticket\ benefit\ \(free\ of\ charge\)|hurling\ ticket\ benefits\ \(free\ of\ charge\)|hurling\ ticket\ benefit\ \(at\ no\ cost\)|hurling\ ticket\ benefits\ \(at\ no\ cost\)|hurling\ ticket\ benefit\ \(where\ applicable\)|hurling\ ticket\ benefits\ \(where\ applicable\)|hurling\ ticket\ benefit\ \(subject\ to\ availability\)|hurling\ ticket\ benefits\ \(subject\ to\ availability\)|hurling\ ticket\ benefit\ \(terms\ apply\)|hurling\ ticket\ benefits\ \(terms\ apply\)|hurling\ ticket\ benefit\ optional|hurling\ ticket\ benefits\ optional|optional\ hurling\ ticket\ benefit|optional\ hurling\ ticket\ benefits|hurling\ ticket\ optional\ benefit|hurling\ ticket\ optional\ benefits|hurling\ ticket\ benefit\ as\ an\ extra|hurling\ ticket\ benefits\ as\ an\ extra|hurling\ ticket\ benefit\ as\ a\ bonus|hurling\ ticket\ benefits\ as\ a\ bonus|hurling\ ticket\ benefit\ where\ applicable|hurling\ ticket\ benefits\ where\ applicable|hurling\ ticket\ benefit\ subject\ to\ availability|hurling\ ticket\ benefits\ subject\ to\ availability|hurling\ ticket\ benefit\ terms\ apply|hurling\ ticket\ benefits\ terms\ apply|hurling\ ticket\ benefit\ at\ no\ extra\ cost|hurling\ ticket\ benefits\ at\ no\ extra\ cost|hurling\ ticket\ benefit\ free\ of\ charge|hurling\ ticket\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
