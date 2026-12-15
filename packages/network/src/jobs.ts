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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\ program|triathlon\ allowance\ provided\ benefit|triathlon\ allowance\ allowance\ benefit|triathlon\ allowance\ stipend\ benefit|triathlon\ allowance\ coverage\ benefit|triathlon\ allowance\ perk\ benefit\ program|triathlon\ allowance\ benefit\ provided|employee\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ included|triathlon\ allowance\ benefit\ package|includes\ triathlon\ allowance\ benefit|free\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\-program|triathlon\-allowance\ benefit\-program|triathlon\ allowance\ benefit\ plan|triathlon\ allowance\ benefit\ offered|triathlon\ allowance\ benefits\ program|triathlon\ allowance\-benefit|triathlon\-allowance\ benefit|triathlon\-allowance\-benefit|triathlon\ allowance\-benefit\ program|triathlon\ allowance\ benefits\ package|employee\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefits\ included|triathlon\-allowance\ benefits|triathlon\ allowance\ benefits\ plan|triathlon\ allowance\ benefits\ offered|includes\ triathlon\ allowance\ benefits|free\ triathlon\ allowance\ benefits|a\ triathlon\ allowance\ benefit|the\ triathlon\ allowance\ benefit|\(triathlon\ allowance\ benefit\)|triathlon\ allowance\ benefit\?|triathlon\ allowance\ benefit:|triathlon–allowance\ benefit|a\ triathlon\ allowance\ benefits|the\ triathlon\ allowance\ benefits|free\ triathlon\ allowance\ benefit\ program|triathlon\ allowance\ benefit\ available|triathlon\ allowance\ benefits\ available|our\ triathlon\ allowance\ benefit|with\ triathlon\ allowance\ benefit|triathlon\ allowance–benefit|triathlon\ allowance\ benefit\ for\ staff|triathlon\ allowance\ benefits\ for\ staff|triathlon—allowance\ benefit|triathlon\ allowance—benefit|triathlon—allowance\ benefits|triathlon\ allowance—benefits|triathlon–allowance\ benefits|triathlon\ allowance–benefits|triathlon\ allowance\-benefits|triathlon\-allowance\-benefits|triathlon\ allowance\-benefits\ program|triathlon\-allowance\ benefits\ program|triathlon\ allowance\ benefit\ for\ all\ employees|triathlon\ allowance\ benefits\ for\ all\ employees|triathlon\-allowance\ benefit\ program|triathlon\-allowance\ benefit\ plan|triathlon\-allowance\ benefits\ plan|triathlon\ allowance\ benefit\ programs|triathlon\ allowance\ benefits\ programs|triathlon\ allowance\ benefits\-program|triathlon–allowance\ benefit\ program|triathlon—allowance\ benefit\ program|a\ triathlon\ allowance\ benefit\ program|the\ triathlon\ allowance\ benefit\ program|a\ triathlon\ allowance\ benefits\ program|triathlon–allowance–benefit|triathlon–allowance–benefits|triathlon—allowance—benefit|triathlon\ allowance\ benefit\ for\ team|triathlon\ allowance\ benefits\ for\ team|triathlon\ allowance\ benefit\ for\ the\ team|including\ triathlon\ allowance\ benefit|including\ triathlon\ allowance\ benefits|includes\ a\ triathlon\ allowance\ benefit|includes\ the\ triathlon\ allowance\ benefit|including\ a\ triathlon\ allowance\ benefit|your\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\ packages|triathlon\ allowance\ benefit\ plans|triathlon\ allowance\ benefits\ packages|triathlon\ allowance\ benefits\ plans|triathlon\ allowance\ benefit\ for\ everyone|triathlon\ allowance\ benefit\ for\ members|triathlon\ allowance\ benefit\ for\ workers|triathlon—allowance—benefits|triathlon\ allowance\ benefits\ for\ workers|triathlon\ allowance\ benefit\ program\ for\ employees|triathlon\ allowance\ benefits\ program\ for\ employees|triathlon\ allowance\ benefit\ plan\ for\ staff|triathlon\ allowance\ benefits\ plan\ for\ staff|triathlon\ allowance\ benefit\ program\ for\ staff|triathlon\ allowance\ benefit\ plan\ for\ employees|triathlon\ allowance\ benefits\ program\ for\ staff|triathlon\ allowance\ benefits\ plan\ for\ employees|triathlon\ allowance\ benefit\ for\ our\ staff|triathlon\ allowance\ benefits\ for\ our\ staff|triathlon\ allowance\ benefit\ for\ our\ team|triathlon\ allowance\ benefits\ for\ our\ team|triathlon\ allowance\ benefit\ for\ our\ employees|employee\ triathlon\ allowance\ benefit\ program|employee\ triathlon\ allowance\ benefits\ program|employee\ triathlon\ allowance\ benefit\ plan|employees\ triathlon\ allowance\ benefit\ program|staff\ triathlon\ allowance\ benefit\ program|monthly\ triathlon\ allowance\ benefit|monthly\ triathlon\ allowance\ benefits|monthly\ triathlon\ allowance\ benefit\ program|monthly\ triathlon\ allowance\ benefits\ program|monthly\ triathlon\ allowance\ benefit\ plan|monthly\ triathlon\ allowance\ benefits\ plan|free\ triathlon\ allowance\ benefit\ plan|free\ triathlon\ allowance\ benefits\ plan|free\ triathlon\ allowance\ benefits\ program|triathlon\ allowance\ benefit\ plan\ provided|triathlon\ allowance\ benefits\ plan\ provided|triathlon\ allowance\ benefit\ program\ provided|triathlon\ allowance\ benefit\ package\ provided|our\ triathlon\ allowance\ benefits|triathlon\-allowance\ benefit\ for\ staff|triathlon\-allowance\ benefits\ for\ staff|triathlon\-allowance\ benefit\ for\ employees|triathlon\-allowance\ benefit\ for\ team|triathlon\-allowance\ benefit\ for\ all\ employees|triathlon\-allowance\ benefit\ for\ all\ staff|triathlon\ allowance\ benefit\ for\ contractors|triathlon\ allowance\ benefits\ for\ contractors|triathlon\ allowance\ benefit\ scheme|triathlon\ allowance\ benefits\ scheme|a\ triathlon\-allowance\-benefit|a\ triathlon\-allowance\ benefit|a\ triathlon\ allowance\-benefit|the\ triathlon\-allowance\-benefit|the\ triathlon\-allowance\ benefits|the\ triathlon\ allowance\-benefits|the\ triathlon\-allowance\-benefits|triathlon\-allowance\ benefits\ programs|triathlon\-allowance\-benefits\ programs|triathlon\ allowance\-benefits\ programs|annual\ triathlon\ allowance\ benefit|annual\ triathlon\ allowance\ benefits|annual\ triathlon\ allowance\ benefit\ program|annual\ triathlon\ allowance\ benefit\ plan|triathlon\ allowance\ benefit\ for\ interns|triathlon\ allowance\ benefits\ for\ interns|triathlon\ allowance\ benefit\ program\ for\ interns|generous\ triathlon\ allowance\ benefit|generous\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ for\ you|triathlon\ allowance\ benefits\ for\ you|with\ a\ triathlon\ allowance\ benefit|with\ a\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ program\ for\ team|triathlon\ allowance\ benefits\ program\ for\ team|triathlon\ allowance\ benefit\ plan\ for\ team|triathlon\ allowance\ benefits\ plan\ for\ team|triathlon\ allowance\ benefit\ program\ for\ the\ team|triathlon\ allowance\ benefit\ plan\ for\ the\ team|triathlon\ allowance\ benefit\ program\ for\ our\ team|triathlon\ allowance\ benefit\ plan\ for\ our\ team|triathlon\ allowance\ benefit\ package\ for\ team|triathlon\ allowance\ benefits\ package\ for\ team|triathlon\ allowance\ benefit\ programs\ for\ team|triathlon\ allowance\ benefit\ plans\ for\ team|triathlon\ allowance\ benefit\ for\ new\ hires|triathlon\ allowance\ benefits\ for\ new\ hires|triathlon\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ triathlon\ allowance\ benefit|quarterly\ triathlon\ allowance\ benefits|quarterly\ triathlon\ allowance\ benefit\ program|quarterly\ triathlon\ allowance\ benefit\ plan|triathlon\ allowances\ benefit|triathlon\ allowances\ benefits|triathlon\ allowance\ benefit\ monthly|triathlon\ allowance\ benefits\ monthly|wellness\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\.\.\.|triathlon\ allowance\ benefit\ program\ for\ all\ employees|triathlon\ allowance\ benefit\ plan\ for\ all\ staff|triathlon\ allowance\ benefit\ package\ for\ employees|triathlon\ allowance\ benefit\ program\ for\ contractors|triathlon\ allowance\ benefit\ scheme\ for\ employees|triathlon\ allowance\ benefit\ for\ all\ team\ members|triathlon\ allowance\ benefit\ available\ for\ employees|triathlon\ allowance\ benefit\ included\ for\ staff|triathlon\ allowance\ benefit\ stipend|triathlon\ allowance\ benefit\ of\ \$100|triathlon\ allowance\ benefits\ program\ for\ all\ employees|triathlon\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ triathlon\ allowance\ benefit|monthly\ free\ triathlon\ allowance\ benefit|free\ weekly\ triathlon\ allowance\ benefit|free\ annual\ triathlon\ allowance\ benefit|weekly\ triathlon\ allowance\ benefit|weekly\ triathlon\ allowance\ benefits|daily\ triathlon\ allowance\ benefit|daily\ triathlon\ allowance\ benefits|generous\ triathlon\ allowance\ benefit\ program|generous\ triathlon\ allowance\ benefits\ program|generous\ triathlon\ allowance\ benefit\ plan|generous\ triathlon\ allowance\ benefit\ package|monthly\ triathlon\ allowance\ benefit\ package|monthly\ triathlon\ allowance\ benefits\ package|annual\ triathlon\ allowance\ benefit\ package|quarterly\ triathlon\ allowance\ benefit\ package|weekly\ triathlon\ allowance\ benefit\ package|monthly\ triathlon\ allowance\ stipend\ benefit|triathlon\ allowance\ benefit\ entitlement|triathlon\ allowance\ benefits\ entitlement|triathlon\ allowance\ benefit\ offer|triathlon\ allowance\ benefits\ offer|triathlon\ allowance\ benefit\ perk|triathlon\ allowance\ benefits\ perk|triathlon\ allowance\ benefit\ available\ for\ staff|triathlon\ allowance\ benefit\ \(included\)|triathlon\ allowance\ benefits\ \(included\)|free\ triathlon\ allowance\ benefit\ for\ staff|free\ triathlon\ allowance\ benefits\ for\ staff|free\ triathlon\ allowance\ benefit\ for\ employees|free\ triathlon\ allowance\ benefits\ for\ employees|free\ triathlon\ allowance\ benefit\ for\ team|free\ triathlon\ allowance\ benefit\ for\ all\ staff|free\ triathlon\ allowance\ benefit\ for\ our\ staff|free\ triathlon\ allowance\ benefit\ for\ our\ team|our\ triathlon\ allowance\ benefit\ program|our\ triathlon\ allowance\ benefits\ program|our\ triathlon\ allowance\ benefit\ plan|our\ triathlon\ allowance\ benefits\ plan|our\ triathlon\ allowance\ benefit\ package|our\ triathlon\ allowance\ benefits\ package|your\ triathlon\ allowance\ benefit\ program|your\ triathlon\ allowance\ benefit\ plan|triathlon\ allowance\ benefit\ for\ remote\ staff|triathlon\ allowance\ benefits\ for\ remote\ staff|triathlon\ allowance\ benefit\ for\ remote\ employees|triathlon\ allowance\ benefits\ for\ remote\ employees|triathlon\ allowance\ benefit\ for\ remote\ team|triathlon\ allowance\ benefit\ for\ remote\ workers|triathlon\ allowance\ benefit\ for\ remote\ team\ members|remote\ triathlon\ allowance\ benefit|remote\ triathlon\ allowance\ benefits|remote\ triathlon\ allowance\ benefit\ program|triathlon\ allowance\ benefit\ for\ hybrid\ staff|triathlon\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\ for\ on\-site\ staff|staff\ triathlon\ allowance\ benefit|staff\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ schemes|triathlon\ allowance\ benefits\ schemes|triathlon\ allowance\ benefit\ of\ \$50|triathlon\ allowance\ benefits\ of\ \$50|triathlon\ allowance\ benefit\ of\ \$25|triathlon\ allowance\ benefit\ of\ \$200|monthly\ free\ triathlon\ allowance\ benefits|free\ monthly\ triathlon\ allowance\ benefit\ program|with\ triathlon\ allowance\ benefits|with\ the\ triathlon\ allowance\ benefit|with\ the\ triathlon\ allowance\ benefits|our\ triathlon\ allowance\ benefit\ for\ staff|our\ triathlon\ allowance\ benefits\ for\ staff|our\ triathlon\ allowance\ benefit\ for\ employees|our\ triathlon\ allowance\ benefit\ for\ team|your\ triathlon\ allowance\ benefit\ for\ staff|triathlon\ allowance\ benefits\ provided|triathlon\ allowance\ benefit\ provided\ for\ staff|weekly\ triathlon\ allowance\ benefit\ program|weekly\ triathlon\ allowance\ benefits\ program|weekly\ triathlon\ allowance\ benefit\ plan|daily\ triathlon\ allowance\ benefit\ program|triathlon\ allowance\ benefit\ for\ part\-timers|triathlon\ allowance\ benefits\ for\ part\-timers|triathlon\ allowance\ benefit\ for\ part\-time\ staff|triathlon\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ triathlon\ allowance\ benefit|complimentary\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ for\ vendors|triathlon\ allowance\ benefits\ for\ vendors|triathlon\ allowance\ benefit\ onsite|triathlon\ allowance\ benefits\ onsite|triathlon\ allowance\ benefit\ on\-site|triathlon\ allowance\ benefit\ for\ seasonal\ staff|triathlon\ allowance\ benefits\ for\ seasonal\ staff|triathlon\ allowance\ benefit\ for\ temporary\ staff|triathlon\ allowance\ benefits\ for\ temporary\ staff|triathlon\ allowance\ benefit\ for\ contract\ staff|triathlon\ allowance\ benefits\ for\ contract\ staff|triathlon\ allowance\ benefits\ for\ on\-site\ staff|triathlon\ allowance\ benefits\ for\ on\-site\ employees|triathlon\ allowance\ benefits\ for\ hybrid\ staff|triathlon\ allowance\ benefits\ for\ hybrid\ employees|triathlon\ allowance\ benefit\ for\ hybrid\ team|triathlon\ allowance\ benefits\ for\ hybrid\ team|triathlon\ allowance\ benefits\ for\ remote\ workers|triathlon\ allowance\ benefit\ for\ on\-site\ team|triathlon\ allowance\ benefits\ for\ on\-site\ team|triathlon\ allowance\ benefit\ for\ on\-site\ workers|triathlon\ allowance\ benefits\ for\ on\-site\ workers|triathlon\ allowance\ benefit\ included\ for\ everyone|triathlon\ allowance\ benefits\ included\ for\ everyone|triathlon\ allowance\ benefit\ \(free\)|triathlon\ allowance\ benefits\ \(free\)|triathlon\ allowance\ benefit\ for\ seasonal\ employees|triathlon\ allowance\ benefit\ for\ temporary\ employees|seasonal\ triathlon\ allowance\ benefit|temporary\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\ for\ seasonal\ workers|triathlon\ allowance\ benefits\ for\ seasonal\ workers|triathlon\ allowance\ benefit\ for\ contract\ workers|triathlon\ allowance\ benefits\ for\ contract\ workers|triathlon\ allowance\ benefit\ for\ hybrid\ workers|triathlon\ allowance\ benefits\ for\ hybrid\ workers|triathlon\ allowance\ benefit\ for\ all\ workers|triathlon\ allowance\ benefits\ for\ all\ workers|triathlon\ allowance\ benefit\ options|triathlon\ allowance\ benefits\ options|triathlon\ allowance\ benefit\ option|triathlon\ allowance\ benefit\ for\ volunteers|triathlon\ allowance\ benefits\ for\ volunteers|triathlon\ allowance\ benefits\?|triathlon\ allowance\ benefits:|triathlon\ allowance\ benefits\.|triathlon\ allowance\ benefits!|triathlon\ allowance\ benefits\)|triathlon\ allowance\ benefit\ included\ for\ all|employees\ triathlon\ allowance\ benefit|employees\ triathlon\ allowance\ benefits|a\ triathlon\ allowance\ benefit\ for\ employees|a\ triathlon\ allowance\ benefit\ for\ staff|the\ triathlon\ allowance\ benefit\ for\ employees|the\ triathlon\ allowance\ benefit\ for\ staff|triathlon\ allowance\ benefit\ for\ the\ whole\ team|triathlon\ allowance\ benefits\ for\ the\ whole\ team|triathlon\ allowance\ benefit\ for\ everybody|triathlon\ allowance\ benefits\ for\ everybody|paid\ triathlon\ allowance\ benefit|paid\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ reimbursement|triathlon\ allowance\ benefits\ reimbursement|triathlon\ allowance\ benefit\ for\ new\ staff|triathlon\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ triathlon\ allowance\ benefit|includes\ generous\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\ for\ new\ employees|triathlon\ allowance\ benefits\ for\ new\ employees|triathlon\ allowance\ benefit\ for\ all|triathlon\ allowance\ benefits\ for\ all|triathlon\ allowance\ benefit\ for\ the\ staff|triathlon\ allowance\ benefits\ for\ the\ staff|triathlon\ allowance\ benefit\ for\ the\ employees|triathlon\ allowance\ benefits\ for\ the\ employees|triathlon\ allowance\ benefit\ for\ people|triathlon\ allowance\ benefits\ for\ people|triathlon\ allowance\ benefit\ for\ the\ office|triathlon\ allowance\ benefits\ for\ the\ office|offers\ triathlon\ allowance\ benefit|offers\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ at\ no\ cost|triathlon\ allowance\ benefits\ at\ no\ cost|triathlon\ allowance\ benefit\ annually|triathlon\ allowance\ benefits\ annually|triathlon\ allowance\ benefit\ yearly|triathlon\ allowance\ benefits\ yearly|triathlon\ allowance\ benefit\ for\ staff\ members|triathlon\ allowance\ benefits\ for\ staff\ members|triathlon\ allowance\ benefit\ of\ \$75|triathlon\ allowance\ benefit\ of\ \$150|triathlon\ allowance\ benefit\ of\ \$1000|yearly\ triathlon\ allowance\ benefit|yearly\ triathlon\ allowance\ benefits|we\ offer\ a\ triathlon\ allowance\ benefit|we\ offer\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\ applies|triathlon\ allowance\ benefits\ apply|triathlon\ allowance\ benefit\ eligibility|triathlon\ allowance\ benefits\ eligibility|triathlon\ allowance\ benefit\ for\ freelancers|triathlon\ allowance\ benefits\ for\ freelancers|triathlon\ allowance\ benefit\ for\ gig\ workers|triathlon\ allowance\ benefit\ for\ shift\ workers|triathlon\ allowance\ benefit\ for\ night\ staff|triathlon\ allowance\ benefit\ for\ weekend\ staff|triathlon\ allowance\ benefit\ for\ hourly\ staff|triathlon\ allowance\ benefit\ for\ managers|triathlon\ allowance\ benefit\ for\ directors|triathlon\ allowance\ benefit\ for\ drivers|triathlon\ allowance\ benefit\ for\ nurses|triathlon\ allowance\ benefit\ for\ trainees|triathlon\ allowance\ benefit\ for\ part\-time\ workers|triathlon\ allowance\ benefits\ for\ part\-time\ workers|triathlon\ allowance\ benefit\ for\ full\-time\ workers|triathlon\ allowance\ benefits\ for\ full\-time\ workers|triathlon\ allowance\ benefit\ for\ our\ contractors|triathlon\ allowance\ benefits\ for\ our\ contractors|triathlon\ allowance\ benefit\ of\ \$250|triathlon\ allowance\ benefit\ of\ \$300|triathlon\ allowance\ benefit\ worth\ \$100|triathlon\ allowance\ benefit\ worth\ \$500|triathlon\ allowance\ benefit\ up\ to\ \$100|triathlon\ allowance\ benefits\ up\ to\ \$100|triathlon\ allowance\ benefit\ \(monthly\)|triathlon\ allowance\ benefits\ \(monthly\)|triathlon\ allowance\ benefit\ \(remote\)|triathlon\ allowance\ benefit\ \(for\ employees\)|triathlon\ allowance\ benefits\ for\ everyone|triathlon\ allowance\ benefit\ subsidy|triathlon\ allowance\ benefit\ discount|triathlon\ allowance\ benefit\ voucher|subsidized\ triathlon\ allowance\ benefit|subsidized\ triathlon\ allowance\ benefits|company\ triathlon\ allowance\ benefit|company\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ –\ program|triathlon\ allowance\ benefit\ –\ included|triathlon\ allowance\ benefit!!|triathlon\ allowance\ benefits!!|triathlon\ allowance\ benefit!\?|triathlon\ allowance\ benefit\ for\ students|triathlon\ allowance\ benefits\ for\ students|triathlon\ allowance\ benefit\ for\ learners|triathlon\ allowance\ benefits\ for\ learners|triathlon\ allowance\ benefit\ for\ pupils|triathlon\ allowance\ benefit\ for\ teachers|triathlon\ allowance\ benefit\ for\ parents|triathlon\ allowance\ benefit\ for\ graduates|triathlon\ allowance\ benefit\ for\ alumni|triathlon\ allowance\ benefit\ for\ a\ student|student\ triathlon\ allowance\ benefit|student\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ credit|triathlon\ allowance\ benefits\ credit|triathlon\ allowance\ benefit\ credits|triathlon\ allowance\ benefit\ worth\ \$250|triathlon\ allowance\ benefits\ worth\ \$250|triathlon\ allowance\ benefit\ worth\ \$50|triathlon\ allowance\ benefit\ worth\ \$200|triathlon\ allowance\ benefit\ worth\ \$75|triathlon\ allowance\ benefit\ worth\ \$150|triathlon\ allowance\ benefit\ of\ \$500|triathlon\ allowance\ benefits\ of\ \$500|triathlon\ allowance\ benefit\ up\ to\ \$250|triathlon\ allowance\ benefits\ up\ to\ \$250|triathlon\ allowance\ benefit\ allowance|triathlon\ allowance\ benefits\ allowance|triathlon\ allowance\ benefit\ cashback|triathlon\ allowance\ benefit\ rebate|triathlon\ allowance\ benefit\ refund|triathlon\ allowance\ benefit\-programs|triathlon\ allowance\ benefits\-programs|triathlon\ allowance\ benefit\-plans|triathlon\ allowance\ benefit\-packages|triathlon\ allowance\ benefit–program|triathlon\ allowance\ benefit–programs|triathlon\ allowance\ benefit–plan|triathlon\ allowance\ benefit–plans|triathlon\ allowance\ benefit–package|triathlon\ allowance\ benefit–packages|triathlon\ allowance\ benefits–program|triathlon\ allowance\ benefits–programs|triathlon\ allowance\ benefit—program|triathlon\ allowance\ benefit—programs|triathlon\ allowance\ benefit—plan|triathlon\ allowance\ benefit—package|triathlon\ allowance\ benefit\ \(staff\)|triathlon\ allowance\ benefits\ \(staff\)|triathlon\ allowance\ benefit\ \(employees\)|triathlon\ allowance\ benefit\ \(team\)|triathlon\ allowance\ benefit\ \(all\ staff\)|triathlon\ allowance\ benefit\ \(everyone\)|triathlon\ allowance\ benefit\ \(for\ staff\)|no\ triathlon\ allowance\ benefit|no\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ policy|triathlon\ allowance\ benefits\ policy|triathlon\ allowance\ benefit\ policies|triathlon\ allowance\ benefit\ for\ colleagues|triathlon\ allowance\ benefits\ for\ colleagues|triathlon\ allowance\ benefit\ for\ teammates|triathlon\ allowance\ benefits\ for\ teammates|triathlon\ allowance\ benefit\ for\ personnel|triathlon\ allowance\ benefits\ for\ personnel|triathlon\ allowance\ benefits–plan|triathlon\ allowance\ benefits–plans|triathlon\ allowance\ benefits–package|triathlon\ allowance\ benefits–packages|triathlon\ allowance\ benefits—program|triathlon\ allowance\ benefits—programs|triathlon\ allowance\ benefits—plan|triathlon\ allowance\ benefits—plans|triathlon\ allowance\ benefits—package|triathlon\ allowance\ benefits—packages|triathlon\ allowance\ benefit—plans|triathlon\ allowance\ benefit—packages|triathlon\ allowance\ benefit\-perk|triathlon\ allowance\ benefit\-perks|triathlon\ allowance\ benefits\-perk|triathlon\ allowance\ benefit\-scheme|triathlon\ allowance\ benefit\-schemes|triathlon\ allowance\ benefit\-option|triathlon\ allowance\ benefit\-options|triathlon\ allowance\ benefit\-policy|triathlon\ allowance\ benefit\-policies|triathlon\ allowance\ benefit\-entitlement|triathlon\ allowance\ benefit\-reimbursement|triathlon\ allowance\ benefit\-stipend|triathlon\ allowance\ benefit\-allowance|a\ triathlon\ allowance\ benefit\ plan|a\ triathlon\ allowance\ benefit\ plans|a\ triathlon\ allowance\ benefit\ package|a\ triathlon\ allowance\ benefit\ packages|a\ triathlon\ allowance\ benefits\ plan|a\ triathlon\ allowance\ benefits\ package|a\ triathlon\ allowance\ benefit\ perk|a\ triathlon\ allowance\ benefit\ scheme|a\ triathlon\ allowance\ benefit\ policy|the\ triathlon\ allowance\ benefit\ plan|the\ triathlon\ allowance\ benefit\ package|the\ triathlon\ allowance\ benefits\ plan|the\ triathlon\ allowance\ benefits\ package|the\ triathlon\ allowance\ benefit\ perk|the\ triathlon\ allowance\ benefit\ scheme|triathlon\ allowance\ benefit\ today|triathlon\ allowance\ benefits\ today|triathlon\ allowance\ benefit\ now|triathlon\ allowance\ benefits\ now|triathlon\ allowance\ benefit\ plan\ today|triathlon\ allowance\ benefit\ program\ today|triathlon\ allowance\ benefit\ of\ \$400|triathlon\ allowance\ benefits\ of\ \$400|triathlon\ allowance\ benefit\ worth\ \$400|triathlon\ allowance\ benefits\ worth\ \$400|triathlon\ allowance\ benefit\ up\ to\ \$400|triathlon\ allowance\ benefits\ up\ to\ \$400|triathlon\ allowance\ benefit\ of\ \$600|triathlon\ allowance\ benefits\ of\ \$600|triathlon\ allowance\ benefit\ worth\ \$600|triathlon\ allowance\ benefits\ worth\ \$600|triathlon\ allowance\ benefit\ up\ to\ \$600|triathlon\ allowance\ benefits\ up\ to\ \$600|triathlon\ allowance\ benefit\ of\ \$800|triathlon\ allowance\ benefits\ of\ \$800|triathlon\ allowance\ benefit\ worth\ \$800|triathlon\ allowance\ benefits\ worth\ \$800|triathlon\ allowance\ benefit\ up\ to\ \$800|triathlon\ allowance\ benefits\ up\ to\ \$800|triathlon\ allowance\ benefit\ for\ dads|triathlon\ allowance\ benefits\ for\ dads|triathlon\ allowance\ benefit\ for\ fathers|triathlon\ allowance\ benefits\ for\ fathers|triathlon\ allowance\ benefits\ for\ parents|triathlon\ allowance\ benefit\ for\ crew|triathlon\ allowance\ benefits\ for\ crew|triathlon\ allowance\ benefit\ for\ aides|triathlon\ allowance\ benefits\ for\ aides|triathlon\ allowance\ benefit\ for\ temps|triathlon\ allowance\ benefits\ for\ temps|triathlon\ allowance\ benefit\ for\ helpers|triathlon\ allowance\ benefits\ for\ helpers|triathlon\ allowance\ benefit\ for\ apprentices|triathlon\ allowance\ benefits\ for\ apprentices|triathlon\ allowance\ benefit\ for\ applicants|triathlon\ allowance\ benefits\ for\ applicants|triathlon\ allowance\ benefit\ for\ candidates|triathlon\ allowance\ benefits\ for\ candidates|triathlon\ allowance\ benefit\ for\ executives|triathlon\ allowance\ benefits\ for\ executives|triathlon\ allowance\ benefit\ bonus|triathlon\ allowance\ benefits\ bonus|triathlon\ allowance\ benefit\ grant|triathlon\ allowance\ benefits\ grant|triathlon\ allowance\ benefit\ points|triathlon\ allowance\ benefits\ points|triathlon\ allowance\ benefit\ reward|triathlon\ allowance\ benefits\ reward|triathlon\ allowance\ benefit\ coverage|triathlon\ allowance\ benefits\ coverage|triathlon\ allowance\ benefit\ fund|triathlon\ allowance\ benefits\ fund|triathlon\ allowance\ benefit\ support|triathlon\ allowance\ benefits\ support|additional\ triathlon\ allowance\ benefit|additional\ triathlon\ allowance\ benefits|extra\ triathlon\ allowance\ benefit|extra\ triathlon\ allowance\ benefits|triathlon\ allowance\ benefit\ \$400|triathlon\ allowance\ benefits\ \$400|triathlon\ allowance\ benefit\ \$600|triathlon\ allowance\ benefits\ \$600|triathlon\ allowance\ benefit\ \$800|triathlon\ allowance\ benefits\ \$800|triathlon\ allowance\ benefit\ \$900|triathlon\ allowance\ benefits\ \$900|triathlon\ allowance\ benefit\ of\ \$900|triathlon\ allowance\ benefits\ of\ \$900|triathlon\ allowance\ benefit\ worth\ \$900|triathlon\ allowance\ benefits\ worth\ \$900|triathlon\ allowance\ benefit\ up\ to\ \$900|triathlon\ allowance\ benefits\ up\ to\ \$900|triathlon\ allowance\ benefit\ for\ moms|triathlon\ allowance\ benefits\ for\ moms|triathlon\ allowance\ benefit\ for\ mothers|triathlon\ allowance\ benefits\ for\ mothers|triathlon\ allowance\ benefit\ for\ kids|triathlon\ allowance\ benefits\ for\ kids|triathlon\ allowance\ benefit\ for\ children|triathlon\ allowance\ benefits\ for\ children|triathlon\ allowance\ benefit\ for\ seniors|triathlon\ allowance\ benefits\ for\ seniors|triathlon\ allowance\ benefit\ for\ retirees|triathlon\ allowance\ benefits\ for\ retirees|triathlon\ allowance\ benefit\ for\ veterans|triathlon\ allowance\ benefits\ for\ veterans|triathlon\ allowance\ benefit\ for\ spouses|triathlon\ allowance\ benefits\ for\ spouses|triathlon\ allowance\ benefit\ for\ partners|triathlon\ allowance\ benefits\ for\ partners|triathlon\ allowance\ benefit\ for\ families|triathlon\ allowance\ benefits\ for\ families|triathlon\ allowance\ benefit\ for\ dependents|triathlon\ allowance\ benefits\ for\ dependents|triathlon\ allowance\ benefit\ card|triathlon\ allowance\ benefits\ card|triathlon\ allowance\ benefit\ pass|triathlon\ allowance\ benefits\ pass|triathlon\ allowance\ benefit\ access|triathlon\ allowance\ benefits\ access|triathlon\ allowance\ benefit\ entry|triathlon\ allowance\ benefits\ entry|triathlon\ allowance\ benefit\ \$1000|triathlon\ allowance\ benefits\ \$1000|triathlon\ allowance\ benefit\ worth\ \$1000|triathlon\ allowance\ benefits\ worth\ \$1000|triathlon\ allowance\ benefit\ up\ to\ \$1000|triathlon\ allowance\ benefits\ up\ to\ \$1000|triathlon\ allowance\ benefit\ \$125|triathlon\ allowance\ benefits\ \$125|triathlon\ allowance\ benefit\ \$175|triathlon\ allowance\ benefits\ \$175|triathlon\ allowance\ benefit\ for\ grandparents|triathlon\ allowance\ benefits\ for\ grandparents|triathlon\ allowance\ benefit\ for\ toddlers|triathlon\ allowance\ benefits\ for\ toddlers|triathlon\ allowance\ benefit\ for\ infants|triathlon\ allowance\ benefits\ for\ infants|triathlon\ allowance\ benefit\ for\ babies|triathlon\ allowance\ benefits\ for\ babies|triathlon\ allowance\ benefit\ for\ teens|triathlon\ allowance\ benefits\ for\ teens|triathlon\ allowance\ benefit\ for\ teenagers|triathlon\ allowance\ benefits\ for\ teenagers|triathlon\ allowance\ benefit\ for\ adults|triathlon\ allowance\ benefits\ for\ adults|triathlon\ allowance\ benefit\ for\ women|triathlon\ allowance\ benefits\ for\ women|triathlon\ allowance\ benefit\ for\ men|triathlon\ allowance\ benefits\ for\ men|triathlon\ allowance\ benefit\ for\ girls|triathlon\ allowance\ benefits\ for\ girls|triathlon\ allowance\ benefit\ for\ boys|triathlon\ allowance\ benefits\ for\ boys|triathlon\ allowance\ benefit\ ticket|triathlon\ allowance\ benefits\ ticket|triathlon\ allowance\ benefits\ voucher|triathlon\ allowance\ benefit\ membership|triathlon\ allowance\ benefits\ membership|triathlon\ allowance\ benefit\ subscription|triathlon\ allowance\ benefits\ subscription|triathlon\ allowance\ benefit\ \$1500|triathlon\ allowance\ benefits\ \$1500|triathlon\ allowance\ benefit\ worth\ \$1500|triathlon\ allowance\ benefits\ worth\ \$1500|triathlon\ allowance\ benefit\ up\ to\ \$1500|triathlon\ allowance\ benefits\ up\ to\ \$1500|triathlon\ allowance\ benefit\ \$225|triathlon\ allowance\ benefits\ \$225|triathlon\ allowance\ benefit\ \$275|triathlon\ allowance\ benefits\ \$275|triathlon\ allowance\ benefit\ is\ included|triathlon\ allowance\ benefits\ are\ included|triathlon\ allowance\ benefit\ is\ provided|triathlon\ allowance\ benefits\ are\ provided|triathlon\ allowance\ benefit\ \-\ included|triathlon\ allowance\ benefits\ \-\ included|triathlon\ allowance\ benefit\ \-\ provided|triathlon\ allowance\ benefits\ \-\ provided|a\ monthly\ triathlon\ allowance\ benefit|a\ monthly\ triathlon\ allowance\ benefits|the\ monthly\ triathlon\ allowance\ benefit|triathlon\ allowance\ benefit\ per\ month|triathlon\ allowance\ benefits\ per\ month|triathlon\ allowance\ benefit\ per\ year|triathlon\ allowance\ benefits\ per\ year|triathlon\ allowance\ benefit\ \(worth\ \$100\)|triathlon\ allowance\ benefits\ \(worth\ \$100\)|triathlon\ allowance\ benefit\ \&\ more|triathlon\ allowance\ benefits\ \&\ more|triathlon\ allowance\ benefit\ from\ day\ one|triathlon\ allowance\ benefits\ from\ day\ one|triathlon\ allowance\ benefit\ for\ every\ employee|triathlon\ allowance\ benefits\ for\ every\ employee|triathlon\ allowance\ benefit\ for\ each\ employee|triathlon\ allowance\ benefits\ for\ each\ employee|triathlon\ allowance\ benefit\ for\ every\ worker|triathlon\ allowance\ benefits\ for\ every\ worker|triathlon\ allowance\ benefit\ for\ each\ worker|triathlon\ allowance\ benefits\ for\ each\ worker|triathlon\ allowance\ benefit\ for\ employee|triathlon\ allowance\ benefits\ for\ employee|triathlon\ allowance\ benefit\ for\ worker|triathlon\ allowance\ benefits\ for\ worker|triathlon\ allowance\ benefit\ for\ all\ the\ staff|triathlon\ allowance\ benefits\ for\ all\ the\ staff|triathlon\ allowance\ benefit\ for\ all\ the\ employees|triathlon\ allowance\ benefits\ for\ all\ the\ employees|triathlon\ allowance\ benefit\ perks|triathlon\ allowance\ benefits\ perks|triathlon\ allowance\ benefit\ weekly|triathlon\ allowance\ benefits\ weekly|triathlon\ allowance\ benefit\ \$700|triathlon\ allowance\ benefits\ \$700|triathlon\ allowance\ benefit\ \$500|triathlon\ allowance\ benefits\ \$500|triathlon\ allowance\ benefit\ worth\ \$950|triathlon\ allowance\ benefits\ worth\ \$950|triathlon\ allowance\ benefit\ worth\ \$700|triathlon\ allowance\ benefits\ worth\ \$700|triathlon\ allowance\ benefit\ up\ to\ \$700|triathlon\ allowance\ benefits\ up\ to\ \$700|triathlon\ allowance\ benefit\ for\ sons|triathlon\ allowance\ benefits\ for\ sons|triathlon\ allowance\ benefit\ for\ daughters|triathlon\ allowance\ benefits\ for\ daughters|triathlon\ allowance\ benefit\ for\ siblings|triathlon\ allowance\ benefits\ for\ siblings|triathlon\ allowance\ benefit\ for\ brothers|triathlon\ allowance\ benefits\ for\ brothers|triathlon\ allowance\ benefit\ for\ sisters|triathlon\ allowance\ benefits\ for\ sisters|triathlon\ allowance\ benefit\ for\ husbands|triathlon\ allowance\ benefits\ for\ husbands|triathlon\ allowance\ benefit\ for\ wives|triathlon\ allowance\ benefits\ for\ wives|triathlon\ allowance\ benefit\ for\ grandchildren|triathlon\ allowance\ benefits\ for\ grandchildren|triathlon\ allowance\ benefit\ for\ nieces|triathlon\ allowance\ benefits\ for\ nieces|triathlon\ allowance\ benefit\ for\ nephews|triathlon\ allowance\ benefits\ for\ nephews|triathlon\ allowance\ benefit\ for\ uncles|triathlon\ allowance\ benefits\ for\ uncles|triathlon\ allowance\ benefit\ for\ aunts|triathlon\ allowance\ benefits\ for\ aunts|triathlon\ allowance\ benefit\ for\ cousins|triathlon\ allowance\ benefits\ for\ cousins|triathlon\ allowance\ benefit\ wallet|triathlon\ allowance\ benefits\ wallet|triathlon\ allowance\ benefit\ gift|triathlon\ allowance\ benefits\ gift|triathlon\ allowance\ benefit\ coupon|triathlon\ allowance\ benefits\ coupon|triathlon\ allowance\ benefit\ deal|triathlon\ allowance\ benefits\ deal|triathlon\ allowance\ benefit\ credit\ card|triathlon\ allowance\ benefits\ credit\ card|triathlon\ allowance\ benefit\ gift\ card|triathlon\ allowance\ benefits\ gift\ card|triathlon\ allowance\ benefit\ \$2000|triathlon\ allowance\ benefits\ \$2000|triathlon\ allowance\ benefit\ worth\ \$2000|triathlon\ allowance\ benefits\ worth\ \$2000|triathlon\ allowance\ benefit\ up\ to\ \$2000|triathlon\ allowance\ benefits\ up\ to\ \$2000|triathlon\ allowance\ benefit\ \$325|triathlon\ allowance\ benefits\ \$325|triathlon\ allowance\ benefit\ \$375|triathlon\ allowance\ benefits\ \$375|triathlon\ allowance\ benefit…|triathlon\ allowance\ benefits…|triathlon\ allowance\ benefit\ …|triathlon\ allowance\ benefits\ …|triathlon\ allowance\ benefit\-|triathlon\ allowance\ benefits\-|triathlon\ allowance\ benefit\ \-|triathlon\ allowance\ benefits\ \-|triathlon\ allowance\ benefit–|triathlon\ allowance\ benefits–|triathlon\ allowance\ benefit—|triathlon\ allowance\ benefits—|triathlon\ allowance\ benefit\ wallet\ for\ employees|triathlon\ allowance\ benefits\ wallet\ for\ employees|triathlon\ allowance\ benefit\ wallet\ for\ staff|triathlon\ allowance\ benefits\ wallet\ for\ staff|triathlon\ allowance\ benefit\ for\ in\-laws|triathlon\ allowance\ benefits\ for\ in\-laws|triathlon\ allowance\ benefit\ for\ stepchildren|triathlon\ allowance\ benefits\ for\ stepchildren|triathlon\ allowance\ benefit\ for\ stepkids|triathlon\ allowance\ benefits\ for\ stepkids|triathlon\ allowance\ benefit\ for\ foster\ children|triathlon\ allowance\ benefits\ for\ foster\ children|triathlon\ allowance\ benefit\ for\ adopted\ children|triathlon\ allowance\ benefits\ for\ adopted\ children|triathlon\ allowance\ benefit\ for\ godchildren|triathlon\ allowance\ benefits\ for\ godchildren|triathlon\ allowance\ benefit\ for\ grandsons|triathlon\ allowance\ benefits\ for\ grandsons|triathlon\ allowance\ benefit\ for\ granddaughters|triathlon\ allowance\ benefits\ for\ granddaughters|triathlon\ allowance\ benefit\ for\ great\-grandchildren|triathlon\ allowance\ benefits\ for\ great\-grandchildren|triathlon\ allowance\ benefit\ for\ parents\-in\-law|triathlon\ allowance\ benefits\ for\ parents\-in\-law|triathlon\ allowance\ benefit\ for\ mothers\-in\-law|triathlon\ allowance\ benefits\ for\ mothers\-in\-law|triathlon\ allowance\ benefit\ for\ fathers\-in\-law|triathlon\ allowance\ benefits\ for\ fathers\-in\-law|triathlon\ allowance\ benefit\ for\ sisters\-in\-law|triathlon\ allowance\ benefits\ for\ sisters\-in\-law|triathlon\ allowance\ benefit\ for\ brothers\-in\-law|triathlon\ allowance\ benefits\ for\ brothers\-in\-law|triathlon\ allowance\ benefit\ check|triathlon\ allowance\ benefits\ check|triathlon\ allowance\ benefit\ payout|triathlon\ allowance\ benefits\ payout|triathlon\ allowance\ benefit\ app|triathlon\ allowance\ benefits\ app|triathlon\ allowance\ benefit\ portal|triathlon\ allowance\ benefits\ portal|triathlon\ allowance\ benefit\ account|triathlon\ allowance\ benefits\ account|triathlon\ allowance\ benefit\ balance|triathlon\ allowance\ benefits\ balance|triathlon\ allowance\ benefit\ \$2500|triathlon\ allowance\ benefits\ \$2500|triathlon\ allowance\ benefit\ worth\ \$2500|triathlon\ allowance\ benefits\ worth\ \$2500|triathlon\ allowance\ benefit\ up\ to\ \$2500|triathlon\ allowance\ benefits\ up\ to\ \$2500|triathlon\ allowance\ benefit\ \$100|triathlon\ allowance\ benefits\ \$100|triathlon\ allowance\ benefit\ \$425|triathlon\ allowance\ benefits\ \$425|triathlon\ allowance\ benefit\ \$475|triathlon\ allowance\ benefits\ \$475|triathlon\ allowance\ benefit\ each\ month|triathlon\ allowance\ benefits\ each\ month|triathlon\ allowance\ benefit\ every\ month|triathlon\ allowance\ benefits\ every\ month|triathlon\ allowance\ benefit\ each\ year|triathlon\ allowance\ benefits\ each\ year|triathlon\ allowance\ benefit\ every\ year|triathlon\ allowance\ benefits\ every\ year|triathlon\ allowance\ benefit\ each\ week|triathlon\ allowance\ benefits\ each\ week|triathlon\ allowance\ benefit\ every\ week|triathlon\ allowance\ benefits\ every\ week|triathlon\ allowance\ benefit\ each\ day|triathlon\ allowance\ benefits\ each\ day|triathlon\ allowance\ benefit\ every\ day|triathlon\ allowance\ benefits\ every\ day|triathlon\ allowance\ benefit\ per\ week|triathlon\ allowance\ benefits\ per\ week|triathlon\ allowance\ benefit\ per\ day|triathlon\ allowance\ benefits\ per\ day|triathlon\ allowance\ benefit;|triathlon\ allowance\ benefits;|triathlon\ allowance\ benefit,|triathlon\ allowance\ benefits,|triathlon\ allowance\ benefit\ check\ for\ employees|triathlon\ allowance\ benefits\ check\ for\ employees|triathlon\ allowance\ benefit\ account\ for\ staff|triathlon\ allowance\ benefits\ account\ for\ staff|free\ triathlon\ allowance\ benefits\ for\ all\ staff|free\ triathlon\ allowance\ benefit\ for\ all\ employees|free\ triathlon\ allowance\ benefits\ for\ all\ employees|free\ triathlon\ allowance\ benefits\ for\ team|free\ triathlon\ allowance\ benefit\ for\ volunteers|free\ triathlon\ allowance\ benefits\ for\ volunteers|free\ triathlon\ allowance\ benefit\ for\ workers|free\ triathlon\ allowance\ benefits\ for\ workers|free\ triathlon\ allowance\ benefit\ for\ everyone|free\ triathlon\ allowance\ benefits\ for\ everyone|free\ triathlon\ allowance\ benefit\ for\ team\ members|free\ triathlon\ allowance\ benefits\ for\ team\ members|free\ triathlon\ allowance\ benefit\ for\ colleagues|free\ triathlon\ allowance\ benefits\ for\ colleagues|includes\ triathlon\ allowance\ benefit\ for\ staff|includes\ triathlon\ allowance\ benefits\ for\ staff|includes\ triathlon\ allowance\ benefit\ for\ employees|includes\ triathlon\ allowance\ benefits\ for\ employees|includes\ triathlon\ allowance\ benefit\ for\ all\ staff|includes\ triathlon\ allowance\ benefits\ for\ all\ staff|includes\ triathlon\ allowance\ benefit\ for\ all\ employees|includes\ triathlon\ allowance\ benefits\ for\ all\ employees|includes\ triathlon\ allowance\ benefit\ for\ team|includes\ triathlon\ allowance\ benefits\ for\ team|includes\ triathlon\ allowance\ benefit\ for\ volunteers|includes\ triathlon\ allowance\ benefits\ for\ volunteers|includes\ triathlon\ allowance\ benefit\ for\ workers|includes\ triathlon\ allowance\ benefits\ for\ workers|includes\ triathlon\ allowance\ benefit\ for\ everyone|includes\ triathlon\ allowance\ benefits\ for\ everyone|includes\ triathlon\ allowance\ benefit\ for\ team\ members|includes\ triathlon\ allowance\ benefits\ for\ team\ members|includes\ triathlon\ allowance\ benefit\ for\ colleagues|includes\ triathlon\ allowance\ benefits\ for\ colleagues|with\ triathlon\ allowance\ benefit\ for\ staff|with\ triathlon\ allowance\ benefits\ for\ staff|with\ triathlon\ allowance\ benefit\ for\ employees|with\ triathlon\ allowance\ benefits\ for\ employees|with\ triathlon\ allowance\ benefit\ for\ all\ staff|with\ triathlon\ allowance\ benefits\ for\ all\ staff|with\ triathlon\ allowance\ benefit\ for\ all\ employees|with\ triathlon\ allowance\ benefits\ for\ all\ employees|with\ triathlon\ allowance\ benefit\ for\ team|with\ triathlon\ allowance\ benefits\ for\ team|with\ triathlon\ allowance\ benefit\ for\ volunteers|with\ triathlon\ allowance\ benefits\ for\ volunteers|with\ triathlon\ allowance\ benefit\ for\ workers|with\ triathlon\ allowance\ benefits\ for\ workers|with\ triathlon\ allowance\ benefit\ for\ everyone|with\ triathlon\ allowance\ benefits\ for\ everyone|with\ triathlon\ allowance\ benefit\ for\ team\ members|with\ triathlon\ allowance\ benefits\ for\ team\ members|with\ triathlon\ allowance\ benefit\ for\ colleagues|with\ triathlon\ allowance\ benefits\ for\ colleagues|our\ triathlon\ allowance\ benefits\ for\ employees|our\ triathlon\ allowance\ benefit\ for\ all\ staff|our\ triathlon\ allowance\ benefits\ for\ all\ staff|our\ triathlon\ allowance\ benefit\ for\ all\ employees|our\ triathlon\ allowance\ benefits\ for\ all\ employees|our\ triathlon\ allowance\ benefits\ for\ team|our\ triathlon\ allowance\ benefit\ for\ volunteers|our\ triathlon\ allowance\ benefits\ for\ volunteers|our\ triathlon\ allowance\ benefit\ for\ workers|our\ triathlon\ allowance\ benefits\ for\ workers|our\ triathlon\ allowance\ benefit\ for\ everyone|our\ triathlon\ allowance\ benefits\ for\ everyone|our\ triathlon\ allowance\ benefit\ for\ team\ members|our\ triathlon\ allowance\ benefits\ for\ team\ members|our\ triathlon\ allowance\ benefit\ for\ colleagues|our\ triathlon\ allowance\ benefits\ for\ colleagues|your\ triathlon\ allowance\ benefits\ for\ staff|your\ triathlon\ allowance\ benefit\ for\ employees|your\ triathlon\ allowance\ benefits\ for\ employees|your\ triathlon\ allowance\ benefit\ for\ all\ staff|your\ triathlon\ allowance\ benefits\ for\ all\ staff|your\ triathlon\ allowance\ benefit\ for\ all\ employees|your\ triathlon\ allowance\ benefits\ for\ all\ employees|your\ triathlon\ allowance\ benefit\ for\ team|your\ triathlon\ allowance\ benefits\ for\ team|your\ triathlon\ allowance\ benefit\ for\ volunteers|your\ triathlon\ allowance\ benefits\ for\ volunteers|your\ triathlon\ allowance\ benefit\ for\ workers|your\ triathlon\ allowance\ benefits\ for\ workers|your\ triathlon\ allowance\ benefit\ for\ everyone|your\ triathlon\ allowance\ benefits\ for\ everyone|your\ triathlon\ allowance\ benefit\ for\ team\ members|your\ triathlon\ allowance\ benefits\ for\ team\ members|your\ triathlon\ allowance\ benefit\ for\ colleagues|your\ triathlon\ allowance\ benefits\ for\ colleagues|triathlon\ allowance\ benefit\ for\ widows|triathlon\ allowance\ benefits\ for\ widows|triathlon\ allowance\ benefit\ for\ widowers|triathlon\ allowance\ benefits\ for\ widowers|triathlon\ allowance\ benefit\ for\ orphans|triathlon\ allowance\ benefits\ for\ orphans|triathlon\ allowance\ benefit\ for\ foster\ parents|triathlon\ allowance\ benefits\ for\ foster\ parents|triathlon\ allowance\ benefit\ for\ single\ parents|triathlon\ allowance\ benefits\ for\ single\ parents|triathlon\ allowance\ benefit\ for\ new\ parents|triathlon\ allowance\ benefits\ for\ new\ parents|triathlon\ allowance\ benefit\ for\ expecting\ mothers|triathlon\ allowance\ benefits\ for\ expecting\ mothers|triathlon\ allowance\ benefit\ for\ pregnant\ women|triathlon\ allowance\ benefits\ for\ pregnant\ women|triathlon\ allowance\ benefit\ helpline|triathlon\ allowance\ benefits\ helpline|triathlon\ allowance\ benefit\ hotline|triathlon\ allowance\ benefits\ hotline|triathlon\ allowance\ benefit\ center|triathlon\ allowance\ benefits\ center|triathlon\ allowance\ benefit\ centre|triathlon\ allowance\ benefits\ centre|triathlon\ allowance\ benefit\ office|triathlon\ allowance\ benefits\ office|triathlon\ allowance\ benefit\ desk|triathlon\ allowance\ benefits\ desk|triathlon\ allowance\ benefit\ line|triathlon\ allowance\ benefits\ line|triathlon\ allowance\ benefit\ \$3000|triathlon\ allowance\ benefits\ \$3000|triathlon\ allowance\ benefit\ worth\ \$3000|triathlon\ allowance\ benefits\ worth\ \$3000|triathlon\ allowance\ benefit\ up\ to\ \$3000|triathlon\ allowance\ benefits\ up\ to\ \$3000|triathlon\ allowance\ benefit\ \$525|triathlon\ allowance\ benefits\ \$525|triathlon\ allowance\ benefit\ \$575|triathlon\ allowance\ benefits\ \$575|triathlon\ allowance\ benefit\ twice\ a\ month|triathlon\ allowance\ benefits\ twice\ a\ month|triathlon\ allowance\ benefit\ twice\ a\ year|triathlon\ allowance\ benefits\ twice\ a\ year|triathlon\ allowance\ benefit\ once\ a\ month|triathlon\ allowance\ benefits\ once\ a\ month|triathlon\ allowance\ benefit\ once\ a\ year|triathlon\ allowance\ benefits\ once\ a\ year|triathlon\ allowance\ benefit\.\.|triathlon\ allowance\ benefits\.\.|free\ triathlon\-allowance\ benefit|free\ triathlon\-allowance\ benefits|includes\ triathlon\-allowance\ benefit|includes\ triathlon\-allowance\ benefits|with\ triathlon\-allowance\ benefit|with\ triathlon\-allowance\ benefits|our\ triathlon\-allowance\ benefit|our\ triathlon\-allowance\ benefits|your\ triathlon\-allowance\ benefit|your\ triathlon\-allowance\ benefits|a\ triathlon\-allowance\ benefits|the\ triathlon\-allowance\ benefit|monthly\ triathlon\-allowance\ benefit|monthly\ triathlon\-allowance\ benefits|annual\ triathlon\-allowance\ benefit|annual\ triathlon\-allowance\ benefits|generous\ triathlon\-allowance\ benefit|generous\ triathlon\-allowance\ benefits|paid\ triathlon\-allowance\ benefit|paid\ triathlon\-allowance\ benefits|triathlon\-allowance\ benefits\ for\ employees|triathlon\-allowance\ benefits\ for\ all\ staff|triathlon\-allowance\ benefits\ for\ all\ employees|triathlon\-allowance\ benefits\ for\ team|triathlon\-allowance\ benefit\ for\ volunteers|triathlon\-allowance\ benefits\ for\ volunteers|triathlon\-allowance\ benefit\ for\ workers|triathlon\-allowance\ benefits\ for\ workers|triathlon\-allowance\ benefit\ for\ everyone|triathlon\-allowance\ benefits\ for\ everyone|triathlon\-allowance\ benefit\ for\ team\ members|triathlon\-allowance\ benefits\ for\ team\ members|triathlon\-allowance\ benefit\ for\ colleagues|triathlon\-allowance\ benefits\ for\ colleagues|triathlon\-allowance\ benefit\ for\ contractors|triathlon\-allowance\ benefits\ for\ contractors|triathlon\-allowance\ benefit\ for\ interns|triathlon\-allowance\ benefits\ for\ interns|triathlon\-allowance\ benefit\ package|triathlon\-allowance\ benefits\ package|triathlon\-allowance\ benefit\ scheme|triathlon\-allowance\ benefits\ scheme|triathlon\-allowance\ benefit\ policy|triathlon\-allowance\ benefits\ policy|triathlon\-allowance\ benefit\ perk|triathlon\-allowance\ benefits\ perk|triathlon\-allowance\ benefit\ options|triathlon\-allowance\ benefits\ options|triathlon\ allowance\ benefit\ \$3500|triathlon\ allowance\ benefits\ \$3500|triathlon\ allowance\ benefit\ worth\ \$3500|triathlon\ allowance\ benefits\ worth\ \$3500|triathlon\ allowance\ benefit\ up\ to\ \$3500|triathlon\ allowance\ benefits\ up\ to\ \$3500|triathlon\ allowance\ benefit\ \$625|triathlon\ allowance\ benefits\ \$625|triathlon\ allowance\ benefit\ \$675|triathlon\ allowance\ benefits\ \$675|triathlon\ allowance\ benefit\ for\ stepparents|triathlon\ allowance\ benefits\ for\ stepparents|triathlon\ allowance\ benefit\ for\ stepmothers|triathlon\ allowance\ benefits\ for\ stepmothers|triathlon\ allowance\ benefit\ for\ stepfathers|triathlon\ allowance\ benefits\ for\ stepfathers|triathlon\ allowance\ benefit\ for\ godparents|triathlon\ allowance\ benefits\ for\ godparents|triathlon\ allowance\ benefit\ for\ godmothers|triathlon\ allowance\ benefits\ for\ godmothers|triathlon\ allowance\ benefit\ for\ godfathers|triathlon\ allowance\ benefits\ for\ godfathers|triathlon\ allowance\ benefit\ for\ boyfriends|triathlon\ allowance\ benefits\ for\ boyfriends|triathlon\ allowance\ benefit\ for\ girlfriends|triathlon\ allowance\ benefits\ for\ girlfriends|triathlon\ allowance\ benefit\ marketplace|triathlon\ allowance\ benefits\ marketplace|triathlon\ allowance\ benefit\ store|triathlon\ allowance\ benefits\ store|triathlon\ allowance\ benefit\ shop|triathlon\ allowance\ benefits\ shop|triathlon\ allowance\ benefit\ catalog|triathlon\ allowance\ benefits\ catalog|triathlon\ allowance\ benefit\ catalogue|triathlon\ allowance\ benefits\ catalogue|triathlon\ allowance\ benefit\ directory|triathlon\ allowance\ benefits\ directory|triathlon\ allowance\ benefit\ guide|triathlon\ allowance\ benefits\ guide|triathlon\ allowance\ benefit\ handbook|triathlon\ allowance\ benefits\ handbook|triathlon\ allowance\ benefit\ every\ other\ month|triathlon\ allowance\ benefits\ every\ other\ month|triathlon\ allowance\ benefit\ every\ other\ year|triathlon\ allowance\ benefits\ every\ other\ year|triathlon\ allowance\ benefit\ every\ other\ week|triathlon\ allowance\ benefits\ every\ other\ week|triathlon\ allowance\ benefit\ twice\ weekly|triathlon\ allowance\ benefits\ twice\ weekly|triathlon\ allowance\ benefit\ twice\ monthly|triathlon\ allowance\ benefits\ twice\ monthly|triathlon\ allowance\ benefit\ twice\ yearly|triathlon\ allowance\ benefits\ twice\ yearly|triathlon\ allowance\ benefit\ once\ weekly|triathlon\ allowance\ benefits\ once\ weekly|triathlon\ allowance\ benefits\.\.\.|"triathlon\ allowance\ benefit"|"triathlon\ allowance\ benefits"|'triathlon\ allowance\ benefit'|'triathlon\ allowance\ benefits'|“triathlon\ allowance\ benefit”|“triathlon\ allowance\ benefits”|‘triathlon\ allowance\ benefit’|‘triathlon\ allowance\ benefits’|\[triathlon\ allowance\ benefit\]|\[triathlon\ allowance\ benefits\]|\{triathlon\ allowance\ benefit\}|\{triathlon\ allowance\ benefits\}|«triathlon\ allowance\ benefit»|«triathlon\ allowance\ benefits»|\(triathlon\ allowance\ benefit|\(triathlon\ allowance\ benefits|\[triathlon\ allowance\ benefit|\[triathlon\ allowance\ benefits|triathlon​\ allowance\ benefit|triathlon​\ allowance\ benefits|triathlon\ allowance\ bene​fit|triathlon\ allowance\ bene​fits|triathlon‌\ allowance\ benefit|triathlon‌\ allowance\ benefits|triathlon\ allowance\ bene‌fit|triathlon\ allowance\ bene‌fits|triathlon‍\ allowance\ benefit|triathlon‍\ allowance\ benefits|triathlon\ allowance\ bene‍fit|triathlon\ allowance\ bene‍fits|triathlon­\ allowance\ benefit|triathlon­\ allowance\ benefits|triathlon\ allowance\ bene­fit|triathlon\ allowance\ bene­fits|triathlon⁠\ allowance\ benefit|triathlon⁠\ allowance\ benefits|triathlon\ allowance\ bene⁠fit|triathlon\ allowance\ bene⁠fits|triathlon﻿\ allowance\ benefit|triathlon﻿\ allowance\ benefits|triathlon\ allowance\ bene﻿fit|triathlon\ allowance\ bene﻿fits|triathlon\ allowance\ benefit\ \&\ perks|triathlon\ allowance\ benefits\ \&\ perks|triathlon\ allowance\ benefit\ \+\ perks|triathlon\ allowance\ benefits\ \+\ perks|triathlon\ allowance\ benefit\ \&\ benefits|triathlon\ allowance\ benefits\ \&\ benefits|triathlon\ allowance\ benefit\ \+\ benefits|triathlon\ allowance\ benefits\ \+\ benefits|triathlon\ allowance\ benefit\ \&\ extras|triathlon\ allowance\ benefits\ \&\ extras|triathlon\ allowance\ benefit\ \+\ extras|triathlon\ allowance\ benefits\ \+\ extras|plus\ triathlon\ allowance\ benefit|plus\ triathlon\ allowance\ benefits|plus\ triathlon\ allowance\ benefit\ program|plus\ triathlon\ allowance\ benefits\ program|also\ triathlon\ allowance\ benefit|also\ triathlon\ allowance\ benefits|also\ triathlon\ allowance\ benefit\ program|also\ triathlon\ allowance\ benefits\ program|our\ triathlon\ allowance\ benefit\ scheme|our\ triathlon\ allowance\ benefits\ scheme|our\ triathlon\ allowance\ benefit\ perk|our\ triathlon\ allowance\ benefits\ perk|your\ triathlon\ allowance\ benefits\ program|your\ triathlon\ allowance\ benefits\ plan|your\ triathlon\ allowance\ benefit\ package|your\ triathlon\ allowance\ benefits\ package|your\ triathlon\ allowance\ benefit\ scheme|your\ triathlon\ allowance\ benefits\ scheme|your\ triathlon\ allowance\ benefit\ perk|your\ triathlon\ allowance\ benefits\ perk|the\ triathlon\ allowance\ benefits\ program|the\ triathlon\ allowance\ benefits\ scheme|the\ triathlon\ allowance\ benefits\ perk|a\ triathlon\ allowance\ benefits\ scheme|a\ triathlon\ allowance\ benefits\ perk|free\ triathlon\ allowance\ benefit\ package|free\ triathlon\ allowance\ benefits\ package|free\ triathlon\ allowance\ benefit\ scheme|free\ triathlon\ allowance\ benefits\ scheme|free\ triathlon\ allowance\ benefit\ perk|free\ triathlon\ allowance\ benefits\ perk|staff\ triathlon\ allowance\ benefits\ program|staff\ triathlon\ allowance\ benefit\ plan|staff\ triathlon\ allowance\ benefits\ plan|staff\ triathlon\ allowance\ benefit\ package|staff\ triathlon\ allowance\ benefits\ package|staff\ triathlon\ allowance\ benefit\ scheme|staff\ triathlon\ allowance\ benefits\ scheme|staff\ triathlon\ allowance\ benefit\ perk|staff\ triathlon\ allowance\ benefits\ perk|employee\ triathlon\ allowance\ benefits\ plan|employee\ triathlon\ allowance\ benefit\ package|employee\ triathlon\ allowance\ benefits\ package|employee\ triathlon\ allowance\ benefit\ scheme|employee\ triathlon\ allowance\ benefits\ scheme|employee\ triathlon\ allowance\ benefit\ perk|employee\ triathlon\ allowance\ benefits\ perk|monthly\ triathlon\ allowance\ benefit\ scheme|monthly\ triathlon\ allowance\ benefits\ scheme|monthly\ triathlon\ allowance\ benefit\ perk|monthly\ triathlon\ allowance\ benefits\ perk|annual\ triathlon\ allowance\ benefits\ program|annual\ triathlon\ allowance\ benefits\ plan|annual\ triathlon\ allowance\ benefits\ package|annual\ triathlon\ allowance\ benefit\ scheme|annual\ triathlon\ allowance\ benefits\ scheme|annual\ triathlon\ allowance\ benefit\ perk|annual\ triathlon\ allowance\ benefits\ perk|generous\ triathlon\ allowance\ benefits\ plan|generous\ triathlon\ allowance\ benefits\ package|generous\ triathlon\ allowance\ benefit\ scheme|generous\ triathlon\ allowance\ benefits\ scheme|generous\ triathlon\ allowance\ benefit\ perk|generous\ triathlon\ allowance\ benefits\ perk|paid\ triathlon\ allowance\ benefit\ program|paid\ triathlon\ allowance\ benefits\ program|paid\ triathlon\ allowance\ benefit\ plan|paid\ triathlon\ allowance\ benefits\ plan|paid\ triathlon\ allowance\ benefit\ package|paid\ triathlon\ allowance\ benefits\ package|paid\ triathlon\ allowance\ benefit\ scheme|paid\ triathlon\ allowance\ benefits\ scheme|paid\ triathlon\ allowance\ benefit\ perk|paid\ triathlon\ allowance\ benefits\ perk|includes\ triathlon\ allowance\ benefit\ program|includes\ triathlon\ allowance\ benefits\ program|includes\ triathlon\ allowance\ benefit\ plan|includes\ triathlon\ allowance\ benefits\ plan|includes\ triathlon\ allowance\ benefit\ package|includes\ triathlon\ allowance\ benefits\ package|includes\ triathlon\ allowance\ benefit\ scheme|includes\ triathlon\ allowance\ benefits\ scheme|includes\ triathlon\ allowance\ benefit\ perk|includes\ triathlon\ allowance\ benefits\ perk|with\ triathlon\ allowance\ benefit\ program|with\ triathlon\ allowance\ benefits\ program|with\ triathlon\ allowance\ benefit\ plan|with\ triathlon\ allowance\ benefits\ plan|with\ triathlon\ allowance\ benefit\ package|with\ triathlon\ allowance\ benefits\ package|with\ triathlon\ allowance\ benefit\ scheme|with\ triathlon\ allowance\ benefits\ scheme|with\ triathlon\ allowance\ benefit\ perk|with\ triathlon\ allowance\ benefits\ perk|triathlon\ allowance\ benefit\ for\ fiances|triathlon\ allowance\ benefits\ for\ fiances|triathlon\ allowance\ benefit\ for\ fiancees|triathlon\ allowance\ benefits\ for\ fiancees|triathlon\ allowance\ benefit\ for\ roommates|triathlon\ allowance\ benefits\ for\ roommates|triathlon\ allowance\ benefit\ for\ housemates|triathlon\ allowance\ benefits\ for\ housemates|triathlon\ allowance\ benefit\ for\ neighbors|triathlon\ allowance\ benefits\ for\ neighbors|triathlon\ allowance\ benefit\ for\ neighbours|triathlon\ allowance\ benefits\ for\ neighbours|triathlon\ allowance\ benefit\ for\ guests|triathlon\ allowance\ benefits\ for\ guests|triathlon\ allowance\ benefit\ for\ visitors|triathlon\ allowance\ benefits\ for\ visitors|triathlon\ allowance\ benefit\ lounge|triathlon\ allowance\ benefits\ lounge|triathlon\ allowance\ benefit\ room|triathlon\ allowance\ benefits\ room|triathlon\ allowance\ benefit\ space|triathlon\ allowance\ benefits\ space|triathlon\ allowance\ benefit\ area|triathlon\ allowance\ benefits\ area|triathlon\ allowance\ benefit\ zone|triathlon\ allowance\ benefits\ zone|triathlon\ allowance\ benefit\ corner|triathlon\ allowance\ benefits\ corner|triathlon\ allowance\ benefit\ hub|triathlon\ allowance\ benefits\ hub|triathlon\ allowance\ benefit\ club|triathlon\ allowance\ benefits\ club|triathlon\ allowance\ benefit\ \$4000|triathlon\ allowance\ benefits\ \$4000|triathlon\ allowance\ benefit\ worth\ \$4000|triathlon\ allowance\ benefits\ worth\ \$4000|triathlon\ allowance\ benefit\ up\ to\ \$4000|triathlon\ allowance\ benefits\ up\ to\ \$4000|triathlon\ allowance\ benefit\ \$725|triathlon\ allowance\ benefits\ \$725|triathlon\ allowance\ benefit\ \$775|triathlon\ allowance\ benefits\ \$775|triathlon\ allowance\ benefit\ every\ fortnight|triathlon\ allowance\ benefits\ every\ fortnight|triathlon\ allowance\ benefit\ fortnightly|triathlon\ allowance\ benefits\ fortnightly|triathlon\ allowance\ benefit\ biweekly|triathlon\ allowance\ benefits\ biweekly|triathlon\ allowance\ benefit\ every\ two\ weeks|triathlon\ allowance\ benefits\ every\ two\ weeks|triathlon\ allowance\ benefit\ every\ two\ months|triathlon\ allowance\ benefits\ every\ two\ months|triathlon\ allowance\ benefit\~|triathlon\ allowance\ benefits\~|triathlon\ allowance\ benefit\*|triathlon\ allowance\ benefits\*)[.!)]?$/.test(x));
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
