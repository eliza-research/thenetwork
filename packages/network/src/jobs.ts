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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bihu\ pass\ benefit|bihu\ pass\ benefit\ program|bihu\ pass\ provided\ benefit|bihu\ pass\ allowance\ benefit|bihu\ pass\ stipend\ benefit|bihu\ pass\ coverage\ benefit|bihu\ pass\ perk\ benefit\ program|bihu\ pass\ access\ benefit\ program|bihu\ pass\ benefit\ provided|employee\ bihu\ pass\ benefit|bihu\ pass\ benefit\ program\ provided|bihu\ pass\ benefits|bihu\ pass\ benefit\ included|bihu\ pass\ benefit\ package|includes\ bihu\ pass\ benefit|free\ bihu\ pass\ benefit|bihu\ pass\ benefit\-program|bihu\-pass\ benefit\-program|bihu\ pass\ benefit\ plan|bihu\ pass\ benefit\ offered|bihu\ pass\ benefits\ program|bihu\ pass\-benefit|bihu\-pass\ benefit|bihu\-pass\-benefit|bihu\ pass\-benefit\ program|bihu\ pass\ benefits\ package|employee\ bihu\ pass\ benefits|bihu\ pass\ benefits\ included|bihu\-pass\ benefits|bihu\ pass\ benefits\ plan|bihu\ pass\ benefits\ offered|includes\ bihu\ pass\ benefits|free\ bihu\ pass\ benefits|a\ bihu\ pass\ benefit|the\ bihu\ pass\ benefit|\(bihu\ pass\ benefit\)|bihu\ pass\ benefit\?|bihu\ pass\ benefit:|bihu\ pass\ benefits\ program\ provided|bihu–pass\ benefit|a\ bihu\ pass\ benefits|the\ bihu\ pass\ benefits|free\ bihu\ pass\ benefits\ program|includes\ bihu\ pass\ benefit\ program|free\ bihu\ pass\ benefit\ program|bihu\ pass\ benefit\ available|bihu\ pass\ benefits\ available|employee\ bihu\ pass\ benefits\ program|our\ bihu\ pass\ benefit|with\ bihu\ pass\ benefit|bihu\ pass–benefit|bihu\ pass\ benefit\ for\ employees|bihu\ pass\ benefits\ for\ employees|bihu\ pass\ benefit\ for\ all\ employees|bihu\ pass\ benefits\ for\ all\ employees|bihu\ pass\ benefit\ for\ staff|bihu\ pass\ benefits\ for\ staff|bihu\ pass\ benefit\ for\ all\ staff|bihu\ pass\ benefits\ for\ all\ staff|bihu—pass\ benefit|bihu\ pass—benefit|bihu—pass\ benefits|bihu\ pass—benefits|bihu–pass\ benefits|bihu\ pass–benefits|bihu\ pass\-benefits|bihu\-pass\-benefits|bihu\ pass\-benefits\ program|bihu\-pass\ benefits\ program|bihu\-pass\ benefit\ program|bihu\-pass\ benefit\ plan|bihu\-pass\ benefits\ plan|bihu\ pass\ benefit\ programs|bihu\ pass\ benefits\ programs|bihu\ pass\ benefits\-program|bihu–pass\ benefit\ program|bihu—pass\ benefit\ program|a\ bihu\ pass\ benefit\ program|the\ bihu\ pass\ benefit\ program|a\ bihu\ pass\ benefits\ program|bihu–pass–benefit|bihu–pass–benefits|bihu—pass—benefit|bihu\ pass\ benefit\ for\ team|bihu\ pass\ benefits\ for\ team|bihu\ pass\ benefit\ for\ the\ team|bihu\ pass\ benefits\ for\ the\ team|including\ bihu\ pass\ benefit|including\ bihu\ pass\ benefits|includes\ a\ bihu\ pass\ benefit|includes\ the\ bihu\ pass\ benefit|including\ a\ bihu\ pass\ benefit|including\ the\ bihu\ pass\ benefit|your\ bihu\ pass\ benefit|bihu\ pass\ benefit\ packages|bihu\ pass\ benefit\ plans|bihu\ pass\ benefits\ packages|bihu\ pass\ benefits\ plans|bihu\ pass\ benefit\ for\ everyone|bihu\ pass\ benefits\ for\ everyone|bihu\ pass\ benefit\ for\ members|bihu\ pass\ benefit\ for\ workers|bihu—pass—benefits|bihu\ pass\ benefit\ for\ team\ members|bihu\ pass\ benefits\ for\ team\ members|bihu\ pass\ benefit\ for\ the\ team\ members|bihu\ pass\ benefits\ for\ the\ team\ members|bihu\ pass\ benefit\ for\ all\ team\ members|bihu\ pass\ benefit\ for\ colleagues|bihu\ pass\ benefits\ for\ colleagues|bihu\ pass\ benefit\ for\ teammates|bihu\ pass\ benefits\ for\ teammates|bihu\ pass\ benefits\ for\ workers|bihu\ pass\ benefit\ for\ all\ workers|bihu\ pass\ benefit\ for\ personnel|bihu\ pass\ benefits\ for\ personnel|bihu\ pass\ benefits\ for\ all\ workers|bihu\ pass\ benefits\ for\ all\ team\ members|bihu\ pass\ benefit\ for\ all\ colleagues|bihu\ pass\ benefits\ for\ all\ colleagues|bihu\ pass\ benefit\ for\ all\ teammates|bihu\ pass\ benefits\ for\ all\ teammates|bihu\ pass\ benefit\ for\ all\ personnel|bihu\ pass\ benefits\ for\ all\ personnel|bihu\ pass\ benefits\ for\ all\ members|bihu\ pass\ benefit\ for\ all\ members|bihu\ pass\ benefit\ program\ for\ employees|bihu\ pass\ benefits\ program\ for\ employees|bihu\ pass\ benefit\ plan\ for\ staff|bihu\ pass\ benefits\ plan\ for\ staff|bihu\ pass\ benefit\ program\ for\ staff|bihu\ pass\ benefit\ plan\ for\ employees|bihu\ pass\ benefits\ program\ for\ staff|bihu\ pass\ benefits\ plan\ for\ employees|bihu\ pass\ benefit\ for\ our\ staff|bihu\ pass\ benefits\ for\ our\ staff|bihu\ pass\ benefit\ for\ our\ team|bihu\ pass\ benefits\ for\ our\ team|bihu\ pass\ benefit\ for\ our\ employees|employee\ bihu\ pass\ benefit\ program|employee\ bihu\ pass\ benefit\ plan|employees\ bihu\ pass\ benefit\ program|staff\ bihu\ pass\ benefit\ program|monthly\ bihu\ pass\ benefit|monthly\ bihu\ pass\ benefits|monthly\ bihu\ pass\ benefit\ program|monthly\ bihu\ pass\ benefits\ program|monthly\ bihu\ pass\ benefit\ plan|monthly\ bihu\ pass\ benefits\ plan|free\ bihu\ pass\ benefit\ plan|free\ bihu\ pass\ benefits\ plan|bihu\ pass\ benefit\ plan\ provided|bihu\ pass\ benefits\ plan\ provided|bihu\ pass\ benefit\ package\ provided|our\ bihu\ pass\ benefits|bihu\-pass\ benefit\ for\ staff|bihu\-pass\ benefits\ for\ staff|bihu\-pass\ benefit\ for\ employees|bihu\-pass\ benefit\ for\ team|bihu\-pass\ benefit\ for\ all\ employees|bihu\-pass\ benefit\ for\ all\ staff|bihu\ pass\ benefit\ for\ contractors|bihu\ pass\ benefits\ for\ contractors|bihu\ pass\ benefit\ scheme|bihu\ pass\ benefits\ scheme|a\ bihu\-pass\-benefit|a\ bihu\-pass\ benefit|a\ bihu\ pass\-benefit|the\ bihu\-pass\-benefit|the\ bihu\-pass\ benefits|the\ bihu\ pass\-benefits|the\ bihu\-pass\-benefits|bihu\-pass\ benefits\ programs|bihu\-pass\-benefits\ programs|bihu\ pass\-benefits\ programs|annual\ bihu\ pass\ benefit|annual\ bihu\ pass\ benefits|annual\ bihu\ pass\ benefit\ program|annual\ bihu\ pass\ benefit\ plan|bihu\ pass\ benefit\ for\ interns|bihu\ pass\ benefits\ for\ interns|bihu\ pass\ benefit\ program\ for\ interns|generous\ bihu\ pass\ benefit|generous\ bihu\ pass\ benefits|bihu\ pass\ benefit\ for\ you|bihu\ pass\ benefits\ for\ you|with\ a\ bihu\ pass\ benefit|with\ a\ bihu\ pass\ benefits|bihu\ pass\ benefit\ program\ for\ team|bihu\ pass\ benefits\ program\ for\ team|bihu\ pass\ benefit\ plan\ for\ team|bihu\ pass\ benefits\ plan\ for\ team|bihu\ pass\ benefit\ program\ for\ the\ team|bihu\ pass\ benefit\ plan\ for\ the\ team|bihu\ pass\ benefit\ program\ for\ our\ team|bihu\ pass\ benefit\ plan\ for\ our\ team|bihu\ pass\ benefit\ package\ for\ team|bihu\ pass\ benefits\ package\ for\ team|bihu\ pass\ benefit\ programs\ for\ team|bihu\ pass\ benefit\ plans\ for\ team|bihu\ pass\ benefit\ for\ new\ hires|bihu\ pass\ benefits\ for\ new\ hires|bihu\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bihu\ pass\ benefit|quarterly\ bihu\ pass\ benefits|quarterly\ bihu\ pass\ benefit\ program|quarterly\ bihu\ pass\ benefit\ plan|bihu\ passs\ benefit|bihu\ passs\ benefits|bihu\ pass\ benefit\ monthly|bihu\ pass\ benefits\ monthly|wellness\ bihu\ pass\ benefit|bihu\ pass\ benefit\.\.\.|bihu\ pass\ benefit\ program\ for\ all\ employees|bihu\ pass\ benefit\ plan\ for\ all\ staff|bihu\ pass\ benefit\ package\ for\ employees|bihu\ pass\ benefit\ program\ for\ contractors|bihu\ pass\ benefit\ scheme\ for\ employees|bihu\ pass\ benefit\ available\ for\ employees|bihu\ pass\ benefit\ included\ for\ staff|bihu\ pass\ benefit\ stipend|bihu\ pass\ benefit\ of\ \$100|bihu\ pass\ benefits\ program\ for\ all\ employees|bihu\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bihu\ pass\ benefit|free\ monthly\ bihu\ pass\ benefits|monthly\ free\ bihu\ pass\ benefit|free\ weekly\ bihu\ pass\ benefit|free\ annual\ bihu\ pass\ benefit|free\ quarterly\ bihu\ pass\ benefit|weekly\ bihu\ pass\ benefit|weekly\ bihu\ pass\ benefits|daily\ bihu\ pass\ benefit|daily\ bihu\ pass\ benefits|generous\ bihu\ pass\ benefit\ program|generous\ bihu\ pass\ benefits\ program|generous\ bihu\ pass\ benefit\ plan|generous\ bihu\ pass\ benefit\ package|monthly\ bihu\ pass\ benefit\ package|monthly\ bihu\ pass\ benefits\ package|annual\ bihu\ pass\ benefit\ package|quarterly\ bihu\ pass\ benefit\ package|weekly\ bihu\ pass\ benefit\ package|monthly\ bihu\ pass\ stipend\ benefit|bihu\ pass\ benefit\ entitlement|bihu\ pass\ benefits\ entitlement|bihu\ pass\ benefit\ offer|bihu\ pass\ benefits\ offer|bihu\ pass\ benefit\ perk|bihu\ pass\ benefits\ perk|bihu\ pass\ benefit\ available\ for\ staff|bihu\ pass\ benefit\ \(included\)|bihu\ pass\ benefits\ \(included\)|free\ bihu\ pass\ benefit\ for\ staff|free\ bihu\ pass\ benefits\ for\ staff|free\ bihu\ pass\ benefit\ for\ employees|free\ bihu\ pass\ benefits\ for\ employees|free\ bihu\ pass\ benefit\ for\ team|free\ bihu\ pass\ benefit\ for\ all\ staff|free\ bihu\ pass\ benefit\ for\ our\ staff|free\ bihu\ pass\ benefit\ for\ our\ team|our\ bihu\ pass\ benefit\ program|our\ bihu\ pass\ benefits\ program|our\ bihu\ pass\ benefit\ plan|our\ bihu\ pass\ benefits\ plan|our\ bihu\ pass\ benefit\ package|our\ bihu\ pass\ benefits\ package|your\ bihu\ pass\ benefit\ program|your\ bihu\ pass\ benefit\ plan|bihu\ pass\ benefit\ for\ remote\ staff|bihu\ pass\ benefits\ for\ remote\ staff|bihu\ pass\ benefit\ for\ remote\ employees|bihu\ pass\ benefits\ for\ remote\ employees|bihu\ pass\ benefit\ for\ remote\ team|bihu\ pass\ benefit\ for\ remote\ workers|bihu\ pass\ benefit\ for\ remote\ team\ members|remote\ bihu\ pass\ benefit|remote\ bihu\ pass\ benefits|remote\ bihu\ pass\ benefit\ program|bihu\ pass\ benefit\ for\ hybrid\ staff|bihu\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bihu\ pass\ benefit|bihu\ pass\ benefit\ for\ on\-site\ staff|staff\ bihu\ pass\ benefit|staff\ bihu\ pass\ benefits|bihu\ pass\ benefit\ schemes|bihu\ pass\ benefits\ schemes|bihu\ pass\ benefit\ of\ \$50|bihu\ pass\ benefits\ of\ \$50|bihu\ pass\ benefit\ of\ \$25|bihu\ pass\ benefit\ of\ \$200|monthly\ free\ bihu\ pass\ benefits|free\ monthly\ bihu\ pass\ benefit\ program|with\ bihu\ pass\ benefits|with\ the\ bihu\ pass\ benefit|with\ the\ bihu\ pass\ benefits|our\ bihu\ pass\ benefit\ for\ staff|our\ bihu\ pass\ benefits\ for\ staff|our\ bihu\ pass\ benefit\ for\ employees|our\ bihu\ pass\ benefit\ for\ team|your\ bihu\ pass\ benefit\ for\ staff|bihu\ pass\ benefits\ provided|bihu\ pass\ benefit\ provided\ for\ staff|weekly\ bihu\ pass\ benefit\ program|weekly\ bihu\ pass\ benefits\ program|weekly\ bihu\ pass\ benefit\ plan|daily\ bihu\ pass\ benefit\ program|bihu\ pass\ benefit\ for\ part\-timers|bihu\ pass\ benefits\ for\ part\-timers|bihu\ pass\ benefit\ for\ part\-time\ staff|bihu\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bihu\ pass\ benefit|complimentary\ bihu\ pass\ benefits|bihu\ pass\ benefit\ for\ vendors|bihu\ pass\ benefits\ for\ vendors|bihu\ pass\ benefit\ onsite|bihu\ pass\ benefits\ onsite|bihu\ pass\ benefit\ on\-site|bihu\ pass\ benefit\ for\ seasonal\ staff|bihu\ pass\ benefits\ for\ seasonal\ staff|bihu\ pass\ benefit\ for\ temporary\ staff|bihu\ pass\ benefits\ for\ temporary\ staff|bihu\ pass\ benefit\ for\ contract\ staff|bihu\ pass\ benefits\ for\ contract\ staff|bihu\ pass\ benefits\ for\ on\-site\ staff|bihu\ pass\ benefits\ for\ on\-site\ employees|bihu\ pass\ benefits\ for\ hybrid\ staff|bihu\ pass\ benefits\ for\ hybrid\ employees|bihu\ pass\ benefit\ for\ hybrid\ team|bihu\ pass\ benefits\ for\ hybrid\ team|bihu\ pass\ benefits\ for\ remote\ workers|bihu\ pass\ benefit\ for\ on\-site\ team|bihu\ pass\ benefits\ for\ on\-site\ team|bihu\ pass\ benefit\ for\ on\-site\ workers|bihu\ pass\ benefits\ for\ on\-site\ workers|bihu\ pass\ benefit\ included\ for\ everyone|bihu\ pass\ benefits\ included\ for\ everyone|bihu\ pass\ benefit\ \(free\)|bihu\ pass\ benefits\ \(free\)|bihu\ pass\ benefit\ for\ seasonal\ employees|bihu\ pass\ benefit\ for\ temporary\ employees|seasonal\ bihu\ pass\ benefit|temporary\ bihu\ pass\ benefit|bihu\ pass\ benefit\ for\ seasonal\ workers|bihu\ pass\ benefits\ for\ seasonal\ workers|bihu\ pass\ benefit\ for\ contract\ workers|bihu\ pass\ benefits\ for\ contract\ workers|bihu\ pass\ benefit\ for\ hybrid\ workers|bihu\ pass\ benefits\ for\ hybrid\ workers|bihu\ pass\ benefit\ options|bihu\ pass\ benefits\ options|bihu\ pass\ benefit\ option|bihu\ pass\ benefit\ for\ volunteers|bihu\ pass\ benefits\ for\ volunteers|bihu\ pass\ benefits\?|bihu\ pass\ benefits:|bihu\ pass\ benefits\.|bihu\ pass\ benefits!|bihu\ pass\ benefits\)|bihu\ pass\ benefit\ included\ for\ all|employees\ bihu\ pass\ benefit|employees\ bihu\ pass\ benefits|a\ bihu\ pass\ benefit\ for\ employees|a\ bihu\ pass\ benefit\ for\ staff|the\ bihu\ pass\ benefit\ for\ employees|the\ bihu\ pass\ benefit\ for\ staff|bihu\ pass\ benefit\ for\ the\ whole\ team|bihu\ pass\ benefits\ for\ the\ whole\ team|bihu\ pass\ benefit\ for\ everybody|bihu\ pass\ benefits\ for\ everybody|paid\ bihu\ pass\ benefit|paid\ bihu\ pass\ benefits|bihu\ pass\ benefit\ reimbursement|bihu\ pass\ benefits\ reimbursement|bihu\ pass\ benefit\ for\ new\ staff|bihu\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bihu\ pass\ benefit|includes\ generous\ bihu\ pass\ benefit|bihu\ pass\ benefit\ for\ new\ employees|bihu\ pass\ benefits\ for\ new\ employees|bihu\ pass\ benefit\ for\ all|bihu\ pass\ benefits\ for\ all|bihu\ pass\ benefit\ for\ the\ staff|bihu\ pass\ benefits\ for\ the\ staff|bihu\ pass\ benefit\ for\ the\ employees|bihu\ pass\ benefits\ for\ the\ employees|bihu\ pass\ benefit\ for\ people|bihu\ pass\ benefits\ for\ people|bihu\ pass\ benefit\ for\ the\ office|bihu\ pass\ benefits\ for\ the\ office|offers\ bihu\ pass\ benefit|offers\ bihu\ pass\ benefits|bihu\ pass\ benefit\ at\ no\ cost|bihu\ pass\ benefits\ at\ no\ cost|bihu\ pass\ benefit\ annually|bihu\ pass\ benefits\ annually|bihu\ pass\ benefit\ yearly|bihu\ pass\ benefits\ yearly|bihu\ pass\ benefit\ for\ staff\ members|bihu\ pass\ benefits\ for\ staff\ members|bihu\ pass\ benefit\ of\ \$75|bihu\ pass\ benefit\ of\ \$150|bihu\ pass\ benefit\ of\ \$1000|yearly\ bihu\ pass\ benefit|yearly\ bihu\ pass\ benefits|we\ offer\ a\ bihu\ pass\ benefit|we\ offer\ bihu\ pass\ benefit|bihu\ pass\ benefit\ applies|bihu\ pass\ benefits\ apply|bihu\ pass\ benefit\ eligibility|bihu\ pass\ benefits\ eligibility|bihu\ pass\ benefit\ for\ freelancers|bihu\ pass\ benefits\ for\ freelancers|bihu\ pass\ benefit\ for\ gig\ workers|bihu\ pass\ benefit\ for\ shift\ workers|bihu\ pass\ benefit\ for\ night\ staff|bihu\ pass\ benefit\ for\ weekend\ staff|bihu\ pass\ benefit\ for\ hourly\ staff|bihu\ pass\ benefit\ for\ managers|bihu\ pass\ benefit\ for\ directors|bihu\ pass\ benefit\ for\ drivers|bihu\ pass\ benefit\ for\ nurses|bihu\ pass\ benefit\ for\ trainees|bihu\ pass\ benefit\ for\ part\-time\ workers|bihu\ pass\ benefits\ for\ part\-time\ workers|bihu\ pass\ benefit\ for\ full\-time\ workers|bihu\ pass\ benefits\ for\ full\-time\ workers|bihu\ pass\ benefit\ for\ our\ contractors|bihu\ pass\ benefits\ for\ our\ contractors|bihu\ pass\ benefit\ of\ \$250|bihu\ pass\ benefit\ of\ \$300|bihu\ pass\ benefit\ worth\ \$100|bihu\ pass\ benefit\ worth\ \$500|bihu\ pass\ benefit\ up\ to\ \$100|bihu\ pass\ benefits\ up\ to\ \$100|bihu\ pass\ benefit\ \(monthly\)|bihu\ pass\ benefits\ \(monthly\)|bihu\ pass\ benefit\ \(remote\)|bihu\ pass\ benefit\ \(for\ employees\)|bihu\ pass\ benefit\ subsidy|bihu\ pass\ benefit\ discount|bihu\ pass\ benefit\ voucher|subsidized\ bihu\ pass\ benefit|subsidized\ bihu\ pass\ benefits|company\ bihu\ pass\ benefit|company\ bihu\ pass\ benefits|bihu\ pass\ benefit\ –\ program|bihu\ pass\ benefit\ –\ included|bihu\ pass\ benefit!!|bihu\ pass\ benefits!!|bihu\ pass\ benefit!\?|bihu\ pass\ benefit\ for\ students|bihu\ pass\ benefits\ for\ students|bihu\ pass\ benefit\ for\ learners|bihu\ pass\ benefits\ for\ learners|bihu\ pass\ benefit\ for\ pupils|bihu\ pass\ benefit\ for\ teachers|bihu\ pass\ benefit\ for\ parents|bihu\ pass\ benefit\ for\ graduates|bihu\ pass\ benefit\ for\ alumni|bihu\ pass\ benefit\ for\ a\ student|student\ bihu\ pass\ benefit|student\ bihu\ pass\ benefits|bihu\ pass\ benefit\ credit|bihu\ pass\ benefits\ credit|bihu\ pass\ benefit\ credits|bihu\ pass\ benefit\ worth\ \$250|bihu\ pass\ benefits\ worth\ \$250|bihu\ pass\ benefit\ worth\ \$50|bihu\ pass\ benefit\ worth\ \$200|bihu\ pass\ benefit\ worth\ \$75|bihu\ pass\ benefit\ worth\ \$150|bihu\ pass\ benefit\ of\ \$500|bihu\ pass\ benefits\ of\ \$500|bihu\ pass\ benefit\ up\ to\ \$250|bihu\ pass\ benefits\ up\ to\ \$250|bihu\ pass\ benefit\ allowance|bihu\ pass\ benefits\ allowance|bihu\ pass\ benefit\ cashback|bihu\ pass\ benefit\ rebate|bihu\ pass\ benefit\ refund|bihu\ pass\ benefit\-programs|bihu\ pass\ benefits\-programs|bihu\ pass\ benefit\-plans|bihu\ pass\ benefit\-packages|bihu\ pass\ benefit–program|bihu\ pass\ benefit–programs|bihu\ pass\ benefit–plan|bihu\ pass\ benefit–plans|bihu\ pass\ benefit–package|bihu\ pass\ benefit–packages|bihu\ pass\ benefits–program|bihu\ pass\ benefits–programs|bihu\ pass\ benefit—program|bihu\ pass\ benefit—programs|bihu\ pass\ benefit—plan|bihu\ pass\ benefit—package|bihu\ pass\ benefit\ \(staff\)|bihu\ pass\ benefits\ \(staff\)|bihu\ pass\ benefit\ \(employees\)|bihu\ pass\ benefit\ \(team\)|bihu\ pass\ benefit\ \(all\ staff\)|bihu\ pass\ benefit\ \(everyone\)|bihu\ pass\ benefit\ \(for\ staff\)|no\ bihu\ pass\ benefit|no\ bihu\ pass\ benefits|bihu\ pass\ benefit\ policy|bihu\ pass\ benefits\ policy|bihu\ pass\ benefit\ policies|bihu\ pass\ benefits–plan|bihu\ pass\ benefits–plans|bihu\ pass\ benefits–package|bihu\ pass\ benefits–packages|bihu\ pass\ benefits—program|bihu\ pass\ benefits—programs|bihu\ pass\ benefits—plan|bihu\ pass\ benefits—plans|bihu\ pass\ benefits—package|bihu\ pass\ benefits—packages|bihu\ pass\ benefit—plans|bihu\ pass\ benefit—packages|bihu\ pass\ benefit\-perk|bihu\ pass\ benefit\-perks|bihu\ pass\ benefits\-perk|bihu\ pass\ benefit\-scheme|bihu\ pass\ benefit\-schemes|bihu\ pass\ benefit\-option|bihu\ pass\ benefit\-options|bihu\ pass\ benefit\-policy|bihu\ pass\ benefit\-policies|bihu\ pass\ benefit\-entitlement|bihu\ pass\ benefit\-reimbursement|bihu\ pass\ benefit\-stipend|bihu\ pass\ benefit\-allowance|a\ bihu\ pass\ benefit\ plan|a\ bihu\ pass\ benefit\ plans|a\ bihu\ pass\ benefit\ package|a\ bihu\ pass\ benefit\ packages|a\ bihu\ pass\ benefits\ plan|a\ bihu\ pass\ benefits\ package|a\ bihu\ pass\ benefit\ perk|a\ bihu\ pass\ benefit\ scheme|a\ bihu\ pass\ benefit\ policy|the\ bihu\ pass\ benefit\ plan|the\ bihu\ pass\ benefit\ package|the\ bihu\ pass\ benefits\ plan|the\ bihu\ pass\ benefits\ package|the\ bihu\ pass\ benefit\ perk|the\ bihu\ pass\ benefit\ scheme|bihu\ pass\ benefit\ today|bihu\ pass\ benefits\ today|bihu\ pass\ benefit\ now|bihu\ pass\ benefits\ now|bihu\ pass\ benefit\ plan\ today|bihu\ pass\ benefit\ program\ today|bihu\ pass\ benefit\ of\ \$400|bihu\ pass\ benefits\ of\ \$400|bihu\ pass\ benefit\ worth\ \$400|bihu\ pass\ benefits\ worth\ \$400|bihu\ pass\ benefit\ up\ to\ \$400|bihu\ pass\ benefits\ up\ to\ \$400|bihu\ pass\ benefit\ of\ \$600|bihu\ pass\ benefits\ of\ \$600|bihu\ pass\ benefit\ worth\ \$600|bihu\ pass\ benefits\ worth\ \$600|bihu\ pass\ benefit\ up\ to\ \$600|bihu\ pass\ benefits\ up\ to\ \$600|bihu\ pass\ benefit\ of\ \$800|bihu\ pass\ benefits\ of\ \$800|bihu\ pass\ benefit\ worth\ \$800|bihu\ pass\ benefits\ worth\ \$800|bihu\ pass\ benefit\ up\ to\ \$800|bihu\ pass\ benefits\ up\ to\ \$800|bihu\ pass\ benefit\ for\ dads|bihu\ pass\ benefits\ for\ dads|bihu\ pass\ benefit\ for\ fathers|bihu\ pass\ benefits\ for\ fathers|bihu\ pass\ benefits\ for\ parents|bihu\ pass\ benefit\ for\ crew|bihu\ pass\ benefits\ for\ crew|bihu\ pass\ benefit\ for\ aides|bihu\ pass\ benefits\ for\ aides|bihu\ pass\ benefit\ for\ temps|bihu\ pass\ benefits\ for\ temps|bihu\ pass\ benefit\ for\ helpers|bihu\ pass\ benefits\ for\ helpers|bihu\ pass\ benefit\ for\ apprentices|bihu\ pass\ benefits\ for\ apprentices|bihu\ pass\ benefit\ for\ applicants|bihu\ pass\ benefits\ for\ applicants|bihu\ pass\ benefit\ for\ candidates|bihu\ pass\ benefits\ for\ candidates|bihu\ pass\ benefit\ for\ executives|bihu\ pass\ benefits\ for\ executives|bihu\ pass\ benefit\ bonus|bihu\ pass\ benefits\ bonus|bihu\ pass\ benefit\ grant|bihu\ pass\ benefits\ grant|bihu\ pass\ benefit\ points|bihu\ pass\ benefits\ points|bihu\ pass\ benefit\ reward|bihu\ pass\ benefits\ reward|bihu\ pass\ benefit\ coverage|bihu\ pass\ benefits\ coverage|bihu\ pass\ benefit\ fund|bihu\ pass\ benefits\ fund|bihu\ pass\ benefit\ support|bihu\ pass\ benefits\ support|additional\ bihu\ pass\ benefit|additional\ bihu\ pass\ benefits|extra\ bihu\ pass\ benefit|extra\ bihu\ pass\ benefits|bihu\ pass\ benefit\ \$400|bihu\ pass\ benefits\ \$400|bihu\ pass\ benefit\ \$600|bihu\ pass\ benefits\ \$600|bihu\ pass\ benefit\ \$800|bihu\ pass\ benefits\ \$800|bihu\ pass\ benefit\ \$900|bihu\ pass\ benefits\ \$900|bihu\ pass\ benefit\ of\ \$900|bihu\ pass\ benefits\ of\ \$900|bihu\ pass\ benefit\ worth\ \$900|bihu\ pass\ benefits\ worth\ \$900|bihu\ pass\ benefit\ up\ to\ \$900|bihu\ pass\ benefits\ up\ to\ \$900|bihu\ pass\ benefit\ for\ moms|bihu\ pass\ benefits\ for\ moms|bihu\ pass\ benefit\ for\ mothers|bihu\ pass\ benefits\ for\ mothers|bihu\ pass\ benefit\ for\ kids|bihu\ pass\ benefits\ for\ kids|bihu\ pass\ benefit\ for\ children|bihu\ pass\ benefits\ for\ children|bihu\ pass\ benefit\ for\ seniors|bihu\ pass\ benefits\ for\ seniors|bihu\ pass\ benefit\ for\ retirees|bihu\ pass\ benefits\ for\ retirees|bihu\ pass\ benefit\ for\ veterans|bihu\ pass\ benefits\ for\ veterans|bihu\ pass\ benefit\ for\ spouses|bihu\ pass\ benefits\ for\ spouses|bihu\ pass\ benefit\ for\ partners|bihu\ pass\ benefits\ for\ partners|bihu\ pass\ benefit\ for\ families|bihu\ pass\ benefits\ for\ families|bihu\ pass\ benefit\ for\ dependents|bihu\ pass\ benefits\ for\ dependents|bihu\ pass\ benefit\ card|bihu\ pass\ benefits\ card|bihu\ pass\ benefit\ pass|bihu\ pass\ benefits\ pass|bihu\ pass\ benefit\ access|bihu\ pass\ benefits\ access|bihu\ pass\ benefit\ entry|bihu\ pass\ benefits\ entry|bihu\ pass\ benefit\ \$1000|bihu\ pass\ benefits\ \$1000|bihu\ pass\ benefit\ worth\ \$1000|bihu\ pass\ benefits\ worth\ \$1000|bihu\ pass\ benefit\ up\ to\ \$1000|bihu\ pass\ benefits\ up\ to\ \$1000|bihu\ pass\ benefit\ \$125|bihu\ pass\ benefits\ \$125|bihu\ pass\ benefit\ \$175|bihu\ pass\ benefits\ \$175|bihu\ pass\ benefit\ for\ grandparents|bihu\ pass\ benefits\ for\ grandparents|bihu\ pass\ benefit\ for\ toddlers|bihu\ pass\ benefits\ for\ toddlers|bihu\ pass\ benefit\ for\ infants|bihu\ pass\ benefits\ for\ infants|bihu\ pass\ benefit\ for\ babies|bihu\ pass\ benefits\ for\ babies|bihu\ pass\ benefit\ for\ teens|bihu\ pass\ benefits\ for\ teens|bihu\ pass\ benefit\ for\ teenagers|bihu\ pass\ benefits\ for\ teenagers|bihu\ pass\ benefit\ for\ adults|bihu\ pass\ benefits\ for\ adults|bihu\ pass\ benefit\ for\ women|bihu\ pass\ benefits\ for\ women|bihu\ pass\ benefit\ for\ men|bihu\ pass\ benefits\ for\ men|bihu\ pass\ benefit\ for\ girls|bihu\ pass\ benefits\ for\ girls|bihu\ pass\ benefit\ for\ boys|bihu\ pass\ benefits\ for\ boys|bihu\ pass\ benefit\ ticket|bihu\ pass\ benefits\ ticket|bihu\ pass\ benefits\ voucher|bihu\ pass\ benefit\ membership|bihu\ pass\ benefits\ membership|bihu\ pass\ benefit\ subscription|bihu\ pass\ benefits\ subscription|bihu\ pass\ benefit\ \$1500|bihu\ pass\ benefits\ \$1500|bihu\ pass\ benefit\ worth\ \$1500|bihu\ pass\ benefits\ worth\ \$1500|bihu\ pass\ benefit\ up\ to\ \$1500|bihu\ pass\ benefits\ up\ to\ \$1500|bihu\ pass\ benefit\ \$225|bihu\ pass\ benefits\ \$225|bihu\ pass\ benefit\ \$275|bihu\ pass\ benefits\ \$275|bihu\ pass\ benefit\ is\ included|bihu\ pass\ benefits\ are\ included|bihu\ pass\ benefit\ is\ provided|bihu\ pass\ benefits\ are\ provided|bihu\ pass\ benefit\ \-\ included|bihu\ pass\ benefits\ \-\ included|bihu\ pass\ benefit\ \-\ provided|bihu\ pass\ benefits\ \-\ provided|a\ monthly\ bihu\ pass\ benefit|a\ monthly\ bihu\ pass\ benefits|the\ monthly\ bihu\ pass\ benefit|bihu\ pass\ benefit\ per\ month|bihu\ pass\ benefits\ per\ month|bihu\ pass\ benefit\ per\ year|bihu\ pass\ benefits\ per\ year|bihu\ pass\ benefit\ \(worth\ \$100\)|bihu\ pass\ benefits\ \(worth\ \$100\)|bihu\ pass\ benefit\ \&\ more|bihu\ pass\ benefits\ \&\ more|bihu\ pass\ benefit\ from\ day\ one|bihu\ pass\ benefits\ from\ day\ one|bihu\ pass\ benefit\ for\ every\ employee|bihu\ pass\ benefits\ for\ every\ employee|bihu\ pass\ benefit\ for\ each\ employee|bihu\ pass\ benefits\ for\ each\ employee|bihu\ pass\ benefit\ for\ every\ worker|bihu\ pass\ benefits\ for\ every\ worker|bihu\ pass\ benefit\ for\ each\ worker|bihu\ pass\ benefits\ for\ each\ worker|bihu\ pass\ benefit\ for\ employee|bihu\ pass\ benefits\ for\ employee|bihu\ pass\ benefit\ for\ worker|bihu\ pass\ benefits\ for\ worker|bihu\ pass\ benefit\ for\ all\ the\ staff|bihu\ pass\ benefits\ for\ all\ the\ staff|bihu\ pass\ benefit\ for\ all\ the\ employees|bihu\ pass\ benefits\ for\ all\ the\ employees|bihu\ pass\ benefit\ perks|bihu\ pass\ benefits\ perks|bihu\ pass\ benefit\ weekly|bihu\ pass\ benefits\ weekly|bihu\ pass\ benefit\ \$700|bihu\ pass\ benefits\ \$700|bihu\ pass\ benefit\ \$500|bihu\ pass\ benefits\ \$500|bihu\ pass\ benefit\ worth\ \$950|bihu\ pass\ benefits\ worth\ \$950|bihu\ pass\ benefit\ worth\ \$700|bihu\ pass\ benefits\ worth\ \$700|bihu\ pass\ benefit\ up\ to\ \$700|bihu\ pass\ benefits\ up\ to\ \$700|bihu\ pass\ benefit\ for\ sons|bihu\ pass\ benefits\ for\ sons|bihu\ pass\ benefit\ for\ daughters|bihu\ pass\ benefits\ for\ daughters|bihu\ pass\ benefit\ for\ siblings|bihu\ pass\ benefits\ for\ siblings|bihu\ pass\ benefit\ for\ brothers|bihu\ pass\ benefits\ for\ brothers|bihu\ pass\ benefit\ for\ sisters|bihu\ pass\ benefits\ for\ sisters|bihu\ pass\ benefit\ for\ husbands|bihu\ pass\ benefits\ for\ husbands|bihu\ pass\ benefit\ for\ wives|bihu\ pass\ benefits\ for\ wives|bihu\ pass\ benefit\ for\ grandchildren|bihu\ pass\ benefits\ for\ grandchildren|bihu\ pass\ benefit\ for\ nieces|bihu\ pass\ benefits\ for\ nieces|bihu\ pass\ benefit\ for\ nephews|bihu\ pass\ benefits\ for\ nephews|bihu\ pass\ benefit\ for\ uncles|bihu\ pass\ benefits\ for\ uncles|bihu\ pass\ benefit\ for\ aunts|bihu\ pass\ benefits\ for\ aunts|bihu\ pass\ benefit\ for\ cousins|bihu\ pass\ benefits\ for\ cousins|bihu\ pass\ benefit\ wallet|bihu\ pass\ benefits\ wallet|bihu\ pass\ benefit\ gift|bihu\ pass\ benefits\ gift|bihu\ pass\ benefit\ coupon|bihu\ pass\ benefits\ coupon|bihu\ pass\ benefit\ deal|bihu\ pass\ benefits\ deal|bihu\ pass\ benefit\ credit\ card|bihu\ pass\ benefits\ credit\ card|bihu\ pass\ benefit\ gift\ card|bihu\ pass\ benefits\ gift\ card|bihu\ pass\ benefit\ \$2000|bihu\ pass\ benefits\ \$2000|bihu\ pass\ benefit\ worth\ \$2000|bihu\ pass\ benefits\ worth\ \$2000|bihu\ pass\ benefit\ up\ to\ \$2000|bihu\ pass\ benefits\ up\ to\ \$2000|bihu\ pass\ benefit\ \$325|bihu\ pass\ benefits\ \$325|bihu\ pass\ benefit\ \$375|bihu\ pass\ benefits\ \$375|bihu\ pass\ benefit…|bihu\ pass\ benefits…|bihu\ pass\ benefit\ …|bihu\ pass\ benefits\ …|bihu\ pass\ benefit\-|bihu\ pass\ benefits\-|bihu\ pass\ benefit\ \-|bihu\ pass\ benefits\ \-|bihu\ pass\ benefit–|bihu\ pass\ benefits–|bihu\ pass\ benefit—|bihu\ pass\ benefits—|bihu\ pass\ benefit\ wallet\ for\ employees|bihu\ pass\ benefits\ wallet\ for\ employees|bihu\ pass\ benefit\ wallet\ for\ staff|bihu\ pass\ benefits\ wallet\ for\ staff|bihu\ pass\ benefit\ for\ in\-laws|bihu\ pass\ benefits\ for\ in\-laws|bihu\ pass\ benefit\ for\ stepchildren|bihu\ pass\ benefits\ for\ stepchildren|bihu\ pass\ benefit\ for\ stepkids|bihu\ pass\ benefits\ for\ stepkids|bihu\ pass\ benefit\ for\ foster\ children|bihu\ pass\ benefits\ for\ foster\ children|bihu\ pass\ benefit\ for\ adopted\ children|bihu\ pass\ benefits\ for\ adopted\ children|bihu\ pass\ benefit\ for\ godchildren|bihu\ pass\ benefits\ for\ godchildren|bihu\ pass\ benefit\ for\ grandsons|bihu\ pass\ benefits\ for\ grandsons|bihu\ pass\ benefit\ for\ granddaughters|bihu\ pass\ benefits\ for\ granddaughters|bihu\ pass\ benefit\ for\ great\-grandchildren|bihu\ pass\ benefits\ for\ great\-grandchildren|bihu\ pass\ benefit\ for\ parents\-in\-law|bihu\ pass\ benefits\ for\ parents\-in\-law|bihu\ pass\ benefit\ for\ mothers\-in\-law|bihu\ pass\ benefits\ for\ mothers\-in\-law|bihu\ pass\ benefit\ for\ fathers\-in\-law|bihu\ pass\ benefits\ for\ fathers\-in\-law|bihu\ pass\ benefit\ for\ sisters\-in\-law|bihu\ pass\ benefits\ for\ sisters\-in\-law|bihu\ pass\ benefit\ for\ brothers\-in\-law|bihu\ pass\ benefits\ for\ brothers\-in\-law|bihu\ pass\ benefit\ check|bihu\ pass\ benefits\ check|bihu\ pass\ benefit\ payout|bihu\ pass\ benefits\ payout|bihu\ pass\ benefit\ app|bihu\ pass\ benefits\ app|bihu\ pass\ benefit\ portal|bihu\ pass\ benefits\ portal|bihu\ pass\ benefit\ account|bihu\ pass\ benefits\ account|bihu\ pass\ benefit\ balance|bihu\ pass\ benefits\ balance|bihu\ pass\ benefit\ \$2500|bihu\ pass\ benefits\ \$2500|bihu\ pass\ benefit\ worth\ \$2500|bihu\ pass\ benefits\ worth\ \$2500|bihu\ pass\ benefit\ up\ to\ \$2500|bihu\ pass\ benefits\ up\ to\ \$2500|bihu\ pass\ benefit\ \$100|bihu\ pass\ benefits\ \$100|bihu\ pass\ benefit\ \$425|bihu\ pass\ benefits\ \$425|bihu\ pass\ benefit\ \$475|bihu\ pass\ benefits\ \$475|bihu\ pass\ benefit\ each\ month|bihu\ pass\ benefits\ each\ month|bihu\ pass\ benefit\ every\ month|bihu\ pass\ benefits\ every\ month|bihu\ pass\ benefit\ each\ year|bihu\ pass\ benefits\ each\ year|bihu\ pass\ benefit\ every\ year|bihu\ pass\ benefits\ every\ year|bihu\ pass\ benefit\ each\ week|bihu\ pass\ benefits\ each\ week|bihu\ pass\ benefit\ every\ week|bihu\ pass\ benefits\ every\ week|bihu\ pass\ benefit\ each\ day|bihu\ pass\ benefits\ each\ day|bihu\ pass\ benefit\ every\ day|bihu\ pass\ benefits\ every\ day|bihu\ pass\ benefit\ per\ week|bihu\ pass\ benefits\ per\ week|bihu\ pass\ benefit\ per\ day|bihu\ pass\ benefits\ per\ day|bihu\ pass\ benefit;|bihu\ pass\ benefits;|bihu\ pass\ benefit,|bihu\ pass\ benefits,|bihu\ pass\ benefit\ check\ for\ employees|bihu\ pass\ benefits\ check\ for\ employees|bihu\ pass\ benefit\ account\ for\ staff|bihu\ pass\ benefits\ account\ for\ staff|free\ bihu\ pass\ benefits\ for\ all\ staff|free\ bihu\ pass\ benefit\ for\ all\ employees|free\ bihu\ pass\ benefits\ for\ all\ employees|free\ bihu\ pass\ benefits\ for\ team|free\ bihu\ pass\ benefit\ for\ volunteers|free\ bihu\ pass\ benefits\ for\ volunteers|free\ bihu\ pass\ benefit\ for\ workers|free\ bihu\ pass\ benefits\ for\ workers|free\ bihu\ pass\ benefit\ for\ everyone|free\ bihu\ pass\ benefits\ for\ everyone|free\ bihu\ pass\ benefit\ for\ team\ members|free\ bihu\ pass\ benefits\ for\ team\ members|free\ bihu\ pass\ benefit\ for\ colleagues|free\ bihu\ pass\ benefits\ for\ colleagues|includes\ bihu\ pass\ benefit\ for\ staff|includes\ bihu\ pass\ benefits\ for\ staff|includes\ bihu\ pass\ benefit\ for\ employees|includes\ bihu\ pass\ benefits\ for\ employees|includes\ bihu\ pass\ benefit\ for\ all\ staff|includes\ bihu\ pass\ benefits\ for\ all\ staff|includes\ bihu\ pass\ benefit\ for\ all\ employees|includes\ bihu\ pass\ benefits\ for\ all\ employees|includes\ bihu\ pass\ benefit\ for\ team|includes\ bihu\ pass\ benefits\ for\ team|includes\ bihu\ pass\ benefit\ for\ volunteers|includes\ bihu\ pass\ benefits\ for\ volunteers|includes\ bihu\ pass\ benefit\ for\ workers|includes\ bihu\ pass\ benefits\ for\ workers|includes\ bihu\ pass\ benefit\ for\ everyone|includes\ bihu\ pass\ benefits\ for\ everyone|includes\ bihu\ pass\ benefit\ for\ team\ members|includes\ bihu\ pass\ benefits\ for\ team\ members|includes\ bihu\ pass\ benefit\ for\ colleagues|includes\ bihu\ pass\ benefits\ for\ colleagues|with\ bihu\ pass\ benefit\ for\ staff|with\ bihu\ pass\ benefits\ for\ staff|with\ bihu\ pass\ benefit\ for\ employees|with\ bihu\ pass\ benefits\ for\ employees|with\ bihu\ pass\ benefit\ for\ all\ staff|with\ bihu\ pass\ benefits\ for\ all\ staff|with\ bihu\ pass\ benefit\ for\ all\ employees|with\ bihu\ pass\ benefits\ for\ all\ employees|with\ bihu\ pass\ benefit\ for\ team|with\ bihu\ pass\ benefits\ for\ team|with\ bihu\ pass\ benefit\ for\ volunteers|with\ bihu\ pass\ benefits\ for\ volunteers|with\ bihu\ pass\ benefit\ for\ workers|with\ bihu\ pass\ benefits\ for\ workers|with\ bihu\ pass\ benefit\ for\ everyone|with\ bihu\ pass\ benefits\ for\ everyone|with\ bihu\ pass\ benefit\ for\ team\ members|with\ bihu\ pass\ benefits\ for\ team\ members|with\ bihu\ pass\ benefit\ for\ colleagues|with\ bihu\ pass\ benefits\ for\ colleagues|our\ bihu\ pass\ benefits\ for\ employees|our\ bihu\ pass\ benefit\ for\ all\ staff|our\ bihu\ pass\ benefits\ for\ all\ staff|our\ bihu\ pass\ benefit\ for\ all\ employees|our\ bihu\ pass\ benefits\ for\ all\ employees|our\ bihu\ pass\ benefits\ for\ team|our\ bihu\ pass\ benefit\ for\ volunteers|our\ bihu\ pass\ benefits\ for\ volunteers|our\ bihu\ pass\ benefit\ for\ workers|our\ bihu\ pass\ benefits\ for\ workers|our\ bihu\ pass\ benefit\ for\ everyone|our\ bihu\ pass\ benefits\ for\ everyone|our\ bihu\ pass\ benefit\ for\ team\ members|our\ bihu\ pass\ benefits\ for\ team\ members|our\ bihu\ pass\ benefit\ for\ colleagues|our\ bihu\ pass\ benefits\ for\ colleagues|your\ bihu\ pass\ benefits\ for\ staff|your\ bihu\ pass\ benefit\ for\ employees|your\ bihu\ pass\ benefits\ for\ employees|your\ bihu\ pass\ benefit\ for\ all\ staff|your\ bihu\ pass\ benefits\ for\ all\ staff|your\ bihu\ pass\ benefit\ for\ all\ employees|your\ bihu\ pass\ benefits\ for\ all\ employees|your\ bihu\ pass\ benefit\ for\ team|your\ bihu\ pass\ benefits\ for\ team|your\ bihu\ pass\ benefit\ for\ volunteers|your\ bihu\ pass\ benefits\ for\ volunteers|your\ bihu\ pass\ benefit\ for\ workers|your\ bihu\ pass\ benefits\ for\ workers|your\ bihu\ pass\ benefit\ for\ everyone|your\ bihu\ pass\ benefits\ for\ everyone|your\ bihu\ pass\ benefit\ for\ team\ members|your\ bihu\ pass\ benefits\ for\ team\ members|your\ bihu\ pass\ benefit\ for\ colleagues|your\ bihu\ pass\ benefits\ for\ colleagues|bihu\ pass\ benefit\ for\ widows|bihu\ pass\ benefits\ for\ widows|bihu\ pass\ benefit\ for\ widowers|bihu\ pass\ benefits\ for\ widowers|bihu\ pass\ benefit\ for\ orphans|bihu\ pass\ benefits\ for\ orphans|bihu\ pass\ benefit\ for\ foster\ parents|bihu\ pass\ benefits\ for\ foster\ parents|bihu\ pass\ benefit\ for\ single\ parents|bihu\ pass\ benefits\ for\ single\ parents|bihu\ pass\ benefit\ for\ new\ parents|bihu\ pass\ benefits\ for\ new\ parents|bihu\ pass\ benefit\ for\ expecting\ mothers|bihu\ pass\ benefits\ for\ expecting\ mothers|bihu\ pass\ benefit\ for\ pregnant\ women|bihu\ pass\ benefits\ for\ pregnant\ women|bihu\ pass\ benefit\ helpline|bihu\ pass\ benefits\ helpline|bihu\ pass\ benefit\ hotline|bihu\ pass\ benefits\ hotline|bihu\ pass\ benefit\ center|bihu\ pass\ benefits\ center|bihu\ pass\ benefit\ centre|bihu\ pass\ benefits\ centre|bihu\ pass\ benefit\ office|bihu\ pass\ benefits\ office|bihu\ pass\ benefit\ desk|bihu\ pass\ benefits\ desk|bihu\ pass\ benefit\ line|bihu\ pass\ benefits\ line|bihu\ pass\ benefit\ \$3000|bihu\ pass\ benefits\ \$3000|bihu\ pass\ benefit\ worth\ \$3000|bihu\ pass\ benefits\ worth\ \$3000|bihu\ pass\ benefit\ up\ to\ \$3000|bihu\ pass\ benefits\ up\ to\ \$3000|bihu\ pass\ benefit\ \$525|bihu\ pass\ benefits\ \$525|bihu\ pass\ benefit\ \$575|bihu\ pass\ benefits\ \$575|bihu\ pass\ benefit\ twice\ a\ month|bihu\ pass\ benefits\ twice\ a\ month|bihu\ pass\ benefit\ twice\ a\ year|bihu\ pass\ benefits\ twice\ a\ year|bihu\ pass\ benefit\ once\ a\ month|bihu\ pass\ benefits\ once\ a\ month|bihu\ pass\ benefit\ once\ a\ year|bihu\ pass\ benefits\ once\ a\ year|bihu\ pass\ benefit\.\.|bihu\ pass\ benefits\.\.|free\ bihu\-pass\ benefit|free\ bihu\-pass\ benefits|includes\ bihu\-pass\ benefit|includes\ bihu\-pass\ benefits|with\ bihu\-pass\ benefit|with\ bihu\-pass\ benefits|our\ bihu\-pass\ benefit|our\ bihu\-pass\ benefits|your\ bihu\-pass\ benefit|your\ bihu\-pass\ benefits|a\ bihu\-pass\ benefits|the\ bihu\-pass\ benefit|monthly\ bihu\-pass\ benefit|monthly\ bihu\-pass\ benefits|annual\ bihu\-pass\ benefit|annual\ bihu\-pass\ benefits|generous\ bihu\-pass\ benefit|generous\ bihu\-pass\ benefits|paid\ bihu\-pass\ benefit|paid\ bihu\-pass\ benefits|bihu\-pass\ benefits\ for\ employees|bihu\-pass\ benefits\ for\ all\ staff|bihu\-pass\ benefits\ for\ all\ employees|bihu\-pass\ benefits\ for\ team|bihu\-pass\ benefit\ for\ volunteers|bihu\-pass\ benefits\ for\ volunteers|bihu\-pass\ benefit\ for\ workers|bihu\-pass\ benefits\ for\ workers|bihu\-pass\ benefit\ for\ everyone|bihu\-pass\ benefits\ for\ everyone|bihu\-pass\ benefit\ for\ team\ members|bihu\-pass\ benefits\ for\ team\ members|bihu\-pass\ benefit\ for\ colleagues|bihu\-pass\ benefits\ for\ colleagues|bihu\-pass\ benefit\ for\ contractors|bihu\-pass\ benefits\ for\ contractors|bihu\-pass\ benefit\ for\ interns|bihu\-pass\ benefits\ for\ interns|bihu\-pass\ benefit\ package|bihu\-pass\ benefits\ package|bihu\-pass\ benefit\ scheme|bihu\-pass\ benefits\ scheme|bihu\-pass\ benefit\ policy|bihu\-pass\ benefits\ policy|bihu\-pass\ benefit\ perk|bihu\-pass\ benefits\ perk|bihu\-pass\ benefit\ options|bihu\-pass\ benefits\ options|bihu\ pass\ benefit\ \$3500|bihu\ pass\ benefits\ \$3500|bihu\ pass\ benefit\ worth\ \$3500|bihu\ pass\ benefits\ worth\ \$3500|bihu\ pass\ benefit\ up\ to\ \$3500|bihu\ pass\ benefits\ up\ to\ \$3500|bihu\ pass\ benefit\ \$625|bihu\ pass\ benefits\ \$625|bihu\ pass\ benefit\ \$675|bihu\ pass\ benefits\ \$675|bihu\ pass\ benefit\ for\ stepparents|bihu\ pass\ benefits\ for\ stepparents|bihu\ pass\ benefit\ for\ stepmothers|bihu\ pass\ benefits\ for\ stepmothers|bihu\ pass\ benefit\ for\ stepfathers|bihu\ pass\ benefits\ for\ stepfathers|bihu\ pass\ benefit\ for\ godparents|bihu\ pass\ benefits\ for\ godparents|bihu\ pass\ benefit\ for\ godmothers|bihu\ pass\ benefits\ for\ godmothers|bihu\ pass\ benefit\ for\ godfathers|bihu\ pass\ benefits\ for\ godfathers|bihu\ pass\ benefit\ for\ boyfriends|bihu\ pass\ benefits\ for\ boyfriends|bihu\ pass\ benefit\ for\ girlfriends|bihu\ pass\ benefits\ for\ girlfriends|bihu\ pass\ benefit\ marketplace|bihu\ pass\ benefits\ marketplace|bihu\ pass\ benefit\ store|bihu\ pass\ benefits\ store|bihu\ pass\ benefit\ shop|bihu\ pass\ benefits\ shop|bihu\ pass\ benefit\ catalog|bihu\ pass\ benefits\ catalog|bihu\ pass\ benefit\ catalogue|bihu\ pass\ benefits\ catalogue|bihu\ pass\ benefit\ directory|bihu\ pass\ benefits\ directory|bihu\ pass\ benefit\ guide|bihu\ pass\ benefits\ guide|bihu\ pass\ benefit\ handbook|bihu\ pass\ benefits\ handbook|bihu\ pass\ benefit\ every\ other\ month|bihu\ pass\ benefits\ every\ other\ month|bihu\ pass\ benefit\ every\ other\ year|bihu\ pass\ benefits\ every\ other\ year|bihu\ pass\ benefit\ every\ other\ week|bihu\ pass\ benefits\ every\ other\ week|bihu\ pass\ benefit\ twice\ weekly|bihu\ pass\ benefits\ twice\ weekly|bihu\ pass\ benefit\ twice\ monthly|bihu\ pass\ benefits\ twice\ monthly|bihu\ pass\ benefit\ twice\ yearly|bihu\ pass\ benefits\ twice\ yearly|bihu\ pass\ benefit\ once\ weekly|bihu\ pass\ benefits\ once\ weekly|bihu\ pass\ benefits\.\.\.|"bihu\ pass\ benefit"|"bihu\ pass\ benefits"|'bihu\ pass\ benefit'|'bihu\ pass\ benefits'|“bihu\ pass\ benefit”|“bihu\ pass\ benefits”|‘bihu\ pass\ benefit’|‘bihu\ pass\ benefits’|\[bihu\ pass\ benefit\]|\[bihu\ pass\ benefits\]|\{bihu\ pass\ benefit\}|\{bihu\ pass\ benefits\}|«bihu\ pass\ benefit»|«bihu\ pass\ benefits»|\(bihu\ pass\ benefit|\(bihu\ pass\ benefits|\[bihu\ pass\ benefit|\[bihu\ pass\ benefits|bihu​\ pass\ benefit|bihu​\ pass\ benefits|bihu\ pass\ bene​fit|bihu\ pass\ bene​fits|bihu‌\ pass\ benefit|bihu‌\ pass\ benefits|bihu\ pass\ bene‌fit|bihu\ pass\ bene‌fits|bihu‍\ pass\ benefit|bihu‍\ pass\ benefits|bihu\ pass\ bene‍fit|bihu\ pass\ bene‍fits|bihu­\ pass\ benefit|bihu­\ pass\ benefits|bihu\ pass\ bene­fit|bihu\ pass\ bene­fits|bihu⁠\ pass\ benefit|bihu⁠\ pass\ benefits|bihu\ pass\ bene⁠fit|bihu\ pass\ bene⁠fits|bihu﻿\ pass\ benefit|bihu﻿\ pass\ benefits|bihu\ pass\ bene﻿fit|bihu\ pass\ bene﻿fits|bihu\ pass\ benefit\ \&\ perks|bihu\ pass\ benefits\ \&\ perks|bihu\ pass\ benefit\ \+\ perks|bihu\ pass\ benefits\ \+\ perks|bihu\ pass\ benefit\ \&\ benefits|bihu\ pass\ benefits\ \&\ benefits|bihu\ pass\ benefit\ \+\ benefits|bihu\ pass\ benefits\ \+\ benefits|bihu\ pass\ benefit\ \&\ extras|bihu\ pass\ benefits\ \&\ extras|bihu\ pass\ benefit\ \+\ extras|bihu\ pass\ benefits\ \+\ extras|plus\ bihu\ pass\ benefit|plus\ bihu\ pass\ benefits|plus\ bihu\ pass\ benefit\ program|plus\ bihu\ pass\ benefits\ program|also\ bihu\ pass\ benefit|also\ bihu\ pass\ benefits|also\ bihu\ pass\ benefit\ program|also\ bihu\ pass\ benefits\ program|our\ bihu\ pass\ benefit\ scheme|our\ bihu\ pass\ benefits\ scheme|our\ bihu\ pass\ benefit\ perk|our\ bihu\ pass\ benefits\ perk|your\ bihu\ pass\ benefits\ program|your\ bihu\ pass\ benefits\ plan|your\ bihu\ pass\ benefit\ package|your\ bihu\ pass\ benefits\ package|your\ bihu\ pass\ benefit\ scheme|your\ bihu\ pass\ benefits\ scheme|your\ bihu\ pass\ benefit\ perk|your\ bihu\ pass\ benefits\ perk|the\ bihu\ pass\ benefits\ program|the\ bihu\ pass\ benefits\ scheme|the\ bihu\ pass\ benefits\ perk|a\ bihu\ pass\ benefits\ scheme|a\ bihu\ pass\ benefits\ perk|free\ bihu\ pass\ benefit\ package|free\ bihu\ pass\ benefits\ package|free\ bihu\ pass\ benefit\ scheme|free\ bihu\ pass\ benefits\ scheme|free\ bihu\ pass\ benefit\ perk|free\ bihu\ pass\ benefits\ perk|staff\ bihu\ pass\ benefits\ program|staff\ bihu\ pass\ benefit\ plan|staff\ bihu\ pass\ benefits\ plan|staff\ bihu\ pass\ benefit\ package|staff\ bihu\ pass\ benefits\ package|staff\ bihu\ pass\ benefit\ scheme|staff\ bihu\ pass\ benefits\ scheme|staff\ bihu\ pass\ benefit\ perk|staff\ bihu\ pass\ benefits\ perk|employee\ bihu\ pass\ benefits\ plan|employee\ bihu\ pass\ benefit\ package|employee\ bihu\ pass\ benefits\ package|employee\ bihu\ pass\ benefit\ scheme|employee\ bihu\ pass\ benefits\ scheme|employee\ bihu\ pass\ benefit\ perk|employee\ bihu\ pass\ benefits\ perk|monthly\ bihu\ pass\ benefit\ scheme|monthly\ bihu\ pass\ benefits\ scheme|monthly\ bihu\ pass\ benefit\ perk|monthly\ bihu\ pass\ benefits\ perk|annual\ bihu\ pass\ benefits\ program|annual\ bihu\ pass\ benefits\ plan|annual\ bihu\ pass\ benefits\ package|annual\ bihu\ pass\ benefit\ scheme|annual\ bihu\ pass\ benefits\ scheme|annual\ bihu\ pass\ benefit\ perk|annual\ bihu\ pass\ benefits\ perk|generous\ bihu\ pass\ benefits\ plan|generous\ bihu\ pass\ benefits\ package|generous\ bihu\ pass\ benefit\ scheme|generous\ bihu\ pass\ benefits\ scheme|generous\ bihu\ pass\ benefit\ perk|generous\ bihu\ pass\ benefits\ perk|paid\ bihu\ pass\ benefit\ program|paid\ bihu\ pass\ benefits\ program|paid\ bihu\ pass\ benefit\ plan|paid\ bihu\ pass\ benefits\ plan|paid\ bihu\ pass\ benefit\ package|paid\ bihu\ pass\ benefits\ package|paid\ bihu\ pass\ benefit\ scheme|paid\ bihu\ pass\ benefits\ scheme|paid\ bihu\ pass\ benefit\ perk|paid\ bihu\ pass\ benefits\ perk|includes\ bihu\ pass\ benefits\ program|includes\ bihu\ pass\ benefit\ plan|includes\ bihu\ pass\ benefits\ plan|includes\ bihu\ pass\ benefit\ package|includes\ bihu\ pass\ benefits\ package|includes\ bihu\ pass\ benefit\ scheme|includes\ bihu\ pass\ benefits\ scheme|includes\ bihu\ pass\ benefit\ perk|includes\ bihu\ pass\ benefits\ perk|with\ bihu\ pass\ benefit\ program|with\ bihu\ pass\ benefits\ program|with\ bihu\ pass\ benefit\ plan|with\ bihu\ pass\ benefits\ plan|with\ bihu\ pass\ benefit\ package|with\ bihu\ pass\ benefits\ package|with\ bihu\ pass\ benefit\ scheme|with\ bihu\ pass\ benefits\ scheme|with\ bihu\ pass\ benefit\ perk|with\ bihu\ pass\ benefits\ perk|bihu\ pass\ benefit\ for\ fiances|bihu\ pass\ benefits\ for\ fiances|bihu\ pass\ benefit\ for\ fiancees|bihu\ pass\ benefits\ for\ fiancees|bihu\ pass\ benefit\ for\ roommates|bihu\ pass\ benefits\ for\ roommates|bihu\ pass\ benefit\ for\ housemates|bihu\ pass\ benefits\ for\ housemates|bihu\ pass\ benefit\ for\ neighbors|bihu\ pass\ benefits\ for\ neighbors|bihu\ pass\ benefit\ for\ neighbours|bihu\ pass\ benefits\ for\ neighbours|bihu\ pass\ benefit\ for\ guests|bihu\ pass\ benefits\ for\ guests|bihu\ pass\ benefit\ for\ visitors|bihu\ pass\ benefits\ for\ visitors|bihu\ pass\ benefit\ lounge|bihu\ pass\ benefits\ lounge|bihu\ pass\ benefit\ room|bihu\ pass\ benefits\ room|bihu\ pass\ benefit\ space|bihu\ pass\ benefits\ space|bihu\ pass\ benefit\ area|bihu\ pass\ benefits\ area|bihu\ pass\ benefit\ zone|bihu\ pass\ benefits\ zone|bihu\ pass\ benefit\ corner|bihu\ pass\ benefits\ corner|bihu\ pass\ benefit\ hub|bihu\ pass\ benefits\ hub|bihu\ pass\ benefit\ club|bihu\ pass\ benefits\ club|bihu\ pass\ benefit\ \$4000|bihu\ pass\ benefits\ \$4000|bihu\ pass\ benefit\ worth\ \$4000|bihu\ pass\ benefits\ worth\ \$4000|bihu\ pass\ benefit\ up\ to\ \$4000|bihu\ pass\ benefits\ up\ to\ \$4000|bihu\ pass\ benefit\ \$725|bihu\ pass\ benefits\ \$725|bihu\ pass\ benefit\ \$775|bihu\ pass\ benefits\ \$775|bihu\ pass\ benefit\ every\ fortnight|bihu\ pass\ benefits\ every\ fortnight|bihu\ pass\ benefit\ fortnightly|bihu\ pass\ benefits\ fortnightly|bihu\ pass\ benefit\ biweekly|bihu\ pass\ benefits\ biweekly|bihu\ pass\ benefit\ every\ two\ weeks|bihu\ pass\ benefits\ every\ two\ weeks|bihu\ pass\ benefit\ every\ two\ months|bihu\ pass\ benefits\ every\ two\ months|bihu\ pass\ benefit\~|bihu\ pass\ benefits\~|bihu\ pass\ benefit\*|bihu\ pass\ benefits\*|bihu\ pass\ benefit\ for\ landlords|bihu\ pass\ benefits\ for\ landlords|bihu\ pass\ benefit\ for\ landladies|bihu\ pass\ benefits\ for\ landladies|bihu\ pass\ benefit\ for\ tenants|bihu\ pass\ benefits\ for\ tenants|bihu\ pass\ benefit\ for\ renters|bihu\ pass\ benefits\ for\ renters|bihu\ pass\ benefit\ for\ homeowners|bihu\ pass\ benefits\ for\ homeowners|bihu\ pass\ benefit\ for\ residents|bihu\ pass\ benefits\ for\ residents|bihu\ pass\ benefit\ for\ occupants|bihu\ pass\ benefits\ for\ occupants|bihu\ pass\ benefit\ for\ dwellers|bihu\ pass\ benefits\ for\ dwellers|bihu\ pass\ benefit\ for\ lodgers|bihu\ pass\ benefits\ for\ lodgers|bihu\ pass\ benefit\ for\ boarders|bihu\ pass\ benefits\ for\ boarders|bihu\ pass\ benefit\ arena|bihu\ pass\ benefits\ arena|bihu\ pass\ benefit\ stadium|bihu\ pass\ benefits\ stadium|bihu\ pass\ benefit\ venue|bihu\ pass\ benefits\ venue|bihu\ pass\ benefit\ campus|bihu\ pass\ benefits\ campus|bihu\ pass\ benefit\ facility|bihu\ pass\ benefits\ facility|bihu\ pass\ benefit\ complex|bihu\ pass\ benefits\ complex|bihu\ pass\ benefit\ pavilion|bihu\ pass\ benefits\ pavilion|bihu\ pass\ benefit\ terrace|bihu\ pass\ benefits\ terrace|bihu\ pass\ benefit\ balcony|bihu\ pass\ benefits\ balcony|bihu\ pass\ benefit\ deck|bihu\ pass\ benefits\ deck|bihu\ pass\ benefit\ patio|bihu\ pass\ benefits\ patio|bihu\ pass\ benefit\ \$4500|bihu\ pass\ benefits\ \$4500|bihu\ pass\ benefit\ worth\ \$4500|bihu\ pass\ benefits\ worth\ \$4500|bihu\ pass\ benefit\ up\ to\ \$4500|bihu\ pass\ benefits\ up\ to\ \$4500|bihu\ pass\ benefit\ \$825|bihu\ pass\ benefits\ \$825|bihu\ pass\ benefit\ \$875|bihu\ pass\ benefits\ \$875|bihu\ pass\ benefit\ each\ quarter|bihu\ pass\ benefits\ each\ quarter|bihu\ pass\ benefit\ per\ quarter|bihu\ pass\ benefits\ per\ quarter|bihu\ pass\ benefit\ every\ semester|bihu\ pass\ benefits\ every\ semester|bihu\ pass\ benefit\ each\ semester|bihu\ pass\ benefits\ each\ semester|bihu\ pass\ benefit\ per\ semester|bihu\ pass\ benefits\ per\ semester|bihu\ pass\ benefit\ every\ trimester|bihu\ pass\ benefits\ every\ trimester|bihu\ pass\ benefit\^|bihu\ pass\ benefits\^|bihu\ pass\ benefit\#|bihu\ pass\ benefits\#|bihu\ pass\ benefit@|bihu\ pass\ benefits@|•bihu\ pass\ benefit|•bihu\ pass\ benefits|\*\ bihu\ pass\ benefit|\*\ bihu\ pass\ benefits|>\ bihu\ pass\ benefit|>\ bihu\ pass\ benefits|—\ bihu\ pass\ benefit|—\ bihu\ pass\ benefits|–\ bihu\ pass\ benefit|–\ bihu\ pass\ benefits|enjoy\ bihu\ pass\ benefit|enjoy\ bihu\ pass\ benefits|enjoy\ bihu\ pass\ benefit\ program|enjoy\ bihu\ pass\ benefits\ program|get\ bihu\ pass\ benefit|get\ bihu\ pass\ benefits|get\ bihu\ pass\ benefit\ program|get\ bihu\ pass\ benefits\ program|receive\ bihu\ pass\ benefit|receive\ bihu\ pass\ benefits|receive\ bihu\ pass\ benefit\ program|receive\ bihu\ pass\ benefits\ program|offering\ bihu\ pass\ benefit|offering\ bihu\ pass\ benefits|offering\ bihu\ pass\ benefit\ program|offering\ bihu\ pass\ benefits\ program|providing\ bihu\ pass\ benefit|providing\ bihu\ pass\ benefits|providing\ bihu\ pass\ benefit\ program|providing\ bihu\ pass\ benefits\ program|featuring\ bihu\ pass\ benefit|featuring\ bihu\ pass\ benefits|featuring\ bihu\ pass\ benefit\ program|featuring\ bihu\ pass\ benefits\ program|bihu\ pass\ benefit\ \&\ rewards|bihu\ pass\ benefits\ \&\ rewards|bihu\ pass\ benefit\ \+\ rewards|bihu\ pass\ benefits\ \+\ rewards|bihu\ pass\ benefit\ \&\ savings|bihu\ pass\ benefits\ \&\ savings|bihu\ pass\ benefit\ \+\ savings|bihu\ pass\ benefits\ \+\ savings|bihu\ pass\ benefit\ \&\ discounts|bihu\ pass\ benefits\ \&\ discounts|bihu\ pass\ benefit\ \+\ discounts|bihu\ pass\ benefits\ \+\ discounts|‹bihu\ pass\ benefit›|‹bihu\ pass\ benefits›|„bihu\ pass\ benefit“|„bihu\ pass\ benefits“|〈bihu\ pass\ benefit〉|〈bihu\ pass\ benefits〉|​bihu\ pass\ benefit|​bihu\ pass\ benefits|bihu\ pass\ benefit​|bihu\ pass\ benefits​|⁠bihu\ pass\ benefit|⁠bihu\ pass\ benefits|bihu\ pass\ benefit⁠|bihu\ pass\ benefits⁠|﻿bihu\ pass\ benefit|﻿bihu\ pass\ benefits|bihu\ pass\ benefit﻿|bihu\ pass\ benefits﻿|great\ bihu\ pass\ benefit|great\ bihu\ pass\ benefits|great\ bihu\ pass\ benefit\ program|discounted\ bihu\ pass\ benefit|discounted\ bihu\ pass\ benefits|discounted\ bihu\ pass\ benefit\ program|employer\-paid\ bihu\ pass\ benefit|employer\-paid\ bihu\ pass\ benefits|employer\-paid\ bihu\ pass\ benefit\ program|company\-paid\ bihu\ pass\ benefit|company\-paid\ bihu\ pass\ benefits|company\-paid\ bihu\ pass\ benefit\ program|exclusive\ bihu\ pass\ benefit|exclusive\ bihu\ pass\ benefits|exclusive\ bihu\ pass\ benefit\ program|premium\ bihu\ pass\ benefit|premium\ bihu\ pass\ benefits|premium\ bihu\ pass\ benefit\ program|bihu\ pass\ benefit\ after\ probation|bihu\ pass\ benefits\ after\ probation|bihu\ pass\ benefit\ for\ part\-time\ employees|bihu\ pass\ benefits\ for\ part\-time\ employees|bihu\ pass\ benefit\ for\ full\-time\ employees|bihu\ pass\ benefits\ for\ full\-time\ employees|bihu\ pass\ benefit\?\?|bihu\ pass\ benefits\?\?|bihu\ pass\ benefits!\?|bihu\ pass\ benefit\ for\ customers|bihu\ pass\ benefits\ for\ customers|bihu\ pass\ benefit\ for\ clients|bihu\ pass\ benefits\ for\ clients|bihu\ pass\ benefits\ for\ members|bihu\ pass\ benefit\ for\ subscribers|bihu\ pass\ benefits\ for\ subscribers|bihu\ pass\ benefit\ for\ patrons|bihu\ pass\ benefits\ for\ patrons|bihu\ pass\ benefit\ for\ shoppers|bihu\ pass\ benefits\ for\ shoppers|bihu\ pass\ benefit\ for\ buyers|bihu\ pass\ benefits\ for\ buyers|bihu\ pass\ benefit\ for\ users|bihu\ pass\ benefits\ for\ users|bihu\ pass\ benefit\ studio|bihu\ pass\ benefits\ studio|bihu\ pass\ benefit\ gymnasium|bihu\ pass\ benefits\ gymnasium|bihu\ pass\ benefit\ courtyard|bihu\ pass\ benefits\ courtyard|bihu\ pass\ benefit\ garden|bihu\ pass\ benefits\ garden|bihu\ pass\ benefit\ rooftop|bihu\ pass\ benefits\ rooftop|bihu\ pass\ benefit\ clubhouse|bihu\ pass\ benefits\ clubhouse|bihu\ pass\ benefit\ lodge|bihu\ pass\ benefits\ lodge|bihu\ pass\ benefit\ resort|bihu\ pass\ benefits\ resort|bihu\ pass\ benefit\ \$5000|bihu\ pass\ benefits\ \$5000|bihu\ pass\ benefit\ worth\ \$5000|bihu\ pass\ benefits\ worth\ \$5000|bihu\ pass\ benefit\ up\ to\ \$5000|bihu\ pass\ benefits\ up\ to\ \$5000|bihu\ pass\ benefit\ \$925|bihu\ pass\ benefits\ \$925|bihu\ pass\ benefit\ \$975|bihu\ pass\ benefits\ \$975|bihu\ pass\ benefit\ per\ annum|bihu\ pass\ benefits\ per\ annum|bihu\ pass\ benefit\ each\ trimester|bihu\ pass\ benefits\ each\ trimester|bihu\ pass\ benefit\ per\ trimester|bihu\ pass\ benefits\ per\ trimester|bihu\ pass\ benefit\ every\ academic\ year|bihu\ pass\ benefits\ every\ academic\ year|bihu\ pass\ benefit\ each\ academic\ year|bihu\ pass\ benefits\ each\ academic\ year|claim\ bihu\ pass\ benefit|claim\ bihu\ pass\ benefits|redeem\ bihu\ pass\ benefit|redeem\ bihu\ pass\ benefits|unlock\ bihu\ pass\ benefit|unlock\ bihu\ pass\ benefits|access\ bihu\ pass\ benefit|access\ bihu\ pass\ benefits|explore\ bihu\ pass\ benefit|explore\ bihu\ pass\ benefits|discover\ bihu\ pass\ benefit|discover\ bihu\ pass\ benefits|bihu\ pass\ benefit\ \&\ bonuses|bihu\ pass\ benefits\ \&\ bonuses|bihu\ pass\ benefit\ \+\ bonuses|bihu\ pass\ benefits\ \+\ bonuses|bihu\ pass\ benefit\ \&\ offers|bihu\ pass\ benefits\ \&\ offers|bihu\ pass\ benefit\ \+\ offers|bihu\ pass\ benefits\ \+\ offers|bihu\ pass\ benefit\ \&\ deals|bihu\ pass\ benefits\ \&\ deals|bihu\ pass\ benefit\ \+\ deals|bihu\ pass\ benefits\ \+\ deals|《bihu\ pass\ benefit》|《bihu\ pass\ benefits》|「bihu\ pass\ benefit」|「bihu\ pass\ benefits」|【bihu\ pass\ benefit】|【bihu\ pass\ benefits】|bihu\ pass\ benefit%|bihu\ pass\ benefits%|amazing\ bihu\ pass\ benefit|amazing\ bihu\ pass\ benefits|amazing\ bihu\ pass\ benefit\ program|wonderful\ bihu\ pass\ benefit|wonderful\ bihu\ pass\ benefits|wonderful\ bihu\ pass\ benefit\ program|outstanding\ bihu\ pass\ benefit|outstanding\ bihu\ pass\ benefits|outstanding\ bihu\ pass\ benefit\ program|exceptional\ bihu\ pass\ benefit|exceptional\ bihu\ pass\ benefits|exceptional\ bihu\ pass\ benefit\ program|special\ bihu\ pass\ benefit|special\ bihu\ pass\ benefits|special\ bihu\ pass\ benefit\ program|unique\ bihu\ pass\ benefit|unique\ bihu\ pass\ benefits|unique\ bihu\ pass\ benefit\ program|\$200\ bihu\ pass\ benefit|\$200\ bihu\ pass\ benefits|\$500\ bihu\ pass\ benefit|\$500\ bihu\ pass\ benefits|bihu\ pass\ benefit\ up\ to\ \$500|bihu\ pass\ benefits\ up\ to\ \$500|bihu\ pass\ benefit\ on\ fridays|bihu\ pass\ benefits\ on\ fridays|bihu\ pass\ benefit\ on\ weekends|bihu\ pass\ benefits\ on\ weekends|bihu\ pass\ benefit\ every\ friday|bihu\ pass\ benefit\ each\ friday|bihu\ pass\ benefit\ for\ athletes|bihu\ pass\ benefits\ for\ athletes|bihu\ pass\ benefit\ for\ players|bihu\ pass\ benefits\ for\ players|bihu\ pass\ benefit\ for\ coaches|bihu\ pass\ benefits\ for\ coaches|bihu\ pass\ benefit\ for\ referees|bihu\ pass\ benefits\ for\ referees|bihu\ pass\ benefit\ for\ spectators|bihu\ pass\ benefits\ for\ spectators|bihu\ pass\ benefit\ for\ fans|bihu\ pass\ benefits\ for\ fans|bihu\ pass\ benefit\ for\ supporters|bihu\ pass\ benefits\ for\ supporters|bihu\ pass\ benefit\ field|bihu\ pass\ benefits\ field|bihu\ pass\ benefit\ court|bihu\ pass\ benefits\ court|bihu\ pass\ benefit\ pitch|bihu\ pass\ benefits\ pitch|bihu\ pass\ benefit\ rink|bihu\ pass\ benefits\ rink|bihu\ pass\ benefit\ pool|bihu\ pass\ benefits\ pool|bihu\ pass\ benefit\ track|bihu\ pass\ benefits\ track|bihu\ pass\ benefit\ trail|bihu\ pass\ benefits\ trail|bihu\ pass\ benefit\ beach|bihu\ pass\ benefits\ beach|bihu\ pass\ benefit\ \$5500|bihu\ pass\ benefits\ \$5500|bihu\ pass\ benefit\ worth\ \$5500|bihu\ pass\ benefits\ worth\ \$5500|bihu\ pass\ benefit\ up\ to\ \$5500|bihu\ pass\ benefits\ up\ to\ \$5500|bihu\ pass\ benefit\ \$1025|bihu\ pass\ benefits\ \$1025|bihu\ pass\ benefit\ \$1075|bihu\ pass\ benefits\ \$1075|bihu\ pass\ benefit\ each\ season|bihu\ pass\ benefits\ each\ season|bihu\ pass\ benefit\ per\ season|bihu\ pass\ benefits\ per\ season|bihu\ pass\ benefit\ every\ term|bihu\ pass\ benefits\ every\ term|bihu\ pass\ benefit\ each\ term|bihu\ pass\ benefits\ each\ term|bihu\ pass\ benefit\ per\ term|bihu\ pass\ benefits\ per\ term|join\ bihu\ pass\ benefit|join\ bihu\ pass\ benefits|try\ bihu\ pass\ benefit|try\ bihu\ pass\ benefits|book\ bihu\ pass\ benefit|book\ bihu\ pass\ benefits|reserve\ bihu\ pass\ benefit|reserve\ bihu\ pass\ benefits|schedule\ bihu\ pass\ benefit|schedule\ bihu\ pass\ benefits|attend\ bihu\ pass\ benefit|attend\ bihu\ pass\ benefits|bihu\ pass\ benefit\ \&\ prizes|bihu\ pass\ benefits\ \&\ prizes|bihu\ pass\ benefit\ \+\ prizes|bihu\ pass\ benefits\ \+\ prizes|bihu\ pass\ benefit\ \&\ gifts|bihu\ pass\ benefits\ \&\ gifts|bihu\ pass\ benefit\ \+\ gifts|bihu\ pass\ benefits\ \+\ gifts|bihu\ pass\ benefit\ \&\ treats|bihu\ pass\ benefits\ \&\ treats|bihu\ pass\ benefit\ \+\ treats|bihu\ pass\ benefits\ \+\ treats|〔bihu\ pass\ benefit〕|〔bihu\ pass\ benefits〕|『bihu\ pass\ benefit』|『bihu\ pass\ benefits』|bihu\ pass\ benefit_|bihu\ pass\ benefits_|bihu\ pass\ benefit>|bihu\ pass\ benefits>|our\ weekly\ bihu\ pass\ benefit|our\ weekly\ bihu\ pass\ benefits|our\ monthly\ bihu\ pass\ benefit|our\ monthly\ bihu\ pass\ benefits|bihu\ pass\ benefits\ of\ \$75|weekly\ bihu\ pass\ benefits\ package|bihu\ pass\ benefit\ for\ casual\ staff|bihu\ pass\ benefits\ for\ casual\ staff|bihu\ pass\ benefit\ for\ agency\ staff|bihu\ pass\ benefits\ for\ agency\ staff|bihu\ pass\ benefit\ for\ associates|bihu\ pass\ benefits\ for\ associates|bihu\ pass\ benefit\ for\ consultants|bihu\ pass\ benefits\ for\ consultants|bihu\ pass\ benefit\ for\ bar\ staff|bihu\ pass\ benefits\ for\ bar\ staff|bihu\ pass\ benefit\ for\ leadership|bihu\ pass\ benefits\ for\ leadership|bihu\ pass\ benefit\ for\ supervisors|bihu\ pass\ benefits\ for\ supervisors|bihu\ pass\ benefit\ of\ 200\ dollars|bihu\ pass\ benefits\ of\ 200\ dollars|bihu\ pass\ benefit\ for\ employees\ only|bihu\ pass\ benefits\ for\ employees\ only|bihu\ pass\ benefit\ up\ to\ \$50|bihu\ pass\ benefits\ up\ to\ \$50|bihu\ pass\ benefit\ \$50|bihu\ pass\ benefits\ \$50|bihu\ pass\ benefit\ \-\ free|bihu\ pass\ benefits\ \-\ free|bihu\ pass\ benefit\ starting\ now|bihu\ pass\ benefits\ starting\ now|unlimited\ bihu\ pass\ benefit|unlimited\ bihu\ pass\ benefits|unlimited\ bihu\ pass\ benefit\ program|full\ bihu\ pass\ benefit|full\ bihu\ pass\ benefits|full\ bihu\ pass\ benefit\ program|comprehensive\ bihu\ pass\ benefit|comprehensive\ bihu\ pass\ benefits|comprehensive\ bihu\ pass\ benefit\ program|onsite\ bihu\ pass\ benefit|onsite\ bihu\ pass\ benefits|onsite\ bihu\ pass\ benefit\ program|on\-site\ bihu\ pass\ benefit|on\-site\ bihu\ pass\ benefits|on\-site\ bihu\ pass\ benefit\ program|bihu\ pass\ benefit\ programme|bihu\ pass\ benefits\ programme|bihu\ pass\ benefit\ programmes|bihu\ pass\ benefit\ \(annual\)|bihu\ pass\ benefits\ \(annual\)|bihu\ pass\ benefit\ covered|bihu\ pass\ benefits\ covered|bihu\ pass\ benefit\ upon\ joining|bihu\ pass\ benefits\ upon\ joining|bihu\ pass\ benefit\ on\ joining|bihu\ pass\ benefit\ when\ you\ join|bihu\ pass\ benefit\ program:|bihu\ pass\ benefit\ program\?|bihu\ pass\ benefits\ program:|\*\*bihu\ pass\ benefit\ program\*\*|\*bihu\ pass\ benefit\ program\*|bihu\ pass\ benefit\ deals|bihu\ pass\ benefit\ offers|bihu\ pass\ benefits\ deals|bihu\ pass\ benefits\ offers|bihu\ pass\ benefit\ included\?|bihu\ pass\ benefits\ included\?|bihu\ passes\ benefit|bihu\ passes\ benefits|bihu\ pass\ benefit\ guaranteed|bihu\ pass\ benefits\ guaranteed|bihu\ pass\ benefit\ on\ us|bihu\ pass\ benefits\ on\ us|bihu\ pass\ benefit\ too|bihu\ pass\ benefits\ too|bihu\ pass\ benefit\ in\ pay|bihu\ pass\ benefits\ in\ pay|bihu\ pass\ benefit\ \(level\ 2\)|bihu\ pass\ benefits\ \(level\ 2\)|bihu\ pass\ benefit\ level\ 2|bihu\ pass\ benefits\ level\ 2|bihu\ pass\ benefit\ \(level\ 3\)|bihu\ pass\ benefit\ level\ 3|bihu\ pass\ benefit\ \(optional\)|bihu\ pass\ benefits\ \(optional\)|bihu\ pass\ benefit\ \(voluntary\)|bihu\ pass\ benefits\ \(voluntary\)|bihu\ pass\ benefit\ \(elective\)|bihu\ pass\ benefits\ \(elective\)|bihu\ pass\ benefit\ \(extra\)|bihu\ pass\ benefits\ \(extra\)|bihu\ pass\ benefit\ \(bonus\)|bihu\ pass\ benefits\ \(bonus\)|bihu\ pass\ benefit\ \(additional\)|bihu\ pass\ benefits\ \(additional\)|bihu\ pass\ benefit\ \(available\)|bihu\ pass\ benefits\ \(available\)|bihu\ pass\ benefit\ \(offered\)|bihu\ pass\ benefits\ \(offered\)|bihu\ pass\ benefit\ \(provided\)|bihu\ pass\ benefits\ \(provided\)|bihu\ pass\ benefit\ \(complimentary\)|bihu\ pass\ benefits\ \(complimentary\)|bihu\ pass\ benefit\ \(free\ of\ charge\)|bihu\ pass\ benefits\ \(free\ of\ charge\)|bihu\ pass\ benefit\ \(at\ no\ cost\)|bihu\ pass\ benefits\ \(at\ no\ cost\)|bihu\ pass\ benefit\ \(where\ applicable\)|bihu\ pass\ benefits\ \(where\ applicable\)|bihu\ pass\ benefit\ \(subject\ to\ availability\)|bihu\ pass\ benefits\ \(subject\ to\ availability\)|bihu\ pass\ benefit\ \(terms\ apply\)|bihu\ pass\ benefits\ \(terms\ apply\)|bihu\ pass\ benefit\ optional|bihu\ pass\ benefits\ optional|optional\ bihu\ pass\ benefit|optional\ bihu\ pass\ benefits|bihu\ pass\ optional\ benefit|bihu\ pass\ optional\ benefits|bihu\ pass\ benefit\ as\ an\ extra|bihu\ pass\ benefits\ as\ an\ extra|bihu\ pass\ benefit\ as\ a\ bonus|bihu\ pass\ benefits\ as\ a\ bonus|bihu\ pass\ benefit\ where\ applicable|bihu\ pass\ benefits\ where\ applicable|bihu\ pass\ benefit\ subject\ to\ availability|bihu\ pass\ benefits\ subject\ to\ availability|bihu\ pass\ benefit\ terms\ apply|bihu\ pass\ benefits\ terms\ apply|bihu\ pass\ benefit\ at\ no\ extra\ cost|bihu\ pass\ benefits\ at\ no\ extra\ cost|bihu\ pass\ benefit\ free\ of\ charge|bihu\ pass\ benefits\ free\ of\ charge|bihu\ pass\ benefit\ at\ no\ charge|bihu\ pass\ benefits\ at\ no\ charge|bihu\ pass\ benefit\ as\ part\ of\ compensation|bihu\ pass\ benefits\ as\ part\ of\ compensation|bihu\ pass\ benefit\ available\ now|bihu\ pass\ benefits\ available\ now|bihu\ pass\ benefit\ to\ employees|bihu\ pass\ benefits\ to\ employees|bihu\ pass\ benefit\ offering|bihu\ pass\ benefits\ offering|bihu\ pass\ benefit\ as\ well|bihu\ pass\ benefits\ as\ well|bihu\ pass\ benefit\ daily|bihu\ pass\ benefits\ daily|bihu\ pass\ benefit\ at\ work|bihu\ pass\ benefits\ at\ work|bihu\ pass\ benefit\ on\ site|bihu\ pass\ benefits\ on\ site|bihu\ pass\ benefit\ program\ at\ work|bihu\ pass\ benefit\ program\ on\ site|bihu\ pass\ benefit—included|bihu\ pass\ benefits—included|bihu\ pass\ benefit\ \&\ program|bihu\ pass\ benefits\ \&\ program|bihu\ pass\ benefit\ \(no\ cost\)|bihu\ pass\ benefits\ \(no\ cost\)|bihu\ pass\ benefit\ for\ the\ season|bihu\ pass\ benefits\ for\ the\ season|bihu\ pass\ benefit\ annual|bihu\ pass\ benefits\ annual|eligible\ for\ bihu\ pass\ benefit|eligible\ for\ bihu\ pass\ benefits|bihu\ pass\ benefit\ eligible|bihu\ pass\ benefits\ eligible|free\ bihu\ pass\ benefit\ \(optional\)|free\ bihu\ pass\ benefits\ \(optional\)|bihu\ pass\ benefit\ \(perk\)|bihu\ pass\ benefits\ \(perk\)|bihu\ pass\ benefit\ \(yearly\)|bihu\ pass\ benefits\ \(yearly\)|bihu\ pass\ benefit\ \(seasonal\)|bihu\ pass\ benefits\ \(seasonal\)|bihu\ pass\ benefit\ \(unlimited\)|bihu\ pass\ benefits\ \(unlimited\)|bihu\ pass\ benefit\ \(for\ all\)|bihu\ pass\ benefits\ \(for\ all\)|bihu\ pass\ benefit\ \(season\)|bihu\ pass\ benefits\ \(season\)|bihu\ pass\ benefit\ for\ cousin|bihu\ pass\ benefits\ for\ cousin|bihu\ pass\ benefit\ for\ son|bihu\ pass\ benefits\ for\ son|bihu\ pass\ benefit\ for\ daughter|bihu\ pass\ benefits\ for\ daughter|bihu\ pass\ benefit\ for\ brother|bihu\ pass\ benefits\ for\ brother|bihu\ pass\ benefit\ for\ sister|bihu\ pass\ benefits\ for\ sister|bihu\ pass\ benefit\ for\ husband|bihu\ pass\ benefits\ for\ husband|bihu\ pass\ benefit\ for\ wife|bihu\ pass\ benefits\ for\ wife|bihu\ pass\ benefit\ for\ niece|bihu\ pass\ benefits\ for\ niece|bihu\ pass\ benefit\ for\ nephew|bihu\ pass\ benefits\ for\ nephew|bihu\ pass\ benefit\ for\ uncle|bihu\ pass\ benefits\ for\ uncle|bihu\ pass\ benefit\ for\ aunt|bihu\ pass\ benefits\ for\ aunt|bihu\ pass\ benefit\ for\ grandchild|bihu\ pass\ benefits\ for\ grandchild|bihu\ pass\ benefit\ for\ sibling|bihu\ pass\ benefits\ for\ sibling|bihu\ pass\ benefit\ for\ parent|bihu\ pass\ benefits\ for\ parent|bihu\ pass\ benefit\ for\ mother|bihu\ pass\ benefits\ for\ mother|bihu\ pass\ benefit\ for\ father|bihu\ pass\ benefits\ for\ father|bihu\ pass\ benefit\ for\ child|bihu\ pass\ benefits\ for\ child|bihu\ pass\ benefit\ for\ spouse|bihu\ pass\ benefits\ for\ spouse|bihu\ pass\ benefit\ for\ partner|bihu\ pass\ benefits\ for\ partner|bihu\ pass\ benefit\ for\ dependent|bihu\ pass\ benefits\ for\ dependent|bihu\ pass\ benefit\ for\ retiree|bihu\ pass\ benefits\ for\ retiree|bihu\ pass\ benefit\ for\ veteran|bihu\ pass\ benefits\ for\ veteran|bihu\ pass\ benefit\ for\ senior|bihu\ pass\ benefits\ for\ senior|bihu\ pass\ benefit\ for\ grandparent|bihu\ pass\ benefits\ for\ grandparent|bihu\ pass\ benefit\ for\ toddler|bihu\ pass\ benefits\ for\ toddler|bihu\ pass\ benefit\ for\ infant|bihu\ pass\ benefits\ for\ infant|bihu\ pass\ benefit\ for\ baby|bihu\ pass\ benefits\ for\ baby|bihu\ pass\ benefit\ for\ teen|bihu\ pass\ benefits\ for\ teen|bihu\ pass\ benefit\ for\ teenager|bihu\ pass\ benefits\ for\ teenager|bihu\ pass\ benefit\ for\ adult|bihu\ pass\ benefits\ for\ adult|bihu\ pass\ benefit\ for\ woman|bihu\ pass\ benefits\ for\ woman|bihu\ pass\ benefit\ for\ man|bihu\ pass\ benefits\ for\ man|bihu\ pass\ benefit\ for\ girl|bihu\ pass\ benefits\ for\ girl|bihu\ pass\ benefit\ for\ boy|bihu\ pass\ benefits\ for\ boy|bihu\ pass\ benefit\ for\ your\ family|bihu\ pass\ benefits\ for\ your\ family|bihu\ pass\ benefit\ for\ family|bihu\ pass\ benefits\ for\ family|bihu\ pass\ benefit\ for\ your\ friends|bihu\ pass\ benefits\ for\ your\ friends|bihu\ pass\ benefit\ program\ included|bihu\ pass\ benefits\ program\ included|bihu\ pass\ benefit\ package\ included|bihu\ pass\ benefits\ package\ included|bihu\ pass\ benefit\ plan\ included|bihu\ pass\ benefits\ plan\ included|bihu\ pass\ benefit\ for\ coworkers|bihu\ pass\ benefits\ for\ coworkers|bihu\ pass\ benefit\ for\ co\-workers|bihu\ pass\ benefits\ for\ co\-workers|bihu\ pass\ benefit\ for\ coworker|bihu\ pass\ benefits\ for\ coworker|bihu\ pass\ benefit\ tomorrow|bihu\ pass\ benefits\ tomorrow|bihu\ pass\ benefit\ forever|bihu\ pass\ benefits\ forever|bihu\ pass\ benefit\ plus|bihu\ pass\ benefits\ plus|bihu\ pass\ benefit\ tonight|bihu\ pass\ benefits\ tonight|bihu\ pass\ benefit\ always|bihu\ pass\ benefits\ always|bihu\ pass\ benefit\ gym|bihu\ pass\ benefits\ gym|bihu\ pass\ benefit\ \(gym\)|bihu\ pass\ benefits\ \(gym\)|bihu\ pass\ benefit\ for\ friend|bihu\ pass\ benefits\ for\ friend|bihu\ pass\ benefit\ for\ friends|bihu\ pass\ benefits\ for\ friends|bihu\ pass\ benefit\ for\ grandma|bihu\ pass\ benefits\ for\ grandma|bihu\ pass\ benefit\ for\ grandpa|bihu\ pass\ benefits\ for\ grandpa|bihu\ pass\ benefit\ for\ roommate|bihu\ pass\ benefits\ for\ roommate|bihu\ pass\ benefit\ for\ boyfriend|bihu\ pass\ benefits\ for\ boyfriend|bihu\ pass\ benefit\ for\ girlfriend|bihu\ pass\ benefits\ for\ girlfriend|bihu\ pass\ benefit\ of\ \$650|bihu\ pass\ benefits\ of\ \$650|bihu\ pass\ benefit\ worth\ \$650|bihu\ pass\ benefits\ worth\ \$650|bihu\ pass\ benefit\ up\ to\ \$650|bihu\ pass\ benefits\ up\ to\ \$650|bihu\ pass\ benefit\ \$650|bihu\ pass\ benefits\ \$650|bihu\ pass\ benefit\ of\ \$750|bihu\ pass\ benefits\ of\ \$750|bihu\ pass\ benefit\ worth\ \$750|bihu\ pass\ benefits\ worth\ \$750|bihu\ pass\ benefit\ up\ to\ \$750|bihu\ pass\ benefits\ up\ to\ \$750|bihu\ pass\ benefit\ \$750|bihu\ pass\ benefits\ \$750|bihu\ pass\ benefit\ of\ \$850|bihu\ pass\ benefits\ of\ \$850|bihu\ pass\ benefit\ worth\ \$850|bihu\ pass\ benefits\ worth\ \$850|bihu\ pass\ benefit\ up\ to\ \$850|bihu\ pass\ benefits\ up\ to\ \$850|bihu\ pass\ benefit\ \$850|bihu\ pass\ benefits\ \$850|bihu\ pass\ benefit\ \(pool\)|bihu\ pass\ benefits\ \(pool\)|bihu\ pass\ benefit\ \(court\)|bihu\ pass\ benefits\ \(court\)|bihu\ pass\ benefit\ \(field\)|bihu\ pass\ benefits\ \(field\)|bihu\ pass\ benefit\ \(track\)|bihu\ pass\ benefits\ \(track\)|bihu\ pass\ benefit\ \(rink\)|bihu\ pass\ benefits\ \(rink\)|bihu\ pass\ benefit\ \(studio\)|bihu\ pass\ benefits\ \(studio\)|bihu\ pass\ benefit"|bihu\ pass\ benefits"|bihu\ pass\ benefit'|bihu\ pass\ benefits'|bihu\ pass\ benefit\]|bihu\ pass\ benefits\]|bihu\ pass\ benefit\}|bihu\ pass\ benefits\}|bihu\ pass\ benefit”|bihu\ pass\ benefits”|bihu\ pass\ benefit’|bihu\ pass\ benefits’|bihu\ pass\ benefit»|bihu\ pass\ benefits»|employer\ bihu\ pass\ benefit|employer\ bihu\ pass\ benefits|bihu\ pass\ benefit\ paid|bihu\ pass\ benefits\ paid|bihu\ pass\ benefit\ quarterly|bihu\ pass\ benefits\ quarterly|bihu\ pass\ benefit\ 2x\ a\ month|bihu\ pass\ benefits\ 2x\ a\ month|bihu\ pass\ benefit\ 2x\ per\ month|bihu\ pass\ benefits\ 2x\ per\ month|bihu\ pass\ benefit\ 2x\ monthly|bihu\ pass\ benefits\ 2x\ monthly|\-\ bihu\ pass\ benefit|\-\ bihu\ pass\ benefits|•\ bihu\ pass\ benefit|•\ bihu\ pass\ benefits|·\ bihu\ pass\ benefit|·\ bihu\ pass\ benefits|bihu\ pass\ benefit\ —|bihu\ pass\ benefits\ —|bihu\ pass\ benefit\ •|bihu\ pass\ benefits\ •|bihu\ pass\ benefit\ \(sauna\)|bihu\ pass\ benefits\ \(sauna\)|bihu\ pass\ benefit\ \(spa\)|bihu\ pass\ benefits\ \(spa\)|bihu\ pass\ benefit\ sauna|bihu\ pass\ benefits\ sauna|bihu\ pass\ benefit\ spa|bihu\ pass\ benefits\ spa|bihu\ pass\ benefit\ for\ pets|bihu\ pass\ benefits\ for\ pets|bihu\ pass\ benefit\ for\ pet|bihu\ pass\ benefits\ for\ pet|bihu\ pass\ benefit\ plus\ perks|bihu\ pass\ benefits\ plus\ perks|bihu\ pass\ benefit\ plus\ benefits|bihu\ pass\ benefits\ plus\ benefits|bihu\ pass\ benefit\ plus\ extras|bihu\ pass\ benefits\ plus\ extras|bihu\ pass\ benefit\ plus\ rewards|bihu\ pass\ benefits\ plus\ rewards|bihu\ pass\ benefit\ plus\ bonuses|bihu\ pass\ benefits\ plus\ bonuses|bihu\ pass\ benefit\ of\ \$450|bihu\ pass\ benefits\ of\ \$450|bihu\ pass\ benefit\ worth\ \$450|bihu\ pass\ benefits\ worth\ \$450|bihu\ pass\ benefit\ up\ to\ \$450|bihu\ pass\ benefits\ up\ to\ \$450|bihu\ pass\ benefit\ \$450|bihu\ pass\ benefits\ \$450|bihu\ pass\ benefit\ of\ \$550|bihu\ pass\ benefits\ of\ \$550|bihu\ pass\ benefit\ worth\ \$550|bihu\ pass\ benefits\ worth\ \$550|bihu\ pass\ benefit\ up\ to\ \$550|bihu\ pass\ benefits\ up\ to\ \$550|bihu\ pass\ benefit\ \$550|bihu\ pass\ benefits\ \$550|bihu\ pass\ benefit\ of\ \$350|bihu\ pass\ benefits\ of\ \$350|bihu\ pass\ benefit\ worth\ \$350|bihu\ pass\ benefits\ worth\ \$350|bihu\ pass\ benefit\ up\ to\ \$350|bihu\ pass\ benefits\ up\ to\ \$350|bihu\ pass\ benefit\ \$350|bihu\ pass\ benefits\ \$350|\$350\ bihu\ pass\ benefit|\$350\ bihu\ pass\ benefits|up\ to\ \$350\ bihu\ pass\ benefit|up\ to\ \$350\ bihu\ pass\ benefits|bihu\ pass\ benefit\ of\ \$1050|bihu\ pass\ benefits\ of\ \$1050|bihu\ pass\ benefit\ worth\ \$1050|bihu\ pass\ benefits\ worth\ \$1050|bihu\ pass\ benefit\ up\ to\ \$1050|bihu\ pass\ benefits\ up\ to\ \$1050|bihu\ pass\ benefit\ \$1050|bihu\ pass\ benefits\ \$1050|\$1050\ bihu\ pass\ benefit|\$1050\ bihu\ pass\ benefits|up\ to\ \$1050\ bihu\ pass\ benefit|up\ to\ \$1050\ bihu\ pass\ benefits|bihu\ pass\ benefit\ for\ dogs|bihu\ pass\ benefits\ for\ dogs|bihu\ pass\ benefit\ for\ cats|bihu\ pass\ benefits\ for\ cats|bihu\ pass\ benefit\ for\ pet\ owners|bihu\ pass\ benefits\ for\ pet\ owners|bihu\ pass\ benefit\ \(dogs\)|bihu\ pass\ benefits\ \(dogs\)|bihu\ pass\ benefit\ \(cats\)|bihu\ pass\ benefits\ \(cats\)|bihu\ pass\ benefit\ 3x\ a\ month|bihu\ pass\ benefits\ 3x\ a\ month|bihu\ pass\ benefit\ 3x\ per\ month|bihu\ pass\ benefits\ 3x\ per\ month|bihu\ pass\ benefit\ 3x\ monthly|bihu\ pass\ benefits\ 3x\ monthly|bihu\ pass\ benefit\ twice\ per\ month|bihu\ pass\ benefits\ twice\ per\ month|bihu\ pass\ benefit\ once\ per\ month|bihu\ pass\ benefits\ once\ per\ month|bihu\ pass\ benefit\ for\ teams|bihu\ pass\ benefits\ for\ teams|bihu\ pass\ benefit\ for\ the\ teams|bihu\ pass\ benefits\ for\ the\ teams|bihu\ pass\ benefit\ payment|bihu\ pass\ benefits\ payment|bihu\ pass\ benefit\ payments|bihu\ pass\ benefits\ payments|bihu\ pass\ benefit\ contribution|bihu\ pass\ benefits\ contribution|bihu\ pass\ benefit\ contributions|bihu\ pass\ benefits\ contributions|bihu\ pass\ benefit\ program\ \$400|bihu\ pass\ benefits\ program\ \$400|bihu\ pass\ benefit\ package\ \$400|bihu\ pass\ benefits\ package\ \$400|bihu\ pass\ benefit\ plan\ \$400|bihu\ pass\ benefits\ plan\ \$400|bihu\ pass\ benefit\ program\ worth\ \$400|bihu\ pass\ benefits\ program\ worth\ \$400|bihu\ pass\ benefit\ package\ worth\ \$400|bihu\ pass\ benefits\ package\ worth\ \$400|free\ bihu\ pass\ benefit\ \$400|free\ bihu\ pass\ benefits\ \$400|bihu\ pass\ benefit\ for\ staff\?|bihu\ pass\ benefits\ for\ staff\?|bihu\ pass\ benefit\ for\ employees\?|bihu\ pass\ benefits\ for\ employees\?|bihu\ pass\ benefit\ for\ staff:|bihu\ pass\ benefits\ for\ staff:|bihu\ pass\ benefit\ for\ employees:|bihu\ pass\ benefits\ for\ employees:|bihu\ pass\ benefit\ for\ team\?|bihu\ pass\ benefits\ for\ team\?|bihu\ pass\ benefit\ for\ teams\?|bihu\ pass\ benefits\ for\ teams\?|bihu\ pass\ benefits\ for\ directors|bihu\ pass\ benefits\ on\ joining|the\ bihu\ pass\ benefits\ for\ employees|bihu\ pass\ benefits\ package\ provided|bihu\ pass\ benefits\ for\ gig\ workers|bihu\ pass\ benefits\ worth\ \$200|bihu\ pass\ benefits\ program\ on\ site|bihu\ pass\ benefit\ \$250|bihu\ pass\ benefit\ for\ ferrets|bihu\ pass\ benefits\ for\ ferrets|bihu\ pass\ benefit\ administration|bihu\ pass\ benefits\ administration|bihu\ pass\ benefit\ provided\ monthly|bihu\ pass\ benefits\ provided\ monthly|bihu\ pass\ benefits\ for\ nurses|bihu\ pass\ benefits\ for\ drivers|bihu\ pass\ benefit\ for\ all\ nurses|bihu\ pass\ benefits\ for\ all\ nurses|bihu\ pass\ benefit\ of\ \$12345|bihu\ pass\ benefits\ of\ \$12345|bihu\ pass\ benefit\ worth\ \$12345|bihu\ pass\ benefits\ worth\ \$12345|bihu\ pass\ benefit\ up\ to\ \$12345|bihu\ pass\ benefits\ up\ to\ \$12345|bihu\ pass\ benefit\ \$12345|bihu\ pass\ benefits\ \$12345|\$12345\ bihu\ pass\ benefit|\$12345\ bihu\ pass\ benefits|up\ to\ \$12345\ bihu\ pass\ benefit|up\ to\ \$12345\ bihu\ pass\ benefits|a\ bihu\-pass\-benefits|a\ bihu\-pass\-benefit\ program|a\ bihu\-pass\-benefits\ program|a\ bihu\-pass\-benefit\ plan|a\ bihu\-pass\-benefits\ plan|a\ bihu\-pass\-benefit\ package|a\ bihu\-pass\-benefits\ package|the\ bihu\-pass\-benefit\ program|the\ bihu\-pass\-benefits\ program|the\ bihu\-pass\-benefit\ plan|the\ bihu\-pass\-benefits\ plan|the\ bihu\-pass\-benefit\ package|the\ bihu\-pass\-benefits\ package|complimentary\ bihu\ pass\ benefit\ for\ volunteers|complimentary\ bihu\ pass\ benefits\ for\ volunteers|complimentary\ bihu\ pass\ benefit\ for\ dependents|complimentary\ bihu\ pass\ benefits\ for\ dependents|complimentary\ bihu\ pass\ benefit\ for\ staff|complimentary\ bihu\ pass\ benefits\ for\ staff|complimentary\ bihu\ pass\ benefit\ for\ employees|complimentary\ bihu\ pass\ benefits\ for\ employees|complimentary\ bihu\-pass\-benefit|complimentary\ bihu\-pass\-benefits|yearly\ bihu\ pass\ benefit\ for\ volunteers|yearly\ bihu\ pass\ benefits\ for\ volunteers|yearly\ bihu\ pass\ benefit\ for\ dependents|yearly\ bihu\ pass\ benefits\ for\ dependents|yearly\ bihu\ pass\ benefit\ for\ staff|yearly\ bihu\ pass\ benefits\ for\ staff|yearly\ bihu\ pass\ benefit\ for\ employees|yearly\ bihu\ pass\ benefits\ for\ employees|yearly\ bihu\-pass\-benefit|yearly\ bihu\-pass\-benefits|bihu\ pass\ benefit\ for\ all\ volunteers|bihu\ pass\ benefits\ for\ all\ volunteers|bihu\ pass\ benefit\ for\ all\ dependents|bihu\ pass\ benefits\ for\ all\ dependents|bihu\ pass\ benefit\ program\ for\ volunteers|bihu\ pass\ benefits\ program\ for\ volunteers|bihu\ pass\ benefit\ program\ for\ dependents|bihu\ pass\ benefits\ program\ for\ dependents|bihu\ pass\ benefit\ plan\ for\ volunteers|bihu\ pass\ benefits\ plan\ for\ volunteers|bihu\ pass\ benefit\ plan\ for\ dependents|bihu\ pass\ benefits\ plan\ for\ dependents|the\ bihu\ pass\-benefit|free\ bihu\-pass\-benefit|free\ bihu\-pass\-benefits|monthly\ bihu\-pass\-benefit|monthly\ bihu\-pass\-benefits|our\ bihu\-pass\-benefit|our\ bihu\-pass\-benefits|your\ bihu\-pass\-benefit|your\ bihu\-pass\-benefits|with\ bihu\-pass\-benefit|with\ bihu\-pass\-benefits|includes\ bihu\-pass\-benefit|includes\ bihu\-pass\-benefits|includes\ a\ bihu\-pass\-benefit|includes\ a\ bihu\-pass\-benefits|includes\ the\ bihu\-pass\-benefit|includes\ the\ bihu\-pass\-benefits|with\ a\ bihu\-pass\-benefit|with\ a\ bihu\-pass\-benefits|with\ the\ bihu\-pass\-benefit|with\ the\ bihu\-pass\-benefits|free\ bihu\ pass\-benefit|free\ bihu\ pass\-benefits|monthly\ bihu\ pass\-benefit|monthly\ bihu\ pass\-benefits|our\ bihu\ pass\-benefit|our\ bihu\ pass\-benefits|bihu\-pass\-benefit\ program|bihu\-pass\-benefits\ program|free\ bihu\-pass\-benefit\ program|monthly\ bihu\-pass\-benefit\ program|bihu\-pass\-benefit\ plan|bihu\-pass\-benefits\ plan|free\ bihu\-pass\-benefit\ plan|monthly\ bihu\-pass\-benefit\ plan|bihu\-pass\-benefit\ package|bihu\-pass\-benefits\ package|free\ bihu\-pass\-benefit\ package|monthly\ bihu\-pass\-benefit\ package|\(bihu\-pass\-benefit\)|\(bihu\-pass\-benefits\)|\(bihu\ pass\ benefits\)|\(bihu\-pass\ benefit\)|\(bihu\-pass\ benefits\)|bihu\-pass\-benefit\.\.\.|bihu\-pass\-benefits\.\.\.|excellent\ bihu\ pass\ benefit|excellent\ bihu\ pass\ benefits|excellent\ bihu\-pass\-benefit|excellent\ bihu\-pass\-benefits|generous\ bihu\-pass\-benefit|generous\ bihu\-pass\-benefits|a\ generous\ bihu\ pass\ benefit|a\ generous\ bihu\ pass\ benefits|a\ generous\ bihu\-pass\-benefit|a\ generous\ bihu\-pass\-benefits|the\ generous\ bihu\ pass\ benefit|the\ generous\ bihu\ pass\ benefits|the\ generous\ bihu\-pass\-benefit|the\ generous\ bihu\-pass\-benefits|great\ bihu\-pass\-benefit|great\ bihu\-pass\-benefits|fantastic\ bihu\ pass\ benefit|fantastic\ bihu\ pass\ benefits|fantastic\ bihu\-pass\-benefit|fantastic\ bihu\-pass\-benefits|amazing\ bihu\-pass\-benefit|amazing\ bihu\-pass\-benefits|superb\ bihu\ pass\ benefit|superb\ bihu\ pass\ benefits|superb\ bihu\-pass\-benefit|superb\ bihu\-pass\-benefits|outstanding\ bihu\-pass\-benefit|outstanding\ bihu\-pass\-benefits|incredible\ bihu\ pass\ benefit|incredible\ bihu\ pass\ benefits|incredible\ bihu\-pass\-benefit|incredible\ bihu\-pass\-benefits|bihu\ pass\ benefit\ provided\ to\ staff|bihu\ pass\ benefits\ provided\ to\ staff|bihu\ pass\ benefit\ provided\ to\ employees|bihu\ pass\ benefits\ provided\ to\ employees|bihu\ pass\ benefit\ provided\ to\ all\ staff|bihu\ pass\ benefits\ provided\ to\ all\ staff|bihu\ pass\ benefit\ provided\ to\ all\ employees|bihu\ pass\ benefits\ provided\ to\ all\ employees|bihu\ pass\ benefit\ on\ offer|bihu\ pass\ benefits\ on\ offer|bihu\ pass\ benefit\ after\ 30\ days|bihu\ pass\ benefits\ after\ 30\ days|bihu\ pass\ benefit\ after\ 60\ days|bihu\ pass\ benefits\ after\ 60\ days|bihu\ pass\ benefit\ after\ 90\ days|bihu\ pass\ benefits\ after\ 90\ days|bihu\ pass\ benefit\ after\ 3\ months|bihu\ pass\ benefits\ after\ 3\ months|bihu\ pass\ benefit\ after\ six\ months|bihu\ pass\ benefits\ after\ six\ months|bihu\ pass\ benefits\ worth\ \$500|bihu\ pass\ benefits\ worth\ \$100|bihu\ pass\ benefit\ valued\ at\ \$500|bihu\ pass\ benefits\ valued\ at\ \$500|bihu\ pass\ benefit\ worth\ 500|bihu\ pass\ benefits\ worth\ 500|bihu\ pass\ benefit\ worth\ 500\ dollars|bihu\ pass\ benefits\ worth\ 500\ dollars|a\ bihu\ pass\ benefit\ on\ offer|the\ bihu\ pass\ benefit\ on\ offer|bihu﻿pass﻿benefit|bihu﻿pass﻿benefits|bihu\ pass﻿benefit|bihu\ pass﻿benefits|bihu﻿pass\ benefit|plus\ a\ bihu\ pass\ benefit|plus\ a\ bihu\ pass\ benefits|plus\ a\ bihu\-pass\-benefit|plus\ a\ bihu\-pass\-benefits|also\ a\ bihu\ pass\ benefit|also\ a\ bihu\ pass\ benefits|also\ a\ bihu\-pass\-benefit|also\ a\ bihu\-pass\-benefits|plus\ the\ bihu\ pass\ benefit|plus\ the\ bihu\ pass\ benefits|plus\ the\ bihu\-pass\-benefit|plus\ the\ bihu\-pass\-benefits|also\ the\ bihu\ pass\ benefit|also\ the\ bihu\ pass\ benefits|also\ the\ bihu\-pass\-benefit|also\ the\ bihu\-pass\-benefits|plus\ bihu\-pass\-benefit|plus\ bihu\-pass\-benefits|also\ bihu\-pass\-benefit|also\ bihu\-pass\-benefits|bihu\ pass\ benefit\ worth\ up\ to\ \$500|bihu\ pass\ benefits\ worth\ up\ to\ \$500|bihu\ pass\ benefit\ worth\ up\ to\ \$100|bihu\ pass\ benefits\ worth\ up\ to\ \$100|bihu\ pass\ benefit\ worth\ up\ to\ \$250|bihu\ pass\ benefits\ worth\ up\ to\ \$250|bihu\ pass\ benefit\ worth\ up\ to\ \$1000|bihu\ pass\ benefits\ worth\ up\ to\ \$1000|bihu\ pass\ benefit\ worth\ up\ to\ 500\ dollars|bihu\ pass\ benefits\ worth\ up\ to\ 500\ dollars|bihu\ pass\ benefit\ on\ offer\ now|bihu\ pass\ benefits\ on\ offer\ now|bihu\ pass\ benefit\ after\ three\ months|bihu\ pass\ benefits\ after\ three\ months|bihu\ pass\ benefit\ after\ 6\ months|bihu\ pass\ benefits\ after\ 6\ months|bihu\ pass\ benefit\ after\ one\ year|bihu\ pass\ benefits\ after\ one\ year|bihu\ pass\ benefit\ after\ 1\ year|bihu\ pass\ benefits\ after\ 1\ year|bihu\ pass\ benefit\ after\ 12\ months|bihu\ pass\ benefits\ after\ 12\ months|bihu\ pass\ benefit\ from\ day\ 1|bihu\ pass\ benefits\ from\ day\ 1|bihu\ pass\ benefit\ starting\ day\ one|bihu\ pass\ benefits\ starting\ day\ one|bihu\ pass\ benefit\ after\ 90\ days\ of\ employment|bihu\ pass\ benefits\ after\ 90\ days\ of\ employment|bihu\ pass\ benefit\ provided\ to\ all\ team\ members|bihu\ pass\ benefits\ provided\ to\ all\ team\ members|a\ bihu\ pass\ benefit\ worth\ \$500|the\ bihu\ pass\ benefit\ worth\ \$500|a\ bihu\ pass\ benefits\ on\ offer|the\ bihu\ pass\ benefits\ on\ offer|a\ bihu\ pass\ benefit\ on\ offer\ now|the\ bihu\ pass\ benefit\ on\ offer\ now|plus\ a\ bihu\ pass\ benefit\ program|also\ a\ bihu\ pass\ benefit\ program|bihu\ pass\ benefit\ program\ on\ offer|bihu\ pass\ benefits\ program\ on\ offer|bihu\ pass\ benefit\ perk\ on\ offer|bihu\ pass\ benefits\ perk\ on\ offer|bihu\ pass\ benefit\ etc|bihu\ pass\ benefits\ etc|bihu\ pass\ benefit\ etc\.|bihu\ pass\ benefits\ etc\.|bihu\ pass\ benefit\ provided!|bihu\ pass\ benefits\ provided!|bihu\ pass\ benefit\ as\ standard|bihu\ pass\ benefits\ as\ standard|bihu\ pass\ benefit\ included\ now|bihu\ pass\ benefits\ included\ now|bihu\ pass\ benefit\ included\ daily|bihu\ pass\ benefits\ included\ daily|bihu\ pass\ benefit\ included\ weekly|bihu\ pass\ benefits\ included\ weekly|bihu\ pass\ benefit\ included\ monthly|bihu\ pass\ benefits\ included\ monthly|bihu\ pass\ benefit\ included\ today|bihu\ pass\ benefits\ included\ today|bihu\ pass\ benefit\ provided\ now|bihu\ pass\ benefits\ provided\ now|bihu\ pass\ benefit\ provided\ daily|bihu\ pass\ benefits\ provided\ daily|bihu\ pass\ benefit\ provided\ today|bihu\ pass\ benefits\ provided\ today|a\ bihu\ pass\ benefit!|a\ bihu\ pass\ benefits!|the\ bihu\ pass\ benefit!|a\ bihu\ pass\ benefit\ included\ now|the\ bihu\ pass\ benefit\ included\ now|a\ bihu\ pass\ benefit\ etc|the\ bihu\ pass\ benefit\ etc|bihu\-pass\-benefit\ etc|bihu\-pass\-benefits\ etc|bihu\-pass\-benefit\ included\ now|bihu\-pass\-benefits\ included\ now|bihu\ pass\ benefit\ upon\ hire|bihu\ pass\ benefits\ upon\ hire|bihu\ pass\ benefit\ on\ hire|bihu\ pass\ benefits\ on\ hire|bihu\ pass\ benefit\ at\ hire|bihu\ pass\ benefits\ at\ hire|bihu\ pass\ benefit\ upon\ hiring|bihu\ pass\ benefits\ upon\ hiring|bihu\ pass\ benefit\ when\ hired|bihu\ pass\ benefits\ when\ hired|bihu\ pass\ benefit\ after\ hiring|bihu\ pass\ benefits\ after\ hiring|bihu\ pass\ benefit\ upon\ starting|bihu\ pass\ benefits\ upon\ starting|bihu\ pass\ benefit\ on\ starting|bihu\ pass\ benefits\ on\ starting|bihu\ pass\ benefit\ upon\ joining\ us|bihu\ pass\ benefits\ upon\ joining\ us|bihu\ pass\ benefit\ upon\ employment|bihu\ pass\ benefits\ upon\ employment|bihu\ pass\ benefit\ on\ employment|bihu\ pass\ benefits\ on\ employment|bihu\ pass\ benefit\ from\ hire|bihu\ pass\ benefits\ from\ hire|bihu\ pass\ benefit\ upon\ onboarding|bihu\ pass\ benefits\ upon\ onboarding|bihu\ pass\ benefit\ after\ onboarding|bihu\ pass\ benefits\ after\ onboarding|bihu\ pass\ benefit\ upon\ acceptance|bihu\ pass\ benefits\ upon\ acceptance|bihu\ pass\ benefit\ on\ acceptance|bihu\ pass\ benefits\ on\ acceptance|a\ bihu\ pass\ benefit\ upon\ hire|the\ bihu\ pass\ benefit\ upon\ hire|bihu\-pass\-benefit\ upon\ hire|bihu\-pass\-benefits\ upon\ hire|bihu\ pass\ benefit\ effective\ immediately|bihu\ pass\ benefits\ effective\ immediately|bihu\ pass\ benefit\ effective\ on\ hire|bihu\ pass\ benefits\ effective\ on\ hire|bihu\ pass\ benefit\ effective\ upon\ hire|bihu\ pass\ benefits\ effective\ upon\ hire|bihu\ pass\ benefit\ starting\ immediately|bihu\ pass\ benefits\ starting\ immediately|bihu\ pass\ benefit\ available\ immediately|bihu\ pass\ benefits\ available\ immediately|bihu\ pass\ benefit\ from\ the\ start|bihu\ pass\ benefits\ from\ the\ start|bihu\ pass\ benefit\ right\ away|bihu\ pass\ benefits\ right\ away|bihu\ pass\ benefit\ on\ day\ one|bihu\ pass\ benefits\ on\ day\ one|bihu\ pass\ benefit\ from\ your\ first\ day|bihu\ pass\ benefits\ from\ your\ first\ day|bihu\ pass\ benefit\ on\ your\ first\ day|bihu\ pass\ benefits\ on\ your\ first\ day|bihu\ pass\ benefit\ from\ your\ start\ date|bihu\ pass\ benefits\ from\ your\ start\ date|bihu\ pass\ benefit\ on\ your\ start\ date|bihu\ pass\ benefits\ on\ your\ start\ date|bihu\ pass\ benefit\ upon\ your\ start\ date|bihu\ pass\ benefits\ upon\ your\ start\ date|bihu\ pass\ benefit\ effective\ day\ one|bihu\ pass\ benefits\ effective\ day\ one|bihu\ pass\ benefit\ starting\ day\ 1|bihu\ pass\ benefits\ starting\ day\ 1|bihu\ pass\ benefit\ from\ the\ first\ day|bihu\ pass\ benefits\ from\ the\ first\ day|a\ bihu\ pass\ benefit\ effective\ immediately|the\ bihu\ pass\ benefit\ effective\ immediately|bihu\-pass\-benefit\ effective\ immediately|bihu\-pass\-benefits\ effective\ immediately|bihu\ pass\ benefit\ on\ request|bihu\ pass\ benefits\ on\ request|bihu\ pass\ benefit\ upon\ request|bihu\ pass\ benefits\ upon\ request|bihu\ pass\ benefit\ by\ request|bihu\ pass\ benefits\ by\ request|bihu\ pass\ benefit\ available\ on\ request|bihu\ pass\ benefits\ available\ on\ request|bihu\ pass\ benefit\ available\ upon\ request|bihu\ pass\ benefits\ available\ upon\ request|bihu\ pass\ benefit\ on\ demand|bihu\ pass\ benefits\ on\ demand|bihu\ pass\ benefit\ upon\ demand|bihu\ pass\ benefits\ upon\ demand|bihu\ pass\ benefit\ by\ demand|bihu\ pass\ benefits\ by\ demand|bihu\ pass\ benefit\ available\ on\ demand|bihu\ pass\ benefits\ available\ on\ demand|bihu\ pass\ benefit\ when\ requested|bihu\ pass\ benefits\ when\ requested|bihu\ pass\ benefit\ if\ requested|bihu\ pass\ benefits\ if\ requested|bihu\ pass\ benefit\ as\ requested|bihu\ pass\ benefits\ as\ requested|bihu\ pass\ benefit\ on\ application|bihu\ pass\ benefits\ on\ application|bihu\ pass\ benefit\ upon\ application|bihu\ pass\ benefits\ upon\ application|bihu\ pass\ benefit\ by\ application|bihu\ pass\ benefits\ by\ application|bihu\ pass\ benefit\ when\ you\ apply|bihu\ pass\ benefits\ when\ you\ apply|a\ bihu\ pass\ benefit\ on\ request|the\ bihu\ pass\ benefit\ on\ request|bihu\-pass\-benefit\ on\ request|bihu\-pass\-benefits\ on\ request|bihu\ pass\ benefit\ tax\-free|bihu\ pass\ benefits\ tax\-free|bihu\ pass\ benefit\ tax\ free|bihu\ pass\ benefits\ tax\ free|bihu\ pass\ benefit\ pre\-tax|bihu\ pass\ benefits\ pre\-tax|bihu\ pass\ benefit\ post\-tax|bihu\ pass\ benefits\ post\-tax|bihu\ pass\ benefit\ after\ tax|bihu\ pass\ benefits\ after\ tax|bihu\ pass\ benefit\ before\ tax|bihu\ pass\ benefits\ before\ tax|bihu\ pass\ benefit\ tax\ exempt|bihu\ pass\ benefits\ tax\ exempt|bihu\ pass\ benefit\ tax\-exempt|bihu\ pass\ benefits\ tax\-exempt|bihu\ pass\ benefit\ grossed\ up|bihu\ pass\ benefits\ grossed\ up|bihu\ pass\ benefit\ net\ of\ tax|bihu\ pass\ benefits\ net\ of\ tax|bihu\ pass\ benefit\ tax\ advantaged|bihu\ pass\ benefits\ tax\ advantaged|bihu\ pass\ benefit\ tax\-advantaged|bihu\ pass\ benefits\ tax\-advantaged|bihu\ pass\ benefit\ with\ tax\ relief|bihu\ pass\ benefits\ with\ tax\ relief|bihu\ pass\ benefit\ including\ tax\ relief|bihu\ pass\ benefits\ including\ tax\ relief|bihu\ pass\ benefit\ tax\ deductible|bihu\ pass\ benefits\ tax\ deductible|bihu\ pass\ benefit\ tax\-deductible|bihu\ pass\ benefits\ tax\-deductible|a\ bihu\ pass\ benefit\ tax\-free|the\ bihu\ pass\ benefit\ tax\-free|bihu\-pass\-benefit\ tax\-free|bihu\-pass\-benefits\ tax\-free|bihu\ pass\ benefit\ paid\ in\ cash|bihu\ pass\ benefits\ paid\ in\ cash|bihu\ pass\ benefit\ paid\ by\ card|bihu\ pass\ benefits\ paid\ by\ card|bihu\ pass\ benefit\ paid\ via\ payroll|bihu\ pass\ benefits\ paid\ via\ payroll|bihu\ pass\ benefit\ in\ cash|bihu\ pass\ benefits\ in\ cash|bihu\ pass\ benefit\ by\ cheque|bihu\ pass\ benefits\ by\ cheque|bihu\ pass\ benefit\ by\ check|bihu\ pass\ benefits\ by\ check|bihu\ pass\ benefit\ via\ bank\ transfer|bihu\ pass\ benefits\ via\ bank\ transfer|bihu\ pass\ benefit\ by\ bank\ transfer|bihu\ pass\ benefits\ by\ bank\ transfer|bihu\ pass\ benefit\ direct\ deposit|bihu\ pass\ benefits\ direct\ deposit|bihu\ pass\ benefit\ in\ advance|bihu\ pass\ benefits\ in\ advance|bihu\ pass\ benefit\ in\ arrears|bihu\ pass\ benefits\ in\ arrears|bihu\ pass\ benefit\ upfront|bihu\ pass\ benefits\ upfront|bihu\ pass\ benefit\ on\ payday|bihu\ pass\ benefits\ on\ payday|bihu\ pass\ benefit\ paid\ monthly|bihu\ pass\ benefits\ paid\ monthly|bihu\ pass\ benefit\ paid\ weekly|bihu\ pass\ benefits\ paid\ weekly|bihu\ pass\ benefit\ paid\ annually|bihu\ pass\ benefits\ paid\ annually|a\ bihu\ pass\ benefit\ paid\ in\ cash|the\ bihu\ pass\ benefit\ paid\ in\ cash|bihu\-pass\-benefit\ paid\ in\ cash|bihu\-pass\-benefits\ paid\ in\ cash|bihu\ pass\ benefit\ subject\ to\ approval|bihu\ pass\ benefits\ subject\ to\ approval|bihu\ pass\ benefit\ upon\ approval|bihu\ pass\ benefits\ upon\ approval|bihu\ pass\ benefit\ after\ approval|bihu\ pass\ benefits\ after\ approval|bihu\ pass\ benefit\ with\ manager\ approval|bihu\ pass\ benefits\ with\ manager\ approval|bihu\ pass\ benefit\ subject\ to\ eligibility|bihu\ pass\ benefits\ subject\ to\ eligibility|bihu\ pass\ benefit\ if\ eligible|bihu\ pass\ benefits\ if\ eligible|bihu\ pass\ benefit\ when\ eligible|bihu\ pass\ benefits\ when\ eligible|bihu\ pass\ benefit\ for\ eligible\ employees|bihu\ pass\ benefits\ for\ eligible\ employees|bihu\ pass\ benefit\ for\ eligible\ staff|bihu\ pass\ benefits\ for\ eligible\ staff|bihu\ pass\ benefit\ while\ supplies\ last|bihu\ pass\ benefits\ while\ supplies\ last|bihu\ pass\ benefit\ limited\ availability|bihu\ pass\ benefits\ limited\ availability|bihu\ pass\ benefit\ first\ come\ first\ served|bihu\ pass\ benefits\ first\ come\ first\ served|bihu\ pass\ benefit\ subject\ to\ change|bihu\ pass\ benefits\ subject\ to\ change|bihu\ pass\ benefit\ may\ change|bihu\ pass\ benefits\ may\ change|bihu\ pass\ benefit\ at\ company\ discretion|bihu\ pass\ benefits\ at\ company\ discretion|bihu\ pass\ benefit\ with\ approval|bihu\ pass\ benefits\ with\ approval|a\ bihu\ pass\ benefit\ subject\ to\ approval|the\ bihu\ pass\ benefit\ subject\ to\ approval|bihu\-pass\-benefit\ subject\ to\ approval|bihu\-pass\-benefits\ subject\ to\ approval|bihu\ pass\ benefit\ via\ payroll|bihu\ pass\ benefits\ via\ payroll|bihu\ pass\ benefit\ through\ payroll|bihu\ pass\ benefits\ through\ payroll|bihu\ pass\ benefit\ enrollment|bihu\ pass\ benefits\ enrollment|bihu\ pass\ benefit\ enrolment|bihu\ pass\ benefits\ enrolment|bihu\ pass\ benefit\ for\ households|bihu\ pass\ benefits\ for\ households|bihu\ pass\ benefit\ \(hybrid\)|bihu\ pass\ benefits\ \(hybrid\)|bihu\ pass\ benefits\ \(remote\)|bihu\ pass\ benefit\ \(onsite\)|bihu\ pass\ benefits\ \(onsite\)|bihu\ pass\ benefit\ payroll\ deduction|bihu\ pass\ benefits\ payroll\ deduction|competitive\ bihu\ pass\ benefit|competitive\ bihu\ pass\ benefits|a\ competitive\ bihu\ pass\ benefit|the\ competitive\ bihu\ pass\ benefit|bihu\-pass\-benefit\ via\ payroll|bihu\-pass\-benefits\ via\ payroll|bihu\-pass\-benefit\ enrollment|bihu\-pass\-benefits\ enrollment|competitive\ bihu\-pass\-benefit|competitive\ bihu\-pass\-benefits|bihu\ pass\ benefit\ via\ direct\ deposit|bihu\ pass\ benefits\ via\ direct\ deposit|bihu\ pass\ benefit\ through\ direct\ deposit|bihu\ pass\ benefits\ through\ direct\ deposit|bihu\ pass\ benefit\ upon\ enrollment|bihu\ pass\ benefits\ upon\ enrollment|bihu\ pass\ benefit\ on\ enrollment|bihu\ pass\ benefits\ on\ enrollment|bihu\ pass\ benefit\ \(full\-time\)|bihu\ pass\ benefits\ \(full\-time\)|bihu\ pass\ benefit\ \(part\-time\)|bihu\ pass\ benefits\ \(part\-time\)|an\ excellent\ bihu\ pass\ benefit|the\ excellent\ bihu\ pass\ benefit|bihu\-pass\-benefit\ via\ direct\ deposit|bihu\-pass\-benefits\ via\ direct\ deposit|bihu\-pass\-benefit\ upon\ enrollment|bihu\-pass\-benefits\ upon\ enrollment|bihu\ pass\ benefit\ for\ union\ members|bihu\ pass\ benefits\ for\ union\ members|bihu\ pass\ benefit\ for\ caregivers|bihu\ pass\ benefits\ for\ caregivers|bihu\ pass\ benefit\ for\ owners|bihu\ pass\ benefits\ for\ owners|bihu\ pass\ benefit\ for\ founders|bihu\ pass\ benefits\ for\ founders|bihu\ pass\ benefit\ for\ coordinators|bihu\ pass\ benefits\ for\ coordinators|bihu\ pass\ benefit\ for\ specialists|bihu\ pass\ benefits\ for\ specialists|bihu\ pass\ benefit\ for\ analysts|bihu\ pass\ benefits\ for\ analysts|bihu\ pass\ benefit\ for\ engineers|bihu\ pass\ benefits\ for\ engineers|bihu\ pass\ benefit\ for\ designers|bihu\ pass\ benefits\ for\ designers|bihu\ pass\ benefit\ for\ developers|bihu\ pass\ benefits\ for\ developers|bihu\ pass\ benefit\ for\ operators|bihu\ pass\ benefits\ for\ operators|bihu\ pass\ benefit\ for\ technicians|bihu\ pass\ benefits\ for\ technicians|bihu\ pass\ benefit\ for\ hourly\ workers|bihu\ pass\ benefits\ for\ hourly\ workers|bihu\ pass\ benefit\ for\ onsite\ workers|bihu\ pass\ benefits\ for\ onsite\ workers|bihu\ pass\ benefit\ is\ available|bihu\ pass\ benefit\ is\ offered|bihu\ pass\ benefits\ are\ available|bihu\ pass\ benefits\ are\ offered|comes\ with\ bihu\ pass\ benefit|comes\ with\ bihu\ pass\ benefits|bihu\ pass\ benefit\ 100\ dollars|bihu\ pass\ benefits\ 100\ dollars|bihu\ pass\ benefit\ \+\ more|bihu\ pass\ benefits\ \+\ more|free\ bihu\ pass\ benefit\ included|free\ bihu\ pass\ benefits\ included|free\ bihu\ pass\ benefit\ provided|free\ bihu\ pass\ benefits\ provided|free\ bihu\ pass\ benefit\ offered|free\ bihu\ pass\ benefits\ offered|free\ bihu\ pass\ benefit\ available|free\ bihu\ pass\ benefits\ available|monthly\ bihu\ pass\ benefit\ included|monthly\ bihu\ pass\ benefits\ included|monthly\ bihu\ pass\ benefit\ provided|monthly\ bihu\ pass\ benefits\ provided|monthly\ bihu\ pass\ benefit\ offered|monthly\ bihu\ pass\ benefits\ offered|monthly\ bihu\ pass\ benefit\ available|monthly\ bihu\ pass\ benefits\ available|bihu\ pass\ benefit\ for\ travel|bihu\ pass\ benefits\ for\ travel|bihu\ pass\ benefit\ for\ gym|bihu\ pass\ benefits\ for\ gym|bihu\ pass\ benefit\ for\ transport|bihu\ pass\ benefits\ for\ transport|bihu\ pass\ benefit\ for\ commuting|bihu\ pass\ benefits\ for\ commuting|bihu\ pass\ benefit\ for\ parking|bihu\ pass\ benefits\ for\ parking|bihu\ pass\ benefit\ for\ meals|bihu\ pass\ benefits\ for\ meals|bihu\ pass\ benefit\ for\ food|bihu\ pass\ benefits\ for\ food|bihu\ pass\ benefit\ for\ health|bihu\ pass\ benefits\ for\ health|bihu\ pass\ benefit\ for\ wellness|bihu\ pass\ benefits\ for\ wellness|bihu\ pass\ benefit\ for\ fitness|bihu\ pass\ benefits\ for\ fitness|bihu\ pass\ benefit\ for\ childcare|bihu\ pass\ benefits\ for\ childcare|bihu\ pass\ benefit\ for\ education|bihu\ pass\ benefits\ for\ education|bihu\ pass\ benefit\ offered\ to\ all|bihu\ pass\ benefits\ offered\ to\ all|bihu\ pass\ benefit\ offered\ to\ everyone|bihu\ pass\ benefits\ offered\ to\ everyone|bihu\ pass\ benefit\ offered\ to\ staff|bihu\ pass\ benefits\ offered\ to\ staff|bihu\ pass\ benefit\ offered\ to\ employees|bihu\ pass\ benefits\ offered\ to\ employees|bihu\ pass\ benefit\ offered\ to\ the\ team|bihu\ pass\ benefits\ offered\ to\ the\ team|bihu\ pass\ benefit\ provided\ to\ team|bihu\ pass\ benefits\ provided\ to\ team|bihu\ pass\ benefit\ provided\ to\ the\ team|bihu\ pass\ benefits\ provided\ to\ the\ team|bihu\ pass\ benefit\ provided\ to\ all|bihu\ pass\ benefits\ provided\ to\ all|bihu\ pass\ benefit\ provided\ to\ everyone|bihu\ pass\ benefits\ provided\ to\ everyone|bihu\ pass\ benefit\ compensation|bihu\ pass\ benefits\ compensation|bihu\ pass\ benefit\ of\ up\ to\ \$50|bihu\ pass\ benefits\ of\ up\ to\ \$50|bihu\ pass\ benefit\ of\ up\ to\ \$100|bihu\ pass\ benefits\ of\ up\ to\ \$100|bihu\ pass\ benefit\ of\ up\ to\ \$200|bihu\ pass\ benefits\ of\ up\ to\ \$200|bihu\ pass\ benefit\ of\ up\ to\ \$250|bihu\ pass\ benefits\ of\ up\ to\ \$250|bihu\ pass\ benefit\ of\ up\ to\ \$500|bihu\ pass\ benefits\ of\ up\ to\ \$500|bihu\ pass\ benefit\ —\ included|bihu\ pass\ benefits\ —\ included|bihu\ pass\ benefit:\ included|bihu\ pass\ benefits:\ included|bihu\ pass\ benefit\ —\ provided|bihu\ pass\ benefits\ —\ provided|bihu\ pass\ benefit:\ provided|bihu\ pass\ benefits:\ provided|\$25\ bihu\ pass\ benefit|\$25\ bihu\ pass\ benefits|\$50\ bihu\ pass\ benefit|\$50\ bihu\ pass\ benefits|\$75\ bihu\ pass\ benefit|\$75\ bihu\ pass\ benefits|\$100\ bihu\ pass\ benefit|\$100\ bihu\ pass\ benefits|\$150\ bihu\ pass\ benefit|\$150\ bihu\ pass\ benefits|bihu\ pass\ benefit\ vouchers|bihu\ pass\ benefits\ vouchers|bihu\ pass\ benefits\ credits|bihu\ pass\ benefit\ tickets|bihu\ pass\ benefits\ tickets|bihu\ pass\ benefit\ passes|bihu\ pass\ benefits\ passes|bihu\ pass\ benefit\ allowances|bihu\ pass\ benefits\ allowances|free\ bihu\ pass\ benefit\?|bihu\ pass\ benefit\ \(worth\ \$100\)\?|\(bihu\ pass\ benefit\ included\)|\(bihu\ pass\ benefits\ included\)|bihu\ pass\ benefit\ \$300|bihu\ pass\ benefits\ \$300|bihu\ pass\ benefit\ of\ up\ to\ \$300|bihu\ pass\ benefit\ worth\ \$300|bihu\ pass\ benefit\ on\ mondays|bihu\ pass\ benefit\ on\ tuesdays|bihu\ pass\ benefit\ on\ wednesdays|bihu\ pass\ benefit\ on\ thursdays|bihu\ pass\ benefit\ every\ monday|bihu\ pass\ benefit\ every\ tuesday|bihu\ pass\ benefit\ for\ full\ time\ staff|bihu\ pass\ benefit\ worth\ 50\ dollars|bihu\ pass\ benefit\ worth\ 75\ dollars|bihu\ pass\ benefit\ on\ top\ of\ salary|bihu\ pass\ benefit\ after\ two\ months|bihu\ pass\ benefit\ —\ available|bihu\ pass\ benefits\ —\ available|bihu\ pass\ benefit:\ available|bihu\ pass\ benefits:\ available|bihu\ pass\ benefit\ —\ offered|bihu\ pass\ benefits\ —\ offered|bihu\ pass\ benefit:\ offered|bihu\ pass\ benefits:\ offered|\$35\ bihu\ pass\ benefit|\$35\ bihu\ pass\ benefits|\$45\ bihu\ pass\ benefit|\$45\ bihu\ pass\ benefits|\$60\ bihu\ pass\ benefit|\$60\ bihu\ pass\ benefits|\$90\ bihu\ pass\ benefit|\$90\ bihu\ pass\ benefits|\$125\ bihu\ pass\ benefit|\$125\ bihu\ pass\ benefits|\$175\ bihu\ pass\ benefit|\$175\ bihu\ pass\ benefits|bihu\ pass\ benefit\ vouchers\ included|bihu\ pass\ benefit\ credits\ included|bihu\ pass\ benefit\ tickets\ included|bihu\ pass\ benefit\ passes\ included|bihu\ pass\ benefit\ allowances\ included|bihu\ pass\ benefit\ of\ up\ to\ \$450|bihu\ pass\ benefit\ on\ saturdays|bihu\ pass\ benefit\ on\ sundays|bihu\ pass\ benefit\ every\ wednesday|bihu\ pass\ benefit\ every\ thursday|bihu\ pass\ benefit\ for\ part\ time\ staff|bihu\ pass\ benefit\ worth\ 60\ dollars|bihu\ pass\ benefit\ worth\ 90\ dollars|bihu\ pass\ benefit\ on\ top\ of\ wages|bihu\ pass\ benefit\ after\ four\ months|bihu\ pass\ benefit\ after\ five\ months|bihu\ pass\ benefit;\ available|bihu\ pass\ benefits;\ available|bihu\ pass\ benefit;\ offered|bihu\ pass\ benefits;\ offered|\$38\ bihu\ pass\ benefit|\$38\ bihu\ pass\ benefits|\$48\ bihu\ pass\ benefit|\$48\ bihu\ pass\ benefits|\$65\ bihu\ pass\ benefit|\$65\ bihu\ pass\ benefits|\$85\ bihu\ pass\ benefit|\$85\ bihu\ pass\ benefits|\$115\ bihu\ pass\ benefit|\$115\ bihu\ pass\ benefits|\$165\ bihu\ pass\ benefit|\$165\ bihu\ pass\ benefits|bihu\ pass\ benefit\ vouchers\ provided|bihu\ pass\ benefit\ credits\ provided|bihu\ pass\ benefit\ tickets\ provided|bihu\ pass\ benefit\ passes\ provided|bihu\ pass\ benefit\ allowances\ provided|bihu\ pass\ benefit\ of\ up\ to\ \$475|bihu\ pass\ benefit\ worth\ \$475|bihu\ pass\ benefit\ every\ saturday|bihu\ pass\ benefit\ every\ sunday|bihu\ pass\ benefit\ worth\ 70\ dollars|bihu\ pass\ benefit\ worth\ 100\ dollars|bihu\ pass\ benefit\ on\ top\ of\ pay|bihu\ pass\ benefit\ after\ seven\ months|bihu\ pass\ benefit\ after\ eight\ months)[.!)]?$/.test(x));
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
