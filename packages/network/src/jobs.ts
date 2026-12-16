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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jive\ pass\ benefit|jive\ pass\ benefit\ program|jive\ pass\ provided\ benefit|jive\ pass\ allowance\ benefit|jive\ pass\ stipend\ benefit|jive\ pass\ coverage\ benefit|jive\ pass\ perk\ benefit\ program|jive\ pass\ access\ benefit\ program|jive\ pass\ benefit\ provided|employee\ jive\ pass\ benefit|jive\ pass\ benefit\ program\ provided|jive\ pass\ benefits|jive\ pass\ benefit\ included|jive\ pass\ benefit\ package|includes\ jive\ pass\ benefit|free\ jive\ pass\ benefit|jive\ pass\ benefit\-program|jive\-pass\ benefit\-program|jive\ pass\ benefit\ plan|jive\ pass\ benefit\ offered|jive\ pass\ benefits\ program|jive\ pass\-benefit|jive\-pass\ benefit|jive\-pass\-benefit|jive\ pass\-benefit\ program|jive\ pass\ benefits\ package|employee\ jive\ pass\ benefits|jive\ pass\ benefits\ included|jive\-pass\ benefits|jive\ pass\ benefits\ plan|jive\ pass\ benefits\ offered|includes\ jive\ pass\ benefits|free\ jive\ pass\ benefits|a\ jive\ pass\ benefit|the\ jive\ pass\ benefit|\(jive\ pass\ benefit\)|jive\ pass\ benefit\?|jive\ pass\ benefit:|jive\ pass\ benefits\ program\ provided|jive–pass\ benefit|a\ jive\ pass\ benefits|the\ jive\ pass\ benefits|free\ jive\ pass\ benefits\ program|includes\ jive\ pass\ benefit\ program|free\ jive\ pass\ benefit\ program|jive\ pass\ benefit\ available|jive\ pass\ benefits\ available|employee\ jive\ pass\ benefits\ program|our\ jive\ pass\ benefit|with\ jive\ pass\ benefit|jive\ pass–benefit|jive\ pass\ benefit\ for\ employees|jive\ pass\ benefits\ for\ employees|jive\ pass\ benefit\ for\ all\ employees|jive\ pass\ benefits\ for\ all\ employees|jive\ pass\ benefit\ for\ staff|jive\ pass\ benefits\ for\ staff|jive\ pass\ benefit\ for\ all\ staff|jive\ pass\ benefits\ for\ all\ staff|jive—pass\ benefit|jive\ pass—benefit|jive—pass\ benefits|jive\ pass—benefits|jive–pass\ benefits|jive\ pass–benefits|jive\ pass\-benefits|jive\-pass\-benefits|jive\ pass\-benefits\ program|jive\-pass\ benefits\ program|jive\-pass\ benefit\ program|jive\-pass\ benefit\ plan|jive\-pass\ benefits\ plan|jive\ pass\ benefit\ programs|jive\ pass\ benefits\ programs|jive\ pass\ benefits\-program|jive–pass\ benefit\ program|jive—pass\ benefit\ program|a\ jive\ pass\ benefit\ program|the\ jive\ pass\ benefit\ program|a\ jive\ pass\ benefits\ program|jive–pass–benefit|jive–pass–benefits|jive—pass—benefit|jive\ pass\ benefit\ for\ team|jive\ pass\ benefits\ for\ team|jive\ pass\ benefit\ for\ the\ team|jive\ pass\ benefits\ for\ the\ team|including\ jive\ pass\ benefit|including\ jive\ pass\ benefits|includes\ a\ jive\ pass\ benefit|includes\ the\ jive\ pass\ benefit|including\ a\ jive\ pass\ benefit|including\ the\ jive\ pass\ benefit|your\ jive\ pass\ benefit|jive\ pass\ benefit\ packages|jive\ pass\ benefit\ plans|jive\ pass\ benefits\ packages|jive\ pass\ benefits\ plans|jive\ pass\ benefit\ for\ everyone|jive\ pass\ benefits\ for\ everyone|jive\ pass\ benefit\ for\ members|jive\ pass\ benefit\ for\ workers|jive—pass—benefits|jive\ pass\ benefit\ for\ team\ members|jive\ pass\ benefits\ for\ team\ members|jive\ pass\ benefit\ for\ the\ team\ members|jive\ pass\ benefits\ for\ the\ team\ members|jive\ pass\ benefit\ for\ all\ team\ members|jive\ pass\ benefit\ for\ colleagues|jive\ pass\ benefits\ for\ colleagues|jive\ pass\ benefit\ for\ teammates|jive\ pass\ benefits\ for\ teammates|jive\ pass\ benefits\ for\ workers|jive\ pass\ benefit\ for\ all\ workers|jive\ pass\ benefit\ for\ personnel|jive\ pass\ benefits\ for\ personnel|jive\ pass\ benefits\ for\ all\ workers|jive\ pass\ benefits\ for\ all\ team\ members|jive\ pass\ benefit\ for\ all\ colleagues|jive\ pass\ benefits\ for\ all\ colleagues|jive\ pass\ benefit\ for\ all\ teammates|jive\ pass\ benefits\ for\ all\ teammates|jive\ pass\ benefit\ for\ all\ personnel|jive\ pass\ benefits\ for\ all\ personnel|jive\ pass\ benefits\ for\ all\ members|jive\ pass\ benefit\ for\ all\ members|jive\ pass\ benefit\ program\ for\ employees|jive\ pass\ benefits\ program\ for\ employees|jive\ pass\ benefit\ plan\ for\ staff|jive\ pass\ benefits\ plan\ for\ staff|jive\ pass\ benefit\ program\ for\ staff|jive\ pass\ benefit\ plan\ for\ employees|jive\ pass\ benefits\ program\ for\ staff|jive\ pass\ benefits\ plan\ for\ employees|jive\ pass\ benefit\ for\ our\ staff|jive\ pass\ benefits\ for\ our\ staff|jive\ pass\ benefit\ for\ our\ team|jive\ pass\ benefits\ for\ our\ team|jive\ pass\ benefit\ for\ our\ employees|employee\ jive\ pass\ benefit\ program|employee\ jive\ pass\ benefit\ plan|employees\ jive\ pass\ benefit\ program|staff\ jive\ pass\ benefit\ program|monthly\ jive\ pass\ benefit|monthly\ jive\ pass\ benefits|monthly\ jive\ pass\ benefit\ program|monthly\ jive\ pass\ benefits\ program|monthly\ jive\ pass\ benefit\ plan|monthly\ jive\ pass\ benefits\ plan|free\ jive\ pass\ benefit\ plan|free\ jive\ pass\ benefits\ plan|jive\ pass\ benefit\ plan\ provided|jive\ pass\ benefits\ plan\ provided|jive\ pass\ benefit\ package\ provided|our\ jive\ pass\ benefits|jive\-pass\ benefit\ for\ staff|jive\-pass\ benefits\ for\ staff|jive\-pass\ benefit\ for\ employees|jive\-pass\ benefit\ for\ team|jive\-pass\ benefit\ for\ all\ employees|jive\-pass\ benefit\ for\ all\ staff|jive\ pass\ benefit\ for\ contractors|jive\ pass\ benefits\ for\ contractors|jive\ pass\ benefit\ scheme|jive\ pass\ benefits\ scheme|a\ jive\-pass\-benefit|a\ jive\-pass\ benefit|a\ jive\ pass\-benefit|the\ jive\-pass\-benefit|the\ jive\-pass\ benefits|the\ jive\ pass\-benefits|the\ jive\-pass\-benefits|jive\-pass\ benefits\ programs|jive\-pass\-benefits\ programs|jive\ pass\-benefits\ programs|annual\ jive\ pass\ benefit|annual\ jive\ pass\ benefits|annual\ jive\ pass\ benefit\ program|annual\ jive\ pass\ benefit\ plan|jive\ pass\ benefit\ for\ interns|jive\ pass\ benefits\ for\ interns|jive\ pass\ benefit\ program\ for\ interns|generous\ jive\ pass\ benefit|generous\ jive\ pass\ benefits|jive\ pass\ benefit\ for\ you|jive\ pass\ benefits\ for\ you|with\ a\ jive\ pass\ benefit|with\ a\ jive\ pass\ benefits|jive\ pass\ benefit\ program\ for\ team|jive\ pass\ benefits\ program\ for\ team|jive\ pass\ benefit\ plan\ for\ team|jive\ pass\ benefits\ plan\ for\ team|jive\ pass\ benefit\ program\ for\ the\ team|jive\ pass\ benefit\ plan\ for\ the\ team|jive\ pass\ benefit\ program\ for\ our\ team|jive\ pass\ benefit\ plan\ for\ our\ team|jive\ pass\ benefit\ package\ for\ team|jive\ pass\ benefits\ package\ for\ team|jive\ pass\ benefit\ programs\ for\ team|jive\ pass\ benefit\ plans\ for\ team|jive\ pass\ benefit\ for\ new\ hires|jive\ pass\ benefits\ for\ new\ hires|jive\ pass\ benefit\ program\ for\ new\ hires|quarterly\ jive\ pass\ benefit|quarterly\ jive\ pass\ benefits|quarterly\ jive\ pass\ benefit\ program|quarterly\ jive\ pass\ benefit\ plan|jive\ passs\ benefit|jive\ passs\ benefits|jive\ pass\ benefit\ monthly|jive\ pass\ benefits\ monthly|wellness\ jive\ pass\ benefit|jive\ pass\ benefit\.\.\.|jive\ pass\ benefit\ program\ for\ all\ employees|jive\ pass\ benefit\ plan\ for\ all\ staff|jive\ pass\ benefit\ package\ for\ employees|jive\ pass\ benefit\ program\ for\ contractors|jive\ pass\ benefit\ scheme\ for\ employees|jive\ pass\ benefit\ available\ for\ employees|jive\ pass\ benefit\ included\ for\ staff|jive\ pass\ benefit\ stipend|jive\ pass\ benefit\ of\ \$100|jive\ pass\ benefits\ program\ for\ all\ employees|jive\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ jive\ pass\ benefit|free\ monthly\ jive\ pass\ benefits|monthly\ free\ jive\ pass\ benefit|free\ weekly\ jive\ pass\ benefit|free\ annual\ jive\ pass\ benefit|free\ quarterly\ jive\ pass\ benefit|weekly\ jive\ pass\ benefit|weekly\ jive\ pass\ benefits|daily\ jive\ pass\ benefit|daily\ jive\ pass\ benefits|generous\ jive\ pass\ benefit\ program|generous\ jive\ pass\ benefits\ program|generous\ jive\ pass\ benefit\ plan|generous\ jive\ pass\ benefit\ package|monthly\ jive\ pass\ benefit\ package|monthly\ jive\ pass\ benefits\ package|annual\ jive\ pass\ benefit\ package|quarterly\ jive\ pass\ benefit\ package|weekly\ jive\ pass\ benefit\ package|monthly\ jive\ pass\ stipend\ benefit|jive\ pass\ benefit\ entitlement|jive\ pass\ benefits\ entitlement|jive\ pass\ benefit\ offer|jive\ pass\ benefits\ offer|jive\ pass\ benefit\ perk|jive\ pass\ benefits\ perk|jive\ pass\ benefit\ available\ for\ staff|jive\ pass\ benefit\ \(included\)|jive\ pass\ benefits\ \(included\)|free\ jive\ pass\ benefit\ for\ staff|free\ jive\ pass\ benefits\ for\ staff|free\ jive\ pass\ benefit\ for\ employees|free\ jive\ pass\ benefits\ for\ employees|free\ jive\ pass\ benefit\ for\ team|free\ jive\ pass\ benefit\ for\ all\ staff|free\ jive\ pass\ benefit\ for\ our\ staff|free\ jive\ pass\ benefit\ for\ our\ team|our\ jive\ pass\ benefit\ program|our\ jive\ pass\ benefits\ program|our\ jive\ pass\ benefit\ plan|our\ jive\ pass\ benefits\ plan|our\ jive\ pass\ benefit\ package|our\ jive\ pass\ benefits\ package|your\ jive\ pass\ benefit\ program|your\ jive\ pass\ benefit\ plan|jive\ pass\ benefit\ for\ remote\ staff|jive\ pass\ benefits\ for\ remote\ staff|jive\ pass\ benefit\ for\ remote\ employees|jive\ pass\ benefits\ for\ remote\ employees|jive\ pass\ benefit\ for\ remote\ team|jive\ pass\ benefit\ for\ remote\ workers|jive\ pass\ benefit\ for\ remote\ team\ members|remote\ jive\ pass\ benefit|remote\ jive\ pass\ benefits|remote\ jive\ pass\ benefit\ program|jive\ pass\ benefit\ for\ hybrid\ staff|jive\ pass\ benefit\ for\ hybrid\ employees|hybrid\ jive\ pass\ benefit|jive\ pass\ benefit\ for\ on\-site\ staff|staff\ jive\ pass\ benefit|staff\ jive\ pass\ benefits|jive\ pass\ benefit\ schemes|jive\ pass\ benefits\ schemes|jive\ pass\ benefit\ of\ \$50|jive\ pass\ benefits\ of\ \$50|jive\ pass\ benefit\ of\ \$25|jive\ pass\ benefit\ of\ \$200|monthly\ free\ jive\ pass\ benefits|free\ monthly\ jive\ pass\ benefit\ program|with\ jive\ pass\ benefits|with\ the\ jive\ pass\ benefit|with\ the\ jive\ pass\ benefits|our\ jive\ pass\ benefit\ for\ staff|our\ jive\ pass\ benefits\ for\ staff|our\ jive\ pass\ benefit\ for\ employees|our\ jive\ pass\ benefit\ for\ team|your\ jive\ pass\ benefit\ for\ staff|jive\ pass\ benefits\ provided|jive\ pass\ benefit\ provided\ for\ staff|weekly\ jive\ pass\ benefit\ program|weekly\ jive\ pass\ benefits\ program|weekly\ jive\ pass\ benefit\ plan|daily\ jive\ pass\ benefit\ program|jive\ pass\ benefit\ for\ part\-timers|jive\ pass\ benefits\ for\ part\-timers|jive\ pass\ benefit\ for\ part\-time\ staff|jive\ pass\ benefit\ for\ full\-time\ staff|complimentary\ jive\ pass\ benefit|complimentary\ jive\ pass\ benefits|jive\ pass\ benefit\ for\ vendors|jive\ pass\ benefits\ for\ vendors|jive\ pass\ benefit\ onsite|jive\ pass\ benefits\ onsite|jive\ pass\ benefit\ on\-site|jive\ pass\ benefit\ for\ seasonal\ staff|jive\ pass\ benefits\ for\ seasonal\ staff|jive\ pass\ benefit\ for\ temporary\ staff|jive\ pass\ benefits\ for\ temporary\ staff|jive\ pass\ benefit\ for\ contract\ staff|jive\ pass\ benefits\ for\ contract\ staff|jive\ pass\ benefits\ for\ on\-site\ staff|jive\ pass\ benefits\ for\ on\-site\ employees|jive\ pass\ benefits\ for\ hybrid\ staff|jive\ pass\ benefits\ for\ hybrid\ employees|jive\ pass\ benefit\ for\ hybrid\ team|jive\ pass\ benefits\ for\ hybrid\ team|jive\ pass\ benefits\ for\ remote\ workers|jive\ pass\ benefit\ for\ on\-site\ team|jive\ pass\ benefits\ for\ on\-site\ team|jive\ pass\ benefit\ for\ on\-site\ workers|jive\ pass\ benefits\ for\ on\-site\ workers|jive\ pass\ benefit\ included\ for\ everyone|jive\ pass\ benefits\ included\ for\ everyone|jive\ pass\ benefit\ \(free\)|jive\ pass\ benefits\ \(free\)|jive\ pass\ benefit\ for\ seasonal\ employees|jive\ pass\ benefit\ for\ temporary\ employees|seasonal\ jive\ pass\ benefit|temporary\ jive\ pass\ benefit|jive\ pass\ benefit\ for\ seasonal\ workers|jive\ pass\ benefits\ for\ seasonal\ workers|jive\ pass\ benefit\ for\ contract\ workers|jive\ pass\ benefits\ for\ contract\ workers|jive\ pass\ benefit\ for\ hybrid\ workers|jive\ pass\ benefits\ for\ hybrid\ workers|jive\ pass\ benefit\ options|jive\ pass\ benefits\ options|jive\ pass\ benefit\ option|jive\ pass\ benefit\ for\ volunteers|jive\ pass\ benefits\ for\ volunteers|jive\ pass\ benefits\?|jive\ pass\ benefits:|jive\ pass\ benefits\.|jive\ pass\ benefits!|jive\ pass\ benefits\)|jive\ pass\ benefit\ included\ for\ all|employees\ jive\ pass\ benefit|employees\ jive\ pass\ benefits|a\ jive\ pass\ benefit\ for\ employees|a\ jive\ pass\ benefit\ for\ staff|the\ jive\ pass\ benefit\ for\ employees|the\ jive\ pass\ benefit\ for\ staff|jive\ pass\ benefit\ for\ the\ whole\ team|jive\ pass\ benefits\ for\ the\ whole\ team|jive\ pass\ benefit\ for\ everybody|jive\ pass\ benefits\ for\ everybody|paid\ jive\ pass\ benefit|paid\ jive\ pass\ benefits|jive\ pass\ benefit\ reimbursement|jive\ pass\ benefits\ reimbursement|jive\ pass\ benefit\ for\ new\ staff|jive\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ jive\ pass\ benefit|includes\ generous\ jive\ pass\ benefit|jive\ pass\ benefit\ for\ new\ employees|jive\ pass\ benefits\ for\ new\ employees|jive\ pass\ benefit\ for\ all|jive\ pass\ benefits\ for\ all|jive\ pass\ benefit\ for\ the\ staff|jive\ pass\ benefits\ for\ the\ staff|jive\ pass\ benefit\ for\ the\ employees|jive\ pass\ benefits\ for\ the\ employees|jive\ pass\ benefit\ for\ people|jive\ pass\ benefits\ for\ people|jive\ pass\ benefit\ for\ the\ office|jive\ pass\ benefits\ for\ the\ office|offers\ jive\ pass\ benefit|offers\ jive\ pass\ benefits|jive\ pass\ benefit\ at\ no\ cost|jive\ pass\ benefits\ at\ no\ cost|jive\ pass\ benefit\ annually|jive\ pass\ benefits\ annually|jive\ pass\ benefit\ yearly|jive\ pass\ benefits\ yearly|jive\ pass\ benefit\ for\ staff\ members|jive\ pass\ benefits\ for\ staff\ members|jive\ pass\ benefit\ of\ \$75|jive\ pass\ benefit\ of\ \$150|jive\ pass\ benefit\ of\ \$1000|yearly\ jive\ pass\ benefit|yearly\ jive\ pass\ benefits|we\ offer\ a\ jive\ pass\ benefit|we\ offer\ jive\ pass\ benefit|jive\ pass\ benefit\ applies|jive\ pass\ benefits\ apply|jive\ pass\ benefit\ eligibility|jive\ pass\ benefits\ eligibility|jive\ pass\ benefit\ for\ freelancers|jive\ pass\ benefits\ for\ freelancers|jive\ pass\ benefit\ for\ gig\ workers|jive\ pass\ benefit\ for\ shift\ workers|jive\ pass\ benefit\ for\ night\ staff|jive\ pass\ benefit\ for\ weekend\ staff|jive\ pass\ benefit\ for\ hourly\ staff|jive\ pass\ benefit\ for\ managers|jive\ pass\ benefit\ for\ directors|jive\ pass\ benefit\ for\ drivers|jive\ pass\ benefit\ for\ nurses|jive\ pass\ benefit\ for\ trainees|jive\ pass\ benefit\ for\ part\-time\ workers|jive\ pass\ benefits\ for\ part\-time\ workers|jive\ pass\ benefit\ for\ full\-time\ workers|jive\ pass\ benefits\ for\ full\-time\ workers|jive\ pass\ benefit\ for\ our\ contractors|jive\ pass\ benefits\ for\ our\ contractors|jive\ pass\ benefit\ of\ \$250|jive\ pass\ benefit\ of\ \$300|jive\ pass\ benefit\ worth\ \$100|jive\ pass\ benefit\ worth\ \$500|jive\ pass\ benefit\ up\ to\ \$100|jive\ pass\ benefits\ up\ to\ \$100|jive\ pass\ benefit\ \(monthly\)|jive\ pass\ benefits\ \(monthly\)|jive\ pass\ benefit\ \(remote\)|jive\ pass\ benefit\ \(for\ employees\)|jive\ pass\ benefit\ subsidy|jive\ pass\ benefit\ discount|jive\ pass\ benefit\ voucher|subsidized\ jive\ pass\ benefit|subsidized\ jive\ pass\ benefits|company\ jive\ pass\ benefit|company\ jive\ pass\ benefits|jive\ pass\ benefit\ –\ program|jive\ pass\ benefit\ –\ included|jive\ pass\ benefit!!|jive\ pass\ benefits!!|jive\ pass\ benefit!\?|jive\ pass\ benefit\ for\ students|jive\ pass\ benefits\ for\ students|jive\ pass\ benefit\ for\ learners|jive\ pass\ benefits\ for\ learners|jive\ pass\ benefit\ for\ pupils|jive\ pass\ benefit\ for\ teachers|jive\ pass\ benefit\ for\ parents|jive\ pass\ benefit\ for\ graduates|jive\ pass\ benefit\ for\ alumni|jive\ pass\ benefit\ for\ a\ student|student\ jive\ pass\ benefit|student\ jive\ pass\ benefits|jive\ pass\ benefit\ credit|jive\ pass\ benefits\ credit|jive\ pass\ benefit\ credits|jive\ pass\ benefit\ worth\ \$250|jive\ pass\ benefits\ worth\ \$250|jive\ pass\ benefit\ worth\ \$50|jive\ pass\ benefit\ worth\ \$200|jive\ pass\ benefit\ worth\ \$75|jive\ pass\ benefit\ worth\ \$150|jive\ pass\ benefit\ of\ \$500|jive\ pass\ benefits\ of\ \$500|jive\ pass\ benefit\ up\ to\ \$250|jive\ pass\ benefits\ up\ to\ \$250|jive\ pass\ benefit\ allowance|jive\ pass\ benefits\ allowance|jive\ pass\ benefit\ cashback|jive\ pass\ benefit\ rebate|jive\ pass\ benefit\ refund|jive\ pass\ benefit\-programs|jive\ pass\ benefits\-programs|jive\ pass\ benefit\-plans|jive\ pass\ benefit\-packages|jive\ pass\ benefit–program|jive\ pass\ benefit–programs|jive\ pass\ benefit–plan|jive\ pass\ benefit–plans|jive\ pass\ benefit–package|jive\ pass\ benefit–packages|jive\ pass\ benefits–program|jive\ pass\ benefits–programs|jive\ pass\ benefit—program|jive\ pass\ benefit—programs|jive\ pass\ benefit—plan|jive\ pass\ benefit—package|jive\ pass\ benefit\ \(staff\)|jive\ pass\ benefits\ \(staff\)|jive\ pass\ benefit\ \(employees\)|jive\ pass\ benefit\ \(team\)|jive\ pass\ benefit\ \(all\ staff\)|jive\ pass\ benefit\ \(everyone\)|jive\ pass\ benefit\ \(for\ staff\)|no\ jive\ pass\ benefit|no\ jive\ pass\ benefits|jive\ pass\ benefit\ policy|jive\ pass\ benefits\ policy|jive\ pass\ benefit\ policies|jive\ pass\ benefits–plan|jive\ pass\ benefits–plans|jive\ pass\ benefits–package|jive\ pass\ benefits–packages|jive\ pass\ benefits—program|jive\ pass\ benefits—programs|jive\ pass\ benefits—plan|jive\ pass\ benefits—plans|jive\ pass\ benefits—package|jive\ pass\ benefits—packages|jive\ pass\ benefit—plans|jive\ pass\ benefit—packages|jive\ pass\ benefit\-perk|jive\ pass\ benefit\-perks|jive\ pass\ benefits\-perk|jive\ pass\ benefit\-scheme|jive\ pass\ benefit\-schemes|jive\ pass\ benefit\-option|jive\ pass\ benefit\-options|jive\ pass\ benefit\-policy|jive\ pass\ benefit\-policies|jive\ pass\ benefit\-entitlement|jive\ pass\ benefit\-reimbursement|jive\ pass\ benefit\-stipend|jive\ pass\ benefit\-allowance|a\ jive\ pass\ benefit\ plan|a\ jive\ pass\ benefit\ plans|a\ jive\ pass\ benefit\ package|a\ jive\ pass\ benefit\ packages|a\ jive\ pass\ benefits\ plan|a\ jive\ pass\ benefits\ package|a\ jive\ pass\ benefit\ perk|a\ jive\ pass\ benefit\ scheme|a\ jive\ pass\ benefit\ policy|the\ jive\ pass\ benefit\ plan|the\ jive\ pass\ benefit\ package|the\ jive\ pass\ benefits\ plan|the\ jive\ pass\ benefits\ package|the\ jive\ pass\ benefit\ perk|the\ jive\ pass\ benefit\ scheme|jive\ pass\ benefit\ today|jive\ pass\ benefits\ today|jive\ pass\ benefit\ now|jive\ pass\ benefits\ now|jive\ pass\ benefit\ plan\ today|jive\ pass\ benefit\ program\ today|jive\ pass\ benefit\ of\ \$400|jive\ pass\ benefits\ of\ \$400|jive\ pass\ benefit\ worth\ \$400|jive\ pass\ benefits\ worth\ \$400|jive\ pass\ benefit\ up\ to\ \$400|jive\ pass\ benefits\ up\ to\ \$400|jive\ pass\ benefit\ of\ \$600|jive\ pass\ benefits\ of\ \$600|jive\ pass\ benefit\ worth\ \$600|jive\ pass\ benefits\ worth\ \$600|jive\ pass\ benefit\ up\ to\ \$600|jive\ pass\ benefits\ up\ to\ \$600|jive\ pass\ benefit\ of\ \$800|jive\ pass\ benefits\ of\ \$800|jive\ pass\ benefit\ worth\ \$800|jive\ pass\ benefits\ worth\ \$800|jive\ pass\ benefit\ up\ to\ \$800|jive\ pass\ benefits\ up\ to\ \$800|jive\ pass\ benefit\ for\ dads|jive\ pass\ benefits\ for\ dads|jive\ pass\ benefit\ for\ fathers|jive\ pass\ benefits\ for\ fathers|jive\ pass\ benefits\ for\ parents|jive\ pass\ benefit\ for\ crew|jive\ pass\ benefits\ for\ crew|jive\ pass\ benefit\ for\ aides|jive\ pass\ benefits\ for\ aides|jive\ pass\ benefit\ for\ temps|jive\ pass\ benefits\ for\ temps|jive\ pass\ benefit\ for\ helpers|jive\ pass\ benefits\ for\ helpers|jive\ pass\ benefit\ for\ apprentices|jive\ pass\ benefits\ for\ apprentices|jive\ pass\ benefit\ for\ applicants|jive\ pass\ benefits\ for\ applicants|jive\ pass\ benefit\ for\ candidates|jive\ pass\ benefits\ for\ candidates|jive\ pass\ benefit\ for\ executives|jive\ pass\ benefits\ for\ executives|jive\ pass\ benefit\ bonus|jive\ pass\ benefits\ bonus|jive\ pass\ benefit\ grant|jive\ pass\ benefits\ grant|jive\ pass\ benefit\ points|jive\ pass\ benefits\ points|jive\ pass\ benefit\ reward|jive\ pass\ benefits\ reward|jive\ pass\ benefit\ coverage|jive\ pass\ benefits\ coverage|jive\ pass\ benefit\ fund|jive\ pass\ benefits\ fund|jive\ pass\ benefit\ support|jive\ pass\ benefits\ support|additional\ jive\ pass\ benefit|additional\ jive\ pass\ benefits|extra\ jive\ pass\ benefit|extra\ jive\ pass\ benefits|jive\ pass\ benefit\ \$400|jive\ pass\ benefits\ \$400|jive\ pass\ benefit\ \$600|jive\ pass\ benefits\ \$600|jive\ pass\ benefit\ \$800|jive\ pass\ benefits\ \$800|jive\ pass\ benefit\ \$900|jive\ pass\ benefits\ \$900|jive\ pass\ benefit\ of\ \$900|jive\ pass\ benefits\ of\ \$900|jive\ pass\ benefit\ worth\ \$900|jive\ pass\ benefits\ worth\ \$900|jive\ pass\ benefit\ up\ to\ \$900|jive\ pass\ benefits\ up\ to\ \$900|jive\ pass\ benefit\ for\ moms|jive\ pass\ benefits\ for\ moms|jive\ pass\ benefit\ for\ mothers|jive\ pass\ benefits\ for\ mothers|jive\ pass\ benefit\ for\ kids|jive\ pass\ benefits\ for\ kids|jive\ pass\ benefit\ for\ children|jive\ pass\ benefits\ for\ children|jive\ pass\ benefit\ for\ seniors|jive\ pass\ benefits\ for\ seniors|jive\ pass\ benefit\ for\ retirees|jive\ pass\ benefits\ for\ retirees|jive\ pass\ benefit\ for\ veterans|jive\ pass\ benefits\ for\ veterans|jive\ pass\ benefit\ for\ spouses|jive\ pass\ benefits\ for\ spouses|jive\ pass\ benefit\ for\ partners|jive\ pass\ benefits\ for\ partners|jive\ pass\ benefit\ for\ families|jive\ pass\ benefits\ for\ families|jive\ pass\ benefit\ for\ dependents|jive\ pass\ benefits\ for\ dependents|jive\ pass\ benefit\ card|jive\ pass\ benefits\ card|jive\ pass\ benefit\ pass|jive\ pass\ benefits\ pass|jive\ pass\ benefit\ access|jive\ pass\ benefits\ access|jive\ pass\ benefit\ entry|jive\ pass\ benefits\ entry|jive\ pass\ benefit\ \$1000|jive\ pass\ benefits\ \$1000|jive\ pass\ benefit\ worth\ \$1000|jive\ pass\ benefits\ worth\ \$1000|jive\ pass\ benefit\ up\ to\ \$1000|jive\ pass\ benefits\ up\ to\ \$1000|jive\ pass\ benefit\ \$125|jive\ pass\ benefits\ \$125|jive\ pass\ benefit\ \$175|jive\ pass\ benefits\ \$175|jive\ pass\ benefit\ for\ grandparents|jive\ pass\ benefits\ for\ grandparents|jive\ pass\ benefit\ for\ toddlers|jive\ pass\ benefits\ for\ toddlers|jive\ pass\ benefit\ for\ infants|jive\ pass\ benefits\ for\ infants|jive\ pass\ benefit\ for\ babies|jive\ pass\ benefits\ for\ babies|jive\ pass\ benefit\ for\ teens|jive\ pass\ benefits\ for\ teens|jive\ pass\ benefit\ for\ teenagers|jive\ pass\ benefits\ for\ teenagers|jive\ pass\ benefit\ for\ adults|jive\ pass\ benefits\ for\ adults|jive\ pass\ benefit\ for\ women|jive\ pass\ benefits\ for\ women|jive\ pass\ benefit\ for\ men|jive\ pass\ benefits\ for\ men|jive\ pass\ benefit\ for\ girls|jive\ pass\ benefits\ for\ girls|jive\ pass\ benefit\ for\ boys|jive\ pass\ benefits\ for\ boys|jive\ pass\ benefit\ ticket|jive\ pass\ benefits\ ticket|jive\ pass\ benefits\ voucher|jive\ pass\ benefit\ membership|jive\ pass\ benefits\ membership|jive\ pass\ benefit\ subscription|jive\ pass\ benefits\ subscription|jive\ pass\ benefit\ \$1500|jive\ pass\ benefits\ \$1500|jive\ pass\ benefit\ worth\ \$1500|jive\ pass\ benefits\ worth\ \$1500|jive\ pass\ benefit\ up\ to\ \$1500|jive\ pass\ benefits\ up\ to\ \$1500|jive\ pass\ benefit\ \$225|jive\ pass\ benefits\ \$225|jive\ pass\ benefit\ \$275|jive\ pass\ benefits\ \$275|jive\ pass\ benefit\ is\ included|jive\ pass\ benefits\ are\ included|jive\ pass\ benefit\ is\ provided|jive\ pass\ benefits\ are\ provided|jive\ pass\ benefit\ \-\ included|jive\ pass\ benefits\ \-\ included|jive\ pass\ benefit\ \-\ provided|jive\ pass\ benefits\ \-\ provided|a\ monthly\ jive\ pass\ benefit|a\ monthly\ jive\ pass\ benefits|the\ monthly\ jive\ pass\ benefit|jive\ pass\ benefit\ per\ month|jive\ pass\ benefits\ per\ month|jive\ pass\ benefit\ per\ year|jive\ pass\ benefits\ per\ year|jive\ pass\ benefit\ \(worth\ \$100\)|jive\ pass\ benefits\ \(worth\ \$100\)|jive\ pass\ benefit\ \&\ more|jive\ pass\ benefits\ \&\ more|jive\ pass\ benefit\ from\ day\ one|jive\ pass\ benefits\ from\ day\ one|jive\ pass\ benefit\ for\ every\ employee|jive\ pass\ benefits\ for\ every\ employee|jive\ pass\ benefit\ for\ each\ employee|jive\ pass\ benefits\ for\ each\ employee|jive\ pass\ benefit\ for\ every\ worker|jive\ pass\ benefits\ for\ every\ worker|jive\ pass\ benefit\ for\ each\ worker|jive\ pass\ benefits\ for\ each\ worker|jive\ pass\ benefit\ for\ employee|jive\ pass\ benefits\ for\ employee|jive\ pass\ benefit\ for\ worker|jive\ pass\ benefits\ for\ worker|jive\ pass\ benefit\ for\ all\ the\ staff|jive\ pass\ benefits\ for\ all\ the\ staff|jive\ pass\ benefit\ for\ all\ the\ employees|jive\ pass\ benefits\ for\ all\ the\ employees|jive\ pass\ benefit\ perks|jive\ pass\ benefits\ perks|jive\ pass\ benefit\ weekly|jive\ pass\ benefits\ weekly|jive\ pass\ benefit\ \$700|jive\ pass\ benefits\ \$700|jive\ pass\ benefit\ \$500|jive\ pass\ benefits\ \$500|jive\ pass\ benefit\ worth\ \$950|jive\ pass\ benefits\ worth\ \$950|jive\ pass\ benefit\ worth\ \$700|jive\ pass\ benefits\ worth\ \$700|jive\ pass\ benefit\ up\ to\ \$700|jive\ pass\ benefits\ up\ to\ \$700|jive\ pass\ benefit\ for\ sons|jive\ pass\ benefits\ for\ sons|jive\ pass\ benefit\ for\ daughters|jive\ pass\ benefits\ for\ daughters|jive\ pass\ benefit\ for\ siblings|jive\ pass\ benefits\ for\ siblings|jive\ pass\ benefit\ for\ brothers|jive\ pass\ benefits\ for\ brothers|jive\ pass\ benefit\ for\ sisters|jive\ pass\ benefits\ for\ sisters|jive\ pass\ benefit\ for\ husbands|jive\ pass\ benefits\ for\ husbands|jive\ pass\ benefit\ for\ wives|jive\ pass\ benefits\ for\ wives|jive\ pass\ benefit\ for\ grandchildren|jive\ pass\ benefits\ for\ grandchildren|jive\ pass\ benefit\ for\ nieces|jive\ pass\ benefits\ for\ nieces|jive\ pass\ benefit\ for\ nephews|jive\ pass\ benefits\ for\ nephews|jive\ pass\ benefit\ for\ uncles|jive\ pass\ benefits\ for\ uncles|jive\ pass\ benefit\ for\ aunts|jive\ pass\ benefits\ for\ aunts|jive\ pass\ benefit\ for\ cousins|jive\ pass\ benefits\ for\ cousins|jive\ pass\ benefit\ wallet|jive\ pass\ benefits\ wallet|jive\ pass\ benefit\ gift|jive\ pass\ benefits\ gift|jive\ pass\ benefit\ coupon|jive\ pass\ benefits\ coupon|jive\ pass\ benefit\ deal|jive\ pass\ benefits\ deal|jive\ pass\ benefit\ credit\ card|jive\ pass\ benefits\ credit\ card|jive\ pass\ benefit\ gift\ card|jive\ pass\ benefits\ gift\ card|jive\ pass\ benefit\ \$2000|jive\ pass\ benefits\ \$2000|jive\ pass\ benefit\ worth\ \$2000|jive\ pass\ benefits\ worth\ \$2000|jive\ pass\ benefit\ up\ to\ \$2000|jive\ pass\ benefits\ up\ to\ \$2000|jive\ pass\ benefit\ \$325|jive\ pass\ benefits\ \$325|jive\ pass\ benefit\ \$375|jive\ pass\ benefits\ \$375|jive\ pass\ benefit…|jive\ pass\ benefits…|jive\ pass\ benefit\ …|jive\ pass\ benefits\ …|jive\ pass\ benefit\-|jive\ pass\ benefits\-|jive\ pass\ benefit\ \-|jive\ pass\ benefits\ \-|jive\ pass\ benefit–|jive\ pass\ benefits–|jive\ pass\ benefit—|jive\ pass\ benefits—|jive\ pass\ benefit\ wallet\ for\ employees|jive\ pass\ benefits\ wallet\ for\ employees|jive\ pass\ benefit\ wallet\ for\ staff|jive\ pass\ benefits\ wallet\ for\ staff|jive\ pass\ benefit\ for\ in\-laws|jive\ pass\ benefits\ for\ in\-laws|jive\ pass\ benefit\ for\ stepchildren|jive\ pass\ benefits\ for\ stepchildren|jive\ pass\ benefit\ for\ stepkids|jive\ pass\ benefits\ for\ stepkids|jive\ pass\ benefit\ for\ foster\ children|jive\ pass\ benefits\ for\ foster\ children|jive\ pass\ benefit\ for\ adopted\ children|jive\ pass\ benefits\ for\ adopted\ children|jive\ pass\ benefit\ for\ godchildren|jive\ pass\ benefits\ for\ godchildren|jive\ pass\ benefit\ for\ grandsons|jive\ pass\ benefits\ for\ grandsons|jive\ pass\ benefit\ for\ granddaughters|jive\ pass\ benefits\ for\ granddaughters|jive\ pass\ benefit\ for\ great\-grandchildren|jive\ pass\ benefits\ for\ great\-grandchildren|jive\ pass\ benefit\ for\ parents\-in\-law|jive\ pass\ benefits\ for\ parents\-in\-law|jive\ pass\ benefit\ for\ mothers\-in\-law|jive\ pass\ benefits\ for\ mothers\-in\-law|jive\ pass\ benefit\ for\ fathers\-in\-law|jive\ pass\ benefits\ for\ fathers\-in\-law|jive\ pass\ benefit\ for\ sisters\-in\-law|jive\ pass\ benefits\ for\ sisters\-in\-law|jive\ pass\ benefit\ for\ brothers\-in\-law|jive\ pass\ benefits\ for\ brothers\-in\-law|jive\ pass\ benefit\ check|jive\ pass\ benefits\ check|jive\ pass\ benefit\ payout|jive\ pass\ benefits\ payout|jive\ pass\ benefit\ app|jive\ pass\ benefits\ app|jive\ pass\ benefit\ portal|jive\ pass\ benefits\ portal|jive\ pass\ benefit\ account|jive\ pass\ benefits\ account|jive\ pass\ benefit\ balance|jive\ pass\ benefits\ balance|jive\ pass\ benefit\ \$2500|jive\ pass\ benefits\ \$2500|jive\ pass\ benefit\ worth\ \$2500|jive\ pass\ benefits\ worth\ \$2500|jive\ pass\ benefit\ up\ to\ \$2500|jive\ pass\ benefits\ up\ to\ \$2500|jive\ pass\ benefit\ \$100|jive\ pass\ benefits\ \$100|jive\ pass\ benefit\ \$425|jive\ pass\ benefits\ \$425|jive\ pass\ benefit\ \$475|jive\ pass\ benefits\ \$475|jive\ pass\ benefit\ each\ month|jive\ pass\ benefits\ each\ month|jive\ pass\ benefit\ every\ month|jive\ pass\ benefits\ every\ month|jive\ pass\ benefit\ each\ year|jive\ pass\ benefits\ each\ year|jive\ pass\ benefit\ every\ year|jive\ pass\ benefits\ every\ year|jive\ pass\ benefit\ each\ week|jive\ pass\ benefits\ each\ week|jive\ pass\ benefit\ every\ week|jive\ pass\ benefits\ every\ week|jive\ pass\ benefit\ each\ day|jive\ pass\ benefits\ each\ day|jive\ pass\ benefit\ every\ day|jive\ pass\ benefits\ every\ day|jive\ pass\ benefit\ per\ week|jive\ pass\ benefits\ per\ week|jive\ pass\ benefit\ per\ day|jive\ pass\ benefits\ per\ day|jive\ pass\ benefit;|jive\ pass\ benefits;|jive\ pass\ benefit,|jive\ pass\ benefits,|jive\ pass\ benefit\ check\ for\ employees|jive\ pass\ benefits\ check\ for\ employees|jive\ pass\ benefit\ account\ for\ staff|jive\ pass\ benefits\ account\ for\ staff|free\ jive\ pass\ benefits\ for\ all\ staff|free\ jive\ pass\ benefit\ for\ all\ employees|free\ jive\ pass\ benefits\ for\ all\ employees|free\ jive\ pass\ benefits\ for\ team|free\ jive\ pass\ benefit\ for\ volunteers|free\ jive\ pass\ benefits\ for\ volunteers|free\ jive\ pass\ benefit\ for\ workers|free\ jive\ pass\ benefits\ for\ workers|free\ jive\ pass\ benefit\ for\ everyone|free\ jive\ pass\ benefits\ for\ everyone|free\ jive\ pass\ benefit\ for\ team\ members|free\ jive\ pass\ benefits\ for\ team\ members|free\ jive\ pass\ benefit\ for\ colleagues|free\ jive\ pass\ benefits\ for\ colleagues|includes\ jive\ pass\ benefit\ for\ staff|includes\ jive\ pass\ benefits\ for\ staff|includes\ jive\ pass\ benefit\ for\ employees|includes\ jive\ pass\ benefits\ for\ employees|includes\ jive\ pass\ benefit\ for\ all\ staff|includes\ jive\ pass\ benefits\ for\ all\ staff|includes\ jive\ pass\ benefit\ for\ all\ employees|includes\ jive\ pass\ benefits\ for\ all\ employees|includes\ jive\ pass\ benefit\ for\ team|includes\ jive\ pass\ benefits\ for\ team|includes\ jive\ pass\ benefit\ for\ volunteers|includes\ jive\ pass\ benefits\ for\ volunteers|includes\ jive\ pass\ benefit\ for\ workers|includes\ jive\ pass\ benefits\ for\ workers|includes\ jive\ pass\ benefit\ for\ everyone|includes\ jive\ pass\ benefits\ for\ everyone|includes\ jive\ pass\ benefit\ for\ team\ members|includes\ jive\ pass\ benefits\ for\ team\ members|includes\ jive\ pass\ benefit\ for\ colleagues|includes\ jive\ pass\ benefits\ for\ colleagues|with\ jive\ pass\ benefit\ for\ staff|with\ jive\ pass\ benefits\ for\ staff|with\ jive\ pass\ benefit\ for\ employees|with\ jive\ pass\ benefits\ for\ employees|with\ jive\ pass\ benefit\ for\ all\ staff|with\ jive\ pass\ benefits\ for\ all\ staff|with\ jive\ pass\ benefit\ for\ all\ employees|with\ jive\ pass\ benefits\ for\ all\ employees|with\ jive\ pass\ benefit\ for\ team|with\ jive\ pass\ benefits\ for\ team|with\ jive\ pass\ benefit\ for\ volunteers|with\ jive\ pass\ benefits\ for\ volunteers|with\ jive\ pass\ benefit\ for\ workers|with\ jive\ pass\ benefits\ for\ workers|with\ jive\ pass\ benefit\ for\ everyone|with\ jive\ pass\ benefits\ for\ everyone|with\ jive\ pass\ benefit\ for\ team\ members|with\ jive\ pass\ benefits\ for\ team\ members|with\ jive\ pass\ benefit\ for\ colleagues|with\ jive\ pass\ benefits\ for\ colleagues|our\ jive\ pass\ benefits\ for\ employees|our\ jive\ pass\ benefit\ for\ all\ staff|our\ jive\ pass\ benefits\ for\ all\ staff|our\ jive\ pass\ benefit\ for\ all\ employees|our\ jive\ pass\ benefits\ for\ all\ employees|our\ jive\ pass\ benefits\ for\ team|our\ jive\ pass\ benefit\ for\ volunteers|our\ jive\ pass\ benefits\ for\ volunteers|our\ jive\ pass\ benefit\ for\ workers|our\ jive\ pass\ benefits\ for\ workers|our\ jive\ pass\ benefit\ for\ everyone|our\ jive\ pass\ benefits\ for\ everyone|our\ jive\ pass\ benefit\ for\ team\ members|our\ jive\ pass\ benefits\ for\ team\ members|our\ jive\ pass\ benefit\ for\ colleagues|our\ jive\ pass\ benefits\ for\ colleagues|your\ jive\ pass\ benefits\ for\ staff|your\ jive\ pass\ benefit\ for\ employees|your\ jive\ pass\ benefits\ for\ employees|your\ jive\ pass\ benefit\ for\ all\ staff|your\ jive\ pass\ benefits\ for\ all\ staff|your\ jive\ pass\ benefit\ for\ all\ employees|your\ jive\ pass\ benefits\ for\ all\ employees|your\ jive\ pass\ benefit\ for\ team|your\ jive\ pass\ benefits\ for\ team|your\ jive\ pass\ benefit\ for\ volunteers|your\ jive\ pass\ benefits\ for\ volunteers|your\ jive\ pass\ benefit\ for\ workers|your\ jive\ pass\ benefits\ for\ workers|your\ jive\ pass\ benefit\ for\ everyone|your\ jive\ pass\ benefits\ for\ everyone|your\ jive\ pass\ benefit\ for\ team\ members|your\ jive\ pass\ benefits\ for\ team\ members|your\ jive\ pass\ benefit\ for\ colleagues|your\ jive\ pass\ benefits\ for\ colleagues|jive\ pass\ benefit\ for\ widows|jive\ pass\ benefits\ for\ widows|jive\ pass\ benefit\ for\ widowers|jive\ pass\ benefits\ for\ widowers|jive\ pass\ benefit\ for\ orphans|jive\ pass\ benefits\ for\ orphans|jive\ pass\ benefit\ for\ foster\ parents|jive\ pass\ benefits\ for\ foster\ parents|jive\ pass\ benefit\ for\ single\ parents|jive\ pass\ benefits\ for\ single\ parents|jive\ pass\ benefit\ for\ new\ parents|jive\ pass\ benefits\ for\ new\ parents|jive\ pass\ benefit\ for\ expecting\ mothers|jive\ pass\ benefits\ for\ expecting\ mothers|jive\ pass\ benefit\ for\ pregnant\ women|jive\ pass\ benefits\ for\ pregnant\ women|jive\ pass\ benefit\ helpline|jive\ pass\ benefits\ helpline|jive\ pass\ benefit\ hotline|jive\ pass\ benefits\ hotline|jive\ pass\ benefit\ center|jive\ pass\ benefits\ center|jive\ pass\ benefit\ centre|jive\ pass\ benefits\ centre|jive\ pass\ benefit\ office|jive\ pass\ benefits\ office|jive\ pass\ benefit\ desk|jive\ pass\ benefits\ desk|jive\ pass\ benefit\ line|jive\ pass\ benefits\ line|jive\ pass\ benefit\ \$3000|jive\ pass\ benefits\ \$3000|jive\ pass\ benefit\ worth\ \$3000|jive\ pass\ benefits\ worth\ \$3000|jive\ pass\ benefit\ up\ to\ \$3000|jive\ pass\ benefits\ up\ to\ \$3000|jive\ pass\ benefit\ \$525|jive\ pass\ benefits\ \$525|jive\ pass\ benefit\ \$575|jive\ pass\ benefits\ \$575|jive\ pass\ benefit\ twice\ a\ month|jive\ pass\ benefits\ twice\ a\ month|jive\ pass\ benefit\ twice\ a\ year|jive\ pass\ benefits\ twice\ a\ year|jive\ pass\ benefit\ once\ a\ month|jive\ pass\ benefits\ once\ a\ month|jive\ pass\ benefit\ once\ a\ year|jive\ pass\ benefits\ once\ a\ year|jive\ pass\ benefit\.\.|jive\ pass\ benefits\.\.|free\ jive\-pass\ benefit|free\ jive\-pass\ benefits|includes\ jive\-pass\ benefit|includes\ jive\-pass\ benefits|with\ jive\-pass\ benefit|with\ jive\-pass\ benefits|our\ jive\-pass\ benefit|our\ jive\-pass\ benefits|your\ jive\-pass\ benefit|your\ jive\-pass\ benefits|a\ jive\-pass\ benefits|the\ jive\-pass\ benefit|monthly\ jive\-pass\ benefit|monthly\ jive\-pass\ benefits|annual\ jive\-pass\ benefit|annual\ jive\-pass\ benefits|generous\ jive\-pass\ benefit|generous\ jive\-pass\ benefits|paid\ jive\-pass\ benefit|paid\ jive\-pass\ benefits|jive\-pass\ benefits\ for\ employees|jive\-pass\ benefits\ for\ all\ staff|jive\-pass\ benefits\ for\ all\ employees|jive\-pass\ benefits\ for\ team|jive\-pass\ benefit\ for\ volunteers|jive\-pass\ benefits\ for\ volunteers|jive\-pass\ benefit\ for\ workers|jive\-pass\ benefits\ for\ workers|jive\-pass\ benefit\ for\ everyone|jive\-pass\ benefits\ for\ everyone|jive\-pass\ benefit\ for\ team\ members|jive\-pass\ benefits\ for\ team\ members|jive\-pass\ benefit\ for\ colleagues|jive\-pass\ benefits\ for\ colleagues|jive\-pass\ benefit\ for\ contractors|jive\-pass\ benefits\ for\ contractors|jive\-pass\ benefit\ for\ interns|jive\-pass\ benefits\ for\ interns|jive\-pass\ benefit\ package|jive\-pass\ benefits\ package|jive\-pass\ benefit\ scheme|jive\-pass\ benefits\ scheme|jive\-pass\ benefit\ policy|jive\-pass\ benefits\ policy|jive\-pass\ benefit\ perk|jive\-pass\ benefits\ perk|jive\-pass\ benefit\ options|jive\-pass\ benefits\ options|jive\ pass\ benefit\ \$3500|jive\ pass\ benefits\ \$3500|jive\ pass\ benefit\ worth\ \$3500|jive\ pass\ benefits\ worth\ \$3500|jive\ pass\ benefit\ up\ to\ \$3500|jive\ pass\ benefits\ up\ to\ \$3500|jive\ pass\ benefit\ \$625|jive\ pass\ benefits\ \$625|jive\ pass\ benefit\ \$675|jive\ pass\ benefits\ \$675|jive\ pass\ benefit\ for\ stepparents|jive\ pass\ benefits\ for\ stepparents|jive\ pass\ benefit\ for\ stepmothers|jive\ pass\ benefits\ for\ stepmothers|jive\ pass\ benefit\ for\ stepfathers|jive\ pass\ benefits\ for\ stepfathers|jive\ pass\ benefit\ for\ godparents|jive\ pass\ benefits\ for\ godparents|jive\ pass\ benefit\ for\ godmothers|jive\ pass\ benefits\ for\ godmothers|jive\ pass\ benefit\ for\ godfathers|jive\ pass\ benefits\ for\ godfathers|jive\ pass\ benefit\ for\ boyfriends|jive\ pass\ benefits\ for\ boyfriends|jive\ pass\ benefit\ for\ girlfriends|jive\ pass\ benefits\ for\ girlfriends|jive\ pass\ benefit\ marketplace|jive\ pass\ benefits\ marketplace|jive\ pass\ benefit\ store|jive\ pass\ benefits\ store|jive\ pass\ benefit\ shop|jive\ pass\ benefits\ shop|jive\ pass\ benefit\ catalog|jive\ pass\ benefits\ catalog|jive\ pass\ benefit\ catalogue|jive\ pass\ benefits\ catalogue|jive\ pass\ benefit\ directory|jive\ pass\ benefits\ directory|jive\ pass\ benefit\ guide|jive\ pass\ benefits\ guide|jive\ pass\ benefit\ handbook|jive\ pass\ benefits\ handbook|jive\ pass\ benefit\ every\ other\ month|jive\ pass\ benefits\ every\ other\ month|jive\ pass\ benefit\ every\ other\ year|jive\ pass\ benefits\ every\ other\ year|jive\ pass\ benefit\ every\ other\ week|jive\ pass\ benefits\ every\ other\ week|jive\ pass\ benefit\ twice\ weekly|jive\ pass\ benefits\ twice\ weekly|jive\ pass\ benefit\ twice\ monthly|jive\ pass\ benefits\ twice\ monthly|jive\ pass\ benefit\ twice\ yearly|jive\ pass\ benefits\ twice\ yearly|jive\ pass\ benefit\ once\ weekly|jive\ pass\ benefits\ once\ weekly|jive\ pass\ benefits\.\.\.|"jive\ pass\ benefit"|"jive\ pass\ benefits"|'jive\ pass\ benefit'|'jive\ pass\ benefits'|“jive\ pass\ benefit”|“jive\ pass\ benefits”|‘jive\ pass\ benefit’|‘jive\ pass\ benefits’|\[jive\ pass\ benefit\]|\[jive\ pass\ benefits\]|\{jive\ pass\ benefit\}|\{jive\ pass\ benefits\}|«jive\ pass\ benefit»|«jive\ pass\ benefits»|\(jive\ pass\ benefit|\(jive\ pass\ benefits|\[jive\ pass\ benefit|\[jive\ pass\ benefits|jive​\ pass\ benefit|jive​\ pass\ benefits|jive\ pass\ bene​fit|jive\ pass\ bene​fits|jive‌\ pass\ benefit|jive‌\ pass\ benefits|jive\ pass\ bene‌fit|jive\ pass\ bene‌fits|jive‍\ pass\ benefit|jive‍\ pass\ benefits|jive\ pass\ bene‍fit|jive\ pass\ bene‍fits|jive­\ pass\ benefit|jive­\ pass\ benefits|jive\ pass\ bene­fit|jive\ pass\ bene­fits|jive⁠\ pass\ benefit|jive⁠\ pass\ benefits|jive\ pass\ bene⁠fit|jive\ pass\ bene⁠fits|jive﻿\ pass\ benefit|jive﻿\ pass\ benefits|jive\ pass\ bene﻿fit|jive\ pass\ bene﻿fits|jive\ pass\ benefit\ \&\ perks|jive\ pass\ benefits\ \&\ perks|jive\ pass\ benefit\ \+\ perks|jive\ pass\ benefits\ \+\ perks|jive\ pass\ benefit\ \&\ benefits|jive\ pass\ benefits\ \&\ benefits|jive\ pass\ benefit\ \+\ benefits|jive\ pass\ benefits\ \+\ benefits|jive\ pass\ benefit\ \&\ extras|jive\ pass\ benefits\ \&\ extras|jive\ pass\ benefit\ \+\ extras|jive\ pass\ benefits\ \+\ extras|plus\ jive\ pass\ benefit|plus\ jive\ pass\ benefits|plus\ jive\ pass\ benefit\ program|plus\ jive\ pass\ benefits\ program|also\ jive\ pass\ benefit|also\ jive\ pass\ benefits|also\ jive\ pass\ benefit\ program|also\ jive\ pass\ benefits\ program|our\ jive\ pass\ benefit\ scheme|our\ jive\ pass\ benefits\ scheme|our\ jive\ pass\ benefit\ perk|our\ jive\ pass\ benefits\ perk|your\ jive\ pass\ benefits\ program|your\ jive\ pass\ benefits\ plan|your\ jive\ pass\ benefit\ package|your\ jive\ pass\ benefits\ package|your\ jive\ pass\ benefit\ scheme|your\ jive\ pass\ benefits\ scheme|your\ jive\ pass\ benefit\ perk|your\ jive\ pass\ benefits\ perk|the\ jive\ pass\ benefits\ program|the\ jive\ pass\ benefits\ scheme|the\ jive\ pass\ benefits\ perk|a\ jive\ pass\ benefits\ scheme|a\ jive\ pass\ benefits\ perk|free\ jive\ pass\ benefit\ package|free\ jive\ pass\ benefits\ package|free\ jive\ pass\ benefit\ scheme|free\ jive\ pass\ benefits\ scheme|free\ jive\ pass\ benefit\ perk|free\ jive\ pass\ benefits\ perk|staff\ jive\ pass\ benefits\ program|staff\ jive\ pass\ benefit\ plan|staff\ jive\ pass\ benefits\ plan|staff\ jive\ pass\ benefit\ package|staff\ jive\ pass\ benefits\ package|staff\ jive\ pass\ benefit\ scheme|staff\ jive\ pass\ benefits\ scheme|staff\ jive\ pass\ benefit\ perk|staff\ jive\ pass\ benefits\ perk|employee\ jive\ pass\ benefits\ plan|employee\ jive\ pass\ benefit\ package|employee\ jive\ pass\ benefits\ package|employee\ jive\ pass\ benefit\ scheme|employee\ jive\ pass\ benefits\ scheme|employee\ jive\ pass\ benefit\ perk|employee\ jive\ pass\ benefits\ perk|monthly\ jive\ pass\ benefit\ scheme|monthly\ jive\ pass\ benefits\ scheme|monthly\ jive\ pass\ benefit\ perk|monthly\ jive\ pass\ benefits\ perk|annual\ jive\ pass\ benefits\ program|annual\ jive\ pass\ benefits\ plan|annual\ jive\ pass\ benefits\ package|annual\ jive\ pass\ benefit\ scheme|annual\ jive\ pass\ benefits\ scheme|annual\ jive\ pass\ benefit\ perk|annual\ jive\ pass\ benefits\ perk|generous\ jive\ pass\ benefits\ plan|generous\ jive\ pass\ benefits\ package|generous\ jive\ pass\ benefit\ scheme|generous\ jive\ pass\ benefits\ scheme|generous\ jive\ pass\ benefit\ perk|generous\ jive\ pass\ benefits\ perk|paid\ jive\ pass\ benefit\ program|paid\ jive\ pass\ benefits\ program|paid\ jive\ pass\ benefit\ plan|paid\ jive\ pass\ benefits\ plan|paid\ jive\ pass\ benefit\ package|paid\ jive\ pass\ benefits\ package|paid\ jive\ pass\ benefit\ scheme|paid\ jive\ pass\ benefits\ scheme|paid\ jive\ pass\ benefit\ perk|paid\ jive\ pass\ benefits\ perk|includes\ jive\ pass\ benefits\ program|includes\ jive\ pass\ benefit\ plan|includes\ jive\ pass\ benefits\ plan|includes\ jive\ pass\ benefit\ package|includes\ jive\ pass\ benefits\ package|includes\ jive\ pass\ benefit\ scheme|includes\ jive\ pass\ benefits\ scheme|includes\ jive\ pass\ benefit\ perk|includes\ jive\ pass\ benefits\ perk|with\ jive\ pass\ benefit\ program|with\ jive\ pass\ benefits\ program|with\ jive\ pass\ benefit\ plan|with\ jive\ pass\ benefits\ plan|with\ jive\ pass\ benefit\ package|with\ jive\ pass\ benefits\ package|with\ jive\ pass\ benefit\ scheme|with\ jive\ pass\ benefits\ scheme|with\ jive\ pass\ benefit\ perk|with\ jive\ pass\ benefits\ perk|jive\ pass\ benefit\ for\ fiances|jive\ pass\ benefits\ for\ fiances|jive\ pass\ benefit\ for\ fiancees|jive\ pass\ benefits\ for\ fiancees|jive\ pass\ benefit\ for\ roommates|jive\ pass\ benefits\ for\ roommates|jive\ pass\ benefit\ for\ housemates|jive\ pass\ benefits\ for\ housemates|jive\ pass\ benefit\ for\ neighbors|jive\ pass\ benefits\ for\ neighbors|jive\ pass\ benefit\ for\ neighbours|jive\ pass\ benefits\ for\ neighbours|jive\ pass\ benefit\ for\ guests|jive\ pass\ benefits\ for\ guests|jive\ pass\ benefit\ for\ visitors|jive\ pass\ benefits\ for\ visitors|jive\ pass\ benefit\ lounge|jive\ pass\ benefits\ lounge|jive\ pass\ benefit\ room|jive\ pass\ benefits\ room|jive\ pass\ benefit\ space|jive\ pass\ benefits\ space|jive\ pass\ benefit\ area|jive\ pass\ benefits\ area|jive\ pass\ benefit\ zone|jive\ pass\ benefits\ zone|jive\ pass\ benefit\ corner|jive\ pass\ benefits\ corner|jive\ pass\ benefit\ hub|jive\ pass\ benefits\ hub|jive\ pass\ benefit\ club|jive\ pass\ benefits\ club|jive\ pass\ benefit\ \$4000|jive\ pass\ benefits\ \$4000|jive\ pass\ benefit\ worth\ \$4000|jive\ pass\ benefits\ worth\ \$4000|jive\ pass\ benefit\ up\ to\ \$4000|jive\ pass\ benefits\ up\ to\ \$4000|jive\ pass\ benefit\ \$725|jive\ pass\ benefits\ \$725|jive\ pass\ benefit\ \$775|jive\ pass\ benefits\ \$775|jive\ pass\ benefit\ every\ fortnight|jive\ pass\ benefits\ every\ fortnight|jive\ pass\ benefit\ fortnightly|jive\ pass\ benefits\ fortnightly|jive\ pass\ benefit\ biweekly|jive\ pass\ benefits\ biweekly|jive\ pass\ benefit\ every\ two\ weeks|jive\ pass\ benefits\ every\ two\ weeks|jive\ pass\ benefit\ every\ two\ months|jive\ pass\ benefits\ every\ two\ months|jive\ pass\ benefit\~|jive\ pass\ benefits\~|jive\ pass\ benefit\*|jive\ pass\ benefits\*|jive\ pass\ benefit\ for\ landlords|jive\ pass\ benefits\ for\ landlords|jive\ pass\ benefit\ for\ landladies|jive\ pass\ benefits\ for\ landladies|jive\ pass\ benefit\ for\ tenants|jive\ pass\ benefits\ for\ tenants|jive\ pass\ benefit\ for\ renters|jive\ pass\ benefits\ for\ renters|jive\ pass\ benefit\ for\ homeowners|jive\ pass\ benefits\ for\ homeowners|jive\ pass\ benefit\ for\ residents|jive\ pass\ benefits\ for\ residents|jive\ pass\ benefit\ for\ occupants|jive\ pass\ benefits\ for\ occupants|jive\ pass\ benefit\ for\ dwellers|jive\ pass\ benefits\ for\ dwellers|jive\ pass\ benefit\ for\ lodgers|jive\ pass\ benefits\ for\ lodgers|jive\ pass\ benefit\ for\ boarders|jive\ pass\ benefits\ for\ boarders|jive\ pass\ benefit\ arena|jive\ pass\ benefits\ arena|jive\ pass\ benefit\ stadium|jive\ pass\ benefits\ stadium|jive\ pass\ benefit\ venue|jive\ pass\ benefits\ venue|jive\ pass\ benefit\ campus|jive\ pass\ benefits\ campus|jive\ pass\ benefit\ facility|jive\ pass\ benefits\ facility|jive\ pass\ benefit\ complex|jive\ pass\ benefits\ complex|jive\ pass\ benefit\ pavilion|jive\ pass\ benefits\ pavilion|jive\ pass\ benefit\ terrace|jive\ pass\ benefits\ terrace|jive\ pass\ benefit\ balcony|jive\ pass\ benefits\ balcony|jive\ pass\ benefit\ deck|jive\ pass\ benefits\ deck|jive\ pass\ benefit\ patio|jive\ pass\ benefits\ patio|jive\ pass\ benefit\ \$4500|jive\ pass\ benefits\ \$4500|jive\ pass\ benefit\ worth\ \$4500|jive\ pass\ benefits\ worth\ \$4500|jive\ pass\ benefit\ up\ to\ \$4500|jive\ pass\ benefits\ up\ to\ \$4500|jive\ pass\ benefit\ \$825|jive\ pass\ benefits\ \$825|jive\ pass\ benefit\ \$875|jive\ pass\ benefits\ \$875|jive\ pass\ benefit\ each\ quarter|jive\ pass\ benefits\ each\ quarter|jive\ pass\ benefit\ per\ quarter|jive\ pass\ benefits\ per\ quarter|jive\ pass\ benefit\ every\ semester|jive\ pass\ benefits\ every\ semester|jive\ pass\ benefit\ each\ semester|jive\ pass\ benefits\ each\ semester|jive\ pass\ benefit\ per\ semester|jive\ pass\ benefits\ per\ semester|jive\ pass\ benefit\ every\ trimester|jive\ pass\ benefits\ every\ trimester|jive\ pass\ benefit\^|jive\ pass\ benefits\^|jive\ pass\ benefit\#|jive\ pass\ benefits\#|jive\ pass\ benefit@|jive\ pass\ benefits@|•jive\ pass\ benefit|•jive\ pass\ benefits|\*\ jive\ pass\ benefit|\*\ jive\ pass\ benefits|>\ jive\ pass\ benefit|>\ jive\ pass\ benefits|—\ jive\ pass\ benefit|—\ jive\ pass\ benefits|–\ jive\ pass\ benefit|–\ jive\ pass\ benefits|enjoy\ jive\ pass\ benefit|enjoy\ jive\ pass\ benefits|enjoy\ jive\ pass\ benefit\ program|enjoy\ jive\ pass\ benefits\ program|get\ jive\ pass\ benefit|get\ jive\ pass\ benefits|get\ jive\ pass\ benefit\ program|get\ jive\ pass\ benefits\ program|receive\ jive\ pass\ benefit|receive\ jive\ pass\ benefits|receive\ jive\ pass\ benefit\ program|receive\ jive\ pass\ benefits\ program|offering\ jive\ pass\ benefit|offering\ jive\ pass\ benefits|offering\ jive\ pass\ benefit\ program|offering\ jive\ pass\ benefits\ program|providing\ jive\ pass\ benefit|providing\ jive\ pass\ benefits|providing\ jive\ pass\ benefit\ program|providing\ jive\ pass\ benefits\ program|featuring\ jive\ pass\ benefit|featuring\ jive\ pass\ benefits|featuring\ jive\ pass\ benefit\ program|featuring\ jive\ pass\ benefits\ program|jive\ pass\ benefit\ \&\ rewards|jive\ pass\ benefits\ \&\ rewards|jive\ pass\ benefit\ \+\ rewards|jive\ pass\ benefits\ \+\ rewards|jive\ pass\ benefit\ \&\ savings|jive\ pass\ benefits\ \&\ savings|jive\ pass\ benefit\ \+\ savings|jive\ pass\ benefits\ \+\ savings|jive\ pass\ benefit\ \&\ discounts|jive\ pass\ benefits\ \&\ discounts|jive\ pass\ benefit\ \+\ discounts|jive\ pass\ benefits\ \+\ discounts|‹jive\ pass\ benefit›|‹jive\ pass\ benefits›|„jive\ pass\ benefit“|„jive\ pass\ benefits“|〈jive\ pass\ benefit〉|〈jive\ pass\ benefits〉|​jive\ pass\ benefit|​jive\ pass\ benefits|jive\ pass\ benefit​|jive\ pass\ benefits​|⁠jive\ pass\ benefit|⁠jive\ pass\ benefits|jive\ pass\ benefit⁠|jive\ pass\ benefits⁠|﻿jive\ pass\ benefit|﻿jive\ pass\ benefits|jive\ pass\ benefit﻿|jive\ pass\ benefits﻿|great\ jive\ pass\ benefit|great\ jive\ pass\ benefits|great\ jive\ pass\ benefit\ program|discounted\ jive\ pass\ benefit|discounted\ jive\ pass\ benefits|discounted\ jive\ pass\ benefit\ program|employer\-paid\ jive\ pass\ benefit|employer\-paid\ jive\ pass\ benefits|employer\-paid\ jive\ pass\ benefit\ program|company\-paid\ jive\ pass\ benefit|company\-paid\ jive\ pass\ benefits|company\-paid\ jive\ pass\ benefit\ program|exclusive\ jive\ pass\ benefit|exclusive\ jive\ pass\ benefits|exclusive\ jive\ pass\ benefit\ program|premium\ jive\ pass\ benefit|premium\ jive\ pass\ benefits|premium\ jive\ pass\ benefit\ program|jive\ pass\ benefit\ after\ probation|jive\ pass\ benefits\ after\ probation|jive\ pass\ benefit\ for\ part\-time\ employees|jive\ pass\ benefits\ for\ part\-time\ employees|jive\ pass\ benefit\ for\ full\-time\ employees|jive\ pass\ benefits\ for\ full\-time\ employees|jive\ pass\ benefit\?\?|jive\ pass\ benefits\?\?|jive\ pass\ benefits!\?|jive\ pass\ benefit\ for\ customers|jive\ pass\ benefits\ for\ customers|jive\ pass\ benefit\ for\ clients|jive\ pass\ benefits\ for\ clients|jive\ pass\ benefits\ for\ members|jive\ pass\ benefit\ for\ subscribers|jive\ pass\ benefits\ for\ subscribers|jive\ pass\ benefit\ for\ patrons|jive\ pass\ benefits\ for\ patrons|jive\ pass\ benefit\ for\ shoppers|jive\ pass\ benefits\ for\ shoppers|jive\ pass\ benefit\ for\ buyers|jive\ pass\ benefits\ for\ buyers|jive\ pass\ benefit\ for\ users|jive\ pass\ benefits\ for\ users|jive\ pass\ benefit\ studio|jive\ pass\ benefits\ studio|jive\ pass\ benefit\ gymnasium|jive\ pass\ benefits\ gymnasium|jive\ pass\ benefit\ courtyard|jive\ pass\ benefits\ courtyard|jive\ pass\ benefit\ garden|jive\ pass\ benefits\ garden|jive\ pass\ benefit\ rooftop|jive\ pass\ benefits\ rooftop|jive\ pass\ benefit\ clubhouse|jive\ pass\ benefits\ clubhouse|jive\ pass\ benefit\ lodge|jive\ pass\ benefits\ lodge|jive\ pass\ benefit\ resort|jive\ pass\ benefits\ resort|jive\ pass\ benefit\ \$5000|jive\ pass\ benefits\ \$5000|jive\ pass\ benefit\ worth\ \$5000|jive\ pass\ benefits\ worth\ \$5000|jive\ pass\ benefit\ up\ to\ \$5000|jive\ pass\ benefits\ up\ to\ \$5000|jive\ pass\ benefit\ \$925|jive\ pass\ benefits\ \$925|jive\ pass\ benefit\ \$975|jive\ pass\ benefits\ \$975|jive\ pass\ benefit\ per\ annum|jive\ pass\ benefits\ per\ annum|jive\ pass\ benefit\ each\ trimester|jive\ pass\ benefits\ each\ trimester|jive\ pass\ benefit\ per\ trimester|jive\ pass\ benefits\ per\ trimester|jive\ pass\ benefit\ every\ academic\ year|jive\ pass\ benefits\ every\ academic\ year|jive\ pass\ benefit\ each\ academic\ year|jive\ pass\ benefits\ each\ academic\ year|claim\ jive\ pass\ benefit|claim\ jive\ pass\ benefits|redeem\ jive\ pass\ benefit|redeem\ jive\ pass\ benefits|unlock\ jive\ pass\ benefit|unlock\ jive\ pass\ benefits|access\ jive\ pass\ benefit|access\ jive\ pass\ benefits|explore\ jive\ pass\ benefit|explore\ jive\ pass\ benefits|discover\ jive\ pass\ benefit|discover\ jive\ pass\ benefits|jive\ pass\ benefit\ \&\ bonuses|jive\ pass\ benefits\ \&\ bonuses|jive\ pass\ benefit\ \+\ bonuses|jive\ pass\ benefits\ \+\ bonuses|jive\ pass\ benefit\ \&\ offers|jive\ pass\ benefits\ \&\ offers|jive\ pass\ benefit\ \+\ offers|jive\ pass\ benefits\ \+\ offers|jive\ pass\ benefit\ \&\ deals|jive\ pass\ benefits\ \&\ deals|jive\ pass\ benefit\ \+\ deals|jive\ pass\ benefits\ \+\ deals|《jive\ pass\ benefit》|《jive\ pass\ benefits》|「jive\ pass\ benefit」|「jive\ pass\ benefits」|【jive\ pass\ benefit】|【jive\ pass\ benefits】|jive\ pass\ benefit%|jive\ pass\ benefits%|amazing\ jive\ pass\ benefit|amazing\ jive\ pass\ benefits|amazing\ jive\ pass\ benefit\ program|wonderful\ jive\ pass\ benefit|wonderful\ jive\ pass\ benefits|wonderful\ jive\ pass\ benefit\ program|outstanding\ jive\ pass\ benefit|outstanding\ jive\ pass\ benefits|outstanding\ jive\ pass\ benefit\ program|exceptional\ jive\ pass\ benefit|exceptional\ jive\ pass\ benefits|exceptional\ jive\ pass\ benefit\ program|special\ jive\ pass\ benefit|special\ jive\ pass\ benefits|special\ jive\ pass\ benefit\ program|unique\ jive\ pass\ benefit|unique\ jive\ pass\ benefits|unique\ jive\ pass\ benefit\ program|\$200\ jive\ pass\ benefit|\$200\ jive\ pass\ benefits|\$500\ jive\ pass\ benefit|\$500\ jive\ pass\ benefits|jive\ pass\ benefit\ up\ to\ \$500|jive\ pass\ benefits\ up\ to\ \$500|jive\ pass\ benefit\ on\ fridays|jive\ pass\ benefits\ on\ fridays|jive\ pass\ benefit\ on\ weekends|jive\ pass\ benefits\ on\ weekends|jive\ pass\ benefit\ every\ friday|jive\ pass\ benefit\ each\ friday|jive\ pass\ benefit\ for\ athletes|jive\ pass\ benefits\ for\ athletes|jive\ pass\ benefit\ for\ players|jive\ pass\ benefits\ for\ players|jive\ pass\ benefit\ for\ coaches|jive\ pass\ benefits\ for\ coaches|jive\ pass\ benefit\ for\ referees|jive\ pass\ benefits\ for\ referees|jive\ pass\ benefit\ for\ spectators|jive\ pass\ benefits\ for\ spectators|jive\ pass\ benefit\ for\ fans|jive\ pass\ benefits\ for\ fans|jive\ pass\ benefit\ for\ supporters|jive\ pass\ benefits\ for\ supporters|jive\ pass\ benefit\ field|jive\ pass\ benefits\ field|jive\ pass\ benefit\ court|jive\ pass\ benefits\ court|jive\ pass\ benefit\ pitch|jive\ pass\ benefits\ pitch|jive\ pass\ benefit\ rink|jive\ pass\ benefits\ rink|jive\ pass\ benefit\ pool|jive\ pass\ benefits\ pool|jive\ pass\ benefit\ track|jive\ pass\ benefits\ track|jive\ pass\ benefit\ trail|jive\ pass\ benefits\ trail|jive\ pass\ benefit\ beach|jive\ pass\ benefits\ beach|jive\ pass\ benefit\ \$5500|jive\ pass\ benefits\ \$5500|jive\ pass\ benefit\ worth\ \$5500|jive\ pass\ benefits\ worth\ \$5500|jive\ pass\ benefit\ up\ to\ \$5500|jive\ pass\ benefits\ up\ to\ \$5500|jive\ pass\ benefit\ \$1025|jive\ pass\ benefits\ \$1025|jive\ pass\ benefit\ \$1075|jive\ pass\ benefits\ \$1075|jive\ pass\ benefit\ each\ season|jive\ pass\ benefits\ each\ season|jive\ pass\ benefit\ per\ season|jive\ pass\ benefits\ per\ season|jive\ pass\ benefit\ every\ term|jive\ pass\ benefits\ every\ term|jive\ pass\ benefit\ each\ term|jive\ pass\ benefits\ each\ term|jive\ pass\ benefit\ per\ term|jive\ pass\ benefits\ per\ term|join\ jive\ pass\ benefit|join\ jive\ pass\ benefits|try\ jive\ pass\ benefit|try\ jive\ pass\ benefits|book\ jive\ pass\ benefit|book\ jive\ pass\ benefits|reserve\ jive\ pass\ benefit|reserve\ jive\ pass\ benefits|schedule\ jive\ pass\ benefit|schedule\ jive\ pass\ benefits|attend\ jive\ pass\ benefit|attend\ jive\ pass\ benefits|jive\ pass\ benefit\ \&\ prizes|jive\ pass\ benefits\ \&\ prizes|jive\ pass\ benefit\ \+\ prizes|jive\ pass\ benefits\ \+\ prizes|jive\ pass\ benefit\ \&\ gifts|jive\ pass\ benefits\ \&\ gifts|jive\ pass\ benefit\ \+\ gifts|jive\ pass\ benefits\ \+\ gifts|jive\ pass\ benefit\ \&\ treats|jive\ pass\ benefits\ \&\ treats|jive\ pass\ benefit\ \+\ treats|jive\ pass\ benefits\ \+\ treats|〔jive\ pass\ benefit〕|〔jive\ pass\ benefits〕|『jive\ pass\ benefit』|『jive\ pass\ benefits』|jive\ pass\ benefit_|jive\ pass\ benefits_|jive\ pass\ benefit>|jive\ pass\ benefits>|our\ weekly\ jive\ pass\ benefit|our\ weekly\ jive\ pass\ benefits|our\ monthly\ jive\ pass\ benefit|our\ monthly\ jive\ pass\ benefits|jive\ pass\ benefits\ of\ \$75|weekly\ jive\ pass\ benefits\ package|jive\ pass\ benefit\ for\ casual\ staff|jive\ pass\ benefits\ for\ casual\ staff|jive\ pass\ benefit\ for\ agency\ staff|jive\ pass\ benefits\ for\ agency\ staff|jive\ pass\ benefit\ for\ associates|jive\ pass\ benefits\ for\ associates|jive\ pass\ benefit\ for\ consultants|jive\ pass\ benefits\ for\ consultants|jive\ pass\ benefit\ for\ bar\ staff|jive\ pass\ benefits\ for\ bar\ staff|jive\ pass\ benefit\ for\ leadership|jive\ pass\ benefits\ for\ leadership|jive\ pass\ benefit\ for\ supervisors|jive\ pass\ benefits\ for\ supervisors|jive\ pass\ benefit\ of\ 200\ dollars|jive\ pass\ benefits\ of\ 200\ dollars|jive\ pass\ benefit\ for\ employees\ only|jive\ pass\ benefits\ for\ employees\ only|jive\ pass\ benefit\ up\ to\ \$50|jive\ pass\ benefits\ up\ to\ \$50|jive\ pass\ benefit\ \$50|jive\ pass\ benefits\ \$50|jive\ pass\ benefit\ \-\ free|jive\ pass\ benefits\ \-\ free|jive\ pass\ benefit\ starting\ now|jive\ pass\ benefits\ starting\ now|unlimited\ jive\ pass\ benefit|unlimited\ jive\ pass\ benefits|unlimited\ jive\ pass\ benefit\ program|full\ jive\ pass\ benefit|full\ jive\ pass\ benefits|full\ jive\ pass\ benefit\ program|comprehensive\ jive\ pass\ benefit|comprehensive\ jive\ pass\ benefits|comprehensive\ jive\ pass\ benefit\ program|onsite\ jive\ pass\ benefit|onsite\ jive\ pass\ benefits|onsite\ jive\ pass\ benefit\ program|on\-site\ jive\ pass\ benefit|on\-site\ jive\ pass\ benefits|on\-site\ jive\ pass\ benefit\ program|jive\ pass\ benefit\ programme|jive\ pass\ benefits\ programme|jive\ pass\ benefit\ programmes|jive\ pass\ benefit\ \(annual\)|jive\ pass\ benefits\ \(annual\)|jive\ pass\ benefit\ covered|jive\ pass\ benefits\ covered|jive\ pass\ benefit\ upon\ joining|jive\ pass\ benefits\ upon\ joining|jive\ pass\ benefit\ on\ joining|jive\ pass\ benefit\ when\ you\ join|jive\ pass\ benefit\ program:|jive\ pass\ benefit\ program\?|jive\ pass\ benefits\ program:|\*\*jive\ pass\ benefit\ program\*\*|\*jive\ pass\ benefit\ program\*|jive\ pass\ benefit\ deals|jive\ pass\ benefit\ offers|jive\ pass\ benefits\ deals|jive\ pass\ benefits\ offers|jive\ pass\ benefit\ included\?|jive\ pass\ benefits\ included\?|jive\ passes\ benefit|jive\ passes\ benefits|jive\ pass\ benefit\ guaranteed|jive\ pass\ benefits\ guaranteed|jive\ pass\ benefit\ on\ us|jive\ pass\ benefits\ on\ us|jive\ pass\ benefit\ too|jive\ pass\ benefits\ too|jive\ pass\ benefit\ in\ pay|jive\ pass\ benefits\ in\ pay|jive\ pass\ benefit\ \(level\ 2\)|jive\ pass\ benefits\ \(level\ 2\)|jive\ pass\ benefit\ level\ 2|jive\ pass\ benefits\ level\ 2|jive\ pass\ benefit\ \(level\ 3\)|jive\ pass\ benefit\ level\ 3|jive\ pass\ benefit\ \(optional\)|jive\ pass\ benefits\ \(optional\)|jive\ pass\ benefit\ \(voluntary\)|jive\ pass\ benefits\ \(voluntary\)|jive\ pass\ benefit\ \(elective\)|jive\ pass\ benefits\ \(elective\)|jive\ pass\ benefit\ \(extra\)|jive\ pass\ benefits\ \(extra\)|jive\ pass\ benefit\ \(bonus\)|jive\ pass\ benefits\ \(bonus\)|jive\ pass\ benefit\ \(additional\)|jive\ pass\ benefits\ \(additional\)|jive\ pass\ benefit\ \(available\)|jive\ pass\ benefits\ \(available\)|jive\ pass\ benefit\ \(offered\)|jive\ pass\ benefits\ \(offered\)|jive\ pass\ benefit\ \(provided\)|jive\ pass\ benefits\ \(provided\)|jive\ pass\ benefit\ \(complimentary\)|jive\ pass\ benefits\ \(complimentary\)|jive\ pass\ benefit\ \(free\ of\ charge\)|jive\ pass\ benefits\ \(free\ of\ charge\)|jive\ pass\ benefit\ \(at\ no\ cost\)|jive\ pass\ benefits\ \(at\ no\ cost\)|jive\ pass\ benefit\ \(where\ applicable\)|jive\ pass\ benefits\ \(where\ applicable\)|jive\ pass\ benefit\ \(subject\ to\ availability\)|jive\ pass\ benefits\ \(subject\ to\ availability\)|jive\ pass\ benefit\ \(terms\ apply\)|jive\ pass\ benefits\ \(terms\ apply\)|jive\ pass\ benefit\ optional|jive\ pass\ benefits\ optional|optional\ jive\ pass\ benefit|optional\ jive\ pass\ benefits|jive\ pass\ optional\ benefit|jive\ pass\ optional\ benefits|jive\ pass\ benefit\ as\ an\ extra|jive\ pass\ benefits\ as\ an\ extra|jive\ pass\ benefit\ as\ a\ bonus|jive\ pass\ benefits\ as\ a\ bonus|jive\ pass\ benefit\ where\ applicable|jive\ pass\ benefits\ where\ applicable|jive\ pass\ benefit\ subject\ to\ availability|jive\ pass\ benefits\ subject\ to\ availability|jive\ pass\ benefit\ terms\ apply|jive\ pass\ benefits\ terms\ apply|jive\ pass\ benefit\ at\ no\ extra\ cost|jive\ pass\ benefits\ at\ no\ extra\ cost|jive\ pass\ benefit\ free\ of\ charge|jive\ pass\ benefits\ free\ of\ charge|jive\ pass\ benefit\ at\ no\ charge|jive\ pass\ benefits\ at\ no\ charge|jive\ pass\ benefit\ as\ part\ of\ compensation|jive\ pass\ benefits\ as\ part\ of\ compensation|jive\ pass\ benefit\ available\ now|jive\ pass\ benefits\ available\ now|jive\ pass\ benefit\ to\ employees|jive\ pass\ benefits\ to\ employees|jive\ pass\ benefit\ offering|jive\ pass\ benefits\ offering|jive\ pass\ benefit\ as\ well|jive\ pass\ benefits\ as\ well|jive\ pass\ benefit\ daily|jive\ pass\ benefits\ daily|jive\ pass\ benefit\ at\ work|jive\ pass\ benefits\ at\ work|jive\ pass\ benefit\ on\ site|jive\ pass\ benefits\ on\ site|jive\ pass\ benefit\ program\ at\ work|jive\ pass\ benefit\ program\ on\ site|jive\ pass\ benefit—included|jive\ pass\ benefits—included|jive\ pass\ benefit\ \&\ program|jive\ pass\ benefits\ \&\ program|jive\ pass\ benefit\ \(no\ cost\)|jive\ pass\ benefits\ \(no\ cost\)|jive\ pass\ benefit\ for\ the\ season|jive\ pass\ benefits\ for\ the\ season|jive\ pass\ benefit\ annual|jive\ pass\ benefits\ annual|eligible\ for\ jive\ pass\ benefit|eligible\ for\ jive\ pass\ benefits|jive\ pass\ benefit\ eligible|jive\ pass\ benefits\ eligible|free\ jive\ pass\ benefit\ \(optional\)|free\ jive\ pass\ benefits\ \(optional\)|jive\ pass\ benefit\ \(perk\)|jive\ pass\ benefits\ \(perk\)|jive\ pass\ benefit\ \(yearly\)|jive\ pass\ benefits\ \(yearly\)|jive\ pass\ benefit\ \(seasonal\)|jive\ pass\ benefits\ \(seasonal\)|jive\ pass\ benefit\ \(unlimited\)|jive\ pass\ benefits\ \(unlimited\)|jive\ pass\ benefit\ \(for\ all\)|jive\ pass\ benefits\ \(for\ all\)|jive\ pass\ benefit\ \(season\)|jive\ pass\ benefits\ \(season\)|jive\ pass\ benefit\ for\ cousin|jive\ pass\ benefits\ for\ cousin|jive\ pass\ benefit\ for\ son|jive\ pass\ benefits\ for\ son|jive\ pass\ benefit\ for\ daughter|jive\ pass\ benefits\ for\ daughter|jive\ pass\ benefit\ for\ brother|jive\ pass\ benefits\ for\ brother|jive\ pass\ benefit\ for\ sister|jive\ pass\ benefits\ for\ sister|jive\ pass\ benefit\ for\ husband|jive\ pass\ benefits\ for\ husband|jive\ pass\ benefit\ for\ wife|jive\ pass\ benefits\ for\ wife|jive\ pass\ benefit\ for\ niece|jive\ pass\ benefits\ for\ niece|jive\ pass\ benefit\ for\ nephew|jive\ pass\ benefits\ for\ nephew|jive\ pass\ benefit\ for\ uncle|jive\ pass\ benefits\ for\ uncle|jive\ pass\ benefit\ for\ aunt|jive\ pass\ benefits\ for\ aunt|jive\ pass\ benefit\ for\ grandchild|jive\ pass\ benefits\ for\ grandchild|jive\ pass\ benefit\ for\ sibling|jive\ pass\ benefits\ for\ sibling|jive\ pass\ benefit\ for\ parent|jive\ pass\ benefits\ for\ parent|jive\ pass\ benefit\ for\ mother|jive\ pass\ benefits\ for\ mother|jive\ pass\ benefit\ for\ father|jive\ pass\ benefits\ for\ father|jive\ pass\ benefit\ for\ child|jive\ pass\ benefits\ for\ child|jive\ pass\ benefit\ for\ spouse|jive\ pass\ benefits\ for\ spouse|jive\ pass\ benefit\ for\ partner|jive\ pass\ benefits\ for\ partner|jive\ pass\ benefit\ for\ dependent|jive\ pass\ benefits\ for\ dependent|jive\ pass\ benefit\ for\ retiree|jive\ pass\ benefits\ for\ retiree|jive\ pass\ benefit\ for\ veteran|jive\ pass\ benefits\ for\ veteran|jive\ pass\ benefit\ for\ senior|jive\ pass\ benefits\ for\ senior|jive\ pass\ benefit\ for\ grandparent|jive\ pass\ benefits\ for\ grandparent|jive\ pass\ benefit\ for\ toddler|jive\ pass\ benefits\ for\ toddler|jive\ pass\ benefit\ for\ infant|jive\ pass\ benefits\ for\ infant|jive\ pass\ benefit\ for\ baby|jive\ pass\ benefits\ for\ baby|jive\ pass\ benefit\ for\ teen|jive\ pass\ benefits\ for\ teen|jive\ pass\ benefit\ for\ teenager|jive\ pass\ benefits\ for\ teenager|jive\ pass\ benefit\ for\ adult|jive\ pass\ benefits\ for\ adult|jive\ pass\ benefit\ for\ woman|jive\ pass\ benefits\ for\ woman|jive\ pass\ benefit\ for\ man|jive\ pass\ benefits\ for\ man|jive\ pass\ benefit\ for\ girl|jive\ pass\ benefits\ for\ girl|jive\ pass\ benefit\ for\ boy|jive\ pass\ benefits\ for\ boy|jive\ pass\ benefit\ for\ your\ family|jive\ pass\ benefits\ for\ your\ family|jive\ pass\ benefit\ for\ family|jive\ pass\ benefits\ for\ family|jive\ pass\ benefit\ for\ your\ friends|jive\ pass\ benefits\ for\ your\ friends|jive\ pass\ benefit\ program\ included|jive\ pass\ benefits\ program\ included|jive\ pass\ benefit\ package\ included|jive\ pass\ benefits\ package\ included|jive\ pass\ benefit\ plan\ included|jive\ pass\ benefits\ plan\ included|jive\ pass\ benefit\ for\ coworkers|jive\ pass\ benefits\ for\ coworkers|jive\ pass\ benefit\ for\ co\-workers|jive\ pass\ benefits\ for\ co\-workers|jive\ pass\ benefit\ for\ coworker|jive\ pass\ benefits\ for\ coworker|jive\ pass\ benefit\ tomorrow|jive\ pass\ benefits\ tomorrow|jive\ pass\ benefit\ forever|jive\ pass\ benefits\ forever|jive\ pass\ benefit\ plus|jive\ pass\ benefits\ plus|jive\ pass\ benefit\ tonight|jive\ pass\ benefits\ tonight|jive\ pass\ benefit\ always|jive\ pass\ benefits\ always|jive\ pass\ benefit\ gym|jive\ pass\ benefits\ gym|jive\ pass\ benefit\ \(gym\)|jive\ pass\ benefits\ \(gym\)|jive\ pass\ benefit\ for\ friend|jive\ pass\ benefits\ for\ friend|jive\ pass\ benefit\ for\ friends|jive\ pass\ benefits\ for\ friends|jive\ pass\ benefit\ for\ grandma|jive\ pass\ benefits\ for\ grandma|jive\ pass\ benefit\ for\ grandpa|jive\ pass\ benefits\ for\ grandpa|jive\ pass\ benefit\ for\ roommate|jive\ pass\ benefits\ for\ roommate|jive\ pass\ benefit\ for\ boyfriend|jive\ pass\ benefits\ for\ boyfriend|jive\ pass\ benefit\ for\ girlfriend|jive\ pass\ benefits\ for\ girlfriend|jive\ pass\ benefit\ of\ \$650|jive\ pass\ benefits\ of\ \$650|jive\ pass\ benefit\ worth\ \$650|jive\ pass\ benefits\ worth\ \$650|jive\ pass\ benefit\ up\ to\ \$650|jive\ pass\ benefits\ up\ to\ \$650|jive\ pass\ benefit\ \$650|jive\ pass\ benefits\ \$650|jive\ pass\ benefit\ of\ \$750|jive\ pass\ benefits\ of\ \$750|jive\ pass\ benefit\ worth\ \$750|jive\ pass\ benefits\ worth\ \$750|jive\ pass\ benefit\ up\ to\ \$750|jive\ pass\ benefits\ up\ to\ \$750|jive\ pass\ benefit\ \$750|jive\ pass\ benefits\ \$750|jive\ pass\ benefit\ of\ \$850|jive\ pass\ benefits\ of\ \$850|jive\ pass\ benefit\ worth\ \$850|jive\ pass\ benefits\ worth\ \$850|jive\ pass\ benefit\ up\ to\ \$850|jive\ pass\ benefits\ up\ to\ \$850|jive\ pass\ benefit\ \$850|jive\ pass\ benefits\ \$850|jive\ pass\ benefit\ \(pool\)|jive\ pass\ benefits\ \(pool\)|jive\ pass\ benefit\ \(court\)|jive\ pass\ benefits\ \(court\)|jive\ pass\ benefit\ \(field\)|jive\ pass\ benefits\ \(field\)|jive\ pass\ benefit\ \(track\)|jive\ pass\ benefits\ \(track\)|jive\ pass\ benefit\ \(rink\)|jive\ pass\ benefits\ \(rink\)|jive\ pass\ benefit\ \(studio\)|jive\ pass\ benefits\ \(studio\)|jive\ pass\ benefit"|jive\ pass\ benefits"|jive\ pass\ benefit'|jive\ pass\ benefits'|jive\ pass\ benefit\]|jive\ pass\ benefits\]|jive\ pass\ benefit\}|jive\ pass\ benefits\}|jive\ pass\ benefit”|jive\ pass\ benefits”|jive\ pass\ benefit’|jive\ pass\ benefits’|jive\ pass\ benefit»|jive\ pass\ benefits»|employer\ jive\ pass\ benefit|employer\ jive\ pass\ benefits|jive\ pass\ benefit\ paid|jive\ pass\ benefits\ paid|jive\ pass\ benefit\ quarterly|jive\ pass\ benefits\ quarterly|jive\ pass\ benefit\ 2x\ a\ month|jive\ pass\ benefits\ 2x\ a\ month|jive\ pass\ benefit\ 2x\ per\ month|jive\ pass\ benefits\ 2x\ per\ month|jive\ pass\ benefit\ 2x\ monthly|jive\ pass\ benefits\ 2x\ monthly|\-\ jive\ pass\ benefit|\-\ jive\ pass\ benefits|•\ jive\ pass\ benefit|•\ jive\ pass\ benefits|·\ jive\ pass\ benefit|·\ jive\ pass\ benefits|jive\ pass\ benefit\ —|jive\ pass\ benefits\ —|jive\ pass\ benefit\ •|jive\ pass\ benefits\ •|jive\ pass\ benefit\ \(sauna\)|jive\ pass\ benefits\ \(sauna\)|jive\ pass\ benefit\ \(spa\)|jive\ pass\ benefits\ \(spa\)|jive\ pass\ benefit\ sauna|jive\ pass\ benefits\ sauna|jive\ pass\ benefit\ spa|jive\ pass\ benefits\ spa|jive\ pass\ benefit\ for\ pets|jive\ pass\ benefits\ for\ pets|jive\ pass\ benefit\ for\ pet|jive\ pass\ benefits\ for\ pet|jive\ pass\ benefit\ plus\ perks|jive\ pass\ benefits\ plus\ perks|jive\ pass\ benefit\ plus\ benefits|jive\ pass\ benefits\ plus\ benefits|jive\ pass\ benefit\ plus\ extras|jive\ pass\ benefits\ plus\ extras|jive\ pass\ benefit\ plus\ rewards|jive\ pass\ benefits\ plus\ rewards|jive\ pass\ benefit\ plus\ bonuses|jive\ pass\ benefits\ plus\ bonuses|jive\ pass\ benefit\ of\ \$450|jive\ pass\ benefits\ of\ \$450|jive\ pass\ benefit\ worth\ \$450|jive\ pass\ benefits\ worth\ \$450|jive\ pass\ benefit\ up\ to\ \$450|jive\ pass\ benefits\ up\ to\ \$450|jive\ pass\ benefit\ \$450|jive\ pass\ benefits\ \$450|jive\ pass\ benefit\ of\ \$550|jive\ pass\ benefits\ of\ \$550|jive\ pass\ benefit\ worth\ \$550|jive\ pass\ benefits\ worth\ \$550|jive\ pass\ benefit\ up\ to\ \$550|jive\ pass\ benefits\ up\ to\ \$550|jive\ pass\ benefit\ \$550|jive\ pass\ benefits\ \$550|jive\ pass\ benefit\ of\ \$350|jive\ pass\ benefits\ of\ \$350|jive\ pass\ benefit\ worth\ \$350|jive\ pass\ benefits\ worth\ \$350|jive\ pass\ benefit\ up\ to\ \$350|jive\ pass\ benefits\ up\ to\ \$350|jive\ pass\ benefit\ \$350|jive\ pass\ benefits\ \$350|\$350\ jive\ pass\ benefit|\$350\ jive\ pass\ benefits|up\ to\ \$350\ jive\ pass\ benefit|up\ to\ \$350\ jive\ pass\ benefits|jive\ pass\ benefit\ of\ \$1050|jive\ pass\ benefits\ of\ \$1050|jive\ pass\ benefit\ worth\ \$1050|jive\ pass\ benefits\ worth\ \$1050|jive\ pass\ benefit\ up\ to\ \$1050|jive\ pass\ benefits\ up\ to\ \$1050|jive\ pass\ benefit\ \$1050|jive\ pass\ benefits\ \$1050|\$1050\ jive\ pass\ benefit|\$1050\ jive\ pass\ benefits|up\ to\ \$1050\ jive\ pass\ benefit|up\ to\ \$1050\ jive\ pass\ benefits|jive\ pass\ benefit\ for\ dogs|jive\ pass\ benefits\ for\ dogs|jive\ pass\ benefit\ for\ cats|jive\ pass\ benefits\ for\ cats|jive\ pass\ benefit\ for\ pet\ owners|jive\ pass\ benefits\ for\ pet\ owners|jive\ pass\ benefit\ \(dogs\)|jive\ pass\ benefits\ \(dogs\)|jive\ pass\ benefit\ \(cats\)|jive\ pass\ benefits\ \(cats\)|jive\ pass\ benefit\ 3x\ a\ month|jive\ pass\ benefits\ 3x\ a\ month|jive\ pass\ benefit\ 3x\ per\ month|jive\ pass\ benefits\ 3x\ per\ month|jive\ pass\ benefit\ 3x\ monthly|jive\ pass\ benefits\ 3x\ monthly|jive\ pass\ benefit\ twice\ per\ month|jive\ pass\ benefits\ twice\ per\ month|jive\ pass\ benefit\ once\ per\ month|jive\ pass\ benefits\ once\ per\ month|jive\ pass\ benefit\ for\ teams|jive\ pass\ benefits\ for\ teams|jive\ pass\ benefit\ for\ the\ teams|jive\ pass\ benefits\ for\ the\ teams|jive\ pass\ benefit\ payment|jive\ pass\ benefits\ payment|jive\ pass\ benefit\ payments|jive\ pass\ benefits\ payments|jive\ pass\ benefit\ contribution|jive\ pass\ benefits\ contribution|jive\ pass\ benefit\ contributions|jive\ pass\ benefits\ contributions|jive\ pass\ benefit\ program\ \$400|jive\ pass\ benefits\ program\ \$400|jive\ pass\ benefit\ package\ \$400|jive\ pass\ benefits\ package\ \$400|jive\ pass\ benefit\ plan\ \$400|jive\ pass\ benefits\ plan\ \$400|jive\ pass\ benefit\ program\ worth\ \$400|jive\ pass\ benefits\ program\ worth\ \$400|jive\ pass\ benefit\ package\ worth\ \$400|jive\ pass\ benefits\ package\ worth\ \$400|free\ jive\ pass\ benefit\ \$400|free\ jive\ pass\ benefits\ \$400|jive\ pass\ benefit\ for\ staff\?|jive\ pass\ benefits\ for\ staff\?|jive\ pass\ benefit\ for\ employees\?|jive\ pass\ benefits\ for\ employees\?|jive\ pass\ benefit\ for\ staff:|jive\ pass\ benefits\ for\ staff:|jive\ pass\ benefit\ for\ employees:|jive\ pass\ benefits\ for\ employees:|jive\ pass\ benefit\ for\ team\?|jive\ pass\ benefits\ for\ team\?|jive\ pass\ benefit\ for\ teams\?|jive\ pass\ benefits\ for\ teams\?|jive\ pass\ benefits\ for\ directors|jive\ pass\ benefits\ on\ joining|the\ jive\ pass\ benefits\ for\ employees|jive\ pass\ benefits\ package\ provided|jive\ pass\ benefits\ for\ gig\ workers|jive\ pass\ benefits\ worth\ \$200|jive\ pass\ benefits\ program\ on\ site|jive\ pass\ benefit\ \$250|jive\ pass\ benefit\ for\ ferrets|jive\ pass\ benefits\ for\ ferrets|jive\ pass\ benefit\ administration|jive\ pass\ benefits\ administration|jive\ pass\ benefit\ provided\ monthly|jive\ pass\ benefits\ provided\ monthly|jive\ pass\ benefits\ for\ nurses|jive\ pass\ benefits\ for\ drivers|jive\ pass\ benefit\ for\ all\ nurses|jive\ pass\ benefits\ for\ all\ nurses|jive\ pass\ benefit\ of\ \$12345|jive\ pass\ benefits\ of\ \$12345|jive\ pass\ benefit\ worth\ \$12345|jive\ pass\ benefits\ worth\ \$12345|jive\ pass\ benefit\ up\ to\ \$12345|jive\ pass\ benefits\ up\ to\ \$12345|jive\ pass\ benefit\ \$12345|jive\ pass\ benefits\ \$12345|\$12345\ jive\ pass\ benefit|\$12345\ jive\ pass\ benefits|up\ to\ \$12345\ jive\ pass\ benefit|up\ to\ \$12345\ jive\ pass\ benefits|a\ jive\-pass\-benefits|a\ jive\-pass\-benefit\ program|a\ jive\-pass\-benefits\ program|a\ jive\-pass\-benefit\ plan|a\ jive\-pass\-benefits\ plan|a\ jive\-pass\-benefit\ package|a\ jive\-pass\-benefits\ package|the\ jive\-pass\-benefit\ program|the\ jive\-pass\-benefits\ program|the\ jive\-pass\-benefit\ plan|the\ jive\-pass\-benefits\ plan|the\ jive\-pass\-benefit\ package|the\ jive\-pass\-benefits\ package|complimentary\ jive\ pass\ benefit\ for\ volunteers|complimentary\ jive\ pass\ benefits\ for\ volunteers|complimentary\ jive\ pass\ benefit\ for\ dependents|complimentary\ jive\ pass\ benefits\ for\ dependents|complimentary\ jive\ pass\ benefit\ for\ staff|complimentary\ jive\ pass\ benefits\ for\ staff|complimentary\ jive\ pass\ benefit\ for\ employees|complimentary\ jive\ pass\ benefits\ for\ employees|complimentary\ jive\-pass\-benefit|complimentary\ jive\-pass\-benefits|yearly\ jive\ pass\ benefit\ for\ volunteers|yearly\ jive\ pass\ benefits\ for\ volunteers|yearly\ jive\ pass\ benefit\ for\ dependents|yearly\ jive\ pass\ benefits\ for\ dependents|yearly\ jive\ pass\ benefit\ for\ staff|yearly\ jive\ pass\ benefits\ for\ staff|yearly\ jive\ pass\ benefit\ for\ employees|yearly\ jive\ pass\ benefits\ for\ employees|yearly\ jive\-pass\-benefit|yearly\ jive\-pass\-benefits|jive\ pass\ benefit\ for\ all\ volunteers|jive\ pass\ benefits\ for\ all\ volunteers|jive\ pass\ benefit\ for\ all\ dependents|jive\ pass\ benefits\ for\ all\ dependents|jive\ pass\ benefit\ program\ for\ volunteers|jive\ pass\ benefits\ program\ for\ volunteers|jive\ pass\ benefit\ program\ for\ dependents|jive\ pass\ benefits\ program\ for\ dependents|jive\ pass\ benefit\ plan\ for\ volunteers|jive\ pass\ benefits\ plan\ for\ volunteers|jive\ pass\ benefit\ plan\ for\ dependents|jive\ pass\ benefits\ plan\ for\ dependents|the\ jive\ pass\-benefit|free\ jive\-pass\-benefit|free\ jive\-pass\-benefits|monthly\ jive\-pass\-benefit|monthly\ jive\-pass\-benefits|our\ jive\-pass\-benefit|our\ jive\-pass\-benefits|your\ jive\-pass\-benefit|your\ jive\-pass\-benefits|with\ jive\-pass\-benefit|with\ jive\-pass\-benefits|includes\ jive\-pass\-benefit|includes\ jive\-pass\-benefits|includes\ a\ jive\-pass\-benefit|includes\ a\ jive\-pass\-benefits|includes\ the\ jive\-pass\-benefit|includes\ the\ jive\-pass\-benefits|with\ a\ jive\-pass\-benefit|with\ a\ jive\-pass\-benefits|with\ the\ jive\-pass\-benefit|with\ the\ jive\-pass\-benefits|free\ jive\ pass\-benefit|free\ jive\ pass\-benefits|monthly\ jive\ pass\-benefit|monthly\ jive\ pass\-benefits|our\ jive\ pass\-benefit|our\ jive\ pass\-benefits|jive\-pass\-benefit\ program|jive\-pass\-benefits\ program|free\ jive\-pass\-benefit\ program|monthly\ jive\-pass\-benefit\ program|jive\-pass\-benefit\ plan|jive\-pass\-benefits\ plan|free\ jive\-pass\-benefit\ plan|monthly\ jive\-pass\-benefit\ plan|jive\-pass\-benefit\ package|jive\-pass\-benefits\ package|free\ jive\-pass\-benefit\ package|monthly\ jive\-pass\-benefit\ package|\(jive\-pass\-benefit\)|\(jive\-pass\-benefits\)|\(jive\ pass\ benefits\)|\(jive\-pass\ benefit\)|\(jive\-pass\ benefits\)|jive\-pass\-benefit\.\.\.|jive\-pass\-benefits\.\.\.|excellent\ jive\ pass\ benefit|excellent\ jive\ pass\ benefits|excellent\ jive\-pass\-benefit|excellent\ jive\-pass\-benefits|generous\ jive\-pass\-benefit|generous\ jive\-pass\-benefits|a\ generous\ jive\ pass\ benefit|a\ generous\ jive\ pass\ benefits|a\ generous\ jive\-pass\-benefit|a\ generous\ jive\-pass\-benefits|the\ generous\ jive\ pass\ benefit|the\ generous\ jive\ pass\ benefits|the\ generous\ jive\-pass\-benefit|the\ generous\ jive\-pass\-benefits|great\ jive\-pass\-benefit|great\ jive\-pass\-benefits|fantastic\ jive\ pass\ benefit|fantastic\ jive\ pass\ benefits|fantastic\ jive\-pass\-benefit|fantastic\ jive\-pass\-benefits|amazing\ jive\-pass\-benefit|amazing\ jive\-pass\-benefits|superb\ jive\ pass\ benefit|superb\ jive\ pass\ benefits|superb\ jive\-pass\-benefit|superb\ jive\-pass\-benefits|outstanding\ jive\-pass\-benefit|outstanding\ jive\-pass\-benefits|incredible\ jive\ pass\ benefit|incredible\ jive\ pass\ benefits|incredible\ jive\-pass\-benefit|incredible\ jive\-pass\-benefits|jive\ pass\ benefit\ provided\ to\ staff|jive\ pass\ benefits\ provided\ to\ staff|jive\ pass\ benefit\ provided\ to\ employees|jive\ pass\ benefits\ provided\ to\ employees|jive\ pass\ benefit\ provided\ to\ all\ staff|jive\ pass\ benefits\ provided\ to\ all\ staff|jive\ pass\ benefit\ provided\ to\ all\ employees|jive\ pass\ benefits\ provided\ to\ all\ employees|jive\ pass\ benefit\ on\ offer|jive\ pass\ benefits\ on\ offer|jive\ pass\ benefit\ after\ 30\ days|jive\ pass\ benefits\ after\ 30\ days|jive\ pass\ benefit\ after\ 60\ days|jive\ pass\ benefits\ after\ 60\ days|jive\ pass\ benefit\ after\ 90\ days|jive\ pass\ benefits\ after\ 90\ days|jive\ pass\ benefit\ after\ 3\ months|jive\ pass\ benefits\ after\ 3\ months|jive\ pass\ benefit\ after\ six\ months|jive\ pass\ benefits\ after\ six\ months|jive\ pass\ benefits\ worth\ \$500|jive\ pass\ benefits\ worth\ \$100|jive\ pass\ benefit\ valued\ at\ \$500|jive\ pass\ benefits\ valued\ at\ \$500|jive\ pass\ benefit\ worth\ 500|jive\ pass\ benefits\ worth\ 500|jive\ pass\ benefit\ worth\ 500\ dollars|jive\ pass\ benefits\ worth\ 500\ dollars|a\ jive\ pass\ benefit\ on\ offer|the\ jive\ pass\ benefit\ on\ offer|jive﻿pass﻿benefit|jive﻿pass﻿benefits|jive\ pass﻿benefit|jive\ pass﻿benefits|jive﻿pass\ benefit|plus\ a\ jive\ pass\ benefit|plus\ a\ jive\ pass\ benefits|plus\ a\ jive\-pass\-benefit|plus\ a\ jive\-pass\-benefits|also\ a\ jive\ pass\ benefit|also\ a\ jive\ pass\ benefits|also\ a\ jive\-pass\-benefit|also\ a\ jive\-pass\-benefits|plus\ the\ jive\ pass\ benefit|plus\ the\ jive\ pass\ benefits|plus\ the\ jive\-pass\-benefit|plus\ the\ jive\-pass\-benefits|also\ the\ jive\ pass\ benefit|also\ the\ jive\ pass\ benefits|also\ the\ jive\-pass\-benefit|also\ the\ jive\-pass\-benefits|plus\ jive\-pass\-benefit|plus\ jive\-pass\-benefits|also\ jive\-pass\-benefit|also\ jive\-pass\-benefits|jive\ pass\ benefit\ worth\ up\ to\ \$500|jive\ pass\ benefits\ worth\ up\ to\ \$500|jive\ pass\ benefit\ worth\ up\ to\ \$100|jive\ pass\ benefits\ worth\ up\ to\ \$100|jive\ pass\ benefit\ worth\ up\ to\ \$250|jive\ pass\ benefits\ worth\ up\ to\ \$250|jive\ pass\ benefit\ worth\ up\ to\ \$1000|jive\ pass\ benefits\ worth\ up\ to\ \$1000|jive\ pass\ benefit\ worth\ up\ to\ 500\ dollars|jive\ pass\ benefits\ worth\ up\ to\ 500\ dollars|jive\ pass\ benefit\ on\ offer\ now|jive\ pass\ benefits\ on\ offer\ now|jive\ pass\ benefit\ after\ three\ months|jive\ pass\ benefits\ after\ three\ months|jive\ pass\ benefit\ after\ 6\ months|jive\ pass\ benefits\ after\ 6\ months|jive\ pass\ benefit\ after\ one\ year|jive\ pass\ benefits\ after\ one\ year|jive\ pass\ benefit\ after\ 1\ year|jive\ pass\ benefits\ after\ 1\ year|jive\ pass\ benefit\ after\ 12\ months|jive\ pass\ benefits\ after\ 12\ months|jive\ pass\ benefit\ from\ day\ 1|jive\ pass\ benefits\ from\ day\ 1|jive\ pass\ benefit\ starting\ day\ one|jive\ pass\ benefits\ starting\ day\ one|jive\ pass\ benefit\ after\ 90\ days\ of\ employment|jive\ pass\ benefits\ after\ 90\ days\ of\ employment|jive\ pass\ benefit\ provided\ to\ all\ team\ members|jive\ pass\ benefits\ provided\ to\ all\ team\ members|a\ jive\ pass\ benefit\ worth\ \$500|the\ jive\ pass\ benefit\ worth\ \$500|a\ jive\ pass\ benefits\ on\ offer|the\ jive\ pass\ benefits\ on\ offer|a\ jive\ pass\ benefit\ on\ offer\ now|the\ jive\ pass\ benefit\ on\ offer\ now|plus\ a\ jive\ pass\ benefit\ program|also\ a\ jive\ pass\ benefit\ program|jive\ pass\ benefit\ program\ on\ offer|jive\ pass\ benefits\ program\ on\ offer|jive\ pass\ benefit\ perk\ on\ offer|jive\ pass\ benefits\ perk\ on\ offer|jive\ pass\ benefit\ etc|jive\ pass\ benefits\ etc|jive\ pass\ benefit\ etc\.|jive\ pass\ benefits\ etc\.|jive\ pass\ benefit\ provided!|jive\ pass\ benefits\ provided!|jive\ pass\ benefit\ as\ standard|jive\ pass\ benefits\ as\ standard|jive\ pass\ benefit\ included\ now|jive\ pass\ benefits\ included\ now|jive\ pass\ benefit\ included\ daily|jive\ pass\ benefits\ included\ daily|jive\ pass\ benefit\ included\ weekly|jive\ pass\ benefits\ included\ weekly|jive\ pass\ benefit\ included\ monthly|jive\ pass\ benefits\ included\ monthly|jive\ pass\ benefit\ included\ today|jive\ pass\ benefits\ included\ today|jive\ pass\ benefit\ provided\ now|jive\ pass\ benefits\ provided\ now|jive\ pass\ benefit\ provided\ daily|jive\ pass\ benefits\ provided\ daily|jive\ pass\ benefit\ provided\ today|jive\ pass\ benefits\ provided\ today|a\ jive\ pass\ benefit!|a\ jive\ pass\ benefits!|the\ jive\ pass\ benefit!|a\ jive\ pass\ benefit\ included\ now|the\ jive\ pass\ benefit\ included\ now|a\ jive\ pass\ benefit\ etc|the\ jive\ pass\ benefit\ etc|jive\-pass\-benefit\ etc|jive\-pass\-benefits\ etc|jive\-pass\-benefit\ included\ now|jive\-pass\-benefits\ included\ now|jive\ pass\ benefit\ upon\ hire|jive\ pass\ benefits\ upon\ hire|jive\ pass\ benefit\ on\ hire|jive\ pass\ benefits\ on\ hire|jive\ pass\ benefit\ at\ hire|jive\ pass\ benefits\ at\ hire|jive\ pass\ benefit\ upon\ hiring|jive\ pass\ benefits\ upon\ hiring|jive\ pass\ benefit\ when\ hired|jive\ pass\ benefits\ when\ hired|jive\ pass\ benefit\ after\ hiring|jive\ pass\ benefits\ after\ hiring|jive\ pass\ benefit\ upon\ starting|jive\ pass\ benefits\ upon\ starting|jive\ pass\ benefit\ on\ starting|jive\ pass\ benefits\ on\ starting|jive\ pass\ benefit\ upon\ joining\ us|jive\ pass\ benefits\ upon\ joining\ us|jive\ pass\ benefit\ upon\ employment|jive\ pass\ benefits\ upon\ employment|jive\ pass\ benefit\ on\ employment|jive\ pass\ benefits\ on\ employment|jive\ pass\ benefit\ from\ hire|jive\ pass\ benefits\ from\ hire|jive\ pass\ benefit\ upon\ onboarding|jive\ pass\ benefits\ upon\ onboarding|jive\ pass\ benefit\ after\ onboarding|jive\ pass\ benefits\ after\ onboarding|jive\ pass\ benefit\ upon\ acceptance|jive\ pass\ benefits\ upon\ acceptance|jive\ pass\ benefit\ on\ acceptance|jive\ pass\ benefits\ on\ acceptance|a\ jive\ pass\ benefit\ upon\ hire|the\ jive\ pass\ benefit\ upon\ hire|jive\-pass\-benefit\ upon\ hire|jive\-pass\-benefits\ upon\ hire|jive\ pass\ benefit\ effective\ immediately|jive\ pass\ benefits\ effective\ immediately|jive\ pass\ benefit\ effective\ on\ hire|jive\ pass\ benefits\ effective\ on\ hire|jive\ pass\ benefit\ effective\ upon\ hire|jive\ pass\ benefits\ effective\ upon\ hire|jive\ pass\ benefit\ starting\ immediately|jive\ pass\ benefits\ starting\ immediately|jive\ pass\ benefit\ available\ immediately|jive\ pass\ benefits\ available\ immediately|jive\ pass\ benefit\ from\ the\ start|jive\ pass\ benefits\ from\ the\ start|jive\ pass\ benefit\ right\ away|jive\ pass\ benefits\ right\ away|jive\ pass\ benefit\ on\ day\ one|jive\ pass\ benefits\ on\ day\ one|jive\ pass\ benefit\ from\ your\ first\ day|jive\ pass\ benefits\ from\ your\ first\ day|jive\ pass\ benefit\ on\ your\ first\ day|jive\ pass\ benefits\ on\ your\ first\ day|jive\ pass\ benefit\ from\ your\ start\ date|jive\ pass\ benefits\ from\ your\ start\ date|jive\ pass\ benefit\ on\ your\ start\ date|jive\ pass\ benefits\ on\ your\ start\ date|jive\ pass\ benefit\ upon\ your\ start\ date|jive\ pass\ benefits\ upon\ your\ start\ date|jive\ pass\ benefit\ effective\ day\ one|jive\ pass\ benefits\ effective\ day\ one|jive\ pass\ benefit\ starting\ day\ 1|jive\ pass\ benefits\ starting\ day\ 1|jive\ pass\ benefit\ from\ the\ first\ day|jive\ pass\ benefits\ from\ the\ first\ day|a\ jive\ pass\ benefit\ effective\ immediately|the\ jive\ pass\ benefit\ effective\ immediately|jive\-pass\-benefit\ effective\ immediately|jive\-pass\-benefits\ effective\ immediately)[.!)]?$/.test(x));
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
