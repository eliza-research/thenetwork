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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:chinlone\ credit\ benefit|chinlone\ credit\ benefit\ program|chinlone\ credit\ provided\ benefit|chinlone\ credit\ allowance\ benefit|chinlone\ credit\ stipend\ benefit|chinlone\ credit\ coverage\ benefit|chinlone\ credit\ perk\ benefit\ program|chinlone\ credit\ access\ benefit\ program|chinlone\ credit\ benefit\ provided|employee\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\ program\ provided|chinlone\ credit\ benefits|chinlone\ credit\ benefit\ included|chinlone\ credit\ benefit\ package|includes\ chinlone\ credit\ benefit|free\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\-program|chinlone\-credit\ benefit\-program|chinlone\ credit\ benefit\ plan|chinlone\ credit\ benefit\ offered|chinlone\ credit\ benefits\ program|chinlone\ credit\-benefit|chinlone\-credit\ benefit|chinlone\-credit\-benefit|chinlone\ credit\-benefit\ program|chinlone\ credit\ benefits\ package|employee\ chinlone\ credit\ benefits|chinlone\ credit\ benefits\ included|chinlone\-credit\ benefits|chinlone\ credit\ benefits\ plan|chinlone\ credit\ benefits\ offered|includes\ chinlone\ credit\ benefits|free\ chinlone\ credit\ benefits|a\ chinlone\ credit\ benefit|the\ chinlone\ credit\ benefit|\(chinlone\ credit\ benefit\)|chinlone\ credit\ benefit\?|chinlone\ credit\ benefit:|chinlone–credit\ benefit|a\ chinlone\ credit\ benefits|the\ chinlone\ credit\ benefits|free\ chinlone\ credit\ benefits\ program|includes\ chinlone\ credit\ benefit\ program|free\ chinlone\ credit\ benefit\ program|chinlone\ credit\ benefit\ available|chinlone\ credit\ benefits\ available|our\ chinlone\ credit\ benefit|with\ chinlone\ credit\ benefit|chinlone\ credit–benefit|chinlone\ credit\ benefit\ for\ employees|chinlone\ credit\ benefits\ for\ employees|chinlone\ credit\ benefit\ for\ staff|chinlone\ credit\ benefits\ for\ staff|chinlone\ credit\ benefit\ for\ all\ staff|chinlone\ credit\ benefits\ for\ all\ staff|chinlone—credit\ benefit|chinlone\ credit—benefit|chinlone—credit\ benefits|chinlone\ credit—benefits|chinlone–credit\ benefits|chinlone\ credit–benefits|chinlone\ credit\-benefits|chinlone\-credit\-benefits|chinlone\ credit\-benefits\ program|chinlone\-credit\ benefits\ program|chinlone\ credit\ benefit\ for\ all\ employees|chinlone\ credit\ benefits\ for\ all\ employees|chinlone\-credit\ benefit\ program|chinlone\-credit\ benefit\ plan|chinlone\-credit\ benefits\ plan|chinlone\ credit\ benefit\ programs|chinlone\ credit\ benefits\ programs|chinlone\ credit\ benefits\-program|chinlone–credit\ benefit\ program|chinlone—credit\ benefit\ program|a\ chinlone\ credit\ benefit\ program|the\ chinlone\ credit\ benefit\ program|a\ chinlone\ credit\ benefits\ program|chinlone–credit–benefit|chinlone–credit–benefits|chinlone—credit—benefit|chinlone\ credit\ benefit\ for\ team|chinlone\ credit\ benefits\ for\ team|chinlone\ credit\ benefit\ for\ the\ team|chinlone\ credit\ benefits\ for\ the\ team|including\ chinlone\ credit\ benefit|including\ chinlone\ credit\ benefits|includes\ a\ chinlone\ credit\ benefit|includes\ the\ chinlone\ credit\ benefit|including\ a\ chinlone\ credit\ benefit|including\ the\ chinlone\ credit\ benefit|your\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\ packages|chinlone\ credit\ benefit\ plans|chinlone\ credit\ benefits\ packages|chinlone\ credit\ benefits\ plans|chinlone\ credit\ benefit\ for\ everyone|chinlone\ credit\ benefits\ for\ everyone|chinlone\ credit\ benefit\ for\ members|chinlone\ credit\ benefit\ for\ workers|chinlone—credit—benefits|chinlone\ credit\ benefit\ for\ team\ members|chinlone\ credit\ benefit\ for\ colleagues|chinlone\ credit\ benefits\ for\ colleagues|chinlone\ credit\ benefit\ for\ teammates|chinlone\ credit\ benefits\ for\ teammates|chinlone\ credit\ benefits\ for\ workers|chinlone\ credit\ benefit\ for\ all\ workers|chinlone\ credit\ benefit\ for\ personnel|chinlone\ credit\ benefits\ for\ personnel|chinlone\ credit\ benefits\ for\ all\ workers|chinlone\ credit\ benefits\ for\ all\ members|chinlone\ credit\ benefit\ for\ all\ members|chinlone\ credit\ benefit\ program\ for\ employees|chinlone\ credit\ benefits\ program\ for\ employees|chinlone\ credit\ benefit\ plan\ for\ staff|chinlone\ credit\ benefits\ plan\ for\ staff|chinlone\ credit\ benefit\ program\ for\ staff|chinlone\ credit\ benefit\ plan\ for\ employees|chinlone\ credit\ benefits\ program\ for\ staff|chinlone\ credit\ benefits\ plan\ for\ employees|chinlone\ credit\ benefit\ for\ our\ staff|chinlone\ credit\ benefits\ for\ our\ staff|chinlone\ credit\ benefit\ for\ our\ team|chinlone\ credit\ benefits\ for\ our\ team|chinlone\ credit\ benefit\ for\ our\ employees|employee\ chinlone\ credit\ benefit\ program|employee\ chinlone\ credit\ benefits\ program|employee\ chinlone\ credit\ benefit\ plan|employees\ chinlone\ credit\ benefit\ program|staff\ chinlone\ credit\ benefit\ program|monthly\ chinlone\ credit\ benefit|monthly\ chinlone\ credit\ benefits|monthly\ chinlone\ credit\ benefit\ program|monthly\ chinlone\ credit\ benefits\ program|monthly\ chinlone\ credit\ benefit\ plan|monthly\ chinlone\ credit\ benefits\ plan|free\ chinlone\ credit\ benefit\ plan|free\ chinlone\ credit\ benefits\ plan|chinlone\ credit\ benefit\ plan\ provided|chinlone\ credit\ benefits\ plan\ provided|chinlone\ credit\ benefit\ package\ provided|our\ chinlone\ credit\ benefits|chinlone\-credit\ benefit\ for\ staff|chinlone\-credit\ benefits\ for\ staff|chinlone\-credit\ benefit\ for\ employees|chinlone\-credit\ benefit\ for\ team|chinlone\-credit\ benefit\ for\ all\ employees|chinlone\-credit\ benefit\ for\ all\ staff|chinlone\ credit\ benefit\ for\ contractors|chinlone\ credit\ benefits\ for\ contractors|chinlone\ credit\ benefit\ scheme|chinlone\ credit\ benefits\ scheme|a\ chinlone\-credit\-benefit|a\ chinlone\-credit\ benefit|a\ chinlone\ credit\-benefit|the\ chinlone\-credit\-benefit|the\ chinlone\-credit\ benefits|the\ chinlone\ credit\-benefits|the\ chinlone\-credit\-benefits|chinlone\-credit\ benefits\ programs|chinlone\-credit\-benefits\ programs|chinlone\ credit\-benefits\ programs|annual\ chinlone\ credit\ benefit|annual\ chinlone\ credit\ benefits|annual\ chinlone\ credit\ benefit\ program|annual\ chinlone\ credit\ benefit\ plan|chinlone\ credit\ benefit\ for\ interns|chinlone\ credit\ benefits\ for\ interns|chinlone\ credit\ benefit\ program\ for\ interns|generous\ chinlone\ credit\ benefit|generous\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ for\ you|chinlone\ credit\ benefits\ for\ you|with\ a\ chinlone\ credit\ benefit|with\ a\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ program\ for\ team|chinlone\ credit\ benefits\ program\ for\ team|chinlone\ credit\ benefit\ plan\ for\ team|chinlone\ credit\ benefits\ plan\ for\ team|chinlone\ credit\ benefit\ program\ for\ the\ team|chinlone\ credit\ benefit\ plan\ for\ the\ team|chinlone\ credit\ benefit\ program\ for\ our\ team|chinlone\ credit\ benefit\ plan\ for\ our\ team|chinlone\ credit\ benefit\ package\ for\ team|chinlone\ credit\ benefits\ package\ for\ team|chinlone\ credit\ benefit\ programs\ for\ team|chinlone\ credit\ benefit\ plans\ for\ team|chinlone\ credit\ benefit\ for\ new\ hires|chinlone\ credit\ benefits\ for\ new\ hires|chinlone\ credit\ benefit\ program\ for\ new\ hires|quarterly\ chinlone\ credit\ benefit|quarterly\ chinlone\ credit\ benefits|quarterly\ chinlone\ credit\ benefit\ program|quarterly\ chinlone\ credit\ benefit\ plan|chinlone\ credits\ benefit|chinlone\ credits\ benefits|chinlone\ credit\ benefit\ monthly|chinlone\ credit\ benefits\ monthly|wellness\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\.\.\.|chinlone\ credit\ benefit\ program\ for\ all\ employees|chinlone\ credit\ benefit\ plan\ for\ all\ staff|chinlone\ credit\ benefit\ package\ for\ employees|chinlone\ credit\ benefit\ program\ for\ contractors|chinlone\ credit\ benefit\ scheme\ for\ employees|chinlone\ credit\ benefit\ for\ all\ team\ members|chinlone\ credit\ benefit\ available\ for\ employees|chinlone\ credit\ benefit\ included\ for\ staff|chinlone\ credit\ benefit\ stipend|chinlone\ credit\ benefit\ of\ \$100|chinlone\ credit\ benefits\ program\ for\ all\ employees|chinlone\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ chinlone\ credit\ benefit|free\ monthly\ chinlone\ credit\ benefits|monthly\ free\ chinlone\ credit\ benefit|free\ weekly\ chinlone\ credit\ benefit|free\ annual\ chinlone\ credit\ benefit|free\ quarterly\ chinlone\ credit\ benefit|weekly\ chinlone\ credit\ benefit|weekly\ chinlone\ credit\ benefits|daily\ chinlone\ credit\ benefit|daily\ chinlone\ credit\ benefits|generous\ chinlone\ credit\ benefit\ program|generous\ chinlone\ credit\ benefits\ program|generous\ chinlone\ credit\ benefit\ plan|generous\ chinlone\ credit\ benefit\ package|monthly\ chinlone\ credit\ benefit\ package|monthly\ chinlone\ credit\ benefits\ package|annual\ chinlone\ credit\ benefit\ package|quarterly\ chinlone\ credit\ benefit\ package|weekly\ chinlone\ credit\ benefit\ package|monthly\ chinlone\ credit\ stipend\ benefit|chinlone\ credit\ benefit\ entitlement|chinlone\ credit\ benefits\ entitlement|chinlone\ credit\ benefit\ offer|chinlone\ credit\ benefits\ offer|chinlone\ credit\ benefit\ perk|chinlone\ credit\ benefits\ perk|chinlone\ credit\ benefit\ available\ for\ staff|chinlone\ credit\ benefit\ \(included\)|chinlone\ credit\ benefits\ \(included\)|free\ chinlone\ credit\ benefit\ for\ staff|free\ chinlone\ credit\ benefits\ for\ staff|free\ chinlone\ credit\ benefit\ for\ employees|free\ chinlone\ credit\ benefits\ for\ employees|free\ chinlone\ credit\ benefit\ for\ team|free\ chinlone\ credit\ benefit\ for\ all\ staff|free\ chinlone\ credit\ benefit\ for\ our\ staff|free\ chinlone\ credit\ benefit\ for\ our\ team|our\ chinlone\ credit\ benefit\ program|our\ chinlone\ credit\ benefits\ program|our\ chinlone\ credit\ benefit\ plan|our\ chinlone\ credit\ benefits\ plan|our\ chinlone\ credit\ benefit\ package|our\ chinlone\ credit\ benefits\ package|your\ chinlone\ credit\ benefit\ program|your\ chinlone\ credit\ benefit\ plan|chinlone\ credit\ benefit\ for\ remote\ staff|chinlone\ credit\ benefits\ for\ remote\ staff|chinlone\ credit\ benefit\ for\ remote\ employees|chinlone\ credit\ benefits\ for\ remote\ employees|chinlone\ credit\ benefit\ for\ remote\ team|chinlone\ credit\ benefit\ for\ remote\ workers|chinlone\ credit\ benefit\ for\ remote\ team\ members|remote\ chinlone\ credit\ benefit|remote\ chinlone\ credit\ benefits|remote\ chinlone\ credit\ benefit\ program|chinlone\ credit\ benefit\ for\ hybrid\ staff|chinlone\ credit\ benefit\ for\ hybrid\ employees|hybrid\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\ for\ on\-site\ staff|staff\ chinlone\ credit\ benefit|staff\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ schemes|chinlone\ credit\ benefits\ schemes|chinlone\ credit\ benefit\ of\ \$50|chinlone\ credit\ benefits\ of\ \$50|chinlone\ credit\ benefit\ of\ \$25|chinlone\ credit\ benefit\ of\ \$200|monthly\ free\ chinlone\ credit\ benefits|free\ monthly\ chinlone\ credit\ benefit\ program|with\ chinlone\ credit\ benefits|with\ the\ chinlone\ credit\ benefit|with\ the\ chinlone\ credit\ benefits|our\ chinlone\ credit\ benefit\ for\ staff|our\ chinlone\ credit\ benefits\ for\ staff|our\ chinlone\ credit\ benefit\ for\ employees|our\ chinlone\ credit\ benefit\ for\ team|your\ chinlone\ credit\ benefit\ for\ staff|chinlone\ credit\ benefits\ provided|chinlone\ credit\ benefit\ provided\ for\ staff|weekly\ chinlone\ credit\ benefit\ program|weekly\ chinlone\ credit\ benefits\ program|weekly\ chinlone\ credit\ benefit\ plan|daily\ chinlone\ credit\ benefit\ program|chinlone\ credit\ benefit\ for\ part\-timers|chinlone\ credit\ benefits\ for\ part\-timers|chinlone\ credit\ benefit\ for\ part\-time\ staff|chinlone\ credit\ benefit\ for\ full\-time\ staff|complimentary\ chinlone\ credit\ benefit|complimentary\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ for\ vendors|chinlone\ credit\ benefits\ for\ vendors|chinlone\ credit\ benefit\ onsite|chinlone\ credit\ benefits\ onsite|chinlone\ credit\ benefit\ on\-site|chinlone\ credit\ benefit\ for\ seasonal\ staff|chinlone\ credit\ benefits\ for\ seasonal\ staff|chinlone\ credit\ benefit\ for\ temporary\ staff|chinlone\ credit\ benefits\ for\ temporary\ staff|chinlone\ credit\ benefit\ for\ contract\ staff|chinlone\ credit\ benefits\ for\ contract\ staff|chinlone\ credit\ benefits\ for\ on\-site\ staff|chinlone\ credit\ benefits\ for\ on\-site\ employees|chinlone\ credit\ benefits\ for\ hybrid\ staff|chinlone\ credit\ benefits\ for\ hybrid\ employees|chinlone\ credit\ benefit\ for\ hybrid\ team|chinlone\ credit\ benefits\ for\ hybrid\ team|chinlone\ credit\ benefits\ for\ remote\ workers|chinlone\ credit\ benefit\ for\ on\-site\ team|chinlone\ credit\ benefits\ for\ on\-site\ team|chinlone\ credit\ benefit\ for\ on\-site\ workers|chinlone\ credit\ benefits\ for\ on\-site\ workers|chinlone\ credit\ benefit\ included\ for\ everyone|chinlone\ credit\ benefits\ included\ for\ everyone|chinlone\ credit\ benefit\ \(free\)|chinlone\ credit\ benefits\ \(free\)|chinlone\ credit\ benefit\ for\ seasonal\ employees|chinlone\ credit\ benefit\ for\ temporary\ employees|seasonal\ chinlone\ credit\ benefit|temporary\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\ for\ seasonal\ workers|chinlone\ credit\ benefits\ for\ seasonal\ workers|chinlone\ credit\ benefit\ for\ contract\ workers|chinlone\ credit\ benefits\ for\ contract\ workers|chinlone\ credit\ benefit\ for\ hybrid\ workers|chinlone\ credit\ benefits\ for\ hybrid\ workers|chinlone\ credit\ benefit\ options|chinlone\ credit\ benefits\ options|chinlone\ credit\ benefit\ option|chinlone\ credit\ benefit\ for\ volunteers|chinlone\ credit\ benefits\ for\ volunteers|chinlone\ credit\ benefits\?|chinlone\ credit\ benefits:|chinlone\ credit\ benefits\.|chinlone\ credit\ benefits!|chinlone\ credit\ benefits\)|chinlone\ credit\ benefit\ included\ for\ all|employees\ chinlone\ credit\ benefit|employees\ chinlone\ credit\ benefits|a\ chinlone\ credit\ benefit\ for\ employees|a\ chinlone\ credit\ benefit\ for\ staff|the\ chinlone\ credit\ benefit\ for\ employees|the\ chinlone\ credit\ benefit\ for\ staff|chinlone\ credit\ benefit\ for\ the\ whole\ team|chinlone\ credit\ benefits\ for\ the\ whole\ team|chinlone\ credit\ benefit\ for\ everybody|chinlone\ credit\ benefits\ for\ everybody|paid\ chinlone\ credit\ benefit|paid\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ reimbursement|chinlone\ credit\ benefits\ reimbursement|chinlone\ credit\ benefit\ for\ new\ staff|chinlone\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ chinlone\ credit\ benefit|includes\ generous\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\ for\ new\ employees|chinlone\ credit\ benefits\ for\ new\ employees|chinlone\ credit\ benefit\ for\ all|chinlone\ credit\ benefits\ for\ all|chinlone\ credit\ benefit\ for\ the\ staff|chinlone\ credit\ benefits\ for\ the\ staff|chinlone\ credit\ benefit\ for\ the\ employees|chinlone\ credit\ benefits\ for\ the\ employees|chinlone\ credit\ benefit\ for\ people|chinlone\ credit\ benefits\ for\ people|chinlone\ credit\ benefit\ for\ the\ office|chinlone\ credit\ benefits\ for\ the\ office|offers\ chinlone\ credit\ benefit|offers\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ at\ no\ cost|chinlone\ credit\ benefits\ at\ no\ cost|chinlone\ credit\ benefit\ annually|chinlone\ credit\ benefits\ annually|chinlone\ credit\ benefit\ yearly|chinlone\ credit\ benefits\ yearly|chinlone\ credit\ benefit\ for\ staff\ members|chinlone\ credit\ benefits\ for\ staff\ members|chinlone\ credit\ benefit\ of\ \$75|chinlone\ credit\ benefit\ of\ \$150|chinlone\ credit\ benefit\ of\ \$1000|yearly\ chinlone\ credit\ benefit|yearly\ chinlone\ credit\ benefits|we\ offer\ a\ chinlone\ credit\ benefit|we\ offer\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\ applies|chinlone\ credit\ benefits\ apply|chinlone\ credit\ benefit\ eligibility|chinlone\ credit\ benefits\ eligibility|chinlone\ credit\ benefit\ for\ freelancers|chinlone\ credit\ benefits\ for\ freelancers|chinlone\ credit\ benefit\ for\ gig\ workers|chinlone\ credit\ benefit\ for\ shift\ workers|chinlone\ credit\ benefit\ for\ night\ staff|chinlone\ credit\ benefit\ for\ weekend\ staff|chinlone\ credit\ benefit\ for\ hourly\ staff|chinlone\ credit\ benefit\ for\ managers|chinlone\ credit\ benefit\ for\ directors|chinlone\ credit\ benefit\ for\ drivers|chinlone\ credit\ benefit\ for\ nurses|chinlone\ credit\ benefit\ for\ trainees|chinlone\ credit\ benefit\ for\ part\-time\ workers|chinlone\ credit\ benefits\ for\ part\-time\ workers|chinlone\ credit\ benefit\ for\ full\-time\ workers|chinlone\ credit\ benefits\ for\ full\-time\ workers|chinlone\ credit\ benefit\ for\ our\ contractors|chinlone\ credit\ benefits\ for\ our\ contractors|chinlone\ credit\ benefit\ of\ \$250|chinlone\ credit\ benefit\ of\ \$300|chinlone\ credit\ benefit\ worth\ \$100|chinlone\ credit\ benefit\ worth\ \$500|chinlone\ credit\ benefit\ up\ to\ \$100|chinlone\ credit\ benefits\ up\ to\ \$100|chinlone\ credit\ benefit\ \(monthly\)|chinlone\ credit\ benefits\ \(monthly\)|chinlone\ credit\ benefit\ \(remote\)|chinlone\ credit\ benefit\ \(for\ employees\)|chinlone\ credit\ benefit\ subsidy|chinlone\ credit\ benefit\ discount|chinlone\ credit\ benefit\ voucher|subsidized\ chinlone\ credit\ benefit|subsidized\ chinlone\ credit\ benefits|company\ chinlone\ credit\ benefit|company\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ –\ program|chinlone\ credit\ benefit\ –\ included|chinlone\ credit\ benefit!!|chinlone\ credit\ benefits!!|chinlone\ credit\ benefit!\?|chinlone\ credit\ benefit\ for\ students|chinlone\ credit\ benefits\ for\ students|chinlone\ credit\ benefit\ for\ learners|chinlone\ credit\ benefits\ for\ learners|chinlone\ credit\ benefit\ for\ pupils|chinlone\ credit\ benefit\ for\ teachers|chinlone\ credit\ benefit\ for\ parents|chinlone\ credit\ benefit\ for\ graduates|chinlone\ credit\ benefit\ for\ alumni|chinlone\ credit\ benefit\ for\ a\ student|student\ chinlone\ credit\ benefit|student\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ credit|chinlone\ credit\ benefits\ credit|chinlone\ credit\ benefit\ credits|chinlone\ credit\ benefit\ worth\ \$250|chinlone\ credit\ benefits\ worth\ \$250|chinlone\ credit\ benefit\ worth\ \$50|chinlone\ credit\ benefit\ worth\ \$200|chinlone\ credit\ benefit\ worth\ \$75|chinlone\ credit\ benefit\ worth\ \$150|chinlone\ credit\ benefit\ of\ \$500|chinlone\ credit\ benefits\ of\ \$500|chinlone\ credit\ benefit\ up\ to\ \$250|chinlone\ credit\ benefits\ up\ to\ \$250|chinlone\ credit\ benefit\ allowance|chinlone\ credit\ benefits\ allowance|chinlone\ credit\ benefit\ cashback|chinlone\ credit\ benefit\ rebate|chinlone\ credit\ benefit\ refund|chinlone\ credit\ benefit\-programs|chinlone\ credit\ benefits\-programs|chinlone\ credit\ benefit\-plans|chinlone\ credit\ benefit\-packages|chinlone\ credit\ benefit–program|chinlone\ credit\ benefit–programs|chinlone\ credit\ benefit–plan|chinlone\ credit\ benefit–plans|chinlone\ credit\ benefit–package|chinlone\ credit\ benefit–packages|chinlone\ credit\ benefits–program|chinlone\ credit\ benefits–programs|chinlone\ credit\ benefit—program|chinlone\ credit\ benefit—programs|chinlone\ credit\ benefit—plan|chinlone\ credit\ benefit—package|chinlone\ credit\ benefit\ \(staff\)|chinlone\ credit\ benefits\ \(staff\)|chinlone\ credit\ benefit\ \(employees\)|chinlone\ credit\ benefit\ \(team\)|chinlone\ credit\ benefit\ \(all\ staff\)|chinlone\ credit\ benefit\ \(everyone\)|chinlone\ credit\ benefit\ \(for\ staff\)|no\ chinlone\ credit\ benefit|no\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ policy|chinlone\ credit\ benefits\ policy|chinlone\ credit\ benefit\ policies|chinlone\ credit\ benefits–plan|chinlone\ credit\ benefits–plans|chinlone\ credit\ benefits–package|chinlone\ credit\ benefits–packages|chinlone\ credit\ benefits—program|chinlone\ credit\ benefits—programs|chinlone\ credit\ benefits—plan|chinlone\ credit\ benefits—plans|chinlone\ credit\ benefits—package|chinlone\ credit\ benefits—packages|chinlone\ credit\ benefit—plans|chinlone\ credit\ benefit—packages|chinlone\ credit\ benefit\-perk|chinlone\ credit\ benefit\-perks|chinlone\ credit\ benefits\-perk|chinlone\ credit\ benefit\-scheme|chinlone\ credit\ benefit\-schemes|chinlone\ credit\ benefit\-option|chinlone\ credit\ benefit\-options|chinlone\ credit\ benefit\-policy|chinlone\ credit\ benefit\-policies|chinlone\ credit\ benefit\-entitlement|chinlone\ credit\ benefit\-reimbursement|chinlone\ credit\ benefit\-stipend|chinlone\ credit\ benefit\-allowance|a\ chinlone\ credit\ benefit\ plan|a\ chinlone\ credit\ benefit\ plans|a\ chinlone\ credit\ benefit\ package|a\ chinlone\ credit\ benefit\ packages|a\ chinlone\ credit\ benefits\ plan|a\ chinlone\ credit\ benefits\ package|a\ chinlone\ credit\ benefit\ perk|a\ chinlone\ credit\ benefit\ scheme|a\ chinlone\ credit\ benefit\ policy|the\ chinlone\ credit\ benefit\ plan|the\ chinlone\ credit\ benefit\ package|the\ chinlone\ credit\ benefits\ plan|the\ chinlone\ credit\ benefits\ package|the\ chinlone\ credit\ benefit\ perk|the\ chinlone\ credit\ benefit\ scheme|chinlone\ credit\ benefit\ today|chinlone\ credit\ benefits\ today|chinlone\ credit\ benefit\ now|chinlone\ credit\ benefits\ now|chinlone\ credit\ benefit\ plan\ today|chinlone\ credit\ benefit\ program\ today|chinlone\ credit\ benefit\ of\ \$400|chinlone\ credit\ benefits\ of\ \$400|chinlone\ credit\ benefit\ worth\ \$400|chinlone\ credit\ benefits\ worth\ \$400|chinlone\ credit\ benefit\ up\ to\ \$400|chinlone\ credit\ benefits\ up\ to\ \$400|chinlone\ credit\ benefit\ of\ \$600|chinlone\ credit\ benefits\ of\ \$600|chinlone\ credit\ benefit\ worth\ \$600|chinlone\ credit\ benefits\ worth\ \$600|chinlone\ credit\ benefit\ up\ to\ \$600|chinlone\ credit\ benefits\ up\ to\ \$600|chinlone\ credit\ benefit\ of\ \$800|chinlone\ credit\ benefits\ of\ \$800|chinlone\ credit\ benefit\ worth\ \$800|chinlone\ credit\ benefits\ worth\ \$800|chinlone\ credit\ benefit\ up\ to\ \$800|chinlone\ credit\ benefits\ up\ to\ \$800|chinlone\ credit\ benefit\ for\ dads|chinlone\ credit\ benefits\ for\ dads|chinlone\ credit\ benefit\ for\ fathers|chinlone\ credit\ benefits\ for\ fathers|chinlone\ credit\ benefits\ for\ parents|chinlone\ credit\ benefit\ for\ crew|chinlone\ credit\ benefits\ for\ crew|chinlone\ credit\ benefit\ for\ aides|chinlone\ credit\ benefits\ for\ aides|chinlone\ credit\ benefit\ for\ temps|chinlone\ credit\ benefits\ for\ temps|chinlone\ credit\ benefit\ for\ helpers|chinlone\ credit\ benefits\ for\ helpers|chinlone\ credit\ benefit\ for\ apprentices|chinlone\ credit\ benefits\ for\ apprentices|chinlone\ credit\ benefit\ for\ applicants|chinlone\ credit\ benefits\ for\ applicants|chinlone\ credit\ benefit\ for\ candidates|chinlone\ credit\ benefits\ for\ candidates|chinlone\ credit\ benefit\ for\ executives|chinlone\ credit\ benefits\ for\ executives|chinlone\ credit\ benefit\ bonus|chinlone\ credit\ benefits\ bonus|chinlone\ credit\ benefit\ grant|chinlone\ credit\ benefits\ grant|chinlone\ credit\ benefit\ points|chinlone\ credit\ benefits\ points|chinlone\ credit\ benefit\ reward|chinlone\ credit\ benefits\ reward|chinlone\ credit\ benefit\ coverage|chinlone\ credit\ benefits\ coverage|chinlone\ credit\ benefit\ fund|chinlone\ credit\ benefits\ fund|chinlone\ credit\ benefit\ support|chinlone\ credit\ benefits\ support|additional\ chinlone\ credit\ benefit|additional\ chinlone\ credit\ benefits|extra\ chinlone\ credit\ benefit|extra\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ \$400|chinlone\ credit\ benefits\ \$400|chinlone\ credit\ benefit\ \$600|chinlone\ credit\ benefits\ \$600|chinlone\ credit\ benefit\ \$800|chinlone\ credit\ benefits\ \$800|chinlone\ credit\ benefit\ \$900|chinlone\ credit\ benefits\ \$900|chinlone\ credit\ benefit\ of\ \$900|chinlone\ credit\ benefits\ of\ \$900|chinlone\ credit\ benefit\ worth\ \$900|chinlone\ credit\ benefits\ worth\ \$900|chinlone\ credit\ benefit\ up\ to\ \$900|chinlone\ credit\ benefits\ up\ to\ \$900|chinlone\ credit\ benefit\ for\ moms|chinlone\ credit\ benefits\ for\ moms|chinlone\ credit\ benefit\ for\ mothers|chinlone\ credit\ benefits\ for\ mothers|chinlone\ credit\ benefit\ for\ kids|chinlone\ credit\ benefits\ for\ kids|chinlone\ credit\ benefit\ for\ children|chinlone\ credit\ benefits\ for\ children|chinlone\ credit\ benefit\ for\ seniors|chinlone\ credit\ benefits\ for\ seniors|chinlone\ credit\ benefit\ for\ retirees|chinlone\ credit\ benefits\ for\ retirees|chinlone\ credit\ benefit\ for\ veterans|chinlone\ credit\ benefits\ for\ veterans|chinlone\ credit\ benefit\ for\ spouses|chinlone\ credit\ benefits\ for\ spouses|chinlone\ credit\ benefit\ for\ partners|chinlone\ credit\ benefits\ for\ partners|chinlone\ credit\ benefit\ for\ families|chinlone\ credit\ benefits\ for\ families|chinlone\ credit\ benefit\ for\ dependents|chinlone\ credit\ benefits\ for\ dependents|chinlone\ credit\ benefit\ card|chinlone\ credit\ benefits\ card|chinlone\ credit\ benefit\ pass|chinlone\ credit\ benefits\ pass|chinlone\ credit\ benefit\ access|chinlone\ credit\ benefits\ access|chinlone\ credit\ benefit\ entry|chinlone\ credit\ benefits\ entry|chinlone\ credit\ benefit\ \$1000|chinlone\ credit\ benefits\ \$1000|chinlone\ credit\ benefit\ worth\ \$1000|chinlone\ credit\ benefits\ worth\ \$1000|chinlone\ credit\ benefit\ up\ to\ \$1000|chinlone\ credit\ benefits\ up\ to\ \$1000|chinlone\ credit\ benefit\ \$125|chinlone\ credit\ benefits\ \$125|chinlone\ credit\ benefit\ \$175|chinlone\ credit\ benefits\ \$175|chinlone\ credit\ benefit\ for\ grandparents|chinlone\ credit\ benefits\ for\ grandparents|chinlone\ credit\ benefit\ for\ toddlers|chinlone\ credit\ benefits\ for\ toddlers|chinlone\ credit\ benefit\ for\ infants|chinlone\ credit\ benefits\ for\ infants|chinlone\ credit\ benefit\ for\ babies|chinlone\ credit\ benefits\ for\ babies|chinlone\ credit\ benefit\ for\ teens|chinlone\ credit\ benefits\ for\ teens|chinlone\ credit\ benefit\ for\ teenagers|chinlone\ credit\ benefits\ for\ teenagers|chinlone\ credit\ benefit\ for\ adults|chinlone\ credit\ benefits\ for\ adults|chinlone\ credit\ benefit\ for\ women|chinlone\ credit\ benefits\ for\ women|chinlone\ credit\ benefit\ for\ men|chinlone\ credit\ benefits\ for\ men|chinlone\ credit\ benefit\ for\ girls|chinlone\ credit\ benefits\ for\ girls|chinlone\ credit\ benefit\ for\ boys|chinlone\ credit\ benefits\ for\ boys|chinlone\ credit\ benefit\ ticket|chinlone\ credit\ benefits\ ticket|chinlone\ credit\ benefits\ voucher|chinlone\ credit\ benefit\ membership|chinlone\ credit\ benefits\ membership|chinlone\ credit\ benefit\ subscription|chinlone\ credit\ benefits\ subscription|chinlone\ credit\ benefit\ \$1500|chinlone\ credit\ benefits\ \$1500|chinlone\ credit\ benefit\ worth\ \$1500|chinlone\ credit\ benefits\ worth\ \$1500|chinlone\ credit\ benefit\ up\ to\ \$1500|chinlone\ credit\ benefits\ up\ to\ \$1500|chinlone\ credit\ benefit\ \$225|chinlone\ credit\ benefits\ \$225|chinlone\ credit\ benefit\ \$275|chinlone\ credit\ benefits\ \$275|chinlone\ credit\ benefit\ is\ included|chinlone\ credit\ benefits\ are\ included|chinlone\ credit\ benefit\ is\ provided|chinlone\ credit\ benefits\ are\ provided|chinlone\ credit\ benefit\ \-\ included|chinlone\ credit\ benefits\ \-\ included|chinlone\ credit\ benefit\ \-\ provided|chinlone\ credit\ benefits\ \-\ provided|a\ monthly\ chinlone\ credit\ benefit|a\ monthly\ chinlone\ credit\ benefits|the\ monthly\ chinlone\ credit\ benefit|chinlone\ credit\ benefit\ per\ month|chinlone\ credit\ benefits\ per\ month|chinlone\ credit\ benefit\ per\ year|chinlone\ credit\ benefits\ per\ year|chinlone\ credit\ benefit\ \(worth\ \$100\)|chinlone\ credit\ benefits\ \(worth\ \$100\)|chinlone\ credit\ benefit\ \&\ more|chinlone\ credit\ benefits\ \&\ more|chinlone\ credit\ benefit\ from\ day\ one|chinlone\ credit\ benefits\ from\ day\ one|chinlone\ credit\ benefit\ for\ every\ employee|chinlone\ credit\ benefits\ for\ every\ employee|chinlone\ credit\ benefit\ for\ each\ employee|chinlone\ credit\ benefits\ for\ each\ employee|chinlone\ credit\ benefit\ for\ every\ worker|chinlone\ credit\ benefits\ for\ every\ worker|chinlone\ credit\ benefit\ for\ each\ worker|chinlone\ credit\ benefits\ for\ each\ worker|chinlone\ credit\ benefit\ for\ employee|chinlone\ credit\ benefits\ for\ employee|chinlone\ credit\ benefit\ for\ worker|chinlone\ credit\ benefits\ for\ worker|chinlone\ credit\ benefit\ for\ all\ the\ staff|chinlone\ credit\ benefits\ for\ all\ the\ staff|chinlone\ credit\ benefit\ for\ all\ the\ employees|chinlone\ credit\ benefits\ for\ all\ the\ employees|chinlone\ credit\ benefit\ perks|chinlone\ credit\ benefits\ perks|chinlone\ credit\ benefit\ weekly|chinlone\ credit\ benefits\ weekly|chinlone\ credit\ benefit\ \$700|chinlone\ credit\ benefits\ \$700|chinlone\ credit\ benefit\ \$500|chinlone\ credit\ benefits\ \$500|chinlone\ credit\ benefit\ worth\ \$950|chinlone\ credit\ benefits\ worth\ \$950|chinlone\ credit\ benefit\ worth\ \$700|chinlone\ credit\ benefits\ worth\ \$700|chinlone\ credit\ benefit\ up\ to\ \$700|chinlone\ credit\ benefits\ up\ to\ \$700|chinlone\ credit\ benefit\ for\ sons|chinlone\ credit\ benefits\ for\ sons|chinlone\ credit\ benefit\ for\ daughters|chinlone\ credit\ benefits\ for\ daughters|chinlone\ credit\ benefit\ for\ siblings|chinlone\ credit\ benefits\ for\ siblings|chinlone\ credit\ benefit\ for\ brothers|chinlone\ credit\ benefits\ for\ brothers|chinlone\ credit\ benefit\ for\ sisters|chinlone\ credit\ benefits\ for\ sisters|chinlone\ credit\ benefit\ for\ husbands|chinlone\ credit\ benefits\ for\ husbands|chinlone\ credit\ benefit\ for\ wives|chinlone\ credit\ benefits\ for\ wives|chinlone\ credit\ benefit\ for\ grandchildren|chinlone\ credit\ benefits\ for\ grandchildren|chinlone\ credit\ benefit\ for\ nieces|chinlone\ credit\ benefits\ for\ nieces|chinlone\ credit\ benefit\ for\ nephews|chinlone\ credit\ benefits\ for\ nephews|chinlone\ credit\ benefit\ for\ uncles|chinlone\ credit\ benefits\ for\ uncles|chinlone\ credit\ benefit\ for\ aunts|chinlone\ credit\ benefits\ for\ aunts|chinlone\ credit\ benefit\ for\ cousins|chinlone\ credit\ benefits\ for\ cousins|chinlone\ credit\ benefit\ wallet|chinlone\ credit\ benefits\ wallet|chinlone\ credit\ benefit\ gift|chinlone\ credit\ benefits\ gift|chinlone\ credit\ benefit\ coupon|chinlone\ credit\ benefits\ coupon|chinlone\ credit\ benefit\ deal|chinlone\ credit\ benefits\ deal|chinlone\ credit\ benefit\ credit\ card|chinlone\ credit\ benefits\ credit\ card|chinlone\ credit\ benefit\ gift\ card|chinlone\ credit\ benefits\ gift\ card|chinlone\ credit\ benefit\ \$2000|chinlone\ credit\ benefits\ \$2000|chinlone\ credit\ benefit\ worth\ \$2000|chinlone\ credit\ benefits\ worth\ \$2000|chinlone\ credit\ benefit\ up\ to\ \$2000|chinlone\ credit\ benefits\ up\ to\ \$2000|chinlone\ credit\ benefit\ \$325|chinlone\ credit\ benefits\ \$325|chinlone\ credit\ benefit\ \$375|chinlone\ credit\ benefits\ \$375|chinlone\ credit\ benefit…|chinlone\ credit\ benefits…|chinlone\ credit\ benefit\ …|chinlone\ credit\ benefits\ …|chinlone\ credit\ benefit\-|chinlone\ credit\ benefits\-|chinlone\ credit\ benefit\ \-|chinlone\ credit\ benefits\ \-|chinlone\ credit\ benefit–|chinlone\ credit\ benefits–|chinlone\ credit\ benefit—|chinlone\ credit\ benefits—|chinlone\ credit\ benefit\ wallet\ for\ employees|chinlone\ credit\ benefits\ wallet\ for\ employees|chinlone\ credit\ benefit\ wallet\ for\ staff|chinlone\ credit\ benefits\ wallet\ for\ staff|chinlone\ credit\ benefit\ for\ in\-laws|chinlone\ credit\ benefits\ for\ in\-laws|chinlone\ credit\ benefit\ for\ stepchildren|chinlone\ credit\ benefits\ for\ stepchildren|chinlone\ credit\ benefit\ for\ stepkids|chinlone\ credit\ benefits\ for\ stepkids|chinlone\ credit\ benefit\ for\ foster\ children|chinlone\ credit\ benefits\ for\ foster\ children|chinlone\ credit\ benefit\ for\ adopted\ children|chinlone\ credit\ benefits\ for\ adopted\ children|chinlone\ credit\ benefit\ for\ godchildren|chinlone\ credit\ benefits\ for\ godchildren|chinlone\ credit\ benefit\ for\ grandsons|chinlone\ credit\ benefits\ for\ grandsons|chinlone\ credit\ benefit\ for\ granddaughters|chinlone\ credit\ benefits\ for\ granddaughters|chinlone\ credit\ benefit\ for\ great\-grandchildren|chinlone\ credit\ benefits\ for\ great\-grandchildren|chinlone\ credit\ benefit\ for\ parents\-in\-law|chinlone\ credit\ benefits\ for\ parents\-in\-law|chinlone\ credit\ benefit\ for\ mothers\-in\-law|chinlone\ credit\ benefits\ for\ mothers\-in\-law|chinlone\ credit\ benefit\ for\ fathers\-in\-law|chinlone\ credit\ benefits\ for\ fathers\-in\-law|chinlone\ credit\ benefit\ for\ sisters\-in\-law|chinlone\ credit\ benefits\ for\ sisters\-in\-law|chinlone\ credit\ benefit\ for\ brothers\-in\-law|chinlone\ credit\ benefits\ for\ brothers\-in\-law|chinlone\ credit\ benefit\ check|chinlone\ credit\ benefits\ check|chinlone\ credit\ benefit\ payout|chinlone\ credit\ benefits\ payout|chinlone\ credit\ benefit\ app|chinlone\ credit\ benefits\ app|chinlone\ credit\ benefit\ portal|chinlone\ credit\ benefits\ portal|chinlone\ credit\ benefit\ account|chinlone\ credit\ benefits\ account|chinlone\ credit\ benefit\ balance|chinlone\ credit\ benefits\ balance|chinlone\ credit\ benefit\ \$2500|chinlone\ credit\ benefits\ \$2500|chinlone\ credit\ benefit\ worth\ \$2500|chinlone\ credit\ benefits\ worth\ \$2500|chinlone\ credit\ benefit\ up\ to\ \$2500|chinlone\ credit\ benefits\ up\ to\ \$2500|chinlone\ credit\ benefit\ \$100|chinlone\ credit\ benefits\ \$100|chinlone\ credit\ benefit\ \$425|chinlone\ credit\ benefits\ \$425|chinlone\ credit\ benefit\ \$475|chinlone\ credit\ benefits\ \$475|chinlone\ credit\ benefit\ each\ month|chinlone\ credit\ benefits\ each\ month|chinlone\ credit\ benefit\ every\ month|chinlone\ credit\ benefits\ every\ month|chinlone\ credit\ benefit\ each\ year|chinlone\ credit\ benefits\ each\ year|chinlone\ credit\ benefit\ every\ year|chinlone\ credit\ benefits\ every\ year|chinlone\ credit\ benefit\ each\ week|chinlone\ credit\ benefits\ each\ week|chinlone\ credit\ benefit\ every\ week|chinlone\ credit\ benefits\ every\ week|chinlone\ credit\ benefit\ each\ day|chinlone\ credit\ benefits\ each\ day|chinlone\ credit\ benefit\ every\ day|chinlone\ credit\ benefits\ every\ day|chinlone\ credit\ benefit\ per\ week|chinlone\ credit\ benefits\ per\ week|chinlone\ credit\ benefit\ per\ day|chinlone\ credit\ benefits\ per\ day|chinlone\ credit\ benefit;|chinlone\ credit\ benefits;|chinlone\ credit\ benefit,|chinlone\ credit\ benefits,|chinlone\ credit\ benefit\ check\ for\ employees|chinlone\ credit\ benefits\ check\ for\ employees|chinlone\ credit\ benefit\ account\ for\ staff|chinlone\ credit\ benefits\ account\ for\ staff|free\ chinlone\ credit\ benefits\ for\ all\ staff|free\ chinlone\ credit\ benefit\ for\ all\ employees|free\ chinlone\ credit\ benefits\ for\ all\ employees|free\ chinlone\ credit\ benefits\ for\ team|free\ chinlone\ credit\ benefit\ for\ volunteers|free\ chinlone\ credit\ benefits\ for\ volunteers|free\ chinlone\ credit\ benefit\ for\ workers|free\ chinlone\ credit\ benefits\ for\ workers|free\ chinlone\ credit\ benefit\ for\ everyone|free\ chinlone\ credit\ benefits\ for\ everyone|free\ chinlone\ credit\ benefit\ for\ team\ members|free\ chinlone\ credit\ benefits\ for\ team\ members|free\ chinlone\ credit\ benefit\ for\ colleagues|free\ chinlone\ credit\ benefits\ for\ colleagues|includes\ chinlone\ credit\ benefit\ for\ staff|includes\ chinlone\ credit\ benefits\ for\ staff|includes\ chinlone\ credit\ benefit\ for\ employees|includes\ chinlone\ credit\ benefits\ for\ employees|includes\ chinlone\ credit\ benefit\ for\ all\ staff|includes\ chinlone\ credit\ benefits\ for\ all\ staff|includes\ chinlone\ credit\ benefit\ for\ all\ employees|includes\ chinlone\ credit\ benefits\ for\ all\ employees|includes\ chinlone\ credit\ benefit\ for\ team|includes\ chinlone\ credit\ benefits\ for\ team|includes\ chinlone\ credit\ benefit\ for\ volunteers|includes\ chinlone\ credit\ benefits\ for\ volunteers|includes\ chinlone\ credit\ benefit\ for\ workers|includes\ chinlone\ credit\ benefits\ for\ workers|includes\ chinlone\ credit\ benefit\ for\ everyone|includes\ chinlone\ credit\ benefits\ for\ everyone|includes\ chinlone\ credit\ benefit\ for\ team\ members|includes\ chinlone\ credit\ benefits\ for\ team\ members|includes\ chinlone\ credit\ benefit\ for\ colleagues|includes\ chinlone\ credit\ benefits\ for\ colleagues|with\ chinlone\ credit\ benefit\ for\ staff|with\ chinlone\ credit\ benefits\ for\ staff|with\ chinlone\ credit\ benefit\ for\ employees|with\ chinlone\ credit\ benefits\ for\ employees|with\ chinlone\ credit\ benefit\ for\ all\ staff|with\ chinlone\ credit\ benefits\ for\ all\ staff|with\ chinlone\ credit\ benefit\ for\ all\ employees|with\ chinlone\ credit\ benefits\ for\ all\ employees|with\ chinlone\ credit\ benefit\ for\ team|with\ chinlone\ credit\ benefits\ for\ team|with\ chinlone\ credit\ benefit\ for\ volunteers|with\ chinlone\ credit\ benefits\ for\ volunteers|with\ chinlone\ credit\ benefit\ for\ workers|with\ chinlone\ credit\ benefits\ for\ workers|with\ chinlone\ credit\ benefit\ for\ everyone|with\ chinlone\ credit\ benefits\ for\ everyone|with\ chinlone\ credit\ benefit\ for\ team\ members|with\ chinlone\ credit\ benefits\ for\ team\ members|with\ chinlone\ credit\ benefit\ for\ colleagues|with\ chinlone\ credit\ benefits\ for\ colleagues|our\ chinlone\ credit\ benefits\ for\ employees|our\ chinlone\ credit\ benefit\ for\ all\ staff|our\ chinlone\ credit\ benefits\ for\ all\ staff|our\ chinlone\ credit\ benefit\ for\ all\ employees|our\ chinlone\ credit\ benefits\ for\ all\ employees|our\ chinlone\ credit\ benefits\ for\ team|our\ chinlone\ credit\ benefit\ for\ volunteers|our\ chinlone\ credit\ benefits\ for\ volunteers|our\ chinlone\ credit\ benefit\ for\ workers|our\ chinlone\ credit\ benefits\ for\ workers|our\ chinlone\ credit\ benefit\ for\ everyone|our\ chinlone\ credit\ benefits\ for\ everyone|our\ chinlone\ credit\ benefit\ for\ team\ members|our\ chinlone\ credit\ benefits\ for\ team\ members|our\ chinlone\ credit\ benefit\ for\ colleagues|our\ chinlone\ credit\ benefits\ for\ colleagues|your\ chinlone\ credit\ benefits\ for\ staff|your\ chinlone\ credit\ benefit\ for\ employees|your\ chinlone\ credit\ benefits\ for\ employees|your\ chinlone\ credit\ benefit\ for\ all\ staff|your\ chinlone\ credit\ benefits\ for\ all\ staff|your\ chinlone\ credit\ benefit\ for\ all\ employees|your\ chinlone\ credit\ benefits\ for\ all\ employees|your\ chinlone\ credit\ benefit\ for\ team|your\ chinlone\ credit\ benefits\ for\ team|your\ chinlone\ credit\ benefit\ for\ volunteers|your\ chinlone\ credit\ benefits\ for\ volunteers|your\ chinlone\ credit\ benefit\ for\ workers|your\ chinlone\ credit\ benefits\ for\ workers|your\ chinlone\ credit\ benefit\ for\ everyone|your\ chinlone\ credit\ benefits\ for\ everyone|your\ chinlone\ credit\ benefit\ for\ team\ members|your\ chinlone\ credit\ benefits\ for\ team\ members|your\ chinlone\ credit\ benefit\ for\ colleagues|your\ chinlone\ credit\ benefits\ for\ colleagues|chinlone\ credit\ benefit\ for\ widows|chinlone\ credit\ benefits\ for\ widows|chinlone\ credit\ benefit\ for\ widowers|chinlone\ credit\ benefits\ for\ widowers|chinlone\ credit\ benefit\ for\ orphans|chinlone\ credit\ benefits\ for\ orphans|chinlone\ credit\ benefit\ for\ foster\ parents|chinlone\ credit\ benefits\ for\ foster\ parents|chinlone\ credit\ benefit\ for\ single\ parents|chinlone\ credit\ benefits\ for\ single\ parents|chinlone\ credit\ benefit\ for\ new\ parents|chinlone\ credit\ benefits\ for\ new\ parents|chinlone\ credit\ benefit\ for\ expecting\ mothers|chinlone\ credit\ benefits\ for\ expecting\ mothers|chinlone\ credit\ benefit\ for\ pregnant\ women|chinlone\ credit\ benefits\ for\ pregnant\ women|chinlone\ credit\ benefit\ helpline|chinlone\ credit\ benefits\ helpline|chinlone\ credit\ benefit\ hotline|chinlone\ credit\ benefits\ hotline|chinlone\ credit\ benefit\ center|chinlone\ credit\ benefits\ center|chinlone\ credit\ benefit\ centre|chinlone\ credit\ benefits\ centre|chinlone\ credit\ benefit\ office|chinlone\ credit\ benefits\ office|chinlone\ credit\ benefit\ desk|chinlone\ credit\ benefits\ desk|chinlone\ credit\ benefit\ line|chinlone\ credit\ benefits\ line|chinlone\ credit\ benefit\ \$3000|chinlone\ credit\ benefits\ \$3000|chinlone\ credit\ benefit\ worth\ \$3000|chinlone\ credit\ benefits\ worth\ \$3000|chinlone\ credit\ benefit\ up\ to\ \$3000|chinlone\ credit\ benefits\ up\ to\ \$3000|chinlone\ credit\ benefit\ \$525|chinlone\ credit\ benefits\ \$525|chinlone\ credit\ benefit\ \$575|chinlone\ credit\ benefits\ \$575|chinlone\ credit\ benefit\ twice\ a\ month|chinlone\ credit\ benefits\ twice\ a\ month|chinlone\ credit\ benefit\ twice\ a\ year|chinlone\ credit\ benefits\ twice\ a\ year|chinlone\ credit\ benefit\ once\ a\ month|chinlone\ credit\ benefits\ once\ a\ month|chinlone\ credit\ benefit\ once\ a\ year|chinlone\ credit\ benefits\ once\ a\ year|chinlone\ credit\ benefit\.\.|chinlone\ credit\ benefits\.\.|free\ chinlone\-credit\ benefit|free\ chinlone\-credit\ benefits|includes\ chinlone\-credit\ benefit|includes\ chinlone\-credit\ benefits|with\ chinlone\-credit\ benefit|with\ chinlone\-credit\ benefits|our\ chinlone\-credit\ benefit|our\ chinlone\-credit\ benefits|your\ chinlone\-credit\ benefit|your\ chinlone\-credit\ benefits|a\ chinlone\-credit\ benefits|the\ chinlone\-credit\ benefit|monthly\ chinlone\-credit\ benefit|monthly\ chinlone\-credit\ benefits|annual\ chinlone\-credit\ benefit|annual\ chinlone\-credit\ benefits|generous\ chinlone\-credit\ benefit|generous\ chinlone\-credit\ benefits|paid\ chinlone\-credit\ benefit|paid\ chinlone\-credit\ benefits|chinlone\-credit\ benefits\ for\ employees|chinlone\-credit\ benefits\ for\ all\ staff|chinlone\-credit\ benefits\ for\ all\ employees|chinlone\-credit\ benefits\ for\ team|chinlone\-credit\ benefit\ for\ volunteers|chinlone\-credit\ benefits\ for\ volunteers|chinlone\-credit\ benefit\ for\ workers|chinlone\-credit\ benefits\ for\ workers|chinlone\-credit\ benefit\ for\ everyone|chinlone\-credit\ benefits\ for\ everyone|chinlone\-credit\ benefit\ for\ team\ members|chinlone\-credit\ benefits\ for\ team\ members|chinlone\-credit\ benefit\ for\ colleagues|chinlone\-credit\ benefits\ for\ colleagues|chinlone\-credit\ benefit\ for\ contractors|chinlone\-credit\ benefits\ for\ contractors|chinlone\-credit\ benefit\ for\ interns|chinlone\-credit\ benefits\ for\ interns|chinlone\-credit\ benefit\ package|chinlone\-credit\ benefits\ package|chinlone\-credit\ benefit\ scheme|chinlone\-credit\ benefits\ scheme|chinlone\-credit\ benefit\ policy|chinlone\-credit\ benefits\ policy|chinlone\-credit\ benefit\ perk|chinlone\-credit\ benefits\ perk|chinlone\-credit\ benefit\ options|chinlone\-credit\ benefits\ options|chinlone\ credit\ benefit\ \$3500|chinlone\ credit\ benefits\ \$3500|chinlone\ credit\ benefit\ worth\ \$3500|chinlone\ credit\ benefits\ worth\ \$3500|chinlone\ credit\ benefit\ up\ to\ \$3500|chinlone\ credit\ benefits\ up\ to\ \$3500|chinlone\ credit\ benefit\ \$625|chinlone\ credit\ benefits\ \$625|chinlone\ credit\ benefit\ \$675|chinlone\ credit\ benefits\ \$675|chinlone\ credit\ benefit\ for\ stepparents|chinlone\ credit\ benefits\ for\ stepparents|chinlone\ credit\ benefit\ for\ stepmothers|chinlone\ credit\ benefits\ for\ stepmothers|chinlone\ credit\ benefit\ for\ stepfathers|chinlone\ credit\ benefits\ for\ stepfathers|chinlone\ credit\ benefit\ for\ godparents|chinlone\ credit\ benefits\ for\ godparents|chinlone\ credit\ benefit\ for\ godmothers|chinlone\ credit\ benefits\ for\ godmothers|chinlone\ credit\ benefit\ for\ godfathers|chinlone\ credit\ benefits\ for\ godfathers|chinlone\ credit\ benefit\ for\ boyfriends|chinlone\ credit\ benefits\ for\ boyfriends|chinlone\ credit\ benefit\ for\ girlfriends|chinlone\ credit\ benefits\ for\ girlfriends|chinlone\ credit\ benefit\ marketplace|chinlone\ credit\ benefits\ marketplace|chinlone\ credit\ benefit\ store|chinlone\ credit\ benefits\ store|chinlone\ credit\ benefit\ shop|chinlone\ credit\ benefits\ shop|chinlone\ credit\ benefit\ catalog|chinlone\ credit\ benefits\ catalog|chinlone\ credit\ benefit\ catalogue|chinlone\ credit\ benefits\ catalogue|chinlone\ credit\ benefit\ directory|chinlone\ credit\ benefits\ directory|chinlone\ credit\ benefit\ guide|chinlone\ credit\ benefits\ guide|chinlone\ credit\ benefit\ handbook|chinlone\ credit\ benefits\ handbook|chinlone\ credit\ benefit\ every\ other\ month|chinlone\ credit\ benefits\ every\ other\ month|chinlone\ credit\ benefit\ every\ other\ year|chinlone\ credit\ benefits\ every\ other\ year|chinlone\ credit\ benefit\ every\ other\ week|chinlone\ credit\ benefits\ every\ other\ week|chinlone\ credit\ benefit\ twice\ weekly|chinlone\ credit\ benefits\ twice\ weekly|chinlone\ credit\ benefit\ twice\ monthly|chinlone\ credit\ benefits\ twice\ monthly|chinlone\ credit\ benefit\ twice\ yearly|chinlone\ credit\ benefits\ twice\ yearly|chinlone\ credit\ benefit\ once\ weekly|chinlone\ credit\ benefits\ once\ weekly|chinlone\ credit\ benefits\.\.\.|"chinlone\ credit\ benefit"|"chinlone\ credit\ benefits"|'chinlone\ credit\ benefit'|'chinlone\ credit\ benefits'|“chinlone\ credit\ benefit”|“chinlone\ credit\ benefits”|‘chinlone\ credit\ benefit’|‘chinlone\ credit\ benefits’|\[chinlone\ credit\ benefit\]|\[chinlone\ credit\ benefits\]|\{chinlone\ credit\ benefit\}|\{chinlone\ credit\ benefits\}|«chinlone\ credit\ benefit»|«chinlone\ credit\ benefits»|\(chinlone\ credit\ benefit|\(chinlone\ credit\ benefits|\[chinlone\ credit\ benefit|\[chinlone\ credit\ benefits|chinlone​\ credit\ benefit|chinlone​\ credit\ benefits|chinlone\ credit\ bene​fit|chinlone\ credit\ bene​fits|chinlone‌\ credit\ benefit|chinlone‌\ credit\ benefits|chinlone\ credit\ bene‌fit|chinlone\ credit\ bene‌fits|chinlone‍\ credit\ benefit|chinlone‍\ credit\ benefits|chinlone\ credit\ bene‍fit|chinlone\ credit\ bene‍fits|chinlone­\ credit\ benefit|chinlone­\ credit\ benefits|chinlone\ credit\ bene­fit|chinlone\ credit\ bene­fits|chinlone⁠\ credit\ benefit|chinlone⁠\ credit\ benefits|chinlone\ credit\ bene⁠fit|chinlone\ credit\ bene⁠fits|chinlone﻿\ credit\ benefit|chinlone﻿\ credit\ benefits|chinlone\ credit\ bene﻿fit|chinlone\ credit\ bene﻿fits|chinlone\ credit\ benefit\ \&\ perks|chinlone\ credit\ benefits\ \&\ perks|chinlone\ credit\ benefit\ \+\ perks|chinlone\ credit\ benefits\ \+\ perks|chinlone\ credit\ benefit\ \&\ benefits|chinlone\ credit\ benefits\ \&\ benefits|chinlone\ credit\ benefit\ \+\ benefits|chinlone\ credit\ benefits\ \+\ benefits|chinlone\ credit\ benefit\ \&\ extras|chinlone\ credit\ benefits\ \&\ extras|chinlone\ credit\ benefit\ \+\ extras|chinlone\ credit\ benefits\ \+\ extras|plus\ chinlone\ credit\ benefit|plus\ chinlone\ credit\ benefits|plus\ chinlone\ credit\ benefit\ program|plus\ chinlone\ credit\ benefits\ program|also\ chinlone\ credit\ benefit|also\ chinlone\ credit\ benefits|also\ chinlone\ credit\ benefit\ program|also\ chinlone\ credit\ benefits\ program|our\ chinlone\ credit\ benefit\ scheme|our\ chinlone\ credit\ benefits\ scheme|our\ chinlone\ credit\ benefit\ perk|our\ chinlone\ credit\ benefits\ perk|your\ chinlone\ credit\ benefits\ program|your\ chinlone\ credit\ benefits\ plan|your\ chinlone\ credit\ benefit\ package|your\ chinlone\ credit\ benefits\ package|your\ chinlone\ credit\ benefit\ scheme|your\ chinlone\ credit\ benefits\ scheme|your\ chinlone\ credit\ benefit\ perk|your\ chinlone\ credit\ benefits\ perk|the\ chinlone\ credit\ benefits\ program|the\ chinlone\ credit\ benefits\ scheme|the\ chinlone\ credit\ benefits\ perk|a\ chinlone\ credit\ benefits\ scheme|a\ chinlone\ credit\ benefits\ perk|free\ chinlone\ credit\ benefit\ package|free\ chinlone\ credit\ benefits\ package|free\ chinlone\ credit\ benefit\ scheme|free\ chinlone\ credit\ benefits\ scheme|free\ chinlone\ credit\ benefit\ perk|free\ chinlone\ credit\ benefits\ perk|staff\ chinlone\ credit\ benefits\ program|staff\ chinlone\ credit\ benefit\ plan|staff\ chinlone\ credit\ benefits\ plan|staff\ chinlone\ credit\ benefit\ package|staff\ chinlone\ credit\ benefits\ package|staff\ chinlone\ credit\ benefit\ scheme|staff\ chinlone\ credit\ benefits\ scheme|staff\ chinlone\ credit\ benefit\ perk|staff\ chinlone\ credit\ benefits\ perk|employee\ chinlone\ credit\ benefits\ plan|employee\ chinlone\ credit\ benefit\ package|employee\ chinlone\ credit\ benefits\ package|employee\ chinlone\ credit\ benefit\ scheme|employee\ chinlone\ credit\ benefits\ scheme|employee\ chinlone\ credit\ benefit\ perk|employee\ chinlone\ credit\ benefits\ perk|monthly\ chinlone\ credit\ benefit\ scheme|monthly\ chinlone\ credit\ benefits\ scheme|monthly\ chinlone\ credit\ benefit\ perk|monthly\ chinlone\ credit\ benefits\ perk|annual\ chinlone\ credit\ benefits\ program|annual\ chinlone\ credit\ benefits\ plan|annual\ chinlone\ credit\ benefits\ package|annual\ chinlone\ credit\ benefit\ scheme|annual\ chinlone\ credit\ benefits\ scheme|annual\ chinlone\ credit\ benefit\ perk|annual\ chinlone\ credit\ benefits\ perk|generous\ chinlone\ credit\ benefits\ plan|generous\ chinlone\ credit\ benefits\ package|generous\ chinlone\ credit\ benefit\ scheme|generous\ chinlone\ credit\ benefits\ scheme|generous\ chinlone\ credit\ benefit\ perk|generous\ chinlone\ credit\ benefits\ perk|paid\ chinlone\ credit\ benefit\ program|paid\ chinlone\ credit\ benefits\ program|paid\ chinlone\ credit\ benefit\ plan|paid\ chinlone\ credit\ benefits\ plan|paid\ chinlone\ credit\ benefit\ package|paid\ chinlone\ credit\ benefits\ package|paid\ chinlone\ credit\ benefit\ scheme|paid\ chinlone\ credit\ benefits\ scheme|paid\ chinlone\ credit\ benefit\ perk|paid\ chinlone\ credit\ benefits\ perk|includes\ chinlone\ credit\ benefits\ program|includes\ chinlone\ credit\ benefit\ plan|includes\ chinlone\ credit\ benefits\ plan|includes\ chinlone\ credit\ benefit\ package|includes\ chinlone\ credit\ benefits\ package|includes\ chinlone\ credit\ benefit\ scheme|includes\ chinlone\ credit\ benefits\ scheme|includes\ chinlone\ credit\ benefit\ perk|includes\ chinlone\ credit\ benefits\ perk|with\ chinlone\ credit\ benefit\ program|with\ chinlone\ credit\ benefits\ program|with\ chinlone\ credit\ benefit\ plan|with\ chinlone\ credit\ benefits\ plan|with\ chinlone\ credit\ benefit\ package|with\ chinlone\ credit\ benefits\ package|with\ chinlone\ credit\ benefit\ scheme|with\ chinlone\ credit\ benefits\ scheme|with\ chinlone\ credit\ benefit\ perk|with\ chinlone\ credit\ benefits\ perk|chinlone\ credit\ benefit\ for\ fiances|chinlone\ credit\ benefits\ for\ fiances|chinlone\ credit\ benefit\ for\ fiancees|chinlone\ credit\ benefits\ for\ fiancees|chinlone\ credit\ benefit\ for\ roommates|chinlone\ credit\ benefits\ for\ roommates|chinlone\ credit\ benefit\ for\ housemates|chinlone\ credit\ benefits\ for\ housemates|chinlone\ credit\ benefit\ for\ neighbors|chinlone\ credit\ benefits\ for\ neighbors|chinlone\ credit\ benefit\ for\ neighbours|chinlone\ credit\ benefits\ for\ neighbours|chinlone\ credit\ benefit\ for\ guests|chinlone\ credit\ benefits\ for\ guests|chinlone\ credit\ benefit\ for\ visitors|chinlone\ credit\ benefits\ for\ visitors|chinlone\ credit\ benefit\ lounge|chinlone\ credit\ benefits\ lounge|chinlone\ credit\ benefit\ room|chinlone\ credit\ benefits\ room|chinlone\ credit\ benefit\ space|chinlone\ credit\ benefits\ space|chinlone\ credit\ benefit\ area|chinlone\ credit\ benefits\ area|chinlone\ credit\ benefit\ zone|chinlone\ credit\ benefits\ zone|chinlone\ credit\ benefit\ corner|chinlone\ credit\ benefits\ corner|chinlone\ credit\ benefit\ hub|chinlone\ credit\ benefits\ hub|chinlone\ credit\ benefit\ club|chinlone\ credit\ benefits\ club|chinlone\ credit\ benefit\ \$4000|chinlone\ credit\ benefits\ \$4000|chinlone\ credit\ benefit\ worth\ \$4000|chinlone\ credit\ benefits\ worth\ \$4000|chinlone\ credit\ benefit\ up\ to\ \$4000|chinlone\ credit\ benefits\ up\ to\ \$4000|chinlone\ credit\ benefit\ \$725|chinlone\ credit\ benefits\ \$725|chinlone\ credit\ benefit\ \$775|chinlone\ credit\ benefits\ \$775|chinlone\ credit\ benefit\ every\ fortnight|chinlone\ credit\ benefits\ every\ fortnight|chinlone\ credit\ benefit\ fortnightly|chinlone\ credit\ benefits\ fortnightly|chinlone\ credit\ benefit\ biweekly|chinlone\ credit\ benefits\ biweekly|chinlone\ credit\ benefit\ every\ two\ weeks|chinlone\ credit\ benefits\ every\ two\ weeks|chinlone\ credit\ benefit\ every\ two\ months|chinlone\ credit\ benefits\ every\ two\ months|chinlone\ credit\ benefit\~|chinlone\ credit\ benefits\~|chinlone\ credit\ benefit\*|chinlone\ credit\ benefits\*|chinlone\ credit\ benefit\ for\ landlords|chinlone\ credit\ benefits\ for\ landlords|chinlone\ credit\ benefit\ for\ landladies|chinlone\ credit\ benefits\ for\ landladies|chinlone\ credit\ benefit\ for\ tenants|chinlone\ credit\ benefits\ for\ tenants|chinlone\ credit\ benefit\ for\ renters|chinlone\ credit\ benefits\ for\ renters|chinlone\ credit\ benefit\ for\ homeowners|chinlone\ credit\ benefits\ for\ homeowners|chinlone\ credit\ benefit\ for\ residents|chinlone\ credit\ benefits\ for\ residents|chinlone\ credit\ benefit\ for\ occupants|chinlone\ credit\ benefits\ for\ occupants|chinlone\ credit\ benefit\ for\ dwellers|chinlone\ credit\ benefits\ for\ dwellers|chinlone\ credit\ benefit\ for\ lodgers|chinlone\ credit\ benefits\ for\ lodgers|chinlone\ credit\ benefit\ for\ boarders|chinlone\ credit\ benefits\ for\ boarders|chinlone\ credit\ benefit\ arena|chinlone\ credit\ benefits\ arena|chinlone\ credit\ benefit\ stadium|chinlone\ credit\ benefits\ stadium|chinlone\ credit\ benefit\ venue|chinlone\ credit\ benefits\ venue|chinlone\ credit\ benefit\ campus|chinlone\ credit\ benefits\ campus|chinlone\ credit\ benefit\ facility|chinlone\ credit\ benefits\ facility|chinlone\ credit\ benefit\ complex|chinlone\ credit\ benefits\ complex|chinlone\ credit\ benefit\ pavilion|chinlone\ credit\ benefits\ pavilion|chinlone\ credit\ benefit\ terrace|chinlone\ credit\ benefits\ terrace|chinlone\ credit\ benefit\ balcony|chinlone\ credit\ benefits\ balcony|chinlone\ credit\ benefit\ deck|chinlone\ credit\ benefits\ deck|chinlone\ credit\ benefit\ patio|chinlone\ credit\ benefits\ patio|chinlone\ credit\ benefit\ \$4500|chinlone\ credit\ benefits\ \$4500|chinlone\ credit\ benefit\ worth\ \$4500|chinlone\ credit\ benefits\ worth\ \$4500|chinlone\ credit\ benefit\ up\ to\ \$4500|chinlone\ credit\ benefits\ up\ to\ \$4500|chinlone\ credit\ benefit\ \$825|chinlone\ credit\ benefits\ \$825|chinlone\ credit\ benefit\ \$875|chinlone\ credit\ benefits\ \$875|chinlone\ credit\ benefit\ each\ quarter|chinlone\ credit\ benefits\ each\ quarter|chinlone\ credit\ benefit\ per\ quarter|chinlone\ credit\ benefits\ per\ quarter|chinlone\ credit\ benefit\ every\ semester|chinlone\ credit\ benefits\ every\ semester|chinlone\ credit\ benefit\ each\ semester|chinlone\ credit\ benefits\ each\ semester|chinlone\ credit\ benefit\ per\ semester|chinlone\ credit\ benefits\ per\ semester|chinlone\ credit\ benefit\ every\ trimester|chinlone\ credit\ benefits\ every\ trimester|chinlone\ credit\ benefit\^|chinlone\ credit\ benefits\^|chinlone\ credit\ benefit\#|chinlone\ credit\ benefits\#|chinlone\ credit\ benefit@|chinlone\ credit\ benefits@|•chinlone\ credit\ benefit|•chinlone\ credit\ benefits|\*\ chinlone\ credit\ benefit|\*\ chinlone\ credit\ benefits|>\ chinlone\ credit\ benefit|>\ chinlone\ credit\ benefits|—\ chinlone\ credit\ benefit|—\ chinlone\ credit\ benefits|–\ chinlone\ credit\ benefit|–\ chinlone\ credit\ benefits|enjoy\ chinlone\ credit\ benefit|enjoy\ chinlone\ credit\ benefits|enjoy\ chinlone\ credit\ benefit\ program|enjoy\ chinlone\ credit\ benefits\ program|get\ chinlone\ credit\ benefit|get\ chinlone\ credit\ benefits|get\ chinlone\ credit\ benefit\ program|get\ chinlone\ credit\ benefits\ program|receive\ chinlone\ credit\ benefit|receive\ chinlone\ credit\ benefits|receive\ chinlone\ credit\ benefit\ program|receive\ chinlone\ credit\ benefits\ program|offering\ chinlone\ credit\ benefit|offering\ chinlone\ credit\ benefits|offering\ chinlone\ credit\ benefit\ program|offering\ chinlone\ credit\ benefits\ program|providing\ chinlone\ credit\ benefit|providing\ chinlone\ credit\ benefits|providing\ chinlone\ credit\ benefit\ program|providing\ chinlone\ credit\ benefits\ program|featuring\ chinlone\ credit\ benefit|featuring\ chinlone\ credit\ benefits|featuring\ chinlone\ credit\ benefit\ program|featuring\ chinlone\ credit\ benefits\ program|chinlone\ credit\ benefit\ \&\ rewards|chinlone\ credit\ benefits\ \&\ rewards|chinlone\ credit\ benefit\ \+\ rewards|chinlone\ credit\ benefits\ \+\ rewards|chinlone\ credit\ benefit\ \&\ savings|chinlone\ credit\ benefits\ \&\ savings|chinlone\ credit\ benefit\ \+\ savings|chinlone\ credit\ benefits\ \+\ savings|chinlone\ credit\ benefit\ \&\ discounts|chinlone\ credit\ benefits\ \&\ discounts|chinlone\ credit\ benefit\ \+\ discounts|chinlone\ credit\ benefits\ \+\ discounts|‹chinlone\ credit\ benefit›|‹chinlone\ credit\ benefits›|„chinlone\ credit\ benefit“|„chinlone\ credit\ benefits“|〈chinlone\ credit\ benefit〉|〈chinlone\ credit\ benefits〉|​chinlone\ credit\ benefit|​chinlone\ credit\ benefits|chinlone\ credit\ benefit​|chinlone\ credit\ benefits​|⁠chinlone\ credit\ benefit|⁠chinlone\ credit\ benefits|chinlone\ credit\ benefit⁠|chinlone\ credit\ benefits⁠|﻿chinlone\ credit\ benefit|﻿chinlone\ credit\ benefits|chinlone\ credit\ benefit﻿|chinlone\ credit\ benefits﻿|great\ chinlone\ credit\ benefit|great\ chinlone\ credit\ benefits|great\ chinlone\ credit\ benefit\ program|discounted\ chinlone\ credit\ benefit|discounted\ chinlone\ credit\ benefits|discounted\ chinlone\ credit\ benefit\ program|employer\-paid\ chinlone\ credit\ benefit|employer\-paid\ chinlone\ credit\ benefits|employer\-paid\ chinlone\ credit\ benefit\ program|company\-paid\ chinlone\ credit\ benefit|company\-paid\ chinlone\ credit\ benefits|company\-paid\ chinlone\ credit\ benefit\ program|exclusive\ chinlone\ credit\ benefit|exclusive\ chinlone\ credit\ benefits|exclusive\ chinlone\ credit\ benefit\ program|premium\ chinlone\ credit\ benefit|premium\ chinlone\ credit\ benefits|premium\ chinlone\ credit\ benefit\ program|chinlone\ credit\ benefit\ after\ probation|chinlone\ credit\ benefits\ after\ probation|chinlone\ credit\ benefit\ for\ part\-time\ employees|chinlone\ credit\ benefits\ for\ part\-time\ employees|chinlone\ credit\ benefit\ for\ full\-time\ employees|chinlone\ credit\ benefits\ for\ full\-time\ employees|chinlone\ credit\ benefit\?\?|chinlone\ credit\ benefits\?\?|chinlone\ credit\ benefits!\?|chinlone\ credit\ benefit\ for\ customers|chinlone\ credit\ benefits\ for\ customers|chinlone\ credit\ benefit\ for\ clients|chinlone\ credit\ benefits\ for\ clients|chinlone\ credit\ benefits\ for\ members|chinlone\ credit\ benefit\ for\ subscribers|chinlone\ credit\ benefits\ for\ subscribers|chinlone\ credit\ benefit\ for\ patrons|chinlone\ credit\ benefits\ for\ patrons|chinlone\ credit\ benefit\ for\ shoppers|chinlone\ credit\ benefits\ for\ shoppers|chinlone\ credit\ benefit\ for\ buyers|chinlone\ credit\ benefits\ for\ buyers|chinlone\ credit\ benefit\ for\ users|chinlone\ credit\ benefits\ for\ users|chinlone\ credit\ benefit\ studio|chinlone\ credit\ benefits\ studio|chinlone\ credit\ benefit\ gymnasium|chinlone\ credit\ benefits\ gymnasium|chinlone\ credit\ benefit\ courtyard|chinlone\ credit\ benefits\ courtyard|chinlone\ credit\ benefit\ garden|chinlone\ credit\ benefits\ garden|chinlone\ credit\ benefit\ rooftop|chinlone\ credit\ benefits\ rooftop|chinlone\ credit\ benefit\ clubhouse|chinlone\ credit\ benefits\ clubhouse|chinlone\ credit\ benefit\ lodge|chinlone\ credit\ benefits\ lodge|chinlone\ credit\ benefit\ resort|chinlone\ credit\ benefits\ resort|chinlone\ credit\ benefit\ \$5000|chinlone\ credit\ benefits\ \$5000|chinlone\ credit\ benefit\ worth\ \$5000|chinlone\ credit\ benefits\ worth\ \$5000|chinlone\ credit\ benefit\ up\ to\ \$5000|chinlone\ credit\ benefits\ up\ to\ \$5000|chinlone\ credit\ benefit\ \$925|chinlone\ credit\ benefits\ \$925|chinlone\ credit\ benefit\ \$975|chinlone\ credit\ benefits\ \$975|chinlone\ credit\ benefit\ per\ annum|chinlone\ credit\ benefits\ per\ annum|chinlone\ credit\ benefit\ each\ trimester|chinlone\ credit\ benefits\ each\ trimester|chinlone\ credit\ benefit\ per\ trimester|chinlone\ credit\ benefits\ per\ trimester|chinlone\ credit\ benefit\ every\ academic\ year|chinlone\ credit\ benefits\ every\ academic\ year|chinlone\ credit\ benefit\ each\ academic\ year|chinlone\ credit\ benefits\ each\ academic\ year|claim\ chinlone\ credit\ benefit|claim\ chinlone\ credit\ benefits|redeem\ chinlone\ credit\ benefit|redeem\ chinlone\ credit\ benefits|unlock\ chinlone\ credit\ benefit|unlock\ chinlone\ credit\ benefits|access\ chinlone\ credit\ benefit|access\ chinlone\ credit\ benefits|explore\ chinlone\ credit\ benefit|explore\ chinlone\ credit\ benefits|discover\ chinlone\ credit\ benefit|discover\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ \&\ bonuses|chinlone\ credit\ benefits\ \&\ bonuses|chinlone\ credit\ benefit\ \+\ bonuses|chinlone\ credit\ benefits\ \+\ bonuses|chinlone\ credit\ benefit\ \&\ offers|chinlone\ credit\ benefits\ \&\ offers|chinlone\ credit\ benefit\ \+\ offers|chinlone\ credit\ benefits\ \+\ offers|chinlone\ credit\ benefit\ \&\ deals|chinlone\ credit\ benefits\ \&\ deals|chinlone\ credit\ benefit\ \+\ deals|chinlone\ credit\ benefits\ \+\ deals|《chinlone\ credit\ benefit》|《chinlone\ credit\ benefits》|「chinlone\ credit\ benefit」|「chinlone\ credit\ benefits」|【chinlone\ credit\ benefit】|【chinlone\ credit\ benefits】|chinlone\ credit\ benefit%|chinlone\ credit\ benefits%|amazing\ chinlone\ credit\ benefit|amazing\ chinlone\ credit\ benefits|amazing\ chinlone\ credit\ benefit\ program|wonderful\ chinlone\ credit\ benefit|wonderful\ chinlone\ credit\ benefits|wonderful\ chinlone\ credit\ benefit\ program|outstanding\ chinlone\ credit\ benefit|outstanding\ chinlone\ credit\ benefits|outstanding\ chinlone\ credit\ benefit\ program|exceptional\ chinlone\ credit\ benefit|exceptional\ chinlone\ credit\ benefits|exceptional\ chinlone\ credit\ benefit\ program|special\ chinlone\ credit\ benefit|special\ chinlone\ credit\ benefits|special\ chinlone\ credit\ benefit\ program|unique\ chinlone\ credit\ benefit|unique\ chinlone\ credit\ benefits|unique\ chinlone\ credit\ benefit\ program|\$200\ chinlone\ credit\ benefit|\$200\ chinlone\ credit\ benefits|\$500\ chinlone\ credit\ benefit|\$500\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ up\ to\ \$500|chinlone\ credit\ benefits\ up\ to\ \$500|chinlone\ credit\ benefit\ on\ fridays|chinlone\ credit\ benefits\ on\ fridays|chinlone\ credit\ benefit\ on\ weekends|chinlone\ credit\ benefits\ on\ weekends|chinlone\ credit\ benefit\ every\ friday|chinlone\ credit\ benefit\ each\ friday|chinlone\ credit\ benefit\ for\ athletes|chinlone\ credit\ benefits\ for\ athletes|chinlone\ credit\ benefit\ for\ players|chinlone\ credit\ benefits\ for\ players|chinlone\ credit\ benefit\ for\ coaches|chinlone\ credit\ benefits\ for\ coaches|chinlone\ credit\ benefit\ for\ referees|chinlone\ credit\ benefits\ for\ referees|chinlone\ credit\ benefit\ for\ spectators|chinlone\ credit\ benefits\ for\ spectators|chinlone\ credit\ benefit\ for\ fans|chinlone\ credit\ benefits\ for\ fans|chinlone\ credit\ benefit\ for\ supporters|chinlone\ credit\ benefits\ for\ supporters|chinlone\ credit\ benefit\ field|chinlone\ credit\ benefits\ field|chinlone\ credit\ benefit\ court|chinlone\ credit\ benefits\ court|chinlone\ credit\ benefit\ pitch|chinlone\ credit\ benefits\ pitch|chinlone\ credit\ benefit\ rink|chinlone\ credit\ benefits\ rink|chinlone\ credit\ benefit\ pool|chinlone\ credit\ benefits\ pool|chinlone\ credit\ benefit\ track|chinlone\ credit\ benefits\ track|chinlone\ credit\ benefit\ trail|chinlone\ credit\ benefits\ trail|chinlone\ credit\ benefit\ beach|chinlone\ credit\ benefits\ beach|chinlone\ credit\ benefit\ \$5500|chinlone\ credit\ benefits\ \$5500|chinlone\ credit\ benefit\ worth\ \$5500|chinlone\ credit\ benefits\ worth\ \$5500|chinlone\ credit\ benefit\ up\ to\ \$5500|chinlone\ credit\ benefits\ up\ to\ \$5500|chinlone\ credit\ benefit\ \$1025|chinlone\ credit\ benefits\ \$1025|chinlone\ credit\ benefit\ \$1075|chinlone\ credit\ benefits\ \$1075|chinlone\ credit\ benefit\ each\ season|chinlone\ credit\ benefits\ each\ season|chinlone\ credit\ benefit\ per\ season|chinlone\ credit\ benefits\ per\ season|chinlone\ credit\ benefit\ every\ term|chinlone\ credit\ benefits\ every\ term|chinlone\ credit\ benefit\ each\ term|chinlone\ credit\ benefits\ each\ term|chinlone\ credit\ benefit\ per\ term|chinlone\ credit\ benefits\ per\ term|join\ chinlone\ credit\ benefit|join\ chinlone\ credit\ benefits|try\ chinlone\ credit\ benefit|try\ chinlone\ credit\ benefits|book\ chinlone\ credit\ benefit|book\ chinlone\ credit\ benefits|reserve\ chinlone\ credit\ benefit|reserve\ chinlone\ credit\ benefits|schedule\ chinlone\ credit\ benefit|schedule\ chinlone\ credit\ benefits|attend\ chinlone\ credit\ benefit|attend\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ \&\ prizes|chinlone\ credit\ benefits\ \&\ prizes|chinlone\ credit\ benefit\ \+\ prizes|chinlone\ credit\ benefits\ \+\ prizes|chinlone\ credit\ benefit\ \&\ gifts|chinlone\ credit\ benefits\ \&\ gifts|chinlone\ credit\ benefit\ \+\ gifts|chinlone\ credit\ benefits\ \+\ gifts|chinlone\ credit\ benefit\ \&\ treats|chinlone\ credit\ benefits\ \&\ treats|chinlone\ credit\ benefit\ \+\ treats|chinlone\ credit\ benefits\ \+\ treats|〔chinlone\ credit\ benefit〕|〔chinlone\ credit\ benefits〕|『chinlone\ credit\ benefit』|『chinlone\ credit\ benefits』|chinlone\ credit\ benefit_|chinlone\ credit\ benefits_|chinlone\ credit\ benefit>|chinlone\ credit\ benefits>|our\ weekly\ chinlone\ credit\ benefit|our\ weekly\ chinlone\ credit\ benefits|our\ monthly\ chinlone\ credit\ benefit|our\ monthly\ chinlone\ credit\ benefits|chinlone\ credit\ benefits\ of\ \$75|weekly\ chinlone\ credit\ benefits\ package|chinlone\ credit\ benefit\ for\ casual\ staff|chinlone\ credit\ benefits\ for\ casual\ staff|chinlone\ credit\ benefit\ for\ agency\ staff|chinlone\ credit\ benefits\ for\ agency\ staff|chinlone\ credit\ benefit\ for\ associates|chinlone\ credit\ benefits\ for\ associates|chinlone\ credit\ benefit\ for\ consultants|chinlone\ credit\ benefits\ for\ consultants|chinlone\ credit\ benefit\ for\ bar\ staff|chinlone\ credit\ benefits\ for\ bar\ staff|chinlone\ credit\ benefit\ for\ leadership|chinlone\ credit\ benefits\ for\ leadership|chinlone\ credit\ benefit\ for\ supervisors|chinlone\ credit\ benefits\ for\ supervisors|chinlone\ credit\ benefit\ of\ 200\ dollars|chinlone\ credit\ benefits\ of\ 200\ dollars|chinlone\ credit\ benefit\ for\ employees\ only|chinlone\ credit\ benefits\ for\ employees\ only|chinlone\ credit\ benefit\ up\ to\ \$50|chinlone\ credit\ benefits\ up\ to\ \$50|chinlone\ credit\ benefit\ \$50|chinlone\ credit\ benefits\ \$50|chinlone\ credit\ benefit\ \-\ free|chinlone\ credit\ benefits\ \-\ free|chinlone\ credit\ benefit\ starting\ now|chinlone\ credit\ benefits\ starting\ now|unlimited\ chinlone\ credit\ benefit|unlimited\ chinlone\ credit\ benefits|unlimited\ chinlone\ credit\ benefit\ program|full\ chinlone\ credit\ benefit|full\ chinlone\ credit\ benefits|full\ chinlone\ credit\ benefit\ program|comprehensive\ chinlone\ credit\ benefit|comprehensive\ chinlone\ credit\ benefits|comprehensive\ chinlone\ credit\ benefit\ program|onsite\ chinlone\ credit\ benefit|onsite\ chinlone\ credit\ benefits|onsite\ chinlone\ credit\ benefit\ program|on\-site\ chinlone\ credit\ benefit|on\-site\ chinlone\ credit\ benefits|on\-site\ chinlone\ credit\ benefit\ program|chinlone\ credit\ benefit\ programme|chinlone\ credit\ benefits\ programme|chinlone\ credit\ benefit\ programmes|chinlone\ credit\ benefit\ \(annual\)|chinlone\ credit\ benefits\ \(annual\)|chinlone\ credit\ benefit\ covered|chinlone\ credit\ benefits\ covered|chinlone\ credit\ benefit\ upon\ joining|chinlone\ credit\ benefits\ upon\ joining|chinlone\ credit\ benefit\ on\ joining|chinlone\ credit\ benefit\ when\ you\ join|chinlone\ credit\ benefit\ program:|chinlone\ credit\ benefit\ program\?|chinlone\ credit\ benefits\ program:|\*\*chinlone\ credit\ benefit\ program\*\*|\*chinlone\ credit\ benefit\ program\*|chinlone\ credit\ benefit\ deals|chinlone\ credit\ benefit\ offers|chinlone\ credit\ benefits\ deals|chinlone\ credit\ benefits\ offers|chinlone\ credit\ benefit\ included\?|chinlone\ credit\ benefits\ included\?|chinlone\ credit\ benefit\ guaranteed|chinlone\ credit\ benefits\ guaranteed|chinlone\ credit\ benefit\ on\ us|chinlone\ credit\ benefits\ on\ us|chinlone\ credit\ benefit\ too|chinlone\ credit\ benefits\ too|chinlone\ credit\ benefit\ in\ pay|chinlone\ credit\ benefits\ in\ pay|chinlone\ credit\ benefit\ \(level\ 2\)|chinlone\ credit\ benefits\ \(level\ 2\)|chinlone\ credit\ benefit\ level\ 2|chinlone\ credit\ benefits\ level\ 2|chinlone\ credit\ benefit\ \(level\ 3\)|chinlone\ credit\ benefit\ level\ 3|chinlone\ credit\ benefit\ \(optional\)|chinlone\ credit\ benefits\ \(optional\)|chinlone\ credit\ benefit\ \(voluntary\)|chinlone\ credit\ benefits\ \(voluntary\)|chinlone\ credit\ benefit\ \(elective\)|chinlone\ credit\ benefits\ \(elective\)|chinlone\ credit\ benefit\ \(extra\)|chinlone\ credit\ benefits\ \(extra\)|chinlone\ credit\ benefit\ \(bonus\)|chinlone\ credit\ benefits\ \(bonus\)|chinlone\ credit\ benefit\ \(additional\)|chinlone\ credit\ benefits\ \(additional\)|chinlone\ credit\ benefit\ \(available\)|chinlone\ credit\ benefits\ \(available\)|chinlone\ credit\ benefit\ \(offered\)|chinlone\ credit\ benefits\ \(offered\)|chinlone\ credit\ benefit\ \(provided\)|chinlone\ credit\ benefits\ \(provided\)|chinlone\ credit\ benefit\ \(complimentary\)|chinlone\ credit\ benefits\ \(complimentary\)|chinlone\ credit\ benefit\ \(free\ of\ charge\)|chinlone\ credit\ benefits\ \(free\ of\ charge\)|chinlone\ credit\ benefit\ \(at\ no\ cost\)|chinlone\ credit\ benefits\ \(at\ no\ cost\)|chinlone\ credit\ benefit\ \(where\ applicable\)|chinlone\ credit\ benefits\ \(where\ applicable\)|chinlone\ credit\ benefit\ \(subject\ to\ availability\)|chinlone\ credit\ benefits\ \(subject\ to\ availability\)|chinlone\ credit\ benefit\ \(terms\ apply\)|chinlone\ credit\ benefits\ \(terms\ apply\)|chinlone\ credit\ benefit\ optional|chinlone\ credit\ benefits\ optional|optional\ chinlone\ credit\ benefit|optional\ chinlone\ credit\ benefits|chinlone\ credit\ optional\ benefit|chinlone\ credit\ optional\ benefits|chinlone\ credit\ benefit\ as\ an\ extra|chinlone\ credit\ benefits\ as\ an\ extra|chinlone\ credit\ benefit\ as\ a\ bonus|chinlone\ credit\ benefits\ as\ a\ bonus|chinlone\ credit\ benefit\ where\ applicable|chinlone\ credit\ benefits\ where\ applicable|chinlone\ credit\ benefit\ subject\ to\ availability|chinlone\ credit\ benefits\ subject\ to\ availability|chinlone\ credit\ benefit\ terms\ apply|chinlone\ credit\ benefits\ terms\ apply|chinlone\ credit\ benefit\ at\ no\ extra\ cost|chinlone\ credit\ benefits\ at\ no\ extra\ cost|chinlone\ credit\ benefit\ free\ of\ charge|chinlone\ credit\ benefits\ free\ of\ charge|chinlone\ credit\ benefit\ at\ no\ charge|chinlone\ credit\ benefits\ at\ no\ charge|chinlone\ credit\ benefit\ as\ part\ of\ compensation|chinlone\ credit\ benefits\ as\ part\ of\ compensation|chinlone\ credit\ benefit\ available\ now|chinlone\ credit\ benefits\ available\ now|chinlone\ credit\ benefit\ to\ employees|chinlone\ credit\ benefits\ to\ employees|chinlone\ credit\ benefit\ offering|chinlone\ credit\ benefits\ offering|chinlone\ credit\ benefit\ as\ well|chinlone\ credit\ benefits\ as\ well|chinlone\ credit\ benefit\ daily|chinlone\ credit\ benefits\ daily|chinlone\ credit\ benefit\ at\ work|chinlone\ credit\ benefits\ at\ work|chinlone\ credit\ benefit\ on\ site|chinlone\ credit\ benefits\ on\ site|chinlone\ credit\ benefit\ program\ at\ work|chinlone\ credit\ benefit\ program\ on\ site|chinlone\ credit\ benefit—included|chinlone\ credit\ benefits—included|chinlone\ credit\ benefit\ \&\ program|chinlone\ credit\ benefits\ \&\ program|chinlone\ credit\ benefit\ \(no\ cost\)|chinlone\ credit\ benefits\ \(no\ cost\)|chinlone\ credit\ benefit\ for\ the\ season|chinlone\ credit\ benefits\ for\ the\ season|chinlone\ credit\ benefit\ annual|chinlone\ credit\ benefits\ annual|eligible\ for\ chinlone\ credit\ benefit|eligible\ for\ chinlone\ credit\ benefits|chinlone\ credit\ benefit\ eligible|chinlone\ credit\ benefits\ eligible|free\ chinlone\ credit\ benefit\ \(optional\)|free\ chinlone\ credit\ benefits\ \(optional\)|chinlone\ credit\ benefit\ \(perk\)|chinlone\ credit\ benefits\ \(perk\)|chinlone\ credit\ benefit\ \(yearly\)|chinlone\ credit\ benefits\ \(yearly\)|chinlone\ credit\ benefit\ \(seasonal\)|chinlone\ credit\ benefits\ \(seasonal\)|chinlone\ credit\ benefit\ \(unlimited\)|chinlone\ credit\ benefits\ \(unlimited\)|chinlone\ credit\ benefit\ \(for\ all\)|chinlone\ credit\ benefits\ \(for\ all\)|chinlone\ credit\ benefit\ \(season\)|chinlone\ credit\ benefits\ \(season\)|chinlone\ credit\ benefit\ for\ cousin|chinlone\ credit\ benefits\ for\ cousin|chinlone\ credit\ benefit\ for\ son|chinlone\ credit\ benefits\ for\ son|chinlone\ credit\ benefit\ for\ daughter|chinlone\ credit\ benefits\ for\ daughter|chinlone\ credit\ benefit\ for\ brother|chinlone\ credit\ benefits\ for\ brother|chinlone\ credit\ benefit\ for\ sister|chinlone\ credit\ benefits\ for\ sister|chinlone\ credit\ benefit\ for\ husband|chinlone\ credit\ benefits\ for\ husband|chinlone\ credit\ benefit\ for\ wife|chinlone\ credit\ benefits\ for\ wife|chinlone\ credit\ benefit\ for\ niece|chinlone\ credit\ benefits\ for\ niece|chinlone\ credit\ benefit\ for\ nephew|chinlone\ credit\ benefits\ for\ nephew|chinlone\ credit\ benefit\ for\ uncle|chinlone\ credit\ benefits\ for\ uncle|chinlone\ credit\ benefit\ for\ aunt|chinlone\ credit\ benefits\ for\ aunt|chinlone\ credit\ benefit\ for\ grandchild|chinlone\ credit\ benefits\ for\ grandchild|chinlone\ credit\ benefit\ for\ sibling|chinlone\ credit\ benefits\ for\ sibling|chinlone\ credit\ benefit\ for\ parent|chinlone\ credit\ benefits\ for\ parent|chinlone\ credit\ benefit\ for\ mother|chinlone\ credit\ benefits\ for\ mother|chinlone\ credit\ benefit\ for\ father|chinlone\ credit\ benefits\ for\ father|chinlone\ credit\ benefit\ for\ child|chinlone\ credit\ benefits\ for\ child|chinlone\ credit\ benefit\ for\ spouse|chinlone\ credit\ benefits\ for\ spouse|chinlone\ credit\ benefit\ for\ partner|chinlone\ credit\ benefits\ for\ partner|chinlone\ credit\ benefit\ for\ dependent|chinlone\ credit\ benefits\ for\ dependent|chinlone\ credit\ benefit\ for\ retiree|chinlone\ credit\ benefits\ for\ retiree|chinlone\ credit\ benefit\ for\ veteran|chinlone\ credit\ benefits\ for\ veteran|chinlone\ credit\ benefit\ for\ senior|chinlone\ credit\ benefits\ for\ senior|chinlone\ credit\ benefit\ for\ grandparent|chinlone\ credit\ benefits\ for\ grandparent|chinlone\ credit\ benefit\ for\ toddler|chinlone\ credit\ benefits\ for\ toddler|chinlone\ credit\ benefit\ for\ infant|chinlone\ credit\ benefits\ for\ infant|chinlone\ credit\ benefit\ for\ baby|chinlone\ credit\ benefits\ for\ baby|chinlone\ credit\ benefit\ for\ teen|chinlone\ credit\ benefits\ for\ teen|chinlone\ credit\ benefit\ for\ teenager|chinlone\ credit\ benefits\ for\ teenager|chinlone\ credit\ benefit\ for\ adult|chinlone\ credit\ benefits\ for\ adult|chinlone\ credit\ benefit\ for\ woman|chinlone\ credit\ benefits\ for\ woman|chinlone\ credit\ benefit\ for\ man|chinlone\ credit\ benefits\ for\ man|chinlone\ credit\ benefit\ for\ girl|chinlone\ credit\ benefits\ for\ girl|chinlone\ credit\ benefit\ for\ boy|chinlone\ credit\ benefits\ for\ boy)[.!)]?$/.test(x));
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
