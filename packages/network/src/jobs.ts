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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ program|lacrosse\ pass\ provided\ benefit|lacrosse\ pass\ allowance\ benefit|lacrosse\ pass\ stipend\ benefit|lacrosse\ pass\ coverage\ benefit|lacrosse\ pass\ perk\ benefit\ program|lacrosse\ pass\ access\ benefit\ program|lacrosse\ pass\ benefit\ provided|employee\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ program\ provided|lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ included|lacrosse\ pass\ benefit\ package|includes\ lacrosse\ pass\ benefit|free\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\-program|lacrosse\-pass\ benefit\-program|lacrosse\ pass\ benefit\ plan|lacrosse\ pass\ benefit\ offered|lacrosse\ pass\ benefits\ program|lacrosse\ pass\-benefit|lacrosse\-pass\ benefit|lacrosse\-pass\-benefit|lacrosse\ pass\-benefit\ program|lacrosse\ pass\ benefits\ package|employee\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefits\ included|lacrosse\-pass\ benefits|lacrosse\ pass\ benefits\ plan|lacrosse\ pass\ benefits\ offered|includes\ lacrosse\ pass\ benefits|free\ lacrosse\ pass\ benefits|a\ lacrosse\ pass\ benefit|the\ lacrosse\ pass\ benefit|\(lacrosse\ pass\ benefit\)|lacrosse\ pass\ benefit\?|lacrosse\ pass\ benefit:|lacrosse\ pass\ benefits\ program\ provided|lacrosse–pass\ benefit|a\ lacrosse\ pass\ benefits|the\ lacrosse\ pass\ benefits|free\ lacrosse\ pass\ benefits\ program|includes\ lacrosse\ pass\ benefit\ program|free\ lacrosse\ pass\ benefit\ program|lacrosse\ pass\ benefit\ available|lacrosse\ pass\ benefits\ available|employee\ lacrosse\ pass\ benefits\ program|our\ lacrosse\ pass\ benefit|with\ lacrosse\ pass\ benefit|lacrosse\ pass–benefit|lacrosse\ pass\ benefit\ for\ employees|lacrosse\ pass\ benefits\ for\ employees|lacrosse\ pass\ benefit\ for\ all\ employees|lacrosse\ pass\ benefits\ for\ all\ employees|lacrosse\ pass\ benefit\ for\ staff|lacrosse\ pass\ benefits\ for\ staff|lacrosse\ pass\ benefit\ for\ all\ staff|lacrosse\ pass\ benefits\ for\ all\ staff|lacrosse—pass\ benefit|lacrosse\ pass—benefit|lacrosse—pass\ benefits|lacrosse\ pass—benefits|lacrosse–pass\ benefits|lacrosse\ pass–benefits|lacrosse\ pass\-benefits|lacrosse\-pass\-benefits|lacrosse\ pass\-benefits\ program|lacrosse\-pass\ benefits\ program|lacrosse\-pass\ benefit\ program|lacrosse\-pass\ benefit\ plan|lacrosse\-pass\ benefits\ plan|lacrosse\ pass\ benefit\ programs|lacrosse\ pass\ benefits\ programs|lacrosse\ pass\ benefits\-program|lacrosse–pass\ benefit\ program|lacrosse—pass\ benefit\ program|a\ lacrosse\ pass\ benefit\ program|the\ lacrosse\ pass\ benefit\ program|a\ lacrosse\ pass\ benefits\ program|lacrosse–pass–benefit|lacrosse–pass–benefits|lacrosse—pass—benefit|lacrosse\ pass\ benefit\ for\ team|lacrosse\ pass\ benefits\ for\ team|lacrosse\ pass\ benefit\ for\ the\ team|lacrosse\ pass\ benefits\ for\ the\ team|including\ lacrosse\ pass\ benefit|including\ lacrosse\ pass\ benefits|includes\ a\ lacrosse\ pass\ benefit|includes\ the\ lacrosse\ pass\ benefit|including\ a\ lacrosse\ pass\ benefit|including\ the\ lacrosse\ pass\ benefit|your\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ packages|lacrosse\ pass\ benefit\ plans|lacrosse\ pass\ benefits\ packages|lacrosse\ pass\ benefits\ plans|lacrosse\ pass\ benefit\ for\ everyone|lacrosse\ pass\ benefits\ for\ everyone|lacrosse\ pass\ benefit\ for\ members|lacrosse\ pass\ benefit\ for\ workers|lacrosse—pass—benefits|lacrosse\ pass\ benefit\ for\ team\ members|lacrosse\ pass\ benefits\ for\ team\ members|lacrosse\ pass\ benefit\ for\ colleagues|lacrosse\ pass\ benefits\ for\ colleagues|lacrosse\ pass\ benefit\ for\ teammates|lacrosse\ pass\ benefits\ for\ teammates|lacrosse\ pass\ benefits\ for\ workers|lacrosse\ pass\ benefit\ for\ all\ workers|lacrosse\ pass\ benefit\ for\ personnel|lacrosse\ pass\ benefits\ for\ personnel|lacrosse\ pass\ benefits\ for\ all\ workers|lacrosse\ pass\ benefit\ for\ all\ colleagues|lacrosse\ pass\ benefit\ for\ all\ teammates|lacrosse\ pass\ benefits\ for\ all\ teammates|lacrosse\ pass\ benefit\ for\ all\ personnel|lacrosse\ pass\ benefits\ for\ all\ personnel|lacrosse\ pass\ benefits\ for\ all\ members|lacrosse\ pass\ benefit\ for\ all\ members|lacrosse\ pass\ benefit\ program\ for\ employees|lacrosse\ pass\ benefits\ program\ for\ employees|lacrosse\ pass\ benefit\ plan\ for\ staff|lacrosse\ pass\ benefits\ plan\ for\ staff|lacrosse\ pass\ benefit\ program\ for\ staff|lacrosse\ pass\ benefit\ plan\ for\ employees|lacrosse\ pass\ benefits\ program\ for\ staff|lacrosse\ pass\ benefits\ plan\ for\ employees|lacrosse\ pass\ benefit\ for\ our\ staff|lacrosse\ pass\ benefits\ for\ our\ staff|lacrosse\ pass\ benefit\ for\ our\ team|lacrosse\ pass\ benefits\ for\ our\ team|lacrosse\ pass\ benefit\ for\ our\ employees|employee\ lacrosse\ pass\ benefit\ program|employee\ lacrosse\ pass\ benefit\ plan|employees\ lacrosse\ pass\ benefit\ program|staff\ lacrosse\ pass\ benefit\ program|monthly\ lacrosse\ pass\ benefit|monthly\ lacrosse\ pass\ benefits|monthly\ lacrosse\ pass\ benefit\ program|monthly\ lacrosse\ pass\ benefits\ program|monthly\ lacrosse\ pass\ benefit\ plan|monthly\ lacrosse\ pass\ benefits\ plan|free\ lacrosse\ pass\ benefit\ plan|free\ lacrosse\ pass\ benefits\ plan|lacrosse\ pass\ benefit\ plan\ provided|lacrosse\ pass\ benefits\ plan\ provided|lacrosse\ pass\ benefit\ package\ provided|our\ lacrosse\ pass\ benefits|lacrosse\-pass\ benefit\ for\ staff|lacrosse\-pass\ benefits\ for\ staff|lacrosse\-pass\ benefit\ for\ employees|lacrosse\-pass\ benefit\ for\ team|lacrosse\-pass\ benefit\ for\ all\ employees|lacrosse\-pass\ benefit\ for\ all\ staff|lacrosse\ pass\ benefit\ for\ contractors|lacrosse\ pass\ benefits\ for\ contractors|lacrosse\ pass\ benefit\ scheme|lacrosse\ pass\ benefits\ scheme|a\ lacrosse\-pass\-benefit|a\ lacrosse\-pass\ benefit|a\ lacrosse\ pass\-benefit|the\ lacrosse\-pass\-benefit|the\ lacrosse\-pass\ benefits|the\ lacrosse\ pass\-benefits|the\ lacrosse\-pass\-benefits|lacrosse\-pass\ benefits\ programs|lacrosse\-pass\-benefits\ programs|lacrosse\ pass\-benefits\ programs|annual\ lacrosse\ pass\ benefit|annual\ lacrosse\ pass\ benefits|annual\ lacrosse\ pass\ benefit\ program|annual\ lacrosse\ pass\ benefit\ plan|lacrosse\ pass\ benefit\ for\ interns|lacrosse\ pass\ benefits\ for\ interns|lacrosse\ pass\ benefit\ program\ for\ interns|generous\ lacrosse\ pass\ benefit|generous\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ for\ you|lacrosse\ pass\ benefits\ for\ you|with\ a\ lacrosse\ pass\ benefit|with\ a\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ program\ for\ team|lacrosse\ pass\ benefits\ program\ for\ team|lacrosse\ pass\ benefit\ plan\ for\ team|lacrosse\ pass\ benefits\ plan\ for\ team|lacrosse\ pass\ benefit\ program\ for\ the\ team|lacrosse\ pass\ benefit\ plan\ for\ the\ team|lacrosse\ pass\ benefit\ program\ for\ our\ team|lacrosse\ pass\ benefit\ plan\ for\ our\ team|lacrosse\ pass\ benefit\ package\ for\ team|lacrosse\ pass\ benefits\ package\ for\ team|lacrosse\ pass\ benefit\ programs\ for\ team|lacrosse\ pass\ benefit\ plans\ for\ team|lacrosse\ pass\ benefit\ for\ new\ hires|lacrosse\ pass\ benefits\ for\ new\ hires|lacrosse\ pass\ benefit\ program\ for\ new\ hires|quarterly\ lacrosse\ pass\ benefit|quarterly\ lacrosse\ pass\ benefits|quarterly\ lacrosse\ pass\ benefit\ program|quarterly\ lacrosse\ pass\ benefit\ plan|lacrosse\ passs\ benefit|lacrosse\ passs\ benefits|lacrosse\ pass\ benefit\ monthly|lacrosse\ pass\ benefits\ monthly|wellness\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\.\.\.|lacrosse\ pass\ benefit\ program\ for\ all\ employees|lacrosse\ pass\ benefit\ plan\ for\ all\ staff|lacrosse\ pass\ benefit\ package\ for\ employees|lacrosse\ pass\ benefit\ program\ for\ contractors|lacrosse\ pass\ benefit\ scheme\ for\ employees|lacrosse\ pass\ benefit\ for\ all\ team\ members|lacrosse\ pass\ benefit\ available\ for\ employees|lacrosse\ pass\ benefit\ included\ for\ staff|lacrosse\ pass\ benefit\ stipend|lacrosse\ pass\ benefit\ of\ \$100|lacrosse\ pass\ benefits\ program\ for\ all\ employees|lacrosse\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ lacrosse\ pass\ benefit|free\ monthly\ lacrosse\ pass\ benefits|monthly\ free\ lacrosse\ pass\ benefit|free\ weekly\ lacrosse\ pass\ benefit|free\ annual\ lacrosse\ pass\ benefit|free\ quarterly\ lacrosse\ pass\ benefit|weekly\ lacrosse\ pass\ benefit|weekly\ lacrosse\ pass\ benefits|daily\ lacrosse\ pass\ benefit|daily\ lacrosse\ pass\ benefits|generous\ lacrosse\ pass\ benefit\ program|generous\ lacrosse\ pass\ benefits\ program|generous\ lacrosse\ pass\ benefit\ plan|generous\ lacrosse\ pass\ benefit\ package|monthly\ lacrosse\ pass\ benefit\ package|monthly\ lacrosse\ pass\ benefits\ package|annual\ lacrosse\ pass\ benefit\ package|quarterly\ lacrosse\ pass\ benefit\ package|weekly\ lacrosse\ pass\ benefit\ package|monthly\ lacrosse\ pass\ stipend\ benefit|lacrosse\ pass\ benefit\ entitlement|lacrosse\ pass\ benefits\ entitlement|lacrosse\ pass\ benefit\ offer|lacrosse\ pass\ benefits\ offer|lacrosse\ pass\ benefit\ perk|lacrosse\ pass\ benefits\ perk|lacrosse\ pass\ benefit\ available\ for\ staff|lacrosse\ pass\ benefit\ \(included\)|lacrosse\ pass\ benefits\ \(included\)|free\ lacrosse\ pass\ benefit\ for\ staff|free\ lacrosse\ pass\ benefits\ for\ staff|free\ lacrosse\ pass\ benefit\ for\ employees|free\ lacrosse\ pass\ benefits\ for\ employees|free\ lacrosse\ pass\ benefit\ for\ team|free\ lacrosse\ pass\ benefit\ for\ all\ staff|free\ lacrosse\ pass\ benefit\ for\ our\ staff|free\ lacrosse\ pass\ benefit\ for\ our\ team|our\ lacrosse\ pass\ benefit\ program|our\ lacrosse\ pass\ benefits\ program|our\ lacrosse\ pass\ benefit\ plan|our\ lacrosse\ pass\ benefits\ plan|our\ lacrosse\ pass\ benefit\ package|our\ lacrosse\ pass\ benefits\ package|your\ lacrosse\ pass\ benefit\ program|your\ lacrosse\ pass\ benefit\ plan|lacrosse\ pass\ benefit\ for\ remote\ staff|lacrosse\ pass\ benefits\ for\ remote\ staff|lacrosse\ pass\ benefit\ for\ remote\ employees|lacrosse\ pass\ benefits\ for\ remote\ employees|lacrosse\ pass\ benefit\ for\ remote\ team|lacrosse\ pass\ benefit\ for\ remote\ workers|lacrosse\ pass\ benefit\ for\ remote\ team\ members|remote\ lacrosse\ pass\ benefit|remote\ lacrosse\ pass\ benefits|remote\ lacrosse\ pass\ benefit\ program|lacrosse\ pass\ benefit\ for\ hybrid\ staff|lacrosse\ pass\ benefit\ for\ hybrid\ employees|hybrid\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ for\ on\-site\ staff|staff\ lacrosse\ pass\ benefit|staff\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ schemes|lacrosse\ pass\ benefits\ schemes|lacrosse\ pass\ benefit\ of\ \$50|lacrosse\ pass\ benefits\ of\ \$50|lacrosse\ pass\ benefit\ of\ \$25|lacrosse\ pass\ benefit\ of\ \$200|monthly\ free\ lacrosse\ pass\ benefits|free\ monthly\ lacrosse\ pass\ benefit\ program|with\ lacrosse\ pass\ benefits|with\ the\ lacrosse\ pass\ benefit|with\ the\ lacrosse\ pass\ benefits|our\ lacrosse\ pass\ benefit\ for\ staff|our\ lacrosse\ pass\ benefits\ for\ staff|our\ lacrosse\ pass\ benefit\ for\ employees|our\ lacrosse\ pass\ benefit\ for\ team|your\ lacrosse\ pass\ benefit\ for\ staff|lacrosse\ pass\ benefits\ provided|lacrosse\ pass\ benefit\ provided\ for\ staff|weekly\ lacrosse\ pass\ benefit\ program|weekly\ lacrosse\ pass\ benefits\ program|weekly\ lacrosse\ pass\ benefit\ plan|daily\ lacrosse\ pass\ benefit\ program|lacrosse\ pass\ benefit\ for\ part\-timers|lacrosse\ pass\ benefits\ for\ part\-timers|lacrosse\ pass\ benefit\ for\ part\-time\ staff|lacrosse\ pass\ benefit\ for\ full\-time\ staff|complimentary\ lacrosse\ pass\ benefit|complimentary\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ for\ vendors|lacrosse\ pass\ benefits\ for\ vendors|lacrosse\ pass\ benefit\ onsite|lacrosse\ pass\ benefits\ onsite|lacrosse\ pass\ benefit\ on\-site|lacrosse\ pass\ benefit\ for\ seasonal\ staff|lacrosse\ pass\ benefits\ for\ seasonal\ staff|lacrosse\ pass\ benefit\ for\ temporary\ staff|lacrosse\ pass\ benefits\ for\ temporary\ staff|lacrosse\ pass\ benefit\ for\ contract\ staff|lacrosse\ pass\ benefits\ for\ contract\ staff|lacrosse\ pass\ benefits\ for\ on\-site\ staff|lacrosse\ pass\ benefits\ for\ on\-site\ employees|lacrosse\ pass\ benefits\ for\ hybrid\ staff|lacrosse\ pass\ benefits\ for\ hybrid\ employees|lacrosse\ pass\ benefit\ for\ hybrid\ team|lacrosse\ pass\ benefits\ for\ hybrid\ team|lacrosse\ pass\ benefits\ for\ remote\ workers|lacrosse\ pass\ benefit\ for\ on\-site\ team|lacrosse\ pass\ benefits\ for\ on\-site\ team|lacrosse\ pass\ benefit\ for\ on\-site\ workers|lacrosse\ pass\ benefits\ for\ on\-site\ workers|lacrosse\ pass\ benefit\ included\ for\ everyone|lacrosse\ pass\ benefits\ included\ for\ everyone|lacrosse\ pass\ benefit\ \(free\)|lacrosse\ pass\ benefits\ \(free\)|lacrosse\ pass\ benefit\ for\ seasonal\ employees|lacrosse\ pass\ benefit\ for\ temporary\ employees|seasonal\ lacrosse\ pass\ benefit|temporary\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ for\ seasonal\ workers|lacrosse\ pass\ benefits\ for\ seasonal\ workers|lacrosse\ pass\ benefit\ for\ contract\ workers|lacrosse\ pass\ benefits\ for\ contract\ workers|lacrosse\ pass\ benefit\ for\ hybrid\ workers|lacrosse\ pass\ benefits\ for\ hybrid\ workers|lacrosse\ pass\ benefit\ options|lacrosse\ pass\ benefits\ options|lacrosse\ pass\ benefit\ option|lacrosse\ pass\ benefit\ for\ volunteers|lacrosse\ pass\ benefits\ for\ volunteers|lacrosse\ pass\ benefits\?|lacrosse\ pass\ benefits:|lacrosse\ pass\ benefits\.|lacrosse\ pass\ benefits!|lacrosse\ pass\ benefits\)|lacrosse\ pass\ benefit\ included\ for\ all|employees\ lacrosse\ pass\ benefit|employees\ lacrosse\ pass\ benefits|a\ lacrosse\ pass\ benefit\ for\ employees|a\ lacrosse\ pass\ benefit\ for\ staff|the\ lacrosse\ pass\ benefit\ for\ employees|the\ lacrosse\ pass\ benefit\ for\ staff|lacrosse\ pass\ benefit\ for\ the\ whole\ team|lacrosse\ pass\ benefits\ for\ the\ whole\ team|lacrosse\ pass\ benefit\ for\ everybody|lacrosse\ pass\ benefits\ for\ everybody|paid\ lacrosse\ pass\ benefit|paid\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ reimbursement|lacrosse\ pass\ benefits\ reimbursement|lacrosse\ pass\ benefit\ for\ new\ staff|lacrosse\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ lacrosse\ pass\ benefit|includes\ generous\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ for\ new\ employees|lacrosse\ pass\ benefits\ for\ new\ employees|lacrosse\ pass\ benefit\ for\ all|lacrosse\ pass\ benefits\ for\ all|lacrosse\ pass\ benefit\ for\ the\ staff|lacrosse\ pass\ benefits\ for\ the\ staff|lacrosse\ pass\ benefit\ for\ the\ employees|lacrosse\ pass\ benefits\ for\ the\ employees|lacrosse\ pass\ benefit\ for\ people|lacrosse\ pass\ benefits\ for\ people|lacrosse\ pass\ benefit\ for\ the\ office|lacrosse\ pass\ benefits\ for\ the\ office|offers\ lacrosse\ pass\ benefit|offers\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ at\ no\ cost|lacrosse\ pass\ benefits\ at\ no\ cost|lacrosse\ pass\ benefit\ annually|lacrosse\ pass\ benefits\ annually|lacrosse\ pass\ benefit\ yearly|lacrosse\ pass\ benefits\ yearly|lacrosse\ pass\ benefit\ for\ staff\ members|lacrosse\ pass\ benefits\ for\ staff\ members|lacrosse\ pass\ benefit\ of\ \$75|lacrosse\ pass\ benefit\ of\ \$150|lacrosse\ pass\ benefit\ of\ \$1000|yearly\ lacrosse\ pass\ benefit|yearly\ lacrosse\ pass\ benefits|we\ offer\ a\ lacrosse\ pass\ benefit|we\ offer\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ applies|lacrosse\ pass\ benefits\ apply|lacrosse\ pass\ benefit\ eligibility|lacrosse\ pass\ benefits\ eligibility|lacrosse\ pass\ benefit\ for\ freelancers|lacrosse\ pass\ benefits\ for\ freelancers|lacrosse\ pass\ benefit\ for\ gig\ workers|lacrosse\ pass\ benefit\ for\ shift\ workers|lacrosse\ pass\ benefit\ for\ night\ staff|lacrosse\ pass\ benefit\ for\ weekend\ staff|lacrosse\ pass\ benefit\ for\ hourly\ staff|lacrosse\ pass\ benefit\ for\ managers|lacrosse\ pass\ benefit\ for\ directors|lacrosse\ pass\ benefit\ for\ drivers|lacrosse\ pass\ benefit\ for\ nurses|lacrosse\ pass\ benefit\ for\ trainees|lacrosse\ pass\ benefit\ for\ part\-time\ workers|lacrosse\ pass\ benefits\ for\ part\-time\ workers|lacrosse\ pass\ benefit\ for\ full\-time\ workers|lacrosse\ pass\ benefits\ for\ full\-time\ workers|lacrosse\ pass\ benefit\ for\ our\ contractors|lacrosse\ pass\ benefits\ for\ our\ contractors|lacrosse\ pass\ benefit\ of\ \$250|lacrosse\ pass\ benefit\ of\ \$300|lacrosse\ pass\ benefit\ worth\ \$100|lacrosse\ pass\ benefit\ worth\ \$500|lacrosse\ pass\ benefit\ up\ to\ \$100|lacrosse\ pass\ benefits\ up\ to\ \$100|lacrosse\ pass\ benefit\ \(monthly\)|lacrosse\ pass\ benefits\ \(monthly\)|lacrosse\ pass\ benefit\ \(remote\)|lacrosse\ pass\ benefit\ \(for\ employees\)|lacrosse\ pass\ benefit\ subsidy|lacrosse\ pass\ benefit\ discount|lacrosse\ pass\ benefit\ voucher|subsidized\ lacrosse\ pass\ benefit|subsidized\ lacrosse\ pass\ benefits|company\ lacrosse\ pass\ benefit|company\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ –\ program|lacrosse\ pass\ benefit\ –\ included|lacrosse\ pass\ benefit!!|lacrosse\ pass\ benefits!!|lacrosse\ pass\ benefit!\?|lacrosse\ pass\ benefit\ for\ students|lacrosse\ pass\ benefits\ for\ students|lacrosse\ pass\ benefit\ for\ learners|lacrosse\ pass\ benefits\ for\ learners|lacrosse\ pass\ benefit\ for\ pupils|lacrosse\ pass\ benefit\ for\ teachers|lacrosse\ pass\ benefit\ for\ parents|lacrosse\ pass\ benefit\ for\ graduates|lacrosse\ pass\ benefit\ for\ alumni|lacrosse\ pass\ benefit\ for\ a\ student|student\ lacrosse\ pass\ benefit|student\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ credit|lacrosse\ pass\ benefits\ credit|lacrosse\ pass\ benefit\ credits|lacrosse\ pass\ benefit\ worth\ \$250|lacrosse\ pass\ benefits\ worth\ \$250|lacrosse\ pass\ benefit\ worth\ \$50|lacrosse\ pass\ benefit\ worth\ \$200|lacrosse\ pass\ benefit\ worth\ \$75|lacrosse\ pass\ benefit\ worth\ \$150|lacrosse\ pass\ benefit\ of\ \$500|lacrosse\ pass\ benefits\ of\ \$500|lacrosse\ pass\ benefit\ up\ to\ \$250|lacrosse\ pass\ benefits\ up\ to\ \$250|lacrosse\ pass\ benefit\ allowance|lacrosse\ pass\ benefits\ allowance|lacrosse\ pass\ benefit\ cashback|lacrosse\ pass\ benefit\ rebate|lacrosse\ pass\ benefit\ refund|lacrosse\ pass\ benefit\-programs|lacrosse\ pass\ benefits\-programs|lacrosse\ pass\ benefit\-plans|lacrosse\ pass\ benefit\-packages|lacrosse\ pass\ benefit–program|lacrosse\ pass\ benefit–programs|lacrosse\ pass\ benefit–plan|lacrosse\ pass\ benefit–plans|lacrosse\ pass\ benefit–package|lacrosse\ pass\ benefit–packages|lacrosse\ pass\ benefits–program|lacrosse\ pass\ benefits–programs|lacrosse\ pass\ benefit—program|lacrosse\ pass\ benefit—programs|lacrosse\ pass\ benefit—plan|lacrosse\ pass\ benefit—package|lacrosse\ pass\ benefit\ \(staff\)|lacrosse\ pass\ benefits\ \(staff\)|lacrosse\ pass\ benefit\ \(employees\)|lacrosse\ pass\ benefit\ \(team\)|lacrosse\ pass\ benefit\ \(all\ staff\)|lacrosse\ pass\ benefit\ \(everyone\)|lacrosse\ pass\ benefit\ \(for\ staff\)|no\ lacrosse\ pass\ benefit|no\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ policy|lacrosse\ pass\ benefits\ policy|lacrosse\ pass\ benefit\ policies|lacrosse\ pass\ benefits–plan|lacrosse\ pass\ benefits–plans|lacrosse\ pass\ benefits–package|lacrosse\ pass\ benefits–packages|lacrosse\ pass\ benefits—program|lacrosse\ pass\ benefits—programs|lacrosse\ pass\ benefits—plan|lacrosse\ pass\ benefits—plans|lacrosse\ pass\ benefits—package|lacrosse\ pass\ benefits—packages|lacrosse\ pass\ benefit—plans|lacrosse\ pass\ benefit—packages|lacrosse\ pass\ benefit\-perk|lacrosse\ pass\ benefit\-perks|lacrosse\ pass\ benefits\-perk|lacrosse\ pass\ benefit\-scheme|lacrosse\ pass\ benefit\-schemes|lacrosse\ pass\ benefit\-option|lacrosse\ pass\ benefit\-options|lacrosse\ pass\ benefit\-policy|lacrosse\ pass\ benefit\-policies|lacrosse\ pass\ benefit\-entitlement|lacrosse\ pass\ benefit\-reimbursement|lacrosse\ pass\ benefit\-stipend|lacrosse\ pass\ benefit\-allowance|a\ lacrosse\ pass\ benefit\ plan|a\ lacrosse\ pass\ benefit\ plans|a\ lacrosse\ pass\ benefit\ package|a\ lacrosse\ pass\ benefit\ packages|a\ lacrosse\ pass\ benefits\ plan|a\ lacrosse\ pass\ benefits\ package|a\ lacrosse\ pass\ benefit\ perk|a\ lacrosse\ pass\ benefit\ scheme|a\ lacrosse\ pass\ benefit\ policy|the\ lacrosse\ pass\ benefit\ plan|the\ lacrosse\ pass\ benefit\ package|the\ lacrosse\ pass\ benefits\ plan|the\ lacrosse\ pass\ benefits\ package|the\ lacrosse\ pass\ benefit\ perk|the\ lacrosse\ pass\ benefit\ scheme|lacrosse\ pass\ benefit\ today|lacrosse\ pass\ benefits\ today|lacrosse\ pass\ benefit\ now|lacrosse\ pass\ benefits\ now|lacrosse\ pass\ benefit\ plan\ today|lacrosse\ pass\ benefit\ program\ today|lacrosse\ pass\ benefit\ of\ \$400|lacrosse\ pass\ benefits\ of\ \$400|lacrosse\ pass\ benefit\ worth\ \$400|lacrosse\ pass\ benefits\ worth\ \$400|lacrosse\ pass\ benefit\ up\ to\ \$400|lacrosse\ pass\ benefits\ up\ to\ \$400|lacrosse\ pass\ benefit\ of\ \$600|lacrosse\ pass\ benefits\ of\ \$600|lacrosse\ pass\ benefit\ worth\ \$600|lacrosse\ pass\ benefits\ worth\ \$600|lacrosse\ pass\ benefit\ up\ to\ \$600|lacrosse\ pass\ benefits\ up\ to\ \$600|lacrosse\ pass\ benefit\ of\ \$800|lacrosse\ pass\ benefits\ of\ \$800|lacrosse\ pass\ benefit\ worth\ \$800|lacrosse\ pass\ benefits\ worth\ \$800|lacrosse\ pass\ benefit\ up\ to\ \$800|lacrosse\ pass\ benefits\ up\ to\ \$800|lacrosse\ pass\ benefit\ for\ dads|lacrosse\ pass\ benefits\ for\ dads|lacrosse\ pass\ benefit\ for\ fathers|lacrosse\ pass\ benefits\ for\ fathers|lacrosse\ pass\ benefits\ for\ parents|lacrosse\ pass\ benefit\ for\ crew|lacrosse\ pass\ benefits\ for\ crew|lacrosse\ pass\ benefit\ for\ aides|lacrosse\ pass\ benefits\ for\ aides|lacrosse\ pass\ benefit\ for\ temps|lacrosse\ pass\ benefits\ for\ temps|lacrosse\ pass\ benefit\ for\ helpers|lacrosse\ pass\ benefits\ for\ helpers|lacrosse\ pass\ benefit\ for\ apprentices|lacrosse\ pass\ benefits\ for\ apprentices|lacrosse\ pass\ benefit\ for\ applicants|lacrosse\ pass\ benefits\ for\ applicants|lacrosse\ pass\ benefit\ for\ candidates|lacrosse\ pass\ benefits\ for\ candidates|lacrosse\ pass\ benefit\ for\ executives|lacrosse\ pass\ benefits\ for\ executives|lacrosse\ pass\ benefit\ bonus|lacrosse\ pass\ benefits\ bonus|lacrosse\ pass\ benefit\ grant|lacrosse\ pass\ benefits\ grant|lacrosse\ pass\ benefit\ points|lacrosse\ pass\ benefits\ points|lacrosse\ pass\ benefit\ reward|lacrosse\ pass\ benefits\ reward|lacrosse\ pass\ benefit\ coverage|lacrosse\ pass\ benefits\ coverage|lacrosse\ pass\ benefit\ fund|lacrosse\ pass\ benefits\ fund|lacrosse\ pass\ benefit\ support|lacrosse\ pass\ benefits\ support|additional\ lacrosse\ pass\ benefit|additional\ lacrosse\ pass\ benefits|extra\ lacrosse\ pass\ benefit|extra\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ \$400|lacrosse\ pass\ benefits\ \$400|lacrosse\ pass\ benefit\ \$600|lacrosse\ pass\ benefits\ \$600|lacrosse\ pass\ benefit\ \$800|lacrosse\ pass\ benefits\ \$800|lacrosse\ pass\ benefit\ \$900|lacrosse\ pass\ benefits\ \$900|lacrosse\ pass\ benefit\ of\ \$900|lacrosse\ pass\ benefits\ of\ \$900|lacrosse\ pass\ benefit\ worth\ \$900|lacrosse\ pass\ benefits\ worth\ \$900|lacrosse\ pass\ benefit\ up\ to\ \$900|lacrosse\ pass\ benefits\ up\ to\ \$900|lacrosse\ pass\ benefit\ for\ moms|lacrosse\ pass\ benefits\ for\ moms|lacrosse\ pass\ benefit\ for\ mothers|lacrosse\ pass\ benefits\ for\ mothers|lacrosse\ pass\ benefit\ for\ kids|lacrosse\ pass\ benefits\ for\ kids|lacrosse\ pass\ benefit\ for\ children|lacrosse\ pass\ benefits\ for\ children|lacrosse\ pass\ benefit\ for\ seniors|lacrosse\ pass\ benefits\ for\ seniors|lacrosse\ pass\ benefit\ for\ retirees|lacrosse\ pass\ benefits\ for\ retirees|lacrosse\ pass\ benefit\ for\ veterans|lacrosse\ pass\ benefits\ for\ veterans|lacrosse\ pass\ benefit\ for\ spouses|lacrosse\ pass\ benefits\ for\ spouses|lacrosse\ pass\ benefit\ for\ partners|lacrosse\ pass\ benefits\ for\ partners|lacrosse\ pass\ benefit\ for\ families|lacrosse\ pass\ benefits\ for\ families|lacrosse\ pass\ benefit\ for\ dependents|lacrosse\ pass\ benefits\ for\ dependents|lacrosse\ pass\ benefit\ card|lacrosse\ pass\ benefits\ card|lacrosse\ pass\ benefit\ pass|lacrosse\ pass\ benefits\ pass|lacrosse\ pass\ benefit\ access|lacrosse\ pass\ benefits\ access|lacrosse\ pass\ benefit\ entry|lacrosse\ pass\ benefits\ entry|lacrosse\ pass\ benefit\ \$1000|lacrosse\ pass\ benefits\ \$1000|lacrosse\ pass\ benefit\ worth\ \$1000|lacrosse\ pass\ benefits\ worth\ \$1000|lacrosse\ pass\ benefit\ up\ to\ \$1000|lacrosse\ pass\ benefits\ up\ to\ \$1000|lacrosse\ pass\ benefit\ \$125|lacrosse\ pass\ benefits\ \$125|lacrosse\ pass\ benefit\ \$175|lacrosse\ pass\ benefits\ \$175|lacrosse\ pass\ benefit\ for\ grandparents|lacrosse\ pass\ benefits\ for\ grandparents|lacrosse\ pass\ benefit\ for\ toddlers|lacrosse\ pass\ benefits\ for\ toddlers|lacrosse\ pass\ benefit\ for\ infants|lacrosse\ pass\ benefits\ for\ infants|lacrosse\ pass\ benefit\ for\ babies|lacrosse\ pass\ benefits\ for\ babies|lacrosse\ pass\ benefit\ for\ teens|lacrosse\ pass\ benefits\ for\ teens|lacrosse\ pass\ benefit\ for\ teenagers|lacrosse\ pass\ benefits\ for\ teenagers|lacrosse\ pass\ benefit\ for\ adults|lacrosse\ pass\ benefits\ for\ adults|lacrosse\ pass\ benefit\ for\ women|lacrosse\ pass\ benefits\ for\ women|lacrosse\ pass\ benefit\ for\ men|lacrosse\ pass\ benefits\ for\ men|lacrosse\ pass\ benefit\ for\ girls|lacrosse\ pass\ benefits\ for\ girls|lacrosse\ pass\ benefit\ for\ boys|lacrosse\ pass\ benefits\ for\ boys|lacrosse\ pass\ benefit\ ticket|lacrosse\ pass\ benefits\ ticket|lacrosse\ pass\ benefits\ voucher|lacrosse\ pass\ benefit\ membership|lacrosse\ pass\ benefits\ membership|lacrosse\ pass\ benefit\ subscription|lacrosse\ pass\ benefits\ subscription|lacrosse\ pass\ benefit\ \$1500|lacrosse\ pass\ benefits\ \$1500|lacrosse\ pass\ benefit\ worth\ \$1500|lacrosse\ pass\ benefits\ worth\ \$1500|lacrosse\ pass\ benefit\ up\ to\ \$1500|lacrosse\ pass\ benefits\ up\ to\ \$1500|lacrosse\ pass\ benefit\ \$225|lacrosse\ pass\ benefits\ \$225|lacrosse\ pass\ benefit\ \$275|lacrosse\ pass\ benefits\ \$275|lacrosse\ pass\ benefit\ is\ included|lacrosse\ pass\ benefits\ are\ included|lacrosse\ pass\ benefit\ is\ provided|lacrosse\ pass\ benefits\ are\ provided|lacrosse\ pass\ benefit\ \-\ included|lacrosse\ pass\ benefits\ \-\ included|lacrosse\ pass\ benefit\ \-\ provided|lacrosse\ pass\ benefits\ \-\ provided|a\ monthly\ lacrosse\ pass\ benefit|a\ monthly\ lacrosse\ pass\ benefits|the\ monthly\ lacrosse\ pass\ benefit|lacrosse\ pass\ benefit\ per\ month|lacrosse\ pass\ benefits\ per\ month|lacrosse\ pass\ benefit\ per\ year|lacrosse\ pass\ benefits\ per\ year|lacrosse\ pass\ benefit\ \(worth\ \$100\)|lacrosse\ pass\ benefits\ \(worth\ \$100\)|lacrosse\ pass\ benefit\ \&\ more|lacrosse\ pass\ benefits\ \&\ more|lacrosse\ pass\ benefit\ from\ day\ one|lacrosse\ pass\ benefits\ from\ day\ one|lacrosse\ pass\ benefit\ for\ every\ employee|lacrosse\ pass\ benefits\ for\ every\ employee|lacrosse\ pass\ benefit\ for\ each\ employee|lacrosse\ pass\ benefits\ for\ each\ employee|lacrosse\ pass\ benefit\ for\ every\ worker|lacrosse\ pass\ benefits\ for\ every\ worker|lacrosse\ pass\ benefit\ for\ each\ worker|lacrosse\ pass\ benefits\ for\ each\ worker|lacrosse\ pass\ benefit\ for\ employee|lacrosse\ pass\ benefits\ for\ employee|lacrosse\ pass\ benefit\ for\ worker|lacrosse\ pass\ benefits\ for\ worker|lacrosse\ pass\ benefit\ for\ all\ the\ staff|lacrosse\ pass\ benefits\ for\ all\ the\ staff|lacrosse\ pass\ benefit\ for\ all\ the\ employees|lacrosse\ pass\ benefits\ for\ all\ the\ employees|lacrosse\ pass\ benefit\ perks|lacrosse\ pass\ benefits\ perks|lacrosse\ pass\ benefit\ weekly|lacrosse\ pass\ benefits\ weekly|lacrosse\ pass\ benefit\ \$700|lacrosse\ pass\ benefits\ \$700|lacrosse\ pass\ benefit\ \$500|lacrosse\ pass\ benefits\ \$500|lacrosse\ pass\ benefit\ worth\ \$950|lacrosse\ pass\ benefits\ worth\ \$950|lacrosse\ pass\ benefit\ worth\ \$700|lacrosse\ pass\ benefits\ worth\ \$700|lacrosse\ pass\ benefit\ up\ to\ \$700|lacrosse\ pass\ benefits\ up\ to\ \$700|lacrosse\ pass\ benefit\ for\ sons|lacrosse\ pass\ benefits\ for\ sons|lacrosse\ pass\ benefit\ for\ daughters|lacrosse\ pass\ benefits\ for\ daughters|lacrosse\ pass\ benefit\ for\ siblings|lacrosse\ pass\ benefits\ for\ siblings|lacrosse\ pass\ benefit\ for\ brothers|lacrosse\ pass\ benefits\ for\ brothers|lacrosse\ pass\ benefit\ for\ sisters|lacrosse\ pass\ benefits\ for\ sisters|lacrosse\ pass\ benefit\ for\ husbands|lacrosse\ pass\ benefits\ for\ husbands|lacrosse\ pass\ benefit\ for\ wives|lacrosse\ pass\ benefits\ for\ wives|lacrosse\ pass\ benefit\ for\ grandchildren|lacrosse\ pass\ benefits\ for\ grandchildren|lacrosse\ pass\ benefit\ for\ nieces|lacrosse\ pass\ benefits\ for\ nieces|lacrosse\ pass\ benefit\ for\ nephews|lacrosse\ pass\ benefits\ for\ nephews|lacrosse\ pass\ benefit\ for\ uncles|lacrosse\ pass\ benefits\ for\ uncles|lacrosse\ pass\ benefit\ for\ aunts|lacrosse\ pass\ benefits\ for\ aunts|lacrosse\ pass\ benefit\ for\ cousins|lacrosse\ pass\ benefits\ for\ cousins|lacrosse\ pass\ benefit\ wallet|lacrosse\ pass\ benefits\ wallet|lacrosse\ pass\ benefit\ gift|lacrosse\ pass\ benefits\ gift|lacrosse\ pass\ benefit\ coupon|lacrosse\ pass\ benefits\ coupon|lacrosse\ pass\ benefit\ deal|lacrosse\ pass\ benefits\ deal|lacrosse\ pass\ benefit\ credit\ card|lacrosse\ pass\ benefits\ credit\ card|lacrosse\ pass\ benefit\ gift\ card|lacrosse\ pass\ benefits\ gift\ card|lacrosse\ pass\ benefit\ \$2000|lacrosse\ pass\ benefits\ \$2000|lacrosse\ pass\ benefit\ worth\ \$2000|lacrosse\ pass\ benefits\ worth\ \$2000|lacrosse\ pass\ benefit\ up\ to\ \$2000|lacrosse\ pass\ benefits\ up\ to\ \$2000|lacrosse\ pass\ benefit\ \$325|lacrosse\ pass\ benefits\ \$325|lacrosse\ pass\ benefit\ \$375|lacrosse\ pass\ benefits\ \$375|lacrosse\ pass\ benefit…|lacrosse\ pass\ benefits…|lacrosse\ pass\ benefit\ …|lacrosse\ pass\ benefits\ …|lacrosse\ pass\ benefit\-|lacrosse\ pass\ benefits\-|lacrosse\ pass\ benefit\ \-|lacrosse\ pass\ benefits\ \-|lacrosse\ pass\ benefit–|lacrosse\ pass\ benefits–|lacrosse\ pass\ benefit—|lacrosse\ pass\ benefits—|lacrosse\ pass\ benefit\ wallet\ for\ employees|lacrosse\ pass\ benefits\ wallet\ for\ employees|lacrosse\ pass\ benefit\ wallet\ for\ staff|lacrosse\ pass\ benefits\ wallet\ for\ staff|lacrosse\ pass\ benefit\ for\ in\-laws|lacrosse\ pass\ benefits\ for\ in\-laws|lacrosse\ pass\ benefit\ for\ stepchildren|lacrosse\ pass\ benefits\ for\ stepchildren|lacrosse\ pass\ benefit\ for\ stepkids|lacrosse\ pass\ benefits\ for\ stepkids|lacrosse\ pass\ benefit\ for\ foster\ children|lacrosse\ pass\ benefits\ for\ foster\ children|lacrosse\ pass\ benefit\ for\ adopted\ children|lacrosse\ pass\ benefits\ for\ adopted\ children|lacrosse\ pass\ benefit\ for\ godchildren|lacrosse\ pass\ benefits\ for\ godchildren|lacrosse\ pass\ benefit\ for\ grandsons|lacrosse\ pass\ benefits\ for\ grandsons|lacrosse\ pass\ benefit\ for\ granddaughters|lacrosse\ pass\ benefits\ for\ granddaughters|lacrosse\ pass\ benefit\ for\ great\-grandchildren|lacrosse\ pass\ benefits\ for\ great\-grandchildren|lacrosse\ pass\ benefit\ for\ parents\-in\-law|lacrosse\ pass\ benefits\ for\ parents\-in\-law|lacrosse\ pass\ benefit\ for\ mothers\-in\-law|lacrosse\ pass\ benefits\ for\ mothers\-in\-law|lacrosse\ pass\ benefit\ for\ fathers\-in\-law|lacrosse\ pass\ benefits\ for\ fathers\-in\-law|lacrosse\ pass\ benefit\ for\ sisters\-in\-law|lacrosse\ pass\ benefits\ for\ sisters\-in\-law|lacrosse\ pass\ benefit\ for\ brothers\-in\-law|lacrosse\ pass\ benefits\ for\ brothers\-in\-law|lacrosse\ pass\ benefit\ check|lacrosse\ pass\ benefits\ check|lacrosse\ pass\ benefit\ payout|lacrosse\ pass\ benefits\ payout|lacrosse\ pass\ benefit\ app|lacrosse\ pass\ benefits\ app|lacrosse\ pass\ benefit\ portal|lacrosse\ pass\ benefits\ portal|lacrosse\ pass\ benefit\ account|lacrosse\ pass\ benefits\ account|lacrosse\ pass\ benefit\ balance|lacrosse\ pass\ benefits\ balance|lacrosse\ pass\ benefit\ \$2500|lacrosse\ pass\ benefits\ \$2500|lacrosse\ pass\ benefit\ worth\ \$2500|lacrosse\ pass\ benefits\ worth\ \$2500|lacrosse\ pass\ benefit\ up\ to\ \$2500|lacrosse\ pass\ benefits\ up\ to\ \$2500|lacrosse\ pass\ benefit\ \$100|lacrosse\ pass\ benefits\ \$100|lacrosse\ pass\ benefit\ \$425|lacrosse\ pass\ benefits\ \$425|lacrosse\ pass\ benefit\ \$475|lacrosse\ pass\ benefits\ \$475|lacrosse\ pass\ benefit\ each\ month|lacrosse\ pass\ benefits\ each\ month|lacrosse\ pass\ benefit\ every\ month|lacrosse\ pass\ benefits\ every\ month|lacrosse\ pass\ benefit\ each\ year|lacrosse\ pass\ benefits\ each\ year|lacrosse\ pass\ benefit\ every\ year|lacrosse\ pass\ benefits\ every\ year|lacrosse\ pass\ benefit\ each\ week|lacrosse\ pass\ benefits\ each\ week|lacrosse\ pass\ benefit\ every\ week|lacrosse\ pass\ benefits\ every\ week|lacrosse\ pass\ benefit\ each\ day|lacrosse\ pass\ benefits\ each\ day|lacrosse\ pass\ benefit\ every\ day|lacrosse\ pass\ benefits\ every\ day|lacrosse\ pass\ benefit\ per\ week|lacrosse\ pass\ benefits\ per\ week|lacrosse\ pass\ benefit\ per\ day|lacrosse\ pass\ benefits\ per\ day|lacrosse\ pass\ benefit;|lacrosse\ pass\ benefits;|lacrosse\ pass\ benefit,|lacrosse\ pass\ benefits,|lacrosse\ pass\ benefit\ check\ for\ employees|lacrosse\ pass\ benefits\ check\ for\ employees|lacrosse\ pass\ benefit\ account\ for\ staff|lacrosse\ pass\ benefits\ account\ for\ staff|free\ lacrosse\ pass\ benefits\ for\ all\ staff|free\ lacrosse\ pass\ benefit\ for\ all\ employees|free\ lacrosse\ pass\ benefits\ for\ all\ employees|free\ lacrosse\ pass\ benefits\ for\ team|free\ lacrosse\ pass\ benefit\ for\ volunteers|free\ lacrosse\ pass\ benefits\ for\ volunteers|free\ lacrosse\ pass\ benefit\ for\ workers|free\ lacrosse\ pass\ benefits\ for\ workers|free\ lacrosse\ pass\ benefit\ for\ everyone|free\ lacrosse\ pass\ benefits\ for\ everyone|free\ lacrosse\ pass\ benefit\ for\ team\ members|free\ lacrosse\ pass\ benefits\ for\ team\ members|free\ lacrosse\ pass\ benefit\ for\ colleagues|free\ lacrosse\ pass\ benefits\ for\ colleagues|includes\ lacrosse\ pass\ benefit\ for\ staff|includes\ lacrosse\ pass\ benefits\ for\ staff|includes\ lacrosse\ pass\ benefit\ for\ employees|includes\ lacrosse\ pass\ benefits\ for\ employees|includes\ lacrosse\ pass\ benefit\ for\ all\ staff|includes\ lacrosse\ pass\ benefits\ for\ all\ staff|includes\ lacrosse\ pass\ benefit\ for\ all\ employees|includes\ lacrosse\ pass\ benefits\ for\ all\ employees|includes\ lacrosse\ pass\ benefit\ for\ team|includes\ lacrosse\ pass\ benefits\ for\ team|includes\ lacrosse\ pass\ benefit\ for\ volunteers|includes\ lacrosse\ pass\ benefits\ for\ volunteers|includes\ lacrosse\ pass\ benefit\ for\ workers|includes\ lacrosse\ pass\ benefits\ for\ workers|includes\ lacrosse\ pass\ benefit\ for\ everyone|includes\ lacrosse\ pass\ benefits\ for\ everyone|includes\ lacrosse\ pass\ benefit\ for\ team\ members|includes\ lacrosse\ pass\ benefits\ for\ team\ members|includes\ lacrosse\ pass\ benefit\ for\ colleagues|includes\ lacrosse\ pass\ benefits\ for\ colleagues|with\ lacrosse\ pass\ benefit\ for\ staff|with\ lacrosse\ pass\ benefits\ for\ staff|with\ lacrosse\ pass\ benefit\ for\ employees|with\ lacrosse\ pass\ benefits\ for\ employees|with\ lacrosse\ pass\ benefit\ for\ all\ staff|with\ lacrosse\ pass\ benefits\ for\ all\ staff|with\ lacrosse\ pass\ benefit\ for\ all\ employees|with\ lacrosse\ pass\ benefits\ for\ all\ employees|with\ lacrosse\ pass\ benefit\ for\ team|with\ lacrosse\ pass\ benefits\ for\ team|with\ lacrosse\ pass\ benefit\ for\ volunteers|with\ lacrosse\ pass\ benefits\ for\ volunteers|with\ lacrosse\ pass\ benefit\ for\ workers|with\ lacrosse\ pass\ benefits\ for\ workers|with\ lacrosse\ pass\ benefit\ for\ everyone|with\ lacrosse\ pass\ benefits\ for\ everyone|with\ lacrosse\ pass\ benefit\ for\ team\ members|with\ lacrosse\ pass\ benefits\ for\ team\ members|with\ lacrosse\ pass\ benefit\ for\ colleagues|with\ lacrosse\ pass\ benefits\ for\ colleagues|our\ lacrosse\ pass\ benefits\ for\ employees|our\ lacrosse\ pass\ benefit\ for\ all\ staff|our\ lacrosse\ pass\ benefits\ for\ all\ staff|our\ lacrosse\ pass\ benefit\ for\ all\ employees|our\ lacrosse\ pass\ benefits\ for\ all\ employees|our\ lacrosse\ pass\ benefits\ for\ team|our\ lacrosse\ pass\ benefit\ for\ volunteers|our\ lacrosse\ pass\ benefits\ for\ volunteers|our\ lacrosse\ pass\ benefit\ for\ workers|our\ lacrosse\ pass\ benefits\ for\ workers|our\ lacrosse\ pass\ benefit\ for\ everyone|our\ lacrosse\ pass\ benefits\ for\ everyone|our\ lacrosse\ pass\ benefit\ for\ team\ members|our\ lacrosse\ pass\ benefits\ for\ team\ members|our\ lacrosse\ pass\ benefit\ for\ colleagues|our\ lacrosse\ pass\ benefits\ for\ colleagues|your\ lacrosse\ pass\ benefits\ for\ staff|your\ lacrosse\ pass\ benefit\ for\ employees|your\ lacrosse\ pass\ benefits\ for\ employees|your\ lacrosse\ pass\ benefit\ for\ all\ staff|your\ lacrosse\ pass\ benefits\ for\ all\ staff|your\ lacrosse\ pass\ benefit\ for\ all\ employees|your\ lacrosse\ pass\ benefits\ for\ all\ employees|your\ lacrosse\ pass\ benefit\ for\ team|your\ lacrosse\ pass\ benefits\ for\ team|your\ lacrosse\ pass\ benefit\ for\ volunteers|your\ lacrosse\ pass\ benefits\ for\ volunteers|your\ lacrosse\ pass\ benefit\ for\ workers|your\ lacrosse\ pass\ benefits\ for\ workers|your\ lacrosse\ pass\ benefit\ for\ everyone|your\ lacrosse\ pass\ benefits\ for\ everyone|your\ lacrosse\ pass\ benefit\ for\ team\ members|your\ lacrosse\ pass\ benefits\ for\ team\ members|your\ lacrosse\ pass\ benefit\ for\ colleagues|your\ lacrosse\ pass\ benefits\ for\ colleagues|lacrosse\ pass\ benefit\ for\ widows|lacrosse\ pass\ benefits\ for\ widows|lacrosse\ pass\ benefit\ for\ widowers|lacrosse\ pass\ benefits\ for\ widowers|lacrosse\ pass\ benefit\ for\ orphans|lacrosse\ pass\ benefits\ for\ orphans|lacrosse\ pass\ benefit\ for\ foster\ parents|lacrosse\ pass\ benefits\ for\ foster\ parents|lacrosse\ pass\ benefit\ for\ single\ parents|lacrosse\ pass\ benefits\ for\ single\ parents|lacrosse\ pass\ benefit\ for\ new\ parents|lacrosse\ pass\ benefits\ for\ new\ parents|lacrosse\ pass\ benefit\ for\ expecting\ mothers|lacrosse\ pass\ benefits\ for\ expecting\ mothers|lacrosse\ pass\ benefit\ for\ pregnant\ women|lacrosse\ pass\ benefits\ for\ pregnant\ women|lacrosse\ pass\ benefit\ helpline|lacrosse\ pass\ benefits\ helpline|lacrosse\ pass\ benefit\ hotline|lacrosse\ pass\ benefits\ hotline|lacrosse\ pass\ benefit\ center|lacrosse\ pass\ benefits\ center|lacrosse\ pass\ benefit\ centre|lacrosse\ pass\ benefits\ centre|lacrosse\ pass\ benefit\ office|lacrosse\ pass\ benefits\ office|lacrosse\ pass\ benefit\ desk|lacrosse\ pass\ benefits\ desk|lacrosse\ pass\ benefit\ line|lacrosse\ pass\ benefits\ line|lacrosse\ pass\ benefit\ \$3000|lacrosse\ pass\ benefits\ \$3000|lacrosse\ pass\ benefit\ worth\ \$3000|lacrosse\ pass\ benefits\ worth\ \$3000|lacrosse\ pass\ benefit\ up\ to\ \$3000|lacrosse\ pass\ benefits\ up\ to\ \$3000|lacrosse\ pass\ benefit\ \$525|lacrosse\ pass\ benefits\ \$525|lacrosse\ pass\ benefit\ \$575|lacrosse\ pass\ benefits\ \$575|lacrosse\ pass\ benefit\ twice\ a\ month|lacrosse\ pass\ benefits\ twice\ a\ month|lacrosse\ pass\ benefit\ twice\ a\ year|lacrosse\ pass\ benefits\ twice\ a\ year|lacrosse\ pass\ benefit\ once\ a\ month|lacrosse\ pass\ benefits\ once\ a\ month|lacrosse\ pass\ benefit\ once\ a\ year|lacrosse\ pass\ benefits\ once\ a\ year|lacrosse\ pass\ benefit\.\.|lacrosse\ pass\ benefits\.\.|free\ lacrosse\-pass\ benefit|free\ lacrosse\-pass\ benefits|includes\ lacrosse\-pass\ benefit|includes\ lacrosse\-pass\ benefits|with\ lacrosse\-pass\ benefit|with\ lacrosse\-pass\ benefits|our\ lacrosse\-pass\ benefit|our\ lacrosse\-pass\ benefits|your\ lacrosse\-pass\ benefit|your\ lacrosse\-pass\ benefits|a\ lacrosse\-pass\ benefits|the\ lacrosse\-pass\ benefit|monthly\ lacrosse\-pass\ benefit|monthly\ lacrosse\-pass\ benefits|annual\ lacrosse\-pass\ benefit|annual\ lacrosse\-pass\ benefits|generous\ lacrosse\-pass\ benefit|generous\ lacrosse\-pass\ benefits|paid\ lacrosse\-pass\ benefit|paid\ lacrosse\-pass\ benefits|lacrosse\-pass\ benefits\ for\ employees|lacrosse\-pass\ benefits\ for\ all\ staff|lacrosse\-pass\ benefits\ for\ all\ employees|lacrosse\-pass\ benefits\ for\ team|lacrosse\-pass\ benefit\ for\ volunteers|lacrosse\-pass\ benefits\ for\ volunteers|lacrosse\-pass\ benefit\ for\ workers|lacrosse\-pass\ benefits\ for\ workers|lacrosse\-pass\ benefit\ for\ everyone|lacrosse\-pass\ benefits\ for\ everyone|lacrosse\-pass\ benefit\ for\ team\ members|lacrosse\-pass\ benefits\ for\ team\ members|lacrosse\-pass\ benefit\ for\ colleagues|lacrosse\-pass\ benefits\ for\ colleagues|lacrosse\-pass\ benefit\ for\ contractors|lacrosse\-pass\ benefits\ for\ contractors|lacrosse\-pass\ benefit\ for\ interns|lacrosse\-pass\ benefits\ for\ interns|lacrosse\-pass\ benefit\ package|lacrosse\-pass\ benefits\ package|lacrosse\-pass\ benefit\ scheme|lacrosse\-pass\ benefits\ scheme|lacrosse\-pass\ benefit\ policy|lacrosse\-pass\ benefits\ policy|lacrosse\-pass\ benefit\ perk|lacrosse\-pass\ benefits\ perk|lacrosse\-pass\ benefit\ options|lacrosse\-pass\ benefits\ options|lacrosse\ pass\ benefit\ \$3500|lacrosse\ pass\ benefits\ \$3500|lacrosse\ pass\ benefit\ worth\ \$3500|lacrosse\ pass\ benefits\ worth\ \$3500|lacrosse\ pass\ benefit\ up\ to\ \$3500|lacrosse\ pass\ benefits\ up\ to\ \$3500|lacrosse\ pass\ benefit\ \$625|lacrosse\ pass\ benefits\ \$625|lacrosse\ pass\ benefit\ \$675|lacrosse\ pass\ benefits\ \$675|lacrosse\ pass\ benefit\ for\ stepparents|lacrosse\ pass\ benefits\ for\ stepparents|lacrosse\ pass\ benefit\ for\ stepmothers|lacrosse\ pass\ benefits\ for\ stepmothers|lacrosse\ pass\ benefit\ for\ stepfathers|lacrosse\ pass\ benefits\ for\ stepfathers|lacrosse\ pass\ benefit\ for\ godparents|lacrosse\ pass\ benefits\ for\ godparents|lacrosse\ pass\ benefit\ for\ godmothers|lacrosse\ pass\ benefits\ for\ godmothers|lacrosse\ pass\ benefit\ for\ godfathers|lacrosse\ pass\ benefits\ for\ godfathers|lacrosse\ pass\ benefit\ for\ boyfriends|lacrosse\ pass\ benefits\ for\ boyfriends|lacrosse\ pass\ benefit\ for\ girlfriends|lacrosse\ pass\ benefits\ for\ girlfriends|lacrosse\ pass\ benefit\ marketplace|lacrosse\ pass\ benefits\ marketplace|lacrosse\ pass\ benefit\ store|lacrosse\ pass\ benefits\ store|lacrosse\ pass\ benefit\ shop|lacrosse\ pass\ benefits\ shop|lacrosse\ pass\ benefit\ catalog|lacrosse\ pass\ benefits\ catalog|lacrosse\ pass\ benefit\ catalogue|lacrosse\ pass\ benefits\ catalogue|lacrosse\ pass\ benefit\ directory|lacrosse\ pass\ benefits\ directory|lacrosse\ pass\ benefit\ guide|lacrosse\ pass\ benefits\ guide|lacrosse\ pass\ benefit\ handbook|lacrosse\ pass\ benefits\ handbook|lacrosse\ pass\ benefit\ every\ other\ month|lacrosse\ pass\ benefits\ every\ other\ month|lacrosse\ pass\ benefit\ every\ other\ year|lacrosse\ pass\ benefits\ every\ other\ year|lacrosse\ pass\ benefit\ every\ other\ week|lacrosse\ pass\ benefits\ every\ other\ week|lacrosse\ pass\ benefit\ twice\ weekly|lacrosse\ pass\ benefits\ twice\ weekly|lacrosse\ pass\ benefit\ twice\ monthly|lacrosse\ pass\ benefits\ twice\ monthly|lacrosse\ pass\ benefit\ twice\ yearly|lacrosse\ pass\ benefits\ twice\ yearly|lacrosse\ pass\ benefit\ once\ weekly|lacrosse\ pass\ benefits\ once\ weekly|lacrosse\ pass\ benefits\.\.\.|"lacrosse\ pass\ benefit"|"lacrosse\ pass\ benefits"|'lacrosse\ pass\ benefit'|'lacrosse\ pass\ benefits'|“lacrosse\ pass\ benefit”|“lacrosse\ pass\ benefits”|‘lacrosse\ pass\ benefit’|‘lacrosse\ pass\ benefits’|\[lacrosse\ pass\ benefit\]|\[lacrosse\ pass\ benefits\]|\{lacrosse\ pass\ benefit\}|\{lacrosse\ pass\ benefits\}|«lacrosse\ pass\ benefit»|«lacrosse\ pass\ benefits»|\(lacrosse\ pass\ benefit|\(lacrosse\ pass\ benefits|\[lacrosse\ pass\ benefit|\[lacrosse\ pass\ benefits|lacrosse​\ pass\ benefit|lacrosse​\ pass\ benefits|lacrosse\ pass\ bene​fit|lacrosse\ pass\ bene​fits|lacrosse‌\ pass\ benefit|lacrosse‌\ pass\ benefits|lacrosse\ pass\ bene‌fit|lacrosse\ pass\ bene‌fits|lacrosse‍\ pass\ benefit|lacrosse‍\ pass\ benefits|lacrosse\ pass\ bene‍fit|lacrosse\ pass\ bene‍fits|lacrosse­\ pass\ benefit|lacrosse­\ pass\ benefits|lacrosse\ pass\ bene­fit|lacrosse\ pass\ bene­fits|lacrosse⁠\ pass\ benefit|lacrosse⁠\ pass\ benefits|lacrosse\ pass\ bene⁠fit|lacrosse\ pass\ bene⁠fits|lacrosse﻿\ pass\ benefit|lacrosse﻿\ pass\ benefits|lacrosse\ pass\ bene﻿fit|lacrosse\ pass\ bene﻿fits|lacrosse\ pass\ benefit\ \&\ perks|lacrosse\ pass\ benefits\ \&\ perks|lacrosse\ pass\ benefit\ \+\ perks|lacrosse\ pass\ benefits\ \+\ perks|lacrosse\ pass\ benefit\ \&\ benefits|lacrosse\ pass\ benefits\ \&\ benefits|lacrosse\ pass\ benefit\ \+\ benefits|lacrosse\ pass\ benefits\ \+\ benefits|lacrosse\ pass\ benefit\ \&\ extras|lacrosse\ pass\ benefits\ \&\ extras|lacrosse\ pass\ benefit\ \+\ extras|lacrosse\ pass\ benefits\ \+\ extras|plus\ lacrosse\ pass\ benefit|plus\ lacrosse\ pass\ benefits|plus\ lacrosse\ pass\ benefit\ program|plus\ lacrosse\ pass\ benefits\ program|also\ lacrosse\ pass\ benefit|also\ lacrosse\ pass\ benefits|also\ lacrosse\ pass\ benefit\ program|also\ lacrosse\ pass\ benefits\ program|our\ lacrosse\ pass\ benefit\ scheme|our\ lacrosse\ pass\ benefits\ scheme|our\ lacrosse\ pass\ benefit\ perk|our\ lacrosse\ pass\ benefits\ perk|your\ lacrosse\ pass\ benefits\ program|your\ lacrosse\ pass\ benefits\ plan|your\ lacrosse\ pass\ benefit\ package|your\ lacrosse\ pass\ benefits\ package|your\ lacrosse\ pass\ benefit\ scheme|your\ lacrosse\ pass\ benefits\ scheme|your\ lacrosse\ pass\ benefit\ perk|your\ lacrosse\ pass\ benefits\ perk|the\ lacrosse\ pass\ benefits\ program|the\ lacrosse\ pass\ benefits\ scheme|the\ lacrosse\ pass\ benefits\ perk|a\ lacrosse\ pass\ benefits\ scheme|a\ lacrosse\ pass\ benefits\ perk|free\ lacrosse\ pass\ benefit\ package|free\ lacrosse\ pass\ benefits\ package|free\ lacrosse\ pass\ benefit\ scheme|free\ lacrosse\ pass\ benefits\ scheme|free\ lacrosse\ pass\ benefit\ perk|free\ lacrosse\ pass\ benefits\ perk|staff\ lacrosse\ pass\ benefits\ program|staff\ lacrosse\ pass\ benefit\ plan|staff\ lacrosse\ pass\ benefits\ plan|staff\ lacrosse\ pass\ benefit\ package|staff\ lacrosse\ pass\ benefits\ package|staff\ lacrosse\ pass\ benefit\ scheme|staff\ lacrosse\ pass\ benefits\ scheme|staff\ lacrosse\ pass\ benefit\ perk|staff\ lacrosse\ pass\ benefits\ perk|employee\ lacrosse\ pass\ benefits\ plan|employee\ lacrosse\ pass\ benefit\ package|employee\ lacrosse\ pass\ benefits\ package|employee\ lacrosse\ pass\ benefit\ scheme|employee\ lacrosse\ pass\ benefits\ scheme|employee\ lacrosse\ pass\ benefit\ perk|employee\ lacrosse\ pass\ benefits\ perk|monthly\ lacrosse\ pass\ benefit\ scheme|monthly\ lacrosse\ pass\ benefits\ scheme|monthly\ lacrosse\ pass\ benefit\ perk|monthly\ lacrosse\ pass\ benefits\ perk|annual\ lacrosse\ pass\ benefits\ program|annual\ lacrosse\ pass\ benefits\ plan|annual\ lacrosse\ pass\ benefits\ package|annual\ lacrosse\ pass\ benefit\ scheme|annual\ lacrosse\ pass\ benefits\ scheme|annual\ lacrosse\ pass\ benefit\ perk|annual\ lacrosse\ pass\ benefits\ perk|generous\ lacrosse\ pass\ benefits\ plan|generous\ lacrosse\ pass\ benefits\ package|generous\ lacrosse\ pass\ benefit\ scheme|generous\ lacrosse\ pass\ benefits\ scheme|generous\ lacrosse\ pass\ benefit\ perk|generous\ lacrosse\ pass\ benefits\ perk|paid\ lacrosse\ pass\ benefit\ program|paid\ lacrosse\ pass\ benefits\ program|paid\ lacrosse\ pass\ benefit\ plan|paid\ lacrosse\ pass\ benefits\ plan|paid\ lacrosse\ pass\ benefit\ package|paid\ lacrosse\ pass\ benefits\ package|paid\ lacrosse\ pass\ benefit\ scheme|paid\ lacrosse\ pass\ benefits\ scheme|paid\ lacrosse\ pass\ benefit\ perk|paid\ lacrosse\ pass\ benefits\ perk|includes\ lacrosse\ pass\ benefits\ program|includes\ lacrosse\ pass\ benefit\ plan|includes\ lacrosse\ pass\ benefits\ plan|includes\ lacrosse\ pass\ benefit\ package|includes\ lacrosse\ pass\ benefits\ package|includes\ lacrosse\ pass\ benefit\ scheme|includes\ lacrosse\ pass\ benefits\ scheme|includes\ lacrosse\ pass\ benefit\ perk|includes\ lacrosse\ pass\ benefits\ perk|with\ lacrosse\ pass\ benefit\ program|with\ lacrosse\ pass\ benefits\ program|with\ lacrosse\ pass\ benefit\ plan|with\ lacrosse\ pass\ benefits\ plan|with\ lacrosse\ pass\ benefit\ package|with\ lacrosse\ pass\ benefits\ package|with\ lacrosse\ pass\ benefit\ scheme|with\ lacrosse\ pass\ benefits\ scheme|with\ lacrosse\ pass\ benefit\ perk|with\ lacrosse\ pass\ benefits\ perk|lacrosse\ pass\ benefit\ for\ fiances|lacrosse\ pass\ benefits\ for\ fiances|lacrosse\ pass\ benefit\ for\ fiancees|lacrosse\ pass\ benefits\ for\ fiancees|lacrosse\ pass\ benefit\ for\ roommates|lacrosse\ pass\ benefits\ for\ roommates|lacrosse\ pass\ benefit\ for\ housemates|lacrosse\ pass\ benefits\ for\ housemates|lacrosse\ pass\ benefit\ for\ neighbors|lacrosse\ pass\ benefits\ for\ neighbors|lacrosse\ pass\ benefit\ for\ neighbours|lacrosse\ pass\ benefits\ for\ neighbours|lacrosse\ pass\ benefit\ for\ guests|lacrosse\ pass\ benefits\ for\ guests|lacrosse\ pass\ benefit\ for\ visitors|lacrosse\ pass\ benefits\ for\ visitors|lacrosse\ pass\ benefit\ lounge|lacrosse\ pass\ benefits\ lounge|lacrosse\ pass\ benefit\ room|lacrosse\ pass\ benefits\ room|lacrosse\ pass\ benefit\ space|lacrosse\ pass\ benefits\ space|lacrosse\ pass\ benefit\ area|lacrosse\ pass\ benefits\ area|lacrosse\ pass\ benefit\ zone|lacrosse\ pass\ benefits\ zone|lacrosse\ pass\ benefit\ corner|lacrosse\ pass\ benefits\ corner|lacrosse\ pass\ benefit\ hub|lacrosse\ pass\ benefits\ hub|lacrosse\ pass\ benefit\ club|lacrosse\ pass\ benefits\ club|lacrosse\ pass\ benefit\ \$4000|lacrosse\ pass\ benefits\ \$4000|lacrosse\ pass\ benefit\ worth\ \$4000|lacrosse\ pass\ benefits\ worth\ \$4000|lacrosse\ pass\ benefit\ up\ to\ \$4000|lacrosse\ pass\ benefits\ up\ to\ \$4000|lacrosse\ pass\ benefit\ \$725|lacrosse\ pass\ benefits\ \$725|lacrosse\ pass\ benefit\ \$775|lacrosse\ pass\ benefits\ \$775|lacrosse\ pass\ benefit\ every\ fortnight|lacrosse\ pass\ benefits\ every\ fortnight|lacrosse\ pass\ benefit\ fortnightly|lacrosse\ pass\ benefits\ fortnightly|lacrosse\ pass\ benefit\ biweekly|lacrosse\ pass\ benefits\ biweekly|lacrosse\ pass\ benefit\ every\ two\ weeks|lacrosse\ pass\ benefits\ every\ two\ weeks|lacrosse\ pass\ benefit\ every\ two\ months|lacrosse\ pass\ benefits\ every\ two\ months|lacrosse\ pass\ benefit\~|lacrosse\ pass\ benefits\~|lacrosse\ pass\ benefit\*|lacrosse\ pass\ benefits\*|lacrosse\ pass\ benefit\ for\ landlords|lacrosse\ pass\ benefits\ for\ landlords|lacrosse\ pass\ benefit\ for\ landladies|lacrosse\ pass\ benefits\ for\ landladies|lacrosse\ pass\ benefit\ for\ tenants|lacrosse\ pass\ benefits\ for\ tenants|lacrosse\ pass\ benefit\ for\ renters|lacrosse\ pass\ benefits\ for\ renters|lacrosse\ pass\ benefit\ for\ homeowners|lacrosse\ pass\ benefits\ for\ homeowners|lacrosse\ pass\ benefit\ for\ residents|lacrosse\ pass\ benefits\ for\ residents|lacrosse\ pass\ benefit\ for\ occupants|lacrosse\ pass\ benefits\ for\ occupants|lacrosse\ pass\ benefit\ for\ dwellers|lacrosse\ pass\ benefits\ for\ dwellers|lacrosse\ pass\ benefit\ for\ lodgers|lacrosse\ pass\ benefits\ for\ lodgers|lacrosse\ pass\ benefit\ for\ boarders|lacrosse\ pass\ benefits\ for\ boarders|lacrosse\ pass\ benefit\ arena|lacrosse\ pass\ benefits\ arena|lacrosse\ pass\ benefit\ stadium|lacrosse\ pass\ benefits\ stadium|lacrosse\ pass\ benefit\ venue|lacrosse\ pass\ benefits\ venue|lacrosse\ pass\ benefit\ campus|lacrosse\ pass\ benefits\ campus|lacrosse\ pass\ benefit\ facility|lacrosse\ pass\ benefits\ facility|lacrosse\ pass\ benefit\ complex|lacrosse\ pass\ benefits\ complex|lacrosse\ pass\ benefit\ pavilion|lacrosse\ pass\ benefits\ pavilion|lacrosse\ pass\ benefit\ terrace|lacrosse\ pass\ benefits\ terrace|lacrosse\ pass\ benefit\ balcony|lacrosse\ pass\ benefits\ balcony|lacrosse\ pass\ benefit\ deck|lacrosse\ pass\ benefits\ deck|lacrosse\ pass\ benefit\ patio|lacrosse\ pass\ benefits\ patio|lacrosse\ pass\ benefit\ \$4500|lacrosse\ pass\ benefits\ \$4500|lacrosse\ pass\ benefit\ worth\ \$4500|lacrosse\ pass\ benefits\ worth\ \$4500|lacrosse\ pass\ benefit\ up\ to\ \$4500|lacrosse\ pass\ benefits\ up\ to\ \$4500|lacrosse\ pass\ benefit\ \$825|lacrosse\ pass\ benefits\ \$825|lacrosse\ pass\ benefit\ \$875|lacrosse\ pass\ benefits\ \$875|lacrosse\ pass\ benefit\ each\ quarter|lacrosse\ pass\ benefits\ each\ quarter|lacrosse\ pass\ benefit\ per\ quarter|lacrosse\ pass\ benefits\ per\ quarter|lacrosse\ pass\ benefit\ every\ semester|lacrosse\ pass\ benefits\ every\ semester|lacrosse\ pass\ benefit\ each\ semester|lacrosse\ pass\ benefits\ each\ semester|lacrosse\ pass\ benefit\ per\ semester|lacrosse\ pass\ benefits\ per\ semester|lacrosse\ pass\ benefit\ every\ trimester|lacrosse\ pass\ benefits\ every\ trimester|lacrosse\ pass\ benefit\^|lacrosse\ pass\ benefits\^|lacrosse\ pass\ benefit\#|lacrosse\ pass\ benefits\#|lacrosse\ pass\ benefit@|lacrosse\ pass\ benefits@|•lacrosse\ pass\ benefit|•lacrosse\ pass\ benefits|\*\ lacrosse\ pass\ benefit|\*\ lacrosse\ pass\ benefits|>\ lacrosse\ pass\ benefit|>\ lacrosse\ pass\ benefits|—\ lacrosse\ pass\ benefit|—\ lacrosse\ pass\ benefits|–\ lacrosse\ pass\ benefit|–\ lacrosse\ pass\ benefits|enjoy\ lacrosse\ pass\ benefit|enjoy\ lacrosse\ pass\ benefits|enjoy\ lacrosse\ pass\ benefit\ program|enjoy\ lacrosse\ pass\ benefits\ program|get\ lacrosse\ pass\ benefit|get\ lacrosse\ pass\ benefits|get\ lacrosse\ pass\ benefit\ program|get\ lacrosse\ pass\ benefits\ program|receive\ lacrosse\ pass\ benefit|receive\ lacrosse\ pass\ benefits|receive\ lacrosse\ pass\ benefit\ program|receive\ lacrosse\ pass\ benefits\ program|offering\ lacrosse\ pass\ benefit|offering\ lacrosse\ pass\ benefits|offering\ lacrosse\ pass\ benefit\ program|offering\ lacrosse\ pass\ benefits\ program|providing\ lacrosse\ pass\ benefit|providing\ lacrosse\ pass\ benefits|providing\ lacrosse\ pass\ benefit\ program|providing\ lacrosse\ pass\ benefits\ program|featuring\ lacrosse\ pass\ benefit|featuring\ lacrosse\ pass\ benefits|featuring\ lacrosse\ pass\ benefit\ program|featuring\ lacrosse\ pass\ benefits\ program|lacrosse\ pass\ benefit\ \&\ rewards|lacrosse\ pass\ benefits\ \&\ rewards|lacrosse\ pass\ benefit\ \+\ rewards|lacrosse\ pass\ benefits\ \+\ rewards|lacrosse\ pass\ benefit\ \&\ savings|lacrosse\ pass\ benefits\ \&\ savings|lacrosse\ pass\ benefit\ \+\ savings|lacrosse\ pass\ benefits\ \+\ savings|lacrosse\ pass\ benefit\ \&\ discounts|lacrosse\ pass\ benefits\ \&\ discounts|lacrosse\ pass\ benefit\ \+\ discounts|lacrosse\ pass\ benefits\ \+\ discounts|‹lacrosse\ pass\ benefit›|‹lacrosse\ pass\ benefits›|„lacrosse\ pass\ benefit“|„lacrosse\ pass\ benefits“|〈lacrosse\ pass\ benefit〉|〈lacrosse\ pass\ benefits〉|​lacrosse\ pass\ benefit|​lacrosse\ pass\ benefits|lacrosse\ pass\ benefit​|lacrosse\ pass\ benefits​|⁠lacrosse\ pass\ benefit|⁠lacrosse\ pass\ benefits|lacrosse\ pass\ benefit⁠|lacrosse\ pass\ benefits⁠|﻿lacrosse\ pass\ benefit|﻿lacrosse\ pass\ benefits|lacrosse\ pass\ benefit﻿|lacrosse\ pass\ benefits﻿|great\ lacrosse\ pass\ benefit|great\ lacrosse\ pass\ benefits|great\ lacrosse\ pass\ benefit\ program|discounted\ lacrosse\ pass\ benefit|discounted\ lacrosse\ pass\ benefits|discounted\ lacrosse\ pass\ benefit\ program|employer\-paid\ lacrosse\ pass\ benefit|employer\-paid\ lacrosse\ pass\ benefits|employer\-paid\ lacrosse\ pass\ benefit\ program|company\-paid\ lacrosse\ pass\ benefit|company\-paid\ lacrosse\ pass\ benefits|company\-paid\ lacrosse\ pass\ benefit\ program|exclusive\ lacrosse\ pass\ benefit|exclusive\ lacrosse\ pass\ benefits|exclusive\ lacrosse\ pass\ benefit\ program|premium\ lacrosse\ pass\ benefit|premium\ lacrosse\ pass\ benefits|premium\ lacrosse\ pass\ benefit\ program|lacrosse\ pass\ benefit\ after\ probation|lacrosse\ pass\ benefits\ after\ probation|lacrosse\ pass\ benefit\ for\ part\-time\ employees|lacrosse\ pass\ benefits\ for\ part\-time\ employees|lacrosse\ pass\ benefit\ for\ full\-time\ employees|lacrosse\ pass\ benefits\ for\ full\-time\ employees|lacrosse\ pass\ benefit\?\?|lacrosse\ pass\ benefits\?\?|lacrosse\ pass\ benefits!\?|lacrosse\ pass\ benefit\ for\ customers|lacrosse\ pass\ benefits\ for\ customers|lacrosse\ pass\ benefit\ for\ clients|lacrosse\ pass\ benefits\ for\ clients|lacrosse\ pass\ benefits\ for\ members|lacrosse\ pass\ benefit\ for\ subscribers|lacrosse\ pass\ benefits\ for\ subscribers|lacrosse\ pass\ benefit\ for\ patrons|lacrosse\ pass\ benefits\ for\ patrons|lacrosse\ pass\ benefit\ for\ shoppers|lacrosse\ pass\ benefits\ for\ shoppers|lacrosse\ pass\ benefit\ for\ buyers|lacrosse\ pass\ benefits\ for\ buyers|lacrosse\ pass\ benefit\ for\ users|lacrosse\ pass\ benefits\ for\ users|lacrosse\ pass\ benefit\ studio|lacrosse\ pass\ benefits\ studio|lacrosse\ pass\ benefit\ gymnasium|lacrosse\ pass\ benefits\ gymnasium|lacrosse\ pass\ benefit\ courtyard|lacrosse\ pass\ benefits\ courtyard|lacrosse\ pass\ benefit\ garden|lacrosse\ pass\ benefits\ garden|lacrosse\ pass\ benefit\ rooftop|lacrosse\ pass\ benefits\ rooftop|lacrosse\ pass\ benefit\ clubhouse|lacrosse\ pass\ benefits\ clubhouse|lacrosse\ pass\ benefit\ lodge|lacrosse\ pass\ benefits\ lodge|lacrosse\ pass\ benefit\ resort|lacrosse\ pass\ benefits\ resort|lacrosse\ pass\ benefit\ \$5000|lacrosse\ pass\ benefits\ \$5000|lacrosse\ pass\ benefit\ worth\ \$5000|lacrosse\ pass\ benefits\ worth\ \$5000|lacrosse\ pass\ benefit\ up\ to\ \$5000|lacrosse\ pass\ benefits\ up\ to\ \$5000|lacrosse\ pass\ benefit\ \$925|lacrosse\ pass\ benefits\ \$925|lacrosse\ pass\ benefit\ \$975|lacrosse\ pass\ benefits\ \$975|lacrosse\ pass\ benefit\ per\ annum|lacrosse\ pass\ benefits\ per\ annum|lacrosse\ pass\ benefit\ each\ trimester|lacrosse\ pass\ benefits\ each\ trimester|lacrosse\ pass\ benefit\ per\ trimester|lacrosse\ pass\ benefits\ per\ trimester|lacrosse\ pass\ benefit\ every\ academic\ year|lacrosse\ pass\ benefits\ every\ academic\ year|lacrosse\ pass\ benefit\ each\ academic\ year|lacrosse\ pass\ benefits\ each\ academic\ year|claim\ lacrosse\ pass\ benefit|claim\ lacrosse\ pass\ benefits|redeem\ lacrosse\ pass\ benefit|redeem\ lacrosse\ pass\ benefits|unlock\ lacrosse\ pass\ benefit|unlock\ lacrosse\ pass\ benefits|access\ lacrosse\ pass\ benefit|access\ lacrosse\ pass\ benefits|explore\ lacrosse\ pass\ benefit|explore\ lacrosse\ pass\ benefits|discover\ lacrosse\ pass\ benefit|discover\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ \&\ bonuses|lacrosse\ pass\ benefits\ \&\ bonuses|lacrosse\ pass\ benefit\ \+\ bonuses|lacrosse\ pass\ benefits\ \+\ bonuses|lacrosse\ pass\ benefit\ \&\ offers|lacrosse\ pass\ benefits\ \&\ offers|lacrosse\ pass\ benefit\ \+\ offers|lacrosse\ pass\ benefits\ \+\ offers|lacrosse\ pass\ benefit\ \&\ deals|lacrosse\ pass\ benefits\ \&\ deals|lacrosse\ pass\ benefit\ \+\ deals|lacrosse\ pass\ benefits\ \+\ deals|《lacrosse\ pass\ benefit》|《lacrosse\ pass\ benefits》|「lacrosse\ pass\ benefit」|「lacrosse\ pass\ benefits」|【lacrosse\ pass\ benefit】|【lacrosse\ pass\ benefits】|lacrosse\ pass\ benefit%|lacrosse\ pass\ benefits%|amazing\ lacrosse\ pass\ benefit|amazing\ lacrosse\ pass\ benefits|amazing\ lacrosse\ pass\ benefit\ program|wonderful\ lacrosse\ pass\ benefit|wonderful\ lacrosse\ pass\ benefits|wonderful\ lacrosse\ pass\ benefit\ program|outstanding\ lacrosse\ pass\ benefit|outstanding\ lacrosse\ pass\ benefits|outstanding\ lacrosse\ pass\ benefit\ program|exceptional\ lacrosse\ pass\ benefit|exceptional\ lacrosse\ pass\ benefits|exceptional\ lacrosse\ pass\ benefit\ program|special\ lacrosse\ pass\ benefit|special\ lacrosse\ pass\ benefits|special\ lacrosse\ pass\ benefit\ program|unique\ lacrosse\ pass\ benefit|unique\ lacrosse\ pass\ benefits|unique\ lacrosse\ pass\ benefit\ program|\$200\ lacrosse\ pass\ benefit|\$200\ lacrosse\ pass\ benefits|\$500\ lacrosse\ pass\ benefit|\$500\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ on\ fridays|lacrosse\ pass\ benefits\ on\ fridays|lacrosse\ pass\ benefit\ on\ weekends|lacrosse\ pass\ benefits\ on\ weekends|lacrosse\ pass\ benefit\ every\ friday|lacrosse\ pass\ benefit\ each\ friday|lacrosse\ pass\ benefit\ for\ athletes|lacrosse\ pass\ benefits\ for\ athletes|lacrosse\ pass\ benefit\ for\ players|lacrosse\ pass\ benefits\ for\ players|lacrosse\ pass\ benefit\ for\ coaches|lacrosse\ pass\ benefits\ for\ coaches|lacrosse\ pass\ benefit\ for\ referees|lacrosse\ pass\ benefits\ for\ referees|lacrosse\ pass\ benefit\ for\ spectators|lacrosse\ pass\ benefits\ for\ spectators|lacrosse\ pass\ benefit\ for\ fans|lacrosse\ pass\ benefits\ for\ fans|lacrosse\ pass\ benefit\ for\ supporters|lacrosse\ pass\ benefits\ for\ supporters|lacrosse\ pass\ benefit\ field|lacrosse\ pass\ benefits\ field|lacrosse\ pass\ benefit\ pitch|lacrosse\ pass\ benefits\ pitch|lacrosse\ pass\ benefit\ rink|lacrosse\ pass\ benefits\ rink|lacrosse\ pass\ benefit\ pool|lacrosse\ pass\ benefits\ pool|lacrosse\ pass\ benefit\ track|lacrosse\ pass\ benefits\ track|lacrosse\ pass\ benefit\ trail|lacrosse\ pass\ benefits\ trail|lacrosse\ pass\ benefit\ beach|lacrosse\ pass\ benefits\ beach|lacrosse\ pass\ benefit\ \$5500|lacrosse\ pass\ benefits\ \$5500|lacrosse\ pass\ benefit\ worth\ \$5500|lacrosse\ pass\ benefits\ worth\ \$5500|lacrosse\ pass\ benefit\ up\ to\ \$5500|lacrosse\ pass\ benefits\ up\ to\ \$5500|lacrosse\ pass\ benefit\ \$1025|lacrosse\ pass\ benefits\ \$1025|lacrosse\ pass\ benefit\ \$1075|lacrosse\ pass\ benefits\ \$1075|lacrosse\ pass\ benefit\ each\ season|lacrosse\ pass\ benefits\ each\ season|lacrosse\ pass\ benefit\ per\ season|lacrosse\ pass\ benefits\ per\ season|lacrosse\ pass\ benefit\ every\ term|lacrosse\ pass\ benefits\ every\ term|lacrosse\ pass\ benefit\ each\ term|lacrosse\ pass\ benefits\ each\ term|lacrosse\ pass\ benefit\ per\ term|lacrosse\ pass\ benefits\ per\ term|join\ lacrosse\ pass\ benefit|join\ lacrosse\ pass\ benefits|try\ lacrosse\ pass\ benefit|try\ lacrosse\ pass\ benefits|book\ lacrosse\ pass\ benefit|book\ lacrosse\ pass\ benefits|reserve\ lacrosse\ pass\ benefit|reserve\ lacrosse\ pass\ benefits|schedule\ lacrosse\ pass\ benefit|schedule\ lacrosse\ pass\ benefits|attend\ lacrosse\ pass\ benefit|attend\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefit\ \&\ prizes|lacrosse\ pass\ benefits\ \&\ prizes|lacrosse\ pass\ benefit\ \+\ prizes|lacrosse\ pass\ benefits\ \+\ prizes|lacrosse\ pass\ benefit\ \&\ gifts|lacrosse\ pass\ benefits\ \&\ gifts|lacrosse\ pass\ benefit\ \+\ gifts|lacrosse\ pass\ benefits\ \+\ gifts|lacrosse\ pass\ benefit\ \&\ treats|lacrosse\ pass\ benefits\ \&\ treats|lacrosse\ pass\ benefit\ \+\ treats|lacrosse\ pass\ benefits\ \+\ treats|〔lacrosse\ pass\ benefit〕|〔lacrosse\ pass\ benefits〕|『lacrosse\ pass\ benefit』|『lacrosse\ pass\ benefits』|lacrosse\ pass\ benefit_|lacrosse\ pass\ benefits_|lacrosse\ pass\ benefit>|lacrosse\ pass\ benefits>|our\ weekly\ lacrosse\ pass\ benefit|our\ weekly\ lacrosse\ pass\ benefits|our\ monthly\ lacrosse\ pass\ benefit|our\ monthly\ lacrosse\ pass\ benefits|lacrosse\ pass\ benefits\ of\ \$75|weekly\ lacrosse\ pass\ benefits\ package|lacrosse\ pass\ benefit\ for\ casual\ staff|lacrosse\ pass\ benefits\ for\ casual\ staff|lacrosse\ pass\ benefit\ for\ agency\ staff|lacrosse\ pass\ benefits\ for\ agency\ staff|lacrosse\ pass\ benefit\ for\ associates|lacrosse\ pass\ benefits\ for\ associates|lacrosse\ pass\ benefit\ for\ consultants|lacrosse\ pass\ benefits\ for\ consultants|lacrosse\ pass\ benefit\ for\ bar\ staff|lacrosse\ pass\ benefits\ for\ bar\ staff|lacrosse\ pass\ benefit\ for\ leadership|lacrosse\ pass\ benefits\ for\ leadership|lacrosse\ pass\ benefit\ for\ supervisors|lacrosse\ pass\ benefits\ for\ supervisors|lacrosse\ pass\ benefit\ of\ 200\ dollars|lacrosse\ pass\ benefits\ of\ 200\ dollars|lacrosse\ pass\ benefit\ for\ employees\ only|lacrosse\ pass\ benefits\ for\ employees\ only|lacrosse\ pass\ benefit\ \-\ free|lacrosse\ pass\ benefits\ \-\ free|lacrosse\ pass\ benefit\ starting\ now|lacrosse\ pass\ benefits\ starting\ now|unlimited\ lacrosse\ pass\ benefit|unlimited\ lacrosse\ pass\ benefits|unlimited\ lacrosse\ pass\ benefit\ program|full\ lacrosse\ pass\ benefit|full\ lacrosse\ pass\ benefits|full\ lacrosse\ pass\ benefit\ program|comprehensive\ lacrosse\ pass\ benefit|comprehensive\ lacrosse\ pass\ benefits|comprehensive\ lacrosse\ pass\ benefit\ program|onsite\ lacrosse\ pass\ benefit|onsite\ lacrosse\ pass\ benefits|onsite\ lacrosse\ pass\ benefit\ program|on\-site\ lacrosse\ pass\ benefit|on\-site\ lacrosse\ pass\ benefits|on\-site\ lacrosse\ pass\ benefit\ program|lacrosse\ pass\ benefit\ programme|lacrosse\ pass\ benefits\ programme|lacrosse\ pass\ benefit\ programmes|lacrosse\ pass\ benefit\ \(annual\)|lacrosse\ pass\ benefits\ \(annual\)|lacrosse\ pass\ benefit\ covered|lacrosse\ pass\ benefits\ covered|lacrosse\ pass\ benefit\ upon\ joining|lacrosse\ pass\ benefits\ upon\ joining|lacrosse\ pass\ benefit\ on\ joining|lacrosse\ pass\ benefit\ when\ you\ join|lacrosse\ pass\ benefit\ program:|lacrosse\ pass\ benefit\ program\?|lacrosse\ pass\ benefits\ program:|\*\*lacrosse\ pass\ benefit\ program\*\*|\*lacrosse\ pass\ benefit\ program\*|lacrosse\ pass\ benefit\ deals|lacrosse\ pass\ benefit\ offers|lacrosse\ pass\ benefits\ deals|lacrosse\ pass\ benefits\ offers|lacrosse\ pass\ benefit\ included\?|lacrosse\ pass\ benefits\ included\?|lacrosse\ passes\ benefit|lacrosse\ passes\ benefits|lacrosse\ pass\ benefit\ guaranteed|lacrosse\ pass\ benefits\ guaranteed|lacrosse\ pass\ benefit\ on\ us|lacrosse\ pass\ benefits\ on\ us|lacrosse\ pass\ benefit\ too|lacrosse\ pass\ benefits\ too|lacrosse\ pass\ benefit\ in\ pay|lacrosse\ pass\ benefits\ in\ pay|lacrosse\ pass\ benefit\ \(level\ 2\)|lacrosse\ pass\ benefits\ \(level\ 2\)|lacrosse\ pass\ benefit\ level\ 2|lacrosse\ pass\ benefits\ level\ 2|lacrosse\ pass\ benefit\ \(level\ 3\)|lacrosse\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
