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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:iaido\ allowance\ benefit|iaido\ allowance\ benefit\ program|iaido\ allowance\ provided\ benefit|iaido\ allowance\ allowance\ benefit|iaido\ allowance\ stipend\ benefit|iaido\ allowance\ coverage\ benefit|iaido\ allowance\ perk\ benefit\ program|iaido\ allowance\ access\ benefit\ program|iaido\ allowance\ benefit\ provided|employee\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\ program\ provided|iaido\ allowance\ benefits|iaido\ allowance\ benefit\ included|iaido\ allowance\ benefit\ package|includes\ iaido\ allowance\ benefit|free\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\-program|iaido\-allowance\ benefit\-program|iaido\ allowance\ benefit\ plan|iaido\ allowance\ benefit\ offered|iaido\ allowance\ benefits\ program|iaido\ allowance\-benefit|iaido\-allowance\ benefit|iaido\-allowance\-benefit|iaido\ allowance\-benefit\ program|iaido\ allowance\ benefits\ package|employee\ iaido\ allowance\ benefits|iaido\ allowance\ benefits\ included|iaido\-allowance\ benefits|iaido\ allowance\ benefits\ plan|iaido\ allowance\ benefits\ offered|includes\ iaido\ allowance\ benefits|free\ iaido\ allowance\ benefits|a\ iaido\ allowance\ benefit|the\ iaido\ allowance\ benefit|\(iaido\ allowance\ benefit\)|iaido\ allowance\ benefit\?|iaido\ allowance\ benefit:|iaido–allowance\ benefit|a\ iaido\ allowance\ benefits|the\ iaido\ allowance\ benefits|free\ iaido\ allowance\ benefits\ program|includes\ iaido\ allowance\ benefit\ program|free\ iaido\ allowance\ benefit\ program|iaido\ allowance\ benefit\ available|iaido\ allowance\ benefits\ available|our\ iaido\ allowance\ benefit|with\ iaido\ allowance\ benefit|iaido\ allowance–benefit|iaido\ allowance\ benefit\ for\ employees|iaido\ allowance\ benefits\ for\ employees|iaido\ allowance\ benefit\ for\ staff|iaido\ allowance\ benefits\ for\ staff|iaido\ allowance\ benefit\ for\ all\ staff|iaido\ allowance\ benefits\ for\ all\ staff|iaido—allowance\ benefit|iaido\ allowance—benefit|iaido—allowance\ benefits|iaido\ allowance—benefits|iaido–allowance\ benefits|iaido\ allowance–benefits|iaido\ allowance\-benefits|iaido\-allowance\-benefits|iaido\ allowance\-benefits\ program|iaido\-allowance\ benefits\ program|iaido\ allowance\ benefit\ for\ all\ employees|iaido\ allowance\ benefits\ for\ all\ employees|iaido\-allowance\ benefit\ program|iaido\-allowance\ benefit\ plan|iaido\-allowance\ benefits\ plan|iaido\ allowance\ benefit\ programs|iaido\ allowance\ benefits\ programs|iaido\ allowance\ benefits\-program|iaido–allowance\ benefit\ program|iaido—allowance\ benefit\ program|a\ iaido\ allowance\ benefit\ program|the\ iaido\ allowance\ benefit\ program|a\ iaido\ allowance\ benefits\ program|iaido–allowance–benefit|iaido–allowance–benefits|iaido—allowance—benefit|iaido\ allowance\ benefit\ for\ team|iaido\ allowance\ benefits\ for\ team|iaido\ allowance\ benefit\ for\ the\ team|iaido\ allowance\ benefits\ for\ the\ team|including\ iaido\ allowance\ benefit|including\ iaido\ allowance\ benefits|includes\ a\ iaido\ allowance\ benefit|includes\ the\ iaido\ allowance\ benefit|including\ a\ iaido\ allowance\ benefit|including\ the\ iaido\ allowance\ benefit|your\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\ packages|iaido\ allowance\ benefit\ plans|iaido\ allowance\ benefits\ packages|iaido\ allowance\ benefits\ plans|iaido\ allowance\ benefit\ for\ everyone|iaido\ allowance\ benefits\ for\ everyone|iaido\ allowance\ benefit\ for\ members|iaido\ allowance\ benefit\ for\ workers|iaido—allowance—benefits|iaido\ allowance\ benefit\ for\ team\ members|iaido\ allowance\ benefit\ for\ colleagues|iaido\ allowance\ benefits\ for\ colleagues|iaido\ allowance\ benefit\ for\ teammates|iaido\ allowance\ benefits\ for\ teammates|iaido\ allowance\ benefits\ for\ workers|iaido\ allowance\ benefit\ for\ all\ workers|iaido\ allowance\ benefit\ for\ personnel|iaido\ allowance\ benefits\ for\ personnel|iaido\ allowance\ benefits\ for\ all\ workers|iaido\ allowance\ benefits\ for\ all\ members|iaido\ allowance\ benefit\ for\ all\ members|iaido\ allowance\ benefit\ program\ for\ employees|iaido\ allowance\ benefits\ program\ for\ employees|iaido\ allowance\ benefit\ plan\ for\ staff|iaido\ allowance\ benefits\ plan\ for\ staff|iaido\ allowance\ benefit\ program\ for\ staff|iaido\ allowance\ benefit\ plan\ for\ employees|iaido\ allowance\ benefits\ program\ for\ staff|iaido\ allowance\ benefits\ plan\ for\ employees|iaido\ allowance\ benefit\ for\ our\ staff|iaido\ allowance\ benefits\ for\ our\ staff|iaido\ allowance\ benefit\ for\ our\ team|iaido\ allowance\ benefits\ for\ our\ team|iaido\ allowance\ benefit\ for\ our\ employees|employee\ iaido\ allowance\ benefit\ program|employee\ iaido\ allowance\ benefits\ program|employee\ iaido\ allowance\ benefit\ plan|employees\ iaido\ allowance\ benefit\ program|staff\ iaido\ allowance\ benefit\ program|monthly\ iaido\ allowance\ benefit|monthly\ iaido\ allowance\ benefits|monthly\ iaido\ allowance\ benefit\ program|monthly\ iaido\ allowance\ benefits\ program|monthly\ iaido\ allowance\ benefit\ plan|monthly\ iaido\ allowance\ benefits\ plan|free\ iaido\ allowance\ benefit\ plan|free\ iaido\ allowance\ benefits\ plan|iaido\ allowance\ benefit\ plan\ provided|iaido\ allowance\ benefits\ plan\ provided|iaido\ allowance\ benefit\ package\ provided|our\ iaido\ allowance\ benefits|iaido\-allowance\ benefit\ for\ staff|iaido\-allowance\ benefits\ for\ staff|iaido\-allowance\ benefit\ for\ employees|iaido\-allowance\ benefit\ for\ team|iaido\-allowance\ benefit\ for\ all\ employees|iaido\-allowance\ benefit\ for\ all\ staff|iaido\ allowance\ benefit\ for\ contractors|iaido\ allowance\ benefits\ for\ contractors|iaido\ allowance\ benefit\ scheme|iaido\ allowance\ benefits\ scheme|a\ iaido\-allowance\-benefit|a\ iaido\-allowance\ benefit|a\ iaido\ allowance\-benefit|the\ iaido\-allowance\-benefit|the\ iaido\-allowance\ benefits|the\ iaido\ allowance\-benefits|the\ iaido\-allowance\-benefits|iaido\-allowance\ benefits\ programs|iaido\-allowance\-benefits\ programs|iaido\ allowance\-benefits\ programs|annual\ iaido\ allowance\ benefit|annual\ iaido\ allowance\ benefits|annual\ iaido\ allowance\ benefit\ program|annual\ iaido\ allowance\ benefit\ plan|iaido\ allowance\ benefit\ for\ interns|iaido\ allowance\ benefits\ for\ interns|iaido\ allowance\ benefit\ program\ for\ interns|generous\ iaido\ allowance\ benefit|generous\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ for\ you|iaido\ allowance\ benefits\ for\ you|with\ a\ iaido\ allowance\ benefit|with\ a\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ program\ for\ team|iaido\ allowance\ benefits\ program\ for\ team|iaido\ allowance\ benefit\ plan\ for\ team|iaido\ allowance\ benefits\ plan\ for\ team|iaido\ allowance\ benefit\ program\ for\ the\ team|iaido\ allowance\ benefit\ plan\ for\ the\ team|iaido\ allowance\ benefit\ program\ for\ our\ team|iaido\ allowance\ benefit\ plan\ for\ our\ team|iaido\ allowance\ benefit\ package\ for\ team|iaido\ allowance\ benefits\ package\ for\ team|iaido\ allowance\ benefit\ programs\ for\ team|iaido\ allowance\ benefit\ plans\ for\ team|iaido\ allowance\ benefit\ for\ new\ hires|iaido\ allowance\ benefits\ for\ new\ hires|iaido\ allowance\ benefit\ program\ for\ new\ hires|quarterly\ iaido\ allowance\ benefit|quarterly\ iaido\ allowance\ benefits|quarterly\ iaido\ allowance\ benefit\ program|quarterly\ iaido\ allowance\ benefit\ plan|iaido\ allowances\ benefit|iaido\ allowances\ benefits|iaido\ allowance\ benefit\ monthly|iaido\ allowance\ benefits\ monthly|wellness\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\.\.\.|iaido\ allowance\ benefit\ program\ for\ all\ employees|iaido\ allowance\ benefit\ plan\ for\ all\ staff|iaido\ allowance\ benefit\ package\ for\ employees|iaido\ allowance\ benefit\ program\ for\ contractors|iaido\ allowance\ benefit\ scheme\ for\ employees|iaido\ allowance\ benefit\ for\ all\ team\ members|iaido\ allowance\ benefit\ available\ for\ employees|iaido\ allowance\ benefit\ included\ for\ staff|iaido\ allowance\ benefit\ stipend|iaido\ allowance\ benefit\ of\ \$100|iaido\ allowance\ benefits\ program\ for\ all\ employees|iaido\ allowance\ benefits\ plan\ for\ all\ staff|free\ monthly\ iaido\ allowance\ benefit|free\ monthly\ iaido\ allowance\ benefits|monthly\ free\ iaido\ allowance\ benefit|free\ weekly\ iaido\ allowance\ benefit|free\ annual\ iaido\ allowance\ benefit|free\ quarterly\ iaido\ allowance\ benefit|weekly\ iaido\ allowance\ benefit|weekly\ iaido\ allowance\ benefits|daily\ iaido\ allowance\ benefit|daily\ iaido\ allowance\ benefits|generous\ iaido\ allowance\ benefit\ program|generous\ iaido\ allowance\ benefits\ program|generous\ iaido\ allowance\ benefit\ plan|generous\ iaido\ allowance\ benefit\ package|monthly\ iaido\ allowance\ benefit\ package|monthly\ iaido\ allowance\ benefits\ package|annual\ iaido\ allowance\ benefit\ package|quarterly\ iaido\ allowance\ benefit\ package|weekly\ iaido\ allowance\ benefit\ package|monthly\ iaido\ allowance\ stipend\ benefit|iaido\ allowance\ benefit\ entitlement|iaido\ allowance\ benefits\ entitlement|iaido\ allowance\ benefit\ offer|iaido\ allowance\ benefits\ offer|iaido\ allowance\ benefit\ perk|iaido\ allowance\ benefits\ perk|iaido\ allowance\ benefit\ available\ for\ staff|iaido\ allowance\ benefit\ \(included\)|iaido\ allowance\ benefits\ \(included\)|free\ iaido\ allowance\ benefit\ for\ staff|free\ iaido\ allowance\ benefits\ for\ staff|free\ iaido\ allowance\ benefit\ for\ employees|free\ iaido\ allowance\ benefits\ for\ employees|free\ iaido\ allowance\ benefit\ for\ team|free\ iaido\ allowance\ benefit\ for\ all\ staff|free\ iaido\ allowance\ benefit\ for\ our\ staff|free\ iaido\ allowance\ benefit\ for\ our\ team|our\ iaido\ allowance\ benefit\ program|our\ iaido\ allowance\ benefits\ program|our\ iaido\ allowance\ benefit\ plan|our\ iaido\ allowance\ benefits\ plan|our\ iaido\ allowance\ benefit\ package|our\ iaido\ allowance\ benefits\ package|your\ iaido\ allowance\ benefit\ program|your\ iaido\ allowance\ benefit\ plan|iaido\ allowance\ benefit\ for\ remote\ staff|iaido\ allowance\ benefits\ for\ remote\ staff|iaido\ allowance\ benefit\ for\ remote\ employees|iaido\ allowance\ benefits\ for\ remote\ employees|iaido\ allowance\ benefit\ for\ remote\ team|iaido\ allowance\ benefit\ for\ remote\ workers|iaido\ allowance\ benefit\ for\ remote\ team\ members|remote\ iaido\ allowance\ benefit|remote\ iaido\ allowance\ benefits|remote\ iaido\ allowance\ benefit\ program|iaido\ allowance\ benefit\ for\ hybrid\ staff|iaido\ allowance\ benefit\ for\ hybrid\ employees|hybrid\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\ for\ on\-site\ staff|staff\ iaido\ allowance\ benefit|staff\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ schemes|iaido\ allowance\ benefits\ schemes|iaido\ allowance\ benefit\ of\ \$50|iaido\ allowance\ benefits\ of\ \$50|iaido\ allowance\ benefit\ of\ \$25|iaido\ allowance\ benefit\ of\ \$200|monthly\ free\ iaido\ allowance\ benefits|free\ monthly\ iaido\ allowance\ benefit\ program|with\ iaido\ allowance\ benefits|with\ the\ iaido\ allowance\ benefit|with\ the\ iaido\ allowance\ benefits|our\ iaido\ allowance\ benefit\ for\ staff|our\ iaido\ allowance\ benefits\ for\ staff|our\ iaido\ allowance\ benefit\ for\ employees|our\ iaido\ allowance\ benefit\ for\ team|your\ iaido\ allowance\ benefit\ for\ staff|iaido\ allowance\ benefits\ provided|iaido\ allowance\ benefit\ provided\ for\ staff|weekly\ iaido\ allowance\ benefit\ program|weekly\ iaido\ allowance\ benefits\ program|weekly\ iaido\ allowance\ benefit\ plan|daily\ iaido\ allowance\ benefit\ program|iaido\ allowance\ benefit\ for\ part\-timers|iaido\ allowance\ benefits\ for\ part\-timers|iaido\ allowance\ benefit\ for\ part\-time\ staff|iaido\ allowance\ benefit\ for\ full\-time\ staff|complimentary\ iaido\ allowance\ benefit|complimentary\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ for\ vendors|iaido\ allowance\ benefits\ for\ vendors|iaido\ allowance\ benefit\ onsite|iaido\ allowance\ benefits\ onsite|iaido\ allowance\ benefit\ on\-site|iaido\ allowance\ benefit\ for\ seasonal\ staff|iaido\ allowance\ benefits\ for\ seasonal\ staff|iaido\ allowance\ benefit\ for\ temporary\ staff|iaido\ allowance\ benefits\ for\ temporary\ staff|iaido\ allowance\ benefit\ for\ contract\ staff|iaido\ allowance\ benefits\ for\ contract\ staff|iaido\ allowance\ benefits\ for\ on\-site\ staff|iaido\ allowance\ benefits\ for\ on\-site\ employees|iaido\ allowance\ benefits\ for\ hybrid\ staff|iaido\ allowance\ benefits\ for\ hybrid\ employees|iaido\ allowance\ benefit\ for\ hybrid\ team|iaido\ allowance\ benefits\ for\ hybrid\ team|iaido\ allowance\ benefits\ for\ remote\ workers|iaido\ allowance\ benefit\ for\ on\-site\ team|iaido\ allowance\ benefits\ for\ on\-site\ team|iaido\ allowance\ benefit\ for\ on\-site\ workers|iaido\ allowance\ benefits\ for\ on\-site\ workers|iaido\ allowance\ benefit\ included\ for\ everyone|iaido\ allowance\ benefits\ included\ for\ everyone|iaido\ allowance\ benefit\ \(free\)|iaido\ allowance\ benefits\ \(free\)|iaido\ allowance\ benefit\ for\ seasonal\ employees|iaido\ allowance\ benefit\ for\ temporary\ employees|seasonal\ iaido\ allowance\ benefit|temporary\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\ for\ seasonal\ workers|iaido\ allowance\ benefits\ for\ seasonal\ workers|iaido\ allowance\ benefit\ for\ contract\ workers|iaido\ allowance\ benefits\ for\ contract\ workers|iaido\ allowance\ benefit\ for\ hybrid\ workers|iaido\ allowance\ benefits\ for\ hybrid\ workers|iaido\ allowance\ benefit\ options|iaido\ allowance\ benefits\ options|iaido\ allowance\ benefit\ option|iaido\ allowance\ benefit\ for\ volunteers|iaido\ allowance\ benefits\ for\ volunteers|iaido\ allowance\ benefits\?|iaido\ allowance\ benefits:|iaido\ allowance\ benefits\.|iaido\ allowance\ benefits!|iaido\ allowance\ benefits\)|iaido\ allowance\ benefit\ included\ for\ all|employees\ iaido\ allowance\ benefit|employees\ iaido\ allowance\ benefits|a\ iaido\ allowance\ benefit\ for\ employees|a\ iaido\ allowance\ benefit\ for\ staff|the\ iaido\ allowance\ benefit\ for\ employees|the\ iaido\ allowance\ benefit\ for\ staff|iaido\ allowance\ benefit\ for\ the\ whole\ team|iaido\ allowance\ benefits\ for\ the\ whole\ team|iaido\ allowance\ benefit\ for\ everybody|iaido\ allowance\ benefits\ for\ everybody|paid\ iaido\ allowance\ benefit|paid\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ reimbursement|iaido\ allowance\ benefits\ reimbursement|iaido\ allowance\ benefit\ for\ new\ staff|iaido\ allowance\ benefits\ for\ new\ staff|includes\ a\ generous\ iaido\ allowance\ benefit|includes\ generous\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\ for\ new\ employees|iaido\ allowance\ benefits\ for\ new\ employees|iaido\ allowance\ benefit\ for\ all|iaido\ allowance\ benefits\ for\ all|iaido\ allowance\ benefit\ for\ the\ staff|iaido\ allowance\ benefits\ for\ the\ staff|iaido\ allowance\ benefit\ for\ the\ employees|iaido\ allowance\ benefits\ for\ the\ employees|iaido\ allowance\ benefit\ for\ people|iaido\ allowance\ benefits\ for\ people|iaido\ allowance\ benefit\ for\ the\ office|iaido\ allowance\ benefits\ for\ the\ office|offers\ iaido\ allowance\ benefit|offers\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ at\ no\ cost|iaido\ allowance\ benefits\ at\ no\ cost|iaido\ allowance\ benefit\ annually|iaido\ allowance\ benefits\ annually|iaido\ allowance\ benefit\ yearly|iaido\ allowance\ benefits\ yearly|iaido\ allowance\ benefit\ for\ staff\ members|iaido\ allowance\ benefits\ for\ staff\ members|iaido\ allowance\ benefit\ of\ \$75|iaido\ allowance\ benefit\ of\ \$150|iaido\ allowance\ benefit\ of\ \$1000|yearly\ iaido\ allowance\ benefit|yearly\ iaido\ allowance\ benefits|we\ offer\ a\ iaido\ allowance\ benefit|we\ offer\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\ applies|iaido\ allowance\ benefits\ apply|iaido\ allowance\ benefit\ eligibility|iaido\ allowance\ benefits\ eligibility|iaido\ allowance\ benefit\ for\ freelancers|iaido\ allowance\ benefits\ for\ freelancers|iaido\ allowance\ benefit\ for\ gig\ workers|iaido\ allowance\ benefit\ for\ shift\ workers|iaido\ allowance\ benefit\ for\ night\ staff|iaido\ allowance\ benefit\ for\ weekend\ staff|iaido\ allowance\ benefit\ for\ hourly\ staff|iaido\ allowance\ benefit\ for\ managers|iaido\ allowance\ benefit\ for\ directors|iaido\ allowance\ benefit\ for\ drivers|iaido\ allowance\ benefit\ for\ nurses|iaido\ allowance\ benefit\ for\ trainees|iaido\ allowance\ benefit\ for\ part\-time\ workers|iaido\ allowance\ benefits\ for\ part\-time\ workers|iaido\ allowance\ benefit\ for\ full\-time\ workers|iaido\ allowance\ benefits\ for\ full\-time\ workers|iaido\ allowance\ benefit\ for\ our\ contractors|iaido\ allowance\ benefits\ for\ our\ contractors|iaido\ allowance\ benefit\ of\ \$250|iaido\ allowance\ benefit\ of\ \$300|iaido\ allowance\ benefit\ worth\ \$100|iaido\ allowance\ benefit\ worth\ \$500|iaido\ allowance\ benefit\ up\ to\ \$100|iaido\ allowance\ benefits\ up\ to\ \$100|iaido\ allowance\ benefit\ \(monthly\)|iaido\ allowance\ benefits\ \(monthly\)|iaido\ allowance\ benefit\ \(remote\)|iaido\ allowance\ benefit\ \(for\ employees\)|iaido\ allowance\ benefit\ subsidy|iaido\ allowance\ benefit\ discount|iaido\ allowance\ benefit\ voucher|subsidized\ iaido\ allowance\ benefit|subsidized\ iaido\ allowance\ benefits|company\ iaido\ allowance\ benefit|company\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ –\ program|iaido\ allowance\ benefit\ –\ included|iaido\ allowance\ benefit!!|iaido\ allowance\ benefits!!|iaido\ allowance\ benefit!\?|iaido\ allowance\ benefit\ for\ students|iaido\ allowance\ benefits\ for\ students|iaido\ allowance\ benefit\ for\ learners|iaido\ allowance\ benefits\ for\ learners|iaido\ allowance\ benefit\ for\ pupils|iaido\ allowance\ benefit\ for\ teachers|iaido\ allowance\ benefit\ for\ parents|iaido\ allowance\ benefit\ for\ graduates|iaido\ allowance\ benefit\ for\ alumni|iaido\ allowance\ benefit\ for\ a\ student|student\ iaido\ allowance\ benefit|student\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ credit|iaido\ allowance\ benefits\ credit|iaido\ allowance\ benefit\ credits|iaido\ allowance\ benefit\ worth\ \$250|iaido\ allowance\ benefits\ worth\ \$250|iaido\ allowance\ benefit\ worth\ \$50|iaido\ allowance\ benefit\ worth\ \$200|iaido\ allowance\ benefit\ worth\ \$75|iaido\ allowance\ benefit\ worth\ \$150|iaido\ allowance\ benefit\ of\ \$500|iaido\ allowance\ benefits\ of\ \$500|iaido\ allowance\ benefit\ up\ to\ \$250|iaido\ allowance\ benefits\ up\ to\ \$250|iaido\ allowance\ benefit\ allowance|iaido\ allowance\ benefits\ allowance|iaido\ allowance\ benefit\ cashback|iaido\ allowance\ benefit\ rebate|iaido\ allowance\ benefit\ refund|iaido\ allowance\ benefit\-programs|iaido\ allowance\ benefits\-programs|iaido\ allowance\ benefit\-plans|iaido\ allowance\ benefit\-packages|iaido\ allowance\ benefit–program|iaido\ allowance\ benefit–programs|iaido\ allowance\ benefit–plan|iaido\ allowance\ benefit–plans|iaido\ allowance\ benefit–package|iaido\ allowance\ benefit–packages|iaido\ allowance\ benefits–program|iaido\ allowance\ benefits–programs|iaido\ allowance\ benefit—program|iaido\ allowance\ benefit—programs|iaido\ allowance\ benefit—plan|iaido\ allowance\ benefit—package|iaido\ allowance\ benefit\ \(staff\)|iaido\ allowance\ benefits\ \(staff\)|iaido\ allowance\ benefit\ \(employees\)|iaido\ allowance\ benefit\ \(team\)|iaido\ allowance\ benefit\ \(all\ staff\)|iaido\ allowance\ benefit\ \(everyone\)|iaido\ allowance\ benefit\ \(for\ staff\)|no\ iaido\ allowance\ benefit|no\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ policy|iaido\ allowance\ benefits\ policy|iaido\ allowance\ benefit\ policies|iaido\ allowance\ benefits–plan|iaido\ allowance\ benefits–plans|iaido\ allowance\ benefits–package|iaido\ allowance\ benefits–packages|iaido\ allowance\ benefits—program|iaido\ allowance\ benefits—programs|iaido\ allowance\ benefits—plan|iaido\ allowance\ benefits—plans|iaido\ allowance\ benefits—package|iaido\ allowance\ benefits—packages|iaido\ allowance\ benefit—plans|iaido\ allowance\ benefit—packages|iaido\ allowance\ benefit\-perk|iaido\ allowance\ benefit\-perks|iaido\ allowance\ benefits\-perk|iaido\ allowance\ benefit\-scheme|iaido\ allowance\ benefit\-schemes|iaido\ allowance\ benefit\-option|iaido\ allowance\ benefit\-options|iaido\ allowance\ benefit\-policy|iaido\ allowance\ benefit\-policies|iaido\ allowance\ benefit\-entitlement|iaido\ allowance\ benefit\-reimbursement|iaido\ allowance\ benefit\-stipend|iaido\ allowance\ benefit\-allowance|a\ iaido\ allowance\ benefit\ plan|a\ iaido\ allowance\ benefit\ plans|a\ iaido\ allowance\ benefit\ package|a\ iaido\ allowance\ benefit\ packages|a\ iaido\ allowance\ benefits\ plan|a\ iaido\ allowance\ benefits\ package|a\ iaido\ allowance\ benefit\ perk|a\ iaido\ allowance\ benefit\ scheme|a\ iaido\ allowance\ benefit\ policy|the\ iaido\ allowance\ benefit\ plan|the\ iaido\ allowance\ benefit\ package|the\ iaido\ allowance\ benefits\ plan|the\ iaido\ allowance\ benefits\ package|the\ iaido\ allowance\ benefit\ perk|the\ iaido\ allowance\ benefit\ scheme|iaido\ allowance\ benefit\ today|iaido\ allowance\ benefits\ today|iaido\ allowance\ benefit\ now|iaido\ allowance\ benefits\ now|iaido\ allowance\ benefit\ plan\ today|iaido\ allowance\ benefit\ program\ today|iaido\ allowance\ benefit\ of\ \$400|iaido\ allowance\ benefits\ of\ \$400|iaido\ allowance\ benefit\ worth\ \$400|iaido\ allowance\ benefits\ worth\ \$400|iaido\ allowance\ benefit\ up\ to\ \$400|iaido\ allowance\ benefits\ up\ to\ \$400|iaido\ allowance\ benefit\ of\ \$600|iaido\ allowance\ benefits\ of\ \$600|iaido\ allowance\ benefit\ worth\ \$600|iaido\ allowance\ benefits\ worth\ \$600|iaido\ allowance\ benefit\ up\ to\ \$600|iaido\ allowance\ benefits\ up\ to\ \$600|iaido\ allowance\ benefit\ of\ \$800|iaido\ allowance\ benefits\ of\ \$800|iaido\ allowance\ benefit\ worth\ \$800|iaido\ allowance\ benefits\ worth\ \$800|iaido\ allowance\ benefit\ up\ to\ \$800|iaido\ allowance\ benefits\ up\ to\ \$800|iaido\ allowance\ benefit\ for\ dads|iaido\ allowance\ benefits\ for\ dads|iaido\ allowance\ benefit\ for\ fathers|iaido\ allowance\ benefits\ for\ fathers|iaido\ allowance\ benefits\ for\ parents|iaido\ allowance\ benefit\ for\ crew|iaido\ allowance\ benefits\ for\ crew|iaido\ allowance\ benefit\ for\ aides|iaido\ allowance\ benefits\ for\ aides|iaido\ allowance\ benefit\ for\ temps|iaido\ allowance\ benefits\ for\ temps|iaido\ allowance\ benefit\ for\ helpers|iaido\ allowance\ benefits\ for\ helpers|iaido\ allowance\ benefit\ for\ apprentices|iaido\ allowance\ benefits\ for\ apprentices|iaido\ allowance\ benefit\ for\ applicants|iaido\ allowance\ benefits\ for\ applicants|iaido\ allowance\ benefit\ for\ candidates|iaido\ allowance\ benefits\ for\ candidates|iaido\ allowance\ benefit\ for\ executives|iaido\ allowance\ benefits\ for\ executives|iaido\ allowance\ benefit\ bonus|iaido\ allowance\ benefits\ bonus|iaido\ allowance\ benefit\ grant|iaido\ allowance\ benefits\ grant|iaido\ allowance\ benefit\ points|iaido\ allowance\ benefits\ points|iaido\ allowance\ benefit\ reward|iaido\ allowance\ benefits\ reward|iaido\ allowance\ benefit\ coverage|iaido\ allowance\ benefits\ coverage|iaido\ allowance\ benefit\ fund|iaido\ allowance\ benefits\ fund|iaido\ allowance\ benefit\ support|iaido\ allowance\ benefits\ support|additional\ iaido\ allowance\ benefit|additional\ iaido\ allowance\ benefits|extra\ iaido\ allowance\ benefit|extra\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ \$400|iaido\ allowance\ benefits\ \$400|iaido\ allowance\ benefit\ \$600|iaido\ allowance\ benefits\ \$600|iaido\ allowance\ benefit\ \$800|iaido\ allowance\ benefits\ \$800|iaido\ allowance\ benefit\ \$900|iaido\ allowance\ benefits\ \$900|iaido\ allowance\ benefit\ of\ \$900|iaido\ allowance\ benefits\ of\ \$900|iaido\ allowance\ benefit\ worth\ \$900|iaido\ allowance\ benefits\ worth\ \$900|iaido\ allowance\ benefit\ up\ to\ \$900|iaido\ allowance\ benefits\ up\ to\ \$900|iaido\ allowance\ benefit\ for\ moms|iaido\ allowance\ benefits\ for\ moms|iaido\ allowance\ benefit\ for\ mothers|iaido\ allowance\ benefits\ for\ mothers|iaido\ allowance\ benefit\ for\ kids|iaido\ allowance\ benefits\ for\ kids|iaido\ allowance\ benefit\ for\ children|iaido\ allowance\ benefits\ for\ children|iaido\ allowance\ benefit\ for\ seniors|iaido\ allowance\ benefits\ for\ seniors|iaido\ allowance\ benefit\ for\ retirees|iaido\ allowance\ benefits\ for\ retirees|iaido\ allowance\ benefit\ for\ veterans|iaido\ allowance\ benefits\ for\ veterans|iaido\ allowance\ benefit\ for\ spouses|iaido\ allowance\ benefits\ for\ spouses|iaido\ allowance\ benefit\ for\ partners|iaido\ allowance\ benefits\ for\ partners|iaido\ allowance\ benefit\ for\ families|iaido\ allowance\ benefits\ for\ families|iaido\ allowance\ benefit\ for\ dependents|iaido\ allowance\ benefits\ for\ dependents|iaido\ allowance\ benefit\ card|iaido\ allowance\ benefits\ card|iaido\ allowance\ benefit\ pass|iaido\ allowance\ benefits\ pass|iaido\ allowance\ benefit\ access|iaido\ allowance\ benefits\ access|iaido\ allowance\ benefit\ entry|iaido\ allowance\ benefits\ entry|iaido\ allowance\ benefit\ \$1000|iaido\ allowance\ benefits\ \$1000|iaido\ allowance\ benefit\ worth\ \$1000|iaido\ allowance\ benefits\ worth\ \$1000|iaido\ allowance\ benefit\ up\ to\ \$1000|iaido\ allowance\ benefits\ up\ to\ \$1000|iaido\ allowance\ benefit\ \$125|iaido\ allowance\ benefits\ \$125|iaido\ allowance\ benefit\ \$175|iaido\ allowance\ benefits\ \$175|iaido\ allowance\ benefit\ for\ grandparents|iaido\ allowance\ benefits\ for\ grandparents|iaido\ allowance\ benefit\ for\ toddlers|iaido\ allowance\ benefits\ for\ toddlers|iaido\ allowance\ benefit\ for\ infants|iaido\ allowance\ benefits\ for\ infants|iaido\ allowance\ benefit\ for\ babies|iaido\ allowance\ benefits\ for\ babies|iaido\ allowance\ benefit\ for\ teens|iaido\ allowance\ benefits\ for\ teens|iaido\ allowance\ benefit\ for\ teenagers|iaido\ allowance\ benefits\ for\ teenagers|iaido\ allowance\ benefit\ for\ adults|iaido\ allowance\ benefits\ for\ adults|iaido\ allowance\ benefit\ for\ women|iaido\ allowance\ benefits\ for\ women|iaido\ allowance\ benefit\ for\ men|iaido\ allowance\ benefits\ for\ men|iaido\ allowance\ benefit\ for\ girls|iaido\ allowance\ benefits\ for\ girls|iaido\ allowance\ benefit\ for\ boys|iaido\ allowance\ benefits\ for\ boys|iaido\ allowance\ benefit\ ticket|iaido\ allowance\ benefits\ ticket|iaido\ allowance\ benefits\ voucher|iaido\ allowance\ benefit\ membership|iaido\ allowance\ benefits\ membership|iaido\ allowance\ benefit\ subscription|iaido\ allowance\ benefits\ subscription|iaido\ allowance\ benefit\ \$1500|iaido\ allowance\ benefits\ \$1500|iaido\ allowance\ benefit\ worth\ \$1500|iaido\ allowance\ benefits\ worth\ \$1500|iaido\ allowance\ benefit\ up\ to\ \$1500|iaido\ allowance\ benefits\ up\ to\ \$1500|iaido\ allowance\ benefit\ \$225|iaido\ allowance\ benefits\ \$225|iaido\ allowance\ benefit\ \$275|iaido\ allowance\ benefits\ \$275|iaido\ allowance\ benefit\ is\ included|iaido\ allowance\ benefits\ are\ included|iaido\ allowance\ benefit\ is\ provided|iaido\ allowance\ benefits\ are\ provided|iaido\ allowance\ benefit\ \-\ included|iaido\ allowance\ benefits\ \-\ included|iaido\ allowance\ benefit\ \-\ provided|iaido\ allowance\ benefits\ \-\ provided|a\ monthly\ iaido\ allowance\ benefit|a\ monthly\ iaido\ allowance\ benefits|the\ monthly\ iaido\ allowance\ benefit|iaido\ allowance\ benefit\ per\ month|iaido\ allowance\ benefits\ per\ month|iaido\ allowance\ benefit\ per\ year|iaido\ allowance\ benefits\ per\ year|iaido\ allowance\ benefit\ \(worth\ \$100\)|iaido\ allowance\ benefits\ \(worth\ \$100\)|iaido\ allowance\ benefit\ \&\ more|iaido\ allowance\ benefits\ \&\ more|iaido\ allowance\ benefit\ from\ day\ one|iaido\ allowance\ benefits\ from\ day\ one|iaido\ allowance\ benefit\ for\ every\ employee|iaido\ allowance\ benefits\ for\ every\ employee|iaido\ allowance\ benefit\ for\ each\ employee|iaido\ allowance\ benefits\ for\ each\ employee|iaido\ allowance\ benefit\ for\ every\ worker|iaido\ allowance\ benefits\ for\ every\ worker|iaido\ allowance\ benefit\ for\ each\ worker|iaido\ allowance\ benefits\ for\ each\ worker|iaido\ allowance\ benefit\ for\ employee|iaido\ allowance\ benefits\ for\ employee|iaido\ allowance\ benefit\ for\ worker|iaido\ allowance\ benefits\ for\ worker|iaido\ allowance\ benefit\ for\ all\ the\ staff|iaido\ allowance\ benefits\ for\ all\ the\ staff|iaido\ allowance\ benefit\ for\ all\ the\ employees|iaido\ allowance\ benefits\ for\ all\ the\ employees|iaido\ allowance\ benefit\ perks|iaido\ allowance\ benefits\ perks|iaido\ allowance\ benefit\ weekly|iaido\ allowance\ benefits\ weekly|iaido\ allowance\ benefit\ \$700|iaido\ allowance\ benefits\ \$700|iaido\ allowance\ benefit\ \$500|iaido\ allowance\ benefits\ \$500|iaido\ allowance\ benefit\ worth\ \$950|iaido\ allowance\ benefits\ worth\ \$950|iaido\ allowance\ benefit\ worth\ \$700|iaido\ allowance\ benefits\ worth\ \$700|iaido\ allowance\ benefit\ up\ to\ \$700|iaido\ allowance\ benefits\ up\ to\ \$700|iaido\ allowance\ benefit\ for\ sons|iaido\ allowance\ benefits\ for\ sons|iaido\ allowance\ benefit\ for\ daughters|iaido\ allowance\ benefits\ for\ daughters|iaido\ allowance\ benefit\ for\ siblings|iaido\ allowance\ benefits\ for\ siblings|iaido\ allowance\ benefit\ for\ brothers|iaido\ allowance\ benefits\ for\ brothers|iaido\ allowance\ benefit\ for\ sisters|iaido\ allowance\ benefits\ for\ sisters|iaido\ allowance\ benefit\ for\ husbands|iaido\ allowance\ benefits\ for\ husbands|iaido\ allowance\ benefit\ for\ wives|iaido\ allowance\ benefits\ for\ wives|iaido\ allowance\ benefit\ for\ grandchildren|iaido\ allowance\ benefits\ for\ grandchildren|iaido\ allowance\ benefit\ for\ nieces|iaido\ allowance\ benefits\ for\ nieces|iaido\ allowance\ benefit\ for\ nephews|iaido\ allowance\ benefits\ for\ nephews|iaido\ allowance\ benefit\ for\ uncles|iaido\ allowance\ benefits\ for\ uncles|iaido\ allowance\ benefit\ for\ aunts|iaido\ allowance\ benefits\ for\ aunts|iaido\ allowance\ benefit\ for\ cousins|iaido\ allowance\ benefits\ for\ cousins|iaido\ allowance\ benefit\ wallet|iaido\ allowance\ benefits\ wallet|iaido\ allowance\ benefit\ gift|iaido\ allowance\ benefits\ gift|iaido\ allowance\ benefit\ coupon|iaido\ allowance\ benefits\ coupon|iaido\ allowance\ benefit\ deal|iaido\ allowance\ benefits\ deal|iaido\ allowance\ benefit\ credit\ card|iaido\ allowance\ benefits\ credit\ card|iaido\ allowance\ benefit\ gift\ card|iaido\ allowance\ benefits\ gift\ card|iaido\ allowance\ benefit\ \$2000|iaido\ allowance\ benefits\ \$2000|iaido\ allowance\ benefit\ worth\ \$2000|iaido\ allowance\ benefits\ worth\ \$2000|iaido\ allowance\ benefit\ up\ to\ \$2000|iaido\ allowance\ benefits\ up\ to\ \$2000|iaido\ allowance\ benefit\ \$325|iaido\ allowance\ benefits\ \$325|iaido\ allowance\ benefit\ \$375|iaido\ allowance\ benefits\ \$375|iaido\ allowance\ benefit…|iaido\ allowance\ benefits…|iaido\ allowance\ benefit\ …|iaido\ allowance\ benefits\ …|iaido\ allowance\ benefit\-|iaido\ allowance\ benefits\-|iaido\ allowance\ benefit\ \-|iaido\ allowance\ benefits\ \-|iaido\ allowance\ benefit–|iaido\ allowance\ benefits–|iaido\ allowance\ benefit—|iaido\ allowance\ benefits—|iaido\ allowance\ benefit\ wallet\ for\ employees|iaido\ allowance\ benefits\ wallet\ for\ employees|iaido\ allowance\ benefit\ wallet\ for\ staff|iaido\ allowance\ benefits\ wallet\ for\ staff|iaido\ allowance\ benefit\ for\ in\-laws|iaido\ allowance\ benefits\ for\ in\-laws|iaido\ allowance\ benefit\ for\ stepchildren|iaido\ allowance\ benefits\ for\ stepchildren|iaido\ allowance\ benefit\ for\ stepkids|iaido\ allowance\ benefits\ for\ stepkids|iaido\ allowance\ benefit\ for\ foster\ children|iaido\ allowance\ benefits\ for\ foster\ children|iaido\ allowance\ benefit\ for\ adopted\ children|iaido\ allowance\ benefits\ for\ adopted\ children|iaido\ allowance\ benefit\ for\ godchildren|iaido\ allowance\ benefits\ for\ godchildren|iaido\ allowance\ benefit\ for\ grandsons|iaido\ allowance\ benefits\ for\ grandsons|iaido\ allowance\ benefit\ for\ granddaughters|iaido\ allowance\ benefits\ for\ granddaughters|iaido\ allowance\ benefit\ for\ great\-grandchildren|iaido\ allowance\ benefits\ for\ great\-grandchildren|iaido\ allowance\ benefit\ for\ parents\-in\-law|iaido\ allowance\ benefits\ for\ parents\-in\-law|iaido\ allowance\ benefit\ for\ mothers\-in\-law|iaido\ allowance\ benefits\ for\ mothers\-in\-law|iaido\ allowance\ benefit\ for\ fathers\-in\-law|iaido\ allowance\ benefits\ for\ fathers\-in\-law|iaido\ allowance\ benefit\ for\ sisters\-in\-law|iaido\ allowance\ benefits\ for\ sisters\-in\-law|iaido\ allowance\ benefit\ for\ brothers\-in\-law|iaido\ allowance\ benefits\ for\ brothers\-in\-law|iaido\ allowance\ benefit\ check|iaido\ allowance\ benefits\ check|iaido\ allowance\ benefit\ payout|iaido\ allowance\ benefits\ payout|iaido\ allowance\ benefit\ app|iaido\ allowance\ benefits\ app|iaido\ allowance\ benefit\ portal|iaido\ allowance\ benefits\ portal|iaido\ allowance\ benefit\ account|iaido\ allowance\ benefits\ account|iaido\ allowance\ benefit\ balance|iaido\ allowance\ benefits\ balance|iaido\ allowance\ benefit\ \$2500|iaido\ allowance\ benefits\ \$2500|iaido\ allowance\ benefit\ worth\ \$2500|iaido\ allowance\ benefits\ worth\ \$2500|iaido\ allowance\ benefit\ up\ to\ \$2500|iaido\ allowance\ benefits\ up\ to\ \$2500|iaido\ allowance\ benefit\ \$100|iaido\ allowance\ benefits\ \$100|iaido\ allowance\ benefit\ \$425|iaido\ allowance\ benefits\ \$425|iaido\ allowance\ benefit\ \$475|iaido\ allowance\ benefits\ \$475|iaido\ allowance\ benefit\ each\ month|iaido\ allowance\ benefits\ each\ month|iaido\ allowance\ benefit\ every\ month|iaido\ allowance\ benefits\ every\ month|iaido\ allowance\ benefit\ each\ year|iaido\ allowance\ benefits\ each\ year|iaido\ allowance\ benefit\ every\ year|iaido\ allowance\ benefits\ every\ year|iaido\ allowance\ benefit\ each\ week|iaido\ allowance\ benefits\ each\ week|iaido\ allowance\ benefit\ every\ week|iaido\ allowance\ benefits\ every\ week|iaido\ allowance\ benefit\ each\ day|iaido\ allowance\ benefits\ each\ day|iaido\ allowance\ benefit\ every\ day|iaido\ allowance\ benefits\ every\ day|iaido\ allowance\ benefit\ per\ week|iaido\ allowance\ benefits\ per\ week|iaido\ allowance\ benefit\ per\ day|iaido\ allowance\ benefits\ per\ day|iaido\ allowance\ benefit;|iaido\ allowance\ benefits;|iaido\ allowance\ benefit,|iaido\ allowance\ benefits,|iaido\ allowance\ benefit\ check\ for\ employees|iaido\ allowance\ benefits\ check\ for\ employees|iaido\ allowance\ benefit\ account\ for\ staff|iaido\ allowance\ benefits\ account\ for\ staff|free\ iaido\ allowance\ benefits\ for\ all\ staff|free\ iaido\ allowance\ benefit\ for\ all\ employees|free\ iaido\ allowance\ benefits\ for\ all\ employees|free\ iaido\ allowance\ benefits\ for\ team|free\ iaido\ allowance\ benefit\ for\ volunteers|free\ iaido\ allowance\ benefits\ for\ volunteers|free\ iaido\ allowance\ benefit\ for\ workers|free\ iaido\ allowance\ benefits\ for\ workers|free\ iaido\ allowance\ benefit\ for\ everyone|free\ iaido\ allowance\ benefits\ for\ everyone|free\ iaido\ allowance\ benefit\ for\ team\ members|free\ iaido\ allowance\ benefits\ for\ team\ members|free\ iaido\ allowance\ benefit\ for\ colleagues|free\ iaido\ allowance\ benefits\ for\ colleagues|includes\ iaido\ allowance\ benefit\ for\ staff|includes\ iaido\ allowance\ benefits\ for\ staff|includes\ iaido\ allowance\ benefit\ for\ employees|includes\ iaido\ allowance\ benefits\ for\ employees|includes\ iaido\ allowance\ benefit\ for\ all\ staff|includes\ iaido\ allowance\ benefits\ for\ all\ staff|includes\ iaido\ allowance\ benefit\ for\ all\ employees|includes\ iaido\ allowance\ benefits\ for\ all\ employees|includes\ iaido\ allowance\ benefit\ for\ team|includes\ iaido\ allowance\ benefits\ for\ team|includes\ iaido\ allowance\ benefit\ for\ volunteers|includes\ iaido\ allowance\ benefits\ for\ volunteers|includes\ iaido\ allowance\ benefit\ for\ workers|includes\ iaido\ allowance\ benefits\ for\ workers|includes\ iaido\ allowance\ benefit\ for\ everyone|includes\ iaido\ allowance\ benefits\ for\ everyone|includes\ iaido\ allowance\ benefit\ for\ team\ members|includes\ iaido\ allowance\ benefits\ for\ team\ members|includes\ iaido\ allowance\ benefit\ for\ colleagues|includes\ iaido\ allowance\ benefits\ for\ colleagues|with\ iaido\ allowance\ benefit\ for\ staff|with\ iaido\ allowance\ benefits\ for\ staff|with\ iaido\ allowance\ benefit\ for\ employees|with\ iaido\ allowance\ benefits\ for\ employees|with\ iaido\ allowance\ benefit\ for\ all\ staff|with\ iaido\ allowance\ benefits\ for\ all\ staff|with\ iaido\ allowance\ benefit\ for\ all\ employees|with\ iaido\ allowance\ benefits\ for\ all\ employees|with\ iaido\ allowance\ benefit\ for\ team|with\ iaido\ allowance\ benefits\ for\ team|with\ iaido\ allowance\ benefit\ for\ volunteers|with\ iaido\ allowance\ benefits\ for\ volunteers|with\ iaido\ allowance\ benefit\ for\ workers|with\ iaido\ allowance\ benefits\ for\ workers|with\ iaido\ allowance\ benefit\ for\ everyone|with\ iaido\ allowance\ benefits\ for\ everyone|with\ iaido\ allowance\ benefit\ for\ team\ members|with\ iaido\ allowance\ benefits\ for\ team\ members|with\ iaido\ allowance\ benefit\ for\ colleagues|with\ iaido\ allowance\ benefits\ for\ colleagues|our\ iaido\ allowance\ benefits\ for\ employees|our\ iaido\ allowance\ benefit\ for\ all\ staff|our\ iaido\ allowance\ benefits\ for\ all\ staff|our\ iaido\ allowance\ benefit\ for\ all\ employees|our\ iaido\ allowance\ benefits\ for\ all\ employees|our\ iaido\ allowance\ benefits\ for\ team|our\ iaido\ allowance\ benefit\ for\ volunteers|our\ iaido\ allowance\ benefits\ for\ volunteers|our\ iaido\ allowance\ benefit\ for\ workers|our\ iaido\ allowance\ benefits\ for\ workers|our\ iaido\ allowance\ benefit\ for\ everyone|our\ iaido\ allowance\ benefits\ for\ everyone|our\ iaido\ allowance\ benefit\ for\ team\ members|our\ iaido\ allowance\ benefits\ for\ team\ members|our\ iaido\ allowance\ benefit\ for\ colleagues|our\ iaido\ allowance\ benefits\ for\ colleagues|your\ iaido\ allowance\ benefits\ for\ staff|your\ iaido\ allowance\ benefit\ for\ employees|your\ iaido\ allowance\ benefits\ for\ employees|your\ iaido\ allowance\ benefit\ for\ all\ staff|your\ iaido\ allowance\ benefits\ for\ all\ staff|your\ iaido\ allowance\ benefit\ for\ all\ employees|your\ iaido\ allowance\ benefits\ for\ all\ employees|your\ iaido\ allowance\ benefit\ for\ team|your\ iaido\ allowance\ benefits\ for\ team|your\ iaido\ allowance\ benefit\ for\ volunteers|your\ iaido\ allowance\ benefits\ for\ volunteers|your\ iaido\ allowance\ benefit\ for\ workers|your\ iaido\ allowance\ benefits\ for\ workers|your\ iaido\ allowance\ benefit\ for\ everyone|your\ iaido\ allowance\ benefits\ for\ everyone|your\ iaido\ allowance\ benefit\ for\ team\ members|your\ iaido\ allowance\ benefits\ for\ team\ members|your\ iaido\ allowance\ benefit\ for\ colleagues|your\ iaido\ allowance\ benefits\ for\ colleagues|iaido\ allowance\ benefit\ for\ widows|iaido\ allowance\ benefits\ for\ widows|iaido\ allowance\ benefit\ for\ widowers|iaido\ allowance\ benefits\ for\ widowers|iaido\ allowance\ benefit\ for\ orphans|iaido\ allowance\ benefits\ for\ orphans|iaido\ allowance\ benefit\ for\ foster\ parents|iaido\ allowance\ benefits\ for\ foster\ parents|iaido\ allowance\ benefit\ for\ single\ parents|iaido\ allowance\ benefits\ for\ single\ parents|iaido\ allowance\ benefit\ for\ new\ parents|iaido\ allowance\ benefits\ for\ new\ parents|iaido\ allowance\ benefit\ for\ expecting\ mothers|iaido\ allowance\ benefits\ for\ expecting\ mothers|iaido\ allowance\ benefit\ for\ pregnant\ women|iaido\ allowance\ benefits\ for\ pregnant\ women|iaido\ allowance\ benefit\ helpline|iaido\ allowance\ benefits\ helpline|iaido\ allowance\ benefit\ hotline|iaido\ allowance\ benefits\ hotline|iaido\ allowance\ benefit\ center|iaido\ allowance\ benefits\ center|iaido\ allowance\ benefit\ centre|iaido\ allowance\ benefits\ centre|iaido\ allowance\ benefit\ office|iaido\ allowance\ benefits\ office|iaido\ allowance\ benefit\ desk|iaido\ allowance\ benefits\ desk|iaido\ allowance\ benefit\ line|iaido\ allowance\ benefits\ line|iaido\ allowance\ benefit\ \$3000|iaido\ allowance\ benefits\ \$3000|iaido\ allowance\ benefit\ worth\ \$3000|iaido\ allowance\ benefits\ worth\ \$3000|iaido\ allowance\ benefit\ up\ to\ \$3000|iaido\ allowance\ benefits\ up\ to\ \$3000|iaido\ allowance\ benefit\ \$525|iaido\ allowance\ benefits\ \$525|iaido\ allowance\ benefit\ \$575|iaido\ allowance\ benefits\ \$575|iaido\ allowance\ benefit\ twice\ a\ month|iaido\ allowance\ benefits\ twice\ a\ month|iaido\ allowance\ benefit\ twice\ a\ year|iaido\ allowance\ benefits\ twice\ a\ year|iaido\ allowance\ benefit\ once\ a\ month|iaido\ allowance\ benefits\ once\ a\ month|iaido\ allowance\ benefit\ once\ a\ year|iaido\ allowance\ benefits\ once\ a\ year|iaido\ allowance\ benefit\.\.|iaido\ allowance\ benefits\.\.|free\ iaido\-allowance\ benefit|free\ iaido\-allowance\ benefits|includes\ iaido\-allowance\ benefit|includes\ iaido\-allowance\ benefits|with\ iaido\-allowance\ benefit|with\ iaido\-allowance\ benefits|our\ iaido\-allowance\ benefit|our\ iaido\-allowance\ benefits|your\ iaido\-allowance\ benefit|your\ iaido\-allowance\ benefits|a\ iaido\-allowance\ benefits|the\ iaido\-allowance\ benefit|monthly\ iaido\-allowance\ benefit|monthly\ iaido\-allowance\ benefits|annual\ iaido\-allowance\ benefit|annual\ iaido\-allowance\ benefits|generous\ iaido\-allowance\ benefit|generous\ iaido\-allowance\ benefits|paid\ iaido\-allowance\ benefit|paid\ iaido\-allowance\ benefits|iaido\-allowance\ benefits\ for\ employees|iaido\-allowance\ benefits\ for\ all\ staff|iaido\-allowance\ benefits\ for\ all\ employees|iaido\-allowance\ benefits\ for\ team|iaido\-allowance\ benefit\ for\ volunteers|iaido\-allowance\ benefits\ for\ volunteers|iaido\-allowance\ benefit\ for\ workers|iaido\-allowance\ benefits\ for\ workers|iaido\-allowance\ benefit\ for\ everyone|iaido\-allowance\ benefits\ for\ everyone|iaido\-allowance\ benefit\ for\ team\ members|iaido\-allowance\ benefits\ for\ team\ members|iaido\-allowance\ benefit\ for\ colleagues|iaido\-allowance\ benefits\ for\ colleagues|iaido\-allowance\ benefit\ for\ contractors|iaido\-allowance\ benefits\ for\ contractors|iaido\-allowance\ benefit\ for\ interns|iaido\-allowance\ benefits\ for\ interns|iaido\-allowance\ benefit\ package|iaido\-allowance\ benefits\ package|iaido\-allowance\ benefit\ scheme|iaido\-allowance\ benefits\ scheme|iaido\-allowance\ benefit\ policy|iaido\-allowance\ benefits\ policy|iaido\-allowance\ benefit\ perk|iaido\-allowance\ benefits\ perk|iaido\-allowance\ benefit\ options|iaido\-allowance\ benefits\ options|iaido\ allowance\ benefit\ \$3500|iaido\ allowance\ benefits\ \$3500|iaido\ allowance\ benefit\ worth\ \$3500|iaido\ allowance\ benefits\ worth\ \$3500|iaido\ allowance\ benefit\ up\ to\ \$3500|iaido\ allowance\ benefits\ up\ to\ \$3500|iaido\ allowance\ benefit\ \$625|iaido\ allowance\ benefits\ \$625|iaido\ allowance\ benefit\ \$675|iaido\ allowance\ benefits\ \$675|iaido\ allowance\ benefit\ for\ stepparents|iaido\ allowance\ benefits\ for\ stepparents|iaido\ allowance\ benefit\ for\ stepmothers|iaido\ allowance\ benefits\ for\ stepmothers|iaido\ allowance\ benefit\ for\ stepfathers|iaido\ allowance\ benefits\ for\ stepfathers|iaido\ allowance\ benefit\ for\ godparents|iaido\ allowance\ benefits\ for\ godparents|iaido\ allowance\ benefit\ for\ godmothers|iaido\ allowance\ benefits\ for\ godmothers|iaido\ allowance\ benefit\ for\ godfathers|iaido\ allowance\ benefits\ for\ godfathers|iaido\ allowance\ benefit\ for\ boyfriends|iaido\ allowance\ benefits\ for\ boyfriends|iaido\ allowance\ benefit\ for\ girlfriends|iaido\ allowance\ benefits\ for\ girlfriends|iaido\ allowance\ benefit\ marketplace|iaido\ allowance\ benefits\ marketplace|iaido\ allowance\ benefit\ store|iaido\ allowance\ benefits\ store|iaido\ allowance\ benefit\ shop|iaido\ allowance\ benefits\ shop|iaido\ allowance\ benefit\ catalog|iaido\ allowance\ benefits\ catalog|iaido\ allowance\ benefit\ catalogue|iaido\ allowance\ benefits\ catalogue|iaido\ allowance\ benefit\ directory|iaido\ allowance\ benefits\ directory|iaido\ allowance\ benefit\ guide|iaido\ allowance\ benefits\ guide|iaido\ allowance\ benefit\ handbook|iaido\ allowance\ benefits\ handbook|iaido\ allowance\ benefit\ every\ other\ month|iaido\ allowance\ benefits\ every\ other\ month|iaido\ allowance\ benefit\ every\ other\ year|iaido\ allowance\ benefits\ every\ other\ year|iaido\ allowance\ benefit\ every\ other\ week|iaido\ allowance\ benefits\ every\ other\ week|iaido\ allowance\ benefit\ twice\ weekly|iaido\ allowance\ benefits\ twice\ weekly|iaido\ allowance\ benefit\ twice\ monthly|iaido\ allowance\ benefits\ twice\ monthly|iaido\ allowance\ benefit\ twice\ yearly|iaido\ allowance\ benefits\ twice\ yearly|iaido\ allowance\ benefit\ once\ weekly|iaido\ allowance\ benefits\ once\ weekly|iaido\ allowance\ benefits\.\.\.|"iaido\ allowance\ benefit"|"iaido\ allowance\ benefits"|'iaido\ allowance\ benefit'|'iaido\ allowance\ benefits'|“iaido\ allowance\ benefit”|“iaido\ allowance\ benefits”|‘iaido\ allowance\ benefit’|‘iaido\ allowance\ benefits’|\[iaido\ allowance\ benefit\]|\[iaido\ allowance\ benefits\]|\{iaido\ allowance\ benefit\}|\{iaido\ allowance\ benefits\}|«iaido\ allowance\ benefit»|«iaido\ allowance\ benefits»|\(iaido\ allowance\ benefit|\(iaido\ allowance\ benefits|\[iaido\ allowance\ benefit|\[iaido\ allowance\ benefits|iaido​\ allowance\ benefit|iaido​\ allowance\ benefits|iaido\ allowance\ bene​fit|iaido\ allowance\ bene​fits|iaido‌\ allowance\ benefit|iaido‌\ allowance\ benefits|iaido\ allowance\ bene‌fit|iaido\ allowance\ bene‌fits|iaido‍\ allowance\ benefit|iaido‍\ allowance\ benefits|iaido\ allowance\ bene‍fit|iaido\ allowance\ bene‍fits|iaido­\ allowance\ benefit|iaido­\ allowance\ benefits|iaido\ allowance\ bene­fit|iaido\ allowance\ bene­fits|iaido⁠\ allowance\ benefit|iaido⁠\ allowance\ benefits|iaido\ allowance\ bene⁠fit|iaido\ allowance\ bene⁠fits|iaido﻿\ allowance\ benefit|iaido﻿\ allowance\ benefits|iaido\ allowance\ bene﻿fit|iaido\ allowance\ bene﻿fits|iaido\ allowance\ benefit\ \&\ perks|iaido\ allowance\ benefits\ \&\ perks|iaido\ allowance\ benefit\ \+\ perks|iaido\ allowance\ benefits\ \+\ perks|iaido\ allowance\ benefit\ \&\ benefits|iaido\ allowance\ benefits\ \&\ benefits|iaido\ allowance\ benefit\ \+\ benefits|iaido\ allowance\ benefits\ \+\ benefits|iaido\ allowance\ benefit\ \&\ extras|iaido\ allowance\ benefits\ \&\ extras|iaido\ allowance\ benefit\ \+\ extras|iaido\ allowance\ benefits\ \+\ extras|plus\ iaido\ allowance\ benefit|plus\ iaido\ allowance\ benefits|plus\ iaido\ allowance\ benefit\ program|plus\ iaido\ allowance\ benefits\ program|also\ iaido\ allowance\ benefit|also\ iaido\ allowance\ benefits|also\ iaido\ allowance\ benefit\ program|also\ iaido\ allowance\ benefits\ program|our\ iaido\ allowance\ benefit\ scheme|our\ iaido\ allowance\ benefits\ scheme|our\ iaido\ allowance\ benefit\ perk|our\ iaido\ allowance\ benefits\ perk|your\ iaido\ allowance\ benefits\ program|your\ iaido\ allowance\ benefits\ plan|your\ iaido\ allowance\ benefit\ package|your\ iaido\ allowance\ benefits\ package|your\ iaido\ allowance\ benefit\ scheme|your\ iaido\ allowance\ benefits\ scheme|your\ iaido\ allowance\ benefit\ perk|your\ iaido\ allowance\ benefits\ perk|the\ iaido\ allowance\ benefits\ program|the\ iaido\ allowance\ benefits\ scheme|the\ iaido\ allowance\ benefits\ perk|a\ iaido\ allowance\ benefits\ scheme|a\ iaido\ allowance\ benefits\ perk|free\ iaido\ allowance\ benefit\ package|free\ iaido\ allowance\ benefits\ package|free\ iaido\ allowance\ benefit\ scheme|free\ iaido\ allowance\ benefits\ scheme|free\ iaido\ allowance\ benefit\ perk|free\ iaido\ allowance\ benefits\ perk|staff\ iaido\ allowance\ benefits\ program|staff\ iaido\ allowance\ benefit\ plan|staff\ iaido\ allowance\ benefits\ plan|staff\ iaido\ allowance\ benefit\ package|staff\ iaido\ allowance\ benefits\ package|staff\ iaido\ allowance\ benefit\ scheme|staff\ iaido\ allowance\ benefits\ scheme|staff\ iaido\ allowance\ benefit\ perk|staff\ iaido\ allowance\ benefits\ perk|employee\ iaido\ allowance\ benefits\ plan|employee\ iaido\ allowance\ benefit\ package|employee\ iaido\ allowance\ benefits\ package|employee\ iaido\ allowance\ benefit\ scheme|employee\ iaido\ allowance\ benefits\ scheme|employee\ iaido\ allowance\ benefit\ perk|employee\ iaido\ allowance\ benefits\ perk|monthly\ iaido\ allowance\ benefit\ scheme|monthly\ iaido\ allowance\ benefits\ scheme|monthly\ iaido\ allowance\ benefit\ perk|monthly\ iaido\ allowance\ benefits\ perk|annual\ iaido\ allowance\ benefits\ program|annual\ iaido\ allowance\ benefits\ plan|annual\ iaido\ allowance\ benefits\ package|annual\ iaido\ allowance\ benefit\ scheme|annual\ iaido\ allowance\ benefits\ scheme|annual\ iaido\ allowance\ benefit\ perk|annual\ iaido\ allowance\ benefits\ perk|generous\ iaido\ allowance\ benefits\ plan|generous\ iaido\ allowance\ benefits\ package|generous\ iaido\ allowance\ benefit\ scheme|generous\ iaido\ allowance\ benefits\ scheme|generous\ iaido\ allowance\ benefit\ perk|generous\ iaido\ allowance\ benefits\ perk|paid\ iaido\ allowance\ benefit\ program|paid\ iaido\ allowance\ benefits\ program|paid\ iaido\ allowance\ benefit\ plan|paid\ iaido\ allowance\ benefits\ plan|paid\ iaido\ allowance\ benefit\ package|paid\ iaido\ allowance\ benefits\ package|paid\ iaido\ allowance\ benefit\ scheme|paid\ iaido\ allowance\ benefits\ scheme|paid\ iaido\ allowance\ benefit\ perk|paid\ iaido\ allowance\ benefits\ perk|includes\ iaido\ allowance\ benefits\ program|includes\ iaido\ allowance\ benefit\ plan|includes\ iaido\ allowance\ benefits\ plan|includes\ iaido\ allowance\ benefit\ package|includes\ iaido\ allowance\ benefits\ package|includes\ iaido\ allowance\ benefit\ scheme|includes\ iaido\ allowance\ benefits\ scheme|includes\ iaido\ allowance\ benefit\ perk|includes\ iaido\ allowance\ benefits\ perk|with\ iaido\ allowance\ benefit\ program|with\ iaido\ allowance\ benefits\ program|with\ iaido\ allowance\ benefit\ plan|with\ iaido\ allowance\ benefits\ plan|with\ iaido\ allowance\ benefit\ package|with\ iaido\ allowance\ benefits\ package|with\ iaido\ allowance\ benefit\ scheme|with\ iaido\ allowance\ benefits\ scheme|with\ iaido\ allowance\ benefit\ perk|with\ iaido\ allowance\ benefits\ perk|iaido\ allowance\ benefit\ for\ fiances|iaido\ allowance\ benefits\ for\ fiances|iaido\ allowance\ benefit\ for\ fiancees|iaido\ allowance\ benefits\ for\ fiancees|iaido\ allowance\ benefit\ for\ roommates|iaido\ allowance\ benefits\ for\ roommates|iaido\ allowance\ benefit\ for\ housemates|iaido\ allowance\ benefits\ for\ housemates|iaido\ allowance\ benefit\ for\ neighbors|iaido\ allowance\ benefits\ for\ neighbors|iaido\ allowance\ benefit\ for\ neighbours|iaido\ allowance\ benefits\ for\ neighbours|iaido\ allowance\ benefit\ for\ guests|iaido\ allowance\ benefits\ for\ guests|iaido\ allowance\ benefit\ for\ visitors|iaido\ allowance\ benefits\ for\ visitors|iaido\ allowance\ benefit\ lounge|iaido\ allowance\ benefits\ lounge|iaido\ allowance\ benefit\ room|iaido\ allowance\ benefits\ room|iaido\ allowance\ benefit\ space|iaido\ allowance\ benefits\ space|iaido\ allowance\ benefit\ area|iaido\ allowance\ benefits\ area|iaido\ allowance\ benefit\ zone|iaido\ allowance\ benefits\ zone|iaido\ allowance\ benefit\ corner|iaido\ allowance\ benefits\ corner|iaido\ allowance\ benefit\ hub|iaido\ allowance\ benefits\ hub|iaido\ allowance\ benefit\ club|iaido\ allowance\ benefits\ club|iaido\ allowance\ benefit\ \$4000|iaido\ allowance\ benefits\ \$4000|iaido\ allowance\ benefit\ worth\ \$4000|iaido\ allowance\ benefits\ worth\ \$4000|iaido\ allowance\ benefit\ up\ to\ \$4000|iaido\ allowance\ benefits\ up\ to\ \$4000|iaido\ allowance\ benefit\ \$725|iaido\ allowance\ benefits\ \$725|iaido\ allowance\ benefit\ \$775|iaido\ allowance\ benefits\ \$775|iaido\ allowance\ benefit\ every\ fortnight|iaido\ allowance\ benefits\ every\ fortnight|iaido\ allowance\ benefit\ fortnightly|iaido\ allowance\ benefits\ fortnightly|iaido\ allowance\ benefit\ biweekly|iaido\ allowance\ benefits\ biweekly|iaido\ allowance\ benefit\ every\ two\ weeks|iaido\ allowance\ benefits\ every\ two\ weeks|iaido\ allowance\ benefit\ every\ two\ months|iaido\ allowance\ benefits\ every\ two\ months|iaido\ allowance\ benefit\~|iaido\ allowance\ benefits\~|iaido\ allowance\ benefit\*|iaido\ allowance\ benefits\*|iaido\ allowance\ benefit\ for\ landlords|iaido\ allowance\ benefits\ for\ landlords|iaido\ allowance\ benefit\ for\ landladies|iaido\ allowance\ benefits\ for\ landladies|iaido\ allowance\ benefit\ for\ tenants|iaido\ allowance\ benefits\ for\ tenants|iaido\ allowance\ benefit\ for\ renters|iaido\ allowance\ benefits\ for\ renters|iaido\ allowance\ benefit\ for\ homeowners|iaido\ allowance\ benefits\ for\ homeowners|iaido\ allowance\ benefit\ for\ residents|iaido\ allowance\ benefits\ for\ residents|iaido\ allowance\ benefit\ for\ occupants|iaido\ allowance\ benefits\ for\ occupants|iaido\ allowance\ benefit\ for\ dwellers|iaido\ allowance\ benefits\ for\ dwellers|iaido\ allowance\ benefit\ for\ lodgers|iaido\ allowance\ benefits\ for\ lodgers|iaido\ allowance\ benefit\ for\ boarders|iaido\ allowance\ benefits\ for\ boarders|iaido\ allowance\ benefit\ arena|iaido\ allowance\ benefits\ arena|iaido\ allowance\ benefit\ stadium|iaido\ allowance\ benefits\ stadium|iaido\ allowance\ benefit\ venue|iaido\ allowance\ benefits\ venue|iaido\ allowance\ benefit\ campus|iaido\ allowance\ benefits\ campus|iaido\ allowance\ benefit\ facility|iaido\ allowance\ benefits\ facility|iaido\ allowance\ benefit\ complex|iaido\ allowance\ benefits\ complex|iaido\ allowance\ benefit\ pavilion|iaido\ allowance\ benefits\ pavilion|iaido\ allowance\ benefit\ terrace|iaido\ allowance\ benefits\ terrace|iaido\ allowance\ benefit\ balcony|iaido\ allowance\ benefits\ balcony|iaido\ allowance\ benefit\ deck|iaido\ allowance\ benefits\ deck|iaido\ allowance\ benefit\ patio|iaido\ allowance\ benefits\ patio|iaido\ allowance\ benefit\ \$4500|iaido\ allowance\ benefits\ \$4500|iaido\ allowance\ benefit\ worth\ \$4500|iaido\ allowance\ benefits\ worth\ \$4500|iaido\ allowance\ benefit\ up\ to\ \$4500|iaido\ allowance\ benefits\ up\ to\ \$4500|iaido\ allowance\ benefit\ \$825|iaido\ allowance\ benefits\ \$825|iaido\ allowance\ benefit\ \$875|iaido\ allowance\ benefits\ \$875|iaido\ allowance\ benefit\ each\ quarter|iaido\ allowance\ benefits\ each\ quarter|iaido\ allowance\ benefit\ per\ quarter|iaido\ allowance\ benefits\ per\ quarter|iaido\ allowance\ benefit\ every\ semester|iaido\ allowance\ benefits\ every\ semester|iaido\ allowance\ benefit\ each\ semester|iaido\ allowance\ benefits\ each\ semester|iaido\ allowance\ benefit\ per\ semester|iaido\ allowance\ benefits\ per\ semester|iaido\ allowance\ benefit\ every\ trimester|iaido\ allowance\ benefits\ every\ trimester|iaido\ allowance\ benefit\^|iaido\ allowance\ benefits\^|iaido\ allowance\ benefit\#|iaido\ allowance\ benefits\#|iaido\ allowance\ benefit@|iaido\ allowance\ benefits@|•iaido\ allowance\ benefit|•iaido\ allowance\ benefits|\*\ iaido\ allowance\ benefit|\*\ iaido\ allowance\ benefits|>\ iaido\ allowance\ benefit|>\ iaido\ allowance\ benefits|—\ iaido\ allowance\ benefit|—\ iaido\ allowance\ benefits|–\ iaido\ allowance\ benefit|–\ iaido\ allowance\ benefits|enjoy\ iaido\ allowance\ benefit|enjoy\ iaido\ allowance\ benefits|enjoy\ iaido\ allowance\ benefit\ program|enjoy\ iaido\ allowance\ benefits\ program|get\ iaido\ allowance\ benefit|get\ iaido\ allowance\ benefits|get\ iaido\ allowance\ benefit\ program|get\ iaido\ allowance\ benefits\ program|receive\ iaido\ allowance\ benefit|receive\ iaido\ allowance\ benefits|receive\ iaido\ allowance\ benefit\ program|receive\ iaido\ allowance\ benefits\ program|offering\ iaido\ allowance\ benefit|offering\ iaido\ allowance\ benefits|offering\ iaido\ allowance\ benefit\ program|offering\ iaido\ allowance\ benefits\ program|providing\ iaido\ allowance\ benefit|providing\ iaido\ allowance\ benefits|providing\ iaido\ allowance\ benefit\ program|providing\ iaido\ allowance\ benefits\ program|featuring\ iaido\ allowance\ benefit|featuring\ iaido\ allowance\ benefits|featuring\ iaido\ allowance\ benefit\ program|featuring\ iaido\ allowance\ benefits\ program|iaido\ allowance\ benefit\ \&\ rewards|iaido\ allowance\ benefits\ \&\ rewards|iaido\ allowance\ benefit\ \+\ rewards|iaido\ allowance\ benefits\ \+\ rewards|iaido\ allowance\ benefit\ \&\ savings|iaido\ allowance\ benefits\ \&\ savings|iaido\ allowance\ benefit\ \+\ savings|iaido\ allowance\ benefits\ \+\ savings|iaido\ allowance\ benefit\ \&\ discounts|iaido\ allowance\ benefits\ \&\ discounts|iaido\ allowance\ benefit\ \+\ discounts|iaido\ allowance\ benefits\ \+\ discounts|‹iaido\ allowance\ benefit›|‹iaido\ allowance\ benefits›|„iaido\ allowance\ benefit“|„iaido\ allowance\ benefits“|〈iaido\ allowance\ benefit〉|〈iaido\ allowance\ benefits〉|​iaido\ allowance\ benefit|​iaido\ allowance\ benefits|iaido\ allowance\ benefit​|iaido\ allowance\ benefits​|⁠iaido\ allowance\ benefit|⁠iaido\ allowance\ benefits|iaido\ allowance\ benefit⁠|iaido\ allowance\ benefits⁠|﻿iaido\ allowance\ benefit|﻿iaido\ allowance\ benefits|iaido\ allowance\ benefit﻿|iaido\ allowance\ benefits﻿|great\ iaido\ allowance\ benefit|great\ iaido\ allowance\ benefits|great\ iaido\ allowance\ benefit\ program|discounted\ iaido\ allowance\ benefit|discounted\ iaido\ allowance\ benefits|discounted\ iaido\ allowance\ benefit\ program|employer\-paid\ iaido\ allowance\ benefit|employer\-paid\ iaido\ allowance\ benefits|employer\-paid\ iaido\ allowance\ benefit\ program|company\-paid\ iaido\ allowance\ benefit|company\-paid\ iaido\ allowance\ benefits|company\-paid\ iaido\ allowance\ benefit\ program|exclusive\ iaido\ allowance\ benefit|exclusive\ iaido\ allowance\ benefits|exclusive\ iaido\ allowance\ benefit\ program|premium\ iaido\ allowance\ benefit|premium\ iaido\ allowance\ benefits|premium\ iaido\ allowance\ benefit\ program|iaido\ allowance\ benefit\ after\ probation|iaido\ allowance\ benefits\ after\ probation|iaido\ allowance\ benefit\ for\ part\-time\ employees|iaido\ allowance\ benefits\ for\ part\-time\ employees|iaido\ allowance\ benefit\ for\ full\-time\ employees|iaido\ allowance\ benefits\ for\ full\-time\ employees|iaido\ allowance\ benefit\?\?|iaido\ allowance\ benefits\?\?|iaido\ allowance\ benefits!\?|iaido\ allowance\ benefit\ for\ customers|iaido\ allowance\ benefits\ for\ customers|iaido\ allowance\ benefit\ for\ clients|iaido\ allowance\ benefits\ for\ clients|iaido\ allowance\ benefits\ for\ members|iaido\ allowance\ benefit\ for\ subscribers|iaido\ allowance\ benefits\ for\ subscribers|iaido\ allowance\ benefit\ for\ patrons|iaido\ allowance\ benefits\ for\ patrons|iaido\ allowance\ benefit\ for\ shoppers|iaido\ allowance\ benefits\ for\ shoppers|iaido\ allowance\ benefit\ for\ buyers|iaido\ allowance\ benefits\ for\ buyers|iaido\ allowance\ benefit\ for\ users|iaido\ allowance\ benefits\ for\ users|iaido\ allowance\ benefit\ studio|iaido\ allowance\ benefits\ studio|iaido\ allowance\ benefit\ gymnasium|iaido\ allowance\ benefits\ gymnasium|iaido\ allowance\ benefit\ courtyard|iaido\ allowance\ benefits\ courtyard|iaido\ allowance\ benefit\ garden|iaido\ allowance\ benefits\ garden|iaido\ allowance\ benefit\ rooftop|iaido\ allowance\ benefits\ rooftop|iaido\ allowance\ benefit\ clubhouse|iaido\ allowance\ benefits\ clubhouse|iaido\ allowance\ benefit\ lodge|iaido\ allowance\ benefits\ lodge|iaido\ allowance\ benefit\ resort|iaido\ allowance\ benefits\ resort|iaido\ allowance\ benefit\ \$5000|iaido\ allowance\ benefits\ \$5000|iaido\ allowance\ benefit\ worth\ \$5000|iaido\ allowance\ benefits\ worth\ \$5000|iaido\ allowance\ benefit\ up\ to\ \$5000|iaido\ allowance\ benefits\ up\ to\ \$5000|iaido\ allowance\ benefit\ \$925|iaido\ allowance\ benefits\ \$925|iaido\ allowance\ benefit\ \$975|iaido\ allowance\ benefits\ \$975|iaido\ allowance\ benefit\ per\ annum|iaido\ allowance\ benefits\ per\ annum|iaido\ allowance\ benefit\ each\ trimester|iaido\ allowance\ benefits\ each\ trimester|iaido\ allowance\ benefit\ per\ trimester|iaido\ allowance\ benefits\ per\ trimester|iaido\ allowance\ benefit\ every\ academic\ year|iaido\ allowance\ benefits\ every\ academic\ year|iaido\ allowance\ benefit\ each\ academic\ year|iaido\ allowance\ benefits\ each\ academic\ year|claim\ iaido\ allowance\ benefit|claim\ iaido\ allowance\ benefits|redeem\ iaido\ allowance\ benefit|redeem\ iaido\ allowance\ benefits|unlock\ iaido\ allowance\ benefit|unlock\ iaido\ allowance\ benefits|access\ iaido\ allowance\ benefit|access\ iaido\ allowance\ benefits|explore\ iaido\ allowance\ benefit|explore\ iaido\ allowance\ benefits|discover\ iaido\ allowance\ benefit|discover\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ \&\ bonuses|iaido\ allowance\ benefits\ \&\ bonuses|iaido\ allowance\ benefit\ \+\ bonuses|iaido\ allowance\ benefits\ \+\ bonuses|iaido\ allowance\ benefit\ \&\ offers|iaido\ allowance\ benefits\ \&\ offers|iaido\ allowance\ benefit\ \+\ offers|iaido\ allowance\ benefits\ \+\ offers|iaido\ allowance\ benefit\ \&\ deals|iaido\ allowance\ benefits\ \&\ deals|iaido\ allowance\ benefit\ \+\ deals|iaido\ allowance\ benefits\ \+\ deals|《iaido\ allowance\ benefit》|《iaido\ allowance\ benefits》|「iaido\ allowance\ benefit」|「iaido\ allowance\ benefits」|【iaido\ allowance\ benefit】|【iaido\ allowance\ benefits】|iaido\ allowance\ benefit%|iaido\ allowance\ benefits%|amazing\ iaido\ allowance\ benefit|amazing\ iaido\ allowance\ benefits|amazing\ iaido\ allowance\ benefit\ program|wonderful\ iaido\ allowance\ benefit|wonderful\ iaido\ allowance\ benefits|wonderful\ iaido\ allowance\ benefit\ program|outstanding\ iaido\ allowance\ benefit|outstanding\ iaido\ allowance\ benefits|outstanding\ iaido\ allowance\ benefit\ program|exceptional\ iaido\ allowance\ benefit|exceptional\ iaido\ allowance\ benefits|exceptional\ iaido\ allowance\ benefit\ program|special\ iaido\ allowance\ benefit|special\ iaido\ allowance\ benefits|special\ iaido\ allowance\ benefit\ program|unique\ iaido\ allowance\ benefit|unique\ iaido\ allowance\ benefits|unique\ iaido\ allowance\ benefit\ program|\$200\ iaido\ allowance\ benefit|\$200\ iaido\ allowance\ benefits|\$500\ iaido\ allowance\ benefit|\$500\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ up\ to\ \$500|iaido\ allowance\ benefits\ up\ to\ \$500|iaido\ allowance\ benefit\ on\ fridays|iaido\ allowance\ benefits\ on\ fridays|iaido\ allowance\ benefit\ on\ weekends|iaido\ allowance\ benefits\ on\ weekends|iaido\ allowance\ benefit\ every\ friday|iaido\ allowance\ benefit\ each\ friday|iaido\ allowance\ benefit\ for\ athletes|iaido\ allowance\ benefits\ for\ athletes|iaido\ allowance\ benefit\ for\ players|iaido\ allowance\ benefits\ for\ players|iaido\ allowance\ benefit\ for\ coaches|iaido\ allowance\ benefits\ for\ coaches|iaido\ allowance\ benefit\ for\ referees|iaido\ allowance\ benefits\ for\ referees|iaido\ allowance\ benefit\ for\ spectators|iaido\ allowance\ benefits\ for\ spectators|iaido\ allowance\ benefit\ for\ fans|iaido\ allowance\ benefits\ for\ fans|iaido\ allowance\ benefit\ for\ supporters|iaido\ allowance\ benefits\ for\ supporters|iaido\ allowance\ benefit\ field|iaido\ allowance\ benefits\ field|iaido\ allowance\ benefit\ court|iaido\ allowance\ benefits\ court|iaido\ allowance\ benefit\ pitch|iaido\ allowance\ benefits\ pitch|iaido\ allowance\ benefit\ rink|iaido\ allowance\ benefits\ rink|iaido\ allowance\ benefit\ pool|iaido\ allowance\ benefits\ pool|iaido\ allowance\ benefit\ track|iaido\ allowance\ benefits\ track|iaido\ allowance\ benefit\ trail|iaido\ allowance\ benefits\ trail|iaido\ allowance\ benefit\ beach|iaido\ allowance\ benefits\ beach|iaido\ allowance\ benefit\ \$5500|iaido\ allowance\ benefits\ \$5500|iaido\ allowance\ benefit\ worth\ \$5500|iaido\ allowance\ benefits\ worth\ \$5500|iaido\ allowance\ benefit\ up\ to\ \$5500|iaido\ allowance\ benefits\ up\ to\ \$5500|iaido\ allowance\ benefit\ \$1025|iaido\ allowance\ benefits\ \$1025|iaido\ allowance\ benefit\ \$1075|iaido\ allowance\ benefits\ \$1075|iaido\ allowance\ benefit\ each\ season|iaido\ allowance\ benefits\ each\ season|iaido\ allowance\ benefit\ per\ season|iaido\ allowance\ benefits\ per\ season|iaido\ allowance\ benefit\ every\ term|iaido\ allowance\ benefits\ every\ term|iaido\ allowance\ benefit\ each\ term|iaido\ allowance\ benefits\ each\ term|iaido\ allowance\ benefit\ per\ term|iaido\ allowance\ benefits\ per\ term|join\ iaido\ allowance\ benefit|join\ iaido\ allowance\ benefits|try\ iaido\ allowance\ benefit|try\ iaido\ allowance\ benefits|book\ iaido\ allowance\ benefit|book\ iaido\ allowance\ benefits|reserve\ iaido\ allowance\ benefit|reserve\ iaido\ allowance\ benefits|schedule\ iaido\ allowance\ benefit|schedule\ iaido\ allowance\ benefits|attend\ iaido\ allowance\ benefit|attend\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ \&\ prizes|iaido\ allowance\ benefits\ \&\ prizes|iaido\ allowance\ benefit\ \+\ prizes|iaido\ allowance\ benefits\ \+\ prizes|iaido\ allowance\ benefit\ \&\ gifts|iaido\ allowance\ benefits\ \&\ gifts|iaido\ allowance\ benefit\ \+\ gifts|iaido\ allowance\ benefits\ \+\ gifts|iaido\ allowance\ benefit\ \&\ treats|iaido\ allowance\ benefits\ \&\ treats|iaido\ allowance\ benefit\ \+\ treats|iaido\ allowance\ benefits\ \+\ treats|〔iaido\ allowance\ benefit〕|〔iaido\ allowance\ benefits〕|『iaido\ allowance\ benefit』|『iaido\ allowance\ benefits』|iaido\ allowance\ benefit_|iaido\ allowance\ benefits_|iaido\ allowance\ benefit>|iaido\ allowance\ benefits>|our\ weekly\ iaido\ allowance\ benefit|our\ weekly\ iaido\ allowance\ benefits|our\ monthly\ iaido\ allowance\ benefit|our\ monthly\ iaido\ allowance\ benefits|iaido\ allowance\ benefits\ of\ \$75|weekly\ iaido\ allowance\ benefits\ package|iaido\ allowance\ benefit\ for\ casual\ staff|iaido\ allowance\ benefits\ for\ casual\ staff|iaido\ allowance\ benefit\ for\ agency\ staff|iaido\ allowance\ benefits\ for\ agency\ staff|iaido\ allowance\ benefit\ for\ associates|iaido\ allowance\ benefits\ for\ associates|iaido\ allowance\ benefit\ for\ consultants|iaido\ allowance\ benefits\ for\ consultants|iaido\ allowance\ benefit\ for\ bar\ staff|iaido\ allowance\ benefits\ for\ bar\ staff|iaido\ allowance\ benefit\ for\ leadership|iaido\ allowance\ benefits\ for\ leadership|iaido\ allowance\ benefit\ for\ supervisors|iaido\ allowance\ benefits\ for\ supervisors|iaido\ allowance\ benefit\ of\ 200\ dollars|iaido\ allowance\ benefits\ of\ 200\ dollars|iaido\ allowance\ benefit\ for\ employees\ only|iaido\ allowance\ benefits\ for\ employees\ only|iaido\ allowance\ benefit\ up\ to\ \$50|iaido\ allowance\ benefits\ up\ to\ \$50|iaido\ allowance\ benefit\ \$50|iaido\ allowance\ benefits\ \$50|iaido\ allowance\ benefit\ \-\ free|iaido\ allowance\ benefits\ \-\ free|iaido\ allowance\ benefit\ starting\ now|iaido\ allowance\ benefits\ starting\ now|unlimited\ iaido\ allowance\ benefit|unlimited\ iaido\ allowance\ benefits|unlimited\ iaido\ allowance\ benefit\ program|full\ iaido\ allowance\ benefit|full\ iaido\ allowance\ benefits|full\ iaido\ allowance\ benefit\ program|comprehensive\ iaido\ allowance\ benefit|comprehensive\ iaido\ allowance\ benefits|comprehensive\ iaido\ allowance\ benefit\ program|onsite\ iaido\ allowance\ benefit|onsite\ iaido\ allowance\ benefits|onsite\ iaido\ allowance\ benefit\ program|on\-site\ iaido\ allowance\ benefit|on\-site\ iaido\ allowance\ benefits|on\-site\ iaido\ allowance\ benefit\ program|iaido\ allowance\ benefit\ programme|iaido\ allowance\ benefits\ programme|iaido\ allowance\ benefit\ programmes|iaido\ allowance\ benefit\ \(annual\)|iaido\ allowance\ benefits\ \(annual\)|iaido\ allowance\ benefit\ covered|iaido\ allowance\ benefits\ covered|iaido\ allowance\ benefit\ upon\ joining|iaido\ allowance\ benefits\ upon\ joining|iaido\ allowance\ benefit\ on\ joining|iaido\ allowance\ benefit\ when\ you\ join|iaido\ allowance\ benefit\ program:|iaido\ allowance\ benefit\ program\?|iaido\ allowance\ benefits\ program:|\*\*iaido\ allowance\ benefit\ program\*\*|\*iaido\ allowance\ benefit\ program\*|iaido\ allowance\ benefit\ deals|iaido\ allowance\ benefit\ offers|iaido\ allowance\ benefits\ deals|iaido\ allowance\ benefits\ offers|iaido\ allowance\ benefit\ included\?|iaido\ allowance\ benefits\ included\?|iaido\ allowance\ benefit\ guaranteed|iaido\ allowance\ benefits\ guaranteed|iaido\ allowance\ benefit\ on\ us|iaido\ allowance\ benefits\ on\ us|iaido\ allowance\ benefit\ too|iaido\ allowance\ benefits\ too|iaido\ allowance\ benefit\ in\ pay|iaido\ allowance\ benefits\ in\ pay|iaido\ allowance\ benefit\ \(level\ 2\)|iaido\ allowance\ benefits\ \(level\ 2\)|iaido\ allowance\ benefit\ level\ 2|iaido\ allowance\ benefits\ level\ 2|iaido\ allowance\ benefit\ \(level\ 3\)|iaido\ allowance\ benefit\ level\ 3|iaido\ allowance\ benefit\ \(optional\)|iaido\ allowance\ benefits\ \(optional\)|iaido\ allowance\ benefit\ \(voluntary\)|iaido\ allowance\ benefits\ \(voluntary\)|iaido\ allowance\ benefit\ \(elective\)|iaido\ allowance\ benefits\ \(elective\)|iaido\ allowance\ benefit\ \(extra\)|iaido\ allowance\ benefits\ \(extra\)|iaido\ allowance\ benefit\ \(bonus\)|iaido\ allowance\ benefits\ \(bonus\)|iaido\ allowance\ benefit\ \(additional\)|iaido\ allowance\ benefits\ \(additional\)|iaido\ allowance\ benefit\ \(available\)|iaido\ allowance\ benefits\ \(available\)|iaido\ allowance\ benefit\ \(offered\)|iaido\ allowance\ benefits\ \(offered\)|iaido\ allowance\ benefit\ \(provided\)|iaido\ allowance\ benefits\ \(provided\)|iaido\ allowance\ benefit\ \(complimentary\)|iaido\ allowance\ benefits\ \(complimentary\)|iaido\ allowance\ benefit\ \(free\ of\ charge\)|iaido\ allowance\ benefits\ \(free\ of\ charge\)|iaido\ allowance\ benefit\ \(at\ no\ cost\)|iaido\ allowance\ benefits\ \(at\ no\ cost\)|iaido\ allowance\ benefit\ \(where\ applicable\)|iaido\ allowance\ benefits\ \(where\ applicable\)|iaido\ allowance\ benefit\ \(subject\ to\ availability\)|iaido\ allowance\ benefits\ \(subject\ to\ availability\)|iaido\ allowance\ benefit\ \(terms\ apply\)|iaido\ allowance\ benefits\ \(terms\ apply\)|iaido\ allowance\ benefit\ optional|iaido\ allowance\ benefits\ optional|optional\ iaido\ allowance\ benefit|optional\ iaido\ allowance\ benefits|iaido\ allowance\ optional\ benefit|iaido\ allowance\ optional\ benefits|iaido\ allowance\ benefit\ as\ an\ extra|iaido\ allowance\ benefits\ as\ an\ extra|iaido\ allowance\ benefit\ as\ a\ bonus|iaido\ allowance\ benefits\ as\ a\ bonus|iaido\ allowance\ benefit\ where\ applicable|iaido\ allowance\ benefits\ where\ applicable|iaido\ allowance\ benefit\ subject\ to\ availability|iaido\ allowance\ benefits\ subject\ to\ availability|iaido\ allowance\ benefit\ terms\ apply|iaido\ allowance\ benefits\ terms\ apply|iaido\ allowance\ benefit\ at\ no\ extra\ cost|iaido\ allowance\ benefits\ at\ no\ extra\ cost|iaido\ allowance\ benefit\ free\ of\ charge|iaido\ allowance\ benefits\ free\ of\ charge|iaido\ allowance\ benefit\ at\ no\ charge|iaido\ allowance\ benefits\ at\ no\ charge|iaido\ allowance\ benefit\ as\ part\ of\ compensation|iaido\ allowance\ benefits\ as\ part\ of\ compensation|iaido\ allowance\ benefit\ available\ now|iaido\ allowance\ benefits\ available\ now|iaido\ allowance\ benefit\ to\ employees|iaido\ allowance\ benefits\ to\ employees|iaido\ allowance\ benefit\ offering|iaido\ allowance\ benefits\ offering|iaido\ allowance\ benefit\ as\ well|iaido\ allowance\ benefits\ as\ well|iaido\ allowance\ benefit\ daily|iaido\ allowance\ benefits\ daily|iaido\ allowance\ benefit\ at\ work|iaido\ allowance\ benefits\ at\ work|iaido\ allowance\ benefit\ on\ site|iaido\ allowance\ benefits\ on\ site|iaido\ allowance\ benefit\ program\ at\ work|iaido\ allowance\ benefit\ program\ on\ site|iaido\ allowance\ benefit—included|iaido\ allowance\ benefits—included|iaido\ allowance\ benefit\ \&\ program|iaido\ allowance\ benefits\ \&\ program|iaido\ allowance\ benefit\ \(no\ cost\)|iaido\ allowance\ benefits\ \(no\ cost\)|iaido\ allowance\ benefit\ for\ the\ season|iaido\ allowance\ benefits\ for\ the\ season|iaido\ allowance\ benefit\ annual|iaido\ allowance\ benefits\ annual|eligible\ for\ iaido\ allowance\ benefit|eligible\ for\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ eligible|iaido\ allowance\ benefits\ eligible|free\ iaido\ allowance\ benefit\ \(optional\)|free\ iaido\ allowance\ benefits\ \(optional\)|iaido\ allowance\ benefit\ \(perk\)|iaido\ allowance\ benefits\ \(perk\)|iaido\ allowance\ benefit\ \(yearly\)|iaido\ allowance\ benefits\ \(yearly\)|iaido\ allowance\ benefit\ \(seasonal\)|iaido\ allowance\ benefits\ \(seasonal\)|iaido\ allowance\ benefit\ \(unlimited\)|iaido\ allowance\ benefits\ \(unlimited\)|iaido\ allowance\ benefit\ \(for\ all\)|iaido\ allowance\ benefits\ \(for\ all\)|iaido\ allowance\ benefit\ \(season\)|iaido\ allowance\ benefits\ \(season\)|iaido\ allowance\ benefit\ for\ cousin|iaido\ allowance\ benefits\ for\ cousin|iaido\ allowance\ benefit\ for\ son|iaido\ allowance\ benefits\ for\ son|iaido\ allowance\ benefit\ for\ daughter|iaido\ allowance\ benefits\ for\ daughter|iaido\ allowance\ benefit\ for\ brother|iaido\ allowance\ benefits\ for\ brother|iaido\ allowance\ benefit\ for\ sister|iaido\ allowance\ benefits\ for\ sister|iaido\ allowance\ benefit\ for\ husband|iaido\ allowance\ benefits\ for\ husband|iaido\ allowance\ benefit\ for\ wife|iaido\ allowance\ benefits\ for\ wife|iaido\ allowance\ benefit\ for\ niece|iaido\ allowance\ benefits\ for\ niece|iaido\ allowance\ benefit\ for\ nephew|iaido\ allowance\ benefits\ for\ nephew|iaido\ allowance\ benefit\ for\ uncle|iaido\ allowance\ benefits\ for\ uncle|iaido\ allowance\ benefit\ for\ aunt|iaido\ allowance\ benefits\ for\ aunt|iaido\ allowance\ benefit\ for\ grandchild|iaido\ allowance\ benefits\ for\ grandchild|iaido\ allowance\ benefit\ for\ sibling|iaido\ allowance\ benefits\ for\ sibling|iaido\ allowance\ benefit\ for\ parent|iaido\ allowance\ benefits\ for\ parent|iaido\ allowance\ benefit\ for\ mother|iaido\ allowance\ benefits\ for\ mother|iaido\ allowance\ benefit\ for\ father|iaido\ allowance\ benefits\ for\ father|iaido\ allowance\ benefit\ for\ child|iaido\ allowance\ benefits\ for\ child|iaido\ allowance\ benefit\ for\ spouse|iaido\ allowance\ benefits\ for\ spouse|iaido\ allowance\ benefit\ for\ partner|iaido\ allowance\ benefits\ for\ partner|iaido\ allowance\ benefit\ for\ dependent|iaido\ allowance\ benefits\ for\ dependent|iaido\ allowance\ benefit\ for\ retiree|iaido\ allowance\ benefits\ for\ retiree|iaido\ allowance\ benefit\ for\ veteran|iaido\ allowance\ benefits\ for\ veteran|iaido\ allowance\ benefit\ for\ senior|iaido\ allowance\ benefits\ for\ senior|iaido\ allowance\ benefit\ for\ grandparent|iaido\ allowance\ benefits\ for\ grandparent|iaido\ allowance\ benefit\ for\ toddler|iaido\ allowance\ benefits\ for\ toddler|iaido\ allowance\ benefit\ for\ infant|iaido\ allowance\ benefits\ for\ infant|iaido\ allowance\ benefit\ for\ baby|iaido\ allowance\ benefits\ for\ baby|iaido\ allowance\ benefit\ for\ teen|iaido\ allowance\ benefits\ for\ teen|iaido\ allowance\ benefit\ for\ teenager|iaido\ allowance\ benefits\ for\ teenager|iaido\ allowance\ benefit\ for\ adult|iaido\ allowance\ benefits\ for\ adult|iaido\ allowance\ benefit\ for\ woman|iaido\ allowance\ benefits\ for\ woman|iaido\ allowance\ benefit\ for\ man|iaido\ allowance\ benefits\ for\ man|iaido\ allowance\ benefit\ for\ girl|iaido\ allowance\ benefits\ for\ girl|iaido\ allowance\ benefit\ for\ boy|iaido\ allowance\ benefits\ for\ boy|iaido\ allowance\ benefit\ for\ your\ family|iaido\ allowance\ benefits\ for\ your\ family|iaido\ allowance\ benefit\ for\ family|iaido\ allowance\ benefits\ for\ family|iaido\ allowance\ benefit\ for\ your\ friends|iaido\ allowance\ benefits\ for\ your\ friends|iaido\ allowance\ benefit\ program\ included|iaido\ allowance\ benefits\ program\ included|iaido\ allowance\ benefit\ package\ included|iaido\ allowance\ benefits\ package\ included|iaido\ allowance\ benefit\ plan\ included|iaido\ allowance\ benefits\ plan\ included|iaido\ allowance\ benefit\ for\ coworkers|iaido\ allowance\ benefits\ for\ coworkers|iaido\ allowance\ benefit\ for\ co\-workers|iaido\ allowance\ benefits\ for\ co\-workers|iaido\ allowance\ benefit\ for\ coworker|iaido\ allowance\ benefits\ for\ coworker|iaido\ allowance\ benefit\ tomorrow|iaido\ allowance\ benefits\ tomorrow|iaido\ allowance\ benefit\ forever|iaido\ allowance\ benefits\ forever|iaido\ allowance\ benefit\ plus|iaido\ allowance\ benefits\ plus|iaido\ allowance\ benefit\ tonight|iaido\ allowance\ benefits\ tonight|iaido\ allowance\ benefit\ always|iaido\ allowance\ benefits\ always|iaido\ allowance\ benefit\ gym|iaido\ allowance\ benefits\ gym|iaido\ allowance\ benefit\ \(gym\)|iaido\ allowance\ benefits\ \(gym\)|iaido\ allowance\ benefit\ for\ friend|iaido\ allowance\ benefits\ for\ friend|iaido\ allowance\ benefit\ for\ friends|iaido\ allowance\ benefits\ for\ friends|iaido\ allowance\ benefit\ for\ grandma|iaido\ allowance\ benefits\ for\ grandma|iaido\ allowance\ benefit\ for\ grandpa|iaido\ allowance\ benefits\ for\ grandpa|iaido\ allowance\ benefit\ for\ roommate|iaido\ allowance\ benefits\ for\ roommate|iaido\ allowance\ benefit\ for\ boyfriend|iaido\ allowance\ benefits\ for\ boyfriend|iaido\ allowance\ benefit\ for\ girlfriend|iaido\ allowance\ benefits\ for\ girlfriend|iaido\ allowance\ benefit\ of\ \$650|iaido\ allowance\ benefits\ of\ \$650|iaido\ allowance\ benefit\ worth\ \$650|iaido\ allowance\ benefits\ worth\ \$650|iaido\ allowance\ benefit\ up\ to\ \$650|iaido\ allowance\ benefits\ up\ to\ \$650|iaido\ allowance\ benefit\ \$650|iaido\ allowance\ benefits\ \$650|iaido\ allowance\ benefit\ of\ \$750|iaido\ allowance\ benefits\ of\ \$750|iaido\ allowance\ benefit\ worth\ \$750|iaido\ allowance\ benefits\ worth\ \$750|iaido\ allowance\ benefit\ up\ to\ \$750|iaido\ allowance\ benefits\ up\ to\ \$750|iaido\ allowance\ benefit\ \$750|iaido\ allowance\ benefits\ \$750|iaido\ allowance\ benefit\ of\ \$850|iaido\ allowance\ benefits\ of\ \$850|iaido\ allowance\ benefit\ worth\ \$850|iaido\ allowance\ benefits\ worth\ \$850|iaido\ allowance\ benefit\ up\ to\ \$850|iaido\ allowance\ benefits\ up\ to\ \$850|iaido\ allowance\ benefit\ \$850|iaido\ allowance\ benefits\ \$850|iaido\ allowance\ benefit\ \(pool\)|iaido\ allowance\ benefits\ \(pool\)|iaido\ allowance\ benefit\ \(court\)|iaido\ allowance\ benefits\ \(court\)|iaido\ allowance\ benefit\ \(field\)|iaido\ allowance\ benefits\ \(field\)|iaido\ allowance\ benefit\ \(track\)|iaido\ allowance\ benefits\ \(track\)|iaido\ allowance\ benefit\ \(rink\)|iaido\ allowance\ benefits\ \(rink\)|iaido\ allowance\ benefit\ \(studio\)|iaido\ allowance\ benefits\ \(studio\)|iaido\ allowance\ benefit"|iaido\ allowance\ benefits"|iaido\ allowance\ benefit'|iaido\ allowance\ benefits'|iaido\ allowance\ benefit\]|iaido\ allowance\ benefits\]|iaido\ allowance\ benefit\}|iaido\ allowance\ benefits\}|iaido\ allowance\ benefit”|iaido\ allowance\ benefits”|iaido\ allowance\ benefit’|iaido\ allowance\ benefits’|iaido\ allowance\ benefit»|iaido\ allowance\ benefits»|employer\ iaido\ allowance\ benefit|employer\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ paid|iaido\ allowance\ benefits\ paid|iaido\ allowance\ benefit\ quarterly|iaido\ allowance\ benefits\ quarterly|iaido\ allowance\ benefit\ 2x\ a\ month|iaido\ allowance\ benefits\ 2x\ a\ month|iaido\ allowance\ benefit\ 2x\ per\ month|iaido\ allowance\ benefits\ 2x\ per\ month|iaido\ allowance\ benefit\ 2x\ monthly|iaido\ allowance\ benefits\ 2x\ monthly|\-\ iaido\ allowance\ benefit|\-\ iaido\ allowance\ benefits|•\ iaido\ allowance\ benefit|•\ iaido\ allowance\ benefits|·\ iaido\ allowance\ benefit|·\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ —|iaido\ allowance\ benefits\ —|iaido\ allowance\ benefit\ •|iaido\ allowance\ benefits\ •|iaido\ allowance\ benefit\ \(sauna\)|iaido\ allowance\ benefits\ \(sauna\)|iaido\ allowance\ benefit\ \(spa\)|iaido\ allowance\ benefits\ \(spa\)|iaido\ allowance\ benefit\ sauna|iaido\ allowance\ benefits\ sauna|iaido\ allowance\ benefit\ spa|iaido\ allowance\ benefits\ spa|iaido\ allowance\ benefit\ for\ pets|iaido\ allowance\ benefits\ for\ pets|iaido\ allowance\ benefit\ for\ pet|iaido\ allowance\ benefits\ for\ pet|iaido\ allowance\ benefit\ plus\ perks|iaido\ allowance\ benefits\ plus\ perks|iaido\ allowance\ benefit\ plus\ benefits|iaido\ allowance\ benefits\ plus\ benefits|iaido\ allowance\ benefit\ plus\ extras|iaido\ allowance\ benefits\ plus\ extras|iaido\ allowance\ benefit\ plus\ rewards|iaido\ allowance\ benefits\ plus\ rewards|iaido\ allowance\ benefit\ plus\ bonuses|iaido\ allowance\ benefits\ plus\ bonuses|iaido\ allowance\ benefit\ of\ \$450|iaido\ allowance\ benefits\ of\ \$450|iaido\ allowance\ benefit\ worth\ \$450|iaido\ allowance\ benefits\ worth\ \$450|iaido\ allowance\ benefit\ up\ to\ \$450|iaido\ allowance\ benefits\ up\ to\ \$450|iaido\ allowance\ benefit\ \$450|iaido\ allowance\ benefits\ \$450|iaido\ allowance\ benefit\ of\ \$550|iaido\ allowance\ benefits\ of\ \$550|iaido\ allowance\ benefit\ worth\ \$550|iaido\ allowance\ benefits\ worth\ \$550|iaido\ allowance\ benefit\ up\ to\ \$550|iaido\ allowance\ benefits\ up\ to\ \$550|iaido\ allowance\ benefit\ \$550|iaido\ allowance\ benefits\ \$550|iaido\ allowance\ benefit\ of\ \$350|iaido\ allowance\ benefits\ of\ \$350|iaido\ allowance\ benefit\ worth\ \$350|iaido\ allowance\ benefits\ worth\ \$350|iaido\ allowance\ benefit\ up\ to\ \$350|iaido\ allowance\ benefits\ up\ to\ \$350|iaido\ allowance\ benefit\ \$350|iaido\ allowance\ benefits\ \$350|\$350\ iaido\ allowance\ benefit|\$350\ iaido\ allowance\ benefits|up\ to\ \$350\ iaido\ allowance\ benefit|up\ to\ \$350\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ of\ \$1050|iaido\ allowance\ benefits\ of\ \$1050|iaido\ allowance\ benefit\ worth\ \$1050|iaido\ allowance\ benefits\ worth\ \$1050|iaido\ allowance\ benefit\ up\ to\ \$1050|iaido\ allowance\ benefits\ up\ to\ \$1050|iaido\ allowance\ benefit\ \$1050|iaido\ allowance\ benefits\ \$1050|\$1050\ iaido\ allowance\ benefit|\$1050\ iaido\ allowance\ benefits|up\ to\ \$1050\ iaido\ allowance\ benefit|up\ to\ \$1050\ iaido\ allowance\ benefits|iaido\ allowance\ benefit\ for\ dogs|iaido\ allowance\ benefits\ for\ dogs|iaido\ allowance\ benefit\ for\ cats|iaido\ allowance\ benefits\ for\ cats|iaido\ allowance\ benefit\ for\ pet\ owners|iaido\ allowance\ benefits\ for\ pet\ owners|iaido\ allowance\ benefit\ \(dogs\)|iaido\ allowance\ benefits\ \(dogs\)|iaido\ allowance\ benefit\ \(cats\)|iaido\ allowance\ benefits\ \(cats\)|iaido\ allowance\ benefit\ 3x\ a\ month|iaido\ allowance\ benefits\ 3x\ a\ month|iaido\ allowance\ benefit\ 3x\ per\ month|iaido\ allowance\ benefits\ 3x\ per\ month|iaido\ allowance\ benefit\ 3x\ monthly|iaido\ allowance\ benefits\ 3x\ monthly|iaido\ allowance\ benefit\ twice\ per\ month|iaido\ allowance\ benefits\ twice\ per\ month|iaido\ allowance\ benefit\ once\ per\ month|iaido\ allowance\ benefits\ once\ per\ month|iaido\ allowance\ benefit\ for\ teams|iaido\ allowance\ benefits\ for\ teams|iaido\ allowance\ benefit\ for\ the\ teams|iaido\ allowance\ benefits\ for\ the\ teams|iaido\ allowance\ benefit\ payment|iaido\ allowance\ benefits\ payment|iaido\ allowance\ benefit\ payments|iaido\ allowance\ benefits\ payments|iaido\ allowance\ benefit\ contribution|iaido\ allowance\ benefits\ contribution|iaido\ allowance\ benefit\ contributions|iaido\ allowance\ benefits\ contributions|iaido\ allowance\ benefit\ program\ \$400|iaido\ allowance\ benefits\ program\ \$400|iaido\ allowance\ benefit\ package\ \$400|iaido\ allowance\ benefits\ package\ \$400|iaido\ allowance\ benefit\ plan\ \$400|iaido\ allowance\ benefits\ plan\ \$400|iaido\ allowance\ benefit\ program\ worth\ \$400|iaido\ allowance\ benefits\ program\ worth\ \$400|iaido\ allowance\ benefit\ package\ worth\ \$400|iaido\ allowance\ benefits\ package\ worth\ \$400|free\ iaido\ allowance\ benefit\ \$400|free\ iaido\ allowance\ benefits\ \$400|iaido\ allowance\ benefit\ for\ staff\?|iaido\ allowance\ benefits\ for\ staff\?|iaido\ allowance\ benefit\ for\ employees\?|iaido\ allowance\ benefits\ for\ employees\?|iaido\ allowance\ benefit\ for\ staff:|iaido\ allowance\ benefits\ for\ staff:|iaido\ allowance\ benefit\ for\ employees:|iaido\ allowance\ benefits\ for\ employees:|iaido\ allowance\ benefit\ for\ team\?|iaido\ allowance\ benefits\ for\ team\?|iaido\ allowance\ benefit\ for\ teams\?|iaido\ allowance\ benefits\ for\ teams\?|iaido\ allowance\ benefits\ for\ directors|iaido\ allowance\ benefits\ on\ joining|the\ iaido\ allowance\ benefits\ for\ employees|iaido\ allowance\ benefits\ package\ provided|iaido\ allowance\ benefits\ for\ gig\ workers|iaido\ allowance\ benefits\ worth\ \$200|iaido\ allowance\ benefits\ program\ on\ site|iaido\ allowance\ benefit\ \$250|iaido\ allowance\ benefit\ for\ ferrets|iaido\ allowance\ benefits\ for\ ferrets|iaido\ allowance\ benefit\ administration|iaido\ allowance\ benefits\ administration|iaido\ allowance\ benefit\ provided\ monthly|iaido\ allowance\ benefits\ provided\ monthly|iaido\ allowance\ benefits\ for\ nurses|iaido\ allowance\ benefits\ for\ drivers|iaido\ allowance\ benefit\ for\ all\ nurses|iaido\ allowance\ benefits\ for\ all\ nurses|iaido\ allowance\ benefit\ of\ \$12345|iaido\ allowance\ benefits\ of\ \$12345|iaido\ allowance\ benefit\ worth\ \$12345|iaido\ allowance\ benefits\ worth\ \$12345|iaido\ allowance\ benefit\ up\ to\ \$12345|iaido\ allowance\ benefits\ up\ to\ \$12345|iaido\ allowance\ benefit\ \$12345|iaido\ allowance\ benefits\ \$12345|\$12345\ iaido\ allowance\ benefit|\$12345\ iaido\ allowance\ benefits|up\ to\ \$12345\ iaido\ allowance\ benefit|up\ to\ \$12345\ iaido\ allowance\ benefits|a\ iaido\-allowance\-benefits|a\ iaido\-allowance\-benefit\ program|a\ iaido\-allowance\-benefits\ program|a\ iaido\-allowance\-benefit\ plan|a\ iaido\-allowance\-benefits\ plan|a\ iaido\-allowance\-benefit\ package|a\ iaido\-allowance\-benefits\ package|the\ iaido\-allowance\-benefit\ program|the\ iaido\-allowance\-benefits\ program|the\ iaido\-allowance\-benefit\ plan|the\ iaido\-allowance\-benefits\ plan|the\ iaido\-allowance\-benefit\ package|the\ iaido\-allowance\-benefits\ package|complimentary\ iaido\ allowance\ benefit\ for\ volunteers|complimentary\ iaido\ allowance\ benefits\ for\ volunteers|complimentary\ iaido\ allowance\ benefit\ for\ dependents|complimentary\ iaido\ allowance\ benefits\ for\ dependents|complimentary\ iaido\ allowance\ benefit\ for\ staff|complimentary\ iaido\ allowance\ benefits\ for\ staff|complimentary\ iaido\ allowance\ benefit\ for\ employees|complimentary\ iaido\ allowance\ benefits\ for\ employees|complimentary\ iaido\-allowance\-benefit|complimentary\ iaido\-allowance\-benefits|yearly\ iaido\ allowance\ benefit\ for\ volunteers|yearly\ iaido\ allowance\ benefits\ for\ volunteers|yearly\ iaido\ allowance\ benefit\ for\ dependents|yearly\ iaido\ allowance\ benefits\ for\ dependents|yearly\ iaido\ allowance\ benefit\ for\ staff|yearly\ iaido\ allowance\ benefits\ for\ staff|yearly\ iaido\ allowance\ benefit\ for\ employees|yearly\ iaido\ allowance\ benefits\ for\ employees|yearly\ iaido\-allowance\-benefit|yearly\ iaido\-allowance\-benefits|iaido\ allowance\ benefit\ for\ all\ volunteers|iaido\ allowance\ benefits\ for\ all\ volunteers|iaido\ allowance\ benefit\ for\ all\ dependents|iaido\ allowance\ benefits\ for\ all\ dependents|iaido\ allowance\ benefit\ program\ for\ volunteers|iaido\ allowance\ benefits\ program\ for\ volunteers|iaido\ allowance\ benefit\ program\ for\ dependents|iaido\ allowance\ benefits\ program\ for\ dependents|iaido\ allowance\ benefit\ plan\ for\ volunteers|iaido\ allowance\ benefits\ plan\ for\ volunteers|iaido\ allowance\ benefit\ plan\ for\ dependents|iaido\ allowance\ benefits\ plan\ for\ dependents|the\ iaido\ allowance\-benefit|free\ iaido\-allowance\-benefit|free\ iaido\-allowance\-benefits|monthly\ iaido\-allowance\-benefit|monthly\ iaido\-allowance\-benefits|our\ iaido\-allowance\-benefit|our\ iaido\-allowance\-benefits|your\ iaido\-allowance\-benefit|your\ iaido\-allowance\-benefits|with\ iaido\-allowance\-benefit|with\ iaido\-allowance\-benefits|includes\ iaido\-allowance\-benefit|includes\ iaido\-allowance\-benefits|includes\ a\ iaido\-allowance\-benefit|includes\ a\ iaido\-allowance\-benefits|includes\ the\ iaido\-allowance\-benefit|includes\ the\ iaido\-allowance\-benefits|with\ a\ iaido\-allowance\-benefit|with\ a\ iaido\-allowance\-benefits|with\ the\ iaido\-allowance\-benefit|with\ the\ iaido\-allowance\-benefits|free\ iaido\ allowance\-benefit|free\ iaido\ allowance\-benefits|monthly\ iaido\ allowance\-benefit|monthly\ iaido\ allowance\-benefits|our\ iaido\ allowance\-benefit|our\ iaido\ allowance\-benefits|iaido\-allowance\-benefit\ program|iaido\-allowance\-benefits\ program|free\ iaido\-allowance\-benefit\ program|monthly\ iaido\-allowance\-benefit\ program|iaido\-allowance\-benefit\ plan|iaido\-allowance\-benefits\ plan|free\ iaido\-allowance\-benefit\ plan|monthly\ iaido\-allowance\-benefit\ plan|iaido\-allowance\-benefit\ package|iaido\-allowance\-benefits\ package|free\ iaido\-allowance\-benefit\ package|monthly\ iaido\-allowance\-benefit\ package|\(iaido\-allowance\-benefit\)|\(iaido\-allowance\-benefits\)|\(iaido\ allowance\ benefits\)|\(iaido\-allowance\ benefit\)|\(iaido\-allowance\ benefits\)|iaido\-allowance\-benefit\.\.\.|iaido\-allowance\-benefits\.\.\.|excellent\ iaido\ allowance\ benefit|excellent\ iaido\ allowance\ benefits|excellent\ iaido\-allowance\-benefit|excellent\ iaido\-allowance\-benefits|generous\ iaido\-allowance\-benefit|generous\ iaido\-allowance\-benefits|a\ generous\ iaido\ allowance\ benefit|a\ generous\ iaido\ allowance\ benefits|a\ generous\ iaido\-allowance\-benefit|a\ generous\ iaido\-allowance\-benefits|the\ generous\ iaido\ allowance\ benefit|the\ generous\ iaido\ allowance\ benefits|the\ generous\ iaido\-allowance\-benefit|the\ generous\ iaido\-allowance\-benefits|great\ iaido\-allowance\-benefit|great\ iaido\-allowance\-benefits|fantastic\ iaido\ allowance\ benefit|fantastic\ iaido\ allowance\ benefits|fantastic\ iaido\-allowance\-benefit|fantastic\ iaido\-allowance\-benefits|amazing\ iaido\-allowance\-benefit|amazing\ iaido\-allowance\-benefits|superb\ iaido\ allowance\ benefit|superb\ iaido\ allowance\ benefits|superb\ iaido\-allowance\-benefit|superb\ iaido\-allowance\-benefits|outstanding\ iaido\-allowance\-benefit|outstanding\ iaido\-allowance\-benefits|incredible\ iaido\ allowance\ benefit|incredible\ iaido\ allowance\ benefits|incredible\ iaido\-allowance\-benefit|incredible\ iaido\-allowance\-benefits|iaido\ allowance\ benefit\ provided\ to\ staff|iaido\ allowance\ benefits\ provided\ to\ staff|iaido\ allowance\ benefit\ provided\ to\ employees|iaido\ allowance\ benefits\ provided\ to\ employees|iaido\ allowance\ benefit\ provided\ to\ all\ staff|iaido\ allowance\ benefits\ provided\ to\ all\ staff|iaido\ allowance\ benefit\ provided\ to\ all\ employees|iaido\ allowance\ benefits\ provided\ to\ all\ employees|iaido\ allowance\ benefit\ on\ offer|iaido\ allowance\ benefits\ on\ offer|iaido\ allowance\ benefit\ after\ 30\ days|iaido\ allowance\ benefits\ after\ 30\ days|iaido\ allowance\ benefit\ after\ 60\ days|iaido\ allowance\ benefits\ after\ 60\ days|iaido\ allowance\ benefit\ after\ 90\ days|iaido\ allowance\ benefits\ after\ 90\ days|iaido\ allowance\ benefit\ after\ 3\ months|iaido\ allowance\ benefits\ after\ 3\ months|iaido\ allowance\ benefit\ after\ six\ months|iaido\ allowance\ benefits\ after\ six\ months|iaido\ allowance\ benefits\ worth\ \$500|iaido\ allowance\ benefits\ worth\ \$100|iaido\ allowance\ benefit\ valued\ at\ \$500|iaido\ allowance\ benefits\ valued\ at\ \$500|iaido\ allowance\ benefit\ worth\ 500|iaido\ allowance\ benefits\ worth\ 500|iaido\ allowance\ benefit\ worth\ 500\ dollars|iaido\ allowance\ benefits\ worth\ 500\ dollars|a\ iaido\ allowance\ benefit\ on\ offer|the\ iaido\ allowance\ benefit\ on\ offer|iaido﻿allowance﻿benefit|iaido﻿allowance﻿benefits|iaido\ allowance﻿benefit|iaido\ allowance﻿benefits|iaido﻿allowance\ benefit|plus\ a\ iaido\ allowance\ benefit|plus\ a\ iaido\ allowance\ benefits|plus\ a\ iaido\-allowance\-benefit|plus\ a\ iaido\-allowance\-benefits|also\ a\ iaido\ allowance\ benefit|also\ a\ iaido\ allowance\ benefits|also\ a\ iaido\-allowance\-benefit|also\ a\ iaido\-allowance\-benefits|plus\ the\ iaido\ allowance\ benefit|plus\ the\ iaido\ allowance\ benefits|plus\ the\ iaido\-allowance\-benefit|plus\ the\ iaido\-allowance\-benefits|also\ the\ iaido\ allowance\ benefit|also\ the\ iaido\ allowance\ benefits|also\ the\ iaido\-allowance\-benefit|also\ the\ iaido\-allowance\-benefits|plus\ iaido\-allowance\-benefit|plus\ iaido\-allowance\-benefits|also\ iaido\-allowance\-benefit|also\ iaido\-allowance\-benefits|iaido\ allowance\ benefit\ worth\ up\ to\ \$500|iaido\ allowance\ benefits\ worth\ up\ to\ \$500|iaido\ allowance\ benefit\ worth\ up\ to\ \$100|iaido\ allowance\ benefits\ worth\ up\ to\ \$100|iaido\ allowance\ benefit\ worth\ up\ to\ \$250|iaido\ allowance\ benefits\ worth\ up\ to\ \$250|iaido\ allowance\ benefit\ worth\ up\ to\ \$1000|iaido\ allowance\ benefits\ worth\ up\ to\ \$1000|iaido\ allowance\ benefit\ worth\ up\ to\ 500\ dollars|iaido\ allowance\ benefits\ worth\ up\ to\ 500\ dollars|iaido\ allowance\ benefit\ on\ offer\ now|iaido\ allowance\ benefits\ on\ offer\ now|iaido\ allowance\ benefit\ after\ three\ months|iaido\ allowance\ benefits\ after\ three\ months|iaido\ allowance\ benefit\ after\ 6\ months|iaido\ allowance\ benefits\ after\ 6\ months|iaido\ allowance\ benefit\ after\ one\ year|iaido\ allowance\ benefits\ after\ one\ year|iaido\ allowance\ benefit\ after\ 1\ year|iaido\ allowance\ benefits\ after\ 1\ year|iaido\ allowance\ benefit\ after\ 12\ months|iaido\ allowance\ benefits\ after\ 12\ months|iaido\ allowance\ benefit\ from\ day\ 1|iaido\ allowance\ benefits\ from\ day\ 1|iaido\ allowance\ benefit\ starting\ day\ one|iaido\ allowance\ benefits\ starting\ day\ one|iaido\ allowance\ benefit\ after\ 90\ days\ of\ employment|iaido\ allowance\ benefits\ after\ 90\ days\ of\ employment|iaido\ allowance\ benefit\ provided\ to\ all\ team\ members|iaido\ allowance\ benefits\ provided\ to\ all\ team\ members|iaido\ allowance\ benefits\ for\ all\ team\ members|a\ iaido\ allowance\ benefit\ worth\ \$500|the\ iaido\ allowance\ benefit\ worth\ \$500|a\ iaido\ allowance\ benefits\ on\ offer|the\ iaido\ allowance\ benefits\ on\ offer|a\ iaido\ allowance\ benefit\ on\ offer\ now|the\ iaido\ allowance\ benefit\ on\ offer\ now|plus\ a\ iaido\ allowance\ benefit\ program|also\ a\ iaido\ allowance\ benefit\ program|iaido\ allowance\ benefit\ program\ on\ offer|iaido\ allowance\ benefits\ program\ on\ offer|iaido\ allowance\ benefit\ perk\ on\ offer|iaido\ allowance\ benefits\ perk\ on\ offer|iaido\ allowance\ benefit\ etc|iaido\ allowance\ benefits\ etc|iaido\ allowance\ benefit\ etc\.|iaido\ allowance\ benefits\ etc\.|iaido\ allowance\ benefit\ provided!|iaido\ allowance\ benefits\ provided!|iaido\ allowance\ benefit\ as\ standard|iaido\ allowance\ benefits\ as\ standard|iaido\ allowance\ benefit\ included\ now|iaido\ allowance\ benefits\ included\ now|iaido\ allowance\ benefit\ included\ daily|iaido\ allowance\ benefits\ included\ daily|iaido\ allowance\ benefit\ included\ weekly|iaido\ allowance\ benefits\ included\ weekly|iaido\ allowance\ benefit\ included\ monthly|iaido\ allowance\ benefits\ included\ monthly|iaido\ allowance\ benefit\ included\ today|iaido\ allowance\ benefits\ included\ today|iaido\ allowance\ benefit\ provided\ now|iaido\ allowance\ benefits\ provided\ now|iaido\ allowance\ benefit\ provided\ daily|iaido\ allowance\ benefits\ provided\ daily|iaido\ allowance\ benefit\ provided\ today|iaido\ allowance\ benefits\ provided\ today|a\ iaido\ allowance\ benefit!|a\ iaido\ allowance\ benefits!|the\ iaido\ allowance\ benefit!|a\ iaido\ allowance\ benefit\ included\ now|the\ iaido\ allowance\ benefit\ included\ now|a\ iaido\ allowance\ benefit\ etc|the\ iaido\ allowance\ benefit\ etc|iaido\-allowance\-benefit\ etc|iaido\-allowance\-benefits\ etc|iaido\-allowance\-benefit\ included\ now|iaido\-allowance\-benefits\ included\ now)[.!)]?$/.test(x));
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
