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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ program|kabaddi\ pass\ provided\ benefit|kabaddi\ pass\ allowance\ benefit|kabaddi\ pass\ stipend\ benefit|kabaddi\ pass\ coverage\ benefit|kabaddi\ pass\ perk\ benefit\ program|kabaddi\ pass\ access\ benefit\ program|kabaddi\ pass\ benefit\ provided|employee\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ program\ provided|kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ included|kabaddi\ pass\ benefit\ package|includes\ kabaddi\ pass\ benefit|free\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\-program|kabaddi\-pass\ benefit\-program|kabaddi\ pass\ benefit\ plan|kabaddi\ pass\ benefit\ offered|kabaddi\ pass\ benefits\ program|kabaddi\ pass\-benefit|kabaddi\-pass\ benefit|kabaddi\-pass\-benefit|kabaddi\ pass\-benefit\ program|kabaddi\ pass\ benefits\ package|employee\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefits\ included|kabaddi\-pass\ benefits|kabaddi\ pass\ benefits\ plan|kabaddi\ pass\ benefits\ offered|includes\ kabaddi\ pass\ benefits|free\ kabaddi\ pass\ benefits|a\ kabaddi\ pass\ benefit|the\ kabaddi\ pass\ benefit|\(kabaddi\ pass\ benefit\)|kabaddi\ pass\ benefit\?|kabaddi\ pass\ benefit:|kabaddi\ pass\ benefits\ program\ provided|kabaddi–pass\ benefit|a\ kabaddi\ pass\ benefits|the\ kabaddi\ pass\ benefits|free\ kabaddi\ pass\ benefits\ program|includes\ kabaddi\ pass\ benefit\ program|free\ kabaddi\ pass\ benefit\ program|kabaddi\ pass\ benefit\ available|kabaddi\ pass\ benefits\ available|employee\ kabaddi\ pass\ benefits\ program|our\ kabaddi\ pass\ benefit|with\ kabaddi\ pass\ benefit|kabaddi\ pass–benefit|kabaddi\ pass\ benefit\ for\ employees|kabaddi\ pass\ benefits\ for\ employees|kabaddi\ pass\ benefit\ for\ all\ employees|kabaddi\ pass\ benefits\ for\ all\ employees|kabaddi\ pass\ benefit\ for\ staff|kabaddi\ pass\ benefits\ for\ staff|kabaddi\ pass\ benefit\ for\ all\ staff|kabaddi\ pass\ benefits\ for\ all\ staff|kabaddi—pass\ benefit|kabaddi\ pass—benefit|kabaddi—pass\ benefits|kabaddi\ pass—benefits|kabaddi–pass\ benefits|kabaddi\ pass–benefits|kabaddi\ pass\-benefits|kabaddi\-pass\-benefits|kabaddi\ pass\-benefits\ program|kabaddi\-pass\ benefits\ program|kabaddi\-pass\ benefit\ program|kabaddi\-pass\ benefit\ plan|kabaddi\-pass\ benefits\ plan|kabaddi\ pass\ benefit\ programs|kabaddi\ pass\ benefits\ programs|kabaddi\ pass\ benefits\-program|kabaddi–pass\ benefit\ program|kabaddi—pass\ benefit\ program|a\ kabaddi\ pass\ benefit\ program|the\ kabaddi\ pass\ benefit\ program|a\ kabaddi\ pass\ benefits\ program|kabaddi–pass–benefit|kabaddi–pass–benefits|kabaddi—pass—benefit|kabaddi\ pass\ benefit\ for\ team|kabaddi\ pass\ benefits\ for\ team|kabaddi\ pass\ benefit\ for\ the\ team|kabaddi\ pass\ benefits\ for\ the\ team|including\ kabaddi\ pass\ benefit|including\ kabaddi\ pass\ benefits|includes\ a\ kabaddi\ pass\ benefit|includes\ the\ kabaddi\ pass\ benefit|including\ a\ kabaddi\ pass\ benefit|including\ the\ kabaddi\ pass\ benefit|your\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ packages|kabaddi\ pass\ benefit\ plans|kabaddi\ pass\ benefits\ packages|kabaddi\ pass\ benefits\ plans|kabaddi\ pass\ benefit\ for\ everyone|kabaddi\ pass\ benefits\ for\ everyone|kabaddi\ pass\ benefit\ for\ members|kabaddi\ pass\ benefit\ for\ workers|kabaddi—pass—benefits|kabaddi\ pass\ benefit\ for\ team\ members|kabaddi\ pass\ benefits\ for\ team\ members|kabaddi\ pass\ benefit\ for\ colleagues|kabaddi\ pass\ benefits\ for\ colleagues|kabaddi\ pass\ benefit\ for\ teammates|kabaddi\ pass\ benefits\ for\ teammates|kabaddi\ pass\ benefits\ for\ workers|kabaddi\ pass\ benefit\ for\ all\ workers|kabaddi\ pass\ benefit\ for\ personnel|kabaddi\ pass\ benefits\ for\ personnel|kabaddi\ pass\ benefits\ for\ all\ workers|kabaddi\ pass\ benefit\ for\ all\ colleagues|kabaddi\ pass\ benefits\ for\ all\ colleagues|kabaddi\ pass\ benefit\ for\ all\ teammates|kabaddi\ pass\ benefits\ for\ all\ teammates|kabaddi\ pass\ benefit\ for\ all\ personnel|kabaddi\ pass\ benefits\ for\ all\ personnel|kabaddi\ pass\ benefits\ for\ all\ members|kabaddi\ pass\ benefit\ for\ all\ members|kabaddi\ pass\ benefit\ program\ for\ employees|kabaddi\ pass\ benefits\ program\ for\ employees|kabaddi\ pass\ benefit\ plan\ for\ staff|kabaddi\ pass\ benefits\ plan\ for\ staff|kabaddi\ pass\ benefit\ program\ for\ staff|kabaddi\ pass\ benefit\ plan\ for\ employees|kabaddi\ pass\ benefits\ program\ for\ staff|kabaddi\ pass\ benefits\ plan\ for\ employees|kabaddi\ pass\ benefit\ for\ our\ staff|kabaddi\ pass\ benefits\ for\ our\ staff|kabaddi\ pass\ benefit\ for\ our\ team|kabaddi\ pass\ benefits\ for\ our\ team|kabaddi\ pass\ benefit\ for\ our\ employees|employee\ kabaddi\ pass\ benefit\ program|employee\ kabaddi\ pass\ benefit\ plan|employees\ kabaddi\ pass\ benefit\ program|staff\ kabaddi\ pass\ benefit\ program|monthly\ kabaddi\ pass\ benefit|monthly\ kabaddi\ pass\ benefits|monthly\ kabaddi\ pass\ benefit\ program|monthly\ kabaddi\ pass\ benefits\ program|monthly\ kabaddi\ pass\ benefit\ plan|monthly\ kabaddi\ pass\ benefits\ plan|free\ kabaddi\ pass\ benefit\ plan|free\ kabaddi\ pass\ benefits\ plan|kabaddi\ pass\ benefit\ plan\ provided|kabaddi\ pass\ benefits\ plan\ provided|kabaddi\ pass\ benefit\ package\ provided|our\ kabaddi\ pass\ benefits|kabaddi\-pass\ benefit\ for\ staff|kabaddi\-pass\ benefits\ for\ staff|kabaddi\-pass\ benefit\ for\ employees|kabaddi\-pass\ benefit\ for\ team|kabaddi\-pass\ benefit\ for\ all\ employees|kabaddi\-pass\ benefit\ for\ all\ staff|kabaddi\ pass\ benefit\ for\ contractors|kabaddi\ pass\ benefits\ for\ contractors|kabaddi\ pass\ benefit\ scheme|kabaddi\ pass\ benefits\ scheme|a\ kabaddi\-pass\-benefit|a\ kabaddi\-pass\ benefit|a\ kabaddi\ pass\-benefit|the\ kabaddi\-pass\-benefit|the\ kabaddi\-pass\ benefits|the\ kabaddi\ pass\-benefits|the\ kabaddi\-pass\-benefits|kabaddi\-pass\ benefits\ programs|kabaddi\-pass\-benefits\ programs|kabaddi\ pass\-benefits\ programs|annual\ kabaddi\ pass\ benefit|annual\ kabaddi\ pass\ benefits|annual\ kabaddi\ pass\ benefit\ program|annual\ kabaddi\ pass\ benefit\ plan|kabaddi\ pass\ benefit\ for\ interns|kabaddi\ pass\ benefits\ for\ interns|kabaddi\ pass\ benefit\ program\ for\ interns|generous\ kabaddi\ pass\ benefit|generous\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ for\ you|kabaddi\ pass\ benefits\ for\ you|with\ a\ kabaddi\ pass\ benefit|with\ a\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ program\ for\ team|kabaddi\ pass\ benefits\ program\ for\ team|kabaddi\ pass\ benefit\ plan\ for\ team|kabaddi\ pass\ benefits\ plan\ for\ team|kabaddi\ pass\ benefit\ program\ for\ the\ team|kabaddi\ pass\ benefit\ plan\ for\ the\ team|kabaddi\ pass\ benefit\ program\ for\ our\ team|kabaddi\ pass\ benefit\ plan\ for\ our\ team|kabaddi\ pass\ benefit\ package\ for\ team|kabaddi\ pass\ benefits\ package\ for\ team|kabaddi\ pass\ benefit\ programs\ for\ team|kabaddi\ pass\ benefit\ plans\ for\ team|kabaddi\ pass\ benefit\ for\ new\ hires|kabaddi\ pass\ benefits\ for\ new\ hires|kabaddi\ pass\ benefit\ program\ for\ new\ hires|quarterly\ kabaddi\ pass\ benefit|quarterly\ kabaddi\ pass\ benefits|quarterly\ kabaddi\ pass\ benefit\ program|quarterly\ kabaddi\ pass\ benefit\ plan|kabaddi\ passs\ benefit|kabaddi\ passs\ benefits|kabaddi\ pass\ benefit\ monthly|kabaddi\ pass\ benefits\ monthly|wellness\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\.\.\.|kabaddi\ pass\ benefit\ program\ for\ all\ employees|kabaddi\ pass\ benefit\ plan\ for\ all\ staff|kabaddi\ pass\ benefit\ package\ for\ employees|kabaddi\ pass\ benefit\ program\ for\ contractors|kabaddi\ pass\ benefit\ scheme\ for\ employees|kabaddi\ pass\ benefit\ for\ all\ team\ members|kabaddi\ pass\ benefit\ available\ for\ employees|kabaddi\ pass\ benefit\ included\ for\ staff|kabaddi\ pass\ benefit\ stipend|kabaddi\ pass\ benefit\ of\ \$100|kabaddi\ pass\ benefits\ program\ for\ all\ employees|kabaddi\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ kabaddi\ pass\ benefit|free\ monthly\ kabaddi\ pass\ benefits|monthly\ free\ kabaddi\ pass\ benefit|free\ weekly\ kabaddi\ pass\ benefit|free\ annual\ kabaddi\ pass\ benefit|free\ quarterly\ kabaddi\ pass\ benefit|weekly\ kabaddi\ pass\ benefit|weekly\ kabaddi\ pass\ benefits|daily\ kabaddi\ pass\ benefit|daily\ kabaddi\ pass\ benefits|generous\ kabaddi\ pass\ benefit\ program|generous\ kabaddi\ pass\ benefits\ program|generous\ kabaddi\ pass\ benefit\ plan|generous\ kabaddi\ pass\ benefit\ package|monthly\ kabaddi\ pass\ benefit\ package|monthly\ kabaddi\ pass\ benefits\ package|annual\ kabaddi\ pass\ benefit\ package|quarterly\ kabaddi\ pass\ benefit\ package|weekly\ kabaddi\ pass\ benefit\ package|monthly\ kabaddi\ pass\ stipend\ benefit|kabaddi\ pass\ benefit\ entitlement|kabaddi\ pass\ benefits\ entitlement|kabaddi\ pass\ benefit\ offer|kabaddi\ pass\ benefits\ offer|kabaddi\ pass\ benefit\ perk|kabaddi\ pass\ benefits\ perk|kabaddi\ pass\ benefit\ available\ for\ staff|kabaddi\ pass\ benefit\ \(included\)|kabaddi\ pass\ benefits\ \(included\)|free\ kabaddi\ pass\ benefit\ for\ staff|free\ kabaddi\ pass\ benefits\ for\ staff|free\ kabaddi\ pass\ benefit\ for\ employees|free\ kabaddi\ pass\ benefits\ for\ employees|free\ kabaddi\ pass\ benefit\ for\ team|free\ kabaddi\ pass\ benefit\ for\ all\ staff|free\ kabaddi\ pass\ benefit\ for\ our\ staff|free\ kabaddi\ pass\ benefit\ for\ our\ team|our\ kabaddi\ pass\ benefit\ program|our\ kabaddi\ pass\ benefits\ program|our\ kabaddi\ pass\ benefit\ plan|our\ kabaddi\ pass\ benefits\ plan|our\ kabaddi\ pass\ benefit\ package|our\ kabaddi\ pass\ benefits\ package|your\ kabaddi\ pass\ benefit\ program|your\ kabaddi\ pass\ benefit\ plan|kabaddi\ pass\ benefit\ for\ remote\ staff|kabaddi\ pass\ benefits\ for\ remote\ staff|kabaddi\ pass\ benefit\ for\ remote\ employees|kabaddi\ pass\ benefits\ for\ remote\ employees|kabaddi\ pass\ benefit\ for\ remote\ team|kabaddi\ pass\ benefit\ for\ remote\ workers|kabaddi\ pass\ benefit\ for\ remote\ team\ members|remote\ kabaddi\ pass\ benefit|remote\ kabaddi\ pass\ benefits|remote\ kabaddi\ pass\ benefit\ program|kabaddi\ pass\ benefit\ for\ hybrid\ staff|kabaddi\ pass\ benefit\ for\ hybrid\ employees|hybrid\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ for\ on\-site\ staff|staff\ kabaddi\ pass\ benefit|staff\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ schemes|kabaddi\ pass\ benefits\ schemes|kabaddi\ pass\ benefit\ of\ \$50|kabaddi\ pass\ benefits\ of\ \$50|kabaddi\ pass\ benefit\ of\ \$25|kabaddi\ pass\ benefit\ of\ \$200|monthly\ free\ kabaddi\ pass\ benefits|free\ monthly\ kabaddi\ pass\ benefit\ program|with\ kabaddi\ pass\ benefits|with\ the\ kabaddi\ pass\ benefit|with\ the\ kabaddi\ pass\ benefits|our\ kabaddi\ pass\ benefit\ for\ staff|our\ kabaddi\ pass\ benefits\ for\ staff|our\ kabaddi\ pass\ benefit\ for\ employees|our\ kabaddi\ pass\ benefit\ for\ team|your\ kabaddi\ pass\ benefit\ for\ staff|kabaddi\ pass\ benefits\ provided|kabaddi\ pass\ benefit\ provided\ for\ staff|weekly\ kabaddi\ pass\ benefit\ program|weekly\ kabaddi\ pass\ benefits\ program|weekly\ kabaddi\ pass\ benefit\ plan|daily\ kabaddi\ pass\ benefit\ program|kabaddi\ pass\ benefit\ for\ part\-timers|kabaddi\ pass\ benefits\ for\ part\-timers|kabaddi\ pass\ benefit\ for\ part\-time\ staff|kabaddi\ pass\ benefit\ for\ full\-time\ staff|complimentary\ kabaddi\ pass\ benefit|complimentary\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ for\ vendors|kabaddi\ pass\ benefits\ for\ vendors|kabaddi\ pass\ benefit\ onsite|kabaddi\ pass\ benefits\ onsite|kabaddi\ pass\ benefit\ on\-site|kabaddi\ pass\ benefit\ for\ seasonal\ staff|kabaddi\ pass\ benefits\ for\ seasonal\ staff|kabaddi\ pass\ benefit\ for\ temporary\ staff|kabaddi\ pass\ benefits\ for\ temporary\ staff|kabaddi\ pass\ benefit\ for\ contract\ staff|kabaddi\ pass\ benefits\ for\ contract\ staff|kabaddi\ pass\ benefits\ for\ on\-site\ staff|kabaddi\ pass\ benefits\ for\ on\-site\ employees|kabaddi\ pass\ benefits\ for\ hybrid\ staff|kabaddi\ pass\ benefits\ for\ hybrid\ employees|kabaddi\ pass\ benefit\ for\ hybrid\ team|kabaddi\ pass\ benefits\ for\ hybrid\ team|kabaddi\ pass\ benefits\ for\ remote\ workers|kabaddi\ pass\ benefit\ for\ on\-site\ team|kabaddi\ pass\ benefits\ for\ on\-site\ team|kabaddi\ pass\ benefit\ for\ on\-site\ workers|kabaddi\ pass\ benefits\ for\ on\-site\ workers|kabaddi\ pass\ benefit\ included\ for\ everyone|kabaddi\ pass\ benefits\ included\ for\ everyone|kabaddi\ pass\ benefit\ \(free\)|kabaddi\ pass\ benefits\ \(free\)|kabaddi\ pass\ benefit\ for\ seasonal\ employees|kabaddi\ pass\ benefit\ for\ temporary\ employees|seasonal\ kabaddi\ pass\ benefit|temporary\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ for\ seasonal\ workers|kabaddi\ pass\ benefits\ for\ seasonal\ workers|kabaddi\ pass\ benefit\ for\ contract\ workers|kabaddi\ pass\ benefits\ for\ contract\ workers|kabaddi\ pass\ benefit\ for\ hybrid\ workers|kabaddi\ pass\ benefits\ for\ hybrid\ workers|kabaddi\ pass\ benefit\ options|kabaddi\ pass\ benefits\ options|kabaddi\ pass\ benefit\ option|kabaddi\ pass\ benefit\ for\ volunteers|kabaddi\ pass\ benefits\ for\ volunteers|kabaddi\ pass\ benefits\?|kabaddi\ pass\ benefits:|kabaddi\ pass\ benefits\.|kabaddi\ pass\ benefits!|kabaddi\ pass\ benefits\)|kabaddi\ pass\ benefit\ included\ for\ all|employees\ kabaddi\ pass\ benefit|employees\ kabaddi\ pass\ benefits|a\ kabaddi\ pass\ benefit\ for\ employees|a\ kabaddi\ pass\ benefit\ for\ staff|the\ kabaddi\ pass\ benefit\ for\ employees|the\ kabaddi\ pass\ benefit\ for\ staff|kabaddi\ pass\ benefit\ for\ the\ whole\ team|kabaddi\ pass\ benefits\ for\ the\ whole\ team|kabaddi\ pass\ benefit\ for\ everybody|kabaddi\ pass\ benefits\ for\ everybody|paid\ kabaddi\ pass\ benefit|paid\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ reimbursement|kabaddi\ pass\ benefits\ reimbursement|kabaddi\ pass\ benefit\ for\ new\ staff|kabaddi\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ kabaddi\ pass\ benefit|includes\ generous\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ for\ new\ employees|kabaddi\ pass\ benefits\ for\ new\ employees|kabaddi\ pass\ benefit\ for\ all|kabaddi\ pass\ benefits\ for\ all|kabaddi\ pass\ benefit\ for\ the\ staff|kabaddi\ pass\ benefits\ for\ the\ staff|kabaddi\ pass\ benefit\ for\ the\ employees|kabaddi\ pass\ benefits\ for\ the\ employees|kabaddi\ pass\ benefit\ for\ people|kabaddi\ pass\ benefits\ for\ people|kabaddi\ pass\ benefit\ for\ the\ office|kabaddi\ pass\ benefits\ for\ the\ office|offers\ kabaddi\ pass\ benefit|offers\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ at\ no\ cost|kabaddi\ pass\ benefits\ at\ no\ cost|kabaddi\ pass\ benefit\ annually|kabaddi\ pass\ benefits\ annually|kabaddi\ pass\ benefit\ yearly|kabaddi\ pass\ benefits\ yearly|kabaddi\ pass\ benefit\ for\ staff\ members|kabaddi\ pass\ benefits\ for\ staff\ members|kabaddi\ pass\ benefit\ of\ \$75|kabaddi\ pass\ benefit\ of\ \$150|kabaddi\ pass\ benefit\ of\ \$1000|yearly\ kabaddi\ pass\ benefit|yearly\ kabaddi\ pass\ benefits|we\ offer\ a\ kabaddi\ pass\ benefit|we\ offer\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ applies|kabaddi\ pass\ benefits\ apply|kabaddi\ pass\ benefit\ eligibility|kabaddi\ pass\ benefits\ eligibility|kabaddi\ pass\ benefit\ for\ freelancers|kabaddi\ pass\ benefits\ for\ freelancers|kabaddi\ pass\ benefit\ for\ gig\ workers|kabaddi\ pass\ benefit\ for\ shift\ workers|kabaddi\ pass\ benefit\ for\ night\ staff|kabaddi\ pass\ benefit\ for\ weekend\ staff|kabaddi\ pass\ benefit\ for\ hourly\ staff|kabaddi\ pass\ benefit\ for\ managers|kabaddi\ pass\ benefit\ for\ directors|kabaddi\ pass\ benefit\ for\ drivers|kabaddi\ pass\ benefit\ for\ nurses|kabaddi\ pass\ benefit\ for\ trainees|kabaddi\ pass\ benefit\ for\ part\-time\ workers|kabaddi\ pass\ benefits\ for\ part\-time\ workers|kabaddi\ pass\ benefit\ for\ full\-time\ workers|kabaddi\ pass\ benefits\ for\ full\-time\ workers|kabaddi\ pass\ benefit\ for\ our\ contractors|kabaddi\ pass\ benefits\ for\ our\ contractors|kabaddi\ pass\ benefit\ of\ \$250|kabaddi\ pass\ benefit\ of\ \$300|kabaddi\ pass\ benefit\ worth\ \$100|kabaddi\ pass\ benefit\ worth\ \$500|kabaddi\ pass\ benefit\ up\ to\ \$100|kabaddi\ pass\ benefits\ up\ to\ \$100|kabaddi\ pass\ benefit\ \(monthly\)|kabaddi\ pass\ benefits\ \(monthly\)|kabaddi\ pass\ benefit\ \(remote\)|kabaddi\ pass\ benefit\ \(for\ employees\)|kabaddi\ pass\ benefit\ subsidy|kabaddi\ pass\ benefit\ discount|kabaddi\ pass\ benefit\ voucher|subsidized\ kabaddi\ pass\ benefit|subsidized\ kabaddi\ pass\ benefits|company\ kabaddi\ pass\ benefit|company\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ –\ program|kabaddi\ pass\ benefit\ –\ included|kabaddi\ pass\ benefit!!|kabaddi\ pass\ benefits!!|kabaddi\ pass\ benefit!\?|kabaddi\ pass\ benefit\ for\ students|kabaddi\ pass\ benefits\ for\ students|kabaddi\ pass\ benefit\ for\ learners|kabaddi\ pass\ benefits\ for\ learners|kabaddi\ pass\ benefit\ for\ pupils|kabaddi\ pass\ benefit\ for\ teachers|kabaddi\ pass\ benefit\ for\ parents|kabaddi\ pass\ benefit\ for\ graduates|kabaddi\ pass\ benefit\ for\ alumni|kabaddi\ pass\ benefit\ for\ a\ student|student\ kabaddi\ pass\ benefit|student\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ credit|kabaddi\ pass\ benefits\ credit|kabaddi\ pass\ benefit\ credits|kabaddi\ pass\ benefit\ worth\ \$250|kabaddi\ pass\ benefits\ worth\ \$250|kabaddi\ pass\ benefit\ worth\ \$50|kabaddi\ pass\ benefit\ worth\ \$200|kabaddi\ pass\ benefit\ worth\ \$75|kabaddi\ pass\ benefit\ worth\ \$150|kabaddi\ pass\ benefit\ of\ \$500|kabaddi\ pass\ benefits\ of\ \$500|kabaddi\ pass\ benefit\ up\ to\ \$250|kabaddi\ pass\ benefits\ up\ to\ \$250|kabaddi\ pass\ benefit\ allowance|kabaddi\ pass\ benefits\ allowance|kabaddi\ pass\ benefit\ cashback|kabaddi\ pass\ benefit\ rebate|kabaddi\ pass\ benefit\ refund|kabaddi\ pass\ benefit\-programs|kabaddi\ pass\ benefits\-programs|kabaddi\ pass\ benefit\-plans|kabaddi\ pass\ benefit\-packages|kabaddi\ pass\ benefit–program|kabaddi\ pass\ benefit–programs|kabaddi\ pass\ benefit–plan|kabaddi\ pass\ benefit–plans|kabaddi\ pass\ benefit–package|kabaddi\ pass\ benefit–packages|kabaddi\ pass\ benefits–program|kabaddi\ pass\ benefits–programs|kabaddi\ pass\ benefit—program|kabaddi\ pass\ benefit—programs|kabaddi\ pass\ benefit—plan|kabaddi\ pass\ benefit—package|kabaddi\ pass\ benefit\ \(staff\)|kabaddi\ pass\ benefits\ \(staff\)|kabaddi\ pass\ benefit\ \(employees\)|kabaddi\ pass\ benefit\ \(team\)|kabaddi\ pass\ benefit\ \(all\ staff\)|kabaddi\ pass\ benefit\ \(everyone\)|kabaddi\ pass\ benefit\ \(for\ staff\)|no\ kabaddi\ pass\ benefit|no\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ policy|kabaddi\ pass\ benefits\ policy|kabaddi\ pass\ benefit\ policies|kabaddi\ pass\ benefits–plan|kabaddi\ pass\ benefits–plans|kabaddi\ pass\ benefits–package|kabaddi\ pass\ benefits–packages|kabaddi\ pass\ benefits—program|kabaddi\ pass\ benefits—programs|kabaddi\ pass\ benefits—plan|kabaddi\ pass\ benefits—plans|kabaddi\ pass\ benefits—package|kabaddi\ pass\ benefits—packages|kabaddi\ pass\ benefit—plans|kabaddi\ pass\ benefit—packages|kabaddi\ pass\ benefit\-perk|kabaddi\ pass\ benefit\-perks|kabaddi\ pass\ benefits\-perk|kabaddi\ pass\ benefit\-scheme|kabaddi\ pass\ benefit\-schemes|kabaddi\ pass\ benefit\-option|kabaddi\ pass\ benefit\-options|kabaddi\ pass\ benefit\-policy|kabaddi\ pass\ benefit\-policies|kabaddi\ pass\ benefit\-entitlement|kabaddi\ pass\ benefit\-reimbursement|kabaddi\ pass\ benefit\-stipend|kabaddi\ pass\ benefit\-allowance|a\ kabaddi\ pass\ benefit\ plan|a\ kabaddi\ pass\ benefit\ plans|a\ kabaddi\ pass\ benefit\ package|a\ kabaddi\ pass\ benefit\ packages|a\ kabaddi\ pass\ benefits\ plan|a\ kabaddi\ pass\ benefits\ package|a\ kabaddi\ pass\ benefit\ perk|a\ kabaddi\ pass\ benefit\ scheme|a\ kabaddi\ pass\ benefit\ policy|the\ kabaddi\ pass\ benefit\ plan|the\ kabaddi\ pass\ benefit\ package|the\ kabaddi\ pass\ benefits\ plan|the\ kabaddi\ pass\ benefits\ package|the\ kabaddi\ pass\ benefit\ perk|the\ kabaddi\ pass\ benefit\ scheme|kabaddi\ pass\ benefit\ today|kabaddi\ pass\ benefits\ today|kabaddi\ pass\ benefit\ now|kabaddi\ pass\ benefits\ now|kabaddi\ pass\ benefit\ plan\ today|kabaddi\ pass\ benefit\ program\ today|kabaddi\ pass\ benefit\ of\ \$400|kabaddi\ pass\ benefits\ of\ \$400|kabaddi\ pass\ benefit\ worth\ \$400|kabaddi\ pass\ benefits\ worth\ \$400|kabaddi\ pass\ benefit\ up\ to\ \$400|kabaddi\ pass\ benefits\ up\ to\ \$400|kabaddi\ pass\ benefit\ of\ \$600|kabaddi\ pass\ benefits\ of\ \$600|kabaddi\ pass\ benefit\ worth\ \$600|kabaddi\ pass\ benefits\ worth\ \$600|kabaddi\ pass\ benefit\ up\ to\ \$600|kabaddi\ pass\ benefits\ up\ to\ \$600|kabaddi\ pass\ benefit\ of\ \$800|kabaddi\ pass\ benefits\ of\ \$800|kabaddi\ pass\ benefit\ worth\ \$800|kabaddi\ pass\ benefits\ worth\ \$800|kabaddi\ pass\ benefit\ up\ to\ \$800|kabaddi\ pass\ benefits\ up\ to\ \$800|kabaddi\ pass\ benefit\ for\ dads|kabaddi\ pass\ benefits\ for\ dads|kabaddi\ pass\ benefit\ for\ fathers|kabaddi\ pass\ benefits\ for\ fathers|kabaddi\ pass\ benefits\ for\ parents|kabaddi\ pass\ benefit\ for\ crew|kabaddi\ pass\ benefits\ for\ crew|kabaddi\ pass\ benefit\ for\ aides|kabaddi\ pass\ benefits\ for\ aides|kabaddi\ pass\ benefit\ for\ temps|kabaddi\ pass\ benefits\ for\ temps|kabaddi\ pass\ benefit\ for\ helpers|kabaddi\ pass\ benefits\ for\ helpers|kabaddi\ pass\ benefit\ for\ apprentices|kabaddi\ pass\ benefits\ for\ apprentices|kabaddi\ pass\ benefit\ for\ applicants|kabaddi\ pass\ benefits\ for\ applicants|kabaddi\ pass\ benefit\ for\ candidates|kabaddi\ pass\ benefits\ for\ candidates|kabaddi\ pass\ benefit\ for\ executives|kabaddi\ pass\ benefits\ for\ executives|kabaddi\ pass\ benefit\ bonus|kabaddi\ pass\ benefits\ bonus|kabaddi\ pass\ benefit\ grant|kabaddi\ pass\ benefits\ grant|kabaddi\ pass\ benefit\ points|kabaddi\ pass\ benefits\ points|kabaddi\ pass\ benefit\ reward|kabaddi\ pass\ benefits\ reward|kabaddi\ pass\ benefit\ coverage|kabaddi\ pass\ benefits\ coverage|kabaddi\ pass\ benefit\ fund|kabaddi\ pass\ benefits\ fund|kabaddi\ pass\ benefit\ support|kabaddi\ pass\ benefits\ support|additional\ kabaddi\ pass\ benefit|additional\ kabaddi\ pass\ benefits|extra\ kabaddi\ pass\ benefit|extra\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ \$400|kabaddi\ pass\ benefits\ \$400|kabaddi\ pass\ benefit\ \$600|kabaddi\ pass\ benefits\ \$600|kabaddi\ pass\ benefit\ \$800|kabaddi\ pass\ benefits\ \$800|kabaddi\ pass\ benefit\ \$900|kabaddi\ pass\ benefits\ \$900|kabaddi\ pass\ benefit\ of\ \$900|kabaddi\ pass\ benefits\ of\ \$900|kabaddi\ pass\ benefit\ worth\ \$900|kabaddi\ pass\ benefits\ worth\ \$900|kabaddi\ pass\ benefit\ up\ to\ \$900|kabaddi\ pass\ benefits\ up\ to\ \$900|kabaddi\ pass\ benefit\ for\ moms|kabaddi\ pass\ benefits\ for\ moms|kabaddi\ pass\ benefit\ for\ mothers|kabaddi\ pass\ benefits\ for\ mothers|kabaddi\ pass\ benefit\ for\ kids|kabaddi\ pass\ benefits\ for\ kids|kabaddi\ pass\ benefit\ for\ children|kabaddi\ pass\ benefits\ for\ children|kabaddi\ pass\ benefit\ for\ seniors|kabaddi\ pass\ benefits\ for\ seniors|kabaddi\ pass\ benefit\ for\ retirees|kabaddi\ pass\ benefits\ for\ retirees|kabaddi\ pass\ benefit\ for\ veterans|kabaddi\ pass\ benefits\ for\ veterans|kabaddi\ pass\ benefit\ for\ spouses|kabaddi\ pass\ benefits\ for\ spouses|kabaddi\ pass\ benefit\ for\ partners|kabaddi\ pass\ benefits\ for\ partners|kabaddi\ pass\ benefit\ for\ families|kabaddi\ pass\ benefits\ for\ families|kabaddi\ pass\ benefit\ for\ dependents|kabaddi\ pass\ benefits\ for\ dependents|kabaddi\ pass\ benefit\ card|kabaddi\ pass\ benefits\ card|kabaddi\ pass\ benefit\ pass|kabaddi\ pass\ benefits\ pass|kabaddi\ pass\ benefit\ access|kabaddi\ pass\ benefits\ access|kabaddi\ pass\ benefit\ entry|kabaddi\ pass\ benefits\ entry|kabaddi\ pass\ benefit\ \$1000|kabaddi\ pass\ benefits\ \$1000|kabaddi\ pass\ benefit\ worth\ \$1000|kabaddi\ pass\ benefits\ worth\ \$1000|kabaddi\ pass\ benefit\ up\ to\ \$1000|kabaddi\ pass\ benefits\ up\ to\ \$1000|kabaddi\ pass\ benefit\ \$125|kabaddi\ pass\ benefits\ \$125|kabaddi\ pass\ benefit\ \$175|kabaddi\ pass\ benefits\ \$175|kabaddi\ pass\ benefit\ for\ grandparents|kabaddi\ pass\ benefits\ for\ grandparents|kabaddi\ pass\ benefit\ for\ toddlers|kabaddi\ pass\ benefits\ for\ toddlers|kabaddi\ pass\ benefit\ for\ infants|kabaddi\ pass\ benefits\ for\ infants|kabaddi\ pass\ benefit\ for\ babies|kabaddi\ pass\ benefits\ for\ babies|kabaddi\ pass\ benefit\ for\ teens|kabaddi\ pass\ benefits\ for\ teens|kabaddi\ pass\ benefit\ for\ teenagers|kabaddi\ pass\ benefits\ for\ teenagers|kabaddi\ pass\ benefit\ for\ adults|kabaddi\ pass\ benefits\ for\ adults|kabaddi\ pass\ benefit\ for\ women|kabaddi\ pass\ benefits\ for\ women|kabaddi\ pass\ benefit\ for\ men|kabaddi\ pass\ benefits\ for\ men|kabaddi\ pass\ benefit\ for\ girls|kabaddi\ pass\ benefits\ for\ girls|kabaddi\ pass\ benefit\ for\ boys|kabaddi\ pass\ benefits\ for\ boys|kabaddi\ pass\ benefit\ ticket|kabaddi\ pass\ benefits\ ticket|kabaddi\ pass\ benefits\ voucher|kabaddi\ pass\ benefit\ membership|kabaddi\ pass\ benefits\ membership|kabaddi\ pass\ benefit\ subscription|kabaddi\ pass\ benefits\ subscription|kabaddi\ pass\ benefit\ \$1500|kabaddi\ pass\ benefits\ \$1500|kabaddi\ pass\ benefit\ worth\ \$1500|kabaddi\ pass\ benefits\ worth\ \$1500|kabaddi\ pass\ benefit\ up\ to\ \$1500|kabaddi\ pass\ benefits\ up\ to\ \$1500|kabaddi\ pass\ benefit\ \$225|kabaddi\ pass\ benefits\ \$225|kabaddi\ pass\ benefit\ \$275|kabaddi\ pass\ benefits\ \$275|kabaddi\ pass\ benefit\ is\ included|kabaddi\ pass\ benefits\ are\ included|kabaddi\ pass\ benefit\ is\ provided|kabaddi\ pass\ benefits\ are\ provided|kabaddi\ pass\ benefit\ \-\ included|kabaddi\ pass\ benefits\ \-\ included|kabaddi\ pass\ benefit\ \-\ provided|kabaddi\ pass\ benefits\ \-\ provided|a\ monthly\ kabaddi\ pass\ benefit|a\ monthly\ kabaddi\ pass\ benefits|the\ monthly\ kabaddi\ pass\ benefit|kabaddi\ pass\ benefit\ per\ month|kabaddi\ pass\ benefits\ per\ month|kabaddi\ pass\ benefit\ per\ year|kabaddi\ pass\ benefits\ per\ year|kabaddi\ pass\ benefit\ \(worth\ \$100\)|kabaddi\ pass\ benefits\ \(worth\ \$100\)|kabaddi\ pass\ benefit\ \&\ more|kabaddi\ pass\ benefits\ \&\ more|kabaddi\ pass\ benefit\ from\ day\ one|kabaddi\ pass\ benefits\ from\ day\ one|kabaddi\ pass\ benefit\ for\ every\ employee|kabaddi\ pass\ benefits\ for\ every\ employee|kabaddi\ pass\ benefit\ for\ each\ employee|kabaddi\ pass\ benefits\ for\ each\ employee|kabaddi\ pass\ benefit\ for\ every\ worker|kabaddi\ pass\ benefits\ for\ every\ worker|kabaddi\ pass\ benefit\ for\ each\ worker|kabaddi\ pass\ benefits\ for\ each\ worker|kabaddi\ pass\ benefit\ for\ employee|kabaddi\ pass\ benefits\ for\ employee|kabaddi\ pass\ benefit\ for\ worker|kabaddi\ pass\ benefits\ for\ worker|kabaddi\ pass\ benefit\ for\ all\ the\ staff|kabaddi\ pass\ benefits\ for\ all\ the\ staff|kabaddi\ pass\ benefit\ for\ all\ the\ employees|kabaddi\ pass\ benefits\ for\ all\ the\ employees|kabaddi\ pass\ benefit\ perks|kabaddi\ pass\ benefits\ perks|kabaddi\ pass\ benefit\ weekly|kabaddi\ pass\ benefits\ weekly|kabaddi\ pass\ benefit\ \$700|kabaddi\ pass\ benefits\ \$700|kabaddi\ pass\ benefit\ \$500|kabaddi\ pass\ benefits\ \$500|kabaddi\ pass\ benefit\ worth\ \$950|kabaddi\ pass\ benefits\ worth\ \$950|kabaddi\ pass\ benefit\ worth\ \$700|kabaddi\ pass\ benefits\ worth\ \$700|kabaddi\ pass\ benefit\ up\ to\ \$700|kabaddi\ pass\ benefits\ up\ to\ \$700|kabaddi\ pass\ benefit\ for\ sons|kabaddi\ pass\ benefits\ for\ sons|kabaddi\ pass\ benefit\ for\ daughters|kabaddi\ pass\ benefits\ for\ daughters|kabaddi\ pass\ benefit\ for\ siblings|kabaddi\ pass\ benefits\ for\ siblings|kabaddi\ pass\ benefit\ for\ brothers|kabaddi\ pass\ benefits\ for\ brothers|kabaddi\ pass\ benefit\ for\ sisters|kabaddi\ pass\ benefits\ for\ sisters|kabaddi\ pass\ benefit\ for\ husbands|kabaddi\ pass\ benefits\ for\ husbands|kabaddi\ pass\ benefit\ for\ wives|kabaddi\ pass\ benefits\ for\ wives|kabaddi\ pass\ benefit\ for\ grandchildren|kabaddi\ pass\ benefits\ for\ grandchildren|kabaddi\ pass\ benefit\ for\ nieces|kabaddi\ pass\ benefits\ for\ nieces|kabaddi\ pass\ benefit\ for\ nephews|kabaddi\ pass\ benefits\ for\ nephews|kabaddi\ pass\ benefit\ for\ uncles|kabaddi\ pass\ benefits\ for\ uncles|kabaddi\ pass\ benefit\ for\ aunts|kabaddi\ pass\ benefits\ for\ aunts|kabaddi\ pass\ benefit\ for\ cousins|kabaddi\ pass\ benefits\ for\ cousins|kabaddi\ pass\ benefit\ wallet|kabaddi\ pass\ benefits\ wallet|kabaddi\ pass\ benefit\ gift|kabaddi\ pass\ benefits\ gift|kabaddi\ pass\ benefit\ coupon|kabaddi\ pass\ benefits\ coupon|kabaddi\ pass\ benefit\ deal|kabaddi\ pass\ benefits\ deal|kabaddi\ pass\ benefit\ credit\ card|kabaddi\ pass\ benefits\ credit\ card|kabaddi\ pass\ benefit\ gift\ card|kabaddi\ pass\ benefits\ gift\ card|kabaddi\ pass\ benefit\ \$2000|kabaddi\ pass\ benefits\ \$2000|kabaddi\ pass\ benefit\ worth\ \$2000|kabaddi\ pass\ benefits\ worth\ \$2000|kabaddi\ pass\ benefit\ up\ to\ \$2000|kabaddi\ pass\ benefits\ up\ to\ \$2000|kabaddi\ pass\ benefit\ \$325|kabaddi\ pass\ benefits\ \$325|kabaddi\ pass\ benefit\ \$375|kabaddi\ pass\ benefits\ \$375|kabaddi\ pass\ benefit…|kabaddi\ pass\ benefits…|kabaddi\ pass\ benefit\ …|kabaddi\ pass\ benefits\ …|kabaddi\ pass\ benefit\-|kabaddi\ pass\ benefits\-|kabaddi\ pass\ benefit\ \-|kabaddi\ pass\ benefits\ \-|kabaddi\ pass\ benefit–|kabaddi\ pass\ benefits–|kabaddi\ pass\ benefit—|kabaddi\ pass\ benefits—|kabaddi\ pass\ benefit\ wallet\ for\ employees|kabaddi\ pass\ benefits\ wallet\ for\ employees|kabaddi\ pass\ benefit\ wallet\ for\ staff|kabaddi\ pass\ benefits\ wallet\ for\ staff|kabaddi\ pass\ benefit\ for\ in\-laws|kabaddi\ pass\ benefits\ for\ in\-laws|kabaddi\ pass\ benefit\ for\ stepchildren|kabaddi\ pass\ benefits\ for\ stepchildren|kabaddi\ pass\ benefit\ for\ stepkids|kabaddi\ pass\ benefits\ for\ stepkids|kabaddi\ pass\ benefit\ for\ foster\ children|kabaddi\ pass\ benefits\ for\ foster\ children|kabaddi\ pass\ benefit\ for\ adopted\ children|kabaddi\ pass\ benefits\ for\ adopted\ children|kabaddi\ pass\ benefit\ for\ godchildren|kabaddi\ pass\ benefits\ for\ godchildren|kabaddi\ pass\ benefit\ for\ grandsons|kabaddi\ pass\ benefits\ for\ grandsons|kabaddi\ pass\ benefit\ for\ granddaughters|kabaddi\ pass\ benefits\ for\ granddaughters|kabaddi\ pass\ benefit\ for\ great\-grandchildren|kabaddi\ pass\ benefits\ for\ great\-grandchildren|kabaddi\ pass\ benefit\ for\ parents\-in\-law|kabaddi\ pass\ benefits\ for\ parents\-in\-law|kabaddi\ pass\ benefit\ for\ mothers\-in\-law|kabaddi\ pass\ benefits\ for\ mothers\-in\-law|kabaddi\ pass\ benefit\ for\ fathers\-in\-law|kabaddi\ pass\ benefits\ for\ fathers\-in\-law|kabaddi\ pass\ benefit\ for\ sisters\-in\-law|kabaddi\ pass\ benefits\ for\ sisters\-in\-law|kabaddi\ pass\ benefit\ for\ brothers\-in\-law|kabaddi\ pass\ benefits\ for\ brothers\-in\-law|kabaddi\ pass\ benefit\ check|kabaddi\ pass\ benefits\ check|kabaddi\ pass\ benefit\ payout|kabaddi\ pass\ benefits\ payout|kabaddi\ pass\ benefit\ app|kabaddi\ pass\ benefits\ app|kabaddi\ pass\ benefit\ portal|kabaddi\ pass\ benefits\ portal|kabaddi\ pass\ benefit\ account|kabaddi\ pass\ benefits\ account|kabaddi\ pass\ benefit\ balance|kabaddi\ pass\ benefits\ balance|kabaddi\ pass\ benefit\ \$2500|kabaddi\ pass\ benefits\ \$2500|kabaddi\ pass\ benefit\ worth\ \$2500|kabaddi\ pass\ benefits\ worth\ \$2500|kabaddi\ pass\ benefit\ up\ to\ \$2500|kabaddi\ pass\ benefits\ up\ to\ \$2500|kabaddi\ pass\ benefit\ \$100|kabaddi\ pass\ benefits\ \$100|kabaddi\ pass\ benefit\ \$425|kabaddi\ pass\ benefits\ \$425|kabaddi\ pass\ benefit\ \$475|kabaddi\ pass\ benefits\ \$475|kabaddi\ pass\ benefit\ each\ month|kabaddi\ pass\ benefits\ each\ month|kabaddi\ pass\ benefit\ every\ month|kabaddi\ pass\ benefits\ every\ month|kabaddi\ pass\ benefit\ each\ year|kabaddi\ pass\ benefits\ each\ year|kabaddi\ pass\ benefit\ every\ year|kabaddi\ pass\ benefits\ every\ year|kabaddi\ pass\ benefit\ each\ week|kabaddi\ pass\ benefits\ each\ week|kabaddi\ pass\ benefit\ every\ week|kabaddi\ pass\ benefits\ every\ week|kabaddi\ pass\ benefit\ each\ day|kabaddi\ pass\ benefits\ each\ day|kabaddi\ pass\ benefit\ every\ day|kabaddi\ pass\ benefits\ every\ day|kabaddi\ pass\ benefit\ per\ week|kabaddi\ pass\ benefits\ per\ week|kabaddi\ pass\ benefit\ per\ day|kabaddi\ pass\ benefits\ per\ day|kabaddi\ pass\ benefit;|kabaddi\ pass\ benefits;|kabaddi\ pass\ benefit,|kabaddi\ pass\ benefits,|kabaddi\ pass\ benefit\ check\ for\ employees|kabaddi\ pass\ benefits\ check\ for\ employees|kabaddi\ pass\ benefit\ account\ for\ staff|kabaddi\ pass\ benefits\ account\ for\ staff|free\ kabaddi\ pass\ benefits\ for\ all\ staff|free\ kabaddi\ pass\ benefit\ for\ all\ employees|free\ kabaddi\ pass\ benefits\ for\ all\ employees|free\ kabaddi\ pass\ benefits\ for\ team|free\ kabaddi\ pass\ benefit\ for\ volunteers|free\ kabaddi\ pass\ benefits\ for\ volunteers|free\ kabaddi\ pass\ benefit\ for\ workers|free\ kabaddi\ pass\ benefits\ for\ workers|free\ kabaddi\ pass\ benefit\ for\ everyone|free\ kabaddi\ pass\ benefits\ for\ everyone|free\ kabaddi\ pass\ benefit\ for\ team\ members|free\ kabaddi\ pass\ benefits\ for\ team\ members|free\ kabaddi\ pass\ benefit\ for\ colleagues|free\ kabaddi\ pass\ benefits\ for\ colleagues|includes\ kabaddi\ pass\ benefit\ for\ staff|includes\ kabaddi\ pass\ benefits\ for\ staff|includes\ kabaddi\ pass\ benefit\ for\ employees|includes\ kabaddi\ pass\ benefits\ for\ employees|includes\ kabaddi\ pass\ benefit\ for\ all\ staff|includes\ kabaddi\ pass\ benefits\ for\ all\ staff|includes\ kabaddi\ pass\ benefit\ for\ all\ employees|includes\ kabaddi\ pass\ benefits\ for\ all\ employees|includes\ kabaddi\ pass\ benefit\ for\ team|includes\ kabaddi\ pass\ benefits\ for\ team|includes\ kabaddi\ pass\ benefit\ for\ volunteers|includes\ kabaddi\ pass\ benefits\ for\ volunteers|includes\ kabaddi\ pass\ benefit\ for\ workers|includes\ kabaddi\ pass\ benefits\ for\ workers|includes\ kabaddi\ pass\ benefit\ for\ everyone|includes\ kabaddi\ pass\ benefits\ for\ everyone|includes\ kabaddi\ pass\ benefit\ for\ team\ members|includes\ kabaddi\ pass\ benefits\ for\ team\ members|includes\ kabaddi\ pass\ benefit\ for\ colleagues|includes\ kabaddi\ pass\ benefits\ for\ colleagues|with\ kabaddi\ pass\ benefit\ for\ staff|with\ kabaddi\ pass\ benefits\ for\ staff|with\ kabaddi\ pass\ benefit\ for\ employees|with\ kabaddi\ pass\ benefits\ for\ employees|with\ kabaddi\ pass\ benefit\ for\ all\ staff|with\ kabaddi\ pass\ benefits\ for\ all\ staff|with\ kabaddi\ pass\ benefit\ for\ all\ employees|with\ kabaddi\ pass\ benefits\ for\ all\ employees|with\ kabaddi\ pass\ benefit\ for\ team|with\ kabaddi\ pass\ benefits\ for\ team|with\ kabaddi\ pass\ benefit\ for\ volunteers|with\ kabaddi\ pass\ benefits\ for\ volunteers|with\ kabaddi\ pass\ benefit\ for\ workers|with\ kabaddi\ pass\ benefits\ for\ workers|with\ kabaddi\ pass\ benefit\ for\ everyone|with\ kabaddi\ pass\ benefits\ for\ everyone|with\ kabaddi\ pass\ benefit\ for\ team\ members|with\ kabaddi\ pass\ benefits\ for\ team\ members|with\ kabaddi\ pass\ benefit\ for\ colleagues|with\ kabaddi\ pass\ benefits\ for\ colleagues|our\ kabaddi\ pass\ benefits\ for\ employees|our\ kabaddi\ pass\ benefit\ for\ all\ staff|our\ kabaddi\ pass\ benefits\ for\ all\ staff|our\ kabaddi\ pass\ benefit\ for\ all\ employees|our\ kabaddi\ pass\ benefits\ for\ all\ employees|our\ kabaddi\ pass\ benefits\ for\ team|our\ kabaddi\ pass\ benefit\ for\ volunteers|our\ kabaddi\ pass\ benefits\ for\ volunteers|our\ kabaddi\ pass\ benefit\ for\ workers|our\ kabaddi\ pass\ benefits\ for\ workers|our\ kabaddi\ pass\ benefit\ for\ everyone|our\ kabaddi\ pass\ benefits\ for\ everyone|our\ kabaddi\ pass\ benefit\ for\ team\ members|our\ kabaddi\ pass\ benefits\ for\ team\ members|our\ kabaddi\ pass\ benefit\ for\ colleagues|our\ kabaddi\ pass\ benefits\ for\ colleagues|your\ kabaddi\ pass\ benefits\ for\ staff|your\ kabaddi\ pass\ benefit\ for\ employees|your\ kabaddi\ pass\ benefits\ for\ employees|your\ kabaddi\ pass\ benefit\ for\ all\ staff|your\ kabaddi\ pass\ benefits\ for\ all\ staff|your\ kabaddi\ pass\ benefit\ for\ all\ employees|your\ kabaddi\ pass\ benefits\ for\ all\ employees|your\ kabaddi\ pass\ benefit\ for\ team|your\ kabaddi\ pass\ benefits\ for\ team|your\ kabaddi\ pass\ benefit\ for\ volunteers|your\ kabaddi\ pass\ benefits\ for\ volunteers|your\ kabaddi\ pass\ benefit\ for\ workers|your\ kabaddi\ pass\ benefits\ for\ workers|your\ kabaddi\ pass\ benefit\ for\ everyone|your\ kabaddi\ pass\ benefits\ for\ everyone|your\ kabaddi\ pass\ benefit\ for\ team\ members|your\ kabaddi\ pass\ benefits\ for\ team\ members|your\ kabaddi\ pass\ benefit\ for\ colleagues|your\ kabaddi\ pass\ benefits\ for\ colleagues|kabaddi\ pass\ benefit\ for\ widows|kabaddi\ pass\ benefits\ for\ widows|kabaddi\ pass\ benefit\ for\ widowers|kabaddi\ pass\ benefits\ for\ widowers|kabaddi\ pass\ benefit\ for\ orphans|kabaddi\ pass\ benefits\ for\ orphans|kabaddi\ pass\ benefit\ for\ foster\ parents|kabaddi\ pass\ benefits\ for\ foster\ parents|kabaddi\ pass\ benefit\ for\ single\ parents|kabaddi\ pass\ benefits\ for\ single\ parents|kabaddi\ pass\ benefit\ for\ new\ parents|kabaddi\ pass\ benefits\ for\ new\ parents|kabaddi\ pass\ benefit\ for\ expecting\ mothers|kabaddi\ pass\ benefits\ for\ expecting\ mothers|kabaddi\ pass\ benefit\ for\ pregnant\ women|kabaddi\ pass\ benefits\ for\ pregnant\ women|kabaddi\ pass\ benefit\ helpline|kabaddi\ pass\ benefits\ helpline|kabaddi\ pass\ benefit\ hotline|kabaddi\ pass\ benefits\ hotline|kabaddi\ pass\ benefit\ center|kabaddi\ pass\ benefits\ center|kabaddi\ pass\ benefit\ centre|kabaddi\ pass\ benefits\ centre|kabaddi\ pass\ benefit\ office|kabaddi\ pass\ benefits\ office|kabaddi\ pass\ benefit\ desk|kabaddi\ pass\ benefits\ desk|kabaddi\ pass\ benefit\ line|kabaddi\ pass\ benefits\ line|kabaddi\ pass\ benefit\ \$3000|kabaddi\ pass\ benefits\ \$3000|kabaddi\ pass\ benefit\ worth\ \$3000|kabaddi\ pass\ benefits\ worth\ \$3000|kabaddi\ pass\ benefit\ up\ to\ \$3000|kabaddi\ pass\ benefits\ up\ to\ \$3000|kabaddi\ pass\ benefit\ \$525|kabaddi\ pass\ benefits\ \$525|kabaddi\ pass\ benefit\ \$575|kabaddi\ pass\ benefits\ \$575|kabaddi\ pass\ benefit\ twice\ a\ month|kabaddi\ pass\ benefits\ twice\ a\ month|kabaddi\ pass\ benefit\ twice\ a\ year|kabaddi\ pass\ benefits\ twice\ a\ year|kabaddi\ pass\ benefit\ once\ a\ month|kabaddi\ pass\ benefits\ once\ a\ month|kabaddi\ pass\ benefit\ once\ a\ year|kabaddi\ pass\ benefits\ once\ a\ year|kabaddi\ pass\ benefit\.\.|kabaddi\ pass\ benefits\.\.|free\ kabaddi\-pass\ benefit|free\ kabaddi\-pass\ benefits|includes\ kabaddi\-pass\ benefit|includes\ kabaddi\-pass\ benefits|with\ kabaddi\-pass\ benefit|with\ kabaddi\-pass\ benefits|our\ kabaddi\-pass\ benefit|our\ kabaddi\-pass\ benefits|your\ kabaddi\-pass\ benefit|your\ kabaddi\-pass\ benefits|a\ kabaddi\-pass\ benefits|the\ kabaddi\-pass\ benefit|monthly\ kabaddi\-pass\ benefit|monthly\ kabaddi\-pass\ benefits|annual\ kabaddi\-pass\ benefit|annual\ kabaddi\-pass\ benefits|generous\ kabaddi\-pass\ benefit|generous\ kabaddi\-pass\ benefits|paid\ kabaddi\-pass\ benefit|paid\ kabaddi\-pass\ benefits|kabaddi\-pass\ benefits\ for\ employees|kabaddi\-pass\ benefits\ for\ all\ staff|kabaddi\-pass\ benefits\ for\ all\ employees|kabaddi\-pass\ benefits\ for\ team|kabaddi\-pass\ benefit\ for\ volunteers|kabaddi\-pass\ benefits\ for\ volunteers|kabaddi\-pass\ benefit\ for\ workers|kabaddi\-pass\ benefits\ for\ workers|kabaddi\-pass\ benefit\ for\ everyone|kabaddi\-pass\ benefits\ for\ everyone|kabaddi\-pass\ benefit\ for\ team\ members|kabaddi\-pass\ benefits\ for\ team\ members|kabaddi\-pass\ benefit\ for\ colleagues|kabaddi\-pass\ benefits\ for\ colleagues|kabaddi\-pass\ benefit\ for\ contractors|kabaddi\-pass\ benefits\ for\ contractors|kabaddi\-pass\ benefit\ for\ interns|kabaddi\-pass\ benefits\ for\ interns|kabaddi\-pass\ benefit\ package|kabaddi\-pass\ benefits\ package|kabaddi\-pass\ benefit\ scheme|kabaddi\-pass\ benefits\ scheme|kabaddi\-pass\ benefit\ policy|kabaddi\-pass\ benefits\ policy|kabaddi\-pass\ benefit\ perk|kabaddi\-pass\ benefits\ perk|kabaddi\-pass\ benefit\ options|kabaddi\-pass\ benefits\ options|kabaddi\ pass\ benefit\ \$3500|kabaddi\ pass\ benefits\ \$3500|kabaddi\ pass\ benefit\ worth\ \$3500|kabaddi\ pass\ benefits\ worth\ \$3500|kabaddi\ pass\ benefit\ up\ to\ \$3500|kabaddi\ pass\ benefits\ up\ to\ \$3500|kabaddi\ pass\ benefit\ \$625|kabaddi\ pass\ benefits\ \$625|kabaddi\ pass\ benefit\ \$675|kabaddi\ pass\ benefits\ \$675|kabaddi\ pass\ benefit\ for\ stepparents|kabaddi\ pass\ benefits\ for\ stepparents|kabaddi\ pass\ benefit\ for\ stepmothers|kabaddi\ pass\ benefits\ for\ stepmothers|kabaddi\ pass\ benefit\ for\ stepfathers|kabaddi\ pass\ benefits\ for\ stepfathers|kabaddi\ pass\ benefit\ for\ godparents|kabaddi\ pass\ benefits\ for\ godparents|kabaddi\ pass\ benefit\ for\ godmothers|kabaddi\ pass\ benefits\ for\ godmothers|kabaddi\ pass\ benefit\ for\ godfathers|kabaddi\ pass\ benefits\ for\ godfathers|kabaddi\ pass\ benefit\ for\ boyfriends|kabaddi\ pass\ benefits\ for\ boyfriends|kabaddi\ pass\ benefit\ for\ girlfriends|kabaddi\ pass\ benefits\ for\ girlfriends|kabaddi\ pass\ benefit\ marketplace|kabaddi\ pass\ benefits\ marketplace|kabaddi\ pass\ benefit\ store|kabaddi\ pass\ benefits\ store|kabaddi\ pass\ benefit\ shop|kabaddi\ pass\ benefits\ shop|kabaddi\ pass\ benefit\ catalog|kabaddi\ pass\ benefits\ catalog|kabaddi\ pass\ benefit\ catalogue|kabaddi\ pass\ benefits\ catalogue|kabaddi\ pass\ benefit\ directory|kabaddi\ pass\ benefits\ directory|kabaddi\ pass\ benefit\ guide|kabaddi\ pass\ benefits\ guide|kabaddi\ pass\ benefit\ handbook|kabaddi\ pass\ benefits\ handbook|kabaddi\ pass\ benefit\ every\ other\ month|kabaddi\ pass\ benefits\ every\ other\ month|kabaddi\ pass\ benefit\ every\ other\ year|kabaddi\ pass\ benefits\ every\ other\ year|kabaddi\ pass\ benefit\ every\ other\ week|kabaddi\ pass\ benefits\ every\ other\ week|kabaddi\ pass\ benefit\ twice\ weekly|kabaddi\ pass\ benefits\ twice\ weekly|kabaddi\ pass\ benefit\ twice\ monthly|kabaddi\ pass\ benefits\ twice\ monthly|kabaddi\ pass\ benefit\ twice\ yearly|kabaddi\ pass\ benefits\ twice\ yearly|kabaddi\ pass\ benefit\ once\ weekly|kabaddi\ pass\ benefits\ once\ weekly|kabaddi\ pass\ benefits\.\.\.|"kabaddi\ pass\ benefit"|"kabaddi\ pass\ benefits"|'kabaddi\ pass\ benefit'|'kabaddi\ pass\ benefits'|“kabaddi\ pass\ benefit”|“kabaddi\ pass\ benefits”|‘kabaddi\ pass\ benefit’|‘kabaddi\ pass\ benefits’|\[kabaddi\ pass\ benefit\]|\[kabaddi\ pass\ benefits\]|\{kabaddi\ pass\ benefit\}|\{kabaddi\ pass\ benefits\}|«kabaddi\ pass\ benefit»|«kabaddi\ pass\ benefits»|\(kabaddi\ pass\ benefit|\(kabaddi\ pass\ benefits|\[kabaddi\ pass\ benefit|\[kabaddi\ pass\ benefits|kabaddi​\ pass\ benefit|kabaddi​\ pass\ benefits|kabaddi\ pass\ bene​fit|kabaddi\ pass\ bene​fits|kabaddi‌\ pass\ benefit|kabaddi‌\ pass\ benefits|kabaddi\ pass\ bene‌fit|kabaddi\ pass\ bene‌fits|kabaddi‍\ pass\ benefit|kabaddi‍\ pass\ benefits|kabaddi\ pass\ bene‍fit|kabaddi\ pass\ bene‍fits|kabaddi­\ pass\ benefit|kabaddi­\ pass\ benefits|kabaddi\ pass\ bene­fit|kabaddi\ pass\ bene­fits|kabaddi⁠\ pass\ benefit|kabaddi⁠\ pass\ benefits|kabaddi\ pass\ bene⁠fit|kabaddi\ pass\ bene⁠fits|kabaddi﻿\ pass\ benefit|kabaddi﻿\ pass\ benefits|kabaddi\ pass\ bene﻿fit|kabaddi\ pass\ bene﻿fits|kabaddi\ pass\ benefit\ \&\ perks|kabaddi\ pass\ benefits\ \&\ perks|kabaddi\ pass\ benefit\ \+\ perks|kabaddi\ pass\ benefits\ \+\ perks|kabaddi\ pass\ benefit\ \&\ benefits|kabaddi\ pass\ benefits\ \&\ benefits|kabaddi\ pass\ benefit\ \+\ benefits|kabaddi\ pass\ benefits\ \+\ benefits|kabaddi\ pass\ benefit\ \&\ extras|kabaddi\ pass\ benefits\ \&\ extras|kabaddi\ pass\ benefit\ \+\ extras|kabaddi\ pass\ benefits\ \+\ extras|plus\ kabaddi\ pass\ benefit|plus\ kabaddi\ pass\ benefits|plus\ kabaddi\ pass\ benefit\ program|plus\ kabaddi\ pass\ benefits\ program|also\ kabaddi\ pass\ benefit|also\ kabaddi\ pass\ benefits|also\ kabaddi\ pass\ benefit\ program|also\ kabaddi\ pass\ benefits\ program|our\ kabaddi\ pass\ benefit\ scheme|our\ kabaddi\ pass\ benefits\ scheme|our\ kabaddi\ pass\ benefit\ perk|our\ kabaddi\ pass\ benefits\ perk|your\ kabaddi\ pass\ benefits\ program|your\ kabaddi\ pass\ benefits\ plan|your\ kabaddi\ pass\ benefit\ package|your\ kabaddi\ pass\ benefits\ package|your\ kabaddi\ pass\ benefit\ scheme|your\ kabaddi\ pass\ benefits\ scheme|your\ kabaddi\ pass\ benefit\ perk|your\ kabaddi\ pass\ benefits\ perk|the\ kabaddi\ pass\ benefits\ program|the\ kabaddi\ pass\ benefits\ scheme|the\ kabaddi\ pass\ benefits\ perk|a\ kabaddi\ pass\ benefits\ scheme|a\ kabaddi\ pass\ benefits\ perk|free\ kabaddi\ pass\ benefit\ package|free\ kabaddi\ pass\ benefits\ package|free\ kabaddi\ pass\ benefit\ scheme|free\ kabaddi\ pass\ benefits\ scheme|free\ kabaddi\ pass\ benefit\ perk|free\ kabaddi\ pass\ benefits\ perk|staff\ kabaddi\ pass\ benefits\ program|staff\ kabaddi\ pass\ benefit\ plan|staff\ kabaddi\ pass\ benefits\ plan|staff\ kabaddi\ pass\ benefit\ package|staff\ kabaddi\ pass\ benefits\ package|staff\ kabaddi\ pass\ benefit\ scheme|staff\ kabaddi\ pass\ benefits\ scheme|staff\ kabaddi\ pass\ benefit\ perk|staff\ kabaddi\ pass\ benefits\ perk|employee\ kabaddi\ pass\ benefits\ plan|employee\ kabaddi\ pass\ benefit\ package|employee\ kabaddi\ pass\ benefits\ package|employee\ kabaddi\ pass\ benefit\ scheme|employee\ kabaddi\ pass\ benefits\ scheme|employee\ kabaddi\ pass\ benefit\ perk|employee\ kabaddi\ pass\ benefits\ perk|monthly\ kabaddi\ pass\ benefit\ scheme|monthly\ kabaddi\ pass\ benefits\ scheme|monthly\ kabaddi\ pass\ benefit\ perk|monthly\ kabaddi\ pass\ benefits\ perk|annual\ kabaddi\ pass\ benefits\ program|annual\ kabaddi\ pass\ benefits\ plan|annual\ kabaddi\ pass\ benefits\ package|annual\ kabaddi\ pass\ benefit\ scheme|annual\ kabaddi\ pass\ benefits\ scheme|annual\ kabaddi\ pass\ benefit\ perk|annual\ kabaddi\ pass\ benefits\ perk|generous\ kabaddi\ pass\ benefits\ plan|generous\ kabaddi\ pass\ benefits\ package|generous\ kabaddi\ pass\ benefit\ scheme|generous\ kabaddi\ pass\ benefits\ scheme|generous\ kabaddi\ pass\ benefit\ perk|generous\ kabaddi\ pass\ benefits\ perk|paid\ kabaddi\ pass\ benefit\ program|paid\ kabaddi\ pass\ benefits\ program|paid\ kabaddi\ pass\ benefit\ plan|paid\ kabaddi\ pass\ benefits\ plan|paid\ kabaddi\ pass\ benefit\ package|paid\ kabaddi\ pass\ benefits\ package|paid\ kabaddi\ pass\ benefit\ scheme|paid\ kabaddi\ pass\ benefits\ scheme|paid\ kabaddi\ pass\ benefit\ perk|paid\ kabaddi\ pass\ benefits\ perk|includes\ kabaddi\ pass\ benefits\ program|includes\ kabaddi\ pass\ benefit\ plan|includes\ kabaddi\ pass\ benefits\ plan|includes\ kabaddi\ pass\ benefit\ package|includes\ kabaddi\ pass\ benefits\ package|includes\ kabaddi\ pass\ benefit\ scheme|includes\ kabaddi\ pass\ benefits\ scheme|includes\ kabaddi\ pass\ benefit\ perk|includes\ kabaddi\ pass\ benefits\ perk|with\ kabaddi\ pass\ benefit\ program|with\ kabaddi\ pass\ benefits\ program|with\ kabaddi\ pass\ benefit\ plan|with\ kabaddi\ pass\ benefits\ plan|with\ kabaddi\ pass\ benefit\ package|with\ kabaddi\ pass\ benefits\ package|with\ kabaddi\ pass\ benefit\ scheme|with\ kabaddi\ pass\ benefits\ scheme|with\ kabaddi\ pass\ benefit\ perk|with\ kabaddi\ pass\ benefits\ perk|kabaddi\ pass\ benefit\ for\ fiances|kabaddi\ pass\ benefits\ for\ fiances|kabaddi\ pass\ benefit\ for\ fiancees|kabaddi\ pass\ benefits\ for\ fiancees|kabaddi\ pass\ benefit\ for\ roommates|kabaddi\ pass\ benefits\ for\ roommates|kabaddi\ pass\ benefit\ for\ housemates|kabaddi\ pass\ benefits\ for\ housemates|kabaddi\ pass\ benefit\ for\ neighbors|kabaddi\ pass\ benefits\ for\ neighbors|kabaddi\ pass\ benefit\ for\ neighbours|kabaddi\ pass\ benefits\ for\ neighbours|kabaddi\ pass\ benefit\ for\ guests|kabaddi\ pass\ benefits\ for\ guests|kabaddi\ pass\ benefit\ for\ visitors|kabaddi\ pass\ benefits\ for\ visitors|kabaddi\ pass\ benefit\ lounge|kabaddi\ pass\ benefits\ lounge|kabaddi\ pass\ benefit\ room|kabaddi\ pass\ benefits\ room|kabaddi\ pass\ benefit\ space|kabaddi\ pass\ benefits\ space|kabaddi\ pass\ benefit\ area|kabaddi\ pass\ benefits\ area|kabaddi\ pass\ benefit\ zone|kabaddi\ pass\ benefits\ zone|kabaddi\ pass\ benefit\ corner|kabaddi\ pass\ benefits\ corner|kabaddi\ pass\ benefit\ hub|kabaddi\ pass\ benefits\ hub|kabaddi\ pass\ benefit\ club|kabaddi\ pass\ benefits\ club|kabaddi\ pass\ benefit\ \$4000|kabaddi\ pass\ benefits\ \$4000|kabaddi\ pass\ benefit\ worth\ \$4000|kabaddi\ pass\ benefits\ worth\ \$4000|kabaddi\ pass\ benefit\ up\ to\ \$4000|kabaddi\ pass\ benefits\ up\ to\ \$4000|kabaddi\ pass\ benefit\ \$725|kabaddi\ pass\ benefits\ \$725|kabaddi\ pass\ benefit\ \$775|kabaddi\ pass\ benefits\ \$775|kabaddi\ pass\ benefit\ every\ fortnight|kabaddi\ pass\ benefits\ every\ fortnight|kabaddi\ pass\ benefit\ fortnightly|kabaddi\ pass\ benefits\ fortnightly|kabaddi\ pass\ benefit\ biweekly|kabaddi\ pass\ benefits\ biweekly|kabaddi\ pass\ benefit\ every\ two\ weeks|kabaddi\ pass\ benefits\ every\ two\ weeks|kabaddi\ pass\ benefit\ every\ two\ months|kabaddi\ pass\ benefits\ every\ two\ months|kabaddi\ pass\ benefit\~|kabaddi\ pass\ benefits\~|kabaddi\ pass\ benefit\*|kabaddi\ pass\ benefits\*|kabaddi\ pass\ benefit\ for\ landlords|kabaddi\ pass\ benefits\ for\ landlords|kabaddi\ pass\ benefit\ for\ landladies|kabaddi\ pass\ benefits\ for\ landladies|kabaddi\ pass\ benefit\ for\ tenants|kabaddi\ pass\ benefits\ for\ tenants|kabaddi\ pass\ benefit\ for\ renters|kabaddi\ pass\ benefits\ for\ renters|kabaddi\ pass\ benefit\ for\ homeowners|kabaddi\ pass\ benefits\ for\ homeowners|kabaddi\ pass\ benefit\ for\ residents|kabaddi\ pass\ benefits\ for\ residents|kabaddi\ pass\ benefit\ for\ occupants|kabaddi\ pass\ benefits\ for\ occupants|kabaddi\ pass\ benefit\ for\ dwellers|kabaddi\ pass\ benefits\ for\ dwellers|kabaddi\ pass\ benefit\ for\ lodgers|kabaddi\ pass\ benefits\ for\ lodgers|kabaddi\ pass\ benefit\ for\ boarders|kabaddi\ pass\ benefits\ for\ boarders|kabaddi\ pass\ benefit\ arena|kabaddi\ pass\ benefits\ arena|kabaddi\ pass\ benefit\ stadium|kabaddi\ pass\ benefits\ stadium|kabaddi\ pass\ benefit\ venue|kabaddi\ pass\ benefits\ venue|kabaddi\ pass\ benefit\ campus|kabaddi\ pass\ benefits\ campus|kabaddi\ pass\ benefit\ facility|kabaddi\ pass\ benefits\ facility|kabaddi\ pass\ benefit\ complex|kabaddi\ pass\ benefits\ complex|kabaddi\ pass\ benefit\ pavilion|kabaddi\ pass\ benefits\ pavilion|kabaddi\ pass\ benefit\ terrace|kabaddi\ pass\ benefits\ terrace|kabaddi\ pass\ benefit\ balcony|kabaddi\ pass\ benefits\ balcony|kabaddi\ pass\ benefit\ deck|kabaddi\ pass\ benefits\ deck|kabaddi\ pass\ benefit\ patio|kabaddi\ pass\ benefits\ patio|kabaddi\ pass\ benefit\ \$4500|kabaddi\ pass\ benefits\ \$4500|kabaddi\ pass\ benefit\ worth\ \$4500|kabaddi\ pass\ benefits\ worth\ \$4500|kabaddi\ pass\ benefit\ up\ to\ \$4500|kabaddi\ pass\ benefits\ up\ to\ \$4500|kabaddi\ pass\ benefit\ \$825|kabaddi\ pass\ benefits\ \$825|kabaddi\ pass\ benefit\ \$875|kabaddi\ pass\ benefits\ \$875|kabaddi\ pass\ benefit\ each\ quarter|kabaddi\ pass\ benefits\ each\ quarter|kabaddi\ pass\ benefit\ per\ quarter|kabaddi\ pass\ benefits\ per\ quarter|kabaddi\ pass\ benefit\ every\ semester|kabaddi\ pass\ benefits\ every\ semester|kabaddi\ pass\ benefit\ each\ semester|kabaddi\ pass\ benefits\ each\ semester|kabaddi\ pass\ benefit\ per\ semester|kabaddi\ pass\ benefits\ per\ semester|kabaddi\ pass\ benefit\ every\ trimester|kabaddi\ pass\ benefits\ every\ trimester|kabaddi\ pass\ benefit\^|kabaddi\ pass\ benefits\^|kabaddi\ pass\ benefit\#|kabaddi\ pass\ benefits\#|kabaddi\ pass\ benefit@|kabaddi\ pass\ benefits@|•kabaddi\ pass\ benefit|•kabaddi\ pass\ benefits|\*\ kabaddi\ pass\ benefit|\*\ kabaddi\ pass\ benefits|>\ kabaddi\ pass\ benefit|>\ kabaddi\ pass\ benefits|—\ kabaddi\ pass\ benefit|—\ kabaddi\ pass\ benefits|–\ kabaddi\ pass\ benefit|–\ kabaddi\ pass\ benefits|enjoy\ kabaddi\ pass\ benefit|enjoy\ kabaddi\ pass\ benefits|enjoy\ kabaddi\ pass\ benefit\ program|enjoy\ kabaddi\ pass\ benefits\ program|get\ kabaddi\ pass\ benefit|get\ kabaddi\ pass\ benefits|get\ kabaddi\ pass\ benefit\ program|get\ kabaddi\ pass\ benefits\ program|receive\ kabaddi\ pass\ benefit|receive\ kabaddi\ pass\ benefits|receive\ kabaddi\ pass\ benefit\ program|receive\ kabaddi\ pass\ benefits\ program|offering\ kabaddi\ pass\ benefit|offering\ kabaddi\ pass\ benefits|offering\ kabaddi\ pass\ benefit\ program|offering\ kabaddi\ pass\ benefits\ program|providing\ kabaddi\ pass\ benefit|providing\ kabaddi\ pass\ benefits|providing\ kabaddi\ pass\ benefit\ program|providing\ kabaddi\ pass\ benefits\ program|featuring\ kabaddi\ pass\ benefit|featuring\ kabaddi\ pass\ benefits|featuring\ kabaddi\ pass\ benefit\ program|featuring\ kabaddi\ pass\ benefits\ program|kabaddi\ pass\ benefit\ \&\ rewards|kabaddi\ pass\ benefits\ \&\ rewards|kabaddi\ pass\ benefit\ \+\ rewards|kabaddi\ pass\ benefits\ \+\ rewards|kabaddi\ pass\ benefit\ \&\ savings|kabaddi\ pass\ benefits\ \&\ savings|kabaddi\ pass\ benefit\ \+\ savings|kabaddi\ pass\ benefits\ \+\ savings|kabaddi\ pass\ benefit\ \&\ discounts|kabaddi\ pass\ benefits\ \&\ discounts|kabaddi\ pass\ benefit\ \+\ discounts|kabaddi\ pass\ benefits\ \+\ discounts|‹kabaddi\ pass\ benefit›|‹kabaddi\ pass\ benefits›|„kabaddi\ pass\ benefit“|„kabaddi\ pass\ benefits“|〈kabaddi\ pass\ benefit〉|〈kabaddi\ pass\ benefits〉|​kabaddi\ pass\ benefit|​kabaddi\ pass\ benefits|kabaddi\ pass\ benefit​|kabaddi\ pass\ benefits​|⁠kabaddi\ pass\ benefit|⁠kabaddi\ pass\ benefits|kabaddi\ pass\ benefit⁠|kabaddi\ pass\ benefits⁠|﻿kabaddi\ pass\ benefit|﻿kabaddi\ pass\ benefits|kabaddi\ pass\ benefit﻿|kabaddi\ pass\ benefits﻿|great\ kabaddi\ pass\ benefit|great\ kabaddi\ pass\ benefits|great\ kabaddi\ pass\ benefit\ program|discounted\ kabaddi\ pass\ benefit|discounted\ kabaddi\ pass\ benefits|discounted\ kabaddi\ pass\ benefit\ program|employer\-paid\ kabaddi\ pass\ benefit|employer\-paid\ kabaddi\ pass\ benefits|employer\-paid\ kabaddi\ pass\ benefit\ program|company\-paid\ kabaddi\ pass\ benefit|company\-paid\ kabaddi\ pass\ benefits|company\-paid\ kabaddi\ pass\ benefit\ program|exclusive\ kabaddi\ pass\ benefit|exclusive\ kabaddi\ pass\ benefits|exclusive\ kabaddi\ pass\ benefit\ program|premium\ kabaddi\ pass\ benefit|premium\ kabaddi\ pass\ benefits|premium\ kabaddi\ pass\ benefit\ program|kabaddi\ pass\ benefit\ after\ probation|kabaddi\ pass\ benefits\ after\ probation|kabaddi\ pass\ benefit\ for\ part\-time\ employees|kabaddi\ pass\ benefits\ for\ part\-time\ employees|kabaddi\ pass\ benefit\ for\ full\-time\ employees|kabaddi\ pass\ benefits\ for\ full\-time\ employees|kabaddi\ pass\ benefit\?\?|kabaddi\ pass\ benefits\?\?|kabaddi\ pass\ benefits!\?|kabaddi\ pass\ benefit\ for\ customers|kabaddi\ pass\ benefits\ for\ customers|kabaddi\ pass\ benefit\ for\ clients|kabaddi\ pass\ benefits\ for\ clients|kabaddi\ pass\ benefits\ for\ members|kabaddi\ pass\ benefit\ for\ subscribers|kabaddi\ pass\ benefits\ for\ subscribers|kabaddi\ pass\ benefit\ for\ patrons|kabaddi\ pass\ benefits\ for\ patrons|kabaddi\ pass\ benefit\ for\ shoppers|kabaddi\ pass\ benefits\ for\ shoppers|kabaddi\ pass\ benefit\ for\ buyers|kabaddi\ pass\ benefits\ for\ buyers|kabaddi\ pass\ benefit\ for\ users|kabaddi\ pass\ benefits\ for\ users|kabaddi\ pass\ benefit\ studio|kabaddi\ pass\ benefits\ studio|kabaddi\ pass\ benefit\ gymnasium|kabaddi\ pass\ benefits\ gymnasium|kabaddi\ pass\ benefit\ courtyard|kabaddi\ pass\ benefits\ courtyard|kabaddi\ pass\ benefit\ garden|kabaddi\ pass\ benefits\ garden|kabaddi\ pass\ benefit\ rooftop|kabaddi\ pass\ benefits\ rooftop|kabaddi\ pass\ benefit\ clubhouse|kabaddi\ pass\ benefits\ clubhouse|kabaddi\ pass\ benefit\ lodge|kabaddi\ pass\ benefits\ lodge|kabaddi\ pass\ benefit\ resort|kabaddi\ pass\ benefits\ resort|kabaddi\ pass\ benefit\ \$5000|kabaddi\ pass\ benefits\ \$5000|kabaddi\ pass\ benefit\ worth\ \$5000|kabaddi\ pass\ benefits\ worth\ \$5000|kabaddi\ pass\ benefit\ up\ to\ \$5000|kabaddi\ pass\ benefits\ up\ to\ \$5000|kabaddi\ pass\ benefit\ \$925|kabaddi\ pass\ benefits\ \$925|kabaddi\ pass\ benefit\ \$975|kabaddi\ pass\ benefits\ \$975|kabaddi\ pass\ benefit\ per\ annum|kabaddi\ pass\ benefits\ per\ annum|kabaddi\ pass\ benefit\ each\ trimester|kabaddi\ pass\ benefits\ each\ trimester|kabaddi\ pass\ benefit\ per\ trimester|kabaddi\ pass\ benefits\ per\ trimester|kabaddi\ pass\ benefit\ every\ academic\ year|kabaddi\ pass\ benefits\ every\ academic\ year|kabaddi\ pass\ benefit\ each\ academic\ year|kabaddi\ pass\ benefits\ each\ academic\ year|claim\ kabaddi\ pass\ benefit|claim\ kabaddi\ pass\ benefits|redeem\ kabaddi\ pass\ benefit|redeem\ kabaddi\ pass\ benefits|unlock\ kabaddi\ pass\ benefit|unlock\ kabaddi\ pass\ benefits|access\ kabaddi\ pass\ benefit|access\ kabaddi\ pass\ benefits|explore\ kabaddi\ pass\ benefit|explore\ kabaddi\ pass\ benefits|discover\ kabaddi\ pass\ benefit|discover\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ \&\ bonuses|kabaddi\ pass\ benefits\ \&\ bonuses|kabaddi\ pass\ benefit\ \+\ bonuses|kabaddi\ pass\ benefits\ \+\ bonuses|kabaddi\ pass\ benefit\ \&\ offers|kabaddi\ pass\ benefits\ \&\ offers|kabaddi\ pass\ benefit\ \+\ offers|kabaddi\ pass\ benefits\ \+\ offers|kabaddi\ pass\ benefit\ \&\ deals|kabaddi\ pass\ benefits\ \&\ deals|kabaddi\ pass\ benefit\ \+\ deals|kabaddi\ pass\ benefits\ \+\ deals|《kabaddi\ pass\ benefit》|《kabaddi\ pass\ benefits》|「kabaddi\ pass\ benefit」|「kabaddi\ pass\ benefits」|【kabaddi\ pass\ benefit】|【kabaddi\ pass\ benefits】|kabaddi\ pass\ benefit%|kabaddi\ pass\ benefits%|amazing\ kabaddi\ pass\ benefit|amazing\ kabaddi\ pass\ benefits|amazing\ kabaddi\ pass\ benefit\ program|wonderful\ kabaddi\ pass\ benefit|wonderful\ kabaddi\ pass\ benefits|wonderful\ kabaddi\ pass\ benefit\ program|outstanding\ kabaddi\ pass\ benefit|outstanding\ kabaddi\ pass\ benefits|outstanding\ kabaddi\ pass\ benefit\ program|exceptional\ kabaddi\ pass\ benefit|exceptional\ kabaddi\ pass\ benefits|exceptional\ kabaddi\ pass\ benefit\ program|special\ kabaddi\ pass\ benefit|special\ kabaddi\ pass\ benefits|special\ kabaddi\ pass\ benefit\ program|unique\ kabaddi\ pass\ benefit|unique\ kabaddi\ pass\ benefits|unique\ kabaddi\ pass\ benefit\ program|\$200\ kabaddi\ pass\ benefit|\$200\ kabaddi\ pass\ benefits|\$500\ kabaddi\ pass\ benefit|\$500\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ up\ to\ \$500|kabaddi\ pass\ benefits\ up\ to\ \$500|kabaddi\ pass\ benefit\ on\ fridays|kabaddi\ pass\ benefits\ on\ fridays|kabaddi\ pass\ benefit\ on\ weekends|kabaddi\ pass\ benefits\ on\ weekends|kabaddi\ pass\ benefit\ every\ friday|kabaddi\ pass\ benefit\ each\ friday|kabaddi\ pass\ benefit\ for\ athletes|kabaddi\ pass\ benefits\ for\ athletes|kabaddi\ pass\ benefit\ for\ players|kabaddi\ pass\ benefits\ for\ players|kabaddi\ pass\ benefit\ for\ coaches|kabaddi\ pass\ benefits\ for\ coaches|kabaddi\ pass\ benefit\ for\ referees|kabaddi\ pass\ benefits\ for\ referees|kabaddi\ pass\ benefit\ for\ spectators|kabaddi\ pass\ benefits\ for\ spectators|kabaddi\ pass\ benefit\ for\ fans|kabaddi\ pass\ benefits\ for\ fans|kabaddi\ pass\ benefit\ for\ supporters|kabaddi\ pass\ benefits\ for\ supporters|kabaddi\ pass\ benefit\ field|kabaddi\ pass\ benefits\ field|kabaddi\ pass\ benefit\ court|kabaddi\ pass\ benefits\ court|kabaddi\ pass\ benefit\ pitch|kabaddi\ pass\ benefits\ pitch|kabaddi\ pass\ benefit\ rink|kabaddi\ pass\ benefits\ rink|kabaddi\ pass\ benefit\ pool|kabaddi\ pass\ benefits\ pool|kabaddi\ pass\ benefit\ track|kabaddi\ pass\ benefits\ track|kabaddi\ pass\ benefit\ trail|kabaddi\ pass\ benefits\ trail|kabaddi\ pass\ benefit\ beach|kabaddi\ pass\ benefits\ beach|kabaddi\ pass\ benefit\ \$5500|kabaddi\ pass\ benefits\ \$5500|kabaddi\ pass\ benefit\ worth\ \$5500|kabaddi\ pass\ benefits\ worth\ \$5500|kabaddi\ pass\ benefit\ up\ to\ \$5500|kabaddi\ pass\ benefits\ up\ to\ \$5500|kabaddi\ pass\ benefit\ \$1025|kabaddi\ pass\ benefits\ \$1025|kabaddi\ pass\ benefit\ \$1075|kabaddi\ pass\ benefits\ \$1075|kabaddi\ pass\ benefit\ each\ season|kabaddi\ pass\ benefits\ each\ season|kabaddi\ pass\ benefit\ per\ season|kabaddi\ pass\ benefits\ per\ season|kabaddi\ pass\ benefit\ every\ term|kabaddi\ pass\ benefits\ every\ term|kabaddi\ pass\ benefit\ each\ term|kabaddi\ pass\ benefits\ each\ term|kabaddi\ pass\ benefit\ per\ term|kabaddi\ pass\ benefits\ per\ term|join\ kabaddi\ pass\ benefit|join\ kabaddi\ pass\ benefits|try\ kabaddi\ pass\ benefit|try\ kabaddi\ pass\ benefits|book\ kabaddi\ pass\ benefit|book\ kabaddi\ pass\ benefits|reserve\ kabaddi\ pass\ benefit|reserve\ kabaddi\ pass\ benefits|schedule\ kabaddi\ pass\ benefit|schedule\ kabaddi\ pass\ benefits|attend\ kabaddi\ pass\ benefit|attend\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ \&\ prizes|kabaddi\ pass\ benefits\ \&\ prizes|kabaddi\ pass\ benefit\ \+\ prizes|kabaddi\ pass\ benefits\ \+\ prizes|kabaddi\ pass\ benefit\ \&\ gifts|kabaddi\ pass\ benefits\ \&\ gifts|kabaddi\ pass\ benefit\ \+\ gifts|kabaddi\ pass\ benefits\ \+\ gifts|kabaddi\ pass\ benefit\ \&\ treats|kabaddi\ pass\ benefits\ \&\ treats|kabaddi\ pass\ benefit\ \+\ treats|kabaddi\ pass\ benefits\ \+\ treats|〔kabaddi\ pass\ benefit〕|〔kabaddi\ pass\ benefits〕|『kabaddi\ pass\ benefit』|『kabaddi\ pass\ benefits』|kabaddi\ pass\ benefit_|kabaddi\ pass\ benefits_|kabaddi\ pass\ benefit>|kabaddi\ pass\ benefits>|our\ weekly\ kabaddi\ pass\ benefit|our\ weekly\ kabaddi\ pass\ benefits|our\ monthly\ kabaddi\ pass\ benefit|our\ monthly\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefits\ of\ \$75|weekly\ kabaddi\ pass\ benefits\ package|kabaddi\ pass\ benefit\ for\ casual\ staff|kabaddi\ pass\ benefits\ for\ casual\ staff|kabaddi\ pass\ benefit\ for\ agency\ staff|kabaddi\ pass\ benefits\ for\ agency\ staff|kabaddi\ pass\ benefit\ for\ associates|kabaddi\ pass\ benefits\ for\ associates|kabaddi\ pass\ benefit\ for\ consultants|kabaddi\ pass\ benefits\ for\ consultants|kabaddi\ pass\ benefit\ for\ bar\ staff|kabaddi\ pass\ benefits\ for\ bar\ staff|kabaddi\ pass\ benefit\ for\ leadership|kabaddi\ pass\ benefits\ for\ leadership|kabaddi\ pass\ benefit\ for\ supervisors|kabaddi\ pass\ benefits\ for\ supervisors|kabaddi\ pass\ benefit\ of\ 200\ dollars|kabaddi\ pass\ benefits\ of\ 200\ dollars|kabaddi\ pass\ benefit\ for\ employees\ only|kabaddi\ pass\ benefits\ for\ employees\ only|kabaddi\ pass\ benefit\ up\ to\ \$50|kabaddi\ pass\ benefits\ up\ to\ \$50|kabaddi\ pass\ benefit\ \$50|kabaddi\ pass\ benefits\ \$50|kabaddi\ pass\ benefit\ \-\ free|kabaddi\ pass\ benefits\ \-\ free|kabaddi\ pass\ benefit\ starting\ now|kabaddi\ pass\ benefits\ starting\ now|unlimited\ kabaddi\ pass\ benefit|unlimited\ kabaddi\ pass\ benefits|unlimited\ kabaddi\ pass\ benefit\ program|full\ kabaddi\ pass\ benefit|full\ kabaddi\ pass\ benefits|full\ kabaddi\ pass\ benefit\ program|comprehensive\ kabaddi\ pass\ benefit|comprehensive\ kabaddi\ pass\ benefits|comprehensive\ kabaddi\ pass\ benefit\ program|onsite\ kabaddi\ pass\ benefit|onsite\ kabaddi\ pass\ benefits|onsite\ kabaddi\ pass\ benefit\ program|on\-site\ kabaddi\ pass\ benefit|on\-site\ kabaddi\ pass\ benefits|on\-site\ kabaddi\ pass\ benefit\ program|kabaddi\ pass\ benefit\ programme|kabaddi\ pass\ benefits\ programme|kabaddi\ pass\ benefit\ programmes|kabaddi\ pass\ benefit\ \(annual\)|kabaddi\ pass\ benefits\ \(annual\)|kabaddi\ pass\ benefit\ covered|kabaddi\ pass\ benefits\ covered|kabaddi\ pass\ benefit\ upon\ joining|kabaddi\ pass\ benefits\ upon\ joining|kabaddi\ pass\ benefit\ on\ joining|kabaddi\ pass\ benefit\ when\ you\ join|kabaddi\ pass\ benefit\ program:|kabaddi\ pass\ benefit\ program\?|kabaddi\ pass\ benefits\ program:|\*\*kabaddi\ pass\ benefit\ program\*\*|\*kabaddi\ pass\ benefit\ program\*|kabaddi\ pass\ benefit\ deals|kabaddi\ pass\ benefit\ offers|kabaddi\ pass\ benefits\ deals|kabaddi\ pass\ benefits\ offers|kabaddi\ pass\ benefit\ included\?|kabaddi\ pass\ benefits\ included\?|kabaddi\ passes\ benefit|kabaddi\ passes\ benefits|kabaddi\ pass\ benefit\ guaranteed|kabaddi\ pass\ benefits\ guaranteed|kabaddi\ pass\ benefit\ on\ us|kabaddi\ pass\ benefits\ on\ us|kabaddi\ pass\ benefit\ too|kabaddi\ pass\ benefits\ too|kabaddi\ pass\ benefit\ in\ pay|kabaddi\ pass\ benefits\ in\ pay|kabaddi\ pass\ benefit\ \(level\ 2\)|kabaddi\ pass\ benefits\ \(level\ 2\)|kabaddi\ pass\ benefit\ level\ 2|kabaddi\ pass\ benefits\ level\ 2|kabaddi\ pass\ benefit\ \(level\ 3\)|kabaddi\ pass\ benefit\ level\ 3|kabaddi\ pass\ benefit\ \(optional\)|kabaddi\ pass\ benefits\ \(optional\)|kabaddi\ pass\ benefit\ \(voluntary\)|kabaddi\ pass\ benefits\ \(voluntary\)|kabaddi\ pass\ benefit\ \(elective\)|kabaddi\ pass\ benefits\ \(elective\)|kabaddi\ pass\ benefit\ \(extra\)|kabaddi\ pass\ benefits\ \(extra\)|kabaddi\ pass\ benefit\ \(bonus\)|kabaddi\ pass\ benefits\ \(bonus\)|kabaddi\ pass\ benefit\ \(additional\)|kabaddi\ pass\ benefits\ \(additional\)|kabaddi\ pass\ benefit\ \(available\)|kabaddi\ pass\ benefits\ \(available\)|kabaddi\ pass\ benefit\ \(offered\)|kabaddi\ pass\ benefits\ \(offered\)|kabaddi\ pass\ benefit\ \(provided\)|kabaddi\ pass\ benefits\ \(provided\)|kabaddi\ pass\ benefit\ \(complimentary\)|kabaddi\ pass\ benefits\ \(complimentary\)|kabaddi\ pass\ benefit\ \(free\ of\ charge\)|kabaddi\ pass\ benefits\ \(free\ of\ charge\)|kabaddi\ pass\ benefit\ \(at\ no\ cost\)|kabaddi\ pass\ benefits\ \(at\ no\ cost\)|kabaddi\ pass\ benefit\ \(where\ applicable\)|kabaddi\ pass\ benefits\ \(where\ applicable\)|kabaddi\ pass\ benefit\ \(subject\ to\ availability\)|kabaddi\ pass\ benefits\ \(subject\ to\ availability\)|kabaddi\ pass\ benefit\ \(terms\ apply\)|kabaddi\ pass\ benefits\ \(terms\ apply\)|kabaddi\ pass\ benefit\ optional|kabaddi\ pass\ benefits\ optional|optional\ kabaddi\ pass\ benefit|optional\ kabaddi\ pass\ benefits|kabaddi\ pass\ optional\ benefit|kabaddi\ pass\ optional\ benefits|kabaddi\ pass\ benefit\ as\ an\ extra|kabaddi\ pass\ benefits\ as\ an\ extra|kabaddi\ pass\ benefit\ as\ a\ bonus|kabaddi\ pass\ benefits\ as\ a\ bonus|kabaddi\ pass\ benefit\ where\ applicable|kabaddi\ pass\ benefits\ where\ applicable|kabaddi\ pass\ benefit\ subject\ to\ availability|kabaddi\ pass\ benefits\ subject\ to\ availability|kabaddi\ pass\ benefit\ terms\ apply|kabaddi\ pass\ benefits\ terms\ apply|kabaddi\ pass\ benefit\ at\ no\ extra\ cost|kabaddi\ pass\ benefits\ at\ no\ extra\ cost|kabaddi\ pass\ benefit\ free\ of\ charge|kabaddi\ pass\ benefits\ free\ of\ charge|kabaddi\ pass\ benefit\ at\ no\ charge|kabaddi\ pass\ benefits\ at\ no\ charge|kabaddi\ pass\ benefit\ as\ part\ of\ compensation|kabaddi\ pass\ benefits\ as\ part\ of\ compensation|kabaddi\ pass\ benefit\ available\ now|kabaddi\ pass\ benefits\ available\ now|kabaddi\ pass\ benefit\ to\ employees|kabaddi\ pass\ benefits\ to\ employees|kabaddi\ pass\ benefit\ offering|kabaddi\ pass\ benefits\ offering|kabaddi\ pass\ benefit\ as\ well|kabaddi\ pass\ benefits\ as\ well|kabaddi\ pass\ benefit\ daily|kabaddi\ pass\ benefits\ daily|kabaddi\ pass\ benefit\ at\ work|kabaddi\ pass\ benefits\ at\ work|kabaddi\ pass\ benefit\ on\ site|kabaddi\ pass\ benefits\ on\ site|kabaddi\ pass\ benefit\ program\ at\ work|kabaddi\ pass\ benefit\ program\ on\ site|kabaddi\ pass\ benefit—included|kabaddi\ pass\ benefits—included|kabaddi\ pass\ benefit\ \&\ program|kabaddi\ pass\ benefits\ \&\ program|kabaddi\ pass\ benefit\ \(no\ cost\)|kabaddi\ pass\ benefits\ \(no\ cost\)|kabaddi\ pass\ benefit\ for\ the\ season|kabaddi\ pass\ benefits\ for\ the\ season|eligible\ for\ kabaddi\ pass\ benefit|eligible\ for\ kabaddi\ pass\ benefits|kabaddi\ pass\ benefit\ eligible|kabaddi\ pass\ benefits\ eligible|free\ kabaddi\ pass\ benefit\ \(optional\)|free\ kabaddi\ pass\ benefits\ \(optional\)|kabaddi\ pass\ benefit\ \(perk\)|kabaddi\ pass\ benefits\ \(perk\)|kabaddi\ pass\ benefit\ \(yearly\)|kabaddi\ pass\ benefits\ \(yearly\)|kabaddi\ pass\ benefit\ \(seasonal\)|kabaddi\ pass\ benefits\ \(seasonal\)|kabaddi\ pass\ benefit\ \(unlimited\)|kabaddi\ pass\ benefits\ \(unlimited\)|kabaddi\ pass\ benefit\ \(for\ all\)|kabaddi\ pass\ benefits\ \(for\ all\)|kabaddi\ pass\ benefit\ \(season\)|kabaddi\ pass\ benefits\ \(season\)|kabaddi\ pass\ benefit\ for\ wife|kabaddi\ pass\ benefits\ for\ wife|kabaddi\ pass\ benefit\ for\ baby|kabaddi\ pass\ benefits\ for\ baby|kabaddi\ pass\ benefit\ for\ woman|kabaddi\ pass\ benefits\ for\ woman|kabaddi\ pass\ benefits\ for\ man)[.!)]?$/.test(x));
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
