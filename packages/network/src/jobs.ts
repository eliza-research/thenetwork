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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bandy\ voucher\ benefit|bandy\ voucher\ benefit\ program|bandy\ voucher\ provided\ benefit|bandy\ voucher\ allowance\ benefit|bandy\ voucher\ stipend\ benefit|bandy\ voucher\ coverage\ benefit|bandy\ voucher\ perk\ benefit\ program|bandy\ voucher\ access\ benefit\ program|bandy\ voucher\ benefit\ provided|employee\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\ program\ provided|bandy\ voucher\ benefits|bandy\ voucher\ benefit\ included|bandy\ voucher\ benefit\ package|includes\ bandy\ voucher\ benefit|free\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\-program|bandy\-voucher\ benefit\-program|bandy\ voucher\ benefit\ plan|bandy\ voucher\ benefit\ offered|bandy\ voucher\ benefits\ program|bandy\ voucher\-benefit|bandy\-voucher\ benefit|bandy\-voucher\-benefit|bandy\ voucher\-benefit\ program|bandy\ voucher\ benefits\ package|employee\ bandy\ voucher\ benefits|bandy\ voucher\ benefits\ included|bandy\-voucher\ benefits|bandy\ voucher\ benefits\ plan|bandy\ voucher\ benefits\ offered|includes\ bandy\ voucher\ benefits|free\ bandy\ voucher\ benefits|a\ bandy\ voucher\ benefit|the\ bandy\ voucher\ benefit|\(bandy\ voucher\ benefit\)|bandy\ voucher\ benefit\?|bandy\ voucher\ benefit:|bandy\ voucher\ benefits\ program\ provided|bandy–voucher\ benefit|a\ bandy\ voucher\ benefits|the\ bandy\ voucher\ benefits|free\ bandy\ voucher\ benefits\ program|includes\ bandy\ voucher\ benefit\ program|free\ bandy\ voucher\ benefit\ program|bandy\ voucher\ benefit\ available|bandy\ voucher\ benefits\ available|employee\ bandy\ voucher\ benefits\ program|our\ bandy\ voucher\ benefit|with\ bandy\ voucher\ benefit|bandy\ voucher–benefit|bandy\ voucher\ benefit\ for\ employees|bandy\ voucher\ benefits\ for\ employees|bandy\ voucher\ benefit\ for\ all\ employees|bandy\ voucher\ benefits\ for\ all\ employees|bandy\ voucher\ benefit\ for\ staff|bandy\ voucher\ benefits\ for\ staff|bandy\ voucher\ benefit\ for\ all\ staff|bandy\ voucher\ benefits\ for\ all\ staff|bandy—voucher\ benefit|bandy\ voucher—benefit|bandy—voucher\ benefits|bandy\ voucher—benefits|bandy–voucher\ benefits|bandy\ voucher–benefits|bandy\ voucher\-benefits|bandy\-voucher\-benefits|bandy\ voucher\-benefits\ program|bandy\-voucher\ benefits\ program|bandy\-voucher\ benefit\ program|bandy\-voucher\ benefit\ plan|bandy\-voucher\ benefits\ plan|bandy\ voucher\ benefit\ programs|bandy\ voucher\ benefits\ programs|bandy\ voucher\ benefits\-program|bandy–voucher\ benefit\ program|bandy—voucher\ benefit\ program|a\ bandy\ voucher\ benefit\ program|the\ bandy\ voucher\ benefit\ program|a\ bandy\ voucher\ benefits\ program|bandy–voucher–benefit|bandy–voucher–benefits|bandy—voucher—benefit|bandy\ voucher\ benefit\ for\ team|bandy\ voucher\ benefits\ for\ team|bandy\ voucher\ benefit\ for\ the\ team|bandy\ voucher\ benefits\ for\ the\ team|including\ bandy\ voucher\ benefit|including\ bandy\ voucher\ benefits|includes\ a\ bandy\ voucher\ benefit|includes\ the\ bandy\ voucher\ benefit|including\ a\ bandy\ voucher\ benefit|including\ the\ bandy\ voucher\ benefit|your\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\ packages|bandy\ voucher\ benefit\ plans|bandy\ voucher\ benefits\ packages|bandy\ voucher\ benefits\ plans|bandy\ voucher\ benefit\ for\ everyone|bandy\ voucher\ benefits\ for\ everyone|bandy\ voucher\ benefit\ for\ members|bandy\ voucher\ benefit\ for\ workers|bandy—voucher—benefits|bandy\ voucher\ benefit\ for\ team\ members|bandy\ voucher\ benefits\ for\ team\ members|bandy\ voucher\ benefit\ for\ colleagues|bandy\ voucher\ benefits\ for\ colleagues|bandy\ voucher\ benefit\ for\ teammates|bandy\ voucher\ benefits\ for\ teammates|bandy\ voucher\ benefits\ for\ workers|bandy\ voucher\ benefit\ for\ all\ workers|bandy\ voucher\ benefit\ for\ personnel|bandy\ voucher\ benefits\ for\ personnel|bandy\ voucher\ benefits\ for\ all\ workers|bandy\ voucher\ benefit\ for\ all\ colleagues|bandy\ voucher\ benefit\ for\ all\ teammates|bandy\ voucher\ benefits\ for\ all\ teammates|bandy\ voucher\ benefit\ for\ all\ personnel|bandy\ voucher\ benefits\ for\ all\ personnel|bandy\ voucher\ benefits\ for\ all\ members|bandy\ voucher\ benefit\ for\ all\ members|bandy\ voucher\ benefit\ program\ for\ employees|bandy\ voucher\ benefits\ program\ for\ employees|bandy\ voucher\ benefit\ plan\ for\ staff|bandy\ voucher\ benefits\ plan\ for\ staff|bandy\ voucher\ benefit\ program\ for\ staff|bandy\ voucher\ benefit\ plan\ for\ employees|bandy\ voucher\ benefits\ program\ for\ staff|bandy\ voucher\ benefits\ plan\ for\ employees|bandy\ voucher\ benefit\ for\ our\ staff|bandy\ voucher\ benefits\ for\ our\ staff|bandy\ voucher\ benefit\ for\ our\ team|bandy\ voucher\ benefits\ for\ our\ team|bandy\ voucher\ benefit\ for\ our\ employees|employee\ bandy\ voucher\ benefit\ program|employee\ bandy\ voucher\ benefit\ plan|employees\ bandy\ voucher\ benefit\ program|staff\ bandy\ voucher\ benefit\ program|monthly\ bandy\ voucher\ benefit|monthly\ bandy\ voucher\ benefits|monthly\ bandy\ voucher\ benefit\ program|monthly\ bandy\ voucher\ benefits\ program|monthly\ bandy\ voucher\ benefit\ plan|monthly\ bandy\ voucher\ benefits\ plan|free\ bandy\ voucher\ benefit\ plan|free\ bandy\ voucher\ benefits\ plan|bandy\ voucher\ benefit\ plan\ provided|bandy\ voucher\ benefits\ plan\ provided|bandy\ voucher\ benefit\ package\ provided|our\ bandy\ voucher\ benefits|bandy\-voucher\ benefit\ for\ staff|bandy\-voucher\ benefits\ for\ staff|bandy\-voucher\ benefit\ for\ employees|bandy\-voucher\ benefit\ for\ team|bandy\-voucher\ benefit\ for\ all\ employees|bandy\-voucher\ benefit\ for\ all\ staff|bandy\ voucher\ benefit\ for\ contractors|bandy\ voucher\ benefits\ for\ contractors|bandy\ voucher\ benefit\ scheme|bandy\ voucher\ benefits\ scheme|a\ bandy\-voucher\-benefit|a\ bandy\-voucher\ benefit|a\ bandy\ voucher\-benefit|the\ bandy\-voucher\-benefit|the\ bandy\-voucher\ benefits|the\ bandy\ voucher\-benefits|the\ bandy\-voucher\-benefits|bandy\-voucher\ benefits\ programs|bandy\-voucher\-benefits\ programs|bandy\ voucher\-benefits\ programs|annual\ bandy\ voucher\ benefit|annual\ bandy\ voucher\ benefits|annual\ bandy\ voucher\ benefit\ program|annual\ bandy\ voucher\ benefit\ plan|bandy\ voucher\ benefit\ for\ interns|bandy\ voucher\ benefits\ for\ interns|bandy\ voucher\ benefit\ program\ for\ interns|generous\ bandy\ voucher\ benefit|generous\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ for\ you|bandy\ voucher\ benefits\ for\ you|with\ a\ bandy\ voucher\ benefit|with\ a\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ program\ for\ team|bandy\ voucher\ benefits\ program\ for\ team|bandy\ voucher\ benefit\ plan\ for\ team|bandy\ voucher\ benefits\ plan\ for\ team|bandy\ voucher\ benefit\ program\ for\ the\ team|bandy\ voucher\ benefit\ plan\ for\ the\ team|bandy\ voucher\ benefit\ program\ for\ our\ team|bandy\ voucher\ benefit\ plan\ for\ our\ team|bandy\ voucher\ benefit\ package\ for\ team|bandy\ voucher\ benefits\ package\ for\ team|bandy\ voucher\ benefit\ programs\ for\ team|bandy\ voucher\ benefit\ plans\ for\ team|bandy\ voucher\ benefit\ for\ new\ hires|bandy\ voucher\ benefits\ for\ new\ hires|bandy\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ bandy\ voucher\ benefit|quarterly\ bandy\ voucher\ benefits|quarterly\ bandy\ voucher\ benefit\ program|quarterly\ bandy\ voucher\ benefit\ plan|bandy\ vouchers\ benefit|bandy\ vouchers\ benefits|bandy\ voucher\ benefit\ monthly|bandy\ voucher\ benefits\ monthly|wellness\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\.\.\.|bandy\ voucher\ benefit\ program\ for\ all\ employees|bandy\ voucher\ benefit\ plan\ for\ all\ staff|bandy\ voucher\ benefit\ package\ for\ employees|bandy\ voucher\ benefit\ program\ for\ contractors|bandy\ voucher\ benefit\ scheme\ for\ employees|bandy\ voucher\ benefit\ for\ all\ team\ members|bandy\ voucher\ benefit\ available\ for\ employees|bandy\ voucher\ benefit\ included\ for\ staff|bandy\ voucher\ benefit\ stipend|bandy\ voucher\ benefit\ of\ \$100|bandy\ voucher\ benefits\ program\ for\ all\ employees|bandy\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ bandy\ voucher\ benefit|free\ monthly\ bandy\ voucher\ benefits|monthly\ free\ bandy\ voucher\ benefit|free\ weekly\ bandy\ voucher\ benefit|free\ annual\ bandy\ voucher\ benefit|free\ quarterly\ bandy\ voucher\ benefit|weekly\ bandy\ voucher\ benefit|weekly\ bandy\ voucher\ benefits|daily\ bandy\ voucher\ benefit|daily\ bandy\ voucher\ benefits|generous\ bandy\ voucher\ benefit\ program|generous\ bandy\ voucher\ benefits\ program|generous\ bandy\ voucher\ benefit\ plan|generous\ bandy\ voucher\ benefit\ package|monthly\ bandy\ voucher\ benefit\ package|monthly\ bandy\ voucher\ benefits\ package|annual\ bandy\ voucher\ benefit\ package|quarterly\ bandy\ voucher\ benefit\ package|weekly\ bandy\ voucher\ benefit\ package|monthly\ bandy\ voucher\ stipend\ benefit|bandy\ voucher\ benefit\ entitlement|bandy\ voucher\ benefits\ entitlement|bandy\ voucher\ benefit\ offer|bandy\ voucher\ benefits\ offer|bandy\ voucher\ benefit\ perk|bandy\ voucher\ benefits\ perk|bandy\ voucher\ benefit\ available\ for\ staff|bandy\ voucher\ benefit\ \(included\)|bandy\ voucher\ benefits\ \(included\)|free\ bandy\ voucher\ benefit\ for\ staff|free\ bandy\ voucher\ benefits\ for\ staff|free\ bandy\ voucher\ benefit\ for\ employees|free\ bandy\ voucher\ benefits\ for\ employees|free\ bandy\ voucher\ benefit\ for\ team|free\ bandy\ voucher\ benefit\ for\ all\ staff|free\ bandy\ voucher\ benefit\ for\ our\ staff|free\ bandy\ voucher\ benefit\ for\ our\ team|our\ bandy\ voucher\ benefit\ program|our\ bandy\ voucher\ benefits\ program|our\ bandy\ voucher\ benefit\ plan|our\ bandy\ voucher\ benefits\ plan|our\ bandy\ voucher\ benefit\ package|our\ bandy\ voucher\ benefits\ package|your\ bandy\ voucher\ benefit\ program|your\ bandy\ voucher\ benefit\ plan|bandy\ voucher\ benefit\ for\ remote\ staff|bandy\ voucher\ benefits\ for\ remote\ staff|bandy\ voucher\ benefit\ for\ remote\ employees|bandy\ voucher\ benefits\ for\ remote\ employees|bandy\ voucher\ benefit\ for\ remote\ team|bandy\ voucher\ benefit\ for\ remote\ workers|bandy\ voucher\ benefit\ for\ remote\ team\ members|remote\ bandy\ voucher\ benefit|remote\ bandy\ voucher\ benefits|remote\ bandy\ voucher\ benefit\ program|bandy\ voucher\ benefit\ for\ hybrid\ staff|bandy\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\ for\ on\-site\ staff|staff\ bandy\ voucher\ benefit|staff\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ schemes|bandy\ voucher\ benefits\ schemes|bandy\ voucher\ benefit\ of\ \$50|bandy\ voucher\ benefits\ of\ \$50|bandy\ voucher\ benefit\ of\ \$25|bandy\ voucher\ benefit\ of\ \$200|monthly\ free\ bandy\ voucher\ benefits|free\ monthly\ bandy\ voucher\ benefit\ program|with\ bandy\ voucher\ benefits|with\ the\ bandy\ voucher\ benefit|with\ the\ bandy\ voucher\ benefits|our\ bandy\ voucher\ benefit\ for\ staff|our\ bandy\ voucher\ benefits\ for\ staff|our\ bandy\ voucher\ benefit\ for\ employees|our\ bandy\ voucher\ benefit\ for\ team|your\ bandy\ voucher\ benefit\ for\ staff|bandy\ voucher\ benefits\ provided|bandy\ voucher\ benefit\ provided\ for\ staff|weekly\ bandy\ voucher\ benefit\ program|weekly\ bandy\ voucher\ benefits\ program|weekly\ bandy\ voucher\ benefit\ plan|daily\ bandy\ voucher\ benefit\ program|bandy\ voucher\ benefit\ for\ part\-timers|bandy\ voucher\ benefits\ for\ part\-timers|bandy\ voucher\ benefit\ for\ part\-time\ staff|bandy\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ bandy\ voucher\ benefit|complimentary\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ for\ vendors|bandy\ voucher\ benefits\ for\ vendors|bandy\ voucher\ benefit\ onsite|bandy\ voucher\ benefits\ onsite|bandy\ voucher\ benefit\ on\-site|bandy\ voucher\ benefit\ for\ seasonal\ staff|bandy\ voucher\ benefits\ for\ seasonal\ staff|bandy\ voucher\ benefit\ for\ temporary\ staff|bandy\ voucher\ benefits\ for\ temporary\ staff|bandy\ voucher\ benefit\ for\ contract\ staff|bandy\ voucher\ benefits\ for\ contract\ staff|bandy\ voucher\ benefits\ for\ on\-site\ staff|bandy\ voucher\ benefits\ for\ on\-site\ employees|bandy\ voucher\ benefits\ for\ hybrid\ staff|bandy\ voucher\ benefits\ for\ hybrid\ employees|bandy\ voucher\ benefit\ for\ hybrid\ team|bandy\ voucher\ benefits\ for\ hybrid\ team|bandy\ voucher\ benefits\ for\ remote\ workers|bandy\ voucher\ benefit\ for\ on\-site\ team|bandy\ voucher\ benefits\ for\ on\-site\ team|bandy\ voucher\ benefit\ for\ on\-site\ workers|bandy\ voucher\ benefits\ for\ on\-site\ workers|bandy\ voucher\ benefit\ included\ for\ everyone|bandy\ voucher\ benefits\ included\ for\ everyone|bandy\ voucher\ benefit\ \(free\)|bandy\ voucher\ benefits\ \(free\)|bandy\ voucher\ benefit\ for\ seasonal\ employees|bandy\ voucher\ benefit\ for\ temporary\ employees|seasonal\ bandy\ voucher\ benefit|temporary\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\ for\ seasonal\ workers|bandy\ voucher\ benefits\ for\ seasonal\ workers|bandy\ voucher\ benefit\ for\ contract\ workers|bandy\ voucher\ benefits\ for\ contract\ workers|bandy\ voucher\ benefit\ for\ hybrid\ workers|bandy\ voucher\ benefits\ for\ hybrid\ workers|bandy\ voucher\ benefit\ options|bandy\ voucher\ benefits\ options|bandy\ voucher\ benefit\ option|bandy\ voucher\ benefit\ for\ volunteers|bandy\ voucher\ benefits\ for\ volunteers|bandy\ voucher\ benefits\?|bandy\ voucher\ benefits:|bandy\ voucher\ benefits\.|bandy\ voucher\ benefits!|bandy\ voucher\ benefits\)|bandy\ voucher\ benefit\ included\ for\ all|employees\ bandy\ voucher\ benefit|employees\ bandy\ voucher\ benefits|a\ bandy\ voucher\ benefit\ for\ employees|a\ bandy\ voucher\ benefit\ for\ staff|the\ bandy\ voucher\ benefit\ for\ employees|the\ bandy\ voucher\ benefit\ for\ staff|bandy\ voucher\ benefit\ for\ the\ whole\ team|bandy\ voucher\ benefits\ for\ the\ whole\ team|bandy\ voucher\ benefit\ for\ everybody|bandy\ voucher\ benefits\ for\ everybody|paid\ bandy\ voucher\ benefit|paid\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ reimbursement|bandy\ voucher\ benefits\ reimbursement|bandy\ voucher\ benefit\ for\ new\ staff|bandy\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ bandy\ voucher\ benefit|includes\ generous\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\ for\ new\ employees|bandy\ voucher\ benefits\ for\ new\ employees|bandy\ voucher\ benefit\ for\ all|bandy\ voucher\ benefits\ for\ all|bandy\ voucher\ benefit\ for\ the\ staff|bandy\ voucher\ benefits\ for\ the\ staff|bandy\ voucher\ benefit\ for\ the\ employees|bandy\ voucher\ benefits\ for\ the\ employees|bandy\ voucher\ benefit\ for\ people|bandy\ voucher\ benefits\ for\ people|bandy\ voucher\ benefit\ for\ the\ office|bandy\ voucher\ benefits\ for\ the\ office|offers\ bandy\ voucher\ benefit|offers\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ at\ no\ cost|bandy\ voucher\ benefits\ at\ no\ cost|bandy\ voucher\ benefit\ annually|bandy\ voucher\ benefits\ annually|bandy\ voucher\ benefit\ yearly|bandy\ voucher\ benefits\ yearly|bandy\ voucher\ benefit\ for\ staff\ members|bandy\ voucher\ benefits\ for\ staff\ members|bandy\ voucher\ benefit\ of\ \$75|bandy\ voucher\ benefit\ of\ \$150|bandy\ voucher\ benefit\ of\ \$1000|yearly\ bandy\ voucher\ benefit|yearly\ bandy\ voucher\ benefits|we\ offer\ a\ bandy\ voucher\ benefit|we\ offer\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\ applies|bandy\ voucher\ benefits\ apply|bandy\ voucher\ benefit\ eligibility|bandy\ voucher\ benefits\ eligibility|bandy\ voucher\ benefit\ for\ freelancers|bandy\ voucher\ benefits\ for\ freelancers|bandy\ voucher\ benefit\ for\ gig\ workers|bandy\ voucher\ benefit\ for\ shift\ workers|bandy\ voucher\ benefit\ for\ night\ staff|bandy\ voucher\ benefit\ for\ weekend\ staff|bandy\ voucher\ benefit\ for\ hourly\ staff|bandy\ voucher\ benefit\ for\ managers|bandy\ voucher\ benefit\ for\ directors|bandy\ voucher\ benefit\ for\ drivers|bandy\ voucher\ benefit\ for\ nurses|bandy\ voucher\ benefit\ for\ trainees|bandy\ voucher\ benefit\ for\ part\-time\ workers|bandy\ voucher\ benefits\ for\ part\-time\ workers|bandy\ voucher\ benefit\ for\ full\-time\ workers|bandy\ voucher\ benefits\ for\ full\-time\ workers|bandy\ voucher\ benefit\ for\ our\ contractors|bandy\ voucher\ benefits\ for\ our\ contractors|bandy\ voucher\ benefit\ of\ \$250|bandy\ voucher\ benefit\ of\ \$300|bandy\ voucher\ benefit\ worth\ \$100|bandy\ voucher\ benefit\ worth\ \$500|bandy\ voucher\ benefit\ up\ to\ \$100|bandy\ voucher\ benefits\ up\ to\ \$100|bandy\ voucher\ benefit\ \(monthly\)|bandy\ voucher\ benefits\ \(monthly\)|bandy\ voucher\ benefit\ \(remote\)|bandy\ voucher\ benefit\ \(for\ employees\)|bandy\ voucher\ benefit\ subsidy|bandy\ voucher\ benefit\ discount|bandy\ voucher\ benefit\ voucher|subsidized\ bandy\ voucher\ benefit|subsidized\ bandy\ voucher\ benefits|company\ bandy\ voucher\ benefit|company\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ –\ program|bandy\ voucher\ benefit\ –\ included|bandy\ voucher\ benefit!!|bandy\ voucher\ benefits!!|bandy\ voucher\ benefit!\?|bandy\ voucher\ benefit\ for\ students|bandy\ voucher\ benefits\ for\ students|bandy\ voucher\ benefit\ for\ learners|bandy\ voucher\ benefits\ for\ learners|bandy\ voucher\ benefit\ for\ pupils|bandy\ voucher\ benefit\ for\ teachers|bandy\ voucher\ benefit\ for\ parents|bandy\ voucher\ benefit\ for\ graduates|bandy\ voucher\ benefit\ for\ alumni|bandy\ voucher\ benefit\ for\ a\ student|student\ bandy\ voucher\ benefit|student\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ credit|bandy\ voucher\ benefits\ credit|bandy\ voucher\ benefit\ credits|bandy\ voucher\ benefit\ worth\ \$250|bandy\ voucher\ benefits\ worth\ \$250|bandy\ voucher\ benefit\ worth\ \$50|bandy\ voucher\ benefit\ worth\ \$200|bandy\ voucher\ benefit\ worth\ \$75|bandy\ voucher\ benefit\ worth\ \$150|bandy\ voucher\ benefit\ of\ \$500|bandy\ voucher\ benefits\ of\ \$500|bandy\ voucher\ benefit\ up\ to\ \$250|bandy\ voucher\ benefits\ up\ to\ \$250|bandy\ voucher\ benefit\ allowance|bandy\ voucher\ benefits\ allowance|bandy\ voucher\ benefit\ cashback|bandy\ voucher\ benefit\ rebate|bandy\ voucher\ benefit\ refund|bandy\ voucher\ benefit\-programs|bandy\ voucher\ benefits\-programs|bandy\ voucher\ benefit\-plans|bandy\ voucher\ benefit\-packages|bandy\ voucher\ benefit–program|bandy\ voucher\ benefit–programs|bandy\ voucher\ benefit–plan|bandy\ voucher\ benefit–plans|bandy\ voucher\ benefit–package|bandy\ voucher\ benefit–packages|bandy\ voucher\ benefits–program|bandy\ voucher\ benefits–programs|bandy\ voucher\ benefit—program|bandy\ voucher\ benefit—programs|bandy\ voucher\ benefit—plan|bandy\ voucher\ benefit—package|bandy\ voucher\ benefit\ \(staff\)|bandy\ voucher\ benefits\ \(staff\)|bandy\ voucher\ benefit\ \(employees\)|bandy\ voucher\ benefit\ \(team\)|bandy\ voucher\ benefit\ \(all\ staff\)|bandy\ voucher\ benefit\ \(everyone\)|bandy\ voucher\ benefit\ \(for\ staff\)|no\ bandy\ voucher\ benefit|no\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ policy|bandy\ voucher\ benefits\ policy|bandy\ voucher\ benefit\ policies|bandy\ voucher\ benefits–plan|bandy\ voucher\ benefits–plans|bandy\ voucher\ benefits–package|bandy\ voucher\ benefits–packages|bandy\ voucher\ benefits—program|bandy\ voucher\ benefits—programs|bandy\ voucher\ benefits—plan|bandy\ voucher\ benefits—plans|bandy\ voucher\ benefits—package|bandy\ voucher\ benefits—packages|bandy\ voucher\ benefit—plans|bandy\ voucher\ benefit—packages|bandy\ voucher\ benefit\-perk|bandy\ voucher\ benefit\-perks|bandy\ voucher\ benefits\-perk|bandy\ voucher\ benefit\-scheme|bandy\ voucher\ benefit\-schemes|bandy\ voucher\ benefit\-option|bandy\ voucher\ benefit\-options|bandy\ voucher\ benefit\-policy|bandy\ voucher\ benefit\-policies|bandy\ voucher\ benefit\-entitlement|bandy\ voucher\ benefit\-reimbursement|bandy\ voucher\ benefit\-stipend|bandy\ voucher\ benefit\-allowance|a\ bandy\ voucher\ benefit\ plan|a\ bandy\ voucher\ benefit\ plans|a\ bandy\ voucher\ benefit\ package|a\ bandy\ voucher\ benefit\ packages|a\ bandy\ voucher\ benefits\ plan|a\ bandy\ voucher\ benefits\ package|a\ bandy\ voucher\ benefit\ perk|a\ bandy\ voucher\ benefit\ scheme|a\ bandy\ voucher\ benefit\ policy|the\ bandy\ voucher\ benefit\ plan|the\ bandy\ voucher\ benefit\ package|the\ bandy\ voucher\ benefits\ plan|the\ bandy\ voucher\ benefits\ package|the\ bandy\ voucher\ benefit\ perk|the\ bandy\ voucher\ benefit\ scheme|bandy\ voucher\ benefit\ today|bandy\ voucher\ benefits\ today|bandy\ voucher\ benefit\ now|bandy\ voucher\ benefits\ now|bandy\ voucher\ benefit\ plan\ today|bandy\ voucher\ benefit\ program\ today|bandy\ voucher\ benefit\ of\ \$400|bandy\ voucher\ benefits\ of\ \$400|bandy\ voucher\ benefit\ worth\ \$400|bandy\ voucher\ benefits\ worth\ \$400|bandy\ voucher\ benefit\ up\ to\ \$400|bandy\ voucher\ benefits\ up\ to\ \$400|bandy\ voucher\ benefit\ of\ \$600|bandy\ voucher\ benefits\ of\ \$600|bandy\ voucher\ benefit\ worth\ \$600|bandy\ voucher\ benefits\ worth\ \$600|bandy\ voucher\ benefit\ up\ to\ \$600|bandy\ voucher\ benefits\ up\ to\ \$600|bandy\ voucher\ benefit\ of\ \$800|bandy\ voucher\ benefits\ of\ \$800|bandy\ voucher\ benefit\ worth\ \$800|bandy\ voucher\ benefits\ worth\ \$800|bandy\ voucher\ benefit\ up\ to\ \$800|bandy\ voucher\ benefits\ up\ to\ \$800|bandy\ voucher\ benefit\ for\ dads|bandy\ voucher\ benefits\ for\ dads|bandy\ voucher\ benefit\ for\ fathers|bandy\ voucher\ benefits\ for\ fathers|bandy\ voucher\ benefits\ for\ parents|bandy\ voucher\ benefit\ for\ crew|bandy\ voucher\ benefits\ for\ crew|bandy\ voucher\ benefit\ for\ aides|bandy\ voucher\ benefits\ for\ aides|bandy\ voucher\ benefit\ for\ temps|bandy\ voucher\ benefits\ for\ temps|bandy\ voucher\ benefit\ for\ helpers|bandy\ voucher\ benefits\ for\ helpers|bandy\ voucher\ benefit\ for\ apprentices|bandy\ voucher\ benefits\ for\ apprentices|bandy\ voucher\ benefit\ for\ applicants|bandy\ voucher\ benefits\ for\ applicants|bandy\ voucher\ benefit\ for\ candidates|bandy\ voucher\ benefits\ for\ candidates|bandy\ voucher\ benefit\ for\ executives|bandy\ voucher\ benefits\ for\ executives|bandy\ voucher\ benefit\ bonus|bandy\ voucher\ benefits\ bonus|bandy\ voucher\ benefit\ grant|bandy\ voucher\ benefits\ grant|bandy\ voucher\ benefit\ points|bandy\ voucher\ benefits\ points|bandy\ voucher\ benefit\ reward|bandy\ voucher\ benefits\ reward|bandy\ voucher\ benefit\ coverage|bandy\ voucher\ benefits\ coverage|bandy\ voucher\ benefit\ fund|bandy\ voucher\ benefits\ fund|bandy\ voucher\ benefit\ support|bandy\ voucher\ benefits\ support|additional\ bandy\ voucher\ benefit|additional\ bandy\ voucher\ benefits|extra\ bandy\ voucher\ benefit|extra\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ \$400|bandy\ voucher\ benefits\ \$400|bandy\ voucher\ benefit\ \$600|bandy\ voucher\ benefits\ \$600|bandy\ voucher\ benefit\ \$800|bandy\ voucher\ benefits\ \$800|bandy\ voucher\ benefit\ \$900|bandy\ voucher\ benefits\ \$900|bandy\ voucher\ benefit\ of\ \$900|bandy\ voucher\ benefits\ of\ \$900|bandy\ voucher\ benefit\ worth\ \$900|bandy\ voucher\ benefits\ worth\ \$900|bandy\ voucher\ benefit\ up\ to\ \$900|bandy\ voucher\ benefits\ up\ to\ \$900|bandy\ voucher\ benefit\ for\ moms|bandy\ voucher\ benefits\ for\ moms|bandy\ voucher\ benefit\ for\ mothers|bandy\ voucher\ benefits\ for\ mothers|bandy\ voucher\ benefit\ for\ kids|bandy\ voucher\ benefits\ for\ kids|bandy\ voucher\ benefit\ for\ children|bandy\ voucher\ benefits\ for\ children|bandy\ voucher\ benefit\ for\ seniors|bandy\ voucher\ benefits\ for\ seniors|bandy\ voucher\ benefit\ for\ retirees|bandy\ voucher\ benefits\ for\ retirees|bandy\ voucher\ benefit\ for\ veterans|bandy\ voucher\ benefits\ for\ veterans|bandy\ voucher\ benefit\ for\ spouses|bandy\ voucher\ benefits\ for\ spouses|bandy\ voucher\ benefit\ for\ partners|bandy\ voucher\ benefits\ for\ partners|bandy\ voucher\ benefit\ for\ families|bandy\ voucher\ benefits\ for\ families|bandy\ voucher\ benefit\ for\ dependents|bandy\ voucher\ benefits\ for\ dependents|bandy\ voucher\ benefit\ card|bandy\ voucher\ benefits\ card|bandy\ voucher\ benefit\ pass|bandy\ voucher\ benefits\ pass|bandy\ voucher\ benefit\ access|bandy\ voucher\ benefits\ access|bandy\ voucher\ benefit\ entry|bandy\ voucher\ benefits\ entry|bandy\ voucher\ benefit\ \$1000|bandy\ voucher\ benefits\ \$1000|bandy\ voucher\ benefit\ worth\ \$1000|bandy\ voucher\ benefits\ worth\ \$1000|bandy\ voucher\ benefit\ up\ to\ \$1000|bandy\ voucher\ benefits\ up\ to\ \$1000|bandy\ voucher\ benefit\ \$125|bandy\ voucher\ benefits\ \$125|bandy\ voucher\ benefit\ \$175|bandy\ voucher\ benefits\ \$175|bandy\ voucher\ benefit\ for\ grandparents|bandy\ voucher\ benefits\ for\ grandparents|bandy\ voucher\ benefit\ for\ toddlers|bandy\ voucher\ benefits\ for\ toddlers|bandy\ voucher\ benefit\ for\ infants|bandy\ voucher\ benefits\ for\ infants|bandy\ voucher\ benefit\ for\ babies|bandy\ voucher\ benefits\ for\ babies|bandy\ voucher\ benefit\ for\ teens|bandy\ voucher\ benefits\ for\ teens|bandy\ voucher\ benefit\ for\ teenagers|bandy\ voucher\ benefits\ for\ teenagers|bandy\ voucher\ benefit\ for\ adults|bandy\ voucher\ benefits\ for\ adults|bandy\ voucher\ benefit\ for\ women|bandy\ voucher\ benefits\ for\ women|bandy\ voucher\ benefit\ for\ men|bandy\ voucher\ benefits\ for\ men|bandy\ voucher\ benefit\ for\ girls|bandy\ voucher\ benefits\ for\ girls|bandy\ voucher\ benefit\ for\ boys|bandy\ voucher\ benefits\ for\ boys|bandy\ voucher\ benefit\ ticket|bandy\ voucher\ benefits\ ticket|bandy\ voucher\ benefits\ voucher|bandy\ voucher\ benefit\ membership|bandy\ voucher\ benefits\ membership|bandy\ voucher\ benefit\ subscription|bandy\ voucher\ benefits\ subscription|bandy\ voucher\ benefit\ \$1500|bandy\ voucher\ benefits\ \$1500|bandy\ voucher\ benefit\ worth\ \$1500|bandy\ voucher\ benefits\ worth\ \$1500|bandy\ voucher\ benefit\ up\ to\ \$1500|bandy\ voucher\ benefits\ up\ to\ \$1500|bandy\ voucher\ benefit\ \$225|bandy\ voucher\ benefits\ \$225|bandy\ voucher\ benefit\ \$275|bandy\ voucher\ benefits\ \$275|bandy\ voucher\ benefit\ is\ included|bandy\ voucher\ benefits\ are\ included|bandy\ voucher\ benefit\ is\ provided|bandy\ voucher\ benefits\ are\ provided|bandy\ voucher\ benefit\ \-\ included|bandy\ voucher\ benefits\ \-\ included|bandy\ voucher\ benefit\ \-\ provided|bandy\ voucher\ benefits\ \-\ provided|a\ monthly\ bandy\ voucher\ benefit|a\ monthly\ bandy\ voucher\ benefits|the\ monthly\ bandy\ voucher\ benefit|bandy\ voucher\ benefit\ per\ month|bandy\ voucher\ benefits\ per\ month|bandy\ voucher\ benefit\ per\ year|bandy\ voucher\ benefits\ per\ year|bandy\ voucher\ benefit\ \(worth\ \$100\)|bandy\ voucher\ benefits\ \(worth\ \$100\)|bandy\ voucher\ benefit\ \&\ more|bandy\ voucher\ benefits\ \&\ more|bandy\ voucher\ benefit\ from\ day\ one|bandy\ voucher\ benefits\ from\ day\ one|bandy\ voucher\ benefit\ for\ every\ employee|bandy\ voucher\ benefits\ for\ every\ employee|bandy\ voucher\ benefit\ for\ each\ employee|bandy\ voucher\ benefits\ for\ each\ employee|bandy\ voucher\ benefit\ for\ every\ worker|bandy\ voucher\ benefits\ for\ every\ worker|bandy\ voucher\ benefit\ for\ each\ worker|bandy\ voucher\ benefits\ for\ each\ worker|bandy\ voucher\ benefit\ for\ employee|bandy\ voucher\ benefits\ for\ employee|bandy\ voucher\ benefit\ for\ worker|bandy\ voucher\ benefits\ for\ worker|bandy\ voucher\ benefit\ for\ all\ the\ staff|bandy\ voucher\ benefits\ for\ all\ the\ staff|bandy\ voucher\ benefit\ for\ all\ the\ employees|bandy\ voucher\ benefits\ for\ all\ the\ employees|bandy\ voucher\ benefit\ perks|bandy\ voucher\ benefits\ perks|bandy\ voucher\ benefit\ weekly|bandy\ voucher\ benefits\ weekly|bandy\ voucher\ benefit\ \$700|bandy\ voucher\ benefits\ \$700|bandy\ voucher\ benefit\ \$500|bandy\ voucher\ benefits\ \$500|bandy\ voucher\ benefit\ worth\ \$950|bandy\ voucher\ benefits\ worth\ \$950|bandy\ voucher\ benefit\ worth\ \$700|bandy\ voucher\ benefits\ worth\ \$700|bandy\ voucher\ benefit\ up\ to\ \$700|bandy\ voucher\ benefits\ up\ to\ \$700|bandy\ voucher\ benefit\ for\ sons|bandy\ voucher\ benefits\ for\ sons|bandy\ voucher\ benefit\ for\ daughters|bandy\ voucher\ benefits\ for\ daughters|bandy\ voucher\ benefit\ for\ siblings|bandy\ voucher\ benefits\ for\ siblings|bandy\ voucher\ benefit\ for\ brothers|bandy\ voucher\ benefits\ for\ brothers|bandy\ voucher\ benefit\ for\ sisters|bandy\ voucher\ benefits\ for\ sisters|bandy\ voucher\ benefit\ for\ husbands|bandy\ voucher\ benefits\ for\ husbands|bandy\ voucher\ benefit\ for\ wives|bandy\ voucher\ benefits\ for\ wives|bandy\ voucher\ benefit\ for\ grandchildren|bandy\ voucher\ benefits\ for\ grandchildren|bandy\ voucher\ benefit\ for\ nieces|bandy\ voucher\ benefits\ for\ nieces|bandy\ voucher\ benefit\ for\ nephews|bandy\ voucher\ benefits\ for\ nephews|bandy\ voucher\ benefit\ for\ uncles|bandy\ voucher\ benefits\ for\ uncles|bandy\ voucher\ benefit\ for\ aunts|bandy\ voucher\ benefits\ for\ aunts|bandy\ voucher\ benefit\ for\ cousins|bandy\ voucher\ benefits\ for\ cousins|bandy\ voucher\ benefit\ wallet|bandy\ voucher\ benefits\ wallet|bandy\ voucher\ benefit\ gift|bandy\ voucher\ benefits\ gift|bandy\ voucher\ benefit\ coupon|bandy\ voucher\ benefits\ coupon|bandy\ voucher\ benefit\ deal|bandy\ voucher\ benefits\ deal|bandy\ voucher\ benefit\ credit\ card|bandy\ voucher\ benefits\ credit\ card|bandy\ voucher\ benefit\ gift\ card|bandy\ voucher\ benefits\ gift\ card|bandy\ voucher\ benefit\ \$2000|bandy\ voucher\ benefits\ \$2000|bandy\ voucher\ benefit\ worth\ \$2000|bandy\ voucher\ benefits\ worth\ \$2000|bandy\ voucher\ benefit\ up\ to\ \$2000|bandy\ voucher\ benefits\ up\ to\ \$2000|bandy\ voucher\ benefit\ \$325|bandy\ voucher\ benefits\ \$325|bandy\ voucher\ benefit\ \$375|bandy\ voucher\ benefits\ \$375|bandy\ voucher\ benefit…|bandy\ voucher\ benefits…|bandy\ voucher\ benefit\ …|bandy\ voucher\ benefits\ …|bandy\ voucher\ benefit\-|bandy\ voucher\ benefits\-|bandy\ voucher\ benefit\ \-|bandy\ voucher\ benefits\ \-|bandy\ voucher\ benefit–|bandy\ voucher\ benefits–|bandy\ voucher\ benefit—|bandy\ voucher\ benefits—|bandy\ voucher\ benefit\ wallet\ for\ employees|bandy\ voucher\ benefits\ wallet\ for\ employees|bandy\ voucher\ benefit\ wallet\ for\ staff|bandy\ voucher\ benefits\ wallet\ for\ staff|bandy\ voucher\ benefit\ for\ in\-laws|bandy\ voucher\ benefits\ for\ in\-laws|bandy\ voucher\ benefit\ for\ stepchildren|bandy\ voucher\ benefits\ for\ stepchildren|bandy\ voucher\ benefit\ for\ stepkids|bandy\ voucher\ benefits\ for\ stepkids|bandy\ voucher\ benefit\ for\ foster\ children|bandy\ voucher\ benefits\ for\ foster\ children|bandy\ voucher\ benefit\ for\ adopted\ children|bandy\ voucher\ benefits\ for\ adopted\ children|bandy\ voucher\ benefit\ for\ godchildren|bandy\ voucher\ benefits\ for\ godchildren|bandy\ voucher\ benefit\ for\ grandsons|bandy\ voucher\ benefits\ for\ grandsons|bandy\ voucher\ benefit\ for\ granddaughters|bandy\ voucher\ benefits\ for\ granddaughters|bandy\ voucher\ benefit\ for\ great\-grandchildren|bandy\ voucher\ benefits\ for\ great\-grandchildren|bandy\ voucher\ benefit\ for\ parents\-in\-law|bandy\ voucher\ benefits\ for\ parents\-in\-law|bandy\ voucher\ benefit\ for\ mothers\-in\-law|bandy\ voucher\ benefits\ for\ mothers\-in\-law|bandy\ voucher\ benefit\ for\ fathers\-in\-law|bandy\ voucher\ benefits\ for\ fathers\-in\-law|bandy\ voucher\ benefit\ for\ sisters\-in\-law|bandy\ voucher\ benefits\ for\ sisters\-in\-law|bandy\ voucher\ benefit\ for\ brothers\-in\-law|bandy\ voucher\ benefits\ for\ brothers\-in\-law|bandy\ voucher\ benefit\ check|bandy\ voucher\ benefits\ check|bandy\ voucher\ benefit\ payout|bandy\ voucher\ benefits\ payout|bandy\ voucher\ benefit\ app|bandy\ voucher\ benefits\ app|bandy\ voucher\ benefit\ portal|bandy\ voucher\ benefits\ portal|bandy\ voucher\ benefit\ account|bandy\ voucher\ benefits\ account|bandy\ voucher\ benefit\ balance|bandy\ voucher\ benefits\ balance|bandy\ voucher\ benefit\ \$2500|bandy\ voucher\ benefits\ \$2500|bandy\ voucher\ benefit\ worth\ \$2500|bandy\ voucher\ benefits\ worth\ \$2500|bandy\ voucher\ benefit\ up\ to\ \$2500|bandy\ voucher\ benefits\ up\ to\ \$2500|bandy\ voucher\ benefit\ \$100|bandy\ voucher\ benefits\ \$100|bandy\ voucher\ benefit\ \$425|bandy\ voucher\ benefits\ \$425|bandy\ voucher\ benefit\ \$475|bandy\ voucher\ benefits\ \$475|bandy\ voucher\ benefit\ each\ month|bandy\ voucher\ benefits\ each\ month|bandy\ voucher\ benefit\ every\ month|bandy\ voucher\ benefits\ every\ month|bandy\ voucher\ benefit\ each\ year|bandy\ voucher\ benefits\ each\ year|bandy\ voucher\ benefit\ every\ year|bandy\ voucher\ benefits\ every\ year|bandy\ voucher\ benefit\ each\ week|bandy\ voucher\ benefits\ each\ week|bandy\ voucher\ benefit\ every\ week|bandy\ voucher\ benefits\ every\ week|bandy\ voucher\ benefit\ each\ day|bandy\ voucher\ benefits\ each\ day|bandy\ voucher\ benefit\ every\ day|bandy\ voucher\ benefits\ every\ day|bandy\ voucher\ benefit\ per\ week|bandy\ voucher\ benefits\ per\ week|bandy\ voucher\ benefit\ per\ day|bandy\ voucher\ benefits\ per\ day|bandy\ voucher\ benefit;|bandy\ voucher\ benefits;|bandy\ voucher\ benefit,|bandy\ voucher\ benefits,|bandy\ voucher\ benefit\ check\ for\ employees|bandy\ voucher\ benefits\ check\ for\ employees|bandy\ voucher\ benefit\ account\ for\ staff|bandy\ voucher\ benefits\ account\ for\ staff|free\ bandy\ voucher\ benefits\ for\ all\ staff|free\ bandy\ voucher\ benefit\ for\ all\ employees|free\ bandy\ voucher\ benefits\ for\ all\ employees|free\ bandy\ voucher\ benefits\ for\ team|free\ bandy\ voucher\ benefit\ for\ volunteers|free\ bandy\ voucher\ benefits\ for\ volunteers|free\ bandy\ voucher\ benefit\ for\ workers|free\ bandy\ voucher\ benefits\ for\ workers|free\ bandy\ voucher\ benefit\ for\ everyone|free\ bandy\ voucher\ benefits\ for\ everyone|free\ bandy\ voucher\ benefit\ for\ team\ members|free\ bandy\ voucher\ benefits\ for\ team\ members|free\ bandy\ voucher\ benefit\ for\ colleagues|free\ bandy\ voucher\ benefits\ for\ colleagues|includes\ bandy\ voucher\ benefit\ for\ staff|includes\ bandy\ voucher\ benefits\ for\ staff|includes\ bandy\ voucher\ benefit\ for\ employees|includes\ bandy\ voucher\ benefits\ for\ employees|includes\ bandy\ voucher\ benefit\ for\ all\ staff|includes\ bandy\ voucher\ benefits\ for\ all\ staff|includes\ bandy\ voucher\ benefit\ for\ all\ employees|includes\ bandy\ voucher\ benefits\ for\ all\ employees|includes\ bandy\ voucher\ benefit\ for\ team|includes\ bandy\ voucher\ benefits\ for\ team|includes\ bandy\ voucher\ benefit\ for\ volunteers|includes\ bandy\ voucher\ benefits\ for\ volunteers|includes\ bandy\ voucher\ benefit\ for\ workers|includes\ bandy\ voucher\ benefits\ for\ workers|includes\ bandy\ voucher\ benefit\ for\ everyone|includes\ bandy\ voucher\ benefits\ for\ everyone|includes\ bandy\ voucher\ benefit\ for\ team\ members|includes\ bandy\ voucher\ benefits\ for\ team\ members|includes\ bandy\ voucher\ benefit\ for\ colleagues|includes\ bandy\ voucher\ benefits\ for\ colleagues|with\ bandy\ voucher\ benefit\ for\ staff|with\ bandy\ voucher\ benefits\ for\ staff|with\ bandy\ voucher\ benefit\ for\ employees|with\ bandy\ voucher\ benefits\ for\ employees|with\ bandy\ voucher\ benefit\ for\ all\ staff|with\ bandy\ voucher\ benefits\ for\ all\ staff|with\ bandy\ voucher\ benefit\ for\ all\ employees|with\ bandy\ voucher\ benefits\ for\ all\ employees|with\ bandy\ voucher\ benefit\ for\ team|with\ bandy\ voucher\ benefits\ for\ team|with\ bandy\ voucher\ benefit\ for\ volunteers|with\ bandy\ voucher\ benefits\ for\ volunteers|with\ bandy\ voucher\ benefit\ for\ workers|with\ bandy\ voucher\ benefits\ for\ workers|with\ bandy\ voucher\ benefit\ for\ everyone|with\ bandy\ voucher\ benefits\ for\ everyone|with\ bandy\ voucher\ benefit\ for\ team\ members|with\ bandy\ voucher\ benefits\ for\ team\ members|with\ bandy\ voucher\ benefit\ for\ colleagues|with\ bandy\ voucher\ benefits\ for\ colleagues|our\ bandy\ voucher\ benefits\ for\ employees|our\ bandy\ voucher\ benefit\ for\ all\ staff|our\ bandy\ voucher\ benefits\ for\ all\ staff|our\ bandy\ voucher\ benefit\ for\ all\ employees|our\ bandy\ voucher\ benefits\ for\ all\ employees|our\ bandy\ voucher\ benefits\ for\ team|our\ bandy\ voucher\ benefit\ for\ volunteers|our\ bandy\ voucher\ benefits\ for\ volunteers|our\ bandy\ voucher\ benefit\ for\ workers|our\ bandy\ voucher\ benefits\ for\ workers|our\ bandy\ voucher\ benefit\ for\ everyone|our\ bandy\ voucher\ benefits\ for\ everyone|our\ bandy\ voucher\ benefit\ for\ team\ members|our\ bandy\ voucher\ benefits\ for\ team\ members|our\ bandy\ voucher\ benefit\ for\ colleagues|our\ bandy\ voucher\ benefits\ for\ colleagues|your\ bandy\ voucher\ benefits\ for\ staff|your\ bandy\ voucher\ benefit\ for\ employees|your\ bandy\ voucher\ benefits\ for\ employees|your\ bandy\ voucher\ benefit\ for\ all\ staff|your\ bandy\ voucher\ benefits\ for\ all\ staff|your\ bandy\ voucher\ benefit\ for\ all\ employees|your\ bandy\ voucher\ benefits\ for\ all\ employees|your\ bandy\ voucher\ benefit\ for\ team|your\ bandy\ voucher\ benefits\ for\ team|your\ bandy\ voucher\ benefit\ for\ volunteers|your\ bandy\ voucher\ benefits\ for\ volunteers|your\ bandy\ voucher\ benefit\ for\ workers|your\ bandy\ voucher\ benefits\ for\ workers|your\ bandy\ voucher\ benefit\ for\ everyone|your\ bandy\ voucher\ benefits\ for\ everyone|your\ bandy\ voucher\ benefit\ for\ team\ members|your\ bandy\ voucher\ benefits\ for\ team\ members|your\ bandy\ voucher\ benefit\ for\ colleagues|your\ bandy\ voucher\ benefits\ for\ colleagues|bandy\ voucher\ benefit\ for\ widows|bandy\ voucher\ benefits\ for\ widows|bandy\ voucher\ benefit\ for\ widowers|bandy\ voucher\ benefits\ for\ widowers|bandy\ voucher\ benefit\ for\ orphans|bandy\ voucher\ benefits\ for\ orphans|bandy\ voucher\ benefit\ for\ foster\ parents|bandy\ voucher\ benefits\ for\ foster\ parents|bandy\ voucher\ benefit\ for\ single\ parents|bandy\ voucher\ benefits\ for\ single\ parents|bandy\ voucher\ benefit\ for\ new\ parents|bandy\ voucher\ benefits\ for\ new\ parents|bandy\ voucher\ benefit\ for\ expecting\ mothers|bandy\ voucher\ benefits\ for\ expecting\ mothers|bandy\ voucher\ benefit\ for\ pregnant\ women|bandy\ voucher\ benefits\ for\ pregnant\ women|bandy\ voucher\ benefit\ helpline|bandy\ voucher\ benefits\ helpline|bandy\ voucher\ benefit\ hotline|bandy\ voucher\ benefits\ hotline|bandy\ voucher\ benefit\ center|bandy\ voucher\ benefits\ center|bandy\ voucher\ benefit\ centre|bandy\ voucher\ benefits\ centre|bandy\ voucher\ benefit\ office|bandy\ voucher\ benefits\ office|bandy\ voucher\ benefit\ desk|bandy\ voucher\ benefits\ desk|bandy\ voucher\ benefit\ line|bandy\ voucher\ benefits\ line|bandy\ voucher\ benefit\ \$3000|bandy\ voucher\ benefits\ \$3000|bandy\ voucher\ benefit\ worth\ \$3000|bandy\ voucher\ benefits\ worth\ \$3000|bandy\ voucher\ benefit\ up\ to\ \$3000|bandy\ voucher\ benefits\ up\ to\ \$3000|bandy\ voucher\ benefit\ \$525|bandy\ voucher\ benefits\ \$525|bandy\ voucher\ benefit\ \$575|bandy\ voucher\ benefits\ \$575|bandy\ voucher\ benefit\ twice\ a\ month|bandy\ voucher\ benefits\ twice\ a\ month|bandy\ voucher\ benefit\ twice\ a\ year|bandy\ voucher\ benefits\ twice\ a\ year|bandy\ voucher\ benefit\ once\ a\ month|bandy\ voucher\ benefits\ once\ a\ month|bandy\ voucher\ benefit\ once\ a\ year|bandy\ voucher\ benefits\ once\ a\ year|bandy\ voucher\ benefit\.\.|bandy\ voucher\ benefits\.\.|free\ bandy\-voucher\ benefit|free\ bandy\-voucher\ benefits|includes\ bandy\-voucher\ benefit|includes\ bandy\-voucher\ benefits|with\ bandy\-voucher\ benefit|with\ bandy\-voucher\ benefits|our\ bandy\-voucher\ benefit|our\ bandy\-voucher\ benefits|your\ bandy\-voucher\ benefit|your\ bandy\-voucher\ benefits|a\ bandy\-voucher\ benefits|the\ bandy\-voucher\ benefit|monthly\ bandy\-voucher\ benefit|monthly\ bandy\-voucher\ benefits|annual\ bandy\-voucher\ benefit|annual\ bandy\-voucher\ benefits|generous\ bandy\-voucher\ benefit|generous\ bandy\-voucher\ benefits|paid\ bandy\-voucher\ benefit|paid\ bandy\-voucher\ benefits|bandy\-voucher\ benefits\ for\ employees|bandy\-voucher\ benefits\ for\ all\ staff|bandy\-voucher\ benefits\ for\ all\ employees|bandy\-voucher\ benefits\ for\ team|bandy\-voucher\ benefit\ for\ volunteers|bandy\-voucher\ benefits\ for\ volunteers|bandy\-voucher\ benefit\ for\ workers|bandy\-voucher\ benefits\ for\ workers|bandy\-voucher\ benefit\ for\ everyone|bandy\-voucher\ benefits\ for\ everyone|bandy\-voucher\ benefit\ for\ team\ members|bandy\-voucher\ benefits\ for\ team\ members|bandy\-voucher\ benefit\ for\ colleagues|bandy\-voucher\ benefits\ for\ colleagues|bandy\-voucher\ benefit\ for\ contractors|bandy\-voucher\ benefits\ for\ contractors|bandy\-voucher\ benefit\ for\ interns|bandy\-voucher\ benefits\ for\ interns|bandy\-voucher\ benefit\ package|bandy\-voucher\ benefits\ package|bandy\-voucher\ benefit\ scheme|bandy\-voucher\ benefits\ scheme|bandy\-voucher\ benefit\ policy|bandy\-voucher\ benefits\ policy|bandy\-voucher\ benefit\ perk|bandy\-voucher\ benefits\ perk|bandy\-voucher\ benefit\ options|bandy\-voucher\ benefits\ options|bandy\ voucher\ benefit\ \$3500|bandy\ voucher\ benefits\ \$3500|bandy\ voucher\ benefit\ worth\ \$3500|bandy\ voucher\ benefits\ worth\ \$3500|bandy\ voucher\ benefit\ up\ to\ \$3500|bandy\ voucher\ benefits\ up\ to\ \$3500|bandy\ voucher\ benefit\ \$625|bandy\ voucher\ benefits\ \$625|bandy\ voucher\ benefit\ \$675|bandy\ voucher\ benefits\ \$675|bandy\ voucher\ benefit\ for\ stepparents|bandy\ voucher\ benefits\ for\ stepparents|bandy\ voucher\ benefit\ for\ stepmothers|bandy\ voucher\ benefits\ for\ stepmothers|bandy\ voucher\ benefit\ for\ stepfathers|bandy\ voucher\ benefits\ for\ stepfathers|bandy\ voucher\ benefit\ for\ godparents|bandy\ voucher\ benefits\ for\ godparents|bandy\ voucher\ benefit\ for\ godmothers|bandy\ voucher\ benefits\ for\ godmothers|bandy\ voucher\ benefit\ for\ godfathers|bandy\ voucher\ benefits\ for\ godfathers|bandy\ voucher\ benefit\ for\ boyfriends|bandy\ voucher\ benefits\ for\ boyfriends|bandy\ voucher\ benefit\ for\ girlfriends|bandy\ voucher\ benefits\ for\ girlfriends|bandy\ voucher\ benefit\ marketplace|bandy\ voucher\ benefits\ marketplace|bandy\ voucher\ benefit\ store|bandy\ voucher\ benefits\ store|bandy\ voucher\ benefit\ shop|bandy\ voucher\ benefits\ shop|bandy\ voucher\ benefit\ catalog|bandy\ voucher\ benefits\ catalog|bandy\ voucher\ benefit\ catalogue|bandy\ voucher\ benefits\ catalogue|bandy\ voucher\ benefit\ directory|bandy\ voucher\ benefits\ directory|bandy\ voucher\ benefit\ guide|bandy\ voucher\ benefits\ guide|bandy\ voucher\ benefit\ handbook|bandy\ voucher\ benefits\ handbook|bandy\ voucher\ benefit\ every\ other\ month|bandy\ voucher\ benefits\ every\ other\ month|bandy\ voucher\ benefit\ every\ other\ year|bandy\ voucher\ benefits\ every\ other\ year|bandy\ voucher\ benefit\ every\ other\ week|bandy\ voucher\ benefits\ every\ other\ week|bandy\ voucher\ benefit\ twice\ weekly|bandy\ voucher\ benefits\ twice\ weekly|bandy\ voucher\ benefit\ twice\ monthly|bandy\ voucher\ benefits\ twice\ monthly|bandy\ voucher\ benefit\ twice\ yearly|bandy\ voucher\ benefits\ twice\ yearly|bandy\ voucher\ benefit\ once\ weekly|bandy\ voucher\ benefits\ once\ weekly|bandy\ voucher\ benefits\.\.\.|"bandy\ voucher\ benefit"|"bandy\ voucher\ benefits"|'bandy\ voucher\ benefit'|'bandy\ voucher\ benefits'|“bandy\ voucher\ benefit”|“bandy\ voucher\ benefits”|‘bandy\ voucher\ benefit’|‘bandy\ voucher\ benefits’|\[bandy\ voucher\ benefit\]|\[bandy\ voucher\ benefits\]|\{bandy\ voucher\ benefit\}|\{bandy\ voucher\ benefits\}|«bandy\ voucher\ benefit»|«bandy\ voucher\ benefits»|\(bandy\ voucher\ benefit|\(bandy\ voucher\ benefits|\[bandy\ voucher\ benefit|\[bandy\ voucher\ benefits|bandy​\ voucher\ benefit|bandy​\ voucher\ benefits|bandy\ voucher\ bene​fit|bandy\ voucher\ bene​fits|bandy‌\ voucher\ benefit|bandy‌\ voucher\ benefits|bandy\ voucher\ bene‌fit|bandy\ voucher\ bene‌fits|bandy‍\ voucher\ benefit|bandy‍\ voucher\ benefits|bandy\ voucher\ bene‍fit|bandy\ voucher\ bene‍fits|bandy­\ voucher\ benefit|bandy­\ voucher\ benefits|bandy\ voucher\ bene­fit|bandy\ voucher\ bene­fits|bandy⁠\ voucher\ benefit|bandy⁠\ voucher\ benefits|bandy\ voucher\ bene⁠fit|bandy\ voucher\ bene⁠fits|bandy﻿\ voucher\ benefit|bandy﻿\ voucher\ benefits|bandy\ voucher\ bene﻿fit|bandy\ voucher\ bene﻿fits|bandy\ voucher\ benefit\ \&\ perks|bandy\ voucher\ benefits\ \&\ perks|bandy\ voucher\ benefit\ \+\ perks|bandy\ voucher\ benefits\ \+\ perks|bandy\ voucher\ benefit\ \&\ benefits|bandy\ voucher\ benefits\ \&\ benefits|bandy\ voucher\ benefit\ \+\ benefits|bandy\ voucher\ benefits\ \+\ benefits|bandy\ voucher\ benefit\ \&\ extras|bandy\ voucher\ benefits\ \&\ extras|bandy\ voucher\ benefit\ \+\ extras|bandy\ voucher\ benefits\ \+\ extras|plus\ bandy\ voucher\ benefit|plus\ bandy\ voucher\ benefits|plus\ bandy\ voucher\ benefit\ program|plus\ bandy\ voucher\ benefits\ program|also\ bandy\ voucher\ benefit|also\ bandy\ voucher\ benefits|also\ bandy\ voucher\ benefit\ program|also\ bandy\ voucher\ benefits\ program|our\ bandy\ voucher\ benefit\ scheme|our\ bandy\ voucher\ benefits\ scheme|our\ bandy\ voucher\ benefit\ perk|our\ bandy\ voucher\ benefits\ perk|your\ bandy\ voucher\ benefits\ program|your\ bandy\ voucher\ benefits\ plan|your\ bandy\ voucher\ benefit\ package|your\ bandy\ voucher\ benefits\ package|your\ bandy\ voucher\ benefit\ scheme|your\ bandy\ voucher\ benefits\ scheme|your\ bandy\ voucher\ benefit\ perk|your\ bandy\ voucher\ benefits\ perk|the\ bandy\ voucher\ benefits\ program|the\ bandy\ voucher\ benefits\ scheme|the\ bandy\ voucher\ benefits\ perk|a\ bandy\ voucher\ benefits\ scheme|a\ bandy\ voucher\ benefits\ perk|free\ bandy\ voucher\ benefit\ package|free\ bandy\ voucher\ benefits\ package|free\ bandy\ voucher\ benefit\ scheme|free\ bandy\ voucher\ benefits\ scheme|free\ bandy\ voucher\ benefit\ perk|free\ bandy\ voucher\ benefits\ perk|staff\ bandy\ voucher\ benefits\ program|staff\ bandy\ voucher\ benefit\ plan|staff\ bandy\ voucher\ benefits\ plan|staff\ bandy\ voucher\ benefit\ package|staff\ bandy\ voucher\ benefits\ package|staff\ bandy\ voucher\ benefit\ scheme|staff\ bandy\ voucher\ benefits\ scheme|staff\ bandy\ voucher\ benefit\ perk|staff\ bandy\ voucher\ benefits\ perk|employee\ bandy\ voucher\ benefits\ plan|employee\ bandy\ voucher\ benefit\ package|employee\ bandy\ voucher\ benefits\ package|employee\ bandy\ voucher\ benefit\ scheme|employee\ bandy\ voucher\ benefits\ scheme|employee\ bandy\ voucher\ benefit\ perk|employee\ bandy\ voucher\ benefits\ perk|monthly\ bandy\ voucher\ benefit\ scheme|monthly\ bandy\ voucher\ benefits\ scheme|monthly\ bandy\ voucher\ benefit\ perk|monthly\ bandy\ voucher\ benefits\ perk|annual\ bandy\ voucher\ benefits\ program|annual\ bandy\ voucher\ benefits\ plan|annual\ bandy\ voucher\ benefits\ package|annual\ bandy\ voucher\ benefit\ scheme|annual\ bandy\ voucher\ benefits\ scheme|annual\ bandy\ voucher\ benefit\ perk|annual\ bandy\ voucher\ benefits\ perk|generous\ bandy\ voucher\ benefits\ plan|generous\ bandy\ voucher\ benefits\ package|generous\ bandy\ voucher\ benefit\ scheme|generous\ bandy\ voucher\ benefits\ scheme|generous\ bandy\ voucher\ benefit\ perk|generous\ bandy\ voucher\ benefits\ perk|paid\ bandy\ voucher\ benefit\ program|paid\ bandy\ voucher\ benefits\ program|paid\ bandy\ voucher\ benefit\ plan|paid\ bandy\ voucher\ benefits\ plan|paid\ bandy\ voucher\ benefit\ package|paid\ bandy\ voucher\ benefits\ package|paid\ bandy\ voucher\ benefit\ scheme|paid\ bandy\ voucher\ benefits\ scheme|paid\ bandy\ voucher\ benefit\ perk|paid\ bandy\ voucher\ benefits\ perk|includes\ bandy\ voucher\ benefits\ program|includes\ bandy\ voucher\ benefit\ plan|includes\ bandy\ voucher\ benefits\ plan|includes\ bandy\ voucher\ benefit\ package|includes\ bandy\ voucher\ benefits\ package|includes\ bandy\ voucher\ benefit\ scheme|includes\ bandy\ voucher\ benefits\ scheme|includes\ bandy\ voucher\ benefit\ perk|includes\ bandy\ voucher\ benefits\ perk|with\ bandy\ voucher\ benefit\ program|with\ bandy\ voucher\ benefits\ program|with\ bandy\ voucher\ benefit\ plan|with\ bandy\ voucher\ benefits\ plan|with\ bandy\ voucher\ benefit\ package|with\ bandy\ voucher\ benefits\ package|with\ bandy\ voucher\ benefit\ scheme|with\ bandy\ voucher\ benefits\ scheme|with\ bandy\ voucher\ benefit\ perk|with\ bandy\ voucher\ benefits\ perk|bandy\ voucher\ benefit\ for\ fiances|bandy\ voucher\ benefits\ for\ fiances|bandy\ voucher\ benefit\ for\ fiancees|bandy\ voucher\ benefits\ for\ fiancees|bandy\ voucher\ benefit\ for\ roommates|bandy\ voucher\ benefits\ for\ roommates|bandy\ voucher\ benefit\ for\ housemates|bandy\ voucher\ benefits\ for\ housemates|bandy\ voucher\ benefit\ for\ neighbors|bandy\ voucher\ benefits\ for\ neighbors|bandy\ voucher\ benefit\ for\ neighbours|bandy\ voucher\ benefits\ for\ neighbours|bandy\ voucher\ benefit\ for\ guests|bandy\ voucher\ benefits\ for\ guests|bandy\ voucher\ benefit\ for\ visitors|bandy\ voucher\ benefits\ for\ visitors|bandy\ voucher\ benefit\ lounge|bandy\ voucher\ benefits\ lounge|bandy\ voucher\ benefit\ room|bandy\ voucher\ benefits\ room|bandy\ voucher\ benefit\ space|bandy\ voucher\ benefits\ space|bandy\ voucher\ benefit\ area|bandy\ voucher\ benefits\ area|bandy\ voucher\ benefit\ zone|bandy\ voucher\ benefits\ zone|bandy\ voucher\ benefit\ corner|bandy\ voucher\ benefits\ corner|bandy\ voucher\ benefit\ hub|bandy\ voucher\ benefits\ hub|bandy\ voucher\ benefit\ club|bandy\ voucher\ benefits\ club|bandy\ voucher\ benefit\ \$4000|bandy\ voucher\ benefits\ \$4000|bandy\ voucher\ benefit\ worth\ \$4000|bandy\ voucher\ benefits\ worth\ \$4000|bandy\ voucher\ benefit\ up\ to\ \$4000|bandy\ voucher\ benefits\ up\ to\ \$4000|bandy\ voucher\ benefit\ \$725|bandy\ voucher\ benefits\ \$725|bandy\ voucher\ benefit\ \$775|bandy\ voucher\ benefits\ \$775|bandy\ voucher\ benefit\ every\ fortnight|bandy\ voucher\ benefits\ every\ fortnight|bandy\ voucher\ benefit\ fortnightly|bandy\ voucher\ benefits\ fortnightly|bandy\ voucher\ benefit\ biweekly|bandy\ voucher\ benefits\ biweekly|bandy\ voucher\ benefit\ every\ two\ weeks|bandy\ voucher\ benefits\ every\ two\ weeks|bandy\ voucher\ benefit\ every\ two\ months|bandy\ voucher\ benefits\ every\ two\ months|bandy\ voucher\ benefit\~|bandy\ voucher\ benefits\~|bandy\ voucher\ benefit\*|bandy\ voucher\ benefits\*|bandy\ voucher\ benefit\ for\ landlords|bandy\ voucher\ benefits\ for\ landlords|bandy\ voucher\ benefit\ for\ landladies|bandy\ voucher\ benefits\ for\ landladies|bandy\ voucher\ benefit\ for\ tenants|bandy\ voucher\ benefits\ for\ tenants|bandy\ voucher\ benefit\ for\ renters|bandy\ voucher\ benefits\ for\ renters|bandy\ voucher\ benefit\ for\ homeowners|bandy\ voucher\ benefits\ for\ homeowners|bandy\ voucher\ benefit\ for\ residents|bandy\ voucher\ benefits\ for\ residents|bandy\ voucher\ benefit\ for\ occupants|bandy\ voucher\ benefits\ for\ occupants|bandy\ voucher\ benefit\ for\ dwellers|bandy\ voucher\ benefits\ for\ dwellers|bandy\ voucher\ benefit\ for\ lodgers|bandy\ voucher\ benefits\ for\ lodgers|bandy\ voucher\ benefit\ for\ boarders|bandy\ voucher\ benefits\ for\ boarders|bandy\ voucher\ benefit\ arena|bandy\ voucher\ benefits\ arena|bandy\ voucher\ benefit\ stadium|bandy\ voucher\ benefits\ stadium|bandy\ voucher\ benefit\ venue|bandy\ voucher\ benefits\ venue|bandy\ voucher\ benefit\ campus|bandy\ voucher\ benefits\ campus|bandy\ voucher\ benefit\ facility|bandy\ voucher\ benefits\ facility|bandy\ voucher\ benefit\ complex|bandy\ voucher\ benefits\ complex|bandy\ voucher\ benefit\ pavilion|bandy\ voucher\ benefits\ pavilion|bandy\ voucher\ benefit\ terrace|bandy\ voucher\ benefits\ terrace|bandy\ voucher\ benefit\ balcony|bandy\ voucher\ benefits\ balcony|bandy\ voucher\ benefit\ deck|bandy\ voucher\ benefits\ deck|bandy\ voucher\ benefit\ patio|bandy\ voucher\ benefits\ patio|bandy\ voucher\ benefit\ \$4500|bandy\ voucher\ benefits\ \$4500|bandy\ voucher\ benefit\ worth\ \$4500|bandy\ voucher\ benefits\ worth\ \$4500|bandy\ voucher\ benefit\ up\ to\ \$4500|bandy\ voucher\ benefits\ up\ to\ \$4500|bandy\ voucher\ benefit\ \$825|bandy\ voucher\ benefits\ \$825|bandy\ voucher\ benefit\ \$875|bandy\ voucher\ benefits\ \$875|bandy\ voucher\ benefit\ each\ quarter|bandy\ voucher\ benefits\ each\ quarter|bandy\ voucher\ benefit\ per\ quarter|bandy\ voucher\ benefits\ per\ quarter|bandy\ voucher\ benefit\ every\ semester|bandy\ voucher\ benefits\ every\ semester|bandy\ voucher\ benefit\ each\ semester|bandy\ voucher\ benefits\ each\ semester|bandy\ voucher\ benefit\ per\ semester|bandy\ voucher\ benefits\ per\ semester|bandy\ voucher\ benefit\ every\ trimester|bandy\ voucher\ benefits\ every\ trimester|bandy\ voucher\ benefit\^|bandy\ voucher\ benefits\^|bandy\ voucher\ benefit\#|bandy\ voucher\ benefits\#|bandy\ voucher\ benefit@|bandy\ voucher\ benefits@|•bandy\ voucher\ benefit|•bandy\ voucher\ benefits|\*\ bandy\ voucher\ benefit|\*\ bandy\ voucher\ benefits|>\ bandy\ voucher\ benefit|>\ bandy\ voucher\ benefits|—\ bandy\ voucher\ benefit|—\ bandy\ voucher\ benefits|–\ bandy\ voucher\ benefit|–\ bandy\ voucher\ benefits|enjoy\ bandy\ voucher\ benefit|enjoy\ bandy\ voucher\ benefits|enjoy\ bandy\ voucher\ benefit\ program|enjoy\ bandy\ voucher\ benefits\ program|get\ bandy\ voucher\ benefit|get\ bandy\ voucher\ benefits|get\ bandy\ voucher\ benefit\ program|get\ bandy\ voucher\ benefits\ program|receive\ bandy\ voucher\ benefit|receive\ bandy\ voucher\ benefits|receive\ bandy\ voucher\ benefit\ program|receive\ bandy\ voucher\ benefits\ program|offering\ bandy\ voucher\ benefit|offering\ bandy\ voucher\ benefits|offering\ bandy\ voucher\ benefit\ program|offering\ bandy\ voucher\ benefits\ program|providing\ bandy\ voucher\ benefit|providing\ bandy\ voucher\ benefits|providing\ bandy\ voucher\ benefit\ program|providing\ bandy\ voucher\ benefits\ program|featuring\ bandy\ voucher\ benefit|featuring\ bandy\ voucher\ benefits|featuring\ bandy\ voucher\ benefit\ program|featuring\ bandy\ voucher\ benefits\ program|bandy\ voucher\ benefit\ \&\ rewards|bandy\ voucher\ benefits\ \&\ rewards|bandy\ voucher\ benefit\ \+\ rewards|bandy\ voucher\ benefits\ \+\ rewards|bandy\ voucher\ benefit\ \&\ savings|bandy\ voucher\ benefits\ \&\ savings|bandy\ voucher\ benefit\ \+\ savings|bandy\ voucher\ benefits\ \+\ savings|bandy\ voucher\ benefit\ \&\ discounts|bandy\ voucher\ benefits\ \&\ discounts|bandy\ voucher\ benefit\ \+\ discounts|bandy\ voucher\ benefits\ \+\ discounts|‹bandy\ voucher\ benefit›|‹bandy\ voucher\ benefits›|„bandy\ voucher\ benefit“|„bandy\ voucher\ benefits“|〈bandy\ voucher\ benefit〉|〈bandy\ voucher\ benefits〉|​bandy\ voucher\ benefit|​bandy\ voucher\ benefits|bandy\ voucher\ benefit​|bandy\ voucher\ benefits​|⁠bandy\ voucher\ benefit|⁠bandy\ voucher\ benefits|bandy\ voucher\ benefit⁠|bandy\ voucher\ benefits⁠|﻿bandy\ voucher\ benefit|﻿bandy\ voucher\ benefits|bandy\ voucher\ benefit﻿|bandy\ voucher\ benefits﻿|great\ bandy\ voucher\ benefit|great\ bandy\ voucher\ benefits|great\ bandy\ voucher\ benefit\ program|discounted\ bandy\ voucher\ benefit|discounted\ bandy\ voucher\ benefits|discounted\ bandy\ voucher\ benefit\ program|employer\-paid\ bandy\ voucher\ benefit|employer\-paid\ bandy\ voucher\ benefits|employer\-paid\ bandy\ voucher\ benefit\ program|company\-paid\ bandy\ voucher\ benefit|company\-paid\ bandy\ voucher\ benefits|company\-paid\ bandy\ voucher\ benefit\ program|exclusive\ bandy\ voucher\ benefit|exclusive\ bandy\ voucher\ benefits|exclusive\ bandy\ voucher\ benefit\ program|premium\ bandy\ voucher\ benefit|premium\ bandy\ voucher\ benefits|premium\ bandy\ voucher\ benefit\ program|bandy\ voucher\ benefit\ after\ probation|bandy\ voucher\ benefits\ after\ probation|bandy\ voucher\ benefit\ for\ part\-time\ employees|bandy\ voucher\ benefits\ for\ part\-time\ employees|bandy\ voucher\ benefit\ for\ full\-time\ employees|bandy\ voucher\ benefits\ for\ full\-time\ employees|bandy\ voucher\ benefit\?\?|bandy\ voucher\ benefits\?\?|bandy\ voucher\ benefits!\?|bandy\ voucher\ benefit\ for\ customers|bandy\ voucher\ benefits\ for\ customers|bandy\ voucher\ benefit\ for\ clients|bandy\ voucher\ benefits\ for\ clients|bandy\ voucher\ benefits\ for\ members|bandy\ voucher\ benefit\ for\ subscribers|bandy\ voucher\ benefits\ for\ subscribers|bandy\ voucher\ benefit\ for\ patrons|bandy\ voucher\ benefits\ for\ patrons|bandy\ voucher\ benefit\ for\ shoppers|bandy\ voucher\ benefits\ for\ shoppers|bandy\ voucher\ benefit\ for\ buyers|bandy\ voucher\ benefits\ for\ buyers|bandy\ voucher\ benefit\ for\ users|bandy\ voucher\ benefits\ for\ users|bandy\ voucher\ benefit\ studio|bandy\ voucher\ benefits\ studio|bandy\ voucher\ benefit\ gymnasium|bandy\ voucher\ benefits\ gymnasium|bandy\ voucher\ benefit\ courtyard|bandy\ voucher\ benefits\ courtyard|bandy\ voucher\ benefit\ garden|bandy\ voucher\ benefits\ garden|bandy\ voucher\ benefit\ rooftop|bandy\ voucher\ benefits\ rooftop|bandy\ voucher\ benefit\ clubhouse|bandy\ voucher\ benefits\ clubhouse|bandy\ voucher\ benefit\ lodge|bandy\ voucher\ benefits\ lodge|bandy\ voucher\ benefit\ resort|bandy\ voucher\ benefits\ resort|bandy\ voucher\ benefit\ \$5000|bandy\ voucher\ benefits\ \$5000|bandy\ voucher\ benefit\ worth\ \$5000|bandy\ voucher\ benefits\ worth\ \$5000|bandy\ voucher\ benefit\ up\ to\ \$5000|bandy\ voucher\ benefits\ up\ to\ \$5000|bandy\ voucher\ benefit\ \$925|bandy\ voucher\ benefits\ \$925|bandy\ voucher\ benefit\ \$975|bandy\ voucher\ benefits\ \$975|bandy\ voucher\ benefit\ per\ annum|bandy\ voucher\ benefits\ per\ annum|bandy\ voucher\ benefit\ each\ trimester|bandy\ voucher\ benefits\ each\ trimester|bandy\ voucher\ benefit\ per\ trimester|bandy\ voucher\ benefits\ per\ trimester|bandy\ voucher\ benefit\ every\ academic\ year|bandy\ voucher\ benefits\ every\ academic\ year|bandy\ voucher\ benefit\ each\ academic\ year|bandy\ voucher\ benefits\ each\ academic\ year|claim\ bandy\ voucher\ benefit|claim\ bandy\ voucher\ benefits|redeem\ bandy\ voucher\ benefit|redeem\ bandy\ voucher\ benefits|unlock\ bandy\ voucher\ benefit|unlock\ bandy\ voucher\ benefits|access\ bandy\ voucher\ benefit|access\ bandy\ voucher\ benefits|explore\ bandy\ voucher\ benefit|explore\ bandy\ voucher\ benefits|discover\ bandy\ voucher\ benefit|discover\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ \&\ bonuses|bandy\ voucher\ benefits\ \&\ bonuses|bandy\ voucher\ benefit\ \+\ bonuses|bandy\ voucher\ benefits\ \+\ bonuses|bandy\ voucher\ benefit\ \&\ offers|bandy\ voucher\ benefits\ \&\ offers|bandy\ voucher\ benefit\ \+\ offers|bandy\ voucher\ benefits\ \+\ offers|bandy\ voucher\ benefit\ \&\ deals|bandy\ voucher\ benefits\ \&\ deals|bandy\ voucher\ benefit\ \+\ deals|bandy\ voucher\ benefits\ \+\ deals|《bandy\ voucher\ benefit》|《bandy\ voucher\ benefits》|「bandy\ voucher\ benefit」|「bandy\ voucher\ benefits」|【bandy\ voucher\ benefit】|【bandy\ voucher\ benefits】|bandy\ voucher\ benefit%|bandy\ voucher\ benefits%|amazing\ bandy\ voucher\ benefit|amazing\ bandy\ voucher\ benefits|amazing\ bandy\ voucher\ benefit\ program|wonderful\ bandy\ voucher\ benefit|wonderful\ bandy\ voucher\ benefits|wonderful\ bandy\ voucher\ benefit\ program|outstanding\ bandy\ voucher\ benefit|outstanding\ bandy\ voucher\ benefits|outstanding\ bandy\ voucher\ benefit\ program|exceptional\ bandy\ voucher\ benefit|exceptional\ bandy\ voucher\ benefits|exceptional\ bandy\ voucher\ benefit\ program|special\ bandy\ voucher\ benefit|special\ bandy\ voucher\ benefits|special\ bandy\ voucher\ benefit\ program|unique\ bandy\ voucher\ benefit|unique\ bandy\ voucher\ benefits|unique\ bandy\ voucher\ benefit\ program|\$200\ bandy\ voucher\ benefit|\$200\ bandy\ voucher\ benefits|\$500\ bandy\ voucher\ benefit|\$500\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ up\ to\ \$500|bandy\ voucher\ benefits\ up\ to\ \$500|bandy\ voucher\ benefit\ on\ fridays|bandy\ voucher\ benefits\ on\ fridays|bandy\ voucher\ benefit\ on\ weekends|bandy\ voucher\ benefits\ on\ weekends|bandy\ voucher\ benefit\ every\ friday|bandy\ voucher\ benefit\ each\ friday|bandy\ voucher\ benefit\ for\ athletes|bandy\ voucher\ benefits\ for\ athletes|bandy\ voucher\ benefit\ for\ players|bandy\ voucher\ benefits\ for\ players|bandy\ voucher\ benefit\ for\ coaches|bandy\ voucher\ benefits\ for\ coaches|bandy\ voucher\ benefit\ for\ referees|bandy\ voucher\ benefits\ for\ referees|bandy\ voucher\ benefit\ for\ spectators|bandy\ voucher\ benefits\ for\ spectators|bandy\ voucher\ benefit\ for\ fans|bandy\ voucher\ benefits\ for\ fans|bandy\ voucher\ benefit\ for\ supporters|bandy\ voucher\ benefits\ for\ supporters|bandy\ voucher\ benefit\ field|bandy\ voucher\ benefits\ field|bandy\ voucher\ benefit\ court|bandy\ voucher\ benefits\ court|bandy\ voucher\ benefit\ pitch|bandy\ voucher\ benefits\ pitch|bandy\ voucher\ benefit\ rink|bandy\ voucher\ benefits\ rink|bandy\ voucher\ benefit\ pool|bandy\ voucher\ benefits\ pool|bandy\ voucher\ benefit\ track|bandy\ voucher\ benefits\ track|bandy\ voucher\ benefit\ trail|bandy\ voucher\ benefits\ trail|bandy\ voucher\ benefit\ beach|bandy\ voucher\ benefits\ beach|bandy\ voucher\ benefit\ \$5500|bandy\ voucher\ benefits\ \$5500|bandy\ voucher\ benefit\ worth\ \$5500|bandy\ voucher\ benefits\ worth\ \$5500|bandy\ voucher\ benefit\ up\ to\ \$5500|bandy\ voucher\ benefits\ up\ to\ \$5500|bandy\ voucher\ benefit\ \$1025|bandy\ voucher\ benefits\ \$1025|bandy\ voucher\ benefit\ \$1075|bandy\ voucher\ benefits\ \$1075|bandy\ voucher\ benefit\ each\ season|bandy\ voucher\ benefits\ each\ season|bandy\ voucher\ benefit\ per\ season|bandy\ voucher\ benefits\ per\ season|bandy\ voucher\ benefit\ every\ term|bandy\ voucher\ benefits\ every\ term|bandy\ voucher\ benefit\ each\ term|bandy\ voucher\ benefits\ each\ term|bandy\ voucher\ benefit\ per\ term|bandy\ voucher\ benefits\ per\ term|join\ bandy\ voucher\ benefit|join\ bandy\ voucher\ benefits|try\ bandy\ voucher\ benefit|try\ bandy\ voucher\ benefits|book\ bandy\ voucher\ benefit|book\ bandy\ voucher\ benefits|reserve\ bandy\ voucher\ benefit|reserve\ bandy\ voucher\ benefits|schedule\ bandy\ voucher\ benefit|schedule\ bandy\ voucher\ benefits|attend\ bandy\ voucher\ benefit|attend\ bandy\ voucher\ benefits|bandy\ voucher\ benefit\ \&\ prizes|bandy\ voucher\ benefits\ \&\ prizes|bandy\ voucher\ benefit\ \+\ prizes|bandy\ voucher\ benefits\ \+\ prizes|bandy\ voucher\ benefit\ \&\ gifts|bandy\ voucher\ benefits\ \&\ gifts|bandy\ voucher\ benefit\ \+\ gifts|bandy\ voucher\ benefits\ \+\ gifts|bandy\ voucher\ benefit\ \&\ treats|bandy\ voucher\ benefits\ \&\ treats|bandy\ voucher\ benefit\ \+\ treats|bandy\ voucher\ benefits\ \+\ treats|〔bandy\ voucher\ benefit〕|〔bandy\ voucher\ benefits〕|『bandy\ voucher\ benefit』|『bandy\ voucher\ benefits』|bandy\ voucher\ benefit_|bandy\ voucher\ benefits_|bandy\ voucher\ benefit>|bandy\ voucher\ benefits>|our\ weekly\ bandy\ voucher\ benefit|our\ weekly\ bandy\ voucher\ benefits|our\ monthly\ bandy\ voucher\ benefit|our\ monthly\ bandy\ voucher\ benefits|bandy\ voucher\ benefits\ of\ \$75|weekly\ bandy\ voucher\ benefits\ package|bandy\ voucher\ benefit\ for\ casual\ staff|bandy\ voucher\ benefits\ for\ casual\ staff|bandy\ voucher\ benefit\ for\ agency\ staff|bandy\ voucher\ benefits\ for\ agency\ staff|bandy\ voucher\ benefit\ for\ associates|bandy\ voucher\ benefits\ for\ associates|bandy\ voucher\ benefit\ for\ consultants|bandy\ voucher\ benefits\ for\ consultants|bandy\ voucher\ benefit\ for\ bar\ staff|bandy\ voucher\ benefits\ for\ bar\ staff|bandy\ voucher\ benefit\ for\ leadership|bandy\ voucher\ benefits\ for\ leadership|bandy\ voucher\ benefit\ for\ supervisors|bandy\ voucher\ benefits\ for\ supervisors|bandy\ voucher\ benefit\ of\ 200\ dollars|bandy\ voucher\ benefits\ of\ 200\ dollars|bandy\ voucher\ benefit\ for\ employees\ only|bandy\ voucher\ benefits\ for\ employees\ only|bandy\ voucher\ benefit\ up\ to\ \$50|bandy\ voucher\ benefits\ up\ to\ \$50|bandy\ voucher\ benefit\ \$50|bandy\ voucher\ benefits\ \$50|bandy\ voucher\ benefit\ \-\ free|bandy\ voucher\ benefits\ \-\ free|bandy\ voucher\ benefit\ starting\ now|bandy\ voucher\ benefits\ starting\ now|unlimited\ bandy\ voucher\ benefit|unlimited\ bandy\ voucher\ benefits|unlimited\ bandy\ voucher\ benefit\ program|full\ bandy\ voucher\ benefit|full\ bandy\ voucher\ benefits|full\ bandy\ voucher\ benefit\ program|comprehensive\ bandy\ voucher\ benefit|comprehensive\ bandy\ voucher\ benefits|comprehensive\ bandy\ voucher\ benefit\ program|onsite\ bandy\ voucher\ benefit|onsite\ bandy\ voucher\ benefits|onsite\ bandy\ voucher\ benefit\ program|on\-site\ bandy\ voucher\ benefit|on\-site\ bandy\ voucher\ benefits|on\-site\ bandy\ voucher\ benefit\ program|bandy\ voucher\ benefit\ programme|bandy\ voucher\ benefits\ programme|bandy\ voucher\ benefit\ programmes|bandy\ voucher\ benefit\ \(annual\)|bandy\ voucher\ benefits\ \(annual\)|bandy\ voucher\ benefit\ covered|bandy\ voucher\ benefits\ covered|bandy\ voucher\ benefit\ upon\ joining|bandy\ voucher\ benefits\ upon\ joining|bandy\ voucher\ benefit\ on\ joining|bandy\ voucher\ benefit\ when\ you\ join|bandy\ voucher\ benefit\ program:|bandy\ voucher\ benefit\ program\?|bandy\ voucher\ benefits\ program:|\*\*bandy\ voucher\ benefit\ program\*\*|\*bandy\ voucher\ benefit\ program\*|bandy\ voucher\ benefit\ deals|bandy\ voucher\ benefit\ offers|bandy\ voucher\ benefits\ deals|bandy\ voucher\ benefits\ offers|bandy\ voucher\ benefit\ included\?|bandy\ voucher\ benefits\ included\?|bandy\ voucher\ benefit\ guaranteed|bandy\ voucher\ benefits\ guaranteed|bandy\ voucher\ benefit\ on\ us|bandy\ voucher\ benefits\ on\ us|bandy\ voucher\ benefit\ too|bandy\ voucher\ benefits\ too|bandy\ voucher\ benefit\ in\ pay|bandy\ voucher\ benefits\ in\ pay|bandy\ voucher\ benefit\ \(level\ 2\)|bandy\ voucher\ benefits\ \(level\ 2\)|bandy\ voucher\ benefit\ level\ 2|bandy\ voucher\ benefits\ level\ 2|bandy\ voucher\ benefit\ \(level\ 3\)|bandy\ voucher\ benefit\ level\ 3)[.!)]?$/.test(x));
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
