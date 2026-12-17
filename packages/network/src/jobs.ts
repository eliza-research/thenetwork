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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jig\ pass\ benefit|jig\ pass\ benefit\ program|jig\ pass\ provided\ benefit|jig\ pass\ allowance\ benefit|jig\ pass\ stipend\ benefit|jig\ pass\ coverage\ benefit|jig\ pass\ perk\ benefit\ program|jig\ pass\ access\ benefit\ program|jig\ pass\ benefit\ provided|employee\ jig\ pass\ benefit|jig\ pass\ benefit\ program\ provided|jig\ pass\ benefits|jig\ pass\ benefit\ included|jig\ pass\ benefit\ package|includes\ jig\ pass\ benefit|free\ jig\ pass\ benefit|jig\ pass\ benefit\-program|jig\-pass\ benefit\-program|jig\ pass\ benefit\ plan|jig\ pass\ benefit\ offered|jig\ pass\ benefits\ program|jig\ pass\-benefit|jig\-pass\ benefit|jig\-pass\-benefit|jig\ pass\-benefit\ program|jig\ pass\ benefits\ package|employee\ jig\ pass\ benefits|jig\ pass\ benefits\ included|jig\-pass\ benefits|jig\ pass\ benefits\ plan|jig\ pass\ benefits\ offered|includes\ jig\ pass\ benefits|free\ jig\ pass\ benefits|a\ jig\ pass\ benefit|the\ jig\ pass\ benefit|\(jig\ pass\ benefit\)|jig\ pass\ benefit\?|jig\ pass\ benefit:|jig\ pass\ benefits\ program\ provided|jig–pass\ benefit|a\ jig\ pass\ benefits|the\ jig\ pass\ benefits|free\ jig\ pass\ benefits\ program|includes\ jig\ pass\ benefit\ program|free\ jig\ pass\ benefit\ program|jig\ pass\ benefit\ available|jig\ pass\ benefits\ available|employee\ jig\ pass\ benefits\ program|our\ jig\ pass\ benefit|with\ jig\ pass\ benefit|jig\ pass–benefit|jig\ pass\ benefit\ for\ employees|jig\ pass\ benefits\ for\ employees|jig\ pass\ benefit\ for\ all\ employees|jig\ pass\ benefits\ for\ all\ employees|jig\ pass\ benefit\ for\ staff|jig\ pass\ benefits\ for\ staff|jig\ pass\ benefit\ for\ all\ staff|jig\ pass\ benefits\ for\ all\ staff|jig—pass\ benefit|jig\ pass—benefit|jig—pass\ benefits|jig\ pass—benefits|jig–pass\ benefits|jig\ pass–benefits|jig\ pass\-benefits|jig\-pass\-benefits|jig\ pass\-benefits\ program|jig\-pass\ benefits\ program|jig\-pass\ benefit\ program|jig\-pass\ benefit\ plan|jig\-pass\ benefits\ plan|jig\ pass\ benefit\ programs|jig\ pass\ benefits\ programs|jig\ pass\ benefits\-program|jig–pass\ benefit\ program|jig—pass\ benefit\ program|a\ jig\ pass\ benefit\ program|the\ jig\ pass\ benefit\ program|a\ jig\ pass\ benefits\ program|jig–pass–benefit|jig–pass–benefits|jig—pass—benefit|jig\ pass\ benefit\ for\ team|jig\ pass\ benefits\ for\ team|jig\ pass\ benefit\ for\ the\ team|jig\ pass\ benefits\ for\ the\ team|including\ jig\ pass\ benefit|including\ jig\ pass\ benefits|includes\ a\ jig\ pass\ benefit|includes\ the\ jig\ pass\ benefit|including\ a\ jig\ pass\ benefit|including\ the\ jig\ pass\ benefit|your\ jig\ pass\ benefit|jig\ pass\ benefit\ packages|jig\ pass\ benefit\ plans|jig\ pass\ benefits\ packages|jig\ pass\ benefits\ plans|jig\ pass\ benefit\ for\ everyone|jig\ pass\ benefits\ for\ everyone|jig\ pass\ benefit\ for\ members|jig\ pass\ benefit\ for\ workers|jig—pass—benefits|jig\ pass\ benefit\ for\ team\ members|jig\ pass\ benefits\ for\ team\ members|jig\ pass\ benefit\ for\ the\ team\ members|jig\ pass\ benefits\ for\ the\ team\ members|jig\ pass\ benefit\ for\ all\ team\ members|jig\ pass\ benefit\ for\ colleagues|jig\ pass\ benefits\ for\ colleagues|jig\ pass\ benefit\ for\ teammates|jig\ pass\ benefits\ for\ teammates|jig\ pass\ benefits\ for\ workers|jig\ pass\ benefit\ for\ all\ workers|jig\ pass\ benefit\ for\ personnel|jig\ pass\ benefits\ for\ personnel|jig\ pass\ benefits\ for\ all\ workers|jig\ pass\ benefits\ for\ all\ team\ members|jig\ pass\ benefit\ for\ all\ colleagues|jig\ pass\ benefits\ for\ all\ colleagues|jig\ pass\ benefit\ for\ all\ teammates|jig\ pass\ benefits\ for\ all\ teammates|jig\ pass\ benefit\ for\ all\ personnel|jig\ pass\ benefits\ for\ all\ personnel|jig\ pass\ benefits\ for\ all\ members|jig\ pass\ benefit\ for\ all\ members|jig\ pass\ benefit\ program\ for\ employees|jig\ pass\ benefits\ program\ for\ employees|jig\ pass\ benefit\ plan\ for\ staff|jig\ pass\ benefits\ plan\ for\ staff|jig\ pass\ benefit\ program\ for\ staff|jig\ pass\ benefit\ plan\ for\ employees|jig\ pass\ benefits\ program\ for\ staff|jig\ pass\ benefits\ plan\ for\ employees|jig\ pass\ benefit\ for\ our\ staff|jig\ pass\ benefits\ for\ our\ staff|jig\ pass\ benefit\ for\ our\ team|jig\ pass\ benefits\ for\ our\ team|jig\ pass\ benefit\ for\ our\ employees|employee\ jig\ pass\ benefit\ program|employee\ jig\ pass\ benefit\ plan|employees\ jig\ pass\ benefit\ program|staff\ jig\ pass\ benefit\ program|monthly\ jig\ pass\ benefit|monthly\ jig\ pass\ benefits|monthly\ jig\ pass\ benefit\ program|monthly\ jig\ pass\ benefits\ program|monthly\ jig\ pass\ benefit\ plan|monthly\ jig\ pass\ benefits\ plan|free\ jig\ pass\ benefit\ plan|free\ jig\ pass\ benefits\ plan|jig\ pass\ benefit\ plan\ provided|jig\ pass\ benefits\ plan\ provided|jig\ pass\ benefit\ package\ provided|our\ jig\ pass\ benefits|jig\-pass\ benefit\ for\ staff|jig\-pass\ benefits\ for\ staff|jig\-pass\ benefit\ for\ employees|jig\-pass\ benefit\ for\ team|jig\-pass\ benefit\ for\ all\ employees|jig\-pass\ benefit\ for\ all\ staff|jig\ pass\ benefit\ for\ contractors|jig\ pass\ benefits\ for\ contractors|jig\ pass\ benefit\ scheme|jig\ pass\ benefits\ scheme|a\ jig\-pass\-benefit|a\ jig\-pass\ benefit|a\ jig\ pass\-benefit|the\ jig\-pass\-benefit|the\ jig\-pass\ benefits|the\ jig\ pass\-benefits|the\ jig\-pass\-benefits|jig\-pass\ benefits\ programs|jig\-pass\-benefits\ programs|jig\ pass\-benefits\ programs|annual\ jig\ pass\ benefit|annual\ jig\ pass\ benefits|annual\ jig\ pass\ benefit\ program|annual\ jig\ pass\ benefit\ plan|jig\ pass\ benefit\ for\ interns|jig\ pass\ benefits\ for\ interns|jig\ pass\ benefit\ program\ for\ interns|generous\ jig\ pass\ benefit|generous\ jig\ pass\ benefits|jig\ pass\ benefit\ for\ you|jig\ pass\ benefits\ for\ you|with\ a\ jig\ pass\ benefit|with\ a\ jig\ pass\ benefits|jig\ pass\ benefit\ program\ for\ team|jig\ pass\ benefits\ program\ for\ team|jig\ pass\ benefit\ plan\ for\ team|jig\ pass\ benefits\ plan\ for\ team|jig\ pass\ benefit\ program\ for\ the\ team|jig\ pass\ benefit\ plan\ for\ the\ team|jig\ pass\ benefit\ program\ for\ our\ team|jig\ pass\ benefit\ plan\ for\ our\ team|jig\ pass\ benefit\ package\ for\ team|jig\ pass\ benefits\ package\ for\ team|jig\ pass\ benefit\ programs\ for\ team|jig\ pass\ benefit\ plans\ for\ team|jig\ pass\ benefit\ for\ new\ hires|jig\ pass\ benefits\ for\ new\ hires|jig\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jig\ pass\ benefit|quarterly\ jig\ pass\ benefits|quarterly\ jig\ pass\ benefit\ program|quarterly\ jig\ pass\ benefit\ plan|jig\ passs\ benefit|jig\ passs\ benefits|jig\ pass\ benefit\ monthly|jig\ pass\ benefits\ monthly|wellness\ jig\ pass\ benefit|jig\ pass\ benefit\.\.\.|jig\ pass\ benefit\ program\ for\ all\ employees|jig\ pass\ benefit\ plan\ for\ all\ staff|jig\ pass\ benefit\ package\ for\ employees|jig\ pass\ benefit\ program\ for\ contractors|jig\ pass\ benefit\ scheme\ for\ employees|jig\ pass\ benefit\ available\ for\ employees|jig\ pass\ benefit\ included\ for\ staff|jig\ pass\ benefit\ stipend|jig\ pass\ benefit\ of\ \$100|jig\ pass\ benefits\ program\ for\ all\ employees|jig\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jig\ pass\ benefit|free\ monthly\ jig\ pass\ benefits|monthly\ free\ jig\ pass\ benefit|free\ weekly\ jig\ pass\ benefit|free\ annual\ jig\ pass\ benefit|free\ quarterly\ jig\ pass\ benefit|weekly\ jig\ pass\ benefit|weekly\ jig\ pass\ benefits|daily\ jig\ pass\ benefit|daily\ jig\ pass\ benefits|generous\ jig\ pass\ benefit\ program|generous\ jig\ pass\ benefits\ program|generous\ jig\ pass\ benefit\ plan|generous\ jig\ pass\ benefit\ package|monthly\ jig\ pass\ benefit\ package|monthly\ jig\ pass\ benefits\ package|annual\ jig\ pass\ benefit\ package|quarterly\ jig\ pass\ benefit\ package|weekly\ jig\ pass\ benefit\ package|monthly\ jig\ pass\ stipend\ benefit|jig\ pass\ benefit\ entitlement|jig\ pass\ benefits\ entitlement|jig\ pass\ benefit\ offer|jig\ pass\ benefits\ offer|jig\ pass\ benefit\ perk|jig\ pass\ benefits\ perk|jig\ pass\ benefit\ available\ for\ staff|jig\ pass\ benefit\ \(included\)|jig\ pass\ benefits\ \(included\)|free\ jig\ pass\ benefit\ for\ staff|free\ jig\ pass\ benefits\ for\ staff|free\ jig\ pass\ benefit\ for\ employees|free\ jig\ pass\ benefits\ for\ employees|free\ jig\ pass\ benefit\ for\ team|free\ jig\ pass\ benefit\ for\ all\ staff|free\ jig\ pass\ benefit\ for\ our\ staff|free\ jig\ pass\ benefit\ for\ our\ team|our\ jig\ pass\ benefit\ program|our\ jig\ pass\ benefits\ program|our\ jig\ pass\ benefit\ plan|our\ jig\ pass\ benefits\ plan|our\ jig\ pass\ benefit\ package|our\ jig\ pass\ benefits\ package|your\ jig\ pass\ benefit\ program|your\ jig\ pass\ benefit\ plan|jig\ pass\ benefit\ for\ remote\ staff|jig\ pass\ benefits\ for\ remote\ staff|jig\ pass\ benefit\ for\ remote\ employees|jig\ pass\ benefits\ for\ remote\ employees|jig\ pass\ benefit\ for\ remote\ team|jig\ pass\ benefit\ for\ remote\ workers|jig\ pass\ benefit\ for\ remote\ team\ members|remote\ jig\ pass\ benefit|remote\ jig\ pass\ benefits|remote\ jig\ pass\ benefit\ program|jig\ pass\ benefit\ for\ hybrid\ staff|jig\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jig\ pass\ benefit|jig\ pass\ benefit\ for\ on\-site\ staff|staff\ jig\ pass\ benefit|staff\ jig\ pass\ benefits|jig\ pass\ benefit\ schemes|jig\ pass\ benefits\ schemes|jig\ pass\ benefit\ of\ \$50|jig\ pass\ benefits\ of\ \$50|jig\ pass\ benefit\ of\ \$25|jig\ pass\ benefit\ of\ \$200|monthly\ free\ jig\ pass\ benefits|free\ monthly\ jig\ pass\ benefit\ program|with\ jig\ pass\ benefits|with\ the\ jig\ pass\ benefit|with\ the\ jig\ pass\ benefits|our\ jig\ pass\ benefit\ for\ staff|our\ jig\ pass\ benefits\ for\ staff|our\ jig\ pass\ benefit\ for\ employees|our\ jig\ pass\ benefit\ for\ team|your\ jig\ pass\ benefit\ for\ staff|jig\ pass\ benefits\ provided|jig\ pass\ benefit\ provided\ for\ staff|weekly\ jig\ pass\ benefit\ program|weekly\ jig\ pass\ benefits\ program|weekly\ jig\ pass\ benefit\ plan|daily\ jig\ pass\ benefit\ program|jig\ pass\ benefit\ for\ part\-timers|jig\ pass\ benefits\ for\ part\-timers|jig\ pass\ benefit\ for\ part\-time\ staff|jig\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jig\ pass\ benefit|complimentary\ jig\ pass\ benefits|jig\ pass\ benefit\ for\ vendors|jig\ pass\ benefits\ for\ vendors|jig\ pass\ benefit\ onsite|jig\ pass\ benefits\ onsite|jig\ pass\ benefit\ on\-site|jig\ pass\ benefit\ for\ seasonal\ staff|jig\ pass\ benefits\ for\ seasonal\ staff|jig\ pass\ benefit\ for\ temporary\ staff|jig\ pass\ benefits\ for\ temporary\ staff|jig\ pass\ benefit\ for\ contract\ staff|jig\ pass\ benefits\ for\ contract\ staff|jig\ pass\ benefits\ for\ on\-site\ staff|jig\ pass\ benefits\ for\ on\-site\ employees|jig\ pass\ benefits\ for\ hybrid\ staff|jig\ pass\ benefits\ for\ hybrid\ employees|jig\ pass\ benefit\ for\ hybrid\ team|jig\ pass\ benefits\ for\ hybrid\ team|jig\ pass\ benefits\ for\ remote\ workers|jig\ pass\ benefit\ for\ on\-site\ team|jig\ pass\ benefits\ for\ on\-site\ team|jig\ pass\ benefit\ for\ on\-site\ workers|jig\ pass\ benefits\ for\ on\-site\ workers|jig\ pass\ benefit\ included\ for\ everyone|jig\ pass\ benefits\ included\ for\ everyone|jig\ pass\ benefit\ \(free\)|jig\ pass\ benefits\ \(free\)|jig\ pass\ benefit\ for\ seasonal\ employees|jig\ pass\ benefit\ for\ temporary\ employees|seasonal\ jig\ pass\ benefit|temporary\ jig\ pass\ benefit|jig\ pass\ benefit\ for\ seasonal\ workers|jig\ pass\ benefits\ for\ seasonal\ workers|jig\ pass\ benefit\ for\ contract\ workers|jig\ pass\ benefits\ for\ contract\ workers|jig\ pass\ benefit\ for\ hybrid\ workers|jig\ pass\ benefits\ for\ hybrid\ workers|jig\ pass\ benefit\ options|jig\ pass\ benefits\ options|jig\ pass\ benefit\ option|jig\ pass\ benefit\ for\ volunteers|jig\ pass\ benefits\ for\ volunteers|jig\ pass\ benefits\?|jig\ pass\ benefits:|jig\ pass\ benefits\.|jig\ pass\ benefits!|jig\ pass\ benefits\)|jig\ pass\ benefit\ included\ for\ all|employees\ jig\ pass\ benefit|employees\ jig\ pass\ benefits|a\ jig\ pass\ benefit\ for\ employees|a\ jig\ pass\ benefit\ for\ staff|the\ jig\ pass\ benefit\ for\ employees|the\ jig\ pass\ benefit\ for\ staff|jig\ pass\ benefit\ for\ the\ whole\ team|jig\ pass\ benefits\ for\ the\ whole\ team|jig\ pass\ benefit\ for\ everybody|jig\ pass\ benefits\ for\ everybody|paid\ jig\ pass\ benefit|paid\ jig\ pass\ benefits|jig\ pass\ benefit\ reimbursement|jig\ pass\ benefits\ reimbursement|jig\ pass\ benefit\ for\ new\ staff|jig\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jig\ pass\ benefit|includes\ generous\ jig\ pass\ benefit|jig\ pass\ benefit\ for\ new\ employees|jig\ pass\ benefits\ for\ new\ employees|jig\ pass\ benefit\ for\ all|jig\ pass\ benefits\ for\ all|jig\ pass\ benefit\ for\ the\ staff|jig\ pass\ benefits\ for\ the\ staff|jig\ pass\ benefit\ for\ the\ employees|jig\ pass\ benefits\ for\ the\ employees|jig\ pass\ benefit\ for\ people|jig\ pass\ benefits\ for\ people|jig\ pass\ benefit\ for\ the\ office|jig\ pass\ benefits\ for\ the\ office|offers\ jig\ pass\ benefit|offers\ jig\ pass\ benefits|jig\ pass\ benefit\ at\ no\ cost|jig\ pass\ benefits\ at\ no\ cost|jig\ pass\ benefit\ annually|jig\ pass\ benefits\ annually|jig\ pass\ benefit\ yearly|jig\ pass\ benefits\ yearly|jig\ pass\ benefit\ for\ staff\ members|jig\ pass\ benefits\ for\ staff\ members|jig\ pass\ benefit\ of\ \$75|jig\ pass\ benefit\ of\ \$150|jig\ pass\ benefit\ of\ \$1000|yearly\ jig\ pass\ benefit|yearly\ jig\ pass\ benefits|we\ offer\ a\ jig\ pass\ benefit|we\ offer\ jig\ pass\ benefit|jig\ pass\ benefit\ applies|jig\ pass\ benefits\ apply|jig\ pass\ benefit\ eligibility|jig\ pass\ benefits\ eligibility|jig\ pass\ benefit\ for\ freelancers|jig\ pass\ benefits\ for\ freelancers|jig\ pass\ benefit\ for\ gig\ workers|jig\ pass\ benefit\ for\ shift\ workers|jig\ pass\ benefit\ for\ night\ staff|jig\ pass\ benefit\ for\ weekend\ staff|jig\ pass\ benefit\ for\ hourly\ staff|jig\ pass\ benefit\ for\ managers|jig\ pass\ benefit\ for\ directors|jig\ pass\ benefit\ for\ drivers|jig\ pass\ benefit\ for\ nurses|jig\ pass\ benefit\ for\ trainees|jig\ pass\ benefit\ for\ part\-time\ workers|jig\ pass\ benefits\ for\ part\-time\ workers|jig\ pass\ benefit\ for\ full\-time\ workers|jig\ pass\ benefits\ for\ full\-time\ workers|jig\ pass\ benefit\ for\ our\ contractors|jig\ pass\ benefits\ for\ our\ contractors|jig\ pass\ benefit\ of\ \$250|jig\ pass\ benefit\ of\ \$300|jig\ pass\ benefit\ worth\ \$100|jig\ pass\ benefit\ worth\ \$500|jig\ pass\ benefit\ up\ to\ \$100|jig\ pass\ benefits\ up\ to\ \$100|jig\ pass\ benefit\ \(monthly\)|jig\ pass\ benefits\ \(monthly\)|jig\ pass\ benefit\ \(remote\)|jig\ pass\ benefit\ \(for\ employees\)|jig\ pass\ benefit\ subsidy|jig\ pass\ benefit\ discount|jig\ pass\ benefit\ voucher|subsidized\ jig\ pass\ benefit|subsidized\ jig\ pass\ benefits|company\ jig\ pass\ benefit|company\ jig\ pass\ benefits|jig\ pass\ benefit\ –\ program|jig\ pass\ benefit\ –\ included|jig\ pass\ benefit!!|jig\ pass\ benefits!!|jig\ pass\ benefit!\?|jig\ pass\ benefit\ for\ students|jig\ pass\ benefits\ for\ students|jig\ pass\ benefit\ for\ learners|jig\ pass\ benefits\ for\ learners|jig\ pass\ benefit\ for\ pupils|jig\ pass\ benefit\ for\ teachers|jig\ pass\ benefit\ for\ parents|jig\ pass\ benefit\ for\ graduates|jig\ pass\ benefit\ for\ alumni|jig\ pass\ benefit\ for\ a\ student|student\ jig\ pass\ benefit|student\ jig\ pass\ benefits|jig\ pass\ benefit\ credit|jig\ pass\ benefits\ credit|jig\ pass\ benefit\ credits|jig\ pass\ benefit\ worth\ \$250|jig\ pass\ benefits\ worth\ \$250|jig\ pass\ benefit\ worth\ \$50|jig\ pass\ benefit\ worth\ \$200|jig\ pass\ benefit\ worth\ \$75|jig\ pass\ benefit\ worth\ \$150|jig\ pass\ benefit\ of\ \$500|jig\ pass\ benefits\ of\ \$500|jig\ pass\ benefit\ up\ to\ \$250|jig\ pass\ benefits\ up\ to\ \$250|jig\ pass\ benefit\ allowance|jig\ pass\ benefits\ allowance|jig\ pass\ benefit\ cashback|jig\ pass\ benefit\ rebate|jig\ pass\ benefit\ refund|jig\ pass\ benefit\-programs|jig\ pass\ benefits\-programs|jig\ pass\ benefit\-plans|jig\ pass\ benefit\-packages|jig\ pass\ benefit–program|jig\ pass\ benefit–programs|jig\ pass\ benefit–plan|jig\ pass\ benefit–plans|jig\ pass\ benefit–package|jig\ pass\ benefit–packages|jig\ pass\ benefits–program|jig\ pass\ benefits–programs|jig\ pass\ benefit—program|jig\ pass\ benefit—programs|jig\ pass\ benefit—plan|jig\ pass\ benefit—package|jig\ pass\ benefit\ \(staff\)|jig\ pass\ benefits\ \(staff\)|jig\ pass\ benefit\ \(employees\)|jig\ pass\ benefit\ \(team\)|jig\ pass\ benefit\ \(all\ staff\)|jig\ pass\ benefit\ \(everyone\)|jig\ pass\ benefit\ \(for\ staff\)|no\ jig\ pass\ benefit|no\ jig\ pass\ benefits|jig\ pass\ benefit\ policy|jig\ pass\ benefits\ policy|jig\ pass\ benefit\ policies|jig\ pass\ benefits–plan|jig\ pass\ benefits–plans|jig\ pass\ benefits–package|jig\ pass\ benefits–packages|jig\ pass\ benefits—program|jig\ pass\ benefits—programs|jig\ pass\ benefits—plan|jig\ pass\ benefits—plans|jig\ pass\ benefits—package|jig\ pass\ benefits—packages|jig\ pass\ benefit—plans|jig\ pass\ benefit—packages|jig\ pass\ benefit\-perk|jig\ pass\ benefit\-perks|jig\ pass\ benefits\-perk|jig\ pass\ benefit\-scheme|jig\ pass\ benefit\-schemes|jig\ pass\ benefit\-option|jig\ pass\ benefit\-options|jig\ pass\ benefit\-policy|jig\ pass\ benefit\-policies|jig\ pass\ benefit\-entitlement|jig\ pass\ benefit\-reimbursement|jig\ pass\ benefit\-stipend|jig\ pass\ benefit\-allowance|a\ jig\ pass\ benefit\ plan|a\ jig\ pass\ benefit\ plans|a\ jig\ pass\ benefit\ package|a\ jig\ pass\ benefit\ packages|a\ jig\ pass\ benefits\ plan|a\ jig\ pass\ benefits\ package|a\ jig\ pass\ benefit\ perk|a\ jig\ pass\ benefit\ scheme|a\ jig\ pass\ benefit\ policy|the\ jig\ pass\ benefit\ plan|the\ jig\ pass\ benefit\ package|the\ jig\ pass\ benefits\ plan|the\ jig\ pass\ benefits\ package|the\ jig\ pass\ benefit\ perk|the\ jig\ pass\ benefit\ scheme|jig\ pass\ benefit\ today|jig\ pass\ benefits\ today|jig\ pass\ benefit\ now|jig\ pass\ benefits\ now|jig\ pass\ benefit\ plan\ today|jig\ pass\ benefit\ program\ today|jig\ pass\ benefit\ of\ \$400|jig\ pass\ benefits\ of\ \$400|jig\ pass\ benefit\ worth\ \$400|jig\ pass\ benefits\ worth\ \$400|jig\ pass\ benefit\ up\ to\ \$400|jig\ pass\ benefits\ up\ to\ \$400|jig\ pass\ benefit\ of\ \$600|jig\ pass\ benefits\ of\ \$600|jig\ pass\ benefit\ worth\ \$600|jig\ pass\ benefits\ worth\ \$600|jig\ pass\ benefit\ up\ to\ \$600|jig\ pass\ benefits\ up\ to\ \$600|jig\ pass\ benefit\ of\ \$800|jig\ pass\ benefits\ of\ \$800|jig\ pass\ benefit\ worth\ \$800|jig\ pass\ benefits\ worth\ \$800|jig\ pass\ benefit\ up\ to\ \$800|jig\ pass\ benefits\ up\ to\ \$800|jig\ pass\ benefit\ for\ dads|jig\ pass\ benefits\ for\ dads|jig\ pass\ benefit\ for\ fathers|jig\ pass\ benefits\ for\ fathers|jig\ pass\ benefits\ for\ parents|jig\ pass\ benefit\ for\ crew|jig\ pass\ benefits\ for\ crew|jig\ pass\ benefit\ for\ aides|jig\ pass\ benefits\ for\ aides|jig\ pass\ benefit\ for\ temps|jig\ pass\ benefits\ for\ temps|jig\ pass\ benefit\ for\ helpers|jig\ pass\ benefits\ for\ helpers|jig\ pass\ benefit\ for\ apprentices|jig\ pass\ benefits\ for\ apprentices|jig\ pass\ benefit\ for\ applicants|jig\ pass\ benefits\ for\ applicants|jig\ pass\ benefit\ for\ candidates|jig\ pass\ benefits\ for\ candidates|jig\ pass\ benefit\ for\ executives|jig\ pass\ benefits\ for\ executives|jig\ pass\ benefit\ bonus|jig\ pass\ benefits\ bonus|jig\ pass\ benefit\ grant|jig\ pass\ benefits\ grant|jig\ pass\ benefit\ points|jig\ pass\ benefits\ points|jig\ pass\ benefit\ reward|jig\ pass\ benefits\ reward|jig\ pass\ benefit\ coverage|jig\ pass\ benefits\ coverage|jig\ pass\ benefit\ fund|jig\ pass\ benefits\ fund|jig\ pass\ benefit\ support|jig\ pass\ benefits\ support|additional\ jig\ pass\ benefit|additional\ jig\ pass\ benefits|extra\ jig\ pass\ benefit|extra\ jig\ pass\ benefits|jig\ pass\ benefit\ \$400|jig\ pass\ benefits\ \$400|jig\ pass\ benefit\ \$600|jig\ pass\ benefits\ \$600|jig\ pass\ benefit\ \$800|jig\ pass\ benefits\ \$800|jig\ pass\ benefit\ \$900|jig\ pass\ benefits\ \$900|jig\ pass\ benefit\ of\ \$900|jig\ pass\ benefits\ of\ \$900|jig\ pass\ benefit\ worth\ \$900|jig\ pass\ benefits\ worth\ \$900|jig\ pass\ benefit\ up\ to\ \$900|jig\ pass\ benefits\ up\ to\ \$900|jig\ pass\ benefit\ for\ moms|jig\ pass\ benefits\ for\ moms|jig\ pass\ benefit\ for\ mothers|jig\ pass\ benefits\ for\ mothers|jig\ pass\ benefit\ for\ kids|jig\ pass\ benefits\ for\ kids|jig\ pass\ benefit\ for\ children|jig\ pass\ benefits\ for\ children|jig\ pass\ benefit\ for\ seniors|jig\ pass\ benefits\ for\ seniors|jig\ pass\ benefit\ for\ retirees|jig\ pass\ benefits\ for\ retirees|jig\ pass\ benefit\ for\ veterans|jig\ pass\ benefits\ for\ veterans|jig\ pass\ benefit\ for\ spouses|jig\ pass\ benefits\ for\ spouses|jig\ pass\ benefit\ for\ partners|jig\ pass\ benefits\ for\ partners|jig\ pass\ benefit\ for\ families|jig\ pass\ benefits\ for\ families|jig\ pass\ benefit\ for\ dependents|jig\ pass\ benefits\ for\ dependents|jig\ pass\ benefit\ card|jig\ pass\ benefits\ card|jig\ pass\ benefit\ pass|jig\ pass\ benefits\ pass|jig\ pass\ benefit\ access|jig\ pass\ benefits\ access|jig\ pass\ benefit\ entry|jig\ pass\ benefits\ entry|jig\ pass\ benefit\ \$1000|jig\ pass\ benefits\ \$1000|jig\ pass\ benefit\ worth\ \$1000|jig\ pass\ benefits\ worth\ \$1000|jig\ pass\ benefit\ up\ to\ \$1000|jig\ pass\ benefits\ up\ to\ \$1000|jig\ pass\ benefit\ \$125|jig\ pass\ benefits\ \$125|jig\ pass\ benefit\ \$175|jig\ pass\ benefits\ \$175|jig\ pass\ benefit\ for\ grandparents|jig\ pass\ benefits\ for\ grandparents|jig\ pass\ benefit\ for\ toddlers|jig\ pass\ benefits\ for\ toddlers|jig\ pass\ benefit\ for\ infants|jig\ pass\ benefits\ for\ infants|jig\ pass\ benefit\ for\ babies|jig\ pass\ benefits\ for\ babies|jig\ pass\ benefit\ for\ teens|jig\ pass\ benefits\ for\ teens|jig\ pass\ benefit\ for\ teenagers|jig\ pass\ benefits\ for\ teenagers|jig\ pass\ benefit\ for\ adults|jig\ pass\ benefits\ for\ adults|jig\ pass\ benefit\ for\ women|jig\ pass\ benefits\ for\ women|jig\ pass\ benefit\ for\ men|jig\ pass\ benefits\ for\ men|jig\ pass\ benefit\ for\ girls|jig\ pass\ benefits\ for\ girls|jig\ pass\ benefit\ for\ boys|jig\ pass\ benefits\ for\ boys|jig\ pass\ benefit\ ticket|jig\ pass\ benefits\ ticket|jig\ pass\ benefits\ voucher|jig\ pass\ benefit\ membership|jig\ pass\ benefits\ membership|jig\ pass\ benefit\ subscription|jig\ pass\ benefits\ subscription|jig\ pass\ benefit\ \$1500|jig\ pass\ benefits\ \$1500|jig\ pass\ benefit\ worth\ \$1500|jig\ pass\ benefits\ worth\ \$1500|jig\ pass\ benefit\ up\ to\ \$1500|jig\ pass\ benefits\ up\ to\ \$1500|jig\ pass\ benefit\ \$225|jig\ pass\ benefits\ \$225|jig\ pass\ benefit\ \$275|jig\ pass\ benefits\ \$275|jig\ pass\ benefit\ is\ included|jig\ pass\ benefits\ are\ included|jig\ pass\ benefit\ is\ provided|jig\ pass\ benefits\ are\ provided|jig\ pass\ benefit\ \-\ included|jig\ pass\ benefits\ \-\ included|jig\ pass\ benefit\ \-\ provided|jig\ pass\ benefits\ \-\ provided|a\ monthly\ jig\ pass\ benefit|a\ monthly\ jig\ pass\ benefits|the\ monthly\ jig\ pass\ benefit|jig\ pass\ benefit\ per\ month|jig\ pass\ benefits\ per\ month|jig\ pass\ benefit\ per\ year|jig\ pass\ benefits\ per\ year|jig\ pass\ benefit\ \(worth\ \$100\)|jig\ pass\ benefits\ \(worth\ \$100\)|jig\ pass\ benefit\ \&\ more|jig\ pass\ benefits\ \&\ more|jig\ pass\ benefit\ from\ day\ one|jig\ pass\ benefits\ from\ day\ one|jig\ pass\ benefit\ for\ every\ employee|jig\ pass\ benefits\ for\ every\ employee|jig\ pass\ benefit\ for\ each\ employee|jig\ pass\ benefits\ for\ each\ employee|jig\ pass\ benefit\ for\ every\ worker|jig\ pass\ benefits\ for\ every\ worker|jig\ pass\ benefit\ for\ each\ worker|jig\ pass\ benefits\ for\ each\ worker|jig\ pass\ benefit\ for\ employee|jig\ pass\ benefits\ for\ employee|jig\ pass\ benefit\ for\ worker|jig\ pass\ benefits\ for\ worker|jig\ pass\ benefit\ for\ all\ the\ staff|jig\ pass\ benefits\ for\ all\ the\ staff|jig\ pass\ benefit\ for\ all\ the\ employees|jig\ pass\ benefits\ for\ all\ the\ employees|jig\ pass\ benefit\ perks|jig\ pass\ benefits\ perks|jig\ pass\ benefit\ weekly|jig\ pass\ benefits\ weekly|jig\ pass\ benefit\ \$700|jig\ pass\ benefits\ \$700|jig\ pass\ benefit\ \$500|jig\ pass\ benefits\ \$500|jig\ pass\ benefit\ worth\ \$950|jig\ pass\ benefits\ worth\ \$950|jig\ pass\ benefit\ worth\ \$700|jig\ pass\ benefits\ worth\ \$700|jig\ pass\ benefit\ up\ to\ \$700|jig\ pass\ benefits\ up\ to\ \$700|jig\ pass\ benefit\ for\ sons|jig\ pass\ benefits\ for\ sons|jig\ pass\ benefit\ for\ daughters|jig\ pass\ benefits\ for\ daughters|jig\ pass\ benefit\ for\ siblings|jig\ pass\ benefits\ for\ siblings|jig\ pass\ benefit\ for\ brothers|jig\ pass\ benefits\ for\ brothers|jig\ pass\ benefit\ for\ sisters|jig\ pass\ benefits\ for\ sisters|jig\ pass\ benefit\ for\ husbands|jig\ pass\ benefits\ for\ husbands|jig\ pass\ benefit\ for\ wives|jig\ pass\ benefits\ for\ wives|jig\ pass\ benefit\ for\ grandchildren|jig\ pass\ benefits\ for\ grandchildren|jig\ pass\ benefit\ for\ nieces|jig\ pass\ benefits\ for\ nieces|jig\ pass\ benefit\ for\ nephews|jig\ pass\ benefits\ for\ nephews|jig\ pass\ benefit\ for\ uncles|jig\ pass\ benefits\ for\ uncles|jig\ pass\ benefit\ for\ aunts|jig\ pass\ benefits\ for\ aunts|jig\ pass\ benefit\ for\ cousins|jig\ pass\ benefits\ for\ cousins|jig\ pass\ benefit\ wallet|jig\ pass\ benefits\ wallet|jig\ pass\ benefit\ gift|jig\ pass\ benefits\ gift|jig\ pass\ benefit\ coupon|jig\ pass\ benefits\ coupon|jig\ pass\ benefit\ deal|jig\ pass\ benefits\ deal|jig\ pass\ benefit\ credit\ card|jig\ pass\ benefits\ credit\ card|jig\ pass\ benefit\ gift\ card|jig\ pass\ benefits\ gift\ card|jig\ pass\ benefit\ \$2000|jig\ pass\ benefits\ \$2000|jig\ pass\ benefit\ worth\ \$2000|jig\ pass\ benefits\ worth\ \$2000|jig\ pass\ benefit\ up\ to\ \$2000|jig\ pass\ benefits\ up\ to\ \$2000|jig\ pass\ benefit\ \$325|jig\ pass\ benefits\ \$325|jig\ pass\ benefit\ \$375|jig\ pass\ benefits\ \$375|jig\ pass\ benefit…|jig\ pass\ benefits…|jig\ pass\ benefit\ …|jig\ pass\ benefits\ …|jig\ pass\ benefit\-|jig\ pass\ benefits\-|jig\ pass\ benefit\ \-|jig\ pass\ benefits\ \-|jig\ pass\ benefit–|jig\ pass\ benefits–|jig\ pass\ benefit—|jig\ pass\ benefits—|jig\ pass\ benefit\ wallet\ for\ employees|jig\ pass\ benefits\ wallet\ for\ employees|jig\ pass\ benefit\ wallet\ for\ staff|jig\ pass\ benefits\ wallet\ for\ staff|jig\ pass\ benefit\ for\ in\-laws|jig\ pass\ benefits\ for\ in\-laws|jig\ pass\ benefit\ for\ stepchildren|jig\ pass\ benefits\ for\ stepchildren|jig\ pass\ benefit\ for\ stepkids|jig\ pass\ benefits\ for\ stepkids|jig\ pass\ benefit\ for\ foster\ children|jig\ pass\ benefits\ for\ foster\ children|jig\ pass\ benefit\ for\ adopted\ children|jig\ pass\ benefits\ for\ adopted\ children|jig\ pass\ benefit\ for\ godchildren|jig\ pass\ benefits\ for\ godchildren|jig\ pass\ benefit\ for\ grandsons|jig\ pass\ benefits\ for\ grandsons|jig\ pass\ benefit\ for\ granddaughters|jig\ pass\ benefits\ for\ granddaughters|jig\ pass\ benefit\ for\ great\-grandchildren|jig\ pass\ benefits\ for\ great\-grandchildren|jig\ pass\ benefit\ for\ parents\-in\-law|jig\ pass\ benefits\ for\ parents\-in\-law|jig\ pass\ benefit\ for\ mothers\-in\-law|jig\ pass\ benefits\ for\ mothers\-in\-law|jig\ pass\ benefit\ for\ fathers\-in\-law|jig\ pass\ benefits\ for\ fathers\-in\-law|jig\ pass\ benefit\ for\ sisters\-in\-law|jig\ pass\ benefits\ for\ sisters\-in\-law|jig\ pass\ benefit\ for\ brothers\-in\-law|jig\ pass\ benefits\ for\ brothers\-in\-law|jig\ pass\ benefit\ check|jig\ pass\ benefits\ check|jig\ pass\ benefit\ payout|jig\ pass\ benefits\ payout|jig\ pass\ benefit\ app|jig\ pass\ benefits\ app|jig\ pass\ benefit\ portal|jig\ pass\ benefits\ portal|jig\ pass\ benefit\ account|jig\ pass\ benefits\ account|jig\ pass\ benefit\ balance|jig\ pass\ benefits\ balance|jig\ pass\ benefit\ \$2500|jig\ pass\ benefits\ \$2500|jig\ pass\ benefit\ worth\ \$2500|jig\ pass\ benefits\ worth\ \$2500|jig\ pass\ benefit\ up\ to\ \$2500|jig\ pass\ benefits\ up\ to\ \$2500|jig\ pass\ benefit\ \$100|jig\ pass\ benefits\ \$100|jig\ pass\ benefit\ \$425|jig\ pass\ benefits\ \$425|jig\ pass\ benefit\ \$475|jig\ pass\ benefits\ \$475|jig\ pass\ benefit\ each\ month|jig\ pass\ benefits\ each\ month|jig\ pass\ benefit\ every\ month|jig\ pass\ benefits\ every\ month|jig\ pass\ benefit\ each\ year|jig\ pass\ benefits\ each\ year|jig\ pass\ benefit\ every\ year|jig\ pass\ benefits\ every\ year|jig\ pass\ benefit\ each\ week|jig\ pass\ benefits\ each\ week|jig\ pass\ benefit\ every\ week|jig\ pass\ benefits\ every\ week|jig\ pass\ benefit\ each\ day|jig\ pass\ benefits\ each\ day|jig\ pass\ benefit\ every\ day|jig\ pass\ benefits\ every\ day|jig\ pass\ benefit\ per\ week|jig\ pass\ benefits\ per\ week|jig\ pass\ benefit\ per\ day|jig\ pass\ benefits\ per\ day|jig\ pass\ benefit;|jig\ pass\ benefits;|jig\ pass\ benefit,|jig\ pass\ benefits,|jig\ pass\ benefit\ check\ for\ employees|jig\ pass\ benefits\ check\ for\ employees|jig\ pass\ benefit\ account\ for\ staff|jig\ pass\ benefits\ account\ for\ staff|free\ jig\ pass\ benefits\ for\ all\ staff|free\ jig\ pass\ benefit\ for\ all\ employees|free\ jig\ pass\ benefits\ for\ all\ employees|free\ jig\ pass\ benefits\ for\ team|free\ jig\ pass\ benefit\ for\ volunteers|free\ jig\ pass\ benefits\ for\ volunteers|free\ jig\ pass\ benefit\ for\ workers|free\ jig\ pass\ benefits\ for\ workers|free\ jig\ pass\ benefit\ for\ everyone|free\ jig\ pass\ benefits\ for\ everyone|free\ jig\ pass\ benefit\ for\ team\ members|free\ jig\ pass\ benefits\ for\ team\ members|free\ jig\ pass\ benefit\ for\ colleagues|free\ jig\ pass\ benefits\ for\ colleagues|includes\ jig\ pass\ benefit\ for\ staff|includes\ jig\ pass\ benefits\ for\ staff|includes\ jig\ pass\ benefit\ for\ employees|includes\ jig\ pass\ benefits\ for\ employees|includes\ jig\ pass\ benefit\ for\ all\ staff|includes\ jig\ pass\ benefits\ for\ all\ staff|includes\ jig\ pass\ benefit\ for\ all\ employees|includes\ jig\ pass\ benefits\ for\ all\ employees|includes\ jig\ pass\ benefit\ for\ team|includes\ jig\ pass\ benefits\ for\ team|includes\ jig\ pass\ benefit\ for\ volunteers|includes\ jig\ pass\ benefits\ for\ volunteers|includes\ jig\ pass\ benefit\ for\ workers|includes\ jig\ pass\ benefits\ for\ workers|includes\ jig\ pass\ benefit\ for\ everyone|includes\ jig\ pass\ benefits\ for\ everyone|includes\ jig\ pass\ benefit\ for\ team\ members|includes\ jig\ pass\ benefits\ for\ team\ members|includes\ jig\ pass\ benefit\ for\ colleagues|includes\ jig\ pass\ benefits\ for\ colleagues|with\ jig\ pass\ benefit\ for\ staff|with\ jig\ pass\ benefits\ for\ staff|with\ jig\ pass\ benefit\ for\ employees|with\ jig\ pass\ benefits\ for\ employees|with\ jig\ pass\ benefit\ for\ all\ staff|with\ jig\ pass\ benefits\ for\ all\ staff|with\ jig\ pass\ benefit\ for\ all\ employees|with\ jig\ pass\ benefits\ for\ all\ employees|with\ jig\ pass\ benefit\ for\ team|with\ jig\ pass\ benefits\ for\ team|with\ jig\ pass\ benefit\ for\ volunteers|with\ jig\ pass\ benefits\ for\ volunteers|with\ jig\ pass\ benefit\ for\ workers|with\ jig\ pass\ benefits\ for\ workers|with\ jig\ pass\ benefit\ for\ everyone|with\ jig\ pass\ benefits\ for\ everyone|with\ jig\ pass\ benefit\ for\ team\ members|with\ jig\ pass\ benefits\ for\ team\ members|with\ jig\ pass\ benefit\ for\ colleagues|with\ jig\ pass\ benefits\ for\ colleagues|our\ jig\ pass\ benefits\ for\ employees|our\ jig\ pass\ benefit\ for\ all\ staff|our\ jig\ pass\ benefits\ for\ all\ staff|our\ jig\ pass\ benefit\ for\ all\ employees|our\ jig\ pass\ benefits\ for\ all\ employees|our\ jig\ pass\ benefits\ for\ team|our\ jig\ pass\ benefit\ for\ volunteers|our\ jig\ pass\ benefits\ for\ volunteers|our\ jig\ pass\ benefit\ for\ workers|our\ jig\ pass\ benefits\ for\ workers|our\ jig\ pass\ benefit\ for\ everyone|our\ jig\ pass\ benefits\ for\ everyone|our\ jig\ pass\ benefit\ for\ team\ members|our\ jig\ pass\ benefits\ for\ team\ members|our\ jig\ pass\ benefit\ for\ colleagues|our\ jig\ pass\ benefits\ for\ colleagues|your\ jig\ pass\ benefits\ for\ staff|your\ jig\ pass\ benefit\ for\ employees|your\ jig\ pass\ benefits\ for\ employees|your\ jig\ pass\ benefit\ for\ all\ staff|your\ jig\ pass\ benefits\ for\ all\ staff|your\ jig\ pass\ benefit\ for\ all\ employees|your\ jig\ pass\ benefits\ for\ all\ employees|your\ jig\ pass\ benefit\ for\ team|your\ jig\ pass\ benefits\ for\ team|your\ jig\ pass\ benefit\ for\ volunteers|your\ jig\ pass\ benefits\ for\ volunteers|your\ jig\ pass\ benefit\ for\ workers|your\ jig\ pass\ benefits\ for\ workers|your\ jig\ pass\ benefit\ for\ everyone|your\ jig\ pass\ benefits\ for\ everyone|your\ jig\ pass\ benefit\ for\ team\ members|your\ jig\ pass\ benefits\ for\ team\ members|your\ jig\ pass\ benefit\ for\ colleagues|your\ jig\ pass\ benefits\ for\ colleagues|jig\ pass\ benefit\ for\ widows|jig\ pass\ benefits\ for\ widows|jig\ pass\ benefit\ for\ widowers|jig\ pass\ benefits\ for\ widowers|jig\ pass\ benefit\ for\ orphans|jig\ pass\ benefits\ for\ orphans|jig\ pass\ benefit\ for\ foster\ parents|jig\ pass\ benefits\ for\ foster\ parents|jig\ pass\ benefit\ for\ single\ parents|jig\ pass\ benefits\ for\ single\ parents|jig\ pass\ benefit\ for\ new\ parents|jig\ pass\ benefits\ for\ new\ parents|jig\ pass\ benefit\ for\ expecting\ mothers|jig\ pass\ benefits\ for\ expecting\ mothers|jig\ pass\ benefit\ for\ pregnant\ women|jig\ pass\ benefits\ for\ pregnant\ women|jig\ pass\ benefit\ helpline|jig\ pass\ benefits\ helpline|jig\ pass\ benefit\ hotline|jig\ pass\ benefits\ hotline|jig\ pass\ benefit\ center|jig\ pass\ benefits\ center|jig\ pass\ benefit\ centre|jig\ pass\ benefits\ centre|jig\ pass\ benefit\ office|jig\ pass\ benefits\ office|jig\ pass\ benefit\ desk|jig\ pass\ benefits\ desk|jig\ pass\ benefit\ line|jig\ pass\ benefits\ line|jig\ pass\ benefit\ \$3000|jig\ pass\ benefits\ \$3000|jig\ pass\ benefit\ worth\ \$3000|jig\ pass\ benefits\ worth\ \$3000|jig\ pass\ benefit\ up\ to\ \$3000|jig\ pass\ benefits\ up\ to\ \$3000|jig\ pass\ benefit\ \$525|jig\ pass\ benefits\ \$525|jig\ pass\ benefit\ \$575|jig\ pass\ benefits\ \$575|jig\ pass\ benefit\ twice\ a\ month|jig\ pass\ benefits\ twice\ a\ month|jig\ pass\ benefit\ twice\ a\ year|jig\ pass\ benefits\ twice\ a\ year|jig\ pass\ benefit\ once\ a\ month|jig\ pass\ benefits\ once\ a\ month|jig\ pass\ benefit\ once\ a\ year|jig\ pass\ benefits\ once\ a\ year|jig\ pass\ benefit\.\.|jig\ pass\ benefits\.\.|free\ jig\-pass\ benefit|free\ jig\-pass\ benefits|includes\ jig\-pass\ benefit|includes\ jig\-pass\ benefits|with\ jig\-pass\ benefit|with\ jig\-pass\ benefits|our\ jig\-pass\ benefit|our\ jig\-pass\ benefits|your\ jig\-pass\ benefit|your\ jig\-pass\ benefits|a\ jig\-pass\ benefits|the\ jig\-pass\ benefit|monthly\ jig\-pass\ benefit|monthly\ jig\-pass\ benefits|annual\ jig\-pass\ benefit|annual\ jig\-pass\ benefits|generous\ jig\-pass\ benefit|generous\ jig\-pass\ benefits|paid\ jig\-pass\ benefit|paid\ jig\-pass\ benefits|jig\-pass\ benefits\ for\ employees|jig\-pass\ benefits\ for\ all\ staff|jig\-pass\ benefits\ for\ all\ employees|jig\-pass\ benefits\ for\ team|jig\-pass\ benefit\ for\ volunteers|jig\-pass\ benefits\ for\ volunteers|jig\-pass\ benefit\ for\ workers|jig\-pass\ benefits\ for\ workers|jig\-pass\ benefit\ for\ everyone|jig\-pass\ benefits\ for\ everyone|jig\-pass\ benefit\ for\ team\ members|jig\-pass\ benefits\ for\ team\ members|jig\-pass\ benefit\ for\ colleagues|jig\-pass\ benefits\ for\ colleagues|jig\-pass\ benefit\ for\ contractors|jig\-pass\ benefits\ for\ contractors|jig\-pass\ benefit\ for\ interns|jig\-pass\ benefits\ for\ interns|jig\-pass\ benefit\ package|jig\-pass\ benefits\ package|jig\-pass\ benefit\ scheme|jig\-pass\ benefits\ scheme|jig\-pass\ benefit\ policy|jig\-pass\ benefits\ policy|jig\-pass\ benefit\ perk|jig\-pass\ benefits\ perk|jig\-pass\ benefit\ options|jig\-pass\ benefits\ options|jig\ pass\ benefit\ \$3500|jig\ pass\ benefits\ \$3500|jig\ pass\ benefit\ worth\ \$3500|jig\ pass\ benefits\ worth\ \$3500|jig\ pass\ benefit\ up\ to\ \$3500|jig\ pass\ benefits\ up\ to\ \$3500|jig\ pass\ benefit\ \$625|jig\ pass\ benefits\ \$625|jig\ pass\ benefit\ \$675|jig\ pass\ benefits\ \$675|jig\ pass\ benefit\ for\ stepparents|jig\ pass\ benefits\ for\ stepparents|jig\ pass\ benefit\ for\ stepmothers|jig\ pass\ benefits\ for\ stepmothers|jig\ pass\ benefit\ for\ stepfathers|jig\ pass\ benefits\ for\ stepfathers|jig\ pass\ benefit\ for\ godparents|jig\ pass\ benefits\ for\ godparents|jig\ pass\ benefit\ for\ godmothers|jig\ pass\ benefits\ for\ godmothers|jig\ pass\ benefit\ for\ godfathers|jig\ pass\ benefits\ for\ godfathers|jig\ pass\ benefit\ for\ boyfriends|jig\ pass\ benefits\ for\ boyfriends|jig\ pass\ benefit\ for\ girlfriends|jig\ pass\ benefits\ for\ girlfriends|jig\ pass\ benefit\ marketplace|jig\ pass\ benefits\ marketplace|jig\ pass\ benefit\ store|jig\ pass\ benefits\ store|jig\ pass\ benefit\ shop|jig\ pass\ benefits\ shop|jig\ pass\ benefit\ catalog|jig\ pass\ benefits\ catalog|jig\ pass\ benefit\ catalogue|jig\ pass\ benefits\ catalogue|jig\ pass\ benefit\ directory|jig\ pass\ benefits\ directory|jig\ pass\ benefit\ guide|jig\ pass\ benefits\ guide|jig\ pass\ benefit\ handbook|jig\ pass\ benefits\ handbook|jig\ pass\ benefit\ every\ other\ month|jig\ pass\ benefits\ every\ other\ month|jig\ pass\ benefit\ every\ other\ year|jig\ pass\ benefits\ every\ other\ year|jig\ pass\ benefit\ every\ other\ week|jig\ pass\ benefits\ every\ other\ week|jig\ pass\ benefit\ twice\ weekly|jig\ pass\ benefits\ twice\ weekly|jig\ pass\ benefit\ twice\ monthly|jig\ pass\ benefits\ twice\ monthly|jig\ pass\ benefit\ twice\ yearly|jig\ pass\ benefits\ twice\ yearly|jig\ pass\ benefit\ once\ weekly|jig\ pass\ benefits\ once\ weekly|jig\ pass\ benefits\.\.\.|"jig\ pass\ benefit"|"jig\ pass\ benefits"|'jig\ pass\ benefit'|'jig\ pass\ benefits'|“jig\ pass\ benefit”|“jig\ pass\ benefits”|‘jig\ pass\ benefit’|‘jig\ pass\ benefits’|\[jig\ pass\ benefit\]|\[jig\ pass\ benefits\]|\{jig\ pass\ benefit\}|\{jig\ pass\ benefits\}|«jig\ pass\ benefit»|«jig\ pass\ benefits»|\(jig\ pass\ benefit|\(jig\ pass\ benefits|\[jig\ pass\ benefit|\[jig\ pass\ benefits|jig​\ pass\ benefit|jig​\ pass\ benefits|jig\ pass\ bene​fit|jig\ pass\ bene​fits|jig‌\ pass\ benefit|jig‌\ pass\ benefits|jig\ pass\ bene‌fit|jig\ pass\ bene‌fits|jig‍\ pass\ benefit|jig‍\ pass\ benefits|jig\ pass\ bene‍fit|jig\ pass\ bene‍fits|jig­\ pass\ benefit|jig­\ pass\ benefits|jig\ pass\ bene­fit|jig\ pass\ bene­fits|jig⁠\ pass\ benefit|jig⁠\ pass\ benefits|jig\ pass\ bene⁠fit|jig\ pass\ bene⁠fits|jig﻿\ pass\ benefit|jig﻿\ pass\ benefits|jig\ pass\ bene﻿fit|jig\ pass\ bene﻿fits|jig\ pass\ benefit\ \&\ perks|jig\ pass\ benefits\ \&\ perks|jig\ pass\ benefit\ \+\ perks|jig\ pass\ benefits\ \+\ perks|jig\ pass\ benefit\ \&\ benefits|jig\ pass\ benefits\ \&\ benefits|jig\ pass\ benefit\ \+\ benefits|jig\ pass\ benefits\ \+\ benefits|jig\ pass\ benefit\ \&\ extras|jig\ pass\ benefits\ \&\ extras|jig\ pass\ benefit\ \+\ extras|jig\ pass\ benefits\ \+\ extras|plus\ jig\ pass\ benefit|plus\ jig\ pass\ benefits|plus\ jig\ pass\ benefit\ program|plus\ jig\ pass\ benefits\ program|also\ jig\ pass\ benefit|also\ jig\ pass\ benefits|also\ jig\ pass\ benefit\ program|also\ jig\ pass\ benefits\ program|our\ jig\ pass\ benefit\ scheme|our\ jig\ pass\ benefits\ scheme|our\ jig\ pass\ benefit\ perk|our\ jig\ pass\ benefits\ perk|your\ jig\ pass\ benefits\ program|your\ jig\ pass\ benefits\ plan|your\ jig\ pass\ benefit\ package|your\ jig\ pass\ benefits\ package|your\ jig\ pass\ benefit\ scheme|your\ jig\ pass\ benefits\ scheme|your\ jig\ pass\ benefit\ perk|your\ jig\ pass\ benefits\ perk|the\ jig\ pass\ benefits\ program|the\ jig\ pass\ benefits\ scheme|the\ jig\ pass\ benefits\ perk|a\ jig\ pass\ benefits\ scheme|a\ jig\ pass\ benefits\ perk|free\ jig\ pass\ benefit\ package|free\ jig\ pass\ benefits\ package|free\ jig\ pass\ benefit\ scheme|free\ jig\ pass\ benefits\ scheme|free\ jig\ pass\ benefit\ perk|free\ jig\ pass\ benefits\ perk|staff\ jig\ pass\ benefits\ program|staff\ jig\ pass\ benefit\ plan|staff\ jig\ pass\ benefits\ plan|staff\ jig\ pass\ benefit\ package|staff\ jig\ pass\ benefits\ package|staff\ jig\ pass\ benefit\ scheme|staff\ jig\ pass\ benefits\ scheme|staff\ jig\ pass\ benefit\ perk|staff\ jig\ pass\ benefits\ perk|employee\ jig\ pass\ benefits\ plan|employee\ jig\ pass\ benefit\ package|employee\ jig\ pass\ benefits\ package|employee\ jig\ pass\ benefit\ scheme|employee\ jig\ pass\ benefits\ scheme|employee\ jig\ pass\ benefit\ perk|employee\ jig\ pass\ benefits\ perk|monthly\ jig\ pass\ benefit\ scheme|monthly\ jig\ pass\ benefits\ scheme|monthly\ jig\ pass\ benefit\ perk|monthly\ jig\ pass\ benefits\ perk|annual\ jig\ pass\ benefits\ program|annual\ jig\ pass\ benefits\ plan|annual\ jig\ pass\ benefits\ package|annual\ jig\ pass\ benefit\ scheme|annual\ jig\ pass\ benefits\ scheme|annual\ jig\ pass\ benefit\ perk|annual\ jig\ pass\ benefits\ perk|generous\ jig\ pass\ benefits\ plan|generous\ jig\ pass\ benefits\ package|generous\ jig\ pass\ benefit\ scheme|generous\ jig\ pass\ benefits\ scheme|generous\ jig\ pass\ benefit\ perk|generous\ jig\ pass\ benefits\ perk|paid\ jig\ pass\ benefit\ program|paid\ jig\ pass\ benefits\ program|paid\ jig\ pass\ benefit\ plan|paid\ jig\ pass\ benefits\ plan|paid\ jig\ pass\ benefit\ package|paid\ jig\ pass\ benefits\ package|paid\ jig\ pass\ benefit\ scheme|paid\ jig\ pass\ benefits\ scheme|paid\ jig\ pass\ benefit\ perk|paid\ jig\ pass\ benefits\ perk|includes\ jig\ pass\ benefits\ program|includes\ jig\ pass\ benefit\ plan|includes\ jig\ pass\ benefits\ plan|includes\ jig\ pass\ benefit\ package|includes\ jig\ pass\ benefits\ package|includes\ jig\ pass\ benefit\ scheme|includes\ jig\ pass\ benefits\ scheme|includes\ jig\ pass\ benefit\ perk|includes\ jig\ pass\ benefits\ perk|with\ jig\ pass\ benefit\ program|with\ jig\ pass\ benefits\ program|with\ jig\ pass\ benefit\ plan|with\ jig\ pass\ benefits\ plan|with\ jig\ pass\ benefit\ package|with\ jig\ pass\ benefits\ package|with\ jig\ pass\ benefit\ scheme|with\ jig\ pass\ benefits\ scheme|with\ jig\ pass\ benefit\ perk|with\ jig\ pass\ benefits\ perk|jig\ pass\ benefit\ for\ fiances|jig\ pass\ benefits\ for\ fiances|jig\ pass\ benefit\ for\ fiancees|jig\ pass\ benefits\ for\ fiancees|jig\ pass\ benefit\ for\ roommates|jig\ pass\ benefits\ for\ roommates|jig\ pass\ benefit\ for\ housemates|jig\ pass\ benefits\ for\ housemates|jig\ pass\ benefit\ for\ neighbors|jig\ pass\ benefits\ for\ neighbors|jig\ pass\ benefit\ for\ neighbours|jig\ pass\ benefits\ for\ neighbours|jig\ pass\ benefit\ for\ guests|jig\ pass\ benefits\ for\ guests|jig\ pass\ benefit\ for\ visitors|jig\ pass\ benefits\ for\ visitors|jig\ pass\ benefit\ lounge|jig\ pass\ benefits\ lounge|jig\ pass\ benefit\ room|jig\ pass\ benefits\ room|jig\ pass\ benefit\ space|jig\ pass\ benefits\ space|jig\ pass\ benefit\ area|jig\ pass\ benefits\ area|jig\ pass\ benefit\ zone|jig\ pass\ benefits\ zone|jig\ pass\ benefit\ corner|jig\ pass\ benefits\ corner|jig\ pass\ benefit\ hub|jig\ pass\ benefits\ hub|jig\ pass\ benefit\ club|jig\ pass\ benefits\ club|jig\ pass\ benefit\ \$4000|jig\ pass\ benefits\ \$4000|jig\ pass\ benefit\ worth\ \$4000|jig\ pass\ benefits\ worth\ \$4000|jig\ pass\ benefit\ up\ to\ \$4000|jig\ pass\ benefits\ up\ to\ \$4000|jig\ pass\ benefit\ \$725|jig\ pass\ benefits\ \$725|jig\ pass\ benefit\ \$775|jig\ pass\ benefits\ \$775|jig\ pass\ benefit\ every\ fortnight|jig\ pass\ benefits\ every\ fortnight|jig\ pass\ benefit\ fortnightly|jig\ pass\ benefits\ fortnightly|jig\ pass\ benefit\ biweekly|jig\ pass\ benefits\ biweekly|jig\ pass\ benefit\ every\ two\ weeks|jig\ pass\ benefits\ every\ two\ weeks|jig\ pass\ benefit\ every\ two\ months|jig\ pass\ benefits\ every\ two\ months|jig\ pass\ benefit\~|jig\ pass\ benefits\~|jig\ pass\ benefit\*|jig\ pass\ benefits\*|jig\ pass\ benefit\ for\ landlords|jig\ pass\ benefits\ for\ landlords|jig\ pass\ benefit\ for\ landladies|jig\ pass\ benefits\ for\ landladies|jig\ pass\ benefit\ for\ tenants|jig\ pass\ benefits\ for\ tenants|jig\ pass\ benefit\ for\ renters|jig\ pass\ benefits\ for\ renters|jig\ pass\ benefit\ for\ homeowners|jig\ pass\ benefits\ for\ homeowners|jig\ pass\ benefit\ for\ residents|jig\ pass\ benefits\ for\ residents|jig\ pass\ benefit\ for\ occupants|jig\ pass\ benefits\ for\ occupants|jig\ pass\ benefit\ for\ dwellers|jig\ pass\ benefits\ for\ dwellers|jig\ pass\ benefit\ for\ lodgers|jig\ pass\ benefits\ for\ lodgers|jig\ pass\ benefit\ for\ boarders|jig\ pass\ benefits\ for\ boarders|jig\ pass\ benefit\ arena|jig\ pass\ benefits\ arena|jig\ pass\ benefit\ stadium|jig\ pass\ benefits\ stadium|jig\ pass\ benefit\ venue|jig\ pass\ benefits\ venue|jig\ pass\ benefit\ campus|jig\ pass\ benefits\ campus|jig\ pass\ benefit\ facility|jig\ pass\ benefits\ facility|jig\ pass\ benefit\ complex|jig\ pass\ benefits\ complex|jig\ pass\ benefit\ pavilion|jig\ pass\ benefits\ pavilion|jig\ pass\ benefit\ terrace|jig\ pass\ benefits\ terrace|jig\ pass\ benefit\ balcony|jig\ pass\ benefits\ balcony|jig\ pass\ benefit\ deck|jig\ pass\ benefits\ deck|jig\ pass\ benefit\ patio|jig\ pass\ benefits\ patio|jig\ pass\ benefit\ \$4500|jig\ pass\ benefits\ \$4500|jig\ pass\ benefit\ worth\ \$4500|jig\ pass\ benefits\ worth\ \$4500|jig\ pass\ benefit\ up\ to\ \$4500|jig\ pass\ benefits\ up\ to\ \$4500|jig\ pass\ benefit\ \$825|jig\ pass\ benefits\ \$825|jig\ pass\ benefit\ \$875|jig\ pass\ benefits\ \$875|jig\ pass\ benefit\ each\ quarter|jig\ pass\ benefits\ each\ quarter|jig\ pass\ benefit\ per\ quarter|jig\ pass\ benefits\ per\ quarter|jig\ pass\ benefit\ every\ semester|jig\ pass\ benefits\ every\ semester|jig\ pass\ benefit\ each\ semester|jig\ pass\ benefits\ each\ semester|jig\ pass\ benefit\ per\ semester|jig\ pass\ benefits\ per\ semester|jig\ pass\ benefit\ every\ trimester|jig\ pass\ benefits\ every\ trimester|jig\ pass\ benefit\^|jig\ pass\ benefits\^|jig\ pass\ benefit\#|jig\ pass\ benefits\#|jig\ pass\ benefit@|jig\ pass\ benefits@|•jig\ pass\ benefit|•jig\ pass\ benefits|\*\ jig\ pass\ benefit|\*\ jig\ pass\ benefits|>\ jig\ pass\ benefit|>\ jig\ pass\ benefits|—\ jig\ pass\ benefit|—\ jig\ pass\ benefits|–\ jig\ pass\ benefit|–\ jig\ pass\ benefits|enjoy\ jig\ pass\ benefit|enjoy\ jig\ pass\ benefits|enjoy\ jig\ pass\ benefit\ program|enjoy\ jig\ pass\ benefits\ program|get\ jig\ pass\ benefit|get\ jig\ pass\ benefits|get\ jig\ pass\ benefit\ program|get\ jig\ pass\ benefits\ program|receive\ jig\ pass\ benefit|receive\ jig\ pass\ benefits|receive\ jig\ pass\ benefit\ program|receive\ jig\ pass\ benefits\ program|offering\ jig\ pass\ benefit|offering\ jig\ pass\ benefits|offering\ jig\ pass\ benefit\ program|offering\ jig\ pass\ benefits\ program|providing\ jig\ pass\ benefit|providing\ jig\ pass\ benefits|providing\ jig\ pass\ benefit\ program|providing\ jig\ pass\ benefits\ program|featuring\ jig\ pass\ benefit|featuring\ jig\ pass\ benefits|featuring\ jig\ pass\ benefit\ program|featuring\ jig\ pass\ benefits\ program|jig\ pass\ benefit\ \&\ rewards|jig\ pass\ benefits\ \&\ rewards|jig\ pass\ benefit\ \+\ rewards|jig\ pass\ benefits\ \+\ rewards|jig\ pass\ benefit\ \&\ savings|jig\ pass\ benefits\ \&\ savings|jig\ pass\ benefit\ \+\ savings|jig\ pass\ benefits\ \+\ savings|jig\ pass\ benefit\ \&\ discounts|jig\ pass\ benefits\ \&\ discounts|jig\ pass\ benefit\ \+\ discounts|jig\ pass\ benefits\ \+\ discounts|‹jig\ pass\ benefit›|‹jig\ pass\ benefits›|„jig\ pass\ benefit“|„jig\ pass\ benefits“|〈jig\ pass\ benefit〉|〈jig\ pass\ benefits〉|​jig\ pass\ benefit|​jig\ pass\ benefits|jig\ pass\ benefit​|jig\ pass\ benefits​|⁠jig\ pass\ benefit|⁠jig\ pass\ benefits|jig\ pass\ benefit⁠|jig\ pass\ benefits⁠|﻿jig\ pass\ benefit|﻿jig\ pass\ benefits|jig\ pass\ benefit﻿|jig\ pass\ benefits﻿|great\ jig\ pass\ benefit|great\ jig\ pass\ benefits|great\ jig\ pass\ benefit\ program|discounted\ jig\ pass\ benefit|discounted\ jig\ pass\ benefits|discounted\ jig\ pass\ benefit\ program|employer\-paid\ jig\ pass\ benefit|employer\-paid\ jig\ pass\ benefits|employer\-paid\ jig\ pass\ benefit\ program|company\-paid\ jig\ pass\ benefit|company\-paid\ jig\ pass\ benefits|company\-paid\ jig\ pass\ benefit\ program|exclusive\ jig\ pass\ benefit|exclusive\ jig\ pass\ benefits|exclusive\ jig\ pass\ benefit\ program|premium\ jig\ pass\ benefit|premium\ jig\ pass\ benefits|premium\ jig\ pass\ benefit\ program|jig\ pass\ benefit\ after\ probation|jig\ pass\ benefits\ after\ probation|jig\ pass\ benefit\ for\ part\-time\ employees|jig\ pass\ benefits\ for\ part\-time\ employees|jig\ pass\ benefit\ for\ full\-time\ employees|jig\ pass\ benefits\ for\ full\-time\ employees|jig\ pass\ benefit\?\?|jig\ pass\ benefits\?\?|jig\ pass\ benefits!\?|jig\ pass\ benefit\ for\ customers|jig\ pass\ benefits\ for\ customers|jig\ pass\ benefit\ for\ clients|jig\ pass\ benefits\ for\ clients|jig\ pass\ benefits\ for\ members|jig\ pass\ benefit\ for\ subscribers|jig\ pass\ benefits\ for\ subscribers|jig\ pass\ benefit\ for\ patrons|jig\ pass\ benefits\ for\ patrons|jig\ pass\ benefit\ for\ shoppers|jig\ pass\ benefits\ for\ shoppers|jig\ pass\ benefit\ for\ buyers|jig\ pass\ benefits\ for\ buyers|jig\ pass\ benefit\ for\ users|jig\ pass\ benefits\ for\ users|jig\ pass\ benefit\ studio|jig\ pass\ benefits\ studio|jig\ pass\ benefit\ gymnasium|jig\ pass\ benefits\ gymnasium|jig\ pass\ benefit\ courtyard|jig\ pass\ benefits\ courtyard|jig\ pass\ benefit\ garden|jig\ pass\ benefits\ garden|jig\ pass\ benefit\ rooftop|jig\ pass\ benefits\ rooftop|jig\ pass\ benefit\ clubhouse|jig\ pass\ benefits\ clubhouse|jig\ pass\ benefit\ lodge|jig\ pass\ benefits\ lodge|jig\ pass\ benefit\ resort|jig\ pass\ benefits\ resort|jig\ pass\ benefit\ \$5000|jig\ pass\ benefits\ \$5000|jig\ pass\ benefit\ worth\ \$5000|jig\ pass\ benefits\ worth\ \$5000|jig\ pass\ benefit\ up\ to\ \$5000|jig\ pass\ benefits\ up\ to\ \$5000|jig\ pass\ benefit\ \$925|jig\ pass\ benefits\ \$925|jig\ pass\ benefit\ \$975|jig\ pass\ benefits\ \$975|jig\ pass\ benefit\ per\ annum|jig\ pass\ benefits\ per\ annum|jig\ pass\ benefit\ each\ trimester|jig\ pass\ benefits\ each\ trimester|jig\ pass\ benefit\ per\ trimester|jig\ pass\ benefits\ per\ trimester|jig\ pass\ benefit\ every\ academic\ year|jig\ pass\ benefits\ every\ academic\ year|jig\ pass\ benefit\ each\ academic\ year|jig\ pass\ benefits\ each\ academic\ year|claim\ jig\ pass\ benefit|claim\ jig\ pass\ benefits|redeem\ jig\ pass\ benefit|redeem\ jig\ pass\ benefits|unlock\ jig\ pass\ benefit|unlock\ jig\ pass\ benefits|access\ jig\ pass\ benefit|access\ jig\ pass\ benefits|explore\ jig\ pass\ benefit|explore\ jig\ pass\ benefits|discover\ jig\ pass\ benefit|discover\ jig\ pass\ benefits|jig\ pass\ benefit\ \&\ bonuses|jig\ pass\ benefits\ \&\ bonuses|jig\ pass\ benefit\ \+\ bonuses|jig\ pass\ benefits\ \+\ bonuses|jig\ pass\ benefit\ \&\ offers|jig\ pass\ benefits\ \&\ offers|jig\ pass\ benefit\ \+\ offers|jig\ pass\ benefits\ \+\ offers|jig\ pass\ benefit\ \&\ deals|jig\ pass\ benefits\ \&\ deals|jig\ pass\ benefit\ \+\ deals|jig\ pass\ benefits\ \+\ deals|《jig\ pass\ benefit》|《jig\ pass\ benefits》|「jig\ pass\ benefit」|「jig\ pass\ benefits」|【jig\ pass\ benefit】|【jig\ pass\ benefits】|jig\ pass\ benefit%|jig\ pass\ benefits%|amazing\ jig\ pass\ benefit|amazing\ jig\ pass\ benefits|amazing\ jig\ pass\ benefit\ program|wonderful\ jig\ pass\ benefit|wonderful\ jig\ pass\ benefits|wonderful\ jig\ pass\ benefit\ program|outstanding\ jig\ pass\ benefit|outstanding\ jig\ pass\ benefits|outstanding\ jig\ pass\ benefit\ program|exceptional\ jig\ pass\ benefit|exceptional\ jig\ pass\ benefits|exceptional\ jig\ pass\ benefit\ program|special\ jig\ pass\ benefit|special\ jig\ pass\ benefits|special\ jig\ pass\ benefit\ program|unique\ jig\ pass\ benefit|unique\ jig\ pass\ benefits|unique\ jig\ pass\ benefit\ program|\$200\ jig\ pass\ benefit|\$200\ jig\ pass\ benefits|\$500\ jig\ pass\ benefit|\$500\ jig\ pass\ benefits|jig\ pass\ benefit\ up\ to\ \$500|jig\ pass\ benefits\ up\ to\ \$500|jig\ pass\ benefit\ on\ fridays|jig\ pass\ benefits\ on\ fridays|jig\ pass\ benefit\ on\ weekends|jig\ pass\ benefits\ on\ weekends|jig\ pass\ benefit\ every\ friday|jig\ pass\ benefit\ each\ friday|jig\ pass\ benefit\ for\ athletes|jig\ pass\ benefits\ for\ athletes|jig\ pass\ benefit\ for\ players|jig\ pass\ benefits\ for\ players|jig\ pass\ benefit\ for\ coaches|jig\ pass\ benefits\ for\ coaches|jig\ pass\ benefit\ for\ referees|jig\ pass\ benefits\ for\ referees|jig\ pass\ benefit\ for\ spectators|jig\ pass\ benefits\ for\ spectators|jig\ pass\ benefit\ for\ fans|jig\ pass\ benefits\ for\ fans|jig\ pass\ benefit\ for\ supporters|jig\ pass\ benefits\ for\ supporters|jig\ pass\ benefit\ field|jig\ pass\ benefits\ field|jig\ pass\ benefit\ court|jig\ pass\ benefits\ court|jig\ pass\ benefit\ pitch|jig\ pass\ benefits\ pitch|jig\ pass\ benefit\ rink|jig\ pass\ benefits\ rink|jig\ pass\ benefit\ pool|jig\ pass\ benefits\ pool|jig\ pass\ benefit\ track|jig\ pass\ benefits\ track|jig\ pass\ benefit\ trail|jig\ pass\ benefits\ trail|jig\ pass\ benefit\ beach|jig\ pass\ benefits\ beach|jig\ pass\ benefit\ \$5500|jig\ pass\ benefits\ \$5500|jig\ pass\ benefit\ worth\ \$5500|jig\ pass\ benefits\ worth\ \$5500|jig\ pass\ benefit\ up\ to\ \$5500|jig\ pass\ benefits\ up\ to\ \$5500|jig\ pass\ benefit\ \$1025|jig\ pass\ benefits\ \$1025|jig\ pass\ benefit\ \$1075|jig\ pass\ benefits\ \$1075|jig\ pass\ benefit\ each\ season|jig\ pass\ benefits\ each\ season|jig\ pass\ benefit\ per\ season|jig\ pass\ benefits\ per\ season|jig\ pass\ benefit\ every\ term|jig\ pass\ benefits\ every\ term|jig\ pass\ benefit\ each\ term|jig\ pass\ benefits\ each\ term|jig\ pass\ benefit\ per\ term|jig\ pass\ benefits\ per\ term|join\ jig\ pass\ benefit|join\ jig\ pass\ benefits|try\ jig\ pass\ benefit|try\ jig\ pass\ benefits|book\ jig\ pass\ benefit|book\ jig\ pass\ benefits|reserve\ jig\ pass\ benefit|reserve\ jig\ pass\ benefits|schedule\ jig\ pass\ benefit|schedule\ jig\ pass\ benefits|attend\ jig\ pass\ benefit|attend\ jig\ pass\ benefits|jig\ pass\ benefit\ \&\ prizes|jig\ pass\ benefits\ \&\ prizes|jig\ pass\ benefit\ \+\ prizes|jig\ pass\ benefits\ \+\ prizes|jig\ pass\ benefit\ \&\ gifts|jig\ pass\ benefits\ \&\ gifts|jig\ pass\ benefit\ \+\ gifts|jig\ pass\ benefits\ \+\ gifts|jig\ pass\ benefit\ \&\ treats|jig\ pass\ benefits\ \&\ treats|jig\ pass\ benefit\ \+\ treats|jig\ pass\ benefits\ \+\ treats|〔jig\ pass\ benefit〕|〔jig\ pass\ benefits〕|『jig\ pass\ benefit』|『jig\ pass\ benefits』|jig\ pass\ benefit_|jig\ pass\ benefits_|jig\ pass\ benefit>|jig\ pass\ benefits>|our\ weekly\ jig\ pass\ benefit|our\ weekly\ jig\ pass\ benefits|our\ monthly\ jig\ pass\ benefit|our\ monthly\ jig\ pass\ benefits|jig\ pass\ benefits\ of\ \$75|weekly\ jig\ pass\ benefits\ package|jig\ pass\ benefit\ for\ casual\ staff|jig\ pass\ benefits\ for\ casual\ staff|jig\ pass\ benefit\ for\ agency\ staff|jig\ pass\ benefits\ for\ agency\ staff|jig\ pass\ benefit\ for\ associates|jig\ pass\ benefits\ for\ associates|jig\ pass\ benefit\ for\ consultants|jig\ pass\ benefits\ for\ consultants|jig\ pass\ benefit\ for\ bar\ staff|jig\ pass\ benefits\ for\ bar\ staff|jig\ pass\ benefit\ for\ leadership|jig\ pass\ benefits\ for\ leadership|jig\ pass\ benefit\ for\ supervisors|jig\ pass\ benefits\ for\ supervisors|jig\ pass\ benefit\ of\ 200\ dollars|jig\ pass\ benefits\ of\ 200\ dollars|jig\ pass\ benefit\ for\ employees\ only|jig\ pass\ benefits\ for\ employees\ only|jig\ pass\ benefit\ up\ to\ \$50|jig\ pass\ benefits\ up\ to\ \$50|jig\ pass\ benefit\ \$50|jig\ pass\ benefits\ \$50|jig\ pass\ benefit\ \-\ free|jig\ pass\ benefits\ \-\ free|jig\ pass\ benefit\ starting\ now|jig\ pass\ benefits\ starting\ now|unlimited\ jig\ pass\ benefit|unlimited\ jig\ pass\ benefits|unlimited\ jig\ pass\ benefit\ program|full\ jig\ pass\ benefit|full\ jig\ pass\ benefits|full\ jig\ pass\ benefit\ program|comprehensive\ jig\ pass\ benefit|comprehensive\ jig\ pass\ benefits|comprehensive\ jig\ pass\ benefit\ program|onsite\ jig\ pass\ benefit|onsite\ jig\ pass\ benefits|onsite\ jig\ pass\ benefit\ program|on\-site\ jig\ pass\ benefit|on\-site\ jig\ pass\ benefits|on\-site\ jig\ pass\ benefit\ program|jig\ pass\ benefit\ programme|jig\ pass\ benefits\ programme|jig\ pass\ benefit\ programmes|jig\ pass\ benefit\ \(annual\)|jig\ pass\ benefits\ \(annual\)|jig\ pass\ benefit\ covered|jig\ pass\ benefits\ covered|jig\ pass\ benefit\ upon\ joining|jig\ pass\ benefits\ upon\ joining|jig\ pass\ benefit\ on\ joining|jig\ pass\ benefit\ when\ you\ join|jig\ pass\ benefit\ program:|jig\ pass\ benefit\ program\?|jig\ pass\ benefits\ program:|\*\*jig\ pass\ benefit\ program\*\*|\*jig\ pass\ benefit\ program\*|jig\ pass\ benefit\ deals|jig\ pass\ benefit\ offers|jig\ pass\ benefits\ deals|jig\ pass\ benefits\ offers|jig\ pass\ benefit\ included\?|jig\ pass\ benefits\ included\?|jig\ passes\ benefit|jig\ passes\ benefits|jig\ pass\ benefit\ guaranteed|jig\ pass\ benefits\ guaranteed|jig\ pass\ benefit\ on\ us|jig\ pass\ benefits\ on\ us|jig\ pass\ benefit\ too|jig\ pass\ benefits\ too|jig\ pass\ benefit\ in\ pay|jig\ pass\ benefits\ in\ pay|jig\ pass\ benefit\ \(level\ 2\)|jig\ pass\ benefits\ \(level\ 2\)|jig\ pass\ benefit\ level\ 2|jig\ pass\ benefits\ level\ 2|jig\ pass\ benefit\ \(level\ 3\)|jig\ pass\ benefit\ level\ 3|jig\ pass\ benefit\ \(optional\)|jig\ pass\ benefits\ \(optional\)|jig\ pass\ benefit\ \(voluntary\)|jig\ pass\ benefits\ \(voluntary\)|jig\ pass\ benefit\ \(elective\)|jig\ pass\ benefits\ \(elective\)|jig\ pass\ benefit\ \(extra\)|jig\ pass\ benefits\ \(extra\)|jig\ pass\ benefit\ \(bonus\)|jig\ pass\ benefits\ \(bonus\)|jig\ pass\ benefit\ \(additional\)|jig\ pass\ benefits\ \(additional\)|jig\ pass\ benefit\ \(available\)|jig\ pass\ benefits\ \(available\)|jig\ pass\ benefit\ \(offered\)|jig\ pass\ benefits\ \(offered\)|jig\ pass\ benefit\ \(provided\)|jig\ pass\ benefits\ \(provided\)|jig\ pass\ benefit\ \(complimentary\)|jig\ pass\ benefits\ \(complimentary\)|jig\ pass\ benefit\ \(free\ of\ charge\)|jig\ pass\ benefits\ \(free\ of\ charge\)|jig\ pass\ benefit\ \(at\ no\ cost\)|jig\ pass\ benefits\ \(at\ no\ cost\)|jig\ pass\ benefit\ \(where\ applicable\)|jig\ pass\ benefits\ \(where\ applicable\)|jig\ pass\ benefit\ \(subject\ to\ availability\)|jig\ pass\ benefits\ \(subject\ to\ availability\)|jig\ pass\ benefit\ \(terms\ apply\)|jig\ pass\ benefits\ \(terms\ apply\)|jig\ pass\ benefit\ optional|jig\ pass\ benefits\ optional|optional\ jig\ pass\ benefit|optional\ jig\ pass\ benefits|jig\ pass\ optional\ benefit|jig\ pass\ optional\ benefits|jig\ pass\ benefit\ as\ an\ extra|jig\ pass\ benefits\ as\ an\ extra|jig\ pass\ benefit\ as\ a\ bonus|jig\ pass\ benefits\ as\ a\ bonus|jig\ pass\ benefit\ where\ applicable|jig\ pass\ benefits\ where\ applicable|jig\ pass\ benefit\ subject\ to\ availability|jig\ pass\ benefits\ subject\ to\ availability|jig\ pass\ benefit\ terms\ apply|jig\ pass\ benefits\ terms\ apply|jig\ pass\ benefit\ at\ no\ extra\ cost|jig\ pass\ benefits\ at\ no\ extra\ cost|jig\ pass\ benefit\ free\ of\ charge|jig\ pass\ benefits\ free\ of\ charge|jig\ pass\ benefit\ at\ no\ charge|jig\ pass\ benefits\ at\ no\ charge|jig\ pass\ benefit\ as\ part\ of\ compensation|jig\ pass\ benefits\ as\ part\ of\ compensation|jig\ pass\ benefit\ available\ now|jig\ pass\ benefits\ available\ now|jig\ pass\ benefit\ to\ employees|jig\ pass\ benefits\ to\ employees|jig\ pass\ benefit\ offering|jig\ pass\ benefits\ offering|jig\ pass\ benefit\ as\ well|jig\ pass\ benefits\ as\ well|jig\ pass\ benefit\ daily|jig\ pass\ benefits\ daily|jig\ pass\ benefit\ at\ work|jig\ pass\ benefits\ at\ work|jig\ pass\ benefit\ on\ site|jig\ pass\ benefits\ on\ site|jig\ pass\ benefit\ program\ at\ work|jig\ pass\ benefit\ program\ on\ site|jig\ pass\ benefit—included|jig\ pass\ benefits—included|jig\ pass\ benefit\ \&\ program|jig\ pass\ benefits\ \&\ program|jig\ pass\ benefit\ \(no\ cost\)|jig\ pass\ benefits\ \(no\ cost\)|jig\ pass\ benefit\ for\ the\ season|jig\ pass\ benefits\ for\ the\ season|jig\ pass\ benefit\ annual|jig\ pass\ benefits\ annual|eligible\ for\ jig\ pass\ benefit|eligible\ for\ jig\ pass\ benefits|jig\ pass\ benefit\ eligible|jig\ pass\ benefits\ eligible|free\ jig\ pass\ benefit\ \(optional\)|free\ jig\ pass\ benefits\ \(optional\)|jig\ pass\ benefit\ \(perk\)|jig\ pass\ benefits\ \(perk\)|jig\ pass\ benefit\ \(yearly\)|jig\ pass\ benefits\ \(yearly\)|jig\ pass\ benefit\ \(seasonal\)|jig\ pass\ benefits\ \(seasonal\)|jig\ pass\ benefit\ \(unlimited\)|jig\ pass\ benefits\ \(unlimited\)|jig\ pass\ benefit\ \(for\ all\)|jig\ pass\ benefits\ \(for\ all\)|jig\ pass\ benefit\ \(season\)|jig\ pass\ benefits\ \(season\)|jig\ pass\ benefit\ for\ cousin|jig\ pass\ benefits\ for\ cousin|jig\ pass\ benefit\ for\ son|jig\ pass\ benefits\ for\ son|jig\ pass\ benefit\ for\ daughter|jig\ pass\ benefits\ for\ daughter|jig\ pass\ benefit\ for\ brother|jig\ pass\ benefits\ for\ brother|jig\ pass\ benefit\ for\ sister|jig\ pass\ benefits\ for\ sister|jig\ pass\ benefit\ for\ husband|jig\ pass\ benefits\ for\ husband|jig\ pass\ benefit\ for\ wife|jig\ pass\ benefits\ for\ wife|jig\ pass\ benefit\ for\ niece|jig\ pass\ benefits\ for\ niece|jig\ pass\ benefit\ for\ nephew|jig\ pass\ benefits\ for\ nephew|jig\ pass\ benefit\ for\ uncle|jig\ pass\ benefits\ for\ uncle|jig\ pass\ benefit\ for\ aunt|jig\ pass\ benefits\ for\ aunt|jig\ pass\ benefit\ for\ grandchild|jig\ pass\ benefits\ for\ grandchild|jig\ pass\ benefit\ for\ sibling|jig\ pass\ benefits\ for\ sibling|jig\ pass\ benefit\ for\ parent|jig\ pass\ benefits\ for\ parent|jig\ pass\ benefit\ for\ mother|jig\ pass\ benefits\ for\ mother|jig\ pass\ benefit\ for\ father|jig\ pass\ benefits\ for\ father|jig\ pass\ benefit\ for\ child|jig\ pass\ benefits\ for\ child|jig\ pass\ benefit\ for\ spouse|jig\ pass\ benefits\ for\ spouse|jig\ pass\ benefit\ for\ partner|jig\ pass\ benefits\ for\ partner|jig\ pass\ benefit\ for\ dependent|jig\ pass\ benefits\ for\ dependent|jig\ pass\ benefit\ for\ retiree|jig\ pass\ benefits\ for\ retiree|jig\ pass\ benefit\ for\ veteran|jig\ pass\ benefits\ for\ veteran|jig\ pass\ benefit\ for\ senior|jig\ pass\ benefits\ for\ senior|jig\ pass\ benefit\ for\ grandparent|jig\ pass\ benefits\ for\ grandparent|jig\ pass\ benefit\ for\ toddler|jig\ pass\ benefits\ for\ toddler|jig\ pass\ benefit\ for\ infant|jig\ pass\ benefits\ for\ infant|jig\ pass\ benefit\ for\ baby|jig\ pass\ benefits\ for\ baby|jig\ pass\ benefit\ for\ teen|jig\ pass\ benefits\ for\ teen|jig\ pass\ benefit\ for\ teenager|jig\ pass\ benefits\ for\ teenager|jig\ pass\ benefit\ for\ adult|jig\ pass\ benefits\ for\ adult|jig\ pass\ benefit\ for\ woman|jig\ pass\ benefits\ for\ woman|jig\ pass\ benefit\ for\ man|jig\ pass\ benefits\ for\ man|jig\ pass\ benefit\ for\ girl|jig\ pass\ benefits\ for\ girl|jig\ pass\ benefit\ for\ boy|jig\ pass\ benefits\ for\ boy|jig\ pass\ benefit\ for\ your\ family|jig\ pass\ benefits\ for\ your\ family|jig\ pass\ benefit\ for\ family|jig\ pass\ benefits\ for\ family|jig\ pass\ benefit\ for\ your\ friends|jig\ pass\ benefits\ for\ your\ friends|jig\ pass\ benefit\ program\ included|jig\ pass\ benefits\ program\ included|jig\ pass\ benefit\ package\ included|jig\ pass\ benefits\ package\ included|jig\ pass\ benefit\ plan\ included|jig\ pass\ benefits\ plan\ included|jig\ pass\ benefit\ for\ coworkers|jig\ pass\ benefits\ for\ coworkers|jig\ pass\ benefit\ for\ co\-workers|jig\ pass\ benefits\ for\ co\-workers|jig\ pass\ benefit\ for\ coworker|jig\ pass\ benefits\ for\ coworker|jig\ pass\ benefit\ tomorrow|jig\ pass\ benefits\ tomorrow|jig\ pass\ benefit\ forever|jig\ pass\ benefits\ forever|jig\ pass\ benefit\ plus|jig\ pass\ benefits\ plus|jig\ pass\ benefit\ tonight|jig\ pass\ benefits\ tonight|jig\ pass\ benefit\ always|jig\ pass\ benefits\ always|jig\ pass\ benefit\ gym|jig\ pass\ benefits\ gym|jig\ pass\ benefit\ \(gym\)|jig\ pass\ benefits\ \(gym\)|jig\ pass\ benefit\ for\ friend|jig\ pass\ benefits\ for\ friend|jig\ pass\ benefit\ for\ friends|jig\ pass\ benefits\ for\ friends|jig\ pass\ benefit\ for\ grandma|jig\ pass\ benefits\ for\ grandma|jig\ pass\ benefit\ for\ grandpa|jig\ pass\ benefits\ for\ grandpa|jig\ pass\ benefit\ for\ roommate|jig\ pass\ benefits\ for\ roommate|jig\ pass\ benefit\ for\ boyfriend|jig\ pass\ benefits\ for\ boyfriend|jig\ pass\ benefit\ for\ girlfriend|jig\ pass\ benefits\ for\ girlfriend|jig\ pass\ benefit\ of\ \$650|jig\ pass\ benefits\ of\ \$650|jig\ pass\ benefit\ worth\ \$650|jig\ pass\ benefits\ worth\ \$650|jig\ pass\ benefit\ up\ to\ \$650|jig\ pass\ benefits\ up\ to\ \$650|jig\ pass\ benefit\ \$650|jig\ pass\ benefits\ \$650|jig\ pass\ benefit\ of\ \$750|jig\ pass\ benefits\ of\ \$750|jig\ pass\ benefit\ worth\ \$750|jig\ pass\ benefits\ worth\ \$750|jig\ pass\ benefit\ up\ to\ \$750|jig\ pass\ benefits\ up\ to\ \$750|jig\ pass\ benefit\ \$750|jig\ pass\ benefits\ \$750|jig\ pass\ benefit\ of\ \$850|jig\ pass\ benefits\ of\ \$850|jig\ pass\ benefit\ worth\ \$850|jig\ pass\ benefits\ worth\ \$850|jig\ pass\ benefit\ up\ to\ \$850|jig\ pass\ benefits\ up\ to\ \$850|jig\ pass\ benefit\ \$850|jig\ pass\ benefits\ \$850|jig\ pass\ benefit\ \(pool\)|jig\ pass\ benefits\ \(pool\)|jig\ pass\ benefit\ \(court\)|jig\ pass\ benefits\ \(court\)|jig\ pass\ benefit\ \(field\)|jig\ pass\ benefits\ \(field\)|jig\ pass\ benefit\ \(track\)|jig\ pass\ benefits\ \(track\)|jig\ pass\ benefit\ \(rink\)|jig\ pass\ benefits\ \(rink\)|jig\ pass\ benefit\ \(studio\)|jig\ pass\ benefits\ \(studio\)|jig\ pass\ benefit"|jig\ pass\ benefits"|jig\ pass\ benefit'|jig\ pass\ benefits'|jig\ pass\ benefit\]|jig\ pass\ benefits\]|jig\ pass\ benefit\}|jig\ pass\ benefits\}|jig\ pass\ benefit”|jig\ pass\ benefits”|jig\ pass\ benefit’|jig\ pass\ benefits’|jig\ pass\ benefit»|jig\ pass\ benefits»|employer\ jig\ pass\ benefit|employer\ jig\ pass\ benefits|jig\ pass\ benefit\ paid|jig\ pass\ benefits\ paid|jig\ pass\ benefit\ quarterly|jig\ pass\ benefits\ quarterly|jig\ pass\ benefit\ 2x\ a\ month|jig\ pass\ benefits\ 2x\ a\ month|jig\ pass\ benefit\ 2x\ per\ month|jig\ pass\ benefits\ 2x\ per\ month|jig\ pass\ benefit\ 2x\ monthly|jig\ pass\ benefits\ 2x\ monthly|\-\ jig\ pass\ benefit|\-\ jig\ pass\ benefits|•\ jig\ pass\ benefit|•\ jig\ pass\ benefits|·\ jig\ pass\ benefit|·\ jig\ pass\ benefits|jig\ pass\ benefit\ —|jig\ pass\ benefits\ —|jig\ pass\ benefit\ •|jig\ pass\ benefits\ •|jig\ pass\ benefit\ \(sauna\)|jig\ pass\ benefits\ \(sauna\)|jig\ pass\ benefit\ \(spa\)|jig\ pass\ benefits\ \(spa\)|jig\ pass\ benefit\ sauna|jig\ pass\ benefits\ sauna|jig\ pass\ benefit\ spa|jig\ pass\ benefits\ spa|jig\ pass\ benefit\ for\ pets|jig\ pass\ benefits\ for\ pets|jig\ pass\ benefit\ for\ pet|jig\ pass\ benefits\ for\ pet|jig\ pass\ benefit\ plus\ perks|jig\ pass\ benefits\ plus\ perks|jig\ pass\ benefit\ plus\ benefits|jig\ pass\ benefits\ plus\ benefits|jig\ pass\ benefit\ plus\ extras|jig\ pass\ benefits\ plus\ extras|jig\ pass\ benefit\ plus\ rewards|jig\ pass\ benefits\ plus\ rewards|jig\ pass\ benefit\ plus\ bonuses|jig\ pass\ benefits\ plus\ bonuses|jig\ pass\ benefit\ of\ \$450|jig\ pass\ benefits\ of\ \$450|jig\ pass\ benefit\ worth\ \$450|jig\ pass\ benefits\ worth\ \$450|jig\ pass\ benefit\ up\ to\ \$450|jig\ pass\ benefits\ up\ to\ \$450|jig\ pass\ benefit\ \$450|jig\ pass\ benefits\ \$450|jig\ pass\ benefit\ of\ \$550|jig\ pass\ benefits\ of\ \$550|jig\ pass\ benefit\ worth\ \$550|jig\ pass\ benefits\ worth\ \$550|jig\ pass\ benefit\ up\ to\ \$550|jig\ pass\ benefits\ up\ to\ \$550|jig\ pass\ benefit\ \$550|jig\ pass\ benefits\ \$550|jig\ pass\ benefit\ of\ \$350|jig\ pass\ benefits\ of\ \$350|jig\ pass\ benefit\ worth\ \$350|jig\ pass\ benefits\ worth\ \$350|jig\ pass\ benefit\ up\ to\ \$350|jig\ pass\ benefits\ up\ to\ \$350|jig\ pass\ benefit\ \$350|jig\ pass\ benefits\ \$350|\$350\ jig\ pass\ benefit|\$350\ jig\ pass\ benefits|up\ to\ \$350\ jig\ pass\ benefit|up\ to\ \$350\ jig\ pass\ benefits|jig\ pass\ benefit\ of\ \$1050|jig\ pass\ benefits\ of\ \$1050|jig\ pass\ benefit\ worth\ \$1050|jig\ pass\ benefits\ worth\ \$1050|jig\ pass\ benefit\ up\ to\ \$1050|jig\ pass\ benefits\ up\ to\ \$1050|jig\ pass\ benefit\ \$1050|jig\ pass\ benefits\ \$1050|\$1050\ jig\ pass\ benefit|\$1050\ jig\ pass\ benefits|up\ to\ \$1050\ jig\ pass\ benefit|up\ to\ \$1050\ jig\ pass\ benefits|jig\ pass\ benefit\ for\ dogs|jig\ pass\ benefits\ for\ dogs|jig\ pass\ benefit\ for\ cats|jig\ pass\ benefits\ for\ cats|jig\ pass\ benefit\ for\ pet\ owners|jig\ pass\ benefits\ for\ pet\ owners|jig\ pass\ benefit\ \(dogs\)|jig\ pass\ benefits\ \(dogs\)|jig\ pass\ benefit\ \(cats\)|jig\ pass\ benefits\ \(cats\)|jig\ pass\ benefit\ 3x\ a\ month|jig\ pass\ benefits\ 3x\ a\ month|jig\ pass\ benefit\ 3x\ per\ month|jig\ pass\ benefits\ 3x\ per\ month|jig\ pass\ benefit\ 3x\ monthly|jig\ pass\ benefits\ 3x\ monthly|jig\ pass\ benefit\ twice\ per\ month|jig\ pass\ benefits\ twice\ per\ month|jig\ pass\ benefit\ once\ per\ month|jig\ pass\ benefits\ once\ per\ month|jig\ pass\ benefit\ for\ teams|jig\ pass\ benefits\ for\ teams|jig\ pass\ benefit\ for\ the\ teams|jig\ pass\ benefits\ for\ the\ teams|jig\ pass\ benefit\ payment|jig\ pass\ benefits\ payment|jig\ pass\ benefit\ payments|jig\ pass\ benefits\ payments|jig\ pass\ benefit\ contribution|jig\ pass\ benefits\ contribution|jig\ pass\ benefit\ contributions|jig\ pass\ benefits\ contributions|jig\ pass\ benefit\ program\ \$400|jig\ pass\ benefits\ program\ \$400|jig\ pass\ benefit\ package\ \$400|jig\ pass\ benefits\ package\ \$400|jig\ pass\ benefit\ plan\ \$400|jig\ pass\ benefits\ plan\ \$400|jig\ pass\ benefit\ program\ worth\ \$400|jig\ pass\ benefits\ program\ worth\ \$400|jig\ pass\ benefit\ package\ worth\ \$400|jig\ pass\ benefits\ package\ worth\ \$400|free\ jig\ pass\ benefit\ \$400|free\ jig\ pass\ benefits\ \$400|jig\ pass\ benefit\ for\ staff\?|jig\ pass\ benefits\ for\ staff\?|jig\ pass\ benefit\ for\ employees\?|jig\ pass\ benefits\ for\ employees\?|jig\ pass\ benefit\ for\ staff:|jig\ pass\ benefits\ for\ staff:|jig\ pass\ benefit\ for\ employees:|jig\ pass\ benefits\ for\ employees:|jig\ pass\ benefit\ for\ team\?|jig\ pass\ benefits\ for\ team\?|jig\ pass\ benefit\ for\ teams\?|jig\ pass\ benefits\ for\ teams\?|jig\ pass\ benefits\ for\ directors|jig\ pass\ benefits\ on\ joining|the\ jig\ pass\ benefits\ for\ employees|jig\ pass\ benefits\ package\ provided|jig\ pass\ benefits\ for\ gig\ workers|jig\ pass\ benefits\ worth\ \$200|jig\ pass\ benefits\ program\ on\ site|jig\ pass\ benefit\ \$250|jig\ pass\ benefit\ for\ ferrets|jig\ pass\ benefits\ for\ ferrets|jig\ pass\ benefit\ administration|jig\ pass\ benefits\ administration|jig\ pass\ benefit\ provided\ monthly|jig\ pass\ benefits\ provided\ monthly|jig\ pass\ benefits\ for\ nurses|jig\ pass\ benefits\ for\ drivers|jig\ pass\ benefit\ for\ all\ nurses|jig\ pass\ benefits\ for\ all\ nurses|jig\ pass\ benefit\ of\ \$12345|jig\ pass\ benefits\ of\ \$12345|jig\ pass\ benefit\ worth\ \$12345|jig\ pass\ benefits\ worth\ \$12345|jig\ pass\ benefit\ up\ to\ \$12345|jig\ pass\ benefits\ up\ to\ \$12345|jig\ pass\ benefit\ \$12345|jig\ pass\ benefits\ \$12345|\$12345\ jig\ pass\ benefit|\$12345\ jig\ pass\ benefits|up\ to\ \$12345\ jig\ pass\ benefit|up\ to\ \$12345\ jig\ pass\ benefits|a\ jig\-pass\-benefits|a\ jig\-pass\-benefit\ program|a\ jig\-pass\-benefits\ program|a\ jig\-pass\-benefit\ plan|a\ jig\-pass\-benefits\ plan|a\ jig\-pass\-benefit\ package|a\ jig\-pass\-benefits\ package|the\ jig\-pass\-benefit\ program|the\ jig\-pass\-benefits\ program|the\ jig\-pass\-benefit\ plan|the\ jig\-pass\-benefits\ plan|the\ jig\-pass\-benefit\ package|the\ jig\-pass\-benefits\ package|complimentary\ jig\ pass\ benefit\ for\ volunteers|complimentary\ jig\ pass\ benefits\ for\ volunteers|complimentary\ jig\ pass\ benefit\ for\ dependents|complimentary\ jig\ pass\ benefits\ for\ dependents|complimentary\ jig\ pass\ benefit\ for\ staff|complimentary\ jig\ pass\ benefits\ for\ staff|complimentary\ jig\ pass\ benefit\ for\ employees|complimentary\ jig\ pass\ benefits\ for\ employees|complimentary\ jig\-pass\-benefit|complimentary\ jig\-pass\-benefits|yearly\ jig\ pass\ benefit\ for\ volunteers|yearly\ jig\ pass\ benefits\ for\ volunteers|yearly\ jig\ pass\ benefit\ for\ dependents|yearly\ jig\ pass\ benefits\ for\ dependents|yearly\ jig\ pass\ benefit\ for\ staff|yearly\ jig\ pass\ benefits\ for\ staff|yearly\ jig\ pass\ benefit\ for\ employees|yearly\ jig\ pass\ benefits\ for\ employees|yearly\ jig\-pass\-benefit|yearly\ jig\-pass\-benefits|jig\ pass\ benefit\ for\ all\ volunteers|jig\ pass\ benefits\ for\ all\ volunteers|jig\ pass\ benefit\ for\ all\ dependents|jig\ pass\ benefits\ for\ all\ dependents|jig\ pass\ benefit\ program\ for\ volunteers|jig\ pass\ benefits\ program\ for\ volunteers|jig\ pass\ benefit\ program\ for\ dependents|jig\ pass\ benefits\ program\ for\ dependents|jig\ pass\ benefit\ plan\ for\ volunteers|jig\ pass\ benefits\ plan\ for\ volunteers|jig\ pass\ benefit\ plan\ for\ dependents|jig\ pass\ benefits\ plan\ for\ dependents|the\ jig\ pass\-benefit|free\ jig\-pass\-benefit|free\ jig\-pass\-benefits|monthly\ jig\-pass\-benefit|monthly\ jig\-pass\-benefits|our\ jig\-pass\-benefit|our\ jig\-pass\-benefits|your\ jig\-pass\-benefit|your\ jig\-pass\-benefits|with\ jig\-pass\-benefit|with\ jig\-pass\-benefits|includes\ jig\-pass\-benefit|includes\ jig\-pass\-benefits|includes\ a\ jig\-pass\-benefit|includes\ a\ jig\-pass\-benefits|includes\ the\ jig\-pass\-benefit|includes\ the\ jig\-pass\-benefits|with\ a\ jig\-pass\-benefit|with\ a\ jig\-pass\-benefits|with\ the\ jig\-pass\-benefit|with\ the\ jig\-pass\-benefits|free\ jig\ pass\-benefit|free\ jig\ pass\-benefits|monthly\ jig\ pass\-benefit|monthly\ jig\ pass\-benefits|our\ jig\ pass\-benefit|our\ jig\ pass\-benefits|jig\-pass\-benefit\ program|jig\-pass\-benefits\ program|free\ jig\-pass\-benefit\ program|monthly\ jig\-pass\-benefit\ program|jig\-pass\-benefit\ plan|jig\-pass\-benefits\ plan|free\ jig\-pass\-benefit\ plan|monthly\ jig\-pass\-benefit\ plan|jig\-pass\-benefit\ package|jig\-pass\-benefits\ package|free\ jig\-pass\-benefit\ package|monthly\ jig\-pass\-benefit\ package|\(jig\-pass\-benefit\)|\(jig\-pass\-benefits\)|\(jig\ pass\ benefits\)|\(jig\-pass\ benefit\)|\(jig\-pass\ benefits\)|jig\-pass\-benefit\.\.\.|jig\-pass\-benefits\.\.\.|excellent\ jig\ pass\ benefit|excellent\ jig\ pass\ benefits|excellent\ jig\-pass\-benefit|excellent\ jig\-pass\-benefits|generous\ jig\-pass\-benefit|generous\ jig\-pass\-benefits|a\ generous\ jig\ pass\ benefit|a\ generous\ jig\ pass\ benefits|a\ generous\ jig\-pass\-benefit|a\ generous\ jig\-pass\-benefits|the\ generous\ jig\ pass\ benefit|the\ generous\ jig\ pass\ benefits|the\ generous\ jig\-pass\-benefit|the\ generous\ jig\-pass\-benefits|great\ jig\-pass\-benefit|great\ jig\-pass\-benefits|fantastic\ jig\ pass\ benefit|fantastic\ jig\ pass\ benefits|fantastic\ jig\-pass\-benefit|fantastic\ jig\-pass\-benefits|amazing\ jig\-pass\-benefit|amazing\ jig\-pass\-benefits|superb\ jig\ pass\ benefit|superb\ jig\ pass\ benefits|superb\ jig\-pass\-benefit|superb\ jig\-pass\-benefits|outstanding\ jig\-pass\-benefit|outstanding\ jig\-pass\-benefits|incredible\ jig\ pass\ benefit|incredible\ jig\ pass\ benefits|incredible\ jig\-pass\-benefit|incredible\ jig\-pass\-benefits|jig\ pass\ benefit\ provided\ to\ staff|jig\ pass\ benefits\ provided\ to\ staff|jig\ pass\ benefit\ provided\ to\ employees|jig\ pass\ benefits\ provided\ to\ employees|jig\ pass\ benefit\ provided\ to\ all\ staff|jig\ pass\ benefits\ provided\ to\ all\ staff|jig\ pass\ benefit\ provided\ to\ all\ employees|jig\ pass\ benefits\ provided\ to\ all\ employees|jig\ pass\ benefit\ on\ offer|jig\ pass\ benefits\ on\ offer|jig\ pass\ benefit\ after\ 30\ days|jig\ pass\ benefits\ after\ 30\ days|jig\ pass\ benefit\ after\ 60\ days|jig\ pass\ benefits\ after\ 60\ days|jig\ pass\ benefit\ after\ 90\ days|jig\ pass\ benefits\ after\ 90\ days|jig\ pass\ benefit\ after\ 3\ months|jig\ pass\ benefits\ after\ 3\ months|jig\ pass\ benefit\ after\ six\ months|jig\ pass\ benefits\ after\ six\ months|jig\ pass\ benefits\ worth\ \$500|jig\ pass\ benefits\ worth\ \$100|jig\ pass\ benefit\ valued\ at\ \$500|jig\ pass\ benefits\ valued\ at\ \$500|jig\ pass\ benefit\ worth\ 500|jig\ pass\ benefits\ worth\ 500|jig\ pass\ benefit\ worth\ 500\ dollars|jig\ pass\ benefits\ worth\ 500\ dollars|a\ jig\ pass\ benefit\ on\ offer|the\ jig\ pass\ benefit\ on\ offer|jig﻿pass﻿benefit|jig﻿pass﻿benefits|jig\ pass﻿benefit|jig\ pass﻿benefits|jig﻿pass\ benefit|plus\ a\ jig\ pass\ benefit|plus\ a\ jig\ pass\ benefits|plus\ a\ jig\-pass\-benefit|plus\ a\ jig\-pass\-benefits|also\ a\ jig\ pass\ benefit|also\ a\ jig\ pass\ benefits|also\ a\ jig\-pass\-benefit|also\ a\ jig\-pass\-benefits|plus\ the\ jig\ pass\ benefit|plus\ the\ jig\ pass\ benefits|plus\ the\ jig\-pass\-benefit|plus\ the\ jig\-pass\-benefits|also\ the\ jig\ pass\ benefit|also\ the\ jig\ pass\ benefits|also\ the\ jig\-pass\-benefit|also\ the\ jig\-pass\-benefits|plus\ jig\-pass\-benefit|plus\ jig\-pass\-benefits|also\ jig\-pass\-benefit|also\ jig\-pass\-benefits|jig\ pass\ benefit\ worth\ up\ to\ \$500|jig\ pass\ benefits\ worth\ up\ to\ \$500|jig\ pass\ benefit\ worth\ up\ to\ \$100|jig\ pass\ benefits\ worth\ up\ to\ \$100|jig\ pass\ benefit\ worth\ up\ to\ \$250|jig\ pass\ benefits\ worth\ up\ to\ \$250|jig\ pass\ benefit\ worth\ up\ to\ \$1000|jig\ pass\ benefits\ worth\ up\ to\ \$1000|jig\ pass\ benefit\ worth\ up\ to\ 500\ dollars|jig\ pass\ benefits\ worth\ up\ to\ 500\ dollars|jig\ pass\ benefit\ on\ offer\ now|jig\ pass\ benefits\ on\ offer\ now|jig\ pass\ benefit\ after\ three\ months|jig\ pass\ benefits\ after\ three\ months|jig\ pass\ benefit\ after\ 6\ months|jig\ pass\ benefits\ after\ 6\ months|jig\ pass\ benefit\ after\ one\ year|jig\ pass\ benefits\ after\ one\ year|jig\ pass\ benefit\ after\ 1\ year|jig\ pass\ benefits\ after\ 1\ year|jig\ pass\ benefit\ after\ 12\ months|jig\ pass\ benefits\ after\ 12\ months|jig\ pass\ benefit\ from\ day\ 1|jig\ pass\ benefits\ from\ day\ 1|jig\ pass\ benefit\ starting\ day\ one|jig\ pass\ benefits\ starting\ day\ one|jig\ pass\ benefit\ after\ 90\ days\ of\ employment|jig\ pass\ benefits\ after\ 90\ days\ of\ employment|jig\ pass\ benefit\ provided\ to\ all\ team\ members|jig\ pass\ benefits\ provided\ to\ all\ team\ members|a\ jig\ pass\ benefit\ worth\ \$500|the\ jig\ pass\ benefit\ worth\ \$500|a\ jig\ pass\ benefits\ on\ offer|the\ jig\ pass\ benefits\ on\ offer|a\ jig\ pass\ benefit\ on\ offer\ now|the\ jig\ pass\ benefit\ on\ offer\ now|plus\ a\ jig\ pass\ benefit\ program|also\ a\ jig\ pass\ benefit\ program|jig\ pass\ benefit\ program\ on\ offer|jig\ pass\ benefits\ program\ on\ offer|jig\ pass\ benefit\ perk\ on\ offer|jig\ pass\ benefits\ perk\ on\ offer|jig\ pass\ benefit\ etc|jig\ pass\ benefits\ etc|jig\ pass\ benefit\ etc\.|jig\ pass\ benefits\ etc\.|jig\ pass\ benefit\ provided!|jig\ pass\ benefits\ provided!|jig\ pass\ benefit\ as\ standard|jig\ pass\ benefits\ as\ standard|jig\ pass\ benefit\ included\ now|jig\ pass\ benefits\ included\ now|jig\ pass\ benefit\ included\ daily|jig\ pass\ benefits\ included\ daily|jig\ pass\ benefit\ included\ weekly|jig\ pass\ benefits\ included\ weekly|jig\ pass\ benefit\ included\ monthly|jig\ pass\ benefits\ included\ monthly|jig\ pass\ benefit\ included\ today|jig\ pass\ benefits\ included\ today|jig\ pass\ benefit\ provided\ now|jig\ pass\ benefits\ provided\ now|jig\ pass\ benefit\ provided\ daily|jig\ pass\ benefits\ provided\ daily|jig\ pass\ benefit\ provided\ today|jig\ pass\ benefits\ provided\ today|a\ jig\ pass\ benefit!|a\ jig\ pass\ benefits!|the\ jig\ pass\ benefit!|a\ jig\ pass\ benefit\ included\ now|the\ jig\ pass\ benefit\ included\ now|a\ jig\ pass\ benefit\ etc|the\ jig\ pass\ benefit\ etc|jig\-pass\-benefit\ etc|jig\-pass\-benefits\ etc|jig\-pass\-benefit\ included\ now|jig\-pass\-benefits\ included\ now|jig\ pass\ benefit\ upon\ hire|jig\ pass\ benefits\ upon\ hire|jig\ pass\ benefit\ on\ hire|jig\ pass\ benefits\ on\ hire|jig\ pass\ benefit\ at\ hire|jig\ pass\ benefits\ at\ hire|jig\ pass\ benefit\ upon\ hiring|jig\ pass\ benefits\ upon\ hiring|jig\ pass\ benefit\ when\ hired|jig\ pass\ benefits\ when\ hired|jig\ pass\ benefit\ after\ hiring|jig\ pass\ benefits\ after\ hiring|jig\ pass\ benefit\ upon\ starting|jig\ pass\ benefits\ upon\ starting|jig\ pass\ benefit\ on\ starting|jig\ pass\ benefits\ on\ starting|jig\ pass\ benefit\ upon\ joining\ us|jig\ pass\ benefits\ upon\ joining\ us|jig\ pass\ benefit\ upon\ employment|jig\ pass\ benefits\ upon\ employment|jig\ pass\ benefit\ on\ employment|jig\ pass\ benefits\ on\ employment|jig\ pass\ benefit\ from\ hire|jig\ pass\ benefits\ from\ hire|jig\ pass\ benefit\ upon\ onboarding|jig\ pass\ benefits\ upon\ onboarding|jig\ pass\ benefit\ after\ onboarding|jig\ pass\ benefits\ after\ onboarding|jig\ pass\ benefit\ upon\ acceptance|jig\ pass\ benefits\ upon\ acceptance|jig\ pass\ benefit\ on\ acceptance|jig\ pass\ benefits\ on\ acceptance|a\ jig\ pass\ benefit\ upon\ hire|the\ jig\ pass\ benefit\ upon\ hire|jig\-pass\-benefit\ upon\ hire|jig\-pass\-benefits\ upon\ hire|jig\ pass\ benefit\ effective\ immediately|jig\ pass\ benefits\ effective\ immediately|jig\ pass\ benefit\ effective\ on\ hire|jig\ pass\ benefits\ effective\ on\ hire|jig\ pass\ benefit\ effective\ upon\ hire|jig\ pass\ benefits\ effective\ upon\ hire|jig\ pass\ benefit\ starting\ immediately|jig\ pass\ benefits\ starting\ immediately|jig\ pass\ benefit\ available\ immediately|jig\ pass\ benefits\ available\ immediately|jig\ pass\ benefit\ from\ the\ start|jig\ pass\ benefits\ from\ the\ start|jig\ pass\ benefit\ right\ away|jig\ pass\ benefits\ right\ away|jig\ pass\ benefit\ on\ day\ one|jig\ pass\ benefits\ on\ day\ one|jig\ pass\ benefit\ from\ your\ first\ day|jig\ pass\ benefits\ from\ your\ first\ day|jig\ pass\ benefit\ on\ your\ first\ day|jig\ pass\ benefits\ on\ your\ first\ day|jig\ pass\ benefit\ from\ your\ start\ date|jig\ pass\ benefits\ from\ your\ start\ date|jig\ pass\ benefit\ on\ your\ start\ date|jig\ pass\ benefits\ on\ your\ start\ date|jig\ pass\ benefit\ upon\ your\ start\ date|jig\ pass\ benefits\ upon\ your\ start\ date|jig\ pass\ benefit\ effective\ day\ one|jig\ pass\ benefits\ effective\ day\ one|jig\ pass\ benefit\ starting\ day\ 1|jig\ pass\ benefits\ starting\ day\ 1|jig\ pass\ benefit\ from\ the\ first\ day|jig\ pass\ benefits\ from\ the\ first\ day|a\ jig\ pass\ benefit\ effective\ immediately|the\ jig\ pass\ benefit\ effective\ immediately|jig\-pass\-benefit\ effective\ immediately|jig\-pass\-benefits\ effective\ immediately|jig\ pass\ benefit\ on\ request|jig\ pass\ benefits\ on\ request|jig\ pass\ benefit\ upon\ request|jig\ pass\ benefits\ upon\ request|jig\ pass\ benefit\ by\ request|jig\ pass\ benefits\ by\ request|jig\ pass\ benefit\ available\ on\ request|jig\ pass\ benefits\ available\ on\ request|jig\ pass\ benefit\ available\ upon\ request|jig\ pass\ benefits\ available\ upon\ request|jig\ pass\ benefit\ on\ demand|jig\ pass\ benefits\ on\ demand|jig\ pass\ benefit\ upon\ demand|jig\ pass\ benefits\ upon\ demand|jig\ pass\ benefit\ by\ demand|jig\ pass\ benefits\ by\ demand|jig\ pass\ benefit\ available\ on\ demand|jig\ pass\ benefits\ available\ on\ demand|jig\ pass\ benefit\ when\ requested|jig\ pass\ benefits\ when\ requested|jig\ pass\ benefit\ if\ requested|jig\ pass\ benefits\ if\ requested|jig\ pass\ benefit\ as\ requested|jig\ pass\ benefits\ as\ requested|jig\ pass\ benefit\ on\ application|jig\ pass\ benefits\ on\ application|jig\ pass\ benefit\ upon\ application|jig\ pass\ benefits\ upon\ application|jig\ pass\ benefit\ by\ application|jig\ pass\ benefits\ by\ application|jig\ pass\ benefit\ when\ you\ apply|jig\ pass\ benefits\ when\ you\ apply|a\ jig\ pass\ benefit\ on\ request|the\ jig\ pass\ benefit\ on\ request|jig\-pass\-benefit\ on\ request|jig\-pass\-benefits\ on\ request|jig\ pass\ benefit\ tax\-free|jig\ pass\ benefits\ tax\-free|jig\ pass\ benefit\ tax\ free|jig\ pass\ benefits\ tax\ free|jig\ pass\ benefit\ pre\-tax|jig\ pass\ benefits\ pre\-tax|jig\ pass\ benefit\ post\-tax|jig\ pass\ benefits\ post\-tax|jig\ pass\ benefit\ after\ tax|jig\ pass\ benefits\ after\ tax|jig\ pass\ benefit\ before\ tax|jig\ pass\ benefits\ before\ tax|jig\ pass\ benefit\ tax\ exempt|jig\ pass\ benefits\ tax\ exempt|jig\ pass\ benefit\ tax\-exempt|jig\ pass\ benefits\ tax\-exempt|jig\ pass\ benefit\ grossed\ up|jig\ pass\ benefits\ grossed\ up|jig\ pass\ benefit\ net\ of\ tax|jig\ pass\ benefits\ net\ of\ tax|jig\ pass\ benefit\ tax\ advantaged|jig\ pass\ benefits\ tax\ advantaged|jig\ pass\ benefit\ tax\-advantaged|jig\ pass\ benefits\ tax\-advantaged|jig\ pass\ benefit\ with\ tax\ relief|jig\ pass\ benefits\ with\ tax\ relief|jig\ pass\ benefit\ including\ tax\ relief|jig\ pass\ benefits\ including\ tax\ relief|jig\ pass\ benefit\ tax\ deductible|jig\ pass\ benefits\ tax\ deductible|jig\ pass\ benefit\ tax\-deductible|jig\ pass\ benefits\ tax\-deductible|a\ jig\ pass\ benefit\ tax\-free|the\ jig\ pass\ benefit\ tax\-free|jig\-pass\-benefit\ tax\-free|jig\-pass\-benefits\ tax\-free|jig\ pass\ benefit\ paid\ in\ cash|jig\ pass\ benefits\ paid\ in\ cash|jig\ pass\ benefit\ paid\ by\ card|jig\ pass\ benefits\ paid\ by\ card|jig\ pass\ benefit\ paid\ via\ payroll|jig\ pass\ benefits\ paid\ via\ payroll|jig\ pass\ benefit\ in\ cash|jig\ pass\ benefits\ in\ cash|jig\ pass\ benefit\ by\ cheque|jig\ pass\ benefits\ by\ cheque|jig\ pass\ benefit\ by\ check|jig\ pass\ benefits\ by\ check|jig\ pass\ benefit\ via\ bank\ transfer|jig\ pass\ benefits\ via\ bank\ transfer|jig\ pass\ benefit\ by\ bank\ transfer|jig\ pass\ benefits\ by\ bank\ transfer|jig\ pass\ benefit\ direct\ deposit|jig\ pass\ benefits\ direct\ deposit|jig\ pass\ benefit\ in\ advance|jig\ pass\ benefits\ in\ advance|jig\ pass\ benefit\ in\ arrears|jig\ pass\ benefits\ in\ arrears|jig\ pass\ benefit\ upfront|jig\ pass\ benefits\ upfront|jig\ pass\ benefit\ on\ payday|jig\ pass\ benefits\ on\ payday|jig\ pass\ benefit\ paid\ monthly|jig\ pass\ benefits\ paid\ monthly|jig\ pass\ benefit\ paid\ weekly|jig\ pass\ benefits\ paid\ weekly|jig\ pass\ benefit\ paid\ annually|jig\ pass\ benefits\ paid\ annually|a\ jig\ pass\ benefit\ paid\ in\ cash|the\ jig\ pass\ benefit\ paid\ in\ cash|jig\-pass\-benefit\ paid\ in\ cash|jig\-pass\-benefits\ paid\ in\ cash|jig\ pass\ benefit;\ awarded|jig\ pass\ benefits;\ awarded|jig\ pass\ benefit;\ entitled|jig\ pass\ benefits;\ entitled|\$34\ jig\ pass\ benefit|\$34\ jig\ pass\ benefits|\$54\ jig\ pass\ benefit|\$54\ jig\ pass\ benefits|\$74\ jig\ pass\ benefit|\$74\ jig\ pass\ benefits|\$94\ jig\ pass\ benefit|\$94\ jig\ pass\ benefits|\$155\ jig\ pass\ benefit|\$155\ jig\ pass\ benefits|\$205\ jig\ pass\ benefit|\$205\ jig\ pass\ benefits|jig\ pass\ benefit\ vouchers\ awarded|jig\ pass\ benefit\ credits\ awarded|jig\ pass\ benefit\ tickets\ awarded|jig\ pass\ benefit\ passes\ awarded|jig\ pass\ benefit\ allowances\ awarded|jig\ pass\ benefit\ \(awarded\)|jig\ pass\ benefits\ \(awarded\)|jig\ pass\ benefit\ \(entitled\)|jig\ pass\ benefits\ \(entitled\)|jig\ pass\ benefit\ \$560|jig\ pass\ benefits\ \$560|jig\ pass\ benefit\ of\ up\ to\ \$560|jig\ pass\ benefit\ worth\ \$560|jig\ pass\ benefit\ every\ morning|jig\ pass\ benefit\ every\ evening|jig\ pass\ benefit\ worth\ 95\ dollars|jig\ pass\ benefit\ worth\ 115\ dollars|jig\ pass\ benefit\ on\ top\ of\ income|jig\ pass\ benefit\ after\ thirteen\ months|jig\ pass\ benefit\ after\ fourteen\ months)[.!)]?$/.test(x));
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
