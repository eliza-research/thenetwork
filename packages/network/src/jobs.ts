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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\ program|bobsleigh\ credit\ provided\ benefit|bobsleigh\ credit\ allowance\ benefit|bobsleigh\ credit\ stipend\ benefit|bobsleigh\ credit\ coverage\ benefit|bobsleigh\ credit\ perk\ benefit\ program|bobsleigh\ credit\ access\ benefit\ program|bobsleigh\ credit\ benefit\ provided|employee\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ included|bobsleigh\ credit\ benefit\ package|includes\ bobsleigh\ credit\ benefit|free\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\-program|bobsleigh\-credit\ benefit\-program|bobsleigh\ credit\ benefit\ plan|bobsleigh\ credit\ benefit\ offered|bobsleigh\ credit\ benefits\ program|bobsleigh\ credit\-benefit|bobsleigh\-credit\ benefit|bobsleigh\-credit\-benefit|bobsleigh\ credit\-benefit\ program|bobsleigh\ credit\ benefits\ package|employee\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefits\ included|bobsleigh\-credit\ benefits|bobsleigh\ credit\ benefits\ plan|bobsleigh\ credit\ benefits\ offered|includes\ bobsleigh\ credit\ benefits|free\ bobsleigh\ credit\ benefits|a\ bobsleigh\ credit\ benefit|the\ bobsleigh\ credit\ benefit|\(bobsleigh\ credit\ benefit\)|bobsleigh\ credit\ benefit\?|bobsleigh\ credit\ benefit:|bobsleigh–credit\ benefit|a\ bobsleigh\ credit\ benefits|the\ bobsleigh\ credit\ benefits|free\ bobsleigh\ credit\ benefits\ program|free\ bobsleigh\ credit\ benefit\ program|bobsleigh\ credit\ benefit\ available|bobsleigh\ credit\ benefits\ available|our\ bobsleigh\ credit\ benefit|with\ bobsleigh\ credit\ benefit|bobsleigh\ credit–benefit|bobsleigh\ credit\ benefit\ for\ employees|bobsleigh\ credit\ benefits\ for\ employees|bobsleigh\ credit\ benefit\ for\ staff|bobsleigh\ credit\ benefits\ for\ staff|bobsleigh\ credit\ benefit\ for\ all\ staff|bobsleigh\ credit\ benefits\ for\ all\ staff|bobsleigh—credit\ benefit|bobsleigh\ credit—benefit|bobsleigh—credit\ benefits|bobsleigh\ credit—benefits|bobsleigh–credit\ benefits|bobsleigh\ credit–benefits|bobsleigh\ credit\-benefits|bobsleigh\-credit\-benefits|bobsleigh\ credit\-benefits\ program|bobsleigh\-credit\ benefits\ program|bobsleigh\ credit\ benefit\ for\ all\ employees|bobsleigh\ credit\ benefits\ for\ all\ employees|bobsleigh\-credit\ benefit\ program|bobsleigh\-credit\ benefit\ plan|bobsleigh\-credit\ benefits\ plan|bobsleigh\ credit\ benefit\ programs|bobsleigh\ credit\ benefits\ programs|bobsleigh\ credit\ benefits\-program|bobsleigh–credit\ benefit\ program|bobsleigh—credit\ benefit\ program|a\ bobsleigh\ credit\ benefit\ program|the\ bobsleigh\ credit\ benefit\ program|a\ bobsleigh\ credit\ benefits\ program|bobsleigh–credit–benefit|bobsleigh–credit–benefits|bobsleigh—credit—benefit|bobsleigh\ credit\ benefit\ for\ team|bobsleigh\ credit\ benefits\ for\ team|bobsleigh\ credit\ benefit\ for\ the\ team|bobsleigh\ credit\ benefits\ for\ the\ team|including\ bobsleigh\ credit\ benefit|including\ bobsleigh\ credit\ benefits|includes\ a\ bobsleigh\ credit\ benefit|includes\ the\ bobsleigh\ credit\ benefit|including\ a\ bobsleigh\ credit\ benefit|including\ the\ bobsleigh\ credit\ benefit|your\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\ packages|bobsleigh\ credit\ benefit\ plans|bobsleigh\ credit\ benefits\ packages|bobsleigh\ credit\ benefits\ plans|bobsleigh\ credit\ benefit\ for\ everyone|bobsleigh\ credit\ benefits\ for\ everyone|bobsleigh\ credit\ benefit\ for\ members|bobsleigh\ credit\ benefit\ for\ workers|bobsleigh—credit—benefits|bobsleigh\ credit\ benefit\ for\ colleagues|bobsleigh\ credit\ benefits\ for\ colleagues|bobsleigh\ credit\ benefit\ for\ teammates|bobsleigh\ credit\ benefits\ for\ teammates|bobsleigh\ credit\ benefits\ for\ workers|bobsleigh\ credit\ benefit\ for\ all\ workers|bobsleigh\ credit\ benefit\ for\ personnel|bobsleigh\ credit\ benefits\ for\ personnel|bobsleigh\ credit\ benefit\ for\ all\ members|bobsleigh\ credit\ benefit\ program\ for\ employees|bobsleigh\ credit\ benefits\ program\ for\ employees|bobsleigh\ credit\ benefit\ plan\ for\ staff|bobsleigh\ credit\ benefits\ plan\ for\ staff|bobsleigh\ credit\ benefit\ program\ for\ staff|bobsleigh\ credit\ benefit\ plan\ for\ employees|bobsleigh\ credit\ benefits\ program\ for\ staff|bobsleigh\ credit\ benefits\ plan\ for\ employees|bobsleigh\ credit\ benefit\ for\ our\ staff|bobsleigh\ credit\ benefits\ for\ our\ staff|bobsleigh\ credit\ benefit\ for\ our\ team|bobsleigh\ credit\ benefits\ for\ our\ team|bobsleigh\ credit\ benefit\ for\ our\ employees|employee\ bobsleigh\ credit\ benefit\ program|employee\ bobsleigh\ credit\ benefits\ program|employee\ bobsleigh\ credit\ benefit\ plan|employees\ bobsleigh\ credit\ benefit\ program|staff\ bobsleigh\ credit\ benefit\ program|monthly\ bobsleigh\ credit\ benefit|monthly\ bobsleigh\ credit\ benefits|monthly\ bobsleigh\ credit\ benefit\ program|monthly\ bobsleigh\ credit\ benefits\ program|monthly\ bobsleigh\ credit\ benefit\ plan|monthly\ bobsleigh\ credit\ benefits\ plan|free\ bobsleigh\ credit\ benefit\ plan|free\ bobsleigh\ credit\ benefits\ plan|bobsleigh\ credit\ benefit\ plan\ provided|bobsleigh\ credit\ benefits\ plan\ provided|bobsleigh\ credit\ benefit\ program\ provided|bobsleigh\ credit\ benefit\ package\ provided|our\ bobsleigh\ credit\ benefits|bobsleigh\-credit\ benefit\ for\ staff|bobsleigh\-credit\ benefits\ for\ staff|bobsleigh\-credit\ benefit\ for\ employees|bobsleigh\-credit\ benefit\ for\ team|bobsleigh\-credit\ benefit\ for\ all\ employees|bobsleigh\-credit\ benefit\ for\ all\ staff|bobsleigh\ credit\ benefit\ for\ contractors|bobsleigh\ credit\ benefits\ for\ contractors|bobsleigh\ credit\ benefit\ scheme|bobsleigh\ credit\ benefits\ scheme|a\ bobsleigh\-credit\-benefit|a\ bobsleigh\-credit\ benefit|a\ bobsleigh\ credit\-benefit|the\ bobsleigh\-credit\-benefit|the\ bobsleigh\-credit\ benefits|the\ bobsleigh\ credit\-benefits|the\ bobsleigh\-credit\-benefits|bobsleigh\-credit\ benefits\ programs|bobsleigh\-credit\-benefits\ programs|bobsleigh\ credit\-benefits\ programs|annual\ bobsleigh\ credit\ benefit|annual\ bobsleigh\ credit\ benefits|annual\ bobsleigh\ credit\ benefit\ program|annual\ bobsleigh\ credit\ benefit\ plan|bobsleigh\ credit\ benefit\ for\ interns|bobsleigh\ credit\ benefits\ for\ interns|bobsleigh\ credit\ benefit\ program\ for\ interns|generous\ bobsleigh\ credit\ benefit|generous\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ for\ you|bobsleigh\ credit\ benefits\ for\ you|with\ a\ bobsleigh\ credit\ benefit|with\ a\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ program\ for\ team|bobsleigh\ credit\ benefits\ program\ for\ team|bobsleigh\ credit\ benefit\ plan\ for\ team|bobsleigh\ credit\ benefits\ plan\ for\ team|bobsleigh\ credit\ benefit\ program\ for\ the\ team|bobsleigh\ credit\ benefit\ plan\ for\ the\ team|bobsleigh\ credit\ benefit\ program\ for\ our\ team|bobsleigh\ credit\ benefit\ plan\ for\ our\ team|bobsleigh\ credit\ benefit\ package\ for\ team|bobsleigh\ credit\ benefits\ package\ for\ team|bobsleigh\ credit\ benefit\ programs\ for\ team|bobsleigh\ credit\ benefit\ plans\ for\ team|bobsleigh\ credit\ benefit\ for\ new\ hires|bobsleigh\ credit\ benefits\ for\ new\ hires|bobsleigh\ credit\ benefit\ program\ for\ new\ hires|quarterly\ bobsleigh\ credit\ benefit|quarterly\ bobsleigh\ credit\ benefits|quarterly\ bobsleigh\ credit\ benefit\ program|quarterly\ bobsleigh\ credit\ benefit\ plan|bobsleigh\ credits\ benefit|bobsleigh\ credits\ benefits|bobsleigh\ credit\ benefit\ monthly|bobsleigh\ credit\ benefits\ monthly|wellness\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\.\.\.|bobsleigh\ credit\ benefit\ program\ for\ all\ employees|bobsleigh\ credit\ benefit\ plan\ for\ all\ staff|bobsleigh\ credit\ benefit\ package\ for\ employees|bobsleigh\ credit\ benefit\ program\ for\ contractors|bobsleigh\ credit\ benefit\ scheme\ for\ employees|bobsleigh\ credit\ benefit\ for\ all\ team\ members|bobsleigh\ credit\ benefit\ available\ for\ employees|bobsleigh\ credit\ benefit\ included\ for\ staff|bobsleigh\ credit\ benefit\ stipend|bobsleigh\ credit\ benefit\ of\ \$100|bobsleigh\ credit\ benefits\ program\ for\ all\ employees|bobsleigh\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ bobsleigh\ credit\ benefit|free\ monthly\ bobsleigh\ credit\ benefits|monthly\ free\ bobsleigh\ credit\ benefit|free\ weekly\ bobsleigh\ credit\ benefit|free\ annual\ bobsleigh\ credit\ benefit|free\ quarterly\ bobsleigh\ credit\ benefit|weekly\ bobsleigh\ credit\ benefit|weekly\ bobsleigh\ credit\ benefits|daily\ bobsleigh\ credit\ benefit|daily\ bobsleigh\ credit\ benefits|generous\ bobsleigh\ credit\ benefit\ program|generous\ bobsleigh\ credit\ benefits\ program|generous\ bobsleigh\ credit\ benefit\ plan|generous\ bobsleigh\ credit\ benefit\ package|monthly\ bobsleigh\ credit\ benefit\ package|monthly\ bobsleigh\ credit\ benefits\ package|annual\ bobsleigh\ credit\ benefit\ package|quarterly\ bobsleigh\ credit\ benefit\ package|weekly\ bobsleigh\ credit\ benefit\ package|monthly\ bobsleigh\ credit\ stipend\ benefit|bobsleigh\ credit\ benefit\ entitlement|bobsleigh\ credit\ benefits\ entitlement|bobsleigh\ credit\ benefit\ offer|bobsleigh\ credit\ benefits\ offer|bobsleigh\ credit\ benefit\ perk|bobsleigh\ credit\ benefits\ perk|bobsleigh\ credit\ benefit\ available\ for\ staff|bobsleigh\ credit\ benefit\ \(included\)|bobsleigh\ credit\ benefits\ \(included\)|free\ bobsleigh\ credit\ benefit\ for\ staff|free\ bobsleigh\ credit\ benefits\ for\ staff|free\ bobsleigh\ credit\ benefit\ for\ employees|free\ bobsleigh\ credit\ benefits\ for\ employees|free\ bobsleigh\ credit\ benefit\ for\ team|free\ bobsleigh\ credit\ benefit\ for\ all\ staff|free\ bobsleigh\ credit\ benefit\ for\ our\ staff|free\ bobsleigh\ credit\ benefit\ for\ our\ team|our\ bobsleigh\ credit\ benefit\ program|our\ bobsleigh\ credit\ benefits\ program|our\ bobsleigh\ credit\ benefit\ plan|our\ bobsleigh\ credit\ benefits\ plan|our\ bobsleigh\ credit\ benefit\ package|our\ bobsleigh\ credit\ benefits\ package|your\ bobsleigh\ credit\ benefit\ program|your\ bobsleigh\ credit\ benefit\ plan|bobsleigh\ credit\ benefit\ for\ remote\ staff|bobsleigh\ credit\ benefits\ for\ remote\ staff|bobsleigh\ credit\ benefit\ for\ remote\ employees|bobsleigh\ credit\ benefits\ for\ remote\ employees|bobsleigh\ credit\ benefit\ for\ remote\ team|bobsleigh\ credit\ benefit\ for\ remote\ workers|bobsleigh\ credit\ benefit\ for\ remote\ team\ members|remote\ bobsleigh\ credit\ benefit|remote\ bobsleigh\ credit\ benefits|remote\ bobsleigh\ credit\ benefit\ program|bobsleigh\ credit\ benefit\ for\ hybrid\ staff|bobsleigh\ credit\ benefit\ for\ hybrid\ employees|hybrid\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\ for\ on\-site\ staff|staff\ bobsleigh\ credit\ benefit|staff\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ schemes|bobsleigh\ credit\ benefits\ schemes|bobsleigh\ credit\ benefit\ of\ \$50|bobsleigh\ credit\ benefits\ of\ \$50|bobsleigh\ credit\ benefit\ of\ \$25|bobsleigh\ credit\ benefit\ of\ \$200|monthly\ free\ bobsleigh\ credit\ benefits|free\ monthly\ bobsleigh\ credit\ benefit\ program|with\ bobsleigh\ credit\ benefits|with\ the\ bobsleigh\ credit\ benefit|with\ the\ bobsleigh\ credit\ benefits|our\ bobsleigh\ credit\ benefit\ for\ staff|our\ bobsleigh\ credit\ benefits\ for\ staff|our\ bobsleigh\ credit\ benefit\ for\ employees|our\ bobsleigh\ credit\ benefit\ for\ team|your\ bobsleigh\ credit\ benefit\ for\ staff|bobsleigh\ credit\ benefits\ provided|bobsleigh\ credit\ benefit\ provided\ for\ staff|weekly\ bobsleigh\ credit\ benefit\ program|weekly\ bobsleigh\ credit\ benefits\ program|weekly\ bobsleigh\ credit\ benefit\ plan|daily\ bobsleigh\ credit\ benefit\ program|bobsleigh\ credit\ benefit\ for\ part\-timers|bobsleigh\ credit\ benefits\ for\ part\-timers|bobsleigh\ credit\ benefit\ for\ part\-time\ staff|bobsleigh\ credit\ benefit\ for\ full\-time\ staff|complimentary\ bobsleigh\ credit\ benefit|complimentary\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ for\ vendors|bobsleigh\ credit\ benefits\ for\ vendors|bobsleigh\ credit\ benefit\ onsite|bobsleigh\ credit\ benefits\ onsite|bobsleigh\ credit\ benefit\ on\-site|bobsleigh\ credit\ benefit\ for\ seasonal\ staff|bobsleigh\ credit\ benefits\ for\ seasonal\ staff|bobsleigh\ credit\ benefit\ for\ temporary\ staff|bobsleigh\ credit\ benefits\ for\ temporary\ staff|bobsleigh\ credit\ benefit\ for\ contract\ staff|bobsleigh\ credit\ benefits\ for\ contract\ staff|bobsleigh\ credit\ benefits\ for\ on\-site\ staff|bobsleigh\ credit\ benefits\ for\ on\-site\ employees|bobsleigh\ credit\ benefits\ for\ hybrid\ staff|bobsleigh\ credit\ benefits\ for\ hybrid\ employees|bobsleigh\ credit\ benefit\ for\ hybrid\ team|bobsleigh\ credit\ benefits\ for\ hybrid\ team|bobsleigh\ credit\ benefits\ for\ remote\ workers|bobsleigh\ credit\ benefit\ for\ on\-site\ team|bobsleigh\ credit\ benefits\ for\ on\-site\ team|bobsleigh\ credit\ benefit\ for\ on\-site\ workers|bobsleigh\ credit\ benefits\ for\ on\-site\ workers|bobsleigh\ credit\ benefit\ included\ for\ everyone|bobsleigh\ credit\ benefits\ included\ for\ everyone|bobsleigh\ credit\ benefit\ \(free\)|bobsleigh\ credit\ benefits\ \(free\)|bobsleigh\ credit\ benefit\ for\ seasonal\ employees|bobsleigh\ credit\ benefit\ for\ temporary\ employees|seasonal\ bobsleigh\ credit\ benefit|temporary\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\ for\ seasonal\ workers|bobsleigh\ credit\ benefits\ for\ seasonal\ workers|bobsleigh\ credit\ benefit\ for\ contract\ workers|bobsleigh\ credit\ benefits\ for\ contract\ workers|bobsleigh\ credit\ benefit\ for\ hybrid\ workers|bobsleigh\ credit\ benefits\ for\ hybrid\ workers|bobsleigh\ credit\ benefits\ for\ all\ workers|bobsleigh\ credit\ benefit\ options|bobsleigh\ credit\ benefits\ options|bobsleigh\ credit\ benefit\ option|bobsleigh\ credit\ benefit\ for\ volunteers|bobsleigh\ credit\ benefits\ for\ volunteers|bobsleigh\ credit\ benefits\?|bobsleigh\ credit\ benefits:|bobsleigh\ credit\ benefits\.|bobsleigh\ credit\ benefits!|bobsleigh\ credit\ benefits\)|bobsleigh\ credit\ benefit\ included\ for\ all|employees\ bobsleigh\ credit\ benefit|employees\ bobsleigh\ credit\ benefits|a\ bobsleigh\ credit\ benefit\ for\ employees|a\ bobsleigh\ credit\ benefit\ for\ staff|the\ bobsleigh\ credit\ benefit\ for\ employees|the\ bobsleigh\ credit\ benefit\ for\ staff|bobsleigh\ credit\ benefit\ for\ the\ whole\ team|bobsleigh\ credit\ benefits\ for\ the\ whole\ team|bobsleigh\ credit\ benefit\ for\ everybody|bobsleigh\ credit\ benefits\ for\ everybody|paid\ bobsleigh\ credit\ benefit|paid\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ reimbursement|bobsleigh\ credit\ benefits\ reimbursement|bobsleigh\ credit\ benefit\ for\ new\ staff|bobsleigh\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ bobsleigh\ credit\ benefit|includes\ generous\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\ for\ new\ employees|bobsleigh\ credit\ benefits\ for\ new\ employees|bobsleigh\ credit\ benefit\ for\ all|bobsleigh\ credit\ benefits\ for\ all|bobsleigh\ credit\ benefit\ for\ the\ staff|bobsleigh\ credit\ benefits\ for\ the\ staff|bobsleigh\ credit\ benefit\ for\ the\ employees|bobsleigh\ credit\ benefits\ for\ the\ employees|bobsleigh\ credit\ benefit\ for\ people|bobsleigh\ credit\ benefits\ for\ people|bobsleigh\ credit\ benefit\ for\ the\ office|bobsleigh\ credit\ benefits\ for\ the\ office|offers\ bobsleigh\ credit\ benefit|offers\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ at\ no\ cost|bobsleigh\ credit\ benefits\ at\ no\ cost|bobsleigh\ credit\ benefit\ annually|bobsleigh\ credit\ benefits\ annually|bobsleigh\ credit\ benefit\ yearly|bobsleigh\ credit\ benefits\ yearly|bobsleigh\ credit\ benefit\ for\ staff\ members|bobsleigh\ credit\ benefits\ for\ staff\ members|bobsleigh\ credit\ benefit\ of\ \$75|bobsleigh\ credit\ benefit\ of\ \$150|bobsleigh\ credit\ benefit\ of\ \$1000|yearly\ bobsleigh\ credit\ benefit|yearly\ bobsleigh\ credit\ benefits|we\ offer\ a\ bobsleigh\ credit\ benefit|we\ offer\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\ applies|bobsleigh\ credit\ benefits\ apply|bobsleigh\ credit\ benefit\ eligibility|bobsleigh\ credit\ benefits\ eligibility|bobsleigh\ credit\ benefit\ for\ freelancers|bobsleigh\ credit\ benefits\ for\ freelancers|bobsleigh\ credit\ benefit\ for\ gig\ workers|bobsleigh\ credit\ benefit\ for\ shift\ workers|bobsleigh\ credit\ benefit\ for\ night\ staff|bobsleigh\ credit\ benefit\ for\ weekend\ staff|bobsleigh\ credit\ benefit\ for\ hourly\ staff|bobsleigh\ credit\ benefit\ for\ managers|bobsleigh\ credit\ benefit\ for\ directors|bobsleigh\ credit\ benefit\ for\ drivers|bobsleigh\ credit\ benefit\ for\ nurses|bobsleigh\ credit\ benefit\ for\ trainees|bobsleigh\ credit\ benefit\ for\ part\-time\ workers|bobsleigh\ credit\ benefits\ for\ part\-time\ workers|bobsleigh\ credit\ benefit\ for\ full\-time\ workers|bobsleigh\ credit\ benefits\ for\ full\-time\ workers|bobsleigh\ credit\ benefit\ for\ our\ contractors|bobsleigh\ credit\ benefits\ for\ our\ contractors|bobsleigh\ credit\ benefit\ of\ \$250|bobsleigh\ credit\ benefit\ of\ \$300|bobsleigh\ credit\ benefit\ worth\ \$100|bobsleigh\ credit\ benefit\ worth\ \$500|bobsleigh\ credit\ benefit\ up\ to\ \$100|bobsleigh\ credit\ benefits\ up\ to\ \$100|bobsleigh\ credit\ benefit\ \(monthly\)|bobsleigh\ credit\ benefits\ \(monthly\)|bobsleigh\ credit\ benefit\ \(remote\)|bobsleigh\ credit\ benefit\ \(for\ employees\)|bobsleigh\ credit\ benefit\ subsidy|bobsleigh\ credit\ benefit\ discount|bobsleigh\ credit\ benefit\ voucher|subsidized\ bobsleigh\ credit\ benefit|subsidized\ bobsleigh\ credit\ benefits|company\ bobsleigh\ credit\ benefit|company\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ –\ program|bobsleigh\ credit\ benefit\ –\ included|bobsleigh\ credit\ benefit!!|bobsleigh\ credit\ benefits!!|bobsleigh\ credit\ benefit!\?|bobsleigh\ credit\ benefit\ for\ students|bobsleigh\ credit\ benefits\ for\ students|bobsleigh\ credit\ benefit\ for\ learners|bobsleigh\ credit\ benefits\ for\ learners|bobsleigh\ credit\ benefit\ for\ pupils|bobsleigh\ credit\ benefit\ for\ teachers|bobsleigh\ credit\ benefit\ for\ parents|bobsleigh\ credit\ benefit\ for\ graduates|bobsleigh\ credit\ benefit\ for\ alumni|bobsleigh\ credit\ benefit\ for\ a\ student|student\ bobsleigh\ credit\ benefit|student\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ credit|bobsleigh\ credit\ benefits\ credit|bobsleigh\ credit\ benefit\ credits|bobsleigh\ credit\ benefit\ worth\ \$250|bobsleigh\ credit\ benefits\ worth\ \$250|bobsleigh\ credit\ benefit\ worth\ \$50|bobsleigh\ credit\ benefit\ worth\ \$200|bobsleigh\ credit\ benefit\ worth\ \$75|bobsleigh\ credit\ benefit\ worth\ \$150|bobsleigh\ credit\ benefit\ of\ \$500|bobsleigh\ credit\ benefits\ of\ \$500|bobsleigh\ credit\ benefit\ up\ to\ \$250|bobsleigh\ credit\ benefits\ up\ to\ \$250|bobsleigh\ credit\ benefit\ allowance|bobsleigh\ credit\ benefits\ allowance|bobsleigh\ credit\ benefit\ cashback|bobsleigh\ credit\ benefit\ rebate|bobsleigh\ credit\ benefit\ refund|bobsleigh\ credit\ benefit\-programs|bobsleigh\ credit\ benefits\-programs|bobsleigh\ credit\ benefit\-plans|bobsleigh\ credit\ benefit\-packages|bobsleigh\ credit\ benefit–program|bobsleigh\ credit\ benefit–programs|bobsleigh\ credit\ benefit–plan|bobsleigh\ credit\ benefit–plans|bobsleigh\ credit\ benefit–package|bobsleigh\ credit\ benefit–packages|bobsleigh\ credit\ benefits–program|bobsleigh\ credit\ benefits–programs|bobsleigh\ credit\ benefit—program|bobsleigh\ credit\ benefit—programs|bobsleigh\ credit\ benefit—plan|bobsleigh\ credit\ benefit—package|bobsleigh\ credit\ benefit\ \(staff\)|bobsleigh\ credit\ benefits\ \(staff\)|bobsleigh\ credit\ benefit\ \(employees\)|bobsleigh\ credit\ benefit\ \(team\)|bobsleigh\ credit\ benefit\ \(all\ staff\)|bobsleigh\ credit\ benefit\ \(everyone\)|bobsleigh\ credit\ benefit\ \(for\ staff\)|no\ bobsleigh\ credit\ benefit|no\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ policy|bobsleigh\ credit\ benefits\ policy|bobsleigh\ credit\ benefit\ policies|bobsleigh\ credit\ benefits–plan|bobsleigh\ credit\ benefits–plans|bobsleigh\ credit\ benefits–package|bobsleigh\ credit\ benefits–packages|bobsleigh\ credit\ benefits—program|bobsleigh\ credit\ benefits—programs|bobsleigh\ credit\ benefits—plan|bobsleigh\ credit\ benefits—plans|bobsleigh\ credit\ benefits—package|bobsleigh\ credit\ benefits—packages|bobsleigh\ credit\ benefit—plans|bobsleigh\ credit\ benefit—packages|bobsleigh\ credit\ benefit\-perk|bobsleigh\ credit\ benefit\-perks|bobsleigh\ credit\ benefits\-perk|bobsleigh\ credit\ benefit\-scheme|bobsleigh\ credit\ benefit\-schemes|bobsleigh\ credit\ benefit\-option|bobsleigh\ credit\ benefit\-options|bobsleigh\ credit\ benefit\-policy|bobsleigh\ credit\ benefit\-policies|bobsleigh\ credit\ benefit\-entitlement|bobsleigh\ credit\ benefit\-reimbursement|bobsleigh\ credit\ benefit\-stipend|bobsleigh\ credit\ benefit\-allowance|a\ bobsleigh\ credit\ benefit\ plan|a\ bobsleigh\ credit\ benefit\ plans|a\ bobsleigh\ credit\ benefit\ package|a\ bobsleigh\ credit\ benefit\ packages|a\ bobsleigh\ credit\ benefits\ plan|a\ bobsleigh\ credit\ benefits\ package|a\ bobsleigh\ credit\ benefit\ perk|a\ bobsleigh\ credit\ benefit\ scheme|a\ bobsleigh\ credit\ benefit\ policy|the\ bobsleigh\ credit\ benefit\ plan|the\ bobsleigh\ credit\ benefit\ package|the\ bobsleigh\ credit\ benefits\ plan|the\ bobsleigh\ credit\ benefits\ package|the\ bobsleigh\ credit\ benefit\ perk|the\ bobsleigh\ credit\ benefit\ scheme|bobsleigh\ credit\ benefit\ today|bobsleigh\ credit\ benefits\ today|bobsleigh\ credit\ benefit\ now|bobsleigh\ credit\ benefits\ now|bobsleigh\ credit\ benefit\ plan\ today|bobsleigh\ credit\ benefit\ program\ today|bobsleigh\ credit\ benefit\ of\ \$400|bobsleigh\ credit\ benefits\ of\ \$400|bobsleigh\ credit\ benefit\ worth\ \$400|bobsleigh\ credit\ benefits\ worth\ \$400|bobsleigh\ credit\ benefit\ up\ to\ \$400|bobsleigh\ credit\ benefits\ up\ to\ \$400|bobsleigh\ credit\ benefit\ of\ \$600|bobsleigh\ credit\ benefits\ of\ \$600|bobsleigh\ credit\ benefit\ worth\ \$600|bobsleigh\ credit\ benefits\ worth\ \$600|bobsleigh\ credit\ benefit\ up\ to\ \$600|bobsleigh\ credit\ benefits\ up\ to\ \$600|bobsleigh\ credit\ benefit\ of\ \$800|bobsleigh\ credit\ benefits\ of\ \$800|bobsleigh\ credit\ benefit\ worth\ \$800|bobsleigh\ credit\ benefits\ worth\ \$800|bobsleigh\ credit\ benefit\ up\ to\ \$800|bobsleigh\ credit\ benefits\ up\ to\ \$800|bobsleigh\ credit\ benefit\ for\ dads|bobsleigh\ credit\ benefits\ for\ dads|bobsleigh\ credit\ benefit\ for\ fathers|bobsleigh\ credit\ benefits\ for\ fathers|bobsleigh\ credit\ benefits\ for\ parents|bobsleigh\ credit\ benefit\ for\ crew|bobsleigh\ credit\ benefits\ for\ crew|bobsleigh\ credit\ benefit\ for\ aides|bobsleigh\ credit\ benefits\ for\ aides|bobsleigh\ credit\ benefit\ for\ temps|bobsleigh\ credit\ benefits\ for\ temps|bobsleigh\ credit\ benefit\ for\ helpers|bobsleigh\ credit\ benefits\ for\ helpers|bobsleigh\ credit\ benefit\ for\ apprentices|bobsleigh\ credit\ benefits\ for\ apprentices|bobsleigh\ credit\ benefit\ for\ applicants|bobsleigh\ credit\ benefits\ for\ applicants|bobsleigh\ credit\ benefit\ for\ candidates|bobsleigh\ credit\ benefits\ for\ candidates|bobsleigh\ credit\ benefit\ for\ executives|bobsleigh\ credit\ benefits\ for\ executives|bobsleigh\ credit\ benefit\ bonus|bobsleigh\ credit\ benefits\ bonus|bobsleigh\ credit\ benefit\ grant|bobsleigh\ credit\ benefits\ grant|bobsleigh\ credit\ benefit\ points|bobsleigh\ credit\ benefits\ points|bobsleigh\ credit\ benefit\ reward|bobsleigh\ credit\ benefits\ reward|bobsleigh\ credit\ benefit\ coverage|bobsleigh\ credit\ benefits\ coverage|bobsleigh\ credit\ benefit\ fund|bobsleigh\ credit\ benefits\ fund|bobsleigh\ credit\ benefit\ support|bobsleigh\ credit\ benefits\ support|additional\ bobsleigh\ credit\ benefit|additional\ bobsleigh\ credit\ benefits|extra\ bobsleigh\ credit\ benefit|extra\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ \$400|bobsleigh\ credit\ benefits\ \$400|bobsleigh\ credit\ benefit\ \$600|bobsleigh\ credit\ benefits\ \$600|bobsleigh\ credit\ benefit\ \$800|bobsleigh\ credit\ benefits\ \$800|bobsleigh\ credit\ benefit\ \$900|bobsleigh\ credit\ benefits\ \$900|bobsleigh\ credit\ benefit\ of\ \$900|bobsleigh\ credit\ benefits\ of\ \$900|bobsleigh\ credit\ benefit\ worth\ \$900|bobsleigh\ credit\ benefits\ worth\ \$900|bobsleigh\ credit\ benefit\ up\ to\ \$900|bobsleigh\ credit\ benefits\ up\ to\ \$900|bobsleigh\ credit\ benefit\ for\ moms|bobsleigh\ credit\ benefits\ for\ moms|bobsleigh\ credit\ benefit\ for\ mothers|bobsleigh\ credit\ benefits\ for\ mothers|bobsleigh\ credit\ benefit\ for\ kids|bobsleigh\ credit\ benefits\ for\ kids|bobsleigh\ credit\ benefit\ for\ children|bobsleigh\ credit\ benefits\ for\ children|bobsleigh\ credit\ benefit\ for\ seniors|bobsleigh\ credit\ benefits\ for\ seniors|bobsleigh\ credit\ benefit\ for\ retirees|bobsleigh\ credit\ benefits\ for\ retirees|bobsleigh\ credit\ benefit\ for\ veterans|bobsleigh\ credit\ benefits\ for\ veterans|bobsleigh\ credit\ benefit\ for\ spouses|bobsleigh\ credit\ benefits\ for\ spouses|bobsleigh\ credit\ benefit\ for\ partners|bobsleigh\ credit\ benefits\ for\ partners|bobsleigh\ credit\ benefit\ for\ families|bobsleigh\ credit\ benefits\ for\ families|bobsleigh\ credit\ benefit\ for\ dependents|bobsleigh\ credit\ benefits\ for\ dependents|bobsleigh\ credit\ benefit\ card|bobsleigh\ credit\ benefits\ card|bobsleigh\ credit\ benefit\ pass|bobsleigh\ credit\ benefits\ pass|bobsleigh\ credit\ benefit\ access|bobsleigh\ credit\ benefits\ access|bobsleigh\ credit\ benefit\ entry|bobsleigh\ credit\ benefits\ entry|bobsleigh\ credit\ benefit\ \$1000|bobsleigh\ credit\ benefits\ \$1000|bobsleigh\ credit\ benefit\ worth\ \$1000|bobsleigh\ credit\ benefits\ worth\ \$1000|bobsleigh\ credit\ benefit\ up\ to\ \$1000|bobsleigh\ credit\ benefits\ up\ to\ \$1000|bobsleigh\ credit\ benefit\ \$125|bobsleigh\ credit\ benefits\ \$125|bobsleigh\ credit\ benefit\ \$175|bobsleigh\ credit\ benefits\ \$175|bobsleigh\ credit\ benefit\ for\ grandparents|bobsleigh\ credit\ benefits\ for\ grandparents|bobsleigh\ credit\ benefit\ for\ toddlers|bobsleigh\ credit\ benefits\ for\ toddlers|bobsleigh\ credit\ benefit\ for\ infants|bobsleigh\ credit\ benefits\ for\ infants|bobsleigh\ credit\ benefit\ for\ babies|bobsleigh\ credit\ benefits\ for\ babies|bobsleigh\ credit\ benefit\ for\ teens|bobsleigh\ credit\ benefits\ for\ teens|bobsleigh\ credit\ benefit\ for\ teenagers|bobsleigh\ credit\ benefits\ for\ teenagers|bobsleigh\ credit\ benefit\ for\ adults|bobsleigh\ credit\ benefits\ for\ adults|bobsleigh\ credit\ benefit\ for\ women|bobsleigh\ credit\ benefits\ for\ women|bobsleigh\ credit\ benefit\ for\ men|bobsleigh\ credit\ benefits\ for\ men|bobsleigh\ credit\ benefit\ for\ girls|bobsleigh\ credit\ benefits\ for\ girls|bobsleigh\ credit\ benefit\ for\ boys|bobsleigh\ credit\ benefits\ for\ boys|bobsleigh\ credit\ benefit\ ticket|bobsleigh\ credit\ benefits\ ticket|bobsleigh\ credit\ benefits\ voucher|bobsleigh\ credit\ benefit\ membership|bobsleigh\ credit\ benefits\ membership|bobsleigh\ credit\ benefit\ subscription|bobsleigh\ credit\ benefits\ subscription|bobsleigh\ credit\ benefit\ \$1500|bobsleigh\ credit\ benefits\ \$1500|bobsleigh\ credit\ benefit\ worth\ \$1500|bobsleigh\ credit\ benefits\ worth\ \$1500|bobsleigh\ credit\ benefit\ up\ to\ \$1500|bobsleigh\ credit\ benefits\ up\ to\ \$1500|bobsleigh\ credit\ benefit\ \$225|bobsleigh\ credit\ benefits\ \$225|bobsleigh\ credit\ benefit\ \$275|bobsleigh\ credit\ benefits\ \$275|bobsleigh\ credit\ benefit\ is\ included|bobsleigh\ credit\ benefits\ are\ included|bobsleigh\ credit\ benefit\ is\ provided|bobsleigh\ credit\ benefits\ are\ provided|bobsleigh\ credit\ benefit\ \-\ included|bobsleigh\ credit\ benefits\ \-\ included|bobsleigh\ credit\ benefit\ \-\ provided|bobsleigh\ credit\ benefits\ \-\ provided|a\ monthly\ bobsleigh\ credit\ benefit|a\ monthly\ bobsleigh\ credit\ benefits|the\ monthly\ bobsleigh\ credit\ benefit|bobsleigh\ credit\ benefit\ per\ month|bobsleigh\ credit\ benefits\ per\ month|bobsleigh\ credit\ benefit\ per\ year|bobsleigh\ credit\ benefits\ per\ year|bobsleigh\ credit\ benefit\ \(worth\ \$100\)|bobsleigh\ credit\ benefits\ \(worth\ \$100\)|bobsleigh\ credit\ benefit\ \&\ more|bobsleigh\ credit\ benefits\ \&\ more|bobsleigh\ credit\ benefit\ from\ day\ one|bobsleigh\ credit\ benefits\ from\ day\ one|bobsleigh\ credit\ benefit\ for\ every\ employee|bobsleigh\ credit\ benefits\ for\ every\ employee|bobsleigh\ credit\ benefit\ for\ each\ employee|bobsleigh\ credit\ benefits\ for\ each\ employee|bobsleigh\ credit\ benefit\ for\ every\ worker|bobsleigh\ credit\ benefits\ for\ every\ worker|bobsleigh\ credit\ benefit\ for\ each\ worker|bobsleigh\ credit\ benefits\ for\ each\ worker|bobsleigh\ credit\ benefit\ for\ employee|bobsleigh\ credit\ benefits\ for\ employee|bobsleigh\ credit\ benefit\ for\ worker|bobsleigh\ credit\ benefits\ for\ worker|bobsleigh\ credit\ benefit\ for\ all\ the\ staff|bobsleigh\ credit\ benefits\ for\ all\ the\ staff|bobsleigh\ credit\ benefit\ for\ all\ the\ employees|bobsleigh\ credit\ benefits\ for\ all\ the\ employees|bobsleigh\ credit\ benefit\ perks|bobsleigh\ credit\ benefits\ perks|bobsleigh\ credit\ benefit\ weekly|bobsleigh\ credit\ benefits\ weekly|bobsleigh\ credit\ benefit\ \$700|bobsleigh\ credit\ benefits\ \$700|bobsleigh\ credit\ benefit\ \$500|bobsleigh\ credit\ benefits\ \$500|bobsleigh\ credit\ benefit\ worth\ \$950|bobsleigh\ credit\ benefits\ worth\ \$950|bobsleigh\ credit\ benefit\ worth\ \$700|bobsleigh\ credit\ benefits\ worth\ \$700|bobsleigh\ credit\ benefit\ up\ to\ \$700|bobsleigh\ credit\ benefits\ up\ to\ \$700|bobsleigh\ credit\ benefit\ for\ sons|bobsleigh\ credit\ benefits\ for\ sons|bobsleigh\ credit\ benefit\ for\ daughters|bobsleigh\ credit\ benefits\ for\ daughters|bobsleigh\ credit\ benefit\ for\ siblings|bobsleigh\ credit\ benefits\ for\ siblings|bobsleigh\ credit\ benefit\ for\ brothers|bobsleigh\ credit\ benefits\ for\ brothers|bobsleigh\ credit\ benefit\ for\ sisters|bobsleigh\ credit\ benefits\ for\ sisters|bobsleigh\ credit\ benefit\ for\ husbands|bobsleigh\ credit\ benefits\ for\ husbands|bobsleigh\ credit\ benefit\ for\ wives|bobsleigh\ credit\ benefits\ for\ wives|bobsleigh\ credit\ benefit\ for\ grandchildren|bobsleigh\ credit\ benefits\ for\ grandchildren|bobsleigh\ credit\ benefit\ for\ nieces|bobsleigh\ credit\ benefits\ for\ nieces|bobsleigh\ credit\ benefit\ for\ nephews|bobsleigh\ credit\ benefits\ for\ nephews|bobsleigh\ credit\ benefit\ for\ uncles|bobsleigh\ credit\ benefits\ for\ uncles|bobsleigh\ credit\ benefit\ for\ aunts|bobsleigh\ credit\ benefits\ for\ aunts|bobsleigh\ credit\ benefit\ for\ cousins|bobsleigh\ credit\ benefits\ for\ cousins|bobsleigh\ credit\ benefit\ wallet|bobsleigh\ credit\ benefits\ wallet|bobsleigh\ credit\ benefit\ gift|bobsleigh\ credit\ benefits\ gift|bobsleigh\ credit\ benefit\ coupon|bobsleigh\ credit\ benefits\ coupon|bobsleigh\ credit\ benefit\ deal|bobsleigh\ credit\ benefits\ deal|bobsleigh\ credit\ benefit\ credit\ card|bobsleigh\ credit\ benefits\ credit\ card|bobsleigh\ credit\ benefit\ gift\ card|bobsleigh\ credit\ benefits\ gift\ card|bobsleigh\ credit\ benefit\ \$2000|bobsleigh\ credit\ benefits\ \$2000|bobsleigh\ credit\ benefit\ worth\ \$2000|bobsleigh\ credit\ benefits\ worth\ \$2000|bobsleigh\ credit\ benefit\ up\ to\ \$2000|bobsleigh\ credit\ benefits\ up\ to\ \$2000|bobsleigh\ credit\ benefit\ \$325|bobsleigh\ credit\ benefits\ \$325|bobsleigh\ credit\ benefit\ \$375|bobsleigh\ credit\ benefits\ \$375|bobsleigh\ credit\ benefit…|bobsleigh\ credit\ benefits…|bobsleigh\ credit\ benefit\ …|bobsleigh\ credit\ benefits\ …|bobsleigh\ credit\ benefit\-|bobsleigh\ credit\ benefits\-|bobsleigh\ credit\ benefit\ \-|bobsleigh\ credit\ benefits\ \-|bobsleigh\ credit\ benefit–|bobsleigh\ credit\ benefits–|bobsleigh\ credit\ benefit—|bobsleigh\ credit\ benefits—|bobsleigh\ credit\ benefit\ wallet\ for\ employees|bobsleigh\ credit\ benefits\ wallet\ for\ employees|bobsleigh\ credit\ benefit\ wallet\ for\ staff|bobsleigh\ credit\ benefits\ wallet\ for\ staff|bobsleigh\ credit\ benefit\ for\ in\-laws|bobsleigh\ credit\ benefits\ for\ in\-laws|bobsleigh\ credit\ benefit\ for\ stepchildren|bobsleigh\ credit\ benefits\ for\ stepchildren|bobsleigh\ credit\ benefit\ for\ stepkids|bobsleigh\ credit\ benefits\ for\ stepkids|bobsleigh\ credit\ benefit\ for\ foster\ children|bobsleigh\ credit\ benefits\ for\ foster\ children|bobsleigh\ credit\ benefit\ for\ adopted\ children|bobsleigh\ credit\ benefits\ for\ adopted\ children|bobsleigh\ credit\ benefit\ for\ godchildren|bobsleigh\ credit\ benefits\ for\ godchildren|bobsleigh\ credit\ benefit\ for\ grandsons|bobsleigh\ credit\ benefits\ for\ grandsons|bobsleigh\ credit\ benefit\ for\ granddaughters|bobsleigh\ credit\ benefits\ for\ granddaughters|bobsleigh\ credit\ benefit\ for\ great\-grandchildren|bobsleigh\ credit\ benefits\ for\ great\-grandchildren|bobsleigh\ credit\ benefit\ for\ parents\-in\-law|bobsleigh\ credit\ benefits\ for\ parents\-in\-law|bobsleigh\ credit\ benefit\ for\ mothers\-in\-law|bobsleigh\ credit\ benefits\ for\ mothers\-in\-law|bobsleigh\ credit\ benefit\ for\ fathers\-in\-law|bobsleigh\ credit\ benefits\ for\ fathers\-in\-law|bobsleigh\ credit\ benefit\ for\ sisters\-in\-law|bobsleigh\ credit\ benefits\ for\ sisters\-in\-law|bobsleigh\ credit\ benefit\ for\ brothers\-in\-law|bobsleigh\ credit\ benefits\ for\ brothers\-in\-law|bobsleigh\ credit\ benefit\ check|bobsleigh\ credit\ benefits\ check|bobsleigh\ credit\ benefit\ payout|bobsleigh\ credit\ benefits\ payout|bobsleigh\ credit\ benefit\ app|bobsleigh\ credit\ benefits\ app|bobsleigh\ credit\ benefit\ portal|bobsleigh\ credit\ benefits\ portal|bobsleigh\ credit\ benefit\ account|bobsleigh\ credit\ benefits\ account|bobsleigh\ credit\ benefit\ balance|bobsleigh\ credit\ benefits\ balance|bobsleigh\ credit\ benefit\ \$2500|bobsleigh\ credit\ benefits\ \$2500|bobsleigh\ credit\ benefit\ worth\ \$2500|bobsleigh\ credit\ benefits\ worth\ \$2500|bobsleigh\ credit\ benefit\ up\ to\ \$2500|bobsleigh\ credit\ benefits\ up\ to\ \$2500|bobsleigh\ credit\ benefit\ \$100|bobsleigh\ credit\ benefits\ \$100|bobsleigh\ credit\ benefit\ \$425|bobsleigh\ credit\ benefits\ \$425|bobsleigh\ credit\ benefit\ \$475|bobsleigh\ credit\ benefits\ \$475|bobsleigh\ credit\ benefit\ each\ month|bobsleigh\ credit\ benefits\ each\ month|bobsleigh\ credit\ benefit\ every\ month|bobsleigh\ credit\ benefits\ every\ month|bobsleigh\ credit\ benefit\ each\ year|bobsleigh\ credit\ benefits\ each\ year|bobsleigh\ credit\ benefit\ every\ year|bobsleigh\ credit\ benefits\ every\ year|bobsleigh\ credit\ benefit\ each\ week|bobsleigh\ credit\ benefits\ each\ week|bobsleigh\ credit\ benefit\ every\ week|bobsleigh\ credit\ benefits\ every\ week|bobsleigh\ credit\ benefit\ each\ day|bobsleigh\ credit\ benefits\ each\ day|bobsleigh\ credit\ benefit\ every\ day|bobsleigh\ credit\ benefits\ every\ day|bobsleigh\ credit\ benefit\ per\ week|bobsleigh\ credit\ benefits\ per\ week|bobsleigh\ credit\ benefit\ per\ day|bobsleigh\ credit\ benefits\ per\ day|bobsleigh\ credit\ benefit;|bobsleigh\ credit\ benefits;|bobsleigh\ credit\ benefit,|bobsleigh\ credit\ benefits,|bobsleigh\ credit\ benefit\ check\ for\ employees|bobsleigh\ credit\ benefits\ check\ for\ employees|bobsleigh\ credit\ benefit\ account\ for\ staff|bobsleigh\ credit\ benefits\ account\ for\ staff|free\ bobsleigh\ credit\ benefits\ for\ all\ staff|free\ bobsleigh\ credit\ benefit\ for\ all\ employees|free\ bobsleigh\ credit\ benefits\ for\ all\ employees|free\ bobsleigh\ credit\ benefits\ for\ team|free\ bobsleigh\ credit\ benefit\ for\ volunteers|free\ bobsleigh\ credit\ benefits\ for\ volunteers|free\ bobsleigh\ credit\ benefit\ for\ workers|free\ bobsleigh\ credit\ benefits\ for\ workers|free\ bobsleigh\ credit\ benefit\ for\ everyone|free\ bobsleigh\ credit\ benefits\ for\ everyone|free\ bobsleigh\ credit\ benefit\ for\ team\ members|free\ bobsleigh\ credit\ benefits\ for\ team\ members|free\ bobsleigh\ credit\ benefit\ for\ colleagues|free\ bobsleigh\ credit\ benefits\ for\ colleagues|includes\ bobsleigh\ credit\ benefit\ for\ staff|includes\ bobsleigh\ credit\ benefits\ for\ staff|includes\ bobsleigh\ credit\ benefit\ for\ employees|includes\ bobsleigh\ credit\ benefits\ for\ employees|includes\ bobsleigh\ credit\ benefit\ for\ all\ staff|includes\ bobsleigh\ credit\ benefits\ for\ all\ staff|includes\ bobsleigh\ credit\ benefit\ for\ all\ employees|includes\ bobsleigh\ credit\ benefits\ for\ all\ employees|includes\ bobsleigh\ credit\ benefit\ for\ team|includes\ bobsleigh\ credit\ benefits\ for\ team|includes\ bobsleigh\ credit\ benefit\ for\ volunteers|includes\ bobsleigh\ credit\ benefits\ for\ volunteers|includes\ bobsleigh\ credit\ benefit\ for\ workers|includes\ bobsleigh\ credit\ benefits\ for\ workers|includes\ bobsleigh\ credit\ benefit\ for\ everyone|includes\ bobsleigh\ credit\ benefits\ for\ everyone|includes\ bobsleigh\ credit\ benefit\ for\ team\ members|includes\ bobsleigh\ credit\ benefits\ for\ team\ members|includes\ bobsleigh\ credit\ benefit\ for\ colleagues|includes\ bobsleigh\ credit\ benefits\ for\ colleagues|with\ bobsleigh\ credit\ benefit\ for\ staff|with\ bobsleigh\ credit\ benefits\ for\ staff|with\ bobsleigh\ credit\ benefit\ for\ employees|with\ bobsleigh\ credit\ benefits\ for\ employees|with\ bobsleigh\ credit\ benefit\ for\ all\ staff|with\ bobsleigh\ credit\ benefits\ for\ all\ staff|with\ bobsleigh\ credit\ benefit\ for\ all\ employees|with\ bobsleigh\ credit\ benefits\ for\ all\ employees|with\ bobsleigh\ credit\ benefit\ for\ team|with\ bobsleigh\ credit\ benefits\ for\ team|with\ bobsleigh\ credit\ benefit\ for\ volunteers|with\ bobsleigh\ credit\ benefits\ for\ volunteers|with\ bobsleigh\ credit\ benefit\ for\ workers|with\ bobsleigh\ credit\ benefits\ for\ workers|with\ bobsleigh\ credit\ benefit\ for\ everyone|with\ bobsleigh\ credit\ benefits\ for\ everyone|with\ bobsleigh\ credit\ benefit\ for\ team\ members|with\ bobsleigh\ credit\ benefits\ for\ team\ members|with\ bobsleigh\ credit\ benefit\ for\ colleagues|with\ bobsleigh\ credit\ benefits\ for\ colleagues|our\ bobsleigh\ credit\ benefits\ for\ employees|our\ bobsleigh\ credit\ benefit\ for\ all\ staff|our\ bobsleigh\ credit\ benefits\ for\ all\ staff|our\ bobsleigh\ credit\ benefit\ for\ all\ employees|our\ bobsleigh\ credit\ benefits\ for\ all\ employees|our\ bobsleigh\ credit\ benefits\ for\ team|our\ bobsleigh\ credit\ benefit\ for\ volunteers|our\ bobsleigh\ credit\ benefits\ for\ volunteers|our\ bobsleigh\ credit\ benefit\ for\ workers|our\ bobsleigh\ credit\ benefits\ for\ workers|our\ bobsleigh\ credit\ benefit\ for\ everyone|our\ bobsleigh\ credit\ benefits\ for\ everyone|our\ bobsleigh\ credit\ benefit\ for\ team\ members|our\ bobsleigh\ credit\ benefits\ for\ team\ members|our\ bobsleigh\ credit\ benefit\ for\ colleagues|our\ bobsleigh\ credit\ benefits\ for\ colleagues|your\ bobsleigh\ credit\ benefits\ for\ staff|your\ bobsleigh\ credit\ benefit\ for\ employees|your\ bobsleigh\ credit\ benefits\ for\ employees|your\ bobsleigh\ credit\ benefit\ for\ all\ staff|your\ bobsleigh\ credit\ benefits\ for\ all\ staff|your\ bobsleigh\ credit\ benefit\ for\ all\ employees|your\ bobsleigh\ credit\ benefits\ for\ all\ employees|your\ bobsleigh\ credit\ benefit\ for\ team|your\ bobsleigh\ credit\ benefits\ for\ team|your\ bobsleigh\ credit\ benefit\ for\ volunteers|your\ bobsleigh\ credit\ benefits\ for\ volunteers|your\ bobsleigh\ credit\ benefit\ for\ workers|your\ bobsleigh\ credit\ benefits\ for\ workers|your\ bobsleigh\ credit\ benefit\ for\ everyone|your\ bobsleigh\ credit\ benefits\ for\ everyone|your\ bobsleigh\ credit\ benefit\ for\ team\ members|your\ bobsleigh\ credit\ benefits\ for\ team\ members|your\ bobsleigh\ credit\ benefit\ for\ colleagues|your\ bobsleigh\ credit\ benefits\ for\ colleagues|bobsleigh\ credit\ benefit\ for\ widows|bobsleigh\ credit\ benefits\ for\ widows|bobsleigh\ credit\ benefit\ for\ widowers|bobsleigh\ credit\ benefits\ for\ widowers|bobsleigh\ credit\ benefit\ for\ orphans|bobsleigh\ credit\ benefits\ for\ orphans|bobsleigh\ credit\ benefit\ for\ foster\ parents|bobsleigh\ credit\ benefits\ for\ foster\ parents|bobsleigh\ credit\ benefit\ for\ single\ parents|bobsleigh\ credit\ benefits\ for\ single\ parents|bobsleigh\ credit\ benefit\ for\ new\ parents|bobsleigh\ credit\ benefits\ for\ new\ parents|bobsleigh\ credit\ benefit\ for\ expecting\ mothers|bobsleigh\ credit\ benefits\ for\ expecting\ mothers|bobsleigh\ credit\ benefit\ for\ pregnant\ women|bobsleigh\ credit\ benefits\ for\ pregnant\ women|bobsleigh\ credit\ benefit\ helpline|bobsleigh\ credit\ benefits\ helpline|bobsleigh\ credit\ benefit\ hotline|bobsleigh\ credit\ benefits\ hotline|bobsleigh\ credit\ benefit\ center|bobsleigh\ credit\ benefits\ center|bobsleigh\ credit\ benefit\ centre|bobsleigh\ credit\ benefits\ centre|bobsleigh\ credit\ benefit\ office|bobsleigh\ credit\ benefits\ office|bobsleigh\ credit\ benefit\ desk|bobsleigh\ credit\ benefits\ desk|bobsleigh\ credit\ benefit\ line|bobsleigh\ credit\ benefits\ line|bobsleigh\ credit\ benefit\ \$3000|bobsleigh\ credit\ benefits\ \$3000|bobsleigh\ credit\ benefit\ worth\ \$3000|bobsleigh\ credit\ benefits\ worth\ \$3000|bobsleigh\ credit\ benefit\ up\ to\ \$3000|bobsleigh\ credit\ benefits\ up\ to\ \$3000|bobsleigh\ credit\ benefit\ \$525|bobsleigh\ credit\ benefits\ \$525|bobsleigh\ credit\ benefit\ \$575|bobsleigh\ credit\ benefits\ \$575|bobsleigh\ credit\ benefit\ twice\ a\ month|bobsleigh\ credit\ benefits\ twice\ a\ month|bobsleigh\ credit\ benefit\ twice\ a\ year|bobsleigh\ credit\ benefits\ twice\ a\ year|bobsleigh\ credit\ benefit\ once\ a\ month|bobsleigh\ credit\ benefits\ once\ a\ month|bobsleigh\ credit\ benefit\ once\ a\ year|bobsleigh\ credit\ benefits\ once\ a\ year|bobsleigh\ credit\ benefit\.\.|bobsleigh\ credit\ benefits\.\.|free\ bobsleigh\-credit\ benefit|free\ bobsleigh\-credit\ benefits|includes\ bobsleigh\-credit\ benefit|includes\ bobsleigh\-credit\ benefits|with\ bobsleigh\-credit\ benefit|with\ bobsleigh\-credit\ benefits|our\ bobsleigh\-credit\ benefit|our\ bobsleigh\-credit\ benefits|your\ bobsleigh\-credit\ benefit|your\ bobsleigh\-credit\ benefits|a\ bobsleigh\-credit\ benefits|the\ bobsleigh\-credit\ benefit|monthly\ bobsleigh\-credit\ benefit|monthly\ bobsleigh\-credit\ benefits|annual\ bobsleigh\-credit\ benefit|annual\ bobsleigh\-credit\ benefits|generous\ bobsleigh\-credit\ benefit|generous\ bobsleigh\-credit\ benefits|paid\ bobsleigh\-credit\ benefit|paid\ bobsleigh\-credit\ benefits|bobsleigh\-credit\ benefits\ for\ employees|bobsleigh\-credit\ benefits\ for\ all\ staff|bobsleigh\-credit\ benefits\ for\ all\ employees|bobsleigh\-credit\ benefits\ for\ team|bobsleigh\-credit\ benefit\ for\ volunteers|bobsleigh\-credit\ benefits\ for\ volunteers|bobsleigh\-credit\ benefit\ for\ workers|bobsleigh\-credit\ benefits\ for\ workers|bobsleigh\-credit\ benefit\ for\ everyone|bobsleigh\-credit\ benefits\ for\ everyone|bobsleigh\-credit\ benefit\ for\ team\ members|bobsleigh\-credit\ benefits\ for\ team\ members|bobsleigh\-credit\ benefit\ for\ colleagues|bobsleigh\-credit\ benefits\ for\ colleagues|bobsleigh\-credit\ benefit\ for\ contractors|bobsleigh\-credit\ benefits\ for\ contractors|bobsleigh\-credit\ benefit\ for\ interns|bobsleigh\-credit\ benefits\ for\ interns|bobsleigh\-credit\ benefit\ package|bobsleigh\-credit\ benefits\ package|bobsleigh\-credit\ benefit\ scheme|bobsleigh\-credit\ benefits\ scheme|bobsleigh\-credit\ benefit\ policy|bobsleigh\-credit\ benefits\ policy|bobsleigh\-credit\ benefit\ perk|bobsleigh\-credit\ benefits\ perk|bobsleigh\-credit\ benefit\ options|bobsleigh\-credit\ benefits\ options|bobsleigh\ credit\ benefit\ \$3500|bobsleigh\ credit\ benefits\ \$3500|bobsleigh\ credit\ benefit\ worth\ \$3500|bobsleigh\ credit\ benefits\ worth\ \$3500|bobsleigh\ credit\ benefit\ up\ to\ \$3500|bobsleigh\ credit\ benefits\ up\ to\ \$3500|bobsleigh\ credit\ benefit\ \$625|bobsleigh\ credit\ benefits\ \$625|bobsleigh\ credit\ benefit\ \$675|bobsleigh\ credit\ benefits\ \$675|bobsleigh\ credit\ benefit\ for\ stepparents|bobsleigh\ credit\ benefits\ for\ stepparents|bobsleigh\ credit\ benefit\ for\ stepmothers|bobsleigh\ credit\ benefits\ for\ stepmothers|bobsleigh\ credit\ benefit\ for\ stepfathers|bobsleigh\ credit\ benefits\ for\ stepfathers|bobsleigh\ credit\ benefit\ for\ godparents|bobsleigh\ credit\ benefits\ for\ godparents|bobsleigh\ credit\ benefit\ for\ godmothers|bobsleigh\ credit\ benefits\ for\ godmothers|bobsleigh\ credit\ benefit\ for\ godfathers|bobsleigh\ credit\ benefits\ for\ godfathers|bobsleigh\ credit\ benefit\ for\ boyfriends|bobsleigh\ credit\ benefits\ for\ boyfriends|bobsleigh\ credit\ benefit\ for\ girlfriends|bobsleigh\ credit\ benefits\ for\ girlfriends|bobsleigh\ credit\ benefit\ marketplace|bobsleigh\ credit\ benefits\ marketplace|bobsleigh\ credit\ benefit\ store|bobsleigh\ credit\ benefits\ store|bobsleigh\ credit\ benefit\ shop|bobsleigh\ credit\ benefits\ shop|bobsleigh\ credit\ benefit\ catalog|bobsleigh\ credit\ benefits\ catalog|bobsleigh\ credit\ benefit\ catalogue|bobsleigh\ credit\ benefits\ catalogue|bobsleigh\ credit\ benefit\ directory|bobsleigh\ credit\ benefits\ directory|bobsleigh\ credit\ benefit\ guide|bobsleigh\ credit\ benefits\ guide|bobsleigh\ credit\ benefit\ handbook|bobsleigh\ credit\ benefits\ handbook|bobsleigh\ credit\ benefit\ every\ other\ month|bobsleigh\ credit\ benefits\ every\ other\ month|bobsleigh\ credit\ benefit\ every\ other\ year|bobsleigh\ credit\ benefits\ every\ other\ year|bobsleigh\ credit\ benefit\ every\ other\ week|bobsleigh\ credit\ benefits\ every\ other\ week|bobsleigh\ credit\ benefit\ twice\ weekly|bobsleigh\ credit\ benefits\ twice\ weekly|bobsleigh\ credit\ benefit\ twice\ monthly|bobsleigh\ credit\ benefits\ twice\ monthly|bobsleigh\ credit\ benefit\ twice\ yearly|bobsleigh\ credit\ benefits\ twice\ yearly|bobsleigh\ credit\ benefit\ once\ weekly|bobsleigh\ credit\ benefits\ once\ weekly|bobsleigh\ credit\ benefits\.\.\.|"bobsleigh\ credit\ benefit"|"bobsleigh\ credit\ benefits"|'bobsleigh\ credit\ benefit'|'bobsleigh\ credit\ benefits'|“bobsleigh\ credit\ benefit”|“bobsleigh\ credit\ benefits”|‘bobsleigh\ credit\ benefit’|‘bobsleigh\ credit\ benefits’|\[bobsleigh\ credit\ benefit\]|\[bobsleigh\ credit\ benefits\]|\{bobsleigh\ credit\ benefit\}|\{bobsleigh\ credit\ benefits\}|«bobsleigh\ credit\ benefit»|«bobsleigh\ credit\ benefits»|\(bobsleigh\ credit\ benefit|\(bobsleigh\ credit\ benefits|\[bobsleigh\ credit\ benefit|\[bobsleigh\ credit\ benefits|bobsleigh​\ credit\ benefit|bobsleigh​\ credit\ benefits|bobsleigh\ credit\ bene​fit|bobsleigh\ credit\ bene​fits|bobsleigh‌\ credit\ benefit|bobsleigh‌\ credit\ benefits|bobsleigh\ credit\ bene‌fit|bobsleigh\ credit\ bene‌fits|bobsleigh‍\ credit\ benefit|bobsleigh‍\ credit\ benefits|bobsleigh\ credit\ bene‍fit|bobsleigh\ credit\ bene‍fits|bobsleigh­\ credit\ benefit|bobsleigh­\ credit\ benefits|bobsleigh\ credit\ bene­fit|bobsleigh\ credit\ bene­fits|bobsleigh⁠\ credit\ benefit|bobsleigh⁠\ credit\ benefits|bobsleigh\ credit\ bene⁠fit|bobsleigh\ credit\ bene⁠fits|bobsleigh﻿\ credit\ benefit|bobsleigh﻿\ credit\ benefits|bobsleigh\ credit\ bene﻿fit|bobsleigh\ credit\ bene﻿fits|bobsleigh\ credit\ benefit\ \&\ perks|bobsleigh\ credit\ benefits\ \&\ perks|bobsleigh\ credit\ benefit\ \+\ perks|bobsleigh\ credit\ benefits\ \+\ perks|bobsleigh\ credit\ benefit\ \&\ benefits|bobsleigh\ credit\ benefits\ \&\ benefits|bobsleigh\ credit\ benefit\ \+\ benefits|bobsleigh\ credit\ benefits\ \+\ benefits|bobsleigh\ credit\ benefit\ \&\ extras|bobsleigh\ credit\ benefits\ \&\ extras|bobsleigh\ credit\ benefit\ \+\ extras|bobsleigh\ credit\ benefits\ \+\ extras|plus\ bobsleigh\ credit\ benefit|plus\ bobsleigh\ credit\ benefits|plus\ bobsleigh\ credit\ benefit\ program|plus\ bobsleigh\ credit\ benefits\ program|also\ bobsleigh\ credit\ benefit|also\ bobsleigh\ credit\ benefits|also\ bobsleigh\ credit\ benefit\ program|also\ bobsleigh\ credit\ benefits\ program|our\ bobsleigh\ credit\ benefit\ scheme|our\ bobsleigh\ credit\ benefits\ scheme|our\ bobsleigh\ credit\ benefit\ perk|our\ bobsleigh\ credit\ benefits\ perk|your\ bobsleigh\ credit\ benefits\ program|your\ bobsleigh\ credit\ benefits\ plan|your\ bobsleigh\ credit\ benefit\ package|your\ bobsleigh\ credit\ benefits\ package|your\ bobsleigh\ credit\ benefit\ scheme|your\ bobsleigh\ credit\ benefits\ scheme|your\ bobsleigh\ credit\ benefit\ perk|your\ bobsleigh\ credit\ benefits\ perk|the\ bobsleigh\ credit\ benefits\ program|the\ bobsleigh\ credit\ benefits\ scheme|the\ bobsleigh\ credit\ benefits\ perk|a\ bobsleigh\ credit\ benefits\ scheme|a\ bobsleigh\ credit\ benefits\ perk|free\ bobsleigh\ credit\ benefit\ package|free\ bobsleigh\ credit\ benefits\ package|free\ bobsleigh\ credit\ benefit\ scheme|free\ bobsleigh\ credit\ benefits\ scheme|free\ bobsleigh\ credit\ benefit\ perk|free\ bobsleigh\ credit\ benefits\ perk|staff\ bobsleigh\ credit\ benefits\ program|staff\ bobsleigh\ credit\ benefit\ plan|staff\ bobsleigh\ credit\ benefits\ plan|staff\ bobsleigh\ credit\ benefit\ package|staff\ bobsleigh\ credit\ benefits\ package|staff\ bobsleigh\ credit\ benefit\ scheme|staff\ bobsleigh\ credit\ benefits\ scheme|staff\ bobsleigh\ credit\ benefit\ perk|staff\ bobsleigh\ credit\ benefits\ perk|employee\ bobsleigh\ credit\ benefits\ plan|employee\ bobsleigh\ credit\ benefit\ package|employee\ bobsleigh\ credit\ benefits\ package|employee\ bobsleigh\ credit\ benefit\ scheme|employee\ bobsleigh\ credit\ benefits\ scheme|employee\ bobsleigh\ credit\ benefit\ perk|employee\ bobsleigh\ credit\ benefits\ perk|monthly\ bobsleigh\ credit\ benefit\ scheme|monthly\ bobsleigh\ credit\ benefits\ scheme|monthly\ bobsleigh\ credit\ benefit\ perk|monthly\ bobsleigh\ credit\ benefits\ perk|annual\ bobsleigh\ credit\ benefits\ program|annual\ bobsleigh\ credit\ benefits\ plan|annual\ bobsleigh\ credit\ benefits\ package|annual\ bobsleigh\ credit\ benefit\ scheme|annual\ bobsleigh\ credit\ benefits\ scheme|annual\ bobsleigh\ credit\ benefit\ perk|annual\ bobsleigh\ credit\ benefits\ perk|generous\ bobsleigh\ credit\ benefits\ plan|generous\ bobsleigh\ credit\ benefits\ package|generous\ bobsleigh\ credit\ benefit\ scheme|generous\ bobsleigh\ credit\ benefits\ scheme|generous\ bobsleigh\ credit\ benefit\ perk|generous\ bobsleigh\ credit\ benefits\ perk|paid\ bobsleigh\ credit\ benefit\ program|paid\ bobsleigh\ credit\ benefits\ program|paid\ bobsleigh\ credit\ benefit\ plan|paid\ bobsleigh\ credit\ benefits\ plan|paid\ bobsleigh\ credit\ benefit\ package|paid\ bobsleigh\ credit\ benefits\ package|paid\ bobsleigh\ credit\ benefit\ scheme|paid\ bobsleigh\ credit\ benefits\ scheme|paid\ bobsleigh\ credit\ benefit\ perk|paid\ bobsleigh\ credit\ benefits\ perk|includes\ bobsleigh\ credit\ benefit\ program|includes\ bobsleigh\ credit\ benefits\ program|includes\ bobsleigh\ credit\ benefit\ plan|includes\ bobsleigh\ credit\ benefits\ plan|includes\ bobsleigh\ credit\ benefit\ package|includes\ bobsleigh\ credit\ benefits\ package|includes\ bobsleigh\ credit\ benefit\ scheme|includes\ bobsleigh\ credit\ benefits\ scheme|includes\ bobsleigh\ credit\ benefit\ perk|includes\ bobsleigh\ credit\ benefits\ perk|with\ bobsleigh\ credit\ benefit\ program|with\ bobsleigh\ credit\ benefits\ program|with\ bobsleigh\ credit\ benefit\ plan|with\ bobsleigh\ credit\ benefits\ plan|with\ bobsleigh\ credit\ benefit\ package|with\ bobsleigh\ credit\ benefits\ package|with\ bobsleigh\ credit\ benefit\ scheme|with\ bobsleigh\ credit\ benefits\ scheme|with\ bobsleigh\ credit\ benefit\ perk|with\ bobsleigh\ credit\ benefits\ perk|bobsleigh\ credit\ benefit\ for\ fiances|bobsleigh\ credit\ benefits\ for\ fiances|bobsleigh\ credit\ benefit\ for\ fiancees|bobsleigh\ credit\ benefits\ for\ fiancees|bobsleigh\ credit\ benefit\ for\ roommates|bobsleigh\ credit\ benefits\ for\ roommates|bobsleigh\ credit\ benefit\ for\ housemates|bobsleigh\ credit\ benefits\ for\ housemates|bobsleigh\ credit\ benefit\ for\ neighbors|bobsleigh\ credit\ benefits\ for\ neighbors|bobsleigh\ credit\ benefit\ for\ neighbours|bobsleigh\ credit\ benefits\ for\ neighbours|bobsleigh\ credit\ benefit\ for\ guests|bobsleigh\ credit\ benefits\ for\ guests|bobsleigh\ credit\ benefit\ for\ visitors|bobsleigh\ credit\ benefits\ for\ visitors|bobsleigh\ credit\ benefit\ lounge|bobsleigh\ credit\ benefits\ lounge|bobsleigh\ credit\ benefit\ room|bobsleigh\ credit\ benefits\ room|bobsleigh\ credit\ benefit\ space|bobsleigh\ credit\ benefits\ space|bobsleigh\ credit\ benefit\ area|bobsleigh\ credit\ benefits\ area|bobsleigh\ credit\ benefit\ zone|bobsleigh\ credit\ benefits\ zone|bobsleigh\ credit\ benefit\ corner|bobsleigh\ credit\ benefits\ corner|bobsleigh\ credit\ benefit\ hub|bobsleigh\ credit\ benefits\ hub|bobsleigh\ credit\ benefit\ club|bobsleigh\ credit\ benefits\ club|bobsleigh\ credit\ benefit\ \$4000|bobsleigh\ credit\ benefits\ \$4000|bobsleigh\ credit\ benefit\ worth\ \$4000|bobsleigh\ credit\ benefits\ worth\ \$4000|bobsleigh\ credit\ benefit\ up\ to\ \$4000|bobsleigh\ credit\ benefits\ up\ to\ \$4000|bobsleigh\ credit\ benefit\ \$725|bobsleigh\ credit\ benefits\ \$725|bobsleigh\ credit\ benefit\ \$775|bobsleigh\ credit\ benefits\ \$775|bobsleigh\ credit\ benefit\ every\ fortnight|bobsleigh\ credit\ benefits\ every\ fortnight|bobsleigh\ credit\ benefit\ fortnightly|bobsleigh\ credit\ benefits\ fortnightly|bobsleigh\ credit\ benefit\ biweekly|bobsleigh\ credit\ benefits\ biweekly|bobsleigh\ credit\ benefit\ every\ two\ weeks|bobsleigh\ credit\ benefits\ every\ two\ weeks|bobsleigh\ credit\ benefit\ every\ two\ months|bobsleigh\ credit\ benefits\ every\ two\ months|bobsleigh\ credit\ benefit\~|bobsleigh\ credit\ benefits\~|bobsleigh\ credit\ benefit\*|bobsleigh\ credit\ benefits\*|bobsleigh\ credit\ benefit\ for\ landlords|bobsleigh\ credit\ benefits\ for\ landlords|bobsleigh\ credit\ benefit\ for\ landladies|bobsleigh\ credit\ benefits\ for\ landladies|bobsleigh\ credit\ benefit\ for\ tenants|bobsleigh\ credit\ benefits\ for\ tenants|bobsleigh\ credit\ benefit\ for\ renters|bobsleigh\ credit\ benefits\ for\ renters|bobsleigh\ credit\ benefit\ for\ homeowners|bobsleigh\ credit\ benefits\ for\ homeowners|bobsleigh\ credit\ benefit\ for\ residents|bobsleigh\ credit\ benefits\ for\ residents|bobsleigh\ credit\ benefit\ for\ occupants|bobsleigh\ credit\ benefits\ for\ occupants|bobsleigh\ credit\ benefit\ for\ dwellers|bobsleigh\ credit\ benefits\ for\ dwellers|bobsleigh\ credit\ benefit\ for\ lodgers|bobsleigh\ credit\ benefits\ for\ lodgers|bobsleigh\ credit\ benefit\ for\ boarders|bobsleigh\ credit\ benefits\ for\ boarders|bobsleigh\ credit\ benefit\ arena|bobsleigh\ credit\ benefits\ arena|bobsleigh\ credit\ benefit\ stadium|bobsleigh\ credit\ benefits\ stadium|bobsleigh\ credit\ benefit\ venue|bobsleigh\ credit\ benefits\ venue|bobsleigh\ credit\ benefit\ campus|bobsleigh\ credit\ benefits\ campus|bobsleigh\ credit\ benefit\ facility|bobsleigh\ credit\ benefits\ facility|bobsleigh\ credit\ benefit\ complex|bobsleigh\ credit\ benefits\ complex|bobsleigh\ credit\ benefit\ pavilion|bobsleigh\ credit\ benefits\ pavilion|bobsleigh\ credit\ benefit\ terrace|bobsleigh\ credit\ benefits\ terrace|bobsleigh\ credit\ benefit\ balcony|bobsleigh\ credit\ benefits\ balcony|bobsleigh\ credit\ benefit\ deck|bobsleigh\ credit\ benefits\ deck|bobsleigh\ credit\ benefit\ patio|bobsleigh\ credit\ benefits\ patio|bobsleigh\ credit\ benefit\ \$4500|bobsleigh\ credit\ benefits\ \$4500|bobsleigh\ credit\ benefit\ worth\ \$4500|bobsleigh\ credit\ benefits\ worth\ \$4500|bobsleigh\ credit\ benefit\ up\ to\ \$4500|bobsleigh\ credit\ benefits\ up\ to\ \$4500|bobsleigh\ credit\ benefit\ \$825|bobsleigh\ credit\ benefits\ \$825|bobsleigh\ credit\ benefit\ \$875|bobsleigh\ credit\ benefits\ \$875|bobsleigh\ credit\ benefit\ each\ quarter|bobsleigh\ credit\ benefits\ each\ quarter|bobsleigh\ credit\ benefit\ per\ quarter|bobsleigh\ credit\ benefits\ per\ quarter|bobsleigh\ credit\ benefit\ every\ semester|bobsleigh\ credit\ benefits\ every\ semester|bobsleigh\ credit\ benefit\ each\ semester|bobsleigh\ credit\ benefits\ each\ semester|bobsleigh\ credit\ benefit\ per\ semester|bobsleigh\ credit\ benefits\ per\ semester|bobsleigh\ credit\ benefit\ every\ trimester|bobsleigh\ credit\ benefits\ every\ trimester|bobsleigh\ credit\ benefit\^|bobsleigh\ credit\ benefits\^|bobsleigh\ credit\ benefit\#|bobsleigh\ credit\ benefits\#|bobsleigh\ credit\ benefit@|bobsleigh\ credit\ benefits@|•bobsleigh\ credit\ benefit|•bobsleigh\ credit\ benefits|\*\ bobsleigh\ credit\ benefit|\*\ bobsleigh\ credit\ benefits|>\ bobsleigh\ credit\ benefit|>\ bobsleigh\ credit\ benefits|—\ bobsleigh\ credit\ benefit|—\ bobsleigh\ credit\ benefits|–\ bobsleigh\ credit\ benefit|–\ bobsleigh\ credit\ benefits|enjoy\ bobsleigh\ credit\ benefit|enjoy\ bobsleigh\ credit\ benefits|enjoy\ bobsleigh\ credit\ benefit\ program|enjoy\ bobsleigh\ credit\ benefits\ program|get\ bobsleigh\ credit\ benefit|get\ bobsleigh\ credit\ benefits|get\ bobsleigh\ credit\ benefit\ program|get\ bobsleigh\ credit\ benefits\ program|receive\ bobsleigh\ credit\ benefit|receive\ bobsleigh\ credit\ benefits|receive\ bobsleigh\ credit\ benefit\ program|receive\ bobsleigh\ credit\ benefits\ program|offering\ bobsleigh\ credit\ benefit|offering\ bobsleigh\ credit\ benefits|offering\ bobsleigh\ credit\ benefit\ program|offering\ bobsleigh\ credit\ benefits\ program|providing\ bobsleigh\ credit\ benefit|providing\ bobsleigh\ credit\ benefits|providing\ bobsleigh\ credit\ benefit\ program|providing\ bobsleigh\ credit\ benefits\ program|featuring\ bobsleigh\ credit\ benefit|featuring\ bobsleigh\ credit\ benefits|featuring\ bobsleigh\ credit\ benefit\ program|featuring\ bobsleigh\ credit\ benefits\ program|bobsleigh\ credit\ benefit\ \&\ rewards|bobsleigh\ credit\ benefits\ \&\ rewards|bobsleigh\ credit\ benefit\ \+\ rewards|bobsleigh\ credit\ benefits\ \+\ rewards|bobsleigh\ credit\ benefit\ \&\ savings|bobsleigh\ credit\ benefits\ \&\ savings|bobsleigh\ credit\ benefit\ \+\ savings|bobsleigh\ credit\ benefits\ \+\ savings|bobsleigh\ credit\ benefit\ \&\ discounts|bobsleigh\ credit\ benefits\ \&\ discounts|bobsleigh\ credit\ benefit\ \+\ discounts|bobsleigh\ credit\ benefits\ \+\ discounts|‹bobsleigh\ credit\ benefit›|‹bobsleigh\ credit\ benefits›|„bobsleigh\ credit\ benefit“|„bobsleigh\ credit\ benefits“|〈bobsleigh\ credit\ benefit〉|〈bobsleigh\ credit\ benefits〉|​bobsleigh\ credit\ benefit|​bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit​|bobsleigh\ credit\ benefits​|⁠bobsleigh\ credit\ benefit|⁠bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit⁠|bobsleigh\ credit\ benefits⁠|﻿bobsleigh\ credit\ benefit|﻿bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit﻿|bobsleigh\ credit\ benefits﻿|great\ bobsleigh\ credit\ benefit|great\ bobsleigh\ credit\ benefits|great\ bobsleigh\ credit\ benefit\ program|discounted\ bobsleigh\ credit\ benefit|discounted\ bobsleigh\ credit\ benefits|discounted\ bobsleigh\ credit\ benefit\ program|employer\-paid\ bobsleigh\ credit\ benefit|employer\-paid\ bobsleigh\ credit\ benefits|employer\-paid\ bobsleigh\ credit\ benefit\ program|company\-paid\ bobsleigh\ credit\ benefit|company\-paid\ bobsleigh\ credit\ benefits|company\-paid\ bobsleigh\ credit\ benefit\ program|exclusive\ bobsleigh\ credit\ benefit|exclusive\ bobsleigh\ credit\ benefits|exclusive\ bobsleigh\ credit\ benefit\ program|premium\ bobsleigh\ credit\ benefit|premium\ bobsleigh\ credit\ benefits|premium\ bobsleigh\ credit\ benefit\ program|bobsleigh\ credit\ benefit\ after\ probation|bobsleigh\ credit\ benefits\ after\ probation|bobsleigh\ credit\ benefit\ for\ part\-time\ employees|bobsleigh\ credit\ benefits\ for\ part\-time\ employees|bobsleigh\ credit\ benefit\ for\ full\-time\ employees|bobsleigh\ credit\ benefits\ for\ full\-time\ employees|bobsleigh\ credit\ benefit\?\?|bobsleigh\ credit\ benefits\?\?|bobsleigh\ credit\ benefits!\?|bobsleigh\ credit\ benefit\ for\ customers|bobsleigh\ credit\ benefits\ for\ customers|bobsleigh\ credit\ benefit\ for\ clients|bobsleigh\ credit\ benefits\ for\ clients|bobsleigh\ credit\ benefits\ for\ members|bobsleigh\ credit\ benefit\ for\ subscribers|bobsleigh\ credit\ benefits\ for\ subscribers|bobsleigh\ credit\ benefit\ for\ patrons|bobsleigh\ credit\ benefits\ for\ patrons|bobsleigh\ credit\ benefit\ for\ shoppers|bobsleigh\ credit\ benefits\ for\ shoppers|bobsleigh\ credit\ benefit\ for\ buyers|bobsleigh\ credit\ benefits\ for\ buyers|bobsleigh\ credit\ benefit\ for\ users|bobsleigh\ credit\ benefits\ for\ users|bobsleigh\ credit\ benefit\ studio|bobsleigh\ credit\ benefits\ studio|bobsleigh\ credit\ benefit\ gymnasium|bobsleigh\ credit\ benefits\ gymnasium|bobsleigh\ credit\ benefit\ courtyard|bobsleigh\ credit\ benefits\ courtyard|bobsleigh\ credit\ benefit\ garden|bobsleigh\ credit\ benefits\ garden|bobsleigh\ credit\ benefit\ rooftop|bobsleigh\ credit\ benefits\ rooftop|bobsleigh\ credit\ benefit\ clubhouse|bobsleigh\ credit\ benefits\ clubhouse|bobsleigh\ credit\ benefit\ lodge|bobsleigh\ credit\ benefits\ lodge|bobsleigh\ credit\ benefit\ resort|bobsleigh\ credit\ benefits\ resort|bobsleigh\ credit\ benefit\ \$5000|bobsleigh\ credit\ benefits\ \$5000|bobsleigh\ credit\ benefit\ worth\ \$5000|bobsleigh\ credit\ benefits\ worth\ \$5000|bobsleigh\ credit\ benefit\ up\ to\ \$5000|bobsleigh\ credit\ benefits\ up\ to\ \$5000|bobsleigh\ credit\ benefit\ \$925|bobsleigh\ credit\ benefits\ \$925|bobsleigh\ credit\ benefit\ \$975|bobsleigh\ credit\ benefits\ \$975|bobsleigh\ credit\ benefit\ per\ annum|bobsleigh\ credit\ benefits\ per\ annum|bobsleigh\ credit\ benefit\ each\ trimester|bobsleigh\ credit\ benefits\ each\ trimester|bobsleigh\ credit\ benefit\ per\ trimester|bobsleigh\ credit\ benefits\ per\ trimester|bobsleigh\ credit\ benefit\ every\ academic\ year|bobsleigh\ credit\ benefits\ every\ academic\ year|bobsleigh\ credit\ benefit\ each\ academic\ year|bobsleigh\ credit\ benefits\ each\ academic\ year|claim\ bobsleigh\ credit\ benefit|claim\ bobsleigh\ credit\ benefits|redeem\ bobsleigh\ credit\ benefit|redeem\ bobsleigh\ credit\ benefits|unlock\ bobsleigh\ credit\ benefit|unlock\ bobsleigh\ credit\ benefits|access\ bobsleigh\ credit\ benefit|access\ bobsleigh\ credit\ benefits|explore\ bobsleigh\ credit\ benefit|explore\ bobsleigh\ credit\ benefits|discover\ bobsleigh\ credit\ benefit|discover\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ \&\ bonuses|bobsleigh\ credit\ benefits\ \&\ bonuses|bobsleigh\ credit\ benefit\ \+\ bonuses|bobsleigh\ credit\ benefits\ \+\ bonuses|bobsleigh\ credit\ benefit\ \&\ offers|bobsleigh\ credit\ benefits\ \&\ offers|bobsleigh\ credit\ benefit\ \+\ offers|bobsleigh\ credit\ benefits\ \+\ offers|bobsleigh\ credit\ benefit\ \&\ deals|bobsleigh\ credit\ benefits\ \&\ deals|bobsleigh\ credit\ benefit\ \+\ deals|bobsleigh\ credit\ benefits\ \+\ deals|《bobsleigh\ credit\ benefit》|《bobsleigh\ credit\ benefits》|「bobsleigh\ credit\ benefit」|「bobsleigh\ credit\ benefits」|【bobsleigh\ credit\ benefit】|【bobsleigh\ credit\ benefits】|bobsleigh\ credit\ benefit%|bobsleigh\ credit\ benefits%|amazing\ bobsleigh\ credit\ benefit|amazing\ bobsleigh\ credit\ benefits|amazing\ bobsleigh\ credit\ benefit\ program|wonderful\ bobsleigh\ credit\ benefit|wonderful\ bobsleigh\ credit\ benefits|wonderful\ bobsleigh\ credit\ benefit\ program|outstanding\ bobsleigh\ credit\ benefit|outstanding\ bobsleigh\ credit\ benefits|outstanding\ bobsleigh\ credit\ benefit\ program|exceptional\ bobsleigh\ credit\ benefit|exceptional\ bobsleigh\ credit\ benefits|exceptional\ bobsleigh\ credit\ benefit\ program|special\ bobsleigh\ credit\ benefit|special\ bobsleigh\ credit\ benefits|special\ bobsleigh\ credit\ benefit\ program|unique\ bobsleigh\ credit\ benefit|unique\ bobsleigh\ credit\ benefits|unique\ bobsleigh\ credit\ benefit\ program|\$200\ bobsleigh\ credit\ benefit|\$200\ bobsleigh\ credit\ benefits|\$500\ bobsleigh\ credit\ benefit|\$500\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ up\ to\ \$500|bobsleigh\ credit\ benefits\ up\ to\ \$500|bobsleigh\ credit\ benefit\ on\ fridays|bobsleigh\ credit\ benefits\ on\ fridays|bobsleigh\ credit\ benefit\ on\ weekends|bobsleigh\ credit\ benefits\ on\ weekends|bobsleigh\ credit\ benefit\ every\ friday|bobsleigh\ credit\ benefit\ each\ friday|bobsleigh\ credit\ benefit\ for\ athletes|bobsleigh\ credit\ benefits\ for\ athletes|bobsleigh\ credit\ benefit\ for\ players|bobsleigh\ credit\ benefits\ for\ players|bobsleigh\ credit\ benefit\ for\ coaches|bobsleigh\ credit\ benefits\ for\ coaches|bobsleigh\ credit\ benefit\ for\ referees|bobsleigh\ credit\ benefits\ for\ referees|bobsleigh\ credit\ benefit\ for\ spectators|bobsleigh\ credit\ benefits\ for\ spectators|bobsleigh\ credit\ benefit\ for\ fans|bobsleigh\ credit\ benefits\ for\ fans|bobsleigh\ credit\ benefit\ for\ supporters|bobsleigh\ credit\ benefits\ for\ supporters|bobsleigh\ credit\ benefit\ field|bobsleigh\ credit\ benefits\ field|bobsleigh\ credit\ benefit\ court|bobsleigh\ credit\ benefits\ court|bobsleigh\ credit\ benefit\ pitch|bobsleigh\ credit\ benefits\ pitch|bobsleigh\ credit\ benefit\ rink|bobsleigh\ credit\ benefits\ rink|bobsleigh\ credit\ benefit\ pool|bobsleigh\ credit\ benefits\ pool|bobsleigh\ credit\ benefit\ track|bobsleigh\ credit\ benefits\ track|bobsleigh\ credit\ benefit\ trail|bobsleigh\ credit\ benefits\ trail|bobsleigh\ credit\ benefit\ beach|bobsleigh\ credit\ benefits\ beach|bobsleigh\ credit\ benefit\ \$5500|bobsleigh\ credit\ benefits\ \$5500|bobsleigh\ credit\ benefit\ worth\ \$5500|bobsleigh\ credit\ benefits\ worth\ \$5500|bobsleigh\ credit\ benefit\ up\ to\ \$5500|bobsleigh\ credit\ benefits\ up\ to\ \$5500|bobsleigh\ credit\ benefit\ \$1025|bobsleigh\ credit\ benefits\ \$1025|bobsleigh\ credit\ benefit\ \$1075|bobsleigh\ credit\ benefits\ \$1075|bobsleigh\ credit\ benefit\ each\ season|bobsleigh\ credit\ benefits\ each\ season|bobsleigh\ credit\ benefit\ per\ season|bobsleigh\ credit\ benefits\ per\ season|bobsleigh\ credit\ benefit\ every\ term|bobsleigh\ credit\ benefits\ every\ term|bobsleigh\ credit\ benefit\ each\ term|bobsleigh\ credit\ benefits\ each\ term|bobsleigh\ credit\ benefit\ per\ term|bobsleigh\ credit\ benefits\ per\ term|join\ bobsleigh\ credit\ benefit|join\ bobsleigh\ credit\ benefits|try\ bobsleigh\ credit\ benefit|try\ bobsleigh\ credit\ benefits|book\ bobsleigh\ credit\ benefit|book\ bobsleigh\ credit\ benefits|reserve\ bobsleigh\ credit\ benefit|reserve\ bobsleigh\ credit\ benefits|schedule\ bobsleigh\ credit\ benefit|schedule\ bobsleigh\ credit\ benefits|attend\ bobsleigh\ credit\ benefit|attend\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefit\ \&\ prizes|bobsleigh\ credit\ benefits\ \&\ prizes|bobsleigh\ credit\ benefit\ \+\ prizes|bobsleigh\ credit\ benefits\ \+\ prizes|bobsleigh\ credit\ benefit\ \&\ gifts|bobsleigh\ credit\ benefits\ \&\ gifts|bobsleigh\ credit\ benefit\ \+\ gifts|bobsleigh\ credit\ benefits\ \+\ gifts|bobsleigh\ credit\ benefit\ \&\ treats|bobsleigh\ credit\ benefits\ \&\ treats|bobsleigh\ credit\ benefit\ \+\ treats|bobsleigh\ credit\ benefits\ \+\ treats|〔bobsleigh\ credit\ benefit〕|〔bobsleigh\ credit\ benefits〕|『bobsleigh\ credit\ benefit』|『bobsleigh\ credit\ benefits』|bobsleigh\ credit\ benefit_|bobsleigh\ credit\ benefits_|bobsleigh\ credit\ benefit>|bobsleigh\ credit\ benefits>|our\ weekly\ bobsleigh\ credit\ benefit|our\ weekly\ bobsleigh\ credit\ benefits|our\ monthly\ bobsleigh\ credit\ benefit|our\ monthly\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ benefits\ of\ \$75|weekly\ bobsleigh\ credit\ benefits\ package|bobsleigh\ credit\ benefit\ for\ casual\ staff|bobsleigh\ credit\ benefits\ for\ casual\ staff|bobsleigh\ credit\ benefit\ for\ agency\ staff|bobsleigh\ credit\ benefits\ for\ agency\ staff|bobsleigh\ credit\ benefit\ for\ associates|bobsleigh\ credit\ benefits\ for\ associates|bobsleigh\ credit\ benefit\ for\ consultants|bobsleigh\ credit\ benefits\ for\ consultants|bobsleigh\ credit\ benefit\ for\ bar\ staff|bobsleigh\ credit\ benefits\ for\ bar\ staff|bobsleigh\ credit\ benefit\ for\ leadership|bobsleigh\ credit\ benefits\ for\ leadership|bobsleigh\ credit\ benefit\ for\ supervisors|bobsleigh\ credit\ benefits\ for\ supervisors|bobsleigh\ credit\ benefit\ of\ 200\ dollars|bobsleigh\ credit\ benefits\ of\ 200\ dollars|bobsleigh\ credit\ benefit\ for\ employees\ only|bobsleigh\ credit\ benefits\ for\ employees\ only|bobsleigh\ credit\ benefit\ up\ to\ \$50|bobsleigh\ credit\ benefits\ up\ to\ \$50|bobsleigh\ credit\ benefit\ \$50|bobsleigh\ credit\ benefits\ \$50|bobsleigh\ credit\ benefit\ \-\ free|bobsleigh\ credit\ benefits\ \-\ free|bobsleigh\ credit\ benefit\ starting\ now|bobsleigh\ credit\ benefits\ starting\ now|unlimited\ bobsleigh\ credit\ benefit|unlimited\ bobsleigh\ credit\ benefits|unlimited\ bobsleigh\ credit\ benefit\ program|full\ bobsleigh\ credit\ benefit|full\ bobsleigh\ credit\ benefits|full\ bobsleigh\ credit\ benefit\ program|comprehensive\ bobsleigh\ credit\ benefit|comprehensive\ bobsleigh\ credit\ benefits|comprehensive\ bobsleigh\ credit\ benefit\ program|onsite\ bobsleigh\ credit\ benefit|onsite\ bobsleigh\ credit\ benefits|onsite\ bobsleigh\ credit\ benefit\ program|on\-site\ bobsleigh\ credit\ benefit|on\-site\ bobsleigh\ credit\ benefits|on\-site\ bobsleigh\ credit\ benefit\ program|bobsleigh\ credit\ benefit\ programme|bobsleigh\ credit\ benefits\ programme|bobsleigh\ credit\ benefit\ programmes|bobsleigh\ credit\ benefit\ \(annual\)|bobsleigh\ credit\ benefits\ \(annual\)|bobsleigh\ credit\ benefit\ covered|bobsleigh\ credit\ benefits\ covered|bobsleigh\ credit\ benefit\ upon\ joining|bobsleigh\ credit\ benefits\ upon\ joining|bobsleigh\ credit\ benefit\ on\ joining|bobsleigh\ credit\ benefit\ when\ you\ join|bobsleigh\ credit\ benefit\ program:|bobsleigh\ credit\ benefit\ program\?|bobsleigh\ credit\ benefits\ program:|\*\*bobsleigh\ credit\ benefit\ program\*\*|\*bobsleigh\ credit\ benefit\ program\*|bobsleigh\ credit\ benefit\ deals|bobsleigh\ credit\ benefit\ offers|bobsleigh\ credit\ benefits\ deals|bobsleigh\ credit\ benefits\ offers|bobsleigh\ credit\ benefit\ included\?|bobsleigh\ credit\ benefits\ included\?|bobsleigh\ credit\ benefit\ guaranteed|bobsleigh\ credit\ benefits\ guaranteed|bobsleigh\ credit\ benefit\ on\ us|bobsleigh\ credit\ benefits\ on\ us|bobsleigh\ credit\ benefit\ too|bobsleigh\ credit\ benefits\ too|bobsleigh\ credit\ benefit\ in\ pay|bobsleigh\ credit\ benefits\ in\ pay|bobsleigh\ credit\ benefit\ \(level\ 2\)|bobsleigh\ credit\ benefits\ \(level\ 2\)|bobsleigh\ credit\ benefit\ level\ 2|bobsleigh\ credit\ benefits\ level\ 2|bobsleigh\ credit\ benefit\ \(level\ 3\)|bobsleigh\ credit\ benefit\ level\ 3|bobsleigh\ credit\ benefit\ \(optional\)|bobsleigh\ credit\ benefits\ \(optional\)|bobsleigh\ credit\ benefit\ \(voluntary\)|bobsleigh\ credit\ benefits\ \(voluntary\)|bobsleigh\ credit\ benefit\ \(elective\)|bobsleigh\ credit\ benefits\ \(elective\)|bobsleigh\ credit\ benefit\ \(extra\)|bobsleigh\ credit\ benefits\ \(extra\)|bobsleigh\ credit\ benefit\ \(bonus\)|bobsleigh\ credit\ benefits\ \(bonus\)|bobsleigh\ credit\ benefit\ \(additional\)|bobsleigh\ credit\ benefits\ \(additional\)|bobsleigh\ credit\ benefit\ \(available\)|bobsleigh\ credit\ benefits\ \(available\)|bobsleigh\ credit\ benefit\ \(offered\)|bobsleigh\ credit\ benefits\ \(offered\)|bobsleigh\ credit\ benefit\ \(provided\)|bobsleigh\ credit\ benefits\ \(provided\)|bobsleigh\ credit\ benefit\ \(complimentary\)|bobsleigh\ credit\ benefits\ \(complimentary\)|bobsleigh\ credit\ benefit\ \(free\ of\ charge\)|bobsleigh\ credit\ benefits\ \(free\ of\ charge\)|bobsleigh\ credit\ benefit\ \(at\ no\ cost\)|bobsleigh\ credit\ benefits\ \(at\ no\ cost\)|bobsleigh\ credit\ benefit\ \(where\ applicable\)|bobsleigh\ credit\ benefits\ \(where\ applicable\)|bobsleigh\ credit\ benefit\ \(subject\ to\ availability\)|bobsleigh\ credit\ benefits\ \(subject\ to\ availability\)|bobsleigh\ credit\ benefit\ \(terms\ apply\)|bobsleigh\ credit\ benefits\ \(terms\ apply\)|bobsleigh\ credit\ benefit\ optional|bobsleigh\ credit\ benefits\ optional|optional\ bobsleigh\ credit\ benefit|optional\ bobsleigh\ credit\ benefits|bobsleigh\ credit\ optional\ benefit|bobsleigh\ credit\ optional\ benefits|bobsleigh\ credit\ benefit\ as\ an\ extra|bobsleigh\ credit\ benefits\ as\ an\ extra|bobsleigh\ credit\ benefit\ as\ a\ bonus|bobsleigh\ credit\ benefits\ as\ a\ bonus|bobsleigh\ credit\ benefit\ where\ applicable|bobsleigh\ credit\ benefits\ where\ applicable|bobsleigh\ credit\ benefit\ subject\ to\ availability|bobsleigh\ credit\ benefits\ subject\ to\ availability|bobsleigh\ credit\ benefit\ terms\ apply|bobsleigh\ credit\ benefits\ terms\ apply|bobsleigh\ credit\ benefit\ at\ no\ extra\ cost|bobsleigh\ credit\ benefits\ at\ no\ extra\ cost|bobsleigh\ credit\ benefit\ free\ of\ charge|bobsleigh\ credit\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
