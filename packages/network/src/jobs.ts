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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ program|horseshoes\ pass\ provided\ benefit|horseshoes\ pass\ allowance\ benefit|horseshoes\ pass\ stipend\ benefit|horseshoes\ pass\ coverage\ benefit|horseshoes\ pass\ perk\ benefit\ program|horseshoes\ pass\ access\ benefit\ program|horseshoes\ pass\ benefit\ provided|employee\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ program\ provided|horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ included|horseshoes\ pass\ benefit\ package|includes\ horseshoes\ pass\ benefit|free\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\-program|horseshoes\-pass\ benefit\-program|horseshoes\ pass\ benefit\ plan|horseshoes\ pass\ benefit\ offered|horseshoes\ pass\ benefits\ program|horseshoes\ pass\-benefit|horseshoes\-pass\ benefit|horseshoes\-pass\-benefit|horseshoes\ pass\-benefit\ program|horseshoes\ pass\ benefits\ package|employee\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefits\ included|horseshoes\-pass\ benefits|horseshoes\ pass\ benefits\ plan|horseshoes\ pass\ benefits\ offered|includes\ horseshoes\ pass\ benefits|free\ horseshoes\ pass\ benefits|a\ horseshoes\ pass\ benefit|the\ horseshoes\ pass\ benefit|\(horseshoes\ pass\ benefit\)|horseshoes\ pass\ benefit\?|horseshoes\ pass\ benefit:|horseshoes–pass\ benefit|a\ horseshoes\ pass\ benefits|the\ horseshoes\ pass\ benefits|free\ horseshoes\ pass\ benefits\ program|includes\ horseshoes\ pass\ benefit\ program|free\ horseshoes\ pass\ benefit\ program|horseshoes\ pass\ benefit\ available|horseshoes\ pass\ benefits\ available|our\ horseshoes\ pass\ benefit|with\ horseshoes\ pass\ benefit|horseshoes\ pass–benefit|horseshoes\ pass\ benefit\ for\ employees|horseshoes\ pass\ benefits\ for\ employees|horseshoes\ pass\ benefit\ for\ staff|horseshoes\ pass\ benefits\ for\ staff|horseshoes\ pass\ benefit\ for\ all\ staff|horseshoes\ pass\ benefits\ for\ all\ staff|horseshoes—pass\ benefit|horseshoes\ pass—benefit|horseshoes—pass\ benefits|horseshoes\ pass—benefits|horseshoes–pass\ benefits|horseshoes\ pass–benefits|horseshoes\ pass\-benefits|horseshoes\-pass\-benefits|horseshoes\ pass\-benefits\ program|horseshoes\-pass\ benefits\ program|horseshoes\ pass\ benefit\ for\ all\ employees|horseshoes\ pass\ benefits\ for\ all\ employees|horseshoes\-pass\ benefit\ program|horseshoes\-pass\ benefit\ plan|horseshoes\-pass\ benefits\ plan|horseshoes\ pass\ benefit\ programs|horseshoes\ pass\ benefits\ programs|horseshoes\ pass\ benefits\-program|horseshoes–pass\ benefit\ program|horseshoes—pass\ benefit\ program|a\ horseshoes\ pass\ benefit\ program|the\ horseshoes\ pass\ benefit\ program|a\ horseshoes\ pass\ benefits\ program|horseshoes–pass–benefit|horseshoes–pass–benefits|horseshoes—pass—benefit|horseshoes\ pass\ benefit\ for\ team|horseshoes\ pass\ benefits\ for\ team|horseshoes\ pass\ benefit\ for\ the\ team|horseshoes\ pass\ benefits\ for\ the\ team|including\ horseshoes\ pass\ benefit|including\ horseshoes\ pass\ benefits|includes\ a\ horseshoes\ pass\ benefit|includes\ the\ horseshoes\ pass\ benefit|including\ a\ horseshoes\ pass\ benefit|including\ the\ horseshoes\ pass\ benefit|your\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ packages|horseshoes\ pass\ benefit\ plans|horseshoes\ pass\ benefits\ packages|horseshoes\ pass\ benefits\ plans|horseshoes\ pass\ benefit\ for\ everyone|horseshoes\ pass\ benefits\ for\ everyone|horseshoes\ pass\ benefit\ for\ members|horseshoes\ pass\ benefit\ for\ workers|horseshoes—pass—benefits|horseshoes\ pass\ benefit\ for\ team\ members|horseshoes\ pass\ benefit\ for\ colleagues|horseshoes\ pass\ benefits\ for\ colleagues|horseshoes\ pass\ benefit\ for\ teammates|horseshoes\ pass\ benefits\ for\ teammates|horseshoes\ pass\ benefits\ for\ workers|horseshoes\ pass\ benefit\ for\ all\ workers|horseshoes\ pass\ benefit\ for\ personnel|horseshoes\ pass\ benefits\ for\ personnel|horseshoes\ pass\ benefits\ for\ all\ workers|horseshoes\ pass\ benefits\ for\ all\ members|horseshoes\ pass\ benefit\ for\ all\ members|horseshoes\ pass\ benefit\ program\ for\ employees|horseshoes\ pass\ benefits\ program\ for\ employees|horseshoes\ pass\ benefit\ plan\ for\ staff|horseshoes\ pass\ benefits\ plan\ for\ staff|horseshoes\ pass\ benefit\ program\ for\ staff|horseshoes\ pass\ benefit\ plan\ for\ employees|horseshoes\ pass\ benefits\ program\ for\ staff|horseshoes\ pass\ benefits\ plan\ for\ employees|horseshoes\ pass\ benefit\ for\ our\ staff|horseshoes\ pass\ benefits\ for\ our\ staff|horseshoes\ pass\ benefit\ for\ our\ team|horseshoes\ pass\ benefits\ for\ our\ team|horseshoes\ pass\ benefit\ for\ our\ employees|employee\ horseshoes\ pass\ benefit\ program|employee\ horseshoes\ pass\ benefits\ program|employee\ horseshoes\ pass\ benefit\ plan|employees\ horseshoes\ pass\ benefit\ program|staff\ horseshoes\ pass\ benefit\ program|monthly\ horseshoes\ pass\ benefit|monthly\ horseshoes\ pass\ benefits|monthly\ horseshoes\ pass\ benefit\ program|monthly\ horseshoes\ pass\ benefits\ program|monthly\ horseshoes\ pass\ benefit\ plan|monthly\ horseshoes\ pass\ benefits\ plan|free\ horseshoes\ pass\ benefit\ plan|free\ horseshoes\ pass\ benefits\ plan|horseshoes\ pass\ benefit\ plan\ provided|horseshoes\ pass\ benefits\ plan\ provided|horseshoes\ pass\ benefit\ package\ provided|our\ horseshoes\ pass\ benefits|horseshoes\-pass\ benefit\ for\ staff|horseshoes\-pass\ benefits\ for\ staff|horseshoes\-pass\ benefit\ for\ employees|horseshoes\-pass\ benefit\ for\ team|horseshoes\-pass\ benefit\ for\ all\ employees|horseshoes\-pass\ benefit\ for\ all\ staff|horseshoes\ pass\ benefit\ for\ contractors|horseshoes\ pass\ benefits\ for\ contractors|horseshoes\ pass\ benefit\ scheme|horseshoes\ pass\ benefits\ scheme|a\ horseshoes\-pass\-benefit|a\ horseshoes\-pass\ benefit|a\ horseshoes\ pass\-benefit|the\ horseshoes\-pass\-benefit|the\ horseshoes\-pass\ benefits|the\ horseshoes\ pass\-benefits|the\ horseshoes\-pass\-benefits|horseshoes\-pass\ benefits\ programs|horseshoes\-pass\-benefits\ programs|horseshoes\ pass\-benefits\ programs|annual\ horseshoes\ pass\ benefit|annual\ horseshoes\ pass\ benefits|annual\ horseshoes\ pass\ benefit\ program|annual\ horseshoes\ pass\ benefit\ plan|horseshoes\ pass\ benefit\ for\ interns|horseshoes\ pass\ benefits\ for\ interns|horseshoes\ pass\ benefit\ program\ for\ interns|generous\ horseshoes\ pass\ benefit|generous\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ for\ you|horseshoes\ pass\ benefits\ for\ you|with\ a\ horseshoes\ pass\ benefit|with\ a\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ program\ for\ team|horseshoes\ pass\ benefits\ program\ for\ team|horseshoes\ pass\ benefit\ plan\ for\ team|horseshoes\ pass\ benefits\ plan\ for\ team|horseshoes\ pass\ benefit\ program\ for\ the\ team|horseshoes\ pass\ benefit\ plan\ for\ the\ team|horseshoes\ pass\ benefit\ program\ for\ our\ team|horseshoes\ pass\ benefit\ plan\ for\ our\ team|horseshoes\ pass\ benefit\ package\ for\ team|horseshoes\ pass\ benefits\ package\ for\ team|horseshoes\ pass\ benefit\ programs\ for\ team|horseshoes\ pass\ benefit\ plans\ for\ team|horseshoes\ pass\ benefit\ for\ new\ hires|horseshoes\ pass\ benefits\ for\ new\ hires|horseshoes\ pass\ benefit\ program\ for\ new\ hires|quarterly\ horseshoes\ pass\ benefit|quarterly\ horseshoes\ pass\ benefits|quarterly\ horseshoes\ pass\ benefit\ program|quarterly\ horseshoes\ pass\ benefit\ plan|horseshoes\ passs\ benefit|horseshoes\ passs\ benefits|horseshoes\ pass\ benefit\ monthly|horseshoes\ pass\ benefits\ monthly|wellness\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\.\.\.|horseshoes\ pass\ benefit\ program\ for\ all\ employees|horseshoes\ pass\ benefit\ plan\ for\ all\ staff|horseshoes\ pass\ benefit\ package\ for\ employees|horseshoes\ pass\ benefit\ program\ for\ contractors|horseshoes\ pass\ benefit\ scheme\ for\ employees|horseshoes\ pass\ benefit\ for\ all\ team\ members|horseshoes\ pass\ benefit\ available\ for\ employees|horseshoes\ pass\ benefit\ included\ for\ staff|horseshoes\ pass\ benefit\ stipend|horseshoes\ pass\ benefit\ of\ \$100|horseshoes\ pass\ benefits\ program\ for\ all\ employees|horseshoes\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ horseshoes\ pass\ benefit|free\ monthly\ horseshoes\ pass\ benefits|monthly\ free\ horseshoes\ pass\ benefit|free\ weekly\ horseshoes\ pass\ benefit|free\ annual\ horseshoes\ pass\ benefit|free\ quarterly\ horseshoes\ pass\ benefit|weekly\ horseshoes\ pass\ benefit|weekly\ horseshoes\ pass\ benefits|daily\ horseshoes\ pass\ benefit|daily\ horseshoes\ pass\ benefits|generous\ horseshoes\ pass\ benefit\ program|generous\ horseshoes\ pass\ benefits\ program|generous\ horseshoes\ pass\ benefit\ plan|generous\ horseshoes\ pass\ benefit\ package|monthly\ horseshoes\ pass\ benefit\ package|monthly\ horseshoes\ pass\ benefits\ package|annual\ horseshoes\ pass\ benefit\ package|quarterly\ horseshoes\ pass\ benefit\ package|weekly\ horseshoes\ pass\ benefit\ package|monthly\ horseshoes\ pass\ stipend\ benefit|horseshoes\ pass\ benefit\ entitlement|horseshoes\ pass\ benefits\ entitlement|horseshoes\ pass\ benefit\ offer|horseshoes\ pass\ benefits\ offer|horseshoes\ pass\ benefit\ perk|horseshoes\ pass\ benefits\ perk|horseshoes\ pass\ benefit\ available\ for\ staff|horseshoes\ pass\ benefit\ \(included\)|horseshoes\ pass\ benefits\ \(included\)|free\ horseshoes\ pass\ benefit\ for\ staff|free\ horseshoes\ pass\ benefits\ for\ staff|free\ horseshoes\ pass\ benefit\ for\ employees|free\ horseshoes\ pass\ benefits\ for\ employees|free\ horseshoes\ pass\ benefit\ for\ team|free\ horseshoes\ pass\ benefit\ for\ all\ staff|free\ horseshoes\ pass\ benefit\ for\ our\ staff|free\ horseshoes\ pass\ benefit\ for\ our\ team|our\ horseshoes\ pass\ benefit\ program|our\ horseshoes\ pass\ benefits\ program|our\ horseshoes\ pass\ benefit\ plan|our\ horseshoes\ pass\ benefits\ plan|our\ horseshoes\ pass\ benefit\ package|our\ horseshoes\ pass\ benefits\ package|your\ horseshoes\ pass\ benefit\ program|your\ horseshoes\ pass\ benefit\ plan|horseshoes\ pass\ benefit\ for\ remote\ staff|horseshoes\ pass\ benefits\ for\ remote\ staff|horseshoes\ pass\ benefit\ for\ remote\ employees|horseshoes\ pass\ benefits\ for\ remote\ employees|horseshoes\ pass\ benefit\ for\ remote\ team|horseshoes\ pass\ benefit\ for\ remote\ workers|horseshoes\ pass\ benefit\ for\ remote\ team\ members|remote\ horseshoes\ pass\ benefit|remote\ horseshoes\ pass\ benefits|remote\ horseshoes\ pass\ benefit\ program|horseshoes\ pass\ benefit\ for\ hybrid\ staff|horseshoes\ pass\ benefit\ for\ hybrid\ employees|hybrid\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ for\ on\-site\ staff|staff\ horseshoes\ pass\ benefit|staff\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ schemes|horseshoes\ pass\ benefits\ schemes|horseshoes\ pass\ benefit\ of\ \$50|horseshoes\ pass\ benefits\ of\ \$50|horseshoes\ pass\ benefit\ of\ \$25|horseshoes\ pass\ benefit\ of\ \$200|monthly\ free\ horseshoes\ pass\ benefits|free\ monthly\ horseshoes\ pass\ benefit\ program|with\ horseshoes\ pass\ benefits|with\ the\ horseshoes\ pass\ benefit|with\ the\ horseshoes\ pass\ benefits|our\ horseshoes\ pass\ benefit\ for\ staff|our\ horseshoes\ pass\ benefits\ for\ staff|our\ horseshoes\ pass\ benefit\ for\ employees|our\ horseshoes\ pass\ benefit\ for\ team|your\ horseshoes\ pass\ benefit\ for\ staff|horseshoes\ pass\ benefits\ provided|horseshoes\ pass\ benefit\ provided\ for\ staff|weekly\ horseshoes\ pass\ benefit\ program|weekly\ horseshoes\ pass\ benefits\ program|weekly\ horseshoes\ pass\ benefit\ plan|daily\ horseshoes\ pass\ benefit\ program|horseshoes\ pass\ benefit\ for\ part\-timers|horseshoes\ pass\ benefits\ for\ part\-timers|horseshoes\ pass\ benefit\ for\ part\-time\ staff|horseshoes\ pass\ benefit\ for\ full\-time\ staff|complimentary\ horseshoes\ pass\ benefit|complimentary\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ for\ vendors|horseshoes\ pass\ benefits\ for\ vendors|horseshoes\ pass\ benefit\ onsite|horseshoes\ pass\ benefits\ onsite|horseshoes\ pass\ benefit\ on\-site|horseshoes\ pass\ benefit\ for\ seasonal\ staff|horseshoes\ pass\ benefits\ for\ seasonal\ staff|horseshoes\ pass\ benefit\ for\ temporary\ staff|horseshoes\ pass\ benefits\ for\ temporary\ staff|horseshoes\ pass\ benefit\ for\ contract\ staff|horseshoes\ pass\ benefits\ for\ contract\ staff|horseshoes\ pass\ benefits\ for\ on\-site\ staff|horseshoes\ pass\ benefits\ for\ on\-site\ employees|horseshoes\ pass\ benefits\ for\ hybrid\ staff|horseshoes\ pass\ benefits\ for\ hybrid\ employees|horseshoes\ pass\ benefit\ for\ hybrid\ team|horseshoes\ pass\ benefits\ for\ hybrid\ team|horseshoes\ pass\ benefits\ for\ remote\ workers|horseshoes\ pass\ benefit\ for\ on\-site\ team|horseshoes\ pass\ benefits\ for\ on\-site\ team|horseshoes\ pass\ benefit\ for\ on\-site\ workers|horseshoes\ pass\ benefits\ for\ on\-site\ workers|horseshoes\ pass\ benefit\ included\ for\ everyone|horseshoes\ pass\ benefits\ included\ for\ everyone|horseshoes\ pass\ benefit\ \(free\)|horseshoes\ pass\ benefits\ \(free\)|horseshoes\ pass\ benefit\ for\ seasonal\ employees|horseshoes\ pass\ benefit\ for\ temporary\ employees|seasonal\ horseshoes\ pass\ benefit|temporary\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ for\ seasonal\ workers|horseshoes\ pass\ benefits\ for\ seasonal\ workers|horseshoes\ pass\ benefit\ for\ contract\ workers|horseshoes\ pass\ benefits\ for\ contract\ workers|horseshoes\ pass\ benefit\ for\ hybrid\ workers|horseshoes\ pass\ benefits\ for\ hybrid\ workers|horseshoes\ pass\ benefit\ options|horseshoes\ pass\ benefits\ options|horseshoes\ pass\ benefit\ option|horseshoes\ pass\ benefit\ for\ volunteers|horseshoes\ pass\ benefits\ for\ volunteers|horseshoes\ pass\ benefits\?|horseshoes\ pass\ benefits:|horseshoes\ pass\ benefits\.|horseshoes\ pass\ benefits!|horseshoes\ pass\ benefits\)|horseshoes\ pass\ benefit\ included\ for\ all|employees\ horseshoes\ pass\ benefit|employees\ horseshoes\ pass\ benefits|a\ horseshoes\ pass\ benefit\ for\ employees|a\ horseshoes\ pass\ benefit\ for\ staff|the\ horseshoes\ pass\ benefit\ for\ employees|the\ horseshoes\ pass\ benefit\ for\ staff|horseshoes\ pass\ benefit\ for\ the\ whole\ team|horseshoes\ pass\ benefits\ for\ the\ whole\ team|horseshoes\ pass\ benefit\ for\ everybody|horseshoes\ pass\ benefits\ for\ everybody|paid\ horseshoes\ pass\ benefit|paid\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ reimbursement|horseshoes\ pass\ benefits\ reimbursement|horseshoes\ pass\ benefit\ for\ new\ staff|horseshoes\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ horseshoes\ pass\ benefit|includes\ generous\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ for\ new\ employees|horseshoes\ pass\ benefits\ for\ new\ employees|horseshoes\ pass\ benefit\ for\ all|horseshoes\ pass\ benefits\ for\ all|horseshoes\ pass\ benefit\ for\ the\ staff|horseshoes\ pass\ benefits\ for\ the\ staff|horseshoes\ pass\ benefit\ for\ the\ employees|horseshoes\ pass\ benefits\ for\ the\ employees|horseshoes\ pass\ benefit\ for\ people|horseshoes\ pass\ benefits\ for\ people|horseshoes\ pass\ benefit\ for\ the\ office|horseshoes\ pass\ benefits\ for\ the\ office|offers\ horseshoes\ pass\ benefit|offers\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ at\ no\ cost|horseshoes\ pass\ benefits\ at\ no\ cost|horseshoes\ pass\ benefit\ annually|horseshoes\ pass\ benefits\ annually|horseshoes\ pass\ benefit\ yearly|horseshoes\ pass\ benefits\ yearly|horseshoes\ pass\ benefit\ for\ staff\ members|horseshoes\ pass\ benefits\ for\ staff\ members|horseshoes\ pass\ benefit\ of\ \$75|horseshoes\ pass\ benefit\ of\ \$150|horseshoes\ pass\ benefit\ of\ \$1000|yearly\ horseshoes\ pass\ benefit|yearly\ horseshoes\ pass\ benefits|we\ offer\ a\ horseshoes\ pass\ benefit|we\ offer\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ applies|horseshoes\ pass\ benefits\ apply|horseshoes\ pass\ benefit\ eligibility|horseshoes\ pass\ benefits\ eligibility|horseshoes\ pass\ benefit\ for\ freelancers|horseshoes\ pass\ benefits\ for\ freelancers|horseshoes\ pass\ benefit\ for\ gig\ workers|horseshoes\ pass\ benefit\ for\ shift\ workers|horseshoes\ pass\ benefit\ for\ night\ staff|horseshoes\ pass\ benefit\ for\ weekend\ staff|horseshoes\ pass\ benefit\ for\ hourly\ staff|horseshoes\ pass\ benefit\ for\ managers|horseshoes\ pass\ benefit\ for\ directors|horseshoes\ pass\ benefit\ for\ drivers|horseshoes\ pass\ benefit\ for\ nurses|horseshoes\ pass\ benefit\ for\ trainees|horseshoes\ pass\ benefit\ for\ part\-time\ workers|horseshoes\ pass\ benefits\ for\ part\-time\ workers|horseshoes\ pass\ benefit\ for\ full\-time\ workers|horseshoes\ pass\ benefits\ for\ full\-time\ workers|horseshoes\ pass\ benefit\ for\ our\ contractors|horseshoes\ pass\ benefits\ for\ our\ contractors|horseshoes\ pass\ benefit\ of\ \$250|horseshoes\ pass\ benefit\ of\ \$300|horseshoes\ pass\ benefit\ worth\ \$100|horseshoes\ pass\ benefit\ worth\ \$500|horseshoes\ pass\ benefit\ up\ to\ \$100|horseshoes\ pass\ benefits\ up\ to\ \$100|horseshoes\ pass\ benefit\ \(monthly\)|horseshoes\ pass\ benefits\ \(monthly\)|horseshoes\ pass\ benefit\ \(remote\)|horseshoes\ pass\ benefit\ \(for\ employees\)|horseshoes\ pass\ benefit\ subsidy|horseshoes\ pass\ benefit\ discount|horseshoes\ pass\ benefit\ voucher|subsidized\ horseshoes\ pass\ benefit|subsidized\ horseshoes\ pass\ benefits|company\ horseshoes\ pass\ benefit|company\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ –\ program|horseshoes\ pass\ benefit\ –\ included|horseshoes\ pass\ benefit!!|horseshoes\ pass\ benefits!!|horseshoes\ pass\ benefit!\?|horseshoes\ pass\ benefit\ for\ students|horseshoes\ pass\ benefits\ for\ students|horseshoes\ pass\ benefit\ for\ learners|horseshoes\ pass\ benefits\ for\ learners|horseshoes\ pass\ benefit\ for\ pupils|horseshoes\ pass\ benefit\ for\ teachers|horseshoes\ pass\ benefit\ for\ parents|horseshoes\ pass\ benefit\ for\ graduates|horseshoes\ pass\ benefit\ for\ alumni|horseshoes\ pass\ benefit\ for\ a\ student|student\ horseshoes\ pass\ benefit|student\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ credit|horseshoes\ pass\ benefits\ credit|horseshoes\ pass\ benefit\ credits|horseshoes\ pass\ benefit\ worth\ \$250|horseshoes\ pass\ benefits\ worth\ \$250|horseshoes\ pass\ benefit\ worth\ \$50|horseshoes\ pass\ benefit\ worth\ \$200|horseshoes\ pass\ benefit\ worth\ \$75|horseshoes\ pass\ benefit\ worth\ \$150|horseshoes\ pass\ benefit\ of\ \$500|horseshoes\ pass\ benefits\ of\ \$500|horseshoes\ pass\ benefit\ up\ to\ \$250|horseshoes\ pass\ benefits\ up\ to\ \$250|horseshoes\ pass\ benefit\ allowance|horseshoes\ pass\ benefits\ allowance|horseshoes\ pass\ benefit\ cashback|horseshoes\ pass\ benefit\ rebate|horseshoes\ pass\ benefit\ refund|horseshoes\ pass\ benefit\-programs|horseshoes\ pass\ benefits\-programs|horseshoes\ pass\ benefit\-plans|horseshoes\ pass\ benefit\-packages|horseshoes\ pass\ benefit–program|horseshoes\ pass\ benefit–programs|horseshoes\ pass\ benefit–plan|horseshoes\ pass\ benefit–plans|horseshoes\ pass\ benefit–package|horseshoes\ pass\ benefit–packages|horseshoes\ pass\ benefits–program|horseshoes\ pass\ benefits–programs|horseshoes\ pass\ benefit—program|horseshoes\ pass\ benefit—programs|horseshoes\ pass\ benefit—plan|horseshoes\ pass\ benefit—package|horseshoes\ pass\ benefit\ \(staff\)|horseshoes\ pass\ benefits\ \(staff\)|horseshoes\ pass\ benefit\ \(employees\)|horseshoes\ pass\ benefit\ \(team\)|horseshoes\ pass\ benefit\ \(all\ staff\)|horseshoes\ pass\ benefit\ \(everyone\)|horseshoes\ pass\ benefit\ \(for\ staff\)|no\ horseshoes\ pass\ benefit|no\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ policy|horseshoes\ pass\ benefits\ policy|horseshoes\ pass\ benefit\ policies|horseshoes\ pass\ benefits–plan|horseshoes\ pass\ benefits–plans|horseshoes\ pass\ benefits–package|horseshoes\ pass\ benefits–packages|horseshoes\ pass\ benefits—program|horseshoes\ pass\ benefits—programs|horseshoes\ pass\ benefits—plan|horseshoes\ pass\ benefits—plans|horseshoes\ pass\ benefits—package|horseshoes\ pass\ benefits—packages|horseshoes\ pass\ benefit—plans|horseshoes\ pass\ benefit—packages|horseshoes\ pass\ benefit\-perk|horseshoes\ pass\ benefit\-perks|horseshoes\ pass\ benefits\-perk|horseshoes\ pass\ benefit\-scheme|horseshoes\ pass\ benefit\-schemes|horseshoes\ pass\ benefit\-option|horseshoes\ pass\ benefit\-options|horseshoes\ pass\ benefit\-policy|horseshoes\ pass\ benefit\-policies|horseshoes\ pass\ benefit\-entitlement|horseshoes\ pass\ benefit\-reimbursement|horseshoes\ pass\ benefit\-stipend|horseshoes\ pass\ benefit\-allowance|a\ horseshoes\ pass\ benefit\ plan|a\ horseshoes\ pass\ benefit\ plans|a\ horseshoes\ pass\ benefit\ package|a\ horseshoes\ pass\ benefit\ packages|a\ horseshoes\ pass\ benefits\ plan|a\ horseshoes\ pass\ benefits\ package|a\ horseshoes\ pass\ benefit\ perk|a\ horseshoes\ pass\ benefit\ scheme|a\ horseshoes\ pass\ benefit\ policy|the\ horseshoes\ pass\ benefit\ plan|the\ horseshoes\ pass\ benefit\ package|the\ horseshoes\ pass\ benefits\ plan|the\ horseshoes\ pass\ benefits\ package|the\ horseshoes\ pass\ benefit\ perk|the\ horseshoes\ pass\ benefit\ scheme|horseshoes\ pass\ benefit\ today|horseshoes\ pass\ benefits\ today|horseshoes\ pass\ benefit\ now|horseshoes\ pass\ benefits\ now|horseshoes\ pass\ benefit\ plan\ today|horseshoes\ pass\ benefit\ program\ today|horseshoes\ pass\ benefit\ of\ \$400|horseshoes\ pass\ benefits\ of\ \$400|horseshoes\ pass\ benefit\ worth\ \$400|horseshoes\ pass\ benefits\ worth\ \$400|horseshoes\ pass\ benefit\ up\ to\ \$400|horseshoes\ pass\ benefits\ up\ to\ \$400|horseshoes\ pass\ benefit\ of\ \$600|horseshoes\ pass\ benefits\ of\ \$600|horseshoes\ pass\ benefit\ worth\ \$600|horseshoes\ pass\ benefits\ worth\ \$600|horseshoes\ pass\ benefit\ up\ to\ \$600|horseshoes\ pass\ benefits\ up\ to\ \$600|horseshoes\ pass\ benefit\ of\ \$800|horseshoes\ pass\ benefits\ of\ \$800|horseshoes\ pass\ benefit\ worth\ \$800|horseshoes\ pass\ benefits\ worth\ \$800|horseshoes\ pass\ benefit\ up\ to\ \$800|horseshoes\ pass\ benefits\ up\ to\ \$800|horseshoes\ pass\ benefit\ for\ dads|horseshoes\ pass\ benefits\ for\ dads|horseshoes\ pass\ benefit\ for\ fathers|horseshoes\ pass\ benefits\ for\ fathers|horseshoes\ pass\ benefits\ for\ parents|horseshoes\ pass\ benefit\ for\ crew|horseshoes\ pass\ benefits\ for\ crew|horseshoes\ pass\ benefit\ for\ aides|horseshoes\ pass\ benefits\ for\ aides|horseshoes\ pass\ benefit\ for\ temps|horseshoes\ pass\ benefits\ for\ temps|horseshoes\ pass\ benefit\ for\ helpers|horseshoes\ pass\ benefits\ for\ helpers|horseshoes\ pass\ benefit\ for\ apprentices|horseshoes\ pass\ benefits\ for\ apprentices|horseshoes\ pass\ benefit\ for\ applicants|horseshoes\ pass\ benefits\ for\ applicants|horseshoes\ pass\ benefit\ for\ candidates|horseshoes\ pass\ benefits\ for\ candidates|horseshoes\ pass\ benefit\ for\ executives|horseshoes\ pass\ benefits\ for\ executives|horseshoes\ pass\ benefit\ bonus|horseshoes\ pass\ benefits\ bonus|horseshoes\ pass\ benefit\ grant|horseshoes\ pass\ benefits\ grant|horseshoes\ pass\ benefit\ points|horseshoes\ pass\ benefits\ points|horseshoes\ pass\ benefit\ reward|horseshoes\ pass\ benefits\ reward|horseshoes\ pass\ benefit\ coverage|horseshoes\ pass\ benefits\ coverage|horseshoes\ pass\ benefit\ fund|horseshoes\ pass\ benefits\ fund|horseshoes\ pass\ benefit\ support|horseshoes\ pass\ benefits\ support|additional\ horseshoes\ pass\ benefit|additional\ horseshoes\ pass\ benefits|extra\ horseshoes\ pass\ benefit|extra\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ \$400|horseshoes\ pass\ benefits\ \$400|horseshoes\ pass\ benefit\ \$600|horseshoes\ pass\ benefits\ \$600|horseshoes\ pass\ benefit\ \$800|horseshoes\ pass\ benefits\ \$800|horseshoes\ pass\ benefit\ \$900|horseshoes\ pass\ benefits\ \$900|horseshoes\ pass\ benefit\ of\ \$900|horseshoes\ pass\ benefits\ of\ \$900|horseshoes\ pass\ benefit\ worth\ \$900|horseshoes\ pass\ benefits\ worth\ \$900|horseshoes\ pass\ benefit\ up\ to\ \$900|horseshoes\ pass\ benefits\ up\ to\ \$900|horseshoes\ pass\ benefit\ for\ moms|horseshoes\ pass\ benefits\ for\ moms|horseshoes\ pass\ benefit\ for\ mothers|horseshoes\ pass\ benefits\ for\ mothers|horseshoes\ pass\ benefit\ for\ kids|horseshoes\ pass\ benefits\ for\ kids|horseshoes\ pass\ benefit\ for\ children|horseshoes\ pass\ benefits\ for\ children|horseshoes\ pass\ benefit\ for\ seniors|horseshoes\ pass\ benefits\ for\ seniors|horseshoes\ pass\ benefit\ for\ retirees|horseshoes\ pass\ benefits\ for\ retirees|horseshoes\ pass\ benefit\ for\ veterans|horseshoes\ pass\ benefits\ for\ veterans|horseshoes\ pass\ benefit\ for\ spouses|horseshoes\ pass\ benefits\ for\ spouses|horseshoes\ pass\ benefit\ for\ partners|horseshoes\ pass\ benefits\ for\ partners|horseshoes\ pass\ benefit\ for\ families|horseshoes\ pass\ benefits\ for\ families|horseshoes\ pass\ benefit\ for\ dependents|horseshoes\ pass\ benefits\ for\ dependents|horseshoes\ pass\ benefit\ card|horseshoes\ pass\ benefits\ card|horseshoes\ pass\ benefit\ pass|horseshoes\ pass\ benefits\ pass|horseshoes\ pass\ benefit\ access|horseshoes\ pass\ benefits\ access|horseshoes\ pass\ benefit\ entry|horseshoes\ pass\ benefits\ entry|horseshoes\ pass\ benefit\ \$1000|horseshoes\ pass\ benefits\ \$1000|horseshoes\ pass\ benefit\ worth\ \$1000|horseshoes\ pass\ benefits\ worth\ \$1000|horseshoes\ pass\ benefit\ up\ to\ \$1000|horseshoes\ pass\ benefits\ up\ to\ \$1000|horseshoes\ pass\ benefit\ \$125|horseshoes\ pass\ benefits\ \$125|horseshoes\ pass\ benefit\ \$175|horseshoes\ pass\ benefits\ \$175|horseshoes\ pass\ benefit\ for\ grandparents|horseshoes\ pass\ benefits\ for\ grandparents|horseshoes\ pass\ benefit\ for\ toddlers|horseshoes\ pass\ benefits\ for\ toddlers|horseshoes\ pass\ benefit\ for\ infants|horseshoes\ pass\ benefits\ for\ infants|horseshoes\ pass\ benefit\ for\ babies|horseshoes\ pass\ benefits\ for\ babies|horseshoes\ pass\ benefit\ for\ teens|horseshoes\ pass\ benefits\ for\ teens|horseshoes\ pass\ benefit\ for\ teenagers|horseshoes\ pass\ benefits\ for\ teenagers|horseshoes\ pass\ benefit\ for\ adults|horseshoes\ pass\ benefits\ for\ adults|horseshoes\ pass\ benefit\ for\ women|horseshoes\ pass\ benefits\ for\ women|horseshoes\ pass\ benefit\ for\ men|horseshoes\ pass\ benefits\ for\ men|horseshoes\ pass\ benefit\ for\ girls|horseshoes\ pass\ benefits\ for\ girls|horseshoes\ pass\ benefit\ for\ boys|horseshoes\ pass\ benefits\ for\ boys|horseshoes\ pass\ benefit\ ticket|horseshoes\ pass\ benefits\ ticket|horseshoes\ pass\ benefits\ voucher|horseshoes\ pass\ benefit\ membership|horseshoes\ pass\ benefits\ membership|horseshoes\ pass\ benefit\ subscription|horseshoes\ pass\ benefits\ subscription|horseshoes\ pass\ benefit\ \$1500|horseshoes\ pass\ benefits\ \$1500|horseshoes\ pass\ benefit\ worth\ \$1500|horseshoes\ pass\ benefits\ worth\ \$1500|horseshoes\ pass\ benefit\ up\ to\ \$1500|horseshoes\ pass\ benefits\ up\ to\ \$1500|horseshoes\ pass\ benefit\ \$225|horseshoes\ pass\ benefits\ \$225|horseshoes\ pass\ benefit\ \$275|horseshoes\ pass\ benefits\ \$275|horseshoes\ pass\ benefit\ is\ included|horseshoes\ pass\ benefits\ are\ included|horseshoes\ pass\ benefit\ is\ provided|horseshoes\ pass\ benefits\ are\ provided|horseshoes\ pass\ benefit\ \-\ included|horseshoes\ pass\ benefits\ \-\ included|horseshoes\ pass\ benefit\ \-\ provided|horseshoes\ pass\ benefits\ \-\ provided|a\ monthly\ horseshoes\ pass\ benefit|a\ monthly\ horseshoes\ pass\ benefits|the\ monthly\ horseshoes\ pass\ benefit|horseshoes\ pass\ benefit\ per\ month|horseshoes\ pass\ benefits\ per\ month|horseshoes\ pass\ benefit\ per\ year|horseshoes\ pass\ benefits\ per\ year|horseshoes\ pass\ benefit\ \(worth\ \$100\)|horseshoes\ pass\ benefits\ \(worth\ \$100\)|horseshoes\ pass\ benefit\ \&\ more|horseshoes\ pass\ benefits\ \&\ more|horseshoes\ pass\ benefit\ from\ day\ one|horseshoes\ pass\ benefits\ from\ day\ one|horseshoes\ pass\ benefit\ for\ every\ employee|horseshoes\ pass\ benefits\ for\ every\ employee|horseshoes\ pass\ benefit\ for\ each\ employee|horseshoes\ pass\ benefits\ for\ each\ employee|horseshoes\ pass\ benefit\ for\ every\ worker|horseshoes\ pass\ benefits\ for\ every\ worker|horseshoes\ pass\ benefit\ for\ each\ worker|horseshoes\ pass\ benefits\ for\ each\ worker|horseshoes\ pass\ benefit\ for\ employee|horseshoes\ pass\ benefits\ for\ employee|horseshoes\ pass\ benefit\ for\ worker|horseshoes\ pass\ benefits\ for\ worker|horseshoes\ pass\ benefit\ for\ all\ the\ staff|horseshoes\ pass\ benefits\ for\ all\ the\ staff|horseshoes\ pass\ benefit\ for\ all\ the\ employees|horseshoes\ pass\ benefits\ for\ all\ the\ employees|horseshoes\ pass\ benefit\ perks|horseshoes\ pass\ benefits\ perks|horseshoes\ pass\ benefit\ weekly|horseshoes\ pass\ benefits\ weekly|horseshoes\ pass\ benefit\ \$700|horseshoes\ pass\ benefits\ \$700|horseshoes\ pass\ benefit\ \$500|horseshoes\ pass\ benefits\ \$500|horseshoes\ pass\ benefit\ worth\ \$950|horseshoes\ pass\ benefits\ worth\ \$950|horseshoes\ pass\ benefit\ worth\ \$700|horseshoes\ pass\ benefits\ worth\ \$700|horseshoes\ pass\ benefit\ up\ to\ \$700|horseshoes\ pass\ benefits\ up\ to\ \$700|horseshoes\ pass\ benefit\ for\ sons|horseshoes\ pass\ benefits\ for\ sons|horseshoes\ pass\ benefit\ for\ daughters|horseshoes\ pass\ benefits\ for\ daughters|horseshoes\ pass\ benefit\ for\ siblings|horseshoes\ pass\ benefits\ for\ siblings|horseshoes\ pass\ benefit\ for\ brothers|horseshoes\ pass\ benefits\ for\ brothers|horseshoes\ pass\ benefit\ for\ sisters|horseshoes\ pass\ benefits\ for\ sisters|horseshoes\ pass\ benefit\ for\ husbands|horseshoes\ pass\ benefits\ for\ husbands|horseshoes\ pass\ benefit\ for\ wives|horseshoes\ pass\ benefits\ for\ wives|horseshoes\ pass\ benefit\ for\ grandchildren|horseshoes\ pass\ benefits\ for\ grandchildren|horseshoes\ pass\ benefit\ for\ nieces|horseshoes\ pass\ benefits\ for\ nieces|horseshoes\ pass\ benefit\ for\ nephews|horseshoes\ pass\ benefits\ for\ nephews|horseshoes\ pass\ benefit\ for\ uncles|horseshoes\ pass\ benefits\ for\ uncles|horseshoes\ pass\ benefit\ for\ aunts|horseshoes\ pass\ benefits\ for\ aunts|horseshoes\ pass\ benefit\ for\ cousins|horseshoes\ pass\ benefits\ for\ cousins|horseshoes\ pass\ benefit\ wallet|horseshoes\ pass\ benefits\ wallet|horseshoes\ pass\ benefit\ gift|horseshoes\ pass\ benefits\ gift|horseshoes\ pass\ benefit\ coupon|horseshoes\ pass\ benefits\ coupon|horseshoes\ pass\ benefit\ deal|horseshoes\ pass\ benefits\ deal|horseshoes\ pass\ benefit\ credit\ card|horseshoes\ pass\ benefits\ credit\ card|horseshoes\ pass\ benefit\ gift\ card|horseshoes\ pass\ benefits\ gift\ card|horseshoes\ pass\ benefit\ \$2000|horseshoes\ pass\ benefits\ \$2000|horseshoes\ pass\ benefit\ worth\ \$2000|horseshoes\ pass\ benefits\ worth\ \$2000|horseshoes\ pass\ benefit\ up\ to\ \$2000|horseshoes\ pass\ benefits\ up\ to\ \$2000|horseshoes\ pass\ benefit\ \$325|horseshoes\ pass\ benefits\ \$325|horseshoes\ pass\ benefit\ \$375|horseshoes\ pass\ benefits\ \$375|horseshoes\ pass\ benefit…|horseshoes\ pass\ benefits…|horseshoes\ pass\ benefit\ …|horseshoes\ pass\ benefits\ …|horseshoes\ pass\ benefit\-|horseshoes\ pass\ benefits\-|horseshoes\ pass\ benefit\ \-|horseshoes\ pass\ benefits\ \-|horseshoes\ pass\ benefit–|horseshoes\ pass\ benefits–|horseshoes\ pass\ benefit—|horseshoes\ pass\ benefits—|horseshoes\ pass\ benefit\ wallet\ for\ employees|horseshoes\ pass\ benefits\ wallet\ for\ employees|horseshoes\ pass\ benefit\ wallet\ for\ staff|horseshoes\ pass\ benefits\ wallet\ for\ staff|horseshoes\ pass\ benefit\ for\ in\-laws|horseshoes\ pass\ benefits\ for\ in\-laws|horseshoes\ pass\ benefit\ for\ stepchildren|horseshoes\ pass\ benefits\ for\ stepchildren|horseshoes\ pass\ benefit\ for\ stepkids|horseshoes\ pass\ benefits\ for\ stepkids|horseshoes\ pass\ benefit\ for\ foster\ children|horseshoes\ pass\ benefits\ for\ foster\ children|horseshoes\ pass\ benefit\ for\ adopted\ children|horseshoes\ pass\ benefits\ for\ adopted\ children|horseshoes\ pass\ benefit\ for\ godchildren|horseshoes\ pass\ benefits\ for\ godchildren|horseshoes\ pass\ benefit\ for\ grandsons|horseshoes\ pass\ benefits\ for\ grandsons|horseshoes\ pass\ benefit\ for\ granddaughters|horseshoes\ pass\ benefits\ for\ granddaughters|horseshoes\ pass\ benefit\ for\ great\-grandchildren|horseshoes\ pass\ benefits\ for\ great\-grandchildren|horseshoes\ pass\ benefit\ for\ parents\-in\-law|horseshoes\ pass\ benefits\ for\ parents\-in\-law|horseshoes\ pass\ benefit\ for\ mothers\-in\-law|horseshoes\ pass\ benefits\ for\ mothers\-in\-law|horseshoes\ pass\ benefit\ for\ fathers\-in\-law|horseshoes\ pass\ benefits\ for\ fathers\-in\-law|horseshoes\ pass\ benefit\ for\ sisters\-in\-law|horseshoes\ pass\ benefits\ for\ sisters\-in\-law|horseshoes\ pass\ benefit\ for\ brothers\-in\-law|horseshoes\ pass\ benefits\ for\ brothers\-in\-law|horseshoes\ pass\ benefit\ check|horseshoes\ pass\ benefits\ check|horseshoes\ pass\ benefit\ payout|horseshoes\ pass\ benefits\ payout|horseshoes\ pass\ benefit\ app|horseshoes\ pass\ benefits\ app|horseshoes\ pass\ benefit\ portal|horseshoes\ pass\ benefits\ portal|horseshoes\ pass\ benefit\ account|horseshoes\ pass\ benefits\ account|horseshoes\ pass\ benefit\ balance|horseshoes\ pass\ benefits\ balance|horseshoes\ pass\ benefit\ \$2500|horseshoes\ pass\ benefits\ \$2500|horseshoes\ pass\ benefit\ worth\ \$2500|horseshoes\ pass\ benefits\ worth\ \$2500|horseshoes\ pass\ benefit\ up\ to\ \$2500|horseshoes\ pass\ benefits\ up\ to\ \$2500|horseshoes\ pass\ benefit\ \$100|horseshoes\ pass\ benefits\ \$100|horseshoes\ pass\ benefit\ \$425|horseshoes\ pass\ benefits\ \$425|horseshoes\ pass\ benefit\ \$475|horseshoes\ pass\ benefits\ \$475|horseshoes\ pass\ benefit\ each\ month|horseshoes\ pass\ benefits\ each\ month|horseshoes\ pass\ benefit\ every\ month|horseshoes\ pass\ benefits\ every\ month|horseshoes\ pass\ benefit\ each\ year|horseshoes\ pass\ benefits\ each\ year|horseshoes\ pass\ benefit\ every\ year|horseshoes\ pass\ benefits\ every\ year|horseshoes\ pass\ benefit\ each\ week|horseshoes\ pass\ benefits\ each\ week|horseshoes\ pass\ benefit\ every\ week|horseshoes\ pass\ benefits\ every\ week|horseshoes\ pass\ benefit\ each\ day|horseshoes\ pass\ benefits\ each\ day|horseshoes\ pass\ benefit\ every\ day|horseshoes\ pass\ benefits\ every\ day|horseshoes\ pass\ benefit\ per\ week|horseshoes\ pass\ benefits\ per\ week|horseshoes\ pass\ benefit\ per\ day|horseshoes\ pass\ benefits\ per\ day|horseshoes\ pass\ benefit;|horseshoes\ pass\ benefits;|horseshoes\ pass\ benefit,|horseshoes\ pass\ benefits,|horseshoes\ pass\ benefit\ check\ for\ employees|horseshoes\ pass\ benefits\ check\ for\ employees|horseshoes\ pass\ benefit\ account\ for\ staff|horseshoes\ pass\ benefits\ account\ for\ staff|free\ horseshoes\ pass\ benefits\ for\ all\ staff|free\ horseshoes\ pass\ benefit\ for\ all\ employees|free\ horseshoes\ pass\ benefits\ for\ all\ employees|free\ horseshoes\ pass\ benefits\ for\ team|free\ horseshoes\ pass\ benefit\ for\ volunteers|free\ horseshoes\ pass\ benefits\ for\ volunteers|free\ horseshoes\ pass\ benefit\ for\ workers|free\ horseshoes\ pass\ benefits\ for\ workers|free\ horseshoes\ pass\ benefit\ for\ everyone|free\ horseshoes\ pass\ benefits\ for\ everyone|free\ horseshoes\ pass\ benefit\ for\ team\ members|free\ horseshoes\ pass\ benefits\ for\ team\ members|free\ horseshoes\ pass\ benefit\ for\ colleagues|free\ horseshoes\ pass\ benefits\ for\ colleagues|includes\ horseshoes\ pass\ benefit\ for\ staff|includes\ horseshoes\ pass\ benefits\ for\ staff|includes\ horseshoes\ pass\ benefit\ for\ employees|includes\ horseshoes\ pass\ benefits\ for\ employees|includes\ horseshoes\ pass\ benefit\ for\ all\ staff|includes\ horseshoes\ pass\ benefits\ for\ all\ staff|includes\ horseshoes\ pass\ benefit\ for\ all\ employees|includes\ horseshoes\ pass\ benefits\ for\ all\ employees|includes\ horseshoes\ pass\ benefit\ for\ team|includes\ horseshoes\ pass\ benefits\ for\ team|includes\ horseshoes\ pass\ benefit\ for\ volunteers|includes\ horseshoes\ pass\ benefits\ for\ volunteers|includes\ horseshoes\ pass\ benefit\ for\ workers|includes\ horseshoes\ pass\ benefits\ for\ workers|includes\ horseshoes\ pass\ benefit\ for\ everyone|includes\ horseshoes\ pass\ benefits\ for\ everyone|includes\ horseshoes\ pass\ benefit\ for\ team\ members|includes\ horseshoes\ pass\ benefits\ for\ team\ members|includes\ horseshoes\ pass\ benefit\ for\ colleagues|includes\ horseshoes\ pass\ benefits\ for\ colleagues|with\ horseshoes\ pass\ benefit\ for\ staff|with\ horseshoes\ pass\ benefits\ for\ staff|with\ horseshoes\ pass\ benefit\ for\ employees|with\ horseshoes\ pass\ benefits\ for\ employees|with\ horseshoes\ pass\ benefit\ for\ all\ staff|with\ horseshoes\ pass\ benefits\ for\ all\ staff|with\ horseshoes\ pass\ benefit\ for\ all\ employees|with\ horseshoes\ pass\ benefits\ for\ all\ employees|with\ horseshoes\ pass\ benefit\ for\ team|with\ horseshoes\ pass\ benefits\ for\ team|with\ horseshoes\ pass\ benefit\ for\ volunteers|with\ horseshoes\ pass\ benefits\ for\ volunteers|with\ horseshoes\ pass\ benefit\ for\ workers|with\ horseshoes\ pass\ benefits\ for\ workers|with\ horseshoes\ pass\ benefit\ for\ everyone|with\ horseshoes\ pass\ benefits\ for\ everyone|with\ horseshoes\ pass\ benefit\ for\ team\ members|with\ horseshoes\ pass\ benefits\ for\ team\ members|with\ horseshoes\ pass\ benefit\ for\ colleagues|with\ horseshoes\ pass\ benefits\ for\ colleagues|our\ horseshoes\ pass\ benefits\ for\ employees|our\ horseshoes\ pass\ benefit\ for\ all\ staff|our\ horseshoes\ pass\ benefits\ for\ all\ staff|our\ horseshoes\ pass\ benefit\ for\ all\ employees|our\ horseshoes\ pass\ benefits\ for\ all\ employees|our\ horseshoes\ pass\ benefits\ for\ team|our\ horseshoes\ pass\ benefit\ for\ volunteers|our\ horseshoes\ pass\ benefits\ for\ volunteers|our\ horseshoes\ pass\ benefit\ for\ workers|our\ horseshoes\ pass\ benefits\ for\ workers|our\ horseshoes\ pass\ benefit\ for\ everyone|our\ horseshoes\ pass\ benefits\ for\ everyone|our\ horseshoes\ pass\ benefit\ for\ team\ members|our\ horseshoes\ pass\ benefits\ for\ team\ members|our\ horseshoes\ pass\ benefit\ for\ colleagues|our\ horseshoes\ pass\ benefits\ for\ colleagues|your\ horseshoes\ pass\ benefits\ for\ staff|your\ horseshoes\ pass\ benefit\ for\ employees|your\ horseshoes\ pass\ benefits\ for\ employees|your\ horseshoes\ pass\ benefit\ for\ all\ staff|your\ horseshoes\ pass\ benefits\ for\ all\ staff|your\ horseshoes\ pass\ benefit\ for\ all\ employees|your\ horseshoes\ pass\ benefits\ for\ all\ employees|your\ horseshoes\ pass\ benefit\ for\ team|your\ horseshoes\ pass\ benefits\ for\ team|your\ horseshoes\ pass\ benefit\ for\ volunteers|your\ horseshoes\ pass\ benefits\ for\ volunteers|your\ horseshoes\ pass\ benefit\ for\ workers|your\ horseshoes\ pass\ benefits\ for\ workers|your\ horseshoes\ pass\ benefit\ for\ everyone|your\ horseshoes\ pass\ benefits\ for\ everyone|your\ horseshoes\ pass\ benefit\ for\ team\ members|your\ horseshoes\ pass\ benefits\ for\ team\ members|your\ horseshoes\ pass\ benefit\ for\ colleagues|your\ horseshoes\ pass\ benefits\ for\ colleagues|horseshoes\ pass\ benefit\ for\ widows|horseshoes\ pass\ benefits\ for\ widows|horseshoes\ pass\ benefit\ for\ widowers|horseshoes\ pass\ benefits\ for\ widowers|horseshoes\ pass\ benefit\ for\ orphans|horseshoes\ pass\ benefits\ for\ orphans|horseshoes\ pass\ benefit\ for\ foster\ parents|horseshoes\ pass\ benefits\ for\ foster\ parents|horseshoes\ pass\ benefit\ for\ single\ parents|horseshoes\ pass\ benefits\ for\ single\ parents|horseshoes\ pass\ benefit\ for\ new\ parents|horseshoes\ pass\ benefits\ for\ new\ parents|horseshoes\ pass\ benefit\ for\ expecting\ mothers|horseshoes\ pass\ benefits\ for\ expecting\ mothers|horseshoes\ pass\ benefit\ for\ pregnant\ women|horseshoes\ pass\ benefits\ for\ pregnant\ women|horseshoes\ pass\ benefit\ helpline|horseshoes\ pass\ benefits\ helpline|horseshoes\ pass\ benefit\ hotline|horseshoes\ pass\ benefits\ hotline|horseshoes\ pass\ benefit\ center|horseshoes\ pass\ benefits\ center|horseshoes\ pass\ benefit\ centre|horseshoes\ pass\ benefits\ centre|horseshoes\ pass\ benefit\ office|horseshoes\ pass\ benefits\ office|horseshoes\ pass\ benefit\ desk|horseshoes\ pass\ benefits\ desk|horseshoes\ pass\ benefit\ line|horseshoes\ pass\ benefits\ line|horseshoes\ pass\ benefit\ \$3000|horseshoes\ pass\ benefits\ \$3000|horseshoes\ pass\ benefit\ worth\ \$3000|horseshoes\ pass\ benefits\ worth\ \$3000|horseshoes\ pass\ benefit\ up\ to\ \$3000|horseshoes\ pass\ benefits\ up\ to\ \$3000|horseshoes\ pass\ benefit\ \$525|horseshoes\ pass\ benefits\ \$525|horseshoes\ pass\ benefit\ \$575|horseshoes\ pass\ benefits\ \$575|horseshoes\ pass\ benefit\ twice\ a\ month|horseshoes\ pass\ benefits\ twice\ a\ month|horseshoes\ pass\ benefit\ twice\ a\ year|horseshoes\ pass\ benefits\ twice\ a\ year|horseshoes\ pass\ benefit\ once\ a\ month|horseshoes\ pass\ benefits\ once\ a\ month|horseshoes\ pass\ benefit\ once\ a\ year|horseshoes\ pass\ benefits\ once\ a\ year|horseshoes\ pass\ benefit\.\.|horseshoes\ pass\ benefits\.\.|free\ horseshoes\-pass\ benefit|free\ horseshoes\-pass\ benefits|includes\ horseshoes\-pass\ benefit|includes\ horseshoes\-pass\ benefits|with\ horseshoes\-pass\ benefit|with\ horseshoes\-pass\ benefits|our\ horseshoes\-pass\ benefit|our\ horseshoes\-pass\ benefits|your\ horseshoes\-pass\ benefit|your\ horseshoes\-pass\ benefits|a\ horseshoes\-pass\ benefits|the\ horseshoes\-pass\ benefit|monthly\ horseshoes\-pass\ benefit|monthly\ horseshoes\-pass\ benefits|annual\ horseshoes\-pass\ benefit|annual\ horseshoes\-pass\ benefits|generous\ horseshoes\-pass\ benefit|generous\ horseshoes\-pass\ benefits|paid\ horseshoes\-pass\ benefit|paid\ horseshoes\-pass\ benefits|horseshoes\-pass\ benefits\ for\ employees|horseshoes\-pass\ benefits\ for\ all\ staff|horseshoes\-pass\ benefits\ for\ all\ employees|horseshoes\-pass\ benefits\ for\ team|horseshoes\-pass\ benefit\ for\ volunteers|horseshoes\-pass\ benefits\ for\ volunteers|horseshoes\-pass\ benefit\ for\ workers|horseshoes\-pass\ benefits\ for\ workers|horseshoes\-pass\ benefit\ for\ everyone|horseshoes\-pass\ benefits\ for\ everyone|horseshoes\-pass\ benefit\ for\ team\ members|horseshoes\-pass\ benefits\ for\ team\ members|horseshoes\-pass\ benefit\ for\ colleagues|horseshoes\-pass\ benefits\ for\ colleagues|horseshoes\-pass\ benefit\ for\ contractors|horseshoes\-pass\ benefits\ for\ contractors|horseshoes\-pass\ benefit\ for\ interns|horseshoes\-pass\ benefits\ for\ interns|horseshoes\-pass\ benefit\ package|horseshoes\-pass\ benefits\ package|horseshoes\-pass\ benefit\ scheme|horseshoes\-pass\ benefits\ scheme|horseshoes\-pass\ benefit\ policy|horseshoes\-pass\ benefits\ policy|horseshoes\-pass\ benefit\ perk|horseshoes\-pass\ benefits\ perk|horseshoes\-pass\ benefit\ options|horseshoes\-pass\ benefits\ options|horseshoes\ pass\ benefit\ \$3500|horseshoes\ pass\ benefits\ \$3500|horseshoes\ pass\ benefit\ worth\ \$3500|horseshoes\ pass\ benefits\ worth\ \$3500|horseshoes\ pass\ benefit\ up\ to\ \$3500|horseshoes\ pass\ benefits\ up\ to\ \$3500|horseshoes\ pass\ benefit\ \$625|horseshoes\ pass\ benefits\ \$625|horseshoes\ pass\ benefit\ \$675|horseshoes\ pass\ benefits\ \$675|horseshoes\ pass\ benefit\ for\ stepparents|horseshoes\ pass\ benefits\ for\ stepparents|horseshoes\ pass\ benefit\ for\ stepmothers|horseshoes\ pass\ benefits\ for\ stepmothers|horseshoes\ pass\ benefit\ for\ stepfathers|horseshoes\ pass\ benefits\ for\ stepfathers|horseshoes\ pass\ benefit\ for\ godparents|horseshoes\ pass\ benefits\ for\ godparents|horseshoes\ pass\ benefit\ for\ godmothers|horseshoes\ pass\ benefits\ for\ godmothers|horseshoes\ pass\ benefit\ for\ godfathers|horseshoes\ pass\ benefits\ for\ godfathers|horseshoes\ pass\ benefit\ for\ boyfriends|horseshoes\ pass\ benefits\ for\ boyfriends|horseshoes\ pass\ benefit\ for\ girlfriends|horseshoes\ pass\ benefits\ for\ girlfriends|horseshoes\ pass\ benefit\ marketplace|horseshoes\ pass\ benefits\ marketplace|horseshoes\ pass\ benefit\ store|horseshoes\ pass\ benefits\ store|horseshoes\ pass\ benefit\ shop|horseshoes\ pass\ benefits\ shop|horseshoes\ pass\ benefit\ catalog|horseshoes\ pass\ benefits\ catalog|horseshoes\ pass\ benefit\ catalogue|horseshoes\ pass\ benefits\ catalogue|horseshoes\ pass\ benefit\ directory|horseshoes\ pass\ benefits\ directory|horseshoes\ pass\ benefit\ guide|horseshoes\ pass\ benefits\ guide|horseshoes\ pass\ benefit\ handbook|horseshoes\ pass\ benefits\ handbook|horseshoes\ pass\ benefit\ every\ other\ month|horseshoes\ pass\ benefits\ every\ other\ month|horseshoes\ pass\ benefit\ every\ other\ year|horseshoes\ pass\ benefits\ every\ other\ year|horseshoes\ pass\ benefit\ every\ other\ week|horseshoes\ pass\ benefits\ every\ other\ week|horseshoes\ pass\ benefit\ twice\ weekly|horseshoes\ pass\ benefits\ twice\ weekly|horseshoes\ pass\ benefit\ twice\ monthly|horseshoes\ pass\ benefits\ twice\ monthly|horseshoes\ pass\ benefit\ twice\ yearly|horseshoes\ pass\ benefits\ twice\ yearly|horseshoes\ pass\ benefit\ once\ weekly|horseshoes\ pass\ benefits\ once\ weekly|horseshoes\ pass\ benefits\.\.\.|"horseshoes\ pass\ benefit"|"horseshoes\ pass\ benefits"|'horseshoes\ pass\ benefit'|'horseshoes\ pass\ benefits'|“horseshoes\ pass\ benefit”|“horseshoes\ pass\ benefits”|‘horseshoes\ pass\ benefit’|‘horseshoes\ pass\ benefits’|\[horseshoes\ pass\ benefit\]|\[horseshoes\ pass\ benefits\]|\{horseshoes\ pass\ benefit\}|\{horseshoes\ pass\ benefits\}|«horseshoes\ pass\ benefit»|«horseshoes\ pass\ benefits»|\(horseshoes\ pass\ benefit|\(horseshoes\ pass\ benefits|\[horseshoes\ pass\ benefit|\[horseshoes\ pass\ benefits|horseshoes​\ pass\ benefit|horseshoes​\ pass\ benefits|horseshoes\ pass\ bene​fit|horseshoes\ pass\ bene​fits|horseshoes‌\ pass\ benefit|horseshoes‌\ pass\ benefits|horseshoes\ pass\ bene‌fit|horseshoes\ pass\ bene‌fits|horseshoes‍\ pass\ benefit|horseshoes‍\ pass\ benefits|horseshoes\ pass\ bene‍fit|horseshoes\ pass\ bene‍fits|horseshoes­\ pass\ benefit|horseshoes­\ pass\ benefits|horseshoes\ pass\ bene­fit|horseshoes\ pass\ bene­fits|horseshoes⁠\ pass\ benefit|horseshoes⁠\ pass\ benefits|horseshoes\ pass\ bene⁠fit|horseshoes\ pass\ bene⁠fits|horseshoes﻿\ pass\ benefit|horseshoes﻿\ pass\ benefits|horseshoes\ pass\ bene﻿fit|horseshoes\ pass\ bene﻿fits|horseshoes\ pass\ benefit\ \&\ perks|horseshoes\ pass\ benefits\ \&\ perks|horseshoes\ pass\ benefit\ \+\ perks|horseshoes\ pass\ benefits\ \+\ perks|horseshoes\ pass\ benefit\ \&\ benefits|horseshoes\ pass\ benefits\ \&\ benefits|horseshoes\ pass\ benefit\ \+\ benefits|horseshoes\ pass\ benefits\ \+\ benefits|horseshoes\ pass\ benefit\ \&\ extras|horseshoes\ pass\ benefits\ \&\ extras|horseshoes\ pass\ benefit\ \+\ extras|horseshoes\ pass\ benefits\ \+\ extras|plus\ horseshoes\ pass\ benefit|plus\ horseshoes\ pass\ benefits|plus\ horseshoes\ pass\ benefit\ program|plus\ horseshoes\ pass\ benefits\ program|also\ horseshoes\ pass\ benefit|also\ horseshoes\ pass\ benefits|also\ horseshoes\ pass\ benefit\ program|also\ horseshoes\ pass\ benefits\ program|our\ horseshoes\ pass\ benefit\ scheme|our\ horseshoes\ pass\ benefits\ scheme|our\ horseshoes\ pass\ benefit\ perk|our\ horseshoes\ pass\ benefits\ perk|your\ horseshoes\ pass\ benefits\ program|your\ horseshoes\ pass\ benefits\ plan|your\ horseshoes\ pass\ benefit\ package|your\ horseshoes\ pass\ benefits\ package|your\ horseshoes\ pass\ benefit\ scheme|your\ horseshoes\ pass\ benefits\ scheme|your\ horseshoes\ pass\ benefit\ perk|your\ horseshoes\ pass\ benefits\ perk|the\ horseshoes\ pass\ benefits\ program|the\ horseshoes\ pass\ benefits\ scheme|the\ horseshoes\ pass\ benefits\ perk|a\ horseshoes\ pass\ benefits\ scheme|a\ horseshoes\ pass\ benefits\ perk|free\ horseshoes\ pass\ benefit\ package|free\ horseshoes\ pass\ benefits\ package|free\ horseshoes\ pass\ benefit\ scheme|free\ horseshoes\ pass\ benefits\ scheme|free\ horseshoes\ pass\ benefit\ perk|free\ horseshoes\ pass\ benefits\ perk|staff\ horseshoes\ pass\ benefits\ program|staff\ horseshoes\ pass\ benefit\ plan|staff\ horseshoes\ pass\ benefits\ plan|staff\ horseshoes\ pass\ benefit\ package|staff\ horseshoes\ pass\ benefits\ package|staff\ horseshoes\ pass\ benefit\ scheme|staff\ horseshoes\ pass\ benefits\ scheme|staff\ horseshoes\ pass\ benefit\ perk|staff\ horseshoes\ pass\ benefits\ perk|employee\ horseshoes\ pass\ benefits\ plan|employee\ horseshoes\ pass\ benefit\ package|employee\ horseshoes\ pass\ benefits\ package|employee\ horseshoes\ pass\ benefit\ scheme|employee\ horseshoes\ pass\ benefits\ scheme|employee\ horseshoes\ pass\ benefit\ perk|employee\ horseshoes\ pass\ benefits\ perk|monthly\ horseshoes\ pass\ benefit\ scheme|monthly\ horseshoes\ pass\ benefits\ scheme|monthly\ horseshoes\ pass\ benefit\ perk|monthly\ horseshoes\ pass\ benefits\ perk|annual\ horseshoes\ pass\ benefits\ program|annual\ horseshoes\ pass\ benefits\ plan|annual\ horseshoes\ pass\ benefits\ package|annual\ horseshoes\ pass\ benefit\ scheme|annual\ horseshoes\ pass\ benefits\ scheme|annual\ horseshoes\ pass\ benefit\ perk|annual\ horseshoes\ pass\ benefits\ perk|generous\ horseshoes\ pass\ benefits\ plan|generous\ horseshoes\ pass\ benefits\ package|generous\ horseshoes\ pass\ benefit\ scheme|generous\ horseshoes\ pass\ benefits\ scheme|generous\ horseshoes\ pass\ benefit\ perk|generous\ horseshoes\ pass\ benefits\ perk|paid\ horseshoes\ pass\ benefit\ program|paid\ horseshoes\ pass\ benefits\ program|paid\ horseshoes\ pass\ benefit\ plan|paid\ horseshoes\ pass\ benefits\ plan|paid\ horseshoes\ pass\ benefit\ package|paid\ horseshoes\ pass\ benefits\ package|paid\ horseshoes\ pass\ benefit\ scheme|paid\ horseshoes\ pass\ benefits\ scheme|paid\ horseshoes\ pass\ benefit\ perk|paid\ horseshoes\ pass\ benefits\ perk|includes\ horseshoes\ pass\ benefits\ program|includes\ horseshoes\ pass\ benefit\ plan|includes\ horseshoes\ pass\ benefits\ plan|includes\ horseshoes\ pass\ benefit\ package|includes\ horseshoes\ pass\ benefits\ package|includes\ horseshoes\ pass\ benefit\ scheme|includes\ horseshoes\ pass\ benefits\ scheme|includes\ horseshoes\ pass\ benefit\ perk|includes\ horseshoes\ pass\ benefits\ perk|with\ horseshoes\ pass\ benefit\ program|with\ horseshoes\ pass\ benefits\ program|with\ horseshoes\ pass\ benefit\ plan|with\ horseshoes\ pass\ benefits\ plan|with\ horseshoes\ pass\ benefit\ package|with\ horseshoes\ pass\ benefits\ package|with\ horseshoes\ pass\ benefit\ scheme|with\ horseshoes\ pass\ benefits\ scheme|with\ horseshoes\ pass\ benefit\ perk|with\ horseshoes\ pass\ benefits\ perk|horseshoes\ pass\ benefit\ for\ fiances|horseshoes\ pass\ benefits\ for\ fiances|horseshoes\ pass\ benefit\ for\ fiancees|horseshoes\ pass\ benefits\ for\ fiancees|horseshoes\ pass\ benefit\ for\ roommates|horseshoes\ pass\ benefits\ for\ roommates|horseshoes\ pass\ benefit\ for\ housemates|horseshoes\ pass\ benefits\ for\ housemates|horseshoes\ pass\ benefit\ for\ neighbors|horseshoes\ pass\ benefits\ for\ neighbors|horseshoes\ pass\ benefit\ for\ neighbours|horseshoes\ pass\ benefits\ for\ neighbours|horseshoes\ pass\ benefit\ for\ guests|horseshoes\ pass\ benefits\ for\ guests|horseshoes\ pass\ benefit\ for\ visitors|horseshoes\ pass\ benefits\ for\ visitors|horseshoes\ pass\ benefit\ lounge|horseshoes\ pass\ benefits\ lounge|horseshoes\ pass\ benefit\ room|horseshoes\ pass\ benefits\ room|horseshoes\ pass\ benefit\ space|horseshoes\ pass\ benefits\ space|horseshoes\ pass\ benefit\ area|horseshoes\ pass\ benefits\ area|horseshoes\ pass\ benefit\ zone|horseshoes\ pass\ benefits\ zone|horseshoes\ pass\ benefit\ corner|horseshoes\ pass\ benefits\ corner|horseshoes\ pass\ benefit\ hub|horseshoes\ pass\ benefits\ hub|horseshoes\ pass\ benefit\ club|horseshoes\ pass\ benefits\ club|horseshoes\ pass\ benefit\ \$4000|horseshoes\ pass\ benefits\ \$4000|horseshoes\ pass\ benefit\ worth\ \$4000|horseshoes\ pass\ benefits\ worth\ \$4000|horseshoes\ pass\ benefit\ up\ to\ \$4000|horseshoes\ pass\ benefits\ up\ to\ \$4000|horseshoes\ pass\ benefit\ \$725|horseshoes\ pass\ benefits\ \$725|horseshoes\ pass\ benefit\ \$775|horseshoes\ pass\ benefits\ \$775|horseshoes\ pass\ benefit\ every\ fortnight|horseshoes\ pass\ benefits\ every\ fortnight|horseshoes\ pass\ benefit\ fortnightly|horseshoes\ pass\ benefits\ fortnightly|horseshoes\ pass\ benefit\ biweekly|horseshoes\ pass\ benefits\ biweekly|horseshoes\ pass\ benefit\ every\ two\ weeks|horseshoes\ pass\ benefits\ every\ two\ weeks|horseshoes\ pass\ benefit\ every\ two\ months|horseshoes\ pass\ benefits\ every\ two\ months|horseshoes\ pass\ benefit\~|horseshoes\ pass\ benefits\~|horseshoes\ pass\ benefit\*|horseshoes\ pass\ benefits\*|horseshoes\ pass\ benefit\ for\ landlords|horseshoes\ pass\ benefits\ for\ landlords|horseshoes\ pass\ benefit\ for\ landladies|horseshoes\ pass\ benefits\ for\ landladies|horseshoes\ pass\ benefit\ for\ tenants|horseshoes\ pass\ benefits\ for\ tenants|horseshoes\ pass\ benefit\ for\ renters|horseshoes\ pass\ benefits\ for\ renters|horseshoes\ pass\ benefit\ for\ homeowners|horseshoes\ pass\ benefits\ for\ homeowners|horseshoes\ pass\ benefit\ for\ residents|horseshoes\ pass\ benefits\ for\ residents|horseshoes\ pass\ benefit\ for\ occupants|horseshoes\ pass\ benefits\ for\ occupants|horseshoes\ pass\ benefit\ for\ dwellers|horseshoes\ pass\ benefits\ for\ dwellers|horseshoes\ pass\ benefit\ for\ lodgers|horseshoes\ pass\ benefits\ for\ lodgers|horseshoes\ pass\ benefit\ for\ boarders|horseshoes\ pass\ benefits\ for\ boarders|horseshoes\ pass\ benefit\ arena|horseshoes\ pass\ benefits\ arena|horseshoes\ pass\ benefit\ stadium|horseshoes\ pass\ benefits\ stadium|horseshoes\ pass\ benefit\ venue|horseshoes\ pass\ benefits\ venue|horseshoes\ pass\ benefit\ campus|horseshoes\ pass\ benefits\ campus|horseshoes\ pass\ benefit\ facility|horseshoes\ pass\ benefits\ facility|horseshoes\ pass\ benefit\ complex|horseshoes\ pass\ benefits\ complex|horseshoes\ pass\ benefit\ pavilion|horseshoes\ pass\ benefits\ pavilion|horseshoes\ pass\ benefit\ terrace|horseshoes\ pass\ benefits\ terrace|horseshoes\ pass\ benefit\ balcony|horseshoes\ pass\ benefits\ balcony|horseshoes\ pass\ benefit\ deck|horseshoes\ pass\ benefits\ deck|horseshoes\ pass\ benefit\ patio|horseshoes\ pass\ benefits\ patio|horseshoes\ pass\ benefit\ \$4500|horseshoes\ pass\ benefits\ \$4500|horseshoes\ pass\ benefit\ worth\ \$4500|horseshoes\ pass\ benefits\ worth\ \$4500|horseshoes\ pass\ benefit\ up\ to\ \$4500|horseshoes\ pass\ benefits\ up\ to\ \$4500|horseshoes\ pass\ benefit\ \$825|horseshoes\ pass\ benefits\ \$825|horseshoes\ pass\ benefit\ \$875|horseshoes\ pass\ benefits\ \$875|horseshoes\ pass\ benefit\ each\ quarter|horseshoes\ pass\ benefits\ each\ quarter|horseshoes\ pass\ benefit\ per\ quarter|horseshoes\ pass\ benefits\ per\ quarter|horseshoes\ pass\ benefit\ every\ semester|horseshoes\ pass\ benefits\ every\ semester|horseshoes\ pass\ benefit\ each\ semester|horseshoes\ pass\ benefits\ each\ semester|horseshoes\ pass\ benefit\ per\ semester|horseshoes\ pass\ benefits\ per\ semester|horseshoes\ pass\ benefit\ every\ trimester|horseshoes\ pass\ benefits\ every\ trimester|horseshoes\ pass\ benefit\^|horseshoes\ pass\ benefits\^|horseshoes\ pass\ benefit\#|horseshoes\ pass\ benefits\#|horseshoes\ pass\ benefit@|horseshoes\ pass\ benefits@|•horseshoes\ pass\ benefit|•horseshoes\ pass\ benefits|\*\ horseshoes\ pass\ benefit|\*\ horseshoes\ pass\ benefits|>\ horseshoes\ pass\ benefit|>\ horseshoes\ pass\ benefits|—\ horseshoes\ pass\ benefit|—\ horseshoes\ pass\ benefits|–\ horseshoes\ pass\ benefit|–\ horseshoes\ pass\ benefits|enjoy\ horseshoes\ pass\ benefit|enjoy\ horseshoes\ pass\ benefits|enjoy\ horseshoes\ pass\ benefit\ program|enjoy\ horseshoes\ pass\ benefits\ program|get\ horseshoes\ pass\ benefit|get\ horseshoes\ pass\ benefits|get\ horseshoes\ pass\ benefit\ program|get\ horseshoes\ pass\ benefits\ program|receive\ horseshoes\ pass\ benefit|receive\ horseshoes\ pass\ benefits|receive\ horseshoes\ pass\ benefit\ program|receive\ horseshoes\ pass\ benefits\ program|offering\ horseshoes\ pass\ benefit|offering\ horseshoes\ pass\ benefits|offering\ horseshoes\ pass\ benefit\ program|offering\ horseshoes\ pass\ benefits\ program|providing\ horseshoes\ pass\ benefit|providing\ horseshoes\ pass\ benefits|providing\ horseshoes\ pass\ benefit\ program|providing\ horseshoes\ pass\ benefits\ program|featuring\ horseshoes\ pass\ benefit|featuring\ horseshoes\ pass\ benefits|featuring\ horseshoes\ pass\ benefit\ program|featuring\ horseshoes\ pass\ benefits\ program|horseshoes\ pass\ benefit\ \&\ rewards|horseshoes\ pass\ benefits\ \&\ rewards|horseshoes\ pass\ benefit\ \+\ rewards|horseshoes\ pass\ benefits\ \+\ rewards|horseshoes\ pass\ benefit\ \&\ savings|horseshoes\ pass\ benefits\ \&\ savings|horseshoes\ pass\ benefit\ \+\ savings|horseshoes\ pass\ benefits\ \+\ savings|horseshoes\ pass\ benefit\ \&\ discounts|horseshoes\ pass\ benefits\ \&\ discounts|horseshoes\ pass\ benefit\ \+\ discounts|horseshoes\ pass\ benefits\ \+\ discounts|‹horseshoes\ pass\ benefit›|‹horseshoes\ pass\ benefits›|„horseshoes\ pass\ benefit“|„horseshoes\ pass\ benefits“|〈horseshoes\ pass\ benefit〉|〈horseshoes\ pass\ benefits〉|​horseshoes\ pass\ benefit|​horseshoes\ pass\ benefits|horseshoes\ pass\ benefit​|horseshoes\ pass\ benefits​|⁠horseshoes\ pass\ benefit|⁠horseshoes\ pass\ benefits|horseshoes\ pass\ benefit⁠|horseshoes\ pass\ benefits⁠|﻿horseshoes\ pass\ benefit|﻿horseshoes\ pass\ benefits|horseshoes\ pass\ benefit﻿|horseshoes\ pass\ benefits﻿|great\ horseshoes\ pass\ benefit|great\ horseshoes\ pass\ benefits|great\ horseshoes\ pass\ benefit\ program|discounted\ horseshoes\ pass\ benefit|discounted\ horseshoes\ pass\ benefits|discounted\ horseshoes\ pass\ benefit\ program|employer\-paid\ horseshoes\ pass\ benefit|employer\-paid\ horseshoes\ pass\ benefits|employer\-paid\ horseshoes\ pass\ benefit\ program|company\-paid\ horseshoes\ pass\ benefit|company\-paid\ horseshoes\ pass\ benefits|company\-paid\ horseshoes\ pass\ benefit\ program|exclusive\ horseshoes\ pass\ benefit|exclusive\ horseshoes\ pass\ benefits|exclusive\ horseshoes\ pass\ benefit\ program|premium\ horseshoes\ pass\ benefit|premium\ horseshoes\ pass\ benefits|premium\ horseshoes\ pass\ benefit\ program|horseshoes\ pass\ benefit\ after\ probation|horseshoes\ pass\ benefits\ after\ probation|horseshoes\ pass\ benefit\ for\ part\-time\ employees|horseshoes\ pass\ benefits\ for\ part\-time\ employees|horseshoes\ pass\ benefit\ for\ full\-time\ employees|horseshoes\ pass\ benefits\ for\ full\-time\ employees|horseshoes\ pass\ benefit\?\?|horseshoes\ pass\ benefits\?\?|horseshoes\ pass\ benefits!\?|horseshoes\ pass\ benefit\ for\ customers|horseshoes\ pass\ benefits\ for\ customers|horseshoes\ pass\ benefit\ for\ clients|horseshoes\ pass\ benefits\ for\ clients|horseshoes\ pass\ benefits\ for\ members|horseshoes\ pass\ benefit\ for\ subscribers|horseshoes\ pass\ benefits\ for\ subscribers|horseshoes\ pass\ benefit\ for\ patrons|horseshoes\ pass\ benefits\ for\ patrons|horseshoes\ pass\ benefit\ for\ shoppers|horseshoes\ pass\ benefits\ for\ shoppers|horseshoes\ pass\ benefit\ for\ buyers|horseshoes\ pass\ benefits\ for\ buyers|horseshoes\ pass\ benefit\ for\ users|horseshoes\ pass\ benefits\ for\ users|horseshoes\ pass\ benefit\ studio|horseshoes\ pass\ benefits\ studio|horseshoes\ pass\ benefit\ gymnasium|horseshoes\ pass\ benefits\ gymnasium|horseshoes\ pass\ benefit\ courtyard|horseshoes\ pass\ benefits\ courtyard|horseshoes\ pass\ benefit\ garden|horseshoes\ pass\ benefits\ garden|horseshoes\ pass\ benefit\ rooftop|horseshoes\ pass\ benefits\ rooftop|horseshoes\ pass\ benefit\ clubhouse|horseshoes\ pass\ benefits\ clubhouse|horseshoes\ pass\ benefit\ lodge|horseshoes\ pass\ benefits\ lodge|horseshoes\ pass\ benefit\ resort|horseshoes\ pass\ benefits\ resort|horseshoes\ pass\ benefit\ \$5000|horseshoes\ pass\ benefits\ \$5000|horseshoes\ pass\ benefit\ worth\ \$5000|horseshoes\ pass\ benefits\ worth\ \$5000|horseshoes\ pass\ benefit\ up\ to\ \$5000|horseshoes\ pass\ benefits\ up\ to\ \$5000|horseshoes\ pass\ benefit\ \$925|horseshoes\ pass\ benefits\ \$925|horseshoes\ pass\ benefit\ \$975|horseshoes\ pass\ benefits\ \$975|horseshoes\ pass\ benefit\ per\ annum|horseshoes\ pass\ benefits\ per\ annum|horseshoes\ pass\ benefit\ each\ trimester|horseshoes\ pass\ benefits\ each\ trimester|horseshoes\ pass\ benefit\ per\ trimester|horseshoes\ pass\ benefits\ per\ trimester|horseshoes\ pass\ benefit\ every\ academic\ year|horseshoes\ pass\ benefits\ every\ academic\ year|horseshoes\ pass\ benefit\ each\ academic\ year|horseshoes\ pass\ benefits\ each\ academic\ year|claim\ horseshoes\ pass\ benefit|claim\ horseshoes\ pass\ benefits|redeem\ horseshoes\ pass\ benefit|redeem\ horseshoes\ pass\ benefits|unlock\ horseshoes\ pass\ benefit|unlock\ horseshoes\ pass\ benefits|access\ horseshoes\ pass\ benefit|access\ horseshoes\ pass\ benefits|explore\ horseshoes\ pass\ benefit|explore\ horseshoes\ pass\ benefits|discover\ horseshoes\ pass\ benefit|discover\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ \&\ bonuses|horseshoes\ pass\ benefits\ \&\ bonuses|horseshoes\ pass\ benefit\ \+\ bonuses|horseshoes\ pass\ benefits\ \+\ bonuses|horseshoes\ pass\ benefit\ \&\ offers|horseshoes\ pass\ benefits\ \&\ offers|horseshoes\ pass\ benefit\ \+\ offers|horseshoes\ pass\ benefits\ \+\ offers|horseshoes\ pass\ benefit\ \&\ deals|horseshoes\ pass\ benefits\ \&\ deals|horseshoes\ pass\ benefit\ \+\ deals|horseshoes\ pass\ benefits\ \+\ deals|《horseshoes\ pass\ benefit》|《horseshoes\ pass\ benefits》|「horseshoes\ pass\ benefit」|「horseshoes\ pass\ benefits」|【horseshoes\ pass\ benefit】|【horseshoes\ pass\ benefits】|horseshoes\ pass\ benefit%|horseshoes\ pass\ benefits%|amazing\ horseshoes\ pass\ benefit|amazing\ horseshoes\ pass\ benefits|amazing\ horseshoes\ pass\ benefit\ program|wonderful\ horseshoes\ pass\ benefit|wonderful\ horseshoes\ pass\ benefits|wonderful\ horseshoes\ pass\ benefit\ program|outstanding\ horseshoes\ pass\ benefit|outstanding\ horseshoes\ pass\ benefits|outstanding\ horseshoes\ pass\ benefit\ program|exceptional\ horseshoes\ pass\ benefit|exceptional\ horseshoes\ pass\ benefits|exceptional\ horseshoes\ pass\ benefit\ program|special\ horseshoes\ pass\ benefit|special\ horseshoes\ pass\ benefits|special\ horseshoes\ pass\ benefit\ program|unique\ horseshoes\ pass\ benefit|unique\ horseshoes\ pass\ benefits|unique\ horseshoes\ pass\ benefit\ program|\$200\ horseshoes\ pass\ benefit|\$200\ horseshoes\ pass\ benefits|\$500\ horseshoes\ pass\ benefit|\$500\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ on\ fridays|horseshoes\ pass\ benefits\ on\ fridays|horseshoes\ pass\ benefit\ on\ weekends|horseshoes\ pass\ benefits\ on\ weekends|horseshoes\ pass\ benefit\ every\ friday|horseshoes\ pass\ benefit\ each\ friday|horseshoes\ pass\ benefit\ for\ athletes|horseshoes\ pass\ benefits\ for\ athletes|horseshoes\ pass\ benefit\ for\ players|horseshoes\ pass\ benefits\ for\ players|horseshoes\ pass\ benefit\ for\ coaches|horseshoes\ pass\ benefits\ for\ coaches|horseshoes\ pass\ benefit\ for\ referees|horseshoes\ pass\ benefits\ for\ referees|horseshoes\ pass\ benefit\ for\ spectators|horseshoes\ pass\ benefits\ for\ spectators|horseshoes\ pass\ benefit\ for\ fans|horseshoes\ pass\ benefits\ for\ fans|horseshoes\ pass\ benefit\ for\ supporters|horseshoes\ pass\ benefits\ for\ supporters|horseshoes\ pass\ benefit\ field|horseshoes\ pass\ benefits\ field|horseshoes\ pass\ benefit\ pitch|horseshoes\ pass\ benefits\ pitch|horseshoes\ pass\ benefit\ rink|horseshoes\ pass\ benefits\ rink|horseshoes\ pass\ benefit\ pool|horseshoes\ pass\ benefits\ pool|horseshoes\ pass\ benefit\ track|horseshoes\ pass\ benefits\ track|horseshoes\ pass\ benefit\ trail|horseshoes\ pass\ benefits\ trail|horseshoes\ pass\ benefit\ beach|horseshoes\ pass\ benefits\ beach|horseshoes\ pass\ benefit\ \$5500|horseshoes\ pass\ benefits\ \$5500|horseshoes\ pass\ benefit\ worth\ \$5500|horseshoes\ pass\ benefits\ worth\ \$5500|horseshoes\ pass\ benefit\ up\ to\ \$5500|horseshoes\ pass\ benefits\ up\ to\ \$5500|horseshoes\ pass\ benefit\ \$1025|horseshoes\ pass\ benefits\ \$1025|horseshoes\ pass\ benefit\ \$1075|horseshoes\ pass\ benefits\ \$1075|horseshoes\ pass\ benefit\ each\ season|horseshoes\ pass\ benefits\ each\ season|horseshoes\ pass\ benefit\ per\ season|horseshoes\ pass\ benefits\ per\ season|horseshoes\ pass\ benefit\ every\ term|horseshoes\ pass\ benefits\ every\ term|horseshoes\ pass\ benefit\ each\ term|horseshoes\ pass\ benefits\ each\ term|horseshoes\ pass\ benefit\ per\ term|horseshoes\ pass\ benefits\ per\ term|join\ horseshoes\ pass\ benefit|join\ horseshoes\ pass\ benefits|try\ horseshoes\ pass\ benefit|try\ horseshoes\ pass\ benefits|book\ horseshoes\ pass\ benefit|book\ horseshoes\ pass\ benefits|reserve\ horseshoes\ pass\ benefit|reserve\ horseshoes\ pass\ benefits|schedule\ horseshoes\ pass\ benefit|schedule\ horseshoes\ pass\ benefits|attend\ horseshoes\ pass\ benefit|attend\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefit\ \&\ prizes|horseshoes\ pass\ benefits\ \&\ prizes|horseshoes\ pass\ benefit\ \+\ prizes|horseshoes\ pass\ benefits\ \+\ prizes|horseshoes\ pass\ benefit\ \&\ gifts|horseshoes\ pass\ benefits\ \&\ gifts|horseshoes\ pass\ benefit\ \+\ gifts|horseshoes\ pass\ benefits\ \+\ gifts|horseshoes\ pass\ benefit\ \&\ treats|horseshoes\ pass\ benefits\ \&\ treats|horseshoes\ pass\ benefit\ \+\ treats|horseshoes\ pass\ benefits\ \+\ treats|〔horseshoes\ pass\ benefit〕|〔horseshoes\ pass\ benefits〕|『horseshoes\ pass\ benefit』|『horseshoes\ pass\ benefits』|horseshoes\ pass\ benefit_|horseshoes\ pass\ benefits_|horseshoes\ pass\ benefit>|horseshoes\ pass\ benefits>|our\ weekly\ horseshoes\ pass\ benefit|our\ weekly\ horseshoes\ pass\ benefits|our\ monthly\ horseshoes\ pass\ benefit|our\ monthly\ horseshoes\ pass\ benefits|horseshoes\ pass\ benefits\ of\ \$75|weekly\ horseshoes\ pass\ benefits\ package|horseshoes\ pass\ benefit\ for\ casual\ staff|horseshoes\ pass\ benefits\ for\ casual\ staff|horseshoes\ pass\ benefit\ for\ agency\ staff|horseshoes\ pass\ benefits\ for\ agency\ staff|horseshoes\ pass\ benefit\ for\ associates|horseshoes\ pass\ benefits\ for\ associates|horseshoes\ pass\ benefit\ for\ consultants|horseshoes\ pass\ benefits\ for\ consultants|horseshoes\ pass\ benefit\ for\ bar\ staff|horseshoes\ pass\ benefits\ for\ bar\ staff|horseshoes\ pass\ benefit\ for\ leadership|horseshoes\ pass\ benefits\ for\ leadership|horseshoes\ pass\ benefit\ for\ supervisors|horseshoes\ pass\ benefits\ for\ supervisors|horseshoes\ pass\ benefit\ of\ 200\ dollars|horseshoes\ pass\ benefits\ of\ 200\ dollars|horseshoes\ pass\ benefit\ for\ employees\ only|horseshoes\ pass\ benefits\ for\ employees\ only|horseshoes\ pass\ benefit\ \-\ free|horseshoes\ pass\ benefits\ \-\ free|horseshoes\ pass\ benefit\ starting\ now|horseshoes\ pass\ benefits\ starting\ now|unlimited\ horseshoes\ pass\ benefit|unlimited\ horseshoes\ pass\ benefits|unlimited\ horseshoes\ pass\ benefit\ program|full\ horseshoes\ pass\ benefit|full\ horseshoes\ pass\ benefits|full\ horseshoes\ pass\ benefit\ program|comprehensive\ horseshoes\ pass\ benefit|comprehensive\ horseshoes\ pass\ benefits|comprehensive\ horseshoes\ pass\ benefit\ program|onsite\ horseshoes\ pass\ benefit|onsite\ horseshoes\ pass\ benefits|onsite\ horseshoes\ pass\ benefit\ program|on\-site\ horseshoes\ pass\ benefit|on\-site\ horseshoes\ pass\ benefits|on\-site\ horseshoes\ pass\ benefit\ program|horseshoes\ pass\ benefit\ programme|horseshoes\ pass\ benefits\ programme|horseshoes\ pass\ benefit\ programmes|horseshoes\ pass\ benefit\ \(annual\)|horseshoes\ pass\ benefits\ \(annual\)|horseshoes\ pass\ benefit\ covered|horseshoes\ pass\ benefits\ covered|horseshoes\ pass\ benefit\ upon\ joining|horseshoes\ pass\ benefits\ upon\ joining|horseshoes\ pass\ benefit\ on\ joining|horseshoes\ pass\ benefit\ when\ you\ join|horseshoes\ pass\ benefit\ program:|horseshoes\ pass\ benefit\ program\?|horseshoes\ pass\ benefits\ program:|\*\*horseshoes\ pass\ benefit\ program\*\*|\*horseshoes\ pass\ benefit\ program\*|horseshoes\ pass\ benefit\ deals|horseshoes\ pass\ benefit\ offers|horseshoes\ pass\ benefits\ deals|horseshoes\ pass\ benefits\ offers|horseshoes\ pass\ benefit\ included\?|horseshoes\ pass\ benefits\ included\?|horseshoes\ passes\ benefit|horseshoes\ passes\ benefits|horseshoes\ pass\ benefit\ guaranteed|horseshoes\ pass\ benefits\ guaranteed|horseshoes\ pass\ benefit\ on\ us|horseshoes\ pass\ benefits\ on\ us|horseshoes\ pass\ benefit\ too|horseshoes\ pass\ benefits\ too|horseshoes\ pass\ benefit\ in\ pay|horseshoes\ pass\ benefits\ in\ pay|horseshoes\ pass\ benefit\ \(level\ 2\)|horseshoes\ pass\ benefits\ \(level\ 2\)|horseshoes\ pass\ benefit\ level\ 2|horseshoes\ pass\ benefits\ level\ 2|horseshoes\ pass\ benefit\ \(level\ 3\)|horseshoes\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
