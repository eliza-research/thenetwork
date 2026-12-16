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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:gavotte\ pass\ benefit|gavotte\ pass\ benefit\ program|gavotte\ pass\ provided\ benefit|gavotte\ pass\ allowance\ benefit|gavotte\ pass\ stipend\ benefit|gavotte\ pass\ coverage\ benefit|gavotte\ pass\ perk\ benefit\ program|gavotte\ pass\ access\ benefit\ program|gavotte\ pass\ benefit\ provided|employee\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\ program\ provided|gavotte\ pass\ benefits|gavotte\ pass\ benefit\ included|gavotte\ pass\ benefit\ package|includes\ gavotte\ pass\ benefit|free\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\-program|gavotte\-pass\ benefit\-program|gavotte\ pass\ benefit\ plan|gavotte\ pass\ benefit\ offered|gavotte\ pass\ benefits\ program|gavotte\ pass\-benefit|gavotte\-pass\ benefit|gavotte\-pass\-benefit|gavotte\ pass\-benefit\ program|gavotte\ pass\ benefits\ package|employee\ gavotte\ pass\ benefits|gavotte\ pass\ benefits\ included|gavotte\-pass\ benefits|gavotte\ pass\ benefits\ plan|gavotte\ pass\ benefits\ offered|includes\ gavotte\ pass\ benefits|free\ gavotte\ pass\ benefits|a\ gavotte\ pass\ benefit|the\ gavotte\ pass\ benefit|\(gavotte\ pass\ benefit\)|gavotte\ pass\ benefit\?|gavotte\ pass\ benefit:|gavotte\ pass\ benefits\ program\ provided|gavotte–pass\ benefit|a\ gavotte\ pass\ benefits|the\ gavotte\ pass\ benefits|free\ gavotte\ pass\ benefits\ program|includes\ gavotte\ pass\ benefit\ program|free\ gavotte\ pass\ benefit\ program|gavotte\ pass\ benefit\ available|gavotte\ pass\ benefits\ available|employee\ gavotte\ pass\ benefits\ program|our\ gavotte\ pass\ benefit|with\ gavotte\ pass\ benefit|gavotte\ pass–benefit|gavotte\ pass\ benefit\ for\ employees|gavotte\ pass\ benefits\ for\ employees|gavotte\ pass\ benefit\ for\ all\ employees|gavotte\ pass\ benefits\ for\ all\ employees|gavotte\ pass\ benefit\ for\ staff|gavotte\ pass\ benefits\ for\ staff|gavotte\ pass\ benefit\ for\ all\ staff|gavotte\ pass\ benefits\ for\ all\ staff|gavotte—pass\ benefit|gavotte\ pass—benefit|gavotte—pass\ benefits|gavotte\ pass—benefits|gavotte–pass\ benefits|gavotte\ pass–benefits|gavotte\ pass\-benefits|gavotte\-pass\-benefits|gavotte\ pass\-benefits\ program|gavotte\-pass\ benefits\ program|gavotte\-pass\ benefit\ program|gavotte\-pass\ benefit\ plan|gavotte\-pass\ benefits\ plan|gavotte\ pass\ benefit\ programs|gavotte\ pass\ benefits\ programs|gavotte\ pass\ benefits\-program|gavotte–pass\ benefit\ program|gavotte—pass\ benefit\ program|a\ gavotte\ pass\ benefit\ program|the\ gavotte\ pass\ benefit\ program|a\ gavotte\ pass\ benefits\ program|gavotte–pass–benefit|gavotte–pass–benefits|gavotte—pass—benefit|gavotte\ pass\ benefit\ for\ team|gavotte\ pass\ benefits\ for\ team|gavotte\ pass\ benefit\ for\ the\ team|gavotte\ pass\ benefits\ for\ the\ team|including\ gavotte\ pass\ benefit|including\ gavotte\ pass\ benefits|includes\ a\ gavotte\ pass\ benefit|includes\ the\ gavotte\ pass\ benefit|including\ a\ gavotte\ pass\ benefit|including\ the\ gavotte\ pass\ benefit|your\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\ packages|gavotte\ pass\ benefit\ plans|gavotte\ pass\ benefits\ packages|gavotte\ pass\ benefits\ plans|gavotte\ pass\ benefit\ for\ everyone|gavotte\ pass\ benefits\ for\ everyone|gavotte\ pass\ benefit\ for\ members|gavotte\ pass\ benefit\ for\ workers|gavotte—pass—benefits|gavotte\ pass\ benefit\ for\ team\ members|gavotte\ pass\ benefits\ for\ team\ members|gavotte\ pass\ benefit\ for\ colleagues|gavotte\ pass\ benefits\ for\ colleagues|gavotte\ pass\ benefit\ for\ teammates|gavotte\ pass\ benefits\ for\ teammates|gavotte\ pass\ benefits\ for\ workers|gavotte\ pass\ benefit\ for\ all\ workers|gavotte\ pass\ benefit\ for\ personnel|gavotte\ pass\ benefits\ for\ personnel|gavotte\ pass\ benefits\ for\ all\ workers|gavotte\ pass\ benefit\ for\ all\ colleagues|gavotte\ pass\ benefits\ for\ all\ colleagues|gavotte\ pass\ benefit\ for\ all\ teammates|gavotte\ pass\ benefits\ for\ all\ teammates|gavotte\ pass\ benefit\ for\ all\ personnel|gavotte\ pass\ benefits\ for\ all\ personnel|gavotte\ pass\ benefits\ for\ all\ members|gavotte\ pass\ benefit\ for\ all\ members|gavotte\ pass\ benefit\ program\ for\ employees|gavotte\ pass\ benefits\ program\ for\ employees|gavotte\ pass\ benefit\ plan\ for\ staff|gavotte\ pass\ benefits\ plan\ for\ staff|gavotte\ pass\ benefit\ program\ for\ staff|gavotte\ pass\ benefit\ plan\ for\ employees|gavotte\ pass\ benefits\ program\ for\ staff|gavotte\ pass\ benefits\ plan\ for\ employees|gavotte\ pass\ benefit\ for\ our\ staff|gavotte\ pass\ benefits\ for\ our\ staff|gavotte\ pass\ benefit\ for\ our\ team|gavotte\ pass\ benefits\ for\ our\ team|gavotte\ pass\ benefit\ for\ our\ employees|employee\ gavotte\ pass\ benefit\ program|employee\ gavotte\ pass\ benefit\ plan|employees\ gavotte\ pass\ benefit\ program|staff\ gavotte\ pass\ benefit\ program|monthly\ gavotte\ pass\ benefit|monthly\ gavotte\ pass\ benefits|monthly\ gavotte\ pass\ benefit\ program|monthly\ gavotte\ pass\ benefits\ program|monthly\ gavotte\ pass\ benefit\ plan|monthly\ gavotte\ pass\ benefits\ plan|free\ gavotte\ pass\ benefit\ plan|free\ gavotte\ pass\ benefits\ plan|gavotte\ pass\ benefit\ plan\ provided|gavotte\ pass\ benefits\ plan\ provided|gavotte\ pass\ benefit\ package\ provided|our\ gavotte\ pass\ benefits|gavotte\-pass\ benefit\ for\ staff|gavotte\-pass\ benefits\ for\ staff|gavotte\-pass\ benefit\ for\ employees|gavotte\-pass\ benefit\ for\ team|gavotte\-pass\ benefit\ for\ all\ employees|gavotte\-pass\ benefit\ for\ all\ staff|gavotte\ pass\ benefit\ for\ contractors|gavotte\ pass\ benefits\ for\ contractors|gavotte\ pass\ benefit\ scheme|gavotte\ pass\ benefits\ scheme|a\ gavotte\-pass\-benefit|a\ gavotte\-pass\ benefit|a\ gavotte\ pass\-benefit|the\ gavotte\-pass\-benefit|the\ gavotte\-pass\ benefits|the\ gavotte\ pass\-benefits|the\ gavotte\-pass\-benefits|gavotte\-pass\ benefits\ programs|gavotte\-pass\-benefits\ programs|gavotte\ pass\-benefits\ programs|annual\ gavotte\ pass\ benefit|annual\ gavotte\ pass\ benefits|annual\ gavotte\ pass\ benefit\ program|annual\ gavotte\ pass\ benefit\ plan|gavotte\ pass\ benefit\ for\ interns|gavotte\ pass\ benefits\ for\ interns|gavotte\ pass\ benefit\ program\ for\ interns|generous\ gavotte\ pass\ benefit|generous\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ for\ you|gavotte\ pass\ benefits\ for\ you|with\ a\ gavotte\ pass\ benefit|with\ a\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ program\ for\ team|gavotte\ pass\ benefits\ program\ for\ team|gavotte\ pass\ benefit\ plan\ for\ team|gavotte\ pass\ benefits\ plan\ for\ team|gavotte\ pass\ benefit\ program\ for\ the\ team|gavotte\ pass\ benefit\ plan\ for\ the\ team|gavotte\ pass\ benefit\ program\ for\ our\ team|gavotte\ pass\ benefit\ plan\ for\ our\ team|gavotte\ pass\ benefit\ package\ for\ team|gavotte\ pass\ benefits\ package\ for\ team|gavotte\ pass\ benefit\ programs\ for\ team|gavotte\ pass\ benefit\ plans\ for\ team|gavotte\ pass\ benefit\ for\ new\ hires|gavotte\ pass\ benefits\ for\ new\ hires|gavotte\ pass\ benefit\ program\ for\ new\ hires|quarterly\ gavotte\ pass\ benefit|quarterly\ gavotte\ pass\ benefits|quarterly\ gavotte\ pass\ benefit\ program|quarterly\ gavotte\ pass\ benefit\ plan|gavotte\ passs\ benefit|gavotte\ passs\ benefits|gavotte\ pass\ benefit\ monthly|gavotte\ pass\ benefits\ monthly|wellness\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\.\.\.|gavotte\ pass\ benefit\ program\ for\ all\ employees|gavotte\ pass\ benefit\ plan\ for\ all\ staff|gavotte\ pass\ benefit\ package\ for\ employees|gavotte\ pass\ benefit\ program\ for\ contractors|gavotte\ pass\ benefit\ scheme\ for\ employees|gavotte\ pass\ benefit\ for\ all\ team\ members|gavotte\ pass\ benefit\ available\ for\ employees|gavotte\ pass\ benefit\ included\ for\ staff|gavotte\ pass\ benefit\ stipend|gavotte\ pass\ benefit\ of\ \$100|gavotte\ pass\ benefits\ program\ for\ all\ employees|gavotte\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ gavotte\ pass\ benefit|free\ monthly\ gavotte\ pass\ benefits|monthly\ free\ gavotte\ pass\ benefit|free\ weekly\ gavotte\ pass\ benefit|free\ annual\ gavotte\ pass\ benefit|free\ quarterly\ gavotte\ pass\ benefit|weekly\ gavotte\ pass\ benefit|weekly\ gavotte\ pass\ benefits|daily\ gavotte\ pass\ benefit|daily\ gavotte\ pass\ benefits|generous\ gavotte\ pass\ benefit\ program|generous\ gavotte\ pass\ benefits\ program|generous\ gavotte\ pass\ benefit\ plan|generous\ gavotte\ pass\ benefit\ package|monthly\ gavotte\ pass\ benefit\ package|monthly\ gavotte\ pass\ benefits\ package|annual\ gavotte\ pass\ benefit\ package|quarterly\ gavotte\ pass\ benefit\ package|weekly\ gavotte\ pass\ benefit\ package|monthly\ gavotte\ pass\ stipend\ benefit|gavotte\ pass\ benefit\ entitlement|gavotte\ pass\ benefits\ entitlement|gavotte\ pass\ benefit\ offer|gavotte\ pass\ benefits\ offer|gavotte\ pass\ benefit\ perk|gavotte\ pass\ benefits\ perk|gavotte\ pass\ benefit\ available\ for\ staff|gavotte\ pass\ benefit\ \(included\)|gavotte\ pass\ benefits\ \(included\)|free\ gavotte\ pass\ benefit\ for\ staff|free\ gavotte\ pass\ benefits\ for\ staff|free\ gavotte\ pass\ benefit\ for\ employees|free\ gavotte\ pass\ benefits\ for\ employees|free\ gavotte\ pass\ benefit\ for\ team|free\ gavotte\ pass\ benefit\ for\ all\ staff|free\ gavotte\ pass\ benefit\ for\ our\ staff|free\ gavotte\ pass\ benefit\ for\ our\ team|our\ gavotte\ pass\ benefit\ program|our\ gavotte\ pass\ benefits\ program|our\ gavotte\ pass\ benefit\ plan|our\ gavotte\ pass\ benefits\ plan|our\ gavotte\ pass\ benefit\ package|our\ gavotte\ pass\ benefits\ package|your\ gavotte\ pass\ benefit\ program|your\ gavotte\ pass\ benefit\ plan|gavotte\ pass\ benefit\ for\ remote\ staff|gavotte\ pass\ benefits\ for\ remote\ staff|gavotte\ pass\ benefit\ for\ remote\ employees|gavotte\ pass\ benefits\ for\ remote\ employees|gavotte\ pass\ benefit\ for\ remote\ team|gavotte\ pass\ benefit\ for\ remote\ workers|gavotte\ pass\ benefit\ for\ remote\ team\ members|remote\ gavotte\ pass\ benefit|remote\ gavotte\ pass\ benefits|remote\ gavotte\ pass\ benefit\ program|gavotte\ pass\ benefit\ for\ hybrid\ staff|gavotte\ pass\ benefit\ for\ hybrid\ employees|hybrid\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\ for\ on\-site\ staff|staff\ gavotte\ pass\ benefit|staff\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ schemes|gavotte\ pass\ benefits\ schemes|gavotte\ pass\ benefit\ of\ \$50|gavotte\ pass\ benefits\ of\ \$50|gavotte\ pass\ benefit\ of\ \$25|gavotte\ pass\ benefit\ of\ \$200|monthly\ free\ gavotte\ pass\ benefits|free\ monthly\ gavotte\ pass\ benefit\ program|with\ gavotte\ pass\ benefits|with\ the\ gavotte\ pass\ benefit|with\ the\ gavotte\ pass\ benefits|our\ gavotte\ pass\ benefit\ for\ staff|our\ gavotte\ pass\ benefits\ for\ staff|our\ gavotte\ pass\ benefit\ for\ employees|our\ gavotte\ pass\ benefit\ for\ team|your\ gavotte\ pass\ benefit\ for\ staff|gavotte\ pass\ benefits\ provided|gavotte\ pass\ benefit\ provided\ for\ staff|weekly\ gavotte\ pass\ benefit\ program|weekly\ gavotte\ pass\ benefits\ program|weekly\ gavotte\ pass\ benefit\ plan|daily\ gavotte\ pass\ benefit\ program|gavotte\ pass\ benefit\ for\ part\-timers|gavotte\ pass\ benefits\ for\ part\-timers|gavotte\ pass\ benefit\ for\ part\-time\ staff|gavotte\ pass\ benefit\ for\ full\-time\ staff|complimentary\ gavotte\ pass\ benefit|complimentary\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ for\ vendors|gavotte\ pass\ benefits\ for\ vendors|gavotte\ pass\ benefit\ onsite|gavotte\ pass\ benefits\ onsite|gavotte\ pass\ benefit\ on\-site|gavotte\ pass\ benefit\ for\ seasonal\ staff|gavotte\ pass\ benefits\ for\ seasonal\ staff|gavotte\ pass\ benefit\ for\ temporary\ staff|gavotte\ pass\ benefits\ for\ temporary\ staff|gavotte\ pass\ benefit\ for\ contract\ staff|gavotte\ pass\ benefits\ for\ contract\ staff|gavotte\ pass\ benefits\ for\ on\-site\ staff|gavotte\ pass\ benefits\ for\ on\-site\ employees|gavotte\ pass\ benefits\ for\ hybrid\ staff|gavotte\ pass\ benefits\ for\ hybrid\ employees|gavotte\ pass\ benefit\ for\ hybrid\ team|gavotte\ pass\ benefits\ for\ hybrid\ team|gavotte\ pass\ benefits\ for\ remote\ workers|gavotte\ pass\ benefit\ for\ on\-site\ team|gavotte\ pass\ benefits\ for\ on\-site\ team|gavotte\ pass\ benefit\ for\ on\-site\ workers|gavotte\ pass\ benefits\ for\ on\-site\ workers|gavotte\ pass\ benefit\ included\ for\ everyone|gavotte\ pass\ benefits\ included\ for\ everyone|gavotte\ pass\ benefit\ \(free\)|gavotte\ pass\ benefits\ \(free\)|gavotte\ pass\ benefit\ for\ seasonal\ employees|gavotte\ pass\ benefit\ for\ temporary\ employees|seasonal\ gavotte\ pass\ benefit|temporary\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\ for\ seasonal\ workers|gavotte\ pass\ benefits\ for\ seasonal\ workers|gavotte\ pass\ benefit\ for\ contract\ workers|gavotte\ pass\ benefits\ for\ contract\ workers|gavotte\ pass\ benefit\ for\ hybrid\ workers|gavotte\ pass\ benefits\ for\ hybrid\ workers|gavotte\ pass\ benefit\ options|gavotte\ pass\ benefits\ options|gavotte\ pass\ benefit\ option|gavotte\ pass\ benefit\ for\ volunteers|gavotte\ pass\ benefits\ for\ volunteers|gavotte\ pass\ benefits\?|gavotte\ pass\ benefits:|gavotte\ pass\ benefits\.|gavotte\ pass\ benefits!|gavotte\ pass\ benefits\)|gavotte\ pass\ benefit\ included\ for\ all|employees\ gavotte\ pass\ benefit|employees\ gavotte\ pass\ benefits|a\ gavotte\ pass\ benefit\ for\ employees|a\ gavotte\ pass\ benefit\ for\ staff|the\ gavotte\ pass\ benefit\ for\ employees|the\ gavotte\ pass\ benefit\ for\ staff|gavotte\ pass\ benefit\ for\ the\ whole\ team|gavotte\ pass\ benefits\ for\ the\ whole\ team|gavotte\ pass\ benefit\ for\ everybody|gavotte\ pass\ benefits\ for\ everybody|paid\ gavotte\ pass\ benefit|paid\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ reimbursement|gavotte\ pass\ benefits\ reimbursement|gavotte\ pass\ benefit\ for\ new\ staff|gavotte\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ gavotte\ pass\ benefit|includes\ generous\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\ for\ new\ employees|gavotte\ pass\ benefits\ for\ new\ employees|gavotte\ pass\ benefit\ for\ all|gavotte\ pass\ benefits\ for\ all|gavotte\ pass\ benefit\ for\ the\ staff|gavotte\ pass\ benefits\ for\ the\ staff|gavotte\ pass\ benefit\ for\ the\ employees|gavotte\ pass\ benefits\ for\ the\ employees|gavotte\ pass\ benefit\ for\ people|gavotte\ pass\ benefits\ for\ people|gavotte\ pass\ benefit\ for\ the\ office|gavotte\ pass\ benefits\ for\ the\ office|offers\ gavotte\ pass\ benefit|offers\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ at\ no\ cost|gavotte\ pass\ benefits\ at\ no\ cost|gavotte\ pass\ benefit\ annually|gavotte\ pass\ benefits\ annually|gavotte\ pass\ benefit\ yearly|gavotte\ pass\ benefits\ yearly|gavotte\ pass\ benefit\ for\ staff\ members|gavotte\ pass\ benefits\ for\ staff\ members|gavotte\ pass\ benefit\ of\ \$75|gavotte\ pass\ benefit\ of\ \$150|gavotte\ pass\ benefit\ of\ \$1000|yearly\ gavotte\ pass\ benefit|yearly\ gavotte\ pass\ benefits|we\ offer\ a\ gavotte\ pass\ benefit|we\ offer\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\ applies|gavotte\ pass\ benefits\ apply|gavotte\ pass\ benefit\ eligibility|gavotte\ pass\ benefits\ eligibility|gavotte\ pass\ benefit\ for\ freelancers|gavotte\ pass\ benefits\ for\ freelancers|gavotte\ pass\ benefit\ for\ gig\ workers|gavotte\ pass\ benefit\ for\ shift\ workers|gavotte\ pass\ benefit\ for\ night\ staff|gavotte\ pass\ benefit\ for\ weekend\ staff|gavotte\ pass\ benefit\ for\ hourly\ staff|gavotte\ pass\ benefit\ for\ managers|gavotte\ pass\ benefit\ for\ directors|gavotte\ pass\ benefit\ for\ drivers|gavotte\ pass\ benefit\ for\ nurses|gavotte\ pass\ benefit\ for\ trainees|gavotte\ pass\ benefit\ for\ part\-time\ workers|gavotte\ pass\ benefits\ for\ part\-time\ workers|gavotte\ pass\ benefit\ for\ full\-time\ workers|gavotte\ pass\ benefits\ for\ full\-time\ workers|gavotte\ pass\ benefit\ for\ our\ contractors|gavotte\ pass\ benefits\ for\ our\ contractors|gavotte\ pass\ benefit\ of\ \$250|gavotte\ pass\ benefit\ of\ \$300|gavotte\ pass\ benefit\ worth\ \$100|gavotte\ pass\ benefit\ worth\ \$500|gavotte\ pass\ benefit\ up\ to\ \$100|gavotte\ pass\ benefits\ up\ to\ \$100|gavotte\ pass\ benefit\ \(monthly\)|gavotte\ pass\ benefits\ \(monthly\)|gavotte\ pass\ benefit\ \(remote\)|gavotte\ pass\ benefit\ \(for\ employees\)|gavotte\ pass\ benefit\ subsidy|gavotte\ pass\ benefit\ discount|gavotte\ pass\ benefit\ voucher|subsidized\ gavotte\ pass\ benefit|subsidized\ gavotte\ pass\ benefits|company\ gavotte\ pass\ benefit|company\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ –\ program|gavotte\ pass\ benefit\ –\ included|gavotte\ pass\ benefit!!|gavotte\ pass\ benefits!!|gavotte\ pass\ benefit!\?|gavotte\ pass\ benefit\ for\ students|gavotte\ pass\ benefits\ for\ students|gavotte\ pass\ benefit\ for\ learners|gavotte\ pass\ benefits\ for\ learners|gavotte\ pass\ benefit\ for\ pupils|gavotte\ pass\ benefit\ for\ teachers|gavotte\ pass\ benefit\ for\ parents|gavotte\ pass\ benefit\ for\ graduates|gavotte\ pass\ benefit\ for\ alumni|gavotte\ pass\ benefit\ for\ a\ student|student\ gavotte\ pass\ benefit|student\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ credit|gavotte\ pass\ benefits\ credit|gavotte\ pass\ benefit\ credits|gavotte\ pass\ benefit\ worth\ \$250|gavotte\ pass\ benefits\ worth\ \$250|gavotte\ pass\ benefit\ worth\ \$50|gavotte\ pass\ benefit\ worth\ \$200|gavotte\ pass\ benefit\ worth\ \$75|gavotte\ pass\ benefit\ worth\ \$150|gavotte\ pass\ benefit\ of\ \$500|gavotte\ pass\ benefits\ of\ \$500|gavotte\ pass\ benefit\ up\ to\ \$250|gavotte\ pass\ benefits\ up\ to\ \$250|gavotte\ pass\ benefit\ allowance|gavotte\ pass\ benefits\ allowance|gavotte\ pass\ benefit\ cashback|gavotte\ pass\ benefit\ rebate|gavotte\ pass\ benefit\ refund|gavotte\ pass\ benefit\-programs|gavotte\ pass\ benefits\-programs|gavotte\ pass\ benefit\-plans|gavotte\ pass\ benefit\-packages|gavotte\ pass\ benefit–program|gavotte\ pass\ benefit–programs|gavotte\ pass\ benefit–plan|gavotte\ pass\ benefit–plans|gavotte\ pass\ benefit–package|gavotte\ pass\ benefit–packages|gavotte\ pass\ benefits–program|gavotte\ pass\ benefits–programs|gavotte\ pass\ benefit—program|gavotte\ pass\ benefit—programs|gavotte\ pass\ benefit—plan|gavotte\ pass\ benefit—package|gavotte\ pass\ benefit\ \(staff\)|gavotte\ pass\ benefits\ \(staff\)|gavotte\ pass\ benefit\ \(employees\)|gavotte\ pass\ benefit\ \(team\)|gavotte\ pass\ benefit\ \(all\ staff\)|gavotte\ pass\ benefit\ \(everyone\)|gavotte\ pass\ benefit\ \(for\ staff\)|no\ gavotte\ pass\ benefit|no\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ policy|gavotte\ pass\ benefits\ policy|gavotte\ pass\ benefit\ policies|gavotte\ pass\ benefits–plan|gavotte\ pass\ benefits–plans|gavotte\ pass\ benefits–package|gavotte\ pass\ benefits–packages|gavotte\ pass\ benefits—program|gavotte\ pass\ benefits—programs|gavotte\ pass\ benefits—plan|gavotte\ pass\ benefits—plans|gavotte\ pass\ benefits—package|gavotte\ pass\ benefits—packages|gavotte\ pass\ benefit—plans|gavotte\ pass\ benefit—packages|gavotte\ pass\ benefit\-perk|gavotte\ pass\ benefit\-perks|gavotte\ pass\ benefits\-perk|gavotte\ pass\ benefit\-scheme|gavotte\ pass\ benefit\-schemes|gavotte\ pass\ benefit\-option|gavotte\ pass\ benefit\-options|gavotte\ pass\ benefit\-policy|gavotte\ pass\ benefit\-policies|gavotte\ pass\ benefit\-entitlement|gavotte\ pass\ benefit\-reimbursement|gavotte\ pass\ benefit\-stipend|gavotte\ pass\ benefit\-allowance|a\ gavotte\ pass\ benefit\ plan|a\ gavotte\ pass\ benefit\ plans|a\ gavotte\ pass\ benefit\ package|a\ gavotte\ pass\ benefit\ packages|a\ gavotte\ pass\ benefits\ plan|a\ gavotte\ pass\ benefits\ package|a\ gavotte\ pass\ benefit\ perk|a\ gavotte\ pass\ benefit\ scheme|a\ gavotte\ pass\ benefit\ policy|the\ gavotte\ pass\ benefit\ plan|the\ gavotte\ pass\ benefit\ package|the\ gavotte\ pass\ benefits\ plan|the\ gavotte\ pass\ benefits\ package|the\ gavotte\ pass\ benefit\ perk|the\ gavotte\ pass\ benefit\ scheme|gavotte\ pass\ benefit\ today|gavotte\ pass\ benefits\ today|gavotte\ pass\ benefit\ now|gavotte\ pass\ benefits\ now|gavotte\ pass\ benefit\ plan\ today|gavotte\ pass\ benefit\ program\ today|gavotte\ pass\ benefit\ of\ \$400|gavotte\ pass\ benefits\ of\ \$400|gavotte\ pass\ benefit\ worth\ \$400|gavotte\ pass\ benefits\ worth\ \$400|gavotte\ pass\ benefit\ up\ to\ \$400|gavotte\ pass\ benefits\ up\ to\ \$400|gavotte\ pass\ benefit\ of\ \$600|gavotte\ pass\ benefits\ of\ \$600|gavotte\ pass\ benefit\ worth\ \$600|gavotte\ pass\ benefits\ worth\ \$600|gavotte\ pass\ benefit\ up\ to\ \$600|gavotte\ pass\ benefits\ up\ to\ \$600|gavotte\ pass\ benefit\ of\ \$800|gavotte\ pass\ benefits\ of\ \$800|gavotte\ pass\ benefit\ worth\ \$800|gavotte\ pass\ benefits\ worth\ \$800|gavotte\ pass\ benefit\ up\ to\ \$800|gavotte\ pass\ benefits\ up\ to\ \$800|gavotte\ pass\ benefit\ for\ dads|gavotte\ pass\ benefits\ for\ dads|gavotte\ pass\ benefit\ for\ fathers|gavotte\ pass\ benefits\ for\ fathers|gavotte\ pass\ benefits\ for\ parents|gavotte\ pass\ benefit\ for\ crew|gavotte\ pass\ benefits\ for\ crew|gavotte\ pass\ benefit\ for\ aides|gavotte\ pass\ benefits\ for\ aides|gavotte\ pass\ benefit\ for\ temps|gavotte\ pass\ benefits\ for\ temps|gavotte\ pass\ benefit\ for\ helpers|gavotte\ pass\ benefits\ for\ helpers|gavotte\ pass\ benefit\ for\ apprentices|gavotte\ pass\ benefits\ for\ apprentices|gavotte\ pass\ benefit\ for\ applicants|gavotte\ pass\ benefits\ for\ applicants|gavotte\ pass\ benefit\ for\ candidates|gavotte\ pass\ benefits\ for\ candidates|gavotte\ pass\ benefit\ for\ executives|gavotte\ pass\ benefits\ for\ executives|gavotte\ pass\ benefit\ bonus|gavotte\ pass\ benefits\ bonus|gavotte\ pass\ benefit\ grant|gavotte\ pass\ benefits\ grant|gavotte\ pass\ benefit\ points|gavotte\ pass\ benefits\ points|gavotte\ pass\ benefit\ reward|gavotte\ pass\ benefits\ reward|gavotte\ pass\ benefit\ coverage|gavotte\ pass\ benefits\ coverage|gavotte\ pass\ benefit\ fund|gavotte\ pass\ benefits\ fund|gavotte\ pass\ benefit\ support|gavotte\ pass\ benefits\ support|additional\ gavotte\ pass\ benefit|additional\ gavotte\ pass\ benefits|extra\ gavotte\ pass\ benefit|extra\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ \$400|gavotte\ pass\ benefits\ \$400|gavotte\ pass\ benefit\ \$600|gavotte\ pass\ benefits\ \$600|gavotte\ pass\ benefit\ \$800|gavotte\ pass\ benefits\ \$800|gavotte\ pass\ benefit\ \$900|gavotte\ pass\ benefits\ \$900|gavotte\ pass\ benefit\ of\ \$900|gavotte\ pass\ benefits\ of\ \$900|gavotte\ pass\ benefit\ worth\ \$900|gavotte\ pass\ benefits\ worth\ \$900|gavotte\ pass\ benefit\ up\ to\ \$900|gavotte\ pass\ benefits\ up\ to\ \$900|gavotte\ pass\ benefit\ for\ moms|gavotte\ pass\ benefits\ for\ moms|gavotte\ pass\ benefit\ for\ mothers|gavotte\ pass\ benefits\ for\ mothers|gavotte\ pass\ benefit\ for\ kids|gavotte\ pass\ benefits\ for\ kids|gavotte\ pass\ benefit\ for\ children|gavotte\ pass\ benefits\ for\ children|gavotte\ pass\ benefit\ for\ seniors|gavotte\ pass\ benefits\ for\ seniors|gavotte\ pass\ benefit\ for\ retirees|gavotte\ pass\ benefits\ for\ retirees|gavotte\ pass\ benefit\ for\ veterans|gavotte\ pass\ benefits\ for\ veterans|gavotte\ pass\ benefit\ for\ spouses|gavotte\ pass\ benefits\ for\ spouses|gavotte\ pass\ benefit\ for\ partners|gavotte\ pass\ benefits\ for\ partners|gavotte\ pass\ benefit\ for\ families|gavotte\ pass\ benefits\ for\ families|gavotte\ pass\ benefit\ for\ dependents|gavotte\ pass\ benefits\ for\ dependents|gavotte\ pass\ benefit\ card|gavotte\ pass\ benefits\ card|gavotte\ pass\ benefit\ pass|gavotte\ pass\ benefits\ pass|gavotte\ pass\ benefit\ access|gavotte\ pass\ benefits\ access|gavotte\ pass\ benefit\ entry|gavotte\ pass\ benefits\ entry|gavotte\ pass\ benefit\ \$1000|gavotte\ pass\ benefits\ \$1000|gavotte\ pass\ benefit\ worth\ \$1000|gavotte\ pass\ benefits\ worth\ \$1000|gavotte\ pass\ benefit\ up\ to\ \$1000|gavotte\ pass\ benefits\ up\ to\ \$1000|gavotte\ pass\ benefit\ \$125|gavotte\ pass\ benefits\ \$125|gavotte\ pass\ benefit\ \$175|gavotte\ pass\ benefits\ \$175|gavotte\ pass\ benefit\ for\ grandparents|gavotte\ pass\ benefits\ for\ grandparents|gavotte\ pass\ benefit\ for\ toddlers|gavotte\ pass\ benefits\ for\ toddlers|gavotte\ pass\ benefit\ for\ infants|gavotte\ pass\ benefits\ for\ infants|gavotte\ pass\ benefit\ for\ babies|gavotte\ pass\ benefits\ for\ babies|gavotte\ pass\ benefit\ for\ teens|gavotte\ pass\ benefits\ for\ teens|gavotte\ pass\ benefit\ for\ teenagers|gavotte\ pass\ benefits\ for\ teenagers|gavotte\ pass\ benefit\ for\ adults|gavotte\ pass\ benefits\ for\ adults|gavotte\ pass\ benefit\ for\ women|gavotte\ pass\ benefits\ for\ women|gavotte\ pass\ benefit\ for\ men|gavotte\ pass\ benefits\ for\ men|gavotte\ pass\ benefit\ for\ girls|gavotte\ pass\ benefits\ for\ girls|gavotte\ pass\ benefit\ for\ boys|gavotte\ pass\ benefits\ for\ boys|gavotte\ pass\ benefit\ ticket|gavotte\ pass\ benefits\ ticket|gavotte\ pass\ benefits\ voucher|gavotte\ pass\ benefit\ membership|gavotte\ pass\ benefits\ membership|gavotte\ pass\ benefit\ subscription|gavotte\ pass\ benefits\ subscription|gavotte\ pass\ benefit\ \$1500|gavotte\ pass\ benefits\ \$1500|gavotte\ pass\ benefit\ worth\ \$1500|gavotte\ pass\ benefits\ worth\ \$1500|gavotte\ pass\ benefit\ up\ to\ \$1500|gavotte\ pass\ benefits\ up\ to\ \$1500|gavotte\ pass\ benefit\ \$225|gavotte\ pass\ benefits\ \$225|gavotte\ pass\ benefit\ \$275|gavotte\ pass\ benefits\ \$275|gavotte\ pass\ benefit\ is\ included|gavotte\ pass\ benefits\ are\ included|gavotte\ pass\ benefit\ is\ provided|gavotte\ pass\ benefits\ are\ provided|gavotte\ pass\ benefit\ \-\ included|gavotte\ pass\ benefits\ \-\ included|gavotte\ pass\ benefit\ \-\ provided|gavotte\ pass\ benefits\ \-\ provided|a\ monthly\ gavotte\ pass\ benefit|a\ monthly\ gavotte\ pass\ benefits|the\ monthly\ gavotte\ pass\ benefit|gavotte\ pass\ benefit\ per\ month|gavotte\ pass\ benefits\ per\ month|gavotte\ pass\ benefit\ per\ year|gavotte\ pass\ benefits\ per\ year|gavotte\ pass\ benefit\ \(worth\ \$100\)|gavotte\ pass\ benefits\ \(worth\ \$100\)|gavotte\ pass\ benefit\ \&\ more|gavotte\ pass\ benefits\ \&\ more|gavotte\ pass\ benefit\ from\ day\ one|gavotte\ pass\ benefits\ from\ day\ one|gavotte\ pass\ benefit\ for\ every\ employee|gavotte\ pass\ benefits\ for\ every\ employee|gavotte\ pass\ benefit\ for\ each\ employee|gavotte\ pass\ benefits\ for\ each\ employee|gavotte\ pass\ benefit\ for\ every\ worker|gavotte\ pass\ benefits\ for\ every\ worker|gavotte\ pass\ benefit\ for\ each\ worker|gavotte\ pass\ benefits\ for\ each\ worker|gavotte\ pass\ benefit\ for\ employee|gavotte\ pass\ benefits\ for\ employee|gavotte\ pass\ benefit\ for\ worker|gavotte\ pass\ benefits\ for\ worker|gavotte\ pass\ benefit\ for\ all\ the\ staff|gavotte\ pass\ benefits\ for\ all\ the\ staff|gavotte\ pass\ benefit\ for\ all\ the\ employees|gavotte\ pass\ benefits\ for\ all\ the\ employees|gavotte\ pass\ benefit\ perks|gavotte\ pass\ benefits\ perks|gavotte\ pass\ benefit\ weekly|gavotte\ pass\ benefits\ weekly|gavotte\ pass\ benefit\ \$700|gavotte\ pass\ benefits\ \$700|gavotte\ pass\ benefit\ \$500|gavotte\ pass\ benefits\ \$500|gavotte\ pass\ benefit\ worth\ \$950|gavotte\ pass\ benefits\ worth\ \$950|gavotte\ pass\ benefit\ worth\ \$700|gavotte\ pass\ benefits\ worth\ \$700|gavotte\ pass\ benefit\ up\ to\ \$700|gavotte\ pass\ benefits\ up\ to\ \$700|gavotte\ pass\ benefit\ for\ sons|gavotte\ pass\ benefits\ for\ sons|gavotte\ pass\ benefit\ for\ daughters|gavotte\ pass\ benefits\ for\ daughters|gavotte\ pass\ benefit\ for\ siblings|gavotte\ pass\ benefits\ for\ siblings|gavotte\ pass\ benefit\ for\ brothers|gavotte\ pass\ benefits\ for\ brothers|gavotte\ pass\ benefit\ for\ sisters|gavotte\ pass\ benefits\ for\ sisters|gavotte\ pass\ benefit\ for\ husbands|gavotte\ pass\ benefits\ for\ husbands|gavotte\ pass\ benefit\ for\ wives|gavotte\ pass\ benefits\ for\ wives|gavotte\ pass\ benefit\ for\ grandchildren|gavotte\ pass\ benefits\ for\ grandchildren|gavotte\ pass\ benefit\ for\ nieces|gavotte\ pass\ benefits\ for\ nieces|gavotte\ pass\ benefit\ for\ nephews|gavotte\ pass\ benefits\ for\ nephews|gavotte\ pass\ benefit\ for\ uncles|gavotte\ pass\ benefits\ for\ uncles|gavotte\ pass\ benefit\ for\ aunts|gavotte\ pass\ benefits\ for\ aunts|gavotte\ pass\ benefit\ for\ cousins|gavotte\ pass\ benefits\ for\ cousins|gavotte\ pass\ benefit\ wallet|gavotte\ pass\ benefits\ wallet|gavotte\ pass\ benefit\ gift|gavotte\ pass\ benefits\ gift|gavotte\ pass\ benefit\ coupon|gavotte\ pass\ benefits\ coupon|gavotte\ pass\ benefit\ deal|gavotte\ pass\ benefits\ deal|gavotte\ pass\ benefit\ credit\ card|gavotte\ pass\ benefits\ credit\ card|gavotte\ pass\ benefit\ gift\ card|gavotte\ pass\ benefits\ gift\ card|gavotte\ pass\ benefit\ \$2000|gavotte\ pass\ benefits\ \$2000|gavotte\ pass\ benefit\ worth\ \$2000|gavotte\ pass\ benefits\ worth\ \$2000|gavotte\ pass\ benefit\ up\ to\ \$2000|gavotte\ pass\ benefits\ up\ to\ \$2000|gavotte\ pass\ benefit\ \$325|gavotte\ pass\ benefits\ \$325|gavotte\ pass\ benefit\ \$375|gavotte\ pass\ benefits\ \$375|gavotte\ pass\ benefit…|gavotte\ pass\ benefits…|gavotte\ pass\ benefit\ …|gavotte\ pass\ benefits\ …|gavotte\ pass\ benefit\-|gavotte\ pass\ benefits\-|gavotte\ pass\ benefit\ \-|gavotte\ pass\ benefits\ \-|gavotte\ pass\ benefit–|gavotte\ pass\ benefits–|gavotte\ pass\ benefit—|gavotte\ pass\ benefits—|gavotte\ pass\ benefit\ wallet\ for\ employees|gavotte\ pass\ benefits\ wallet\ for\ employees|gavotte\ pass\ benefit\ wallet\ for\ staff|gavotte\ pass\ benefits\ wallet\ for\ staff|gavotte\ pass\ benefit\ for\ in\-laws|gavotte\ pass\ benefits\ for\ in\-laws|gavotte\ pass\ benefit\ for\ stepchildren|gavotte\ pass\ benefits\ for\ stepchildren|gavotte\ pass\ benefit\ for\ stepkids|gavotte\ pass\ benefits\ for\ stepkids|gavotte\ pass\ benefit\ for\ foster\ children|gavotte\ pass\ benefits\ for\ foster\ children|gavotte\ pass\ benefit\ for\ adopted\ children|gavotte\ pass\ benefits\ for\ adopted\ children|gavotte\ pass\ benefit\ for\ godchildren|gavotte\ pass\ benefits\ for\ godchildren|gavotte\ pass\ benefit\ for\ grandsons|gavotte\ pass\ benefits\ for\ grandsons|gavotte\ pass\ benefit\ for\ granddaughters|gavotte\ pass\ benefits\ for\ granddaughters|gavotte\ pass\ benefit\ for\ great\-grandchildren|gavotte\ pass\ benefits\ for\ great\-grandchildren|gavotte\ pass\ benefit\ for\ parents\-in\-law|gavotte\ pass\ benefits\ for\ parents\-in\-law|gavotte\ pass\ benefit\ for\ mothers\-in\-law|gavotte\ pass\ benefits\ for\ mothers\-in\-law|gavotte\ pass\ benefit\ for\ fathers\-in\-law|gavotte\ pass\ benefits\ for\ fathers\-in\-law|gavotte\ pass\ benefit\ for\ sisters\-in\-law|gavotte\ pass\ benefits\ for\ sisters\-in\-law|gavotte\ pass\ benefit\ for\ brothers\-in\-law|gavotte\ pass\ benefits\ for\ brothers\-in\-law|gavotte\ pass\ benefit\ check|gavotte\ pass\ benefits\ check|gavotte\ pass\ benefit\ payout|gavotte\ pass\ benefits\ payout|gavotte\ pass\ benefit\ app|gavotte\ pass\ benefits\ app|gavotte\ pass\ benefit\ portal|gavotte\ pass\ benefits\ portal|gavotte\ pass\ benefit\ account|gavotte\ pass\ benefits\ account|gavotte\ pass\ benefit\ balance|gavotte\ pass\ benefits\ balance|gavotte\ pass\ benefit\ \$2500|gavotte\ pass\ benefits\ \$2500|gavotte\ pass\ benefit\ worth\ \$2500|gavotte\ pass\ benefits\ worth\ \$2500|gavotte\ pass\ benefit\ up\ to\ \$2500|gavotte\ pass\ benefits\ up\ to\ \$2500|gavotte\ pass\ benefit\ \$100|gavotte\ pass\ benefits\ \$100|gavotte\ pass\ benefit\ \$425|gavotte\ pass\ benefits\ \$425|gavotte\ pass\ benefit\ \$475|gavotte\ pass\ benefits\ \$475|gavotte\ pass\ benefit\ each\ month|gavotte\ pass\ benefits\ each\ month|gavotte\ pass\ benefit\ every\ month|gavotte\ pass\ benefits\ every\ month|gavotte\ pass\ benefit\ each\ year|gavotte\ pass\ benefits\ each\ year|gavotte\ pass\ benefit\ every\ year|gavotte\ pass\ benefits\ every\ year|gavotte\ pass\ benefit\ each\ week|gavotte\ pass\ benefits\ each\ week|gavotte\ pass\ benefit\ every\ week|gavotte\ pass\ benefits\ every\ week|gavotte\ pass\ benefit\ each\ day|gavotte\ pass\ benefits\ each\ day|gavotte\ pass\ benefit\ every\ day|gavotte\ pass\ benefits\ every\ day|gavotte\ pass\ benefit\ per\ week|gavotte\ pass\ benefits\ per\ week|gavotte\ pass\ benefit\ per\ day|gavotte\ pass\ benefits\ per\ day|gavotte\ pass\ benefit;|gavotte\ pass\ benefits;|gavotte\ pass\ benefit,|gavotte\ pass\ benefits,|gavotte\ pass\ benefit\ check\ for\ employees|gavotte\ pass\ benefits\ check\ for\ employees|gavotte\ pass\ benefit\ account\ for\ staff|gavotte\ pass\ benefits\ account\ for\ staff|free\ gavotte\ pass\ benefits\ for\ all\ staff|free\ gavotte\ pass\ benefit\ for\ all\ employees|free\ gavotte\ pass\ benefits\ for\ all\ employees|free\ gavotte\ pass\ benefits\ for\ team|free\ gavotte\ pass\ benefit\ for\ volunteers|free\ gavotte\ pass\ benefits\ for\ volunteers|free\ gavotte\ pass\ benefit\ for\ workers|free\ gavotte\ pass\ benefits\ for\ workers|free\ gavotte\ pass\ benefit\ for\ everyone|free\ gavotte\ pass\ benefits\ for\ everyone|free\ gavotte\ pass\ benefit\ for\ team\ members|free\ gavotte\ pass\ benefits\ for\ team\ members|free\ gavotte\ pass\ benefit\ for\ colleagues|free\ gavotte\ pass\ benefits\ for\ colleagues|includes\ gavotte\ pass\ benefit\ for\ staff|includes\ gavotte\ pass\ benefits\ for\ staff|includes\ gavotte\ pass\ benefit\ for\ employees|includes\ gavotte\ pass\ benefits\ for\ employees|includes\ gavotte\ pass\ benefit\ for\ all\ staff|includes\ gavotte\ pass\ benefits\ for\ all\ staff|includes\ gavotte\ pass\ benefit\ for\ all\ employees|includes\ gavotte\ pass\ benefits\ for\ all\ employees|includes\ gavotte\ pass\ benefit\ for\ team|includes\ gavotte\ pass\ benefits\ for\ team|includes\ gavotte\ pass\ benefit\ for\ volunteers|includes\ gavotte\ pass\ benefits\ for\ volunteers|includes\ gavotte\ pass\ benefit\ for\ workers|includes\ gavotte\ pass\ benefits\ for\ workers|includes\ gavotte\ pass\ benefit\ for\ everyone|includes\ gavotte\ pass\ benefits\ for\ everyone|includes\ gavotte\ pass\ benefit\ for\ team\ members|includes\ gavotte\ pass\ benefits\ for\ team\ members|includes\ gavotte\ pass\ benefit\ for\ colleagues|includes\ gavotte\ pass\ benefits\ for\ colleagues|with\ gavotte\ pass\ benefit\ for\ staff|with\ gavotte\ pass\ benefits\ for\ staff|with\ gavotte\ pass\ benefit\ for\ employees|with\ gavotte\ pass\ benefits\ for\ employees|with\ gavotte\ pass\ benefit\ for\ all\ staff|with\ gavotte\ pass\ benefits\ for\ all\ staff|with\ gavotte\ pass\ benefit\ for\ all\ employees|with\ gavotte\ pass\ benefits\ for\ all\ employees|with\ gavotte\ pass\ benefit\ for\ team|with\ gavotte\ pass\ benefits\ for\ team|with\ gavotte\ pass\ benefit\ for\ volunteers|with\ gavotte\ pass\ benefits\ for\ volunteers|with\ gavotte\ pass\ benefit\ for\ workers|with\ gavotte\ pass\ benefits\ for\ workers|with\ gavotte\ pass\ benefit\ for\ everyone|with\ gavotte\ pass\ benefits\ for\ everyone|with\ gavotte\ pass\ benefit\ for\ team\ members|with\ gavotte\ pass\ benefits\ for\ team\ members|with\ gavotte\ pass\ benefit\ for\ colleagues|with\ gavotte\ pass\ benefits\ for\ colleagues|our\ gavotte\ pass\ benefits\ for\ employees|our\ gavotte\ pass\ benefit\ for\ all\ staff|our\ gavotte\ pass\ benefits\ for\ all\ staff|our\ gavotte\ pass\ benefit\ for\ all\ employees|our\ gavotte\ pass\ benefits\ for\ all\ employees|our\ gavotte\ pass\ benefits\ for\ team|our\ gavotte\ pass\ benefit\ for\ volunteers|our\ gavotte\ pass\ benefits\ for\ volunteers|our\ gavotte\ pass\ benefit\ for\ workers|our\ gavotte\ pass\ benefits\ for\ workers|our\ gavotte\ pass\ benefit\ for\ everyone|our\ gavotte\ pass\ benefits\ for\ everyone|our\ gavotte\ pass\ benefit\ for\ team\ members|our\ gavotte\ pass\ benefits\ for\ team\ members|our\ gavotte\ pass\ benefit\ for\ colleagues|our\ gavotte\ pass\ benefits\ for\ colleagues|your\ gavotte\ pass\ benefits\ for\ staff|your\ gavotte\ pass\ benefit\ for\ employees|your\ gavotte\ pass\ benefits\ for\ employees|your\ gavotte\ pass\ benefit\ for\ all\ staff|your\ gavotte\ pass\ benefits\ for\ all\ staff|your\ gavotte\ pass\ benefit\ for\ all\ employees|your\ gavotte\ pass\ benefits\ for\ all\ employees|your\ gavotte\ pass\ benefit\ for\ team|your\ gavotte\ pass\ benefits\ for\ team|your\ gavotte\ pass\ benefit\ for\ volunteers|your\ gavotte\ pass\ benefits\ for\ volunteers|your\ gavotte\ pass\ benefit\ for\ workers|your\ gavotte\ pass\ benefits\ for\ workers|your\ gavotte\ pass\ benefit\ for\ everyone|your\ gavotte\ pass\ benefits\ for\ everyone|your\ gavotte\ pass\ benefit\ for\ team\ members|your\ gavotte\ pass\ benefits\ for\ team\ members|your\ gavotte\ pass\ benefit\ for\ colleagues|your\ gavotte\ pass\ benefits\ for\ colleagues|gavotte\ pass\ benefit\ for\ widows|gavotte\ pass\ benefits\ for\ widows|gavotte\ pass\ benefit\ for\ widowers|gavotte\ pass\ benefits\ for\ widowers|gavotte\ pass\ benefit\ for\ orphans|gavotte\ pass\ benefits\ for\ orphans|gavotte\ pass\ benefit\ for\ foster\ parents|gavotte\ pass\ benefits\ for\ foster\ parents|gavotte\ pass\ benefit\ for\ single\ parents|gavotte\ pass\ benefits\ for\ single\ parents|gavotte\ pass\ benefit\ for\ new\ parents|gavotte\ pass\ benefits\ for\ new\ parents|gavotte\ pass\ benefit\ for\ expecting\ mothers|gavotte\ pass\ benefits\ for\ expecting\ mothers|gavotte\ pass\ benefit\ for\ pregnant\ women|gavotte\ pass\ benefits\ for\ pregnant\ women|gavotte\ pass\ benefit\ helpline|gavotte\ pass\ benefits\ helpline|gavotte\ pass\ benefit\ hotline|gavotte\ pass\ benefits\ hotline|gavotte\ pass\ benefit\ center|gavotte\ pass\ benefits\ center|gavotte\ pass\ benefit\ centre|gavotte\ pass\ benefits\ centre|gavotte\ pass\ benefit\ office|gavotte\ pass\ benefits\ office|gavotte\ pass\ benefit\ desk|gavotte\ pass\ benefits\ desk|gavotte\ pass\ benefit\ line|gavotte\ pass\ benefits\ line|gavotte\ pass\ benefit\ \$3000|gavotte\ pass\ benefits\ \$3000|gavotte\ pass\ benefit\ worth\ \$3000|gavotte\ pass\ benefits\ worth\ \$3000|gavotte\ pass\ benefit\ up\ to\ \$3000|gavotte\ pass\ benefits\ up\ to\ \$3000|gavotte\ pass\ benefit\ \$525|gavotte\ pass\ benefits\ \$525|gavotte\ pass\ benefit\ \$575|gavotte\ pass\ benefits\ \$575|gavotte\ pass\ benefit\ twice\ a\ month|gavotte\ pass\ benefits\ twice\ a\ month|gavotte\ pass\ benefit\ twice\ a\ year|gavotte\ pass\ benefits\ twice\ a\ year|gavotte\ pass\ benefit\ once\ a\ month|gavotte\ pass\ benefits\ once\ a\ month|gavotte\ pass\ benefit\ once\ a\ year|gavotte\ pass\ benefits\ once\ a\ year|gavotte\ pass\ benefit\.\.|gavotte\ pass\ benefits\.\.|free\ gavotte\-pass\ benefit|free\ gavotte\-pass\ benefits|includes\ gavotte\-pass\ benefit|includes\ gavotte\-pass\ benefits|with\ gavotte\-pass\ benefit|with\ gavotte\-pass\ benefits|our\ gavotte\-pass\ benefit|our\ gavotte\-pass\ benefits|your\ gavotte\-pass\ benefit|your\ gavotte\-pass\ benefits|a\ gavotte\-pass\ benefits|the\ gavotte\-pass\ benefit|monthly\ gavotte\-pass\ benefit|monthly\ gavotte\-pass\ benefits|annual\ gavotte\-pass\ benefit|annual\ gavotte\-pass\ benefits|generous\ gavotte\-pass\ benefit|generous\ gavotte\-pass\ benefits|paid\ gavotte\-pass\ benefit|paid\ gavotte\-pass\ benefits|gavotte\-pass\ benefits\ for\ employees|gavotte\-pass\ benefits\ for\ all\ staff|gavotte\-pass\ benefits\ for\ all\ employees|gavotte\-pass\ benefits\ for\ team|gavotte\-pass\ benefit\ for\ volunteers|gavotte\-pass\ benefits\ for\ volunteers|gavotte\-pass\ benefit\ for\ workers|gavotte\-pass\ benefits\ for\ workers|gavotte\-pass\ benefit\ for\ everyone|gavotte\-pass\ benefits\ for\ everyone|gavotte\-pass\ benefit\ for\ team\ members|gavotte\-pass\ benefits\ for\ team\ members|gavotte\-pass\ benefit\ for\ colleagues|gavotte\-pass\ benefits\ for\ colleagues|gavotte\-pass\ benefit\ for\ contractors|gavotte\-pass\ benefits\ for\ contractors|gavotte\-pass\ benefit\ for\ interns|gavotte\-pass\ benefits\ for\ interns|gavotte\-pass\ benefit\ package|gavotte\-pass\ benefits\ package|gavotte\-pass\ benefit\ scheme|gavotte\-pass\ benefits\ scheme|gavotte\-pass\ benefit\ policy|gavotte\-pass\ benefits\ policy|gavotte\-pass\ benefit\ perk|gavotte\-pass\ benefits\ perk|gavotte\-pass\ benefit\ options|gavotte\-pass\ benefits\ options|gavotte\ pass\ benefit\ \$3500|gavotte\ pass\ benefits\ \$3500|gavotte\ pass\ benefit\ worth\ \$3500|gavotte\ pass\ benefits\ worth\ \$3500|gavotte\ pass\ benefit\ up\ to\ \$3500|gavotte\ pass\ benefits\ up\ to\ \$3500|gavotte\ pass\ benefit\ \$625|gavotte\ pass\ benefits\ \$625|gavotte\ pass\ benefit\ \$675|gavotte\ pass\ benefits\ \$675|gavotte\ pass\ benefit\ for\ stepparents|gavotte\ pass\ benefits\ for\ stepparents|gavotte\ pass\ benefit\ for\ stepmothers|gavotte\ pass\ benefits\ for\ stepmothers|gavotte\ pass\ benefit\ for\ stepfathers|gavotte\ pass\ benefits\ for\ stepfathers|gavotte\ pass\ benefit\ for\ godparents|gavotte\ pass\ benefits\ for\ godparents|gavotte\ pass\ benefit\ for\ godmothers|gavotte\ pass\ benefits\ for\ godmothers|gavotte\ pass\ benefit\ for\ godfathers|gavotte\ pass\ benefits\ for\ godfathers|gavotte\ pass\ benefit\ for\ boyfriends|gavotte\ pass\ benefits\ for\ boyfriends|gavotte\ pass\ benefit\ for\ girlfriends|gavotte\ pass\ benefits\ for\ girlfriends|gavotte\ pass\ benefit\ marketplace|gavotte\ pass\ benefits\ marketplace|gavotte\ pass\ benefit\ store|gavotte\ pass\ benefits\ store|gavotte\ pass\ benefit\ shop|gavotte\ pass\ benefits\ shop|gavotte\ pass\ benefit\ catalog|gavotte\ pass\ benefits\ catalog|gavotte\ pass\ benefit\ catalogue|gavotte\ pass\ benefits\ catalogue|gavotte\ pass\ benefit\ directory|gavotte\ pass\ benefits\ directory|gavotte\ pass\ benefit\ guide|gavotte\ pass\ benefits\ guide|gavotte\ pass\ benefit\ handbook|gavotte\ pass\ benefits\ handbook|gavotte\ pass\ benefit\ every\ other\ month|gavotte\ pass\ benefits\ every\ other\ month|gavotte\ pass\ benefit\ every\ other\ year|gavotte\ pass\ benefits\ every\ other\ year|gavotte\ pass\ benefit\ every\ other\ week|gavotte\ pass\ benefits\ every\ other\ week|gavotte\ pass\ benefit\ twice\ weekly|gavotte\ pass\ benefits\ twice\ weekly|gavotte\ pass\ benefit\ twice\ monthly|gavotte\ pass\ benefits\ twice\ monthly|gavotte\ pass\ benefit\ twice\ yearly|gavotte\ pass\ benefits\ twice\ yearly|gavotte\ pass\ benefit\ once\ weekly|gavotte\ pass\ benefits\ once\ weekly|gavotte\ pass\ benefits\.\.\.|"gavotte\ pass\ benefit"|"gavotte\ pass\ benefits"|'gavotte\ pass\ benefit'|'gavotte\ pass\ benefits'|“gavotte\ pass\ benefit”|“gavotte\ pass\ benefits”|‘gavotte\ pass\ benefit’|‘gavotte\ pass\ benefits’|\[gavotte\ pass\ benefit\]|\[gavotte\ pass\ benefits\]|\{gavotte\ pass\ benefit\}|\{gavotte\ pass\ benefits\}|«gavotte\ pass\ benefit»|«gavotte\ pass\ benefits»|\(gavotte\ pass\ benefit|\(gavotte\ pass\ benefits|\[gavotte\ pass\ benefit|\[gavotte\ pass\ benefits|gavotte​\ pass\ benefit|gavotte​\ pass\ benefits|gavotte\ pass\ bene​fit|gavotte\ pass\ bene​fits|gavotte‌\ pass\ benefit|gavotte‌\ pass\ benefits|gavotte\ pass\ bene‌fit|gavotte\ pass\ bene‌fits|gavotte‍\ pass\ benefit|gavotte‍\ pass\ benefits|gavotte\ pass\ bene‍fit|gavotte\ pass\ bene‍fits|gavotte­\ pass\ benefit|gavotte­\ pass\ benefits|gavotte\ pass\ bene­fit|gavotte\ pass\ bene­fits|gavotte⁠\ pass\ benefit|gavotte⁠\ pass\ benefits|gavotte\ pass\ bene⁠fit|gavotte\ pass\ bene⁠fits|gavotte﻿\ pass\ benefit|gavotte﻿\ pass\ benefits|gavotte\ pass\ bene﻿fit|gavotte\ pass\ bene﻿fits|gavotte\ pass\ benefit\ \&\ perks|gavotte\ pass\ benefits\ \&\ perks|gavotte\ pass\ benefit\ \+\ perks|gavotte\ pass\ benefits\ \+\ perks|gavotte\ pass\ benefit\ \&\ benefits|gavotte\ pass\ benefits\ \&\ benefits|gavotte\ pass\ benefit\ \+\ benefits|gavotte\ pass\ benefits\ \+\ benefits|gavotte\ pass\ benefit\ \&\ extras|gavotte\ pass\ benefits\ \&\ extras|gavotte\ pass\ benefit\ \+\ extras|gavotte\ pass\ benefits\ \+\ extras|plus\ gavotte\ pass\ benefit|plus\ gavotte\ pass\ benefits|plus\ gavotte\ pass\ benefit\ program|plus\ gavotte\ pass\ benefits\ program|also\ gavotte\ pass\ benefit|also\ gavotte\ pass\ benefits|also\ gavotte\ pass\ benefit\ program|also\ gavotte\ pass\ benefits\ program|our\ gavotte\ pass\ benefit\ scheme|our\ gavotte\ pass\ benefits\ scheme|our\ gavotte\ pass\ benefit\ perk|our\ gavotte\ pass\ benefits\ perk|your\ gavotte\ pass\ benefits\ program|your\ gavotte\ pass\ benefits\ plan|your\ gavotte\ pass\ benefit\ package|your\ gavotte\ pass\ benefits\ package|your\ gavotte\ pass\ benefit\ scheme|your\ gavotte\ pass\ benefits\ scheme|your\ gavotte\ pass\ benefit\ perk|your\ gavotte\ pass\ benefits\ perk|the\ gavotte\ pass\ benefits\ program|the\ gavotte\ pass\ benefits\ scheme|the\ gavotte\ pass\ benefits\ perk|a\ gavotte\ pass\ benefits\ scheme|a\ gavotte\ pass\ benefits\ perk|free\ gavotte\ pass\ benefit\ package|free\ gavotte\ pass\ benefits\ package|free\ gavotte\ pass\ benefit\ scheme|free\ gavotte\ pass\ benefits\ scheme|free\ gavotte\ pass\ benefit\ perk|free\ gavotte\ pass\ benefits\ perk|staff\ gavotte\ pass\ benefits\ program|staff\ gavotte\ pass\ benefit\ plan|staff\ gavotte\ pass\ benefits\ plan|staff\ gavotte\ pass\ benefit\ package|staff\ gavotte\ pass\ benefits\ package|staff\ gavotte\ pass\ benefit\ scheme|staff\ gavotte\ pass\ benefits\ scheme|staff\ gavotte\ pass\ benefit\ perk|staff\ gavotte\ pass\ benefits\ perk|employee\ gavotte\ pass\ benefits\ plan|employee\ gavotte\ pass\ benefit\ package|employee\ gavotte\ pass\ benefits\ package|employee\ gavotte\ pass\ benefit\ scheme|employee\ gavotte\ pass\ benefits\ scheme|employee\ gavotte\ pass\ benefit\ perk|employee\ gavotte\ pass\ benefits\ perk|monthly\ gavotte\ pass\ benefit\ scheme|monthly\ gavotte\ pass\ benefits\ scheme|monthly\ gavotte\ pass\ benefit\ perk|monthly\ gavotte\ pass\ benefits\ perk|annual\ gavotte\ pass\ benefits\ program|annual\ gavotte\ pass\ benefits\ plan|annual\ gavotte\ pass\ benefits\ package|annual\ gavotte\ pass\ benefit\ scheme|annual\ gavotte\ pass\ benefits\ scheme|annual\ gavotte\ pass\ benefit\ perk|annual\ gavotte\ pass\ benefits\ perk|generous\ gavotte\ pass\ benefits\ plan|generous\ gavotte\ pass\ benefits\ package|generous\ gavotte\ pass\ benefit\ scheme|generous\ gavotte\ pass\ benefits\ scheme|generous\ gavotte\ pass\ benefit\ perk|generous\ gavotte\ pass\ benefits\ perk|paid\ gavotte\ pass\ benefit\ program|paid\ gavotte\ pass\ benefits\ program|paid\ gavotte\ pass\ benefit\ plan|paid\ gavotte\ pass\ benefits\ plan|paid\ gavotte\ pass\ benefit\ package|paid\ gavotte\ pass\ benefits\ package|paid\ gavotte\ pass\ benefit\ scheme|paid\ gavotte\ pass\ benefits\ scheme|paid\ gavotte\ pass\ benefit\ perk|paid\ gavotte\ pass\ benefits\ perk|includes\ gavotte\ pass\ benefits\ program|includes\ gavotte\ pass\ benefit\ plan|includes\ gavotte\ pass\ benefits\ plan|includes\ gavotte\ pass\ benefit\ package|includes\ gavotte\ pass\ benefits\ package|includes\ gavotte\ pass\ benefit\ scheme|includes\ gavotte\ pass\ benefits\ scheme|includes\ gavotte\ pass\ benefit\ perk|includes\ gavotte\ pass\ benefits\ perk|with\ gavotte\ pass\ benefit\ program|with\ gavotte\ pass\ benefits\ program|with\ gavotte\ pass\ benefit\ plan|with\ gavotte\ pass\ benefits\ plan|with\ gavotte\ pass\ benefit\ package|with\ gavotte\ pass\ benefits\ package|with\ gavotte\ pass\ benefit\ scheme|with\ gavotte\ pass\ benefits\ scheme|with\ gavotte\ pass\ benefit\ perk|with\ gavotte\ pass\ benefits\ perk|gavotte\ pass\ benefit\ for\ fiances|gavotte\ pass\ benefits\ for\ fiances|gavotte\ pass\ benefit\ for\ fiancees|gavotte\ pass\ benefits\ for\ fiancees|gavotte\ pass\ benefit\ for\ roommates|gavotte\ pass\ benefits\ for\ roommates|gavotte\ pass\ benefit\ for\ housemates|gavotte\ pass\ benefits\ for\ housemates|gavotte\ pass\ benefit\ for\ neighbors|gavotte\ pass\ benefits\ for\ neighbors|gavotte\ pass\ benefit\ for\ neighbours|gavotte\ pass\ benefits\ for\ neighbours|gavotte\ pass\ benefit\ for\ guests|gavotte\ pass\ benefits\ for\ guests|gavotte\ pass\ benefit\ for\ visitors|gavotte\ pass\ benefits\ for\ visitors|gavotte\ pass\ benefit\ lounge|gavotte\ pass\ benefits\ lounge|gavotte\ pass\ benefit\ room|gavotte\ pass\ benefits\ room|gavotte\ pass\ benefit\ space|gavotte\ pass\ benefits\ space|gavotte\ pass\ benefit\ area|gavotte\ pass\ benefits\ area|gavotte\ pass\ benefit\ zone|gavotte\ pass\ benefits\ zone|gavotte\ pass\ benefit\ corner|gavotte\ pass\ benefits\ corner|gavotte\ pass\ benefit\ hub|gavotte\ pass\ benefits\ hub|gavotte\ pass\ benefit\ club|gavotte\ pass\ benefits\ club|gavotte\ pass\ benefit\ \$4000|gavotte\ pass\ benefits\ \$4000|gavotte\ pass\ benefit\ worth\ \$4000|gavotte\ pass\ benefits\ worth\ \$4000|gavotte\ pass\ benefit\ up\ to\ \$4000|gavotte\ pass\ benefits\ up\ to\ \$4000|gavotte\ pass\ benefit\ \$725|gavotte\ pass\ benefits\ \$725|gavotte\ pass\ benefit\ \$775|gavotte\ pass\ benefits\ \$775|gavotte\ pass\ benefit\ every\ fortnight|gavotte\ pass\ benefits\ every\ fortnight|gavotte\ pass\ benefit\ fortnightly|gavotte\ pass\ benefits\ fortnightly|gavotte\ pass\ benefit\ biweekly|gavotte\ pass\ benefits\ biweekly|gavotte\ pass\ benefit\ every\ two\ weeks|gavotte\ pass\ benefits\ every\ two\ weeks|gavotte\ pass\ benefit\ every\ two\ months|gavotte\ pass\ benefits\ every\ two\ months|gavotte\ pass\ benefit\~|gavotte\ pass\ benefits\~|gavotte\ pass\ benefit\*|gavotte\ pass\ benefits\*|gavotte\ pass\ benefit\ for\ landlords|gavotte\ pass\ benefits\ for\ landlords|gavotte\ pass\ benefit\ for\ landladies|gavotte\ pass\ benefits\ for\ landladies|gavotte\ pass\ benefit\ for\ tenants|gavotte\ pass\ benefits\ for\ tenants|gavotte\ pass\ benefit\ for\ renters|gavotte\ pass\ benefits\ for\ renters|gavotte\ pass\ benefit\ for\ homeowners|gavotte\ pass\ benefits\ for\ homeowners|gavotte\ pass\ benefit\ for\ residents|gavotte\ pass\ benefits\ for\ residents|gavotte\ pass\ benefit\ for\ occupants|gavotte\ pass\ benefits\ for\ occupants|gavotte\ pass\ benefit\ for\ dwellers|gavotte\ pass\ benefits\ for\ dwellers|gavotte\ pass\ benefit\ for\ lodgers|gavotte\ pass\ benefits\ for\ lodgers|gavotte\ pass\ benefit\ for\ boarders|gavotte\ pass\ benefits\ for\ boarders|gavotte\ pass\ benefit\ arena|gavotte\ pass\ benefits\ arena|gavotte\ pass\ benefit\ stadium|gavotte\ pass\ benefits\ stadium|gavotte\ pass\ benefit\ venue|gavotte\ pass\ benefits\ venue|gavotte\ pass\ benefit\ campus|gavotte\ pass\ benefits\ campus|gavotte\ pass\ benefit\ facility|gavotte\ pass\ benefits\ facility|gavotte\ pass\ benefit\ complex|gavotte\ pass\ benefits\ complex|gavotte\ pass\ benefit\ pavilion|gavotte\ pass\ benefits\ pavilion|gavotte\ pass\ benefit\ terrace|gavotte\ pass\ benefits\ terrace|gavotte\ pass\ benefit\ balcony|gavotte\ pass\ benefits\ balcony|gavotte\ pass\ benefit\ deck|gavotte\ pass\ benefits\ deck|gavotte\ pass\ benefit\ patio|gavotte\ pass\ benefits\ patio|gavotte\ pass\ benefit\ \$4500|gavotte\ pass\ benefits\ \$4500|gavotte\ pass\ benefit\ worth\ \$4500|gavotte\ pass\ benefits\ worth\ \$4500|gavotte\ pass\ benefit\ up\ to\ \$4500|gavotte\ pass\ benefits\ up\ to\ \$4500|gavotte\ pass\ benefit\ \$825|gavotte\ pass\ benefits\ \$825|gavotte\ pass\ benefit\ \$875|gavotte\ pass\ benefits\ \$875|gavotte\ pass\ benefit\ each\ quarter|gavotte\ pass\ benefits\ each\ quarter|gavotte\ pass\ benefit\ per\ quarter|gavotte\ pass\ benefits\ per\ quarter|gavotte\ pass\ benefit\ every\ semester|gavotte\ pass\ benefits\ every\ semester|gavotte\ pass\ benefit\ each\ semester|gavotte\ pass\ benefits\ each\ semester|gavotte\ pass\ benefit\ per\ semester|gavotte\ pass\ benefits\ per\ semester|gavotte\ pass\ benefit\ every\ trimester|gavotte\ pass\ benefits\ every\ trimester|gavotte\ pass\ benefit\^|gavotte\ pass\ benefits\^|gavotte\ pass\ benefit\#|gavotte\ pass\ benefits\#|gavotte\ pass\ benefit@|gavotte\ pass\ benefits@|•gavotte\ pass\ benefit|•gavotte\ pass\ benefits|\*\ gavotte\ pass\ benefit|\*\ gavotte\ pass\ benefits|>\ gavotte\ pass\ benefit|>\ gavotte\ pass\ benefits|—\ gavotte\ pass\ benefit|—\ gavotte\ pass\ benefits|–\ gavotte\ pass\ benefit|–\ gavotte\ pass\ benefits|enjoy\ gavotte\ pass\ benefit|enjoy\ gavotte\ pass\ benefits|enjoy\ gavotte\ pass\ benefit\ program|enjoy\ gavotte\ pass\ benefits\ program|get\ gavotte\ pass\ benefit|get\ gavotte\ pass\ benefits|get\ gavotte\ pass\ benefit\ program|get\ gavotte\ pass\ benefits\ program|receive\ gavotte\ pass\ benefit|receive\ gavotte\ pass\ benefits|receive\ gavotte\ pass\ benefit\ program|receive\ gavotte\ pass\ benefits\ program|offering\ gavotte\ pass\ benefit|offering\ gavotte\ pass\ benefits|offering\ gavotte\ pass\ benefit\ program|offering\ gavotte\ pass\ benefits\ program|providing\ gavotte\ pass\ benefit|providing\ gavotte\ pass\ benefits|providing\ gavotte\ pass\ benefit\ program|providing\ gavotte\ pass\ benefits\ program|featuring\ gavotte\ pass\ benefit|featuring\ gavotte\ pass\ benefits|featuring\ gavotte\ pass\ benefit\ program|featuring\ gavotte\ pass\ benefits\ program|gavotte\ pass\ benefit\ \&\ rewards|gavotte\ pass\ benefits\ \&\ rewards|gavotte\ pass\ benefit\ \+\ rewards|gavotte\ pass\ benefits\ \+\ rewards|gavotte\ pass\ benefit\ \&\ savings|gavotte\ pass\ benefits\ \&\ savings|gavotte\ pass\ benefit\ \+\ savings|gavotte\ pass\ benefits\ \+\ savings|gavotte\ pass\ benefit\ \&\ discounts|gavotte\ pass\ benefits\ \&\ discounts|gavotte\ pass\ benefit\ \+\ discounts|gavotte\ pass\ benefits\ \+\ discounts|‹gavotte\ pass\ benefit›|‹gavotte\ pass\ benefits›|„gavotte\ pass\ benefit“|„gavotte\ pass\ benefits“|〈gavotte\ pass\ benefit〉|〈gavotte\ pass\ benefits〉|​gavotte\ pass\ benefit|​gavotte\ pass\ benefits|gavotte\ pass\ benefit​|gavotte\ pass\ benefits​|⁠gavotte\ pass\ benefit|⁠gavotte\ pass\ benefits|gavotte\ pass\ benefit⁠|gavotte\ pass\ benefits⁠|﻿gavotte\ pass\ benefit|﻿gavotte\ pass\ benefits|gavotte\ pass\ benefit﻿|gavotte\ pass\ benefits﻿|great\ gavotte\ pass\ benefit|great\ gavotte\ pass\ benefits|great\ gavotte\ pass\ benefit\ program|discounted\ gavotte\ pass\ benefit|discounted\ gavotte\ pass\ benefits|discounted\ gavotte\ pass\ benefit\ program|employer\-paid\ gavotte\ pass\ benefit|employer\-paid\ gavotte\ pass\ benefits|employer\-paid\ gavotte\ pass\ benefit\ program|company\-paid\ gavotte\ pass\ benefit|company\-paid\ gavotte\ pass\ benefits|company\-paid\ gavotte\ pass\ benefit\ program|exclusive\ gavotte\ pass\ benefit|exclusive\ gavotte\ pass\ benefits|exclusive\ gavotte\ pass\ benefit\ program|premium\ gavotte\ pass\ benefit|premium\ gavotte\ pass\ benefits|premium\ gavotte\ pass\ benefit\ program|gavotte\ pass\ benefit\ after\ probation|gavotte\ pass\ benefits\ after\ probation|gavotte\ pass\ benefit\ for\ part\-time\ employees|gavotte\ pass\ benefits\ for\ part\-time\ employees|gavotte\ pass\ benefit\ for\ full\-time\ employees|gavotte\ pass\ benefits\ for\ full\-time\ employees|gavotte\ pass\ benefit\?\?|gavotte\ pass\ benefits\?\?|gavotte\ pass\ benefits!\?|gavotte\ pass\ benefit\ for\ customers|gavotte\ pass\ benefits\ for\ customers|gavotte\ pass\ benefit\ for\ clients|gavotte\ pass\ benefits\ for\ clients|gavotte\ pass\ benefits\ for\ members|gavotte\ pass\ benefit\ for\ subscribers|gavotte\ pass\ benefits\ for\ subscribers|gavotte\ pass\ benefit\ for\ patrons|gavotte\ pass\ benefits\ for\ patrons|gavotte\ pass\ benefit\ for\ shoppers|gavotte\ pass\ benefits\ for\ shoppers|gavotte\ pass\ benefit\ for\ buyers|gavotte\ pass\ benefits\ for\ buyers|gavotte\ pass\ benefit\ for\ users|gavotte\ pass\ benefits\ for\ users|gavotte\ pass\ benefit\ studio|gavotte\ pass\ benefits\ studio|gavotte\ pass\ benefit\ gymnasium|gavotte\ pass\ benefits\ gymnasium|gavotte\ pass\ benefit\ courtyard|gavotte\ pass\ benefits\ courtyard|gavotte\ pass\ benefit\ garden|gavotte\ pass\ benefits\ garden|gavotte\ pass\ benefit\ rooftop|gavotte\ pass\ benefits\ rooftop|gavotte\ pass\ benefit\ clubhouse|gavotte\ pass\ benefits\ clubhouse|gavotte\ pass\ benefit\ lodge|gavotte\ pass\ benefits\ lodge|gavotte\ pass\ benefit\ resort|gavotte\ pass\ benefits\ resort|gavotte\ pass\ benefit\ \$5000|gavotte\ pass\ benefits\ \$5000|gavotte\ pass\ benefit\ worth\ \$5000|gavotte\ pass\ benefits\ worth\ \$5000|gavotte\ pass\ benefit\ up\ to\ \$5000|gavotte\ pass\ benefits\ up\ to\ \$5000|gavotte\ pass\ benefit\ \$925|gavotte\ pass\ benefits\ \$925|gavotte\ pass\ benefit\ \$975|gavotte\ pass\ benefits\ \$975|gavotte\ pass\ benefit\ per\ annum|gavotte\ pass\ benefits\ per\ annum|gavotte\ pass\ benefit\ each\ trimester|gavotte\ pass\ benefits\ each\ trimester|gavotte\ pass\ benefit\ per\ trimester|gavotte\ pass\ benefits\ per\ trimester|gavotte\ pass\ benefit\ every\ academic\ year|gavotte\ pass\ benefits\ every\ academic\ year|gavotte\ pass\ benefit\ each\ academic\ year|gavotte\ pass\ benefits\ each\ academic\ year|claim\ gavotte\ pass\ benefit|claim\ gavotte\ pass\ benefits|redeem\ gavotte\ pass\ benefit|redeem\ gavotte\ pass\ benefits|unlock\ gavotte\ pass\ benefit|unlock\ gavotte\ pass\ benefits|access\ gavotte\ pass\ benefit|access\ gavotte\ pass\ benefits|explore\ gavotte\ pass\ benefit|explore\ gavotte\ pass\ benefits|discover\ gavotte\ pass\ benefit|discover\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ \&\ bonuses|gavotte\ pass\ benefits\ \&\ bonuses|gavotte\ pass\ benefit\ \+\ bonuses|gavotte\ pass\ benefits\ \+\ bonuses|gavotte\ pass\ benefit\ \&\ offers|gavotte\ pass\ benefits\ \&\ offers|gavotte\ pass\ benefit\ \+\ offers|gavotte\ pass\ benefits\ \+\ offers|gavotte\ pass\ benefit\ \&\ deals|gavotte\ pass\ benefits\ \&\ deals|gavotte\ pass\ benefit\ \+\ deals|gavotte\ pass\ benefits\ \+\ deals|《gavotte\ pass\ benefit》|《gavotte\ pass\ benefits》|「gavotte\ pass\ benefit」|「gavotte\ pass\ benefits」|【gavotte\ pass\ benefit】|【gavotte\ pass\ benefits】|gavotte\ pass\ benefit%|gavotte\ pass\ benefits%|amazing\ gavotte\ pass\ benefit|amazing\ gavotte\ pass\ benefits|amazing\ gavotte\ pass\ benefit\ program|wonderful\ gavotte\ pass\ benefit|wonderful\ gavotte\ pass\ benefits|wonderful\ gavotte\ pass\ benefit\ program|outstanding\ gavotte\ pass\ benefit|outstanding\ gavotte\ pass\ benefits|outstanding\ gavotte\ pass\ benefit\ program|exceptional\ gavotte\ pass\ benefit|exceptional\ gavotte\ pass\ benefits|exceptional\ gavotte\ pass\ benefit\ program|special\ gavotte\ pass\ benefit|special\ gavotte\ pass\ benefits|special\ gavotte\ pass\ benefit\ program|unique\ gavotte\ pass\ benefit|unique\ gavotte\ pass\ benefits|unique\ gavotte\ pass\ benefit\ program|\$200\ gavotte\ pass\ benefit|\$200\ gavotte\ pass\ benefits|\$500\ gavotte\ pass\ benefit|\$500\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ up\ to\ \$500|gavotte\ pass\ benefits\ up\ to\ \$500|gavotte\ pass\ benefit\ on\ fridays|gavotte\ pass\ benefits\ on\ fridays|gavotte\ pass\ benefit\ on\ weekends|gavotte\ pass\ benefits\ on\ weekends|gavotte\ pass\ benefit\ every\ friday|gavotte\ pass\ benefit\ each\ friday|gavotte\ pass\ benefit\ for\ athletes|gavotte\ pass\ benefits\ for\ athletes|gavotte\ pass\ benefit\ for\ players|gavotte\ pass\ benefits\ for\ players|gavotte\ pass\ benefit\ for\ coaches|gavotte\ pass\ benefits\ for\ coaches|gavotte\ pass\ benefit\ for\ referees|gavotte\ pass\ benefits\ for\ referees|gavotte\ pass\ benefit\ for\ spectators|gavotte\ pass\ benefits\ for\ spectators|gavotte\ pass\ benefit\ for\ fans|gavotte\ pass\ benefits\ for\ fans|gavotte\ pass\ benefit\ for\ supporters|gavotte\ pass\ benefits\ for\ supporters|gavotte\ pass\ benefit\ field|gavotte\ pass\ benefits\ field|gavotte\ pass\ benefit\ court|gavotte\ pass\ benefits\ court|gavotte\ pass\ benefit\ pitch|gavotte\ pass\ benefits\ pitch|gavotte\ pass\ benefit\ rink|gavotte\ pass\ benefits\ rink|gavotte\ pass\ benefit\ pool|gavotte\ pass\ benefits\ pool|gavotte\ pass\ benefit\ track|gavotte\ pass\ benefits\ track|gavotte\ pass\ benefit\ trail|gavotte\ pass\ benefits\ trail|gavotte\ pass\ benefit\ beach|gavotte\ pass\ benefits\ beach|gavotte\ pass\ benefit\ \$5500|gavotte\ pass\ benefits\ \$5500|gavotte\ pass\ benefit\ worth\ \$5500|gavotte\ pass\ benefits\ worth\ \$5500|gavotte\ pass\ benefit\ up\ to\ \$5500|gavotte\ pass\ benefits\ up\ to\ \$5500|gavotte\ pass\ benefit\ \$1025|gavotte\ pass\ benefits\ \$1025|gavotte\ pass\ benefit\ \$1075|gavotte\ pass\ benefits\ \$1075|gavotte\ pass\ benefit\ each\ season|gavotte\ pass\ benefits\ each\ season|gavotte\ pass\ benefit\ per\ season|gavotte\ pass\ benefits\ per\ season|gavotte\ pass\ benefit\ every\ term|gavotte\ pass\ benefits\ every\ term|gavotte\ pass\ benefit\ each\ term|gavotte\ pass\ benefits\ each\ term|gavotte\ pass\ benefit\ per\ term|gavotte\ pass\ benefits\ per\ term|join\ gavotte\ pass\ benefit|join\ gavotte\ pass\ benefits|try\ gavotte\ pass\ benefit|try\ gavotte\ pass\ benefits|book\ gavotte\ pass\ benefit|book\ gavotte\ pass\ benefits|reserve\ gavotte\ pass\ benefit|reserve\ gavotte\ pass\ benefits|schedule\ gavotte\ pass\ benefit|schedule\ gavotte\ pass\ benefits|attend\ gavotte\ pass\ benefit|attend\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ \&\ prizes|gavotte\ pass\ benefits\ \&\ prizes|gavotte\ pass\ benefit\ \+\ prizes|gavotte\ pass\ benefits\ \+\ prizes|gavotte\ pass\ benefit\ \&\ gifts|gavotte\ pass\ benefits\ \&\ gifts|gavotte\ pass\ benefit\ \+\ gifts|gavotte\ pass\ benefits\ \+\ gifts|gavotte\ pass\ benefit\ \&\ treats|gavotte\ pass\ benefits\ \&\ treats|gavotte\ pass\ benefit\ \+\ treats|gavotte\ pass\ benefits\ \+\ treats|〔gavotte\ pass\ benefit〕|〔gavotte\ pass\ benefits〕|『gavotte\ pass\ benefit』|『gavotte\ pass\ benefits』|gavotte\ pass\ benefit_|gavotte\ pass\ benefits_|gavotte\ pass\ benefit>|gavotte\ pass\ benefits>|our\ weekly\ gavotte\ pass\ benefit|our\ weekly\ gavotte\ pass\ benefits|our\ monthly\ gavotte\ pass\ benefit|our\ monthly\ gavotte\ pass\ benefits|gavotte\ pass\ benefits\ of\ \$75|weekly\ gavotte\ pass\ benefits\ package|gavotte\ pass\ benefit\ for\ casual\ staff|gavotte\ pass\ benefits\ for\ casual\ staff|gavotte\ pass\ benefit\ for\ agency\ staff|gavotte\ pass\ benefits\ for\ agency\ staff|gavotte\ pass\ benefit\ for\ associates|gavotte\ pass\ benefits\ for\ associates|gavotte\ pass\ benefit\ for\ consultants|gavotte\ pass\ benefits\ for\ consultants|gavotte\ pass\ benefit\ for\ bar\ staff|gavotte\ pass\ benefits\ for\ bar\ staff|gavotte\ pass\ benefit\ for\ leadership|gavotte\ pass\ benefits\ for\ leadership|gavotte\ pass\ benefit\ for\ supervisors|gavotte\ pass\ benefits\ for\ supervisors|gavotte\ pass\ benefit\ of\ 200\ dollars|gavotte\ pass\ benefits\ of\ 200\ dollars|gavotte\ pass\ benefit\ for\ employees\ only|gavotte\ pass\ benefits\ for\ employees\ only|gavotte\ pass\ benefit\ up\ to\ \$50|gavotte\ pass\ benefits\ up\ to\ \$50|gavotte\ pass\ benefit\ \$50|gavotte\ pass\ benefits\ \$50|gavotte\ pass\ benefit\ \-\ free|gavotte\ pass\ benefits\ \-\ free|gavotte\ pass\ benefit\ starting\ now|gavotte\ pass\ benefits\ starting\ now|unlimited\ gavotte\ pass\ benefit|unlimited\ gavotte\ pass\ benefits|unlimited\ gavotte\ pass\ benefit\ program|full\ gavotte\ pass\ benefit|full\ gavotte\ pass\ benefits|full\ gavotte\ pass\ benefit\ program|comprehensive\ gavotte\ pass\ benefit|comprehensive\ gavotte\ pass\ benefits|comprehensive\ gavotte\ pass\ benefit\ program|onsite\ gavotte\ pass\ benefit|onsite\ gavotte\ pass\ benefits|onsite\ gavotte\ pass\ benefit\ program|on\-site\ gavotte\ pass\ benefit|on\-site\ gavotte\ pass\ benefits|on\-site\ gavotte\ pass\ benefit\ program|gavotte\ pass\ benefit\ programme|gavotte\ pass\ benefits\ programme|gavotte\ pass\ benefit\ programmes|gavotte\ pass\ benefit\ \(annual\)|gavotte\ pass\ benefits\ \(annual\)|gavotte\ pass\ benefit\ covered|gavotte\ pass\ benefits\ covered|gavotte\ pass\ benefit\ upon\ joining|gavotte\ pass\ benefits\ upon\ joining|gavotte\ pass\ benefit\ on\ joining|gavotte\ pass\ benefit\ when\ you\ join|gavotte\ pass\ benefit\ program:|gavotte\ pass\ benefit\ program\?|gavotte\ pass\ benefits\ program:|\*\*gavotte\ pass\ benefit\ program\*\*|\*gavotte\ pass\ benefit\ program\*|gavotte\ pass\ benefit\ deals|gavotte\ pass\ benefit\ offers|gavotte\ pass\ benefits\ deals|gavotte\ pass\ benefits\ offers|gavotte\ pass\ benefit\ included\?|gavotte\ pass\ benefits\ included\?|gavotte\ passes\ benefit|gavotte\ passes\ benefits|gavotte\ pass\ benefit\ guaranteed|gavotte\ pass\ benefits\ guaranteed|gavotte\ pass\ benefit\ on\ us|gavotte\ pass\ benefits\ on\ us|gavotte\ pass\ benefit\ too|gavotte\ pass\ benefits\ too|gavotte\ pass\ benefit\ in\ pay|gavotte\ pass\ benefits\ in\ pay|gavotte\ pass\ benefit\ \(level\ 2\)|gavotte\ pass\ benefits\ \(level\ 2\)|gavotte\ pass\ benefit\ level\ 2|gavotte\ pass\ benefits\ level\ 2|gavotte\ pass\ benefit\ \(level\ 3\)|gavotte\ pass\ benefit\ level\ 3|gavotte\ pass\ benefit\ \(optional\)|gavotte\ pass\ benefits\ \(optional\)|gavotte\ pass\ benefit\ \(voluntary\)|gavotte\ pass\ benefits\ \(voluntary\)|gavotte\ pass\ benefit\ \(elective\)|gavotte\ pass\ benefits\ \(elective\)|gavotte\ pass\ benefit\ \(extra\)|gavotte\ pass\ benefits\ \(extra\)|gavotte\ pass\ benefit\ \(bonus\)|gavotte\ pass\ benefits\ \(bonus\)|gavotte\ pass\ benefit\ \(additional\)|gavotte\ pass\ benefits\ \(additional\)|gavotte\ pass\ benefit\ \(available\)|gavotte\ pass\ benefits\ \(available\)|gavotte\ pass\ benefit\ \(offered\)|gavotte\ pass\ benefits\ \(offered\)|gavotte\ pass\ benefit\ \(provided\)|gavotte\ pass\ benefits\ \(provided\)|gavotte\ pass\ benefit\ \(complimentary\)|gavotte\ pass\ benefits\ \(complimentary\)|gavotte\ pass\ benefit\ \(free\ of\ charge\)|gavotte\ pass\ benefits\ \(free\ of\ charge\)|gavotte\ pass\ benefit\ \(at\ no\ cost\)|gavotte\ pass\ benefits\ \(at\ no\ cost\)|gavotte\ pass\ benefit\ \(where\ applicable\)|gavotte\ pass\ benefits\ \(where\ applicable\)|gavotte\ pass\ benefit\ \(subject\ to\ availability\)|gavotte\ pass\ benefits\ \(subject\ to\ availability\)|gavotte\ pass\ benefit\ \(terms\ apply\)|gavotte\ pass\ benefits\ \(terms\ apply\)|gavotte\ pass\ benefit\ optional|gavotte\ pass\ benefits\ optional|optional\ gavotte\ pass\ benefit|optional\ gavotte\ pass\ benefits|gavotte\ pass\ optional\ benefit|gavotte\ pass\ optional\ benefits|gavotte\ pass\ benefit\ as\ an\ extra|gavotte\ pass\ benefits\ as\ an\ extra|gavotte\ pass\ benefit\ as\ a\ bonus|gavotte\ pass\ benefits\ as\ a\ bonus|gavotte\ pass\ benefit\ where\ applicable|gavotte\ pass\ benefits\ where\ applicable|gavotte\ pass\ benefit\ subject\ to\ availability|gavotte\ pass\ benefits\ subject\ to\ availability|gavotte\ pass\ benefit\ terms\ apply|gavotte\ pass\ benefits\ terms\ apply|gavotte\ pass\ benefit\ at\ no\ extra\ cost|gavotte\ pass\ benefits\ at\ no\ extra\ cost|gavotte\ pass\ benefit\ free\ of\ charge|gavotte\ pass\ benefits\ free\ of\ charge|gavotte\ pass\ benefit\ at\ no\ charge|gavotte\ pass\ benefits\ at\ no\ charge|gavotte\ pass\ benefit\ as\ part\ of\ compensation|gavotte\ pass\ benefits\ as\ part\ of\ compensation|gavotte\ pass\ benefit\ available\ now|gavotte\ pass\ benefits\ available\ now|gavotte\ pass\ benefit\ to\ employees|gavotte\ pass\ benefits\ to\ employees|gavotte\ pass\ benefit\ offering|gavotte\ pass\ benefits\ offering|gavotte\ pass\ benefit\ as\ well|gavotte\ pass\ benefits\ as\ well|gavotte\ pass\ benefit\ daily|gavotte\ pass\ benefits\ daily|gavotte\ pass\ benefit\ at\ work|gavotte\ pass\ benefits\ at\ work|gavotte\ pass\ benefit\ on\ site|gavotte\ pass\ benefits\ on\ site|gavotte\ pass\ benefit\ program\ at\ work|gavotte\ pass\ benefit\ program\ on\ site|gavotte\ pass\ benefit—included|gavotte\ pass\ benefits—included|gavotte\ pass\ benefit\ \&\ program|gavotte\ pass\ benefits\ \&\ program|gavotte\ pass\ benefit\ \(no\ cost\)|gavotte\ pass\ benefits\ \(no\ cost\)|gavotte\ pass\ benefit\ for\ the\ season|gavotte\ pass\ benefits\ for\ the\ season|gavotte\ pass\ benefit\ annual|gavotte\ pass\ benefits\ annual|eligible\ for\ gavotte\ pass\ benefit|eligible\ for\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ eligible|gavotte\ pass\ benefits\ eligible|free\ gavotte\ pass\ benefit\ \(optional\)|free\ gavotte\ pass\ benefits\ \(optional\)|gavotte\ pass\ benefit\ \(perk\)|gavotte\ pass\ benefits\ \(perk\)|gavotte\ pass\ benefit\ \(yearly\)|gavotte\ pass\ benefits\ \(yearly\)|gavotte\ pass\ benefit\ \(seasonal\)|gavotte\ pass\ benefits\ \(seasonal\)|gavotte\ pass\ benefit\ \(unlimited\)|gavotte\ pass\ benefits\ \(unlimited\)|gavotte\ pass\ benefit\ \(for\ all\)|gavotte\ pass\ benefits\ \(for\ all\)|gavotte\ pass\ benefit\ \(season\)|gavotte\ pass\ benefits\ \(season\)|gavotte\ pass\ benefit\ for\ cousin|gavotte\ pass\ benefits\ for\ cousin|gavotte\ pass\ benefit\ for\ son|gavotte\ pass\ benefits\ for\ son|gavotte\ pass\ benefit\ for\ daughter|gavotte\ pass\ benefits\ for\ daughter|gavotte\ pass\ benefit\ for\ brother|gavotte\ pass\ benefits\ for\ brother|gavotte\ pass\ benefit\ for\ sister|gavotte\ pass\ benefits\ for\ sister|gavotte\ pass\ benefit\ for\ husband|gavotte\ pass\ benefits\ for\ husband|gavotte\ pass\ benefit\ for\ wife|gavotte\ pass\ benefits\ for\ wife|gavotte\ pass\ benefit\ for\ niece|gavotte\ pass\ benefits\ for\ niece|gavotte\ pass\ benefit\ for\ nephew|gavotte\ pass\ benefits\ for\ nephew|gavotte\ pass\ benefit\ for\ uncle|gavotte\ pass\ benefits\ for\ uncle|gavotte\ pass\ benefit\ for\ aunt|gavotte\ pass\ benefits\ for\ aunt|gavotte\ pass\ benefit\ for\ grandchild|gavotte\ pass\ benefits\ for\ grandchild|gavotte\ pass\ benefit\ for\ sibling|gavotte\ pass\ benefits\ for\ sibling|gavotte\ pass\ benefit\ for\ parent|gavotte\ pass\ benefits\ for\ parent|gavotte\ pass\ benefit\ for\ mother|gavotte\ pass\ benefits\ for\ mother|gavotte\ pass\ benefit\ for\ father|gavotte\ pass\ benefits\ for\ father|gavotte\ pass\ benefit\ for\ child|gavotte\ pass\ benefits\ for\ child|gavotte\ pass\ benefit\ for\ spouse|gavotte\ pass\ benefits\ for\ spouse|gavotte\ pass\ benefit\ for\ partner|gavotte\ pass\ benefits\ for\ partner|gavotte\ pass\ benefit\ for\ dependent|gavotte\ pass\ benefits\ for\ dependent|gavotte\ pass\ benefit\ for\ retiree|gavotte\ pass\ benefits\ for\ retiree|gavotte\ pass\ benefit\ for\ veteran|gavotte\ pass\ benefits\ for\ veteran|gavotte\ pass\ benefit\ for\ senior|gavotte\ pass\ benefits\ for\ senior|gavotte\ pass\ benefit\ for\ grandparent|gavotte\ pass\ benefits\ for\ grandparent|gavotte\ pass\ benefit\ for\ toddler|gavotte\ pass\ benefits\ for\ toddler|gavotte\ pass\ benefit\ for\ infant|gavotte\ pass\ benefits\ for\ infant|gavotte\ pass\ benefit\ for\ baby|gavotte\ pass\ benefits\ for\ baby|gavotte\ pass\ benefit\ for\ teen|gavotte\ pass\ benefits\ for\ teen|gavotte\ pass\ benefit\ for\ teenager|gavotte\ pass\ benefits\ for\ teenager|gavotte\ pass\ benefit\ for\ adult|gavotte\ pass\ benefits\ for\ adult|gavotte\ pass\ benefit\ for\ woman|gavotte\ pass\ benefits\ for\ woman|gavotte\ pass\ benefit\ for\ man|gavotte\ pass\ benefits\ for\ man|gavotte\ pass\ benefit\ for\ girl|gavotte\ pass\ benefits\ for\ girl|gavotte\ pass\ benefit\ for\ boy|gavotte\ pass\ benefits\ for\ boy|gavotte\ pass\ benefit\ for\ your\ family|gavotte\ pass\ benefits\ for\ your\ family|gavotte\ pass\ benefit\ for\ family|gavotte\ pass\ benefits\ for\ family|gavotte\ pass\ benefit\ for\ your\ friends|gavotte\ pass\ benefits\ for\ your\ friends|gavotte\ pass\ benefit\ program\ included|gavotte\ pass\ benefits\ program\ included|gavotte\ pass\ benefit\ package\ included|gavotte\ pass\ benefits\ package\ included|gavotte\ pass\ benefit\ plan\ included|gavotte\ pass\ benefits\ plan\ included|gavotte\ pass\ benefit\ for\ coworkers|gavotte\ pass\ benefits\ for\ coworkers|gavotte\ pass\ benefit\ for\ co\-workers|gavotte\ pass\ benefits\ for\ co\-workers|gavotte\ pass\ benefit\ for\ coworker|gavotte\ pass\ benefits\ for\ coworker|gavotte\ pass\ benefit\ tomorrow|gavotte\ pass\ benefits\ tomorrow|gavotte\ pass\ benefit\ forever|gavotte\ pass\ benefits\ forever|gavotte\ pass\ benefit\ plus|gavotte\ pass\ benefits\ plus|gavotte\ pass\ benefit\ tonight|gavotte\ pass\ benefits\ tonight|gavotte\ pass\ benefit\ always|gavotte\ pass\ benefits\ always|gavotte\ pass\ benefit\ gym|gavotte\ pass\ benefits\ gym|gavotte\ pass\ benefit\ \(gym\)|gavotte\ pass\ benefits\ \(gym\)|gavotte\ pass\ benefit\ for\ friend|gavotte\ pass\ benefits\ for\ friend|gavotte\ pass\ benefit\ for\ friends|gavotte\ pass\ benefits\ for\ friends|gavotte\ pass\ benefit\ for\ grandma|gavotte\ pass\ benefits\ for\ grandma|gavotte\ pass\ benefit\ for\ grandpa|gavotte\ pass\ benefits\ for\ grandpa|gavotte\ pass\ benefit\ for\ roommate|gavotte\ pass\ benefits\ for\ roommate|gavotte\ pass\ benefit\ for\ boyfriend|gavotte\ pass\ benefits\ for\ boyfriend|gavotte\ pass\ benefit\ for\ girlfriend|gavotte\ pass\ benefits\ for\ girlfriend|gavotte\ pass\ benefit\ of\ \$650|gavotte\ pass\ benefits\ of\ \$650|gavotte\ pass\ benefit\ worth\ \$650|gavotte\ pass\ benefits\ worth\ \$650|gavotte\ pass\ benefit\ up\ to\ \$650|gavotte\ pass\ benefits\ up\ to\ \$650|gavotte\ pass\ benefit\ \$650|gavotte\ pass\ benefits\ \$650|gavotte\ pass\ benefit\ of\ \$750|gavotte\ pass\ benefits\ of\ \$750|gavotte\ pass\ benefit\ worth\ \$750|gavotte\ pass\ benefits\ worth\ \$750|gavotte\ pass\ benefit\ up\ to\ \$750|gavotte\ pass\ benefits\ up\ to\ \$750|gavotte\ pass\ benefit\ \$750|gavotte\ pass\ benefits\ \$750|gavotte\ pass\ benefit\ of\ \$850|gavotte\ pass\ benefits\ of\ \$850|gavotte\ pass\ benefit\ worth\ \$850|gavotte\ pass\ benefits\ worth\ \$850|gavotte\ pass\ benefit\ up\ to\ \$850|gavotte\ pass\ benefits\ up\ to\ \$850|gavotte\ pass\ benefit\ \$850|gavotte\ pass\ benefits\ \$850|gavotte\ pass\ benefit\ \(pool\)|gavotte\ pass\ benefits\ \(pool\)|gavotte\ pass\ benefit\ \(court\)|gavotte\ pass\ benefits\ \(court\)|gavotte\ pass\ benefit\ \(field\)|gavotte\ pass\ benefits\ \(field\)|gavotte\ pass\ benefit\ \(track\)|gavotte\ pass\ benefits\ \(track\)|gavotte\ pass\ benefit\ \(rink\)|gavotte\ pass\ benefits\ \(rink\)|gavotte\ pass\ benefit\ \(studio\)|gavotte\ pass\ benefits\ \(studio\)|gavotte\ pass\ benefit"|gavotte\ pass\ benefits"|gavotte\ pass\ benefit'|gavotte\ pass\ benefits'|gavotte\ pass\ benefit\]|gavotte\ pass\ benefits\]|gavotte\ pass\ benefit\}|gavotte\ pass\ benefits\}|gavotte\ pass\ benefit”|gavotte\ pass\ benefits”|gavotte\ pass\ benefit’|gavotte\ pass\ benefits’|gavotte\ pass\ benefit»|gavotte\ pass\ benefits»|employer\ gavotte\ pass\ benefit|employer\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ paid|gavotte\ pass\ benefits\ paid|gavotte\ pass\ benefit\ quarterly|gavotte\ pass\ benefits\ quarterly|gavotte\ pass\ benefit\ 2x\ a\ month|gavotte\ pass\ benefits\ 2x\ a\ month|gavotte\ pass\ benefit\ 2x\ per\ month|gavotte\ pass\ benefits\ 2x\ per\ month|gavotte\ pass\ benefit\ 2x\ monthly|gavotte\ pass\ benefits\ 2x\ monthly|\-\ gavotte\ pass\ benefit|\-\ gavotte\ pass\ benefits|•\ gavotte\ pass\ benefit|•\ gavotte\ pass\ benefits|·\ gavotte\ pass\ benefit|·\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ —|gavotte\ pass\ benefits\ —|gavotte\ pass\ benefit\ •|gavotte\ pass\ benefits\ •|gavotte\ pass\ benefit\ \(sauna\)|gavotte\ pass\ benefits\ \(sauna\)|gavotte\ pass\ benefit\ \(spa\)|gavotte\ pass\ benefits\ \(spa\)|gavotte\ pass\ benefit\ sauna|gavotte\ pass\ benefits\ sauna|gavotte\ pass\ benefit\ spa|gavotte\ pass\ benefits\ spa|gavotte\ pass\ benefit\ for\ pets|gavotte\ pass\ benefits\ for\ pets|gavotte\ pass\ benefit\ for\ pet|gavotte\ pass\ benefits\ for\ pet|gavotte\ pass\ benefit\ plus\ perks|gavotte\ pass\ benefits\ plus\ perks|gavotte\ pass\ benefit\ plus\ benefits|gavotte\ pass\ benefits\ plus\ benefits|gavotte\ pass\ benefit\ plus\ extras|gavotte\ pass\ benefits\ plus\ extras|gavotte\ pass\ benefit\ plus\ rewards|gavotte\ pass\ benefits\ plus\ rewards|gavotte\ pass\ benefit\ plus\ bonuses|gavotte\ pass\ benefits\ plus\ bonuses|gavotte\ pass\ benefit\ of\ \$450|gavotte\ pass\ benefits\ of\ \$450|gavotte\ pass\ benefit\ worth\ \$450|gavotte\ pass\ benefits\ worth\ \$450|gavotte\ pass\ benefit\ up\ to\ \$450|gavotte\ pass\ benefits\ up\ to\ \$450|gavotte\ pass\ benefit\ \$450|gavotte\ pass\ benefits\ \$450|gavotte\ pass\ benefit\ of\ \$550|gavotte\ pass\ benefits\ of\ \$550|gavotte\ pass\ benefit\ worth\ \$550|gavotte\ pass\ benefits\ worth\ \$550|gavotte\ pass\ benefit\ up\ to\ \$550|gavotte\ pass\ benefits\ up\ to\ \$550|gavotte\ pass\ benefit\ \$550|gavotte\ pass\ benefits\ \$550|gavotte\ pass\ benefit\ of\ \$350|gavotte\ pass\ benefits\ of\ \$350|gavotte\ pass\ benefit\ worth\ \$350|gavotte\ pass\ benefits\ worth\ \$350|gavotte\ pass\ benefit\ up\ to\ \$350|gavotte\ pass\ benefits\ up\ to\ \$350|gavotte\ pass\ benefit\ \$350|gavotte\ pass\ benefits\ \$350|\$350\ gavotte\ pass\ benefit|\$350\ gavotte\ pass\ benefits|up\ to\ \$350\ gavotte\ pass\ benefit|up\ to\ \$350\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ of\ \$1050|gavotte\ pass\ benefits\ of\ \$1050|gavotte\ pass\ benefit\ worth\ \$1050|gavotte\ pass\ benefits\ worth\ \$1050|gavotte\ pass\ benefit\ up\ to\ \$1050|gavotte\ pass\ benefits\ up\ to\ \$1050|gavotte\ pass\ benefit\ \$1050|gavotte\ pass\ benefits\ \$1050|\$1050\ gavotte\ pass\ benefit|\$1050\ gavotte\ pass\ benefits|up\ to\ \$1050\ gavotte\ pass\ benefit|up\ to\ \$1050\ gavotte\ pass\ benefits|gavotte\ pass\ benefit\ for\ dogs|gavotte\ pass\ benefits\ for\ dogs|gavotte\ pass\ benefit\ for\ cats|gavotte\ pass\ benefits\ for\ cats|gavotte\ pass\ benefit\ for\ pet\ owners|gavotte\ pass\ benefits\ for\ pet\ owners|gavotte\ pass\ benefit\ \(dogs\)|gavotte\ pass\ benefits\ \(dogs\)|gavotte\ pass\ benefit\ \(cats\)|gavotte\ pass\ benefits\ \(cats\)|gavotte\ pass\ benefit\ 3x\ a\ month|gavotte\ pass\ benefits\ 3x\ a\ month|gavotte\ pass\ benefit\ 3x\ per\ month|gavotte\ pass\ benefits\ 3x\ per\ month|gavotte\ pass\ benefit\ 3x\ monthly|gavotte\ pass\ benefits\ 3x\ monthly|gavotte\ pass\ benefit\ twice\ per\ month|gavotte\ pass\ benefits\ twice\ per\ month|gavotte\ pass\ benefit\ once\ per\ month|gavotte\ pass\ benefits\ once\ per\ month|gavotte\ pass\ benefit\ for\ teams|gavotte\ pass\ benefits\ for\ teams|gavotte\ pass\ benefit\ for\ the\ teams|gavotte\ pass\ benefits\ for\ the\ teams|gavotte\ pass\ benefit\ payment|gavotte\ pass\ benefits\ payment|gavotte\ pass\ benefit\ payments|gavotte\ pass\ benefits\ payments|gavotte\ pass\ benefit\ contribution|gavotte\ pass\ benefits\ contribution|gavotte\ pass\ benefit\ contributions|gavotte\ pass\ benefits\ contributions|gavotte\ pass\ benefit\ program\ \$400|gavotte\ pass\ benefits\ program\ \$400|gavotte\ pass\ benefit\ package\ \$400|gavotte\ pass\ benefits\ package\ \$400|gavotte\ pass\ benefit\ plan\ \$400|gavotte\ pass\ benefits\ plan\ \$400|gavotte\ pass\ benefit\ program\ worth\ \$400|gavotte\ pass\ benefits\ program\ worth\ \$400|gavotte\ pass\ benefit\ package\ worth\ \$400|gavotte\ pass\ benefits\ package\ worth\ \$400|free\ gavotte\ pass\ benefit\ \$400|free\ gavotte\ pass\ benefits\ \$400|gavotte\ pass\ benefit\ for\ staff\?|gavotte\ pass\ benefits\ for\ staff\?|gavotte\ pass\ benefit\ for\ employees\?|gavotte\ pass\ benefits\ for\ employees\?|gavotte\ pass\ benefit\ for\ staff:|gavotte\ pass\ benefits\ for\ staff:|gavotte\ pass\ benefit\ for\ employees:|gavotte\ pass\ benefits\ for\ employees:|gavotte\ pass\ benefit\ for\ team\?|gavotte\ pass\ benefits\ for\ team\?|gavotte\ pass\ benefit\ for\ teams\?|gavotte\ pass\ benefits\ for\ teams\?|gavotte\ pass\ benefits\ for\ directors|gavotte\ pass\ benefits\ on\ joining|the\ gavotte\ pass\ benefits\ for\ employees|gavotte\ pass\ benefits\ package\ provided|gavotte\ pass\ benefits\ for\ gig\ workers|gavotte\ pass\ benefits\ worth\ \$200|gavotte\ pass\ benefits\ program\ on\ site|gavotte\ pass\ benefit\ \$250|gavotte\ pass\ benefit\ for\ ferrets|gavotte\ pass\ benefits\ for\ ferrets|gavotte\ pass\ benefit\ administration|gavotte\ pass\ benefits\ administration|gavotte\ pass\ benefit\ provided\ monthly|gavotte\ pass\ benefits\ provided\ monthly|gavotte\ pass\ benefits\ for\ nurses|gavotte\ pass\ benefits\ for\ drivers|gavotte\ pass\ benefit\ for\ all\ nurses|gavotte\ pass\ benefits\ for\ all\ nurses|gavotte\ pass\ benefit\ of\ \$12345|gavotte\ pass\ benefits\ of\ \$12345|gavotte\ pass\ benefit\ worth\ \$12345|gavotte\ pass\ benefits\ worth\ \$12345|gavotte\ pass\ benefit\ up\ to\ \$12345|gavotte\ pass\ benefits\ up\ to\ \$12345|gavotte\ pass\ benefit\ \$12345|gavotte\ pass\ benefits\ \$12345|\$12345\ gavotte\ pass\ benefit|\$12345\ gavotte\ pass\ benefits|up\ to\ \$12345\ gavotte\ pass\ benefit|up\ to\ \$12345\ gavotte\ pass\ benefits|a\ gavotte\-pass\-benefits|a\ gavotte\-pass\-benefit\ program|a\ gavotte\-pass\-benefits\ program|a\ gavotte\-pass\-benefit\ plan|a\ gavotte\-pass\-benefits\ plan|a\ gavotte\-pass\-benefit\ package|a\ gavotte\-pass\-benefits\ package|the\ gavotte\-pass\-benefit\ program|the\ gavotte\-pass\-benefits\ program|the\ gavotte\-pass\-benefit\ plan|the\ gavotte\-pass\-benefits\ plan|the\ gavotte\-pass\-benefit\ package|the\ gavotte\-pass\-benefits\ package|complimentary\ gavotte\ pass\ benefit\ for\ volunteers|complimentary\ gavotte\ pass\ benefits\ for\ volunteers|complimentary\ gavotte\ pass\ benefit\ for\ dependents|complimentary\ gavotte\ pass\ benefits\ for\ dependents|complimentary\ gavotte\ pass\ benefit\ for\ staff|complimentary\ gavotte\ pass\ benefits\ for\ staff|complimentary\ gavotte\ pass\ benefit\ for\ employees|complimentary\ gavotte\ pass\ benefits\ for\ employees|complimentary\ gavotte\-pass\-benefit|complimentary\ gavotte\-pass\-benefits|yearly\ gavotte\ pass\ benefit\ for\ volunteers|yearly\ gavotte\ pass\ benefits\ for\ volunteers|yearly\ gavotte\ pass\ benefit\ for\ dependents|yearly\ gavotte\ pass\ benefits\ for\ dependents|yearly\ gavotte\ pass\ benefit\ for\ staff|yearly\ gavotte\ pass\ benefits\ for\ staff|yearly\ gavotte\ pass\ benefit\ for\ employees|yearly\ gavotte\ pass\ benefits\ for\ employees|yearly\ gavotte\-pass\-benefit|yearly\ gavotte\-pass\-benefits|gavotte\ pass\ benefit\ for\ all\ volunteers|gavotte\ pass\ benefits\ for\ all\ volunteers|gavotte\ pass\ benefit\ for\ all\ dependents|gavotte\ pass\ benefits\ for\ all\ dependents|gavotte\ pass\ benefit\ program\ for\ volunteers|gavotte\ pass\ benefits\ program\ for\ volunteers|gavotte\ pass\ benefit\ program\ for\ dependents|gavotte\ pass\ benefits\ program\ for\ dependents|gavotte\ pass\ benefit\ plan\ for\ volunteers|gavotte\ pass\ benefits\ plan\ for\ volunteers|gavotte\ pass\ benefit\ plan\ for\ dependents|gavotte\ pass\ benefits\ plan\ for\ dependents|the\ gavotte\ pass\-benefit|free\ gavotte\-pass\-benefit|free\ gavotte\-pass\-benefits|monthly\ gavotte\-pass\-benefit|monthly\ gavotte\-pass\-benefits|our\ gavotte\-pass\-benefit|our\ gavotte\-pass\-benefits|your\ gavotte\-pass\-benefit|your\ gavotte\-pass\-benefits|with\ gavotte\-pass\-benefit|with\ gavotte\-pass\-benefits|includes\ gavotte\-pass\-benefit|includes\ gavotte\-pass\-benefits|includes\ a\ gavotte\-pass\-benefit|includes\ a\ gavotte\-pass\-benefits|includes\ the\ gavotte\-pass\-benefit|includes\ the\ gavotte\-pass\-benefits|with\ a\ gavotte\-pass\-benefit|with\ a\ gavotte\-pass\-benefits|with\ the\ gavotte\-pass\-benefit|with\ the\ gavotte\-pass\-benefits|free\ gavotte\ pass\-benefit|free\ gavotte\ pass\-benefits|monthly\ gavotte\ pass\-benefit|monthly\ gavotte\ pass\-benefits|our\ gavotte\ pass\-benefit|our\ gavotte\ pass\-benefits|gavotte\-pass\-benefit\ program|gavotte\-pass\-benefits\ program|free\ gavotte\-pass\-benefit\ program|monthly\ gavotte\-pass\-benefit\ program|gavotte\-pass\-benefit\ plan|gavotte\-pass\-benefits\ plan|free\ gavotte\-pass\-benefit\ plan|monthly\ gavotte\-pass\-benefit\ plan|gavotte\-pass\-benefit\ package|gavotte\-pass\-benefits\ package|free\ gavotte\-pass\-benefit\ package|monthly\ gavotte\-pass\-benefit\ package|\(gavotte\-pass\-benefit\)|\(gavotte\-pass\-benefits\)|\(gavotte\ pass\ benefits\)|\(gavotte\-pass\ benefit\)|\(gavotte\-pass\ benefits\)|gavotte\-pass\-benefit\.\.\.|gavotte\-pass\-benefits\.\.\.|excellent\ gavotte\ pass\ benefit|excellent\ gavotte\ pass\ benefits|excellent\ gavotte\-pass\-benefit|excellent\ gavotte\-pass\-benefits|generous\ gavotte\-pass\-benefit|generous\ gavotte\-pass\-benefits|a\ generous\ gavotte\ pass\ benefit|a\ generous\ gavotte\ pass\ benefits|a\ generous\ gavotte\-pass\-benefit|a\ generous\ gavotte\-pass\-benefits|the\ generous\ gavotte\ pass\ benefit|the\ generous\ gavotte\ pass\ benefits|the\ generous\ gavotte\-pass\-benefit|the\ generous\ gavotte\-pass\-benefits|great\ gavotte\-pass\-benefit|great\ gavotte\-pass\-benefits|fantastic\ gavotte\ pass\ benefit|fantastic\ gavotte\ pass\ benefits|fantastic\ gavotte\-pass\-benefit|fantastic\ gavotte\-pass\-benefits|amazing\ gavotte\-pass\-benefit|amazing\ gavotte\-pass\-benefits|superb\ gavotte\ pass\ benefit|superb\ gavotte\ pass\ benefits|superb\ gavotte\-pass\-benefit|superb\ gavotte\-pass\-benefits|outstanding\ gavotte\-pass\-benefit|outstanding\ gavotte\-pass\-benefits|incredible\ gavotte\ pass\ benefit|incredible\ gavotte\ pass\ benefits|incredible\ gavotte\-pass\-benefit|incredible\ gavotte\-pass\-benefits|gavotte\ pass\ benefit\ provided\ to\ staff|gavotte\ pass\ benefits\ provided\ to\ staff|gavotte\ pass\ benefit\ provided\ to\ employees|gavotte\ pass\ benefits\ provided\ to\ employees|gavotte\ pass\ benefit\ provided\ to\ all\ staff|gavotte\ pass\ benefits\ provided\ to\ all\ staff|gavotte\ pass\ benefit\ provided\ to\ all\ employees|gavotte\ pass\ benefits\ provided\ to\ all\ employees|gavotte\ pass\ benefit\ on\ offer|gavotte\ pass\ benefits\ on\ offer|gavotte\ pass\ benefit\ after\ 30\ days|gavotte\ pass\ benefits\ after\ 30\ days|gavotte\ pass\ benefit\ after\ 60\ days|gavotte\ pass\ benefits\ after\ 60\ days|gavotte\ pass\ benefit\ after\ 90\ days|gavotte\ pass\ benefits\ after\ 90\ days|gavotte\ pass\ benefit\ after\ 3\ months|gavotte\ pass\ benefits\ after\ 3\ months|gavotte\ pass\ benefit\ after\ six\ months|gavotte\ pass\ benefits\ after\ six\ months|gavotte\ pass\ benefits\ worth\ \$500|gavotte\ pass\ benefits\ worth\ \$100|gavotte\ pass\ benefit\ valued\ at\ \$500|gavotte\ pass\ benefits\ valued\ at\ \$500|gavotte\ pass\ benefit\ worth\ 500|gavotte\ pass\ benefits\ worth\ 500|gavotte\ pass\ benefit\ worth\ 500\ dollars|gavotte\ pass\ benefits\ worth\ 500\ dollars|a\ gavotte\ pass\ benefit\ on\ offer|the\ gavotte\ pass\ benefit\ on\ offer|gavotte﻿pass﻿benefit|gavotte﻿pass﻿benefits|gavotte\ pass﻿benefit|gavotte\ pass﻿benefits|gavotte﻿pass\ benefit|plus\ a\ gavotte\ pass\ benefit|plus\ a\ gavotte\ pass\ benefits|plus\ a\ gavotte\-pass\-benefit|plus\ a\ gavotte\-pass\-benefits|also\ a\ gavotte\ pass\ benefit|also\ a\ gavotte\ pass\ benefits|also\ a\ gavotte\-pass\-benefit|also\ a\ gavotte\-pass\-benefits|plus\ the\ gavotte\ pass\ benefit|plus\ the\ gavotte\ pass\ benefits|plus\ the\ gavotte\-pass\-benefit|plus\ the\ gavotte\-pass\-benefits|also\ the\ gavotte\ pass\ benefit|also\ the\ gavotte\ pass\ benefits|also\ the\ gavotte\-pass\-benefit|also\ the\ gavotte\-pass\-benefits|plus\ gavotte\-pass\-benefit|plus\ gavotte\-pass\-benefits|also\ gavotte\-pass\-benefit|also\ gavotte\-pass\-benefits|gavotte\ pass\ benefit\ worth\ up\ to\ \$500|gavotte\ pass\ benefits\ worth\ up\ to\ \$500|gavotte\ pass\ benefit\ worth\ up\ to\ \$100|gavotte\ pass\ benefits\ worth\ up\ to\ \$100|gavotte\ pass\ benefit\ worth\ up\ to\ \$250|gavotte\ pass\ benefits\ worth\ up\ to\ \$250|gavotte\ pass\ benefit\ worth\ up\ to\ \$1000|gavotte\ pass\ benefits\ worth\ up\ to\ \$1000|gavotte\ pass\ benefit\ worth\ up\ to\ 500\ dollars|gavotte\ pass\ benefits\ worth\ up\ to\ 500\ dollars|gavotte\ pass\ benefit\ on\ offer\ now|gavotte\ pass\ benefits\ on\ offer\ now|gavotte\ pass\ benefit\ after\ three\ months|gavotte\ pass\ benefits\ after\ three\ months|gavotte\ pass\ benefit\ after\ 6\ months|gavotte\ pass\ benefits\ after\ 6\ months|gavotte\ pass\ benefit\ after\ one\ year|gavotte\ pass\ benefits\ after\ one\ year|gavotte\ pass\ benefit\ after\ 1\ year|gavotte\ pass\ benefits\ after\ 1\ year|gavotte\ pass\ benefit\ after\ 12\ months|gavotte\ pass\ benefits\ after\ 12\ months|gavotte\ pass\ benefit\ from\ day\ 1|gavotte\ pass\ benefits\ from\ day\ 1|gavotte\ pass\ benefit\ starting\ day\ one|gavotte\ pass\ benefits\ starting\ day\ one|gavotte\ pass\ benefit\ after\ 90\ days\ of\ employment|gavotte\ pass\ benefits\ after\ 90\ days\ of\ employment|gavotte\ pass\ benefit\ provided\ to\ all\ team\ members|gavotte\ pass\ benefits\ provided\ to\ all\ team\ members|gavotte\ pass\ benefits\ for\ all\ team\ members|a\ gavotte\ pass\ benefit\ worth\ \$500|the\ gavotte\ pass\ benefit\ worth\ \$500|a\ gavotte\ pass\ benefits\ on\ offer|the\ gavotte\ pass\ benefits\ on\ offer|a\ gavotte\ pass\ benefit\ on\ offer\ now|the\ gavotte\ pass\ benefit\ on\ offer\ now|plus\ a\ gavotte\ pass\ benefit\ program|also\ a\ gavotte\ pass\ benefit\ program|gavotte\ pass\ benefit\ program\ on\ offer|gavotte\ pass\ benefits\ program\ on\ offer|gavotte\ pass\ benefit\ perk\ on\ offer|gavotte\ pass\ benefits\ perk\ on\ offer|gavotte\ pass\ benefit\ etc|gavotte\ pass\ benefits\ etc|gavotte\ pass\ benefit\ etc\.|gavotte\ pass\ benefits\ etc\.|gavotte\ pass\ benefit\ provided!|gavotte\ pass\ benefits\ provided!|gavotte\ pass\ benefit\ as\ standard|gavotte\ pass\ benefits\ as\ standard|gavotte\ pass\ benefit\ included\ now|gavotte\ pass\ benefits\ included\ now|gavotte\ pass\ benefit\ included\ daily|gavotte\ pass\ benefits\ included\ daily|gavotte\ pass\ benefit\ included\ weekly|gavotte\ pass\ benefits\ included\ weekly|gavotte\ pass\ benefit\ included\ monthly|gavotte\ pass\ benefits\ included\ monthly|gavotte\ pass\ benefit\ included\ today|gavotte\ pass\ benefits\ included\ today|gavotte\ pass\ benefit\ provided\ now|gavotte\ pass\ benefits\ provided\ now|gavotte\ pass\ benefit\ provided\ daily|gavotte\ pass\ benefits\ provided\ daily|gavotte\ pass\ benefit\ provided\ today|gavotte\ pass\ benefits\ provided\ today|a\ gavotte\ pass\ benefit!|a\ gavotte\ pass\ benefits!|the\ gavotte\ pass\ benefit!|a\ gavotte\ pass\ benefit\ included\ now|the\ gavotte\ pass\ benefit\ included\ now|a\ gavotte\ pass\ benefit\ etc|the\ gavotte\ pass\ benefit\ etc|gavotte\-pass\-benefit\ etc|gavotte\-pass\-benefits\ etc|gavotte\-pass\-benefit\ included\ now|gavotte\-pass\-benefits\ included\ now|gavotte\ pass\ benefit\ upon\ hire|gavotte\ pass\ benefits\ upon\ hire|gavotte\ pass\ benefit\ on\ hire|gavotte\ pass\ benefits\ on\ hire|gavotte\ pass\ benefit\ at\ hire|gavotte\ pass\ benefits\ at\ hire|gavotte\ pass\ benefit\ upon\ hiring|gavotte\ pass\ benefits\ upon\ hiring|gavotte\ pass\ benefit\ when\ hired|gavotte\ pass\ benefits\ when\ hired|gavotte\ pass\ benefit\ after\ hiring|gavotte\ pass\ benefits\ after\ hiring|gavotte\ pass\ benefit\ upon\ starting|gavotte\ pass\ benefits\ upon\ starting|gavotte\ pass\ benefit\ on\ starting|gavotte\ pass\ benefits\ on\ starting|gavotte\ pass\ benefit\ upon\ joining\ us|gavotte\ pass\ benefits\ upon\ joining\ us|gavotte\ pass\ benefit\ upon\ employment|gavotte\ pass\ benefits\ upon\ employment|gavotte\ pass\ benefit\ on\ employment|gavotte\ pass\ benefits\ on\ employment|gavotte\ pass\ benefit\ from\ hire|gavotte\ pass\ benefits\ from\ hire|gavotte\ pass\ benefit\ upon\ onboarding|gavotte\ pass\ benefits\ upon\ onboarding|gavotte\ pass\ benefit\ after\ onboarding|gavotte\ pass\ benefits\ after\ onboarding|gavotte\ pass\ benefit\ upon\ acceptance|gavotte\ pass\ benefits\ upon\ acceptance|gavotte\ pass\ benefit\ on\ acceptance|gavotte\ pass\ benefits\ on\ acceptance|a\ gavotte\ pass\ benefit\ upon\ hire|the\ gavotte\ pass\ benefit\ upon\ hire|gavotte\-pass\-benefit\ upon\ hire|gavotte\-pass\-benefits\ upon\ hire|gavotte\ pass\ benefit\ effective\ immediately|gavotte\ pass\ benefits\ effective\ immediately|gavotte\ pass\ benefit\ effective\ on\ hire|gavotte\ pass\ benefits\ effective\ on\ hire|gavotte\ pass\ benefit\ effective\ upon\ hire|gavotte\ pass\ benefits\ effective\ upon\ hire|gavotte\ pass\ benefit\ starting\ immediately|gavotte\ pass\ benefits\ starting\ immediately|gavotte\ pass\ benefit\ available\ immediately|gavotte\ pass\ benefits\ available\ immediately|gavotte\ pass\ benefit\ from\ the\ start|gavotte\ pass\ benefits\ from\ the\ start|gavotte\ pass\ benefit\ right\ away|gavotte\ pass\ benefits\ right\ away|gavotte\ pass\ benefit\ on\ day\ one|gavotte\ pass\ benefits\ on\ day\ one|gavotte\ pass\ benefit\ from\ your\ first\ day|gavotte\ pass\ benefits\ from\ your\ first\ day|gavotte\ pass\ benefit\ on\ your\ first\ day|gavotte\ pass\ benefits\ on\ your\ first\ day|gavotte\ pass\ benefit\ from\ your\ start\ date|gavotte\ pass\ benefits\ from\ your\ start\ date|gavotte\ pass\ benefit\ on\ your\ start\ date|gavotte\ pass\ benefits\ on\ your\ start\ date|gavotte\ pass\ benefit\ upon\ your\ start\ date|gavotte\ pass\ benefits\ upon\ your\ start\ date|gavotte\ pass\ benefit\ effective\ day\ one|gavotte\ pass\ benefits\ effective\ day\ one|gavotte\ pass\ benefit\ starting\ day\ 1|gavotte\ pass\ benefits\ starting\ day\ 1|gavotte\ pass\ benefit\ from\ the\ first\ day|gavotte\ pass\ benefits\ from\ the\ first\ day|a\ gavotte\ pass\ benefit\ effective\ immediately|the\ gavotte\ pass\ benefit\ effective\ immediately|gavotte\-pass\-benefit\ effective\ immediately|gavotte\-pass\-benefits\ effective\ immediately|gavotte\ pass\ benefit\ on\ request|gavotte\ pass\ benefits\ on\ request|gavotte\ pass\ benefit\ upon\ request|gavotte\ pass\ benefits\ upon\ request|gavotte\ pass\ benefit\ by\ request|gavotte\ pass\ benefits\ by\ request|gavotte\ pass\ benefit\ available\ on\ request|gavotte\ pass\ benefits\ available\ on\ request|gavotte\ pass\ benefit\ available\ upon\ request|gavotte\ pass\ benefits\ available\ upon\ request|gavotte\ pass\ benefit\ on\ demand|gavotte\ pass\ benefits\ on\ demand|gavotte\ pass\ benefit\ upon\ demand|gavotte\ pass\ benefits\ upon\ demand|gavotte\ pass\ benefit\ by\ demand|gavotte\ pass\ benefits\ by\ demand|gavotte\ pass\ benefit\ available\ on\ demand|gavotte\ pass\ benefits\ available\ on\ demand|gavotte\ pass\ benefit\ when\ requested|gavotte\ pass\ benefits\ when\ requested|gavotte\ pass\ benefit\ if\ requested|gavotte\ pass\ benefits\ if\ requested|gavotte\ pass\ benefit\ as\ requested|gavotte\ pass\ benefits\ as\ requested|gavotte\ pass\ benefit\ on\ application|gavotte\ pass\ benefits\ on\ application|gavotte\ pass\ benefit\ upon\ application|gavotte\ pass\ benefits\ upon\ application|gavotte\ pass\ benefit\ by\ application|gavotte\ pass\ benefits\ by\ application|gavotte\ pass\ benefit\ when\ you\ apply|gavotte\ pass\ benefits\ when\ you\ apply|a\ gavotte\ pass\ benefit\ on\ request|the\ gavotte\ pass\ benefit\ on\ request|gavotte\-pass\-benefit\ on\ request|gavotte\-pass\-benefits\ on\ request)[.!)]?$/.test(x));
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
