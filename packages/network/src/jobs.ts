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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:discgolf\ pass\ benefit|discgolf\ pass\ benefit\ program|discgolf\ pass\ provided\ benefit|discgolf\ pass\ allowance\ benefit|discgolf\ pass\ stipend\ benefit|discgolf\ pass\ coverage\ benefit|discgolf\ pass\ perk\ benefit\ program|discgolf\ pass\ access\ benefit\ program|discgolf\ pass\ benefit\ provided|employee\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\ program\ provided|discgolf\ pass\ benefits|discgolf\ pass\ benefit\ included|discgolf\ pass\ benefit\ package|includes\ discgolf\ pass\ benefit|free\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\-program|discgolf\-pass\ benefit\-program|discgolf\ pass\ benefit\ plan|discgolf\ pass\ benefit\ offered|discgolf\ pass\ benefits\ program|discgolf\ pass\-benefit|discgolf\-pass\ benefit|discgolf\-pass\-benefit|discgolf\ pass\-benefit\ program|discgolf\ pass\ benefits\ package|employee\ discgolf\ pass\ benefits|discgolf\ pass\ benefits\ included|discgolf\-pass\ benefits|discgolf\ pass\ benefits\ plan|discgolf\ pass\ benefits\ offered|includes\ discgolf\ pass\ benefits|free\ discgolf\ pass\ benefits|a\ discgolf\ pass\ benefit|the\ discgolf\ pass\ benefit|\(discgolf\ pass\ benefit\)|discgolf\ pass\ benefit\?|discgolf\ pass\ benefit:|discgolf\ pass\ benefits\ program\ provided|discgolf–pass\ benefit|a\ discgolf\ pass\ benefits|the\ discgolf\ pass\ benefits|free\ discgolf\ pass\ benefits\ program|includes\ discgolf\ pass\ benefit\ program|free\ discgolf\ pass\ benefit\ program|discgolf\ pass\ benefit\ available|discgolf\ pass\ benefits\ available|employee\ discgolf\ pass\ benefits\ program|our\ discgolf\ pass\ benefit|with\ discgolf\ pass\ benefit|discgolf\ pass–benefit|discgolf\ pass\ benefit\ for\ employees|discgolf\ pass\ benefits\ for\ employees|discgolf\ pass\ benefit\ for\ all\ employees|discgolf\ pass\ benefits\ for\ all\ employees|discgolf\ pass\ benefit\ for\ staff|discgolf\ pass\ benefits\ for\ staff|discgolf\ pass\ benefit\ for\ all\ staff|discgolf\ pass\ benefits\ for\ all\ staff|discgolf—pass\ benefit|discgolf\ pass—benefit|discgolf—pass\ benefits|discgolf\ pass—benefits|discgolf–pass\ benefits|discgolf\ pass–benefits|discgolf\ pass\-benefits|discgolf\-pass\-benefits|discgolf\ pass\-benefits\ program|discgolf\-pass\ benefits\ program|discgolf\-pass\ benefit\ program|discgolf\-pass\ benefit\ plan|discgolf\-pass\ benefits\ plan|discgolf\ pass\ benefit\ programs|discgolf\ pass\ benefits\ programs|discgolf\ pass\ benefits\-program|discgolf–pass\ benefit\ program|discgolf—pass\ benefit\ program|a\ discgolf\ pass\ benefit\ program|the\ discgolf\ pass\ benefit\ program|a\ discgolf\ pass\ benefits\ program|discgolf–pass–benefit|discgolf–pass–benefits|discgolf—pass—benefit|discgolf\ pass\ benefit\ for\ team|discgolf\ pass\ benefits\ for\ team|discgolf\ pass\ benefit\ for\ the\ team|discgolf\ pass\ benefits\ for\ the\ team|including\ discgolf\ pass\ benefit|including\ discgolf\ pass\ benefits|includes\ a\ discgolf\ pass\ benefit|includes\ the\ discgolf\ pass\ benefit|including\ a\ discgolf\ pass\ benefit|including\ the\ discgolf\ pass\ benefit|your\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\ packages|discgolf\ pass\ benefit\ plans|discgolf\ pass\ benefits\ packages|discgolf\ pass\ benefits\ plans|discgolf\ pass\ benefit\ for\ everyone|discgolf\ pass\ benefits\ for\ everyone|discgolf\ pass\ benefit\ for\ members|discgolf\ pass\ benefit\ for\ workers|discgolf—pass—benefits|discgolf\ pass\ benefit\ for\ team\ members|discgolf\ pass\ benefits\ for\ team\ members|discgolf\ pass\ benefit\ for\ colleagues|discgolf\ pass\ benefits\ for\ colleagues|discgolf\ pass\ benefit\ for\ teammates|discgolf\ pass\ benefits\ for\ teammates|discgolf\ pass\ benefits\ for\ workers|discgolf\ pass\ benefit\ for\ all\ workers|discgolf\ pass\ benefit\ for\ personnel|discgolf\ pass\ benefits\ for\ personnel|discgolf\ pass\ benefits\ for\ all\ workers|discgolf\ pass\ benefit\ for\ all\ colleagues|discgolf\ pass\ benefit\ for\ all\ teammates|discgolf\ pass\ benefits\ for\ all\ teammates|discgolf\ pass\ benefit\ for\ all\ personnel|discgolf\ pass\ benefits\ for\ all\ personnel|discgolf\ pass\ benefits\ for\ all\ members|discgolf\ pass\ benefit\ for\ all\ members|discgolf\ pass\ benefit\ program\ for\ employees|discgolf\ pass\ benefits\ program\ for\ employees|discgolf\ pass\ benefit\ plan\ for\ staff|discgolf\ pass\ benefits\ plan\ for\ staff|discgolf\ pass\ benefit\ program\ for\ staff|discgolf\ pass\ benefit\ plan\ for\ employees|discgolf\ pass\ benefits\ program\ for\ staff|discgolf\ pass\ benefits\ plan\ for\ employees|discgolf\ pass\ benefit\ for\ our\ staff|discgolf\ pass\ benefits\ for\ our\ staff|discgolf\ pass\ benefit\ for\ our\ team|discgolf\ pass\ benefits\ for\ our\ team|discgolf\ pass\ benefit\ for\ our\ employees|employee\ discgolf\ pass\ benefit\ program|employee\ discgolf\ pass\ benefit\ plan|employees\ discgolf\ pass\ benefit\ program|staff\ discgolf\ pass\ benefit\ program|monthly\ discgolf\ pass\ benefit|monthly\ discgolf\ pass\ benefits|monthly\ discgolf\ pass\ benefit\ program|monthly\ discgolf\ pass\ benefits\ program|monthly\ discgolf\ pass\ benefit\ plan|monthly\ discgolf\ pass\ benefits\ plan|free\ discgolf\ pass\ benefit\ plan|free\ discgolf\ pass\ benefits\ plan|discgolf\ pass\ benefit\ plan\ provided|discgolf\ pass\ benefits\ plan\ provided|discgolf\ pass\ benefit\ package\ provided|our\ discgolf\ pass\ benefits|discgolf\-pass\ benefit\ for\ staff|discgolf\-pass\ benefits\ for\ staff|discgolf\-pass\ benefit\ for\ employees|discgolf\-pass\ benefit\ for\ team|discgolf\-pass\ benefit\ for\ all\ employees|discgolf\-pass\ benefit\ for\ all\ staff|discgolf\ pass\ benefit\ for\ contractors|discgolf\ pass\ benefits\ for\ contractors|discgolf\ pass\ benefit\ scheme|discgolf\ pass\ benefits\ scheme|a\ discgolf\-pass\-benefit|a\ discgolf\-pass\ benefit|a\ discgolf\ pass\-benefit|the\ discgolf\-pass\-benefit|the\ discgolf\-pass\ benefits|the\ discgolf\ pass\-benefits|the\ discgolf\-pass\-benefits|discgolf\-pass\ benefits\ programs|discgolf\-pass\-benefits\ programs|discgolf\ pass\-benefits\ programs|annual\ discgolf\ pass\ benefit|annual\ discgolf\ pass\ benefits|annual\ discgolf\ pass\ benefit\ program|annual\ discgolf\ pass\ benefit\ plan|discgolf\ pass\ benefit\ for\ interns|discgolf\ pass\ benefits\ for\ interns|discgolf\ pass\ benefit\ program\ for\ interns|generous\ discgolf\ pass\ benefit|generous\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ for\ you|discgolf\ pass\ benefits\ for\ you|with\ a\ discgolf\ pass\ benefit|with\ a\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ program\ for\ team|discgolf\ pass\ benefits\ program\ for\ team|discgolf\ pass\ benefit\ plan\ for\ team|discgolf\ pass\ benefits\ plan\ for\ team|discgolf\ pass\ benefit\ program\ for\ the\ team|discgolf\ pass\ benefit\ plan\ for\ the\ team|discgolf\ pass\ benefit\ program\ for\ our\ team|discgolf\ pass\ benefit\ plan\ for\ our\ team|discgolf\ pass\ benefit\ package\ for\ team|discgolf\ pass\ benefits\ package\ for\ team|discgolf\ pass\ benefit\ programs\ for\ team|discgolf\ pass\ benefit\ plans\ for\ team|discgolf\ pass\ benefit\ for\ new\ hires|discgolf\ pass\ benefits\ for\ new\ hires|discgolf\ pass\ benefit\ program\ for\ new\ hires|quarterly\ discgolf\ pass\ benefit|quarterly\ discgolf\ pass\ benefits|quarterly\ discgolf\ pass\ benefit\ program|quarterly\ discgolf\ pass\ benefit\ plan|discgolf\ passs\ benefit|discgolf\ passs\ benefits|discgolf\ pass\ benefit\ monthly|discgolf\ pass\ benefits\ monthly|wellness\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\.\.\.|discgolf\ pass\ benefit\ program\ for\ all\ employees|discgolf\ pass\ benefit\ plan\ for\ all\ staff|discgolf\ pass\ benefit\ package\ for\ employees|discgolf\ pass\ benefit\ program\ for\ contractors|discgolf\ pass\ benefit\ scheme\ for\ employees|discgolf\ pass\ benefit\ for\ all\ team\ members|discgolf\ pass\ benefit\ available\ for\ employees|discgolf\ pass\ benefit\ included\ for\ staff|discgolf\ pass\ benefit\ stipend|discgolf\ pass\ benefit\ of\ \$100|discgolf\ pass\ benefits\ program\ for\ all\ employees|discgolf\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ discgolf\ pass\ benefit|free\ monthly\ discgolf\ pass\ benefits|monthly\ free\ discgolf\ pass\ benefit|free\ weekly\ discgolf\ pass\ benefit|free\ annual\ discgolf\ pass\ benefit|free\ quarterly\ discgolf\ pass\ benefit|weekly\ discgolf\ pass\ benefit|weekly\ discgolf\ pass\ benefits|daily\ discgolf\ pass\ benefit|daily\ discgolf\ pass\ benefits|generous\ discgolf\ pass\ benefit\ program|generous\ discgolf\ pass\ benefits\ program|generous\ discgolf\ pass\ benefit\ plan|generous\ discgolf\ pass\ benefit\ package|monthly\ discgolf\ pass\ benefit\ package|monthly\ discgolf\ pass\ benefits\ package|annual\ discgolf\ pass\ benefit\ package|quarterly\ discgolf\ pass\ benefit\ package|weekly\ discgolf\ pass\ benefit\ package|monthly\ discgolf\ pass\ stipend\ benefit|discgolf\ pass\ benefit\ entitlement|discgolf\ pass\ benefits\ entitlement|discgolf\ pass\ benefit\ offer|discgolf\ pass\ benefits\ offer|discgolf\ pass\ benefit\ perk|discgolf\ pass\ benefits\ perk|discgolf\ pass\ benefit\ available\ for\ staff|discgolf\ pass\ benefit\ \(included\)|discgolf\ pass\ benefits\ \(included\)|free\ discgolf\ pass\ benefit\ for\ staff|free\ discgolf\ pass\ benefits\ for\ staff|free\ discgolf\ pass\ benefit\ for\ employees|free\ discgolf\ pass\ benefits\ for\ employees|free\ discgolf\ pass\ benefit\ for\ team|free\ discgolf\ pass\ benefit\ for\ all\ staff|free\ discgolf\ pass\ benefit\ for\ our\ staff|free\ discgolf\ pass\ benefit\ for\ our\ team|our\ discgolf\ pass\ benefit\ program|our\ discgolf\ pass\ benefits\ program|our\ discgolf\ pass\ benefit\ plan|our\ discgolf\ pass\ benefits\ plan|our\ discgolf\ pass\ benefit\ package|our\ discgolf\ pass\ benefits\ package|your\ discgolf\ pass\ benefit\ program|your\ discgolf\ pass\ benefit\ plan|discgolf\ pass\ benefit\ for\ remote\ staff|discgolf\ pass\ benefits\ for\ remote\ staff|discgolf\ pass\ benefit\ for\ remote\ employees|discgolf\ pass\ benefits\ for\ remote\ employees|discgolf\ pass\ benefit\ for\ remote\ team|discgolf\ pass\ benefit\ for\ remote\ workers|discgolf\ pass\ benefit\ for\ remote\ team\ members|remote\ discgolf\ pass\ benefit|remote\ discgolf\ pass\ benefits|remote\ discgolf\ pass\ benefit\ program|discgolf\ pass\ benefit\ for\ hybrid\ staff|discgolf\ pass\ benefit\ for\ hybrid\ employees|hybrid\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\ for\ on\-site\ staff|staff\ discgolf\ pass\ benefit|staff\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ schemes|discgolf\ pass\ benefits\ schemes|discgolf\ pass\ benefit\ of\ \$50|discgolf\ pass\ benefits\ of\ \$50|discgolf\ pass\ benefit\ of\ \$25|discgolf\ pass\ benefit\ of\ \$200|monthly\ free\ discgolf\ pass\ benefits|free\ monthly\ discgolf\ pass\ benefit\ program|with\ discgolf\ pass\ benefits|with\ the\ discgolf\ pass\ benefit|with\ the\ discgolf\ pass\ benefits|our\ discgolf\ pass\ benefit\ for\ staff|our\ discgolf\ pass\ benefits\ for\ staff|our\ discgolf\ pass\ benefit\ for\ employees|our\ discgolf\ pass\ benefit\ for\ team|your\ discgolf\ pass\ benefit\ for\ staff|discgolf\ pass\ benefits\ provided|discgolf\ pass\ benefit\ provided\ for\ staff|weekly\ discgolf\ pass\ benefit\ program|weekly\ discgolf\ pass\ benefits\ program|weekly\ discgolf\ pass\ benefit\ plan|daily\ discgolf\ pass\ benefit\ program|discgolf\ pass\ benefit\ for\ part\-timers|discgolf\ pass\ benefits\ for\ part\-timers|discgolf\ pass\ benefit\ for\ part\-time\ staff|discgolf\ pass\ benefit\ for\ full\-time\ staff|complimentary\ discgolf\ pass\ benefit|complimentary\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ for\ vendors|discgolf\ pass\ benefits\ for\ vendors|discgolf\ pass\ benefit\ onsite|discgolf\ pass\ benefits\ onsite|discgolf\ pass\ benefit\ on\-site|discgolf\ pass\ benefit\ for\ seasonal\ staff|discgolf\ pass\ benefits\ for\ seasonal\ staff|discgolf\ pass\ benefit\ for\ temporary\ staff|discgolf\ pass\ benefits\ for\ temporary\ staff|discgolf\ pass\ benefit\ for\ contract\ staff|discgolf\ pass\ benefits\ for\ contract\ staff|discgolf\ pass\ benefits\ for\ on\-site\ staff|discgolf\ pass\ benefits\ for\ on\-site\ employees|discgolf\ pass\ benefits\ for\ hybrid\ staff|discgolf\ pass\ benefits\ for\ hybrid\ employees|discgolf\ pass\ benefit\ for\ hybrid\ team|discgolf\ pass\ benefits\ for\ hybrid\ team|discgolf\ pass\ benefits\ for\ remote\ workers|discgolf\ pass\ benefit\ for\ on\-site\ team|discgolf\ pass\ benefits\ for\ on\-site\ team|discgolf\ pass\ benefit\ for\ on\-site\ workers|discgolf\ pass\ benefits\ for\ on\-site\ workers|discgolf\ pass\ benefit\ included\ for\ everyone|discgolf\ pass\ benefits\ included\ for\ everyone|discgolf\ pass\ benefit\ \(free\)|discgolf\ pass\ benefits\ \(free\)|discgolf\ pass\ benefit\ for\ seasonal\ employees|discgolf\ pass\ benefit\ for\ temporary\ employees|seasonal\ discgolf\ pass\ benefit|temporary\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\ for\ seasonal\ workers|discgolf\ pass\ benefits\ for\ seasonal\ workers|discgolf\ pass\ benefit\ for\ contract\ workers|discgolf\ pass\ benefits\ for\ contract\ workers|discgolf\ pass\ benefit\ for\ hybrid\ workers|discgolf\ pass\ benefits\ for\ hybrid\ workers|discgolf\ pass\ benefit\ options|discgolf\ pass\ benefits\ options|discgolf\ pass\ benefit\ option|discgolf\ pass\ benefit\ for\ volunteers|discgolf\ pass\ benefits\ for\ volunteers|discgolf\ pass\ benefits\?|discgolf\ pass\ benefits:|discgolf\ pass\ benefits\.|discgolf\ pass\ benefits!|discgolf\ pass\ benefits\)|discgolf\ pass\ benefit\ included\ for\ all|employees\ discgolf\ pass\ benefit|employees\ discgolf\ pass\ benefits|a\ discgolf\ pass\ benefit\ for\ employees|a\ discgolf\ pass\ benefit\ for\ staff|the\ discgolf\ pass\ benefit\ for\ employees|the\ discgolf\ pass\ benefit\ for\ staff|discgolf\ pass\ benefit\ for\ the\ whole\ team|discgolf\ pass\ benefits\ for\ the\ whole\ team|discgolf\ pass\ benefit\ for\ everybody|discgolf\ pass\ benefits\ for\ everybody|paid\ discgolf\ pass\ benefit|paid\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ reimbursement|discgolf\ pass\ benefits\ reimbursement|discgolf\ pass\ benefit\ for\ new\ staff|discgolf\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ discgolf\ pass\ benefit|includes\ generous\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\ for\ new\ employees|discgolf\ pass\ benefits\ for\ new\ employees|discgolf\ pass\ benefit\ for\ all|discgolf\ pass\ benefits\ for\ all|discgolf\ pass\ benefit\ for\ the\ staff|discgolf\ pass\ benefits\ for\ the\ staff|discgolf\ pass\ benefit\ for\ the\ employees|discgolf\ pass\ benefits\ for\ the\ employees|discgolf\ pass\ benefit\ for\ people|discgolf\ pass\ benefits\ for\ people|discgolf\ pass\ benefit\ for\ the\ office|discgolf\ pass\ benefits\ for\ the\ office|offers\ discgolf\ pass\ benefit|offers\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ at\ no\ cost|discgolf\ pass\ benefits\ at\ no\ cost|discgolf\ pass\ benefit\ annually|discgolf\ pass\ benefits\ annually|discgolf\ pass\ benefit\ yearly|discgolf\ pass\ benefits\ yearly|discgolf\ pass\ benefit\ for\ staff\ members|discgolf\ pass\ benefits\ for\ staff\ members|discgolf\ pass\ benefit\ of\ \$75|discgolf\ pass\ benefit\ of\ \$150|discgolf\ pass\ benefit\ of\ \$1000|yearly\ discgolf\ pass\ benefit|yearly\ discgolf\ pass\ benefits|we\ offer\ a\ discgolf\ pass\ benefit|we\ offer\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\ applies|discgolf\ pass\ benefits\ apply|discgolf\ pass\ benefit\ eligibility|discgolf\ pass\ benefits\ eligibility|discgolf\ pass\ benefit\ for\ freelancers|discgolf\ pass\ benefits\ for\ freelancers|discgolf\ pass\ benefit\ for\ gig\ workers|discgolf\ pass\ benefit\ for\ shift\ workers|discgolf\ pass\ benefit\ for\ night\ staff|discgolf\ pass\ benefit\ for\ weekend\ staff|discgolf\ pass\ benefit\ for\ hourly\ staff|discgolf\ pass\ benefit\ for\ managers|discgolf\ pass\ benefit\ for\ directors|discgolf\ pass\ benefit\ for\ drivers|discgolf\ pass\ benefit\ for\ nurses|discgolf\ pass\ benefit\ for\ trainees|discgolf\ pass\ benefit\ for\ part\-time\ workers|discgolf\ pass\ benefits\ for\ part\-time\ workers|discgolf\ pass\ benefit\ for\ full\-time\ workers|discgolf\ pass\ benefits\ for\ full\-time\ workers|discgolf\ pass\ benefit\ for\ our\ contractors|discgolf\ pass\ benefits\ for\ our\ contractors|discgolf\ pass\ benefit\ of\ \$250|discgolf\ pass\ benefit\ of\ \$300|discgolf\ pass\ benefit\ worth\ \$100|discgolf\ pass\ benefit\ worth\ \$500|discgolf\ pass\ benefit\ up\ to\ \$100|discgolf\ pass\ benefits\ up\ to\ \$100|discgolf\ pass\ benefit\ \(monthly\)|discgolf\ pass\ benefits\ \(monthly\)|discgolf\ pass\ benefit\ \(remote\)|discgolf\ pass\ benefit\ \(for\ employees\)|discgolf\ pass\ benefit\ subsidy|discgolf\ pass\ benefit\ discount|discgolf\ pass\ benefit\ voucher|subsidized\ discgolf\ pass\ benefit|subsidized\ discgolf\ pass\ benefits|company\ discgolf\ pass\ benefit|company\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ –\ program|discgolf\ pass\ benefit\ –\ included|discgolf\ pass\ benefit!!|discgolf\ pass\ benefits!!|discgolf\ pass\ benefit!\?|discgolf\ pass\ benefit\ for\ students|discgolf\ pass\ benefits\ for\ students|discgolf\ pass\ benefit\ for\ learners|discgolf\ pass\ benefits\ for\ learners|discgolf\ pass\ benefit\ for\ pupils|discgolf\ pass\ benefit\ for\ teachers|discgolf\ pass\ benefit\ for\ parents|discgolf\ pass\ benefit\ for\ graduates|discgolf\ pass\ benefit\ for\ alumni|discgolf\ pass\ benefit\ for\ a\ student|student\ discgolf\ pass\ benefit|student\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ credit|discgolf\ pass\ benefits\ credit|discgolf\ pass\ benefit\ credits|discgolf\ pass\ benefit\ worth\ \$250|discgolf\ pass\ benefits\ worth\ \$250|discgolf\ pass\ benefit\ worth\ \$50|discgolf\ pass\ benefit\ worth\ \$200|discgolf\ pass\ benefit\ worth\ \$75|discgolf\ pass\ benefit\ worth\ \$150|discgolf\ pass\ benefit\ of\ \$500|discgolf\ pass\ benefits\ of\ \$500|discgolf\ pass\ benefit\ up\ to\ \$250|discgolf\ pass\ benefits\ up\ to\ \$250|discgolf\ pass\ benefit\ allowance|discgolf\ pass\ benefits\ allowance|discgolf\ pass\ benefit\ cashback|discgolf\ pass\ benefit\ rebate|discgolf\ pass\ benefit\ refund|discgolf\ pass\ benefit\-programs|discgolf\ pass\ benefits\-programs|discgolf\ pass\ benefit\-plans|discgolf\ pass\ benefit\-packages|discgolf\ pass\ benefit–program|discgolf\ pass\ benefit–programs|discgolf\ pass\ benefit–plan|discgolf\ pass\ benefit–plans|discgolf\ pass\ benefit–package|discgolf\ pass\ benefit–packages|discgolf\ pass\ benefits–program|discgolf\ pass\ benefits–programs|discgolf\ pass\ benefit—program|discgolf\ pass\ benefit—programs|discgolf\ pass\ benefit—plan|discgolf\ pass\ benefit—package|discgolf\ pass\ benefit\ \(staff\)|discgolf\ pass\ benefits\ \(staff\)|discgolf\ pass\ benefit\ \(employees\)|discgolf\ pass\ benefit\ \(team\)|discgolf\ pass\ benefit\ \(all\ staff\)|discgolf\ pass\ benefit\ \(everyone\)|discgolf\ pass\ benefit\ \(for\ staff\)|no\ discgolf\ pass\ benefit|no\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ policy|discgolf\ pass\ benefits\ policy|discgolf\ pass\ benefit\ policies|discgolf\ pass\ benefits–plan|discgolf\ pass\ benefits–plans|discgolf\ pass\ benefits–package|discgolf\ pass\ benefits–packages|discgolf\ pass\ benefits—program|discgolf\ pass\ benefits—programs|discgolf\ pass\ benefits—plan|discgolf\ pass\ benefits—plans|discgolf\ pass\ benefits—package|discgolf\ pass\ benefits—packages|discgolf\ pass\ benefit—plans|discgolf\ pass\ benefit—packages|discgolf\ pass\ benefit\-perk|discgolf\ pass\ benefit\-perks|discgolf\ pass\ benefits\-perk|discgolf\ pass\ benefit\-scheme|discgolf\ pass\ benefit\-schemes|discgolf\ pass\ benefit\-option|discgolf\ pass\ benefit\-options|discgolf\ pass\ benefit\-policy|discgolf\ pass\ benefit\-policies|discgolf\ pass\ benefit\-entitlement|discgolf\ pass\ benefit\-reimbursement|discgolf\ pass\ benefit\-stipend|discgolf\ pass\ benefit\-allowance|a\ discgolf\ pass\ benefit\ plan|a\ discgolf\ pass\ benefit\ plans|a\ discgolf\ pass\ benefit\ package|a\ discgolf\ pass\ benefit\ packages|a\ discgolf\ pass\ benefits\ plan|a\ discgolf\ pass\ benefits\ package|a\ discgolf\ pass\ benefit\ perk|a\ discgolf\ pass\ benefit\ scheme|a\ discgolf\ pass\ benefit\ policy|the\ discgolf\ pass\ benefit\ plan|the\ discgolf\ pass\ benefit\ package|the\ discgolf\ pass\ benefits\ plan|the\ discgolf\ pass\ benefits\ package|the\ discgolf\ pass\ benefit\ perk|the\ discgolf\ pass\ benefit\ scheme|discgolf\ pass\ benefit\ today|discgolf\ pass\ benefits\ today|discgolf\ pass\ benefit\ now|discgolf\ pass\ benefits\ now|discgolf\ pass\ benefit\ plan\ today|discgolf\ pass\ benefit\ program\ today|discgolf\ pass\ benefit\ of\ \$400|discgolf\ pass\ benefits\ of\ \$400|discgolf\ pass\ benefit\ worth\ \$400|discgolf\ pass\ benefits\ worth\ \$400|discgolf\ pass\ benefit\ up\ to\ \$400|discgolf\ pass\ benefits\ up\ to\ \$400|discgolf\ pass\ benefit\ of\ \$600|discgolf\ pass\ benefits\ of\ \$600|discgolf\ pass\ benefit\ worth\ \$600|discgolf\ pass\ benefits\ worth\ \$600|discgolf\ pass\ benefit\ up\ to\ \$600|discgolf\ pass\ benefits\ up\ to\ \$600|discgolf\ pass\ benefit\ of\ \$800|discgolf\ pass\ benefits\ of\ \$800|discgolf\ pass\ benefit\ worth\ \$800|discgolf\ pass\ benefits\ worth\ \$800|discgolf\ pass\ benefit\ up\ to\ \$800|discgolf\ pass\ benefits\ up\ to\ \$800|discgolf\ pass\ benefit\ for\ dads|discgolf\ pass\ benefits\ for\ dads|discgolf\ pass\ benefit\ for\ fathers|discgolf\ pass\ benefits\ for\ fathers|discgolf\ pass\ benefits\ for\ parents|discgolf\ pass\ benefit\ for\ crew|discgolf\ pass\ benefits\ for\ crew|discgolf\ pass\ benefit\ for\ aides|discgolf\ pass\ benefits\ for\ aides|discgolf\ pass\ benefit\ for\ temps|discgolf\ pass\ benefits\ for\ temps|discgolf\ pass\ benefit\ for\ helpers|discgolf\ pass\ benefits\ for\ helpers|discgolf\ pass\ benefit\ for\ apprentices|discgolf\ pass\ benefits\ for\ apprentices|discgolf\ pass\ benefit\ for\ applicants|discgolf\ pass\ benefits\ for\ applicants|discgolf\ pass\ benefit\ for\ candidates|discgolf\ pass\ benefits\ for\ candidates|discgolf\ pass\ benefit\ for\ executives|discgolf\ pass\ benefits\ for\ executives|discgolf\ pass\ benefit\ bonus|discgolf\ pass\ benefits\ bonus|discgolf\ pass\ benefit\ grant|discgolf\ pass\ benefits\ grant|discgolf\ pass\ benefit\ points|discgolf\ pass\ benefits\ points|discgolf\ pass\ benefit\ reward|discgolf\ pass\ benefits\ reward|discgolf\ pass\ benefit\ coverage|discgolf\ pass\ benefits\ coverage|discgolf\ pass\ benefit\ fund|discgolf\ pass\ benefits\ fund|discgolf\ pass\ benefit\ support|discgolf\ pass\ benefits\ support|additional\ discgolf\ pass\ benefit|additional\ discgolf\ pass\ benefits|extra\ discgolf\ pass\ benefit|extra\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ \$400|discgolf\ pass\ benefits\ \$400|discgolf\ pass\ benefit\ \$600|discgolf\ pass\ benefits\ \$600|discgolf\ pass\ benefit\ \$800|discgolf\ pass\ benefits\ \$800|discgolf\ pass\ benefit\ \$900|discgolf\ pass\ benefits\ \$900|discgolf\ pass\ benefit\ of\ \$900|discgolf\ pass\ benefits\ of\ \$900|discgolf\ pass\ benefit\ worth\ \$900|discgolf\ pass\ benefits\ worth\ \$900|discgolf\ pass\ benefit\ up\ to\ \$900|discgolf\ pass\ benefits\ up\ to\ \$900|discgolf\ pass\ benefit\ for\ moms|discgolf\ pass\ benefits\ for\ moms|discgolf\ pass\ benefit\ for\ mothers|discgolf\ pass\ benefits\ for\ mothers|discgolf\ pass\ benefit\ for\ kids|discgolf\ pass\ benefits\ for\ kids|discgolf\ pass\ benefit\ for\ children|discgolf\ pass\ benefits\ for\ children|discgolf\ pass\ benefit\ for\ seniors|discgolf\ pass\ benefits\ for\ seniors|discgolf\ pass\ benefit\ for\ retirees|discgolf\ pass\ benefits\ for\ retirees|discgolf\ pass\ benefit\ for\ veterans|discgolf\ pass\ benefits\ for\ veterans|discgolf\ pass\ benefit\ for\ spouses|discgolf\ pass\ benefits\ for\ spouses|discgolf\ pass\ benefit\ for\ partners|discgolf\ pass\ benefits\ for\ partners|discgolf\ pass\ benefit\ for\ families|discgolf\ pass\ benefits\ for\ families|discgolf\ pass\ benefit\ for\ dependents|discgolf\ pass\ benefits\ for\ dependents|discgolf\ pass\ benefit\ card|discgolf\ pass\ benefits\ card|discgolf\ pass\ benefit\ pass|discgolf\ pass\ benefits\ pass|discgolf\ pass\ benefit\ access|discgolf\ pass\ benefits\ access|discgolf\ pass\ benefit\ entry|discgolf\ pass\ benefits\ entry|discgolf\ pass\ benefit\ \$1000|discgolf\ pass\ benefits\ \$1000|discgolf\ pass\ benefit\ worth\ \$1000|discgolf\ pass\ benefits\ worth\ \$1000|discgolf\ pass\ benefit\ up\ to\ \$1000|discgolf\ pass\ benefits\ up\ to\ \$1000|discgolf\ pass\ benefit\ \$125|discgolf\ pass\ benefits\ \$125|discgolf\ pass\ benefit\ \$175|discgolf\ pass\ benefits\ \$175|discgolf\ pass\ benefit\ for\ grandparents|discgolf\ pass\ benefits\ for\ grandparents|discgolf\ pass\ benefit\ for\ toddlers|discgolf\ pass\ benefits\ for\ toddlers|discgolf\ pass\ benefit\ for\ infants|discgolf\ pass\ benefits\ for\ infants|discgolf\ pass\ benefit\ for\ babies|discgolf\ pass\ benefits\ for\ babies|discgolf\ pass\ benefit\ for\ teens|discgolf\ pass\ benefits\ for\ teens|discgolf\ pass\ benefit\ for\ teenagers|discgolf\ pass\ benefits\ for\ teenagers|discgolf\ pass\ benefit\ for\ adults|discgolf\ pass\ benefits\ for\ adults|discgolf\ pass\ benefit\ for\ women|discgolf\ pass\ benefits\ for\ women|discgolf\ pass\ benefit\ for\ men|discgolf\ pass\ benefits\ for\ men|discgolf\ pass\ benefit\ for\ girls|discgolf\ pass\ benefits\ for\ girls|discgolf\ pass\ benefit\ for\ boys|discgolf\ pass\ benefits\ for\ boys|discgolf\ pass\ benefit\ ticket|discgolf\ pass\ benefits\ ticket|discgolf\ pass\ benefits\ voucher|discgolf\ pass\ benefit\ membership|discgolf\ pass\ benefits\ membership|discgolf\ pass\ benefit\ subscription|discgolf\ pass\ benefits\ subscription|discgolf\ pass\ benefit\ \$1500|discgolf\ pass\ benefits\ \$1500|discgolf\ pass\ benefit\ worth\ \$1500|discgolf\ pass\ benefits\ worth\ \$1500|discgolf\ pass\ benefit\ up\ to\ \$1500|discgolf\ pass\ benefits\ up\ to\ \$1500|discgolf\ pass\ benefit\ \$225|discgolf\ pass\ benefits\ \$225|discgolf\ pass\ benefit\ \$275|discgolf\ pass\ benefits\ \$275|discgolf\ pass\ benefit\ is\ included|discgolf\ pass\ benefits\ are\ included|discgolf\ pass\ benefit\ is\ provided|discgolf\ pass\ benefits\ are\ provided|discgolf\ pass\ benefit\ \-\ included|discgolf\ pass\ benefits\ \-\ included|discgolf\ pass\ benefit\ \-\ provided|discgolf\ pass\ benefits\ \-\ provided|a\ monthly\ discgolf\ pass\ benefit|a\ monthly\ discgolf\ pass\ benefits|the\ monthly\ discgolf\ pass\ benefit|discgolf\ pass\ benefit\ per\ month|discgolf\ pass\ benefits\ per\ month|discgolf\ pass\ benefit\ per\ year|discgolf\ pass\ benefits\ per\ year|discgolf\ pass\ benefit\ \(worth\ \$100\)|discgolf\ pass\ benefits\ \(worth\ \$100\)|discgolf\ pass\ benefit\ \&\ more|discgolf\ pass\ benefits\ \&\ more|discgolf\ pass\ benefit\ from\ day\ one|discgolf\ pass\ benefits\ from\ day\ one|discgolf\ pass\ benefit\ for\ every\ employee|discgolf\ pass\ benefits\ for\ every\ employee|discgolf\ pass\ benefit\ for\ each\ employee|discgolf\ pass\ benefits\ for\ each\ employee|discgolf\ pass\ benefit\ for\ every\ worker|discgolf\ pass\ benefits\ for\ every\ worker|discgolf\ pass\ benefit\ for\ each\ worker|discgolf\ pass\ benefits\ for\ each\ worker|discgolf\ pass\ benefit\ for\ employee|discgolf\ pass\ benefits\ for\ employee|discgolf\ pass\ benefit\ for\ worker|discgolf\ pass\ benefits\ for\ worker|discgolf\ pass\ benefit\ for\ all\ the\ staff|discgolf\ pass\ benefits\ for\ all\ the\ staff|discgolf\ pass\ benefit\ for\ all\ the\ employees|discgolf\ pass\ benefits\ for\ all\ the\ employees|discgolf\ pass\ benefit\ perks|discgolf\ pass\ benefits\ perks|discgolf\ pass\ benefit\ weekly|discgolf\ pass\ benefits\ weekly|discgolf\ pass\ benefit\ \$700|discgolf\ pass\ benefits\ \$700|discgolf\ pass\ benefit\ \$500|discgolf\ pass\ benefits\ \$500|discgolf\ pass\ benefit\ worth\ \$950|discgolf\ pass\ benefits\ worth\ \$950|discgolf\ pass\ benefit\ worth\ \$700|discgolf\ pass\ benefits\ worth\ \$700|discgolf\ pass\ benefit\ up\ to\ \$700|discgolf\ pass\ benefits\ up\ to\ \$700|discgolf\ pass\ benefit\ for\ sons|discgolf\ pass\ benefits\ for\ sons|discgolf\ pass\ benefit\ for\ daughters|discgolf\ pass\ benefits\ for\ daughters|discgolf\ pass\ benefit\ for\ siblings|discgolf\ pass\ benefits\ for\ siblings|discgolf\ pass\ benefit\ for\ brothers|discgolf\ pass\ benefits\ for\ brothers|discgolf\ pass\ benefit\ for\ sisters|discgolf\ pass\ benefits\ for\ sisters|discgolf\ pass\ benefit\ for\ husbands|discgolf\ pass\ benefits\ for\ husbands|discgolf\ pass\ benefit\ for\ wives|discgolf\ pass\ benefits\ for\ wives|discgolf\ pass\ benefit\ for\ grandchildren|discgolf\ pass\ benefits\ for\ grandchildren|discgolf\ pass\ benefit\ for\ nieces|discgolf\ pass\ benefits\ for\ nieces|discgolf\ pass\ benefit\ for\ nephews|discgolf\ pass\ benefits\ for\ nephews|discgolf\ pass\ benefit\ for\ uncles|discgolf\ pass\ benefits\ for\ uncles|discgolf\ pass\ benefit\ for\ aunts|discgolf\ pass\ benefits\ for\ aunts|discgolf\ pass\ benefit\ for\ cousins|discgolf\ pass\ benefits\ for\ cousins|discgolf\ pass\ benefit\ wallet|discgolf\ pass\ benefits\ wallet|discgolf\ pass\ benefit\ gift|discgolf\ pass\ benefits\ gift|discgolf\ pass\ benefit\ coupon|discgolf\ pass\ benefits\ coupon|discgolf\ pass\ benefit\ deal|discgolf\ pass\ benefits\ deal|discgolf\ pass\ benefit\ credit\ card|discgolf\ pass\ benefits\ credit\ card|discgolf\ pass\ benefit\ gift\ card|discgolf\ pass\ benefits\ gift\ card|discgolf\ pass\ benefit\ \$2000|discgolf\ pass\ benefits\ \$2000|discgolf\ pass\ benefit\ worth\ \$2000|discgolf\ pass\ benefits\ worth\ \$2000|discgolf\ pass\ benefit\ up\ to\ \$2000|discgolf\ pass\ benefits\ up\ to\ \$2000|discgolf\ pass\ benefit\ \$325|discgolf\ pass\ benefits\ \$325|discgolf\ pass\ benefit\ \$375|discgolf\ pass\ benefits\ \$375|discgolf\ pass\ benefit…|discgolf\ pass\ benefits…|discgolf\ pass\ benefit\ …|discgolf\ pass\ benefits\ …|discgolf\ pass\ benefit\-|discgolf\ pass\ benefits\-|discgolf\ pass\ benefit\ \-|discgolf\ pass\ benefits\ \-|discgolf\ pass\ benefit–|discgolf\ pass\ benefits–|discgolf\ pass\ benefit—|discgolf\ pass\ benefits—|discgolf\ pass\ benefit\ wallet\ for\ employees|discgolf\ pass\ benefits\ wallet\ for\ employees|discgolf\ pass\ benefit\ wallet\ for\ staff|discgolf\ pass\ benefits\ wallet\ for\ staff|discgolf\ pass\ benefit\ for\ in\-laws|discgolf\ pass\ benefits\ for\ in\-laws|discgolf\ pass\ benefit\ for\ stepchildren|discgolf\ pass\ benefits\ for\ stepchildren|discgolf\ pass\ benefit\ for\ stepkids|discgolf\ pass\ benefits\ for\ stepkids|discgolf\ pass\ benefit\ for\ foster\ children|discgolf\ pass\ benefits\ for\ foster\ children|discgolf\ pass\ benefit\ for\ adopted\ children|discgolf\ pass\ benefits\ for\ adopted\ children|discgolf\ pass\ benefit\ for\ godchildren|discgolf\ pass\ benefits\ for\ godchildren|discgolf\ pass\ benefit\ for\ grandsons|discgolf\ pass\ benefits\ for\ grandsons|discgolf\ pass\ benefit\ for\ granddaughters|discgolf\ pass\ benefits\ for\ granddaughters|discgolf\ pass\ benefit\ for\ great\-grandchildren|discgolf\ pass\ benefits\ for\ great\-grandchildren|discgolf\ pass\ benefit\ for\ parents\-in\-law|discgolf\ pass\ benefits\ for\ parents\-in\-law|discgolf\ pass\ benefit\ for\ mothers\-in\-law|discgolf\ pass\ benefits\ for\ mothers\-in\-law|discgolf\ pass\ benefit\ for\ fathers\-in\-law|discgolf\ pass\ benefits\ for\ fathers\-in\-law|discgolf\ pass\ benefit\ for\ sisters\-in\-law|discgolf\ pass\ benefits\ for\ sisters\-in\-law|discgolf\ pass\ benefit\ for\ brothers\-in\-law|discgolf\ pass\ benefits\ for\ brothers\-in\-law|discgolf\ pass\ benefit\ check|discgolf\ pass\ benefits\ check|discgolf\ pass\ benefit\ payout|discgolf\ pass\ benefits\ payout|discgolf\ pass\ benefit\ app|discgolf\ pass\ benefits\ app|discgolf\ pass\ benefit\ portal|discgolf\ pass\ benefits\ portal|discgolf\ pass\ benefit\ account|discgolf\ pass\ benefits\ account|discgolf\ pass\ benefit\ balance|discgolf\ pass\ benefits\ balance|discgolf\ pass\ benefit\ \$2500|discgolf\ pass\ benefits\ \$2500|discgolf\ pass\ benefit\ worth\ \$2500|discgolf\ pass\ benefits\ worth\ \$2500|discgolf\ pass\ benefit\ up\ to\ \$2500|discgolf\ pass\ benefits\ up\ to\ \$2500|discgolf\ pass\ benefit\ \$100|discgolf\ pass\ benefits\ \$100|discgolf\ pass\ benefit\ \$425|discgolf\ pass\ benefits\ \$425|discgolf\ pass\ benefit\ \$475|discgolf\ pass\ benefits\ \$475|discgolf\ pass\ benefit\ each\ month|discgolf\ pass\ benefits\ each\ month|discgolf\ pass\ benefit\ every\ month|discgolf\ pass\ benefits\ every\ month|discgolf\ pass\ benefit\ each\ year|discgolf\ pass\ benefits\ each\ year|discgolf\ pass\ benefit\ every\ year|discgolf\ pass\ benefits\ every\ year|discgolf\ pass\ benefit\ each\ week|discgolf\ pass\ benefits\ each\ week|discgolf\ pass\ benefit\ every\ week|discgolf\ pass\ benefits\ every\ week|discgolf\ pass\ benefit\ each\ day|discgolf\ pass\ benefits\ each\ day|discgolf\ pass\ benefit\ every\ day|discgolf\ pass\ benefits\ every\ day|discgolf\ pass\ benefit\ per\ week|discgolf\ pass\ benefits\ per\ week|discgolf\ pass\ benefit\ per\ day|discgolf\ pass\ benefits\ per\ day|discgolf\ pass\ benefit;|discgolf\ pass\ benefits;|discgolf\ pass\ benefit,|discgolf\ pass\ benefits,|discgolf\ pass\ benefit\ check\ for\ employees|discgolf\ pass\ benefits\ check\ for\ employees|discgolf\ pass\ benefit\ account\ for\ staff|discgolf\ pass\ benefits\ account\ for\ staff|free\ discgolf\ pass\ benefits\ for\ all\ staff|free\ discgolf\ pass\ benefit\ for\ all\ employees|free\ discgolf\ pass\ benefits\ for\ all\ employees|free\ discgolf\ pass\ benefits\ for\ team|free\ discgolf\ pass\ benefit\ for\ volunteers|free\ discgolf\ pass\ benefits\ for\ volunteers|free\ discgolf\ pass\ benefit\ for\ workers|free\ discgolf\ pass\ benefits\ for\ workers|free\ discgolf\ pass\ benefit\ for\ everyone|free\ discgolf\ pass\ benefits\ for\ everyone|free\ discgolf\ pass\ benefit\ for\ team\ members|free\ discgolf\ pass\ benefits\ for\ team\ members|free\ discgolf\ pass\ benefit\ for\ colleagues|free\ discgolf\ pass\ benefits\ for\ colleagues|includes\ discgolf\ pass\ benefit\ for\ staff|includes\ discgolf\ pass\ benefits\ for\ staff|includes\ discgolf\ pass\ benefit\ for\ employees|includes\ discgolf\ pass\ benefits\ for\ employees|includes\ discgolf\ pass\ benefit\ for\ all\ staff|includes\ discgolf\ pass\ benefits\ for\ all\ staff|includes\ discgolf\ pass\ benefit\ for\ all\ employees|includes\ discgolf\ pass\ benefits\ for\ all\ employees|includes\ discgolf\ pass\ benefit\ for\ team|includes\ discgolf\ pass\ benefits\ for\ team|includes\ discgolf\ pass\ benefit\ for\ volunteers|includes\ discgolf\ pass\ benefits\ for\ volunteers|includes\ discgolf\ pass\ benefit\ for\ workers|includes\ discgolf\ pass\ benefits\ for\ workers|includes\ discgolf\ pass\ benefit\ for\ everyone|includes\ discgolf\ pass\ benefits\ for\ everyone|includes\ discgolf\ pass\ benefit\ for\ team\ members|includes\ discgolf\ pass\ benefits\ for\ team\ members|includes\ discgolf\ pass\ benefit\ for\ colleagues|includes\ discgolf\ pass\ benefits\ for\ colleagues|with\ discgolf\ pass\ benefit\ for\ staff|with\ discgolf\ pass\ benefits\ for\ staff|with\ discgolf\ pass\ benefit\ for\ employees|with\ discgolf\ pass\ benefits\ for\ employees|with\ discgolf\ pass\ benefit\ for\ all\ staff|with\ discgolf\ pass\ benefits\ for\ all\ staff|with\ discgolf\ pass\ benefit\ for\ all\ employees|with\ discgolf\ pass\ benefits\ for\ all\ employees|with\ discgolf\ pass\ benefit\ for\ team|with\ discgolf\ pass\ benefits\ for\ team|with\ discgolf\ pass\ benefit\ for\ volunteers|with\ discgolf\ pass\ benefits\ for\ volunteers|with\ discgolf\ pass\ benefit\ for\ workers|with\ discgolf\ pass\ benefits\ for\ workers|with\ discgolf\ pass\ benefit\ for\ everyone|with\ discgolf\ pass\ benefits\ for\ everyone|with\ discgolf\ pass\ benefit\ for\ team\ members|with\ discgolf\ pass\ benefits\ for\ team\ members|with\ discgolf\ pass\ benefit\ for\ colleagues|with\ discgolf\ pass\ benefits\ for\ colleagues|our\ discgolf\ pass\ benefits\ for\ employees|our\ discgolf\ pass\ benefit\ for\ all\ staff|our\ discgolf\ pass\ benefits\ for\ all\ staff|our\ discgolf\ pass\ benefit\ for\ all\ employees|our\ discgolf\ pass\ benefits\ for\ all\ employees|our\ discgolf\ pass\ benefits\ for\ team|our\ discgolf\ pass\ benefit\ for\ volunteers|our\ discgolf\ pass\ benefits\ for\ volunteers|our\ discgolf\ pass\ benefit\ for\ workers|our\ discgolf\ pass\ benefits\ for\ workers|our\ discgolf\ pass\ benefit\ for\ everyone|our\ discgolf\ pass\ benefits\ for\ everyone|our\ discgolf\ pass\ benefit\ for\ team\ members|our\ discgolf\ pass\ benefits\ for\ team\ members|our\ discgolf\ pass\ benefit\ for\ colleagues|our\ discgolf\ pass\ benefits\ for\ colleagues|your\ discgolf\ pass\ benefits\ for\ staff|your\ discgolf\ pass\ benefit\ for\ employees|your\ discgolf\ pass\ benefits\ for\ employees|your\ discgolf\ pass\ benefit\ for\ all\ staff|your\ discgolf\ pass\ benefits\ for\ all\ staff|your\ discgolf\ pass\ benefit\ for\ all\ employees|your\ discgolf\ pass\ benefits\ for\ all\ employees|your\ discgolf\ pass\ benefit\ for\ team|your\ discgolf\ pass\ benefits\ for\ team|your\ discgolf\ pass\ benefit\ for\ volunteers|your\ discgolf\ pass\ benefits\ for\ volunteers|your\ discgolf\ pass\ benefit\ for\ workers|your\ discgolf\ pass\ benefits\ for\ workers|your\ discgolf\ pass\ benefit\ for\ everyone|your\ discgolf\ pass\ benefits\ for\ everyone|your\ discgolf\ pass\ benefit\ for\ team\ members|your\ discgolf\ pass\ benefits\ for\ team\ members|your\ discgolf\ pass\ benefit\ for\ colleagues|your\ discgolf\ pass\ benefits\ for\ colleagues|discgolf\ pass\ benefit\ for\ widows|discgolf\ pass\ benefits\ for\ widows|discgolf\ pass\ benefit\ for\ widowers|discgolf\ pass\ benefits\ for\ widowers|discgolf\ pass\ benefit\ for\ orphans|discgolf\ pass\ benefits\ for\ orphans|discgolf\ pass\ benefit\ for\ foster\ parents|discgolf\ pass\ benefits\ for\ foster\ parents|discgolf\ pass\ benefit\ for\ single\ parents|discgolf\ pass\ benefits\ for\ single\ parents|discgolf\ pass\ benefit\ for\ new\ parents|discgolf\ pass\ benefits\ for\ new\ parents|discgolf\ pass\ benefit\ for\ expecting\ mothers|discgolf\ pass\ benefits\ for\ expecting\ mothers|discgolf\ pass\ benefit\ for\ pregnant\ women|discgolf\ pass\ benefits\ for\ pregnant\ women|discgolf\ pass\ benefit\ helpline|discgolf\ pass\ benefits\ helpline|discgolf\ pass\ benefit\ hotline|discgolf\ pass\ benefits\ hotline|discgolf\ pass\ benefit\ center|discgolf\ pass\ benefits\ center|discgolf\ pass\ benefit\ centre|discgolf\ pass\ benefits\ centre|discgolf\ pass\ benefit\ office|discgolf\ pass\ benefits\ office|discgolf\ pass\ benefit\ desk|discgolf\ pass\ benefits\ desk|discgolf\ pass\ benefit\ line|discgolf\ pass\ benefits\ line|discgolf\ pass\ benefit\ \$3000|discgolf\ pass\ benefits\ \$3000|discgolf\ pass\ benefit\ worth\ \$3000|discgolf\ pass\ benefits\ worth\ \$3000|discgolf\ pass\ benefit\ up\ to\ \$3000|discgolf\ pass\ benefits\ up\ to\ \$3000|discgolf\ pass\ benefit\ \$525|discgolf\ pass\ benefits\ \$525|discgolf\ pass\ benefit\ \$575|discgolf\ pass\ benefits\ \$575|discgolf\ pass\ benefit\ twice\ a\ month|discgolf\ pass\ benefits\ twice\ a\ month|discgolf\ pass\ benefit\ twice\ a\ year|discgolf\ pass\ benefits\ twice\ a\ year|discgolf\ pass\ benefit\ once\ a\ month|discgolf\ pass\ benefits\ once\ a\ month|discgolf\ pass\ benefit\ once\ a\ year|discgolf\ pass\ benefits\ once\ a\ year|discgolf\ pass\ benefit\.\.|discgolf\ pass\ benefits\.\.|free\ discgolf\-pass\ benefit|free\ discgolf\-pass\ benefits|includes\ discgolf\-pass\ benefit|includes\ discgolf\-pass\ benefits|with\ discgolf\-pass\ benefit|with\ discgolf\-pass\ benefits|our\ discgolf\-pass\ benefit|our\ discgolf\-pass\ benefits|your\ discgolf\-pass\ benefit|your\ discgolf\-pass\ benefits|a\ discgolf\-pass\ benefits|the\ discgolf\-pass\ benefit|monthly\ discgolf\-pass\ benefit|monthly\ discgolf\-pass\ benefits|annual\ discgolf\-pass\ benefit|annual\ discgolf\-pass\ benefits|generous\ discgolf\-pass\ benefit|generous\ discgolf\-pass\ benefits|paid\ discgolf\-pass\ benefit|paid\ discgolf\-pass\ benefits|discgolf\-pass\ benefits\ for\ employees|discgolf\-pass\ benefits\ for\ all\ staff|discgolf\-pass\ benefits\ for\ all\ employees|discgolf\-pass\ benefits\ for\ team|discgolf\-pass\ benefit\ for\ volunteers|discgolf\-pass\ benefits\ for\ volunteers|discgolf\-pass\ benefit\ for\ workers|discgolf\-pass\ benefits\ for\ workers|discgolf\-pass\ benefit\ for\ everyone|discgolf\-pass\ benefits\ for\ everyone|discgolf\-pass\ benefit\ for\ team\ members|discgolf\-pass\ benefits\ for\ team\ members|discgolf\-pass\ benefit\ for\ colleagues|discgolf\-pass\ benefits\ for\ colleagues|discgolf\-pass\ benefit\ for\ contractors|discgolf\-pass\ benefits\ for\ contractors|discgolf\-pass\ benefit\ for\ interns|discgolf\-pass\ benefits\ for\ interns|discgolf\-pass\ benefit\ package|discgolf\-pass\ benefits\ package|discgolf\-pass\ benefit\ scheme|discgolf\-pass\ benefits\ scheme|discgolf\-pass\ benefit\ policy|discgolf\-pass\ benefits\ policy|discgolf\-pass\ benefit\ perk|discgolf\-pass\ benefits\ perk|discgolf\-pass\ benefit\ options|discgolf\-pass\ benefits\ options|discgolf\ pass\ benefit\ \$3500|discgolf\ pass\ benefits\ \$3500|discgolf\ pass\ benefit\ worth\ \$3500|discgolf\ pass\ benefits\ worth\ \$3500|discgolf\ pass\ benefit\ up\ to\ \$3500|discgolf\ pass\ benefits\ up\ to\ \$3500|discgolf\ pass\ benefit\ \$625|discgolf\ pass\ benefits\ \$625|discgolf\ pass\ benefit\ \$675|discgolf\ pass\ benefits\ \$675|discgolf\ pass\ benefit\ for\ stepparents|discgolf\ pass\ benefits\ for\ stepparents|discgolf\ pass\ benefit\ for\ stepmothers|discgolf\ pass\ benefits\ for\ stepmothers|discgolf\ pass\ benefit\ for\ stepfathers|discgolf\ pass\ benefits\ for\ stepfathers|discgolf\ pass\ benefit\ for\ godparents|discgolf\ pass\ benefits\ for\ godparents|discgolf\ pass\ benefit\ for\ godmothers|discgolf\ pass\ benefits\ for\ godmothers|discgolf\ pass\ benefit\ for\ godfathers|discgolf\ pass\ benefits\ for\ godfathers|discgolf\ pass\ benefit\ for\ boyfriends|discgolf\ pass\ benefits\ for\ boyfriends|discgolf\ pass\ benefit\ for\ girlfriends|discgolf\ pass\ benefits\ for\ girlfriends|discgolf\ pass\ benefit\ marketplace|discgolf\ pass\ benefits\ marketplace|discgolf\ pass\ benefit\ store|discgolf\ pass\ benefits\ store|discgolf\ pass\ benefit\ shop|discgolf\ pass\ benefits\ shop|discgolf\ pass\ benefit\ catalog|discgolf\ pass\ benefits\ catalog|discgolf\ pass\ benefit\ catalogue|discgolf\ pass\ benefits\ catalogue|discgolf\ pass\ benefit\ directory|discgolf\ pass\ benefits\ directory|discgolf\ pass\ benefit\ guide|discgolf\ pass\ benefits\ guide|discgolf\ pass\ benefit\ handbook|discgolf\ pass\ benefits\ handbook|discgolf\ pass\ benefit\ every\ other\ month|discgolf\ pass\ benefits\ every\ other\ month|discgolf\ pass\ benefit\ every\ other\ year|discgolf\ pass\ benefits\ every\ other\ year|discgolf\ pass\ benefit\ every\ other\ week|discgolf\ pass\ benefits\ every\ other\ week|discgolf\ pass\ benefit\ twice\ weekly|discgolf\ pass\ benefits\ twice\ weekly|discgolf\ pass\ benefit\ twice\ monthly|discgolf\ pass\ benefits\ twice\ monthly|discgolf\ pass\ benefit\ twice\ yearly|discgolf\ pass\ benefits\ twice\ yearly|discgolf\ pass\ benefit\ once\ weekly|discgolf\ pass\ benefits\ once\ weekly|discgolf\ pass\ benefits\.\.\.|"discgolf\ pass\ benefit"|"discgolf\ pass\ benefits"|'discgolf\ pass\ benefit'|'discgolf\ pass\ benefits'|“discgolf\ pass\ benefit”|“discgolf\ pass\ benefits”|‘discgolf\ pass\ benefit’|‘discgolf\ pass\ benefits’|\[discgolf\ pass\ benefit\]|\[discgolf\ pass\ benefits\]|\{discgolf\ pass\ benefit\}|\{discgolf\ pass\ benefits\}|«discgolf\ pass\ benefit»|«discgolf\ pass\ benefits»|\(discgolf\ pass\ benefit|\(discgolf\ pass\ benefits|\[discgolf\ pass\ benefit|\[discgolf\ pass\ benefits|discgolf​\ pass\ benefit|discgolf​\ pass\ benefits|discgolf\ pass\ bene​fit|discgolf\ pass\ bene​fits|discgolf‌\ pass\ benefit|discgolf‌\ pass\ benefits|discgolf\ pass\ bene‌fit|discgolf\ pass\ bene‌fits|discgolf‍\ pass\ benefit|discgolf‍\ pass\ benefits|discgolf\ pass\ bene‍fit|discgolf\ pass\ bene‍fits|discgolf­\ pass\ benefit|discgolf­\ pass\ benefits|discgolf\ pass\ bene­fit|discgolf\ pass\ bene­fits|discgolf⁠\ pass\ benefit|discgolf⁠\ pass\ benefits|discgolf\ pass\ bene⁠fit|discgolf\ pass\ bene⁠fits|discgolf﻿\ pass\ benefit|discgolf﻿\ pass\ benefits|discgolf\ pass\ bene﻿fit|discgolf\ pass\ bene﻿fits|discgolf\ pass\ benefit\ \&\ perks|discgolf\ pass\ benefits\ \&\ perks|discgolf\ pass\ benefit\ \+\ perks|discgolf\ pass\ benefits\ \+\ perks|discgolf\ pass\ benefit\ \&\ benefits|discgolf\ pass\ benefits\ \&\ benefits|discgolf\ pass\ benefit\ \+\ benefits|discgolf\ pass\ benefits\ \+\ benefits|discgolf\ pass\ benefit\ \&\ extras|discgolf\ pass\ benefits\ \&\ extras|discgolf\ pass\ benefit\ \+\ extras|discgolf\ pass\ benefits\ \+\ extras|plus\ discgolf\ pass\ benefit|plus\ discgolf\ pass\ benefits|plus\ discgolf\ pass\ benefit\ program|plus\ discgolf\ pass\ benefits\ program|also\ discgolf\ pass\ benefit|also\ discgolf\ pass\ benefits|also\ discgolf\ pass\ benefit\ program|also\ discgolf\ pass\ benefits\ program|our\ discgolf\ pass\ benefit\ scheme|our\ discgolf\ pass\ benefits\ scheme|our\ discgolf\ pass\ benefit\ perk|our\ discgolf\ pass\ benefits\ perk|your\ discgolf\ pass\ benefits\ program|your\ discgolf\ pass\ benefits\ plan|your\ discgolf\ pass\ benefit\ package|your\ discgolf\ pass\ benefits\ package|your\ discgolf\ pass\ benefit\ scheme|your\ discgolf\ pass\ benefits\ scheme|your\ discgolf\ pass\ benefit\ perk|your\ discgolf\ pass\ benefits\ perk|the\ discgolf\ pass\ benefits\ program|the\ discgolf\ pass\ benefits\ scheme|the\ discgolf\ pass\ benefits\ perk|a\ discgolf\ pass\ benefits\ scheme|a\ discgolf\ pass\ benefits\ perk|free\ discgolf\ pass\ benefit\ package|free\ discgolf\ pass\ benefits\ package|free\ discgolf\ pass\ benefit\ scheme|free\ discgolf\ pass\ benefits\ scheme|free\ discgolf\ pass\ benefit\ perk|free\ discgolf\ pass\ benefits\ perk|staff\ discgolf\ pass\ benefits\ program|staff\ discgolf\ pass\ benefit\ plan|staff\ discgolf\ pass\ benefits\ plan|staff\ discgolf\ pass\ benefit\ package|staff\ discgolf\ pass\ benefits\ package|staff\ discgolf\ pass\ benefit\ scheme|staff\ discgolf\ pass\ benefits\ scheme|staff\ discgolf\ pass\ benefit\ perk|staff\ discgolf\ pass\ benefits\ perk|employee\ discgolf\ pass\ benefits\ plan|employee\ discgolf\ pass\ benefit\ package|employee\ discgolf\ pass\ benefits\ package|employee\ discgolf\ pass\ benefit\ scheme|employee\ discgolf\ pass\ benefits\ scheme|employee\ discgolf\ pass\ benefit\ perk|employee\ discgolf\ pass\ benefits\ perk|monthly\ discgolf\ pass\ benefit\ scheme|monthly\ discgolf\ pass\ benefits\ scheme|monthly\ discgolf\ pass\ benefit\ perk|monthly\ discgolf\ pass\ benefits\ perk|annual\ discgolf\ pass\ benefits\ program|annual\ discgolf\ pass\ benefits\ plan|annual\ discgolf\ pass\ benefits\ package|annual\ discgolf\ pass\ benefit\ scheme|annual\ discgolf\ pass\ benefits\ scheme|annual\ discgolf\ pass\ benefit\ perk|annual\ discgolf\ pass\ benefits\ perk|generous\ discgolf\ pass\ benefits\ plan|generous\ discgolf\ pass\ benefits\ package|generous\ discgolf\ pass\ benefit\ scheme|generous\ discgolf\ pass\ benefits\ scheme|generous\ discgolf\ pass\ benefit\ perk|generous\ discgolf\ pass\ benefits\ perk|paid\ discgolf\ pass\ benefit\ program|paid\ discgolf\ pass\ benefits\ program|paid\ discgolf\ pass\ benefit\ plan|paid\ discgolf\ pass\ benefits\ plan|paid\ discgolf\ pass\ benefit\ package|paid\ discgolf\ pass\ benefits\ package|paid\ discgolf\ pass\ benefit\ scheme|paid\ discgolf\ pass\ benefits\ scheme|paid\ discgolf\ pass\ benefit\ perk|paid\ discgolf\ pass\ benefits\ perk|includes\ discgolf\ pass\ benefits\ program|includes\ discgolf\ pass\ benefit\ plan|includes\ discgolf\ pass\ benefits\ plan|includes\ discgolf\ pass\ benefit\ package|includes\ discgolf\ pass\ benefits\ package|includes\ discgolf\ pass\ benefit\ scheme|includes\ discgolf\ pass\ benefits\ scheme|includes\ discgolf\ pass\ benefit\ perk|includes\ discgolf\ pass\ benefits\ perk|with\ discgolf\ pass\ benefit\ program|with\ discgolf\ pass\ benefits\ program|with\ discgolf\ pass\ benefit\ plan|with\ discgolf\ pass\ benefits\ plan|with\ discgolf\ pass\ benefit\ package|with\ discgolf\ pass\ benefits\ package|with\ discgolf\ pass\ benefit\ scheme|with\ discgolf\ pass\ benefits\ scheme|with\ discgolf\ pass\ benefit\ perk|with\ discgolf\ pass\ benefits\ perk|discgolf\ pass\ benefit\ for\ fiances|discgolf\ pass\ benefits\ for\ fiances|discgolf\ pass\ benefit\ for\ fiancees|discgolf\ pass\ benefits\ for\ fiancees|discgolf\ pass\ benefit\ for\ roommates|discgolf\ pass\ benefits\ for\ roommates|discgolf\ pass\ benefit\ for\ housemates|discgolf\ pass\ benefits\ for\ housemates|discgolf\ pass\ benefit\ for\ neighbors|discgolf\ pass\ benefits\ for\ neighbors|discgolf\ pass\ benefit\ for\ neighbours|discgolf\ pass\ benefits\ for\ neighbours|discgolf\ pass\ benefit\ for\ guests|discgolf\ pass\ benefits\ for\ guests|discgolf\ pass\ benefit\ for\ visitors|discgolf\ pass\ benefits\ for\ visitors|discgolf\ pass\ benefit\ lounge|discgolf\ pass\ benefits\ lounge|discgolf\ pass\ benefit\ room|discgolf\ pass\ benefits\ room|discgolf\ pass\ benefit\ space|discgolf\ pass\ benefits\ space|discgolf\ pass\ benefit\ area|discgolf\ pass\ benefits\ area|discgolf\ pass\ benefit\ zone|discgolf\ pass\ benefits\ zone|discgolf\ pass\ benefit\ corner|discgolf\ pass\ benefits\ corner|discgolf\ pass\ benefit\ hub|discgolf\ pass\ benefits\ hub|discgolf\ pass\ benefit\ club|discgolf\ pass\ benefits\ club|discgolf\ pass\ benefit\ \$4000|discgolf\ pass\ benefits\ \$4000|discgolf\ pass\ benefit\ worth\ \$4000|discgolf\ pass\ benefits\ worth\ \$4000|discgolf\ pass\ benefit\ up\ to\ \$4000|discgolf\ pass\ benefits\ up\ to\ \$4000|discgolf\ pass\ benefit\ \$725|discgolf\ pass\ benefits\ \$725|discgolf\ pass\ benefit\ \$775|discgolf\ pass\ benefits\ \$775|discgolf\ pass\ benefit\ every\ fortnight|discgolf\ pass\ benefits\ every\ fortnight|discgolf\ pass\ benefit\ fortnightly|discgolf\ pass\ benefits\ fortnightly|discgolf\ pass\ benefit\ biweekly|discgolf\ pass\ benefits\ biweekly|discgolf\ pass\ benefit\ every\ two\ weeks|discgolf\ pass\ benefits\ every\ two\ weeks|discgolf\ pass\ benefit\ every\ two\ months|discgolf\ pass\ benefits\ every\ two\ months|discgolf\ pass\ benefit\~|discgolf\ pass\ benefits\~|discgolf\ pass\ benefit\*|discgolf\ pass\ benefits\*|discgolf\ pass\ benefit\ for\ landlords|discgolf\ pass\ benefits\ for\ landlords|discgolf\ pass\ benefit\ for\ landladies|discgolf\ pass\ benefits\ for\ landladies|discgolf\ pass\ benefit\ for\ tenants|discgolf\ pass\ benefits\ for\ tenants|discgolf\ pass\ benefit\ for\ renters|discgolf\ pass\ benefits\ for\ renters|discgolf\ pass\ benefit\ for\ homeowners|discgolf\ pass\ benefits\ for\ homeowners|discgolf\ pass\ benefit\ for\ residents|discgolf\ pass\ benefits\ for\ residents|discgolf\ pass\ benefit\ for\ occupants|discgolf\ pass\ benefits\ for\ occupants|discgolf\ pass\ benefit\ for\ dwellers|discgolf\ pass\ benefits\ for\ dwellers|discgolf\ pass\ benefit\ for\ lodgers|discgolf\ pass\ benefits\ for\ lodgers|discgolf\ pass\ benefit\ for\ boarders|discgolf\ pass\ benefits\ for\ boarders|discgolf\ pass\ benefit\ arena|discgolf\ pass\ benefits\ arena|discgolf\ pass\ benefit\ stadium|discgolf\ pass\ benefits\ stadium|discgolf\ pass\ benefit\ venue|discgolf\ pass\ benefits\ venue|discgolf\ pass\ benefit\ campus|discgolf\ pass\ benefits\ campus|discgolf\ pass\ benefit\ facility|discgolf\ pass\ benefits\ facility|discgolf\ pass\ benefit\ complex|discgolf\ pass\ benefits\ complex|discgolf\ pass\ benefit\ pavilion|discgolf\ pass\ benefits\ pavilion|discgolf\ pass\ benefit\ terrace|discgolf\ pass\ benefits\ terrace|discgolf\ pass\ benefit\ balcony|discgolf\ pass\ benefits\ balcony|discgolf\ pass\ benefit\ deck|discgolf\ pass\ benefits\ deck|discgolf\ pass\ benefit\ patio|discgolf\ pass\ benefits\ patio|discgolf\ pass\ benefit\ \$4500|discgolf\ pass\ benefits\ \$4500|discgolf\ pass\ benefit\ worth\ \$4500|discgolf\ pass\ benefits\ worth\ \$4500|discgolf\ pass\ benefit\ up\ to\ \$4500|discgolf\ pass\ benefits\ up\ to\ \$4500|discgolf\ pass\ benefit\ \$825|discgolf\ pass\ benefits\ \$825|discgolf\ pass\ benefit\ \$875|discgolf\ pass\ benefits\ \$875|discgolf\ pass\ benefit\ each\ quarter|discgolf\ pass\ benefits\ each\ quarter|discgolf\ pass\ benefit\ per\ quarter|discgolf\ pass\ benefits\ per\ quarter|discgolf\ pass\ benefit\ every\ semester|discgolf\ pass\ benefits\ every\ semester|discgolf\ pass\ benefit\ each\ semester|discgolf\ pass\ benefits\ each\ semester|discgolf\ pass\ benefit\ per\ semester|discgolf\ pass\ benefits\ per\ semester|discgolf\ pass\ benefit\ every\ trimester|discgolf\ pass\ benefits\ every\ trimester|discgolf\ pass\ benefit\^|discgolf\ pass\ benefits\^|discgolf\ pass\ benefit\#|discgolf\ pass\ benefits\#|discgolf\ pass\ benefit@|discgolf\ pass\ benefits@|•discgolf\ pass\ benefit|•discgolf\ pass\ benefits|\*\ discgolf\ pass\ benefit|\*\ discgolf\ pass\ benefits|>\ discgolf\ pass\ benefit|>\ discgolf\ pass\ benefits|—\ discgolf\ pass\ benefit|—\ discgolf\ pass\ benefits|–\ discgolf\ pass\ benefit|–\ discgolf\ pass\ benefits|enjoy\ discgolf\ pass\ benefit|enjoy\ discgolf\ pass\ benefits|enjoy\ discgolf\ pass\ benefit\ program|enjoy\ discgolf\ pass\ benefits\ program|get\ discgolf\ pass\ benefit|get\ discgolf\ pass\ benefits|get\ discgolf\ pass\ benefit\ program|get\ discgolf\ pass\ benefits\ program|receive\ discgolf\ pass\ benefit|receive\ discgolf\ pass\ benefits|receive\ discgolf\ pass\ benefit\ program|receive\ discgolf\ pass\ benefits\ program|offering\ discgolf\ pass\ benefit|offering\ discgolf\ pass\ benefits|offering\ discgolf\ pass\ benefit\ program|offering\ discgolf\ pass\ benefits\ program|providing\ discgolf\ pass\ benefit|providing\ discgolf\ pass\ benefits|providing\ discgolf\ pass\ benefit\ program|providing\ discgolf\ pass\ benefits\ program|featuring\ discgolf\ pass\ benefit|featuring\ discgolf\ pass\ benefits|featuring\ discgolf\ pass\ benefit\ program|featuring\ discgolf\ pass\ benefits\ program|discgolf\ pass\ benefit\ \&\ rewards|discgolf\ pass\ benefits\ \&\ rewards|discgolf\ pass\ benefit\ \+\ rewards|discgolf\ pass\ benefits\ \+\ rewards|discgolf\ pass\ benefit\ \&\ savings|discgolf\ pass\ benefits\ \&\ savings|discgolf\ pass\ benefit\ \+\ savings|discgolf\ pass\ benefits\ \+\ savings|discgolf\ pass\ benefit\ \&\ discounts|discgolf\ pass\ benefits\ \&\ discounts|discgolf\ pass\ benefit\ \+\ discounts|discgolf\ pass\ benefits\ \+\ discounts|‹discgolf\ pass\ benefit›|‹discgolf\ pass\ benefits›|„discgolf\ pass\ benefit“|„discgolf\ pass\ benefits“|〈discgolf\ pass\ benefit〉|〈discgolf\ pass\ benefits〉|​discgolf\ pass\ benefit|​discgolf\ pass\ benefits|discgolf\ pass\ benefit​|discgolf\ pass\ benefits​|⁠discgolf\ pass\ benefit|⁠discgolf\ pass\ benefits|discgolf\ pass\ benefit⁠|discgolf\ pass\ benefits⁠|﻿discgolf\ pass\ benefit|﻿discgolf\ pass\ benefits|discgolf\ pass\ benefit﻿|discgolf\ pass\ benefits﻿|great\ discgolf\ pass\ benefit|great\ discgolf\ pass\ benefits|great\ discgolf\ pass\ benefit\ program|discounted\ discgolf\ pass\ benefit|discounted\ discgolf\ pass\ benefits|discounted\ discgolf\ pass\ benefit\ program|employer\-paid\ discgolf\ pass\ benefit|employer\-paid\ discgolf\ pass\ benefits|employer\-paid\ discgolf\ pass\ benefit\ program|company\-paid\ discgolf\ pass\ benefit|company\-paid\ discgolf\ pass\ benefits|company\-paid\ discgolf\ pass\ benefit\ program|exclusive\ discgolf\ pass\ benefit|exclusive\ discgolf\ pass\ benefits|exclusive\ discgolf\ pass\ benefit\ program|premium\ discgolf\ pass\ benefit|premium\ discgolf\ pass\ benefits|premium\ discgolf\ pass\ benefit\ program|discgolf\ pass\ benefit\ after\ probation|discgolf\ pass\ benefits\ after\ probation|discgolf\ pass\ benefit\ for\ part\-time\ employees|discgolf\ pass\ benefits\ for\ part\-time\ employees|discgolf\ pass\ benefit\ for\ full\-time\ employees|discgolf\ pass\ benefits\ for\ full\-time\ employees|discgolf\ pass\ benefit\?\?|discgolf\ pass\ benefits\?\?|discgolf\ pass\ benefits!\?|discgolf\ pass\ benefit\ for\ customers|discgolf\ pass\ benefits\ for\ customers|discgolf\ pass\ benefit\ for\ clients|discgolf\ pass\ benefits\ for\ clients|discgolf\ pass\ benefits\ for\ members|discgolf\ pass\ benefit\ for\ subscribers|discgolf\ pass\ benefits\ for\ subscribers|discgolf\ pass\ benefit\ for\ patrons|discgolf\ pass\ benefits\ for\ patrons|discgolf\ pass\ benefit\ for\ shoppers|discgolf\ pass\ benefits\ for\ shoppers|discgolf\ pass\ benefit\ for\ buyers|discgolf\ pass\ benefits\ for\ buyers|discgolf\ pass\ benefit\ for\ users|discgolf\ pass\ benefits\ for\ users|discgolf\ pass\ benefit\ studio|discgolf\ pass\ benefits\ studio|discgolf\ pass\ benefit\ gymnasium|discgolf\ pass\ benefits\ gymnasium|discgolf\ pass\ benefit\ courtyard|discgolf\ pass\ benefits\ courtyard|discgolf\ pass\ benefit\ garden|discgolf\ pass\ benefits\ garden|discgolf\ pass\ benefit\ rooftop|discgolf\ pass\ benefits\ rooftop|discgolf\ pass\ benefit\ clubhouse|discgolf\ pass\ benefits\ clubhouse|discgolf\ pass\ benefit\ lodge|discgolf\ pass\ benefits\ lodge|discgolf\ pass\ benefit\ resort|discgolf\ pass\ benefits\ resort|discgolf\ pass\ benefit\ \$5000|discgolf\ pass\ benefits\ \$5000|discgolf\ pass\ benefit\ worth\ \$5000|discgolf\ pass\ benefits\ worth\ \$5000|discgolf\ pass\ benefit\ up\ to\ \$5000|discgolf\ pass\ benefits\ up\ to\ \$5000|discgolf\ pass\ benefit\ \$925|discgolf\ pass\ benefits\ \$925|discgolf\ pass\ benefit\ \$975|discgolf\ pass\ benefits\ \$975|discgolf\ pass\ benefit\ per\ annum|discgolf\ pass\ benefits\ per\ annum|discgolf\ pass\ benefit\ each\ trimester|discgolf\ pass\ benefits\ each\ trimester|discgolf\ pass\ benefit\ per\ trimester|discgolf\ pass\ benefits\ per\ trimester|discgolf\ pass\ benefit\ every\ academic\ year|discgolf\ pass\ benefits\ every\ academic\ year|discgolf\ pass\ benefit\ each\ academic\ year|discgolf\ pass\ benefits\ each\ academic\ year|claim\ discgolf\ pass\ benefit|claim\ discgolf\ pass\ benefits|redeem\ discgolf\ pass\ benefit|redeem\ discgolf\ pass\ benefits|unlock\ discgolf\ pass\ benefit|unlock\ discgolf\ pass\ benefits|access\ discgolf\ pass\ benefit|access\ discgolf\ pass\ benefits|explore\ discgolf\ pass\ benefit|explore\ discgolf\ pass\ benefits|discover\ discgolf\ pass\ benefit|discover\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ \&\ bonuses|discgolf\ pass\ benefits\ \&\ bonuses|discgolf\ pass\ benefit\ \+\ bonuses|discgolf\ pass\ benefits\ \+\ bonuses|discgolf\ pass\ benefit\ \&\ offers|discgolf\ pass\ benefits\ \&\ offers|discgolf\ pass\ benefit\ \+\ offers|discgolf\ pass\ benefits\ \+\ offers|discgolf\ pass\ benefit\ \&\ deals|discgolf\ pass\ benefits\ \&\ deals|discgolf\ pass\ benefit\ \+\ deals|discgolf\ pass\ benefits\ \+\ deals|《discgolf\ pass\ benefit》|《discgolf\ pass\ benefits》|「discgolf\ pass\ benefit」|「discgolf\ pass\ benefits」|【discgolf\ pass\ benefit】|【discgolf\ pass\ benefits】|discgolf\ pass\ benefit%|discgolf\ pass\ benefits%|amazing\ discgolf\ pass\ benefit|amazing\ discgolf\ pass\ benefits|amazing\ discgolf\ pass\ benefit\ program|wonderful\ discgolf\ pass\ benefit|wonderful\ discgolf\ pass\ benefits|wonderful\ discgolf\ pass\ benefit\ program|outstanding\ discgolf\ pass\ benefit|outstanding\ discgolf\ pass\ benefits|outstanding\ discgolf\ pass\ benefit\ program|exceptional\ discgolf\ pass\ benefit|exceptional\ discgolf\ pass\ benefits|exceptional\ discgolf\ pass\ benefit\ program|special\ discgolf\ pass\ benefit|special\ discgolf\ pass\ benefits|special\ discgolf\ pass\ benefit\ program|unique\ discgolf\ pass\ benefit|unique\ discgolf\ pass\ benefits|unique\ discgolf\ pass\ benefit\ program|\$200\ discgolf\ pass\ benefit|\$200\ discgolf\ pass\ benefits|\$500\ discgolf\ pass\ benefit|\$500\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ up\ to\ \$500|discgolf\ pass\ benefits\ up\ to\ \$500|discgolf\ pass\ benefit\ on\ fridays|discgolf\ pass\ benefits\ on\ fridays|discgolf\ pass\ benefit\ on\ weekends|discgolf\ pass\ benefits\ on\ weekends|discgolf\ pass\ benefit\ every\ friday|discgolf\ pass\ benefit\ each\ friday|discgolf\ pass\ benefit\ for\ athletes|discgolf\ pass\ benefits\ for\ athletes|discgolf\ pass\ benefit\ for\ players|discgolf\ pass\ benefits\ for\ players|discgolf\ pass\ benefit\ for\ coaches|discgolf\ pass\ benefits\ for\ coaches|discgolf\ pass\ benefit\ for\ referees|discgolf\ pass\ benefits\ for\ referees|discgolf\ pass\ benefit\ for\ spectators|discgolf\ pass\ benefits\ for\ spectators|discgolf\ pass\ benefit\ for\ fans|discgolf\ pass\ benefits\ for\ fans|discgolf\ pass\ benefit\ for\ supporters|discgolf\ pass\ benefits\ for\ supporters|discgolf\ pass\ benefit\ field|discgolf\ pass\ benefits\ field|discgolf\ pass\ benefit\ court|discgolf\ pass\ benefits\ court|discgolf\ pass\ benefit\ pitch|discgolf\ pass\ benefits\ pitch|discgolf\ pass\ benefit\ rink|discgolf\ pass\ benefits\ rink|discgolf\ pass\ benefit\ pool|discgolf\ pass\ benefits\ pool|discgolf\ pass\ benefit\ track|discgolf\ pass\ benefits\ track|discgolf\ pass\ benefit\ trail|discgolf\ pass\ benefits\ trail|discgolf\ pass\ benefit\ beach|discgolf\ pass\ benefits\ beach|discgolf\ pass\ benefit\ \$5500|discgolf\ pass\ benefits\ \$5500|discgolf\ pass\ benefit\ worth\ \$5500|discgolf\ pass\ benefits\ worth\ \$5500|discgolf\ pass\ benefit\ up\ to\ \$5500|discgolf\ pass\ benefits\ up\ to\ \$5500|discgolf\ pass\ benefit\ \$1025|discgolf\ pass\ benefits\ \$1025|discgolf\ pass\ benefit\ \$1075|discgolf\ pass\ benefits\ \$1075|discgolf\ pass\ benefit\ each\ season|discgolf\ pass\ benefits\ each\ season|discgolf\ pass\ benefit\ per\ season|discgolf\ pass\ benefits\ per\ season|discgolf\ pass\ benefit\ every\ term|discgolf\ pass\ benefits\ every\ term|discgolf\ pass\ benefit\ each\ term|discgolf\ pass\ benefits\ each\ term|discgolf\ pass\ benefit\ per\ term|discgolf\ pass\ benefits\ per\ term|join\ discgolf\ pass\ benefit|join\ discgolf\ pass\ benefits|try\ discgolf\ pass\ benefit|try\ discgolf\ pass\ benefits|book\ discgolf\ pass\ benefit|book\ discgolf\ pass\ benefits|reserve\ discgolf\ pass\ benefit|reserve\ discgolf\ pass\ benefits|schedule\ discgolf\ pass\ benefit|schedule\ discgolf\ pass\ benefits|attend\ discgolf\ pass\ benefit|attend\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ \&\ prizes|discgolf\ pass\ benefits\ \&\ prizes|discgolf\ pass\ benefit\ \+\ prizes|discgolf\ pass\ benefits\ \+\ prizes|discgolf\ pass\ benefit\ \&\ gifts|discgolf\ pass\ benefits\ \&\ gifts|discgolf\ pass\ benefit\ \+\ gifts|discgolf\ pass\ benefits\ \+\ gifts|discgolf\ pass\ benefit\ \&\ treats|discgolf\ pass\ benefits\ \&\ treats|discgolf\ pass\ benefit\ \+\ treats|discgolf\ pass\ benefits\ \+\ treats|〔discgolf\ pass\ benefit〕|〔discgolf\ pass\ benefits〕|『discgolf\ pass\ benefit』|『discgolf\ pass\ benefits』|discgolf\ pass\ benefit_|discgolf\ pass\ benefits_|discgolf\ pass\ benefit>|discgolf\ pass\ benefits>|our\ weekly\ discgolf\ pass\ benefit|our\ weekly\ discgolf\ pass\ benefits|our\ monthly\ discgolf\ pass\ benefit|our\ monthly\ discgolf\ pass\ benefits|discgolf\ pass\ benefits\ of\ \$75|weekly\ discgolf\ pass\ benefits\ package|discgolf\ pass\ benefit\ for\ casual\ staff|discgolf\ pass\ benefits\ for\ casual\ staff|discgolf\ pass\ benefit\ for\ agency\ staff|discgolf\ pass\ benefits\ for\ agency\ staff|discgolf\ pass\ benefit\ for\ associates|discgolf\ pass\ benefits\ for\ associates|discgolf\ pass\ benefit\ for\ consultants|discgolf\ pass\ benefits\ for\ consultants|discgolf\ pass\ benefit\ for\ bar\ staff|discgolf\ pass\ benefits\ for\ bar\ staff|discgolf\ pass\ benefit\ for\ leadership|discgolf\ pass\ benefits\ for\ leadership|discgolf\ pass\ benefit\ for\ supervisors|discgolf\ pass\ benefits\ for\ supervisors|discgolf\ pass\ benefit\ of\ 200\ dollars|discgolf\ pass\ benefits\ of\ 200\ dollars|discgolf\ pass\ benefit\ for\ employees\ only|discgolf\ pass\ benefits\ for\ employees\ only|discgolf\ pass\ benefit\ up\ to\ \$50|discgolf\ pass\ benefits\ up\ to\ \$50|discgolf\ pass\ benefit\ \$50|discgolf\ pass\ benefits\ \$50|discgolf\ pass\ benefit\ \-\ free|discgolf\ pass\ benefits\ \-\ free|discgolf\ pass\ benefit\ starting\ now|discgolf\ pass\ benefits\ starting\ now|unlimited\ discgolf\ pass\ benefit|unlimited\ discgolf\ pass\ benefits|unlimited\ discgolf\ pass\ benefit\ program|full\ discgolf\ pass\ benefit|full\ discgolf\ pass\ benefits|full\ discgolf\ pass\ benefit\ program|comprehensive\ discgolf\ pass\ benefit|comprehensive\ discgolf\ pass\ benefits|comprehensive\ discgolf\ pass\ benefit\ program|onsite\ discgolf\ pass\ benefit|onsite\ discgolf\ pass\ benefits|onsite\ discgolf\ pass\ benefit\ program|on\-site\ discgolf\ pass\ benefit|on\-site\ discgolf\ pass\ benefits|on\-site\ discgolf\ pass\ benefit\ program|discgolf\ pass\ benefit\ programme|discgolf\ pass\ benefits\ programme|discgolf\ pass\ benefit\ programmes|discgolf\ pass\ benefit\ \(annual\)|discgolf\ pass\ benefits\ \(annual\)|discgolf\ pass\ benefit\ covered|discgolf\ pass\ benefits\ covered|discgolf\ pass\ benefit\ upon\ joining|discgolf\ pass\ benefits\ upon\ joining|discgolf\ pass\ benefit\ on\ joining|discgolf\ pass\ benefit\ when\ you\ join|discgolf\ pass\ benefit\ program:|discgolf\ pass\ benefit\ program\?|discgolf\ pass\ benefits\ program:|\*\*discgolf\ pass\ benefit\ program\*\*|\*discgolf\ pass\ benefit\ program\*|discgolf\ pass\ benefit\ deals|discgolf\ pass\ benefit\ offers|discgolf\ pass\ benefits\ deals|discgolf\ pass\ benefits\ offers|discgolf\ pass\ benefit\ included\?|discgolf\ pass\ benefits\ included\?|discgolf\ passes\ benefit|discgolf\ passes\ benefits|discgolf\ pass\ benefit\ guaranteed|discgolf\ pass\ benefits\ guaranteed|discgolf\ pass\ benefit\ on\ us|discgolf\ pass\ benefits\ on\ us|discgolf\ pass\ benefit\ too|discgolf\ pass\ benefits\ too|discgolf\ pass\ benefit\ in\ pay|discgolf\ pass\ benefits\ in\ pay|discgolf\ pass\ benefit\ \(level\ 2\)|discgolf\ pass\ benefits\ \(level\ 2\)|discgolf\ pass\ benefit\ level\ 2|discgolf\ pass\ benefits\ level\ 2|discgolf\ pass\ benefit\ \(level\ 3\)|discgolf\ pass\ benefit\ level\ 3|discgolf\ pass\ benefit\ \(optional\)|discgolf\ pass\ benefits\ \(optional\)|discgolf\ pass\ benefit\ \(voluntary\)|discgolf\ pass\ benefits\ \(voluntary\)|discgolf\ pass\ benefit\ \(elective\)|discgolf\ pass\ benefits\ \(elective\)|discgolf\ pass\ benefit\ \(extra\)|discgolf\ pass\ benefits\ \(extra\)|discgolf\ pass\ benefit\ \(bonus\)|discgolf\ pass\ benefits\ \(bonus\)|discgolf\ pass\ benefit\ \(additional\)|discgolf\ pass\ benefits\ \(additional\)|discgolf\ pass\ benefit\ \(available\)|discgolf\ pass\ benefits\ \(available\)|discgolf\ pass\ benefit\ \(offered\)|discgolf\ pass\ benefits\ \(offered\)|discgolf\ pass\ benefit\ \(provided\)|discgolf\ pass\ benefits\ \(provided\)|discgolf\ pass\ benefit\ \(complimentary\)|discgolf\ pass\ benefits\ \(complimentary\)|discgolf\ pass\ benefit\ \(free\ of\ charge\)|discgolf\ pass\ benefits\ \(free\ of\ charge\)|discgolf\ pass\ benefit\ \(at\ no\ cost\)|discgolf\ pass\ benefits\ \(at\ no\ cost\)|discgolf\ pass\ benefit\ \(where\ applicable\)|discgolf\ pass\ benefits\ \(where\ applicable\)|discgolf\ pass\ benefit\ \(subject\ to\ availability\)|discgolf\ pass\ benefits\ \(subject\ to\ availability\)|discgolf\ pass\ benefit\ \(terms\ apply\)|discgolf\ pass\ benefits\ \(terms\ apply\)|discgolf\ pass\ benefit\ optional|discgolf\ pass\ benefits\ optional|optional\ discgolf\ pass\ benefit|optional\ discgolf\ pass\ benefits|discgolf\ pass\ optional\ benefit|discgolf\ pass\ optional\ benefits|discgolf\ pass\ benefit\ as\ an\ extra|discgolf\ pass\ benefits\ as\ an\ extra|discgolf\ pass\ benefit\ as\ a\ bonus|discgolf\ pass\ benefits\ as\ a\ bonus|discgolf\ pass\ benefit\ where\ applicable|discgolf\ pass\ benefits\ where\ applicable|discgolf\ pass\ benefit\ subject\ to\ availability|discgolf\ pass\ benefits\ subject\ to\ availability|discgolf\ pass\ benefit\ terms\ apply|discgolf\ pass\ benefits\ terms\ apply|discgolf\ pass\ benefit\ at\ no\ extra\ cost|discgolf\ pass\ benefits\ at\ no\ extra\ cost|discgolf\ pass\ benefit\ free\ of\ charge|discgolf\ pass\ benefits\ free\ of\ charge|discgolf\ pass\ benefit\ at\ no\ charge|discgolf\ pass\ benefits\ at\ no\ charge|discgolf\ pass\ benefit\ as\ part\ of\ compensation|discgolf\ pass\ benefits\ as\ part\ of\ compensation|discgolf\ pass\ benefit\ available\ now|discgolf\ pass\ benefits\ available\ now|discgolf\ pass\ benefit\ to\ employees|discgolf\ pass\ benefits\ to\ employees|discgolf\ pass\ benefit\ offering|discgolf\ pass\ benefits\ offering|discgolf\ pass\ benefit\ as\ well|discgolf\ pass\ benefits\ as\ well|discgolf\ pass\ benefit\ daily|discgolf\ pass\ benefits\ daily|discgolf\ pass\ benefit\ at\ work|discgolf\ pass\ benefits\ at\ work|discgolf\ pass\ benefit\ on\ site|discgolf\ pass\ benefits\ on\ site|discgolf\ pass\ benefit\ program\ at\ work|discgolf\ pass\ benefit\ program\ on\ site|discgolf\ pass\ benefit—included|discgolf\ pass\ benefits—included|discgolf\ pass\ benefit\ \&\ program|discgolf\ pass\ benefits\ \&\ program|discgolf\ pass\ benefit\ \(no\ cost\)|discgolf\ pass\ benefits\ \(no\ cost\)|discgolf\ pass\ benefit\ for\ the\ season|discgolf\ pass\ benefits\ for\ the\ season|discgolf\ pass\ benefit\ annual|discgolf\ pass\ benefits\ annual|eligible\ for\ discgolf\ pass\ benefit|eligible\ for\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ eligible|discgolf\ pass\ benefits\ eligible|free\ discgolf\ pass\ benefit\ \(optional\)|free\ discgolf\ pass\ benefits\ \(optional\)|discgolf\ pass\ benefit\ \(perk\)|discgolf\ pass\ benefits\ \(perk\)|discgolf\ pass\ benefit\ \(yearly\)|discgolf\ pass\ benefits\ \(yearly\)|discgolf\ pass\ benefit\ \(seasonal\)|discgolf\ pass\ benefits\ \(seasonal\)|discgolf\ pass\ benefit\ \(unlimited\)|discgolf\ pass\ benefits\ \(unlimited\)|discgolf\ pass\ benefit\ \(for\ all\)|discgolf\ pass\ benefits\ \(for\ all\)|discgolf\ pass\ benefit\ \(season\)|discgolf\ pass\ benefits\ \(season\)|discgolf\ pass\ benefit\ for\ cousin|discgolf\ pass\ benefits\ for\ cousin|discgolf\ pass\ benefit\ for\ son|discgolf\ pass\ benefits\ for\ son|discgolf\ pass\ benefit\ for\ daughter|discgolf\ pass\ benefits\ for\ daughter|discgolf\ pass\ benefit\ for\ brother|discgolf\ pass\ benefits\ for\ brother|discgolf\ pass\ benefit\ for\ sister|discgolf\ pass\ benefits\ for\ sister|discgolf\ pass\ benefit\ for\ husband|discgolf\ pass\ benefits\ for\ husband|discgolf\ pass\ benefit\ for\ wife|discgolf\ pass\ benefits\ for\ wife|discgolf\ pass\ benefit\ for\ niece|discgolf\ pass\ benefits\ for\ niece|discgolf\ pass\ benefit\ for\ nephew|discgolf\ pass\ benefits\ for\ nephew|discgolf\ pass\ benefit\ for\ uncle|discgolf\ pass\ benefits\ for\ uncle|discgolf\ pass\ benefit\ for\ aunt|discgolf\ pass\ benefits\ for\ aunt|discgolf\ pass\ benefit\ for\ grandchild|discgolf\ pass\ benefits\ for\ grandchild|discgolf\ pass\ benefit\ for\ sibling|discgolf\ pass\ benefits\ for\ sibling|discgolf\ pass\ benefit\ for\ parent|discgolf\ pass\ benefits\ for\ parent|discgolf\ pass\ benefit\ for\ mother|discgolf\ pass\ benefits\ for\ mother|discgolf\ pass\ benefit\ for\ father|discgolf\ pass\ benefits\ for\ father|discgolf\ pass\ benefit\ for\ child|discgolf\ pass\ benefits\ for\ child|discgolf\ pass\ benefit\ for\ spouse|discgolf\ pass\ benefits\ for\ spouse|discgolf\ pass\ benefit\ for\ partner|discgolf\ pass\ benefits\ for\ partner|discgolf\ pass\ benefit\ for\ dependent|discgolf\ pass\ benefits\ for\ dependent|discgolf\ pass\ benefit\ for\ retiree|discgolf\ pass\ benefits\ for\ retiree|discgolf\ pass\ benefit\ for\ veteran|discgolf\ pass\ benefits\ for\ veteran|discgolf\ pass\ benefit\ for\ senior|discgolf\ pass\ benefits\ for\ senior|discgolf\ pass\ benefit\ for\ grandparent|discgolf\ pass\ benefits\ for\ grandparent|discgolf\ pass\ benefit\ for\ toddler|discgolf\ pass\ benefits\ for\ toddler|discgolf\ pass\ benefit\ for\ infant|discgolf\ pass\ benefits\ for\ infant|discgolf\ pass\ benefit\ for\ baby|discgolf\ pass\ benefits\ for\ baby|discgolf\ pass\ benefit\ for\ teen|discgolf\ pass\ benefits\ for\ teen|discgolf\ pass\ benefit\ for\ teenager|discgolf\ pass\ benefits\ for\ teenager|discgolf\ pass\ benefit\ for\ adult|discgolf\ pass\ benefits\ for\ adult|discgolf\ pass\ benefit\ for\ woman|discgolf\ pass\ benefits\ for\ woman|discgolf\ pass\ benefit\ for\ man|discgolf\ pass\ benefits\ for\ man|discgolf\ pass\ benefit\ for\ girl|discgolf\ pass\ benefits\ for\ girl|discgolf\ pass\ benefit\ for\ boy|discgolf\ pass\ benefits\ for\ boy|discgolf\ pass\ benefit\ for\ your\ family|discgolf\ pass\ benefits\ for\ your\ family|discgolf\ pass\ benefit\ for\ family|discgolf\ pass\ benefits\ for\ family|discgolf\ pass\ benefit\ for\ your\ friends|discgolf\ pass\ benefits\ for\ your\ friends|discgolf\ pass\ benefit\ program\ included|discgolf\ pass\ benefits\ program\ included|discgolf\ pass\ benefit\ package\ included|discgolf\ pass\ benefits\ package\ included|discgolf\ pass\ benefit\ plan\ included|discgolf\ pass\ benefits\ plan\ included|discgolf\ pass\ benefit\ for\ coworkers|discgolf\ pass\ benefits\ for\ coworkers|discgolf\ pass\ benefit\ for\ co\-workers|discgolf\ pass\ benefits\ for\ co\-workers|discgolf\ pass\ benefit\ for\ coworker|discgolf\ pass\ benefits\ for\ coworker|discgolf\ pass\ benefit\ tomorrow|discgolf\ pass\ benefits\ tomorrow|discgolf\ pass\ benefit\ forever|discgolf\ pass\ benefits\ forever|discgolf\ pass\ benefit\ plus|discgolf\ pass\ benefits\ plus|discgolf\ pass\ benefit\ tonight|discgolf\ pass\ benefits\ tonight|discgolf\ pass\ benefit\ always|discgolf\ pass\ benefits\ always|discgolf\ pass\ benefit\ gym|discgolf\ pass\ benefits\ gym|discgolf\ pass\ benefit\ \(gym\)|discgolf\ pass\ benefits\ \(gym\)|discgolf\ pass\ benefit\ for\ friend|discgolf\ pass\ benefits\ for\ friend|discgolf\ pass\ benefit\ for\ friends|discgolf\ pass\ benefits\ for\ friends|discgolf\ pass\ benefit\ for\ grandma|discgolf\ pass\ benefits\ for\ grandma|discgolf\ pass\ benefit\ for\ grandpa|discgolf\ pass\ benefits\ for\ grandpa|discgolf\ pass\ benefit\ for\ roommate|discgolf\ pass\ benefits\ for\ roommate|discgolf\ pass\ benefit\ for\ boyfriend|discgolf\ pass\ benefits\ for\ boyfriend|discgolf\ pass\ benefit\ for\ girlfriend|discgolf\ pass\ benefits\ for\ girlfriend|discgolf\ pass\ benefit\ of\ \$650|discgolf\ pass\ benefits\ of\ \$650|discgolf\ pass\ benefit\ worth\ \$650|discgolf\ pass\ benefits\ worth\ \$650|discgolf\ pass\ benefit\ up\ to\ \$650|discgolf\ pass\ benefits\ up\ to\ \$650|discgolf\ pass\ benefit\ \$650|discgolf\ pass\ benefits\ \$650|discgolf\ pass\ benefit\ of\ \$750|discgolf\ pass\ benefits\ of\ \$750|discgolf\ pass\ benefit\ worth\ \$750|discgolf\ pass\ benefits\ worth\ \$750|discgolf\ pass\ benefit\ up\ to\ \$750|discgolf\ pass\ benefits\ up\ to\ \$750|discgolf\ pass\ benefit\ \$750|discgolf\ pass\ benefits\ \$750|discgolf\ pass\ benefit\ of\ \$850|discgolf\ pass\ benefits\ of\ \$850|discgolf\ pass\ benefit\ worth\ \$850|discgolf\ pass\ benefits\ worth\ \$850|discgolf\ pass\ benefit\ up\ to\ \$850|discgolf\ pass\ benefits\ up\ to\ \$850|discgolf\ pass\ benefit\ \$850|discgolf\ pass\ benefits\ \$850|discgolf\ pass\ benefit\ \(pool\)|discgolf\ pass\ benefits\ \(pool\)|discgolf\ pass\ benefit\ \(court\)|discgolf\ pass\ benefits\ \(court\)|discgolf\ pass\ benefit\ \(field\)|discgolf\ pass\ benefits\ \(field\)|discgolf\ pass\ benefit\ \(track\)|discgolf\ pass\ benefits\ \(track\)|discgolf\ pass\ benefit\ \(rink\)|discgolf\ pass\ benefits\ \(rink\)|discgolf\ pass\ benefit\ \(studio\)|discgolf\ pass\ benefits\ \(studio\)|discgolf\ pass\ benefit"|discgolf\ pass\ benefits"|discgolf\ pass\ benefit'|discgolf\ pass\ benefits'|discgolf\ pass\ benefit\]|discgolf\ pass\ benefits\]|discgolf\ pass\ benefit\}|discgolf\ pass\ benefits\}|discgolf\ pass\ benefit”|discgolf\ pass\ benefits”|discgolf\ pass\ benefit’|discgolf\ pass\ benefits’|discgolf\ pass\ benefit»|discgolf\ pass\ benefits»|employer\ discgolf\ pass\ benefit|employer\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ paid|discgolf\ pass\ benefits\ paid|discgolf\ pass\ benefit\ quarterly|discgolf\ pass\ benefits\ quarterly|discgolf\ pass\ benefit\ 2x\ a\ month|discgolf\ pass\ benefits\ 2x\ a\ month|discgolf\ pass\ benefit\ 2x\ per\ month|discgolf\ pass\ benefits\ 2x\ per\ month|discgolf\ pass\ benefit\ 2x\ monthly|discgolf\ pass\ benefits\ 2x\ monthly|\-\ discgolf\ pass\ benefit|\-\ discgolf\ pass\ benefits|•\ discgolf\ pass\ benefit|•\ discgolf\ pass\ benefits|·\ discgolf\ pass\ benefit|·\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ —|discgolf\ pass\ benefits\ —|discgolf\ pass\ benefit\ •|discgolf\ pass\ benefits\ •|discgolf\ pass\ benefit\ \(sauna\)|discgolf\ pass\ benefits\ \(sauna\)|discgolf\ pass\ benefit\ \(spa\)|discgolf\ pass\ benefits\ \(spa\)|discgolf\ pass\ benefit\ sauna|discgolf\ pass\ benefits\ sauna|discgolf\ pass\ benefit\ spa|discgolf\ pass\ benefits\ spa|discgolf\ pass\ benefit\ for\ pets|discgolf\ pass\ benefits\ for\ pets|discgolf\ pass\ benefit\ for\ pet|discgolf\ pass\ benefits\ for\ pet|discgolf\ pass\ benefit\ plus\ perks|discgolf\ pass\ benefits\ plus\ perks|discgolf\ pass\ benefit\ plus\ benefits|discgolf\ pass\ benefits\ plus\ benefits|discgolf\ pass\ benefit\ plus\ extras|discgolf\ pass\ benefits\ plus\ extras|discgolf\ pass\ benefit\ plus\ rewards|discgolf\ pass\ benefits\ plus\ rewards|discgolf\ pass\ benefit\ plus\ bonuses|discgolf\ pass\ benefits\ plus\ bonuses|discgolf\ pass\ benefit\ of\ \$450|discgolf\ pass\ benefits\ of\ \$450|discgolf\ pass\ benefit\ worth\ \$450|discgolf\ pass\ benefits\ worth\ \$450|discgolf\ pass\ benefit\ up\ to\ \$450|discgolf\ pass\ benefits\ up\ to\ \$450|discgolf\ pass\ benefit\ \$450|discgolf\ pass\ benefits\ \$450|discgolf\ pass\ benefit\ of\ \$550|discgolf\ pass\ benefits\ of\ \$550|discgolf\ pass\ benefit\ worth\ \$550|discgolf\ pass\ benefits\ worth\ \$550|discgolf\ pass\ benefit\ up\ to\ \$550|discgolf\ pass\ benefits\ up\ to\ \$550|discgolf\ pass\ benefit\ \$550|discgolf\ pass\ benefits\ \$550|discgolf\ pass\ benefit\ of\ \$350|discgolf\ pass\ benefits\ of\ \$350|discgolf\ pass\ benefit\ worth\ \$350|discgolf\ pass\ benefits\ worth\ \$350|discgolf\ pass\ benefit\ up\ to\ \$350|discgolf\ pass\ benefits\ up\ to\ \$350|discgolf\ pass\ benefit\ \$350|discgolf\ pass\ benefits\ \$350|\$350\ discgolf\ pass\ benefit|\$350\ discgolf\ pass\ benefits|up\ to\ \$350\ discgolf\ pass\ benefit|up\ to\ \$350\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ of\ \$1050|discgolf\ pass\ benefits\ of\ \$1050|discgolf\ pass\ benefit\ worth\ \$1050|discgolf\ pass\ benefits\ worth\ \$1050|discgolf\ pass\ benefit\ up\ to\ \$1050|discgolf\ pass\ benefits\ up\ to\ \$1050|discgolf\ pass\ benefit\ \$1050|discgolf\ pass\ benefits\ \$1050|\$1050\ discgolf\ pass\ benefit|\$1050\ discgolf\ pass\ benefits|up\ to\ \$1050\ discgolf\ pass\ benefit|up\ to\ \$1050\ discgolf\ pass\ benefits|discgolf\ pass\ benefit\ for\ dogs|discgolf\ pass\ benefits\ for\ dogs|discgolf\ pass\ benefit\ for\ cats|discgolf\ pass\ benefits\ for\ cats|discgolf\ pass\ benefit\ for\ pet\ owners|discgolf\ pass\ benefits\ for\ pet\ owners|discgolf\ pass\ benefit\ \(dogs\)|discgolf\ pass\ benefits\ \(dogs\)|discgolf\ pass\ benefit\ \(cats\)|discgolf\ pass\ benefits\ \(cats\)|discgolf\ pass\ benefit\ 3x\ a\ month|discgolf\ pass\ benefits\ 3x\ a\ month|discgolf\ pass\ benefit\ 3x\ per\ month|discgolf\ pass\ benefits\ 3x\ per\ month|discgolf\ pass\ benefit\ 3x\ monthly|discgolf\ pass\ benefits\ 3x\ monthly|discgolf\ pass\ benefit\ twice\ per\ month|discgolf\ pass\ benefits\ twice\ per\ month|discgolf\ pass\ benefit\ once\ per\ month|discgolf\ pass\ benefits\ once\ per\ month|discgolf\ pass\ benefit\ for\ teams|discgolf\ pass\ benefits\ for\ teams|discgolf\ pass\ benefit\ for\ the\ teams|discgolf\ pass\ benefits\ for\ the\ teams|discgolf\ pass\ benefit\ payment|discgolf\ pass\ benefits\ payment|discgolf\ pass\ benefit\ payments|discgolf\ pass\ benefits\ payments|discgolf\ pass\ benefit\ contribution|discgolf\ pass\ benefits\ contribution|discgolf\ pass\ benefit\ contributions|discgolf\ pass\ benefits\ contributions|discgolf\ pass\ benefit\ program\ \$400|discgolf\ pass\ benefits\ program\ \$400|discgolf\ pass\ benefit\ package\ \$400|discgolf\ pass\ benefits\ package\ \$400|discgolf\ pass\ benefit\ plan\ \$400|discgolf\ pass\ benefits\ plan\ \$400|discgolf\ pass\ benefit\ program\ worth\ \$400|discgolf\ pass\ benefits\ program\ worth\ \$400|discgolf\ pass\ benefit\ package\ worth\ \$400|discgolf\ pass\ benefits\ package\ worth\ \$400|free\ discgolf\ pass\ benefit\ \$400|free\ discgolf\ pass\ benefits\ \$400|discgolf\ pass\ benefit\ for\ staff\?|discgolf\ pass\ benefits\ for\ staff\?|discgolf\ pass\ benefit\ for\ employees\?|discgolf\ pass\ benefits\ for\ employees\?|discgolf\ pass\ benefit\ for\ staff:|discgolf\ pass\ benefits\ for\ staff:|discgolf\ pass\ benefit\ for\ employees:|discgolf\ pass\ benefits\ for\ employees:|discgolf\ pass\ benefit\ for\ team\?|discgolf\ pass\ benefits\ for\ team\?|discgolf\ pass\ benefit\ for\ teams\?|discgolf\ pass\ benefits\ for\ teams\?|discgolf\ pass\ benefits\ for\ directors|discgolf\ pass\ benefits\ on\ joining|the\ discgolf\ pass\ benefits\ for\ employees|discgolf\ pass\ benefits\ package\ provided|discgolf\ pass\ benefits\ for\ gig\ workers|discgolf\ pass\ benefits\ worth\ \$200|discgolf\ pass\ benefits\ program\ on\ site|discgolf\ pass\ benefit\ \$250|discgolf\ pass\ benefit\ for\ ferrets|discgolf\ pass\ benefits\ for\ ferrets|discgolf\ pass\ benefit\ administration|discgolf\ pass\ benefits\ administration|discgolf\ pass\ benefit\ provided\ monthly|discgolf\ pass\ benefits\ provided\ monthly|discgolf\ pass\ benefits\ for\ nurses|discgolf\ pass\ benefits\ for\ drivers|discgolf\ pass\ benefit\ for\ all\ nurses|discgolf\ pass\ benefits\ for\ all\ nurses|discgolf\ pass\ benefit\ of\ \$12345|discgolf\ pass\ benefits\ of\ \$12345|discgolf\ pass\ benefit\ worth\ \$12345|discgolf\ pass\ benefits\ worth\ \$12345|discgolf\ pass\ benefit\ up\ to\ \$12345|discgolf\ pass\ benefits\ up\ to\ \$12345|discgolf\ pass\ benefit\ \$12345|discgolf\ pass\ benefits\ \$12345|\$12345\ discgolf\ pass\ benefit|\$12345\ discgolf\ pass\ benefits|up\ to\ \$12345\ discgolf\ pass\ benefit|up\ to\ \$12345\ discgolf\ pass\ benefits|a\ discgolf\-pass\-benefits|a\ discgolf\-pass\-benefit\ program|a\ discgolf\-pass\-benefits\ program|a\ discgolf\-pass\-benefit\ plan|a\ discgolf\-pass\-benefits\ plan|a\ discgolf\-pass\-benefit\ package|a\ discgolf\-pass\-benefits\ package|the\ discgolf\-pass\-benefit\ program|the\ discgolf\-pass\-benefits\ program|the\ discgolf\-pass\-benefit\ plan|the\ discgolf\-pass\-benefits\ plan|the\ discgolf\-pass\-benefit\ package|the\ discgolf\-pass\-benefits\ package|complimentary\ discgolf\ pass\ benefit\ for\ volunteers|complimentary\ discgolf\ pass\ benefits\ for\ volunteers|complimentary\ discgolf\ pass\ benefit\ for\ dependents|complimentary\ discgolf\ pass\ benefits\ for\ dependents|complimentary\ discgolf\ pass\ benefit\ for\ staff|complimentary\ discgolf\ pass\ benefits\ for\ staff|complimentary\ discgolf\ pass\ benefit\ for\ employees|complimentary\ discgolf\ pass\ benefits\ for\ employees|complimentary\ discgolf\-pass\-benefit|complimentary\ discgolf\-pass\-benefits|yearly\ discgolf\ pass\ benefit\ for\ volunteers|yearly\ discgolf\ pass\ benefits\ for\ volunteers|yearly\ discgolf\ pass\ benefit\ for\ dependents|yearly\ discgolf\ pass\ benefits\ for\ dependents|yearly\ discgolf\ pass\ benefit\ for\ staff|yearly\ discgolf\ pass\ benefits\ for\ staff|yearly\ discgolf\ pass\ benefit\ for\ employees|yearly\ discgolf\ pass\ benefits\ for\ employees|yearly\ discgolf\-pass\-benefit|yearly\ discgolf\-pass\-benefits|discgolf\ pass\ benefit\ for\ all\ volunteers|discgolf\ pass\ benefits\ for\ all\ volunteers|discgolf\ pass\ benefit\ for\ all\ dependents|discgolf\ pass\ benefits\ for\ all\ dependents|discgolf\ pass\ benefit\ program\ for\ volunteers|discgolf\ pass\ benefits\ program\ for\ volunteers|discgolf\ pass\ benefit\ program\ for\ dependents|discgolf\ pass\ benefits\ program\ for\ dependents|discgolf\ pass\ benefit\ plan\ for\ volunteers|discgolf\ pass\ benefits\ plan\ for\ volunteers|discgolf\ pass\ benefit\ plan\ for\ dependents|discgolf\ pass\ benefits\ plan\ for\ dependents|the\ discgolf\ pass\-benefit|free\ discgolf\-pass\-benefit|free\ discgolf\-pass\-benefits|monthly\ discgolf\-pass\-benefit|monthly\ discgolf\-pass\-benefits|our\ discgolf\-pass\-benefit|our\ discgolf\-pass\-benefits|your\ discgolf\-pass\-benefit|your\ discgolf\-pass\-benefits|with\ discgolf\-pass\-benefit|with\ discgolf\-pass\-benefits|includes\ discgolf\-pass\-benefit|includes\ discgolf\-pass\-benefits|includes\ a\ discgolf\-pass\-benefit|includes\ a\ discgolf\-pass\-benefits|includes\ the\ discgolf\-pass\-benefit|includes\ the\ discgolf\-pass\-benefits|with\ a\ discgolf\-pass\-benefit|with\ a\ discgolf\-pass\-benefits|with\ the\ discgolf\-pass\-benefit|with\ the\ discgolf\-pass\-benefits|free\ discgolf\ pass\-benefit|free\ discgolf\ pass\-benefits|monthly\ discgolf\ pass\-benefit|monthly\ discgolf\ pass\-benefits|our\ discgolf\ pass\-benefit|our\ discgolf\ pass\-benefits|discgolf\-pass\-benefit\ program|discgolf\-pass\-benefits\ program|free\ discgolf\-pass\-benefit\ program|monthly\ discgolf\-pass\-benefit\ program|discgolf\-pass\-benefit\ plan|discgolf\-pass\-benefits\ plan|free\ discgolf\-pass\-benefit\ plan|monthly\ discgolf\-pass\-benefit\ plan|discgolf\-pass\-benefit\ package|discgolf\-pass\-benefits\ package|free\ discgolf\-pass\-benefit\ package|monthly\ discgolf\-pass\-benefit\ package|\(discgolf\-pass\-benefit\)|\(discgolf\-pass\-benefits\)|\(discgolf\ pass\ benefits\)|\(discgolf\-pass\ benefit\)|\(discgolf\-pass\ benefits\)|discgolf\-pass\-benefit\.\.\.|discgolf\-pass\-benefits\.\.\.|excellent\ discgolf\ pass\ benefit|excellent\ discgolf\ pass\ benefits|excellent\ discgolf\-pass\-benefit|excellent\ discgolf\-pass\-benefits|generous\ discgolf\-pass\-benefit|generous\ discgolf\-pass\-benefits|a\ generous\ discgolf\ pass\ benefit|a\ generous\ discgolf\ pass\ benefits|a\ generous\ discgolf\-pass\-benefit|a\ generous\ discgolf\-pass\-benefits|the\ generous\ discgolf\ pass\ benefit|the\ generous\ discgolf\ pass\ benefits|the\ generous\ discgolf\-pass\-benefit|the\ generous\ discgolf\-pass\-benefits|great\ discgolf\-pass\-benefit|great\ discgolf\-pass\-benefits|fantastic\ discgolf\ pass\ benefit|fantastic\ discgolf\ pass\ benefits|fantastic\ discgolf\-pass\-benefit|fantastic\ discgolf\-pass\-benefits|amazing\ discgolf\-pass\-benefit|amazing\ discgolf\-pass\-benefits|superb\ discgolf\ pass\ benefit|superb\ discgolf\ pass\ benefits|superb\ discgolf\-pass\-benefit|superb\ discgolf\-pass\-benefits|outstanding\ discgolf\-pass\-benefit|outstanding\ discgolf\-pass\-benefits|incredible\ discgolf\ pass\ benefit|incredible\ discgolf\ pass\ benefits|incredible\ discgolf\-pass\-benefit|incredible\ discgolf\-pass\-benefits|discgolf\ pass\ benefit\ provided\ to\ staff|discgolf\ pass\ benefits\ provided\ to\ staff|discgolf\ pass\ benefit\ provided\ to\ employees|discgolf\ pass\ benefits\ provided\ to\ employees|discgolf\ pass\ benefit\ provided\ to\ all\ staff|discgolf\ pass\ benefits\ provided\ to\ all\ staff|discgolf\ pass\ benefit\ provided\ to\ all\ employees|discgolf\ pass\ benefits\ provided\ to\ all\ employees|discgolf\ pass\ benefit\ on\ offer|discgolf\ pass\ benefits\ on\ offer|discgolf\ pass\ benefit\ after\ 30\ days|discgolf\ pass\ benefits\ after\ 30\ days|discgolf\ pass\ benefit\ after\ 60\ days|discgolf\ pass\ benefits\ after\ 60\ days|discgolf\ pass\ benefit\ after\ 90\ days|discgolf\ pass\ benefits\ after\ 90\ days|discgolf\ pass\ benefit\ after\ 3\ months|discgolf\ pass\ benefits\ after\ 3\ months|discgolf\ pass\ benefit\ after\ six\ months|discgolf\ pass\ benefits\ after\ six\ months|discgolf\ pass\ benefits\ worth\ \$500|discgolf\ pass\ benefits\ worth\ \$100|discgolf\ pass\ benefit\ valued\ at\ \$500|discgolf\ pass\ benefits\ valued\ at\ \$500|discgolf\ pass\ benefit\ worth\ 500|discgolf\ pass\ benefits\ worth\ 500|discgolf\ pass\ benefit\ worth\ 500\ dollars|discgolf\ pass\ benefits\ worth\ 500\ dollars|a\ discgolf\ pass\ benefit\ on\ offer|the\ discgolf\ pass\ benefit\ on\ offer|discgolf﻿pass﻿benefit|discgolf﻿pass﻿benefits|discgolf\ pass﻿benefit|discgolf\ pass﻿benefits|discgolf﻿pass\ benefit)[.!)]?$/.test(x));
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
