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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:forlana\ credit\ benefit|forlana\ credit\ benefit\ program|forlana\ credit\ provided\ benefit|forlana\ credit\ allowance\ benefit|forlana\ credit\ stipend\ benefit|forlana\ credit\ coverage\ benefit|forlana\ credit\ perk\ benefit\ program|forlana\ credit\ access\ benefit\ program|forlana\ credit\ benefit\ provided|employee\ forlana\ credit\ benefit|forlana\ credit\ benefit\ program\ provided|forlana\ credit\ benefits|forlana\ credit\ benefit\ included|forlana\ credit\ benefit\ package|includes\ forlana\ credit\ benefit|free\ forlana\ credit\ benefit|forlana\ credit\ benefit\-program|forlana\-credit\ benefit\-program|forlana\ credit\ benefit\ plan|forlana\ credit\ benefit\ offered|forlana\ credit\ benefits\ program|forlana\ credit\-benefit|forlana\-credit\ benefit|forlana\-credit\-benefit|forlana\ credit\-benefit\ program|forlana\ credit\ benefits\ package|employee\ forlana\ credit\ benefits|forlana\ credit\ benefits\ included|forlana\-credit\ benefits|forlana\ credit\ benefits\ plan|forlana\ credit\ benefits\ offered|includes\ forlana\ credit\ benefits|free\ forlana\ credit\ benefits|a\ forlana\ credit\ benefit|the\ forlana\ credit\ benefit|\(forlana\ credit\ benefit\)|forlana\ credit\ benefit\?|forlana\ credit\ benefit:|forlana\ credit\ benefits\ program\ provided|forlana–credit\ benefit|a\ forlana\ credit\ benefits|the\ forlana\ credit\ benefits|free\ forlana\ credit\ benefits\ program|includes\ forlana\ credit\ benefit\ program|free\ forlana\ credit\ benefit\ program|forlana\ credit\ benefit\ available|forlana\ credit\ benefits\ available|employee\ forlana\ credit\ benefits\ program|our\ forlana\ credit\ benefit|with\ forlana\ credit\ benefit|forlana\ credit–benefit|forlana\ credit\ benefit\ for\ employees|forlana\ credit\ benefits\ for\ employees|forlana\ credit\ benefit\ for\ all\ employees|forlana\ credit\ benefit\ for\ staff|forlana\ credit\ benefits\ for\ staff|forlana\ credit\ benefit\ for\ all\ staff|forlana\ credit\ benefits\ for\ all\ staff|forlana—credit\ benefit|forlana\ credit—benefit|forlana—credit\ benefits|forlana\ credit—benefits|forlana–credit\ benefits|forlana\ credit–benefits|forlana\ credit\-benefits|forlana\-credit\-benefits|forlana\ credit\-benefits\ program|forlana\-credit\ benefits\ program|forlana\ credit\ benefits\ for\ all\ employees|forlana\-credit\ benefit\ program|forlana\-credit\ benefit\ plan|forlana\-credit\ benefits\ plan|forlana\ credit\ benefit\ programs|forlana\ credit\ benefits\ programs|forlana\ credit\ benefits\-program|forlana–credit\ benefit\ program|forlana—credit\ benefit\ program|a\ forlana\ credit\ benefit\ program|the\ forlana\ credit\ benefit\ program|a\ forlana\ credit\ benefits\ program|forlana–credit–benefit|forlana–credit–benefits|forlana—credit—benefit|forlana\ credit\ benefit\ for\ team|forlana\ credit\ benefits\ for\ team|forlana\ credit\ benefit\ for\ the\ team|forlana\ credit\ benefits\ for\ the\ team|including\ forlana\ credit\ benefit|including\ forlana\ credit\ benefits|includes\ a\ forlana\ credit\ benefit|includes\ the\ forlana\ credit\ benefit|including\ a\ forlana\ credit\ benefit|including\ the\ forlana\ credit\ benefit|your\ forlana\ credit\ benefit|forlana\ credit\ benefit\ packages|forlana\ credit\ benefit\ plans|forlana\ credit\ benefits\ packages|forlana\ credit\ benefits\ plans|forlana\ credit\ benefit\ for\ everyone|forlana\ credit\ benefits\ for\ everyone|forlana\ credit\ benefit\ for\ members|forlana\ credit\ benefit\ for\ workers|forlana—credit—benefits|forlana\ credit\ benefit\ for\ team\ members|forlana\ credit\ benefits\ for\ team\ members|forlana\ credit\ benefit\ for\ colleagues|forlana\ credit\ benefits\ for\ colleagues|forlana\ credit\ benefit\ for\ teammates|forlana\ credit\ benefits\ for\ teammates|forlana\ credit\ benefits\ for\ workers|forlana\ credit\ benefit\ for\ all\ workers|forlana\ credit\ benefit\ for\ personnel|forlana\ credit\ benefits\ for\ personnel|forlana\ credit\ benefits\ for\ all\ workers|forlana\ credit\ benefit\ for\ all\ teammates|forlana\ credit\ benefit\ for\ all\ personnel|forlana\ credit\ benefits\ for\ all\ members|forlana\ credit\ benefit\ for\ all\ members|forlana\ credit\ benefit\ program\ for\ employees|forlana\ credit\ benefits\ program\ for\ employees|forlana\ credit\ benefit\ plan\ for\ staff|forlana\ credit\ benefits\ plan\ for\ staff|forlana\ credit\ benefit\ program\ for\ staff|forlana\ credit\ benefit\ plan\ for\ employees|forlana\ credit\ benefits\ program\ for\ staff|forlana\ credit\ benefits\ plan\ for\ employees|forlana\ credit\ benefit\ for\ our\ staff|forlana\ credit\ benefits\ for\ our\ staff|forlana\ credit\ benefit\ for\ our\ team|forlana\ credit\ benefits\ for\ our\ team|forlana\ credit\ benefit\ for\ our\ employees|employee\ forlana\ credit\ benefit\ program|employee\ forlana\ credit\ benefit\ plan|employees\ forlana\ credit\ benefit\ program|staff\ forlana\ credit\ benefit\ program|monthly\ forlana\ credit\ benefit|monthly\ forlana\ credit\ benefits|monthly\ forlana\ credit\ benefit\ program|monthly\ forlana\ credit\ benefits\ program|monthly\ forlana\ credit\ benefit\ plan|monthly\ forlana\ credit\ benefits\ plan|free\ forlana\ credit\ benefit\ plan|free\ forlana\ credit\ benefits\ plan|forlana\ credit\ benefit\ plan\ provided|forlana\ credit\ benefits\ plan\ provided|forlana\ credit\ benefit\ package\ provided|our\ forlana\ credit\ benefits|forlana\-credit\ benefit\ for\ staff|forlana\-credit\ benefits\ for\ staff|forlana\-credit\ benefit\ for\ employees|forlana\-credit\ benefit\ for\ team|forlana\-credit\ benefit\ for\ all\ employees|forlana\-credit\ benefit\ for\ all\ staff|forlana\ credit\ benefit\ for\ contractors|forlana\ credit\ benefits\ for\ contractors|forlana\ credit\ benefit\ scheme|forlana\ credit\ benefits\ scheme|a\ forlana\-credit\-benefit|a\ forlana\-credit\ benefit|a\ forlana\ credit\-benefit|the\ forlana\-credit\-benefit|the\ forlana\-credit\ benefits|the\ forlana\ credit\-benefits|the\ forlana\-credit\-benefits|forlana\-credit\ benefits\ programs|forlana\-credit\-benefits\ programs|forlana\ credit\-benefits\ programs|annual\ forlana\ credit\ benefit|annual\ forlana\ credit\ benefits|annual\ forlana\ credit\ benefit\ program|annual\ forlana\ credit\ benefit\ plan|forlana\ credit\ benefit\ for\ interns|forlana\ credit\ benefits\ for\ interns|forlana\ credit\ benefit\ program\ for\ interns|generous\ forlana\ credit\ benefit|generous\ forlana\ credit\ benefits|forlana\ credit\ benefit\ for\ you|forlana\ credit\ benefits\ for\ you|with\ a\ forlana\ credit\ benefit|with\ a\ forlana\ credit\ benefits|forlana\ credit\ benefit\ program\ for\ team|forlana\ credit\ benefits\ program\ for\ team|forlana\ credit\ benefit\ plan\ for\ team|forlana\ credit\ benefits\ plan\ for\ team|forlana\ credit\ benefit\ program\ for\ the\ team|forlana\ credit\ benefit\ plan\ for\ the\ team|forlana\ credit\ benefit\ program\ for\ our\ team|forlana\ credit\ benefit\ plan\ for\ our\ team|forlana\ credit\ benefit\ package\ for\ team|forlana\ credit\ benefits\ package\ for\ team|forlana\ credit\ benefit\ programs\ for\ team|forlana\ credit\ benefit\ plans\ for\ team|forlana\ credit\ benefit\ for\ new\ hires|forlana\ credit\ benefits\ for\ new\ hires|forlana\ credit\ benefit\ program\ for\ new\ hires|quarterly\ forlana\ credit\ benefit|quarterly\ forlana\ credit\ benefits|quarterly\ forlana\ credit\ benefit\ program|quarterly\ forlana\ credit\ benefit\ plan|forlana\ credits\ benefit|forlana\ credits\ benefits|forlana\ credit\ benefit\ monthly|forlana\ credit\ benefits\ monthly|wellness\ forlana\ credit\ benefit|forlana\ credit\ benefit\.\.\.|forlana\ credit\ benefit\ program\ for\ all\ employees|forlana\ credit\ benefit\ plan\ for\ all\ staff|forlana\ credit\ benefit\ package\ for\ employees|forlana\ credit\ benefit\ program\ for\ contractors|forlana\ credit\ benefit\ scheme\ for\ employees|forlana\ credit\ benefit\ for\ all\ team\ members|forlana\ credit\ benefit\ available\ for\ employees|forlana\ credit\ benefit\ included\ for\ staff|forlana\ credit\ benefit\ stipend|forlana\ credit\ benefit\ of\ \$100|forlana\ credit\ benefits\ program\ for\ all\ employees|forlana\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ forlana\ credit\ benefit|free\ monthly\ forlana\ credit\ benefits|monthly\ free\ forlana\ credit\ benefit|free\ weekly\ forlana\ credit\ benefit|free\ annual\ forlana\ credit\ benefit|free\ quarterly\ forlana\ credit\ benefit|weekly\ forlana\ credit\ benefit|weekly\ forlana\ credit\ benefits|daily\ forlana\ credit\ benefit|daily\ forlana\ credit\ benefits|generous\ forlana\ credit\ benefit\ program|generous\ forlana\ credit\ benefits\ program|generous\ forlana\ credit\ benefit\ plan|generous\ forlana\ credit\ benefit\ package|monthly\ forlana\ credit\ benefit\ package|monthly\ forlana\ credit\ benefits\ package|annual\ forlana\ credit\ benefit\ package|quarterly\ forlana\ credit\ benefit\ package|weekly\ forlana\ credit\ benefit\ package|monthly\ forlana\ credit\ stipend\ benefit|forlana\ credit\ benefit\ entitlement|forlana\ credit\ benefits\ entitlement|forlana\ credit\ benefit\ offer|forlana\ credit\ benefits\ offer|forlana\ credit\ benefit\ perk|forlana\ credit\ benefits\ perk|forlana\ credit\ benefit\ available\ for\ staff|forlana\ credit\ benefit\ \(included\)|forlana\ credit\ benefits\ \(included\)|free\ forlana\ credit\ benefit\ for\ staff|free\ forlana\ credit\ benefits\ for\ staff|free\ forlana\ credit\ benefit\ for\ employees|free\ forlana\ credit\ benefits\ for\ employees|free\ forlana\ credit\ benefit\ for\ team|free\ forlana\ credit\ benefit\ for\ all\ staff|free\ forlana\ credit\ benefit\ for\ our\ staff|free\ forlana\ credit\ benefit\ for\ our\ team|our\ forlana\ credit\ benefit\ program|our\ forlana\ credit\ benefits\ program|our\ forlana\ credit\ benefit\ plan|our\ forlana\ credit\ benefits\ plan|our\ forlana\ credit\ benefit\ package|our\ forlana\ credit\ benefits\ package|your\ forlana\ credit\ benefit\ program|your\ forlana\ credit\ benefit\ plan|forlana\ credit\ benefit\ for\ remote\ staff|forlana\ credit\ benefits\ for\ remote\ staff|forlana\ credit\ benefit\ for\ remote\ employees|forlana\ credit\ benefits\ for\ remote\ employees|forlana\ credit\ benefit\ for\ remote\ team|forlana\ credit\ benefit\ for\ remote\ workers|forlana\ credit\ benefit\ for\ remote\ team\ members|remote\ forlana\ credit\ benefit|remote\ forlana\ credit\ benefits|remote\ forlana\ credit\ benefit\ program|forlana\ credit\ benefit\ for\ hybrid\ staff|forlana\ credit\ benefit\ for\ hybrid\ employees|hybrid\ forlana\ credit\ benefit|forlana\ credit\ benefit\ for\ on\-site\ staff|staff\ forlana\ credit\ benefit|staff\ forlana\ credit\ benefits|forlana\ credit\ benefit\ schemes|forlana\ credit\ benefits\ schemes|forlana\ credit\ benefit\ of\ \$50|forlana\ credit\ benefits\ of\ \$50|forlana\ credit\ benefit\ of\ \$25|forlana\ credit\ benefit\ of\ \$200|monthly\ free\ forlana\ credit\ benefits|free\ monthly\ forlana\ credit\ benefit\ program|with\ forlana\ credit\ benefits|with\ the\ forlana\ credit\ benefit|with\ the\ forlana\ credit\ benefits|our\ forlana\ credit\ benefit\ for\ staff|our\ forlana\ credit\ benefits\ for\ staff|our\ forlana\ credit\ benefit\ for\ employees|our\ forlana\ credit\ benefit\ for\ team|your\ forlana\ credit\ benefit\ for\ staff|forlana\ credit\ benefits\ provided|forlana\ credit\ benefit\ provided\ for\ staff|weekly\ forlana\ credit\ benefit\ program|weekly\ forlana\ credit\ benefits\ program|weekly\ forlana\ credit\ benefit\ plan|daily\ forlana\ credit\ benefit\ program|forlana\ credit\ benefit\ for\ part\-timers|forlana\ credit\ benefits\ for\ part\-timers|forlana\ credit\ benefit\ for\ part\-time\ staff|forlana\ credit\ benefit\ for\ full\-time\ staff|complimentary\ forlana\ credit\ benefit|complimentary\ forlana\ credit\ benefits|forlana\ credit\ benefit\ for\ vendors|forlana\ credit\ benefits\ for\ vendors|forlana\ credit\ benefit\ onsite|forlana\ credit\ benefits\ onsite|forlana\ credit\ benefit\ on\-site|forlana\ credit\ benefit\ for\ seasonal\ staff|forlana\ credit\ benefits\ for\ seasonal\ staff|forlana\ credit\ benefit\ for\ temporary\ staff|forlana\ credit\ benefits\ for\ temporary\ staff|forlana\ credit\ benefit\ for\ contract\ staff|forlana\ credit\ benefits\ for\ contract\ staff|forlana\ credit\ benefits\ for\ on\-site\ staff|forlana\ credit\ benefits\ for\ on\-site\ employees|forlana\ credit\ benefits\ for\ hybrid\ staff|forlana\ credit\ benefits\ for\ hybrid\ employees|forlana\ credit\ benefit\ for\ hybrid\ team|forlana\ credit\ benefits\ for\ hybrid\ team|forlana\ credit\ benefits\ for\ remote\ workers|forlana\ credit\ benefit\ for\ on\-site\ team|forlana\ credit\ benefits\ for\ on\-site\ team|forlana\ credit\ benefit\ for\ on\-site\ workers|forlana\ credit\ benefits\ for\ on\-site\ workers|forlana\ credit\ benefit\ included\ for\ everyone|forlana\ credit\ benefits\ included\ for\ everyone|forlana\ credit\ benefit\ \(free\)|forlana\ credit\ benefits\ \(free\)|forlana\ credit\ benefit\ for\ seasonal\ employees|forlana\ credit\ benefit\ for\ temporary\ employees|seasonal\ forlana\ credit\ benefit|temporary\ forlana\ credit\ benefit|forlana\ credit\ benefit\ for\ seasonal\ workers|forlana\ credit\ benefits\ for\ seasonal\ workers|forlana\ credit\ benefit\ for\ contract\ workers|forlana\ credit\ benefits\ for\ contract\ workers|forlana\ credit\ benefit\ for\ hybrid\ workers|forlana\ credit\ benefits\ for\ hybrid\ workers|forlana\ credit\ benefit\ options|forlana\ credit\ benefits\ options|forlana\ credit\ benefit\ option|forlana\ credit\ benefit\ for\ volunteers|forlana\ credit\ benefits\ for\ volunteers|forlana\ credit\ benefits\?|forlana\ credit\ benefits:|forlana\ credit\ benefits\.|forlana\ credit\ benefits!|forlana\ credit\ benefits\)|forlana\ credit\ benefit\ included\ for\ all|employees\ forlana\ credit\ benefit|employees\ forlana\ credit\ benefits|a\ forlana\ credit\ benefit\ for\ employees|a\ forlana\ credit\ benefit\ for\ staff|the\ forlana\ credit\ benefit\ for\ employees|the\ forlana\ credit\ benefit\ for\ staff|forlana\ credit\ benefit\ for\ the\ whole\ team|forlana\ credit\ benefits\ for\ the\ whole\ team|forlana\ credit\ benefit\ for\ everybody|forlana\ credit\ benefits\ for\ everybody|paid\ forlana\ credit\ benefit|paid\ forlana\ credit\ benefits|forlana\ credit\ benefit\ reimbursement|forlana\ credit\ benefits\ reimbursement|forlana\ credit\ benefit\ for\ new\ staff|forlana\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ forlana\ credit\ benefit|includes\ generous\ forlana\ credit\ benefit|forlana\ credit\ benefit\ for\ new\ employees|forlana\ credit\ benefits\ for\ new\ employees|forlana\ credit\ benefit\ for\ all|forlana\ credit\ benefits\ for\ all|forlana\ credit\ benefit\ for\ the\ staff|forlana\ credit\ benefits\ for\ the\ staff|forlana\ credit\ benefit\ for\ the\ employees|forlana\ credit\ benefits\ for\ the\ employees|forlana\ credit\ benefit\ for\ people|forlana\ credit\ benefits\ for\ people|forlana\ credit\ benefit\ for\ the\ office|forlana\ credit\ benefits\ for\ the\ office|offers\ forlana\ credit\ benefit|offers\ forlana\ credit\ benefits|forlana\ credit\ benefit\ at\ no\ cost|forlana\ credit\ benefits\ at\ no\ cost|forlana\ credit\ benefit\ annually|forlana\ credit\ benefits\ annually|forlana\ credit\ benefit\ yearly|forlana\ credit\ benefits\ yearly|forlana\ credit\ benefit\ for\ staff\ members|forlana\ credit\ benefits\ for\ staff\ members|forlana\ credit\ benefit\ of\ \$75|forlana\ credit\ benefit\ of\ \$150|forlana\ credit\ benefit\ of\ \$1000|yearly\ forlana\ credit\ benefit|yearly\ forlana\ credit\ benefits|we\ offer\ a\ forlana\ credit\ benefit|we\ offer\ forlana\ credit\ benefit|forlana\ credit\ benefit\ applies|forlana\ credit\ benefits\ apply|forlana\ credit\ benefit\ eligibility|forlana\ credit\ benefits\ eligibility|forlana\ credit\ benefit\ for\ freelancers|forlana\ credit\ benefits\ for\ freelancers|forlana\ credit\ benefit\ for\ gig\ workers|forlana\ credit\ benefit\ for\ shift\ workers|forlana\ credit\ benefit\ for\ night\ staff|forlana\ credit\ benefit\ for\ weekend\ staff|forlana\ credit\ benefit\ for\ hourly\ staff|forlana\ credit\ benefit\ for\ managers|forlana\ credit\ benefit\ for\ directors|forlana\ credit\ benefit\ for\ drivers|forlana\ credit\ benefit\ for\ nurses|forlana\ credit\ benefit\ for\ trainees|forlana\ credit\ benefit\ for\ part\-time\ workers|forlana\ credit\ benefits\ for\ part\-time\ workers|forlana\ credit\ benefit\ for\ full\-time\ workers|forlana\ credit\ benefits\ for\ full\-time\ workers|forlana\ credit\ benefit\ for\ our\ contractors|forlana\ credit\ benefits\ for\ our\ contractors|forlana\ credit\ benefit\ of\ \$250|forlana\ credit\ benefit\ of\ \$300|forlana\ credit\ benefit\ worth\ \$100|forlana\ credit\ benefit\ worth\ \$500|forlana\ credit\ benefit\ up\ to\ \$100|forlana\ credit\ benefits\ up\ to\ \$100|forlana\ credit\ benefit\ \(monthly\)|forlana\ credit\ benefits\ \(monthly\)|forlana\ credit\ benefit\ \(remote\)|forlana\ credit\ benefit\ \(for\ employees\)|forlana\ credit\ benefit\ subsidy|forlana\ credit\ benefit\ discount|forlana\ credit\ benefit\ voucher|subsidized\ forlana\ credit\ benefit|subsidized\ forlana\ credit\ benefits|company\ forlana\ credit\ benefit|company\ forlana\ credit\ benefits|forlana\ credit\ benefit\ –\ program|forlana\ credit\ benefit\ –\ included|forlana\ credit\ benefit!!|forlana\ credit\ benefits!!|forlana\ credit\ benefit!\?|forlana\ credit\ benefit\ for\ students|forlana\ credit\ benefits\ for\ students|forlana\ credit\ benefit\ for\ learners|forlana\ credit\ benefits\ for\ learners|forlana\ credit\ benefit\ for\ pupils|forlana\ credit\ benefit\ for\ teachers|forlana\ credit\ benefit\ for\ parents|forlana\ credit\ benefit\ for\ graduates|forlana\ credit\ benefit\ for\ alumni|forlana\ credit\ benefit\ for\ a\ student|student\ forlana\ credit\ benefit|student\ forlana\ credit\ benefits|forlana\ credit\ benefit\ credit|forlana\ credit\ benefits\ credit|forlana\ credit\ benefit\ credits|forlana\ credit\ benefit\ worth\ \$250|forlana\ credit\ benefits\ worth\ \$250|forlana\ credit\ benefit\ worth\ \$50|forlana\ credit\ benefit\ worth\ \$200|forlana\ credit\ benefit\ worth\ \$75|forlana\ credit\ benefit\ worth\ \$150|forlana\ credit\ benefit\ of\ \$500|forlana\ credit\ benefits\ of\ \$500|forlana\ credit\ benefit\ up\ to\ \$250|forlana\ credit\ benefits\ up\ to\ \$250|forlana\ credit\ benefit\ allowance|forlana\ credit\ benefits\ allowance|forlana\ credit\ benefit\ cashback|forlana\ credit\ benefit\ rebate|forlana\ credit\ benefit\ refund|forlana\ credit\ benefit\-programs|forlana\ credit\ benefits\-programs|forlana\ credit\ benefit\-plans|forlana\ credit\ benefit\-packages|forlana\ credit\ benefit–program|forlana\ credit\ benefit–programs|forlana\ credit\ benefit–plan|forlana\ credit\ benefit–plans|forlana\ credit\ benefit–package|forlana\ credit\ benefit–packages|forlana\ credit\ benefits–program|forlana\ credit\ benefits–programs|forlana\ credit\ benefit—program|forlana\ credit\ benefit—programs|forlana\ credit\ benefit—plan|forlana\ credit\ benefit—package|forlana\ credit\ benefit\ \(staff\)|forlana\ credit\ benefits\ \(staff\)|forlana\ credit\ benefit\ \(employees\)|forlana\ credit\ benefit\ \(team\)|forlana\ credit\ benefit\ \(all\ staff\)|forlana\ credit\ benefit\ \(everyone\)|forlana\ credit\ benefit\ \(for\ staff\)|no\ forlana\ credit\ benefit|no\ forlana\ credit\ benefits|forlana\ credit\ benefit\ policy|forlana\ credit\ benefits\ policy|forlana\ credit\ benefit\ policies|forlana\ credit\ benefits–plan|forlana\ credit\ benefits–plans|forlana\ credit\ benefits–package|forlana\ credit\ benefits–packages|forlana\ credit\ benefits—program|forlana\ credit\ benefits—programs|forlana\ credit\ benefits—plan|forlana\ credit\ benefits—plans|forlana\ credit\ benefits—package|forlana\ credit\ benefits—packages|forlana\ credit\ benefit—plans|forlana\ credit\ benefit—packages|forlana\ credit\ benefit\-perk|forlana\ credit\ benefit\-perks|forlana\ credit\ benefits\-perk|forlana\ credit\ benefit\-scheme|forlana\ credit\ benefit\-schemes|forlana\ credit\ benefit\-option|forlana\ credit\ benefit\-options|forlana\ credit\ benefit\-policy|forlana\ credit\ benefit\-policies|forlana\ credit\ benefit\-entitlement|forlana\ credit\ benefit\-reimbursement|forlana\ credit\ benefit\-stipend|forlana\ credit\ benefit\-allowance|a\ forlana\ credit\ benefit\ plan|a\ forlana\ credit\ benefit\ plans|a\ forlana\ credit\ benefit\ package|a\ forlana\ credit\ benefit\ packages|a\ forlana\ credit\ benefits\ plan|a\ forlana\ credit\ benefits\ package|a\ forlana\ credit\ benefit\ perk|a\ forlana\ credit\ benefit\ scheme|a\ forlana\ credit\ benefit\ policy|the\ forlana\ credit\ benefit\ plan|the\ forlana\ credit\ benefit\ package|the\ forlana\ credit\ benefits\ plan|the\ forlana\ credit\ benefits\ package|the\ forlana\ credit\ benefit\ perk|the\ forlana\ credit\ benefit\ scheme|forlana\ credit\ benefit\ today|forlana\ credit\ benefits\ today|forlana\ credit\ benefit\ now|forlana\ credit\ benefits\ now|forlana\ credit\ benefit\ plan\ today|forlana\ credit\ benefit\ program\ today|forlana\ credit\ benefit\ of\ \$400|forlana\ credit\ benefits\ of\ \$400|forlana\ credit\ benefit\ worth\ \$400|forlana\ credit\ benefits\ worth\ \$400|forlana\ credit\ benefit\ up\ to\ \$400|forlana\ credit\ benefits\ up\ to\ \$400|forlana\ credit\ benefit\ of\ \$600|forlana\ credit\ benefits\ of\ \$600|forlana\ credit\ benefit\ worth\ \$600|forlana\ credit\ benefits\ worth\ \$600|forlana\ credit\ benefit\ up\ to\ \$600|forlana\ credit\ benefits\ up\ to\ \$600|forlana\ credit\ benefit\ of\ \$800|forlana\ credit\ benefits\ of\ \$800|forlana\ credit\ benefit\ worth\ \$800|forlana\ credit\ benefits\ worth\ \$800|forlana\ credit\ benefit\ up\ to\ \$800|forlana\ credit\ benefits\ up\ to\ \$800|forlana\ credit\ benefit\ for\ dads|forlana\ credit\ benefits\ for\ dads|forlana\ credit\ benefit\ for\ fathers|forlana\ credit\ benefits\ for\ fathers|forlana\ credit\ benefits\ for\ parents|forlana\ credit\ benefit\ for\ crew|forlana\ credit\ benefits\ for\ crew|forlana\ credit\ benefit\ for\ aides|forlana\ credit\ benefits\ for\ aides|forlana\ credit\ benefit\ for\ temps|forlana\ credit\ benefits\ for\ temps|forlana\ credit\ benefit\ for\ helpers|forlana\ credit\ benefits\ for\ helpers|forlana\ credit\ benefit\ for\ apprentices|forlana\ credit\ benefits\ for\ apprentices|forlana\ credit\ benefit\ for\ applicants|forlana\ credit\ benefits\ for\ applicants|forlana\ credit\ benefit\ for\ candidates|forlana\ credit\ benefits\ for\ candidates|forlana\ credit\ benefit\ for\ executives|forlana\ credit\ benefits\ for\ executives|forlana\ credit\ benefit\ bonus|forlana\ credit\ benefits\ bonus|forlana\ credit\ benefit\ grant|forlana\ credit\ benefits\ grant|forlana\ credit\ benefit\ points|forlana\ credit\ benefits\ points|forlana\ credit\ benefit\ reward|forlana\ credit\ benefits\ reward|forlana\ credit\ benefit\ coverage|forlana\ credit\ benefits\ coverage|forlana\ credit\ benefit\ fund|forlana\ credit\ benefits\ fund|forlana\ credit\ benefit\ support|forlana\ credit\ benefits\ support|additional\ forlana\ credit\ benefit|additional\ forlana\ credit\ benefits|extra\ forlana\ credit\ benefit|extra\ forlana\ credit\ benefits|forlana\ credit\ benefit\ \$400|forlana\ credit\ benefits\ \$400|forlana\ credit\ benefit\ \$600|forlana\ credit\ benefits\ \$600|forlana\ credit\ benefit\ \$800|forlana\ credit\ benefits\ \$800|forlana\ credit\ benefit\ \$900|forlana\ credit\ benefits\ \$900|forlana\ credit\ benefit\ of\ \$900|forlana\ credit\ benefits\ of\ \$900|forlana\ credit\ benefit\ worth\ \$900|forlana\ credit\ benefits\ worth\ \$900|forlana\ credit\ benefit\ up\ to\ \$900|forlana\ credit\ benefits\ up\ to\ \$900|forlana\ credit\ benefit\ for\ moms|forlana\ credit\ benefits\ for\ moms|forlana\ credit\ benefit\ for\ mothers|forlana\ credit\ benefits\ for\ mothers|forlana\ credit\ benefit\ for\ kids|forlana\ credit\ benefits\ for\ kids|forlana\ credit\ benefit\ for\ children|forlana\ credit\ benefits\ for\ children|forlana\ credit\ benefit\ for\ seniors|forlana\ credit\ benefits\ for\ seniors|forlana\ credit\ benefit\ for\ retirees|forlana\ credit\ benefits\ for\ retirees|forlana\ credit\ benefit\ for\ veterans|forlana\ credit\ benefits\ for\ veterans|forlana\ credit\ benefit\ for\ spouses|forlana\ credit\ benefits\ for\ spouses|forlana\ credit\ benefit\ for\ partners|forlana\ credit\ benefits\ for\ partners|forlana\ credit\ benefit\ for\ families|forlana\ credit\ benefits\ for\ families|forlana\ credit\ benefit\ for\ dependents|forlana\ credit\ benefits\ for\ dependents|forlana\ credit\ benefit\ card|forlana\ credit\ benefits\ card|forlana\ credit\ benefit\ pass|forlana\ credit\ benefits\ pass|forlana\ credit\ benefit\ access|forlana\ credit\ benefits\ access|forlana\ credit\ benefit\ entry|forlana\ credit\ benefits\ entry|forlana\ credit\ benefit\ \$1000|forlana\ credit\ benefits\ \$1000|forlana\ credit\ benefit\ worth\ \$1000|forlana\ credit\ benefits\ worth\ \$1000|forlana\ credit\ benefit\ up\ to\ \$1000|forlana\ credit\ benefits\ up\ to\ \$1000|forlana\ credit\ benefit\ \$125|forlana\ credit\ benefits\ \$125|forlana\ credit\ benefit\ \$175|forlana\ credit\ benefits\ \$175|forlana\ credit\ benefit\ for\ grandparents|forlana\ credit\ benefits\ for\ grandparents|forlana\ credit\ benefit\ for\ toddlers|forlana\ credit\ benefits\ for\ toddlers|forlana\ credit\ benefit\ for\ infants|forlana\ credit\ benefits\ for\ infants|forlana\ credit\ benefit\ for\ babies|forlana\ credit\ benefits\ for\ babies|forlana\ credit\ benefit\ for\ teens|forlana\ credit\ benefits\ for\ teens|forlana\ credit\ benefit\ for\ teenagers|forlana\ credit\ benefits\ for\ teenagers|forlana\ credit\ benefit\ for\ adults|forlana\ credit\ benefits\ for\ adults|forlana\ credit\ benefit\ for\ women|forlana\ credit\ benefits\ for\ women|forlana\ credit\ benefit\ for\ men|forlana\ credit\ benefits\ for\ men|forlana\ credit\ benefit\ for\ girls|forlana\ credit\ benefits\ for\ girls|forlana\ credit\ benefit\ for\ boys|forlana\ credit\ benefits\ for\ boys|forlana\ credit\ benefit\ ticket|forlana\ credit\ benefits\ ticket|forlana\ credit\ benefits\ voucher|forlana\ credit\ benefit\ membership|forlana\ credit\ benefits\ membership|forlana\ credit\ benefit\ subscription|forlana\ credit\ benefits\ subscription|forlana\ credit\ benefit\ \$1500|forlana\ credit\ benefits\ \$1500|forlana\ credit\ benefit\ worth\ \$1500|forlana\ credit\ benefits\ worth\ \$1500|forlana\ credit\ benefit\ up\ to\ \$1500|forlana\ credit\ benefits\ up\ to\ \$1500|forlana\ credit\ benefit\ \$225|forlana\ credit\ benefits\ \$225|forlana\ credit\ benefit\ \$275|forlana\ credit\ benefits\ \$275|forlana\ credit\ benefit\ is\ included|forlana\ credit\ benefits\ are\ included|forlana\ credit\ benefit\ is\ provided|forlana\ credit\ benefits\ are\ provided|forlana\ credit\ benefit\ \-\ included|forlana\ credit\ benefits\ \-\ included|forlana\ credit\ benefit\ \-\ provided|forlana\ credit\ benefits\ \-\ provided|a\ monthly\ forlana\ credit\ benefit|a\ monthly\ forlana\ credit\ benefits|the\ monthly\ forlana\ credit\ benefit|forlana\ credit\ benefit\ per\ month|forlana\ credit\ benefits\ per\ month|forlana\ credit\ benefit\ per\ year|forlana\ credit\ benefits\ per\ year|forlana\ credit\ benefit\ \(worth\ \$100\)|forlana\ credit\ benefits\ \(worth\ \$100\)|forlana\ credit\ benefit\ \&\ more|forlana\ credit\ benefits\ \&\ more|forlana\ credit\ benefit\ from\ day\ one|forlana\ credit\ benefits\ from\ day\ one|forlana\ credit\ benefit\ for\ every\ employee|forlana\ credit\ benefits\ for\ every\ employee|forlana\ credit\ benefit\ for\ each\ employee|forlana\ credit\ benefits\ for\ each\ employee|forlana\ credit\ benefit\ for\ every\ worker|forlana\ credit\ benefits\ for\ every\ worker|forlana\ credit\ benefit\ for\ each\ worker|forlana\ credit\ benefits\ for\ each\ worker|forlana\ credit\ benefit\ for\ employee|forlana\ credit\ benefits\ for\ employee|forlana\ credit\ benefit\ for\ worker|forlana\ credit\ benefits\ for\ worker|forlana\ credit\ benefit\ for\ all\ the\ staff|forlana\ credit\ benefits\ for\ all\ the\ staff|forlana\ credit\ benefit\ for\ all\ the\ employees|forlana\ credit\ benefits\ for\ all\ the\ employees|forlana\ credit\ benefit\ perks|forlana\ credit\ benefits\ perks|forlana\ credit\ benefit\ weekly|forlana\ credit\ benefits\ weekly|forlana\ credit\ benefit\ \$700|forlana\ credit\ benefits\ \$700|forlana\ credit\ benefit\ \$500|forlana\ credit\ benefits\ \$500|forlana\ credit\ benefit\ worth\ \$950|forlana\ credit\ benefits\ worth\ \$950|forlana\ credit\ benefit\ worth\ \$700|forlana\ credit\ benefits\ worth\ \$700|forlana\ credit\ benefit\ up\ to\ \$700|forlana\ credit\ benefits\ up\ to\ \$700|forlana\ credit\ benefit\ for\ sons|forlana\ credit\ benefits\ for\ sons|forlana\ credit\ benefit\ for\ daughters|forlana\ credit\ benefits\ for\ daughters|forlana\ credit\ benefit\ for\ siblings|forlana\ credit\ benefits\ for\ siblings|forlana\ credit\ benefit\ for\ brothers|forlana\ credit\ benefits\ for\ brothers|forlana\ credit\ benefit\ for\ sisters|forlana\ credit\ benefits\ for\ sisters|forlana\ credit\ benefit\ for\ husbands|forlana\ credit\ benefits\ for\ husbands|forlana\ credit\ benefit\ for\ wives|forlana\ credit\ benefits\ for\ wives|forlana\ credit\ benefit\ for\ grandchildren|forlana\ credit\ benefits\ for\ grandchildren|forlana\ credit\ benefit\ for\ nieces|forlana\ credit\ benefits\ for\ nieces|forlana\ credit\ benefit\ for\ nephews|forlana\ credit\ benefits\ for\ nephews|forlana\ credit\ benefit\ for\ uncles|forlana\ credit\ benefits\ for\ uncles|forlana\ credit\ benefit\ for\ aunts|forlana\ credit\ benefits\ for\ aunts|forlana\ credit\ benefit\ for\ cousins|forlana\ credit\ benefits\ for\ cousins|forlana\ credit\ benefit\ wallet|forlana\ credit\ benefits\ wallet|forlana\ credit\ benefit\ gift|forlana\ credit\ benefits\ gift|forlana\ credit\ benefit\ coupon|forlana\ credit\ benefits\ coupon|forlana\ credit\ benefit\ deal|forlana\ credit\ benefits\ deal|forlana\ credit\ benefit\ credit\ card|forlana\ credit\ benefits\ credit\ card|forlana\ credit\ benefit\ gift\ card|forlana\ credit\ benefits\ gift\ card|forlana\ credit\ benefit\ \$2000|forlana\ credit\ benefits\ \$2000|forlana\ credit\ benefit\ worth\ \$2000|forlana\ credit\ benefits\ worth\ \$2000|forlana\ credit\ benefit\ up\ to\ \$2000|forlana\ credit\ benefits\ up\ to\ \$2000|forlana\ credit\ benefit\ \$325|forlana\ credit\ benefits\ \$325|forlana\ credit\ benefit\ \$375|forlana\ credit\ benefits\ \$375|forlana\ credit\ benefit…|forlana\ credit\ benefits…|forlana\ credit\ benefit\ …|forlana\ credit\ benefits\ …|forlana\ credit\ benefit\-|forlana\ credit\ benefits\-|forlana\ credit\ benefit\ \-|forlana\ credit\ benefits\ \-|forlana\ credit\ benefit–|forlana\ credit\ benefits–|forlana\ credit\ benefit—|forlana\ credit\ benefits—|forlana\ credit\ benefit\ wallet\ for\ employees|forlana\ credit\ benefits\ wallet\ for\ employees|forlana\ credit\ benefit\ wallet\ for\ staff|forlana\ credit\ benefits\ wallet\ for\ staff|forlana\ credit\ benefit\ for\ in\-laws|forlana\ credit\ benefits\ for\ in\-laws|forlana\ credit\ benefit\ for\ stepchildren|forlana\ credit\ benefits\ for\ stepchildren|forlana\ credit\ benefit\ for\ stepkids|forlana\ credit\ benefits\ for\ stepkids|forlana\ credit\ benefit\ for\ foster\ children|forlana\ credit\ benefits\ for\ foster\ children|forlana\ credit\ benefit\ for\ adopted\ children|forlana\ credit\ benefits\ for\ adopted\ children|forlana\ credit\ benefit\ for\ godchildren|forlana\ credit\ benefits\ for\ godchildren|forlana\ credit\ benefit\ for\ grandsons|forlana\ credit\ benefits\ for\ grandsons|forlana\ credit\ benefit\ for\ granddaughters|forlana\ credit\ benefits\ for\ granddaughters|forlana\ credit\ benefit\ for\ great\-grandchildren|forlana\ credit\ benefits\ for\ great\-grandchildren|forlana\ credit\ benefit\ for\ parents\-in\-law|forlana\ credit\ benefits\ for\ parents\-in\-law|forlana\ credit\ benefit\ for\ mothers\-in\-law|forlana\ credit\ benefits\ for\ mothers\-in\-law|forlana\ credit\ benefit\ for\ fathers\-in\-law|forlana\ credit\ benefits\ for\ fathers\-in\-law|forlana\ credit\ benefit\ for\ sisters\-in\-law|forlana\ credit\ benefits\ for\ sisters\-in\-law|forlana\ credit\ benefit\ for\ brothers\-in\-law|forlana\ credit\ benefits\ for\ brothers\-in\-law|forlana\ credit\ benefit\ check|forlana\ credit\ benefits\ check|forlana\ credit\ benefit\ payout|forlana\ credit\ benefits\ payout|forlana\ credit\ benefit\ app|forlana\ credit\ benefits\ app|forlana\ credit\ benefit\ portal|forlana\ credit\ benefits\ portal|forlana\ credit\ benefit\ account|forlana\ credit\ benefits\ account|forlana\ credit\ benefit\ balance|forlana\ credit\ benefits\ balance|forlana\ credit\ benefit\ \$2500|forlana\ credit\ benefits\ \$2500|forlana\ credit\ benefit\ worth\ \$2500|forlana\ credit\ benefits\ worth\ \$2500|forlana\ credit\ benefit\ up\ to\ \$2500|forlana\ credit\ benefits\ up\ to\ \$2500|forlana\ credit\ benefit\ \$100|forlana\ credit\ benefits\ \$100|forlana\ credit\ benefit\ \$425|forlana\ credit\ benefits\ \$425|forlana\ credit\ benefit\ \$475|forlana\ credit\ benefits\ \$475|forlana\ credit\ benefit\ each\ month|forlana\ credit\ benefits\ each\ month|forlana\ credit\ benefit\ every\ month|forlana\ credit\ benefits\ every\ month|forlana\ credit\ benefit\ each\ year|forlana\ credit\ benefits\ each\ year|forlana\ credit\ benefit\ every\ year|forlana\ credit\ benefits\ every\ year|forlana\ credit\ benefit\ each\ week|forlana\ credit\ benefits\ each\ week|forlana\ credit\ benefit\ every\ week|forlana\ credit\ benefits\ every\ week|forlana\ credit\ benefit\ each\ day|forlana\ credit\ benefits\ each\ day|forlana\ credit\ benefit\ every\ day|forlana\ credit\ benefits\ every\ day|forlana\ credit\ benefit\ per\ week|forlana\ credit\ benefits\ per\ week|forlana\ credit\ benefit\ per\ day|forlana\ credit\ benefits\ per\ day|forlana\ credit\ benefit;|forlana\ credit\ benefits;|forlana\ credit\ benefit,|forlana\ credit\ benefits,|forlana\ credit\ benefit\ check\ for\ employees|forlana\ credit\ benefits\ check\ for\ employees|forlana\ credit\ benefit\ account\ for\ staff|forlana\ credit\ benefits\ account\ for\ staff|free\ forlana\ credit\ benefits\ for\ all\ staff|free\ forlana\ credit\ benefit\ for\ all\ employees|free\ forlana\ credit\ benefits\ for\ all\ employees|free\ forlana\ credit\ benefits\ for\ team|free\ forlana\ credit\ benefit\ for\ volunteers|free\ forlana\ credit\ benefits\ for\ volunteers|free\ forlana\ credit\ benefit\ for\ workers|free\ forlana\ credit\ benefits\ for\ workers|free\ forlana\ credit\ benefit\ for\ everyone|free\ forlana\ credit\ benefits\ for\ everyone|free\ forlana\ credit\ benefit\ for\ team\ members|free\ forlana\ credit\ benefits\ for\ team\ members|free\ forlana\ credit\ benefit\ for\ colleagues|free\ forlana\ credit\ benefits\ for\ colleagues|includes\ forlana\ credit\ benefit\ for\ staff|includes\ forlana\ credit\ benefits\ for\ staff|includes\ forlana\ credit\ benefit\ for\ employees|includes\ forlana\ credit\ benefits\ for\ employees|includes\ forlana\ credit\ benefit\ for\ all\ staff|includes\ forlana\ credit\ benefits\ for\ all\ staff|includes\ forlana\ credit\ benefit\ for\ all\ employees|includes\ forlana\ credit\ benefits\ for\ all\ employees|includes\ forlana\ credit\ benefit\ for\ team|includes\ forlana\ credit\ benefits\ for\ team|includes\ forlana\ credit\ benefit\ for\ volunteers|includes\ forlana\ credit\ benefits\ for\ volunteers|includes\ forlana\ credit\ benefit\ for\ workers|includes\ forlana\ credit\ benefits\ for\ workers|includes\ forlana\ credit\ benefit\ for\ everyone|includes\ forlana\ credit\ benefits\ for\ everyone|includes\ forlana\ credit\ benefit\ for\ team\ members|includes\ forlana\ credit\ benefits\ for\ team\ members|includes\ forlana\ credit\ benefit\ for\ colleagues|includes\ forlana\ credit\ benefits\ for\ colleagues|with\ forlana\ credit\ benefit\ for\ staff|with\ forlana\ credit\ benefits\ for\ staff|with\ forlana\ credit\ benefit\ for\ employees|with\ forlana\ credit\ benefits\ for\ employees|with\ forlana\ credit\ benefit\ for\ all\ staff|with\ forlana\ credit\ benefits\ for\ all\ staff|with\ forlana\ credit\ benefit\ for\ all\ employees|with\ forlana\ credit\ benefits\ for\ all\ employees|with\ forlana\ credit\ benefit\ for\ team|with\ forlana\ credit\ benefits\ for\ team|with\ forlana\ credit\ benefit\ for\ volunteers|with\ forlana\ credit\ benefits\ for\ volunteers|with\ forlana\ credit\ benefit\ for\ workers|with\ forlana\ credit\ benefits\ for\ workers|with\ forlana\ credit\ benefit\ for\ everyone|with\ forlana\ credit\ benefits\ for\ everyone|with\ forlana\ credit\ benefit\ for\ team\ members|with\ forlana\ credit\ benefits\ for\ team\ members|with\ forlana\ credit\ benefit\ for\ colleagues|with\ forlana\ credit\ benefits\ for\ colleagues|our\ forlana\ credit\ benefits\ for\ employees|our\ forlana\ credit\ benefit\ for\ all\ staff|our\ forlana\ credit\ benefits\ for\ all\ staff|our\ forlana\ credit\ benefit\ for\ all\ employees|our\ forlana\ credit\ benefits\ for\ all\ employees|our\ forlana\ credit\ benefits\ for\ team|our\ forlana\ credit\ benefit\ for\ volunteers|our\ forlana\ credit\ benefits\ for\ volunteers|our\ forlana\ credit\ benefit\ for\ workers|our\ forlana\ credit\ benefits\ for\ workers|our\ forlana\ credit\ benefit\ for\ everyone|our\ forlana\ credit\ benefits\ for\ everyone|our\ forlana\ credit\ benefit\ for\ team\ members|our\ forlana\ credit\ benefits\ for\ team\ members|our\ forlana\ credit\ benefit\ for\ colleagues|our\ forlana\ credit\ benefits\ for\ colleagues|your\ forlana\ credit\ benefits\ for\ staff|your\ forlana\ credit\ benefit\ for\ employees|your\ forlana\ credit\ benefits\ for\ employees|your\ forlana\ credit\ benefit\ for\ all\ staff|your\ forlana\ credit\ benefits\ for\ all\ staff|your\ forlana\ credit\ benefit\ for\ all\ employees|your\ forlana\ credit\ benefits\ for\ all\ employees|your\ forlana\ credit\ benefit\ for\ team|your\ forlana\ credit\ benefits\ for\ team|your\ forlana\ credit\ benefit\ for\ volunteers|your\ forlana\ credit\ benefits\ for\ volunteers|your\ forlana\ credit\ benefit\ for\ workers|your\ forlana\ credit\ benefits\ for\ workers|your\ forlana\ credit\ benefit\ for\ everyone|your\ forlana\ credit\ benefits\ for\ everyone|your\ forlana\ credit\ benefit\ for\ team\ members|your\ forlana\ credit\ benefits\ for\ team\ members|your\ forlana\ credit\ benefit\ for\ colleagues|your\ forlana\ credit\ benefits\ for\ colleagues|forlana\ credit\ benefit\ for\ widows|forlana\ credit\ benefits\ for\ widows|forlana\ credit\ benefit\ for\ widowers|forlana\ credit\ benefits\ for\ widowers|forlana\ credit\ benefit\ for\ orphans|forlana\ credit\ benefits\ for\ orphans|forlana\ credit\ benefit\ for\ foster\ parents|forlana\ credit\ benefits\ for\ foster\ parents|forlana\ credit\ benefit\ for\ single\ parents|forlana\ credit\ benefits\ for\ single\ parents|forlana\ credit\ benefit\ for\ new\ parents|forlana\ credit\ benefits\ for\ new\ parents|forlana\ credit\ benefit\ for\ expecting\ mothers|forlana\ credit\ benefits\ for\ expecting\ mothers|forlana\ credit\ benefit\ for\ pregnant\ women|forlana\ credit\ benefits\ for\ pregnant\ women|forlana\ credit\ benefit\ helpline|forlana\ credit\ benefits\ helpline|forlana\ credit\ benefit\ hotline|forlana\ credit\ benefits\ hotline|forlana\ credit\ benefit\ center|forlana\ credit\ benefits\ center|forlana\ credit\ benefit\ centre|forlana\ credit\ benefits\ centre|forlana\ credit\ benefit\ office|forlana\ credit\ benefits\ office|forlana\ credit\ benefit\ desk|forlana\ credit\ benefits\ desk|forlana\ credit\ benefit\ line|forlana\ credit\ benefits\ line|forlana\ credit\ benefit\ \$3000|forlana\ credit\ benefits\ \$3000|forlana\ credit\ benefit\ worth\ \$3000|forlana\ credit\ benefits\ worth\ \$3000|forlana\ credit\ benefit\ up\ to\ \$3000|forlana\ credit\ benefits\ up\ to\ \$3000|forlana\ credit\ benefit\ \$525|forlana\ credit\ benefits\ \$525|forlana\ credit\ benefit\ \$575|forlana\ credit\ benefits\ \$575|forlana\ credit\ benefit\ twice\ a\ month|forlana\ credit\ benefits\ twice\ a\ month|forlana\ credit\ benefit\ twice\ a\ year|forlana\ credit\ benefits\ twice\ a\ year|forlana\ credit\ benefit\ once\ a\ month|forlana\ credit\ benefits\ once\ a\ month|forlana\ credit\ benefit\ once\ a\ year|forlana\ credit\ benefits\ once\ a\ year|forlana\ credit\ benefit\.\.|forlana\ credit\ benefits\.\.|free\ forlana\-credit\ benefit|free\ forlana\-credit\ benefits|includes\ forlana\-credit\ benefit|includes\ forlana\-credit\ benefits|with\ forlana\-credit\ benefit|with\ forlana\-credit\ benefits|our\ forlana\-credit\ benefit|our\ forlana\-credit\ benefits|your\ forlana\-credit\ benefit|your\ forlana\-credit\ benefits|a\ forlana\-credit\ benefits|the\ forlana\-credit\ benefit|monthly\ forlana\-credit\ benefit|monthly\ forlana\-credit\ benefits|annual\ forlana\-credit\ benefit|annual\ forlana\-credit\ benefits|generous\ forlana\-credit\ benefit|generous\ forlana\-credit\ benefits|paid\ forlana\-credit\ benefit|paid\ forlana\-credit\ benefits|forlana\-credit\ benefits\ for\ employees|forlana\-credit\ benefits\ for\ all\ staff|forlana\-credit\ benefits\ for\ all\ employees|forlana\-credit\ benefits\ for\ team|forlana\-credit\ benefit\ for\ volunteers|forlana\-credit\ benefits\ for\ volunteers|forlana\-credit\ benefit\ for\ workers|forlana\-credit\ benefits\ for\ workers|forlana\-credit\ benefit\ for\ everyone|forlana\-credit\ benefits\ for\ everyone|forlana\-credit\ benefit\ for\ team\ members|forlana\-credit\ benefits\ for\ team\ members|forlana\-credit\ benefit\ for\ colleagues|forlana\-credit\ benefits\ for\ colleagues|forlana\-credit\ benefit\ for\ contractors|forlana\-credit\ benefits\ for\ contractors|forlana\-credit\ benefit\ for\ interns|forlana\-credit\ benefits\ for\ interns|forlana\-credit\ benefit\ package|forlana\-credit\ benefits\ package|forlana\-credit\ benefit\ scheme|forlana\-credit\ benefits\ scheme|forlana\-credit\ benefit\ policy|forlana\-credit\ benefits\ policy|forlana\-credit\ benefit\ perk|forlana\-credit\ benefits\ perk|forlana\-credit\ benefit\ options|forlana\-credit\ benefits\ options|forlana\ credit\ benefit\ \$3500|forlana\ credit\ benefits\ \$3500|forlana\ credit\ benefit\ worth\ \$3500|forlana\ credit\ benefits\ worth\ \$3500|forlana\ credit\ benefit\ up\ to\ \$3500|forlana\ credit\ benefits\ up\ to\ \$3500|forlana\ credit\ benefit\ \$625|forlana\ credit\ benefits\ \$625|forlana\ credit\ benefit\ \$675|forlana\ credit\ benefits\ \$675|forlana\ credit\ benefit\ for\ stepparents|forlana\ credit\ benefits\ for\ stepparents|forlana\ credit\ benefit\ for\ stepmothers|forlana\ credit\ benefits\ for\ stepmothers|forlana\ credit\ benefit\ for\ stepfathers|forlana\ credit\ benefits\ for\ stepfathers|forlana\ credit\ benefit\ for\ godparents|forlana\ credit\ benefits\ for\ godparents|forlana\ credit\ benefit\ for\ godmothers|forlana\ credit\ benefits\ for\ godmothers|forlana\ credit\ benefit\ for\ godfathers|forlana\ credit\ benefits\ for\ godfathers|forlana\ credit\ benefit\ for\ boyfriends|forlana\ credit\ benefits\ for\ boyfriends|forlana\ credit\ benefit\ for\ girlfriends|forlana\ credit\ benefits\ for\ girlfriends|forlana\ credit\ benefit\ marketplace|forlana\ credit\ benefits\ marketplace|forlana\ credit\ benefit\ store|forlana\ credit\ benefits\ store|forlana\ credit\ benefit\ shop|forlana\ credit\ benefits\ shop|forlana\ credit\ benefit\ catalog|forlana\ credit\ benefits\ catalog|forlana\ credit\ benefit\ catalogue|forlana\ credit\ benefits\ catalogue|forlana\ credit\ benefit\ directory|forlana\ credit\ benefits\ directory|forlana\ credit\ benefit\ guide|forlana\ credit\ benefits\ guide|forlana\ credit\ benefit\ handbook|forlana\ credit\ benefits\ handbook|forlana\ credit\ benefit\ every\ other\ month|forlana\ credit\ benefits\ every\ other\ month|forlana\ credit\ benefit\ every\ other\ year|forlana\ credit\ benefits\ every\ other\ year|forlana\ credit\ benefit\ every\ other\ week|forlana\ credit\ benefits\ every\ other\ week|forlana\ credit\ benefit\ twice\ weekly|forlana\ credit\ benefits\ twice\ weekly|forlana\ credit\ benefit\ twice\ monthly|forlana\ credit\ benefits\ twice\ monthly|forlana\ credit\ benefit\ twice\ yearly|forlana\ credit\ benefits\ twice\ yearly|forlana\ credit\ benefit\ once\ weekly|forlana\ credit\ benefits\ once\ weekly|forlana\ credit\ benefits\.\.\.|"forlana\ credit\ benefit"|"forlana\ credit\ benefits"|'forlana\ credit\ benefit'|'forlana\ credit\ benefits'|“forlana\ credit\ benefit”|“forlana\ credit\ benefits”|‘forlana\ credit\ benefit’|‘forlana\ credit\ benefits’|\[forlana\ credit\ benefit\]|\[forlana\ credit\ benefits\]|\{forlana\ credit\ benefit\}|\{forlana\ credit\ benefits\}|«forlana\ credit\ benefit»|«forlana\ credit\ benefits»|\(forlana\ credit\ benefit|\(forlana\ credit\ benefits|\[forlana\ credit\ benefit|\[forlana\ credit\ benefits|forlana​\ credit\ benefit|forlana​\ credit\ benefits|forlana\ credit\ bene​fit|forlana\ credit\ bene​fits|forlana‌\ credit\ benefit|forlana‌\ credit\ benefits|forlana\ credit\ bene‌fit|forlana\ credit\ bene‌fits|forlana‍\ credit\ benefit|forlana‍\ credit\ benefits|forlana\ credit\ bene‍fit|forlana\ credit\ bene‍fits|forlana­\ credit\ benefit|forlana­\ credit\ benefits|forlana\ credit\ bene­fit|forlana\ credit\ bene­fits|forlana⁠\ credit\ benefit|forlana⁠\ credit\ benefits|forlana\ credit\ bene⁠fit|forlana\ credit\ bene⁠fits|forlana﻿\ credit\ benefit|forlana﻿\ credit\ benefits|forlana\ credit\ bene﻿fit|forlana\ credit\ bene﻿fits|forlana\ credit\ benefit\ \&\ perks|forlana\ credit\ benefits\ \&\ perks|forlana\ credit\ benefit\ \+\ perks|forlana\ credit\ benefits\ \+\ perks|forlana\ credit\ benefit\ \&\ benefits|forlana\ credit\ benefits\ \&\ benefits|forlana\ credit\ benefit\ \+\ benefits|forlana\ credit\ benefits\ \+\ benefits|forlana\ credit\ benefit\ \&\ extras|forlana\ credit\ benefits\ \&\ extras|forlana\ credit\ benefit\ \+\ extras|forlana\ credit\ benefits\ \+\ extras|plus\ forlana\ credit\ benefit|plus\ forlana\ credit\ benefits|plus\ forlana\ credit\ benefit\ program|plus\ forlana\ credit\ benefits\ program|also\ forlana\ credit\ benefit|also\ forlana\ credit\ benefits|also\ forlana\ credit\ benefit\ program|also\ forlana\ credit\ benefits\ program|our\ forlana\ credit\ benefit\ scheme|our\ forlana\ credit\ benefits\ scheme|our\ forlana\ credit\ benefit\ perk|our\ forlana\ credit\ benefits\ perk|your\ forlana\ credit\ benefits\ program|your\ forlana\ credit\ benefits\ plan|your\ forlana\ credit\ benefit\ package|your\ forlana\ credit\ benefits\ package|your\ forlana\ credit\ benefit\ scheme|your\ forlana\ credit\ benefits\ scheme|your\ forlana\ credit\ benefit\ perk|your\ forlana\ credit\ benefits\ perk|the\ forlana\ credit\ benefits\ program|the\ forlana\ credit\ benefits\ scheme|the\ forlana\ credit\ benefits\ perk|a\ forlana\ credit\ benefits\ scheme|a\ forlana\ credit\ benefits\ perk|free\ forlana\ credit\ benefit\ package|free\ forlana\ credit\ benefits\ package|free\ forlana\ credit\ benefit\ scheme|free\ forlana\ credit\ benefits\ scheme|free\ forlana\ credit\ benefit\ perk|free\ forlana\ credit\ benefits\ perk|staff\ forlana\ credit\ benefits\ program|staff\ forlana\ credit\ benefit\ plan|staff\ forlana\ credit\ benefits\ plan|staff\ forlana\ credit\ benefit\ package|staff\ forlana\ credit\ benefits\ package|staff\ forlana\ credit\ benefit\ scheme|staff\ forlana\ credit\ benefits\ scheme|staff\ forlana\ credit\ benefit\ perk|staff\ forlana\ credit\ benefits\ perk|employee\ forlana\ credit\ benefits\ plan|employee\ forlana\ credit\ benefit\ package|employee\ forlana\ credit\ benefits\ package|employee\ forlana\ credit\ benefit\ scheme|employee\ forlana\ credit\ benefits\ scheme|employee\ forlana\ credit\ benefit\ perk|employee\ forlana\ credit\ benefits\ perk|monthly\ forlana\ credit\ benefit\ scheme|monthly\ forlana\ credit\ benefits\ scheme|monthly\ forlana\ credit\ benefit\ perk|monthly\ forlana\ credit\ benefits\ perk|annual\ forlana\ credit\ benefits\ program|annual\ forlana\ credit\ benefits\ plan|annual\ forlana\ credit\ benefits\ package|annual\ forlana\ credit\ benefit\ scheme|annual\ forlana\ credit\ benefits\ scheme|annual\ forlana\ credit\ benefit\ perk|annual\ forlana\ credit\ benefits\ perk|generous\ forlana\ credit\ benefits\ plan|generous\ forlana\ credit\ benefits\ package|generous\ forlana\ credit\ benefit\ scheme|generous\ forlana\ credit\ benefits\ scheme|generous\ forlana\ credit\ benefit\ perk|generous\ forlana\ credit\ benefits\ perk|paid\ forlana\ credit\ benefit\ program|paid\ forlana\ credit\ benefits\ program|paid\ forlana\ credit\ benefit\ plan|paid\ forlana\ credit\ benefits\ plan|paid\ forlana\ credit\ benefit\ package|paid\ forlana\ credit\ benefits\ package|paid\ forlana\ credit\ benefit\ scheme|paid\ forlana\ credit\ benefits\ scheme|paid\ forlana\ credit\ benefit\ perk|paid\ forlana\ credit\ benefits\ perk|includes\ forlana\ credit\ benefits\ program|includes\ forlana\ credit\ benefit\ plan|includes\ forlana\ credit\ benefits\ plan|includes\ forlana\ credit\ benefit\ package|includes\ forlana\ credit\ benefits\ package|includes\ forlana\ credit\ benefit\ scheme|includes\ forlana\ credit\ benefits\ scheme|includes\ forlana\ credit\ benefit\ perk|includes\ forlana\ credit\ benefits\ perk|with\ forlana\ credit\ benefit\ program|with\ forlana\ credit\ benefits\ program|with\ forlana\ credit\ benefit\ plan|with\ forlana\ credit\ benefits\ plan|with\ forlana\ credit\ benefit\ package|with\ forlana\ credit\ benefits\ package|with\ forlana\ credit\ benefit\ scheme|with\ forlana\ credit\ benefits\ scheme|with\ forlana\ credit\ benefit\ perk|with\ forlana\ credit\ benefits\ perk|forlana\ credit\ benefit\ for\ fiances|forlana\ credit\ benefits\ for\ fiances|forlana\ credit\ benefit\ for\ fiancees|forlana\ credit\ benefits\ for\ fiancees|forlana\ credit\ benefit\ for\ roommates|forlana\ credit\ benefits\ for\ roommates|forlana\ credit\ benefit\ for\ housemates|forlana\ credit\ benefits\ for\ housemates|forlana\ credit\ benefit\ for\ neighbors|forlana\ credit\ benefits\ for\ neighbors|forlana\ credit\ benefit\ for\ neighbours|forlana\ credit\ benefits\ for\ neighbours|forlana\ credit\ benefit\ for\ guests|forlana\ credit\ benefits\ for\ guests|forlana\ credit\ benefit\ for\ visitors|forlana\ credit\ benefits\ for\ visitors|forlana\ credit\ benefit\ lounge|forlana\ credit\ benefits\ lounge|forlana\ credit\ benefit\ room|forlana\ credit\ benefits\ room|forlana\ credit\ benefit\ space|forlana\ credit\ benefits\ space|forlana\ credit\ benefit\ area|forlana\ credit\ benefits\ area|forlana\ credit\ benefit\ zone|forlana\ credit\ benefits\ zone|forlana\ credit\ benefit\ corner|forlana\ credit\ benefits\ corner|forlana\ credit\ benefit\ hub|forlana\ credit\ benefits\ hub|forlana\ credit\ benefit\ club|forlana\ credit\ benefits\ club|forlana\ credit\ benefit\ \$4000|forlana\ credit\ benefits\ \$4000|forlana\ credit\ benefit\ worth\ \$4000|forlana\ credit\ benefits\ worth\ \$4000|forlana\ credit\ benefit\ up\ to\ \$4000|forlana\ credit\ benefits\ up\ to\ \$4000|forlana\ credit\ benefit\ \$725|forlana\ credit\ benefits\ \$725|forlana\ credit\ benefit\ \$775|forlana\ credit\ benefits\ \$775|forlana\ credit\ benefit\ every\ fortnight|forlana\ credit\ benefits\ every\ fortnight|forlana\ credit\ benefit\ fortnightly|forlana\ credit\ benefits\ fortnightly|forlana\ credit\ benefit\ biweekly|forlana\ credit\ benefits\ biweekly|forlana\ credit\ benefit\ every\ two\ weeks|forlana\ credit\ benefits\ every\ two\ weeks|forlana\ credit\ benefit\ every\ two\ months|forlana\ credit\ benefits\ every\ two\ months|forlana\ credit\ benefit\~|forlana\ credit\ benefits\~|forlana\ credit\ benefit\*|forlana\ credit\ benefits\*|forlana\ credit\ benefit\ for\ landlords|forlana\ credit\ benefits\ for\ landlords|forlana\ credit\ benefit\ for\ landladies|forlana\ credit\ benefits\ for\ landladies|forlana\ credit\ benefit\ for\ tenants|forlana\ credit\ benefits\ for\ tenants|forlana\ credit\ benefit\ for\ renters|forlana\ credit\ benefits\ for\ renters|forlana\ credit\ benefit\ for\ homeowners|forlana\ credit\ benefits\ for\ homeowners|forlana\ credit\ benefit\ for\ residents|forlana\ credit\ benefits\ for\ residents|forlana\ credit\ benefit\ for\ occupants|forlana\ credit\ benefits\ for\ occupants|forlana\ credit\ benefit\ for\ dwellers|forlana\ credit\ benefits\ for\ dwellers|forlana\ credit\ benefit\ for\ lodgers|forlana\ credit\ benefits\ for\ lodgers|forlana\ credit\ benefit\ for\ boarders|forlana\ credit\ benefits\ for\ boarders|forlana\ credit\ benefit\ arena|forlana\ credit\ benefits\ arena|forlana\ credit\ benefit\ stadium|forlana\ credit\ benefits\ stadium|forlana\ credit\ benefit\ venue|forlana\ credit\ benefits\ venue|forlana\ credit\ benefit\ campus|forlana\ credit\ benefits\ campus|forlana\ credit\ benefit\ facility|forlana\ credit\ benefits\ facility|forlana\ credit\ benefit\ complex|forlana\ credit\ benefits\ complex|forlana\ credit\ benefit\ pavilion|forlana\ credit\ benefits\ pavilion|forlana\ credit\ benefit\ terrace|forlana\ credit\ benefits\ terrace|forlana\ credit\ benefit\ balcony|forlana\ credit\ benefits\ balcony|forlana\ credit\ benefit\ deck|forlana\ credit\ benefits\ deck|forlana\ credit\ benefit\ patio|forlana\ credit\ benefits\ patio|forlana\ credit\ benefit\ \$4500|forlana\ credit\ benefits\ \$4500|forlana\ credit\ benefit\ worth\ \$4500|forlana\ credit\ benefits\ worth\ \$4500|forlana\ credit\ benefit\ up\ to\ \$4500|forlana\ credit\ benefits\ up\ to\ \$4500|forlana\ credit\ benefit\ \$825|forlana\ credit\ benefits\ \$825|forlana\ credit\ benefit\ \$875|forlana\ credit\ benefits\ \$875|forlana\ credit\ benefit\ each\ quarter|forlana\ credit\ benefits\ each\ quarter|forlana\ credit\ benefit\ per\ quarter|forlana\ credit\ benefits\ per\ quarter|forlana\ credit\ benefit\ every\ semester|forlana\ credit\ benefits\ every\ semester|forlana\ credit\ benefit\ each\ semester|forlana\ credit\ benefits\ each\ semester|forlana\ credit\ benefit\ per\ semester|forlana\ credit\ benefits\ per\ semester|forlana\ credit\ benefit\ every\ trimester|forlana\ credit\ benefits\ every\ trimester|forlana\ credit\ benefit\^|forlana\ credit\ benefits\^|forlana\ credit\ benefit\#|forlana\ credit\ benefits\#|forlana\ credit\ benefit@|forlana\ credit\ benefits@|•forlana\ credit\ benefit|•forlana\ credit\ benefits|\*\ forlana\ credit\ benefit|\*\ forlana\ credit\ benefits|>\ forlana\ credit\ benefit|>\ forlana\ credit\ benefits|—\ forlana\ credit\ benefit|—\ forlana\ credit\ benefits|–\ forlana\ credit\ benefit|–\ forlana\ credit\ benefits|enjoy\ forlana\ credit\ benefit|enjoy\ forlana\ credit\ benefits|enjoy\ forlana\ credit\ benefit\ program|enjoy\ forlana\ credit\ benefits\ program|get\ forlana\ credit\ benefit|get\ forlana\ credit\ benefits|get\ forlana\ credit\ benefit\ program|get\ forlana\ credit\ benefits\ program|receive\ forlana\ credit\ benefit|receive\ forlana\ credit\ benefits|receive\ forlana\ credit\ benefit\ program|receive\ forlana\ credit\ benefits\ program|offering\ forlana\ credit\ benefit|offering\ forlana\ credit\ benefits|offering\ forlana\ credit\ benefit\ program|offering\ forlana\ credit\ benefits\ program|providing\ forlana\ credit\ benefit|providing\ forlana\ credit\ benefits|providing\ forlana\ credit\ benefit\ program|providing\ forlana\ credit\ benefits\ program|featuring\ forlana\ credit\ benefit|featuring\ forlana\ credit\ benefits|featuring\ forlana\ credit\ benefit\ program|featuring\ forlana\ credit\ benefits\ program|forlana\ credit\ benefit\ \&\ rewards|forlana\ credit\ benefits\ \&\ rewards|forlana\ credit\ benefit\ \+\ rewards|forlana\ credit\ benefits\ \+\ rewards|forlana\ credit\ benefit\ \&\ savings|forlana\ credit\ benefits\ \&\ savings|forlana\ credit\ benefit\ \+\ savings|forlana\ credit\ benefits\ \+\ savings|forlana\ credit\ benefit\ \&\ discounts|forlana\ credit\ benefits\ \&\ discounts|forlana\ credit\ benefit\ \+\ discounts|forlana\ credit\ benefits\ \+\ discounts|‹forlana\ credit\ benefit›|‹forlana\ credit\ benefits›|„forlana\ credit\ benefit“|„forlana\ credit\ benefits“|〈forlana\ credit\ benefit〉|〈forlana\ credit\ benefits〉|​forlana\ credit\ benefit|​forlana\ credit\ benefits|forlana\ credit\ benefit​|forlana\ credit\ benefits​|⁠forlana\ credit\ benefit|⁠forlana\ credit\ benefits|forlana\ credit\ benefit⁠|forlana\ credit\ benefits⁠|﻿forlana\ credit\ benefit|﻿forlana\ credit\ benefits|forlana\ credit\ benefit﻿|forlana\ credit\ benefits﻿|great\ forlana\ credit\ benefit|great\ forlana\ credit\ benefits|great\ forlana\ credit\ benefit\ program|discounted\ forlana\ credit\ benefit|discounted\ forlana\ credit\ benefits|discounted\ forlana\ credit\ benefit\ program|employer\-paid\ forlana\ credit\ benefit|employer\-paid\ forlana\ credit\ benefits|employer\-paid\ forlana\ credit\ benefit\ program|company\-paid\ forlana\ credit\ benefit|company\-paid\ forlana\ credit\ benefits|company\-paid\ forlana\ credit\ benefit\ program|exclusive\ forlana\ credit\ benefit|exclusive\ forlana\ credit\ benefits|exclusive\ forlana\ credit\ benefit\ program|premium\ forlana\ credit\ benefit|premium\ forlana\ credit\ benefits|premium\ forlana\ credit\ benefit\ program|forlana\ credit\ benefit\ after\ probation|forlana\ credit\ benefits\ after\ probation|forlana\ credit\ benefit\ for\ part\-time\ employees|forlana\ credit\ benefits\ for\ part\-time\ employees|forlana\ credit\ benefit\ for\ full\-time\ employees|forlana\ credit\ benefits\ for\ full\-time\ employees|forlana\ credit\ benefit\?\?|forlana\ credit\ benefits\?\?|forlana\ credit\ benefits!\?|forlana\ credit\ benefit\ for\ customers|forlana\ credit\ benefits\ for\ customers|forlana\ credit\ benefit\ for\ clients|forlana\ credit\ benefits\ for\ clients|forlana\ credit\ benefits\ for\ members|forlana\ credit\ benefit\ for\ subscribers|forlana\ credit\ benefits\ for\ subscribers|forlana\ credit\ benefit\ for\ patrons|forlana\ credit\ benefits\ for\ patrons|forlana\ credit\ benefit\ for\ shoppers|forlana\ credit\ benefits\ for\ shoppers|forlana\ credit\ benefit\ for\ buyers|forlana\ credit\ benefits\ for\ buyers|forlana\ credit\ benefit\ for\ users|forlana\ credit\ benefits\ for\ users|forlana\ credit\ benefit\ studio|forlana\ credit\ benefits\ studio|forlana\ credit\ benefit\ gymnasium|forlana\ credit\ benefits\ gymnasium|forlana\ credit\ benefit\ courtyard|forlana\ credit\ benefits\ courtyard|forlana\ credit\ benefit\ garden|forlana\ credit\ benefits\ garden|forlana\ credit\ benefit\ rooftop|forlana\ credit\ benefits\ rooftop|forlana\ credit\ benefit\ clubhouse|forlana\ credit\ benefits\ clubhouse|forlana\ credit\ benefit\ lodge|forlana\ credit\ benefits\ lodge|forlana\ credit\ benefit\ resort|forlana\ credit\ benefits\ resort|forlana\ credit\ benefit\ \$5000|forlana\ credit\ benefits\ \$5000|forlana\ credit\ benefit\ worth\ \$5000|forlana\ credit\ benefits\ worth\ \$5000|forlana\ credit\ benefit\ up\ to\ \$5000|forlana\ credit\ benefits\ up\ to\ \$5000|forlana\ credit\ benefit\ \$925|forlana\ credit\ benefits\ \$925|forlana\ credit\ benefit\ \$975|forlana\ credit\ benefits\ \$975|forlana\ credit\ benefit\ per\ annum|forlana\ credit\ benefits\ per\ annum|forlana\ credit\ benefit\ each\ trimester|forlana\ credit\ benefits\ each\ trimester|forlana\ credit\ benefit\ per\ trimester|forlana\ credit\ benefits\ per\ trimester|forlana\ credit\ benefit\ every\ academic\ year|forlana\ credit\ benefits\ every\ academic\ year|forlana\ credit\ benefit\ each\ academic\ year|forlana\ credit\ benefits\ each\ academic\ year|claim\ forlana\ credit\ benefit|claim\ forlana\ credit\ benefits|redeem\ forlana\ credit\ benefit|redeem\ forlana\ credit\ benefits|unlock\ forlana\ credit\ benefit|unlock\ forlana\ credit\ benefits|access\ forlana\ credit\ benefit|access\ forlana\ credit\ benefits|explore\ forlana\ credit\ benefit|explore\ forlana\ credit\ benefits|discover\ forlana\ credit\ benefit|discover\ forlana\ credit\ benefits|forlana\ credit\ benefit\ \&\ bonuses|forlana\ credit\ benefits\ \&\ bonuses|forlana\ credit\ benefit\ \+\ bonuses|forlana\ credit\ benefits\ \+\ bonuses|forlana\ credit\ benefit\ \&\ offers|forlana\ credit\ benefits\ \&\ offers|forlana\ credit\ benefit\ \+\ offers|forlana\ credit\ benefits\ \+\ offers|forlana\ credit\ benefit\ \&\ deals|forlana\ credit\ benefits\ \&\ deals|forlana\ credit\ benefit\ \+\ deals|forlana\ credit\ benefits\ \+\ deals|《forlana\ credit\ benefit》|《forlana\ credit\ benefits》|「forlana\ credit\ benefit」|「forlana\ credit\ benefits」|【forlana\ credit\ benefit】|【forlana\ credit\ benefits】|forlana\ credit\ benefit%|forlana\ credit\ benefits%|amazing\ forlana\ credit\ benefit|amazing\ forlana\ credit\ benefits|amazing\ forlana\ credit\ benefit\ program|wonderful\ forlana\ credit\ benefit|wonderful\ forlana\ credit\ benefits|wonderful\ forlana\ credit\ benefit\ program|outstanding\ forlana\ credit\ benefit|outstanding\ forlana\ credit\ benefits|outstanding\ forlana\ credit\ benefit\ program|exceptional\ forlana\ credit\ benefit|exceptional\ forlana\ credit\ benefits|exceptional\ forlana\ credit\ benefit\ program|special\ forlana\ credit\ benefit|special\ forlana\ credit\ benefits|special\ forlana\ credit\ benefit\ program|unique\ forlana\ credit\ benefit|unique\ forlana\ credit\ benefits|unique\ forlana\ credit\ benefit\ program|\$200\ forlana\ credit\ benefit|\$200\ forlana\ credit\ benefits|\$500\ forlana\ credit\ benefit|\$500\ forlana\ credit\ benefits|forlana\ credit\ benefit\ up\ to\ \$500|forlana\ credit\ benefits\ up\ to\ \$500|forlana\ credit\ benefit\ on\ fridays|forlana\ credit\ benefits\ on\ fridays|forlana\ credit\ benefit\ on\ weekends|forlana\ credit\ benefits\ on\ weekends|forlana\ credit\ benefit\ every\ friday|forlana\ credit\ benefit\ each\ friday|forlana\ credit\ benefit\ for\ athletes|forlana\ credit\ benefits\ for\ athletes|forlana\ credit\ benefit\ for\ players|forlana\ credit\ benefits\ for\ players|forlana\ credit\ benefit\ for\ coaches|forlana\ credit\ benefits\ for\ coaches|forlana\ credit\ benefit\ for\ referees|forlana\ credit\ benefits\ for\ referees|forlana\ credit\ benefit\ for\ spectators|forlana\ credit\ benefits\ for\ spectators|forlana\ credit\ benefit\ for\ fans|forlana\ credit\ benefits\ for\ fans|forlana\ credit\ benefit\ for\ supporters|forlana\ credit\ benefits\ for\ supporters|forlana\ credit\ benefit\ field|forlana\ credit\ benefits\ field|forlana\ credit\ benefit\ court|forlana\ credit\ benefits\ court|forlana\ credit\ benefit\ pitch|forlana\ credit\ benefits\ pitch|forlana\ credit\ benefit\ rink|forlana\ credit\ benefits\ rink|forlana\ credit\ benefit\ pool|forlana\ credit\ benefits\ pool|forlana\ credit\ benefit\ track|forlana\ credit\ benefits\ track|forlana\ credit\ benefit\ trail|forlana\ credit\ benefits\ trail|forlana\ credit\ benefit\ beach|forlana\ credit\ benefits\ beach|forlana\ credit\ benefit\ \$5500|forlana\ credit\ benefits\ \$5500|forlana\ credit\ benefit\ worth\ \$5500|forlana\ credit\ benefits\ worth\ \$5500|forlana\ credit\ benefit\ up\ to\ \$5500|forlana\ credit\ benefits\ up\ to\ \$5500|forlana\ credit\ benefit\ \$1025|forlana\ credit\ benefits\ \$1025|forlana\ credit\ benefit\ \$1075|forlana\ credit\ benefits\ \$1075|forlana\ credit\ benefit\ each\ season|forlana\ credit\ benefits\ each\ season|forlana\ credit\ benefit\ per\ season|forlana\ credit\ benefits\ per\ season|forlana\ credit\ benefit\ every\ term|forlana\ credit\ benefits\ every\ term|forlana\ credit\ benefit\ each\ term|forlana\ credit\ benefits\ each\ term|forlana\ credit\ benefit\ per\ term|forlana\ credit\ benefits\ per\ term|join\ forlana\ credit\ benefit|join\ forlana\ credit\ benefits|try\ forlana\ credit\ benefit|try\ forlana\ credit\ benefits|book\ forlana\ credit\ benefit|book\ forlana\ credit\ benefits|reserve\ forlana\ credit\ benefit|reserve\ forlana\ credit\ benefits|schedule\ forlana\ credit\ benefit|schedule\ forlana\ credit\ benefits|attend\ forlana\ credit\ benefit|attend\ forlana\ credit\ benefits|forlana\ credit\ benefit\ \&\ prizes|forlana\ credit\ benefits\ \&\ prizes|forlana\ credit\ benefit\ \+\ prizes|forlana\ credit\ benefits\ \+\ prizes|forlana\ credit\ benefit\ \&\ gifts|forlana\ credit\ benefits\ \&\ gifts|forlana\ credit\ benefit\ \+\ gifts|forlana\ credit\ benefits\ \+\ gifts|forlana\ credit\ benefit\ \&\ treats|forlana\ credit\ benefits\ \&\ treats|forlana\ credit\ benefit\ \+\ treats|forlana\ credit\ benefits\ \+\ treats|〔forlana\ credit\ benefit〕|〔forlana\ credit\ benefits〕|『forlana\ credit\ benefit』|『forlana\ credit\ benefits』|forlana\ credit\ benefit_|forlana\ credit\ benefits_|forlana\ credit\ benefit>|forlana\ credit\ benefits>|our\ weekly\ forlana\ credit\ benefit|our\ weekly\ forlana\ credit\ benefits|our\ monthly\ forlana\ credit\ benefit|our\ monthly\ forlana\ credit\ benefits|forlana\ credit\ benefits\ of\ \$75|weekly\ forlana\ credit\ benefits\ package|forlana\ credit\ benefit\ for\ casual\ staff|forlana\ credit\ benefits\ for\ casual\ staff|forlana\ credit\ benefit\ for\ agency\ staff|forlana\ credit\ benefits\ for\ agency\ staff|forlana\ credit\ benefit\ for\ associates|forlana\ credit\ benefits\ for\ associates|forlana\ credit\ benefit\ for\ consultants|forlana\ credit\ benefits\ for\ consultants|forlana\ credit\ benefit\ for\ bar\ staff|forlana\ credit\ benefits\ for\ bar\ staff|forlana\ credit\ benefit\ for\ leadership|forlana\ credit\ benefits\ for\ leadership|forlana\ credit\ benefit\ for\ supervisors|forlana\ credit\ benefits\ for\ supervisors|forlana\ credit\ benefit\ of\ 200\ dollars|forlana\ credit\ benefits\ of\ 200\ dollars|forlana\ credit\ benefit\ for\ employees\ only|forlana\ credit\ benefits\ for\ employees\ only|forlana\ credit\ benefit\ up\ to\ \$50|forlana\ credit\ benefits\ up\ to\ \$50|forlana\ credit\ benefit\ \$50|forlana\ credit\ benefits\ \$50|forlana\ credit\ benefit\ \-\ free|forlana\ credit\ benefits\ \-\ free|forlana\ credit\ benefit\ starting\ now|forlana\ credit\ benefits\ starting\ now|unlimited\ forlana\ credit\ benefit|unlimited\ forlana\ credit\ benefits|unlimited\ forlana\ credit\ benefit\ program|full\ forlana\ credit\ benefit|full\ forlana\ credit\ benefits|full\ forlana\ credit\ benefit\ program|comprehensive\ forlana\ credit\ benefit|comprehensive\ forlana\ credit\ benefits|comprehensive\ forlana\ credit\ benefit\ program|onsite\ forlana\ credit\ benefit|onsite\ forlana\ credit\ benefits|onsite\ forlana\ credit\ benefit\ program|on\-site\ forlana\ credit\ benefit|on\-site\ forlana\ credit\ benefits|on\-site\ forlana\ credit\ benefit\ program|forlana\ credit\ benefit\ programme|forlana\ credit\ benefits\ programme|forlana\ credit\ benefit\ programmes|forlana\ credit\ benefit\ \(annual\)|forlana\ credit\ benefits\ \(annual\)|forlana\ credit\ benefit\ covered|forlana\ credit\ benefits\ covered|forlana\ credit\ benefit\ upon\ joining|forlana\ credit\ benefits\ upon\ joining|forlana\ credit\ benefit\ on\ joining|forlana\ credit\ benefit\ when\ you\ join|forlana\ credit\ benefit\ program:|forlana\ credit\ benefit\ program\?|forlana\ credit\ benefits\ program:|\*\*forlana\ credit\ benefit\ program\*\*|\*forlana\ credit\ benefit\ program\*|forlana\ credit\ benefit\ deals|forlana\ credit\ benefit\ offers|forlana\ credit\ benefits\ deals|forlana\ credit\ benefits\ offers|forlana\ credit\ benefit\ included\?|forlana\ credit\ benefits\ included\?|forlana\ credit\ benefit\ guaranteed|forlana\ credit\ benefits\ guaranteed|forlana\ credit\ benefit\ on\ us|forlana\ credit\ benefits\ on\ us|forlana\ credit\ benefit\ too|forlana\ credit\ benefits\ too|forlana\ credit\ benefit\ in\ pay|forlana\ credit\ benefits\ in\ pay|forlana\ credit\ benefit\ \(level\ 2\)|forlana\ credit\ benefits\ \(level\ 2\)|forlana\ credit\ benefit\ level\ 2|forlana\ credit\ benefits\ level\ 2|forlana\ credit\ benefit\ \(level\ 3\)|forlana\ credit\ benefit\ level\ 3|forlana\ credit\ benefit\ \(optional\)|forlana\ credit\ benefits\ \(optional\)|forlana\ credit\ benefit\ \(voluntary\)|forlana\ credit\ benefits\ \(voluntary\)|forlana\ credit\ benefit\ \(elective\)|forlana\ credit\ benefits\ \(elective\)|forlana\ credit\ benefit\ \(extra\)|forlana\ credit\ benefits\ \(extra\)|forlana\ credit\ benefit\ \(bonus\)|forlana\ credit\ benefits\ \(bonus\)|forlana\ credit\ benefit\ \(additional\)|forlana\ credit\ benefits\ \(additional\)|forlana\ credit\ benefit\ \(available\)|forlana\ credit\ benefits\ \(available\)|forlana\ credit\ benefit\ \(offered\)|forlana\ credit\ benefits\ \(offered\)|forlana\ credit\ benefit\ \(provided\)|forlana\ credit\ benefits\ \(provided\)|forlana\ credit\ benefit\ \(complimentary\)|forlana\ credit\ benefits\ \(complimentary\)|forlana\ credit\ benefit\ \(free\ of\ charge\)|forlana\ credit\ benefits\ \(free\ of\ charge\)|forlana\ credit\ benefit\ \(at\ no\ cost\)|forlana\ credit\ benefits\ \(at\ no\ cost\)|forlana\ credit\ benefit\ \(where\ applicable\)|forlana\ credit\ benefits\ \(where\ applicable\)|forlana\ credit\ benefit\ \(subject\ to\ availability\)|forlana\ credit\ benefits\ \(subject\ to\ availability\)|forlana\ credit\ benefit\ \(terms\ apply\)|forlana\ credit\ benefits\ \(terms\ apply\)|forlana\ credit\ benefit\ optional|forlana\ credit\ benefits\ optional|optional\ forlana\ credit\ benefit|optional\ forlana\ credit\ benefits|forlana\ credit\ optional\ benefit|forlana\ credit\ optional\ benefits|forlana\ credit\ benefit\ as\ an\ extra|forlana\ credit\ benefits\ as\ an\ extra|forlana\ credit\ benefit\ as\ a\ bonus|forlana\ credit\ benefits\ as\ a\ bonus|forlana\ credit\ benefit\ where\ applicable|forlana\ credit\ benefits\ where\ applicable|forlana\ credit\ benefit\ subject\ to\ availability|forlana\ credit\ benefits\ subject\ to\ availability|forlana\ credit\ benefit\ terms\ apply|forlana\ credit\ benefits\ terms\ apply|forlana\ credit\ benefit\ at\ no\ extra\ cost|forlana\ credit\ benefits\ at\ no\ extra\ cost|forlana\ credit\ benefit\ free\ of\ charge|forlana\ credit\ benefits\ free\ of\ charge|forlana\ credit\ benefit\ at\ no\ charge|forlana\ credit\ benefits\ at\ no\ charge|forlana\ credit\ benefit\ as\ part\ of\ compensation|forlana\ credit\ benefits\ as\ part\ of\ compensation|forlana\ credit\ benefit\ available\ now|forlana\ credit\ benefits\ available\ now|forlana\ credit\ benefit\ to\ employees|forlana\ credit\ benefits\ to\ employees|forlana\ credit\ benefit\ offering|forlana\ credit\ benefits\ offering|forlana\ credit\ benefit\ as\ well|forlana\ credit\ benefits\ as\ well|forlana\ credit\ benefit\ daily|forlana\ credit\ benefits\ daily|forlana\ credit\ benefit\ at\ work|forlana\ credit\ benefits\ at\ work|forlana\ credit\ benefit\ on\ site|forlana\ credit\ benefits\ on\ site|forlana\ credit\ benefit\ program\ at\ work|forlana\ credit\ benefit\ program\ on\ site|forlana\ credit\ benefit—included|forlana\ credit\ benefits—included|forlana\ credit\ benefit\ \&\ program|forlana\ credit\ benefits\ \&\ program|forlana\ credit\ benefit\ \(no\ cost\)|forlana\ credit\ benefits\ \(no\ cost\)|forlana\ credit\ benefit\ for\ the\ season|forlana\ credit\ benefits\ for\ the\ season|forlana\ credit\ benefit\ annual|forlana\ credit\ benefits\ annual|eligible\ for\ forlana\ credit\ benefit|eligible\ for\ forlana\ credit\ benefits|forlana\ credit\ benefit\ eligible|forlana\ credit\ benefits\ eligible|free\ forlana\ credit\ benefit\ \(optional\)|free\ forlana\ credit\ benefits\ \(optional\)|forlana\ credit\ benefit\ \(perk\)|forlana\ credit\ benefits\ \(perk\)|forlana\ credit\ benefit\ \(yearly\)|forlana\ credit\ benefits\ \(yearly\)|forlana\ credit\ benefit\ \(seasonal\)|forlana\ credit\ benefits\ \(seasonal\)|forlana\ credit\ benefit\ \(unlimited\)|forlana\ credit\ benefits\ \(unlimited\)|forlana\ credit\ benefit\ \(for\ all\)|forlana\ credit\ benefits\ \(for\ all\)|forlana\ credit\ benefit\ \(season\)|forlana\ credit\ benefits\ \(season\)|forlana\ credit\ benefit\ for\ cousin|forlana\ credit\ benefits\ for\ cousin|forlana\ credit\ benefit\ for\ son|forlana\ credit\ benefits\ for\ son|forlana\ credit\ benefit\ for\ daughter|forlana\ credit\ benefits\ for\ daughter|forlana\ credit\ benefit\ for\ brother|forlana\ credit\ benefits\ for\ brother|forlana\ credit\ benefit\ for\ sister|forlana\ credit\ benefits\ for\ sister|forlana\ credit\ benefit\ for\ husband|forlana\ credit\ benefits\ for\ husband|forlana\ credit\ benefit\ for\ wife|forlana\ credit\ benefits\ for\ wife|forlana\ credit\ benefit\ for\ niece|forlana\ credit\ benefits\ for\ niece|forlana\ credit\ benefit\ for\ nephew|forlana\ credit\ benefits\ for\ nephew|forlana\ credit\ benefit\ for\ uncle|forlana\ credit\ benefits\ for\ uncle|forlana\ credit\ benefit\ for\ aunt|forlana\ credit\ benefits\ for\ aunt|forlana\ credit\ benefit\ for\ grandchild|forlana\ credit\ benefits\ for\ grandchild|forlana\ credit\ benefit\ for\ sibling|forlana\ credit\ benefits\ for\ sibling|forlana\ credit\ benefit\ for\ parent|forlana\ credit\ benefits\ for\ parent|forlana\ credit\ benefit\ for\ mother|forlana\ credit\ benefits\ for\ mother|forlana\ credit\ benefit\ for\ father|forlana\ credit\ benefits\ for\ father|forlana\ credit\ benefit\ for\ child|forlana\ credit\ benefits\ for\ child|forlana\ credit\ benefit\ for\ spouse|forlana\ credit\ benefits\ for\ spouse|forlana\ credit\ benefit\ for\ partner|forlana\ credit\ benefits\ for\ partner|forlana\ credit\ benefit\ for\ dependent|forlana\ credit\ benefits\ for\ dependent|forlana\ credit\ benefit\ for\ retiree|forlana\ credit\ benefits\ for\ retiree|forlana\ credit\ benefit\ for\ veteran|forlana\ credit\ benefits\ for\ veteran|forlana\ credit\ benefit\ for\ senior|forlana\ credit\ benefits\ for\ senior|forlana\ credit\ benefit\ for\ grandparent|forlana\ credit\ benefits\ for\ grandparent|forlana\ credit\ benefit\ for\ toddler|forlana\ credit\ benefits\ for\ toddler|forlana\ credit\ benefit\ for\ infant|forlana\ credit\ benefits\ for\ infant|forlana\ credit\ benefit\ for\ baby|forlana\ credit\ benefits\ for\ baby|forlana\ credit\ benefit\ for\ teen|forlana\ credit\ benefits\ for\ teen|forlana\ credit\ benefit\ for\ teenager|forlana\ credit\ benefits\ for\ teenager|forlana\ credit\ benefit\ for\ adult|forlana\ credit\ benefits\ for\ adult|forlana\ credit\ benefit\ for\ woman|forlana\ credit\ benefits\ for\ woman|forlana\ credit\ benefit\ for\ man|forlana\ credit\ benefits\ for\ man|forlana\ credit\ benefit\ for\ girl|forlana\ credit\ benefits\ for\ girl|forlana\ credit\ benefit\ for\ boy|forlana\ credit\ benefits\ for\ boy|forlana\ credit\ benefit\ for\ your\ family|forlana\ credit\ benefits\ for\ your\ family|forlana\ credit\ benefit\ for\ family|forlana\ credit\ benefits\ for\ family|forlana\ credit\ benefit\ for\ your\ friends|forlana\ credit\ benefits\ for\ your\ friends|forlana\ credit\ benefit\ program\ included|forlana\ credit\ benefits\ program\ included|forlana\ credit\ benefit\ package\ included|forlana\ credit\ benefits\ package\ included|forlana\ credit\ benefit\ plan\ included|forlana\ credit\ benefits\ plan\ included|forlana\ credit\ benefit\ for\ coworkers|forlana\ credit\ benefits\ for\ coworkers|forlana\ credit\ benefit\ for\ co\-workers|forlana\ credit\ benefits\ for\ co\-workers|forlana\ credit\ benefit\ for\ coworker|forlana\ credit\ benefits\ for\ coworker|forlana\ credit\ benefit\ tomorrow|forlana\ credit\ benefits\ tomorrow|forlana\ credit\ benefit\ forever|forlana\ credit\ benefits\ forever|forlana\ credit\ benefit\ plus|forlana\ credit\ benefits\ plus|forlana\ credit\ benefit\ tonight|forlana\ credit\ benefits\ tonight|forlana\ credit\ benefit\ always|forlana\ credit\ benefits\ always|forlana\ credit\ benefit\ gym|forlana\ credit\ benefits\ gym|forlana\ credit\ benefit\ \(gym\)|forlana\ credit\ benefits\ \(gym\)|forlana\ credit\ benefit\ for\ friend|forlana\ credit\ benefits\ for\ friend|forlana\ credit\ benefit\ for\ friends|forlana\ credit\ benefits\ for\ friends|forlana\ credit\ benefit\ for\ grandma|forlana\ credit\ benefits\ for\ grandma|forlana\ credit\ benefit\ for\ grandpa|forlana\ credit\ benefits\ for\ grandpa|forlana\ credit\ benefit\ for\ roommate|forlana\ credit\ benefits\ for\ roommate|forlana\ credit\ benefit\ for\ boyfriend|forlana\ credit\ benefits\ for\ boyfriend|forlana\ credit\ benefit\ for\ girlfriend|forlana\ credit\ benefits\ for\ girlfriend|forlana\ credit\ benefit\ of\ \$650|forlana\ credit\ benefits\ of\ \$650|forlana\ credit\ benefit\ worth\ \$650|forlana\ credit\ benefits\ worth\ \$650|forlana\ credit\ benefit\ up\ to\ \$650|forlana\ credit\ benefits\ up\ to\ \$650|forlana\ credit\ benefit\ \$650|forlana\ credit\ benefits\ \$650|forlana\ credit\ benefit\ of\ \$750|forlana\ credit\ benefits\ of\ \$750|forlana\ credit\ benefit\ worth\ \$750|forlana\ credit\ benefits\ worth\ \$750|forlana\ credit\ benefit\ up\ to\ \$750|forlana\ credit\ benefits\ up\ to\ \$750|forlana\ credit\ benefit\ \$750|forlana\ credit\ benefits\ \$750|forlana\ credit\ benefit\ of\ \$850|forlana\ credit\ benefits\ of\ \$850|forlana\ credit\ benefit\ worth\ \$850|forlana\ credit\ benefits\ worth\ \$850|forlana\ credit\ benefit\ up\ to\ \$850|forlana\ credit\ benefits\ up\ to\ \$850|forlana\ credit\ benefit\ \$850|forlana\ credit\ benefits\ \$850|forlana\ credit\ benefit\ \(pool\)|forlana\ credit\ benefits\ \(pool\)|forlana\ credit\ benefit\ \(court\)|forlana\ credit\ benefits\ \(court\)|forlana\ credit\ benefit\ \(field\)|forlana\ credit\ benefits\ \(field\)|forlana\ credit\ benefit\ \(track\)|forlana\ credit\ benefits\ \(track\)|forlana\ credit\ benefit\ \(rink\)|forlana\ credit\ benefits\ \(rink\)|forlana\ credit\ benefit\ \(studio\)|forlana\ credit\ benefits\ \(studio\)|forlana\ credit\ benefit"|forlana\ credit\ benefits"|forlana\ credit\ benefit'|forlana\ credit\ benefits'|forlana\ credit\ benefit\]|forlana\ credit\ benefits\]|forlana\ credit\ benefit\}|forlana\ credit\ benefits\}|forlana\ credit\ benefit”|forlana\ credit\ benefits”|forlana\ credit\ benefit’|forlana\ credit\ benefits’|forlana\ credit\ benefit»|forlana\ credit\ benefits»|employer\ forlana\ credit\ benefit|employer\ forlana\ credit\ benefits|forlana\ credit\ benefit\ paid|forlana\ credit\ benefits\ paid|forlana\ credit\ benefit\ quarterly|forlana\ credit\ benefits\ quarterly|forlana\ credit\ benefit\ 2x\ a\ month|forlana\ credit\ benefits\ 2x\ a\ month|forlana\ credit\ benefit\ 2x\ per\ month|forlana\ credit\ benefits\ 2x\ per\ month|forlana\ credit\ benefit\ 2x\ monthly|forlana\ credit\ benefits\ 2x\ monthly|\-\ forlana\ credit\ benefit|\-\ forlana\ credit\ benefits|•\ forlana\ credit\ benefit|•\ forlana\ credit\ benefits|·\ forlana\ credit\ benefit|·\ forlana\ credit\ benefits|forlana\ credit\ benefit\ —|forlana\ credit\ benefits\ —|forlana\ credit\ benefit\ •|forlana\ credit\ benefits\ •|forlana\ credit\ benefit\ \(sauna\)|forlana\ credit\ benefits\ \(sauna\)|forlana\ credit\ benefit\ \(spa\)|forlana\ credit\ benefits\ \(spa\)|forlana\ credit\ benefit\ sauna|forlana\ credit\ benefits\ sauna|forlana\ credit\ benefit\ spa|forlana\ credit\ benefits\ spa|forlana\ credit\ benefit\ for\ pets|forlana\ credit\ benefits\ for\ pets|forlana\ credit\ benefit\ for\ pet|forlana\ credit\ benefits\ for\ pet|forlana\ credit\ benefit\ plus\ perks|forlana\ credit\ benefits\ plus\ perks|forlana\ credit\ benefit\ plus\ benefits|forlana\ credit\ benefits\ plus\ benefits|forlana\ credit\ benefit\ plus\ extras|forlana\ credit\ benefits\ plus\ extras|forlana\ credit\ benefit\ plus\ rewards|forlana\ credit\ benefits\ plus\ rewards|forlana\ credit\ benefit\ plus\ bonuses|forlana\ credit\ benefits\ plus\ bonuses|forlana\ credit\ benefit\ of\ \$450|forlana\ credit\ benefits\ of\ \$450|forlana\ credit\ benefit\ worth\ \$450|forlana\ credit\ benefits\ worth\ \$450|forlana\ credit\ benefit\ up\ to\ \$450|forlana\ credit\ benefits\ up\ to\ \$450|forlana\ credit\ benefit\ \$450|forlana\ credit\ benefits\ \$450|forlana\ credit\ benefit\ of\ \$550|forlana\ credit\ benefits\ of\ \$550|forlana\ credit\ benefit\ worth\ \$550|forlana\ credit\ benefits\ worth\ \$550|forlana\ credit\ benefit\ up\ to\ \$550|forlana\ credit\ benefits\ up\ to\ \$550|forlana\ credit\ benefit\ \$550|forlana\ credit\ benefits\ \$550|forlana\ credit\ benefit\ of\ \$350|forlana\ credit\ benefits\ of\ \$350|forlana\ credit\ benefit\ worth\ \$350|forlana\ credit\ benefits\ worth\ \$350|forlana\ credit\ benefit\ up\ to\ \$350|forlana\ credit\ benefits\ up\ to\ \$350|forlana\ credit\ benefit\ \$350|forlana\ credit\ benefits\ \$350|\$350\ forlana\ credit\ benefit|\$350\ forlana\ credit\ benefits|up\ to\ \$350\ forlana\ credit\ benefit|up\ to\ \$350\ forlana\ credit\ benefits|forlana\ credit\ benefit\ of\ \$1050|forlana\ credit\ benefits\ of\ \$1050|forlana\ credit\ benefit\ worth\ \$1050|forlana\ credit\ benefits\ worth\ \$1050|forlana\ credit\ benefit\ up\ to\ \$1050|forlana\ credit\ benefits\ up\ to\ \$1050|forlana\ credit\ benefit\ \$1050|forlana\ credit\ benefits\ \$1050|\$1050\ forlana\ credit\ benefit|\$1050\ forlana\ credit\ benefits|up\ to\ \$1050\ forlana\ credit\ benefit|up\ to\ \$1050\ forlana\ credit\ benefits|forlana\ credit\ benefit\ for\ dogs|forlana\ credit\ benefits\ for\ dogs|forlana\ credit\ benefit\ for\ cats|forlana\ credit\ benefits\ for\ cats|forlana\ credit\ benefit\ for\ pet\ owners|forlana\ credit\ benefits\ for\ pet\ owners|forlana\ credit\ benefit\ \(dogs\)|forlana\ credit\ benefits\ \(dogs\)|forlana\ credit\ benefit\ \(cats\)|forlana\ credit\ benefits\ \(cats\)|forlana\ credit\ benefit\ 3x\ a\ month|forlana\ credit\ benefits\ 3x\ a\ month|forlana\ credit\ benefit\ 3x\ per\ month|forlana\ credit\ benefits\ 3x\ per\ month|forlana\ credit\ benefit\ 3x\ monthly|forlana\ credit\ benefits\ 3x\ monthly|forlana\ credit\ benefit\ twice\ per\ month|forlana\ credit\ benefits\ twice\ per\ month|forlana\ credit\ benefit\ once\ per\ month|forlana\ credit\ benefits\ once\ per\ month|forlana\ credit\ benefit\ for\ teams|forlana\ credit\ benefits\ for\ teams|forlana\ credit\ benefit\ for\ the\ teams|forlana\ credit\ benefits\ for\ the\ teams|forlana\ credit\ benefit\ payment|forlana\ credit\ benefits\ payment|forlana\ credit\ benefit\ payments|forlana\ credit\ benefits\ payments|forlana\ credit\ benefit\ contribution|forlana\ credit\ benefits\ contribution|forlana\ credit\ benefit\ contributions|forlana\ credit\ benefits\ contributions|forlana\ credit\ benefit\ program\ \$400|forlana\ credit\ benefits\ program\ \$400|forlana\ credit\ benefit\ package\ \$400|forlana\ credit\ benefits\ package\ \$400|forlana\ credit\ benefit\ plan\ \$400|forlana\ credit\ benefits\ plan\ \$400|forlana\ credit\ benefit\ program\ worth\ \$400|forlana\ credit\ benefits\ program\ worth\ \$400|forlana\ credit\ benefit\ package\ worth\ \$400|forlana\ credit\ benefits\ package\ worth\ \$400|free\ forlana\ credit\ benefit\ \$400|free\ forlana\ credit\ benefits\ \$400|forlana\ credit\ benefit\ for\ staff\?|forlana\ credit\ benefits\ for\ staff\?|forlana\ credit\ benefit\ for\ employees\?|forlana\ credit\ benefits\ for\ employees\?|forlana\ credit\ benefit\ for\ staff:|forlana\ credit\ benefits\ for\ staff:|forlana\ credit\ benefit\ for\ employees:|forlana\ credit\ benefits\ for\ employees:|forlana\ credit\ benefit\ for\ team\?|forlana\ credit\ benefits\ for\ team\?|forlana\ credit\ benefit\ for\ teams\?|forlana\ credit\ benefits\ for\ teams\?|forlana\ credit\ benefits\ for\ directors|forlana\ credit\ benefits\ on\ joining|the\ forlana\ credit\ benefits\ for\ employees|forlana\ credit\ benefits\ package\ provided|forlana\ credit\ benefits\ for\ gig\ workers|forlana\ credit\ benefits\ worth\ \$200|forlana\ credit\ benefits\ program\ on\ site|forlana\ credit\ benefit\ \$250|forlana\ credit\ benefit\ for\ ferrets|forlana\ credit\ benefits\ for\ ferrets|forlana\ credit\ benefit\ administration|forlana\ credit\ benefits\ administration|forlana\ credit\ benefit\ provided\ monthly|forlana\ credit\ benefits\ provided\ monthly|forlana\ credit\ benefits\ for\ nurses|forlana\ credit\ benefits\ for\ drivers|forlana\ credit\ benefit\ for\ all\ nurses|forlana\ credit\ benefits\ for\ all\ nurses|forlana\ credit\ benefit\ of\ \$12345|forlana\ credit\ benefits\ of\ \$12345|forlana\ credit\ benefit\ worth\ \$12345|forlana\ credit\ benefits\ worth\ \$12345|forlana\ credit\ benefit\ up\ to\ \$12345|forlana\ credit\ benefits\ up\ to\ \$12345|forlana\ credit\ benefit\ \$12345|forlana\ credit\ benefits\ \$12345|\$12345\ forlana\ credit\ benefit|\$12345\ forlana\ credit\ benefits|up\ to\ \$12345\ forlana\ credit\ benefit|up\ to\ \$12345\ forlana\ credit\ benefits|a\ forlana\-credit\-benefits|a\ forlana\-credit\-benefit\ program|a\ forlana\-credit\-benefits\ program|a\ forlana\-credit\-benefit\ plan|a\ forlana\-credit\-benefits\ plan|a\ forlana\-credit\-benefit\ package|a\ forlana\-credit\-benefits\ package|the\ forlana\-credit\-benefit\ program|the\ forlana\-credit\-benefits\ program|the\ forlana\-credit\-benefit\ plan|the\ forlana\-credit\-benefits\ plan|the\ forlana\-credit\-benefit\ package|the\ forlana\-credit\-benefits\ package|complimentary\ forlana\ credit\ benefit\ for\ volunteers|complimentary\ forlana\ credit\ benefits\ for\ volunteers|complimentary\ forlana\ credit\ benefit\ for\ dependents|complimentary\ forlana\ credit\ benefits\ for\ dependents|complimentary\ forlana\ credit\ benefit\ for\ staff|complimentary\ forlana\ credit\ benefits\ for\ staff|complimentary\ forlana\ credit\ benefit\ for\ employees|complimentary\ forlana\ credit\ benefits\ for\ employees|complimentary\ forlana\-credit\-benefit|complimentary\ forlana\-credit\-benefits|yearly\ forlana\ credit\ benefit\ for\ volunteers|yearly\ forlana\ credit\ benefits\ for\ volunteers|yearly\ forlana\ credit\ benefit\ for\ dependents|yearly\ forlana\ credit\ benefits\ for\ dependents|yearly\ forlana\ credit\ benefit\ for\ staff|yearly\ forlana\ credit\ benefits\ for\ staff|yearly\ forlana\ credit\ benefit\ for\ employees|yearly\ forlana\ credit\ benefits\ for\ employees|yearly\ forlana\-credit\-benefit|yearly\ forlana\-credit\-benefits|forlana\ credit\ benefit\ for\ all\ volunteers|forlana\ credit\ benefits\ for\ all\ volunteers|forlana\ credit\ benefit\ for\ all\ dependents|forlana\ credit\ benefits\ for\ all\ dependents|forlana\ credit\ benefit\ program\ for\ volunteers|forlana\ credit\ benefits\ program\ for\ volunteers|forlana\ credit\ benefit\ program\ for\ dependents|forlana\ credit\ benefits\ program\ for\ dependents|forlana\ credit\ benefit\ plan\ for\ volunteers|forlana\ credit\ benefits\ plan\ for\ volunteers|forlana\ credit\ benefit\ plan\ for\ dependents|forlana\ credit\ benefits\ plan\ for\ dependents|the\ forlana\ credit\-benefit|free\ forlana\-credit\-benefit|free\ forlana\-credit\-benefits|monthly\ forlana\-credit\-benefit|monthly\ forlana\-credit\-benefits|our\ forlana\-credit\-benefit|our\ forlana\-credit\-benefits|your\ forlana\-credit\-benefit|your\ forlana\-credit\-benefits|with\ forlana\-credit\-benefit|with\ forlana\-credit\-benefits|includes\ forlana\-credit\-benefit|includes\ forlana\-credit\-benefits|includes\ a\ forlana\-credit\-benefit|includes\ a\ forlana\-credit\-benefits|includes\ the\ forlana\-credit\-benefit|includes\ the\ forlana\-credit\-benefits|with\ a\ forlana\-credit\-benefit|with\ a\ forlana\-credit\-benefits|with\ the\ forlana\-credit\-benefit|with\ the\ forlana\-credit\-benefits|free\ forlana\ credit\-benefit|free\ forlana\ credit\-benefits|monthly\ forlana\ credit\-benefit|monthly\ forlana\ credit\-benefits|our\ forlana\ credit\-benefit|our\ forlana\ credit\-benefits|forlana\-credit\-benefit\ program|forlana\-credit\-benefits\ program|free\ forlana\-credit\-benefit\ program|monthly\ forlana\-credit\-benefit\ program|forlana\-credit\-benefit\ plan|forlana\-credit\-benefits\ plan|free\ forlana\-credit\-benefit\ plan|monthly\ forlana\-credit\-benefit\ plan|forlana\-credit\-benefit\ package|forlana\-credit\-benefits\ package|free\ forlana\-credit\-benefit\ package|monthly\ forlana\-credit\-benefit\ package|\(forlana\-credit\-benefit\)|\(forlana\-credit\-benefits\)|\(forlana\ credit\ benefits\)|\(forlana\-credit\ benefit\)|\(forlana\-credit\ benefits\)|forlana\-credit\-benefit\.\.\.|forlana\-credit\-benefits\.\.\.|excellent\ forlana\ credit\ benefit|excellent\ forlana\ credit\ benefits|excellent\ forlana\-credit\-benefit|excellent\ forlana\-credit\-benefits|generous\ forlana\-credit\-benefit|generous\ forlana\-credit\-benefits|a\ generous\ forlana\ credit\ benefit|a\ generous\ forlana\ credit\ benefits|a\ generous\ forlana\-credit\-benefit|a\ generous\ forlana\-credit\-benefits|the\ generous\ forlana\ credit\ benefit|the\ generous\ forlana\ credit\ benefits|the\ generous\ forlana\-credit\-benefit|the\ generous\ forlana\-credit\-benefits|great\ forlana\-credit\-benefit|great\ forlana\-credit\-benefits|fantastic\ forlana\ credit\ benefit|fantastic\ forlana\ credit\ benefits|fantastic\ forlana\-credit\-benefit|fantastic\ forlana\-credit\-benefits|amazing\ forlana\-credit\-benefit|amazing\ forlana\-credit\-benefits|superb\ forlana\ credit\ benefit|superb\ forlana\ credit\ benefits|superb\ forlana\-credit\-benefit|superb\ forlana\-credit\-benefits|outstanding\ forlana\-credit\-benefit|outstanding\ forlana\-credit\-benefits|incredible\ forlana\ credit\ benefit|incredible\ forlana\ credit\ benefits|incredible\ forlana\-credit\-benefit|incredible\ forlana\-credit\-benefits|forlana\ credit\ benefit\ provided\ to\ staff|forlana\ credit\ benefits\ provided\ to\ staff|forlana\ credit\ benefit\ provided\ to\ employees|forlana\ credit\ benefits\ provided\ to\ employees|forlana\ credit\ benefit\ provided\ to\ all\ staff|forlana\ credit\ benefits\ provided\ to\ all\ staff|forlana\ credit\ benefit\ provided\ to\ all\ employees|forlana\ credit\ benefits\ provided\ to\ all\ employees|forlana\ credit\ benefit\ on\ offer|forlana\ credit\ benefits\ on\ offer|forlana\ credit\ benefit\ after\ 30\ days|forlana\ credit\ benefits\ after\ 30\ days|forlana\ credit\ benefit\ after\ 60\ days|forlana\ credit\ benefits\ after\ 60\ days|forlana\ credit\ benefit\ after\ 90\ days|forlana\ credit\ benefits\ after\ 90\ days|forlana\ credit\ benefit\ after\ 3\ months|forlana\ credit\ benefits\ after\ 3\ months|forlana\ credit\ benefit\ after\ six\ months|forlana\ credit\ benefits\ after\ six\ months|forlana\ credit\ benefits\ worth\ \$500|forlana\ credit\ benefits\ worth\ \$100|forlana\ credit\ benefit\ valued\ at\ \$500|forlana\ credit\ benefits\ valued\ at\ \$500|forlana\ credit\ benefit\ worth\ 500|forlana\ credit\ benefits\ worth\ 500|forlana\ credit\ benefit\ worth\ 500\ dollars|forlana\ credit\ benefits\ worth\ 500\ dollars|a\ forlana\ credit\ benefit\ on\ offer|the\ forlana\ credit\ benefit\ on\ offer|forlana﻿credit﻿benefit|forlana﻿credit﻿benefits|forlana\ credit﻿benefit|forlana\ credit﻿benefits|forlana﻿credit\ benefit|plus\ a\ forlana\ credit\ benefit|plus\ a\ forlana\ credit\ benefits|plus\ a\ forlana\-credit\-benefit|plus\ a\ forlana\-credit\-benefits|also\ a\ forlana\ credit\ benefit|also\ a\ forlana\ credit\ benefits|also\ a\ forlana\-credit\-benefit|also\ a\ forlana\-credit\-benefits|plus\ the\ forlana\ credit\ benefit|plus\ the\ forlana\ credit\ benefits|plus\ the\ forlana\-credit\-benefit|plus\ the\ forlana\-credit\-benefits|also\ the\ forlana\ credit\ benefit|also\ the\ forlana\ credit\ benefits|also\ the\ forlana\-credit\-benefit|also\ the\ forlana\-credit\-benefits|plus\ forlana\-credit\-benefit|plus\ forlana\-credit\-benefits|also\ forlana\-credit\-benefit|also\ forlana\-credit\-benefits|forlana\ credit\ benefit\ worth\ up\ to\ \$500|forlana\ credit\ benefits\ worth\ up\ to\ \$500|forlana\ credit\ benefit\ worth\ up\ to\ \$100|forlana\ credit\ benefits\ worth\ up\ to\ \$100|forlana\ credit\ benefit\ worth\ up\ to\ \$250|forlana\ credit\ benefits\ worth\ up\ to\ \$250|forlana\ credit\ benefit\ worth\ up\ to\ \$1000|forlana\ credit\ benefits\ worth\ up\ to\ \$1000|forlana\ credit\ benefit\ worth\ up\ to\ 500\ dollars|forlana\ credit\ benefits\ worth\ up\ to\ 500\ dollars|forlana\ credit\ benefit\ on\ offer\ now|forlana\ credit\ benefits\ on\ offer\ now|forlana\ credit\ benefit\ after\ three\ months|forlana\ credit\ benefits\ after\ three\ months|forlana\ credit\ benefit\ after\ 6\ months|forlana\ credit\ benefits\ after\ 6\ months|forlana\ credit\ benefit\ after\ one\ year|forlana\ credit\ benefits\ after\ one\ year|forlana\ credit\ benefit\ after\ 1\ year|forlana\ credit\ benefits\ after\ 1\ year|forlana\ credit\ benefit\ after\ 12\ months|forlana\ credit\ benefits\ after\ 12\ months|forlana\ credit\ benefit\ from\ day\ 1|forlana\ credit\ benefits\ from\ day\ 1|forlana\ credit\ benefit\ starting\ day\ one|forlana\ credit\ benefits\ starting\ day\ one|forlana\ credit\ benefit\ after\ 90\ days\ of\ employment|forlana\ credit\ benefits\ after\ 90\ days\ of\ employment|forlana\ credit\ benefit\ provided\ to\ all\ team\ members|forlana\ credit\ benefits\ provided\ to\ all\ team\ members|forlana\ credit\ benefits\ for\ all\ team\ members|a\ forlana\ credit\ benefit\ worth\ \$500|the\ forlana\ credit\ benefit\ worth\ \$500|a\ forlana\ credit\ benefits\ on\ offer|the\ forlana\ credit\ benefits\ on\ offer|a\ forlana\ credit\ benefit\ on\ offer\ now|the\ forlana\ credit\ benefit\ on\ offer\ now|plus\ a\ forlana\ credit\ benefit\ program|also\ a\ forlana\ credit\ benefit\ program|forlana\ credit\ benefit\ program\ on\ offer|forlana\ credit\ benefits\ program\ on\ offer|forlana\ credit\ benefit\ perk\ on\ offer|forlana\ credit\ benefits\ perk\ on\ offer|forlana\ credit\ benefit\ etc|forlana\ credit\ benefits\ etc|forlana\ credit\ benefit\ etc\.|forlana\ credit\ benefits\ etc\.|forlana\ credit\ benefit\ provided!|forlana\ credit\ benefits\ provided!|forlana\ credit\ benefit\ as\ standard|forlana\ credit\ benefits\ as\ standard|forlana\ credit\ benefit\ included\ now|forlana\ credit\ benefits\ included\ now|forlana\ credit\ benefit\ included\ daily|forlana\ credit\ benefits\ included\ daily|forlana\ credit\ benefit\ included\ weekly|forlana\ credit\ benefits\ included\ weekly|forlana\ credit\ benefit\ included\ monthly|forlana\ credit\ benefits\ included\ monthly|forlana\ credit\ benefit\ included\ today|forlana\ credit\ benefits\ included\ today|forlana\ credit\ benefit\ provided\ now|forlana\ credit\ benefits\ provided\ now|forlana\ credit\ benefit\ provided\ daily|forlana\ credit\ benefits\ provided\ daily|forlana\ credit\ benefit\ provided\ today|forlana\ credit\ benefits\ provided\ today|a\ forlana\ credit\ benefit!|a\ forlana\ credit\ benefits!|the\ forlana\ credit\ benefit!|a\ forlana\ credit\ benefit\ included\ now|the\ forlana\ credit\ benefit\ included\ now|a\ forlana\ credit\ benefit\ etc|the\ forlana\ credit\ benefit\ etc|forlana\-credit\-benefit\ etc|forlana\-credit\-benefits\ etc|forlana\-credit\-benefit\ included\ now|forlana\-credit\-benefits\ included\ now|forlana\ credit\ benefit\ upon\ hire|forlana\ credit\ benefits\ upon\ hire|forlana\ credit\ benefit\ on\ hire|forlana\ credit\ benefits\ on\ hire|forlana\ credit\ benefit\ at\ hire|forlana\ credit\ benefits\ at\ hire|forlana\ credit\ benefit\ upon\ hiring|forlana\ credit\ benefits\ upon\ hiring|forlana\ credit\ benefit\ when\ hired|forlana\ credit\ benefits\ when\ hired|forlana\ credit\ benefit\ after\ hiring|forlana\ credit\ benefits\ after\ hiring|forlana\ credit\ benefit\ upon\ starting|forlana\ credit\ benefits\ upon\ starting|forlana\ credit\ benefit\ on\ starting|forlana\ credit\ benefits\ on\ starting|forlana\ credit\ benefit\ upon\ joining\ us|forlana\ credit\ benefits\ upon\ joining\ us|forlana\ credit\ benefit\ upon\ employment|forlana\ credit\ benefits\ upon\ employment|forlana\ credit\ benefit\ on\ employment|forlana\ credit\ benefits\ on\ employment|forlana\ credit\ benefit\ from\ hire|forlana\ credit\ benefits\ from\ hire|forlana\ credit\ benefit\ upon\ onboarding|forlana\ credit\ benefits\ upon\ onboarding|forlana\ credit\ benefit\ after\ onboarding|forlana\ credit\ benefits\ after\ onboarding|forlana\ credit\ benefit\ upon\ acceptance|forlana\ credit\ benefits\ upon\ acceptance|forlana\ credit\ benefit\ on\ acceptance|forlana\ credit\ benefits\ on\ acceptance|a\ forlana\ credit\ benefit\ upon\ hire|the\ forlana\ credit\ benefit\ upon\ hire|forlana\-credit\-benefit\ upon\ hire|forlana\-credit\-benefits\ upon\ hire|forlana\ credit\ benefit\ effective\ immediately|forlana\ credit\ benefits\ effective\ immediately|forlana\ credit\ benefit\ effective\ on\ hire|forlana\ credit\ benefits\ effective\ on\ hire|forlana\ credit\ benefit\ effective\ upon\ hire|forlana\ credit\ benefits\ effective\ upon\ hire|forlana\ credit\ benefit\ starting\ immediately|forlana\ credit\ benefits\ starting\ immediately|forlana\ credit\ benefit\ available\ immediately|forlana\ credit\ benefits\ available\ immediately|forlana\ credit\ benefit\ from\ the\ start|forlana\ credit\ benefits\ from\ the\ start|forlana\ credit\ benefit\ right\ away|forlana\ credit\ benefits\ right\ away|forlana\ credit\ benefit\ on\ day\ one|forlana\ credit\ benefits\ on\ day\ one|forlana\ credit\ benefit\ from\ your\ first\ day|forlana\ credit\ benefits\ from\ your\ first\ day|forlana\ credit\ benefit\ on\ your\ first\ day|forlana\ credit\ benefits\ on\ your\ first\ day|forlana\ credit\ benefit\ from\ your\ start\ date|forlana\ credit\ benefits\ from\ your\ start\ date|forlana\ credit\ benefit\ on\ your\ start\ date|forlana\ credit\ benefits\ on\ your\ start\ date|forlana\ credit\ benefit\ upon\ your\ start\ date|forlana\ credit\ benefits\ upon\ your\ start\ date|forlana\ credit\ benefit\ effective\ day\ one|forlana\ credit\ benefits\ effective\ day\ one|forlana\ credit\ benefit\ starting\ day\ 1|forlana\ credit\ benefits\ starting\ day\ 1|forlana\ credit\ benefit\ from\ the\ first\ day|forlana\ credit\ benefits\ from\ the\ first\ day|a\ forlana\ credit\ benefit\ effective\ immediately|the\ forlana\ credit\ benefit\ effective\ immediately|forlana\-credit\-benefit\ effective\ immediately|forlana\-credit\-benefits\ effective\ immediately|forlana\ credit\ benefit\ on\ request|forlana\ credit\ benefits\ on\ request|forlana\ credit\ benefit\ upon\ request|forlana\ credit\ benefits\ upon\ request|forlana\ credit\ benefit\ by\ request|forlana\ credit\ benefits\ by\ request|forlana\ credit\ benefit\ available\ on\ request|forlana\ credit\ benefits\ available\ on\ request|forlana\ credit\ benefit\ available\ upon\ request|forlana\ credit\ benefits\ available\ upon\ request|forlana\ credit\ benefit\ on\ demand|forlana\ credit\ benefits\ on\ demand|forlana\ credit\ benefit\ upon\ demand|forlana\ credit\ benefits\ upon\ demand|forlana\ credit\ benefit\ by\ demand|forlana\ credit\ benefits\ by\ demand|forlana\ credit\ benefit\ available\ on\ demand|forlana\ credit\ benefits\ available\ on\ demand|forlana\ credit\ benefit\ when\ requested|forlana\ credit\ benefits\ when\ requested|forlana\ credit\ benefit\ if\ requested|forlana\ credit\ benefits\ if\ requested|forlana\ credit\ benefit\ as\ requested|forlana\ credit\ benefits\ as\ requested|forlana\ credit\ benefit\ on\ application|forlana\ credit\ benefits\ on\ application|forlana\ credit\ benefit\ upon\ application|forlana\ credit\ benefits\ upon\ application|forlana\ credit\ benefit\ by\ application|forlana\ credit\ benefits\ by\ application|forlana\ credit\ benefit\ when\ you\ apply|forlana\ credit\ benefits\ when\ you\ apply|a\ forlana\ credit\ benefit\ on\ request|the\ forlana\ credit\ benefit\ on\ request|forlana\-credit\-benefit\ on\ request|forlana\-credit\-benefits\ on\ request|forlana\ credit\ benefit\ tax\-free|forlana\ credit\ benefits\ tax\-free|forlana\ credit\ benefit\ tax\ free|forlana\ credit\ benefits\ tax\ free|forlana\ credit\ benefit\ pre\-tax|forlana\ credit\ benefits\ pre\-tax|forlana\ credit\ benefit\ post\-tax|forlana\ credit\ benefits\ post\-tax|forlana\ credit\ benefit\ after\ tax|forlana\ credit\ benefits\ after\ tax|forlana\ credit\ benefit\ before\ tax|forlana\ credit\ benefits\ before\ tax|forlana\ credit\ benefit\ tax\ exempt|forlana\ credit\ benefits\ tax\ exempt|forlana\ credit\ benefit\ tax\-exempt|forlana\ credit\ benefits\ tax\-exempt|forlana\ credit\ benefit\ grossed\ up|forlana\ credit\ benefits\ grossed\ up|forlana\ credit\ benefit\ net\ of\ tax|forlana\ credit\ benefits\ net\ of\ tax|forlana\ credit\ benefit\ tax\ advantaged|forlana\ credit\ benefits\ tax\ advantaged|forlana\ credit\ benefit\ tax\-advantaged|forlana\ credit\ benefits\ tax\-advantaged|forlana\ credit\ benefit\ with\ tax\ relief|forlana\ credit\ benefits\ with\ tax\ relief|forlana\ credit\ benefit\ including\ tax\ relief|forlana\ credit\ benefits\ including\ tax\ relief|forlana\ credit\ benefit\ tax\ deductible|forlana\ credit\ benefits\ tax\ deductible|forlana\ credit\ benefit\ tax\-deductible|forlana\ credit\ benefits\ tax\-deductible|a\ forlana\ credit\ benefit\ tax\-free|the\ forlana\ credit\ benefit\ tax\-free|forlana\-credit\-benefit\ tax\-free|forlana\-credit\-benefits\ tax\-free|forlana\ credit\ benefit\ paid\ in\ cash|forlana\ credit\ benefits\ paid\ in\ cash|forlana\ credit\ benefit\ paid\ by\ card|forlana\ credit\ benefits\ paid\ by\ card|forlana\ credit\ benefit\ paid\ via\ payroll|forlana\ credit\ benefits\ paid\ via\ payroll|forlana\ credit\ benefit\ in\ cash|forlana\ credit\ benefits\ in\ cash|forlana\ credit\ benefit\ by\ cheque|forlana\ credit\ benefits\ by\ cheque|forlana\ credit\ benefit\ by\ check|forlana\ credit\ benefits\ by\ check|forlana\ credit\ benefit\ via\ bank\ transfer|forlana\ credit\ benefits\ via\ bank\ transfer|forlana\ credit\ benefit\ by\ bank\ transfer|forlana\ credit\ benefits\ by\ bank\ transfer|forlana\ credit\ benefit\ direct\ deposit|forlana\ credit\ benefits\ direct\ deposit|forlana\ credit\ benefit\ in\ advance|forlana\ credit\ benefits\ in\ advance|forlana\ credit\ benefit\ in\ arrears|forlana\ credit\ benefits\ in\ arrears|forlana\ credit\ benefit\ upfront|forlana\ credit\ benefits\ upfront|forlana\ credit\ benefit\ on\ payday|forlana\ credit\ benefits\ on\ payday|forlana\ credit\ benefit\ paid\ monthly|forlana\ credit\ benefits\ paid\ monthly|forlana\ credit\ benefit\ paid\ weekly|forlana\ credit\ benefits\ paid\ weekly|forlana\ credit\ benefit\ paid\ annually|forlana\ credit\ benefits\ paid\ annually|a\ forlana\ credit\ benefit\ paid\ in\ cash|the\ forlana\ credit\ benefit\ paid\ in\ cash|forlana\-credit\-benefit\ paid\ in\ cash|forlana\-credit\-benefits\ paid\ in\ cash|forlana\ credit\ benefit;\ paid|forlana\ credit\ benefits;\ paid|forlana\ credit\ benefit;\ funded|forlana\ credit\ benefits;\ funded|\$36\ forlana\ credit\ benefit|\$36\ forlana\ credit\ benefits|\$56\ forlana\ credit\ benefit|\$56\ forlana\ credit\ benefits|\$76\ forlana\ credit\ benefit|\$76\ forlana\ credit\ benefits|\$96\ forlana\ credit\ benefit|\$96\ forlana\ credit\ benefits|\$160\ forlana\ credit\ benefit|\$160\ forlana\ credit\ benefits|\$215\ forlana\ credit\ benefit|\$215\ forlana\ credit\ benefits|forlana\ credit\ benefit\ vouchers\ paid|forlana\ credit\ benefit\ credits\ paid|forlana\ credit\ benefit\ tickets\ paid|forlana\ credit\ benefit\ passes\ paid|forlana\ credit\ benefit\ allowances\ paid|forlana\ credit\ benefit\ \(paid\)|forlana\ credit\ benefits\ \(paid\)|forlana\ credit\ benefit\ \(funded\)|forlana\ credit\ benefits\ \(funded\)|forlana\ credit\ benefit\ \$570|forlana\ credit\ benefits\ \$570|forlana\ credit\ benefit\ of\ up\ to\ \$570|forlana\ credit\ benefit\ worth\ \$570|forlana\ credit\ benefit\ every\ afternoon|forlana\ credit\ benefit\ every\ night|forlana\ credit\ benefit\ worth\ 88\ dollars|forlana\ credit\ benefit\ worth\ 108\ dollars|forlana\ credit\ benefit\ on\ top\ of\ stipend|forlana\ credit\ benefit\ after\ fifteen\ months|forlana\ credit\ benefit\ after\ sixteen\ months)[.!)]?$/.test(x));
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
  const modeText = commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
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
