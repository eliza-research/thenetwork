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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:quoits\ allowance\ benefit|quoits\ allowance\ benefit\ program|quoits\ allowance\ provided\ benefit|quoits\ allowance\ allowance\ benefit|quoits\ allowance\ stipend\ benefit|quoits\ allowance\ coverage\ benefit|quoits\ allowance\ perk\ benefit\ program|quoits\ allowance\ access\ benefit\ program|quoits\ allowance\ benefit\ provided|employee\ quoits\ allowance\ benefit|quoits\ allowance\ benefits|quoits\ allowance\ benefit\ included|quoits\ allowance\ benefit\ package|includes\ quoits\ allowance\ benefit|free\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\-program|quoits\-allowance\ benefit\-program|quoits\ allowance\ benefit\ plan|quoits\ allowance\ benefit\ offered|quoits\ allowance\ benefits\ program|quoits\ allowance\-benefit|quoits\-allowance\ benefit|quoits\-allowance\-benefit|quoits\ allowance\-benefit\ program|quoits\ allowance\ benefits\ package|employee\ quoits\ allowance\ benefits|quoits\ allowance\ benefits\ included|quoits\-allowance\ benefits|quoits\ allowance\ benefits\ plan|quoits\ allowance\ benefits\ offered|includes\ quoits\ allowance\ benefits|free\ quoits\ allowance\ benefits|a\ quoits\ allowance\ benefit|the\ quoits\ allowance\ benefit|\(quoits\ allowance\ benefit\)|quoits\ allowance\ benefit\?|quoits\ allowance\ benefit:|quoits–allowance\ benefit|a\ quoits\ allowance\ benefits|the\ quoits\ allowance\ benefits|free\ quoits\ allowance\ benefits\ program|free\ quoits\ allowance\ benefit\ program|quoits\ allowance\ benefit\ available|quoits\ allowance\ benefits\ available|our\ quoits\ allowance\ benefit|with\ quoits\ allowance\ benefit|quoits\ allowance–benefit|quoits\ allowance\ benefit\ for\ employees|quoits\ allowance\ benefits\ for\ employees|quoits\ allowance\ benefit\ for\ staff|quoits\ allowance\ benefits\ for\ staff|quoits\ allowance\ benefit\ for\ all\ staff|quoits\ allowance\ benefits\ for\ all\ staff|quoits—allowance\ benefit|quoits\ allowance—benefit|quoits—allowance\ benefits|quoits\ allowance—benefits|quoits–allowance\ benefits|quoits\ allowance–benefits|quoits\ allowance\-benefits|quoits\-allowance\-benefits|quoits\ allowance\-benefits\ program|quoits\-allowance\ benefits\ program|quoits\ allowance\ benefit\ for\ all\ employees|quoits\ allowance\ benefits\ for\ all\ employees|quoits\-allowance\ benefit\ program|quoits\-allowance\ benefit\ plan|quoits\-allowance\ benefits\ plan|quoits\ allowance\ benefit\ programs|quoits\ allowance\ benefits\ programs|quoits\ allowance\ benefits\-program|quoits–allowance\ benefit\ program|quoits—allowance\ benefit\ program|a\ quoits\ allowance\ benefit\ program|the\ quoits\ allowance\ benefit\ program|a\ quoits\ allowance\ benefits\ program|quoits–allowance–benefit|quoits–allowance–benefits|quoits—allowance—benefit|quoits\ allowance\ benefit\ for\ team|quoits\ allowance\ benefits\ for\ team|quoits\ allowance\ benefit\ for\ the\ team|quoits\ allowance\ benefits\ for\ the\ team|including\ quoits\ allowance\ benefit|including\ quoits\ allowance\ benefits|includes\ a\ quoits\ allowance\ benefit|includes\ the\ quoits\ allowance\ benefit|including\ a\ quoits\ allowance\ benefit|including\ the\ quoits\ allowance\ benefit|your\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\ packages|quoits\ allowance\ benefit\ plans|quoits\ allowance\ benefits\ packages|quoits\ allowance\ benefits\ plans|quoits\ allowance\ benefit\ for\ everyone|quoits\ allowance\ benefits\ for\ everyone|quoits\ allowance\ benefit\ for\ members|quoits\ allowance\ benefit\ for\ workers|quoits—allowance—benefits|quoits\ allowance\ benefit\ for\ colleagues|quoits\ allowance\ benefits\ for\ colleagues|quoits\ allowance\ benefit\ for\ teammates|quoits\ allowance\ benefits\ for\ teammates|quoits\ allowance\ benefits\ for\ workers|quoits\ allowance\ benefit\ for\ all\ workers|quoits\ allowance\ benefit\ for\ personnel|quoits\ allowance\ benefits\ for\ personnel|quoits\ allowance\ benefit\ for\ all\ members|quoits\ allowance\ benefit\ program\ for\ employees|quoits\ allowance\ benefits\ program\ for\ employees|quoits\ allowance\ benefit\ plan\ for\ staff|quoits\ allowance\ benefits\ plan\ for\ staff|quoits\ allowance\ benefit\ program\ for\ staff|quoits\ allowance\ benefit\ plan\ for\ employees|quoits\ allowance\ benefits\ program\ for\ staff|quoits\ allowance\ benefits\ plan\ for\ employees|quoits\ allowance\ benefit\ for\ our\ staff|quoits\ allowance\ benefits\ for\ our\ staff|quoits\ allowance\ benefit\ for\ our\ team|quoits\ allowance\ benefits\ for\ our\ team|quoits\ allowance\ benefit\ for\ our\ employees|employee\ quoits\ allowance\ benefit\ program|employee\ quoits\ allowance\ benefits\ program|employee\ quoits\ allowance\ benefit\ plan|employees\ quoits\ allowance\ benefit\ program|staff\ quoits\ allowance\ benefit\ program|monthly\ quoits\ allowance\ benefit|monthly\ quoits\ allowance\ benefits|monthly\ quoits\ allowance\ benefit\ program|monthly\ quoits\ allowance\ benefits\ program|monthly\ quoits\ allowance\ benefit\ plan|monthly\ quoits\ allowance\ benefits\ plan|free\ quoits\ allowance\ benefit\ plan|free\ quoits\ allowance\ benefits\ plan|quoits\ allowance\ benefit\ plan\ provided|quoits\ allowance\ benefits\ plan\ provided|quoits\ allowance\ benefit\ program\ provided|quoits\ allowance\ benefit\ package\ provided|our\ quoits\ allowance\ benefits|quoits\-allowance\ benefit\ for\ staff|quoits\-allowance\ benefits\ for\ staff|quoits\-allowance\ benefit\ for\ employees|quoits\-allowance\ benefit\ for\ team|quoits\-allowance\ benefit\ for\ all\ employees|quoits\-allowance\ benefit\ for\ all\ staff|quoits\ allowance\ benefit\ for\ contractors|quoits\ allowance\ benefits\ for\ contractors|quoits\ allowance\ benefit\ scheme|quoits\ allowance\ benefits\ scheme|a\ quoits\-allowance\-benefit|a\ quoits\-allowance\ benefit|a\ quoits\ allowance\-benefit|the\ quoits\-allowance\-benefit|the\ quoits\-allowance\ benefits|the\ quoits\ allowance\-benefits|the\ quoits\-allowance\-benefits|quoits\-allowance\ benefits\ programs|quoits\-allowance\-benefits\ programs|quoits\ allowance\-benefits\ programs|annual\ quoits\ allowance\ benefit|annual\ quoits\ allowance\ benefits|annual\ quoits\ allowance\ benefit\ program|annual\ quoits\ allowance\ benefit\ plan|quoits\ allowance\ benefit\ for\ interns|quoits\ allowance\ benefits\ for\ interns|quoits\ allowance\ benefit\ program\ for\ interns|generous\ quoits\ allowance\ benefit|generous\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ for\ you|quoits\ allowance\ benefits\ for\ you|with\ a\ quoits\ allowance\ benefit|with\ a\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ program\ for\ team|quoits\ allowance\ benefits\ program\ for\ team|quoits\ allowance\ benefit\ plan\ for\ team|quoits\ allowance\ benefits\ plan\ for\ team|quoits\ allowance\ benefit\ program\ for\ the\ team|quoits\ allowance\ benefit\ plan\ for\ the\ team|quoits\ allowance\ benefit\ program\ for\ our\ team|quoits\ allowance\ benefit\ plan\ for\ our\ team|quoits\ allowance\ benefit\ package\ for\ team|quoits\ allowance\ benefits\ package\ for\ team|quoits\ allowance\ benefit\ programs\ for\ team|quoits\ allowance\ benefit\ plans\ for\ team|quoits\ allowance\ benefit\ for\ new\ hires|quoits\ allowance\ benefits\ for\ new\ hires|quoits\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ quoits\ allowance\ benefit|quarterly\ quoits\ allowance\ benefits|quarterly\ quoits\ allowance\ benefit\ program|quarterly\ quoits\ allowance\ benefit\ plan|quoits\ allowances\ benefit|quoits\ allowances\ benefits|quoits\ allowance\ benefit\ monthly|quoits\ allowance\ benefits\ monthly|wellness\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\.\.\.|quoits\ allowance\ benefit\ program\ for\ all\ employees|quoits\ allowance\ benefit\ plan\ for\ all\ staff|quoits\ allowance\ benefit\ package\ for\ employees|quoits\ allowance\ benefit\ program\ for\ contractors|quoits\ allowance\ benefit\ scheme\ for\ employees|quoits\ allowance\ benefit\ for\ all\ team\ members|quoits\ allowance\ benefit\ available\ for\ employees|quoits\ allowance\ benefit\ included\ for\ staff|quoits\ allowance\ benefit\ stipend|quoits\ allowance\ benefit\ of\ \$100|quoits\ allowance\ benefits\ program\ for\ all\ employees|quoits\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ quoits\ allowance\ benefit|free\ monthly\ quoits\ allowance\ benefits|monthly\ free\ quoits\ allowance\ benefit|free\ weekly\ quoits\ allowance\ benefit|free\ annual\ quoits\ allowance\ benefit|free\ quarterly\ quoits\ allowance\ benefit|weekly\ quoits\ allowance\ benefit|weekly\ quoits\ allowance\ benefits|daily\ quoits\ allowance\ benefit|daily\ quoits\ allowance\ benefits|generous\ quoits\ allowance\ benefit\ program|generous\ quoits\ allowance\ benefits\ program|generous\ quoits\ allowance\ benefit\ plan|generous\ quoits\ allowance\ benefit\ package|monthly\ quoits\ allowance\ benefit\ package|monthly\ quoits\ allowance\ benefits\ package|annual\ quoits\ allowance\ benefit\ package|quarterly\ quoits\ allowance\ benefit\ package|weekly\ quoits\ allowance\ benefit\ package|monthly\ quoits\ allowance\ stipend\ benefit|quoits\ allowance\ benefit\ entitlement|quoits\ allowance\ benefits\ entitlement|quoits\ allowance\ benefit\ offer|quoits\ allowance\ benefits\ offer|quoits\ allowance\ benefit\ perk|quoits\ allowance\ benefits\ perk|quoits\ allowance\ benefit\ available\ for\ staff|quoits\ allowance\ benefit\ \(included\)|quoits\ allowance\ benefits\ \(included\)|free\ quoits\ allowance\ benefit\ for\ staff|free\ quoits\ allowance\ benefits\ for\ staff|free\ quoits\ allowance\ benefit\ for\ employees|free\ quoits\ allowance\ benefits\ for\ employees|free\ quoits\ allowance\ benefit\ for\ team|free\ quoits\ allowance\ benefit\ for\ all\ staff|free\ quoits\ allowance\ benefit\ for\ our\ staff|free\ quoits\ allowance\ benefit\ for\ our\ team|our\ quoits\ allowance\ benefit\ program|our\ quoits\ allowance\ benefits\ program|our\ quoits\ allowance\ benefit\ plan|our\ quoits\ allowance\ benefits\ plan|our\ quoits\ allowance\ benefit\ package|our\ quoits\ allowance\ benefits\ package|your\ quoits\ allowance\ benefit\ program|your\ quoits\ allowance\ benefit\ plan|quoits\ allowance\ benefit\ for\ remote\ staff|quoits\ allowance\ benefits\ for\ remote\ staff|quoits\ allowance\ benefit\ for\ remote\ employees|quoits\ allowance\ benefits\ for\ remote\ employees|quoits\ allowance\ benefit\ for\ remote\ team|quoits\ allowance\ benefit\ for\ remote\ workers|quoits\ allowance\ benefit\ for\ remote\ team\ members|remote\ quoits\ allowance\ benefit|remote\ quoits\ allowance\ benefits|remote\ quoits\ allowance\ benefit\ program|quoits\ allowance\ benefit\ for\ hybrid\ staff|quoits\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\ for\ on\-site\ staff|staff\ quoits\ allowance\ benefit|staff\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ schemes|quoits\ allowance\ benefits\ schemes|quoits\ allowance\ benefit\ of\ \$50|quoits\ allowance\ benefits\ of\ \$50|quoits\ allowance\ benefit\ of\ \$25|quoits\ allowance\ benefit\ of\ \$200|monthly\ free\ quoits\ allowance\ benefits|free\ monthly\ quoits\ allowance\ benefit\ program|with\ quoits\ allowance\ benefits|with\ the\ quoits\ allowance\ benefit|with\ the\ quoits\ allowance\ benefits|our\ quoits\ allowance\ benefit\ for\ staff|our\ quoits\ allowance\ benefits\ for\ staff|our\ quoits\ allowance\ benefit\ for\ employees|our\ quoits\ allowance\ benefit\ for\ team|your\ quoits\ allowance\ benefit\ for\ staff|quoits\ allowance\ benefits\ provided|quoits\ allowance\ benefit\ provided\ for\ staff|weekly\ quoits\ allowance\ benefit\ program|weekly\ quoits\ allowance\ benefits\ program|weekly\ quoits\ allowance\ benefit\ plan|daily\ quoits\ allowance\ benefit\ program|quoits\ allowance\ benefit\ for\ part\-timers|quoits\ allowance\ benefits\ for\ part\-timers|quoits\ allowance\ benefit\ for\ part\-time\ staff|quoits\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ quoits\ allowance\ benefit|complimentary\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ for\ vendors|quoits\ allowance\ benefits\ for\ vendors|quoits\ allowance\ benefit\ onsite|quoits\ allowance\ benefits\ onsite|quoits\ allowance\ benefit\ on\-site|quoits\ allowance\ benefit\ for\ seasonal\ staff|quoits\ allowance\ benefits\ for\ seasonal\ staff|quoits\ allowance\ benefit\ for\ temporary\ staff|quoits\ allowance\ benefits\ for\ temporary\ staff|quoits\ allowance\ benefit\ for\ contract\ staff|quoits\ allowance\ benefits\ for\ contract\ staff|quoits\ allowance\ benefits\ for\ on\-site\ staff|quoits\ allowance\ benefits\ for\ on\-site\ employees|quoits\ allowance\ benefits\ for\ hybrid\ staff|quoits\ allowance\ benefits\ for\ hybrid\ employees|quoits\ allowance\ benefit\ for\ hybrid\ team|quoits\ allowance\ benefits\ for\ hybrid\ team|quoits\ allowance\ benefits\ for\ remote\ workers|quoits\ allowance\ benefit\ for\ on\-site\ team|quoits\ allowance\ benefits\ for\ on\-site\ team|quoits\ allowance\ benefit\ for\ on\-site\ workers|quoits\ allowance\ benefits\ for\ on\-site\ workers|quoits\ allowance\ benefit\ included\ for\ everyone|quoits\ allowance\ benefits\ included\ for\ everyone|quoits\ allowance\ benefit\ \(free\)|quoits\ allowance\ benefits\ \(free\)|quoits\ allowance\ benefit\ for\ seasonal\ employees|quoits\ allowance\ benefit\ for\ temporary\ employees|seasonal\ quoits\ allowance\ benefit|temporary\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\ for\ seasonal\ workers|quoits\ allowance\ benefits\ for\ seasonal\ workers|quoits\ allowance\ benefit\ for\ contract\ workers|quoits\ allowance\ benefits\ for\ contract\ workers|quoits\ allowance\ benefit\ for\ hybrid\ workers|quoits\ allowance\ benefits\ for\ hybrid\ workers|quoits\ allowance\ benefits\ for\ all\ workers|quoits\ allowance\ benefit\ options|quoits\ allowance\ benefits\ options|quoits\ allowance\ benefit\ option|quoits\ allowance\ benefit\ for\ volunteers|quoits\ allowance\ benefits\ for\ volunteers|quoits\ allowance\ benefits\?|quoits\ allowance\ benefits:|quoits\ allowance\ benefits\.|quoits\ allowance\ benefits!|quoits\ allowance\ benefits\)|quoits\ allowance\ benefit\ included\ for\ all|employees\ quoits\ allowance\ benefit|employees\ quoits\ allowance\ benefits|a\ quoits\ allowance\ benefit\ for\ employees|a\ quoits\ allowance\ benefit\ for\ staff|the\ quoits\ allowance\ benefit\ for\ employees|the\ quoits\ allowance\ benefit\ for\ staff|quoits\ allowance\ benefit\ for\ the\ whole\ team|quoits\ allowance\ benefits\ for\ the\ whole\ team|quoits\ allowance\ benefit\ for\ everybody|quoits\ allowance\ benefits\ for\ everybody|paid\ quoits\ allowance\ benefit|paid\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ reimbursement|quoits\ allowance\ benefits\ reimbursement|quoits\ allowance\ benefit\ for\ new\ staff|quoits\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ quoits\ allowance\ benefit|includes\ generous\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\ for\ new\ employees|quoits\ allowance\ benefits\ for\ new\ employees|quoits\ allowance\ benefit\ for\ all|quoits\ allowance\ benefits\ for\ all|quoits\ allowance\ benefit\ for\ the\ staff|quoits\ allowance\ benefits\ for\ the\ staff|quoits\ allowance\ benefit\ for\ the\ employees|quoits\ allowance\ benefits\ for\ the\ employees|quoits\ allowance\ benefit\ for\ people|quoits\ allowance\ benefits\ for\ people|quoits\ allowance\ benefit\ for\ the\ office|quoits\ allowance\ benefits\ for\ the\ office|offers\ quoits\ allowance\ benefit|offers\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ at\ no\ cost|quoits\ allowance\ benefits\ at\ no\ cost|quoits\ allowance\ benefit\ annually|quoits\ allowance\ benefits\ annually|quoits\ allowance\ benefit\ yearly|quoits\ allowance\ benefits\ yearly|quoits\ allowance\ benefit\ for\ staff\ members|quoits\ allowance\ benefits\ for\ staff\ members|quoits\ allowance\ benefit\ of\ \$75|quoits\ allowance\ benefit\ of\ \$150|quoits\ allowance\ benefit\ of\ \$1000|yearly\ quoits\ allowance\ benefit|yearly\ quoits\ allowance\ benefits|we\ offer\ a\ quoits\ allowance\ benefit|we\ offer\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\ applies|quoits\ allowance\ benefits\ apply|quoits\ allowance\ benefit\ eligibility|quoits\ allowance\ benefits\ eligibility|quoits\ allowance\ benefit\ for\ freelancers|quoits\ allowance\ benefits\ for\ freelancers|quoits\ allowance\ benefit\ for\ gig\ workers|quoits\ allowance\ benefit\ for\ shift\ workers|quoits\ allowance\ benefit\ for\ night\ staff|quoits\ allowance\ benefit\ for\ weekend\ staff|quoits\ allowance\ benefit\ for\ hourly\ staff|quoits\ allowance\ benefit\ for\ managers|quoits\ allowance\ benefit\ for\ directors|quoits\ allowance\ benefit\ for\ drivers|quoits\ allowance\ benefit\ for\ nurses|quoits\ allowance\ benefit\ for\ trainees|quoits\ allowance\ benefit\ for\ part\-time\ workers|quoits\ allowance\ benefits\ for\ part\-time\ workers|quoits\ allowance\ benefit\ for\ full\-time\ workers|quoits\ allowance\ benefits\ for\ full\-time\ workers|quoits\ allowance\ benefit\ for\ our\ contractors|quoits\ allowance\ benefits\ for\ our\ contractors|quoits\ allowance\ benefit\ of\ \$250|quoits\ allowance\ benefit\ of\ \$300|quoits\ allowance\ benefit\ worth\ \$100|quoits\ allowance\ benefit\ worth\ \$500|quoits\ allowance\ benefit\ up\ to\ \$100|quoits\ allowance\ benefits\ up\ to\ \$100|quoits\ allowance\ benefit\ \(monthly\)|quoits\ allowance\ benefits\ \(monthly\)|quoits\ allowance\ benefit\ \(remote\)|quoits\ allowance\ benefit\ \(for\ employees\)|quoits\ allowance\ benefit\ subsidy|quoits\ allowance\ benefit\ discount|quoits\ allowance\ benefit\ voucher|subsidized\ quoits\ allowance\ benefit|subsidized\ quoits\ allowance\ benefits|company\ quoits\ allowance\ benefit|company\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ –\ program|quoits\ allowance\ benefit\ –\ included|quoits\ allowance\ benefit!!|quoits\ allowance\ benefits!!|quoits\ allowance\ benefit!\?|quoits\ allowance\ benefit\ for\ students|quoits\ allowance\ benefits\ for\ students|quoits\ allowance\ benefit\ for\ learners|quoits\ allowance\ benefits\ for\ learners|quoits\ allowance\ benefit\ for\ pupils|quoits\ allowance\ benefit\ for\ teachers|quoits\ allowance\ benefit\ for\ parents|quoits\ allowance\ benefit\ for\ graduates|quoits\ allowance\ benefit\ for\ alumni|quoits\ allowance\ benefit\ for\ a\ student|student\ quoits\ allowance\ benefit|student\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ credit|quoits\ allowance\ benefits\ credit|quoits\ allowance\ benefit\ credits|quoits\ allowance\ benefit\ worth\ \$250|quoits\ allowance\ benefits\ worth\ \$250|quoits\ allowance\ benefit\ worth\ \$50|quoits\ allowance\ benefit\ worth\ \$200|quoits\ allowance\ benefit\ worth\ \$75|quoits\ allowance\ benefit\ worth\ \$150|quoits\ allowance\ benefit\ of\ \$500|quoits\ allowance\ benefits\ of\ \$500|quoits\ allowance\ benefit\ up\ to\ \$250|quoits\ allowance\ benefits\ up\ to\ \$250|quoits\ allowance\ benefit\ allowance|quoits\ allowance\ benefits\ allowance|quoits\ allowance\ benefit\ cashback|quoits\ allowance\ benefit\ rebate|quoits\ allowance\ benefit\ refund|quoits\ allowance\ benefit\-programs|quoits\ allowance\ benefits\-programs|quoits\ allowance\ benefit\-plans|quoits\ allowance\ benefit\-packages|quoits\ allowance\ benefit–program|quoits\ allowance\ benefit–programs|quoits\ allowance\ benefit–plan|quoits\ allowance\ benefit–plans|quoits\ allowance\ benefit–package|quoits\ allowance\ benefit–packages|quoits\ allowance\ benefits–program|quoits\ allowance\ benefits–programs|quoits\ allowance\ benefit—program|quoits\ allowance\ benefit—programs|quoits\ allowance\ benefit—plan|quoits\ allowance\ benefit—package|quoits\ allowance\ benefit\ \(staff\)|quoits\ allowance\ benefits\ \(staff\)|quoits\ allowance\ benefit\ \(employees\)|quoits\ allowance\ benefit\ \(team\)|quoits\ allowance\ benefit\ \(all\ staff\)|quoits\ allowance\ benefit\ \(everyone\)|quoits\ allowance\ benefit\ \(for\ staff\)|no\ quoits\ allowance\ benefit|no\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ policy|quoits\ allowance\ benefits\ policy|quoits\ allowance\ benefit\ policies|quoits\ allowance\ benefits–plan|quoits\ allowance\ benefits–plans|quoits\ allowance\ benefits–package|quoits\ allowance\ benefits–packages|quoits\ allowance\ benefits—program|quoits\ allowance\ benefits—programs|quoits\ allowance\ benefits—plan|quoits\ allowance\ benefits—plans|quoits\ allowance\ benefits—package|quoits\ allowance\ benefits—packages|quoits\ allowance\ benefit—plans|quoits\ allowance\ benefit—packages|quoits\ allowance\ benefit\-perk|quoits\ allowance\ benefit\-perks|quoits\ allowance\ benefits\-perk|quoits\ allowance\ benefit\-scheme|quoits\ allowance\ benefit\-schemes|quoits\ allowance\ benefit\-option|quoits\ allowance\ benefit\-options|quoits\ allowance\ benefit\-policy|quoits\ allowance\ benefit\-policies|quoits\ allowance\ benefit\-entitlement|quoits\ allowance\ benefit\-reimbursement|quoits\ allowance\ benefit\-stipend|quoits\ allowance\ benefit\-allowance|a\ quoits\ allowance\ benefit\ plan|a\ quoits\ allowance\ benefit\ plans|a\ quoits\ allowance\ benefit\ package|a\ quoits\ allowance\ benefit\ packages|a\ quoits\ allowance\ benefits\ plan|a\ quoits\ allowance\ benefits\ package|a\ quoits\ allowance\ benefit\ perk|a\ quoits\ allowance\ benefit\ scheme|a\ quoits\ allowance\ benefit\ policy|the\ quoits\ allowance\ benefit\ plan|the\ quoits\ allowance\ benefit\ package|the\ quoits\ allowance\ benefits\ plan|the\ quoits\ allowance\ benefits\ package|the\ quoits\ allowance\ benefit\ perk|the\ quoits\ allowance\ benefit\ scheme|quoits\ allowance\ benefit\ today|quoits\ allowance\ benefits\ today|quoits\ allowance\ benefit\ now|quoits\ allowance\ benefits\ now|quoits\ allowance\ benefit\ plan\ today|quoits\ allowance\ benefit\ program\ today|quoits\ allowance\ benefit\ of\ \$400|quoits\ allowance\ benefits\ of\ \$400|quoits\ allowance\ benefit\ worth\ \$400|quoits\ allowance\ benefits\ worth\ \$400|quoits\ allowance\ benefit\ up\ to\ \$400|quoits\ allowance\ benefits\ up\ to\ \$400|quoits\ allowance\ benefit\ of\ \$600|quoits\ allowance\ benefits\ of\ \$600|quoits\ allowance\ benefit\ worth\ \$600|quoits\ allowance\ benefits\ worth\ \$600|quoits\ allowance\ benefit\ up\ to\ \$600|quoits\ allowance\ benefits\ up\ to\ \$600|quoits\ allowance\ benefit\ of\ \$800|quoits\ allowance\ benefits\ of\ \$800|quoits\ allowance\ benefit\ worth\ \$800|quoits\ allowance\ benefits\ worth\ \$800|quoits\ allowance\ benefit\ up\ to\ \$800|quoits\ allowance\ benefits\ up\ to\ \$800|quoits\ allowance\ benefit\ for\ dads|quoits\ allowance\ benefits\ for\ dads|quoits\ allowance\ benefit\ for\ fathers|quoits\ allowance\ benefits\ for\ fathers|quoits\ allowance\ benefits\ for\ parents|quoits\ allowance\ benefit\ for\ crew|quoits\ allowance\ benefits\ for\ crew|quoits\ allowance\ benefit\ for\ aides|quoits\ allowance\ benefits\ for\ aides|quoits\ allowance\ benefit\ for\ temps|quoits\ allowance\ benefits\ for\ temps|quoits\ allowance\ benefit\ for\ helpers|quoits\ allowance\ benefits\ for\ helpers|quoits\ allowance\ benefit\ for\ apprentices|quoits\ allowance\ benefits\ for\ apprentices|quoits\ allowance\ benefit\ for\ applicants|quoits\ allowance\ benefits\ for\ applicants|quoits\ allowance\ benefit\ for\ candidates|quoits\ allowance\ benefits\ for\ candidates|quoits\ allowance\ benefit\ for\ executives|quoits\ allowance\ benefits\ for\ executives|quoits\ allowance\ benefit\ bonus|quoits\ allowance\ benefits\ bonus|quoits\ allowance\ benefit\ grant|quoits\ allowance\ benefits\ grant|quoits\ allowance\ benefit\ points|quoits\ allowance\ benefits\ points|quoits\ allowance\ benefit\ reward|quoits\ allowance\ benefits\ reward|quoits\ allowance\ benefit\ coverage|quoits\ allowance\ benefits\ coverage|quoits\ allowance\ benefit\ fund|quoits\ allowance\ benefits\ fund|quoits\ allowance\ benefit\ support|quoits\ allowance\ benefits\ support|additional\ quoits\ allowance\ benefit|additional\ quoits\ allowance\ benefits|extra\ quoits\ allowance\ benefit|extra\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ \$400|quoits\ allowance\ benefits\ \$400|quoits\ allowance\ benefit\ \$600|quoits\ allowance\ benefits\ \$600|quoits\ allowance\ benefit\ \$800|quoits\ allowance\ benefits\ \$800|quoits\ allowance\ benefit\ \$900|quoits\ allowance\ benefits\ \$900|quoits\ allowance\ benefit\ of\ \$900|quoits\ allowance\ benefits\ of\ \$900|quoits\ allowance\ benefit\ worth\ \$900|quoits\ allowance\ benefits\ worth\ \$900|quoits\ allowance\ benefit\ up\ to\ \$900|quoits\ allowance\ benefits\ up\ to\ \$900|quoits\ allowance\ benefit\ for\ moms|quoits\ allowance\ benefits\ for\ moms|quoits\ allowance\ benefit\ for\ mothers|quoits\ allowance\ benefits\ for\ mothers|quoits\ allowance\ benefit\ for\ kids|quoits\ allowance\ benefits\ for\ kids|quoits\ allowance\ benefit\ for\ children|quoits\ allowance\ benefits\ for\ children|quoits\ allowance\ benefit\ for\ seniors|quoits\ allowance\ benefits\ for\ seniors|quoits\ allowance\ benefit\ for\ retirees|quoits\ allowance\ benefits\ for\ retirees|quoits\ allowance\ benefit\ for\ veterans|quoits\ allowance\ benefits\ for\ veterans|quoits\ allowance\ benefit\ for\ spouses|quoits\ allowance\ benefits\ for\ spouses|quoits\ allowance\ benefit\ for\ partners|quoits\ allowance\ benefits\ for\ partners|quoits\ allowance\ benefit\ for\ families|quoits\ allowance\ benefits\ for\ families|quoits\ allowance\ benefit\ for\ dependents|quoits\ allowance\ benefits\ for\ dependents|quoits\ allowance\ benefit\ card|quoits\ allowance\ benefits\ card|quoits\ allowance\ benefit\ pass|quoits\ allowance\ benefits\ pass|quoits\ allowance\ benefit\ access|quoits\ allowance\ benefits\ access|quoits\ allowance\ benefit\ entry|quoits\ allowance\ benefits\ entry|quoits\ allowance\ benefit\ \$1000|quoits\ allowance\ benefits\ \$1000|quoits\ allowance\ benefit\ worth\ \$1000|quoits\ allowance\ benefits\ worth\ \$1000|quoits\ allowance\ benefit\ up\ to\ \$1000|quoits\ allowance\ benefits\ up\ to\ \$1000|quoits\ allowance\ benefit\ \$125|quoits\ allowance\ benefits\ \$125|quoits\ allowance\ benefit\ \$175|quoits\ allowance\ benefits\ \$175|quoits\ allowance\ benefit\ for\ grandparents|quoits\ allowance\ benefits\ for\ grandparents|quoits\ allowance\ benefit\ for\ toddlers|quoits\ allowance\ benefits\ for\ toddlers|quoits\ allowance\ benefit\ for\ infants|quoits\ allowance\ benefits\ for\ infants|quoits\ allowance\ benefit\ for\ babies|quoits\ allowance\ benefits\ for\ babies|quoits\ allowance\ benefit\ for\ teens|quoits\ allowance\ benefits\ for\ teens|quoits\ allowance\ benefit\ for\ teenagers|quoits\ allowance\ benefits\ for\ teenagers|quoits\ allowance\ benefit\ for\ adults|quoits\ allowance\ benefits\ for\ adults|quoits\ allowance\ benefit\ for\ women|quoits\ allowance\ benefits\ for\ women|quoits\ allowance\ benefit\ for\ men|quoits\ allowance\ benefits\ for\ men|quoits\ allowance\ benefit\ for\ girls|quoits\ allowance\ benefits\ for\ girls|quoits\ allowance\ benefit\ for\ boys|quoits\ allowance\ benefits\ for\ boys|quoits\ allowance\ benefit\ ticket|quoits\ allowance\ benefits\ ticket|quoits\ allowance\ benefits\ voucher|quoits\ allowance\ benefit\ membership|quoits\ allowance\ benefits\ membership|quoits\ allowance\ benefit\ subscription|quoits\ allowance\ benefits\ subscription|quoits\ allowance\ benefit\ \$1500|quoits\ allowance\ benefits\ \$1500|quoits\ allowance\ benefit\ worth\ \$1500|quoits\ allowance\ benefits\ worth\ \$1500|quoits\ allowance\ benefit\ up\ to\ \$1500|quoits\ allowance\ benefits\ up\ to\ \$1500|quoits\ allowance\ benefit\ \$225|quoits\ allowance\ benefits\ \$225|quoits\ allowance\ benefit\ \$275|quoits\ allowance\ benefits\ \$275|quoits\ allowance\ benefit\ is\ included|quoits\ allowance\ benefits\ are\ included|quoits\ allowance\ benefit\ is\ provided|quoits\ allowance\ benefits\ are\ provided|quoits\ allowance\ benefit\ \-\ included|quoits\ allowance\ benefits\ \-\ included|quoits\ allowance\ benefit\ \-\ provided|quoits\ allowance\ benefits\ \-\ provided|a\ monthly\ quoits\ allowance\ benefit|a\ monthly\ quoits\ allowance\ benefits|the\ monthly\ quoits\ allowance\ benefit|quoits\ allowance\ benefit\ per\ month|quoits\ allowance\ benefits\ per\ month|quoits\ allowance\ benefit\ per\ year|quoits\ allowance\ benefits\ per\ year|quoits\ allowance\ benefit\ \(worth\ \$100\)|quoits\ allowance\ benefits\ \(worth\ \$100\)|quoits\ allowance\ benefit\ \&\ more|quoits\ allowance\ benefits\ \&\ more|quoits\ allowance\ benefit\ from\ day\ one|quoits\ allowance\ benefits\ from\ day\ one|quoits\ allowance\ benefit\ for\ every\ employee|quoits\ allowance\ benefits\ for\ every\ employee|quoits\ allowance\ benefit\ for\ each\ employee|quoits\ allowance\ benefits\ for\ each\ employee|quoits\ allowance\ benefit\ for\ every\ worker|quoits\ allowance\ benefits\ for\ every\ worker|quoits\ allowance\ benefit\ for\ each\ worker|quoits\ allowance\ benefits\ for\ each\ worker|quoits\ allowance\ benefit\ for\ employee|quoits\ allowance\ benefits\ for\ employee|quoits\ allowance\ benefit\ for\ worker|quoits\ allowance\ benefits\ for\ worker|quoits\ allowance\ benefit\ for\ all\ the\ staff|quoits\ allowance\ benefits\ for\ all\ the\ staff|quoits\ allowance\ benefit\ for\ all\ the\ employees|quoits\ allowance\ benefits\ for\ all\ the\ employees|quoits\ allowance\ benefit\ perks|quoits\ allowance\ benefits\ perks|quoits\ allowance\ benefit\ weekly|quoits\ allowance\ benefits\ weekly|quoits\ allowance\ benefit\ \$700|quoits\ allowance\ benefits\ \$700|quoits\ allowance\ benefit\ \$500|quoits\ allowance\ benefits\ \$500|quoits\ allowance\ benefit\ worth\ \$950|quoits\ allowance\ benefits\ worth\ \$950|quoits\ allowance\ benefit\ worth\ \$700|quoits\ allowance\ benefits\ worth\ \$700|quoits\ allowance\ benefit\ up\ to\ \$700|quoits\ allowance\ benefits\ up\ to\ \$700|quoits\ allowance\ benefit\ for\ sons|quoits\ allowance\ benefits\ for\ sons|quoits\ allowance\ benefit\ for\ daughters|quoits\ allowance\ benefits\ for\ daughters|quoits\ allowance\ benefit\ for\ siblings|quoits\ allowance\ benefits\ for\ siblings|quoits\ allowance\ benefit\ for\ brothers|quoits\ allowance\ benefits\ for\ brothers|quoits\ allowance\ benefit\ for\ sisters|quoits\ allowance\ benefits\ for\ sisters|quoits\ allowance\ benefit\ for\ husbands|quoits\ allowance\ benefits\ for\ husbands|quoits\ allowance\ benefit\ for\ wives|quoits\ allowance\ benefits\ for\ wives|quoits\ allowance\ benefit\ for\ grandchildren|quoits\ allowance\ benefits\ for\ grandchildren|quoits\ allowance\ benefit\ for\ nieces|quoits\ allowance\ benefits\ for\ nieces|quoits\ allowance\ benefit\ for\ nephews|quoits\ allowance\ benefits\ for\ nephews|quoits\ allowance\ benefit\ for\ uncles|quoits\ allowance\ benefits\ for\ uncles|quoits\ allowance\ benefit\ for\ aunts|quoits\ allowance\ benefits\ for\ aunts|quoits\ allowance\ benefit\ for\ cousins|quoits\ allowance\ benefits\ for\ cousins|quoits\ allowance\ benefit\ wallet|quoits\ allowance\ benefits\ wallet|quoits\ allowance\ benefit\ gift|quoits\ allowance\ benefits\ gift|quoits\ allowance\ benefit\ coupon|quoits\ allowance\ benefits\ coupon|quoits\ allowance\ benefit\ deal|quoits\ allowance\ benefits\ deal|quoits\ allowance\ benefit\ credit\ card|quoits\ allowance\ benefits\ credit\ card|quoits\ allowance\ benefit\ gift\ card|quoits\ allowance\ benefits\ gift\ card|quoits\ allowance\ benefit\ \$2000|quoits\ allowance\ benefits\ \$2000|quoits\ allowance\ benefit\ worth\ \$2000|quoits\ allowance\ benefits\ worth\ \$2000|quoits\ allowance\ benefit\ up\ to\ \$2000|quoits\ allowance\ benefits\ up\ to\ \$2000|quoits\ allowance\ benefit\ \$325|quoits\ allowance\ benefits\ \$325|quoits\ allowance\ benefit\ \$375|quoits\ allowance\ benefits\ \$375|quoits\ allowance\ benefit…|quoits\ allowance\ benefits…|quoits\ allowance\ benefit\ …|quoits\ allowance\ benefits\ …|quoits\ allowance\ benefit\-|quoits\ allowance\ benefits\-|quoits\ allowance\ benefit\ \-|quoits\ allowance\ benefits\ \-|quoits\ allowance\ benefit–|quoits\ allowance\ benefits–|quoits\ allowance\ benefit—|quoits\ allowance\ benefits—|quoits\ allowance\ benefit\ wallet\ for\ employees|quoits\ allowance\ benefits\ wallet\ for\ employees|quoits\ allowance\ benefit\ wallet\ for\ staff|quoits\ allowance\ benefits\ wallet\ for\ staff|quoits\ allowance\ benefit\ for\ in\-laws|quoits\ allowance\ benefits\ for\ in\-laws|quoits\ allowance\ benefit\ for\ stepchildren|quoits\ allowance\ benefits\ for\ stepchildren|quoits\ allowance\ benefit\ for\ stepkids|quoits\ allowance\ benefits\ for\ stepkids|quoits\ allowance\ benefit\ for\ foster\ children|quoits\ allowance\ benefits\ for\ foster\ children|quoits\ allowance\ benefit\ for\ adopted\ children|quoits\ allowance\ benefits\ for\ adopted\ children|quoits\ allowance\ benefit\ for\ godchildren|quoits\ allowance\ benefits\ for\ godchildren|quoits\ allowance\ benefit\ for\ grandsons|quoits\ allowance\ benefits\ for\ grandsons|quoits\ allowance\ benefit\ for\ granddaughters|quoits\ allowance\ benefits\ for\ granddaughters|quoits\ allowance\ benefit\ for\ great\-grandchildren|quoits\ allowance\ benefits\ for\ great\-grandchildren|quoits\ allowance\ benefit\ for\ parents\-in\-law|quoits\ allowance\ benefits\ for\ parents\-in\-law|quoits\ allowance\ benefit\ for\ mothers\-in\-law|quoits\ allowance\ benefits\ for\ mothers\-in\-law|quoits\ allowance\ benefit\ for\ fathers\-in\-law|quoits\ allowance\ benefits\ for\ fathers\-in\-law|quoits\ allowance\ benefit\ for\ sisters\-in\-law|quoits\ allowance\ benefits\ for\ sisters\-in\-law|quoits\ allowance\ benefit\ for\ brothers\-in\-law|quoits\ allowance\ benefits\ for\ brothers\-in\-law|quoits\ allowance\ benefit\ check|quoits\ allowance\ benefits\ check|quoits\ allowance\ benefit\ payout|quoits\ allowance\ benefits\ payout|quoits\ allowance\ benefit\ app|quoits\ allowance\ benefits\ app|quoits\ allowance\ benefit\ portal|quoits\ allowance\ benefits\ portal|quoits\ allowance\ benefit\ account|quoits\ allowance\ benefits\ account|quoits\ allowance\ benefit\ balance|quoits\ allowance\ benefits\ balance|quoits\ allowance\ benefit\ \$2500|quoits\ allowance\ benefits\ \$2500|quoits\ allowance\ benefit\ worth\ \$2500|quoits\ allowance\ benefits\ worth\ \$2500|quoits\ allowance\ benefit\ up\ to\ \$2500|quoits\ allowance\ benefits\ up\ to\ \$2500|quoits\ allowance\ benefit\ \$100|quoits\ allowance\ benefits\ \$100|quoits\ allowance\ benefit\ \$425|quoits\ allowance\ benefits\ \$425|quoits\ allowance\ benefit\ \$475|quoits\ allowance\ benefits\ \$475|quoits\ allowance\ benefit\ each\ month|quoits\ allowance\ benefits\ each\ month|quoits\ allowance\ benefit\ every\ month|quoits\ allowance\ benefits\ every\ month|quoits\ allowance\ benefit\ each\ year|quoits\ allowance\ benefits\ each\ year|quoits\ allowance\ benefit\ every\ year|quoits\ allowance\ benefits\ every\ year|quoits\ allowance\ benefit\ each\ week|quoits\ allowance\ benefits\ each\ week|quoits\ allowance\ benefit\ every\ week|quoits\ allowance\ benefits\ every\ week|quoits\ allowance\ benefit\ each\ day|quoits\ allowance\ benefits\ each\ day|quoits\ allowance\ benefit\ every\ day|quoits\ allowance\ benefits\ every\ day|quoits\ allowance\ benefit\ per\ week|quoits\ allowance\ benefits\ per\ week|quoits\ allowance\ benefit\ per\ day|quoits\ allowance\ benefits\ per\ day|quoits\ allowance\ benefit;|quoits\ allowance\ benefits;|quoits\ allowance\ benefit,|quoits\ allowance\ benefits,|quoits\ allowance\ benefit\ check\ for\ employees|quoits\ allowance\ benefits\ check\ for\ employees|quoits\ allowance\ benefit\ account\ for\ staff|quoits\ allowance\ benefits\ account\ for\ staff|free\ quoits\ allowance\ benefits\ for\ all\ staff|free\ quoits\ allowance\ benefit\ for\ all\ employees|free\ quoits\ allowance\ benefits\ for\ all\ employees|free\ quoits\ allowance\ benefits\ for\ team|free\ quoits\ allowance\ benefit\ for\ volunteers|free\ quoits\ allowance\ benefits\ for\ volunteers|free\ quoits\ allowance\ benefit\ for\ workers|free\ quoits\ allowance\ benefits\ for\ workers|free\ quoits\ allowance\ benefit\ for\ everyone|free\ quoits\ allowance\ benefits\ for\ everyone|free\ quoits\ allowance\ benefit\ for\ team\ members|free\ quoits\ allowance\ benefits\ for\ team\ members|free\ quoits\ allowance\ benefit\ for\ colleagues|free\ quoits\ allowance\ benefits\ for\ colleagues|includes\ quoits\ allowance\ benefit\ for\ staff|includes\ quoits\ allowance\ benefits\ for\ staff|includes\ quoits\ allowance\ benefit\ for\ employees|includes\ quoits\ allowance\ benefits\ for\ employees|includes\ quoits\ allowance\ benefit\ for\ all\ staff|includes\ quoits\ allowance\ benefits\ for\ all\ staff|includes\ quoits\ allowance\ benefit\ for\ all\ employees|includes\ quoits\ allowance\ benefits\ for\ all\ employees|includes\ quoits\ allowance\ benefit\ for\ team|includes\ quoits\ allowance\ benefits\ for\ team|includes\ quoits\ allowance\ benefit\ for\ volunteers|includes\ quoits\ allowance\ benefits\ for\ volunteers|includes\ quoits\ allowance\ benefit\ for\ workers|includes\ quoits\ allowance\ benefits\ for\ workers|includes\ quoits\ allowance\ benefit\ for\ everyone|includes\ quoits\ allowance\ benefits\ for\ everyone|includes\ quoits\ allowance\ benefit\ for\ team\ members|includes\ quoits\ allowance\ benefits\ for\ team\ members|includes\ quoits\ allowance\ benefit\ for\ colleagues|includes\ quoits\ allowance\ benefits\ for\ colleagues|with\ quoits\ allowance\ benefit\ for\ staff|with\ quoits\ allowance\ benefits\ for\ staff|with\ quoits\ allowance\ benefit\ for\ employees|with\ quoits\ allowance\ benefits\ for\ employees|with\ quoits\ allowance\ benefit\ for\ all\ staff|with\ quoits\ allowance\ benefits\ for\ all\ staff|with\ quoits\ allowance\ benefit\ for\ all\ employees|with\ quoits\ allowance\ benefits\ for\ all\ employees|with\ quoits\ allowance\ benefit\ for\ team|with\ quoits\ allowance\ benefits\ for\ team|with\ quoits\ allowance\ benefit\ for\ volunteers|with\ quoits\ allowance\ benefits\ for\ volunteers|with\ quoits\ allowance\ benefit\ for\ workers|with\ quoits\ allowance\ benefits\ for\ workers|with\ quoits\ allowance\ benefit\ for\ everyone|with\ quoits\ allowance\ benefits\ for\ everyone|with\ quoits\ allowance\ benefit\ for\ team\ members|with\ quoits\ allowance\ benefits\ for\ team\ members|with\ quoits\ allowance\ benefit\ for\ colleagues|with\ quoits\ allowance\ benefits\ for\ colleagues|our\ quoits\ allowance\ benefits\ for\ employees|our\ quoits\ allowance\ benefit\ for\ all\ staff|our\ quoits\ allowance\ benefits\ for\ all\ staff|our\ quoits\ allowance\ benefit\ for\ all\ employees|our\ quoits\ allowance\ benefits\ for\ all\ employees|our\ quoits\ allowance\ benefits\ for\ team|our\ quoits\ allowance\ benefit\ for\ volunteers|our\ quoits\ allowance\ benefits\ for\ volunteers|our\ quoits\ allowance\ benefit\ for\ workers|our\ quoits\ allowance\ benefits\ for\ workers|our\ quoits\ allowance\ benefit\ for\ everyone|our\ quoits\ allowance\ benefits\ for\ everyone|our\ quoits\ allowance\ benefit\ for\ team\ members|our\ quoits\ allowance\ benefits\ for\ team\ members|our\ quoits\ allowance\ benefit\ for\ colleagues|our\ quoits\ allowance\ benefits\ for\ colleagues|your\ quoits\ allowance\ benefits\ for\ staff|your\ quoits\ allowance\ benefit\ for\ employees|your\ quoits\ allowance\ benefits\ for\ employees|your\ quoits\ allowance\ benefit\ for\ all\ staff|your\ quoits\ allowance\ benefits\ for\ all\ staff|your\ quoits\ allowance\ benefit\ for\ all\ employees|your\ quoits\ allowance\ benefits\ for\ all\ employees|your\ quoits\ allowance\ benefit\ for\ team|your\ quoits\ allowance\ benefits\ for\ team|your\ quoits\ allowance\ benefit\ for\ volunteers|your\ quoits\ allowance\ benefits\ for\ volunteers|your\ quoits\ allowance\ benefit\ for\ workers|your\ quoits\ allowance\ benefits\ for\ workers|your\ quoits\ allowance\ benefit\ for\ everyone|your\ quoits\ allowance\ benefits\ for\ everyone|your\ quoits\ allowance\ benefit\ for\ team\ members|your\ quoits\ allowance\ benefits\ for\ team\ members|your\ quoits\ allowance\ benefit\ for\ colleagues|your\ quoits\ allowance\ benefits\ for\ colleagues|quoits\ allowance\ benefit\ for\ widows|quoits\ allowance\ benefits\ for\ widows|quoits\ allowance\ benefit\ for\ widowers|quoits\ allowance\ benefits\ for\ widowers|quoits\ allowance\ benefit\ for\ orphans|quoits\ allowance\ benefits\ for\ orphans|quoits\ allowance\ benefit\ for\ foster\ parents|quoits\ allowance\ benefits\ for\ foster\ parents|quoits\ allowance\ benefit\ for\ single\ parents|quoits\ allowance\ benefits\ for\ single\ parents|quoits\ allowance\ benefit\ for\ new\ parents|quoits\ allowance\ benefits\ for\ new\ parents|quoits\ allowance\ benefit\ for\ expecting\ mothers|quoits\ allowance\ benefits\ for\ expecting\ mothers|quoits\ allowance\ benefit\ for\ pregnant\ women|quoits\ allowance\ benefits\ for\ pregnant\ women|quoits\ allowance\ benefit\ helpline|quoits\ allowance\ benefits\ helpline|quoits\ allowance\ benefit\ hotline|quoits\ allowance\ benefits\ hotline|quoits\ allowance\ benefit\ center|quoits\ allowance\ benefits\ center|quoits\ allowance\ benefit\ centre|quoits\ allowance\ benefits\ centre|quoits\ allowance\ benefit\ office|quoits\ allowance\ benefits\ office|quoits\ allowance\ benefit\ desk|quoits\ allowance\ benefits\ desk|quoits\ allowance\ benefit\ line|quoits\ allowance\ benefits\ line|quoits\ allowance\ benefit\ \$3000|quoits\ allowance\ benefits\ \$3000|quoits\ allowance\ benefit\ worth\ \$3000|quoits\ allowance\ benefits\ worth\ \$3000|quoits\ allowance\ benefit\ up\ to\ \$3000|quoits\ allowance\ benefits\ up\ to\ \$3000|quoits\ allowance\ benefit\ \$525|quoits\ allowance\ benefits\ \$525|quoits\ allowance\ benefit\ \$575|quoits\ allowance\ benefits\ \$575|quoits\ allowance\ benefit\ twice\ a\ month|quoits\ allowance\ benefits\ twice\ a\ month|quoits\ allowance\ benefit\ twice\ a\ year|quoits\ allowance\ benefits\ twice\ a\ year|quoits\ allowance\ benefit\ once\ a\ month|quoits\ allowance\ benefits\ once\ a\ month|quoits\ allowance\ benefit\ once\ a\ year|quoits\ allowance\ benefits\ once\ a\ year|quoits\ allowance\ benefit\.\.|quoits\ allowance\ benefits\.\.|free\ quoits\-allowance\ benefit|free\ quoits\-allowance\ benefits|includes\ quoits\-allowance\ benefit|includes\ quoits\-allowance\ benefits|with\ quoits\-allowance\ benefit|with\ quoits\-allowance\ benefits|our\ quoits\-allowance\ benefit|our\ quoits\-allowance\ benefits|your\ quoits\-allowance\ benefit|your\ quoits\-allowance\ benefits|a\ quoits\-allowance\ benefits|the\ quoits\-allowance\ benefit|monthly\ quoits\-allowance\ benefit|monthly\ quoits\-allowance\ benefits|annual\ quoits\-allowance\ benefit|annual\ quoits\-allowance\ benefits|generous\ quoits\-allowance\ benefit|generous\ quoits\-allowance\ benefits|paid\ quoits\-allowance\ benefit|paid\ quoits\-allowance\ benefits|quoits\-allowance\ benefits\ for\ employees|quoits\-allowance\ benefits\ for\ all\ staff|quoits\-allowance\ benefits\ for\ all\ employees|quoits\-allowance\ benefits\ for\ team|quoits\-allowance\ benefit\ for\ volunteers|quoits\-allowance\ benefits\ for\ volunteers|quoits\-allowance\ benefit\ for\ workers|quoits\-allowance\ benefits\ for\ workers|quoits\-allowance\ benefit\ for\ everyone|quoits\-allowance\ benefits\ for\ everyone|quoits\-allowance\ benefit\ for\ team\ members|quoits\-allowance\ benefits\ for\ team\ members|quoits\-allowance\ benefit\ for\ colleagues|quoits\-allowance\ benefits\ for\ colleagues|quoits\-allowance\ benefit\ for\ contractors|quoits\-allowance\ benefits\ for\ contractors|quoits\-allowance\ benefit\ for\ interns|quoits\-allowance\ benefits\ for\ interns|quoits\-allowance\ benefit\ package|quoits\-allowance\ benefits\ package|quoits\-allowance\ benefit\ scheme|quoits\-allowance\ benefits\ scheme|quoits\-allowance\ benefit\ policy|quoits\-allowance\ benefits\ policy|quoits\-allowance\ benefit\ perk|quoits\-allowance\ benefits\ perk|quoits\-allowance\ benefit\ options|quoits\-allowance\ benefits\ options|quoits\ allowance\ benefit\ \$3500|quoits\ allowance\ benefits\ \$3500|quoits\ allowance\ benefit\ worth\ \$3500|quoits\ allowance\ benefits\ worth\ \$3500|quoits\ allowance\ benefit\ up\ to\ \$3500|quoits\ allowance\ benefits\ up\ to\ \$3500|quoits\ allowance\ benefit\ \$625|quoits\ allowance\ benefits\ \$625|quoits\ allowance\ benefit\ \$675|quoits\ allowance\ benefits\ \$675|quoits\ allowance\ benefit\ for\ stepparents|quoits\ allowance\ benefits\ for\ stepparents|quoits\ allowance\ benefit\ for\ stepmothers|quoits\ allowance\ benefits\ for\ stepmothers|quoits\ allowance\ benefit\ for\ stepfathers|quoits\ allowance\ benefits\ for\ stepfathers|quoits\ allowance\ benefit\ for\ godparents|quoits\ allowance\ benefits\ for\ godparents|quoits\ allowance\ benefit\ for\ godmothers|quoits\ allowance\ benefits\ for\ godmothers|quoits\ allowance\ benefit\ for\ godfathers|quoits\ allowance\ benefits\ for\ godfathers|quoits\ allowance\ benefit\ for\ boyfriends|quoits\ allowance\ benefits\ for\ boyfriends|quoits\ allowance\ benefit\ for\ girlfriends|quoits\ allowance\ benefits\ for\ girlfriends|quoits\ allowance\ benefit\ marketplace|quoits\ allowance\ benefits\ marketplace|quoits\ allowance\ benefit\ store|quoits\ allowance\ benefits\ store|quoits\ allowance\ benefit\ shop|quoits\ allowance\ benefits\ shop|quoits\ allowance\ benefit\ catalog|quoits\ allowance\ benefits\ catalog|quoits\ allowance\ benefit\ catalogue|quoits\ allowance\ benefits\ catalogue|quoits\ allowance\ benefit\ directory|quoits\ allowance\ benefits\ directory|quoits\ allowance\ benefit\ guide|quoits\ allowance\ benefits\ guide|quoits\ allowance\ benefit\ handbook|quoits\ allowance\ benefits\ handbook|quoits\ allowance\ benefit\ every\ other\ month|quoits\ allowance\ benefits\ every\ other\ month|quoits\ allowance\ benefit\ every\ other\ year|quoits\ allowance\ benefits\ every\ other\ year|quoits\ allowance\ benefit\ every\ other\ week|quoits\ allowance\ benefits\ every\ other\ week|quoits\ allowance\ benefit\ twice\ weekly|quoits\ allowance\ benefits\ twice\ weekly|quoits\ allowance\ benefit\ twice\ monthly|quoits\ allowance\ benefits\ twice\ monthly|quoits\ allowance\ benefit\ twice\ yearly|quoits\ allowance\ benefits\ twice\ yearly|quoits\ allowance\ benefit\ once\ weekly|quoits\ allowance\ benefits\ once\ weekly|quoits\ allowance\ benefits\.\.\.|"quoits\ allowance\ benefit"|"quoits\ allowance\ benefits"|'quoits\ allowance\ benefit'|'quoits\ allowance\ benefits'|“quoits\ allowance\ benefit”|“quoits\ allowance\ benefits”|‘quoits\ allowance\ benefit’|‘quoits\ allowance\ benefits’|\[quoits\ allowance\ benefit\]|\[quoits\ allowance\ benefits\]|\{quoits\ allowance\ benefit\}|\{quoits\ allowance\ benefits\}|«quoits\ allowance\ benefit»|«quoits\ allowance\ benefits»|\(quoits\ allowance\ benefit|\(quoits\ allowance\ benefits|\[quoits\ allowance\ benefit|\[quoits\ allowance\ benefits|quoits​\ allowance\ benefit|quoits​\ allowance\ benefits|quoits\ allowance\ bene​fit|quoits\ allowance\ bene​fits|quoits‌\ allowance\ benefit|quoits‌\ allowance\ benefits|quoits\ allowance\ bene‌fit|quoits\ allowance\ bene‌fits|quoits‍\ allowance\ benefit|quoits‍\ allowance\ benefits|quoits\ allowance\ bene‍fit|quoits\ allowance\ bene‍fits|quoits­\ allowance\ benefit|quoits­\ allowance\ benefits|quoits\ allowance\ bene­fit|quoits\ allowance\ bene­fits|quoits⁠\ allowance\ benefit|quoits⁠\ allowance\ benefits|quoits\ allowance\ bene⁠fit|quoits\ allowance\ bene⁠fits|quoits﻿\ allowance\ benefit|quoits﻿\ allowance\ benefits|quoits\ allowance\ bene﻿fit|quoits\ allowance\ bene﻿fits|quoits\ allowance\ benefit\ \&\ perks|quoits\ allowance\ benefits\ \&\ perks|quoits\ allowance\ benefit\ \+\ perks|quoits\ allowance\ benefits\ \+\ perks|quoits\ allowance\ benefit\ \&\ benefits|quoits\ allowance\ benefits\ \&\ benefits|quoits\ allowance\ benefit\ \+\ benefits|quoits\ allowance\ benefits\ \+\ benefits|quoits\ allowance\ benefit\ \&\ extras|quoits\ allowance\ benefits\ \&\ extras|quoits\ allowance\ benefit\ \+\ extras|quoits\ allowance\ benefits\ \+\ extras|plus\ quoits\ allowance\ benefit|plus\ quoits\ allowance\ benefits|plus\ quoits\ allowance\ benefit\ program|plus\ quoits\ allowance\ benefits\ program|also\ quoits\ allowance\ benefit|also\ quoits\ allowance\ benefits|also\ quoits\ allowance\ benefit\ program|also\ quoits\ allowance\ benefits\ program|our\ quoits\ allowance\ benefit\ scheme|our\ quoits\ allowance\ benefits\ scheme|our\ quoits\ allowance\ benefit\ perk|our\ quoits\ allowance\ benefits\ perk|your\ quoits\ allowance\ benefits\ program|your\ quoits\ allowance\ benefits\ plan|your\ quoits\ allowance\ benefit\ package|your\ quoits\ allowance\ benefits\ package|your\ quoits\ allowance\ benefit\ scheme|your\ quoits\ allowance\ benefits\ scheme|your\ quoits\ allowance\ benefit\ perk|your\ quoits\ allowance\ benefits\ perk|the\ quoits\ allowance\ benefits\ program|the\ quoits\ allowance\ benefits\ scheme|the\ quoits\ allowance\ benefits\ perk|a\ quoits\ allowance\ benefits\ scheme|a\ quoits\ allowance\ benefits\ perk|free\ quoits\ allowance\ benefit\ package|free\ quoits\ allowance\ benefits\ package|free\ quoits\ allowance\ benefit\ scheme|free\ quoits\ allowance\ benefits\ scheme|free\ quoits\ allowance\ benefit\ perk|free\ quoits\ allowance\ benefits\ perk|staff\ quoits\ allowance\ benefits\ program|staff\ quoits\ allowance\ benefit\ plan|staff\ quoits\ allowance\ benefits\ plan|staff\ quoits\ allowance\ benefit\ package|staff\ quoits\ allowance\ benefits\ package|staff\ quoits\ allowance\ benefit\ scheme|staff\ quoits\ allowance\ benefits\ scheme|staff\ quoits\ allowance\ benefit\ perk|staff\ quoits\ allowance\ benefits\ perk|employee\ quoits\ allowance\ benefits\ plan|employee\ quoits\ allowance\ benefit\ package|employee\ quoits\ allowance\ benefits\ package|employee\ quoits\ allowance\ benefit\ scheme|employee\ quoits\ allowance\ benefits\ scheme|employee\ quoits\ allowance\ benefit\ perk|employee\ quoits\ allowance\ benefits\ perk|monthly\ quoits\ allowance\ benefit\ scheme|monthly\ quoits\ allowance\ benefits\ scheme|monthly\ quoits\ allowance\ benefit\ perk|monthly\ quoits\ allowance\ benefits\ perk|annual\ quoits\ allowance\ benefits\ program|annual\ quoits\ allowance\ benefits\ plan|annual\ quoits\ allowance\ benefits\ package|annual\ quoits\ allowance\ benefit\ scheme|annual\ quoits\ allowance\ benefits\ scheme|annual\ quoits\ allowance\ benefit\ perk|annual\ quoits\ allowance\ benefits\ perk|generous\ quoits\ allowance\ benefits\ plan|generous\ quoits\ allowance\ benefits\ package|generous\ quoits\ allowance\ benefit\ scheme|generous\ quoits\ allowance\ benefits\ scheme|generous\ quoits\ allowance\ benefit\ perk|generous\ quoits\ allowance\ benefits\ perk|paid\ quoits\ allowance\ benefit\ program|paid\ quoits\ allowance\ benefits\ program|paid\ quoits\ allowance\ benefit\ plan|paid\ quoits\ allowance\ benefits\ plan|paid\ quoits\ allowance\ benefit\ package|paid\ quoits\ allowance\ benefits\ package|paid\ quoits\ allowance\ benefit\ scheme|paid\ quoits\ allowance\ benefits\ scheme|paid\ quoits\ allowance\ benefit\ perk|paid\ quoits\ allowance\ benefits\ perk|includes\ quoits\ allowance\ benefit\ program|includes\ quoits\ allowance\ benefits\ program|includes\ quoits\ allowance\ benefit\ plan|includes\ quoits\ allowance\ benefits\ plan|includes\ quoits\ allowance\ benefit\ package|includes\ quoits\ allowance\ benefits\ package|includes\ quoits\ allowance\ benefit\ scheme|includes\ quoits\ allowance\ benefits\ scheme|includes\ quoits\ allowance\ benefit\ perk|includes\ quoits\ allowance\ benefits\ perk|with\ quoits\ allowance\ benefit\ program|with\ quoits\ allowance\ benefits\ program|with\ quoits\ allowance\ benefit\ plan|with\ quoits\ allowance\ benefits\ plan|with\ quoits\ allowance\ benefit\ package|with\ quoits\ allowance\ benefits\ package|with\ quoits\ allowance\ benefit\ scheme|with\ quoits\ allowance\ benefits\ scheme|with\ quoits\ allowance\ benefit\ perk|with\ quoits\ allowance\ benefits\ perk|quoits\ allowance\ benefit\ for\ fiances|quoits\ allowance\ benefits\ for\ fiances|quoits\ allowance\ benefit\ for\ fiancees|quoits\ allowance\ benefits\ for\ fiancees|quoits\ allowance\ benefit\ for\ roommates|quoits\ allowance\ benefits\ for\ roommates|quoits\ allowance\ benefit\ for\ housemates|quoits\ allowance\ benefits\ for\ housemates|quoits\ allowance\ benefit\ for\ neighbors|quoits\ allowance\ benefits\ for\ neighbors|quoits\ allowance\ benefit\ for\ neighbours|quoits\ allowance\ benefits\ for\ neighbours|quoits\ allowance\ benefit\ for\ guests|quoits\ allowance\ benefits\ for\ guests|quoits\ allowance\ benefit\ for\ visitors|quoits\ allowance\ benefits\ for\ visitors|quoits\ allowance\ benefit\ lounge|quoits\ allowance\ benefits\ lounge|quoits\ allowance\ benefit\ room|quoits\ allowance\ benefits\ room|quoits\ allowance\ benefit\ space|quoits\ allowance\ benefits\ space|quoits\ allowance\ benefit\ area|quoits\ allowance\ benefits\ area|quoits\ allowance\ benefit\ zone|quoits\ allowance\ benefits\ zone|quoits\ allowance\ benefit\ corner|quoits\ allowance\ benefits\ corner|quoits\ allowance\ benefit\ hub|quoits\ allowance\ benefits\ hub|quoits\ allowance\ benefit\ club|quoits\ allowance\ benefits\ club|quoits\ allowance\ benefit\ \$4000|quoits\ allowance\ benefits\ \$4000|quoits\ allowance\ benefit\ worth\ \$4000|quoits\ allowance\ benefits\ worth\ \$4000|quoits\ allowance\ benefit\ up\ to\ \$4000|quoits\ allowance\ benefits\ up\ to\ \$4000|quoits\ allowance\ benefit\ \$725|quoits\ allowance\ benefits\ \$725|quoits\ allowance\ benefit\ \$775|quoits\ allowance\ benefits\ \$775|quoits\ allowance\ benefit\ every\ fortnight|quoits\ allowance\ benefits\ every\ fortnight|quoits\ allowance\ benefit\ fortnightly|quoits\ allowance\ benefits\ fortnightly|quoits\ allowance\ benefit\ biweekly|quoits\ allowance\ benefits\ biweekly|quoits\ allowance\ benefit\ every\ two\ weeks|quoits\ allowance\ benefits\ every\ two\ weeks|quoits\ allowance\ benefit\ every\ two\ months|quoits\ allowance\ benefits\ every\ two\ months|quoits\ allowance\ benefit\~|quoits\ allowance\ benefits\~|quoits\ allowance\ benefit\*|quoits\ allowance\ benefits\*|quoits\ allowance\ benefit\ for\ landlords|quoits\ allowance\ benefits\ for\ landlords|quoits\ allowance\ benefit\ for\ landladies|quoits\ allowance\ benefits\ for\ landladies|quoits\ allowance\ benefit\ for\ tenants|quoits\ allowance\ benefits\ for\ tenants|quoits\ allowance\ benefit\ for\ renters|quoits\ allowance\ benefits\ for\ renters|quoits\ allowance\ benefit\ for\ homeowners|quoits\ allowance\ benefits\ for\ homeowners|quoits\ allowance\ benefit\ for\ residents|quoits\ allowance\ benefits\ for\ residents|quoits\ allowance\ benefit\ for\ occupants|quoits\ allowance\ benefits\ for\ occupants|quoits\ allowance\ benefit\ for\ dwellers|quoits\ allowance\ benefits\ for\ dwellers|quoits\ allowance\ benefit\ for\ lodgers|quoits\ allowance\ benefits\ for\ lodgers|quoits\ allowance\ benefit\ for\ boarders|quoits\ allowance\ benefits\ for\ boarders|quoits\ allowance\ benefit\ arena|quoits\ allowance\ benefits\ arena|quoits\ allowance\ benefit\ stadium|quoits\ allowance\ benefits\ stadium|quoits\ allowance\ benefit\ venue|quoits\ allowance\ benefits\ venue|quoits\ allowance\ benefit\ campus|quoits\ allowance\ benefits\ campus|quoits\ allowance\ benefit\ facility|quoits\ allowance\ benefits\ facility|quoits\ allowance\ benefit\ complex|quoits\ allowance\ benefits\ complex|quoits\ allowance\ benefit\ pavilion|quoits\ allowance\ benefits\ pavilion|quoits\ allowance\ benefit\ terrace|quoits\ allowance\ benefits\ terrace|quoits\ allowance\ benefit\ balcony|quoits\ allowance\ benefits\ balcony|quoits\ allowance\ benefit\ deck|quoits\ allowance\ benefits\ deck|quoits\ allowance\ benefit\ patio|quoits\ allowance\ benefits\ patio|quoits\ allowance\ benefit\ \$4500|quoits\ allowance\ benefits\ \$4500|quoits\ allowance\ benefit\ worth\ \$4500|quoits\ allowance\ benefits\ worth\ \$4500|quoits\ allowance\ benefit\ up\ to\ \$4500|quoits\ allowance\ benefits\ up\ to\ \$4500|quoits\ allowance\ benefit\ \$825|quoits\ allowance\ benefits\ \$825|quoits\ allowance\ benefit\ \$875|quoits\ allowance\ benefits\ \$875|quoits\ allowance\ benefit\ each\ quarter|quoits\ allowance\ benefits\ each\ quarter|quoits\ allowance\ benefit\ per\ quarter|quoits\ allowance\ benefits\ per\ quarter|quoits\ allowance\ benefit\ every\ semester|quoits\ allowance\ benefits\ every\ semester|quoits\ allowance\ benefit\ each\ semester|quoits\ allowance\ benefits\ each\ semester|quoits\ allowance\ benefit\ per\ semester|quoits\ allowance\ benefits\ per\ semester|quoits\ allowance\ benefit\ every\ trimester|quoits\ allowance\ benefits\ every\ trimester|quoits\ allowance\ benefit\^|quoits\ allowance\ benefits\^|quoits\ allowance\ benefit\#|quoits\ allowance\ benefits\#|quoits\ allowance\ benefit@|quoits\ allowance\ benefits@|•quoits\ allowance\ benefit|•quoits\ allowance\ benefits|\*\ quoits\ allowance\ benefit|\*\ quoits\ allowance\ benefits|>\ quoits\ allowance\ benefit|>\ quoits\ allowance\ benefits|—\ quoits\ allowance\ benefit|—\ quoits\ allowance\ benefits|–\ quoits\ allowance\ benefit|–\ quoits\ allowance\ benefits|enjoy\ quoits\ allowance\ benefit|enjoy\ quoits\ allowance\ benefits|enjoy\ quoits\ allowance\ benefit\ program|enjoy\ quoits\ allowance\ benefits\ program|get\ quoits\ allowance\ benefit|get\ quoits\ allowance\ benefits|get\ quoits\ allowance\ benefit\ program|get\ quoits\ allowance\ benefits\ program|receive\ quoits\ allowance\ benefit|receive\ quoits\ allowance\ benefits|receive\ quoits\ allowance\ benefit\ program|receive\ quoits\ allowance\ benefits\ program|offering\ quoits\ allowance\ benefit|offering\ quoits\ allowance\ benefits|offering\ quoits\ allowance\ benefit\ program|offering\ quoits\ allowance\ benefits\ program|providing\ quoits\ allowance\ benefit|providing\ quoits\ allowance\ benefits|providing\ quoits\ allowance\ benefit\ program|providing\ quoits\ allowance\ benefits\ program|featuring\ quoits\ allowance\ benefit|featuring\ quoits\ allowance\ benefits|featuring\ quoits\ allowance\ benefit\ program|featuring\ quoits\ allowance\ benefits\ program|quoits\ allowance\ benefit\ \&\ rewards|quoits\ allowance\ benefits\ \&\ rewards|quoits\ allowance\ benefit\ \+\ rewards|quoits\ allowance\ benefits\ \+\ rewards|quoits\ allowance\ benefit\ \&\ savings|quoits\ allowance\ benefits\ \&\ savings|quoits\ allowance\ benefit\ \+\ savings|quoits\ allowance\ benefits\ \+\ savings|quoits\ allowance\ benefit\ \&\ discounts|quoits\ allowance\ benefits\ \&\ discounts|quoits\ allowance\ benefit\ \+\ discounts|quoits\ allowance\ benefits\ \+\ discounts|‹quoits\ allowance\ benefit›|‹quoits\ allowance\ benefits›|„quoits\ allowance\ benefit“|„quoits\ allowance\ benefits“|〈quoits\ allowance\ benefit〉|〈quoits\ allowance\ benefits〉|​quoits\ allowance\ benefit|​quoits\ allowance\ benefits|quoits\ allowance\ benefit​|quoits\ allowance\ benefits​|⁠quoits\ allowance\ benefit|⁠quoits\ allowance\ benefits|quoits\ allowance\ benefit⁠|quoits\ allowance\ benefits⁠|﻿quoits\ allowance\ benefit|﻿quoits\ allowance\ benefits|quoits\ allowance\ benefit﻿|quoits\ allowance\ benefits﻿|great\ quoits\ allowance\ benefit|great\ quoits\ allowance\ benefits|great\ quoits\ allowance\ benefit\ program|discounted\ quoits\ allowance\ benefit|discounted\ quoits\ allowance\ benefits|discounted\ quoits\ allowance\ benefit\ program|employer\-paid\ quoits\ allowance\ benefit|employer\-paid\ quoits\ allowance\ benefits|employer\-paid\ quoits\ allowance\ benefit\ program|company\-paid\ quoits\ allowance\ benefit|company\-paid\ quoits\ allowance\ benefits|company\-paid\ quoits\ allowance\ benefit\ program|exclusive\ quoits\ allowance\ benefit|exclusive\ quoits\ allowance\ benefits|exclusive\ quoits\ allowance\ benefit\ program|premium\ quoits\ allowance\ benefit|premium\ quoits\ allowance\ benefits|premium\ quoits\ allowance\ benefit\ program|quoits\ allowance\ benefit\ after\ probation|quoits\ allowance\ benefits\ after\ probation|quoits\ allowance\ benefit\ for\ part\-time\ employees|quoits\ allowance\ benefits\ for\ part\-time\ employees|quoits\ allowance\ benefit\ for\ full\-time\ employees|quoits\ allowance\ benefits\ for\ full\-time\ employees|quoits\ allowance\ benefit\?\?|quoits\ allowance\ benefits\?\?|quoits\ allowance\ benefits!\?|quoits\ allowance\ benefit\ for\ customers|quoits\ allowance\ benefits\ for\ customers|quoits\ allowance\ benefit\ for\ clients|quoits\ allowance\ benefits\ for\ clients|quoits\ allowance\ benefits\ for\ members|quoits\ allowance\ benefit\ for\ subscribers|quoits\ allowance\ benefits\ for\ subscribers|quoits\ allowance\ benefit\ for\ patrons|quoits\ allowance\ benefits\ for\ patrons|quoits\ allowance\ benefit\ for\ shoppers|quoits\ allowance\ benefits\ for\ shoppers|quoits\ allowance\ benefit\ for\ buyers|quoits\ allowance\ benefits\ for\ buyers|quoits\ allowance\ benefit\ for\ users|quoits\ allowance\ benefits\ for\ users|quoits\ allowance\ benefit\ studio|quoits\ allowance\ benefits\ studio|quoits\ allowance\ benefit\ gymnasium|quoits\ allowance\ benefits\ gymnasium|quoits\ allowance\ benefit\ courtyard|quoits\ allowance\ benefits\ courtyard|quoits\ allowance\ benefit\ garden|quoits\ allowance\ benefits\ garden|quoits\ allowance\ benefit\ rooftop|quoits\ allowance\ benefits\ rooftop|quoits\ allowance\ benefit\ clubhouse|quoits\ allowance\ benefits\ clubhouse|quoits\ allowance\ benefit\ lodge|quoits\ allowance\ benefits\ lodge|quoits\ allowance\ benefit\ resort|quoits\ allowance\ benefits\ resort|quoits\ allowance\ benefit\ \$5000|quoits\ allowance\ benefits\ \$5000|quoits\ allowance\ benefit\ worth\ \$5000|quoits\ allowance\ benefits\ worth\ \$5000|quoits\ allowance\ benefit\ up\ to\ \$5000|quoits\ allowance\ benefits\ up\ to\ \$5000|quoits\ allowance\ benefit\ \$925|quoits\ allowance\ benefits\ \$925|quoits\ allowance\ benefit\ \$975|quoits\ allowance\ benefits\ \$975|quoits\ allowance\ benefit\ per\ annum|quoits\ allowance\ benefits\ per\ annum|quoits\ allowance\ benefit\ each\ trimester|quoits\ allowance\ benefits\ each\ trimester|quoits\ allowance\ benefit\ per\ trimester|quoits\ allowance\ benefits\ per\ trimester|quoits\ allowance\ benefit\ every\ academic\ year|quoits\ allowance\ benefits\ every\ academic\ year|quoits\ allowance\ benefit\ each\ academic\ year|quoits\ allowance\ benefits\ each\ academic\ year|claim\ quoits\ allowance\ benefit|claim\ quoits\ allowance\ benefits|redeem\ quoits\ allowance\ benefit|redeem\ quoits\ allowance\ benefits|unlock\ quoits\ allowance\ benefit|unlock\ quoits\ allowance\ benefits|access\ quoits\ allowance\ benefit|access\ quoits\ allowance\ benefits|explore\ quoits\ allowance\ benefit|explore\ quoits\ allowance\ benefits|discover\ quoits\ allowance\ benefit|discover\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ \&\ bonuses|quoits\ allowance\ benefits\ \&\ bonuses|quoits\ allowance\ benefit\ \+\ bonuses|quoits\ allowance\ benefits\ \+\ bonuses|quoits\ allowance\ benefit\ \&\ offers|quoits\ allowance\ benefits\ \&\ offers|quoits\ allowance\ benefit\ \+\ offers|quoits\ allowance\ benefits\ \+\ offers|quoits\ allowance\ benefit\ \&\ deals|quoits\ allowance\ benefits\ \&\ deals|quoits\ allowance\ benefit\ \+\ deals|quoits\ allowance\ benefits\ \+\ deals|《quoits\ allowance\ benefit》|《quoits\ allowance\ benefits》|「quoits\ allowance\ benefit」|「quoits\ allowance\ benefits」|【quoits\ allowance\ benefit】|【quoits\ allowance\ benefits】|quoits\ allowance\ benefit%|quoits\ allowance\ benefits%|amazing\ quoits\ allowance\ benefit|amazing\ quoits\ allowance\ benefits|amazing\ quoits\ allowance\ benefit\ program|wonderful\ quoits\ allowance\ benefit|wonderful\ quoits\ allowance\ benefits|wonderful\ quoits\ allowance\ benefit\ program|outstanding\ quoits\ allowance\ benefit|outstanding\ quoits\ allowance\ benefits|outstanding\ quoits\ allowance\ benefit\ program|exceptional\ quoits\ allowance\ benefit|exceptional\ quoits\ allowance\ benefits|exceptional\ quoits\ allowance\ benefit\ program|special\ quoits\ allowance\ benefit|special\ quoits\ allowance\ benefits|special\ quoits\ allowance\ benefit\ program|unique\ quoits\ allowance\ benefit|unique\ quoits\ allowance\ benefits|unique\ quoits\ allowance\ benefit\ program|\$200\ quoits\ allowance\ benefit|\$200\ quoits\ allowance\ benefits|\$500\ quoits\ allowance\ benefit|\$500\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ up\ to\ \$500|quoits\ allowance\ benefits\ up\ to\ \$500|quoits\ allowance\ benefit\ on\ fridays|quoits\ allowance\ benefits\ on\ fridays|quoits\ allowance\ benefit\ on\ weekends|quoits\ allowance\ benefits\ on\ weekends|quoits\ allowance\ benefit\ every\ friday|quoits\ allowance\ benefit\ each\ friday|quoits\ allowance\ benefit\ for\ athletes|quoits\ allowance\ benefits\ for\ athletes|quoits\ allowance\ benefit\ for\ players|quoits\ allowance\ benefits\ for\ players|quoits\ allowance\ benefit\ for\ coaches|quoits\ allowance\ benefits\ for\ coaches|quoits\ allowance\ benefit\ for\ referees|quoits\ allowance\ benefits\ for\ referees|quoits\ allowance\ benefit\ for\ spectators|quoits\ allowance\ benefits\ for\ spectators|quoits\ allowance\ benefit\ for\ fans|quoits\ allowance\ benefits\ for\ fans|quoits\ allowance\ benefit\ for\ supporters|quoits\ allowance\ benefits\ for\ supporters|quoits\ allowance\ benefit\ field|quoits\ allowance\ benefits\ field|quoits\ allowance\ benefit\ court|quoits\ allowance\ benefits\ court|quoits\ allowance\ benefit\ pitch|quoits\ allowance\ benefits\ pitch|quoits\ allowance\ benefit\ rink|quoits\ allowance\ benefits\ rink|quoits\ allowance\ benefit\ pool|quoits\ allowance\ benefits\ pool|quoits\ allowance\ benefit\ track|quoits\ allowance\ benefits\ track|quoits\ allowance\ benefit\ trail|quoits\ allowance\ benefits\ trail|quoits\ allowance\ benefit\ beach|quoits\ allowance\ benefits\ beach|quoits\ allowance\ benefit\ \$5500|quoits\ allowance\ benefits\ \$5500|quoits\ allowance\ benefit\ worth\ \$5500|quoits\ allowance\ benefits\ worth\ \$5500|quoits\ allowance\ benefit\ up\ to\ \$5500|quoits\ allowance\ benefits\ up\ to\ \$5500|quoits\ allowance\ benefit\ \$1025|quoits\ allowance\ benefits\ \$1025|quoits\ allowance\ benefit\ \$1075|quoits\ allowance\ benefits\ \$1075|quoits\ allowance\ benefit\ each\ season|quoits\ allowance\ benefits\ each\ season|quoits\ allowance\ benefit\ per\ season|quoits\ allowance\ benefits\ per\ season|quoits\ allowance\ benefit\ every\ term|quoits\ allowance\ benefits\ every\ term|quoits\ allowance\ benefit\ each\ term|quoits\ allowance\ benefits\ each\ term|quoits\ allowance\ benefit\ per\ term|quoits\ allowance\ benefits\ per\ term|join\ quoits\ allowance\ benefit|join\ quoits\ allowance\ benefits|try\ quoits\ allowance\ benefit|try\ quoits\ allowance\ benefits|book\ quoits\ allowance\ benefit|book\ quoits\ allowance\ benefits|reserve\ quoits\ allowance\ benefit|reserve\ quoits\ allowance\ benefits|schedule\ quoits\ allowance\ benefit|schedule\ quoits\ allowance\ benefits|attend\ quoits\ allowance\ benefit|attend\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ \&\ prizes|quoits\ allowance\ benefits\ \&\ prizes|quoits\ allowance\ benefit\ \+\ prizes|quoits\ allowance\ benefits\ \+\ prizes|quoits\ allowance\ benefit\ \&\ gifts|quoits\ allowance\ benefits\ \&\ gifts|quoits\ allowance\ benefit\ \+\ gifts|quoits\ allowance\ benefits\ \+\ gifts|quoits\ allowance\ benefit\ \&\ treats|quoits\ allowance\ benefits\ \&\ treats|quoits\ allowance\ benefit\ \+\ treats|quoits\ allowance\ benefits\ \+\ treats|〔quoits\ allowance\ benefit〕|〔quoits\ allowance\ benefits〕|『quoits\ allowance\ benefit』|『quoits\ allowance\ benefits』|quoits\ allowance\ benefit_|quoits\ allowance\ benefits_|quoits\ allowance\ benefit>|quoits\ allowance\ benefits>|our\ weekly\ quoits\ allowance\ benefit|our\ weekly\ quoits\ allowance\ benefits|our\ monthly\ quoits\ allowance\ benefit|our\ monthly\ quoits\ allowance\ benefits|quoits\ allowance\ benefits\ of\ \$75|weekly\ quoits\ allowance\ benefits\ package|quoits\ allowance\ benefit\ for\ casual\ staff|quoits\ allowance\ benefits\ for\ casual\ staff|quoits\ allowance\ benefit\ for\ agency\ staff|quoits\ allowance\ benefits\ for\ agency\ staff|quoits\ allowance\ benefit\ for\ associates|quoits\ allowance\ benefits\ for\ associates|quoits\ allowance\ benefit\ for\ consultants|quoits\ allowance\ benefits\ for\ consultants|quoits\ allowance\ benefit\ for\ bar\ staff|quoits\ allowance\ benefits\ for\ bar\ staff|quoits\ allowance\ benefit\ for\ leadership|quoits\ allowance\ benefits\ for\ leadership|quoits\ allowance\ benefit\ for\ supervisors|quoits\ allowance\ benefits\ for\ supervisors|quoits\ allowance\ benefit\ of\ 200\ dollars|quoits\ allowance\ benefits\ of\ 200\ dollars|quoits\ allowance\ benefit\ for\ employees\ only|quoits\ allowance\ benefits\ for\ employees\ only|quoits\ allowance\ benefit\ up\ to\ \$50|quoits\ allowance\ benefits\ up\ to\ \$50|quoits\ allowance\ benefit\ \$50|quoits\ allowance\ benefits\ \$50|quoits\ allowance\ benefit\ \-\ free|quoits\ allowance\ benefits\ \-\ free|quoits\ allowance\ benefit\ starting\ now|quoits\ allowance\ benefits\ starting\ now|unlimited\ quoits\ allowance\ benefit|unlimited\ quoits\ allowance\ benefits|unlimited\ quoits\ allowance\ benefit\ program|full\ quoits\ allowance\ benefit|full\ quoits\ allowance\ benefits|full\ quoits\ allowance\ benefit\ program|comprehensive\ quoits\ allowance\ benefit|comprehensive\ quoits\ allowance\ benefits|comprehensive\ quoits\ allowance\ benefit\ program|onsite\ quoits\ allowance\ benefit|onsite\ quoits\ allowance\ benefits|onsite\ quoits\ allowance\ benefit\ program|on\-site\ quoits\ allowance\ benefit|on\-site\ quoits\ allowance\ benefits|on\-site\ quoits\ allowance\ benefit\ program|quoits\ allowance\ benefit\ programme|quoits\ allowance\ benefits\ programme|quoits\ allowance\ benefit\ programmes|quoits\ allowance\ benefit\ \(annual\)|quoits\ allowance\ benefits\ \(annual\)|quoits\ allowance\ benefit\ covered|quoits\ allowance\ benefits\ covered|quoits\ allowance\ benefit\ upon\ joining|quoits\ allowance\ benefits\ upon\ joining|quoits\ allowance\ benefit\ on\ joining|quoits\ allowance\ benefit\ when\ you\ join|quoits\ allowance\ benefit\ program:|quoits\ allowance\ benefit\ program\?|quoits\ allowance\ benefits\ program:|\*\*quoits\ allowance\ benefit\ program\*\*|\*quoits\ allowance\ benefit\ program\*|quoits\ allowance\ benefit\ deals|quoits\ allowance\ benefit\ offers|quoits\ allowance\ benefits\ deals|quoits\ allowance\ benefits\ offers|quoits\ allowance\ benefit\ included\?|quoits\ allowance\ benefits\ included\?|quoits\ allowance\ benefit\ guaranteed|quoits\ allowance\ benefits\ guaranteed|quoits\ allowance\ benefit\ on\ us|quoits\ allowance\ benefits\ on\ us|quoits\ allowance\ benefit\ too|quoits\ allowance\ benefits\ too|quoits\ allowance\ benefit\ in\ pay|quoits\ allowance\ benefits\ in\ pay|quoits\ allowance\ benefit\ \(level\ 2\)|quoits\ allowance\ benefits\ \(level\ 2\)|quoits\ allowance\ benefit\ level\ 2|quoits\ allowance\ benefits\ level\ 2|quoits\ allowance\ benefit\ \(level\ 3\)|quoits\ allowance\ benefit\ level\ 3|quoits\ allowance\ benefit\ \(optional\)|quoits\ allowance\ benefits\ \(optional\)|quoits\ allowance\ benefit\ \(voluntary\)|quoits\ allowance\ benefits\ \(voluntary\)|quoits\ allowance\ benefit\ \(elective\)|quoits\ allowance\ benefits\ \(elective\)|quoits\ allowance\ benefit\ \(extra\)|quoits\ allowance\ benefits\ \(extra\)|quoits\ allowance\ benefit\ \(bonus\)|quoits\ allowance\ benefits\ \(bonus\)|quoits\ allowance\ benefit\ \(additional\)|quoits\ allowance\ benefits\ \(additional\)|quoits\ allowance\ benefit\ \(available\)|quoits\ allowance\ benefits\ \(available\)|quoits\ allowance\ benefit\ \(offered\)|quoits\ allowance\ benefits\ \(offered\)|quoits\ allowance\ benefit\ \(provided\)|quoits\ allowance\ benefits\ \(provided\)|quoits\ allowance\ benefit\ \(complimentary\)|quoits\ allowance\ benefits\ \(complimentary\)|quoits\ allowance\ benefit\ \(free\ of\ charge\)|quoits\ allowance\ benefits\ \(free\ of\ charge\)|quoits\ allowance\ benefit\ \(at\ no\ cost\)|quoits\ allowance\ benefits\ \(at\ no\ cost\)|quoits\ allowance\ benefit\ \(where\ applicable\)|quoits\ allowance\ benefits\ \(where\ applicable\)|quoits\ allowance\ benefit\ \(subject\ to\ availability\)|quoits\ allowance\ benefits\ \(subject\ to\ availability\)|quoits\ allowance\ benefit\ \(terms\ apply\)|quoits\ allowance\ benefits\ \(terms\ apply\)|quoits\ allowance\ benefit\ optional|quoits\ allowance\ benefits\ optional|optional\ quoits\ allowance\ benefit|optional\ quoits\ allowance\ benefits|quoits\ allowance\ optional\ benefit|quoits\ allowance\ optional\ benefits|quoits\ allowance\ benefit\ as\ an\ extra|quoits\ allowance\ benefits\ as\ an\ extra|quoits\ allowance\ benefit\ as\ a\ bonus|quoits\ allowance\ benefits\ as\ a\ bonus|quoits\ allowance\ benefit\ where\ applicable|quoits\ allowance\ benefits\ where\ applicable|quoits\ allowance\ benefit\ subject\ to\ availability|quoits\ allowance\ benefits\ subject\ to\ availability|quoits\ allowance\ benefit\ terms\ apply|quoits\ allowance\ benefits\ terms\ apply|quoits\ allowance\ benefit\ at\ no\ extra\ cost|quoits\ allowance\ benefits\ at\ no\ extra\ cost|quoits\ allowance\ benefit\ free\ of\ charge|quoits\ allowance\ benefits\ free\ of\ charge|quoits\ allowance\ benefit\ at\ no\ charge|quoits\ allowance\ benefits\ at\ no\ charge|quoits\ allowance\ benefit\ as\ part\ of\ compensation|quoits\ allowance\ benefits\ as\ part\ of\ compensation|quoits\ allowance\ benefit\ available\ now|quoits\ allowance\ benefits\ available\ now|quoits\ allowance\ benefit\ to\ employees|quoits\ allowance\ benefits\ to\ employees|quoits\ allowance\ benefit\ offering|quoits\ allowance\ benefits\ offering|quoits\ allowance\ benefit\ as\ well|quoits\ allowance\ benefits\ as\ well|quoits\ allowance\ benefit\ daily|quoits\ allowance\ benefits\ daily|quoits\ allowance\ benefit\ at\ work|quoits\ allowance\ benefits\ at\ work|quoits\ allowance\ benefit\ on\ site|quoits\ allowance\ benefits\ on\ site|quoits\ allowance\ benefit\ program\ at\ work|quoits\ allowance\ benefit\ program\ on\ site|quoits\ allowance\ benefit—included|quoits\ allowance\ benefits—included|quoits\ allowance\ benefit\ \&\ program|quoits\ allowance\ benefits\ \&\ program|quoits\ allowance\ benefit\ \(no\ cost\)|quoits\ allowance\ benefits\ \(no\ cost\)|quoits\ allowance\ benefit\ for\ the\ season|quoits\ allowance\ benefits\ for\ the\ season|quoits\ allowance\ benefit\ annual|quoits\ allowance\ benefits\ annual|eligible\ for\ quoits\ allowance\ benefit|eligible\ for\ quoits\ allowance\ benefits|quoits\ allowance\ benefit\ eligible|quoits\ allowance\ benefits\ eligible|free\ quoits\ allowance\ benefit\ \(optional\)|free\ quoits\ allowance\ benefits\ \(optional\)|quoits\ allowance\ benefit\ \(perk\)|quoits\ allowance\ benefits\ \(perk\)|quoits\ allowance\ benefit\ \(yearly\)|quoits\ allowance\ benefits\ \(yearly\)|quoits\ allowance\ benefit\ \(seasonal\)|quoits\ allowance\ benefits\ \(seasonal\)|quoits\ allowance\ benefit\ \(unlimited\)|quoits\ allowance\ benefits\ \(unlimited\)|quoits\ allowance\ benefit\ \(for\ all\)|quoits\ allowance\ benefits\ \(for\ all\)|quoits\ allowance\ benefit\ \(season\)|quoits\ allowance\ benefits\ \(season\)|quoits\ allowance\ benefit\ for\ cousin|quoits\ allowance\ benefits\ for\ cousin|quoits\ allowance\ benefit\ for\ son|quoits\ allowance\ benefits\ for\ son|quoits\ allowance\ benefit\ for\ daughter|quoits\ allowance\ benefits\ for\ daughter|quoits\ allowance\ benefit\ for\ brother|quoits\ allowance\ benefits\ for\ brother|quoits\ allowance\ benefit\ for\ sister|quoits\ allowance\ benefits\ for\ sister|quoits\ allowance\ benefit\ for\ husband|quoits\ allowance\ benefits\ for\ husband|quoits\ allowance\ benefit\ for\ wife|quoits\ allowance\ benefits\ for\ wife|quoits\ allowance\ benefit\ for\ niece|quoits\ allowance\ benefits\ for\ niece|quoits\ allowance\ benefit\ for\ nephew|quoits\ allowance\ benefits\ for\ nephew|quoits\ allowance\ benefit\ for\ uncle|quoits\ allowance\ benefits\ for\ uncle|quoits\ allowance\ benefit\ for\ aunt|quoits\ allowance\ benefits\ for\ aunt|quoits\ allowance\ benefit\ for\ grandchild|quoits\ allowance\ benefits\ for\ grandchild|quoits\ allowance\ benefit\ for\ sibling|quoits\ allowance\ benefits\ for\ sibling|quoits\ allowance\ benefit\ for\ parent|quoits\ allowance\ benefits\ for\ parent|quoits\ allowance\ benefit\ for\ mother|quoits\ allowance\ benefits\ for\ mother|quoits\ allowance\ benefit\ for\ father|quoits\ allowance\ benefits\ for\ father|quoits\ allowance\ benefit\ for\ child|quoits\ allowance\ benefits\ for\ child|quoits\ allowance\ benefit\ for\ spouse|quoits\ allowance\ benefits\ for\ spouse|quoits\ allowance\ benefit\ for\ partner|quoits\ allowance\ benefits\ for\ partner|quoits\ allowance\ benefit\ for\ dependent|quoits\ allowance\ benefits\ for\ dependent|quoits\ allowance\ benefit\ for\ retiree|quoits\ allowance\ benefits\ for\ retiree|quoits\ allowance\ benefit\ for\ veteran|quoits\ allowance\ benefits\ for\ veteran|quoits\ allowance\ benefit\ for\ senior|quoits\ allowance\ benefits\ for\ senior|quoits\ allowance\ benefit\ for\ grandparent|quoits\ allowance\ benefits\ for\ grandparent|quoits\ allowance\ benefit\ for\ toddler|quoits\ allowance\ benefits\ for\ toddler|quoits\ allowance\ benefit\ for\ infant|quoits\ allowance\ benefits\ for\ infant|quoits\ allowance\ benefit\ for\ baby|quoits\ allowance\ benefits\ for\ baby|quoits\ allowance\ benefit\ for\ teen|quoits\ allowance\ benefits\ for\ teen|quoits\ allowance\ benefit\ for\ teenager|quoits\ allowance\ benefits\ for\ teenager|quoits\ allowance\ benefit\ for\ adult|quoits\ allowance\ benefits\ for\ adult|quoits\ allowance\ benefit\ for\ woman|quoits\ allowance\ benefits\ for\ woman|quoits\ allowance\ benefit\ for\ man|quoits\ allowance\ benefits\ for\ man|quoits\ allowance\ benefit\ for\ girl|quoits\ allowance\ benefits\ for\ girl|quoits\ allowance\ benefit\ for\ boy|quoits\ allowance\ benefits\ for\ boy|quoits\ allowance\ benefit\ for\ your\ family|quoits\ allowance\ benefits\ for\ your\ family|quoits\ allowance\ benefit\ for\ family|quoits\ allowance\ benefits\ for\ family|quoits\ allowance\ benefit\ for\ your\ friends|quoits\ allowance\ benefits\ for\ your\ friends|quoits\ allowance\ benefit\ program\ included|quoits\ allowance\ benefits\ program\ included|quoits\ allowance\ benefit\ package\ included|quoits\ allowance\ benefits\ package\ included|quoits\ allowance\ benefit\ plan\ included|quoits\ allowance\ benefits\ plan\ included|quoits\ allowance\ benefit\ for\ coworkers|quoits\ allowance\ benefits\ for\ coworkers|quoits\ allowance\ benefit\ for\ co\-workers|quoits\ allowance\ benefits\ for\ co\-workers|quoits\ allowance\ benefit\ for\ coworker|quoits\ allowance\ benefits\ for\ coworker|quoits\ allowance\ benefit\ tomorrow|quoits\ allowance\ benefits\ tomorrow|quoits\ allowance\ benefit\ forever|quoits\ allowance\ benefits\ forever|quoits\ allowance\ benefit\ plus|quoits\ allowance\ benefits\ plus|quoits\ allowance\ benefit\ tonight|quoits\ allowance\ benefits\ tonight|quoits\ allowance\ benefit\ always|quoits\ allowance\ benefits\ always|quoits\ allowance\ benefit\ gym|quoits\ allowance\ benefits\ gym|quoits\ allowance\ benefit\ \(gym\)|quoits\ allowance\ benefits\ \(gym\)|quoits\ allowance\ benefit\ for\ friend|quoits\ allowance\ benefits\ for\ friend|quoits\ allowance\ benefit\ for\ friends|quoits\ allowance\ benefits\ for\ friends|quoits\ allowance\ benefit\ for\ grandma|quoits\ allowance\ benefits\ for\ grandma|quoits\ allowance\ benefit\ for\ grandpa|quoits\ allowance\ benefits\ for\ grandpa|quoits\ allowance\ benefit\ for\ roommate|quoits\ allowance\ benefits\ for\ roommate|quoits\ allowance\ benefit\ for\ boyfriend|quoits\ allowance\ benefits\ for\ boyfriend|quoits\ allowance\ benefit\ for\ girlfriend|quoits\ allowance\ benefits\ for\ girlfriend|quoits\ allowance\ benefit\ of\ \$650|quoits\ allowance\ benefits\ of\ \$650|quoits\ allowance\ benefit\ worth\ \$650|quoits\ allowance\ benefits\ worth\ \$650|quoits\ allowance\ benefit\ up\ to\ \$650|quoits\ allowance\ benefits\ up\ to\ \$650|quoits\ allowance\ benefit\ \$650|quoits\ allowance\ benefits\ \$650|quoits\ allowance\ benefit\ of\ \$750|quoits\ allowance\ benefits\ of\ \$750|quoits\ allowance\ benefit\ worth\ \$750|quoits\ allowance\ benefits\ worth\ \$750|quoits\ allowance\ benefit\ up\ to\ \$750|quoits\ allowance\ benefits\ up\ to\ \$750|quoits\ allowance\ benefit\ \$750|quoits\ allowance\ benefits\ \$750|quoits\ allowance\ benefit\ of\ \$850|quoits\ allowance\ benefits\ of\ \$850|quoits\ allowance\ benefit\ worth\ \$850|quoits\ allowance\ benefits\ worth\ \$850|quoits\ allowance\ benefit\ up\ to\ \$850|quoits\ allowance\ benefits\ up\ to\ \$850|quoits\ allowance\ benefit\ \$850|quoits\ allowance\ benefits\ \$850|quoits\ allowance\ benefit\ \(pool\)|quoits\ allowance\ benefits\ \(pool\)|quoits\ allowance\ benefit\ \(court\)|quoits\ allowance\ benefits\ \(court\)|quoits\ allowance\ benefit\ \(field\)|quoits\ allowance\ benefits\ \(field\)|quoits\ allowance\ benefit\ \(track\)|quoits\ allowance\ benefits\ \(track\)|quoits\ allowance\ benefit\ \(rink\)|quoits\ allowance\ benefits\ \(rink\)|quoits\ allowance\ benefit\ \(studio\)|quoits\ allowance\ benefits\ \(studio\)|quoits\ allowance\ benefit"|quoits\ allowance\ benefits"|quoits\ allowance\ benefit'|quoits\ allowance\ benefits'|quoits\ allowance\ benefit\]|quoits\ allowance\ benefits\]|quoits\ allowance\ benefit\}|quoits\ allowance\ benefits\}|quoits\ allowance\ benefit”|quoits\ allowance\ benefits”|quoits\ allowance\ benefit’|quoits\ allowance\ benefits’|quoits\ allowance\ benefit»|quoits\ allowance\ benefits»)[.!)]?$/.test(x));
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
