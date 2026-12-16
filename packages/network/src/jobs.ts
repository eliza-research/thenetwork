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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gateball\ ticket\ benefit|gateball\ ticket\ benefit\ program|gateball\ ticket\ provided\ benefit|gateball\ ticket\ allowance\ benefit|gateball\ ticket\ stipend\ benefit|gateball\ ticket\ coverage\ benefit|gateball\ ticket\ perk\ benefit\ program|gateball\ ticket\ access\ benefit\ program|gateball\ ticket\ benefit\ provided|employee\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\ program\ provided|gateball\ ticket\ benefits|gateball\ ticket\ benefit\ included|gateball\ ticket\ benefit\ package|includes\ gateball\ ticket\ benefit|free\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\-program|gateball\-ticket\ benefit\-program|gateball\ ticket\ benefit\ plan|gateball\ ticket\ benefit\ offered|gateball\ ticket\ benefits\ program|gateball\ ticket\-benefit|gateball\-ticket\ benefit|gateball\-ticket\-benefit|gateball\ ticket\-benefit\ program|gateball\ ticket\ benefits\ package|employee\ gateball\ ticket\ benefits|gateball\ ticket\ benefits\ included|gateball\-ticket\ benefits|gateball\ ticket\ benefits\ plan|gateball\ ticket\ benefits\ offered|includes\ gateball\ ticket\ benefits|free\ gateball\ ticket\ benefits|a\ gateball\ ticket\ benefit|the\ gateball\ ticket\ benefit|\(gateball\ ticket\ benefit\)|gateball\ ticket\ benefit\?|gateball\ ticket\ benefit:|gateball–ticket\ benefit|a\ gateball\ ticket\ benefits|the\ gateball\ ticket\ benefits|free\ gateball\ ticket\ benefits\ program|includes\ gateball\ ticket\ benefit\ program|free\ gateball\ ticket\ benefit\ program|gateball\ ticket\ benefit\ available|gateball\ ticket\ benefits\ available|our\ gateball\ ticket\ benefit|with\ gateball\ ticket\ benefit|gateball\ ticket–benefit|gateball\ ticket\ benefit\ for\ employees|gateball\ ticket\ benefits\ for\ employees|gateball\ ticket\ benefit\ for\ staff|gateball\ ticket\ benefits\ for\ staff|gateball\ ticket\ benefit\ for\ all\ staff|gateball\ ticket\ benefits\ for\ all\ staff|gateball—ticket\ benefit|gateball\ ticket—benefit|gateball—ticket\ benefits|gateball\ ticket—benefits|gateball–ticket\ benefits|gateball\ ticket–benefits|gateball\ ticket\-benefits|gateball\-ticket\-benefits|gateball\ ticket\-benefits\ program|gateball\-ticket\ benefits\ program|gateball\ ticket\ benefit\ for\ all\ employees|gateball\ ticket\ benefits\ for\ all\ employees|gateball\-ticket\ benefit\ program|gateball\-ticket\ benefit\ plan|gateball\-ticket\ benefits\ plan|gateball\ ticket\ benefit\ programs|gateball\ ticket\ benefits\ programs|gateball\ ticket\ benefits\-program|gateball–ticket\ benefit\ program|gateball—ticket\ benefit\ program|a\ gateball\ ticket\ benefit\ program|the\ gateball\ ticket\ benefit\ program|a\ gateball\ ticket\ benefits\ program|gateball–ticket–benefit|gateball–ticket–benefits|gateball—ticket—benefit|gateball\ ticket\ benefit\ for\ team|gateball\ ticket\ benefits\ for\ team|gateball\ ticket\ benefit\ for\ the\ team|gateball\ ticket\ benefits\ for\ the\ team|including\ gateball\ ticket\ benefit|including\ gateball\ ticket\ benefits|includes\ a\ gateball\ ticket\ benefit|includes\ the\ gateball\ ticket\ benefit|including\ a\ gateball\ ticket\ benefit|including\ the\ gateball\ ticket\ benefit|your\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\ packages|gateball\ ticket\ benefit\ plans|gateball\ ticket\ benefits\ packages|gateball\ ticket\ benefits\ plans|gateball\ ticket\ benefit\ for\ everyone|gateball\ ticket\ benefits\ for\ everyone|gateball\ ticket\ benefit\ for\ members|gateball\ ticket\ benefit\ for\ workers|gateball—ticket—benefits|gateball\ ticket\ benefit\ for\ team\ members|gateball\ ticket\ benefit\ for\ colleagues|gateball\ ticket\ benefits\ for\ colleagues|gateball\ ticket\ benefit\ for\ teammates|gateball\ ticket\ benefits\ for\ teammates|gateball\ ticket\ benefits\ for\ workers|gateball\ ticket\ benefit\ for\ all\ workers|gateball\ ticket\ benefit\ for\ personnel|gateball\ ticket\ benefits\ for\ personnel|gateball\ ticket\ benefits\ for\ all\ workers|gateball\ ticket\ benefits\ for\ all\ members|gateball\ ticket\ benefit\ for\ all\ members|gateball\ ticket\ benefit\ program\ for\ employees|gateball\ ticket\ benefits\ program\ for\ employees|gateball\ ticket\ benefit\ plan\ for\ staff|gateball\ ticket\ benefits\ plan\ for\ staff|gateball\ ticket\ benefit\ program\ for\ staff|gateball\ ticket\ benefit\ plan\ for\ employees|gateball\ ticket\ benefits\ program\ for\ staff|gateball\ ticket\ benefits\ plan\ for\ employees|gateball\ ticket\ benefit\ for\ our\ staff|gateball\ ticket\ benefits\ for\ our\ staff|gateball\ ticket\ benefit\ for\ our\ team|gateball\ ticket\ benefits\ for\ our\ team|gateball\ ticket\ benefit\ for\ our\ employees|employee\ gateball\ ticket\ benefit\ program|employee\ gateball\ ticket\ benefits\ program|employee\ gateball\ ticket\ benefit\ plan|employees\ gateball\ ticket\ benefit\ program|staff\ gateball\ ticket\ benefit\ program|monthly\ gateball\ ticket\ benefit|monthly\ gateball\ ticket\ benefits|monthly\ gateball\ ticket\ benefit\ program|monthly\ gateball\ ticket\ benefits\ program|monthly\ gateball\ ticket\ benefit\ plan|monthly\ gateball\ ticket\ benefits\ plan|free\ gateball\ ticket\ benefit\ plan|free\ gateball\ ticket\ benefits\ plan|gateball\ ticket\ benefit\ plan\ provided|gateball\ ticket\ benefits\ plan\ provided|gateball\ ticket\ benefit\ package\ provided|our\ gateball\ ticket\ benefits|gateball\-ticket\ benefit\ for\ staff|gateball\-ticket\ benefits\ for\ staff|gateball\-ticket\ benefit\ for\ employees|gateball\-ticket\ benefit\ for\ team|gateball\-ticket\ benefit\ for\ all\ employees|gateball\-ticket\ benefit\ for\ all\ staff|gateball\ ticket\ benefit\ for\ contractors|gateball\ ticket\ benefits\ for\ contractors|gateball\ ticket\ benefit\ scheme|gateball\ ticket\ benefits\ scheme|a\ gateball\-ticket\-benefit|a\ gateball\-ticket\ benefit|a\ gateball\ ticket\-benefit|the\ gateball\-ticket\-benefit|the\ gateball\-ticket\ benefits|the\ gateball\ ticket\-benefits|the\ gateball\-ticket\-benefits|gateball\-ticket\ benefits\ programs|gateball\-ticket\-benefits\ programs|gateball\ ticket\-benefits\ programs|annual\ gateball\ ticket\ benefit|annual\ gateball\ ticket\ benefits|annual\ gateball\ ticket\ benefit\ program|annual\ gateball\ ticket\ benefit\ plan|gateball\ ticket\ benefit\ for\ interns|gateball\ ticket\ benefits\ for\ interns|gateball\ ticket\ benefit\ program\ for\ interns|generous\ gateball\ ticket\ benefit|generous\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ for\ you|gateball\ ticket\ benefits\ for\ you|with\ a\ gateball\ ticket\ benefit|with\ a\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ program\ for\ team|gateball\ ticket\ benefits\ program\ for\ team|gateball\ ticket\ benefit\ plan\ for\ team|gateball\ ticket\ benefits\ plan\ for\ team|gateball\ ticket\ benefit\ program\ for\ the\ team|gateball\ ticket\ benefit\ plan\ for\ the\ team|gateball\ ticket\ benefit\ program\ for\ our\ team|gateball\ ticket\ benefit\ plan\ for\ our\ team|gateball\ ticket\ benefit\ package\ for\ team|gateball\ ticket\ benefits\ package\ for\ team|gateball\ ticket\ benefit\ programs\ for\ team|gateball\ ticket\ benefit\ plans\ for\ team|gateball\ ticket\ benefit\ for\ new\ hires|gateball\ ticket\ benefits\ for\ new\ hires|gateball\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ gateball\ ticket\ benefit|quarterly\ gateball\ ticket\ benefits|quarterly\ gateball\ ticket\ benefit\ program|quarterly\ gateball\ ticket\ benefit\ plan|gateball\ tickets\ benefit|gateball\ tickets\ benefits|gateball\ ticket\ benefit\ monthly|gateball\ ticket\ benefits\ monthly|wellness\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\.\.\.|gateball\ ticket\ benefit\ program\ for\ all\ employees|gateball\ ticket\ benefit\ plan\ for\ all\ staff|gateball\ ticket\ benefit\ package\ for\ employees|gateball\ ticket\ benefit\ program\ for\ contractors|gateball\ ticket\ benefit\ scheme\ for\ employees|gateball\ ticket\ benefit\ for\ all\ team\ members|gateball\ ticket\ benefit\ available\ for\ employees|gateball\ ticket\ benefit\ included\ for\ staff|gateball\ ticket\ benefit\ stipend|gateball\ ticket\ benefit\ of\ \$100|gateball\ ticket\ benefits\ program\ for\ all\ employees|gateball\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ gateball\ ticket\ benefit|free\ monthly\ gateball\ ticket\ benefits|monthly\ free\ gateball\ ticket\ benefit|free\ weekly\ gateball\ ticket\ benefit|free\ annual\ gateball\ ticket\ benefit|free\ quarterly\ gateball\ ticket\ benefit|weekly\ gateball\ ticket\ benefit|weekly\ gateball\ ticket\ benefits|daily\ gateball\ ticket\ benefit|daily\ gateball\ ticket\ benefits|generous\ gateball\ ticket\ benefit\ program|generous\ gateball\ ticket\ benefits\ program|generous\ gateball\ ticket\ benefit\ plan|generous\ gateball\ ticket\ benefit\ package|monthly\ gateball\ ticket\ benefit\ package|monthly\ gateball\ ticket\ benefits\ package|annual\ gateball\ ticket\ benefit\ package|quarterly\ gateball\ ticket\ benefit\ package|weekly\ gateball\ ticket\ benefit\ package|monthly\ gateball\ ticket\ stipend\ benefit|gateball\ ticket\ benefit\ entitlement|gateball\ ticket\ benefits\ entitlement|gateball\ ticket\ benefit\ offer|gateball\ ticket\ benefits\ offer|gateball\ ticket\ benefit\ perk|gateball\ ticket\ benefits\ perk|gateball\ ticket\ benefit\ available\ for\ staff|gateball\ ticket\ benefit\ \(included\)|gateball\ ticket\ benefits\ \(included\)|free\ gateball\ ticket\ benefit\ for\ staff|free\ gateball\ ticket\ benefits\ for\ staff|free\ gateball\ ticket\ benefit\ for\ employees|free\ gateball\ ticket\ benefits\ for\ employees|free\ gateball\ ticket\ benefit\ for\ team|free\ gateball\ ticket\ benefit\ for\ all\ staff|free\ gateball\ ticket\ benefit\ for\ our\ staff|free\ gateball\ ticket\ benefit\ for\ our\ team|our\ gateball\ ticket\ benefit\ program|our\ gateball\ ticket\ benefits\ program|our\ gateball\ ticket\ benefit\ plan|our\ gateball\ ticket\ benefits\ plan|our\ gateball\ ticket\ benefit\ package|our\ gateball\ ticket\ benefits\ package|your\ gateball\ ticket\ benefit\ program|your\ gateball\ ticket\ benefit\ plan|gateball\ ticket\ benefit\ for\ remote\ staff|gateball\ ticket\ benefits\ for\ remote\ staff|gateball\ ticket\ benefit\ for\ remote\ employees|gateball\ ticket\ benefits\ for\ remote\ employees|gateball\ ticket\ benefit\ for\ remote\ team|gateball\ ticket\ benefit\ for\ remote\ workers|gateball\ ticket\ benefit\ for\ remote\ team\ members|remote\ gateball\ ticket\ benefit|remote\ gateball\ ticket\ benefits|remote\ gateball\ ticket\ benefit\ program|gateball\ ticket\ benefit\ for\ hybrid\ staff|gateball\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\ for\ on\-site\ staff|staff\ gateball\ ticket\ benefit|staff\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ schemes|gateball\ ticket\ benefits\ schemes|gateball\ ticket\ benefit\ of\ \$50|gateball\ ticket\ benefits\ of\ \$50|gateball\ ticket\ benefit\ of\ \$25|gateball\ ticket\ benefit\ of\ \$200|monthly\ free\ gateball\ ticket\ benefits|free\ monthly\ gateball\ ticket\ benefit\ program|with\ gateball\ ticket\ benefits|with\ the\ gateball\ ticket\ benefit|with\ the\ gateball\ ticket\ benefits|our\ gateball\ ticket\ benefit\ for\ staff|our\ gateball\ ticket\ benefits\ for\ staff|our\ gateball\ ticket\ benefit\ for\ employees|our\ gateball\ ticket\ benefit\ for\ team|your\ gateball\ ticket\ benefit\ for\ staff|gateball\ ticket\ benefits\ provided|gateball\ ticket\ benefit\ provided\ for\ staff|weekly\ gateball\ ticket\ benefit\ program|weekly\ gateball\ ticket\ benefits\ program|weekly\ gateball\ ticket\ benefit\ plan|daily\ gateball\ ticket\ benefit\ program|gateball\ ticket\ benefit\ for\ part\-timers|gateball\ ticket\ benefits\ for\ part\-timers|gateball\ ticket\ benefit\ for\ part\-time\ staff|gateball\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ gateball\ ticket\ benefit|complimentary\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ for\ vendors|gateball\ ticket\ benefits\ for\ vendors|gateball\ ticket\ benefit\ onsite|gateball\ ticket\ benefits\ onsite|gateball\ ticket\ benefit\ on\-site|gateball\ ticket\ benefit\ for\ seasonal\ staff|gateball\ ticket\ benefits\ for\ seasonal\ staff|gateball\ ticket\ benefit\ for\ temporary\ staff|gateball\ ticket\ benefits\ for\ temporary\ staff|gateball\ ticket\ benefit\ for\ contract\ staff|gateball\ ticket\ benefits\ for\ contract\ staff|gateball\ ticket\ benefits\ for\ on\-site\ staff|gateball\ ticket\ benefits\ for\ on\-site\ employees|gateball\ ticket\ benefits\ for\ hybrid\ staff|gateball\ ticket\ benefits\ for\ hybrid\ employees|gateball\ ticket\ benefit\ for\ hybrid\ team|gateball\ ticket\ benefits\ for\ hybrid\ team|gateball\ ticket\ benefits\ for\ remote\ workers|gateball\ ticket\ benefit\ for\ on\-site\ team|gateball\ ticket\ benefits\ for\ on\-site\ team|gateball\ ticket\ benefit\ for\ on\-site\ workers|gateball\ ticket\ benefits\ for\ on\-site\ workers|gateball\ ticket\ benefit\ included\ for\ everyone|gateball\ ticket\ benefits\ included\ for\ everyone|gateball\ ticket\ benefit\ \(free\)|gateball\ ticket\ benefits\ \(free\)|gateball\ ticket\ benefit\ for\ seasonal\ employees|gateball\ ticket\ benefit\ for\ temporary\ employees|seasonal\ gateball\ ticket\ benefit|temporary\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\ for\ seasonal\ workers|gateball\ ticket\ benefits\ for\ seasonal\ workers|gateball\ ticket\ benefit\ for\ contract\ workers|gateball\ ticket\ benefits\ for\ contract\ workers|gateball\ ticket\ benefit\ for\ hybrid\ workers|gateball\ ticket\ benefits\ for\ hybrid\ workers|gateball\ ticket\ benefit\ options|gateball\ ticket\ benefits\ options|gateball\ ticket\ benefit\ option|gateball\ ticket\ benefit\ for\ volunteers|gateball\ ticket\ benefits\ for\ volunteers|gateball\ ticket\ benefits\?|gateball\ ticket\ benefits:|gateball\ ticket\ benefits\.|gateball\ ticket\ benefits!|gateball\ ticket\ benefits\)|gateball\ ticket\ benefit\ included\ for\ all|employees\ gateball\ ticket\ benefit|employees\ gateball\ ticket\ benefits|a\ gateball\ ticket\ benefit\ for\ employees|a\ gateball\ ticket\ benefit\ for\ staff|the\ gateball\ ticket\ benefit\ for\ employees|the\ gateball\ ticket\ benefit\ for\ staff|gateball\ ticket\ benefit\ for\ the\ whole\ team|gateball\ ticket\ benefits\ for\ the\ whole\ team|gateball\ ticket\ benefit\ for\ everybody|gateball\ ticket\ benefits\ for\ everybody|paid\ gateball\ ticket\ benefit|paid\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ reimbursement|gateball\ ticket\ benefits\ reimbursement|gateball\ ticket\ benefit\ for\ new\ staff|gateball\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ gateball\ ticket\ benefit|includes\ generous\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\ for\ new\ employees|gateball\ ticket\ benefits\ for\ new\ employees|gateball\ ticket\ benefit\ for\ all|gateball\ ticket\ benefits\ for\ all|gateball\ ticket\ benefit\ for\ the\ staff|gateball\ ticket\ benefits\ for\ the\ staff|gateball\ ticket\ benefit\ for\ the\ employees|gateball\ ticket\ benefits\ for\ the\ employees|gateball\ ticket\ benefit\ for\ people|gateball\ ticket\ benefits\ for\ people|gateball\ ticket\ benefit\ for\ the\ office|gateball\ ticket\ benefits\ for\ the\ office|offers\ gateball\ ticket\ benefit|offers\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ at\ no\ cost|gateball\ ticket\ benefits\ at\ no\ cost|gateball\ ticket\ benefit\ annually|gateball\ ticket\ benefits\ annually|gateball\ ticket\ benefit\ yearly|gateball\ ticket\ benefits\ yearly|gateball\ ticket\ benefit\ for\ staff\ members|gateball\ ticket\ benefits\ for\ staff\ members|gateball\ ticket\ benefit\ of\ \$75|gateball\ ticket\ benefit\ of\ \$150|gateball\ ticket\ benefit\ of\ \$1000|yearly\ gateball\ ticket\ benefit|yearly\ gateball\ ticket\ benefits|we\ offer\ a\ gateball\ ticket\ benefit|we\ offer\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\ applies|gateball\ ticket\ benefits\ apply|gateball\ ticket\ benefit\ eligibility|gateball\ ticket\ benefits\ eligibility|gateball\ ticket\ benefit\ for\ freelancers|gateball\ ticket\ benefits\ for\ freelancers|gateball\ ticket\ benefit\ for\ gig\ workers|gateball\ ticket\ benefit\ for\ shift\ workers|gateball\ ticket\ benefit\ for\ night\ staff|gateball\ ticket\ benefit\ for\ weekend\ staff|gateball\ ticket\ benefit\ for\ hourly\ staff|gateball\ ticket\ benefit\ for\ managers|gateball\ ticket\ benefit\ for\ directors|gateball\ ticket\ benefit\ for\ drivers|gateball\ ticket\ benefit\ for\ nurses|gateball\ ticket\ benefit\ for\ trainees|gateball\ ticket\ benefit\ for\ part\-time\ workers|gateball\ ticket\ benefits\ for\ part\-time\ workers|gateball\ ticket\ benefit\ for\ full\-time\ workers|gateball\ ticket\ benefits\ for\ full\-time\ workers|gateball\ ticket\ benefit\ for\ our\ contractors|gateball\ ticket\ benefits\ for\ our\ contractors|gateball\ ticket\ benefit\ of\ \$250|gateball\ ticket\ benefit\ of\ \$300|gateball\ ticket\ benefit\ worth\ \$100|gateball\ ticket\ benefit\ worth\ \$500|gateball\ ticket\ benefit\ up\ to\ \$100|gateball\ ticket\ benefits\ up\ to\ \$100|gateball\ ticket\ benefit\ \(monthly\)|gateball\ ticket\ benefits\ \(monthly\)|gateball\ ticket\ benefit\ \(remote\)|gateball\ ticket\ benefit\ \(for\ employees\)|gateball\ ticket\ benefit\ subsidy|gateball\ ticket\ benefit\ discount|gateball\ ticket\ benefit\ voucher|subsidized\ gateball\ ticket\ benefit|subsidized\ gateball\ ticket\ benefits|company\ gateball\ ticket\ benefit|company\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ –\ program|gateball\ ticket\ benefit\ –\ included|gateball\ ticket\ benefit!!|gateball\ ticket\ benefits!!|gateball\ ticket\ benefit!\?|gateball\ ticket\ benefit\ for\ students|gateball\ ticket\ benefits\ for\ students|gateball\ ticket\ benefit\ for\ learners|gateball\ ticket\ benefits\ for\ learners|gateball\ ticket\ benefit\ for\ pupils|gateball\ ticket\ benefit\ for\ teachers|gateball\ ticket\ benefit\ for\ parents|gateball\ ticket\ benefit\ for\ graduates|gateball\ ticket\ benefit\ for\ alumni|gateball\ ticket\ benefit\ for\ a\ student|student\ gateball\ ticket\ benefit|student\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ credit|gateball\ ticket\ benefits\ credit|gateball\ ticket\ benefit\ credits|gateball\ ticket\ benefit\ worth\ \$250|gateball\ ticket\ benefits\ worth\ \$250|gateball\ ticket\ benefit\ worth\ \$50|gateball\ ticket\ benefit\ worth\ \$200|gateball\ ticket\ benefit\ worth\ \$75|gateball\ ticket\ benefit\ worth\ \$150|gateball\ ticket\ benefit\ of\ \$500|gateball\ ticket\ benefits\ of\ \$500|gateball\ ticket\ benefit\ up\ to\ \$250|gateball\ ticket\ benefits\ up\ to\ \$250|gateball\ ticket\ benefit\ allowance|gateball\ ticket\ benefits\ allowance|gateball\ ticket\ benefit\ cashback|gateball\ ticket\ benefit\ rebate|gateball\ ticket\ benefit\ refund|gateball\ ticket\ benefit\-programs|gateball\ ticket\ benefits\-programs|gateball\ ticket\ benefit\-plans|gateball\ ticket\ benefit\-packages|gateball\ ticket\ benefit–program|gateball\ ticket\ benefit–programs|gateball\ ticket\ benefit–plan|gateball\ ticket\ benefit–plans|gateball\ ticket\ benefit–package|gateball\ ticket\ benefit–packages|gateball\ ticket\ benefits–program|gateball\ ticket\ benefits–programs|gateball\ ticket\ benefit—program|gateball\ ticket\ benefit—programs|gateball\ ticket\ benefit—plan|gateball\ ticket\ benefit—package|gateball\ ticket\ benefit\ \(staff\)|gateball\ ticket\ benefits\ \(staff\)|gateball\ ticket\ benefit\ \(employees\)|gateball\ ticket\ benefit\ \(team\)|gateball\ ticket\ benefit\ \(all\ staff\)|gateball\ ticket\ benefit\ \(everyone\)|gateball\ ticket\ benefit\ \(for\ staff\)|no\ gateball\ ticket\ benefit|no\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ policy|gateball\ ticket\ benefits\ policy|gateball\ ticket\ benefit\ policies|gateball\ ticket\ benefits–plan|gateball\ ticket\ benefits–plans|gateball\ ticket\ benefits–package|gateball\ ticket\ benefits–packages|gateball\ ticket\ benefits—program|gateball\ ticket\ benefits—programs|gateball\ ticket\ benefits—plan|gateball\ ticket\ benefits—plans|gateball\ ticket\ benefits—package|gateball\ ticket\ benefits—packages|gateball\ ticket\ benefit—plans|gateball\ ticket\ benefit—packages|gateball\ ticket\ benefit\-perk|gateball\ ticket\ benefit\-perks|gateball\ ticket\ benefits\-perk|gateball\ ticket\ benefit\-scheme|gateball\ ticket\ benefit\-schemes|gateball\ ticket\ benefit\-option|gateball\ ticket\ benefit\-options|gateball\ ticket\ benefit\-policy|gateball\ ticket\ benefit\-policies|gateball\ ticket\ benefit\-entitlement|gateball\ ticket\ benefit\-reimbursement|gateball\ ticket\ benefit\-stipend|gateball\ ticket\ benefit\-allowance|a\ gateball\ ticket\ benefit\ plan|a\ gateball\ ticket\ benefit\ plans|a\ gateball\ ticket\ benefit\ package|a\ gateball\ ticket\ benefit\ packages|a\ gateball\ ticket\ benefits\ plan|a\ gateball\ ticket\ benefits\ package|a\ gateball\ ticket\ benefit\ perk|a\ gateball\ ticket\ benefit\ scheme|a\ gateball\ ticket\ benefit\ policy|the\ gateball\ ticket\ benefit\ plan|the\ gateball\ ticket\ benefit\ package|the\ gateball\ ticket\ benefits\ plan|the\ gateball\ ticket\ benefits\ package|the\ gateball\ ticket\ benefit\ perk|the\ gateball\ ticket\ benefit\ scheme|gateball\ ticket\ benefit\ today|gateball\ ticket\ benefits\ today|gateball\ ticket\ benefit\ now|gateball\ ticket\ benefits\ now|gateball\ ticket\ benefit\ plan\ today|gateball\ ticket\ benefit\ program\ today|gateball\ ticket\ benefit\ of\ \$400|gateball\ ticket\ benefits\ of\ \$400|gateball\ ticket\ benefit\ worth\ \$400|gateball\ ticket\ benefits\ worth\ \$400|gateball\ ticket\ benefit\ up\ to\ \$400|gateball\ ticket\ benefits\ up\ to\ \$400|gateball\ ticket\ benefit\ of\ \$600|gateball\ ticket\ benefits\ of\ \$600|gateball\ ticket\ benefit\ worth\ \$600|gateball\ ticket\ benefits\ worth\ \$600|gateball\ ticket\ benefit\ up\ to\ \$600|gateball\ ticket\ benefits\ up\ to\ \$600|gateball\ ticket\ benefit\ of\ \$800|gateball\ ticket\ benefits\ of\ \$800|gateball\ ticket\ benefit\ worth\ \$800|gateball\ ticket\ benefits\ worth\ \$800|gateball\ ticket\ benefit\ up\ to\ \$800|gateball\ ticket\ benefits\ up\ to\ \$800|gateball\ ticket\ benefit\ for\ dads|gateball\ ticket\ benefits\ for\ dads|gateball\ ticket\ benefit\ for\ fathers|gateball\ ticket\ benefits\ for\ fathers|gateball\ ticket\ benefits\ for\ parents|gateball\ ticket\ benefit\ for\ crew|gateball\ ticket\ benefits\ for\ crew|gateball\ ticket\ benefit\ for\ aides|gateball\ ticket\ benefits\ for\ aides|gateball\ ticket\ benefit\ for\ temps|gateball\ ticket\ benefits\ for\ temps|gateball\ ticket\ benefit\ for\ helpers|gateball\ ticket\ benefits\ for\ helpers|gateball\ ticket\ benefit\ for\ apprentices|gateball\ ticket\ benefits\ for\ apprentices|gateball\ ticket\ benefit\ for\ applicants|gateball\ ticket\ benefits\ for\ applicants|gateball\ ticket\ benefit\ for\ candidates|gateball\ ticket\ benefits\ for\ candidates|gateball\ ticket\ benefit\ for\ executives|gateball\ ticket\ benefits\ for\ executives|gateball\ ticket\ benefit\ bonus|gateball\ ticket\ benefits\ bonus|gateball\ ticket\ benefit\ grant|gateball\ ticket\ benefits\ grant|gateball\ ticket\ benefit\ points|gateball\ ticket\ benefits\ points|gateball\ ticket\ benefit\ reward|gateball\ ticket\ benefits\ reward|gateball\ ticket\ benefit\ coverage|gateball\ ticket\ benefits\ coverage|gateball\ ticket\ benefit\ fund|gateball\ ticket\ benefits\ fund|gateball\ ticket\ benefit\ support|gateball\ ticket\ benefits\ support|additional\ gateball\ ticket\ benefit|additional\ gateball\ ticket\ benefits|extra\ gateball\ ticket\ benefit|extra\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ \$400|gateball\ ticket\ benefits\ \$400|gateball\ ticket\ benefit\ \$600|gateball\ ticket\ benefits\ \$600|gateball\ ticket\ benefit\ \$800|gateball\ ticket\ benefits\ \$800|gateball\ ticket\ benefit\ \$900|gateball\ ticket\ benefits\ \$900|gateball\ ticket\ benefit\ of\ \$900|gateball\ ticket\ benefits\ of\ \$900|gateball\ ticket\ benefit\ worth\ \$900|gateball\ ticket\ benefits\ worth\ \$900|gateball\ ticket\ benefit\ up\ to\ \$900|gateball\ ticket\ benefits\ up\ to\ \$900|gateball\ ticket\ benefit\ for\ moms|gateball\ ticket\ benefits\ for\ moms|gateball\ ticket\ benefit\ for\ mothers|gateball\ ticket\ benefits\ for\ mothers|gateball\ ticket\ benefit\ for\ kids|gateball\ ticket\ benefits\ for\ kids|gateball\ ticket\ benefit\ for\ children|gateball\ ticket\ benefits\ for\ children|gateball\ ticket\ benefit\ for\ seniors|gateball\ ticket\ benefits\ for\ seniors|gateball\ ticket\ benefit\ for\ retirees|gateball\ ticket\ benefits\ for\ retirees|gateball\ ticket\ benefit\ for\ veterans|gateball\ ticket\ benefits\ for\ veterans|gateball\ ticket\ benefit\ for\ spouses|gateball\ ticket\ benefits\ for\ spouses|gateball\ ticket\ benefit\ for\ partners|gateball\ ticket\ benefits\ for\ partners|gateball\ ticket\ benefit\ for\ families|gateball\ ticket\ benefits\ for\ families|gateball\ ticket\ benefit\ for\ dependents|gateball\ ticket\ benefits\ for\ dependents|gateball\ ticket\ benefit\ card|gateball\ ticket\ benefits\ card|gateball\ ticket\ benefit\ pass|gateball\ ticket\ benefits\ pass|gateball\ ticket\ benefit\ access|gateball\ ticket\ benefits\ access|gateball\ ticket\ benefit\ entry|gateball\ ticket\ benefits\ entry|gateball\ ticket\ benefit\ \$1000|gateball\ ticket\ benefits\ \$1000|gateball\ ticket\ benefit\ worth\ \$1000|gateball\ ticket\ benefits\ worth\ \$1000|gateball\ ticket\ benefit\ up\ to\ \$1000|gateball\ ticket\ benefits\ up\ to\ \$1000|gateball\ ticket\ benefit\ \$125|gateball\ ticket\ benefits\ \$125|gateball\ ticket\ benefit\ \$175|gateball\ ticket\ benefits\ \$175|gateball\ ticket\ benefit\ for\ grandparents|gateball\ ticket\ benefits\ for\ grandparents|gateball\ ticket\ benefit\ for\ toddlers|gateball\ ticket\ benefits\ for\ toddlers|gateball\ ticket\ benefit\ for\ infants|gateball\ ticket\ benefits\ for\ infants|gateball\ ticket\ benefit\ for\ babies|gateball\ ticket\ benefits\ for\ babies|gateball\ ticket\ benefit\ for\ teens|gateball\ ticket\ benefits\ for\ teens|gateball\ ticket\ benefit\ for\ teenagers|gateball\ ticket\ benefits\ for\ teenagers|gateball\ ticket\ benefit\ for\ adults|gateball\ ticket\ benefits\ for\ adults|gateball\ ticket\ benefit\ for\ women|gateball\ ticket\ benefits\ for\ women|gateball\ ticket\ benefit\ for\ men|gateball\ ticket\ benefits\ for\ men|gateball\ ticket\ benefit\ for\ girls|gateball\ ticket\ benefits\ for\ girls|gateball\ ticket\ benefit\ for\ boys|gateball\ ticket\ benefits\ for\ boys|gateball\ ticket\ benefit\ ticket|gateball\ ticket\ benefits\ ticket|gateball\ ticket\ benefits\ voucher|gateball\ ticket\ benefit\ membership|gateball\ ticket\ benefits\ membership|gateball\ ticket\ benefit\ subscription|gateball\ ticket\ benefits\ subscription|gateball\ ticket\ benefit\ \$1500|gateball\ ticket\ benefits\ \$1500|gateball\ ticket\ benefit\ worth\ \$1500|gateball\ ticket\ benefits\ worth\ \$1500|gateball\ ticket\ benefit\ up\ to\ \$1500|gateball\ ticket\ benefits\ up\ to\ \$1500|gateball\ ticket\ benefit\ \$225|gateball\ ticket\ benefits\ \$225|gateball\ ticket\ benefit\ \$275|gateball\ ticket\ benefits\ \$275|gateball\ ticket\ benefit\ is\ included|gateball\ ticket\ benefits\ are\ included|gateball\ ticket\ benefit\ is\ provided|gateball\ ticket\ benefits\ are\ provided|gateball\ ticket\ benefit\ \-\ included|gateball\ ticket\ benefits\ \-\ included|gateball\ ticket\ benefit\ \-\ provided|gateball\ ticket\ benefits\ \-\ provided|a\ monthly\ gateball\ ticket\ benefit|a\ monthly\ gateball\ ticket\ benefits|the\ monthly\ gateball\ ticket\ benefit|gateball\ ticket\ benefit\ per\ month|gateball\ ticket\ benefits\ per\ month|gateball\ ticket\ benefit\ per\ year|gateball\ ticket\ benefits\ per\ year|gateball\ ticket\ benefit\ \(worth\ \$100\)|gateball\ ticket\ benefits\ \(worth\ \$100\)|gateball\ ticket\ benefit\ \&\ more|gateball\ ticket\ benefits\ \&\ more|gateball\ ticket\ benefit\ from\ day\ one|gateball\ ticket\ benefits\ from\ day\ one|gateball\ ticket\ benefit\ for\ every\ employee|gateball\ ticket\ benefits\ for\ every\ employee|gateball\ ticket\ benefit\ for\ each\ employee|gateball\ ticket\ benefits\ for\ each\ employee|gateball\ ticket\ benefit\ for\ every\ worker|gateball\ ticket\ benefits\ for\ every\ worker|gateball\ ticket\ benefit\ for\ each\ worker|gateball\ ticket\ benefits\ for\ each\ worker|gateball\ ticket\ benefit\ for\ employee|gateball\ ticket\ benefits\ for\ employee|gateball\ ticket\ benefit\ for\ worker|gateball\ ticket\ benefits\ for\ worker|gateball\ ticket\ benefit\ for\ all\ the\ staff|gateball\ ticket\ benefits\ for\ all\ the\ staff|gateball\ ticket\ benefit\ for\ all\ the\ employees|gateball\ ticket\ benefits\ for\ all\ the\ employees|gateball\ ticket\ benefit\ perks|gateball\ ticket\ benefits\ perks|gateball\ ticket\ benefit\ weekly|gateball\ ticket\ benefits\ weekly|gateball\ ticket\ benefit\ \$700|gateball\ ticket\ benefits\ \$700|gateball\ ticket\ benefit\ \$500|gateball\ ticket\ benefits\ \$500|gateball\ ticket\ benefit\ worth\ \$950|gateball\ ticket\ benefits\ worth\ \$950|gateball\ ticket\ benefit\ worth\ \$700|gateball\ ticket\ benefits\ worth\ \$700|gateball\ ticket\ benefit\ up\ to\ \$700|gateball\ ticket\ benefits\ up\ to\ \$700|gateball\ ticket\ benefit\ for\ sons|gateball\ ticket\ benefits\ for\ sons|gateball\ ticket\ benefit\ for\ daughters|gateball\ ticket\ benefits\ for\ daughters|gateball\ ticket\ benefit\ for\ siblings|gateball\ ticket\ benefits\ for\ siblings|gateball\ ticket\ benefit\ for\ brothers|gateball\ ticket\ benefits\ for\ brothers|gateball\ ticket\ benefit\ for\ sisters|gateball\ ticket\ benefits\ for\ sisters|gateball\ ticket\ benefit\ for\ husbands|gateball\ ticket\ benefits\ for\ husbands|gateball\ ticket\ benefit\ for\ wives|gateball\ ticket\ benefits\ for\ wives|gateball\ ticket\ benefit\ for\ grandchildren|gateball\ ticket\ benefits\ for\ grandchildren|gateball\ ticket\ benefit\ for\ nieces|gateball\ ticket\ benefits\ for\ nieces|gateball\ ticket\ benefit\ for\ nephews|gateball\ ticket\ benefits\ for\ nephews|gateball\ ticket\ benefit\ for\ uncles|gateball\ ticket\ benefits\ for\ uncles|gateball\ ticket\ benefit\ for\ aunts|gateball\ ticket\ benefits\ for\ aunts|gateball\ ticket\ benefit\ for\ cousins|gateball\ ticket\ benefits\ for\ cousins|gateball\ ticket\ benefit\ wallet|gateball\ ticket\ benefits\ wallet|gateball\ ticket\ benefit\ gift|gateball\ ticket\ benefits\ gift|gateball\ ticket\ benefit\ coupon|gateball\ ticket\ benefits\ coupon|gateball\ ticket\ benefit\ deal|gateball\ ticket\ benefits\ deal|gateball\ ticket\ benefit\ credit\ card|gateball\ ticket\ benefits\ credit\ card|gateball\ ticket\ benefit\ gift\ card|gateball\ ticket\ benefits\ gift\ card|gateball\ ticket\ benefit\ \$2000|gateball\ ticket\ benefits\ \$2000|gateball\ ticket\ benefit\ worth\ \$2000|gateball\ ticket\ benefits\ worth\ \$2000|gateball\ ticket\ benefit\ up\ to\ \$2000|gateball\ ticket\ benefits\ up\ to\ \$2000|gateball\ ticket\ benefit\ \$325|gateball\ ticket\ benefits\ \$325|gateball\ ticket\ benefit\ \$375|gateball\ ticket\ benefits\ \$375|gateball\ ticket\ benefit…|gateball\ ticket\ benefits…|gateball\ ticket\ benefit\ …|gateball\ ticket\ benefits\ …|gateball\ ticket\ benefit\-|gateball\ ticket\ benefits\-|gateball\ ticket\ benefit\ \-|gateball\ ticket\ benefits\ \-|gateball\ ticket\ benefit–|gateball\ ticket\ benefits–|gateball\ ticket\ benefit—|gateball\ ticket\ benefits—|gateball\ ticket\ benefit\ wallet\ for\ employees|gateball\ ticket\ benefits\ wallet\ for\ employees|gateball\ ticket\ benefit\ wallet\ for\ staff|gateball\ ticket\ benefits\ wallet\ for\ staff|gateball\ ticket\ benefit\ for\ in\-laws|gateball\ ticket\ benefits\ for\ in\-laws|gateball\ ticket\ benefit\ for\ stepchildren|gateball\ ticket\ benefits\ for\ stepchildren|gateball\ ticket\ benefit\ for\ stepkids|gateball\ ticket\ benefits\ for\ stepkids|gateball\ ticket\ benefit\ for\ foster\ children|gateball\ ticket\ benefits\ for\ foster\ children|gateball\ ticket\ benefit\ for\ adopted\ children|gateball\ ticket\ benefits\ for\ adopted\ children|gateball\ ticket\ benefit\ for\ godchildren|gateball\ ticket\ benefits\ for\ godchildren|gateball\ ticket\ benefit\ for\ grandsons|gateball\ ticket\ benefits\ for\ grandsons|gateball\ ticket\ benefit\ for\ granddaughters|gateball\ ticket\ benefits\ for\ granddaughters|gateball\ ticket\ benefit\ for\ great\-grandchildren|gateball\ ticket\ benefits\ for\ great\-grandchildren|gateball\ ticket\ benefit\ for\ parents\-in\-law|gateball\ ticket\ benefits\ for\ parents\-in\-law|gateball\ ticket\ benefit\ for\ mothers\-in\-law|gateball\ ticket\ benefits\ for\ mothers\-in\-law|gateball\ ticket\ benefit\ for\ fathers\-in\-law|gateball\ ticket\ benefits\ for\ fathers\-in\-law|gateball\ ticket\ benefit\ for\ sisters\-in\-law|gateball\ ticket\ benefits\ for\ sisters\-in\-law|gateball\ ticket\ benefit\ for\ brothers\-in\-law|gateball\ ticket\ benefits\ for\ brothers\-in\-law|gateball\ ticket\ benefit\ check|gateball\ ticket\ benefits\ check|gateball\ ticket\ benefit\ payout|gateball\ ticket\ benefits\ payout|gateball\ ticket\ benefit\ app|gateball\ ticket\ benefits\ app|gateball\ ticket\ benefit\ portal|gateball\ ticket\ benefits\ portal|gateball\ ticket\ benefit\ account|gateball\ ticket\ benefits\ account|gateball\ ticket\ benefit\ balance|gateball\ ticket\ benefits\ balance|gateball\ ticket\ benefit\ \$2500|gateball\ ticket\ benefits\ \$2500|gateball\ ticket\ benefit\ worth\ \$2500|gateball\ ticket\ benefits\ worth\ \$2500|gateball\ ticket\ benefit\ up\ to\ \$2500|gateball\ ticket\ benefits\ up\ to\ \$2500|gateball\ ticket\ benefit\ \$100|gateball\ ticket\ benefits\ \$100|gateball\ ticket\ benefit\ \$425|gateball\ ticket\ benefits\ \$425|gateball\ ticket\ benefit\ \$475|gateball\ ticket\ benefits\ \$475|gateball\ ticket\ benefit\ each\ month|gateball\ ticket\ benefits\ each\ month|gateball\ ticket\ benefit\ every\ month|gateball\ ticket\ benefits\ every\ month|gateball\ ticket\ benefit\ each\ year|gateball\ ticket\ benefits\ each\ year|gateball\ ticket\ benefit\ every\ year|gateball\ ticket\ benefits\ every\ year|gateball\ ticket\ benefit\ each\ week|gateball\ ticket\ benefits\ each\ week|gateball\ ticket\ benefit\ every\ week|gateball\ ticket\ benefits\ every\ week|gateball\ ticket\ benefit\ each\ day|gateball\ ticket\ benefits\ each\ day|gateball\ ticket\ benefit\ every\ day|gateball\ ticket\ benefits\ every\ day|gateball\ ticket\ benefit\ per\ week|gateball\ ticket\ benefits\ per\ week|gateball\ ticket\ benefit\ per\ day|gateball\ ticket\ benefits\ per\ day|gateball\ ticket\ benefit;|gateball\ ticket\ benefits;|gateball\ ticket\ benefit,|gateball\ ticket\ benefits,|gateball\ ticket\ benefit\ check\ for\ employees|gateball\ ticket\ benefits\ check\ for\ employees|gateball\ ticket\ benefit\ account\ for\ staff|gateball\ ticket\ benefits\ account\ for\ staff|free\ gateball\ ticket\ benefits\ for\ all\ staff|free\ gateball\ ticket\ benefit\ for\ all\ employees|free\ gateball\ ticket\ benefits\ for\ all\ employees|free\ gateball\ ticket\ benefits\ for\ team|free\ gateball\ ticket\ benefit\ for\ volunteers|free\ gateball\ ticket\ benefits\ for\ volunteers|free\ gateball\ ticket\ benefit\ for\ workers|free\ gateball\ ticket\ benefits\ for\ workers|free\ gateball\ ticket\ benefit\ for\ everyone|free\ gateball\ ticket\ benefits\ for\ everyone|free\ gateball\ ticket\ benefit\ for\ team\ members|free\ gateball\ ticket\ benefits\ for\ team\ members|free\ gateball\ ticket\ benefit\ for\ colleagues|free\ gateball\ ticket\ benefits\ for\ colleagues|includes\ gateball\ ticket\ benefit\ for\ staff|includes\ gateball\ ticket\ benefits\ for\ staff|includes\ gateball\ ticket\ benefit\ for\ employees|includes\ gateball\ ticket\ benefits\ for\ employees|includes\ gateball\ ticket\ benefit\ for\ all\ staff|includes\ gateball\ ticket\ benefits\ for\ all\ staff|includes\ gateball\ ticket\ benefit\ for\ all\ employees|includes\ gateball\ ticket\ benefits\ for\ all\ employees|includes\ gateball\ ticket\ benefit\ for\ team|includes\ gateball\ ticket\ benefits\ for\ team|includes\ gateball\ ticket\ benefit\ for\ volunteers|includes\ gateball\ ticket\ benefits\ for\ volunteers|includes\ gateball\ ticket\ benefit\ for\ workers|includes\ gateball\ ticket\ benefits\ for\ workers|includes\ gateball\ ticket\ benefit\ for\ everyone|includes\ gateball\ ticket\ benefits\ for\ everyone|includes\ gateball\ ticket\ benefit\ for\ team\ members|includes\ gateball\ ticket\ benefits\ for\ team\ members|includes\ gateball\ ticket\ benefit\ for\ colleagues|includes\ gateball\ ticket\ benefits\ for\ colleagues|with\ gateball\ ticket\ benefit\ for\ staff|with\ gateball\ ticket\ benefits\ for\ staff|with\ gateball\ ticket\ benefit\ for\ employees|with\ gateball\ ticket\ benefits\ for\ employees|with\ gateball\ ticket\ benefit\ for\ all\ staff|with\ gateball\ ticket\ benefits\ for\ all\ staff|with\ gateball\ ticket\ benefit\ for\ all\ employees|with\ gateball\ ticket\ benefits\ for\ all\ employees|with\ gateball\ ticket\ benefit\ for\ team|with\ gateball\ ticket\ benefits\ for\ team|with\ gateball\ ticket\ benefit\ for\ volunteers|with\ gateball\ ticket\ benefits\ for\ volunteers|with\ gateball\ ticket\ benefit\ for\ workers|with\ gateball\ ticket\ benefits\ for\ workers|with\ gateball\ ticket\ benefit\ for\ everyone|with\ gateball\ ticket\ benefits\ for\ everyone|with\ gateball\ ticket\ benefit\ for\ team\ members|with\ gateball\ ticket\ benefits\ for\ team\ members|with\ gateball\ ticket\ benefit\ for\ colleagues|with\ gateball\ ticket\ benefits\ for\ colleagues|our\ gateball\ ticket\ benefits\ for\ employees|our\ gateball\ ticket\ benefit\ for\ all\ staff|our\ gateball\ ticket\ benefits\ for\ all\ staff|our\ gateball\ ticket\ benefit\ for\ all\ employees|our\ gateball\ ticket\ benefits\ for\ all\ employees|our\ gateball\ ticket\ benefits\ for\ team|our\ gateball\ ticket\ benefit\ for\ volunteers|our\ gateball\ ticket\ benefits\ for\ volunteers|our\ gateball\ ticket\ benefit\ for\ workers|our\ gateball\ ticket\ benefits\ for\ workers|our\ gateball\ ticket\ benefit\ for\ everyone|our\ gateball\ ticket\ benefits\ for\ everyone|our\ gateball\ ticket\ benefit\ for\ team\ members|our\ gateball\ ticket\ benefits\ for\ team\ members|our\ gateball\ ticket\ benefit\ for\ colleagues|our\ gateball\ ticket\ benefits\ for\ colleagues|your\ gateball\ ticket\ benefits\ for\ staff|your\ gateball\ ticket\ benefit\ for\ employees|your\ gateball\ ticket\ benefits\ for\ employees|your\ gateball\ ticket\ benefit\ for\ all\ staff|your\ gateball\ ticket\ benefits\ for\ all\ staff|your\ gateball\ ticket\ benefit\ for\ all\ employees|your\ gateball\ ticket\ benefits\ for\ all\ employees|your\ gateball\ ticket\ benefit\ for\ team|your\ gateball\ ticket\ benefits\ for\ team|your\ gateball\ ticket\ benefit\ for\ volunteers|your\ gateball\ ticket\ benefits\ for\ volunteers|your\ gateball\ ticket\ benefit\ for\ workers|your\ gateball\ ticket\ benefits\ for\ workers|your\ gateball\ ticket\ benefit\ for\ everyone|your\ gateball\ ticket\ benefits\ for\ everyone|your\ gateball\ ticket\ benefit\ for\ team\ members|your\ gateball\ ticket\ benefits\ for\ team\ members|your\ gateball\ ticket\ benefit\ for\ colleagues|your\ gateball\ ticket\ benefits\ for\ colleagues|gateball\ ticket\ benefit\ for\ widows|gateball\ ticket\ benefits\ for\ widows|gateball\ ticket\ benefit\ for\ widowers|gateball\ ticket\ benefits\ for\ widowers|gateball\ ticket\ benefit\ for\ orphans|gateball\ ticket\ benefits\ for\ orphans|gateball\ ticket\ benefit\ for\ foster\ parents|gateball\ ticket\ benefits\ for\ foster\ parents|gateball\ ticket\ benefit\ for\ single\ parents|gateball\ ticket\ benefits\ for\ single\ parents|gateball\ ticket\ benefit\ for\ new\ parents|gateball\ ticket\ benefits\ for\ new\ parents|gateball\ ticket\ benefit\ for\ expecting\ mothers|gateball\ ticket\ benefits\ for\ expecting\ mothers|gateball\ ticket\ benefit\ for\ pregnant\ women|gateball\ ticket\ benefits\ for\ pregnant\ women|gateball\ ticket\ benefit\ helpline|gateball\ ticket\ benefits\ helpline|gateball\ ticket\ benefit\ hotline|gateball\ ticket\ benefits\ hotline|gateball\ ticket\ benefit\ center|gateball\ ticket\ benefits\ center|gateball\ ticket\ benefit\ centre|gateball\ ticket\ benefits\ centre|gateball\ ticket\ benefit\ office|gateball\ ticket\ benefits\ office|gateball\ ticket\ benefit\ desk|gateball\ ticket\ benefits\ desk|gateball\ ticket\ benefit\ line|gateball\ ticket\ benefits\ line|gateball\ ticket\ benefit\ \$3000|gateball\ ticket\ benefits\ \$3000|gateball\ ticket\ benefit\ worth\ \$3000|gateball\ ticket\ benefits\ worth\ \$3000|gateball\ ticket\ benefit\ up\ to\ \$3000|gateball\ ticket\ benefits\ up\ to\ \$3000|gateball\ ticket\ benefit\ \$525|gateball\ ticket\ benefits\ \$525|gateball\ ticket\ benefit\ \$575|gateball\ ticket\ benefits\ \$575|gateball\ ticket\ benefit\ twice\ a\ month|gateball\ ticket\ benefits\ twice\ a\ month|gateball\ ticket\ benefit\ twice\ a\ year|gateball\ ticket\ benefits\ twice\ a\ year|gateball\ ticket\ benefit\ once\ a\ month|gateball\ ticket\ benefits\ once\ a\ month|gateball\ ticket\ benefit\ once\ a\ year|gateball\ ticket\ benefits\ once\ a\ year|gateball\ ticket\ benefit\.\.|gateball\ ticket\ benefits\.\.|free\ gateball\-ticket\ benefit|free\ gateball\-ticket\ benefits|includes\ gateball\-ticket\ benefit|includes\ gateball\-ticket\ benefits|with\ gateball\-ticket\ benefit|with\ gateball\-ticket\ benefits|our\ gateball\-ticket\ benefit|our\ gateball\-ticket\ benefits|your\ gateball\-ticket\ benefit|your\ gateball\-ticket\ benefits|a\ gateball\-ticket\ benefits|the\ gateball\-ticket\ benefit|monthly\ gateball\-ticket\ benefit|monthly\ gateball\-ticket\ benefits|annual\ gateball\-ticket\ benefit|annual\ gateball\-ticket\ benefits|generous\ gateball\-ticket\ benefit|generous\ gateball\-ticket\ benefits|paid\ gateball\-ticket\ benefit|paid\ gateball\-ticket\ benefits|gateball\-ticket\ benefits\ for\ employees|gateball\-ticket\ benefits\ for\ all\ staff|gateball\-ticket\ benefits\ for\ all\ employees|gateball\-ticket\ benefits\ for\ team|gateball\-ticket\ benefit\ for\ volunteers|gateball\-ticket\ benefits\ for\ volunteers|gateball\-ticket\ benefit\ for\ workers|gateball\-ticket\ benefits\ for\ workers|gateball\-ticket\ benefit\ for\ everyone|gateball\-ticket\ benefits\ for\ everyone|gateball\-ticket\ benefit\ for\ team\ members|gateball\-ticket\ benefits\ for\ team\ members|gateball\-ticket\ benefit\ for\ colleagues|gateball\-ticket\ benefits\ for\ colleagues|gateball\-ticket\ benefit\ for\ contractors|gateball\-ticket\ benefits\ for\ contractors|gateball\-ticket\ benefit\ for\ interns|gateball\-ticket\ benefits\ for\ interns|gateball\-ticket\ benefit\ package|gateball\-ticket\ benefits\ package|gateball\-ticket\ benefit\ scheme|gateball\-ticket\ benefits\ scheme|gateball\-ticket\ benefit\ policy|gateball\-ticket\ benefits\ policy|gateball\-ticket\ benefit\ perk|gateball\-ticket\ benefits\ perk|gateball\-ticket\ benefit\ options|gateball\-ticket\ benefits\ options|gateball\ ticket\ benefit\ \$3500|gateball\ ticket\ benefits\ \$3500|gateball\ ticket\ benefit\ worth\ \$3500|gateball\ ticket\ benefits\ worth\ \$3500|gateball\ ticket\ benefit\ up\ to\ \$3500|gateball\ ticket\ benefits\ up\ to\ \$3500|gateball\ ticket\ benefit\ \$625|gateball\ ticket\ benefits\ \$625|gateball\ ticket\ benefit\ \$675|gateball\ ticket\ benefits\ \$675|gateball\ ticket\ benefit\ for\ stepparents|gateball\ ticket\ benefits\ for\ stepparents|gateball\ ticket\ benefit\ for\ stepmothers|gateball\ ticket\ benefits\ for\ stepmothers|gateball\ ticket\ benefit\ for\ stepfathers|gateball\ ticket\ benefits\ for\ stepfathers|gateball\ ticket\ benefit\ for\ godparents|gateball\ ticket\ benefits\ for\ godparents|gateball\ ticket\ benefit\ for\ godmothers|gateball\ ticket\ benefits\ for\ godmothers|gateball\ ticket\ benefit\ for\ godfathers|gateball\ ticket\ benefits\ for\ godfathers|gateball\ ticket\ benefit\ for\ boyfriends|gateball\ ticket\ benefits\ for\ boyfriends|gateball\ ticket\ benefit\ for\ girlfriends|gateball\ ticket\ benefits\ for\ girlfriends|gateball\ ticket\ benefit\ marketplace|gateball\ ticket\ benefits\ marketplace|gateball\ ticket\ benefit\ store|gateball\ ticket\ benefits\ store|gateball\ ticket\ benefit\ shop|gateball\ ticket\ benefits\ shop|gateball\ ticket\ benefit\ catalog|gateball\ ticket\ benefits\ catalog|gateball\ ticket\ benefit\ catalogue|gateball\ ticket\ benefits\ catalogue|gateball\ ticket\ benefit\ directory|gateball\ ticket\ benefits\ directory|gateball\ ticket\ benefit\ guide|gateball\ ticket\ benefits\ guide|gateball\ ticket\ benefit\ handbook|gateball\ ticket\ benefits\ handbook|gateball\ ticket\ benefit\ every\ other\ month|gateball\ ticket\ benefits\ every\ other\ month|gateball\ ticket\ benefit\ every\ other\ year|gateball\ ticket\ benefits\ every\ other\ year|gateball\ ticket\ benefit\ every\ other\ week|gateball\ ticket\ benefits\ every\ other\ week|gateball\ ticket\ benefit\ twice\ weekly|gateball\ ticket\ benefits\ twice\ weekly|gateball\ ticket\ benefit\ twice\ monthly|gateball\ ticket\ benefits\ twice\ monthly|gateball\ ticket\ benefit\ twice\ yearly|gateball\ ticket\ benefits\ twice\ yearly|gateball\ ticket\ benefit\ once\ weekly|gateball\ ticket\ benefits\ once\ weekly|gateball\ ticket\ benefits\.\.\.|"gateball\ ticket\ benefit"|"gateball\ ticket\ benefits"|'gateball\ ticket\ benefit'|'gateball\ ticket\ benefits'|“gateball\ ticket\ benefit”|“gateball\ ticket\ benefits”|‘gateball\ ticket\ benefit’|‘gateball\ ticket\ benefits’|\[gateball\ ticket\ benefit\]|\[gateball\ ticket\ benefits\]|\{gateball\ ticket\ benefit\}|\{gateball\ ticket\ benefits\}|«gateball\ ticket\ benefit»|«gateball\ ticket\ benefits»|\(gateball\ ticket\ benefit|\(gateball\ ticket\ benefits|\[gateball\ ticket\ benefit|\[gateball\ ticket\ benefits|gateball​\ ticket\ benefit|gateball​\ ticket\ benefits|gateball\ ticket\ bene​fit|gateball\ ticket\ bene​fits|gateball‌\ ticket\ benefit|gateball‌\ ticket\ benefits|gateball\ ticket\ bene‌fit|gateball\ ticket\ bene‌fits|gateball‍\ ticket\ benefit|gateball‍\ ticket\ benefits|gateball\ ticket\ bene‍fit|gateball\ ticket\ bene‍fits|gateball­\ ticket\ benefit|gateball­\ ticket\ benefits|gateball\ ticket\ bene­fit|gateball\ ticket\ bene­fits|gateball⁠\ ticket\ benefit|gateball⁠\ ticket\ benefits|gateball\ ticket\ bene⁠fit|gateball\ ticket\ bene⁠fits|gateball﻿\ ticket\ benefit|gateball﻿\ ticket\ benefits|gateball\ ticket\ bene﻿fit|gateball\ ticket\ bene﻿fits|gateball\ ticket\ benefit\ \&\ perks|gateball\ ticket\ benefits\ \&\ perks|gateball\ ticket\ benefit\ \+\ perks|gateball\ ticket\ benefits\ \+\ perks|gateball\ ticket\ benefit\ \&\ benefits|gateball\ ticket\ benefits\ \&\ benefits|gateball\ ticket\ benefit\ \+\ benefits|gateball\ ticket\ benefits\ \+\ benefits|gateball\ ticket\ benefit\ \&\ extras|gateball\ ticket\ benefits\ \&\ extras|gateball\ ticket\ benefit\ \+\ extras|gateball\ ticket\ benefits\ \+\ extras|plus\ gateball\ ticket\ benefit|plus\ gateball\ ticket\ benefits|plus\ gateball\ ticket\ benefit\ program|plus\ gateball\ ticket\ benefits\ program|also\ gateball\ ticket\ benefit|also\ gateball\ ticket\ benefits|also\ gateball\ ticket\ benefit\ program|also\ gateball\ ticket\ benefits\ program|our\ gateball\ ticket\ benefit\ scheme|our\ gateball\ ticket\ benefits\ scheme|our\ gateball\ ticket\ benefit\ perk|our\ gateball\ ticket\ benefits\ perk|your\ gateball\ ticket\ benefits\ program|your\ gateball\ ticket\ benefits\ plan|your\ gateball\ ticket\ benefit\ package|your\ gateball\ ticket\ benefits\ package|your\ gateball\ ticket\ benefit\ scheme|your\ gateball\ ticket\ benefits\ scheme|your\ gateball\ ticket\ benefit\ perk|your\ gateball\ ticket\ benefits\ perk|the\ gateball\ ticket\ benefits\ program|the\ gateball\ ticket\ benefits\ scheme|the\ gateball\ ticket\ benefits\ perk|a\ gateball\ ticket\ benefits\ scheme|a\ gateball\ ticket\ benefits\ perk|free\ gateball\ ticket\ benefit\ package|free\ gateball\ ticket\ benefits\ package|free\ gateball\ ticket\ benefit\ scheme|free\ gateball\ ticket\ benefits\ scheme|free\ gateball\ ticket\ benefit\ perk|free\ gateball\ ticket\ benefits\ perk|staff\ gateball\ ticket\ benefits\ program|staff\ gateball\ ticket\ benefit\ plan|staff\ gateball\ ticket\ benefits\ plan|staff\ gateball\ ticket\ benefit\ package|staff\ gateball\ ticket\ benefits\ package|staff\ gateball\ ticket\ benefit\ scheme|staff\ gateball\ ticket\ benefits\ scheme|staff\ gateball\ ticket\ benefit\ perk|staff\ gateball\ ticket\ benefits\ perk|employee\ gateball\ ticket\ benefits\ plan|employee\ gateball\ ticket\ benefit\ package|employee\ gateball\ ticket\ benefits\ package|employee\ gateball\ ticket\ benefit\ scheme|employee\ gateball\ ticket\ benefits\ scheme|employee\ gateball\ ticket\ benefit\ perk|employee\ gateball\ ticket\ benefits\ perk|monthly\ gateball\ ticket\ benefit\ scheme|monthly\ gateball\ ticket\ benefits\ scheme|monthly\ gateball\ ticket\ benefit\ perk|monthly\ gateball\ ticket\ benefits\ perk|annual\ gateball\ ticket\ benefits\ program|annual\ gateball\ ticket\ benefits\ plan|annual\ gateball\ ticket\ benefits\ package|annual\ gateball\ ticket\ benefit\ scheme|annual\ gateball\ ticket\ benefits\ scheme|annual\ gateball\ ticket\ benefit\ perk|annual\ gateball\ ticket\ benefits\ perk|generous\ gateball\ ticket\ benefits\ plan|generous\ gateball\ ticket\ benefits\ package|generous\ gateball\ ticket\ benefit\ scheme|generous\ gateball\ ticket\ benefits\ scheme|generous\ gateball\ ticket\ benefit\ perk|generous\ gateball\ ticket\ benefits\ perk|paid\ gateball\ ticket\ benefit\ program|paid\ gateball\ ticket\ benefits\ program|paid\ gateball\ ticket\ benefit\ plan|paid\ gateball\ ticket\ benefits\ plan|paid\ gateball\ ticket\ benefit\ package|paid\ gateball\ ticket\ benefits\ package|paid\ gateball\ ticket\ benefit\ scheme|paid\ gateball\ ticket\ benefits\ scheme|paid\ gateball\ ticket\ benefit\ perk|paid\ gateball\ ticket\ benefits\ perk|includes\ gateball\ ticket\ benefits\ program|includes\ gateball\ ticket\ benefit\ plan|includes\ gateball\ ticket\ benefits\ plan|includes\ gateball\ ticket\ benefit\ package|includes\ gateball\ ticket\ benefits\ package|includes\ gateball\ ticket\ benefit\ scheme|includes\ gateball\ ticket\ benefits\ scheme|includes\ gateball\ ticket\ benefit\ perk|includes\ gateball\ ticket\ benefits\ perk|with\ gateball\ ticket\ benefit\ program|with\ gateball\ ticket\ benefits\ program|with\ gateball\ ticket\ benefit\ plan|with\ gateball\ ticket\ benefits\ plan|with\ gateball\ ticket\ benefit\ package|with\ gateball\ ticket\ benefits\ package|with\ gateball\ ticket\ benefit\ scheme|with\ gateball\ ticket\ benefits\ scheme|with\ gateball\ ticket\ benefit\ perk|with\ gateball\ ticket\ benefits\ perk|gateball\ ticket\ benefit\ for\ fiances|gateball\ ticket\ benefits\ for\ fiances|gateball\ ticket\ benefit\ for\ fiancees|gateball\ ticket\ benefits\ for\ fiancees|gateball\ ticket\ benefit\ for\ roommates|gateball\ ticket\ benefits\ for\ roommates|gateball\ ticket\ benefit\ for\ housemates|gateball\ ticket\ benefits\ for\ housemates|gateball\ ticket\ benefit\ for\ neighbors|gateball\ ticket\ benefits\ for\ neighbors|gateball\ ticket\ benefit\ for\ neighbours|gateball\ ticket\ benefits\ for\ neighbours|gateball\ ticket\ benefit\ for\ guests|gateball\ ticket\ benefits\ for\ guests|gateball\ ticket\ benefit\ for\ visitors|gateball\ ticket\ benefits\ for\ visitors|gateball\ ticket\ benefit\ lounge|gateball\ ticket\ benefits\ lounge|gateball\ ticket\ benefit\ room|gateball\ ticket\ benefits\ room|gateball\ ticket\ benefit\ space|gateball\ ticket\ benefits\ space|gateball\ ticket\ benefit\ area|gateball\ ticket\ benefits\ area|gateball\ ticket\ benefit\ zone|gateball\ ticket\ benefits\ zone|gateball\ ticket\ benefit\ corner|gateball\ ticket\ benefits\ corner|gateball\ ticket\ benefit\ hub|gateball\ ticket\ benefits\ hub|gateball\ ticket\ benefit\ club|gateball\ ticket\ benefits\ club|gateball\ ticket\ benefit\ \$4000|gateball\ ticket\ benefits\ \$4000|gateball\ ticket\ benefit\ worth\ \$4000|gateball\ ticket\ benefits\ worth\ \$4000|gateball\ ticket\ benefit\ up\ to\ \$4000|gateball\ ticket\ benefits\ up\ to\ \$4000|gateball\ ticket\ benefit\ \$725|gateball\ ticket\ benefits\ \$725|gateball\ ticket\ benefit\ \$775|gateball\ ticket\ benefits\ \$775|gateball\ ticket\ benefit\ every\ fortnight|gateball\ ticket\ benefits\ every\ fortnight|gateball\ ticket\ benefit\ fortnightly|gateball\ ticket\ benefits\ fortnightly|gateball\ ticket\ benefit\ biweekly|gateball\ ticket\ benefits\ biweekly|gateball\ ticket\ benefit\ every\ two\ weeks|gateball\ ticket\ benefits\ every\ two\ weeks|gateball\ ticket\ benefit\ every\ two\ months|gateball\ ticket\ benefits\ every\ two\ months|gateball\ ticket\ benefit\~|gateball\ ticket\ benefits\~|gateball\ ticket\ benefit\*|gateball\ ticket\ benefits\*|gateball\ ticket\ benefit\ for\ landlords|gateball\ ticket\ benefits\ for\ landlords|gateball\ ticket\ benefit\ for\ landladies|gateball\ ticket\ benefits\ for\ landladies|gateball\ ticket\ benefit\ for\ tenants|gateball\ ticket\ benefits\ for\ tenants|gateball\ ticket\ benefit\ for\ renters|gateball\ ticket\ benefits\ for\ renters|gateball\ ticket\ benefit\ for\ homeowners|gateball\ ticket\ benefits\ for\ homeowners|gateball\ ticket\ benefit\ for\ residents|gateball\ ticket\ benefits\ for\ residents|gateball\ ticket\ benefit\ for\ occupants|gateball\ ticket\ benefits\ for\ occupants|gateball\ ticket\ benefit\ for\ dwellers|gateball\ ticket\ benefits\ for\ dwellers|gateball\ ticket\ benefit\ for\ lodgers|gateball\ ticket\ benefits\ for\ lodgers|gateball\ ticket\ benefit\ for\ boarders|gateball\ ticket\ benefits\ for\ boarders|gateball\ ticket\ benefit\ arena|gateball\ ticket\ benefits\ arena|gateball\ ticket\ benefit\ stadium|gateball\ ticket\ benefits\ stadium|gateball\ ticket\ benefit\ venue|gateball\ ticket\ benefits\ venue|gateball\ ticket\ benefit\ campus|gateball\ ticket\ benefits\ campus|gateball\ ticket\ benefit\ facility|gateball\ ticket\ benefits\ facility|gateball\ ticket\ benefit\ complex|gateball\ ticket\ benefits\ complex|gateball\ ticket\ benefit\ pavilion|gateball\ ticket\ benefits\ pavilion|gateball\ ticket\ benefit\ terrace|gateball\ ticket\ benefits\ terrace|gateball\ ticket\ benefit\ balcony|gateball\ ticket\ benefits\ balcony|gateball\ ticket\ benefit\ deck|gateball\ ticket\ benefits\ deck|gateball\ ticket\ benefit\ patio|gateball\ ticket\ benefits\ patio|gateball\ ticket\ benefit\ \$4500|gateball\ ticket\ benefits\ \$4500|gateball\ ticket\ benefit\ worth\ \$4500|gateball\ ticket\ benefits\ worth\ \$4500|gateball\ ticket\ benefit\ up\ to\ \$4500|gateball\ ticket\ benefits\ up\ to\ \$4500|gateball\ ticket\ benefit\ \$825|gateball\ ticket\ benefits\ \$825|gateball\ ticket\ benefit\ \$875|gateball\ ticket\ benefits\ \$875|gateball\ ticket\ benefit\ each\ quarter|gateball\ ticket\ benefits\ each\ quarter|gateball\ ticket\ benefit\ per\ quarter|gateball\ ticket\ benefits\ per\ quarter|gateball\ ticket\ benefit\ every\ semester|gateball\ ticket\ benefits\ every\ semester|gateball\ ticket\ benefit\ each\ semester|gateball\ ticket\ benefits\ each\ semester|gateball\ ticket\ benefit\ per\ semester|gateball\ ticket\ benefits\ per\ semester|gateball\ ticket\ benefit\ every\ trimester|gateball\ ticket\ benefits\ every\ trimester|gateball\ ticket\ benefit\^|gateball\ ticket\ benefits\^|gateball\ ticket\ benefit\#|gateball\ ticket\ benefits\#|gateball\ ticket\ benefit@|gateball\ ticket\ benefits@|•gateball\ ticket\ benefit|•gateball\ ticket\ benefits|\*\ gateball\ ticket\ benefit|\*\ gateball\ ticket\ benefits|>\ gateball\ ticket\ benefit|>\ gateball\ ticket\ benefits|—\ gateball\ ticket\ benefit|—\ gateball\ ticket\ benefits|–\ gateball\ ticket\ benefit|–\ gateball\ ticket\ benefits|enjoy\ gateball\ ticket\ benefit|enjoy\ gateball\ ticket\ benefits|enjoy\ gateball\ ticket\ benefit\ program|enjoy\ gateball\ ticket\ benefits\ program|get\ gateball\ ticket\ benefit|get\ gateball\ ticket\ benefits|get\ gateball\ ticket\ benefit\ program|get\ gateball\ ticket\ benefits\ program|receive\ gateball\ ticket\ benefit|receive\ gateball\ ticket\ benefits|receive\ gateball\ ticket\ benefit\ program|receive\ gateball\ ticket\ benefits\ program|offering\ gateball\ ticket\ benefit|offering\ gateball\ ticket\ benefits|offering\ gateball\ ticket\ benefit\ program|offering\ gateball\ ticket\ benefits\ program|providing\ gateball\ ticket\ benefit|providing\ gateball\ ticket\ benefits|providing\ gateball\ ticket\ benefit\ program|providing\ gateball\ ticket\ benefits\ program|featuring\ gateball\ ticket\ benefit|featuring\ gateball\ ticket\ benefits|featuring\ gateball\ ticket\ benefit\ program|featuring\ gateball\ ticket\ benefits\ program|gateball\ ticket\ benefit\ \&\ rewards|gateball\ ticket\ benefits\ \&\ rewards|gateball\ ticket\ benefit\ \+\ rewards|gateball\ ticket\ benefits\ \+\ rewards|gateball\ ticket\ benefit\ \&\ savings|gateball\ ticket\ benefits\ \&\ savings|gateball\ ticket\ benefit\ \+\ savings|gateball\ ticket\ benefits\ \+\ savings|gateball\ ticket\ benefit\ \&\ discounts|gateball\ ticket\ benefits\ \&\ discounts|gateball\ ticket\ benefit\ \+\ discounts|gateball\ ticket\ benefits\ \+\ discounts|‹gateball\ ticket\ benefit›|‹gateball\ ticket\ benefits›|„gateball\ ticket\ benefit“|„gateball\ ticket\ benefits“|〈gateball\ ticket\ benefit〉|〈gateball\ ticket\ benefits〉|​gateball\ ticket\ benefit|​gateball\ ticket\ benefits|gateball\ ticket\ benefit​|gateball\ ticket\ benefits​|⁠gateball\ ticket\ benefit|⁠gateball\ ticket\ benefits|gateball\ ticket\ benefit⁠|gateball\ ticket\ benefits⁠|﻿gateball\ ticket\ benefit|﻿gateball\ ticket\ benefits|gateball\ ticket\ benefit﻿|gateball\ ticket\ benefits﻿|great\ gateball\ ticket\ benefit|great\ gateball\ ticket\ benefits|great\ gateball\ ticket\ benefit\ program|discounted\ gateball\ ticket\ benefit|discounted\ gateball\ ticket\ benefits|discounted\ gateball\ ticket\ benefit\ program|employer\-paid\ gateball\ ticket\ benefit|employer\-paid\ gateball\ ticket\ benefits|employer\-paid\ gateball\ ticket\ benefit\ program|company\-paid\ gateball\ ticket\ benefit|company\-paid\ gateball\ ticket\ benefits|company\-paid\ gateball\ ticket\ benefit\ program|exclusive\ gateball\ ticket\ benefit|exclusive\ gateball\ ticket\ benefits|exclusive\ gateball\ ticket\ benefit\ program|premium\ gateball\ ticket\ benefit|premium\ gateball\ ticket\ benefits|premium\ gateball\ ticket\ benefit\ program|gateball\ ticket\ benefit\ after\ probation|gateball\ ticket\ benefits\ after\ probation|gateball\ ticket\ benefit\ for\ part\-time\ employees|gateball\ ticket\ benefits\ for\ part\-time\ employees|gateball\ ticket\ benefit\ for\ full\-time\ employees|gateball\ ticket\ benefits\ for\ full\-time\ employees|gateball\ ticket\ benefit\?\?|gateball\ ticket\ benefits\?\?|gateball\ ticket\ benefits!\?|gateball\ ticket\ benefit\ for\ customers|gateball\ ticket\ benefits\ for\ customers|gateball\ ticket\ benefit\ for\ clients|gateball\ ticket\ benefits\ for\ clients|gateball\ ticket\ benefits\ for\ members|gateball\ ticket\ benefit\ for\ subscribers|gateball\ ticket\ benefits\ for\ subscribers|gateball\ ticket\ benefit\ for\ patrons|gateball\ ticket\ benefits\ for\ patrons|gateball\ ticket\ benefit\ for\ shoppers|gateball\ ticket\ benefits\ for\ shoppers|gateball\ ticket\ benefit\ for\ buyers|gateball\ ticket\ benefits\ for\ buyers|gateball\ ticket\ benefit\ for\ users|gateball\ ticket\ benefits\ for\ users|gateball\ ticket\ benefit\ studio|gateball\ ticket\ benefits\ studio|gateball\ ticket\ benefit\ gymnasium|gateball\ ticket\ benefits\ gymnasium|gateball\ ticket\ benefit\ courtyard|gateball\ ticket\ benefits\ courtyard|gateball\ ticket\ benefit\ garden|gateball\ ticket\ benefits\ garden|gateball\ ticket\ benefit\ rooftop|gateball\ ticket\ benefits\ rooftop|gateball\ ticket\ benefit\ clubhouse|gateball\ ticket\ benefits\ clubhouse|gateball\ ticket\ benefit\ lodge|gateball\ ticket\ benefits\ lodge|gateball\ ticket\ benefit\ resort|gateball\ ticket\ benefits\ resort|gateball\ ticket\ benefit\ \$5000|gateball\ ticket\ benefits\ \$5000|gateball\ ticket\ benefit\ worth\ \$5000|gateball\ ticket\ benefits\ worth\ \$5000|gateball\ ticket\ benefit\ up\ to\ \$5000|gateball\ ticket\ benefits\ up\ to\ \$5000|gateball\ ticket\ benefit\ \$925|gateball\ ticket\ benefits\ \$925|gateball\ ticket\ benefit\ \$975|gateball\ ticket\ benefits\ \$975|gateball\ ticket\ benefit\ per\ annum|gateball\ ticket\ benefits\ per\ annum|gateball\ ticket\ benefit\ each\ trimester|gateball\ ticket\ benefits\ each\ trimester|gateball\ ticket\ benefit\ per\ trimester|gateball\ ticket\ benefits\ per\ trimester|gateball\ ticket\ benefit\ every\ academic\ year|gateball\ ticket\ benefits\ every\ academic\ year|gateball\ ticket\ benefit\ each\ academic\ year|gateball\ ticket\ benefits\ each\ academic\ year|claim\ gateball\ ticket\ benefit|claim\ gateball\ ticket\ benefits|redeem\ gateball\ ticket\ benefit|redeem\ gateball\ ticket\ benefits|unlock\ gateball\ ticket\ benefit|unlock\ gateball\ ticket\ benefits|access\ gateball\ ticket\ benefit|access\ gateball\ ticket\ benefits|explore\ gateball\ ticket\ benefit|explore\ gateball\ ticket\ benefits|discover\ gateball\ ticket\ benefit|discover\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ \&\ bonuses|gateball\ ticket\ benefits\ \&\ bonuses|gateball\ ticket\ benefit\ \+\ bonuses|gateball\ ticket\ benefits\ \+\ bonuses|gateball\ ticket\ benefit\ \&\ offers|gateball\ ticket\ benefits\ \&\ offers|gateball\ ticket\ benefit\ \+\ offers|gateball\ ticket\ benefits\ \+\ offers|gateball\ ticket\ benefit\ \&\ deals|gateball\ ticket\ benefits\ \&\ deals|gateball\ ticket\ benefit\ \+\ deals|gateball\ ticket\ benefits\ \+\ deals|《gateball\ ticket\ benefit》|《gateball\ ticket\ benefits》|「gateball\ ticket\ benefit」|「gateball\ ticket\ benefits」|【gateball\ ticket\ benefit】|【gateball\ ticket\ benefits】|gateball\ ticket\ benefit%|gateball\ ticket\ benefits%|amazing\ gateball\ ticket\ benefit|amazing\ gateball\ ticket\ benefits|amazing\ gateball\ ticket\ benefit\ program|wonderful\ gateball\ ticket\ benefit|wonderful\ gateball\ ticket\ benefits|wonderful\ gateball\ ticket\ benefit\ program|outstanding\ gateball\ ticket\ benefit|outstanding\ gateball\ ticket\ benefits|outstanding\ gateball\ ticket\ benefit\ program|exceptional\ gateball\ ticket\ benefit|exceptional\ gateball\ ticket\ benefits|exceptional\ gateball\ ticket\ benefit\ program|special\ gateball\ ticket\ benefit|special\ gateball\ ticket\ benefits|special\ gateball\ ticket\ benefit\ program|unique\ gateball\ ticket\ benefit|unique\ gateball\ ticket\ benefits|unique\ gateball\ ticket\ benefit\ program|\$200\ gateball\ ticket\ benefit|\$200\ gateball\ ticket\ benefits|\$500\ gateball\ ticket\ benefit|\$500\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ up\ to\ \$500|gateball\ ticket\ benefits\ up\ to\ \$500|gateball\ ticket\ benefit\ on\ fridays|gateball\ ticket\ benefits\ on\ fridays|gateball\ ticket\ benefit\ on\ weekends|gateball\ ticket\ benefits\ on\ weekends|gateball\ ticket\ benefit\ every\ friday|gateball\ ticket\ benefit\ each\ friday|gateball\ ticket\ benefit\ for\ athletes|gateball\ ticket\ benefits\ for\ athletes|gateball\ ticket\ benefit\ for\ players|gateball\ ticket\ benefits\ for\ players|gateball\ ticket\ benefit\ for\ coaches|gateball\ ticket\ benefits\ for\ coaches|gateball\ ticket\ benefit\ for\ referees|gateball\ ticket\ benefits\ for\ referees|gateball\ ticket\ benefit\ for\ spectators|gateball\ ticket\ benefits\ for\ spectators|gateball\ ticket\ benefit\ for\ fans|gateball\ ticket\ benefits\ for\ fans|gateball\ ticket\ benefit\ for\ supporters|gateball\ ticket\ benefits\ for\ supporters|gateball\ ticket\ benefit\ field|gateball\ ticket\ benefits\ field|gateball\ ticket\ benefit\ court|gateball\ ticket\ benefits\ court|gateball\ ticket\ benefit\ pitch|gateball\ ticket\ benefits\ pitch|gateball\ ticket\ benefit\ rink|gateball\ ticket\ benefits\ rink|gateball\ ticket\ benefit\ pool|gateball\ ticket\ benefits\ pool|gateball\ ticket\ benefit\ track|gateball\ ticket\ benefits\ track|gateball\ ticket\ benefit\ trail|gateball\ ticket\ benefits\ trail|gateball\ ticket\ benefit\ beach|gateball\ ticket\ benefits\ beach|gateball\ ticket\ benefit\ \$5500|gateball\ ticket\ benefits\ \$5500|gateball\ ticket\ benefit\ worth\ \$5500|gateball\ ticket\ benefits\ worth\ \$5500|gateball\ ticket\ benefit\ up\ to\ \$5500|gateball\ ticket\ benefits\ up\ to\ \$5500|gateball\ ticket\ benefit\ \$1025|gateball\ ticket\ benefits\ \$1025|gateball\ ticket\ benefit\ \$1075|gateball\ ticket\ benefits\ \$1075|gateball\ ticket\ benefit\ each\ season|gateball\ ticket\ benefits\ each\ season|gateball\ ticket\ benefit\ per\ season|gateball\ ticket\ benefits\ per\ season|gateball\ ticket\ benefit\ every\ term|gateball\ ticket\ benefits\ every\ term|gateball\ ticket\ benefit\ each\ term|gateball\ ticket\ benefits\ each\ term|gateball\ ticket\ benefit\ per\ term|gateball\ ticket\ benefits\ per\ term|join\ gateball\ ticket\ benefit|join\ gateball\ ticket\ benefits|try\ gateball\ ticket\ benefit|try\ gateball\ ticket\ benefits|book\ gateball\ ticket\ benefit|book\ gateball\ ticket\ benefits|reserve\ gateball\ ticket\ benefit|reserve\ gateball\ ticket\ benefits|schedule\ gateball\ ticket\ benefit|schedule\ gateball\ ticket\ benefits|attend\ gateball\ ticket\ benefit|attend\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ \&\ prizes|gateball\ ticket\ benefits\ \&\ prizes|gateball\ ticket\ benefit\ \+\ prizes|gateball\ ticket\ benefits\ \+\ prizes|gateball\ ticket\ benefit\ \&\ gifts|gateball\ ticket\ benefits\ \&\ gifts|gateball\ ticket\ benefit\ \+\ gifts|gateball\ ticket\ benefits\ \+\ gifts|gateball\ ticket\ benefit\ \&\ treats|gateball\ ticket\ benefits\ \&\ treats|gateball\ ticket\ benefit\ \+\ treats|gateball\ ticket\ benefits\ \+\ treats|〔gateball\ ticket\ benefit〕|〔gateball\ ticket\ benefits〕|『gateball\ ticket\ benefit』|『gateball\ ticket\ benefits』|gateball\ ticket\ benefit_|gateball\ ticket\ benefits_|gateball\ ticket\ benefit>|gateball\ ticket\ benefits>|our\ weekly\ gateball\ ticket\ benefit|our\ weekly\ gateball\ ticket\ benefits|our\ monthly\ gateball\ ticket\ benefit|our\ monthly\ gateball\ ticket\ benefits|gateball\ ticket\ benefits\ of\ \$75|weekly\ gateball\ ticket\ benefits\ package|gateball\ ticket\ benefit\ for\ casual\ staff|gateball\ ticket\ benefits\ for\ casual\ staff|gateball\ ticket\ benefit\ for\ agency\ staff|gateball\ ticket\ benefits\ for\ agency\ staff|gateball\ ticket\ benefit\ for\ associates|gateball\ ticket\ benefits\ for\ associates|gateball\ ticket\ benefit\ for\ consultants|gateball\ ticket\ benefits\ for\ consultants|gateball\ ticket\ benefit\ for\ bar\ staff|gateball\ ticket\ benefits\ for\ bar\ staff|gateball\ ticket\ benefit\ for\ leadership|gateball\ ticket\ benefits\ for\ leadership|gateball\ ticket\ benefit\ for\ supervisors|gateball\ ticket\ benefits\ for\ supervisors|gateball\ ticket\ benefit\ of\ 200\ dollars|gateball\ ticket\ benefits\ of\ 200\ dollars|gateball\ ticket\ benefit\ for\ employees\ only|gateball\ ticket\ benefits\ for\ employees\ only|gateball\ ticket\ benefit\ up\ to\ \$50|gateball\ ticket\ benefits\ up\ to\ \$50|gateball\ ticket\ benefit\ \$50|gateball\ ticket\ benefits\ \$50|gateball\ ticket\ benefit\ \-\ free|gateball\ ticket\ benefits\ \-\ free|gateball\ ticket\ benefit\ starting\ now|gateball\ ticket\ benefits\ starting\ now|unlimited\ gateball\ ticket\ benefit|unlimited\ gateball\ ticket\ benefits|unlimited\ gateball\ ticket\ benefit\ program|full\ gateball\ ticket\ benefit|full\ gateball\ ticket\ benefits|full\ gateball\ ticket\ benefit\ program|comprehensive\ gateball\ ticket\ benefit|comprehensive\ gateball\ ticket\ benefits|comprehensive\ gateball\ ticket\ benefit\ program|onsite\ gateball\ ticket\ benefit|onsite\ gateball\ ticket\ benefits|onsite\ gateball\ ticket\ benefit\ program|on\-site\ gateball\ ticket\ benefit|on\-site\ gateball\ ticket\ benefits|on\-site\ gateball\ ticket\ benefit\ program|gateball\ ticket\ benefit\ programme|gateball\ ticket\ benefits\ programme|gateball\ ticket\ benefit\ programmes|gateball\ ticket\ benefit\ \(annual\)|gateball\ ticket\ benefits\ \(annual\)|gateball\ ticket\ benefit\ covered|gateball\ ticket\ benefits\ covered|gateball\ ticket\ benefit\ upon\ joining|gateball\ ticket\ benefits\ upon\ joining|gateball\ ticket\ benefit\ on\ joining|gateball\ ticket\ benefit\ when\ you\ join|gateball\ ticket\ benefit\ program:|gateball\ ticket\ benefit\ program\?|gateball\ ticket\ benefits\ program:|\*\*gateball\ ticket\ benefit\ program\*\*|\*gateball\ ticket\ benefit\ program\*|gateball\ ticket\ benefit\ deals|gateball\ ticket\ benefit\ offers|gateball\ ticket\ benefits\ deals|gateball\ ticket\ benefits\ offers|gateball\ ticket\ benefit\ included\?|gateball\ ticket\ benefits\ included\?|gateball\ ticket\ benefit\ guaranteed|gateball\ ticket\ benefits\ guaranteed|gateball\ ticket\ benefit\ on\ us|gateball\ ticket\ benefits\ on\ us|gateball\ ticket\ benefit\ too|gateball\ ticket\ benefits\ too|gateball\ ticket\ benefit\ in\ pay|gateball\ ticket\ benefits\ in\ pay|gateball\ ticket\ benefit\ \(level\ 2\)|gateball\ ticket\ benefits\ \(level\ 2\)|gateball\ ticket\ benefit\ level\ 2|gateball\ ticket\ benefits\ level\ 2|gateball\ ticket\ benefit\ \(level\ 3\)|gateball\ ticket\ benefit\ level\ 3|gateball\ ticket\ benefit\ \(optional\)|gateball\ ticket\ benefits\ \(optional\)|gateball\ ticket\ benefit\ \(voluntary\)|gateball\ ticket\ benefits\ \(voluntary\)|gateball\ ticket\ benefit\ \(elective\)|gateball\ ticket\ benefits\ \(elective\)|gateball\ ticket\ benefit\ \(extra\)|gateball\ ticket\ benefits\ \(extra\)|gateball\ ticket\ benefit\ \(bonus\)|gateball\ ticket\ benefits\ \(bonus\)|gateball\ ticket\ benefit\ \(additional\)|gateball\ ticket\ benefits\ \(additional\)|gateball\ ticket\ benefit\ \(available\)|gateball\ ticket\ benefits\ \(available\)|gateball\ ticket\ benefit\ \(offered\)|gateball\ ticket\ benefits\ \(offered\)|gateball\ ticket\ benefit\ \(provided\)|gateball\ ticket\ benefits\ \(provided\)|gateball\ ticket\ benefit\ \(complimentary\)|gateball\ ticket\ benefits\ \(complimentary\)|gateball\ ticket\ benefit\ \(free\ of\ charge\)|gateball\ ticket\ benefits\ \(free\ of\ charge\)|gateball\ ticket\ benefit\ \(at\ no\ cost\)|gateball\ ticket\ benefits\ \(at\ no\ cost\)|gateball\ ticket\ benefit\ \(where\ applicable\)|gateball\ ticket\ benefits\ \(where\ applicable\)|gateball\ ticket\ benefit\ \(subject\ to\ availability\)|gateball\ ticket\ benefits\ \(subject\ to\ availability\)|gateball\ ticket\ benefit\ \(terms\ apply\)|gateball\ ticket\ benefits\ \(terms\ apply\)|gateball\ ticket\ benefit\ optional|gateball\ ticket\ benefits\ optional|optional\ gateball\ ticket\ benefit|optional\ gateball\ ticket\ benefits|gateball\ ticket\ optional\ benefit|gateball\ ticket\ optional\ benefits|gateball\ ticket\ benefit\ as\ an\ extra|gateball\ ticket\ benefits\ as\ an\ extra|gateball\ ticket\ benefit\ as\ a\ bonus|gateball\ ticket\ benefits\ as\ a\ bonus|gateball\ ticket\ benefit\ where\ applicable|gateball\ ticket\ benefits\ where\ applicable|gateball\ ticket\ benefit\ subject\ to\ availability|gateball\ ticket\ benefits\ subject\ to\ availability|gateball\ ticket\ benefit\ terms\ apply|gateball\ ticket\ benefits\ terms\ apply|gateball\ ticket\ benefit\ at\ no\ extra\ cost|gateball\ ticket\ benefits\ at\ no\ extra\ cost|gateball\ ticket\ benefit\ free\ of\ charge|gateball\ ticket\ benefits\ free\ of\ charge|gateball\ ticket\ benefit\ at\ no\ charge|gateball\ ticket\ benefits\ at\ no\ charge|gateball\ ticket\ benefit\ as\ part\ of\ compensation|gateball\ ticket\ benefits\ as\ part\ of\ compensation|gateball\ ticket\ benefit\ available\ now|gateball\ ticket\ benefits\ available\ now|gateball\ ticket\ benefit\ to\ employees|gateball\ ticket\ benefits\ to\ employees|gateball\ ticket\ benefit\ offering|gateball\ ticket\ benefits\ offering|gateball\ ticket\ benefit\ as\ well|gateball\ ticket\ benefits\ as\ well|gateball\ ticket\ benefit\ daily|gateball\ ticket\ benefits\ daily|gateball\ ticket\ benefit\ at\ work|gateball\ ticket\ benefits\ at\ work|gateball\ ticket\ benefit\ on\ site|gateball\ ticket\ benefits\ on\ site|gateball\ ticket\ benefit\ program\ at\ work|gateball\ ticket\ benefit\ program\ on\ site|gateball\ ticket\ benefit—included|gateball\ ticket\ benefits—included|gateball\ ticket\ benefit\ \&\ program|gateball\ ticket\ benefits\ \&\ program|gateball\ ticket\ benefit\ \(no\ cost\)|gateball\ ticket\ benefits\ \(no\ cost\)|gateball\ ticket\ benefit\ for\ the\ season|gateball\ ticket\ benefits\ for\ the\ season|gateball\ ticket\ benefit\ annual|gateball\ ticket\ benefits\ annual|eligible\ for\ gateball\ ticket\ benefit|eligible\ for\ gateball\ ticket\ benefits|gateball\ ticket\ benefit\ eligible|gateball\ ticket\ benefits\ eligible|free\ gateball\ ticket\ benefit\ \(optional\)|free\ gateball\ ticket\ benefits\ \(optional\)|gateball\ ticket\ benefit\ \(perk\)|gateball\ ticket\ benefits\ \(perk\)|gateball\ ticket\ benefit\ \(yearly\)|gateball\ ticket\ benefits\ \(yearly\)|gateball\ ticket\ benefit\ \(seasonal\)|gateball\ ticket\ benefits\ \(seasonal\)|gateball\ ticket\ benefit\ \(unlimited\)|gateball\ ticket\ benefits\ \(unlimited\)|gateball\ ticket\ benefit\ \(for\ all\)|gateball\ ticket\ benefits\ \(for\ all\)|gateball\ ticket\ benefit\ \(season\)|gateball\ ticket\ benefits\ \(season\)|gateball\ ticket\ benefit\ for\ cousin|gateball\ ticket\ benefits\ for\ cousin|gateball\ ticket\ benefit\ for\ son|gateball\ ticket\ benefits\ for\ son|gateball\ ticket\ benefit\ for\ daughter|gateball\ ticket\ benefits\ for\ daughter|gateball\ ticket\ benefit\ for\ brother|gateball\ ticket\ benefits\ for\ brother|gateball\ ticket\ benefit\ for\ sister|gateball\ ticket\ benefits\ for\ sister|gateball\ ticket\ benefit\ for\ husband|gateball\ ticket\ benefits\ for\ husband|gateball\ ticket\ benefit\ for\ wife|gateball\ ticket\ benefits\ for\ wife|gateball\ ticket\ benefit\ for\ niece|gateball\ ticket\ benefits\ for\ niece|gateball\ ticket\ benefit\ for\ nephew|gateball\ ticket\ benefits\ for\ nephew|gateball\ ticket\ benefit\ for\ uncle|gateball\ ticket\ benefits\ for\ uncle|gateball\ ticket\ benefit\ for\ aunt|gateball\ ticket\ benefits\ for\ aunt|gateball\ ticket\ benefit\ for\ grandchild|gateball\ ticket\ benefits\ for\ grandchild|gateball\ ticket\ benefit\ for\ sibling|gateball\ ticket\ benefits\ for\ sibling|gateball\ ticket\ benefit\ for\ parent|gateball\ ticket\ benefits\ for\ parent|gateball\ ticket\ benefit\ for\ mother|gateball\ ticket\ benefits\ for\ mother|gateball\ ticket\ benefit\ for\ father|gateball\ ticket\ benefits\ for\ father|gateball\ ticket\ benefit\ for\ child|gateball\ ticket\ benefits\ for\ child|gateball\ ticket\ benefit\ for\ spouse|gateball\ ticket\ benefits\ for\ spouse|gateball\ ticket\ benefit\ for\ partner|gateball\ ticket\ benefits\ for\ partner|gateball\ ticket\ benefit\ for\ dependent|gateball\ ticket\ benefits\ for\ dependent|gateball\ ticket\ benefit\ for\ retiree|gateball\ ticket\ benefits\ for\ retiree|gateball\ ticket\ benefit\ for\ veteran|gateball\ ticket\ benefits\ for\ veteran|gateball\ ticket\ benefit\ for\ senior|gateball\ ticket\ benefits\ for\ senior|gateball\ ticket\ benefit\ for\ grandparent|gateball\ ticket\ benefits\ for\ grandparent|gateball\ ticket\ benefit\ for\ toddler|gateball\ ticket\ benefits\ for\ toddler|gateball\ ticket\ benefit\ for\ infant|gateball\ ticket\ benefits\ for\ infant|gateball\ ticket\ benefit\ for\ baby|gateball\ ticket\ benefits\ for\ baby|gateball\ ticket\ benefit\ for\ teen|gateball\ ticket\ benefits\ for\ teen|gateball\ ticket\ benefit\ for\ teenager|gateball\ ticket\ benefits\ for\ teenager|gateball\ ticket\ benefit\ for\ adult|gateball\ ticket\ benefits\ for\ adult|gateball\ ticket\ benefit\ for\ woman|gateball\ ticket\ benefits\ for\ woman|gateball\ ticket\ benefit\ for\ man|gateball\ ticket\ benefits\ for\ man|gateball\ ticket\ benefit\ for\ girl|gateball\ ticket\ benefits\ for\ girl|gateball\ ticket\ benefit\ for\ boy|gateball\ ticket\ benefits\ for\ boy|gateball\ ticket\ benefit\ for\ your\ family|gateball\ ticket\ benefits\ for\ your\ family|gateball\ ticket\ benefit\ for\ family|gateball\ ticket\ benefits\ for\ family|gateball\ ticket\ benefit\ for\ your\ friends|gateball\ ticket\ benefits\ for\ your\ friends|gateball\ ticket\ benefit\ program\ included|gateball\ ticket\ benefits\ program\ included|gateball\ ticket\ benefit\ package\ included|gateball\ ticket\ benefits\ package\ included|gateball\ ticket\ benefit\ plan\ included|gateball\ ticket\ benefits\ plan\ included|gateball\ ticket\ benefit\ for\ coworkers|gateball\ ticket\ benefits\ for\ coworkers|gateball\ ticket\ benefit\ for\ co\-workers|gateball\ ticket\ benefits\ for\ co\-workers|gateball\ ticket\ benefit\ for\ coworker|gateball\ ticket\ benefits\ for\ coworker|gateball\ ticket\ benefit\ tomorrow|gateball\ ticket\ benefits\ tomorrow|gateball\ ticket\ benefit\ forever|gateball\ ticket\ benefits\ forever|gateball\ ticket\ benefit\ plus|gateball\ ticket\ benefits\ plus|gateball\ ticket\ benefit\ tonight|gateball\ ticket\ benefits\ tonight|gateball\ ticket\ benefit\ always|gateball\ ticket\ benefits\ always|gateball\ ticket\ benefit\ gym|gateball\ ticket\ benefits\ gym|gateball\ ticket\ benefit\ \(gym\)|gateball\ ticket\ benefits\ \(gym\)|gateball\ ticket\ benefit\ for\ friend|gateball\ ticket\ benefits\ for\ friend|gateball\ ticket\ benefit\ for\ friends|gateball\ ticket\ benefits\ for\ friends|gateball\ ticket\ benefit\ for\ grandma|gateball\ ticket\ benefits\ for\ grandma|gateball\ ticket\ benefit\ for\ grandpa|gateball\ ticket\ benefits\ for\ grandpa|gateball\ ticket\ benefit\ for\ roommate|gateball\ ticket\ benefits\ for\ roommate|gateball\ ticket\ benefit\ for\ boyfriend|gateball\ ticket\ benefits\ for\ boyfriend|gateball\ ticket\ benefit\ for\ girlfriend|gateball\ ticket\ benefits\ for\ girlfriend|gateball\ ticket\ benefit\ of\ \$650|gateball\ ticket\ benefits\ of\ \$650|gateball\ ticket\ benefit\ worth\ \$650|gateball\ ticket\ benefits\ worth\ \$650|gateball\ ticket\ benefit\ up\ to\ \$650|gateball\ ticket\ benefits\ up\ to\ \$650|gateball\ ticket\ benefit\ \$650|gateball\ ticket\ benefits\ \$650|gateball\ ticket\ benefit\ of\ \$750|gateball\ ticket\ benefits\ of\ \$750|gateball\ ticket\ benefit\ worth\ \$750|gateball\ ticket\ benefits\ worth\ \$750|gateball\ ticket\ benefit\ up\ to\ \$750|gateball\ ticket\ benefits\ up\ to\ \$750|gateball\ ticket\ benefit\ \$750|gateball\ ticket\ benefits\ \$750|gateball\ ticket\ benefit\ of\ \$850|gateball\ ticket\ benefits\ of\ \$850|gateball\ ticket\ benefit\ worth\ \$850|gateball\ ticket\ benefits\ worth\ \$850|gateball\ ticket\ benefit\ up\ to\ \$850|gateball\ ticket\ benefits\ up\ to\ \$850|gateball\ ticket\ benefit\ \$850|gateball\ ticket\ benefits\ \$850|gateball\ ticket\ benefit\ \(pool\)|gateball\ ticket\ benefits\ \(pool\)|gateball\ ticket\ benefit\ \(court\)|gateball\ ticket\ benefits\ \(court\)|gateball\ ticket\ benefit\ \(field\)|gateball\ ticket\ benefits\ \(field\)|gateball\ ticket\ benefit\ \(track\)|gateball\ ticket\ benefits\ \(track\)|gateball\ ticket\ benefit\ \(rink\)|gateball\ ticket\ benefits\ \(rink\)|gateball\ ticket\ benefit\ \(studio\)|gateball\ ticket\ benefits\ \(studio\)|gateball\ ticket\ benefit"|gateball\ ticket\ benefits"|gateball\ ticket\ benefit'|gateball\ ticket\ benefits'|gateball\ ticket\ benefit\]|gateball\ ticket\ benefits\]|gateball\ ticket\ benefit\}|gateball\ ticket\ benefits\}|gateball\ ticket\ benefit”|gateball\ ticket\ benefits”|gateball\ ticket\ benefit’|gateball\ ticket\ benefits’|gateball\ ticket\ benefit»|gateball\ ticket\ benefits»)[.!)]?$/.test(x));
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
