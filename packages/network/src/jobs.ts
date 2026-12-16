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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ program|heptathlon\ pass\ provided\ benefit|heptathlon\ pass\ allowance\ benefit|heptathlon\ pass\ stipend\ benefit|heptathlon\ pass\ coverage\ benefit|heptathlon\ pass\ perk\ benefit\ program|heptathlon\ pass\ access\ benefit\ program|heptathlon\ pass\ benefit\ provided|employee\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ program\ provided|heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ included|heptathlon\ pass\ benefit\ package|includes\ heptathlon\ pass\ benefit|free\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\-program|heptathlon\-pass\ benefit\-program|heptathlon\ pass\ benefit\ plan|heptathlon\ pass\ benefit\ offered|heptathlon\ pass\ benefits\ program|heptathlon\ pass\-benefit|heptathlon\-pass\ benefit|heptathlon\-pass\-benefit|heptathlon\ pass\-benefit\ program|heptathlon\ pass\ benefits\ package|employee\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefits\ included|heptathlon\-pass\ benefits|heptathlon\ pass\ benefits\ plan|heptathlon\ pass\ benefits\ offered|includes\ heptathlon\ pass\ benefits|free\ heptathlon\ pass\ benefits|a\ heptathlon\ pass\ benefit|the\ heptathlon\ pass\ benefit|\(heptathlon\ pass\ benefit\)|heptathlon\ pass\ benefit\?|heptathlon\ pass\ benefit:|heptathlon–pass\ benefit|a\ heptathlon\ pass\ benefits|the\ heptathlon\ pass\ benefits|free\ heptathlon\ pass\ benefits\ program|includes\ heptathlon\ pass\ benefit\ program|free\ heptathlon\ pass\ benefit\ program|heptathlon\ pass\ benefit\ available|heptathlon\ pass\ benefits\ available|our\ heptathlon\ pass\ benefit|with\ heptathlon\ pass\ benefit|heptathlon\ pass–benefit|heptathlon\ pass\ benefit\ for\ employees|heptathlon\ pass\ benefits\ for\ employees|heptathlon\ pass\ benefit\ for\ staff|heptathlon\ pass\ benefits\ for\ staff|heptathlon\ pass\ benefit\ for\ all\ staff|heptathlon\ pass\ benefits\ for\ all\ staff|heptathlon—pass\ benefit|heptathlon\ pass—benefit|heptathlon—pass\ benefits|heptathlon\ pass—benefits|heptathlon–pass\ benefits|heptathlon\ pass–benefits|heptathlon\ pass\-benefits|heptathlon\-pass\-benefits|heptathlon\ pass\-benefits\ program|heptathlon\-pass\ benefits\ program|heptathlon\ pass\ benefit\ for\ all\ employees|heptathlon\ pass\ benefits\ for\ all\ employees|heptathlon\-pass\ benefit\ program|heptathlon\-pass\ benefit\ plan|heptathlon\-pass\ benefits\ plan|heptathlon\ pass\ benefit\ programs|heptathlon\ pass\ benefits\ programs|heptathlon\ pass\ benefits\-program|heptathlon–pass\ benefit\ program|heptathlon—pass\ benefit\ program|a\ heptathlon\ pass\ benefit\ program|the\ heptathlon\ pass\ benefit\ program|a\ heptathlon\ pass\ benefits\ program|heptathlon–pass–benefit|heptathlon–pass–benefits|heptathlon—pass—benefit|heptathlon\ pass\ benefit\ for\ team|heptathlon\ pass\ benefits\ for\ team|heptathlon\ pass\ benefit\ for\ the\ team|heptathlon\ pass\ benefits\ for\ the\ team|including\ heptathlon\ pass\ benefit|including\ heptathlon\ pass\ benefits|includes\ a\ heptathlon\ pass\ benefit|includes\ the\ heptathlon\ pass\ benefit|including\ a\ heptathlon\ pass\ benefit|including\ the\ heptathlon\ pass\ benefit|your\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ packages|heptathlon\ pass\ benefit\ plans|heptathlon\ pass\ benefits\ packages|heptathlon\ pass\ benefits\ plans|heptathlon\ pass\ benefit\ for\ everyone|heptathlon\ pass\ benefits\ for\ everyone|heptathlon\ pass\ benefit\ for\ members|heptathlon\ pass\ benefit\ for\ workers|heptathlon—pass—benefits|heptathlon\ pass\ benefit\ for\ team\ members|heptathlon\ pass\ benefit\ for\ colleagues|heptathlon\ pass\ benefits\ for\ colleagues|heptathlon\ pass\ benefit\ for\ teammates|heptathlon\ pass\ benefits\ for\ teammates|heptathlon\ pass\ benefits\ for\ workers|heptathlon\ pass\ benefit\ for\ all\ workers|heptathlon\ pass\ benefit\ for\ personnel|heptathlon\ pass\ benefits\ for\ personnel|heptathlon\ pass\ benefits\ for\ all\ workers|heptathlon\ pass\ benefits\ for\ all\ members|heptathlon\ pass\ benefit\ for\ all\ members|heptathlon\ pass\ benefit\ program\ for\ employees|heptathlon\ pass\ benefits\ program\ for\ employees|heptathlon\ pass\ benefit\ plan\ for\ staff|heptathlon\ pass\ benefits\ plan\ for\ staff|heptathlon\ pass\ benefit\ program\ for\ staff|heptathlon\ pass\ benefit\ plan\ for\ employees|heptathlon\ pass\ benefits\ program\ for\ staff|heptathlon\ pass\ benefits\ plan\ for\ employees|heptathlon\ pass\ benefit\ for\ our\ staff|heptathlon\ pass\ benefits\ for\ our\ staff|heptathlon\ pass\ benefit\ for\ our\ team|heptathlon\ pass\ benefits\ for\ our\ team|heptathlon\ pass\ benefit\ for\ our\ employees|employee\ heptathlon\ pass\ benefit\ program|employee\ heptathlon\ pass\ benefits\ program|employee\ heptathlon\ pass\ benefit\ plan|employees\ heptathlon\ pass\ benefit\ program|staff\ heptathlon\ pass\ benefit\ program|monthly\ heptathlon\ pass\ benefit|monthly\ heptathlon\ pass\ benefits|monthly\ heptathlon\ pass\ benefit\ program|monthly\ heptathlon\ pass\ benefits\ program|monthly\ heptathlon\ pass\ benefit\ plan|monthly\ heptathlon\ pass\ benefits\ plan|free\ heptathlon\ pass\ benefit\ plan|free\ heptathlon\ pass\ benefits\ plan|heptathlon\ pass\ benefit\ plan\ provided|heptathlon\ pass\ benefits\ plan\ provided|heptathlon\ pass\ benefit\ package\ provided|our\ heptathlon\ pass\ benefits|heptathlon\-pass\ benefit\ for\ staff|heptathlon\-pass\ benefits\ for\ staff|heptathlon\-pass\ benefit\ for\ employees|heptathlon\-pass\ benefit\ for\ team|heptathlon\-pass\ benefit\ for\ all\ employees|heptathlon\-pass\ benefit\ for\ all\ staff|heptathlon\ pass\ benefit\ for\ contractors|heptathlon\ pass\ benefits\ for\ contractors|heptathlon\ pass\ benefit\ scheme|heptathlon\ pass\ benefits\ scheme|a\ heptathlon\-pass\-benefit|a\ heptathlon\-pass\ benefit|a\ heptathlon\ pass\-benefit|the\ heptathlon\-pass\-benefit|the\ heptathlon\-pass\ benefits|the\ heptathlon\ pass\-benefits|the\ heptathlon\-pass\-benefits|heptathlon\-pass\ benefits\ programs|heptathlon\-pass\-benefits\ programs|heptathlon\ pass\-benefits\ programs|annual\ heptathlon\ pass\ benefit|annual\ heptathlon\ pass\ benefits|annual\ heptathlon\ pass\ benefit\ program|annual\ heptathlon\ pass\ benefit\ plan|heptathlon\ pass\ benefit\ for\ interns|heptathlon\ pass\ benefits\ for\ interns|heptathlon\ pass\ benefit\ program\ for\ interns|generous\ heptathlon\ pass\ benefit|generous\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ for\ you|heptathlon\ pass\ benefits\ for\ you|with\ a\ heptathlon\ pass\ benefit|with\ a\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ program\ for\ team|heptathlon\ pass\ benefits\ program\ for\ team|heptathlon\ pass\ benefit\ plan\ for\ team|heptathlon\ pass\ benefits\ plan\ for\ team|heptathlon\ pass\ benefit\ program\ for\ the\ team|heptathlon\ pass\ benefit\ plan\ for\ the\ team|heptathlon\ pass\ benefit\ program\ for\ our\ team|heptathlon\ pass\ benefit\ plan\ for\ our\ team|heptathlon\ pass\ benefit\ package\ for\ team|heptathlon\ pass\ benefits\ package\ for\ team|heptathlon\ pass\ benefit\ programs\ for\ team|heptathlon\ pass\ benefit\ plans\ for\ team|heptathlon\ pass\ benefit\ for\ new\ hires|heptathlon\ pass\ benefits\ for\ new\ hires|heptathlon\ pass\ benefit\ program\ for\ new\ hires|quarterly\ heptathlon\ pass\ benefit|quarterly\ heptathlon\ pass\ benefits|quarterly\ heptathlon\ pass\ benefit\ program|quarterly\ heptathlon\ pass\ benefit\ plan|heptathlon\ passs\ benefit|heptathlon\ passs\ benefits|heptathlon\ pass\ benefit\ monthly|heptathlon\ pass\ benefits\ monthly|wellness\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\.\.\.|heptathlon\ pass\ benefit\ program\ for\ all\ employees|heptathlon\ pass\ benefit\ plan\ for\ all\ staff|heptathlon\ pass\ benefit\ package\ for\ employees|heptathlon\ pass\ benefit\ program\ for\ contractors|heptathlon\ pass\ benefit\ scheme\ for\ employees|heptathlon\ pass\ benefit\ for\ all\ team\ members|heptathlon\ pass\ benefit\ available\ for\ employees|heptathlon\ pass\ benefit\ included\ for\ staff|heptathlon\ pass\ benefit\ stipend|heptathlon\ pass\ benefit\ of\ \$100|heptathlon\ pass\ benefits\ program\ for\ all\ employees|heptathlon\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ heptathlon\ pass\ benefit|free\ monthly\ heptathlon\ pass\ benefits|monthly\ free\ heptathlon\ pass\ benefit|free\ weekly\ heptathlon\ pass\ benefit|free\ annual\ heptathlon\ pass\ benefit|free\ quarterly\ heptathlon\ pass\ benefit|weekly\ heptathlon\ pass\ benefit|weekly\ heptathlon\ pass\ benefits|daily\ heptathlon\ pass\ benefit|daily\ heptathlon\ pass\ benefits|generous\ heptathlon\ pass\ benefit\ program|generous\ heptathlon\ pass\ benefits\ program|generous\ heptathlon\ pass\ benefit\ plan|generous\ heptathlon\ pass\ benefit\ package|monthly\ heptathlon\ pass\ benefit\ package|monthly\ heptathlon\ pass\ benefits\ package|annual\ heptathlon\ pass\ benefit\ package|quarterly\ heptathlon\ pass\ benefit\ package|weekly\ heptathlon\ pass\ benefit\ package|monthly\ heptathlon\ pass\ stipend\ benefit|heptathlon\ pass\ benefit\ entitlement|heptathlon\ pass\ benefits\ entitlement|heptathlon\ pass\ benefit\ offer|heptathlon\ pass\ benefits\ offer|heptathlon\ pass\ benefit\ perk|heptathlon\ pass\ benefits\ perk|heptathlon\ pass\ benefit\ available\ for\ staff|heptathlon\ pass\ benefit\ \(included\)|heptathlon\ pass\ benefits\ \(included\)|free\ heptathlon\ pass\ benefit\ for\ staff|free\ heptathlon\ pass\ benefits\ for\ staff|free\ heptathlon\ pass\ benefit\ for\ employees|free\ heptathlon\ pass\ benefits\ for\ employees|free\ heptathlon\ pass\ benefit\ for\ team|free\ heptathlon\ pass\ benefit\ for\ all\ staff|free\ heptathlon\ pass\ benefit\ for\ our\ staff|free\ heptathlon\ pass\ benefit\ for\ our\ team|our\ heptathlon\ pass\ benefit\ program|our\ heptathlon\ pass\ benefits\ program|our\ heptathlon\ pass\ benefit\ plan|our\ heptathlon\ pass\ benefits\ plan|our\ heptathlon\ pass\ benefit\ package|our\ heptathlon\ pass\ benefits\ package|your\ heptathlon\ pass\ benefit\ program|your\ heptathlon\ pass\ benefit\ plan|heptathlon\ pass\ benefit\ for\ remote\ staff|heptathlon\ pass\ benefits\ for\ remote\ staff|heptathlon\ pass\ benefit\ for\ remote\ employees|heptathlon\ pass\ benefits\ for\ remote\ employees|heptathlon\ pass\ benefit\ for\ remote\ team|heptathlon\ pass\ benefit\ for\ remote\ workers|heptathlon\ pass\ benefit\ for\ remote\ team\ members|remote\ heptathlon\ pass\ benefit|remote\ heptathlon\ pass\ benefits|remote\ heptathlon\ pass\ benefit\ program|heptathlon\ pass\ benefit\ for\ hybrid\ staff|heptathlon\ pass\ benefit\ for\ hybrid\ employees|hybrid\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ for\ on\-site\ staff|staff\ heptathlon\ pass\ benefit|staff\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ schemes|heptathlon\ pass\ benefits\ schemes|heptathlon\ pass\ benefit\ of\ \$50|heptathlon\ pass\ benefits\ of\ \$50|heptathlon\ pass\ benefit\ of\ \$25|heptathlon\ pass\ benefit\ of\ \$200|monthly\ free\ heptathlon\ pass\ benefits|free\ monthly\ heptathlon\ pass\ benefit\ program|with\ heptathlon\ pass\ benefits|with\ the\ heptathlon\ pass\ benefit|with\ the\ heptathlon\ pass\ benefits|our\ heptathlon\ pass\ benefit\ for\ staff|our\ heptathlon\ pass\ benefits\ for\ staff|our\ heptathlon\ pass\ benefit\ for\ employees|our\ heptathlon\ pass\ benefit\ for\ team|your\ heptathlon\ pass\ benefit\ for\ staff|heptathlon\ pass\ benefits\ provided|heptathlon\ pass\ benefit\ provided\ for\ staff|weekly\ heptathlon\ pass\ benefit\ program|weekly\ heptathlon\ pass\ benefits\ program|weekly\ heptathlon\ pass\ benefit\ plan|daily\ heptathlon\ pass\ benefit\ program|heptathlon\ pass\ benefit\ for\ part\-timers|heptathlon\ pass\ benefits\ for\ part\-timers|heptathlon\ pass\ benefit\ for\ part\-time\ staff|heptathlon\ pass\ benefit\ for\ full\-time\ staff|complimentary\ heptathlon\ pass\ benefit|complimentary\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ for\ vendors|heptathlon\ pass\ benefits\ for\ vendors|heptathlon\ pass\ benefit\ onsite|heptathlon\ pass\ benefits\ onsite|heptathlon\ pass\ benefit\ on\-site|heptathlon\ pass\ benefit\ for\ seasonal\ staff|heptathlon\ pass\ benefits\ for\ seasonal\ staff|heptathlon\ pass\ benefit\ for\ temporary\ staff|heptathlon\ pass\ benefits\ for\ temporary\ staff|heptathlon\ pass\ benefit\ for\ contract\ staff|heptathlon\ pass\ benefits\ for\ contract\ staff|heptathlon\ pass\ benefits\ for\ on\-site\ staff|heptathlon\ pass\ benefits\ for\ on\-site\ employees|heptathlon\ pass\ benefits\ for\ hybrid\ staff|heptathlon\ pass\ benefits\ for\ hybrid\ employees|heptathlon\ pass\ benefit\ for\ hybrid\ team|heptathlon\ pass\ benefits\ for\ hybrid\ team|heptathlon\ pass\ benefits\ for\ remote\ workers|heptathlon\ pass\ benefit\ for\ on\-site\ team|heptathlon\ pass\ benefits\ for\ on\-site\ team|heptathlon\ pass\ benefit\ for\ on\-site\ workers|heptathlon\ pass\ benefits\ for\ on\-site\ workers|heptathlon\ pass\ benefit\ included\ for\ everyone|heptathlon\ pass\ benefits\ included\ for\ everyone|heptathlon\ pass\ benefit\ \(free\)|heptathlon\ pass\ benefits\ \(free\)|heptathlon\ pass\ benefit\ for\ seasonal\ employees|heptathlon\ pass\ benefit\ for\ temporary\ employees|seasonal\ heptathlon\ pass\ benefit|temporary\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ for\ seasonal\ workers|heptathlon\ pass\ benefits\ for\ seasonal\ workers|heptathlon\ pass\ benefit\ for\ contract\ workers|heptathlon\ pass\ benefits\ for\ contract\ workers|heptathlon\ pass\ benefit\ for\ hybrid\ workers|heptathlon\ pass\ benefits\ for\ hybrid\ workers|heptathlon\ pass\ benefit\ options|heptathlon\ pass\ benefits\ options|heptathlon\ pass\ benefit\ option|heptathlon\ pass\ benefit\ for\ volunteers|heptathlon\ pass\ benefits\ for\ volunteers|heptathlon\ pass\ benefits\?|heptathlon\ pass\ benefits:|heptathlon\ pass\ benefits\.|heptathlon\ pass\ benefits!|heptathlon\ pass\ benefits\)|heptathlon\ pass\ benefit\ included\ for\ all|employees\ heptathlon\ pass\ benefit|employees\ heptathlon\ pass\ benefits|a\ heptathlon\ pass\ benefit\ for\ employees|a\ heptathlon\ pass\ benefit\ for\ staff|the\ heptathlon\ pass\ benefit\ for\ employees|the\ heptathlon\ pass\ benefit\ for\ staff|heptathlon\ pass\ benefit\ for\ the\ whole\ team|heptathlon\ pass\ benefits\ for\ the\ whole\ team|heptathlon\ pass\ benefit\ for\ everybody|heptathlon\ pass\ benefits\ for\ everybody|paid\ heptathlon\ pass\ benefit|paid\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ reimbursement|heptathlon\ pass\ benefits\ reimbursement|heptathlon\ pass\ benefit\ for\ new\ staff|heptathlon\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ heptathlon\ pass\ benefit|includes\ generous\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ for\ new\ employees|heptathlon\ pass\ benefits\ for\ new\ employees|heptathlon\ pass\ benefit\ for\ all|heptathlon\ pass\ benefits\ for\ all|heptathlon\ pass\ benefit\ for\ the\ staff|heptathlon\ pass\ benefits\ for\ the\ staff|heptathlon\ pass\ benefit\ for\ the\ employees|heptathlon\ pass\ benefits\ for\ the\ employees|heptathlon\ pass\ benefit\ for\ people|heptathlon\ pass\ benefits\ for\ people|heptathlon\ pass\ benefit\ for\ the\ office|heptathlon\ pass\ benefits\ for\ the\ office|offers\ heptathlon\ pass\ benefit|offers\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ at\ no\ cost|heptathlon\ pass\ benefits\ at\ no\ cost|heptathlon\ pass\ benefit\ annually|heptathlon\ pass\ benefits\ annually|heptathlon\ pass\ benefit\ yearly|heptathlon\ pass\ benefits\ yearly|heptathlon\ pass\ benefit\ for\ staff\ members|heptathlon\ pass\ benefits\ for\ staff\ members|heptathlon\ pass\ benefit\ of\ \$75|heptathlon\ pass\ benefit\ of\ \$150|heptathlon\ pass\ benefit\ of\ \$1000|yearly\ heptathlon\ pass\ benefit|yearly\ heptathlon\ pass\ benefits|we\ offer\ a\ heptathlon\ pass\ benefit|we\ offer\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ applies|heptathlon\ pass\ benefits\ apply|heptathlon\ pass\ benefit\ eligibility|heptathlon\ pass\ benefits\ eligibility|heptathlon\ pass\ benefit\ for\ freelancers|heptathlon\ pass\ benefits\ for\ freelancers|heptathlon\ pass\ benefit\ for\ gig\ workers|heptathlon\ pass\ benefit\ for\ shift\ workers|heptathlon\ pass\ benefit\ for\ night\ staff|heptathlon\ pass\ benefit\ for\ weekend\ staff|heptathlon\ pass\ benefit\ for\ hourly\ staff|heptathlon\ pass\ benefit\ for\ managers|heptathlon\ pass\ benefit\ for\ directors|heptathlon\ pass\ benefit\ for\ drivers|heptathlon\ pass\ benefit\ for\ nurses|heptathlon\ pass\ benefit\ for\ trainees|heptathlon\ pass\ benefit\ for\ part\-time\ workers|heptathlon\ pass\ benefits\ for\ part\-time\ workers|heptathlon\ pass\ benefit\ for\ full\-time\ workers|heptathlon\ pass\ benefits\ for\ full\-time\ workers|heptathlon\ pass\ benefit\ for\ our\ contractors|heptathlon\ pass\ benefits\ for\ our\ contractors|heptathlon\ pass\ benefit\ of\ \$250|heptathlon\ pass\ benefit\ of\ \$300|heptathlon\ pass\ benefit\ worth\ \$100|heptathlon\ pass\ benefit\ worth\ \$500|heptathlon\ pass\ benefit\ up\ to\ \$100|heptathlon\ pass\ benefits\ up\ to\ \$100|heptathlon\ pass\ benefit\ \(monthly\)|heptathlon\ pass\ benefits\ \(monthly\)|heptathlon\ pass\ benefit\ \(remote\)|heptathlon\ pass\ benefit\ \(for\ employees\)|heptathlon\ pass\ benefit\ subsidy|heptathlon\ pass\ benefit\ discount|heptathlon\ pass\ benefit\ voucher|subsidized\ heptathlon\ pass\ benefit|subsidized\ heptathlon\ pass\ benefits|company\ heptathlon\ pass\ benefit|company\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ –\ program|heptathlon\ pass\ benefit\ –\ included|heptathlon\ pass\ benefit!!|heptathlon\ pass\ benefits!!|heptathlon\ pass\ benefit!\?|heptathlon\ pass\ benefit\ for\ students|heptathlon\ pass\ benefits\ for\ students|heptathlon\ pass\ benefit\ for\ learners|heptathlon\ pass\ benefits\ for\ learners|heptathlon\ pass\ benefit\ for\ pupils|heptathlon\ pass\ benefit\ for\ teachers|heptathlon\ pass\ benefit\ for\ parents|heptathlon\ pass\ benefit\ for\ graduates|heptathlon\ pass\ benefit\ for\ alumni|heptathlon\ pass\ benefit\ for\ a\ student|student\ heptathlon\ pass\ benefit|student\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ credit|heptathlon\ pass\ benefits\ credit|heptathlon\ pass\ benefit\ credits|heptathlon\ pass\ benefit\ worth\ \$250|heptathlon\ pass\ benefits\ worth\ \$250|heptathlon\ pass\ benefit\ worth\ \$50|heptathlon\ pass\ benefit\ worth\ \$200|heptathlon\ pass\ benefit\ worth\ \$75|heptathlon\ pass\ benefit\ worth\ \$150|heptathlon\ pass\ benefit\ of\ \$500|heptathlon\ pass\ benefits\ of\ \$500|heptathlon\ pass\ benefit\ up\ to\ \$250|heptathlon\ pass\ benefits\ up\ to\ \$250|heptathlon\ pass\ benefit\ allowance|heptathlon\ pass\ benefits\ allowance|heptathlon\ pass\ benefit\ cashback|heptathlon\ pass\ benefit\ rebate|heptathlon\ pass\ benefit\ refund|heptathlon\ pass\ benefit\-programs|heptathlon\ pass\ benefits\-programs|heptathlon\ pass\ benefit\-plans|heptathlon\ pass\ benefit\-packages|heptathlon\ pass\ benefit–program|heptathlon\ pass\ benefit–programs|heptathlon\ pass\ benefit–plan|heptathlon\ pass\ benefit–plans|heptathlon\ pass\ benefit–package|heptathlon\ pass\ benefit–packages|heptathlon\ pass\ benefits–program|heptathlon\ pass\ benefits–programs|heptathlon\ pass\ benefit—program|heptathlon\ pass\ benefit—programs|heptathlon\ pass\ benefit—plan|heptathlon\ pass\ benefit—package|heptathlon\ pass\ benefit\ \(staff\)|heptathlon\ pass\ benefits\ \(staff\)|heptathlon\ pass\ benefit\ \(employees\)|heptathlon\ pass\ benefit\ \(team\)|heptathlon\ pass\ benefit\ \(all\ staff\)|heptathlon\ pass\ benefit\ \(everyone\)|heptathlon\ pass\ benefit\ \(for\ staff\)|no\ heptathlon\ pass\ benefit|no\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ policy|heptathlon\ pass\ benefits\ policy|heptathlon\ pass\ benefit\ policies|heptathlon\ pass\ benefits–plan|heptathlon\ pass\ benefits–plans|heptathlon\ pass\ benefits–package|heptathlon\ pass\ benefits–packages|heptathlon\ pass\ benefits—program|heptathlon\ pass\ benefits—programs|heptathlon\ pass\ benefits—plan|heptathlon\ pass\ benefits—plans|heptathlon\ pass\ benefits—package|heptathlon\ pass\ benefits—packages|heptathlon\ pass\ benefit—plans|heptathlon\ pass\ benefit—packages|heptathlon\ pass\ benefit\-perk|heptathlon\ pass\ benefit\-perks|heptathlon\ pass\ benefits\-perk|heptathlon\ pass\ benefit\-scheme|heptathlon\ pass\ benefit\-schemes|heptathlon\ pass\ benefit\-option|heptathlon\ pass\ benefit\-options|heptathlon\ pass\ benefit\-policy|heptathlon\ pass\ benefit\-policies|heptathlon\ pass\ benefit\-entitlement|heptathlon\ pass\ benefit\-reimbursement|heptathlon\ pass\ benefit\-stipend|heptathlon\ pass\ benefit\-allowance|a\ heptathlon\ pass\ benefit\ plan|a\ heptathlon\ pass\ benefit\ plans|a\ heptathlon\ pass\ benefit\ package|a\ heptathlon\ pass\ benefit\ packages|a\ heptathlon\ pass\ benefits\ plan|a\ heptathlon\ pass\ benefits\ package|a\ heptathlon\ pass\ benefit\ perk|a\ heptathlon\ pass\ benefit\ scheme|a\ heptathlon\ pass\ benefit\ policy|the\ heptathlon\ pass\ benefit\ plan|the\ heptathlon\ pass\ benefit\ package|the\ heptathlon\ pass\ benefits\ plan|the\ heptathlon\ pass\ benefits\ package|the\ heptathlon\ pass\ benefit\ perk|the\ heptathlon\ pass\ benefit\ scheme|heptathlon\ pass\ benefit\ today|heptathlon\ pass\ benefits\ today|heptathlon\ pass\ benefit\ now|heptathlon\ pass\ benefits\ now|heptathlon\ pass\ benefit\ plan\ today|heptathlon\ pass\ benefit\ program\ today|heptathlon\ pass\ benefit\ of\ \$400|heptathlon\ pass\ benefits\ of\ \$400|heptathlon\ pass\ benefit\ worth\ \$400|heptathlon\ pass\ benefits\ worth\ \$400|heptathlon\ pass\ benefit\ up\ to\ \$400|heptathlon\ pass\ benefits\ up\ to\ \$400|heptathlon\ pass\ benefit\ of\ \$600|heptathlon\ pass\ benefits\ of\ \$600|heptathlon\ pass\ benefit\ worth\ \$600|heptathlon\ pass\ benefits\ worth\ \$600|heptathlon\ pass\ benefit\ up\ to\ \$600|heptathlon\ pass\ benefits\ up\ to\ \$600|heptathlon\ pass\ benefit\ of\ \$800|heptathlon\ pass\ benefits\ of\ \$800|heptathlon\ pass\ benefit\ worth\ \$800|heptathlon\ pass\ benefits\ worth\ \$800|heptathlon\ pass\ benefit\ up\ to\ \$800|heptathlon\ pass\ benefits\ up\ to\ \$800|heptathlon\ pass\ benefit\ for\ dads|heptathlon\ pass\ benefits\ for\ dads|heptathlon\ pass\ benefit\ for\ fathers|heptathlon\ pass\ benefits\ for\ fathers|heptathlon\ pass\ benefits\ for\ parents|heptathlon\ pass\ benefit\ for\ crew|heptathlon\ pass\ benefits\ for\ crew|heptathlon\ pass\ benefit\ for\ aides|heptathlon\ pass\ benefits\ for\ aides|heptathlon\ pass\ benefit\ for\ temps|heptathlon\ pass\ benefits\ for\ temps|heptathlon\ pass\ benefit\ for\ helpers|heptathlon\ pass\ benefits\ for\ helpers|heptathlon\ pass\ benefit\ for\ apprentices|heptathlon\ pass\ benefits\ for\ apprentices|heptathlon\ pass\ benefit\ for\ applicants|heptathlon\ pass\ benefits\ for\ applicants|heptathlon\ pass\ benefit\ for\ candidates|heptathlon\ pass\ benefits\ for\ candidates|heptathlon\ pass\ benefit\ for\ executives|heptathlon\ pass\ benefits\ for\ executives|heptathlon\ pass\ benefit\ bonus|heptathlon\ pass\ benefits\ bonus|heptathlon\ pass\ benefit\ grant|heptathlon\ pass\ benefits\ grant|heptathlon\ pass\ benefit\ points|heptathlon\ pass\ benefits\ points|heptathlon\ pass\ benefit\ reward|heptathlon\ pass\ benefits\ reward|heptathlon\ pass\ benefit\ coverage|heptathlon\ pass\ benefits\ coverage|heptathlon\ pass\ benefit\ fund|heptathlon\ pass\ benefits\ fund|heptathlon\ pass\ benefit\ support|heptathlon\ pass\ benefits\ support|additional\ heptathlon\ pass\ benefit|additional\ heptathlon\ pass\ benefits|extra\ heptathlon\ pass\ benefit|extra\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ \$400|heptathlon\ pass\ benefits\ \$400|heptathlon\ pass\ benefit\ \$600|heptathlon\ pass\ benefits\ \$600|heptathlon\ pass\ benefit\ \$800|heptathlon\ pass\ benefits\ \$800|heptathlon\ pass\ benefit\ \$900|heptathlon\ pass\ benefits\ \$900|heptathlon\ pass\ benefit\ of\ \$900|heptathlon\ pass\ benefits\ of\ \$900|heptathlon\ pass\ benefit\ worth\ \$900|heptathlon\ pass\ benefits\ worth\ \$900|heptathlon\ pass\ benefit\ up\ to\ \$900|heptathlon\ pass\ benefits\ up\ to\ \$900|heptathlon\ pass\ benefit\ for\ moms|heptathlon\ pass\ benefits\ for\ moms|heptathlon\ pass\ benefit\ for\ mothers|heptathlon\ pass\ benefits\ for\ mothers|heptathlon\ pass\ benefit\ for\ kids|heptathlon\ pass\ benefits\ for\ kids|heptathlon\ pass\ benefit\ for\ children|heptathlon\ pass\ benefits\ for\ children|heptathlon\ pass\ benefit\ for\ seniors|heptathlon\ pass\ benefits\ for\ seniors|heptathlon\ pass\ benefit\ for\ retirees|heptathlon\ pass\ benefits\ for\ retirees|heptathlon\ pass\ benefit\ for\ veterans|heptathlon\ pass\ benefits\ for\ veterans|heptathlon\ pass\ benefit\ for\ spouses|heptathlon\ pass\ benefits\ for\ spouses|heptathlon\ pass\ benefit\ for\ partners|heptathlon\ pass\ benefits\ for\ partners|heptathlon\ pass\ benefit\ for\ families|heptathlon\ pass\ benefits\ for\ families|heptathlon\ pass\ benefit\ for\ dependents|heptathlon\ pass\ benefits\ for\ dependents|heptathlon\ pass\ benefit\ card|heptathlon\ pass\ benefits\ card|heptathlon\ pass\ benefit\ pass|heptathlon\ pass\ benefits\ pass|heptathlon\ pass\ benefit\ access|heptathlon\ pass\ benefits\ access|heptathlon\ pass\ benefit\ entry|heptathlon\ pass\ benefits\ entry|heptathlon\ pass\ benefit\ \$1000|heptathlon\ pass\ benefits\ \$1000|heptathlon\ pass\ benefit\ worth\ \$1000|heptathlon\ pass\ benefits\ worth\ \$1000|heptathlon\ pass\ benefit\ up\ to\ \$1000|heptathlon\ pass\ benefits\ up\ to\ \$1000|heptathlon\ pass\ benefit\ \$125|heptathlon\ pass\ benefits\ \$125|heptathlon\ pass\ benefit\ \$175|heptathlon\ pass\ benefits\ \$175|heptathlon\ pass\ benefit\ for\ grandparents|heptathlon\ pass\ benefits\ for\ grandparents|heptathlon\ pass\ benefit\ for\ toddlers|heptathlon\ pass\ benefits\ for\ toddlers|heptathlon\ pass\ benefit\ for\ infants|heptathlon\ pass\ benefits\ for\ infants|heptathlon\ pass\ benefit\ for\ babies|heptathlon\ pass\ benefits\ for\ babies|heptathlon\ pass\ benefit\ for\ teens|heptathlon\ pass\ benefits\ for\ teens|heptathlon\ pass\ benefit\ for\ teenagers|heptathlon\ pass\ benefits\ for\ teenagers|heptathlon\ pass\ benefit\ for\ adults|heptathlon\ pass\ benefits\ for\ adults|heptathlon\ pass\ benefit\ for\ women|heptathlon\ pass\ benefits\ for\ women|heptathlon\ pass\ benefit\ for\ men|heptathlon\ pass\ benefits\ for\ men|heptathlon\ pass\ benefit\ for\ girls|heptathlon\ pass\ benefits\ for\ girls|heptathlon\ pass\ benefit\ for\ boys|heptathlon\ pass\ benefits\ for\ boys|heptathlon\ pass\ benefit\ ticket|heptathlon\ pass\ benefits\ ticket|heptathlon\ pass\ benefits\ voucher|heptathlon\ pass\ benefit\ membership|heptathlon\ pass\ benefits\ membership|heptathlon\ pass\ benefit\ subscription|heptathlon\ pass\ benefits\ subscription|heptathlon\ pass\ benefit\ \$1500|heptathlon\ pass\ benefits\ \$1500|heptathlon\ pass\ benefit\ worth\ \$1500|heptathlon\ pass\ benefits\ worth\ \$1500|heptathlon\ pass\ benefit\ up\ to\ \$1500|heptathlon\ pass\ benefits\ up\ to\ \$1500|heptathlon\ pass\ benefit\ \$225|heptathlon\ pass\ benefits\ \$225|heptathlon\ pass\ benefit\ \$275|heptathlon\ pass\ benefits\ \$275|heptathlon\ pass\ benefit\ is\ included|heptathlon\ pass\ benefits\ are\ included|heptathlon\ pass\ benefit\ is\ provided|heptathlon\ pass\ benefits\ are\ provided|heptathlon\ pass\ benefit\ \-\ included|heptathlon\ pass\ benefits\ \-\ included|heptathlon\ pass\ benefit\ \-\ provided|heptathlon\ pass\ benefits\ \-\ provided|a\ monthly\ heptathlon\ pass\ benefit|a\ monthly\ heptathlon\ pass\ benefits|the\ monthly\ heptathlon\ pass\ benefit|heptathlon\ pass\ benefit\ per\ month|heptathlon\ pass\ benefits\ per\ month|heptathlon\ pass\ benefit\ per\ year|heptathlon\ pass\ benefits\ per\ year|heptathlon\ pass\ benefit\ \(worth\ \$100\)|heptathlon\ pass\ benefits\ \(worth\ \$100\)|heptathlon\ pass\ benefit\ \&\ more|heptathlon\ pass\ benefits\ \&\ more|heptathlon\ pass\ benefit\ from\ day\ one|heptathlon\ pass\ benefits\ from\ day\ one|heptathlon\ pass\ benefit\ for\ every\ employee|heptathlon\ pass\ benefits\ for\ every\ employee|heptathlon\ pass\ benefit\ for\ each\ employee|heptathlon\ pass\ benefits\ for\ each\ employee|heptathlon\ pass\ benefit\ for\ every\ worker|heptathlon\ pass\ benefits\ for\ every\ worker|heptathlon\ pass\ benefit\ for\ each\ worker|heptathlon\ pass\ benefits\ for\ each\ worker|heptathlon\ pass\ benefit\ for\ employee|heptathlon\ pass\ benefits\ for\ employee|heptathlon\ pass\ benefit\ for\ worker|heptathlon\ pass\ benefits\ for\ worker|heptathlon\ pass\ benefit\ for\ all\ the\ staff|heptathlon\ pass\ benefits\ for\ all\ the\ staff|heptathlon\ pass\ benefit\ for\ all\ the\ employees|heptathlon\ pass\ benefits\ for\ all\ the\ employees|heptathlon\ pass\ benefit\ perks|heptathlon\ pass\ benefits\ perks|heptathlon\ pass\ benefit\ weekly|heptathlon\ pass\ benefits\ weekly|heptathlon\ pass\ benefit\ \$700|heptathlon\ pass\ benefits\ \$700|heptathlon\ pass\ benefit\ \$500|heptathlon\ pass\ benefits\ \$500|heptathlon\ pass\ benefit\ worth\ \$950|heptathlon\ pass\ benefits\ worth\ \$950|heptathlon\ pass\ benefit\ worth\ \$700|heptathlon\ pass\ benefits\ worth\ \$700|heptathlon\ pass\ benefit\ up\ to\ \$700|heptathlon\ pass\ benefits\ up\ to\ \$700|heptathlon\ pass\ benefit\ for\ sons|heptathlon\ pass\ benefits\ for\ sons|heptathlon\ pass\ benefit\ for\ daughters|heptathlon\ pass\ benefits\ for\ daughters|heptathlon\ pass\ benefit\ for\ siblings|heptathlon\ pass\ benefits\ for\ siblings|heptathlon\ pass\ benefit\ for\ brothers|heptathlon\ pass\ benefits\ for\ brothers|heptathlon\ pass\ benefit\ for\ sisters|heptathlon\ pass\ benefits\ for\ sisters|heptathlon\ pass\ benefit\ for\ husbands|heptathlon\ pass\ benefits\ for\ husbands|heptathlon\ pass\ benefit\ for\ wives|heptathlon\ pass\ benefits\ for\ wives|heptathlon\ pass\ benefit\ for\ grandchildren|heptathlon\ pass\ benefits\ for\ grandchildren|heptathlon\ pass\ benefit\ for\ nieces|heptathlon\ pass\ benefits\ for\ nieces|heptathlon\ pass\ benefit\ for\ nephews|heptathlon\ pass\ benefits\ for\ nephews|heptathlon\ pass\ benefit\ for\ uncles|heptathlon\ pass\ benefits\ for\ uncles|heptathlon\ pass\ benefit\ for\ aunts|heptathlon\ pass\ benefits\ for\ aunts|heptathlon\ pass\ benefit\ for\ cousins|heptathlon\ pass\ benefits\ for\ cousins|heptathlon\ pass\ benefit\ wallet|heptathlon\ pass\ benefits\ wallet|heptathlon\ pass\ benefit\ gift|heptathlon\ pass\ benefits\ gift|heptathlon\ pass\ benefit\ coupon|heptathlon\ pass\ benefits\ coupon|heptathlon\ pass\ benefit\ deal|heptathlon\ pass\ benefits\ deal|heptathlon\ pass\ benefit\ credit\ card|heptathlon\ pass\ benefits\ credit\ card|heptathlon\ pass\ benefit\ gift\ card|heptathlon\ pass\ benefits\ gift\ card|heptathlon\ pass\ benefit\ \$2000|heptathlon\ pass\ benefits\ \$2000|heptathlon\ pass\ benefit\ worth\ \$2000|heptathlon\ pass\ benefits\ worth\ \$2000|heptathlon\ pass\ benefit\ up\ to\ \$2000|heptathlon\ pass\ benefits\ up\ to\ \$2000|heptathlon\ pass\ benefit\ \$325|heptathlon\ pass\ benefits\ \$325|heptathlon\ pass\ benefit\ \$375|heptathlon\ pass\ benefits\ \$375|heptathlon\ pass\ benefit…|heptathlon\ pass\ benefits…|heptathlon\ pass\ benefit\ …|heptathlon\ pass\ benefits\ …|heptathlon\ pass\ benefit\-|heptathlon\ pass\ benefits\-|heptathlon\ pass\ benefit\ \-|heptathlon\ pass\ benefits\ \-|heptathlon\ pass\ benefit–|heptathlon\ pass\ benefits–|heptathlon\ pass\ benefit—|heptathlon\ pass\ benefits—|heptathlon\ pass\ benefit\ wallet\ for\ employees|heptathlon\ pass\ benefits\ wallet\ for\ employees|heptathlon\ pass\ benefit\ wallet\ for\ staff|heptathlon\ pass\ benefits\ wallet\ for\ staff|heptathlon\ pass\ benefit\ for\ in\-laws|heptathlon\ pass\ benefits\ for\ in\-laws|heptathlon\ pass\ benefit\ for\ stepchildren|heptathlon\ pass\ benefits\ for\ stepchildren|heptathlon\ pass\ benefit\ for\ stepkids|heptathlon\ pass\ benefits\ for\ stepkids|heptathlon\ pass\ benefit\ for\ foster\ children|heptathlon\ pass\ benefits\ for\ foster\ children|heptathlon\ pass\ benefit\ for\ adopted\ children|heptathlon\ pass\ benefits\ for\ adopted\ children|heptathlon\ pass\ benefit\ for\ godchildren|heptathlon\ pass\ benefits\ for\ godchildren|heptathlon\ pass\ benefit\ for\ grandsons|heptathlon\ pass\ benefits\ for\ grandsons|heptathlon\ pass\ benefit\ for\ granddaughters|heptathlon\ pass\ benefits\ for\ granddaughters|heptathlon\ pass\ benefit\ for\ great\-grandchildren|heptathlon\ pass\ benefits\ for\ great\-grandchildren|heptathlon\ pass\ benefit\ for\ parents\-in\-law|heptathlon\ pass\ benefits\ for\ parents\-in\-law|heptathlon\ pass\ benefit\ for\ mothers\-in\-law|heptathlon\ pass\ benefits\ for\ mothers\-in\-law|heptathlon\ pass\ benefit\ for\ fathers\-in\-law|heptathlon\ pass\ benefits\ for\ fathers\-in\-law|heptathlon\ pass\ benefit\ for\ sisters\-in\-law|heptathlon\ pass\ benefits\ for\ sisters\-in\-law|heptathlon\ pass\ benefit\ for\ brothers\-in\-law|heptathlon\ pass\ benefits\ for\ brothers\-in\-law|heptathlon\ pass\ benefit\ check|heptathlon\ pass\ benefits\ check|heptathlon\ pass\ benefit\ payout|heptathlon\ pass\ benefits\ payout|heptathlon\ pass\ benefit\ app|heptathlon\ pass\ benefits\ app|heptathlon\ pass\ benefit\ portal|heptathlon\ pass\ benefits\ portal|heptathlon\ pass\ benefit\ account|heptathlon\ pass\ benefits\ account|heptathlon\ pass\ benefit\ balance|heptathlon\ pass\ benefits\ balance|heptathlon\ pass\ benefit\ \$2500|heptathlon\ pass\ benefits\ \$2500|heptathlon\ pass\ benefit\ worth\ \$2500|heptathlon\ pass\ benefits\ worth\ \$2500|heptathlon\ pass\ benefit\ up\ to\ \$2500|heptathlon\ pass\ benefits\ up\ to\ \$2500|heptathlon\ pass\ benefit\ \$100|heptathlon\ pass\ benefits\ \$100|heptathlon\ pass\ benefit\ \$425|heptathlon\ pass\ benefits\ \$425|heptathlon\ pass\ benefit\ \$475|heptathlon\ pass\ benefits\ \$475|heptathlon\ pass\ benefit\ each\ month|heptathlon\ pass\ benefits\ each\ month|heptathlon\ pass\ benefit\ every\ month|heptathlon\ pass\ benefits\ every\ month|heptathlon\ pass\ benefit\ each\ year|heptathlon\ pass\ benefits\ each\ year|heptathlon\ pass\ benefit\ every\ year|heptathlon\ pass\ benefits\ every\ year|heptathlon\ pass\ benefit\ each\ week|heptathlon\ pass\ benefits\ each\ week|heptathlon\ pass\ benefit\ every\ week|heptathlon\ pass\ benefits\ every\ week|heptathlon\ pass\ benefit\ each\ day|heptathlon\ pass\ benefits\ each\ day|heptathlon\ pass\ benefit\ every\ day|heptathlon\ pass\ benefits\ every\ day|heptathlon\ pass\ benefit\ per\ week|heptathlon\ pass\ benefits\ per\ week|heptathlon\ pass\ benefit\ per\ day|heptathlon\ pass\ benefits\ per\ day|heptathlon\ pass\ benefit;|heptathlon\ pass\ benefits;|heptathlon\ pass\ benefit,|heptathlon\ pass\ benefits,|heptathlon\ pass\ benefit\ check\ for\ employees|heptathlon\ pass\ benefits\ check\ for\ employees|heptathlon\ pass\ benefit\ account\ for\ staff|heptathlon\ pass\ benefits\ account\ for\ staff|free\ heptathlon\ pass\ benefits\ for\ all\ staff|free\ heptathlon\ pass\ benefit\ for\ all\ employees|free\ heptathlon\ pass\ benefits\ for\ all\ employees|free\ heptathlon\ pass\ benefits\ for\ team|free\ heptathlon\ pass\ benefit\ for\ volunteers|free\ heptathlon\ pass\ benefits\ for\ volunteers|free\ heptathlon\ pass\ benefit\ for\ workers|free\ heptathlon\ pass\ benefits\ for\ workers|free\ heptathlon\ pass\ benefit\ for\ everyone|free\ heptathlon\ pass\ benefits\ for\ everyone|free\ heptathlon\ pass\ benefit\ for\ team\ members|free\ heptathlon\ pass\ benefits\ for\ team\ members|free\ heptathlon\ pass\ benefit\ for\ colleagues|free\ heptathlon\ pass\ benefits\ for\ colleagues|includes\ heptathlon\ pass\ benefit\ for\ staff|includes\ heptathlon\ pass\ benefits\ for\ staff|includes\ heptathlon\ pass\ benefit\ for\ employees|includes\ heptathlon\ pass\ benefits\ for\ employees|includes\ heptathlon\ pass\ benefit\ for\ all\ staff|includes\ heptathlon\ pass\ benefits\ for\ all\ staff|includes\ heptathlon\ pass\ benefit\ for\ all\ employees|includes\ heptathlon\ pass\ benefits\ for\ all\ employees|includes\ heptathlon\ pass\ benefit\ for\ team|includes\ heptathlon\ pass\ benefits\ for\ team|includes\ heptathlon\ pass\ benefit\ for\ volunteers|includes\ heptathlon\ pass\ benefits\ for\ volunteers|includes\ heptathlon\ pass\ benefit\ for\ workers|includes\ heptathlon\ pass\ benefits\ for\ workers|includes\ heptathlon\ pass\ benefit\ for\ everyone|includes\ heptathlon\ pass\ benefits\ for\ everyone|includes\ heptathlon\ pass\ benefit\ for\ team\ members|includes\ heptathlon\ pass\ benefits\ for\ team\ members|includes\ heptathlon\ pass\ benefit\ for\ colleagues|includes\ heptathlon\ pass\ benefits\ for\ colleagues|with\ heptathlon\ pass\ benefit\ for\ staff|with\ heptathlon\ pass\ benefits\ for\ staff|with\ heptathlon\ pass\ benefit\ for\ employees|with\ heptathlon\ pass\ benefits\ for\ employees|with\ heptathlon\ pass\ benefit\ for\ all\ staff|with\ heptathlon\ pass\ benefits\ for\ all\ staff|with\ heptathlon\ pass\ benefit\ for\ all\ employees|with\ heptathlon\ pass\ benefits\ for\ all\ employees|with\ heptathlon\ pass\ benefit\ for\ team|with\ heptathlon\ pass\ benefits\ for\ team|with\ heptathlon\ pass\ benefit\ for\ volunteers|with\ heptathlon\ pass\ benefits\ for\ volunteers|with\ heptathlon\ pass\ benefit\ for\ workers|with\ heptathlon\ pass\ benefits\ for\ workers|with\ heptathlon\ pass\ benefit\ for\ everyone|with\ heptathlon\ pass\ benefits\ for\ everyone|with\ heptathlon\ pass\ benefit\ for\ team\ members|with\ heptathlon\ pass\ benefits\ for\ team\ members|with\ heptathlon\ pass\ benefit\ for\ colleagues|with\ heptathlon\ pass\ benefits\ for\ colleagues|our\ heptathlon\ pass\ benefits\ for\ employees|our\ heptathlon\ pass\ benefit\ for\ all\ staff|our\ heptathlon\ pass\ benefits\ for\ all\ staff|our\ heptathlon\ pass\ benefit\ for\ all\ employees|our\ heptathlon\ pass\ benefits\ for\ all\ employees|our\ heptathlon\ pass\ benefits\ for\ team|our\ heptathlon\ pass\ benefit\ for\ volunteers|our\ heptathlon\ pass\ benefits\ for\ volunteers|our\ heptathlon\ pass\ benefit\ for\ workers|our\ heptathlon\ pass\ benefits\ for\ workers|our\ heptathlon\ pass\ benefit\ for\ everyone|our\ heptathlon\ pass\ benefits\ for\ everyone|our\ heptathlon\ pass\ benefit\ for\ team\ members|our\ heptathlon\ pass\ benefits\ for\ team\ members|our\ heptathlon\ pass\ benefit\ for\ colleagues|our\ heptathlon\ pass\ benefits\ for\ colleagues|your\ heptathlon\ pass\ benefits\ for\ staff|your\ heptathlon\ pass\ benefit\ for\ employees|your\ heptathlon\ pass\ benefits\ for\ employees|your\ heptathlon\ pass\ benefit\ for\ all\ staff|your\ heptathlon\ pass\ benefits\ for\ all\ staff|your\ heptathlon\ pass\ benefit\ for\ all\ employees|your\ heptathlon\ pass\ benefits\ for\ all\ employees|your\ heptathlon\ pass\ benefit\ for\ team|your\ heptathlon\ pass\ benefits\ for\ team|your\ heptathlon\ pass\ benefit\ for\ volunteers|your\ heptathlon\ pass\ benefits\ for\ volunteers|your\ heptathlon\ pass\ benefit\ for\ workers|your\ heptathlon\ pass\ benefits\ for\ workers|your\ heptathlon\ pass\ benefit\ for\ everyone|your\ heptathlon\ pass\ benefits\ for\ everyone|your\ heptathlon\ pass\ benefit\ for\ team\ members|your\ heptathlon\ pass\ benefits\ for\ team\ members|your\ heptathlon\ pass\ benefit\ for\ colleagues|your\ heptathlon\ pass\ benefits\ for\ colleagues|heptathlon\ pass\ benefit\ for\ widows|heptathlon\ pass\ benefits\ for\ widows|heptathlon\ pass\ benefit\ for\ widowers|heptathlon\ pass\ benefits\ for\ widowers|heptathlon\ pass\ benefit\ for\ orphans|heptathlon\ pass\ benefits\ for\ orphans|heptathlon\ pass\ benefit\ for\ foster\ parents|heptathlon\ pass\ benefits\ for\ foster\ parents|heptathlon\ pass\ benefit\ for\ single\ parents|heptathlon\ pass\ benefits\ for\ single\ parents|heptathlon\ pass\ benefit\ for\ new\ parents|heptathlon\ pass\ benefits\ for\ new\ parents|heptathlon\ pass\ benefit\ for\ expecting\ mothers|heptathlon\ pass\ benefits\ for\ expecting\ mothers|heptathlon\ pass\ benefit\ for\ pregnant\ women|heptathlon\ pass\ benefits\ for\ pregnant\ women|heptathlon\ pass\ benefit\ helpline|heptathlon\ pass\ benefits\ helpline|heptathlon\ pass\ benefit\ hotline|heptathlon\ pass\ benefits\ hotline|heptathlon\ pass\ benefit\ center|heptathlon\ pass\ benefits\ center|heptathlon\ pass\ benefit\ centre|heptathlon\ pass\ benefits\ centre|heptathlon\ pass\ benefit\ office|heptathlon\ pass\ benefits\ office|heptathlon\ pass\ benefit\ desk|heptathlon\ pass\ benefits\ desk|heptathlon\ pass\ benefit\ line|heptathlon\ pass\ benefits\ line|heptathlon\ pass\ benefit\ \$3000|heptathlon\ pass\ benefits\ \$3000|heptathlon\ pass\ benefit\ worth\ \$3000|heptathlon\ pass\ benefits\ worth\ \$3000|heptathlon\ pass\ benefit\ up\ to\ \$3000|heptathlon\ pass\ benefits\ up\ to\ \$3000|heptathlon\ pass\ benefit\ \$525|heptathlon\ pass\ benefits\ \$525|heptathlon\ pass\ benefit\ \$575|heptathlon\ pass\ benefits\ \$575|heptathlon\ pass\ benefit\ twice\ a\ month|heptathlon\ pass\ benefits\ twice\ a\ month|heptathlon\ pass\ benefit\ twice\ a\ year|heptathlon\ pass\ benefits\ twice\ a\ year|heptathlon\ pass\ benefit\ once\ a\ month|heptathlon\ pass\ benefits\ once\ a\ month|heptathlon\ pass\ benefit\ once\ a\ year|heptathlon\ pass\ benefits\ once\ a\ year|heptathlon\ pass\ benefit\.\.|heptathlon\ pass\ benefits\.\.|free\ heptathlon\-pass\ benefit|free\ heptathlon\-pass\ benefits|includes\ heptathlon\-pass\ benefit|includes\ heptathlon\-pass\ benefits|with\ heptathlon\-pass\ benefit|with\ heptathlon\-pass\ benefits|our\ heptathlon\-pass\ benefit|our\ heptathlon\-pass\ benefits|your\ heptathlon\-pass\ benefit|your\ heptathlon\-pass\ benefits|a\ heptathlon\-pass\ benefits|the\ heptathlon\-pass\ benefit|monthly\ heptathlon\-pass\ benefit|monthly\ heptathlon\-pass\ benefits|annual\ heptathlon\-pass\ benefit|annual\ heptathlon\-pass\ benefits|generous\ heptathlon\-pass\ benefit|generous\ heptathlon\-pass\ benefits|paid\ heptathlon\-pass\ benefit|paid\ heptathlon\-pass\ benefits|heptathlon\-pass\ benefits\ for\ employees|heptathlon\-pass\ benefits\ for\ all\ staff|heptathlon\-pass\ benefits\ for\ all\ employees|heptathlon\-pass\ benefits\ for\ team|heptathlon\-pass\ benefit\ for\ volunteers|heptathlon\-pass\ benefits\ for\ volunteers|heptathlon\-pass\ benefit\ for\ workers|heptathlon\-pass\ benefits\ for\ workers|heptathlon\-pass\ benefit\ for\ everyone|heptathlon\-pass\ benefits\ for\ everyone|heptathlon\-pass\ benefit\ for\ team\ members|heptathlon\-pass\ benefits\ for\ team\ members|heptathlon\-pass\ benefit\ for\ colleagues|heptathlon\-pass\ benefits\ for\ colleagues|heptathlon\-pass\ benefit\ for\ contractors|heptathlon\-pass\ benefits\ for\ contractors|heptathlon\-pass\ benefit\ for\ interns|heptathlon\-pass\ benefits\ for\ interns|heptathlon\-pass\ benefit\ package|heptathlon\-pass\ benefits\ package|heptathlon\-pass\ benefit\ scheme|heptathlon\-pass\ benefits\ scheme|heptathlon\-pass\ benefit\ policy|heptathlon\-pass\ benefits\ policy|heptathlon\-pass\ benefit\ perk|heptathlon\-pass\ benefits\ perk|heptathlon\-pass\ benefit\ options|heptathlon\-pass\ benefits\ options|heptathlon\ pass\ benefit\ \$3500|heptathlon\ pass\ benefits\ \$3500|heptathlon\ pass\ benefit\ worth\ \$3500|heptathlon\ pass\ benefits\ worth\ \$3500|heptathlon\ pass\ benefit\ up\ to\ \$3500|heptathlon\ pass\ benefits\ up\ to\ \$3500|heptathlon\ pass\ benefit\ \$625|heptathlon\ pass\ benefits\ \$625|heptathlon\ pass\ benefit\ \$675|heptathlon\ pass\ benefits\ \$675|heptathlon\ pass\ benefit\ for\ stepparents|heptathlon\ pass\ benefits\ for\ stepparents|heptathlon\ pass\ benefit\ for\ stepmothers|heptathlon\ pass\ benefits\ for\ stepmothers|heptathlon\ pass\ benefit\ for\ stepfathers|heptathlon\ pass\ benefits\ for\ stepfathers|heptathlon\ pass\ benefit\ for\ godparents|heptathlon\ pass\ benefits\ for\ godparents|heptathlon\ pass\ benefit\ for\ godmothers|heptathlon\ pass\ benefits\ for\ godmothers|heptathlon\ pass\ benefit\ for\ godfathers|heptathlon\ pass\ benefits\ for\ godfathers|heptathlon\ pass\ benefit\ for\ boyfriends|heptathlon\ pass\ benefits\ for\ boyfriends|heptathlon\ pass\ benefit\ for\ girlfriends|heptathlon\ pass\ benefits\ for\ girlfriends|heptathlon\ pass\ benefit\ marketplace|heptathlon\ pass\ benefits\ marketplace|heptathlon\ pass\ benefit\ store|heptathlon\ pass\ benefits\ store|heptathlon\ pass\ benefit\ shop|heptathlon\ pass\ benefits\ shop|heptathlon\ pass\ benefit\ catalog|heptathlon\ pass\ benefits\ catalog|heptathlon\ pass\ benefit\ catalogue|heptathlon\ pass\ benefits\ catalogue|heptathlon\ pass\ benefit\ directory|heptathlon\ pass\ benefits\ directory|heptathlon\ pass\ benefit\ guide|heptathlon\ pass\ benefits\ guide|heptathlon\ pass\ benefit\ handbook|heptathlon\ pass\ benefits\ handbook|heptathlon\ pass\ benefit\ every\ other\ month|heptathlon\ pass\ benefits\ every\ other\ month|heptathlon\ pass\ benefit\ every\ other\ year|heptathlon\ pass\ benefits\ every\ other\ year|heptathlon\ pass\ benefit\ every\ other\ week|heptathlon\ pass\ benefits\ every\ other\ week|heptathlon\ pass\ benefit\ twice\ weekly|heptathlon\ pass\ benefits\ twice\ weekly|heptathlon\ pass\ benefit\ twice\ monthly|heptathlon\ pass\ benefits\ twice\ monthly|heptathlon\ pass\ benefit\ twice\ yearly|heptathlon\ pass\ benefits\ twice\ yearly|heptathlon\ pass\ benefit\ once\ weekly|heptathlon\ pass\ benefits\ once\ weekly|heptathlon\ pass\ benefits\.\.\.|"heptathlon\ pass\ benefit"|"heptathlon\ pass\ benefits"|'heptathlon\ pass\ benefit'|'heptathlon\ pass\ benefits'|“heptathlon\ pass\ benefit”|“heptathlon\ pass\ benefits”|‘heptathlon\ pass\ benefit’|‘heptathlon\ pass\ benefits’|\[heptathlon\ pass\ benefit\]|\[heptathlon\ pass\ benefits\]|\{heptathlon\ pass\ benefit\}|\{heptathlon\ pass\ benefits\}|«heptathlon\ pass\ benefit»|«heptathlon\ pass\ benefits»|\(heptathlon\ pass\ benefit|\(heptathlon\ pass\ benefits|\[heptathlon\ pass\ benefit|\[heptathlon\ pass\ benefits|heptathlon​\ pass\ benefit|heptathlon​\ pass\ benefits|heptathlon\ pass\ bene​fit|heptathlon\ pass\ bene​fits|heptathlon‌\ pass\ benefit|heptathlon‌\ pass\ benefits|heptathlon\ pass\ bene‌fit|heptathlon\ pass\ bene‌fits|heptathlon‍\ pass\ benefit|heptathlon‍\ pass\ benefits|heptathlon\ pass\ bene‍fit|heptathlon\ pass\ bene‍fits|heptathlon­\ pass\ benefit|heptathlon­\ pass\ benefits|heptathlon\ pass\ bene­fit|heptathlon\ pass\ bene­fits|heptathlon⁠\ pass\ benefit|heptathlon⁠\ pass\ benefits|heptathlon\ pass\ bene⁠fit|heptathlon\ pass\ bene⁠fits|heptathlon﻿\ pass\ benefit|heptathlon﻿\ pass\ benefits|heptathlon\ pass\ bene﻿fit|heptathlon\ pass\ bene﻿fits|heptathlon\ pass\ benefit\ \&\ perks|heptathlon\ pass\ benefits\ \&\ perks|heptathlon\ pass\ benefit\ \+\ perks|heptathlon\ pass\ benefits\ \+\ perks|heptathlon\ pass\ benefit\ \&\ benefits|heptathlon\ pass\ benefits\ \&\ benefits|heptathlon\ pass\ benefit\ \+\ benefits|heptathlon\ pass\ benefits\ \+\ benefits|heptathlon\ pass\ benefit\ \&\ extras|heptathlon\ pass\ benefits\ \&\ extras|heptathlon\ pass\ benefit\ \+\ extras|heptathlon\ pass\ benefits\ \+\ extras|plus\ heptathlon\ pass\ benefit|plus\ heptathlon\ pass\ benefits|plus\ heptathlon\ pass\ benefit\ program|plus\ heptathlon\ pass\ benefits\ program|also\ heptathlon\ pass\ benefit|also\ heptathlon\ pass\ benefits|also\ heptathlon\ pass\ benefit\ program|also\ heptathlon\ pass\ benefits\ program|our\ heptathlon\ pass\ benefit\ scheme|our\ heptathlon\ pass\ benefits\ scheme|our\ heptathlon\ pass\ benefit\ perk|our\ heptathlon\ pass\ benefits\ perk|your\ heptathlon\ pass\ benefits\ program|your\ heptathlon\ pass\ benefits\ plan|your\ heptathlon\ pass\ benefit\ package|your\ heptathlon\ pass\ benefits\ package|your\ heptathlon\ pass\ benefit\ scheme|your\ heptathlon\ pass\ benefits\ scheme|your\ heptathlon\ pass\ benefit\ perk|your\ heptathlon\ pass\ benefits\ perk|the\ heptathlon\ pass\ benefits\ program|the\ heptathlon\ pass\ benefits\ scheme|the\ heptathlon\ pass\ benefits\ perk|a\ heptathlon\ pass\ benefits\ scheme|a\ heptathlon\ pass\ benefits\ perk|free\ heptathlon\ pass\ benefit\ package|free\ heptathlon\ pass\ benefits\ package|free\ heptathlon\ pass\ benefit\ scheme|free\ heptathlon\ pass\ benefits\ scheme|free\ heptathlon\ pass\ benefit\ perk|free\ heptathlon\ pass\ benefits\ perk|staff\ heptathlon\ pass\ benefits\ program|staff\ heptathlon\ pass\ benefit\ plan|staff\ heptathlon\ pass\ benefits\ plan|staff\ heptathlon\ pass\ benefit\ package|staff\ heptathlon\ pass\ benefits\ package|staff\ heptathlon\ pass\ benefit\ scheme|staff\ heptathlon\ pass\ benefits\ scheme|staff\ heptathlon\ pass\ benefit\ perk|staff\ heptathlon\ pass\ benefits\ perk|employee\ heptathlon\ pass\ benefits\ plan|employee\ heptathlon\ pass\ benefit\ package|employee\ heptathlon\ pass\ benefits\ package|employee\ heptathlon\ pass\ benefit\ scheme|employee\ heptathlon\ pass\ benefits\ scheme|employee\ heptathlon\ pass\ benefit\ perk|employee\ heptathlon\ pass\ benefits\ perk|monthly\ heptathlon\ pass\ benefit\ scheme|monthly\ heptathlon\ pass\ benefits\ scheme|monthly\ heptathlon\ pass\ benefit\ perk|monthly\ heptathlon\ pass\ benefits\ perk|annual\ heptathlon\ pass\ benefits\ program|annual\ heptathlon\ pass\ benefits\ plan|annual\ heptathlon\ pass\ benefits\ package|annual\ heptathlon\ pass\ benefit\ scheme|annual\ heptathlon\ pass\ benefits\ scheme|annual\ heptathlon\ pass\ benefit\ perk|annual\ heptathlon\ pass\ benefits\ perk|generous\ heptathlon\ pass\ benefits\ plan|generous\ heptathlon\ pass\ benefits\ package|generous\ heptathlon\ pass\ benefit\ scheme|generous\ heptathlon\ pass\ benefits\ scheme|generous\ heptathlon\ pass\ benefit\ perk|generous\ heptathlon\ pass\ benefits\ perk|paid\ heptathlon\ pass\ benefit\ program|paid\ heptathlon\ pass\ benefits\ program|paid\ heptathlon\ pass\ benefit\ plan|paid\ heptathlon\ pass\ benefits\ plan|paid\ heptathlon\ pass\ benefit\ package|paid\ heptathlon\ pass\ benefits\ package|paid\ heptathlon\ pass\ benefit\ scheme|paid\ heptathlon\ pass\ benefits\ scheme|paid\ heptathlon\ pass\ benefit\ perk|paid\ heptathlon\ pass\ benefits\ perk|includes\ heptathlon\ pass\ benefits\ program|includes\ heptathlon\ pass\ benefit\ plan|includes\ heptathlon\ pass\ benefits\ plan|includes\ heptathlon\ pass\ benefit\ package|includes\ heptathlon\ pass\ benefits\ package|includes\ heptathlon\ pass\ benefit\ scheme|includes\ heptathlon\ pass\ benefits\ scheme|includes\ heptathlon\ pass\ benefit\ perk|includes\ heptathlon\ pass\ benefits\ perk|with\ heptathlon\ pass\ benefit\ program|with\ heptathlon\ pass\ benefits\ program|with\ heptathlon\ pass\ benefit\ plan|with\ heptathlon\ pass\ benefits\ plan|with\ heptathlon\ pass\ benefit\ package|with\ heptathlon\ pass\ benefits\ package|with\ heptathlon\ pass\ benefit\ scheme|with\ heptathlon\ pass\ benefits\ scheme|with\ heptathlon\ pass\ benefit\ perk|with\ heptathlon\ pass\ benefits\ perk|heptathlon\ pass\ benefit\ for\ fiances|heptathlon\ pass\ benefits\ for\ fiances|heptathlon\ pass\ benefit\ for\ fiancees|heptathlon\ pass\ benefits\ for\ fiancees|heptathlon\ pass\ benefit\ for\ roommates|heptathlon\ pass\ benefits\ for\ roommates|heptathlon\ pass\ benefit\ for\ housemates|heptathlon\ pass\ benefits\ for\ housemates|heptathlon\ pass\ benefit\ for\ neighbors|heptathlon\ pass\ benefits\ for\ neighbors|heptathlon\ pass\ benefit\ for\ neighbours|heptathlon\ pass\ benefits\ for\ neighbours|heptathlon\ pass\ benefit\ for\ guests|heptathlon\ pass\ benefits\ for\ guests|heptathlon\ pass\ benefit\ for\ visitors|heptathlon\ pass\ benefits\ for\ visitors|heptathlon\ pass\ benefit\ lounge|heptathlon\ pass\ benefits\ lounge|heptathlon\ pass\ benefit\ room|heptathlon\ pass\ benefits\ room|heptathlon\ pass\ benefit\ space|heptathlon\ pass\ benefits\ space|heptathlon\ pass\ benefit\ area|heptathlon\ pass\ benefits\ area|heptathlon\ pass\ benefit\ zone|heptathlon\ pass\ benefits\ zone|heptathlon\ pass\ benefit\ corner|heptathlon\ pass\ benefits\ corner|heptathlon\ pass\ benefit\ hub|heptathlon\ pass\ benefits\ hub|heptathlon\ pass\ benefit\ club|heptathlon\ pass\ benefits\ club|heptathlon\ pass\ benefit\ \$4000|heptathlon\ pass\ benefits\ \$4000|heptathlon\ pass\ benefit\ worth\ \$4000|heptathlon\ pass\ benefits\ worth\ \$4000|heptathlon\ pass\ benefit\ up\ to\ \$4000|heptathlon\ pass\ benefits\ up\ to\ \$4000|heptathlon\ pass\ benefit\ \$725|heptathlon\ pass\ benefits\ \$725|heptathlon\ pass\ benefit\ \$775|heptathlon\ pass\ benefits\ \$775|heptathlon\ pass\ benefit\ every\ fortnight|heptathlon\ pass\ benefits\ every\ fortnight|heptathlon\ pass\ benefit\ fortnightly|heptathlon\ pass\ benefits\ fortnightly|heptathlon\ pass\ benefit\ biweekly|heptathlon\ pass\ benefits\ biweekly|heptathlon\ pass\ benefit\ every\ two\ weeks|heptathlon\ pass\ benefits\ every\ two\ weeks|heptathlon\ pass\ benefit\ every\ two\ months|heptathlon\ pass\ benefits\ every\ two\ months|heptathlon\ pass\ benefit\~|heptathlon\ pass\ benefits\~|heptathlon\ pass\ benefit\*|heptathlon\ pass\ benefits\*|heptathlon\ pass\ benefit\ for\ landlords|heptathlon\ pass\ benefits\ for\ landlords|heptathlon\ pass\ benefit\ for\ landladies|heptathlon\ pass\ benefits\ for\ landladies|heptathlon\ pass\ benefit\ for\ tenants|heptathlon\ pass\ benefits\ for\ tenants|heptathlon\ pass\ benefit\ for\ renters|heptathlon\ pass\ benefits\ for\ renters|heptathlon\ pass\ benefit\ for\ homeowners|heptathlon\ pass\ benefits\ for\ homeowners|heptathlon\ pass\ benefit\ for\ residents|heptathlon\ pass\ benefits\ for\ residents|heptathlon\ pass\ benefit\ for\ occupants|heptathlon\ pass\ benefits\ for\ occupants|heptathlon\ pass\ benefit\ for\ dwellers|heptathlon\ pass\ benefits\ for\ dwellers|heptathlon\ pass\ benefit\ for\ lodgers|heptathlon\ pass\ benefits\ for\ lodgers|heptathlon\ pass\ benefit\ for\ boarders|heptathlon\ pass\ benefits\ for\ boarders|heptathlon\ pass\ benefit\ arena|heptathlon\ pass\ benefits\ arena|heptathlon\ pass\ benefit\ stadium|heptathlon\ pass\ benefits\ stadium|heptathlon\ pass\ benefit\ venue|heptathlon\ pass\ benefits\ venue|heptathlon\ pass\ benefit\ campus|heptathlon\ pass\ benefits\ campus|heptathlon\ pass\ benefit\ facility|heptathlon\ pass\ benefits\ facility|heptathlon\ pass\ benefit\ complex|heptathlon\ pass\ benefits\ complex|heptathlon\ pass\ benefit\ pavilion|heptathlon\ pass\ benefits\ pavilion|heptathlon\ pass\ benefit\ terrace|heptathlon\ pass\ benefits\ terrace|heptathlon\ pass\ benefit\ balcony|heptathlon\ pass\ benefits\ balcony|heptathlon\ pass\ benefit\ deck|heptathlon\ pass\ benefits\ deck|heptathlon\ pass\ benefit\ patio|heptathlon\ pass\ benefits\ patio|heptathlon\ pass\ benefit\ \$4500|heptathlon\ pass\ benefits\ \$4500|heptathlon\ pass\ benefit\ worth\ \$4500|heptathlon\ pass\ benefits\ worth\ \$4500|heptathlon\ pass\ benefit\ up\ to\ \$4500|heptathlon\ pass\ benefits\ up\ to\ \$4500|heptathlon\ pass\ benefit\ \$825|heptathlon\ pass\ benefits\ \$825|heptathlon\ pass\ benefit\ \$875|heptathlon\ pass\ benefits\ \$875|heptathlon\ pass\ benefit\ each\ quarter|heptathlon\ pass\ benefits\ each\ quarter|heptathlon\ pass\ benefit\ per\ quarter|heptathlon\ pass\ benefits\ per\ quarter|heptathlon\ pass\ benefit\ every\ semester|heptathlon\ pass\ benefits\ every\ semester|heptathlon\ pass\ benefit\ each\ semester|heptathlon\ pass\ benefits\ each\ semester|heptathlon\ pass\ benefit\ per\ semester|heptathlon\ pass\ benefits\ per\ semester|heptathlon\ pass\ benefit\ every\ trimester|heptathlon\ pass\ benefits\ every\ trimester|heptathlon\ pass\ benefit\^|heptathlon\ pass\ benefits\^|heptathlon\ pass\ benefit\#|heptathlon\ pass\ benefits\#|heptathlon\ pass\ benefit@|heptathlon\ pass\ benefits@|•heptathlon\ pass\ benefit|•heptathlon\ pass\ benefits|\*\ heptathlon\ pass\ benefit|\*\ heptathlon\ pass\ benefits|>\ heptathlon\ pass\ benefit|>\ heptathlon\ pass\ benefits|—\ heptathlon\ pass\ benefit|—\ heptathlon\ pass\ benefits|–\ heptathlon\ pass\ benefit|–\ heptathlon\ pass\ benefits|enjoy\ heptathlon\ pass\ benefit|enjoy\ heptathlon\ pass\ benefits|enjoy\ heptathlon\ pass\ benefit\ program|enjoy\ heptathlon\ pass\ benefits\ program|get\ heptathlon\ pass\ benefit|get\ heptathlon\ pass\ benefits|get\ heptathlon\ pass\ benefit\ program|get\ heptathlon\ pass\ benefits\ program|receive\ heptathlon\ pass\ benefit|receive\ heptathlon\ pass\ benefits|receive\ heptathlon\ pass\ benefit\ program|receive\ heptathlon\ pass\ benefits\ program|offering\ heptathlon\ pass\ benefit|offering\ heptathlon\ pass\ benefits|offering\ heptathlon\ pass\ benefit\ program|offering\ heptathlon\ pass\ benefits\ program|providing\ heptathlon\ pass\ benefit|providing\ heptathlon\ pass\ benefits|providing\ heptathlon\ pass\ benefit\ program|providing\ heptathlon\ pass\ benefits\ program|featuring\ heptathlon\ pass\ benefit|featuring\ heptathlon\ pass\ benefits|featuring\ heptathlon\ pass\ benefit\ program|featuring\ heptathlon\ pass\ benefits\ program|heptathlon\ pass\ benefit\ \&\ rewards|heptathlon\ pass\ benefits\ \&\ rewards|heptathlon\ pass\ benefit\ \+\ rewards|heptathlon\ pass\ benefits\ \+\ rewards|heptathlon\ pass\ benefit\ \&\ savings|heptathlon\ pass\ benefits\ \&\ savings|heptathlon\ pass\ benefit\ \+\ savings|heptathlon\ pass\ benefits\ \+\ savings|heptathlon\ pass\ benefit\ \&\ discounts|heptathlon\ pass\ benefits\ \&\ discounts|heptathlon\ pass\ benefit\ \+\ discounts|heptathlon\ pass\ benefits\ \+\ discounts|‹heptathlon\ pass\ benefit›|‹heptathlon\ pass\ benefits›|„heptathlon\ pass\ benefit“|„heptathlon\ pass\ benefits“|〈heptathlon\ pass\ benefit〉|〈heptathlon\ pass\ benefits〉|​heptathlon\ pass\ benefit|​heptathlon\ pass\ benefits|heptathlon\ pass\ benefit​|heptathlon\ pass\ benefits​|⁠heptathlon\ pass\ benefit|⁠heptathlon\ pass\ benefits|heptathlon\ pass\ benefit⁠|heptathlon\ pass\ benefits⁠|﻿heptathlon\ pass\ benefit|﻿heptathlon\ pass\ benefits|heptathlon\ pass\ benefit﻿|heptathlon\ pass\ benefits﻿|great\ heptathlon\ pass\ benefit|great\ heptathlon\ pass\ benefits|great\ heptathlon\ pass\ benefit\ program|discounted\ heptathlon\ pass\ benefit|discounted\ heptathlon\ pass\ benefits|discounted\ heptathlon\ pass\ benefit\ program|employer\-paid\ heptathlon\ pass\ benefit|employer\-paid\ heptathlon\ pass\ benefits|employer\-paid\ heptathlon\ pass\ benefit\ program|company\-paid\ heptathlon\ pass\ benefit|company\-paid\ heptathlon\ pass\ benefits|company\-paid\ heptathlon\ pass\ benefit\ program|exclusive\ heptathlon\ pass\ benefit|exclusive\ heptathlon\ pass\ benefits|exclusive\ heptathlon\ pass\ benefit\ program|premium\ heptathlon\ pass\ benefit|premium\ heptathlon\ pass\ benefits|premium\ heptathlon\ pass\ benefit\ program|heptathlon\ pass\ benefit\ after\ probation|heptathlon\ pass\ benefits\ after\ probation|heptathlon\ pass\ benefit\ for\ part\-time\ employees|heptathlon\ pass\ benefits\ for\ part\-time\ employees|heptathlon\ pass\ benefit\ for\ full\-time\ employees|heptathlon\ pass\ benefits\ for\ full\-time\ employees|heptathlon\ pass\ benefit\?\?|heptathlon\ pass\ benefits\?\?|heptathlon\ pass\ benefits!\?|heptathlon\ pass\ benefit\ for\ customers|heptathlon\ pass\ benefits\ for\ customers|heptathlon\ pass\ benefit\ for\ clients|heptathlon\ pass\ benefits\ for\ clients|heptathlon\ pass\ benefits\ for\ members|heptathlon\ pass\ benefit\ for\ subscribers|heptathlon\ pass\ benefits\ for\ subscribers|heptathlon\ pass\ benefit\ for\ patrons|heptathlon\ pass\ benefits\ for\ patrons|heptathlon\ pass\ benefit\ for\ shoppers|heptathlon\ pass\ benefits\ for\ shoppers|heptathlon\ pass\ benefit\ for\ buyers|heptathlon\ pass\ benefits\ for\ buyers|heptathlon\ pass\ benefit\ for\ users|heptathlon\ pass\ benefits\ for\ users|heptathlon\ pass\ benefit\ studio|heptathlon\ pass\ benefits\ studio|heptathlon\ pass\ benefit\ gymnasium|heptathlon\ pass\ benefits\ gymnasium|heptathlon\ pass\ benefit\ courtyard|heptathlon\ pass\ benefits\ courtyard|heptathlon\ pass\ benefit\ garden|heptathlon\ pass\ benefits\ garden|heptathlon\ pass\ benefit\ rooftop|heptathlon\ pass\ benefits\ rooftop|heptathlon\ pass\ benefit\ clubhouse|heptathlon\ pass\ benefits\ clubhouse|heptathlon\ pass\ benefit\ lodge|heptathlon\ pass\ benefits\ lodge|heptathlon\ pass\ benefit\ resort|heptathlon\ pass\ benefits\ resort|heptathlon\ pass\ benefit\ \$5000|heptathlon\ pass\ benefits\ \$5000|heptathlon\ pass\ benefit\ worth\ \$5000|heptathlon\ pass\ benefits\ worth\ \$5000|heptathlon\ pass\ benefit\ up\ to\ \$5000|heptathlon\ pass\ benefits\ up\ to\ \$5000|heptathlon\ pass\ benefit\ \$925|heptathlon\ pass\ benefits\ \$925|heptathlon\ pass\ benefit\ \$975|heptathlon\ pass\ benefits\ \$975|heptathlon\ pass\ benefit\ per\ annum|heptathlon\ pass\ benefits\ per\ annum|heptathlon\ pass\ benefit\ each\ trimester|heptathlon\ pass\ benefits\ each\ trimester|heptathlon\ pass\ benefit\ per\ trimester|heptathlon\ pass\ benefits\ per\ trimester|heptathlon\ pass\ benefit\ every\ academic\ year|heptathlon\ pass\ benefits\ every\ academic\ year|heptathlon\ pass\ benefit\ each\ academic\ year|heptathlon\ pass\ benefits\ each\ academic\ year|claim\ heptathlon\ pass\ benefit|claim\ heptathlon\ pass\ benefits|redeem\ heptathlon\ pass\ benefit|redeem\ heptathlon\ pass\ benefits|unlock\ heptathlon\ pass\ benefit|unlock\ heptathlon\ pass\ benefits|access\ heptathlon\ pass\ benefit|access\ heptathlon\ pass\ benefits|explore\ heptathlon\ pass\ benefit|explore\ heptathlon\ pass\ benefits|discover\ heptathlon\ pass\ benefit|discover\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ \&\ bonuses|heptathlon\ pass\ benefits\ \&\ bonuses|heptathlon\ pass\ benefit\ \+\ bonuses|heptathlon\ pass\ benefits\ \+\ bonuses|heptathlon\ pass\ benefit\ \&\ offers|heptathlon\ pass\ benefits\ \&\ offers|heptathlon\ pass\ benefit\ \+\ offers|heptathlon\ pass\ benefits\ \+\ offers|heptathlon\ pass\ benefit\ \&\ deals|heptathlon\ pass\ benefits\ \&\ deals|heptathlon\ pass\ benefit\ \+\ deals|heptathlon\ pass\ benefits\ \+\ deals|《heptathlon\ pass\ benefit》|《heptathlon\ pass\ benefits》|「heptathlon\ pass\ benefit」|「heptathlon\ pass\ benefits」|【heptathlon\ pass\ benefit】|【heptathlon\ pass\ benefits】|heptathlon\ pass\ benefit%|heptathlon\ pass\ benefits%|amazing\ heptathlon\ pass\ benefit|amazing\ heptathlon\ pass\ benefits|amazing\ heptathlon\ pass\ benefit\ program|wonderful\ heptathlon\ pass\ benefit|wonderful\ heptathlon\ pass\ benefits|wonderful\ heptathlon\ pass\ benefit\ program|outstanding\ heptathlon\ pass\ benefit|outstanding\ heptathlon\ pass\ benefits|outstanding\ heptathlon\ pass\ benefit\ program|exceptional\ heptathlon\ pass\ benefit|exceptional\ heptathlon\ pass\ benefits|exceptional\ heptathlon\ pass\ benefit\ program|special\ heptathlon\ pass\ benefit|special\ heptathlon\ pass\ benefits|special\ heptathlon\ pass\ benefit\ program|unique\ heptathlon\ pass\ benefit|unique\ heptathlon\ pass\ benefits|unique\ heptathlon\ pass\ benefit\ program|\$200\ heptathlon\ pass\ benefit|\$200\ heptathlon\ pass\ benefits|\$500\ heptathlon\ pass\ benefit|\$500\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ up\ to\ \$500|heptathlon\ pass\ benefits\ up\ to\ \$500|heptathlon\ pass\ benefit\ on\ fridays|heptathlon\ pass\ benefits\ on\ fridays|heptathlon\ pass\ benefit\ on\ weekends|heptathlon\ pass\ benefits\ on\ weekends|heptathlon\ pass\ benefit\ every\ friday|heptathlon\ pass\ benefit\ each\ friday|heptathlon\ pass\ benefit\ for\ athletes|heptathlon\ pass\ benefits\ for\ athletes|heptathlon\ pass\ benefit\ for\ players|heptathlon\ pass\ benefits\ for\ players|heptathlon\ pass\ benefit\ for\ coaches|heptathlon\ pass\ benefits\ for\ coaches|heptathlon\ pass\ benefit\ for\ referees|heptathlon\ pass\ benefits\ for\ referees|heptathlon\ pass\ benefit\ for\ spectators|heptathlon\ pass\ benefits\ for\ spectators|heptathlon\ pass\ benefit\ for\ fans|heptathlon\ pass\ benefits\ for\ fans|heptathlon\ pass\ benefit\ for\ supporters|heptathlon\ pass\ benefits\ for\ supporters|heptathlon\ pass\ benefit\ field|heptathlon\ pass\ benefits\ field|heptathlon\ pass\ benefit\ court|heptathlon\ pass\ benefits\ court|heptathlon\ pass\ benefit\ pitch|heptathlon\ pass\ benefits\ pitch|heptathlon\ pass\ benefit\ rink|heptathlon\ pass\ benefits\ rink|heptathlon\ pass\ benefit\ pool|heptathlon\ pass\ benefits\ pool|heptathlon\ pass\ benefit\ track|heptathlon\ pass\ benefits\ track|heptathlon\ pass\ benefit\ trail|heptathlon\ pass\ benefits\ trail|heptathlon\ pass\ benefit\ beach|heptathlon\ pass\ benefits\ beach|heptathlon\ pass\ benefit\ \$5500|heptathlon\ pass\ benefits\ \$5500|heptathlon\ pass\ benefit\ worth\ \$5500|heptathlon\ pass\ benefits\ worth\ \$5500|heptathlon\ pass\ benefit\ up\ to\ \$5500|heptathlon\ pass\ benefits\ up\ to\ \$5500|heptathlon\ pass\ benefit\ \$1025|heptathlon\ pass\ benefits\ \$1025|heptathlon\ pass\ benefit\ \$1075|heptathlon\ pass\ benefits\ \$1075|heptathlon\ pass\ benefit\ each\ season|heptathlon\ pass\ benefits\ each\ season|heptathlon\ pass\ benefit\ per\ season|heptathlon\ pass\ benefits\ per\ season|heptathlon\ pass\ benefit\ every\ term|heptathlon\ pass\ benefits\ every\ term|heptathlon\ pass\ benefit\ each\ term|heptathlon\ pass\ benefits\ each\ term|heptathlon\ pass\ benefit\ per\ term|heptathlon\ pass\ benefits\ per\ term|join\ heptathlon\ pass\ benefit|join\ heptathlon\ pass\ benefits|try\ heptathlon\ pass\ benefit|try\ heptathlon\ pass\ benefits|book\ heptathlon\ pass\ benefit|book\ heptathlon\ pass\ benefits|reserve\ heptathlon\ pass\ benefit|reserve\ heptathlon\ pass\ benefits|schedule\ heptathlon\ pass\ benefit|schedule\ heptathlon\ pass\ benefits|attend\ heptathlon\ pass\ benefit|attend\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefit\ \&\ prizes|heptathlon\ pass\ benefits\ \&\ prizes|heptathlon\ pass\ benefit\ \+\ prizes|heptathlon\ pass\ benefits\ \+\ prizes|heptathlon\ pass\ benefit\ \&\ gifts|heptathlon\ pass\ benefits\ \&\ gifts|heptathlon\ pass\ benefit\ \+\ gifts|heptathlon\ pass\ benefits\ \+\ gifts|heptathlon\ pass\ benefit\ \&\ treats|heptathlon\ pass\ benefits\ \&\ treats|heptathlon\ pass\ benefit\ \+\ treats|heptathlon\ pass\ benefits\ \+\ treats|〔heptathlon\ pass\ benefit〕|〔heptathlon\ pass\ benefits〕|『heptathlon\ pass\ benefit』|『heptathlon\ pass\ benefits』|heptathlon\ pass\ benefit_|heptathlon\ pass\ benefits_|heptathlon\ pass\ benefit>|heptathlon\ pass\ benefits>|our\ weekly\ heptathlon\ pass\ benefit|our\ weekly\ heptathlon\ pass\ benefits|our\ monthly\ heptathlon\ pass\ benefit|our\ monthly\ heptathlon\ pass\ benefits|heptathlon\ pass\ benefits\ of\ \$75|weekly\ heptathlon\ pass\ benefits\ package|heptathlon\ pass\ benefit\ for\ casual\ staff|heptathlon\ pass\ benefits\ for\ casual\ staff|heptathlon\ pass\ benefit\ for\ agency\ staff|heptathlon\ pass\ benefits\ for\ agency\ staff|heptathlon\ pass\ benefit\ for\ associates|heptathlon\ pass\ benefits\ for\ associates|heptathlon\ pass\ benefit\ for\ consultants|heptathlon\ pass\ benefits\ for\ consultants|heptathlon\ pass\ benefit\ for\ bar\ staff|heptathlon\ pass\ benefits\ for\ bar\ staff|heptathlon\ pass\ benefit\ for\ leadership|heptathlon\ pass\ benefits\ for\ leadership|heptathlon\ pass\ benefit\ for\ supervisors|heptathlon\ pass\ benefits\ for\ supervisors|heptathlon\ pass\ benefit\ of\ 200\ dollars|heptathlon\ pass\ benefits\ of\ 200\ dollars|heptathlon\ pass\ benefit\ for\ employees\ only|heptathlon\ pass\ benefits\ for\ employees\ only|heptathlon\ pass\ benefit\ up\ to\ \$50|heptathlon\ pass\ benefits\ up\ to\ \$50|heptathlon\ pass\ benefit\ \$50|heptathlon\ pass\ benefits\ \$50|heptathlon\ pass\ benefit\ \-\ free|heptathlon\ pass\ benefits\ \-\ free|heptathlon\ pass\ benefit\ starting\ now|heptathlon\ pass\ benefits\ starting\ now|unlimited\ heptathlon\ pass\ benefit|unlimited\ heptathlon\ pass\ benefits|unlimited\ heptathlon\ pass\ benefit\ program|full\ heptathlon\ pass\ benefit|full\ heptathlon\ pass\ benefits|full\ heptathlon\ pass\ benefit\ program|comprehensive\ heptathlon\ pass\ benefit|comprehensive\ heptathlon\ pass\ benefits|comprehensive\ heptathlon\ pass\ benefit\ program|onsite\ heptathlon\ pass\ benefit|onsite\ heptathlon\ pass\ benefits|onsite\ heptathlon\ pass\ benefit\ program|on\-site\ heptathlon\ pass\ benefit|on\-site\ heptathlon\ pass\ benefits|on\-site\ heptathlon\ pass\ benefit\ program|heptathlon\ pass\ benefit\ programme|heptathlon\ pass\ benefits\ programme|heptathlon\ pass\ benefit\ programmes|heptathlon\ pass\ benefit\ \(annual\)|heptathlon\ pass\ benefits\ \(annual\)|heptathlon\ pass\ benefit\ covered|heptathlon\ pass\ benefits\ covered|heptathlon\ pass\ benefit\ upon\ joining|heptathlon\ pass\ benefits\ upon\ joining|heptathlon\ pass\ benefit\ on\ joining|heptathlon\ pass\ benefit\ when\ you\ join|heptathlon\ pass\ benefit\ program:|heptathlon\ pass\ benefit\ program\?|heptathlon\ pass\ benefits\ program:|\*\*heptathlon\ pass\ benefit\ program\*\*|\*heptathlon\ pass\ benefit\ program\*|heptathlon\ pass\ benefit\ deals|heptathlon\ pass\ benefit\ offers|heptathlon\ pass\ benefits\ deals|heptathlon\ pass\ benefits\ offers|heptathlon\ pass\ benefit\ included\?|heptathlon\ pass\ benefits\ included\?|heptathlon\ passes\ benefit|heptathlon\ passes\ benefits|heptathlon\ pass\ benefit\ guaranteed|heptathlon\ pass\ benefits\ guaranteed|heptathlon\ pass\ benefit\ on\ us|heptathlon\ pass\ benefits\ on\ us|heptathlon\ pass\ benefit\ too|heptathlon\ pass\ benefits\ too|heptathlon\ pass\ benefit\ in\ pay|heptathlon\ pass\ benefits\ in\ pay|heptathlon\ pass\ benefit\ \(level\ 2\)|heptathlon\ pass\ benefits\ \(level\ 2\)|heptathlon\ pass\ benefit\ level\ 2|heptathlon\ pass\ benefits\ level\ 2|heptathlon\ pass\ benefit\ \(level\ 3\)|heptathlon\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
