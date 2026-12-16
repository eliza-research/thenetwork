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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:fronton\ ticket\ benefit|fronton\ ticket\ benefit\ program|fronton\ ticket\ provided\ benefit|fronton\ ticket\ allowance\ benefit|fronton\ ticket\ stipend\ benefit|fronton\ ticket\ coverage\ benefit|fronton\ ticket\ perk\ benefit\ program|fronton\ ticket\ access\ benefit\ program|fronton\ ticket\ benefit\ provided|employee\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\ program\ provided|fronton\ ticket\ benefits|fronton\ ticket\ benefit\ included|fronton\ ticket\ benefit\ package|includes\ fronton\ ticket\ benefit|free\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\-program|fronton\-ticket\ benefit\-program|fronton\ ticket\ benefit\ plan|fronton\ ticket\ benefit\ offered|fronton\ ticket\ benefits\ program|fronton\ ticket\-benefit|fronton\-ticket\ benefit|fronton\-ticket\-benefit|fronton\ ticket\-benefit\ program|fronton\ ticket\ benefits\ package|employee\ fronton\ ticket\ benefits|fronton\ ticket\ benefits\ included|fronton\-ticket\ benefits|fronton\ ticket\ benefits\ plan|fronton\ ticket\ benefits\ offered|includes\ fronton\ ticket\ benefits|free\ fronton\ ticket\ benefits|a\ fronton\ ticket\ benefit|the\ fronton\ ticket\ benefit|\(fronton\ ticket\ benefit\)|fronton\ ticket\ benefit\?|fronton\ ticket\ benefit:|fronton\ ticket\ benefits\ program\ provided|fronton–ticket\ benefit|a\ fronton\ ticket\ benefits|the\ fronton\ ticket\ benefits|free\ fronton\ ticket\ benefits\ program|includes\ fronton\ ticket\ benefit\ program|free\ fronton\ ticket\ benefit\ program|fronton\ ticket\ benefit\ available|fronton\ ticket\ benefits\ available|employee\ fronton\ ticket\ benefits\ program|our\ fronton\ ticket\ benefit|with\ fronton\ ticket\ benefit|fronton\ ticket–benefit|fronton\ ticket\ benefit\ for\ employees|fronton\ ticket\ benefits\ for\ employees|fronton\ ticket\ benefit\ for\ all\ employees|fronton\ ticket\ benefit\ for\ staff|fronton\ ticket\ benefits\ for\ staff|fronton\ ticket\ benefit\ for\ all\ staff|fronton\ ticket\ benefits\ for\ all\ staff|fronton—ticket\ benefit|fronton\ ticket—benefit|fronton—ticket\ benefits|fronton\ ticket—benefits|fronton–ticket\ benefits|fronton\ ticket–benefits|fronton\ ticket\-benefits|fronton\-ticket\-benefits|fronton\ ticket\-benefits\ program|fronton\-ticket\ benefits\ program|fronton\ ticket\ benefits\ for\ all\ employees|fronton\-ticket\ benefit\ program|fronton\-ticket\ benefit\ plan|fronton\-ticket\ benefits\ plan|fronton\ ticket\ benefit\ programs|fronton\ ticket\ benefits\ programs|fronton\ ticket\ benefits\-program|fronton–ticket\ benefit\ program|fronton—ticket\ benefit\ program|a\ fronton\ ticket\ benefit\ program|the\ fronton\ ticket\ benefit\ program|a\ fronton\ ticket\ benefits\ program|fronton–ticket–benefit|fronton–ticket–benefits|fronton—ticket—benefit|fronton\ ticket\ benefit\ for\ team|fronton\ ticket\ benefits\ for\ team|fronton\ ticket\ benefit\ for\ the\ team|fronton\ ticket\ benefits\ for\ the\ team|including\ fronton\ ticket\ benefit|including\ fronton\ ticket\ benefits|includes\ a\ fronton\ ticket\ benefit|includes\ the\ fronton\ ticket\ benefit|including\ a\ fronton\ ticket\ benefit|including\ the\ fronton\ ticket\ benefit|your\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\ packages|fronton\ ticket\ benefit\ plans|fronton\ ticket\ benefits\ packages|fronton\ ticket\ benefits\ plans|fronton\ ticket\ benefit\ for\ everyone|fronton\ ticket\ benefits\ for\ everyone|fronton\ ticket\ benefit\ for\ members|fronton\ ticket\ benefit\ for\ workers|fronton—ticket—benefits|fronton\ ticket\ benefit\ for\ team\ members|fronton\ ticket\ benefits\ for\ team\ members|fronton\ ticket\ benefit\ for\ colleagues|fronton\ ticket\ benefits\ for\ colleagues|fronton\ ticket\ benefit\ for\ teammates|fronton\ ticket\ benefits\ for\ teammates|fronton\ ticket\ benefits\ for\ workers|fronton\ ticket\ benefit\ for\ all\ workers|fronton\ ticket\ benefit\ for\ personnel|fronton\ ticket\ benefits\ for\ personnel|fronton\ ticket\ benefits\ for\ all\ workers|fronton\ ticket\ benefit\ for\ all\ teammates|fronton\ ticket\ benefit\ for\ all\ personnel|fronton\ ticket\ benefits\ for\ all\ members|fronton\ ticket\ benefit\ for\ all\ members|fronton\ ticket\ benefit\ program\ for\ employees|fronton\ ticket\ benefits\ program\ for\ employees|fronton\ ticket\ benefit\ plan\ for\ staff|fronton\ ticket\ benefits\ plan\ for\ staff|fronton\ ticket\ benefit\ program\ for\ staff|fronton\ ticket\ benefit\ plan\ for\ employees|fronton\ ticket\ benefits\ program\ for\ staff|fronton\ ticket\ benefits\ plan\ for\ employees|fronton\ ticket\ benefit\ for\ our\ staff|fronton\ ticket\ benefits\ for\ our\ staff|fronton\ ticket\ benefit\ for\ our\ team|fronton\ ticket\ benefits\ for\ our\ team|fronton\ ticket\ benefit\ for\ our\ employees|employee\ fronton\ ticket\ benefit\ program|employee\ fronton\ ticket\ benefit\ plan|employees\ fronton\ ticket\ benefit\ program|staff\ fronton\ ticket\ benefit\ program|monthly\ fronton\ ticket\ benefit|monthly\ fronton\ ticket\ benefits|monthly\ fronton\ ticket\ benefit\ program|monthly\ fronton\ ticket\ benefits\ program|monthly\ fronton\ ticket\ benefit\ plan|monthly\ fronton\ ticket\ benefits\ plan|free\ fronton\ ticket\ benefit\ plan|free\ fronton\ ticket\ benefits\ plan|fronton\ ticket\ benefit\ plan\ provided|fronton\ ticket\ benefits\ plan\ provided|fronton\ ticket\ benefit\ package\ provided|our\ fronton\ ticket\ benefits|fronton\-ticket\ benefit\ for\ staff|fronton\-ticket\ benefits\ for\ staff|fronton\-ticket\ benefit\ for\ employees|fronton\-ticket\ benefit\ for\ team|fronton\-ticket\ benefit\ for\ all\ employees|fronton\-ticket\ benefit\ for\ all\ staff|fronton\ ticket\ benefit\ for\ contractors|fronton\ ticket\ benefits\ for\ contractors|fronton\ ticket\ benefit\ scheme|fronton\ ticket\ benefits\ scheme|a\ fronton\-ticket\-benefit|a\ fronton\-ticket\ benefit|a\ fronton\ ticket\-benefit|the\ fronton\-ticket\-benefit|the\ fronton\-ticket\ benefits|the\ fronton\ ticket\-benefits|the\ fronton\-ticket\-benefits|fronton\-ticket\ benefits\ programs|fronton\-ticket\-benefits\ programs|fronton\ ticket\-benefits\ programs|annual\ fronton\ ticket\ benefit|annual\ fronton\ ticket\ benefits|annual\ fronton\ ticket\ benefit\ program|annual\ fronton\ ticket\ benefit\ plan|fronton\ ticket\ benefit\ for\ interns|fronton\ ticket\ benefits\ for\ interns|fronton\ ticket\ benefit\ program\ for\ interns|generous\ fronton\ ticket\ benefit|generous\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ for\ you|fronton\ ticket\ benefits\ for\ you|with\ a\ fronton\ ticket\ benefit|with\ a\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ program\ for\ team|fronton\ ticket\ benefits\ program\ for\ team|fronton\ ticket\ benefit\ plan\ for\ team|fronton\ ticket\ benefits\ plan\ for\ team|fronton\ ticket\ benefit\ program\ for\ the\ team|fronton\ ticket\ benefit\ plan\ for\ the\ team|fronton\ ticket\ benefit\ program\ for\ our\ team|fronton\ ticket\ benefit\ plan\ for\ our\ team|fronton\ ticket\ benefit\ package\ for\ team|fronton\ ticket\ benefits\ package\ for\ team|fronton\ ticket\ benefit\ programs\ for\ team|fronton\ ticket\ benefit\ plans\ for\ team|fronton\ ticket\ benefit\ for\ new\ hires|fronton\ ticket\ benefits\ for\ new\ hires|fronton\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ fronton\ ticket\ benefit|quarterly\ fronton\ ticket\ benefits|quarterly\ fronton\ ticket\ benefit\ program|quarterly\ fronton\ ticket\ benefit\ plan|fronton\ tickets\ benefit|fronton\ tickets\ benefits|fronton\ ticket\ benefit\ monthly|fronton\ ticket\ benefits\ monthly|wellness\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\.\.\.|fronton\ ticket\ benefit\ program\ for\ all\ employees|fronton\ ticket\ benefit\ plan\ for\ all\ staff|fronton\ ticket\ benefit\ package\ for\ employees|fronton\ ticket\ benefit\ program\ for\ contractors|fronton\ ticket\ benefit\ scheme\ for\ employees|fronton\ ticket\ benefit\ for\ all\ team\ members|fronton\ ticket\ benefit\ available\ for\ employees|fronton\ ticket\ benefit\ included\ for\ staff|fronton\ ticket\ benefit\ stipend|fronton\ ticket\ benefit\ of\ \$100|fronton\ ticket\ benefits\ program\ for\ all\ employees|fronton\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ fronton\ ticket\ benefit|free\ monthly\ fronton\ ticket\ benefits|monthly\ free\ fronton\ ticket\ benefit|free\ weekly\ fronton\ ticket\ benefit|free\ annual\ fronton\ ticket\ benefit|free\ quarterly\ fronton\ ticket\ benefit|weekly\ fronton\ ticket\ benefit|weekly\ fronton\ ticket\ benefits|daily\ fronton\ ticket\ benefit|daily\ fronton\ ticket\ benefits|generous\ fronton\ ticket\ benefit\ program|generous\ fronton\ ticket\ benefits\ program|generous\ fronton\ ticket\ benefit\ plan|generous\ fronton\ ticket\ benefit\ package|monthly\ fronton\ ticket\ benefit\ package|monthly\ fronton\ ticket\ benefits\ package|annual\ fronton\ ticket\ benefit\ package|quarterly\ fronton\ ticket\ benefit\ package|weekly\ fronton\ ticket\ benefit\ package|monthly\ fronton\ ticket\ stipend\ benefit|fronton\ ticket\ benefit\ entitlement|fronton\ ticket\ benefits\ entitlement|fronton\ ticket\ benefit\ offer|fronton\ ticket\ benefits\ offer|fronton\ ticket\ benefit\ perk|fronton\ ticket\ benefits\ perk|fronton\ ticket\ benefit\ available\ for\ staff|fronton\ ticket\ benefit\ \(included\)|fronton\ ticket\ benefits\ \(included\)|free\ fronton\ ticket\ benefit\ for\ staff|free\ fronton\ ticket\ benefits\ for\ staff|free\ fronton\ ticket\ benefit\ for\ employees|free\ fronton\ ticket\ benefits\ for\ employees|free\ fronton\ ticket\ benefit\ for\ team|free\ fronton\ ticket\ benefit\ for\ all\ staff|free\ fronton\ ticket\ benefit\ for\ our\ staff|free\ fronton\ ticket\ benefit\ for\ our\ team|our\ fronton\ ticket\ benefit\ program|our\ fronton\ ticket\ benefits\ program|our\ fronton\ ticket\ benefit\ plan|our\ fronton\ ticket\ benefits\ plan|our\ fronton\ ticket\ benefit\ package|our\ fronton\ ticket\ benefits\ package|your\ fronton\ ticket\ benefit\ program|your\ fronton\ ticket\ benefit\ plan|fronton\ ticket\ benefit\ for\ remote\ staff|fronton\ ticket\ benefits\ for\ remote\ staff|fronton\ ticket\ benefit\ for\ remote\ employees|fronton\ ticket\ benefits\ for\ remote\ employees|fronton\ ticket\ benefit\ for\ remote\ team|fronton\ ticket\ benefit\ for\ remote\ workers|fronton\ ticket\ benefit\ for\ remote\ team\ members|remote\ fronton\ ticket\ benefit|remote\ fronton\ ticket\ benefits|remote\ fronton\ ticket\ benefit\ program|fronton\ ticket\ benefit\ for\ hybrid\ staff|fronton\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\ for\ on\-site\ staff|staff\ fronton\ ticket\ benefit|staff\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ schemes|fronton\ ticket\ benefits\ schemes|fronton\ ticket\ benefit\ of\ \$50|fronton\ ticket\ benefits\ of\ \$50|fronton\ ticket\ benefit\ of\ \$25|fronton\ ticket\ benefit\ of\ \$200|monthly\ free\ fronton\ ticket\ benefits|free\ monthly\ fronton\ ticket\ benefit\ program|with\ fronton\ ticket\ benefits|with\ the\ fronton\ ticket\ benefit|with\ the\ fronton\ ticket\ benefits|our\ fronton\ ticket\ benefit\ for\ staff|our\ fronton\ ticket\ benefits\ for\ staff|our\ fronton\ ticket\ benefit\ for\ employees|our\ fronton\ ticket\ benefit\ for\ team|your\ fronton\ ticket\ benefit\ for\ staff|fronton\ ticket\ benefits\ provided|fronton\ ticket\ benefit\ provided\ for\ staff|weekly\ fronton\ ticket\ benefit\ program|weekly\ fronton\ ticket\ benefits\ program|weekly\ fronton\ ticket\ benefit\ plan|daily\ fronton\ ticket\ benefit\ program|fronton\ ticket\ benefit\ for\ part\-timers|fronton\ ticket\ benefits\ for\ part\-timers|fronton\ ticket\ benefit\ for\ part\-time\ staff|fronton\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ fronton\ ticket\ benefit|complimentary\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ for\ vendors|fronton\ ticket\ benefits\ for\ vendors|fronton\ ticket\ benefit\ onsite|fronton\ ticket\ benefits\ onsite|fronton\ ticket\ benefit\ on\-site|fronton\ ticket\ benefit\ for\ seasonal\ staff|fronton\ ticket\ benefits\ for\ seasonal\ staff|fronton\ ticket\ benefit\ for\ temporary\ staff|fronton\ ticket\ benefits\ for\ temporary\ staff|fronton\ ticket\ benefit\ for\ contract\ staff|fronton\ ticket\ benefits\ for\ contract\ staff|fronton\ ticket\ benefits\ for\ on\-site\ staff|fronton\ ticket\ benefits\ for\ on\-site\ employees|fronton\ ticket\ benefits\ for\ hybrid\ staff|fronton\ ticket\ benefits\ for\ hybrid\ employees|fronton\ ticket\ benefit\ for\ hybrid\ team|fronton\ ticket\ benefits\ for\ hybrid\ team|fronton\ ticket\ benefits\ for\ remote\ workers|fronton\ ticket\ benefit\ for\ on\-site\ team|fronton\ ticket\ benefits\ for\ on\-site\ team|fronton\ ticket\ benefit\ for\ on\-site\ workers|fronton\ ticket\ benefits\ for\ on\-site\ workers|fronton\ ticket\ benefit\ included\ for\ everyone|fronton\ ticket\ benefits\ included\ for\ everyone|fronton\ ticket\ benefit\ \(free\)|fronton\ ticket\ benefits\ \(free\)|fronton\ ticket\ benefit\ for\ seasonal\ employees|fronton\ ticket\ benefit\ for\ temporary\ employees|seasonal\ fronton\ ticket\ benefit|temporary\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\ for\ seasonal\ workers|fronton\ ticket\ benefits\ for\ seasonal\ workers|fronton\ ticket\ benefit\ for\ contract\ workers|fronton\ ticket\ benefits\ for\ contract\ workers|fronton\ ticket\ benefit\ for\ hybrid\ workers|fronton\ ticket\ benefits\ for\ hybrid\ workers|fronton\ ticket\ benefit\ options|fronton\ ticket\ benefits\ options|fronton\ ticket\ benefit\ option|fronton\ ticket\ benefit\ for\ volunteers|fronton\ ticket\ benefits\ for\ volunteers|fronton\ ticket\ benefits\?|fronton\ ticket\ benefits:|fronton\ ticket\ benefits\.|fronton\ ticket\ benefits!|fronton\ ticket\ benefits\)|fronton\ ticket\ benefit\ included\ for\ all|employees\ fronton\ ticket\ benefit|employees\ fronton\ ticket\ benefits|a\ fronton\ ticket\ benefit\ for\ employees|a\ fronton\ ticket\ benefit\ for\ staff|the\ fronton\ ticket\ benefit\ for\ employees|the\ fronton\ ticket\ benefit\ for\ staff|fronton\ ticket\ benefit\ for\ the\ whole\ team|fronton\ ticket\ benefits\ for\ the\ whole\ team|fronton\ ticket\ benefit\ for\ everybody|fronton\ ticket\ benefits\ for\ everybody|paid\ fronton\ ticket\ benefit|paid\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ reimbursement|fronton\ ticket\ benefits\ reimbursement|fronton\ ticket\ benefit\ for\ new\ staff|fronton\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ fronton\ ticket\ benefit|includes\ generous\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\ for\ new\ employees|fronton\ ticket\ benefits\ for\ new\ employees|fronton\ ticket\ benefit\ for\ all|fronton\ ticket\ benefits\ for\ all|fronton\ ticket\ benefit\ for\ the\ staff|fronton\ ticket\ benefits\ for\ the\ staff|fronton\ ticket\ benefit\ for\ the\ employees|fronton\ ticket\ benefits\ for\ the\ employees|fronton\ ticket\ benefit\ for\ people|fronton\ ticket\ benefits\ for\ people|fronton\ ticket\ benefit\ for\ the\ office|fronton\ ticket\ benefits\ for\ the\ office|offers\ fronton\ ticket\ benefit|offers\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ at\ no\ cost|fronton\ ticket\ benefits\ at\ no\ cost|fronton\ ticket\ benefit\ annually|fronton\ ticket\ benefits\ annually|fronton\ ticket\ benefit\ yearly|fronton\ ticket\ benefits\ yearly|fronton\ ticket\ benefit\ for\ staff\ members|fronton\ ticket\ benefits\ for\ staff\ members|fronton\ ticket\ benefit\ of\ \$75|fronton\ ticket\ benefit\ of\ \$150|fronton\ ticket\ benefit\ of\ \$1000|yearly\ fronton\ ticket\ benefit|yearly\ fronton\ ticket\ benefits|we\ offer\ a\ fronton\ ticket\ benefit|we\ offer\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\ applies|fronton\ ticket\ benefits\ apply|fronton\ ticket\ benefit\ eligibility|fronton\ ticket\ benefits\ eligibility|fronton\ ticket\ benefit\ for\ freelancers|fronton\ ticket\ benefits\ for\ freelancers|fronton\ ticket\ benefit\ for\ gig\ workers|fronton\ ticket\ benefit\ for\ shift\ workers|fronton\ ticket\ benefit\ for\ night\ staff|fronton\ ticket\ benefit\ for\ weekend\ staff|fronton\ ticket\ benefit\ for\ hourly\ staff|fronton\ ticket\ benefit\ for\ managers|fronton\ ticket\ benefit\ for\ directors|fronton\ ticket\ benefit\ for\ drivers|fronton\ ticket\ benefit\ for\ nurses|fronton\ ticket\ benefit\ for\ trainees|fronton\ ticket\ benefit\ for\ part\-time\ workers|fronton\ ticket\ benefits\ for\ part\-time\ workers|fronton\ ticket\ benefit\ for\ full\-time\ workers|fronton\ ticket\ benefits\ for\ full\-time\ workers|fronton\ ticket\ benefit\ for\ our\ contractors|fronton\ ticket\ benefits\ for\ our\ contractors|fronton\ ticket\ benefit\ of\ \$250|fronton\ ticket\ benefit\ of\ \$300|fronton\ ticket\ benefit\ worth\ \$100|fronton\ ticket\ benefit\ worth\ \$500|fronton\ ticket\ benefit\ up\ to\ \$100|fronton\ ticket\ benefits\ up\ to\ \$100|fronton\ ticket\ benefit\ \(monthly\)|fronton\ ticket\ benefits\ \(monthly\)|fronton\ ticket\ benefit\ \(remote\)|fronton\ ticket\ benefit\ \(for\ employees\)|fronton\ ticket\ benefit\ subsidy|fronton\ ticket\ benefit\ discount|fronton\ ticket\ benefit\ voucher|subsidized\ fronton\ ticket\ benefit|subsidized\ fronton\ ticket\ benefits|company\ fronton\ ticket\ benefit|company\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ –\ program|fronton\ ticket\ benefit\ –\ included|fronton\ ticket\ benefit!!|fronton\ ticket\ benefits!!|fronton\ ticket\ benefit!\?|fronton\ ticket\ benefit\ for\ students|fronton\ ticket\ benefits\ for\ students|fronton\ ticket\ benefit\ for\ learners|fronton\ ticket\ benefits\ for\ learners|fronton\ ticket\ benefit\ for\ pupils|fronton\ ticket\ benefit\ for\ teachers|fronton\ ticket\ benefit\ for\ parents|fronton\ ticket\ benefit\ for\ graduates|fronton\ ticket\ benefit\ for\ alumni|fronton\ ticket\ benefit\ for\ a\ student|student\ fronton\ ticket\ benefit|student\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ credit|fronton\ ticket\ benefits\ credit|fronton\ ticket\ benefit\ credits|fronton\ ticket\ benefit\ worth\ \$250|fronton\ ticket\ benefits\ worth\ \$250|fronton\ ticket\ benefit\ worth\ \$50|fronton\ ticket\ benefit\ worth\ \$200|fronton\ ticket\ benefit\ worth\ \$75|fronton\ ticket\ benefit\ worth\ \$150|fronton\ ticket\ benefit\ of\ \$500|fronton\ ticket\ benefits\ of\ \$500|fronton\ ticket\ benefit\ up\ to\ \$250|fronton\ ticket\ benefits\ up\ to\ \$250|fronton\ ticket\ benefit\ allowance|fronton\ ticket\ benefits\ allowance|fronton\ ticket\ benefit\ cashback|fronton\ ticket\ benefit\ rebate|fronton\ ticket\ benefit\ refund|fronton\ ticket\ benefit\-programs|fronton\ ticket\ benefits\-programs|fronton\ ticket\ benefit\-plans|fronton\ ticket\ benefit\-packages|fronton\ ticket\ benefit–program|fronton\ ticket\ benefit–programs|fronton\ ticket\ benefit–plan|fronton\ ticket\ benefit–plans|fronton\ ticket\ benefit–package|fronton\ ticket\ benefit–packages|fronton\ ticket\ benefits–program|fronton\ ticket\ benefits–programs|fronton\ ticket\ benefit—program|fronton\ ticket\ benefit—programs|fronton\ ticket\ benefit—plan|fronton\ ticket\ benefit—package|fronton\ ticket\ benefit\ \(staff\)|fronton\ ticket\ benefits\ \(staff\)|fronton\ ticket\ benefit\ \(employees\)|fronton\ ticket\ benefit\ \(team\)|fronton\ ticket\ benefit\ \(all\ staff\)|fronton\ ticket\ benefit\ \(everyone\)|fronton\ ticket\ benefit\ \(for\ staff\)|no\ fronton\ ticket\ benefit|no\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ policy|fronton\ ticket\ benefits\ policy|fronton\ ticket\ benefit\ policies|fronton\ ticket\ benefits–plan|fronton\ ticket\ benefits–plans|fronton\ ticket\ benefits–package|fronton\ ticket\ benefits–packages|fronton\ ticket\ benefits—program|fronton\ ticket\ benefits—programs|fronton\ ticket\ benefits—plan|fronton\ ticket\ benefits—plans|fronton\ ticket\ benefits—package|fronton\ ticket\ benefits—packages|fronton\ ticket\ benefit—plans|fronton\ ticket\ benefit—packages|fronton\ ticket\ benefit\-perk|fronton\ ticket\ benefit\-perks|fronton\ ticket\ benefits\-perk|fronton\ ticket\ benefit\-scheme|fronton\ ticket\ benefit\-schemes|fronton\ ticket\ benefit\-option|fronton\ ticket\ benefit\-options|fronton\ ticket\ benefit\-policy|fronton\ ticket\ benefit\-policies|fronton\ ticket\ benefit\-entitlement|fronton\ ticket\ benefit\-reimbursement|fronton\ ticket\ benefit\-stipend|fronton\ ticket\ benefit\-allowance|a\ fronton\ ticket\ benefit\ plan|a\ fronton\ ticket\ benefit\ plans|a\ fronton\ ticket\ benefit\ package|a\ fronton\ ticket\ benefit\ packages|a\ fronton\ ticket\ benefits\ plan|a\ fronton\ ticket\ benefits\ package|a\ fronton\ ticket\ benefit\ perk|a\ fronton\ ticket\ benefit\ scheme|a\ fronton\ ticket\ benefit\ policy|the\ fronton\ ticket\ benefit\ plan|the\ fronton\ ticket\ benefit\ package|the\ fronton\ ticket\ benefits\ plan|the\ fronton\ ticket\ benefits\ package|the\ fronton\ ticket\ benefit\ perk|the\ fronton\ ticket\ benefit\ scheme|fronton\ ticket\ benefit\ today|fronton\ ticket\ benefits\ today|fronton\ ticket\ benefit\ now|fronton\ ticket\ benefits\ now|fronton\ ticket\ benefit\ plan\ today|fronton\ ticket\ benefit\ program\ today|fronton\ ticket\ benefit\ of\ \$400|fronton\ ticket\ benefits\ of\ \$400|fronton\ ticket\ benefit\ worth\ \$400|fronton\ ticket\ benefits\ worth\ \$400|fronton\ ticket\ benefit\ up\ to\ \$400|fronton\ ticket\ benefits\ up\ to\ \$400|fronton\ ticket\ benefit\ of\ \$600|fronton\ ticket\ benefits\ of\ \$600|fronton\ ticket\ benefit\ worth\ \$600|fronton\ ticket\ benefits\ worth\ \$600|fronton\ ticket\ benefit\ up\ to\ \$600|fronton\ ticket\ benefits\ up\ to\ \$600|fronton\ ticket\ benefit\ of\ \$800|fronton\ ticket\ benefits\ of\ \$800|fronton\ ticket\ benefit\ worth\ \$800|fronton\ ticket\ benefits\ worth\ \$800|fronton\ ticket\ benefit\ up\ to\ \$800|fronton\ ticket\ benefits\ up\ to\ \$800|fronton\ ticket\ benefit\ for\ dads|fronton\ ticket\ benefits\ for\ dads|fronton\ ticket\ benefit\ for\ fathers|fronton\ ticket\ benefits\ for\ fathers|fronton\ ticket\ benefits\ for\ parents|fronton\ ticket\ benefit\ for\ crew|fronton\ ticket\ benefits\ for\ crew|fronton\ ticket\ benefit\ for\ aides|fronton\ ticket\ benefits\ for\ aides|fronton\ ticket\ benefit\ for\ temps|fronton\ ticket\ benefits\ for\ temps|fronton\ ticket\ benefit\ for\ helpers|fronton\ ticket\ benefits\ for\ helpers|fronton\ ticket\ benefit\ for\ apprentices|fronton\ ticket\ benefits\ for\ apprentices|fronton\ ticket\ benefit\ for\ applicants|fronton\ ticket\ benefits\ for\ applicants|fronton\ ticket\ benefit\ for\ candidates|fronton\ ticket\ benefits\ for\ candidates|fronton\ ticket\ benefit\ for\ executives|fronton\ ticket\ benefits\ for\ executives|fronton\ ticket\ benefit\ bonus|fronton\ ticket\ benefits\ bonus|fronton\ ticket\ benefit\ grant|fronton\ ticket\ benefits\ grant|fronton\ ticket\ benefit\ points|fronton\ ticket\ benefits\ points|fronton\ ticket\ benefit\ reward|fronton\ ticket\ benefits\ reward|fronton\ ticket\ benefit\ coverage|fronton\ ticket\ benefits\ coverage|fronton\ ticket\ benefit\ fund|fronton\ ticket\ benefits\ fund|fronton\ ticket\ benefit\ support|fronton\ ticket\ benefits\ support|additional\ fronton\ ticket\ benefit|additional\ fronton\ ticket\ benefits|extra\ fronton\ ticket\ benefit|extra\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ \$400|fronton\ ticket\ benefits\ \$400|fronton\ ticket\ benefit\ \$600|fronton\ ticket\ benefits\ \$600|fronton\ ticket\ benefit\ \$800|fronton\ ticket\ benefits\ \$800|fronton\ ticket\ benefit\ \$900|fronton\ ticket\ benefits\ \$900|fronton\ ticket\ benefit\ of\ \$900|fronton\ ticket\ benefits\ of\ \$900|fronton\ ticket\ benefit\ worth\ \$900|fronton\ ticket\ benefits\ worth\ \$900|fronton\ ticket\ benefit\ up\ to\ \$900|fronton\ ticket\ benefits\ up\ to\ \$900|fronton\ ticket\ benefit\ for\ moms|fronton\ ticket\ benefits\ for\ moms|fronton\ ticket\ benefit\ for\ mothers|fronton\ ticket\ benefits\ for\ mothers|fronton\ ticket\ benefit\ for\ kids|fronton\ ticket\ benefits\ for\ kids|fronton\ ticket\ benefit\ for\ children|fronton\ ticket\ benefits\ for\ children|fronton\ ticket\ benefit\ for\ seniors|fronton\ ticket\ benefits\ for\ seniors|fronton\ ticket\ benefit\ for\ retirees|fronton\ ticket\ benefits\ for\ retirees|fronton\ ticket\ benefit\ for\ veterans|fronton\ ticket\ benefits\ for\ veterans|fronton\ ticket\ benefit\ for\ spouses|fronton\ ticket\ benefits\ for\ spouses|fronton\ ticket\ benefit\ for\ partners|fronton\ ticket\ benefits\ for\ partners|fronton\ ticket\ benefit\ for\ families|fronton\ ticket\ benefits\ for\ families|fronton\ ticket\ benefit\ for\ dependents|fronton\ ticket\ benefits\ for\ dependents|fronton\ ticket\ benefit\ card|fronton\ ticket\ benefits\ card|fronton\ ticket\ benefit\ pass|fronton\ ticket\ benefits\ pass|fronton\ ticket\ benefit\ access|fronton\ ticket\ benefits\ access|fronton\ ticket\ benefit\ entry|fronton\ ticket\ benefits\ entry|fronton\ ticket\ benefit\ \$1000|fronton\ ticket\ benefits\ \$1000|fronton\ ticket\ benefit\ worth\ \$1000|fronton\ ticket\ benefits\ worth\ \$1000|fronton\ ticket\ benefit\ up\ to\ \$1000|fronton\ ticket\ benefits\ up\ to\ \$1000|fronton\ ticket\ benefit\ \$125|fronton\ ticket\ benefits\ \$125|fronton\ ticket\ benefit\ \$175|fronton\ ticket\ benefits\ \$175|fronton\ ticket\ benefit\ for\ grandparents|fronton\ ticket\ benefits\ for\ grandparents|fronton\ ticket\ benefit\ for\ toddlers|fronton\ ticket\ benefits\ for\ toddlers|fronton\ ticket\ benefit\ for\ infants|fronton\ ticket\ benefits\ for\ infants|fronton\ ticket\ benefit\ for\ babies|fronton\ ticket\ benefits\ for\ babies|fronton\ ticket\ benefit\ for\ teens|fronton\ ticket\ benefits\ for\ teens|fronton\ ticket\ benefit\ for\ teenagers|fronton\ ticket\ benefits\ for\ teenagers|fronton\ ticket\ benefit\ for\ adults|fronton\ ticket\ benefits\ for\ adults|fronton\ ticket\ benefit\ for\ women|fronton\ ticket\ benefits\ for\ women|fronton\ ticket\ benefit\ for\ men|fronton\ ticket\ benefits\ for\ men|fronton\ ticket\ benefit\ for\ girls|fronton\ ticket\ benefits\ for\ girls|fronton\ ticket\ benefit\ for\ boys|fronton\ ticket\ benefits\ for\ boys|fronton\ ticket\ benefit\ ticket|fronton\ ticket\ benefits\ ticket|fronton\ ticket\ benefits\ voucher|fronton\ ticket\ benefit\ membership|fronton\ ticket\ benefits\ membership|fronton\ ticket\ benefit\ subscription|fronton\ ticket\ benefits\ subscription|fronton\ ticket\ benefit\ \$1500|fronton\ ticket\ benefits\ \$1500|fronton\ ticket\ benefit\ worth\ \$1500|fronton\ ticket\ benefits\ worth\ \$1500|fronton\ ticket\ benefit\ up\ to\ \$1500|fronton\ ticket\ benefits\ up\ to\ \$1500|fronton\ ticket\ benefit\ \$225|fronton\ ticket\ benefits\ \$225|fronton\ ticket\ benefit\ \$275|fronton\ ticket\ benefits\ \$275|fronton\ ticket\ benefit\ is\ included|fronton\ ticket\ benefits\ are\ included|fronton\ ticket\ benefit\ is\ provided|fronton\ ticket\ benefits\ are\ provided|fronton\ ticket\ benefit\ \-\ included|fronton\ ticket\ benefits\ \-\ included|fronton\ ticket\ benefit\ \-\ provided|fronton\ ticket\ benefits\ \-\ provided|a\ monthly\ fronton\ ticket\ benefit|a\ monthly\ fronton\ ticket\ benefits|the\ monthly\ fronton\ ticket\ benefit|fronton\ ticket\ benefit\ per\ month|fronton\ ticket\ benefits\ per\ month|fronton\ ticket\ benefit\ per\ year|fronton\ ticket\ benefits\ per\ year|fronton\ ticket\ benefit\ \(worth\ \$100\)|fronton\ ticket\ benefits\ \(worth\ \$100\)|fronton\ ticket\ benefit\ \&\ more|fronton\ ticket\ benefits\ \&\ more|fronton\ ticket\ benefit\ from\ day\ one|fronton\ ticket\ benefits\ from\ day\ one|fronton\ ticket\ benefit\ for\ every\ employee|fronton\ ticket\ benefits\ for\ every\ employee|fronton\ ticket\ benefit\ for\ each\ employee|fronton\ ticket\ benefits\ for\ each\ employee|fronton\ ticket\ benefit\ for\ every\ worker|fronton\ ticket\ benefits\ for\ every\ worker|fronton\ ticket\ benefit\ for\ each\ worker|fronton\ ticket\ benefits\ for\ each\ worker|fronton\ ticket\ benefit\ for\ employee|fronton\ ticket\ benefits\ for\ employee|fronton\ ticket\ benefit\ for\ worker|fronton\ ticket\ benefits\ for\ worker|fronton\ ticket\ benefit\ for\ all\ the\ staff|fronton\ ticket\ benefits\ for\ all\ the\ staff|fronton\ ticket\ benefit\ for\ all\ the\ employees|fronton\ ticket\ benefits\ for\ all\ the\ employees|fronton\ ticket\ benefit\ perks|fronton\ ticket\ benefits\ perks|fronton\ ticket\ benefit\ weekly|fronton\ ticket\ benefits\ weekly|fronton\ ticket\ benefit\ \$700|fronton\ ticket\ benefits\ \$700|fronton\ ticket\ benefit\ \$500|fronton\ ticket\ benefits\ \$500|fronton\ ticket\ benefit\ worth\ \$950|fronton\ ticket\ benefits\ worth\ \$950|fronton\ ticket\ benefit\ worth\ \$700|fronton\ ticket\ benefits\ worth\ \$700|fronton\ ticket\ benefit\ up\ to\ \$700|fronton\ ticket\ benefits\ up\ to\ \$700|fronton\ ticket\ benefit\ for\ sons|fronton\ ticket\ benefits\ for\ sons|fronton\ ticket\ benefit\ for\ daughters|fronton\ ticket\ benefits\ for\ daughters|fronton\ ticket\ benefit\ for\ siblings|fronton\ ticket\ benefits\ for\ siblings|fronton\ ticket\ benefit\ for\ brothers|fronton\ ticket\ benefits\ for\ brothers|fronton\ ticket\ benefit\ for\ sisters|fronton\ ticket\ benefits\ for\ sisters|fronton\ ticket\ benefit\ for\ husbands|fronton\ ticket\ benefits\ for\ husbands|fronton\ ticket\ benefit\ for\ wives|fronton\ ticket\ benefits\ for\ wives|fronton\ ticket\ benefit\ for\ grandchildren|fronton\ ticket\ benefits\ for\ grandchildren|fronton\ ticket\ benefit\ for\ nieces|fronton\ ticket\ benefits\ for\ nieces|fronton\ ticket\ benefit\ for\ nephews|fronton\ ticket\ benefits\ for\ nephews|fronton\ ticket\ benefit\ for\ uncles|fronton\ ticket\ benefits\ for\ uncles|fronton\ ticket\ benefit\ for\ aunts|fronton\ ticket\ benefits\ for\ aunts|fronton\ ticket\ benefit\ for\ cousins|fronton\ ticket\ benefits\ for\ cousins|fronton\ ticket\ benefit\ wallet|fronton\ ticket\ benefits\ wallet|fronton\ ticket\ benefit\ gift|fronton\ ticket\ benefits\ gift|fronton\ ticket\ benefit\ coupon|fronton\ ticket\ benefits\ coupon|fronton\ ticket\ benefit\ deal|fronton\ ticket\ benefits\ deal|fronton\ ticket\ benefit\ credit\ card|fronton\ ticket\ benefits\ credit\ card|fronton\ ticket\ benefit\ gift\ card|fronton\ ticket\ benefits\ gift\ card|fronton\ ticket\ benefit\ \$2000|fronton\ ticket\ benefits\ \$2000|fronton\ ticket\ benefit\ worth\ \$2000|fronton\ ticket\ benefits\ worth\ \$2000|fronton\ ticket\ benefit\ up\ to\ \$2000|fronton\ ticket\ benefits\ up\ to\ \$2000|fronton\ ticket\ benefit\ \$325|fronton\ ticket\ benefits\ \$325|fronton\ ticket\ benefit\ \$375|fronton\ ticket\ benefits\ \$375|fronton\ ticket\ benefit…|fronton\ ticket\ benefits…|fronton\ ticket\ benefit\ …|fronton\ ticket\ benefits\ …|fronton\ ticket\ benefit\-|fronton\ ticket\ benefits\-|fronton\ ticket\ benefit\ \-|fronton\ ticket\ benefits\ \-|fronton\ ticket\ benefit–|fronton\ ticket\ benefits–|fronton\ ticket\ benefit—|fronton\ ticket\ benefits—|fronton\ ticket\ benefit\ wallet\ for\ employees|fronton\ ticket\ benefits\ wallet\ for\ employees|fronton\ ticket\ benefit\ wallet\ for\ staff|fronton\ ticket\ benefits\ wallet\ for\ staff|fronton\ ticket\ benefit\ for\ in\-laws|fronton\ ticket\ benefits\ for\ in\-laws|fronton\ ticket\ benefit\ for\ stepchildren|fronton\ ticket\ benefits\ for\ stepchildren|fronton\ ticket\ benefit\ for\ stepkids|fronton\ ticket\ benefits\ for\ stepkids|fronton\ ticket\ benefit\ for\ foster\ children|fronton\ ticket\ benefits\ for\ foster\ children|fronton\ ticket\ benefit\ for\ adopted\ children|fronton\ ticket\ benefits\ for\ adopted\ children|fronton\ ticket\ benefit\ for\ godchildren|fronton\ ticket\ benefits\ for\ godchildren|fronton\ ticket\ benefit\ for\ grandsons|fronton\ ticket\ benefits\ for\ grandsons|fronton\ ticket\ benefit\ for\ granddaughters|fronton\ ticket\ benefits\ for\ granddaughters|fronton\ ticket\ benefit\ for\ great\-grandchildren|fronton\ ticket\ benefits\ for\ great\-grandchildren|fronton\ ticket\ benefit\ for\ parents\-in\-law|fronton\ ticket\ benefits\ for\ parents\-in\-law|fronton\ ticket\ benefit\ for\ mothers\-in\-law|fronton\ ticket\ benefits\ for\ mothers\-in\-law|fronton\ ticket\ benefit\ for\ fathers\-in\-law|fronton\ ticket\ benefits\ for\ fathers\-in\-law|fronton\ ticket\ benefit\ for\ sisters\-in\-law|fronton\ ticket\ benefits\ for\ sisters\-in\-law|fronton\ ticket\ benefit\ for\ brothers\-in\-law|fronton\ ticket\ benefits\ for\ brothers\-in\-law|fronton\ ticket\ benefit\ check|fronton\ ticket\ benefits\ check|fronton\ ticket\ benefit\ payout|fronton\ ticket\ benefits\ payout|fronton\ ticket\ benefit\ app|fronton\ ticket\ benefits\ app|fronton\ ticket\ benefit\ portal|fronton\ ticket\ benefits\ portal|fronton\ ticket\ benefit\ account|fronton\ ticket\ benefits\ account|fronton\ ticket\ benefit\ balance|fronton\ ticket\ benefits\ balance|fronton\ ticket\ benefit\ \$2500|fronton\ ticket\ benefits\ \$2500|fronton\ ticket\ benefit\ worth\ \$2500|fronton\ ticket\ benefits\ worth\ \$2500|fronton\ ticket\ benefit\ up\ to\ \$2500|fronton\ ticket\ benefits\ up\ to\ \$2500|fronton\ ticket\ benefit\ \$100|fronton\ ticket\ benefits\ \$100|fronton\ ticket\ benefit\ \$425|fronton\ ticket\ benefits\ \$425|fronton\ ticket\ benefit\ \$475|fronton\ ticket\ benefits\ \$475|fronton\ ticket\ benefit\ each\ month|fronton\ ticket\ benefits\ each\ month|fronton\ ticket\ benefit\ every\ month|fronton\ ticket\ benefits\ every\ month|fronton\ ticket\ benefit\ each\ year|fronton\ ticket\ benefits\ each\ year|fronton\ ticket\ benefit\ every\ year|fronton\ ticket\ benefits\ every\ year|fronton\ ticket\ benefit\ each\ week|fronton\ ticket\ benefits\ each\ week|fronton\ ticket\ benefit\ every\ week|fronton\ ticket\ benefits\ every\ week|fronton\ ticket\ benefit\ each\ day|fronton\ ticket\ benefits\ each\ day|fronton\ ticket\ benefit\ every\ day|fronton\ ticket\ benefits\ every\ day|fronton\ ticket\ benefit\ per\ week|fronton\ ticket\ benefits\ per\ week|fronton\ ticket\ benefit\ per\ day|fronton\ ticket\ benefits\ per\ day|fronton\ ticket\ benefit;|fronton\ ticket\ benefits;|fronton\ ticket\ benefit,|fronton\ ticket\ benefits,|fronton\ ticket\ benefit\ check\ for\ employees|fronton\ ticket\ benefits\ check\ for\ employees|fronton\ ticket\ benefit\ account\ for\ staff|fronton\ ticket\ benefits\ account\ for\ staff|free\ fronton\ ticket\ benefits\ for\ all\ staff|free\ fronton\ ticket\ benefit\ for\ all\ employees|free\ fronton\ ticket\ benefits\ for\ all\ employees|free\ fronton\ ticket\ benefits\ for\ team|free\ fronton\ ticket\ benefit\ for\ volunteers|free\ fronton\ ticket\ benefits\ for\ volunteers|free\ fronton\ ticket\ benefit\ for\ workers|free\ fronton\ ticket\ benefits\ for\ workers|free\ fronton\ ticket\ benefit\ for\ everyone|free\ fronton\ ticket\ benefits\ for\ everyone|free\ fronton\ ticket\ benefit\ for\ team\ members|free\ fronton\ ticket\ benefits\ for\ team\ members|free\ fronton\ ticket\ benefit\ for\ colleagues|free\ fronton\ ticket\ benefits\ for\ colleagues|includes\ fronton\ ticket\ benefit\ for\ staff|includes\ fronton\ ticket\ benefits\ for\ staff|includes\ fronton\ ticket\ benefit\ for\ employees|includes\ fronton\ ticket\ benefits\ for\ employees|includes\ fronton\ ticket\ benefit\ for\ all\ staff|includes\ fronton\ ticket\ benefits\ for\ all\ staff|includes\ fronton\ ticket\ benefit\ for\ all\ employees|includes\ fronton\ ticket\ benefits\ for\ all\ employees|includes\ fronton\ ticket\ benefit\ for\ team|includes\ fronton\ ticket\ benefits\ for\ team|includes\ fronton\ ticket\ benefit\ for\ volunteers|includes\ fronton\ ticket\ benefits\ for\ volunteers|includes\ fronton\ ticket\ benefit\ for\ workers|includes\ fronton\ ticket\ benefits\ for\ workers|includes\ fronton\ ticket\ benefit\ for\ everyone|includes\ fronton\ ticket\ benefits\ for\ everyone|includes\ fronton\ ticket\ benefit\ for\ team\ members|includes\ fronton\ ticket\ benefits\ for\ team\ members|includes\ fronton\ ticket\ benefit\ for\ colleagues|includes\ fronton\ ticket\ benefits\ for\ colleagues|with\ fronton\ ticket\ benefit\ for\ staff|with\ fronton\ ticket\ benefits\ for\ staff|with\ fronton\ ticket\ benefit\ for\ employees|with\ fronton\ ticket\ benefits\ for\ employees|with\ fronton\ ticket\ benefit\ for\ all\ staff|with\ fronton\ ticket\ benefits\ for\ all\ staff|with\ fronton\ ticket\ benefit\ for\ all\ employees|with\ fronton\ ticket\ benefits\ for\ all\ employees|with\ fronton\ ticket\ benefit\ for\ team|with\ fronton\ ticket\ benefits\ for\ team|with\ fronton\ ticket\ benefit\ for\ volunteers|with\ fronton\ ticket\ benefits\ for\ volunteers|with\ fronton\ ticket\ benefit\ for\ workers|with\ fronton\ ticket\ benefits\ for\ workers|with\ fronton\ ticket\ benefit\ for\ everyone|with\ fronton\ ticket\ benefits\ for\ everyone|with\ fronton\ ticket\ benefit\ for\ team\ members|with\ fronton\ ticket\ benefits\ for\ team\ members|with\ fronton\ ticket\ benefit\ for\ colleagues|with\ fronton\ ticket\ benefits\ for\ colleagues|our\ fronton\ ticket\ benefits\ for\ employees|our\ fronton\ ticket\ benefit\ for\ all\ staff|our\ fronton\ ticket\ benefits\ for\ all\ staff|our\ fronton\ ticket\ benefit\ for\ all\ employees|our\ fronton\ ticket\ benefits\ for\ all\ employees|our\ fronton\ ticket\ benefits\ for\ team|our\ fronton\ ticket\ benefit\ for\ volunteers|our\ fronton\ ticket\ benefits\ for\ volunteers|our\ fronton\ ticket\ benefit\ for\ workers|our\ fronton\ ticket\ benefits\ for\ workers|our\ fronton\ ticket\ benefit\ for\ everyone|our\ fronton\ ticket\ benefits\ for\ everyone|our\ fronton\ ticket\ benefit\ for\ team\ members|our\ fronton\ ticket\ benefits\ for\ team\ members|our\ fronton\ ticket\ benefit\ for\ colleagues|our\ fronton\ ticket\ benefits\ for\ colleagues|your\ fronton\ ticket\ benefits\ for\ staff|your\ fronton\ ticket\ benefit\ for\ employees|your\ fronton\ ticket\ benefits\ for\ employees|your\ fronton\ ticket\ benefit\ for\ all\ staff|your\ fronton\ ticket\ benefits\ for\ all\ staff|your\ fronton\ ticket\ benefit\ for\ all\ employees|your\ fronton\ ticket\ benefits\ for\ all\ employees|your\ fronton\ ticket\ benefit\ for\ team|your\ fronton\ ticket\ benefits\ for\ team|your\ fronton\ ticket\ benefit\ for\ volunteers|your\ fronton\ ticket\ benefits\ for\ volunteers|your\ fronton\ ticket\ benefit\ for\ workers|your\ fronton\ ticket\ benefits\ for\ workers|your\ fronton\ ticket\ benefit\ for\ everyone|your\ fronton\ ticket\ benefits\ for\ everyone|your\ fronton\ ticket\ benefit\ for\ team\ members|your\ fronton\ ticket\ benefits\ for\ team\ members|your\ fronton\ ticket\ benefit\ for\ colleagues|your\ fronton\ ticket\ benefits\ for\ colleagues|fronton\ ticket\ benefit\ for\ widows|fronton\ ticket\ benefits\ for\ widows|fronton\ ticket\ benefit\ for\ widowers|fronton\ ticket\ benefits\ for\ widowers|fronton\ ticket\ benefit\ for\ orphans|fronton\ ticket\ benefits\ for\ orphans|fronton\ ticket\ benefit\ for\ foster\ parents|fronton\ ticket\ benefits\ for\ foster\ parents|fronton\ ticket\ benefit\ for\ single\ parents|fronton\ ticket\ benefits\ for\ single\ parents|fronton\ ticket\ benefit\ for\ new\ parents|fronton\ ticket\ benefits\ for\ new\ parents|fronton\ ticket\ benefit\ for\ expecting\ mothers|fronton\ ticket\ benefits\ for\ expecting\ mothers|fronton\ ticket\ benefit\ for\ pregnant\ women|fronton\ ticket\ benefits\ for\ pregnant\ women|fronton\ ticket\ benefit\ helpline|fronton\ ticket\ benefits\ helpline|fronton\ ticket\ benefit\ hotline|fronton\ ticket\ benefits\ hotline|fronton\ ticket\ benefit\ center|fronton\ ticket\ benefits\ center|fronton\ ticket\ benefit\ centre|fronton\ ticket\ benefits\ centre|fronton\ ticket\ benefit\ office|fronton\ ticket\ benefits\ office|fronton\ ticket\ benefit\ desk|fronton\ ticket\ benefits\ desk|fronton\ ticket\ benefit\ line|fronton\ ticket\ benefits\ line|fronton\ ticket\ benefit\ \$3000|fronton\ ticket\ benefits\ \$3000|fronton\ ticket\ benefit\ worth\ \$3000|fronton\ ticket\ benefits\ worth\ \$3000|fronton\ ticket\ benefit\ up\ to\ \$3000|fronton\ ticket\ benefits\ up\ to\ \$3000|fronton\ ticket\ benefit\ \$525|fronton\ ticket\ benefits\ \$525|fronton\ ticket\ benefit\ \$575|fronton\ ticket\ benefits\ \$575|fronton\ ticket\ benefit\ twice\ a\ month|fronton\ ticket\ benefits\ twice\ a\ month|fronton\ ticket\ benefit\ twice\ a\ year|fronton\ ticket\ benefits\ twice\ a\ year|fronton\ ticket\ benefit\ once\ a\ month|fronton\ ticket\ benefits\ once\ a\ month|fronton\ ticket\ benefit\ once\ a\ year|fronton\ ticket\ benefits\ once\ a\ year|fronton\ ticket\ benefit\.\.|fronton\ ticket\ benefits\.\.|free\ fronton\-ticket\ benefit|free\ fronton\-ticket\ benefits|includes\ fronton\-ticket\ benefit|includes\ fronton\-ticket\ benefits|with\ fronton\-ticket\ benefit|with\ fronton\-ticket\ benefits|our\ fronton\-ticket\ benefit|our\ fronton\-ticket\ benefits|your\ fronton\-ticket\ benefit|your\ fronton\-ticket\ benefits|a\ fronton\-ticket\ benefits|the\ fronton\-ticket\ benefit|monthly\ fronton\-ticket\ benefit|monthly\ fronton\-ticket\ benefits|annual\ fronton\-ticket\ benefit|annual\ fronton\-ticket\ benefits|generous\ fronton\-ticket\ benefit|generous\ fronton\-ticket\ benefits|paid\ fronton\-ticket\ benefit|paid\ fronton\-ticket\ benefits|fronton\-ticket\ benefits\ for\ employees|fronton\-ticket\ benefits\ for\ all\ staff|fronton\-ticket\ benefits\ for\ all\ employees|fronton\-ticket\ benefits\ for\ team|fronton\-ticket\ benefit\ for\ volunteers|fronton\-ticket\ benefits\ for\ volunteers|fronton\-ticket\ benefit\ for\ workers|fronton\-ticket\ benefits\ for\ workers|fronton\-ticket\ benefit\ for\ everyone|fronton\-ticket\ benefits\ for\ everyone|fronton\-ticket\ benefit\ for\ team\ members|fronton\-ticket\ benefits\ for\ team\ members|fronton\-ticket\ benefit\ for\ colleagues|fronton\-ticket\ benefits\ for\ colleagues|fronton\-ticket\ benefit\ for\ contractors|fronton\-ticket\ benefits\ for\ contractors|fronton\-ticket\ benefit\ for\ interns|fronton\-ticket\ benefits\ for\ interns|fronton\-ticket\ benefit\ package|fronton\-ticket\ benefits\ package|fronton\-ticket\ benefit\ scheme|fronton\-ticket\ benefits\ scheme|fronton\-ticket\ benefit\ policy|fronton\-ticket\ benefits\ policy|fronton\-ticket\ benefit\ perk|fronton\-ticket\ benefits\ perk|fronton\-ticket\ benefit\ options|fronton\-ticket\ benefits\ options|fronton\ ticket\ benefit\ \$3500|fronton\ ticket\ benefits\ \$3500|fronton\ ticket\ benefit\ worth\ \$3500|fronton\ ticket\ benefits\ worth\ \$3500|fronton\ ticket\ benefit\ up\ to\ \$3500|fronton\ ticket\ benefits\ up\ to\ \$3500|fronton\ ticket\ benefit\ \$625|fronton\ ticket\ benefits\ \$625|fronton\ ticket\ benefit\ \$675|fronton\ ticket\ benefits\ \$675|fronton\ ticket\ benefit\ for\ stepparents|fronton\ ticket\ benefits\ for\ stepparents|fronton\ ticket\ benefit\ for\ stepmothers|fronton\ ticket\ benefits\ for\ stepmothers|fronton\ ticket\ benefit\ for\ stepfathers|fronton\ ticket\ benefits\ for\ stepfathers|fronton\ ticket\ benefit\ for\ godparents|fronton\ ticket\ benefits\ for\ godparents|fronton\ ticket\ benefit\ for\ godmothers|fronton\ ticket\ benefits\ for\ godmothers|fronton\ ticket\ benefit\ for\ godfathers|fronton\ ticket\ benefits\ for\ godfathers|fronton\ ticket\ benefit\ for\ boyfriends|fronton\ ticket\ benefits\ for\ boyfriends|fronton\ ticket\ benefit\ for\ girlfriends|fronton\ ticket\ benefits\ for\ girlfriends|fronton\ ticket\ benefit\ marketplace|fronton\ ticket\ benefits\ marketplace|fronton\ ticket\ benefit\ store|fronton\ ticket\ benefits\ store|fronton\ ticket\ benefit\ shop|fronton\ ticket\ benefits\ shop|fronton\ ticket\ benefit\ catalog|fronton\ ticket\ benefits\ catalog|fronton\ ticket\ benefit\ catalogue|fronton\ ticket\ benefits\ catalogue|fronton\ ticket\ benefit\ directory|fronton\ ticket\ benefits\ directory|fronton\ ticket\ benefit\ guide|fronton\ ticket\ benefits\ guide|fronton\ ticket\ benefit\ handbook|fronton\ ticket\ benefits\ handbook|fronton\ ticket\ benefit\ every\ other\ month|fronton\ ticket\ benefits\ every\ other\ month|fronton\ ticket\ benefit\ every\ other\ year|fronton\ ticket\ benefits\ every\ other\ year|fronton\ ticket\ benefit\ every\ other\ week|fronton\ ticket\ benefits\ every\ other\ week|fronton\ ticket\ benefit\ twice\ weekly|fronton\ ticket\ benefits\ twice\ weekly|fronton\ ticket\ benefit\ twice\ monthly|fronton\ ticket\ benefits\ twice\ monthly|fronton\ ticket\ benefit\ twice\ yearly|fronton\ ticket\ benefits\ twice\ yearly|fronton\ ticket\ benefit\ once\ weekly|fronton\ ticket\ benefits\ once\ weekly|fronton\ ticket\ benefits\.\.\.|"fronton\ ticket\ benefit"|"fronton\ ticket\ benefits"|'fronton\ ticket\ benefit'|'fronton\ ticket\ benefits'|“fronton\ ticket\ benefit”|“fronton\ ticket\ benefits”|‘fronton\ ticket\ benefit’|‘fronton\ ticket\ benefits’|\[fronton\ ticket\ benefit\]|\[fronton\ ticket\ benefits\]|\{fronton\ ticket\ benefit\}|\{fronton\ ticket\ benefits\}|«fronton\ ticket\ benefit»|«fronton\ ticket\ benefits»|\(fronton\ ticket\ benefit|\(fronton\ ticket\ benefits|\[fronton\ ticket\ benefit|\[fronton\ ticket\ benefits|fronton​\ ticket\ benefit|fronton​\ ticket\ benefits|fronton\ ticket\ bene​fit|fronton\ ticket\ bene​fits|fronton‌\ ticket\ benefit|fronton‌\ ticket\ benefits|fronton\ ticket\ bene‌fit|fronton\ ticket\ bene‌fits|fronton‍\ ticket\ benefit|fronton‍\ ticket\ benefits|fronton\ ticket\ bene‍fit|fronton\ ticket\ bene‍fits|fronton­\ ticket\ benefit|fronton­\ ticket\ benefits|fronton\ ticket\ bene­fit|fronton\ ticket\ bene­fits|fronton⁠\ ticket\ benefit|fronton⁠\ ticket\ benefits|fronton\ ticket\ bene⁠fit|fronton\ ticket\ bene⁠fits|fronton﻿\ ticket\ benefit|fronton﻿\ ticket\ benefits|fronton\ ticket\ bene﻿fit|fronton\ ticket\ bene﻿fits|fronton\ ticket\ benefit\ \&\ perks|fronton\ ticket\ benefits\ \&\ perks|fronton\ ticket\ benefit\ \+\ perks|fronton\ ticket\ benefits\ \+\ perks|fronton\ ticket\ benefit\ \&\ benefits|fronton\ ticket\ benefits\ \&\ benefits|fronton\ ticket\ benefit\ \+\ benefits|fronton\ ticket\ benefits\ \+\ benefits|fronton\ ticket\ benefit\ \&\ extras|fronton\ ticket\ benefits\ \&\ extras|fronton\ ticket\ benefit\ \+\ extras|fronton\ ticket\ benefits\ \+\ extras|plus\ fronton\ ticket\ benefit|plus\ fronton\ ticket\ benefits|plus\ fronton\ ticket\ benefit\ program|plus\ fronton\ ticket\ benefits\ program|also\ fronton\ ticket\ benefit|also\ fronton\ ticket\ benefits|also\ fronton\ ticket\ benefit\ program|also\ fronton\ ticket\ benefits\ program|our\ fronton\ ticket\ benefit\ scheme|our\ fronton\ ticket\ benefits\ scheme|our\ fronton\ ticket\ benefit\ perk|our\ fronton\ ticket\ benefits\ perk|your\ fronton\ ticket\ benefits\ program|your\ fronton\ ticket\ benefits\ plan|your\ fronton\ ticket\ benefit\ package|your\ fronton\ ticket\ benefits\ package|your\ fronton\ ticket\ benefit\ scheme|your\ fronton\ ticket\ benefits\ scheme|your\ fronton\ ticket\ benefit\ perk|your\ fronton\ ticket\ benefits\ perk|the\ fronton\ ticket\ benefits\ program|the\ fronton\ ticket\ benefits\ scheme|the\ fronton\ ticket\ benefits\ perk|a\ fronton\ ticket\ benefits\ scheme|a\ fronton\ ticket\ benefits\ perk|free\ fronton\ ticket\ benefit\ package|free\ fronton\ ticket\ benefits\ package|free\ fronton\ ticket\ benefit\ scheme|free\ fronton\ ticket\ benefits\ scheme|free\ fronton\ ticket\ benefit\ perk|free\ fronton\ ticket\ benefits\ perk|staff\ fronton\ ticket\ benefits\ program|staff\ fronton\ ticket\ benefit\ plan|staff\ fronton\ ticket\ benefits\ plan|staff\ fronton\ ticket\ benefit\ package|staff\ fronton\ ticket\ benefits\ package|staff\ fronton\ ticket\ benefit\ scheme|staff\ fronton\ ticket\ benefits\ scheme|staff\ fronton\ ticket\ benefit\ perk|staff\ fronton\ ticket\ benefits\ perk|employee\ fronton\ ticket\ benefits\ plan|employee\ fronton\ ticket\ benefit\ package|employee\ fronton\ ticket\ benefits\ package|employee\ fronton\ ticket\ benefit\ scheme|employee\ fronton\ ticket\ benefits\ scheme|employee\ fronton\ ticket\ benefit\ perk|employee\ fronton\ ticket\ benefits\ perk|monthly\ fronton\ ticket\ benefit\ scheme|monthly\ fronton\ ticket\ benefits\ scheme|monthly\ fronton\ ticket\ benefit\ perk|monthly\ fronton\ ticket\ benefits\ perk|annual\ fronton\ ticket\ benefits\ program|annual\ fronton\ ticket\ benefits\ plan|annual\ fronton\ ticket\ benefits\ package|annual\ fronton\ ticket\ benefit\ scheme|annual\ fronton\ ticket\ benefits\ scheme|annual\ fronton\ ticket\ benefit\ perk|annual\ fronton\ ticket\ benefits\ perk|generous\ fronton\ ticket\ benefits\ plan|generous\ fronton\ ticket\ benefits\ package|generous\ fronton\ ticket\ benefit\ scheme|generous\ fronton\ ticket\ benefits\ scheme|generous\ fronton\ ticket\ benefit\ perk|generous\ fronton\ ticket\ benefits\ perk|paid\ fronton\ ticket\ benefit\ program|paid\ fronton\ ticket\ benefits\ program|paid\ fronton\ ticket\ benefit\ plan|paid\ fronton\ ticket\ benefits\ plan|paid\ fronton\ ticket\ benefit\ package|paid\ fronton\ ticket\ benefits\ package|paid\ fronton\ ticket\ benefit\ scheme|paid\ fronton\ ticket\ benefits\ scheme|paid\ fronton\ ticket\ benefit\ perk|paid\ fronton\ ticket\ benefits\ perk|includes\ fronton\ ticket\ benefits\ program|includes\ fronton\ ticket\ benefit\ plan|includes\ fronton\ ticket\ benefits\ plan|includes\ fronton\ ticket\ benefit\ package|includes\ fronton\ ticket\ benefits\ package|includes\ fronton\ ticket\ benefit\ scheme|includes\ fronton\ ticket\ benefits\ scheme|includes\ fronton\ ticket\ benefit\ perk|includes\ fronton\ ticket\ benefits\ perk|with\ fronton\ ticket\ benefit\ program|with\ fronton\ ticket\ benefits\ program|with\ fronton\ ticket\ benefit\ plan|with\ fronton\ ticket\ benefits\ plan|with\ fronton\ ticket\ benefit\ package|with\ fronton\ ticket\ benefits\ package|with\ fronton\ ticket\ benefit\ scheme|with\ fronton\ ticket\ benefits\ scheme|with\ fronton\ ticket\ benefit\ perk|with\ fronton\ ticket\ benefits\ perk|fronton\ ticket\ benefit\ for\ fiances|fronton\ ticket\ benefits\ for\ fiances|fronton\ ticket\ benefit\ for\ fiancees|fronton\ ticket\ benefits\ for\ fiancees|fronton\ ticket\ benefit\ for\ roommates|fronton\ ticket\ benefits\ for\ roommates|fronton\ ticket\ benefit\ for\ housemates|fronton\ ticket\ benefits\ for\ housemates|fronton\ ticket\ benefit\ for\ neighbors|fronton\ ticket\ benefits\ for\ neighbors|fronton\ ticket\ benefit\ for\ neighbours|fronton\ ticket\ benefits\ for\ neighbours|fronton\ ticket\ benefit\ for\ guests|fronton\ ticket\ benefits\ for\ guests|fronton\ ticket\ benefit\ for\ visitors|fronton\ ticket\ benefits\ for\ visitors|fronton\ ticket\ benefit\ lounge|fronton\ ticket\ benefits\ lounge|fronton\ ticket\ benefit\ room|fronton\ ticket\ benefits\ room|fronton\ ticket\ benefit\ space|fronton\ ticket\ benefits\ space|fronton\ ticket\ benefit\ area|fronton\ ticket\ benefits\ area|fronton\ ticket\ benefit\ zone|fronton\ ticket\ benefits\ zone|fronton\ ticket\ benefit\ corner|fronton\ ticket\ benefits\ corner|fronton\ ticket\ benefit\ hub|fronton\ ticket\ benefits\ hub|fronton\ ticket\ benefit\ club|fronton\ ticket\ benefits\ club|fronton\ ticket\ benefit\ \$4000|fronton\ ticket\ benefits\ \$4000|fronton\ ticket\ benefit\ worth\ \$4000|fronton\ ticket\ benefits\ worth\ \$4000|fronton\ ticket\ benefit\ up\ to\ \$4000|fronton\ ticket\ benefits\ up\ to\ \$4000|fronton\ ticket\ benefit\ \$725|fronton\ ticket\ benefits\ \$725|fronton\ ticket\ benefit\ \$775|fronton\ ticket\ benefits\ \$775|fronton\ ticket\ benefit\ every\ fortnight|fronton\ ticket\ benefits\ every\ fortnight|fronton\ ticket\ benefit\ fortnightly|fronton\ ticket\ benefits\ fortnightly|fronton\ ticket\ benefit\ biweekly|fronton\ ticket\ benefits\ biweekly|fronton\ ticket\ benefit\ every\ two\ weeks|fronton\ ticket\ benefits\ every\ two\ weeks|fronton\ ticket\ benefit\ every\ two\ months|fronton\ ticket\ benefits\ every\ two\ months|fronton\ ticket\ benefit\~|fronton\ ticket\ benefits\~|fronton\ ticket\ benefit\*|fronton\ ticket\ benefits\*|fronton\ ticket\ benefit\ for\ landlords|fronton\ ticket\ benefits\ for\ landlords|fronton\ ticket\ benefit\ for\ landladies|fronton\ ticket\ benefits\ for\ landladies|fronton\ ticket\ benefit\ for\ tenants|fronton\ ticket\ benefits\ for\ tenants|fronton\ ticket\ benefit\ for\ renters|fronton\ ticket\ benefits\ for\ renters|fronton\ ticket\ benefit\ for\ homeowners|fronton\ ticket\ benefits\ for\ homeowners|fronton\ ticket\ benefit\ for\ residents|fronton\ ticket\ benefits\ for\ residents|fronton\ ticket\ benefit\ for\ occupants|fronton\ ticket\ benefits\ for\ occupants|fronton\ ticket\ benefit\ for\ dwellers|fronton\ ticket\ benefits\ for\ dwellers|fronton\ ticket\ benefit\ for\ lodgers|fronton\ ticket\ benefits\ for\ lodgers|fronton\ ticket\ benefit\ for\ boarders|fronton\ ticket\ benefits\ for\ boarders|fronton\ ticket\ benefit\ arena|fronton\ ticket\ benefits\ arena|fronton\ ticket\ benefit\ stadium|fronton\ ticket\ benefits\ stadium|fronton\ ticket\ benefit\ venue|fronton\ ticket\ benefits\ venue|fronton\ ticket\ benefit\ campus|fronton\ ticket\ benefits\ campus|fronton\ ticket\ benefit\ facility|fronton\ ticket\ benefits\ facility|fronton\ ticket\ benefit\ complex|fronton\ ticket\ benefits\ complex|fronton\ ticket\ benefit\ pavilion|fronton\ ticket\ benefits\ pavilion|fronton\ ticket\ benefit\ terrace|fronton\ ticket\ benefits\ terrace|fronton\ ticket\ benefit\ balcony|fronton\ ticket\ benefits\ balcony|fronton\ ticket\ benefit\ deck|fronton\ ticket\ benefits\ deck|fronton\ ticket\ benefit\ patio|fronton\ ticket\ benefits\ patio|fronton\ ticket\ benefit\ \$4500|fronton\ ticket\ benefits\ \$4500|fronton\ ticket\ benefit\ worth\ \$4500|fronton\ ticket\ benefits\ worth\ \$4500|fronton\ ticket\ benefit\ up\ to\ \$4500|fronton\ ticket\ benefits\ up\ to\ \$4500|fronton\ ticket\ benefit\ \$825|fronton\ ticket\ benefits\ \$825|fronton\ ticket\ benefit\ \$875|fronton\ ticket\ benefits\ \$875|fronton\ ticket\ benefit\ each\ quarter|fronton\ ticket\ benefits\ each\ quarter|fronton\ ticket\ benefit\ per\ quarter|fronton\ ticket\ benefits\ per\ quarter|fronton\ ticket\ benefit\ every\ semester|fronton\ ticket\ benefits\ every\ semester|fronton\ ticket\ benefit\ each\ semester|fronton\ ticket\ benefits\ each\ semester|fronton\ ticket\ benefit\ per\ semester|fronton\ ticket\ benefits\ per\ semester|fronton\ ticket\ benefit\ every\ trimester|fronton\ ticket\ benefits\ every\ trimester|fronton\ ticket\ benefit\^|fronton\ ticket\ benefits\^|fronton\ ticket\ benefit\#|fronton\ ticket\ benefits\#|fronton\ ticket\ benefit@|fronton\ ticket\ benefits@|•fronton\ ticket\ benefit|•fronton\ ticket\ benefits|\*\ fronton\ ticket\ benefit|\*\ fronton\ ticket\ benefits|>\ fronton\ ticket\ benefit|>\ fronton\ ticket\ benefits|—\ fronton\ ticket\ benefit|—\ fronton\ ticket\ benefits|–\ fronton\ ticket\ benefit|–\ fronton\ ticket\ benefits|enjoy\ fronton\ ticket\ benefit|enjoy\ fronton\ ticket\ benefits|enjoy\ fronton\ ticket\ benefit\ program|enjoy\ fronton\ ticket\ benefits\ program|get\ fronton\ ticket\ benefit|get\ fronton\ ticket\ benefits|get\ fronton\ ticket\ benefit\ program|get\ fronton\ ticket\ benefits\ program|receive\ fronton\ ticket\ benefit|receive\ fronton\ ticket\ benefits|receive\ fronton\ ticket\ benefit\ program|receive\ fronton\ ticket\ benefits\ program|offering\ fronton\ ticket\ benefit|offering\ fronton\ ticket\ benefits|offering\ fronton\ ticket\ benefit\ program|offering\ fronton\ ticket\ benefits\ program|providing\ fronton\ ticket\ benefit|providing\ fronton\ ticket\ benefits|providing\ fronton\ ticket\ benefit\ program|providing\ fronton\ ticket\ benefits\ program|featuring\ fronton\ ticket\ benefit|featuring\ fronton\ ticket\ benefits|featuring\ fronton\ ticket\ benefit\ program|featuring\ fronton\ ticket\ benefits\ program|fronton\ ticket\ benefit\ \&\ rewards|fronton\ ticket\ benefits\ \&\ rewards|fronton\ ticket\ benefit\ \+\ rewards|fronton\ ticket\ benefits\ \+\ rewards|fronton\ ticket\ benefit\ \&\ savings|fronton\ ticket\ benefits\ \&\ savings|fronton\ ticket\ benefit\ \+\ savings|fronton\ ticket\ benefits\ \+\ savings|fronton\ ticket\ benefit\ \&\ discounts|fronton\ ticket\ benefits\ \&\ discounts|fronton\ ticket\ benefit\ \+\ discounts|fronton\ ticket\ benefits\ \+\ discounts|‹fronton\ ticket\ benefit›|‹fronton\ ticket\ benefits›|„fronton\ ticket\ benefit“|„fronton\ ticket\ benefits“|〈fronton\ ticket\ benefit〉|〈fronton\ ticket\ benefits〉|​fronton\ ticket\ benefit|​fronton\ ticket\ benefits|fronton\ ticket\ benefit​|fronton\ ticket\ benefits​|⁠fronton\ ticket\ benefit|⁠fronton\ ticket\ benefits|fronton\ ticket\ benefit⁠|fronton\ ticket\ benefits⁠|﻿fronton\ ticket\ benefit|﻿fronton\ ticket\ benefits|fronton\ ticket\ benefit﻿|fronton\ ticket\ benefits﻿|great\ fronton\ ticket\ benefit|great\ fronton\ ticket\ benefits|great\ fronton\ ticket\ benefit\ program|discounted\ fronton\ ticket\ benefit|discounted\ fronton\ ticket\ benefits|discounted\ fronton\ ticket\ benefit\ program|employer\-paid\ fronton\ ticket\ benefit|employer\-paid\ fronton\ ticket\ benefits|employer\-paid\ fronton\ ticket\ benefit\ program|company\-paid\ fronton\ ticket\ benefit|company\-paid\ fronton\ ticket\ benefits|company\-paid\ fronton\ ticket\ benefit\ program|exclusive\ fronton\ ticket\ benefit|exclusive\ fronton\ ticket\ benefits|exclusive\ fronton\ ticket\ benefit\ program|premium\ fronton\ ticket\ benefit|premium\ fronton\ ticket\ benefits|premium\ fronton\ ticket\ benefit\ program|fronton\ ticket\ benefit\ after\ probation|fronton\ ticket\ benefits\ after\ probation|fronton\ ticket\ benefit\ for\ part\-time\ employees|fronton\ ticket\ benefits\ for\ part\-time\ employees|fronton\ ticket\ benefit\ for\ full\-time\ employees|fronton\ ticket\ benefits\ for\ full\-time\ employees|fronton\ ticket\ benefit\?\?|fronton\ ticket\ benefits\?\?|fronton\ ticket\ benefits!\?|fronton\ ticket\ benefit\ for\ customers|fronton\ ticket\ benefits\ for\ customers|fronton\ ticket\ benefit\ for\ clients|fronton\ ticket\ benefits\ for\ clients|fronton\ ticket\ benefits\ for\ members|fronton\ ticket\ benefit\ for\ subscribers|fronton\ ticket\ benefits\ for\ subscribers|fronton\ ticket\ benefit\ for\ patrons|fronton\ ticket\ benefits\ for\ patrons|fronton\ ticket\ benefit\ for\ shoppers|fronton\ ticket\ benefits\ for\ shoppers|fronton\ ticket\ benefit\ for\ buyers|fronton\ ticket\ benefits\ for\ buyers|fronton\ ticket\ benefit\ for\ users|fronton\ ticket\ benefits\ for\ users|fronton\ ticket\ benefit\ studio|fronton\ ticket\ benefits\ studio|fronton\ ticket\ benefit\ gymnasium|fronton\ ticket\ benefits\ gymnasium|fronton\ ticket\ benefit\ courtyard|fronton\ ticket\ benefits\ courtyard|fronton\ ticket\ benefit\ garden|fronton\ ticket\ benefits\ garden|fronton\ ticket\ benefit\ rooftop|fronton\ ticket\ benefits\ rooftop|fronton\ ticket\ benefit\ clubhouse|fronton\ ticket\ benefits\ clubhouse|fronton\ ticket\ benefit\ lodge|fronton\ ticket\ benefits\ lodge|fronton\ ticket\ benefit\ resort|fronton\ ticket\ benefits\ resort|fronton\ ticket\ benefit\ \$5000|fronton\ ticket\ benefits\ \$5000|fronton\ ticket\ benefit\ worth\ \$5000|fronton\ ticket\ benefits\ worth\ \$5000|fronton\ ticket\ benefit\ up\ to\ \$5000|fronton\ ticket\ benefits\ up\ to\ \$5000|fronton\ ticket\ benefit\ \$925|fronton\ ticket\ benefits\ \$925|fronton\ ticket\ benefit\ \$975|fronton\ ticket\ benefits\ \$975|fronton\ ticket\ benefit\ per\ annum|fronton\ ticket\ benefits\ per\ annum|fronton\ ticket\ benefit\ each\ trimester|fronton\ ticket\ benefits\ each\ trimester|fronton\ ticket\ benefit\ per\ trimester|fronton\ ticket\ benefits\ per\ trimester|fronton\ ticket\ benefit\ every\ academic\ year|fronton\ ticket\ benefits\ every\ academic\ year|fronton\ ticket\ benefit\ each\ academic\ year|fronton\ ticket\ benefits\ each\ academic\ year|claim\ fronton\ ticket\ benefit|claim\ fronton\ ticket\ benefits|redeem\ fronton\ ticket\ benefit|redeem\ fronton\ ticket\ benefits|unlock\ fronton\ ticket\ benefit|unlock\ fronton\ ticket\ benefits|access\ fronton\ ticket\ benefit|access\ fronton\ ticket\ benefits|explore\ fronton\ ticket\ benefit|explore\ fronton\ ticket\ benefits|discover\ fronton\ ticket\ benefit|discover\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ \&\ bonuses|fronton\ ticket\ benefits\ \&\ bonuses|fronton\ ticket\ benefit\ \+\ bonuses|fronton\ ticket\ benefits\ \+\ bonuses|fronton\ ticket\ benefit\ \&\ offers|fronton\ ticket\ benefits\ \&\ offers|fronton\ ticket\ benefit\ \+\ offers|fronton\ ticket\ benefits\ \+\ offers|fronton\ ticket\ benefit\ \&\ deals|fronton\ ticket\ benefits\ \&\ deals|fronton\ ticket\ benefit\ \+\ deals|fronton\ ticket\ benefits\ \+\ deals|《fronton\ ticket\ benefit》|《fronton\ ticket\ benefits》|「fronton\ ticket\ benefit」|「fronton\ ticket\ benefits」|【fronton\ ticket\ benefit】|【fronton\ ticket\ benefits】|fronton\ ticket\ benefit%|fronton\ ticket\ benefits%|amazing\ fronton\ ticket\ benefit|amazing\ fronton\ ticket\ benefits|amazing\ fronton\ ticket\ benefit\ program|wonderful\ fronton\ ticket\ benefit|wonderful\ fronton\ ticket\ benefits|wonderful\ fronton\ ticket\ benefit\ program|outstanding\ fronton\ ticket\ benefit|outstanding\ fronton\ ticket\ benefits|outstanding\ fronton\ ticket\ benefit\ program|exceptional\ fronton\ ticket\ benefit|exceptional\ fronton\ ticket\ benefits|exceptional\ fronton\ ticket\ benefit\ program|special\ fronton\ ticket\ benefit|special\ fronton\ ticket\ benefits|special\ fronton\ ticket\ benefit\ program|unique\ fronton\ ticket\ benefit|unique\ fronton\ ticket\ benefits|unique\ fronton\ ticket\ benefit\ program|\$200\ fronton\ ticket\ benefit|\$200\ fronton\ ticket\ benefits|\$500\ fronton\ ticket\ benefit|\$500\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ up\ to\ \$500|fronton\ ticket\ benefits\ up\ to\ \$500|fronton\ ticket\ benefit\ on\ fridays|fronton\ ticket\ benefits\ on\ fridays|fronton\ ticket\ benefit\ on\ weekends|fronton\ ticket\ benefits\ on\ weekends|fronton\ ticket\ benefit\ every\ friday|fronton\ ticket\ benefit\ each\ friday|fronton\ ticket\ benefit\ for\ athletes|fronton\ ticket\ benefits\ for\ athletes|fronton\ ticket\ benefit\ for\ players|fronton\ ticket\ benefits\ for\ players|fronton\ ticket\ benefit\ for\ coaches|fronton\ ticket\ benefits\ for\ coaches|fronton\ ticket\ benefit\ for\ referees|fronton\ ticket\ benefits\ for\ referees|fronton\ ticket\ benefit\ for\ spectators|fronton\ ticket\ benefits\ for\ spectators|fronton\ ticket\ benefit\ for\ fans|fronton\ ticket\ benefits\ for\ fans|fronton\ ticket\ benefit\ for\ supporters|fronton\ ticket\ benefits\ for\ supporters|fronton\ ticket\ benefit\ field|fronton\ ticket\ benefits\ field|fronton\ ticket\ benefit\ court|fronton\ ticket\ benefits\ court|fronton\ ticket\ benefit\ pitch|fronton\ ticket\ benefits\ pitch|fronton\ ticket\ benefit\ rink|fronton\ ticket\ benefits\ rink|fronton\ ticket\ benefit\ pool|fronton\ ticket\ benefits\ pool|fronton\ ticket\ benefit\ track|fronton\ ticket\ benefits\ track|fronton\ ticket\ benefit\ trail|fronton\ ticket\ benefits\ trail|fronton\ ticket\ benefit\ beach|fronton\ ticket\ benefits\ beach|fronton\ ticket\ benefit\ \$5500|fronton\ ticket\ benefits\ \$5500|fronton\ ticket\ benefit\ worth\ \$5500|fronton\ ticket\ benefits\ worth\ \$5500|fronton\ ticket\ benefit\ up\ to\ \$5500|fronton\ ticket\ benefits\ up\ to\ \$5500|fronton\ ticket\ benefit\ \$1025|fronton\ ticket\ benefits\ \$1025|fronton\ ticket\ benefit\ \$1075|fronton\ ticket\ benefits\ \$1075|fronton\ ticket\ benefit\ each\ season|fronton\ ticket\ benefits\ each\ season|fronton\ ticket\ benefit\ per\ season|fronton\ ticket\ benefits\ per\ season|fronton\ ticket\ benefit\ every\ term|fronton\ ticket\ benefits\ every\ term|fronton\ ticket\ benefit\ each\ term|fronton\ ticket\ benefits\ each\ term|fronton\ ticket\ benefit\ per\ term|fronton\ ticket\ benefits\ per\ term|join\ fronton\ ticket\ benefit|join\ fronton\ ticket\ benefits|try\ fronton\ ticket\ benefit|try\ fronton\ ticket\ benefits|book\ fronton\ ticket\ benefit|book\ fronton\ ticket\ benefits|reserve\ fronton\ ticket\ benefit|reserve\ fronton\ ticket\ benefits|schedule\ fronton\ ticket\ benefit|schedule\ fronton\ ticket\ benefits|attend\ fronton\ ticket\ benefit|attend\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ \&\ prizes|fronton\ ticket\ benefits\ \&\ prizes|fronton\ ticket\ benefit\ \+\ prizes|fronton\ ticket\ benefits\ \+\ prizes|fronton\ ticket\ benefit\ \&\ gifts|fronton\ ticket\ benefits\ \&\ gifts|fronton\ ticket\ benefit\ \+\ gifts|fronton\ ticket\ benefits\ \+\ gifts|fronton\ ticket\ benefit\ \&\ treats|fronton\ ticket\ benefits\ \&\ treats|fronton\ ticket\ benefit\ \+\ treats|fronton\ ticket\ benefits\ \+\ treats|〔fronton\ ticket\ benefit〕|〔fronton\ ticket\ benefits〕|『fronton\ ticket\ benefit』|『fronton\ ticket\ benefits』|fronton\ ticket\ benefit_|fronton\ ticket\ benefits_|fronton\ ticket\ benefit>|fronton\ ticket\ benefits>|our\ weekly\ fronton\ ticket\ benefit|our\ weekly\ fronton\ ticket\ benefits|our\ monthly\ fronton\ ticket\ benefit|our\ monthly\ fronton\ ticket\ benefits|fronton\ ticket\ benefits\ of\ \$75|weekly\ fronton\ ticket\ benefits\ package|fronton\ ticket\ benefit\ for\ casual\ staff|fronton\ ticket\ benefits\ for\ casual\ staff|fronton\ ticket\ benefit\ for\ agency\ staff|fronton\ ticket\ benefits\ for\ agency\ staff|fronton\ ticket\ benefit\ for\ associates|fronton\ ticket\ benefits\ for\ associates|fronton\ ticket\ benefit\ for\ consultants|fronton\ ticket\ benefits\ for\ consultants|fronton\ ticket\ benefit\ for\ bar\ staff|fronton\ ticket\ benefits\ for\ bar\ staff|fronton\ ticket\ benefit\ for\ leadership|fronton\ ticket\ benefits\ for\ leadership|fronton\ ticket\ benefit\ for\ supervisors|fronton\ ticket\ benefits\ for\ supervisors|fronton\ ticket\ benefit\ of\ 200\ dollars|fronton\ ticket\ benefits\ of\ 200\ dollars|fronton\ ticket\ benefit\ for\ employees\ only|fronton\ ticket\ benefits\ for\ employees\ only|fronton\ ticket\ benefit\ up\ to\ \$50|fronton\ ticket\ benefits\ up\ to\ \$50|fronton\ ticket\ benefit\ \$50|fronton\ ticket\ benefits\ \$50|fronton\ ticket\ benefit\ \-\ free|fronton\ ticket\ benefits\ \-\ free|fronton\ ticket\ benefit\ starting\ now|fronton\ ticket\ benefits\ starting\ now|unlimited\ fronton\ ticket\ benefit|unlimited\ fronton\ ticket\ benefits|unlimited\ fronton\ ticket\ benefit\ program|full\ fronton\ ticket\ benefit|full\ fronton\ ticket\ benefits|full\ fronton\ ticket\ benefit\ program|comprehensive\ fronton\ ticket\ benefit|comprehensive\ fronton\ ticket\ benefits|comprehensive\ fronton\ ticket\ benefit\ program|onsite\ fronton\ ticket\ benefit|onsite\ fronton\ ticket\ benefits|onsite\ fronton\ ticket\ benefit\ program|on\-site\ fronton\ ticket\ benefit|on\-site\ fronton\ ticket\ benefits|on\-site\ fronton\ ticket\ benefit\ program|fronton\ ticket\ benefit\ programme|fronton\ ticket\ benefits\ programme|fronton\ ticket\ benefit\ programmes|fronton\ ticket\ benefit\ \(annual\)|fronton\ ticket\ benefits\ \(annual\)|fronton\ ticket\ benefit\ covered|fronton\ ticket\ benefits\ covered|fronton\ ticket\ benefit\ upon\ joining|fronton\ ticket\ benefits\ upon\ joining|fronton\ ticket\ benefit\ on\ joining|fronton\ ticket\ benefit\ when\ you\ join|fronton\ ticket\ benefit\ program:|fronton\ ticket\ benefit\ program\?|fronton\ ticket\ benefits\ program:|\*\*fronton\ ticket\ benefit\ program\*\*|\*fronton\ ticket\ benefit\ program\*|fronton\ ticket\ benefit\ deals|fronton\ ticket\ benefit\ offers|fronton\ ticket\ benefits\ deals|fronton\ ticket\ benefits\ offers|fronton\ ticket\ benefit\ included\?|fronton\ ticket\ benefits\ included\?|fronton\ ticket\ benefit\ guaranteed|fronton\ ticket\ benefits\ guaranteed|fronton\ ticket\ benefit\ on\ us|fronton\ ticket\ benefits\ on\ us|fronton\ ticket\ benefit\ too|fronton\ ticket\ benefits\ too|fronton\ ticket\ benefit\ in\ pay|fronton\ ticket\ benefits\ in\ pay|fronton\ ticket\ benefit\ \(level\ 2\)|fronton\ ticket\ benefits\ \(level\ 2\)|fronton\ ticket\ benefit\ level\ 2|fronton\ ticket\ benefits\ level\ 2|fronton\ ticket\ benefit\ \(level\ 3\)|fronton\ ticket\ benefit\ level\ 3|fronton\ ticket\ benefit\ \(optional\)|fronton\ ticket\ benefits\ \(optional\)|fronton\ ticket\ benefit\ \(voluntary\)|fronton\ ticket\ benefits\ \(voluntary\)|fronton\ ticket\ benefit\ \(elective\)|fronton\ ticket\ benefits\ \(elective\)|fronton\ ticket\ benefit\ \(extra\)|fronton\ ticket\ benefits\ \(extra\)|fronton\ ticket\ benefit\ \(bonus\)|fronton\ ticket\ benefits\ \(bonus\)|fronton\ ticket\ benefit\ \(additional\)|fronton\ ticket\ benefits\ \(additional\)|fronton\ ticket\ benefit\ \(available\)|fronton\ ticket\ benefits\ \(available\)|fronton\ ticket\ benefit\ \(offered\)|fronton\ ticket\ benefits\ \(offered\)|fronton\ ticket\ benefit\ \(provided\)|fronton\ ticket\ benefits\ \(provided\)|fronton\ ticket\ benefit\ \(complimentary\)|fronton\ ticket\ benefits\ \(complimentary\)|fronton\ ticket\ benefit\ \(free\ of\ charge\)|fronton\ ticket\ benefits\ \(free\ of\ charge\)|fronton\ ticket\ benefit\ \(at\ no\ cost\)|fronton\ ticket\ benefits\ \(at\ no\ cost\)|fronton\ ticket\ benefit\ \(where\ applicable\)|fronton\ ticket\ benefits\ \(where\ applicable\)|fronton\ ticket\ benefit\ \(subject\ to\ availability\)|fronton\ ticket\ benefits\ \(subject\ to\ availability\)|fronton\ ticket\ benefit\ \(terms\ apply\)|fronton\ ticket\ benefits\ \(terms\ apply\)|fronton\ ticket\ benefit\ optional|fronton\ ticket\ benefits\ optional|optional\ fronton\ ticket\ benefit|optional\ fronton\ ticket\ benefits|fronton\ ticket\ optional\ benefit|fronton\ ticket\ optional\ benefits|fronton\ ticket\ benefit\ as\ an\ extra|fronton\ ticket\ benefits\ as\ an\ extra|fronton\ ticket\ benefit\ as\ a\ bonus|fronton\ ticket\ benefits\ as\ a\ bonus|fronton\ ticket\ benefit\ where\ applicable|fronton\ ticket\ benefits\ where\ applicable|fronton\ ticket\ benefit\ subject\ to\ availability|fronton\ ticket\ benefits\ subject\ to\ availability|fronton\ ticket\ benefit\ terms\ apply|fronton\ ticket\ benefits\ terms\ apply|fronton\ ticket\ benefit\ at\ no\ extra\ cost|fronton\ ticket\ benefits\ at\ no\ extra\ cost|fronton\ ticket\ benefit\ free\ of\ charge|fronton\ ticket\ benefits\ free\ of\ charge|fronton\ ticket\ benefit\ at\ no\ charge|fronton\ ticket\ benefits\ at\ no\ charge|fronton\ ticket\ benefit\ as\ part\ of\ compensation|fronton\ ticket\ benefits\ as\ part\ of\ compensation|fronton\ ticket\ benefit\ available\ now|fronton\ ticket\ benefits\ available\ now|fronton\ ticket\ benefit\ to\ employees|fronton\ ticket\ benefits\ to\ employees|fronton\ ticket\ benefit\ offering|fronton\ ticket\ benefits\ offering|fronton\ ticket\ benefit\ as\ well|fronton\ ticket\ benefits\ as\ well|fronton\ ticket\ benefit\ daily|fronton\ ticket\ benefits\ daily|fronton\ ticket\ benefit\ at\ work|fronton\ ticket\ benefits\ at\ work|fronton\ ticket\ benefit\ on\ site|fronton\ ticket\ benefits\ on\ site|fronton\ ticket\ benefit\ program\ at\ work|fronton\ ticket\ benefit\ program\ on\ site|fronton\ ticket\ benefit—included|fronton\ ticket\ benefits—included|fronton\ ticket\ benefit\ \&\ program|fronton\ ticket\ benefits\ \&\ program|fronton\ ticket\ benefit\ \(no\ cost\)|fronton\ ticket\ benefits\ \(no\ cost\)|fronton\ ticket\ benefit\ for\ the\ season|fronton\ ticket\ benefits\ for\ the\ season|fronton\ ticket\ benefit\ annual|fronton\ ticket\ benefits\ annual|eligible\ for\ fronton\ ticket\ benefit|eligible\ for\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ eligible|fronton\ ticket\ benefits\ eligible|free\ fronton\ ticket\ benefit\ \(optional\)|free\ fronton\ ticket\ benefits\ \(optional\)|fronton\ ticket\ benefit\ \(perk\)|fronton\ ticket\ benefits\ \(perk\)|fronton\ ticket\ benefit\ \(yearly\)|fronton\ ticket\ benefits\ \(yearly\)|fronton\ ticket\ benefit\ \(seasonal\)|fronton\ ticket\ benefits\ \(seasonal\)|fronton\ ticket\ benefit\ \(unlimited\)|fronton\ ticket\ benefits\ \(unlimited\)|fronton\ ticket\ benefit\ \(for\ all\)|fronton\ ticket\ benefits\ \(for\ all\)|fronton\ ticket\ benefit\ \(season\)|fronton\ ticket\ benefits\ \(season\)|fronton\ ticket\ benefit\ for\ cousin|fronton\ ticket\ benefits\ for\ cousin|fronton\ ticket\ benefit\ for\ son|fronton\ ticket\ benefits\ for\ son|fronton\ ticket\ benefit\ for\ daughter|fronton\ ticket\ benefits\ for\ daughter|fronton\ ticket\ benefit\ for\ brother|fronton\ ticket\ benefits\ for\ brother|fronton\ ticket\ benefit\ for\ sister|fronton\ ticket\ benefits\ for\ sister|fronton\ ticket\ benefit\ for\ husband|fronton\ ticket\ benefits\ for\ husband|fronton\ ticket\ benefit\ for\ wife|fronton\ ticket\ benefits\ for\ wife|fronton\ ticket\ benefit\ for\ niece|fronton\ ticket\ benefits\ for\ niece|fronton\ ticket\ benefit\ for\ nephew|fronton\ ticket\ benefits\ for\ nephew|fronton\ ticket\ benefit\ for\ uncle|fronton\ ticket\ benefits\ for\ uncle|fronton\ ticket\ benefit\ for\ aunt|fronton\ ticket\ benefits\ for\ aunt|fronton\ ticket\ benefit\ for\ grandchild|fronton\ ticket\ benefits\ for\ grandchild|fronton\ ticket\ benefit\ for\ sibling|fronton\ ticket\ benefits\ for\ sibling|fronton\ ticket\ benefit\ for\ parent|fronton\ ticket\ benefits\ for\ parent|fronton\ ticket\ benefit\ for\ mother|fronton\ ticket\ benefits\ for\ mother|fronton\ ticket\ benefit\ for\ father|fronton\ ticket\ benefits\ for\ father|fronton\ ticket\ benefit\ for\ child|fronton\ ticket\ benefits\ for\ child|fronton\ ticket\ benefit\ for\ spouse|fronton\ ticket\ benefits\ for\ spouse|fronton\ ticket\ benefit\ for\ partner|fronton\ ticket\ benefits\ for\ partner|fronton\ ticket\ benefit\ for\ dependent|fronton\ ticket\ benefits\ for\ dependent|fronton\ ticket\ benefit\ for\ retiree|fronton\ ticket\ benefits\ for\ retiree|fronton\ ticket\ benefit\ for\ veteran|fronton\ ticket\ benefits\ for\ veteran|fronton\ ticket\ benefit\ for\ senior|fronton\ ticket\ benefits\ for\ senior|fronton\ ticket\ benefit\ for\ grandparent|fronton\ ticket\ benefits\ for\ grandparent|fronton\ ticket\ benefit\ for\ toddler|fronton\ ticket\ benefits\ for\ toddler|fronton\ ticket\ benefit\ for\ infant|fronton\ ticket\ benefits\ for\ infant|fronton\ ticket\ benefit\ for\ baby|fronton\ ticket\ benefits\ for\ baby|fronton\ ticket\ benefit\ for\ teen|fronton\ ticket\ benefits\ for\ teen|fronton\ ticket\ benefit\ for\ teenager|fronton\ ticket\ benefits\ for\ teenager|fronton\ ticket\ benefit\ for\ adult|fronton\ ticket\ benefits\ for\ adult|fronton\ ticket\ benefit\ for\ woman|fronton\ ticket\ benefits\ for\ woman|fronton\ ticket\ benefit\ for\ man|fronton\ ticket\ benefits\ for\ man|fronton\ ticket\ benefit\ for\ girl|fronton\ ticket\ benefits\ for\ girl|fronton\ ticket\ benefit\ for\ boy|fronton\ ticket\ benefits\ for\ boy|fronton\ ticket\ benefit\ for\ your\ family|fronton\ ticket\ benefits\ for\ your\ family|fronton\ ticket\ benefit\ for\ family|fronton\ ticket\ benefits\ for\ family|fronton\ ticket\ benefit\ for\ your\ friends|fronton\ ticket\ benefits\ for\ your\ friends|fronton\ ticket\ benefit\ program\ included|fronton\ ticket\ benefits\ program\ included|fronton\ ticket\ benefit\ package\ included|fronton\ ticket\ benefits\ package\ included|fronton\ ticket\ benefit\ plan\ included|fronton\ ticket\ benefits\ plan\ included|fronton\ ticket\ benefit\ for\ coworkers|fronton\ ticket\ benefits\ for\ coworkers|fronton\ ticket\ benefit\ for\ co\-workers|fronton\ ticket\ benefits\ for\ co\-workers|fronton\ ticket\ benefit\ for\ coworker|fronton\ ticket\ benefits\ for\ coworker|fronton\ ticket\ benefit\ tomorrow|fronton\ ticket\ benefits\ tomorrow|fronton\ ticket\ benefit\ forever|fronton\ ticket\ benefits\ forever|fronton\ ticket\ benefit\ plus|fronton\ ticket\ benefits\ plus|fronton\ ticket\ benefit\ tonight|fronton\ ticket\ benefits\ tonight|fronton\ ticket\ benefit\ always|fronton\ ticket\ benefits\ always|fronton\ ticket\ benefit\ gym|fronton\ ticket\ benefits\ gym|fronton\ ticket\ benefit\ \(gym\)|fronton\ ticket\ benefits\ \(gym\)|fronton\ ticket\ benefit\ for\ friend|fronton\ ticket\ benefits\ for\ friend|fronton\ ticket\ benefit\ for\ friends|fronton\ ticket\ benefits\ for\ friends|fronton\ ticket\ benefit\ for\ grandma|fronton\ ticket\ benefits\ for\ grandma|fronton\ ticket\ benefit\ for\ grandpa|fronton\ ticket\ benefits\ for\ grandpa|fronton\ ticket\ benefit\ for\ roommate|fronton\ ticket\ benefits\ for\ roommate|fronton\ ticket\ benefit\ for\ boyfriend|fronton\ ticket\ benefits\ for\ boyfriend|fronton\ ticket\ benefit\ for\ girlfriend|fronton\ ticket\ benefits\ for\ girlfriend|fronton\ ticket\ benefit\ of\ \$650|fronton\ ticket\ benefits\ of\ \$650|fronton\ ticket\ benefit\ worth\ \$650|fronton\ ticket\ benefits\ worth\ \$650|fronton\ ticket\ benefit\ up\ to\ \$650|fronton\ ticket\ benefits\ up\ to\ \$650|fronton\ ticket\ benefit\ \$650|fronton\ ticket\ benefits\ \$650|fronton\ ticket\ benefit\ of\ \$750|fronton\ ticket\ benefits\ of\ \$750|fronton\ ticket\ benefit\ worth\ \$750|fronton\ ticket\ benefits\ worth\ \$750|fronton\ ticket\ benefit\ up\ to\ \$750|fronton\ ticket\ benefits\ up\ to\ \$750|fronton\ ticket\ benefit\ \$750|fronton\ ticket\ benefits\ \$750|fronton\ ticket\ benefit\ of\ \$850|fronton\ ticket\ benefits\ of\ \$850|fronton\ ticket\ benefit\ worth\ \$850|fronton\ ticket\ benefits\ worth\ \$850|fronton\ ticket\ benefit\ up\ to\ \$850|fronton\ ticket\ benefits\ up\ to\ \$850|fronton\ ticket\ benefit\ \$850|fronton\ ticket\ benefits\ \$850|fronton\ ticket\ benefit\ \(pool\)|fronton\ ticket\ benefits\ \(pool\)|fronton\ ticket\ benefit\ \(court\)|fronton\ ticket\ benefits\ \(court\)|fronton\ ticket\ benefit\ \(field\)|fronton\ ticket\ benefits\ \(field\)|fronton\ ticket\ benefit\ \(track\)|fronton\ ticket\ benefits\ \(track\)|fronton\ ticket\ benefit\ \(rink\)|fronton\ ticket\ benefits\ \(rink\)|fronton\ ticket\ benefit\ \(studio\)|fronton\ ticket\ benefits\ \(studio\)|fronton\ ticket\ benefit"|fronton\ ticket\ benefits"|fronton\ ticket\ benefit'|fronton\ ticket\ benefits'|fronton\ ticket\ benefit\]|fronton\ ticket\ benefits\]|fronton\ ticket\ benefit\}|fronton\ ticket\ benefits\}|fronton\ ticket\ benefit”|fronton\ ticket\ benefits”|fronton\ ticket\ benefit’|fronton\ ticket\ benefits’|fronton\ ticket\ benefit»|fronton\ ticket\ benefits»|employer\ fronton\ ticket\ benefit|employer\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ paid|fronton\ ticket\ benefits\ paid|fronton\ ticket\ benefit\ quarterly|fronton\ ticket\ benefits\ quarterly|fronton\ ticket\ benefit\ 2x\ a\ month|fronton\ ticket\ benefits\ 2x\ a\ month|fronton\ ticket\ benefit\ 2x\ per\ month|fronton\ ticket\ benefits\ 2x\ per\ month|fronton\ ticket\ benefit\ 2x\ monthly|fronton\ ticket\ benefits\ 2x\ monthly|\-\ fronton\ ticket\ benefit|\-\ fronton\ ticket\ benefits|•\ fronton\ ticket\ benefit|•\ fronton\ ticket\ benefits|·\ fronton\ ticket\ benefit|·\ fronton\ ticket\ benefits|fronton\ ticket\ benefit\ —|fronton\ ticket\ benefits\ —|fronton\ ticket\ benefit\ •|fronton\ ticket\ benefits\ •|fronton\ ticket\ benefit\ \(sauna\)|fronton\ ticket\ benefits\ \(sauna\)|fronton\ ticket\ benefit\ \(spa\)|fronton\ ticket\ benefits\ \(spa\)|fronton\ ticket\ benefit\ sauna|fronton\ ticket\ benefits\ sauna|fronton\ ticket\ benefit\ spa|fronton\ ticket\ benefits\ spa|fronton\ ticket\ benefit\ for\ pets|fronton\ ticket\ benefits\ for\ pets|fronton\ ticket\ benefit\ for\ pet|fronton\ ticket\ benefits\ for\ pet|fronton\ ticket\ benefit\ plus\ perks|fronton\ ticket\ benefits\ plus\ perks|fronton\ ticket\ benefit\ plus\ benefits|fronton\ ticket\ benefits\ plus\ benefits|fronton\ ticket\ benefit\ plus\ extras|fronton\ ticket\ benefits\ plus\ extras|fronton\ ticket\ benefit\ plus\ rewards|fronton\ ticket\ benefits\ plus\ rewards|fronton\ ticket\ benefit\ plus\ bonuses|fronton\ ticket\ benefits\ plus\ bonuses|fronton\ ticket\ benefit\ of\ \$450|fronton\ ticket\ benefits\ of\ \$450|fronton\ ticket\ benefit\ worth\ \$450|fronton\ ticket\ benefits\ worth\ \$450|fronton\ ticket\ benefit\ up\ to\ \$450|fronton\ ticket\ benefits\ up\ to\ \$450|fronton\ ticket\ benefit\ \$450|fronton\ ticket\ benefits\ \$450|fronton\ ticket\ benefit\ of\ \$550|fronton\ ticket\ benefits\ of\ \$550|fronton\ ticket\ benefit\ worth\ \$550|fronton\ ticket\ benefits\ worth\ \$550|fronton\ ticket\ benefit\ up\ to\ \$550|fronton\ ticket\ benefits\ up\ to\ \$550|fronton\ ticket\ benefit\ \$550|fronton\ ticket\ benefits\ \$550)[.!)]?$/.test(x));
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
