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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ program|khorovod\ ticket\ provided\ benefit|khorovod\ ticket\ allowance\ benefit|khorovod\ ticket\ stipend\ benefit|khorovod\ ticket\ coverage\ benefit|khorovod\ ticket\ perk\ benefit\ program|khorovod\ ticket\ access\ benefit\ program|khorovod\ ticket\ benefit\ provided|employee\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ program\ provided|khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ included|khorovod\ ticket\ benefit\ package|includes\ khorovod\ ticket\ benefit|free\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\-program|khorovod\-ticket\ benefit\-program|khorovod\ ticket\ benefit\ plan|khorovod\ ticket\ benefit\ offered|khorovod\ ticket\ benefits\ program|khorovod\ ticket\-benefit|khorovod\-ticket\ benefit|khorovod\-ticket\-benefit|khorovod\ ticket\-benefit\ program|khorovod\ ticket\ benefits\ package|employee\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefits\ included|khorovod\-ticket\ benefits|khorovod\ ticket\ benefits\ plan|khorovod\ ticket\ benefits\ offered|includes\ khorovod\ ticket\ benefits|free\ khorovod\ ticket\ benefits|a\ khorovod\ ticket\ benefit|the\ khorovod\ ticket\ benefit|\(khorovod\ ticket\ benefit\)|khorovod\ ticket\ benefit\?|khorovod\ ticket\ benefit:|khorovod–ticket\ benefit|a\ khorovod\ ticket\ benefits|the\ khorovod\ ticket\ benefits|free\ khorovod\ ticket\ benefits\ program|includes\ khorovod\ ticket\ benefit\ program|free\ khorovod\ ticket\ benefit\ program|khorovod\ ticket\ benefit\ available|khorovod\ ticket\ benefits\ available|our\ khorovod\ ticket\ benefit|with\ khorovod\ ticket\ benefit|khorovod\ ticket–benefit|khorovod\ ticket\ benefit\ for\ employees|khorovod\ ticket\ benefits\ for\ employees|khorovod\ ticket\ benefit\ for\ staff|khorovod\ ticket\ benefits\ for\ staff|khorovod\ ticket\ benefit\ for\ all\ staff|khorovod\ ticket\ benefits\ for\ all\ staff|khorovod—ticket\ benefit|khorovod\ ticket—benefit|khorovod—ticket\ benefits|khorovod\ ticket—benefits|khorovod–ticket\ benefits|khorovod\ ticket–benefits|khorovod\ ticket\-benefits|khorovod\-ticket\-benefits|khorovod\ ticket\-benefits\ program|khorovod\-ticket\ benefits\ program|khorovod\ ticket\ benefit\ for\ all\ employees|khorovod\ ticket\ benefits\ for\ all\ employees|khorovod\-ticket\ benefit\ program|khorovod\-ticket\ benefit\ plan|khorovod\-ticket\ benefits\ plan|khorovod\ ticket\ benefit\ programs|khorovod\ ticket\ benefits\ programs|khorovod\ ticket\ benefits\-program|khorovod–ticket\ benefit\ program|khorovod—ticket\ benefit\ program|a\ khorovod\ ticket\ benefit\ program|the\ khorovod\ ticket\ benefit\ program|a\ khorovod\ ticket\ benefits\ program|khorovod–ticket–benefit|khorovod–ticket–benefits|khorovod—ticket—benefit|khorovod\ ticket\ benefit\ for\ team|khorovod\ ticket\ benefits\ for\ team|khorovod\ ticket\ benefit\ for\ the\ team|khorovod\ ticket\ benefits\ for\ the\ team|including\ khorovod\ ticket\ benefit|including\ khorovod\ ticket\ benefits|includes\ a\ khorovod\ ticket\ benefit|includes\ the\ khorovod\ ticket\ benefit|including\ a\ khorovod\ ticket\ benefit|including\ the\ khorovod\ ticket\ benefit|your\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ packages|khorovod\ ticket\ benefit\ plans|khorovod\ ticket\ benefits\ packages|khorovod\ ticket\ benefits\ plans|khorovod\ ticket\ benefit\ for\ everyone|khorovod\ ticket\ benefits\ for\ everyone|khorovod\ ticket\ benefit\ for\ members|khorovod\ ticket\ benefit\ for\ workers|khorovod—ticket—benefits|khorovod\ ticket\ benefit\ for\ team\ members|khorovod\ ticket\ benefit\ for\ colleagues|khorovod\ ticket\ benefits\ for\ colleagues|khorovod\ ticket\ benefit\ for\ teammates|khorovod\ ticket\ benefits\ for\ teammates|khorovod\ ticket\ benefits\ for\ workers|khorovod\ ticket\ benefit\ for\ all\ workers|khorovod\ ticket\ benefit\ for\ personnel|khorovod\ ticket\ benefits\ for\ personnel|khorovod\ ticket\ benefits\ for\ all\ workers|khorovod\ ticket\ benefits\ for\ all\ members|khorovod\ ticket\ benefit\ for\ all\ members|khorovod\ ticket\ benefit\ program\ for\ employees|khorovod\ ticket\ benefits\ program\ for\ employees|khorovod\ ticket\ benefit\ plan\ for\ staff|khorovod\ ticket\ benefits\ plan\ for\ staff|khorovod\ ticket\ benefit\ program\ for\ staff|khorovod\ ticket\ benefit\ plan\ for\ employees|khorovod\ ticket\ benefits\ program\ for\ staff|khorovod\ ticket\ benefits\ plan\ for\ employees|khorovod\ ticket\ benefit\ for\ our\ staff|khorovod\ ticket\ benefits\ for\ our\ staff|khorovod\ ticket\ benefit\ for\ our\ team|khorovod\ ticket\ benefits\ for\ our\ team|khorovod\ ticket\ benefit\ for\ our\ employees|employee\ khorovod\ ticket\ benefit\ program|employee\ khorovod\ ticket\ benefits\ program|employee\ khorovod\ ticket\ benefit\ plan|employees\ khorovod\ ticket\ benefit\ program|staff\ khorovod\ ticket\ benefit\ program|monthly\ khorovod\ ticket\ benefit|monthly\ khorovod\ ticket\ benefits|monthly\ khorovod\ ticket\ benefit\ program|monthly\ khorovod\ ticket\ benefits\ program|monthly\ khorovod\ ticket\ benefit\ plan|monthly\ khorovod\ ticket\ benefits\ plan|free\ khorovod\ ticket\ benefit\ plan|free\ khorovod\ ticket\ benefits\ plan|khorovod\ ticket\ benefit\ plan\ provided|khorovod\ ticket\ benefits\ plan\ provided|khorovod\ ticket\ benefit\ package\ provided|our\ khorovod\ ticket\ benefits|khorovod\-ticket\ benefit\ for\ staff|khorovod\-ticket\ benefits\ for\ staff|khorovod\-ticket\ benefit\ for\ employees|khorovod\-ticket\ benefit\ for\ team|khorovod\-ticket\ benefit\ for\ all\ employees|khorovod\-ticket\ benefit\ for\ all\ staff|khorovod\ ticket\ benefit\ for\ contractors|khorovod\ ticket\ benefits\ for\ contractors|khorovod\ ticket\ benefit\ scheme|khorovod\ ticket\ benefits\ scheme|a\ khorovod\-ticket\-benefit|a\ khorovod\-ticket\ benefit|a\ khorovod\ ticket\-benefit|the\ khorovod\-ticket\-benefit|the\ khorovod\-ticket\ benefits|the\ khorovod\ ticket\-benefits|the\ khorovod\-ticket\-benefits|khorovod\-ticket\ benefits\ programs|khorovod\-ticket\-benefits\ programs|khorovod\ ticket\-benefits\ programs|annual\ khorovod\ ticket\ benefit|annual\ khorovod\ ticket\ benefits|annual\ khorovod\ ticket\ benefit\ program|annual\ khorovod\ ticket\ benefit\ plan|khorovod\ ticket\ benefit\ for\ interns|khorovod\ ticket\ benefits\ for\ interns|khorovod\ ticket\ benefit\ program\ for\ interns|generous\ khorovod\ ticket\ benefit|generous\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ for\ you|khorovod\ ticket\ benefits\ for\ you|with\ a\ khorovod\ ticket\ benefit|with\ a\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ program\ for\ team|khorovod\ ticket\ benefits\ program\ for\ team|khorovod\ ticket\ benefit\ plan\ for\ team|khorovod\ ticket\ benefits\ plan\ for\ team|khorovod\ ticket\ benefit\ program\ for\ the\ team|khorovod\ ticket\ benefit\ plan\ for\ the\ team|khorovod\ ticket\ benefit\ program\ for\ our\ team|khorovod\ ticket\ benefit\ plan\ for\ our\ team|khorovod\ ticket\ benefit\ package\ for\ team|khorovod\ ticket\ benefits\ package\ for\ team|khorovod\ ticket\ benefit\ programs\ for\ team|khorovod\ ticket\ benefit\ plans\ for\ team|khorovod\ ticket\ benefit\ for\ new\ hires|khorovod\ ticket\ benefits\ for\ new\ hires|khorovod\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ khorovod\ ticket\ benefit|quarterly\ khorovod\ ticket\ benefits|quarterly\ khorovod\ ticket\ benefit\ program|quarterly\ khorovod\ ticket\ benefit\ plan|khorovod\ tickets\ benefit|khorovod\ tickets\ benefits|khorovod\ ticket\ benefit\ monthly|khorovod\ ticket\ benefits\ monthly|wellness\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\.\.\.|khorovod\ ticket\ benefit\ program\ for\ all\ employees|khorovod\ ticket\ benefit\ plan\ for\ all\ staff|khorovod\ ticket\ benefit\ package\ for\ employees|khorovod\ ticket\ benefit\ program\ for\ contractors|khorovod\ ticket\ benefit\ scheme\ for\ employees|khorovod\ ticket\ benefit\ for\ all\ team\ members|khorovod\ ticket\ benefit\ available\ for\ employees|khorovod\ ticket\ benefit\ included\ for\ staff|khorovod\ ticket\ benefit\ stipend|khorovod\ ticket\ benefit\ of\ \$100|khorovod\ ticket\ benefits\ program\ for\ all\ employees|khorovod\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ khorovod\ ticket\ benefit|free\ monthly\ khorovod\ ticket\ benefits|monthly\ free\ khorovod\ ticket\ benefit|free\ weekly\ khorovod\ ticket\ benefit|free\ annual\ khorovod\ ticket\ benefit|free\ quarterly\ khorovod\ ticket\ benefit|weekly\ khorovod\ ticket\ benefit|weekly\ khorovod\ ticket\ benefits|daily\ khorovod\ ticket\ benefit|daily\ khorovod\ ticket\ benefits|generous\ khorovod\ ticket\ benefit\ program|generous\ khorovod\ ticket\ benefits\ program|generous\ khorovod\ ticket\ benefit\ plan|generous\ khorovod\ ticket\ benefit\ package|monthly\ khorovod\ ticket\ benefit\ package|monthly\ khorovod\ ticket\ benefits\ package|annual\ khorovod\ ticket\ benefit\ package|quarterly\ khorovod\ ticket\ benefit\ package|weekly\ khorovod\ ticket\ benefit\ package|monthly\ khorovod\ ticket\ stipend\ benefit|khorovod\ ticket\ benefit\ entitlement|khorovod\ ticket\ benefits\ entitlement|khorovod\ ticket\ benefit\ offer|khorovod\ ticket\ benefits\ offer|khorovod\ ticket\ benefit\ perk|khorovod\ ticket\ benefits\ perk|khorovod\ ticket\ benefit\ available\ for\ staff|khorovod\ ticket\ benefit\ \(included\)|khorovod\ ticket\ benefits\ \(included\)|free\ khorovod\ ticket\ benefit\ for\ staff|free\ khorovod\ ticket\ benefits\ for\ staff|free\ khorovod\ ticket\ benefit\ for\ employees|free\ khorovod\ ticket\ benefits\ for\ employees|free\ khorovod\ ticket\ benefit\ for\ team|free\ khorovod\ ticket\ benefit\ for\ all\ staff|free\ khorovod\ ticket\ benefit\ for\ our\ staff|free\ khorovod\ ticket\ benefit\ for\ our\ team|our\ khorovod\ ticket\ benefit\ program|our\ khorovod\ ticket\ benefits\ program|our\ khorovod\ ticket\ benefit\ plan|our\ khorovod\ ticket\ benefits\ plan|our\ khorovod\ ticket\ benefit\ package|our\ khorovod\ ticket\ benefits\ package|your\ khorovod\ ticket\ benefit\ program|your\ khorovod\ ticket\ benefit\ plan|khorovod\ ticket\ benefit\ for\ remote\ staff|khorovod\ ticket\ benefits\ for\ remote\ staff|khorovod\ ticket\ benefit\ for\ remote\ employees|khorovod\ ticket\ benefits\ for\ remote\ employees|khorovod\ ticket\ benefit\ for\ remote\ team|khorovod\ ticket\ benefit\ for\ remote\ workers|khorovod\ ticket\ benefit\ for\ remote\ team\ members|remote\ khorovod\ ticket\ benefit|remote\ khorovod\ ticket\ benefits|remote\ khorovod\ ticket\ benefit\ program|khorovod\ ticket\ benefit\ for\ hybrid\ staff|khorovod\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ for\ on\-site\ staff|staff\ khorovod\ ticket\ benefit|staff\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ schemes|khorovod\ ticket\ benefits\ schemes|khorovod\ ticket\ benefit\ of\ \$50|khorovod\ ticket\ benefits\ of\ \$50|khorovod\ ticket\ benefit\ of\ \$25|khorovod\ ticket\ benefit\ of\ \$200|monthly\ free\ khorovod\ ticket\ benefits|free\ monthly\ khorovod\ ticket\ benefit\ program|with\ khorovod\ ticket\ benefits|with\ the\ khorovod\ ticket\ benefit|with\ the\ khorovod\ ticket\ benefits|our\ khorovod\ ticket\ benefit\ for\ staff|our\ khorovod\ ticket\ benefits\ for\ staff|our\ khorovod\ ticket\ benefit\ for\ employees|our\ khorovod\ ticket\ benefit\ for\ team|your\ khorovod\ ticket\ benefit\ for\ staff|khorovod\ ticket\ benefits\ provided|khorovod\ ticket\ benefit\ provided\ for\ staff|weekly\ khorovod\ ticket\ benefit\ program|weekly\ khorovod\ ticket\ benefits\ program|weekly\ khorovod\ ticket\ benefit\ plan|daily\ khorovod\ ticket\ benefit\ program|khorovod\ ticket\ benefit\ for\ part\-timers|khorovod\ ticket\ benefits\ for\ part\-timers|khorovod\ ticket\ benefit\ for\ part\-time\ staff|khorovod\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ khorovod\ ticket\ benefit|complimentary\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ for\ vendors|khorovod\ ticket\ benefits\ for\ vendors|khorovod\ ticket\ benefit\ onsite|khorovod\ ticket\ benefits\ onsite|khorovod\ ticket\ benefit\ on\-site|khorovod\ ticket\ benefit\ for\ seasonal\ staff|khorovod\ ticket\ benefits\ for\ seasonal\ staff|khorovod\ ticket\ benefit\ for\ temporary\ staff|khorovod\ ticket\ benefits\ for\ temporary\ staff|khorovod\ ticket\ benefit\ for\ contract\ staff|khorovod\ ticket\ benefits\ for\ contract\ staff|khorovod\ ticket\ benefits\ for\ on\-site\ staff|khorovod\ ticket\ benefits\ for\ on\-site\ employees|khorovod\ ticket\ benefits\ for\ hybrid\ staff|khorovod\ ticket\ benefits\ for\ hybrid\ employees|khorovod\ ticket\ benefit\ for\ hybrid\ team|khorovod\ ticket\ benefits\ for\ hybrid\ team|khorovod\ ticket\ benefits\ for\ remote\ workers|khorovod\ ticket\ benefit\ for\ on\-site\ team|khorovod\ ticket\ benefits\ for\ on\-site\ team|khorovod\ ticket\ benefit\ for\ on\-site\ workers|khorovod\ ticket\ benefits\ for\ on\-site\ workers|khorovod\ ticket\ benefit\ included\ for\ everyone|khorovod\ ticket\ benefits\ included\ for\ everyone|khorovod\ ticket\ benefit\ \(free\)|khorovod\ ticket\ benefits\ \(free\)|khorovod\ ticket\ benefit\ for\ seasonal\ employees|khorovod\ ticket\ benefit\ for\ temporary\ employees|seasonal\ khorovod\ ticket\ benefit|temporary\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ for\ seasonal\ workers|khorovod\ ticket\ benefits\ for\ seasonal\ workers|khorovod\ ticket\ benefit\ for\ contract\ workers|khorovod\ ticket\ benefits\ for\ contract\ workers|khorovod\ ticket\ benefit\ for\ hybrid\ workers|khorovod\ ticket\ benefits\ for\ hybrid\ workers|khorovod\ ticket\ benefit\ options|khorovod\ ticket\ benefits\ options|khorovod\ ticket\ benefit\ option|khorovod\ ticket\ benefit\ for\ volunteers|khorovod\ ticket\ benefits\ for\ volunteers|khorovod\ ticket\ benefits\?|khorovod\ ticket\ benefits:|khorovod\ ticket\ benefits\.|khorovod\ ticket\ benefits!|khorovod\ ticket\ benefits\)|khorovod\ ticket\ benefit\ included\ for\ all|employees\ khorovod\ ticket\ benefit|employees\ khorovod\ ticket\ benefits|a\ khorovod\ ticket\ benefit\ for\ employees|a\ khorovod\ ticket\ benefit\ for\ staff|the\ khorovod\ ticket\ benefit\ for\ employees|the\ khorovod\ ticket\ benefit\ for\ staff|khorovod\ ticket\ benefit\ for\ the\ whole\ team|khorovod\ ticket\ benefits\ for\ the\ whole\ team|khorovod\ ticket\ benefit\ for\ everybody|khorovod\ ticket\ benefits\ for\ everybody|paid\ khorovod\ ticket\ benefit|paid\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ reimbursement|khorovod\ ticket\ benefits\ reimbursement|khorovod\ ticket\ benefit\ for\ new\ staff|khorovod\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ khorovod\ ticket\ benefit|includes\ generous\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ for\ new\ employees|khorovod\ ticket\ benefits\ for\ new\ employees|khorovod\ ticket\ benefit\ for\ all|khorovod\ ticket\ benefits\ for\ all|khorovod\ ticket\ benefit\ for\ the\ staff|khorovod\ ticket\ benefits\ for\ the\ staff|khorovod\ ticket\ benefit\ for\ the\ employees|khorovod\ ticket\ benefits\ for\ the\ employees|khorovod\ ticket\ benefit\ for\ people|khorovod\ ticket\ benefits\ for\ people|khorovod\ ticket\ benefit\ for\ the\ office|khorovod\ ticket\ benefits\ for\ the\ office|offers\ khorovod\ ticket\ benefit|offers\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ at\ no\ cost|khorovod\ ticket\ benefits\ at\ no\ cost|khorovod\ ticket\ benefit\ annually|khorovod\ ticket\ benefits\ annually|khorovod\ ticket\ benefit\ yearly|khorovod\ ticket\ benefits\ yearly|khorovod\ ticket\ benefit\ for\ staff\ members|khorovod\ ticket\ benefits\ for\ staff\ members|khorovod\ ticket\ benefit\ of\ \$75|khorovod\ ticket\ benefit\ of\ \$150|khorovod\ ticket\ benefit\ of\ \$1000|yearly\ khorovod\ ticket\ benefit|yearly\ khorovod\ ticket\ benefits|we\ offer\ a\ khorovod\ ticket\ benefit|we\ offer\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ applies|khorovod\ ticket\ benefits\ apply|khorovod\ ticket\ benefit\ eligibility|khorovod\ ticket\ benefits\ eligibility|khorovod\ ticket\ benefit\ for\ freelancers|khorovod\ ticket\ benefits\ for\ freelancers|khorovod\ ticket\ benefit\ for\ gig\ workers|khorovod\ ticket\ benefit\ for\ shift\ workers|khorovod\ ticket\ benefit\ for\ night\ staff|khorovod\ ticket\ benefit\ for\ weekend\ staff|khorovod\ ticket\ benefit\ for\ hourly\ staff|khorovod\ ticket\ benefit\ for\ managers|khorovod\ ticket\ benefit\ for\ directors|khorovod\ ticket\ benefit\ for\ drivers|khorovod\ ticket\ benefit\ for\ nurses|khorovod\ ticket\ benefit\ for\ trainees|khorovod\ ticket\ benefit\ for\ part\-time\ workers|khorovod\ ticket\ benefits\ for\ part\-time\ workers|khorovod\ ticket\ benefit\ for\ full\-time\ workers|khorovod\ ticket\ benefits\ for\ full\-time\ workers|khorovod\ ticket\ benefit\ for\ our\ contractors|khorovod\ ticket\ benefits\ for\ our\ contractors|khorovod\ ticket\ benefit\ of\ \$250|khorovod\ ticket\ benefit\ of\ \$300|khorovod\ ticket\ benefit\ worth\ \$100|khorovod\ ticket\ benefit\ worth\ \$500|khorovod\ ticket\ benefit\ up\ to\ \$100|khorovod\ ticket\ benefits\ up\ to\ \$100|khorovod\ ticket\ benefit\ \(monthly\)|khorovod\ ticket\ benefits\ \(monthly\)|khorovod\ ticket\ benefit\ \(remote\)|khorovod\ ticket\ benefit\ \(for\ employees\)|khorovod\ ticket\ benefit\ subsidy|khorovod\ ticket\ benefit\ discount|khorovod\ ticket\ benefit\ voucher|subsidized\ khorovod\ ticket\ benefit|subsidized\ khorovod\ ticket\ benefits|company\ khorovod\ ticket\ benefit|company\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ –\ program|khorovod\ ticket\ benefit\ –\ included|khorovod\ ticket\ benefit!!|khorovod\ ticket\ benefits!!|khorovod\ ticket\ benefit!\?|khorovod\ ticket\ benefit\ for\ students|khorovod\ ticket\ benefits\ for\ students|khorovod\ ticket\ benefit\ for\ learners|khorovod\ ticket\ benefits\ for\ learners|khorovod\ ticket\ benefit\ for\ pupils|khorovod\ ticket\ benefit\ for\ teachers|khorovod\ ticket\ benefit\ for\ parents|khorovod\ ticket\ benefit\ for\ graduates|khorovod\ ticket\ benefit\ for\ alumni|khorovod\ ticket\ benefit\ for\ a\ student|student\ khorovod\ ticket\ benefit|student\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ credit|khorovod\ ticket\ benefits\ credit|khorovod\ ticket\ benefit\ credits|khorovod\ ticket\ benefit\ worth\ \$250|khorovod\ ticket\ benefits\ worth\ \$250|khorovod\ ticket\ benefit\ worth\ \$50|khorovod\ ticket\ benefit\ worth\ \$200|khorovod\ ticket\ benefit\ worth\ \$75|khorovod\ ticket\ benefit\ worth\ \$150|khorovod\ ticket\ benefit\ of\ \$500|khorovod\ ticket\ benefits\ of\ \$500|khorovod\ ticket\ benefit\ up\ to\ \$250|khorovod\ ticket\ benefits\ up\ to\ \$250|khorovod\ ticket\ benefit\ allowance|khorovod\ ticket\ benefits\ allowance|khorovod\ ticket\ benefit\ cashback|khorovod\ ticket\ benefit\ rebate|khorovod\ ticket\ benefit\ refund|khorovod\ ticket\ benefit\-programs|khorovod\ ticket\ benefits\-programs|khorovod\ ticket\ benefit\-plans|khorovod\ ticket\ benefit\-packages|khorovod\ ticket\ benefit–program|khorovod\ ticket\ benefit–programs|khorovod\ ticket\ benefit–plan|khorovod\ ticket\ benefit–plans|khorovod\ ticket\ benefit–package|khorovod\ ticket\ benefit–packages|khorovod\ ticket\ benefits–program|khorovod\ ticket\ benefits–programs|khorovod\ ticket\ benefit—program|khorovod\ ticket\ benefit—programs|khorovod\ ticket\ benefit—plan|khorovod\ ticket\ benefit—package|khorovod\ ticket\ benefit\ \(staff\)|khorovod\ ticket\ benefits\ \(staff\)|khorovod\ ticket\ benefit\ \(employees\)|khorovod\ ticket\ benefit\ \(team\)|khorovod\ ticket\ benefit\ \(all\ staff\)|khorovod\ ticket\ benefit\ \(everyone\)|khorovod\ ticket\ benefit\ \(for\ staff\)|no\ khorovod\ ticket\ benefit|no\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ policy|khorovod\ ticket\ benefits\ policy|khorovod\ ticket\ benefit\ policies|khorovod\ ticket\ benefits–plan|khorovod\ ticket\ benefits–plans|khorovod\ ticket\ benefits–package|khorovod\ ticket\ benefits–packages|khorovod\ ticket\ benefits—program|khorovod\ ticket\ benefits—programs|khorovod\ ticket\ benefits—plan|khorovod\ ticket\ benefits—plans|khorovod\ ticket\ benefits—package|khorovod\ ticket\ benefits—packages|khorovod\ ticket\ benefit—plans|khorovod\ ticket\ benefit—packages|khorovod\ ticket\ benefit\-perk|khorovod\ ticket\ benefit\-perks|khorovod\ ticket\ benefits\-perk|khorovod\ ticket\ benefit\-scheme|khorovod\ ticket\ benefit\-schemes|khorovod\ ticket\ benefit\-option|khorovod\ ticket\ benefit\-options|khorovod\ ticket\ benefit\-policy|khorovod\ ticket\ benefit\-policies|khorovod\ ticket\ benefit\-entitlement|khorovod\ ticket\ benefit\-reimbursement|khorovod\ ticket\ benefit\-stipend|khorovod\ ticket\ benefit\-allowance|a\ khorovod\ ticket\ benefit\ plan|a\ khorovod\ ticket\ benefit\ plans|a\ khorovod\ ticket\ benefit\ package|a\ khorovod\ ticket\ benefit\ packages|a\ khorovod\ ticket\ benefits\ plan|a\ khorovod\ ticket\ benefits\ package|a\ khorovod\ ticket\ benefit\ perk|a\ khorovod\ ticket\ benefit\ scheme|a\ khorovod\ ticket\ benefit\ policy|the\ khorovod\ ticket\ benefit\ plan|the\ khorovod\ ticket\ benefit\ package|the\ khorovod\ ticket\ benefits\ plan|the\ khorovod\ ticket\ benefits\ package|the\ khorovod\ ticket\ benefit\ perk|the\ khorovod\ ticket\ benefit\ scheme|khorovod\ ticket\ benefit\ today|khorovod\ ticket\ benefits\ today|khorovod\ ticket\ benefit\ now|khorovod\ ticket\ benefits\ now|khorovod\ ticket\ benefit\ plan\ today|khorovod\ ticket\ benefit\ program\ today|khorovod\ ticket\ benefit\ of\ \$400|khorovod\ ticket\ benefits\ of\ \$400|khorovod\ ticket\ benefit\ worth\ \$400|khorovod\ ticket\ benefits\ worth\ \$400|khorovod\ ticket\ benefit\ up\ to\ \$400|khorovod\ ticket\ benefits\ up\ to\ \$400|khorovod\ ticket\ benefit\ of\ \$600|khorovod\ ticket\ benefits\ of\ \$600|khorovod\ ticket\ benefit\ worth\ \$600|khorovod\ ticket\ benefits\ worth\ \$600|khorovod\ ticket\ benefit\ up\ to\ \$600|khorovod\ ticket\ benefits\ up\ to\ \$600|khorovod\ ticket\ benefit\ of\ \$800|khorovod\ ticket\ benefits\ of\ \$800|khorovod\ ticket\ benefit\ worth\ \$800|khorovod\ ticket\ benefits\ worth\ \$800|khorovod\ ticket\ benefit\ up\ to\ \$800|khorovod\ ticket\ benefits\ up\ to\ \$800|khorovod\ ticket\ benefit\ for\ dads|khorovod\ ticket\ benefits\ for\ dads|khorovod\ ticket\ benefit\ for\ fathers|khorovod\ ticket\ benefits\ for\ fathers|khorovod\ ticket\ benefits\ for\ parents|khorovod\ ticket\ benefit\ for\ crew|khorovod\ ticket\ benefits\ for\ crew|khorovod\ ticket\ benefit\ for\ aides|khorovod\ ticket\ benefits\ for\ aides|khorovod\ ticket\ benefit\ for\ temps|khorovod\ ticket\ benefits\ for\ temps|khorovod\ ticket\ benefit\ for\ helpers|khorovod\ ticket\ benefits\ for\ helpers|khorovod\ ticket\ benefit\ for\ apprentices|khorovod\ ticket\ benefits\ for\ apprentices|khorovod\ ticket\ benefit\ for\ applicants|khorovod\ ticket\ benefits\ for\ applicants|khorovod\ ticket\ benefit\ for\ candidates|khorovod\ ticket\ benefits\ for\ candidates|khorovod\ ticket\ benefit\ for\ executives|khorovod\ ticket\ benefits\ for\ executives|khorovod\ ticket\ benefit\ bonus|khorovod\ ticket\ benefits\ bonus|khorovod\ ticket\ benefit\ grant|khorovod\ ticket\ benefits\ grant|khorovod\ ticket\ benefit\ points|khorovod\ ticket\ benefits\ points|khorovod\ ticket\ benefit\ reward|khorovod\ ticket\ benefits\ reward|khorovod\ ticket\ benefit\ coverage|khorovod\ ticket\ benefits\ coverage|khorovod\ ticket\ benefit\ fund|khorovod\ ticket\ benefits\ fund|khorovod\ ticket\ benefit\ support|khorovod\ ticket\ benefits\ support|additional\ khorovod\ ticket\ benefit|additional\ khorovod\ ticket\ benefits|extra\ khorovod\ ticket\ benefit|extra\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ \$400|khorovod\ ticket\ benefits\ \$400|khorovod\ ticket\ benefit\ \$600|khorovod\ ticket\ benefits\ \$600|khorovod\ ticket\ benefit\ \$800|khorovod\ ticket\ benefits\ \$800|khorovod\ ticket\ benefit\ \$900|khorovod\ ticket\ benefits\ \$900|khorovod\ ticket\ benefit\ of\ \$900|khorovod\ ticket\ benefits\ of\ \$900|khorovod\ ticket\ benefit\ worth\ \$900|khorovod\ ticket\ benefits\ worth\ \$900|khorovod\ ticket\ benefit\ up\ to\ \$900|khorovod\ ticket\ benefits\ up\ to\ \$900|khorovod\ ticket\ benefit\ for\ moms|khorovod\ ticket\ benefits\ for\ moms|khorovod\ ticket\ benefit\ for\ mothers|khorovod\ ticket\ benefits\ for\ mothers|khorovod\ ticket\ benefit\ for\ kids|khorovod\ ticket\ benefits\ for\ kids|khorovod\ ticket\ benefit\ for\ children|khorovod\ ticket\ benefits\ for\ children|khorovod\ ticket\ benefit\ for\ seniors|khorovod\ ticket\ benefits\ for\ seniors|khorovod\ ticket\ benefit\ for\ retirees|khorovod\ ticket\ benefits\ for\ retirees|khorovod\ ticket\ benefit\ for\ veterans|khorovod\ ticket\ benefits\ for\ veterans|khorovod\ ticket\ benefit\ for\ spouses|khorovod\ ticket\ benefits\ for\ spouses|khorovod\ ticket\ benefit\ for\ partners|khorovod\ ticket\ benefits\ for\ partners|khorovod\ ticket\ benefit\ for\ families|khorovod\ ticket\ benefits\ for\ families|khorovod\ ticket\ benefit\ for\ dependents|khorovod\ ticket\ benefits\ for\ dependents|khorovod\ ticket\ benefit\ card|khorovod\ ticket\ benefits\ card|khorovod\ ticket\ benefit\ pass|khorovod\ ticket\ benefits\ pass|khorovod\ ticket\ benefit\ access|khorovod\ ticket\ benefits\ access|khorovod\ ticket\ benefit\ entry|khorovod\ ticket\ benefits\ entry|khorovod\ ticket\ benefit\ \$1000|khorovod\ ticket\ benefits\ \$1000|khorovod\ ticket\ benefit\ worth\ \$1000|khorovod\ ticket\ benefits\ worth\ \$1000|khorovod\ ticket\ benefit\ up\ to\ \$1000|khorovod\ ticket\ benefits\ up\ to\ \$1000|khorovod\ ticket\ benefit\ \$125|khorovod\ ticket\ benefits\ \$125|khorovod\ ticket\ benefit\ \$175|khorovod\ ticket\ benefits\ \$175|khorovod\ ticket\ benefit\ for\ grandparents|khorovod\ ticket\ benefits\ for\ grandparents|khorovod\ ticket\ benefit\ for\ toddlers|khorovod\ ticket\ benefits\ for\ toddlers|khorovod\ ticket\ benefit\ for\ infants|khorovod\ ticket\ benefits\ for\ infants|khorovod\ ticket\ benefit\ for\ babies|khorovod\ ticket\ benefits\ for\ babies|khorovod\ ticket\ benefit\ for\ teens|khorovod\ ticket\ benefits\ for\ teens|khorovod\ ticket\ benefit\ for\ teenagers|khorovod\ ticket\ benefits\ for\ teenagers|khorovod\ ticket\ benefit\ for\ adults|khorovod\ ticket\ benefits\ for\ adults|khorovod\ ticket\ benefit\ for\ women|khorovod\ ticket\ benefits\ for\ women|khorovod\ ticket\ benefit\ for\ men|khorovod\ ticket\ benefits\ for\ men|khorovod\ ticket\ benefit\ for\ girls|khorovod\ ticket\ benefits\ for\ girls|khorovod\ ticket\ benefit\ for\ boys|khorovod\ ticket\ benefits\ for\ boys|khorovod\ ticket\ benefit\ ticket|khorovod\ ticket\ benefits\ ticket|khorovod\ ticket\ benefits\ voucher|khorovod\ ticket\ benefit\ membership|khorovod\ ticket\ benefits\ membership|khorovod\ ticket\ benefit\ subscription|khorovod\ ticket\ benefits\ subscription|khorovod\ ticket\ benefit\ \$1500|khorovod\ ticket\ benefits\ \$1500|khorovod\ ticket\ benefit\ worth\ \$1500|khorovod\ ticket\ benefits\ worth\ \$1500|khorovod\ ticket\ benefit\ up\ to\ \$1500|khorovod\ ticket\ benefits\ up\ to\ \$1500|khorovod\ ticket\ benefit\ \$225|khorovod\ ticket\ benefits\ \$225|khorovod\ ticket\ benefit\ \$275|khorovod\ ticket\ benefits\ \$275|khorovod\ ticket\ benefit\ is\ included|khorovod\ ticket\ benefits\ are\ included|khorovod\ ticket\ benefit\ is\ provided|khorovod\ ticket\ benefits\ are\ provided|khorovod\ ticket\ benefit\ \-\ included|khorovod\ ticket\ benefits\ \-\ included|khorovod\ ticket\ benefit\ \-\ provided|khorovod\ ticket\ benefits\ \-\ provided|a\ monthly\ khorovod\ ticket\ benefit|a\ monthly\ khorovod\ ticket\ benefits|the\ monthly\ khorovod\ ticket\ benefit|khorovod\ ticket\ benefit\ per\ month|khorovod\ ticket\ benefits\ per\ month|khorovod\ ticket\ benefit\ per\ year|khorovod\ ticket\ benefits\ per\ year|khorovod\ ticket\ benefit\ \(worth\ \$100\)|khorovod\ ticket\ benefits\ \(worth\ \$100\)|khorovod\ ticket\ benefit\ \&\ more|khorovod\ ticket\ benefits\ \&\ more|khorovod\ ticket\ benefit\ from\ day\ one|khorovod\ ticket\ benefits\ from\ day\ one|khorovod\ ticket\ benefit\ for\ every\ employee|khorovod\ ticket\ benefits\ for\ every\ employee|khorovod\ ticket\ benefit\ for\ each\ employee|khorovod\ ticket\ benefits\ for\ each\ employee|khorovod\ ticket\ benefit\ for\ every\ worker|khorovod\ ticket\ benefits\ for\ every\ worker|khorovod\ ticket\ benefit\ for\ each\ worker|khorovod\ ticket\ benefits\ for\ each\ worker|khorovod\ ticket\ benefit\ for\ employee|khorovod\ ticket\ benefits\ for\ employee|khorovod\ ticket\ benefit\ for\ worker|khorovod\ ticket\ benefits\ for\ worker|khorovod\ ticket\ benefit\ for\ all\ the\ staff|khorovod\ ticket\ benefits\ for\ all\ the\ staff|khorovod\ ticket\ benefit\ for\ all\ the\ employees|khorovod\ ticket\ benefits\ for\ all\ the\ employees|khorovod\ ticket\ benefit\ perks|khorovod\ ticket\ benefits\ perks|khorovod\ ticket\ benefit\ weekly|khorovod\ ticket\ benefits\ weekly|khorovod\ ticket\ benefit\ \$700|khorovod\ ticket\ benefits\ \$700|khorovod\ ticket\ benefit\ \$500|khorovod\ ticket\ benefits\ \$500|khorovod\ ticket\ benefit\ worth\ \$950|khorovod\ ticket\ benefits\ worth\ \$950|khorovod\ ticket\ benefit\ worth\ \$700|khorovod\ ticket\ benefits\ worth\ \$700|khorovod\ ticket\ benefit\ up\ to\ \$700|khorovod\ ticket\ benefits\ up\ to\ \$700|khorovod\ ticket\ benefit\ for\ sons|khorovod\ ticket\ benefits\ for\ sons|khorovod\ ticket\ benefit\ for\ daughters|khorovod\ ticket\ benefits\ for\ daughters|khorovod\ ticket\ benefit\ for\ siblings|khorovod\ ticket\ benefits\ for\ siblings|khorovod\ ticket\ benefit\ for\ brothers|khorovod\ ticket\ benefits\ for\ brothers|khorovod\ ticket\ benefit\ for\ sisters|khorovod\ ticket\ benefits\ for\ sisters|khorovod\ ticket\ benefit\ for\ husbands|khorovod\ ticket\ benefits\ for\ husbands|khorovod\ ticket\ benefit\ for\ wives|khorovod\ ticket\ benefits\ for\ wives|khorovod\ ticket\ benefit\ for\ grandchildren|khorovod\ ticket\ benefits\ for\ grandchildren|khorovod\ ticket\ benefit\ for\ nieces|khorovod\ ticket\ benefits\ for\ nieces|khorovod\ ticket\ benefit\ for\ nephews|khorovod\ ticket\ benefits\ for\ nephews|khorovod\ ticket\ benefit\ for\ uncles|khorovod\ ticket\ benefits\ for\ uncles|khorovod\ ticket\ benefit\ for\ aunts|khorovod\ ticket\ benefits\ for\ aunts|khorovod\ ticket\ benefit\ for\ cousins|khorovod\ ticket\ benefits\ for\ cousins|khorovod\ ticket\ benefit\ wallet|khorovod\ ticket\ benefits\ wallet|khorovod\ ticket\ benefit\ gift|khorovod\ ticket\ benefits\ gift|khorovod\ ticket\ benefit\ coupon|khorovod\ ticket\ benefits\ coupon|khorovod\ ticket\ benefit\ deal|khorovod\ ticket\ benefits\ deal|khorovod\ ticket\ benefit\ credit\ card|khorovod\ ticket\ benefits\ credit\ card|khorovod\ ticket\ benefit\ gift\ card|khorovod\ ticket\ benefits\ gift\ card|khorovod\ ticket\ benefit\ \$2000|khorovod\ ticket\ benefits\ \$2000|khorovod\ ticket\ benefit\ worth\ \$2000|khorovod\ ticket\ benefits\ worth\ \$2000|khorovod\ ticket\ benefit\ up\ to\ \$2000|khorovod\ ticket\ benefits\ up\ to\ \$2000|khorovod\ ticket\ benefit\ \$325|khorovod\ ticket\ benefits\ \$325|khorovod\ ticket\ benefit\ \$375|khorovod\ ticket\ benefits\ \$375|khorovod\ ticket\ benefit…|khorovod\ ticket\ benefits…|khorovod\ ticket\ benefit\ …|khorovod\ ticket\ benefits\ …|khorovod\ ticket\ benefit\-|khorovod\ ticket\ benefits\-|khorovod\ ticket\ benefit\ \-|khorovod\ ticket\ benefits\ \-|khorovod\ ticket\ benefit–|khorovod\ ticket\ benefits–|khorovod\ ticket\ benefit—|khorovod\ ticket\ benefits—|khorovod\ ticket\ benefit\ wallet\ for\ employees|khorovod\ ticket\ benefits\ wallet\ for\ employees|khorovod\ ticket\ benefit\ wallet\ for\ staff|khorovod\ ticket\ benefits\ wallet\ for\ staff|khorovod\ ticket\ benefit\ for\ in\-laws|khorovod\ ticket\ benefits\ for\ in\-laws|khorovod\ ticket\ benefit\ for\ stepchildren|khorovod\ ticket\ benefits\ for\ stepchildren|khorovod\ ticket\ benefit\ for\ stepkids|khorovod\ ticket\ benefits\ for\ stepkids|khorovod\ ticket\ benefit\ for\ foster\ children|khorovod\ ticket\ benefits\ for\ foster\ children|khorovod\ ticket\ benefit\ for\ adopted\ children|khorovod\ ticket\ benefits\ for\ adopted\ children|khorovod\ ticket\ benefit\ for\ godchildren|khorovod\ ticket\ benefits\ for\ godchildren|khorovod\ ticket\ benefit\ for\ grandsons|khorovod\ ticket\ benefits\ for\ grandsons|khorovod\ ticket\ benefit\ for\ granddaughters|khorovod\ ticket\ benefits\ for\ granddaughters|khorovod\ ticket\ benefit\ for\ great\-grandchildren|khorovod\ ticket\ benefits\ for\ great\-grandchildren|khorovod\ ticket\ benefit\ for\ parents\-in\-law|khorovod\ ticket\ benefits\ for\ parents\-in\-law|khorovod\ ticket\ benefit\ for\ mothers\-in\-law|khorovod\ ticket\ benefits\ for\ mothers\-in\-law|khorovod\ ticket\ benefit\ for\ fathers\-in\-law|khorovod\ ticket\ benefits\ for\ fathers\-in\-law|khorovod\ ticket\ benefit\ for\ sisters\-in\-law|khorovod\ ticket\ benefits\ for\ sisters\-in\-law|khorovod\ ticket\ benefit\ for\ brothers\-in\-law|khorovod\ ticket\ benefits\ for\ brothers\-in\-law|khorovod\ ticket\ benefit\ check|khorovod\ ticket\ benefits\ check|khorovod\ ticket\ benefit\ payout|khorovod\ ticket\ benefits\ payout|khorovod\ ticket\ benefit\ app|khorovod\ ticket\ benefits\ app|khorovod\ ticket\ benefit\ portal|khorovod\ ticket\ benefits\ portal|khorovod\ ticket\ benefit\ account|khorovod\ ticket\ benefits\ account|khorovod\ ticket\ benefit\ balance|khorovod\ ticket\ benefits\ balance|khorovod\ ticket\ benefit\ \$2500|khorovod\ ticket\ benefits\ \$2500|khorovod\ ticket\ benefit\ worth\ \$2500|khorovod\ ticket\ benefits\ worth\ \$2500|khorovod\ ticket\ benefit\ up\ to\ \$2500|khorovod\ ticket\ benefits\ up\ to\ \$2500|khorovod\ ticket\ benefit\ \$100|khorovod\ ticket\ benefits\ \$100|khorovod\ ticket\ benefit\ \$425|khorovod\ ticket\ benefits\ \$425|khorovod\ ticket\ benefit\ \$475|khorovod\ ticket\ benefits\ \$475|khorovod\ ticket\ benefit\ each\ month|khorovod\ ticket\ benefits\ each\ month|khorovod\ ticket\ benefit\ every\ month|khorovod\ ticket\ benefits\ every\ month|khorovod\ ticket\ benefit\ each\ year|khorovod\ ticket\ benefits\ each\ year|khorovod\ ticket\ benefit\ every\ year|khorovod\ ticket\ benefits\ every\ year|khorovod\ ticket\ benefit\ each\ week|khorovod\ ticket\ benefits\ each\ week|khorovod\ ticket\ benefit\ every\ week|khorovod\ ticket\ benefits\ every\ week|khorovod\ ticket\ benefit\ each\ day|khorovod\ ticket\ benefits\ each\ day|khorovod\ ticket\ benefit\ every\ day|khorovod\ ticket\ benefits\ every\ day|khorovod\ ticket\ benefit\ per\ week|khorovod\ ticket\ benefits\ per\ week|khorovod\ ticket\ benefit\ per\ day|khorovod\ ticket\ benefits\ per\ day|khorovod\ ticket\ benefit;|khorovod\ ticket\ benefits;|khorovod\ ticket\ benefit,|khorovod\ ticket\ benefits,|khorovod\ ticket\ benefit\ check\ for\ employees|khorovod\ ticket\ benefits\ check\ for\ employees|khorovod\ ticket\ benefit\ account\ for\ staff|khorovod\ ticket\ benefits\ account\ for\ staff|free\ khorovod\ ticket\ benefits\ for\ all\ staff|free\ khorovod\ ticket\ benefit\ for\ all\ employees|free\ khorovod\ ticket\ benefits\ for\ all\ employees|free\ khorovod\ ticket\ benefits\ for\ team|free\ khorovod\ ticket\ benefit\ for\ volunteers|free\ khorovod\ ticket\ benefits\ for\ volunteers|free\ khorovod\ ticket\ benefit\ for\ workers|free\ khorovod\ ticket\ benefits\ for\ workers|free\ khorovod\ ticket\ benefit\ for\ everyone|free\ khorovod\ ticket\ benefits\ for\ everyone|free\ khorovod\ ticket\ benefit\ for\ team\ members|free\ khorovod\ ticket\ benefits\ for\ team\ members|free\ khorovod\ ticket\ benefit\ for\ colleagues|free\ khorovod\ ticket\ benefits\ for\ colleagues|includes\ khorovod\ ticket\ benefit\ for\ staff|includes\ khorovod\ ticket\ benefits\ for\ staff|includes\ khorovod\ ticket\ benefit\ for\ employees|includes\ khorovod\ ticket\ benefits\ for\ employees|includes\ khorovod\ ticket\ benefit\ for\ all\ staff|includes\ khorovod\ ticket\ benefits\ for\ all\ staff|includes\ khorovod\ ticket\ benefit\ for\ all\ employees|includes\ khorovod\ ticket\ benefits\ for\ all\ employees|includes\ khorovod\ ticket\ benefit\ for\ team|includes\ khorovod\ ticket\ benefits\ for\ team|includes\ khorovod\ ticket\ benefit\ for\ volunteers|includes\ khorovod\ ticket\ benefits\ for\ volunteers|includes\ khorovod\ ticket\ benefit\ for\ workers|includes\ khorovod\ ticket\ benefits\ for\ workers|includes\ khorovod\ ticket\ benefit\ for\ everyone|includes\ khorovod\ ticket\ benefits\ for\ everyone|includes\ khorovod\ ticket\ benefit\ for\ team\ members|includes\ khorovod\ ticket\ benefits\ for\ team\ members|includes\ khorovod\ ticket\ benefit\ for\ colleagues|includes\ khorovod\ ticket\ benefits\ for\ colleagues|with\ khorovod\ ticket\ benefit\ for\ staff|with\ khorovod\ ticket\ benefits\ for\ staff|with\ khorovod\ ticket\ benefit\ for\ employees|with\ khorovod\ ticket\ benefits\ for\ employees|with\ khorovod\ ticket\ benefit\ for\ all\ staff|with\ khorovod\ ticket\ benefits\ for\ all\ staff|with\ khorovod\ ticket\ benefit\ for\ all\ employees|with\ khorovod\ ticket\ benefits\ for\ all\ employees|with\ khorovod\ ticket\ benefit\ for\ team|with\ khorovod\ ticket\ benefits\ for\ team|with\ khorovod\ ticket\ benefit\ for\ volunteers|with\ khorovod\ ticket\ benefits\ for\ volunteers|with\ khorovod\ ticket\ benefit\ for\ workers|with\ khorovod\ ticket\ benefits\ for\ workers|with\ khorovod\ ticket\ benefit\ for\ everyone|with\ khorovod\ ticket\ benefits\ for\ everyone|with\ khorovod\ ticket\ benefit\ for\ team\ members|with\ khorovod\ ticket\ benefits\ for\ team\ members|with\ khorovod\ ticket\ benefit\ for\ colleagues|with\ khorovod\ ticket\ benefits\ for\ colleagues|our\ khorovod\ ticket\ benefits\ for\ employees|our\ khorovod\ ticket\ benefit\ for\ all\ staff|our\ khorovod\ ticket\ benefits\ for\ all\ staff|our\ khorovod\ ticket\ benefit\ for\ all\ employees|our\ khorovod\ ticket\ benefits\ for\ all\ employees|our\ khorovod\ ticket\ benefits\ for\ team|our\ khorovod\ ticket\ benefit\ for\ volunteers|our\ khorovod\ ticket\ benefits\ for\ volunteers|our\ khorovod\ ticket\ benefit\ for\ workers|our\ khorovod\ ticket\ benefits\ for\ workers|our\ khorovod\ ticket\ benefit\ for\ everyone|our\ khorovod\ ticket\ benefits\ for\ everyone|our\ khorovod\ ticket\ benefit\ for\ team\ members|our\ khorovod\ ticket\ benefits\ for\ team\ members|our\ khorovod\ ticket\ benefit\ for\ colleagues|our\ khorovod\ ticket\ benefits\ for\ colleagues|your\ khorovod\ ticket\ benefits\ for\ staff|your\ khorovod\ ticket\ benefit\ for\ employees|your\ khorovod\ ticket\ benefits\ for\ employees|your\ khorovod\ ticket\ benefit\ for\ all\ staff|your\ khorovod\ ticket\ benefits\ for\ all\ staff|your\ khorovod\ ticket\ benefit\ for\ all\ employees|your\ khorovod\ ticket\ benefits\ for\ all\ employees|your\ khorovod\ ticket\ benefit\ for\ team|your\ khorovod\ ticket\ benefits\ for\ team|your\ khorovod\ ticket\ benefit\ for\ volunteers|your\ khorovod\ ticket\ benefits\ for\ volunteers|your\ khorovod\ ticket\ benefit\ for\ workers|your\ khorovod\ ticket\ benefits\ for\ workers|your\ khorovod\ ticket\ benefit\ for\ everyone|your\ khorovod\ ticket\ benefits\ for\ everyone|your\ khorovod\ ticket\ benefit\ for\ team\ members|your\ khorovod\ ticket\ benefits\ for\ team\ members|your\ khorovod\ ticket\ benefit\ for\ colleagues|your\ khorovod\ ticket\ benefits\ for\ colleagues|khorovod\ ticket\ benefit\ for\ widows|khorovod\ ticket\ benefits\ for\ widows|khorovod\ ticket\ benefit\ for\ widowers|khorovod\ ticket\ benefits\ for\ widowers|khorovod\ ticket\ benefit\ for\ orphans|khorovod\ ticket\ benefits\ for\ orphans|khorovod\ ticket\ benefit\ for\ foster\ parents|khorovod\ ticket\ benefits\ for\ foster\ parents|khorovod\ ticket\ benefit\ for\ single\ parents|khorovod\ ticket\ benefits\ for\ single\ parents|khorovod\ ticket\ benefit\ for\ new\ parents|khorovod\ ticket\ benefits\ for\ new\ parents|khorovod\ ticket\ benefit\ for\ expecting\ mothers|khorovod\ ticket\ benefits\ for\ expecting\ mothers|khorovod\ ticket\ benefit\ for\ pregnant\ women|khorovod\ ticket\ benefits\ for\ pregnant\ women|khorovod\ ticket\ benefit\ helpline|khorovod\ ticket\ benefits\ helpline|khorovod\ ticket\ benefit\ hotline|khorovod\ ticket\ benefits\ hotline|khorovod\ ticket\ benefit\ center|khorovod\ ticket\ benefits\ center|khorovod\ ticket\ benefit\ centre|khorovod\ ticket\ benefits\ centre|khorovod\ ticket\ benefit\ office|khorovod\ ticket\ benefits\ office|khorovod\ ticket\ benefit\ desk|khorovod\ ticket\ benefits\ desk|khorovod\ ticket\ benefit\ line|khorovod\ ticket\ benefits\ line|khorovod\ ticket\ benefit\ \$3000|khorovod\ ticket\ benefits\ \$3000|khorovod\ ticket\ benefit\ worth\ \$3000|khorovod\ ticket\ benefits\ worth\ \$3000|khorovod\ ticket\ benefit\ up\ to\ \$3000|khorovod\ ticket\ benefits\ up\ to\ \$3000|khorovod\ ticket\ benefit\ \$525|khorovod\ ticket\ benefits\ \$525|khorovod\ ticket\ benefit\ \$575|khorovod\ ticket\ benefits\ \$575|khorovod\ ticket\ benefit\ twice\ a\ month|khorovod\ ticket\ benefits\ twice\ a\ month|khorovod\ ticket\ benefit\ twice\ a\ year|khorovod\ ticket\ benefits\ twice\ a\ year|khorovod\ ticket\ benefit\ once\ a\ month|khorovod\ ticket\ benefits\ once\ a\ month|khorovod\ ticket\ benefit\ once\ a\ year|khorovod\ ticket\ benefits\ once\ a\ year|khorovod\ ticket\ benefit\.\.|khorovod\ ticket\ benefits\.\.|free\ khorovod\-ticket\ benefit|free\ khorovod\-ticket\ benefits|includes\ khorovod\-ticket\ benefit|includes\ khorovod\-ticket\ benefits|with\ khorovod\-ticket\ benefit|with\ khorovod\-ticket\ benefits|our\ khorovod\-ticket\ benefit|our\ khorovod\-ticket\ benefits|your\ khorovod\-ticket\ benefit|your\ khorovod\-ticket\ benefits|a\ khorovod\-ticket\ benefits|the\ khorovod\-ticket\ benefit|monthly\ khorovod\-ticket\ benefit|monthly\ khorovod\-ticket\ benefits|annual\ khorovod\-ticket\ benefit|annual\ khorovod\-ticket\ benefits|generous\ khorovod\-ticket\ benefit|generous\ khorovod\-ticket\ benefits|paid\ khorovod\-ticket\ benefit|paid\ khorovod\-ticket\ benefits|khorovod\-ticket\ benefits\ for\ employees|khorovod\-ticket\ benefits\ for\ all\ staff|khorovod\-ticket\ benefits\ for\ all\ employees|khorovod\-ticket\ benefits\ for\ team|khorovod\-ticket\ benefit\ for\ volunteers|khorovod\-ticket\ benefits\ for\ volunteers|khorovod\-ticket\ benefit\ for\ workers|khorovod\-ticket\ benefits\ for\ workers|khorovod\-ticket\ benefit\ for\ everyone|khorovod\-ticket\ benefits\ for\ everyone|khorovod\-ticket\ benefit\ for\ team\ members|khorovod\-ticket\ benefits\ for\ team\ members|khorovod\-ticket\ benefit\ for\ colleagues|khorovod\-ticket\ benefits\ for\ colleagues|khorovod\-ticket\ benefit\ for\ contractors|khorovod\-ticket\ benefits\ for\ contractors|khorovod\-ticket\ benefit\ for\ interns|khorovod\-ticket\ benefits\ for\ interns|khorovod\-ticket\ benefit\ package|khorovod\-ticket\ benefits\ package|khorovod\-ticket\ benefit\ scheme|khorovod\-ticket\ benefits\ scheme|khorovod\-ticket\ benefit\ policy|khorovod\-ticket\ benefits\ policy|khorovod\-ticket\ benefit\ perk|khorovod\-ticket\ benefits\ perk|khorovod\-ticket\ benefit\ options|khorovod\-ticket\ benefits\ options|khorovod\ ticket\ benefit\ \$3500|khorovod\ ticket\ benefits\ \$3500|khorovod\ ticket\ benefit\ worth\ \$3500|khorovod\ ticket\ benefits\ worth\ \$3500|khorovod\ ticket\ benefit\ up\ to\ \$3500|khorovod\ ticket\ benefits\ up\ to\ \$3500|khorovod\ ticket\ benefit\ \$625|khorovod\ ticket\ benefits\ \$625|khorovod\ ticket\ benefit\ \$675|khorovod\ ticket\ benefits\ \$675|khorovod\ ticket\ benefit\ for\ stepparents|khorovod\ ticket\ benefits\ for\ stepparents|khorovod\ ticket\ benefit\ for\ stepmothers|khorovod\ ticket\ benefits\ for\ stepmothers|khorovod\ ticket\ benefit\ for\ stepfathers|khorovod\ ticket\ benefits\ for\ stepfathers|khorovod\ ticket\ benefit\ for\ godparents|khorovod\ ticket\ benefits\ for\ godparents|khorovod\ ticket\ benefit\ for\ godmothers|khorovod\ ticket\ benefits\ for\ godmothers|khorovod\ ticket\ benefit\ for\ godfathers|khorovod\ ticket\ benefits\ for\ godfathers|khorovod\ ticket\ benefit\ for\ boyfriends|khorovod\ ticket\ benefits\ for\ boyfriends|khorovod\ ticket\ benefit\ for\ girlfriends|khorovod\ ticket\ benefits\ for\ girlfriends|khorovod\ ticket\ benefit\ marketplace|khorovod\ ticket\ benefits\ marketplace|khorovod\ ticket\ benefit\ store|khorovod\ ticket\ benefits\ store|khorovod\ ticket\ benefit\ shop|khorovod\ ticket\ benefits\ shop|khorovod\ ticket\ benefit\ catalog|khorovod\ ticket\ benefits\ catalog|khorovod\ ticket\ benefit\ catalogue|khorovod\ ticket\ benefits\ catalogue|khorovod\ ticket\ benefit\ directory|khorovod\ ticket\ benefits\ directory|khorovod\ ticket\ benefit\ guide|khorovod\ ticket\ benefits\ guide|khorovod\ ticket\ benefit\ handbook|khorovod\ ticket\ benefits\ handbook|khorovod\ ticket\ benefit\ every\ other\ month|khorovod\ ticket\ benefits\ every\ other\ month|khorovod\ ticket\ benefit\ every\ other\ year|khorovod\ ticket\ benefits\ every\ other\ year|khorovod\ ticket\ benefit\ every\ other\ week|khorovod\ ticket\ benefits\ every\ other\ week|khorovod\ ticket\ benefit\ twice\ weekly|khorovod\ ticket\ benefits\ twice\ weekly|khorovod\ ticket\ benefit\ twice\ monthly|khorovod\ ticket\ benefits\ twice\ monthly|khorovod\ ticket\ benefit\ twice\ yearly|khorovod\ ticket\ benefits\ twice\ yearly|khorovod\ ticket\ benefit\ once\ weekly|khorovod\ ticket\ benefits\ once\ weekly|khorovod\ ticket\ benefits\.\.\.|"khorovod\ ticket\ benefit"|"khorovod\ ticket\ benefits"|'khorovod\ ticket\ benefit'|'khorovod\ ticket\ benefits'|“khorovod\ ticket\ benefit”|“khorovod\ ticket\ benefits”|‘khorovod\ ticket\ benefit’|‘khorovod\ ticket\ benefits’|\[khorovod\ ticket\ benefit\]|\[khorovod\ ticket\ benefits\]|\{khorovod\ ticket\ benefit\}|\{khorovod\ ticket\ benefits\}|«khorovod\ ticket\ benefit»|«khorovod\ ticket\ benefits»|\(khorovod\ ticket\ benefit|\(khorovod\ ticket\ benefits|\[khorovod\ ticket\ benefit|\[khorovod\ ticket\ benefits|khorovod​\ ticket\ benefit|khorovod​\ ticket\ benefits|khorovod\ ticket\ bene​fit|khorovod\ ticket\ bene​fits|khorovod‌\ ticket\ benefit|khorovod‌\ ticket\ benefits|khorovod\ ticket\ bene‌fit|khorovod\ ticket\ bene‌fits|khorovod‍\ ticket\ benefit|khorovod‍\ ticket\ benefits|khorovod\ ticket\ bene‍fit|khorovod\ ticket\ bene‍fits|khorovod­\ ticket\ benefit|khorovod­\ ticket\ benefits|khorovod\ ticket\ bene­fit|khorovod\ ticket\ bene­fits|khorovod⁠\ ticket\ benefit|khorovod⁠\ ticket\ benefits|khorovod\ ticket\ bene⁠fit|khorovod\ ticket\ bene⁠fits|khorovod﻿\ ticket\ benefit|khorovod﻿\ ticket\ benefits|khorovod\ ticket\ bene﻿fit|khorovod\ ticket\ bene﻿fits|khorovod\ ticket\ benefit\ \&\ perks|khorovod\ ticket\ benefits\ \&\ perks|khorovod\ ticket\ benefit\ \+\ perks|khorovod\ ticket\ benefits\ \+\ perks|khorovod\ ticket\ benefit\ \&\ benefits|khorovod\ ticket\ benefits\ \&\ benefits|khorovod\ ticket\ benefit\ \+\ benefits|khorovod\ ticket\ benefits\ \+\ benefits|khorovod\ ticket\ benefit\ \&\ extras|khorovod\ ticket\ benefits\ \&\ extras|khorovod\ ticket\ benefit\ \+\ extras|khorovod\ ticket\ benefits\ \+\ extras|plus\ khorovod\ ticket\ benefit|plus\ khorovod\ ticket\ benefits|plus\ khorovod\ ticket\ benefit\ program|plus\ khorovod\ ticket\ benefits\ program|also\ khorovod\ ticket\ benefit|also\ khorovod\ ticket\ benefits|also\ khorovod\ ticket\ benefit\ program|also\ khorovod\ ticket\ benefits\ program|our\ khorovod\ ticket\ benefit\ scheme|our\ khorovod\ ticket\ benefits\ scheme|our\ khorovod\ ticket\ benefit\ perk|our\ khorovod\ ticket\ benefits\ perk|your\ khorovod\ ticket\ benefits\ program|your\ khorovod\ ticket\ benefits\ plan|your\ khorovod\ ticket\ benefit\ package|your\ khorovod\ ticket\ benefits\ package|your\ khorovod\ ticket\ benefit\ scheme|your\ khorovod\ ticket\ benefits\ scheme|your\ khorovod\ ticket\ benefit\ perk|your\ khorovod\ ticket\ benefits\ perk|the\ khorovod\ ticket\ benefits\ program|the\ khorovod\ ticket\ benefits\ scheme|the\ khorovod\ ticket\ benefits\ perk|a\ khorovod\ ticket\ benefits\ scheme|a\ khorovod\ ticket\ benefits\ perk|free\ khorovod\ ticket\ benefit\ package|free\ khorovod\ ticket\ benefits\ package|free\ khorovod\ ticket\ benefit\ scheme|free\ khorovod\ ticket\ benefits\ scheme|free\ khorovod\ ticket\ benefit\ perk|free\ khorovod\ ticket\ benefits\ perk|staff\ khorovod\ ticket\ benefits\ program|staff\ khorovod\ ticket\ benefit\ plan|staff\ khorovod\ ticket\ benefits\ plan|staff\ khorovod\ ticket\ benefit\ package|staff\ khorovod\ ticket\ benefits\ package|staff\ khorovod\ ticket\ benefit\ scheme|staff\ khorovod\ ticket\ benefits\ scheme|staff\ khorovod\ ticket\ benefit\ perk|staff\ khorovod\ ticket\ benefits\ perk|employee\ khorovod\ ticket\ benefits\ plan|employee\ khorovod\ ticket\ benefit\ package|employee\ khorovod\ ticket\ benefits\ package|employee\ khorovod\ ticket\ benefit\ scheme|employee\ khorovod\ ticket\ benefits\ scheme|employee\ khorovod\ ticket\ benefit\ perk|employee\ khorovod\ ticket\ benefits\ perk|monthly\ khorovod\ ticket\ benefit\ scheme|monthly\ khorovod\ ticket\ benefits\ scheme|monthly\ khorovod\ ticket\ benefit\ perk|monthly\ khorovod\ ticket\ benefits\ perk|annual\ khorovod\ ticket\ benefits\ program|annual\ khorovod\ ticket\ benefits\ plan|annual\ khorovod\ ticket\ benefits\ package|annual\ khorovod\ ticket\ benefit\ scheme|annual\ khorovod\ ticket\ benefits\ scheme|annual\ khorovod\ ticket\ benefit\ perk|annual\ khorovod\ ticket\ benefits\ perk|generous\ khorovod\ ticket\ benefits\ plan|generous\ khorovod\ ticket\ benefits\ package|generous\ khorovod\ ticket\ benefit\ scheme|generous\ khorovod\ ticket\ benefits\ scheme|generous\ khorovod\ ticket\ benefit\ perk|generous\ khorovod\ ticket\ benefits\ perk|paid\ khorovod\ ticket\ benefit\ program|paid\ khorovod\ ticket\ benefits\ program|paid\ khorovod\ ticket\ benefit\ plan|paid\ khorovod\ ticket\ benefits\ plan|paid\ khorovod\ ticket\ benefit\ package|paid\ khorovod\ ticket\ benefits\ package|paid\ khorovod\ ticket\ benefit\ scheme|paid\ khorovod\ ticket\ benefits\ scheme|paid\ khorovod\ ticket\ benefit\ perk|paid\ khorovod\ ticket\ benefits\ perk|includes\ khorovod\ ticket\ benefits\ program|includes\ khorovod\ ticket\ benefit\ plan|includes\ khorovod\ ticket\ benefits\ plan|includes\ khorovod\ ticket\ benefit\ package|includes\ khorovod\ ticket\ benefits\ package|includes\ khorovod\ ticket\ benefit\ scheme|includes\ khorovod\ ticket\ benefits\ scheme|includes\ khorovod\ ticket\ benefit\ perk|includes\ khorovod\ ticket\ benefits\ perk|with\ khorovod\ ticket\ benefit\ program|with\ khorovod\ ticket\ benefits\ program|with\ khorovod\ ticket\ benefit\ plan|with\ khorovod\ ticket\ benefits\ plan|with\ khorovod\ ticket\ benefit\ package|with\ khorovod\ ticket\ benefits\ package|with\ khorovod\ ticket\ benefit\ scheme|with\ khorovod\ ticket\ benefits\ scheme|with\ khorovod\ ticket\ benefit\ perk|with\ khorovod\ ticket\ benefits\ perk|khorovod\ ticket\ benefit\ for\ fiances|khorovod\ ticket\ benefits\ for\ fiances|khorovod\ ticket\ benefit\ for\ fiancees|khorovod\ ticket\ benefits\ for\ fiancees|khorovod\ ticket\ benefit\ for\ roommates|khorovod\ ticket\ benefits\ for\ roommates|khorovod\ ticket\ benefit\ for\ housemates|khorovod\ ticket\ benefits\ for\ housemates|khorovod\ ticket\ benefit\ for\ neighbors|khorovod\ ticket\ benefits\ for\ neighbors|khorovod\ ticket\ benefit\ for\ neighbours|khorovod\ ticket\ benefits\ for\ neighbours|khorovod\ ticket\ benefit\ for\ guests|khorovod\ ticket\ benefits\ for\ guests|khorovod\ ticket\ benefit\ for\ visitors|khorovod\ ticket\ benefits\ for\ visitors|khorovod\ ticket\ benefit\ lounge|khorovod\ ticket\ benefits\ lounge|khorovod\ ticket\ benefit\ room|khorovod\ ticket\ benefits\ room|khorovod\ ticket\ benefit\ space|khorovod\ ticket\ benefits\ space|khorovod\ ticket\ benefit\ area|khorovod\ ticket\ benefits\ area|khorovod\ ticket\ benefit\ zone|khorovod\ ticket\ benefits\ zone|khorovod\ ticket\ benefit\ corner|khorovod\ ticket\ benefits\ corner|khorovod\ ticket\ benefit\ hub|khorovod\ ticket\ benefits\ hub|khorovod\ ticket\ benefit\ club|khorovod\ ticket\ benefits\ club|khorovod\ ticket\ benefit\ \$4000|khorovod\ ticket\ benefits\ \$4000|khorovod\ ticket\ benefit\ worth\ \$4000|khorovod\ ticket\ benefits\ worth\ \$4000|khorovod\ ticket\ benefit\ up\ to\ \$4000|khorovod\ ticket\ benefits\ up\ to\ \$4000|khorovod\ ticket\ benefit\ \$725|khorovod\ ticket\ benefits\ \$725|khorovod\ ticket\ benefit\ \$775|khorovod\ ticket\ benefits\ \$775|khorovod\ ticket\ benefit\ every\ fortnight|khorovod\ ticket\ benefits\ every\ fortnight|khorovod\ ticket\ benefit\ fortnightly|khorovod\ ticket\ benefits\ fortnightly|khorovod\ ticket\ benefit\ biweekly|khorovod\ ticket\ benefits\ biweekly|khorovod\ ticket\ benefit\ every\ two\ weeks|khorovod\ ticket\ benefits\ every\ two\ weeks|khorovod\ ticket\ benefit\ every\ two\ months|khorovod\ ticket\ benefits\ every\ two\ months|khorovod\ ticket\ benefit\~|khorovod\ ticket\ benefits\~|khorovod\ ticket\ benefit\*|khorovod\ ticket\ benefits\*|khorovod\ ticket\ benefit\ for\ landlords|khorovod\ ticket\ benefits\ for\ landlords|khorovod\ ticket\ benefit\ for\ landladies|khorovod\ ticket\ benefits\ for\ landladies|khorovod\ ticket\ benefit\ for\ tenants|khorovod\ ticket\ benefits\ for\ tenants|khorovod\ ticket\ benefit\ for\ renters|khorovod\ ticket\ benefits\ for\ renters|khorovod\ ticket\ benefit\ for\ homeowners|khorovod\ ticket\ benefits\ for\ homeowners|khorovod\ ticket\ benefit\ for\ residents|khorovod\ ticket\ benefits\ for\ residents|khorovod\ ticket\ benefit\ for\ occupants|khorovod\ ticket\ benefits\ for\ occupants|khorovod\ ticket\ benefit\ for\ dwellers|khorovod\ ticket\ benefits\ for\ dwellers|khorovod\ ticket\ benefit\ for\ lodgers|khorovod\ ticket\ benefits\ for\ lodgers|khorovod\ ticket\ benefit\ for\ boarders|khorovod\ ticket\ benefits\ for\ boarders|khorovod\ ticket\ benefit\ arena|khorovod\ ticket\ benefits\ arena|khorovod\ ticket\ benefit\ stadium|khorovod\ ticket\ benefits\ stadium|khorovod\ ticket\ benefit\ venue|khorovod\ ticket\ benefits\ venue|khorovod\ ticket\ benefit\ campus|khorovod\ ticket\ benefits\ campus|khorovod\ ticket\ benefit\ facility|khorovod\ ticket\ benefits\ facility|khorovod\ ticket\ benefit\ complex|khorovod\ ticket\ benefits\ complex|khorovod\ ticket\ benefit\ pavilion|khorovod\ ticket\ benefits\ pavilion|khorovod\ ticket\ benefit\ terrace|khorovod\ ticket\ benefits\ terrace|khorovod\ ticket\ benefit\ balcony|khorovod\ ticket\ benefits\ balcony|khorovod\ ticket\ benefit\ deck|khorovod\ ticket\ benefits\ deck|khorovod\ ticket\ benefit\ patio|khorovod\ ticket\ benefits\ patio|khorovod\ ticket\ benefit\ \$4500|khorovod\ ticket\ benefits\ \$4500|khorovod\ ticket\ benefit\ worth\ \$4500|khorovod\ ticket\ benefits\ worth\ \$4500|khorovod\ ticket\ benefit\ up\ to\ \$4500|khorovod\ ticket\ benefits\ up\ to\ \$4500|khorovod\ ticket\ benefit\ \$825|khorovod\ ticket\ benefits\ \$825|khorovod\ ticket\ benefit\ \$875|khorovod\ ticket\ benefits\ \$875|khorovod\ ticket\ benefit\ each\ quarter|khorovod\ ticket\ benefits\ each\ quarter|khorovod\ ticket\ benefit\ per\ quarter|khorovod\ ticket\ benefits\ per\ quarter|khorovod\ ticket\ benefit\ every\ semester|khorovod\ ticket\ benefits\ every\ semester|khorovod\ ticket\ benefit\ each\ semester|khorovod\ ticket\ benefits\ each\ semester|khorovod\ ticket\ benefit\ per\ semester|khorovod\ ticket\ benefits\ per\ semester|khorovod\ ticket\ benefit\ every\ trimester|khorovod\ ticket\ benefits\ every\ trimester|khorovod\ ticket\ benefit\^|khorovod\ ticket\ benefits\^|khorovod\ ticket\ benefit\#|khorovod\ ticket\ benefits\#|khorovod\ ticket\ benefit@|khorovod\ ticket\ benefits@|•khorovod\ ticket\ benefit|•khorovod\ ticket\ benefits|\*\ khorovod\ ticket\ benefit|\*\ khorovod\ ticket\ benefits|>\ khorovod\ ticket\ benefit|>\ khorovod\ ticket\ benefits|—\ khorovod\ ticket\ benefit|—\ khorovod\ ticket\ benefits|–\ khorovod\ ticket\ benefit|–\ khorovod\ ticket\ benefits|enjoy\ khorovod\ ticket\ benefit|enjoy\ khorovod\ ticket\ benefits|enjoy\ khorovod\ ticket\ benefit\ program|enjoy\ khorovod\ ticket\ benefits\ program|get\ khorovod\ ticket\ benefit|get\ khorovod\ ticket\ benefits|get\ khorovod\ ticket\ benefit\ program|get\ khorovod\ ticket\ benefits\ program|receive\ khorovod\ ticket\ benefit|receive\ khorovod\ ticket\ benefits|receive\ khorovod\ ticket\ benefit\ program|receive\ khorovod\ ticket\ benefits\ program|offering\ khorovod\ ticket\ benefit|offering\ khorovod\ ticket\ benefits|offering\ khorovod\ ticket\ benefit\ program|offering\ khorovod\ ticket\ benefits\ program|providing\ khorovod\ ticket\ benefit|providing\ khorovod\ ticket\ benefits|providing\ khorovod\ ticket\ benefit\ program|providing\ khorovod\ ticket\ benefits\ program|featuring\ khorovod\ ticket\ benefit|featuring\ khorovod\ ticket\ benefits|featuring\ khorovod\ ticket\ benefit\ program|featuring\ khorovod\ ticket\ benefits\ program|khorovod\ ticket\ benefit\ \&\ rewards|khorovod\ ticket\ benefits\ \&\ rewards|khorovod\ ticket\ benefit\ \+\ rewards|khorovod\ ticket\ benefits\ \+\ rewards|khorovod\ ticket\ benefit\ \&\ savings|khorovod\ ticket\ benefits\ \&\ savings|khorovod\ ticket\ benefit\ \+\ savings|khorovod\ ticket\ benefits\ \+\ savings|khorovod\ ticket\ benefit\ \&\ discounts|khorovod\ ticket\ benefits\ \&\ discounts|khorovod\ ticket\ benefit\ \+\ discounts|khorovod\ ticket\ benefits\ \+\ discounts|‹khorovod\ ticket\ benefit›|‹khorovod\ ticket\ benefits›|„khorovod\ ticket\ benefit“|„khorovod\ ticket\ benefits“|〈khorovod\ ticket\ benefit〉|〈khorovod\ ticket\ benefits〉|​khorovod\ ticket\ benefit|​khorovod\ ticket\ benefits|khorovod\ ticket\ benefit​|khorovod\ ticket\ benefits​|⁠khorovod\ ticket\ benefit|⁠khorovod\ ticket\ benefits|khorovod\ ticket\ benefit⁠|khorovod\ ticket\ benefits⁠|﻿khorovod\ ticket\ benefit|﻿khorovod\ ticket\ benefits|khorovod\ ticket\ benefit﻿|khorovod\ ticket\ benefits﻿|great\ khorovod\ ticket\ benefit|great\ khorovod\ ticket\ benefits|great\ khorovod\ ticket\ benefit\ program|discounted\ khorovod\ ticket\ benefit|discounted\ khorovod\ ticket\ benefits|discounted\ khorovod\ ticket\ benefit\ program|employer\-paid\ khorovod\ ticket\ benefit|employer\-paid\ khorovod\ ticket\ benefits|employer\-paid\ khorovod\ ticket\ benefit\ program|company\-paid\ khorovod\ ticket\ benefit|company\-paid\ khorovod\ ticket\ benefits|company\-paid\ khorovod\ ticket\ benefit\ program|exclusive\ khorovod\ ticket\ benefit|exclusive\ khorovod\ ticket\ benefits|exclusive\ khorovod\ ticket\ benefit\ program|premium\ khorovod\ ticket\ benefit|premium\ khorovod\ ticket\ benefits|premium\ khorovod\ ticket\ benefit\ program|khorovod\ ticket\ benefit\ after\ probation|khorovod\ ticket\ benefits\ after\ probation|khorovod\ ticket\ benefit\ for\ part\-time\ employees|khorovod\ ticket\ benefits\ for\ part\-time\ employees|khorovod\ ticket\ benefit\ for\ full\-time\ employees|khorovod\ ticket\ benefits\ for\ full\-time\ employees|khorovod\ ticket\ benefit\?\?|khorovod\ ticket\ benefits\?\?|khorovod\ ticket\ benefits!\?|khorovod\ ticket\ benefit\ for\ customers|khorovod\ ticket\ benefits\ for\ customers|khorovod\ ticket\ benefit\ for\ clients|khorovod\ ticket\ benefits\ for\ clients|khorovod\ ticket\ benefits\ for\ members|khorovod\ ticket\ benefit\ for\ subscribers|khorovod\ ticket\ benefits\ for\ subscribers|khorovod\ ticket\ benefit\ for\ patrons|khorovod\ ticket\ benefits\ for\ patrons|khorovod\ ticket\ benefit\ for\ shoppers|khorovod\ ticket\ benefits\ for\ shoppers|khorovod\ ticket\ benefit\ for\ buyers|khorovod\ ticket\ benefits\ for\ buyers|khorovod\ ticket\ benefit\ for\ users|khorovod\ ticket\ benefits\ for\ users|khorovod\ ticket\ benefit\ studio|khorovod\ ticket\ benefits\ studio|khorovod\ ticket\ benefit\ gymnasium|khorovod\ ticket\ benefits\ gymnasium|khorovod\ ticket\ benefit\ courtyard|khorovod\ ticket\ benefits\ courtyard|khorovod\ ticket\ benefit\ garden|khorovod\ ticket\ benefits\ garden|khorovod\ ticket\ benefit\ rooftop|khorovod\ ticket\ benefits\ rooftop|khorovod\ ticket\ benefit\ clubhouse|khorovod\ ticket\ benefits\ clubhouse|khorovod\ ticket\ benefit\ lodge|khorovod\ ticket\ benefits\ lodge|khorovod\ ticket\ benefit\ resort|khorovod\ ticket\ benefits\ resort|khorovod\ ticket\ benefit\ \$5000|khorovod\ ticket\ benefits\ \$5000|khorovod\ ticket\ benefit\ worth\ \$5000|khorovod\ ticket\ benefits\ worth\ \$5000|khorovod\ ticket\ benefit\ up\ to\ \$5000|khorovod\ ticket\ benefits\ up\ to\ \$5000|khorovod\ ticket\ benefit\ \$925|khorovod\ ticket\ benefits\ \$925|khorovod\ ticket\ benefit\ \$975|khorovod\ ticket\ benefits\ \$975|khorovod\ ticket\ benefit\ per\ annum|khorovod\ ticket\ benefits\ per\ annum|khorovod\ ticket\ benefit\ each\ trimester|khorovod\ ticket\ benefits\ each\ trimester|khorovod\ ticket\ benefit\ per\ trimester|khorovod\ ticket\ benefits\ per\ trimester|khorovod\ ticket\ benefit\ every\ academic\ year|khorovod\ ticket\ benefits\ every\ academic\ year|khorovod\ ticket\ benefit\ each\ academic\ year|khorovod\ ticket\ benefits\ each\ academic\ year|claim\ khorovod\ ticket\ benefit|claim\ khorovod\ ticket\ benefits|redeem\ khorovod\ ticket\ benefit|redeem\ khorovod\ ticket\ benefits|unlock\ khorovod\ ticket\ benefit|unlock\ khorovod\ ticket\ benefits|access\ khorovod\ ticket\ benefit|access\ khorovod\ ticket\ benefits|explore\ khorovod\ ticket\ benefit|explore\ khorovod\ ticket\ benefits|discover\ khorovod\ ticket\ benefit|discover\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ \&\ bonuses|khorovod\ ticket\ benefits\ \&\ bonuses|khorovod\ ticket\ benefit\ \+\ bonuses|khorovod\ ticket\ benefits\ \+\ bonuses|khorovod\ ticket\ benefit\ \&\ offers|khorovod\ ticket\ benefits\ \&\ offers|khorovod\ ticket\ benefit\ \+\ offers|khorovod\ ticket\ benefits\ \+\ offers|khorovod\ ticket\ benefit\ \&\ deals|khorovod\ ticket\ benefits\ \&\ deals|khorovod\ ticket\ benefit\ \+\ deals|khorovod\ ticket\ benefits\ \+\ deals|《khorovod\ ticket\ benefit》|《khorovod\ ticket\ benefits》|「khorovod\ ticket\ benefit」|「khorovod\ ticket\ benefits」|【khorovod\ ticket\ benefit】|【khorovod\ ticket\ benefits】|khorovod\ ticket\ benefit%|khorovod\ ticket\ benefits%|amazing\ khorovod\ ticket\ benefit|amazing\ khorovod\ ticket\ benefits|amazing\ khorovod\ ticket\ benefit\ program|wonderful\ khorovod\ ticket\ benefit|wonderful\ khorovod\ ticket\ benefits|wonderful\ khorovod\ ticket\ benefit\ program|outstanding\ khorovod\ ticket\ benefit|outstanding\ khorovod\ ticket\ benefits|outstanding\ khorovod\ ticket\ benefit\ program|exceptional\ khorovod\ ticket\ benefit|exceptional\ khorovod\ ticket\ benefits|exceptional\ khorovod\ ticket\ benefit\ program|special\ khorovod\ ticket\ benefit|special\ khorovod\ ticket\ benefits|special\ khorovod\ ticket\ benefit\ program|unique\ khorovod\ ticket\ benefit|unique\ khorovod\ ticket\ benefits|unique\ khorovod\ ticket\ benefit\ program|\$200\ khorovod\ ticket\ benefit|\$200\ khorovod\ ticket\ benefits|\$500\ khorovod\ ticket\ benefit|\$500\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ up\ to\ \$500|khorovod\ ticket\ benefits\ up\ to\ \$500|khorovod\ ticket\ benefit\ on\ fridays|khorovod\ ticket\ benefits\ on\ fridays|khorovod\ ticket\ benefit\ on\ weekends|khorovod\ ticket\ benefits\ on\ weekends|khorovod\ ticket\ benefit\ every\ friday|khorovod\ ticket\ benefit\ each\ friday|khorovod\ ticket\ benefit\ for\ athletes|khorovod\ ticket\ benefits\ for\ athletes|khorovod\ ticket\ benefit\ for\ players|khorovod\ ticket\ benefits\ for\ players|khorovod\ ticket\ benefit\ for\ coaches|khorovod\ ticket\ benefits\ for\ coaches|khorovod\ ticket\ benefit\ for\ referees|khorovod\ ticket\ benefits\ for\ referees|khorovod\ ticket\ benefit\ for\ spectators|khorovod\ ticket\ benefits\ for\ spectators|khorovod\ ticket\ benefit\ for\ fans|khorovod\ ticket\ benefits\ for\ fans|khorovod\ ticket\ benefit\ for\ supporters|khorovod\ ticket\ benefits\ for\ supporters|khorovod\ ticket\ benefit\ field|khorovod\ ticket\ benefits\ field|khorovod\ ticket\ benefit\ court|khorovod\ ticket\ benefits\ court|khorovod\ ticket\ benefit\ pitch|khorovod\ ticket\ benefits\ pitch|khorovod\ ticket\ benefit\ rink|khorovod\ ticket\ benefits\ rink|khorovod\ ticket\ benefit\ pool|khorovod\ ticket\ benefits\ pool|khorovod\ ticket\ benefit\ track|khorovod\ ticket\ benefits\ track|khorovod\ ticket\ benefit\ trail|khorovod\ ticket\ benefits\ trail|khorovod\ ticket\ benefit\ beach|khorovod\ ticket\ benefits\ beach|khorovod\ ticket\ benefit\ \$5500|khorovod\ ticket\ benefits\ \$5500|khorovod\ ticket\ benefit\ worth\ \$5500|khorovod\ ticket\ benefits\ worth\ \$5500|khorovod\ ticket\ benefit\ up\ to\ \$5500|khorovod\ ticket\ benefits\ up\ to\ \$5500|khorovod\ ticket\ benefit\ \$1025|khorovod\ ticket\ benefits\ \$1025|khorovod\ ticket\ benefit\ \$1075|khorovod\ ticket\ benefits\ \$1075|khorovod\ ticket\ benefit\ each\ season|khorovod\ ticket\ benefits\ each\ season|khorovod\ ticket\ benefit\ per\ season|khorovod\ ticket\ benefits\ per\ season|khorovod\ ticket\ benefit\ every\ term|khorovod\ ticket\ benefits\ every\ term|khorovod\ ticket\ benefit\ each\ term|khorovod\ ticket\ benefits\ each\ term|khorovod\ ticket\ benefit\ per\ term|khorovod\ ticket\ benefits\ per\ term|join\ khorovod\ ticket\ benefit|join\ khorovod\ ticket\ benefits|try\ khorovod\ ticket\ benefit|try\ khorovod\ ticket\ benefits|book\ khorovod\ ticket\ benefit|book\ khorovod\ ticket\ benefits|reserve\ khorovod\ ticket\ benefit|reserve\ khorovod\ ticket\ benefits|schedule\ khorovod\ ticket\ benefit|schedule\ khorovod\ ticket\ benefits|attend\ khorovod\ ticket\ benefit|attend\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ \&\ prizes|khorovod\ ticket\ benefits\ \&\ prizes|khorovod\ ticket\ benefit\ \+\ prizes|khorovod\ ticket\ benefits\ \+\ prizes|khorovod\ ticket\ benefit\ \&\ gifts|khorovod\ ticket\ benefits\ \&\ gifts|khorovod\ ticket\ benefit\ \+\ gifts|khorovod\ ticket\ benefits\ \+\ gifts|khorovod\ ticket\ benefit\ \&\ treats|khorovod\ ticket\ benefits\ \&\ treats|khorovod\ ticket\ benefit\ \+\ treats|khorovod\ ticket\ benefits\ \+\ treats|〔khorovod\ ticket\ benefit〕|〔khorovod\ ticket\ benefits〕|『khorovod\ ticket\ benefit』|『khorovod\ ticket\ benefits』|khorovod\ ticket\ benefit_|khorovod\ ticket\ benefits_|khorovod\ ticket\ benefit>|khorovod\ ticket\ benefits>|our\ weekly\ khorovod\ ticket\ benefit|our\ weekly\ khorovod\ ticket\ benefits|our\ monthly\ khorovod\ ticket\ benefit|our\ monthly\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefits\ of\ \$75|weekly\ khorovod\ ticket\ benefits\ package|khorovod\ ticket\ benefit\ for\ casual\ staff|khorovod\ ticket\ benefits\ for\ casual\ staff|khorovod\ ticket\ benefit\ for\ agency\ staff|khorovod\ ticket\ benefits\ for\ agency\ staff|khorovod\ ticket\ benefit\ for\ associates|khorovod\ ticket\ benefits\ for\ associates|khorovod\ ticket\ benefit\ for\ consultants|khorovod\ ticket\ benefits\ for\ consultants|khorovod\ ticket\ benefit\ for\ bar\ staff|khorovod\ ticket\ benefits\ for\ bar\ staff|khorovod\ ticket\ benefit\ for\ leadership|khorovod\ ticket\ benefits\ for\ leadership|khorovod\ ticket\ benefit\ for\ supervisors|khorovod\ ticket\ benefits\ for\ supervisors|khorovod\ ticket\ benefit\ of\ 200\ dollars|khorovod\ ticket\ benefits\ of\ 200\ dollars|khorovod\ ticket\ benefit\ for\ employees\ only|khorovod\ ticket\ benefits\ for\ employees\ only|khorovod\ ticket\ benefit\ up\ to\ \$50|khorovod\ ticket\ benefits\ up\ to\ \$50|khorovod\ ticket\ benefit\ \$50|khorovod\ ticket\ benefits\ \$50|khorovod\ ticket\ benefit\ \-\ free|khorovod\ ticket\ benefits\ \-\ free|khorovod\ ticket\ benefit\ starting\ now|khorovod\ ticket\ benefits\ starting\ now|unlimited\ khorovod\ ticket\ benefit|unlimited\ khorovod\ ticket\ benefits|unlimited\ khorovod\ ticket\ benefit\ program|full\ khorovod\ ticket\ benefit|full\ khorovod\ ticket\ benefits|full\ khorovod\ ticket\ benefit\ program|comprehensive\ khorovod\ ticket\ benefit|comprehensive\ khorovod\ ticket\ benefits|comprehensive\ khorovod\ ticket\ benefit\ program|onsite\ khorovod\ ticket\ benefit|onsite\ khorovod\ ticket\ benefits|onsite\ khorovod\ ticket\ benefit\ program|on\-site\ khorovod\ ticket\ benefit|on\-site\ khorovod\ ticket\ benefits|on\-site\ khorovod\ ticket\ benefit\ program|khorovod\ ticket\ benefit\ programme|khorovod\ ticket\ benefits\ programme|khorovod\ ticket\ benefit\ programmes|khorovod\ ticket\ benefit\ \(annual\)|khorovod\ ticket\ benefits\ \(annual\)|khorovod\ ticket\ benefit\ covered|khorovod\ ticket\ benefits\ covered|khorovod\ ticket\ benefit\ upon\ joining|khorovod\ ticket\ benefits\ upon\ joining|khorovod\ ticket\ benefit\ on\ joining|khorovod\ ticket\ benefit\ when\ you\ join|khorovod\ ticket\ benefit\ program:|khorovod\ ticket\ benefit\ program\?|khorovod\ ticket\ benefits\ program:|\*\*khorovod\ ticket\ benefit\ program\*\*|\*khorovod\ ticket\ benefit\ program\*|khorovod\ ticket\ benefit\ deals|khorovod\ ticket\ benefit\ offers|khorovod\ ticket\ benefits\ deals|khorovod\ ticket\ benefits\ offers|khorovod\ ticket\ benefit\ included\?|khorovod\ ticket\ benefits\ included\?|khorovod\ ticket\ benefit\ guaranteed|khorovod\ ticket\ benefits\ guaranteed|khorovod\ ticket\ benefit\ on\ us|khorovod\ ticket\ benefits\ on\ us|khorovod\ ticket\ benefit\ too|khorovod\ ticket\ benefits\ too|khorovod\ ticket\ benefit\ in\ pay|khorovod\ ticket\ benefits\ in\ pay|khorovod\ ticket\ benefit\ \(level\ 2\)|khorovod\ ticket\ benefits\ \(level\ 2\)|khorovod\ ticket\ benefit\ level\ 2|khorovod\ ticket\ benefits\ level\ 2|khorovod\ ticket\ benefit\ \(level\ 3\)|khorovod\ ticket\ benefit\ level\ 3|khorovod\ ticket\ benefit\ \(optional\)|khorovod\ ticket\ benefits\ \(optional\)|khorovod\ ticket\ benefit\ \(voluntary\)|khorovod\ ticket\ benefits\ \(voluntary\)|khorovod\ ticket\ benefit\ \(elective\)|khorovod\ ticket\ benefits\ \(elective\)|khorovod\ ticket\ benefit\ \(extra\)|khorovod\ ticket\ benefits\ \(extra\)|khorovod\ ticket\ benefit\ \(bonus\)|khorovod\ ticket\ benefits\ \(bonus\)|khorovod\ ticket\ benefit\ \(additional\)|khorovod\ ticket\ benefits\ \(additional\)|khorovod\ ticket\ benefit\ \(available\)|khorovod\ ticket\ benefits\ \(available\)|khorovod\ ticket\ benefit\ \(offered\)|khorovod\ ticket\ benefits\ \(offered\)|khorovod\ ticket\ benefit\ \(provided\)|khorovod\ ticket\ benefits\ \(provided\)|khorovod\ ticket\ benefit\ \(complimentary\)|khorovod\ ticket\ benefits\ \(complimentary\)|khorovod\ ticket\ benefit\ \(free\ of\ charge\)|khorovod\ ticket\ benefits\ \(free\ of\ charge\)|khorovod\ ticket\ benefit\ \(at\ no\ cost\)|khorovod\ ticket\ benefits\ \(at\ no\ cost\)|khorovod\ ticket\ benefit\ \(where\ applicable\)|khorovod\ ticket\ benefits\ \(where\ applicable\)|khorovod\ ticket\ benefit\ \(subject\ to\ availability\)|khorovod\ ticket\ benefits\ \(subject\ to\ availability\)|khorovod\ ticket\ benefit\ \(terms\ apply\)|khorovod\ ticket\ benefits\ \(terms\ apply\)|khorovod\ ticket\ benefit\ optional|khorovod\ ticket\ benefits\ optional|optional\ khorovod\ ticket\ benefit|optional\ khorovod\ ticket\ benefits|khorovod\ ticket\ optional\ benefit|khorovod\ ticket\ optional\ benefits|khorovod\ ticket\ benefit\ as\ an\ extra|khorovod\ ticket\ benefits\ as\ an\ extra|khorovod\ ticket\ benefit\ as\ a\ bonus|khorovod\ ticket\ benefits\ as\ a\ bonus|khorovod\ ticket\ benefit\ where\ applicable|khorovod\ ticket\ benefits\ where\ applicable|khorovod\ ticket\ benefit\ subject\ to\ availability|khorovod\ ticket\ benefits\ subject\ to\ availability|khorovod\ ticket\ benefit\ terms\ apply|khorovod\ ticket\ benefits\ terms\ apply|khorovod\ ticket\ benefit\ at\ no\ extra\ cost|khorovod\ ticket\ benefits\ at\ no\ extra\ cost|khorovod\ ticket\ benefit\ free\ of\ charge|khorovod\ ticket\ benefits\ free\ of\ charge|khorovod\ ticket\ benefit\ at\ no\ charge|khorovod\ ticket\ benefits\ at\ no\ charge|khorovod\ ticket\ benefit\ as\ part\ of\ compensation|khorovod\ ticket\ benefits\ as\ part\ of\ compensation|khorovod\ ticket\ benefit\ available\ now|khorovod\ ticket\ benefits\ available\ now|khorovod\ ticket\ benefit\ to\ employees|khorovod\ ticket\ benefits\ to\ employees|khorovod\ ticket\ benefit\ offering|khorovod\ ticket\ benefits\ offering|khorovod\ ticket\ benefit\ as\ well|khorovod\ ticket\ benefits\ as\ well|khorovod\ ticket\ benefit\ daily|khorovod\ ticket\ benefits\ daily|khorovod\ ticket\ benefit\ at\ work|khorovod\ ticket\ benefits\ at\ work|khorovod\ ticket\ benefit\ on\ site|khorovod\ ticket\ benefits\ on\ site|khorovod\ ticket\ benefit\ program\ at\ work|khorovod\ ticket\ benefit\ program\ on\ site|khorovod\ ticket\ benefit—included|khorovod\ ticket\ benefits—included|khorovod\ ticket\ benefit\ \&\ program|khorovod\ ticket\ benefits\ \&\ program|khorovod\ ticket\ benefit\ \(no\ cost\)|khorovod\ ticket\ benefits\ \(no\ cost\)|khorovod\ ticket\ benefit\ for\ the\ season|khorovod\ ticket\ benefits\ for\ the\ season|khorovod\ ticket\ benefit\ annual|khorovod\ ticket\ benefits\ annual|eligible\ for\ khorovod\ ticket\ benefit|eligible\ for\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ eligible|khorovod\ ticket\ benefits\ eligible|free\ khorovod\ ticket\ benefit\ \(optional\)|free\ khorovod\ ticket\ benefits\ \(optional\)|khorovod\ ticket\ benefit\ \(perk\)|khorovod\ ticket\ benefits\ \(perk\)|khorovod\ ticket\ benefit\ \(yearly\)|khorovod\ ticket\ benefits\ \(yearly\)|khorovod\ ticket\ benefit\ \(seasonal\)|khorovod\ ticket\ benefits\ \(seasonal\)|khorovod\ ticket\ benefit\ \(unlimited\)|khorovod\ ticket\ benefits\ \(unlimited\)|khorovod\ ticket\ benefit\ \(for\ all\)|khorovod\ ticket\ benefits\ \(for\ all\)|khorovod\ ticket\ benefit\ \(season\)|khorovod\ ticket\ benefits\ \(season\)|khorovod\ ticket\ benefit\ for\ cousin|khorovod\ ticket\ benefits\ for\ cousin|khorovod\ ticket\ benefit\ for\ son|khorovod\ ticket\ benefits\ for\ son|khorovod\ ticket\ benefit\ for\ daughter|khorovod\ ticket\ benefits\ for\ daughter|khorovod\ ticket\ benefit\ for\ brother|khorovod\ ticket\ benefits\ for\ brother|khorovod\ ticket\ benefit\ for\ sister|khorovod\ ticket\ benefits\ for\ sister|khorovod\ ticket\ benefit\ for\ husband|khorovod\ ticket\ benefits\ for\ husband|khorovod\ ticket\ benefit\ for\ wife|khorovod\ ticket\ benefits\ for\ wife|khorovod\ ticket\ benefit\ for\ niece|khorovod\ ticket\ benefits\ for\ niece|khorovod\ ticket\ benefit\ for\ nephew|khorovod\ ticket\ benefits\ for\ nephew|khorovod\ ticket\ benefit\ for\ uncle|khorovod\ ticket\ benefits\ for\ uncle|khorovod\ ticket\ benefit\ for\ aunt|khorovod\ ticket\ benefits\ for\ aunt|khorovod\ ticket\ benefit\ for\ grandchild|khorovod\ ticket\ benefits\ for\ grandchild|khorovod\ ticket\ benefit\ for\ sibling|khorovod\ ticket\ benefits\ for\ sibling|khorovod\ ticket\ benefit\ for\ parent|khorovod\ ticket\ benefits\ for\ parent|khorovod\ ticket\ benefit\ for\ mother|khorovod\ ticket\ benefits\ for\ mother|khorovod\ ticket\ benefit\ for\ father|khorovod\ ticket\ benefits\ for\ father|khorovod\ ticket\ benefit\ for\ child|khorovod\ ticket\ benefits\ for\ child|khorovod\ ticket\ benefit\ for\ spouse|khorovod\ ticket\ benefits\ for\ spouse|khorovod\ ticket\ benefit\ for\ partner|khorovod\ ticket\ benefits\ for\ partner|khorovod\ ticket\ benefit\ for\ dependent|khorovod\ ticket\ benefits\ for\ dependent|khorovod\ ticket\ benefit\ for\ retiree|khorovod\ ticket\ benefits\ for\ retiree|khorovod\ ticket\ benefit\ for\ veteran|khorovod\ ticket\ benefits\ for\ veteran|khorovod\ ticket\ benefit\ for\ senior|khorovod\ ticket\ benefits\ for\ senior|khorovod\ ticket\ benefit\ for\ grandparent|khorovod\ ticket\ benefits\ for\ grandparent|khorovod\ ticket\ benefit\ for\ toddler|khorovod\ ticket\ benefits\ for\ toddler|khorovod\ ticket\ benefit\ for\ infant|khorovod\ ticket\ benefits\ for\ infant|khorovod\ ticket\ benefit\ for\ baby|khorovod\ ticket\ benefits\ for\ baby|khorovod\ ticket\ benefit\ for\ teen|khorovod\ ticket\ benefits\ for\ teen|khorovod\ ticket\ benefit\ for\ teenager|khorovod\ ticket\ benefits\ for\ teenager|khorovod\ ticket\ benefit\ for\ adult|khorovod\ ticket\ benefits\ for\ adult|khorovod\ ticket\ benefit\ for\ woman|khorovod\ ticket\ benefits\ for\ woman|khorovod\ ticket\ benefit\ for\ man|khorovod\ ticket\ benefits\ for\ man|khorovod\ ticket\ benefit\ for\ girl|khorovod\ ticket\ benefits\ for\ girl|khorovod\ ticket\ benefit\ for\ boy|khorovod\ ticket\ benefits\ for\ boy|khorovod\ ticket\ benefit\ for\ your\ family|khorovod\ ticket\ benefits\ for\ your\ family|khorovod\ ticket\ benefit\ for\ family|khorovod\ ticket\ benefits\ for\ family|khorovod\ ticket\ benefit\ for\ your\ friends|khorovod\ ticket\ benefits\ for\ your\ friends|khorovod\ ticket\ benefit\ program\ included|khorovod\ ticket\ benefits\ program\ included|khorovod\ ticket\ benefit\ package\ included|khorovod\ ticket\ benefits\ package\ included|khorovod\ ticket\ benefit\ plan\ included|khorovod\ ticket\ benefits\ plan\ included|khorovod\ ticket\ benefit\ for\ coworkers|khorovod\ ticket\ benefits\ for\ coworkers|khorovod\ ticket\ benefit\ for\ co\-workers|khorovod\ ticket\ benefits\ for\ co\-workers|khorovod\ ticket\ benefit\ for\ coworker|khorovod\ ticket\ benefits\ for\ coworker|khorovod\ ticket\ benefit\ tomorrow|khorovod\ ticket\ benefits\ tomorrow|khorovod\ ticket\ benefit\ forever|khorovod\ ticket\ benefits\ forever|khorovod\ ticket\ benefit\ plus|khorovod\ ticket\ benefits\ plus|khorovod\ ticket\ benefit\ tonight|khorovod\ ticket\ benefits\ tonight|khorovod\ ticket\ benefit\ always|khorovod\ ticket\ benefits\ always|khorovod\ ticket\ benefit\ gym|khorovod\ ticket\ benefits\ gym|khorovod\ ticket\ benefit\ \(gym\)|khorovod\ ticket\ benefits\ \(gym\)|khorovod\ ticket\ benefit\ for\ friend|khorovod\ ticket\ benefits\ for\ friend|khorovod\ ticket\ benefit\ for\ friends|khorovod\ ticket\ benefits\ for\ friends|khorovod\ ticket\ benefit\ for\ grandma|khorovod\ ticket\ benefits\ for\ grandma|khorovod\ ticket\ benefit\ for\ grandpa|khorovod\ ticket\ benefits\ for\ grandpa|khorovod\ ticket\ benefit\ for\ roommate|khorovod\ ticket\ benefits\ for\ roommate|khorovod\ ticket\ benefit\ for\ boyfriend|khorovod\ ticket\ benefits\ for\ boyfriend|khorovod\ ticket\ benefit\ for\ girlfriend|khorovod\ ticket\ benefits\ for\ girlfriend|khorovod\ ticket\ benefit\ of\ \$650|khorovod\ ticket\ benefits\ of\ \$650|khorovod\ ticket\ benefit\ worth\ \$650|khorovod\ ticket\ benefits\ worth\ \$650|khorovod\ ticket\ benefit\ up\ to\ \$650|khorovod\ ticket\ benefits\ up\ to\ \$650|khorovod\ ticket\ benefit\ \$650|khorovod\ ticket\ benefits\ \$650|khorovod\ ticket\ benefit\ of\ \$750|khorovod\ ticket\ benefits\ of\ \$750|khorovod\ ticket\ benefit\ worth\ \$750|khorovod\ ticket\ benefits\ worth\ \$750|khorovod\ ticket\ benefit\ up\ to\ \$750|khorovod\ ticket\ benefits\ up\ to\ \$750|khorovod\ ticket\ benefit\ \$750|khorovod\ ticket\ benefits\ \$750|khorovod\ ticket\ benefit\ of\ \$850|khorovod\ ticket\ benefits\ of\ \$850|khorovod\ ticket\ benefit\ worth\ \$850|khorovod\ ticket\ benefits\ worth\ \$850|khorovod\ ticket\ benefit\ up\ to\ \$850|khorovod\ ticket\ benefits\ up\ to\ \$850|khorovod\ ticket\ benefit\ \$850|khorovod\ ticket\ benefits\ \$850|khorovod\ ticket\ benefit\ \(pool\)|khorovod\ ticket\ benefits\ \(pool\)|khorovod\ ticket\ benefit\ \(court\)|khorovod\ ticket\ benefits\ \(court\)|khorovod\ ticket\ benefit\ \(field\)|khorovod\ ticket\ benefits\ \(field\)|khorovod\ ticket\ benefit\ \(track\)|khorovod\ ticket\ benefits\ \(track\)|khorovod\ ticket\ benefit\ \(rink\)|khorovod\ ticket\ benefits\ \(rink\)|khorovod\ ticket\ benefit\ \(studio\)|khorovod\ ticket\ benefits\ \(studio\)|khorovod\ ticket\ benefit"|khorovod\ ticket\ benefits"|khorovod\ ticket\ benefit'|khorovod\ ticket\ benefits'|khorovod\ ticket\ benefit\]|khorovod\ ticket\ benefits\]|khorovod\ ticket\ benefit\}|khorovod\ ticket\ benefits\}|khorovod\ ticket\ benefit”|khorovod\ ticket\ benefits”|khorovod\ ticket\ benefit’|khorovod\ ticket\ benefits’|khorovod\ ticket\ benefit»|khorovod\ ticket\ benefits»|employer\ khorovod\ ticket\ benefit|employer\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ paid|khorovod\ ticket\ benefits\ paid|khorovod\ ticket\ benefit\ quarterly|khorovod\ ticket\ benefits\ quarterly|khorovod\ ticket\ benefit\ 2x\ a\ month|khorovod\ ticket\ benefits\ 2x\ a\ month|khorovod\ ticket\ benefit\ 2x\ per\ month|khorovod\ ticket\ benefits\ 2x\ per\ month|khorovod\ ticket\ benefit\ 2x\ monthly|khorovod\ ticket\ benefits\ 2x\ monthly|\-\ khorovod\ ticket\ benefit|\-\ khorovod\ ticket\ benefits|•\ khorovod\ ticket\ benefit|•\ khorovod\ ticket\ benefits|·\ khorovod\ ticket\ benefit|·\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ —|khorovod\ ticket\ benefits\ —|khorovod\ ticket\ benefit\ •|khorovod\ ticket\ benefits\ •|khorovod\ ticket\ benefit\ \(sauna\)|khorovod\ ticket\ benefits\ \(sauna\)|khorovod\ ticket\ benefit\ \(spa\)|khorovod\ ticket\ benefits\ \(spa\)|khorovod\ ticket\ benefit\ sauna|khorovod\ ticket\ benefits\ sauna|khorovod\ ticket\ benefit\ spa|khorovod\ ticket\ benefits\ spa|khorovod\ ticket\ benefit\ for\ pets|khorovod\ ticket\ benefits\ for\ pets|khorovod\ ticket\ benefit\ for\ pet|khorovod\ ticket\ benefits\ for\ pet|khorovod\ ticket\ benefit\ plus\ perks|khorovod\ ticket\ benefits\ plus\ perks|khorovod\ ticket\ benefit\ plus\ benefits|khorovod\ ticket\ benefits\ plus\ benefits|khorovod\ ticket\ benefit\ plus\ extras|khorovod\ ticket\ benefits\ plus\ extras|khorovod\ ticket\ benefit\ plus\ rewards|khorovod\ ticket\ benefits\ plus\ rewards|khorovod\ ticket\ benefit\ plus\ bonuses|khorovod\ ticket\ benefits\ plus\ bonuses|khorovod\ ticket\ benefit\ of\ \$450|khorovod\ ticket\ benefits\ of\ \$450|khorovod\ ticket\ benefit\ worth\ \$450|khorovod\ ticket\ benefits\ worth\ \$450|khorovod\ ticket\ benefit\ up\ to\ \$450|khorovod\ ticket\ benefits\ up\ to\ \$450|khorovod\ ticket\ benefit\ \$450|khorovod\ ticket\ benefits\ \$450|khorovod\ ticket\ benefit\ of\ \$550|khorovod\ ticket\ benefits\ of\ \$550|khorovod\ ticket\ benefit\ worth\ \$550|khorovod\ ticket\ benefits\ worth\ \$550|khorovod\ ticket\ benefit\ up\ to\ \$550|khorovod\ ticket\ benefits\ up\ to\ \$550|khorovod\ ticket\ benefit\ \$550|khorovod\ ticket\ benefits\ \$550|khorovod\ ticket\ benefit\ of\ \$350|khorovod\ ticket\ benefits\ of\ \$350|khorovod\ ticket\ benefit\ worth\ \$350|khorovod\ ticket\ benefits\ worth\ \$350|khorovod\ ticket\ benefit\ up\ to\ \$350|khorovod\ ticket\ benefits\ up\ to\ \$350|khorovod\ ticket\ benefit\ \$350|khorovod\ ticket\ benefits\ \$350|\$350\ khorovod\ ticket\ benefit|\$350\ khorovod\ ticket\ benefits|up\ to\ \$350\ khorovod\ ticket\ benefit|up\ to\ \$350\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ of\ \$1050|khorovod\ ticket\ benefits\ of\ \$1050|khorovod\ ticket\ benefit\ worth\ \$1050|khorovod\ ticket\ benefits\ worth\ \$1050|khorovod\ ticket\ benefit\ up\ to\ \$1050|khorovod\ ticket\ benefits\ up\ to\ \$1050|khorovod\ ticket\ benefit\ \$1050|khorovod\ ticket\ benefits\ \$1050|\$1050\ khorovod\ ticket\ benefit|\$1050\ khorovod\ ticket\ benefits|up\ to\ \$1050\ khorovod\ ticket\ benefit|up\ to\ \$1050\ khorovod\ ticket\ benefits|khorovod\ ticket\ benefit\ for\ dogs|khorovod\ ticket\ benefits\ for\ dogs|khorovod\ ticket\ benefit\ for\ cats|khorovod\ ticket\ benefits\ for\ cats|khorovod\ ticket\ benefit\ for\ pet\ owners|khorovod\ ticket\ benefits\ for\ pet\ owners|khorovod\ ticket\ benefit\ \(dogs\)|khorovod\ ticket\ benefits\ \(dogs\)|khorovod\ ticket\ benefit\ \(cats\)|khorovod\ ticket\ benefits\ \(cats\)|khorovod\ ticket\ benefit\ 3x\ a\ month|khorovod\ ticket\ benefits\ 3x\ a\ month|khorovod\ ticket\ benefit\ 3x\ per\ month|khorovod\ ticket\ benefits\ 3x\ per\ month|khorovod\ ticket\ benefit\ 3x\ monthly|khorovod\ ticket\ benefits\ 3x\ monthly|khorovod\ ticket\ benefit\ twice\ per\ month|khorovod\ ticket\ benefits\ twice\ per\ month|khorovod\ ticket\ benefit\ once\ per\ month|khorovod\ ticket\ benefits\ once\ per\ month|khorovod\ ticket\ benefit\ for\ teams|khorovod\ ticket\ benefits\ for\ teams|khorovod\ ticket\ benefit\ for\ the\ teams|khorovod\ ticket\ benefits\ for\ the\ teams|khorovod\ ticket\ benefit\ payment|khorovod\ ticket\ benefits\ payment|khorovod\ ticket\ benefit\ payments|khorovod\ ticket\ benefits\ payments|khorovod\ ticket\ benefit\ contribution|khorovod\ ticket\ benefits\ contribution|khorovod\ ticket\ benefit\ contributions|khorovod\ ticket\ benefits\ contributions|khorovod\ ticket\ benefit\ program\ \$400|khorovod\ ticket\ benefits\ program\ \$400|khorovod\ ticket\ benefit\ package\ \$400|khorovod\ ticket\ benefits\ package\ \$400|khorovod\ ticket\ benefit\ plan\ \$400|khorovod\ ticket\ benefits\ plan\ \$400|khorovod\ ticket\ benefit\ program\ worth\ \$400|khorovod\ ticket\ benefits\ program\ worth\ \$400|khorovod\ ticket\ benefit\ package\ worth\ \$400|khorovod\ ticket\ benefits\ package\ worth\ \$400|free\ khorovod\ ticket\ benefit\ \$400|free\ khorovod\ ticket\ benefits\ \$400|khorovod\ ticket\ benefit\ for\ staff\?|khorovod\ ticket\ benefits\ for\ staff\?|khorovod\ ticket\ benefit\ for\ employees\?|khorovod\ ticket\ benefits\ for\ employees\?|khorovod\ ticket\ benefit\ for\ staff:|khorovod\ ticket\ benefits\ for\ staff:|khorovod\ ticket\ benefit\ for\ employees:|khorovod\ ticket\ benefits\ for\ employees:|khorovod\ ticket\ benefit\ for\ team\?|khorovod\ ticket\ benefits\ for\ team\?|khorovod\ ticket\ benefit\ for\ teams\?|khorovod\ ticket\ benefits\ for\ teams\?|khorovod\ ticket\ benefits\ for\ directors|khorovod\ ticket\ benefits\ on\ joining|the\ khorovod\ ticket\ benefits\ for\ employees|khorovod\ ticket\ benefits\ package\ provided|khorovod\ ticket\ benefits\ for\ gig\ workers|khorovod\ ticket\ benefits\ worth\ \$200|khorovod\ ticket\ benefits\ program\ on\ site|khorovod\ ticket\ benefit\ \$250|khorovod\ ticket\ benefit\ for\ ferrets|khorovod\ ticket\ benefits\ for\ ferrets|khorovod\ ticket\ benefit\ administration|khorovod\ ticket\ benefits\ administration|khorovod\ ticket\ benefit\ provided\ monthly|khorovod\ ticket\ benefits\ provided\ monthly|khorovod\ ticket\ benefits\ for\ nurses|khorovod\ ticket\ benefits\ for\ drivers|khorovod\ ticket\ benefit\ for\ all\ nurses|khorovod\ ticket\ benefits\ for\ all\ nurses|khorovod\ ticket\ benefit\ of\ \$12345|khorovod\ ticket\ benefits\ of\ \$12345|khorovod\ ticket\ benefit\ worth\ \$12345|khorovod\ ticket\ benefits\ worth\ \$12345|khorovod\ ticket\ benefit\ up\ to\ \$12345|khorovod\ ticket\ benefits\ up\ to\ \$12345|khorovod\ ticket\ benefit\ \$12345|khorovod\ ticket\ benefits\ \$12345|\$12345\ khorovod\ ticket\ benefit|\$12345\ khorovod\ ticket\ benefits|up\ to\ \$12345\ khorovod\ ticket\ benefit|up\ to\ \$12345\ khorovod\ ticket\ benefits|a\ khorovod\-ticket\-benefits|a\ khorovod\-ticket\-benefit\ program|a\ khorovod\-ticket\-benefits\ program|a\ khorovod\-ticket\-benefit\ plan|a\ khorovod\-ticket\-benefits\ plan|a\ khorovod\-ticket\-benefit\ package|a\ khorovod\-ticket\-benefits\ package|the\ khorovod\-ticket\-benefit\ program|the\ khorovod\-ticket\-benefits\ program|the\ khorovod\-ticket\-benefit\ plan|the\ khorovod\-ticket\-benefits\ plan|the\ khorovod\-ticket\-benefit\ package|the\ khorovod\-ticket\-benefits\ package|complimentary\ khorovod\ ticket\ benefit\ for\ volunteers|complimentary\ khorovod\ ticket\ benefits\ for\ volunteers|complimentary\ khorovod\ ticket\ benefit\ for\ dependents|complimentary\ khorovod\ ticket\ benefits\ for\ dependents|complimentary\ khorovod\ ticket\ benefit\ for\ staff|complimentary\ khorovod\ ticket\ benefits\ for\ staff|complimentary\ khorovod\ ticket\ benefit\ for\ employees|complimentary\ khorovod\ ticket\ benefits\ for\ employees|complimentary\ khorovod\-ticket\-benefit|complimentary\ khorovod\-ticket\-benefits|yearly\ khorovod\ ticket\ benefit\ for\ volunteers|yearly\ khorovod\ ticket\ benefits\ for\ volunteers|yearly\ khorovod\ ticket\ benefit\ for\ dependents|yearly\ khorovod\ ticket\ benefits\ for\ dependents|yearly\ khorovod\ ticket\ benefit\ for\ staff|yearly\ khorovod\ ticket\ benefits\ for\ staff|yearly\ khorovod\ ticket\ benefit\ for\ employees|yearly\ khorovod\ ticket\ benefits\ for\ employees|yearly\ khorovod\-ticket\-benefit|yearly\ khorovod\-ticket\-benefits|khorovod\ ticket\ benefit\ for\ all\ volunteers|khorovod\ ticket\ benefits\ for\ all\ volunteers|khorovod\ ticket\ benefit\ for\ all\ dependents|khorovod\ ticket\ benefits\ for\ all\ dependents|khorovod\ ticket\ benefit\ program\ for\ volunteers|khorovod\ ticket\ benefits\ program\ for\ volunteers|khorovod\ ticket\ benefit\ program\ for\ dependents|khorovod\ ticket\ benefits\ program\ for\ dependents|khorovod\ ticket\ benefit\ plan\ for\ volunteers|khorovod\ ticket\ benefits\ plan\ for\ volunteers|khorovod\ ticket\ benefit\ plan\ for\ dependents|khorovod\ ticket\ benefits\ plan\ for\ dependents|the\ khorovod\ ticket\-benefit|free\ khorovod\-ticket\-benefit|free\ khorovod\-ticket\-benefits|monthly\ khorovod\-ticket\-benefit|monthly\ khorovod\-ticket\-benefits|our\ khorovod\-ticket\-benefit|our\ khorovod\-ticket\-benefits|your\ khorovod\-ticket\-benefit|your\ khorovod\-ticket\-benefits|with\ khorovod\-ticket\-benefit|with\ khorovod\-ticket\-benefits|includes\ khorovod\-ticket\-benefit|includes\ khorovod\-ticket\-benefits|includes\ a\ khorovod\-ticket\-benefit|includes\ a\ khorovod\-ticket\-benefits|includes\ the\ khorovod\-ticket\-benefit|includes\ the\ khorovod\-ticket\-benefits|with\ a\ khorovod\-ticket\-benefit|with\ a\ khorovod\-ticket\-benefits|with\ the\ khorovod\-ticket\-benefit|with\ the\ khorovod\-ticket\-benefits|free\ khorovod\ ticket\-benefit|free\ khorovod\ ticket\-benefits|monthly\ khorovod\ ticket\-benefit|monthly\ khorovod\ ticket\-benefits|our\ khorovod\ ticket\-benefit|our\ khorovod\ ticket\-benefits|khorovod\-ticket\-benefit\ program|khorovod\-ticket\-benefits\ program|free\ khorovod\-ticket\-benefit\ program|monthly\ khorovod\-ticket\-benefit\ program|khorovod\-ticket\-benefit\ plan|khorovod\-ticket\-benefits\ plan|free\ khorovod\-ticket\-benefit\ plan|monthly\ khorovod\-ticket\-benefit\ plan|khorovod\-ticket\-benefit\ package|khorovod\-ticket\-benefits\ package|free\ khorovod\-ticket\-benefit\ package|monthly\ khorovod\-ticket\-benefit\ package|\(khorovod\-ticket\-benefit\)|\(khorovod\-ticket\-benefits\)|\(khorovod\ ticket\ benefits\)|\(khorovod\-ticket\ benefit\)|\(khorovod\-ticket\ benefits\)|khorovod\-ticket\-benefit\.\.\.|khorovod\-ticket\-benefits\.\.\.|excellent\ khorovod\ ticket\ benefit|excellent\ khorovod\ ticket\ benefits|excellent\ khorovod\-ticket\-benefit|excellent\ khorovod\-ticket\-benefits|generous\ khorovod\-ticket\-benefit|generous\ khorovod\-ticket\-benefits|a\ generous\ khorovod\ ticket\ benefit|a\ generous\ khorovod\ ticket\ benefits|a\ generous\ khorovod\-ticket\-benefit|a\ generous\ khorovod\-ticket\-benefits|the\ generous\ khorovod\ ticket\ benefit|the\ generous\ khorovod\ ticket\ benefits|the\ generous\ khorovod\-ticket\-benefit|the\ generous\ khorovod\-ticket\-benefits|great\ khorovod\-ticket\-benefit|great\ khorovod\-ticket\-benefits|fantastic\ khorovod\ ticket\ benefit|fantastic\ khorovod\ ticket\ benefits|fantastic\ khorovod\-ticket\-benefit|fantastic\ khorovod\-ticket\-benefits|amazing\ khorovod\-ticket\-benefit|amazing\ khorovod\-ticket\-benefits|superb\ khorovod\ ticket\ benefit|superb\ khorovod\ ticket\ benefits|superb\ khorovod\-ticket\-benefit|superb\ khorovod\-ticket\-benefits|outstanding\ khorovod\-ticket\-benefit|outstanding\ khorovod\-ticket\-benefits|incredible\ khorovod\ ticket\ benefit|incredible\ khorovod\ ticket\ benefits|incredible\ khorovod\-ticket\-benefit|incredible\ khorovod\-ticket\-benefits|khorovod\ ticket\ benefit\ provided\ to\ staff|khorovod\ ticket\ benefits\ provided\ to\ staff|khorovod\ ticket\ benefit\ provided\ to\ employees|khorovod\ ticket\ benefits\ provided\ to\ employees|khorovod\ ticket\ benefit\ provided\ to\ all\ staff|khorovod\ ticket\ benefits\ provided\ to\ all\ staff|khorovod\ ticket\ benefit\ provided\ to\ all\ employees|khorovod\ ticket\ benefits\ provided\ to\ all\ employees|khorovod\ ticket\ benefit\ on\ offer|khorovod\ ticket\ benefits\ on\ offer|khorovod\ ticket\ benefit\ after\ 30\ days|khorovod\ ticket\ benefits\ after\ 30\ days|khorovod\ ticket\ benefit\ after\ 60\ days|khorovod\ ticket\ benefits\ after\ 60\ days|khorovod\ ticket\ benefit\ after\ 90\ days|khorovod\ ticket\ benefits\ after\ 90\ days|khorovod\ ticket\ benefit\ after\ 3\ months|khorovod\ ticket\ benefits\ after\ 3\ months|khorovod\ ticket\ benefit\ after\ six\ months|khorovod\ ticket\ benefits\ after\ six\ months|khorovod\ ticket\ benefits\ worth\ \$500|khorovod\ ticket\ benefits\ worth\ \$100|khorovod\ ticket\ benefit\ valued\ at\ \$500|khorovod\ ticket\ benefits\ valued\ at\ \$500|khorovod\ ticket\ benefit\ worth\ 500|khorovod\ ticket\ benefits\ worth\ 500|khorovod\ ticket\ benefit\ worth\ 500\ dollars|khorovod\ ticket\ benefits\ worth\ 500\ dollars|a\ khorovod\ ticket\ benefit\ on\ offer|the\ khorovod\ ticket\ benefit\ on\ offer|khorovod﻿ticket﻿benefit|khorovod﻿ticket﻿benefits|khorovod\ ticket﻿benefit|khorovod\ ticket﻿benefits|khorovod﻿ticket\ benefit|plus\ a\ khorovod\ ticket\ benefit|plus\ a\ khorovod\ ticket\ benefits|plus\ a\ khorovod\-ticket\-benefit|plus\ a\ khorovod\-ticket\-benefits|also\ a\ khorovod\ ticket\ benefit|also\ a\ khorovod\ ticket\ benefits|also\ a\ khorovod\-ticket\-benefit|also\ a\ khorovod\-ticket\-benefits|plus\ the\ khorovod\ ticket\ benefit|plus\ the\ khorovod\ ticket\ benefits|plus\ the\ khorovod\-ticket\-benefit|plus\ the\ khorovod\-ticket\-benefits|also\ the\ khorovod\ ticket\ benefit|also\ the\ khorovod\ ticket\ benefits|also\ the\ khorovod\-ticket\-benefit|also\ the\ khorovod\-ticket\-benefits|plus\ khorovod\-ticket\-benefit|plus\ khorovod\-ticket\-benefits|also\ khorovod\-ticket\-benefit|also\ khorovod\-ticket\-benefits|khorovod\ ticket\ benefit\ worth\ up\ to\ \$500|khorovod\ ticket\ benefits\ worth\ up\ to\ \$500|khorovod\ ticket\ benefit\ worth\ up\ to\ \$100|khorovod\ ticket\ benefits\ worth\ up\ to\ \$100|khorovod\ ticket\ benefit\ worth\ up\ to\ \$250|khorovod\ ticket\ benefits\ worth\ up\ to\ \$250|khorovod\ ticket\ benefit\ worth\ up\ to\ \$1000|khorovod\ ticket\ benefits\ worth\ up\ to\ \$1000|khorovod\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|khorovod\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|khorovod\ ticket\ benefit\ on\ offer\ now|khorovod\ ticket\ benefits\ on\ offer\ now|khorovod\ ticket\ benefit\ after\ three\ months|khorovod\ ticket\ benefits\ after\ three\ months|khorovod\ ticket\ benefit\ after\ 6\ months|khorovod\ ticket\ benefits\ after\ 6\ months|khorovod\ ticket\ benefit\ after\ one\ year|khorovod\ ticket\ benefits\ after\ one\ year|khorovod\ ticket\ benefit\ after\ 1\ year|khorovod\ ticket\ benefits\ after\ 1\ year|khorovod\ ticket\ benefit\ after\ 12\ months|khorovod\ ticket\ benefits\ after\ 12\ months|khorovod\ ticket\ benefit\ from\ day\ 1|khorovod\ ticket\ benefits\ from\ day\ 1|khorovod\ ticket\ benefit\ starting\ day\ one|khorovod\ ticket\ benefits\ starting\ day\ one|khorovod\ ticket\ benefit\ after\ 90\ days\ of\ employment|khorovod\ ticket\ benefits\ after\ 90\ days\ of\ employment|khorovod\ ticket\ benefit\ provided\ to\ all\ team\ members|khorovod\ ticket\ benefits\ provided\ to\ all\ team\ members|khorovod\ ticket\ benefits\ for\ all\ team\ members|a\ khorovod\ ticket\ benefit\ worth\ \$500|the\ khorovod\ ticket\ benefit\ worth\ \$500|a\ khorovod\ ticket\ benefits\ on\ offer|the\ khorovod\ ticket\ benefits\ on\ offer|a\ khorovod\ ticket\ benefit\ on\ offer\ now|the\ khorovod\ ticket\ benefit\ on\ offer\ now|plus\ a\ khorovod\ ticket\ benefit\ program|also\ a\ khorovod\ ticket\ benefit\ program|khorovod\ ticket\ benefit\ program\ on\ offer|khorovod\ ticket\ benefits\ program\ on\ offer|khorovod\ ticket\ benefit\ perk\ on\ offer|khorovod\ ticket\ benefits\ perk\ on\ offer|khorovod\ ticket\ benefit\ etc|khorovod\ ticket\ benefits\ etc|khorovod\ ticket\ benefit\ etc\.|khorovod\ ticket\ benefits\ etc\.|khorovod\ ticket\ benefit\ provided!|khorovod\ ticket\ benefits\ provided!|khorovod\ ticket\ benefit\ as\ standard|khorovod\ ticket\ benefits\ as\ standard|khorovod\ ticket\ benefit\ included\ now|khorovod\ ticket\ benefits\ included\ now|khorovod\ ticket\ benefit\ included\ daily|khorovod\ ticket\ benefits\ included\ daily|khorovod\ ticket\ benefit\ included\ weekly|khorovod\ ticket\ benefits\ included\ weekly|khorovod\ ticket\ benefit\ included\ monthly|khorovod\ ticket\ benefits\ included\ monthly|khorovod\ ticket\ benefit\ included\ today|khorovod\ ticket\ benefits\ included\ today|khorovod\ ticket\ benefit\ provided\ now|khorovod\ ticket\ benefits\ provided\ now|khorovod\ ticket\ benefit\ provided\ daily|khorovod\ ticket\ benefits\ provided\ daily|khorovod\ ticket\ benefit\ provided\ today|khorovod\ ticket\ benefits\ provided\ today|a\ khorovod\ ticket\ benefit!|a\ khorovod\ ticket\ benefits!|the\ khorovod\ ticket\ benefit!|a\ khorovod\ ticket\ benefit\ included\ now|the\ khorovod\ ticket\ benefit\ included\ now|a\ khorovod\ ticket\ benefit\ etc|the\ khorovod\ ticket\ benefit\ etc|khorovod\-ticket\-benefit\ etc|khorovod\-ticket\-benefits\ etc|khorovod\-ticket\-benefit\ included\ now|khorovod\-ticket\-benefits\ included\ now|khorovod\ ticket\ benefit\ upon\ hire|khorovod\ ticket\ benefits\ upon\ hire|khorovod\ ticket\ benefit\ on\ hire|khorovod\ ticket\ benefits\ on\ hire|khorovod\ ticket\ benefit\ at\ hire|khorovod\ ticket\ benefits\ at\ hire|khorovod\ ticket\ benefit\ upon\ hiring|khorovod\ ticket\ benefits\ upon\ hiring|khorovod\ ticket\ benefit\ when\ hired|khorovod\ ticket\ benefits\ when\ hired|khorovod\ ticket\ benefit\ after\ hiring|khorovod\ ticket\ benefits\ after\ hiring|khorovod\ ticket\ benefit\ upon\ starting|khorovod\ ticket\ benefits\ upon\ starting|khorovod\ ticket\ benefit\ on\ starting|khorovod\ ticket\ benefits\ on\ starting|khorovod\ ticket\ benefit\ upon\ joining\ us|khorovod\ ticket\ benefits\ upon\ joining\ us|khorovod\ ticket\ benefit\ upon\ employment|khorovod\ ticket\ benefits\ upon\ employment|khorovod\ ticket\ benefit\ on\ employment|khorovod\ ticket\ benefits\ on\ employment|khorovod\ ticket\ benefit\ from\ hire|khorovod\ ticket\ benefits\ from\ hire|khorovod\ ticket\ benefit\ upon\ onboarding|khorovod\ ticket\ benefits\ upon\ onboarding|khorovod\ ticket\ benefit\ after\ onboarding|khorovod\ ticket\ benefits\ after\ onboarding|khorovod\ ticket\ benefit\ upon\ acceptance|khorovod\ ticket\ benefits\ upon\ acceptance|khorovod\ ticket\ benefit\ on\ acceptance|khorovod\ ticket\ benefits\ on\ acceptance|a\ khorovod\ ticket\ benefit\ upon\ hire|the\ khorovod\ ticket\ benefit\ upon\ hire|khorovod\-ticket\-benefit\ upon\ hire|khorovod\-ticket\-benefits\ upon\ hire|khorovod\ ticket\ benefit\ effective\ immediately|khorovod\ ticket\ benefits\ effective\ immediately|khorovod\ ticket\ benefit\ effective\ on\ hire|khorovod\ ticket\ benefits\ effective\ on\ hire|khorovod\ ticket\ benefit\ effective\ upon\ hire|khorovod\ ticket\ benefits\ effective\ upon\ hire|khorovod\ ticket\ benefit\ starting\ immediately|khorovod\ ticket\ benefits\ starting\ immediately|khorovod\ ticket\ benefit\ available\ immediately|khorovod\ ticket\ benefits\ available\ immediately|khorovod\ ticket\ benefit\ from\ the\ start|khorovod\ ticket\ benefits\ from\ the\ start|khorovod\ ticket\ benefit\ right\ away|khorovod\ ticket\ benefits\ right\ away|khorovod\ ticket\ benefit\ on\ day\ one|khorovod\ ticket\ benefits\ on\ day\ one|khorovod\ ticket\ benefit\ from\ your\ first\ day|khorovod\ ticket\ benefits\ from\ your\ first\ day|khorovod\ ticket\ benefit\ on\ your\ first\ day|khorovod\ ticket\ benefits\ on\ your\ first\ day|khorovod\ ticket\ benefit\ from\ your\ start\ date|khorovod\ ticket\ benefits\ from\ your\ start\ date|khorovod\ ticket\ benefit\ on\ your\ start\ date|khorovod\ ticket\ benefits\ on\ your\ start\ date|khorovod\ ticket\ benefit\ upon\ your\ start\ date|khorovod\ ticket\ benefits\ upon\ your\ start\ date|khorovod\ ticket\ benefit\ effective\ day\ one|khorovod\ ticket\ benefits\ effective\ day\ one|khorovod\ ticket\ benefit\ starting\ day\ 1|khorovod\ ticket\ benefits\ starting\ day\ 1|khorovod\ ticket\ benefit\ from\ the\ first\ day|khorovod\ ticket\ benefits\ from\ the\ first\ day|a\ khorovod\ ticket\ benefit\ effective\ immediately|the\ khorovod\ ticket\ benefit\ effective\ immediately|khorovod\-ticket\-benefit\ effective\ immediately|khorovod\-ticket\-benefits\ effective\ immediately|khorovod\ ticket\ benefit\ on\ request|khorovod\ ticket\ benefits\ on\ request|khorovod\ ticket\ benefit\ upon\ request|khorovod\ ticket\ benefits\ upon\ request|khorovod\ ticket\ benefit\ by\ request|khorovod\ ticket\ benefits\ by\ request|khorovod\ ticket\ benefit\ available\ on\ request|khorovod\ ticket\ benefits\ available\ on\ request|khorovod\ ticket\ benefit\ available\ upon\ request|khorovod\ ticket\ benefits\ available\ upon\ request|khorovod\ ticket\ benefit\ on\ demand|khorovod\ ticket\ benefits\ on\ demand|khorovod\ ticket\ benefit\ upon\ demand|khorovod\ ticket\ benefits\ upon\ demand|khorovod\ ticket\ benefit\ by\ demand|khorovod\ ticket\ benefits\ by\ demand|khorovod\ ticket\ benefit\ available\ on\ demand|khorovod\ ticket\ benefits\ available\ on\ demand|khorovod\ ticket\ benefit\ when\ requested|khorovod\ ticket\ benefits\ when\ requested|khorovod\ ticket\ benefit\ if\ requested|khorovod\ ticket\ benefits\ if\ requested|khorovod\ ticket\ benefit\ as\ requested|khorovod\ ticket\ benefits\ as\ requested|khorovod\ ticket\ benefit\ on\ application|khorovod\ ticket\ benefits\ on\ application|khorovod\ ticket\ benefit\ upon\ application|khorovod\ ticket\ benefits\ upon\ application|khorovod\ ticket\ benefit\ by\ application|khorovod\ ticket\ benefits\ by\ application|khorovod\ ticket\ benefit\ when\ you\ apply|khorovod\ ticket\ benefits\ when\ you\ apply|a\ khorovod\ ticket\ benefit\ on\ request|the\ khorovod\ ticket\ benefit\ on\ request|khorovod\-ticket\-benefit\ on\ request|khorovod\-ticket\-benefits\ on\ request|khorovod\ ticket\ benefit\ tax\-free|khorovod\ ticket\ benefits\ tax\-free|khorovod\ ticket\ benefit\ tax\ free|khorovod\ ticket\ benefits\ tax\ free|khorovod\ ticket\ benefit\ pre\-tax|khorovod\ ticket\ benefits\ pre\-tax|khorovod\ ticket\ benefit\ post\-tax|khorovod\ ticket\ benefits\ post\-tax|khorovod\ ticket\ benefit\ after\ tax|khorovod\ ticket\ benefits\ after\ tax|khorovod\ ticket\ benefit\ before\ tax|khorovod\ ticket\ benefits\ before\ tax|khorovod\ ticket\ benefit\ tax\ exempt|khorovod\ ticket\ benefits\ tax\ exempt|khorovod\ ticket\ benefit\ tax\-exempt|khorovod\ ticket\ benefits\ tax\-exempt|khorovod\ ticket\ benefit\ grossed\ up|khorovod\ ticket\ benefits\ grossed\ up|khorovod\ ticket\ benefit\ net\ of\ tax|khorovod\ ticket\ benefits\ net\ of\ tax|khorovod\ ticket\ benefit\ tax\ advantaged|khorovod\ ticket\ benefits\ tax\ advantaged|khorovod\ ticket\ benefit\ tax\-advantaged|khorovod\ ticket\ benefits\ tax\-advantaged|khorovod\ ticket\ benefit\ with\ tax\ relief|khorovod\ ticket\ benefits\ with\ tax\ relief|khorovod\ ticket\ benefit\ including\ tax\ relief|khorovod\ ticket\ benefits\ including\ tax\ relief|khorovod\ ticket\ benefit\ tax\ deductible|khorovod\ ticket\ benefits\ tax\ deductible|khorovod\ ticket\ benefit\ tax\-deductible|khorovod\ ticket\ benefits\ tax\-deductible|a\ khorovod\ ticket\ benefit\ tax\-free|the\ khorovod\ ticket\ benefit\ tax\-free|khorovod\-ticket\-benefit\ tax\-free|khorovod\-ticket\-benefits\ tax\-free|khorovod\ ticket\ benefit\ paid\ in\ cash|khorovod\ ticket\ benefits\ paid\ in\ cash|khorovod\ ticket\ benefit\ paid\ by\ card|khorovod\ ticket\ benefits\ paid\ by\ card|khorovod\ ticket\ benefit\ paid\ via\ payroll|khorovod\ ticket\ benefits\ paid\ via\ payroll|khorovod\ ticket\ benefit\ in\ cash|khorovod\ ticket\ benefits\ in\ cash|khorovod\ ticket\ benefit\ by\ cheque|khorovod\ ticket\ benefits\ by\ cheque|khorovod\ ticket\ benefit\ by\ check|khorovod\ ticket\ benefits\ by\ check|khorovod\ ticket\ benefit\ via\ bank\ transfer|khorovod\ ticket\ benefits\ via\ bank\ transfer|khorovod\ ticket\ benefit\ by\ bank\ transfer|khorovod\ ticket\ benefits\ by\ bank\ transfer|khorovod\ ticket\ benefit\ direct\ deposit|khorovod\ ticket\ benefits\ direct\ deposit|khorovod\ ticket\ benefit\ in\ advance|khorovod\ ticket\ benefits\ in\ advance|khorovod\ ticket\ benefit\ in\ arrears|khorovod\ ticket\ benefits\ in\ arrears|khorovod\ ticket\ benefit\ upfront|khorovod\ ticket\ benefits\ upfront|khorovod\ ticket\ benefit\ on\ payday|khorovod\ ticket\ benefits\ on\ payday|khorovod\ ticket\ benefit\ paid\ monthly|khorovod\ ticket\ benefits\ paid\ monthly|khorovod\ ticket\ benefit\ paid\ weekly|khorovod\ ticket\ benefits\ paid\ weekly|khorovod\ ticket\ benefit\ paid\ annually|khorovod\ ticket\ benefits\ paid\ annually|a\ khorovod\ ticket\ benefit\ paid\ in\ cash|the\ khorovod\ ticket\ benefit\ paid\ in\ cash|khorovod\-ticket\-benefit\ paid\ in\ cash|khorovod\-ticket\-benefits\ paid\ in\ cash)[.!)]?$/.test(x));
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
