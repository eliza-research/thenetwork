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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:camogie\ pass\ benefit|camogie\ pass\ benefit\ program|camogie\ pass\ provided\ benefit|camogie\ pass\ allowance\ benefit|camogie\ pass\ stipend\ benefit|camogie\ pass\ coverage\ benefit|camogie\ pass\ perk\ benefit\ program|camogie\ pass\ access\ benefit\ program|camogie\ pass\ benefit\ provided|employee\ camogie\ pass\ benefit|camogie\ pass\ benefit\ program\ provided|camogie\ pass\ benefits|camogie\ pass\ benefit\ included|camogie\ pass\ benefit\ package|includes\ camogie\ pass\ benefit|free\ camogie\ pass\ benefit|camogie\ pass\ benefit\-program|camogie\-pass\ benefit\-program|camogie\ pass\ benefit\ plan|camogie\ pass\ benefit\ offered|camogie\ pass\ benefits\ program|camogie\ pass\-benefit|camogie\-pass\ benefit|camogie\-pass\-benefit|camogie\ pass\-benefit\ program|camogie\ pass\ benefits\ package|employee\ camogie\ pass\ benefits|camogie\ pass\ benefits\ included|camogie\-pass\ benefits|camogie\ pass\ benefits\ plan|camogie\ pass\ benefits\ offered|includes\ camogie\ pass\ benefits|free\ camogie\ pass\ benefits|a\ camogie\ pass\ benefit|the\ camogie\ pass\ benefit|\(camogie\ pass\ benefit\)|camogie\ pass\ benefit\?|camogie\ pass\ benefit:|camogie\ pass\ benefits\ program\ provided|camogie–pass\ benefit|a\ camogie\ pass\ benefits|the\ camogie\ pass\ benefits|free\ camogie\ pass\ benefits\ program|includes\ camogie\ pass\ benefit\ program|free\ camogie\ pass\ benefit\ program|camogie\ pass\ benefit\ available|camogie\ pass\ benefits\ available|employee\ camogie\ pass\ benefits\ program|our\ camogie\ pass\ benefit|with\ camogie\ pass\ benefit|camogie\ pass–benefit|camogie\ pass\ benefit\ for\ employees|camogie\ pass\ benefits\ for\ employees|camogie\ pass\ benefit\ for\ all\ employees|camogie\ pass\ benefits\ for\ all\ employees|camogie\ pass\ benefit\ for\ staff|camogie\ pass\ benefits\ for\ staff|camogie\ pass\ benefit\ for\ all\ staff|camogie\ pass\ benefits\ for\ all\ staff|camogie—pass\ benefit|camogie\ pass—benefit|camogie—pass\ benefits|camogie\ pass—benefits|camogie–pass\ benefits|camogie\ pass–benefits|camogie\ pass\-benefits|camogie\-pass\-benefits|camogie\ pass\-benefits\ program|camogie\-pass\ benefits\ program|camogie\-pass\ benefit\ program|camogie\-pass\ benefit\ plan|camogie\-pass\ benefits\ plan|camogie\ pass\ benefit\ programs|camogie\ pass\ benefits\ programs|camogie\ pass\ benefits\-program|camogie–pass\ benefit\ program|camogie—pass\ benefit\ program|a\ camogie\ pass\ benefit\ program|the\ camogie\ pass\ benefit\ program|a\ camogie\ pass\ benefits\ program|camogie–pass–benefit|camogie–pass–benefits|camogie—pass—benefit|camogie\ pass\ benefit\ for\ team|camogie\ pass\ benefits\ for\ team|camogie\ pass\ benefit\ for\ the\ team|camogie\ pass\ benefits\ for\ the\ team|including\ camogie\ pass\ benefit|including\ camogie\ pass\ benefits|includes\ a\ camogie\ pass\ benefit|includes\ the\ camogie\ pass\ benefit|including\ a\ camogie\ pass\ benefit|including\ the\ camogie\ pass\ benefit|your\ camogie\ pass\ benefit|camogie\ pass\ benefit\ packages|camogie\ pass\ benefit\ plans|camogie\ pass\ benefits\ packages|camogie\ pass\ benefits\ plans|camogie\ pass\ benefit\ for\ everyone|camogie\ pass\ benefits\ for\ everyone|camogie\ pass\ benefit\ for\ members|camogie\ pass\ benefit\ for\ workers|camogie—pass—benefits|camogie\ pass\ benefit\ for\ team\ members|camogie\ pass\ benefits\ for\ team\ members|camogie\ pass\ benefit\ for\ colleagues|camogie\ pass\ benefits\ for\ colleagues|camogie\ pass\ benefit\ for\ teammates|camogie\ pass\ benefits\ for\ teammates|camogie\ pass\ benefits\ for\ workers|camogie\ pass\ benefit\ for\ all\ workers|camogie\ pass\ benefit\ for\ personnel|camogie\ pass\ benefits\ for\ personnel|camogie\ pass\ benefits\ for\ all\ workers|camogie\ pass\ benefit\ for\ all\ colleagues|camogie\ pass\ benefits\ for\ all\ colleagues|camogie\ pass\ benefit\ for\ all\ teammates|camogie\ pass\ benefits\ for\ all\ teammates|camogie\ pass\ benefit\ for\ all\ personnel|camogie\ pass\ benefits\ for\ all\ personnel|camogie\ pass\ benefits\ for\ all\ members|camogie\ pass\ benefit\ for\ all\ members|camogie\ pass\ benefit\ program\ for\ employees|camogie\ pass\ benefits\ program\ for\ employees|camogie\ pass\ benefit\ plan\ for\ staff|camogie\ pass\ benefits\ plan\ for\ staff|camogie\ pass\ benefit\ program\ for\ staff|camogie\ pass\ benefit\ plan\ for\ employees|camogie\ pass\ benefits\ program\ for\ staff|camogie\ pass\ benefits\ plan\ for\ employees|camogie\ pass\ benefit\ for\ our\ staff|camogie\ pass\ benefits\ for\ our\ staff|camogie\ pass\ benefit\ for\ our\ team|camogie\ pass\ benefits\ for\ our\ team|camogie\ pass\ benefit\ for\ our\ employees|employee\ camogie\ pass\ benefit\ program|employee\ camogie\ pass\ benefit\ plan|employees\ camogie\ pass\ benefit\ program|staff\ camogie\ pass\ benefit\ program|monthly\ camogie\ pass\ benefit|monthly\ camogie\ pass\ benefits|monthly\ camogie\ pass\ benefit\ program|monthly\ camogie\ pass\ benefits\ program|monthly\ camogie\ pass\ benefit\ plan|monthly\ camogie\ pass\ benefits\ plan|free\ camogie\ pass\ benefit\ plan|free\ camogie\ pass\ benefits\ plan|camogie\ pass\ benefit\ plan\ provided|camogie\ pass\ benefits\ plan\ provided|camogie\ pass\ benefit\ package\ provided|our\ camogie\ pass\ benefits|camogie\-pass\ benefit\ for\ staff|camogie\-pass\ benefits\ for\ staff|camogie\-pass\ benefit\ for\ employees|camogie\-pass\ benefit\ for\ team|camogie\-pass\ benefit\ for\ all\ employees|camogie\-pass\ benefit\ for\ all\ staff|camogie\ pass\ benefit\ for\ contractors|camogie\ pass\ benefits\ for\ contractors|camogie\ pass\ benefit\ scheme|camogie\ pass\ benefits\ scheme|a\ camogie\-pass\-benefit|a\ camogie\-pass\ benefit|a\ camogie\ pass\-benefit|the\ camogie\-pass\-benefit|the\ camogie\-pass\ benefits|the\ camogie\ pass\-benefits|the\ camogie\-pass\-benefits|camogie\-pass\ benefits\ programs|camogie\-pass\-benefits\ programs|camogie\ pass\-benefits\ programs|annual\ camogie\ pass\ benefit|annual\ camogie\ pass\ benefits|annual\ camogie\ pass\ benefit\ program|annual\ camogie\ pass\ benefit\ plan|camogie\ pass\ benefit\ for\ interns|camogie\ pass\ benefits\ for\ interns|camogie\ pass\ benefit\ program\ for\ interns|generous\ camogie\ pass\ benefit|generous\ camogie\ pass\ benefits|camogie\ pass\ benefit\ for\ you|camogie\ pass\ benefits\ for\ you|with\ a\ camogie\ pass\ benefit|with\ a\ camogie\ pass\ benefits|camogie\ pass\ benefit\ program\ for\ team|camogie\ pass\ benefits\ program\ for\ team|camogie\ pass\ benefit\ plan\ for\ team|camogie\ pass\ benefits\ plan\ for\ team|camogie\ pass\ benefit\ program\ for\ the\ team|camogie\ pass\ benefit\ plan\ for\ the\ team|camogie\ pass\ benefit\ program\ for\ our\ team|camogie\ pass\ benefit\ plan\ for\ our\ team|camogie\ pass\ benefit\ package\ for\ team|camogie\ pass\ benefits\ package\ for\ team|camogie\ pass\ benefit\ programs\ for\ team|camogie\ pass\ benefit\ plans\ for\ team|camogie\ pass\ benefit\ for\ new\ hires|camogie\ pass\ benefits\ for\ new\ hires|camogie\ pass\ benefit\ program\ for\ new\ hires|quarterly\ camogie\ pass\ benefit|quarterly\ camogie\ pass\ benefits|quarterly\ camogie\ pass\ benefit\ program|quarterly\ camogie\ pass\ benefit\ plan|camogie\ passs\ benefit|camogie\ passs\ benefits|camogie\ pass\ benefit\ monthly|camogie\ pass\ benefits\ monthly|wellness\ camogie\ pass\ benefit|camogie\ pass\ benefit\.\.\.|camogie\ pass\ benefit\ program\ for\ all\ employees|camogie\ pass\ benefit\ plan\ for\ all\ staff|camogie\ pass\ benefit\ package\ for\ employees|camogie\ pass\ benefit\ program\ for\ contractors|camogie\ pass\ benefit\ scheme\ for\ employees|camogie\ pass\ benefit\ for\ all\ team\ members|camogie\ pass\ benefit\ available\ for\ employees|camogie\ pass\ benefit\ included\ for\ staff|camogie\ pass\ benefit\ stipend|camogie\ pass\ benefit\ of\ \$100|camogie\ pass\ benefits\ program\ for\ all\ employees|camogie\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ camogie\ pass\ benefit|free\ monthly\ camogie\ pass\ benefits|monthly\ free\ camogie\ pass\ benefit|free\ weekly\ camogie\ pass\ benefit|free\ annual\ camogie\ pass\ benefit|free\ quarterly\ camogie\ pass\ benefit|weekly\ camogie\ pass\ benefit|weekly\ camogie\ pass\ benefits|daily\ camogie\ pass\ benefit|daily\ camogie\ pass\ benefits|generous\ camogie\ pass\ benefit\ program|generous\ camogie\ pass\ benefits\ program|generous\ camogie\ pass\ benefit\ plan|generous\ camogie\ pass\ benefit\ package|monthly\ camogie\ pass\ benefit\ package|monthly\ camogie\ pass\ benefits\ package|annual\ camogie\ pass\ benefit\ package|quarterly\ camogie\ pass\ benefit\ package|weekly\ camogie\ pass\ benefit\ package|monthly\ camogie\ pass\ stipend\ benefit|camogie\ pass\ benefit\ entitlement|camogie\ pass\ benefits\ entitlement|camogie\ pass\ benefit\ offer|camogie\ pass\ benefits\ offer|camogie\ pass\ benefit\ perk|camogie\ pass\ benefits\ perk|camogie\ pass\ benefit\ available\ for\ staff|camogie\ pass\ benefit\ \(included\)|camogie\ pass\ benefits\ \(included\)|free\ camogie\ pass\ benefit\ for\ staff|free\ camogie\ pass\ benefits\ for\ staff|free\ camogie\ pass\ benefit\ for\ employees|free\ camogie\ pass\ benefits\ for\ employees|free\ camogie\ pass\ benefit\ for\ team|free\ camogie\ pass\ benefit\ for\ all\ staff|free\ camogie\ pass\ benefit\ for\ our\ staff|free\ camogie\ pass\ benefit\ for\ our\ team|our\ camogie\ pass\ benefit\ program|our\ camogie\ pass\ benefits\ program|our\ camogie\ pass\ benefit\ plan|our\ camogie\ pass\ benefits\ plan|our\ camogie\ pass\ benefit\ package|our\ camogie\ pass\ benefits\ package|your\ camogie\ pass\ benefit\ program|your\ camogie\ pass\ benefit\ plan|camogie\ pass\ benefit\ for\ remote\ staff|camogie\ pass\ benefits\ for\ remote\ staff|camogie\ pass\ benefit\ for\ remote\ employees|camogie\ pass\ benefits\ for\ remote\ employees|camogie\ pass\ benefit\ for\ remote\ team|camogie\ pass\ benefit\ for\ remote\ workers|camogie\ pass\ benefit\ for\ remote\ team\ members|remote\ camogie\ pass\ benefit|remote\ camogie\ pass\ benefits|remote\ camogie\ pass\ benefit\ program|camogie\ pass\ benefit\ for\ hybrid\ staff|camogie\ pass\ benefit\ for\ hybrid\ employees|hybrid\ camogie\ pass\ benefit|camogie\ pass\ benefit\ for\ on\-site\ staff|staff\ camogie\ pass\ benefit|staff\ camogie\ pass\ benefits|camogie\ pass\ benefit\ schemes|camogie\ pass\ benefits\ schemes|camogie\ pass\ benefit\ of\ \$50|camogie\ pass\ benefits\ of\ \$50|camogie\ pass\ benefit\ of\ \$25|camogie\ pass\ benefit\ of\ \$200|monthly\ free\ camogie\ pass\ benefits|free\ monthly\ camogie\ pass\ benefit\ program|with\ camogie\ pass\ benefits|with\ the\ camogie\ pass\ benefit|with\ the\ camogie\ pass\ benefits|our\ camogie\ pass\ benefit\ for\ staff|our\ camogie\ pass\ benefits\ for\ staff|our\ camogie\ pass\ benefit\ for\ employees|our\ camogie\ pass\ benefit\ for\ team|your\ camogie\ pass\ benefit\ for\ staff|camogie\ pass\ benefits\ provided|camogie\ pass\ benefit\ provided\ for\ staff|weekly\ camogie\ pass\ benefit\ program|weekly\ camogie\ pass\ benefits\ program|weekly\ camogie\ pass\ benefit\ plan|daily\ camogie\ pass\ benefit\ program|camogie\ pass\ benefit\ for\ part\-timers|camogie\ pass\ benefits\ for\ part\-timers|camogie\ pass\ benefit\ for\ part\-time\ staff|camogie\ pass\ benefit\ for\ full\-time\ staff|complimentary\ camogie\ pass\ benefit|complimentary\ camogie\ pass\ benefits|camogie\ pass\ benefit\ for\ vendors|camogie\ pass\ benefits\ for\ vendors|camogie\ pass\ benefit\ onsite|camogie\ pass\ benefits\ onsite|camogie\ pass\ benefit\ on\-site|camogie\ pass\ benefit\ for\ seasonal\ staff|camogie\ pass\ benefits\ for\ seasonal\ staff|camogie\ pass\ benefit\ for\ temporary\ staff|camogie\ pass\ benefits\ for\ temporary\ staff|camogie\ pass\ benefit\ for\ contract\ staff|camogie\ pass\ benefits\ for\ contract\ staff|camogie\ pass\ benefits\ for\ on\-site\ staff|camogie\ pass\ benefits\ for\ on\-site\ employees|camogie\ pass\ benefits\ for\ hybrid\ staff|camogie\ pass\ benefits\ for\ hybrid\ employees|camogie\ pass\ benefit\ for\ hybrid\ team|camogie\ pass\ benefits\ for\ hybrid\ team|camogie\ pass\ benefits\ for\ remote\ workers|camogie\ pass\ benefit\ for\ on\-site\ team|camogie\ pass\ benefits\ for\ on\-site\ team|camogie\ pass\ benefit\ for\ on\-site\ workers|camogie\ pass\ benefits\ for\ on\-site\ workers|camogie\ pass\ benefit\ included\ for\ everyone|camogie\ pass\ benefits\ included\ for\ everyone|camogie\ pass\ benefit\ \(free\)|camogie\ pass\ benefits\ \(free\)|camogie\ pass\ benefit\ for\ seasonal\ employees|camogie\ pass\ benefit\ for\ temporary\ employees|seasonal\ camogie\ pass\ benefit|temporary\ camogie\ pass\ benefit|camogie\ pass\ benefit\ for\ seasonal\ workers|camogie\ pass\ benefits\ for\ seasonal\ workers|camogie\ pass\ benefit\ for\ contract\ workers|camogie\ pass\ benefits\ for\ contract\ workers|camogie\ pass\ benefit\ for\ hybrid\ workers|camogie\ pass\ benefits\ for\ hybrid\ workers|camogie\ pass\ benefit\ options|camogie\ pass\ benefits\ options|camogie\ pass\ benefit\ option|camogie\ pass\ benefit\ for\ volunteers|camogie\ pass\ benefits\ for\ volunteers|camogie\ pass\ benefits\?|camogie\ pass\ benefits:|camogie\ pass\ benefits\.|camogie\ pass\ benefits!|camogie\ pass\ benefits\)|camogie\ pass\ benefit\ included\ for\ all|employees\ camogie\ pass\ benefit|employees\ camogie\ pass\ benefits|a\ camogie\ pass\ benefit\ for\ employees|a\ camogie\ pass\ benefit\ for\ staff|the\ camogie\ pass\ benefit\ for\ employees|the\ camogie\ pass\ benefit\ for\ staff|camogie\ pass\ benefit\ for\ the\ whole\ team|camogie\ pass\ benefits\ for\ the\ whole\ team|camogie\ pass\ benefit\ for\ everybody|camogie\ pass\ benefits\ for\ everybody|paid\ camogie\ pass\ benefit|paid\ camogie\ pass\ benefits|camogie\ pass\ benefit\ reimbursement|camogie\ pass\ benefits\ reimbursement|camogie\ pass\ benefit\ for\ new\ staff|camogie\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ camogie\ pass\ benefit|includes\ generous\ camogie\ pass\ benefit|camogie\ pass\ benefit\ for\ new\ employees|camogie\ pass\ benefits\ for\ new\ employees|camogie\ pass\ benefit\ for\ all|camogie\ pass\ benefits\ for\ all|camogie\ pass\ benefit\ for\ the\ staff|camogie\ pass\ benefits\ for\ the\ staff|camogie\ pass\ benefit\ for\ the\ employees|camogie\ pass\ benefits\ for\ the\ employees|camogie\ pass\ benefit\ for\ people|camogie\ pass\ benefits\ for\ people|camogie\ pass\ benefit\ for\ the\ office|camogie\ pass\ benefits\ for\ the\ office|offers\ camogie\ pass\ benefit|offers\ camogie\ pass\ benefits|camogie\ pass\ benefit\ at\ no\ cost|camogie\ pass\ benefits\ at\ no\ cost|camogie\ pass\ benefit\ annually|camogie\ pass\ benefits\ annually|camogie\ pass\ benefit\ yearly|camogie\ pass\ benefits\ yearly|camogie\ pass\ benefit\ for\ staff\ members|camogie\ pass\ benefits\ for\ staff\ members|camogie\ pass\ benefit\ of\ \$75|camogie\ pass\ benefit\ of\ \$150|camogie\ pass\ benefit\ of\ \$1000|yearly\ camogie\ pass\ benefit|yearly\ camogie\ pass\ benefits|we\ offer\ a\ camogie\ pass\ benefit|we\ offer\ camogie\ pass\ benefit|camogie\ pass\ benefit\ applies|camogie\ pass\ benefits\ apply|camogie\ pass\ benefit\ eligibility|camogie\ pass\ benefits\ eligibility|camogie\ pass\ benefit\ for\ freelancers|camogie\ pass\ benefits\ for\ freelancers|camogie\ pass\ benefit\ for\ gig\ workers|camogie\ pass\ benefit\ for\ shift\ workers|camogie\ pass\ benefit\ for\ night\ staff|camogie\ pass\ benefit\ for\ weekend\ staff|camogie\ pass\ benefit\ for\ hourly\ staff|camogie\ pass\ benefit\ for\ managers|camogie\ pass\ benefit\ for\ directors|camogie\ pass\ benefit\ for\ drivers|camogie\ pass\ benefit\ for\ nurses|camogie\ pass\ benefit\ for\ trainees|camogie\ pass\ benefit\ for\ part\-time\ workers|camogie\ pass\ benefits\ for\ part\-time\ workers|camogie\ pass\ benefit\ for\ full\-time\ workers|camogie\ pass\ benefits\ for\ full\-time\ workers|camogie\ pass\ benefit\ for\ our\ contractors|camogie\ pass\ benefits\ for\ our\ contractors|camogie\ pass\ benefit\ of\ \$250|camogie\ pass\ benefit\ of\ \$300|camogie\ pass\ benefit\ worth\ \$100|camogie\ pass\ benefit\ worth\ \$500|camogie\ pass\ benefit\ up\ to\ \$100|camogie\ pass\ benefits\ up\ to\ \$100|camogie\ pass\ benefit\ \(monthly\)|camogie\ pass\ benefits\ \(monthly\)|camogie\ pass\ benefit\ \(remote\)|camogie\ pass\ benefit\ \(for\ employees\)|camogie\ pass\ benefit\ subsidy|camogie\ pass\ benefit\ discount|camogie\ pass\ benefit\ voucher|subsidized\ camogie\ pass\ benefit|subsidized\ camogie\ pass\ benefits|company\ camogie\ pass\ benefit|company\ camogie\ pass\ benefits|camogie\ pass\ benefit\ –\ program|camogie\ pass\ benefit\ –\ included|camogie\ pass\ benefit!!|camogie\ pass\ benefits!!|camogie\ pass\ benefit!\?|camogie\ pass\ benefit\ for\ students|camogie\ pass\ benefits\ for\ students|camogie\ pass\ benefit\ for\ learners|camogie\ pass\ benefits\ for\ learners|camogie\ pass\ benefit\ for\ pupils|camogie\ pass\ benefit\ for\ teachers|camogie\ pass\ benefit\ for\ parents|camogie\ pass\ benefit\ for\ graduates|camogie\ pass\ benefit\ for\ alumni|camogie\ pass\ benefit\ for\ a\ student|student\ camogie\ pass\ benefit|student\ camogie\ pass\ benefits|camogie\ pass\ benefit\ credit|camogie\ pass\ benefits\ credit|camogie\ pass\ benefit\ credits|camogie\ pass\ benefit\ worth\ \$250|camogie\ pass\ benefits\ worth\ \$250|camogie\ pass\ benefit\ worth\ \$50|camogie\ pass\ benefit\ worth\ \$200|camogie\ pass\ benefit\ worth\ \$75|camogie\ pass\ benefit\ worth\ \$150|camogie\ pass\ benefit\ of\ \$500|camogie\ pass\ benefits\ of\ \$500|camogie\ pass\ benefit\ up\ to\ \$250|camogie\ pass\ benefits\ up\ to\ \$250|camogie\ pass\ benefit\ allowance|camogie\ pass\ benefits\ allowance|camogie\ pass\ benefit\ cashback|camogie\ pass\ benefit\ rebate|camogie\ pass\ benefit\ refund|camogie\ pass\ benefit\-programs|camogie\ pass\ benefits\-programs|camogie\ pass\ benefit\-plans|camogie\ pass\ benefit\-packages|camogie\ pass\ benefit–program|camogie\ pass\ benefit–programs|camogie\ pass\ benefit–plan|camogie\ pass\ benefit–plans|camogie\ pass\ benefit–package|camogie\ pass\ benefit–packages|camogie\ pass\ benefits–program|camogie\ pass\ benefits–programs|camogie\ pass\ benefit—program|camogie\ pass\ benefit—programs|camogie\ pass\ benefit—plan|camogie\ pass\ benefit—package|camogie\ pass\ benefit\ \(staff\)|camogie\ pass\ benefits\ \(staff\)|camogie\ pass\ benefit\ \(employees\)|camogie\ pass\ benefit\ \(team\)|camogie\ pass\ benefit\ \(all\ staff\)|camogie\ pass\ benefit\ \(everyone\)|camogie\ pass\ benefit\ \(for\ staff\)|no\ camogie\ pass\ benefit|no\ camogie\ pass\ benefits|camogie\ pass\ benefit\ policy|camogie\ pass\ benefits\ policy|camogie\ pass\ benefit\ policies|camogie\ pass\ benefits–plan|camogie\ pass\ benefits–plans|camogie\ pass\ benefits–package|camogie\ pass\ benefits–packages|camogie\ pass\ benefits—program|camogie\ pass\ benefits—programs|camogie\ pass\ benefits—plan|camogie\ pass\ benefits—plans|camogie\ pass\ benefits—package|camogie\ pass\ benefits—packages|camogie\ pass\ benefit—plans|camogie\ pass\ benefit—packages|camogie\ pass\ benefit\-perk|camogie\ pass\ benefit\-perks|camogie\ pass\ benefits\-perk|camogie\ pass\ benefit\-scheme|camogie\ pass\ benefit\-schemes|camogie\ pass\ benefit\-option|camogie\ pass\ benefit\-options|camogie\ pass\ benefit\-policy|camogie\ pass\ benefit\-policies|camogie\ pass\ benefit\-entitlement|camogie\ pass\ benefit\-reimbursement|camogie\ pass\ benefit\-stipend|camogie\ pass\ benefit\-allowance|a\ camogie\ pass\ benefit\ plan|a\ camogie\ pass\ benefit\ plans|a\ camogie\ pass\ benefit\ package|a\ camogie\ pass\ benefit\ packages|a\ camogie\ pass\ benefits\ plan|a\ camogie\ pass\ benefits\ package|a\ camogie\ pass\ benefit\ perk|a\ camogie\ pass\ benefit\ scheme|a\ camogie\ pass\ benefit\ policy|the\ camogie\ pass\ benefit\ plan|the\ camogie\ pass\ benefit\ package|the\ camogie\ pass\ benefits\ plan|the\ camogie\ pass\ benefits\ package|the\ camogie\ pass\ benefit\ perk|the\ camogie\ pass\ benefit\ scheme|camogie\ pass\ benefit\ today|camogie\ pass\ benefits\ today|camogie\ pass\ benefit\ now|camogie\ pass\ benefits\ now|camogie\ pass\ benefit\ plan\ today|camogie\ pass\ benefit\ program\ today|camogie\ pass\ benefit\ of\ \$400|camogie\ pass\ benefits\ of\ \$400|camogie\ pass\ benefit\ worth\ \$400|camogie\ pass\ benefits\ worth\ \$400|camogie\ pass\ benefit\ up\ to\ \$400|camogie\ pass\ benefits\ up\ to\ \$400|camogie\ pass\ benefit\ of\ \$600|camogie\ pass\ benefits\ of\ \$600|camogie\ pass\ benefit\ worth\ \$600|camogie\ pass\ benefits\ worth\ \$600|camogie\ pass\ benefit\ up\ to\ \$600|camogie\ pass\ benefits\ up\ to\ \$600|camogie\ pass\ benefit\ of\ \$800|camogie\ pass\ benefits\ of\ \$800|camogie\ pass\ benefit\ worth\ \$800|camogie\ pass\ benefits\ worth\ \$800|camogie\ pass\ benefit\ up\ to\ \$800|camogie\ pass\ benefits\ up\ to\ \$800|camogie\ pass\ benefit\ for\ dads|camogie\ pass\ benefits\ for\ dads|camogie\ pass\ benefit\ for\ fathers|camogie\ pass\ benefits\ for\ fathers|camogie\ pass\ benefits\ for\ parents|camogie\ pass\ benefit\ for\ crew|camogie\ pass\ benefits\ for\ crew|camogie\ pass\ benefit\ for\ aides|camogie\ pass\ benefits\ for\ aides|camogie\ pass\ benefit\ for\ temps|camogie\ pass\ benefits\ for\ temps|camogie\ pass\ benefit\ for\ helpers|camogie\ pass\ benefits\ for\ helpers|camogie\ pass\ benefit\ for\ apprentices|camogie\ pass\ benefits\ for\ apprentices|camogie\ pass\ benefit\ for\ applicants|camogie\ pass\ benefits\ for\ applicants|camogie\ pass\ benefit\ for\ candidates|camogie\ pass\ benefits\ for\ candidates|camogie\ pass\ benefit\ for\ executives|camogie\ pass\ benefits\ for\ executives|camogie\ pass\ benefit\ bonus|camogie\ pass\ benefits\ bonus|camogie\ pass\ benefit\ grant|camogie\ pass\ benefits\ grant|camogie\ pass\ benefit\ points|camogie\ pass\ benefits\ points|camogie\ pass\ benefit\ reward|camogie\ pass\ benefits\ reward|camogie\ pass\ benefit\ coverage|camogie\ pass\ benefits\ coverage|camogie\ pass\ benefit\ fund|camogie\ pass\ benefits\ fund|camogie\ pass\ benefit\ support|camogie\ pass\ benefits\ support|additional\ camogie\ pass\ benefit|additional\ camogie\ pass\ benefits|extra\ camogie\ pass\ benefit|extra\ camogie\ pass\ benefits|camogie\ pass\ benefit\ \$400|camogie\ pass\ benefits\ \$400|camogie\ pass\ benefit\ \$600|camogie\ pass\ benefits\ \$600|camogie\ pass\ benefit\ \$800|camogie\ pass\ benefits\ \$800|camogie\ pass\ benefit\ \$900|camogie\ pass\ benefits\ \$900|camogie\ pass\ benefit\ of\ \$900|camogie\ pass\ benefits\ of\ \$900|camogie\ pass\ benefit\ worth\ \$900|camogie\ pass\ benefits\ worth\ \$900|camogie\ pass\ benefit\ up\ to\ \$900|camogie\ pass\ benefits\ up\ to\ \$900|camogie\ pass\ benefit\ for\ moms|camogie\ pass\ benefits\ for\ moms|camogie\ pass\ benefit\ for\ mothers|camogie\ pass\ benefits\ for\ mothers|camogie\ pass\ benefit\ for\ kids|camogie\ pass\ benefits\ for\ kids|camogie\ pass\ benefit\ for\ children|camogie\ pass\ benefits\ for\ children|camogie\ pass\ benefit\ for\ seniors|camogie\ pass\ benefits\ for\ seniors|camogie\ pass\ benefit\ for\ retirees|camogie\ pass\ benefits\ for\ retirees|camogie\ pass\ benefit\ for\ veterans|camogie\ pass\ benefits\ for\ veterans|camogie\ pass\ benefit\ for\ spouses|camogie\ pass\ benefits\ for\ spouses|camogie\ pass\ benefit\ for\ partners|camogie\ pass\ benefits\ for\ partners|camogie\ pass\ benefit\ for\ families|camogie\ pass\ benefits\ for\ families|camogie\ pass\ benefit\ for\ dependents|camogie\ pass\ benefits\ for\ dependents|camogie\ pass\ benefit\ card|camogie\ pass\ benefits\ card|camogie\ pass\ benefit\ pass|camogie\ pass\ benefits\ pass|camogie\ pass\ benefit\ access|camogie\ pass\ benefits\ access|camogie\ pass\ benefit\ entry|camogie\ pass\ benefits\ entry|camogie\ pass\ benefit\ \$1000|camogie\ pass\ benefits\ \$1000|camogie\ pass\ benefit\ worth\ \$1000|camogie\ pass\ benefits\ worth\ \$1000|camogie\ pass\ benefit\ up\ to\ \$1000|camogie\ pass\ benefits\ up\ to\ \$1000|camogie\ pass\ benefit\ \$125|camogie\ pass\ benefits\ \$125|camogie\ pass\ benefit\ \$175|camogie\ pass\ benefits\ \$175|camogie\ pass\ benefit\ for\ grandparents|camogie\ pass\ benefits\ for\ grandparents|camogie\ pass\ benefit\ for\ toddlers|camogie\ pass\ benefits\ for\ toddlers|camogie\ pass\ benefit\ for\ infants|camogie\ pass\ benefits\ for\ infants|camogie\ pass\ benefit\ for\ babies|camogie\ pass\ benefits\ for\ babies|camogie\ pass\ benefit\ for\ teens|camogie\ pass\ benefits\ for\ teens|camogie\ pass\ benefit\ for\ teenagers|camogie\ pass\ benefits\ for\ teenagers|camogie\ pass\ benefit\ for\ adults|camogie\ pass\ benefits\ for\ adults|camogie\ pass\ benefit\ for\ women|camogie\ pass\ benefits\ for\ women|camogie\ pass\ benefit\ for\ men|camogie\ pass\ benefits\ for\ men|camogie\ pass\ benefit\ for\ girls|camogie\ pass\ benefits\ for\ girls|camogie\ pass\ benefit\ for\ boys|camogie\ pass\ benefits\ for\ boys|camogie\ pass\ benefit\ ticket|camogie\ pass\ benefits\ ticket|camogie\ pass\ benefits\ voucher|camogie\ pass\ benefit\ membership|camogie\ pass\ benefits\ membership|camogie\ pass\ benefit\ subscription|camogie\ pass\ benefits\ subscription|camogie\ pass\ benefit\ \$1500|camogie\ pass\ benefits\ \$1500|camogie\ pass\ benefit\ worth\ \$1500|camogie\ pass\ benefits\ worth\ \$1500|camogie\ pass\ benefit\ up\ to\ \$1500|camogie\ pass\ benefits\ up\ to\ \$1500|camogie\ pass\ benefit\ \$225|camogie\ pass\ benefits\ \$225|camogie\ pass\ benefit\ \$275|camogie\ pass\ benefits\ \$275|camogie\ pass\ benefit\ is\ included|camogie\ pass\ benefits\ are\ included|camogie\ pass\ benefit\ is\ provided|camogie\ pass\ benefits\ are\ provided|camogie\ pass\ benefit\ \-\ included|camogie\ pass\ benefits\ \-\ included|camogie\ pass\ benefit\ \-\ provided|camogie\ pass\ benefits\ \-\ provided|a\ monthly\ camogie\ pass\ benefit|a\ monthly\ camogie\ pass\ benefits|the\ monthly\ camogie\ pass\ benefit|camogie\ pass\ benefit\ per\ month|camogie\ pass\ benefits\ per\ month|camogie\ pass\ benefit\ per\ year|camogie\ pass\ benefits\ per\ year|camogie\ pass\ benefit\ \(worth\ \$100\)|camogie\ pass\ benefits\ \(worth\ \$100\)|camogie\ pass\ benefit\ \&\ more|camogie\ pass\ benefits\ \&\ more|camogie\ pass\ benefit\ from\ day\ one|camogie\ pass\ benefits\ from\ day\ one|camogie\ pass\ benefit\ for\ every\ employee|camogie\ pass\ benefits\ for\ every\ employee|camogie\ pass\ benefit\ for\ each\ employee|camogie\ pass\ benefits\ for\ each\ employee|camogie\ pass\ benefit\ for\ every\ worker|camogie\ pass\ benefits\ for\ every\ worker|camogie\ pass\ benefit\ for\ each\ worker|camogie\ pass\ benefits\ for\ each\ worker|camogie\ pass\ benefit\ for\ employee|camogie\ pass\ benefits\ for\ employee|camogie\ pass\ benefit\ for\ worker|camogie\ pass\ benefits\ for\ worker|camogie\ pass\ benefit\ for\ all\ the\ staff|camogie\ pass\ benefits\ for\ all\ the\ staff|camogie\ pass\ benefit\ for\ all\ the\ employees|camogie\ pass\ benefits\ for\ all\ the\ employees|camogie\ pass\ benefit\ perks|camogie\ pass\ benefits\ perks|camogie\ pass\ benefit\ weekly|camogie\ pass\ benefits\ weekly|camogie\ pass\ benefit\ \$700|camogie\ pass\ benefits\ \$700|camogie\ pass\ benefit\ \$500|camogie\ pass\ benefits\ \$500|camogie\ pass\ benefit\ worth\ \$950|camogie\ pass\ benefits\ worth\ \$950|camogie\ pass\ benefit\ worth\ \$700|camogie\ pass\ benefits\ worth\ \$700|camogie\ pass\ benefit\ up\ to\ \$700|camogie\ pass\ benefits\ up\ to\ \$700|camogie\ pass\ benefit\ for\ sons|camogie\ pass\ benefits\ for\ sons|camogie\ pass\ benefit\ for\ daughters|camogie\ pass\ benefits\ for\ daughters|camogie\ pass\ benefit\ for\ siblings|camogie\ pass\ benefits\ for\ siblings|camogie\ pass\ benefit\ for\ brothers|camogie\ pass\ benefits\ for\ brothers|camogie\ pass\ benefit\ for\ sisters|camogie\ pass\ benefits\ for\ sisters|camogie\ pass\ benefit\ for\ husbands|camogie\ pass\ benefits\ for\ husbands|camogie\ pass\ benefit\ for\ wives|camogie\ pass\ benefits\ for\ wives|camogie\ pass\ benefit\ for\ grandchildren|camogie\ pass\ benefits\ for\ grandchildren|camogie\ pass\ benefit\ for\ nieces|camogie\ pass\ benefits\ for\ nieces|camogie\ pass\ benefit\ for\ nephews|camogie\ pass\ benefits\ for\ nephews|camogie\ pass\ benefit\ for\ uncles|camogie\ pass\ benefits\ for\ uncles|camogie\ pass\ benefit\ for\ aunts|camogie\ pass\ benefits\ for\ aunts|camogie\ pass\ benefit\ for\ cousins|camogie\ pass\ benefits\ for\ cousins|camogie\ pass\ benefit\ wallet|camogie\ pass\ benefits\ wallet|camogie\ pass\ benefit\ gift|camogie\ pass\ benefits\ gift|camogie\ pass\ benefit\ coupon|camogie\ pass\ benefits\ coupon|camogie\ pass\ benefit\ deal|camogie\ pass\ benefits\ deal|camogie\ pass\ benefit\ credit\ card|camogie\ pass\ benefits\ credit\ card|camogie\ pass\ benefit\ gift\ card|camogie\ pass\ benefits\ gift\ card|camogie\ pass\ benefit\ \$2000|camogie\ pass\ benefits\ \$2000|camogie\ pass\ benefit\ worth\ \$2000|camogie\ pass\ benefits\ worth\ \$2000|camogie\ pass\ benefit\ up\ to\ \$2000|camogie\ pass\ benefits\ up\ to\ \$2000|camogie\ pass\ benefit\ \$325|camogie\ pass\ benefits\ \$325|camogie\ pass\ benefit\ \$375|camogie\ pass\ benefits\ \$375|camogie\ pass\ benefit…|camogie\ pass\ benefits…|camogie\ pass\ benefit\ …|camogie\ pass\ benefits\ …|camogie\ pass\ benefit\-|camogie\ pass\ benefits\-|camogie\ pass\ benefit\ \-|camogie\ pass\ benefits\ \-|camogie\ pass\ benefit–|camogie\ pass\ benefits–|camogie\ pass\ benefit—|camogie\ pass\ benefits—|camogie\ pass\ benefit\ wallet\ for\ employees|camogie\ pass\ benefits\ wallet\ for\ employees|camogie\ pass\ benefit\ wallet\ for\ staff|camogie\ pass\ benefits\ wallet\ for\ staff|camogie\ pass\ benefit\ for\ in\-laws|camogie\ pass\ benefits\ for\ in\-laws|camogie\ pass\ benefit\ for\ stepchildren|camogie\ pass\ benefits\ for\ stepchildren|camogie\ pass\ benefit\ for\ stepkids|camogie\ pass\ benefits\ for\ stepkids|camogie\ pass\ benefit\ for\ foster\ children|camogie\ pass\ benefits\ for\ foster\ children|camogie\ pass\ benefit\ for\ adopted\ children|camogie\ pass\ benefits\ for\ adopted\ children|camogie\ pass\ benefit\ for\ godchildren|camogie\ pass\ benefits\ for\ godchildren|camogie\ pass\ benefit\ for\ grandsons|camogie\ pass\ benefits\ for\ grandsons|camogie\ pass\ benefit\ for\ granddaughters|camogie\ pass\ benefits\ for\ granddaughters|camogie\ pass\ benefit\ for\ great\-grandchildren|camogie\ pass\ benefits\ for\ great\-grandchildren|camogie\ pass\ benefit\ for\ parents\-in\-law|camogie\ pass\ benefits\ for\ parents\-in\-law|camogie\ pass\ benefit\ for\ mothers\-in\-law|camogie\ pass\ benefits\ for\ mothers\-in\-law|camogie\ pass\ benefit\ for\ fathers\-in\-law|camogie\ pass\ benefits\ for\ fathers\-in\-law|camogie\ pass\ benefit\ for\ sisters\-in\-law|camogie\ pass\ benefits\ for\ sisters\-in\-law|camogie\ pass\ benefit\ for\ brothers\-in\-law|camogie\ pass\ benefits\ for\ brothers\-in\-law|camogie\ pass\ benefit\ check|camogie\ pass\ benefits\ check|camogie\ pass\ benefit\ payout|camogie\ pass\ benefits\ payout|camogie\ pass\ benefit\ app|camogie\ pass\ benefits\ app|camogie\ pass\ benefit\ portal|camogie\ pass\ benefits\ portal|camogie\ pass\ benefit\ account|camogie\ pass\ benefits\ account|camogie\ pass\ benefit\ balance|camogie\ pass\ benefits\ balance|camogie\ pass\ benefit\ \$2500|camogie\ pass\ benefits\ \$2500|camogie\ pass\ benefit\ worth\ \$2500|camogie\ pass\ benefits\ worth\ \$2500|camogie\ pass\ benefit\ up\ to\ \$2500|camogie\ pass\ benefits\ up\ to\ \$2500|camogie\ pass\ benefit\ \$100|camogie\ pass\ benefits\ \$100|camogie\ pass\ benefit\ \$425|camogie\ pass\ benefits\ \$425|camogie\ pass\ benefit\ \$475|camogie\ pass\ benefits\ \$475|camogie\ pass\ benefit\ each\ month|camogie\ pass\ benefits\ each\ month|camogie\ pass\ benefit\ every\ month|camogie\ pass\ benefits\ every\ month|camogie\ pass\ benefit\ each\ year|camogie\ pass\ benefits\ each\ year|camogie\ pass\ benefit\ every\ year|camogie\ pass\ benefits\ every\ year|camogie\ pass\ benefit\ each\ week|camogie\ pass\ benefits\ each\ week|camogie\ pass\ benefit\ every\ week|camogie\ pass\ benefits\ every\ week|camogie\ pass\ benefit\ each\ day|camogie\ pass\ benefits\ each\ day|camogie\ pass\ benefit\ every\ day|camogie\ pass\ benefits\ every\ day|camogie\ pass\ benefit\ per\ week|camogie\ pass\ benefits\ per\ week|camogie\ pass\ benefit\ per\ day|camogie\ pass\ benefits\ per\ day|camogie\ pass\ benefit;|camogie\ pass\ benefits;|camogie\ pass\ benefit,|camogie\ pass\ benefits,|camogie\ pass\ benefit\ check\ for\ employees|camogie\ pass\ benefits\ check\ for\ employees|camogie\ pass\ benefit\ account\ for\ staff|camogie\ pass\ benefits\ account\ for\ staff|free\ camogie\ pass\ benefits\ for\ all\ staff|free\ camogie\ pass\ benefit\ for\ all\ employees|free\ camogie\ pass\ benefits\ for\ all\ employees|free\ camogie\ pass\ benefits\ for\ team|free\ camogie\ pass\ benefit\ for\ volunteers|free\ camogie\ pass\ benefits\ for\ volunteers|free\ camogie\ pass\ benefit\ for\ workers|free\ camogie\ pass\ benefits\ for\ workers|free\ camogie\ pass\ benefit\ for\ everyone|free\ camogie\ pass\ benefits\ for\ everyone|free\ camogie\ pass\ benefit\ for\ team\ members|free\ camogie\ pass\ benefits\ for\ team\ members|free\ camogie\ pass\ benefit\ for\ colleagues|free\ camogie\ pass\ benefits\ for\ colleagues|includes\ camogie\ pass\ benefit\ for\ staff|includes\ camogie\ pass\ benefits\ for\ staff|includes\ camogie\ pass\ benefit\ for\ employees|includes\ camogie\ pass\ benefits\ for\ employees|includes\ camogie\ pass\ benefit\ for\ all\ staff|includes\ camogie\ pass\ benefits\ for\ all\ staff|includes\ camogie\ pass\ benefit\ for\ all\ employees|includes\ camogie\ pass\ benefits\ for\ all\ employees|includes\ camogie\ pass\ benefit\ for\ team|includes\ camogie\ pass\ benefits\ for\ team|includes\ camogie\ pass\ benefit\ for\ volunteers|includes\ camogie\ pass\ benefits\ for\ volunteers|includes\ camogie\ pass\ benefit\ for\ workers|includes\ camogie\ pass\ benefits\ for\ workers|includes\ camogie\ pass\ benefit\ for\ everyone|includes\ camogie\ pass\ benefits\ for\ everyone|includes\ camogie\ pass\ benefit\ for\ team\ members|includes\ camogie\ pass\ benefits\ for\ team\ members|includes\ camogie\ pass\ benefit\ for\ colleagues|includes\ camogie\ pass\ benefits\ for\ colleagues|with\ camogie\ pass\ benefit\ for\ staff|with\ camogie\ pass\ benefits\ for\ staff|with\ camogie\ pass\ benefit\ for\ employees|with\ camogie\ pass\ benefits\ for\ employees|with\ camogie\ pass\ benefit\ for\ all\ staff|with\ camogie\ pass\ benefits\ for\ all\ staff|with\ camogie\ pass\ benefit\ for\ all\ employees|with\ camogie\ pass\ benefits\ for\ all\ employees|with\ camogie\ pass\ benefit\ for\ team|with\ camogie\ pass\ benefits\ for\ team|with\ camogie\ pass\ benefit\ for\ volunteers|with\ camogie\ pass\ benefits\ for\ volunteers|with\ camogie\ pass\ benefit\ for\ workers|with\ camogie\ pass\ benefits\ for\ workers|with\ camogie\ pass\ benefit\ for\ everyone|with\ camogie\ pass\ benefits\ for\ everyone|with\ camogie\ pass\ benefit\ for\ team\ members|with\ camogie\ pass\ benefits\ for\ team\ members|with\ camogie\ pass\ benefit\ for\ colleagues|with\ camogie\ pass\ benefits\ for\ colleagues|our\ camogie\ pass\ benefits\ for\ employees|our\ camogie\ pass\ benefit\ for\ all\ staff|our\ camogie\ pass\ benefits\ for\ all\ staff|our\ camogie\ pass\ benefit\ for\ all\ employees|our\ camogie\ pass\ benefits\ for\ all\ employees|our\ camogie\ pass\ benefits\ for\ team|our\ camogie\ pass\ benefit\ for\ volunteers|our\ camogie\ pass\ benefits\ for\ volunteers|our\ camogie\ pass\ benefit\ for\ workers|our\ camogie\ pass\ benefits\ for\ workers|our\ camogie\ pass\ benefit\ for\ everyone|our\ camogie\ pass\ benefits\ for\ everyone|our\ camogie\ pass\ benefit\ for\ team\ members|our\ camogie\ pass\ benefits\ for\ team\ members|our\ camogie\ pass\ benefit\ for\ colleagues|our\ camogie\ pass\ benefits\ for\ colleagues|your\ camogie\ pass\ benefits\ for\ staff|your\ camogie\ pass\ benefit\ for\ employees|your\ camogie\ pass\ benefits\ for\ employees|your\ camogie\ pass\ benefit\ for\ all\ staff|your\ camogie\ pass\ benefits\ for\ all\ staff|your\ camogie\ pass\ benefit\ for\ all\ employees|your\ camogie\ pass\ benefits\ for\ all\ employees|your\ camogie\ pass\ benefit\ for\ team|your\ camogie\ pass\ benefits\ for\ team|your\ camogie\ pass\ benefit\ for\ volunteers|your\ camogie\ pass\ benefits\ for\ volunteers|your\ camogie\ pass\ benefit\ for\ workers|your\ camogie\ pass\ benefits\ for\ workers|your\ camogie\ pass\ benefit\ for\ everyone|your\ camogie\ pass\ benefits\ for\ everyone|your\ camogie\ pass\ benefit\ for\ team\ members|your\ camogie\ pass\ benefits\ for\ team\ members|your\ camogie\ pass\ benefit\ for\ colleagues|your\ camogie\ pass\ benefits\ for\ colleagues|camogie\ pass\ benefit\ for\ widows|camogie\ pass\ benefits\ for\ widows|camogie\ pass\ benefit\ for\ widowers|camogie\ pass\ benefits\ for\ widowers|camogie\ pass\ benefit\ for\ orphans|camogie\ pass\ benefits\ for\ orphans|camogie\ pass\ benefit\ for\ foster\ parents|camogie\ pass\ benefits\ for\ foster\ parents|camogie\ pass\ benefit\ for\ single\ parents|camogie\ pass\ benefits\ for\ single\ parents|camogie\ pass\ benefit\ for\ new\ parents|camogie\ pass\ benefits\ for\ new\ parents|camogie\ pass\ benefit\ for\ expecting\ mothers|camogie\ pass\ benefits\ for\ expecting\ mothers|camogie\ pass\ benefit\ for\ pregnant\ women|camogie\ pass\ benefits\ for\ pregnant\ women|camogie\ pass\ benefit\ helpline|camogie\ pass\ benefits\ helpline|camogie\ pass\ benefit\ hotline|camogie\ pass\ benefits\ hotline|camogie\ pass\ benefit\ center|camogie\ pass\ benefits\ center|camogie\ pass\ benefit\ centre|camogie\ pass\ benefits\ centre|camogie\ pass\ benefit\ office|camogie\ pass\ benefits\ office|camogie\ pass\ benefit\ desk|camogie\ pass\ benefits\ desk|camogie\ pass\ benefit\ line|camogie\ pass\ benefits\ line|camogie\ pass\ benefit\ \$3000|camogie\ pass\ benefits\ \$3000|camogie\ pass\ benefit\ worth\ \$3000|camogie\ pass\ benefits\ worth\ \$3000|camogie\ pass\ benefit\ up\ to\ \$3000|camogie\ pass\ benefits\ up\ to\ \$3000|camogie\ pass\ benefit\ \$525|camogie\ pass\ benefits\ \$525|camogie\ pass\ benefit\ \$575|camogie\ pass\ benefits\ \$575|camogie\ pass\ benefit\ twice\ a\ month|camogie\ pass\ benefits\ twice\ a\ month|camogie\ pass\ benefit\ twice\ a\ year|camogie\ pass\ benefits\ twice\ a\ year|camogie\ pass\ benefit\ once\ a\ month|camogie\ pass\ benefits\ once\ a\ month|camogie\ pass\ benefit\ once\ a\ year|camogie\ pass\ benefits\ once\ a\ year|camogie\ pass\ benefit\.\.|camogie\ pass\ benefits\.\.|free\ camogie\-pass\ benefit|free\ camogie\-pass\ benefits|includes\ camogie\-pass\ benefit|includes\ camogie\-pass\ benefits|with\ camogie\-pass\ benefit|with\ camogie\-pass\ benefits|our\ camogie\-pass\ benefit|our\ camogie\-pass\ benefits|your\ camogie\-pass\ benefit|your\ camogie\-pass\ benefits|a\ camogie\-pass\ benefits|the\ camogie\-pass\ benefit|monthly\ camogie\-pass\ benefit|monthly\ camogie\-pass\ benefits|annual\ camogie\-pass\ benefit|annual\ camogie\-pass\ benefits|generous\ camogie\-pass\ benefit|generous\ camogie\-pass\ benefits|paid\ camogie\-pass\ benefit|paid\ camogie\-pass\ benefits|camogie\-pass\ benefits\ for\ employees|camogie\-pass\ benefits\ for\ all\ staff|camogie\-pass\ benefits\ for\ all\ employees|camogie\-pass\ benefits\ for\ team|camogie\-pass\ benefit\ for\ volunteers|camogie\-pass\ benefits\ for\ volunteers|camogie\-pass\ benefit\ for\ workers|camogie\-pass\ benefits\ for\ workers|camogie\-pass\ benefit\ for\ everyone|camogie\-pass\ benefits\ for\ everyone|camogie\-pass\ benefit\ for\ team\ members|camogie\-pass\ benefits\ for\ team\ members|camogie\-pass\ benefit\ for\ colleagues|camogie\-pass\ benefits\ for\ colleagues|camogie\-pass\ benefit\ for\ contractors|camogie\-pass\ benefits\ for\ contractors|camogie\-pass\ benefit\ for\ interns|camogie\-pass\ benefits\ for\ interns|camogie\-pass\ benefit\ package|camogie\-pass\ benefits\ package|camogie\-pass\ benefit\ scheme|camogie\-pass\ benefits\ scheme|camogie\-pass\ benefit\ policy|camogie\-pass\ benefits\ policy|camogie\-pass\ benefit\ perk|camogie\-pass\ benefits\ perk|camogie\-pass\ benefit\ options|camogie\-pass\ benefits\ options|camogie\ pass\ benefit\ \$3500|camogie\ pass\ benefits\ \$3500|camogie\ pass\ benefit\ worth\ \$3500|camogie\ pass\ benefits\ worth\ \$3500|camogie\ pass\ benefit\ up\ to\ \$3500|camogie\ pass\ benefits\ up\ to\ \$3500|camogie\ pass\ benefit\ \$625|camogie\ pass\ benefits\ \$625|camogie\ pass\ benefit\ \$675|camogie\ pass\ benefits\ \$675|camogie\ pass\ benefit\ for\ stepparents|camogie\ pass\ benefits\ for\ stepparents|camogie\ pass\ benefit\ for\ stepmothers|camogie\ pass\ benefits\ for\ stepmothers|camogie\ pass\ benefit\ for\ stepfathers|camogie\ pass\ benefits\ for\ stepfathers|camogie\ pass\ benefit\ for\ godparents|camogie\ pass\ benefits\ for\ godparents|camogie\ pass\ benefit\ for\ godmothers|camogie\ pass\ benefits\ for\ godmothers|camogie\ pass\ benefit\ for\ godfathers|camogie\ pass\ benefits\ for\ godfathers|camogie\ pass\ benefit\ for\ boyfriends|camogie\ pass\ benefits\ for\ boyfriends|camogie\ pass\ benefit\ for\ girlfriends|camogie\ pass\ benefits\ for\ girlfriends|camogie\ pass\ benefit\ marketplace|camogie\ pass\ benefits\ marketplace|camogie\ pass\ benefit\ store|camogie\ pass\ benefits\ store|camogie\ pass\ benefit\ shop|camogie\ pass\ benefits\ shop|camogie\ pass\ benefit\ catalog|camogie\ pass\ benefits\ catalog|camogie\ pass\ benefit\ catalogue|camogie\ pass\ benefits\ catalogue|camogie\ pass\ benefit\ directory|camogie\ pass\ benefits\ directory|camogie\ pass\ benefit\ guide|camogie\ pass\ benefits\ guide|camogie\ pass\ benefit\ handbook|camogie\ pass\ benefits\ handbook|camogie\ pass\ benefit\ every\ other\ month|camogie\ pass\ benefits\ every\ other\ month|camogie\ pass\ benefit\ every\ other\ year|camogie\ pass\ benefits\ every\ other\ year|camogie\ pass\ benefit\ every\ other\ week|camogie\ pass\ benefits\ every\ other\ week|camogie\ pass\ benefit\ twice\ weekly|camogie\ pass\ benefits\ twice\ weekly|camogie\ pass\ benefit\ twice\ monthly|camogie\ pass\ benefits\ twice\ monthly|camogie\ pass\ benefit\ twice\ yearly|camogie\ pass\ benefits\ twice\ yearly|camogie\ pass\ benefit\ once\ weekly|camogie\ pass\ benefits\ once\ weekly|camogie\ pass\ benefits\.\.\.|"camogie\ pass\ benefit"|"camogie\ pass\ benefits"|'camogie\ pass\ benefit'|'camogie\ pass\ benefits'|“camogie\ pass\ benefit”|“camogie\ pass\ benefits”|‘camogie\ pass\ benefit’|‘camogie\ pass\ benefits’|\[camogie\ pass\ benefit\]|\[camogie\ pass\ benefits\]|\{camogie\ pass\ benefit\}|\{camogie\ pass\ benefits\}|«camogie\ pass\ benefit»|«camogie\ pass\ benefits»|\(camogie\ pass\ benefit|\(camogie\ pass\ benefits|\[camogie\ pass\ benefit|\[camogie\ pass\ benefits|camogie​\ pass\ benefit|camogie​\ pass\ benefits|camogie\ pass\ bene​fit|camogie\ pass\ bene​fits|camogie‌\ pass\ benefit|camogie‌\ pass\ benefits|camogie\ pass\ bene‌fit|camogie\ pass\ bene‌fits|camogie‍\ pass\ benefit|camogie‍\ pass\ benefits|camogie\ pass\ bene‍fit|camogie\ pass\ bene‍fits|camogie­\ pass\ benefit|camogie­\ pass\ benefits|camogie\ pass\ bene­fit|camogie\ pass\ bene­fits|camogie⁠\ pass\ benefit|camogie⁠\ pass\ benefits|camogie\ pass\ bene⁠fit|camogie\ pass\ bene⁠fits|camogie﻿\ pass\ benefit|camogie﻿\ pass\ benefits|camogie\ pass\ bene﻿fit|camogie\ pass\ bene﻿fits|camogie\ pass\ benefit\ \&\ perks|camogie\ pass\ benefits\ \&\ perks|camogie\ pass\ benefit\ \+\ perks|camogie\ pass\ benefits\ \+\ perks|camogie\ pass\ benefit\ \&\ benefits|camogie\ pass\ benefits\ \&\ benefits|camogie\ pass\ benefit\ \+\ benefits|camogie\ pass\ benefits\ \+\ benefits|camogie\ pass\ benefit\ \&\ extras|camogie\ pass\ benefits\ \&\ extras|camogie\ pass\ benefit\ \+\ extras|camogie\ pass\ benefits\ \+\ extras|plus\ camogie\ pass\ benefit|plus\ camogie\ pass\ benefits|plus\ camogie\ pass\ benefit\ program|plus\ camogie\ pass\ benefits\ program|also\ camogie\ pass\ benefit|also\ camogie\ pass\ benefits|also\ camogie\ pass\ benefit\ program|also\ camogie\ pass\ benefits\ program|our\ camogie\ pass\ benefit\ scheme|our\ camogie\ pass\ benefits\ scheme|our\ camogie\ pass\ benefit\ perk|our\ camogie\ pass\ benefits\ perk|your\ camogie\ pass\ benefits\ program|your\ camogie\ pass\ benefits\ plan|your\ camogie\ pass\ benefit\ package|your\ camogie\ pass\ benefits\ package|your\ camogie\ pass\ benefit\ scheme|your\ camogie\ pass\ benefits\ scheme|your\ camogie\ pass\ benefit\ perk|your\ camogie\ pass\ benefits\ perk|the\ camogie\ pass\ benefits\ program|the\ camogie\ pass\ benefits\ scheme|the\ camogie\ pass\ benefits\ perk|a\ camogie\ pass\ benefits\ scheme|a\ camogie\ pass\ benefits\ perk|free\ camogie\ pass\ benefit\ package|free\ camogie\ pass\ benefits\ package|free\ camogie\ pass\ benefit\ scheme|free\ camogie\ pass\ benefits\ scheme|free\ camogie\ pass\ benefit\ perk|free\ camogie\ pass\ benefits\ perk|staff\ camogie\ pass\ benefits\ program|staff\ camogie\ pass\ benefit\ plan|staff\ camogie\ pass\ benefits\ plan|staff\ camogie\ pass\ benefit\ package|staff\ camogie\ pass\ benefits\ package|staff\ camogie\ pass\ benefit\ scheme|staff\ camogie\ pass\ benefits\ scheme|staff\ camogie\ pass\ benefit\ perk|staff\ camogie\ pass\ benefits\ perk|employee\ camogie\ pass\ benefits\ plan|employee\ camogie\ pass\ benefit\ package|employee\ camogie\ pass\ benefits\ package|employee\ camogie\ pass\ benefit\ scheme|employee\ camogie\ pass\ benefits\ scheme|employee\ camogie\ pass\ benefit\ perk|employee\ camogie\ pass\ benefits\ perk|monthly\ camogie\ pass\ benefit\ scheme|monthly\ camogie\ pass\ benefits\ scheme|monthly\ camogie\ pass\ benefit\ perk|monthly\ camogie\ pass\ benefits\ perk|annual\ camogie\ pass\ benefits\ program|annual\ camogie\ pass\ benefits\ plan|annual\ camogie\ pass\ benefits\ package|annual\ camogie\ pass\ benefit\ scheme|annual\ camogie\ pass\ benefits\ scheme|annual\ camogie\ pass\ benefit\ perk|annual\ camogie\ pass\ benefits\ perk|generous\ camogie\ pass\ benefits\ plan|generous\ camogie\ pass\ benefits\ package|generous\ camogie\ pass\ benefit\ scheme|generous\ camogie\ pass\ benefits\ scheme|generous\ camogie\ pass\ benefit\ perk|generous\ camogie\ pass\ benefits\ perk|paid\ camogie\ pass\ benefit\ program|paid\ camogie\ pass\ benefits\ program|paid\ camogie\ pass\ benefit\ plan|paid\ camogie\ pass\ benefits\ plan|paid\ camogie\ pass\ benefit\ package|paid\ camogie\ pass\ benefits\ package|paid\ camogie\ pass\ benefit\ scheme|paid\ camogie\ pass\ benefits\ scheme|paid\ camogie\ pass\ benefit\ perk|paid\ camogie\ pass\ benefits\ perk|includes\ camogie\ pass\ benefits\ program|includes\ camogie\ pass\ benefit\ plan|includes\ camogie\ pass\ benefits\ plan|includes\ camogie\ pass\ benefit\ package|includes\ camogie\ pass\ benefits\ package|includes\ camogie\ pass\ benefit\ scheme|includes\ camogie\ pass\ benefits\ scheme|includes\ camogie\ pass\ benefit\ perk|includes\ camogie\ pass\ benefits\ perk|with\ camogie\ pass\ benefit\ program|with\ camogie\ pass\ benefits\ program|with\ camogie\ pass\ benefit\ plan|with\ camogie\ pass\ benefits\ plan|with\ camogie\ pass\ benefit\ package|with\ camogie\ pass\ benefits\ package|with\ camogie\ pass\ benefit\ scheme|with\ camogie\ pass\ benefits\ scheme|with\ camogie\ pass\ benefit\ perk|with\ camogie\ pass\ benefits\ perk|camogie\ pass\ benefit\ for\ fiances|camogie\ pass\ benefits\ for\ fiances|camogie\ pass\ benefit\ for\ fiancees|camogie\ pass\ benefits\ for\ fiancees|camogie\ pass\ benefit\ for\ roommates|camogie\ pass\ benefits\ for\ roommates|camogie\ pass\ benefit\ for\ housemates|camogie\ pass\ benefits\ for\ housemates|camogie\ pass\ benefit\ for\ neighbors|camogie\ pass\ benefits\ for\ neighbors|camogie\ pass\ benefit\ for\ neighbours|camogie\ pass\ benefits\ for\ neighbours|camogie\ pass\ benefit\ for\ guests|camogie\ pass\ benefits\ for\ guests|camogie\ pass\ benefit\ for\ visitors|camogie\ pass\ benefits\ for\ visitors|camogie\ pass\ benefit\ lounge|camogie\ pass\ benefits\ lounge|camogie\ pass\ benefit\ room|camogie\ pass\ benefits\ room|camogie\ pass\ benefit\ space|camogie\ pass\ benefits\ space|camogie\ pass\ benefit\ area|camogie\ pass\ benefits\ area|camogie\ pass\ benefit\ zone|camogie\ pass\ benefits\ zone|camogie\ pass\ benefit\ corner|camogie\ pass\ benefits\ corner|camogie\ pass\ benefit\ hub|camogie\ pass\ benefits\ hub|camogie\ pass\ benefit\ club|camogie\ pass\ benefits\ club|camogie\ pass\ benefit\ \$4000|camogie\ pass\ benefits\ \$4000|camogie\ pass\ benefit\ worth\ \$4000|camogie\ pass\ benefits\ worth\ \$4000|camogie\ pass\ benefit\ up\ to\ \$4000|camogie\ pass\ benefits\ up\ to\ \$4000|camogie\ pass\ benefit\ \$725|camogie\ pass\ benefits\ \$725|camogie\ pass\ benefit\ \$775|camogie\ pass\ benefits\ \$775|camogie\ pass\ benefit\ every\ fortnight|camogie\ pass\ benefits\ every\ fortnight|camogie\ pass\ benefit\ fortnightly|camogie\ pass\ benefits\ fortnightly|camogie\ pass\ benefit\ biweekly|camogie\ pass\ benefits\ biweekly|camogie\ pass\ benefit\ every\ two\ weeks|camogie\ pass\ benefits\ every\ two\ weeks|camogie\ pass\ benefit\ every\ two\ months|camogie\ pass\ benefits\ every\ two\ months|camogie\ pass\ benefit\~|camogie\ pass\ benefits\~|camogie\ pass\ benefit\*|camogie\ pass\ benefits\*|camogie\ pass\ benefit\ for\ landlords|camogie\ pass\ benefits\ for\ landlords|camogie\ pass\ benefit\ for\ landladies|camogie\ pass\ benefits\ for\ landladies|camogie\ pass\ benefit\ for\ tenants|camogie\ pass\ benefits\ for\ tenants|camogie\ pass\ benefit\ for\ renters|camogie\ pass\ benefits\ for\ renters|camogie\ pass\ benefit\ for\ homeowners|camogie\ pass\ benefits\ for\ homeowners|camogie\ pass\ benefit\ for\ residents|camogie\ pass\ benefits\ for\ residents|camogie\ pass\ benefit\ for\ occupants|camogie\ pass\ benefits\ for\ occupants|camogie\ pass\ benefit\ for\ dwellers|camogie\ pass\ benefits\ for\ dwellers|camogie\ pass\ benefit\ for\ lodgers|camogie\ pass\ benefits\ for\ lodgers|camogie\ pass\ benefit\ for\ boarders|camogie\ pass\ benefits\ for\ boarders|camogie\ pass\ benefit\ arena|camogie\ pass\ benefits\ arena|camogie\ pass\ benefit\ stadium|camogie\ pass\ benefits\ stadium|camogie\ pass\ benefit\ venue|camogie\ pass\ benefits\ venue|camogie\ pass\ benefit\ campus|camogie\ pass\ benefits\ campus|camogie\ pass\ benefit\ facility|camogie\ pass\ benefits\ facility|camogie\ pass\ benefit\ complex|camogie\ pass\ benefits\ complex|camogie\ pass\ benefit\ pavilion|camogie\ pass\ benefits\ pavilion|camogie\ pass\ benefit\ terrace|camogie\ pass\ benefits\ terrace|camogie\ pass\ benefit\ balcony|camogie\ pass\ benefits\ balcony|camogie\ pass\ benefit\ deck|camogie\ pass\ benefits\ deck|camogie\ pass\ benefit\ patio|camogie\ pass\ benefits\ patio|camogie\ pass\ benefit\ \$4500|camogie\ pass\ benefits\ \$4500|camogie\ pass\ benefit\ worth\ \$4500|camogie\ pass\ benefits\ worth\ \$4500|camogie\ pass\ benefit\ up\ to\ \$4500|camogie\ pass\ benefits\ up\ to\ \$4500|camogie\ pass\ benefit\ \$825|camogie\ pass\ benefits\ \$825|camogie\ pass\ benefit\ \$875|camogie\ pass\ benefits\ \$875|camogie\ pass\ benefit\ each\ quarter|camogie\ pass\ benefits\ each\ quarter|camogie\ pass\ benefit\ per\ quarter|camogie\ pass\ benefits\ per\ quarter|camogie\ pass\ benefit\ every\ semester|camogie\ pass\ benefits\ every\ semester|camogie\ pass\ benefit\ each\ semester|camogie\ pass\ benefits\ each\ semester|camogie\ pass\ benefit\ per\ semester|camogie\ pass\ benefits\ per\ semester|camogie\ pass\ benefit\ every\ trimester|camogie\ pass\ benefits\ every\ trimester|camogie\ pass\ benefit\^|camogie\ pass\ benefits\^|camogie\ pass\ benefit\#|camogie\ pass\ benefits\#|camogie\ pass\ benefit@|camogie\ pass\ benefits@|•camogie\ pass\ benefit|•camogie\ pass\ benefits|\*\ camogie\ pass\ benefit|\*\ camogie\ pass\ benefits|>\ camogie\ pass\ benefit|>\ camogie\ pass\ benefits|—\ camogie\ pass\ benefit|—\ camogie\ pass\ benefits|–\ camogie\ pass\ benefit|–\ camogie\ pass\ benefits|enjoy\ camogie\ pass\ benefit|enjoy\ camogie\ pass\ benefits|enjoy\ camogie\ pass\ benefit\ program|enjoy\ camogie\ pass\ benefits\ program|get\ camogie\ pass\ benefit|get\ camogie\ pass\ benefits|get\ camogie\ pass\ benefit\ program|get\ camogie\ pass\ benefits\ program|receive\ camogie\ pass\ benefit|receive\ camogie\ pass\ benefits|receive\ camogie\ pass\ benefit\ program|receive\ camogie\ pass\ benefits\ program|offering\ camogie\ pass\ benefit|offering\ camogie\ pass\ benefits|offering\ camogie\ pass\ benefit\ program|offering\ camogie\ pass\ benefits\ program|providing\ camogie\ pass\ benefit|providing\ camogie\ pass\ benefits|providing\ camogie\ pass\ benefit\ program|providing\ camogie\ pass\ benefits\ program|featuring\ camogie\ pass\ benefit|featuring\ camogie\ pass\ benefits|featuring\ camogie\ pass\ benefit\ program|featuring\ camogie\ pass\ benefits\ program|camogie\ pass\ benefit\ \&\ rewards|camogie\ pass\ benefits\ \&\ rewards|camogie\ pass\ benefit\ \+\ rewards|camogie\ pass\ benefits\ \+\ rewards|camogie\ pass\ benefit\ \&\ savings|camogie\ pass\ benefits\ \&\ savings|camogie\ pass\ benefit\ \+\ savings|camogie\ pass\ benefits\ \+\ savings|camogie\ pass\ benefit\ \&\ discounts|camogie\ pass\ benefits\ \&\ discounts|camogie\ pass\ benefit\ \+\ discounts|camogie\ pass\ benefits\ \+\ discounts|‹camogie\ pass\ benefit›|‹camogie\ pass\ benefits›|„camogie\ pass\ benefit“|„camogie\ pass\ benefits“|〈camogie\ pass\ benefit〉|〈camogie\ pass\ benefits〉|​camogie\ pass\ benefit|​camogie\ pass\ benefits|camogie\ pass\ benefit​|camogie\ pass\ benefits​|⁠camogie\ pass\ benefit|⁠camogie\ pass\ benefits|camogie\ pass\ benefit⁠|camogie\ pass\ benefits⁠|﻿camogie\ pass\ benefit|﻿camogie\ pass\ benefits|camogie\ pass\ benefit﻿|camogie\ pass\ benefits﻿|great\ camogie\ pass\ benefit|great\ camogie\ pass\ benefits|great\ camogie\ pass\ benefit\ program|discounted\ camogie\ pass\ benefit|discounted\ camogie\ pass\ benefits|discounted\ camogie\ pass\ benefit\ program|employer\-paid\ camogie\ pass\ benefit|employer\-paid\ camogie\ pass\ benefits|employer\-paid\ camogie\ pass\ benefit\ program|company\-paid\ camogie\ pass\ benefit|company\-paid\ camogie\ pass\ benefits|company\-paid\ camogie\ pass\ benefit\ program|exclusive\ camogie\ pass\ benefit|exclusive\ camogie\ pass\ benefits|exclusive\ camogie\ pass\ benefit\ program|premium\ camogie\ pass\ benefit|premium\ camogie\ pass\ benefits|premium\ camogie\ pass\ benefit\ program|camogie\ pass\ benefit\ after\ probation|camogie\ pass\ benefits\ after\ probation|camogie\ pass\ benefit\ for\ part\-time\ employees|camogie\ pass\ benefits\ for\ part\-time\ employees|camogie\ pass\ benefit\ for\ full\-time\ employees|camogie\ pass\ benefits\ for\ full\-time\ employees|camogie\ pass\ benefit\?\?|camogie\ pass\ benefits\?\?|camogie\ pass\ benefits!\?|camogie\ pass\ benefit\ for\ customers|camogie\ pass\ benefits\ for\ customers|camogie\ pass\ benefit\ for\ clients|camogie\ pass\ benefits\ for\ clients|camogie\ pass\ benefits\ for\ members|camogie\ pass\ benefit\ for\ subscribers|camogie\ pass\ benefits\ for\ subscribers|camogie\ pass\ benefit\ for\ patrons|camogie\ pass\ benefits\ for\ patrons|camogie\ pass\ benefit\ for\ shoppers|camogie\ pass\ benefits\ for\ shoppers|camogie\ pass\ benefit\ for\ buyers|camogie\ pass\ benefits\ for\ buyers|camogie\ pass\ benefit\ for\ users|camogie\ pass\ benefits\ for\ users|camogie\ pass\ benefit\ studio|camogie\ pass\ benefits\ studio|camogie\ pass\ benefit\ gymnasium|camogie\ pass\ benefits\ gymnasium|camogie\ pass\ benefit\ courtyard|camogie\ pass\ benefits\ courtyard|camogie\ pass\ benefit\ garden|camogie\ pass\ benefits\ garden|camogie\ pass\ benefit\ rooftop|camogie\ pass\ benefits\ rooftop|camogie\ pass\ benefit\ clubhouse|camogie\ pass\ benefits\ clubhouse|camogie\ pass\ benefit\ lodge|camogie\ pass\ benefits\ lodge|camogie\ pass\ benefit\ resort|camogie\ pass\ benefits\ resort|camogie\ pass\ benefit\ \$5000|camogie\ pass\ benefits\ \$5000|camogie\ pass\ benefit\ worth\ \$5000|camogie\ pass\ benefits\ worth\ \$5000|camogie\ pass\ benefit\ up\ to\ \$5000|camogie\ pass\ benefits\ up\ to\ \$5000|camogie\ pass\ benefit\ \$925|camogie\ pass\ benefits\ \$925|camogie\ pass\ benefit\ \$975|camogie\ pass\ benefits\ \$975|camogie\ pass\ benefit\ per\ annum|camogie\ pass\ benefits\ per\ annum|camogie\ pass\ benefit\ each\ trimester|camogie\ pass\ benefits\ each\ trimester|camogie\ pass\ benefit\ per\ trimester|camogie\ pass\ benefits\ per\ trimester|camogie\ pass\ benefit\ every\ academic\ year|camogie\ pass\ benefits\ every\ academic\ year|camogie\ pass\ benefit\ each\ academic\ year|camogie\ pass\ benefits\ each\ academic\ year|claim\ camogie\ pass\ benefit|claim\ camogie\ pass\ benefits|redeem\ camogie\ pass\ benefit|redeem\ camogie\ pass\ benefits|unlock\ camogie\ pass\ benefit|unlock\ camogie\ pass\ benefits|access\ camogie\ pass\ benefit|access\ camogie\ pass\ benefits|explore\ camogie\ pass\ benefit|explore\ camogie\ pass\ benefits|discover\ camogie\ pass\ benefit|discover\ camogie\ pass\ benefits|camogie\ pass\ benefit\ \&\ bonuses|camogie\ pass\ benefits\ \&\ bonuses|camogie\ pass\ benefit\ \+\ bonuses|camogie\ pass\ benefits\ \+\ bonuses|camogie\ pass\ benefit\ \&\ offers|camogie\ pass\ benefits\ \&\ offers|camogie\ pass\ benefit\ \+\ offers|camogie\ pass\ benefits\ \+\ offers|camogie\ pass\ benefit\ \&\ deals|camogie\ pass\ benefits\ \&\ deals|camogie\ pass\ benefit\ \+\ deals|camogie\ pass\ benefits\ \+\ deals|《camogie\ pass\ benefit》|《camogie\ pass\ benefits》|「camogie\ pass\ benefit」|「camogie\ pass\ benefits」|【camogie\ pass\ benefit】|【camogie\ pass\ benefits】|camogie\ pass\ benefit%|camogie\ pass\ benefits%|amazing\ camogie\ pass\ benefit|amazing\ camogie\ pass\ benefits|amazing\ camogie\ pass\ benefit\ program|wonderful\ camogie\ pass\ benefit|wonderful\ camogie\ pass\ benefits|wonderful\ camogie\ pass\ benefit\ program|outstanding\ camogie\ pass\ benefit|outstanding\ camogie\ pass\ benefits|outstanding\ camogie\ pass\ benefit\ program|exceptional\ camogie\ pass\ benefit|exceptional\ camogie\ pass\ benefits|exceptional\ camogie\ pass\ benefit\ program|special\ camogie\ pass\ benefit|special\ camogie\ pass\ benefits|special\ camogie\ pass\ benefit\ program|unique\ camogie\ pass\ benefit|unique\ camogie\ pass\ benefits|unique\ camogie\ pass\ benefit\ program|\$200\ camogie\ pass\ benefit|\$200\ camogie\ pass\ benefits|\$500\ camogie\ pass\ benefit|\$500\ camogie\ pass\ benefits|camogie\ pass\ benefit\ up\ to\ \$500|camogie\ pass\ benefits\ up\ to\ \$500|camogie\ pass\ benefit\ on\ fridays|camogie\ pass\ benefits\ on\ fridays|camogie\ pass\ benefit\ on\ weekends|camogie\ pass\ benefits\ on\ weekends|camogie\ pass\ benefit\ every\ friday|camogie\ pass\ benefit\ each\ friday|camogie\ pass\ benefit\ for\ athletes|camogie\ pass\ benefits\ for\ athletes|camogie\ pass\ benefit\ for\ players|camogie\ pass\ benefits\ for\ players|camogie\ pass\ benefit\ for\ coaches|camogie\ pass\ benefits\ for\ coaches|camogie\ pass\ benefit\ for\ referees|camogie\ pass\ benefits\ for\ referees|camogie\ pass\ benefit\ for\ spectators|camogie\ pass\ benefits\ for\ spectators|camogie\ pass\ benefit\ for\ fans|camogie\ pass\ benefits\ for\ fans|camogie\ pass\ benefit\ for\ supporters|camogie\ pass\ benefits\ for\ supporters|camogie\ pass\ benefit\ field|camogie\ pass\ benefits\ field|camogie\ pass\ benefit\ court|camogie\ pass\ benefits\ court|camogie\ pass\ benefit\ pitch|camogie\ pass\ benefits\ pitch|camogie\ pass\ benefit\ rink|camogie\ pass\ benefits\ rink|camogie\ pass\ benefit\ pool|camogie\ pass\ benefits\ pool|camogie\ pass\ benefit\ track|camogie\ pass\ benefits\ track|camogie\ pass\ benefit\ trail|camogie\ pass\ benefits\ trail|camogie\ pass\ benefit\ beach|camogie\ pass\ benefits\ beach|camogie\ pass\ benefit\ \$5500|camogie\ pass\ benefits\ \$5500|camogie\ pass\ benefit\ worth\ \$5500|camogie\ pass\ benefits\ worth\ \$5500|camogie\ pass\ benefit\ up\ to\ \$5500|camogie\ pass\ benefits\ up\ to\ \$5500|camogie\ pass\ benefit\ \$1025|camogie\ pass\ benefits\ \$1025|camogie\ pass\ benefit\ \$1075|camogie\ pass\ benefits\ \$1075|camogie\ pass\ benefit\ each\ season|camogie\ pass\ benefits\ each\ season|camogie\ pass\ benefit\ per\ season|camogie\ pass\ benefits\ per\ season|camogie\ pass\ benefit\ every\ term|camogie\ pass\ benefits\ every\ term|camogie\ pass\ benefit\ each\ term|camogie\ pass\ benefits\ each\ term|camogie\ pass\ benefit\ per\ term|camogie\ pass\ benefits\ per\ term|join\ camogie\ pass\ benefit|join\ camogie\ pass\ benefits|try\ camogie\ pass\ benefit|try\ camogie\ pass\ benefits|book\ camogie\ pass\ benefit|book\ camogie\ pass\ benefits|reserve\ camogie\ pass\ benefit|reserve\ camogie\ pass\ benefits|schedule\ camogie\ pass\ benefit|schedule\ camogie\ pass\ benefits|attend\ camogie\ pass\ benefit|attend\ camogie\ pass\ benefits|camogie\ pass\ benefit\ \&\ prizes|camogie\ pass\ benefits\ \&\ prizes|camogie\ pass\ benefit\ \+\ prizes|camogie\ pass\ benefits\ \+\ prizes|camogie\ pass\ benefit\ \&\ gifts|camogie\ pass\ benefits\ \&\ gifts|camogie\ pass\ benefit\ \+\ gifts|camogie\ pass\ benefits\ \+\ gifts|camogie\ pass\ benefit\ \&\ treats|camogie\ pass\ benefits\ \&\ treats|camogie\ pass\ benefit\ \+\ treats|camogie\ pass\ benefits\ \+\ treats|〔camogie\ pass\ benefit〕|〔camogie\ pass\ benefits〕|『camogie\ pass\ benefit』|『camogie\ pass\ benefits』|camogie\ pass\ benefit_|camogie\ pass\ benefits_|camogie\ pass\ benefit>|camogie\ pass\ benefits>|our\ weekly\ camogie\ pass\ benefit|our\ weekly\ camogie\ pass\ benefits|our\ monthly\ camogie\ pass\ benefit|our\ monthly\ camogie\ pass\ benefits|camogie\ pass\ benefits\ of\ \$75|weekly\ camogie\ pass\ benefits\ package|camogie\ pass\ benefit\ for\ casual\ staff|camogie\ pass\ benefits\ for\ casual\ staff|camogie\ pass\ benefit\ for\ agency\ staff|camogie\ pass\ benefits\ for\ agency\ staff|camogie\ pass\ benefit\ for\ associates|camogie\ pass\ benefits\ for\ associates|camogie\ pass\ benefit\ for\ consultants|camogie\ pass\ benefits\ for\ consultants|camogie\ pass\ benefit\ for\ bar\ staff|camogie\ pass\ benefits\ for\ bar\ staff|camogie\ pass\ benefit\ for\ leadership|camogie\ pass\ benefits\ for\ leadership|camogie\ pass\ benefit\ for\ supervisors|camogie\ pass\ benefits\ for\ supervisors|camogie\ pass\ benefit\ of\ 200\ dollars|camogie\ pass\ benefits\ of\ 200\ dollars|camogie\ pass\ benefit\ for\ employees\ only|camogie\ pass\ benefits\ for\ employees\ only|camogie\ pass\ benefit\ up\ to\ \$50|camogie\ pass\ benefits\ up\ to\ \$50|camogie\ pass\ benefit\ \$50|camogie\ pass\ benefits\ \$50|camogie\ pass\ benefit\ \-\ free|camogie\ pass\ benefits\ \-\ free|camogie\ pass\ benefit\ starting\ now|camogie\ pass\ benefits\ starting\ now|unlimited\ camogie\ pass\ benefit|unlimited\ camogie\ pass\ benefits|unlimited\ camogie\ pass\ benefit\ program|full\ camogie\ pass\ benefit|full\ camogie\ pass\ benefits|full\ camogie\ pass\ benefit\ program|comprehensive\ camogie\ pass\ benefit|comprehensive\ camogie\ pass\ benefits|comprehensive\ camogie\ pass\ benefit\ program|onsite\ camogie\ pass\ benefit|onsite\ camogie\ pass\ benefits|onsite\ camogie\ pass\ benefit\ program|on\-site\ camogie\ pass\ benefit|on\-site\ camogie\ pass\ benefits|on\-site\ camogie\ pass\ benefit\ program|camogie\ pass\ benefit\ programme|camogie\ pass\ benefits\ programme|camogie\ pass\ benefit\ programmes|camogie\ pass\ benefit\ \(annual\)|camogie\ pass\ benefits\ \(annual\)|camogie\ pass\ benefit\ covered|camogie\ pass\ benefits\ covered|camogie\ pass\ benefit\ upon\ joining|camogie\ pass\ benefits\ upon\ joining|camogie\ pass\ benefit\ on\ joining|camogie\ pass\ benefit\ when\ you\ join|camogie\ pass\ benefit\ program:|camogie\ pass\ benefit\ program\?|camogie\ pass\ benefits\ program:|\*\*camogie\ pass\ benefit\ program\*\*|\*camogie\ pass\ benefit\ program\*|camogie\ pass\ benefit\ deals|camogie\ pass\ benefit\ offers|camogie\ pass\ benefits\ deals|camogie\ pass\ benefits\ offers|camogie\ pass\ benefit\ included\?|camogie\ pass\ benefits\ included\?|camogie\ passes\ benefit|camogie\ passes\ benefits|camogie\ pass\ benefit\ guaranteed|camogie\ pass\ benefits\ guaranteed|camogie\ pass\ benefit\ on\ us|camogie\ pass\ benefits\ on\ us|camogie\ pass\ benefit\ too|camogie\ pass\ benefits\ too|camogie\ pass\ benefit\ in\ pay|camogie\ pass\ benefits\ in\ pay|camogie\ pass\ benefit\ \(level\ 2\)|camogie\ pass\ benefits\ \(level\ 2\)|camogie\ pass\ benefit\ level\ 2|camogie\ pass\ benefits\ level\ 2|camogie\ pass\ benefit\ \(level\ 3\)|camogie\ pass\ benefit\ level\ 3|camogie\ pass\ benefit\ \(optional\)|camogie\ pass\ benefits\ \(optional\)|camogie\ pass\ benefit\ \(voluntary\)|camogie\ pass\ benefits\ \(voluntary\)|camogie\ pass\ benefit\ \(elective\)|camogie\ pass\ benefits\ \(elective\)|camogie\ pass\ benefit\ \(extra\)|camogie\ pass\ benefits\ \(extra\)|camogie\ pass\ benefit\ \(bonus\)|camogie\ pass\ benefits\ \(bonus\)|camogie\ pass\ benefit\ \(additional\)|camogie\ pass\ benefits\ \(additional\)|camogie\ pass\ benefit\ \(available\)|camogie\ pass\ benefits\ \(available\)|camogie\ pass\ benefit\ \(offered\)|camogie\ pass\ benefits\ \(offered\)|camogie\ pass\ benefit\ \(provided\)|camogie\ pass\ benefits\ \(provided\)|camogie\ pass\ benefit\ \(complimentary\)|camogie\ pass\ benefits\ \(complimentary\)|camogie\ pass\ benefit\ \(free\ of\ charge\)|camogie\ pass\ benefits\ \(free\ of\ charge\)|camogie\ pass\ benefit\ \(at\ no\ cost\)|camogie\ pass\ benefits\ \(at\ no\ cost\)|camogie\ pass\ benefit\ \(where\ applicable\)|camogie\ pass\ benefits\ \(where\ applicable\)|camogie\ pass\ benefit\ \(subject\ to\ availability\)|camogie\ pass\ benefits\ \(subject\ to\ availability\)|camogie\ pass\ benefit\ \(terms\ apply\)|camogie\ pass\ benefits\ \(terms\ apply\)|camogie\ pass\ benefit\ optional|camogie\ pass\ benefits\ optional|optional\ camogie\ pass\ benefit|optional\ camogie\ pass\ benefits|camogie\ pass\ optional\ benefit|camogie\ pass\ optional\ benefits|camogie\ pass\ benefit\ as\ an\ extra|camogie\ pass\ benefits\ as\ an\ extra|camogie\ pass\ benefit\ as\ a\ bonus|camogie\ pass\ benefits\ as\ a\ bonus|camogie\ pass\ benefit\ where\ applicable|camogie\ pass\ benefits\ where\ applicable|camogie\ pass\ benefit\ subject\ to\ availability|camogie\ pass\ benefits\ subject\ to\ availability|camogie\ pass\ benefit\ terms\ apply|camogie\ pass\ benefits\ terms\ apply|camogie\ pass\ benefit\ at\ no\ extra\ cost|camogie\ pass\ benefits\ at\ no\ extra\ cost|camogie\ pass\ benefit\ free\ of\ charge|camogie\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
