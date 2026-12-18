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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\ program|spikeball\ voucher\ provided\ benefit|spikeball\ voucher\ allowance\ benefit|spikeball\ voucher\ stipend\ benefit|spikeball\ voucher\ coverage\ benefit|spikeball\ voucher\ perk\ benefit\ program|spikeball\ voucher\ access\ benefit\ program|spikeball\ voucher\ benefit\ provided|employee\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ included|spikeball\ voucher\ benefit\ package|includes\ spikeball\ voucher\ benefit|free\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\-program|spikeball\-voucher\ benefit\-program|spikeball\ voucher\ benefit\ plan|spikeball\ voucher\ benefit\ offered|spikeball\ voucher\ benefits\ program|spikeball\ voucher\-benefit|spikeball\-voucher\ benefit|spikeball\-voucher\-benefit|spikeball\ voucher\-benefit\ program|spikeball\ voucher\ benefits\ package|employee\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefits\ included|spikeball\-voucher\ benefits|spikeball\ voucher\ benefits\ plan|spikeball\ voucher\ benefits\ offered|includes\ spikeball\ voucher\ benefits|free\ spikeball\ voucher\ benefits|a\ spikeball\ voucher\ benefit|the\ spikeball\ voucher\ benefit|\(spikeball\ voucher\ benefit\)|spikeball\ voucher\ benefit\?|spikeball\ voucher\ benefit:|spikeball–voucher\ benefit|a\ spikeball\ voucher\ benefits|the\ spikeball\ voucher\ benefits|free\ spikeball\ voucher\ benefits\ program|free\ spikeball\ voucher\ benefit\ program|spikeball\ voucher\ benefit\ available|spikeball\ voucher\ benefits\ available|our\ spikeball\ voucher\ benefit|with\ spikeball\ voucher\ benefit|spikeball\ voucher–benefit|spikeball\ voucher\ benefit\ for\ employees|spikeball\ voucher\ benefits\ for\ employees|spikeball\ voucher\ benefit\ for\ staff|spikeball\ voucher\ benefits\ for\ staff|spikeball\ voucher\ benefit\ for\ all\ staff|spikeball\ voucher\ benefits\ for\ all\ staff|spikeball—voucher\ benefit|spikeball\ voucher—benefit|spikeball—voucher\ benefits|spikeball\ voucher—benefits|spikeball–voucher\ benefits|spikeball\ voucher–benefits|spikeball\ voucher\-benefits|spikeball\-voucher\-benefits|spikeball\ voucher\-benefits\ program|spikeball\-voucher\ benefits\ program|spikeball\ voucher\ benefit\ for\ all\ employees|spikeball\ voucher\ benefits\ for\ all\ employees|spikeball\-voucher\ benefit\ program|spikeball\-voucher\ benefit\ plan|spikeball\-voucher\ benefits\ plan|spikeball\ voucher\ benefit\ programs|spikeball\ voucher\ benefits\ programs|spikeball\ voucher\ benefits\-program|spikeball–voucher\ benefit\ program|spikeball—voucher\ benefit\ program|a\ spikeball\ voucher\ benefit\ program|the\ spikeball\ voucher\ benefit\ program|a\ spikeball\ voucher\ benefits\ program|spikeball–voucher–benefit|spikeball–voucher–benefits|spikeball—voucher—benefit|spikeball\ voucher\ benefit\ for\ team|spikeball\ voucher\ benefits\ for\ team|spikeball\ voucher\ benefit\ for\ the\ team|spikeball\ voucher\ benefits\ for\ the\ team|including\ spikeball\ voucher\ benefit|including\ spikeball\ voucher\ benefits|includes\ a\ spikeball\ voucher\ benefit|includes\ the\ spikeball\ voucher\ benefit|including\ a\ spikeball\ voucher\ benefit|including\ the\ spikeball\ voucher\ benefit|your\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\ packages|spikeball\ voucher\ benefit\ plans|spikeball\ voucher\ benefits\ packages|spikeball\ voucher\ benefits\ plans|spikeball\ voucher\ benefit\ for\ everyone|spikeball\ voucher\ benefits\ for\ everyone|spikeball\ voucher\ benefit\ for\ members|spikeball\ voucher\ benefit\ for\ workers|spikeball—voucher—benefits|spikeball\ voucher\ benefit\ for\ colleagues|spikeball\ voucher\ benefit\ for\ teammates|spikeball\ voucher\ benefits\ for\ teammates|spikeball\ voucher\ benefits\ for\ workers|spikeball\ voucher\ benefit\ for\ personnel|spikeball\ voucher\ benefits\ for\ personnel|spikeball\ voucher\ benefit\ program\ for\ employees|spikeball\ voucher\ benefits\ program\ for\ employees|spikeball\ voucher\ benefit\ plan\ for\ staff|spikeball\ voucher\ benefits\ plan\ for\ staff|spikeball\ voucher\ benefit\ program\ for\ staff|spikeball\ voucher\ benefit\ plan\ for\ employees|spikeball\ voucher\ benefits\ program\ for\ staff|spikeball\ voucher\ benefits\ plan\ for\ employees|spikeball\ voucher\ benefit\ for\ our\ staff|spikeball\ voucher\ benefits\ for\ our\ staff|spikeball\ voucher\ benefit\ for\ our\ team|spikeball\ voucher\ benefits\ for\ our\ team|spikeball\ voucher\ benefit\ for\ our\ employees|employee\ spikeball\ voucher\ benefit\ program|employee\ spikeball\ voucher\ benefits\ program|employee\ spikeball\ voucher\ benefit\ plan|employees\ spikeball\ voucher\ benefit\ program|staff\ spikeball\ voucher\ benefit\ program|monthly\ spikeball\ voucher\ benefit|monthly\ spikeball\ voucher\ benefits|monthly\ spikeball\ voucher\ benefit\ program|monthly\ spikeball\ voucher\ benefits\ program|monthly\ spikeball\ voucher\ benefit\ plan|monthly\ spikeball\ voucher\ benefits\ plan|free\ spikeball\ voucher\ benefit\ plan|free\ spikeball\ voucher\ benefits\ plan|spikeball\ voucher\ benefit\ plan\ provided|spikeball\ voucher\ benefits\ plan\ provided|spikeball\ voucher\ benefit\ program\ provided|spikeball\ voucher\ benefit\ package\ provided|our\ spikeball\ voucher\ benefits|spikeball\-voucher\ benefit\ for\ staff|spikeball\-voucher\ benefits\ for\ staff|spikeball\-voucher\ benefit\ for\ employees|spikeball\-voucher\ benefit\ for\ team|spikeball\-voucher\ benefit\ for\ all\ employees|spikeball\-voucher\ benefit\ for\ all\ staff|spikeball\ voucher\ benefit\ for\ contractors|spikeball\ voucher\ benefits\ for\ contractors|spikeball\ voucher\ benefit\ scheme|spikeball\ voucher\ benefits\ scheme|a\ spikeball\-voucher\-benefit|a\ spikeball\-voucher\ benefit|a\ spikeball\ voucher\-benefit|the\ spikeball\-voucher\-benefit|the\ spikeball\-voucher\ benefits|the\ spikeball\ voucher\-benefits|the\ spikeball\-voucher\-benefits|spikeball\-voucher\ benefits\ programs|spikeball\-voucher\-benefits\ programs|spikeball\ voucher\-benefits\ programs|annual\ spikeball\ voucher\ benefit|annual\ spikeball\ voucher\ benefits|annual\ spikeball\ voucher\ benefit\ program|annual\ spikeball\ voucher\ benefit\ plan|spikeball\ voucher\ benefit\ for\ interns|spikeball\ voucher\ benefits\ for\ interns|spikeball\ voucher\ benefit\ program\ for\ interns|generous\ spikeball\ voucher\ benefit|generous\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ for\ you|spikeball\ voucher\ benefits\ for\ you|with\ a\ spikeball\ voucher\ benefit|with\ a\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ program\ for\ team|spikeball\ voucher\ benefits\ program\ for\ team|spikeball\ voucher\ benefit\ plan\ for\ team|spikeball\ voucher\ benefits\ plan\ for\ team|spikeball\ voucher\ benefit\ program\ for\ the\ team|spikeball\ voucher\ benefit\ plan\ for\ the\ team|spikeball\ voucher\ benefit\ program\ for\ our\ team|spikeball\ voucher\ benefit\ plan\ for\ our\ team|spikeball\ voucher\ benefit\ package\ for\ team|spikeball\ voucher\ benefits\ package\ for\ team|spikeball\ voucher\ benefit\ programs\ for\ team|spikeball\ voucher\ benefit\ plans\ for\ team|spikeball\ voucher\ benefit\ for\ new\ hires|spikeball\ voucher\ benefits\ for\ new\ hires|spikeball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ spikeball\ voucher\ benefit|quarterly\ spikeball\ voucher\ benefits|quarterly\ spikeball\ voucher\ benefit\ program|quarterly\ spikeball\ voucher\ benefit\ plan|spikeball\ vouchers\ benefit|spikeball\ vouchers\ benefits|spikeball\ voucher\ benefit\ monthly|spikeball\ voucher\ benefits\ monthly|wellness\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\.\.\.|spikeball\ voucher\ benefit\ program\ for\ all\ employees|spikeball\ voucher\ benefit\ plan\ for\ all\ staff|spikeball\ voucher\ benefit\ package\ for\ employees|spikeball\ voucher\ benefit\ program\ for\ contractors|spikeball\ voucher\ benefit\ scheme\ for\ employees|spikeball\ voucher\ benefit\ for\ all\ team\ members|spikeball\ voucher\ benefit\ available\ for\ employees|spikeball\ voucher\ benefit\ included\ for\ staff|spikeball\ voucher\ benefit\ stipend|spikeball\ voucher\ benefit\ of\ \$100|spikeball\ voucher\ benefits\ program\ for\ all\ employees|spikeball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ spikeball\ voucher\ benefit|free\ monthly\ spikeball\ voucher\ benefits|monthly\ free\ spikeball\ voucher\ benefit|free\ weekly\ spikeball\ voucher\ benefit|free\ annual\ spikeball\ voucher\ benefit|free\ quarterly\ spikeball\ voucher\ benefit|weekly\ spikeball\ voucher\ benefit|weekly\ spikeball\ voucher\ benefits|daily\ spikeball\ voucher\ benefit|daily\ spikeball\ voucher\ benefits|generous\ spikeball\ voucher\ benefit\ program|generous\ spikeball\ voucher\ benefits\ program|generous\ spikeball\ voucher\ benefit\ plan|generous\ spikeball\ voucher\ benefit\ package|monthly\ spikeball\ voucher\ benefit\ package|monthly\ spikeball\ voucher\ benefits\ package|annual\ spikeball\ voucher\ benefit\ package|quarterly\ spikeball\ voucher\ benefit\ package|weekly\ spikeball\ voucher\ benefit\ package|monthly\ spikeball\ voucher\ stipend\ benefit|spikeball\ voucher\ benefit\ entitlement|spikeball\ voucher\ benefits\ entitlement|spikeball\ voucher\ benefit\ offer|spikeball\ voucher\ benefits\ offer|spikeball\ voucher\ benefit\ perk|spikeball\ voucher\ benefits\ perk|spikeball\ voucher\ benefit\ available\ for\ staff|spikeball\ voucher\ benefit\ \(included\)|spikeball\ voucher\ benefits\ \(included\)|free\ spikeball\ voucher\ benefit\ for\ staff|free\ spikeball\ voucher\ benefits\ for\ staff|free\ spikeball\ voucher\ benefit\ for\ employees|free\ spikeball\ voucher\ benefits\ for\ employees|free\ spikeball\ voucher\ benefit\ for\ team|free\ spikeball\ voucher\ benefit\ for\ all\ staff|free\ spikeball\ voucher\ benefit\ for\ our\ staff|free\ spikeball\ voucher\ benefit\ for\ our\ team|our\ spikeball\ voucher\ benefit\ program|our\ spikeball\ voucher\ benefits\ program|our\ spikeball\ voucher\ benefit\ plan|our\ spikeball\ voucher\ benefits\ plan|our\ spikeball\ voucher\ benefit\ package|our\ spikeball\ voucher\ benefits\ package|your\ spikeball\ voucher\ benefit\ program|your\ spikeball\ voucher\ benefit\ plan|spikeball\ voucher\ benefit\ for\ remote\ staff|spikeball\ voucher\ benefits\ for\ remote\ staff|spikeball\ voucher\ benefit\ for\ remote\ employees|spikeball\ voucher\ benefits\ for\ remote\ employees|spikeball\ voucher\ benefit\ for\ remote\ team|spikeball\ voucher\ benefit\ for\ remote\ workers|spikeball\ voucher\ benefit\ for\ remote\ team\ members|remote\ spikeball\ voucher\ benefit|remote\ spikeball\ voucher\ benefits|remote\ spikeball\ voucher\ benefit\ program|spikeball\ voucher\ benefit\ for\ hybrid\ staff|spikeball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\ for\ on\-site\ staff|staff\ spikeball\ voucher\ benefit|staff\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ schemes|spikeball\ voucher\ benefits\ schemes|spikeball\ voucher\ benefit\ of\ \$50|spikeball\ voucher\ benefits\ of\ \$50|spikeball\ voucher\ benefit\ of\ \$25|spikeball\ voucher\ benefit\ of\ \$200|monthly\ free\ spikeball\ voucher\ benefits|free\ monthly\ spikeball\ voucher\ benefit\ program|with\ spikeball\ voucher\ benefits|with\ the\ spikeball\ voucher\ benefit|with\ the\ spikeball\ voucher\ benefits|our\ spikeball\ voucher\ benefit\ for\ staff|our\ spikeball\ voucher\ benefits\ for\ staff|our\ spikeball\ voucher\ benefit\ for\ employees|our\ spikeball\ voucher\ benefit\ for\ team|your\ spikeball\ voucher\ benefit\ for\ staff|spikeball\ voucher\ benefits\ provided|spikeball\ voucher\ benefit\ provided\ for\ staff|weekly\ spikeball\ voucher\ benefit\ program|weekly\ spikeball\ voucher\ benefits\ program|weekly\ spikeball\ voucher\ benefit\ plan|daily\ spikeball\ voucher\ benefit\ program|spikeball\ voucher\ benefit\ for\ part\-timers|spikeball\ voucher\ benefits\ for\ part\-timers|spikeball\ voucher\ benefit\ for\ part\-time\ staff|spikeball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ spikeball\ voucher\ benefit|complimentary\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ for\ vendors|spikeball\ voucher\ benefits\ for\ vendors|spikeball\ voucher\ benefit\ onsite|spikeball\ voucher\ benefits\ onsite|spikeball\ voucher\ benefit\ on\-site|spikeball\ voucher\ benefit\ for\ seasonal\ staff|spikeball\ voucher\ benefits\ for\ seasonal\ staff|spikeball\ voucher\ benefit\ for\ temporary\ staff|spikeball\ voucher\ benefits\ for\ temporary\ staff|spikeball\ voucher\ benefit\ for\ contract\ staff|spikeball\ voucher\ benefits\ for\ contract\ staff|spikeball\ voucher\ benefits\ for\ on\-site\ staff|spikeball\ voucher\ benefits\ for\ on\-site\ employees|spikeball\ voucher\ benefits\ for\ hybrid\ staff|spikeball\ voucher\ benefits\ for\ hybrid\ employees|spikeball\ voucher\ benefit\ for\ hybrid\ team|spikeball\ voucher\ benefits\ for\ hybrid\ team|spikeball\ voucher\ benefits\ for\ remote\ workers|spikeball\ voucher\ benefit\ for\ on\-site\ team|spikeball\ voucher\ benefits\ for\ on\-site\ team|spikeball\ voucher\ benefit\ for\ on\-site\ workers|spikeball\ voucher\ benefits\ for\ on\-site\ workers|spikeball\ voucher\ benefit\ included\ for\ everyone|spikeball\ voucher\ benefits\ included\ for\ everyone|spikeball\ voucher\ benefit\ \(free\)|spikeball\ voucher\ benefits\ \(free\)|spikeball\ voucher\ benefit\ for\ seasonal\ employees|spikeball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ spikeball\ voucher\ benefit|temporary\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\ for\ seasonal\ workers|spikeball\ voucher\ benefits\ for\ seasonal\ workers|spikeball\ voucher\ benefit\ for\ contract\ workers|spikeball\ voucher\ benefits\ for\ contract\ workers|spikeball\ voucher\ benefit\ for\ hybrid\ workers|spikeball\ voucher\ benefits\ for\ hybrid\ workers|spikeball\ voucher\ benefit\ for\ all\ workers|spikeball\ voucher\ benefits\ for\ all\ workers|spikeball\ voucher\ benefit\ options|spikeball\ voucher\ benefits\ options|spikeball\ voucher\ benefit\ option|spikeball\ voucher\ benefit\ for\ volunteers|spikeball\ voucher\ benefits\ for\ volunteers|spikeball\ voucher\ benefits\?|spikeball\ voucher\ benefits:|spikeball\ voucher\ benefits\.|spikeball\ voucher\ benefits!|spikeball\ voucher\ benefits\)|spikeball\ voucher\ benefit\ included\ for\ all|employees\ spikeball\ voucher\ benefit|employees\ spikeball\ voucher\ benefits|a\ spikeball\ voucher\ benefit\ for\ employees|a\ spikeball\ voucher\ benefit\ for\ staff|the\ spikeball\ voucher\ benefit\ for\ employees|the\ spikeball\ voucher\ benefit\ for\ staff|spikeball\ voucher\ benefit\ for\ the\ whole\ team|spikeball\ voucher\ benefits\ for\ the\ whole\ team|spikeball\ voucher\ benefit\ for\ everybody|spikeball\ voucher\ benefits\ for\ everybody|paid\ spikeball\ voucher\ benefit|paid\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ reimbursement|spikeball\ voucher\ benefits\ reimbursement|spikeball\ voucher\ benefit\ for\ new\ staff|spikeball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ spikeball\ voucher\ benefit|includes\ generous\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\ for\ new\ employees|spikeball\ voucher\ benefits\ for\ new\ employees|spikeball\ voucher\ benefit\ for\ all|spikeball\ voucher\ benefits\ for\ all|spikeball\ voucher\ benefit\ for\ the\ staff|spikeball\ voucher\ benefits\ for\ the\ staff|spikeball\ voucher\ benefit\ for\ the\ employees|spikeball\ voucher\ benefits\ for\ the\ employees|spikeball\ voucher\ benefit\ for\ people|spikeball\ voucher\ benefits\ for\ people|spikeball\ voucher\ benefit\ for\ the\ office|spikeball\ voucher\ benefits\ for\ the\ office|offers\ spikeball\ voucher\ benefit|offers\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ at\ no\ cost|spikeball\ voucher\ benefits\ at\ no\ cost|spikeball\ voucher\ benefit\ annually|spikeball\ voucher\ benefits\ annually|spikeball\ voucher\ benefit\ yearly|spikeball\ voucher\ benefits\ yearly|spikeball\ voucher\ benefit\ for\ staff\ members|spikeball\ voucher\ benefits\ for\ staff\ members|spikeball\ voucher\ benefit\ of\ \$75|spikeball\ voucher\ benefit\ of\ \$150|spikeball\ voucher\ benefit\ of\ \$1000|yearly\ spikeball\ voucher\ benefit|yearly\ spikeball\ voucher\ benefits|we\ offer\ a\ spikeball\ voucher\ benefit|we\ offer\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\ applies|spikeball\ voucher\ benefits\ apply|spikeball\ voucher\ benefit\ eligibility|spikeball\ voucher\ benefits\ eligibility|spikeball\ voucher\ benefit\ for\ freelancers|spikeball\ voucher\ benefits\ for\ freelancers|spikeball\ voucher\ benefit\ for\ gig\ workers|spikeball\ voucher\ benefit\ for\ shift\ workers|spikeball\ voucher\ benefit\ for\ night\ staff|spikeball\ voucher\ benefit\ for\ weekend\ staff|spikeball\ voucher\ benefit\ for\ hourly\ staff|spikeball\ voucher\ benefit\ for\ managers|spikeball\ voucher\ benefit\ for\ directors|spikeball\ voucher\ benefit\ for\ drivers|spikeball\ voucher\ benefit\ for\ nurses|spikeball\ voucher\ benefit\ for\ trainees|spikeball\ voucher\ benefit\ for\ part\-time\ workers|spikeball\ voucher\ benefits\ for\ part\-time\ workers|spikeball\ voucher\ benefit\ for\ full\-time\ workers|spikeball\ voucher\ benefits\ for\ full\-time\ workers|spikeball\ voucher\ benefit\ for\ our\ contractors|spikeball\ voucher\ benefits\ for\ our\ contractors|spikeball\ voucher\ benefit\ of\ \$250|spikeball\ voucher\ benefit\ of\ \$300|spikeball\ voucher\ benefit\ worth\ \$100|spikeball\ voucher\ benefit\ worth\ \$500|spikeball\ voucher\ benefit\ up\ to\ \$100|spikeball\ voucher\ benefits\ up\ to\ \$100|spikeball\ voucher\ benefit\ \(monthly\)|spikeball\ voucher\ benefits\ \(monthly\)|spikeball\ voucher\ benefit\ \(remote\)|spikeball\ voucher\ benefit\ \(for\ employees\)|spikeball\ voucher\ benefit\ subsidy|spikeball\ voucher\ benefit\ discount|spikeball\ voucher\ benefit\ voucher|subsidized\ spikeball\ voucher\ benefit|subsidized\ spikeball\ voucher\ benefits|company\ spikeball\ voucher\ benefit|company\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ –\ program|spikeball\ voucher\ benefit\ –\ included|spikeball\ voucher\ benefit!!|spikeball\ voucher\ benefits!!|spikeball\ voucher\ benefit!\?|spikeball\ voucher\ benefit\ for\ students|spikeball\ voucher\ benefits\ for\ students|spikeball\ voucher\ benefit\ for\ learners|spikeball\ voucher\ benefits\ for\ learners|spikeball\ voucher\ benefit\ for\ pupils|spikeball\ voucher\ benefit\ for\ teachers|spikeball\ voucher\ benefit\ for\ parents|spikeball\ voucher\ benefit\ for\ graduates|spikeball\ voucher\ benefit\ for\ alumni|spikeball\ voucher\ benefit\ for\ a\ student|student\ spikeball\ voucher\ benefit|student\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ credit|spikeball\ voucher\ benefits\ credit|spikeball\ voucher\ benefit\ credits|spikeball\ voucher\ benefit\ worth\ \$250|spikeball\ voucher\ benefits\ worth\ \$250|spikeball\ voucher\ benefit\ worth\ \$50|spikeball\ voucher\ benefit\ worth\ \$200|spikeball\ voucher\ benefit\ worth\ \$75|spikeball\ voucher\ benefit\ worth\ \$150|spikeball\ voucher\ benefit\ of\ \$500|spikeball\ voucher\ benefits\ of\ \$500|spikeball\ voucher\ benefit\ up\ to\ \$250|spikeball\ voucher\ benefits\ up\ to\ \$250|spikeball\ voucher\ benefit\ allowance|spikeball\ voucher\ benefits\ allowance|spikeball\ voucher\ benefit\ cashback|spikeball\ voucher\ benefit\ rebate|spikeball\ voucher\ benefit\ refund|spikeball\ voucher\ benefit\-programs|spikeball\ voucher\ benefits\-programs|spikeball\ voucher\ benefit\-plans|spikeball\ voucher\ benefit\-packages|spikeball\ voucher\ benefit–program|spikeball\ voucher\ benefit–programs|spikeball\ voucher\ benefit–plan|spikeball\ voucher\ benefit–plans|spikeball\ voucher\ benefit–package|spikeball\ voucher\ benefit–packages|spikeball\ voucher\ benefits–program|spikeball\ voucher\ benefits–programs|spikeball\ voucher\ benefit—program|spikeball\ voucher\ benefit—programs|spikeball\ voucher\ benefit—plan|spikeball\ voucher\ benefit—package|spikeball\ voucher\ benefit\ \(staff\)|spikeball\ voucher\ benefits\ \(staff\)|spikeball\ voucher\ benefit\ \(employees\)|spikeball\ voucher\ benefit\ \(team\)|spikeball\ voucher\ benefit\ \(all\ staff\)|spikeball\ voucher\ benefit\ \(everyone\)|spikeball\ voucher\ benefit\ \(for\ staff\)|no\ spikeball\ voucher\ benefit|no\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ policy|spikeball\ voucher\ benefits\ policy|spikeball\ voucher\ benefit\ policies|spikeball\ voucher\ benefits\ for\ colleagues|spikeball\ voucher\ benefits–plan|spikeball\ voucher\ benefits–plans|spikeball\ voucher\ benefits–package|spikeball\ voucher\ benefits–packages|spikeball\ voucher\ benefits—program|spikeball\ voucher\ benefits—programs|spikeball\ voucher\ benefits—plan|spikeball\ voucher\ benefits—plans|spikeball\ voucher\ benefits—package|spikeball\ voucher\ benefits—packages|spikeball\ voucher\ benefit—plans|spikeball\ voucher\ benefit—packages|spikeball\ voucher\ benefit\-perk|spikeball\ voucher\ benefit\-perks|spikeball\ voucher\ benefits\-perk|spikeball\ voucher\ benefit\-scheme|spikeball\ voucher\ benefit\-schemes|spikeball\ voucher\ benefit\-option|spikeball\ voucher\ benefit\-options|spikeball\ voucher\ benefit\-policy|spikeball\ voucher\ benefit\-policies|spikeball\ voucher\ benefit\-entitlement|spikeball\ voucher\ benefit\-reimbursement|spikeball\ voucher\ benefit\-stipend|spikeball\ voucher\ benefit\-allowance|a\ spikeball\ voucher\ benefit\ plan|a\ spikeball\ voucher\ benefit\ plans|a\ spikeball\ voucher\ benefit\ package|a\ spikeball\ voucher\ benefit\ packages|a\ spikeball\ voucher\ benefits\ plan|a\ spikeball\ voucher\ benefits\ package|a\ spikeball\ voucher\ benefit\ perk|a\ spikeball\ voucher\ benefit\ scheme|a\ spikeball\ voucher\ benefit\ policy|the\ spikeball\ voucher\ benefit\ plan|the\ spikeball\ voucher\ benefit\ package|the\ spikeball\ voucher\ benefits\ plan|the\ spikeball\ voucher\ benefits\ package|the\ spikeball\ voucher\ benefit\ perk|the\ spikeball\ voucher\ benefit\ scheme|spikeball\ voucher\ benefit\ today|spikeball\ voucher\ benefits\ today|spikeball\ voucher\ benefit\ now|spikeball\ voucher\ benefits\ now|spikeball\ voucher\ benefit\ plan\ today|spikeball\ voucher\ benefit\ program\ today|spikeball\ voucher\ benefit\ of\ \$400|spikeball\ voucher\ benefits\ of\ \$400|spikeball\ voucher\ benefit\ worth\ \$400|spikeball\ voucher\ benefits\ worth\ \$400|spikeball\ voucher\ benefit\ up\ to\ \$400|spikeball\ voucher\ benefits\ up\ to\ \$400|spikeball\ voucher\ benefit\ of\ \$600|spikeball\ voucher\ benefits\ of\ \$600|spikeball\ voucher\ benefit\ worth\ \$600|spikeball\ voucher\ benefits\ worth\ \$600|spikeball\ voucher\ benefit\ up\ to\ \$600|spikeball\ voucher\ benefits\ up\ to\ \$600|spikeball\ voucher\ benefit\ of\ \$800|spikeball\ voucher\ benefits\ of\ \$800|spikeball\ voucher\ benefit\ worth\ \$800|spikeball\ voucher\ benefits\ worth\ \$800|spikeball\ voucher\ benefit\ up\ to\ \$800|spikeball\ voucher\ benefits\ up\ to\ \$800|spikeball\ voucher\ benefit\ for\ dads|spikeball\ voucher\ benefits\ for\ dads|spikeball\ voucher\ benefit\ for\ fathers|spikeball\ voucher\ benefits\ for\ fathers|spikeball\ voucher\ benefits\ for\ parents|spikeball\ voucher\ benefit\ for\ crew|spikeball\ voucher\ benefits\ for\ crew|spikeball\ voucher\ benefit\ for\ aides|spikeball\ voucher\ benefits\ for\ aides|spikeball\ voucher\ benefit\ for\ temps|spikeball\ voucher\ benefits\ for\ temps|spikeball\ voucher\ benefit\ for\ helpers|spikeball\ voucher\ benefits\ for\ helpers|spikeball\ voucher\ benefit\ for\ apprentices|spikeball\ voucher\ benefits\ for\ apprentices|spikeball\ voucher\ benefit\ for\ applicants|spikeball\ voucher\ benefits\ for\ applicants|spikeball\ voucher\ benefit\ for\ candidates|spikeball\ voucher\ benefits\ for\ candidates|spikeball\ voucher\ benefit\ for\ executives|spikeball\ voucher\ benefits\ for\ executives|spikeball\ voucher\ benefit\ bonus|spikeball\ voucher\ benefits\ bonus|spikeball\ voucher\ benefit\ grant|spikeball\ voucher\ benefits\ grant|spikeball\ voucher\ benefit\ points|spikeball\ voucher\ benefits\ points|spikeball\ voucher\ benefit\ reward|spikeball\ voucher\ benefits\ reward|spikeball\ voucher\ benefit\ coverage|spikeball\ voucher\ benefits\ coverage|spikeball\ voucher\ benefit\ fund|spikeball\ voucher\ benefits\ fund|spikeball\ voucher\ benefit\ support|spikeball\ voucher\ benefits\ support|additional\ spikeball\ voucher\ benefit|additional\ spikeball\ voucher\ benefits|extra\ spikeball\ voucher\ benefit|extra\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ \$400|spikeball\ voucher\ benefits\ \$400|spikeball\ voucher\ benefit\ \$600|spikeball\ voucher\ benefits\ \$600|spikeball\ voucher\ benefit\ \$800|spikeball\ voucher\ benefits\ \$800|spikeball\ voucher\ benefit\ \$900|spikeball\ voucher\ benefits\ \$900|spikeball\ voucher\ benefit\ of\ \$900|spikeball\ voucher\ benefits\ of\ \$900|spikeball\ voucher\ benefit\ worth\ \$900|spikeball\ voucher\ benefits\ worth\ \$900|spikeball\ voucher\ benefit\ up\ to\ \$900|spikeball\ voucher\ benefits\ up\ to\ \$900|spikeball\ voucher\ benefit\ for\ moms|spikeball\ voucher\ benefits\ for\ moms|spikeball\ voucher\ benefit\ for\ mothers|spikeball\ voucher\ benefits\ for\ mothers|spikeball\ voucher\ benefit\ for\ kids|spikeball\ voucher\ benefits\ for\ kids|spikeball\ voucher\ benefit\ for\ children|spikeball\ voucher\ benefits\ for\ children|spikeball\ voucher\ benefit\ for\ seniors|spikeball\ voucher\ benefits\ for\ seniors|spikeball\ voucher\ benefit\ for\ retirees|spikeball\ voucher\ benefits\ for\ retirees|spikeball\ voucher\ benefit\ for\ veterans|spikeball\ voucher\ benefits\ for\ veterans|spikeball\ voucher\ benefit\ for\ spouses|spikeball\ voucher\ benefits\ for\ spouses|spikeball\ voucher\ benefit\ for\ partners|spikeball\ voucher\ benefits\ for\ partners|spikeball\ voucher\ benefit\ for\ families|spikeball\ voucher\ benefits\ for\ families|spikeball\ voucher\ benefit\ for\ dependents|spikeball\ voucher\ benefits\ for\ dependents|spikeball\ voucher\ benefit\ card|spikeball\ voucher\ benefits\ card|spikeball\ voucher\ benefit\ pass|spikeball\ voucher\ benefits\ pass|spikeball\ voucher\ benefit\ access|spikeball\ voucher\ benefits\ access|spikeball\ voucher\ benefit\ entry|spikeball\ voucher\ benefits\ entry|spikeball\ voucher\ benefit\ \$1000|spikeball\ voucher\ benefits\ \$1000|spikeball\ voucher\ benefit\ worth\ \$1000|spikeball\ voucher\ benefits\ worth\ \$1000|spikeball\ voucher\ benefit\ up\ to\ \$1000|spikeball\ voucher\ benefits\ up\ to\ \$1000|spikeball\ voucher\ benefit\ \$125|spikeball\ voucher\ benefits\ \$125|spikeball\ voucher\ benefit\ \$175|spikeball\ voucher\ benefits\ \$175|spikeball\ voucher\ benefit\ for\ grandparents|spikeball\ voucher\ benefits\ for\ grandparents|spikeball\ voucher\ benefit\ for\ toddlers|spikeball\ voucher\ benefits\ for\ toddlers|spikeball\ voucher\ benefit\ for\ infants|spikeball\ voucher\ benefits\ for\ infants|spikeball\ voucher\ benefit\ for\ babies|spikeball\ voucher\ benefits\ for\ babies|spikeball\ voucher\ benefit\ for\ teens|spikeball\ voucher\ benefits\ for\ teens|spikeball\ voucher\ benefit\ for\ teenagers|spikeball\ voucher\ benefits\ for\ teenagers|spikeball\ voucher\ benefit\ for\ adults|spikeball\ voucher\ benefits\ for\ adults|spikeball\ voucher\ benefit\ for\ women|spikeball\ voucher\ benefits\ for\ women|spikeball\ voucher\ benefit\ for\ men|spikeball\ voucher\ benefits\ for\ men|spikeball\ voucher\ benefit\ for\ girls|spikeball\ voucher\ benefits\ for\ girls|spikeball\ voucher\ benefit\ for\ boys|spikeball\ voucher\ benefits\ for\ boys|spikeball\ voucher\ benefit\ ticket|spikeball\ voucher\ benefits\ ticket|spikeball\ voucher\ benefits\ voucher|spikeball\ voucher\ benefit\ membership|spikeball\ voucher\ benefits\ membership|spikeball\ voucher\ benefit\ subscription|spikeball\ voucher\ benefits\ subscription|spikeball\ voucher\ benefit\ \$1500|spikeball\ voucher\ benefits\ \$1500|spikeball\ voucher\ benefit\ worth\ \$1500|spikeball\ voucher\ benefits\ worth\ \$1500|spikeball\ voucher\ benefit\ up\ to\ \$1500|spikeball\ voucher\ benefits\ up\ to\ \$1500|spikeball\ voucher\ benefit\ \$225|spikeball\ voucher\ benefits\ \$225|spikeball\ voucher\ benefit\ \$275|spikeball\ voucher\ benefits\ \$275|spikeball\ voucher\ benefit\ is\ included|spikeball\ voucher\ benefits\ are\ included|spikeball\ voucher\ benefit\ is\ provided|spikeball\ voucher\ benefits\ are\ provided|spikeball\ voucher\ benefit\ \-\ included|spikeball\ voucher\ benefits\ \-\ included|spikeball\ voucher\ benefit\ \-\ provided|spikeball\ voucher\ benefits\ \-\ provided|a\ monthly\ spikeball\ voucher\ benefit|a\ monthly\ spikeball\ voucher\ benefits|the\ monthly\ spikeball\ voucher\ benefit|spikeball\ voucher\ benefit\ per\ month|spikeball\ voucher\ benefits\ per\ month|spikeball\ voucher\ benefit\ per\ year|spikeball\ voucher\ benefits\ per\ year|spikeball\ voucher\ benefit\ \(worth\ \$100\)|spikeball\ voucher\ benefits\ \(worth\ \$100\)|spikeball\ voucher\ benefit\ \&\ more|spikeball\ voucher\ benefits\ \&\ more|spikeball\ voucher\ benefit\ from\ day\ one|spikeball\ voucher\ benefits\ from\ day\ one|spikeball\ voucher\ benefit\ for\ every\ employee|spikeball\ voucher\ benefits\ for\ every\ employee|spikeball\ voucher\ benefit\ for\ each\ employee|spikeball\ voucher\ benefits\ for\ each\ employee|spikeball\ voucher\ benefit\ for\ every\ worker|spikeball\ voucher\ benefits\ for\ every\ worker|spikeball\ voucher\ benefit\ for\ each\ worker|spikeball\ voucher\ benefits\ for\ each\ worker|spikeball\ voucher\ benefit\ for\ employee|spikeball\ voucher\ benefits\ for\ employee|spikeball\ voucher\ benefit\ for\ worker|spikeball\ voucher\ benefits\ for\ worker|spikeball\ voucher\ benefit\ for\ all\ the\ staff|spikeball\ voucher\ benefits\ for\ all\ the\ staff|spikeball\ voucher\ benefit\ for\ all\ the\ employees|spikeball\ voucher\ benefits\ for\ all\ the\ employees|spikeball\ voucher\ benefit\ perks|spikeball\ voucher\ benefits\ perks|spikeball\ voucher\ benefit\ weekly|spikeball\ voucher\ benefits\ weekly|spikeball\ voucher\ benefit\ \$700|spikeball\ voucher\ benefits\ \$700|spikeball\ voucher\ benefit\ \$500|spikeball\ voucher\ benefits\ \$500|spikeball\ voucher\ benefit\ worth\ \$950|spikeball\ voucher\ benefits\ worth\ \$950|spikeball\ voucher\ benefit\ worth\ \$700|spikeball\ voucher\ benefits\ worth\ \$700|spikeball\ voucher\ benefit\ up\ to\ \$700|spikeball\ voucher\ benefits\ up\ to\ \$700|spikeball\ voucher\ benefit\ for\ sons|spikeball\ voucher\ benefits\ for\ sons|spikeball\ voucher\ benefit\ for\ daughters|spikeball\ voucher\ benefits\ for\ daughters|spikeball\ voucher\ benefit\ for\ siblings|spikeball\ voucher\ benefits\ for\ siblings|spikeball\ voucher\ benefit\ for\ brothers|spikeball\ voucher\ benefits\ for\ brothers|spikeball\ voucher\ benefit\ for\ sisters|spikeball\ voucher\ benefits\ for\ sisters|spikeball\ voucher\ benefit\ for\ husbands|spikeball\ voucher\ benefits\ for\ husbands|spikeball\ voucher\ benefit\ for\ wives|spikeball\ voucher\ benefits\ for\ wives|spikeball\ voucher\ benefit\ for\ grandchildren|spikeball\ voucher\ benefits\ for\ grandchildren|spikeball\ voucher\ benefit\ for\ nieces|spikeball\ voucher\ benefits\ for\ nieces|spikeball\ voucher\ benefit\ for\ nephews|spikeball\ voucher\ benefits\ for\ nephews|spikeball\ voucher\ benefit\ for\ uncles|spikeball\ voucher\ benefits\ for\ uncles|spikeball\ voucher\ benefit\ for\ aunts|spikeball\ voucher\ benefits\ for\ aunts|spikeball\ voucher\ benefit\ for\ cousins|spikeball\ voucher\ benefits\ for\ cousins|spikeball\ voucher\ benefit\ wallet|spikeball\ voucher\ benefits\ wallet|spikeball\ voucher\ benefit\ gift|spikeball\ voucher\ benefits\ gift|spikeball\ voucher\ benefit\ coupon|spikeball\ voucher\ benefits\ coupon|spikeball\ voucher\ benefit\ deal|spikeball\ voucher\ benefits\ deal|spikeball\ voucher\ benefit\ credit\ card|spikeball\ voucher\ benefits\ credit\ card|spikeball\ voucher\ benefit\ gift\ card|spikeball\ voucher\ benefits\ gift\ card|spikeball\ voucher\ benefit\ \$2000|spikeball\ voucher\ benefits\ \$2000|spikeball\ voucher\ benefit\ worth\ \$2000|spikeball\ voucher\ benefits\ worth\ \$2000|spikeball\ voucher\ benefit\ up\ to\ \$2000|spikeball\ voucher\ benefits\ up\ to\ \$2000|spikeball\ voucher\ benefit\ \$325|spikeball\ voucher\ benefits\ \$325|spikeball\ voucher\ benefit\ \$375|spikeball\ voucher\ benefits\ \$375|spikeball\ voucher\ benefit…|spikeball\ voucher\ benefits…|spikeball\ voucher\ benefit\ …|spikeball\ voucher\ benefits\ …|spikeball\ voucher\ benefit\-|spikeball\ voucher\ benefits\-|spikeball\ voucher\ benefit\ \-|spikeball\ voucher\ benefits\ \-|spikeball\ voucher\ benefit–|spikeball\ voucher\ benefits–|spikeball\ voucher\ benefit—|spikeball\ voucher\ benefits—|spikeball\ voucher\ benefit\ wallet\ for\ employees|spikeball\ voucher\ benefits\ wallet\ for\ employees|spikeball\ voucher\ benefit\ wallet\ for\ staff|spikeball\ voucher\ benefits\ wallet\ for\ staff|spikeball\ voucher\ benefit\ for\ in\-laws|spikeball\ voucher\ benefits\ for\ in\-laws|spikeball\ voucher\ benefit\ for\ stepchildren|spikeball\ voucher\ benefits\ for\ stepchildren|spikeball\ voucher\ benefit\ for\ stepkids|spikeball\ voucher\ benefits\ for\ stepkids|spikeball\ voucher\ benefit\ for\ foster\ children|spikeball\ voucher\ benefits\ for\ foster\ children|spikeball\ voucher\ benefit\ for\ adopted\ children|spikeball\ voucher\ benefits\ for\ adopted\ children|spikeball\ voucher\ benefit\ for\ godchildren|spikeball\ voucher\ benefits\ for\ godchildren|spikeball\ voucher\ benefit\ for\ grandsons|spikeball\ voucher\ benefits\ for\ grandsons|spikeball\ voucher\ benefit\ for\ granddaughters|spikeball\ voucher\ benefits\ for\ granddaughters|spikeball\ voucher\ benefit\ for\ great\-grandchildren|spikeball\ voucher\ benefits\ for\ great\-grandchildren|spikeball\ voucher\ benefit\ for\ parents\-in\-law|spikeball\ voucher\ benefits\ for\ parents\-in\-law|spikeball\ voucher\ benefit\ for\ mothers\-in\-law|spikeball\ voucher\ benefits\ for\ mothers\-in\-law|spikeball\ voucher\ benefit\ for\ fathers\-in\-law|spikeball\ voucher\ benefits\ for\ fathers\-in\-law|spikeball\ voucher\ benefit\ for\ sisters\-in\-law|spikeball\ voucher\ benefits\ for\ sisters\-in\-law|spikeball\ voucher\ benefit\ for\ brothers\-in\-law|spikeball\ voucher\ benefits\ for\ brothers\-in\-law|spikeball\ voucher\ benefit\ check|spikeball\ voucher\ benefits\ check|spikeball\ voucher\ benefit\ payout|spikeball\ voucher\ benefits\ payout|spikeball\ voucher\ benefit\ app|spikeball\ voucher\ benefits\ app|spikeball\ voucher\ benefit\ portal|spikeball\ voucher\ benefits\ portal|spikeball\ voucher\ benefit\ account|spikeball\ voucher\ benefits\ account|spikeball\ voucher\ benefit\ balance|spikeball\ voucher\ benefits\ balance|spikeball\ voucher\ benefit\ \$2500|spikeball\ voucher\ benefits\ \$2500|spikeball\ voucher\ benefit\ worth\ \$2500|spikeball\ voucher\ benefits\ worth\ \$2500|spikeball\ voucher\ benefit\ up\ to\ \$2500|spikeball\ voucher\ benefits\ up\ to\ \$2500|spikeball\ voucher\ benefit\ \$100|spikeball\ voucher\ benefits\ \$100|spikeball\ voucher\ benefit\ \$425|spikeball\ voucher\ benefits\ \$425|spikeball\ voucher\ benefit\ \$475|spikeball\ voucher\ benefits\ \$475|spikeball\ voucher\ benefit\ each\ month|spikeball\ voucher\ benefits\ each\ month|spikeball\ voucher\ benefit\ every\ month|spikeball\ voucher\ benefits\ every\ month|spikeball\ voucher\ benefit\ each\ year|spikeball\ voucher\ benefits\ each\ year|spikeball\ voucher\ benefit\ every\ year|spikeball\ voucher\ benefits\ every\ year|spikeball\ voucher\ benefit\ each\ week|spikeball\ voucher\ benefits\ each\ week|spikeball\ voucher\ benefit\ every\ week|spikeball\ voucher\ benefits\ every\ week|spikeball\ voucher\ benefit\ each\ day|spikeball\ voucher\ benefits\ each\ day|spikeball\ voucher\ benefit\ every\ day|spikeball\ voucher\ benefits\ every\ day|spikeball\ voucher\ benefit\ per\ week|spikeball\ voucher\ benefits\ per\ week|spikeball\ voucher\ benefit\ per\ day|spikeball\ voucher\ benefits\ per\ day|spikeball\ voucher\ benefit;|spikeball\ voucher\ benefits;|spikeball\ voucher\ benefit,|spikeball\ voucher\ benefits,|spikeball\ voucher\ benefit\ check\ for\ employees|spikeball\ voucher\ benefits\ check\ for\ employees|spikeball\ voucher\ benefit\ account\ for\ staff|spikeball\ voucher\ benefits\ account\ for\ staff|free\ spikeball\ voucher\ benefits\ for\ all\ staff|free\ spikeball\ voucher\ benefit\ for\ all\ employees|free\ spikeball\ voucher\ benefits\ for\ all\ employees|free\ spikeball\ voucher\ benefits\ for\ team|free\ spikeball\ voucher\ benefit\ for\ volunteers|free\ spikeball\ voucher\ benefits\ for\ volunteers|free\ spikeball\ voucher\ benefit\ for\ workers|free\ spikeball\ voucher\ benefits\ for\ workers|free\ spikeball\ voucher\ benefit\ for\ everyone|free\ spikeball\ voucher\ benefits\ for\ everyone|free\ spikeball\ voucher\ benefit\ for\ team\ members|free\ spikeball\ voucher\ benefits\ for\ team\ members|free\ spikeball\ voucher\ benefit\ for\ colleagues|free\ spikeball\ voucher\ benefits\ for\ colleagues|includes\ spikeball\ voucher\ benefit\ for\ staff|includes\ spikeball\ voucher\ benefits\ for\ staff|includes\ spikeball\ voucher\ benefit\ for\ employees|includes\ spikeball\ voucher\ benefits\ for\ employees|includes\ spikeball\ voucher\ benefit\ for\ all\ staff|includes\ spikeball\ voucher\ benefits\ for\ all\ staff|includes\ spikeball\ voucher\ benefit\ for\ all\ employees|includes\ spikeball\ voucher\ benefits\ for\ all\ employees|includes\ spikeball\ voucher\ benefit\ for\ team|includes\ spikeball\ voucher\ benefits\ for\ team|includes\ spikeball\ voucher\ benefit\ for\ volunteers|includes\ spikeball\ voucher\ benefits\ for\ volunteers|includes\ spikeball\ voucher\ benefit\ for\ workers|includes\ spikeball\ voucher\ benefits\ for\ workers|includes\ spikeball\ voucher\ benefit\ for\ everyone|includes\ spikeball\ voucher\ benefits\ for\ everyone|includes\ spikeball\ voucher\ benefit\ for\ team\ members|includes\ spikeball\ voucher\ benefits\ for\ team\ members|includes\ spikeball\ voucher\ benefit\ for\ colleagues|includes\ spikeball\ voucher\ benefits\ for\ colleagues|with\ spikeball\ voucher\ benefit\ for\ staff|with\ spikeball\ voucher\ benefits\ for\ staff|with\ spikeball\ voucher\ benefit\ for\ employees|with\ spikeball\ voucher\ benefits\ for\ employees|with\ spikeball\ voucher\ benefit\ for\ all\ staff|with\ spikeball\ voucher\ benefits\ for\ all\ staff|with\ spikeball\ voucher\ benefit\ for\ all\ employees|with\ spikeball\ voucher\ benefits\ for\ all\ employees|with\ spikeball\ voucher\ benefit\ for\ team|with\ spikeball\ voucher\ benefits\ for\ team|with\ spikeball\ voucher\ benefit\ for\ volunteers|with\ spikeball\ voucher\ benefits\ for\ volunteers|with\ spikeball\ voucher\ benefit\ for\ workers|with\ spikeball\ voucher\ benefits\ for\ workers|with\ spikeball\ voucher\ benefit\ for\ everyone|with\ spikeball\ voucher\ benefits\ for\ everyone|with\ spikeball\ voucher\ benefit\ for\ team\ members|with\ spikeball\ voucher\ benefits\ for\ team\ members|with\ spikeball\ voucher\ benefit\ for\ colleagues|with\ spikeball\ voucher\ benefits\ for\ colleagues|our\ spikeball\ voucher\ benefits\ for\ employees|our\ spikeball\ voucher\ benefit\ for\ all\ staff|our\ spikeball\ voucher\ benefits\ for\ all\ staff|our\ spikeball\ voucher\ benefit\ for\ all\ employees|our\ spikeball\ voucher\ benefits\ for\ all\ employees|our\ spikeball\ voucher\ benefits\ for\ team|our\ spikeball\ voucher\ benefit\ for\ volunteers|our\ spikeball\ voucher\ benefits\ for\ volunteers|our\ spikeball\ voucher\ benefit\ for\ workers|our\ spikeball\ voucher\ benefits\ for\ workers|our\ spikeball\ voucher\ benefit\ for\ everyone|our\ spikeball\ voucher\ benefits\ for\ everyone|our\ spikeball\ voucher\ benefit\ for\ team\ members|our\ spikeball\ voucher\ benefits\ for\ team\ members|our\ spikeball\ voucher\ benefit\ for\ colleagues|our\ spikeball\ voucher\ benefits\ for\ colleagues|your\ spikeball\ voucher\ benefits\ for\ staff|your\ spikeball\ voucher\ benefit\ for\ employees|your\ spikeball\ voucher\ benefits\ for\ employees|your\ spikeball\ voucher\ benefit\ for\ all\ staff|your\ spikeball\ voucher\ benefits\ for\ all\ staff|your\ spikeball\ voucher\ benefit\ for\ all\ employees|your\ spikeball\ voucher\ benefits\ for\ all\ employees|your\ spikeball\ voucher\ benefit\ for\ team|your\ spikeball\ voucher\ benefits\ for\ team|your\ spikeball\ voucher\ benefit\ for\ volunteers|your\ spikeball\ voucher\ benefits\ for\ volunteers|your\ spikeball\ voucher\ benefit\ for\ workers|your\ spikeball\ voucher\ benefits\ for\ workers|your\ spikeball\ voucher\ benefit\ for\ everyone|your\ spikeball\ voucher\ benefits\ for\ everyone|your\ spikeball\ voucher\ benefit\ for\ team\ members|your\ spikeball\ voucher\ benefits\ for\ team\ members|your\ spikeball\ voucher\ benefit\ for\ colleagues|your\ spikeball\ voucher\ benefits\ for\ colleagues|spikeball\ voucher\ benefit\ for\ widows|spikeball\ voucher\ benefits\ for\ widows|spikeball\ voucher\ benefit\ for\ widowers|spikeball\ voucher\ benefits\ for\ widowers|spikeball\ voucher\ benefit\ for\ orphans|spikeball\ voucher\ benefits\ for\ orphans|spikeball\ voucher\ benefit\ for\ foster\ parents|spikeball\ voucher\ benefits\ for\ foster\ parents|spikeball\ voucher\ benefit\ for\ single\ parents|spikeball\ voucher\ benefits\ for\ single\ parents|spikeball\ voucher\ benefit\ for\ new\ parents|spikeball\ voucher\ benefits\ for\ new\ parents|spikeball\ voucher\ benefit\ for\ expecting\ mothers|spikeball\ voucher\ benefits\ for\ expecting\ mothers|spikeball\ voucher\ benefit\ for\ pregnant\ women|spikeball\ voucher\ benefits\ for\ pregnant\ women|spikeball\ voucher\ benefit\ helpline|spikeball\ voucher\ benefits\ helpline|spikeball\ voucher\ benefit\ hotline|spikeball\ voucher\ benefits\ hotline|spikeball\ voucher\ benefit\ center|spikeball\ voucher\ benefits\ center|spikeball\ voucher\ benefit\ centre|spikeball\ voucher\ benefits\ centre|spikeball\ voucher\ benefit\ office|spikeball\ voucher\ benefits\ office|spikeball\ voucher\ benefit\ desk|spikeball\ voucher\ benefits\ desk|spikeball\ voucher\ benefit\ line|spikeball\ voucher\ benefits\ line|spikeball\ voucher\ benefit\ \$3000|spikeball\ voucher\ benefits\ \$3000|spikeball\ voucher\ benefit\ worth\ \$3000|spikeball\ voucher\ benefits\ worth\ \$3000|spikeball\ voucher\ benefit\ up\ to\ \$3000|spikeball\ voucher\ benefits\ up\ to\ \$3000|spikeball\ voucher\ benefit\ \$525|spikeball\ voucher\ benefits\ \$525|spikeball\ voucher\ benefit\ \$575|spikeball\ voucher\ benefits\ \$575|spikeball\ voucher\ benefit\ twice\ a\ month|spikeball\ voucher\ benefits\ twice\ a\ month|spikeball\ voucher\ benefit\ twice\ a\ year|spikeball\ voucher\ benefits\ twice\ a\ year|spikeball\ voucher\ benefit\ once\ a\ month|spikeball\ voucher\ benefits\ once\ a\ month|spikeball\ voucher\ benefit\ once\ a\ year|spikeball\ voucher\ benefits\ once\ a\ year|spikeball\ voucher\ benefit\.\.|spikeball\ voucher\ benefits\.\.|free\ spikeball\-voucher\ benefit|free\ spikeball\-voucher\ benefits|includes\ spikeball\-voucher\ benefit|includes\ spikeball\-voucher\ benefits|with\ spikeball\-voucher\ benefit|with\ spikeball\-voucher\ benefits|our\ spikeball\-voucher\ benefit|our\ spikeball\-voucher\ benefits|your\ spikeball\-voucher\ benefit|your\ spikeball\-voucher\ benefits|a\ spikeball\-voucher\ benefits|the\ spikeball\-voucher\ benefit|monthly\ spikeball\-voucher\ benefit|monthly\ spikeball\-voucher\ benefits|annual\ spikeball\-voucher\ benefit|annual\ spikeball\-voucher\ benefits|generous\ spikeball\-voucher\ benefit|generous\ spikeball\-voucher\ benefits|paid\ spikeball\-voucher\ benefit|paid\ spikeball\-voucher\ benefits|spikeball\-voucher\ benefits\ for\ employees|spikeball\-voucher\ benefits\ for\ all\ staff|spikeball\-voucher\ benefits\ for\ all\ employees|spikeball\-voucher\ benefits\ for\ team|spikeball\-voucher\ benefit\ for\ volunteers|spikeball\-voucher\ benefits\ for\ volunteers|spikeball\-voucher\ benefit\ for\ workers|spikeball\-voucher\ benefits\ for\ workers|spikeball\-voucher\ benefit\ for\ everyone|spikeball\-voucher\ benefits\ for\ everyone|spikeball\-voucher\ benefit\ for\ team\ members|spikeball\-voucher\ benefits\ for\ team\ members|spikeball\-voucher\ benefit\ for\ colleagues|spikeball\-voucher\ benefits\ for\ colleagues|spikeball\-voucher\ benefit\ for\ contractors|spikeball\-voucher\ benefits\ for\ contractors|spikeball\-voucher\ benefit\ for\ interns|spikeball\-voucher\ benefits\ for\ interns|spikeball\-voucher\ benefit\ package|spikeball\-voucher\ benefits\ package|spikeball\-voucher\ benefit\ scheme|spikeball\-voucher\ benefits\ scheme|spikeball\-voucher\ benefit\ policy|spikeball\-voucher\ benefits\ policy|spikeball\-voucher\ benefit\ perk|spikeball\-voucher\ benefits\ perk|spikeball\-voucher\ benefit\ options|spikeball\-voucher\ benefits\ options|spikeball\ voucher\ benefit\ \$3500|spikeball\ voucher\ benefits\ \$3500|spikeball\ voucher\ benefit\ worth\ \$3500|spikeball\ voucher\ benefits\ worth\ \$3500|spikeball\ voucher\ benefit\ up\ to\ \$3500|spikeball\ voucher\ benefits\ up\ to\ \$3500|spikeball\ voucher\ benefit\ \$625|spikeball\ voucher\ benefits\ \$625|spikeball\ voucher\ benefit\ \$675|spikeball\ voucher\ benefits\ \$675|spikeball\ voucher\ benefit\ for\ stepparents|spikeball\ voucher\ benefits\ for\ stepparents|spikeball\ voucher\ benefit\ for\ stepmothers|spikeball\ voucher\ benefits\ for\ stepmothers|spikeball\ voucher\ benefit\ for\ stepfathers|spikeball\ voucher\ benefits\ for\ stepfathers|spikeball\ voucher\ benefit\ for\ godparents|spikeball\ voucher\ benefits\ for\ godparents|spikeball\ voucher\ benefit\ for\ godmothers|spikeball\ voucher\ benefits\ for\ godmothers|spikeball\ voucher\ benefit\ for\ godfathers|spikeball\ voucher\ benefits\ for\ godfathers|spikeball\ voucher\ benefit\ for\ boyfriends|spikeball\ voucher\ benefits\ for\ boyfriends|spikeball\ voucher\ benefit\ for\ girlfriends|spikeball\ voucher\ benefits\ for\ girlfriends|spikeball\ voucher\ benefit\ marketplace|spikeball\ voucher\ benefits\ marketplace|spikeball\ voucher\ benefit\ store|spikeball\ voucher\ benefits\ store|spikeball\ voucher\ benefit\ shop|spikeball\ voucher\ benefits\ shop|spikeball\ voucher\ benefit\ catalog|spikeball\ voucher\ benefits\ catalog|spikeball\ voucher\ benefit\ catalogue|spikeball\ voucher\ benefits\ catalogue|spikeball\ voucher\ benefit\ directory|spikeball\ voucher\ benefits\ directory|spikeball\ voucher\ benefit\ guide|spikeball\ voucher\ benefits\ guide|spikeball\ voucher\ benefit\ handbook|spikeball\ voucher\ benefits\ handbook|spikeball\ voucher\ benefit\ every\ other\ month|spikeball\ voucher\ benefits\ every\ other\ month|spikeball\ voucher\ benefit\ every\ other\ year|spikeball\ voucher\ benefits\ every\ other\ year|spikeball\ voucher\ benefit\ every\ other\ week|spikeball\ voucher\ benefits\ every\ other\ week|spikeball\ voucher\ benefit\ twice\ weekly|spikeball\ voucher\ benefits\ twice\ weekly|spikeball\ voucher\ benefit\ twice\ monthly|spikeball\ voucher\ benefits\ twice\ monthly|spikeball\ voucher\ benefit\ twice\ yearly|spikeball\ voucher\ benefits\ twice\ yearly|spikeball\ voucher\ benefit\ once\ weekly|spikeball\ voucher\ benefits\ once\ weekly|spikeball\ voucher\ benefits\.\.\.|"spikeball\ voucher\ benefit"|"spikeball\ voucher\ benefits"|'spikeball\ voucher\ benefit'|'spikeball\ voucher\ benefits'|“spikeball\ voucher\ benefit”|“spikeball\ voucher\ benefits”|‘spikeball\ voucher\ benefit’|‘spikeball\ voucher\ benefits’|\[spikeball\ voucher\ benefit\]|\[spikeball\ voucher\ benefits\]|\{spikeball\ voucher\ benefit\}|\{spikeball\ voucher\ benefits\}|«spikeball\ voucher\ benefit»|«spikeball\ voucher\ benefits»|\(spikeball\ voucher\ benefit|\(spikeball\ voucher\ benefits|\[spikeball\ voucher\ benefit|\[spikeball\ voucher\ benefits|spikeball​\ voucher\ benefit|spikeball​\ voucher\ benefits|spikeball\ voucher\ bene​fit|spikeball\ voucher\ bene​fits|spikeball‌\ voucher\ benefit|spikeball‌\ voucher\ benefits|spikeball\ voucher\ bene‌fit|spikeball\ voucher\ bene‌fits|spikeball‍\ voucher\ benefit|spikeball‍\ voucher\ benefits|spikeball\ voucher\ bene‍fit|spikeball\ voucher\ bene‍fits|spikeball­\ voucher\ benefit|spikeball­\ voucher\ benefits|spikeball\ voucher\ bene­fit|spikeball\ voucher\ bene­fits|spikeball⁠\ voucher\ benefit|spikeball⁠\ voucher\ benefits|spikeball\ voucher\ bene⁠fit|spikeball\ voucher\ bene⁠fits|spikeball﻿\ voucher\ benefit|spikeball﻿\ voucher\ benefits|spikeball\ voucher\ bene﻿fit|spikeball\ voucher\ bene﻿fits|spikeball\ voucher\ benefit\ \&\ perks|spikeball\ voucher\ benefits\ \&\ perks|spikeball\ voucher\ benefit\ \+\ perks|spikeball\ voucher\ benefits\ \+\ perks|spikeball\ voucher\ benefit\ \&\ benefits|spikeball\ voucher\ benefits\ \&\ benefits|spikeball\ voucher\ benefit\ \+\ benefits|spikeball\ voucher\ benefits\ \+\ benefits|spikeball\ voucher\ benefit\ \&\ extras|spikeball\ voucher\ benefits\ \&\ extras|spikeball\ voucher\ benefit\ \+\ extras|spikeball\ voucher\ benefits\ \+\ extras|plus\ spikeball\ voucher\ benefit|plus\ spikeball\ voucher\ benefits|plus\ spikeball\ voucher\ benefit\ program|plus\ spikeball\ voucher\ benefits\ program|also\ spikeball\ voucher\ benefit|also\ spikeball\ voucher\ benefits|also\ spikeball\ voucher\ benefit\ program|also\ spikeball\ voucher\ benefits\ program|our\ spikeball\ voucher\ benefit\ scheme|our\ spikeball\ voucher\ benefits\ scheme|our\ spikeball\ voucher\ benefit\ perk|our\ spikeball\ voucher\ benefits\ perk|your\ spikeball\ voucher\ benefits\ program|your\ spikeball\ voucher\ benefits\ plan|your\ spikeball\ voucher\ benefit\ package|your\ spikeball\ voucher\ benefits\ package|your\ spikeball\ voucher\ benefit\ scheme|your\ spikeball\ voucher\ benefits\ scheme|your\ spikeball\ voucher\ benefit\ perk|your\ spikeball\ voucher\ benefits\ perk|the\ spikeball\ voucher\ benefits\ program|the\ spikeball\ voucher\ benefits\ scheme|the\ spikeball\ voucher\ benefits\ perk|a\ spikeball\ voucher\ benefits\ scheme|a\ spikeball\ voucher\ benefits\ perk|free\ spikeball\ voucher\ benefit\ package|free\ spikeball\ voucher\ benefits\ package|free\ spikeball\ voucher\ benefit\ scheme|free\ spikeball\ voucher\ benefits\ scheme|free\ spikeball\ voucher\ benefit\ perk|free\ spikeball\ voucher\ benefits\ perk|staff\ spikeball\ voucher\ benefits\ program|staff\ spikeball\ voucher\ benefit\ plan|staff\ spikeball\ voucher\ benefits\ plan|staff\ spikeball\ voucher\ benefit\ package|staff\ spikeball\ voucher\ benefits\ package|staff\ spikeball\ voucher\ benefit\ scheme|staff\ spikeball\ voucher\ benefits\ scheme|staff\ spikeball\ voucher\ benefit\ perk|staff\ spikeball\ voucher\ benefits\ perk|employee\ spikeball\ voucher\ benefits\ plan|employee\ spikeball\ voucher\ benefit\ package|employee\ spikeball\ voucher\ benefits\ package|employee\ spikeball\ voucher\ benefit\ scheme|employee\ spikeball\ voucher\ benefits\ scheme|employee\ spikeball\ voucher\ benefit\ perk|employee\ spikeball\ voucher\ benefits\ perk|monthly\ spikeball\ voucher\ benefit\ scheme|monthly\ spikeball\ voucher\ benefits\ scheme|monthly\ spikeball\ voucher\ benefit\ perk|monthly\ spikeball\ voucher\ benefits\ perk|annual\ spikeball\ voucher\ benefits\ program|annual\ spikeball\ voucher\ benefits\ plan|annual\ spikeball\ voucher\ benefits\ package|annual\ spikeball\ voucher\ benefit\ scheme|annual\ spikeball\ voucher\ benefits\ scheme|annual\ spikeball\ voucher\ benefit\ perk|annual\ spikeball\ voucher\ benefits\ perk|generous\ spikeball\ voucher\ benefits\ plan|generous\ spikeball\ voucher\ benefits\ package|generous\ spikeball\ voucher\ benefit\ scheme|generous\ spikeball\ voucher\ benefits\ scheme|generous\ spikeball\ voucher\ benefit\ perk|generous\ spikeball\ voucher\ benefits\ perk|paid\ spikeball\ voucher\ benefit\ program|paid\ spikeball\ voucher\ benefits\ program|paid\ spikeball\ voucher\ benefit\ plan|paid\ spikeball\ voucher\ benefits\ plan|paid\ spikeball\ voucher\ benefit\ package|paid\ spikeball\ voucher\ benefits\ package|paid\ spikeball\ voucher\ benefit\ scheme|paid\ spikeball\ voucher\ benefits\ scheme|paid\ spikeball\ voucher\ benefit\ perk|paid\ spikeball\ voucher\ benefits\ perk|includes\ spikeball\ voucher\ benefit\ program|includes\ spikeball\ voucher\ benefits\ program|includes\ spikeball\ voucher\ benefit\ plan|includes\ spikeball\ voucher\ benefits\ plan|includes\ spikeball\ voucher\ benefit\ package|includes\ spikeball\ voucher\ benefits\ package|includes\ spikeball\ voucher\ benefit\ scheme|includes\ spikeball\ voucher\ benefits\ scheme|includes\ spikeball\ voucher\ benefit\ perk|includes\ spikeball\ voucher\ benefits\ perk|with\ spikeball\ voucher\ benefit\ program|with\ spikeball\ voucher\ benefits\ program|with\ spikeball\ voucher\ benefit\ plan|with\ spikeball\ voucher\ benefits\ plan|with\ spikeball\ voucher\ benefit\ package|with\ spikeball\ voucher\ benefits\ package|with\ spikeball\ voucher\ benefit\ scheme|with\ spikeball\ voucher\ benefits\ scheme|with\ spikeball\ voucher\ benefit\ perk|with\ spikeball\ voucher\ benefits\ perk|spikeball\ voucher\ benefit\ for\ fiances|spikeball\ voucher\ benefits\ for\ fiances|spikeball\ voucher\ benefit\ for\ fiancees|spikeball\ voucher\ benefits\ for\ fiancees|spikeball\ voucher\ benefit\ for\ roommates|spikeball\ voucher\ benefits\ for\ roommates|spikeball\ voucher\ benefit\ for\ housemates|spikeball\ voucher\ benefits\ for\ housemates|spikeball\ voucher\ benefit\ for\ neighbors|spikeball\ voucher\ benefits\ for\ neighbors|spikeball\ voucher\ benefit\ for\ neighbours|spikeball\ voucher\ benefits\ for\ neighbours|spikeball\ voucher\ benefit\ for\ guests|spikeball\ voucher\ benefits\ for\ guests|spikeball\ voucher\ benefit\ for\ visitors|spikeball\ voucher\ benefits\ for\ visitors|spikeball\ voucher\ benefit\ lounge|spikeball\ voucher\ benefits\ lounge|spikeball\ voucher\ benefit\ room|spikeball\ voucher\ benefits\ room|spikeball\ voucher\ benefit\ space|spikeball\ voucher\ benefits\ space|spikeball\ voucher\ benefit\ area|spikeball\ voucher\ benefits\ area|spikeball\ voucher\ benefit\ zone|spikeball\ voucher\ benefits\ zone|spikeball\ voucher\ benefit\ corner|spikeball\ voucher\ benefits\ corner|spikeball\ voucher\ benefit\ hub|spikeball\ voucher\ benefits\ hub|spikeball\ voucher\ benefit\ club|spikeball\ voucher\ benefits\ club|spikeball\ voucher\ benefit\ \$4000|spikeball\ voucher\ benefits\ \$4000|spikeball\ voucher\ benefit\ worth\ \$4000|spikeball\ voucher\ benefits\ worth\ \$4000|spikeball\ voucher\ benefit\ up\ to\ \$4000|spikeball\ voucher\ benefits\ up\ to\ \$4000|spikeball\ voucher\ benefit\ \$725|spikeball\ voucher\ benefits\ \$725|spikeball\ voucher\ benefit\ \$775|spikeball\ voucher\ benefits\ \$775|spikeball\ voucher\ benefit\ every\ fortnight|spikeball\ voucher\ benefits\ every\ fortnight|spikeball\ voucher\ benefit\ fortnightly|spikeball\ voucher\ benefits\ fortnightly|spikeball\ voucher\ benefit\ biweekly|spikeball\ voucher\ benefits\ biweekly|spikeball\ voucher\ benefit\ every\ two\ weeks|spikeball\ voucher\ benefits\ every\ two\ weeks|spikeball\ voucher\ benefit\ every\ two\ months|spikeball\ voucher\ benefits\ every\ two\ months|spikeball\ voucher\ benefit\~|spikeball\ voucher\ benefits\~|spikeball\ voucher\ benefit\*|spikeball\ voucher\ benefits\*|spikeball\ voucher\ benefit\ for\ landlords|spikeball\ voucher\ benefits\ for\ landlords|spikeball\ voucher\ benefit\ for\ landladies|spikeball\ voucher\ benefits\ for\ landladies|spikeball\ voucher\ benefit\ for\ tenants|spikeball\ voucher\ benefits\ for\ tenants|spikeball\ voucher\ benefit\ for\ renters|spikeball\ voucher\ benefits\ for\ renters|spikeball\ voucher\ benefit\ for\ homeowners|spikeball\ voucher\ benefits\ for\ homeowners|spikeball\ voucher\ benefit\ for\ residents|spikeball\ voucher\ benefits\ for\ residents|spikeball\ voucher\ benefit\ for\ occupants|spikeball\ voucher\ benefits\ for\ occupants|spikeball\ voucher\ benefit\ for\ dwellers|spikeball\ voucher\ benefits\ for\ dwellers|spikeball\ voucher\ benefit\ for\ lodgers|spikeball\ voucher\ benefits\ for\ lodgers|spikeball\ voucher\ benefit\ for\ boarders|spikeball\ voucher\ benefits\ for\ boarders|spikeball\ voucher\ benefit\ arena|spikeball\ voucher\ benefits\ arena|spikeball\ voucher\ benefit\ stadium|spikeball\ voucher\ benefits\ stadium|spikeball\ voucher\ benefit\ venue|spikeball\ voucher\ benefits\ venue|spikeball\ voucher\ benefit\ campus|spikeball\ voucher\ benefits\ campus|spikeball\ voucher\ benefit\ facility|spikeball\ voucher\ benefits\ facility|spikeball\ voucher\ benefit\ complex|spikeball\ voucher\ benefits\ complex|spikeball\ voucher\ benefit\ pavilion|spikeball\ voucher\ benefits\ pavilion|spikeball\ voucher\ benefit\ terrace|spikeball\ voucher\ benefits\ terrace|spikeball\ voucher\ benefit\ balcony|spikeball\ voucher\ benefits\ balcony|spikeball\ voucher\ benefit\ deck|spikeball\ voucher\ benefits\ deck|spikeball\ voucher\ benefit\ patio|spikeball\ voucher\ benefits\ patio|spikeball\ voucher\ benefit\ \$4500|spikeball\ voucher\ benefits\ \$4500|spikeball\ voucher\ benefit\ worth\ \$4500|spikeball\ voucher\ benefits\ worth\ \$4500|spikeball\ voucher\ benefit\ up\ to\ \$4500|spikeball\ voucher\ benefits\ up\ to\ \$4500|spikeball\ voucher\ benefit\ \$825|spikeball\ voucher\ benefits\ \$825|spikeball\ voucher\ benefit\ \$875|spikeball\ voucher\ benefits\ \$875|spikeball\ voucher\ benefit\ each\ quarter|spikeball\ voucher\ benefits\ each\ quarter|spikeball\ voucher\ benefit\ per\ quarter|spikeball\ voucher\ benefits\ per\ quarter|spikeball\ voucher\ benefit\ every\ semester|spikeball\ voucher\ benefits\ every\ semester|spikeball\ voucher\ benefit\ each\ semester|spikeball\ voucher\ benefits\ each\ semester|spikeball\ voucher\ benefit\ per\ semester|spikeball\ voucher\ benefits\ per\ semester|spikeball\ voucher\ benefit\ every\ trimester|spikeball\ voucher\ benefits\ every\ trimester|spikeball\ voucher\ benefit\^|spikeball\ voucher\ benefits\^|spikeball\ voucher\ benefit\#|spikeball\ voucher\ benefits\#|spikeball\ voucher\ benefit@|spikeball\ voucher\ benefits@|•spikeball\ voucher\ benefit|•spikeball\ voucher\ benefits|\*\ spikeball\ voucher\ benefit|\*\ spikeball\ voucher\ benefits|>\ spikeball\ voucher\ benefit|>\ spikeball\ voucher\ benefits|—\ spikeball\ voucher\ benefit|—\ spikeball\ voucher\ benefits|–\ spikeball\ voucher\ benefit|–\ spikeball\ voucher\ benefits|enjoy\ spikeball\ voucher\ benefit|enjoy\ spikeball\ voucher\ benefits|enjoy\ spikeball\ voucher\ benefit\ program|enjoy\ spikeball\ voucher\ benefits\ program|get\ spikeball\ voucher\ benefit|get\ spikeball\ voucher\ benefits|get\ spikeball\ voucher\ benefit\ program|get\ spikeball\ voucher\ benefits\ program|receive\ spikeball\ voucher\ benefit|receive\ spikeball\ voucher\ benefits|receive\ spikeball\ voucher\ benefit\ program|receive\ spikeball\ voucher\ benefits\ program|offering\ spikeball\ voucher\ benefit|offering\ spikeball\ voucher\ benefits|offering\ spikeball\ voucher\ benefit\ program|offering\ spikeball\ voucher\ benefits\ program|providing\ spikeball\ voucher\ benefit|providing\ spikeball\ voucher\ benefits|providing\ spikeball\ voucher\ benefit\ program|providing\ spikeball\ voucher\ benefits\ program|featuring\ spikeball\ voucher\ benefit|featuring\ spikeball\ voucher\ benefits|featuring\ spikeball\ voucher\ benefit\ program|featuring\ spikeball\ voucher\ benefits\ program|spikeball\ voucher\ benefit\ \&\ rewards|spikeball\ voucher\ benefits\ \&\ rewards|spikeball\ voucher\ benefit\ \+\ rewards|spikeball\ voucher\ benefits\ \+\ rewards|spikeball\ voucher\ benefit\ \&\ savings|spikeball\ voucher\ benefits\ \&\ savings|spikeball\ voucher\ benefit\ \+\ savings|spikeball\ voucher\ benefits\ \+\ savings|spikeball\ voucher\ benefit\ \&\ discounts|spikeball\ voucher\ benefits\ \&\ discounts|spikeball\ voucher\ benefit\ \+\ discounts|spikeball\ voucher\ benefits\ \+\ discounts|‹spikeball\ voucher\ benefit›|‹spikeball\ voucher\ benefits›|„spikeball\ voucher\ benefit“|„spikeball\ voucher\ benefits“|〈spikeball\ voucher\ benefit〉|〈spikeball\ voucher\ benefits〉|​spikeball\ voucher\ benefit|​spikeball\ voucher\ benefits|spikeball\ voucher\ benefit​|spikeball\ voucher\ benefits​|⁠spikeball\ voucher\ benefit|⁠spikeball\ voucher\ benefits|spikeball\ voucher\ benefit⁠|spikeball\ voucher\ benefits⁠|﻿spikeball\ voucher\ benefit|﻿spikeball\ voucher\ benefits|spikeball\ voucher\ benefit﻿|spikeball\ voucher\ benefits﻿|great\ spikeball\ voucher\ benefit|great\ spikeball\ voucher\ benefits|great\ spikeball\ voucher\ benefit\ program|discounted\ spikeball\ voucher\ benefit|discounted\ spikeball\ voucher\ benefits|discounted\ spikeball\ voucher\ benefit\ program|employer\-paid\ spikeball\ voucher\ benefit|employer\-paid\ spikeball\ voucher\ benefits|employer\-paid\ spikeball\ voucher\ benefit\ program|company\-paid\ spikeball\ voucher\ benefit|company\-paid\ spikeball\ voucher\ benefits|company\-paid\ spikeball\ voucher\ benefit\ program|exclusive\ spikeball\ voucher\ benefit|exclusive\ spikeball\ voucher\ benefits|exclusive\ spikeball\ voucher\ benefit\ program|premium\ spikeball\ voucher\ benefit|premium\ spikeball\ voucher\ benefits|premium\ spikeball\ voucher\ benefit\ program|spikeball\ voucher\ benefit\ after\ probation|spikeball\ voucher\ benefits\ after\ probation|spikeball\ voucher\ benefit\ for\ part\-time\ employees|spikeball\ voucher\ benefits\ for\ part\-time\ employees|spikeball\ voucher\ benefit\ for\ full\-time\ employees|spikeball\ voucher\ benefits\ for\ full\-time\ employees|spikeball\ voucher\ benefit\?\?|spikeball\ voucher\ benefits\?\?|spikeball\ voucher\ benefits!\?|spikeball\ voucher\ benefit\ for\ customers|spikeball\ voucher\ benefits\ for\ customers|spikeball\ voucher\ benefit\ for\ clients|spikeball\ voucher\ benefits\ for\ clients|spikeball\ voucher\ benefits\ for\ members|spikeball\ voucher\ benefit\ for\ subscribers|spikeball\ voucher\ benefits\ for\ subscribers|spikeball\ voucher\ benefit\ for\ patrons|spikeball\ voucher\ benefits\ for\ patrons|spikeball\ voucher\ benefit\ for\ shoppers|spikeball\ voucher\ benefits\ for\ shoppers|spikeball\ voucher\ benefit\ for\ buyers|spikeball\ voucher\ benefits\ for\ buyers|spikeball\ voucher\ benefit\ for\ users|spikeball\ voucher\ benefits\ for\ users|spikeball\ voucher\ benefit\ studio|spikeball\ voucher\ benefits\ studio|spikeball\ voucher\ benefit\ gymnasium|spikeball\ voucher\ benefits\ gymnasium|spikeball\ voucher\ benefit\ courtyard|spikeball\ voucher\ benefits\ courtyard|spikeball\ voucher\ benefit\ garden|spikeball\ voucher\ benefits\ garden|spikeball\ voucher\ benefit\ rooftop|spikeball\ voucher\ benefits\ rooftop|spikeball\ voucher\ benefit\ clubhouse|spikeball\ voucher\ benefits\ clubhouse|spikeball\ voucher\ benefit\ lodge|spikeball\ voucher\ benefits\ lodge|spikeball\ voucher\ benefit\ resort|spikeball\ voucher\ benefits\ resort|spikeball\ voucher\ benefit\ \$5000|spikeball\ voucher\ benefits\ \$5000|spikeball\ voucher\ benefit\ worth\ \$5000|spikeball\ voucher\ benefits\ worth\ \$5000|spikeball\ voucher\ benefit\ up\ to\ \$5000|spikeball\ voucher\ benefits\ up\ to\ \$5000|spikeball\ voucher\ benefit\ \$925|spikeball\ voucher\ benefits\ \$925|spikeball\ voucher\ benefit\ \$975|spikeball\ voucher\ benefits\ \$975|spikeball\ voucher\ benefit\ per\ annum|spikeball\ voucher\ benefits\ per\ annum|spikeball\ voucher\ benefit\ each\ trimester|spikeball\ voucher\ benefits\ each\ trimester|spikeball\ voucher\ benefit\ per\ trimester|spikeball\ voucher\ benefits\ per\ trimester|spikeball\ voucher\ benefit\ every\ academic\ year|spikeball\ voucher\ benefits\ every\ academic\ year|spikeball\ voucher\ benefit\ each\ academic\ year|spikeball\ voucher\ benefits\ each\ academic\ year|claim\ spikeball\ voucher\ benefit|claim\ spikeball\ voucher\ benefits|redeem\ spikeball\ voucher\ benefit|redeem\ spikeball\ voucher\ benefits|unlock\ spikeball\ voucher\ benefit|unlock\ spikeball\ voucher\ benefits|access\ spikeball\ voucher\ benefit|access\ spikeball\ voucher\ benefits|explore\ spikeball\ voucher\ benefit|explore\ spikeball\ voucher\ benefits|discover\ spikeball\ voucher\ benefit|discover\ spikeball\ voucher\ benefits|spikeball\ voucher\ benefit\ \&\ bonuses|spikeball\ voucher\ benefits\ \&\ bonuses|spikeball\ voucher\ benefit\ \+\ bonuses|spikeball\ voucher\ benefits\ \+\ bonuses|spikeball\ voucher\ benefit\ \&\ offers|spikeball\ voucher\ benefits\ \&\ offers|spikeball\ voucher\ benefit\ \+\ offers|spikeball\ voucher\ benefits\ \+\ offers|spikeball\ voucher\ benefit\ \&\ deals|spikeball\ voucher\ benefits\ \&\ deals|spikeball\ voucher\ benefit\ \+\ deals|spikeball\ voucher\ benefits\ \+\ deals|《spikeball\ voucher\ benefit》|《spikeball\ voucher\ benefits》|「spikeball\ voucher\ benefit」|「spikeball\ voucher\ benefits」|【spikeball\ voucher\ benefit】|【spikeball\ voucher\ benefits】|spikeball\ voucher\ benefit%|spikeball\ voucher\ benefits%|spikeball\ voucher\ benefit\ worth\ \$5001|spikeball\ voucher\ benefits\ worth\ \$5001|spikeball\ voucher\ benefit\ worth\ \$5002|redeem\ spikeball\ voucher\ benefit\ program|redeem\ spikeball\ voucher\ benefits\ program|redeem\ spikeball\ voucher\ benefit\ plan|spikeball\ voucher\ benefit\ program\ worth\ \$580|spikeball\ voucher\ benefits\ program\ worth\ \$580|spikeball\ voucher\ benefit\ plan\ worth\ \$580|festive\ spikeball\ voucher\ benefit|festive\ spikeball\ voucher\ benefits|festive\ spikeball\ voucher\ benefit\ program|spikeball\ voucher\ benefit\ opt\-in|spikeball\ voucher\ benefits\ opt\-in|spikeball\ voucher\ benefit\ opt\ in|spikeball\ voucher\ benefit\ subject\ to\ policy|spikeball\ voucher\ benefits\ subject\ to\ policy|spikeball\ voucher\ benefit\ \$999|spikeball\ voucher\ benefits\ \$999|spikeball\ voucher\ benefit\ worth\ \$999|the\ spikeball\ voucher\ benefit\ provided|the\ spikeball\ voucher\ benefits\ provided|claim\ spikeball\ voucher\ benefit\ program|spikeball\ voucher\ benefit\ program\ \$580|spikeball\ voucher\ benefit\ worth\ \$5001\.|spikeball\ voucher\ benefit\ for\ gig\-workers|spikeball\ voucher\ benefit\ for\ shift\-workers|spikeball\ voucher\ benefit\ program\ onsite|spikeball\ voucher\ benefits\ program\ onsite|spikeball\ voucher\ benefit\ plan\ onsite|spikeball\ voucher\ benefit\ package\ onsite|spikeball\ voucher\ benefit\ program\ on\-site|spikeball\ voucher\ benefits\ program\ on\-site|spikeball\ voucher\ benefit\ worth\ \$5003|spikeball\ voucher\ benefits\ worth\ \$5003|spikeball\ voucher\ benefit\ worth\ \$5004|spikeball\ voucher\ benefit\ worth\ having|spikeball\ voucher\ benefits\ worth\ having|spikeball\ voucher\ benefit—included|spikeball\ voucher\ benefits—included|spikeball\ voucher\ benefit\ \-\ program|spikeball\ voucher\ benefits\ \-\ program|spikeball\ voucher\ benefit\ —\ program|spikeball\ voucher\ benefits\ —\ program|spikeball\ voucher\ benefit\ \-\ plan|spikeball\ voucher\ benefit\ —\ plan|spikeball\ voucher\ benefit\ \-\ package|spikeball\ voucher\ benefit\ —\ included|spikeball\ ﻿voucher\ benefit|spikeball\ ﻿\ voucher\ benefit|spikeball\ voucher\ ﻿benefit|spikeball\ voucher\ ﻿\ benefits|spikeball\ voucher\ benefit﻿program|spikeball\ voucher\ benefits﻿program|spikeball\ voucher\ benefit​program|spikeball\ voucher\ benefit\ ​program|spikeball\ voucher\ benefit\ worth\ \$5003\.|spikeball\ voucher\ benefit\ program\ worth\ \$581|redeem\ spikeball\ voucher\ benefit\ package|claim\ spikeball\ voucher\ benefit\ plan|spikeball\ voucher\ benefit\ program\ hybrid|spikeball\ voucher\ benefit\ plan\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5005|spikeball\ voucher\ benefits\ worth\ \$5005|spikeball\ voucher\ benefit\ worth\ \$5006|spikeball\ voucher\ benefit\ worth\ claiming|spikeball\ voucher\ benefits\ worth\ claiming|spikeball\ voucher\ benefit–included|spikeball\ voucher\ benefits–included|spikeball\ voucher\ benefit\ \-\ scheme|spikeball\ voucher\ benefit\ —\ scheme|spikeball\ voucher\ benefit\ \-\ policy|spikeball\ voucher\ benefit﻿plan|spikeball\ voucher\ benefits﻿plan|spikeball\ voucher\ benefit​plan|spikeball\ voucher\ benefit\ ​plan|spikeball\ voucher\ ﻿benefits|spikeball\ voucher\ benefit\ ﻿program|spikeball\ voucher\ benefits\ ﻿\ program|redeem\ spikeball\ voucher\ benefit\ scheme|claim\ spikeball\ voucher\ benefit\ package|spikeball\ voucher\ benefit\ program\ worth\ \$582|spikeball\ voucher\ benefit\ plan\ worth\ \$582|spikeball\ voucher\ benefit\ package\ hybrid|spikeball\ voucher\ benefits\ program\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5005\.|spikeball\ voucher\ benefit\ worth\ \$5007|spikeball\ voucher\ benefits\ worth\ \$5007|spikeball\ voucher\ benefit\ worth\ \$5008|spikeball\ voucher\ benefit\ worth\ redeeming|spikeball\ voucher\ benefits\ worth\ redeeming|spikeball\ voucher\ benefit–scheme|spikeball\ voucher\ benefits–scheme|spikeball\ voucher\ benefit\ \-\ offer|spikeball\ voucher\ benefit\ —\ offer|spikeball\ voucher\ benefit\ \-\ perk|spikeball\ voucher\ benefit\ —\ perk|spikeball\ voucher\ benefit﻿package|spikeball\ voucher\ benefits﻿package|spikeball\ voucher\ benefit​package|spikeball\ voucher\ benefit\ ​package|spikeball\ voucher\ benefit\ ﻿package|spikeball\ voucher\ benefits\ ﻿\ package|redeem\ spikeball\ voucher\ benefits\ scheme|claim\ spikeball\ voucher\ benefits\ package|spikeball\ voucher\ benefit\ package\ worth\ \$583|spikeball\ voucher\ benefit\ scheme\ worth\ \$583|spikeball\ voucher\ benefit\ for\ temporary\ workers|spikeball\ voucher\ benefits\ for\ temporary\ workers|spikeball\ voucher\ benefit\ scheme\ hybrid|spikeball\ voucher\ benefits\ package\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5007\.|spikeball\ voucher\ benefit\ worth\ \$5009|spikeball\ voucher\ benefits\ worth\ \$5009|spikeball\ voucher\ benefit\ worth\ \$5010|spikeball\ voucher\ benefit\ worth\ taking|spikeball\ voucher\ benefits\ worth\ taking|spikeball\ voucher\ benefit–offer|spikeball\ voucher\ benefits–offer|spikeball\ voucher\ benefit\ \-\ bonus|spikeball\ voucher\ benefit\ —\ bonus|spikeball\ voucher\ benefit\ \-\ reward|spikeball\ voucher\ benefit\ —\ reward|spikeball\ voucher\ benefit﻿scheme|spikeball\ voucher\ benefits﻿scheme|spikeball\ voucher\ benefit​scheme|spikeball\ voucher\ benefit\ ​scheme|spikeball\ voucher\ benefit\ ﻿scheme|spikeball\ voucher\ benefits\ ﻿\ scheme|redeem\ spikeball\ voucher\ benefits\ plan|claim\ spikeball\ voucher\ benefits\ scheme|spikeball\ voucher\ benefit\ plan\ worth\ \$584|spikeball\ voucher\ benefit\ program\ worth\ \$584|spikeball\ voucher\ benefit\ for\ casual\ workers|spikeball\ voucher\ benefits\ for\ casual\ workers|spikeball\ voucher\ benefit\ policy\ hybrid|spikeball\ voucher\ benefits\ scheme\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5009\.|spikeball\ voucher\ benefit\ worth\ \$5011|spikeball\ voucher\ benefits\ worth\ \$5011|spikeball\ voucher\ benefit\ worth\ \$5012|spikeball\ voucher\ benefit\ worth\ using|spikeball\ voucher\ benefits\ worth\ using|spikeball\ voucher\ benefit–perk|spikeball\ voucher\ benefits–perk|spikeball\ voucher\ benefit\ \-\ gift|spikeball\ voucher\ benefit\ —\ gift|spikeball\ voucher\ benefit\ \-\ grant|spikeball\ voucher\ benefit\ —\ grant|spikeball\ voucher\ benefit﻿policy|spikeball\ voucher\ benefits﻿policy|spikeball\ voucher\ benefit​policy|spikeball\ voucher\ benefit\ ​policy|spikeball\ voucher\ benefit\ ﻿policy|spikeball\ voucher\ benefits\ ﻿\ policy|redeem\ spikeball\ voucher\ benefits\ package|claim\ spikeball\ voucher\ benefits\ plan|spikeball\ voucher\ benefit\ scheme\ worth\ \$585|spikeball\ voucher\ benefit\ package\ worth\ \$585|spikeball\ voucher\ benefit\ for\ agency\ workers|spikeball\ voucher\ benefits\ for\ agency\ workers|spikeball\ voucher\ benefit\ offer\ hybrid|spikeball\ voucher\ benefits\ policy\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5011\.|spikeball\ voucher\ benefit\ worth\ \$5013|spikeball\ voucher\ benefits\ worth\ \$5013|spikeball\ voucher\ benefit\ worth\ \$5014|spikeball\ voucher\ benefit\ worth\ keeping|spikeball\ voucher\ benefits\ worth\ keeping|spikeball\ voucher\ benefit–reward|spikeball\ voucher\ benefits–reward|spikeball\ voucher\ benefit\ \-\ award|spikeball\ voucher\ benefit\ —\ award|spikeball\ voucher\ benefit\ \-\ prize|spikeball\ voucher\ benefit\ —\ prize|spikeball\ voucher\ benefit﻿offer|spikeball\ voucher\ benefits﻿offer|spikeball\ voucher\ benefit​offer|spikeball\ voucher\ benefit\ ​offer|spikeball\ voucher\ benefit\ ﻿offer|spikeball\ voucher\ benefits\ ﻿\ offer|redeem\ spikeball\ voucher\ benefit\ policy|claim\ spikeball\ voucher\ benefit\ offer|spikeball\ voucher\ benefit\ policy\ worth\ \$586|spikeball\ voucher\ benefit\ offer\ worth\ \$586|spikeball\ voucher\ benefit\ for\ freelance\ workers|spikeball\ voucher\ benefits\ for\ freelance\ workers|spikeball\ voucher\ benefit\ bonus\ hybrid|spikeball\ voucher\ benefits\ reward\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5013\.|spikeball\ voucher\ benefit\ worth\ \$5015|spikeball\ voucher\ benefits\ worth\ \$5015|spikeball\ voucher\ benefit\ worth\ \$5016|spikeball\ voucher\ benefit\ worth\ retaining|spikeball\ voucher\ benefits\ worth\ retaining|spikeball\ voucher\ benefit–award|spikeball\ voucher\ benefits–award|spikeball\ voucher\ benefit\ \-\ stipend|spikeball\ voucher\ benefit\ —\ stipend|spikeball\ voucher\ benefit\ \-\ allowance|spikeball\ voucher\ benefit\ —\ allowance|spikeball\ voucher\ benefit﻿bonus|spikeball\ voucher\ benefits﻿bonus|spikeball\ voucher\ benefit​bonus|spikeball\ voucher\ benefit\ ​bonus|spikeball\ voucher\ benefit\ ﻿bonus|spikeball\ voucher\ benefits\ ﻿\ bonus|redeem\ spikeball\ voucher\ benefit\ bonus|claim\ spikeball\ voucher\ benefit\ voucher|spikeball\ voucher\ benefit\ bonus\ worth\ \$587|spikeball\ voucher\ benefit\ voucher\ worth\ \$587|spikeball\ voucher\ benefit\ for\ salaried\ workers|spikeball\ voucher\ benefits\ for\ salaried\ workers|spikeball\ voucher\ benefit\ voucher\ hybrid|spikeball\ voucher\ benefits\ bonus\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5015\.|spikeball\ voucher\ benefit\ worth\ \$5017|spikeball\ voucher\ benefits\ worth\ \$5017|spikeball\ voucher\ benefit\ worth\ \$5018|spikeball\ voucher\ benefit\ worth\ collecting|spikeball\ voucher\ benefits\ worth\ collecting|spikeball\ voucher\ benefit–prize|spikeball\ voucher\ benefits–prize|spikeball\ voucher\ benefit\ \-\ voucher|spikeball\ voucher\ benefit\ —\ voucher|spikeball\ voucher\ benefit\ \-\ ticket|spikeball\ voucher\ benefit\ —\ ticket|spikeball\ voucher\ benefit﻿voucher|spikeball\ voucher\ benefits﻿voucher|spikeball\ voucher\ benefit​voucher|spikeball\ voucher\ benefit\ ​voucher|spikeball\ voucher\ benefit\ ﻿voucher|spikeball\ voucher\ benefits\ ﻿\ voucher|redeem\ spikeball\ voucher\ benefit\ voucher|claim\ spikeball\ voucher\ benefit\ ticket|spikeball\ voucher\ benefit\ voucher\ worth\ \$588|spikeball\ voucher\ benefit\ ticket\ worth\ \$588|spikeball\ voucher\ benefit\ ticket\ hybrid|spikeball\ voucher\ benefits\ voucher\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5017\.|spikeball\ voucher\ benefit\ worth\ \$5019|spikeball\ voucher\ benefits\ worth\ \$5019|spikeball\ voucher\ benefit\ worth\ \$5020|spikeball\ voucher\ benefit\ worth\ gathering|spikeball\ voucher\ benefits\ worth\ gathering|spikeball\ voucher\ benefit–ticket|spikeball\ voucher\ benefits–ticket|spikeball\ voucher\ benefit\ \-\ pass|spikeball\ voucher\ benefit\ —\ pass|spikeball\ voucher\ benefit\ \-\ credit|spikeball\ voucher\ benefit\ —\ credit|spikeball\ voucher\ benefit﻿ticket|spikeball\ voucher\ benefits﻿ticket|spikeball\ voucher\ benefit​ticket|spikeball\ voucher\ benefit\ ​ticket|spikeball\ voucher\ benefit\ ﻿ticket|spikeball\ voucher\ benefits\ ﻿\ ticket|redeem\ spikeball\ voucher\ benefit\ ticket|claim\ spikeball\ voucher\ benefit\ pass|spikeball\ voucher\ benefit\ pass\ worth\ \$589|spikeball\ voucher\ benefit\ credit\ worth\ \$589|spikeball\ voucher\ benefit\ pass\ hybrid|spikeball\ voucher\ benefits\ ticket\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5019\.|spikeball\ voucher\ benefit\ worth\ \$5021|spikeball\ voucher\ benefits\ worth\ \$5021|spikeball\ voucher\ benefit\ worth\ \$5022|spikeball\ voucher\ benefit\ worth\ harvesting|spikeball\ voucher\ benefits\ worth\ harvesting|spikeball\ voucher\ benefit–pass|spikeball\ voucher\ benefits–pass|spikeball\ voucher\ benefit\ \-\ rental|spikeball\ voucher\ benefit\ —\ rental|spikeball\ voucher\ benefit﻿pass|spikeball\ voucher\ benefits﻿pass|spikeball\ voucher\ benefit​pass|spikeball\ voucher\ benefit\ ​pass|spikeball\ voucher\ benefit\ ﻿pass|spikeball\ voucher\ benefits\ ﻿\ pass|redeem\ spikeball\ voucher\ benefit\ pass|claim\ spikeball\ voucher\ benefit\ allowance|spikeball\ voucher\ benefit\ allowance\ worth\ \$590|spikeball\ voucher\ benefit\ rental\ worth\ \$590|spikeball\ voucher\ benefit\ for\ permanent\ workers|spikeball\ voucher\ benefits\ for\ permanent\ workers|spikeball\ voucher\ benefit\ allowance\ hybrid|spikeball\ voucher\ benefits\ pass\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5021\.|spikeball\ voucher\ benefit\ worth\ \$5023|spikeball\ voucher\ benefits\ worth\ \$5023|spikeball\ voucher\ benefit\ worth\ \$5024|spikeball\ voucher\ benefit\ worth\ storing|spikeball\ voucher\ benefits\ worth\ storing|spikeball\ voucher\ benefit–rental|spikeball\ voucher\ benefits–rental|spikeball\ voucher\ benefit\ \-\ lease|spikeball\ voucher\ benefit\ —\ lease|spikeball\ voucher\ benefit\ \-\ hire|spikeball\ voucher\ benefit\ —\ hire|spikeball\ voucher\ benefit﻿rental|spikeball\ voucher\ benefits﻿rental|spikeball\ voucher\ benefit​rental|spikeball\ voucher\ benefit\ ​rental|spikeball\ voucher\ benefit\ ﻿rental|spikeball\ voucher\ benefits\ ﻿\ rental|redeem\ spikeball\ voucher\ benefit\ rental|claim\ spikeball\ voucher\ benefit\ lease|spikeball\ voucher\ benefit\ lease\ worth\ \$591|spikeball\ voucher\ benefit\ hire\ worth\ \$591|spikeball\ voucher\ benefit\ for\ union\ workers|spikeball\ voucher\ benefits\ for\ union\ workers|spikeball\ voucher\ benefit\ lease\ hybrid|spikeball\ voucher\ benefits\ rental\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5023\.|spikeball\ voucher\ benefit\ worth\ \$5025|spikeball\ voucher\ benefits\ worth\ \$5025|spikeball\ voucher\ benefit\ worth\ \$5026|spikeball\ voucher\ benefit\ worth\ banking|spikeball\ voucher\ benefits\ worth\ banking|spikeball\ voucher\ benefit–lease|spikeball\ voucher\ benefits–lease|spikeball\ voucher\ benefit\ \-\ deposit|spikeball\ voucher\ benefit\ —\ deposit|spikeball\ voucher\ benefit\ \-\ subsidy|spikeball\ voucher\ benefit\ —\ subsidy|spikeball\ voucher\ benefit﻿lease|spikeball\ voucher\ benefits﻿lease|spikeball\ voucher\ benefit​lease|spikeball\ voucher\ benefit\ ​lease|spikeball\ voucher\ benefit\ ﻿lease|spikeball\ voucher\ benefits\ ﻿\ lease|redeem\ spikeball\ voucher\ benefit\ lease|claim\ spikeball\ voucher\ benefit\ deposit|spikeball\ voucher\ benefit\ deposit\ worth\ \$592|spikeball\ voucher\ benefit\ subsidy\ worth\ \$592|spikeball\ voucher\ benefit\ for\ night\ workers|spikeball\ voucher\ benefits\ for\ night\ workers|spikeball\ voucher\ benefit\ deposit\ hybrid|spikeball\ voucher\ benefits\ lease\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5025\.|spikeball\ voucher\ benefit\ worth\ \$5027|spikeball\ voucher\ benefits\ worth\ \$5027|spikeball\ voucher\ benefit\ worth\ \$5028|spikeball\ voucher\ benefit\ worth\ saving|spikeball\ voucher\ benefits\ worth\ saving|spikeball\ voucher\ benefit–deposit|spikeball\ voucher\ benefits–deposit|spikeball\ voucher\ benefit﻿deposit|spikeball\ voucher\ benefits﻿deposit|spikeball\ voucher\ benefit​deposit|spikeball\ voucher\ benefit\ ​deposit|spikeball\ voucher\ benefit\ ﻿deposit|spikeball\ voucher\ benefits\ ﻿\ deposit|redeem\ spikeball\ voucher\ benefit\ deposit|spikeball\ voucher\ benefit\ lease\ worth\ \$593|spikeball\ voucher\ benefit\ credit\ worth\ \$593|spikeball\ voucher\ benefit\ for\ day\ workers|spikeball\ voucher\ benefits\ for\ day\ workers|spikeball\ voucher\ benefits\ deposit\ hybrid|spikeball\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
