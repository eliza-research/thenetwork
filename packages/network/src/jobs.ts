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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ program|frisbee\ ticket\ provided\ benefit|frisbee\ ticket\ allowance\ benefit|frisbee\ ticket\ stipend\ benefit|frisbee\ ticket\ coverage\ benefit|frisbee\ ticket\ perk\ benefit\ program|frisbee\ ticket\ access\ benefit\ program|frisbee\ ticket\ benefit\ provided|employee\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ program\ provided|frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ included|frisbee\ ticket\ benefit\ package|includes\ frisbee\ ticket\ benefit|free\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\-program|frisbee\-ticket\ benefit\-program|frisbee\ ticket\ benefit\ plan|frisbee\ ticket\ benefit\ offered|frisbee\ ticket\ benefits\ program|frisbee\ ticket\-benefit|frisbee\-ticket\ benefit|frisbee\-ticket\-benefit|frisbee\ ticket\-benefit\ program|frisbee\ ticket\ benefits\ package|employee\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefits\ included|frisbee\-ticket\ benefits|frisbee\ ticket\ benefits\ plan|frisbee\ ticket\ benefits\ offered|includes\ frisbee\ ticket\ benefits|free\ frisbee\ ticket\ benefits|a\ frisbee\ ticket\ benefit|the\ frisbee\ ticket\ benefit|\(frisbee\ ticket\ benefit\)|frisbee\ ticket\ benefit\?|frisbee\ ticket\ benefit:|frisbee\ ticket\ benefits\ program\ provided|frisbee–ticket\ benefit|a\ frisbee\ ticket\ benefits|the\ frisbee\ ticket\ benefits|free\ frisbee\ ticket\ benefits\ program|includes\ frisbee\ ticket\ benefit\ program|free\ frisbee\ ticket\ benefit\ program|frisbee\ ticket\ benefit\ available|frisbee\ ticket\ benefits\ available|employee\ frisbee\ ticket\ benefits\ program|our\ frisbee\ ticket\ benefit|with\ frisbee\ ticket\ benefit|frisbee\ ticket–benefit|frisbee\ ticket\ benefit\ for\ employees|frisbee\ ticket\ benefits\ for\ employees|frisbee\ ticket\ benefit\ for\ all\ employees|frisbee\ ticket\ benefit\ for\ staff|frisbee\ ticket\ benefits\ for\ staff|frisbee\ ticket\ benefit\ for\ all\ staff|frisbee\ ticket\ benefits\ for\ all\ staff|frisbee—ticket\ benefit|frisbee\ ticket—benefit|frisbee—ticket\ benefits|frisbee\ ticket—benefits|frisbee–ticket\ benefits|frisbee\ ticket–benefits|frisbee\ ticket\-benefits|frisbee\-ticket\-benefits|frisbee\ ticket\-benefits\ program|frisbee\-ticket\ benefits\ program|frisbee\ ticket\ benefits\ for\ all\ employees|frisbee\-ticket\ benefit\ program|frisbee\-ticket\ benefit\ plan|frisbee\-ticket\ benefits\ plan|frisbee\ ticket\ benefit\ programs|frisbee\ ticket\ benefits\ programs|frisbee\ ticket\ benefits\-program|frisbee–ticket\ benefit\ program|frisbee—ticket\ benefit\ program|a\ frisbee\ ticket\ benefit\ program|the\ frisbee\ ticket\ benefit\ program|a\ frisbee\ ticket\ benefits\ program|frisbee–ticket–benefit|frisbee–ticket–benefits|frisbee—ticket—benefit|frisbee\ ticket\ benefit\ for\ team|frisbee\ ticket\ benefits\ for\ team|frisbee\ ticket\ benefit\ for\ the\ team|frisbee\ ticket\ benefits\ for\ the\ team|including\ frisbee\ ticket\ benefit|including\ frisbee\ ticket\ benefits|includes\ a\ frisbee\ ticket\ benefit|includes\ the\ frisbee\ ticket\ benefit|including\ a\ frisbee\ ticket\ benefit|including\ the\ frisbee\ ticket\ benefit|your\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ packages|frisbee\ ticket\ benefit\ plans|frisbee\ ticket\ benefits\ packages|frisbee\ ticket\ benefits\ plans|frisbee\ ticket\ benefit\ for\ everyone|frisbee\ ticket\ benefits\ for\ everyone|frisbee\ ticket\ benefit\ for\ members|frisbee\ ticket\ benefit\ for\ workers|frisbee—ticket—benefits|frisbee\ ticket\ benefit\ for\ team\ members|frisbee\ ticket\ benefits\ for\ team\ members|frisbee\ ticket\ benefit\ for\ colleagues|frisbee\ ticket\ benefits\ for\ colleagues|frisbee\ ticket\ benefit\ for\ teammates|frisbee\ ticket\ benefits\ for\ teammates|frisbee\ ticket\ benefits\ for\ workers|frisbee\ ticket\ benefit\ for\ all\ workers|frisbee\ ticket\ benefit\ for\ personnel|frisbee\ ticket\ benefits\ for\ personnel|frisbee\ ticket\ benefits\ for\ all\ workers|frisbee\ ticket\ benefit\ for\ all\ teammates|frisbee\ ticket\ benefit\ for\ all\ personnel|frisbee\ ticket\ benefits\ for\ all\ members|frisbee\ ticket\ benefit\ for\ all\ members|frisbee\ ticket\ benefit\ program\ for\ employees|frisbee\ ticket\ benefits\ program\ for\ employees|frisbee\ ticket\ benefit\ plan\ for\ staff|frisbee\ ticket\ benefits\ plan\ for\ staff|frisbee\ ticket\ benefit\ program\ for\ staff|frisbee\ ticket\ benefit\ plan\ for\ employees|frisbee\ ticket\ benefits\ program\ for\ staff|frisbee\ ticket\ benefits\ plan\ for\ employees|frisbee\ ticket\ benefit\ for\ our\ staff|frisbee\ ticket\ benefits\ for\ our\ staff|frisbee\ ticket\ benefit\ for\ our\ team|frisbee\ ticket\ benefits\ for\ our\ team|frisbee\ ticket\ benefit\ for\ our\ employees|employee\ frisbee\ ticket\ benefit\ program|employee\ frisbee\ ticket\ benefit\ plan|employees\ frisbee\ ticket\ benefit\ program|staff\ frisbee\ ticket\ benefit\ program|monthly\ frisbee\ ticket\ benefit|monthly\ frisbee\ ticket\ benefits|monthly\ frisbee\ ticket\ benefit\ program|monthly\ frisbee\ ticket\ benefits\ program|monthly\ frisbee\ ticket\ benefit\ plan|monthly\ frisbee\ ticket\ benefits\ plan|free\ frisbee\ ticket\ benefit\ plan|free\ frisbee\ ticket\ benefits\ plan|frisbee\ ticket\ benefit\ plan\ provided|frisbee\ ticket\ benefits\ plan\ provided|frisbee\ ticket\ benefit\ package\ provided|our\ frisbee\ ticket\ benefits|frisbee\-ticket\ benefit\ for\ staff|frisbee\-ticket\ benefits\ for\ staff|frisbee\-ticket\ benefit\ for\ employees|frisbee\-ticket\ benefit\ for\ team|frisbee\-ticket\ benefit\ for\ all\ employees|frisbee\-ticket\ benefit\ for\ all\ staff|frisbee\ ticket\ benefit\ for\ contractors|frisbee\ ticket\ benefits\ for\ contractors|frisbee\ ticket\ benefit\ scheme|frisbee\ ticket\ benefits\ scheme|a\ frisbee\-ticket\-benefit|a\ frisbee\-ticket\ benefit|a\ frisbee\ ticket\-benefit|the\ frisbee\-ticket\-benefit|the\ frisbee\-ticket\ benefits|the\ frisbee\ ticket\-benefits|the\ frisbee\-ticket\-benefits|frisbee\-ticket\ benefits\ programs|frisbee\-ticket\-benefits\ programs|frisbee\ ticket\-benefits\ programs|annual\ frisbee\ ticket\ benefit|annual\ frisbee\ ticket\ benefits|annual\ frisbee\ ticket\ benefit\ program|annual\ frisbee\ ticket\ benefit\ plan|frisbee\ ticket\ benefit\ for\ interns|frisbee\ ticket\ benefits\ for\ interns|frisbee\ ticket\ benefit\ program\ for\ interns|generous\ frisbee\ ticket\ benefit|generous\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ for\ you|frisbee\ ticket\ benefits\ for\ you|with\ a\ frisbee\ ticket\ benefit|with\ a\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ program\ for\ team|frisbee\ ticket\ benefits\ program\ for\ team|frisbee\ ticket\ benefit\ plan\ for\ team|frisbee\ ticket\ benefits\ plan\ for\ team|frisbee\ ticket\ benefit\ program\ for\ the\ team|frisbee\ ticket\ benefit\ plan\ for\ the\ team|frisbee\ ticket\ benefit\ program\ for\ our\ team|frisbee\ ticket\ benefit\ plan\ for\ our\ team|frisbee\ ticket\ benefit\ package\ for\ team|frisbee\ ticket\ benefits\ package\ for\ team|frisbee\ ticket\ benefit\ programs\ for\ team|frisbee\ ticket\ benefit\ plans\ for\ team|frisbee\ ticket\ benefit\ for\ new\ hires|frisbee\ ticket\ benefits\ for\ new\ hires|frisbee\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ frisbee\ ticket\ benefit|quarterly\ frisbee\ ticket\ benefits|quarterly\ frisbee\ ticket\ benefit\ program|quarterly\ frisbee\ ticket\ benefit\ plan|frisbee\ tickets\ benefit|frisbee\ tickets\ benefits|frisbee\ ticket\ benefit\ monthly|frisbee\ ticket\ benefits\ monthly|wellness\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\.\.\.|frisbee\ ticket\ benefit\ program\ for\ all\ employees|frisbee\ ticket\ benefit\ plan\ for\ all\ staff|frisbee\ ticket\ benefit\ package\ for\ employees|frisbee\ ticket\ benefit\ program\ for\ contractors|frisbee\ ticket\ benefit\ scheme\ for\ employees|frisbee\ ticket\ benefit\ for\ all\ team\ members|frisbee\ ticket\ benefit\ available\ for\ employees|frisbee\ ticket\ benefit\ included\ for\ staff|frisbee\ ticket\ benefit\ stipend|frisbee\ ticket\ benefit\ of\ \$100|frisbee\ ticket\ benefits\ program\ for\ all\ employees|frisbee\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ frisbee\ ticket\ benefit|free\ monthly\ frisbee\ ticket\ benefits|monthly\ free\ frisbee\ ticket\ benefit|free\ weekly\ frisbee\ ticket\ benefit|free\ annual\ frisbee\ ticket\ benefit|free\ quarterly\ frisbee\ ticket\ benefit|weekly\ frisbee\ ticket\ benefit|weekly\ frisbee\ ticket\ benefits|daily\ frisbee\ ticket\ benefit|daily\ frisbee\ ticket\ benefits|generous\ frisbee\ ticket\ benefit\ program|generous\ frisbee\ ticket\ benefits\ program|generous\ frisbee\ ticket\ benefit\ plan|generous\ frisbee\ ticket\ benefit\ package|monthly\ frisbee\ ticket\ benefit\ package|monthly\ frisbee\ ticket\ benefits\ package|annual\ frisbee\ ticket\ benefit\ package|quarterly\ frisbee\ ticket\ benefit\ package|weekly\ frisbee\ ticket\ benefit\ package|monthly\ frisbee\ ticket\ stipend\ benefit|frisbee\ ticket\ benefit\ entitlement|frisbee\ ticket\ benefits\ entitlement|frisbee\ ticket\ benefit\ offer|frisbee\ ticket\ benefits\ offer|frisbee\ ticket\ benefit\ perk|frisbee\ ticket\ benefits\ perk|frisbee\ ticket\ benefit\ available\ for\ staff|frisbee\ ticket\ benefit\ \(included\)|frisbee\ ticket\ benefits\ \(included\)|free\ frisbee\ ticket\ benefit\ for\ staff|free\ frisbee\ ticket\ benefits\ for\ staff|free\ frisbee\ ticket\ benefit\ for\ employees|free\ frisbee\ ticket\ benefits\ for\ employees|free\ frisbee\ ticket\ benefit\ for\ team|free\ frisbee\ ticket\ benefit\ for\ all\ staff|free\ frisbee\ ticket\ benefit\ for\ our\ staff|free\ frisbee\ ticket\ benefit\ for\ our\ team|our\ frisbee\ ticket\ benefit\ program|our\ frisbee\ ticket\ benefits\ program|our\ frisbee\ ticket\ benefit\ plan|our\ frisbee\ ticket\ benefits\ plan|our\ frisbee\ ticket\ benefit\ package|our\ frisbee\ ticket\ benefits\ package|your\ frisbee\ ticket\ benefit\ program|your\ frisbee\ ticket\ benefit\ plan|frisbee\ ticket\ benefit\ for\ remote\ staff|frisbee\ ticket\ benefits\ for\ remote\ staff|frisbee\ ticket\ benefit\ for\ remote\ employees|frisbee\ ticket\ benefits\ for\ remote\ employees|frisbee\ ticket\ benefit\ for\ remote\ team|frisbee\ ticket\ benefit\ for\ remote\ workers|frisbee\ ticket\ benefit\ for\ remote\ team\ members|remote\ frisbee\ ticket\ benefit|remote\ frisbee\ ticket\ benefits|remote\ frisbee\ ticket\ benefit\ program|frisbee\ ticket\ benefit\ for\ hybrid\ staff|frisbee\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ for\ on\-site\ staff|staff\ frisbee\ ticket\ benefit|staff\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ schemes|frisbee\ ticket\ benefits\ schemes|frisbee\ ticket\ benefit\ of\ \$50|frisbee\ ticket\ benefits\ of\ \$50|frisbee\ ticket\ benefit\ of\ \$25|frisbee\ ticket\ benefit\ of\ \$200|monthly\ free\ frisbee\ ticket\ benefits|free\ monthly\ frisbee\ ticket\ benefit\ program|with\ frisbee\ ticket\ benefits|with\ the\ frisbee\ ticket\ benefit|with\ the\ frisbee\ ticket\ benefits|our\ frisbee\ ticket\ benefit\ for\ staff|our\ frisbee\ ticket\ benefits\ for\ staff|our\ frisbee\ ticket\ benefit\ for\ employees|our\ frisbee\ ticket\ benefit\ for\ team|your\ frisbee\ ticket\ benefit\ for\ staff|frisbee\ ticket\ benefits\ provided|frisbee\ ticket\ benefit\ provided\ for\ staff|weekly\ frisbee\ ticket\ benefit\ program|weekly\ frisbee\ ticket\ benefits\ program|weekly\ frisbee\ ticket\ benefit\ plan|daily\ frisbee\ ticket\ benefit\ program|frisbee\ ticket\ benefit\ for\ part\-timers|frisbee\ ticket\ benefits\ for\ part\-timers|frisbee\ ticket\ benefit\ for\ part\-time\ staff|frisbee\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ frisbee\ ticket\ benefit|complimentary\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ for\ vendors|frisbee\ ticket\ benefits\ for\ vendors|frisbee\ ticket\ benefit\ onsite|frisbee\ ticket\ benefits\ onsite|frisbee\ ticket\ benefit\ on\-site|frisbee\ ticket\ benefit\ for\ seasonal\ staff|frisbee\ ticket\ benefits\ for\ seasonal\ staff|frisbee\ ticket\ benefit\ for\ temporary\ staff|frisbee\ ticket\ benefits\ for\ temporary\ staff|frisbee\ ticket\ benefit\ for\ contract\ staff|frisbee\ ticket\ benefits\ for\ contract\ staff|frisbee\ ticket\ benefits\ for\ on\-site\ staff|frisbee\ ticket\ benefits\ for\ on\-site\ employees|frisbee\ ticket\ benefits\ for\ hybrid\ staff|frisbee\ ticket\ benefits\ for\ hybrid\ employees|frisbee\ ticket\ benefit\ for\ hybrid\ team|frisbee\ ticket\ benefits\ for\ hybrid\ team|frisbee\ ticket\ benefits\ for\ remote\ workers|frisbee\ ticket\ benefit\ for\ on\-site\ team|frisbee\ ticket\ benefits\ for\ on\-site\ team|frisbee\ ticket\ benefit\ for\ on\-site\ workers|frisbee\ ticket\ benefits\ for\ on\-site\ workers|frisbee\ ticket\ benefit\ included\ for\ everyone|frisbee\ ticket\ benefits\ included\ for\ everyone|frisbee\ ticket\ benefit\ \(free\)|frisbee\ ticket\ benefits\ \(free\)|frisbee\ ticket\ benefit\ for\ seasonal\ employees|frisbee\ ticket\ benefit\ for\ temporary\ employees|seasonal\ frisbee\ ticket\ benefit|temporary\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ for\ seasonal\ workers|frisbee\ ticket\ benefits\ for\ seasonal\ workers|frisbee\ ticket\ benefit\ for\ contract\ workers|frisbee\ ticket\ benefits\ for\ contract\ workers|frisbee\ ticket\ benefit\ for\ hybrid\ workers|frisbee\ ticket\ benefits\ for\ hybrid\ workers|frisbee\ ticket\ benefit\ options|frisbee\ ticket\ benefits\ options|frisbee\ ticket\ benefit\ option|frisbee\ ticket\ benefit\ for\ volunteers|frisbee\ ticket\ benefits\ for\ volunteers|frisbee\ ticket\ benefits\?|frisbee\ ticket\ benefits:|frisbee\ ticket\ benefits\.|frisbee\ ticket\ benefits!|frisbee\ ticket\ benefits\)|frisbee\ ticket\ benefit\ included\ for\ all|employees\ frisbee\ ticket\ benefit|employees\ frisbee\ ticket\ benefits|a\ frisbee\ ticket\ benefit\ for\ employees|a\ frisbee\ ticket\ benefit\ for\ staff|the\ frisbee\ ticket\ benefit\ for\ employees|the\ frisbee\ ticket\ benefit\ for\ staff|frisbee\ ticket\ benefit\ for\ the\ whole\ team|frisbee\ ticket\ benefits\ for\ the\ whole\ team|frisbee\ ticket\ benefit\ for\ everybody|frisbee\ ticket\ benefits\ for\ everybody|paid\ frisbee\ ticket\ benefit|paid\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ reimbursement|frisbee\ ticket\ benefits\ reimbursement|frisbee\ ticket\ benefit\ for\ new\ staff|frisbee\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ frisbee\ ticket\ benefit|includes\ generous\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ for\ new\ employees|frisbee\ ticket\ benefits\ for\ new\ employees|frisbee\ ticket\ benefit\ for\ all|frisbee\ ticket\ benefits\ for\ all|frisbee\ ticket\ benefit\ for\ the\ staff|frisbee\ ticket\ benefits\ for\ the\ staff|frisbee\ ticket\ benefit\ for\ the\ employees|frisbee\ ticket\ benefits\ for\ the\ employees|frisbee\ ticket\ benefit\ for\ people|frisbee\ ticket\ benefits\ for\ people|frisbee\ ticket\ benefit\ for\ the\ office|frisbee\ ticket\ benefits\ for\ the\ office|offers\ frisbee\ ticket\ benefit|offers\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ at\ no\ cost|frisbee\ ticket\ benefits\ at\ no\ cost|frisbee\ ticket\ benefit\ annually|frisbee\ ticket\ benefits\ annually|frisbee\ ticket\ benefit\ yearly|frisbee\ ticket\ benefits\ yearly|frisbee\ ticket\ benefit\ for\ staff\ members|frisbee\ ticket\ benefits\ for\ staff\ members|frisbee\ ticket\ benefit\ of\ \$75|frisbee\ ticket\ benefit\ of\ \$150|frisbee\ ticket\ benefit\ of\ \$1000|yearly\ frisbee\ ticket\ benefit|yearly\ frisbee\ ticket\ benefits|we\ offer\ a\ frisbee\ ticket\ benefit|we\ offer\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ applies|frisbee\ ticket\ benefits\ apply|frisbee\ ticket\ benefit\ eligibility|frisbee\ ticket\ benefits\ eligibility|frisbee\ ticket\ benefit\ for\ freelancers|frisbee\ ticket\ benefits\ for\ freelancers|frisbee\ ticket\ benefit\ for\ gig\ workers|frisbee\ ticket\ benefit\ for\ shift\ workers|frisbee\ ticket\ benefit\ for\ night\ staff|frisbee\ ticket\ benefit\ for\ weekend\ staff|frisbee\ ticket\ benefit\ for\ hourly\ staff|frisbee\ ticket\ benefit\ for\ managers|frisbee\ ticket\ benefit\ for\ directors|frisbee\ ticket\ benefit\ for\ drivers|frisbee\ ticket\ benefit\ for\ nurses|frisbee\ ticket\ benefit\ for\ trainees|frisbee\ ticket\ benefit\ for\ part\-time\ workers|frisbee\ ticket\ benefits\ for\ part\-time\ workers|frisbee\ ticket\ benefit\ for\ full\-time\ workers|frisbee\ ticket\ benefits\ for\ full\-time\ workers|frisbee\ ticket\ benefit\ for\ our\ contractors|frisbee\ ticket\ benefits\ for\ our\ contractors|frisbee\ ticket\ benefit\ of\ \$250|frisbee\ ticket\ benefit\ of\ \$300|frisbee\ ticket\ benefit\ worth\ \$100|frisbee\ ticket\ benefit\ worth\ \$500|frisbee\ ticket\ benefit\ up\ to\ \$100|frisbee\ ticket\ benefits\ up\ to\ \$100|frisbee\ ticket\ benefit\ \(monthly\)|frisbee\ ticket\ benefits\ \(monthly\)|frisbee\ ticket\ benefit\ \(remote\)|frisbee\ ticket\ benefit\ \(for\ employees\)|frisbee\ ticket\ benefit\ subsidy|frisbee\ ticket\ benefit\ discount|frisbee\ ticket\ benefit\ voucher|subsidized\ frisbee\ ticket\ benefit|subsidized\ frisbee\ ticket\ benefits|company\ frisbee\ ticket\ benefit|company\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ –\ program|frisbee\ ticket\ benefit\ –\ included|frisbee\ ticket\ benefit!!|frisbee\ ticket\ benefits!!|frisbee\ ticket\ benefit!\?|frisbee\ ticket\ benefit\ for\ students|frisbee\ ticket\ benefits\ for\ students|frisbee\ ticket\ benefit\ for\ learners|frisbee\ ticket\ benefits\ for\ learners|frisbee\ ticket\ benefit\ for\ pupils|frisbee\ ticket\ benefit\ for\ teachers|frisbee\ ticket\ benefit\ for\ parents|frisbee\ ticket\ benefit\ for\ graduates|frisbee\ ticket\ benefit\ for\ alumni|frisbee\ ticket\ benefit\ for\ a\ student|student\ frisbee\ ticket\ benefit|student\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ credit|frisbee\ ticket\ benefits\ credit|frisbee\ ticket\ benefit\ credits|frisbee\ ticket\ benefit\ worth\ \$250|frisbee\ ticket\ benefits\ worth\ \$250|frisbee\ ticket\ benefit\ worth\ \$50|frisbee\ ticket\ benefit\ worth\ \$200|frisbee\ ticket\ benefit\ worth\ \$75|frisbee\ ticket\ benefit\ worth\ \$150|frisbee\ ticket\ benefit\ of\ \$500|frisbee\ ticket\ benefits\ of\ \$500|frisbee\ ticket\ benefit\ up\ to\ \$250|frisbee\ ticket\ benefits\ up\ to\ \$250|frisbee\ ticket\ benefit\ allowance|frisbee\ ticket\ benefits\ allowance|frisbee\ ticket\ benefit\ cashback|frisbee\ ticket\ benefit\ rebate|frisbee\ ticket\ benefit\ refund|frisbee\ ticket\ benefit\-programs|frisbee\ ticket\ benefits\-programs|frisbee\ ticket\ benefit\-plans|frisbee\ ticket\ benefit\-packages|frisbee\ ticket\ benefit–program|frisbee\ ticket\ benefit–programs|frisbee\ ticket\ benefit–plan|frisbee\ ticket\ benefit–plans|frisbee\ ticket\ benefit–package|frisbee\ ticket\ benefit–packages|frisbee\ ticket\ benefits–program|frisbee\ ticket\ benefits–programs|frisbee\ ticket\ benefit—program|frisbee\ ticket\ benefit—programs|frisbee\ ticket\ benefit—plan|frisbee\ ticket\ benefit—package|frisbee\ ticket\ benefit\ \(staff\)|frisbee\ ticket\ benefits\ \(staff\)|frisbee\ ticket\ benefit\ \(employees\)|frisbee\ ticket\ benefit\ \(team\)|frisbee\ ticket\ benefit\ \(all\ staff\)|frisbee\ ticket\ benefit\ \(everyone\)|frisbee\ ticket\ benefit\ \(for\ staff\)|no\ frisbee\ ticket\ benefit|no\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ policy|frisbee\ ticket\ benefits\ policy|frisbee\ ticket\ benefit\ policies|frisbee\ ticket\ benefits–plan|frisbee\ ticket\ benefits–plans|frisbee\ ticket\ benefits–package|frisbee\ ticket\ benefits–packages|frisbee\ ticket\ benefits—program|frisbee\ ticket\ benefits—programs|frisbee\ ticket\ benefits—plan|frisbee\ ticket\ benefits—plans|frisbee\ ticket\ benefits—package|frisbee\ ticket\ benefits—packages|frisbee\ ticket\ benefit—plans|frisbee\ ticket\ benefit—packages|frisbee\ ticket\ benefit\-perk|frisbee\ ticket\ benefit\-perks|frisbee\ ticket\ benefits\-perk|frisbee\ ticket\ benefit\-scheme|frisbee\ ticket\ benefit\-schemes|frisbee\ ticket\ benefit\-option|frisbee\ ticket\ benefit\-options|frisbee\ ticket\ benefit\-policy|frisbee\ ticket\ benefit\-policies|frisbee\ ticket\ benefit\-entitlement|frisbee\ ticket\ benefit\-reimbursement|frisbee\ ticket\ benefit\-stipend|frisbee\ ticket\ benefit\-allowance|a\ frisbee\ ticket\ benefit\ plan|a\ frisbee\ ticket\ benefit\ plans|a\ frisbee\ ticket\ benefit\ package|a\ frisbee\ ticket\ benefit\ packages|a\ frisbee\ ticket\ benefits\ plan|a\ frisbee\ ticket\ benefits\ package|a\ frisbee\ ticket\ benefit\ perk|a\ frisbee\ ticket\ benefit\ scheme|a\ frisbee\ ticket\ benefit\ policy|the\ frisbee\ ticket\ benefit\ plan|the\ frisbee\ ticket\ benefit\ package|the\ frisbee\ ticket\ benefits\ plan|the\ frisbee\ ticket\ benefits\ package|the\ frisbee\ ticket\ benefit\ perk|the\ frisbee\ ticket\ benefit\ scheme|frisbee\ ticket\ benefit\ today|frisbee\ ticket\ benefits\ today|frisbee\ ticket\ benefit\ now|frisbee\ ticket\ benefits\ now|frisbee\ ticket\ benefit\ plan\ today|frisbee\ ticket\ benefit\ program\ today|frisbee\ ticket\ benefit\ of\ \$400|frisbee\ ticket\ benefits\ of\ \$400|frisbee\ ticket\ benefit\ worth\ \$400|frisbee\ ticket\ benefits\ worth\ \$400|frisbee\ ticket\ benefit\ up\ to\ \$400|frisbee\ ticket\ benefits\ up\ to\ \$400|frisbee\ ticket\ benefit\ of\ \$600|frisbee\ ticket\ benefits\ of\ \$600|frisbee\ ticket\ benefit\ worth\ \$600|frisbee\ ticket\ benefits\ worth\ \$600|frisbee\ ticket\ benefit\ up\ to\ \$600|frisbee\ ticket\ benefits\ up\ to\ \$600|frisbee\ ticket\ benefit\ of\ \$800|frisbee\ ticket\ benefits\ of\ \$800|frisbee\ ticket\ benefit\ worth\ \$800|frisbee\ ticket\ benefits\ worth\ \$800|frisbee\ ticket\ benefit\ up\ to\ \$800|frisbee\ ticket\ benefits\ up\ to\ \$800|frisbee\ ticket\ benefit\ for\ dads|frisbee\ ticket\ benefits\ for\ dads|frisbee\ ticket\ benefit\ for\ fathers|frisbee\ ticket\ benefits\ for\ fathers|frisbee\ ticket\ benefits\ for\ parents|frisbee\ ticket\ benefit\ for\ crew|frisbee\ ticket\ benefits\ for\ crew|frisbee\ ticket\ benefit\ for\ aides|frisbee\ ticket\ benefits\ for\ aides|frisbee\ ticket\ benefit\ for\ temps|frisbee\ ticket\ benefits\ for\ temps|frisbee\ ticket\ benefit\ for\ helpers|frisbee\ ticket\ benefits\ for\ helpers|frisbee\ ticket\ benefit\ for\ apprentices|frisbee\ ticket\ benefits\ for\ apprentices|frisbee\ ticket\ benefit\ for\ applicants|frisbee\ ticket\ benefits\ for\ applicants|frisbee\ ticket\ benefit\ for\ candidates|frisbee\ ticket\ benefits\ for\ candidates|frisbee\ ticket\ benefit\ for\ executives|frisbee\ ticket\ benefits\ for\ executives|frisbee\ ticket\ benefit\ bonus|frisbee\ ticket\ benefits\ bonus|frisbee\ ticket\ benefit\ grant|frisbee\ ticket\ benefits\ grant|frisbee\ ticket\ benefit\ points|frisbee\ ticket\ benefits\ points|frisbee\ ticket\ benefit\ reward|frisbee\ ticket\ benefits\ reward|frisbee\ ticket\ benefit\ coverage|frisbee\ ticket\ benefits\ coverage|frisbee\ ticket\ benefit\ fund|frisbee\ ticket\ benefits\ fund|frisbee\ ticket\ benefit\ support|frisbee\ ticket\ benefits\ support|additional\ frisbee\ ticket\ benefit|additional\ frisbee\ ticket\ benefits|extra\ frisbee\ ticket\ benefit|extra\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ \$400|frisbee\ ticket\ benefits\ \$400|frisbee\ ticket\ benefit\ \$600|frisbee\ ticket\ benefits\ \$600|frisbee\ ticket\ benefit\ \$800|frisbee\ ticket\ benefits\ \$800|frisbee\ ticket\ benefit\ \$900|frisbee\ ticket\ benefits\ \$900|frisbee\ ticket\ benefit\ of\ \$900|frisbee\ ticket\ benefits\ of\ \$900|frisbee\ ticket\ benefit\ worth\ \$900|frisbee\ ticket\ benefits\ worth\ \$900|frisbee\ ticket\ benefit\ up\ to\ \$900|frisbee\ ticket\ benefits\ up\ to\ \$900|frisbee\ ticket\ benefit\ for\ moms|frisbee\ ticket\ benefits\ for\ moms|frisbee\ ticket\ benefit\ for\ mothers|frisbee\ ticket\ benefits\ for\ mothers|frisbee\ ticket\ benefit\ for\ kids|frisbee\ ticket\ benefits\ for\ kids|frisbee\ ticket\ benefit\ for\ children|frisbee\ ticket\ benefits\ for\ children|frisbee\ ticket\ benefit\ for\ seniors|frisbee\ ticket\ benefits\ for\ seniors|frisbee\ ticket\ benefit\ for\ retirees|frisbee\ ticket\ benefits\ for\ retirees|frisbee\ ticket\ benefit\ for\ veterans|frisbee\ ticket\ benefits\ for\ veterans|frisbee\ ticket\ benefit\ for\ spouses|frisbee\ ticket\ benefits\ for\ spouses|frisbee\ ticket\ benefit\ for\ partners|frisbee\ ticket\ benefits\ for\ partners|frisbee\ ticket\ benefit\ for\ families|frisbee\ ticket\ benefits\ for\ families|frisbee\ ticket\ benefit\ for\ dependents|frisbee\ ticket\ benefits\ for\ dependents|frisbee\ ticket\ benefit\ card|frisbee\ ticket\ benefits\ card|frisbee\ ticket\ benefit\ pass|frisbee\ ticket\ benefits\ pass|frisbee\ ticket\ benefit\ access|frisbee\ ticket\ benefits\ access|frisbee\ ticket\ benefit\ entry|frisbee\ ticket\ benefits\ entry|frisbee\ ticket\ benefit\ \$1000|frisbee\ ticket\ benefits\ \$1000|frisbee\ ticket\ benefit\ worth\ \$1000|frisbee\ ticket\ benefits\ worth\ \$1000|frisbee\ ticket\ benefit\ up\ to\ \$1000|frisbee\ ticket\ benefits\ up\ to\ \$1000|frisbee\ ticket\ benefit\ \$125|frisbee\ ticket\ benefits\ \$125|frisbee\ ticket\ benefit\ \$175|frisbee\ ticket\ benefits\ \$175|frisbee\ ticket\ benefit\ for\ grandparents|frisbee\ ticket\ benefits\ for\ grandparents|frisbee\ ticket\ benefit\ for\ toddlers|frisbee\ ticket\ benefits\ for\ toddlers|frisbee\ ticket\ benefit\ for\ infants|frisbee\ ticket\ benefits\ for\ infants|frisbee\ ticket\ benefit\ for\ babies|frisbee\ ticket\ benefits\ for\ babies|frisbee\ ticket\ benefit\ for\ teens|frisbee\ ticket\ benefits\ for\ teens|frisbee\ ticket\ benefit\ for\ teenagers|frisbee\ ticket\ benefits\ for\ teenagers|frisbee\ ticket\ benefit\ for\ adults|frisbee\ ticket\ benefits\ for\ adults|frisbee\ ticket\ benefit\ for\ women|frisbee\ ticket\ benefits\ for\ women|frisbee\ ticket\ benefit\ for\ men|frisbee\ ticket\ benefits\ for\ men|frisbee\ ticket\ benefit\ for\ girls|frisbee\ ticket\ benefits\ for\ girls|frisbee\ ticket\ benefit\ for\ boys|frisbee\ ticket\ benefits\ for\ boys|frisbee\ ticket\ benefit\ ticket|frisbee\ ticket\ benefits\ ticket|frisbee\ ticket\ benefits\ voucher|frisbee\ ticket\ benefit\ membership|frisbee\ ticket\ benefits\ membership|frisbee\ ticket\ benefit\ subscription|frisbee\ ticket\ benefits\ subscription|frisbee\ ticket\ benefit\ \$1500|frisbee\ ticket\ benefits\ \$1500|frisbee\ ticket\ benefit\ worth\ \$1500|frisbee\ ticket\ benefits\ worth\ \$1500|frisbee\ ticket\ benefit\ up\ to\ \$1500|frisbee\ ticket\ benefits\ up\ to\ \$1500|frisbee\ ticket\ benefit\ \$225|frisbee\ ticket\ benefits\ \$225|frisbee\ ticket\ benefit\ \$275|frisbee\ ticket\ benefits\ \$275|frisbee\ ticket\ benefit\ is\ included|frisbee\ ticket\ benefits\ are\ included|frisbee\ ticket\ benefit\ is\ provided|frisbee\ ticket\ benefits\ are\ provided|frisbee\ ticket\ benefit\ \-\ included|frisbee\ ticket\ benefits\ \-\ included|frisbee\ ticket\ benefit\ \-\ provided|frisbee\ ticket\ benefits\ \-\ provided|a\ monthly\ frisbee\ ticket\ benefit|a\ monthly\ frisbee\ ticket\ benefits|the\ monthly\ frisbee\ ticket\ benefit|frisbee\ ticket\ benefit\ per\ month|frisbee\ ticket\ benefits\ per\ month|frisbee\ ticket\ benefit\ per\ year|frisbee\ ticket\ benefits\ per\ year|frisbee\ ticket\ benefit\ \(worth\ \$100\)|frisbee\ ticket\ benefits\ \(worth\ \$100\)|frisbee\ ticket\ benefit\ \&\ more|frisbee\ ticket\ benefits\ \&\ more|frisbee\ ticket\ benefit\ from\ day\ one|frisbee\ ticket\ benefits\ from\ day\ one|frisbee\ ticket\ benefit\ for\ every\ employee|frisbee\ ticket\ benefits\ for\ every\ employee|frisbee\ ticket\ benefit\ for\ each\ employee|frisbee\ ticket\ benefits\ for\ each\ employee|frisbee\ ticket\ benefit\ for\ every\ worker|frisbee\ ticket\ benefits\ for\ every\ worker|frisbee\ ticket\ benefit\ for\ each\ worker|frisbee\ ticket\ benefits\ for\ each\ worker|frisbee\ ticket\ benefit\ for\ employee|frisbee\ ticket\ benefits\ for\ employee|frisbee\ ticket\ benefit\ for\ worker|frisbee\ ticket\ benefits\ for\ worker|frisbee\ ticket\ benefit\ for\ all\ the\ staff|frisbee\ ticket\ benefits\ for\ all\ the\ staff|frisbee\ ticket\ benefit\ for\ all\ the\ employees|frisbee\ ticket\ benefits\ for\ all\ the\ employees|frisbee\ ticket\ benefit\ perks|frisbee\ ticket\ benefits\ perks|frisbee\ ticket\ benefit\ weekly|frisbee\ ticket\ benefits\ weekly|frisbee\ ticket\ benefit\ \$700|frisbee\ ticket\ benefits\ \$700|frisbee\ ticket\ benefit\ \$500|frisbee\ ticket\ benefits\ \$500|frisbee\ ticket\ benefit\ worth\ \$950|frisbee\ ticket\ benefits\ worth\ \$950|frisbee\ ticket\ benefit\ worth\ \$700|frisbee\ ticket\ benefits\ worth\ \$700|frisbee\ ticket\ benefit\ up\ to\ \$700|frisbee\ ticket\ benefits\ up\ to\ \$700|frisbee\ ticket\ benefit\ for\ sons|frisbee\ ticket\ benefits\ for\ sons|frisbee\ ticket\ benefit\ for\ daughters|frisbee\ ticket\ benefits\ for\ daughters|frisbee\ ticket\ benefit\ for\ siblings|frisbee\ ticket\ benefits\ for\ siblings|frisbee\ ticket\ benefit\ for\ brothers|frisbee\ ticket\ benefits\ for\ brothers|frisbee\ ticket\ benefit\ for\ sisters|frisbee\ ticket\ benefits\ for\ sisters|frisbee\ ticket\ benefit\ for\ husbands|frisbee\ ticket\ benefits\ for\ husbands|frisbee\ ticket\ benefit\ for\ wives|frisbee\ ticket\ benefits\ for\ wives|frisbee\ ticket\ benefit\ for\ grandchildren|frisbee\ ticket\ benefits\ for\ grandchildren|frisbee\ ticket\ benefit\ for\ nieces|frisbee\ ticket\ benefits\ for\ nieces|frisbee\ ticket\ benefit\ for\ nephews|frisbee\ ticket\ benefits\ for\ nephews|frisbee\ ticket\ benefit\ for\ uncles|frisbee\ ticket\ benefits\ for\ uncles|frisbee\ ticket\ benefit\ for\ aunts|frisbee\ ticket\ benefits\ for\ aunts|frisbee\ ticket\ benefit\ for\ cousins|frisbee\ ticket\ benefits\ for\ cousins|frisbee\ ticket\ benefit\ wallet|frisbee\ ticket\ benefits\ wallet|frisbee\ ticket\ benefit\ gift|frisbee\ ticket\ benefits\ gift|frisbee\ ticket\ benefit\ coupon|frisbee\ ticket\ benefits\ coupon|frisbee\ ticket\ benefit\ deal|frisbee\ ticket\ benefits\ deal|frisbee\ ticket\ benefit\ credit\ card|frisbee\ ticket\ benefits\ credit\ card|frisbee\ ticket\ benefit\ gift\ card|frisbee\ ticket\ benefits\ gift\ card|frisbee\ ticket\ benefit\ \$2000|frisbee\ ticket\ benefits\ \$2000|frisbee\ ticket\ benefit\ worth\ \$2000|frisbee\ ticket\ benefits\ worth\ \$2000|frisbee\ ticket\ benefit\ up\ to\ \$2000|frisbee\ ticket\ benefits\ up\ to\ \$2000|frisbee\ ticket\ benefit\ \$325|frisbee\ ticket\ benefits\ \$325|frisbee\ ticket\ benefit\ \$375|frisbee\ ticket\ benefits\ \$375|frisbee\ ticket\ benefit…|frisbee\ ticket\ benefits…|frisbee\ ticket\ benefit\ …|frisbee\ ticket\ benefits\ …|frisbee\ ticket\ benefit\-|frisbee\ ticket\ benefits\-|frisbee\ ticket\ benefit\ \-|frisbee\ ticket\ benefits\ \-|frisbee\ ticket\ benefit–|frisbee\ ticket\ benefits–|frisbee\ ticket\ benefit—|frisbee\ ticket\ benefits—|frisbee\ ticket\ benefit\ wallet\ for\ employees|frisbee\ ticket\ benefits\ wallet\ for\ employees|frisbee\ ticket\ benefit\ wallet\ for\ staff|frisbee\ ticket\ benefits\ wallet\ for\ staff|frisbee\ ticket\ benefit\ for\ in\-laws|frisbee\ ticket\ benefits\ for\ in\-laws|frisbee\ ticket\ benefit\ for\ stepchildren|frisbee\ ticket\ benefits\ for\ stepchildren|frisbee\ ticket\ benefit\ for\ stepkids|frisbee\ ticket\ benefits\ for\ stepkids|frisbee\ ticket\ benefit\ for\ foster\ children|frisbee\ ticket\ benefits\ for\ foster\ children|frisbee\ ticket\ benefit\ for\ adopted\ children|frisbee\ ticket\ benefits\ for\ adopted\ children|frisbee\ ticket\ benefit\ for\ godchildren|frisbee\ ticket\ benefits\ for\ godchildren|frisbee\ ticket\ benefit\ for\ grandsons|frisbee\ ticket\ benefits\ for\ grandsons|frisbee\ ticket\ benefit\ for\ granddaughters|frisbee\ ticket\ benefits\ for\ granddaughters|frisbee\ ticket\ benefit\ for\ great\-grandchildren|frisbee\ ticket\ benefits\ for\ great\-grandchildren|frisbee\ ticket\ benefit\ for\ parents\-in\-law|frisbee\ ticket\ benefits\ for\ parents\-in\-law|frisbee\ ticket\ benefit\ for\ mothers\-in\-law|frisbee\ ticket\ benefits\ for\ mothers\-in\-law|frisbee\ ticket\ benefit\ for\ fathers\-in\-law|frisbee\ ticket\ benefits\ for\ fathers\-in\-law|frisbee\ ticket\ benefit\ for\ sisters\-in\-law|frisbee\ ticket\ benefits\ for\ sisters\-in\-law|frisbee\ ticket\ benefit\ for\ brothers\-in\-law|frisbee\ ticket\ benefits\ for\ brothers\-in\-law|frisbee\ ticket\ benefit\ check|frisbee\ ticket\ benefits\ check|frisbee\ ticket\ benefit\ payout|frisbee\ ticket\ benefits\ payout|frisbee\ ticket\ benefit\ app|frisbee\ ticket\ benefits\ app|frisbee\ ticket\ benefit\ portal|frisbee\ ticket\ benefits\ portal|frisbee\ ticket\ benefit\ account|frisbee\ ticket\ benefits\ account|frisbee\ ticket\ benefit\ balance|frisbee\ ticket\ benefits\ balance|frisbee\ ticket\ benefit\ \$2500|frisbee\ ticket\ benefits\ \$2500|frisbee\ ticket\ benefit\ worth\ \$2500|frisbee\ ticket\ benefits\ worth\ \$2500|frisbee\ ticket\ benefit\ up\ to\ \$2500|frisbee\ ticket\ benefits\ up\ to\ \$2500|frisbee\ ticket\ benefit\ \$100|frisbee\ ticket\ benefits\ \$100|frisbee\ ticket\ benefit\ \$425|frisbee\ ticket\ benefits\ \$425|frisbee\ ticket\ benefit\ \$475|frisbee\ ticket\ benefits\ \$475|frisbee\ ticket\ benefit\ each\ month|frisbee\ ticket\ benefits\ each\ month|frisbee\ ticket\ benefit\ every\ month|frisbee\ ticket\ benefits\ every\ month|frisbee\ ticket\ benefit\ each\ year|frisbee\ ticket\ benefits\ each\ year|frisbee\ ticket\ benefit\ every\ year|frisbee\ ticket\ benefits\ every\ year|frisbee\ ticket\ benefit\ each\ week|frisbee\ ticket\ benefits\ each\ week|frisbee\ ticket\ benefit\ every\ week|frisbee\ ticket\ benefits\ every\ week|frisbee\ ticket\ benefit\ each\ day|frisbee\ ticket\ benefits\ each\ day|frisbee\ ticket\ benefit\ every\ day|frisbee\ ticket\ benefits\ every\ day|frisbee\ ticket\ benefit\ per\ week|frisbee\ ticket\ benefits\ per\ week|frisbee\ ticket\ benefit\ per\ day|frisbee\ ticket\ benefits\ per\ day|frisbee\ ticket\ benefit;|frisbee\ ticket\ benefits;|frisbee\ ticket\ benefit,|frisbee\ ticket\ benefits,|frisbee\ ticket\ benefit\ check\ for\ employees|frisbee\ ticket\ benefits\ check\ for\ employees|frisbee\ ticket\ benefit\ account\ for\ staff|frisbee\ ticket\ benefits\ account\ for\ staff|free\ frisbee\ ticket\ benefits\ for\ all\ staff|free\ frisbee\ ticket\ benefit\ for\ all\ employees|free\ frisbee\ ticket\ benefits\ for\ all\ employees|free\ frisbee\ ticket\ benefits\ for\ team|free\ frisbee\ ticket\ benefit\ for\ volunteers|free\ frisbee\ ticket\ benefits\ for\ volunteers|free\ frisbee\ ticket\ benefit\ for\ workers|free\ frisbee\ ticket\ benefits\ for\ workers|free\ frisbee\ ticket\ benefit\ for\ everyone|free\ frisbee\ ticket\ benefits\ for\ everyone|free\ frisbee\ ticket\ benefit\ for\ team\ members|free\ frisbee\ ticket\ benefits\ for\ team\ members|free\ frisbee\ ticket\ benefit\ for\ colleagues|free\ frisbee\ ticket\ benefits\ for\ colleagues|includes\ frisbee\ ticket\ benefit\ for\ staff|includes\ frisbee\ ticket\ benefits\ for\ staff|includes\ frisbee\ ticket\ benefit\ for\ employees|includes\ frisbee\ ticket\ benefits\ for\ employees|includes\ frisbee\ ticket\ benefit\ for\ all\ staff|includes\ frisbee\ ticket\ benefits\ for\ all\ staff|includes\ frisbee\ ticket\ benefit\ for\ all\ employees|includes\ frisbee\ ticket\ benefits\ for\ all\ employees|includes\ frisbee\ ticket\ benefit\ for\ team|includes\ frisbee\ ticket\ benefits\ for\ team|includes\ frisbee\ ticket\ benefit\ for\ volunteers|includes\ frisbee\ ticket\ benefits\ for\ volunteers|includes\ frisbee\ ticket\ benefit\ for\ workers|includes\ frisbee\ ticket\ benefits\ for\ workers|includes\ frisbee\ ticket\ benefit\ for\ everyone|includes\ frisbee\ ticket\ benefits\ for\ everyone|includes\ frisbee\ ticket\ benefit\ for\ team\ members|includes\ frisbee\ ticket\ benefits\ for\ team\ members|includes\ frisbee\ ticket\ benefit\ for\ colleagues|includes\ frisbee\ ticket\ benefits\ for\ colleagues|with\ frisbee\ ticket\ benefit\ for\ staff|with\ frisbee\ ticket\ benefits\ for\ staff|with\ frisbee\ ticket\ benefit\ for\ employees|with\ frisbee\ ticket\ benefits\ for\ employees|with\ frisbee\ ticket\ benefit\ for\ all\ staff|with\ frisbee\ ticket\ benefits\ for\ all\ staff|with\ frisbee\ ticket\ benefit\ for\ all\ employees|with\ frisbee\ ticket\ benefits\ for\ all\ employees|with\ frisbee\ ticket\ benefit\ for\ team|with\ frisbee\ ticket\ benefits\ for\ team|with\ frisbee\ ticket\ benefit\ for\ volunteers|with\ frisbee\ ticket\ benefits\ for\ volunteers|with\ frisbee\ ticket\ benefit\ for\ workers|with\ frisbee\ ticket\ benefits\ for\ workers|with\ frisbee\ ticket\ benefit\ for\ everyone|with\ frisbee\ ticket\ benefits\ for\ everyone|with\ frisbee\ ticket\ benefit\ for\ team\ members|with\ frisbee\ ticket\ benefits\ for\ team\ members|with\ frisbee\ ticket\ benefit\ for\ colleagues|with\ frisbee\ ticket\ benefits\ for\ colleagues|our\ frisbee\ ticket\ benefits\ for\ employees|our\ frisbee\ ticket\ benefit\ for\ all\ staff|our\ frisbee\ ticket\ benefits\ for\ all\ staff|our\ frisbee\ ticket\ benefit\ for\ all\ employees|our\ frisbee\ ticket\ benefits\ for\ all\ employees|our\ frisbee\ ticket\ benefits\ for\ team|our\ frisbee\ ticket\ benefit\ for\ volunteers|our\ frisbee\ ticket\ benefits\ for\ volunteers|our\ frisbee\ ticket\ benefit\ for\ workers|our\ frisbee\ ticket\ benefits\ for\ workers|our\ frisbee\ ticket\ benefit\ for\ everyone|our\ frisbee\ ticket\ benefits\ for\ everyone|our\ frisbee\ ticket\ benefit\ for\ team\ members|our\ frisbee\ ticket\ benefits\ for\ team\ members|our\ frisbee\ ticket\ benefit\ for\ colleagues|our\ frisbee\ ticket\ benefits\ for\ colleagues|your\ frisbee\ ticket\ benefits\ for\ staff|your\ frisbee\ ticket\ benefit\ for\ employees|your\ frisbee\ ticket\ benefits\ for\ employees|your\ frisbee\ ticket\ benefit\ for\ all\ staff|your\ frisbee\ ticket\ benefits\ for\ all\ staff|your\ frisbee\ ticket\ benefit\ for\ all\ employees|your\ frisbee\ ticket\ benefits\ for\ all\ employees|your\ frisbee\ ticket\ benefit\ for\ team|your\ frisbee\ ticket\ benefits\ for\ team|your\ frisbee\ ticket\ benefit\ for\ volunteers|your\ frisbee\ ticket\ benefits\ for\ volunteers|your\ frisbee\ ticket\ benefit\ for\ workers|your\ frisbee\ ticket\ benefits\ for\ workers|your\ frisbee\ ticket\ benefit\ for\ everyone|your\ frisbee\ ticket\ benefits\ for\ everyone|your\ frisbee\ ticket\ benefit\ for\ team\ members|your\ frisbee\ ticket\ benefits\ for\ team\ members|your\ frisbee\ ticket\ benefit\ for\ colleagues|your\ frisbee\ ticket\ benefits\ for\ colleagues|frisbee\ ticket\ benefit\ for\ widows|frisbee\ ticket\ benefits\ for\ widows|frisbee\ ticket\ benefit\ for\ widowers|frisbee\ ticket\ benefits\ for\ widowers|frisbee\ ticket\ benefit\ for\ orphans|frisbee\ ticket\ benefits\ for\ orphans|frisbee\ ticket\ benefit\ for\ foster\ parents|frisbee\ ticket\ benefits\ for\ foster\ parents|frisbee\ ticket\ benefit\ for\ single\ parents|frisbee\ ticket\ benefits\ for\ single\ parents|frisbee\ ticket\ benefit\ for\ new\ parents|frisbee\ ticket\ benefits\ for\ new\ parents|frisbee\ ticket\ benefit\ for\ expecting\ mothers|frisbee\ ticket\ benefits\ for\ expecting\ mothers|frisbee\ ticket\ benefit\ for\ pregnant\ women|frisbee\ ticket\ benefits\ for\ pregnant\ women|frisbee\ ticket\ benefit\ helpline|frisbee\ ticket\ benefits\ helpline|frisbee\ ticket\ benefit\ hotline|frisbee\ ticket\ benefits\ hotline|frisbee\ ticket\ benefit\ center|frisbee\ ticket\ benefits\ center|frisbee\ ticket\ benefit\ centre|frisbee\ ticket\ benefits\ centre|frisbee\ ticket\ benefit\ office|frisbee\ ticket\ benefits\ office|frisbee\ ticket\ benefit\ desk|frisbee\ ticket\ benefits\ desk|frisbee\ ticket\ benefit\ line|frisbee\ ticket\ benefits\ line|frisbee\ ticket\ benefit\ \$3000|frisbee\ ticket\ benefits\ \$3000|frisbee\ ticket\ benefit\ worth\ \$3000|frisbee\ ticket\ benefits\ worth\ \$3000|frisbee\ ticket\ benefit\ up\ to\ \$3000|frisbee\ ticket\ benefits\ up\ to\ \$3000|frisbee\ ticket\ benefit\ \$525|frisbee\ ticket\ benefits\ \$525|frisbee\ ticket\ benefit\ \$575|frisbee\ ticket\ benefits\ \$575|frisbee\ ticket\ benefit\ twice\ a\ month|frisbee\ ticket\ benefits\ twice\ a\ month|frisbee\ ticket\ benefit\ twice\ a\ year|frisbee\ ticket\ benefits\ twice\ a\ year|frisbee\ ticket\ benefit\ once\ a\ month|frisbee\ ticket\ benefits\ once\ a\ month|frisbee\ ticket\ benefit\ once\ a\ year|frisbee\ ticket\ benefits\ once\ a\ year|frisbee\ ticket\ benefit\.\.|frisbee\ ticket\ benefits\.\.|free\ frisbee\-ticket\ benefit|free\ frisbee\-ticket\ benefits|includes\ frisbee\-ticket\ benefit|includes\ frisbee\-ticket\ benefits|with\ frisbee\-ticket\ benefit|with\ frisbee\-ticket\ benefits|our\ frisbee\-ticket\ benefit|our\ frisbee\-ticket\ benefits|your\ frisbee\-ticket\ benefit|your\ frisbee\-ticket\ benefits|a\ frisbee\-ticket\ benefits|the\ frisbee\-ticket\ benefit|monthly\ frisbee\-ticket\ benefit|monthly\ frisbee\-ticket\ benefits|annual\ frisbee\-ticket\ benefit|annual\ frisbee\-ticket\ benefits|generous\ frisbee\-ticket\ benefit|generous\ frisbee\-ticket\ benefits|paid\ frisbee\-ticket\ benefit|paid\ frisbee\-ticket\ benefits|frisbee\-ticket\ benefits\ for\ employees|frisbee\-ticket\ benefits\ for\ all\ staff|frisbee\-ticket\ benefits\ for\ all\ employees|frisbee\-ticket\ benefits\ for\ team|frisbee\-ticket\ benefit\ for\ volunteers|frisbee\-ticket\ benefits\ for\ volunteers|frisbee\-ticket\ benefit\ for\ workers|frisbee\-ticket\ benefits\ for\ workers|frisbee\-ticket\ benefit\ for\ everyone|frisbee\-ticket\ benefits\ for\ everyone|frisbee\-ticket\ benefit\ for\ team\ members|frisbee\-ticket\ benefits\ for\ team\ members|frisbee\-ticket\ benefit\ for\ colleagues|frisbee\-ticket\ benefits\ for\ colleagues|frisbee\-ticket\ benefit\ for\ contractors|frisbee\-ticket\ benefits\ for\ contractors|frisbee\-ticket\ benefit\ for\ interns|frisbee\-ticket\ benefits\ for\ interns|frisbee\-ticket\ benefit\ package|frisbee\-ticket\ benefits\ package|frisbee\-ticket\ benefit\ scheme|frisbee\-ticket\ benefits\ scheme|frisbee\-ticket\ benefit\ policy|frisbee\-ticket\ benefits\ policy|frisbee\-ticket\ benefit\ perk|frisbee\-ticket\ benefits\ perk|frisbee\-ticket\ benefit\ options|frisbee\-ticket\ benefits\ options|frisbee\ ticket\ benefit\ \$3500|frisbee\ ticket\ benefits\ \$3500|frisbee\ ticket\ benefit\ worth\ \$3500|frisbee\ ticket\ benefits\ worth\ \$3500|frisbee\ ticket\ benefit\ up\ to\ \$3500|frisbee\ ticket\ benefits\ up\ to\ \$3500|frisbee\ ticket\ benefit\ \$625|frisbee\ ticket\ benefits\ \$625|frisbee\ ticket\ benefit\ \$675|frisbee\ ticket\ benefits\ \$675|frisbee\ ticket\ benefit\ for\ stepparents|frisbee\ ticket\ benefits\ for\ stepparents|frisbee\ ticket\ benefit\ for\ stepmothers|frisbee\ ticket\ benefits\ for\ stepmothers|frisbee\ ticket\ benefit\ for\ stepfathers|frisbee\ ticket\ benefits\ for\ stepfathers|frisbee\ ticket\ benefit\ for\ godparents|frisbee\ ticket\ benefits\ for\ godparents|frisbee\ ticket\ benefit\ for\ godmothers|frisbee\ ticket\ benefits\ for\ godmothers|frisbee\ ticket\ benefit\ for\ godfathers|frisbee\ ticket\ benefits\ for\ godfathers|frisbee\ ticket\ benefit\ for\ boyfriends|frisbee\ ticket\ benefits\ for\ boyfriends|frisbee\ ticket\ benefit\ for\ girlfriends|frisbee\ ticket\ benefits\ for\ girlfriends|frisbee\ ticket\ benefit\ marketplace|frisbee\ ticket\ benefits\ marketplace|frisbee\ ticket\ benefit\ store|frisbee\ ticket\ benefits\ store|frisbee\ ticket\ benefit\ shop|frisbee\ ticket\ benefits\ shop|frisbee\ ticket\ benefit\ catalog|frisbee\ ticket\ benefits\ catalog|frisbee\ ticket\ benefit\ catalogue|frisbee\ ticket\ benefits\ catalogue|frisbee\ ticket\ benefit\ directory|frisbee\ ticket\ benefits\ directory|frisbee\ ticket\ benefit\ guide|frisbee\ ticket\ benefits\ guide|frisbee\ ticket\ benefit\ handbook|frisbee\ ticket\ benefits\ handbook|frisbee\ ticket\ benefit\ every\ other\ month|frisbee\ ticket\ benefits\ every\ other\ month|frisbee\ ticket\ benefit\ every\ other\ year|frisbee\ ticket\ benefits\ every\ other\ year|frisbee\ ticket\ benefit\ every\ other\ week|frisbee\ ticket\ benefits\ every\ other\ week|frisbee\ ticket\ benefit\ twice\ weekly|frisbee\ ticket\ benefits\ twice\ weekly|frisbee\ ticket\ benefit\ twice\ monthly|frisbee\ ticket\ benefits\ twice\ monthly|frisbee\ ticket\ benefit\ twice\ yearly|frisbee\ ticket\ benefits\ twice\ yearly|frisbee\ ticket\ benefit\ once\ weekly|frisbee\ ticket\ benefits\ once\ weekly|frisbee\ ticket\ benefits\.\.\.|"frisbee\ ticket\ benefit"|"frisbee\ ticket\ benefits"|'frisbee\ ticket\ benefit'|'frisbee\ ticket\ benefits'|“frisbee\ ticket\ benefit”|“frisbee\ ticket\ benefits”|‘frisbee\ ticket\ benefit’|‘frisbee\ ticket\ benefits’|\[frisbee\ ticket\ benefit\]|\[frisbee\ ticket\ benefits\]|\{frisbee\ ticket\ benefit\}|\{frisbee\ ticket\ benefits\}|«frisbee\ ticket\ benefit»|«frisbee\ ticket\ benefits»|\(frisbee\ ticket\ benefit|\(frisbee\ ticket\ benefits|\[frisbee\ ticket\ benefit|\[frisbee\ ticket\ benefits|frisbee​\ ticket\ benefit|frisbee​\ ticket\ benefits|frisbee\ ticket\ bene​fit|frisbee\ ticket\ bene​fits|frisbee‌\ ticket\ benefit|frisbee‌\ ticket\ benefits|frisbee\ ticket\ bene‌fit|frisbee\ ticket\ bene‌fits|frisbee‍\ ticket\ benefit|frisbee‍\ ticket\ benefits|frisbee\ ticket\ bene‍fit|frisbee\ ticket\ bene‍fits|frisbee­\ ticket\ benefit|frisbee­\ ticket\ benefits|frisbee\ ticket\ bene­fit|frisbee\ ticket\ bene­fits|frisbee⁠\ ticket\ benefit|frisbee⁠\ ticket\ benefits|frisbee\ ticket\ bene⁠fit|frisbee\ ticket\ bene⁠fits|frisbee﻿\ ticket\ benefit|frisbee﻿\ ticket\ benefits|frisbee\ ticket\ bene﻿fit|frisbee\ ticket\ bene﻿fits|frisbee\ ticket\ benefit\ \&\ perks|frisbee\ ticket\ benefits\ \&\ perks|frisbee\ ticket\ benefit\ \+\ perks|frisbee\ ticket\ benefits\ \+\ perks|frisbee\ ticket\ benefit\ \&\ benefits|frisbee\ ticket\ benefits\ \&\ benefits|frisbee\ ticket\ benefit\ \+\ benefits|frisbee\ ticket\ benefits\ \+\ benefits|frisbee\ ticket\ benefit\ \&\ extras|frisbee\ ticket\ benefits\ \&\ extras|frisbee\ ticket\ benefit\ \+\ extras|frisbee\ ticket\ benefits\ \+\ extras|plus\ frisbee\ ticket\ benefit|plus\ frisbee\ ticket\ benefits|plus\ frisbee\ ticket\ benefit\ program|plus\ frisbee\ ticket\ benefits\ program|also\ frisbee\ ticket\ benefit|also\ frisbee\ ticket\ benefits|also\ frisbee\ ticket\ benefit\ program|also\ frisbee\ ticket\ benefits\ program|our\ frisbee\ ticket\ benefit\ scheme|our\ frisbee\ ticket\ benefits\ scheme|our\ frisbee\ ticket\ benefit\ perk|our\ frisbee\ ticket\ benefits\ perk|your\ frisbee\ ticket\ benefits\ program|your\ frisbee\ ticket\ benefits\ plan|your\ frisbee\ ticket\ benefit\ package|your\ frisbee\ ticket\ benefits\ package|your\ frisbee\ ticket\ benefit\ scheme|your\ frisbee\ ticket\ benefits\ scheme|your\ frisbee\ ticket\ benefit\ perk|your\ frisbee\ ticket\ benefits\ perk|the\ frisbee\ ticket\ benefits\ program|the\ frisbee\ ticket\ benefits\ scheme|the\ frisbee\ ticket\ benefits\ perk|a\ frisbee\ ticket\ benefits\ scheme|a\ frisbee\ ticket\ benefits\ perk|free\ frisbee\ ticket\ benefit\ package|free\ frisbee\ ticket\ benefits\ package|free\ frisbee\ ticket\ benefit\ scheme|free\ frisbee\ ticket\ benefits\ scheme|free\ frisbee\ ticket\ benefit\ perk|free\ frisbee\ ticket\ benefits\ perk|staff\ frisbee\ ticket\ benefits\ program|staff\ frisbee\ ticket\ benefit\ plan|staff\ frisbee\ ticket\ benefits\ plan|staff\ frisbee\ ticket\ benefit\ package|staff\ frisbee\ ticket\ benefits\ package|staff\ frisbee\ ticket\ benefit\ scheme|staff\ frisbee\ ticket\ benefits\ scheme|staff\ frisbee\ ticket\ benefit\ perk|staff\ frisbee\ ticket\ benefits\ perk|employee\ frisbee\ ticket\ benefits\ plan|employee\ frisbee\ ticket\ benefit\ package|employee\ frisbee\ ticket\ benefits\ package|employee\ frisbee\ ticket\ benefit\ scheme|employee\ frisbee\ ticket\ benefits\ scheme|employee\ frisbee\ ticket\ benefit\ perk|employee\ frisbee\ ticket\ benefits\ perk|monthly\ frisbee\ ticket\ benefit\ scheme|monthly\ frisbee\ ticket\ benefits\ scheme|monthly\ frisbee\ ticket\ benefit\ perk|monthly\ frisbee\ ticket\ benefits\ perk|annual\ frisbee\ ticket\ benefits\ program|annual\ frisbee\ ticket\ benefits\ plan|annual\ frisbee\ ticket\ benefits\ package|annual\ frisbee\ ticket\ benefit\ scheme|annual\ frisbee\ ticket\ benefits\ scheme|annual\ frisbee\ ticket\ benefit\ perk|annual\ frisbee\ ticket\ benefits\ perk|generous\ frisbee\ ticket\ benefits\ plan|generous\ frisbee\ ticket\ benefits\ package|generous\ frisbee\ ticket\ benefit\ scheme|generous\ frisbee\ ticket\ benefits\ scheme|generous\ frisbee\ ticket\ benefit\ perk|generous\ frisbee\ ticket\ benefits\ perk|paid\ frisbee\ ticket\ benefit\ program|paid\ frisbee\ ticket\ benefits\ program|paid\ frisbee\ ticket\ benefit\ plan|paid\ frisbee\ ticket\ benefits\ plan|paid\ frisbee\ ticket\ benefit\ package|paid\ frisbee\ ticket\ benefits\ package|paid\ frisbee\ ticket\ benefit\ scheme|paid\ frisbee\ ticket\ benefits\ scheme|paid\ frisbee\ ticket\ benefit\ perk|paid\ frisbee\ ticket\ benefits\ perk|includes\ frisbee\ ticket\ benefits\ program|includes\ frisbee\ ticket\ benefit\ plan|includes\ frisbee\ ticket\ benefits\ plan|includes\ frisbee\ ticket\ benefit\ package|includes\ frisbee\ ticket\ benefits\ package|includes\ frisbee\ ticket\ benefit\ scheme|includes\ frisbee\ ticket\ benefits\ scheme|includes\ frisbee\ ticket\ benefit\ perk|includes\ frisbee\ ticket\ benefits\ perk|with\ frisbee\ ticket\ benefit\ program|with\ frisbee\ ticket\ benefits\ program|with\ frisbee\ ticket\ benefit\ plan|with\ frisbee\ ticket\ benefits\ plan|with\ frisbee\ ticket\ benefit\ package|with\ frisbee\ ticket\ benefits\ package|with\ frisbee\ ticket\ benefit\ scheme|with\ frisbee\ ticket\ benefits\ scheme|with\ frisbee\ ticket\ benefit\ perk|with\ frisbee\ ticket\ benefits\ perk|frisbee\ ticket\ benefit\ for\ fiances|frisbee\ ticket\ benefits\ for\ fiances|frisbee\ ticket\ benefit\ for\ fiancees|frisbee\ ticket\ benefits\ for\ fiancees|frisbee\ ticket\ benefit\ for\ roommates|frisbee\ ticket\ benefits\ for\ roommates|frisbee\ ticket\ benefit\ for\ housemates|frisbee\ ticket\ benefits\ for\ housemates|frisbee\ ticket\ benefit\ for\ neighbors|frisbee\ ticket\ benefits\ for\ neighbors|frisbee\ ticket\ benefit\ for\ neighbours|frisbee\ ticket\ benefits\ for\ neighbours|frisbee\ ticket\ benefit\ for\ guests|frisbee\ ticket\ benefits\ for\ guests|frisbee\ ticket\ benefit\ for\ visitors|frisbee\ ticket\ benefits\ for\ visitors|frisbee\ ticket\ benefit\ lounge|frisbee\ ticket\ benefits\ lounge|frisbee\ ticket\ benefit\ room|frisbee\ ticket\ benefits\ room|frisbee\ ticket\ benefit\ space|frisbee\ ticket\ benefits\ space|frisbee\ ticket\ benefit\ area|frisbee\ ticket\ benefits\ area|frisbee\ ticket\ benefit\ zone|frisbee\ ticket\ benefits\ zone|frisbee\ ticket\ benefit\ corner|frisbee\ ticket\ benefits\ corner|frisbee\ ticket\ benefit\ hub|frisbee\ ticket\ benefits\ hub|frisbee\ ticket\ benefit\ club|frisbee\ ticket\ benefits\ club|frisbee\ ticket\ benefit\ \$4000|frisbee\ ticket\ benefits\ \$4000|frisbee\ ticket\ benefit\ worth\ \$4000|frisbee\ ticket\ benefits\ worth\ \$4000|frisbee\ ticket\ benefit\ up\ to\ \$4000|frisbee\ ticket\ benefits\ up\ to\ \$4000|frisbee\ ticket\ benefit\ \$725|frisbee\ ticket\ benefits\ \$725|frisbee\ ticket\ benefit\ \$775|frisbee\ ticket\ benefits\ \$775|frisbee\ ticket\ benefit\ every\ fortnight|frisbee\ ticket\ benefits\ every\ fortnight|frisbee\ ticket\ benefit\ fortnightly|frisbee\ ticket\ benefits\ fortnightly|frisbee\ ticket\ benefit\ biweekly|frisbee\ ticket\ benefits\ biweekly|frisbee\ ticket\ benefit\ every\ two\ weeks|frisbee\ ticket\ benefits\ every\ two\ weeks|frisbee\ ticket\ benefit\ every\ two\ months|frisbee\ ticket\ benefits\ every\ two\ months|frisbee\ ticket\ benefit\~|frisbee\ ticket\ benefits\~|frisbee\ ticket\ benefit\*|frisbee\ ticket\ benefits\*|frisbee\ ticket\ benefit\ for\ landlords|frisbee\ ticket\ benefits\ for\ landlords|frisbee\ ticket\ benefit\ for\ landladies|frisbee\ ticket\ benefits\ for\ landladies|frisbee\ ticket\ benefit\ for\ tenants|frisbee\ ticket\ benefits\ for\ tenants|frisbee\ ticket\ benefit\ for\ renters|frisbee\ ticket\ benefits\ for\ renters|frisbee\ ticket\ benefit\ for\ homeowners|frisbee\ ticket\ benefits\ for\ homeowners|frisbee\ ticket\ benefit\ for\ residents|frisbee\ ticket\ benefits\ for\ residents|frisbee\ ticket\ benefit\ for\ occupants|frisbee\ ticket\ benefits\ for\ occupants|frisbee\ ticket\ benefit\ for\ dwellers|frisbee\ ticket\ benefits\ for\ dwellers|frisbee\ ticket\ benefit\ for\ lodgers|frisbee\ ticket\ benefits\ for\ lodgers|frisbee\ ticket\ benefit\ for\ boarders|frisbee\ ticket\ benefits\ for\ boarders|frisbee\ ticket\ benefit\ arena|frisbee\ ticket\ benefits\ arena|frisbee\ ticket\ benefit\ stadium|frisbee\ ticket\ benefits\ stadium|frisbee\ ticket\ benefit\ venue|frisbee\ ticket\ benefits\ venue|frisbee\ ticket\ benefit\ campus|frisbee\ ticket\ benefits\ campus|frisbee\ ticket\ benefit\ facility|frisbee\ ticket\ benefits\ facility|frisbee\ ticket\ benefit\ complex|frisbee\ ticket\ benefits\ complex|frisbee\ ticket\ benefit\ pavilion|frisbee\ ticket\ benefits\ pavilion|frisbee\ ticket\ benefit\ terrace|frisbee\ ticket\ benefits\ terrace|frisbee\ ticket\ benefit\ balcony|frisbee\ ticket\ benefits\ balcony|frisbee\ ticket\ benefit\ deck|frisbee\ ticket\ benefits\ deck|frisbee\ ticket\ benefit\ patio|frisbee\ ticket\ benefits\ patio|frisbee\ ticket\ benefit\ \$4500|frisbee\ ticket\ benefits\ \$4500|frisbee\ ticket\ benefit\ worth\ \$4500|frisbee\ ticket\ benefits\ worth\ \$4500|frisbee\ ticket\ benefit\ up\ to\ \$4500|frisbee\ ticket\ benefits\ up\ to\ \$4500|frisbee\ ticket\ benefit\ \$825|frisbee\ ticket\ benefits\ \$825|frisbee\ ticket\ benefit\ \$875|frisbee\ ticket\ benefits\ \$875|frisbee\ ticket\ benefit\ each\ quarter|frisbee\ ticket\ benefits\ each\ quarter|frisbee\ ticket\ benefit\ per\ quarter|frisbee\ ticket\ benefits\ per\ quarter|frisbee\ ticket\ benefit\ every\ semester|frisbee\ ticket\ benefits\ every\ semester|frisbee\ ticket\ benefit\ each\ semester|frisbee\ ticket\ benefits\ each\ semester|frisbee\ ticket\ benefit\ per\ semester|frisbee\ ticket\ benefits\ per\ semester|frisbee\ ticket\ benefit\ every\ trimester|frisbee\ ticket\ benefits\ every\ trimester|frisbee\ ticket\ benefit\^|frisbee\ ticket\ benefits\^|frisbee\ ticket\ benefit\#|frisbee\ ticket\ benefits\#|frisbee\ ticket\ benefit@|frisbee\ ticket\ benefits@|•frisbee\ ticket\ benefit|•frisbee\ ticket\ benefits|\*\ frisbee\ ticket\ benefit|\*\ frisbee\ ticket\ benefits|>\ frisbee\ ticket\ benefit|>\ frisbee\ ticket\ benefits|—\ frisbee\ ticket\ benefit|—\ frisbee\ ticket\ benefits|–\ frisbee\ ticket\ benefit|–\ frisbee\ ticket\ benefits|enjoy\ frisbee\ ticket\ benefit|enjoy\ frisbee\ ticket\ benefits|enjoy\ frisbee\ ticket\ benefit\ program|enjoy\ frisbee\ ticket\ benefits\ program|get\ frisbee\ ticket\ benefit|get\ frisbee\ ticket\ benefits|get\ frisbee\ ticket\ benefit\ program|get\ frisbee\ ticket\ benefits\ program|receive\ frisbee\ ticket\ benefit|receive\ frisbee\ ticket\ benefits|receive\ frisbee\ ticket\ benefit\ program|receive\ frisbee\ ticket\ benefits\ program|offering\ frisbee\ ticket\ benefit|offering\ frisbee\ ticket\ benefits|offering\ frisbee\ ticket\ benefit\ program|offering\ frisbee\ ticket\ benefits\ program|providing\ frisbee\ ticket\ benefit|providing\ frisbee\ ticket\ benefits|providing\ frisbee\ ticket\ benefit\ program|providing\ frisbee\ ticket\ benefits\ program|featuring\ frisbee\ ticket\ benefit|featuring\ frisbee\ ticket\ benefits|featuring\ frisbee\ ticket\ benefit\ program|featuring\ frisbee\ ticket\ benefits\ program|frisbee\ ticket\ benefit\ \&\ rewards|frisbee\ ticket\ benefits\ \&\ rewards|frisbee\ ticket\ benefit\ \+\ rewards|frisbee\ ticket\ benefits\ \+\ rewards|frisbee\ ticket\ benefit\ \&\ savings|frisbee\ ticket\ benefits\ \&\ savings|frisbee\ ticket\ benefit\ \+\ savings|frisbee\ ticket\ benefits\ \+\ savings|frisbee\ ticket\ benefit\ \&\ discounts|frisbee\ ticket\ benefits\ \&\ discounts|frisbee\ ticket\ benefit\ \+\ discounts|frisbee\ ticket\ benefits\ \+\ discounts|‹frisbee\ ticket\ benefit›|‹frisbee\ ticket\ benefits›|„frisbee\ ticket\ benefit“|„frisbee\ ticket\ benefits“|〈frisbee\ ticket\ benefit〉|〈frisbee\ ticket\ benefits〉|​frisbee\ ticket\ benefit|​frisbee\ ticket\ benefits|frisbee\ ticket\ benefit​|frisbee\ ticket\ benefits​|⁠frisbee\ ticket\ benefit|⁠frisbee\ ticket\ benefits|frisbee\ ticket\ benefit⁠|frisbee\ ticket\ benefits⁠|﻿frisbee\ ticket\ benefit|﻿frisbee\ ticket\ benefits|frisbee\ ticket\ benefit﻿|frisbee\ ticket\ benefits﻿|great\ frisbee\ ticket\ benefit|great\ frisbee\ ticket\ benefits|great\ frisbee\ ticket\ benefit\ program|discounted\ frisbee\ ticket\ benefit|discounted\ frisbee\ ticket\ benefits|discounted\ frisbee\ ticket\ benefit\ program|employer\-paid\ frisbee\ ticket\ benefit|employer\-paid\ frisbee\ ticket\ benefits|employer\-paid\ frisbee\ ticket\ benefit\ program|company\-paid\ frisbee\ ticket\ benefit|company\-paid\ frisbee\ ticket\ benefits|company\-paid\ frisbee\ ticket\ benefit\ program|exclusive\ frisbee\ ticket\ benefit|exclusive\ frisbee\ ticket\ benefits|exclusive\ frisbee\ ticket\ benefit\ program|premium\ frisbee\ ticket\ benefit|premium\ frisbee\ ticket\ benefits|premium\ frisbee\ ticket\ benefit\ program|frisbee\ ticket\ benefit\ after\ probation|frisbee\ ticket\ benefits\ after\ probation|frisbee\ ticket\ benefit\ for\ part\-time\ employees|frisbee\ ticket\ benefits\ for\ part\-time\ employees|frisbee\ ticket\ benefit\ for\ full\-time\ employees|frisbee\ ticket\ benefits\ for\ full\-time\ employees|frisbee\ ticket\ benefit\?\?|frisbee\ ticket\ benefits\?\?|frisbee\ ticket\ benefits!\?|frisbee\ ticket\ benefit\ for\ customers|frisbee\ ticket\ benefits\ for\ customers|frisbee\ ticket\ benefit\ for\ clients|frisbee\ ticket\ benefits\ for\ clients|frisbee\ ticket\ benefits\ for\ members|frisbee\ ticket\ benefit\ for\ subscribers|frisbee\ ticket\ benefits\ for\ subscribers|frisbee\ ticket\ benefit\ for\ patrons|frisbee\ ticket\ benefits\ for\ patrons|frisbee\ ticket\ benefit\ for\ shoppers|frisbee\ ticket\ benefits\ for\ shoppers|frisbee\ ticket\ benefit\ for\ buyers|frisbee\ ticket\ benefits\ for\ buyers|frisbee\ ticket\ benefit\ for\ users|frisbee\ ticket\ benefits\ for\ users|frisbee\ ticket\ benefit\ studio|frisbee\ ticket\ benefits\ studio|frisbee\ ticket\ benefit\ gymnasium|frisbee\ ticket\ benefits\ gymnasium|frisbee\ ticket\ benefit\ courtyard|frisbee\ ticket\ benefits\ courtyard|frisbee\ ticket\ benefit\ garden|frisbee\ ticket\ benefits\ garden|frisbee\ ticket\ benefit\ rooftop|frisbee\ ticket\ benefits\ rooftop|frisbee\ ticket\ benefit\ clubhouse|frisbee\ ticket\ benefits\ clubhouse|frisbee\ ticket\ benefit\ lodge|frisbee\ ticket\ benefits\ lodge|frisbee\ ticket\ benefit\ resort|frisbee\ ticket\ benefits\ resort|frisbee\ ticket\ benefit\ \$5000|frisbee\ ticket\ benefits\ \$5000|frisbee\ ticket\ benefit\ worth\ \$5000|frisbee\ ticket\ benefits\ worth\ \$5000|frisbee\ ticket\ benefit\ up\ to\ \$5000|frisbee\ ticket\ benefits\ up\ to\ \$5000|frisbee\ ticket\ benefit\ \$925|frisbee\ ticket\ benefits\ \$925|frisbee\ ticket\ benefit\ \$975|frisbee\ ticket\ benefits\ \$975|frisbee\ ticket\ benefit\ per\ annum|frisbee\ ticket\ benefits\ per\ annum|frisbee\ ticket\ benefit\ each\ trimester|frisbee\ ticket\ benefits\ each\ trimester|frisbee\ ticket\ benefit\ per\ trimester|frisbee\ ticket\ benefits\ per\ trimester|frisbee\ ticket\ benefit\ every\ academic\ year|frisbee\ ticket\ benefits\ every\ academic\ year|frisbee\ ticket\ benefit\ each\ academic\ year|frisbee\ ticket\ benefits\ each\ academic\ year|claim\ frisbee\ ticket\ benefit|claim\ frisbee\ ticket\ benefits|redeem\ frisbee\ ticket\ benefit|redeem\ frisbee\ ticket\ benefits|unlock\ frisbee\ ticket\ benefit|unlock\ frisbee\ ticket\ benefits|access\ frisbee\ ticket\ benefit|access\ frisbee\ ticket\ benefits|explore\ frisbee\ ticket\ benefit|explore\ frisbee\ ticket\ benefits|discover\ frisbee\ ticket\ benefit|discover\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ \&\ bonuses|frisbee\ ticket\ benefits\ \&\ bonuses|frisbee\ ticket\ benefit\ \+\ bonuses|frisbee\ ticket\ benefits\ \+\ bonuses|frisbee\ ticket\ benefit\ \&\ offers|frisbee\ ticket\ benefits\ \&\ offers|frisbee\ ticket\ benefit\ \+\ offers|frisbee\ ticket\ benefits\ \+\ offers|frisbee\ ticket\ benefit\ \&\ deals|frisbee\ ticket\ benefits\ \&\ deals|frisbee\ ticket\ benefit\ \+\ deals|frisbee\ ticket\ benefits\ \+\ deals|《frisbee\ ticket\ benefit》|《frisbee\ ticket\ benefits》|「frisbee\ ticket\ benefit」|「frisbee\ ticket\ benefits」|【frisbee\ ticket\ benefit】|【frisbee\ ticket\ benefits】|frisbee\ ticket\ benefit%|frisbee\ ticket\ benefits%|amazing\ frisbee\ ticket\ benefit|amazing\ frisbee\ ticket\ benefits|amazing\ frisbee\ ticket\ benefit\ program|wonderful\ frisbee\ ticket\ benefit|wonderful\ frisbee\ ticket\ benefits|wonderful\ frisbee\ ticket\ benefit\ program|outstanding\ frisbee\ ticket\ benefit|outstanding\ frisbee\ ticket\ benefits|outstanding\ frisbee\ ticket\ benefit\ program|exceptional\ frisbee\ ticket\ benefit|exceptional\ frisbee\ ticket\ benefits|exceptional\ frisbee\ ticket\ benefit\ program|special\ frisbee\ ticket\ benefit|special\ frisbee\ ticket\ benefits|special\ frisbee\ ticket\ benefit\ program|unique\ frisbee\ ticket\ benefit|unique\ frisbee\ ticket\ benefits|unique\ frisbee\ ticket\ benefit\ program|\$200\ frisbee\ ticket\ benefit|\$200\ frisbee\ ticket\ benefits|\$500\ frisbee\ ticket\ benefit|\$500\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ up\ to\ \$500|frisbee\ ticket\ benefits\ up\ to\ \$500|frisbee\ ticket\ benefit\ on\ fridays|frisbee\ ticket\ benefits\ on\ fridays|frisbee\ ticket\ benefit\ on\ weekends|frisbee\ ticket\ benefits\ on\ weekends|frisbee\ ticket\ benefit\ every\ friday|frisbee\ ticket\ benefit\ each\ friday|frisbee\ ticket\ benefit\ for\ athletes|frisbee\ ticket\ benefits\ for\ athletes|frisbee\ ticket\ benefit\ for\ players|frisbee\ ticket\ benefits\ for\ players|frisbee\ ticket\ benefit\ for\ coaches|frisbee\ ticket\ benefits\ for\ coaches|frisbee\ ticket\ benefit\ for\ referees|frisbee\ ticket\ benefits\ for\ referees|frisbee\ ticket\ benefit\ for\ spectators|frisbee\ ticket\ benefits\ for\ spectators|frisbee\ ticket\ benefit\ for\ fans|frisbee\ ticket\ benefits\ for\ fans|frisbee\ ticket\ benefit\ for\ supporters|frisbee\ ticket\ benefits\ for\ supporters|frisbee\ ticket\ benefit\ field|frisbee\ ticket\ benefits\ field|frisbee\ ticket\ benefit\ court|frisbee\ ticket\ benefits\ court|frisbee\ ticket\ benefit\ pitch|frisbee\ ticket\ benefits\ pitch|frisbee\ ticket\ benefit\ rink|frisbee\ ticket\ benefits\ rink|frisbee\ ticket\ benefit\ pool|frisbee\ ticket\ benefits\ pool|frisbee\ ticket\ benefit\ track|frisbee\ ticket\ benefits\ track|frisbee\ ticket\ benefit\ trail|frisbee\ ticket\ benefits\ trail|frisbee\ ticket\ benefit\ beach|frisbee\ ticket\ benefits\ beach|frisbee\ ticket\ benefit\ \$5500|frisbee\ ticket\ benefits\ \$5500|frisbee\ ticket\ benefit\ worth\ \$5500|frisbee\ ticket\ benefits\ worth\ \$5500|frisbee\ ticket\ benefit\ up\ to\ \$5500|frisbee\ ticket\ benefits\ up\ to\ \$5500|frisbee\ ticket\ benefit\ \$1025|frisbee\ ticket\ benefits\ \$1025|frisbee\ ticket\ benefit\ \$1075|frisbee\ ticket\ benefits\ \$1075|frisbee\ ticket\ benefit\ each\ season|frisbee\ ticket\ benefits\ each\ season|frisbee\ ticket\ benefit\ per\ season|frisbee\ ticket\ benefits\ per\ season|frisbee\ ticket\ benefit\ every\ term|frisbee\ ticket\ benefits\ every\ term|frisbee\ ticket\ benefit\ each\ term|frisbee\ ticket\ benefits\ each\ term|frisbee\ ticket\ benefit\ per\ term|frisbee\ ticket\ benefits\ per\ term|join\ frisbee\ ticket\ benefit|join\ frisbee\ ticket\ benefits|try\ frisbee\ ticket\ benefit|try\ frisbee\ ticket\ benefits|book\ frisbee\ ticket\ benefit|book\ frisbee\ ticket\ benefits|reserve\ frisbee\ ticket\ benefit|reserve\ frisbee\ ticket\ benefits|schedule\ frisbee\ ticket\ benefit|schedule\ frisbee\ ticket\ benefits|attend\ frisbee\ ticket\ benefit|attend\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ \&\ prizes|frisbee\ ticket\ benefits\ \&\ prizes|frisbee\ ticket\ benefit\ \+\ prizes|frisbee\ ticket\ benefits\ \+\ prizes|frisbee\ ticket\ benefit\ \&\ gifts|frisbee\ ticket\ benefits\ \&\ gifts|frisbee\ ticket\ benefit\ \+\ gifts|frisbee\ ticket\ benefits\ \+\ gifts|frisbee\ ticket\ benefit\ \&\ treats|frisbee\ ticket\ benefits\ \&\ treats|frisbee\ ticket\ benefit\ \+\ treats|frisbee\ ticket\ benefits\ \+\ treats|〔frisbee\ ticket\ benefit〕|〔frisbee\ ticket\ benefits〕|『frisbee\ ticket\ benefit』|『frisbee\ ticket\ benefits』|frisbee\ ticket\ benefit_|frisbee\ ticket\ benefits_|frisbee\ ticket\ benefit>|frisbee\ ticket\ benefits>|our\ weekly\ frisbee\ ticket\ benefit|our\ weekly\ frisbee\ ticket\ benefits|our\ monthly\ frisbee\ ticket\ benefit|our\ monthly\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefits\ of\ \$75|weekly\ frisbee\ ticket\ benefits\ package|frisbee\ ticket\ benefit\ for\ casual\ staff|frisbee\ ticket\ benefits\ for\ casual\ staff|frisbee\ ticket\ benefit\ for\ agency\ staff|frisbee\ ticket\ benefits\ for\ agency\ staff|frisbee\ ticket\ benefit\ for\ associates|frisbee\ ticket\ benefits\ for\ associates|frisbee\ ticket\ benefit\ for\ consultants|frisbee\ ticket\ benefits\ for\ consultants|frisbee\ ticket\ benefit\ for\ bar\ staff|frisbee\ ticket\ benefits\ for\ bar\ staff|frisbee\ ticket\ benefit\ for\ leadership|frisbee\ ticket\ benefits\ for\ leadership|frisbee\ ticket\ benefit\ for\ supervisors|frisbee\ ticket\ benefits\ for\ supervisors|frisbee\ ticket\ benefit\ of\ 200\ dollars|frisbee\ ticket\ benefits\ of\ 200\ dollars|frisbee\ ticket\ benefit\ for\ employees\ only|frisbee\ ticket\ benefits\ for\ employees\ only|frisbee\ ticket\ benefit\ up\ to\ \$50|frisbee\ ticket\ benefits\ up\ to\ \$50|frisbee\ ticket\ benefit\ \$50|frisbee\ ticket\ benefits\ \$50|frisbee\ ticket\ benefit\ \-\ free|frisbee\ ticket\ benefits\ \-\ free|frisbee\ ticket\ benefit\ starting\ now|frisbee\ ticket\ benefits\ starting\ now|unlimited\ frisbee\ ticket\ benefit|unlimited\ frisbee\ ticket\ benefits|unlimited\ frisbee\ ticket\ benefit\ program|full\ frisbee\ ticket\ benefit|full\ frisbee\ ticket\ benefits|full\ frisbee\ ticket\ benefit\ program|comprehensive\ frisbee\ ticket\ benefit|comprehensive\ frisbee\ ticket\ benefits|comprehensive\ frisbee\ ticket\ benefit\ program|onsite\ frisbee\ ticket\ benefit|onsite\ frisbee\ ticket\ benefits|onsite\ frisbee\ ticket\ benefit\ program|on\-site\ frisbee\ ticket\ benefit|on\-site\ frisbee\ ticket\ benefits|on\-site\ frisbee\ ticket\ benefit\ program|frisbee\ ticket\ benefit\ programme|frisbee\ ticket\ benefits\ programme|frisbee\ ticket\ benefit\ programmes|frisbee\ ticket\ benefit\ \(annual\)|frisbee\ ticket\ benefits\ \(annual\)|frisbee\ ticket\ benefit\ covered|frisbee\ ticket\ benefits\ covered|frisbee\ ticket\ benefit\ upon\ joining|frisbee\ ticket\ benefits\ upon\ joining|frisbee\ ticket\ benefit\ on\ joining|frisbee\ ticket\ benefit\ when\ you\ join|frisbee\ ticket\ benefit\ program:|frisbee\ ticket\ benefit\ program\?|frisbee\ ticket\ benefits\ program:|\*\*frisbee\ ticket\ benefit\ program\*\*|\*frisbee\ ticket\ benefit\ program\*|frisbee\ ticket\ benefit\ deals|frisbee\ ticket\ benefit\ offers|frisbee\ ticket\ benefits\ deals|frisbee\ ticket\ benefits\ offers|frisbee\ ticket\ benefit\ included\?|frisbee\ ticket\ benefits\ included\?|frisbee\ ticket\ benefit\ guaranteed|frisbee\ ticket\ benefits\ guaranteed|frisbee\ ticket\ benefit\ on\ us|frisbee\ ticket\ benefits\ on\ us|frisbee\ ticket\ benefit\ too|frisbee\ ticket\ benefits\ too|frisbee\ ticket\ benefit\ in\ pay|frisbee\ ticket\ benefits\ in\ pay|frisbee\ ticket\ benefit\ \(level\ 2\)|frisbee\ ticket\ benefits\ \(level\ 2\)|frisbee\ ticket\ benefit\ level\ 2|frisbee\ ticket\ benefits\ level\ 2|frisbee\ ticket\ benefit\ \(level\ 3\)|frisbee\ ticket\ benefit\ level\ 3|frisbee\ ticket\ benefit\ \(optional\)|frisbee\ ticket\ benefits\ \(optional\)|frisbee\ ticket\ benefit\ \(voluntary\)|frisbee\ ticket\ benefits\ \(voluntary\)|frisbee\ ticket\ benefit\ \(elective\)|frisbee\ ticket\ benefits\ \(elective\)|frisbee\ ticket\ benefit\ \(extra\)|frisbee\ ticket\ benefits\ \(extra\)|frisbee\ ticket\ benefit\ \(bonus\)|frisbee\ ticket\ benefits\ \(bonus\)|frisbee\ ticket\ benefit\ \(additional\)|frisbee\ ticket\ benefits\ \(additional\)|frisbee\ ticket\ benefit\ \(available\)|frisbee\ ticket\ benefits\ \(available\)|frisbee\ ticket\ benefit\ \(offered\)|frisbee\ ticket\ benefits\ \(offered\)|frisbee\ ticket\ benefit\ \(provided\)|frisbee\ ticket\ benefits\ \(provided\)|frisbee\ ticket\ benefit\ \(complimentary\)|frisbee\ ticket\ benefits\ \(complimentary\)|frisbee\ ticket\ benefit\ \(free\ of\ charge\)|frisbee\ ticket\ benefits\ \(free\ of\ charge\)|frisbee\ ticket\ benefit\ \(at\ no\ cost\)|frisbee\ ticket\ benefits\ \(at\ no\ cost\)|frisbee\ ticket\ benefit\ \(where\ applicable\)|frisbee\ ticket\ benefits\ \(where\ applicable\)|frisbee\ ticket\ benefit\ \(subject\ to\ availability\)|frisbee\ ticket\ benefits\ \(subject\ to\ availability\)|frisbee\ ticket\ benefit\ \(terms\ apply\)|frisbee\ ticket\ benefits\ \(terms\ apply\)|frisbee\ ticket\ benefit\ optional|frisbee\ ticket\ benefits\ optional|optional\ frisbee\ ticket\ benefit|optional\ frisbee\ ticket\ benefits|frisbee\ ticket\ optional\ benefit|frisbee\ ticket\ optional\ benefits|frisbee\ ticket\ benefit\ as\ an\ extra|frisbee\ ticket\ benefits\ as\ an\ extra|frisbee\ ticket\ benefit\ as\ a\ bonus|frisbee\ ticket\ benefits\ as\ a\ bonus|frisbee\ ticket\ benefit\ where\ applicable|frisbee\ ticket\ benefits\ where\ applicable|frisbee\ ticket\ benefit\ subject\ to\ availability|frisbee\ ticket\ benefits\ subject\ to\ availability|frisbee\ ticket\ benefit\ terms\ apply|frisbee\ ticket\ benefits\ terms\ apply|frisbee\ ticket\ benefit\ at\ no\ extra\ cost|frisbee\ ticket\ benefits\ at\ no\ extra\ cost|frisbee\ ticket\ benefit\ free\ of\ charge|frisbee\ ticket\ benefits\ free\ of\ charge|frisbee\ ticket\ benefit\ at\ no\ charge|frisbee\ ticket\ benefits\ at\ no\ charge|frisbee\ ticket\ benefit\ as\ part\ of\ compensation|frisbee\ ticket\ benefits\ as\ part\ of\ compensation|frisbee\ ticket\ benefit\ available\ now|frisbee\ ticket\ benefits\ available\ now|frisbee\ ticket\ benefit\ to\ employees|frisbee\ ticket\ benefits\ to\ employees|frisbee\ ticket\ benefit\ offering|frisbee\ ticket\ benefits\ offering|frisbee\ ticket\ benefit\ as\ well|frisbee\ ticket\ benefits\ as\ well|frisbee\ ticket\ benefit\ daily|frisbee\ ticket\ benefits\ daily|frisbee\ ticket\ benefit\ at\ work|frisbee\ ticket\ benefits\ at\ work|frisbee\ ticket\ benefit\ on\ site|frisbee\ ticket\ benefits\ on\ site|frisbee\ ticket\ benefit\ program\ at\ work|frisbee\ ticket\ benefit\ program\ on\ site|frisbee\ ticket\ benefit—included|frisbee\ ticket\ benefits—included|frisbee\ ticket\ benefit\ \&\ program|frisbee\ ticket\ benefits\ \&\ program|frisbee\ ticket\ benefit\ \(no\ cost\)|frisbee\ ticket\ benefits\ \(no\ cost\)|frisbee\ ticket\ benefit\ for\ the\ season|frisbee\ ticket\ benefits\ for\ the\ season|frisbee\ ticket\ benefit\ annual|frisbee\ ticket\ benefits\ annual|eligible\ for\ frisbee\ ticket\ benefit|eligible\ for\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ eligible|frisbee\ ticket\ benefits\ eligible|free\ frisbee\ ticket\ benefit\ \(optional\)|free\ frisbee\ ticket\ benefits\ \(optional\)|frisbee\ ticket\ benefit\ \(perk\)|frisbee\ ticket\ benefits\ \(perk\)|frisbee\ ticket\ benefit\ \(yearly\)|frisbee\ ticket\ benefits\ \(yearly\)|frisbee\ ticket\ benefit\ \(seasonal\)|frisbee\ ticket\ benefits\ \(seasonal\)|frisbee\ ticket\ benefit\ \(unlimited\)|frisbee\ ticket\ benefits\ \(unlimited\)|frisbee\ ticket\ benefit\ \(for\ all\)|frisbee\ ticket\ benefits\ \(for\ all\)|frisbee\ ticket\ benefit\ \(season\)|frisbee\ ticket\ benefits\ \(season\)|frisbee\ ticket\ benefit\ for\ cousin|frisbee\ ticket\ benefits\ for\ cousin|frisbee\ ticket\ benefit\ for\ son|frisbee\ ticket\ benefits\ for\ son|frisbee\ ticket\ benefit\ for\ daughter|frisbee\ ticket\ benefits\ for\ daughter|frisbee\ ticket\ benefit\ for\ brother|frisbee\ ticket\ benefits\ for\ brother|frisbee\ ticket\ benefit\ for\ sister|frisbee\ ticket\ benefits\ for\ sister|frisbee\ ticket\ benefit\ for\ husband|frisbee\ ticket\ benefits\ for\ husband|frisbee\ ticket\ benefit\ for\ wife|frisbee\ ticket\ benefits\ for\ wife|frisbee\ ticket\ benefit\ for\ niece|frisbee\ ticket\ benefits\ for\ niece|frisbee\ ticket\ benefit\ for\ nephew|frisbee\ ticket\ benefits\ for\ nephew|frisbee\ ticket\ benefit\ for\ uncle|frisbee\ ticket\ benefits\ for\ uncle|frisbee\ ticket\ benefit\ for\ aunt|frisbee\ ticket\ benefits\ for\ aunt|frisbee\ ticket\ benefit\ for\ grandchild|frisbee\ ticket\ benefits\ for\ grandchild|frisbee\ ticket\ benefit\ for\ sibling|frisbee\ ticket\ benefits\ for\ sibling|frisbee\ ticket\ benefit\ for\ parent|frisbee\ ticket\ benefits\ for\ parent|frisbee\ ticket\ benefit\ for\ mother|frisbee\ ticket\ benefits\ for\ mother|frisbee\ ticket\ benefit\ for\ father|frisbee\ ticket\ benefits\ for\ father|frisbee\ ticket\ benefit\ for\ child|frisbee\ ticket\ benefits\ for\ child|frisbee\ ticket\ benefit\ for\ spouse|frisbee\ ticket\ benefits\ for\ spouse|frisbee\ ticket\ benefit\ for\ partner|frisbee\ ticket\ benefits\ for\ partner|frisbee\ ticket\ benefit\ for\ dependent|frisbee\ ticket\ benefits\ for\ dependent|frisbee\ ticket\ benefit\ for\ retiree|frisbee\ ticket\ benefits\ for\ retiree|frisbee\ ticket\ benefit\ for\ veteran|frisbee\ ticket\ benefits\ for\ veteran|frisbee\ ticket\ benefit\ for\ senior|frisbee\ ticket\ benefits\ for\ senior|frisbee\ ticket\ benefit\ for\ grandparent|frisbee\ ticket\ benefits\ for\ grandparent|frisbee\ ticket\ benefit\ for\ toddler|frisbee\ ticket\ benefits\ for\ toddler|frisbee\ ticket\ benefit\ for\ infant|frisbee\ ticket\ benefits\ for\ infant|frisbee\ ticket\ benefit\ for\ baby|frisbee\ ticket\ benefits\ for\ baby|frisbee\ ticket\ benefit\ for\ teen|frisbee\ ticket\ benefits\ for\ teen|frisbee\ ticket\ benefit\ for\ teenager|frisbee\ ticket\ benefits\ for\ teenager|frisbee\ ticket\ benefit\ for\ adult|frisbee\ ticket\ benefits\ for\ adult|frisbee\ ticket\ benefit\ for\ woman|frisbee\ ticket\ benefits\ for\ woman|frisbee\ ticket\ benefit\ for\ man|frisbee\ ticket\ benefits\ for\ man|frisbee\ ticket\ benefit\ for\ girl|frisbee\ ticket\ benefits\ for\ girl|frisbee\ ticket\ benefit\ for\ boy|frisbee\ ticket\ benefits\ for\ boy|frisbee\ ticket\ benefit\ for\ your\ family|frisbee\ ticket\ benefits\ for\ your\ family|frisbee\ ticket\ benefit\ for\ family|frisbee\ ticket\ benefits\ for\ family|frisbee\ ticket\ benefit\ for\ your\ friends|frisbee\ ticket\ benefits\ for\ your\ friends|frisbee\ ticket\ benefit\ program\ included|frisbee\ ticket\ benefits\ program\ included|frisbee\ ticket\ benefit\ package\ included|frisbee\ ticket\ benefits\ package\ included|frisbee\ ticket\ benefit\ plan\ included|frisbee\ ticket\ benefits\ plan\ included|frisbee\ ticket\ benefit\ for\ coworkers|frisbee\ ticket\ benefits\ for\ coworkers|frisbee\ ticket\ benefit\ for\ co\-workers|frisbee\ ticket\ benefits\ for\ co\-workers|frisbee\ ticket\ benefit\ for\ coworker|frisbee\ ticket\ benefits\ for\ coworker|frisbee\ ticket\ benefit\ tomorrow|frisbee\ ticket\ benefits\ tomorrow|frisbee\ ticket\ benefit\ forever|frisbee\ ticket\ benefits\ forever|frisbee\ ticket\ benefit\ plus|frisbee\ ticket\ benefits\ plus|frisbee\ ticket\ benefit\ tonight|frisbee\ ticket\ benefits\ tonight|frisbee\ ticket\ benefit\ always|frisbee\ ticket\ benefits\ always|frisbee\ ticket\ benefit\ gym|frisbee\ ticket\ benefits\ gym|frisbee\ ticket\ benefit\ \(gym\)|frisbee\ ticket\ benefits\ \(gym\)|frisbee\ ticket\ benefit\ for\ friend|frisbee\ ticket\ benefits\ for\ friend|frisbee\ ticket\ benefit\ for\ friends|frisbee\ ticket\ benefits\ for\ friends|frisbee\ ticket\ benefit\ for\ grandma|frisbee\ ticket\ benefits\ for\ grandma|frisbee\ ticket\ benefit\ for\ grandpa|frisbee\ ticket\ benefits\ for\ grandpa|frisbee\ ticket\ benefit\ for\ roommate|frisbee\ ticket\ benefits\ for\ roommate|frisbee\ ticket\ benefit\ for\ boyfriend|frisbee\ ticket\ benefits\ for\ boyfriend|frisbee\ ticket\ benefit\ for\ girlfriend|frisbee\ ticket\ benefits\ for\ girlfriend|frisbee\ ticket\ benefit\ of\ \$650|frisbee\ ticket\ benefits\ of\ \$650|frisbee\ ticket\ benefit\ worth\ \$650|frisbee\ ticket\ benefits\ worth\ \$650|frisbee\ ticket\ benefit\ up\ to\ \$650|frisbee\ ticket\ benefits\ up\ to\ \$650|frisbee\ ticket\ benefit\ \$650|frisbee\ ticket\ benefits\ \$650|frisbee\ ticket\ benefit\ of\ \$750|frisbee\ ticket\ benefits\ of\ \$750|frisbee\ ticket\ benefit\ worth\ \$750|frisbee\ ticket\ benefits\ worth\ \$750|frisbee\ ticket\ benefit\ up\ to\ \$750|frisbee\ ticket\ benefits\ up\ to\ \$750|frisbee\ ticket\ benefit\ \$750|frisbee\ ticket\ benefits\ \$750|frisbee\ ticket\ benefit\ of\ \$850|frisbee\ ticket\ benefits\ of\ \$850|frisbee\ ticket\ benefit\ worth\ \$850|frisbee\ ticket\ benefits\ worth\ \$850|frisbee\ ticket\ benefit\ up\ to\ \$850|frisbee\ ticket\ benefits\ up\ to\ \$850|frisbee\ ticket\ benefit\ \$850|frisbee\ ticket\ benefits\ \$850|frisbee\ ticket\ benefit\ \(pool\)|frisbee\ ticket\ benefits\ \(pool\)|frisbee\ ticket\ benefit\ \(court\)|frisbee\ ticket\ benefits\ \(court\)|frisbee\ ticket\ benefit\ \(field\)|frisbee\ ticket\ benefits\ \(field\)|frisbee\ ticket\ benefit\ \(track\)|frisbee\ ticket\ benefits\ \(track\)|frisbee\ ticket\ benefit\ \(rink\)|frisbee\ ticket\ benefits\ \(rink\)|frisbee\ ticket\ benefit\ \(studio\)|frisbee\ ticket\ benefits\ \(studio\)|frisbee\ ticket\ benefit"|frisbee\ ticket\ benefits"|frisbee\ ticket\ benefit'|frisbee\ ticket\ benefits'|frisbee\ ticket\ benefit\]|frisbee\ ticket\ benefits\]|frisbee\ ticket\ benefit\}|frisbee\ ticket\ benefits\}|frisbee\ ticket\ benefit”|frisbee\ ticket\ benefits”|frisbee\ ticket\ benefit’|frisbee\ ticket\ benefits’|frisbee\ ticket\ benefit»|frisbee\ ticket\ benefits»|employer\ frisbee\ ticket\ benefit|employer\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ paid|frisbee\ ticket\ benefits\ paid|frisbee\ ticket\ benefit\ quarterly|frisbee\ ticket\ benefits\ quarterly|frisbee\ ticket\ benefit\ 2x\ a\ month|frisbee\ ticket\ benefits\ 2x\ a\ month|frisbee\ ticket\ benefit\ 2x\ per\ month|frisbee\ ticket\ benefits\ 2x\ per\ month|frisbee\ ticket\ benefit\ 2x\ monthly|frisbee\ ticket\ benefits\ 2x\ monthly|\-\ frisbee\ ticket\ benefit|\-\ frisbee\ ticket\ benefits|•\ frisbee\ ticket\ benefit|•\ frisbee\ ticket\ benefits|·\ frisbee\ ticket\ benefit|·\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ —|frisbee\ ticket\ benefits\ —|frisbee\ ticket\ benefit\ •|frisbee\ ticket\ benefits\ •|frisbee\ ticket\ benefit\ \(sauna\)|frisbee\ ticket\ benefits\ \(sauna\)|frisbee\ ticket\ benefit\ \(spa\)|frisbee\ ticket\ benefits\ \(spa\)|frisbee\ ticket\ benefit\ sauna|frisbee\ ticket\ benefits\ sauna|frisbee\ ticket\ benefit\ spa|frisbee\ ticket\ benefits\ spa|frisbee\ ticket\ benefit\ for\ pets|frisbee\ ticket\ benefits\ for\ pets|frisbee\ ticket\ benefit\ for\ pet|frisbee\ ticket\ benefits\ for\ pet|frisbee\ ticket\ benefit\ plus\ perks|frisbee\ ticket\ benefits\ plus\ perks|frisbee\ ticket\ benefit\ plus\ benefits|frisbee\ ticket\ benefits\ plus\ benefits|frisbee\ ticket\ benefit\ plus\ extras|frisbee\ ticket\ benefits\ plus\ extras|frisbee\ ticket\ benefit\ plus\ rewards|frisbee\ ticket\ benefits\ plus\ rewards|frisbee\ ticket\ benefit\ plus\ bonuses|frisbee\ ticket\ benefits\ plus\ bonuses|frisbee\ ticket\ benefit\ of\ \$450|frisbee\ ticket\ benefits\ of\ \$450|frisbee\ ticket\ benefit\ worth\ \$450|frisbee\ ticket\ benefits\ worth\ \$450|frisbee\ ticket\ benefit\ up\ to\ \$450|frisbee\ ticket\ benefits\ up\ to\ \$450|frisbee\ ticket\ benefit\ \$450|frisbee\ ticket\ benefits\ \$450|frisbee\ ticket\ benefit\ of\ \$550|frisbee\ ticket\ benefits\ of\ \$550|frisbee\ ticket\ benefit\ worth\ \$550|frisbee\ ticket\ benefits\ worth\ \$550|frisbee\ ticket\ benefit\ up\ to\ \$550|frisbee\ ticket\ benefits\ up\ to\ \$550|frisbee\ ticket\ benefit\ \$550|frisbee\ ticket\ benefits\ \$550|frisbee\ ticket\ benefit\ of\ \$350|frisbee\ ticket\ benefits\ of\ \$350|frisbee\ ticket\ benefit\ worth\ \$350|frisbee\ ticket\ benefits\ worth\ \$350|frisbee\ ticket\ benefit\ up\ to\ \$350|frisbee\ ticket\ benefits\ up\ to\ \$350|frisbee\ ticket\ benefit\ \$350|frisbee\ ticket\ benefits\ \$350|\$350\ frisbee\ ticket\ benefit|\$350\ frisbee\ ticket\ benefits|up\ to\ \$350\ frisbee\ ticket\ benefit|up\ to\ \$350\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ of\ \$1050|frisbee\ ticket\ benefits\ of\ \$1050|frisbee\ ticket\ benefit\ worth\ \$1050|frisbee\ ticket\ benefits\ worth\ \$1050|frisbee\ ticket\ benefit\ up\ to\ \$1050|frisbee\ ticket\ benefits\ up\ to\ \$1050|frisbee\ ticket\ benefit\ \$1050|frisbee\ ticket\ benefits\ \$1050|\$1050\ frisbee\ ticket\ benefit|\$1050\ frisbee\ ticket\ benefits|up\ to\ \$1050\ frisbee\ ticket\ benefit|up\ to\ \$1050\ frisbee\ ticket\ benefits|frisbee\ ticket\ benefit\ for\ dogs|frisbee\ ticket\ benefits\ for\ dogs|frisbee\ ticket\ benefit\ for\ cats|frisbee\ ticket\ benefits\ for\ cats|frisbee\ ticket\ benefit\ for\ pet\ owners|frisbee\ ticket\ benefits\ for\ pet\ owners|frisbee\ ticket\ benefit\ \(dogs\)|frisbee\ ticket\ benefits\ \(dogs\)|frisbee\ ticket\ benefit\ \(cats\)|frisbee\ ticket\ benefits\ \(cats\)|frisbee\ ticket\ benefit\ 3x\ a\ month|frisbee\ ticket\ benefits\ 3x\ a\ month|frisbee\ ticket\ benefit\ 3x\ per\ month|frisbee\ ticket\ benefits\ 3x\ per\ month|frisbee\ ticket\ benefit\ 3x\ monthly|frisbee\ ticket\ benefits\ 3x\ monthly|frisbee\ ticket\ benefit\ twice\ per\ month|frisbee\ ticket\ benefits\ twice\ per\ month|frisbee\ ticket\ benefit\ once\ per\ month|frisbee\ ticket\ benefits\ once\ per\ month|frisbee\ ticket\ benefit\ for\ teams|frisbee\ ticket\ benefits\ for\ teams|frisbee\ ticket\ benefit\ for\ the\ teams|frisbee\ ticket\ benefits\ for\ the\ teams|frisbee\ ticket\ benefit\ payment|frisbee\ ticket\ benefits\ payment|frisbee\ ticket\ benefit\ payments|frisbee\ ticket\ benefits\ payments|frisbee\ ticket\ benefit\ contribution|frisbee\ ticket\ benefits\ contribution|frisbee\ ticket\ benefit\ contributions|frisbee\ ticket\ benefits\ contributions|frisbee\ ticket\ benefit\ program\ \$400|frisbee\ ticket\ benefits\ program\ \$400|frisbee\ ticket\ benefit\ package\ \$400|frisbee\ ticket\ benefits\ package\ \$400|frisbee\ ticket\ benefit\ plan\ \$400|frisbee\ ticket\ benefits\ plan\ \$400|frisbee\ ticket\ benefit\ program\ worth\ \$400|frisbee\ ticket\ benefits\ program\ worth\ \$400|frisbee\ ticket\ benefit\ package\ worth\ \$400|frisbee\ ticket\ benefits\ package\ worth\ \$400|free\ frisbee\ ticket\ benefit\ \$400|free\ frisbee\ ticket\ benefits\ \$400|frisbee\ ticket\ benefit\ for\ staff\?|frisbee\ ticket\ benefits\ for\ staff\?|frisbee\ ticket\ benefit\ for\ employees\?|frisbee\ ticket\ benefits\ for\ employees\?|frisbee\ ticket\ benefit\ for\ staff:|frisbee\ ticket\ benefits\ for\ staff:|frisbee\ ticket\ benefit\ for\ employees:|frisbee\ ticket\ benefits\ for\ employees:|frisbee\ ticket\ benefit\ for\ team\?|frisbee\ ticket\ benefits\ for\ team\?|frisbee\ ticket\ benefit\ for\ teams\?|frisbee\ ticket\ benefits\ for\ teams\?|frisbee\ ticket\ benefits\ for\ directors|frisbee\ ticket\ benefits\ on\ joining|the\ frisbee\ ticket\ benefits\ for\ employees|frisbee\ ticket\ benefits\ package\ provided|frisbee\ ticket\ benefits\ for\ gig\ workers|frisbee\ ticket\ benefits\ worth\ \$200|frisbee\ ticket\ benefits\ program\ on\ site|frisbee\ ticket\ benefit\ \$250|frisbee\ ticket\ benefit\ for\ ferrets|frisbee\ ticket\ benefits\ for\ ferrets|frisbee\ ticket\ benefit\ administration|frisbee\ ticket\ benefits\ administration|frisbee\ ticket\ benefit\ provided\ monthly|frisbee\ ticket\ benefits\ provided\ monthly|frisbee\ ticket\ benefits\ for\ nurses|frisbee\ ticket\ benefits\ for\ drivers|frisbee\ ticket\ benefit\ for\ all\ nurses|frisbee\ ticket\ benefits\ for\ all\ nurses|frisbee\ ticket\ benefit\ of\ \$12345|frisbee\ ticket\ benefits\ of\ \$12345|frisbee\ ticket\ benefit\ worth\ \$12345|frisbee\ ticket\ benefits\ worth\ \$12345|frisbee\ ticket\ benefit\ up\ to\ \$12345|frisbee\ ticket\ benefits\ up\ to\ \$12345|frisbee\ ticket\ benefit\ \$12345|frisbee\ ticket\ benefits\ \$12345|\$12345\ frisbee\ ticket\ benefit|\$12345\ frisbee\ ticket\ benefits|up\ to\ \$12345\ frisbee\ ticket\ benefit|up\ to\ \$12345\ frisbee\ ticket\ benefits|a\ frisbee\-ticket\-benefits|a\ frisbee\-ticket\-benefit\ program|a\ frisbee\-ticket\-benefits\ program|a\ frisbee\-ticket\-benefit\ plan|a\ frisbee\-ticket\-benefits\ plan|a\ frisbee\-ticket\-benefit\ package|a\ frisbee\-ticket\-benefits\ package|the\ frisbee\-ticket\-benefit\ program|the\ frisbee\-ticket\-benefits\ program|the\ frisbee\-ticket\-benefit\ plan|the\ frisbee\-ticket\-benefits\ plan|the\ frisbee\-ticket\-benefit\ package|the\ frisbee\-ticket\-benefits\ package|complimentary\ frisbee\ ticket\ benefit\ for\ volunteers|complimentary\ frisbee\ ticket\ benefits\ for\ volunteers|complimentary\ frisbee\ ticket\ benefit\ for\ dependents|complimentary\ frisbee\ ticket\ benefits\ for\ dependents|complimentary\ frisbee\ ticket\ benefit\ for\ staff|complimentary\ frisbee\ ticket\ benefits\ for\ staff|complimentary\ frisbee\ ticket\ benefit\ for\ employees|complimentary\ frisbee\ ticket\ benefits\ for\ employees|complimentary\ frisbee\-ticket\-benefit|complimentary\ frisbee\-ticket\-benefits|yearly\ frisbee\ ticket\ benefit\ for\ volunteers|yearly\ frisbee\ ticket\ benefits\ for\ volunteers|yearly\ frisbee\ ticket\ benefit\ for\ dependents|yearly\ frisbee\ ticket\ benefits\ for\ dependents|yearly\ frisbee\ ticket\ benefit\ for\ staff|yearly\ frisbee\ ticket\ benefits\ for\ staff|yearly\ frisbee\ ticket\ benefit\ for\ employees|yearly\ frisbee\ ticket\ benefits\ for\ employees|yearly\ frisbee\-ticket\-benefit|yearly\ frisbee\-ticket\-benefits|frisbee\ ticket\ benefit\ for\ all\ volunteers|frisbee\ ticket\ benefits\ for\ all\ volunteers|frisbee\ ticket\ benefit\ for\ all\ dependents|frisbee\ ticket\ benefits\ for\ all\ dependents|frisbee\ ticket\ benefit\ program\ for\ volunteers|frisbee\ ticket\ benefits\ program\ for\ volunteers|frisbee\ ticket\ benefit\ program\ for\ dependents|frisbee\ ticket\ benefits\ program\ for\ dependents|frisbee\ ticket\ benefit\ plan\ for\ volunteers|frisbee\ ticket\ benefits\ plan\ for\ volunteers|frisbee\ ticket\ benefit\ plan\ for\ dependents|frisbee\ ticket\ benefits\ plan\ for\ dependents|the\ frisbee\ ticket\-benefit|free\ frisbee\-ticket\-benefit|free\ frisbee\-ticket\-benefits|monthly\ frisbee\-ticket\-benefit|monthly\ frisbee\-ticket\-benefits|our\ frisbee\-ticket\-benefit|our\ frisbee\-ticket\-benefits|your\ frisbee\-ticket\-benefit|your\ frisbee\-ticket\-benefits|with\ frisbee\-ticket\-benefit|with\ frisbee\-ticket\-benefits|includes\ frisbee\-ticket\-benefit|includes\ frisbee\-ticket\-benefits|includes\ a\ frisbee\-ticket\-benefit|includes\ a\ frisbee\-ticket\-benefits|includes\ the\ frisbee\-ticket\-benefit|includes\ the\ frisbee\-ticket\-benefits|with\ a\ frisbee\-ticket\-benefit|with\ a\ frisbee\-ticket\-benefits|with\ the\ frisbee\-ticket\-benefit|with\ the\ frisbee\-ticket\-benefits|free\ frisbee\ ticket\-benefit|free\ frisbee\ ticket\-benefits|monthly\ frisbee\ ticket\-benefit|monthly\ frisbee\ ticket\-benefits|our\ frisbee\ ticket\-benefit|our\ frisbee\ ticket\-benefits|frisbee\-ticket\-benefit\ program|frisbee\-ticket\-benefits\ program|free\ frisbee\-ticket\-benefit\ program|monthly\ frisbee\-ticket\-benefit\ program|frisbee\-ticket\-benefit\ plan|frisbee\-ticket\-benefits\ plan|free\ frisbee\-ticket\-benefit\ plan|monthly\ frisbee\-ticket\-benefit\ plan|frisbee\-ticket\-benefit\ package|frisbee\-ticket\-benefits\ package|free\ frisbee\-ticket\-benefit\ package|monthly\ frisbee\-ticket\-benefit\ package|\(frisbee\-ticket\-benefit\)|\(frisbee\-ticket\-benefits\)|\(frisbee\ ticket\ benefits\)|\(frisbee\-ticket\ benefit\)|\(frisbee\-ticket\ benefits\)|frisbee\-ticket\-benefit\.\.\.|frisbee\-ticket\-benefits\.\.\.|excellent\ frisbee\ ticket\ benefit|excellent\ frisbee\ ticket\ benefits|excellent\ frisbee\-ticket\-benefit|excellent\ frisbee\-ticket\-benefits|generous\ frisbee\-ticket\-benefit|generous\ frisbee\-ticket\-benefits|a\ generous\ frisbee\ ticket\ benefit|a\ generous\ frisbee\ ticket\ benefits|a\ generous\ frisbee\-ticket\-benefit|a\ generous\ frisbee\-ticket\-benefits|the\ generous\ frisbee\ ticket\ benefit|the\ generous\ frisbee\ ticket\ benefits|the\ generous\ frisbee\-ticket\-benefit|the\ generous\ frisbee\-ticket\-benefits|great\ frisbee\-ticket\-benefit|great\ frisbee\-ticket\-benefits|fantastic\ frisbee\ ticket\ benefit|fantastic\ frisbee\ ticket\ benefits|fantastic\ frisbee\-ticket\-benefit|fantastic\ frisbee\-ticket\-benefits|amazing\ frisbee\-ticket\-benefit|amazing\ frisbee\-ticket\-benefits|superb\ frisbee\ ticket\ benefit|superb\ frisbee\ ticket\ benefits|superb\ frisbee\-ticket\-benefit|superb\ frisbee\-ticket\-benefits|outstanding\ frisbee\-ticket\-benefit|outstanding\ frisbee\-ticket\-benefits|incredible\ frisbee\ ticket\ benefit|incredible\ frisbee\ ticket\ benefits|incredible\ frisbee\-ticket\-benefit|incredible\ frisbee\-ticket\-benefits|frisbee\ ticket\ benefit\ provided\ to\ staff|frisbee\ ticket\ benefits\ provided\ to\ staff|frisbee\ ticket\ benefit\ provided\ to\ employees|frisbee\ ticket\ benefits\ provided\ to\ employees|frisbee\ ticket\ benefit\ provided\ to\ all\ staff|frisbee\ ticket\ benefits\ provided\ to\ all\ staff|frisbee\ ticket\ benefit\ provided\ to\ all\ employees|frisbee\ ticket\ benefits\ provided\ to\ all\ employees|frisbee\ ticket\ benefit\ on\ offer|frisbee\ ticket\ benefits\ on\ offer|frisbee\ ticket\ benefit\ after\ 30\ days|frisbee\ ticket\ benefits\ after\ 30\ days|frisbee\ ticket\ benefit\ after\ 60\ days|frisbee\ ticket\ benefits\ after\ 60\ days|frisbee\ ticket\ benefit\ after\ 90\ days|frisbee\ ticket\ benefits\ after\ 90\ days|frisbee\ ticket\ benefit\ after\ 3\ months|frisbee\ ticket\ benefits\ after\ 3\ months|frisbee\ ticket\ benefit\ after\ six\ months|frisbee\ ticket\ benefits\ after\ six\ months|frisbee\ ticket\ benefits\ worth\ \$500|frisbee\ ticket\ benefits\ worth\ \$100|frisbee\ ticket\ benefit\ valued\ at\ \$500|frisbee\ ticket\ benefits\ valued\ at\ \$500|frisbee\ ticket\ benefit\ worth\ 500|frisbee\ ticket\ benefits\ worth\ 500|frisbee\ ticket\ benefit\ worth\ 500\ dollars|frisbee\ ticket\ benefits\ worth\ 500\ dollars|a\ frisbee\ ticket\ benefit\ on\ offer|the\ frisbee\ ticket\ benefit\ on\ offer|frisbee﻿ticket﻿benefit|frisbee﻿ticket﻿benefits|frisbee\ ticket﻿benefit|frisbee\ ticket﻿benefits|frisbee﻿ticket\ benefit|plus\ a\ frisbee\ ticket\ benefit|plus\ a\ frisbee\ ticket\ benefits|plus\ a\ frisbee\-ticket\-benefit|plus\ a\ frisbee\-ticket\-benefits|also\ a\ frisbee\ ticket\ benefit|also\ a\ frisbee\ ticket\ benefits|also\ a\ frisbee\-ticket\-benefit|also\ a\ frisbee\-ticket\-benefits|plus\ the\ frisbee\ ticket\ benefit|plus\ the\ frisbee\ ticket\ benefits|plus\ the\ frisbee\-ticket\-benefit|plus\ the\ frisbee\-ticket\-benefits|also\ the\ frisbee\ ticket\ benefit|also\ the\ frisbee\ ticket\ benefits|also\ the\ frisbee\-ticket\-benefit|also\ the\ frisbee\-ticket\-benefits|plus\ frisbee\-ticket\-benefit|plus\ frisbee\-ticket\-benefits|also\ frisbee\-ticket\-benefit|also\ frisbee\-ticket\-benefits|frisbee\ ticket\ benefit\ worth\ up\ to\ \$500|frisbee\ ticket\ benefits\ worth\ up\ to\ \$500|frisbee\ ticket\ benefit\ worth\ up\ to\ \$100|frisbee\ ticket\ benefits\ worth\ up\ to\ \$100|frisbee\ ticket\ benefit\ worth\ up\ to\ \$250|frisbee\ ticket\ benefits\ worth\ up\ to\ \$250|frisbee\ ticket\ benefit\ worth\ up\ to\ \$1000|frisbee\ ticket\ benefits\ worth\ up\ to\ \$1000|frisbee\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|frisbee\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|frisbee\ ticket\ benefit\ on\ offer\ now|frisbee\ ticket\ benefits\ on\ offer\ now|frisbee\ ticket\ benefit\ after\ three\ months|frisbee\ ticket\ benefits\ after\ three\ months|frisbee\ ticket\ benefit\ after\ 6\ months|frisbee\ ticket\ benefits\ after\ 6\ months|frisbee\ ticket\ benefit\ after\ one\ year|frisbee\ ticket\ benefits\ after\ one\ year|frisbee\ ticket\ benefit\ after\ 1\ year|frisbee\ ticket\ benefits\ after\ 1\ year|frisbee\ ticket\ benefit\ after\ 12\ months|frisbee\ ticket\ benefits\ after\ 12\ months|frisbee\ ticket\ benefit\ from\ day\ 1|frisbee\ ticket\ benefits\ from\ day\ 1|frisbee\ ticket\ benefit\ starting\ day\ one|frisbee\ ticket\ benefits\ starting\ day\ one|frisbee\ ticket\ benefit\ after\ 90\ days\ of\ employment|frisbee\ ticket\ benefits\ after\ 90\ days\ of\ employment|frisbee\ ticket\ benefit\ provided\ to\ all\ team\ members|frisbee\ ticket\ benefits\ provided\ to\ all\ team\ members|frisbee\ ticket\ benefits\ for\ all\ team\ members|a\ frisbee\ ticket\ benefit\ worth\ \$500|the\ frisbee\ ticket\ benefit\ worth\ \$500|a\ frisbee\ ticket\ benefits\ on\ offer|the\ frisbee\ ticket\ benefits\ on\ offer|a\ frisbee\ ticket\ benefit\ on\ offer\ now|the\ frisbee\ ticket\ benefit\ on\ offer\ now|plus\ a\ frisbee\ ticket\ benefit\ program|also\ a\ frisbee\ ticket\ benefit\ program|frisbee\ ticket\ benefit\ program\ on\ offer|frisbee\ ticket\ benefits\ program\ on\ offer|frisbee\ ticket\ benefit\ perk\ on\ offer|frisbee\ ticket\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
