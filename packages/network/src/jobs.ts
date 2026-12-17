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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:champeta\ pass\ benefit|champeta\ pass\ benefit\ program|champeta\ pass\ provided\ benefit|champeta\ pass\ allowance\ benefit|champeta\ pass\ stipend\ benefit|champeta\ pass\ coverage\ benefit|champeta\ pass\ perk\ benefit\ program|champeta\ pass\ access\ benefit\ program|champeta\ pass\ benefit\ provided|employee\ champeta\ pass\ benefit|champeta\ pass\ benefit\ program\ provided|champeta\ pass\ benefits|champeta\ pass\ benefit\ included|champeta\ pass\ benefit\ package|includes\ champeta\ pass\ benefit|free\ champeta\ pass\ benefit|champeta\ pass\ benefit\-program|champeta\-pass\ benefit\-program|champeta\ pass\ benefit\ plan|champeta\ pass\ benefit\ offered|champeta\ pass\ benefits\ program|champeta\ pass\-benefit|champeta\-pass\ benefit|champeta\-pass\-benefit|champeta\ pass\-benefit\ program|champeta\ pass\ benefits\ package|employee\ champeta\ pass\ benefits|champeta\ pass\ benefits\ included|champeta\-pass\ benefits|champeta\ pass\ benefits\ plan|champeta\ pass\ benefits\ offered|includes\ champeta\ pass\ benefits|free\ champeta\ pass\ benefits|a\ champeta\ pass\ benefit|the\ champeta\ pass\ benefit|\(champeta\ pass\ benefit\)|champeta\ pass\ benefit\?|champeta\ pass\ benefit:|champeta\ pass\ benefits\ program\ provided|champeta–pass\ benefit|a\ champeta\ pass\ benefits|the\ champeta\ pass\ benefits|free\ champeta\ pass\ benefits\ program|includes\ champeta\ pass\ benefit\ program|free\ champeta\ pass\ benefit\ program|champeta\ pass\ benefit\ available|champeta\ pass\ benefits\ available|employee\ champeta\ pass\ benefits\ program|our\ champeta\ pass\ benefit|with\ champeta\ pass\ benefit|champeta\ pass–benefit|champeta\ pass\ benefit\ for\ employees|champeta\ pass\ benefits\ for\ employees|champeta\ pass\ benefit\ for\ all\ employees|champeta\ pass\ benefits\ for\ all\ employees|champeta\ pass\ benefit\ for\ staff|champeta\ pass\ benefits\ for\ staff|champeta\ pass\ benefit\ for\ all\ staff|champeta\ pass\ benefits\ for\ all\ staff|champeta—pass\ benefit|champeta\ pass—benefit|champeta—pass\ benefits|champeta\ pass—benefits|champeta–pass\ benefits|champeta\ pass–benefits|champeta\ pass\-benefits|champeta\-pass\-benefits|champeta\ pass\-benefits\ program|champeta\-pass\ benefits\ program|champeta\-pass\ benefit\ program|champeta\-pass\ benefit\ plan|champeta\-pass\ benefits\ plan|champeta\ pass\ benefit\ programs|champeta\ pass\ benefits\ programs|champeta\ pass\ benefits\-program|champeta–pass\ benefit\ program|champeta—pass\ benefit\ program|a\ champeta\ pass\ benefit\ program|the\ champeta\ pass\ benefit\ program|a\ champeta\ pass\ benefits\ program|champeta–pass–benefit|champeta–pass–benefits|champeta—pass—benefit|champeta\ pass\ benefit\ for\ team|champeta\ pass\ benefits\ for\ team|champeta\ pass\ benefit\ for\ the\ team|champeta\ pass\ benefits\ for\ the\ team|including\ champeta\ pass\ benefit|including\ champeta\ pass\ benefits|includes\ a\ champeta\ pass\ benefit|includes\ the\ champeta\ pass\ benefit|including\ a\ champeta\ pass\ benefit|including\ the\ champeta\ pass\ benefit|your\ champeta\ pass\ benefit|champeta\ pass\ benefit\ packages|champeta\ pass\ benefit\ plans|champeta\ pass\ benefits\ packages|champeta\ pass\ benefits\ plans|champeta\ pass\ benefit\ for\ everyone|champeta\ pass\ benefits\ for\ everyone|champeta\ pass\ benefit\ for\ members|champeta\ pass\ benefit\ for\ workers|champeta—pass—benefits|champeta\ pass\ benefit\ for\ team\ members|champeta\ pass\ benefits\ for\ team\ members|champeta\ pass\ benefit\ for\ colleagues|champeta\ pass\ benefits\ for\ colleagues|champeta\ pass\ benefit\ for\ teammates|champeta\ pass\ benefits\ for\ teammates|champeta\ pass\ benefits\ for\ workers|champeta\ pass\ benefit\ for\ all\ workers|champeta\ pass\ benefit\ for\ personnel|champeta\ pass\ benefits\ for\ personnel|champeta\ pass\ benefits\ for\ all\ workers|champeta\ pass\ benefit\ for\ all\ colleagues|champeta\ pass\ benefit\ for\ all\ teammates|champeta\ pass\ benefits\ for\ all\ teammates|champeta\ pass\ benefit\ for\ all\ personnel|champeta\ pass\ benefits\ for\ all\ personnel|champeta\ pass\ benefits\ for\ all\ members|champeta\ pass\ benefit\ for\ all\ members|champeta\ pass\ benefit\ program\ for\ employees|champeta\ pass\ benefits\ program\ for\ employees|champeta\ pass\ benefit\ plan\ for\ staff|champeta\ pass\ benefits\ plan\ for\ staff|champeta\ pass\ benefit\ program\ for\ staff|champeta\ pass\ benefit\ plan\ for\ employees|champeta\ pass\ benefits\ program\ for\ staff|champeta\ pass\ benefits\ plan\ for\ employees|champeta\ pass\ benefit\ for\ our\ staff|champeta\ pass\ benefits\ for\ our\ staff|champeta\ pass\ benefit\ for\ our\ team|champeta\ pass\ benefits\ for\ our\ team|champeta\ pass\ benefit\ for\ our\ employees|employee\ champeta\ pass\ benefit\ program|employee\ champeta\ pass\ benefit\ plan|employees\ champeta\ pass\ benefit\ program|staff\ champeta\ pass\ benefit\ program|monthly\ champeta\ pass\ benefit|monthly\ champeta\ pass\ benefits|monthly\ champeta\ pass\ benefit\ program|monthly\ champeta\ pass\ benefits\ program|monthly\ champeta\ pass\ benefit\ plan|monthly\ champeta\ pass\ benefits\ plan|free\ champeta\ pass\ benefit\ plan|free\ champeta\ pass\ benefits\ plan|champeta\ pass\ benefit\ plan\ provided|champeta\ pass\ benefits\ plan\ provided|champeta\ pass\ benefit\ package\ provided|our\ champeta\ pass\ benefits|champeta\-pass\ benefit\ for\ staff|champeta\-pass\ benefits\ for\ staff|champeta\-pass\ benefit\ for\ employees|champeta\-pass\ benefit\ for\ team|champeta\-pass\ benefit\ for\ all\ employees|champeta\-pass\ benefit\ for\ all\ staff|champeta\ pass\ benefit\ for\ contractors|champeta\ pass\ benefits\ for\ contractors|champeta\ pass\ benefit\ scheme|champeta\ pass\ benefits\ scheme|a\ champeta\-pass\-benefit|a\ champeta\-pass\ benefit|a\ champeta\ pass\-benefit|the\ champeta\-pass\-benefit|the\ champeta\-pass\ benefits|the\ champeta\ pass\-benefits|the\ champeta\-pass\-benefits|champeta\-pass\ benefits\ programs|champeta\-pass\-benefits\ programs|champeta\ pass\-benefits\ programs|annual\ champeta\ pass\ benefit|annual\ champeta\ pass\ benefits|annual\ champeta\ pass\ benefit\ program|annual\ champeta\ pass\ benefit\ plan|champeta\ pass\ benefit\ for\ interns|champeta\ pass\ benefits\ for\ interns|champeta\ pass\ benefit\ program\ for\ interns|generous\ champeta\ pass\ benefit|generous\ champeta\ pass\ benefits|champeta\ pass\ benefit\ for\ you|champeta\ pass\ benefits\ for\ you|with\ a\ champeta\ pass\ benefit|with\ a\ champeta\ pass\ benefits|champeta\ pass\ benefit\ program\ for\ team|champeta\ pass\ benefits\ program\ for\ team|champeta\ pass\ benefit\ plan\ for\ team|champeta\ pass\ benefits\ plan\ for\ team|champeta\ pass\ benefit\ program\ for\ the\ team|champeta\ pass\ benefit\ plan\ for\ the\ team|champeta\ pass\ benefit\ program\ for\ our\ team|champeta\ pass\ benefit\ plan\ for\ our\ team|champeta\ pass\ benefit\ package\ for\ team|champeta\ pass\ benefits\ package\ for\ team|champeta\ pass\ benefit\ programs\ for\ team|champeta\ pass\ benefit\ plans\ for\ team|champeta\ pass\ benefit\ for\ new\ hires|champeta\ pass\ benefits\ for\ new\ hires|champeta\ pass\ benefit\ program\ for\ new\ hires|quarterly\ champeta\ pass\ benefit|quarterly\ champeta\ pass\ benefits|quarterly\ champeta\ pass\ benefit\ program|quarterly\ champeta\ pass\ benefit\ plan|champeta\ passs\ benefit|champeta\ passs\ benefits|champeta\ pass\ benefit\ monthly|champeta\ pass\ benefits\ monthly|wellness\ champeta\ pass\ benefit|champeta\ pass\ benefit\.\.\.|champeta\ pass\ benefit\ program\ for\ all\ employees|champeta\ pass\ benefit\ plan\ for\ all\ staff|champeta\ pass\ benefit\ package\ for\ employees|champeta\ pass\ benefit\ program\ for\ contractors|champeta\ pass\ benefit\ scheme\ for\ employees|champeta\ pass\ benefit\ for\ all\ team\ members|champeta\ pass\ benefit\ available\ for\ employees|champeta\ pass\ benefit\ included\ for\ staff|champeta\ pass\ benefit\ stipend|champeta\ pass\ benefit\ of\ \$100|champeta\ pass\ benefits\ program\ for\ all\ employees|champeta\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ champeta\ pass\ benefit|free\ monthly\ champeta\ pass\ benefits|monthly\ free\ champeta\ pass\ benefit|free\ weekly\ champeta\ pass\ benefit|free\ annual\ champeta\ pass\ benefit|free\ quarterly\ champeta\ pass\ benefit|weekly\ champeta\ pass\ benefit|weekly\ champeta\ pass\ benefits|daily\ champeta\ pass\ benefit|daily\ champeta\ pass\ benefits|generous\ champeta\ pass\ benefit\ program|generous\ champeta\ pass\ benefits\ program|generous\ champeta\ pass\ benefit\ plan|generous\ champeta\ pass\ benefit\ package|monthly\ champeta\ pass\ benefit\ package|monthly\ champeta\ pass\ benefits\ package|annual\ champeta\ pass\ benefit\ package|quarterly\ champeta\ pass\ benefit\ package|weekly\ champeta\ pass\ benefit\ package|monthly\ champeta\ pass\ stipend\ benefit|champeta\ pass\ benefit\ entitlement|champeta\ pass\ benefits\ entitlement|champeta\ pass\ benefit\ offer|champeta\ pass\ benefits\ offer|champeta\ pass\ benefit\ perk|champeta\ pass\ benefits\ perk|champeta\ pass\ benefit\ available\ for\ staff|champeta\ pass\ benefit\ \(included\)|champeta\ pass\ benefits\ \(included\)|free\ champeta\ pass\ benefit\ for\ staff|free\ champeta\ pass\ benefits\ for\ staff|free\ champeta\ pass\ benefit\ for\ employees|free\ champeta\ pass\ benefits\ for\ employees|free\ champeta\ pass\ benefit\ for\ team|free\ champeta\ pass\ benefit\ for\ all\ staff|free\ champeta\ pass\ benefit\ for\ our\ staff|free\ champeta\ pass\ benefit\ for\ our\ team|our\ champeta\ pass\ benefit\ program|our\ champeta\ pass\ benefits\ program|our\ champeta\ pass\ benefit\ plan|our\ champeta\ pass\ benefits\ plan|our\ champeta\ pass\ benefit\ package|our\ champeta\ pass\ benefits\ package|your\ champeta\ pass\ benefit\ program|your\ champeta\ pass\ benefit\ plan|champeta\ pass\ benefit\ for\ remote\ staff|champeta\ pass\ benefits\ for\ remote\ staff|champeta\ pass\ benefit\ for\ remote\ employees|champeta\ pass\ benefits\ for\ remote\ employees|champeta\ pass\ benefit\ for\ remote\ team|champeta\ pass\ benefit\ for\ remote\ workers|champeta\ pass\ benefit\ for\ remote\ team\ members|remote\ champeta\ pass\ benefit|remote\ champeta\ pass\ benefits|remote\ champeta\ pass\ benefit\ program|champeta\ pass\ benefit\ for\ hybrid\ staff|champeta\ pass\ benefit\ for\ hybrid\ employees|hybrid\ champeta\ pass\ benefit|champeta\ pass\ benefit\ for\ on\-site\ staff|staff\ champeta\ pass\ benefit|staff\ champeta\ pass\ benefits|champeta\ pass\ benefit\ schemes|champeta\ pass\ benefits\ schemes|champeta\ pass\ benefit\ of\ \$50|champeta\ pass\ benefits\ of\ \$50|champeta\ pass\ benefit\ of\ \$25|champeta\ pass\ benefit\ of\ \$200|monthly\ free\ champeta\ pass\ benefits|free\ monthly\ champeta\ pass\ benefit\ program|with\ champeta\ pass\ benefits|with\ the\ champeta\ pass\ benefit|with\ the\ champeta\ pass\ benefits|our\ champeta\ pass\ benefit\ for\ staff|our\ champeta\ pass\ benefits\ for\ staff|our\ champeta\ pass\ benefit\ for\ employees|our\ champeta\ pass\ benefit\ for\ team|your\ champeta\ pass\ benefit\ for\ staff|champeta\ pass\ benefits\ provided|champeta\ pass\ benefit\ provided\ for\ staff|weekly\ champeta\ pass\ benefit\ program|weekly\ champeta\ pass\ benefits\ program|weekly\ champeta\ pass\ benefit\ plan|daily\ champeta\ pass\ benefit\ program|champeta\ pass\ benefit\ for\ part\-timers|champeta\ pass\ benefits\ for\ part\-timers|champeta\ pass\ benefit\ for\ part\-time\ staff|champeta\ pass\ benefit\ for\ full\-time\ staff|complimentary\ champeta\ pass\ benefit|complimentary\ champeta\ pass\ benefits|champeta\ pass\ benefit\ for\ vendors|champeta\ pass\ benefits\ for\ vendors|champeta\ pass\ benefit\ onsite|champeta\ pass\ benefits\ onsite|champeta\ pass\ benefit\ on\-site|champeta\ pass\ benefit\ for\ seasonal\ staff|champeta\ pass\ benefits\ for\ seasonal\ staff|champeta\ pass\ benefit\ for\ temporary\ staff|champeta\ pass\ benefits\ for\ temporary\ staff|champeta\ pass\ benefit\ for\ contract\ staff|champeta\ pass\ benefits\ for\ contract\ staff|champeta\ pass\ benefits\ for\ on\-site\ staff|champeta\ pass\ benefits\ for\ on\-site\ employees|champeta\ pass\ benefits\ for\ hybrid\ staff|champeta\ pass\ benefits\ for\ hybrid\ employees|champeta\ pass\ benefit\ for\ hybrid\ team|champeta\ pass\ benefits\ for\ hybrid\ team|champeta\ pass\ benefits\ for\ remote\ workers|champeta\ pass\ benefit\ for\ on\-site\ team|champeta\ pass\ benefits\ for\ on\-site\ team|champeta\ pass\ benefit\ for\ on\-site\ workers|champeta\ pass\ benefits\ for\ on\-site\ workers|champeta\ pass\ benefit\ included\ for\ everyone|champeta\ pass\ benefits\ included\ for\ everyone|champeta\ pass\ benefit\ \(free\)|champeta\ pass\ benefits\ \(free\)|champeta\ pass\ benefit\ for\ seasonal\ employees|champeta\ pass\ benefit\ for\ temporary\ employees|seasonal\ champeta\ pass\ benefit|temporary\ champeta\ pass\ benefit|champeta\ pass\ benefit\ for\ seasonal\ workers|champeta\ pass\ benefits\ for\ seasonal\ workers|champeta\ pass\ benefit\ for\ contract\ workers|champeta\ pass\ benefits\ for\ contract\ workers|champeta\ pass\ benefit\ for\ hybrid\ workers|champeta\ pass\ benefits\ for\ hybrid\ workers|champeta\ pass\ benefit\ options|champeta\ pass\ benefits\ options|champeta\ pass\ benefit\ option|champeta\ pass\ benefit\ for\ volunteers|champeta\ pass\ benefits\ for\ volunteers|champeta\ pass\ benefits\?|champeta\ pass\ benefits:|champeta\ pass\ benefits\.|champeta\ pass\ benefits!|champeta\ pass\ benefits\)|champeta\ pass\ benefit\ included\ for\ all|employees\ champeta\ pass\ benefit|employees\ champeta\ pass\ benefits|a\ champeta\ pass\ benefit\ for\ employees|a\ champeta\ pass\ benefit\ for\ staff|the\ champeta\ pass\ benefit\ for\ employees|the\ champeta\ pass\ benefit\ for\ staff|champeta\ pass\ benefit\ for\ the\ whole\ team|champeta\ pass\ benefits\ for\ the\ whole\ team|champeta\ pass\ benefit\ for\ everybody|champeta\ pass\ benefits\ for\ everybody|paid\ champeta\ pass\ benefit|paid\ champeta\ pass\ benefits|champeta\ pass\ benefit\ reimbursement|champeta\ pass\ benefits\ reimbursement|champeta\ pass\ benefit\ for\ new\ staff|champeta\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ champeta\ pass\ benefit|includes\ generous\ champeta\ pass\ benefit|champeta\ pass\ benefit\ for\ new\ employees|champeta\ pass\ benefits\ for\ new\ employees|champeta\ pass\ benefit\ for\ all|champeta\ pass\ benefits\ for\ all|champeta\ pass\ benefit\ for\ the\ staff|champeta\ pass\ benefits\ for\ the\ staff|champeta\ pass\ benefit\ for\ the\ employees|champeta\ pass\ benefits\ for\ the\ employees|champeta\ pass\ benefit\ for\ people|champeta\ pass\ benefits\ for\ people|champeta\ pass\ benefit\ for\ the\ office|champeta\ pass\ benefits\ for\ the\ office|offers\ champeta\ pass\ benefit|offers\ champeta\ pass\ benefits|champeta\ pass\ benefit\ at\ no\ cost|champeta\ pass\ benefits\ at\ no\ cost|champeta\ pass\ benefit\ annually|champeta\ pass\ benefits\ annually|champeta\ pass\ benefit\ yearly|champeta\ pass\ benefits\ yearly|champeta\ pass\ benefit\ for\ staff\ members|champeta\ pass\ benefits\ for\ staff\ members|champeta\ pass\ benefit\ of\ \$75|champeta\ pass\ benefit\ of\ \$150|champeta\ pass\ benefit\ of\ \$1000|yearly\ champeta\ pass\ benefit|yearly\ champeta\ pass\ benefits|we\ offer\ a\ champeta\ pass\ benefit|we\ offer\ champeta\ pass\ benefit|champeta\ pass\ benefit\ applies|champeta\ pass\ benefits\ apply|champeta\ pass\ benefit\ eligibility|champeta\ pass\ benefits\ eligibility|champeta\ pass\ benefit\ for\ freelancers|champeta\ pass\ benefits\ for\ freelancers|champeta\ pass\ benefit\ for\ gig\ workers|champeta\ pass\ benefit\ for\ shift\ workers|champeta\ pass\ benefit\ for\ night\ staff|champeta\ pass\ benefit\ for\ weekend\ staff|champeta\ pass\ benefit\ for\ hourly\ staff|champeta\ pass\ benefit\ for\ managers|champeta\ pass\ benefit\ for\ directors|champeta\ pass\ benefit\ for\ drivers|champeta\ pass\ benefit\ for\ nurses|champeta\ pass\ benefit\ for\ trainees|champeta\ pass\ benefit\ for\ part\-time\ workers|champeta\ pass\ benefits\ for\ part\-time\ workers|champeta\ pass\ benefit\ for\ full\-time\ workers|champeta\ pass\ benefits\ for\ full\-time\ workers|champeta\ pass\ benefit\ for\ our\ contractors|champeta\ pass\ benefits\ for\ our\ contractors|champeta\ pass\ benefit\ of\ \$250|champeta\ pass\ benefit\ of\ \$300|champeta\ pass\ benefit\ worth\ \$100|champeta\ pass\ benefit\ worth\ \$500|champeta\ pass\ benefit\ up\ to\ \$100|champeta\ pass\ benefits\ up\ to\ \$100|champeta\ pass\ benefit\ \(monthly\)|champeta\ pass\ benefits\ \(monthly\)|champeta\ pass\ benefit\ \(remote\)|champeta\ pass\ benefit\ \(for\ employees\)|champeta\ pass\ benefit\ subsidy|champeta\ pass\ benefit\ discount|champeta\ pass\ benefit\ voucher|subsidized\ champeta\ pass\ benefit|subsidized\ champeta\ pass\ benefits|company\ champeta\ pass\ benefit|company\ champeta\ pass\ benefits|champeta\ pass\ benefit\ –\ program|champeta\ pass\ benefit\ –\ included|champeta\ pass\ benefit!!|champeta\ pass\ benefits!!|champeta\ pass\ benefit!\?|champeta\ pass\ benefit\ for\ students|champeta\ pass\ benefits\ for\ students|champeta\ pass\ benefit\ for\ learners|champeta\ pass\ benefits\ for\ learners|champeta\ pass\ benefit\ for\ pupils|champeta\ pass\ benefit\ for\ teachers|champeta\ pass\ benefit\ for\ parents|champeta\ pass\ benefit\ for\ graduates|champeta\ pass\ benefit\ for\ alumni|champeta\ pass\ benefit\ for\ a\ student|student\ champeta\ pass\ benefit|student\ champeta\ pass\ benefits|champeta\ pass\ benefit\ credit|champeta\ pass\ benefits\ credit|champeta\ pass\ benefit\ credits|champeta\ pass\ benefit\ worth\ \$250|champeta\ pass\ benefits\ worth\ \$250|champeta\ pass\ benefit\ worth\ \$50|champeta\ pass\ benefit\ worth\ \$200|champeta\ pass\ benefit\ worth\ \$75|champeta\ pass\ benefit\ worth\ \$150|champeta\ pass\ benefit\ of\ \$500|champeta\ pass\ benefits\ of\ \$500|champeta\ pass\ benefit\ up\ to\ \$250|champeta\ pass\ benefits\ up\ to\ \$250|champeta\ pass\ benefit\ allowance|champeta\ pass\ benefits\ allowance|champeta\ pass\ benefit\ cashback|champeta\ pass\ benefit\ rebate|champeta\ pass\ benefit\ refund|champeta\ pass\ benefit\-programs|champeta\ pass\ benefits\-programs|champeta\ pass\ benefit\-plans|champeta\ pass\ benefit\-packages|champeta\ pass\ benefit–program|champeta\ pass\ benefit–programs|champeta\ pass\ benefit–plan|champeta\ pass\ benefit–plans|champeta\ pass\ benefit–package|champeta\ pass\ benefit–packages|champeta\ pass\ benefits–program|champeta\ pass\ benefits–programs|champeta\ pass\ benefit—program|champeta\ pass\ benefit—programs|champeta\ pass\ benefit—plan|champeta\ pass\ benefit—package|champeta\ pass\ benefit\ \(staff\)|champeta\ pass\ benefits\ \(staff\)|champeta\ pass\ benefit\ \(employees\)|champeta\ pass\ benefit\ \(team\)|champeta\ pass\ benefit\ \(all\ staff\)|champeta\ pass\ benefit\ \(everyone\)|champeta\ pass\ benefit\ \(for\ staff\)|no\ champeta\ pass\ benefit|no\ champeta\ pass\ benefits|champeta\ pass\ benefit\ policy|champeta\ pass\ benefits\ policy|champeta\ pass\ benefit\ policies|champeta\ pass\ benefits–plan|champeta\ pass\ benefits–plans|champeta\ pass\ benefits–package|champeta\ pass\ benefits–packages|champeta\ pass\ benefits—program|champeta\ pass\ benefits—programs|champeta\ pass\ benefits—plan|champeta\ pass\ benefits—plans|champeta\ pass\ benefits—package|champeta\ pass\ benefits—packages|champeta\ pass\ benefit—plans|champeta\ pass\ benefit—packages|champeta\ pass\ benefit\-perk|champeta\ pass\ benefit\-perks|champeta\ pass\ benefits\-perk|champeta\ pass\ benefit\-scheme|champeta\ pass\ benefit\-schemes|champeta\ pass\ benefit\-option|champeta\ pass\ benefit\-options|champeta\ pass\ benefit\-policy|champeta\ pass\ benefit\-policies|champeta\ pass\ benefit\-entitlement|champeta\ pass\ benefit\-reimbursement|champeta\ pass\ benefit\-stipend|champeta\ pass\ benefit\-allowance|a\ champeta\ pass\ benefit\ plan|a\ champeta\ pass\ benefit\ plans|a\ champeta\ pass\ benefit\ package|a\ champeta\ pass\ benefit\ packages|a\ champeta\ pass\ benefits\ plan|a\ champeta\ pass\ benefits\ package|a\ champeta\ pass\ benefit\ perk|a\ champeta\ pass\ benefit\ scheme|a\ champeta\ pass\ benefit\ policy|the\ champeta\ pass\ benefit\ plan|the\ champeta\ pass\ benefit\ package|the\ champeta\ pass\ benefits\ plan|the\ champeta\ pass\ benefits\ package|the\ champeta\ pass\ benefit\ perk|the\ champeta\ pass\ benefit\ scheme|champeta\ pass\ benefit\ today|champeta\ pass\ benefits\ today|champeta\ pass\ benefit\ now|champeta\ pass\ benefits\ now|champeta\ pass\ benefit\ plan\ today|champeta\ pass\ benefit\ program\ today|champeta\ pass\ benefit\ of\ \$400|champeta\ pass\ benefits\ of\ \$400|champeta\ pass\ benefit\ worth\ \$400|champeta\ pass\ benefits\ worth\ \$400|champeta\ pass\ benefit\ up\ to\ \$400|champeta\ pass\ benefits\ up\ to\ \$400|champeta\ pass\ benefit\ of\ \$600|champeta\ pass\ benefits\ of\ \$600|champeta\ pass\ benefit\ worth\ \$600|champeta\ pass\ benefits\ worth\ \$600|champeta\ pass\ benefit\ up\ to\ \$600|champeta\ pass\ benefits\ up\ to\ \$600|champeta\ pass\ benefit\ of\ \$800|champeta\ pass\ benefits\ of\ \$800|champeta\ pass\ benefit\ worth\ \$800|champeta\ pass\ benefits\ worth\ \$800|champeta\ pass\ benefit\ up\ to\ \$800|champeta\ pass\ benefits\ up\ to\ \$800|champeta\ pass\ benefit\ for\ dads|champeta\ pass\ benefits\ for\ dads|champeta\ pass\ benefit\ for\ fathers|champeta\ pass\ benefits\ for\ fathers|champeta\ pass\ benefits\ for\ parents|champeta\ pass\ benefit\ for\ crew|champeta\ pass\ benefits\ for\ crew|champeta\ pass\ benefit\ for\ aides|champeta\ pass\ benefits\ for\ aides|champeta\ pass\ benefit\ for\ temps|champeta\ pass\ benefits\ for\ temps|champeta\ pass\ benefit\ for\ helpers|champeta\ pass\ benefits\ for\ helpers|champeta\ pass\ benefit\ for\ apprentices|champeta\ pass\ benefits\ for\ apprentices|champeta\ pass\ benefit\ for\ applicants|champeta\ pass\ benefits\ for\ applicants|champeta\ pass\ benefit\ for\ candidates|champeta\ pass\ benefits\ for\ candidates|champeta\ pass\ benefit\ for\ executives|champeta\ pass\ benefits\ for\ executives|champeta\ pass\ benefit\ bonus|champeta\ pass\ benefits\ bonus|champeta\ pass\ benefit\ grant|champeta\ pass\ benefits\ grant|champeta\ pass\ benefit\ points|champeta\ pass\ benefits\ points|champeta\ pass\ benefit\ reward|champeta\ pass\ benefits\ reward|champeta\ pass\ benefit\ coverage|champeta\ pass\ benefits\ coverage|champeta\ pass\ benefit\ fund|champeta\ pass\ benefits\ fund|champeta\ pass\ benefit\ support|champeta\ pass\ benefits\ support|additional\ champeta\ pass\ benefit|additional\ champeta\ pass\ benefits|extra\ champeta\ pass\ benefit|extra\ champeta\ pass\ benefits|champeta\ pass\ benefit\ \$400|champeta\ pass\ benefits\ \$400|champeta\ pass\ benefit\ \$600|champeta\ pass\ benefits\ \$600|champeta\ pass\ benefit\ \$800|champeta\ pass\ benefits\ \$800|champeta\ pass\ benefit\ \$900|champeta\ pass\ benefits\ \$900|champeta\ pass\ benefit\ of\ \$900|champeta\ pass\ benefits\ of\ \$900|champeta\ pass\ benefit\ worth\ \$900|champeta\ pass\ benefits\ worth\ \$900|champeta\ pass\ benefit\ up\ to\ \$900|champeta\ pass\ benefits\ up\ to\ \$900|champeta\ pass\ benefit\ for\ moms|champeta\ pass\ benefits\ for\ moms|champeta\ pass\ benefit\ for\ mothers|champeta\ pass\ benefits\ for\ mothers|champeta\ pass\ benefit\ for\ kids|champeta\ pass\ benefits\ for\ kids|champeta\ pass\ benefit\ for\ children|champeta\ pass\ benefits\ for\ children|champeta\ pass\ benefit\ for\ seniors|champeta\ pass\ benefits\ for\ seniors|champeta\ pass\ benefit\ for\ retirees|champeta\ pass\ benefits\ for\ retirees|champeta\ pass\ benefit\ for\ veterans|champeta\ pass\ benefits\ for\ veterans|champeta\ pass\ benefit\ for\ spouses|champeta\ pass\ benefits\ for\ spouses|champeta\ pass\ benefit\ for\ partners|champeta\ pass\ benefits\ for\ partners|champeta\ pass\ benefit\ for\ families|champeta\ pass\ benefits\ for\ families|champeta\ pass\ benefit\ for\ dependents|champeta\ pass\ benefits\ for\ dependents|champeta\ pass\ benefit\ card|champeta\ pass\ benefits\ card|champeta\ pass\ benefit\ pass|champeta\ pass\ benefits\ pass|champeta\ pass\ benefit\ access|champeta\ pass\ benefits\ access|champeta\ pass\ benefit\ entry|champeta\ pass\ benefits\ entry|champeta\ pass\ benefit\ \$1000|champeta\ pass\ benefits\ \$1000|champeta\ pass\ benefit\ worth\ \$1000|champeta\ pass\ benefits\ worth\ \$1000|champeta\ pass\ benefit\ up\ to\ \$1000|champeta\ pass\ benefits\ up\ to\ \$1000|champeta\ pass\ benefit\ \$125|champeta\ pass\ benefits\ \$125|champeta\ pass\ benefit\ \$175|champeta\ pass\ benefits\ \$175|champeta\ pass\ benefit\ for\ grandparents|champeta\ pass\ benefits\ for\ grandparents|champeta\ pass\ benefit\ for\ toddlers|champeta\ pass\ benefits\ for\ toddlers|champeta\ pass\ benefit\ for\ infants|champeta\ pass\ benefits\ for\ infants|champeta\ pass\ benefit\ for\ babies|champeta\ pass\ benefits\ for\ babies|champeta\ pass\ benefit\ for\ teens|champeta\ pass\ benefits\ for\ teens|champeta\ pass\ benefit\ for\ teenagers|champeta\ pass\ benefits\ for\ teenagers|champeta\ pass\ benefit\ for\ adults|champeta\ pass\ benefits\ for\ adults|champeta\ pass\ benefit\ for\ women|champeta\ pass\ benefits\ for\ women|champeta\ pass\ benefit\ for\ men|champeta\ pass\ benefits\ for\ men|champeta\ pass\ benefit\ for\ girls|champeta\ pass\ benefits\ for\ girls|champeta\ pass\ benefit\ for\ boys|champeta\ pass\ benefits\ for\ boys|champeta\ pass\ benefit\ ticket|champeta\ pass\ benefits\ ticket|champeta\ pass\ benefits\ voucher|champeta\ pass\ benefit\ membership|champeta\ pass\ benefits\ membership|champeta\ pass\ benefit\ subscription|champeta\ pass\ benefits\ subscription|champeta\ pass\ benefit\ \$1500|champeta\ pass\ benefits\ \$1500|champeta\ pass\ benefit\ worth\ \$1500|champeta\ pass\ benefits\ worth\ \$1500|champeta\ pass\ benefit\ up\ to\ \$1500|champeta\ pass\ benefits\ up\ to\ \$1500|champeta\ pass\ benefit\ \$225|champeta\ pass\ benefits\ \$225|champeta\ pass\ benefit\ \$275|champeta\ pass\ benefits\ \$275|champeta\ pass\ benefit\ is\ included|champeta\ pass\ benefits\ are\ included|champeta\ pass\ benefit\ is\ provided|champeta\ pass\ benefits\ are\ provided|champeta\ pass\ benefit\ \-\ included|champeta\ pass\ benefits\ \-\ included|champeta\ pass\ benefit\ \-\ provided|champeta\ pass\ benefits\ \-\ provided|a\ monthly\ champeta\ pass\ benefit|a\ monthly\ champeta\ pass\ benefits|the\ monthly\ champeta\ pass\ benefit|champeta\ pass\ benefit\ per\ month|champeta\ pass\ benefits\ per\ month|champeta\ pass\ benefit\ per\ year|champeta\ pass\ benefits\ per\ year|champeta\ pass\ benefit\ \(worth\ \$100\)|champeta\ pass\ benefits\ \(worth\ \$100\)|champeta\ pass\ benefit\ \&\ more|champeta\ pass\ benefits\ \&\ more|champeta\ pass\ benefit\ from\ day\ one|champeta\ pass\ benefits\ from\ day\ one|champeta\ pass\ benefit\ for\ every\ employee|champeta\ pass\ benefits\ for\ every\ employee|champeta\ pass\ benefit\ for\ each\ employee|champeta\ pass\ benefits\ for\ each\ employee|champeta\ pass\ benefit\ for\ every\ worker|champeta\ pass\ benefits\ for\ every\ worker|champeta\ pass\ benefit\ for\ each\ worker|champeta\ pass\ benefits\ for\ each\ worker|champeta\ pass\ benefit\ for\ employee|champeta\ pass\ benefits\ for\ employee|champeta\ pass\ benefit\ for\ worker|champeta\ pass\ benefits\ for\ worker|champeta\ pass\ benefit\ for\ all\ the\ staff|champeta\ pass\ benefits\ for\ all\ the\ staff|champeta\ pass\ benefit\ for\ all\ the\ employees|champeta\ pass\ benefits\ for\ all\ the\ employees|champeta\ pass\ benefit\ perks|champeta\ pass\ benefits\ perks|champeta\ pass\ benefit\ weekly|champeta\ pass\ benefits\ weekly|champeta\ pass\ benefit\ \$700|champeta\ pass\ benefits\ \$700|champeta\ pass\ benefit\ \$500|champeta\ pass\ benefits\ \$500|champeta\ pass\ benefit\ worth\ \$950|champeta\ pass\ benefits\ worth\ \$950|champeta\ pass\ benefit\ worth\ \$700|champeta\ pass\ benefits\ worth\ \$700|champeta\ pass\ benefit\ up\ to\ \$700|champeta\ pass\ benefits\ up\ to\ \$700|champeta\ pass\ benefit\ for\ sons|champeta\ pass\ benefits\ for\ sons|champeta\ pass\ benefit\ for\ daughters|champeta\ pass\ benefits\ for\ daughters|champeta\ pass\ benefit\ for\ siblings|champeta\ pass\ benefits\ for\ siblings|champeta\ pass\ benefit\ for\ brothers|champeta\ pass\ benefits\ for\ brothers|champeta\ pass\ benefit\ for\ sisters|champeta\ pass\ benefits\ for\ sisters|champeta\ pass\ benefit\ for\ husbands|champeta\ pass\ benefits\ for\ husbands|champeta\ pass\ benefit\ for\ wives|champeta\ pass\ benefits\ for\ wives|champeta\ pass\ benefit\ for\ grandchildren|champeta\ pass\ benefits\ for\ grandchildren|champeta\ pass\ benefit\ for\ nieces|champeta\ pass\ benefits\ for\ nieces|champeta\ pass\ benefit\ for\ nephews|champeta\ pass\ benefits\ for\ nephews|champeta\ pass\ benefit\ for\ uncles|champeta\ pass\ benefits\ for\ uncles|champeta\ pass\ benefit\ for\ aunts|champeta\ pass\ benefits\ for\ aunts|champeta\ pass\ benefit\ for\ cousins|champeta\ pass\ benefits\ for\ cousins|champeta\ pass\ benefit\ wallet|champeta\ pass\ benefits\ wallet|champeta\ pass\ benefit\ gift|champeta\ pass\ benefits\ gift|champeta\ pass\ benefit\ coupon|champeta\ pass\ benefits\ coupon|champeta\ pass\ benefit\ deal|champeta\ pass\ benefits\ deal|champeta\ pass\ benefit\ credit\ card|champeta\ pass\ benefits\ credit\ card|champeta\ pass\ benefit\ gift\ card|champeta\ pass\ benefits\ gift\ card|champeta\ pass\ benefit\ \$2000|champeta\ pass\ benefits\ \$2000|champeta\ pass\ benefit\ worth\ \$2000|champeta\ pass\ benefits\ worth\ \$2000|champeta\ pass\ benefit\ up\ to\ \$2000|champeta\ pass\ benefits\ up\ to\ \$2000|champeta\ pass\ benefit\ \$325|champeta\ pass\ benefits\ \$325|champeta\ pass\ benefit\ \$375|champeta\ pass\ benefits\ \$375|champeta\ pass\ benefit…|champeta\ pass\ benefits…|champeta\ pass\ benefit\ …|champeta\ pass\ benefits\ …|champeta\ pass\ benefit\-|champeta\ pass\ benefits\-|champeta\ pass\ benefit\ \-|champeta\ pass\ benefits\ \-|champeta\ pass\ benefit–|champeta\ pass\ benefits–|champeta\ pass\ benefit—|champeta\ pass\ benefits—|champeta\ pass\ benefit\ wallet\ for\ employees|champeta\ pass\ benefits\ wallet\ for\ employees|champeta\ pass\ benefit\ wallet\ for\ staff|champeta\ pass\ benefits\ wallet\ for\ staff|champeta\ pass\ benefit\ for\ in\-laws|champeta\ pass\ benefits\ for\ in\-laws|champeta\ pass\ benefit\ for\ stepchildren|champeta\ pass\ benefits\ for\ stepchildren|champeta\ pass\ benefit\ for\ stepkids|champeta\ pass\ benefits\ for\ stepkids|champeta\ pass\ benefit\ for\ foster\ children|champeta\ pass\ benefits\ for\ foster\ children|champeta\ pass\ benefit\ for\ adopted\ children|champeta\ pass\ benefits\ for\ adopted\ children|champeta\ pass\ benefit\ for\ godchildren|champeta\ pass\ benefits\ for\ godchildren|champeta\ pass\ benefit\ for\ grandsons|champeta\ pass\ benefits\ for\ grandsons|champeta\ pass\ benefit\ for\ granddaughters|champeta\ pass\ benefits\ for\ granddaughters|champeta\ pass\ benefit\ for\ great\-grandchildren|champeta\ pass\ benefits\ for\ great\-grandchildren|champeta\ pass\ benefit\ for\ parents\-in\-law|champeta\ pass\ benefits\ for\ parents\-in\-law|champeta\ pass\ benefit\ for\ mothers\-in\-law|champeta\ pass\ benefits\ for\ mothers\-in\-law|champeta\ pass\ benefit\ for\ fathers\-in\-law|champeta\ pass\ benefits\ for\ fathers\-in\-law|champeta\ pass\ benefit\ for\ sisters\-in\-law|champeta\ pass\ benefits\ for\ sisters\-in\-law|champeta\ pass\ benefit\ for\ brothers\-in\-law|champeta\ pass\ benefits\ for\ brothers\-in\-law|champeta\ pass\ benefit\ check|champeta\ pass\ benefits\ check|champeta\ pass\ benefit\ payout|champeta\ pass\ benefits\ payout|champeta\ pass\ benefit\ app|champeta\ pass\ benefits\ app|champeta\ pass\ benefit\ portal|champeta\ pass\ benefits\ portal|champeta\ pass\ benefit\ account|champeta\ pass\ benefits\ account|champeta\ pass\ benefit\ balance|champeta\ pass\ benefits\ balance|champeta\ pass\ benefit\ \$2500|champeta\ pass\ benefits\ \$2500|champeta\ pass\ benefit\ worth\ \$2500|champeta\ pass\ benefits\ worth\ \$2500|champeta\ pass\ benefit\ up\ to\ \$2500|champeta\ pass\ benefits\ up\ to\ \$2500|champeta\ pass\ benefit\ \$100|champeta\ pass\ benefits\ \$100|champeta\ pass\ benefit\ \$425|champeta\ pass\ benefits\ \$425|champeta\ pass\ benefit\ \$475|champeta\ pass\ benefits\ \$475|champeta\ pass\ benefit\ each\ month|champeta\ pass\ benefits\ each\ month|champeta\ pass\ benefit\ every\ month|champeta\ pass\ benefits\ every\ month|champeta\ pass\ benefit\ each\ year|champeta\ pass\ benefits\ each\ year|champeta\ pass\ benefit\ every\ year|champeta\ pass\ benefits\ every\ year|champeta\ pass\ benefit\ each\ week|champeta\ pass\ benefits\ each\ week|champeta\ pass\ benefit\ every\ week|champeta\ pass\ benefits\ every\ week|champeta\ pass\ benefit\ each\ day|champeta\ pass\ benefits\ each\ day|champeta\ pass\ benefit\ every\ day|champeta\ pass\ benefits\ every\ day|champeta\ pass\ benefit\ per\ week|champeta\ pass\ benefits\ per\ week|champeta\ pass\ benefit\ per\ day|champeta\ pass\ benefits\ per\ day|champeta\ pass\ benefit;|champeta\ pass\ benefits;|champeta\ pass\ benefit,|champeta\ pass\ benefits,|champeta\ pass\ benefit\ check\ for\ employees|champeta\ pass\ benefits\ check\ for\ employees|champeta\ pass\ benefit\ account\ for\ staff|champeta\ pass\ benefits\ account\ for\ staff|free\ champeta\ pass\ benefits\ for\ all\ staff|free\ champeta\ pass\ benefit\ for\ all\ employees|free\ champeta\ pass\ benefits\ for\ all\ employees|free\ champeta\ pass\ benefits\ for\ team|free\ champeta\ pass\ benefit\ for\ volunteers|free\ champeta\ pass\ benefits\ for\ volunteers|free\ champeta\ pass\ benefit\ for\ workers|free\ champeta\ pass\ benefits\ for\ workers|free\ champeta\ pass\ benefit\ for\ everyone|free\ champeta\ pass\ benefits\ for\ everyone|free\ champeta\ pass\ benefit\ for\ team\ members|free\ champeta\ pass\ benefits\ for\ team\ members|free\ champeta\ pass\ benefit\ for\ colleagues|free\ champeta\ pass\ benefits\ for\ colleagues|includes\ champeta\ pass\ benefit\ for\ staff|includes\ champeta\ pass\ benefits\ for\ staff|includes\ champeta\ pass\ benefit\ for\ employees|includes\ champeta\ pass\ benefits\ for\ employees|includes\ champeta\ pass\ benefit\ for\ all\ staff|includes\ champeta\ pass\ benefits\ for\ all\ staff|includes\ champeta\ pass\ benefit\ for\ all\ employees|includes\ champeta\ pass\ benefits\ for\ all\ employees|includes\ champeta\ pass\ benefit\ for\ team|includes\ champeta\ pass\ benefits\ for\ team|includes\ champeta\ pass\ benefit\ for\ volunteers|includes\ champeta\ pass\ benefits\ for\ volunteers|includes\ champeta\ pass\ benefit\ for\ workers|includes\ champeta\ pass\ benefits\ for\ workers|includes\ champeta\ pass\ benefit\ for\ everyone|includes\ champeta\ pass\ benefits\ for\ everyone|includes\ champeta\ pass\ benefit\ for\ team\ members|includes\ champeta\ pass\ benefits\ for\ team\ members|includes\ champeta\ pass\ benefit\ for\ colleagues|includes\ champeta\ pass\ benefits\ for\ colleagues|with\ champeta\ pass\ benefit\ for\ staff|with\ champeta\ pass\ benefits\ for\ staff|with\ champeta\ pass\ benefit\ for\ employees|with\ champeta\ pass\ benefits\ for\ employees|with\ champeta\ pass\ benefit\ for\ all\ staff|with\ champeta\ pass\ benefits\ for\ all\ staff|with\ champeta\ pass\ benefit\ for\ all\ employees|with\ champeta\ pass\ benefits\ for\ all\ employees|with\ champeta\ pass\ benefit\ for\ team|with\ champeta\ pass\ benefits\ for\ team|with\ champeta\ pass\ benefit\ for\ volunteers|with\ champeta\ pass\ benefits\ for\ volunteers|with\ champeta\ pass\ benefit\ for\ workers|with\ champeta\ pass\ benefits\ for\ workers|with\ champeta\ pass\ benefit\ for\ everyone|with\ champeta\ pass\ benefits\ for\ everyone|with\ champeta\ pass\ benefit\ for\ team\ members|with\ champeta\ pass\ benefits\ for\ team\ members|with\ champeta\ pass\ benefit\ for\ colleagues|with\ champeta\ pass\ benefits\ for\ colleagues|our\ champeta\ pass\ benefits\ for\ employees|our\ champeta\ pass\ benefit\ for\ all\ staff|our\ champeta\ pass\ benefits\ for\ all\ staff|our\ champeta\ pass\ benefit\ for\ all\ employees|our\ champeta\ pass\ benefits\ for\ all\ employees|our\ champeta\ pass\ benefits\ for\ team|our\ champeta\ pass\ benefit\ for\ volunteers|our\ champeta\ pass\ benefits\ for\ volunteers|our\ champeta\ pass\ benefit\ for\ workers|our\ champeta\ pass\ benefits\ for\ workers|our\ champeta\ pass\ benefit\ for\ everyone|our\ champeta\ pass\ benefits\ for\ everyone|our\ champeta\ pass\ benefit\ for\ team\ members|our\ champeta\ pass\ benefits\ for\ team\ members|our\ champeta\ pass\ benefit\ for\ colleagues|our\ champeta\ pass\ benefits\ for\ colleagues|your\ champeta\ pass\ benefits\ for\ staff|your\ champeta\ pass\ benefit\ for\ employees|your\ champeta\ pass\ benefits\ for\ employees|your\ champeta\ pass\ benefit\ for\ all\ staff|your\ champeta\ pass\ benefits\ for\ all\ staff|your\ champeta\ pass\ benefit\ for\ all\ employees|your\ champeta\ pass\ benefits\ for\ all\ employees|your\ champeta\ pass\ benefit\ for\ team|your\ champeta\ pass\ benefits\ for\ team|your\ champeta\ pass\ benefit\ for\ volunteers|your\ champeta\ pass\ benefits\ for\ volunteers|your\ champeta\ pass\ benefit\ for\ workers|your\ champeta\ pass\ benefits\ for\ workers|your\ champeta\ pass\ benefit\ for\ everyone|your\ champeta\ pass\ benefits\ for\ everyone|your\ champeta\ pass\ benefit\ for\ team\ members|your\ champeta\ pass\ benefits\ for\ team\ members|your\ champeta\ pass\ benefit\ for\ colleagues|your\ champeta\ pass\ benefits\ for\ colleagues|champeta\ pass\ benefit\ for\ widows|champeta\ pass\ benefits\ for\ widows|champeta\ pass\ benefit\ for\ widowers|champeta\ pass\ benefits\ for\ widowers|champeta\ pass\ benefit\ for\ orphans|champeta\ pass\ benefits\ for\ orphans|champeta\ pass\ benefit\ for\ foster\ parents|champeta\ pass\ benefits\ for\ foster\ parents|champeta\ pass\ benefit\ for\ single\ parents|champeta\ pass\ benefits\ for\ single\ parents|champeta\ pass\ benefit\ for\ new\ parents|champeta\ pass\ benefits\ for\ new\ parents|champeta\ pass\ benefit\ for\ expecting\ mothers|champeta\ pass\ benefits\ for\ expecting\ mothers|champeta\ pass\ benefit\ for\ pregnant\ women|champeta\ pass\ benefits\ for\ pregnant\ women|champeta\ pass\ benefit\ helpline|champeta\ pass\ benefits\ helpline|champeta\ pass\ benefit\ hotline|champeta\ pass\ benefits\ hotline|champeta\ pass\ benefit\ center|champeta\ pass\ benefits\ center|champeta\ pass\ benefit\ centre|champeta\ pass\ benefits\ centre|champeta\ pass\ benefit\ office|champeta\ pass\ benefits\ office|champeta\ pass\ benefit\ desk|champeta\ pass\ benefits\ desk|champeta\ pass\ benefit\ line|champeta\ pass\ benefits\ line|champeta\ pass\ benefit\ \$3000|champeta\ pass\ benefits\ \$3000|champeta\ pass\ benefit\ worth\ \$3000|champeta\ pass\ benefits\ worth\ \$3000|champeta\ pass\ benefit\ up\ to\ \$3000|champeta\ pass\ benefits\ up\ to\ \$3000|champeta\ pass\ benefit\ \$525|champeta\ pass\ benefits\ \$525|champeta\ pass\ benefit\ \$575|champeta\ pass\ benefits\ \$575|champeta\ pass\ benefit\ twice\ a\ month|champeta\ pass\ benefits\ twice\ a\ month|champeta\ pass\ benefit\ twice\ a\ year|champeta\ pass\ benefits\ twice\ a\ year|champeta\ pass\ benefit\ once\ a\ month|champeta\ pass\ benefits\ once\ a\ month|champeta\ pass\ benefit\ once\ a\ year|champeta\ pass\ benefits\ once\ a\ year|champeta\ pass\ benefit\.\.|champeta\ pass\ benefits\.\.|free\ champeta\-pass\ benefit|free\ champeta\-pass\ benefits|includes\ champeta\-pass\ benefit|includes\ champeta\-pass\ benefits|with\ champeta\-pass\ benefit|with\ champeta\-pass\ benefits|our\ champeta\-pass\ benefit|our\ champeta\-pass\ benefits|your\ champeta\-pass\ benefit|your\ champeta\-pass\ benefits|a\ champeta\-pass\ benefits|the\ champeta\-pass\ benefit|monthly\ champeta\-pass\ benefit|monthly\ champeta\-pass\ benefits|annual\ champeta\-pass\ benefit|annual\ champeta\-pass\ benefits|generous\ champeta\-pass\ benefit|generous\ champeta\-pass\ benefits|paid\ champeta\-pass\ benefit|paid\ champeta\-pass\ benefits|champeta\-pass\ benefits\ for\ employees|champeta\-pass\ benefits\ for\ all\ staff|champeta\-pass\ benefits\ for\ all\ employees|champeta\-pass\ benefits\ for\ team|champeta\-pass\ benefit\ for\ volunteers|champeta\-pass\ benefits\ for\ volunteers|champeta\-pass\ benefit\ for\ workers|champeta\-pass\ benefits\ for\ workers|champeta\-pass\ benefit\ for\ everyone|champeta\-pass\ benefits\ for\ everyone|champeta\-pass\ benefit\ for\ team\ members|champeta\-pass\ benefits\ for\ team\ members|champeta\-pass\ benefit\ for\ colleagues|champeta\-pass\ benefits\ for\ colleagues|champeta\-pass\ benefit\ for\ contractors|champeta\-pass\ benefits\ for\ contractors|champeta\-pass\ benefit\ for\ interns|champeta\-pass\ benefits\ for\ interns|champeta\-pass\ benefit\ package|champeta\-pass\ benefits\ package|champeta\-pass\ benefit\ scheme|champeta\-pass\ benefits\ scheme|champeta\-pass\ benefit\ policy|champeta\-pass\ benefits\ policy|champeta\-pass\ benefit\ perk|champeta\-pass\ benefits\ perk|champeta\-pass\ benefit\ options|champeta\-pass\ benefits\ options|champeta\ pass\ benefit\ \$3500|champeta\ pass\ benefits\ \$3500|champeta\ pass\ benefit\ worth\ \$3500|champeta\ pass\ benefits\ worth\ \$3500|champeta\ pass\ benefit\ up\ to\ \$3500|champeta\ pass\ benefits\ up\ to\ \$3500|champeta\ pass\ benefit\ \$625|champeta\ pass\ benefits\ \$625|champeta\ pass\ benefit\ \$675|champeta\ pass\ benefits\ \$675|champeta\ pass\ benefit\ for\ stepparents|champeta\ pass\ benefits\ for\ stepparents|champeta\ pass\ benefit\ for\ stepmothers|champeta\ pass\ benefits\ for\ stepmothers|champeta\ pass\ benefit\ for\ stepfathers|champeta\ pass\ benefits\ for\ stepfathers|champeta\ pass\ benefit\ for\ godparents|champeta\ pass\ benefits\ for\ godparents|champeta\ pass\ benefit\ for\ godmothers|champeta\ pass\ benefits\ for\ godmothers|champeta\ pass\ benefit\ for\ godfathers|champeta\ pass\ benefits\ for\ godfathers|champeta\ pass\ benefit\ for\ boyfriends|champeta\ pass\ benefits\ for\ boyfriends|champeta\ pass\ benefit\ for\ girlfriends|champeta\ pass\ benefits\ for\ girlfriends|champeta\ pass\ benefit\ marketplace|champeta\ pass\ benefits\ marketplace|champeta\ pass\ benefit\ store|champeta\ pass\ benefits\ store|champeta\ pass\ benefit\ shop|champeta\ pass\ benefits\ shop|champeta\ pass\ benefit\ catalog|champeta\ pass\ benefits\ catalog|champeta\ pass\ benefit\ catalogue|champeta\ pass\ benefits\ catalogue|champeta\ pass\ benefit\ directory|champeta\ pass\ benefits\ directory|champeta\ pass\ benefit\ guide|champeta\ pass\ benefits\ guide|champeta\ pass\ benefit\ handbook|champeta\ pass\ benefits\ handbook|champeta\ pass\ benefit\ every\ other\ month|champeta\ pass\ benefits\ every\ other\ month|champeta\ pass\ benefit\ every\ other\ year|champeta\ pass\ benefits\ every\ other\ year|champeta\ pass\ benefit\ every\ other\ week|champeta\ pass\ benefits\ every\ other\ week|champeta\ pass\ benefit\ twice\ weekly|champeta\ pass\ benefits\ twice\ weekly|champeta\ pass\ benefit\ twice\ monthly|champeta\ pass\ benefits\ twice\ monthly|champeta\ pass\ benefit\ twice\ yearly|champeta\ pass\ benefits\ twice\ yearly|champeta\ pass\ benefit\ once\ weekly|champeta\ pass\ benefits\ once\ weekly|champeta\ pass\ benefits\.\.\.|"champeta\ pass\ benefit"|"champeta\ pass\ benefits"|'champeta\ pass\ benefit'|'champeta\ pass\ benefits'|“champeta\ pass\ benefit”|“champeta\ pass\ benefits”|‘champeta\ pass\ benefit’|‘champeta\ pass\ benefits’|\[champeta\ pass\ benefit\]|\[champeta\ pass\ benefits\]|\{champeta\ pass\ benefit\}|\{champeta\ pass\ benefits\}|«champeta\ pass\ benefit»|«champeta\ pass\ benefits»|\(champeta\ pass\ benefit|\(champeta\ pass\ benefits|\[champeta\ pass\ benefit|\[champeta\ pass\ benefits|champeta​\ pass\ benefit|champeta​\ pass\ benefits|champeta\ pass\ bene​fit|champeta\ pass\ bene​fits|champeta‌\ pass\ benefit|champeta‌\ pass\ benefits|champeta\ pass\ bene‌fit|champeta\ pass\ bene‌fits|champeta‍\ pass\ benefit|champeta‍\ pass\ benefits|champeta\ pass\ bene‍fit|champeta\ pass\ bene‍fits|champeta­\ pass\ benefit|champeta­\ pass\ benefits|champeta\ pass\ bene­fit|champeta\ pass\ bene­fits|champeta⁠\ pass\ benefit|champeta⁠\ pass\ benefits|champeta\ pass\ bene⁠fit|champeta\ pass\ bene⁠fits|champeta﻿\ pass\ benefit|champeta﻿\ pass\ benefits|champeta\ pass\ bene﻿fit|champeta\ pass\ bene﻿fits|champeta\ pass\ benefit\ \&\ perks|champeta\ pass\ benefits\ \&\ perks|champeta\ pass\ benefit\ \+\ perks|champeta\ pass\ benefits\ \+\ perks|champeta\ pass\ benefit\ \&\ benefits|champeta\ pass\ benefits\ \&\ benefits|champeta\ pass\ benefit\ \+\ benefits|champeta\ pass\ benefits\ \+\ benefits|champeta\ pass\ benefit\ \&\ extras|champeta\ pass\ benefits\ \&\ extras|champeta\ pass\ benefit\ \+\ extras|champeta\ pass\ benefits\ \+\ extras|plus\ champeta\ pass\ benefit|plus\ champeta\ pass\ benefits|plus\ champeta\ pass\ benefit\ program|plus\ champeta\ pass\ benefits\ program|also\ champeta\ pass\ benefit|also\ champeta\ pass\ benefits|also\ champeta\ pass\ benefit\ program|also\ champeta\ pass\ benefits\ program|our\ champeta\ pass\ benefit\ scheme|our\ champeta\ pass\ benefits\ scheme|our\ champeta\ pass\ benefit\ perk|our\ champeta\ pass\ benefits\ perk|your\ champeta\ pass\ benefits\ program|your\ champeta\ pass\ benefits\ plan|your\ champeta\ pass\ benefit\ package|your\ champeta\ pass\ benefits\ package|your\ champeta\ pass\ benefit\ scheme|your\ champeta\ pass\ benefits\ scheme|your\ champeta\ pass\ benefit\ perk|your\ champeta\ pass\ benefits\ perk|the\ champeta\ pass\ benefits\ program|the\ champeta\ pass\ benefits\ scheme|the\ champeta\ pass\ benefits\ perk|a\ champeta\ pass\ benefits\ scheme|a\ champeta\ pass\ benefits\ perk|free\ champeta\ pass\ benefit\ package|free\ champeta\ pass\ benefits\ package|free\ champeta\ pass\ benefit\ scheme|free\ champeta\ pass\ benefits\ scheme|free\ champeta\ pass\ benefit\ perk|free\ champeta\ pass\ benefits\ perk|staff\ champeta\ pass\ benefits\ program|staff\ champeta\ pass\ benefit\ plan|staff\ champeta\ pass\ benefits\ plan|staff\ champeta\ pass\ benefit\ package|staff\ champeta\ pass\ benefits\ package|staff\ champeta\ pass\ benefit\ scheme|staff\ champeta\ pass\ benefits\ scheme|staff\ champeta\ pass\ benefit\ perk|staff\ champeta\ pass\ benefits\ perk|employee\ champeta\ pass\ benefits\ plan|employee\ champeta\ pass\ benefit\ package|employee\ champeta\ pass\ benefits\ package|employee\ champeta\ pass\ benefit\ scheme|employee\ champeta\ pass\ benefits\ scheme|employee\ champeta\ pass\ benefit\ perk|employee\ champeta\ pass\ benefits\ perk|monthly\ champeta\ pass\ benefit\ scheme|monthly\ champeta\ pass\ benefits\ scheme|monthly\ champeta\ pass\ benefit\ perk|monthly\ champeta\ pass\ benefits\ perk|annual\ champeta\ pass\ benefits\ program|annual\ champeta\ pass\ benefits\ plan|annual\ champeta\ pass\ benefits\ package|annual\ champeta\ pass\ benefit\ scheme|annual\ champeta\ pass\ benefits\ scheme|annual\ champeta\ pass\ benefit\ perk|annual\ champeta\ pass\ benefits\ perk|generous\ champeta\ pass\ benefits\ plan|generous\ champeta\ pass\ benefits\ package|generous\ champeta\ pass\ benefit\ scheme|generous\ champeta\ pass\ benefits\ scheme|generous\ champeta\ pass\ benefit\ perk|generous\ champeta\ pass\ benefits\ perk|paid\ champeta\ pass\ benefit\ program|paid\ champeta\ pass\ benefits\ program|paid\ champeta\ pass\ benefit\ plan|paid\ champeta\ pass\ benefits\ plan|paid\ champeta\ pass\ benefit\ package|paid\ champeta\ pass\ benefits\ package|paid\ champeta\ pass\ benefit\ scheme|paid\ champeta\ pass\ benefits\ scheme|paid\ champeta\ pass\ benefit\ perk|paid\ champeta\ pass\ benefits\ perk|includes\ champeta\ pass\ benefits\ program|includes\ champeta\ pass\ benefit\ plan|includes\ champeta\ pass\ benefits\ plan|includes\ champeta\ pass\ benefit\ package|includes\ champeta\ pass\ benefits\ package|includes\ champeta\ pass\ benefit\ scheme|includes\ champeta\ pass\ benefits\ scheme|includes\ champeta\ pass\ benefit\ perk|includes\ champeta\ pass\ benefits\ perk|with\ champeta\ pass\ benefit\ program|with\ champeta\ pass\ benefits\ program|with\ champeta\ pass\ benefit\ plan|with\ champeta\ pass\ benefits\ plan|with\ champeta\ pass\ benefit\ package|with\ champeta\ pass\ benefits\ package|with\ champeta\ pass\ benefit\ scheme|with\ champeta\ pass\ benefits\ scheme|with\ champeta\ pass\ benefit\ perk|with\ champeta\ pass\ benefits\ perk|champeta\ pass\ benefit\ for\ fiances|champeta\ pass\ benefits\ for\ fiances|champeta\ pass\ benefit\ for\ fiancees|champeta\ pass\ benefits\ for\ fiancees|champeta\ pass\ benefit\ for\ roommates|champeta\ pass\ benefits\ for\ roommates|champeta\ pass\ benefit\ for\ housemates|champeta\ pass\ benefits\ for\ housemates|champeta\ pass\ benefit\ for\ neighbors|champeta\ pass\ benefits\ for\ neighbors|champeta\ pass\ benefit\ for\ neighbours|champeta\ pass\ benefits\ for\ neighbours|champeta\ pass\ benefit\ for\ guests|champeta\ pass\ benefits\ for\ guests|champeta\ pass\ benefit\ for\ visitors|champeta\ pass\ benefits\ for\ visitors|champeta\ pass\ benefit\ lounge|champeta\ pass\ benefits\ lounge|champeta\ pass\ benefit\ room|champeta\ pass\ benefits\ room|champeta\ pass\ benefit\ space|champeta\ pass\ benefits\ space|champeta\ pass\ benefit\ area|champeta\ pass\ benefits\ area|champeta\ pass\ benefit\ zone|champeta\ pass\ benefits\ zone|champeta\ pass\ benefit\ corner|champeta\ pass\ benefits\ corner|champeta\ pass\ benefit\ hub|champeta\ pass\ benefits\ hub|champeta\ pass\ benefit\ club|champeta\ pass\ benefits\ club|champeta\ pass\ benefit\ \$4000|champeta\ pass\ benefits\ \$4000|champeta\ pass\ benefit\ worth\ \$4000|champeta\ pass\ benefits\ worth\ \$4000|champeta\ pass\ benefit\ up\ to\ \$4000|champeta\ pass\ benefits\ up\ to\ \$4000|champeta\ pass\ benefit\ \$725|champeta\ pass\ benefits\ \$725|champeta\ pass\ benefit\ \$775|champeta\ pass\ benefits\ \$775|champeta\ pass\ benefit\ every\ fortnight|champeta\ pass\ benefits\ every\ fortnight|champeta\ pass\ benefit\ fortnightly|champeta\ pass\ benefits\ fortnightly|champeta\ pass\ benefit\ biweekly|champeta\ pass\ benefits\ biweekly|champeta\ pass\ benefit\ every\ two\ weeks|champeta\ pass\ benefits\ every\ two\ weeks|champeta\ pass\ benefit\ every\ two\ months|champeta\ pass\ benefits\ every\ two\ months|champeta\ pass\ benefit\~|champeta\ pass\ benefits\~|champeta\ pass\ benefit\*|champeta\ pass\ benefits\*|champeta\ pass\ benefit\ for\ landlords|champeta\ pass\ benefits\ for\ landlords|champeta\ pass\ benefit\ for\ landladies|champeta\ pass\ benefits\ for\ landladies|champeta\ pass\ benefit\ for\ tenants|champeta\ pass\ benefits\ for\ tenants|champeta\ pass\ benefit\ for\ renters|champeta\ pass\ benefits\ for\ renters|champeta\ pass\ benefit\ for\ homeowners|champeta\ pass\ benefits\ for\ homeowners|champeta\ pass\ benefit\ for\ residents|champeta\ pass\ benefits\ for\ residents|champeta\ pass\ benefit\ for\ occupants|champeta\ pass\ benefits\ for\ occupants|champeta\ pass\ benefit\ for\ dwellers|champeta\ pass\ benefits\ for\ dwellers|champeta\ pass\ benefit\ for\ lodgers|champeta\ pass\ benefits\ for\ lodgers|champeta\ pass\ benefit\ for\ boarders|champeta\ pass\ benefits\ for\ boarders|champeta\ pass\ benefit\ arena|champeta\ pass\ benefits\ arena|champeta\ pass\ benefit\ stadium|champeta\ pass\ benefits\ stadium|champeta\ pass\ benefit\ venue|champeta\ pass\ benefits\ venue|champeta\ pass\ benefit\ campus|champeta\ pass\ benefits\ campus|champeta\ pass\ benefit\ facility|champeta\ pass\ benefits\ facility|champeta\ pass\ benefit\ complex|champeta\ pass\ benefits\ complex|champeta\ pass\ benefit\ pavilion|champeta\ pass\ benefits\ pavilion|champeta\ pass\ benefit\ terrace|champeta\ pass\ benefits\ terrace|champeta\ pass\ benefit\ balcony|champeta\ pass\ benefits\ balcony|champeta\ pass\ benefit\ deck|champeta\ pass\ benefits\ deck|champeta\ pass\ benefit\ patio|champeta\ pass\ benefits\ patio|champeta\ pass\ benefit\ \$4500|champeta\ pass\ benefits\ \$4500|champeta\ pass\ benefit\ worth\ \$4500|champeta\ pass\ benefits\ worth\ \$4500|champeta\ pass\ benefit\ up\ to\ \$4500|champeta\ pass\ benefits\ up\ to\ \$4500|champeta\ pass\ benefit\ \$825|champeta\ pass\ benefits\ \$825|champeta\ pass\ benefit\ \$875|champeta\ pass\ benefits\ \$875|champeta\ pass\ benefit\ each\ quarter|champeta\ pass\ benefits\ each\ quarter|champeta\ pass\ benefit\ per\ quarter|champeta\ pass\ benefits\ per\ quarter|champeta\ pass\ benefit\ every\ semester|champeta\ pass\ benefits\ every\ semester|champeta\ pass\ benefit\ each\ semester|champeta\ pass\ benefits\ each\ semester|champeta\ pass\ benefit\ per\ semester|champeta\ pass\ benefits\ per\ semester|champeta\ pass\ benefit\ every\ trimester|champeta\ pass\ benefits\ every\ trimester|champeta\ pass\ benefit\^|champeta\ pass\ benefits\^|champeta\ pass\ benefit\#|champeta\ pass\ benefits\#|champeta\ pass\ benefit@|champeta\ pass\ benefits@|•champeta\ pass\ benefit|•champeta\ pass\ benefits|\*\ champeta\ pass\ benefit|\*\ champeta\ pass\ benefits|>\ champeta\ pass\ benefit|>\ champeta\ pass\ benefits|—\ champeta\ pass\ benefit|—\ champeta\ pass\ benefits|–\ champeta\ pass\ benefit|–\ champeta\ pass\ benefits|enjoy\ champeta\ pass\ benefit|enjoy\ champeta\ pass\ benefits|enjoy\ champeta\ pass\ benefit\ program|enjoy\ champeta\ pass\ benefits\ program|get\ champeta\ pass\ benefit|get\ champeta\ pass\ benefits|get\ champeta\ pass\ benefit\ program|get\ champeta\ pass\ benefits\ program|receive\ champeta\ pass\ benefit|receive\ champeta\ pass\ benefits|receive\ champeta\ pass\ benefit\ program|receive\ champeta\ pass\ benefits\ program|offering\ champeta\ pass\ benefit|offering\ champeta\ pass\ benefits|offering\ champeta\ pass\ benefit\ program|offering\ champeta\ pass\ benefits\ program|providing\ champeta\ pass\ benefit|providing\ champeta\ pass\ benefits|providing\ champeta\ pass\ benefit\ program|providing\ champeta\ pass\ benefits\ program|featuring\ champeta\ pass\ benefit|featuring\ champeta\ pass\ benefits|featuring\ champeta\ pass\ benefit\ program|featuring\ champeta\ pass\ benefits\ program|champeta\ pass\ benefit\ \&\ rewards|champeta\ pass\ benefits\ \&\ rewards|champeta\ pass\ benefit\ \+\ rewards|champeta\ pass\ benefits\ \+\ rewards|champeta\ pass\ benefit\ \&\ savings|champeta\ pass\ benefits\ \&\ savings|champeta\ pass\ benefit\ \+\ savings|champeta\ pass\ benefits\ \+\ savings|champeta\ pass\ benefit\ \&\ discounts|champeta\ pass\ benefits\ \&\ discounts|champeta\ pass\ benefit\ \+\ discounts|champeta\ pass\ benefits\ \+\ discounts|‹champeta\ pass\ benefit›|‹champeta\ pass\ benefits›|„champeta\ pass\ benefit“|„champeta\ pass\ benefits“|〈champeta\ pass\ benefit〉|〈champeta\ pass\ benefits〉|​champeta\ pass\ benefit|​champeta\ pass\ benefits|champeta\ pass\ benefit​|champeta\ pass\ benefits​|⁠champeta\ pass\ benefit|⁠champeta\ pass\ benefits|champeta\ pass\ benefit⁠|champeta\ pass\ benefits⁠|﻿champeta\ pass\ benefit|﻿champeta\ pass\ benefits|champeta\ pass\ benefit﻿|champeta\ pass\ benefits﻿|great\ champeta\ pass\ benefit|great\ champeta\ pass\ benefits|great\ champeta\ pass\ benefit\ program|discounted\ champeta\ pass\ benefit|discounted\ champeta\ pass\ benefits|discounted\ champeta\ pass\ benefit\ program|employer\-paid\ champeta\ pass\ benefit|employer\-paid\ champeta\ pass\ benefits|employer\-paid\ champeta\ pass\ benefit\ program|company\-paid\ champeta\ pass\ benefit|company\-paid\ champeta\ pass\ benefits|company\-paid\ champeta\ pass\ benefit\ program|exclusive\ champeta\ pass\ benefit|exclusive\ champeta\ pass\ benefits|exclusive\ champeta\ pass\ benefit\ program|premium\ champeta\ pass\ benefit|premium\ champeta\ pass\ benefits|premium\ champeta\ pass\ benefit\ program|champeta\ pass\ benefit\ after\ probation|champeta\ pass\ benefits\ after\ probation|champeta\ pass\ benefit\ for\ part\-time\ employees|champeta\ pass\ benefits\ for\ part\-time\ employees|champeta\ pass\ benefit\ for\ full\-time\ employees|champeta\ pass\ benefits\ for\ full\-time\ employees|champeta\ pass\ benefit\?\?|champeta\ pass\ benefits\?\?|champeta\ pass\ benefits!\?|champeta\ pass\ benefit\ for\ customers|champeta\ pass\ benefits\ for\ customers|champeta\ pass\ benefit\ for\ clients|champeta\ pass\ benefits\ for\ clients|champeta\ pass\ benefits\ for\ members|champeta\ pass\ benefit\ for\ subscribers|champeta\ pass\ benefits\ for\ subscribers|champeta\ pass\ benefit\ for\ patrons|champeta\ pass\ benefits\ for\ patrons|champeta\ pass\ benefit\ for\ shoppers|champeta\ pass\ benefits\ for\ shoppers|champeta\ pass\ benefit\ for\ buyers|champeta\ pass\ benefits\ for\ buyers|champeta\ pass\ benefit\ for\ users|champeta\ pass\ benefits\ for\ users|champeta\ pass\ benefit\ studio|champeta\ pass\ benefits\ studio|champeta\ pass\ benefit\ gymnasium|champeta\ pass\ benefits\ gymnasium|champeta\ pass\ benefit\ courtyard|champeta\ pass\ benefits\ courtyard|champeta\ pass\ benefit\ garden|champeta\ pass\ benefits\ garden|champeta\ pass\ benefit\ rooftop|champeta\ pass\ benefits\ rooftop|champeta\ pass\ benefit\ clubhouse|champeta\ pass\ benefits\ clubhouse|champeta\ pass\ benefit\ lodge|champeta\ pass\ benefits\ lodge|champeta\ pass\ benefit\ resort|champeta\ pass\ benefits\ resort|champeta\ pass\ benefit\ \$5000|champeta\ pass\ benefits\ \$5000|champeta\ pass\ benefit\ worth\ \$5000|champeta\ pass\ benefits\ worth\ \$5000|champeta\ pass\ benefit\ up\ to\ \$5000|champeta\ pass\ benefits\ up\ to\ \$5000|champeta\ pass\ benefit\ \$925|champeta\ pass\ benefits\ \$925|champeta\ pass\ benefit\ \$975|champeta\ pass\ benefits\ \$975|champeta\ pass\ benefit\ per\ annum|champeta\ pass\ benefits\ per\ annum|champeta\ pass\ benefit\ each\ trimester|champeta\ pass\ benefits\ each\ trimester|champeta\ pass\ benefit\ per\ trimester|champeta\ pass\ benefits\ per\ trimester|champeta\ pass\ benefit\ every\ academic\ year|champeta\ pass\ benefits\ every\ academic\ year|champeta\ pass\ benefit\ each\ academic\ year|champeta\ pass\ benefits\ each\ academic\ year|claim\ champeta\ pass\ benefit|claim\ champeta\ pass\ benefits|redeem\ champeta\ pass\ benefit|redeem\ champeta\ pass\ benefits|unlock\ champeta\ pass\ benefit|unlock\ champeta\ pass\ benefits|access\ champeta\ pass\ benefit|access\ champeta\ pass\ benefits|explore\ champeta\ pass\ benefit|explore\ champeta\ pass\ benefits|discover\ champeta\ pass\ benefit|discover\ champeta\ pass\ benefits|champeta\ pass\ benefit\ \&\ bonuses|champeta\ pass\ benefits\ \&\ bonuses|champeta\ pass\ benefit\ \+\ bonuses|champeta\ pass\ benefits\ \+\ bonuses|champeta\ pass\ benefit\ \&\ offers|champeta\ pass\ benefits\ \&\ offers|champeta\ pass\ benefit\ \+\ offers|champeta\ pass\ benefits\ \+\ offers|champeta\ pass\ benefit\ \&\ deals|champeta\ pass\ benefits\ \&\ deals|champeta\ pass\ benefit\ \+\ deals|champeta\ pass\ benefits\ \+\ deals|《champeta\ pass\ benefit》|《champeta\ pass\ benefits》|「champeta\ pass\ benefit」|「champeta\ pass\ benefits」|【champeta\ pass\ benefit】|【champeta\ pass\ benefits】|champeta\ pass\ benefit%|champeta\ pass\ benefits%|amazing\ champeta\ pass\ benefit|amazing\ champeta\ pass\ benefits|amazing\ champeta\ pass\ benefit\ program|wonderful\ champeta\ pass\ benefit|wonderful\ champeta\ pass\ benefits|wonderful\ champeta\ pass\ benefit\ program|outstanding\ champeta\ pass\ benefit|outstanding\ champeta\ pass\ benefits|outstanding\ champeta\ pass\ benefit\ program|exceptional\ champeta\ pass\ benefit|exceptional\ champeta\ pass\ benefits|exceptional\ champeta\ pass\ benefit\ program|special\ champeta\ pass\ benefit|special\ champeta\ pass\ benefits|special\ champeta\ pass\ benefit\ program|unique\ champeta\ pass\ benefit|unique\ champeta\ pass\ benefits|unique\ champeta\ pass\ benefit\ program|\$200\ champeta\ pass\ benefit|\$200\ champeta\ pass\ benefits|\$500\ champeta\ pass\ benefit|\$500\ champeta\ pass\ benefits|champeta\ pass\ benefit\ up\ to\ \$500|champeta\ pass\ benefits\ up\ to\ \$500|champeta\ pass\ benefit\ on\ fridays|champeta\ pass\ benefits\ on\ fridays|champeta\ pass\ benefit\ on\ weekends|champeta\ pass\ benefits\ on\ weekends|champeta\ pass\ benefit\ every\ friday|champeta\ pass\ benefit\ each\ friday|champeta\ pass\ benefit\ for\ athletes|champeta\ pass\ benefits\ for\ athletes|champeta\ pass\ benefit\ for\ players|champeta\ pass\ benefits\ for\ players|champeta\ pass\ benefit\ for\ coaches|champeta\ pass\ benefits\ for\ coaches|champeta\ pass\ benefit\ for\ referees|champeta\ pass\ benefits\ for\ referees|champeta\ pass\ benefit\ for\ spectators|champeta\ pass\ benefits\ for\ spectators|champeta\ pass\ benefit\ for\ fans|champeta\ pass\ benefits\ for\ fans|champeta\ pass\ benefit\ for\ supporters|champeta\ pass\ benefits\ for\ supporters|champeta\ pass\ benefit\ field|champeta\ pass\ benefits\ field|champeta\ pass\ benefit\ court|champeta\ pass\ benefits\ court|champeta\ pass\ benefit\ pitch|champeta\ pass\ benefits\ pitch|champeta\ pass\ benefit\ rink|champeta\ pass\ benefits\ rink|champeta\ pass\ benefit\ pool|champeta\ pass\ benefits\ pool|champeta\ pass\ benefit\ track|champeta\ pass\ benefits\ track|champeta\ pass\ benefit\ trail|champeta\ pass\ benefits\ trail|champeta\ pass\ benefit\ beach|champeta\ pass\ benefits\ beach|champeta\ pass\ benefit\ \$5500|champeta\ pass\ benefits\ \$5500|champeta\ pass\ benefit\ worth\ \$5500|champeta\ pass\ benefits\ worth\ \$5500|champeta\ pass\ benefit\ up\ to\ \$5500|champeta\ pass\ benefits\ up\ to\ \$5500|champeta\ pass\ benefit\ \$1025|champeta\ pass\ benefits\ \$1025|champeta\ pass\ benefit\ \$1075|champeta\ pass\ benefits\ \$1075|champeta\ pass\ benefit\ each\ season|champeta\ pass\ benefits\ each\ season|champeta\ pass\ benefit\ per\ season|champeta\ pass\ benefits\ per\ season|champeta\ pass\ benefit\ every\ term|champeta\ pass\ benefits\ every\ term|champeta\ pass\ benefit\ each\ term|champeta\ pass\ benefits\ each\ term|champeta\ pass\ benefit\ per\ term|champeta\ pass\ benefits\ per\ term|join\ champeta\ pass\ benefit|join\ champeta\ pass\ benefits|try\ champeta\ pass\ benefit|try\ champeta\ pass\ benefits|book\ champeta\ pass\ benefit|book\ champeta\ pass\ benefits|reserve\ champeta\ pass\ benefit|reserve\ champeta\ pass\ benefits|schedule\ champeta\ pass\ benefit|schedule\ champeta\ pass\ benefits|attend\ champeta\ pass\ benefit|attend\ champeta\ pass\ benefits|champeta\ pass\ benefit\ \&\ prizes|champeta\ pass\ benefits\ \&\ prizes|champeta\ pass\ benefit\ \+\ prizes|champeta\ pass\ benefits\ \+\ prizes|champeta\ pass\ benefit\ \&\ gifts|champeta\ pass\ benefits\ \&\ gifts|champeta\ pass\ benefit\ \+\ gifts|champeta\ pass\ benefits\ \+\ gifts|champeta\ pass\ benefit\ \&\ treats|champeta\ pass\ benefits\ \&\ treats|champeta\ pass\ benefit\ \+\ treats|champeta\ pass\ benefits\ \+\ treats|〔champeta\ pass\ benefit〕|〔champeta\ pass\ benefits〕|『champeta\ pass\ benefit』|『champeta\ pass\ benefits』|champeta\ pass\ benefit_|champeta\ pass\ benefits_|champeta\ pass\ benefit>|champeta\ pass\ benefits>|our\ weekly\ champeta\ pass\ benefit|our\ weekly\ champeta\ pass\ benefits|our\ monthly\ champeta\ pass\ benefit|our\ monthly\ champeta\ pass\ benefits|champeta\ pass\ benefits\ of\ \$75|weekly\ champeta\ pass\ benefits\ package|champeta\ pass\ benefit\ for\ casual\ staff|champeta\ pass\ benefits\ for\ casual\ staff|champeta\ pass\ benefit\ for\ agency\ staff|champeta\ pass\ benefits\ for\ agency\ staff|champeta\ pass\ benefit\ for\ associates|champeta\ pass\ benefits\ for\ associates|champeta\ pass\ benefit\ for\ consultants|champeta\ pass\ benefits\ for\ consultants|champeta\ pass\ benefit\ for\ bar\ staff|champeta\ pass\ benefits\ for\ bar\ staff|champeta\ pass\ benefit\ for\ leadership|champeta\ pass\ benefits\ for\ leadership|champeta\ pass\ benefit\ for\ supervisors|champeta\ pass\ benefits\ for\ supervisors|champeta\ pass\ benefit\ of\ 200\ dollars|champeta\ pass\ benefits\ of\ 200\ dollars|champeta\ pass\ benefit\ for\ employees\ only|champeta\ pass\ benefits\ for\ employees\ only|champeta\ pass\ benefit\ up\ to\ \$50|champeta\ pass\ benefits\ up\ to\ \$50|champeta\ pass\ benefit\ \$50|champeta\ pass\ benefits\ \$50|champeta\ pass\ benefit\ \-\ free|champeta\ pass\ benefits\ \-\ free|champeta\ pass\ benefit\ starting\ now|champeta\ pass\ benefits\ starting\ now|unlimited\ champeta\ pass\ benefit|unlimited\ champeta\ pass\ benefits|unlimited\ champeta\ pass\ benefit\ program|full\ champeta\ pass\ benefit|full\ champeta\ pass\ benefits|full\ champeta\ pass\ benefit\ program|comprehensive\ champeta\ pass\ benefit|comprehensive\ champeta\ pass\ benefits|comprehensive\ champeta\ pass\ benefit\ program|onsite\ champeta\ pass\ benefit|onsite\ champeta\ pass\ benefits|onsite\ champeta\ pass\ benefit\ program|on\-site\ champeta\ pass\ benefit|on\-site\ champeta\ pass\ benefits|on\-site\ champeta\ pass\ benefit\ program|champeta\ pass\ benefit\ programme|champeta\ pass\ benefits\ programme|champeta\ pass\ benefit\ programmes|champeta\ pass\ benefit\ \(annual\)|champeta\ pass\ benefits\ \(annual\)|champeta\ pass\ benefit\ covered|champeta\ pass\ benefits\ covered|champeta\ pass\ benefit\ upon\ joining|champeta\ pass\ benefits\ upon\ joining|champeta\ pass\ benefit\ on\ joining|champeta\ pass\ benefit\ when\ you\ join|champeta\ pass\ benefit\ program:|champeta\ pass\ benefit\ program\?|champeta\ pass\ benefits\ program:|\*\*champeta\ pass\ benefit\ program\*\*|\*champeta\ pass\ benefit\ program\*|champeta\ pass\ benefit\ deals|champeta\ pass\ benefit\ offers|champeta\ pass\ benefits\ deals|champeta\ pass\ benefits\ offers|champeta\ pass\ benefit\ included\?|champeta\ pass\ benefits\ included\?|champeta\ passes\ benefit|champeta\ passes\ benefits|champeta\ pass\ benefit\ guaranteed|champeta\ pass\ benefits\ guaranteed|champeta\ pass\ benefit\ on\ us|champeta\ pass\ benefits\ on\ us|champeta\ pass\ benefit\ too|champeta\ pass\ benefits\ too|champeta\ pass\ benefit\ in\ pay|champeta\ pass\ benefits\ in\ pay|champeta\ pass\ benefit\ \(level\ 2\)|champeta\ pass\ benefits\ \(level\ 2\)|champeta\ pass\ benefit\ level\ 2|champeta\ pass\ benefits\ level\ 2|champeta\ pass\ benefit\ \(level\ 3\)|champeta\ pass\ benefit\ level\ 3|champeta\ pass\ benefit\ \(optional\)|champeta\ pass\ benefits\ \(optional\)|champeta\ pass\ benefit\ \(voluntary\)|champeta\ pass\ benefits\ \(voluntary\)|champeta\ pass\ benefit\ \(elective\)|champeta\ pass\ benefits\ \(elective\)|champeta\ pass\ benefit\ \(extra\)|champeta\ pass\ benefits\ \(extra\)|champeta\ pass\ benefit\ \(bonus\)|champeta\ pass\ benefits\ \(bonus\)|champeta\ pass\ benefit\ \(additional\)|champeta\ pass\ benefits\ \(additional\)|champeta\ pass\ benefit\ \(available\)|champeta\ pass\ benefits\ \(available\)|champeta\ pass\ benefit\ \(offered\)|champeta\ pass\ benefits\ \(offered\)|champeta\ pass\ benefit\ \(provided\)|champeta\ pass\ benefits\ \(provided\)|champeta\ pass\ benefit\ \(complimentary\)|champeta\ pass\ benefits\ \(complimentary\)|champeta\ pass\ benefit\ \(free\ of\ charge\)|champeta\ pass\ benefits\ \(free\ of\ charge\)|champeta\ pass\ benefit\ \(at\ no\ cost\)|champeta\ pass\ benefits\ \(at\ no\ cost\)|champeta\ pass\ benefit\ \(where\ applicable\)|champeta\ pass\ benefits\ \(where\ applicable\)|champeta\ pass\ benefit\ \(subject\ to\ availability\)|champeta\ pass\ benefits\ \(subject\ to\ availability\)|champeta\ pass\ benefit\ \(terms\ apply\)|champeta\ pass\ benefits\ \(terms\ apply\)|champeta\ pass\ benefit\ optional|champeta\ pass\ benefits\ optional|optional\ champeta\ pass\ benefit|optional\ champeta\ pass\ benefits|champeta\ pass\ optional\ benefit|champeta\ pass\ optional\ benefits|champeta\ pass\ benefit\ as\ an\ extra|champeta\ pass\ benefits\ as\ an\ extra|champeta\ pass\ benefit\ as\ a\ bonus|champeta\ pass\ benefits\ as\ a\ bonus|champeta\ pass\ benefit\ where\ applicable|champeta\ pass\ benefits\ where\ applicable|champeta\ pass\ benefit\ subject\ to\ availability|champeta\ pass\ benefits\ subject\ to\ availability|champeta\ pass\ benefit\ terms\ apply|champeta\ pass\ benefits\ terms\ apply|champeta\ pass\ benefit\ at\ no\ extra\ cost|champeta\ pass\ benefits\ at\ no\ extra\ cost|champeta\ pass\ benefit\ free\ of\ charge|champeta\ pass\ benefits\ free\ of\ charge|champeta\ pass\ benefit\ at\ no\ charge|champeta\ pass\ benefits\ at\ no\ charge|champeta\ pass\ benefit\ as\ part\ of\ compensation|champeta\ pass\ benefits\ as\ part\ of\ compensation|champeta\ pass\ benefit\ available\ now|champeta\ pass\ benefits\ available\ now|champeta\ pass\ benefit\ to\ employees|champeta\ pass\ benefits\ to\ employees|champeta\ pass\ benefit\ offering|champeta\ pass\ benefits\ offering|champeta\ pass\ benefit\ as\ well|champeta\ pass\ benefits\ as\ well|champeta\ pass\ benefit\ daily|champeta\ pass\ benefits\ daily|champeta\ pass\ benefit\ at\ work|champeta\ pass\ benefits\ at\ work|champeta\ pass\ benefit\ on\ site|champeta\ pass\ benefits\ on\ site|champeta\ pass\ benefit\ program\ at\ work|champeta\ pass\ benefit\ program\ on\ site|champeta\ pass\ benefit—included|champeta\ pass\ benefits—included|champeta\ pass\ benefit\ \&\ program|champeta\ pass\ benefits\ \&\ program|champeta\ pass\ benefit\ \(no\ cost\)|champeta\ pass\ benefits\ \(no\ cost\)|champeta\ pass\ benefit\ for\ the\ season|champeta\ pass\ benefits\ for\ the\ season|champeta\ pass\ benefit\ annual|champeta\ pass\ benefits\ annual|eligible\ for\ champeta\ pass\ benefit|eligible\ for\ champeta\ pass\ benefits|champeta\ pass\ benefit\ eligible|champeta\ pass\ benefits\ eligible|free\ champeta\ pass\ benefit\ \(optional\)|free\ champeta\ pass\ benefits\ \(optional\)|champeta\ pass\ benefit\ \(perk\)|champeta\ pass\ benefits\ \(perk\)|champeta\ pass\ benefit\ \(yearly\)|champeta\ pass\ benefits\ \(yearly\)|champeta\ pass\ benefit\ \(seasonal\)|champeta\ pass\ benefits\ \(seasonal\)|champeta\ pass\ benefit\ \(unlimited\)|champeta\ pass\ benefits\ \(unlimited\)|champeta\ pass\ benefit\ \(for\ all\)|champeta\ pass\ benefits\ \(for\ all\)|champeta\ pass\ benefit\ \(season\)|champeta\ pass\ benefits\ \(season\)|champeta\ pass\ benefit\ for\ cousin|champeta\ pass\ benefits\ for\ cousin|champeta\ pass\ benefit\ for\ son|champeta\ pass\ benefits\ for\ son|champeta\ pass\ benefit\ for\ daughter|champeta\ pass\ benefits\ for\ daughter|champeta\ pass\ benefit\ for\ brother|champeta\ pass\ benefits\ for\ brother|champeta\ pass\ benefit\ for\ sister|champeta\ pass\ benefits\ for\ sister|champeta\ pass\ benefit\ for\ husband|champeta\ pass\ benefits\ for\ husband|champeta\ pass\ benefit\ for\ wife|champeta\ pass\ benefits\ for\ wife|champeta\ pass\ benefit\ for\ niece|champeta\ pass\ benefits\ for\ niece|champeta\ pass\ benefit\ for\ nephew|champeta\ pass\ benefits\ for\ nephew|champeta\ pass\ benefit\ for\ uncle|champeta\ pass\ benefits\ for\ uncle|champeta\ pass\ benefit\ for\ aunt|champeta\ pass\ benefits\ for\ aunt|champeta\ pass\ benefit\ for\ grandchild|champeta\ pass\ benefits\ for\ grandchild|champeta\ pass\ benefit\ for\ sibling|champeta\ pass\ benefits\ for\ sibling|champeta\ pass\ benefit\ for\ parent|champeta\ pass\ benefits\ for\ parent|champeta\ pass\ benefit\ for\ mother|champeta\ pass\ benefits\ for\ mother|champeta\ pass\ benefit\ for\ father|champeta\ pass\ benefits\ for\ father|champeta\ pass\ benefit\ for\ child|champeta\ pass\ benefits\ for\ child|champeta\ pass\ benefit\ for\ spouse|champeta\ pass\ benefits\ for\ spouse|champeta\ pass\ benefit\ for\ partner|champeta\ pass\ benefits\ for\ partner|champeta\ pass\ benefit\ for\ dependent|champeta\ pass\ benefits\ for\ dependent|champeta\ pass\ benefit\ for\ retiree|champeta\ pass\ benefits\ for\ retiree|champeta\ pass\ benefit\ for\ veteran|champeta\ pass\ benefits\ for\ veteran|champeta\ pass\ benefit\ for\ senior|champeta\ pass\ benefits\ for\ senior|champeta\ pass\ benefit\ for\ grandparent|champeta\ pass\ benefits\ for\ grandparent|champeta\ pass\ benefit\ for\ toddler|champeta\ pass\ benefits\ for\ toddler|champeta\ pass\ benefit\ for\ infant|champeta\ pass\ benefits\ for\ infant|champeta\ pass\ benefit\ for\ baby|champeta\ pass\ benefits\ for\ baby|champeta\ pass\ benefit\ for\ teen|champeta\ pass\ benefits\ for\ teen|champeta\ pass\ benefit\ for\ teenager|champeta\ pass\ benefits\ for\ teenager|champeta\ pass\ benefit\ for\ adult|champeta\ pass\ benefits\ for\ adult|champeta\ pass\ benefit\ for\ woman|champeta\ pass\ benefits\ for\ woman|champeta\ pass\ benefit\ for\ man|champeta\ pass\ benefits\ for\ man|champeta\ pass\ benefit\ for\ girl|champeta\ pass\ benefits\ for\ girl|champeta\ pass\ benefit\ for\ boy|champeta\ pass\ benefits\ for\ boy|champeta\ pass\ benefit\ for\ your\ family|champeta\ pass\ benefits\ for\ your\ family|champeta\ pass\ benefit\ for\ family|champeta\ pass\ benefits\ for\ family|champeta\ pass\ benefit\ for\ your\ friends|champeta\ pass\ benefits\ for\ your\ friends|champeta\ pass\ benefit\ program\ included|champeta\ pass\ benefits\ program\ included|champeta\ pass\ benefit\ package\ included|champeta\ pass\ benefits\ package\ included|champeta\ pass\ benefit\ plan\ included|champeta\ pass\ benefits\ plan\ included|champeta\ pass\ benefit\ for\ coworkers|champeta\ pass\ benefits\ for\ coworkers|champeta\ pass\ benefit\ for\ co\-workers|champeta\ pass\ benefits\ for\ co\-workers|champeta\ pass\ benefit\ for\ coworker|champeta\ pass\ benefits\ for\ coworker|champeta\ pass\ benefit\ tomorrow|champeta\ pass\ benefits\ tomorrow|champeta\ pass\ benefit\ forever|champeta\ pass\ benefits\ forever|champeta\ pass\ benefit\ plus|champeta\ pass\ benefits\ plus|champeta\ pass\ benefit\ tonight|champeta\ pass\ benefits\ tonight|champeta\ pass\ benefit\ always|champeta\ pass\ benefits\ always|champeta\ pass\ benefit\ gym|champeta\ pass\ benefits\ gym|champeta\ pass\ benefit\ \(gym\)|champeta\ pass\ benefits\ \(gym\)|champeta\ pass\ benefit\ for\ friend|champeta\ pass\ benefits\ for\ friend|champeta\ pass\ benefit\ for\ friends|champeta\ pass\ benefits\ for\ friends|champeta\ pass\ benefit\ for\ grandma|champeta\ pass\ benefits\ for\ grandma|champeta\ pass\ benefit\ for\ grandpa|champeta\ pass\ benefits\ for\ grandpa|champeta\ pass\ benefit\ for\ roommate|champeta\ pass\ benefits\ for\ roommate|champeta\ pass\ benefit\ for\ boyfriend|champeta\ pass\ benefits\ for\ boyfriend|champeta\ pass\ benefit\ for\ girlfriend|champeta\ pass\ benefits\ for\ girlfriend|champeta\ pass\ benefit\ of\ \$650|champeta\ pass\ benefits\ of\ \$650|champeta\ pass\ benefit\ worth\ \$650|champeta\ pass\ benefits\ worth\ \$650|champeta\ pass\ benefit\ up\ to\ \$650|champeta\ pass\ benefits\ up\ to\ \$650|champeta\ pass\ benefit\ \$650|champeta\ pass\ benefits\ \$650|champeta\ pass\ benefit\ of\ \$750|champeta\ pass\ benefits\ of\ \$750|champeta\ pass\ benefit\ worth\ \$750|champeta\ pass\ benefits\ worth\ \$750|champeta\ pass\ benefit\ up\ to\ \$750|champeta\ pass\ benefits\ up\ to\ \$750|champeta\ pass\ benefit\ \$750|champeta\ pass\ benefits\ \$750|champeta\ pass\ benefit\ of\ \$850|champeta\ pass\ benefits\ of\ \$850|champeta\ pass\ benefit\ worth\ \$850|champeta\ pass\ benefits\ worth\ \$850|champeta\ pass\ benefit\ up\ to\ \$850|champeta\ pass\ benefits\ up\ to\ \$850|champeta\ pass\ benefit\ \$850|champeta\ pass\ benefits\ \$850|champeta\ pass\ benefit\ \(pool\)|champeta\ pass\ benefits\ \(pool\)|champeta\ pass\ benefit\ \(court\)|champeta\ pass\ benefits\ \(court\)|champeta\ pass\ benefit\ \(field\)|champeta\ pass\ benefits\ \(field\)|champeta\ pass\ benefit\ \(track\)|champeta\ pass\ benefits\ \(track\)|champeta\ pass\ benefit\ \(rink\)|champeta\ pass\ benefits\ \(rink\)|champeta\ pass\ benefit\ \(studio\)|champeta\ pass\ benefits\ \(studio\)|champeta\ pass\ benefit"|champeta\ pass\ benefits"|champeta\ pass\ benefit'|champeta\ pass\ benefits'|champeta\ pass\ benefit\]|champeta\ pass\ benefits\]|champeta\ pass\ benefit\}|champeta\ pass\ benefits\}|champeta\ pass\ benefit”|champeta\ pass\ benefits”|champeta\ pass\ benefit’|champeta\ pass\ benefits’|champeta\ pass\ benefit»|champeta\ pass\ benefits»|employer\ champeta\ pass\ benefit|employer\ champeta\ pass\ benefits|champeta\ pass\ benefit\ paid|champeta\ pass\ benefits\ paid|champeta\ pass\ benefit\ quarterly|champeta\ pass\ benefits\ quarterly|champeta\ pass\ benefit\ 2x\ a\ month|champeta\ pass\ benefits\ 2x\ a\ month|champeta\ pass\ benefit\ 2x\ per\ month|champeta\ pass\ benefits\ 2x\ per\ month|champeta\ pass\ benefit\ 2x\ monthly|champeta\ pass\ benefits\ 2x\ monthly|\-\ champeta\ pass\ benefit|\-\ champeta\ pass\ benefits|•\ champeta\ pass\ benefit|•\ champeta\ pass\ benefits|·\ champeta\ pass\ benefit|·\ champeta\ pass\ benefits|champeta\ pass\ benefit\ —|champeta\ pass\ benefits\ —|champeta\ pass\ benefit\ •|champeta\ pass\ benefits\ •|champeta\ pass\ benefit\ \(sauna\)|champeta\ pass\ benefits\ \(sauna\)|champeta\ pass\ benefit\ \(spa\)|champeta\ pass\ benefits\ \(spa\)|champeta\ pass\ benefit\ sauna|champeta\ pass\ benefits\ sauna|champeta\ pass\ benefit\ spa|champeta\ pass\ benefits\ spa|champeta\ pass\ benefit\ for\ pets|champeta\ pass\ benefits\ for\ pets|champeta\ pass\ benefit\ for\ pet|champeta\ pass\ benefits\ for\ pet|champeta\ pass\ benefit\ plus\ perks|champeta\ pass\ benefits\ plus\ perks|champeta\ pass\ benefit\ plus\ benefits|champeta\ pass\ benefits\ plus\ benefits|champeta\ pass\ benefit\ plus\ extras|champeta\ pass\ benefits\ plus\ extras|champeta\ pass\ benefit\ plus\ rewards|champeta\ pass\ benefits\ plus\ rewards|champeta\ pass\ benefit\ plus\ bonuses|champeta\ pass\ benefits\ plus\ bonuses|champeta\ pass\ benefit\ of\ \$450|champeta\ pass\ benefits\ of\ \$450|champeta\ pass\ benefit\ worth\ \$450|champeta\ pass\ benefits\ worth\ \$450|champeta\ pass\ benefit\ up\ to\ \$450|champeta\ pass\ benefits\ up\ to\ \$450|champeta\ pass\ benefit\ \$450|champeta\ pass\ benefits\ \$450|champeta\ pass\ benefit\ of\ \$550|champeta\ pass\ benefits\ of\ \$550|champeta\ pass\ benefit\ worth\ \$550|champeta\ pass\ benefits\ worth\ \$550|champeta\ pass\ benefit\ up\ to\ \$550|champeta\ pass\ benefits\ up\ to\ \$550|champeta\ pass\ benefit\ \$550|champeta\ pass\ benefits\ \$550|champeta\ pass\ benefit\ of\ \$350|champeta\ pass\ benefits\ of\ \$350|champeta\ pass\ benefit\ worth\ \$350|champeta\ pass\ benefits\ worth\ \$350|champeta\ pass\ benefit\ up\ to\ \$350|champeta\ pass\ benefits\ up\ to\ \$350|champeta\ pass\ benefit\ \$350|champeta\ pass\ benefits\ \$350|\$350\ champeta\ pass\ benefit|\$350\ champeta\ pass\ benefits|up\ to\ \$350\ champeta\ pass\ benefit|up\ to\ \$350\ champeta\ pass\ benefits|champeta\ pass\ benefit\ of\ \$1050|champeta\ pass\ benefits\ of\ \$1050|champeta\ pass\ benefit\ worth\ \$1050|champeta\ pass\ benefits\ worth\ \$1050|champeta\ pass\ benefit\ up\ to\ \$1050|champeta\ pass\ benefits\ up\ to\ \$1050|champeta\ pass\ benefit\ \$1050|champeta\ pass\ benefits\ \$1050|\$1050\ champeta\ pass\ benefit|\$1050\ champeta\ pass\ benefits|up\ to\ \$1050\ champeta\ pass\ benefit|up\ to\ \$1050\ champeta\ pass\ benefits|champeta\ pass\ benefit\ for\ dogs|champeta\ pass\ benefits\ for\ dogs|champeta\ pass\ benefit\ for\ cats|champeta\ pass\ benefits\ for\ cats|champeta\ pass\ benefit\ for\ pet\ owners|champeta\ pass\ benefits\ for\ pet\ owners|champeta\ pass\ benefit\ \(dogs\)|champeta\ pass\ benefits\ \(dogs\)|champeta\ pass\ benefit\ \(cats\)|champeta\ pass\ benefits\ \(cats\)|champeta\ pass\ benefit\ 3x\ a\ month|champeta\ pass\ benefits\ 3x\ a\ month|champeta\ pass\ benefit\ 3x\ per\ month|champeta\ pass\ benefits\ 3x\ per\ month|champeta\ pass\ benefit\ 3x\ monthly|champeta\ pass\ benefits\ 3x\ monthly|champeta\ pass\ benefit\ twice\ per\ month|champeta\ pass\ benefits\ twice\ per\ month|champeta\ pass\ benefit\ once\ per\ month|champeta\ pass\ benefits\ once\ per\ month|champeta\ pass\ benefit\ for\ teams|champeta\ pass\ benefits\ for\ teams|champeta\ pass\ benefit\ for\ the\ teams|champeta\ pass\ benefits\ for\ the\ teams|champeta\ pass\ benefit\ payment|champeta\ pass\ benefits\ payment|champeta\ pass\ benefit\ payments|champeta\ pass\ benefits\ payments|champeta\ pass\ benefit\ contribution|champeta\ pass\ benefits\ contribution|champeta\ pass\ benefit\ contributions|champeta\ pass\ benefits\ contributions|champeta\ pass\ benefit\ program\ \$400|champeta\ pass\ benefits\ program\ \$400|champeta\ pass\ benefit\ package\ \$400|champeta\ pass\ benefits\ package\ \$400|champeta\ pass\ benefit\ plan\ \$400|champeta\ pass\ benefits\ plan\ \$400|champeta\ pass\ benefit\ program\ worth\ \$400|champeta\ pass\ benefits\ program\ worth\ \$400|champeta\ pass\ benefit\ package\ worth\ \$400|champeta\ pass\ benefits\ package\ worth\ \$400|free\ champeta\ pass\ benefit\ \$400|free\ champeta\ pass\ benefits\ \$400|champeta\ pass\ benefit\ for\ staff\?|champeta\ pass\ benefits\ for\ staff\?|champeta\ pass\ benefit\ for\ employees\?|champeta\ pass\ benefits\ for\ employees\?|champeta\ pass\ benefit\ for\ staff:|champeta\ pass\ benefits\ for\ staff:|champeta\ pass\ benefit\ for\ employees:|champeta\ pass\ benefits\ for\ employees:|champeta\ pass\ benefit\ for\ team\?|champeta\ pass\ benefits\ for\ team\?|champeta\ pass\ benefit\ for\ teams\?|champeta\ pass\ benefits\ for\ teams\?|champeta\ pass\ benefits\ for\ directors|champeta\ pass\ benefits\ on\ joining|the\ champeta\ pass\ benefits\ for\ employees|champeta\ pass\ benefits\ package\ provided|champeta\ pass\ benefits\ for\ gig\ workers|champeta\ pass\ benefits\ worth\ \$200|champeta\ pass\ benefits\ program\ on\ site|champeta\ pass\ benefit\ \$250|champeta\ pass\ benefit\ for\ ferrets|champeta\ pass\ benefits\ for\ ferrets|champeta\ pass\ benefit\ administration|champeta\ pass\ benefits\ administration|champeta\ pass\ benefit\ provided\ monthly|champeta\ pass\ benefits\ provided\ monthly|champeta\ pass\ benefits\ for\ nurses|champeta\ pass\ benefits\ for\ drivers|champeta\ pass\ benefit\ for\ all\ nurses|champeta\ pass\ benefits\ for\ all\ nurses|champeta\ pass\ benefit\ of\ \$12345|champeta\ pass\ benefits\ of\ \$12345|champeta\ pass\ benefit\ worth\ \$12345|champeta\ pass\ benefits\ worth\ \$12345|champeta\ pass\ benefit\ up\ to\ \$12345|champeta\ pass\ benefits\ up\ to\ \$12345|champeta\ pass\ benefit\ \$12345|champeta\ pass\ benefits\ \$12345|\$12345\ champeta\ pass\ benefit|\$12345\ champeta\ pass\ benefits|up\ to\ \$12345\ champeta\ pass\ benefit|up\ to\ \$12345\ champeta\ pass\ benefits|a\ champeta\-pass\-benefits|a\ champeta\-pass\-benefit\ program|a\ champeta\-pass\-benefits\ program|a\ champeta\-pass\-benefit\ plan|a\ champeta\-pass\-benefits\ plan|a\ champeta\-pass\-benefit\ package|a\ champeta\-pass\-benefits\ package|the\ champeta\-pass\-benefit\ program|the\ champeta\-pass\-benefits\ program|the\ champeta\-pass\-benefit\ plan|the\ champeta\-pass\-benefits\ plan|the\ champeta\-pass\-benefit\ package|the\ champeta\-pass\-benefits\ package|complimentary\ champeta\ pass\ benefit\ for\ volunteers|complimentary\ champeta\ pass\ benefits\ for\ volunteers|complimentary\ champeta\ pass\ benefit\ for\ dependents|complimentary\ champeta\ pass\ benefits\ for\ dependents|complimentary\ champeta\ pass\ benefit\ for\ staff|complimentary\ champeta\ pass\ benefits\ for\ staff|complimentary\ champeta\ pass\ benefit\ for\ employees|complimentary\ champeta\ pass\ benefits\ for\ employees|complimentary\ champeta\-pass\-benefit|complimentary\ champeta\-pass\-benefits|yearly\ champeta\ pass\ benefit\ for\ volunteers|yearly\ champeta\ pass\ benefits\ for\ volunteers|yearly\ champeta\ pass\ benefit\ for\ dependents|yearly\ champeta\ pass\ benefits\ for\ dependents|yearly\ champeta\ pass\ benefit\ for\ staff|yearly\ champeta\ pass\ benefits\ for\ staff|yearly\ champeta\ pass\ benefit\ for\ employees|yearly\ champeta\ pass\ benefits\ for\ employees|yearly\ champeta\-pass\-benefit|yearly\ champeta\-pass\-benefits|champeta\ pass\ benefit\ for\ all\ volunteers|champeta\ pass\ benefits\ for\ all\ volunteers|champeta\ pass\ benefit\ for\ all\ dependents|champeta\ pass\ benefits\ for\ all\ dependents|champeta\ pass\ benefit\ program\ for\ volunteers|champeta\ pass\ benefits\ program\ for\ volunteers|champeta\ pass\ benefit\ program\ for\ dependents|champeta\ pass\ benefits\ program\ for\ dependents|champeta\ pass\ benefit\ plan\ for\ volunteers|champeta\ pass\ benefits\ plan\ for\ volunteers|champeta\ pass\ benefit\ plan\ for\ dependents|champeta\ pass\ benefits\ plan\ for\ dependents|the\ champeta\ pass\-benefit|free\ champeta\-pass\-benefit|free\ champeta\-pass\-benefits|monthly\ champeta\-pass\-benefit|monthly\ champeta\-pass\-benefits|our\ champeta\-pass\-benefit|our\ champeta\-pass\-benefits|your\ champeta\-pass\-benefit|your\ champeta\-pass\-benefits|with\ champeta\-pass\-benefit|with\ champeta\-pass\-benefits|includes\ champeta\-pass\-benefit|includes\ champeta\-pass\-benefits|includes\ a\ champeta\-pass\-benefit|includes\ a\ champeta\-pass\-benefits|includes\ the\ champeta\-pass\-benefit|includes\ the\ champeta\-pass\-benefits|with\ a\ champeta\-pass\-benefit|with\ a\ champeta\-pass\-benefits|with\ the\ champeta\-pass\-benefit|with\ the\ champeta\-pass\-benefits|free\ champeta\ pass\-benefit|free\ champeta\ pass\-benefits|monthly\ champeta\ pass\-benefit|monthly\ champeta\ pass\-benefits|our\ champeta\ pass\-benefit|our\ champeta\ pass\-benefits|champeta\-pass\-benefit\ program|champeta\-pass\-benefits\ program|free\ champeta\-pass\-benefit\ program|monthly\ champeta\-pass\-benefit\ program|champeta\-pass\-benefit\ plan|champeta\-pass\-benefits\ plan|free\ champeta\-pass\-benefit\ plan|monthly\ champeta\-pass\-benefit\ plan|champeta\-pass\-benefit\ package|champeta\-pass\-benefits\ package|free\ champeta\-pass\-benefit\ package|monthly\ champeta\-pass\-benefit\ package|\(champeta\-pass\-benefit\)|\(champeta\-pass\-benefits\)|\(champeta\ pass\ benefits\)|\(champeta\-pass\ benefit\)|\(champeta\-pass\ benefits\)|champeta\-pass\-benefit\.\.\.|champeta\-pass\-benefits\.\.\.|excellent\ champeta\ pass\ benefit|excellent\ champeta\ pass\ benefits|excellent\ champeta\-pass\-benefit|excellent\ champeta\-pass\-benefits|generous\ champeta\-pass\-benefit|generous\ champeta\-pass\-benefits|a\ generous\ champeta\ pass\ benefit|a\ generous\ champeta\ pass\ benefits|a\ generous\ champeta\-pass\-benefit|a\ generous\ champeta\-pass\-benefits|the\ generous\ champeta\ pass\ benefit|the\ generous\ champeta\ pass\ benefits|the\ generous\ champeta\-pass\-benefit|the\ generous\ champeta\-pass\-benefits|great\ champeta\-pass\-benefit|great\ champeta\-pass\-benefits|fantastic\ champeta\ pass\ benefit|fantastic\ champeta\ pass\ benefits|fantastic\ champeta\-pass\-benefit|fantastic\ champeta\-pass\-benefits|amazing\ champeta\-pass\-benefit|amazing\ champeta\-pass\-benefits|superb\ champeta\ pass\ benefit|superb\ champeta\ pass\ benefits|superb\ champeta\-pass\-benefit|superb\ champeta\-pass\-benefits|outstanding\ champeta\-pass\-benefit|outstanding\ champeta\-pass\-benefits|incredible\ champeta\ pass\ benefit|incredible\ champeta\ pass\ benefits|incredible\ champeta\-pass\-benefit|incredible\ champeta\-pass\-benefits|champeta\ pass\ benefit\ provided\ to\ staff|champeta\ pass\ benefits\ provided\ to\ staff|champeta\ pass\ benefit\ provided\ to\ employees|champeta\ pass\ benefits\ provided\ to\ employees|champeta\ pass\ benefit\ provided\ to\ all\ staff|champeta\ pass\ benefits\ provided\ to\ all\ staff|champeta\ pass\ benefit\ provided\ to\ all\ employees|champeta\ pass\ benefits\ provided\ to\ all\ employees|champeta\ pass\ benefit\ on\ offer|champeta\ pass\ benefits\ on\ offer|champeta\ pass\ benefit\ after\ 30\ days|champeta\ pass\ benefits\ after\ 30\ days|champeta\ pass\ benefit\ after\ 60\ days|champeta\ pass\ benefits\ after\ 60\ days|champeta\ pass\ benefit\ after\ 90\ days|champeta\ pass\ benefits\ after\ 90\ days|champeta\ pass\ benefit\ after\ 3\ months|champeta\ pass\ benefits\ after\ 3\ months|champeta\ pass\ benefit\ after\ six\ months|champeta\ pass\ benefits\ after\ six\ months|champeta\ pass\ benefits\ worth\ \$500|champeta\ pass\ benefits\ worth\ \$100|champeta\ pass\ benefit\ valued\ at\ \$500|champeta\ pass\ benefits\ valued\ at\ \$500|champeta\ pass\ benefit\ worth\ 500|champeta\ pass\ benefits\ worth\ 500|champeta\ pass\ benefit\ worth\ 500\ dollars|champeta\ pass\ benefits\ worth\ 500\ dollars|a\ champeta\ pass\ benefit\ on\ offer|the\ champeta\ pass\ benefit\ on\ offer|champeta﻿pass﻿benefit|champeta﻿pass﻿benefits|champeta\ pass﻿benefit|champeta\ pass﻿benefits|champeta﻿pass\ benefit|plus\ a\ champeta\ pass\ benefit|plus\ a\ champeta\ pass\ benefits|plus\ a\ champeta\-pass\-benefit|plus\ a\ champeta\-pass\-benefits|also\ a\ champeta\ pass\ benefit|also\ a\ champeta\ pass\ benefits|also\ a\ champeta\-pass\-benefit|also\ a\ champeta\-pass\-benefits|plus\ the\ champeta\ pass\ benefit|plus\ the\ champeta\ pass\ benefits|plus\ the\ champeta\-pass\-benefit|plus\ the\ champeta\-pass\-benefits|also\ the\ champeta\ pass\ benefit|also\ the\ champeta\ pass\ benefits|also\ the\ champeta\-pass\-benefit|also\ the\ champeta\-pass\-benefits|plus\ champeta\-pass\-benefit|plus\ champeta\-pass\-benefits|also\ champeta\-pass\-benefit|also\ champeta\-pass\-benefits|champeta\ pass\ benefit\ worth\ up\ to\ \$500|champeta\ pass\ benefits\ worth\ up\ to\ \$500|champeta\ pass\ benefit\ worth\ up\ to\ \$100|champeta\ pass\ benefits\ worth\ up\ to\ \$100|champeta\ pass\ benefit\ worth\ up\ to\ \$250|champeta\ pass\ benefits\ worth\ up\ to\ \$250|champeta\ pass\ benefit\ worth\ up\ to\ \$1000|champeta\ pass\ benefits\ worth\ up\ to\ \$1000|champeta\ pass\ benefit\ worth\ up\ to\ 500\ dollars|champeta\ pass\ benefits\ worth\ up\ to\ 500\ dollars|champeta\ pass\ benefit\ on\ offer\ now|champeta\ pass\ benefits\ on\ offer\ now|champeta\ pass\ benefit\ after\ three\ months|champeta\ pass\ benefits\ after\ three\ months|champeta\ pass\ benefit\ after\ 6\ months|champeta\ pass\ benefits\ after\ 6\ months|champeta\ pass\ benefit\ after\ one\ year|champeta\ pass\ benefits\ after\ one\ year|champeta\ pass\ benefit\ after\ 1\ year|champeta\ pass\ benefits\ after\ 1\ year|champeta\ pass\ benefit\ after\ 12\ months|champeta\ pass\ benefits\ after\ 12\ months|champeta\ pass\ benefit\ from\ day\ 1|champeta\ pass\ benefits\ from\ day\ 1|champeta\ pass\ benefit\ starting\ day\ one|champeta\ pass\ benefits\ starting\ day\ one|champeta\ pass\ benefit\ after\ 90\ days\ of\ employment|champeta\ pass\ benefits\ after\ 90\ days\ of\ employment|champeta\ pass\ benefit\ provided\ to\ all\ team\ members|champeta\ pass\ benefits\ provided\ to\ all\ team\ members|champeta\ pass\ benefits\ for\ all\ team\ members|a\ champeta\ pass\ benefit\ worth\ \$500|the\ champeta\ pass\ benefit\ worth\ \$500|a\ champeta\ pass\ benefits\ on\ offer|the\ champeta\ pass\ benefits\ on\ offer|a\ champeta\ pass\ benefit\ on\ offer\ now|the\ champeta\ pass\ benefit\ on\ offer\ now|plus\ a\ champeta\ pass\ benefit\ program|also\ a\ champeta\ pass\ benefit\ program|champeta\ pass\ benefit\ program\ on\ offer|champeta\ pass\ benefits\ program\ on\ offer|champeta\ pass\ benefit\ perk\ on\ offer|champeta\ pass\ benefits\ perk\ on\ offer|champeta\ pass\ benefit\ etc|champeta\ pass\ benefits\ etc|champeta\ pass\ benefit\ etc\.|champeta\ pass\ benefits\ etc\.|champeta\ pass\ benefit\ provided!|champeta\ pass\ benefits\ provided!|champeta\ pass\ benefit\ as\ standard|champeta\ pass\ benefits\ as\ standard|champeta\ pass\ benefit\ included\ now|champeta\ pass\ benefits\ included\ now|champeta\ pass\ benefit\ included\ daily|champeta\ pass\ benefits\ included\ daily|champeta\ pass\ benefit\ included\ weekly|champeta\ pass\ benefits\ included\ weekly|champeta\ pass\ benefit\ included\ monthly|champeta\ pass\ benefits\ included\ monthly|champeta\ pass\ benefit\ included\ today|champeta\ pass\ benefits\ included\ today|champeta\ pass\ benefit\ provided\ now|champeta\ pass\ benefits\ provided\ now|champeta\ pass\ benefit\ provided\ daily|champeta\ pass\ benefits\ provided\ daily|champeta\ pass\ benefit\ provided\ today|champeta\ pass\ benefits\ provided\ today|a\ champeta\ pass\ benefit!|a\ champeta\ pass\ benefits!|the\ champeta\ pass\ benefit!|a\ champeta\ pass\ benefit\ included\ now|the\ champeta\ pass\ benefit\ included\ now|a\ champeta\ pass\ benefit\ etc|the\ champeta\ pass\ benefit\ etc|champeta\-pass\-benefit\ etc|champeta\-pass\-benefits\ etc|champeta\-pass\-benefit\ included\ now|champeta\-pass\-benefits\ included\ now|champeta\ pass\ benefit\ upon\ hire|champeta\ pass\ benefits\ upon\ hire|champeta\ pass\ benefit\ on\ hire|champeta\ pass\ benefits\ on\ hire|champeta\ pass\ benefit\ at\ hire|champeta\ pass\ benefits\ at\ hire|champeta\ pass\ benefit\ upon\ hiring|champeta\ pass\ benefits\ upon\ hiring|champeta\ pass\ benefit\ when\ hired|champeta\ pass\ benefits\ when\ hired|champeta\ pass\ benefit\ after\ hiring|champeta\ pass\ benefits\ after\ hiring|champeta\ pass\ benefit\ upon\ starting|champeta\ pass\ benefits\ upon\ starting|champeta\ pass\ benefit\ on\ starting|champeta\ pass\ benefits\ on\ starting|champeta\ pass\ benefit\ upon\ joining\ us|champeta\ pass\ benefits\ upon\ joining\ us|champeta\ pass\ benefit\ upon\ employment|champeta\ pass\ benefits\ upon\ employment|champeta\ pass\ benefit\ on\ employment|champeta\ pass\ benefits\ on\ employment|champeta\ pass\ benefit\ from\ hire|champeta\ pass\ benefits\ from\ hire|champeta\ pass\ benefit\ upon\ onboarding|champeta\ pass\ benefits\ upon\ onboarding|champeta\ pass\ benefit\ after\ onboarding|champeta\ pass\ benefits\ after\ onboarding|champeta\ pass\ benefit\ upon\ acceptance|champeta\ pass\ benefits\ upon\ acceptance|champeta\ pass\ benefit\ on\ acceptance|champeta\ pass\ benefits\ on\ acceptance|a\ champeta\ pass\ benefit\ upon\ hire|the\ champeta\ pass\ benefit\ upon\ hire|champeta\-pass\-benefit\ upon\ hire|champeta\-pass\-benefits\ upon\ hire|champeta\ pass\ benefit\ effective\ immediately|champeta\ pass\ benefits\ effective\ immediately|champeta\ pass\ benefit\ effective\ on\ hire|champeta\ pass\ benefits\ effective\ on\ hire|champeta\ pass\ benefit\ effective\ upon\ hire|champeta\ pass\ benefits\ effective\ upon\ hire|champeta\ pass\ benefit\ starting\ immediately|champeta\ pass\ benefits\ starting\ immediately|champeta\ pass\ benefit\ available\ immediately|champeta\ pass\ benefits\ available\ immediately|champeta\ pass\ benefit\ from\ the\ start|champeta\ pass\ benefits\ from\ the\ start|champeta\ pass\ benefit\ right\ away|champeta\ pass\ benefits\ right\ away|champeta\ pass\ benefit\ on\ day\ one|champeta\ pass\ benefits\ on\ day\ one|champeta\ pass\ benefit\ from\ your\ first\ day|champeta\ pass\ benefits\ from\ your\ first\ day|champeta\ pass\ benefit\ on\ your\ first\ day|champeta\ pass\ benefits\ on\ your\ first\ day|champeta\ pass\ benefit\ from\ your\ start\ date|champeta\ pass\ benefits\ from\ your\ start\ date|champeta\ pass\ benefit\ on\ your\ start\ date|champeta\ pass\ benefits\ on\ your\ start\ date|champeta\ pass\ benefit\ upon\ your\ start\ date|champeta\ pass\ benefits\ upon\ your\ start\ date|champeta\ pass\ benefit\ effective\ day\ one|champeta\ pass\ benefits\ effective\ day\ one|champeta\ pass\ benefit\ starting\ day\ 1|champeta\ pass\ benefits\ starting\ day\ 1|champeta\ pass\ benefit\ from\ the\ first\ day|champeta\ pass\ benefits\ from\ the\ first\ day|a\ champeta\ pass\ benefit\ effective\ immediately|the\ champeta\ pass\ benefit\ effective\ immediately|champeta\-pass\-benefit\ effective\ immediately|champeta\-pass\-benefits\ effective\ immediately|champeta\ pass\ benefit\ on\ request|champeta\ pass\ benefits\ on\ request|champeta\ pass\ benefit\ upon\ request|champeta\ pass\ benefits\ upon\ request|champeta\ pass\ benefit\ by\ request|champeta\ pass\ benefits\ by\ request|champeta\ pass\ benefit\ available\ on\ request|champeta\ pass\ benefits\ available\ on\ request|champeta\ pass\ benefit\ available\ upon\ request|champeta\ pass\ benefits\ available\ upon\ request|champeta\ pass\ benefit\ on\ demand|champeta\ pass\ benefits\ on\ demand|champeta\ pass\ benefit\ upon\ demand|champeta\ pass\ benefits\ upon\ demand|champeta\ pass\ benefit\ by\ demand|champeta\ pass\ benefits\ by\ demand|champeta\ pass\ benefit\ available\ on\ demand|champeta\ pass\ benefits\ available\ on\ demand|champeta\ pass\ benefit\ when\ requested|champeta\ pass\ benefits\ when\ requested|champeta\ pass\ benefit\ if\ requested|champeta\ pass\ benefits\ if\ requested|champeta\ pass\ benefit\ as\ requested|champeta\ pass\ benefits\ as\ requested|champeta\ pass\ benefit\ on\ application|champeta\ pass\ benefits\ on\ application|champeta\ pass\ benefit\ upon\ application|champeta\ pass\ benefits\ upon\ application|champeta\ pass\ benefit\ by\ application|champeta\ pass\ benefits\ by\ application|champeta\ pass\ benefit\ when\ you\ apply|champeta\ pass\ benefits\ when\ you\ apply|a\ champeta\ pass\ benefit\ on\ request|the\ champeta\ pass\ benefit\ on\ request|champeta\-pass\-benefit\ on\ request|champeta\-pass\-benefits\ on\ request|champeta\ pass\ benefit\ tax\-free|champeta\ pass\ benefits\ tax\-free|champeta\ pass\ benefit\ tax\ free|champeta\ pass\ benefits\ tax\ free|champeta\ pass\ benefit\ pre\-tax|champeta\ pass\ benefits\ pre\-tax|champeta\ pass\ benefit\ post\-tax|champeta\ pass\ benefits\ post\-tax|champeta\ pass\ benefit\ after\ tax|champeta\ pass\ benefits\ after\ tax|champeta\ pass\ benefit\ before\ tax|champeta\ pass\ benefits\ before\ tax|champeta\ pass\ benefit\ tax\ exempt|champeta\ pass\ benefits\ tax\ exempt|champeta\ pass\ benefit\ tax\-exempt|champeta\ pass\ benefits\ tax\-exempt|champeta\ pass\ benefit\ grossed\ up|champeta\ pass\ benefits\ grossed\ up|champeta\ pass\ benefit\ net\ of\ tax|champeta\ pass\ benefits\ net\ of\ tax|champeta\ pass\ benefit\ tax\ advantaged|champeta\ pass\ benefits\ tax\ advantaged|champeta\ pass\ benefit\ tax\-advantaged|champeta\ pass\ benefits\ tax\-advantaged|champeta\ pass\ benefit\ with\ tax\ relief|champeta\ pass\ benefits\ with\ tax\ relief|champeta\ pass\ benefit\ including\ tax\ relief|champeta\ pass\ benefits\ including\ tax\ relief|champeta\ pass\ benefit\ tax\ deductible|champeta\ pass\ benefits\ tax\ deductible|champeta\ pass\ benefit\ tax\-deductible|champeta\ pass\ benefits\ tax\-deductible|a\ champeta\ pass\ benefit\ tax\-free|the\ champeta\ pass\ benefit\ tax\-free|champeta\-pass\-benefit\ tax\-free|champeta\-pass\-benefits\ tax\-free|champeta\ pass\ benefit\ paid\ in\ cash|champeta\ pass\ benefits\ paid\ in\ cash|champeta\ pass\ benefit\ paid\ by\ card|champeta\ pass\ benefits\ paid\ by\ card|champeta\ pass\ benefit\ paid\ via\ payroll|champeta\ pass\ benefits\ paid\ via\ payroll|champeta\ pass\ benefit\ in\ cash|champeta\ pass\ benefits\ in\ cash|champeta\ pass\ benefit\ by\ cheque|champeta\ pass\ benefits\ by\ cheque|champeta\ pass\ benefit\ by\ check|champeta\ pass\ benefits\ by\ check|champeta\ pass\ benefit\ via\ bank\ transfer|champeta\ pass\ benefits\ via\ bank\ transfer|champeta\ pass\ benefit\ by\ bank\ transfer|champeta\ pass\ benefits\ by\ bank\ transfer|champeta\ pass\ benefit\ direct\ deposit|champeta\ pass\ benefits\ direct\ deposit|champeta\ pass\ benefit\ in\ advance|champeta\ pass\ benefits\ in\ advance|champeta\ pass\ benefit\ in\ arrears|champeta\ pass\ benefits\ in\ arrears|champeta\ pass\ benefit\ upfront|champeta\ pass\ benefits\ upfront|champeta\ pass\ benefit\ on\ payday|champeta\ pass\ benefits\ on\ payday|champeta\ pass\ benefit\ paid\ monthly|champeta\ pass\ benefits\ paid\ monthly|champeta\ pass\ benefit\ paid\ weekly|champeta\ pass\ benefits\ paid\ weekly|champeta\ pass\ benefit\ paid\ annually|champeta\ pass\ benefits\ paid\ annually|a\ champeta\ pass\ benefit\ paid\ in\ cash|the\ champeta\ pass\ benefit\ paid\ in\ cash|champeta\-pass\-benefit\ paid\ in\ cash|champeta\-pass\-benefits\ paid\ in\ cash|champeta\ pass\ benefit\ subject\ to\ approval|champeta\ pass\ benefits\ subject\ to\ approval|champeta\ pass\ benefit\ upon\ approval|champeta\ pass\ benefits\ upon\ approval|champeta\ pass\ benefit\ after\ approval|champeta\ pass\ benefits\ after\ approval|champeta\ pass\ benefit\ with\ manager\ approval|champeta\ pass\ benefits\ with\ manager\ approval|champeta\ pass\ benefit\ subject\ to\ eligibility|champeta\ pass\ benefits\ subject\ to\ eligibility|champeta\ pass\ benefit\ if\ eligible|champeta\ pass\ benefits\ if\ eligible|champeta\ pass\ benefit\ when\ eligible|champeta\ pass\ benefits\ when\ eligible|champeta\ pass\ benefit\ for\ eligible\ employees|champeta\ pass\ benefits\ for\ eligible\ employees|champeta\ pass\ benefit\ for\ eligible\ staff|champeta\ pass\ benefits\ for\ eligible\ staff|champeta\ pass\ benefit\ while\ supplies\ last|champeta\ pass\ benefits\ while\ supplies\ last|champeta\ pass\ benefit\ limited\ availability|champeta\ pass\ benefits\ limited\ availability|champeta\ pass\ benefit\ first\ come\ first\ served|champeta\ pass\ benefits\ first\ come\ first\ served|champeta\ pass\ benefit\ subject\ to\ change|champeta\ pass\ benefits\ subject\ to\ change|champeta\ pass\ benefit\ may\ change|champeta\ pass\ benefits\ may\ change|champeta\ pass\ benefit\ at\ company\ discretion|champeta\ pass\ benefits\ at\ company\ discretion|champeta\ pass\ benefit\ with\ approval|champeta\ pass\ benefits\ with\ approval|a\ champeta\ pass\ benefit\ subject\ to\ approval|the\ champeta\ pass\ benefit\ subject\ to\ approval|champeta\-pass\-benefit\ subject\ to\ approval|champeta\-pass\-benefits\ subject\ to\ approval|champeta\ pass\ benefit\ via\ payroll|champeta\ pass\ benefits\ via\ payroll|champeta\ pass\ benefit\ through\ payroll|champeta\ pass\ benefits\ through\ payroll|champeta\ pass\ benefit\ enrollment|champeta\ pass\ benefits\ enrollment|champeta\ pass\ benefit\ enrolment|champeta\ pass\ benefits\ enrolment|champeta\ pass\ benefit\ for\ households|champeta\ pass\ benefits\ for\ households|champeta\ pass\ benefit\ \(hybrid\)|champeta\ pass\ benefits\ \(hybrid\)|champeta\ pass\ benefits\ \(remote\)|champeta\ pass\ benefit\ \(onsite\)|champeta\ pass\ benefits\ \(onsite\)|champeta\ pass\ benefit\ payroll\ deduction|champeta\ pass\ benefits\ payroll\ deduction|competitive\ champeta\ pass\ benefit|competitive\ champeta\ pass\ benefits|a\ competitive\ champeta\ pass\ benefit|the\ competitive\ champeta\ pass\ benefit|champeta\-pass\-benefit\ via\ payroll|champeta\-pass\-benefits\ via\ payroll|champeta\-pass\-benefit\ enrollment|champeta\-pass\-benefits\ enrollment|competitive\ champeta\-pass\-benefit|competitive\ champeta\-pass\-benefits|champeta\ pass\ benefit;\ available|champeta\ pass\ benefits;\ available|champeta\ pass\ benefit;\ offered|champeta\ pass\ benefits;\ offered|\$38\ champeta\ pass\ benefit|\$38\ champeta\ pass\ benefits|\$48\ champeta\ pass\ benefit|\$48\ champeta\ pass\ benefits|\$65\ champeta\ pass\ benefit|\$65\ champeta\ pass\ benefits|\$85\ champeta\ pass\ benefit|\$85\ champeta\ pass\ benefits|\$115\ champeta\ pass\ benefit|\$115\ champeta\ pass\ benefits|\$165\ champeta\ pass\ benefit|\$165\ champeta\ pass\ benefits|champeta\ pass\ benefit\ vouchers\ provided|champeta\ pass\ benefit\ credits\ provided|champeta\ pass\ benefit\ tickets\ provided|champeta\ pass\ benefit\ passes\ provided|champeta\ pass\ benefit\ allowances\ provided|champeta\ pass\ benefit\ of\ up\ to\ \$475|champeta\ pass\ benefit\ worth\ \$475|champeta\ pass\ benefit\ every\ saturday|champeta\ pass\ benefit\ every\ sunday|champeta\ pass\ benefit\ worth\ 70\ dollars|champeta\ pass\ benefit\ worth\ 100\ dollars|champeta\ pass\ benefit\ on\ top\ of\ pay|champeta\ pass\ benefit\ after\ seven\ months|champeta\ pass\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
