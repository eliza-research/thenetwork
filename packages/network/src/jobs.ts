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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kanjam\ pass\ benefit|kanjam\ pass\ benefit\ program|kanjam\ pass\ provided\ benefit|kanjam\ pass\ allowance\ benefit|kanjam\ pass\ stipend\ benefit|kanjam\ pass\ coverage\ benefit|kanjam\ pass\ perk\ benefit\ program|kanjam\ pass\ access\ benefit\ program|kanjam\ pass\ benefit\ provided|employee\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\ program\ provided|kanjam\ pass\ benefits|kanjam\ pass\ benefit\ included|kanjam\ pass\ benefit\ package|includes\ kanjam\ pass\ benefit|free\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\-program|kanjam\-pass\ benefit\-program|kanjam\ pass\ benefit\ plan|kanjam\ pass\ benefit\ offered|kanjam\ pass\ benefits\ program|kanjam\ pass\-benefit|kanjam\-pass\ benefit|kanjam\-pass\-benefit|kanjam\ pass\-benefit\ program|kanjam\ pass\ benefits\ package|employee\ kanjam\ pass\ benefits|kanjam\ pass\ benefits\ included|kanjam\-pass\ benefits|kanjam\ pass\ benefits\ plan|kanjam\ pass\ benefits\ offered|includes\ kanjam\ pass\ benefits|free\ kanjam\ pass\ benefits|a\ kanjam\ pass\ benefit|the\ kanjam\ pass\ benefit|\(kanjam\ pass\ benefit\)|kanjam\ pass\ benefit\?|kanjam\ pass\ benefit:|kanjam\ pass\ benefits\ program\ provided|kanjam–pass\ benefit|a\ kanjam\ pass\ benefits|the\ kanjam\ pass\ benefits|free\ kanjam\ pass\ benefits\ program|includes\ kanjam\ pass\ benefit\ program|free\ kanjam\ pass\ benefit\ program|kanjam\ pass\ benefit\ available|kanjam\ pass\ benefits\ available|employee\ kanjam\ pass\ benefits\ program|our\ kanjam\ pass\ benefit|with\ kanjam\ pass\ benefit|kanjam\ pass–benefit|kanjam\ pass\ benefit\ for\ employees|kanjam\ pass\ benefits\ for\ employees|kanjam\ pass\ benefit\ for\ all\ employees|kanjam\ pass\ benefits\ for\ all\ employees|kanjam\ pass\ benefit\ for\ staff|kanjam\ pass\ benefits\ for\ staff|kanjam\ pass\ benefit\ for\ all\ staff|kanjam\ pass\ benefits\ for\ all\ staff|kanjam—pass\ benefit|kanjam\ pass—benefit|kanjam—pass\ benefits|kanjam\ pass—benefits|kanjam–pass\ benefits|kanjam\ pass–benefits|kanjam\ pass\-benefits|kanjam\-pass\-benefits|kanjam\ pass\-benefits\ program|kanjam\-pass\ benefits\ program|kanjam\-pass\ benefit\ program|kanjam\-pass\ benefit\ plan|kanjam\-pass\ benefits\ plan|kanjam\ pass\ benefit\ programs|kanjam\ pass\ benefits\ programs|kanjam\ pass\ benefits\-program|kanjam–pass\ benefit\ program|kanjam—pass\ benefit\ program|a\ kanjam\ pass\ benefit\ program|the\ kanjam\ pass\ benefit\ program|a\ kanjam\ pass\ benefits\ program|kanjam–pass–benefit|kanjam–pass–benefits|kanjam—pass—benefit|kanjam\ pass\ benefit\ for\ team|kanjam\ pass\ benefits\ for\ team|kanjam\ pass\ benefit\ for\ the\ team|kanjam\ pass\ benefits\ for\ the\ team|including\ kanjam\ pass\ benefit|including\ kanjam\ pass\ benefits|includes\ a\ kanjam\ pass\ benefit|includes\ the\ kanjam\ pass\ benefit|including\ a\ kanjam\ pass\ benefit|including\ the\ kanjam\ pass\ benefit|your\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\ packages|kanjam\ pass\ benefit\ plans|kanjam\ pass\ benefits\ packages|kanjam\ pass\ benefits\ plans|kanjam\ pass\ benefit\ for\ everyone|kanjam\ pass\ benefits\ for\ everyone|kanjam\ pass\ benefit\ for\ members|kanjam\ pass\ benefit\ for\ workers|kanjam—pass—benefits|kanjam\ pass\ benefit\ for\ team\ members|kanjam\ pass\ benefits\ for\ team\ members|kanjam\ pass\ benefit\ for\ the\ team\ members|kanjam\ pass\ benefit\ for\ all\ team\ members|kanjam\ pass\ benefit\ for\ colleagues|kanjam\ pass\ benefits\ for\ colleagues|kanjam\ pass\ benefit\ for\ teammates|kanjam\ pass\ benefits\ for\ teammates|kanjam\ pass\ benefits\ for\ workers|kanjam\ pass\ benefit\ for\ all\ workers|kanjam\ pass\ benefit\ for\ personnel|kanjam\ pass\ benefits\ for\ personnel|kanjam\ pass\ benefits\ for\ all\ workers|kanjam\ pass\ benefit\ for\ all\ colleagues|kanjam\ pass\ benefits\ for\ all\ colleagues|kanjam\ pass\ benefit\ for\ all\ teammates|kanjam\ pass\ benefits\ for\ all\ teammates|kanjam\ pass\ benefit\ for\ all\ personnel|kanjam\ pass\ benefits\ for\ all\ personnel|kanjam\ pass\ benefits\ for\ all\ members|kanjam\ pass\ benefit\ for\ all\ members|kanjam\ pass\ benefit\ program\ for\ employees|kanjam\ pass\ benefits\ program\ for\ employees|kanjam\ pass\ benefit\ plan\ for\ staff|kanjam\ pass\ benefits\ plan\ for\ staff|kanjam\ pass\ benefit\ program\ for\ staff|kanjam\ pass\ benefit\ plan\ for\ employees|kanjam\ pass\ benefits\ program\ for\ staff|kanjam\ pass\ benefits\ plan\ for\ employees|kanjam\ pass\ benefit\ for\ our\ staff|kanjam\ pass\ benefits\ for\ our\ staff|kanjam\ pass\ benefit\ for\ our\ team|kanjam\ pass\ benefits\ for\ our\ team|kanjam\ pass\ benefit\ for\ our\ employees|employee\ kanjam\ pass\ benefit\ program|employee\ kanjam\ pass\ benefit\ plan|employees\ kanjam\ pass\ benefit\ program|staff\ kanjam\ pass\ benefit\ program|monthly\ kanjam\ pass\ benefit|monthly\ kanjam\ pass\ benefits|monthly\ kanjam\ pass\ benefit\ program|monthly\ kanjam\ pass\ benefits\ program|monthly\ kanjam\ pass\ benefit\ plan|monthly\ kanjam\ pass\ benefits\ plan|free\ kanjam\ pass\ benefit\ plan|free\ kanjam\ pass\ benefits\ plan|kanjam\ pass\ benefit\ plan\ provided|kanjam\ pass\ benefits\ plan\ provided|kanjam\ pass\ benefit\ package\ provided|our\ kanjam\ pass\ benefits|kanjam\-pass\ benefit\ for\ staff|kanjam\-pass\ benefits\ for\ staff|kanjam\-pass\ benefit\ for\ employees|kanjam\-pass\ benefit\ for\ team|kanjam\-pass\ benefit\ for\ all\ employees|kanjam\-pass\ benefit\ for\ all\ staff|kanjam\ pass\ benefit\ for\ contractors|kanjam\ pass\ benefits\ for\ contractors|kanjam\ pass\ benefit\ scheme|kanjam\ pass\ benefits\ scheme|a\ kanjam\-pass\-benefit|a\ kanjam\-pass\ benefit|a\ kanjam\ pass\-benefit|the\ kanjam\-pass\-benefit|the\ kanjam\-pass\ benefits|the\ kanjam\ pass\-benefits|the\ kanjam\-pass\-benefits|kanjam\-pass\ benefits\ programs|kanjam\-pass\-benefits\ programs|kanjam\ pass\-benefits\ programs|annual\ kanjam\ pass\ benefit|annual\ kanjam\ pass\ benefits|annual\ kanjam\ pass\ benefit\ program|annual\ kanjam\ pass\ benefit\ plan|kanjam\ pass\ benefit\ for\ interns|kanjam\ pass\ benefits\ for\ interns|kanjam\ pass\ benefit\ program\ for\ interns|generous\ kanjam\ pass\ benefit|generous\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ for\ you|kanjam\ pass\ benefits\ for\ you|with\ a\ kanjam\ pass\ benefit|with\ a\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ program\ for\ team|kanjam\ pass\ benefits\ program\ for\ team|kanjam\ pass\ benefit\ plan\ for\ team|kanjam\ pass\ benefits\ plan\ for\ team|kanjam\ pass\ benefit\ program\ for\ the\ team|kanjam\ pass\ benefit\ plan\ for\ the\ team|kanjam\ pass\ benefit\ program\ for\ our\ team|kanjam\ pass\ benefit\ plan\ for\ our\ team|kanjam\ pass\ benefit\ package\ for\ team|kanjam\ pass\ benefits\ package\ for\ team|kanjam\ pass\ benefit\ programs\ for\ team|kanjam\ pass\ benefit\ plans\ for\ team|kanjam\ pass\ benefit\ for\ new\ hires|kanjam\ pass\ benefits\ for\ new\ hires|kanjam\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kanjam\ pass\ benefit|quarterly\ kanjam\ pass\ benefits|quarterly\ kanjam\ pass\ benefit\ program|quarterly\ kanjam\ pass\ benefit\ plan|kanjam\ passs\ benefit|kanjam\ passs\ benefits|kanjam\ pass\ benefit\ monthly|kanjam\ pass\ benefits\ monthly|wellness\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\.\.\.|kanjam\ pass\ benefit\ program\ for\ all\ employees|kanjam\ pass\ benefit\ plan\ for\ all\ staff|kanjam\ pass\ benefit\ package\ for\ employees|kanjam\ pass\ benefit\ program\ for\ contractors|kanjam\ pass\ benefit\ scheme\ for\ employees|kanjam\ pass\ benefit\ available\ for\ employees|kanjam\ pass\ benefit\ included\ for\ staff|kanjam\ pass\ benefit\ stipend|kanjam\ pass\ benefit\ of\ \$100|kanjam\ pass\ benefits\ program\ for\ all\ employees|kanjam\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kanjam\ pass\ benefit|free\ monthly\ kanjam\ pass\ benefits|monthly\ free\ kanjam\ pass\ benefit|free\ weekly\ kanjam\ pass\ benefit|free\ annual\ kanjam\ pass\ benefit|free\ quarterly\ kanjam\ pass\ benefit|weekly\ kanjam\ pass\ benefit|weekly\ kanjam\ pass\ benefits|daily\ kanjam\ pass\ benefit|daily\ kanjam\ pass\ benefits|generous\ kanjam\ pass\ benefit\ program|generous\ kanjam\ pass\ benefits\ program|generous\ kanjam\ pass\ benefit\ plan|generous\ kanjam\ pass\ benefit\ package|monthly\ kanjam\ pass\ benefit\ package|monthly\ kanjam\ pass\ benefits\ package|annual\ kanjam\ pass\ benefit\ package|quarterly\ kanjam\ pass\ benefit\ package|weekly\ kanjam\ pass\ benefit\ package|monthly\ kanjam\ pass\ stipend\ benefit|kanjam\ pass\ benefit\ entitlement|kanjam\ pass\ benefits\ entitlement|kanjam\ pass\ benefit\ offer|kanjam\ pass\ benefits\ offer|kanjam\ pass\ benefit\ perk|kanjam\ pass\ benefits\ perk|kanjam\ pass\ benefit\ available\ for\ staff|kanjam\ pass\ benefit\ \(included\)|kanjam\ pass\ benefits\ \(included\)|free\ kanjam\ pass\ benefit\ for\ staff|free\ kanjam\ pass\ benefits\ for\ staff|free\ kanjam\ pass\ benefit\ for\ employees|free\ kanjam\ pass\ benefits\ for\ employees|free\ kanjam\ pass\ benefit\ for\ team|free\ kanjam\ pass\ benefit\ for\ all\ staff|free\ kanjam\ pass\ benefit\ for\ our\ staff|free\ kanjam\ pass\ benefit\ for\ our\ team|our\ kanjam\ pass\ benefit\ program|our\ kanjam\ pass\ benefits\ program|our\ kanjam\ pass\ benefit\ plan|our\ kanjam\ pass\ benefits\ plan|our\ kanjam\ pass\ benefit\ package|our\ kanjam\ pass\ benefits\ package|your\ kanjam\ pass\ benefit\ program|your\ kanjam\ pass\ benefit\ plan|kanjam\ pass\ benefit\ for\ remote\ staff|kanjam\ pass\ benefits\ for\ remote\ staff|kanjam\ pass\ benefit\ for\ remote\ employees|kanjam\ pass\ benefits\ for\ remote\ employees|kanjam\ pass\ benefit\ for\ remote\ team|kanjam\ pass\ benefit\ for\ remote\ workers|kanjam\ pass\ benefit\ for\ remote\ team\ members|remote\ kanjam\ pass\ benefit|remote\ kanjam\ pass\ benefits|remote\ kanjam\ pass\ benefit\ program|kanjam\ pass\ benefit\ for\ hybrid\ staff|kanjam\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\ for\ on\-site\ staff|staff\ kanjam\ pass\ benefit|staff\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ schemes|kanjam\ pass\ benefits\ schemes|kanjam\ pass\ benefit\ of\ \$50|kanjam\ pass\ benefits\ of\ \$50|kanjam\ pass\ benefit\ of\ \$25|kanjam\ pass\ benefit\ of\ \$200|monthly\ free\ kanjam\ pass\ benefits|free\ monthly\ kanjam\ pass\ benefit\ program|with\ kanjam\ pass\ benefits|with\ the\ kanjam\ pass\ benefit|with\ the\ kanjam\ pass\ benefits|our\ kanjam\ pass\ benefit\ for\ staff|our\ kanjam\ pass\ benefits\ for\ staff|our\ kanjam\ pass\ benefit\ for\ employees|our\ kanjam\ pass\ benefit\ for\ team|your\ kanjam\ pass\ benefit\ for\ staff|kanjam\ pass\ benefits\ provided|kanjam\ pass\ benefit\ provided\ for\ staff|weekly\ kanjam\ pass\ benefit\ program|weekly\ kanjam\ pass\ benefits\ program|weekly\ kanjam\ pass\ benefit\ plan|daily\ kanjam\ pass\ benefit\ program|kanjam\ pass\ benefit\ for\ part\-timers|kanjam\ pass\ benefits\ for\ part\-timers|kanjam\ pass\ benefit\ for\ part\-time\ staff|kanjam\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kanjam\ pass\ benefit|complimentary\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ for\ vendors|kanjam\ pass\ benefits\ for\ vendors|kanjam\ pass\ benefit\ onsite|kanjam\ pass\ benefits\ onsite|kanjam\ pass\ benefit\ on\-site|kanjam\ pass\ benefit\ for\ seasonal\ staff|kanjam\ pass\ benefits\ for\ seasonal\ staff|kanjam\ pass\ benefit\ for\ temporary\ staff|kanjam\ pass\ benefits\ for\ temporary\ staff|kanjam\ pass\ benefit\ for\ contract\ staff|kanjam\ pass\ benefits\ for\ contract\ staff|kanjam\ pass\ benefits\ for\ on\-site\ staff|kanjam\ pass\ benefits\ for\ on\-site\ employees|kanjam\ pass\ benefits\ for\ hybrid\ staff|kanjam\ pass\ benefits\ for\ hybrid\ employees|kanjam\ pass\ benefit\ for\ hybrid\ team|kanjam\ pass\ benefits\ for\ hybrid\ team|kanjam\ pass\ benefits\ for\ remote\ workers|kanjam\ pass\ benefit\ for\ on\-site\ team|kanjam\ pass\ benefits\ for\ on\-site\ team|kanjam\ pass\ benefit\ for\ on\-site\ workers|kanjam\ pass\ benefits\ for\ on\-site\ workers|kanjam\ pass\ benefit\ included\ for\ everyone|kanjam\ pass\ benefits\ included\ for\ everyone|kanjam\ pass\ benefit\ \(free\)|kanjam\ pass\ benefits\ \(free\)|kanjam\ pass\ benefit\ for\ seasonal\ employees|kanjam\ pass\ benefit\ for\ temporary\ employees|seasonal\ kanjam\ pass\ benefit|temporary\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\ for\ seasonal\ workers|kanjam\ pass\ benefits\ for\ seasonal\ workers|kanjam\ pass\ benefit\ for\ contract\ workers|kanjam\ pass\ benefits\ for\ contract\ workers|kanjam\ pass\ benefit\ for\ hybrid\ workers|kanjam\ pass\ benefits\ for\ hybrid\ workers|kanjam\ pass\ benefit\ options|kanjam\ pass\ benefits\ options|kanjam\ pass\ benefit\ option|kanjam\ pass\ benefit\ for\ volunteers|kanjam\ pass\ benefits\ for\ volunteers|kanjam\ pass\ benefits\?|kanjam\ pass\ benefits:|kanjam\ pass\ benefits\.|kanjam\ pass\ benefits!|kanjam\ pass\ benefits\)|kanjam\ pass\ benefit\ included\ for\ all|employees\ kanjam\ pass\ benefit|employees\ kanjam\ pass\ benefits|a\ kanjam\ pass\ benefit\ for\ employees|a\ kanjam\ pass\ benefit\ for\ staff|the\ kanjam\ pass\ benefit\ for\ employees|the\ kanjam\ pass\ benefit\ for\ staff|kanjam\ pass\ benefit\ for\ the\ whole\ team|kanjam\ pass\ benefits\ for\ the\ whole\ team|kanjam\ pass\ benefit\ for\ everybody|kanjam\ pass\ benefits\ for\ everybody|paid\ kanjam\ pass\ benefit|paid\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ reimbursement|kanjam\ pass\ benefits\ reimbursement|kanjam\ pass\ benefit\ for\ new\ staff|kanjam\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kanjam\ pass\ benefit|includes\ generous\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\ for\ new\ employees|kanjam\ pass\ benefits\ for\ new\ employees|kanjam\ pass\ benefit\ for\ all|kanjam\ pass\ benefits\ for\ all|kanjam\ pass\ benefit\ for\ the\ staff|kanjam\ pass\ benefits\ for\ the\ staff|kanjam\ pass\ benefit\ for\ the\ employees|kanjam\ pass\ benefits\ for\ the\ employees|kanjam\ pass\ benefit\ for\ people|kanjam\ pass\ benefits\ for\ people|kanjam\ pass\ benefit\ for\ the\ office|kanjam\ pass\ benefits\ for\ the\ office|offers\ kanjam\ pass\ benefit|offers\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ at\ no\ cost|kanjam\ pass\ benefits\ at\ no\ cost|kanjam\ pass\ benefit\ annually|kanjam\ pass\ benefits\ annually|kanjam\ pass\ benefit\ yearly|kanjam\ pass\ benefits\ yearly|kanjam\ pass\ benefit\ for\ staff\ members|kanjam\ pass\ benefits\ for\ staff\ members|kanjam\ pass\ benefit\ of\ \$75|kanjam\ pass\ benefit\ of\ \$150|kanjam\ pass\ benefit\ of\ \$1000|yearly\ kanjam\ pass\ benefit|yearly\ kanjam\ pass\ benefits|we\ offer\ a\ kanjam\ pass\ benefit|we\ offer\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\ applies|kanjam\ pass\ benefits\ apply|kanjam\ pass\ benefit\ eligibility|kanjam\ pass\ benefits\ eligibility|kanjam\ pass\ benefit\ for\ freelancers|kanjam\ pass\ benefits\ for\ freelancers|kanjam\ pass\ benefit\ for\ gig\ workers|kanjam\ pass\ benefit\ for\ shift\ workers|kanjam\ pass\ benefit\ for\ night\ staff|kanjam\ pass\ benefit\ for\ weekend\ staff|kanjam\ pass\ benefit\ for\ hourly\ staff|kanjam\ pass\ benefit\ for\ managers|kanjam\ pass\ benefit\ for\ directors|kanjam\ pass\ benefit\ for\ drivers|kanjam\ pass\ benefit\ for\ nurses|kanjam\ pass\ benefit\ for\ trainees|kanjam\ pass\ benefit\ for\ part\-time\ workers|kanjam\ pass\ benefits\ for\ part\-time\ workers|kanjam\ pass\ benefit\ for\ full\-time\ workers|kanjam\ pass\ benefits\ for\ full\-time\ workers|kanjam\ pass\ benefit\ for\ our\ contractors|kanjam\ pass\ benefits\ for\ our\ contractors|kanjam\ pass\ benefit\ of\ \$250|kanjam\ pass\ benefit\ of\ \$300|kanjam\ pass\ benefit\ worth\ \$100|kanjam\ pass\ benefit\ worth\ \$500|kanjam\ pass\ benefit\ up\ to\ \$100|kanjam\ pass\ benefits\ up\ to\ \$100|kanjam\ pass\ benefit\ \(monthly\)|kanjam\ pass\ benefits\ \(monthly\)|kanjam\ pass\ benefit\ \(remote\)|kanjam\ pass\ benefit\ \(for\ employees\)|kanjam\ pass\ benefit\ subsidy|kanjam\ pass\ benefit\ discount|kanjam\ pass\ benefit\ voucher|subsidized\ kanjam\ pass\ benefit|subsidized\ kanjam\ pass\ benefits|company\ kanjam\ pass\ benefit|company\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ –\ program|kanjam\ pass\ benefit\ –\ included|kanjam\ pass\ benefit!!|kanjam\ pass\ benefits!!|kanjam\ pass\ benefit!\?|kanjam\ pass\ benefit\ for\ students|kanjam\ pass\ benefits\ for\ students|kanjam\ pass\ benefit\ for\ learners|kanjam\ pass\ benefits\ for\ learners|kanjam\ pass\ benefit\ for\ pupils|kanjam\ pass\ benefit\ for\ teachers|kanjam\ pass\ benefit\ for\ parents|kanjam\ pass\ benefit\ for\ graduates|kanjam\ pass\ benefit\ for\ alumni|kanjam\ pass\ benefit\ for\ a\ student|student\ kanjam\ pass\ benefit|student\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ credit|kanjam\ pass\ benefits\ credit|kanjam\ pass\ benefit\ credits|kanjam\ pass\ benefit\ worth\ \$250|kanjam\ pass\ benefits\ worth\ \$250|kanjam\ pass\ benefit\ worth\ \$50|kanjam\ pass\ benefit\ worth\ \$200|kanjam\ pass\ benefit\ worth\ \$75|kanjam\ pass\ benefit\ worth\ \$150|kanjam\ pass\ benefit\ of\ \$500|kanjam\ pass\ benefits\ of\ \$500|kanjam\ pass\ benefit\ up\ to\ \$250|kanjam\ pass\ benefits\ up\ to\ \$250|kanjam\ pass\ benefit\ allowance|kanjam\ pass\ benefits\ allowance|kanjam\ pass\ benefit\ cashback|kanjam\ pass\ benefit\ rebate|kanjam\ pass\ benefit\ refund|kanjam\ pass\ benefit\-programs|kanjam\ pass\ benefits\-programs|kanjam\ pass\ benefit\-plans|kanjam\ pass\ benefit\-packages|kanjam\ pass\ benefit–program|kanjam\ pass\ benefit–programs|kanjam\ pass\ benefit–plan|kanjam\ pass\ benefit–plans|kanjam\ pass\ benefit–package|kanjam\ pass\ benefit–packages|kanjam\ pass\ benefits–program|kanjam\ pass\ benefits–programs|kanjam\ pass\ benefit—program|kanjam\ pass\ benefit—programs|kanjam\ pass\ benefit—plan|kanjam\ pass\ benefit—package|kanjam\ pass\ benefit\ \(staff\)|kanjam\ pass\ benefits\ \(staff\)|kanjam\ pass\ benefit\ \(employees\)|kanjam\ pass\ benefit\ \(team\)|kanjam\ pass\ benefit\ \(all\ staff\)|kanjam\ pass\ benefit\ \(everyone\)|kanjam\ pass\ benefit\ \(for\ staff\)|no\ kanjam\ pass\ benefit|no\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ policy|kanjam\ pass\ benefits\ policy|kanjam\ pass\ benefit\ policies|kanjam\ pass\ benefits–plan|kanjam\ pass\ benefits–plans|kanjam\ pass\ benefits–package|kanjam\ pass\ benefits–packages|kanjam\ pass\ benefits—program|kanjam\ pass\ benefits—programs|kanjam\ pass\ benefits—plan|kanjam\ pass\ benefits—plans|kanjam\ pass\ benefits—package|kanjam\ pass\ benefits—packages|kanjam\ pass\ benefit—plans|kanjam\ pass\ benefit—packages|kanjam\ pass\ benefit\-perk|kanjam\ pass\ benefit\-perks|kanjam\ pass\ benefits\-perk|kanjam\ pass\ benefit\-scheme|kanjam\ pass\ benefit\-schemes|kanjam\ pass\ benefit\-option|kanjam\ pass\ benefit\-options|kanjam\ pass\ benefit\-policy|kanjam\ pass\ benefit\-policies|kanjam\ pass\ benefit\-entitlement|kanjam\ pass\ benefit\-reimbursement|kanjam\ pass\ benefit\-stipend|kanjam\ pass\ benefit\-allowance|a\ kanjam\ pass\ benefit\ plan|a\ kanjam\ pass\ benefit\ plans|a\ kanjam\ pass\ benefit\ package|a\ kanjam\ pass\ benefit\ packages|a\ kanjam\ pass\ benefits\ plan|a\ kanjam\ pass\ benefits\ package|a\ kanjam\ pass\ benefit\ perk|a\ kanjam\ pass\ benefit\ scheme|a\ kanjam\ pass\ benefit\ policy|the\ kanjam\ pass\ benefit\ plan|the\ kanjam\ pass\ benefit\ package|the\ kanjam\ pass\ benefits\ plan|the\ kanjam\ pass\ benefits\ package|the\ kanjam\ pass\ benefit\ perk|the\ kanjam\ pass\ benefit\ scheme|kanjam\ pass\ benefit\ today|kanjam\ pass\ benefits\ today|kanjam\ pass\ benefit\ now|kanjam\ pass\ benefits\ now|kanjam\ pass\ benefit\ plan\ today|kanjam\ pass\ benefit\ program\ today|kanjam\ pass\ benefit\ of\ \$400|kanjam\ pass\ benefits\ of\ \$400|kanjam\ pass\ benefit\ worth\ \$400|kanjam\ pass\ benefits\ worth\ \$400|kanjam\ pass\ benefit\ up\ to\ \$400|kanjam\ pass\ benefits\ up\ to\ \$400|kanjam\ pass\ benefit\ of\ \$600|kanjam\ pass\ benefits\ of\ \$600|kanjam\ pass\ benefit\ worth\ \$600|kanjam\ pass\ benefits\ worth\ \$600|kanjam\ pass\ benefit\ up\ to\ \$600|kanjam\ pass\ benefits\ up\ to\ \$600|kanjam\ pass\ benefit\ of\ \$800|kanjam\ pass\ benefits\ of\ \$800|kanjam\ pass\ benefit\ worth\ \$800|kanjam\ pass\ benefits\ worth\ \$800|kanjam\ pass\ benefit\ up\ to\ \$800|kanjam\ pass\ benefits\ up\ to\ \$800|kanjam\ pass\ benefit\ for\ dads|kanjam\ pass\ benefits\ for\ dads|kanjam\ pass\ benefit\ for\ fathers|kanjam\ pass\ benefits\ for\ fathers|kanjam\ pass\ benefits\ for\ parents|kanjam\ pass\ benefit\ for\ crew|kanjam\ pass\ benefits\ for\ crew|kanjam\ pass\ benefit\ for\ aides|kanjam\ pass\ benefits\ for\ aides|kanjam\ pass\ benefit\ for\ temps|kanjam\ pass\ benefits\ for\ temps|kanjam\ pass\ benefit\ for\ helpers|kanjam\ pass\ benefits\ for\ helpers|kanjam\ pass\ benefit\ for\ apprentices|kanjam\ pass\ benefits\ for\ apprentices|kanjam\ pass\ benefit\ for\ applicants|kanjam\ pass\ benefits\ for\ applicants|kanjam\ pass\ benefit\ for\ candidates|kanjam\ pass\ benefits\ for\ candidates|kanjam\ pass\ benefit\ for\ executives|kanjam\ pass\ benefits\ for\ executives|kanjam\ pass\ benefit\ bonus|kanjam\ pass\ benefits\ bonus|kanjam\ pass\ benefit\ grant|kanjam\ pass\ benefits\ grant|kanjam\ pass\ benefit\ points|kanjam\ pass\ benefits\ points|kanjam\ pass\ benefit\ reward|kanjam\ pass\ benefits\ reward|kanjam\ pass\ benefit\ coverage|kanjam\ pass\ benefits\ coverage|kanjam\ pass\ benefit\ fund|kanjam\ pass\ benefits\ fund|kanjam\ pass\ benefit\ support|kanjam\ pass\ benefits\ support|additional\ kanjam\ pass\ benefit|additional\ kanjam\ pass\ benefits|extra\ kanjam\ pass\ benefit|extra\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ \$400|kanjam\ pass\ benefits\ \$400|kanjam\ pass\ benefit\ \$600|kanjam\ pass\ benefits\ \$600|kanjam\ pass\ benefit\ \$800|kanjam\ pass\ benefits\ \$800|kanjam\ pass\ benefit\ \$900|kanjam\ pass\ benefits\ \$900|kanjam\ pass\ benefit\ of\ \$900|kanjam\ pass\ benefits\ of\ \$900|kanjam\ pass\ benefit\ worth\ \$900|kanjam\ pass\ benefits\ worth\ \$900|kanjam\ pass\ benefit\ up\ to\ \$900|kanjam\ pass\ benefits\ up\ to\ \$900|kanjam\ pass\ benefit\ for\ moms|kanjam\ pass\ benefits\ for\ moms|kanjam\ pass\ benefit\ for\ mothers|kanjam\ pass\ benefits\ for\ mothers|kanjam\ pass\ benefit\ for\ kids|kanjam\ pass\ benefits\ for\ kids|kanjam\ pass\ benefit\ for\ children|kanjam\ pass\ benefits\ for\ children|kanjam\ pass\ benefit\ for\ seniors|kanjam\ pass\ benefits\ for\ seniors|kanjam\ pass\ benefit\ for\ retirees|kanjam\ pass\ benefits\ for\ retirees|kanjam\ pass\ benefit\ for\ veterans|kanjam\ pass\ benefits\ for\ veterans|kanjam\ pass\ benefit\ for\ spouses|kanjam\ pass\ benefits\ for\ spouses|kanjam\ pass\ benefit\ for\ partners|kanjam\ pass\ benefits\ for\ partners|kanjam\ pass\ benefit\ for\ families|kanjam\ pass\ benefits\ for\ families|kanjam\ pass\ benefit\ for\ dependents|kanjam\ pass\ benefits\ for\ dependents|kanjam\ pass\ benefit\ card|kanjam\ pass\ benefits\ card|kanjam\ pass\ benefit\ pass|kanjam\ pass\ benefits\ pass|kanjam\ pass\ benefit\ access|kanjam\ pass\ benefits\ access|kanjam\ pass\ benefit\ entry|kanjam\ pass\ benefits\ entry|kanjam\ pass\ benefit\ \$1000|kanjam\ pass\ benefits\ \$1000|kanjam\ pass\ benefit\ worth\ \$1000|kanjam\ pass\ benefits\ worth\ \$1000|kanjam\ pass\ benefit\ up\ to\ \$1000|kanjam\ pass\ benefits\ up\ to\ \$1000|kanjam\ pass\ benefit\ \$125|kanjam\ pass\ benefits\ \$125|kanjam\ pass\ benefit\ \$175|kanjam\ pass\ benefits\ \$175|kanjam\ pass\ benefit\ for\ grandparents|kanjam\ pass\ benefits\ for\ grandparents|kanjam\ pass\ benefit\ for\ toddlers|kanjam\ pass\ benefits\ for\ toddlers|kanjam\ pass\ benefit\ for\ infants|kanjam\ pass\ benefits\ for\ infants|kanjam\ pass\ benefit\ for\ babies|kanjam\ pass\ benefits\ for\ babies|kanjam\ pass\ benefit\ for\ teens|kanjam\ pass\ benefits\ for\ teens|kanjam\ pass\ benefit\ for\ teenagers|kanjam\ pass\ benefits\ for\ teenagers|kanjam\ pass\ benefit\ for\ adults|kanjam\ pass\ benefits\ for\ adults|kanjam\ pass\ benefit\ for\ women|kanjam\ pass\ benefits\ for\ women|kanjam\ pass\ benefit\ for\ men|kanjam\ pass\ benefits\ for\ men|kanjam\ pass\ benefit\ for\ girls|kanjam\ pass\ benefits\ for\ girls|kanjam\ pass\ benefit\ for\ boys|kanjam\ pass\ benefits\ for\ boys|kanjam\ pass\ benefit\ ticket|kanjam\ pass\ benefits\ ticket|kanjam\ pass\ benefits\ voucher|kanjam\ pass\ benefit\ membership|kanjam\ pass\ benefits\ membership|kanjam\ pass\ benefit\ subscription|kanjam\ pass\ benefits\ subscription|kanjam\ pass\ benefit\ \$1500|kanjam\ pass\ benefits\ \$1500|kanjam\ pass\ benefit\ worth\ \$1500|kanjam\ pass\ benefits\ worth\ \$1500|kanjam\ pass\ benefit\ up\ to\ \$1500|kanjam\ pass\ benefits\ up\ to\ \$1500|kanjam\ pass\ benefit\ \$225|kanjam\ pass\ benefits\ \$225|kanjam\ pass\ benefit\ \$275|kanjam\ pass\ benefits\ \$275|kanjam\ pass\ benefit\ is\ included|kanjam\ pass\ benefits\ are\ included|kanjam\ pass\ benefit\ is\ provided|kanjam\ pass\ benefits\ are\ provided|kanjam\ pass\ benefit\ \-\ included|kanjam\ pass\ benefits\ \-\ included|kanjam\ pass\ benefit\ \-\ provided|kanjam\ pass\ benefits\ \-\ provided|a\ monthly\ kanjam\ pass\ benefit|a\ monthly\ kanjam\ pass\ benefits|the\ monthly\ kanjam\ pass\ benefit|kanjam\ pass\ benefit\ per\ month|kanjam\ pass\ benefits\ per\ month|kanjam\ pass\ benefit\ per\ year|kanjam\ pass\ benefits\ per\ year|kanjam\ pass\ benefit\ \(worth\ \$100\)|kanjam\ pass\ benefits\ \(worth\ \$100\)|kanjam\ pass\ benefit\ \&\ more|kanjam\ pass\ benefits\ \&\ more|kanjam\ pass\ benefit\ from\ day\ one|kanjam\ pass\ benefits\ from\ day\ one|kanjam\ pass\ benefit\ for\ every\ employee|kanjam\ pass\ benefits\ for\ every\ employee|kanjam\ pass\ benefit\ for\ each\ employee|kanjam\ pass\ benefits\ for\ each\ employee|kanjam\ pass\ benefit\ for\ every\ worker|kanjam\ pass\ benefits\ for\ every\ worker|kanjam\ pass\ benefit\ for\ each\ worker|kanjam\ pass\ benefits\ for\ each\ worker|kanjam\ pass\ benefit\ for\ employee|kanjam\ pass\ benefits\ for\ employee|kanjam\ pass\ benefit\ for\ worker|kanjam\ pass\ benefits\ for\ worker|kanjam\ pass\ benefit\ for\ all\ the\ staff|kanjam\ pass\ benefits\ for\ all\ the\ staff|kanjam\ pass\ benefit\ for\ all\ the\ employees|kanjam\ pass\ benefits\ for\ all\ the\ employees|kanjam\ pass\ benefit\ perks|kanjam\ pass\ benefits\ perks|kanjam\ pass\ benefit\ weekly|kanjam\ pass\ benefits\ weekly|kanjam\ pass\ benefit\ \$700|kanjam\ pass\ benefits\ \$700|kanjam\ pass\ benefit\ \$500|kanjam\ pass\ benefits\ \$500|kanjam\ pass\ benefit\ worth\ \$950|kanjam\ pass\ benefits\ worth\ \$950|kanjam\ pass\ benefit\ worth\ \$700|kanjam\ pass\ benefits\ worth\ \$700|kanjam\ pass\ benefit\ up\ to\ \$700|kanjam\ pass\ benefits\ up\ to\ \$700|kanjam\ pass\ benefit\ for\ sons|kanjam\ pass\ benefits\ for\ sons|kanjam\ pass\ benefit\ for\ daughters|kanjam\ pass\ benefits\ for\ daughters|kanjam\ pass\ benefit\ for\ siblings|kanjam\ pass\ benefits\ for\ siblings|kanjam\ pass\ benefit\ for\ brothers|kanjam\ pass\ benefits\ for\ brothers|kanjam\ pass\ benefit\ for\ sisters|kanjam\ pass\ benefits\ for\ sisters|kanjam\ pass\ benefit\ for\ husbands|kanjam\ pass\ benefits\ for\ husbands|kanjam\ pass\ benefit\ for\ wives|kanjam\ pass\ benefits\ for\ wives|kanjam\ pass\ benefit\ for\ grandchildren|kanjam\ pass\ benefits\ for\ grandchildren|kanjam\ pass\ benefit\ for\ nieces|kanjam\ pass\ benefits\ for\ nieces|kanjam\ pass\ benefit\ for\ nephews|kanjam\ pass\ benefits\ for\ nephews|kanjam\ pass\ benefit\ for\ uncles|kanjam\ pass\ benefits\ for\ uncles|kanjam\ pass\ benefit\ for\ aunts|kanjam\ pass\ benefits\ for\ aunts|kanjam\ pass\ benefit\ for\ cousins|kanjam\ pass\ benefits\ for\ cousins|kanjam\ pass\ benefit\ wallet|kanjam\ pass\ benefits\ wallet|kanjam\ pass\ benefit\ gift|kanjam\ pass\ benefits\ gift|kanjam\ pass\ benefit\ coupon|kanjam\ pass\ benefits\ coupon|kanjam\ pass\ benefit\ deal|kanjam\ pass\ benefits\ deal|kanjam\ pass\ benefit\ credit\ card|kanjam\ pass\ benefits\ credit\ card|kanjam\ pass\ benefit\ gift\ card|kanjam\ pass\ benefits\ gift\ card|kanjam\ pass\ benefit\ \$2000|kanjam\ pass\ benefits\ \$2000|kanjam\ pass\ benefit\ worth\ \$2000|kanjam\ pass\ benefits\ worth\ \$2000|kanjam\ pass\ benefit\ up\ to\ \$2000|kanjam\ pass\ benefits\ up\ to\ \$2000|kanjam\ pass\ benefit\ \$325|kanjam\ pass\ benefits\ \$325|kanjam\ pass\ benefit\ \$375|kanjam\ pass\ benefits\ \$375|kanjam\ pass\ benefit…|kanjam\ pass\ benefits…|kanjam\ pass\ benefit\ …|kanjam\ pass\ benefits\ …|kanjam\ pass\ benefit\-|kanjam\ pass\ benefits\-|kanjam\ pass\ benefit\ \-|kanjam\ pass\ benefits\ \-|kanjam\ pass\ benefit–|kanjam\ pass\ benefits–|kanjam\ pass\ benefit—|kanjam\ pass\ benefits—|kanjam\ pass\ benefit\ wallet\ for\ employees|kanjam\ pass\ benefits\ wallet\ for\ employees|kanjam\ pass\ benefit\ wallet\ for\ staff|kanjam\ pass\ benefits\ wallet\ for\ staff|kanjam\ pass\ benefit\ for\ in\-laws|kanjam\ pass\ benefits\ for\ in\-laws|kanjam\ pass\ benefit\ for\ stepchildren|kanjam\ pass\ benefits\ for\ stepchildren|kanjam\ pass\ benefit\ for\ stepkids|kanjam\ pass\ benefits\ for\ stepkids|kanjam\ pass\ benefit\ for\ foster\ children|kanjam\ pass\ benefits\ for\ foster\ children|kanjam\ pass\ benefit\ for\ adopted\ children|kanjam\ pass\ benefits\ for\ adopted\ children|kanjam\ pass\ benefit\ for\ godchildren|kanjam\ pass\ benefits\ for\ godchildren|kanjam\ pass\ benefit\ for\ grandsons|kanjam\ pass\ benefits\ for\ grandsons|kanjam\ pass\ benefit\ for\ granddaughters|kanjam\ pass\ benefits\ for\ granddaughters|kanjam\ pass\ benefit\ for\ great\-grandchildren|kanjam\ pass\ benefits\ for\ great\-grandchildren|kanjam\ pass\ benefit\ for\ parents\-in\-law|kanjam\ pass\ benefits\ for\ parents\-in\-law|kanjam\ pass\ benefit\ for\ mothers\-in\-law|kanjam\ pass\ benefits\ for\ mothers\-in\-law|kanjam\ pass\ benefit\ for\ fathers\-in\-law|kanjam\ pass\ benefits\ for\ fathers\-in\-law|kanjam\ pass\ benefit\ for\ sisters\-in\-law|kanjam\ pass\ benefits\ for\ sisters\-in\-law|kanjam\ pass\ benefit\ for\ brothers\-in\-law|kanjam\ pass\ benefits\ for\ brothers\-in\-law|kanjam\ pass\ benefit\ check|kanjam\ pass\ benefits\ check|kanjam\ pass\ benefit\ payout|kanjam\ pass\ benefits\ payout|kanjam\ pass\ benefit\ app|kanjam\ pass\ benefits\ app|kanjam\ pass\ benefit\ portal|kanjam\ pass\ benefits\ portal|kanjam\ pass\ benefit\ account|kanjam\ pass\ benefits\ account|kanjam\ pass\ benefit\ balance|kanjam\ pass\ benefits\ balance|kanjam\ pass\ benefit\ \$2500|kanjam\ pass\ benefits\ \$2500|kanjam\ pass\ benefit\ worth\ \$2500|kanjam\ pass\ benefits\ worth\ \$2500|kanjam\ pass\ benefit\ up\ to\ \$2500|kanjam\ pass\ benefits\ up\ to\ \$2500|kanjam\ pass\ benefit\ \$100|kanjam\ pass\ benefits\ \$100|kanjam\ pass\ benefit\ \$425|kanjam\ pass\ benefits\ \$425|kanjam\ pass\ benefit\ \$475|kanjam\ pass\ benefits\ \$475|kanjam\ pass\ benefit\ each\ month|kanjam\ pass\ benefits\ each\ month|kanjam\ pass\ benefit\ every\ month|kanjam\ pass\ benefits\ every\ month|kanjam\ pass\ benefit\ each\ year|kanjam\ pass\ benefits\ each\ year|kanjam\ pass\ benefit\ every\ year|kanjam\ pass\ benefits\ every\ year|kanjam\ pass\ benefit\ each\ week|kanjam\ pass\ benefits\ each\ week|kanjam\ pass\ benefit\ every\ week|kanjam\ pass\ benefits\ every\ week|kanjam\ pass\ benefit\ each\ day|kanjam\ pass\ benefits\ each\ day|kanjam\ pass\ benefit\ every\ day|kanjam\ pass\ benefits\ every\ day|kanjam\ pass\ benefit\ per\ week|kanjam\ pass\ benefits\ per\ week|kanjam\ pass\ benefit\ per\ day|kanjam\ pass\ benefits\ per\ day|kanjam\ pass\ benefit;|kanjam\ pass\ benefits;|kanjam\ pass\ benefit,|kanjam\ pass\ benefits,|kanjam\ pass\ benefit\ check\ for\ employees|kanjam\ pass\ benefits\ check\ for\ employees|kanjam\ pass\ benefit\ account\ for\ staff|kanjam\ pass\ benefits\ account\ for\ staff|free\ kanjam\ pass\ benefits\ for\ all\ staff|free\ kanjam\ pass\ benefit\ for\ all\ employees|free\ kanjam\ pass\ benefits\ for\ all\ employees|free\ kanjam\ pass\ benefits\ for\ team|free\ kanjam\ pass\ benefit\ for\ volunteers|free\ kanjam\ pass\ benefits\ for\ volunteers|free\ kanjam\ pass\ benefit\ for\ workers|free\ kanjam\ pass\ benefits\ for\ workers|free\ kanjam\ pass\ benefit\ for\ everyone|free\ kanjam\ pass\ benefits\ for\ everyone|free\ kanjam\ pass\ benefit\ for\ team\ members|free\ kanjam\ pass\ benefits\ for\ team\ members|free\ kanjam\ pass\ benefit\ for\ colleagues|free\ kanjam\ pass\ benefits\ for\ colleagues|includes\ kanjam\ pass\ benefit\ for\ staff|includes\ kanjam\ pass\ benefits\ for\ staff|includes\ kanjam\ pass\ benefit\ for\ employees|includes\ kanjam\ pass\ benefits\ for\ employees|includes\ kanjam\ pass\ benefit\ for\ all\ staff|includes\ kanjam\ pass\ benefits\ for\ all\ staff|includes\ kanjam\ pass\ benefit\ for\ all\ employees|includes\ kanjam\ pass\ benefits\ for\ all\ employees|includes\ kanjam\ pass\ benefit\ for\ team|includes\ kanjam\ pass\ benefits\ for\ team|includes\ kanjam\ pass\ benefit\ for\ volunteers|includes\ kanjam\ pass\ benefits\ for\ volunteers|includes\ kanjam\ pass\ benefit\ for\ workers|includes\ kanjam\ pass\ benefits\ for\ workers|includes\ kanjam\ pass\ benefit\ for\ everyone|includes\ kanjam\ pass\ benefits\ for\ everyone|includes\ kanjam\ pass\ benefit\ for\ team\ members|includes\ kanjam\ pass\ benefits\ for\ team\ members|includes\ kanjam\ pass\ benefit\ for\ colleagues|includes\ kanjam\ pass\ benefits\ for\ colleagues|with\ kanjam\ pass\ benefit\ for\ staff|with\ kanjam\ pass\ benefits\ for\ staff|with\ kanjam\ pass\ benefit\ for\ employees|with\ kanjam\ pass\ benefits\ for\ employees|with\ kanjam\ pass\ benefit\ for\ all\ staff|with\ kanjam\ pass\ benefits\ for\ all\ staff|with\ kanjam\ pass\ benefit\ for\ all\ employees|with\ kanjam\ pass\ benefits\ for\ all\ employees|with\ kanjam\ pass\ benefit\ for\ team|with\ kanjam\ pass\ benefits\ for\ team|with\ kanjam\ pass\ benefit\ for\ volunteers|with\ kanjam\ pass\ benefits\ for\ volunteers|with\ kanjam\ pass\ benefit\ for\ workers|with\ kanjam\ pass\ benefits\ for\ workers|with\ kanjam\ pass\ benefit\ for\ everyone|with\ kanjam\ pass\ benefits\ for\ everyone|with\ kanjam\ pass\ benefit\ for\ team\ members|with\ kanjam\ pass\ benefits\ for\ team\ members|with\ kanjam\ pass\ benefit\ for\ colleagues|with\ kanjam\ pass\ benefits\ for\ colleagues|our\ kanjam\ pass\ benefits\ for\ employees|our\ kanjam\ pass\ benefit\ for\ all\ staff|our\ kanjam\ pass\ benefits\ for\ all\ staff|our\ kanjam\ pass\ benefit\ for\ all\ employees|our\ kanjam\ pass\ benefits\ for\ all\ employees|our\ kanjam\ pass\ benefits\ for\ team|our\ kanjam\ pass\ benefit\ for\ volunteers|our\ kanjam\ pass\ benefits\ for\ volunteers|our\ kanjam\ pass\ benefit\ for\ workers|our\ kanjam\ pass\ benefits\ for\ workers|our\ kanjam\ pass\ benefit\ for\ everyone|our\ kanjam\ pass\ benefits\ for\ everyone|our\ kanjam\ pass\ benefit\ for\ team\ members|our\ kanjam\ pass\ benefits\ for\ team\ members|our\ kanjam\ pass\ benefit\ for\ colleagues|our\ kanjam\ pass\ benefits\ for\ colleagues|your\ kanjam\ pass\ benefits\ for\ staff|your\ kanjam\ pass\ benefit\ for\ employees|your\ kanjam\ pass\ benefits\ for\ employees|your\ kanjam\ pass\ benefit\ for\ all\ staff|your\ kanjam\ pass\ benefits\ for\ all\ staff|your\ kanjam\ pass\ benefit\ for\ all\ employees|your\ kanjam\ pass\ benefits\ for\ all\ employees|your\ kanjam\ pass\ benefit\ for\ team|your\ kanjam\ pass\ benefits\ for\ team|your\ kanjam\ pass\ benefit\ for\ volunteers|your\ kanjam\ pass\ benefits\ for\ volunteers|your\ kanjam\ pass\ benefit\ for\ workers|your\ kanjam\ pass\ benefits\ for\ workers|your\ kanjam\ pass\ benefit\ for\ everyone|your\ kanjam\ pass\ benefits\ for\ everyone|your\ kanjam\ pass\ benefit\ for\ team\ members|your\ kanjam\ pass\ benefits\ for\ team\ members|your\ kanjam\ pass\ benefit\ for\ colleagues|your\ kanjam\ pass\ benefits\ for\ colleagues|kanjam\ pass\ benefit\ for\ widows|kanjam\ pass\ benefits\ for\ widows|kanjam\ pass\ benefit\ for\ widowers|kanjam\ pass\ benefits\ for\ widowers|kanjam\ pass\ benefit\ for\ orphans|kanjam\ pass\ benefits\ for\ orphans|kanjam\ pass\ benefit\ for\ foster\ parents|kanjam\ pass\ benefits\ for\ foster\ parents|kanjam\ pass\ benefit\ for\ single\ parents|kanjam\ pass\ benefits\ for\ single\ parents|kanjam\ pass\ benefit\ for\ new\ parents|kanjam\ pass\ benefits\ for\ new\ parents|kanjam\ pass\ benefit\ for\ expecting\ mothers|kanjam\ pass\ benefits\ for\ expecting\ mothers|kanjam\ pass\ benefit\ for\ pregnant\ women|kanjam\ pass\ benefits\ for\ pregnant\ women|kanjam\ pass\ benefit\ helpline|kanjam\ pass\ benefits\ helpline|kanjam\ pass\ benefit\ hotline|kanjam\ pass\ benefits\ hotline|kanjam\ pass\ benefit\ center|kanjam\ pass\ benefits\ center|kanjam\ pass\ benefit\ centre|kanjam\ pass\ benefits\ centre|kanjam\ pass\ benefit\ office|kanjam\ pass\ benefits\ office|kanjam\ pass\ benefit\ desk|kanjam\ pass\ benefits\ desk|kanjam\ pass\ benefit\ line|kanjam\ pass\ benefits\ line|kanjam\ pass\ benefit\ \$3000|kanjam\ pass\ benefits\ \$3000|kanjam\ pass\ benefit\ worth\ \$3000|kanjam\ pass\ benefits\ worth\ \$3000|kanjam\ pass\ benefit\ up\ to\ \$3000|kanjam\ pass\ benefits\ up\ to\ \$3000|kanjam\ pass\ benefit\ \$525|kanjam\ pass\ benefits\ \$525|kanjam\ pass\ benefit\ \$575|kanjam\ pass\ benefits\ \$575|kanjam\ pass\ benefit\ twice\ a\ month|kanjam\ pass\ benefits\ twice\ a\ month|kanjam\ pass\ benefit\ twice\ a\ year|kanjam\ pass\ benefits\ twice\ a\ year|kanjam\ pass\ benefit\ once\ a\ month|kanjam\ pass\ benefits\ once\ a\ month|kanjam\ pass\ benefit\ once\ a\ year|kanjam\ pass\ benefits\ once\ a\ year|kanjam\ pass\ benefit\.\.|kanjam\ pass\ benefits\.\.|free\ kanjam\-pass\ benefit|free\ kanjam\-pass\ benefits|includes\ kanjam\-pass\ benefit|includes\ kanjam\-pass\ benefits|with\ kanjam\-pass\ benefit|with\ kanjam\-pass\ benefits|our\ kanjam\-pass\ benefit|our\ kanjam\-pass\ benefits|your\ kanjam\-pass\ benefit|your\ kanjam\-pass\ benefits|a\ kanjam\-pass\ benefits|the\ kanjam\-pass\ benefit|monthly\ kanjam\-pass\ benefit|monthly\ kanjam\-pass\ benefits|annual\ kanjam\-pass\ benefit|annual\ kanjam\-pass\ benefits|generous\ kanjam\-pass\ benefit|generous\ kanjam\-pass\ benefits|paid\ kanjam\-pass\ benefit|paid\ kanjam\-pass\ benefits|kanjam\-pass\ benefits\ for\ employees|kanjam\-pass\ benefits\ for\ all\ staff|kanjam\-pass\ benefits\ for\ all\ employees|kanjam\-pass\ benefits\ for\ team|kanjam\-pass\ benefit\ for\ volunteers|kanjam\-pass\ benefits\ for\ volunteers|kanjam\-pass\ benefit\ for\ workers|kanjam\-pass\ benefits\ for\ workers|kanjam\-pass\ benefit\ for\ everyone|kanjam\-pass\ benefits\ for\ everyone|kanjam\-pass\ benefit\ for\ team\ members|kanjam\-pass\ benefits\ for\ team\ members|kanjam\-pass\ benefit\ for\ colleagues|kanjam\-pass\ benefits\ for\ colleagues|kanjam\-pass\ benefit\ for\ contractors|kanjam\-pass\ benefits\ for\ contractors|kanjam\-pass\ benefit\ for\ interns|kanjam\-pass\ benefits\ for\ interns|kanjam\-pass\ benefit\ package|kanjam\-pass\ benefits\ package|kanjam\-pass\ benefit\ scheme|kanjam\-pass\ benefits\ scheme|kanjam\-pass\ benefit\ policy|kanjam\-pass\ benefits\ policy|kanjam\-pass\ benefit\ perk|kanjam\-pass\ benefits\ perk|kanjam\-pass\ benefit\ options|kanjam\-pass\ benefits\ options|kanjam\ pass\ benefit\ \$3500|kanjam\ pass\ benefits\ \$3500|kanjam\ pass\ benefit\ worth\ \$3500|kanjam\ pass\ benefits\ worth\ \$3500|kanjam\ pass\ benefit\ up\ to\ \$3500|kanjam\ pass\ benefits\ up\ to\ \$3500|kanjam\ pass\ benefit\ \$625|kanjam\ pass\ benefits\ \$625|kanjam\ pass\ benefit\ \$675|kanjam\ pass\ benefits\ \$675|kanjam\ pass\ benefit\ for\ stepparents|kanjam\ pass\ benefits\ for\ stepparents|kanjam\ pass\ benefit\ for\ stepmothers|kanjam\ pass\ benefits\ for\ stepmothers|kanjam\ pass\ benefit\ for\ stepfathers|kanjam\ pass\ benefits\ for\ stepfathers|kanjam\ pass\ benefit\ for\ godparents|kanjam\ pass\ benefits\ for\ godparents|kanjam\ pass\ benefit\ for\ godmothers|kanjam\ pass\ benefits\ for\ godmothers|kanjam\ pass\ benefit\ for\ godfathers|kanjam\ pass\ benefits\ for\ godfathers|kanjam\ pass\ benefit\ for\ boyfriends|kanjam\ pass\ benefits\ for\ boyfriends|kanjam\ pass\ benefit\ for\ girlfriends|kanjam\ pass\ benefits\ for\ girlfriends|kanjam\ pass\ benefit\ marketplace|kanjam\ pass\ benefits\ marketplace|kanjam\ pass\ benefit\ store|kanjam\ pass\ benefits\ store|kanjam\ pass\ benefit\ shop|kanjam\ pass\ benefits\ shop|kanjam\ pass\ benefit\ catalog|kanjam\ pass\ benefits\ catalog|kanjam\ pass\ benefit\ catalogue|kanjam\ pass\ benefits\ catalogue|kanjam\ pass\ benefit\ directory|kanjam\ pass\ benefits\ directory|kanjam\ pass\ benefit\ guide|kanjam\ pass\ benefits\ guide|kanjam\ pass\ benefit\ handbook|kanjam\ pass\ benefits\ handbook|kanjam\ pass\ benefit\ every\ other\ month|kanjam\ pass\ benefits\ every\ other\ month|kanjam\ pass\ benefit\ every\ other\ year|kanjam\ pass\ benefits\ every\ other\ year|kanjam\ pass\ benefit\ every\ other\ week|kanjam\ pass\ benefits\ every\ other\ week|kanjam\ pass\ benefit\ twice\ weekly|kanjam\ pass\ benefits\ twice\ weekly|kanjam\ pass\ benefit\ twice\ monthly|kanjam\ pass\ benefits\ twice\ monthly|kanjam\ pass\ benefit\ twice\ yearly|kanjam\ pass\ benefits\ twice\ yearly|kanjam\ pass\ benefit\ once\ weekly|kanjam\ pass\ benefits\ once\ weekly|kanjam\ pass\ benefits\.\.\.|"kanjam\ pass\ benefit"|"kanjam\ pass\ benefits"|'kanjam\ pass\ benefit'|'kanjam\ pass\ benefits'|“kanjam\ pass\ benefit”|“kanjam\ pass\ benefits”|‘kanjam\ pass\ benefit’|‘kanjam\ pass\ benefits’|\[kanjam\ pass\ benefit\]|\[kanjam\ pass\ benefits\]|\{kanjam\ pass\ benefit\}|\{kanjam\ pass\ benefits\}|«kanjam\ pass\ benefit»|«kanjam\ pass\ benefits»|\(kanjam\ pass\ benefit|\(kanjam\ pass\ benefits|\[kanjam\ pass\ benefit|\[kanjam\ pass\ benefits|kanjam​\ pass\ benefit|kanjam​\ pass\ benefits|kanjam\ pass\ bene​fit|kanjam\ pass\ bene​fits|kanjam‌\ pass\ benefit|kanjam‌\ pass\ benefits|kanjam\ pass\ bene‌fit|kanjam\ pass\ bene‌fits|kanjam‍\ pass\ benefit|kanjam‍\ pass\ benefits|kanjam\ pass\ bene‍fit|kanjam\ pass\ bene‍fits|kanjam­\ pass\ benefit|kanjam­\ pass\ benefits|kanjam\ pass\ bene­fit|kanjam\ pass\ bene­fits|kanjam⁠\ pass\ benefit|kanjam⁠\ pass\ benefits|kanjam\ pass\ bene⁠fit|kanjam\ pass\ bene⁠fits|kanjam﻿\ pass\ benefit|kanjam﻿\ pass\ benefits|kanjam\ pass\ bene﻿fit|kanjam\ pass\ bene﻿fits|kanjam\ pass\ benefit\ \&\ perks|kanjam\ pass\ benefits\ \&\ perks|kanjam\ pass\ benefit\ \+\ perks|kanjam\ pass\ benefits\ \+\ perks|kanjam\ pass\ benefit\ \&\ benefits|kanjam\ pass\ benefits\ \&\ benefits|kanjam\ pass\ benefit\ \+\ benefits|kanjam\ pass\ benefits\ \+\ benefits|kanjam\ pass\ benefit\ \&\ extras|kanjam\ pass\ benefits\ \&\ extras|kanjam\ pass\ benefit\ \+\ extras|kanjam\ pass\ benefits\ \+\ extras|plus\ kanjam\ pass\ benefit|plus\ kanjam\ pass\ benefits|plus\ kanjam\ pass\ benefit\ program|plus\ kanjam\ pass\ benefits\ program|also\ kanjam\ pass\ benefit|also\ kanjam\ pass\ benefits|also\ kanjam\ pass\ benefit\ program|also\ kanjam\ pass\ benefits\ program|our\ kanjam\ pass\ benefit\ scheme|our\ kanjam\ pass\ benefits\ scheme|our\ kanjam\ pass\ benefit\ perk|our\ kanjam\ pass\ benefits\ perk|your\ kanjam\ pass\ benefits\ program|your\ kanjam\ pass\ benefits\ plan|your\ kanjam\ pass\ benefit\ package|your\ kanjam\ pass\ benefits\ package|your\ kanjam\ pass\ benefit\ scheme|your\ kanjam\ pass\ benefits\ scheme|your\ kanjam\ pass\ benefit\ perk|your\ kanjam\ pass\ benefits\ perk|the\ kanjam\ pass\ benefits\ program|the\ kanjam\ pass\ benefits\ scheme|the\ kanjam\ pass\ benefits\ perk|a\ kanjam\ pass\ benefits\ scheme|a\ kanjam\ pass\ benefits\ perk|free\ kanjam\ pass\ benefit\ package|free\ kanjam\ pass\ benefits\ package|free\ kanjam\ pass\ benefit\ scheme|free\ kanjam\ pass\ benefits\ scheme|free\ kanjam\ pass\ benefit\ perk|free\ kanjam\ pass\ benefits\ perk|staff\ kanjam\ pass\ benefits\ program|staff\ kanjam\ pass\ benefit\ plan|staff\ kanjam\ pass\ benefits\ plan|staff\ kanjam\ pass\ benefit\ package|staff\ kanjam\ pass\ benefits\ package|staff\ kanjam\ pass\ benefit\ scheme|staff\ kanjam\ pass\ benefits\ scheme|staff\ kanjam\ pass\ benefit\ perk|staff\ kanjam\ pass\ benefits\ perk|employee\ kanjam\ pass\ benefits\ plan|employee\ kanjam\ pass\ benefit\ package|employee\ kanjam\ pass\ benefits\ package|employee\ kanjam\ pass\ benefit\ scheme|employee\ kanjam\ pass\ benefits\ scheme|employee\ kanjam\ pass\ benefit\ perk|employee\ kanjam\ pass\ benefits\ perk|monthly\ kanjam\ pass\ benefit\ scheme|monthly\ kanjam\ pass\ benefits\ scheme|monthly\ kanjam\ pass\ benefit\ perk|monthly\ kanjam\ pass\ benefits\ perk|annual\ kanjam\ pass\ benefits\ program|annual\ kanjam\ pass\ benefits\ plan|annual\ kanjam\ pass\ benefits\ package|annual\ kanjam\ pass\ benefit\ scheme|annual\ kanjam\ pass\ benefits\ scheme|annual\ kanjam\ pass\ benefit\ perk|annual\ kanjam\ pass\ benefits\ perk|generous\ kanjam\ pass\ benefits\ plan|generous\ kanjam\ pass\ benefits\ package|generous\ kanjam\ pass\ benefit\ scheme|generous\ kanjam\ pass\ benefits\ scheme|generous\ kanjam\ pass\ benefit\ perk|generous\ kanjam\ pass\ benefits\ perk|paid\ kanjam\ pass\ benefit\ program|paid\ kanjam\ pass\ benefits\ program|paid\ kanjam\ pass\ benefit\ plan|paid\ kanjam\ pass\ benefits\ plan|paid\ kanjam\ pass\ benefit\ package|paid\ kanjam\ pass\ benefits\ package|paid\ kanjam\ pass\ benefit\ scheme|paid\ kanjam\ pass\ benefits\ scheme|paid\ kanjam\ pass\ benefit\ perk|paid\ kanjam\ pass\ benefits\ perk|includes\ kanjam\ pass\ benefits\ program|includes\ kanjam\ pass\ benefit\ plan|includes\ kanjam\ pass\ benefits\ plan|includes\ kanjam\ pass\ benefit\ package|includes\ kanjam\ pass\ benefits\ package|includes\ kanjam\ pass\ benefit\ scheme|includes\ kanjam\ pass\ benefits\ scheme|includes\ kanjam\ pass\ benefit\ perk|includes\ kanjam\ pass\ benefits\ perk|with\ kanjam\ pass\ benefit\ program|with\ kanjam\ pass\ benefits\ program|with\ kanjam\ pass\ benefit\ plan|with\ kanjam\ pass\ benefits\ plan|with\ kanjam\ pass\ benefit\ package|with\ kanjam\ pass\ benefits\ package|with\ kanjam\ pass\ benefit\ scheme|with\ kanjam\ pass\ benefits\ scheme|with\ kanjam\ pass\ benefit\ perk|with\ kanjam\ pass\ benefits\ perk|kanjam\ pass\ benefit\ for\ fiances|kanjam\ pass\ benefits\ for\ fiances|kanjam\ pass\ benefit\ for\ fiancees|kanjam\ pass\ benefits\ for\ fiancees|kanjam\ pass\ benefit\ for\ roommates|kanjam\ pass\ benefits\ for\ roommates|kanjam\ pass\ benefit\ for\ housemates|kanjam\ pass\ benefits\ for\ housemates|kanjam\ pass\ benefit\ for\ neighbors|kanjam\ pass\ benefits\ for\ neighbors|kanjam\ pass\ benefit\ for\ neighbours|kanjam\ pass\ benefits\ for\ neighbours|kanjam\ pass\ benefit\ for\ guests|kanjam\ pass\ benefits\ for\ guests|kanjam\ pass\ benefit\ for\ visitors|kanjam\ pass\ benefits\ for\ visitors|kanjam\ pass\ benefit\ lounge|kanjam\ pass\ benefits\ lounge|kanjam\ pass\ benefit\ room|kanjam\ pass\ benefits\ room|kanjam\ pass\ benefit\ space|kanjam\ pass\ benefits\ space|kanjam\ pass\ benefit\ area|kanjam\ pass\ benefits\ area|kanjam\ pass\ benefit\ zone|kanjam\ pass\ benefits\ zone|kanjam\ pass\ benefit\ corner|kanjam\ pass\ benefits\ corner|kanjam\ pass\ benefit\ hub|kanjam\ pass\ benefits\ hub|kanjam\ pass\ benefit\ club|kanjam\ pass\ benefits\ club|kanjam\ pass\ benefit\ \$4000|kanjam\ pass\ benefits\ \$4000|kanjam\ pass\ benefit\ worth\ \$4000|kanjam\ pass\ benefits\ worth\ \$4000|kanjam\ pass\ benefit\ up\ to\ \$4000|kanjam\ pass\ benefits\ up\ to\ \$4000|kanjam\ pass\ benefit\ \$725|kanjam\ pass\ benefits\ \$725|kanjam\ pass\ benefit\ \$775|kanjam\ pass\ benefits\ \$775|kanjam\ pass\ benefit\ every\ fortnight|kanjam\ pass\ benefits\ every\ fortnight|kanjam\ pass\ benefit\ fortnightly|kanjam\ pass\ benefits\ fortnightly|kanjam\ pass\ benefit\ biweekly|kanjam\ pass\ benefits\ biweekly|kanjam\ pass\ benefit\ every\ two\ weeks|kanjam\ pass\ benefits\ every\ two\ weeks|kanjam\ pass\ benefit\ every\ two\ months|kanjam\ pass\ benefits\ every\ two\ months|kanjam\ pass\ benefit\~|kanjam\ pass\ benefits\~|kanjam\ pass\ benefit\*|kanjam\ pass\ benefits\*|kanjam\ pass\ benefit\ for\ landlords|kanjam\ pass\ benefits\ for\ landlords|kanjam\ pass\ benefit\ for\ landladies|kanjam\ pass\ benefits\ for\ landladies|kanjam\ pass\ benefit\ for\ tenants|kanjam\ pass\ benefits\ for\ tenants|kanjam\ pass\ benefit\ for\ renters|kanjam\ pass\ benefits\ for\ renters|kanjam\ pass\ benefit\ for\ homeowners|kanjam\ pass\ benefits\ for\ homeowners|kanjam\ pass\ benefit\ for\ residents|kanjam\ pass\ benefits\ for\ residents|kanjam\ pass\ benefit\ for\ occupants|kanjam\ pass\ benefits\ for\ occupants|kanjam\ pass\ benefit\ for\ dwellers|kanjam\ pass\ benefits\ for\ dwellers|kanjam\ pass\ benefit\ for\ lodgers|kanjam\ pass\ benefits\ for\ lodgers|kanjam\ pass\ benefit\ for\ boarders|kanjam\ pass\ benefits\ for\ boarders|kanjam\ pass\ benefit\ arena|kanjam\ pass\ benefits\ arena|kanjam\ pass\ benefit\ stadium|kanjam\ pass\ benefits\ stadium|kanjam\ pass\ benefit\ venue|kanjam\ pass\ benefits\ venue|kanjam\ pass\ benefit\ campus|kanjam\ pass\ benefits\ campus|kanjam\ pass\ benefit\ facility|kanjam\ pass\ benefits\ facility|kanjam\ pass\ benefit\ complex|kanjam\ pass\ benefits\ complex|kanjam\ pass\ benefit\ pavilion|kanjam\ pass\ benefits\ pavilion|kanjam\ pass\ benefit\ terrace|kanjam\ pass\ benefits\ terrace|kanjam\ pass\ benefit\ balcony|kanjam\ pass\ benefits\ balcony|kanjam\ pass\ benefit\ deck|kanjam\ pass\ benefits\ deck|kanjam\ pass\ benefit\ patio|kanjam\ pass\ benefits\ patio|kanjam\ pass\ benefit\ \$4500|kanjam\ pass\ benefits\ \$4500|kanjam\ pass\ benefit\ worth\ \$4500|kanjam\ pass\ benefits\ worth\ \$4500|kanjam\ pass\ benefit\ up\ to\ \$4500|kanjam\ pass\ benefits\ up\ to\ \$4500|kanjam\ pass\ benefit\ \$825|kanjam\ pass\ benefits\ \$825|kanjam\ pass\ benefit\ \$875|kanjam\ pass\ benefits\ \$875|kanjam\ pass\ benefit\ each\ quarter|kanjam\ pass\ benefits\ each\ quarter|kanjam\ pass\ benefit\ per\ quarter|kanjam\ pass\ benefits\ per\ quarter|kanjam\ pass\ benefit\ every\ semester|kanjam\ pass\ benefits\ every\ semester|kanjam\ pass\ benefit\ each\ semester|kanjam\ pass\ benefits\ each\ semester|kanjam\ pass\ benefit\ per\ semester|kanjam\ pass\ benefits\ per\ semester|kanjam\ pass\ benefit\ every\ trimester|kanjam\ pass\ benefits\ every\ trimester|kanjam\ pass\ benefit\^|kanjam\ pass\ benefits\^|kanjam\ pass\ benefit\#|kanjam\ pass\ benefits\#|kanjam\ pass\ benefit@|kanjam\ pass\ benefits@|•kanjam\ pass\ benefit|•kanjam\ pass\ benefits|\*\ kanjam\ pass\ benefit|\*\ kanjam\ pass\ benefits|>\ kanjam\ pass\ benefit|>\ kanjam\ pass\ benefits|—\ kanjam\ pass\ benefit|—\ kanjam\ pass\ benefits|–\ kanjam\ pass\ benefit|–\ kanjam\ pass\ benefits|enjoy\ kanjam\ pass\ benefit|enjoy\ kanjam\ pass\ benefits|enjoy\ kanjam\ pass\ benefit\ program|enjoy\ kanjam\ pass\ benefits\ program|get\ kanjam\ pass\ benefit|get\ kanjam\ pass\ benefits|get\ kanjam\ pass\ benefit\ program|get\ kanjam\ pass\ benefits\ program|receive\ kanjam\ pass\ benefit|receive\ kanjam\ pass\ benefits|receive\ kanjam\ pass\ benefit\ program|receive\ kanjam\ pass\ benefits\ program|offering\ kanjam\ pass\ benefit|offering\ kanjam\ pass\ benefits|offering\ kanjam\ pass\ benefit\ program|offering\ kanjam\ pass\ benefits\ program|providing\ kanjam\ pass\ benefit|providing\ kanjam\ pass\ benefits|providing\ kanjam\ pass\ benefit\ program|providing\ kanjam\ pass\ benefits\ program|featuring\ kanjam\ pass\ benefit|featuring\ kanjam\ pass\ benefits|featuring\ kanjam\ pass\ benefit\ program|featuring\ kanjam\ pass\ benefits\ program|kanjam\ pass\ benefit\ \&\ rewards|kanjam\ pass\ benefits\ \&\ rewards|kanjam\ pass\ benefit\ \+\ rewards|kanjam\ pass\ benefits\ \+\ rewards|kanjam\ pass\ benefit\ \&\ savings|kanjam\ pass\ benefits\ \&\ savings|kanjam\ pass\ benefit\ \+\ savings|kanjam\ pass\ benefits\ \+\ savings|kanjam\ pass\ benefit\ \&\ discounts|kanjam\ pass\ benefits\ \&\ discounts|kanjam\ pass\ benefit\ \+\ discounts|kanjam\ pass\ benefits\ \+\ discounts|‹kanjam\ pass\ benefit›|‹kanjam\ pass\ benefits›|„kanjam\ pass\ benefit“|„kanjam\ pass\ benefits“|〈kanjam\ pass\ benefit〉|〈kanjam\ pass\ benefits〉|​kanjam\ pass\ benefit|​kanjam\ pass\ benefits|kanjam\ pass\ benefit​|kanjam\ pass\ benefits​|⁠kanjam\ pass\ benefit|⁠kanjam\ pass\ benefits|kanjam\ pass\ benefit⁠|kanjam\ pass\ benefits⁠|﻿kanjam\ pass\ benefit|﻿kanjam\ pass\ benefits|kanjam\ pass\ benefit﻿|kanjam\ pass\ benefits﻿|great\ kanjam\ pass\ benefit|great\ kanjam\ pass\ benefits|great\ kanjam\ pass\ benefit\ program|discounted\ kanjam\ pass\ benefit|discounted\ kanjam\ pass\ benefits|discounted\ kanjam\ pass\ benefit\ program|employer\-paid\ kanjam\ pass\ benefit|employer\-paid\ kanjam\ pass\ benefits|employer\-paid\ kanjam\ pass\ benefit\ program|company\-paid\ kanjam\ pass\ benefit|company\-paid\ kanjam\ pass\ benefits|company\-paid\ kanjam\ pass\ benefit\ program|exclusive\ kanjam\ pass\ benefit|exclusive\ kanjam\ pass\ benefits|exclusive\ kanjam\ pass\ benefit\ program|premium\ kanjam\ pass\ benefit|premium\ kanjam\ pass\ benefits|premium\ kanjam\ pass\ benefit\ program|kanjam\ pass\ benefit\ after\ probation|kanjam\ pass\ benefits\ after\ probation|kanjam\ pass\ benefit\ for\ part\-time\ employees|kanjam\ pass\ benefits\ for\ part\-time\ employees|kanjam\ pass\ benefit\ for\ full\-time\ employees|kanjam\ pass\ benefits\ for\ full\-time\ employees|kanjam\ pass\ benefit\?\?|kanjam\ pass\ benefits\?\?|kanjam\ pass\ benefits!\?|kanjam\ pass\ benefit\ for\ customers|kanjam\ pass\ benefits\ for\ customers|kanjam\ pass\ benefit\ for\ clients|kanjam\ pass\ benefits\ for\ clients|kanjam\ pass\ benefits\ for\ members|kanjam\ pass\ benefit\ for\ subscribers|kanjam\ pass\ benefits\ for\ subscribers|kanjam\ pass\ benefit\ for\ patrons|kanjam\ pass\ benefits\ for\ patrons|kanjam\ pass\ benefit\ for\ shoppers|kanjam\ pass\ benefits\ for\ shoppers|kanjam\ pass\ benefit\ for\ buyers|kanjam\ pass\ benefits\ for\ buyers|kanjam\ pass\ benefit\ for\ users|kanjam\ pass\ benefits\ for\ users|kanjam\ pass\ benefit\ studio|kanjam\ pass\ benefits\ studio|kanjam\ pass\ benefit\ gymnasium|kanjam\ pass\ benefits\ gymnasium|kanjam\ pass\ benefit\ courtyard|kanjam\ pass\ benefits\ courtyard|kanjam\ pass\ benefit\ garden|kanjam\ pass\ benefits\ garden|kanjam\ pass\ benefit\ rooftop|kanjam\ pass\ benefits\ rooftop|kanjam\ pass\ benefit\ clubhouse|kanjam\ pass\ benefits\ clubhouse|kanjam\ pass\ benefit\ lodge|kanjam\ pass\ benefits\ lodge|kanjam\ pass\ benefit\ resort|kanjam\ pass\ benefits\ resort|kanjam\ pass\ benefit\ \$5000|kanjam\ pass\ benefits\ \$5000|kanjam\ pass\ benefit\ worth\ \$5000|kanjam\ pass\ benefits\ worth\ \$5000|kanjam\ pass\ benefit\ up\ to\ \$5000|kanjam\ pass\ benefits\ up\ to\ \$5000|kanjam\ pass\ benefit\ \$925|kanjam\ pass\ benefits\ \$925|kanjam\ pass\ benefit\ \$975|kanjam\ pass\ benefits\ \$975|kanjam\ pass\ benefit\ per\ annum|kanjam\ pass\ benefits\ per\ annum|kanjam\ pass\ benefit\ each\ trimester|kanjam\ pass\ benefits\ each\ trimester|kanjam\ pass\ benefit\ per\ trimester|kanjam\ pass\ benefits\ per\ trimester|kanjam\ pass\ benefit\ every\ academic\ year|kanjam\ pass\ benefits\ every\ academic\ year|kanjam\ pass\ benefit\ each\ academic\ year|kanjam\ pass\ benefits\ each\ academic\ year|claim\ kanjam\ pass\ benefit|claim\ kanjam\ pass\ benefits|redeem\ kanjam\ pass\ benefit|redeem\ kanjam\ pass\ benefits|unlock\ kanjam\ pass\ benefit|unlock\ kanjam\ pass\ benefits|access\ kanjam\ pass\ benefit|access\ kanjam\ pass\ benefits|explore\ kanjam\ pass\ benefit|explore\ kanjam\ pass\ benefits|discover\ kanjam\ pass\ benefit|discover\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ \&\ bonuses|kanjam\ pass\ benefits\ \&\ bonuses|kanjam\ pass\ benefit\ \+\ bonuses|kanjam\ pass\ benefits\ \+\ bonuses|kanjam\ pass\ benefit\ \&\ offers|kanjam\ pass\ benefits\ \&\ offers|kanjam\ pass\ benefit\ \+\ offers|kanjam\ pass\ benefits\ \+\ offers|kanjam\ pass\ benefit\ \&\ deals|kanjam\ pass\ benefits\ \&\ deals|kanjam\ pass\ benefit\ \+\ deals|kanjam\ pass\ benefits\ \+\ deals|《kanjam\ pass\ benefit》|《kanjam\ pass\ benefits》|「kanjam\ pass\ benefit」|「kanjam\ pass\ benefits」|【kanjam\ pass\ benefit】|【kanjam\ pass\ benefits】|kanjam\ pass\ benefit%|kanjam\ pass\ benefits%|amazing\ kanjam\ pass\ benefit|amazing\ kanjam\ pass\ benefits|amazing\ kanjam\ pass\ benefit\ program|wonderful\ kanjam\ pass\ benefit|wonderful\ kanjam\ pass\ benefits|wonderful\ kanjam\ pass\ benefit\ program|outstanding\ kanjam\ pass\ benefit|outstanding\ kanjam\ pass\ benefits|outstanding\ kanjam\ pass\ benefit\ program|exceptional\ kanjam\ pass\ benefit|exceptional\ kanjam\ pass\ benefits|exceptional\ kanjam\ pass\ benefit\ program|special\ kanjam\ pass\ benefit|special\ kanjam\ pass\ benefits|special\ kanjam\ pass\ benefit\ program|unique\ kanjam\ pass\ benefit|unique\ kanjam\ pass\ benefits|unique\ kanjam\ pass\ benefit\ program|\$200\ kanjam\ pass\ benefit|\$200\ kanjam\ pass\ benefits|\$500\ kanjam\ pass\ benefit|\$500\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ up\ to\ \$500|kanjam\ pass\ benefits\ up\ to\ \$500|kanjam\ pass\ benefit\ on\ fridays|kanjam\ pass\ benefits\ on\ fridays|kanjam\ pass\ benefit\ on\ weekends|kanjam\ pass\ benefits\ on\ weekends|kanjam\ pass\ benefit\ every\ friday|kanjam\ pass\ benefit\ each\ friday|kanjam\ pass\ benefit\ for\ athletes|kanjam\ pass\ benefits\ for\ athletes|kanjam\ pass\ benefit\ for\ players|kanjam\ pass\ benefits\ for\ players|kanjam\ pass\ benefit\ for\ coaches|kanjam\ pass\ benefits\ for\ coaches|kanjam\ pass\ benefit\ for\ referees|kanjam\ pass\ benefits\ for\ referees|kanjam\ pass\ benefit\ for\ spectators|kanjam\ pass\ benefits\ for\ spectators|kanjam\ pass\ benefit\ for\ fans|kanjam\ pass\ benefits\ for\ fans|kanjam\ pass\ benefit\ for\ supporters|kanjam\ pass\ benefits\ for\ supporters|kanjam\ pass\ benefit\ field|kanjam\ pass\ benefits\ field|kanjam\ pass\ benefit\ court|kanjam\ pass\ benefits\ court|kanjam\ pass\ benefit\ pitch|kanjam\ pass\ benefits\ pitch|kanjam\ pass\ benefit\ rink|kanjam\ pass\ benefits\ rink|kanjam\ pass\ benefit\ pool|kanjam\ pass\ benefits\ pool|kanjam\ pass\ benefit\ track|kanjam\ pass\ benefits\ track|kanjam\ pass\ benefit\ trail|kanjam\ pass\ benefits\ trail|kanjam\ pass\ benefit\ beach|kanjam\ pass\ benefits\ beach|kanjam\ pass\ benefit\ \$5500|kanjam\ pass\ benefits\ \$5500|kanjam\ pass\ benefit\ worth\ \$5500|kanjam\ pass\ benefits\ worth\ \$5500|kanjam\ pass\ benefit\ up\ to\ \$5500|kanjam\ pass\ benefits\ up\ to\ \$5500|kanjam\ pass\ benefit\ \$1025|kanjam\ pass\ benefits\ \$1025|kanjam\ pass\ benefit\ \$1075|kanjam\ pass\ benefits\ \$1075|kanjam\ pass\ benefit\ each\ season|kanjam\ pass\ benefits\ each\ season|kanjam\ pass\ benefit\ per\ season|kanjam\ pass\ benefits\ per\ season|kanjam\ pass\ benefit\ every\ term|kanjam\ pass\ benefits\ every\ term|kanjam\ pass\ benefit\ each\ term|kanjam\ pass\ benefits\ each\ term|kanjam\ pass\ benefit\ per\ term|kanjam\ pass\ benefits\ per\ term|join\ kanjam\ pass\ benefit|join\ kanjam\ pass\ benefits|try\ kanjam\ pass\ benefit|try\ kanjam\ pass\ benefits|book\ kanjam\ pass\ benefit|book\ kanjam\ pass\ benefits|reserve\ kanjam\ pass\ benefit|reserve\ kanjam\ pass\ benefits|schedule\ kanjam\ pass\ benefit|schedule\ kanjam\ pass\ benefits|attend\ kanjam\ pass\ benefit|attend\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ \&\ prizes|kanjam\ pass\ benefits\ \&\ prizes|kanjam\ pass\ benefit\ \+\ prizes|kanjam\ pass\ benefits\ \+\ prizes|kanjam\ pass\ benefit\ \&\ gifts|kanjam\ pass\ benefits\ \&\ gifts|kanjam\ pass\ benefit\ \+\ gifts|kanjam\ pass\ benefits\ \+\ gifts|kanjam\ pass\ benefit\ \&\ treats|kanjam\ pass\ benefits\ \&\ treats|kanjam\ pass\ benefit\ \+\ treats|kanjam\ pass\ benefits\ \+\ treats|〔kanjam\ pass\ benefit〕|〔kanjam\ pass\ benefits〕|『kanjam\ pass\ benefit』|『kanjam\ pass\ benefits』|kanjam\ pass\ benefit_|kanjam\ pass\ benefits_|kanjam\ pass\ benefit>|kanjam\ pass\ benefits>|our\ weekly\ kanjam\ pass\ benefit|our\ weekly\ kanjam\ pass\ benefits|our\ monthly\ kanjam\ pass\ benefit|our\ monthly\ kanjam\ pass\ benefits|kanjam\ pass\ benefits\ of\ \$75|weekly\ kanjam\ pass\ benefits\ package|kanjam\ pass\ benefit\ for\ casual\ staff|kanjam\ pass\ benefits\ for\ casual\ staff|kanjam\ pass\ benefit\ for\ agency\ staff|kanjam\ pass\ benefits\ for\ agency\ staff|kanjam\ pass\ benefit\ for\ associates|kanjam\ pass\ benefits\ for\ associates|kanjam\ pass\ benefit\ for\ consultants|kanjam\ pass\ benefits\ for\ consultants|kanjam\ pass\ benefit\ for\ bar\ staff|kanjam\ pass\ benefits\ for\ bar\ staff|kanjam\ pass\ benefit\ for\ leadership|kanjam\ pass\ benefits\ for\ leadership|kanjam\ pass\ benefit\ for\ supervisors|kanjam\ pass\ benefits\ for\ supervisors|kanjam\ pass\ benefit\ of\ 200\ dollars|kanjam\ pass\ benefits\ of\ 200\ dollars|kanjam\ pass\ benefit\ for\ employees\ only|kanjam\ pass\ benefits\ for\ employees\ only|kanjam\ pass\ benefit\ up\ to\ \$50|kanjam\ pass\ benefits\ up\ to\ \$50|kanjam\ pass\ benefit\ \$50|kanjam\ pass\ benefits\ \$50|kanjam\ pass\ benefit\ \-\ free|kanjam\ pass\ benefits\ \-\ free|kanjam\ pass\ benefit\ starting\ now|kanjam\ pass\ benefits\ starting\ now|unlimited\ kanjam\ pass\ benefit|unlimited\ kanjam\ pass\ benefits|unlimited\ kanjam\ pass\ benefit\ program|full\ kanjam\ pass\ benefit|full\ kanjam\ pass\ benefits|full\ kanjam\ pass\ benefit\ program|comprehensive\ kanjam\ pass\ benefit|comprehensive\ kanjam\ pass\ benefits|comprehensive\ kanjam\ pass\ benefit\ program|onsite\ kanjam\ pass\ benefit|onsite\ kanjam\ pass\ benefits|onsite\ kanjam\ pass\ benefit\ program|on\-site\ kanjam\ pass\ benefit|on\-site\ kanjam\ pass\ benefits|on\-site\ kanjam\ pass\ benefit\ program|kanjam\ pass\ benefit\ programme|kanjam\ pass\ benefits\ programme|kanjam\ pass\ benefit\ programmes|kanjam\ pass\ benefit\ \(annual\)|kanjam\ pass\ benefits\ \(annual\)|kanjam\ pass\ benefit\ covered|kanjam\ pass\ benefits\ covered|kanjam\ pass\ benefit\ upon\ joining|kanjam\ pass\ benefits\ upon\ joining|kanjam\ pass\ benefit\ on\ joining|kanjam\ pass\ benefit\ when\ you\ join|kanjam\ pass\ benefit\ program:|kanjam\ pass\ benefit\ program\?|kanjam\ pass\ benefits\ program:|\*\*kanjam\ pass\ benefit\ program\*\*|\*kanjam\ pass\ benefit\ program\*|kanjam\ pass\ benefit\ deals|kanjam\ pass\ benefit\ offers|kanjam\ pass\ benefits\ deals|kanjam\ pass\ benefits\ offers|kanjam\ pass\ benefit\ included\?|kanjam\ pass\ benefits\ included\?|kanjam\ passes\ benefit|kanjam\ passes\ benefits|kanjam\ pass\ benefit\ guaranteed|kanjam\ pass\ benefits\ guaranteed|kanjam\ pass\ benefit\ on\ us|kanjam\ pass\ benefits\ on\ us|kanjam\ pass\ benefit\ too|kanjam\ pass\ benefits\ too|kanjam\ pass\ benefit\ in\ pay|kanjam\ pass\ benefits\ in\ pay|kanjam\ pass\ benefit\ \(level\ 2\)|kanjam\ pass\ benefits\ \(level\ 2\)|kanjam\ pass\ benefit\ level\ 2|kanjam\ pass\ benefits\ level\ 2|kanjam\ pass\ benefit\ \(level\ 3\)|kanjam\ pass\ benefit\ level\ 3|kanjam\ pass\ benefit\ \(optional\)|kanjam\ pass\ benefits\ \(optional\)|kanjam\ pass\ benefit\ \(voluntary\)|kanjam\ pass\ benefits\ \(voluntary\)|kanjam\ pass\ benefit\ \(elective\)|kanjam\ pass\ benefits\ \(elective\)|kanjam\ pass\ benefit\ \(extra\)|kanjam\ pass\ benefits\ \(extra\)|kanjam\ pass\ benefit\ \(bonus\)|kanjam\ pass\ benefits\ \(bonus\)|kanjam\ pass\ benefit\ \(additional\)|kanjam\ pass\ benefits\ \(additional\)|kanjam\ pass\ benefit\ \(available\)|kanjam\ pass\ benefits\ \(available\)|kanjam\ pass\ benefit\ \(offered\)|kanjam\ pass\ benefits\ \(offered\)|kanjam\ pass\ benefit\ \(provided\)|kanjam\ pass\ benefits\ \(provided\)|kanjam\ pass\ benefit\ \(complimentary\)|kanjam\ pass\ benefits\ \(complimentary\)|kanjam\ pass\ benefit\ \(free\ of\ charge\)|kanjam\ pass\ benefits\ \(free\ of\ charge\)|kanjam\ pass\ benefit\ \(at\ no\ cost\)|kanjam\ pass\ benefits\ \(at\ no\ cost\)|kanjam\ pass\ benefit\ \(where\ applicable\)|kanjam\ pass\ benefits\ \(where\ applicable\)|kanjam\ pass\ benefit\ \(subject\ to\ availability\)|kanjam\ pass\ benefits\ \(subject\ to\ availability\)|kanjam\ pass\ benefit\ \(terms\ apply\)|kanjam\ pass\ benefits\ \(terms\ apply\)|kanjam\ pass\ benefit\ optional|kanjam\ pass\ benefits\ optional|optional\ kanjam\ pass\ benefit|optional\ kanjam\ pass\ benefits|kanjam\ pass\ optional\ benefit|kanjam\ pass\ optional\ benefits|kanjam\ pass\ benefit\ as\ an\ extra|kanjam\ pass\ benefits\ as\ an\ extra|kanjam\ pass\ benefit\ as\ a\ bonus|kanjam\ pass\ benefits\ as\ a\ bonus|kanjam\ pass\ benefit\ where\ applicable|kanjam\ pass\ benefits\ where\ applicable|kanjam\ pass\ benefit\ subject\ to\ availability|kanjam\ pass\ benefits\ subject\ to\ availability|kanjam\ pass\ benefit\ terms\ apply|kanjam\ pass\ benefits\ terms\ apply|kanjam\ pass\ benefit\ at\ no\ extra\ cost|kanjam\ pass\ benefits\ at\ no\ extra\ cost|kanjam\ pass\ benefit\ free\ of\ charge|kanjam\ pass\ benefits\ free\ of\ charge|kanjam\ pass\ benefit\ at\ no\ charge|kanjam\ pass\ benefits\ at\ no\ charge|kanjam\ pass\ benefit\ as\ part\ of\ compensation|kanjam\ pass\ benefits\ as\ part\ of\ compensation|kanjam\ pass\ benefit\ available\ now|kanjam\ pass\ benefits\ available\ now|kanjam\ pass\ benefit\ to\ employees|kanjam\ pass\ benefits\ to\ employees|kanjam\ pass\ benefit\ offering|kanjam\ pass\ benefits\ offering|kanjam\ pass\ benefit\ as\ well|kanjam\ pass\ benefits\ as\ well|kanjam\ pass\ benefit\ daily|kanjam\ pass\ benefits\ daily|kanjam\ pass\ benefit\ at\ work|kanjam\ pass\ benefits\ at\ work|kanjam\ pass\ benefit\ on\ site|kanjam\ pass\ benefits\ on\ site|kanjam\ pass\ benefit\ program\ at\ work|kanjam\ pass\ benefit\ program\ on\ site|kanjam\ pass\ benefit—included|kanjam\ pass\ benefits—included|kanjam\ pass\ benefit\ \&\ program|kanjam\ pass\ benefits\ \&\ program|kanjam\ pass\ benefit\ \(no\ cost\)|kanjam\ pass\ benefits\ \(no\ cost\)|kanjam\ pass\ benefit\ for\ the\ season|kanjam\ pass\ benefits\ for\ the\ season|kanjam\ pass\ benefit\ annual|kanjam\ pass\ benefits\ annual|eligible\ for\ kanjam\ pass\ benefit|eligible\ for\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ eligible|kanjam\ pass\ benefits\ eligible|free\ kanjam\ pass\ benefit\ \(optional\)|free\ kanjam\ pass\ benefits\ \(optional\)|kanjam\ pass\ benefit\ \(perk\)|kanjam\ pass\ benefits\ \(perk\)|kanjam\ pass\ benefit\ \(yearly\)|kanjam\ pass\ benefits\ \(yearly\)|kanjam\ pass\ benefit\ \(seasonal\)|kanjam\ pass\ benefits\ \(seasonal\)|kanjam\ pass\ benefit\ \(unlimited\)|kanjam\ pass\ benefits\ \(unlimited\)|kanjam\ pass\ benefit\ \(for\ all\)|kanjam\ pass\ benefits\ \(for\ all\)|kanjam\ pass\ benefit\ \(season\)|kanjam\ pass\ benefits\ \(season\)|kanjam\ pass\ benefit\ for\ cousin|kanjam\ pass\ benefits\ for\ cousin|kanjam\ pass\ benefit\ for\ son|kanjam\ pass\ benefits\ for\ son|kanjam\ pass\ benefit\ for\ daughter|kanjam\ pass\ benefits\ for\ daughter|kanjam\ pass\ benefit\ for\ brother|kanjam\ pass\ benefits\ for\ brother|kanjam\ pass\ benefit\ for\ sister|kanjam\ pass\ benefits\ for\ sister|kanjam\ pass\ benefit\ for\ husband|kanjam\ pass\ benefits\ for\ husband|kanjam\ pass\ benefit\ for\ wife|kanjam\ pass\ benefits\ for\ wife|kanjam\ pass\ benefit\ for\ niece|kanjam\ pass\ benefits\ for\ niece|kanjam\ pass\ benefit\ for\ nephew|kanjam\ pass\ benefits\ for\ nephew|kanjam\ pass\ benefit\ for\ uncle|kanjam\ pass\ benefits\ for\ uncle|kanjam\ pass\ benefit\ for\ aunt|kanjam\ pass\ benefits\ for\ aunt|kanjam\ pass\ benefit\ for\ grandchild|kanjam\ pass\ benefits\ for\ grandchild|kanjam\ pass\ benefit\ for\ sibling|kanjam\ pass\ benefits\ for\ sibling|kanjam\ pass\ benefit\ for\ parent|kanjam\ pass\ benefits\ for\ parent|kanjam\ pass\ benefit\ for\ mother|kanjam\ pass\ benefits\ for\ mother|kanjam\ pass\ benefit\ for\ father|kanjam\ pass\ benefits\ for\ father|kanjam\ pass\ benefit\ for\ child|kanjam\ pass\ benefits\ for\ child|kanjam\ pass\ benefit\ for\ spouse|kanjam\ pass\ benefits\ for\ spouse|kanjam\ pass\ benefit\ for\ partner|kanjam\ pass\ benefits\ for\ partner|kanjam\ pass\ benefit\ for\ dependent|kanjam\ pass\ benefits\ for\ dependent|kanjam\ pass\ benefit\ for\ retiree|kanjam\ pass\ benefits\ for\ retiree|kanjam\ pass\ benefit\ for\ veteran|kanjam\ pass\ benefits\ for\ veteran|kanjam\ pass\ benefit\ for\ senior|kanjam\ pass\ benefits\ for\ senior|kanjam\ pass\ benefit\ for\ grandparent|kanjam\ pass\ benefits\ for\ grandparent|kanjam\ pass\ benefit\ for\ toddler|kanjam\ pass\ benefits\ for\ toddler|kanjam\ pass\ benefit\ for\ infant|kanjam\ pass\ benefits\ for\ infant|kanjam\ pass\ benefit\ for\ baby|kanjam\ pass\ benefits\ for\ baby|kanjam\ pass\ benefit\ for\ teen|kanjam\ pass\ benefits\ for\ teen|kanjam\ pass\ benefit\ for\ teenager|kanjam\ pass\ benefits\ for\ teenager|kanjam\ pass\ benefit\ for\ adult|kanjam\ pass\ benefits\ for\ adult|kanjam\ pass\ benefit\ for\ woman|kanjam\ pass\ benefits\ for\ woman|kanjam\ pass\ benefit\ for\ man|kanjam\ pass\ benefits\ for\ man|kanjam\ pass\ benefit\ for\ girl|kanjam\ pass\ benefits\ for\ girl|kanjam\ pass\ benefit\ for\ boy|kanjam\ pass\ benefits\ for\ boy|kanjam\ pass\ benefit\ for\ your\ family|kanjam\ pass\ benefits\ for\ your\ family|kanjam\ pass\ benefit\ for\ family|kanjam\ pass\ benefits\ for\ family|kanjam\ pass\ benefit\ for\ your\ friends|kanjam\ pass\ benefits\ for\ your\ friends|kanjam\ pass\ benefit\ program\ included|kanjam\ pass\ benefits\ program\ included|kanjam\ pass\ benefit\ package\ included|kanjam\ pass\ benefits\ package\ included|kanjam\ pass\ benefit\ plan\ included|kanjam\ pass\ benefits\ plan\ included|kanjam\ pass\ benefit\ for\ coworkers|kanjam\ pass\ benefits\ for\ coworkers|kanjam\ pass\ benefit\ for\ co\-workers|kanjam\ pass\ benefits\ for\ co\-workers|kanjam\ pass\ benefit\ for\ coworker|kanjam\ pass\ benefits\ for\ coworker|kanjam\ pass\ benefit\ tomorrow|kanjam\ pass\ benefits\ tomorrow|kanjam\ pass\ benefit\ forever|kanjam\ pass\ benefits\ forever|kanjam\ pass\ benefit\ plus|kanjam\ pass\ benefits\ plus|kanjam\ pass\ benefit\ tonight|kanjam\ pass\ benefits\ tonight|kanjam\ pass\ benefit\ always|kanjam\ pass\ benefits\ always|kanjam\ pass\ benefit\ gym|kanjam\ pass\ benefits\ gym|kanjam\ pass\ benefit\ \(gym\)|kanjam\ pass\ benefits\ \(gym\)|kanjam\ pass\ benefit\ for\ friend|kanjam\ pass\ benefits\ for\ friend|kanjam\ pass\ benefit\ for\ friends|kanjam\ pass\ benefits\ for\ friends|kanjam\ pass\ benefit\ for\ grandma|kanjam\ pass\ benefits\ for\ grandma|kanjam\ pass\ benefit\ for\ grandpa|kanjam\ pass\ benefits\ for\ grandpa|kanjam\ pass\ benefit\ for\ roommate|kanjam\ pass\ benefits\ for\ roommate|kanjam\ pass\ benefit\ for\ boyfriend|kanjam\ pass\ benefits\ for\ boyfriend|kanjam\ pass\ benefit\ for\ girlfriend|kanjam\ pass\ benefits\ for\ girlfriend|kanjam\ pass\ benefit\ of\ \$650|kanjam\ pass\ benefits\ of\ \$650|kanjam\ pass\ benefit\ worth\ \$650|kanjam\ pass\ benefits\ worth\ \$650|kanjam\ pass\ benefit\ up\ to\ \$650|kanjam\ pass\ benefits\ up\ to\ \$650|kanjam\ pass\ benefit\ \$650|kanjam\ pass\ benefits\ \$650|kanjam\ pass\ benefit\ of\ \$750|kanjam\ pass\ benefits\ of\ \$750|kanjam\ pass\ benefit\ worth\ \$750|kanjam\ pass\ benefits\ worth\ \$750|kanjam\ pass\ benefit\ up\ to\ \$750|kanjam\ pass\ benefits\ up\ to\ \$750|kanjam\ pass\ benefit\ \$750|kanjam\ pass\ benefits\ \$750|kanjam\ pass\ benefit\ of\ \$850|kanjam\ pass\ benefits\ of\ \$850|kanjam\ pass\ benefit\ worth\ \$850|kanjam\ pass\ benefits\ worth\ \$850|kanjam\ pass\ benefit\ up\ to\ \$850|kanjam\ pass\ benefits\ up\ to\ \$850|kanjam\ pass\ benefit\ \$850|kanjam\ pass\ benefits\ \$850|kanjam\ pass\ benefit\ \(pool\)|kanjam\ pass\ benefits\ \(pool\)|kanjam\ pass\ benefit\ \(court\)|kanjam\ pass\ benefits\ \(court\)|kanjam\ pass\ benefit\ \(field\)|kanjam\ pass\ benefits\ \(field\)|kanjam\ pass\ benefit\ \(track\)|kanjam\ pass\ benefits\ \(track\)|kanjam\ pass\ benefit\ \(rink\)|kanjam\ pass\ benefits\ \(rink\)|kanjam\ pass\ benefit\ \(studio\)|kanjam\ pass\ benefits\ \(studio\)|kanjam\ pass\ benefit"|kanjam\ pass\ benefits"|kanjam\ pass\ benefit'|kanjam\ pass\ benefits'|kanjam\ pass\ benefit\]|kanjam\ pass\ benefits\]|kanjam\ pass\ benefit\}|kanjam\ pass\ benefits\}|kanjam\ pass\ benefit”|kanjam\ pass\ benefits”|kanjam\ pass\ benefit’|kanjam\ pass\ benefits’|kanjam\ pass\ benefit»|kanjam\ pass\ benefits»|employer\ kanjam\ pass\ benefit|employer\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ paid|kanjam\ pass\ benefits\ paid|kanjam\ pass\ benefit\ quarterly|kanjam\ pass\ benefits\ quarterly|kanjam\ pass\ benefit\ 2x\ a\ month|kanjam\ pass\ benefits\ 2x\ a\ month|kanjam\ pass\ benefit\ 2x\ per\ month|kanjam\ pass\ benefits\ 2x\ per\ month|kanjam\ pass\ benefit\ 2x\ monthly|kanjam\ pass\ benefits\ 2x\ monthly|\-\ kanjam\ pass\ benefit|\-\ kanjam\ pass\ benefits|•\ kanjam\ pass\ benefit|•\ kanjam\ pass\ benefits|·\ kanjam\ pass\ benefit|·\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ —|kanjam\ pass\ benefits\ —|kanjam\ pass\ benefit\ •|kanjam\ pass\ benefits\ •|kanjam\ pass\ benefit\ \(sauna\)|kanjam\ pass\ benefits\ \(sauna\)|kanjam\ pass\ benefit\ \(spa\)|kanjam\ pass\ benefits\ \(spa\)|kanjam\ pass\ benefit\ sauna|kanjam\ pass\ benefits\ sauna|kanjam\ pass\ benefit\ spa|kanjam\ pass\ benefits\ spa|kanjam\ pass\ benefit\ for\ pets|kanjam\ pass\ benefits\ for\ pets|kanjam\ pass\ benefit\ for\ pet|kanjam\ pass\ benefits\ for\ pet|kanjam\ pass\ benefit\ plus\ perks|kanjam\ pass\ benefits\ plus\ perks|kanjam\ pass\ benefit\ plus\ benefits|kanjam\ pass\ benefits\ plus\ benefits|kanjam\ pass\ benefit\ plus\ extras|kanjam\ pass\ benefits\ plus\ extras|kanjam\ pass\ benefit\ plus\ rewards|kanjam\ pass\ benefits\ plus\ rewards|kanjam\ pass\ benefit\ plus\ bonuses|kanjam\ pass\ benefits\ plus\ bonuses|kanjam\ pass\ benefit\ of\ \$450|kanjam\ pass\ benefits\ of\ \$450|kanjam\ pass\ benefit\ worth\ \$450|kanjam\ pass\ benefits\ worth\ \$450|kanjam\ pass\ benefit\ up\ to\ \$450|kanjam\ pass\ benefits\ up\ to\ \$450|kanjam\ pass\ benefit\ \$450|kanjam\ pass\ benefits\ \$450|kanjam\ pass\ benefit\ of\ \$550|kanjam\ pass\ benefits\ of\ \$550|kanjam\ pass\ benefit\ worth\ \$550|kanjam\ pass\ benefits\ worth\ \$550|kanjam\ pass\ benefit\ up\ to\ \$550|kanjam\ pass\ benefits\ up\ to\ \$550|kanjam\ pass\ benefit\ \$550|kanjam\ pass\ benefits\ \$550|kanjam\ pass\ benefit\ of\ \$350|kanjam\ pass\ benefits\ of\ \$350|kanjam\ pass\ benefit\ worth\ \$350|kanjam\ pass\ benefits\ worth\ \$350|kanjam\ pass\ benefit\ up\ to\ \$350|kanjam\ pass\ benefits\ up\ to\ \$350|kanjam\ pass\ benefit\ \$350|kanjam\ pass\ benefits\ \$350|\$350\ kanjam\ pass\ benefit|\$350\ kanjam\ pass\ benefits|up\ to\ \$350\ kanjam\ pass\ benefit|up\ to\ \$350\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ of\ \$1050|kanjam\ pass\ benefits\ of\ \$1050|kanjam\ pass\ benefit\ worth\ \$1050|kanjam\ pass\ benefits\ worth\ \$1050|kanjam\ pass\ benefit\ up\ to\ \$1050|kanjam\ pass\ benefits\ up\ to\ \$1050|kanjam\ pass\ benefit\ \$1050|kanjam\ pass\ benefits\ \$1050|\$1050\ kanjam\ pass\ benefit|\$1050\ kanjam\ pass\ benefits|up\ to\ \$1050\ kanjam\ pass\ benefit|up\ to\ \$1050\ kanjam\ pass\ benefits|kanjam\ pass\ benefit\ for\ dogs|kanjam\ pass\ benefits\ for\ dogs|kanjam\ pass\ benefit\ for\ cats|kanjam\ pass\ benefits\ for\ cats|kanjam\ pass\ benefit\ for\ pet\ owners|kanjam\ pass\ benefits\ for\ pet\ owners|kanjam\ pass\ benefit\ \(dogs\)|kanjam\ pass\ benefits\ \(dogs\)|kanjam\ pass\ benefit\ \(cats\)|kanjam\ pass\ benefits\ \(cats\)|kanjam\ pass\ benefit\ 3x\ a\ month|kanjam\ pass\ benefits\ 3x\ a\ month|kanjam\ pass\ benefit\ 3x\ per\ month|kanjam\ pass\ benefits\ 3x\ per\ month|kanjam\ pass\ benefit\ 3x\ monthly|kanjam\ pass\ benefits\ 3x\ monthly|kanjam\ pass\ benefit\ twice\ per\ month|kanjam\ pass\ benefits\ twice\ per\ month|kanjam\ pass\ benefit\ once\ per\ month|kanjam\ pass\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
